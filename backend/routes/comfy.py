"""Relais AI-Helper → pack ComfyUI-AI-Helper pour la page de dessin smartphone.

La node « AIH Phone Canvas » du pack appaire un téléphone par QR code : le
téléphone ouvre une PAGE de dessin (``aih/phone_draw_page.py``) puis renvoie un
PNG (``POST /aih/draw/<jeton>``). Servie par le pack, cette page vit sur
l'origine de ComfyUI — derrière Authentik, donc injoignable d'un téléphone en
4G. Ce module expose le même service derrière AI-Helper (joignable de partout)
en le RELAYANT au pack :

    GET  /api/comfy/draw/<jeton>[?l=fr|en]  → {COMFY_BASE_URL}/aih/draw/<jeton>
    POST /api/comfy/draw/<jeton>            → {COMFY_BASE_URL}/aih/draw/<jeton>
    GET  /api/comfy/node-image/size?...     → {COMFY_BASE_URL}/aih/node-image/size

Le MONITORING de l'app compagnon (AI-Helper-Companion) est relayé par les deux
mêmes motifs, mais DERRIÈRE le Bearer de l'app (``_login_required``) :

    GET  /api/comfy/monitor          → {COMFY_BASE_URL}/aih/monitor   (JSON verbatim, cache 2 s)
    GET  /api/comfy/monitor/preview  → {COMFY_BASE_URL}/aih/monitor/preview (octets, 404 relayé)


**Aucune authentification utilisateur sur ces trois routes** : le JETON À USAGE
UNIQUE (TTL 15 min, consommé au premier envoi) EST la capacité — c'est le contrat
du pack (``tests/test_no_password.py``) et le téléphone arrive par un QR code,
hors de tout compte AI-Helper.

Trois garde-fous, dans cet ordre :

  1. le ``<jeton>`` est VALIDÉ (22 caractères base64url, la longueur exacte de
     ``secrets.token_urlsafe(16)``) AVANT tout appel sortant — 400 sinon ;
  2. l'URL cible est construite depuis ``COMFY_BASE_URL`` (réglage admin, jamais
     une valeur venue du client) : aucun SSRF possible ;
  3. délais bornés, réponses bornées, aucune redirection suivie.

Les secrets (``COMFY_MCP_TOKEN`` — le ``blobbyMcpToken`` du pack) ne sortent
JAMAIS : ni dans une réponse HTTP (le GET admin n'expose qu'un aperçu masqué),
ni dans un log (toute occurrence est masquée avant écriture).
"""

import logging
import os
import re
import threading
from html import escape

import requests
from context import *
from libry_client import is_masked_value, mask_api_key

logger = logging.getLogger('ai_helper')

# ── Réglages (app_settings, saisis dans l'UI admin) ────────────────────

#: URL du pack / de ComfyUI (ex. ``http://comfy:8188``, ``https://comfy.holaf.fr``).
SETTING_BASE_URL = 'comfy_base_url'
#: Jeton MCP du pack (``blobbyMcpToken``), stocké CHIFFRÉ (Fernet).
SETTING_TOKEN = 'comfy_mcp_token'

#: Replis d'environnement (déploiement conteneurisé), utilisés si le réglage
#: correspondant est vide.
ENV_BASE_URL = 'COMFY_BASE_URL'
ENV_TOKEN = 'COMFY_MCP_TOKEN'

# ── Bornes ────────────────────────────────────────────────────────────

#: Jeton de session du pack : ``secrets.token_urlsafe(16)`` ⇒ 22 caractères.
TOKEN_LENGTH = 22
#: Format STRICT du jeton : base64url, rien d'autre (aucun ``/``, ``..``, ``%``).
TOKEN_RE = re.compile(rf'^[A-Za-z0-9_-]{{{TOKEN_LENGTH}}}$')

#: En-têtes du pack relayés au téléphone (LISTE BLANCHE : rien d'autre ne sort).
RELAYED_HEADERS = (
    'Content-Security-Policy',
    'Cache-Control',
    'X-Robots-Tag',
    'Referrer-Policy',
    'X-Content-Type-Options',
)

#: Paramètres de résolution relayés vers ``/aih/node-image/size`` (liste blanche).
SIZE_PARAMS = (
    'model_type', 'use_hd', 'megapixels', 'multiple_of', 'aspect_ratio', 'orientation',
)

#: Tailles maximales relues (défensif : les réelles sont de l'ordre du Kio).
MAX_HTML_BYTES = 1_048_576
MAX_JSON_BYTES = 262_144
#: Plafond d'une image de prévisualisation relayée (le pack borne à 2 Mio).
MAX_PREVIEW_BYTES = 4 * 1024 * 1024

#: Chemins du pack consommés par le monitoring (jamais construits depuis le client).
MONITOR_PATH = '/aih/monitor'
MONITOR_PREVIEW_PATH = '/aih/monitor/preview'

#: Types d'image acceptés pour la prévisualisation (liste blanche).
PREVIEW_MIMES = ('image/jpeg', 'image/png', 'image/webp')

#: Durée du cache serveur de l'instantané de monitoring (secondes).
#: Les données sont SYSTÈME (aucune donnée d'utilisateur) : un cache GLOBAL suffit,
#: l'app peut sonder à 1 Hz sans multiplier les allers-retours vers le pack.
MONITOR_CACHE_S = 2.0
#: Plafond du corps d'envoi : AU-DESSUS du plafond du pack (64 Mio par défaut)
#: pour que son refus (413) soit relayé tel quel plutôt que coupé ici.
MAX_UPLOAD_BYTES = 72 * 1024 * 1024

#: Délais (connexion, lecture) bornés.
CONNECT_TIMEOUT_S = 5.0
READ_TIMEOUT_S = 20.0
UPLOAD_TIMEOUT_S = 60.0

#: Statuts de ``POST /aih/draw/{jeton}`` relayés tels quels au téléphone.
#: Tout le reste (redirection, 5xx…) devient un 502 générique : le texte d'une
#: erreur interne du pack (chemins disque…) ne sort jamais vers l'extérieur.
RELAYED_POST_STATUSES = (200, 400, 404, 410, 413)

#: Statuts de ``GET /aih/draw/{jeton}`` relayés tels quels (page et pages
#: d'erreur du pack : introuvable 404, expirée/déjà utilisée 410).
RELAYED_GET_STATUSES = (200, 404, 410)


class _TooLargeError(Exception):
    """Corps de requête entrante au-delà de ``MAX_UPLOAD_BYTES``."""


# ── Masquage ──────────────────────────────────────────────────────────

def redact(text, *secrets_):
    """Retire toute occurrence d'un secret d'un texte destiné au log.

    Défense en profondeur : aucun message de ce module ne devrait contenir un
    jeton, mais une exception réseau (qui cite l'URL) ou un corps tiers peut le
    répéter — on le masque alors systématiquement.
    """
    out = str(text or '')
    for secret in secrets_:
        secret = str(secret or '')
        if secret and len(secret) >= 4 and secret in out:
            out = out.replace(secret, '••••')
    return out


#: Chemin du relais dont le jeton (capacité à usage unique) est masqué au log.
_RELAY_PATH_RE = re.compile(r'^(/api/comfy/draw/)[^/]+$')


def loggable_path(path):
    """Chemin de requête expurgé de son jeton de dessin (pour les logs).

    Le journal de requêtes d'AI-Helper écrit ``request.path`` pour TOUTES les
    routes ; le jeton de dessin étant dans le chemin, il y serait écrit noir
    sur blanc. On ne garde que le préfixe : le journal dit qu'un téléphone a
    ouvert/rendu un dessin, jamais AVEC QUEL jeton.
    """
    raw = str(path or '')
    match = _RELAY_PATH_RE.match(raw)
    if not match:
        return raw
    return match.group(1) + '••••'


# ── Configuration ─────────────────────────────────────────────────────

def _read_setting(key):
    """Valeur brute d'un réglage ``app_settings`` (``""`` si absent)."""
    conn = get_db()
    try:
        row = conn.execute('SELECT value FROM app_settings WHERE key = ?', (key,)).fetchone()
    finally:
        conn.close()
    if not row:
        return ''
    return str(row[0] or '')


def _write_setting(conn, key, value):
    """Écrit un réglage ``app_settings`` (upsert) sur une connexion ouverte."""
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def _normalize_base_url(raw):
    """URL de base normalisée (sans slash final), ou ``""`` si inutilisable."""
    value = str(raw or '').strip().rstrip('/')
    if not value:
        return ''
    if not re.match(r'^https?://', value, re.IGNORECASE):
        return ''
    return value


def comfy_base_url():
    """URL du pack/ComfyUI effective (réglage admin, sinon ``COMFY_BASE_URL``).

    Returns:
        str: URL sans slash final, ou ``""`` si rien n'est configuré (les routes
            relais répondent alors 503 avec un message clair).
    """
    raw = _read_setting(SETTING_BASE_URL)
    stored = _normalize_base_url(raw)
    if stored:
        return stored
    env = _normalize_base_url(os.environ.get(ENV_BASE_URL))
    if env:
        return env
    if raw.strip():
        logger.warning(
            "[comfy] réglage « URL du pack » ignoré : http:// ou https:// attendu"
        )
    return ''


def comfy_mcp_token():
    """Jeton MCP du pack en clair (``""`` s'il n'est pas configuré).

    La valeur stockée est chiffrée (Fernet) ; une valeur en clair héritée reste
    lisible. Le jeton n'est JAMAIS journalisé ni renvoyé par une route.
    """
    stored = _read_setting(SETTING_TOKEN).strip()
    token = ''
    if stored:
        try:
            token = decrypt_api_key(stored) if stored.startswith('gAAAA') else stored
        except Exception:
            logger.warning("[comfy] jeton MCP illisible (chiffrement) — jeton ignoré")
            token = ''
    if not token:
        token = str(os.environ.get(ENV_TOKEN) or '').strip()
    return token


# ── Utilitaires de réponse ────────────────────────────────────────────

def _hard_headers():
    """En-têtes durcis de TOUTE réponse du relais (jamais mise en cache)."""
    return {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
    }


def _json_error(message, status):
    """Erreur JSON du relais (jamais de corps mis en cache)."""
    response = jsonify({'error': message})
    response.status_code = status
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


def _html_error(message, status):
    """Page d'erreur minimale du relais — le téléphone reçoit du HTML."""
    body = (
        '<!doctype html><html lang="fr"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<title>Dessin indisponible</title></head><body>'
        f'<h1>Dessin indisponible</h1><p>{escape(str(message))}</p></body></html>'
    )
    response = Response(body, status=status, content_type='text/html; charset=utf-8')
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


def _token_is_valid(token):
    """Vrai si ``token`` a EXACTEMENT le format d'un jeton du pack."""
    return isinstance(token, str) and bool(TOKEN_RE.match(token))


def _auth_headers(mcp_token):
    """En-têtes serveur→pack (le jeton MCP ne part que s'il est configuré)."""
    headers = {}
    if mcp_token:
        headers['Authorization'] = 'Bearer ' + mcp_token
    return headers


def _relay_headers(upstream_headers):
    """En-têtes du pack à relayer (liste blanche stricte)."""
    out = {}
    for name in RELAYED_HEADERS:
        value = upstream_headers.get(name)
        if value:
            out[name] = value
    return out


# ── Routes relais (AUCUNE authentification : le jeton est la capacité) ──

@app.route('/api/comfy/draw/<token>', methods=['GET'])
def comfy_draw_page(token):
    """Page de dessin du téléphone, relayée depuis le pack.

    Le ``<jeton>`` est validé AVANT tout appel sortant, l'URL cible est
    construite depuis ``COMFY_BASE_URL`` (jamais depuis le client). Les
    en-têtes durcis du pack (CSP, ``no-store``, ``noindex``…) sont relayés.

    Returns:
        flask.Response: la page HTML du pack (ou sa page 404/410), ou une page
            d'erreur du relais (400 jeton invalide, 502/504 pack muet,
            503 pack non configuré).
    """
    if not _token_is_valid(token):
        return _html_error("Lien de dessin invalide.", 400)

    base = comfy_base_url()
    if not base:
        return _html_error(
            "Le relais de dessin n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI »).", 503)

    lang = 'en' if str(request.args.get('l') or '').strip().lower().startswith('en') else 'fr'
    mcp_token = comfy_mcp_token()
    try:
        upstream = requests.get(
            base + '/aih/draw/' + token,
            params={'l': lang},
            headers=_auth_headers(mcp_token),
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        logger.warning("[comfy] page de dessin : délai dépassé côté pack")
        return _html_error("Le serveur ComfyUI n'a pas répondu à temps.", 504)
    except requests.RequestException as exc:
        logger.warning("[comfy] page de dessin : %s", redact(str(exc), mcp_token, token))
        return _html_error("Le serveur ComfyUI est injoignable.", 502)

    status = int(upstream.status_code)
    if 300 <= status < 400:
        # Un vhost protégé (Authentik) répond par une redirection vers sa page
        # de connexion : la relayer enverrait le téléphone se connecter.
        logger.warning("[comfy] page de dessin : redirection HTTP %d du pack", status)
        return _html_error(
            "Le serveur ComfyUI a répondu par une redirection "
            "(hôte protégé par un portail de connexion ?).", 502)
    if status not in RELAYED_GET_STATUSES:
        logger.warning("[comfy] page de dessin : statut inattendu %d du pack", status)
        return _html_error(
            f"Réponse inattendue du serveur ComfyUI (HTTP {status}).", 502)
    if len(upstream.content) > MAX_HTML_BYTES:
        return _html_error("La page renvoyée par ComfyUI est trop volumineuse.", 502)

    response = Response(upstream.content, status=status,
                        content_type='text/html; charset=utf-8')
    for name, value in _relay_headers(upstream.headers).items():
        response.headers[name] = value
    # Le jeton de la page est à USAGE UNIQUE : jamais de cache, quoi que dise
    # l'amont.
    response.headers['Cache-Control'] = 'no-store'
    response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    return response


@app.route('/api/comfy/draw/<token>', methods=['POST'])
def comfy_draw_post(token):
    """Envoi du PNG du téléphone, relayé tel quel vers le pack.

    Le corps multipart (champ ``data`` + les 6 réglages de résolution) et son
    ``Content-Type`` (frontière comprise) sont transmis VERBATIM : le relais ne
    réécrit rien. Le code et le JSON du pack (200/400/404/410/413) sont rendus
    tels quels ; l'usage unique (410 au 2e envoi) reste donc la règle.

    Returns:
        flask.Response: le JSON du pack, ou ``{error}`` du relais
            (400 jeton/corps invalide, 413 trop volumineux, 502/504 pack muet,
            503 pack non configuré).
    """
    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400)

    base = comfy_base_url()
    if not base:
        return _json_error(
            "Le relais de dessin n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI »).", 503)

    content_type = str(request.headers.get('Content-Type') or '')
    if not content_type.lower().startswith('multipart/form-data'):
        return _json_error("multipart/form-data attendu.", 400)

    declared = request.content_length
    if declared is not None and declared > MAX_UPLOAD_BYTES:
        return _json_error("Image trop volumineuse.", 413)
    try:
        body = _read_request_body(MAX_UPLOAD_BYTES)
    except _TooLarge:
        return _json_error("Image trop volumineuse.", 413)
    if not body:
        return _json_error("Corps de requête vide.", 400)

    mcp_token = comfy_mcp_token()
    headers = {'Content-Type': content_type}
    headers.update(_auth_headers(mcp_token))
    try:
        upstream = requests.post(
            base + '/aih/draw/' + token,
            data=body,
            headers=headers,
            timeout=(CONNECT_TIMEOUT_S, UPLOAD_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        logger.warning("[comfy] envoi du dessin : délai dépassé côté pack")
        return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504)
    except requests.RequestException as exc:
        logger.warning("[comfy] envoi du dessin : %s", redact(str(exc), mcp_token, token))
        return _json_error("Le serveur ComfyUI est injoignable.", 502)

    status = int(upstream.status_code)
    if status not in RELAYED_POST_STATUSES:
        # Redirection (vhost protégé), 5xx ou statut inconnu : jamais relayé
        # tel quel (le texte d'une erreur interne du pack ne sort pas d'ici).
        logger.warning("[comfy] envoi du dessin : statut non relayé %d du pack", status)
        return _json_error(
            "Le serveur ComfyUI a refusé l'envoi (réponse inattendue).", 502)
    if len(upstream.content) > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502)

    # Le corps est relu puis re-sérialisé : c'est l'occasion de garantir
    # qu'aucun secret (jeton MCP) ne ressort, même si le pack le répétait.
    text = redact(upstream.text, mcp_token)
    try:
        payload = json.loads(text)
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return _json_error("Réponse illisible du serveur ComfyUI.", 502)

    response = jsonify(payload)
    response.status_code = status
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


@app.route('/api/comfy/node-image/size', methods=['GET'])
def comfy_node_image_size():
    """Résolution cible demandée par la page de dessin, relayée au pack.

    La page de dessin interroge ``/aih/node-image/size`` à chaque changement de
    réglage (SOURCE UNIQUE de la formule : le pack). Relayée ici, la même page
    fonctionne à l'identique derrière AI-Helper. Seuls les 6 réglages de
    résolution sont transmis (liste blanche) : cette route ne relaie rien
    d'autre.

    Returns:
        flask.Response: le JSON du pack (``{width, height}``), ou ``{error}``.
    """
    base = comfy_base_url()
    if not base:
        return _json_error(
            "Le relais de dessin n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI »).", 503)

    params = {name: str(request.args.get(name) or '') for name in SIZE_PARAMS}
    mcp_token = comfy_mcp_token()
    try:
        upstream = requests.get(
            base + '/aih/node-image/size',
            params=params,
            headers=_auth_headers(mcp_token),
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504)
    except requests.RequestException as exc:
        logger.warning("[comfy] résolution cible : %s", redact(str(exc), mcp_token))
        return _json_error("Le serveur ComfyUI est injoignable.", 502)

    status = int(upstream.status_code)
    if status not in (200, 400):
        logger.warning("[comfy] résolution cible : statut inattendu %d du pack", status)
        return _json_error("Réponse inattendue du serveur ComfyUI.", 502)
    if len(upstream.content) > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502)
    try:
        payload = json.loads(redact(upstream.text, mcp_token))
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return _json_error("Réponse illisible du serveur ComfyUI.", 502)

    response = jsonify(payload)
    response.status_code = status
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


# ── Monitoring (app compagnon) : instantané + prévisualisation ────────

#: Cache GLOBAL de l'instantané : ``{'entree': (horodatage, clé, corps)}``.
_MONITOR_CACHE = {'entree': None}
_MONITOR_VERROU = threading.Lock()


def _monitor_cle(base, mcp_token):
    """Clé de cache : la configuration change ⇒ l'entrée devient caduque."""
    return (base, mcp_token)


def vider_cache_monitor():
    """Oublie l'instantané en cache (tests, ou changement de configuration)."""
    with _MONITOR_VERROU:
        _MONITOR_CACHE['entree'] = None


def _monitor_cache_lire(cle):
    """Corps en cache pour ``cle`` s'il a moins de ``MONITOR_CACHE_S``, sinon None."""
    with _MONITOR_VERROU:
        entree = _MONITOR_CACHE.get('entree')
        if not entree:
            return None
        horodatage, cle_cache, corps = entree
        if cle_cache != cle or (time.monotonic() - horodatage) >= MONITOR_CACHE_S:
            return None
        return corps


def _monitor_cache_ecrire(cle, corps):
    """Range le corps de l'instantané en cache (une seule entrée, globale)."""
    with _MONITOR_VERROU:
        _MONITOR_CACHE['entree'] = (time.monotonic(), cle, corps)


def _json_verbatim(corps, status):
    """Réponse JSON dont le corps est rendu VERBATIM (aucun en-tête du pack)."""
    response = Response(corps, status=status, content_type='application/json')
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


def _corps_instantane(upstream, mcp_token):
    """Corps JSON du pack, VERBATIM ; ``None`` si ce n'est pas un objet JSON.

    Le corps n'est re-sérialisé que dans le seul cas où il répéterait le jeton
    MCP (défense en profondeur : le secret ne sort jamais d'ici).
    """
    brut = upstream.content or b''
    texte = brut.decode('utf-8', 'replace')
    try:
        payload = json.loads(texte)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    if mcp_token and mcp_token in texte:
        logger.warning("[comfy] monitoring : le jeton MCP figurait dans la réponse du pack")
        return json.dumps(json.loads(redact(texte, mcp_token))).encode('utf-8')
    return brut


def _mime_octets(octets):
    """Type MIME déduit des octets magiques (repli si le pack n'en donne pas)."""
    if octets.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if octets.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if len(octets) >= 12 and octets[:4] == b'RIFF' and octets[8:12] == b'WEBP':
        return 'image/webp'
    return ''


@app.route('/api/comfy/monitor', methods=['GET'])
def comfy_monitor():
    """Instantané de monitoring du pack, relayé VERBATIM à l'app compagnon.

    Contrairement aux routes de la page de dessin (le jeton à usage unique EST
    la capacité), le monitoring décrit la MACHINE : il exige donc le Bearer de
    l'app (``_login_required``).

    Le corps JSON du pack (``{queue, system, gpu, preview, last_runs}``) revient
    tel quel, sans aucun en-tête du pack ; le relais met l'instantané en cache
    :data:`MONITOR_CACHE_S` (données système, cache global) pour amortir un
    sondage rapide de l'app.

    Returns:
        flask.Response: le JSON du pack (200), ou ``{error}`` du relais
            (401 sans Bearer, 503 pack non configuré, 502/504 pack muet).
    """
    guard = _login_required()
    if guard:
        return guard

    base = comfy_base_url()
    if not base:
        return _json_error(
            "Le relais de monitoring n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI »).", 503)

    mcp_token = comfy_mcp_token()
    cle = _monitor_cle(base, mcp_token)
    en_cache = _monitor_cache_lire(cle)
    if en_cache is not None:
        return _json_verbatim(en_cache, 200)

    try:
        upstream = requests.get(
            base + MONITOR_PATH,
            headers=_auth_headers(mcp_token),
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        logger.warning("[comfy] monitoring : délai dépassé côté pack")
        return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504)
    except requests.RequestException as exc:
        logger.warning("[comfy] monitoring : %s", redact(str(exc), mcp_token))
        return _json_error("Le serveur ComfyUI est injoignable.", 502)

    status = int(upstream.status_code)
    if status != 200:
        # Redirection (vhost protégé), 5xx ou 503 du pack : jamais relayé tel
        # quel (le texte d'une erreur interne ne sort pas d'AI-Helper).
        logger.warning("[comfy] monitoring : statut inattendu %d du pack", status)
        return _json_error(
            f"Réponse inattendue du serveur ComfyUI (HTTP {status}).", 502)
    if len(upstream.content or b'') > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502)

    corps = _corps_instantane(upstream, mcp_token)
    if corps is None:
        return _json_error("Réponse illisible du serveur ComfyUI.", 502)
    _monitor_cache_ecrire(cle, corps)
    return _json_verbatim(corps, 200)


@app.route('/api/comfy/monitor/preview', methods=['GET'])
def comfy_monitor_preview():
    """Dernière image de prévisualisation du pack, relayée en OCTETS.

    Le 404 du pack (aucune trame en mémoire) est relayé comme tel : l'app
    distingue « rien à afficher » d'une panne. L'image n'est JAMAIS mise en
    cache (``no-store``) : c'est une trame vivante, rafraîchie à chaque rendu.

    Returns:
        flask.Response: l'image (200, ``image/jpeg``/``image/webp``/``image/png``),
            ou ``{error}`` du relais (401, 404, 503, 502/504).
    """
    guard = _login_required()
    if guard:
        return guard

    base = comfy_base_url()
    if not base:
        return _json_error(
            "Le relais de monitoring n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI »).", 503)

    mcp_token = comfy_mcp_token()
    try:
        upstream = requests.get(
            base + MONITOR_PREVIEW_PATH,
            headers=_auth_headers(mcp_token),
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        logger.warning("[comfy] prévisualisation : délai dépassé côté pack")
        return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504)
    except requests.RequestException as exc:
        logger.warning("[comfy] prévisualisation : %s", redact(str(exc), mcp_token))
        return _json_error("Le serveur ComfyUI est injoignable.", 502)

    status = int(upstream.status_code)
    if status == 404:
        return _json_error("Aucune image de prévisualisation disponible.", 404)
    if status != 200:
        logger.warning("[comfy] prévisualisation : statut inattendu %d du pack", status)
        return _json_error(
            f"Réponse inattendue du serveur ComfyUI (HTTP {status}).", 502)

    octets = upstream.content or b''
    if not octets:
        return _json_error("Image de prévisualisation vide.", 502)
    if len(octets) > MAX_PREVIEW_BYTES:
        return _json_error("Image de prévisualisation trop volumineuse.", 502)

    mime = str(upstream.headers.get('Content-Type') or '').split(';')[0].strip().lower()
    if mime not in PREVIEW_MIMES:
        mime = _mime_octets(octets)
    if mime not in PREVIEW_MIMES:
        return _json_error(
            "Type d'image inattendu pour la prévisualisation.", 502)

    response = Response(octets, status=200, content_type=mime)
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


def _read_request_body(limit):
    """Lit le corps de la requête entrante en mémoire, borné à ``limit`` octets.

    Args:
        limit (int): Nombre maximal d'octets accepté.

    Returns:
        bytes: le corps brut (frontière multipart comprise).

    Raises:
        _TooLarge: si le corps dépasse ``limit``.
    """
    stream = request.stream
    buf = bytearray()
    while True:
        chunk = stream.read(64 * 1024)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > limit:
            raise _TooLargeError()
    return bytes(buf)


# ── Réglages (admin seulement) ────────────────────────────────────────

@app.route('/api/admin/settings/comfy', methods=['GET', 'POST'])
def admin_comfy_settings():
    """Lire / définir les réglages du relais ComfyUI (admin seulement).

    Deux réglages, et rien d'autre :

      - ``base_url`` : URL du pack / de ComfyUI (``http://…`` ou ``https://…``) ;
      - ``token``    : le ``blobbyMcpToken`` du pack, envoyé en
        ``Authorization: Bearer`` lors des appels serveur→pack.

    Le jeton est stocké CHIFFRÉ (Fernet, comme le mot de passe SFTP) et n'est
    JAMAIS renvoyé : le GET expose un aperçu masqué (``••••1234``) et un drapeau
    de présence. Un envoi vide (ou un texte de masquage) CONSERVE le jeton
    courant — sinon l'UI, qui n'affiche que le masque, l'effacerait à chaque
    enregistrement.

    Returns:
        flask.Response: JSON (GET : réglages publics ; POST : ``{status}``).
    """
    guard = _admin_required()
    if guard:
        return guard

    if request.method == 'POST':
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({'error': 'JSON invalide'}), 400
        conn = get_db()
        try:
            if 'base_url' in data:
                raw = data.get('base_url')
                if not isinstance(raw, str):
                    return jsonify({'error': "« base_url » doit être une chaîne."}), 400
                value = raw.strip().rstrip('/')
                if value and not re.match(r'^https?://', value, re.IGNORECASE):
                    return jsonify(
                        {'error': "« base_url » doit commencer par http:// ou https://."}
                    ), 400
                _write_setting(conn, SETTING_BASE_URL, value)
            if 'token' in data:
                raw = data.get('token')
                if not isinstance(raw, str):
                    return jsonify({'error': "« token » doit être une chaîne."}), 400
                value = raw.strip()
                if value and not is_masked_value(value):
                    _write_setting(conn, SETTING_TOKEN, encrypt_api_key(value))
            conn.commit()
        finally:
            conn.close()
        return jsonify({'status': 'ok'})

    stored_base = _read_setting(SETTING_BASE_URL).strip()
    stored_token = _read_setting(SETTING_TOKEN).strip()
    token = comfy_mcp_token()
    return jsonify({
        'base_url': stored_base,
        'base_url_effective': comfy_base_url(),
        'base_url_from_env': not stored_base and bool(os.environ.get(ENV_BASE_URL)),
        # Le jeton ne sort JAMAIS en clair : aperçu masqué + présence.
        'token': mask_api_key(token),
        'token_set': bool(token),
        'token_from_env': not stored_token and bool(os.environ.get(ENV_TOKEN)),
    })
