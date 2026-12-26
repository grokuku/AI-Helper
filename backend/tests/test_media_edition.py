"""VERSION ÉDITÉE attachée au média (édition rasterisée par miniPaint).

Modèle verrouillé ici :

  * l'édition REMPLACE l'original DANS LA GALERIE (même média, même ligne
    ``media_files``) — aucun nouveau média n'est créé (mutant V1) ;
  * l'ORIGINAL n'est JAMAIS écrasé : ``final_path``, taille, nom et octets du
    fichier d'origine sont inchangés, et ``/download`` sert toujours l'original
    (mutants V2 / V6) ;
  * le fichier édité vit sur le storage à côté du média
    (``edit/<base>_edited.<ext>``, même dossier ``edit/`` que les masques) et
    une ligne ``media_editions`` le suit (``rev`` incrémentée) ;
  * ``media_files.has_edits`` = 1, ``has_edition`` = true, ``thumb_rev`` +1 et
    les trois vignettes du cache LOCAL sont retirées → la vignette, ``/preview``
    et ``/export`` servent la version éditée (mutants V3 / V8) ;
  * ``DELETE /api/media/<id>/edition`` (« Réinitialiser les modifications »)
    supprime le fichier du storage ET la ligne, ``has_edits`` revient à 0,
    ``thumb_rev`` +1 : tout redevient l'original (mutants V4 / V5) ;
  * ``/preview`` et ``/export`` priorisent la version éditée sur l'édition
    ``.edt`` (l'ancien modèle reste intact) ;
  * la purge du média supprime aussi la version éditée (fichier + ligne) ;
  * validations : fichier absent, extension hors image, fichier non image,
    média non image, 401 sans session, 403 média d'autrui.
"""

import hashlib
import io
import os
from pathlib import Path

import media_render
import pytest
import routes.media as media_module
import storage as storage_module
from PIL import Image
from storage import LocalStorage

# ── Helpers (mêmes conventions que test_media_edits_render.py) ─────────────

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


def _upload_raw(client, headers, content, *, filename="photo", ext=".png"):
    r = client.post(
        "/api/media/init",
        json={"kind": "image", "ext": ext, "size": len(content), "filename": filename,
              "subfolder": "2025-01-01", "prompt": "", "workflow": ""},
        headers=headers,
    )
    assert r.status_code == 200, r.get_data(as_text=True)
    data = r.get_json()
    rc = client.post(
        "/api/media/chunk",
        data={"upload_id": data["upload_id"], "chunk_index": "0",
              "data": (io.BytesIO(content), f"{filename}{ext}")},
        headers=headers,
    )
    assert rc.status_code == 200, rc.get_data(as_text=True)
    r = client.post("/api/media/complete", json={"upload_id": data["upload_id"]},
                    headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    return r.get_json()["id"]


def _png(color=(10, 20, 30), w=64, h=48):
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return buf.getvalue()


def _jpeg(color=(200, 60, 30), w=32, h=24):
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "JPEG", quality=95)
    return buf.getvalue()


def _row(media_id):
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute("SELECT * FROM media_files WHERE id = ?", (media_id,)).fetchone()
    finally:
        conn.close()


def _edition_row(media_id):
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute(
            "SELECT * FROM media_editions WHERE media_id = ?", (media_id,)
        ).fetchone()
    finally:
        conn.close()


def _media_count():
    from routes.helpers import get_db

    conn = get_db()
    try:
        return conn.execute("SELECT COUNT(*) FROM media_files").fetchone()[0]
    finally:
        conn.close()


def _put_edition(client, headers, mid, content, *, ext=".png", filename=None):
    return client.put(
        f"/api/media/{mid}/edition",
        data={"ext": ext, "data": (io.BytesIO(content), filename or ("edite" + ext))},
        headers=headers,
        content_type="multipart/form-data",
    )


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """Storage local isolé + cache de vignettes/rendu isolés, worker neutralisé."""
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    monkeypatch.setenv("AIH_EDITED_CACHE_DIR", str(tmp_path / "edited"))
    monkeypatch.setattr(media_render, "dispatch_job", lambda job: None)
    media_render._STATES.clear()
    yield {"storage": st, "tmp": tmp_path}
    media_render._STATES.clear()


# ── 1. Auth / propriété / validations ─────────────────────────────────────

def test_edition_routes_require_auth(client, env):
    assert client.put("/api/media/1/edition").status_code == 401
    assert client.post("/api/media/1/edition").status_code == 401
    assert client.delete("/api/media/1/edition").status_code == 401


def test_edition_unknown_media_404(client, make_token, env):
    headers = _headers(make_token, "ed-404")
    assert _put_edition(client, headers, 999999, _png()).status_code == 404
    assert client.delete("/api/media/999999/edition", headers=headers).status_code == 404


def test_edition_cross_user_forbidden(client, make_token, env):
    owner = _headers(make_token, "ed-owner")
    intrus = _headers(make_token, "ed-intrus")
    mid = _upload_raw(client, owner, _png(), filename="privee")
    assert _put_edition(client, intrus, mid, _png((90, 90, 90))).status_code == 403
    assert client.delete(f"/api/media/{mid}/edition", headers=intrus).status_code == 403
    assert _edition_row(mid) is None, "aucune version éditée ne doit être créée par un tiers"


def test_edition_refuse_un_fichier_absent(client, make_token, env):
    headers = _headers(make_token, "ed-nofile")
    mid = _upload_raw(client, headers, _png())
    r = client.put(f"/api/media/{mid}/edition", data={"ext": ".png"},
                   headers=headers, content_type="multipart/form-data")
    assert r.status_code == 400
    assert r.get_json()["code"] == "edition_missing_file"


@pytest.mark.parametrize("ext", [".tiff", ".gif", ".exe", "", "."])
def test_edition_refuse_une_extension_hors_image(client, make_token, env, ext):
    headers = _headers(make_token, "ed-ext")
    mid = _upload_raw(client, headers, _png())
    r = client.put(
        f"/api/media/{mid}/edition",
        data={"ext": ext, "data": (io.BytesIO(_png()), "x")},
        headers=headers, content_type="multipart/form-data",
    )
    assert r.status_code == 400, f"{ext!r} aurait dû être refusée"
    assert r.get_json()["code"] == "edition_ext_invalid"
    assert _edition_row(mid) is None


def test_edition_refuse_un_fichier_non_image(client, make_token, env):
    headers = _headers(make_token, "ed-notimg")
    mid = _upload_raw(client, headers, _png())
    r = _put_edition(client, headers, mid, b"ceci n'est pas une image")
    assert r.status_code == 400
    assert r.get_json()["code"] == "edition_invalid_image"
    assert _edition_row(mid) is None


def test_edition_refuse_un_media_non_image(client, make_token, env):
    headers = _headers(make_token, "ed-video")
    from routes.helpers import get_db

    conn = get_db()
    conn.execute(
        "INSERT INTO media_files (upload_id, user_id, subfolder, filename, ext, kind, "
        "size, status, final_path) VALUES (?, ?, '', 'clip', '.mp4', 'video', 12, "
        "'complete', 'media/ed-video/clip.mp4')",
        ("upload-ed-video", "ed-video"),
    )
    vid = conn.execute(
        "SELECT id FROM media_files WHERE upload_id = 'upload-ed-video'"
    ).fetchone()[0]
    conn.commit()
    conn.close()
    r = _put_edition(client, headers, vid, _png())
    assert r.status_code == 400
    assert r.get_json()["code"] == "edition_not_image"


# ── 2. L'édition REMPLACE l'original dans la galerie (même média) ─────────

def test_edition_ne_cree_pas_de_nouveau_media(client, make_token, env):
    """MUTANT V1 : la version éditée reste SUR LE MÊME média."""
    headers = _headers(make_token, "ed-same")
    mid = _upload_raw(client, headers, _png((12, 34, 56)), filename="originale")
    avant = _media_count()

    r = _put_edition(client, headers, mid, _png((220, 10, 10)))
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()

    assert body["id"] == mid, "la réponse décrit LE média édité"
    assert _media_count() == avant, "V1 : aucun nouveau média n'est créé"

    # La grille montre toujours UNE seule ligne pour ce média, avec l'édition.
    listing = client.get("/api/media?limit=200", headers=headers).get_json()
    lignes = [it for it in listing["items"] if it["id"] == mid]
    assert len(lignes) == 1
    assert lignes[0]["has_edits"] is True
    assert lignes[0]["has_edition"] is True
    assert all(it["source_media_id"] is None for it in listing["items"])


def test_edition_n_ecrase_jamais_l_original(client, make_token, env):
    """MUTANT V2 : fichier, chemin, taille et nom de l'original sont intacts."""
    headers = _headers(make_token, "ed-orig")
    contenu_original = _png((12, 34, 56))
    mid = _upload_raw(client, headers, contenu_original, filename="originale")
    row_avant = dict(_row(mid))
    sha_original = hashlib.sha256(contenu_original).hexdigest()

    r = _put_edition(client, headers, mid, _png((220, 10, 10)))
    assert r.status_code == 200, r.get_data(as_text=True)

    row_apres = dict(_row(mid))
    for cle in ("final_path", "filename", "ext", "size", "kind",
                "prompt_text", "workflow_json", "source_media_id", "created_at"):
        assert row_apres[cle] == row_avant[cle], f"l'original a été MODIFIÉ : {cle}"

    # Le fichier d'origine sur le storage est intact, octet pour octet.
    sur_storage = env["storage"]._full_path(row_apres["final_path"])
    assert hashlib.sha256(Path(sur_storage).read_bytes()).hexdigest() == sha_original

    # La version éditée vit AILLEURS (dossier edit/ voisin, suffixe _edited).
    edition = _edition_row(mid)
    assert edition is not None
    assert edition["storage_path"] != row_apres["final_path"]
    assert "/edit/" in "/" + edition["storage_path"]
    assert edition["storage_path"].endswith("_edited.png")
    assert _media_json_has_edition(client, headers, mid) is True


def _media_json_has_edition(client, headers, mid):
    listing = client.get("/api/media?limit=200", headers=headers).get_json()
    return [it for it in listing["items"] if it["id"] == mid][0]["has_edition"]


# ── 3. has_edits / thumb_rev / vignette (mutant V3) ───────────────────────

def test_edition_met_a_jour_has_edits_et_thumb_rev(client, make_token, env):
    """MUTANT V3 : sans has_edits/thumb_rev, la vignette resterait périmée."""
    headers = _headers(make_token, "ed-rev")
    mid = _upload_raw(client, headers, _png((12, 34, 56)), filename="vignette")

    avant = _row(mid)
    assert avant["has_edits"] == 0
    assert avant["thumb_rev"] == 0

    # Première vignette = l'ORIGINAL.
    r0 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r0.status_code == 200, r0.get_data(as_text=True)
    etag0 = r0.headers["ETag"]
    thumb0 = r0.data

    r = _put_edition(client, headers, mid, _png((240, 240, 20)))
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    apres = _row(mid)
    assert apres["has_edits"] == 1, "has_edits doit passer à 1"
    assert apres["thumb_rev"] == avant["thumb_rev"] + 1, "thumb_rev doit être incrémenté"
    assert body["thumb_rev"] == apres["thumb_rev"]
    assert body["thumb"].endswith(f"?v={apres['thumb_rev']}")

    # Les trois fichiers du cache LOCAL (128/256/512) ont été retirés.
    for path in media_module._thumb_cache_paths(apres):
        assert not Path(path).exists(), f"vignette périmée encore en cache : {path}"

    # La vignette régénérée vient de la VERSION ÉDITÉE (jaune), pas de l'original.
    r1 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r1.status_code == 200, r1.get_data(as_text=True)
    assert r1.headers["ETag"] != etag0, "l'ETag doit changer après l'édition"
    assert r1.data != thumb0, "la vignette doit refléter la version éditée"
    edition = _edition_row(mid)
    edition_local = str(env["tmp"] / "edition_source.png")
    assert env["storage"].download(edition["storage_path"], edition_local)
    attendu = str(env["tmp"] / "attendue.jpg")
    assert media_module._generate_thumbnail("image", edition_local, attendu, 256)
    assert r1.data == Path(attendu).read_bytes(), (
        "la vignette doit être générée depuis la VERSION ÉDITÉE"
    )


def test_edition_incremente_la_revision_a_chaque_ecriture(client, make_token, env):
    headers = _headers(make_token, "ed-rev2")
    mid = _upload_raw(client, headers, _png())
    assert _put_edition(client, headers, mid, _png((1, 2, 3))).status_code == 200
    assert _edition_row(mid)["rev"] == 1
    assert _put_edition(client, headers, mid, _png((4, 5, 6))).status_code == 200
    assert _edition_row(mid)["rev"] == 2
    assert _row(mid)["thumb_rev"] == 2


def test_edition_changee_d_extension_supprime_l_ancien_fichier(client, make_token, env):
    """``_edited.png`` puis ``_edited.jpg`` : l'ancien fichier ne reste pas orphelin."""
    headers = _headers(make_token, "ed-ext2")
    mid = _upload_raw(client, headers, _png(), filename="double")
    assert _put_edition(client, headers, mid, _png(), ext=".png").status_code == 200
    ancien = _edition_row(mid)["storage_path"]
    assert env["storage"].exists(ancien)

    r = client.put(
        f"/api/media/{mid}/edition",
        data={"ext": ".jpg", "data": (io.BytesIO(_jpeg()), "edite.jpg")},
        headers=headers, content_type="multipart/form-data",
    )
    assert r.status_code == 200, r.get_data(as_text=True)
    nouveau = _edition_row(mid)["storage_path"]
    assert nouveau.endswith("_edited.jpg")
    assert not env["storage"].exists(ancien), "l'ancien fichier édité doit être supprimé"
    assert env["storage"].exists(nouveau)


def test_edition_extension_deduite_du_nom_du_fichier(client, make_token, env):
    """Sans champ ``ext``, l'extension vient du nom du fichier envoyé."""
    headers = _headers(make_token, "ed-ext3")
    mid = _upload_raw(client, headers, _png())
    r = client.put(
        f"/api/media/{mid}/edition",
        data={"data": (io.BytesIO(_png()), "rendu.png")},
        headers=headers, content_type="multipart/form-data",
    )
    assert r.status_code == 200, r.get_data(as_text=True)
    assert _edition_row(mid)["ext"] == ".png"


# ── 4. /preview, /export, /download (mutants V6 / V8) ────────────────────

def test_preview_et_export_servent_la_version_editee(client, make_token, env):
    """MUTANT V8 : /preview et /export doivent partir de la VERSION ÉDITÉE."""
    headers = _headers(make_token, "ed-prev")
    original = _png((12, 34, 56), 64, 48)
    mid = _upload_raw(client, headers, original, filename="apercu")

    # Avant : /preview = l'original.
    avant = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert avant.status_code == 200
    assert avant.data == original

    edite = _png((250, 250, 0), 64, 48)
    assert _put_edition(client, headers, mid, edite).status_code == 200

    # /preview = EXACTEMENT le fichier édité, en 200 no-store.
    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 200, rp.get_data(as_text=True)
    assert "no-store" in rp.headers["Cache-Control"]
    assert rp.data == edite, "V8 : /preview doit servir la version éditée"

    # /export PNG = la version éditée convertie (les pixels sont ceux de l'édition).
    rexp = client.get(f"/api/media/{mid}/export?format=png", headers=headers)
    assert rexp.status_code == 200, rexp.get_data(as_text=True)
    with Image.open(io.BytesIO(rexp.data)) as im:
        assert im.convert("RGB").getpixel((5, 5)) == (250, 250, 0), (
            "V8 : /export doit convertir la version éditée"
        )
    # /export JPG honore bien format/qualité (sortie JPEG depuis la version éditée).
    rjpg = client.get(f"/api/media/{mid}/export?format=jpg&quality=80", headers=headers)
    assert rjpg.status_code == 200, rjpg.get_data(as_text=True)
    with Image.open(io.BytesIO(rjpg.data)) as im:
        assert im.format == "JPEG"
        r, v, b = im.convert("RGB").getpixel((5, 5))
        assert r > 200 and v > 200 and b < 80, "l'export JPG part de la version éditée"


def test_download_reste_l_original(client, make_token, env):
    """MUTANT V6 : /download sert TOUJOURS l'original, octet pour octet."""
    headers = _headers(make_token, "ed-dl")
    original = _png((12, 34, 56), 64, 48)
    mid = _upload_raw(client, headers, original, filename="telechargement")
    assert _put_edition(client, headers, mid, _png((250, 250, 0), 64, 48)).status_code == 200

    rd = client.get(f"/api/media/{mid}/download", headers=headers)
    assert rd.status_code == 200
    assert rd.data == original, "V6 : /download ne doit JAMAIS servir la version éditée"


# ── 5. Réinitialisation (mutants V4 / V5) ─────────────────────────────────

def test_reset_supprime_fichier_et_ligne(client, make_token, env):
    """MUTANTS V4/V5 : le reset supprime le fichier storage ET la ligne."""
    headers = _headers(make_token, "ed-reset")
    original = _png((12, 34, 56), 64, 48)
    mid = _upload_raw(client, headers, original, filename="a-reinitialiser")
    assert _put_edition(client, headers, mid, _png((0, 0, 0), 64, 48)).status_code == 200
    edition = _edition_row(mid)
    assert edition is not None
    chemin = edition["storage_path"]
    assert env["storage"].exists(chemin)
    rev_avant = _row(mid)["thumb_rev"]

    r = client.delete(f"/api/media/{mid}/edition", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()

    assert not env["storage"].exists(chemin), "V4 : le fichier édité doit être supprimé"
    assert _edition_row(mid) is None, "V4 : la ligne media_editions doit être supprimée"
    apres = _row(mid)
    assert apres["has_edits"] == 0, "has_edits doit revenir à 0"
    assert apres["thumb_rev"] == rev_avant + 1, "thumb_rev doit être incrémenté"
    assert body["has_edits"] is False and body["has_edition"] is False
    assert body["id"] == mid
    for path in media_module._thumb_cache_paths(apres):
        assert not Path(path).exists(), f"vignette périmée encore en cache : {path}"

    # Tout est revenu à l'original : vignette, aperçu et téléchargement.
    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 200 and rp.data == original
    rd = client.get(f"/api/media/{mid}/download", headers=headers)
    assert rd.status_code == 200 and rd.data == original
    rt = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert rt.status_code == 200
    attendu = str(env["tmp"] / "thumb_original.jpg")
    src_original = str(env["tmp"] / "source_originale.png")
    assert env["storage"].download(_row(mid)["final_path"], src_original)
    assert media_module._generate_thumbnail("image", src_original, attendu, 256)
    assert rt.data == Path(attendu).read_bytes(), "la vignette doit redevenir celle de l'original"


def test_reset_sans_edition_rend_404(client, make_token, env):
    """MUTANT V5 : pas de bouton mort — le serveur dit qu'il n'y a rien à reset."""
    headers = _headers(make_token, "ed-reset404")
    mid = _upload_raw(client, headers, _png())
    r = client.delete(f"/api/media/{mid}/edition", headers=headers)
    assert r.status_code == 404
    assert r.get_json()["code"] == "edition_absent"


def test_reset_puis_nouvelle_edition(client, make_token, env):
    """Après un reset, une nouvelle édition repart de l'original."""
    headers = _headers(make_token, "ed-reset2")
    mid = _upload_raw(client, headers, _png((12, 34, 56), 64, 48))
    assert _put_edition(client, headers, mid, _png((9, 9, 9), 64, 48)).status_code == 200
    assert client.delete(f"/api/media/{mid}/edition", headers=headers).status_code == 200
    r = _put_edition(client, headers, mid, _png((200, 200, 200), 64, 48))
    assert r.status_code == 200
    assert _edition_row(mid)["rev"] == 1, "la révision repart à 1 après un reset complet"
    assert _row(mid)["has_edits"] == 1


# ── 6. Priorité sur l'édition ``.edt`` (ancien modèle intact) ─────────────

EDT = {"v": 2, "controls": [{"id": "c1", "type": "contrast", "zones": {"all": 1.4}}]}


def test_version_editee_prioritaire_sur_le_edt(client, make_token, env):
    """``/preview`` sert la version éditée AVANT le rendu ``.edt``."""
    headers = _headers(make_token, "ed-prio")
    mid = _upload_raw(client, headers, _png((12, 34, 56), 64, 48))
    r = client.put(f"/api/media/{mid}/edits", json={"edits": EDT}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)

    # Le rendu .edt n'est pas encore prêt : /preview répond 202 « pending ».
    assert client.get(f"/api/media/{mid}/preview", headers=headers).status_code == 202

    edite = _png((20, 220, 20), 64, 48)
    assert _put_edition(client, headers, mid, edite).status_code == 200

    # La version éditée prend la main : 200 avec SON fichier, sans attendre le worker.
    rp = client.get(f"/api/media/{mid}/preview", headers=headers)
    assert rp.status_code == 200, rp.get_data(as_text=True)
    assert rp.data == edite

    # Le ``.edt`` reste en base, intact (aucune régression de l'ancien modèle).
    from routes.helpers import get_db

    conn = get_db()
    try:
        assert conn.execute(
            "SELECT 1 FROM media_edits WHERE media_id = ?", (mid,)
        ).fetchone() is not None
    finally:
        conn.close()

    # Reset de la version éditée : le .edt reprend la main (toujours 202 pending).
    assert client.delete(f"/api/media/{mid}/edition", headers=headers).status_code == 200
    assert client.get(f"/api/media/{mid}/preview", headers=headers).status_code == 202
    assert _row(mid)["has_edits"] == 1, "le .edt restant maintient has_edits à 1"


def test_supprimer_le_edt_ne_perd_pas_la_version_editee(client, make_token, env):
    """DELETE /edits ne doit pas remettre has_edits à 0 si une version éditée existe."""
    headers = _headers(make_token, "ed-prio2")
    mid = _upload_raw(client, headers, _png((12, 34, 56), 64, 48))
    assert client.put(f"/api/media/{mid}/edits", json={"edits": EDT},
                      headers=headers).status_code == 200
    assert _put_edition(client, headers, mid, _png((30, 30, 200), 64, 48)).status_code == 200

    r = client.delete(f"/api/media/{mid}/edits", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.get_json()["has_edits"] is True
    assert _row(mid)["has_edits"] == 1, "la version éditée maintient has_edits à 1"
    assert _edition_row(mid) is not None


# ── 7. Purge ──────────────────────────────────────────────────────────────

def test_purge_supprime_la_version_editee(client, make_token, env):
    headers = _headers(make_token, "ed-purge")
    mid = _upload_raw(client, headers, _png(), filename="a-purger-ed")
    assert _put_edition(client, headers, mid, _png((7, 7, 7))).status_code == 200
    edition = _edition_row(mid)
    chemin = edition["storage_path"]
    assert env["storage"].exists(chemin)

    r = client.delete(f"/api/media/{mid}/purge", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert _row(mid) is None
    assert _edition_row(mid) is None, "la ligne media_editions doit disparaître"
    assert not env["storage"].exists(chemin), "le fichier édité ne doit pas rester orphelin"


# ── 8. Convention de chemin + helper de capacité ──────────────────────────

def test_convention_de_chemin_du_fichier_edite(client, make_token, env):
    """``edit/<base>_edited.<ext>`` dans le dossier du média (comme les masques)."""
    headers = _headers(make_token, "ed-chem")
    mid = _upload_raw(client, headers, _png(), filename="mon-image")
    assert _put_edition(client, headers, mid, _png()).status_code == 200
    row = _row(mid)
    edition = _edition_row(mid)
    dossier = str(Path(row["final_path"]).parent).replace("\\", "/")
    assert edition["storage_path"].startswith(dossier + "/edit/")
    assert Path(edition["storage_path"]).name == "mon-image_edited.png"


def test_capabilities_exposent_toujours_minipaint(client, make_token, env):
    """Le contrat des capacités n'est pas modifié par le modèle de version éditée."""
    headers = _headers(make_token, "ed-caps")
    r = client.get("/api/media/export/capabilities", headers=headers)
    assert r.status_code == 200
    bloc = r.get_json()["minipaint"]
    assert set(bloc) == {"enabled", "url", "lang", "available", "formats"}


# ── 9. MINIATURE PÉRIMÉE : clé de cache VERSIONNÉE (mutants W1 / W2) ───────
#
# Le défaut signalé : après une édition, la MINIATURE restait celle de
# l'original (« si je fais un nouveau calque et que je dessine dedans, le dessin
# n'est pas visible dans la miniature »). Cause racine : la clé du cache local
# était ``sha1("<id>:<final_path>")`` — la MÊME pour l'original et pour toutes
# ses éditions. La fraîcheur reposait donc entièrement sur un ``os.remove``
# silencieux (``contextlib.suppress(OSError)``) : dès qu'il échouait (uid
# différent, volume read-only…), l'ancienne vignette était SERVIE pour tous les
# ``?v=N`` (200 + ETag neuf, octets périmés).

def test_w1_cle_de_cache_de_vignette_porte_la_revision():
    """MUTANT W1 : la clé locale DOIT changer quand ``thumb_rev`` change."""
    row0 = {"id": 42, "final_path": "media/u/pic.png", "user_id": "u",
            "thumb_rev": 0}
    p0 = media_module._thumbnail_cache_path(row0, 256)
    p1 = media_module._thumbnail_cache_path({**row0, "thumb_rev": 1}, 256)
    p1b = media_module._thumbnail_cache_path({**row0, "thumb_rev": 1}, 256)
    p2 = media_module._thumbnail_cache_path({**row0, "thumb_rev": 2}, 256)
    assert p0 != p1, "W1 : la même clé pour l'original et l'édition → vignette périmée servie"
    assert p1 != p2, "W1 : deux révisions doivent désigner deux fichiers"
    assert p1 == p1b, "la clé reste stable pour une révision donnée"
    # Rétro-compatibilité : à la révision 0, le nom HISTORIQUE est conservé
    # (aucun fichier de cache existant n'est orphelin après la mise à jour).
    assert os.path.basename(p0).endswith("_256.jpg")
    assert os.path.basename(p1).endswith("_256_r1.jpg")


def test_w1_purge_en_echec_ne_sert_pas_une_vignette_perimee(
    client, make_token, env, monkeypatch, caplog
):
    """MUTANT W1 + W2 : purge qui ÉCHOUE → loguée ET vignette fraîche servie.

    On rend ``os.remove`` inopérant sur le dossier de cache (comme un volume
    read-only ou un uid différent) : l'ancien code servait alors l'image de
    l'ORIGINAL indéfiniment. Ici, comme la révision fait partie du NOM du
    fichier, un fichier NEUF est écrit et la vignette reflète l'édition.
    """
    import logging

    headers = _headers(make_token, "ed-w1")
    mid = _upload_raw(client, headers, _png((12, 34, 56)), filename="w1")
    r0 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r0.status_code == 200, r0.get_data(as_text=True)
    thumb_original = r0.data

    cache_dir = os.path.join(str(env["tmp"]), "thumbs")
    real_remove = os.remove

    def refuse_remove(path, *a, **kw):
        # Seul le CACHE de vignettes est verrouillé : le reste (temporaires de
        # génération) doit continuer de fonctionner.
        if str(path).startswith(cache_dir):
            raise OSError(30, "Read-only file system", str(path))
        return real_remove(path, *a, **kw)

    monkeypatch.setattr(media_module.os, "remove", refuse_remove)

    with caplog.at_level(logging.WARNING, logger="routes.media"):
        r = _put_edition(client, headers, mid, _png((240, 240, 20)))
    assert r.status_code == 200, r.get_data(as_text=True)
    # Le dossier de cache reste verrouillé (aucune purge possible) : c'est
    # TOUT l'intérêt du test — la vignette doit être fraîche quand même.

    # W2 : l'échec de purge n'est PAS avalé en silence.
    assert "purge du cache de vignette échouée" in caplog.text, (
        "W2 : l'échec de suppression doit être journalisé (contextlib.suppress "
        "rendait la panne totalement muette)"
    )

    # W1 : la vignette suit l'édition malgré la purge en échec.
    r1 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r1.status_code == 200, r1.get_data(as_text=True)
    assert r1.headers["ETag"] != r0.headers["ETag"], "l'ETag doit changer"
    assert r1.data != thumb_original, (
        "W1 : la vignette doit venir de la version ÉDITÉE, pas du cache périmé"
    )
    edition = _edition_row(mid)
    source = str(env["tmp"] / "w1_source.png")
    assert env["storage"].download(edition["storage_path"], source)
    attendu = str(env["tmp"] / "w1_attendue.jpg")
    assert media_module._generate_thumbnail("image", source, attendu, 256)
    assert r1.data == Path(attendu).read_bytes()


def test_filet_de_securite_vignette_anterieure_a_l_edition(client, make_token, env):
    """Filet : un fichier de cache plus ANCIEN que ``updated_at`` est régénéré.

    Défense en profondeur : même si le nom du fichier n'avait pas changé (fichier
    écrit AVANT l'introduction de la révision, ou purge ET nom inchangés), une
    vignette antérieure à la dernière écriture de l'édition n'est jamais servie.
    """
    headers = _headers(make_token, "ed-stale")
    mid = _upload_raw(client, headers, _png((12, 34, 56)), filename="stale")
    assert client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers).status_code == 200
    assert _put_edition(client, headers, mid, _png((240, 240, 20))).status_code == 200
    row = _row(mid)
    # La vignette de la révision courante, écrite MAINTENANT…
    r = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r.status_code == 200
    frais = r.data
    cache_path = media_module._thumbnail_cache_path(row, 256)
    assert Path(cache_path).exists()
    # … redevient PÉRIMÉE si on la vieillit (édition postérieure au fichier).
    os.utime(cache_path, (1, 1))
    r2 = client.get(f"/api/media/{mid}/thumbnail?size=256", headers=headers)
    assert r2.status_code == 200
    assert r2.data == frais
    assert os.path.getmtime(cache_path) > 1, "le fichier local doit avoir été régénéré"


def test_purge_des_vignettes_retire_toutes_les_revisions(client, make_token, env):
    """Le ramasse-miettes couvre TOUTES les révisions, pas seulement la courante."""
    headers = _headers(make_token, "ed-gc")
    mid = _upload_raw(client, headers, _png(), filename="gc")
    row = _row(mid)
    # Dossier de cache de l'utilisateur.
    cache_dir = os.path.dirname(media_module._thumbnail_cache_path(row, 256))
    key = media_module._thumb_cache_key(row)
    os.makedirs(cache_dir, exist_ok=True)
    anciennes = [os.path.join(cache_dir, f"{key}_{size}_r{n}.jpg")
                 for size in media_module.THUMB_SIZES for n in (1, 2)]
    for p in anciennes:
        Path(p).write_bytes(b"\xff\xd8\xff\xe0old")
    # Un temporaire d'écriture en cours ne doit PAS être emporté.
    temp = os.path.join(cache_dir, f"{key}_256_r3.jpg.tmp-abcdef.jpg")
    Path(temp).write_bytes(b"\xff\xd8\xff\xe0tmp")
    media_module._purge_thumb_cache_files(row)
    for p in anciennes:
        assert not Path(p).exists(), f"résidu de révision : {p}"
    assert Path(temp).exists(), "un temporaire d'écriture ne doit jamais être purgé"
