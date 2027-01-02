"""Tests du TUNNEL INVERSE ComfyUI (le pack sonde AI-Helper, qui lui confie les jobs).

Ce que ces tests PROUVENT (et non pas affirment) :

  1. CONTRAT : ``GET /api/comfy/tunnel/poll`` enregistre le tunnel (``user_id``
     du Bearer, ``pack_id`` de la query) et sert une FRAME requête complète
     (``v``, ``id`` uuid4, ``method``, ``path``, ``query``, ``headers``,
     ``body_b64``, ``deadline_ms``) ; ``POST /api/comfy/tunnel/result`` solde le
     job ; 204 quand rien n'attend ; 401 sans Bearer ;
  2. ALLER-RETOUR : l'image de session (GET) ET l'upload PNG (POST, corps en
     base64) reviennent au téléphone par le tunnel, sans AUCUNE config ComfyUI
     dans AI-Helper (pas de 412, pas de 503) ;
  3. ROBUSTESSE : file pleine ⇒ 503 ``tunnel_busy``, silence du pack ⇒
     ``tunnel_inactive``/``tunnel_timeout`` puis repli HTTP direct (config
     ``comfy_relays``), pack qui refuse ⇒ 403 ``tunnel_denied``, corps trop gros
     ⇒ 413 ``tunnel_request_too_large`` (requête) ou
     ``tunnel_response_too_large`` (réponse du pack) ;
  4. ISOLATION : deux packs = deux files (le job de A n'est jamais servi à B) ;
  5. JETONS : ``POST /api/comfy/draw-links`` accepte ``"tunnel": true`` sans
     configuration (pas de 412) et range ``pack_id`` ; SANS ce champ, le 412
     ``user_not_configured`` est conservé ;
  6. SECRETS : ni le jeton de dessin ni le jeton MCP du pack n'apparaissent dans
     les logs d'un aller-retour par le tunnel ;
  7. UI : ``GET /api/comfy/config`` expose le tunnel en 7 champs
     (``active, last_seen, pack_id, polling, pack_ready, pack_reason,
     last_miss``).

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
from tunnel_comfy import MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES

#: URL PUBLIQUE (TEST-NET-2) du pack d'un utilisateur : passe l'anti-SSRF.
USER_BASE = "https://198.51.100.10:8443"
USER_TOKEN = "mcp_USER_secret_0123456789"

TOKEN = "jetonTunnel01234567890"
TOKEN_B = "jetonTunnelB0123456789"

PAGE_HTML = "<!doctype html><h1>page de dessin (tunnel)</h1>"
#: PNG minimal (magie PNG + quelques octets) : image de session par le tunnel.
PNG_SESSION = b"\x89PNG\r\n\x1a\n" + b"image-de-session"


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
        if str(url).endswith("/image"):
            return _FakeResponse(200, PNG_SESSION,
                                 {"Content-Type": "image/png"})
        if str(url).endswith("/draw-session/" + TOKEN):
            return _FakeResponse(200, SESSION_JSON,
                                 {"Content-Type": "application/json"})
        return _FakeResponse(200, '{"width":64,"height":48}',
                             {"Content-Type": "application/json"})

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
    """Simule le pack : un long-poll par frame (``frames``), puis exécute la requête.

    Args:
        handler: ``callable(frame) -> frame résultat | None`` (``None`` : ne
            répond pas — simule un pack muet).
        frames: nombre de frames à servir (1 par défaut).
    """

    def __init__(self, client, headers, handler=None, pack_id="pack-1", wait=5,
                 frames=1):
        super().__init__(daemon=True)
        self.client = client
        self.headers = headers
        self.handler = handler
        self.pack_id = pack_id
        self.wait = wait
        self.frames = max(1, int(frames))
        self.frame = None
        self.frames_seen = []
        self.status = None
        self.result_status = None
        self.error = None

    def run(self):
        try:
            for _ in range(self.frames):
                resp = self.client.get(
                    f"/api/comfy/tunnel/poll?wait={self.wait}&pack_id={self.pack_id}",
                    headers=self.headers)
                self.status = resp.status_code
                if resp.status_code != 200:
                    return
                self.frame = resp.get_json()
                self.frames_seen.append(self.frame)
                if self.handler is None:
                    continue
                result = self.handler(self.frame)
                if result is None:
                    continue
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


def _pollers(user_id):
    """Nombre de long-polls EN ATTENTE pour un utilisateur (0 = pack muet)."""
    import tunnel_comfy

    with tunnel_comfy._LOCK:
        tunnel = tunnel_comfy._TUNNELS.get(user_id)
        return tunnel.pollers if tunnel else 0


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

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=PNG_SESSION, headers={"Content-Type": "image/png"}))
    pack.start()
    assert client.get("/api/comfy/draw/" + TOKEN + "/image").status_code == 200
    pack.join(3)

    frame = pack.frame
    assert frame["v"] == 1
    assert len(frame["id"]) == 36 and frame["id"].count("-") == 4  # uuid4
    assert frame["method"] == "GET"
    assert frame["path"] == "/aih/draw/" + TOKEN + "/image"
    assert frame["query"] == {}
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

def test_image_par_tunnel_sans_config_comfy(client, make_token, spy):
    """Tunnel actif + zéro config ``comfy_relays`` : l'image sort quand même."""
    headers = _bearer(make_token, "u-tunnel")
    _seed_draw_link(TOKEN, "u-tunnel")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body=PNG_SESSION,
        headers={"Content-Type": "image/png"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.data == PNG_SESSION
    # Corps intact, type conservé, jamais de cache.
    assert resp.headers["Content-Type"] == "image/png"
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


def test_upload_volumineux_par_tunnel_livre_la_frame_entiere(client, make_token, spy):
    """Un envoi de 2 Mio : la frame de POLL porte TOUT le corps (aucune troncature).

    Côté pack, une frame tronquée est un JSON illisible : la frame est jetée en
    silence, aucun résultat n'est déposé et l'app reçoit un 504
    ``tunnel_timeout`` alors que l'OUVERTURE (frame minuscule) fonctionne.
    Ici on verrouille le contrat AI-Helper : la frame servie au poll est
    complète, décodable, et le résultat du pack est bien relayé.
    """
    headers = _bearer(make_token, "u-upload-lourd")
    _seed_draw_link(TOKEN, "u-upload-lourd")
    _register_tunnel(client, headers)

    data = b"\x89PNG\r\n\x1a\n" + b"x" * (2 * 1024 * 1024)
    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, status=200, body='{"name":"drawing.png","uploads":1}',
        headers={"Content-Type": "application/json"}))
    pack.start()
    resp = _multipart(client, TOKEN, data=data)
    pack.join(5)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == {"name": "drawing.png", "uploads": 1}
    assert spy == []

    frame = pack.frame
    assert frame["method"] == "POST" and frame["path"] == "/aih/draw/" + TOKEN
    assert len(frame["body_b64"]) >= len(data) * 4 // 3
    corps = base64.b64decode(frame["body_b64"])
    assert data in corps, "le PNG doit arriver ENTIER dans la frame de poll"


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


def test_size_par_tunnel_sans_parametres_reprend_la_session(client, make_token, spy):
    """Sans réglages : le relais lit la SESSION par le tunnel, puis relaie les 6."""
    headers = _bearer(make_token, "u-size-session-tunnel")
    _seed_draw_link(TOKEN, "u-size-session-tunnel")
    _register_tunnel(client, headers)

    session = ('{"token":"' + TOKEN + '","state":"connected","width":1024,'
               '"height":1024,"mode":"crop","settings":{"model_type":"SDXL",'
               '"use_hd":true,"megapixels":2.5,"multiple_of":16,'
               '"aspect_ratio":"3:4","orientation":false}}')

    def handler(frame):
        if frame["path"] == "/aih/draw-session/" + TOKEN:
            return _frame_result(frame, status=200, body=session,
                                  headers={"Content-Type": "application/json"})
        return _frame_result(frame, status=200, body='{"width":832,"height":1216}',
                              headers={"Content-Type": "application/json"})

    pack = _Pack(client, headers, handler=handler, frames=2)
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/node-image/size")
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == {"width": 832, "height": 1216}
    chemins = [f["path"] for f in pack.frames_seen]
    assert chemins == ["/aih/draw-session/" + TOKEN, "/aih/node-image/size"]
    assert pack.frames_seen[1]["query"] == {
        "model_type": "SDXL", "use_hd": "true", "megapixels": "2.5",
        "multiple_of": "16", "aspect_ratio": "3:4", "orientation": "false",
    }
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
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_IMAGE_S", 0.6)

    # Aucun pack ne dépile : le job reste EN FILE.
    goulot = {}

    def _premier():
        goulot["resp"] = client.get("/api/comfy/draw/" + TOKEN + "/image")

    premier = threading.Thread(target=_premier, daemon=True)
    premier.start()
    assert _wait_for(lambda: _queue_len("u-busy") == 1), "le 1er job n'est pas en file"

    resp = client.get("/api/comfy/draw/" + TOKEN_B + "/image")
    assert resp.status_code == 503
    assert resp.headers["X-AIH-Reason"] == "tunnel_busy"

    premier.join(3)
    # Le job resté en file : AUCUN pack n'écoute le tunnel (le poll d'enregistrement
    # a rendu la main) ⇒ 504 ``tunnel_inactive`` (et non un « délai dépassé » qui
    # laisserait croire que le pack a été appelé).
    assert goulot["resp"].status_code == 504
    assert goulot["resp"].headers["X-AIH-Reason"] == "tunnel_inactive"
    assert "tunnel AI-Helper" in goulot["resp"].get_data(as_text=True)


def test_timeout_puis_repli_http_direct(client, make_token, spy, monkeypatch):
    """Le pack se tait : 504 ``tunnel_timeout``… puis l'appelant retombe en HTTP."""
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-repli")
    _seed_user_relay("u-repli")
    _seed_draw_link(TOKEN, "u-repli")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_IMAGE_S", 0.3)

    # Pack MUET : le poll prend le job et ne renvoie jamais de résultat.
    pack = _Pack(client, headers, handler=lambda f: None)
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.data == PNG_SESSION, "image servie par le repli HTTP"
    assert len(spy) == 1 and spy[0]["url"] == USER_BASE + "/aih/draw/" + TOKEN + "/image"
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN


def test_timeout_sans_repli_504_tunnel_timeout(client, make_token, monkeypatch):
    """Tunnel enregistré, plus AUCUN poll en attente, aucun repli HTTP ⇒ 504.

    Le motif est ``tunnel_inactive`` (le pack n'écoute pas le tunnel) et le
    message le dit en clair : rien à voir avec un délai dépassé.
    """
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-muet")
    _seed_draw_link(TOKEN, "u-muet")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_IMAGE_S", 0.2)

    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_inactive"
    assert "tunnel AI-Helper" in resp.get_data(as_text=True)


def test_pack_a_l_ecoute_mais_muet_504_tunnel_timeout(client, make_token, monkeypatch):
    """Un pack ÉCOUTE (long-poll en attente) mais ne rend rien ⇒ 504 ``tunnel_timeout``."""
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-ecoute-muette")
    _seed_draw_link(TOKEN, "u-ecoute-muette")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_IMAGE_S", 0.3)

    pack = _Pack(client, headers, handler=lambda f: None)
    pack.start()
    assert _wait_for(lambda: _pollers("u-ecoute-muette") == 1), "le pack doit écouter"
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_timeout"
    assert "répondu à temps par le tunnel" in resp.get_json()["error"]


def test_pack_sans_tunnel_declare_504_tunnel_not_started(client, make_token, monkeypatch):
    """Le pack a DÉCLARÉ ne pas avoir pu ouvrir le tunnel ⇒ 504 ``tunnel_not_started``.

    C'est le cas « credentials absents / serveur local inconnu côté pack » : le
    message doit dire QUOI renseigner, pas « n'a pas répondu à temps ».
    """
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-pas-de-tunnel")
    _seed_draw_link(TOKEN, "u-pas-de-tunnel")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": True, "pack_id": "pack-1",
                             "tunnel_ready": False,
                             "tunnel_reason": "no_api_key"},
                       headers=headers)
    assert resp.status_code == 200
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_JSON_S", 0.2)

    envoi = _multipart(client, TOKEN)
    assert envoi.status_code == 504
    assert envoi.headers["X-AIH-Reason"] == "tunnel_not_started"
    message = envoi.get_json()["error"]
    assert "clé API" in message, message

    # La vue publique du tunnel dit aussi POURQUOI (onglet ComfyUI).
    etat = client.get("/api/comfy/config", headers=headers).get_json()["tunnel"]
    assert etat["pack_ready"] is False
    assert etat["pack_reason"] == "no_api_key"


def test_pack_qui_refuse_403_tunnel_denied(client, make_token):
    headers = _bearer(make_token, "u-denied")
    _seed_draw_link(TOKEN, "u-denied")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers,
                 handler=lambda f: _frame_result(f, status=403, error="denied"))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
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


def test_corps_trop_gros_413_tunnel_request_too_large(client, make_token, monkeypatch):
    """Un corps au-delà du plafond de REQUÊTE est refusé AVANT le pack."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-gros")
    _seed_draw_link(TOKEN, "u-gros")
    _register_tunnel(client, headers)
    monkeypatch.setattr(tunnel_comfy, "MAX_REQUEST_BYTES", 1024)

    resp = _multipart(client, TOKEN, data=b"x" * 4096)
    assert resp.status_code == 413
    assert resp.headers["X-AIH-Reason"] == "tunnel_request_too_large", \
        "un refus de REQUÊTE ne doit pas être annoncé comme une réponse trop grosse"
    message = resp.get_json()["error"]
    assert "requête" in message and "12 Mio" in message, message


def test_resultat_trop_gros_413(client, make_token, monkeypatch):
    """Une frame résultat géante est plafonnée (le job est soldé, pas bloqué)."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-gros-resultat")
    _seed_draw_link(TOKEN, "u-gros-resultat")
    _register_tunnel(client, headers)
    monkeypatch.setattr(tunnel_comfy, "MAX_RESPONSE_BYTES", 1024)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=b"y" * 8192, headers={"Content-Type": "image/png"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack.join(3)

    assert resp.status_code == 413
    assert resp.headers["X-AIH-Reason"] == "tunnel_response_too_large"
    message = resp.get_json()["error"]
    assert "réponse" in message and "8 Mio" in message, message
    assert pack.result_status == 413


def test_plafonds_de_frame_alignes_sur_le_pack():
    """Bomes DÉCODÉES : requête 12 Mio (16 Mio de base64 du pack), réponse 8 Mio."""
    assert MAX_REQUEST_BYTES == 12 * 1024 * 1024
    assert MAX_RESPONSE_BYTES == 8 * 1024 * 1024


def test_en_tetes_non_autorises_ne_sont_pas_relayes(client, make_token):
    """Seuls les en-têtes listés par le relais sortent du paquet résultat du pack."""
    headers = _bearer(make_token, "u-headers")
    _seed_draw_link(TOKEN, "u-headers")
    _register_tunnel(client, headers)

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=PNG_SESSION,
        headers={"Content-Type": "image/png",
                 "Content-Security-Policy": "default-src 'none'",
                 "X-Injected": "pwned", "Set-Cookie": "session=attaque"}))
    pack.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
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
                   handler=lambda f: _frame_result(f, body=PNG_SESSION,
                                                   headers={"Content-Type": "image/png"}))
    pack_a.start()
    resp = client.get("/api/comfy/draw/" + TOKEN + "/image")
    pack_a.join(3)

    assert resp.status_code == 200
    # Le job de A porte bien le jeton de A, et le pack de B n'a rien reçu.
    assert pack_a.frame["path"] == "/aih/draw/" + TOKEN + "/image"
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
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_IMAGE_S", 0.3)

    assert client.get("/api/comfy/draw/" + TOKEN + "/image").status_code == 504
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

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body=PNG_SESSION, headers={"Content-Type": "image/png"}))
    pack.start()
    assert client.get("/api/comfy/draw/" + TOKEN + "/image").status_code == 200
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
    assert payload["tunnel"] == {"active": False, "last_seen": None, "pack_id": "",
                                "polling": False, "pack_ready": None,
                                "pack_reason": "", "last_miss": ""}

    _register_tunnel(client, headers, pack_id="atelier")
    payload = client.get("/api/comfy/config", headers=headers).get_json()
    assert payload["tunnel"]["active"] is True
    assert payload["tunnel"]["pack_id"] == "atelier"
    assert payload["tunnel"]["last_seen"] is not None
    # Aucun secret dans la vue publique du tunnel.
    assert set(payload["tunnel"]) == {"active", "last_seen", "pack_id", "polling",
                                     "pack_ready", "pack_reason", "last_miss"}


def test_tunnel_purge_apres_inactivite(client, make_token, monkeypatch):
    """Un tunnel sans poll depuis INACTIVE_TTL_S est oublié (et cesse d'être actif)."""
    import tunnel_comfy

    headers = _bearer(make_token, "u-purge")
    _register_tunnel(client, headers)
    assert tunnel_comfy.tunnel_active("u-purge") is True

    monkeypatch.setattr(tunnel_comfy, "INACTIVE_TTL_S", 0.0)
    assert tunnel_comfy.tunnel_active("u-purge") is False
    assert tunnel_comfy.tunnel_status("u-purge")["active"] is False


def test_un_tunnel_permanent_n_est_jamais_purge_pendant_son_long_poll(
        client, make_token, monkeypatch):
    """Le tunnel PERMANENT du pack ne doit pas être purgé entre deux polls.

    ``last_seen`` est remis à jour PENDANT toute l'attente du long-poll (au plus
    une seconde d'écart) : un TTL volontairement minuscule (1,5 s) ne suffit
    donc pas à purger un pack vivant, même sur un ``wait`` de 4 s.
    """
    import tunnel_comfy

    headers = _bearer(make_token, "u-permanent")
    monkeypatch.setattr(tunnel_comfy, "INACTIVE_TTL_S", 1.5)
    holder = {}

    def _long_poll():
        holder["resp"] = client.get(
            "/api/comfy/tunnel/poll?wait=4&pack_id=pack-permanent",
            headers=headers)

    thread = threading.Thread(target=_long_poll, daemon=True)
    thread.start()
    assert _wait_for(lambda: _pollers("u-permanent") >= 1)
    # 2,2 s d'attente = bien plus que le TTL (1,5 s) : sans le rafraîchissement
    # de ``last_seen``, le tunnel serait purgé et redeviendrait inactif.
    time.sleep(2.2)
    assert tunnel_comfy.tunnel_active("u-permanent") is True
    assert tunnel_comfy.tunnel_status("u-permanent")["polling"] is True
    thread.join(timeout=6)
    assert holder["resp"].status_code == 204
    assert tunnel_comfy.tunnel_active("u-permanent") is True


# ── 8. Contrat de l'APP NATIVE par le TUNNEL ───────────────────────────
#
# Le pack a supprimé sa page web : l'app appelle /draw/<jeton>/image (ouverture
# + image), /draw/<jeton>/connect (idempotent) et /draw-session/<jeton> (sonde).
# La whitelist du tunnel côté pack admet ces chemins : les tests ci-dessous
# prouvent que la FRAME porte le bon chemin et que la réponse (binaire, 204,
# JSON) revient par le tunnel, sans aucun appel HTTP direct.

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


# ── 8. Diagnostics du tunnel : motif + message actionnable ─────────────

def test_node_image_size_sans_repli_504_motif_et_message(client, make_token, monkeypatch):
    """La résolution cible ne doit JAMAIS exploser en 500 quand le tunnel est muet.

    Régression : le contrôle de repli référençait une variable ``target`` hors
    portée → ``NameError`` → 500 « Internal Server Error » au lieu d'un 504
    motivé (l'app recevait une erreur illisible à l'ouverture du dessin).
    """
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-size-muet")
    _seed_draw_link(TOKEN, "u-size-muet")
    _register_tunnel(client, headers)
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_JSON_S", 0.2)

    resp = client.get("/api/comfy/draw/" + TOKEN + "/node-image/size?model_type=SDXL")
    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_inactive"
    assert "tunnel AI-Helper" in resp.get_json()["error"]


def test_envoi_sans_poller_transforme_le_504_en_tunnel_inactive(client, make_token,
                                                               monkeypatch):
    """Un envoi sans pack à l'écoute répond VITE (pas 35 s) avec un motif clair.

    ``TUNNEL_TIMEOUT_UPLOAD_S`` vaut 35 s : sans la grâce ``POLLER_GRACE_S``, le
    téléphone attendait 35 s pour un 504 « n'a pas répondu à temps » alors que
    personne n'écoutait le tunnel.
    """
    import tunnel_comfy
    from routes import comfy as comfy_routes

    headers = _bearer(make_token, "u-envoi-vite")
    _seed_draw_link(TOKEN, "u-envoi-vite")
    _register_tunnel(client, headers)          # poll wait=0 → plus aucun poller
    assert _pollers("u-envoi-vite") == 0
    monkeypatch.setattr(comfy_routes, "TUNNEL_TIMEOUT_UPLOAD_S", 30.0)

    debut = time.monotonic()
    resp = _multipart(client, TOKEN)
    duree = time.monotonic() - debut

    assert resp.status_code == 504
    assert resp.headers["X-AIH-Reason"] == "tunnel_inactive"
    assert "tunnel AI-Helper" in resp.get_json()["error"]
    assert duree < tunnel_comfy.POLLER_GRACE_S + 2.0, (
        f"l'envoi a attendu {duree:.1f} s alors qu'aucun pack n'écoute")


def test_pack_qui_declare_son_tunnel_est_visible_dans_la_config(client, make_token):
    """``tunnel_ready``/``tunnel_reason`` du pack remontent dans la vue publique."""
    headers = _bearer(make_token, "u-declare")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": True, "pack_id": "pack-1",
                             "tunnel_ready": False, "tunnel_reason": "no_loopback"},
                       headers=headers)
    assert resp.status_code == 200
    tunnel = client.get("/api/comfy/config", headers=headers).get_json()["tunnel"]
    assert tunnel["pack_ready"] is False
    assert tunnel["pack_reason"] == "no_loopback"

    # Le pack redémarre et déclare cette fois un tunnel prêt : l'état suit.
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "tunnel": True, "pack_id": "pack-1",
                             "tunnel_ready": True},
                       headers=headers)
    assert resp.status_code == 200
    tunnel = client.get("/api/comfy/config", headers=headers).get_json()["tunnel"]
    assert tunnel["pack_ready"] is True
    assert tunnel["pack_reason"] == ""
