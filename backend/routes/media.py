"""Routes Media — sauvegarde serveur des médias produits par les nodes AIH.

Permet au node « AIH save media » (pack ComfyUI-AI-Helper) d'envoyer les
médias (image / vidéo / audio) vers le serveur AI-Helper au lieu de les écrire
localement, en upload CHUNKÉ (robuste derrière un reverse-proxy type Caddy).

Flow (calqué sur ``routes/files.py``) :
  1. POST /api/media/init          → crée l'upload (upload_id, chunk_size)
  2. POST /api/media/chunk         → append un chunk au fichier temporaire
  3. POST /api/media/complete      → range le fichier sous media/<user>/… + métadonnées
  4. GET  /api/media/<id>/download → sert le média (propriétaire ou admin)
  4bis. GET /api/media/<id>/export   → sert une IMAGE reconvertie à la volée
                                      (PNG/JPG/WEBP/TIFF + ?quality=), sans cache
  4ter. GET /api/media/<id>/preview  → aperçu AFFICHÉ (version éditée > rendu .edt >
                                      original), toujours ``no-store``
  4quater. PUT|DELETE /api/media/<id>/edition → VERSION ÉDITÉE (miniPaint) + PROJET
                                      À CALQUES optionnel (sidecar JSON)
  4quinquies. GET /api/media/<id>/project → PROJET À CALQUES miniPaint (JSON,
                                      ``no-store``, 404 ``project_absent``)
  5. GET  /api/media/<id>/thumbnail → vignette (cache LOCAL persistant + navigateur)
  6. GET  /api/media/<id>/metadata → dimensions/durée/codec + prompt/workflow
  7. GET  /api/media               → liste paginée + filtres/tri (galerie)
  7bis. GET /api/media/folders      → sous-dossiers + nombre de médias (modale)
  7ter. GET /api/media/tags         → tags + nombre de médias (modale filtres)
  7quater. POST /api/media/<id>/tags → ajout/retrait de tags (manuel) sur UN média
  7quinquies. POST /api/media/tags   → ajout/retrait de tags GROUPÉ (multi-select)
  8. DELETE /api/media/<id>        → corbeille (soft delete, restaurable)
  9. POST /api/media/delete        → corbeille groupée (multi-select UI)
 10. POST /api/media/<id>/restore  → restaure un média corbeillé (variante groupée /restore)
 11. DELETE /api/media/<id>/purge  → suppression DÉFINITIVE (fichier + ligne)
 12. POST /api/media/<id>/auto-tag → auto-tag IA d'UN média image (preset vision)
 13. POST /api/media/auto-tag      → auto-tag IA GROUPÉ borné (≤ 5) → récap

Contraintes :
  - Authentification obligatoire (``_login_required``) : le ``user_id`` est
    DÉRIVÉ DU TOKEN, jamais fourni par le client.
  - Le fichier final est rangé via ``get_storage()`` (jamais de chemin disque
    en dur) → fonctionne avec LocalStorage ET SFTPStorage. Seules les VIGNETTES
    (donnée dérivée, régénérable) vivent dans un cache LOCAL au backend
    (``_thumb_cache_dir``), jamais sur le storage — réactivité de la galerie.
  - Sanitization stricte de ``user_id`` / ``subfolder`` / ``filename`` : tout
    segment ``.`` / ``..`` / absolu est neutralisé (confinement anti
    path-traversal).
  - Collision de nom → suffixe ``_0001`` (miroir du comportement local du node).
  - Le prompt (texte) et le workflow (JSON) sont persistés en colonnes de
    ``media_files`` (récupérables par id, sans dépendance à un format de
    fichier compagnon).
"""

import base64
import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import tempfile
from datetime import timezone

from context import *

import llm_store
from security.llm_url import (
    LLM_URL_OPTIN_HINT,
    _safe_llm_post,
    _validate_llm_base_url,
)
from storage import get_storage
import image_edits
import media_render

CHUNK_SIZE = 25 * 1024 * 1024  # 25 MB par chunk (cohérent avec files.py)
DEFAULT_MAX_MEDIA_SIZE = 50 * 1024 * 1024 * 1024  # 50 GB max par défaut
TEMP_DIR = os.path.join(tempfile.gettempdir(), "aih_media_uploads")
os.makedirs(TEMP_DIR, exist_ok=True)

# ── Vignettes (galerie) ───────────────────────────────────────────────
# Tailles autorisées : la valeur demandée est « snappée » à la plus proche.
THUMB_SIZES = (128, 256, 512)
THUMB_SIZE_DEFAULT = 256
# L'URL d'une vignette est IMMUABLE par (média, taille) : cache long + immutable.
# `private` : pas de cache partagé (réponses liées à la session/cookie).
THUMB_CACHE_CONTROL = "private, max-age=31536000, immutable"
THUMB_MAX_AGE = 31536000
# Une réponse d'ERREUR de vignette (404 « indisponible », 400 taille invalide)
# ne doit JAMAIS être mémorisée durablement : sinon le navigateur (ou un cache
# intermédiaire, le 404 étant « heuristiquement cacheable » par défaut) pourrait
# resservir l'échec — p.ex. après installation de Pillow, la vignette resterait
# cassée. `no-store` est la directive la plus stricte (aucune conservation).
THUMB_ERROR_CACHE_CONTROL = "no-store, max-age=0"
# Régénération des vignettes (POST /api/media/thumbnails/regenerate) : borne du
# mode « all » — au-delà, la requête est REFUSÉE (400) au lieu d'effacer un
# cache massif sur une simple faute de frappe. Le mode ``ids`` reste borné par
# ``MAX_BULK_IDS`` (comme tous les traitements groupés).
THUMB_REGEN_ALL_MAX = 1000
# Bornes temporelles des sous-processus ffmpeg/ffprobe (sécurité DoS).
FFPROBE_TIMEOUT = 30
FFMPEG_TIMEOUT = 60

# ── Export : conversion À LA VOLÉE (format de fichier choisi dans l'UI) ──
# Liste FERMÉE des formats de SORTIE servis par GET /api/media/<id>/export.
# C'est la SOURCE DE VÉRITÉ du vocabulaire d'export : le front
# (``frontend/js/app-gallery.js`` `GALLERY_EXPORT_FORMATS` + les <option> de
# ``index.html``) est ÉPINGLÉ dessus par ``frontend/js/test_gallery_export.mjs``
# (parité vérifiée DANS LES DEUX SENS) — ajouter un format ici sans l'exposer
# dans l'UI, ou l'inverse, fait échouer la suite. C'est exactement la dérive
# qui avait produit le bug WAV/MP3 du pack ComfyUI (option d'UI que le backend
# refusait).
# Formats retenus : ceux que Pillow sait ÉCRIRE sans dépendance supplémentaire
# (disponibilité du codec re-vérifiée à CHAQUE requête via ``PIL.features`` :
# un build sans libwebp rend un 503 explicite, jamais un fichier corrompu).
#
# ``tiff`` (PHASE F — alignement avec le pack ComfyUI, qui exportait déjà TIFF) :
# même UNION de formats image que le pack, épinglée inter-dépôts par
# ``backend/tests/test_export_format_parity_cross_host.py``. TIFF est SANS PERTE
# ici (compression LZW, cf. ``_export_image_file``) : il n'entre donc PAS dans
# ``EXPORT_QUALITY_FORMATS`` et ``?quality=`` y est IGNORÉ comme pour PNG.
EXPORT_IMAGE_FORMATS = ("png", "jpg", "webp", "tiff")
# Formats acceptant ``?quality=`` : JPEG et WEBP sont AVEC perte, PNG et TIFF
# sont sans perte (la qualité y est sans objet → paramètre IGNORÉ, pas d'erreur).
EXPORT_QUALITY_FORMATS = ("jpg", "webp")
EXPORT_QUALITY_DEFAULT = 90
EXPORT_QUALITY_MIN = 1
EXPORT_QUALITY_MAX = 100
# Codec Pillow associé à chaque format (nom de ``PIL.features`` ; PNG ne dépend
# d'aucun codec optionnel). Sert à la vérification DYNAMIQUE de
# ``_export_codec_available`` : nommer le codec évite d'inventer un nom de
# feature (``features.check("tiff")`` n'existe pas — c'est ``libtiff``).
_EXPORT_CODEC_FEATURE = {"jpg": "jpg", "webp": "webp", "tiff": "libtiff"}
# Niveau de compression PNG (0-9) : 6 = bon compromis temps/taille.
EXPORT_PNG_COMPRESS_LEVEL = 6
# Compression TIFF : LZW (sans perte, décodée nativement par Pillow, Photoshop et
# les visionneuses système — même choix que le pack ComfyUI).
EXPORT_TIFF_COMPRESSION = "tiff_lzw"
# Extension produite par format (= nom de fichier téléchargé, cf. route).
_EXPORT_EXT = {"png": ".png", "jpg": ".jpg", "webp": ".webp", "tiff": ".tiff"}
# Une réponse d'export n'est JAMAIS mise en cache : elle résulte d'un
# transcodage à la volée (aucune vignette ni dérivé persisté à réutiliser).
EXPORT_CACHE_CONTROL = "no-store, max-age=0"
# ── Export : MÉTADONNÉES EMBARQUÉES (prompt/workflow dans le fichier) ──
# Formats qui savent EMBARQUER les métadonnées : **PNG uniquement**, comme
# ComfyUI. Le PNG accepte des chunks texte (``tEXt``/``iTXt``) que Pillow écrit
# nativement via ``PngImagePlugin.PngInfo`` ; JPEG/WEBP/TIFF n'ont AUCUN
# emplacement texte libre équivalent (l'EXIF JPEG ne porte pas de champs
# multi-lignes arbitraires, WEBP n'expose rien de tel et TIFF demanderait des
# tags privés). Ces formats sont donc REFUSÉS (400 explicite) plutôt que servis
# avec une métadonnée silencieusement absente : c'est exactement ce que
# ``GET /api/media/export/capabilities`` expose pour que l'UI puisse désactiver
# l'option HONNÊTEMENT (aucun bouton qui mente).
EXPORT_METADATA_FORMATS = ("png",)
# Champs texte embarqués, dans l'ordre d'écriture — noms identiques à ceux de
# ComfyUI (``parameters`` = prompt lisible style A1111, ``prompt`` = JSON du
# prompt, ``workflow`` = JSON du workflow).
EXPORT_METADATA_FIELDS = ("parameters", "prompt", "workflow")
# Paramètre de la route d'export (« inclure les métadonnées ? »), DÉFAUT 0 =
# comportement historique à l'octet près (aucun chunk texte écrit).
EXPORT_METADATA_PARAM = "include_metadata"

# Types de médias acceptés et extensions autorisées par type.
MEDIA_KINDS = ("image", "video", "audio")

# Statuts d'une ligne ``media_files`` à laquelle un fichier rangé est associé et
# donc servable : ``complete`` (vivant) ou ``trashed`` (corbeille, soft delete).
# Un média corbeillé reste servi à son propriétaire (vignette/aperçu de la
# corbeille) mais est EXCLU de la liste par défaut (voir ``_build_list_filters``).
_MEDIA_STATUSES = ("complete", "trashed")
_EXT_BY_KIND = {
    "image": {".png", ".jpg", ".jpeg", ".webp"},
    "video": {".mp4", ".webm", ".gif"},
    "audio": {".wav", ".mp3", ".flac"},
}
_SAFE_EXT_RE = re.compile(r"^\.[A-Za-z0-9]{1,8}$")

# ── Édition d'image (``.edt`` v2 + masques PNG sidecar) ────────────────
# Le document ``.edt`` vit en BASE (``media_edits.edits_json``), les masques
# PNG vivent sur le STORAGE (dossier ``edit/`` du média, convention du pack
# ComfyUI) : jusqu'à ~16 Mio par média (8 masques × 2 Mio), jamais en base.
# Les bornes viennent du module de rendu normatif (``image_edits``) — une
# seule source de vérité, alignée sur la brique JS.
EDIT_DIR_NAME = "edit"
EDIT_MASK_BYTES_MAX = image_edits.CONTROL_LIMITS["maxMaskBytes"]
EDIT_MASKS_TOTAL_MAX = EDIT_MASK_BYTES_MAX * image_edits.CONTROL_LIMITS["maxMasks"]
EDIT_MASK_SIDE_MAX = image_edits.CONTROL_LIMITS["maxMaskSide"]
_EDIT_MASK_SAFE_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

# ── PROJET À CALQUES miniPaint (sidecar JSON de la version éditée) ────
# Le fichier édité (``edit/<base>_edited.<ext>``) est un rendu PLAT : une fois
# enregistré, les calques sont perdus. Le PROJET miniPaint (export JSON de
# ``miniPaint.export({type:'JSON'})``) est donc conservé à côté, dans le même
# dossier ``edit/`` : ``edit/<base>_project.json``. Il permet de ROUVRIR
# l'éditeur avec ses calques intacts (priorité projet > version éditée >
# original) — l'original du média reste, lui, toujours intact.
#
# Plafond DÉDIÉ : un projet de calques pèse ≈ 1,33 × pixels × nombre de calques
# (données d'image encodées en base64) — 12 Mpx ≈ 16 Mio par calque. La borne
# est donc distincte de celle des médias (50 Go par défaut) : un projet
# démesuré est refusé (413 ``edition_project_too_large``) plutôt que de gonfler
# le stockage en silence.
EDITION_PROJECT_DEFAULT_MAX = 64 * 1024 * 1024
EDITION_PROJECT_EXT = ".json"

# ── Tags média ────────────────────────────────────────────────────────
# Un tag est une chaîne courte, normalisée (trim + espaces réduits), bornée
# en longueur et restreinte à des caractères « raisonnables » (lettres — y
# compris accentuées via \w Unicode —, chiffres, espaces et quelques
# ponctuations usuelles). La VIRGULE est volontairement EXCLUE : elle sert de
# séparateur dans le paramètre de filtre ``?tags=a,b``.
TAG_MAX_LEN = 50
# Borne de sécurité du nombre de tags traités par requête (anti-DoS payload).
MAX_TAGS = 200
# Sémantique du filtre MULTI-tags (``?tags=a,b&tags_mode=…``) :
#   - ``any`` (DÉFAUT, comportement historique à l'octet près) : UNION — un
#     média ressort dès qu'il porte AU MOINS un des tags demandés ;
#   - ``all`` : INTERSECTION — un média doit porter TOUS les tags demandés
#     (``GROUP BY media_id HAVING COUNT(DISTINCT tag) = n``).
# Toute autre valeur → 400 (validation stricte, cohérente avec ``kind`` /
# ``sort`` / ``status``) : une faute de frappe ne doit pas changer la
# sémantique en silence.
TAGS_MODES = ("any", "all")
# Portées de la recherche ``?q=`` (``?q_scope=…``). ``filename`` est le DÉFAUT
# et reproduit exactement le comportement historique. Les portées ``prompt`` /
# ``workflow`` / ``all`` sont OPT-IN EXPLICITE : ``LIKE '%x%'`` sur une colonne
# TEXT n'a AUCUN index utilisable, chaque ligne de l'utilisateur est donc
# examinée. Re-mesuré sur 30 000 lignes (base temporaire, médiane de 7 requêtes
# HTTP, cas 0-résultat) : sans ``q`` 78 ms ; ``filename`` 147 ms ; ``prompt``
# 154 ms ; ``workflow`` 142 ms ; ``all`` 191 ms — soit ×1,8-2,4 par rapport à la
# liste sans recherche, et seulement +0 à +44 ms par rapport à ``filename`` (le
# coût dominant est la lecture des lignes, pas la comparaison de texte). Ce coût
# est ACCEPTÉ : il n'est payé que si l'appelant écrit la portée, jamais subi.
Q_SCOPES = ("filename", "prompt", "workflow", "all")
_TAG_ALLOWED_RE = re.compile(r"^[\w \-.\+#&/()'@]+$", re.UNICODE)
_TAG_SPACES_RE = re.compile(r"\s+")

_MIME_BY_EXT = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".tiff": "image/tiff",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
}


# ── Configuration (préfixe + taille max) ──────────────────────────────

def _media_prefix():
    """Préfixe de rangement dans le storage (défaut ``media``).

    Surchargeable par l'env ``AIH_MEDIA_DIR`` (une seule composante, sans
    slash). Le chemin reste relatif à la racine du storage abstrait : aucune
    racine disque n'est codée en dur (Local ET SFTP fonctionnent).
    """
    prefix = (os.environ.get("AIH_MEDIA_DIR") or "media").strip()
    return prefix.strip("/") or "media"


def _get_max_media_size():
    """Taille maximale d'un média en octets.

    Priorité : env ``AIH_MEDIA_MAX_SIZE`` → réglage ``app_settings``
    ``media_max_size`` → défaut 50 GB (aligné sur ``files.py``).
    """
    try:
        n = int(os.environ.get("AIH_MEDIA_MAX_SIZE", "0"))
        if n > 0:
            return n
    except (TypeError, ValueError):
        pass
    try:
        conn = get_db()
        try:
            row = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'media_max_size'"
            ).fetchone()
        finally:
            conn.close()
        if row and row[0]:
            n = int(row[0])
            if n > 0:
                return n
    except Exception:
        pass
    return DEFAULT_MAX_MEDIA_SIZE


# ── Sanitization / construction de chemin ─────────────────────────────

def _sanitize_user_id(user_id):
    """Ne garde que des caractères filesystem-safe ([A-Za-z0-9_-])."""
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", str(user_id or ""))
    return safe or "unknown"


def _sanitize_segment(segment):
    """Neutralise un segment : séparateurs, ``..``, caractères réservés."""
    segment = str(segment or "").replace("\\", "/")
    segment = segment.replace("..", "")
    segment = re.sub(r'[<>:"|?*\x00-\x1f]', "", segment)
    segment = segment.strip(" /.")
    # Un nom/sous-dossier est mono-segment : « / » devient « _ » (pas de sous-chemin).
    return segment.replace("/", "_")


def _sanitize_subfolder(subfolder):
    """Réduit un sous-dossier à une suite de segments sûrs (``a/b``)."""
    raw = str(subfolder or "").replace("\\", "/")
    parts = []
    for seg in raw.split("/"):
        s = _sanitize_segment(seg)
        if s and s != ".":
            parts.append(s)
    return "/".join(parts)


def _sanitize_filename(name):
    """Nom de base sans extension, sans séparateur ni ``..``."""
    return _sanitize_segment(name) or "untitled"


def _normalize_tag(raw):
    """Normalise un tag saisi (``None`` si invalide).

    Normalisation : trim + réduction des espaces multiples à UN espace.
    Validation : non vide, longueur <= ``TAG_MAX_LEN``, caractères autorisés
    uniquement (``_TAG_ALLOWED_RE``). La CASSE est conservée telle que saisie
    (l'unicité insensible à la casse est assurée en base par ``COLLATE
    NOCASE`` ; c'est la 1re saisie qui reste visible).
    """
    if not isinstance(raw, str):
        return None
    tag = _TAG_SPACES_RE.sub(" ", raw).strip()
    if not tag or len(tag) > TAG_MAX_LEN:
        return None
    if not _TAG_ALLOWED_RE.match(tag):
        return None
    return tag


def _parse_tag_list(value):
    """Valide une liste de tags (``add``/``remove``) → liste normalisée dédupliquée.

    Retourne ``[]`` si ``value`` est ``None`` (champ absent) ; ``None`` si
    ``value`` n'est pas une liste OU si AU MOINS un élément est invalide
    (l'appelant renvoie alors 400). Le dédoublonnage est INSENSIBLE À LA CASSE
    (``casefold``) et préserve l'ordre + la casse de la 1re occurrence. Une
    liste trop volumineuse (> ``MAX_TAGS``) est refusée.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        return None
    out = []
    seen = set()
    for raw in value:
        tag = _normalize_tag(raw)
        if tag is None:
            return None
        key = tag.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(tag)
    if len(out) > MAX_TAGS:
        return None
    return out


def _normalize_ext(ext):
    ext = str(ext or "").strip().lower()
    if ext and not ext.startswith("."):
        ext = "." + ext
    return ext


def _get_edition_project_max():
    """Taille maximale d'un PROJET À CALQUES miniPaint (octets).

    Surchargeable par l'env ``AIH_EDITION_PROJECT_MAX`` (entier > 0), sinon
    ``EDITION_PROJECT_DEFAULT_MAX`` (64 Mio). Valeur illisible/négative →
    défaut (jamais de plafond nul ni négatif, qui refuserait tout).
    """
    try:
        n = int(os.environ.get("AIH_EDITION_PROJECT_MAX", "0"))
        if n > 0:
            return n
    except (TypeError, ValueError):
        pass
    return EDITION_PROJECT_DEFAULT_MAX


def _validate_ext(kind, ext):
    """L'extension doit être syntaxiquement sûre ET cohérente avec le type."""
    if not _SAFE_EXT_RE.match(ext):
        return False
    return ext in _EXT_BY_KIND.get(kind, set())


def _assert_safe_relpath(rel):
    """Confine le chemin : relatif, sans ``..`` ni segment vide."""
    if not rel or rel.startswith("/") or "\\" in rel:
        raise ValueError(f"Chemin de stockage invalide : {rel!r}")
    for seg in rel.split("/"):
        if seg in ("", ".", ".."):
            raise ValueError(f"Chemin de stockage invalide : {rel!r}")
    return True


def _build_remote_path(user_id, subfolder, filename, ext):
    """Construit ``<prefix>/<user_id>/<subfolder>/<filename><ext>`` (relatif)."""
    parts = [_media_prefix(), _sanitize_user_id(user_id)]
    safe_sub = _sanitize_subfolder(subfolder)
    if safe_sub:
        parts.append(safe_sub)
    rel = "/".join(parts) + "/" + _sanitize_filename(filename) + ext
    _assert_safe_relpath(rel)
    return rel


def _resolve_collision(storage, remote_path):
    """Retourne un chemin libre en suffixant ``_0001`` en cas de collision.

    Miroir du comportement local du node (``_NNNN``).
    """
    if not storage.exists(remote_path):
        return remote_path
    base, ext = os.path.splitext(remote_path)
    counter = 1
    while counter < 100000:
        candidate = f"{base}_{counter:04d}{ext}"
        if not storage.exists(candidate):
            return candidate
        counter += 1
    raise RuntimeError("Impossible de trouver un nom de fichier libre sur le stockage")


# ── Tags média : accès base ───────────────────────────────────────────

def _media_tags_rows(media_id):
    """Lignes de tags d'UN média, triées (nom, insensible à la casse)."""
    conn = get_db()
    try:
        return conn.execute(
            "SELECT tag, source FROM media_tags WHERE media_id = ? "
            "ORDER BY tag COLLATE NOCASE ASC, id ASC",
            (media_id,),
        ).fetchall()
    finally:
        conn.close()


def _tags_by_media(media_ids):
    """Tags de PLUSIEURS médias en UNE requête → ``{media_id: [lignes…]}``.

    Évite le N+1 de la liste paginée : ``_media_json`` reçoit alors les lignes
    déjà chargées au lieu de requêter une fois par média.
    """
    ids = list(media_ids)
    if not ids:
        return {}
    placeholders = ",".join("?" for _ in ids)
    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT media_id, tag, source FROM media_tags "
            f"WHERE media_id IN ({placeholders}) "
            "ORDER BY tag COLLATE NOCASE ASC, id ASC",
            ids,
        ).fetchall()
    finally:
        conn.close()
    out = {}
    for r in rows:
        out.setdefault(r["media_id"], []).append(r)
    return out


def _tags_payload(tag_rows):
    """(liste de chaînes, liste ``{tag, source}``) à partir des lignes de tags."""
    tag_rows = tag_rows or []
    return (
        [r["tag"] for r in tag_rows],
        [{"tag": r["tag"], "source": r["source"]} for r in tag_rows],
    )


def _add_tags(conn, user_id, media_id, tags):
    """Ajoute des tags ``manual`` (``INSERT OR IGNORE``) → nombre créé.

    ``INSERT OR IGNORE`` s'appuie sur la contrainte ``UNIQUE(media_id, tag)``
    avec ``COLLATE NOCASE`` : un tag déjà présent dans une AUTRE casse est
    silencieusement ignoré → la casse de la 1re saisie est conservée.
    """
    added = 0
    for tag in tags:
        cur = conn.execute(
            "INSERT OR IGNORE INTO media_tags (user_id, media_id, tag, source) "
            "VALUES (?, ?, ?, 'manual')",
            (user_id, media_id, tag),
        )
        added += cur.rowcount
    return added


def _remove_tags(conn, media_id, tags):
    """Retire des tags d'un média (égalité NOCASE via la collation de colonne).

    Retourne le nombre de tags effectivement supprimés.
    """
    removed = 0
    for tag in tags:
        cur = conn.execute(
            "DELETE FROM media_tags WHERE media_id = ? AND tag = ?",
            (media_id, tag),
        )
        removed += cur.rowcount
    return removed


# ── Auto-tagging IA (vision) ───────────────────────────────────────────
# Un modèle « compatible vision » (API OpenAI-compatible) analyse une image
# RÉDUITE (~512 px, JPEG) envoyée en data-URL base64 et renvoie des tags. Les
# tags produits sont stockés avec ``source='ai'`` via ``INSERT OR IGNORE`` :
# ils ne peuvent JAMAIS écraser un tag manuel (unicité ``COLLATE NOCASE``).
#
# Découpage volontaire : UNE image par appel HTTP côté front (pas de lot dans
# un seul appel long). Le front boucle sur la sélection → progression visible
# et ANNULATION naturelle (la boucle s'arrête entre deux médias). Le lot borné
# ``POST /api/media/auto-tag`` (≤ ``AUTO_TAG_MAX_BATCH``) reste disponible pour
# les clients programmatiques (récap par média).
VISION_IMAGE_MAX_PX = 512
VISION_TAG_MAX = 12
# Borne du lot borné serveur : un lot = N appels LLM SÉQUENTIELS. On refuse
# au-delà pour ne jamais immobiliser un worker durablement.
AUTO_TAG_MAX_BATCH = 5
# Délai explicite (connexion, lecture) : un modèle de vision peut être lent.
VISION_TIMEOUT = (5, 60)

# Prompt SYSTÈME (rôle) — texte EXACT envoyé au modèle.
VISION_SYSTEM_PROMPT = (
    "You are an expert image-tagging assistant. You receive one image and must "
    "return a JSON array of concise tags describing its visible content."
)

# Prompt UTILISATEUR (texte EXACT) — l'image suit en partie ``image_url``.
VISION_USER_PROMPT = (
    "Tag this image. Return 5 to 12 tags as a JSON array of strings, ordered "
    "from the most to the least relevant. Use English, lowercase, single words "
    "or very short phrases (e.g. \"sunset\", \"beach\", \"long hair\"). Do not "
    "include generic words like \"image\", \"photo\", \"picture\", \"art\" or "
    "\"artwork\". Output ONLY the JSON array, with no explanation and no "
    "markdown code fence."
)

# Tags génériques/vides écartés systématiquement (bruit d'un modèle de vision).
_VISION_GENERIC_TAGS = frozenset({
    "image", "images", "photo", "photos", "picture", "pictures",
    "photograph", "photography", "art", "artwork", "illustration",
    "render", "rendering", "drawing", "painting", "wallpaper",
    "screenshot", "digital art", "ai", "ai generated", "generated",
    "graphic", "jpeg", "jpg", "png",
})


def _parse_preset_id(value):
    """Valide ``preset_id`` d'un corps JSON → ``(int|None, err)``.

    Absent/``null`` → ``(None, None)`` (choix automatique du preset vision).
    Booléen ou non-entier → ``(None, (response, 400))`` (validation stricte).
    """
    if value is None:
        return None, None
    if isinstance(value, bool) or not isinstance(value, int):
        return None, (jsonify({'error': "preset_id doit être un entier", 'reason': 'bad_preset_id'}), 400)
    return value, None


def _resolve_vision_preset(conn, user_id, preset_id):
    """Résout le modèle de vision à utiliser pour l'auto-tagging.

    Lecture des tables issues du split (``llm_models`` JOIN ``llm_providers``) :
    plus aucune lecture de ``ai_presets``.

    Returns:
        tuple: ``(row, err)`` où ``err`` est un couple ``(response, status)``
        prêt à être retourné (ou ``None``), et ``row`` le modèle résolu
        (dict : champs du modèle + ceux de son fournisseur, clé chiffrée
        incluse).

    - ``preset_id`` fourni : doit être visible (double garde : modèle ET
      fournisseur) sinon 404 (anti-énumération), et marqué ``supports_vision=1``
      sinon 400 ;
    - absent : premier modèle **vision** visible (global d'abord, puis nom) ;
    - aucun modèle vision → 400 actionnable (message explicite).
    """
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    if preset_id is not None:
        row = llm_store.get_model(conn, preset_id, user_id)
        if not row:
            return None, (jsonify({'error': 'Preset introuvable', 'reason': 'preset_not_found'}), 404)
        if not _row_get(row, 'supports_vision', 0):
            return None, (jsonify({
                'error': "Ce preset n'est pas marqué « compatible vision ». "
                         "Coche « compatible vision » dans Paramètres > Provider LLM.",
                'reason': 'preset_not_vision',
            }), 400)
        return row, None
    row = llm_store.resolve_default_model(conn, user_id, vision_only=True)
    if not row:
        return None, (jsonify({
            'error': "Aucun preset compatible vision. Coche « compatible vision » sur un "
                     "preset dans Paramètres > Provider LLM.",
            'reason': 'no_vision_preset',
        }), 400)
    return row, None


def _vision_image_b64(row, max_px=VISION_IMAGE_MAX_PX):
    """Prépare une image RÉDUITE (~512 px JPEG) encodée en base64.

    Réutilise la logique de vignette existante (Pillow puis repli ffmpeg, cache
    local) : un seul chemin de génération d'image réduite, déjà éprouvé par la
    galerie. Retourne ``(base64, raison)`` : ``base64`` (SANS le préfixe
    ``data:``) ou ``None`` + une raison courte (``no_tools`` /
    ``source_unavailable`` / ``generation_failed``).
    """
    size = min(THUMB_SIZES, key=lambda s: (abs(s - max_px), s))
    thumb_path = _thumbnail_cache_path(row, size)
    local, reason = _ensure_thumbnail_file(row, size, thumb_path)
    if not local:
        return None, reason
    try:
        with open(local, 'rb') as fh:
            data = fh.read()
    except OSError:
        return None, 'source_unavailable'
    if not data:
        return None, 'generation_failed'
    return base64.b64encode(data).decode('ascii'), None


def _vision_try_json(text):
    """``json.loads`` tolérant (``None`` si invalide)."""
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        return None


def _vision_extract_content(content):
    """Texte d'un message assistant (str, ou liste de parts OpenAI)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get('text'), str):
                parts.append(part['text'])
            elif isinstance(part, str):
                parts.append(part)
        return "\n".join(parts)
    return ''


def _vision_parse_tags(raw):
    """Extrait une liste de tags propres de la réponse brute du modèle.

    Tolère : tableau JSON, objet ``{"tags": [...]}`` (ou labels/keywords),
    fences Markdown `````json`````` et listes à puces. Chaque candidat passe par
    ``_normalize_tag`` (autorité de normalisation partagée), les doublons
    (insensibles à la casse) et les tags génériques sont écartés, et le nombre
    est borné à ``VISION_TAG_MAX``.
    """
    text = _vision_extract_content(raw).strip()
    if not text:
        return []
    unfenced = re.sub(r'^```[a-zA-Z0-9_-]*\s*', '', text)
    unfenced = re.sub(r'\s*```\s*$', '', unfenced).strip()
    parsed = _vision_try_json(unfenced)
    if parsed is None:
        match = re.search(r'\[.*\]', text, re.S)
        if match:
            parsed = _vision_try_json(match.group(0))
    if isinstance(parsed, dict):
        parsed = parsed.get('tags') or parsed.get('labels') or parsed.get('keywords')
    candidates = []
    if isinstance(parsed, list):
        candidates = [c for c in parsed if isinstance(c, str)]
    else:
        # Repli texte : une ligne par tag, liste à puces tolérée, virgules éclatées.
        for line in re.split(r'[\r\n]+', text):
            line = re.sub(r'^\s*(?:[-*•]|\d+[.)])\s*', '', line)
            for token in re.split(r'[,;]', line):
                token = token.strip().strip('"\'')
                if token:
                    candidates.append(token)
    out = []
    seen = set()
    for cand in candidates:
        tag = _normalize_tag(cand)
        if tag is None:
            continue
        key = tag.casefold()
        if key in seen or key in _VISION_GENERIC_TAGS:
            continue
        seen.add(key)
        out.append(tag)
        if len(out) >= VISION_TAG_MAX:
            break
    return out


def _call_vision_llm(preset_row, image_b64):
    """Envoie l'image au modèle de vision du preset (OpenAI-compatible).

    Rejoue la politique anti-SSRF PARTAGÉE (``_validate_llm_base_url`` +
    ``_safe_llm_post``), utilise la clé API DÉCHIFFRÉE, et n'expose JAMAIS la
    clé ni l'URL dans la réponse ou les logs.

    Returns:
        tuple: ``(content, status, detail)``. ``status='ok'`` → ``content`` est
        le texte du message assistant ; sinon ``content`` est ``None`` et
        ``status`` ∈ {'blocked','unreachable','llm_error','bad_response'}.
    """
    base_url = (preset_row['base_url'] or '').rstrip('/')
    api_key = decrypt_api_key(preset_row['api_key_encrypted'] or '')
    model = preset_row['model']

    err = _validate_llm_base_url(base_url)
    if err:
        logging.warning("[media] auto-tag LLM refusé (preset %s) : %s", preset_row['id'], err)
        return None, 'blocked', f"{err}. {LLM_URL_OPTIN_HINT}"

    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": VISION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": VISION_USER_PROMPT},
                    {"type": "image_url",
                     "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"}},
                ],
            },
        ],
        "temperature": 0.2,
        "max_tokens": 300,
    }
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        resp = _safe_llm_post(
            f"{base_url}/chat/completions", payload, headers=headers, timeout=VISION_TIMEOUT
        )
    except ValueError:
        # Refus anti-SSRF en cours d'appel (redirection, résolution tardive…).
        return None, 'blocked', 'Fournisseur refusé (protection SSRF).'
    except Exception as exc:
        logging.warning("[media] auto-tag LLM injoignable (preset %s) : %s", preset_row['id'], exc)
        return None, 'unreachable', 'Fournisseur LLM injoignable.'

    if not resp.ok:
        logging.warning("[media] auto-tag LLM HTTP %s (preset %s)", resp.status_code, preset_row['id'])
        return None, 'llm_error', f"Le fournisseur LLM a renvoyé HTTP {resp.status_code}."

    try:
        data = resp.json()
    except Exception:
        return None, 'bad_response', 'Réponse non-JSON du fournisseur LLM.'

    choices = data.get('choices') if isinstance(data, dict) else None
    message = choices[0].get('message') if choices and isinstance(choices[0], dict) else None
    content = message.get('content') if isinstance(message, dict) else None
    if content is None:
        return None, 'bad_response', 'Réponse du fournisseur LLM sans contenu.'
    return content, 'ok', None


def _add_ai_tags(conn, user_id, media_id, tags):
    """Ajoute des tags ``ai`` (``INSERT OR IGNORE``) → nombre créé.

    La contrainte ``UNIQUE(media_id, tag)`` ``COLLATE NOCASE`` ignore un tag
    déjà présent QUELLE QUE SOIT sa source : un tag manuel identique n'est donc
    JAMAIS converti ni dupliqué (il reste ``manual``).
    """
    added = 0
    for tag in tags:
        cur = conn.execute(
            "INSERT OR IGNORE INTO media_tags (user_id, media_id, tag, source) "
            "VALUES (?, ?, ?, 'ai')",
            (user_id, media_id, tag),
        )
        added += cur.rowcount
    return added


def _auto_tag_media(row, user_id, preset_row):
    """Auto-tag IA d'UN média (image) → dict de récap (écrit les tags ``ai``).

    Statuts : ``tagged`` / ``skipped`` (raison ``not_image`` ou ``no_tags``) /
    ``error`` (raison ``no_tools`` / ``source_unavailable`` / ``generation_failed``
    / ``blocked`` / ``unreachable`` / ``llm_error`` / ``bad_response``).
    """
    if row['kind'] != 'image':
        return {'status': 'skipped', 'reason': 'not_image', 'added': 0, 'ai_tags': [],
                'detail': 'Seules les images sont prises en charge pour le moment.'}
    image_b64, why = _vision_image_b64(row)
    if not image_b64:
        return {'status': 'error', 'reason': why, 'added': 0, 'ai_tags': [],
                'detail': f"Image non préparable ({why})."}
    content, status, detail = _call_vision_llm(preset_row, image_b64)
    if status != 'ok':
        return {'status': 'error', 'reason': status, 'added': 0, 'ai_tags': [],
                'detail': detail}
    tags = _vision_parse_tags(content)
    if not tags:
        return {'status': 'skipped', 'reason': 'no_tags', 'added': 0, 'ai_tags': [],
                'detail': 'Aucun tag exploitable renvoyé par le modèle.'}
    conn = get_db()
    try:
        added = _add_ai_tags(conn, user_id, row['id'], tags)
        conn.commit()
    finally:
        conn.close()
    return {'status': 'tagged', 'added': added, 'ai_tags': tags}


def _media_json(row, tag_rows=None):
    """Sérialise une ligne ``media_files`` pour l'API (contrat figé).

    Superset rétro-compatible : les clés historiques sont conservées, on
    ajoute ``thumb`` (URL GET de la vignette, immuable → cache navigateur),
    ``thumb_available`` (la vignette est-elle produisible dans cet
    environnement : image=Pillow|ffmpeg, vidéo=ffmpeg, audio=non) et les TAGS :
    ``tags`` (liste de chaînes) + ``tags_detail`` (``{tag, source}`` — prépare
    la distinction manuel/IA). ``tag_rows`` (optionnel) permet à la liste
    paginée de fournir un lot déjà chargé (pas de N+1). On expose aussi
    ``duration_ms`` (ffprobe ; ``None`` si l'outil est absent) : il alimente le
    visuel « vidéo » de repli (▶ + durée) quand la vignette n'est pas
    produisible, sans requête supplémentaire.

    ``ext`` est exposé tel quel (avec son point initial, ``""`` si absent) : il
    est la clé du filtre ``?formats=`` et de ``GET /api/media/formats``, sans
    quoi l'UI devrait recalculer l'extension depuis ``filename``.

    ``thumb`` porte la RÉVISION de vignette de la ligne (``?v=<thumb_rev>``) dès
    que celle-ci est non nulle : après ``POST /api/media/thumbnails/regenerate``
    l'URL change, donc le navigateur redemande l'image au lieu de resservir
    l'ancienne version « immutable » de son cache. À ``thumb_rev = 0`` (jamais
    régénéré) l'URL est EXACTEMENT celle d'avant (aucun ``?v=``).

    ``has_project`` dit si un PROJET À CALQUES miniPaint est conservé pour ce
    média (``GET /api/media/<id>/project``) : c'est lui qui rend les calques à
    la réouverture de l'éditeur, là où ``/preview`` ne sert que l'image plate.
    """
    media_id = row["id"]
    if tag_rows is None:
        tag_rows = _media_tags_rows(media_id)
    tags, tags_detail = _tags_payload(tag_rows)
    filename = f"{row['filename']}{row['ext']}" if row["filename"] else ""
    # VERSION ÉDITÉE : lue UNE fois (même requête que ``has_edition``), et
    # seulement quand ``has_edits`` est vrai — aucun coût sur le chemin nominal.
    edition = _edition_row(media_id) if _media_has_edits(row) else None
    return {
        "id": media_id,
        "path": row["final_path"] or "",
        "filename": filename,
        "subfolder": row["subfolder"] or "",
        "ext": row["ext"] or "",
        "size": row["size"] or 0,
        "url": f"/api/media/{media_id}/download",
        "thumb": _thumb_url(row),
        "thumb_rev": _thumb_rev(row),
        "thumb_available": _kind_can_have_thumbnail(row["kind"]),
        "created_at": row["created_at"] or "",
        "has_prompt": bool(row["has_prompt"]),
        "has_workflow": bool(row["has_workflow"]),
        # Édition attachée (``.edt`` v2) : indicateur booléen pour l'UI.
        "has_edits": _media_has_edits(row),
        # VERSION ÉDITÉE (miniPaint, table ``media_editions``) : un FICHIER
        # édité est attaché au média — servi par ``/preview`` et ``/export``,
        # poussé comme source de la ré-édition ; l'original reste intact.
        # Requête supplémentaire UNIQUEMENT quand ``has_edits`` est vrai (cas
        # rare) : aucun coût sur le chemin nominal de la liste.
        "has_edition": edition is not None,
        # PROJET À CALQUES miniPaint conservé (``GET /api/media/<id>/project``) :
        # l'UI ne le demande que s'il existe (aucun 404 à l'ouverture), et c'est
        # lui qui rend les calques à la ré-édition (sinon : rendu plat).
        "has_project": bool(_edition_project_path(edition)),
        "kind": row["kind"],
        # Durée (ms) si ffprobe l'a renseignée (vidéo/audio), sinon None :
        # sert au visuel « vidéo » de repli (▶ + durée) côté UI.
        "duration_ms": row["duration_ms"],
        # Favori / « à exposer » : drapeau unique booléen (future galerie
        # publique). Toujours exposé, dans la liste comme dans /metadata.
        "favorite": bool(row["favorite"]),
        # Tags (manuel/IA) : liste de chaînes + détail (source) pour l'UI.
        "tags": tags,
        "tags_detail": tags_detail,
        # État corbeille (soft delete) : l'UI peut identifier un média corbeillé.
        "status": row["status"],
        "trashed": row["status"] == "trashed",
        "trashed_at": row["trashed_at"] or "",
        # MÉDIA DÉRIVÉ : id du média SOURCE dont celui-ci est issu (édition par
        # l'outil externe miniPaint), ``None`` pour un média d'origine. Permet
        # à l'UI de remonter à l'original sans requête supplémentaire.
        "source_media_id": _row_get(row, "source_media_id"),
    }


# ── Outils d'extraction technique (Pillow / ffmpeg / ffprobe) ─────────

def _pillow_available():
    """Pillow est-il importable ? (dégradation propre si absent).

    Détection DYNAMIQUE : ``import PIL.Image`` est retenté à CHAQUE appel
    (volontairement AUCUN cache/constante de module) — installer Pillow après
    le démarrage du process prend donc effet sans redémarrage Flask.
    """
    try:
        import PIL.Image  # noqa: F401
        return True
    except Exception:
        return False


def _ffmpeg_path():
    """Chemin de l'exécutable ffmpeg (env ``AIH_FFMPEG`` ou PATH), ou None.

    Résolu à CHAQUE appel (aucun cache) : un ``apt install``/changement d'env
    prend effet sans redémarrage.
    """
    return os.environ.get("AIH_FFMPEG") or shutil.which("ffmpeg")


def _ffprobe_path():
    """Chemin de l'exécutable ffprobe (env ``AIH_FFPROBE`` ou PATH), ou None.

    Résolu à CHAQUE appel (aucun cache), comme ``_ffmpeg_path``.
    """
    return os.environ.get("AIH_FFPROBE") or shutil.which("ffprobe")


def _kind_can_have_thumbnail(kind):
    """La vignette est-elle produisible ici pour ce type de média ?

    - image : Pillow OU ffmpeg (repli).
    - vidéo : ffmpeg (extraction d'une frame).
    - audio : jamais (choix documenté : pas de vignette, la route renvoie 404).
    """
    if kind == "image":
        return _pillow_available() or _ffmpeg_path() is not None
    if kind == "video":
        return _ffmpeg_path() is not None
    return False


def _probe_with_ffprobe(path):
    """Sonde un média via ffprobe.

    Retourne ``{width, height, duration_ms, codec}`` (valeurs manquantes à
    ``None``), ou ``None`` si ffprobe est absent ou échoue.
    """
    exe = _ffprobe_path()
    if not exe:
        return None
    try:
        proc = subprocess.run(
            [exe, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", path],
            capture_output=True, timeout=FFPROBE_TIMEOUT,
        )
        if proc.returncode != 0:
            return None
        data = json.loads((proc.stdout or b"").decode("utf-8", "replace") or "{}")
    except Exception as e:
        logging.warning(f"[media] ffprobe failed for {path}: {e}")
        return None

    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    result = {"width": None, "height": None, "duration_ms": None, "codec": None}
    if video:
        result["width"] = video.get("width")
        result["height"] = video.get("height")
        result["codec"] = video.get("codec_name")
    elif audio:
        result["codec"] = audio.get("codec_name")

    duration = (data.get("format") or {}).get("duration")
    if duration is None and video:
        duration = video.get("duration")
    if duration is None and audio:
        duration = audio.get("duration")
    try:
        if duration is not None:
            result["duration_ms"] = int(round(float(duration) * 1000))
    except (TypeError, ValueError):
        pass
    return result


def _image_dimensions(path):
    """Dimensions d'une image via Pillow, ou ``None`` si Pillow absent/échec."""
    if not _pillow_available():
        return None
    try:
        from PIL import Image
        with Image.open(path) as im:
            return {
                "width": im.width,
                "height": im.height,
                "duration_ms": None,
                "codec": (im.format or "").lower() or None,
            }
    except Exception as e:
        logging.warning(f"[media] PIL dimensions failed for {path}: {e}")
        return None


def _extract_technical_metadata(kind, path):
    """Extrait {width, height, duration_ms, codec} d'un fichier local.

    Dégradation propre : retourne ``None`` si aucun outil n'est disponible ou
    si l'extraction échoue (jamais d'exception qui remonte).
    """
    if kind == "image":
        meta = _image_dimensions(path)
        if meta:
            return meta
        # Repli ffprobe si Pillow absent (ou image illisible par Pillow).
        return _probe_with_ffprobe(path)
    if kind in ("video", "audio"):
        return _probe_with_ffprobe(path)
    return None


# ── Vignettes : clé de cache + génération ────────────────────────────

def _normalize_thumb_size(raw):
    """Borne ``?size=`` à la taille autorisée la plus proche.

    ``None``/vide → défaut (256). Non numérique → ``None`` (→ 400). Toute
    valeur numérique est snappée puis bornée à ``THUMB_SIZES`` (128/256/512).
    """
    if raw is None or raw == "":
        return THUMB_SIZE_DEFAULT
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return None
    return min(THUMB_SIZES, key=lambda s: (abs(s - n), s))


def _thumb_cache_dir():
    """Dossier LOCAL persistant du cache de vignettes (survit aux redémarrages).

    Les VIGNETTES (donnée dérivée, régénérable, jetable) vivent sur le disque
    LOCAL du backend — JAMAIS sur le storage (SFTP) : un aller-retour SFTP par
    vignette rendrait la galerie non réactive. Les MÉDIAS, eux, restent sur le
    storage (SFTP si configuré).

    Défaut : ``<BASE_DIR>/.cache/thumbnails`` (sous la racine projet, PAS /tmp :
    un cache sous /tmp disparaîtrait à chaque redémarrage/reboot et serait
    reconstruit à froid — d'où la latence qu'on veut justement éviter).
    Surchargeable par ``AIH_THUMB_CACHE_DIR`` (chemin absolu) — utile en
    déploiement pour poser le cache sur un volume dédié (ex. ``/var/cache/aih``).
    """
    override = os.environ.get("AIH_THUMB_CACHE_DIR")
    if override:
        return override
    return os.path.join(str(BASE_DIR), ".cache", "thumbnails")


# Forme du NOM d'un fichier de vignette en cache : ``<sha1 24 hex>_<taille>``
# puis, seulement à partir de la révision 1, ``_r<rev>`` (les fichiers écrits
# avant l'introduction de la révision gardent leur nom historique, sans ``_r``).
# Sert au ramasse-miettes : il ne doit JAMAIS confondre un temporaire
# d'écriture (``…_r3.jpg.tmp-ab12cd.jpg``) avec une vignette publiée.
_THUMB_CACHE_NAME_RE = re.compile(r"^(?P<key>[0-9a-f]{24})_(?P<size>\d+)(?:_r(?P<rev>\d+))?\.jpg$")


def _thumb_cache_key(row):
    """Empreinte STABLE d'un média pour le cache local (``id`` + ``final_path``).

    Couvre l'identité du média et son emplacement : si le fichier change de
    chemin, la clé change (donc le fichier de cache aussi). Ne contient
    VOLONTAIREMENT PAS la révision : celle-ci vit dans le NOM du fichier, à
    côté de la clé (voir ``_thumbnail_cache_path``).
    """
    return hashlib.sha1(
        f"{row['id']}:{row['final_path'] or ''}".encode()
    ).hexdigest()[:24]


def _thumbnail_cache_path(row, size):
    """Chemin ABSOLU LOCAL de la vignette — VERSIONNÉ par ``thumb_rev``.

    ``<cache>/<user>/<sha1(id:final_path)>_<size>.jpg`` tant que la révision
    vaut ``0`` (nom HISTORIQUE, à l'octet près) puis
    ``…_<size>_r<rev>.jpg`` dès la première régénération.

    POURQUOI la révision dans le NOM : la clé locale était auparavant la MÊME
    pour l'original et pour toutes ses éditions (``sha1("<id>:<final_path>")``
    ne bouge jamais). La fraîcheur reposait donc UNIQUEMENT sur la suppression
    des fichiers par ``_invalidate_media_edits`` — un ``os.remove`` qui peut
    échouer (uid différent, volume en lecture seule, montage réseau) et
    laissait alors l'ancienne vignette SERVIE indéfiniment : la route
    ``/thumbnail`` répondait 200 avec un ETag neuf et des octets périmés, pour
    tous les ``?v=N``. Avec la révision dans le nom, un bump de ``thumb_rev``
    désigne TOUJOURS un fichier neuf : la purge n'est plus qu'un
    RAMASSE-MIETTES des anciennes révisions.
    """
    key = _thumb_cache_key(row)
    rev = _thumb_rev(row)
    suffix = f"_r{rev}" if rev else ""
    return os.path.join(
        _thumb_cache_dir(), _sanitize_user_id(row['user_id']),
        f"{key}_{size}{suffix}.jpg",
    )


def _thumb_rev(row):
    """Révision de vignette d'une ligne (``0`` si la colonne est absente).

    Compteur entier porté par ``media_files.thumb_rev``, incrémenté par
    ``POST /api/media/thumbnails/regenerate``. Il rend l'invalidation
    NAVIGATEUR possible : sans lui, l'ETag et l'URL d'une vignette ne dépendent
    que de ``(id, size, final_path)`` — tous figés — donc une vignette
    régénérée serait « immutable » un an et le navigateur resservirait
    l'ancienne image. Tolérant : une ligne sans la colonne (base non migrée,
    test qui fabrique un dict) vaut ``0``.
    """
    try:
        return int(row["thumb_rev"] or 0)
    except (IndexError, KeyError, TypeError, ValueError):
        return 0


def _thumb_url(row):
    """URL de la vignette, suffixée de sa RÉVISION si elle est non nulle.

    ``/api/media/<id>/thumbnail`` tant que ``thumb_rev = 0`` (URL historique,
    à l'octet près) puis ``/api/media/<id>/thumbnail?v=<rev>`` après une
    régénération : c'est l'URL qui doit CHANGER pour que le cache navigateur
    (``immutable``) soit contourné. La route accepte et ignore ``?v=`` — c'est
    l'ETag (seul identifiant de contenu) qui fait foi.
    """
    rev = _thumb_rev(row)
    base = f"/api/media/{row['id']}/thumbnail"
    return f"{base}?v={rev}" if rev else base


def _thumb_cache_paths(row):
    """Chemins ABSOLUS LOCAUX des vignettes d'un média, TOUTES tailles.

    Chemins de la RÉVISION COURANTE de la ligne ``row`` (une entrée par valeur
    de ``THUMB_SIZES`` : 128/256/512). Pour retirer AUSSI les révisions
    antérieures, voir ``_purge_thumb_cache_files``.
    """
    return [_thumbnail_cache_path(row, size) for size in THUMB_SIZES]


def _thumb_cache_variants(row, size):
    """Fichiers de cache EXISTANTS d'un couple (média, taille), toutes révisions.

    Couvre le nom historique (``<clé>_<taille>.jpg``) ET les noms versionnés
    (``<clé>_<taille>_r<N>.jpg``) : un fichier écrit avant l'introduction de la
    révision ne doit pas survivre à côté du nouveau. Les temporaires d'écriture
    (``….tmp-xxxx.jpg``) ne correspondent pas au motif et sont laissés en paix
    (une requête concurrente peut être en train d'écrire).
    """
    cache_dir = os.path.join(_thumb_cache_dir(), _sanitize_user_id(row['user_id']))
    key = _thumb_cache_key(row)
    found = []
    try:
        names = os.listdir(cache_dir)
    except OSError:
        return found
    for name in names:
        m = _THUMB_CACHE_NAME_RE.match(name)
        if m and m.group('key') == key and m.group('size') == str(size):
            found.append(os.path.join(cache_dir, name))
    return found


def _purge_thumb_cache_files(row):
    """Retire du cache LOCAL les vignettes d'un média : toutes tailles, TOUTES révisions.

    RAMASSE-MIETTES : la fraîcheur ne dépend plus de cette purge (la révision
    fait partie du nom du fichier, donc un bump de ``thumb_rev`` désigne un
    fichier neuf), mais un résidu disque doit rester diagnosticable — chaque
    échec est journalisé (``logging.warning``), jamais avalé en silence.

    Retourne la liste des chemins effectivement supprimés.
    """
    removed = []
    for size in THUMB_SIZES:
        for path in _thumb_cache_variants(row, size):
            try:
                os.remove(path)
                removed.append(path)
            except OSError as e:
                logging.warning(
                    "[media] purge du cache de vignette échouée (%s) : %s", path, e
                )
    return removed


def _thumbnail_etag(row, size):
    """ETag stable, SANS quotes : version de contenu pour l'invalidation.

    L'empreinte couvre ``thumb:v1:<rev>:<id>:<size>:<final_path>``, où ``rev``
    est ``media_files.thumb_rev``. ``id``/``size``/``final_path`` sont FIGÉS
    pour un média donné : sans ``rev``, régénérer une vignette ne changerait
    NI l'ETag NI l'URL, et un ``304`` (« Not Modified ») resservirait
    indéfiniment l'ancienne image (``Cache-Control: immutable``). ``rev`` est
    donc la SEULE composante qui fait bouger l'empreinte. ``thumb:v1`` reste une
    VERSION DE STRATÉGIE de génération : toute modification de
    ``_generate_thumbnail`` (outil/format/qualité) doit incrémenter ce préfixe.
    """
    return hashlib.sha1(
        f"thumb:v1:{_thumb_rev(row)}:{row['id']}:{size}:{row['final_path'] or ''}".encode()
    ).hexdigest()


def _ffmpeg_thumbnail(src_path, out_path, size):
    """Génère une vignette JPEG via ffmpeg (frame/scaled). ``False`` si absent.

    Format de sortie EXPLICITE (``-c:v mjpeg -f image2``) : sinon ffmpeg choisit
    le muxer d'après l'EXTENSION du fichier de sortie — or ``out_path`` est un
    temporaire dont le suffixe n'est PAS une extension image (``…jpg.tmp-xxxx``),
    ce qui faisait échouer TOUTE extraction vidéo (« Unable to choose an output
    format … use a standard extension »). Le codec et le muxer sont donc forcés,
    indépendamment du nom de fichier. En cas d'échec, le stderr ffmpeg est
    journalisé (diagnostic immédiat).

    Pas d'incrément du préfixe ``thumb:v1`` de l'ETag : l'ancienne génération
    vidéo ne produisait RIEN (échec systématique) — aucun ``304`` ne peut donc
    resservir une vignette vidéo obsolète, et le chemin image (Pillow) est
    inchangé (sortie identique).
    """
    exe = _ffmpeg_path()
    if not exe:
        return False
    try:
        proc = subprocess.run(
            [exe, "-y", "-loglevel", "error", "-ss", "0", "-i", src_path,
             "-frames:v", "1",
             "-vf", f"scale={size}:{size}:force_original_aspect_ratio=decrease",
             "-c:v", "mjpeg", "-f", "image2",
             "-q:v", "3", out_path],
            capture_output=True, timeout=FFMPEG_TIMEOUT,
        )
        ok = (proc.returncode == 0 and os.path.isfile(out_path)
              and os.path.getsize(out_path) > 0)
        if not ok:
            stderr = (proc.stderr or b"").decode("utf-8", "replace").strip()
            logging.warning(
                "[media] extraction ffmpeg échouée (rc=%s) pour %s : %s",
                proc.returncode, src_path, stderr[-500:] or "(aucun stderr)",
            )
        return ok
    except Exception as e:
        logging.warning(f"[media] ffmpeg thumbnail failed for {src_path}: {e}")
        return False


def _generate_thumbnail(kind, src_path, out_path, size):
    """Génère une vignette JPEG à ``out_path`` depuis ``src_path``.

    Images : Pillow d'abord (EXIF respecté, resize dans la boîte ``size``),
    repli ffmpeg. Vidéos : ffmpeg. Audio : refusé en amont. Retourne ``bool``.
    """
    if kind == "image" and _pillow_available():
        try:
            from PIL import Image, ImageOps
            with Image.open(src_path) as im:
                im = ImageOps.exif_transpose(im)
                im.thumbnail((size, size))
                if im.mode != "RGB":
                    im = im.convert("RGB")
                im.save(out_path, "JPEG", quality=82, optimize=True)
            return os.path.isfile(out_path) and os.path.getsize(out_path) > 0
        except Exception as e:
            logging.warning(f"[media] PIL thumbnail failed for {src_path}: {e}")
    # Repli universel (image si Pillow absent, vidéo) via ffmpeg.
    return _ffmpeg_thumbnail(src_path, out_path, size)


def _is_valid_jpeg(path):
    """Le fichier commence-t-il par les octets magiques JPEG (SOI ``FF D8 FF``) ?

    Sert à l'AUTO-GUÉRISON du cache : une entrée de taille > 0 mais NON-JPEG
    est une vignette corrompue, ou un ancien marqueur d'échec mémorisé par une
    version antérieure. Elle ne doit JAMAIS être servie comme vignette ; on
    l'écarte pour forcer une régénération propre. Coût : lecture de 3 octets.
    """
    try:
        with open(path, "rb") as fh:
            return fh.read(3) == b"\xff\xd8\xff"
    except OSError:
        return False


def _edition_updated_epoch(edition):
    """Epoch UTC (secondes) de ``media_editions.updated_at``, ou ``None``.

    SQLite ``CURRENT_TIMESTAMP`` rend « YYYY-MM-DD HH:MM:SS » **en UTC**, à la
    seconde : la valeur est donc interprétée en UTC (jamais en heure locale).
    Tolérant : ligne absente, colonne manquante (base non migrée) ou valeur
    illisible → ``None`` (aucune comparaison possible, donc aucune péremption
    déclarée à tort).
    """
    if edition is None:
        return None
    raw = str(_row_get(edition, 'updated_at', '') or '').strip()
    if not raw:
        return None
    raw = raw.replace('T', ' ')[:19]
    try:
        stamp = datetime.strptime(raw, '%Y-%m-%d %H:%M:%S')
    except ValueError:
        return None
    return stamp.replace(tzinfo=timezone.utc).timestamp()


def _thumb_cache_is_stale(thumb_path, edition):
    """La vignette locale est-elle ANTÉRIEURE à la dernière édition du média ?

    FILET DE SÉCURITÉ (le nom du fichier porte déjà la révision) : même si la
    purge du cache avait échoué ET si le nom n'avait pas changé (fichier écrit
    avant l'introduction de la révision), une vignette plus ancienne que
    ``media_editions.updated_at`` ne doit JAMAIS être servie — elle est réputée
    périmée et régénérée. Coût : un ``stat`` (aucun accès storage).
    """
    updated = _edition_updated_epoch(edition)
    if updated is None:
        return False
    try:
        mtime = os.path.getmtime(thumb_path)
    except OSError:
        return True
    return mtime < updated


def _ensure_thumbnail_file(row, size, thumb_path):
    """Prépare la vignette LOCALE (cache local → génération depuis le storage).

    Ordre : fichier LOCAL déjà présent → sinon téléchargement de la SOURCE
    depuis le storage puis génération (Pillow/ffmpeg) et écriture ATOMIQUE du
    fichier local. AUCUN upload de la vignette vers le storage : elle ne
    quitte jamais le disque local du backend.

    Retourne ``(chemin_local, None)`` en cas de succès, sinon ``(None, raison)``.
    La ``raison`` (chaîne courte, stable) rend l'échec DIAGNOSTIQUABLE et est
    exposée par la route :

      - ``cache_unavailable``  : dossier de cache local non créable / non
                                 inscriptible (permissions, disque plein) ;
      - ``no_tools``           : ni Pillow ni ffmpeg pour ce type de média
                                 (type non couvert : audio, ou dépendance
                                 manquante dans le déploiement) ;
      - ``source_unavailable`` : le média source n'a pas pu être lu du storage ;
      - ``generation_failed``  : l'outil a échoué (format/EXIF/taille illisible) ;
      - ``render_pending`` : le rendu de l'édition (hors requête) est en cours ;
      - ``render_failed``  : le rendu de l'édition a échoué (état ``error``).

    Aucune donnée sensible n'est journalisée (id + type + disponibilité des
    outils uniquement).
    """
    # 0) Ligne d'édition lue UNE FOIS : elle sert au filet de sécurité de
    #    fraîcheur (étape 1, ``updated_at`` vs mtime du cache) ET au choix de la
    #    source de la vignette (étape 3bis).
    edition = _edition_row(row["id"])

    # 1) Cache LOCAL déjà présent et VALIDE → servir directement (ZÉRO accès
    #    storage). Un fichier de taille > 0 mais NON-JPEG est une entrée
    #    corrompue ou un ancien marqueur d'échec mémorisé : on l'écarte et on
    #    régénère (auto-guérison, sans intervention manuelle).
    #    FILET DE SÉCURITÉ : une vignette ANTÉRIEURE à la dernière écriture de
    #    la version éditée est périmée (le nom du fichier porte la révision,
    #    mais si la purge ET le nom avaient échoué, elle serait resservie).
    try:
        if os.path.isfile(thumb_path) and os.path.getsize(thumb_path) > 0:
            if not _is_valid_jpeg(thumb_path):
                logging.warning(
                    "[media] vignette de cache invalide (non-JPEG) — régénération : %s",
                    thumb_path,
                )
                with contextlib.suppress(OSError):
                    os.remove(thumb_path)
            elif _thumb_cache_is_stale(thumb_path, edition):
                logging.warning(
                    "[media] vignette de cache antérieure à l'édition — régénération : %s",
                    thumb_path,
                )
                with contextlib.suppress(OSError):
                    os.remove(thumb_path)
            else:
                return thumb_path, None
    except OSError:
        pass

    # 2) Préparer le dossier de cache local (création paresseuse des parents)
    #    + sonde d'écriture : distingue « cache inutilisable » d'un simple échec
    #    de génération, pour un ``reason`` exact et une erreur loguée explicite.
    cache_dir = os.path.dirname(thumb_path)
    # Suffixe ``.jpg`` explicite : ffmpeg choisit sinon le muxer d'après
    # l'extension — un nom temporaire sans extension image le faisait échouer
    # (« Unable to choose an output format »). Défense en profondeur (le codec
    # est PAR AILLEURS forcé dans ``_ffmpeg_thumbnail``).
    tmp_out = f"{thumb_path}.tmp-{secrets.token_hex(6)}.jpg"
    try:
        os.makedirs(cache_dir, exist_ok=True)
        with open(tmp_out, "wb"):
            pass
    except OSError as e:
        logging.error("[media] cache vignettes local inutilisable (%s) : %s", cache_dir, e)
        return None, "cache_unavailable"

    # 3) Aucune vignette pour l'audio, ou aucun outil disponible.
    if not _kind_can_have_thumbnail(row["kind"]):
        with contextlib.suppress(OSError):
            os.remove(tmp_out)
        logging.warning(
            "[media] vignette indisponible id=%s kind=%s : aucun outil "
            "(Pillow=%s, ffmpeg=%s) — dépendance manquante ?",
            row["id"], row["kind"], _pillow_available(), _ffmpeg_path() is not None,
        )
        return None, "no_tools"

    # 3bis) VERSION ÉDITÉE (miniPaint, table ``media_editions``) : PRIORITÉ
    # absolue pour la vignette — c'est l'image que la galerie montre. Le
    # fichier édité est un rendu FINI (aucun état « pending » possible) : il
    # est téléchargé du storage et sert de source à la vignette.
    storage = get_storage()
    src_rendered = None
    src_tmp = None
    if edition is not None:
        src_tmp = os.path.join(
            TEMP_DIR,
            f"tedit_{row['id']}_{secrets.token_hex(4)}{edition['ext'] or ''}",
        )
        if not storage.download(edition["storage_path"], src_tmp):
            # Le temporaire peut exister PARTIELLEMENT (téléchargement
            # interrompu) : il est retiré ici, comme sur le chemin nominal.
            with contextlib.suppress(OSError):
                os.remove(src_tmp)
            src_tmp = None
            with contextlib.suppress(OSError):
                os.remove(tmp_out)
            logging.warning(
                "[media] vignette id=%s : version éditée illisible depuis le "
                "storage (%s)", row["id"], edition["storage_path"],
            )
            return None, "source_unavailable"
    # 3ter) ÉDITION ``.edt`` : le rendu est fait HORS REQUÊTE
    # (``media_render``). S'il est prêt, la vignette est générée depuis le PNG
    # rendu (déjà EXIF-transposé puis édité — même ordre que le pack, resize
    # APRÈS) ; sinon on répond un état HONNÊTE (pending/error), jamais une
    # vignette de l'original qui ferait croire que l'édition n'existe pas.
    # Jamais atteint quand une version éditée existe (priorité ci-dessus).
    elif _media_has_edits(row):
        erow = _edits_row(row["id"])
        if erow is not None:
            status, rendered_path = media_render.ensure_rendered(row, erow)
            if status == "pending":
                with contextlib.suppress(OSError):
                    os.remove(tmp_out)
                return None, "render_pending"
            if status != "ready" or not rendered_path:
                with contextlib.suppress(OSError):
                    os.remove(tmp_out)
                return None, "render_failed"
            src_rendered = rendered_path

    # 4) Générer depuis le média source (téléchargé du storage) — ou depuis la
    #    version éditée / le rendu édité quand le média en porte une.
    if src_rendered is None and src_tmp is None:
        src_tmp = os.path.join(TEMP_DIR, f"tsrc_{row['id']}{row['ext'] or ''}")
        if not storage.download(row["final_path"], src_tmp):
            # Même garde que pour la version éditée : un temporaire partiel ne
            # doit pas rester sur le disque local du backend.
            with contextlib.suppress(OSError):
                os.remove(src_tmp)
            src_tmp = None
            with contextlib.suppress(OSError):
                os.remove(tmp_out)
            logging.warning(
                "[media] vignette id=%s : média source illisible depuis le storage (%s)",
                row["id"], row["final_path"],
            )
            return None, "source_unavailable"
    src_for_thumb = src_rendered or src_tmp
    try:
        if not _generate_thumbnail(row["kind"], src_for_thumb, tmp_out, size):
            logging.warning(
                "[media] vignette id=%s : génération échouée (kind=%s, Pillow=%s, ffmpeg=%s)",
                row["id"], row["kind"], _pillow_available(), _ffmpeg_path() is not None,
            )
            return None, "generation_failed"
        # 5) Publication ATOMIQUE dans le cache local (rename sur le même FS).
        os.replace(tmp_out, thumb_path)
    except OSError as e:
        logging.error("[media] écriture vignette locale impossible (%s) : %s", thumb_path, e)
        return None, "cache_unavailable"
    finally:
        if src_tmp is not None:
            with contextlib.suppress(OSError):
                os.remove(src_tmp)
        with contextlib.suppress(OSError):
            os.remove(tmp_out)
    return thumb_path, None


def _persist_technical_metadata(media_id, tech):
    """Persiste les métadonnées techniques + ``meta_checked=1`` (idempotent)."""
    conn = get_db()
    try:
        conn.execute(
            "UPDATE media_files SET width = ?, height = ?, duration_ms = ?, "
            "codec = ?, meta_checked = 1 WHERE id = ?",
            (tech.get("width"), tech.get("height"), tech.get("duration_ms"),
             tech.get("codec"), media_id),
        )
        conn.commit()
    finally:
        conn.close()


def _needs_technical_backfill(row):
    """Faut-il (re)tenter l'extraction technique pour cette ligne ?

    Deux cas :

      - ``meta_checked=0`` : colonnes jamais renseignées (lignes antérieures à
        la migration, ou extraction précédemment impossible) → on tente ;
      - ``meta_checked=1`` mais technique ENTIÈREMENT NULL : l'upload a eu
        lieu alors que l'outil manquait dans le déploiement (Pillow absent côté
        prod pendant l'incident, ffprobe absent pour vidéo/audio). La tentative
        était vacuité → on retente MAINTENANT si un outil adapté au type est
        disponible (réparation « one-shot » des médias anciens). Sans outil, on
        ne relit PAS le fichier pour rien (pas de coût sur chaque requête).

    Un échec persistant (fichier corrompu) peut relancer une tentative à
    chaque appel de /metadata : route déclenchée à la demande (panneau d'infos),
    jamais en boucle automatique — compromis assumé pour l'auto-réparation.
    """
    if not row["meta_checked"]:
        return True
    if (row["width"] is not None or row["height"] is not None
            or row["duration_ms"] is not None or row["codec"] is not None):
        return False
    kind = row["kind"]
    if kind == "image":
        # Repli d'extraction d'image = ffprobe (comme _extract_technical_metadata).
        return _pillow_available() or _ffprobe_path() is not None
    if kind in ("video", "audio"):
        return _ffprobe_path() is not None
    return False


def _backfill_technical_metadata(row):
    """Backfill paresseux : télécharge le média, extrait, persiste.

    Retourne ``True`` si l'extraction a été tentée et persistée, ``False`` si
    le fichier est inaccessible (on NE marque PAS ``meta_checked`` pour
    réessayer plus tard). Compat arrière : les médias uploadés avant l'ajout
    des colonnes restent servis.
    """
    storage = get_storage()
    local_tmp = os.path.join(TEMP_DIR, f"meta_{row['id']}{row['ext'] or ''}")
    if not storage.download(row["final_path"], local_tmp):
        return False
    try:
        tech = _extract_technical_metadata(row["kind"], local_tmp) or {}
        _persist_technical_metadata(row["id"], tech)
        return True
    finally:
        with contextlib.suppress(Exception):
            os.remove(local_tmp)


def _metadata_json(row):
    """Sérialise les métadonnées détaillées d'un média (route /metadata)."""
    width = row["width"]
    height = row["height"]
    duration_ms = row["duration_ms"]
    ratio = round(width / height, 4) if (width and height) else None
    tags, tags_detail = _tags_payload(_media_tags_rows(row["id"]))
    return {
        "id": row["id"],
        "filename": f"{row['filename']}{row['ext']}" if row["filename"] else "",
        "subfolder": row["subfolder"] or "",
        "kind": row["kind"],
        "ext": row["ext"] or "",
        "size": row["size"] or 0,
        "created_at": row["created_at"] or "",
        "width": width,
        "height": height,
        "ratio": ratio,
        "duration": round(duration_ms / 1000.0, 3) if duration_ms is not None else None,
        "duration_ms": duration_ms,
        "codec": row["codec"],
        "prompt": row["prompt_text"] or "",
        "workflow": row["workflow_json"] or "",
        "has_prompt": bool(row["has_prompt"]),
        "has_workflow": bool(row["has_workflow"]),
        "has_edits": _media_has_edits(row),
        "favorite": bool(row["favorite"]),
        # Tags (manuel/IA) : liste de chaînes + détail (source). Utile au
        # panneau d'infos ET à l'auto-tagging IA à venir.
        "tags": tags,
        "tags_detail": tags_detail,
    }


# ── Export : conversion À LA VOLÉE (format de fichier de l'UI) ────────
#
# Compromis assumé : la conversion part de L'ORIGINAL, jamais du cache de
# vignettes. Le cache de vignettes plafonne à 512 px et ne contient qu'un JPEG
# ré-encodé à quality=82 : l'utiliser pour un export DÉGRADERAIT le fichier
# livré. Aucun nouveau cache n'est créé (un cache d'exports devrait être indexé
# par (id, format, quality), avec éviction et croissance disque non bornée pour
# un bénéfice nul : l'export est une action EXPLICITE et RARE, une par fichier).
# Coût par export : 1 lecture du storage + 1 transcodage Pillow, puis
# suppression du fichier temporaire (aucun dérivé ne survit à la requête).


def _export_error(message, code, status=400):
    """Réponse d'erreur d'export (JSON + ``code`` stable + aucun cache).

    Même forme que les erreurs de vignette (``/thumbnail``) : un ``code``
    machine-lisible pour le diagnostic, un ``error`` en français pour l'UI, et
    ``Cache-Control: no-store`` pour qu'aucun cache (navigateur ou
    intermédiaire) ne fige un refus ni un échec transitoire.
    """
    resp = jsonify({"error": message, "code": code})
    resp.status_code = status
    resp.headers["Cache-Control"] = EXPORT_CACHE_CONTROL
    return resp


def _export_format_error(raw):
    """Valide ``?format=`` : ``(format, None)`` ou ``(None, message)``.

    Validation STRICTE (aucun repli silencieux, contrairement au pack ComfyUI
    qui replie une vidéo sur mp4 et un audio sur wav) : un format absent ou
    inconnu est un 400 explicite listant les formats acceptés. L'alias
    ``jpeg`` n'est PAS accepté : une seule graphie par format, pour que la
    parité UI ↔ backend reste vérifiable mécaniquement.
    """
    if raw is None or not str(raw).strip():
        return None, (
            "Paramètre 'format' manquant "
            f"(formats acceptés : {', '.join(EXPORT_IMAGE_FORMATS)})"
        )
    fmt = str(raw).strip().lower()
    if fmt not in EXPORT_IMAGE_FORMATS:
        return None, (
            f"Format d'export inconnu : '{fmt}' "
            f"(formats acceptés : {', '.join(EXPORT_IMAGE_FORMATS)})"
        )
    return fmt, None


def _export_quality_error(raw, fmt):
    """Valide ``?quality=`` pour ``fmt`` : ``(qualité, None)`` ou ``(None, msg)``.

    Pour un format SANS PERTE (PNG, TIFF), la qualité est sans objet : le
    paramètre est IGNORÉ (``(None, None)``) plutôt que refusé — l'UI ne l'envoie
    pas, et un client qui le passerait ne doit pas casser. Absent → défaut ; non
    entier ou hors bornes → 400 explicite (jamais de clamp silencieux : une
    qualité rognée en douce produirait un fichier différent de la demande).
    """
    if fmt not in EXPORT_QUALITY_FORMATS:
        return None, None
    if raw is None or not str(raw).strip():
        return EXPORT_QUALITY_DEFAULT, None
    try:
        quality = int(str(raw).strip())
    except (TypeError, ValueError):
        return None, (
            f"Qualité invalide : '{raw}' n'est pas un entier "
            f"({EXPORT_QUALITY_MIN}-{EXPORT_QUALITY_MAX})"
        )
    if quality < EXPORT_QUALITY_MIN or quality > EXPORT_QUALITY_MAX:
        return None, (
            f"Qualité hors bornes : {quality} "
            f"(attendu {EXPORT_QUALITY_MIN}-{EXPORT_QUALITY_MAX})"
        )
    return quality, None


def _export_codec_available(fmt):
    """Le Pillow INSTALLÉ sait-il écrire ``fmt`` ? (dégradation propre)

    Détection DYNAMIQUE (aucun cache), comme ``_pillow_available`` : installer
    un Pillow compilé avec libwebp prend effet sans redémarrer Flask. PNG est
    toujours disponible (l'écriture PNG ne dépend pas d'un codec optionnel) ;
    JPEG, WEBP et TIFF dépendent du build — le nom de la feature est lu dans
    ``_EXPORT_CODEC_FEATURE`` (TIFF = ``libtiff``, pas ``tiff``).
    """
    if not _pillow_available():
        return False
    feature = _EXPORT_CODEC_FEATURE.get(fmt)
    if feature is None:
        # Format sans codec optionnel (PNG) : rien à vérifier.
        return True
    try:
        from PIL import features
        return bool(features.check(feature))
    except Exception:
        return False


def _export_flatten_rgb(im):
    """Aplatit une image à transparence sur fond BLANC (JPEG n'a pas d'alpha).

    ``Image.convert('RGB')`` jetterait le canal alpha sans composer : les zones
    transparentes prendraient la couleur résiduelle du pixel (souvent du noir),
    alors qu'un PNG exporté en JPEG doit rester lisible sur fond clair.
    """
    from PIL import Image

    has_alpha = im.mode in ("RGBA", "LA") or (
        im.mode == "P" and "transparency" in im.info
    )
    if has_alpha:
        rgba = im.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.split()[-1])
        return background
    if im.mode != "RGB":
        return im.convert("RGB")
    return im


def _export_include_metadata(args):
    """Valide ``?include_metadata=`` : ``(0|1, None)`` ou ``(None, message)``.

    Absent ou vide → ``0`` (comportement HISTORIQUE : aucun chunk texte).
    ``1``/``true`` → ``1`` ; ``0``/``false`` → ``0``. Toute autre valeur → 400
    explicite : une option qui change le CONTENU du fichier livré ne doit pas
    être interprétée en silence (contrairement à ``?quality=``, ignoré sur les
    formats sans perte, où l'absence d'effet est sans conséquence).
    """
    raw = args.get(EXPORT_METADATA_PARAM)
    if raw is None or not str(raw).strip():
        return 0, None
    value = str(raw).strip().lower()
    if value in ("1", "true"):
        return 1, None
    if value in ("0", "false"):
        return 0, None
    return None, (
        f"Paramètre '{EXPORT_METADATA_PARAM}' invalide : '{raw}' "
        "(attendu 1 ou 0)"
    )


def _export_json_or_text(text):
    """Sérialise ``text`` en JSON : tel quel si c'en est déjà, sinon en chaîne.

    ``media_files.prompt_text`` contient du TEXTE libre (pas nécessairement du
    JSON) alors que le chunk ``prompt`` de ComfyUI contient du JSON. On reste
    honnête : si le contenu est déjà du JSON valide on l'écrit tel quel (aucun
    ré-encodage, aucun octet inventé), sinon on l'emballe en chaîne JSON — un
    consommateur peut donc toujours faire ``json.loads`` sur le chunk.
    """
    try:
        json.loads(text)
        return text
    except (TypeError, ValueError):
        return json.dumps(text, ensure_ascii=False)


def _export_metadata_chunks(row):
    """Champs texte à EMBARQUER, lus depuis la BASE (jamais depuis le fichier).

    - ``parameters`` : ``prompt_text`` brut (texte lisible, style A1111) ;
    - ``prompt`` : même contenu sérialisé en JSON (cf. ``_export_json_or_text``) ;
    - ``workflow`` : ``workflow_json`` brut (c'est déjà le JSON du workflow).

    Un champ vide en base n'est PAS écrit (aucun chunk vide : l'absence de
    métadonnée est une information, un chunk vide n'en est pas une).
    """
    prompt_text = (row["prompt_text"] or "").strip()
    workflow_json = (row["workflow_json"] or "").strip()
    chunks = {}
    if prompt_text:
        chunks["parameters"] = prompt_text
        chunks["prompt"] = _export_json_or_text(prompt_text)
    if workflow_json:
        chunks["workflow"] = workflow_json
    return chunks


def _export_png_info(chunks):
    """Construit le ``PngInfo`` des chunks texte (``tEXt``, ``iTXt`` si UTF-8).

    ``PngInfo.add_text`` de Pillow écrit un ``tEXt`` (latin-1) et bascule
    AUTOMATIQUEMENT en ``iTXt`` (UTF-8) si la valeur n'est pas encodable en
    latin-1 — indispensable ici : un prompt accentué ou emoji ferait sinon
    échouer tout l'export. Dans les deux cas le texte est relisible par Pillow
    (``Image.open(...).text``) et par les outils ComfyUI.
    """
    from PIL import PngImagePlugin

    info = PngImagePlugin.PngInfo()
    for key in EXPORT_METADATA_FIELDS:
        value = chunks.get(key)
        if value:
            info.add_text(key, value)
    return info


def _export_image_file(src_path, out_path, fmt, quality=None, png_text=None):
    """Convertit ``src_path`` vers ``out_path`` au format ``fmt`` (Pillow).

    Orientation EXIF appliquée (``exif_transpose``) : le fichier livré est
    DROIT, sinon une photo portrait ressortirait couchée. Les métadonnées
    (EXIF/ICC/textes) ne sont PAS recopiées : voir la docstring de la route
    ``media_export`` (le prompt/workflow de la galerie ne vit pas dans le
    fichier mais en base, et reste servi par ``/metadata``).

    ``png_text`` (dict ``{champ: texte}``, ``None`` par défaut) : chunks texte à
    EMBARQUER. Ignoré pour tout format autre que PNG (seul format supporté —
    l'appelant a déjà refusé les autres en amont).

    Retourne ``True`` si le fichier a bien été écrit et n'est pas vide.
    """
    try:
        from PIL import Image, ImageOps

        with Image.open(src_path) as im:
            im.load()
            im = ImageOps.exif_transpose(im)
            if fmt == "jpg":
                _export_flatten_rgb(im).save(
                    out_path, "JPEG", quality=quality, optimize=True, progressive=True
                )
            elif fmt == "webp":
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
                im.save(out_path, "WEBP", quality=quality, method=4)
            elif fmt == "tiff":
                # TIFF SANS PERTE (LZW, aligné sur le pack ComfyUI) : ``quality``
                # n'a pas de sens ici et n'est donc pas transmis (même politique
                # que PNG — le paramètre est IGNORÉ en amont, jamais appliqué).
                # Aucune conversion de mode : Pillow écrit RGB/RGBA/L/P/LA/CMYK
                # en TIFF tel quel (vérifié), donc aucun pixel n'est dégradé.
                im.save(out_path, "TIFF", compression=EXPORT_TIFF_COMPRESSION)
            else:
                save_kwargs = {"compress_level": EXPORT_PNG_COMPRESS_LEVEL}
                if png_text:
                    # Chunks tEXt/iTXt écrits DANS le fichier : c'est ce que
                    # ComfyUI fait ("parameters"/"prompt"/"workflow").
                    save_kwargs["pnginfo"] = _export_png_info(png_text)
                im.save(out_path, "PNG", **save_kwargs)
        return os.path.isfile(out_path) and os.path.getsize(out_path) > 0
    except Exception as e:
        logging.warning("[media] export Pillow échoué (%s, format=%s) : %s", src_path, fmt, e)
        return False


# ── Corbeille (soft delete) : helpers ────────────────────────────────

# Borne de sécurité des opérations groupées (multi-select UI) : refuse une
# requête déraisonnable (DoS par payload) plutôt que de la traiter.
MAX_BULK_IDS = 500


def _now_iso():
    """Horodatage ISO-8601 en UTC (colonne ``trashed_at``)."""
    return datetime.now(timezone.utc).isoformat()


def _fetch_media(media_id):
    """Récupère une ligne ``media_files`` par id (ou ``None``)."""
    conn = get_db()
    try:
        return conn.execute(
            "SELECT * FROM media_files WHERE id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


def _media_owner_guard(row, user_id):
    """Autorise l'accès à un média rangé (propriétaire ou admin).

    Retourne ``None`` si l'accès est autorisé, sinon un couple
    ``(response, status)`` prêt à être retourné par une route. Un média
    inexistant ou non rangé (upload en cours, erreur) est un 404 ; un média
    appartenant à autrui (hors admin) est un 403 — même règle que
    ``/download`` et ``/thumbnail``.
    """
    if not row or row["status"] not in _MEDIA_STATUSES or not row["final_path"]:
        return jsonify({"error": "Média introuvable"}), 404
    if row["user_id"] != user_id and not is_admin(user_id):
        return jsonify({"error": "Accès refusé"}), 403
    return None


def _set_trashed(media_id, trashed):
    """Applique ou retire l'état corbeille (idempotent).

    Passage en corbeille : ``status='trashed'`` et ``trashed_at`` horodaté une
    seule fois (``COALESCE`` → un re-delete conserve l'horodatage d'origine).
    Restauration : ``status='complete'`` et ``trashed_at=NULL``. Retourne la
    ligne à jour.
    """
    conn = get_db()
    try:
        if trashed:
            conn.execute(
                "UPDATE media_files SET status = 'trashed', "
                "trashed_at = COALESCE(trashed_at, ?) WHERE id = ?",
                (_now_iso(), media_id),
            )
        else:
            conn.execute(
                "UPDATE media_files SET status = 'complete', trashed_at = NULL "
                "WHERE id = ?",
                (media_id,),
            )
        conn.commit()
        return conn.execute(
            "SELECT * FROM media_files WHERE id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


def _set_favorite(media_id, favorite):
    """Applique le drapeau favori (idempotent) et retourne la ligne à jour.

    ``favorite`` est un booléen Python → stocké 0/1. Aucune autre colonne n'est
    touchée (le média reste ``complete``/``trashed``, la corbeille est
    indépendante du favori).
    """
    conn = get_db()
    try:
        conn.execute(
            "UPDATE media_files SET favorite = ? WHERE id = ?",
            (1 if favorite else 0, media_id),
        )
        conn.commit()
        return conn.execute(
            "SELECT * FROM media_files WHERE id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


def _parse_favorite(value):
    """Valide le booléen ``favorite`` d'un body JSON (``None`` si invalide).

    Accepte un booléen JSON (``true``/``false``) ou les entiers 0/1 par
    tolérance API ; toute autre valeur (chaîne, null, absent) est refusée.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    return None


# ── Édition d'image (``.edt`` v2) : accès base, masques sidecar, invalidation ──

def _media_has_edits(row):
    """Le média porte-t-il une édition ? (``False`` si colonne absente)."""
    try:
        return bool(row["has_edits"])
    except (IndexError, KeyError, TypeError):
        return False


def _edits_row(media_id):
    """Ligne ``media_edits`` d'un média (ou ``None``)."""
    conn = get_db()
    try:
        return conn.execute(
            "SELECT * FROM media_edits WHERE media_id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


def _edits_error(message, code, status=400):
    """Réponse d'erreur d'édition : ``code`` stable + aucune mise en cache."""
    resp = jsonify({"error": message, "code": code})
    resp.status_code = status
    resp.headers["Cache-Control"] = EXPORT_CACHE_CONTROL
    return resp


def _edits_mask_file_ref(row, ctrl_id):
    """Référence relative d'un masque : ``edit/<base>_mask_<id>.png``.

    Convention IDENTIQUE au pack ComfyUI (``edit_routes.py``) : le fichier
    vit dans le dossier ``edit/`` voisin du média sur le storage.
    """
    base = _sanitize_filename(row["filename"] or f"media-{row['id']}")
    safe_id = re.sub(r"[^A-Za-z0-9_-]", "_", str(ctrl_id or ""))[:64] or "mask"
    return f"{EDIT_DIR_NAME}/{base}_mask_{safe_id}.png"


def _edits_mask_remote_path(row, file_ref):
    """Chemin STORAGE d'un masque référencé par un contrôle ``mask``.

    Refuse toute référence hors du dossier ``edit/`` du média (anti
    path-traversal) : la référence DOIT commencer par ``edit/`` et être un
    chemin relatif sain. Lève ``ValueError`` sinon.
    """
    if not isinstance(file_ref, str) or not file_ref:
        raise ValueError("référence de masque absente")
    if not file_ref.startswith(EDIT_DIR_NAME + "/"):
        raise ValueError(f"référence de masque hors du dossier {EDIT_DIR_NAME}/ : {file_ref!r}")
    _assert_safe_relpath(file_ref)
    media_dir = os.path.dirname(row["final_path"] or "")
    rel = f"{media_dir}/{file_ref}" if media_dir else file_ref
    _assert_safe_relpath(rel)
    return rel


def _edit_mask_files(edits_json):
    """Références ``controls[].file`` des contrôles ``mask`` d'un ``.edt``."""
    try:
        doc = json.loads(edits_json) if isinstance(edits_json, str) else (edits_json or {})
    except (TypeError, ValueError):
        return []
    controls = doc.get("controls") if isinstance(doc, dict) else None
    if not isinstance(controls, list):
        return []
    files = []
    for ctrl in controls:
        if (isinstance(ctrl, dict) and ctrl.get("type") == "mask"
                and isinstance(ctrl.get("file"), str) and ctrl.get("file")):
            files.append(ctrl["file"])
    return files


def _edit_mask_file_for_id(edits_json, mask_id):
    """Référence ``file`` du contrôle ``mask`` d'identifiant ``mask_id``.

    Le ``mask_id`` reçu d'une URL n'est JAMAIS interprété comme un chemin : il
    est seulement COMPARÉ aux identifiants des contrôles ``mask`` de la ligne
    ``media_edits`` courante ; c'est la référence ``file`` de CE contrôle qui
    est ensuite confinée au dossier ``edit/`` par ``_edits_mask_remote_path``.
    Retourne ``None`` si aucun contrôle ``mask`` ne porte cet id (ou s'il n'a
    pas de fichier) — l'appelant répond alors 404.
    """
    if not isinstance(mask_id, str) or not mask_id or len(mask_id) > 128:
        return None
    try:
        doc = json.loads(edits_json) if isinstance(edits_json, str) else (edits_json or {})
    except (TypeError, ValueError):
        return None
    controls = doc.get("controls") if isinstance(doc, dict) else None
    if not isinstance(controls, list):
        return None
    for ctrl in controls:
        if (isinstance(ctrl, dict) and ctrl.get("type") == "mask"
                and isinstance(ctrl.get("id"), str) and ctrl["id"] == mask_id
                and isinstance(ctrl.get("file"), str) and ctrl["file"]):
            return ctrl["file"]
    return None


def _decode_edit_mask_png(raw):
    """Décode et valide un masque PNG (data URL ou base64) → octets PNG ``L``.

    Bornes : taille décodée <= ``maxMaskBytes`` (2 Mio) et côté <=
    ``maxMaskSide`` (4096). Le mode est normalisé en niveaux de gris ``L``
    (convention du pack). Lève ``ValueError`` (message FR) si invalide.
    """
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("masque vide ou illisible")
    data = raw.strip()
    if data.startswith("data:"):
        data = data.split(",", 1)[1] if "," in data else ""
    if not data:
        raise ValueError("masque vide ou illisible")
    try:
        blob = base64.b64decode(data, validate=True)
    except Exception:
        raise ValueError("masque base64 invalide")
    if len(blob) > EDIT_MASK_BYTES_MAX:
        raise ValueError(
            f"masque trop volumineux : {len(blob)} octets pour un maximum de "
            f"{EDIT_MASK_BYTES_MAX}"
        )
    try:
        from PIL import Image
        import io
        with Image.open(io.BytesIO(blob)) as im:
            im.load()
            if im.format != "PNG":
                raise ValueError("le masque doit être un PNG")
            if im.width <= 0 or im.height <= 0:
                raise ValueError("dimensions de masque invalides")
            if im.width > EDIT_MASK_SIDE_MAX or im.height > EDIT_MASK_SIDE_MAX:
                raise ValueError(
                    f"masque trop grand : {im.width}×{im.height} "
                    f"(côté max {EDIT_MASK_SIDE_MAX})"
                )
            gray = im if im.mode == "L" else im.convert("L")
            out = io.BytesIO()
            gray.save(out, "PNG")
            png = out.getvalue()
    except ValueError:
        raise
    except Exception:
        raise ValueError("masque PNG illisible")
    if len(png) > EDIT_MASK_BYTES_MAX:
        raise ValueError(
            f"masque trop volumineux : {len(png)} octets pour un maximum de "
            f"{EDIT_MASK_BYTES_MAX}"
        )
    return png


def _storage_upload_bytes(storage, data, remote_path):
    """Écrit ``data`` sur le storage via ``upload`` (jamais par list_dir)."""
    local_tmp = os.path.join(TEMP_DIR, f"editmask_{secrets.token_hex(6)}.png")
    try:
        with open(local_tmp, "wb") as fh:
            fh.write(data)
        return bool(storage.upload(local_tmp, remote_path))
    except Exception:
        logging.exception("[media] écriture masque échouée : %s", remote_path)
        return False
    finally:
        with contextlib.suppress(OSError):
            os.remove(local_tmp)


def _delete_edit_masks(storage, row, files):
    """Supprime des masques PNG du storage (best-effort) → nombre effacés."""
    removed = 0
    for file_ref in sorted(set(files or [])):
        try:
            remote = _edits_mask_remote_path(row, file_ref)
        except ValueError:
            continue
        try:
            if storage.delete(remote):
                removed += 1
        except Exception:
            logging.warning("[media] suppression du masque échouée : %s", remote)
    return removed


def _invalidate_media_edits(row):
    """Invalide le cache LOCAL de vignette après un changement d'édition.

    Depuis que le NOM du fichier de cache porte la révision
    (``…_<taille>_r<rev>.jpg``), un bump de ``thumb_rev`` désigne de lui-même
    un fichier NEUF : cette purge est un RAMASSE-MIETTES des révisions
    antérieures (toutes tailles), plus le mécanisme de fraîcheur.

    Un échec de suppression est JOURNALISÉ (``logging.warning``) et ne fait
    jamais échouer la requête : il ne peut plus servir une vignette périmée,
    mais un résidu disque doit rester diagnosticable (``contextlib.suppress``
    rendait l'échec totalement muet).
    """
    try:
        _purge_thumb_cache_files(row)
    except Exception:
        logging.warning(
            "[media] invalidation du cache de vignette échouée id=%s",
            _row_get(row, 'id'), exc_info=True,
        )


# ── VERSION ÉDITÉE (édition rasterisée par l'outil externe miniPaint) ────────
#
# Modèle : l'ORIGINAL n'est JAMAIS écrasé (``media_files.final_path`` et son
# fichier restent intacts). La version éditée est un FICHIER à part, rangé sur
# le storage dans le dossier ``edit/`` VOISIN du média — même convention que
# les masques PNG (``edit/<base>_mask_<id>.png``) — et suivie par une ligne
# ``media_editions`` (``media_id`` clé primaire, ``storage_path``,
# ``ext``, ``rev``). ``media_files.has_edits`` = 1 et ``thumb_rev`` +1 à chaque
# changement : la vignette et l'aperçu suivent.
#
# PRIORITÉ D'AFFICHAGE (vignette, ``/preview``, ``/export``, ré-édition) :
#   version éditée (``media_editions``)  >  rendu ``.edt`` (``media_edits``)
#   >  original (``/download``, toujours lui).
# ``/download`` RESTE l'original, octet pour octet.

def _edition_row(media_id):
    """Ligne ``media_editions`` d'un média (ou ``None``).

    C'est la SOURCE DE VÉRITÉ de la version éditée : ``media_files.has_edits``
    n'en est que l'indicateur dénormalisé (lu par l'UI sans jointure).
    Tolérant : une base non migrée (table absente) rend ``None`` plutôt qu'une
    erreur 500.
    """
    conn = get_db()
    try:
        return conn.execute(
            "SELECT * FROM media_editions WHERE media_id = ?", (media_id,)
        ).fetchone()
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def _has_edition(media_id):
    """Le média porte-t-il une version éditée ? (booléen, jamais d'erreur)."""
    return _edition_row(media_id) is not None


def _edition_project_path(edition):
    """Chemin STORAGE du PROJET À CALQUES d'une ligne d'édition (``''`` si aucun).

    Tolérant : ligne absente, colonne manquante (base non migrée) → ``''``, ce
    qui signifie « aucun projet conservé ». Jamais d'exception : cette valeur
    est lue sur le chemin d'affichage (``_media_json``).
    """
    if edition is None:
        return ''
    return str(_row_get(edition, 'project_path', '') or '')


def _edition_file_ref(row, ext):
    """Référence relative de la version éditée : ``edit/<base>_edited.<ext>``.

    Convention IDENTIQUE aux masques (``_edits_mask_file_ref``) : le fichier
    vit dans le dossier ``edit/`` voisin du média sur le storage.
    """
    base = _sanitize_filename(row["filename"] or f"media-{row['id']}")
    return f"{EDIT_DIR_NAME}/{base}_edited{ext}"


def _edition_remote_path(row, ext):
    """Chemin STORAGE (relatif) de la version éditée de CE média.

    Même règle de confinement que ``_edits_mask_remote_path`` : le fichier
    reste sous ``<dossier du média>/edit/``. Lève ``ValueError`` si le chemin
    construit n'est pas un relatif sain.
    """
    ref = _edition_file_ref(row, ext)
    media_dir = os.path.dirname(row["final_path"] or "")
    rel = f"{media_dir}/{ref}" if media_dir else ref
    _assert_safe_relpath(rel)
    return rel


def _delete_edition_file(storage, edition):
    """Supprime du storage le fichier d'une version éditée (best-effort)."""
    path = (edition["storage_path"] if edition else "") or ""
    return _delete_storage_path(storage, path, what="version éditée")


def _delete_storage_path(storage, path, *, what="fichier"):
    """Supprime un fichier du storage (best-effort, échec journalisé).

    Retourne ``True`` seulement si le storage confirme la suppression. Un chemin
    vide ne fait rien et rend ``False`` (rien à supprimer, ce n'est pas un
    échec).
    """
    if not path:
        return False
    try:
        return bool(storage.delete(path))
    except Exception:
        logging.warning("[media] suppression de %s échouée : %s", what, path)
        return False


def _edition_project_ref(row):
    """Référence relative du PROJET miniPaint : ``edit/<base>_project.json``.

    Même dossier ``edit/`` et même base que le fichier édité, avec un suffixe
    distinct (``_project.json``) : aucun risque de collision avec
    ``_edited.<ext>`` ni avec un masque (``_mask_<id>.png``).
    """
    base = _sanitize_filename(row["filename"] or f"media-{row['id']}")
    return f"{EDIT_DIR_NAME}/{base}_project{EDITION_PROJECT_EXT}"


def _edition_project_remote_path(row):
    """Chemin STORAGE (relatif) du projet miniPaint de CE média.

    Même confinement que ``_edition_remote_path`` : le fichier reste sous
    ``<dossier du média>/edit/``. Lève ``ValueError`` si le chemin construit
    n'est pas un relatif sain.
    """
    ref = _edition_project_ref(row)
    media_dir = os.path.dirname(row["final_path"] or "")
    rel = f"{media_dir}/{ref}" if media_dir else ref
    _assert_safe_relpath(rel)
    return rel


def _serve_storage_blob(row, storage_path, *, ext, as_attachment,
                        download_name, mimetype=None):
    """Sert un fichier du storage (fichier temporaire éphémère, jamais durable).

    Retourne la réponse Flask, ou ``None`` si le fichier est illisible depuis le
    storage (l'appelant décide alors de l'erreur). Aucune copie durable : le
    temporaire vit dans ``TEMP_DIR`` pour la durée de la réponse et est supprimé
    à la fermeture (``call_on_close``), comme ``/download``. Toute réponse est
    ``no-store`` (donnée utilisateur, jamais mise en cache).
    """
    storage = get_storage()
    local_tmp = os.path.join(
        TEMP_DIR, f"sv_{row['id']}_{secrets.token_hex(6)}{ext}"
    )

    def _cleanup_local_tmp():
        with contextlib.suppress(Exception):
            os.remove(local_tmp)

    if not storage_path or not storage.download(storage_path, local_tmp):
        _cleanup_local_tmp()
        return None
    try:
        response = send_file(
            local_tmp,
            as_attachment=as_attachment,
            download_name=download_name,
            mimetype=mimetype or _MIME_BY_EXT.get(ext, "application/octet-stream"),
            conditional=False,
            max_age=0,
        )
    except Exception:
        _cleanup_local_tmp()
        raise
    response.headers["Cache-Control"] = EXPORT_CACHE_CONTROL
    response.call_on_close(_cleanup_local_tmp)
    return response


def _serve_edition(row, edition, *, as_attachment, download_name):
    """Sert la version éditée depuis le storage (fichier temporaire éphémère).

    Retourne la réponse Flask, ou ``None`` si le fichier est illisible depuis le
    storage (l'appelant décide alors de l'erreur). Aucune copie durable : le
    temporaire vit dans ``TEMP_DIR`` pour la durée de la réponse et est supprimé
    à la fermeture (``call_on_close``), comme ``/download``.
    """
    return _serve_storage_blob(
        row, (edition["storage_path"] if edition else "") or "",
        ext=(edition["ext"] if edition else "") or "",
        as_attachment=as_attachment,
        download_name=download_name,
    )


def _parse_bulk_ids(data):
    """Valide ``{ids: [...]}`` → liste d'entiers uniques (ou ``None`` si invalide).

    Les entrées non entières sont ignorées ; le dédoublonnage préserve l'ordre.
    Une valeur trop volumineuse (> ``MAX_BULK_IDS``) est refusée.
    """
    ids = data.get("ids")
    if not isinstance(ids, list):
        return None
    out = []
    seen = set()
    for raw in ids:
        try:
            mid = int(raw)
        except (TypeError, ValueError):
            continue
        if mid in seen:
            continue
        seen.add(mid)
        out.append(mid)
    if len(out) > MAX_BULK_IDS:
        return None
    return out


def _purge_media_row(row):
    """Suppression DÉFINITIVE : fichier + vignettes locales + ligne.

    Le FICHIER média est retiré via ``get_storage()`` (Local ET SFTP). Les
    vignettes vivent dans le CACHE LOCAL (``_thumbnail_cache_path``, une variante
    par taille de ``THUMB_SIZES``) : elles sont retirées du disque local — aucun
    orphelin local. Les vignettes éventuellement restées sur le storage (écrites
    AVANT migration, inoffensives) ne sont PAS touchées ici. Best-effort : un
    fichier déjà absent ne fait pas échouer l'opération (on supprime quand même
    la ligne).
    """
    storage = get_storage()
    removed_file = False
    if row["final_path"]:
        with contextlib.suppress(Exception):
            removed_file = bool(storage.delete(row["final_path"]))
    # Toutes les tailles ET toutes les révisions (ramasse-miettes journalisé).
    _purge_thumb_cache_files(row)
    # ALBUMS PUBLICS : retirer ce média des albums qui le référencent (manifest
    # réécrit, fichiers d'album supprimés) AVANT la suppression de la ligne — la
    # FK CASCADE effacerait sinon les liens sans permettre de réécrire le
    # manifest ni de nettoyer les fichiers. Connexion propre, hors transaction.
    try:
        from album_web import remove_media_from_albums
        remove_media_from_albums(row["id"])
    except Exception:
        logging.exception("[media] propagation album échouée pour id=%s", row["id"])
    # ÉDITION : la ligne ``media_edits`` (FK sans cascade) et les masques PNG
    # sidecar (dossier ``edit/`` du média sur le storage) sont supprimés AVANT
    # la ligne média → aucun orphelin possible (ni en base, ni sur le storage).
    # Le rendu local en cache (``media_render``) est oublié aussi.
    with contextlib.suppress(Exception):
        media_render.invalidate(row["id"], row)
    edit_files = []
    try:
        conn_edits = get_db()
        try:
            erow = conn_edits.execute(
                "SELECT edits_json FROM media_edits WHERE media_id = ?", (row["id"],)
            ).fetchone()
            if erow:
                edit_files = _edit_mask_files(erow["edits_json"])
        finally:
            conn_edits.close()
        if edit_files:
            _delete_edit_masks(storage, row, edit_files)
    except Exception:
        logging.exception("[media] nettoyage des masques d'édition échoué pour id=%s", row["id"])
    # VERSION ÉDITÉE (miniPaint) : le fichier du storage ET la ligne
    # ``media_editions`` disparaissent avec le média — aucun orphelin possible,
    # ni sur le storage ni en base (FK sans cascade).
    with contextlib.suppress(Exception):
        edition_row = _edition_row(row["id"])
        _delete_edition_file(storage, edition_row)
        # PROJET À CALQUES (sidecar JSON) : même sort que le fichier édité.
        _delete_storage_path(
            storage, _edition_project_path(edition_row),
            what="projet à calques",
        )
    conn = get_db()
    try:
        # SUPPRESSION DES TAGS : EXPLICITE (la cascade demandée vit ICI). Elle
        # doit précéder la suppression de la ligne média, car la clé étrangère
        # ``media_tags.media_id`` (sans cascade) REFUSE de laisser un média
        # référencé → aucune ligne de tag orpheline possible. La corbeille
        # (soft delete) NE passe PAS par ici → elle conserve les tags : seule
        # la purge les efface avec le média.
        conn.execute("DELETE FROM media_tags WHERE media_id = ?", (row["id"],))
        # ÉDITION : même garde-fou (FK ``media_edits.media_id`` sans cascade).
        conn.execute("DELETE FROM media_edits WHERE media_id = ?", (row["id"],))
        conn.execute("DELETE FROM media_editions WHERE media_id = ?", (row["id"],))
        # MÉDIAS DÉRIVÉS (éditions miniPaint) : ils SURVIVENT à la purge de
        # leur source (aucune FK, colonne simple). On coupe seulement le lien
        # pour ne jamais laisser une référence pendante vers un id disparu.
        conn.execute(
            "UPDATE media_files SET source_media_id = NULL WHERE source_media_id = ?",
            (row["id"],),
        )
        conn.execute("DELETE FROM media_files WHERE id = ?", (row["id"],))
        conn.commit()
    finally:
        conn.close()
    return removed_file


# ── Routes ────────────────────────────────────────────────────────────

@app.route('/api/media/init', methods=['POST'])
def media_init():
    """Initialise un upload média chunké (auth obligatoire)."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    data = request.get_json(silent=True) or {}

    kind = (data.get('kind') or '').strip().lower()
    if kind not in MEDIA_KINDS:
        return jsonify({'error': f'kind "{kind}" non reconnu (image/video/audio)'}), 400

    ext = _normalize_ext(data.get('ext'))
    if not _validate_ext(kind, ext):
        return jsonify({'error': f'extension "{ext}" invalide pour kind "{kind}"'}), 400

    filename = _sanitize_filename(data.get('filename'))
    subfolder = _sanitize_subfolder(data.get('subfolder'))

    try:
        size = int(data.get('size', 0))
    except (TypeError, ValueError):
        return jsonify({'error': 'size invalide'}), 400
    if size <= 0:
        return jsonify({'error': 'size requis'}), 400

    max_size = _get_max_media_size()
    if size > max_size:
        return jsonify({'error': f'Fichier trop volumineux (max {max_size // (1024 ** 3)} GB)'}), 413

    prompt = data.get('prompt') or ''
    workflow = data.get('workflow') or ''
    if not isinstance(prompt, str) or not isinstance(workflow, str):
        return jsonify({'error': 'prompt/workflow doivent être des chaînes'}), 400

    # MÉDIA DÉRIVÉ (édition par l'outil externe miniPaint) : le client annonce
    # le média SOURCE. L'original n'est JAMAIS écrasé — on crée une NOUVELLE
    # ligne, rattachée à sa source par ``source_media_id``.
    # Validation : source existante, accessible (propriétaire ou admin), de
    # type image, et on n'accepte que kind=image de part et d'autre.
    source_media_id = data.get('source_media_id')
    if source_media_id is not None and source_media_id != '':
        if isinstance(source_media_id, bool) or not isinstance(source_media_id, int):
            return jsonify({'error': 'source_media_id invalide'}), 400
        conn = get_db()
        try:
            src_row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (source_media_id,)
            ).fetchone()
        finally:
            conn.close()
        guard_err = _media_owner_guard(src_row, user_id)
        if guard_err:
            return guard_err
        if src_row["kind"] != "image":
            return jsonify({'error': 'source_media_id doit désigner une image'}), 400
        if kind != "image":
            return jsonify({'error': 'un média dérivé doit être de kind "image"'}), 400
        # Héritage du CONTEXTE de la source : prompt et workflow sont recopiés
        # côté serveur quand le client ne les fournit pas — la généalogie
        # d'un média édité reste ainsi lisible sans effort du client.
        if not prompt:
            prompt = src_row["prompt_text"] or ''
        if not workflow:
            workflow = src_row["workflow_json"] or ''
    else:
        source_media_id = None

    upload_id = secrets.token_urlsafe(16)
    total_chunks = (size + CHUNK_SIZE - 1) // CHUNK_SIZE

    # Les octets transitent TOUJOURS par le backend Flask (Local comme SFTP) :
    # on écrit un fichier temporaire local, puis complete_upload pousse vers le
    # storage abstrait. Le client n'a jamais besoin des credentials SFTP.
    temp_path = os.path.join(TEMP_DIR, f"{upload_id}.tmp")
    with open(temp_path, 'wb'):
        pass

    conn = get_db()
    try:
        cur = conn.execute("""
            INSERT INTO media_files
                (upload_id, user_id, subfolder, filename, ext, kind, size,
                 status, received_chunks, total_chunks, temp_path, final_path,
                 prompt_text, workflow_json, has_prompt, has_workflow,
                 source_media_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', 0, ?, ?, '', ?, ?, ?, ?, ?)
        """, (upload_id, user_id, subfolder, filename, ext, kind, size,
              total_chunks, temp_path, prompt, workflow,
              1 if prompt else 0, 1 if workflow else 0, source_media_id))
        media_id = cur.lastrowid
        conn.commit()
    finally:
        conn.close()

    logging.info(f"[media] Init upload {upload_id}: {filename}{ext} ({size} bytes, "
                 f"{total_chunks} chunks, kind={kind}, user={user_id}"
                 + (f", source_media_id={source_media_id}" if source_media_id else "") + ")")

    return jsonify({
        'upload_id': upload_id,
        'media_id': media_id,
        'chunk_size': CHUNK_SIZE,
        'total_chunks': total_chunks,
    })


@app.route('/api/media/chunk', methods=['POST'])
def media_chunk():
    """Reçoit un chunk et l'append au fichier temporaire de l'upload."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    upload_id = (request.form.get('upload_id') or '').strip()
    try:
        chunk_index = int(request.form.get('chunk_index', -1))
    except (TypeError, ValueError):
        return jsonify({'error': 'chunk_index invalide'}), 400

    if not upload_id or chunk_index < 0:
        return jsonify({'error': 'upload_id et chunk_index requis'}), 400
    if 'data' not in request.files:
        return jsonify({'error': 'data (chunk binaire) requis'}), 400

    conn = get_db()
    try:
        row = conn.execute(
            "SELECT * FROM media_files WHERE upload_id = ?", (upload_id,)
        ).fetchone()
        if not row:
            return jsonify({'error': 'Upload introuvable'}), 404
        if row['user_id'] != user_id:
            return jsonify({'error': 'Accès refusé'}), 403
        if row['status'] != 'uploading':
            return jsonify({'error': f'Upload {row["status"]}, impossible de recevoir des chunks'}), 400

        temp_path = row['temp_path']
        if not temp_path or not os.path.isfile(temp_path):
            return jsonify({'error': 'Fichier temporaire introuvable'}), 500

        chunk_stream = request.files['data'].stream
        with open(temp_path, 'ab') as f:
            while True:
                buf = chunk_stream.read(65536)
                if not buf:
                    break
                f.write(buf)

        new_received = row['received_chunks'] + 1
        conn.execute(
            "UPDATE media_files SET received_chunks = ? WHERE upload_id = ?",
            (new_received, upload_id),
        )
        conn.commit()

        return jsonify({
            'received': chunk_index,
            'total_received': new_received,
            'total_chunks': row['total_chunks'],
        })
    finally:
        conn.close()


@app.route('/api/media/complete', methods=['POST'])
def media_complete():
    """Finalise l'upload : range le fichier sous media/<user>/… + métadonnées."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    data = request.get_json(silent=True) or {}

    upload_id = (data.get('upload_id') or '').strip()
    if not upload_id:
        return jsonify({'error': 'upload_id requis'}), 400

    conn = get_db()
    try:
        row = conn.execute(
            "SELECT * FROM media_files WHERE upload_id = ? AND user_id = ?",
            (upload_id, user_id),
        ).fetchone()
        if not row:
            return jsonify({'error': 'Upload introuvable'}), 404
        if row['status'] != 'uploading':
            return jsonify({'error': f'Upload déjà {row["status"]}'}), 400
        if row['received_chunks'] != row['total_chunks']:
            return jsonify({
                'error': f'Chunks manquants: {row["received_chunks"]}/{row["total_chunks"]}'
            }), 400

        temp_path = row['temp_path'] or ''
        if not os.path.isfile(temp_path):
            conn.execute("UPDATE media_files SET status = 'error' WHERE upload_id = ?", (upload_id,))
            conn.commit()
            return jsonify({'error': 'Fichier temporaire introuvable'}), 500

        actual_size = os.path.getsize(temp_path)
        if actual_size != row['size']:
            logging.warning(f"[media] Size mismatch {upload_id}: expected {row['size']}, got {actual_size}")

        try:
            remote_path = _build_remote_path(user_id, row['subfolder'], row['filename'], row['ext'])
        except ValueError:
            conn.execute("UPDATE media_files SET status = 'error' WHERE upload_id = ?", (upload_id,))
            conn.commit()
            return jsonify({'error': 'Nom de fichier invalide'}), 400

        storage = get_storage()
        remote_path = _resolve_collision(storage, remote_path)

        # Métadonnées techniques : extraites AVANT l'upload, tant que le fichier
        # temporaire local est encore disponible (Pillow pour les images,
        # ffprobe pour vidéo/audio si présent). Dégradation propre : null si
        # l'extraction échoue ou si l'outil est absent. ``meta_checked=1``
        # évite toute relecture ultérieure du fichier.
        tech = _extract_technical_metadata(row['kind'], temp_path) or {}

        if not storage.upload(temp_path, remote_path):
            conn.execute("UPDATE media_files SET status = 'error' WHERE upload_id = ?", (upload_id,))
            conn.commit()
            return jsonify({'error': "Échec de l'upload vers le stockage"}), 500
        with contextlib.suppress(Exception):
            os.remove(temp_path)

        # Nom de base après résolution de collision (le chemin finit par ext).
        final_name = os.path.basename(remote_path)
        final_base = final_name[: -len(row['ext'])] if row['ext'] else final_name

        conn.execute(
            "UPDATE media_files SET status = 'complete', final_path = ?, filename = ?, size = ?, "
            "width = ?, height = ?, duration_ms = ?, codec = ?, meta_checked = 1 "
            "WHERE upload_id = ?",
            (remote_path, final_base, actual_size,
             tech.get('width'), tech.get('height'), tech.get('duration_ms'),
             tech.get('codec'), upload_id),
        )
        conn.commit()

        full_row = conn.execute(
            "SELECT * FROM media_files WHERE upload_id = ?", (upload_id,)
        ).fetchone()

        logging.info(f"[media] Upload {upload_id} complete → {remote_path}")
        return jsonify(_media_json(full_row))
    finally:
        conn.close()


# ── Liste paginée : bornes du paramètre ``?limit=`` ───────────────────
# Le client (galerie) choisit la taille de page, mais une valeur hors bornes
# est CLAMPÉE silencieusement dans [MIN, MAX] (pas de 400 : la demande n'est
# pas fautive, elle est bornée). Seule une valeur PRÉSENTE mais non entière
# est refusée (400) — voir ``_parse_page_limit``.
# PAGE_LIMIT_MAX est le plafond contractuel de pagination : le client distant
# du pack ComfyUI (image_viewer_source_remote.js) aligne sa taille de page
# dessus (REMOTE_PAGE_SIZE) — toute hausse ici doit y être répercutée.
PAGE_LIMIT_DEFAULT = 50
PAGE_LIMIT_MIN = 1
PAGE_LIMIT_MAX = 200


# Tri autorisé → clause ORDER BY (whitelist : jamais de SQL client).
_SORT_SQL = {
    "created_at_desc": "id DESC",
    "created_at_asc": "id ASC",
    "name_asc": "filename COLLATE NOCASE ASC, id DESC",
    "name_desc": "filename COLLATE NOCASE DESC, id DESC",
    "size_desc": "size DESC, id DESC",
    "size_asc": "size ASC, id DESC",
}


def _escape_like(value):
    """Échappe ``%`` / ``_`` / ``\\`` pour un ``LIKE … ESCAPE '\\'``."""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _normalize_dt(value, end):
    """Normalise ``from``/``to`` en horodatage comparable (``YYYY-MM-DD HH:MM:SS``).

    Une date seule (10 car.) est étendue à 00:00:00 (from) ou 23:59:59 (to).
    """
    val = str(value).strip().replace("T", " ")
    if len(val) == 10:
        return val + (" 23:59:59" if end else " 00:00:00")
    return val


def _status_clause(args):
    """Clause WHERE de statut, PARTAGÉE par la liste et la liste des dossiers.

    - absent / ``complete`` → médias VIVANTS (``status='complete'``), les
      corbeillés sont donc EXCLUS par défaut ;
    - ``trashed`` → uniquement la corbeille ;
    - ``all`` → aucune clause (tous les statuts).

    Retourne ``""`` (aucune clause), la clause SQL, ou ``None`` si la valeur
    est invalide (l'appelant renvoie alors 400).
    """
    status = (args.get("status") or "").strip().lower()
    if status == "all":
        return ""
    if status == "trashed":
        return "status = 'trashed'"
    if status in ("", "complete"):
        return "status = 'complete'"
    return None


def _favorite_clause(args):
    """Clause WHERE du filtre favori (``favorite=1`` / ``favorite=0``).

    - absent / vide → aucune clause (pas de filtre, comportement historique) ;
    - ``1``/``true`` → médias favoris ; ``0``/``false`` → médias non favoris ;
    - toute autre valeur → ``None`` (l'appelant renvoie alors 400).

    Retourne ``""`` (aucun filtre), la clause SQL, ou ``None`` si invalide.
    """
    raw = (args.get("favorite") or "").strip().lower()
    if raw == "":
        return ""
    if raw in ("1", "true"):
        return "favorite = 1"
    if raw in ("0", "false"):
        return "favorite = 0"
    return None


def _subfolder_param_values(args):
    """Valeurs BRUTES du paramètre ``subfolders`` (liste), tolérant un dict.

    ``request.args`` est un MultiDict (``getlist``) ; on accepte aussi un dict
    simple pour les appels internes/tests.
    """
    getlist = getattr(args, "getlist", None)
    if callable(getlist):
        return list(getlist("subfolders"))
    value = args.get("subfolders") if hasattr(args, "get") else None
    return [value] if value else []


def _parse_subfolders(args):
    """Liste dédupliquée des sous-dossiers du filtre MULTI ``subfolders``.

    Accepte le paramètre RÉPÉTÉ (``?subfolders=a&subfolders=b``) ET/OU séparé
    par des virgules (``?subfolders=a,b``). Chaque valeur est sanitizée (mêmes
    règles que l'upload) ; une valeur NON vide qui se réduit à du vide est
    invalide → ``None`` (l'appelant renvoie 400).

    Convention RACINE : une valeur PRÉSENTE mais VIDE (``?subfolders=``) désigne
    le dossier racine (``subfolder = ''``) ; l'ABSENCE du paramètre = aucun
    filtre. L'ordre des valeurs est conservé (déduplication stable).
    """
    values = _subfolder_param_values(args)
    if not values:
        return []  # paramètre absent → aucun filtre
    out = []
    seen = set()
    for value in values:
        for raw in str(value).split(","):
            if raw == "":
                safe = ""  # valeur présente mais vide = dossier RACINE
            else:
                raw = raw.strip()
                if raw == "":
                    continue  # espaces parasites → ignorés
                safe = _sanitize_subfolder(raw)
                if not safe:
                    return None  # valeur invalide (ex. « .. ») → 400
            if safe not in seen:
                seen.add(safe)
                out.append(safe)
    return out


def _tags_param_values(args):
    """Valeurs BRUTES du paramètre ``tags`` (liste), tolérant un dict.

    Même mécanique que ``_subfolder_param_values`` : ``request.args`` est un
    MultiDict (``getlist``) ; on accepte aussi un dict simple pour les appels
    internes/tests.
    """
    getlist = getattr(args, "getlist", None)
    if callable(getlist):
        return list(getlist("tags"))
    value = args.get("tags") if hasattr(args, "get") else None
    return [value] if value else []


def _parse_tags_filter(args):
    """Liste dédupliquée des tags du filtre MULTI ``tags`` (sémantique OU).

    Accepte le paramètre RÉPÉTÉ (``?tags=a&tags=b``) ET/OU séparé par des
    virgules (``?tags=a,b``). Chaque valeur est normalisée (``_normalize_tag``) ;
    une valeur NON vide invalide → ``None`` (l'appelant renvoie 400).

    Convention : l'ABSENCE du paramètre = aucun filtre ; un segment vide
    (``?tags=`` ou ``?tags=a,,b``) est simplement IGNORÉ (contrairement à
    ``subfolders`` où le vide signifie « racine », un tag vide n'a pas de sens).
    L'ordre est conservé (déduplication stable, insensible à la casse).
    """
    values = _tags_param_values(args)
    if not values:
        return []
    out = []
    seen = set()
    for value in values:
        for raw in str(value).split(","):
            raw = raw.strip()
            if raw == "":
                continue
            tag = _normalize_tag(raw)
            if tag is None:
                return None
            key = tag.casefold()
            if key in seen:
                continue
            seen.add(key)
            out.append(tag)
    return out


def _parse_page_limit(args):
    """Borne le paramètre ``limit`` de la liste paginée (clamp SILENCIEUX).

    Absent → ``PAGE_LIMIT_DEFAULT``. Toute valeur entière est ramenée dans
    ``[PAGE_LIMIT_MIN, PAGE_LIMIT_MAX]`` sans erreur (un client qui demande
    trop ou trop peu est borné, pas rejeté). Valeur PRÉSENTE mais non entière
    (``abc``, chaîne vide, ``1.5``) → ``None`` : l'appelant répond 400.
    """
    raw = args.get("limit", PAGE_LIMIT_DEFAULT)
    try:
        return min(max(int(raw), PAGE_LIMIT_MIN), PAGE_LIMIT_MAX)
    except (TypeError, ValueError):
        return None


def _formats_param_values(args):
    """Valeurs BRUTES du paramètre ``formats`` (liste), tolérant un dict.

    Même mécanique que ``_tags_param_values`` / ``_subfolder_param_values``.
    """
    getlist = getattr(args, "getlist", None)
    if callable(getlist):
        return list(getlist("formats"))
    value = args.get("formats") if hasattr(args, "get") else None
    return [value] if value else []


def _parse_formats_filter(args):
    """Liste dédupliquée des extensions du filtre MULTI ``formats``.

    Accepte le paramètre RÉPÉTÉ (``?formats=.png&formats=.jpg``) et/ou séparé
    par des virgules (``?formats=.png,.jpg``). Chaque valeur est normalisée par
    ``_normalize_ext`` (minuscules, point initial ajouté : ``png`` ≡ ``.png``)
    puis VALIDÉE par ``_SAFE_EXT_RE`` (``\\.`` + 1 à 8 alphanumériques).

    Choix documenté — une valeur MAL FORMÉE (``?formats=..%2F``) renvoie ``None``
    donc **400**, comme ``tags`` / ``subfolders`` / ``kind`` : c'est le motif
    dominant des filtres multi de la liste, et une faute de frappe ne doit pas
    être ignorée en silence. Une extension VALIDE mais absente de la base n'est
    pas une erreur : elle donne simplement 0 résultat (on ne peut pas énumérer
    les extensions existantes à l'avance, et la liste est déjà exposée par
    ``GET /api/media/formats``). Le vide (``?formats=``) = aucun filtre.
    """
    values = _formats_param_values(args)
    if not values:
        return []
    out = []
    seen = set()
    for value in values:
        for raw in str(value).split(","):
            raw = raw.strip()
            if raw == "":
                continue
            ext = _normalize_ext(raw)
            if not _SAFE_EXT_RE.match(ext):
                return None
            if ext in seen:
                continue
            seen.add(ext)
            out.append(ext)
    return out


def _parse_flag_clause(args, name, column):
    """Clause WHERE d'un filtre booléen (``?has_workflow=1`` / ``=0``).

    Même contrat que ``_favorite_clause`` (dont c'est la généralisation) :
    absent/vide → ``""`` (aucun filtre, comportement historique), ``1``/``true``
    → ``<colonne> = 1``, ``0``/``false`` → ``<colonne> = 0``, toute autre valeur
    → ``None`` (l'appelant répond 400). ``column`` est une constante du code,
    jamais une valeur client (aucune injection SQL possible).
    """
    raw = (args.get(name) or "").strip().lower()
    if raw == "":
        return ""
    if raw in ("1", "true"):
        return f"{column} = 1"
    if raw in ("0", "false"):
        return f"{column} = 0"
    return None


def _parse_tags_mode(args):
    """Sémantique du filtre tags : ``any`` (défaut) | ``all`` | ``None``.

    Absent/vide → ``any`` : le comportement HISTORIQUE (OU), non-régression
    absolue. ``all`` demande la même liste de tags en ET (intersection). Toute
    autre valeur → ``None`` → 400 : changer la sémantique d'un filtre par une
    faute de frappe serait invisible pour l'utilisateur.
    """
    raw = (args.get("tags_mode") or "").strip().lower()
    if raw == "":
        return "any"
    if raw in TAGS_MODES:
        return raw
    return None


def _parse_q_scope(args):
    """Portée de ``?q=`` : ``filename`` (défaut) | ``prompt`` | ``workflow`` | ``all``.

    Absent/vide → ``filename`` : recherche sur le NOM DE FICHIER uniquement,
    soit EXACTEMENT le comportement et le coût historiques. Les autres portées
    sont OPT-IN : elles lisent ``prompt_text`` / ``workflow_json`` avec
    ``LIKE '%x%'``, qu'aucun index ne peut servir (chaque ligne de
    l'utilisateur est examinée). Mesuré sur 30 000 lignes en HTTP (médiane de
    7, cas 0-résultat) : 147 ms en ``filename``, 154 ms en ``prompt``, 142 ms
    en ``workflow``, 191 ms en ``all``, contre 78 ms sans ``q`` — coût ACCEPTÉ,
    et payé UNIQUEMENT si l'appelant l'écrit. Toute valeur inconnue → ``None``
    → 400 (jamais acceptée en silence : ce serait une recherche muette sur le
    prompt alors que le client croit l'avoir demandée).
    """
    raw = (args.get("q_scope") or "").strip().lower()
    if raw == "":
        return "filename"
    if raw in Q_SCOPES:
        return raw
    return None


def _scope_where(user_id, args):
    """Clause WHERE de PORTÉE (utilisateur + statut) — socle de toutes les vues.

    Source UNIQUE de la notion de « univers visible » : la liste filtrée
    (``_build_list_filters``), le total hors filtres (``total_all``),
    ``GET /api/media/folders`` et ``GET /api/media/formats`` doivent compter le
    MÊME ensemble de lignes.

    Retourne ``("user_id = ? AND <statut>", [user_id])`` ou ``None`` si
    ``status`` est invalide (l'appelant répond 400).
    """
    status_clause = _status_clause(args)
    if status_clause is None:
        return None
    where = ["user_id = ?"]
    if status_clause:
        where.append(status_clause)
    return " AND ".join(where), [user_id]


def _build_list_filters(user_id, args):
    """Construit (where_sql, params) pour la liste, d'après les filtres optionnels.

    Tous les filtres sont OPTIONNELS : absents → comportement historique
    (médias ``complete`` de l'utilisateur, SANS les corbeillés). Retourne
    ``None`` si un filtre est invalide (type/sous-dossier(s)/statut/tags/
    formats/drapeaux/tags_mode/q_scope).

    ⚠️ Appelée par la LISTE et par le POLL de la galerie : toute erreur de
    parsing y casserait la galerie entière → chaque nouveau paramètre est lu de
    façon TOLÉRANTE (``(args.get(...) or "")`` : ``None``, non-chaîne, absent)
    et ne rejette (``None`` → 400) qu'une valeur PRÉSENTE et réellement
    invalide.
    """
    scope = _scope_where(user_id, args)
    if scope is None:
        return None
    scope_sql, params = scope
    where = [scope_sql]

    kind = (args.get("kind") or "").strip().lower()
    if kind:
        if kind not in MEDIA_KINDS:
            return None
        where.append("kind = ?")
        params.append(kind)

    subfolder = (args.get("subfolder") or "").strip()
    if subfolder:
        safe = _sanitize_subfolder(subfolder)
        if not safe:
            return None
        # Préfixe au niveau du segment : le dossier exact OU ses descendants.
        where.append("(subfolder = ? OR subfolder LIKE ? ESCAPE '\\')")
        params.append(safe)
        params.append(_escape_like(safe) + "/%")

    # Filtre MULTI-dossiers : sémantique OU, correspondance EXACTE (chaque
    # dossier sélectionné dans la modale), cohérente avec les comptes exacts de
    # ``GET /api/media/folders``. Combiné EN PLUS de ``subfolder`` (ET) quand
    # les deux sont présents. Une liste vide = pas de filtre.
    subfolders = _parse_subfolders(args)
    if subfolders is None:
        return None
    if subfolders:
        placeholders = ",".join("?" for _ in subfolders)
        where.append("subfolder IN (" + placeholders + ")")
        params.extend(subfolders)

    # Filtre TAGS : par défaut sémantique OU (UNION) — un média ressort dès
    # qu'il porte AU MOINS un des tags demandés. Choix justifié dans
    # ``media_list`` (cohérent avec ``subfolders`` : un filtre multi-sélection
    # élargit la vue, ne la rétrécit pas). ``?tags_mode=all`` demande au
    # contraire l'INTERSECTION : le média doit porter TOUS les tags demandés →
    # ``GROUP BY media_id HAVING COUNT(DISTINCT tag) = <n>`` (la colonne ``tag``
    # est ``COLLATE NOCASE``, donc le DISTINCT est lui aussi insensible à la
    # casse; les doublons de casse sont déjà dédupliqués en amont par
    # ``_parse_tags_filter``, d'où le compte exact ``len(tags)``). Sous-requête
    # sur ``media_tags``. Absent / vide = pas de filtre.
    tags_mode = _parse_tags_mode(args)
    if tags_mode is None:
        return None
    tags = _parse_tags_filter(args)
    if tags is None:
        return None
    if tags:
        placeholders = ",".join("?" for _ in tags)
        if tags_mode == "all":
            where.append(
                "id IN (SELECT media_id FROM media_tags WHERE tag IN ("
                + placeholders + ") GROUP BY media_id HAVING COUNT(DISTINCT tag) = ?)"
            )
            params.extend(tags)
            params.append(len(tags))
        else:
            where.append(
                "id IN (SELECT media_id FROM media_tags WHERE tag IN ("
                + placeholders + "))"
            )
            params.extend(tags)

    # Filtre FORMATS (extensions, sémantique OU, correspondance EXACTE) :
    # symétrique de ``subfolders`` et alimenté par ``GET /api/media/formats``.
    # La colonne ``ext`` est stockée NORMALISÉE (minuscules, point initial) par
    # ``_normalize_ext`` à l'upload : la comparaison est donc exacte. Une liste
    # vide = pas de filtre ; une valeur mal formée → 400 (cf.
    # ``_parse_formats_filter``).
    formats = _parse_formats_filter(args)
    if formats is None:
        return None
    if formats:
        placeholders = ",".join("?" for _ in formats)
        where.append("ext IN (" + placeholders + ")")
        params.extend(formats)

    # Recherche TEXTE ``?q=``. Portée DÉFAUT = ``filename`` (comportement et
    # coût historiques). ``prompt`` / ``workflow`` / ``all`` sont OPT-IN et
    # coûteux (balayage complet des colonnes TEXT, cf. ``_parse_q_scope``) :
    # aucun de ces cas n'est atteint sans que l'appelant l'ait demandé.
    q_scope = _parse_q_scope(args)
    if q_scope is None:
        return None
    q = (args.get("q") or "").strip()
    if q:
        pattern = "%" + _escape_like(q) + "%"
        if q_scope == "prompt":
            where.append("prompt_text LIKE ? ESCAPE '\\'")
            params.append(pattern)
        elif q_scope == "workflow":
            where.append("workflow_json LIKE ? ESCAPE '\\'")
            params.append(pattern)
        elif q_scope == "all":
            where.append(
                "(filename LIKE ? ESCAPE '\\' OR prompt_text LIKE ? ESCAPE '\\' "
                "OR workflow_json LIKE ? ESCAPE '\\')"
            )
            params.extend([pattern, pattern, pattern])
        else:  # filename (défaut)
            where.append("filename LIKE ? ESCAPE '\\'")
            params.append(pattern)

    frm = (args.get("from") or "").strip()
    if frm:
        where.append("created_at >= ?")
        params.append(_normalize_dt(frm, end=False))

    to = (args.get("to") or "").strip()
    if to:
        where.append("created_at <= ?")
        params.append(_normalize_dt(to, end=True))

    # Filtre FAVORI (flag unique « à exposer ») : ``favorite=1`` n'expose que
    # les favoris, ``favorite=0`` que les non-favoris ; absent = pas de filtre.
    favorite_clause = _favorite_clause(args)
    if favorite_clause is None:
        return None
    if favorite_clause:
        where.append(favorite_clause)

    # Filtres BOOLÉENS de disponibilité ``has_workflow`` / ``has_prompt``
    # (colonnes déjà en base depuis l'upload, déjà exposées par ``_media_json``).
    # Même contrat que ``favorite`` : absent = pas de filtre ; ``1``/``true``
    # n'expose que les médias qui ONT la donnée, ``0``/``false`` ceux qui ne
    # l'ont pas ; autre valeur → 400.
    #
    # Alignement avec le pack : la visionneuse locale du pack ComfyUI
    # propose un choix Interne/Externe (le PNG peut porter son workflow DANS le
    # fichier). Côté web, ce choix n'a AUCUN sens : il n'y a pas de PNG
    # embarqué à introspecter, la métadonnée vit en base et est TOUJOURS servie
    # par ``/api/media/<id>/metadata``. L'UI web n'a donc qu'UN SEUL interrupteur
    # (« disponibilité du workflow »), pas deux.
    for _name, _column in (("has_workflow", "has_workflow"), ("has_prompt", "has_prompt")):
        flag_clause = _parse_flag_clause(args, _name, _column)
        if flag_clause is None:
            return None
        if flag_clause:
            where.append(flag_clause)

    return " AND ".join(where), params


@app.route('/api/media', methods=['GET'])
def media_list():
    """Liste paginée des médias complets de l'utilisateur courant (galerie).

    Paramètres optionnels (galerie) — tous rétro-compatibles :
      - ``page`` (déf. 1), ``limit`` (déf. ``PAGE_LIMIT_DEFAULT``, borné
        silencieusement à ``[PAGE_LIMIT_MIN, PAGE_LIMIT_MAX]`` ; valeur
        présente mais non entière → 400) ;
      - ``kind`` ∈ image|video|audio ;
      - ``subfolder`` : dossier exact OU préfixe de segment (``a/b``) ;
      - ``subfolders`` : filtre MULTI-dossiers (OU, correspondance exacte).
        Paramètre RÉPÉTÉ (``?subfolders=a&subfolders=b``) et/ou séparé par des
        virgules (``?subfolders=a,b``). Une valeur vide (``?subfolders=``)
        désigne le dossier RACINE. Absent = aucun filtre ; valeur invalide → 400.
        Voir aussi ``GET /api/media/folders`` (liste + comptes pour la modale) ;
      - ``q`` : recherche sur ``filename`` (LIKE, insensible aux jokers) ;
      - ``from`` / ``to`` : plage ``created_at`` (date ou date-heure) ;
      - ``status`` : ``complete`` (déf.) | ``trashed`` (corbeille) | ``all`` ;
      - ``favorite`` : ``1``/``true`` (favoris) | ``0``/``false`` (non favoris).
        Absent = pas de filtre ; valeur invalide → 400 ;
      - ``tags`` : filtre MULTI-tags, SÉMANTIQUE OU (union) — un média ressort
        dès qu'il porte AU MOINS un des tags demandés. Paramètre RÉPÉTÉ
        (``?tags=a&tags=b``) et/ou séparé par des virgules (``?tags=a,b``).
        Absent = aucun filtre ; tag invalide → 400. Voir aussi
        ``GET /api/media/tags`` (liste + comptes pour la modale) ;
      - ``tags_mode`` : ``any`` (DÉF.) | ``all``. ``any`` = OU (comportement
        historique, non-régression absolue) ; ``all`` = ET — le média doit
        porter TOUS les tags demandés. Valeur inconnue → 400 ;
      - ``formats`` : filtre MULTI-extensions (OU, correspondance exacte),
        symétrique de ``subfolders``. Paramètre RÉPÉTÉ et/ou séparé par des
        virgules (``?formats=.png,.jpg``) ; point initial facultatif
        (``png`` ≡ ``.png``). Absent = aucun filtre ; valeur mal formée → 400.
        Une extension valide mais absente de la base donne 0 résultat. Voir
        aussi ``GET /api/media/formats`` (liste + comptes) ;
      - ``has_workflow`` / ``has_prompt`` : ``1``/``true`` (le média a la
        donnée) | ``0``/``false`` (il ne l'a pas). Absent = pas de filtre ;
        autre valeur → 400. Un SEUL interrupteur côté web (le choix
        Interne/Externe du pack n'a pas de sens ici : aucun PNG embarqué à
        introspecter, la métadonnée vit en base) ;
      - ``q_scope`` : ``filename`` (DÉFAUT) | ``prompt`` | ``workflow`` |
        ``all`` — portée de ``q``. Le défaut reproduit exactement le
        comportement et le coût historiques ; ``prompt`` / ``workflow`` /
        ``all`` sont OPT-IN et plus coûteux (``LIKE '%x%'`` sans index
        utilisable ; sur 30 000 lignes, médiane HTTP 0-résultat : 147 ms en
        ``filename``, 154 ms en ``prompt``, 142 ms en ``workflow``, 191 ms en
        ``all``, contre 78 ms sans ``q``). Valeur inconnue → 400 ;
      - ``sort`` : created_at_desc | created_at_asc | name_asc | name_desc |
        size_desc | size_asc (déf. created_at_desc ≡ comportement historique).

    Pourquoi OU (et non ET) pour ``tags`` ? Un filtre multi-sélection à cases
    à cocher ÉLARGIT naturellement la vue quand on coche un élément de plus
    (symétrie avec ``subfolders``) ; un ET ferait au contraire disparaître les
    médias dès qu'un tag coché n'est pas présent sur eux (vue vide dès le 2e
    tag sans co-occurrence), ce qui surprend pour un simple parcours. Le ET
    reste exprimable en enchaînant ``tags`` ET un autre filtre (p.ex. ``q``).

    Sans aucun paramètre, la réponse est IDENTIQUE à l'historique
    (mêmes clés, même ordre ``id DESC``), avec en plus ``thumb`` /
    ``thumb_available``, les champs corbeille ``status``/``trashed`` /
    ``trashed_at`` et les tags (``tags``/``tags_detail``). Les médias corbeillés
    sont EXCLUS par défaut.

    ``total`` = nombre de médias APRÈS TOUS les filtres (pagination exclue).
    ``total_all`` = nombre de médias de l'utilisateur **hors filtres**, mais
    DANS LA PORTÉE DE STATUT courante (décision documentée) : il ignore
    ``kind`` / ``subfolder(s)`` / ``tags`` / ``formats`` / ``has_*`` / ``q`` /
    ``from`` / ``to`` / ``favorite``, mais respecte ``status``
    (``complete`` par défaut exclut la corbeille, ``trashed`` compte la
    corbeille, ``all`` compte tout). Motif : la barre d'état affiche
    « Affichage de X sur Y » où Y est l'univers parcouru — annoncer les médias
    vivants dans la vue CORBEILLE (ou l'inverse) serait faux. Calculé par la
    MÊME fonction de portée que les filtres (``_scope_where``) : aucune
    divergence possible.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    try:
        page = max(int(request.args.get('page', 1)), 1)
    except (TypeError, ValueError):
        return jsonify({'error': 'page invalide'}), 400
    limit = _parse_page_limit(request.args)
    if limit is None:
        return jsonify({'error': 'limit invalide'}), 400

    sort = (request.args.get('sort') or 'created_at_desc').strip()
    order = _SORT_SQL.get(sort)
    if order is None:
        return jsonify({'error': f'sort invalide: {sort}'}), 400

    built = _build_list_filters(user_id, request.args)
    if built is None:
        return jsonify({'error': 'filtre invalide (kind/subfolder/subfolders/status/favorite/tags/formats/has_workflow/has_prompt/tags_mode/q_scope)'}), 400
    where_sql, params = built
    # Portée (utilisateur + statut) DÉJÀ validée par ``_build_list_filters`` :
    # ``total_all`` en découle, il ne peut donc pas compter un autre univers
    # que celui qui est parcouru.
    scope_sql, scope_params = _scope_where(user_id, request.args)

    conn = get_db()
    try:
        total = conn.execute(
            f"SELECT COUNT(*) FROM media_files WHERE {where_sql}", params
        ).fetchone()[0]
        total_all = conn.execute(
            f"SELECT COUNT(*) FROM media_files WHERE {scope_sql}", scope_params
        ).fetchone()[0]
        rows = conn.execute(
            f"SELECT * FROM media_files WHERE {where_sql} "
            f"ORDER BY {order} LIMIT ? OFFSET ?",
            params + [limit, (page - 1) * limit],
        ).fetchall()
    finally:
        conn.close()

    # Tags : UN chargement groupé pour toute la page (pas de N+1).
    tags_map = _tags_by_media([r["id"] for r in rows])
    return jsonify({
        'items': [_media_json(r, tags_map.get(r["id"])) for r in rows],
        'total': total,
        'total_all': total_all,
        'page': page,
        'limit': limit,
    })


@app.route('/api/media/folders', methods=['GET'])
def media_folders():
    """Liste des sous-dossiers de l'utilisateur courant, avec le NOMBRE de médias.

    Alimente la MODALE de sélection des dossiers de la galerie (le datalist
    « sous-dossier » ne voyait que les items déjà chargés).

    Agrégation en BASE (``GROUP BY subfolder``), jamais de parcours Python des
    médias. Mêmes règles d'accès que la liste : ``user_id`` DÉRIVÉ du token
    (aucun paramètre client), corbeillés EXCLUS par défaut.

    Paramètre optionnel :
      - ``status`` : ``complete`` (déf., SANS les corbeillés) | ``trashed``
        (comptes de la corbeille) | ``all`` (tous statuts) — mêmes valeurs que
        la liste, pour rester cohérent avec la vue courante.

    Réponse STABLE et TRIÉE (nom, insensible à la casse) :
      ``{"folders": [{"subfolder": "a/b", "count": 2}, …], "total": 5}``
    où ``subfolder`` est la chaîne brute du dossier (``""`` = racine) et
    ``total`` la somme des comptes (nombre de médias représentés).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    status_clause = _status_clause(request.args)
    if status_clause is None:
        return jsonify({'error': 'filtre invalide (status)'}), 400

    where = ["user_id = ?"]
    params = [user_id]
    if status_clause:
        where.append(status_clause)
    where_sql = " AND ".join(where)

    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT COALESCE(subfolder, '') AS sf, COUNT(*) AS n "
            f"FROM media_files WHERE {where_sql} "
            "GROUP BY sf ORDER BY sf COLLATE NOCASE ASC",
            params,
        ).fetchall()
    finally:
        conn.close()

    folders = [{'subfolder': r['sf'], 'count': r['n']} for r in rows]
    total = sum(f['count'] for f in folders)
    return jsonify({'folders': folders, 'total': total})


@app.route('/api/media/formats', methods=['GET'])
def media_formats():
    """Liste des EXTENSIONS de l'utilisateur courant, avec le NOMBRE de médias.

    Symétrique EXACT de ``GET /api/media/folders`` (mêmes règles d'accès, même
    portée de statut, même forme de réponse) — il alimente la grille de cases
    « format » de la modale de filtres, sans que le client ait à déduire les
    extensions des items déjà chargés (une page de 50 items ne représente pas
    la collection).

    Agrégation en BASE (``GROUP BY ext``), jamais de parcours Python.
    ``user_id`` DÉRIVÉ du token (aucun paramètre client) ; corbeillés EXCLUS par
    défaut.

    Paramètre optionnel :
      - ``status`` : ``complete`` (déf., SANS les corbeillés) | ``trashed``
        (comptes de la corbeille) | ``all`` (tous statuts).

    Réponse STABLE et TRIÉE (extension, insensible à la casse) :
      ``{"formats": [{"ext": ".png", "count": 3}, …], "total": 5}``
    où ``ext`` est la valeur STOCKÉE (normalisée à l'upload : minuscules, point
    initial — ``""`` pour une ligne ancienne sans extension) et ``total`` la
    somme des comptes. C'est exactement le vocabulaire accepté par le filtre
    ``?formats=`` de la liste (qui renormalise une valeur saisie sans point).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    scope = _scope_where(user_id, request.args)
    if scope is None:
        return jsonify({'error': 'filtre invalide (status)'}), 400
    where_sql, params = scope

    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT COALESCE(ext, '') AS ex, COUNT(*) AS n "
            f"FROM media_files WHERE {where_sql} "
            "GROUP BY ex ORDER BY ex COLLATE NOCASE ASC",
            params,
        ).fetchall()
    finally:
        conn.close()

    formats = [{'ext': r['ex'], 'count': r['n']} for r in rows]
    total = sum(f['count'] for f in formats)
    return jsonify({'formats': formats, 'total': total})


@app.route('/api/media/tags', methods=['GET'])
def media_tags_list():
    """Liste des tags de l'utilisateur courant, avec le NOMBRE de médias.

    Alimente la MODALE de filtrage par tags de la galerie (pendant de
    ``GET /api/media/folders`` pour les dossiers). Agrégation en BASE
    (``GROUP BY tag``), jamais de parcours Python des médias. ``user_id``
    DÉRIVÉ du token (aucun paramètre client) ; corbeillés EXCLUS par défaut.

    Paramètre optionnel :
      - ``status`` : ``complete`` (déf., SANS les corbeillés) | ``trashed``
        (comptes de la corbeille) | ``all`` (tous statuts) — mêmes valeurs que
        la liste, pour rester cohérent avec la vue courante.

    Réponse TRIÉE (nom, insensible à la casse) :
      ``{"tags": [{"tag": "ciel", "count": 3}, …], "total": 3}``
    où ``count`` = nombre de MÉDIAS DISTINCTS portant le tag et ``total`` la
    somme des comptes. Le regroupement est INSENSIBLE À LA CASSE (la colonne
    est ``COLLATE NOCASE``) : les variantes de casse d'un même tag fusionnent,
    la représentation retenue étant la plus petite au sens NOCASE.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    status_clause = _status_clause(request.args)
    if status_clause is None:
        return jsonify({'error': 'filtre invalide (status)'}), 400

    where = ["t.user_id = ?"]
    params = [user_id]
    if status_clause:
        # ``_status_clause`` produit une clause sur les colonnes de media_files
        # → on la qualifie avec l'alias ``m`` de la jointure.
        where.append("m." + status_clause)
    where_sql = " AND ".join(where)

    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT MIN(t.tag) AS tag, COUNT(DISTINCT t.media_id) AS n "
            "FROM media_tags t JOIN media_files m ON m.id = t.media_id "
            f"WHERE {where_sql} "
            "GROUP BY t.tag ORDER BY t.tag COLLATE NOCASE ASC",
            params,
        ).fetchall()
    finally:
        conn.close()

    tags = [{'tag': r['tag'], 'count': r['n']} for r in rows]
    total = sum(t['count'] for t in tags)
    return jsonify({'tags': tags, 'total': total})


@app.route('/api/media/<int:media_id>/tags', methods=['POST'])
def media_tags_update(media_id):
    """Ajoute/retire des tags sur UN média (propriétaire ou admin).

    Body ``{"add": [...], "remove": [...]}`` (au moins l'un des deux) :
      - ``add`` : tags à ajouter (source ``manual``) ;
      - ``remove`` : tags à retirer.

    Normalisation + unicité INSENSIBLE À LA CASSE : « Sunset » puis « sunset »
    ne créent PAS de doublon (la casse de la 1re saisie est conservée).
    ``remove`` s'applique AVANT ``add`` (un tag présent dans les deux listes
    est donc finalement AJOUTÉ). 400 si les listes sont invalides ou toutes deux
    vides, 404 si le média n'existe pas, 403 s'il appartient à autrui (hors
    admin). Retourne l'item sérialisé (``_media_json``, tags inclus).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    data = request.get_json(silent=True) or {}
    add = _parse_tag_list(data.get("add"))
    remove = _parse_tag_list(data.get("remove"))
    if add is None or remove is None:
        return jsonify({'error': 'tags invalides (add/remove : listes de chaînes, 1..50 caractères)'}), 400
    if not add and not remove:
        return jsonify({'error': 'add ou remove requis'}), 400

    conn = get_db()
    try:
        _remove_tags(conn, media_id, remove)
        _add_tags(conn, user_id, media_id, add)
        conn.commit()
    finally:
        conn.close()

    updated = _fetch_media(media_id)
    logging.info(f"[media] Tags {media_id} : +{len(add)} / -{len(remove)} (user={user_id})")
    return jsonify(_media_json(updated))


@app.route('/api/media/tags', methods=['POST'])
def media_tags_bulk():
    """Tags GROUPÉS (multi-select UI) : ``{ids, add, remove}`` → récap.

    Traite chaque id autorisé (propriétaire ou admin, média rangé existant) et
    IGNORE les autres SANS échouer l'appel. Retourne
    ``{updated: <n>, skipped: [<ids>]}`` (échec partiel impossible). Au moins
    l'un de ``add``/``remove`` est requis (sinon 400). Indispensable pour
    l'auto-tagging IA à venir (poser un lot de tags sur une sélection).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {MAX_BULK_IDS})"}), 400
    add = _parse_tag_list(data.get("add"))
    remove = _parse_tag_list(data.get("remove"))
    if add is None or remove is None:
        return jsonify({'error': 'tags invalides (add/remove : listes de chaînes, 1..50 caractères)'}), 400
    if not add and not remove:
        return jsonify({'error': 'add ou remove requis'}), 400

    admin = is_admin(user_id)
    updated = []
    skipped = []
    conn = get_db()
    try:
        for mid in ids:
            row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (mid,)
            ).fetchone()
            if (not row or row['status'] not in _MEDIA_STATUSES
                    or not row['final_path']
                    or (row['user_id'] != user_id and not admin)):
                skipped.append(mid)
                continue
            _remove_tags(conn, mid, remove)
            _add_tags(conn, user_id, mid, add)
            updated.append(mid)
        conn.commit()
    finally:
        conn.close()

    logging.info(f"[media] Tags groupés : {len(updated)} ok, {len(skipped)} ignorés")
    return jsonify({'updated': len(updated), 'skipped': skipped})


@app.route('/api/media/<int:media_id>/auto-tag', methods=['POST'])
def media_auto_tag(media_id):
    """Auto-tag IA d'UN média image via un preset « compatible vision ».

    Body ``{"preset_id": <int>}`` (optionnel : sans ``preset_id``, le premier
    preset vision visible est utilisé). L'image est RÉDUITE (~512 px JPEG) puis
    envoyée en data-URL base64 à ``{base_url}/chat/completions`` du preset ; la
    réponse est parsée en liste de tags, normalisés et écrits en ``source='ai'``
    via ``INSERT OR IGNORE`` (JAMAIS d'écrasement d'un tag manuel).

    Un seul média par appel → le front boucle sur la sélection (progression +
    annulation naturelle). Réponses :
      - 200 ``{media, auto_tag:{status:'tagged', added, ai_tags}}`` ;
      - 200 ``{media, auto_tag:{status:'skipped', reason:'not_image'|'no_tags'}}`` ;
      - 400 ``preset_id`` invalide / preset non-vision / aucun preset vision ;
      - 403 média d'autrui (hors admin), 404 média ou preset introuvable ;
      - 502 fournisseur refusé (SSRF) / injoignable / HTTP d'erreur / réponse
        illisible, ou image non préparable. La clé API n'est jamais renvoyée.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    data = request.get_json(silent=True) or {}
    preset_id, perr = _parse_preset_id(data.get('preset_id'))
    if perr:
        return perr

    conn = get_db()
    try:
        preset_row, preset_err = _resolve_vision_preset(conn, user_id, preset_id)
    finally:
        conn.close()
    if preset_err:
        return preset_err

    recap = _auto_tag_media(row, user_id, preset_row)

    if recap['status'] == 'tagged':
        updated = _fetch_media(media_id)
        logging.info(
            "[media] auto-tag %s : +%s tag(s) IA (preset=%s)", media_id, recap['added'], preset_row['id']
        )
        return jsonify({'media': _media_json(updated), 'auto_tag': recap})
    if recap['status'] == 'skipped':
        return jsonify({'media': _media_json(row), 'auto_tag': recap})
    return jsonify({
        'error': recap.get('detail') or 'Auto-tag impossible',
        'reason': recap['reason'],
        'auto_tag': recap,
    }), 502


@app.route('/api/media/auto-tag', methods=['POST'])
def media_auto_tag_bulk():
    """Auto-tag IA GROUPÉ et BORNÉ (≤ ``AUTO_TAG_MAX_BATCH``) → récap par média.

    Body ``{"ids": [...], "preset_id": <int>?}``. Chaque id est auto-taggé
    indépendamment (même logique que la variante unitaire) ; un id inaccessible
    est « ignoré » sans faire échouer l'appel. Retourne
    ``{results:[{id,status,added,ai_tags,reason?}], tagged, skipped, errors}``.
    Au-delà de la borne, 400 ``batch_too_large`` (jamais d'appel LLM long).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {AUTO_TAG_MAX_BATCH})"}), 400
    if len(ids) > AUTO_TAG_MAX_BATCH:
        return jsonify({
            'error': f"auto-tag groupé limité à {AUTO_TAG_MAX_BATCH} médias par requête",
            'reason': 'batch_too_large',
        }), 400
    preset_id, perr = _parse_preset_id(data.get('preset_id'))
    if perr:
        return perr

    conn = get_db()
    try:
        preset_row, preset_err = _resolve_vision_preset(conn, user_id, preset_id)
    finally:
        conn.close()
    if preset_err:
        return preset_err

    results = []
    tagged = skipped = errors = 0
    for mid in ids:
        row = _fetch_media(mid)
        if _media_owner_guard(row, user_id):
            results.append({'id': mid, 'status': 'skipped', 'reason': 'not_accessible'})
            skipped += 1
            continue
        recap = _auto_tag_media(row, user_id, preset_row)
        results.append({'id': mid, **recap})
        if recap['status'] == 'tagged':
            tagged += 1
        elif recap['status'] == 'skipped':
            skipped += 1
        else:
            errors += 1

    logging.info(
        "[media] auto-tag groupé : %s taggés, %s ignorés, %s erreurs", tagged, skipped, errors
    )
    return jsonify({'results': results, 'tagged': tagged, 'skipped': skipped, 'errors': errors})


@app.route('/api/media/<int:media_id>/download', methods=['GET'])
def media_download(media_id):
    """Sert un média depuis le storage (propriétaire ou admin).

    Un média CORBEILLÉ (``status='trashed'``) reste téléchargeable par son
    propriétaire (et par un admin) : la corbeille doit pouvoir prévisualiser /
    re-télécharger avant restauration ou purge. Il est en revanche exclu de la
    liste par défaut (voir ``_build_list_filters``).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    storage = get_storage()
    ext = row['ext'] or ''
    local_tmp = os.path.join(TEMP_DIR, f"dl_{media_id}_{os.path.basename(row['filename'])}{ext}")

    if not storage.download(row['final_path'], local_tmp):
        return jsonify({'error': 'Échec du téléchargement depuis le stockage'}), 500

    def _cleanup_local_tmp():
        with contextlib.suppress(Exception):
            os.remove(local_tmp)

    try:
        response = send_file(
            local_tmp,
            as_attachment=False,
            download_name=f"{row['filename']}{ext}",
            mimetype=_MIME_BY_EXT.get(ext, 'application/octet-stream'),
        )
    except Exception:
        _cleanup_local_tmp()
        raise

    response.call_on_close(_cleanup_local_tmp)
    return response


def _minipaint_capabilities():
    """Bloc ``minipaint`` des capacités : délégué au module du vendor.

    Import PARESSEUX : ``routes/minipaint.py`` ne dépend pas de ce module,
    mais on garde l'ordre d'import d'``app.py`` (media avant minipaint)
    totalement indifférent.
    """
    from routes.minipaint import minipaint_capabilities
    return minipaint_capabilities()


@app.route('/api/media/export/capabilities', methods=['GET'])
def media_export_capabilities():
    """Capacités d'EXPORT exposées pour que l'UI ne mente jamais.

    Route STATIQUE (aucun média, aucun paramètre) : l'UI l'appelle une fois
    pour savoir ce que CE serveur sait vraiment faire, puis active/désactive
    ses options en conséquence — en particulier la case « Inclure prompt et
    workflow », qui ne peut être honorée qu'en PNG.

    Réponse (contrat stable) :

    ```
    {
      "formats": ["png", "jpg", "webp", "tiff"],      # exportables
      "quality_formats": ["jpg", "webp"],               # ?quality= utile
      "quality_default": 90,
      "metadata": {
        "param": "include_metadata",                     # nom du paramètre
        "default": 0,                                    # 0 = comportement historique
        "formats": ["png"],                              # formats qui EMBARQUENT
        "fields": ["parameters", "prompt", "workflow"],  # chunks écrits
        "chunk": "tEXt|iTXt",                            # tEXt, iTXt si non latin-1
        "sidecar": false,                                # AUCUN fichier annexe
        "reason": "…"
      },
      "codecs": {"png": true, "jpg": true, "webp": true, "tiff": true}
    }
    ```

    ``codecs`` reflète le build Pillow INSTALLÉ (détection dynamique) : ``false``
    = un export dans ce format répondra 503 ``export_unavailable``. L'UI peut
    donc griser l'option AVANT le clic, plutôt que d'échouer après.
    """
    guard = _login_required()
    if guard:
        return guard

    return jsonify({
        'formats': list(EXPORT_IMAGE_FORMATS),
        'quality_formats': list(EXPORT_QUALITY_FORMATS),
        'quality_default': EXPORT_QUALITY_DEFAULT,
        'metadata': {
            'param': EXPORT_METADATA_PARAM,
            'default': 0,
            'formats': list(EXPORT_METADATA_FORMATS),
            'fields': list(EXPORT_METADATA_FIELDS),
            'chunk': 'tEXt|iTXt',
            'sidecar': False,
            'reason': (
                "Chunks texte PNG seulement (tEXt/iTXt) : JPEG, WEBP et TIFF "
                "n'ont pas d'emplacement texte libre équivalent. Aucun sidecar "
                "n'est produit : en navigateur il déclencherait un second "
                "téléchargement, donc l'option n'est proposée que là où elle "
                "est réellement embarquée."
            ),
        },
        'codecs': {fmt: _export_codec_available(fmt) for fmt in EXPORT_IMAGE_FORMATS},
        # Édition d'image (``.edt`` v2) : contrat RÉEL du renderer embarqué
        # (brique holaf-image-editor portée en Python) et bornes acceptées.
        'edits': {
            'schema': image_edits.EDIT_SCHEMA_VERSION,
            'renderer': f"holaf-image-editor {image_edits.VERSION}",
            'max_controls': image_edits.CONTROL_LIMITS['maxControls'],
            'max_masks': image_edits.CONTROL_LIMITS['maxMasks'],
            'max_mask_bytes': image_edits.CONTROL_LIMITS['maxMaskBytes'],
            'max_mask_side': image_edits.CONTROL_LIMITS['maxMaskSide'],
        },
        # ÉDITION EXTERNE (miniPaint vendoré) : l'UI ne propose le bouton que
        # sur ces faits — activé dans les réglages, vendor présent, URL de
        # montage, langue, formats acceptés (cf. routes/minipaint.py).
        'minipaint': _minipaint_capabilities(),
    })


@app.route('/api/media/<int:media_id>/export', methods=['GET'])
def media_export(media_id):
    """Exporte une IMAGE dans le format choisi par l'UI (PNG/JPG/WEBP/TIFF).

    Pourquoi une route SÉPARÉE de ``/download`` : ``/download`` est un contrat
    DÉJÀ consommé ailleurs (``urlFor`` de la visionneuse, ``<video src>`` de
    l'aperçu au survol, champ ``url`` de la liste) et sert l'ORIGINAL, octet pour
    octet, avec support Range/ETag. Y greffer une conversion ferait dépendre ces
    usages de paramètres optionnels et rendrait un ``?format=`` inoffensif mais
    piégeux (un ``<video>`` ne peut pas être converti en JPG). Une route dédiée
    suit la convention du dépôt (une route par préoccupation : ``/download``,
    ``/thumbnail``, ``/metadata``) et laisse ``/download`` STRICTEMENT inchangé.

    Paramètres :
      - ``format``  (obligatoire) : ``png`` | ``jpg`` | ``webp`` | ``tiff`` —
        liste fermée
        ``EXPORT_IMAGE_FORMATS`` (source de vérité épinglée par le test de
        parité du front ET par le test inter-hôtes). Absent ou inconnu →
        **400** explicite.
      - ``quality`` (optionnel) : 1-100, défaut 90, appliqué à ``jpg``/``webp``
        (IGNORÉ pour ``png`` et ``tiff``, tous deux sans perte). Non entier ou
        hors bornes → **400**.
      - ``include_metadata`` (optionnel) : ``1``/``true`` écrit le prompt et le
        workflow DANS le fichier ; ``0``/``false``/ABSENT (défaut) = comportement
        historique (aucun chunk texte). **PNG uniquement** : sur
        ``jpg``/``webp``/``tiff`` la demande rend **400**
        (``export_metadata_unsupported``) plutôt que de livrer un fichier muet
        en laissant croire le contraire. Toute autre valeur → **400**. Voir
        ``GET /api/media/export/capabilities``, qui expose ce contrat pour que
        l'UI puisse désactiver l'option HONNÊTEMENT.

    Types de média : **images uniquement**. Une vidéo ou un audio n'est PAS
    converti ici, et la demande rend **400** (format incohérent avec le type,
    même règle que le pack ComfyUI) : ce dépôt n'a AUCUNE enveloppe de
    transcodage (ffmpeg n'y sert qu'à extraire UNE frame JPEG pour la vignette,
    ``_ffmpeg_thumbnail``, avec un timeout de 60 s). Transcoder un fichier
    d'upload (jusqu'à 50 Go) dans un worker Flask SYNCHRONE exposerait le
    serveur à un déni de service, et le MP3 exigerait un encodeur (lame) dont
    la présence n'est pas garantie — cf. le bug WAV/MP3 du pack. L'UI télécharge
    donc les vidéos/audios dans leur format d'origine, sans conversion.

    Compromis coût/qualité : conversion **À LA VOLÉE** depuis la VERSION
    ÉDITÉE quand le média en porte une (``media_editions`` : c'est l'image que
    la galerie montre), sinon depuis le rendu ``.edt``, sinon depuis l'ORIGINAL —
    jamais depuis le cache de vignettes (qui plafonne à 512 px et ré-encode en
    JPEG q=82 : l'utiliser dégraderait l'export). Aucun nouveau cache n'est
    créé ; le fichier converti vit dans ``TEMP_DIR`` pour la durée de la réponse
    et est supprimé à la fermeture (``call_on_close``), comme ``/download``.

    MÉTADONNÉES : un export converti NE CONSERVE PAS l'EXIF/ICC ni un quelconque
    bloc texte (Pillow réécrit l'image, sans copie des métadonnées). Ce n'est
    pas une perte pour la galerie : le prompt et le workflow ne sont PAS dans le
    fichier, ils vivent en base (``media_files.prompt_text`` /
    ``workflow_json``) et restent servis par ``/api/media/<id>/metadata``. Seule
    l'orientation EXIF est APPLIQUÉE (pixels redressés) pour que l'image livrée
    soit droite sans dépendre d'une métadonnée.

    Corbeille : un média corbeillé reste exportable par son propriétaire (même
    règle que ``/download`` et ``/thumbnail``).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    fmt, fmt_error = _export_format_error(request.args.get('format'))
    if fmt_error:
        return _export_error(fmt_error, 'export_format_invalid')

    # Cohérence format ↔ TYPE : aucune conversion vidéo/audio ici (cf. docstring).
    if row['kind'] != 'image':
        return _export_error(
            f"Le format '{fmt}' ne s'applique pas à un média de type "
            f"'{row['kind']}' : l'export avec conversion ne concerne que les images "
            f"(formats acceptés : {', '.join(EXPORT_IMAGE_FORMATS)})",
            'export_format_incompatible',
        )

    quality, quality_error = _export_quality_error(request.args.get('quality'), fmt)
    if quality_error:
        return _export_error(quality_error, 'export_quality_invalid')

    # Métadonnées embarquées (prompt/workflow DANS le fichier livré) : OPT-IN,
    # défaut 0 = comportement historique à l'octet près. PNG uniquement — les
    # autres formats sont REFUSÉS explicitement plutôt que servis sans la
    # métadonnée demandée (cf. ``GET /api/media/export/capabilities``).
    include_metadata, metadata_error = _export_include_metadata(request.args)
    if metadata_error:
        return _export_error(metadata_error, 'export_include_metadata_invalid')
    if include_metadata and fmt not in EXPORT_METADATA_FORMATS:
        return _export_error(
            f"Les métadonnées ne peuvent pas être embarquées dans un export "
            f"'{fmt}' : seuls les formats {', '.join(EXPORT_METADATA_FORMATS)} "
            "acceptent des chunks texte (tEXt/iTXt). Exportez en PNG pour "
            "inclure prompt et workflow.",
            'export_metadata_unsupported',
        )
    png_text = _export_metadata_chunks(row) if include_metadata else None

    # Codec réellement présent dans CE build Pillow ? (dégradation propre :
    # un déploiement sans libwebp rend un 503 explicite, pas un fichier cassé.)
    if not _export_codec_available(fmt):
        logging.warning(
            "[media] export indisponible id=%s format=%s (Pillow=%s)",
            media_id, fmt, _pillow_available(),
        )
        return _export_error(
            f"Conversion '{fmt}' indisponible sur ce serveur "
            "(Pillow ou codec absent dans ce déploiement)",
            'export_unavailable',
            503,
        )

    storage = get_storage()
    token = secrets.token_hex(6)
    src_tmp = os.path.join(TEMP_DIR, f"exp_src_{media_id}_{token}{row['ext'] or ''}")
    out_ext = _EXPORT_EXT[fmt]
    out_tmp = os.path.join(TEMP_DIR, f"exp_out_{media_id}_{token}{out_ext}")

    def _cleanup_export_tmp():
        for path in (src_tmp, out_tmp):
            with contextlib.suppress(Exception):
                os.remove(path)

    # SOURCE DE L'EXPORT, par ordre de priorité :
    #   1. VERSION ÉDITÉE (miniPaint, ``media_editions``) — c'est ce que
    #      l'utilisateur voit dans la galerie ;
    #   2. rendu ``.edt`` (``media_render``) : rendu HORS REQUÊTE, s'il est prêt
    #      l'export part du PNG rendu (déjà EXIF-transposé puis édité = sortie
    #      EXACTE de ``image_edits.render``, 0 LSB) ; sinon 202
    #      ``render_pending`` / 503 ``render_failed`` — jamais un fichier qui
    #      ferait croire au contraire ;
    #   3. original (téléchargé du storage).
    rendered_ready = None
    edition = _edition_row(media_id)
    if edition is not None:
        # Le chemin de la version éditée remplace celui de l'original : c'est
        # lui que ``_cleanup_export_tmp`` supprimera.
        src_tmp = os.path.join(
            TEMP_DIR, f"exp_ed_{media_id}_{token}{edition['ext'] or ''}"
        )
        if not storage.download(edition['storage_path'], src_tmp):
            _cleanup_export_tmp()
            return _export_error(
                "La version éditée est illisible depuis le stockage",
                'source_unavailable',
                500,
            )
        rendered_ready = src_tmp
    elif _media_has_edits(row):
        erow = _edits_row(media_id)
        if erow is not None:
            render_status, rendered_path = media_render.ensure_rendered(row, erow)
            if render_status == "pending":
                return _export_error(
                    "Le rendu de l'édition est en cours : réessayez dans un instant.",
                    'render_pending',
                    202,
                )
            if render_status != "ready" or not rendered_path:
                return _export_error(
                    "Le rendu de l'édition a échoué.",
                    'render_failed',
                    503,
                )
            rendered_ready = rendered_path

    if rendered_ready is not None:
        try:
            converted = _export_image_file(rendered_ready, out_tmp, fmt, quality, png_text=png_text)
        except Exception:
            _cleanup_export_tmp()
            raise
    else:
        if not storage.download(row['final_path'], src_tmp):
            _cleanup_export_tmp()
            return _export_error(
                'Échec du téléchargement depuis le stockage',
                'source_unavailable',
                500,
            )

        try:
            converted = _export_image_file(src_tmp, out_tmp, fmt, quality, png_text=png_text)
        finally:
            # La source n'est plus utile dès la conversion faite (ou tentée).
            with contextlib.suppress(OSError):
                os.remove(src_tmp)

    if not converted:
        _cleanup_export_tmp()
        return _export_error(
            "Conversion de l'image impossible (fichier illisible ou tronqué)",
            'generation_failed',
            500,
        )

    # Nom téléchargé : radical d'origine + extension RÉELLEMENT produite (le
    # nom ne peut pas mentir sur le contenu).
    stem = row['filename'] or f"media-{media_id}"
    download_name = f"{stem}{out_ext}"
    try:
        response = send_file(
            out_tmp,
            as_attachment=True,
            download_name=download_name,
            mimetype=_MIME_BY_EXT.get(out_ext, 'application/octet-stream'),
            conditional=False,
            max_age=0,
        )
    except Exception:
        _cleanup_export_tmp()
        raise

    response.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
    response.call_on_close(_cleanup_export_tmp)
    return response


@app.route('/api/media/<int:media_id>/preview', methods=['GET'])
def media_preview(media_id):
    """Aperçu de l'image ÉDITÉE (pour la lightbox), sans casser /download.

    La lightbox web affichait l'ORIGINAL (``/download``) : une édition
    n'apparaissait jamais en grand. Cette route dédiée sert, dans CET ORDRE DE
    PRIORITÉ :

      1. média portant une VERSION ÉDITÉE (``media_editions``, édition
         miniPaint) → le FICHIER édité, **200** ``Cache-Control: no-store``,
         servi sans passer par le worker ``media_render`` (le fichier EST le
         rendu). Fichier illisible sur le storage → **503**
         ``edition_unavailable`` (jamais l'original : il ferait croire que
         l'édition n'existe pas) ;
      2. média ÉDITÉ par l'ancien ``.edt`` (``media_edits``) → le PNG rendu
         (``media_render``, cache local, sortie exacte de
         ``image_edits.render``) avec ``Cache-Control: no-store`` ; rendu en
         cours → **202** ``{"code": "render_pending", ...}``, échec → **503**
         ``{"code": "render_failed", ...}`` ;
      3. média SANS édition (ou non-image) → l'original, mêmes règles que
         ``/download`` (délégation : contrat inchangé).

    Aucune écriture, aucun paramètre : GET pur utilisable dans un ``<img>``.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    # 1) VERSION ÉDITÉE (miniPaint) : priorité absolue.
    edition = _edition_row(media_id)
    if row['kind'] == 'image' and edition is not None:
        served = _serve_edition(
            row, edition, as_attachment=False,
            download_name=(row['filename'] or f"media-{media_id}")
            + (edition['ext'] or ''),
        )
        if served is not None:
            return served
        resp = jsonify({
            'code': 'edition_unavailable',
            'status': 'error',
            'rev': int(edition['rev'] or 0),
            'error': "La version éditée est illisible depuis le stockage.",
        })
        resp.status_code = 503
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp

    # 2) Édition ``.edt`` (ancien éditeur, toujours servi) puis original.
    erow = _edits_row(media_id)
    if row['kind'] != 'image' or erow is None or not _media_has_edits(row):
        # Pas d'édition : l'aperçu EST l'original (contrat /download inchangé).
        return media_download(media_id)

    render_status, rendered_path = media_render.ensure_rendered(row, erow)
    rev = int(erow['rev'] or 0)
    if render_status == "pending":
        resp = jsonify({
            'code': 'render_pending',
            'status': 'pending',
            'rev': rev,
            'error': '',
        })
        resp.status_code = 202
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp
    if render_status != "ready" or not rendered_path:
        state = media_render.get_state(media_id)
        resp = jsonify({
            'code': 'render_failed',
            'status': 'error',
            'rev': rev,
            'error': state.get('error') or 'render_failed',
        })
        resp.status_code = 503
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp

    response = send_file(
        rendered_path,
        as_attachment=False,
        download_name=f"{row['filename'] or f'media-{media_id}'}.png",
        mimetype='image/png',
        conditional=False,
        max_age=0,
    )
    response.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
    return response


@app.route('/api/media/<int:media_id>/thumbnail', methods=['GET'])
def media_thumbnail(media_id):
    """Sert la vignette d'un média (propriétaire ou admin).

    GET pur (COOKIE de session accepté, aucun header requis) → utilisable
    directement dans un ``<img src>``.

    Cache navigateur : l'URL est IMMUABLE par (média, taille), donc
    ``Cache-Control: private, max-age=31536000, immutable`` + un ``ETag``
    stable. La revalidation (``If-None-Match``) renvoie 304 SANS toucher au
    storage.

    Cache serveur : la vignette est générée UNE fois puis écrite dans un cache
    LOCAL persistant (``AIH_THUMB_CACHE_DIR`` ou ``<BASE_DIR>/.cache/thumbnails``)
    sous ``<user>/<sha1>_<size>.jpg`` ; les appels suivants la servent depuis ce
    fichier local, SANS aucun accès au storage (aucun aller-retour SFTP). Les
    MÉDIAS sources, eux, restent sur le storage.

    ``?size=`` borné à {128, 256, 512} (défaut 256) — toute valeur numérique
    est snappée à la plus proche ; non numérique → 400. Le cache est indexé par
    couple (média, taille), donc « la sélection de la taille des miniatures »
    côté UI ne régénère rien pour les tailles déjà demandées.

    Dégradation : si aucun outil (Pillow/ffmpeg) n'est disponible, ou pour un
    média audio, la route renvoie 404 avec ``code: "thumbnail_unavailable"``
    (l'UI affiche un état d'erreur distinct du placeholder) — jamais de crash.
    Le champ ``reason`` précise la cause (``no_tools`` / ``source_unavailable``
    / ``generation_failed``) pour un diagnostic immédiat. Pillow est une
    dépendance RUNTIME déclarée (``requirements.txt``) : son absence est la
    cause n°1 d'un ``reason: no_tools`` en production.

    Pas de CACHE NÉGATIF : une génération en échec n'écrit RIEN (ni fichier de
    cache storage, ni marqueur, ni colonne) ; ``thumb_available`` est recalculé
    à chaque appel. Les réponses d'ERREUR portent ``Cache-Control: no-store``
    pour qu'aucun cache (navigateur/intermédiaire — un 404 est « heuristiquement
    cacheable ») ne fige l'échec : après correction (ex. Pillow installé) un
    simple appel régénère la vignette.

    Corbeille : la vignette d'un média corbeillé reste servie au propriétaire
    (et à un admin), afin que la corbeille puisse afficher une miniature ; les
    médias corbeillés sont toutefois exclus de la liste par défaut.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        # 403/404 d'accès : jamais mis en cache durablement non plus.
        err_resp, err_status = err
        err_resp.headers['Cache-Control'] = THUMB_ERROR_CACHE_CONTROL
        return err_resp, err_status

    size = _normalize_thumb_size(request.args.get('size'))
    if size is None:
        resp = jsonify({'error': 'size invalide (128/256/512)'})
        resp.status_code = 400
        resp.headers['Cache-Control'] = THUMB_ERROR_CACHE_CONTROL
        return resp

    etag = _thumbnail_etag(row, size)
    etag_header = f'"{etag}"'

    # Revalidation navigateur : 304 sans aucun accès au storage.
    if request.headers.get('If-None-Match', '') in (etag_header, '*'):
        resp = Response(status=304)
        resp.headers['ETag'] = etag_header
        resp.headers['Cache-Control'] = THUMB_CACHE_CONTROL
        return resp

    thumb_path = _thumbnail_cache_path(row, size)
    local_thumb, reason = _ensure_thumbnail_file(row, size, thumb_path)
    if not local_thumb:
        # Diagnostic explicite : l'UI/front peut distinguer « pas d'outil »
        # (dépendance manquante au déploiement) d'une source illisible.
        logging.warning(
            "[media] thumbnail 404 id=%s kind=%s size=%s reason=%s",
            media_id, row['kind'], size, reason,
        )
        # Aucune mise en cache (même heuristique) : la vignette DOIT pouvoir
        # être régénérée au prochain appel dès que la cause est levée.
        resp = jsonify({
            'error': 'Vignette indisponible pour ce média',
            'code': 'thumbnail_unavailable',
            'reason': reason,
            'kind': row['kind'],
        })
        resp.status_code = 404
        resp.headers['Cache-Control'] = THUMB_ERROR_CACHE_CONTROL
        return resp

    response = send_file(
        local_thumb,
        mimetype='image/jpeg',
        conditional=True,
        etag=etag,
        max_age=THUMB_MAX_AGE,
    )
    response.headers['Cache-Control'] = THUMB_CACHE_CONTROL
    return response


@app.route('/api/media/thumbnails/regenerate', methods=['POST'])
def media_thumbnails_regenerate():
    """Invalide (puis régénère paresseusement) des vignettes — propriétaire only.

    Body : ``{"ids": [1,2,…]}`` **ou** ``{"all": true}`` (exclusif).

    Effet par média : les fichiers de cache LOCAL des **trois** tailles et de
    **toutes les révisions** (``_purge_thumb_cache_files`` → 128/256/512) sont
    SUPPRIMÉS, et ``media_files.thumb_rev`` est INCRÉMENTÉ. Aucune image n'est
    produite ici (opération rapide, sans lecture du storage) : le prochain GET
    de la vignette la régénère comme d'habitude (``_ensure_thumbnail_file``).

    ⚠️ Pourquoi une RÉVISION (``thumb_rev``) et pas une simple suppression ?
    L'ETag était ``sha1("thumb:v1:‹id›:‹size›:‹final_path›")`` et l'URL
    ``/api/media/‹id›/thumbnail?size=…`` : les trois composantes sont FIGÉES
    pour un média donné. Après régénération, ni l'ETag ni l'URL ne changeaient,
    donc le navigateur (``Cache-Control: immutable``, un an) resservait
    l'ANCIENNE image sans même revalider. ``thumb_rev`` entre désormais dans
    l'ETag ET dans l'URL de vignette exposée par ``_media_json``
    (``?v=<rev>``) : c'est un changement d'URL, donc une nouvelle entrée de
    cache. **C'est au client de suivre l'URL renvoyée ici** (champ ``thumb`` de
    chaque item) — inutile de recharger la liste entière.

    Limites : ``ids`` est borné par ``MAX_BULK_IDS`` ; ``all`` est REFUSÉ
    (400 ``thumb_regen_too_many``) au-delà de ``THUMB_REGEN_ALL_MAX`` médias —
    un effacement massif de cache ne doit pas partir d'une faute de frappe.
    Un id absent / non rangé / appartenant à autrui est IGNORÉ et listé dans
    ``skipped`` (échec partiel impossible, même convention que les autres
    routes groupées). Aucun chemin n'est renvoyé dans la réponse.

    Réponse : ``{"queued": N, "items": [{"id", "thumb_rev", "thumb"}],
    "skipped": [ids]}``.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({'error': 'body JSON attendu'}), 400

    raw_all = data.get("all")
    if isinstance(raw_all, bool):
        regen_all = raw_all
    elif raw_all is None:
        regen_all = False
    elif str(raw_all).strip().lower() in ("1", "true"):
        regen_all = True
    elif str(raw_all).strip().lower() in ("0", "false"):
        regen_all = False
    else:
        return jsonify({'error': "'all' doit être un booléen"}), 400

    if regen_all and data.get("ids"):
        return jsonify({'error': "'ids' et 'all' sont exclusifs"}), 400

    ids = []
    if not regen_all:
        ids = _parse_bulk_ids(data)
        if not ids:
            return jsonify({
                'error': f"'ids' (liste d'entiers, max {MAX_BULK_IDS}) ou 'all: true' requis",
            }), 400

    conn = get_db()
    skipped = []
    items = []
    try:
        if regen_all:
            candidates = conn.execute(
                "SELECT * FROM media_files WHERE user_id = ? "
                "AND status IN ('complete', 'trashed') AND final_path != ''",
                (user_id,),
            ).fetchall()
            if len(candidates) > THUMB_REGEN_ALL_MAX:
                return jsonify({
                    'error': (
                        f"Régénération 'all' refusée : {len(candidates)} médias "
                        f"(max {THUMB_REGEN_ALL_MAX}) — passez une liste d'ids"
                    ),
                    'code': 'thumb_regen_too_many',
                    'count': len(candidates),
                    'max': THUMB_REGEN_ALL_MAX,
                }), 400
        else:
            candidates = []
            for mid in ids:
                row = conn.execute(
                    "SELECT * FROM media_files WHERE id = ?", (mid,)
                ).fetchone()
                if _media_owner_guard(row, user_id):
                    skipped.append(mid)
                    continue
                candidates.append(row)

        for row in candidates:
            # Toutes les TAILLES et toutes les RÉVISIONS : la révision
            # incrémentée ci-dessous désigne déjà un fichier neuf (le nom du
            # cache la porte), la purge n'est qu'un ramasse-miettes — elle
            # évite qu'un vieux fichier traîne sur le disque local.
            _purge_thumb_cache_files(row)
            conn.execute(
                "UPDATE media_files SET thumb_rev = thumb_rev + 1 WHERE id = ?",
                (row['id'],),
            )
            rev = _thumb_rev(row) + 1
            items.append({
                'id': row['id'],
                'thumb_rev': rev,
                'thumb': f"/api/media/{row['id']}/thumbnail?v={rev}",
            })
        conn.commit()
    finally:
        conn.close()

    logging.info(
        "[media] vignettes régénérées : %s (all=%s, %s ignorés) user=%s",
        len(items), regen_all, len(skipped), user_id,
    )
    return jsonify({'queued': len(items), 'items': items, 'skipped': skipped})


# ── Édition d'image (``.edt`` v2) : GET / PUT / DELETE ────────────────


@app.route('/api/media/<int:media_id>/edits', methods=['GET'])
def media_edits_get(media_id):
    """Lit l'édition attachée à un média (propriétaire ou admin).

    Réponse : ``{"edits": <document .edt v2 ou null>, "rev": <n>,
    "updated_at": "<iso|''>", "has_edits": <bool>}``. Absence d'édition →
    ``edits: null, rev: 0`` (200, jamais 404 : le média existe).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    erow = _edits_row(media_id)
    if not erow:
        return jsonify({
            'edits': None,
            'rev': 0,
            'updated_at': '',
            'has_edits': _media_has_edits(row),
            'render': media_render.get_state(media_id),
        })
    try:
        doc = json.loads(erow['edits_json'])
    except (TypeError, ValueError):
        doc = None
    render_state = media_render.get_state(media_id)
    if media_render.read_cached(row, erow['rev']):
        render_state = {'status': 'ready', 'rev': int(erow['rev'] or 0), 'error': ''}
    return jsonify({
        'edits': doc,
        'rev': int(erow['rev'] or 0),
        'updated_at': erow['updated_at'] or '',
        'has_edits': _media_has_edits(row),
        # État HONNÊTE du rendu hors requête : pending / running / ready / error
        # (ou absent si jamais demandé) — l'UI n'a aucun bouton mort.
        'render': render_state,
    })


@app.route('/api/media/<int:media_id>/edits/masks/<mask_id>', methods=['GET'])
def media_edits_mask_get(media_id, mask_id):
    """Sert le PNG mode ``L`` d'un masque de l'édition courante (propriétaire/admin).

    Permet à l'éditeur web de RE-DESSINER un masque enregistré côté serveur :
    son PNG sidecar (``edit/<base>_mask_<id>.png``) est relu tel quel
    (``image/png``, octet pour octet le fichier écrit au PUT).

    Anti-traversée : ``mask_id`` n'est JAMAIS un chemin. Il doit désigner l'``id``
    d'un contrôle ``mask`` de la ligne ``media_edits`` COURANTE ; la référence
    ``file`` de ce contrôle passe ensuite par ``_edits_mask_remote_path``
    (dossier ``edit/`` du média uniquement). Id inconnu, édition absente ou
    fichier manquant → **404** (anti-énumération, comme les autres routes
    d'édition) ; sans session → 401 ; média d'autrui → 403.

    ``Cache-Control: no-store, max-age=0`` : le sidecar est ÉCRASÉ au même
    chemin à chaque PUT du masque (même ``file``, même ``id``) — toute copie en
    cache serait périmée après un nouveau tracé. Même choix que ``/preview`` et
    les routes ``/edits`` ; le client garde ses pixels décodés localement.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    erow = _edits_row(media_id)
    file_ref = _edit_mask_file_for_id(erow['edits_json'], mask_id) if erow else None
    if not file_ref:
        return _edits_error("Masque introuvable", 'edits_mask_not_found', 404)
    try:
        remote = _edits_mask_remote_path(row, file_ref)
    except ValueError:
        logging.warning(
            "[media] référence de masque invalide id=%s mask=%r", media_id, mask_id
        )
        return _edits_error("Masque introuvable", 'edits_mask_not_found', 404)

    storage = get_storage()
    local_tmp = os.path.join(TEMP_DIR, f"editmask_{media_id}_{secrets.token_hex(6)}.png")
    if not storage.download(remote, local_tmp):
        return _edits_error("Masque introuvable", 'edits_mask_not_found', 404)

    def _cleanup_mask_tmp():
        with contextlib.suppress(Exception):
            os.remove(local_tmp)

    try:
        size = os.path.getsize(local_tmp)
    except OSError:
        size = 0
    if size <= 0 or size > EDIT_MASK_BYTES_MAX:
        # Défensif : le PUT a déjà borné le fichier. Un sidecar vide ou énorme
        # = stockage altéré → jamais servi comme un masque valide.
        _cleanup_mask_tmp()
        logging.warning("[media] masque stocké hors bornes id=%s (%s octets)", media_id, size)
        return _edits_error("Masque stocké illisible", 'edits_mask_invalid', 500)

    try:
        response = send_file(
            local_tmp,
            as_attachment=False,
            download_name=os.path.basename(remote),
            mimetype='image/png',
            conditional=False,
            max_age=0,
        )
    except Exception:
        _cleanup_mask_tmp()
        raise

    response.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
    response.call_on_close(_cleanup_mask_tmp)
    return response


@app.route('/api/media/<int:media_id>/edits', methods=['PUT'])
def media_edits_put(media_id):
    """Écrit (crée ou remplace) l'édition d'un média — propriétaire only.

    Body JSON : ``{"edits": <.edt v1/v2/plat>, "masks": {"<ctrlId>": "<PNG
    base64 ou data URL>"}}`` (``masks`` optionnel).

    Étapes : normalisation ``image_edits.normalize_edits`` (v2), validation
    ``image_edits.validate_edits`` (400 sur code STABLE), écriture des masques
    PNG mode ``L`` sur le STORAGE (sidecar ``edit/<base>_mask_<id>.png``,
    convention du pack), upsert ``media_edits`` (``rev`` +1 à chaque PUT),
    ``media_files.has_edits = 1``, ``thumb_rev`` +1, suppression des masques
    orphelins (anciens − actifs), purge des 3 vignettes du cache LOCAL.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err
    if row['kind'] != 'image':
        return _edits_error(
            f"L'édition ne s'applique qu'aux images (média de type '{row['kind']}')",
            'edits_not_image',
        )

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _edits_error("body JSON attendu", 'edits_invalid')
    raw_edits = data.get('edits')
    if not isinstance(raw_edits, dict):
        return _edits_error("'edits' (objet .edt) requis", 'edits_invalid')

    normalized = image_edits.normalize_edits(raw_edits)
    if not isinstance(normalized, dict):
        return _edits_error("'edits' illisible", 'edits_invalid')
    controls = normalized.get('controls') if isinstance(normalized.get('controls'), list) else []

    masks_in = data.get('masks')
    if masks_in is not None and not isinstance(masks_in, dict):
        return _edits_error("'masks' doit être un objet {id: PNG base64}", 'edits_invalid')
    masks_in = masks_in or {}

    # Garde-fou AVANT tout décaissement storage : bornes de nombre / type.
    mask_controls = [c for c in controls if isinstance(c, dict) and c.get('type') == 'mask']
    if len(mask_controls) > image_edits.CONTROL_LIMITS['maxMasks']:
        return _edits_error(
            f"{len(mask_controls)} masques pour un maximum de "
            f"{image_edits.CONTROL_LIMITS['maxMasks']}",
            'too_many_controls',
        )
    if masks_in and not _pillow_available():
        return _edits_error(
            "Les masques PNG requièrent Pillow (absent de ce déploiement)",
            'edits_unavailable',
            503,
        )

    storage = get_storage()
    pending = []          # [(remote_path, png_bytes)] à uploader après validation
    active_files = []
    total_bytes = 0
    for ctrl in controls:
        if not isinstance(ctrl, dict):
            continue
        if ctrl.get('type') == 'mask':
            ctrl_id = ctrl.get('id')
            if isinstance(ctrl_id, str) and ctrl_id and ctrl_id in masks_in:
                try:
                    png = _decode_edit_mask_png(masks_in[ctrl_id])
                except ValueError as e:
                    return _edits_error(str(e), 'edits_mask_invalid')
                total_bytes += len(png)
                if total_bytes > EDIT_MASKS_TOTAL_MAX:
                    return _edits_error(
                        f"masques trop volumineux : {total_bytes} octets pour un "
                        f"maximum de {EDIT_MASKS_TOTAL_MAX}",
                        'edits_mask_too_large',
                    )
                file_ref = _edits_mask_file_ref(row, ctrl_id)
                remote = _edits_mask_remote_path(row, file_ref)
                pending.append((remote, png))
                ctrl['file'] = file_ref
                active_files.append(file_ref)
            else:
                file_ref = ctrl.get('file')
                if isinstance(file_ref, str) and file_ref:
                    try:
                        _edits_mask_remote_path(row, file_ref)
                    except ValueError as e:
                        return _edits_error(str(e), 'edits_mask_invalid')
                    active_files.append(file_ref)

    validation = image_edits.validate_edits(
        normalized, {"maskIds": sorted(set(active_files))}
    )
    if not validation.get('ok'):
        first = (validation.get('errors') or [{}])[0]
        resp = jsonify({
            'error': first.get('message') or "édition invalide",
            'code': first.get('code') or 'edits_invalid',
            'errors': validation.get('errors') or [],
        })
        resp.status_code = 400
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp

    # Upload des masques (storage uniquement, jamais en base).
    uploaded = []
    for remote, png in pending:
        if not _storage_upload_bytes(storage, png, remote):
            for done in uploaded:
                with contextlib.suppress(Exception):
                    storage.delete(done)
            return _edits_error(
                "Écriture du masque sur le stockage impossible",
                'edits_storage_failed',
                500,
            )
        uploaded.append(remote)

    edits_json = json.dumps(normalized, ensure_ascii=False)
    # Photo de l'ANCIENNE édition AVANT l'upsert : les masques orphelins en
    # sont déduits (anciens − actifs). Relire après l'upsert ne verrait plus
    # que la nouvelle ligne.
    old = _edits_row(media_id)
    old_files = set(_edit_mask_files(old['edits_json'])) if old else set()
    try:
        conn = get_db()
        try:
            conn.execute(
                "INSERT INTO media_edits (media_id, user_id, edits_json, rev, updated_at) "
                "VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP) "
                "ON CONFLICT(media_id) DO UPDATE SET user_id = excluded.user_id, "
                "edits_json = excluded.edits_json, rev = media_edits.rev + 1, "
                "updated_at = CURRENT_TIMESTAMP",
                (media_id, user_id, edits_json),
            )
            conn.execute(
                "UPDATE media_files SET has_edits = 1, thumb_rev = thumb_rev + 1 "
                "WHERE id = ?",
                (media_id,),
            )
            conn.commit()
            erow = conn.execute(
                "SELECT rev FROM media_edits WHERE media_id = ?", (media_id,)
            ).fetchone()
            frow = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (media_id,)
            ).fetchone()
        finally:
            conn.close()
    except Exception:
        for done in uploaded:
            with contextlib.suppress(Exception):
                storage.delete(done)
        logging.exception("[media] écriture d'édition échouée id=%s", media_id)
        return _edits_error(
            "Enregistrement de l'édition impossible", 'edits_storage_failed', 500
        )

    # Masques orphelins : référencés par l'ancienne édition, absents de la
    # nouvelle → supprimés du storage (jamais list_dir).
    _delete_edit_masks(storage, row, [f for f in old_files if f not in set(active_files)])

    rev = int(erow['rev'] or 0)
    _invalidate_media_edits(row)
    # Rendu HORS REQUÊTE : purge du cache de rendu précédent puis enfilage du
    # job pour la nouvelle révision (la requête ne rend JAMAIS l'image).
    media_render.invalidate(media_id, frow)
    media_render.ensure_rendered(frow, {'rev': rev, 'edits_json': edits_json})
    return jsonify({
        'ok': True,
        'rev': rev,
        'edits': normalized,
        'edits_json': edits_json,
        'has_edits': True,
        'thumb_rev': _thumb_rev(frow),
        'thumb': _thumb_url(frow),
        'render': media_render.get_state(media_id),
    })


@app.route('/api/media/<int:media_id>/edits', methods=['DELETE'])
def media_edits_delete(media_id):
    """Supprime l'édition d'un média + ses masques PNG (idempotent).

    ``media_edits`` supprimée, ``media_files.has_edits = 0``, ``thumb_rev`` +1
    et les 3 vignettes du cache LOCAL retirées (seulement s'il y avait une
    édition). L'original du média n'est JAMAIS touché (``/download`` inchangé).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    old = _edits_row(media_id)
    files = _edit_mask_files(old['edits_json']) if old else []
    storage = get_storage()
    deleted = False
    frow = row
    if old:
        conn = get_db()
        try:
            conn.execute("DELETE FROM media_edits WHERE media_id = ?", (media_id,))
            # ``has_edits`` ne tombe à 0 que s'il ne reste AUCUNE version
            # éditée (``media_editions``, outil externe miniPaint) : les deux
            # éditions peuvent coexister et la version éditée a la priorité
            # d'affichage — l'effacer par erreur ferait réapparaître l'original
            # dans la galerie.
            conn.execute(
                "UPDATE media_files SET has_edits = ?, thumb_rev = thumb_rev + 1 "
                "WHERE id = ?",
                (1 if _has_edition(media_id) else 0, media_id),
            )
            conn.commit()
            frow = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (media_id,)
            ).fetchone()
            deleted = True
        finally:
            conn.close()
        _invalidate_media_edits(row)
        media_render.invalidate(media_id, row)
    removed = _delete_edit_masks(storage, row, files)
    has_edits_left = _has_edition(media_id) if deleted else _media_has_edits(row)
    return jsonify({
        'ok': True,
        'deleted': deleted,
        'masks_removed': removed,
        'has_edits': has_edits_left,
        'thumb_rev': _thumb_rev(frow),
        'thumb': _thumb_url(frow),
    })


@app.route('/api/media/<int:media_id>/edition', methods=['PUT', 'POST'])
def media_edition_put(media_id):
    """Enregistre la VERSION ÉDITÉE d'un média (outil externe miniPaint).

    C'est la SEULE écriture de l'édition miniPaint. Elle NE CRÉE PAS de
    nouveau média : elle attache un FICHIER édité au média EXISTANT.

    * l'ORIGINAL n'est JAMAIS écrasé — ``media_files.final_path``, son fichier,
      sa taille et son ``filename`` restent intacts (``/download`` sert
      toujours l'original) ;
    * le fichier édité vit sur le storage à côté du média :
      ``edit/<base>_edited.<ext>`` (même dossier ``edit/`` que les masques) ;
    * la ligne ``media_editions`` est créée/remplacée (``rev`` +1),
      ``media_files.has_edits = 1``, ``thumb_rev`` +1 et les TROIS vignettes
      du cache LOCAL sont retirées → la vignette, ``/preview`` et ``/export``
      suivent immédiatement.

    Body ``multipart/form-data`` :

      - ``data`` (fichier image, OBLIGATOIRE) : le rendu de l'outil (PNG, JPG
        ou WEBP). Un seul envoi : l'édition est UNE image, pas un envoi
        d'archive ; le flux chunké ``init/chunk/complete`` reste dédié aux
        médias arbitraires (vidéos de plusieurs Go, reprise possible).
      - ``ext`` (optionnel) : ``.png`` | ``.jpg`` | ``.jpeg`` | ``.webp`` —
        à défaut, déduite du nom du fichier envoyé puis du type MIME.
      - ``project`` (fichier JSON, OPTIONNEL) : le PROJET À CALQUES miniPaint
        (``miniPaint.export({type:'JSON'})``). Conservé tel quel sur le
        storage dans ``edit/<base>_project.json`` → rouvrir l'éditeur repart
        des CALQUES, pas du rendu aplati. ABSENT sur une ré-édition → l'ancien
        projet est EFFACÉ (sinon il ne correspondrait plus au rendu).

    Validations (message FR + code stable, jamais un fichier douteux accepté) :

      - 400 ``edition_missing_file`` : aucun fichier ``data`` ;
      - 400 ``edition_ext_invalid`` : extension hors ``_EXT_BY_KIND['image']`` ;
      - 400 ``edition_invalid_image`` : Pillow n'arrive pas à lire l'image ;
      - 400 ``edition_project_invalid`` : la part ``project`` n'est pas un JSON
        de projet miniPaint (objet avec un tableau ``layers``) ;
      - 413 ``edition_too_large`` : au-delà de ``_get_max_media_size()`` ;
      - 413 ``edition_project_too_large`` : projet au-delà de
        ``_get_edition_project_max()`` (64 Mio par défaut) ;
      - 400 ``edition_not_image`` : le média n'est pas une image ;
      - 401/403/404 : les gardes habituelles (``_media_owner_guard``).

    Réponse : ``_media_json`` de la ligne média à jour (``has_edits``,
    ``has_edition``, ``has_project``, ``thumb_rev``, ``thumb``).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err
    if row['kind'] != 'image':
        return _edits_error(
            f"L'édition ne s'applique qu'aux images (média de type '{row['kind']}')",
            'edition_not_image',
        )

    if 'data' not in request.files:
        return _edits_error("Fichier image requis (champ 'data')", 'edition_missing_file')
    upload = request.files['data']

    # Extension : champ explicite → nom du fichier envoyé → type MIME.
    ext = _normalize_ext(request.form.get('ext') or '')
    if not ext:
        ext = _normalize_ext(os.path.splitext(upload.filename or '')[1])
    if not ext:
        mime = (upload.mimetype or '').lower()
        for cand, m in _MIME_BY_EXT.items():
            if m == mime and cand in _EXT_BY_KIND['image']:
                ext = cand
                break
    if not _validate_ext('image', ext):
        return _edits_error(
            f"extension '{ext or '?'}' invalide pour la version éditée "
            f"(attendu : {', '.join(sorted(_EXT_BY_KIND['image']))})",
            'edition_ext_invalid',
        )

    # ── PROJET À CALQUES (part « project », optionnelle) ───────────────────
    # Validé AVANT toute écriture sur le storage : un projet illisible est
    # refusé sans avoir touché à la version éditée existante.
    project_upload = request.files.get('project')
    project_tmp = ''
    project_written = 0
    if project_upload is not None:
        project_max = _get_edition_project_max()
        project_tmp = os.path.join(
            TEMP_DIR, f"edp_{media_id}_{secrets.token_hex(6)}{EDITION_PROJECT_EXT}"
        )
        try:
            with open(project_tmp, 'wb') as fh:
                while True:
                    buf = project_upload.stream.read(262144)
                    if not buf:
                        break
                    project_written += len(buf)
                    if project_written > project_max:
                        raise ValueError('too_large')
                    fh.write(buf)
        except ValueError:
            with contextlib.suppress(OSError):
                os.remove(project_tmp)
            return _edits_error(
                f"Projet à calques trop volumineux (max "
                f"{max(project_max // (1024 ** 2), 1)} Mo)",
                'edition_project_too_large',
                413,
            )
        except Exception:
            with contextlib.suppress(OSError):
                os.remove(project_tmp)
            logging.exception(
                "[media] lecture du projet à calques échouée id=%s", media_id
            )
            return _edits_error(
                "Lecture du projet à calques impossible", 'edition_storage_failed', 500
            )
        # Validation STRUCTURELLE : miniPaint 5.0.1 refuse d'ouvrir un JSON
        # sans ``info`` ni tableau ``layers`` (« Wrong source: it is not an
        # image, and not a JSON file of miniPaint »). On refuse donc ici un
        # sidecar qui ne pourrait jamais être rouvert.
        try:
            with open(project_tmp, encoding='utf-8') as fh:
                project_doc = json.load(fh)
        except (ValueError, UnicodeDecodeError):
            project_doc = None
        if not isinstance(project_doc, dict) or not isinstance(
            project_doc.get('layers'), list
        ):
            with contextlib.suppress(OSError):
                os.remove(project_tmp)
            return _edits_error(
                "Le fichier « project » n'est pas un projet à calques miniPaint "
                "lisible (JSON avec un tableau « layers »)",
                'edition_project_invalid',
            )

    max_size = _get_max_media_size()
    tmp = os.path.join(TEMP_DIR, f"edw_{media_id}_{secrets.token_hex(6)}{ext}")
    written = 0

    def _drop_tmp():
        """Efface TOUS les temporaires locaux de la requête (image ET projet)."""
        with contextlib.suppress(OSError):
            os.remove(tmp)
        if project_tmp:
            with contextlib.suppress(OSError):
                os.remove(project_tmp)
    try:
        with open(tmp, 'wb') as fh:
            while True:
                buf = upload.stream.read(262144)
                if not buf:
                    break
                written += len(buf)
                if written > max_size:
                    raise ValueError('too_large')
                fh.write(buf)
    except ValueError:
        _drop_tmp()
        return _edits_error(
            f"Image trop volumineuse (max {max_size // (1024 ** 3)} GB)",
            'edition_too_large',
            413,
        )
    except Exception:
        _drop_tmp()
        logging.exception("[media] lecture de la version éditée échouée id=%s", media_id)
        return _edits_error(
            "Lecture du fichier envoyé impossible", 'edition_storage_failed', 500
        )

    if written == 0:
        _drop_tmp()
        return _edits_error("Image vide : rien à enregistrer", 'edition_missing_file')

    # Garde-fou d'intégrité : avec Pillow, un fichier qui n'est pas une image
    # lisible est refusé AVANT d'écrire sur le storage.
    if _pillow_available():
        try:
            from PIL import Image
            with Image.open(tmp) as im:
                im.load()
                if im.width <= 0 or im.height <= 0:
                    raise ValueError("dimensions invalides")
        except Exception:
            _drop_tmp()
            return _edits_error(
                "Le fichier envoyé n'est pas une image lisible", 'edition_invalid_image'
            )

    try:
        remote_path = _edition_remote_path(row, ext)
    except ValueError:
        _drop_tmp()
        return _edits_error(
            'Chemin de stockage invalide pour la version éditée', 'edition_storage_failed', 500
        )

    storage = get_storage()
    old = _edition_row(media_id)
    if not storage.upload(tmp, remote_path):
        _drop_tmp()
        return _edits_error(
            "Écriture de la version éditée sur le stockage impossible",
            'edition_storage_failed',
            500,
        )

    # PROJET À CALQUES : écrit APRÈS le rendu (le rendu est l'artefact
    # principal ; un projet seul ne s'affiche nulle part). Chemin FIXE par média
    # (``edit/<base>_project.json``) : réécrire le projet d'une ré-édition ne
    # laisse aucun orphelin.
    project_remote = ''
    if project_tmp:
        try:
            project_remote = _edition_project_remote_path(row)
        except ValueError:
            _drop_tmp()
            return _edits_error(
                'Chemin de stockage invalide pour le projet à calques',
                'edition_storage_failed', 500,
            )
        if not storage.upload(project_tmp, project_remote):
            project_remote = ''
            _drop_tmp()
            return _edits_error(
                "Écriture du projet à calques sur le stockage impossible",
                'edition_storage_failed', 500,
            )
    _drop_tmp()

    try:
        conn = get_db()
        try:
            # ABSENT à cette ré-édition → ``project_path`` revient à ``''`` :
            # l'ancien projet est oublié (et son fichier effacé plus bas), sans
            # quoi il ne correspondrait plus au rendu enregistré.
            conn.execute(
                "INSERT INTO media_editions (media_id, user_id, storage_path, ext, rev, "
                "updated_at, project_path, project_bytes) "
                "VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP, ?, ?) "
                "ON CONFLICT(media_id) DO UPDATE SET user_id = excluded.user_id, "
                "storage_path = excluded.storage_path, ext = excluded.ext, "
                "rev = media_editions.rev + 1, updated_at = CURRENT_TIMESTAMP, "
                "project_path = excluded.project_path, "
                "project_bytes = excluded.project_bytes",
                (media_id, user_id, remote_path, ext, project_remote, project_written),
            )
            conn.execute(
                "UPDATE media_files SET has_edits = 1, thumb_rev = thumb_rev + 1 "
                "WHERE id = ?",
                (media_id,),
            )
            conn.commit()
            frow = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (media_id,)
            ).fetchone()
        finally:
            conn.close()
    except Exception:
        logging.exception("[media] écriture de la version éditée échouée id=%s", media_id)
        return _edits_error(
            "Enregistrement de la version éditée impossible", 'edition_storage_failed', 500
        )

    # Ancienne version d'une AUTRE extension (ex. ``_edited.png`` puis
    # ``_edited.jpg``) : son fichier serait orphelin sur le storage.
    if (old is not None and (old['storage_path'] or '') != remote_path):
        _delete_edition_file(storage, old)

    # PROJET périmé : soit la ré-édition n'en porte PLUS (part absente → le
    # projet ne correspondrait plus au rendu), soit il a changé de chemin (nom
    # du média modifié). Dans les deux cas le fichier du storage est effacé.
    old_project = _edition_project_path(old)
    if old_project and old_project != project_remote:
        _delete_storage_path(storage, old_project, what="projet à calques")

    _invalidate_media_edits(row)
    logging.info(
        "[media] version éditée enregistrée id=%s → %s (%s octets, projet=%s) user=%s",
        media_id, remote_path, written,
        f"{project_written} octets" if project_remote else 'aucun', user_id,
    )
    return jsonify(_media_json(frow))


@app.route('/api/media/<int:media_id>/edition', methods=['DELETE'])
def media_edition_delete(media_id):
    """« Réinitialiser les modifications » : retour à l'ORIGINAL.

    Supprime le FICHIER de la version éditée du storage, son PROJET À CALQUES
    (``edit/<base>_project.json`` s'il existe) ET sa ligne ``media_editions``,
    remet ``media_files.has_edits`` (``1`` seulement s'il reste une édition
    ``.edt``, sinon ``0``), incrémente ``thumb_rev`` et retire les vignettes du
    cache LOCAL. L'original du média n'a JAMAIS été touché : après ce DELETE,
    vignette, ``/preview``, ``/export`` et ``/download`` servent de nouveau
    l'original, à l'octet près.

    404 ``edition_absent`` s'il n'y a aucune version éditée (idempotence non
    simulée : l'UI ne propose l'action que si ``has_edits``). Réponse :
    ``_media_json`` à jour.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    edition = _edition_row(media_id)
    if edition is None:
        resp = jsonify({
            'error': "Aucune version éditée à supprimer",
            'code': 'edition_absent',
        })
        resp.status_code = 404
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp

    storage = get_storage()
    removed = _delete_edition_file(storage, edition)
    # PROJET À CALQUES : il appartient à la version éditée — le supprimer ici
    # évite un orphelin sur le storage (et un GET /project qui servirait un
    # projet dont le rendu n'existe plus).
    project_path = _edition_project_path(edition)
    removed_project = _delete_storage_path(
        storage, project_path, what="projet à calques"
    )

    conn = get_db()
    try:
        conn.execute("DELETE FROM media_editions WHERE media_id = ?", (media_id,))
        # ``has_edits`` reflète l'ENSEMBLE des éditions attachées : il ne tombe
        # à 0 que s'il ne reste AUCUNE ligne ``media_edits`` (.edt).
        remaining = conn.execute(
            "SELECT 1 FROM media_edits WHERE media_id = ?", (media_id,)
        ).fetchone()
        conn.execute(
            "UPDATE media_files SET has_edits = ?, thumb_rev = thumb_rev + 1 "
            "WHERE id = ?",
            (1 if remaining else 0, media_id),
        )
        conn.commit()
        frow = conn.execute(
            "SELECT * FROM media_files WHERE id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()

    # La clé du cache LOCAL porte désormais la révision : cette purge est un
    # ramasse-miettes des vignettes des révisions antérieures.
    _invalidate_media_edits(row)
    logging.info(
        "[media] version éditée supprimée id=%s (fichier=%s, projet=%s) user=%s",
        media_id, 'oui' if removed else 'déjà absent',
        'oui' if removed_project else 'déjà absent', user_id,
    )
    return jsonify(_media_json(frow))


@app.route('/api/media/<int:media_id>/project', methods=['GET'])
def media_edition_project(media_id):
    """Sert le PROJET À CALQUES miniPaint du média (JSON, ``no-store``).

    C'est le sidecar ``edit/<base>_project.json`` enregistré avec la version
    éditée (part ``project`` du ``PUT /edition``). Il sert de SOURCE à la
    réouverture de l'éditeur : ``miniPaint.open(<blob .json>, {name})`` rend
    les CALQUES, là où ``/preview`` ne rend que l'image aplatie. L'original du
    média n'est jamais concerné.

    Réponses :

      * 200 → le JSON, ``Content-Type: application/json``,
        ``Cache-Control: no-store`` (donnée utilisateur, comme ``/preview``) ;
      * 404 ``project_absent`` → aucune version éditée, ou une version éditée
        sans projet (édition antérieure à cette fonctionnalité, ou enregistrée
        sans la part ``project``) ;
      * 503 ``project_unavailable`` → le fichier est référencé en base mais
        illisible depuis le stockage (jamais un 200 vide) ;
      * 401/403/404 → les gardes habituelles (``_media_owner_guard``).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    edition = _edition_row(media_id)
    project_path = _edition_project_path(edition)
    if edition is None or not project_path:
        resp = jsonify({
            'error': "Aucun projet à calques n'est enregistré pour ce média.",
            'code': 'project_absent',
        })
        resp.status_code = 404
        resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
        return resp

    served = _serve_storage_blob(
        row, project_path,
        ext=EDITION_PROJECT_EXT,
        as_attachment=False,
        download_name=(row['filename'] or f"media-{media_id}")
        + EDITION_PROJECT_EXT,
        mimetype='application/json',
    )
    if served is not None:
        return served
    resp = jsonify({
        'error': "Le projet à calques est illisible depuis le stockage.",
        'code': 'project_unavailable',
    })
    resp.status_code = 503
    resp.headers['Cache-Control'] = EXPORT_CACHE_CONTROL
    return resp


@app.route('/api/media/<int:media_id>/metadata', methods=['GET'])
def media_metadata(media_id):
    """Métadonnées détaillées d'un média (propriétaire ou admin).

    Retourne ``id, filename, subfolder, kind, ext, size, created_at, width,
    height, ratio, duration, duration_ms, codec, prompt, workflow, has_prompt,
    has_workflow``. ``width/height/ratio`` viennent de Pillow (images),
    ``duration/duration_ms/codec`` (+ width/height) de ffprobe (vidéo/audio) si
    présent, sinon ``null`` (dégradation propre).

    Backfill paresseux : pour un média ancien, on relit le fichier UNE fois, on
    persiste le résultat, puis on ne recalcule plus (compat arrière : l'image
    uploadée par l'utilisateur avant cette migration est servie). Sont couvertes
    les lignes ``meta_checked=0`` (colonnes jamais renseignées) ET les lignes
    « tentative faite sans outil » (``meta_checked=1`` + technique entièrement
    NULL : médias uploadés pendant l'absence de Pillow en prod) — ces dernières
    sont réparées dès qu'un outil adapté est disponible (cf.
    ``_needs_technical_backfill``).

    Corbeille : les métadonnées d'un média corbeillé restent accessibles au
    propriétaire (et à un admin) — le fichier existe toujours (soft delete) ;
    l'exclusion de la liste par défaut est le seul effet de la corbeille.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    # Backfill paresseux : lignes jamais renseignées (migration) OU lignes
    # « tentative sans outil » des médias uploadés avant l'installation de
    # Pillow/ffprobe (réparation dès que l'outil est disponible).
    if _needs_technical_backfill(row) and _backfill_technical_metadata(row):
        conn = get_db()
        try:
            row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (media_id,)
            ).fetchone()
        finally:
            conn.close()

    return jsonify(_metadata_json(row))


# ── Corbeille (soft delete) : routes ─────────────────────────────────

@app.route('/api/media/<int:media_id>', methods=['DELETE'])
def media_delete(media_id):
    """Corbeille d'un média — soft delete (propriétaire ou admin).

    Marque le média ``status='trashed'`` + ``trashed_at`` ISO-8601. Le fichier
    n'est PAS supprimé du storage (restaurable via ``/restore``). 404 si le
    média n'existe pas (ou n'est pas rangé), 403 s'il appartient à autrui.
    Idempotent : un 2e appel conserve l'horodatage d'origine.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    updated = _set_trashed(media_id, True)
    logging.info(f"[media] Corbeille {media_id} (user={user_id})")
    return jsonify(_media_json(updated))


@app.route('/api/media/delete', methods=['POST'])
def media_delete_bulk():
    """Corbeille GROUPÉE (multi-select UI) : ``{ids: [...]}`` → soft delete.

    Traite chaque id autorisé (propriétaire ou admin, média rangé existant) et
    IGNORE les autres SANS échouer l'appel. Retourne un récap
    ``{trashed: <n>, skipped: [<ids>]}`` (les ``skipped`` regroupent les ids
    inexistants ou non autorisés).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {MAX_BULK_IDS})"}), 400

    admin = is_admin(user_id)
    trashed = []
    skipped = []
    conn = get_db()
    try:
        now = _now_iso()
        for mid in ids:
            row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (mid,)
            ).fetchone()
            if (not row or row['status'] not in _MEDIA_STATUSES
                    or not row['final_path']
                    or (row['user_id'] != user_id and not admin)):
                skipped.append(mid)
                continue
            conn.execute(
                "UPDATE media_files SET status = 'trashed', "
                "trashed_at = COALESCE(trashed_at, ?) WHERE id = ?",
                (now, mid),
            )
            trashed.append(mid)
        conn.commit()
    finally:
        conn.close()

    logging.info(f"[media] Corbeille groupée : {len(trashed)} ok, {len(skipped)} ignorés")
    return jsonify({'trashed': len(trashed), 'skipped': skipped})


@app.route('/api/media/<int:media_id>/restore', methods=['POST'])
def media_restore(media_id):
    """Restaure un média corbeillé (propriétaire ou admin).

    ``status='complete'`` + ``trashed_at=NULL``. 404 si inexistant, 403 si
    média d'autrui (hors admin). Idempotent : un média déjà vivant est renvoyé
    tel quel.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    updated = _set_trashed(media_id, False)
    logging.info(f"[media] Restauration {media_id} (user={user_id})")
    return jsonify(_media_json(updated))


@app.route('/api/media/restore', methods=['POST'])
def media_restore_bulk():
    """Restauration GROUPÉE : ``{ids: [...]}`` → récap ``{restored, skipped}``.

    Même contrat que la corbeille groupée : ids non autorisés/inexistants
    ignorés et listés, sans faire échouer l'appel.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {MAX_BULK_IDS})"}), 400

    admin = is_admin(user_id)
    restored = []
    skipped = []
    conn = get_db()
    try:
        for mid in ids:
            row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (mid,)
            ).fetchone()
            if (not row or row['status'] not in _MEDIA_STATUSES
                    or not row['final_path']
                    or (row['user_id'] != user_id and not admin)):
                skipped.append(mid)
                continue
            conn.execute(
                "UPDATE media_files SET status = 'complete', trashed_at = NULL "
                "WHERE id = ?",
                (mid,),
            )
            restored.append(mid)
        conn.commit()
    finally:
        conn.close()

    logging.info(f"[media] Restauration groupée : {len(restored)} ok, {len(skipped)} ignorés")
    return jsonify({'restored': len(restored), 'skipped': skipped})


@app.route('/api/media/<int:media_id>/favorite', methods=['POST'])
def media_favorite(media_id):
    """Bascule le FAVORI d'un média (propriétaire ou admin).

    Body ``{"favorite": true|false}``. Le flag est un booléen simple (0/1 en
    base) ; il est exposé par ``_media_json`` (liste) et ``_metadata_json``.
    404 si le média n'existe pas (ou n'est pas rangé), 403 s'il appartient à
    autrui (hors admin), 400 si ``favorite`` n'est pas un booléen.
    Idempotent : rejouer la même valeur ne change rien.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    data = request.get_json(silent=True) or {}
    favorite = _parse_favorite(data.get('favorite'))
    if favorite is None:
        return jsonify({'error': 'favorite doit être un booléen'}), 400

    updated = _set_favorite(media_id, favorite)
    logging.info(f"[media] Favori {media_id} = {favorite} (user={user_id})")
    return jsonify(_media_json(updated))


@app.route('/api/media/favorite', methods=['POST'])
def media_favorite_bulk():
    """Favori GROUPÉ (multi-select UI) : ``{ids: [...], favorite: bool}``.

    Traite chaque id autorisé (propriétaire ou admin, média rangé existant) et
    IGNORE les autres SANS échouer l'appel. Retourne un récap
    ``{updated: <n>, skipped: [<ids>]}`` (échec partiel impossible).
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {MAX_BULK_IDS})"}), 400
    favorite = _parse_favorite(data.get('favorite'))
    if favorite is None:
        return jsonify({'error': 'favorite doit être un booléen'}), 400

    admin = is_admin(user_id)
    updated = []
    skipped = []
    conn = get_db()
    try:
        value = 1 if favorite else 0
        for mid in ids:
            row = conn.execute(
                "SELECT * FROM media_files WHERE id = ?", (mid,)
            ).fetchone()
            if (not row or row['status'] not in _MEDIA_STATUSES
                    or not row['final_path']
                    or (row['user_id'] != user_id and not admin)):
                skipped.append(mid)
                continue
            conn.execute(
                "UPDATE media_files SET favorite = ? WHERE id = ?",
                (value, mid),
            )
            updated.append(mid)
        conn.commit()
    finally:
        conn.close()

    logging.info(f"[media] Favori groupé ({favorite}) : {len(updated)} ok, {len(skipped)} ignorés")
    return jsonify({'updated': len(updated), 'skipped': skipped})


@app.route('/api/media/<int:media_id>/purge', methods=['DELETE'])
def media_purge(media_id):
    """Suppression DÉFINITIVE d'un média (propriétaire ou admin).

    Supprime le fichier via ``get_storage()`` (Local ET SFTP), ses vignettes en
    cache (clé canonique de ``/thumbnail``, toutes tailles) puis la ligne en
    base : aucune donnée orpheline. 404 si inexistant, 403 si média d'autrui.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    row = _fetch_media(media_id)
    err = _media_owner_guard(row, user_id)
    if err:
        return err

    removed_file = _purge_media_row(row)
    logging.info(f"[media] Purge {media_id} (user={user_id}, file_removed={removed_file})")
    return jsonify({'purged': True, 'id': media_id})


@app.route('/api/media/purge', methods=['POST'])
def media_purge_bulk():
    """Purge GROUPÉE (vider la corbeille) : ``{ids: [...]}`` → récap.

    Retourne ``{purged: <n>, skipped: [<ids>]}`` ; ids non autorisés /
    inexistants ignorés sans faire échouer l'appel.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json(silent=True) or {}
    ids = _parse_bulk_ids(data)
    if ids is None:
        return jsonify({'error': f"ids doit être une liste d'entiers (max {MAX_BULK_IDS})"}), 400

    admin = is_admin(user_id)
    purged = []
    skipped = []
    for mid in ids:
        row = _fetch_media(mid)
        if (not row or row['status'] not in _MEDIA_STATUSES
                or not row['final_path']
                or (row['user_id'] != user_id and not admin)):
            skipped.append(mid)
            continue
        _purge_media_row(row)
        purged.append(mid)

    logging.info(f"[media] Purge groupée : {len(purged)} ok, {len(skipped)} ignorés")
    return jsonify({'purged': len(purged), 'skipped': skipped})
