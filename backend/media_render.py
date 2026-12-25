"""Rendu HORS REQUÊTE des images éditées (``.edt`` v2) du web AI-Helper.

POURQUOI CE MODULE (PHASE P2b)
    Le rendu normatif ``image_edits.render`` (portage Python de la brique
    ``holaf-image-editor``, parité 0 LSB) est un noyau PUR en Python : mesuré à
    ~38 s pour un pipeline typique 4 passes sur une image 12 Mpx (et jusqu'à
    ~20 s pour un seul flou). Exécuté DANS une requête HTTP (GET vignette /
    export / aperçu), il bloquerait le worker WSGI plusieurs dizaines de
    secondes par image. Le rendu est donc SORTI DE LA REQUÊTE :

      * ``PUT /api/media/<id>/edits`` enfile un job et répond immédiatement ;
      * un worker daemon (thread unique, FIFO) rend l'image (EXIF-transpose PUIS
        ``image_edits.render``, masques téléchargés du storage) et publie le
        résultat dans un cache LOCAL (``.cache/edited`` ou
        ``AIH_EDITED_CACHE_DIR``) : ``<clé>.png`` (PNG sans perte) + sidecar
        ``<clé>.json`` (rev, w, h, mtime) ;
      * la vignette, l'export et la route d'aperçu lisent le cache si la
        révision correspond, sinon répondent un ÉTAT HONNÊTE (202
        ``render_pending`` / 503 ``render_failed``) et re-enfilent au besoin.

ÉTAT : dictionnaire en mémoire protégé par un verrou (``status`` = pending /
running / ready / error + ``rev`` + ``error``). Exposé par
``GET /api/media/<id>/edits`` (champ ``render``) et par les réponses 202.

CONCURRENCE : le cache est versionné par ``rev`` (sidecar JSON). Un job d'une
ancienne révision ne peut JAMAIS être servi après un PUT plus récent (la
révision du sidecar ne correspond pas) ; l'écriture est atomique
(``os.replace``). Aucune dépendance nouvelle (stdlib + Pillow déjà requis).
"""

import contextlib
import hashlib
import json
import logging
import os
import queue
import re
import secrets
import tempfile
import threading
import time

from extensions import BASE_DIR
from storage import get_storage

import image_edits

#: Dossier temporaire des téléchargements du worker (jamais dans le dépôt).
_TMP_DIR = os.path.join(tempfile.gettempdir(), "aih_edited_render")
os.makedirs(_TMP_DIR, exist_ok=True)

_MAX_MASK_BYTES = image_edits.CONTROL_LIMITS["maxMaskBytes"]


def edited_cache_dir():
    """Dossier LOCAL du cache de rendu édité (surcharge ``AIH_EDITED_CACHE_DIR``)."""
    override = os.environ.get("AIH_EDITED_CACHE_DIR")
    if override:
        return override
    return os.path.join(str(BASE_DIR), ".cache", "edited")


def _safe_user(user_id):
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(user_id or "")) or "unknown"


def _cache_key(media_id, final_path):
    return hashlib.sha1(f"{media_id}:{final_path or ''}".encode()).hexdigest()[:24]


def edited_cache_path(media_id, user_id, final_path):
    """Chemin ABSOLU LOCAL du PNG rendu d'un média (une entrée par média)."""
    key = _cache_key(media_id, final_path)
    return os.path.join(edited_cache_dir(), _safe_user(user_id), f"{key}.png")


def edited_meta_path(media_id, user_id, final_path):
    base, _ext = os.path.splitext(edited_cache_path(media_id, user_id, final_path))
    return base + ".json"


# ── État en mémoire (honnête, exposé à l'UI) ─────────────────────────────

_LOCK = threading.Lock()
_STATES = {}   # media_id -> {"rev": int, "status": str, "error": str}


def _set_state(media_id, rev, status, error=""):
    with _LOCK:
        _STATES[media_id] = {"rev": int(rev), "status": status, "error": error or ""}


def get_state(media_id):
    """Copie de l'état de rendu d'un média (``{"status": "absent"}`` si jamais demandé)."""
    with _LOCK:
        state = _STATES.get(media_id)
        return dict(state) if state else {"status": "absent", "rev": 0, "error": ""}


def clear_state(media_id):
    with _LOCK:
        _STATES.pop(media_id, None)


# ── Cache : lecture / invalidation ───────────────────────────────────────

def read_cached(row, rev):
    """``(chemin, w, h)`` si le rendu en cache correspond à ``rev``, sinon ``None``."""
    rev = int(rev or 0)
    if rev <= 0:
        return None
    png = edited_cache_path(row["id"], row["user_id"], row["final_path"])
    meta = edited_meta_path(row["id"], row["user_id"], row["final_path"])
    try:
        if not os.path.isfile(png) or os.path.getsize(png) <= 0:
            return None
        with open(meta, "r", encoding="utf-8") as fh:
            info = json.load(fh)
        if int(info.get("rev") or 0) != rev:
            return None
        return png, int(info.get("w") or 0), int(info.get("h") or 0)
    except (OSError, ValueError, TypeError):
        return None


def invalidate(media_id, row=None):
    """Oublie le rendu en cache (fichier PNG + sidecar) et l'état du média.

    Appelé à chaque PUT/DELETE d'édition et à la purge : un rendu d'une
    révision antérieure ne doit jamais être resservi.
    """
    clear_state(media_id)
    if row is None:
        return
    for path in (
        edited_cache_path(row["id"], row["user_id"], row["final_path"]),
        edited_meta_path(row["id"], row["user_id"], row["final_path"]),
    ):
        with contextlib.suppress(OSError):
            os.remove(path)


# ── File de jobs + worker daemon ──────────────────────────────────────────

_QUEUE = queue.Queue()
_WORKER = None
_WORKER_LOCK = threading.Lock()


def _worker_loop():
    while True:
        job = _QUEUE.get()
        try:
            render_job(job)
        except Exception:  # pragma: no cover — le job marque déjà l'erreur
            logging.exception("[media-render] job échoué (id=%s)", job.get("media_id"))
        finally:
            _QUEUE.task_done()


def _ensure_worker():
    global _WORKER
    with _WORKER_LOCK:
        if _WORKER is not None and _WORKER.is_alive():
            return
        _WORKER = threading.Thread(
            target=_worker_loop, name="aih-media-render", daemon=True
        )
        _WORKER.start()


def dispatch_job(job):
    """Met un job en file (démarre le worker au premier job)."""
    _ensure_worker()
    _QUEUE.put(job)


def build_job(row, edits_row):
    """Snapshot minimal d'un job de rendu depuis les lignes DB."""
    return {
        "media_id": row["id"],
        "user_id": row["user_id"],
        "final_path": row["final_path"] or "",
        "rev": int(edits_row["rev"] or 0),
        "edits_json": edits_row["edits_json"] or "{}",
    }


def ensure_rendered(row, edits_row):
    """Garantit (autant que possible) un rendu à jour pour ``row``.

    Retourne ``(status, chemin)`` où ``status`` ∈ ``ready`` / ``pending`` /
    ``error``. En ``pending``, un job est (ré)enfilé. Ne lève JAMAIS.
    """
    rev = int(edits_row["rev"] or 0)
    cached = read_cached(row, rev)
    if cached:
        _set_state(row["id"], rev, "ready")
        return "ready", cached[0]
    state = get_state(row["id"])
    if state.get("rev") == rev and state.get("status") in ("pending", "running"):
        return "pending", None
    if state.get("rev") == rev and state.get("status") == "error":
        return "error", None
    _set_state(row["id"], rev, "pending")
    try:
        dispatch_job(build_job(row, edits_row))
    except Exception:
        logging.exception("[media-render] mise en file échouée id=%s", row["id"])
        _set_state(row["id"], rev, "error", "enqueue_failed")
        return "error", None
    return "pending", None


# ── Rendu (worker) ─────────────────────────────────────────────────────────

def _mask_remote_path(final_path, file_ref):
    """Chemin storage d'un masque (mêmes règles que routes/media.py)."""
    if not isinstance(file_ref, str) or not file_ref.startswith("edit/"):
        raise ValueError(f"référence de masque invalide : {file_ref!r}")
    for seg in file_ref.split("/"):
        if seg in ("", ".", ".."):
            raise ValueError(f"référence de masque invalide : {file_ref!r}")
    media_dir = os.path.dirname(final_path or "")
    return f"{media_dir}/{file_ref}" if media_dir else file_ref


def _load_engine_masks(storage, final_path, edits_doc):
    """Télécharge les masques PNG référencés par les contrôles ``mask``."""
    masks = {}
    controls = edits_doc.get("controls") if isinstance(edits_doc, dict) else None
    if not isinstance(controls, list):
        return masks
    for ctrl in controls:
        if not isinstance(ctrl, dict) or ctrl.get("type") != "mask":
            continue
        file_ref = ctrl.get("file")
        if not isinstance(file_ref, str) or not file_ref or file_ref in masks:
            continue
        try:
            remote = _mask_remote_path(final_path, file_ref)
        except ValueError:
            continue
        local = os.path.join(_TMP_DIR, f"mask_{secrets.token_hex(6)}.png")
        try:
            if not storage.download(remote, local):
                continue
            if os.path.getsize(local) > _MAX_MASK_BYTES:
                continue
            from PIL import Image
            with Image.open(local) as mim:
                mim.load()
                gray = mim if mim.mode == "L" else mim.convert("L")
                masks[file_ref] = {
                    "gray": bytearray(gray.tobytes()),
                    "w": gray.width,
                    "h": gray.height,
                }
        except Exception:
            logging.warning("[media-render] masque illisible : %s", remote)
        finally:
            with contextlib.suppress(OSError):
                os.remove(local)
    return masks


def render_job(job):
    """Exécute UN job de rendu (worker, ou appel direct des tests).

    Ordre NORMATIF (identique au pack ComfyUI) : EXIF-transpose PUIS rendu
    ``image_edits.render`` (le resize éventuel pour la vignette vient APRÈS et
    n'entre pas dans la parité). Publication atomique PNG + sidecar JSON.
    """
    media_id = job["media_id"]
    rev = int(job.get("rev") or 0)
    final_path = job.get("final_path") or ""
    _set_state(media_id, rev, "running")
    storage = get_storage()
    token = secrets.token_hex(6)
    ext = os.path.splitext(final_path)[1] or ""
    src_tmp = os.path.join(_TMP_DIR, f"src_{media_id}_{token}{ext}")
    try:
        if not storage.download(final_path, src_tmp):
            _set_state(media_id, rev, "error", "source_unavailable")
            return False
        try:
            edits_doc = json.loads(job.get("edits_json") or "{}")
        except (TypeError, ValueError):
            _set_state(media_id, rev, "error", "edits_invalid")
            return False
        try:
            from PIL import Image, ImageOps
            with Image.open(src_tmp) as im:
                im.load()
                # ORDRE : EXIF d'abord (l'image livrée est DROITE), rendu ensuite.
                im = ImageOps.exif_transpose(im)
                if im.mode != "RGBA":
                    im = im.convert("RGBA")
                rgba = bytearray(im.tobytes())
                w, h = im.width, im.height
        except Exception as e:
            logging.warning("[media-render] décodage image échoué id=%s : %s", media_id, e)
            _set_state(media_id, rev, "error", "decode_failed")
            return False
        try:
            masks = _load_engine_masks(storage, final_path, edits_doc)
            result = image_edits.render(rgba, w, h, edits_doc, masks)
        except Exception as e:
            logging.warning("[media-render] rendu échoué id=%s : %s", media_id, e)
            _set_state(media_id, rev, "error", str(e)[:200] or "render_failed")
            return False

        png_path = edited_cache_path(media_id, job.get("user_id"), final_path)
        meta_path = edited_meta_path(media_id, job.get("user_id"), final_path)
        try:
            os.makedirs(os.path.dirname(png_path), exist_ok=True)
            from PIL import Image as _Image
            out_img = _Image.frombytes(
                "RGBA", (result["w"], result["h"]), bytes(result["rgba"])
            )
            png_tmp = f"{png_path}.tmp-{token}"
            meta_tmp = f"{meta_path}.tmp-{token}"
            out_img.save(png_tmp, "PNG")
            with open(meta_tmp, "w", encoding="utf-8") as fh:
                json.dump(
                    {"rev": rev, "w": result["w"], "h": result["h"],
                     "media_id": media_id, "rendered_at": time.time()},
                    fh,
                )
            os.replace(png_tmp, png_path)
            os.replace(meta_tmp, meta_path)
        except Exception as e:
            logging.exception("[media-render] écriture du cache échouée id=%s", media_id)
            _set_state(media_id, rev, "error", "cache_write_failed")
            return False
        _set_state(media_id, rev, "ready")
        logging.info(
            "[media-render] rendu prêt id=%s rev=%s (%sx%s)", media_id, rev,
            result["w"], result["h"],
        )
        return True
    finally:
        with contextlib.suppress(OSError):
            os.remove(src_tmp)
