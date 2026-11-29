"""Client REST du service Libry — transposition Python du patron Pi-Web.

Référence (spécification) : ``Pi-Web/backend/src/libry/client.ts``. Même
découpage : erreurs TYPÉES à codes nommés, configuration résolue à chaque appel
(aucun cache), et **la clé API ne sort JAMAIS** — ni dans un message d'erreur,
ni dans un log, ni dans une réponse HTTP.

Périmètre de ce module : la SEULE route dont AI-Helper a besoin, la lecture de
page web.

    POST {base}/api/librarian/read   { url, offset?, limit? }
      → { url, finalUrl, title, text, totalChars, offset, truncated, contentType }

Auth SORTANTE : en-tête ``X-API-Key: libry_…`` (Libry accepte aussi un Bearer).
Erreurs de lecture : corps ``{error, code, url}`` avec un code TYPÉ
(``INVALID_URL`` / ``BLOCKED_URL`` / ``TOO_LARGE`` / ``NOT_TEXT`` / ``TIMEOUT`` /
``TOO_MANY_REDIRECTS`` / ``DNS`` / ``NETWORK`` / ``HTTP_<n>``) — ces codes sont
relayés tels quels à l'appelant (``LibryError.libry_code``) pour que la route
puisse les traduire sans jamais relayer le texte anglais de Libry.

``/archive`` est volontairement ABSENT : il écrirait dans la bibliothèque
partagée de Libry.
"""

import logging
import os

import requests

logger = logging.getLogger('ai_helper')

# ── Constantes de configuration ────────────────────────────────────────

# URL réelle du service en production (celle qu'utilise déjà Pi-Web).
DEFAULT_LIBRY_URL = "http://10.10.0.5:3007"

# DOIT rester > LIBRY_READ_TIMEOUT_MS côté Libry (15 s) : sinon le client
# couperait avant que Libry ne rende son 504 typé ``TIMEOUT``.
DEFAULT_TIMEOUT_S = 20.0

READ_PATH = "/api/librarian/read"

# Préfixe d'une clé masquée (``••••1234``) : une valeur de masquage n'est JAMAIS
# une clé — l'envoyer produirait un 401 incompréhensible.
MASK_PREFIX = "••••"

# Codes d'erreur du CLIENT (jamais confondus avec les codes typés de Libry).
URL_MISSING = "url_missing"
KEY_MISSING = "key_missing"
UNAUTHORIZED = "unauthorized"
UNREACHABLE = "unreachable"
TIMEOUT = "timeout"
HTTP_ERROR = "http_error"
BAD_RESPONSE = "bad_response"

LIBRY_ERROR_CODES = (
    URL_MISSING, KEY_MISSING, UNAUTHORIZED, UNREACHABLE, TIMEOUT, HTTP_ERROR, BAD_RESPONSE,
)

# Codes TYPÉS de lecture renvoyés par Libry (``PageReadError``). Un code de cette
# famille accompagné d'un 403 signifie « URL bloquée », PAS « clé refusée ».
FETCH_ERROR_CODES = frozenset({
    "INVALID_URL", "BLOCKED_URL", "TOO_LARGE", "NOT_TEXT", "TIMEOUT",
    "TOO_MANY_REDIRECTS", "DNS", "NETWORK", "INVALID_ARGUMENT", "INTERNAL",
})


class LibryError(Exception):
    """Échec d'appel Libry, porteur d'un code STABLE (jamais d'un secret).

    Attributes:
        code (str): Code client (``url_missing``/``key_missing``/``unauthorized``/
            ``unreachable``/``timeout``/``http_error``/``bad_response``).
        status (int | None): Statut HTTP renvoyé par Libry, si applicable.
        libry_code (str | None): Code TYPÉ de Libry (``BLOCKED_URL``…), si présent.
    """

    def __init__(self, message, code, status=None, libry_code=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.libry_code = libry_code


# ── Configuration ──────────────────────────────────────────────────────

def normalize_base_url(url):
    """Normalise une URL de base Libry (retire les slashs de fin)."""
    return str(url or "").strip().rstrip("/")


def mask_api_key(api_key):
    """Vue MASQUÉE d'une clé (``••••1234``) — jamais la valeur complète."""
    key = str(api_key or "")
    if not key:
        return ""
    if len(key) <= 4:
        return MASK_PREFIX
    return MASK_PREFIX + key[-4:]


def is_masked_value(value):
    """Vrai si la valeur est un texte de masquage (donc PAS une clé)."""
    s = str(value or "").strip()
    return s.startswith(MASK_PREFIX) or "…" in s


def redact(text, secret):
    """Retire toute occurrence d'un secret d'un texte destiné au log/à l'erreur.

    Défense en profondeur : aucun message de ce module ne devrait contenir la
    clé, mais un texte tiers (corps d'erreur d'un proxy, exception réseau) peut
    la répéter — on la masque alors systématiquement.
    """
    s = str(text or "")
    secret = str(secret or "")
    if secret and len(secret) >= 4 and secret in s:
        s = s.replace(secret, mask_api_key(secret))
    return s


def _setting_text(settings, name):
    """Valeur texte d'un réglage utilisateur (vide si absente/non textuelle)."""
    if not isinstance(settings, dict):
        return ""
    raw = settings.get(name)
    if isinstance(raw, str):
        return raw.strip()
    return ""


def env_libry_url():
    """URL Libry fournie par l'environnement (vide = absente)."""
    return normalize_base_url(os.environ.get("LIBRY_URL", ""))


def env_libry_api_key():
    """Clé Libry fournie par l'environnement (vide = absente)."""
    return os.environ.get("LIBRY_API_KEY", "").strip()


def resolve_libry_config(settings=None):
    """Configuration Libry effective : réglages utilisateur → env → défauts.

    Priorité : un réglage utilisateur NON VIDE prime ; sinon la variable
    d'environnement correspondante ; sinon la valeur par défaut saine
    (``DEFAULT_LIBRY_URL``, clé vide ⇒ l'appel échouera proprement en
    ``key_missing``, jamais en silence).

    Args:
        settings (dict | None): Réglages de l'utilisateur (``libryUrl``/``libryApiKey``).

    Returns:
        dict: ``{"url": str, "api_key": str}``.
    """
    user_url = normalize_base_url(_setting_text(settings, "libryUrl"))
    user_key = _setting_text(settings, "libryApiKey")
    if is_masked_value(user_key):
        user_key = ""  # un texte de masquage n'est pas une clé
    return {
        "url": user_url or env_libry_url() or DEFAULT_LIBRY_URL,
        "api_key": user_key or env_libry_api_key(),
    }


def public_libry_config(settings=None):
    """Vue PUBLIQUE de la configuration (la clé n'est JAMAIS renvoyée en clair).

    Returns:
        dict: ``url``, ``has_api_key``, ``api_key_preview`` (``••••1234``),
            ``url_from_env``, ``api_key_from_env``.
    """
    cfg = resolve_libry_config(settings)
    user_url = normalize_base_url(_setting_text(settings, "libryUrl"))
    user_key = _setting_text(settings, "libryApiKey")
    return {
        "url": cfg["url"],
        "has_api_key": bool(cfg["api_key"]),
        "api_key_preview": mask_api_key(cfg["api_key"]),
        "url_from_env": not bool(user_url) and bool(env_libry_url()),
        "api_key_from_env": (not bool(user_key) or is_masked_value(user_key)) and bool(env_libry_api_key()),
    }


# ── Erreurs HTTP ───────────────────────────────────────────────────────

def _error_payload(response):
    """Extrait ``(code, error)`` du corps d'erreur Libry (jamais bloquant)."""
    try:
        payload = response.json()
    except ValueError:
        return None, ""
    if not isinstance(payload, dict):
        return None, ""
    code = payload.get("code")
    error = payload.get("error")
    return (code if isinstance(code, str) else None), (error if isinstance(error, str) else "")


def _is_fetch_code(code):
    """Vrai pour un code TYPÉ de lecture (y compris la famille ``HTTP_<n>``)."""
    if not isinstance(code, str) or not code:
        return False
    return code in FETCH_ERROR_CODES or code.startswith("HTTP_")


# ── Appel HTTP ─────────────────────────────────────────────────────────

def read_page(url, offset=0, limit=None, config=None, session=None, timeout=DEFAULT_TIMEOUT_S):
    """Lit une page web via Libry et renvoie le payload de ``POST /read``.

    Args:
        url (str): URL http(s) à lire (validée en amont par l'appelant).
        offset (int): Décalage dans le texte extrait (≥ 0).
        limit (int | None): Nombre de caractères max (``None`` = défaut Libry).
        config (dict | None): ``{"url", "api_key"}`` ; résolue si absente.
        session: Objet compatible ``requests`` (injection de test).
        timeout (float): Délai client en secondes (> délai interne de Libry).

    Returns:
        dict: Payload Libry (``url``, ``finalUrl``, ``title``, ``text``,
            ``totalChars``, ``offset``, ``truncated``, ``contentType``).

    Raises:
        LibryError: Échec typé — le message est en français et ne contient
            JAMAIS la clé API.
    """
    cfg = config if isinstance(config, dict) else resolve_libry_config()
    base = normalize_base_url(cfg.get("url"))
    api_key = str(cfg.get("api_key") or "")

    if not base:
        raise LibryError(
            "Libry : URL du service non configurée (réglage « URL Libry » ou LIBRY_URL).",
            URL_MISSING,
        )
    if not api_key:
        raise LibryError(
            "Libry : aucune clé API configurée (réglage « Clé API Libry » ou LIBRY_API_KEY).",
            KEY_MISSING,
        )

    payload = {"url": url}
    if offset:
        payload["offset"] = int(offset)
    if limit:
        payload["limit"] = int(limit)

    http = session if session is not None else requests
    try:
        response = http.post(
            base + READ_PATH,
            json=payload,
            headers={"X-API-Key": api_key, "Content-Type": "application/json"},
            timeout=timeout,
        )
    except requests.Timeout:
        raise LibryError(
            "Libry : délai dépassé — le service de lecture n'a pas répondu à temps.",
            TIMEOUT,
        ) from None
    except requests.RequestException as exc:
        # Le détail réseau ne cite jamais l'en-tête d'auth ; on le masque quand
        # même au cas où un intermédiaire le recopierait.
        detail = redact(str(exc), api_key)[:200]
        raise LibryError(
            f"Libry injoignable à {base} ({detail}). Vérifier l'URL du service et qu'il est démarré.",
            UNREACHABLE,
        ) from None

    status = getattr(response, "status_code", 0)
    libry_code, detail = _error_payload(response)

    if 200 <= status < 300:
        try:
            data = response.json()
        except ValueError:
            raise LibryError("Libry : réponse illisible (JSON attendu).", BAD_RESPONSE, status) from None
        if not isinstance(data, dict):
            raise LibryError("Libry : réponse illisible (objet JSON attendu).", BAD_RESPONSE, status)
        return data

    # 401/403 SANS code de lecture typé = authentification refusée. Un 403
    # ``BLOCKED_URL`` est un refus de la CIBLE (SSRF) et doit rester distinct.
    if status in (401, 403) and not _is_fetch_code(libry_code):
        raise LibryError(
            f"Libry a refusé la clé API (HTTP {status}). Vérifier le réglage « Clé API Libry ».",
            UNAUTHORIZED,
            status,
        )

    raise LibryError(
        f"Libry : erreur HTTP {status}" + (f" ({libry_code})." if libry_code else "."),
        HTTP_ERROR,
        status,
        libry_code,
    )
