"""Relais AI-Helper → pack ComfyUI-AI-Helper (CONFIG PAR UTILISATEUR).

Chaque utilisateur branche SON pack ComfyUI (URL + jeton MCP), stocké dans la
table ``comfy_relays`` (1 ligne par personne, jeton CHIFFRÉ Fernet).
L'ancienne config globale admin reste la « configuration par défaut du
serveur » : elle sert de REPLI (``app_settings.comfy_global_fallback=1`` par
défaut) pour les utilisateurs qui n'ont rien configuré.

La node « AIH Phone Canvas » du pack appaire un téléphone par QR code : le
téléphone dessine dans l'APPLICATION AI-Helper Companion (onglet Dessin), qui
ouvre la session (``GET /aih/draw/<jeton>/image``), se connecte
(``POST /aih/draw/<jeton>/connect``) puis renvoie ses PNG
(``POST /aih/draw/<jeton>``). Le pack n'expose plus de page web de dessin : le
seul client est l'app native. Ce module expose le même service derrière
AI-Helper (joignable de partout, y compris en 4G) en le RELAYANT au pack de
l'utilisateur propriétaire du jeton :

    POST   /api/comfy/draw-links          → le PACK enregistre {token, expires}
    DELETE /api/comfy/draw-links/<jeton>  → le PACK jette le jeton (re-clic)
    GET    /api/comfy/draw/<jeton>            → page d'INFORMATION (aucun appel au pack)
    GET    /api/comfy/draw/<jeton>/image      → {base}/aih/draw/<jeton>/image
    POST   /api/comfy/draw/<jeton>/connect    → {base}/aih/draw/<jeton>/connect
    POST   /api/comfy/draw/<jeton>            → {base}/aih/draw/<jeton> (multipart)
    GET    /api/comfy/draw/<jeton>/node-image/size?...  → {base}/aih/node-image/size
    GET    /api/comfy/node-image/size?...     → idem, config GLOBALE (compat)

``GET /api/comfy/draw/<jeton>`` est l'URL du QR code et du bouton « Copier le
lien » : elle ne relaie RIEN — elle répond une page HTML courte (200) disant
que le lien s'ouvre dans l'application AI-Helper Companion (onglet Dessin).

La SONDE d'état de session de l'app (authentifiée, ``_login_required``) :

    GET    /api/comfy/draw-session/<jeton>    → {base}/aih/draw-session/<jeton>

Le MONITORING de l'app compagnon (AI-Helper-Companion) est relayé derrière le
Bearer de l'app (``_login_required``), avec la config de ``g.user_id`` :

    GET  /api/comfy/monitor          → {base}/aih/monitor   (JSON verbatim, cache 2 s)
    GET  /api/comfy/monitor/preview  → {base}/aih/monitor/preview (octets, 404 relayé)
    GET/POST/DELETE /api/comfy/config      → la config ComfyUI de l'utilisateur
    POST /api/comfy/config/test            → sonde ``GET {base}/aih/monitor``

**TUNNEL INVERSE** (``tunnel_comfy.py``) : le chemin NOMINAL du dessin ne
demande plus qu'AI-Helper puisse joindre le pack. Le pack ouvre un long-poll
sortant et AI-Helper lui CONFIE les requêtes :

    GET  /api/comfy/tunnel/poll[?wait=25&pack_id=<id>]  → FRAME requête | 204
    POST /api/comfy/tunnel/result                       → 200 {"status":"ok"}

``resolve_relay_target`` est LA résolution commune aux routes relayées :
tunnel actif → exécution par le tunnel ; pas de tunnel, ou pas de réponse dans
le délai → HTTP direct (``comfy_relays`` / config globale, comportement
historique). Une URL ComfyUI configurée ici n'est donc plus qu'un REPLI : le
dessin fonctionne avec le seul tunnel, sans aucun 412 ni 503.

**Aucune authentification utilisateur sur les routes de dessin** : le JETON DE
SESSION de dessin (le pack pose son échéance ; elle est bornée ici à
``draw_link_ttl_max_s()``, 24 h par défaut) EST la capacité — c'est le contrat
du pack (``tests/test_no_password.py``) et le téléphone arrive par un QR code,
hors de tout compte AI-Helper. Le jeton est RÉSOLU en ``user_id`` via
``comfy_draw_links`` (alimentée par le pack) ; un jeton inconnu ou expiré reçoit
une réponse GÉNÉRIQUE (aucun oracle sur l'existence d'un utilisateur). En
relais, il n'a PAS de durée d'usage unique (la session du pack est multi-envoi) :
seule son échéance le borne.

Garde-fous :

  1. le ``<jeton>`` est VALIDÉ (22 caractères base64url, la longueur exacte de
     ``secrets.token_urlsafe(16)``) AVANT tout appel sortant — 400 sinon ;
  2. l'URL cible vient de ``comfy_relays`` (validée anti-SSRF à la saisie par
     un non-admin, revalidée à l'exécution → ``X-AIH-Reason: host_forbidden``)
     ou du réglage admin (confiance) : jamais une valeur venue du client ;
  3. délais bornés, réponses bornées, aucune redirection suivie.

Les secrets (jetons MCP) ne sortent JAMAIS : ni dans une réponse HTTP (les GET
n'exposent qu'un aperçu masqué), ni dans un log (toute occurrence est masquée
avant écriture).
"""

import base64
import logging
import math
import os
import re
import threading
from html import escape

import requests
from context import *
from libry_client import is_masked_value, mask_api_key
from security.comfy_url import (
    SETTING_ALLOW_PRIVATE,
    comfy_url_error_message,
    validate_comfy_url,
)
import tunnel_comfy

logger = logging.getLogger('ai_helper')

# ── Réglages (app_settings, saisis dans l'UI admin) ────────────────────

#: URL du pack / de ComfyUI (ex. ``http://comfy:8188``, ``https://comfy.holaf.fr``).
SETTING_BASE_URL = 'comfy_base_url'
#: Jeton MCP du pack (``blobbyMcpToken``), stocké CHIFFRÉ (Fernet).
SETTING_TOKEN = 'comfy_mcp_token'
#: « Servir de repli pour les utilisateurs sans configuration » (1 par défaut).
SETTING_FALLBACK = 'comfy_global_fallback'

#: Replis d'environnement (déploiement conteneurisé), utilisés si le réglage
#: correspondant est vide.
ENV_BASE_URL = 'COMFY_BASE_URL'
ENV_TOKEN = 'COMFY_MCP_TOKEN'

# ── Bornes ────────────────────────────────────────────────────────────

#: Jeton de session du pack : ``secrets.token_urlsafe(16)`` ⇒ 22 caractères.
TOKEN_LENGTH = 22
#: Format STRICT du jeton : base64url, rien d'autre (aucun ``/``, ``..``, ``%``).
TOKEN_RE = re.compile(rf'^[A-Za-z0-9_-]{{{TOKEN_LENGTH}}}$')

#: Paramètres de résolution relayés vers ``/aih/node-image/size`` (liste blanche).
SIZE_PARAMS = (
    'model_type', 'use_hd', 'megapixels', 'multiple_of', 'aspect_ratio', 'orientation',
)

#: Taille maximale d'une réponse JSON relue (défensif : les réelles sont de
#: l'ordre du Kio).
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

#: Durée de vie MAXIMALE d'un jeton de dessin enregistré par le pack (secondes).
#: La session de dessin du pack vit aussi longtemps que la node ComfyUI reste
#: ouverte (seul un délai de 2 min borne l'ÉTABLISSEMENT de la connexion côté
#: pack) : l'échéance du lien doit donc pouvoir être longue. On garde un plafond
#: pour qu'un pack bavard ne pose jamais un jeton éternel.
DRAW_LINK_TTL_MAX_S = 24 * 3600

#: Variable d'environnement qui pilote ce plafond (secondes, défaut
#: :data:`DRAW_LINK_TTL_MAX_S`).
ENV_DRAW_LINK_TTL_MAX_S = 'COMFY_DRAW_LINK_TTL_MAX_S'

#: Taille maximale d'un libellé de config utilisateur (affichage seulement).
MAX_LABEL_LEN = 64

#: Délais (connexion, lecture) bornés.
CONNECT_TIMEOUT_S = 5.0
READ_TIMEOUT_S = 20.0
UPLOAD_TIMEOUT_S = 60.0

#: Délais du TUNNEL INVERSE par nature de requête (secondes). Au-delà, le pack
#: est considéré comme muet : repli sur le HTTP direct (s'il est configuré).
TUNNEL_TIMEOUT_IMAGE_S = 12.0
TUNNEL_TIMEOUT_JSON_S = 8.0
TUNNEL_TIMEOUT_UPLOAD_S = 35.0

#: Statuts de ``POST /aih/draw/{jeton}`` relayés tels quels au téléphone.
#: Tout le reste (redirection, 5xx…) devient un 502 générique : le texte d'une
#: erreur interne du pack (chemins disque…) ne sort jamais vers l'extérieur.
RELAYED_POST_STATUSES = (200, 400, 404, 410, 413)

#: Statuts de ``GET /aih/draw/{jeton}/image`` relayés tels quels : 200 (PNG de
#: l'image courante), 204 (aucune image : canvas vierge), 404 (jeton inconnu),
#: 410 (session expirée).
RELAYED_IMAGE_STATUSES = (200, 204, 404, 410)

#: Statuts de ``POST /aih/draw/{jeton}/connect`` relayés tels quels.
RELAYED_CONNECT_STATUSES = (200, 404, 410)

#: Statuts de ``GET /aih/draw-session/{jeton}`` (sonde, LECTURE SEULE).
RELAYED_SESSION_STATUSES = (200, 404)

#: Plafond de l'image de session relayée (``GET …/image``) : ALIGNÉ sur le
#: plafond de RÉPONSE du tunnel (8 Mio, comme le pack) — une image de node en
#: 2048² dépasse 4 Mio, et un plafond plus bas fermait le canvas en relais alors
#: que le mode direct fonctionnait.
MAX_DRAW_IMAGE_BYTES = 8 * 1024 * 1024

#: Types d'image acceptés pour l'image de session (liste blanche).
DRAW_IMAGE_MIMES = ('image/png',)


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


#: Chemin du relais dont le jeton (capacité de session) est masqué au log.
#: Le motif couvre les SOUS-CHEMINS (``/api/comfy/draw/<jeton>/node-image/size``,
#: ``/api/comfy/draw/<jeton>/image``, ``/api/comfy/draw/<jeton>/connect``) et la
#: gestion des jetons (``/api/comfy/draw-links/<jeton>``,
#: ``/api/comfy/draw-session/<jeton>``).
_RELAY_PATH_RE = re.compile(
    r'^(/api/comfy/(?:draw|draw-links|draw-session)/)[^/]+')


def loggable_path(path):
    """Chemin de requête expurgé de son jeton de dessin (pour les logs).

    Le journal de requêtes d'AI-Helper écrit ``request.path`` pour TOUTES les
    routes ; le jeton de dessin étant dans le chemin, il y serait écrit noir
    sur blanc. On ne garde que le préfixe : le journal dit qu'un téléphone a
    ouvert/rendu un dessin, jamais AVEC QUEL jeton.
    """
    raw = str(path or '')
    return _RELAY_PATH_RE.sub(r'\1••••', raw, count=1)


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


def _truthy(value):
    """Vrai pour ``True``, ``1``, ``'1'``, ``'true'``, ``'on'``… (bool tolérant)."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or '').strip().lower() in ('1', 'true', 'yes', 'on', 'oui')


def comfy_global_fallback_enabled():
    """Vrai si la config GLOBALE sert de repli (défaut : oui).

    Réglage ``app_settings.comfy_global_fallback`` : absent ou vide ⇒ ``1``
    (comportement historique conservé). ``0``/``false`` ⇒ aucun repli : un
    utilisateur sans configuration n'a tout simplement pas de relais.
    """
    raw = _read_setting(SETTING_FALLBACK).strip()
    if not raw:
        return True
    return raw not in ('0', 'false', 'no', 'off')


def comfy_allow_private_hosts_setting():
    """Valeur brute du réglage admin ``comfy_allow_private_hosts`` (liste d'opt-in)."""
    return _read_setting(SETTING_ALLOW_PRIVATE).strip()


def _decrypt_token(stored):
    """Déchiffre un jeton MCP stocké (Fernet) ; ``""`` s'il est illisible.

    Une valeur en clair héritée reste lisible. Le jeton n'est JAMAIS journalisé.
    """
    stored = str(stored or '').strip()
    if not stored:
        return ''
    try:
        return decrypt_api_key(stored) if stored.startswith('gAAAA') else stored
    except Exception:
        logger.warning("[comfy] jeton MCP illisible (chiffrement) — jeton ignoré")
        return ''


def _global_config():
    """Config GLOBALE du serveur : ``(base_url, mcp_token, source)``.

    ``source`` vaut ``'global'`` (réglage admin), ``'env'`` (variable
    d'environnement ``COMFY_BASE_URL``) ou ``'none'``.
    """
    raw = _read_setting(SETTING_BASE_URL)
    stored = _normalize_base_url(raw)
    if stored:
        return stored, comfy_mcp_token(), 'global'
    env = _normalize_base_url(os.environ.get(ENV_BASE_URL))
    if env:
        return env, comfy_mcp_token(), 'env'
    if raw.strip():
        logger.warning(
            "[comfy] réglage « URL du pack » ignoré : http:// ou https:// attendu"
        )
    return '', '', 'none'


def comfy_base_url():
    """URL du pack/ComfyUI de la config GLOBALE (réglage admin, sinon ``COMFY_BASE_URL``).

    Returns:
        str: URL sans slash final, ou ``""`` si rien n'est configuré (les routes
            relais répondent alors 503 avec un message clair).
    """
    return _global_config()[0]


def comfy_mcp_token():
    """Jeton MCP du pack GLOBAL en clair (``""`` s'il n'est pas configuré).

    La valeur stockée est chiffrée (Fernet) ; une valeur en clair héritée reste
    lisible. Le jeton n'est JAMAIS journalisé ni renvoyé par une route.
    """
    token = _decrypt_token(_read_setting(SETTING_TOKEN))
    if not token:
        token = str(os.environ.get(ENV_TOKEN) or '').strip()
    return token


# ── Config PAR UTILISATEUR (table ``comfy_relays``) ────────────────────

def comfy_user_row(user_id):
    """Ligne ``comfy_relays`` de l'utilisateur, ou ``None``.

    Returns:
        dict | None: ``{user_id, base_url, mcp_token_encrypted, label, enabled}``.
    """
    if not user_id:
        return None
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT user_id, base_url, mcp_token_encrypted, label, enabled "
            "FROM comfy_relays WHERE user_id = ?",
            (str(user_id),),
        ).fetchone()
    except Exception:
        return None
    finally:
        conn.close()
    if not row:
        return None
    return {
        'user_id': row['user_id'],
        'base_url': str(row['base_url'] or ''),
        'mcp_token_encrypted': str(row['mcp_token_encrypted'] or ''),
        'label': str(row['label'] or ''),
        'enabled': int(row['enabled'] or 0),
    }


def resolve_comfy_config(user_id=None):
    """Config ComfyUI EFFECTIVE d'un utilisateur : ``(base_url, mcp_token, source)``.

    Ordre de résolution :

      1. la ligne ``comfy_relays`` de l'utilisateur si ``enabled=1`` et
         ``base_url`` non vide ⇒ ``source='user'`` ;
      2. sinon, si ``comfy_global_fallback=1`` (défaut) : le réglage admin
         ``comfy_base_url`` (``'global'``) puis ``COMFY_BASE_URL`` (``'env'``) ;
      3. sinon ``('', '', 'none')``.

    Args:
        user_id (str | None): utilisateur (``None`` ⇒ config du serveur seule).

    Returns:
        tuple[str, str, str]: ``(base_url, mcp_token, source)`` où ``source``
            ∈ ``{'user','global','env','none'}``. ``base_url`` est normalisée
            (sans slash final) ou vide.
    """
    row = comfy_user_row(user_id)
    if row and row['enabled'] == 1:
        base = _normalize_base_url(row['base_url'])
        if base:
            return base, _decrypt_token(row['mcp_token_encrypted']), 'user'
    if not comfy_global_fallback_enabled():
        return '', '', 'none'
    return _global_config()


def runtime_host_error(base_url, source):
    """Motif de refus d'une URL ENREGISTRÉE devenue inacceptable (``""`` si OK).

    La config globale (admin/env) est digne de confiance : politique inchangée.
    Une URL saisie par un utilisateur est REVALIDÉE à chaque exécution (le DNS
    a pu changer, l'opt-in admin a pu être retiré).
    """
    if source != 'user' or not base_url:
        return ''
    return validate_comfy_url(base_url, comfy_allow_private_hosts_setting()) or ''


def _http_target_with_fallback(owner):
    """Config HTTP exploitable pour ``owner`` : URL utilisateur, sinon repli global.

    Une URL PAR UTILISATEUR refusée par la politique anti-SSRF (``http://``,
    hôte privé sans opt-in) n'est PAS une impasse : avec le tunnel inverse, le
    dessin n'a plus besoin de cette URL, elle ne sert que de repli HTTP. On
    tente donc le repli global (``comfy_base_url`` puis ``COMFY_BASE_URL``)
    quand ``comfy_global_fallback`` est actif. Le motif de refus n'est rendu
    (``host_error``) que si AUCUN repli n'est utilisable — l'appelant renvoie
    alors un 403 actionnable.

    Args:
        owner (str | None): propriétaire de la config (``None`` ⇒ serveur seul).

    Returns:
        tuple[str, str, str, str]: ``(base_url, mcp_token, source, host_error)``.
    """
    base, mcp_token, source = resolve_comfy_config(owner)
    host_err = runtime_host_error(base, source)
    if not host_err:
        return base, mcp_token, source, ''
    logger.warning("[comfy] URL du pack par utilisateur refusée : %s", host_err)
    if comfy_global_fallback_enabled():
        gbase, gtoken, gsource = _global_config()
        if gbase:
            logger.warning("[comfy] repli sur la config globale (%s)", gsource)
            return gbase, gtoken, gsource, ''
    return base, mcp_token, source, host_err


# ── Jetons de dessin (table ``comfy_draw_links``) ──────────────────────

def draw_link_ttl_max_s():
    """Plafond d'échéance d'un jeton de dessin (secondes).

    Lu à chaque appel dans ``COMFY_DRAW_LINK_TTL_MAX_S`` (défaut
    :data:`DRAW_LINK_TTL_MAX_S`, 24 h). Une valeur absente, illisible, non
    finie ou négative retombe sur le défaut : on ne désactive jamais le bornage
    par une variable d'environnement mal saisie.

    Returns:
        float: plafond en secondes (> 0).
    """
    default = float(DRAW_LINK_TTL_MAX_S)
    raw = str(os.environ.get(ENV_DRAW_LINK_TTL_MAX_S) or '').strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if not math.isfinite(value) or value <= 0:
        return default
    return value


def _iso_utc(epoch):
    """Horodatage epoch → chaîne ISO 8601 UTC (comparaison lexicographique)."""
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(float(epoch)))


def _purge_expired_links(conn, now=None):
    """Supprime les jetons de dessin expirés (purge paresseuse), sur ``conn``."""
    conn.execute(
        'DELETE FROM comfy_draw_links WHERE expires_at <= ?',
        (_iso_utc(time.time() if now is None else now),),
    )


def draw_link_user_id(token):
    """Propriétaire d'un jeton de dessin (purge paresseuse des expirés), ou ``None``.

    Args:
        token (str): jeton de 22 caractères base64url.

    Returns:
        str | None: le ``user_id`` propriétaire, ou ``None`` si le jeton est
            inconnu, expiré ou malformé.
    """
    if not _token_is_valid(token):
        return None
    conn = get_db()
    try:
        _purge_expired_links(conn)
        row = conn.execute(
            'SELECT user_id FROM comfy_draw_links WHERE token = ?', (token,)
        ).fetchone()
        conn.commit()
    except Exception:
        return None
    finally:
        conn.close()
    return str(row['user_id']) if row else None


def resolve_relay_target(token=None, user_id=None):
    """Cible du relais : TUNNEL INVERSE du pack s'il est actif, sinon HTTP direct.

    Deux entrées selon la route appelante :

      - ``token`` : routes PUBLIQUES du dessin (``/api/comfy/draw*``) — le
        propriétaire vient de ``comfy_draw_links`` (repli global possible) ;
      - ``user_id`` : routes AUTHENTIFIÉES (``/api/comfy/monitor*``).

    Le TUNNEL est PRIORITAIRE : un pack connecté au tunnel peut être injoignable
    en HTTP (box/NAT). La config ``comfy_relays`` / globale est résolue EN
    PARALLÈLE : elle ne sert que de REPLI quand le tunnel n'existe pas ou ne
    répond pas dans le délai. Un tunnel actif suffit donc — aucune URL ComfyUI
    n'est nécessaire côté AI-Helper.

    Une URL PAR UTILISATEUR refusée par la politique anti-SSRF (``http://``,
    hôte privé) ne bloque plus le relais : le repli global est tenté (cf.
    :func:`_http_target_with_fallback`) ; ``host_error`` n'est renseigné que si
    rien n'est exploitable.

    Returns:
        dict: ``{'user_id', 'base', 'mcp_token', 'source', 'tunnel',
            'host_error'}``. ``tunnel`` est vrai si un pack est connecté pour
            cet utilisateur ; ``base`` est vide quand aucune config HTTP n'est
            exploitable ; ``host_error`` porte le motif de refus de l'URL
            utilisateur quand aucun repli n'existe (``""`` sinon).
    """
    if token is not None:
        owner = draw_link_user_id(token)
        if owner:
            base, mcp_token, source, host_err = _http_target_with_fallback(owner)
            return {
                'user_id': owner,
                'base': base,
                'mcp_token': mcp_token,
                'source': source,
                'tunnel': tunnel_comfy.tunnel_active(owner),
                'host_error': host_err,
            }
        if not comfy_global_fallback_enabled():
            return {'user_id': None, 'base': '', 'mcp_token': '', 'source': 'none',
                    'tunnel': False, 'host_error': ''}
        base, mcp_token, source = resolve_comfy_config(None)
        return {'user_id': None, 'base': base, 'mcp_token': mcp_token,
                'source': source, 'tunnel': False, 'host_error': ''}

    base, mcp_token, source, host_err = _http_target_with_fallback(user_id)
    return {
        'user_id': user_id,
        'base': base,
        'mcp_token': mcp_token,
        'source': source,
        'tunnel': tunnel_comfy.tunnel_active(user_id),
        'host_error': host_err,
    }


def _resolve_relay_for_token(token):
    """Config HTTP à utiliser pour relayer un jeton de dessin (compatibilité).

    Conservé pour les appelants historiques : la résolution complète (tunnel
    prioritaire) est :func:`resolve_relay_target`.

    Returns:
        tuple[str, str, str]: ``(base_url, mcp_token, source)``. ``base_url``
            est vide quand aucune config n'est exploitable (pack non configuré
            ou jeton inconnu sans repli global) — l'appelant décide alors entre
            503 (rien n'est configuré nulle part) et 404 générique.
    """
    target = resolve_relay_target(token=token)
    return target['base'], target['mcp_token'], target['source']


# ── Utilitaires de réponse ────────────────────────────────────────────

#: En-tête qui porte le MOTIF machine d'une erreur du relais ("pourquoi").
#: Le compagnon le lit dans ``WebResourceResponse.getResponseHeaders()`` pour
#: afficher la cause réelle (relais non configuré, pack injoignable…) au lieu
#: d'un code HTTP brut. Aucun secret n'y passe : uniquement les codes ci-des-
#: sous.
REASON_HEADER = 'X-AIH-Reason'

#: Motifs d'erreur du relais (valeurs stables, l'app compagnon les connaît).
REASON_TOKEN_INVALID = 'token_invalid'
REASON_TOKEN_UNKNOWN = 'token_unknown'
REASON_RELAY_NOT_CONFIGURED = 'relay_not_configured'
REASON_USER_NOT_CONFIGURED = 'user_not_configured'
REASON_HOST_FORBIDDEN = 'host_forbidden'
REASON_PACK_UNREACHABLE = 'pack_unreachable'
REASON_PACK_TIMEOUT = 'pack_timeout'
REASON_PACK_REDIRECT = 'pack_redirect'
REASON_PACK_STATUS = 'pack_status'
REASON_PACK_TOO_LARGE = 'pack_too_large'
REASON_BAD_REQUEST = 'bad_request'
REASON_PAYLOAD_TOO_LARGE = 'payload_too_large'
#: Motifs propres au TUNNEL INVERSE.
REASON_TUNNEL_TIMEOUT = 'tunnel_timeout'
REASON_TUNNEL_BUSY = 'tunnel_busy'
REASON_TUNNEL_DENIED = 'tunnel_denied'
#: La REQUÊTE dépasse le plafond du tunnel (12 Mio d'octets décodés, miroir du
#: plafond base64 du pack) — refusée ICI, avant le pack.
REASON_TUNNEL_REQUEST_TOO_LARGE = 'tunnel_request_too_large'
#: La RÉPONSE du pack dépasse le plafond du tunnel (8 Mio d'octets décodés).
REASON_TUNNEL_RESPONSE_TOO_LARGE = 'tunnel_response_too_large'
#: Aucun pack n'écoute le tunnel (aucun tunnel enregistré, ou plus aucun
#: long-poll en attente).
REASON_TUNNEL_INACTIVE = 'tunnel_inactive'
#: Le pack a DÉCLARÉ ne pas avoir pu ouvrir le tunnel (clé API / URL du serveur
#: AI-Helper absente côté pack, ou serveur local ComfyUI introuvable).
REASON_TUNNEL_NOT_STARTED = 'tunnel_not_started'

#: Message ACTIONNABLE renvoyé (et affiché TEL QUEL par l'app compagnon) quand
#: l'URL du pack enregistrée pour le compte est refusée par la politique
#: anti-SSRF et qu'aucun repli (tunnel ou config globale) n'est disponible.
#: Il dit quoi faire plutôt que de décrire la politique du serveur.
HOST_FORBIDDEN_MESSAGE = (
    "L'adresse du pack ComfyUI enregistrée dans AI-Helper est refusée "
    "(http ou adresse privée interdits). Deux solutions : indiquez l'adresse "
    "du pack dans les paramètres de l'app (mode direct, rien à configurer ici) "
    "ou demandez à l'admin d'autoriser les hôtes privés "
    "(réglage comfy_allow_private_hosts)."
)

#: Messages ACTIONNABLES du tunnel (aucun repli HTTP disponible). Le texte part
#: TEL QUEL dans le corps ``{"error"}`` : l'app compagnon l'affiche mot pour mot
#: (« Envoi refusé : … (HTTP 504) »). Le motif machine (``X-AIH-Reason``) dit la
#: même chose en une clé stable.
TUNNEL_INACTIVE_MESSAGE = (
    "Le pack ComfyUI n'est pas branché au tunnel AI-Helper : aucun pack n'écoute "
    "le tunnel pour ce compte. Ouvrez la node « Dessiner sur le téléphone » "
    "(c'est la création de la session qui ouvre le tunnel), vérifiez que ComfyUI "
    "tourne, puis relancez le QR code."
)

TUNNEL_NOT_STARTED_MESSAGE = (
    "Le pack ComfyUI n'a pas pu ouvrir le tunnel vers AI-Helper : renseignez "
    "l'URL du serveur et la clé API dans Paramètres ▸ AIH · Compte du pack, "
    "vérifiez que ComfyUI tourne, puis relancez le QR code."
)

TUNNEL_TIMEOUT_MESSAGE = (
    "Le pack ComfyUI n'a pas répondu à temps par le tunnel AI-Helper : "
    "réessayez dans un instant (si cela dure, vérifiez que ComfyUI tourne "
    "et relancez le QR code)."
)


def _tunnel_diagnosis(user_id):
    """``(motif, message)`` quand le tunnel n'a rien rendu et qu'aucun repli HTTP n'existe.

    Le tunnel peut manquer de TROIS façons très différentes, et l'appelant doit
    le dire :

      * le pack a DÉCLARÉ ne pas avoir pu ouvrir le tunnel (``pack_ready=False``
        dans ``POST /api/comfy/draw-links``) → ``tunnel_not_started`` : il faut
        renseigner les credentials AI-Helper du pack ;
      * aucun tunnel enregistré, ou plus aucun long-poll en attente
        (``active`` faux ou ``polling`` faux, ``last_miss='no_poller'``) →
        ``tunnel_inactive`` : le pack n'écoute pas le tunnel (ComfyUI arrêté,
        node non relancée) ;
      * un pack écoute mais n'a pas rendu son résultat dans le délai
        (``last_miss='timeout'``) → ``tunnel_timeout``.

    Returns:
        tuple[str, str]: ``(reason, message)`` — ``message`` est destiné à
        l'utilisateur (corps ``error``), ``reason`` à l'en-tête ``X-AIH-Reason``.
    """
    state = tunnel_comfy.tunnel_status(user_id) if user_id else {}
    if state.get('pack_ready') is False:
        return REASON_TUNNEL_NOT_STARTED, TUNNEL_NOT_STARTED_MESSAGE
    if state.get('last_miss') == 'timeout' \
            or (state.get('active') and state.get('polling')):
        return REASON_TUNNEL_TIMEOUT, TUNNEL_TIMEOUT_MESSAGE
    return REASON_TUNNEL_INACTIVE, TUNNEL_INACTIVE_MESSAGE


def _no_relay_target_response(target):
    """Réponse quand NI tunnel NI URL HTTP n'est exploitable, AVANT tout appel.

    Args:
        target (dict): résultat de :func:`resolve_relay_target`.

    Returns:
        flask.Response | None: la réponse actionnable JSON (504
            ``tunnel_not_started`` ou ``tunnel_inactive``) quand le pack a PARLÉ
            de son tunnel ; ``None`` quand rien n'a jamais été déclaré —
            l'appelant garde alors le comportement historique (503 « relais non
            configuré » ou 404 générique).
    """
    user_id = target.get('user_id')
    state = tunnel_comfy.tunnel_status(user_id) if user_id else {}
    if state.get('pack_ready') is False:
        reason, message = REASON_TUNNEL_NOT_STARTED, TUNNEL_NOT_STARTED_MESSAGE
    elif state.get('active') or state.get('pack_ready') is True:
        reason, message = REASON_TUNNEL_INACTIVE, TUNNEL_INACTIVE_MESSAGE
    else:
        return None
    logger.warning("[comfy] relais : %s", reason)
    return _json_error(message, 504, reason)


def _hard_headers(reason=None):
    """En-têtes durcis de TOUTE réponse du relais (jamais mise en cache).

    Args:
        reason: motif machine optionnel (``REASON_*``) ajouté dans
            ``X-AIH-Reason`` pour qu'un client (le compagnon) sache POURQUOI
            la requête a échoué sans avoir à lire le corps HTML/JSON.
    """
    headers = {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
    }
    if reason:
        headers[REASON_HEADER] = str(reason)
    return headers


def _json_error(message, status, reason=None):
    """Erreur JSON du relais (jamais de corps mis en cache)."""
    response = jsonify({'error': message})
    response.status_code = status
    for name, value in _hard_headers(reason).items():
        response.headers[name] = value
    return response


def _json_error_reason(message, status, reason):
    """Erreur JSON qui expose le motif dans le CORPS (``reason``) ET l'en-tête.

    Contrat des routes du PACK (``POST /api/comfy/draw-links``) : le motif est
    lu dans ``reason`` par le pack, qui le remonte à l'UI ; l'en-tête
    ``X-AIH-Reason`` reste posé pour les autres clients.
    """
    response = jsonify({'error': message, 'reason': reason})
    response.status_code = status
    for name, value in _hard_headers(reason).items():
        response.headers[name] = value
    return response


def _html_error(message, status, reason=None):
    """Page d'erreur minimale du relais — le téléphone reçoit du HTML."""
    body = (
        '<!doctype html><html lang="fr"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<title>Dessin indisponible</title></head><body>'
        f'<h1>Dessin indisponible</h1><p>{escape(str(message))}</p></body></html>'
    )
    response = Response(body, status=status, content_type='text/html; charset=utf-8')
    for name, value in _hard_headers(reason).items():
        response.headers[name] = value
    return response


def _token_is_valid(token):
    """Vrai si ``token`` a EXACTEMENT le format d'un jeton du pack."""
    return isinstance(token, str) and bool(TOKEN_RE.match(token))


#: Message GÉNÉRIQUE d'un jeton de dessin inconnu ou expiré. IDENTIQUE pour un
#: jeton inexistant, un jeton expiré et un jeton valide dont l'utilisateur n'a
#: plus de configuration : aucun oracle sur l'existence d'un utilisateur.
UNKNOWN_TOKEN_MESSAGE = "Lien de dessin introuvable ou expiré."


def _unknown_token_page():
    """404 GÉNÉRIQUE d'un jeton de dessin inconnu/expiré (page HTML)."""
    return _html_error(UNKNOWN_TOKEN_MESSAGE, 404, REASON_TOKEN_UNKNOWN)


def _unknown_token_json():
    """404 GÉNÉRIQUE d'un jeton de dessin inconnu/expiré (corps JSON)."""
    return _json_error(UNKNOWN_TOKEN_MESSAGE, 404, REASON_TOKEN_UNKNOWN)


def _auth_headers(mcp_token):
    """En-têtes serveur→pack (le jeton MCP ne part que s'il est configuré)."""
    headers = {}
    if mcp_token:
        headers['Authorization'] = 'Bearer ' + mcp_token
    return headers


# ── Tunnel inverse (le pack exécute, AI-Helper confie) ─────────────────

class _TunnelRefused(Exception):
    """Le tunnel REFUSE la requête : erreur définitive, SANS repli HTTP."""

    def __init__(self, message, status, reason):
        super().__init__(message)
        self.message = message
        self.status = int(status)
        self.reason = reason


def _tunnel_forward(user_id, method, path, timeout, query=None, headers=None,
                    body=None):
    """Confie UNE requête au TUNNEL INVERSE du pack de ``user_id``.

    Args:
        user_id (str): propriétaire du pack.
        method (str): ``GET`` ou ``POST``.
        path (str): chemin côté pack (``/aih/...``), jamais construit depuis le
            client. Le jeton de dessin y figure : il n'est JAMAIS journalisé.
        timeout (float): budget d'attente du serveur (secondes).
        query (dict | None): paramètres (liste blanche côté appelant).
        headers (dict | None): en-têtes à transmettre (``Content-Type`` seul).
        body (bytes | None): corps binaire, joint en base64 dans la frame.

    Returns:
        tuple[int, dict, bytes] | None: ``(status, headers, body)`` du pack, ou
            ``None`` quand le tunnel n'est pas exploitable à cet instant (aucun
            pack connecté, pas de réponse dans le délai) : l'appelant retombe
            alors sur le HTTP direct.

    Raises:
        _TunnelRefused: refus explicite (file pleine, corps trop gros, pack qui
            répond ``denied`` / ``local_timeout`` / ``too_large``).
    """
    body_b64 = base64.b64encode(body).decode('ascii') if body else None
    frame = {
        'method': method,
        'path': path,
        'query': dict(query or {}),
        'headers': dict(headers or {}),
        'body_b64': body_b64,
    }
    try:
        result = tunnel_comfy.enqueue_job(user_id, frame, timeout)
    except tunnel_comfy.TunnelInactive:
        return None                      # aucun pack connecté → HTTP direct
    except tunnel_comfy.TunnelTimeout:
        logger.warning("[comfy] tunnel : pas de réponse du pack dans le délai")
        return None                      # délai dépassé → HTTP direct
    except tunnel_comfy.TunnelBusy:
        logger.warning("[comfy] tunnel : file pleine")
        raise _TunnelRefused(
            "Le pack ComfyUI est occupé (file du tunnel pleine). Réessayez.",
            503, REASON_TUNNEL_BUSY)
    except tunnel_comfy.FrameTooLarge:
        logger.warning("[comfy] tunnel : corps de requête au-delà du plafond")
        raise _TunnelRefused(
            "Le corps de la requête dépasse le plafond du tunnel (12 Mio).",
            413, REASON_TUNNEL_REQUEST_TOO_LARGE)
    except tunnel_comfy.FrameInvalid:
        logger.warning("[comfy] tunnel : requête hors contrat")
        raise _TunnelRefused("Requête hors contrat du tunnel.", 400, REASON_BAD_REQUEST)

    if result.error == 'denied':
        logger.warning("[comfy] tunnel : requête refusée par le pack")
        raise _TunnelRefused(
            "Le pack ComfyUI a refusé la requête.", 403, REASON_TUNNEL_DENIED)
    if result.error == 'too_large':
        # La requête est DÉJÀ bornée à 12 Mio (ce que le pack accepte) : un
        # ``too_large`` renvoyé par le pack ne peut venir que de la RÉPONSE.
        logger.warning("[comfy] tunnel : réponse du pack au-delà du plafond")
        raise _TunnelRefused(
            "La réponse du pack ComfyUI dépasse le plafond du tunnel (8 Mio).",
            413, REASON_TUNNEL_RESPONSE_TOO_LARGE)
    if result.error == 'local_timeout':
        logger.warning("[comfy] tunnel : le pack n'a pas répondu à temps")
        raise _TunnelRefused(
            "Le serveur ComfyUI n'a pas répondu à temps (tunnel).",
            504, REASON_TUNNEL_TIMEOUT)
    return result.status, result.headers, result.body


# ── Utilitaires des routes jeton (image / connect / session) ──────────

def _draw_pack_call(target, method, pack_path, timeout, label, query=None,
                    headers=None, body=None, token=None):
    """Appelle le pack du PROPRIÉTAIRE du jeton : tunnel d'abord, HTTP direct sinon.

    Args:
        target (dict): résultat de :func:`resolve_relay_target`.
        method (str): ``GET`` ou ``POST``.
        pack_path (str): chemin côté pack (``/aih/draw/<jeton>/image``…),
            toujours construit ici — jamais depuis le client.
        timeout (float): budget d'attente du tunnel (secondes).
        label (str): libellé court pour les logs (jamais de jeton).
        query (dict | None): paramètres (liste blanche de l'appelant).
        headers (dict | None): en-têtes à transmettre (``Content-Type`` seul).
        body (bytes | None): corps binaire éventuel.
        token (str | None): jeton de dessin présent dans ``pack_path`` — masqué
            dans les logs (une exception réseau cite l'URL complète).

    Returns:
        tuple: ``(payload, error)``. ``payload`` vaut ``(status, headers,
            content)`` du pack ; ``error`` est la réponse d'erreur JSON du
            relais à retourner telle quelle, ou ``None`` quand ``payload`` est
            exploitable. Aucun secret n'est journalisé (le chemin porte le jeton).
    """
    base, mcp_token, source = target['base'], target['mcp_token'], target['source']
    payload = None
    if target['tunnel']:
        try:
            payload = _tunnel_forward(
                target['user_id'], method, pack_path, timeout,
                query=query, headers=headers, body=body)
        except _TunnelRefused as exc:
            logger.warning("[comfy] %s : %s", label, exc.reason)
            return None, _json_error(exc.message, exc.status, exc.reason)
        if payload is None and (not base or target['host_error']):
            reason, message = _tunnel_diagnosis(target.get('user_id'))
            logger.warning("[comfy] %s : %s", label, reason)
            return None, _json_error(message, 504, reason)

    if payload is None:
        host_err = runtime_host_error(base, source)
        if host_err:
            logger.warning("[comfy] %s : %s", label, host_err)
            return None, _json_error(
                HOST_FORBIDDEN_MESSAGE, 403, REASON_HOST_FORBIDDEN)
        auth = _auth_headers(mcp_token)
        try:
            if method == 'GET':
                upstream = requests.get(
                    base + pack_path,
                    params=query or None,
                    headers={**auth, **(headers or {})},
                    timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
                    allow_redirects=False,
                )
            else:
                upstream = requests.post(
                    base + pack_path,
                    params=query or None,
                    data=body,
                    headers={**auth, **(headers or {})},
                    timeout=(CONNECT_TIMEOUT_S, UPLOAD_TIMEOUT_S),
                    allow_redirects=False,
                )
        except requests.Timeout:
            logger.warning("[comfy] %s : délai dépassé côté pack", label)
            return None, _json_error(
                "Le serveur ComfyUI n'a pas répondu à temps.", 504,
                REASON_PACK_TIMEOUT)
        except requests.RequestException as exc:
            logger.warning("[comfy] %s : %s", label,
                           redact(str(exc), mcp_token, token))
            return None, _json_error(
                "Le serveur ComfyUI est injoignable.", 502,
                REASON_PACK_UNREACHABLE)
        payload = (int(upstream.status_code), upstream.headers, upstream.content)
    return payload, None


def _draw_json_response(status, content, mcp_token):
    """Réponse JSON du pack relayée telle quelle (corps relu, secrets masqués).

    Returns:
        flask.Response: le JSON du pack au statut ``status``, ou ``{error}`` du
            relais (502) quand le corps n'est pas un objet JSON exploitable ou
            dépasse :data:`MAX_JSON_BYTES`.
    """
    if len(content or b'') > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502,
                           REASON_PACK_TOO_LARGE)
    text = redact((content or b'').decode('utf-8', 'replace'), mcp_token)
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if not isinstance(data, dict):
        return _json_error("Réponse illisible du serveur ComfyUI.", 502,
                           REASON_PACK_STATUS)
    response = jsonify(data)
    response.status_code = status
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


# ── Routes relais (AUCUNE authentification : le jeton est la capacité) ──

#: Phrase de la page d'INFORMATION servie par ``GET /api/comfy/draw/<jeton>``.
DRAW_LINK_INFO_FR = (
    "Ce lien de dessin s'ouvre dans l'application AI-Helper Companion "
    "(onglet Dessin)."
)
DRAW_LINK_INFO_EN = (
    "This drawing link opens in the AI-Helper Companion app (Drawing tab)."
)


def _draw_link_info_page(lang='fr'):
    """Page HTML courte du lien de dessin (AUCUN appel au pack).

    Args:
        lang (str): ``'en'`` pour la phrase anglaise, ``'fr'`` sinon.

    Returns:
        flask.Response: 200 HTML (``no-store``) — le dessin vit dans l'app.
    """
    message = DRAW_LINK_INFO_EN if lang == 'en' else DRAW_LINK_INFO_FR
    title = 'AI-Helper · Drawing' if lang == 'en' else 'AI-Helper · Dessin'
    body = (
        f'<!doctype html><html lang="{escape(lang)}"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>{escape(title)}</title></head><body>'
        f'<h1>{escape(title)}</h1><p>{escape(message)}</p></body></html>'
    )
    response = Response(body, status=200, content_type='text/html; charset=utf-8')
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


@app.route('/api/comfy/draw/<token>', methods=['GET'])
def comfy_draw_page(token):
    """Page d'INFORMATION du lien de dessin (le dessin vit dans l'APP native).

    Le pack n'expose plus de page web de dessin : le téléphone dessine dans
    l'application AI-Helper Companion (onglet Dessin). Cette URL — celle du QR
    code et du bouton « Copier le lien » — ne relaie donc RIEN : elle répond
    une page HTML courte (200, ``no-store``) qui le dit, SANS aucun appel au
    pack (ni tunnel, ni HTTP direct).

    Le jeton est résolu via ``comfy_draw_links`` (purge paresseuse des expirés) :
    un jeton inconnu/expiré, ou un compte sans configuration exploitable ni
    repli, reçoit la réponse GÉNÉRIQUE 404 ``token_unknown`` (aucun oracle).

    Returns:
        flask.Response: 200 page d'information HTML ; 400 ``token_invalid``
            (jeton malformé, avant toute lecture) ; 404 générique
            ``token_unknown``. Le motif part dans l'en-tête ``X-AIH-Reason``.
    """
    if not _token_is_valid(token):
        return _html_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    target = resolve_relay_target(token=token)
    if not target['user_id'] or (not target['base'] and not target['tunnel']):
        return _unknown_token_page()
    lang = 'en' if str(request.args.get('l') or '').strip().lower().startswith('en') else 'fr'
    return _draw_link_info_page(lang)


@app.route('/api/comfy/draw/<token>', methods=['POST'])
def comfy_draw_post(token):
    """Envoi du PNG du téléphone, relayé tel quel vers le pack.

    Le corps multipart (champ ``data`` + les 6 réglages de résolution) et son
    ``Content-Type`` (frontière comprise) sont transmis VERBATIM : le relais ne
    réécrit rien. Le code et le JSON du pack (200/400/404/410/413) sont rendus
    tels quels. La session du pack est MULTI-ENVOI (son compteur ``uploads``
    s'incrémente à chaque image) ; seul un jeton expiré côté pack répond 410.

    Returns:
        flask.Response: le JSON du pack, ou ``{error}`` du relais
            (400 jeton/corps invalide, 413 trop volumineux, 502/504 pack muet,
            503 pack non configuré, 503 ``tunnel_busy``, 504 ``tunnel_timeout``).
    """
    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    target = resolve_relay_target(token=token)
    base, mcp_token, source = target['base'], target['mcp_token'], target['source']
    if not base and not target['tunnel']:
        diagnostic = _no_relay_target_response(target)
        if diagnostic is not None:
            return diagnostic
        if comfy_global_fallback_enabled():
            return _json_error(
                "Le relais de dessin n'est pas configuré sur ce serveur "
                "(réglage « URL du pack ComfyUI » / comfy_base_url).",
                503, REASON_RELAY_NOT_CONFIGURED)
        return _unknown_token_json()

    content_type = str(request.headers.get('Content-Type') or '')
    if not content_type.lower().startswith('multipart/form-data'):
        return _json_error("multipart/form-data attendu.", 400, REASON_BAD_REQUEST)

    declared = request.content_length
    if declared is not None and declared > MAX_UPLOAD_BYTES:
        return _json_error("Image trop volumineuse.", 413, REASON_PAYLOAD_TOO_LARGE)
    try:
        body = _read_request_body(MAX_UPLOAD_BYTES)
    except _TooLargeError:
        return _json_error("Image trop volumineuse.", 413, REASON_PAYLOAD_TOO_LARGE)
    if not body:
        return _json_error("Corps de requête vide.", 400, REASON_BAD_REQUEST)

    payload = None
    if target['tunnel']:
        try:
            payload = _tunnel_forward(
                target['user_id'], 'POST', '/aih/draw/' + token,
                TUNNEL_TIMEOUT_UPLOAD_S,
                headers={'Content-Type': content_type}, body=body)
        except _TunnelRefused as exc:
            logger.warning("[comfy] envoi du dessin : %s", exc.reason)
            return _json_error(exc.message, exc.status, exc.reason)
        if payload is None and (not base or target['host_error']):
            reason, message = _tunnel_diagnosis(target.get('user_id'))
            logger.warning("[comfy] envoi du dessin : %s", reason)
            return _json_error(message, 504, reason)

    if payload is None:
        host_err = runtime_host_error(base, source)
        if host_err:
            logger.warning("[comfy] envoi du dessin : %s", host_err)
            return _json_error(
                HOST_FORBIDDEN_MESSAGE, 403, REASON_HOST_FORBIDDEN)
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
            return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504,
                               REASON_PACK_TIMEOUT)
        except requests.RequestException as exc:
            logger.warning("[comfy] envoi du dessin : %s", redact(str(exc), mcp_token, token))
            return _json_error("Le serveur ComfyUI est injoignable.", 502,
                               REASON_PACK_UNREACHABLE)
        payload = (int(upstream.status_code), upstream.headers, upstream.content)

    status, _headers, content = payload
    if status not in RELAYED_POST_STATUSES:
        # Redirection (vhost protégé), 5xx ou statut inconnu : jamais relayé
        # tel quel (le texte d'une erreur interne du pack ne sort pas d'ici).
        logger.warning("[comfy] envoi du dessin : statut non relayé %d du pack", status)
        return _json_error(
            "Le serveur ComfyUI a refusé l'envoi (réponse inattendue).", 502,
            REASON_PACK_STATUS)
    if len(content or b'') > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502,
                           REASON_PACK_TOO_LARGE)

    # Le corps est relu puis re-sérialisé : c'est l'occasion de garantir
    # qu'aucun secret (jeton MCP) ne ressort, même si le pack le répétait.
    text = redact((content or b'').decode('utf-8', 'replace'), mcp_token)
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


@app.route('/api/comfy/draw/<token>/image', methods=['GET'])
def comfy_draw_image(token):
    """Image courante de la session de dessin, relayée en OCTETS (+ CONNEXION).

    C'est l'appel d'OUVERTURE de l'app native : le pack CONNECTE la session
    (``mark_connected``, idempotent — le QR disparaît dans la node) et rend
    l'image de la session (``image/png``) que l'app retouche au lieu de partir
    d'un canvas vierge.

    Le jeton reste la capacité (aucune authentification utilisateur) ; il est
    résolu via ``comfy_draw_links`` puis relayé au pack du propriétaire, tunnel
    inverse prioritaire, HTTP direct en repli.

    Returns:
        flask.Response: ``200`` + l'image (``image/png``, ``no-store``, plafond
            :data:`MAX_DRAW_IMAGE_BYTES` = 8 Mio) ; ``204`` sans corps (aucune
            image : canvas vierge) ; ``404``/``410`` JSON du pack (jeton inconnu
            / session expirée) ; ou ``{error}`` du relais (400 jeton invalide,
            403 ``host_forbidden``/``tunnel_denied``, 502 ``pack_too_large`` /
            ``pack_status``, 502/504 pack muet, 503 pack non configuré, 503
            ``tunnel_busy``, 504 ``tunnel_timeout`` / ``tunnel_inactive`` /
            ``tunnel_not_started``, 413 ``tunnel_response_too_large``).
    """
    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    target = resolve_relay_target(token=token)
    base, mcp_token = target['base'], target['mcp_token']
    if not base and not target['tunnel']:
        diagnostic = _no_relay_target_response(target)
        if diagnostic is not None:
            return diagnostic
        if comfy_global_fallback_enabled():
            return _json_error(
                "Le relais de dessin n'est pas configuré sur ce serveur "
                "(réglage « URL du pack ComfyUI » / comfy_base_url).",
                503, REASON_RELAY_NOT_CONFIGURED)
        return _unknown_token_json()

    payload, error = _draw_pack_call(
        target, 'GET', '/aih/draw/' + token + '/image', TUNNEL_TIMEOUT_IMAGE_S,
        "image de session", token=token)
    if error is not None:
        return error

    status, headers, content = payload
    if 300 <= status < 400:
        logger.warning("[comfy] image de session : redirection HTTP %d du pack", status)
        return _json_error(
            "Le serveur ComfyUI a répondu par une redirection "
            "(hôte protégé par un portail de connexion ?).", 502, REASON_PACK_REDIRECT)
    if status not in RELAYED_IMAGE_STATUSES:
        logger.warning("[comfy] image de session : statut inattendu %d du pack", status)
        return _json_error(
            f"R\u00e9ponse inattendue du serveur ComfyUI (HTTP {status}).", 502,
            REASON_PACK_STATUS)
    if status == 204:
        # Aucune image : canvas vierge. Corps VIDE, statut passé tel quel.
        response = Response(b'', status=204)
        for name, value in _hard_headers().items():
            response.headers[name] = value
        return response
    if status in (404, 410):
        # Jeton inconnu / session expirée : le JSON du pack (avec son ``state``)
        # est relayé tel quel, le jeton MCP masqué.
        return _draw_json_response(status, content, mcp_token)

    octets = content or b''
    if not octets:
        return _json_error("Image de session vide.", 502, REASON_PACK_STATUS)
    if len(octets) > MAX_DRAW_IMAGE_BYTES:
        logger.warning("[comfy] image de session : %d octets > plafond %d",
                       len(octets), MAX_DRAW_IMAGE_BYTES)
        return _json_error(
            "L'image de session renvoyée par le pack ComfyUI dépasse la taille "
            "maximale relayée (" + str(MAX_DRAW_IMAGE_BYTES // (1024 * 1024)) +
            " Mio).", 502, REASON_PACK_TOO_LARGE)

    mime = str(headers.get('Content-Type') or '').split(';')[0].strip().lower()
    if mime not in DRAW_IMAGE_MIMES:
        mime = _mime_octets(octets)
    if mime not in DRAW_IMAGE_MIMES:
        return _json_error("Type d'image inattendu pour la session de dessin.", 502,
                           REASON_PACK_STATUS)

    response = Response(octets, status=200, content_type=mime)
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


@app.route('/api/comfy/draw/<token>/connect', methods=['POST'])
def comfy_draw_connect(token):
    """Connexion de l'app de dessin à la session, relayée au pack.

    Le pack ne sert plus de page web : l'app se CONNECTE par ce POST
    (idempotent — reconnecter une session déjà connectée rend la même vue).
    Corps de requête : aucun (le jeton porte tout) ; la réponse JSON du pack
    (``{token, state, width, height, …}``) est relayée telle quelle.

    Returns:
        flask.Response: le JSON du pack (200), ses 404/410 (jeton inconnu /
            session expirée), ou ``{error}`` du relais.
    """
    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    target = resolve_relay_target(token=token)
    base, mcp_token = target['base'], target['mcp_token']
    if not base and not target['tunnel']:
        diagnostic = _no_relay_target_response(target)
        if diagnostic is not None:
            return diagnostic
        if comfy_global_fallback_enabled():
            return _json_error(
                "Le relais de dessin n'est pas configuré sur ce serveur "
                "(réglage « URL du pack ComfyUI » / comfy_base_url).",
                503, REASON_RELAY_NOT_CONFIGURED)
        return _unknown_token_json()

    payload, error = _draw_pack_call(
        target, 'POST', '/aih/draw/' + token + '/connect', TUNNEL_TIMEOUT_JSON_S,
        "connexion du dessin", token=token)
    if error is not None:
        return error

    status, _headers, content = payload
    if status not in RELAYED_CONNECT_STATUSES:
        logger.warning("[comfy] connexion du dessin : statut non relayé %d du pack",
                       status)
        return _json_error(
            "Le serveur ComfyUI a refusé la connexion (réponse inattendue).", 502,
            REASON_PACK_STATUS)
    return _draw_json_response(status, content, mcp_token)


@app.route('/api/comfy/draw-session/<token>', methods=['GET'])
def comfy_draw_session(token):
    """État de la session de dessin (``pending``/``connected``/``expired``).

    LECTURE SEULE, sans effet de bord : c'est la sonde du mode relais. Elle
    décrit la SESSION DU PACK d'un utilisateur : elle exige donc le Bearer de
    l'app (``_login_required``) ET un jeton appartenant à CE même utilisateur
    (sinon 404 générique ``token_unknown`` : aucun oracle sur l'existence d'un
    jeton ou d'un utilisateur).

    Returns:
        flask.Response: le JSON du pack (200, 404), ou ``{error}`` du relais
            (400 jeton invalide, 401 sans Bearer, 404 ``token_unknown``,
            502/504 pack muet, 503 pack non configuré).
    """
    guard = _login_required()
    if guard:
        return guard

    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    owner = draw_link_user_id(token)
    if not owner or str(owner) != str(getattr(g, 'user_id', '') or ''):
        return _unknown_token_json()

    target = resolve_relay_target(token=token)
    base, mcp_token = target['base'], target['mcp_token']
    if not base and not target['tunnel']:
        diagnostic = _no_relay_target_response(target)
        if diagnostic is not None:
            return diagnostic
        if comfy_global_fallback_enabled():
            return _json_error(
                "Le relais de dessin n'est pas configuré sur ce serveur "
                "(réglage « URL du pack ComfyUI » / comfy_base_url).",
                503, REASON_RELAY_NOT_CONFIGURED)
        return _unknown_token_json()

    payload, error = _draw_pack_call(
        target, 'GET', '/aih/draw-session/' + token, TUNNEL_TIMEOUT_JSON_S,
        "état de session", token=token)
    if error is not None:
        return error

    status, _headers, content = payload
    if status not in RELAYED_SESSION_STATUSES:
        logger.warning("[comfy] état de session : statut inattendu %d du pack", status)
        return _json_error(
            "Réponse inattendue du serveur ComfyUI.", 502, REASON_PACK_STATUS)
    return _draw_json_response(status, content, mcp_token)


@app.route('/api/comfy/node-image/size', methods=['GET'])
def comfy_node_image_size():
    """Résolution cible relayée au pack GLOBAL (route historique, compat).

    Route HISTORIQUE (compatibilité) : elle utilise la configuration globale du
    serveur. L'app de dessin relayée par jeton utilise désormais la sous-route
    ``/api/comfy/draw/<jeton>/node-image/size`` (pack de l'utilisateur
    propriétaire du jeton).

    L'app interroge ``/aih/node-image/size`` à chaque changement de réglage
    (SOURCE UNIQUE de la formule : le pack). Relayée ici, la même requête
    fonctionne à l'identique derrière AI-Helper. Seuls les 6 réglages de
    résolution sont transmis (liste blanche) : cette route ne relaie rien
    d'autre.

    Returns:
        flask.Response: le JSON du pack (``{width, height}``), ou ``{error}``.
    """
    base, mcp_token, _source = _global_config()
    if not base:
        return _json_error(
            "Le relais de dessin n'est pas configuré sur ce serveur "
            "(réglage « URL du pack ComfyUI » / comfy_base_url).",
            503, REASON_RELAY_NOT_CONFIGURED)
    return _node_image_size_response(base, mcp_token)


def _has_size_params():
    """Vrai si la requête porte AU MOINS un des 6 réglages de résolution."""
    return any(str(request.args.get(name) or '').strip() for name in SIZE_PARAMS)


def _session_size_params(target, token):
    """Les 6 réglages de résolution de la SESSION du jeton (``{}`` si inconnus).

    L'app native demande la résolution cible SANS paramètres (elle n'a que le
    jeton) : sans ce préremplissage, le pack retomberait sur les VALEURS PAR
    DÉFAUT de ses widgets, qui ne sont pas forcément celles de la session. On
    interroge donc ``GET /aih/draw-session/<jeton>`` (champ ``settings``) et on
    transmet les 6 valeurs à ``/aih/node-image/size``. Toute indisponibilité
    (pack muet, 404, JSON illisible) rend ``{}`` : la requête part alors avec
    les 6 clés vides, comportement historique.

    Args:
        target (dict): cible du relais (tunnel prioritaire, HTTP direct sinon).
        token (str): jeton de dessin (capacité de la session).

    Returns:
        dict[str, str]: les 6 clés de :data:`SIZE_PARAMS` (chaînes), ``{}`` si
            aucune information n'a pu être lue.
    """
    if not token or not _token_is_valid(token):
        return {}
    payload, error = _draw_pack_call(
        target, 'GET', '/aih/draw-session/' + token, TUNNEL_TIMEOUT_JSON_S,
        "réglages de session", token=token)
    if error is not None or not payload:
        return {}
    status, _headers, content = payload
    if status != 200 or len(content or b'') > MAX_JSON_BYTES:
        return {}
    try:
        data = json.loads(redact((content or b'').decode('utf-8', 'replace'),
                                 target.get('mcp_token')))
    except ValueError:
        return {}
    settings = data.get('settings') if isinstance(data, dict) else None
    if not isinstance(settings, dict):
        return {}
    out = {}
    for name in SIZE_PARAMS:
        value = settings.get(name)
        if isinstance(value, bool):
            out[name] = 'true' if value else 'false'
        elif value is None or isinstance(value, (dict, list)):
            out[name] = ''
        else:
            out[name] = str(value)
    return out


@app.route('/api/comfy/draw/<token>/node-image/size', methods=['GET'])
def comfy_draw_node_image_size(token):
    """Idem, mais pour le pack de l'utilisateur PROPRIÉTAIRE du jeton.

    L'app de dessin relayée par jeton doit interroger LE MÊME pack que celui qui
    sert le jeton, avec SON jeton MCP. Jeton inconnu/expiré : réponse générique
    (``X-AIH-Reason: token_unknown``) ou repli sur la config globale si
    ``comfy_global_fallback=1``.

    Requête SANS aucun des 6 réglages (cas de l'app native en relais) : les 6
    valeurs sont d'abord lues dans la SESSION du jeton (voir
    :func:`_session_size_params`) pour que la cible soit celle de la session et
    non les valeurs par défaut des widgets du pack.

    Returns:
        flask.Response: le JSON du pack (``{width, height}``), ou ``{error}``.
    """
    if not _token_is_valid(token):
        return _json_error("Lien de dessin invalide.", 400, REASON_TOKEN_INVALID)

    target = resolve_relay_target(token=token)
    base, mcp_token, source = target['base'], target['mcp_token'], target['source']
    if not base and not target['tunnel']:
        diagnostic = _no_relay_target_response(target)
        if diagnostic is not None:
            return diagnostic
        if comfy_global_fallback_enabled():
            return _json_error(
                "Le relais de dessin n'est pas configuré sur ce serveur "
                "(réglage « URL du pack ComfyUI » / comfy_base_url).",
                503, REASON_RELAY_NOT_CONFIGURED)
        return _unknown_token_json()
    params = None
    if not _has_size_params():
        params = _session_size_params(target, token) or None
    return _node_image_size_response(
        base, mcp_token, tunnel_user_id=target['user_id'] if target['tunnel'] else None,
        source=source, host_error=target['host_error'], params=params)


def _node_image_size_response(base, mcp_token, tunnel_user_id=None, source='global',
                              host_error='', params=None):
    """Relaie ``GET {base}/aih/node-image/size`` (liste blanche de paramètres).

    Args:
        base (str): URL du pack en HTTP direct (``""`` si seule la voie tunnel
            est disponible).
        mcp_token (str): jeton MCP du pack (HTTP direct seulement).
        tunnel_user_id (str | None): si fourni, le TUNNEL INVERSE de cet
            utilisateur est tenté EN PREMIER.
        source (str): provenance de ``base`` (``user`` → URL revalidée anti-SSRF).
        host_error (str): motif de refus anti-SSRF de l'URL utilisateur — non
            vide quand AUCUN repli HTTP n'est exploitable (le tunnel reste alors
            la seule voie).
        params (dict | None): les 6 réglages à transmettre ; ``None`` ⇒ lus dans
            la query de la requête (comportement historique).
    """
    if params is None:
        params = {name: str(request.args.get(name) or '') for name in SIZE_PARAMS}

    payload = None
    if tunnel_user_id:
        try:
            payload = _tunnel_forward(tunnel_user_id, 'GET', '/aih/node-image/size',
                                      TUNNEL_TIMEOUT_JSON_S, query=params)
        except _TunnelRefused as exc:
            logger.warning("[comfy] résolution cible : %s", exc.reason)
            return _json_error(exc.message, exc.status, exc.reason)
        if payload is None and (not base or host_error):
            reason, message = _tunnel_diagnosis(tunnel_user_id)
            logger.warning("[comfy] résolution cible : %s", reason)
            return _json_error(message, 504, reason)

    if payload is None:
        host_err = runtime_host_error(base, source)
        if host_err:
            logger.warning("[comfy] résolution cible : %s", host_err)
            return _json_error(
                HOST_FORBIDDEN_MESSAGE, 403, REASON_HOST_FORBIDDEN)
        try:
            upstream = requests.get(
                base + '/aih/node-image/size',
                params=params,
                headers=_auth_headers(mcp_token),
                timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
                allow_redirects=False,
            )
        except requests.Timeout:
            return _json_error("Le serveur ComfyUI n'a pas répondu à temps.", 504,
                               REASON_PACK_TIMEOUT)
        except requests.RequestException as exc:
            logger.warning("[comfy] résolution cible : %s", redact(str(exc), mcp_token))
            return _json_error("Le serveur ComfyUI est injoignable.", 502,
                               REASON_PACK_UNREACHABLE)
        payload = (int(upstream.status_code), upstream.headers, upstream.content)

    status, _headers, content = payload
    if status not in (200, 400):
        logger.warning("[comfy] résolution cible : statut inattendu %d du pack", status)
        return _json_error("Réponse inattendue du serveur ComfyUI.", 502, REASON_PACK_STATUS)
    if len(content or b'') > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502,
                           REASON_PACK_TOO_LARGE)
    try:
        payload = json.loads(redact((content or b'').decode('utf-8', 'replace'), mcp_token))
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return _json_error("Réponse illisible du serveur ComfyUI.", 502, REASON_PACK_STATUS)

    response = jsonify(payload)
    response.status_code = status
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


# ── Jetons de dessin (le PACK déclare / jette ses jetons) ─────────────

@app.route('/api/comfy/draw-links', methods=['POST'])
def comfy_draw_link_create():
    """Enregistre un jeton de dessin pour l'utilisateur authentifié (le PACK).

    Contrat partagé avec le pack ComfyUI (``aih/draw_relay.py`` /
    ``aih/routes.py``) : ``Authorization: Bearer <clé API de l'utilisateur>``
    (le Bearer de l'app fonctionne aussi), corps ``{"token": …, "expires": …}``,
    réponse ``{"status": "ok", "expires_at": <epoch>}``. Le pack appelle cette
    route APRÈS avoir créé sa session côté ComfyUI ; AI-Helper n'apprend ainsi
    QUE « ce jeton appartient à cet utilisateur » (le jeton reste opaque).

    Bornes : ``token`` validé par :data:`TOKEN_RE` AVANT tout travail (400) ;
    ``expires`` (epoch en secondes) borné à ``[maintenant, maintenant +
    draw_link_ttl_max_s()]`` (24 h par défaut) ; l'utilisateur doit avoir une
    configuration ComfyUI exploitable (412 ``user_not_configured`` sinon) — SAUF
    s'il déclare ``"tunnel": true`` (champ additif) : le pack s'engage alors à
    ouvrir le TUNNEL INVERSE, aucune URL ComfyUI n'est requise et le 412 est
    levé. ``"pack_id"`` (additif, optionnel) est conservé dans
    ``comfy_draw_links`` (info UI/debug, jamais un secret). ``"tunnel_ready"``
    (additif, optionnel) dit si le pack a RÉELLEMENT pu ouvrir sa boucle de
    long-poll, et ``"tunnel_reason"`` le code court du motif quand il ne l'a
    pas pu (``no_api_key``, ``no_loopback``…) : le relais répond alors
    ``tunnel_not_started`` au lieu d'un 504 muet. Cet état d'EXÉCUTION vit en
    mémoire (``tunnel_comfy.note_pack_state``), jamais en base.

    UPSERT : un jeton déjà connu voit sa DATE d'expiration mise à jour, jamais
    son propriétaire (pas de détournement de jeton).

    Le corps et le jeton ne sont JAMAIS journalisés.

    Returns:
        flask.Response: ``{"status": "ok", "expires_at": <epoch>}`` (200),
            ou ``{error}`` (400/401/412).
    """
    guard = _login_required()
    if guard:
        return guard

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _json_error_reason('JSON invalide', 400, REASON_BAD_REQUEST)

    token = data.get('token')
    if not isinstance(token, str) or not _token_is_valid(token.strip()):
        return _json_error_reason(
            "« token » invalide : 22 caractères base64url attendus.",
            400, REASON_BAD_REQUEST)
    token = token.strip()

    now = time.time()
    ttl_max = draw_link_ttl_max_s()
    raw_expires = data.get('expires')
    if raw_expires is None or raw_expires == '':
        expires = now + ttl_max
    else:
        if isinstance(raw_expires, bool):
            return _json_error_reason(
                "« expires » doit être un nombre (epoch).", 400, REASON_BAD_REQUEST)
        try:
            expires = float(raw_expires)
        except (TypeError, ValueError):
            return _json_error_reason(
                "« expires » doit être un nombre (epoch).", 400, REASON_BAD_REQUEST)
    # Bornage : jamais dans le passé, jamais au-delà du plafond.
    expires = min(max(expires, now), now + ttl_max)

    base, _mcp_token, source = resolve_comfy_config(g.user_id)
    # ``tunnel: true`` : le pack ouvre le tunnel inverse, aucune URL ComfyUI
    # n'est nécessaire côté AI-Helper (chemin NOMINAL du dessin).
    tunnel_requested = _truthy(data.get('tunnel'))
    if (source == 'none' or not base) and not tunnel_requested:
        # Le motif est dans le CORPS (``reason``, contrat du pack) ET dans
        # l'en-tête ``X-AIH-Reason`` : le pack remonte l'un ou l'autre à l'UI.
        return _json_error_reason(
            "Aucune configuration ComfyUI pour ce compte : renseignez "
            "votre pack dans Paramètres ▸ ComfyUI.",
            412, REASON_USER_NOT_CONFIGURED)

    pack_id = tunnel_comfy.clean_pack_id(data.get('pack_id'))
    # État du tunnel DÉCLARÉ par le pack : un booléen absent (pack plus ancien)
    # ne dit rien → on n'écrase pas un état connu.
    raw_ready = data.get('tunnel_ready')
    if isinstance(raw_ready, bool):
        tunnel_comfy.note_pack_state(g.user_id, raw_ready, data.get('tunnel_reason'))
    conn = get_db()
    try:
        _purge_expired_links(conn, now)
        conn.execute(
            "INSERT INTO comfy_draw_links (token, user_id, expires_at, pack_id) "
            "VALUES (?, ?, ?, ?) "
            "ON CONFLICT(token) DO UPDATE SET expires_at = excluded.expires_at, "
            "pack_id = excluded.pack_id",
            (token, str(g.user_id), _iso_utc(expires), pack_id),
        )
        conn.commit()
    finally:
        conn.close()
    return jsonify({'status': 'ok', 'expires_at': int(expires)})


@app.route('/api/comfy/draw-links/<token>', methods=['DELETE'])
def comfy_draw_link_delete(token):
    """Jette un jeton de dessin (re-clic sur la node) — propriétaire seulement.

    Returns:
        flask.Response: ``{"status": "ok", "deleted": <bool>}`` (200), ou
            ``{error}`` (400/401).
    """
    guard = _login_required()
    if guard:
        return guard
    if not _token_is_valid(token):
        return jsonify({'error': "« token » invalide."}), 400

    conn = get_db()
    try:
        cur = conn.execute(
            'DELETE FROM comfy_draw_links WHERE token = ? AND user_id = ?',
            (token, str(g.user_id)),
        )
        conn.commit()
        deleted = cur.rowcount > 0
    finally:
        conn.close()
    return jsonify({'status': 'ok', 'deleted': bool(deleted)})


# ── Tunnel inverse : le PACK sonde AI-Helper (il est derrière un NAT) ──

@app.route('/api/comfy/tunnel/poll', methods=['GET'])
def comfy_tunnel_poll():
    """LONG-POLL du pack ComfyUI : enregistre le tunnel ET sert un job.

    Contrat partagé avec le pack (``aih/draw_tunnel.py``) :
    ``Authorization: Bearer <clé API de l'utilisateur>`` (le Bearer de l'app
    fonctionne aussi), ``?wait=25&pack_id=<id>``. Le POLL VAUT ENREGISTREMENT
    du tunnel : ``user_id`` = ``g.user_id``, ``pack_id`` vient de la query,
    ``last_seen`` est remis à jour (y compris pendant l'attente).

    Aucun corps n'est journalisé : la frame peut contenir un jeton de dessin
    dans son chemin.

    Returns:
        flask.Response: 200 + FRAME requête ``{v,id,method,path,query,headers,
            body_b64,deadline_ms}``, 204 si rien dans le ``wait``, 401 sans
            Bearer valide.
    """
    guard = _login_required()
    if guard:
        return guard

    frame = tunnel_comfy.poll(
        g.user_id,
        request.args.get('pack_id'),
        request.args.get('wait'),
    )
    response = jsonify(frame) if frame is not None else Response('', status=204)
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


@app.route('/api/comfy/tunnel/result', methods=['POST'])
def comfy_tunnel_result():
    """Résultat d'un job exécuté par le pack (tunnel inverse).

    Le corps est la FRAME RÉSULTAT ``{id,status,headers,body_b64,error}``.
    Bornes : corps binaire ≤ :data:`tunnel_comfy.MAX_RESPONSE_BYTES` (8 Mio
    décodés — miroir du plafond de réponse du pack ; au-delà : 413
    ``tunnel_response_too_large``), en-têtes filtrés par liste blanche,
    ``error`` ∈ {denied, local_timeout, too_large, null}. Le corps de la frame
    n'est JAMAIS journalisé.

    Returns:
        flask.Response: ``{"status": "ok"}`` (200), ou ``{error}`` (400/413/
            401). Un résultat tardif (plus de job in-flight correspondant) est
            accepté et ignoré : le pack reçoit quand même 200.
    """
    guard = _login_required()
    if guard:
        return guard

    # Marge : une frame de 8 Mio de corps fait ~10,7 Mio en base64.
    limit = tunnel_comfy.MAX_RESPONSE_BYTES * 4 // 3 + 65536
    declared = request.content_length
    if declared is not None and declared > limit:
        return _json_error("Résultat de frame trop volumineux.", 413,
                           REASON_TUNNEL_RESPONSE_TOO_LARGE)
    try:
        raw = _read_request_body(limit)
    except _TooLargeError:
        return _json_error("Résultat de frame trop volumineux.", 413,
                           REASON_TUNNEL_RESPONSE_TOO_LARGE)
    try:
        frame = json.loads(raw.decode('utf-8', 'replace')) if raw else None
    except ValueError:
        frame = None
    if not isinstance(frame, dict):
        return _json_error("Frame résultat illisible.", 400, REASON_BAD_REQUEST)

    try:
        tunnel_comfy.post_result(g.user_id, frame)
    except tunnel_comfy.FrameTooLarge:
        logger.warning("[comfy] tunnel : frame résultat au-delà du plafond")
        return _json_error("Corps de frame résultat trop volumineux.", 413,
                           REASON_TUNNEL_RESPONSE_TOO_LARGE)
    except tunnel_comfy.FrameInvalid:
        logger.warning("[comfy] tunnel : frame résultat hors contrat")
        return _json_error("Frame résultat hors contrat.", 400, REASON_BAD_REQUEST)

    response = jsonify({'status': 'ok'})
    for name, value in _hard_headers().items():
        response.headers[name] = value
    return response


# ── Configuration ComfyUI de l'utilisateur courant ────────────────────

def _user_config_payload(user_id):
    """Vue publique (masquée) de la config ComfyUI d'un utilisateur."""
    row = comfy_user_row(user_id)
    stored_base = row['base_url'] if row else ''
    stored_label = row['label'] if row else ''
    enabled = bool(row['enabled']) if row else False
    stored_token = _decrypt_token(row['mcp_token_encrypted']) if row else ''
    base, effective_token, source = resolve_comfy_config(user_id)
    return {
        'base_url': stored_base,
        'label': stored_label,
        'enabled': enabled,
        'configured': bool(stored_base and enabled),
        # Le jeton ne sort JAMAIS en clair : aperçu masqué + présence.
        'token': mask_api_key(stored_token),
        'token_set': bool(stored_token),
        'source': source,
        'effective': {
            'base_url': base,
            'source': source,
            'token_set': bool(effective_token),
        },
        # Tunnel inverse : vue PUBLIQUE (aucun secret). ``active`` = un pack
        # est connecté (long-poll récent) ; ``pack_id`` vient de sa query.
        'tunnel': tunnel_comfy.tunnel_status(user_id),
    }


def _user_config_store(user_id, base_value, token_encrypted, label_value, enabled_value):
    """Écrit la ligne ``comfy_relays`` de l'utilisateur (upsert)."""
    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_relays "
            "(user_id, base_url, mcp_token_encrypted, label, enabled, updated_at) "
            "VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP) "
            "ON CONFLICT(user_id) DO UPDATE SET "
            "base_url = excluded.base_url, "
            "mcp_token_encrypted = excluded.mcp_token_encrypted, "
            "label = excluded.label, "
            "enabled = excluded.enabled, "
            "updated_at = CURRENT_TIMESTAMP",
            (str(user_id), base_value, token_encrypted, label_value, int(enabled_value)),
        )
        conn.commit()
    finally:
        conn.close()


@app.route('/api/comfy/config', methods=['GET', 'POST', 'DELETE'])
def comfy_user_config():
    """Lire / écrire / supprimer LA config ComfyUI de l'utilisateur courant.

    ``g.user_id`` (jamais un ``user_id`` venu du corps de la requête) désigne la
    ligne ``comfy_relays``. Contrat de masque identique à l'écran admin : un
    ``token`` vide ou masqué CONSERVE le jeton enregistré.

    GET    → ``{base_url, label, enabled, token (masqué), token_set, source,
              effective: {base_url, source, token_set}}``
    POST   → enregistre (validation anti-SSRF pour un non-admin) et renvoie
              ``{status: 'ok', …même vue que le GET}``.
    DELETE → supprime la ligne (retour au repli global).

    Returns:
        flask.Response: JSON (401 sans authentification).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = g.user_id

    if request.method == 'DELETE':
        conn = get_db()
        try:
            conn.execute('DELETE FROM comfy_relays WHERE user_id = ?', (str(user_id),))
            conn.commit()
        finally:
            conn.close()
        vider_cache_monitor()
        return jsonify({'status': 'ok'})

    if request.method == 'POST':
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({'error': 'JSON invalide'}), 400

        # « Reprendre la configuration du serveur dans mon compte » : copie
        # EXPLICITE, réservée à un admin — le jeton MCP du serveur ne transite
        # jamais par le navigateur (il est recopié chiffré, côté serveur).
        if _truthy(data.get('copy_server_config')):
            if not is_admin(user_id):
                return jsonify(
                    {'error': "Copie de la configuration du serveur réservée aux administrateurs."}
                ), 403
            server_base = (_normalize_base_url(_read_setting(SETTING_BASE_URL))
                           or _normalize_base_url(os.environ.get(ENV_BASE_URL)))
            if not server_base:
                return jsonify(
                    {'error': "Aucune configuration serveur à reprendre (URL du pack vide)."}
                ), 400
            server_token = _read_setting(SETTING_TOKEN).strip()
            if server_token and not server_token.startswith('gAAAA'):
                server_token = encrypt_api_key(server_token)
            label = data.get('label')
            label = label.strip()[:MAX_LABEL_LEN] if isinstance(label, str) else ''
            _user_config_store(user_id, server_base, server_token,
                               label or 'Configuration du serveur', 1)
            vider_cache_monitor()
            payload = _user_config_payload(user_id)
            payload['status'] = 'ok'
            return jsonify(payload)

        row = comfy_user_row(user_id) or {
            'base_url': '', 'mcp_token_encrypted': '', 'label': '', 'enabled': 1,
        }
        base_value = row['base_url']
        token_encrypted = row['mcp_token_encrypted']
        label_value = row['label']
        enabled_value = row['enabled']

        if 'base_url' in data:
            raw = data.get('base_url')
            if not isinstance(raw, str):
                return jsonify({'error': "« base_url » doit être une chaîne."}), 400
            value = raw.strip().rstrip('/')
            if value:
                if not re.match(r'^https?://', value, re.IGNORECASE):
                    return jsonify(
                        {'error': "« base_url » doit commencer par http:// ou https://."}
                    ), 400
                if not is_admin(user_id):
                    err = validate_comfy_url(value, comfy_allow_private_hosts_setting())
                    if err:
                        return jsonify({'error': comfy_url_error_message(err)}), 400
            base_value = value

        if 'token' in data:
            raw = data.get('token')
            if not isinstance(raw, str):
                return jsonify({'error': "« token » doit être une chaîne."}), 400
            value = raw.strip()
            if value and not is_masked_value(value):
                token_encrypted = encrypt_api_key(value)

        if 'label' in data:
            raw = data.get('label')
            if not isinstance(raw, str):
                return jsonify({'error': "« label » doit être une chaîne."}), 400
            label_value = raw.strip()[:MAX_LABEL_LEN]

        if 'enabled' in data:
            enabled_value = 1 if _truthy(data.get('enabled')) else 0

        _user_config_store(user_id, base_value, token_encrypted, label_value,
                           enabled_value)
        vider_cache_monitor()
        payload = _user_config_payload(user_id)
        payload['status'] = 'ok'
        return jsonify(payload)

    return jsonify(_user_config_payload(user_id))


@app.route('/api/comfy/config/test', methods=['POST'])
def comfy_user_config_test():
    """Sonde la configuration ComfyUI de l'utilisateur courant.

    Appelle ``GET {base}/aih/monitor`` côté serveur (jamais depuis le
    navigateur) avec le jeton MCP de l'utilisateur. Le corps accepte ``base_url``
    et ``token`` pour tester AVANT d'enregistrer (mêmes règles anti-SSRF que
    l'enregistrement ; jeton vide ou masqué ⇒ jeton enregistré).

    Returns:
        flask.Response: ``{ok: true, status: 200}`` ou
            ``{ok: false, error, status?}``.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = g.user_id

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        data = {}

    base, mcp_token, _source = resolve_comfy_config(user_id)

    raw_base = data.get('base_url')
    if isinstance(raw_base, str) and raw_base.strip():
        value = raw_base.strip().rstrip('/')
        if not re.match(r'^https?://', value, re.IGNORECASE):
            return jsonify({'ok': False,
                            'error': "« base_url » doit commencer par http:// ou https://."}), 400
        if not is_admin(user_id):
            err = validate_comfy_url(value, comfy_allow_private_hosts_setting())
            if err:
                return jsonify({'ok': False, 'error': comfy_url_error_message(err)}), 400
        base = value

    raw_token = data.get('token')
    if isinstance(raw_token, str) and raw_token.strip() and not is_masked_value(raw_token):
        mcp_token = raw_token.strip()

    if not base:
        return jsonify({'ok': False,
                        'error': "Aucune URL de pack ComfyUI configurée."})

    try:
        upstream = requests.get(
            base + MONITOR_PATH,
            headers=_auth_headers(mcp_token),
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S),
            allow_redirects=False,
        )
    except requests.Timeout:
        return jsonify({'ok': False, 'status': 504,
                        'error': "Le serveur ComfyUI n'a pas répondu à temps."})
    except requests.RequestException as exc:
        logger.warning("[comfy] test de configuration : %s", redact(str(exc), mcp_token))
        return jsonify({'ok': False,
                        'error': "Le serveur ComfyUI est injoignable."})

    status = int(upstream.status_code)
    if status == 200:
        return jsonify({'ok': True, 'status': 200, 'base_url': base})
    return jsonify({'ok': False, 'status': status,
                    'error': f"Le pack ComfyUI a répondu HTTP {status}."})


# ── Monitoring (app compagnon) : instantané + prévisualisation ────────

#: Cache GLOBAL de l'instantané : ``{'entree': (horodatage, clé, corps)}``.
_MONITOR_CACHE = {'entree': None}
_MONITOR_VERROU = threading.Lock()


def _monitor_cle(base, mcp_token, source='', user_id=None, tunnel=False):
    """Clé de cache : la configuration change ⇒ l'entrée devient caduque.

    Le ``user_id`` ET le drapeau ``tunnel`` en font partie : en tunnel, ``base``
    et ``mcp_token`` sont vides chez tous les utilisateurs — sans eux, deux
    comptes partageraient l'instantané de l'autre.
    """
    return (base, mcp_token, source, str(user_id or ''), bool(tunnel))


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


def _corps_instantane(brut, mcp_token):
    """Corps JSON du pack, VERBATIM ; ``None`` si ce n'est pas un objet JSON.

    Le corps n'est re-sérialisé que dans le seul cas où il répéterait le jeton
    MCP (défense en profondeur : le secret ne sort jamais d'ici).
    """
    brut = brut or b''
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

    Contrairement aux routes de dessin (le jeton de session EST la capacité),
    le monitoring décrit la MACHINE : il exige donc le Bearer de l'app
    (``_login_required``).

    Le corps JSON du pack (``{queue, system, gpu, preview, last_runs}``) revient
    tel quel, sans aucun en-tête du pack ; le relais met l'instantané en cache
    :data:`MONITOR_CACHE_S` (données système, cache global) pour amortir un
    sondage rapide de l'app.

    Returns:
        flask.Response: le JSON du pack (200), ou ``{error}`` du relais
            (401 sans Bearer, 503 pack non configuré, 502/504 pack muet,
            503 ``tunnel_busy``, 504 ``tunnel_timeout``).
    """
    guard = _login_required()
    if guard:
        return guard

    user_id = getattr(g, 'user_id', None)
    target = resolve_relay_target(user_id=user_id)
    base, mcp_token, source = target['base'], target['mcp_token'], target['source']
    if not base and not target['tunnel']:
        return _json_error(
            "Le relais de monitoring n'est pas configuré sur ce serveur "
            "(Paramètres ▸ ComfyUI, ou réglage « URL du pack ComfyUI »).", 503)

    cle = _monitor_cle(base, mcp_token, source, target['user_id'], target['tunnel'])
    en_cache = _monitor_cache_lire(cle)
    if en_cache is not None:
        return _json_verbatim(en_cache, 200)

    payload = None
    if target['tunnel']:
        try:
            payload = _tunnel_forward(target['user_id'], 'GET', MONITOR_PATH,
                                      TUNNEL_TIMEOUT_JSON_S)
        except _TunnelRefused as exc:
            logger.warning("[comfy] monitoring : %s", exc.reason)
            return _json_error(exc.message, exc.status, exc.reason)
        if payload is None and (not base or target['host_error']):
            reason, message = _tunnel_diagnosis(target.get('user_id'))
            logger.warning("[comfy] monitoring : %s", reason)
            return _json_error(message, 504, reason)

    if payload is None:
        host_err = runtime_host_error(base, source)
        if host_err:
            logger.warning("[comfy] monitoring : %s", host_err)
            return _json_error(
                HOST_FORBIDDEN_MESSAGE, 403, REASON_HOST_FORBIDDEN)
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
        payload = (int(upstream.status_code), upstream.headers, upstream.content)

    status, _headers, content = payload
    if status != 200:
        # Redirection (vhost protégé), 5xx ou 503 du pack : jamais relayé tel
        # quel (le texte d'une erreur interne ne sort pas d'AI-Helper).
        logger.warning("[comfy] monitoring : statut inattendu %d du pack", status)
        return _json_error(
            f"Réponse inattendue du serveur ComfyUI (HTTP {status}).", 502)
    if len(content or b'') > MAX_JSON_BYTES:
        return _json_error("Réponse du serveur ComfyUI trop volumineuse.", 502)

    corps = _corps_instantane(content, mcp_token)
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

    user_id = getattr(g, 'user_id', None)
    target = resolve_relay_target(user_id=user_id)
    base, mcp_token, source = target['base'], target['mcp_token'], target['source']
    if not base and not target['tunnel']:
        return _json_error(
            "Le relais de monitoring n'est pas configuré sur ce serveur "
            "(Paramètres ▸ ComfyUI, ou réglage « URL du pack ComfyUI »).", 503)

    payload = None
    if target['tunnel']:
        try:
            payload = _tunnel_forward(target['user_id'], 'GET', MONITOR_PREVIEW_PATH,
                                      TUNNEL_TIMEOUT_JSON_S)
        except _TunnelRefused as exc:
            logger.warning("[comfy] prévisualisation : %s", exc.reason)
            return _json_error(exc.message, exc.status, exc.reason)
        if payload is None and (not base or target['host_error']):
            reason, message = _tunnel_diagnosis(target.get('user_id'))
            logger.warning("[comfy] prévisualisation : %s", reason)
            return _json_error(message, 504, reason)

    if payload is None:
        host_err = runtime_host_error(base, source)
        if host_err:
            logger.warning("[comfy] prévisualisation : %s", host_err)
            return _json_error(
                HOST_FORBIDDEN_MESSAGE, 403, REASON_HOST_FORBIDDEN)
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
        payload = (int(upstream.status_code), upstream.headers, upstream.content)

    status, headers, octets = payload
    if status == 404:
        return _json_error("Aucune image de prévisualisation disponible.", 404)
    if status != 200:
        logger.warning("[comfy] prévisualisation : statut inattendu %d du pack", status)
        return _json_error(
            f"Réponse inattendue du serveur ComfyUI (HTTP {status}).", 502)

    octets = octets or b''
    if not octets:
        return _json_error("Image de prévisualisation vide.", 502)
    if len(octets) > MAX_PREVIEW_BYTES:
        return _json_error("Image de prévisualisation trop volumineuse.", 502)

    mime = str(headers.get('Content-Type') or '').split(';')[0].strip().lower()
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
        _TooLargeError: si le corps dépasse ``limit``.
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

def _count_users_configured():
    """Nombre de comptes ayant une configuration ComfyUI UTILISABLE.

    Une ligne ``comfy_relays`` avec ``base_url`` vide ou ``enabled=0`` ne rend
    aucun service : elle n'est pas comptée.
    """
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT COUNT(*) FROM comfy_relays "
            "WHERE base_url <> '' AND enabled = 1"
        ).fetchone()
    except Exception:
        return 0
    finally:
        conn.close()
    return int(row[0] or 0) if row else 0


@app.route('/api/admin/settings/comfy', methods=['GET', 'POST'])
def admin_comfy_settings():
    """Lire / définir les réglages du relais ComfyUI (admin seulement).

    C'est la « configuration par défaut du serveur » : elle ne s'applique qu'aux
    utilisateurs qui n'ont pas leur propre pack (cf. ``comfy_relays``), et
    seulement si ``comfy_global_fallback=1``.

    Réglages :

      - ``base_url`` : URL du pack / de ComfyUI (``http://…`` ou ``https://…``) ;
      - ``token``    : le ``blobbyMcpToken`` du pack, envoyé en
        ``Authorization: Bearer`` lors des appels serveur→pack ;
      - ``fallback_enabled`` : « servir de repli pour les utilisateurs sans
        configuration » (``comfy_global_fallback``, défaut 1) ;
      - ``comfy_allow_private_hosts`` : hôtes/IP/CIDR privés autorisés pour les
        ``base_url`` saisies par un NON-ADMIN (liste séparée par des virgules,
        ``1``/``*`` = tout hôte privé).

    Le jeton est stocké CHIFFRÉ (Fernet, comme le mot de passe SFTP) et n'est
    JAMAIS renvoyé : le GET expose un aperçu masqué (``••••1234``) et un drapeau
    de présence. Un envoi vide (ou un texte de masquage) CONSERVE le jeton
    courant — sinon l'UI, qui n'affiche que le masque, l'effacerait à chaque
    enregistrement.

    Returns:
        flask.Response: JSON (GET : réglages publics + ``fallback_enabled`` +
            ``users_configured`` ; POST : ``{status}``).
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
            if 'fallback_enabled' in data:
                # « Servir de repli pour les utilisateurs sans configuration ».
                _write_setting(
                    conn, SETTING_FALLBACK,
                    '1' if _truthy(data.get('fallback_enabled')) else '0',
                )
            if 'comfy_allow_private_hosts' in data:
                raw = data.get('comfy_allow_private_hosts')
                if not isinstance(raw, str):
                    return jsonify({
                        'error': "« comfy_allow_private_hosts » doit être une chaîne "
                                 "(hôtes/IP/CIDR séparés par des virgules)."
                    }), 400
                _write_setting(conn, SETTING_ALLOW_PRIVATE, raw.strip())
            conn.commit()
        finally:
            conn.close()
        vider_cache_monitor()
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
        # « Configuration par défaut du serveur » : repli + opt-in hôtes privés
        # + nombre d'utilisateurs ayant leur propre pack.
        'fallback_enabled': comfy_global_fallback_enabled(),
        'comfy_allow_private_hosts': comfy_allow_private_hosts_setting(),
        'users_configured': _count_users_configured(),
    })
