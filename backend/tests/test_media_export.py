"""Tests de la route d'EXPORT avec conversion (``routes/media.py::media_export``).

Contrat vérifié — `GET /api/media/<id>/export?format=png|jpg|webp|tiff&quality=1-100` :

  - **Formats** : la liste FERMÉE ``EXPORT_IMAGE_FORMATS`` est la source de
    vérité du vocabulaire d'export (le front y est épinglé par
    ``frontend/js/test_gallery_export.mjs``, et l'union inter-hôtes par
    ``backend/tests/test_export_format_parity_cross_host.py``). Rien d'autre n'est
    accepté : ni ``jpeg``, ni ``tif``, ni un format absent → **400** explicite ;
  - **Fichiers RÉELLEMENT décodables** : on ne se contente pas du code 200, on
    rouvre chaque sortie avec Pillow et on vérifie ``Image.format``, les
    dimensions ET que les pixels sont lisibles ;
  - **Qualité RÉELLEMENT appliquée** (JPEG/WEBP) : deux qualités très différentes
    produisent des octets différents, la basse étant plus légère — un paramètre
    ignoré fait échouer l'assertion. PNG et TIFF (sans perte) IGNORENT la qualité
    sans erreur ;
  - **Cohérence format ↔ type** : une VIDÉO ou un AUDIO n'est pas converti
    (aucune enveloppe de transcodage dans ce dépôt) → **400** ;
  - **Garde propriétaire** : un autre utilisateur reçoit **403** et AUCUN octet
    du média ; propriétaire et admin passent ;
  - **Média absent** → **404** ;
  - **Nom + extension + type MIME** cohérents (``Content-Disposition``) ;
  - **NON-RÉGRESSION** : ``/download`` SANS paramètre est STRICTEMENT inchangé
    (octets identiques à l'original, type MIME d'origine, aucun ``no-store``).

Contrôles NÉGATIFS assumés (mutations qui rendent ces tests rouges) :
  M1 accepter un format inconnu  → ``test_export_unknown_format_400`` ;
  M2 retirer la garde propriétaire → ``test_export_cross_user_forbidden`` ;
  M4 ignorer ``?quality=``        → ``test_export_jpg_quality_applied``.
"""

import contextlib
import io
import os

import pytest
import routes.media as media_module
import storage as storage_module
from PIL import Image
from storage import LocalStorage

# ── Helpers (mêmes conventions que tests/test_media_gallery.py) ───────


def _sweep_export_temps():
    """Supprime les temporaires d'export ``exp_*`` de ``TEMP_DIR``.

    La copie de la SOURCE est retirée dans la requête, mais le fichier
    CONVERTI est supprimé sur ``call_on_close`` — mécanisme hérité de
    ``/download`` que le client de test Flask n'exécute jamais (il n'honore pas
    ``_on_close``). Sans ce balayage, chaque exécution laisserait un fichier
    dans le répertoire temporaire.
    """
    try:
        names = os.listdir(media_module.TEMP_DIR)
    except OSError:
        return
    for name in names:
        if name.startswith("exp_"):
            with contextlib.suppress(OSError):
                os.remove(os.path.join(media_module.TEMP_DIR, name))


@pytest.fixture(autouse=True)
def _isolate_export_temps():
    """Aucun résidu de temporaire d'export entre deux tests."""
    _sweep_export_temps()
    yield
    _sweep_export_temps()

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


def _png_bytes(width=320, height=200, color=(120, 30, 200), mode="RGB"):
    buf = io.BytesIO()
    Image.new(mode, (width, height), color).save(buf, "PNG")
    return buf.getvalue()


def _upload(client, headers, content, *, kind="image", ext=".png",
            filename="clip", subfolder="2025-01-01", prompt="", workflow=""):
    """Init + 1 chunk + complete ; retourne la réponse ``complete``."""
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
    return client.post("/api/media/complete", json={"upload_id": data["upload_id"]},
                       headers=headers)


def _open(data):
    """Ouvre des octets avec Pillow (lecture COMPLÈTE des pixels)."""
    im = Image.open(io.BytesIO(data))
    im.load()
    return im


@pytest.fixture()
def media_storage(tmp_path, monkeypatch):
    """LocalStorage isolé + cache de vignettes isolé (aucune écriture repo)."""
    st = LocalStorage(str(tmp_path / "uploads"))
    monkeypatch.setattr(storage_module, "_storage_instance", st, raising=False)
    monkeypatch.setenv("AIH_THUMB_CACHE_DIR", str(tmp_path / "thumbs"))
    yield st


def _image_media(client, make_token, user_id="exp-user", content=None):
    """Téléverse une image PNG et retourne (headers, media_id, octets source)."""
    headers = _headers(make_token, user_id)
    content = content if content is not None else _png_bytes()
    r = _upload(client, headers, content, kind="image", ext=".png", filename="clip")
    assert r.status_code == 200, r.get_data(as_text=True)
    return headers, r.get_json()["id"], content


# ── 1. Vocabulaire des formats (source de vérité) ──────────────────────

def test_export_format_vocabulary_is_closed():
    """La liste des formats est FERMÉE et ne contient que du Pillow pur.

    Ce test est le pendant backend du test de parité du front : il gèle le
    vocabulaire. Ajouter un format ici sans l'exposer dans l'UI (ou l'inverse)
    doit être un CHOIX, pas une dérive silencieuse (cf. bug WAV/MP3 du pack).
    """
    assert media_module.EXPORT_IMAGE_FORMATS == ("png", "jpg", "webp", "tiff")
    # Les formats à qualité sont un SOUS-ENSEMBLE des formats servis.
    assert set(media_module.EXPORT_QUALITY_FORMATS) <= set(media_module.EXPORT_IMAGE_FORMATS)
    assert set(media_module.EXPORT_QUALITY_FORMATS) == {"jpg", "webp"}
    # TIFF (sans perte, PHASE F) n'entre PAS dans les formats à qualité.
    assert "tiff" not in media_module.EXPORT_QUALITY_FORMATS
    # Chaque format a une extension ET un type MIME servi (jamais
    # application/octet-stream par oubli de table).
    for fmt in media_module.EXPORT_IMAGE_FORMATS:
        ext = media_module._EXPORT_EXT[fmt]
        assert ext == "." + fmt
        assert media_module._MIME_BY_EXT[ext].startswith("image/")


# ── 2. Auth / propriété / absence (contrôles NÉGATIFS) ─────────────────

def test_export_requires_auth(client, media_storage):
    """NEGATIVE : sans token, la route refuse (401) — comme /download."""
    assert client.get("/api/media/1/export?format=png").status_code == 401


def test_export_unknown_id_404(client, make_token, media_storage):
    headers = _headers(make_token, "exp-404")
    resp = client.get("/api/media/999999/export?format=png", headers=headers)
    assert resp.status_code == 404
    assert resp.get_json()["error"]


def test_export_cross_user_forbidden(client, make_token, media_storage):
    """NEGATIVE (M2) : le média d'autrui n'est pas exportable (403, 0 octet).

    Si la garde ``_media_owner_guard`` était retirée de la route, on
    recevrait un 200 avec une image convertie : l'assertion sur le corps
    (aucun octet image) fait échouer ce test.
    """
    headers_a, media_id, _ = _image_media(client, make_token, "exp-owner")
    headers_b = _headers(make_token, "exp-intruder")

    resp = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers_b)
    assert resp.status_code == 403
    # Aucune fuite : la réponse est du JSON, pas une image.
    assert "image/" not in resp.headers.get("Content-Type", "")
    assert resp.get_json()["error"]

    # Le propriétaire, lui, passe.
    ok = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers_a)
    assert ok.status_code == 200


def test_export_allowed_for_admin(client, make_token, media_storage):
    """Un admin peut exporter le média d'autrui (même règle que /download)."""
    _, media_id, _ = _image_media(client, make_token, "exp-other")
    admin = _headers(make_token, "exp-admin", role="admin")
    assert client.get(f"/api/media/{media_id}/export?format=png",
                      headers=admin).status_code == 200


# ── 3. Validation STRICTE du format (M1) ───────────────────────────────

def test_export_missing_format_400(client, make_token, media_storage):
    headers, media_id, _ = _image_media(client, make_token, "exp-nofmt")
    resp = client.get(f"/api/media/{media_id}/export", headers=headers)
    assert resp.status_code == 400
    body = resp.get_json()
    assert body["code"] == "export_format_invalid"
    assert "png" in body["error"] and "webp" in body["error"]
    assert "tiff" in body["error"]
    assert "no-store" in resp.headers.get("Cache-Control", "")


@pytest.mark.parametrize("bad", ["tif", "gif", "jpeg", "MP4", "pngx", "  ", "../png"])
def test_export_unknown_format_400(client, make_token, media_storage, bad):
    """NEGATIVE (M1) : tout format hors liste est refusé en 400 explicite.

    ``jpeg`` ET ``tif`` sont volontairement REFUSÉS : une seule graphie par
    format, sinon la parité UI ↔ backend ne serait plus vérifiable
    mécaniquement (mutant M3 : accepter l'alias ``jpeg`` rend ce test rouge,
    ainsi que la comparaison de vocabulaire et le test inter-hôtes).
    """
    headers, media_id, _ = _image_media(client, make_token, "exp-badfmt")
    resp = client.get(f"/api/media/{media_id}/export?format={bad}", headers=headers)
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "export_format_invalid"


def test_export_format_is_case_insensitive(client, make_token, media_storage):
    """``JPG``/`` WebP `` sont normalisés (trim + minuscules), pas rejetés."""
    headers, media_id, _ = _image_media(client, make_token, "exp-case")
    assert client.get(f"/api/media/{media_id}/export?format=%20JPG%20",
                      headers=headers).status_code == 200
    assert client.get(f"/api/media/{media_id}/export?format=WeBp",
                      headers=headers).status_code == 200


# ── 4. Sorties RÉELLEMENT décodables, dans le bon format ───────────────

@pytest.mark.parametrize("fmt,expected", [("png", "PNG"), ("jpg", "JPEG"),
                                        ("webp", "WEBP"), ("tiff", "TIFF")])
def test_export_produces_decodable_file_of_requested_format(
    client, make_token, media_storage, fmt, expected
):
    """PNG/JPG/WEBP/TIFF : le corps est une IMAGE VALIDE au format demandé.

    On ne croit pas le code 200 : le fichier est réouvert avec Pillow, ses
    pixels sont chargés, et ``Image.format`` doit être celui demandé, aux
    dimensions de l'ORIGINAL (aucun redimensionnement comme une vignette).
    """
    source = _png_bytes(320, 200)
    headers, media_id, _ = _image_media(client, make_token, "exp-fmt", source)

    resp = client.get(f"/api/media/{media_id}/export?format={fmt}", headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)

    data = resp.get_data()
    assert len(data) > 0
    im = _open(data)
    assert im.format == expected
    assert im.size == (320, 200)          # l'ORIGINAL, pas une vignette 512
    # Pixels réellement présents (et pas seulement un en-tête valide).
    assert im.getpixel((0, 0))[:3] != (0, 0, 0) or source != data


# ── 5. Qualité RÉELLEMENT appliquée (M4) ───────────────────────────────

@pytest.mark.parametrize("fmt", ["jpg", "webp"])
def test_export_quality_applied(client, make_token, media_storage, fmt):
    """NEGATIVE (M4) : deux qualités produisent des octets différents.

    Une image BRUITÉE (dégradé) est nécessaire : sur un aplat, JPEG/WEBP
    produisent la même taille à toutes les qualités et le mutant
    « qualité ignorée » passerait inaperçu.
    """
    buf = io.BytesIO()
    noise = Image.new("RGB", (256, 256))
    px = noise.load()
    for y in range(256):
        for x in range(256):
            px[x, y] = ((x * 7 + y * 13) % 256, (x * 31) % 256, (y * 17 + x) % 256)
    noise.save(buf, "PNG")
    headers, media_id, _ = _image_media(client, make_token, "exp-q", buf.getvalue())

    low = client.get(f"/api/media/{media_id}/export?format={fmt}&quality=10", headers=headers)
    high = client.get(f"/api/media/{media_id}/export?format={fmt}&quality=95", headers=headers)
    assert low.status_code == 200 and high.status_code == 200
    assert len(low.get_data()) < len(high.get_data()), (
        f"{fmt} : la qualité n'a aucun effet (tailles {len(low.get_data())} / "
        f"{len(high.get_data())})"
    )
    # Les deux restent décodables et au bon format.
    assert _open(low.get_data()).format == _open(high.get_data()).format


def test_export_quality_default_is_90(client, make_token, media_storage):
    """``?quality`` absent → défaut 90 (octets identiques à ``quality=90``)."""
    headers, media_id, _ = _image_media(client, make_token, "exp-qdef")
    implicit = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers)
    explicit = client.get(f"/api/media/{media_id}/export?format=jpg&quality=90",
                          headers=headers)
    assert implicit.status_code == explicit.status_code == 200
    assert implicit.get_data() == explicit.get_data()


def test_export_png_ignores_quality(client, make_token, media_storage):
    """PNG (sans perte) : ``?quality=`` est IGNORÉ, pas refusé."""
    headers, media_id, _ = _image_media(client, make_token, "exp-pngq")
    plain = client.get(f"/api/media/{media_id}/export?format=png", headers=headers)
    withq = client.get(f"/api/media/{media_id}/export?format=png&quality=5", headers=headers)
    assert plain.status_code == 200 and withq.status_code == 200
    assert _open(withq.get_data()).format == "PNG"
    assert plain.get_data() == withq.get_data()


def test_export_tiff_ignores_quality(client, make_token, media_storage):
    """TIFF (sans perte) : ``?quality=`` est IGNORÉ, pas refusé (précédent PNG).

    Décision PHASE F : TIFF est exporté en LZW, sans perte — la qualité n'y a
    pas plus de sens que pour PNG. Le paramètre est donc accepté puis ignoré
    (octets IDENTIQUES), ce qui évite qu'un client le passant reçoive un 400
    inexplicable. Une qualité INVALIDE reste, elle, un 400 (cf. le test
    ``test_export_quality_invalid_400`` pour jpg — la validation porte sur le
    format, pas sur l'usage).
    """
    headers, media_id, _ = _image_media(client, make_token, "exp-tiffq")
    plain = client.get(f"/api/media/{media_id}/export?format=tiff", headers=headers)
    withq = client.get(f"/api/media/{media_id}/export?format=tiff&quality=5",
                       headers=headers)
    assert plain.status_code == 200 and withq.status_code == 200
    im = _open(withq.get_data())
    assert im.format == "TIFF"
    assert plain.get_data() == withq.get_data()


@pytest.mark.parametrize("bad", ["abc", "0", "101", "-5", "90.5"])
def test_export_quality_invalid_400(client, make_token, media_storage, bad):
    """Qualité non entière ou hors bornes → 400 (jamais de clamp silencieux)."""
    headers, media_id, _ = _image_media(client, make_token, "exp-badq")
    resp = client.get(f"/api/media/{media_id}/export?format=jpg&quality={bad}",
                      headers=headers)
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "export_quality_invalid"


# ── 6. Cohérence format ↔ type de média (400, précédent du pack) ───────

@pytest.mark.parametrize("kind,ext,content", [
    ("video", ".mp4", b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 2048),
    ("audio", ".wav", b"RIFFfake"),
])
@pytest.mark.parametrize("fmt", ["jpg", "tiff"])
def test_export_format_incompatible_with_kind_400(
    client, make_token, media_storage, kind, ext, content, fmt
):
    """NEGATIVE : un format IMAGE sur une vidéo/un audio → 400 explicite.

    Aucune conversion vidéo/audio n'existe dans ce dépôt (pas d'enveloppe de
    transcodage : ffmpeg n'y sert qu'à extraire UNE frame de vignette). Refuser
    en amont est le comportement validé côté pack ComfyUI — jamais un repli
    silencieux qui livrerait un fichier d'un autre format que celui demandé.
    """
    headers = _headers(make_token, f"exp-{kind}")
    r = _upload(client, headers, content, kind=kind, ext=ext, filename=f"clip-{kind}")
    assert r.status_code == 200, r.get_data(as_text=True)
    media_id = r.get_json()["id"]

    resp = client.get(f"/api/media/{media_id}/export?format={fmt}", headers=headers)
    assert resp.status_code == 400
    body = resp.get_json()
    assert body["code"] == "export_format_incompatible"
    assert kind in body["error"]


def test_export_unavailable_without_pillow(client, make_token, media_storage, monkeypatch):
    """Sans Pillow : 503 explicite (jamais un fichier tronqué, jamais un crash)."""
    headers, media_id, _ = _image_media(client, make_token, "exp-nopil")
    monkeypatch.setattr(media_module, "_pillow_available", lambda: False)

    resp = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers)
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "export_unavailable"


def test_export_undecodable_source_500(client, make_token, media_storage):
    """Source illisible → 500 ``generation_failed`` (message clair, pas de crash)."""
    headers = _headers(make_token, "exp-corrupt")
    # Un PNG ANNONCÉ mais dont les octets ne sont pas une image.
    r = _upload(client, headers, b"not-an-image-at-all", kind="image", ext=".png",
                filename="broken")
    assert r.status_code == 200
    media_id = r.get_json()["id"]

    resp = client.get(f"/api/media/{media_id}/export?format=png", headers=headers)
    assert resp.status_code == 500
    assert resp.get_json()["code"] == "generation_failed"


# ── 7. Nom, extension, type MIME de la réponse ──────────────────────────

@pytest.mark.parametrize("fmt,mime", [
    ("png", "image/png"), ("jpg", "image/jpeg"), ("webp", "image/webp"),
    ("tiff", "image/tiff"),
])
def test_export_filename_and_mimetype(client, make_token, media_storage, fmt, mime):
    """Le fichier téléchargé porte le nom d'origine avec la BONNE extension.

    ``clip.png`` exporté en JPG s'appelle ``clip.jpg`` : l'extension du nom
    téléchargé ne peut pas mentir sur le contenu (sinon l'OS ouvrirait le
    fichier avec la mauvaise application).
    """
    headers, media_id, _ = _image_media(client, make_token, "exp-name")
    resp = client.get(f"/api/media/{media_id}/export?format={fmt}", headers=headers)
    assert resp.status_code == 200

    disposition = resp.headers.get("Content-Disposition", "")
    assert "attachment" in disposition
    assert f"clip.{fmt}" in disposition
    assert resp.headers.get("Content-Type", "").startswith(mime)
    assert "no-store" in resp.headers.get("Cache-Control", "")


def test_export_flattens_transparency_on_white(client, make_token, media_storage):
    """PNG transparent → JPG : aplatissement sur BLANC (pas de fond noir).

    ``convert('RGB')`` sans composition donnerait du noir (ou la couleur
    résiduelle du pixel) : le fichier exporté serait illisible sur fond clair.
    """
    buf = io.BytesIO()
    Image.new("RGBA", (64, 64), (0, 0, 0, 0)).save(buf, "PNG")
    headers, media_id, _ = _image_media(client, make_token, "exp-alpha", buf.getvalue())

    resp = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers)
    assert resp.status_code == 200
    im = _open(resp.get_data())
    assert im.format == "JPEG"
    r, g, b = im.getpixel((0, 0))
    assert r > 240 and g > 240 and b > 240, f"fond non blanc : {(r, g, b)}"


# ── 8. Pas de dérivé persisté (compromis documenté) ────────────────────

def test_export_writes_no_derivative_cache(client, make_token, media_storage):
    """Aucun nouveau cache : la conversion ne passe NI par la vignette NI par
    un dossier de dérivés. Elle part de l'ORIGINAL et vit dans ``TEMP_DIR``.

    Compromis assumé : le cache de vignettes plafonne à 512 px et ré-encode en
    JPEG q=82 — l'utiliser pour un export dégraderait le fichier livré. On
    vérifie donc trois choses observables :
      1. la copie LOCALE de la source est retirée DANS la requête ;
      2. le fichier converti vit bien dans ``TEMP_DIR`` (pas dans le cache) ;
      3. rien n'est écrit dans le dossier de cache des vignettes.
    (La suppression du fichier converti est branchée sur ``call_on_close``,
    comme ``/download`` : elle n'est pas observable depuis le client de test.)
    """
    headers, media_id, _ = _image_media(client, make_token, "exp-tmp")

    def _names(prefix):
        try:
            return [n for n in os.listdir(media_module.TEMP_DIR) if n.startswith(prefix)]
        except OSError:
            return []

    resp = client.get(f"/api/media/{media_id}/export?format=webp", headers=headers)
    assert resp.status_code == 200
    assert resp.get_data()
    resp.close()

    # 1. La source téléchargée du storage ne survit pas à la requête.
    assert _names(f"exp_src_{media_id}_") == []
    # 2. La sortie convertie vit dans TEMP_DIR (durée de vie : la réponse).
    assert _names(f"exp_out_{media_id}_")
    # 3. Aucun dérivé dans le cache de vignettes (pas de nouveau cache).
    cache_dir = media_module._thumb_cache_dir()
    assert (os.listdir(cache_dir) if os.path.isdir(cache_dir) else []) == []


# ── 9. NON-RÉGRESSION : /download sans paramètre est STRICTEMENT inchangé ──

def test_download_without_param_is_unchanged(client, make_token, media_storage):
    """``/download`` reste l'ORIGINAL, octet pour octet (contrat existant).

    Cette route est consommée par la visionneuse, l'aperçu vidéo au survol et
    le champ ``url`` de la liste : elle ne doit pas se mettre à convertir quoi
    que ce soit. On vérifie les octets, le type MIME d'origine ET l'absence du
    ``no-store`` propre aux exports (elle a son propre cache/ETag).
    """
    source = _png_bytes(300, 180)
    headers, media_id, _ = _image_media(client, make_token, "exp-dl", source)

    resp = client.get(f"/api/media/{media_id}/download", headers=headers)
    assert resp.status_code == 200
    assert resp.get_data() == source                       # octets IDENTIQUES
    assert resp.headers.get("Content-Type", "").startswith("image/png")
    assert "no-store" not in resp.headers.get("Cache-Control", "")
    # Le même média exporté en JPG donne bien AUTRE CHOSE (la conversion existe).
    exported = client.get(f"/api/media/{media_id}/export?format=jpg", headers=headers)
    assert exported.get_data() != source
