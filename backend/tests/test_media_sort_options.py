"""P3-3c — TRI de la galerie WEB : six tris exposés, état → ``?sort=`` intact.

Contexte : ``backend/routes/media.py::_SORT_SQL`` acceptait déjà SIX tris
(``created_at_desc/asc``, ``name_asc/desc``, ``size_desc/asc``) alors que le
``<select id="gallery-filter-sort">`` de ``frontend/index.html`` n'en proposait
que QUATRE (``name_desc`` et ``size_asc`` étaient inatteignables depuis l'UI) et
que ``GALLERY_SORTS`` (app-gallery.js) — la liste qui VALIDE l'état persisté —
en ignorait deux : un tri ``name_desc`` mémorisé était ramené au défaut à chaque
rechargement.

Ce fichier verrouille :

  1. les SIX valeurs sont acceptées (ordre réellement appliqué, pas juste 200) ;
  2. une valeur inconnue reste refusée en **400** — motif EXISTANT de cette
     route (``?sort=nope`` → 400, verrouillé par
     ``test_media_gallery.py::test_list_filters_kind_subfolder_q_range``) : on ne
     le remplace PAS par un repli silencieux, pour ne pas casser le contrat ;
  3. le contrat de LISTE PAR DÉFAUT est inchangé (sans ``sort`` : ``id DESC``,
     mêmes clés de réponse) ;
  4. parité ``_SORT_SQL`` ↔ ``GALLERY_SORTS`` (JS) ↔ ``<option>`` du ``<select>``
     — MUTANT M1 : retirer une option de l'UI ⇒ ROUGE ;
  5. ``?sort=`` combiné aux filtres existants (kind / q) reste correct.

Le câblage DOM (état → URL, persistance localStorage, restauration) est
verrouillé côté JS par ``frontend/js/test_gallery_sort.mjs``.
"""

import io
import re
from pathlib import Path

import pytest
import routes.media as media_module
import storage as storage_module
from storage import LocalStorage

REPO = Path(__file__).resolve().parents[2]
INDEX_HTML = REPO / "frontend" / "index.html"
APP_GALLERY = REPO / "frontend" / "js" / "app-gallery.js"


# ── Fixtures / helpers locaux (autonomes : aucun import d'un autre test) ──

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


def _upload(client, headers, content, *, kind="image", ext=".png",
            filename="clip", subfolder="2025-01-01"):
    """Init + 1 chunk + complete (aucune métadonnée prompt/workflow)."""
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
    return client.post("/api/media/complete", json={"upload_id": data["upload_id"]}, headers=headers)


@pytest.fixture()
def media_storage(tmp_path, monkeypatch):
    """LocalStorage isolé (aucune écriture dans le dépôt) + cache vignettes."""
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    yield st


# ── Parité UI ↔ JS ↔ backend (contrôle négatif M1) ─────────────────────

def _html_sort_options():
    """Valeurs des <option> du <select id="gallery-filter-sort">."""
    html = INDEX_HTML.read_text(encoding="utf-8")
    select = re.search(r'<select id="gallery-filter-sort"[\s\S]*?</select>', html)
    assert select, "#gallery-filter-sort introuvable dans frontend/index.html"
    return re.findall(r'<option value="([a-z_]+)"', select.group(0))


def _js_gallery_sorts():
    """`GALLERY_SORTS` de frontend/js/app-gallery.js."""
    src = APP_GALLERY.read_text(encoding="utf-8")
    block = re.search(r"var GALLERY_SORTS = \[([\s\S]*?)\];", src)
    assert block, "GALLERY_SORTS introuvable dans app-gallery.js"
    return re.findall(r"'([a-z_]+)'", block.group(1))


def test_ui_offers_every_backend_sort():
    """[M1] Les <option> de l'UI == les clés de `_SORT_SQL` (2 sens)."""
    backend = sorted(media_module._SORT_SQL.keys())
    ui = _html_sort_options()
    assert len(ui) == len(set(ui)), f"option dupliquée dans le <select> : {ui}"
    assert sorted(ui) == backend, f"PARITÉ ROMPUE — UI={sorted(ui)} backend={backend}"
    for value in ("name_desc", "size_asc"):  # les deux qui manquaient
        assert value in ui


def test_js_persisted_sort_whitelist_matches_backend():
    """`GALLERY_SORTS` (validation localStorage) == les 6 tris du backend."""
    assert sorted(_js_gallery_sorts()) == sorted(media_module._SORT_SQL.keys())


# ── Six tris acceptés, ordre RÉELLEMENT appliqué ──────────────────────

def _seed(client, headers):
    _upload(client, headers, b"aaaa", filename="alpha", subfolder="a")
    _upload(client, headers, b"bb", filename="Bravo", subfolder="a")
    _upload(client, headers, b"cccccc", filename="charlie", subfolder="b")


def _names(client, headers, query):
    body = client.get(f"/api/media{query}", headers=headers)
    assert body.status_code == 200, body.get_data(as_text=True)
    return [i["filename"] for i in body.get_json()["items"]]


def test_all_six_sorts_accepted_and_ordered(client, make_token, media_storage):
    headers = _headers(make_token, "sort6")
    _seed(client, headers)

    # created_at_* → id (ordre d'insertion) ; départage déterministe par id.
    assert _names(client, headers, "?sort=created_at_desc") == ["charlie.png", "Bravo.png", "alpha.png"]
    assert _names(client, headers, "?sort=created_at_asc") == ["alpha.png", "Bravo.png", "charlie.png"]
    # name_* → filename COLLATE NOCASE (Bravo se classe entre alpha et charlie).
    assert _names(client, headers, "?sort=name_asc") == ["alpha.png", "Bravo.png", "charlie.png"]
    assert _names(client, headers, "?sort=name_desc") == ["charlie.png", "Bravo.png", "alpha.png"]
    # size_* → taille (2, 4, 6 octets).
    assert _names(client, headers, "?sort=size_asc") == ["Bravo.png", "alpha.png", "charlie.png"]
    assert _names(client, headers, "?sort=size_desc") == ["charlie.png", "alpha.png", "Bravo.png"]


@pytest.mark.parametrize("bad", ["nope", "mtime DESC", "name_asc;--", "NAME_ASC"])
def test_unknown_sort_still_rejected_with_400(client, make_token, media_storage, bad):
    """Valeur inconnue → 400 (motif existant, PAS de repli silencieux)."""
    headers = _headers(make_token, "sort-bad")
    _seed(client, headers)
    r = client.get(f"/api/media?sort={bad}", headers=headers)
    assert r.status_code == 400, f"sort={bad!r} devrait être refusé"


def test_empty_sort_is_default(client, make_token, media_storage):
    """``?sort=`` (chaîne vide) == absence de paramètre : tri historique."""
    headers = _headers(make_token, "sort-empty")
    _seed(client, headers)
    assert _names(client, headers, "?sort=") == ["charlie.png", "Bravo.png", "alpha.png"]


def test_default_list_contract_unchanged(client, make_token, media_storage):
    """Sans paramètre : réponse identique à l'historique (clés + ordre id DESC).

    Seule évolution admise : ``total_all`` — clé ADDITIVE (total hors filtres,
    pour la barre d'état « X sur Y »), qui vaut ``total`` sans filtre.
    """
    headers = _headers(make_token, "sort-reg")
    _seed(client, headers)

    body = client.get("/api/media", headers=headers).get_json()
    assert set(body.keys()) == {"items", "total", "total_all", "page", "limit"}
    assert body["total"] == 3
    assert body["total_all"] == 3
    assert body["page"] == 1 and body["limit"] == 50
    assert [i["filename"] for i in body["items"]] == ["charlie.png", "Bravo.png", "alpha.png"], (
        "ordre par défaut (id DESC) modifié"
    )
    # Même résultat que le tri explicite du défaut (aucune divergence).
    assert _names(client, headers, "?sort=created_at_desc") == [i["filename"] for i in body["items"]]


def test_sort_combines_with_filters(client, make_token, media_storage):
    """Le tri s'applique aux résultats filtrés (kind, q) et à la pagination."""
    headers = _headers(make_token, "sort-filters")
    _seed(client, headers)

    assert _names(client, headers, "?kind=image&sort=size_desc") == ["charlie.png", "alpha.png", "Bravo.png"]
    assert _names(client, headers, "?q=a&sort=name_desc") == ["charlie.png", "Bravo.png", "alpha.png"]
    # Pagination : le tri s'applique AVANT la fenêtre.
    page1 = client.get("/api/media?sort=size_desc&limit=2&page=1", headers=headers).get_json()
    page2 = client.get("/api/media?sort=size_desc&limit=2&page=2", headers=headers).get_json()
    assert [i["filename"] for i in page1["items"]] == ["charlie.png", "alpha.png"]
    assert [i["filename"] for i in page2["items"]] == ["Bravo.png"]
