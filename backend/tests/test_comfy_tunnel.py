"""Tests du TUNNEL INVERSE ComfyUI (le pack sonde AI-Helper, qui lui confie les jobs).

Ce que ces tests PROUVENT (et non pas affirment) :

  1. CONTRAT : ``GET /api/comfy/tunnel/poll`` enregistre le tunnel (``user_id``
     du Bearer, ``pack_id`` de la query) et sert une FRAME requête complète
     (``v``, ``id`` uuid4, ``method``, ``path``, ``query``, ``headers``,
     ``body_b64``, ``deadline_ms``) ; ``POST /api/comfy/tunnel/result`` solde le
     job ; 204 quand rien n'attend ; 401 sans Bearer ;
  2. ALLER-RETOUR : la page de dessin (GET) ET l'upload PNG (POST, corps en
     base64) reviennent au téléphone par le tunnel, sans AUCUNE config ComfyUI
     dans AI-Helper (pas de 412, pas de 503) ;
  3. ROBUSTESSE : file pleine ⇒ 503 ``tunnel_busy``, silence du pack ⇒ 504
     ``tunnel_timeout`` puis repli HTTP direct (config ``comfy_relays``), pack
     qui refuse ⇒ 403 ``tunnel_denied``, corps trop gros ⇒ 413
     ``tunnel_body_too_large`` ;
  4. ISOLATION : deux packs = deux files (le job de A n'est jamais servi à B) ;
  5. JETONS : ``POST /api/comfy/draw-links`` accepte ``"tunnel": true`` sans
     configuration (pas de 412) et range ``pack_id`` ; SANS ce champ, le 412
     ``user_not_configured`` est conservé ;
  6. SECRETS : ni le jeton de dessin ni le jeton MCP du pack n'apparaissent dans
     les logs d'un aller-retour par le tunnel ;
  7. UI : ``GET /api/comfy/config`` expose ``tunnel: {active, last_seen, pack_id}``.

Contrôles négatifs par mutation — chacun DOIT faire rougir ce fichier :
  R-tunnel  ``resolve_relay_target`` n'essaie plus le tunnel          → test_page_par_tunnel ;
  R-fallback silence du pack sans repli HTTP                          → test_timeout_puis_repli ;
  R-busy    file non bornée                                           → test_file_pleine_503 ;
  R-taille  plafond de frame retiré                                   → test_corps_trop_gros_413 ;
  R-412     ``tunnel: true`` ignoré                                   → test_draw_links_tunnel_sans_config ;
  R-queue   file partagée entre utilisateurs                          → test_deux_packs_deux_files.
"""

import base64
import logging
import threading
import time

import pytest
from db import get_db
from tunnel_comfy import MAX_FRAME_BYTES

#: URL PUBLIQUE (TEST-NET-2) du pack d'un utilisateur : passe l'anti-SSRF.
USER_BASE = "https://198.51.100.10:8443"
USER_TOKEN = "mcp_USER_secret_0123456789"

TOKEN = "jetonTunnel01234567890"
TOKEN_B = "jetonTunnelB0123456789"

PAGE_HTML = "<!doctype html><h1>page de dessin (tunnel)</h1>"


# ── Doublures ──────────────────────────────────────────────────────────

class _FakeResponse:
    def __init__(self, status_code, body=b"", headers=None):
        self.status_code = status_code
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.content = body
        self.text = body.decode("utf-8", "replace")
        self.headers = headers or {}


@pytest.fixture()
def spy(monkeypatch):
    """Espion des appels HTTP directs (``requests.get`` / ``requests.post``)."""
    calls = []

    def _fake_get(url, **kwargs):
        calls.append({"method": "GET", "url": url, **kwargs})
        return _FakeResponse(200, PAGE_HTML,
                             {"Content-Type": "text/html; charset=utf-8"})

    def _fake_post(url, **kwargs):
        calls.append({"method": "POST", "url": url, **kwargs})
        return _FakeResponse(200, '{"name":"img.png"}',
                             {"Content-Type": "application/json"})

    monkeypatch.setattr("requests.get", _fake_get)
    monkeypatch.setattr("requests.post", _fake_post)
    return calls


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, app):
    """Registre des tunnels, réglages, lignes utilisateur et jetons à zéro."""
    import tunnel_comfy
    from routes.comfy import vider_cache_monitor

    monkeypatch.delenv("COMFY_BASE_URL", raising=False)
    monkeypatch.delenv("COMFY_MCP_TOKEN", raising=False)
    monkeypatch.delenv("COMFY_DRAW_LINK_TTL_MAX_S", raising=False)
    tunnel_comfy.reset()
    vider_cache_monitor()
    _clear_all()
    yield
    tunnel_comfy.reset()
    vider_cache_monitor()
    _clear_all()


def _clear_all():
    conn = get_db()
    try:
        conn.execute(
            "DELETE FROM app_settings WHERE key IN "
            "('comfy_base_url', 'comfy_mcp_token', 'comfy_global_fallback', "
            "'comfy_allow_private_hosts')"
        )
        conn.execute("DELETE FROM comfy_relays")
        conn.execute("DELETE FROM comfy_draw_links")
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


def _bearer(make_token, user_id, role="user"):
    _ensure_user(user_id, role)
    return {"Authorization": "Bearer " + make_token(user_id, role=role)}


def _seed_user_relay(user_id, base_url=USER_BASE, token=USER_TOKEN, enabled=1):
    from security.crypto import encrypt_api_key

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_relays (user_id, base_url, mcp_token_encrypted, "
            "label, enabled) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(user_id) DO UPDATE SET base_url = excluded.base_url, "
            "mcp_token_encrypted = excluded.mcp_token_encrypted, "
            "label = excluded.label, enabled = excluded.enabled",
            (user_id, base_url, encrypt_api_key(token) if token else "", "Mon pack",
             int(enabled)),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_draw_link(token, user_id, expires_in=600, pack_id=""):
    from routes.comfy import _iso_utc

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_draw_links (token, user_id, expires_at, pack_id) "
            "VALUES (?, ?, ?, ?) "
            "ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, "
            "expires_at = excluded.expires_at, pack_id = excluded.pack_id",
            (token, user_id, _iso_utc(time.time() + expires_in), pack_id),
        )
        conn.commit()
    finally:
        conn.close()


# ── Aides « pack » ─────────────────────────────────────────────────────

def _register_tunnel(client, headers, pack_id="pack-1"):
    """Enregistre le tunnel SANS job : un poll ``wait=0`` répond 204."""
    resp = client.get(f"/api/comfy/tunnel/poll?wait=0&pack_id={pack_id}",
                      headers=headers)
    assert resp.status_code == 204
    return resp


def _frame_result(frame, status=200, body=b"", headers=None, error=None):
    """Frame RÉSULTAT conforme au contrat, pour une frame requête donnée."""
    if isinstance(body, str):
        body = body.encode("utf-8")
    return {
        "id": frame["id"],
        "status": status,
        "headers": headers or {"Content-Type": "text/html; charset=utf-8"},
        "body_b64": base64.b64encode(body).decode("ascii") if body else None,
        "error": error,
    }


class _Pack(threading.Thread):
    """Simule le pack : UN long-poll, puis exécute la requête reçue.

    Args:
        handler: ``callable(frame) -> frame résultat | None`` (``None`` : ne
            répond pas — simule un pack muet).
    """

    def __init__(self, client, headers, handler=None, pack_id="pack-1", wait=5):
        super().__init__(daemon=True)
        self.client = client
        self.headers = headers
        self.handler = handler
        self.pack_id = pack_id
        self.wait = wait
        self.frame = None
        self.status = None
        self.result_status = None
        self.error = None

    def run(self):
        try:
            resp = self.client.get(
                f"/api/comfy/tunnel/poll?wait={self.wait}&pack_id={self.pack_id}",
                headers=self.headers)
            self.status = resp.status_code
            if resp.status_code != 200:
                return
            self.frame = resp.get_json()
            if self.handler is None:
                return
            result = self.handler(self.frame)
            if result is None:
                return
            post = self.client.post("/api/comfy/tunnel/result", json=result,
                                    headers=self.headers)
            self.result_status = post.status_code
        except Exception as exc:  # pragma: no cover - remonté par le test
            self.error = exc


def _wait_for(predicate, timeout=3.0, step=0.02):
    """Attend qu'une condition devienne vraie (synchronisation de threads)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(step)
    return False


def _queue_len(user_id):
    """Nombre de jobs en attente pour un utilisateur (lecture du registre)."""
    import tunnel_comfy

    with tunnel_comfy._LOCK:
        tunnel = tunnel_comfy._TUNNELS.get(user_id)
        return len(tunnel.jobs) if tunnel else 0


def _multipart(client, token, data=b"\x89PNG\r\n\x1a\n-faux-png"):
    import io

    payload = {"data": (io.BytesIO(data), "drawing.png"), "model_type": "SDXL"}
    return client.post("/api/comfy/draw/" + token, data=payload,
                       content_type="multipart/form-data")


# ── 1. Contrat des routes du tunnel ────────────────────────────────────

def test_poll_et_result_sans_bearer_401(client):
    assert client.get("/api/comfy/tunnel/poll").status_code == 401
    assert client.post("/api/comfy/tunnel/result", json={"id": "x"}).status_code == 401


def test_poll_vide_repond_204_et_enregistre_le_tunnel(client, make_token):
    import tunnel_comfy

    headers = _bearer(make_token, "u-poll")
    assert not tunnel_comfy.tunnel_active("u-poll")

    resp = client.get("/api/comfy/tunnel/poll?wait=0&pack_id=poste-salon",
                      headers=headers)
    assert resp.status_code == 204
    assert resp.data == b""

    etat = tunnel_comfy.tunnel_status("u-poll")
    assert etat["active"] is True
    assert etat["pack_id"] == "poste-salon"
    assert etat["last_seen"] and etat["last_seen"] <= time.time()


def test_poll_livre_une_frame_requete_complete(client, make_token):
    """La frame requête porte TOUS les champs du contrat (v1)."""
    headers = _bearer(make_token, "u-frame")
    _seed_draw_link(TOKEN, "u-frame")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(f, body=PAGE_HTML))
    pack.start()
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 200
    pack.join(3)

    frame = pack.frame
    assert frame["v"] == 1
    assert len(frame["id"]) == 36 and frame["id"].count("-") == 4  # uuid4
    assert frame["method"] == "GET"
    assert frame["path"] == "/aih/draw/" + TOKEN
    assert frame["query"] == {"l": "fr"}
    # Aucun en-tête d'authentification dans la frame : le pack agit pour lui-même.
    assert frame["headers"] == {}
    assert frame["body_b64"] is None
    assert 1000 <= frame["deadline_ms"] <= 30000
    assert pack.result_status == 200


def test_result_d_un_job_inconnu_reste_200(client, make_token):
    """Résultat tardif/orphelin : accepté (200) et simplement ignoré."""
    headers = _bearer(make_token, "u-orphelin")
    _register_tunnel(client, headers)
    resp = client.post("/api/comfy/tunnel/result",
                       json={"id": "11111111-2222-3333-4444-555555555555",
                             "status": 200, "headers": {}, "body_b64": None,
                             "error": None},
                       headers=headers)
    assert resp.status_code == 200
    assert resp.get_json() == {"status": "ok"}


def test_result_frame_illisible_400(client, make_token):
    headers = _bearer(make_token, "u-bad-frame")
    _register_tunnel(client, headers)
    assert client.post("/api/comfy/tunnel/result", data="pas du json",
                       headers=headers).status_code == 400
    resp = client.post("/api/comfy/tunnel/result",
                       json={"id": "abc", "status": 200}, headers=headers)
    assert resp.status_code == 400
    assert resp.headers["X-AIH-Reason"] == "bad_request"


# ── 2. Aller-retour par le tunnel (sans AUCUNE config ComfyUI) ─────────

def test_page_par_tunnel_sans_config_comfy(client, make_token, spy):
    """Tunnel actif + zéro config ``comfy_relays`` : la page sort quand même."""
    headers = _bearer(make_token, "u-tunnel")
    _seed_draw_link(TOKEN, "u-tunnel")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=PAGE_HTML,
        headers={"Content-Type": "text/html; charset=utf-8",
                 "Content-Security-Policy": "default-src 'none'"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "?l=fr")
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert PAGE_HTML in resp.get_data(as_text=True)
    # En-tête du pack relayé, corps intact, jamais de cache.
    assert resp.headers["Content-Security-Policy"] == "default-src 'none'"
    assert resp.headers["Cache-Control"] == "no-store"
    assert spy == [], "aucun appel HTTP direct ne doit partir quand le tunnel répond"


def test_upload_par_tunnel_transmet_le_corps_en_base64(client, make_token, spy):
    headers = _bearer(make_token, "u-upload")
    _seed_draw_link(TOKEN, "u-upload")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body='{"name":"drawing.png"}',
        headers={"Content-Type": "application/json"}))
    pack.start()
    resp = _multipart(client, TOKEN)
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == {"name": "drawing.png"}
    assert spy == []

    frame = pack.frame
    assert frame["method"] == "POST"
    assert frame["path"] == "/aih/draw/" + TOKEN
    assert frame["headers"]["Content-Type"].startswith("multipart/form-data; boundary=")
    corps = base64.b64decode(frame["body_b64"])
    assert b"-faux-png" in corps


def test_monitor_et_preview_par_tunnel(client, make_token, spy):
    """Le monitoring (Bearer de l'app) passe aussi par le tunnel."""
    headers = _bearer(make_token, "u-monitor-tunnel")
    _register_tunnel(client, headers)

    def handler(frame):
        if frame["path"] == "/aih/monitor":
            return _frame_result(frame, status=200, body='{"queue":{"running":0}}',
                                  headers={"Content-Type": "application/json"})
        return _frame_result(frame, status=200, body=b"\x89PNG\r\n\x1a\n-trame",
                             headers={"Content-Type": "image/png"})

    pack = _Pack(client, headers, handler=handler)
    pack.start()
    resp = client.get("/api/comfy/monitor", headers=headers)
    pack.join(3)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == {"queue": {"running": 0}}

    pack = _Pack(client, headers, handler=handler)
    pack.start()
    image = client.get("/api/comfy/monitor/preview", headers=headers)
    pack.join(3)
    assert image.status_code == 200
    assert image.headers["Content-Type"].startswith("image/png")
    assert spy == []


def test_node_image_size_par_tunnel(client, make_token, spy):
    headers = _bearer(make_token, "u-size-tunnel")
    _seed_draw_link(TOKEN, "u-size-tunnel")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body='{"width":64,"height":48}',
        headers={"Content-Type": "application/json"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/node-image/size?model_type=SDXL")
    pack.join(3)
    assert resp.status_code == 200
    assert resp.get_json() == {"width": 64, "height": 48}
    assert pack.frame["query"]["model_type"] == "SDXL"
    assert spy == []


# ── 3. Robustesse ──────────────────────────────────────────────────────

def test_file_pleine_503_tunnel_busy(client, make_token, monkeypatch):
    """File saturée ⇒ 503 ``tunnel_busy`` (et le premier job, lui, patiente)."""
    import tunnel_comfy
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-busy")
    _seed_draw_link(TOKEN, "u-busy")
    _seed_draw_link(TOKEN_B, "u-busy")
    _register_tunnel(client, headers)
    monkeypatch.setattr(tunnel_comfy, "MAX_QUEUE", 1)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_PAGE_S", 0.6)

    # Aucun pack ne dépile : le job reste EN FILE.
    goulot = {}

    def _premier():
        goulot["resp"] = client.get("/api/comfy/draw/" + TOKEN)

    premier = threading.Thread(target=_premier, daemon=True)
    premier.start()
    assert _wait_for(lambda: _queue_len("u-busy") == 1), "le 1er job n'est pas en file"

    resp = client.get("/api/comfy/draw/" + TOKEN_B)
    assert resp.status_code == 503
    assert resp.headers["X-AIH-Reason"] == "tunnel_busy"

    premier.join(3)
    # Le job resté en file: pas de pack, pas de repli HTTP ⇒ 504 tunnel_timeout.
    assert goulot["resp"].status_code == 504
    assert goulot["resp"].headers["X-AIH-Reason"] == "tunnel_timeout"


def test_timeout_puis_repli_http_direct(client, make_token, spy, monkeypatch):
    """Le pack se tait : 504 ``tunnel_timeout``… puis l'appelant retombe en HTTP."""
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-repli")
    _seed_user_relay("u-repli")
    _seed_draw_link(TOKEN, "u-repli")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_PAGE_S", 0.3)

    # Pack MUET : le poll prend le job et ne renvoie jamais de résultat.
    pack = _Pack(client, headers, handler=lambda f: None)
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN)
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_data(as_text=True) == PAGE_HTML, "page servie par le repli HTTP"
    assert len(spy) == 1 and spy[0]["url"] == USER_BASE + "/aih/draw/" + TOKEN
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN


def test_timeout_sans_repli_504_tunnel_timeout(client, make_token, monkeypatch):
    """Tunnel muet ET aucune config HTTP : 504 ``tunnel_timeout`` explicite."""
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-muet")
    _seed_draw_link(TOKEN, "u-muet")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_PAGE_S", 0.2)

    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_timeout"


def test_pack_qui_refuse_403_tunnel_denied(client, make_token):
    headers = _bearer(make_token, "u-denied")
    _seed_draw_link(TOKEN, "u-denied")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers,
                 handler=lambda f: _frame_result(f, status=403, error="denied"))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN)
    pack.join(3)

    assert resp.status_code == 403
    assert resp.headers["X-AIH-Reason"] == "tunnel_denied"


def test_pack_local_timeout_504_tunnel_timeout(client, make_token):
    """Le pack rend la main sur ``local_timeout`` : pas de double exécution."""
    headers = _bearer(make_token, "u-local-timeout")
    _seed_draw_link(TOKEN, "u-local-timeout")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers,
                 handler=lambda f: _frame_result(f, error="local_timeout"))
    pack.start()
    resp = _multipart(client, TOKEN)
    pack.join(3)

    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_timeout"


def test_corps_trop_gros_413_tunnel_body_too_large(client, make_token, monkeypatch):
    """Un corps au-delà du plafond de frame est refusé AVANT le pack."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-gros")
    _seed_draw_link(TOKEN, "u-gros")
    _register_tunnel(client, headers)
    monkeypatch.setattr(tunnel_comfy, "MAX_FRAME_BYTES", 1024)

    resp = _multipart(client, TOKEN, data=b"x" * 4096)
    assert resp.status_code == 413
    assert resp.headers["X-AIH-Reason"] == "tunnel_body_too_large"


def test_resultat_trop_gros_413(client, make_token, monkeypatch):
    """Une frame résultat géante est plafonnée (le job est soldé, pas bloqué)."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-gros-resultat")
    _seed_draw_link(TOKEN, "u-gros-resultat")
    _register_tunnel(client, headers)
    monkeypatch.setattr(tunnel_comfy, "MAX_FRAME_BYTES", 1024)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=b"y" * 8192, headers={"Content-Type": "text/html"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN)
    pack.join(3)

    assert resp.status_code == 413
    assert resp.headers["X-AIH-Reason"] == "tunnel_body_too_large"
    assert pack.result_status == 413


def test_plafond_de_frame_est_16_mio():
    """Le plafond du contrat est bien 16 Mio."""
    assert MAX_FRAME_BYTES == 16 * 1024 * 1024


def test_en_tetes_non_autorises_ne_sont_pas_relayes(client, make_token):
    """Seuls ``RELAYED_HEADERS`` sortent du paquet résultat du pack."""
    headers = _bearer(make_token, "u-headers")
    _seed_draw_link(TOKEN, "u-headers")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=PAGE_HTML,
        headers={"Content-Type": "text/html; charset=utf-8",
                 "Content-Security-Policy": "default-src 'none'",
                 "X-Injected": "pwned", "Set-Cookie": "session=attaque"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN)
    pack.join(3)

    assert resp.status_code == 200
    assert "X-Injected" not in resp.headers
    assert "Set-Cookie" not in resp.headers


# ── 4. Isolation : deux packs = deux files ─────────────────────────────

def test_deux_packs_deux_files(client, make_token):
    import tunnel_comfy

    headers_a = _bearer(make_token, "u-pack-a")
    headers_b = _bearer(make_token, "u-pack-b")
    _seed_draw_link(TOKEN, "u-pack-a")
    _seed_draw_link(TOKEN_B, "u-pack-b")
    _register_tunnel(client, headers_a, pack_id="pack-a")
    _register_tunnel(client, headers_b, pack_id="pack-b")

    pack_a = _Pack(client, headers_a, pack_id="pack-a",
                   handler=lambda f: _frame_result(f, body=PAGE_HTML))
    pack_a.start()
    resp = client.get("/api/comfy/draw/" + TOKEN)
    pack_a.join(3)

    assert resp.status_code == 200
    # Le job de A porte bien le jeton de A, et le pack de B n'a rien reçu.
    assert pack_a.frame["path"] == "/aih/draw/" + TOKEN
    assert client.get("/api/comfy/tunnel/poll?wait=0&pack_id=pack-b",
                      headers=headers_b).status_code == 204
    assert _queue_len("u-pack-b") == 0
    assert tunnel_comfy.tunnel_status("u-pack-a")["pack_id"] == "pack-a"
    assert tunnel_comfy.tunnel_status("u-pack-b")["pack_id"] == "pack-b"


def test_poll_d_un_autre_utilisateur_ne_voit_pas_le_job(client, make_token, monkeypatch):
    """Le job de A n'est JAMAIS servi au pack de B (files distinctes)."""
    from routes import comfy as comfy_routes

    headers_a = _bearer(make_token, "u-iso-a")
    headers_b = _bearer(make_token, "u-iso-b")
    _seed_draw_link(TOKEN, "u-iso-a")
    _register_tunnel(client, headers_a, pack_id="pack-a")
    _register_tunnel(client, headers_b, pack_id="pack-b")
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_PAGE_S", 0.3)

    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 504
    # B poll: rien pour lui, et le job de A est resté côté A.
    assert client.get("/api/comfy/tunnel/poll?wait=0&pack_id=pack-b",
                      headers=headers_b).status_code == 204


# ── 5. Jetons de dessin : "tunnel": true et pack_id ────────────────────

def test_draw_links_tunnel_sans_config(client, make_token):
    """``"tunnel": true`` : accepté SANS aucune config ComfyUI (pas de 412)."""
    headers = _bearer(make_token, "u-tunnel-lien")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": True,
                             "pack_id": "poste-salon"},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json()["status"] == "ok"

    conn = get_db()
    try:
        row = conn.execute(
            "SELECT user_id, pack_id FROM comfy_draw_links WHERE token = ?", (TOKEN,)
        ).fetchone()
    finally:
        conn.close()
    assert row["user_id"] == "u-tunnel-lien"
    assert row["pack_id"] == "poste-salon"


def test_draw_links_412_conserve_sans_drapeau_tunnel(client, make_token):
    headers = _bearer(make_token, "u-sans-tunnel")
    resp = client.post("/api/comfy/draw-links", json={"token": TOKEN},
                       headers=headers)
    assert resp.status_code == 412
    assert resp.get_json()["reason"] == "user_not_configured"
    assert resp.headers["X-AIH-Reason"] == "user_not_configured"


def test_draw_links_tunnel_false_reste_412(client, make_token):
    headers = _bearer(make_token, "u-tunnel-false")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": False}, headers=headers)
    assert resp.status_code == 412


def test_draw_links_pack_id_est_nettoye(client, make_token):
    """``pack_id`` est nettoyé (caractères sûrs, longueur bornée)."""
    headers = _bearer(make_token, "u-packid")
    resp = client.post(
        "/api/comfy/draw-links",
        json={"token": TOKEN, "tunnel": True,
              "pack_id": "  sal<on>/" + "z" * 200},
        headers=headers)
    assert resp.status_code == 200

    conn = get_db()
    try:
        row = conn.execute(
            "SELECT pack_id FROM comfy_draw_links WHERE token = ?", (TOKEN,)
        ).fetchone()
    finally:
        conn.close()
    assert row["pack_id"].startswith("salon")
    assert len(row["pack_id"]) <= 64
    assert "<" not in row["pack_id"] and "/" not in row["pack_id"]


# ── 6. Secrets ─────────────────────────────────────────────────────────

def test_aucun_secret_dans_les_logs(client, make_token, caplog):
    """Ni jeton de dessin ni jeton MCP du pack dans les logs d'un aller-retour."""
    caplog.set_level(logging.DEBUG, logger="ai_helper")
    headers = _bearer(make_token, "u-secrets")
    _seed_user_relay("u-secrets")
    assert client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": True,
                             "pack_id": "poste"},
                       headers=headers).status_code == 200
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(f, body=PAGE_HTML))
    pack.start()
    assert client.get("/api/comfy/draw/" + TOKEN).status_code == 200
    pack.join(3)

    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert TOKEN not in logs
    assert USER_TOKEN not in logs


def test_loggable_path_masque_toujours_le_jeton():
    from routes.comfy import loggable_path

    assert loggable_path("/api/comfy/draw/" + TOKEN) == "/api/comfy/draw/••••"
    # Les routes du tunnel n'ont pas de jeton dans leur chemin.
    assert loggable_path("/api/comfy/tunnel/poll") == "/api/comfy/tunnel/poll"


# ── 7. Vue tunnel dans la config utilisateur ───────────────────────────

def test_config_expose_l_etat_du_tunnel(client, make_token):
    headers = _bearer(make_token, "u-config-tunnel")
    payload = client.get("/api/comfy/config", headers=headers).get_json()
    assert payload["tunnel"] == {"active": False, "last_seen": None, "pack_id": ""}

    _register_tunnel(client, headers, pack_id="atelier")
    payload = client.get("/api/comfy/config", headers=headers).get_json()
    assert payload["tunnel"]["active"] is True
    assert payload["tunnel"]["pack_id"] == "atelier"
    assert payload["tunnel"]["last_seen"] is not None
    # Aucun secret dans la vue publique du tunnel.
    assert set(payload["tunnel"]) == {"active", "last_seen", "pack_id"}


def test_tunnel_purge_apres_inactivite(client, make_token, monkeypatch):
    """Un tunnel sans poll depuis INACTIVE_TTL_S est oublié (et cesse d'être actif)."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-purge")
    _register_tunnel(client, headers)
    assert tunnel_comfy.tunnel_active("u-purge") is True

    monkeypatch.setattr(tunnel_comfy, "INACTIVE_TTL_S", 0.0)
    assert tunnel_comfy.tunnel_active("u-purge") is False
    assert tunnel_comfy.tunnel_status("u-purge")["active"] is False


# ── 8. Contrat de l'APP NATIVE par le TUNNEL ───────────────────────────
#
# Le pack a supprimé sa page web : l'app appelle /draw/<jeton>/image (ouverture
# + image), /draw/<jeton>/connect (idempotent) et /draw-session/<jeton> (sonde).
# La whitelist du tunnel côté pack admet ces chemins : les tests ci-dessous
# prouvent que la FRAME porte le bon chemin et que la réponse (binaire, 204,
# JSON) revient par le tunnel, sans aucun appel HTTP direct.

PNG_SESSION = b"\x89PNG\r\n\x1a\n" + b"image-de-session"
SESSION_JSON = ('{"token":"' + TOKEN + '","state":"connected","name":"img.png",'
                '"width":64,"height":48,"uploads":0}')


def test_image_par_tunnel_200_png(client, make_token, spy):
    """GET …/image par le tunnel : PNG binaire + ``Content-Type`` conservé."""
    headers = _bearer(make_token, "u-image-tunnel")
    _seed_draw_link(TOKEN, "u-image-tunnel")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=PNG_SESSION, headers={"Content-Type": "image/png"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 200
    assert resp.data == PNG_SESSION
    assert resp.headers["Content-Type"] == "image/png"
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    assert pack.frame["method"] == "GET"
    assert pack.frame["path"] == "/aih/draw/" + TOKEN + "/image"
    assert pack.frame["body_b64"] is None
    assert spy == [], "aucun appel HTTP direct ne doit partir"


def test_image_par_tunnel_204_sans_image(client, make_token, spy):
    """204 du pack (aucune image) : relayé tel quel, corps vide."""
    headers = _bearer(make_token, "u-image-204")
    _seed_draw_link(TOKEN, "u-image-204")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=204, body=b"", headers={}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 204
    assert resp.data == b""
    assert resp.headers["Cache-Control"] == "no-store"
    assert spy == []


@pytest.mark.parametrize("status,etat", [(404, "missing"), (410, "expired")])
def test_image_par_tunnel_404_et_410(client, make_token, spy, status, etat):
    """404 / 410 du pack : le JSON (avec son ``state``) revient par le tunnel."""
    headers = _bearer(make_token, "u-image-404")
    _seed_draw_link(TOKEN, "u-image-404")
    _register_tunnel(client, headers)

    corps = '{"error":"session de dessin introuvable","state":"' + etat + '"}'
    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=status, body=corps, headers={"Content-Type": "application/json"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == status
    assert resp.get_json() == {"error": "session de dessin introuvable", "state": etat}
    assert spy == []


def test_connect_par_tunnel_idempotent(client, make_token, spy):
    """POST …/connect par le tunnel : JSON relayé, deux appels = deux frames POST."""
    headers = _bearer(make_token, "u-connect-tunnel")
    _seed_draw_link(TOKEN, "u-connect-tunnel")
    _register_tunnel(client, headers)

    def handler(frame):
        return _frame_result(frame, status=200, body=SESSION_JSON,
                             headers={"Content-Type": "application/json"})

    vus = []
    for _ in range(2):
        pack = _Pack(client, headers, handler=handler)
        pack.start()
        resp = client.post("/api/comfy/draw/" + TOKEN + "/connect")
        pack.join(3)
        assert resp.status_code == 200, resp.get_data(as_text=True)
        assert resp.get_json()["state"] == "connected"
        vus.append(pack.frame)

    assert len(vus) == 2
    for frame in vus:
        assert frame["method"] == "POST"
        assert frame["path"] == "/aih/draw/" + TOKEN + "/connect"
        assert frame["body_b64"] is None
    assert spy == []


def test_draw_session_par_tunnel(client, make_token, spy):
    """GET /api/comfy/draw-session/<jeton> : sonde relayée par le tunnel (Bearer)."""
    headers = _bearer(make_token, "u-session-tunnel")
    _seed_draw_link(TOKEN, "u-session-tunnel")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=SESSION_JSON, headers={"Content-Type": "application/json"}))
    pack.start()
    resp = client.get("/api/comfy/draw-session/" + TOKEN, headers=headers)
    pack.join(3)

    assert resp.status_code == 200
    assert resp.get_json()["state"] == "connected"
    assert pack.frame["method"] == "GET"
    assert pack.frame["path"] == "/aih/draw-session/" + TOKEN
    assert spy == []


def test_draw_session_par_tunnel_sans_bearer_401(client, make_token):
    """Sans Bearer : 401 et AUCUNE frame livrée au pack."""
    headers = _bearer(make_token, "u-session-401")
    _seed_draw_link(TOKEN, "u-session-401")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(f, body=SESSION_JSON))
    pack.start()
    resp = client.get("/api/comfy/draw-session/" + TOKEN)
    pack.join(1)

    assert resp.status_code == 401
    assert pack.frame is None


def test_secrets_absents_des_logs_du_parcours_natif(client, make_token, caplog):
    """Aucun jeton (MCP ni dessin) dans les logs d'un aller-retour par le tunnel."""
    headers = _bearer(make_token, "u-logs-natif")
    _seed_draw_link(TOKEN, "u-logs-natif")
    _register_tunnel(client, headers)
    caplog.set_level(logging.DEBUG, logger="ai_helper")

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=PNG_SESSION, headers={"Content-Type": "image/png"}))
    pack.start()
    assert client.get("/api/comfy/draw/" + TOKEN + "/image").status_code == 200
    pack.join(3)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=SESSION_JSON, headers={"Content-Type": "application/json"}))
    pack.start()
    assert client.post("/api/comfy/draw/" + TOKEN + "/connect").status_code == 200
    pack.join(3)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=SESSION_JSON, headers={"Content-Type": "application/json"}))
    pack.start()
    assert client.get("/api/comfy/draw-session/" + TOKEN, headers=headers).status_code == 200
    pack.join(3)

    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert TOKEN not in logs, "le jeton de dessin ne doit pas être journalisé"
    assert USER_TOKEN not in logs, "le jeton MCP ne doit pas être journalisé"
