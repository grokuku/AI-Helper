"""Tests du relais AI-Helper → pack ComfyUI-AI-Helper (page de dessin smartphone).

Ce que ces tests PROUVENT (et non pas affirment) :

  1. RELAIS GET : ``GET /api/comfy/draw/<jeton>`` appelle EXACTEMENT
     ``{COMFY_BASE_URL}/aih/draw/<jeton>?l=…`` avec le jeton MCP en
     ``Authorization: Bearer`` et relaie le HTML + les en-têtes durcis
     (CSP, ``no-store``, ``noindex``, ``nosniff``, ``no-referrer``) ; 404/410
     sont relayés tels quels ;
  2. RELAIS POST : le multipart (frontière comprise) part VERBATIM vers
     ``POST {COMFY_BASE_URL}/aih/draw/<jeton>`` et le code + le JSON du pack
     (200/400/404/410/413) reviennent inchangés ;
  3. AUCUNE AUTHENTIFICATION utilisateur (le jeton est la capacité) et
     VALIDATION avant réseau : un jeton malformé répond 400 sans AUCUN appel
     sortant, et l'URL cible ne dépend jamais du client (base = réglage) ;
  4. PACK NON CONFIGURÉ : 503 avec un message clair (jamais un 500) ;
  5. SECRETS : le jeton MCP ne sort ni dans une réponse HTTP, ni dans un log ;
     il est stocké CHIFFRÉ et le GET admin n'expose qu'un aperçu masqué ;
  6. RÉGLAGES : ``/api/admin/settings/comfy`` est réservé aux admins.

Contrôles négatifs par mutation — chacun DOIT faire rougir ce fichier :
  R2 jeton non validé (ou URL construite depuis le client) → test_jeton_* ;
  R3 mauvais champ/code relayé                              → test_post_relaie_* ;
  R4 jeton MCP dans une réponse ou un log                   → test_jeton_mcp_* ;
  R5 COMFY_BASE_URL vide non géré                           → test_non_configure_*.
"""

import io
import logging

import pytest
import requests
from db import get_db

TOKEN = "jetonDessin01234567890"
TOKEN_B = "jetonDessinB0123456789"
BASE = "http://comfy.local:8188"
MCP_TOKEN = "mcp_SECRET_du_pack_9876543210"


# ── Doublures HTTP ────────────────────────────────────────────────────

class _FakeResponse:
    """Réponse ``requests`` minimale (statut, corps, en-têtes)."""

    def __init__(self, status_code, body=b"", headers=None):
        self.status_code = status_code
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.content = body
        self.text = body.decode("utf-8", "replace")
        self.headers = headers or {}

    def json(self):
        import json as _json
        return _json.loads(self.text)


def _html_headers(csp="default-src 'none'; connect-src 'self'"):
    return {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": csp,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
    }


@pytest.fixture()
def spy(monkeypatch):
    """Espion des appels sortants (``requests.get`` / ``requests.post``)."""
    calls = []

    def _fake_get(url, **kwargs):
        calls.append({"method": "GET", "url": url, **kwargs})
        if str(url).endswith("/aih/node-image/size"):
            return _FakeResponse(200, '{"width":64,"height":48}',
                                 {"Content-Type": "application/json"})
        return _FakeResponse(200, "<!doctype html><h1>page de dessin</h1>", _html_headers())

    def _fake_post(url, **kwargs):
        calls.append({"method": "POST", "url": url, **kwargs})
        return _FakeResponse(
            200,
            '{"name":"img_dessin.png","rev":7,"width":64,"height":48}',
            {"Content-Type": "application/json"},
        )

    monkeypatch.setattr("requests.get", _fake_get)
    monkeypatch.setattr("requests.post", _fake_post)
    return calls


@pytest.fixture(autouse=True)
def _isolated_settings(monkeypatch):
    """Réglages du relais REMIS À ZÉRO autour de chaque test (état global)."""
    monkeypatch.delenv("COMFY_BASE_URL", raising=False)
    monkeypatch.delenv("COMFY_MCP_TOKEN", raising=False)
    _clear_settings()
    yield
    _clear_settings()


def _clear_settings():
    conn = get_db()
    try:
        conn.execute(
            "DELETE FROM app_settings WHERE key IN ('comfy_base_url', 'comfy_mcp_token')"
        )
        conn.execute("DELETE FROM comfy_draw_links")
        conn.commit()
    finally:
        conn.close()


def _configure(base_url=BASE, token=MCP_TOKEN):
    """Écrit les réglages du relais tels que le ferait l'UI admin."""
    from security.crypto import encrypt_api_key

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('comfy_base_url', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (base_url.rstrip("/"),),
        )
        if token:
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('comfy_mcp_token', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (encrypt_api_key(token),),
            )
        conn.commit()
    finally:
        conn.close()


def _ensure_user(user_id, role="user"):
    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO users (id, username, role) VALUES (?, ?, ?)",
        (user_id, f"user_{user_id[:8]}", role),
    )
    conn.commit()
    conn.close()


def _admin_headers(make_token, user_id="admin-comfy"):
    _ensure_user(user_id, "admin")
    return {"Authorization": f"Bearer {make_token(user_id, role='admin')}"}


def _multipart(client, token, fields=None, data=b"\x89PNG\r\n\x1a\n-faux-png"):
    """POST multipart réaliste (champ ``data`` + réglages de résolution)."""
    payload = {"data": (io.BytesIO(data), "drawing.png")}
    for key, value in (fields or {"model_type": "SDXL", "aspect_ratio": "3:4"}).items():
        payload[key] = str(value)
    return client.post("/api/comfy/draw/" + token, data=payload,
                       content_type="multipart/form-data")


# ── 1. GET : relais de la page ────────────────────────────────────────

def test_get_relaie_la_page_et_ses_entetes(client, spy):
    """Le HTML du pack revient avec TOUS ses en-têtes durcis."""
    _configure()

    resp = client.get("/api/comfy/draw/" + TOKEN + "?l=fr")

    assert resp.status_code == 200
    assert resp.get_data(as_text=True) == "<!doctype html><h1>page de dessin</h1>"
    assert resp.headers["Content-Type"].startswith("text/html")
    # En-têtes durcis relayés du pack (liste blanche de RELAYED_HEADERS).
    assert resp.headers["Content-Security-Policy"] == "default-src 'none'; connect-src 'self'"
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.headers["X-Robots-Tag"] == "noindex"
    assert resp.headers["Referrer-Policy"] == "no-referrer"
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    # ... et l'appel sortant porte la BONNE URL + le jeton MCP en Bearer.
    assert len(spy) == 1
    call = spy[0]
    assert call["method"] == "GET"
    assert call["url"] == BASE + "/aih/draw/" + TOKEN
    assert call["params"] == {"l": "fr"}
    assert call["headers"]["Authorization"] == "Bearer " + MCP_TOKEN
    assert call["allow_redirects"] is False
    assert call["timeout"] and all(0 < float(t) <= 30 for t in call["timeout"])


def test_get_langue_en_relayee(client, spy):
    _configure()
    client.get("/api/comfy/draw/" + TOKEN + "?l=en")
    assert spy[0]["params"] == {"l": "en"}


def test_get_langue_inconnue_retombe_sur_fr(client, spy):
    """``?l=<n'importe quoi>`` n'est jamais recopié tel quel chez le pack."""
    _configure()
    client.get("/api/comfy/draw/" + TOKEN + "?l=../../etc/passwd")
    assert spy[0]["params"] == {"l": "fr"}


def test_get_404_et_410_relayes(client, spy, monkeypatch):
    """Page introuvable / déjà utilisée : le code et le HTML du pack passent."""
    _configure()
    for status, body in ((404, "<h1>lien inconnu</h1>"), (410, "<h1>déjà utilisé</h1>")):
        monkeypatch.setattr(
            "requests.get",
            lambda url, _s=status, _b=body, **kw: _FakeResponse(_s, _b, _html_headers()),
        )
        resp = client.get("/api/comfy/draw/" + TOKEN)
        assert resp.status_code == status
        assert resp.get_data(as_text=True) == body
        assert resp.headers["X-Content-Type-Options"] == "nosniff"


def test_get_sans_jeton_mcp_configure(client, spy):
    """Sans jeton MCP configuré, aucun en-tête Authorization n'est inventé."""
    _configure(token="")
    client.get("/api/comfy/draw/" + TOKEN)
    assert "Authorization" not in spy[0]["headers"]


def test_get_redirection_du_pack_devient_502(client, spy, monkeypatch):
    """Un vhost derrière un portail (302 Authentik) n'est JAMAIS relayé."""
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(302, "", {"Location": "https://auth.example/login"}),
    )
    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 502
    assert "Location" not in resp.headers
    assert "auth.example" not in resp.get_data(as_text=True)


def test_get_pack_muet_502_et_delai_504(client, spy, monkeypatch):
    _configure()

    def _boom(url, **kw):
        raise requests.ConnectionError("connexion refusée vers " + url)

    monkeypatch.setattr("requests.get", _boom)
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 502

    def _slow(url, **kw):
        raise requests.Timeout("trop lent")

    monkeypatch.setattr("requests.get", _slow)
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 504


# ── 2. Validation du jeton AVANT tout appel sortant ───────────────────

@pytest.mark.parametrize("bad_token", [
    "court",                                   # trop court
    TOKEN + "X",                               # 23 caractères (trop long)
    TOKEN[:-1] + "!",                          # caractère hors base64url
    TOKEN[:-1] + "%2e",                        # encodage
    TOKEN[:10] + "." + TOKEN[:9],              # point
    TOKEN[:10] + "?" + TOKEN[:9],              # query injectée
    TOKEN[:10] + "a" * 20,                     # 30 caractères
])
def test_get_jeton_malforme_400_sans_appel(client, spy, bad_token):
    """R2 : un jeton malformé est refusé AVANT le réseau (zéro appel sortant)."""
    _configure()
    resp = client.get("/api/comfy/draw/" + bad_token)
    assert resp.status_code == 400, resp.get_data(as_text=True)
    assert spy == [], f"aucun appel sortant ne doit partir, vu : {spy}"


@pytest.mark.parametrize("bad_token", ["court", TOKEN + "X", TOKEN[:-1] + "!",
                                       TOKEN[:10] + "." + TOKEN[:9]])
def test_post_jeton_malforme_400_sans_appel(client, spy, bad_token):
    _configure()
    resp = _multipart(client, bad_token)
    assert resp.status_code == 400
    assert resp.get_json()["error"]
    assert spy == []


def test_l_url_cible_ne_depend_jamais_du_client(client, spy):
    """R2 : base = réglage ; un chemin/absolu injecté côté client ne change rien."""
    _configure()
    client.get("/api/comfy/draw/" + TOKEN)
    assert spy[0]["url"] == BASE + "/aih/draw/" + TOKEN
    assert not spy[0]["url"].startswith("http://evil")
    # Le Host/Origin de la requête entrante n'entre pas dans l'URL cible.
    spy.clear()
    client.get("/api/comfy/draw/" + TOKEN, headers={"Host": "evil.example",
                                                   "Origin": "https://evil.example"})
    assert spy[0]["url"] == BASE + "/aih/draw/" + TOKEN


# ── 3. COMFY_BASE_URL vide → 503 ──────────────────────────────────────

def test_non_configure_get_503_sans_appel(client, spy):
    """R5 : sans URL de pack, 503 explicite (jamais un 500) et zéro appel."""
    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 503
    assert "pas configuré" in resp.get_data(as_text=True)
    assert resp.headers["Cache-Control"] == "no-store"
    # Le MOTIF machine part dans X-AIH-Reason : le compagnon affiche « relais
    # non configuré » au lieu d'un code HTTP brut.
    assert resp.headers["X-AIH-Reason"] == "relay_not_configured"
    assert spy == []


def test_erreurs_du_relais_portent_un_motif_machine(client, spy, monkeypatch):
    """Chaque famille d'échec du GET porte son ``X-AIH-Reason``."""
    # Jeton malformé → 400 token_invalid (aucun appel sortant).
    bad = client.get("/api/comfy/draw/trop-court")
    assert bad.status_code == 400
    assert bad.headers["X-AIH-Reason"] == "token_invalid"

    _configure()

    def _boom(url, **kwargs):
        raise requests.ConnectionError("refused")

    monkeypatch.setattr("requests.get", _boom)
    down = client.get("/api/comfy/draw/" + TOKEN)
    assert down.status_code == 502
    assert down.headers["X-AIH-Reason"] == "pack_unreachable"

    def _timeout(url, **kwargs):
        raise requests.Timeout("slow")

    monkeypatch.setattr("requests.get", _timeout)
    slow = client.get("/api/comfy/draw/" + TOKEN)
    assert slow.status_code == 504
    assert slow.headers["X-AIH-Reason"] == "pack_timeout"

    # Redirection du pack (vhost protégé) → 502 pack_redirect.
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kwargs: _FakeResponse(302, "", {"Location": "https://sso/login"}),
    )
    redirect = client.get("/api/comfy/draw/" + TOKEN)
    assert redirect.status_code == 502
    assert redirect.headers["X-AIH-Reason"] == "pack_redirect"


def test_non_configure_post_503_sans_appel(client, spy):
    resp = _multipart(client, TOKEN)
    assert resp.status_code == 503
    assert "pas configuré" in resp.get_json()["error"]
    assert spy == []


def test_non_configure_size_503(client, spy):
    resp = client.get("/api/comfy/node-image/size?model_type=SDXL")
    assert resp.status_code == 503
    assert spy == []


def test_url_de_pack_invalide_est_ignoree(client, spy):
    """Une valeur non http(s) en base ne devient jamais une URL cible."""
    _configure(base_url="file:///etc/passwd")
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 503
    assert spy == []


def test_env_utilisee_si_le_reglage_est_vide(client, spy, monkeypatch):
    """``COMFY_BASE_URL`` / ``COMFY_MCP_TOKEN`` servent de repli."""
    monkeypatch.setenv("COMFY_BASE_URL", "https://comfy.holaf.fr/")
    monkeypatch.setenv("COMFY_MCP_TOKEN", "env_token_123456")
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 200
    assert spy[0]["url"] == "https://comfy.holaf.fr/aih/draw/" + TOKEN
    assert spy[0]["headers"]["Authorization"] == "Bearer env_token_123456"


# ── 4. POST : relais du multipart ─────────────────────────────────────

def test_post_relaie_le_multipart_et_le_json(client, spy):
    """R3 : le corps part VERBATIM (frontière comprise) vers le bon chemin."""
    _configure()
    resp = _multipart(client, TOKEN, fields={"model_type": "Megapixels",
                                             "orientation": "true"})
    assert resp.status_code == 200
    assert resp.get_json() == {"name": "img_dessin.png", "rev": 7, "width": 64, "height": 48}
    assert len(spy) == 1
    call = spy[0]
    assert call["method"] == "POST"
    assert call["url"] == BASE + "/aih/draw/" + TOKEN
    assert call["headers"]["Authorization"] == "Bearer " + MCP_TOKEN
    # Le corps transmis est le multipart ENTIER, non réécrit.
    assert call["headers"]["Content-Type"].startswith("multipart/form-data")
    assert b'name="data"' in call["data"]
    assert b'name="model_type"' in call["data"]
    assert b"Megapixels" in call["data"]
    assert b'name="orientation"' in call["data"]


@pytest.mark.parametrize("status", [200, 400, 404, 410, 413])
def test_post_codes_du_pack_relayes(client, spy, monkeypatch, status):
    """R3 : 200/400/404/410/413 du pack reviennent avec le MÊME code."""
    _configure()
    monkeypatch.setattr(
        "requests.post",
        lambda url, **kw: _FakeResponse(status, '{"error":"du pack","state":"done"}',
                                        {"Content-Type": "application/json"}),
    )
    resp = _multipart(client, TOKEN)
    assert resp.status_code == status
    assert resp.get_json()["error"] == "du pack"
    assert resp.headers["Cache-Control"] == "no-store"


def test_post_500_du_pack_ne_fuit_pas(client, spy, monkeypatch):
    """Une erreur interne du pack (chemins disque…) devient un 502 générique."""
    _configure()
    monkeypatch.setattr(
        "requests.post",
        lambda url, **kw: _FakeResponse(
            500, '{"error":"écriture impossible : /srv/comfy/output/img_x.png"}',
            {"Content-Type": "application/json"}),
    )
    resp = _multipart(client, TOKEN)
    assert resp.status_code == 502
    body = resp.get_data(as_text=True)
    assert "/srv/comfy" not in body


def test_post_corps_non_multipart_400(client, spy):
    _configure()
    resp = client.post("/api/comfy/draw/" + TOKEN, json={"data": "x"})
    assert resp.status_code == 400
    assert spy == []


def test_post_corps_vide_400(spy):
    """R3 : un corps vide n'est jamais relayé au pack (400)."""
    _configure()
    from extensions import app as flask_app

    # Le client de test re-sérialise toujours un formulaire (même vide) : on
    # passe par un environnement WSGI brut pour prouver le garde-fou.
    with flask_app.test_request_context(
        "/api/comfy/draw/" + TOKEN,
        method="POST",
        headers={"Content-Type": "multipart/form-data; boundary=x"},
        environ_overrides={"CONTENT_LENGTH": "0", "wsgi.input": io.BytesIO(b""),
                           "CONTENT_TYPE": "multipart/form-data; boundary=x"},
    ):
        resp = flask_app.view_functions["comfy_draw_post"](token=TOKEN)
    assert resp.status_code == 400
    assert "vide" in resp.get_json()["error"]
    assert spy == []


def test_post_trop_volumineux_413(client, spy, monkeypatch):
    """Le plafond du relais coupe AVANT l'appel sortant (413)."""
    _configure()
    monkeypatch.setattr("routes.comfy.MAX_UPLOAD_BYTES", 64)
    resp = _multipart(client, TOKEN, data=b"x" * 4096)
    assert resp.status_code == 413
    assert spy == []


def test_post_sans_authentification_utilisateur(client, spy):
    """Aucune session n'est exigée : le jeton de dessin est la SEULE capacité."""
    _configure()
    resp = _multipart(client, TOKEN)
    assert resp.status_code == 200
    # Et un en-tête Authorization « utilisateur » n'est pas transformé en
    # Authorization vers le pack (celui-ci porte le jeton MCP).
    spy.clear()
    client.post("/api/comfy/draw/" + TOKEN,
                data={"data": (io.BytesIO(b"x"), "d.png")},
                content_type="multipart/form-data",
                headers={"Authorization": "Bearer jeton_utilisateur"})
    assert spy[0]["headers"]["Authorization"] == "Bearer " + MCP_TOKEN


# ── 5. Résolution cible relayée ───────────────────────────────────────

def test_size_relaie_les_six_reglages(client, spy):
    _configure()
    resp = client.get(
        "/api/comfy/node-image/size?model_type=SDXL&use_hd=false&megapixels=2.5"
        "&multiple_of=16&aspect_ratio=3:4&orientation=false&evil=1"
    )
    assert resp.status_code == 200
    assert resp.get_json() == {"width": 64, "height": 48}
    call = spy[0]
    assert call["url"] == BASE + "/aih/node-image/size"
    assert set(call["params"]) == {"model_type", "use_hd", "megapixels",
                                   "multiple_of", "aspect_ratio", "orientation"}
    assert "evil" not in call["params"]


# ── 6. Le jeton MCP ne sort JAMAIS ────────────────────────────────────

def test_jeton_mcp_absent_des_reponses(client, spy, caplog, monkeypatch):
    """R4 : ni le corps, ni les en-têtes, ni les logs ne contiennent le jeton."""
    _configure()
    caplog.set_level(logging.DEBUG, logger="ai_helper")

    # Succès, erreur réseau (l'exception cite l'URL), délai, statut inattendu.
    client.get("/api/comfy/draw/" + TOKEN)
    _multipart(client, TOKEN)

    def _boom(url, **kw):
        raise requests.ConnectionError(f"échec Authorization: Bearer {MCP_TOKEN} vers {url}")

    monkeypatch.setattr("requests.get", _boom)
    monkeypatch.setattr("requests.post", _boom)
    for resp in (client.get("/api/comfy/draw/" + TOKEN), _multipart(client, TOKEN)):
        assert resp.status_code == 502
        assert MCP_TOKEN not in resp.get_data(as_text=True)
        assert MCP_TOKEN not in str(resp.headers)

    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(
            500, '{"error":"refus ' + MCP_TOKEN + '"}', {"Content-Type": "application/json"}),
    )
    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 502
    assert MCP_TOKEN not in resp.get_data(as_text=True)

    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert MCP_TOKEN not in logs, "le jeton MCP ne doit jamais être journalisé"


def test_jeton_de_dessin_absent_des_logs(client, spy, caplog, monkeypatch):
    """R4 : le jeton de dessin (capacité) n'est pas journalisé non plus."""
    _configure()
    caplog.set_level(logging.DEBUG, logger="ai_helper")

    def _boom(url, **kw):
        raise requests.ConnectionError(f"échec vers {url}")

    monkeypatch.setattr("requests.get", _boom)
    monkeypatch.setattr("requests.post", _boom)
    client.get("/api/comfy/draw/" + TOKEN)
    _multipart(client, TOKEN)
    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert TOKEN not in logs, "le jeton de dessin ne doit pas être journalisé"
    # Le journal garde la trace de l'appel, sans le jeton (préfixe masqué).
    assert "/api/comfy/draw/••••" in logs


def test_jeton_mcp_masque_dans_la_reponse_json_du_pack(client, spy, monkeypatch):
    """Un pack qui répéterait le jeton MCP dans son JSON ne le ferait pas sortir."""
    _configure()
    monkeypatch.setattr(
        "requests.post",
        lambda url, **kw: _FakeResponse(
            400, '{"error":"jeton ' + MCP_TOKEN + ' refusé"}',
            {"Content-Type": "application/json"}),
    )
    resp = _multipart(client, TOKEN)
    assert resp.status_code == 400
    assert MCP_TOKEN not in resp.get_data(as_text=True)


# ── 7. Réglages admin ─────────────────────────────────────────────────

def test_reglages_comfy_exigent_un_admin(client, make_token):
    assert client.get("/api/admin/settings/comfy").status_code == 401
    user = {"Authorization": f"Bearer {make_token('simple-comfy', role='user')}"}
    _ensure_user("simple-comfy", "user")
    assert client.get("/api/admin/settings/comfy", headers=user).status_code == 403


def test_reglages_post_chiffre_le_jeton_et_le_masque(client, make_token, spy):
    """Le jeton est stocké CHIFFRÉ et n'est relu qu'en aperçu masqué."""
    from security.crypto import decrypt_api_key

    headers = _admin_headers(make_token)
    resp = client.post("/api/admin/settings/comfy",
                       json={"base_url": BASE + "/", "token": MCP_TOKEN}, headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)

    conn = get_db()
    stored = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'comfy_mcp_token'"
    ).fetchone()[0]
    conn.close()
    assert stored != MCP_TOKEN, "le jeton ne doit jamais être stocké en clair"
    assert stored.startswith("gAAAA"), "le jeton doit être chiffré (Fernet)"
    assert decrypt_api_key(stored) == MCP_TOKEN

    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["base_url"] == BASE
    assert data["base_url_effective"] == BASE
    assert data["token_set"] is True
    assert data["token"] != MCP_TOKEN
    assert data["token"].endswith(MCP_TOKEN[-4:])
    assert MCP_TOKEN not in str(data)

    # Et le relais utilise bien la valeur déchiffrée.
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 200


def test_reglages_post_vide_conserve_le_jeton(client, make_token, spy):
    """Un envoi vide (ou un masque) ne doit PAS effacer le jeton."""
    headers = _admin_headers(make_token)
    client.post("/api/admin/settings/comfy", json={"token": MCP_TOKEN}, headers=headers)
    client.post("/api/admin/settings/comfy", json={"token": "", "base_url": BASE},
                headers=headers)
    client.post("/api/admin/settings/comfy", json={"token": "••••1234"}, headers=headers)
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["token_set"] is True
    spy.clear()
    client.get("/api/comfy/draw/" + TOKEN)
    assert spy[0]["headers"]["Authorization"] == "Bearer " + MCP_TOKEN


def test_reglages_post_url_invalide_400(client, make_token):
    headers = _admin_headers(make_token)
    for bad in ("ftp://comfy.local", "comfy.local:8188", 42):
        resp = client.post("/api/admin/settings/comfy", json={"base_url": bad}, headers=headers)
        assert resp.status_code == 400, (bad, resp.get_data(as_text=True))
    # Rien n'a été enregistré.
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["base_url"] == ""


def test_reglages_get_sans_jeton(client, make_token):
    headers = _admin_headers(make_token)
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["base_url"] == ""
    assert data["base_url_effective"] == ""
    assert data["token"] == ""
    assert data["token_set"] is False


# ── 7. Contrat de l'APP NATIVE : image / connect / draw-session ───────
#
# Le pack a supprimé sa page web : l'app de dessin appelle désormais
#   GET  …/aih/draw/<jeton>/image    (CONNECTE la session + rend l'image)
#   POST …/aih/draw/<jeton>/connect  (marque « connected », idempotent)
#   GET  …/aih/draw-session/<jeton>  (état de session, lecture seule)
# Ces tests couvrent la voie HTTP DIRECTE (le tunnel est couvert par
# tests/test_comfy_tunnel.py).

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"image-de-session"
SESSION_JSON = ('{"token":"' + TOKEN + '","state":"connected","name":"img.png",'
                '"width":64,"height":48,"uploads":0}')


@pytest.fixture()
def pack(monkeypatch):
    """Pack simulé : réponses routées par chemin (suffixe après ``BASE``)."""
    reponses = {"get": {}, "post": {}}
    calls = []

    def _fake_get(url, **kwargs):
        calls.append({"method": "GET", "url": url, **kwargs})
        return reponses["get"][str(url).split(BASE, 1)[-1]]()

    def _fake_post(url, **kwargs):
        calls.append({"method": "POST", "url": url, **kwargs})
        return reponses["post"][str(url).split(BASE, 1)[-1]]()

    monkeypatch.setattr("requests.get", _fake_get)
    monkeypatch.setattr("requests.post", _fake_post)
    return reponses, calls


def _seed_draw_link(token, user_id, expires_in=600):
    import time as _time

    from routes.comfy import _iso_utc

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_draw_links (token, user_id, expires_at, pack_id) "
            "VALUES (?, ?, ?, ?) "
            "ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, "
            "expires_at = excluded.expires_at",
            (token, user_id, _iso_utc(_time.time() + expires_in), ""),
        )
        conn.commit()
    finally:
        conn.close()


def test_image_200_png_et_content_type(client, pack):
    """GET …/image : le PNG du pack revient tel quel, ``Content-Type`` conservé."""
    _configure()
    reponses, calls = pack
    reponses["get"]["/aih/draw/" + TOKEN + "/image"] = lambda: _FakeResponse(
        200, PNG_BYTES, {"Content-Type": "image/png", "Cache-Control": "no-store"})

    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")

    assert resp.status_code == 200
    assert resp.data == PNG_BYTES
    assert resp.headers["Content-Type"] == "image/png"
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    call = calls[0]
    assert call["method"] == "GET"
    assert call["url"] == BASE + "/aih/draw/" + TOKEN + "/image"
    assert call["headers"]["Authorization"] == "Bearer " + MCP_TOKEN
    assert call["allow_redirects"] is False


def test_image_204_sans_corps(client, pack):
    """204 = aucune image (canvas vierge) : statut et corps vide passés tels quels."""
    _configure()
    reponses, _calls = pack
    reponses["get"]["/aih/draw/" + TOKEN + "/image"] = lambda: _FakeResponse(
        204, b"", {"Cache-Control": "no-store"})

    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")

    assert resp.status_code == 204
    assert resp.data == b""
    assert resp.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize("status,etat", [(404, "missing"), (410, "expired")])
def test_image_404_et_410_relayes(client, pack, status, etat):
    """Jeton inconnu / session expirée : le JSON du pack (avec ``state``) passe."""
    _configure()
    reponses, _calls = pack
    corps = '{"error":"session de dessin introuvable","state":"' + etat + '"}'
    reponses["get"]["/aih/draw/" + TOKEN + "/image"] = lambda: _FakeResponse(
        status, corps, {"Content-Type": "application/json"})

    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")

    assert resp.status_code == status
    assert resp.get_json() == {"error": "session de dessin introuvable", "state": etat}
    assert resp.headers["Cache-Control"] == "no-store"


def test_image_jeton_malforme_400_sans_appel(client, pack):
    _configure()
    _reponses, calls = pack
    resp = client.get("/api/comfy/draw/trop-court/image")
    assert resp.status_code == 400
    assert resp.headers["X-AIH-Reason"] == "token_invalid"
    assert calls == []


def test_connect_relaie_le_json_et_est_idempotent(client, pack):
    """POST …/connect : JSON du pack relayé, et deux appels = même réponse."""
    _configure()
    reponses, calls = pack
    reponses["post"]["/aih/draw/" + TOKEN + "/connect"] = lambda: _FakeResponse(
        200, SESSION_JSON, {"Content-Type": "application/json"})

    premier = client.post("/api/comfy/draw/" + TOKEN + "/connect")
    second = client.post("/api/comfy/draw/" + TOKEN + "/connect")

    for resp in (premier, second):
        assert resp.status_code == 200
        assert resp.get_json()["state"] == "connected"
        assert resp.get_json()["width"] == 64
        assert resp.headers["Cache-Control"] == "no-store"
    assert premier.get_json() == second.get_json()
    assert len(calls) == 2
    assert calls[0]["method"] == "POST"
    assert calls[0]["url"] == BASE + "/aih/draw/" + TOKEN + "/connect"
    # Aucun corps envoyé : le jeton porte tout le contrat.
    assert calls[0].get("data") is None


@pytest.mark.parametrize("status", [404, 410])
def test_connect_404_et_410_relayes(client, pack, status):
    _configure()
    reponses, _calls = pack
    reponses["post"]["/aih/draw/" + TOKEN + "/connect"] = lambda: _FakeResponse(
        status, '{"error":"expirée","state":"expired"}',
        {"Content-Type": "application/json"})

    resp = client.post("/api/comfy/draw/" + TOKEN + "/connect")

    assert resp.status_code == status
    assert resp.get_json()["state"] == "expired"


def test_draw_session_200_json(client, make_token, pack):
    """GET /api/comfy/draw-session/<jeton> : état de session relayé (Bearer requis)."""
    _configure()
    reponses, calls = pack
    _ensure_user("u-session", "user")
    _seed_draw_link(TOKEN, "u-session")
    reponses["get"]["/aih/draw-session/" + TOKEN] = lambda: _FakeResponse(
        200, SESSION_JSON, {"Content-Type": "application/json"})
    headers = {"Authorization": "Bearer " + make_token("u-session", role="user")}

    resp = client.get("/api/comfy/draw-session/" + TOKEN, headers=headers)

    assert resp.status_code == 200
    assert resp.get_json()["state"] == "connected"
    assert calls[0]["url"] == BASE + "/aih/draw-session/" + TOKEN
    assert calls[0]["headers"]["Authorization"] == "Bearer " + MCP_TOKEN


def test_draw_session_sans_bearer_401(client, pack):
    """La sonde décrit la SESSION d'un utilisateur : Bearer obligatoire."""
    _configure()
    _reponses, calls = pack
    _seed_draw_link(TOKEN, "u-session")
    assert client.get("/api/comfy/draw-session/" + TOKEN).status_code == 401
    assert calls == [], "aucun appel sortant sans authentification"


def test_draw_session_jeton_d_un_autre_404(client, make_token, pack):
    """Le jeton d'un AUTRE utilisateur : 404 générique, jamais relayé."""
    _configure()
    _reponses, calls = pack
    _ensure_user("u-proprio", "user")
    _ensure_user("u-intrus", "user")
    _seed_draw_link(TOKEN, "u-proprio")
    headers = {"Authorization": "Bearer " + make_token("u-intrus", role="user")}

    resp = client.get("/api/comfy/draw-session/" + TOKEN, headers=headers)

    assert resp.status_code == 404
    assert resp.headers["X-AIH-Reason"] == "token_unknown"
    assert calls == []


def test_aucun_secret_dans_les_nouvelles_routes(client, make_token, pack, caplog):
    """Ni le jeton MCP ni le jeton de dessin ne sortent en réponse ou en log."""
    _configure()
    reponses, _calls = pack
    _ensure_user("u-session", "user")
    _seed_draw_link(TOKEN, "u-session")
    headers = {"Authorization": "Bearer " + make_token("u-session", role="user")}
    caplog.set_level(logging.DEBUG, logger="ai_helper")

    reponses["get"]["/aih/draw/" + TOKEN + "/image"] = lambda: _FakeResponse(
        200, PNG_BYTES, {"Content-Type": "image/png"})
    reponses["get"]["/aih/draw-session/" + TOKEN] = lambda: _FakeResponse(
        200, '{"state":"connected","echo":"' + MCP_TOKEN + '"}',
        {"Content-Type": "application/json"})
    reponses["post"]["/aih/draw/" + TOKEN + "/connect"] = lambda: _FakeResponse(
        200, '{"state":"connected","echo":"' + MCP_TOKEN + '"}',
        {"Content-Type": "application/json"})

    reponses_image = client.get("/api/comfy/draw/" + TOKEN + "/image")
    reponses_connect = client.post("/api/comfy/draw/" + TOKEN + "/connect")
    reponses_session = client.get("/api/comfy/draw-session/" + TOKEN, headers=headers)

    assert reponses_image.status_code == 200
    assert MCP_TOKEN not in reponses_image.data.decode("utf-8", "replace")
    for resp in (reponses_connect, reponses_session):
        assert resp.status_code == 200
        assert MCP_TOKEN not in resp.get_data(as_text=True)
    for resp in (reponses_image, reponses_connect, reponses_session):
        assert MCP_TOKEN not in str(resp.headers)
        assert TOKEN not in str(resp.headers)
    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert MCP_TOKEN not in logs, "le jeton MCP ne doit jamais être journalisé"
    assert TOKEN not in logs, "le jeton de dessin ne doit pas être journalisé"
