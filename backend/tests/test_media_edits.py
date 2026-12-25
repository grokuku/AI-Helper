"""PHASE P2a — édition d'image côté web : schéma + CRUD (sans rendu).

Couvre la table ``media_edits``, la colonne dénormalisée ``media_files.has_edits``,
les routes ``GET/PUT/DELETE /api/media/<id>/edits``, la relecture du PNG d'un
masque (``GET /api/media/<id>/edits/masks/<maskId>``, P3d) et les masques PNG
sidecar sur le storage (convention du pack ComfyUI : ``edit/<base>_mask_<id>.png``).

Contrôles (mutants visés) :
  * 401 sans session, 404 média inconnu, 403 média d'autrui (M6 : garde absente) ;
  * 400 sur les codes STABLES de ``validate_edits`` (M9 : hors bornes accepté) ;
  * 200 + ``edits_json`` normalisé v2 (v1/flat migrés à l'écriture) ;
  * après PUT : ``thumb_rev`` +1, ETag neuf, URL ``?v=`` neuve, les 3 fichiers
    du cache LOCAL de vignettes sont absents (M4) ;
  * ``/download`` renvoie l'ORIGINAL au sha256 près avant/après (M5) ;
  * masque orphelin supprimé du storage (M8) ;
  * la purge du média supprime la ligne ``media_edits`` (M7) et les PNG (M8) ;
  * relecture d'un masque : corps = sidecar OCTET POUR OCTET, ``image/png``,
    ``Cache-Control: no-store`` (le sidecar est réécrit au même chemin au PUT),
    401/403/404, et un ``mask_id`` inconnu, d'un autre média ou piégé dans
    ``file`` (traversée) n'est JAMAIS servi (N10/N13) ;
  * un ``.edt`` écrit par le web est relu par ``logic._migrate_edit_data`` du
    pack sans perte, et le rendu du pack == rendu web à 0 octet.
"""

import ast
import base64
import hashlib
import io
import json
import os
import sqlite3
from pathlib import Path

import pytest
from PIL import Image

import routes.media as media_module
import storage as storage_module
from storage import LocalStorage

BACKEND_DIR = Path(__file__).resolve().parent.parent
PACK_LOGIC = (
    BACKEND_DIR.parent.parent
    / "ComfyUI-AI-Helper"
    / "holaf_image_viewer_backend"
    / "logic.py"
)
PACK_IMAGE_EDITS = PACK_LOGIC.parent / "image_edits.py"


# ── Helpers (mêmes conventions que test_media_gallery.py) ────────────────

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


def _png_bytes(width=64, height=48, color=(120, 30, 200)):
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buf, "PNG")
    return buf.getvalue()


def _mask_png_b64(width=64, height=48):
    """Masque PNG niveaux de gris (moitié gauche = 255, moitié droite = 0)."""
    im = Image.new("L", (width, height), 0)
    for y in range(height):
        for x in range(width // 2):
            im.putpixel((x, y), 255)
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _upload(client, headers, content, *, kind="image", ext=".png",
            filename="clip", subfolder="2025-01-01"):
    r = client.post(
        "/api/media/init",
        json={"kind": kind, "ext": ext, "size": len(content), "filename": filename,
              "subfolder": subfolder, "prompt": "", "workflow": ""},
        headers=headers,
    )
    assert r.status_code == 200, r.get_data(as_text=True)
    data = r.get_json()
    chunk_size = data["chunk_size"]
    for i in range(data["total_chunks"]):
        chunk = content[i * chunk_size:(i + 1) * chunk_size]
        rc = client.post(
            "/api/media/chunk",
            data={
                "upload_id": data["upload_id"],
                "chunk_index": str(i),
                "data": (io.BytesIO(chunk), f"{filename}{ext}"),
            },
            headers=headers,
        )
        assert rc.status_code == 200, rc.get_data(as_text=True)
    r = client.post("/api/media/complete", json={"upload_id": data["upload_id"]}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return r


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
        return conn.execute(
            "SELECT * FROM media_edits WHERE media_id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


@pytest.fixture()
def media_storage(tmp_path, monkeypatch):
    import media_render

    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    # Cache de rendu isolé + worker neutralisé (les tests P2b pilotent le rendu
    # explicitement via media_render.render_job).
    monkeypatch.setenv("AIH_EDITED_CACHE_DIR", str(tmp_path / "edited"))
    monkeypatch.setattr(media_render, "dispatch_job", lambda job: None)
    yield st


VALID_EDITS = {
    "v": 2,
    "controls": [{"id": "c1", "type": "brightness", "zones": {"all": 1.2}}],
}


def _put_edits(client, headers, mid, body):
    return client.put(f"/api/media/{mid}/edits", json=body, headers=headers)


def _render_now(mid):
    """Exécute le job de rendu hors requête (le worker est neutralisé en test)."""
    import media_render

    job = media_render.build_job(_row(mid), _edits_row(mid))
    assert media_render.render_job(job), "le rendu hors requête doit réussir"


# ── 1. Auth / propriété ──────────────────────────────────────────────────

def test_edits_routes_require_auth(client, media_storage):
    assert client.get("/api/media/1/edits").status_code == 401
    assert client.put("/api/media/1/edits", json={"edits": VALID_EDITS}).status_code == 401
    assert client.delete("/api/media/1/edits").status_code == 401


def test_edits_unknown_media_404(client, make_token, media_storage):
    headers = _headers(make_token, "edits-404")
    assert client.get("/api/media/999999/edits", headers=headers).status_code == 404
    assert _put_edits(client, headers, 999999, {"edits": VALID_EDITS}).status_code == 404
    assert client.delete("/api/media/999999/edits", headers=headers).status_code == 404


def test_edits_cross_user_forbidden(client, make_token, media_storage):
    """MUTANT M6 : sans la garde de propriété, un tiers lirait/écrirait l'édition."""
    headers_a = _headers(make_token, "edits-owner")
    headers_b = _headers(make_token, "edits-intrus")
    r = _upload(client, headers_a, _png_bytes(), filename="priv")
    mid = r.get_json()["id"]

    assert client.get(f"/api/media/{mid}/edits", headers=headers_b).status_code == 403
    assert _put_edits(client, headers_b, mid, {"edits": VALID_EDITS}).status_code == 403
    assert client.delete(f"/api/media/{mid}/edits", headers=headers_b).status_code == 403
    # L'édition n'a pas été écrite par l'intrus.
    assert _edits_row(mid) is None


def test_edits_admin_allowed(client, make_token, media_storage):
    headers_owner = _headers(make_token, "edits-adm-owner", role="user")
    headers_admin = _headers(make_token, "edits-adm", role="admin")
    mid = _upload(client, headers_owner, _png_bytes(), filename="adm").get_json()["id"]
    assert client.get(f"/api/media/{mid}/edits", headers=headers_admin).status_code == 200


# ── 2. Validation (codes stables) ────────────────────────────────────────

def test_put_rejects_out_of_bounds_edits(client, make_token, media_storage):
    """MUTANT M9 : un .edt hors bornes doit être REFUSÉ (400, code stable)."""
    headers = _headers(make_token, "edits-bounds")
    mid = _upload(client, headers, _png_bytes(), filename="bounds").get_json()["id"]

    cases = [
        ({"controls": [{"id": "c1", "type": "brightness", "zones": {"all": 2.5}}]}, "out_of_bounds"),
        ({"controls": [{"id": "c1", "type": "inconnu", "value": 1}]}, "unknown_type"),
        ({"controls": [{"id": "c1", "type": "blur", "value": 999}]}, "out_of_bounds"),
        ({"controls": [{"id": "m1", "type": "mask", "value": 0}]}, "mask_ref_unknown"),
        ({"controls": [{"id": "c1", "type": "brightness", "zones": {"all": 1.2}}],
          "crop": {"x": 0, "y": 0, "w": 2, "h": 1}}, "bad_crop"),
        ({"controls": [
            {"id": f"c{i}", "type": "brightness", "zones": {"all": 1.1}}
            for i in range(33)
        ]}, "too_many_controls"),
    ]
    for edits, code in cases:
        r = _put_edits(client, headers, mid, {"edits": edits})
        assert r.status_code == 400, (code, r.get_data(as_text=True))
        body = r.get_json()
        assert body["code"] == code, (code, body)
        assert _edits_row(mid) is None, "aucune écriture sur un payload invalide"


def test_put_rejects_bad_mask_and_traversal(client, make_token, media_storage):
    headers = _headers(make_token, "edits-mask-bad")
    mid = _upload(client, headers, _png_bytes(), filename="masks").get_json()["id"]

    # Masque non PNG.
    r = _put_edits(client, headers, mid, {
        "edits": {"controls": [
            {"id": "m1", "type": "mask", "value": 0},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {"m1": base64.b64encode(b"pas un png").decode()},
    })
    assert r.status_code == 400 and r.get_json()["code"] == "edits_mask_invalid"

    # Référence de fichier hors du dossier edit/ du média → refusée.
    r = _put_edits(client, headers, mid, {
        "edits": {"controls": [
            {"id": "m1", "type": "mask", "value": 0, "file": "../evil.png"},
        ]},
    })
    assert r.status_code == 400 and r.get_json()["code"] == "edits_mask_invalid"

    # Masque trop volumineux (> 2 Mio) → refusé.
    big = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * (2 * 1024 * 1024)).decode()
    r = _put_edits(client, headers, mid, {
        "edits": {"controls": [{"id": "m1", "type": "mask", "value": 0}]},
        "masks": {"m1": big},
    })
    assert r.status_code == 400 and r.get_json()["code"] == "edits_mask_invalid"


# ── 3. Écriture + normalisation v2 ────────────────────────────────────────

def test_put_normalizes_v1_to_v2_and_exposes_has_edits(client, make_token, media_storage):
    headers = _headers(make_token, "edits-norm")
    mid = _upload(client, headers, _png_bytes(), filename="norm").get_json()["id"]

    # Avant : pas d'édition.
    got0 = client.get(f"/api/media/{mid}/edits", headers=headers).get_json()
    assert got0["edits"] is None and got0["rev"] == 0 and got0["has_edits"] is False
    assert got0["updated_at"] == ""
    assert got0["render"]["status"] in ("absent", "pending")
    item = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item["has_edits"] is False
    meta = client.get(f"/api/media/{mid}/metadata", headers=headers).get_json()
    assert meta["has_edits"] is False

    # v1 {value, range} → zones v2, estampillé v:2.
    r = _put_edits(client, headers, mid, {
        "edits": {"controls": [{"id": "c1", "type": "brightness", "value": 1.2, "range": "shadows"}]},
    })
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    assert body["ok"] is True and body["rev"] == 1
    assert body["edits"] == {
        "v": 2,
        "controls": [{
            "id": "c1", "type": "brightness",
            # normalize_edits (normatif, brique) matérialise les 4 bandes ;
            # les bandes non fournies valent la valeur NEUTRE (1).
            "zones": {"all": 1, "shadows": 1.2, "midtones": 1, "highlights": 1},
        }],
    }
    row = _edits_row(mid)
    assert row is not None
    assert json.loads(row["edits_json"]) == body["edits"], "edits_json stocké = v2 strictement"
    assert int(row["rev"]) == 1
    assert _row(mid)["has_edits"] == 1

    # GET relit le même document ; liste + détail exposent has_edits.
    got = client.get(f"/api/media/{mid}/edits", headers=headers).get_json()
    assert got["edits"] == body["edits"] and got["rev"] == 1 and got["has_edits"] is True
    item = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item["has_edits"] is True
    meta = client.get(f"/api/media/{mid}/metadata", headers=headers).get_json()
    assert meta["has_edits"] is True

    # Second PUT → rev +1.
    r2 = _put_edits(client, headers, mid, {"edits": VALID_EDITS})
    assert r2.status_code == 200 and r2.get_json()["rev"] == 2
    assert int(_edits_row(mid)["rev"]) == 2


# ── 4. Invalidation vignette (M4) + original intact (M5) ──────────────────

def test_put_invalidates_thumbnail_rev_etag_url_and_local_cache(client, make_token, media_storage, tmp_path):
    """MUTANT M4 : sans thumb_rev+1 OU sans suppression du cache local ⇒ ROUGE."""
    headers = _headers(make_token, "edits-inval")
    mid = _upload(client, headers, _png_bytes(128, 96), filename="inval").get_json()["id"]

    # Chauffage du cache LOCAL pour les 3 tailles.
    etags_before = {}
    for size in (128, 256, 512):
        resp = client.get(f"/api/media/{mid}/thumbnail?size={size}", headers=headers)
        assert resp.status_code == 200, resp.get_data(as_text=True)
        etags_before[size] = resp.headers["ETag"]
    row = _row(mid)
    local_paths = media_module._thumb_cache_paths(row)
    assert all(os.path.isfile(p) for p in local_paths), "les 3 vignettes locales existent"

    item_before = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item_before["thumb_rev"] == 0
    assert item_before["thumb"] == f"/api/media/{mid}/thumbnail"

    r = _put_edits(client, headers, mid, {"edits": VALID_EDITS})
    assert r.status_code == 200
    body = r.get_json()
    assert body["thumb_rev"] == 1
    assert body["thumb"] == f"/api/media/{mid}/thumbnail?v=1"

    row_after = _row(mid)
    assert row_after["thumb_rev"] == 1, "M4 : thumb_rev doit être incrémenté"
    assert not any(os.path.isfile(p) for p in local_paths), (
        "M4 : les 3 fichiers du cache LOCAL doivent être supprimés (la clé n'inclut pas rev)"
    )
    item_after = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item_after["thumb_rev"] == 1
    assert item_after["thumb"] == f"/api/media/{mid}/thumbnail?v=1"

    # Rendu hors requête terminé → la vignette est régénérée depuis le rendu.
    _render_now(mid)
    # ETag neuf pour la même taille.
    resp_after = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert resp_after.status_code == 200
    assert resp_after.headers["ETag"] != etags_before[256], "M4 : l'ETag doit changer"
    # L'ancien ETag n'est plus « Not Modified ».
    assert client.get(
        f"/api/media/{mid}/thumbnail?size=256",
        headers={**headers, "If-None-Match": etags_before[256]},
    ).status_code == 200


def test_put_never_touches_download_original(client, make_token, media_storage):
    """MUTANT M5 : /download doit servir l'ORIGINAL, au sha256 près."""
    headers = _headers(make_token, "edits-dl")
    content = _png_bytes(80, 60, (10, 20, 30))
    mid = _upload(client, headers, content, filename="orig").get_json()["id"]

    before = client.get(f"/api/media/{mid}/download", headers=headers)
    assert before.status_code == 200
    digest_before = hashlib.sha256(before.data).hexdigest()
    assert digest_before == hashlib.sha256(content).hexdigest()

    r = _put_edits(client, headers, mid, {"edits": {
        "v": 2,
        "controls": [{"id": "c1", "type": "brightness", "zones": {"all": 1.5}}],
    }})
    assert r.status_code == 200

    after = client.get(f"/api/media/{mid}/download", headers=headers)
    assert after.status_code == 200
    assert hashlib.sha256(after.data).hexdigest() == digest_before
    # Le fichier sur le storage est inchangé.
    row = _row(mid)
    assert (media_storage.base_dir / row["final_path"]).read_bytes() == content


# ── 5. Masques PNG sidecar + orphelins (M8) ────────────────────────────────

def test_masks_are_stored_as_png_sidecars_and_orphans_deleted(client, make_token, media_storage):
    """MUTANT M8 : un masque orphelin ne doit PAS rester sur le storage."""
    headers = _headers(make_token, "edits-masks")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="mk").get_json()["id"]
    row = _row(mid)
    media_dir = os.path.dirname(row["final_path"])
    expected_remote = f"{media_dir}/edit/mk_mask_m1.png"

    r = _put_edits(client, headers, mid, {
        "edits": {"v": 2, "controls": [
            {"id": "m1", "type": "mask", "value": 0},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {"m1": _mask_png_b64(64, 48)},
    })
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    mask_ctrl = next(c for c in body["edits"]["controls"] if c["type"] == "mask")
    assert mask_ctrl["file"] == "edit/mk_mask_m1.png", "convention du pack"
    assert media_storage.exists(expected_remote), "le PNG est écrit sur le storage"
    raw = (media_storage.base_dir / expected_remote).read_bytes()
    with Image.open(io.BytesIO(raw)) as im:
        assert im.format == "PNG" and im.mode == "L", "PNG niveaux de gris mode L"
    # Jamais en base.
    stored = json.loads(_edits_row(mid)["edits_json"])
    assert "base64" not in json.dumps(stored), "aucun octet de masque en base"

    # Second PUT sans ce masque → le PNG devient orphelin et est supprimé.
    r2 = _put_edits(client, headers, mid, {"edits": VALID_EDITS})
    assert r2.status_code == 200, r2.get_data(as_text=True)
    assert not media_storage.exists(expected_remote), (
        "M8 : le masque orphelin doit être supprimé du storage"
    )


def test_delete_edits_removes_row_masks_and_invalidates(client, make_token, media_storage):
    headers = _headers(make_token, "edits-del")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="del").get_json()["id"]
    row = _row(mid)
    remote = f"{os.path.dirname(row['final_path'])}/edit/del_mask_m1.png"

    assert _put_edits(client, headers, mid, {
        "edits": {"controls": [
            {"id": "m1", "type": "mask", "value": 2},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {"m1": _mask_png_b64(64, 48)},
    }).status_code == 200
    assert media_storage.exists(remote)

    rev_before = _row(mid)["thumb_rev"]
    r = client.delete(f"/api/media/{mid}/edits", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    assert body["deleted"] is True and body["has_edits"] is False
    assert body["thumb_rev"] == rev_before + 1
    assert _edits_row(mid) is None
    assert _row(mid)["has_edits"] == 0
    assert not media_storage.exists(remote), "le masque est supprimé avec l'édition"

    # Idempotent : re-supprimer ne casse rien et ne re-bump pas la révision.
    r2 = client.delete(f"/api/media/{mid}/edits", headers=headers)
    assert r2.status_code == 200
    assert r2.get_json()["deleted"] is False
    assert _row(mid)["thumb_rev"] == rev_before + 1


# ── 6. Purge définitive (M7 + M8) ──────────────────────────────────────────

def test_purge_removes_media_edits_row_and_mask_png(client, make_token, media_storage):
    """MUTANTS M7/M8 : la purge laisse-t-elle la ligne ou le PNG ? ⇒ ROUGE."""
    headers = _headers(make_token, "edits-purge")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="prg").get_json()["id"]
    row = _row(mid)
    remote = f"{os.path.dirname(row['final_path'])}/edit/prg_mask_m1.png"
    assert _put_edits(client, headers, mid, {
        "edits": {"controls": [
            {"id": "m1", "type": "mask", "value": 0},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {"m1": _mask_png_b64(64, 48)},
    }).status_code == 200
    assert _edits_row(mid) is not None and media_storage.exists(remote)

    r = client.delete(f"/api/media/{mid}/purge", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert _edits_row(mid) is None, "M7 : la purge doit supprimer la ligne media_edits"
    assert _row(mid) is None
    assert not media_storage.exists(remote), "M8 : la purge doit supprimer les PNG edit/"


# ── 7. Capacités honnêtes ────────────────────────────────────────────────

def test_capabilities_expose_edits_contract(client, make_token, media_storage):
    headers = _headers(make_token, "edits-caps")
    body = client.get("/api/media/export/capabilities", headers=headers).get_json()
    edits = body["edits"]
    import image_edits
    assert edits["schema"] == 2
    assert edits["renderer"] == f"holaf-image-editor {image_edits.VERSION}"
    assert edits["max_controls"] == image_edits.CONTROL_LIMITS["maxControls"]
    assert edits["max_masks"] == image_edits.CONTROL_LIMITS["maxMasks"]
    assert edits["max_mask_bytes"] == image_edits.CONTROL_LIMITS["maxMaskBytes"]


# ── 8. Inter-dépôts : .edt web relu par le pack sans perte ────────────────

def _load_pack_migrate_and_render():
    """Charge ``_migrate_edit_data`` du pack par AST (sans imports ComfyUI)."""
    if not PACK_LOGIC.is_file() or not PACK_IMAGE_EDITS.is_file():
        return None, None
    src = PACK_LOGIC.read_text(encoding="utf-8")
    tree = ast.parse(src)
    wanted = {
        "_TONAL_TYPES", "_SPATIAL_TYPES", "_ZONE_KEYS", "_TONAL_NEUTRAL",
        "_is_neutral_zone", "_migrate_tonal_control", "_migrate_spatial_control",
        "_migrate_control", "_migrate_edit_data",
    }
    ns = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in wanted:
            exec(ast.get_source_segment(src, node), ns)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id in wanted:
                    exec(ast.get_source_segment(src, node), ns)
    import importlib.util

    spec = importlib.util.spec_from_file_location("pack_image_edits", PACK_IMAGE_EDITS)
    pack_ie = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pack_ie)
    return ns["_migrate_edit_data"], pack_ie


def test_edt_written_by_web_is_reread_by_pack_without_loss(client, make_token, media_storage):
    migrate, _pack_ie = _load_pack_migrate_and_render()
    if migrate is None:
        pytest.skip("dépôt pack absent : contrôle inter-dépôts ignoré")
    headers = _headers(make_token, "edits-cross")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="cross").get_json()["id"]

    payload = {"v": 1, "controls": [
        {"id": "b1", "type": "brightness", "value": 1.3, "range": "midtones"},
        {"id": "m1", "type": "mask", "value": 6},
        {"id": "s1", "type": "sharpen", "value": 1.25},
    ], "crop": {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}}
    r = _put_edits(client, headers, mid, {
        "edits": payload,
        "masks": {"m1": _mask_png_b64(64, 48)},
    })
    assert r.status_code == 200, r.get_data(as_text=True)
    stored = json.loads(_edits_row(mid)["edits_json"])

    reread = migrate(stored)
    assert reread["v"] == 2
    assert reread["crop"] == stored["crop"], "crop conservé à l'identique"
    assert reread["controls"] == stored["controls"], (
        "le pack relit le .edt v2 du web SANS PERTE (même contrôles, mêmes zones)"
    )


def test_web_and_pack_render_same_edt_and_mask_zero_bytes(client, make_token, media_storage):
    """Même .edt + même masque ⇒ même image côté web et côté pack (0 octet)."""
    migrate, pack_ie = _load_pack_migrate_and_render()
    if migrate is None:
        pytest.skip("dépôt pack absent : contrôle inter-dépôts ignoré")
    import image_edits as web_ie

    headers = _headers(make_token, "edits-parity")
    mid = _upload(client, headers, _png_bytes(32, 24), filename="par").get_json()["id"]
    r = _put_edits(client, headers, mid, {
        "edits": {"controls": [
            {"id": "m1", "type": "mask", "value": 2},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.2, "shadows": 0.9}},
            {"id": "b1", "type": "blur", "value": 1.5},
        ]},
        "masks": {"m1": _mask_png_b64(32, 24)},
    })
    assert r.status_code == 200, r.get_data(as_text=True)
    stored = json.loads(_edits_row(mid)["edits_json"])

    rgba = bytearray(_png_rgba_bytes(client, headers, mid))
    gray = _mask_png_gray(32, 24)
    masks = {"edit/par_mask_m1.png": {"gray": gray, "w": 32, "h": 24}}

    out_web = web_ie.render(rgba, 32, 24, stored, masks)
    out_pack = pack_ie.render(rgba, 32, 24, migrate(stored), masks)
    assert bytes(out_web["rgba"]) == bytes(out_pack["rgba"]), "0 octet d'écart web ↔ pack"
    assert out_web["w"] == out_pack["w"] and out_web["h"] == out_pack["h"]


def _png_rgba_bytes(client, headers, mid):
    r = client.get(f"/api/media/{mid}/download", headers=headers)
    with Image.open(io.BytesIO(r.data)) as im:
        return im.convert("RGBA").tobytes()


def _mask_png_gray(w, h):
    gray = bytearray(w * h)
    for y in range(h):
        for x in range(w // 2):
            gray[y * w + x] = 255
    return gray


# ── 7. Relecture du PNG d'un masque (GET /edits/masks/<maskId>) ───────────

def _seed_mask(client, headers, mid, mask_id="m1", width=64, height=48):
    """Écrit une édition avec UN masque et retourne sa référence ``file``."""
    r = _put_edits(client, headers, mid, {
        "edits": {"v": 2, "controls": [
            {"id": mask_id, "type": "mask", "value": 0},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {mask_id: _mask_png_b64(width, height)},
    })
    assert r.status_code == 200, r.get_data(as_text=True)
    ctrl = next(c for c in r.get_json()["edits"]["controls"] if c["type"] == "mask")
    assert ctrl["file"].startswith("edit/"), ctrl
    return ctrl["file"]


def _mask_url(mid, mask_id):
    return f"/api/media/{mid}/edits/masks/{mask_id}"


def test_mask_png_route_serves_exact_sidecar_bytes(client, make_token, media_storage):
    """Le PNG du masque est servi OCTET POUR OCTET, sans cache (sidecar réécrit)."""
    headers = _headers(make_token, "mask-get")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="mg").get_json()["id"]
    file_ref = _seed_mask(client, headers, mid)
    row = _row(mid)
    remote = f"{os.path.dirname(row['final_path'])}/{file_ref}"
    stored = (media_storage.base_dir / remote).read_bytes()
    with Image.open(io.BytesIO(stored)) as im:
        assert im.format == "PNG" and im.mode == "L"

    r = client.get(_mask_url(mid, "m1"), headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.headers["Content-Type"].split(";")[0] == "image/png"
    assert r.headers["Cache-Control"] == "no-store, max-age=0", (
        "le sidecar est réécrit au même chemin à chaque PUT → jamais de cache"
    )
    assert r.data == stored, "corps = exactement les octets du sidecar sur le storage"

    # Second tracé (nouveau PUT du même masque) → la route sert les NOUVEAUX
    # octets : le même chemin a changé de contenu, d'où le no-store.
    gray2 = bytearray(64 * 48)
    for y in range(48):
        for x in range(64):
            gray2[y * 64 + x] = 255 if x >= 32 else 0
    buf = io.BytesIO()
    Image.frombytes("L", (64, 48), bytes(gray2)).save(buf, "PNG")
    r2 = _put_edits(client, headers, mid, {
        "edits": {"v": 2, "controls": [
            {"id": "m1", "type": "mask", "value": 0},
            {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
        ]},
        "masks": {"m1": base64.b64encode(buf.getvalue()).decode("ascii")},
    })
    assert r2.status_code == 200, r2.get_data(as_text=True)
    stored2 = (media_storage.base_dir / remote).read_bytes()
    assert stored2 != stored, "prérequis : le contenu du sidecar a changé"
    r3 = client.get(_mask_url(mid, "m1"), headers=headers)
    assert r3.status_code == 200
    assert r3.data == stored2, "après re-PUT, la route sert le masque à JOUR"
    with Image.open(io.BytesIO(r3.data)) as im:
        assert im.mode == "L" and im.size == (64, 48)
        assert im.tobytes() == bytes(gray2), "pixels relus = pixels du dernier tracé"


def test_mask_png_route_requires_auth(client, media_storage):
    assert client.get("/api/media/1/edits/masks/m1").status_code == 401


def test_mask_png_route_cross_user_forbidden_and_admin_allowed(client, make_token, media_storage):
    headers_owner = _headers(make_token, "mask-owner")
    headers_other = _headers(make_token, "mask-other")
    headers_admin = _headers(make_token, "mask-admin", role="admin")
    mid = _upload(client, headers_owner, _png_bytes(32, 24), filename="mw").get_json()["id"]
    _seed_mask(client, headers_owner, mid, width=32, height=24)

    assert client.get(_mask_url(mid, "m1"), headers=headers_other).status_code == 403
    assert client.get(_mask_url(mid, "m1"), headers=headers_admin).status_code == 200
    assert client.get(_mask_url(999999, "m1"), headers=headers_owner).status_code == 404


def test_mask_png_route_unknown_mask_other_media_and_kind(client, make_token, media_storage):
    """MUTANTS N10/N13 : le mask_id n'est servi QUE s'il appartient à CE média."""
    headers = _headers(make_token, "mask-404")
    mid_a = _upload(client, headers, _png_bytes(64, 48), filename="ma").get_json()["id"]
    mid_b = _upload(client, headers, _png_bytes(64, 48), filename="mb").get_json()["id"]
    _seed_mask(client, headers, mid_a, mask_id="m1")
    _seed_mask(client, headers, mid_b, mask_id="m2")

    # 404 anti-énumération : masque inconnu de CE média.
    for mask_id in ("m2", "m1x", "inexistant", "c1"):
        r = client.get(_mask_url(mid_a, mask_id), headers=headers)
        assert r.status_code == 404, (mask_id, r.status_code)
        assert r.get_json()["code"] == "edits_mask_not_found", (mask_id, r.get_json())
    # Média sans édition → 404 (pas de contrôle mask où chercher).
    mid_c = _upload(client, headers, _png_bytes(32, 24), filename="mc").get_json()["id"]
    assert client.get(_mask_url(mid_c, "m1"), headers=headers).status_code == 404

    # Le masque de B reste servi pour B (le refus ci-dessus n'est pas global).
    assert client.get(_mask_url(mid_b, "m2"), headers=headers).status_code == 200

    # Fichier présent dans edit/ au nom qu'une route construisant le chemin
    # DEPUIS mask_id servirait, mais rattaché à AUCUN contrôle mask : 404.
    ghost = f"{os.path.dirname(_row(mid_a)['final_path'])}/edit/ma_mask_ghost.png"
    (media_storage.base_dir / ghost).parent.mkdir(parents=True, exist_ok=True)
    (media_storage.base_dir / ghost).write_bytes(
        base64.b64decode(_mask_png_b64(64, 48))
    )
    r = client.get(_mask_url(mid_a, "ghost"), headers=headers)
    assert r.status_code == 404, "N10 : mask_id non référencé par CE média ⇒ 404"
    assert r.get_json()["code"] == "edits_mask_not_found"

    # Contrôle présent mais fichier disparu du storage → 404.
    file_ref = next(
        c["file"] for c in json.loads(_edits_row(mid_a)["edits_json"])["controls"]
        if c["type"] == "mask"
    )
    remote = f"{os.path.dirname(_row(mid_a)['final_path'])}/{file_ref}"
    (media_storage.base_dir / remote).unlink()
    assert client.get(_mask_url(mid_a, "m1"), headers=headers).status_code == 404

    # Édition supprimée → plus aucun masque servi.
    assert client.get(_mask_url(mid_b, "m2"), headers=headers).status_code == 200
    assert client.delete(f"/api/media/{mid_b}/edits", headers=headers).status_code == 200
    assert client.get(_mask_url(mid_b, "m2"), headers=headers).status_code == 404


def test_mask_png_route_never_serves_arbitrary_path(client, make_token, media_storage):
    """MUTANT N13 : ni chemin arbitraire ni traversée — le mask_id est un ID, pas un chemin."""
    from routes.helpers import get_db

    headers = _headers(make_token, "mask-trav")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="mt").get_json()["id"]
    _seed_mask(client, headers, mid, mask_id="m1")
    row = _row(mid)
    media_dir = os.path.dirname(row["final_path"])
    secret = b"\x89PNG\r\n\x1a\nSECRET-ANCIEN-MASQUE-ORPHELIN"

    # (a) Décoy dans le dossier edit/ mais NON référencé par l'édition courante
    #     (nom qu'une route construisant le chemin depuis mask_id servirait).
    decoy_remote = f"{media_dir}/edit/mt_mask_decoy.png"
    (media_storage.base_dir / decoy_remote).parent.mkdir(parents=True, exist_ok=True)
    (media_storage.base_dir / decoy_remote).write_bytes(secret)
    r = client.get(_mask_url(mid, "decoy"), headers=headers)
    assert r.status_code == 404, "un masque non référencé n'est jamais servi"
    assert secret not in r.data

    # (b) Fichier HORS du dossier edit/ (un niveau au-dessus) : ni par son nom,
    #     ni par traversée encodée.
    leak_remote = f"{media_dir}/leak.png"
    (media_storage.base_dir / leak_remote).write_bytes(secret)
    for mask_id in ("leak.png", "..%2Fleak.png", "..%2F..%2Fleak.png",
                    "edit%2F..%2Fleak.png", "%2Fetc%2Fpasswd", ".."):
        r = client.get(_mask_url(mid, mask_id), headers=headers)
        assert r.status_code == 404, (mask_id, r.status_code)
        assert secret not in r.data, mask_id

    # (c) Référence `file` piégée dans la base (hors edit/, ou absolue) : la
    #     relecture doit la REFUSER (confinement _edits_mask_remote_path).
    for evil in ("../leak.png", "leak.png", "/etc/passwd", "edit/../leak.png",
                 "autre/leak.png"):
        conn = get_db()
        conn.execute(
            "UPDATE media_edits SET edits_json = ? WHERE media_id = ?",
            (json.dumps({"v": 2, "controls": [
                {"id": "m1", "type": "mask", "value": 0, "file": evil},
                {"id": "c1", "type": "brightness", "zones": {"all": 1.1}},
            ]}), mid),
        )
        conn.commit()
        conn.close()
        r = client.get(_mask_url(mid, "m1"), headers=headers)
        assert r.status_code == 404, (evil, r.status_code)
        assert secret not in r.data, evil
        assert r.get_json()["code"] == "edits_mask_not_found", (evil, r.get_json())


def test_mask_png_route_refuses_empty_or_oversized_sidecar(client, make_token, media_storage):
    """Sidecar altéré (vide ou > max_mask_bytes) → jamais servi comme un masque."""
    headers = _headers(make_token, "mask-corrupt")
    mid = _upload(client, headers, _png_bytes(64, 48), filename="mx").get_json()["id"]
    file_ref = _seed_mask(client, headers, mid)
    remote = f"{os.path.dirname(_row(mid)['final_path'])}/{file_ref}"
    target = media_storage.base_dir / remote

    target.write_bytes(b"")
    r = client.get(_mask_url(mid, "m1"), headers=headers)
    assert r.status_code == 500 and r.get_json()["code"] == "edits_mask_invalid"

    target.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * (media_module.EDIT_MASK_BYTES_MAX + 1))
    r = client.get(_mask_url(mid, "m1"), headers=headers)
    assert r.status_code == 500 and r.get_json()["code"] == "edits_mask_invalid"

    # Le fichier temporaire de service n'est pas laissé derrière (nettoyage).
    assert not list(Path(media_module.TEMP_DIR).glob(f"editmask_{mid}_*.png"))
