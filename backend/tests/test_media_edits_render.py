"""PHASE P2b — rendu d'édition HORS REQUÊTE + vignette / export / aperçu.

Le rendu normatif ``image_edits.render`` est trop lent pour une requête HTTP
(mesuré : ~38 s pour un pipeline 4 passes sur 12 Mpx APRÈS optimisation). Il
tourne donc dans un worker (``media_render``) et la requête ne fait que LIRE un
cache local versionné par ``rev`` ou répondre un état HONNÊTE (202
``render_pending`` / 503 ``render_failed``).

Contrôles (mutants visés) :
  * M11 : l'export d'un média édité applique le rendu (≠ original) ;
  * M10 : l'export PNG / l'aperçu = sortie de ``image_edits.render`` à 0 LSB
    (sha256 figé d'un cas de parité de la brique, masque PNG compris) ;
  * après PUT + rendu : la vignette est régénérée depuis le rendu et l'ETag
    change ; pendant le rendu : 404 ``render_pending`` (jamais l'original) ;
  * un média SANS édition est inchangé au bit près (vignette, export, aperçu) ;
  * rendu en échec → état ``error`` honnête (503), aucune vignette périmée.
"""

import base64
import hashlib
import io
import json
import os
from pathlib import Path

import pytest
from PIL import Image

import media_render
import routes.media as media_module
import storage as storage_module
from storage import LocalStorage

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "image-editor.parity.v1.json"


# ── Helpers ────────────────────────────────────────────────────────────────

def _ensure_user(user_id="test-user-123", role="user"):
    from routes.helpers import get_db

    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO users (id, username, role) VALUES (?, ?, ?)",
        (user_id, f"user_{user_id[:8]}", role),
    )
    conn.commit()
    conn.close()


def _headers(make_token, user_id="test-user-123", role="user"):
    _ensure_user(user_id, role)
    return {"Authorization": f"Bearer {make_token(user_id, role=role)}"}


def _upload_raw(client, headers, content, *, filename="clip", ext=".png"):
    r = client.post(
        "/api/media/init",
        json={"kind": "image", "ext": ext, "size": len(content), "filename": filename,
              "subfolder": "2025-01-01", "prompt": "", "workflow": ""},
        headers=headers,
    )
    assert r.status_code == 200, r.get_data(as_text=True)
    data = r.get_json()
    chunk = content
    rc = client.post(
        "/api/media/chunk",
        data={"upload_id": data["upload_id"], "chunk_index": "0",
              "data": (io.BytesIO(chunk), f"{filename}{ext}")},
        headers=headers,
    )
    assert rc.status_code == 200, rc.get_data(as_text=True)
    r = client.post("/api/media/complete", json={"upload_id": data["upload_id"]}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return r.get_json()["id"]


def _noise_png(w, h, seed=7):
    """Image BRUITÉE (les aplats masquent les effets) en PNG RGBA."""
    im = Image.new("RGBA", (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = (
                (x * 17 + y * 29 + seed) % 256,
                (x * 31 + y * 11 + seed * 3) % 256,
                (x * 7 + y * 53 + seed * 5) % 256,
                255 - ((x + y) % 10),
            )
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return buf.getvalue()


def _row(media_id):
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    finally:
        conn.close()


def _edits_row(media_id):
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute("SELECT * FROM media_edits WHERE media_id = ?", (media_id,)).fetchone()
    finally:
        conn.close()


def _render_now(media_id):
    job = media_render.build_job(_row(media_id), _edits_row(media_id))
    assert media_render.render_job(job), "le rendu hors requête doit réussir"


@pytest.fixture()
def env_edits(tmp_path, monkeypatch):
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    monkeypatch.setenv("AIH_EDITED_CACHE_DIR", str(tmp_path / "edited"))
    # Worker neutralisé : les tests pilotent le rendu explicitement.
    jobs = []
    monkeypatch.setattr(media_render, "dispatch_job", lambda job: jobs.append(job))
    media_render._STATES.clear()
    yield {"storage": st, "jobs": jobs, "tmp": tmp_path}
    media_render._STATES.clear()


EDIT_CONTRAST = {"v": 2, "controls": [{"id": "c1", "type": "contrast", "zones": {"all": 1.4}}]}


# ── 1. État honnête pendant le rendu, puis vignette / ETag régénérés ──────

def test_pending_state_is_honest_then_thumbnail_rerendered(client, make_token, env_edits):
    headers = _headers(make_token, "p2b-thumb")
    mid = _upload_raw(client, headers, _noise_png(128, 96), filename="tb")

    r0 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r0.status_code == 200, r0.get_data(as_text=True)
    etag_before = r0.headers["ETag"]
    thumb_before = r0.data

    r = client.put(f"/api/media/{mid}/edits", json={"edits": EDIT_CONTRAST}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.get_json()["render"]["status"] == "pending", "PUT enfile, ne rend pas"
    assert len(env_edits["jobs"]) == 1, "un job de rendu est enfilé"

    # Pendant le rendu : états honnêtes, jamais une vignette/image de l'original.
    rt = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert rt.status_code == 404
    assert rt.get_json()["reason"] == "render_pending"
    assert "no-store" in rt.headers["Cache-Control"]

    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 202
    assert rp.get_json()["code"] == "render_pending"
    assert "no-store" in rp.headers["Cache-Control"]

    rexp = client.get(f"/api/media/{mid}/export?format=png", headers=headers)
    assert rexp.status_code == 202
    assert rexp.get_json()["code"] == "render_pending"
    assert "no-store" in rexp.headers["Cache-Control"]

    # Fin du rendu hors requête.
    _render_now(mid)
    assert media_render.get_state(mid)["status"] == "ready"

    # Vignette régénérée depuis le RENDU (≠ ancienne vignette), ETag neuf.
    rt2 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert rt2.status_code == 200, rt2.get_data(as_text=True)
    assert rt2.headers["ETag"] != etag_before, "l'ETag doit changer après l'édition"
    assert rt2.data != thumb_before, "la vignette doit refléter l'édition"

    # Preuve que la vignette vient bien du PNG rendu (même génération Pillow).
    row = _row(mid)
    erow = _edits_row(mid)
    cached = media_render.read_cached(row, erow["rev"])
    assert cached, "le rendu est en cache local"
    rendered_png = cached[0]
    expected_tmp = str(env_edits["tmp"] / "expected_thumb.jpg")
    assert media_module._generate_thumbnail("image", rendered_png, expected_tmp, 256)
    assert rt2.data == Path(expected_tmp).read_bytes(), (
        "la vignette doit être générée depuis le rendu édité"
    )


# ── 2. Export PNG / aperçu = sortie de la brique à 0 LSB (cas de parité) ──

def _fixture_case(prefix="full."):
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return next(c for c in fixture["cases"] if c["name"].startswith(prefix))


def _case_upload_and_edit(client, headers, case, filename="par"):
    w, h = case["w"], case["h"]
    rgba = base64.b64decode(case["pixels_b64"])
    img = Image.frombytes("RGBA", (w, h), rgba)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    mid = _upload_raw(client, headers, buf.getvalue(), filename=filename)

    masks_payload = {}
    controls = [dict(c) for c in case["edits"].get("controls", [])]
    for ctrl in controls:
        if ctrl.get("type") == "mask":
            spec = case["masks"][ctrl["file"]]
            gray = base64.b64decode(spec["gray_b64"])
            mim = Image.frombytes("L", (spec["w"], spec["h"]), gray)
            mbuf = io.BytesIO()
            mim.save(mbuf, "PNG")
            masks_payload[ctrl["id"]] = base64.b64encode(mbuf.getvalue()).decode("ascii")
            ctrl.pop("file", None)  # le serveur pose la convention edit/<base>_mask_<id>.png
    edits = dict(case["edits"])
    edits["controls"] = controls
    r = client.put(f"/api/media/{mid}/edits",
                   json={"edits": edits, "masks": masks_payload}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    _render_now(mid)
    return mid, rgba


def test_export_png_of_parity_case_is_brick_output_zero_lsb(client, make_token, env_edits):
    """MUTANTS M10/M11 : export web = brique à 0 LSB, édition réellement appliquée."""
    headers = _headers(make_token, "p2b-parity")
    case = _fixture_case("full.")
    mid, original_rgba = _case_upload_and_edit(client, headers, case)

    r = client.get(f"/api/media/{mid}/export?format=png", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    with Image.open(io.BytesIO(r.data)) as im:
        im.load()
        got = im.convert("RGBA").tobytes()
    expected_sha = case["expect"]["sha256"]
    assert hashlib.sha256(got).hexdigest() == expected_sha, (
        "M10 : l'export PNG du web doit être la sortie de la brique à 0 LSB"
    )
    assert got != original_rgba, "M11 : l'édition doit être appliquée à l'export"


def test_preview_route_serves_rendered_png_zero_lsb(client, make_token, env_edits):
    headers = _headers(make_token, "p2b-preview")
    case = _fixture_case("full.")
    mid, _original = _case_upload_and_edit(client, headers, case)

    r = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.mimetype == "image/png"
    assert "no-store" in r.headers["Cache-Control"]
    with Image.open(io.BytesIO(r.data)) as im:
        im.load()
        got = im.convert("RGBA").tobytes()
    assert hashlib.sha256(got).hexdigest() == case["expect"]["sha256"], (
        "l'aperçu doit être le rendu de la brique (0 LSB)"
    )

    # GET /edits expose l'état du rendu (honnête).
    got_state = client.get(f"/api/media/{mid}/edits", headers=headers).get_json()
    assert got_state["render"]["status"] == "ready"
    assert got_state["render"]["rev"] == got_state["rev"]


def test_preview_without_edits_is_original_bit_exact(client, make_token, env_edits):
    headers = _headers(make_token, "p2b-nopreview")
    content = _noise_png(64, 48)
    mid = _upload_raw(client, headers, content, filename="np")
    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 200
    assert rp.data == content, "sans édition, l'aperçu est l'ORIGINAL au bit près"


# ── 3. Média SANS édition : inchangé au bit près (vignette, export) ───────

def test_media_without_edits_is_unchanged_bit_exact(client, make_token, env_edits):
    headers = _headers(make_token, "p2b-noedit")
    content = _noise_png(96, 72)
    mid = _upload_raw(client, headers, content, filename="noedit")

    # Export PNG : pixels = pixels de l'original, à l'identique.
    r = client.get(f"/api/media/{mid}/export?format=png", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    with Image.open(io.BytesIO(content)) as src, Image.open(io.BytesIO(r.data)) as out:
        assert src.convert("RGBA").tobytes() == out.convert("RGBA").tobytes()

    # Vignette : générée directement depuis l'original (aucun rendu).
    rt = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert rt.status_code == 200, rt.get_data(as_text=True)
    src_path = env_edits["tmp"] / "src.png"
    src_path.write_bytes(content)
    expected = str(env_edits["tmp"] / "expected_noedit.jpg")
    assert media_module._generate_thumbnail("image", str(src_path), expected, 256)
    assert rt.data == Path(expected).read_bytes()
    assert not env_edits["jobs"], "aucun job de rendu pour un média sans édition"


# ── 4. Rendu en échec : état honnête, aucune vignette périmée ─────────────

def test_render_failure_is_reported_honestly(client, make_token, env_edits, monkeypatch):
    headers = _headers(make_token, "p2b-fail")
    mid = _upload_raw(client, headers, _noise_png(64, 48), filename="fail")
    r = client.put(f"/api/media/{mid}/edits", json={"edits": EDIT_CONTRAST}, headers=headers)
    assert r.status_code == 200

    def boom(*a, **k):
        raise RuntimeError("panne simulée")

    monkeypatch.setattr(media_render.image_edits, "render", boom)
    job = media_render.build_job(_row(mid), _edits_row(mid))
    assert media_render.render_job(job) is False
    assert media_render.get_state(mid)["status"] == "error"

    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 503 and rp.get_json()["code"] == "render_failed"
    rexp = client.get(f"/api/media/{mid}/export?format=png", headers=headers)
    assert rexp.status_code == 503 and rexp.get_json()["code"] == "render_failed"
    rt = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert rt.status_code == 404 and rt.get_json()["reason"] == "render_failed"
