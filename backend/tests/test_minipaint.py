"""Tests de l'outil d'édition EXTERNE miniPaint côté API.

Ce qui est verrouillé ici :

  1. RÉGLAGES (``GET/POST /api/admin/settings/minipaint``) : admin seulement
     (401 sans jeton, 403 pour un utilisateur), GET par défaut (activé SI le
     vendor est présent), POST validé (URL = chemin absolu du site, jamais une
     origine externe ; langue = dictionnaire réellement présent) ;
  2. CAPACITÉS : ``GET /api/media/export/capabilities`` expose un bloc
     ``minipaint`` {enabled, url, lang, available, formats} qui SUIT les
     réglages (mutant U1 : enabled=false doit se voir côté capacités) ;
  3. MÉDIA DÉRIVÉ : ``POST /api/media/init`` accepte ``source_media_id``
     (validé : média existant, propriétaire ou admin, de kind image), la
     colonne est ENREGISTRÉE (mutant U4) et exposée dans ``_media_json``, le
     prompt/workflow de la source sont hérités ;
  4. L'ORIGINAL N'EST JAMAIS ÉCRASÉ (mutant U3) : le média créé est une
     NOUVELLE ligne ``media_files``, la source garde son fichier, sa taille et
     son ``final_path`` ;
  5. PURGE : supprimer définitivement la source met ``source_media_id`` à NULL
     sur ses dérivés (aucune référence pendante) sans toucher aux dérivés.
"""

import io

import pytest

from db import get_db


# ── Helpers ────────────────────────────────────────────────────────────

def _ensure_user(user_id="test-user-123", role="user"):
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


def _png_bytes(width=16, height=16):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (width, height), (12, 34, 56)).save(buf, "PNG")
    return buf.getvalue()


def _upload(client, headers, content, *, filename="photo", ext=".png",
            subfolder="2025-06-01", prompt="", workflow="", source_media_id=None):
    payload = {"kind": "image", "ext": ext, "size": len(content),
               "filename": filename, "subfolder": subfolder,
               "prompt": prompt, "workflow": workflow}
    if source_media_id is not None:
        payload["source_media_id"] = source_media_id
    r = client.post("/api/media/init", json=payload, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    data = r.get_json()
    chunk_size = data["chunk_size"]
    for i in range(data["total_chunks"]):
        rc = client.post(
            "/api/media/chunk",
            data={"upload_id": data["upload_id"], "chunk_index": str(i),
                  "data": (io.BytesIO(content[i * chunk_size:(i + 1) * chunk_size]), filename + ext)},
            headers=headers,
        )
        assert rc.status_code == 200, rc.get_data(as_text=True)
    return client.post("/api/media/complete", json={"upload_id": data["upload_id"]},
                       headers=headers)


def _media_row(media_id):
    conn = get_db()
    try:
        return conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    finally:
        conn.close()


# ── 1. Réglages ─────────────────────────────────────────────────────────

def test_reglages_exigent_un_admin(client, make_token):
    r = client.get("/api/admin/settings/minipaint")
    assert r.status_code == 401
    r = client.get("/api/admin/settings/minipaint",
                   headers=_headers(make_token, "simple-user", "user"))
    assert r.status_code == 403


def test_reglages_get_par_defaut(client, make_token):
    """Défauts : activé (le vendor est là), URL /minipaint/, langue fr."""
    h = _headers(make_token, "admin-mp", "admin")
    r = client.get("/api/admin/settings/minipaint", headers=h)
    assert r.status_code == 200
    data = r.get_json()
    assert set(data) == {"enabled", "url", "lang", "available"}
    assert data["url"] == "/minipaint/"
    assert data["lang"] == "fr"
    assert data["available"] is True
    assert data["enabled"] is True


def test_reglages_post_puis_get(client, make_token):
    h = _headers(make_token, "admin-mp", "admin")
    r = client.post("/api/admin/settings/minipaint",
                    json={"enabled": False, "url": "/outils/minipaint", "lang": "en-gb"},
                    headers=h)
    assert r.status_code == 200, r.get_data(as_text=True)
    data = client.get("/api/admin/settings/minipaint", headers=h).get_json()
    assert data["enabled"] is False
    assert data["url"] == "/outils/minipaint/"      # « / » final ajouté
    assert data["lang"] == "en-gb"


@pytest.mark.parametrize("url", [
    "https://exemple.fr/minipaint/",
    "//exemple.fr/minipaint/",
    "minipaint/",
    "/minipaint/../secret/",
    "/mini paint/",
    "",
])
def test_reglages_refusent_une_url_invalide(client, make_token, url):
    """U : jamais d'origine externe (l'API JS exige le same-origin)."""
    h = _headers(make_token, "admin-mp", "admin")
    r = client.post("/api/admin/settings/minipaint",
                    json={"enabled": True, "url": url, "lang": "fr"}, headers=h)
    assert r.status_code == 400, f"{url!r} aurait dû être refusée"


def test_reglages_refusent_une_langue_inconnue(client, make_token):
    h = _headers(make_token, "admin-mp", "admin")
    r = client.post("/api/admin/settings/minipaint",
                    json={"enabled": True, "url": "/minipaint/", "lang": "xx"},
                    headers=h)
    assert r.status_code == 400


def test_reglages_reinitialises_apres_les_tests(client, make_token):
    """Remise en état : activé, /minipaint/, fr (les autres tests en dépendent)."""
    h = _headers(make_token, "admin-mp", "admin")
    r = client.post("/api/admin/settings/minipaint",
                    json={"enabled": True, "url": "/minipaint/", "lang": "fr"}, headers=h)
    assert r.status_code == 200


# ── 2. Capacités ────────────────────────────────────────────────────────

def test_capabilities_exposent_minipaint(client, make_token):
    h = _headers(make_token, "admin-mp", "admin")
    client.post("/api/admin/settings/minipaint",
                json={"enabled": True, "url": "/minipaint/", "lang": "fr"}, headers=h)
    r = client.get("/api/media/export/capabilities", headers=h)
    assert r.status_code == 200
    bloc = r.get_json()["minipaint"]
    assert bloc == {
        "enabled": True,
        "url": "/minipaint/",
        "lang": "fr",
        "available": True,
        "formats": ["png", "jpg", "webp"],
    }


def test_capabilities_suivent_le_reglage_desactive(client, make_token):
    """U1 : minipaint_enabled=0 → les capacités le disent (l'UI coupe le bouton)."""
    h = _headers(make_token, "admin-mp", "admin")
    client.post("/api/admin/settings/minipaint",
                json={"enabled": False, "url": "/minipaint/", "lang": "fr"}, headers=h)
    bloc = client.get("/api/media/export/capabilities", headers=h).get_json()["minipaint"]
    assert bloc["enabled"] is False
    # Remise en état pour la suite de la session de tests.
    client.post("/api/admin/settings/minipaint",
                json={"enabled": True, "url": "/minipaint/", "lang": "fr"}, headers=h)


def test_capabilities_exigent_un_jeton(client):
    assert client.get("/api/media/export/capabilities").status_code == 401


# ── 3. Média dérivé (source_media_id) ───────────────────────────────────

def test_init_avec_source_media_id_cree_un_derive(client, make_token):
    h = _headers(make_token)
    src = _upload(client, h, _png_bytes(), filename="originale",
                  prompt="un chat", workflow='{"nodes":[]}')
    assert src.status_code == 200, src.get_data(as_text=True)
    source = src.get_json()
    assert source["source_media_id"] is None
    # Instantané de la source AVANT l'édition (comparaison après).
    avant = dict(_media_row(source["id"]))

    der = _upload(client, h, _png_bytes(32, 32), filename="originale-edite",
                  source_media_id=source["id"])
    assert der.status_code == 200, der.get_data(as_text=True)
    derive = der.get_json()

    # U4 : la colonne est bien ENREGISTRÉE et EXPOSÉE.
    assert derive["source_media_id"] == source["id"]
    assert _media_row(derive["id"])["source_media_id"] == source["id"]

    # U3 : un NOUVEAU média, l'original est INTACT (fichier, taille, chemin).
    assert derive["id"] != source["id"]
    apres = dict(_media_row(source["id"]))
    row_der = _media_row(derive["id"])
    assert apres["final_path"] and row_der["final_path"]
    assert apres["final_path"] != row_der["final_path"]
    for cle in ("final_path", "filename", "ext", "size", "status",
                "prompt_text", "workflow_json", "source_media_id", "has_edits"):
        assert apres[cle] == avant[cle], f"la source a été MODIFIÉE : {cle}"
    assert derived_still_listed(client, h, source["id"])


def derived_still_listed(client, headers, media_id):
    """Le média source est toujours listé (jamais consommé par l'édition)."""
    r = client.get("/api/media?limit=200", headers=headers)
    ids = [it["id"] for it in r.get_json()["items"]]
    return media_id in ids


def test_init_herite_du_prompt_et_du_workflow_de_la_source(client, make_token):
    h = _headers(make_token)
    source = _upload(client, h, _png_bytes(), filename="avec-contexte",
                     prompt="paysage", workflow='{"1":{}}').get_json()
    derive = _upload(client, h, _png_bytes(), filename="avec-contexte-edite",
                     source_media_id=source["id"]).get_json()
    row = _media_row(derive["id"])
    assert row["prompt_text"] == "paysage"
    assert row["workflow_json"] == '{"1":{}}'
    assert derive["has_prompt"] is True and derive["has_workflow"] is True


def test_init_refuse_une_source_inexistante(client, make_token):
    h = _headers(make_token)
    r = client.post("/api/media/init", json={
        "kind": "image", "ext": ".png", "size": 10, "filename": "x",
        "subfolder": "s", "source_media_id": 999999999,
    }, headers=h)
    assert r.status_code == 404


def test_init_refuse_la_source_d_un_autre_utilisateur(client, make_token):
    h1 = _headers(make_token, "owner-mp")
    h2 = _headers(make_token, "intrus-mp")
    source = _upload(client, h1, _png_bytes(), filename="privee").get_json()
    r = client.post("/api/media/init", json={
        "kind": "image", "ext": ".png", "size": 10, "filename": "x",
        "subfolder": "s", "source_media_id": source["id"],
    }, headers=h2)
    assert r.status_code == 403


def test_init_refuse_une_source_non_image(client, make_token):
    h = _headers(make_token)
    # Média vidéo : on n'a pas besoin d'un vrai MP4, seule la ligne compte.
    conn = get_db()
    conn.execute(
        "INSERT INTO media_files (upload_id, user_id, subfolder, filename, ext, kind, "
        "size, status, final_path) VALUES (?, ?, '', 'clip', '.mp4', 'video', 123, "
        "'complete', 'media/test-user-123/clip.mp4')",
        ("upload-video-mp", "test-user-123"),
    )
    vid = conn.execute("SELECT id FROM media_files WHERE upload_id = 'upload-video-mp'").fetchone()[0]
    conn.commit()
    conn.close()
    r = client.post("/api/media/init", json={
        "kind": "image", "ext": ".png", "size": 10, "filename": "x",
        "subfolder": "s", "source_media_id": vid,
    }, headers=h)
    assert r.status_code == 400
    assert "image" in r.get_json()["error"]


def test_init_refuse_un_source_media_id_non_entier(client, make_token):
    h = _headers(make_token)
    for mauvais in ("12", 1.5, True, ["1"]):
        r = client.post("/api/media/init", json={
            "kind": "image", "ext": ".png", "size": 10, "filename": "x",
            "subfolder": "s", "source_media_id": mauvais,
        }, headers=h)
        assert r.status_code == 400, f"{mauvais!r} aurait dû être refusé"


# ── 4. Purge : le lien est coupé, le dérivé survit ──────────────────────

def test_purge_de_la_source_met_source_media_id_a_null(client, make_token):
    h = _headers(make_token)
    source = _upload(client, h, _png_bytes(), filename="a-purger").get_json()
    derive = _upload(client, h, _png_bytes(), filename="a-purger-edite",
                     source_media_id=source["id"]).get_json()
    assert _media_row(derive["id"])["source_media_id"] == source["id"]

    r = client.delete(f"/api/media/{source['id']}/purge", headers=h)
    assert r.status_code == 200, r.get_data(as_text=True)

    assert _media_row(source["id"]) is None
    row_der = _media_row(derive["id"])
    assert row_der is not None, "le dérivé ne doit PAS disparaître avec sa source"
    assert row_der["source_media_id"] is None
