"""Tests des AJOUTS ADDITIFS de la galerie web (``routes/media.py``).

Sept items, tous **additifs** : paramètre absent ⇒ comportement historique
(contrat de liste par défaut verrouillé par
``test_default_filters_are_unchanged`` et par les tests historiques).

  1. ``total_all``   : total HORS filtres (mais DANS la portée de statut) ;
  2. ``?formats=``   + ``GET /api/media/formats`` + champ ``ext`` dans l'item ;
  3. ``?has_workflow=`` / ``?has_prompt=`` (un seul interrupteur côté web) ;
  4. ``?tags_mode=any|all`` (défaut ``any`` = OU historique) ;
  5. ``?q_scope=filename|prompt|workflow|all`` (défaut ``filename``) ;
  6. ``POST /api/media/thumbnails/regenerate`` + révision ``thumb_rev`` dans
     l'ETag ET dans l'URL de vignette ;
  7. ``?include_metadata=`` (PNG seulement) + ``GET /api/media/export/capabilities``.

Contrôles NÉGATIFS assumés (chaque test rougit si la fonctionnalité disparaît) :
  M1  ``total_all`` égal au total filtré   → ``test_total_all_ignores_filters…``
  M2  ``formats=`` ignoré                  → ``test_list_filter_formats_applies``
  M3  ``ext`` absent de ``_media_json``    → ``test_item_exposes_ext``
  M4  ``tags_mode`` ignoré                 → ``test_tags_mode_all_vs_any``
  M5  ``q_scope`` par défaut à ``all``     → ``test_q_scope_default_is_filename``
  M6  ``q_scope`` invalide accepté         → ``test_q_scope_invalid_400``
  M7  ``thumb_rev`` absent de l'ETag       → ``test_regenerate_changes_etag_and_url``
  M8  métadonnées écrites sur JPG          → ``test_export_metadata_refused_on_jpg``
  M9  garde propriétaire retirée           → ``test_regenerate_cross_user_skipped``
  M10 défaut d'un filtre existant modifié  → ``test_default_filters_are_unchanged``
"""

import io
import json
import os

import pytest
import routes.media as media_module
import storage as storage_module
from PIL import Image
from storage import LocalStorage

# ── Helpers (mêmes conventions que tests/test_media_gallery.py) ───────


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


def _png_bytes(width=64, height=48):
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (10, 120, 200)).save(buf, "PNG")
    return buf.getvalue()


def _jpg_bytes(width=64, height=48):
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (200, 120, 10)).save(buf, "JPEG")
    return buf.getvalue()


def _upload(client, headers, content, *, kind="image", ext=".png",
            filename="clip", subfolder="2025-01-01", prompt="", workflow=""):
    """Init + chunks + complete ; retourne l'id du média créé."""
    r = client.post(
        "/api/media/init",
        json={"kind": kind, "ext": ext, "size": len(content), "filename": filename,
              "subfolder": subfolder, "prompt": prompt, "workflow": workflow},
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
    r = client.post("/api/media/complete", json={"upload_id": data["upload_id"]},
                    headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return r.get_json()["id"]


def _row(media_id):
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    finally:
        conn.close()


@pytest.fixture()
def media_storage(tmp_path, monkeypatch):
    """LocalStorage + cache de vignettes isolés hors du dépôt."""
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    yield st


def _sweep_export_temps():
    """Supprime les temporaires ``exp_*`` laissés par l'export (call_on_close)."""
    import contextlib

    try:
        names = os.listdir(media_module.TEMP_DIR)
    except OSError:
        return
    for name in names:
        if name.startswith("exp_"):
            with contextlib.suppress(OSError):
                os.remove(os.path.join(media_module.TEMP_DIR, name))


@pytest.fixture(autouse=True)
def _cleanup_export_temps():
    yield
    _sweep_export_temps()


# ── 0. Non-régression : le contrat de liste PAR DÉFAUT est inchangé ────

def test_default_filters_are_unchanged():
    """M10 : sans aucun paramètre, le WHERE et les params sont EXACTEMENT ceux d'avant.

    Un filtre dont le défaut changerait (p.ex. ``q_scope=all`` par défaut, ou
    ``tags_mode`` par défaut à ``all``) casserait cette égalité stricte.
    """
    built = media_module._build_list_filters("u1", {})
    assert built == ("user_id = ? AND status = 'complete'", ["u1"])

    # Les paramètres explicitement DÉFAUT sont équivalents à leur absence.
    for defaults in (
        {"status": "complete"},
        {"q_scope": "filename"},
        {"tags_mode": "any"},
    ):
        assert media_module._build_list_filters("u1", defaults) == built


def test_default_list_contract_body(client, make_token, media_storage):
    """Sans paramètre : mêmes clés (+ ``total_all`` additif), ``total_all == total``."""
    headers = _headers(make_token, "ex-reg")
    ids = [_upload(client, headers, f"d{i}".encode(), filename=f"f{i}") for i in range(3)]

    body = client.get("/api/media", headers=headers).get_json()
    assert set(body.keys()) == {"items", "total", "total_all", "page", "limit"}
    assert body["total"] == 3 and body["total_all"] == 3
    assert [i["id"] for i in body["items"]] == sorted(ids, reverse=True)
    # Média jamais régénéré : URL de vignette HISTORIQUE (aucun ``?v=``).
    assert body["items"][0]["thumb_rev"] == 0
    assert body["items"][0]["thumb"] == f"/api/media/{ids[-1]}/thumbnail"


# ── 1. total_all : hors filtres, dans la portée de statut ─────────────

def _seed_mixed(client, headers):
    """4 médias vivants (3 png + 1 jpg, 2 dossiers) + 1 png en corbeille."""
    ids = {
        "png_a": _upload(client, headers, _png_bytes(), filename="a0", ext=".png",
                         subfolder="x"),
        "png_b": _upload(client, headers, _png_bytes(), filename="a1", ext=".png",
                         subfolder="x"),
        "png_c": _upload(client, headers, _png_bytes(), filename="a2", ext=".png",
                         subfolder="y"),
        "jpg_d": _upload(client, headers, _jpg_bytes(), filename="b0", ext=".jpg",
                         subfolder="y"),
        "trashed": _upload(client, headers, _png_bytes(), filename="t0", ext=".png",
                           subfolder="x"),
    }
    r = client.delete(f"/api/media/{ids['trashed']}", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return ids


def test_total_all_ignores_filters_but_respects_status(client, make_token, media_storage):
    """M1 : ``total_all`` ne suit PAS les filtres, mais suit ``status``."""
    headers = _headers(make_token, "tot-all")
    _seed_mixed(client, headers)

    body = client.get("/api/media", headers=headers).get_json()
    assert body["total"] == 4          # corbeille exclue par défaut
    assert body["total_all"] == 4

    # Filtre ``formats`` : le total filtré tombe à 1, le total_all reste 4.
    body = client.get("/api/media?formats=.jpg", headers=headers).get_json()
    assert body["total"] == 1
    assert body["total_all"] == 4

    # Filtre dossier : idem.
    body = client.get("/api/media?subfolders=y", headers=headers).get_json()
    assert body["total"] == 2 and body["total_all"] == 4

    # La PORTÉE de statut, elle, s'applique aux deux totaux.
    body = client.get("/api/media?status=trashed", headers=headers).get_json()
    assert body["total"] == 1 and body["total_all"] == 1

    body = client.get("/api/media?status=all", headers=headers).get_json()
    assert body["total"] == 5 and body["total_all"] == 5


# ── 2. Filtre formats + route /api/media/formats + champ ext ──────────

def test_item_exposes_ext(client, make_token, media_storage):
    """M3 : ``ext`` est sérialisé par ``_media_json`` (sinon 400 côté filtre)."""
    headers = _headers(make_token, "fmt-ext")
    mid = _upload(client, headers, _png_bytes(), filename="z", ext=".png")
    item = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item["id"] == mid
    assert item["ext"] == ".png"
    assert item["filename"] == "z.png"


def test_formats_group_by(client, make_token, media_storage):
    """``GET /api/media/formats`` : GROUP BY ext, trié, portée de statut respectée."""
    headers = _headers(make_token, "fmt-list")
    _seed_mixed(client, headers)

    body = client.get("/api/media/formats", headers=headers).get_json()
    assert body["total"] == 4
    assert body["formats"] == [
        {"ext": ".jpg", "count": 1},
        {"ext": ".png", "count": 3},
    ]

    body = client.get("/api/media/formats?status=trashed", headers=headers).get_json()
    assert body["formats"] == [{"ext": ".png", "count": 1}]

    body = client.get("/api/media/formats?status=all", headers=headers).get_json()
    assert body["total"] == 5

    # Mêmes gardes que /folders : auth + statut invalide.
    assert client.get("/api/media/formats").status_code == 401
    assert client.get("/api/media/formats?status=nope", headers=headers).status_code == 400


def test_list_filter_formats_applies(client, make_token, media_storage):
    """M2 : ``?formats=`` filtre RÉELLEMENT (et accepte les deux graphies)."""
    headers = _headers(make_token, "fmt-filter")
    _seed_mixed(client, headers)

    for query, expected in (
        ("formats=.jpg", 1),
        ("formats=jpg", 1),          # point initial facultatif
        ("formats=.png", 3),
        ("formats=.png,.jpg", 4),
    ):
        body = client.get(f"/api/media?{query}", headers=headers).get_json()
        assert body["total"] == expected, query

    body = client.get("/api/media?formats=.jpg", headers=headers).get_json()
    assert [i["ext"] for i in body["items"]] == [".jpg"]

    # Vide = aucun filtre ; mal formé = 400 (jamais 500).
    assert client.get("/api/media?formats=", headers=headers).get_json()["total"] == 4
    for bad in ("formats=..%2Fetc", "formats=.toolongextension", "formats=a.b"):
        assert client.get(f"/api/media?{bad}", headers=headers).status_code == 400, bad


# ── 3. has_workflow / has_prompt ──────────────────────────────────────

def test_has_workflow_filter(client, make_token, media_storage):
    """Filtre booléen sur un jeu MIXTE : ``=1`` et ``=0`` se partagent l'ensemble."""
    headers = _headers(make_token, "hw-filter")
    with_wf = _upload(client, headers, _png_bytes(), filename="wf", prompt="a cat",
                      workflow='{"1": {"class_type": "KSampler"}}')
    plain = _upload(client, headers, _png_bytes(), filename="plain")
    plain_wf = _upload(client, headers, _png_bytes(), filename="wfo",
                       workflow='{"1": {}}')

    body = client.get("/api/media?has_workflow=1", headers=headers).get_json()
    assert sorted(i["id"] for i in body["items"]) == sorted([with_wf, plain_wf])
    body = client.get("/api/media?has_workflow=0", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [plain]
    # ``total_all`` n'est pas filtré par le drapeau.
    assert body["total_all"] == 3

    body = client.get("/api/media?has_prompt=1", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [with_wf]
    body = client.get("/api/media?has_prompt=0", headers=headers).get_json()
    assert sorted(i["id"] for i in body["items"]) == sorted([plain, plain_wf])

    # Absent = aucun filtre ; valeur inconnue = 400.
    assert client.get("/api/media", headers=headers).get_json()["total"] == 3
    for bad in ("has_workflow=yes", "has_prompt=2"):
        assert client.get(f"/api/media?{bad}", headers=headers).status_code == 400, bad


# ── 4. tags_mode : any (défaut) vs all ────────────────────────────────

def test_tags_mode_all_vs_any(client, make_token, media_storage):
    """M4 : ``all`` (ET) et ``any`` (OU, défaut) donnent des résultats DIFFÉRENTS."""
    headers = _headers(make_token, "tags-mode")
    both = _upload(client, headers, _png_bytes(), filename="both")
    only_red = _upload(client, headers, _png_bytes(), filename="red")
    only_blue = _upload(client, headers, _png_bytes(), filename="blue")
    for mid, tags in ((both, ["red", "blue"]), (only_red, ["red"]), (only_blue, ["blue"])):
        r = client.post(f"/api/media/{mid}/tags", json={"add": tags}, headers=headers)
        assert r.status_code == 200, r.get_data(as_text=True)

    body = client.get("/api/media?tags=red,blue", headers=headers).get_json()
    assert body["total"] == 3           # OU : les trois médias ressortent
    body = client.get("/api/media?tags=red,blue&tags_mode=any", headers=headers).get_json()
    assert body["total"] == 3           # explicite ≡ défaut

    body = client.get("/api/media?tags=red,blue&tags_mode=all", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [both]
    # ``all`` sans ``tags`` reste sans effet (aucun filtre).
    body = client.get("/api/media?tags_mode=all", headers=headers).get_json()
    assert body["total"] == 3
    # Valeur inconnue → 400.
    assert client.get("/api/media?tags_mode=some", headers=headers).status_code == 400


# ── 5. q_scope : filename (défaut) vs prompt/workflow/all ─────────────

def test_q_scope_default_is_filename(client, make_token, media_storage):
    """M5 : par DÉFAUT, ``q`` ne regarde que ``filename`` (comportement historique)."""
    headers = _headers(make_token, "q-default")
    mid = _upload(client, headers, _png_bytes(), filename="sunset-clip",
                  prompt="a serene mountain lake",
                  workflow='{"node": "mountain_lake"}')

    body = client.get("/api/media?q=sunset", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [mid]
    assert body["total_all"] == 1

    # Le prompt n'est PAS fouillé par défaut.
    body = client.get("/api/media?q=mountain", headers=headers).get_json()
    assert body["total"] == 0
    body = client.get("/api/media?q=mountain&q_scope=filename", headers=headers).get_json()
    assert body["total"] == 0


def test_q_scope_prompt_and_workflow(client, make_token, media_storage):
    """``prompt`` / ``workflow`` / ``all`` remontent une ligne invisible au défaut."""
    headers = _headers(make_token, "q-scopes")
    mid = _upload(client, headers, _png_bytes(), filename="sunset-clip",
                  prompt="a serene mountain lake",
                  workflow='{"node": "mountain_lake"}')
    other = _upload(client, headers, _png_bytes(), filename="other", prompt="a city")

    body = client.get("/api/media?q=mountain&q_scope=prompt", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [mid]

    body = client.get("/api/media?q=mountain&q_scope=workflow", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [mid]

    # ``all`` = filename OU prompt OU workflow.
    body = client.get("/api/media?q=mountain&q_scope=all", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [mid]
    body = client.get("/api/media?q=city&q_scope=all", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [other]
    body = client.get("/api/media?q=sunset&q_scope=all", headers=headers).get_json()
    assert [i["id"] for i in body["items"]] == [mid]

    # Joker utilisateur neutralisé (comme pour filename).
    assert client.get("/api/media?q=%25&q_scope=prompt", headers=headers).get_json()["total"] == 0


def test_q_scope_invalid_400(client, make_token, media_storage):
    """M6 : ``q_scope`` inconnu → 400, jamais accepté silencieusement."""
    headers = _headers(make_token, "q-bad")
    _upload(client, headers, _png_bytes(), filename="x")
    for bad in ("q_scope=content", "q_scope=ALL2", "q_scope=tag"):
        assert client.get(f"/api/media?q=x&{bad}", headers=headers).status_code == 400, bad
    # Refusé même sans ``q`` : le paramètre est validé avant usage.
    assert client.get("/api/media?q_scope=content", headers=headers).status_code == 400


# ── 6. Régénération des vignettes + révision ──────────────────────────

def _thumb_etag(client, headers, mid, size=256):
    r = client.get(f"/api/media/{mid}/thumbnail?size={size}", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return r.headers["ETag"]


def test_regenerate_requires_auth(client):
    """NEGATIVE : sans token, la route refuse (401)."""
    assert client.post("/api/media/thumbnails/regenerate", json={"all": True}).status_code == 401


def test_migration_adds_thumb_rev_idempotent_and_default_zero():
    """La migration ajoute ``thumb_rev NOT NULL DEFAULT 0`` et est idempotente.

    Une base « ancienne » (table sans ``thumb_rev``) reçoit la colonne au 1er
    passage ; le 2e passage ne lève pas (garde ``PRAGMA table_info``). Les
    lignes pré-existantes valent 0 → leur URL/ETag de vignette reste
    EXACTEMENT l'historique (aucune régression de cache au déploiement).
    """
    import sqlite3

    from db.init import _migrate_media_files

    conn = sqlite3.connect(":memory:")
    try:
        conn.execute(
            "CREATE TABLE media_files ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, "
            "status TEXT DEFAULT 'uploading', final_path TEXT DEFAULT '')"
        )
        conn.execute("INSERT INTO media_files (user_id) VALUES ('legacy')")
        conn.commit()
        assert "thumb_rev" not in [
            r[1] for r in conn.execute("PRAGMA table_info(media_files)")
        ]

        _migrate_media_files(conn)  # 1er passage : ajoute la colonne
        _migrate_media_files(conn)  # 2e passage : idempotent (aucune erreur)

        assert "thumb_rev" in [r[1] for r in conn.execute("PRAGMA table_info(media_files)")]
        assert conn.execute("SELECT thumb_rev FROM media_files").fetchone()[0] == 0
    finally:
        conn.close()


def test_regenerate_deletes_all_sizes_and_changes_etag(client, make_token, media_storage):
    """M7 : régénérer supprime les 3 tailles ET change ETag + URL de vignette."""
    headers = _headers(make_token, "regen")
    mid = _upload(client, headers, _png_bytes(), filename="r")

    etags_before = {}
    for size in media_module.THUMB_SIZES:
        etags_before[size] = _thumb_etag(client, headers, mid, size)
    cache_paths = media_module._thumb_cache_paths(_row(mid))
    for path in cache_paths:
        assert os.path.isfile(path), path

    item_before = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item_before["thumb_rev"] == 0
    assert item_before["thumb"] == f"/api/media/{mid}/thumbnail"

    r = client.post("/api/media/thumbnails/regenerate", json={"ids": [mid]}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    assert body["queued"] == 1 and body["skipped"] == []
    assert body["items"] == [{
        "id": mid,
        "thumb_rev": 1,
        "thumb": f"/api/media/{mid}/thumbnail?v=1",
    }]
    # Les TROIS tailles ont disparu du cache local.
    for path in cache_paths:
        assert not os.path.isfile(path), path
    assert _row(mid)["thumb_rev"] == 1

    # L'ETag change : sinon un ``304`` resservirait l'ancienne image un an.
    for size in media_module.THUMB_SIZES:
        assert _thumb_etag(client, headers, mid, size) != etags_before[size]
        assert os.path.isfile(media_module._thumbnail_cache_path(_row(mid), size))

    # L'URL exposée par la liste suit la révision (le client doit la suivre).
    item_after = client.get("/api/media", headers=headers).get_json()["items"][0]
    assert item_after["thumb_rev"] == 1
    assert item_after["thumb"] == f"/api/media/{mid}/thumbnail?v=1"

    # Une ancienne requête conditionnelle (ETag d'avant) ne rend plus un 304.
    r = client.get(f"/api/media/{mid}/thumbnail",
                   headers={**headers, "If-None-Match": etags_before[256]})
    assert r.status_code == 200


def test_regenerate_cross_user_skipped(client, make_token, media_storage):
    """M9 : la garde propriétaire empêche de régénérer (donc d'effacer) autrui."""
    headers_a = _headers(make_token, "regen-a")
    headers_b = _headers(make_token, "regen-b")
    mid = _upload(client, headers_a, _png_bytes(), filename="mine")
    assert client.get(f"/api/media/{mid}/thumbnail", headers=headers_a).status_code == 200
    etag_before = _thumb_etag(client, headers_a, mid)

    r = client.post("/api/media/thumbnails/regenerate", json={"ids": [mid]}, headers=headers_b)
    assert r.status_code == 200
    assert r.get_json() == {"queued": 0, "items": [], "skipped": [mid]}
    assert _row(mid)["thumb_rev"] == 0
    assert _thumb_etag(client, headers_a, mid) == etag_before
    assert os.path.isfile(media_module._thumbnail_cache_path(_row(mid), 256))


def test_regenerate_all_and_limits(client, make_token, media_storage, monkeypatch):
    """``all: true`` fonctionne, mais REFUSE au-delà du seuil (effacement massif)."""
    headers = _headers(make_token, "regen-all")
    ids = [_upload(client, headers, _png_bytes(), filename=f"a{i}") for i in range(2)]

    r = client.post("/api/media/thumbnails/regenerate", json={"all": True}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.get_json()["queued"] == 2
    assert all(_row(mid)["thumb_rev"] == 1 for mid in ids)

    monkeypatch.setattr(media_module, "THUMB_REGEN_ALL_MAX", 1)
    r = client.post("/api/media/thumbnails/regenerate", json={"all": True}, headers=headers)
    assert r.status_code == 400
    body = r.get_json()
    assert body["code"] == "thumb_regen_too_many"
    assert body["count"] == 2 and body["max"] == 1
    # Refus = aucune révision incrémentée.
    assert all(_row(mid)["thumb_rev"] == 1 for mid in ids)

    # Body invalide : ni ``ids`` ni ``all``, ou les deux, ou ``all`` non booléen.
    for payload in ({}, {"ids": []}, {"ids": [ids[0]], "all": True}, {"all": "peut-être"},
                    {"ids": ["abc"]}):
        assert client.post("/api/media/thumbnails/regenerate", json=payload,
                           headers=headers).status_code == 400, payload


# ── 7. Métadonnées à l'export (PNG seulement) ─────────────────────────

def _export(client, headers, mid, query):
    return client.get(f"/api/media/{mid}/export?{query}", headers=headers)


def test_export_metadata_png_chunks(client, make_token, media_storage):
    """``include_metadata=1`` : 3 chunks relus par Pillow, valeurs issues de la BASE."""
    headers = _headers(make_token, "meta-png")
    mid = _upload(client, headers, _png_bytes(), filename="meta",
                  prompt="a cat, ultra detailed",
                  workflow='{"1": {"class_type": "KSampler"}}')

    r = _export(client, headers, mid, "format=png&include_metadata=1")
    assert r.status_code == 200, r.get_data(as_text=True)
    payload = r.data
    # Chunks tEXt RÉELLEMENT présents dans le fichier (conteneur PNG).
    assert b"tEXt" in payload
    with Image.open(io.BytesIO(payload)) as im:
        text = dict(im.text)
    assert text["parameters"] == "a cat, ultra detailed"
    assert json.loads(text["prompt"]) == "a cat, ultra detailed"
    assert json.loads(text["workflow"]) == {"1": {"class_type": "KSampler"}}

    # Défaut (paramètre absent) = AUCUN chunk texte : contrat historique.
    r = _export(client, headers, mid, "format=png")
    assert r.status_code == 200
    assert b"tEXt" not in r.data
    assert b"iTXt" not in r.data
    with Image.open(io.BytesIO(r.data)) as im:
        assert dict(im.text) == {}

    # PNG sans prompt ni workflow en base : aucun chunk vide inventé.
    plain = _upload(client, headers, _png_bytes(), filename="vide")
    r = _export(client, headers, plain, "format=png&include_metadata=1")
    assert r.status_code == 200
    with Image.open(io.BytesIO(r.data)) as im:
        assert dict(im.text) == {}


def test_export_metadata_utf8_uses_itxt(client, make_token, media_storage):
    """Un prompt non latin-1 (accents/emoji) ne casse pas l'export (bascule iTXt)."""
    headers = _headers(make_token, "meta-utf8")
    prompt = "une forêt enneigée 🌲 — très détaillée"
    mid = _upload(client, headers, _png_bytes(), filename="utf8", prompt=prompt)

    r = _export(client, headers, mid, "format=png&include_metadata=1")
    assert r.status_code == 200, r.get_data(as_text=True)
    with Image.open(io.BytesIO(r.data)) as im:
        assert dict(im.text)["parameters"] == prompt


def test_export_metadata_refused_on_jpg(client, make_token, media_storage):
    """M8 : métadonnées sur JPG/WEBP/TIFF → 400 explicite, jamais un fichier muet."""
    headers = _headers(make_token, "meta-jpg")
    mid = _upload(client, headers, _png_bytes(), filename="jpg", prompt="a cat")

    for fmt in ("jpg", "webp", "tiff"):
        r = _export(client, headers, mid, f"format={fmt}&include_metadata=1")
        assert r.status_code == 400, fmt
        body = r.get_json()
        assert body["code"] == "export_metadata_unsupported"
        assert "png" in body["error"]

    # Valeur invalide → 400 ; ``include_metadata=0`` explicite = historique.
    assert _export(client, headers, mid, "format=png&include_metadata=peut-être").status_code == 400
    r = _export(client, headers, mid, "format=png&include_metadata=0")
    assert r.status_code == 200 and b"tEXt" not in r.data


def test_export_capabilities(client, make_token, media_storage):
    """Le contrat ``export_capabilities`` dit la VÉRITÉ sur ce qui est embarquable."""
    headers = _headers(make_token, "meta-caps")
    assert client.get("/api/media/export/capabilities").status_code == 401

    body = client.get("/api/media/export/capabilities", headers=headers).get_json()
    assert body["formats"] == list(media_module.EXPORT_IMAGE_FORMATS)
    assert body["quality_formats"] == list(media_module.EXPORT_QUALITY_FORMATS)
    meta = body["metadata"]
    assert meta["param"] == "include_metadata"
    assert meta["default"] == 0
    assert meta["formats"] == ["png"]
    assert meta["fields"] == ["parameters", "prompt", "workflow"]
    assert meta["sidecar"] is False
    # ``unsupported`` = tout format exportable qui n'embarque pas.
    assert set(body["codecs"].keys()) == set(body["formats"])
    assert not (set(meta["formats"]) - set(body["formats"]))
