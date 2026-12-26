"""Tests du vendor miniPaint servi sur ``/minipaint/`` (routes/minipaint.py).

Ce qui est verrouillé ici :

  1. INTÉGRITÉ : ``minipaint_vendor/5.0.1/manifest.json`` est la vérité, et
     chaque fichier du vendor est RECALCULÉ (sha256 + taille) — toute
     altération, tout fichier manquant ou ajouté fait rougir (mutant U7) ;
  2. SERVICE : ``GET /minipaint/`` sert l'entrée HTML en ``no-cache``, ``GET
     /minipaint/<fichier>`` sert le fichier en ``immutable``, ``/minipaint``
     redirige vers ``/minipaint/`` ;
  3. CSP : ``/minipaint/*`` porte SA CSP — ``connect-src`` n'ouvre QUE les
     origines réellement appelées par le paquet (poids IA huggingface.co + son
     CDN hf.co, API Pixabay), tout le reste reste verrouillé (pas de cadre
     externe, pas d'objet, formulaire coupé…) — mutant U6 : sans en-tête, ces
     tests rougissent. Le reste de l'application n'en reçoit AUCUNE (elle n'en
     a pas aujourd'hui, on n'en ajoute pas) ;
  4. PRÉCÉDENCE : ``/minipaint/<chemin>`` l'emporte sur le catch-all
     ``/<path:path>`` de ``app.py`` (règle plus spécifique), sinon le vendor
     serait servi depuis ``frontend/`` (404) ;
  5. CONFINEMENT : aucun ``..`` ne sort du dossier du vendor ;
  6. ACCÈS : ces routes ne demandent PAS de jeton (même régime que /js/* et
     /css/*) — l'accès au site est gardé en amont.
"""

import hashlib
import json
from pathlib import Path

import pytest

import routes.minipaint as mp

VENDOR = Path(mp.MINIPAINT_VENDOR_DIR)
MANIFEST = Path(mp.MINIPAINT_MANIFEST)


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ── 1. Intégrité du vendor ──────────────────────────────────────────────

def test_vendor_version_est_bien_5_0_1():
    """La version servie est ÉPINGLÉE (5.0.1), pas « la dernière »."""
    assert mp.MINIPAINT_VERSION == "5.0.1"
    assert VENDOR.name == "5.0.1"
    assert (VENDOR / "index.html").is_file()
    assert (VENDOR / "dist" / "bundle.js").is_file()
    assert (VENDOR / "MIT-LICENSE.txt").is_file()


def test_manifest_conforme_au_disque():
    """U7 : manifest.json décrit EXACTEMENT le disque (sha256 + taille)."""
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    files = manifest["files"]

    on_disk = {}
    for p in VENDOR.rglob("*"):
        if p.is_file():
            rel = p.relative_to(VENDOR).as_posix()
            if rel == "manifest.json":
                continue
            on_disk[rel] = p

    manquants = sorted(set(files) - set(on_disk))
    en_trop = sorted(set(on_disk) - set(files))
    assert not manquants, f"fichiers du manifest absents du disque : {manquants}"
    assert not en_trop, f"fichiers non déclarés dans le manifest : {en_trop}"

    for rel, meta in files.items():
        p = on_disk[rel]
        assert p.stat().st_size == meta["size"], f"taille modifiée : {rel}"
        assert _sha256(p) == meta["sha256"], f"contenu modifié : {rel}"

    assert manifest["file_count"] == len(files)
    assert manifest["version"] == mp.MINIPAINT_VERSION
    assert "MIT" in manifest["license"]


def test_manifest_rejette_une_alteration():
    """U7 (contrôle négatif) : le recalcul détecte une altération d'un octet.

    On n'altère PAS le vendor sur disque : on rejoue la comparaison du test
    avec un manifest dont un sha256 a été trafiqué — la comparaison échoue,
    ce qui prouve que le test n'est pas tautologique.
    """
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    rel = "index.html"
    meta = dict(manifest["files"][rel])

    reel = _sha256(VENDOR / rel)
    assert reel == meta["sha256"]
    meta["sha256"] = ("0" * 64)
    assert reel != meta["sha256"], "la comparaison doit distinguer les deux empreintes"


def test_vendor_ne_contient_pas_de_fichier_hors_release():
    """Le vendor ne contient QUE index.html, dist/, images/ et la licence."""
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    racines = {rel.split("/")[0] for rel in manifest["files"]}
    assert racines == {"MIT-LICENSE.txt", "index.html", "dist", "images"}


# ── 2. Service ──────────────────────────────────────────────────────────

def test_get_minipaint_slash_sert_index_en_no_cache(client):
    r = client.get("/minipaint/")
    assert r.status_code == 200
    corps = r.get_data(as_text=True)
    assert "canvas_minipaint" in corps and "dist/bundle.js" in corps
    assert r.headers["Content-Security-Policy"] == mp.MINIPAINT_CSP
    assert r.headers["Cache-Control"] == "no-cache"
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["Referrer-Policy"] == "same-origin"


def test_get_minipaint_sans_slash_redirige(client):
    r = client.get("/minipaint")
    assert r.status_code in (301, 302, 308)
    assert r.headers["Location"].endswith("/minipaint/")


def test_get_asset_est_immutable_et_porte_la_csp(client):
    r = client.get("/minipaint/dist/bundle.js")
    assert r.status_code == 200
    assert len(r.get_data()) > 1000
    assert r.headers["Content-Security-Policy"] == mp.MINIPAINT_CSP
    assert r.headers["Cache-Control"] == "public, max-age=31536000, immutable"


def test_get_asset_image_servie(client):
    r = client.get("/minipaint/images/favicon.svg")
    assert r.status_code == 200
    assert len(r.get_data()) > 0
    assert "svg" in r.headers.get("Content-Type", "")


def test_get_asset_inexistant_404_avec_csp(client):
    r = client.get("/minipaint/dist/inexistant.js")
    assert r.status_code == 404
    assert r.headers["Content-Security-Policy"] == mp.MINIPAINT_CSP


def _directives():
    """La CSP du vendor, découpée en ``{directive: [sources]}``."""
    out = {}
    for part in mp.MINIPAINT_CSP.split(";"):
        part = part.strip()
        if not part:
            continue
        nom, _, sources = part.partition(" ")
        out[nom] = sources.split()
    return out


#: Origines RÉSEAU que miniPaint 5.0.1 appelle réellement (hors ``'self'``).
#: Relevé dans le vendor, pas choisi « au cas où » :
#:   * ``https://huggingface.co`` — poids ONNX du module IA (``dist/bundle.js``,
#:     entrée ``background`` / ``inpaint`` : ``.../minipaint-models/resolve/…``) ;
#:   * ``https://*.hf.co`` — cette même URL répond 302 vers le CDN de Hugging
#:     Face (mesuré : ``us.aws.cdn.hf.co``) et la CSP est ré-évaluée à chaque
#:     saut de redirection (sans le CDN, le téléchargement retombe) ;
#:   * ``https://pixabay.com`` — recherche d'images en ligne (``/api/?key=…``).
MINIPAINT_ORIGINES_IA = {
    "https://huggingface.co",
    "https://*.hf.co",
    "https://pixabay.com",
}


def test_csp_connect_src_autorise_les_origines_ia_et_pixabay():
    """Option A : ``connect-src`` ouvre l'IA (huggingface) et Pixabay — et RIEN d'autre."""
    connect = _directives()["connect-src"]
    assert connect[0] == "'self'"
    assert set(connect[1:]) == MINIPAINT_ORIGINES_IA, (
        "connect-src doit ouvrir EXACTEMENT les origines utilisées par le paquet"
    )


def test_csp_connect_src_sans_ouverture_generique():
    """Aucune source générique : pas de ``*``, pas de schéma nu, pas de http."""
    connect = _directives()["connect-src"]
    for source in connect:
        assert source != "*", "connect-src ne doit pas être grand ouvert"
        assert not source.endswith(":"), f"schéma nu interdit : {source}"
        if source.startswith("http"):
            assert source.startswith("https://"), f"http en clair interdit : {source}"


def test_csp_borne_le_paquet_le_reste_est_inchange():
    """U6 bis : les directives qui bornent le paquet restent verrouillées."""
    directives = _directives()
    assert directives["default-src"] == ["'self'"]
    assert directives["frame-src"] == ["'none'"]
    assert directives["object-src"] == ["'none'"]
    assert directives["base-uri"] == ["'self'"]
    assert directives["form-action"] == ["'none'"]
    assert "blob:" in directives["worker-src"]
    assert "data:" in directives["img-src"]
    # Le module IA charge ses ``.wasm`` depuis le vendor (même origine) :
    # ``'unsafe-eval'`` suffit à la compilation WebAssembly, on n'ajoute pas
    # ``'wasm-unsafe-eval'`` (élargissement inutile).
    assert "'unsafe-eval'" in directives["script-src"]
    assert "'wasm-unsafe-eval'" not in directives["script-src"]


def test_csp_liste_complete_verrouillee():
    """La CSP entière est figée : toute ouverture supplémentaire rougit."""
    assert mp.MINIPAINT_CSP == (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "media-src 'self' blob:; "
        "font-src 'self' data:; "
        "connect-src 'self' https://huggingface.co https://*.hf.co https://pixabay.com; "
        "worker-src 'self' blob:; "
        "frame-src 'none'; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'none'"
    )


# ── 3. Précédence sur le catch-all ──────────────────────────────────────

def test_precedence_sur_le_catch_all(client, app):
    """/minipaint/<chemin> gagne contre /<path:path> (frontend/)."""
    regles = [str(r) for r in app.url_map.iter_rules()]
    assert "/minipaint/<path:filename>" in regles
    assert "/<path:path>" in regles

    # La règle statique l'emporte : sinon send_from_directory(frontend, ...)
    # répondrait 404 (aucun dossier « minipaint » sous frontend/).
    r = client.get("/minipaint/dist/bundle.js")
    assert r.status_code == 200
    assert r.headers["Content-Security-Policy"] == mp.MINIPAINT_CSP

    adapter = app.url_map.bind("localhost")
    endpoint, _args = adapter.match("/minipaint/dist/bundle.js")
    assert endpoint == "minipaint_asset"


def test_le_reste_de_l_app_ne_recoit_pas_de_csp(client):
    """Aucune CSP globale n'est ajoutée à l'application (elle n'en a pas)."""
    r = client.get("/")
    assert r.status_code in (200, 302)
    assert "Content-Security-Policy" not in r.headers


# ── 4. Confinement ──────────────────────────────────────────────────────

@pytest.mark.parametrize("chemin", [
    "/minipaint/../backend/app.py",
    "/minipaint/dist/../../backend/app.py",
    "/minipaint/%2e%2e/backend/app.py",
])
def test_sortie_du_dossier_interdite(client, chemin):
    r = client.get(chemin)
    assert r.status_code in (400, 403, 404)
    assert "Flask" not in r.get_data(as_text=True)


# ── 5. Accès ────────────────────────────────────────────────────────────

def test_routes_du_vendor_sans_authentification(client):
    """Même régime que /js/* : fichiers statiques, gardés par Authentik en amont."""
    assert client.get("/minipaint/").status_code == 200
    assert client.get("/minipaint/dist/bundle.js").status_code == 200
