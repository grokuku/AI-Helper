"""Routes miniPaint — éditeur d'images EXTERNE, vendoré et pinné (v5.0.1).

Pourquoi ce module : la galerie web n'édite plus les images avec la brique
historique `.edt` (contrôles maison) mais envoie l'image vers **miniPaint**
(viliusle/miniPaint, licence MIT), un éditeur complet qui tourne dans le
navigateur. Le pack ComfyUI n'est PAS concerné : la portée est le site web.

Ce que fait ce module (et RIEN de plus) :

  1. il SERT le vendor, hors de ``frontend/`` — le catch-all ``/<path:path>``
     de ``app.py`` sert ``frontend/`` sans en-tête de sécurité maîtrisé ; ici
     la CSP est posée explicitement sur CHAQUE réponse du vendor ;
  2. il expose les RÉGLAGES de l'outil (``app_settings``) : activé, URL de
     montage, langue — modifiables dans l'UI Admin, jamais dans un fichier.

SÉCURITÉ — à lire avant de toucher à ce module :

  * L'iframe de l'éditeur est **SAME-ORIGIN** : c'est une OBLIGATION de
    miniPaint (son API JS est ``iframe.contentWindow.miniPaint`` — un
    ``postMessage`` n'existe pas dans la 5.0.1). Le cookie de session part
    donc avec la requête de l'iframe et l'API peut ``fetch`` les médias
    ``/api/media/<id>/download``. Conséquence : ne JAMAIS servir ce vendor
    depuis une origine tierce, et garder ``sandbox`` avec
    ``allow-same-origin`` (sans lui, l'API JS est inaccessible) ;
  * la CSP du vendor est RESTRICTIVE là où ça compte : ``connect-src`` n'OUVRE
    que les origines réellement appelées par le paquet — les poids de modèles
    IA (``https://huggingface.co``, qui redirige vers son CDN
    ``https://*.hf.co``) et la recherche d'images « Pixabay »
    (``https://pixabay.com/api``). Tout le reste (``img-src``, ``worker-src``,
    ``frame-src 'none'``, ``object-src 'none'``, ``base-uri``, ``form-action``)
    reste verrouillé : la CSP borne toujours le RÉSEAU et les cadres ;
  * les routes du vendor ne portent PAS ``_login_required`` : même régime que
    ``/js/*`` ou ``/css/*`` (des fichiers statiques). L'accès au site est
    gardé en amont par Authentik ; le vendor lui-même ne contient AUCUNE
    donnée utilisateur ;
  * ``Cache-Control: public, max-age=31536000, immutable`` n'est posé QUE sur
    les fichiers versionnés du vendor (jamais sur ``index.html``, qui doit
    rester ``no-cache`` pour suivre une mise à jour de version) ;
  * le vendor n'est JAMAIS modifié sur place : ``manifest.json`` porte le
    sha256 de chaque fichier et ``tests/test_minipaint_static.py`` le
    recalcule (toute altération rougit).

Aucune dépendance nouvelle : tout est dans la bibliothèque standard + Flask.
"""

import logging

from werkzeug.exceptions import NotFound

from context import *

# ── Vendor (version PINNÉE) ───────────────────────────────────────────

#: Version de miniPaint effectivement vendorée (dossier ``minipaint_vendor/5.0.1``).
MINIPAINT_VERSION = '5.0.1'

#: Racine des vendors (hors ``frontend/`` : voir l'en-tête du module).
MINIPAINT_VENDOR_ROOT = BASE_DIR / 'minipaint_vendor'

#: Dossier servi sur ``/minipaint/`` : la version épinglée, pas « la dernière ».
MINIPAINT_VENDOR_DIR = MINIPAINT_VENDOR_ROOT / MINIPAINT_VERSION

#: Manifeste d'intégrité (fichier → sha256 + taille), vérifié par les tests.
MINIPAINT_MANIFEST = MINIPAINT_VENDOR_DIR / 'manifest.json'

#: En-tête ``Content-Security-Policy`` posé sur TOUTE réponse du vendor.
#:
#: ``connect-src`` est la seule directive qui s'ouvre vers Internet, et elle
#: n'ouvre QUE ce que miniPaint 5.0.1 appelle réellement (relevé dans
#: ``dist/bundle.js`` et ``dist/617.bundle.js``) :
#:
#:   * ``https://huggingface.co`` — poids ONNX du module IA, au premier usage
#:     (``.../viliusl/minipaint-models/resolve/<rev>/*.onnx``) ;
#:   * ``https://*.hf.co`` — la requête ci-dessus répond 302 vers le CDN de
#:     Hugging Face (mesuré : ``us.aws.cdn.hf.co``) et la CSP est ré-évaluée à
#:     chaque saut de redirection ;
#:   * ``https://pixabay.com`` — recherche d'images en ligne (``/api/?key=…``).
#:
#: Le reste est INCHANGÉ et reste verrouillé : ``img-src``, ``worker-src``,
#: ``frame-src 'none'``, ``object-src 'none'``, ``base-uri 'self'``,
#: ``form-action 'none'``. ``'unsafe-inline'`` et ``'unsafe-eval'`` sont imposés
#: par le paquet (script inline de thème dans ``index.html``, bundle webpack +
#: onnxruntime) — c'est du code TIERS, figé par version et vérifié par sha256 :
#: la CSP n'est pas un bac à sable de plus, elle borne le RÉSEAU et les cadres.
#: ``'unsafe-eval'`` couvre déjà la compilation WebAssembly d'onnxruntime (les
#: ``.wasm`` sont servis par le vendor, donc en ``'self'``) : inutile d'ajouter
#: ``'wasm-unsafe-eval'``.
MINIPAINT_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob:; "
    "font-src 'self' data:; "
    "connect-src 'self' https://huggingface.co https://*.hf.co https://pixabay.com; "
    "worker-src 'self' blob:; "
    "frame-src 'none'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'none'"
)

#: ``Cache-Control`` de l'entrée HTML : jamais mise en cache (elle doit suivre
#: une montée de version du vendor, sinon le navigateur garde l'ancien bundle).
MINIPAINT_INDEX_CACHE = 'no-cache'

#: ``Cache-Control`` des fichiers du vendor : versionnés → immuables.
MINIPAINT_ASSET_CACHE = 'public, max-age=31536000, immutable'

# ── Réglages (``app_settings``) ───────────────────────────────────────

MINIPAINT_DEFAULT_URL = '/minipaint/'
MINIPAINT_DEFAULT_LANG = 'fr'

#: Codes de langue RÉELLEMENT servis par la release 5.0.1 (dictionnaires
#: ``languages/*.json`` du paquet). ``?lang=xx`` hors de cette liste fait
#: échouer le chargement du dictionnaire dans miniPaint (« can not find
#: dictionary ») → on refuse la valeur plutôt que de la laisser passer.
MINIPAINT_LANGS = (
    'fr', 'en-gb', 'de', 'es', 'it', 'nl', 'pt', 'ru', 'ja', 'ko',
    'zh', 'tr', 'lt', 'el', 'ar',
)

_RE_SETTING = (
    ('minipaint_enabled', None),      # None = défaut calculé (vendor présent ?)
    ('minipaint_url', MINIPAINT_DEFAULT_URL),
    ('minipaint_lang', MINIPAINT_DEFAULT_LANG),
)


def minipaint_vendor_present():
    """Le vendor est-il réellement installé (``index.html`` + ``dist/``) ?

    Détection DYNAMIQUE (aucun cache de module) : déposer une nouvelle
    version du vendor prend effet sans redémarrer le process.
    """
    try:
        return (
            (MINIPAINT_VENDOR_DIR / 'index.html').is_file()
            and (MINIPAINT_VENDOR_DIR / 'dist').is_dir()
        )
    except OSError:
        return False


def minipaint_available():
    """L'outil peut-il être SERVI par ce serveur (vendor présent) ?"""
    return bool(minipaint_vendor_present())


def validate_minipaint_url(raw):
    """Valide et normalise l'URL de montage de l'outil.

    Règles (refus EXPLICITE, jamais de correction silencieuse d'une valeur
    dangereuse) :

      * chaîne non vide, sans espace ni caractère de contrôle ;
      * chemin ABSOLU du site (``/…``) — une URL relative ou une origine
        externe (``https://…``, ``//hôte``) est refusée : l'iframe DOIT rester
        same-origin (l'API JS de miniPaint n'existe pas en cross-origin) ;
      * pas de ``..`` ni de ``\\`` ;
      * le ``/`` final est ajOUTÉ (sans lui, les chemins relatifs du paquet
        ``dist/…`` se résoudraient un cran trop haut).

    Returns:
        tuple[str | None, str | None]: ``(url_normalisee, erreur)``.
    """
    if not isinstance(raw, str):
        return None, "URL invalide : texte attendu."
    value = raw.strip()
    if not value:
        return None, "URL invalide : valeur vide."
    if any(ch.isspace() or ord(ch) < 0x20 for ch in value):
        return None, "URL invalide : aucun espace ni caractère de contrôle."
    if not value.startswith('/'):
        return None, "URL invalide : elle doit commencer par « / » (chemin du site)."
    if value.startswith('//'):
        return None, "URL invalide : « // » désigne une autre origine (interdit)."
    if '\\' in value:
        return None, "URL invalide : barre oblique inversée interdite."
    if '..' in value.split('/'):
        return None, "URL invalide : « .. » interdit."
    if not value.endswith('/'):
        value += '/'
    return value, None


def validate_minipaint_lang(raw):
    """Valide un code de langue (liste figée des dictionnaires du paquet)."""
    if not isinstance(raw, str):
        return None, "Langue invalide."
    value = raw.strip().lower().replace('_', '-')
    if value not in MINIPAINT_LANGS:
        return None, (
            "Langue non prise en charge (valeurs acceptées : "
            + ', '.join(MINIPAINT_LANGS) + ")."
        )
    return value, None


def get_minipaint_settings():
    """Réglages courants de l'outil externe (défauts + valeurs en base).

    Returns:
        dict: ``{'enabled': bool, 'url': str, 'lang': str, 'available': bool}``.
        ``enabled`` vaut ``1`` par défaut SI le vendor est présent, ``0``
        sinon : un serveur sans vendor n'affiche jamais un bouton mort.
    """
    rows = {}
    try:
        conn = get_db()
        try:
            for key in ('minipaint_enabled', 'minipaint_url', 'minipaint_lang'):
                row = conn.execute(
                    "SELECT value FROM app_settings WHERE key = ?", (key,)
                ).fetchone()
                if row is not None and row[0] is not None:
                    rows[key] = str(row[0])
        finally:
            conn.close()
    except Exception:
        logging.exception("[minipaint] lecture des réglages impossible")

    available = minipaint_available()
    enabled_raw = rows.get('minipaint_enabled')
    if enabled_raw is None:
        enabled = available
    else:
        enabled = enabled_raw.strip() in ('1', 'true', 'True', 'yes', 'on')

    url = rows.get('minipaint_url') or MINIPAINT_DEFAULT_URL
    checked_url, url_err = validate_minipaint_url(url)
    if url_err:                      # valeur en base corrompue → défaut sain
        logging.warning("[minipaint] URL en base invalide (%s) → défaut", url_err)
        url = MINIPAINT_DEFAULT_URL
    else:
        url = checked_url

    lang = rows.get('minipaint_lang') or MINIPAINT_DEFAULT_LANG
    checked_lang, lang_err = validate_minipaint_lang(lang)
    lang = checked_lang if not lang_err else MINIPAINT_DEFAULT_LANG

    return {'enabled': bool(enabled), 'url': url, 'lang': lang, 'available': available}


def minipaint_capabilities():
    """Bloc ``minipaint`` exposé par ``GET /api/media/export/capabilities``.

    L'UI décide sur ces QUATRE faits, jamais sur une supposition : l'outil est
    activé (``enabled``), le serveur le sert vraiment (``available``), où il
    est monté (``url``) et dans quelle langue l'ouvrir (``lang``).
    """
    settings = get_minipaint_settings()
    return {
        'enabled': settings['enabled'],
        'url': settings['url'],
        'lang': settings['lang'],
        'available': settings['available'],
        # Formats que ``/api/media/init`` accepte pour une image (miroir de
        # ``_EXT_BY_KIND['image']`` dans routes/media.py) : l'UI refuse les
        # autres AVANT l'upload et le dit.
        'formats': ['png', 'jpg', 'webp'],
    }


# ── Routes du vendor ──────────────────────────────────────────────────

def _vendor_headers(response, cache_control):
    """Pose CSP + cache sur une réponse du vendor (une seule porte d'entrée)."""
    response.headers['Content-Security-Policy'] = MINIPAINT_CSP
    response.headers['Cache-Control'] = cache_control
    # Le vendor ne doit jamais être encadré par un tiers, ni deviner un type
    # MIME : on verrouille le sniffing (js/css/svg servis tels quels).
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'same-origin'
    return response


@app.route('/minipaint')
def minipaint_root_redirect():
    """``/minipaint`` → ``/minipaint/`` (les chemins relatifs du paquet en dépendent)."""
    return redirect('/minipaint/')


@app.route('/minipaint/')
def minipaint_index():
    """Sert l'entrée HTML de l'outil (``no-cache`` : elle suit la version)."""
    if not minipaint_available():
        return jsonify({'error': "Éditeur externe (miniPaint) non installé sur ce serveur."}), 404
    response = send_from_directory(str(MINIPAINT_VENDOR_DIR), 'index.html')
    return _vendor_headers(response, MINIPAINT_INDEX_CACHE)


@app.route('/minipaint/<path:filename>')
def minipaint_asset(filename):
    """Sert un fichier du vendor (``dist/``, ``images/``, licence).

    Préfixe STATIQUE ``/minipaint/`` : il a la précédence sur le catch-all
    ``/<path:path>`` de ``app.py`` (règle plus spécifique) — vérifié par
    ``tests/test_minipaint_static.py``. ``send_from_directory`` confine le
    chemin (aucune sortie du dossier du vendor).
    """
    try:
        response = send_from_directory(str(MINIPAINT_VENDOR_DIR), filename)
    except NotFound:
        # 404 du vendor : même en-tête de sécurité qu'une réponse servie
        # (aucune page d'erreur hors CSP sous le préfixe /minipaint/).
        response = jsonify({'error': 'Fichier introuvable dans le vendor miniPaint.'})
        response.status_code = 404
        return _vendor_headers(response, MINIPAINT_INDEX_CACHE)
    return _vendor_headers(response, MINIPAINT_ASSET_CACHE)
