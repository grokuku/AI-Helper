"""Routes libraires — lecture de pages web déléguée au service Libry.

Chaîne visée : ``Blobby (navigateur)`` → ``POST {AI-Helper}/api/librarian/read``
(Bearer) → ``POST {Libry}/api/librarian/read`` (X-API-Key) → texte extrait.

AI-Helper est le SEUL point authentifié de la chaîne : c'est ici que vivent la
barrière « Accès web » (par utilisateur, DÉSACTIVÉE par défaut) et la traduction
des erreurs typées de Libry en codes stables pour l'agent. La clé Libry ne
quitte jamais ce processus : elle n'est ni journalisée, ni renvoyée (la route de
réglages n'expose qu'un aperçu ``••••1234``).

``POST /api/librarian/archive`` n'existe PAS et ne doit pas être ajouté : il
écrirait dans la bibliothèque partagée de Libry.
"""

import logging
import re

import libry_client
from context import *
from libry_client import (
    HTTP_ERROR,
    KEY_MISSING,
    UNAUTHORIZED,
    UNREACHABLE,
    URL_MISSING,
    LibryError,
    is_masked_value,
    public_libry_config,
    resolve_libry_config,
)

# ── Bornes ────────────────────────────────────────────────────────────

# Longueur maximale acceptée pour une URL (borne défensive d'entrée).
MAX_URL_CHARS = 2048
# `limit` demandé par l'appelant : 1..20000 caractères.
MIN_READ_LIMIT = 1
MAX_READ_LIMIT = 20000
# Budget de texte par page (réglage `webMaxCharsPerPage`) et son plafond dur.
DEFAULT_WEB_MAX_CHARS = 20000
HARD_WEB_MAX_CHARS = 100000
# Nombre de pages par tour (réglage `webMaxPagesPerTurn`, consommé côté agent).
DEFAULT_WEB_MAX_PAGES = 3
HARD_WEB_MAX_PAGES = 20
# Débit de lectures par utilisateur (compteur en mémoire, fenêtre glissante).
READ_RATE_MAX_CALLS = 20
READ_RATE_WINDOW_S = 60

# ── Helpers de réglages (relire-puis-réécrire : jamais écraser les autres clés) ──

def _as_bool(value):
    """Coercition booléenne tolérante (JSON vrai, "true", 1, "on"…). Défaut faux."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value == 1
    if isinstance(value, str):
        return value.strip().lower() in ('true', '1', 'on', 'yes', 'oui')
    return False


def _as_int(value):
    """Entier strict (``None`` si la valeur n'est pas un entier exploitable)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and re.fullmatch(r'[+-]?\d+', value.strip()):
        return int(value.strip())
    return None


def _clamp_setting(value, default, low, high):
    """Valeur de réglage entière bornée (repli sur ``default`` si inexploitable)."""
    parsed = _as_int(value)
    if parsed is None:
        return default
    return max(low, min(high, parsed))


def _stored_libry_url(settings):
    """URL Libry STOCKÉE pour l'utilisateur (``""`` = aucun choix explicite)."""
    raw = settings.get('libryUrl') if isinstance(settings, dict) else None
    return raw.strip().rstrip('/') if isinstance(raw, str) else ""


def _wants_secret_change(settings, data):
    """Vrai si la requête change VRAIMENT l'URL ou la clé du service Libry.

    Indispensable : le GET renvoie toujours ces deux champs (aperçu masqué /
    valeur stockée), donc un simple aller-retour de l'UI ne doit pas être
    interprété comme une tentative de modification réservée aux administrateurs.
    """
    if 'libryUrl' in data:
        raw = data.get('libryUrl')
        if isinstance(raw, str):
            candidate = raw.strip().rstrip('/')
            if candidate and candidate != _stored_libry_url(settings):
                return True
    if 'libryApiKey' in data:
        raw = data.get('libryApiKey')
        if isinstance(raw, str) and raw.strip() and not is_masked_value(raw):
            return True
    return False


def _load_user_settings(user_id):
    """Réglages JSON de l'utilisateur (``users.settings``), jamais ``None``."""
    conn = get_db()
    try:
        row = conn.execute('SELECT settings FROM users WHERE id = ?', (user_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        return {}
    raw = _row_get(row, 'settings')
    try:
        settings = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    return settings if isinstance(settings, dict) else {}


def _save_user_settings(user_id, settings):
    """Écrit ``users.settings`` en REMPLAÇANT l'objet fourni (déjà fusionné)."""
    conn = get_db()
    try:
        conn.execute('UPDATE users SET settings = ? WHERE id = ?', (json.dumps(settings), user_id))
        conn.commit()
    finally:
        conn.close()
    # Session cohérente avec la BDD (Bearer n'a pas de session : ignoré).
    try:
        if session.get('user') is not None:
            session['user']['settings'] = settings
            session.modified = True
    except Exception:  # pragma: no cover — contexte sans session
        pass


def _settings_payload(settings):
    """Vue PUBLIQUE des réglages libraires (clé masquée, jamais en clair)."""
    public = public_libry_config(settings)
    return {
        'webRead': _as_bool(settings.get('webRead')),
        'webMaxCharsPerPage': _clamp_setting(
            settings.get('webMaxCharsPerPage'), DEFAULT_WEB_MAX_CHARS, 1, HARD_WEB_MAX_CHARS),
        'webMaxPagesPerTurn': _clamp_setting(
            settings.get('webMaxPagesPerTurn'), DEFAULT_WEB_MAX_PAGES, 1, HARD_WEB_MAX_PAGES),
        # Valeur STOCKÉE ("" = aucun choix explicite ⇒ défaut/env s'appliquent).
        # Renvoyer l'URL effective ici la figerait dans les réglages au premier
        # enregistrement de l'UI (le défaut ne suivrait plus une évolution).
        'libryUrl': _stored_libry_url(settings),
        'libryUrlEffective': public['url'],
        # La clé ne sort JAMAIS : uniquement un aperçu + un drapeau de présence.
        'libryApiKey': public['api_key_preview'],
        'libryApiKeySet': public['has_api_key'],
        'libryUrlFromEnv': public['url_from_env'],
        'libryApiKeyFromEnv': public['api_key_from_env'],
    }


def _merge_settings(settings, data):
    """Fusionne les réglages reçus dans l'objet EXISTANT (aucune autre clé perdue).

    Sémantique « keep-if-empty » (même contrat que ``setLibryConfig`` côté
    Pi-Web) : une valeur vide ou un texte de masquage CONSERVE la valeur
    courante — sinon l'UI, qui n'affiche que ``••••1234``, effacerait la clé à
    chaque enregistrement.

    Raises:
        ValueError: message FR prêt à renvoyer pour une valeur invalide.
    """
    merged = dict(settings or {})

    if 'webRead' in data:
        merged['webRead'] = _as_bool(data.get('webRead'))

    if 'webMaxCharsPerPage' in data:
        value = _as_int(data.get('webMaxCharsPerPage'))
        if value is None or not 1 <= value <= HARD_WEB_MAX_CHARS:
            raise ValueError(
                f"« webMaxCharsPerPage » doit être un entier entre 1 et {HARD_WEB_MAX_CHARS}.")
        merged['webMaxCharsPerPage'] = value

    if 'webMaxPagesPerTurn' in data:
        value = _as_int(data.get('webMaxPagesPerTurn'))
        if value is None or not 1 <= value <= HARD_WEB_MAX_PAGES:
            raise ValueError(
                f"« webMaxPagesPerTurn » doit être un entier entre 1 et {HARD_WEB_MAX_PAGES}.")
        merged['webMaxPagesPerTurn'] = value

    if 'libryUrl' in data:
        raw = data.get('libryUrl')
        if not isinstance(raw, str):
            raise ValueError("« libryUrl » doit être une chaîne (URL http(s) du service Libry).")
        raw = raw.strip().rstrip('/')
        if raw:
            if not re.match(r'^https?://', raw, re.IGNORECASE):
                raise ValueError("« libryUrl » doit commencer par http:// ou https://.")
            merged['libryUrl'] = raw

    if 'libryApiKey' in data:
        raw = data.get('libryApiKey')
        if not isinstance(raw, str):
            raise ValueError("« libryApiKey » doit être une chaîne.")
        raw = raw.strip()
        if raw and not is_masked_value(raw):
            merged['libryApiKey'] = raw

    return merged


# ── Traduction des erreurs Libry → codes stables pour l'agent ──────────

_LIBRY_CODE_ERRORS = {
    'INVALID_URL': ('bad_url', 400, "URL invalide : seules les adresses http(s) sont acceptées."),
    'INVALID_ARGUMENT': ('bad_argument', 400, "Paramètre refusé par le service de lecture (offset/limit)."),
    'BLOCKED_URL': ('web_blocked_url', 403,
                    "URL bloquée par la politique de sécurité du service de lecture (adresse privée ou non autorisée)."),
    'TOO_LARGE': ('too_large', 413, "Page trop volumineuse pour être lue."),
    'NOT_TEXT': ('non_text_content', 415, "Cette adresse ne renvoie pas du texte (contenu binaire)."),
    'TIMEOUT': ('fetch_timeout', 504, "Le téléchargement de la page a dépassé le délai autorisé."),
    'TOO_MANY_REDIRECTS': ('too_many_redirects', 502, "Trop de redirections enchaînées."),
    'DNS': ('fetch_failed', 502, "Le nom de domaine de la page n'a pas pu être résolu."),
    'NETWORK': ('fetch_failed', 502, "Le téléchargement de la page a échoué (erreur réseau)."),
    'INTERNAL': ('fetch_failed', 502, "Le service de lecture a échoué sur cette page."),
}


def _error_body(code, message, http_status=None):
    """Corps d'erreur stable ``{ok, code, error[, http_status]}`` (message FR)."""
    body = {'ok': False, 'code': code, 'error': message}
    if http_status is not None:
        body['http_status'] = http_status
    return body


def _translate_libry_error(exc):
    """Traduit une ``LibryError`` en ``(corps, statut HTTP)``.

    Le texte anglais de Libry n'est JAMAIS relayé : l'agent reçoit un code
    stable (``web_blocked_url``, ``fetch_timeout``…) et une phrase courte en
    français. La clé API n'apparaît dans aucun message.
    """
    libry_code = getattr(exc, 'libry_code', None)
    if isinstance(libry_code, str) and libry_code.startswith('HTTP_'):
        try:
            page_status = int(libry_code[5:])
        except ValueError:
            page_status = None
        return _error_body(
            'fetch_failed',
            f"La page a répondu HTTP {page_status}." if page_status else "La page a renvoyé une erreur HTTP.",
            page_status,
        ), 502
    if libry_code in _LIBRY_CODE_ERRORS:
        code, status, message = _LIBRY_CODE_ERRORS[libry_code]
        return _error_body(code, message), status

    # Erreurs du CLIENT (configuration, transport, protocole).
    client_code = getattr(exc, 'code', '')
    if client_code in (KEY_MISSING, UNAUTHORIZED):
        return _error_body(
            'web_backend_auth',
            "Le service de lecture a refusé nos identifiants : vérifie la clé API Libry dans les réglages.",
        ), 503
    if client_code == URL_MISSING:
        return _error_body(
            'web_backend_down',
            "Le service de lecture n'est pas configuré (URL Libry absente).",
        ), 503
    if client_code == UNREACHABLE:
        return _error_body(
            'web_backend_down',
            "Le service de lecture est injoignable pour le moment.",
        ), 503
    if client_code == libry_client.TIMEOUT:
        return _error_body(
            'fetch_timeout',
            "Le service de lecture n'a pas répondu à temps.",
        ), 504
    if client_code == HTTP_ERROR:
        # Erreur HTTP sans code de lecture exploitable (proxy, 5xx brut…).
        return _error_body(
            'fetch_failed',
            "Le service de lecture a renvoyé une erreur inattendue.",
        ), 502
    return _error_body(
        'fetch_failed',
        "La lecture de la page a échoué (réponse illisible du service de lecture).",
    ), 502


# ── Routes ────────────────────────────────────────────────────────────

@app.route('/api/librarian/read', methods=['POST'])
def librarian_read():
    """Lit le TEXTE d'une page web via Libry (délégué, jamais archivé).

    Requête : ``{url, offset?, limit?}``. Réponse : ``{ok, url, final_url, title,
    text, total_chars, truncated}`` (``offset`` reste interne : la pagination se
    pilote par ``offset`` mais n'est pas renvoyée à l'agent).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    # ① BARRIÈRE « Accès web » — AVANT tout appel réseau (défaut : faux).
    #    Un utilisateur sans autorisation ne déclenche AUCUNE requête sortante :
    #    le service Libry n'est même pas contacté (prouvé par espion en test).
    settings = _load_user_settings(user_id)
    if not _as_bool(settings.get('webRead')):
        return jsonify(_error_body(
            'web_disabled',
            "La lecture de pages web est désactivée : active « Accès web (lecture de pages) » "
            "dans les réglages Libry de ton compte.",
        )), 403

    # ② Débit par utilisateur (compteur en mémoire). Le refus porte le code
    #    stable `rate_limited` — l'agent doit pouvoir le distinguer d'un 403.
    if _check_rate_limit('librarian_read', READ_RATE_MAX_CALLS, READ_RATE_WINDOW_S):
        return jsonify(_error_body(
            'rate_limited',
            "Trop de lectures de pages en peu de temps. Réessaie dans une minute.",
        )), 429

    # ③ Validation STRICTE des entrées (aucune coercition silencieuse).
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(_error_body('bad_argument', "Corps JSON invalide (objet attendu).")), 400

    url = data.get('url')
    if not isinstance(url, str) or not url.strip():
        return jsonify(_error_body('bad_argument', "« url » requis (chaîne non vide).")), 400
    url = url.strip()
    if len(url) > MAX_URL_CHARS:
        return jsonify(_error_body(
            'bad_argument', f"« url » trop longue ({MAX_URL_CHARS} caractères maximum).")), 400

    offset = _as_int(data.get('offset'))
    if data.get('offset') is None:
        offset = 0  # absent ou null ⇒ début du texte
    if offset is None or offset < 0:
        return jsonify(_error_body('bad_argument', "« offset » doit être un entier supérieur ou égal à 0.")), 400

    requested_limit = data.get('limit')
    if requested_limit is not None:
        requested_limit = _as_int(requested_limit)
        if requested_limit is None or not MIN_READ_LIMIT <= requested_limit <= MAX_READ_LIMIT:
            return jsonify(_error_body(
                'bad_argument',
                f"« limit » doit être un entier entre {MIN_READ_LIMIT} et {MAX_READ_LIMIT}.")), 400

    # Budget de texte par page : réglage utilisateur borné (plafond dur 100 000).
    page_cap = _clamp_setting(
        settings.get('webMaxCharsPerPage'), DEFAULT_WEB_MAX_CHARS, 1, HARD_WEB_MAX_CHARS)
    effective_limit = page_cap if requested_limit is None else min(requested_limit, page_cap)

    # ④ Appel réseau — seul endroit de la route qui sort du processus.
    try:
        page = libry_client.read_page(
            url,
            offset=offset,
            limit=effective_limit,
            config=resolve_libry_config(settings),
        )
    except LibryError as exc:
        body, status = _translate_libry_error(exc)
        # Log SANS secret : codes + URL tronquée, jamais la clé API.
        logging.warning(
            "[librarian/read] échec user=%s code=%s libry_code=%s http=%s url=%s",
            user_id, body['code'], getattr(exc, 'libry_code', None), status, url[:200],
        )
        return jsonify(body), status

    text = page.get('text')
    if not isinstance(text, str):
        text = ''
    total_chars = page.get('totalChars')
    if isinstance(total_chars, bool) or not isinstance(total_chars, int):
        total_chars = len(text)
    final_url = page.get('finalUrl')
    title = page.get('title')
    origin_url = page.get('url')

    logging.info(
        "[librarian/read] ok user=%s chars=%s total=%s truncated=%s offset=%s url=%s",
        user_id, len(text), total_chars, page.get('truncated') is True, offset, url[:200],
    )

    return jsonify({
        'ok': True,
        'url': origin_url if isinstance(origin_url, str) and origin_url else url,
        'final_url': final_url if isinstance(final_url, str) and final_url else url,
        'title': title if isinstance(title, str) else '',
        'text': text,
        'total_chars': total_chars,
        'truncated': page.get('truncated') is True,
    })


@app.route('/api/librarian/settings', methods=['GET', 'POST'])
def librarian_settings():
    """Lit / met à jour les réglages libraires de l'utilisateur COURANT.

    Réglages (``users.settings``, relu puis réécrit : les autres clés sont
    préservées) :
      - ``webRead`` (bool, défaut FAUX) : barrière d'accès à la lecture web ;
      - ``webMaxCharsPerPage`` (int, défaut 20000, plafond 100000) ;
      - ``webMaxPagesPerTurn`` (int, défaut 3, plafond 20) ;
      - ``libryUrl`` / ``libryApiKey`` : **administrateur seulement**.

    La clé n'est JAMAIS renvoyée en clair : seule ``••••1234`` sort d'ici.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    if request.method == 'GET':
        return jsonify(_settings_payload(_load_user_settings(user_id)))

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(_error_body('bad_argument', "Corps JSON invalide (objet attendu).")), 400

    if _wants_secret_change(_load_user_settings(user_id), data) and not is_admin(user_id):
        return jsonify(_error_body(
            'admin_required',
            "Seul un administrateur peut modifier l'URL et la clé du service Libry.",
        )), 403

    settings = _load_user_settings(user_id)
    try:
        merged = _merge_settings(settings, data)
    except ValueError as exc:
        return jsonify(_error_body('bad_argument', str(exc))), 400
    _save_user_settings(user_id, merged)
    return jsonify(_settings_payload(merged))


@app.route('/api/admin/settings/librarian', methods=['GET', 'POST'])
def admin_librarian_settings():
    """Lire / définir les réglages libraires (admin seulement).

    Calquée sur les routes ``/api/admin/settings/*`` de ``routes/admin.py``
    (même GET/POST, même masquage de secret que la config SFTP) : c'est ici
    qu'un administrateur règle l'URL et la clé du service Libry.
    """
    guard = _admin_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    if request.method == 'GET':
        return jsonify(_settings_payload(_load_user_settings(user_id)))

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(_error_body('bad_argument', "Corps JSON invalide (objet attendu).")), 400

    settings = _load_user_settings(user_id)
    try:
        merged = _merge_settings(settings, data)
    except ValueError as exc:
        return jsonify(_error_body('bad_argument', str(exc))), 400
    _save_user_settings(user_id, merged)
    return jsonify(_settings_payload(merged))
