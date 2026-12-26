"""PROJET À CALQUES miniPaint conservé avec la version éditée (sidecar JSON).

Modèle verrouillé ici :

  * le rendu édité (``edit/<base>_edited.<ext>``) est PLAT : sans projet, rouvrir
    l'éditeur repart de l'image aplatie (les calques sont perdus). Le projet
    (``miniPaint.export({type:'JSON'})``) est donc conservé à côté, dans le même
    dossier ``edit/`` : ``edit/<base>_project.json`` (mutant W5) ;
  * ``PUT /api/media/<id>/edition`` accepte une part multipart ``project``
    OPTIONNELLE ; ABSENTE sur une ré-édition, l'ancien projet est EFFACÉ (sinon
    il ne correspondrait plus au rendu) — mutant W6 ;
  * ``GET /api/media/<id>/project`` sert ce JSON en ``Cache-Control: no-store``
    et sous la garde de PROPRIÉTÉ (mutant W8) ; 404 ``project_absent`` sinon ;
  * ``DELETE /api/media/<id>/edition`` ET la purge définitive effacent AUSSI le
    fichier projet (mutant W7) ;
  * le plafond est DÉDIÉ (``AIH_EDITION_PROJECT_MAX``, 64 Mio par défaut) et
    refuse en 413 ``edition_project_too_large`` (mutant W10) ;
  * un projet illisible (JSON sans tableau ``layers``) est refusé en 400
    ``edition_project_invalid`` — miniPaint 5.0.1 refuserait de l'ouvrir ;
  * l'ORIGINAL du média reste intact (jamais écrasé, ``/download`` inchangé).
"""

import io
import json
import os
from pathlib import Path

import media_render
import pytest
import routes.media as media_module
import storage as storage_module
from PIL import Image
from storage import LocalStorage

# ── Helpers (mêmes conventions que test_media_edition.py) ──────────────────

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


def _png(color=(10, 20, 30), w=64, h=48):
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return buf.getvalue()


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


def _project_doc(**extra):
    """Projet miniPaint minimal mais RÉEL (mêmes clés que l'export 5.0.1)."""
    doc = {
        "info": {"width": 64, "height": 48, "about": "miniPaint", "version": "5.0.1",
                 "layer_active": 2, "guides": {}},
        "user_fonts": {},
        "layers": [
            {"id": 1, "name": "Calque 1", "type": "image", "width": 64, "height": 48,
             "width_original": 64, "height_original": 48, "opacity": 100, "visible": 1},
            {"id": 2, "name": "Nouveau calque", "type": "image", "width": 64, "height": 48,
             "width_original": 64, "height_original": 48, "opacity": 100, "visible": 1},
        ],
        "data": [],
    }
    doc.update(extra)
    return doc


def _project_bytes(**extra):
    return json.dumps(_project_doc(**extra)).encode("utf-8")


def _put_edition(client, headers, mid, content, *, ext=".dummy", project=None):
    """PUT /edition avec (ou sans) la part « project »."""
    data = {"ext": ".png", "data": (io.BytesIO(content), "edite.png")}
    if project is not None:
        data["project"] = (io.BytesIO(project), "projet.json")
    return client.put(
        f"/api/media/{mid}/edition",
        data=data,
        headers=headers,
        content_type="multipart/form-data",
    )


def _get_project(client, headers, mid):
    return client.get(f"/api/media/{mid}/project", headers=headers)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """Storage local isolé + caches isolés, worker de rendu neutralisé."""
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    monkeypatch.setenv("AIH_EDITED_CACHE_DIR", str(tmp_path / "edited"))
    monkeypatch.setattr(media_render, "dispatch_job", lambda job: None)
    media_render._STATES.clear()
    yield {"storage": st, "tmp": tmp_path}


# ── 1. Le projet est ÉCRIT à côté du rendu (mutant W5) ────────────────────

def test_w5_le_projet_est_ecrit_a_cote_du_rendu(client, make_token, env):
    """MUTANT W5 : sans écriture du projet, la réouverture repart de l'aplat."""
    headers = _headers(make_token, "proj-w5")
    mid = _upload_raw(client, headers, _png(), filename="calques")
    doc = _project_bytes()
    r = _put_edition(client, headers, mid, _png((240, 240, 20)), project=doc)
    assert r.status_code == 200, r.get_data(as_text=True)

    edition = _edition_row(mid)
    assert edition is not None
    # Le fichier édité reste un rendu PLAT, à côté du projet.
    assert edition["storage_path"].endswith("_edited.png")
    assert edition["project_path"] == edition["storage_path"].replace(
        "_edited.png", "_project.json")
    assert "/edit/" in "/" + edition["project_path"]
    assert edition["project_bytes"] == len(doc)

    # Le sidecar EXISTE sur le storage, octet pour octet.
    assert env["storage"].exists(edition["project_path"])
    local = str(env["tmp"] / "projet_relu.json")
    assert env["storage"].download(edition["project_path"], local)
    assert Path(local).read_bytes() == doc

    # L'API expose l'existence du projet (l'UI n'a pas à sonder en 404).
    body = r.get_json()
    assert body["has_project"] is True
    assert body["has_edition"] is True

    # GET /project le sert tel quel.
    rp = _get_project(client, headers, mid)
    assert rp.status_code == 200, rp.get_data(as_text=True)
    assert rp.data == doc
    assert json.loads(rp.data.decode("utf-8"))["layers"][1]["name"] == "Nouveau calque"

    # L'ORIGINAL n'a jamais été touché.
    assert env["storage"].download(_row(mid)["final_path"], local)
    assert Path(local).read_bytes() == _png()


def test_w8_get_project_no_store_et_garde_de_propriete(client, make_token, env):
    """MUTANT W8 : ``no-store`` + garde de propriété, jamais 200 pour autrui."""
    headers = _headers(make_token, "proj-w8")
    autres = _headers(make_token, "proj-autre")
    mid = _upload_raw(client, headers, _png(), filename="prive")
    assert _put_edition(client, headers, mid, _png(), project=_project_bytes()).status_code == 200

    r = _get_project(client, headers, mid)
    assert r.status_code == 200, r.get_data(as_text=True)
    # W8 (a) : jamais mis en cache (donnée utilisateur, comme /preview).
    assert "no-store" in r.headers.get("Cache-Control", "")
    assert r.headers.get("Content-Type", "").startswith("application/json")

    # W8 (b) : un autre utilisateur n'y accède pas.
    r2 = _get_project(client, autres, mid)
    assert r2.status_code in (403, 404), r2.get_data(as_text=True)
    assert r2.data != _project_bytes(), "aucun octet du projet ne fuit"

    # W8 (c) : sans authentification, refus net.
    r3 = client.get(f"/api/media/{mid}/project")
    assert r3.status_code == 401

    # Absence de projet : 404 explicite ET non cachée (aucun 200 vide).
    mid2 = _upload_raw(client, headers, _png(), filename="sans-projet")
    r4 = _get_project(client, headers, mid2)
    assert r4.status_code == 404, r4.get_data(as_text=True)
    assert r4.get_json()["code"] == "project_absent"
    assert "no-store" in r4.headers.get("Cache-Control", "")

    # Version éditée SANS projet : même 404 (pas de fichier fantôme).
    assert _put_edition(client, headers, mid2, _png()).status_code == 200
    r5 = _get_project(client, headers, mid2)
    assert r5.status_code == 404
    assert r5.get_json()["code"] == "project_absent"


# ── 2. Ré-édition : le projet absent EFFACE l'ancien (mutant W6) ──────────

def test_w6_re_edition_sans_projet_efface_l_ancien(client, make_token, env):
    """MUTANT W6 : un ancien projet survivrait à un rendu qui ne lui correspond plus."""
    headers = _headers(make_token, "proj-w6")
    mid = _upload_raw(client, headers, _png(), filename="re-edition")
    assert _put_edition(client, headers, mid, _png((1, 2, 3)),
                        project=_project_bytes()).status_code == 200
    edition = _edition_row(mid)
    chemin = edition["project_path"]
    assert env["storage"].exists(chemin)
    assert _get_project(client, headers, mid).status_code == 200

    # Ré-édition SANS part « project » → l'ancien projet ne doit pas rester.
    r = _put_edition(client, headers, mid, _png((9, 9, 9)))
    assert r.status_code == 200, r.get_data(as_text=True)
    apres = _edition_row(mid)
    assert apres["project_path"] == "", "W6 : la colonne doit être vidée"
    assert apres["project_bytes"] == 0
    assert not env["storage"].exists(chemin), "W6 : le fichier projet doit être effacé"
    assert r.get_json()["has_project"] is False
    assert _get_project(client, headers, mid).status_code == 404
    # Le rendu édité, lui, est bien le nouveau.
    assert apres["rev"] == 2 and apres["storage_path"].endswith("_edited.png")


def test_re_edition_avec_projet_remplace_le_contenu(client, make_token, env):
    """Ré-écrire le projet ne laisse aucun orphelin et sert la nouvelle version."""
    headers = _headers(make_token, "proj-remplace")
    mid = _upload_raw(client, headers, _png(), filename="remplace")
    assert _put_edition(client, headers, mid, _png(), project=_project_bytes()).status_code == 200
    nouveau = _project_bytes()
    assert _put_edition(client, headers, mid, _png((5, 5, 5)), project=nouveau).status_code == 200
    edition = _edition_row(mid)
    assert edition["rev"] == 2
    assert edition["project_bytes"] == len(nouveau)
    r = _get_project(client, headers, mid)
    assert r.status_code == 200 and r.data == nouveau
    # Un seul projet dans le dossier edit/ du média (pas d'accumulation).
    dossier = os.path.dirname(edition["project_path"])
    noms = [n for n in env["storage"].list_dir(dossier) if n.endswith("_project.json")]
    assert nomes_uniques(noms, "remplace_project.json"), noms


def nomes_uniques(noms, attendu):
    """Le dossier ne contient QUE le projet attendu (aucun orphelin)."""
    return [os.path.basename(n) for n in noms] == [attendu]


# ── 3. Suppression : reset ET purge emportent le projet (mutant W7) ───────

def test_w7_reset_supprime_le_projet(client, make_token, env):
    """MUTANT W7 : « Réinitialiser » doit effacer le projet AUSSI."""
    headers = _headers(make_token, "proj-w7")
    mid = _upload_raw(client, headers, _png(), filename="reset-projet")
    assert _put_edition(client, headers, mid, _png(), project=_project_bytes()).status_code == 200
    edition = _edition_row(mid)
    projet = edition["project_path"]
    rendu = edition["storage_path"]
    assert env["storage"].exists(projet) and env["storage"].exists(rendu)

    r = client.delete(f"/api/media/{mid}/edition", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert not env["storage"].exists(rendu), "le rendu édité est supprimé"
    assert not env["storage"].exists(projet), "W7 : le projet à calques doit l'être aussi"
    assert _edition_row(mid) is None
    assert r.get_json()["has_project"] is False
    assert _get_project(client, headers, mid).status_code == 404


def test_w7_purge_definitive_supprime_le_projet(client, make_token, env):
    """MUTANT W7 : la purge du média n'a aucun orphelin de projet."""
    headers = _headers(make_token, "proj-purge")
    mid = _upload_raw(client, headers, _png(), filename="purge-projet")
    assert _put_edition(client, headers, mid, _png(), project=_project_bytes()).status_code == 200
    edition = _edition_row(mid)
    projet = edition["project_path"]
    assert env["storage"].exists(projet)

    r = client.delete(f"/api/media/{mid}/purge", headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert not env["storage"].exists(projet), "W7 : la purge doit effacer le projet"
    assert _edition_row(mid) is None


# ── 4. Validations : 413 dédié (W10), 400 projet illisible ────────────────

def test_w10_plafond_projet_dedie(client, make_token, env, monkeypatch):
    """MUTANT W10 : le plafond projet est DÉDIÉ et refusé en 413 explicite."""
    headers = _headers(make_token, "proj-w10")
    mid = _upload_raw(client, headers, _png(), filename="plafond")
    # Plafond réduit pour le test (le défaut est 64 Mio).
    monkeypatch.setenv("AIH_EDITION_PROJECT_MAX", "1024")
    assert media_module._get_edition_project_max() == 1024

    trop_gros = _project_bytes() + b" " * 2048
    assert len(trop_gros) > 1024
    r = _put_edition(client, headers, mid, _png(), project=trop_gros)
    assert r.status_code == 413, r.get_data(as_text=True)
    body = r.get_json()
    assert body["code"] == "edition_project_too_large"
    assert "trop volumineux" in body["error"], body["error"]

    # Refus AVANT toute écriture : ni rendu, ni projet, ni ligne.
    assert _edition_row(mid) is None
    assert _row(mid)["has_edits"] == 0
    assert _get_project(client, headers, mid).status_code == 404

    # Sous le plafond, la même requête passe.
    monkeypatch.setenv("AIH_EDITION_PROJECT_MAX", str(1024 * 1024))
    r2 = _put_edition(client, headers, mid, _png(), project=_project_bytes())
    assert r2.status_code == 200, r2.get_data(as_text=True)
    assert r2.get_json()["has_project"] is True

    # Défaut : 64 Mio (un projet de calques ≈ 1,33 × pixels × nb de calques).
    monkeypatch.delenv("AIH_EDITION_PROJECT_MAX", raising=False)
    assert media_module._get_edition_project_max() == 64 * 1024 * 1024
    # Valeur illisible → défaut (jamais de plafond nul qui refuserait tout).
    monkeypatch.setenv("AIH_EDITION_PROJECT_MAX", "beaucoup")
    assert media_module._get_edition_project_max() == 64 * 1024 * 1024
    monkeypatch.setenv("AIH_EDITION_PROJECT_MAX", "-5")
    assert media_module._get_edition_project_max() == 64 * 1024 * 1024


def test_projet_illisible_refuse_sans_toucher_a_l_existant(client, make_token, env):
    """Un « project » qui n'est pas un projet miniPaint est refusé en 400."""
    headers = _headers(make_token, "proj-invalide")
    mid = _upload_raw(client, headers, _png(), filename="invalide")
    # Une version éditée AVEC projet valide existe déjà.
    assert _put_edition(client, headers, mid, _png((7, 7, 7)),
                        project=_project_bytes()).status_code == 200
    avant = _edition_row(mid)

    for mauvais in (b"{}", b'{"layers": "pas une liste"}', b"pas du json du tout",
                    b'{"info": {"width": 10}}'):
        r = _put_edition(client, headers, mid, _png((8, 8, 8)), project=mauvais)
        assert r.status_code == 400, (mauvais, r.get_data(as_text=True))
        body = r.get_json()
        assert body["code"] == "edition_project_invalid", body
        assert "layers" in body["error"], body["error"]

    # Rien n'a bougé : même révision, même projet, même rendu.
    apres = _edition_row(mid)
    assert apres["rev"] == avant["rev"]
    assert apres["project_path"] == avant["project_path"]
    assert apres["project_bytes"] == avant["project_bytes"]
    assert _get_project(client, headers, mid).data == _project_bytes()


def test_projet_absent_reste_facultatif(client, make_token, env):
    """Sans part « project », le PUT garde son contrat historique."""
    headers = _headers(make_token, "proj-facultatif")
    mid = _upload_raw(client, headers, _png(), filename="facultatif")
    r = _put_edition(client, headers, mid, _png((3, 3, 3)))
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    assert body["has_edition"] is True
    assert body["has_project"] is False
    edition = _edition_row(mid)
    assert edition["project_path"] == "" and edition["project_bytes"] == 0
    assert _get_project(client, headers, mid).status_code == 404


# ── 5. Schéma : migration idempotente ────────────────────────────────────

def test_migration_colonnes_projet_idempotente():
    """Les 2 colonnes existent et la migration peut être rejouée sans erreur."""
    from db.init import _migrate_media_editions
    from routes.helpers import get_db

    conn = get_db()
    try:
        cols = [r[1] for r in conn.execute("PRAGMA table_info(media_editions)").fetchall()]
        assert "project_path" in cols and "project_bytes" in cols, cols
        # Rejouer la migration ne change rien (aucune erreur, aucun doublon).
        _migrate_media_editions(conn)
        _migrate_media_editions(conn)
        cols2 = [r[1] for r in conn.execute("PRAGMA table_info(media_editions)").fetchall()]
        assert cols2 == cols
    finally:
        conn.close()


def test_w5_poids_mesure_d_un_projet_de_test(client, make_token, env):
    """Poids RÉEL mesuré d'un projet de calques (pour dimensionner le plafond).

    Un projet miniPaint stocke les pixels de chaque calque en PNG base64 : le
    poids suit ``≈ 1,33 × pixels × nombre de calques`` (données d'image), d'où
    un plafond dédié (64 Mio) indépendant de celui des médias.
    """
    headers = _headers(make_token, "proj-poids")
    mid = _upload_raw(client, headers, _png(), filename="poids")
    # 3 calques de 512×512 (image réellement encodée en base64 PNG).
    calques = []
    for n in range(3):
        buf = io.BytesIO()
        Image.new("RGB", (512, 512), (n * 40, 20, 30)).save(buf, "PNG")
        import base64
        data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
        calques.append({
            "id": n + 1, "name": f"Calque {n + 1}", "type": "image",
            "width": 512, "height": 512, "width_original": 512, "height_original": 512,
        })
        calques[-1]["data_url"] = data_url
    doc = json.dumps({
        "info": {"width": 512, "height": 512, "version": "5.0.1", "layer_active": 3},
        "user_fonts": {}, "layers": calques,
        "data": [{"id": c["id"], "data": c["data_url"]} for c in calques],
    }).encode("utf-8")
    r = _put_edition(client, headers, mid, _png(), project=doc)
    assert r.status_code == 200, r.get_data(as_text=True)
    edition = _edition_row(mid)
    assert edition["project_bytes"] == len(doc)
    # Ordre de grandeur vérifié : quelques Ko pour 3 calques unis (PNG compressé),
    # très loin des 64 Mio du plafond.
    assert len(doc) < 64 * 1024 * 1024


def test_invalidation_vignette_ne_casse_jamais_la_requete(client, make_token, env, monkeypatch, caplog):
    """Une panne de purge NON-OS ne doit ni casser la requête ni rester muette."""
    import logging

    headers = _headers(make_token, "proj-inval")
    mid = _upload_raw(client, headers, _png(), filename="inval")

    def boum(row):
        raise RuntimeError("panne simulée du ramasse-miettes")

    monkeypatch.setattr(media_module, "_purge_thumb_cache_files", boum)
    with caplog.at_level(logging.WARNING, logger="routes.media"):
        r = _put_edition(client, headers, mid, _png((6, 6, 6)), project=_project_bytes())
    # La requête aboutit malgré la panne (un cache n'est pas une donnée).
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.get_json()["has_project"] is True
    # … et la panne est TRACÉE (jamais `contextlib.suppress`).
    assert "invalidation du cache de vignette échouée" in caplog.text, caplog.text
