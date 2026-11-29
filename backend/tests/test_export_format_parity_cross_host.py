"""Parité INTER-HÔTES des formats d'export (PHASE F — alignement des deux hôtes).

POURQUOI CE TEST EXISTE : deux produits, deux dépôts, un même utilisateur.
L'app web (``/projects/AI-Helper``) exportait ``png/jpg/webp`` ; le pack ComfyUI
(``/projects/ComfyUI-AI-Helper``) exportait ``png/jpg/tiff``. Chacun vérifiait sa
propre parité interne (``frontend/js/test_gallery_export.mjs`` côté web,
``tests/test_export_audio_formats.py`` côté pack) — mais RIEN ne comparait les
deux hôtes : un format ajouté d'un côté seulement restait invisible des deux
suites. C'est exactement la dérive qui avait produit le bug WAV/MP3 du pack.

FORME RETENUE : un TABLEAU D'ÉCARTS DÉCLARÉS (``DECLARED_FORMATS``), pas une
égalité stricte implicite. Chaque source lue (5 au total) doit être ÉGALE à la
liste déclarée pour son (type, hôte). Un format en trop ou manquant est un
**échec NOMMÉ** (« ÉCART NON DÉCLARÉ — … »), jamais un commentaire : ajouter
``avif`` à une seule whitelist, ou retirer ``webp`` de la seule UI du pack, casse
ce fichier en citant le dépôt, le fichier et le format fautif.

POURQUOI ICI (côté WEB) et pas côté pack : le dépôt web est le point d'entrée du
développement (suite légère, venv unique, ``pytest backend/tests``), et sa suite
front lisait DÉJÀ ses propres sources par regex ; la lecture du dépôt voisin y est
un simple chemin relatif. Le test ne charge NI ComfyUI NI le backend du pack (le
harnais de stubs serait nécessaire) : il lit TROIS FICHIERS DE TEXTE et compare
des vocabulaires.

LIMITE ASSUMÉE : si le dépôt voisin est absent (CI mono-dépôt, archive), les
assertions inter-hôtes sont ``skip`` (raison explicite) et seule la moitié web
reste vérifiée. Le dépôt ABSENT ne casse donc pas la suite — mais il ne la
protège pas non plus : c'est le prix d'un test inter-dépôts. Les parités INTERNES
(UI ↔ backend de chaque hôte) restent, elles, toujours actives.
"""

import re
from pathlib import Path

import pytest

import routes.media as media_module

# ── Emplacements ──────────────────────────────────────────────────────
WEB_ROOT = Path(__file__).resolve().parents[2]           # /projects/AI-Helper
PACK_ROOT = WEB_ROOT.parent / "ComfyUI-AI-Helper"        # dépôt VOISIN
PACK_EXPORT_ROUTES = PACK_ROOT / "holaf_image_viewer_backend" / "routes" / "export_routes.py"
PACK_UI_ACTIONS = PACK_ROOT / "js" / "image_viewer" / "image_viewer_actions.js"
WEB_MEDIA_PY = WEB_ROOT / "backend" / "routes" / "media.py"
WEB_APP_GALLERY = WEB_ROOT / "frontend" / "js" / "app-gallery.js"
WEB_INDEX_HTML = WEB_ROOT / "frontend" / "index.html"

# ── VOCABULAIRE DÉCLARÉ (la seule source d'écarts autorisés) ─────────
# (type, hôte) → tuple EXACT de formats proposés ET acceptés, dans l'ordre d'UI.
DECLARED_FORMATS = {
    ("image", "web"): ("png", "jpg", "webp", "tiff"),
    ("image", "pack"): ("png", "jpg", "webp", "tiff"),
    ("video", "pack"): ("mp4", "gif"),
    ("audio", "pack"): ("wav", "mp3"),
    # ÉCARTS DÉCLARÉS (asymétries assumées, jamais silencieuses) :
    # le web ne transcode NI vidéo NI audio (aucune enveloppe ffmpeg : elle n'y
    # sert qu'à extraire UNE frame de vignette). Sa route ``/export`` répond 400
    # pour ces types et son UI n'offre donc aucun format vidéo/audio : la liste
    # vide EST la déclaration, pas un oubli.
    ("video", "web"): (),
    ("audio", "web"): (),
}

PACK_PRESENT = PACK_EXPORT_ROUTES.is_file() and PACK_UI_ACTIONS.is_file()
requires_pack = pytest.mark.skipif(
    not PACK_PRESENT,
    reason=(
        "dépôt ComfyUI-AI-Helper absent (%s) : la moitié inter-hôtes de la parité "
        "n'est pas vérifiable — les parités internes de chaque hôte restent "
        "couvertes par leurs propres suites" % PACK_ROOT
    ),
)


# ── Lecture de sources (aucun import des modules de l'autre dépôt) ────

def _read(path):
    assert path.is_file(), f"fichier attendu introuvable : {path}"
    return path.read_text(encoding="utf-8")


def _py_tuple(source, name):
    """Tuple Python ``NAME = ("a", 'b')`` → ['a', 'b'] (les deux graphies)."""
    match = re.search(rf'^{name}\s*=\s*\((.*?)\)', source, re.M | re.S)
    assert match, f"{name} introuvable (le vocabulaire d'export a-t-il été renommé ?)"
    values = re.findall(r"[\"']([a-z0-9]+)[\"']", match.group(1))
    assert values, f"{name} est vide : aucun format d'export déclaré"
    return values


def _js_array(source, var_name):
    """Tableau JS ``var NAME = ['a', 'b'];`` → ['a', 'b']."""
    match = re.search(rf"var {var_name} = \[(.*?)\];", source, re.S)
    assert match, f"{var_name} introuvable dans la source JS"
    values = re.findall(r"'([a-z0-9]+)'", match.group(1))
    assert values, f"{var_name} est vide"
    return values


def _js_object_keys(source, var_name):
    """Clés d'un objet JS ``var NAME = { a: 'A', b: 'B' };``."""
    match = re.search(rf"var {var_name} = \{{(.*?)\}};", source, re.S)
    assert match, f"{var_name} introuvable dans la source JS"
    return re.findall(r"([a-z0-9]+)\s*:", match.group(1))


def _html_select_values(source, select_id):
    """Valeurs des <option> d'un <select id="…"> (chaîne vide = « Original »)."""
    match = re.search(
        rf'<select id="{select_id}"[\s\S]*?</select>', source
    )
    assert match, f'<select id="{select_id}"> introuvable'
    return re.findall(r'<option value="([a-z0-9]*)"', match.group(0))


def _pack_ui_radio_group(source, condition):
    """Radios ``export-format`` du groupe conditionnel ``if (<condition>)``."""
    match = re.search(rf"if \({condition}\) \{{(.*?)\n    \}}", source, re.S)
    assert match, f"groupe de radios « {condition} » introuvable dans le dialogue d'export"
    return re.findall(r'name="export-format"\s+value="([a-z0-9]+)"', match.group(1))


# ── Comparaison NOMMÉE (un écart = un échec qui dit QUI et QUOI) ──────

def _assert_declared(label, actual, expected):
    extra = [fmt for fmt in actual if fmt not in expected]
    missing = [fmt for fmt in expected if fmt not in actual]
    assert not extra and not missing, (
        f"ÉCART NON DÉCLARÉ — {label} : "
        f"en trop {extra} / manquants {missing} "
        f"(déclaré pour cette source : {list(expected)})"
    )


def _assert_no_duplicates(label, values):
    assert len(values) == len(set(values)), f"{label} : format dupliqué dans {values}"


# ── 1. Moitié WEB (toujours vérifiée, même sans le dépôt voisin) ──────

def test_web_backend_image_formats_are_the_declared_union():
    """``EXPORT_IMAGE_FORMATS`` du backend web == union déclarée (ordre compris)."""
    declared = DECLARED_FORMATS[("image", "web")]
    source = _read(WEB_MEDIA_PY)
    actual = _py_tuple(source, "EXPORT_IMAGE_FORMATS")
    _assert_no_duplicates("backend web", actual)
    _assert_declared("backend web — EXPORT_IMAGE_FORMATS", actual, declared)
    # La constante RÉELLEMENT importée doit être la même que le texte lu.
    assert tuple(actual) == media_module.EXPORT_IMAGE_FORMATS
    # Qualité : seulement les formats AVEC perte (ni PNG ni TIFF).
    quality = _py_tuple(source, "EXPORT_QUALITY_FORMATS")
    assert quality == ["jpg", "webp"], (
        f"formats à qualité du backend web = {quality} (attendu ['jpg', 'webp'])"
    )
    assert set(quality) <= set(declared)


def test_web_front_lists_match_the_web_backend():
    """app-gallery.js + <option> de index.html == union déclarée (2 sens)."""
    declared = DECLARED_FORMATS[("image", "web")]
    gallery = _read(WEB_APP_GALLERY)

    formats = _js_array(gallery, "GALLERY_EXPORT_FORMATS")
    _assert_no_duplicates("front web", formats)
    _assert_declared("front web — GALLERY_EXPORT_FORMATS", formats, declared)

    labels = _js_object_keys(gallery, "GALLERY_EXPORT_FORMAT_LABELS")
    _assert_declared("front web — GALLERY_EXPORT_FORMAT_LABELS", labels, declared)

    quality = _js_array(gallery, "GALLERY_EXPORT_QUALITY_FORMATS")
    assert quality == ["jpg", "webp"], (
        f"formats à qualité du front web = {quality} (attendu ['jpg', 'web'])"
    )

    options = _html_select_values(_read(WEB_INDEX_HTML), "gallery-export-format")
    assert options.count("") == 1, "exactement une option « Original » (valeur vide)"
    _assert_declared(
        "index.html — <option> de #gallery-export-format",
        [value for value in options if value],
        declared,
    )


def test_no_host_accepts_the_jpeg_alias():
    """« Une seule graphie par format » : ni ``jpeg`` ni ``tif`` nulle part.

    Garde STRUCTURELLE (mutant M3) : si ``_export_format_error`` se mettait à
    normaliser ``jpeg`` → ``jpg`` (ou ``tif`` → ``tiff``), la parité UI ↔ backend
    cesserait d'être mécaniquement vérifiable. Le test ne lit pas seulement les
    listes : il lit le corps du validateur.
    """
    source = _read(WEB_MEDIA_PY)
    match = re.search(
        r"def _export_format_error\(raw\):(.*?)\ndef ", source, re.S
    )
    assert match, "_export_format_error introuvable dans backend/routes/media.py"
    body = match.group(1)
    for alias in ("jpeg", "tif"):
        assert f'"{alias}"' not in body and f"'{alias}'" not in body, (
            f"alias '{alias}' accepté par le validateur d'export web : "
            "une seule graphie par format est la règle (sinon mutation non détectable)"
        )
    formats = _py_tuple(source, "EXPORT_IMAGE_FORMATS")
    for alias in ("jpeg", "tif"):
        assert alias not in formats, f"alias '{alias}' présent dans EXPORT_IMAGE_FORMATS"


# ── 2. Moitié PACK (skip explicite si le dépôt voisin est absent) ─────

@requires_pack
def test_pack_backend_image_formats_are_the_declared_union():
    """``EXPORT_IMAGE_FORMATS`` du pack == union déclarée (ordre compris)."""
    declared = DECLARED_FORMATS[("image", "pack")]
    source = _read(PACK_EXPORT_ROUTES)

    image = _py_tuple(source, "EXPORT_IMAGE_FORMATS")
    _assert_no_duplicates("backend pack", image)
    _assert_declared("backend pack — EXPORT_IMAGE_FORMATS", image, declared)

    video = _py_tuple(source, "EXPORT_VIDEO_FORMATS")
    _assert_declared("backend pack — EXPORT_VIDEO_FORMATS", video,
                     DECLARED_FORMATS[("video", "pack")])
    audio = _py_tuple(source, "EXPORT_AUDIO_FORMATS")
    _assert_declared("backend pack — EXPORT_AUDIO_FORMATS", audio,
                     DECLARED_FORMATS[("audio", "pack")])


@requires_pack
def test_pack_ui_radio_groups_match_the_declared_union():
    """Les radios du dialogue d'export du pack == union déclarée, groupe par groupe."""
    source = _read(PACK_UI_ACTIONS)
    for condition, key in (
        ("hasImage", ("image", "pack")),
        ("hasVideo", ("video", "pack")),
        ("hasAudio", ("audio", "pack")),
    ):
        actual = _pack_ui_radio_group(source, condition)
        _assert_no_duplicates(f"UI pack ({condition})", actual)
        _assert_declared(f"UI pack — groupe {condition}", actual, DECLARED_FORMATS[key])


# ── 3. Le vrai contrôle INTER-HÔTES ───────────────────────────────────

@requires_pack
def test_image_export_union_is_identical_on_both_hosts():
    """Aucun format image exportable sur un hôte et absent de l'autre.

    Comparaison DIRECTE des deux whitelists backend + des deux UI, avec un
    message qui nomme le format ET le côté qui le possède seul.
    """
    web_backend = _py_tuple(_read(WEB_MEDIA_PY), "EXPORT_IMAGE_FORMATS")
    pack_backend = _py_tuple(_read(PACK_EXPORT_ROUTES), "EXPORT_IMAGE_FORMATS")
    web_ui = _js_array(_read(WEB_APP_GALLERY), "GALLERY_EXPORT_FORMATS")
    pack_ui = _pack_ui_radio_group(_read(PACK_UI_ACTIONS), "hasImage")

    pairs = (
        ("backend web", web_backend),
        ("backend pack", pack_backend),
        ("UI web (app-gallery.js)", web_ui),
        ("UI pack (dialogue d'export)", pack_ui),
    )
    reference = set(pairs[0][1])
    for label, values in pairs[1:]:
        only_here = sorted(set(values) - reference)
        only_there = sorted(reference - set(values))
        assert not only_here and not only_there, (
            f"PARITÉ INTER-HÔTES ROMPUE — {label} vs {pairs[0][0]} : "
            f"uniquement dans {label} {only_here} / uniquement dans {pairs[0][0]} "
            f"{only_there} (union déclarée : {list(DECLARED_FORMATS[('image', 'web')])})"
        )
    # Et l'union réellement commune est bien celle déclarée (2 sens).
    _assert_declared("union inter-hôtes des formats image", sorted(reference),
                     DECLARED_FORMATS[("image", "web")])
