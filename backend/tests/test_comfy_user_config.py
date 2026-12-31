"""Tests du relais ComfyUI PAR UTILISATEUR (config par compte + jetons de dessin).

Ce que ces tests PROUVENT (et non pas affirment) :

  1. TABLES : ``comfy_relays`` / ``comfy_draw_links`` existent, la migration
     ``_migrate_comfy_relays`` est IDEMPOTENTE et ne recopie JAMAIS la config
     admin vers un utilisateur ;
  2. RÉSOLUTION : ``resolve_comfy_config`` suit l'ordre user → global → env →
     none, et le repli global est coupé par ``comfy_global_fallback=0`` ;
  3. SSRF : une ``base_url`` saisie par un NON-ADMIN est refusée en ``http://``,
     vers une IP privée hors opt-in, vers 169.254.0.0/16 même avec opt-in, avec
     credentials embarquées ; l'opt-in admin (réglage ou env) l'accepte ; à
     l'exécution, une URL enregistrée devenue refusée donne
     ``X-AIH-Reason: host_forbidden`` ;
  4. JETONS : ``POST /api/comfy/draw-links`` valide le jeton (400 sans ligne),
     borne ``expires``, refuse un compte non configuré (412
     ``user_not_configured``) SAUF s'il déclare ``"tunnel": true`` (tunnel
     inverse, cf. ``test_comfy_tunnel.py``), UPSERT sans changement de
     propriétaire, purge des expirés ; ``DELETE`` ne supprime que ses propres
     jetons ;
  5. ROUTAGE PUBLIC : ``POST /api/comfy/draw/<jeton>`` (et ``GET …/image``)
     appellent le pack du PROPRIÉTAIRE du jeton (URL + jeton MCP de CET
     utilisateur) ; ``GET /api/comfy/draw/<jeton>`` est une page d'information
     (aucun appel au pack) ; jeton inconnu ⇒ réponse générique +
     ``token_unknown`` sans repli, ou config globale avec repli (POST) ;
  6. ``/api/comfy/config`` : CRUD masqué (le jeton ne ressort jamais), ``user_id``
     du corps IGNORÉ, 401 sans authentification ;
  7. ``node-image/size`` par jeton (+ l'ancienne route globale conservée) et
     monitoring par utilisateur.

Contrôles négatifs par mutation — chacun DOIT faire rougir ce fichier :
  R-config  résolution sans la ligne utilisateur                → test_*user* ;
  R-ssrf    validation d'URL retirée à l'enregistrement          → test_url_* ;
  R-oracle  jeton inconnu distingué d'un compte non configuré    → test_jeton_* ;
  R-masque  jeton MCP renvoyé en clair par GET /api/comfy/config  → test_config_* ;
  R-auth    garde retirée sur /api/comfy/config|draw-links       → test_*_401.
"""

import base64
import logging
import socket
import threading

import pytest
from db import get_db

#: URL PUBLIQUE (TEST-NET-2 : ni privée ni réservée côté ``ipaddress``) du pack
#: d'un utilisateur : elle passe la validation anti-SSRF sans opt-in.
USER_BASE = "https://198.51.100.10:8443"
USER_BASE_2 = "https://203.0.113.7:9443"
USER_TOKEN = "mcp_USER_secret_0123456789"
GLOBAL_BASE = "http://comfy.local:8188"
GLOBAL_TOKEN = "mcp_GLOBAL_secret_9876543210"

TOKEN = "jetonDessin01234567890"
TOKEN_B = "jetonDessinB0123456789"
TOKEN_C = "jetonDessinC0123456789"


# ── Doublures HTTP ────────────────────────────────────────────────────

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
    """Espion des appels sortants (``requests.get`` / ``requests.post``)."""
    calls = []

    def _fake_get(url, **kwargs):
        calls.append({"method": "GET", "url": url, **kwargs})
        if str(url).endswith("/aih/node-image/size"):
            return _FakeResponse(200, '{"width":64,"height":48}',
                                 {"Content-Type": "application/json"})
        if str(url).endswith("/aih/monitor"):
            return _FakeResponse(200, '{"queue":{"running_count":0}}',
                                 {"Content-Type": "application/json"})
        if str(url).endswith("/image"):
            return _FakeResponse(200, b"\x89PNG\r\n\x1a\n-session",
                                 {"Content-Type": "image/png"})
        return _FakeResponse(200, '{"state":"connected"}',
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
    """Réglages, lignes utilisateur, jetons et cache remis à zéro.

    Dépend de la fixture session ``app`` : elle garantit que la base de test
    (tables + migrations) est initialisée AVANT le nettoyage.
    """
    from routes.comfy import vider_cache_monitor
    from tunnel_comfy import reset as reset_tunnels

    monkeypatch.delenv("COMFY_BASE_URL", raising=False)
    monkeypatch.delenv("COMFY_MCP_TOKEN", raising=False)
    monkeypatch.delenv("AIH_ALLOW_PRIVATE_COMFY_HOSTS", raising=False)
    monkeypatch.delenv("COMFY_DRAW_LINK_TTL_MAX_S", raising=False)
    _clear_all()
    vider_cache_monitor()
    reset_tunnels()
    yield
    _clear_all()
    vider_cache_monitor()
    reset_tunnels()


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


def _write_setting(key, value):
    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()
    finally:
        conn.close()


def _configure_global(base_url=GLOBAL_BASE, token=GLOBAL_TOKEN):
    from security.crypto import encrypt_api_key

    _write_setting("comfy_base_url", base_url.rstrip("/"))
    if token:
        _write_setting("comfy_mcp_token", encrypt_api_key(token))


def _seed_user_relay(user_id, base_url=USER_BASE, token=USER_TOKEN, enabled=1,
                     label="Mon pack"):
    from security.crypto import encrypt_api_key

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_relays (user_id, base_url, mcp_token_encrypted, "
            "label, enabled) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(user_id) DO UPDATE SET base_url = excluded.base_url, "
            "mcp_token_encrypted = excluded.mcp_token_encrypted, "
            "label = excluded.label, enabled = excluded.enabled",
            (user_id, base_url, encrypt_api_key(token) if token else "", label,
             int(enabled)),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_draw_link(token, user_id, expires_in=600):
    import time as _time

    from routes.comfy import _iso_utc

    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO comfy_draw_links (token, user_id, expires_at) VALUES (?, ?, ?) "
            "ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, "
            "expires_at = excluded.expires_at",
            (token, user_id, _iso_utc(_time.time() + expires_in)),
        )
        conn.commit()
    finally:
        conn.close()


def _multipart(client, token, data=b"\x89PNG\r\n\x1a\n-faux-png"):
    import io

    payload = {"data": (io.BytesIO(data), "drawing.png"),
               "model_type": "SDXL"}
    return client.post("/api/comfy/draw/" + token, data=payload,
                       content_type="multipart/form-data")


# ── 1. Tables + migration ─────────────────────────────────────────────

def test_tables_comfy_existent():
    conn = get_db()
    try:
        relays = [r[1] for r in conn.execute("PRAGMA table_info(comfy_relays)").fetchall()]
        links = [r[1] for r in conn.execute("PRAGMA table_info(comfy_draw_links)").fetchall()]
    finally:
        conn.close()
    for col in ("user_id", "base_url", "mcp_token_encrypted", "label", "enabled",
                "created_at", "updated_at"):
        assert col in relays, f"colonne comfy_relays manquante : {col}"
    for col in ("token", "user_id", "expires_at", "created_at", "pack_id"):
        assert col in links, f"colonne comfy_draw_links manquante : {col}"


def test_migration_comfy_relays_est_idempotente():
    """Deux passages de la migration sur la même base : aucune erreur."""
    from db.init import _create_indexes, _migrate_comfy_relays

    conn = get_db()
    try:
        _migrate_comfy_relays(conn)
        _migrate_comfy_relays(conn)
        _create_indexes(conn)
        conn.commit()
        index = conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'index' "
            "AND name = 'idx_comfy_draw_links_expires'"
        ).fetchone()
    finally:
        conn.close()
    assert index is not None


def test_migration_ajoute_les_colonnes_manquantes():
    """Une table ancienne (colonnes absentes) est complétée, sans perte."""
    from db.init import _migrate_comfy_relays

    conn = get_db()
    try:
        conn.execute("DROP TABLE IF EXISTS comfy_relays_old")
        conn.execute("CREATE TABLE comfy_relays_old (user_id TEXT PRIMARY KEY)")
        # On joue la migration sur la VRAIE table après l'avoir appauvrie.
        conn.execute("DROP TABLE comfy_relays")
        conn.execute("CREATE TABLE comfy_relays (user_id TEXT PRIMARY KEY)")
        conn.execute("INSERT INTO comfy_relays (user_id) VALUES ('u-migre')")
        _migrate_comfy_relays(conn)
        cols = [r[1] for r in conn.execute("PRAGMA table_info(comfy_relays)").fetchall()]
        row = conn.execute(
            "SELECT base_url, enabled FROM comfy_relays WHERE user_id = 'u-migre'"
        ).fetchone()
        conn.commit()
    finally:
        conn.execute("DROP TABLE IF EXISTS comfy_relays_old")
        conn.close()
    for col in ("base_url", "mcp_token_encrypted", "label", "enabled",
                "created_at", "updated_at"):
        assert col in cols
    assert row["base_url"] == ""
    assert row["enabled"] == 1


def test_migration_ne_copie_pas_la_config_admin_vers_un_utilisateur():
    """AUCUNE copie automatique de app_settings.comfy_base_url vers comfy_relays."""
    from db.init import _migrate_comfy_relays

    _configure_global()
    _ensure_user("u-copie")
    conn = get_db()
    try:
        _migrate_comfy_relays(conn)
        conn.commit()
        count = conn.execute("SELECT COUNT(*) FROM comfy_relays").fetchone()[0]
    finally:
        conn.close()
    assert count == 0


# ── 2. Résolution de la config ────────────────────────────────────────

def test_resolve_config_utilisateur_dabord():
    from routes.comfy import resolve_comfy_config

    _configure_global()
    _seed_user_relay("u1", base_url=USER_BASE + "/", token=USER_TOKEN)
    base, token, source = resolve_comfy_config("u1")
    assert source == "user"
    assert base == USER_BASE            # slash final normalisé
    assert token == USER_TOKEN          # jeton déchiffré de CET utilisateur


def test_resolve_config_repli_global_puis_env():
    from routes.comfy import resolve_comfy_config

    assert resolve_comfy_config("u2") == ("", "", "none")
    _configure_global()
    assert resolve_comfy_config("u2") == (GLOBAL_BASE, GLOBAL_TOKEN, "global")
    _write_setting("comfy_base_url", "")
    assert resolve_comfy_config("u2") == ("", "", "none")


def test_resolve_config_env_quand_reglage_vide(monkeypatch):
    from routes.comfy import resolve_comfy_config

    monkeypatch.setenv("COMFY_BASE_URL", "https://comfy.env.fr/")
    monkeypatch.setenv("COMFY_MCP_TOKEN", "env_token_123456")
    assert resolve_comfy_config("u2") == ("https://comfy.env.fr", "env_token_123456", "env")


def test_resolve_config_repli_coupe():
    from routes.comfy import resolve_comfy_config

    _configure_global()
    _write_setting("comfy_global_fallback", "0")
    assert resolve_comfy_config("u2") == ("", "", "none")
    # ... mais la config de l'utilisateur, elle, reste utilisée.
    _seed_user_relay("u3")
    assert resolve_comfy_config("u3")[2] == "user"


def test_resolve_config_ligne_desactivee_ou_vide():
    from routes.comfy import resolve_comfy_config

    _configure_global()
    _seed_user_relay("u4", enabled=0)
    assert resolve_comfy_config("u4")[2] == "global"
    _seed_user_relay("u5", base_url="")
    assert resolve_comfy_config("u5")[2] == "global"


# ── 3. Validation anti-SSRF d'une base_url utilisateur ────────────────

@pytest.mark.parametrize("bad_url", [
    "http://198.51.100.10:8443",                 # http hors opt-in
    "https://192.168.1.10:8443",                 # IP privée
    "https://10.0.0.5",                          # IP privée
    "https://169.254.169.254/latest/meta-data",  # link-local (métadonnées)
    "https://user:pass@198.51.100.10",           # credentials embarquées
    "file:///etc/passwd",                        # schéma interdit
])
def test_url_utilisateur_refusee_a_l_enregistrement(client, make_token, bad_url):
    from routes.comfy import comfy_user_row

    headers = _bearer(make_token, "u-ssrf")
    resp = client.post("/api/comfy/config", json={"base_url": bad_url}, headers=headers)
    assert resp.status_code == 400, resp.get_data(as_text=True)
    error = resp.get_json()["error"]
    # Message ACTIONNABLE (jamais un reflet de l'URL saisie).
    assert ("comfy_allow_private_hosts" in error) or ("http://" in error)
    assert bad_url not in error
    assert comfy_user_row("u-ssrf") is None, "aucune ligne ne doit être créée"


def test_url_utilisateur_169_254_refusee_meme_avec_optin(client, make_token):
    """Le link-local est interdit EN DUR : l'opt-in ne l'autorise pas."""
    headers = _bearer(make_token, "u-meta")
    _write_setting("comfy_allow_private_hosts", "169.254.0.0/16")
    resp = client.post("/api/comfy/config",
                       json={"base_url": "https://169.254.169.254"},
                       headers=headers)
    assert resp.status_code == 400
    assert "interdite" in resp.get_json()["error"]


def test_url_utilisateur_privee_acceptee_avec_optin(client, make_token):
    """Opt-in admin (réglage) : un pack sur le LAN est accepté."""
    from routes.comfy import comfy_user_row

    headers = _bearer(make_token, "u-lan")
    _write_setting("comfy_allow_private_hosts", "192.168.1.0/24")
    resp = client.post("/api/comfy/config",
                       json={"base_url": "http://192.168.1.20:8188"},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert comfy_user_row("u-lan")["base_url"] == "http://192.168.1.20:8188"


def test_url_utilisateur_privee_acceptee_par_env(client, make_token, monkeypatch):
    monkeypatch.setenv("AIH_ALLOW_PRIVATE_COMFY_HOSTS", "comfy.local")
    headers = _bearer(make_token, "u-env")
    resp = client.post("/api/comfy/config",
                       json={"base_url": "http://comfy.local:8188"},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)


def test_url_utilisateur_dns_prive_refusee(client, make_token, monkeypatch):
    """Anti DNS-rebinding : un hôte dont le DNS résout en privé est refusé."""
    def _fake_getaddrinfo(host, *args, **kwargs):
        if str(host).lower() == "rebind.example.com":
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 443))]
        raise socket.gaierror(-2, "Name or service not known")

    monkeypatch.setattr("socket.getaddrinfo", _fake_getaddrinfo)
    headers = _bearer(make_token, "u-rebind")
    resp = client.post("/api/comfy/config",
                       json={"base_url": "https://rebind.example.com"},
                       headers=headers)
    assert resp.status_code == 400


def test_url_admin_non_soumise_a_la_politique_utilisateur(client, make_token):
    """Un ADMIN garde la confiance : http:// et IP privée acceptés."""
    from routes.comfy import comfy_user_row

    headers = _bearer(make_token, "u-admin-1", role="admin")
    resp = client.post("/api/comfy/config",
                       json={"base_url": "http://192.168.1.30:8188"},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert comfy_user_row("u-admin-1")["base_url"] == "http://192.168.1.30:8188"


def test_url_enregistree_devenue_refusee_donne_host_forbidden(client, spy):
    """Une URL enregistrée puis interdite (opt-in retiré) est bloquée à l'exécution."""
    _seed_user_relay("u-purge", base_url="http://192.168.1.20:8188", token=USER_TOKEN)
    _seed_draw_link(TOKEN, "u-purge")
    resp = _multipart(client, TOKEN)
    assert resp.status_code == 403
    assert resp.headers["X-AIH-Reason"] == "host_forbidden"
    assert spy == [], "aucun appel sortant ne doit partir vers un hôte refusé"


# ── 3bis. URL utilisateur refusée : repli (tunnel/global) puis message actionnable ──

#: URL saisie dans l'onglet « ComfyUI » d'AI-Helper par un non-admin : http + IP
#: privée, sans opt-in ⇒ refusée à l'exécution (``host_forbidden``).
PRIVATE_USER_BASE = "http://10.10.0.5:9001"


def _seed_refused_user_relay(user_id, token=USER_TOKEN):
    """Config utilisateur que la politique anti-SSRF refuse (http + IP privée)."""
    _seed_user_relay(user_id, base_url=PRIVATE_USER_BASE, token=token)


def _register_tunnel(client, headers, pack_id="pack-1"):
    """Enregistre le tunnel SANS job : un poll ``wait=0`` répond 204."""
    resp = client.get(f"/api/comfy/tunnel/poll?wait=0&pack_id={pack_id}",
                      headers=headers)
    assert resp.status_code == 204
    return resp


def _frame_result(frame, status=200, body=b"", headers=None):
    """Frame RÉSULTAT conforme au contrat, pour une frame requête donnée."""
    if isinstance(body, str):
        body = body.encode("utf-8")
    return {
        "id": frame["id"],
        "status": status,
        "headers": headers or {"Content-Type": "text/html; charset=utf-8"},
        "body_b64": base64.b64encode(body).decode("ascii") if body else None,
        "error": None,
    }


class _Pack(threading.Thread):
    """Simule le pack : UN long-poll, puis exécute la requête reçue."""

    def __init__(self, client, headers, handler, pack_id="pack-1", wait=5):
        super().__init__(daemon=True)
        self.client = client
        self.headers = headers
        self.handler = handler
        self.pack_id = pack_id
        self.wait = wait
        self.frame = None
        self.error = None

    def run(self):
        try:
            resp = self.client.get(
                f"/api/comfy/tunnel/poll?wait={self.wait}&pack_id={self.pack_id}",
                headers=self.headers)
            if resp.status_code != 200:
                return
            self.frame = resp.get_json()
            result = self.handler(self.frame)
            if result is not None:
                self.client.post("/api/comfy/tunnel/result", json=result,
                                 headers=self.headers)
        except Exception as exc:  # pragma: no cover - remonté par le test
            self.error = exc


def test_url_utilisateur_refusee_tunnel_actif_ne_renvoie_pas_403(client, make_token,
                                                                spy):
    """Tunnel actif : l'URL utilisateur refusée n'empêche plus le dessin relayé.

    C'est le cas du constat : le pack de l'utilisateur est connecté au tunnel
    inverse, son ancienne URL ``http://10.10.0.5:9001`` est refusée par la
    politique, et le relais doit servir le dessin par le tunnel (200, pas 403).
    """
    headers = _bearer(make_token, "u-priv-tunnel")
    _seed_refused_user_relay("u-priv-tunnel")
    _seed_draw_link(TOKEN, "u-priv-tunnel")
    _register_tunnel(client, headers, pack_id="poste-priv")

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body='{"name":"drawing.png"}',
        headers={"Content-Type": "application/json"}))
    pack.start()
    resp = _multipart(client, TOKEN)
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == {"name": "drawing.png"}
    assert pack.frame["path"] == "/aih/draw/" + TOKEN
    assert spy == [], "aucun appel HTTP direct vers l'URL refusée"


def test_url_utilisateur_refusee_sans_repli_403_et_message_actionnable(client, make_token,
                                                                      spy):
    """Ni tunnel ni repli : 403 ``host_forbidden`` + message qui dit QUOI FAIRE."""
    headers = _bearer(make_token, "u-priv-seul")
    _seed_refused_user_relay("u-priv-seul")
    _seed_draw_link(TOKEN, "u-priv-seul")

    # La page du lien de dessin est une simple information (aucun appel au pack).
    page = client.get("/api/comfy/draw/" + TOKEN)
    assert page.status_code == 200
    assert "AI-Helper Companion" in page.get_data(as_text=True)

    image = client.get("/api/comfy/draw/" + TOKEN + "/image")
    assert image.status_code == 403
    assert image.headers["X-AIH-Reason"] == "host_forbidden"
    assert "mode direct" in image.get_json()["error"]

    upload = _multipart(client, TOKEN)
    assert upload.status_code == 403
    assert upload.headers["X-AIH-Reason"] == "host_forbidden"
    message = upload.get_json()["error"]
    assert "paramètres de l'app" in message, "le message doit proposer le mode direct"
    assert "comfy_allow_private_hosts" in message, "...ou l'opt-in admin"
    assert spy == [], "aucun appel sortant ne doit partir vers un hôte refusé"


def test_url_utilisateur_refusee_repli_global_utilise(client, make_token, spy):
    """Un repli global valable (comfy_base_url) est utilisé au lieu d'un 403."""
    _configure_global()
    _ensure_user("u-priv-repli")
    _seed_refused_user_relay("u-priv-repli")
    _seed_draw_link(TOKEN_B, "u-priv-repli")

    resp = _multipart(client, TOKEN_B)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert spy and spy[0]["url"] == GLOBAL_BASE + "/aih/draw/" + TOKEN_B


def test_url_utilisateur_refusee_repli_coupe_403(client, make_token, spy):
    """``comfy_global_fallback=0`` : pas de repli, donc 403 actionnable."""
    _configure_global()
    _write_setting("comfy_global_fallback", "0")
    _ensure_user("u-priv-coupe")
    _seed_refused_user_relay("u-priv-coupe")
    _seed_draw_link(TOKEN_C, "u-priv-coupe")

    resp = _multipart(client, TOKEN_C)
    assert resp.status_code == 403
    assert resp.headers["X-AIH-Reason"] == "host_forbidden"
    assert spy == []


def test_monitoring_url_utilisateur_refusee_tunnel_actif(client, make_token, spy):
    """Monitoring : tunnel actif ⇒ pas de 403 host_forbidden sur l'URL refusée."""
    headers = _bearer(make_token, "u-priv-mon-tunnel")
    _seed_refused_user_relay("u-priv-mon-tunnel")
    _register_tunnel(client, headers, pack_id="poste-mon")

    pack = _Pack(client, headers, handler=lambda f: _frame_result(
        f, body='{"queue":{"running_count":0}}',
        headers={"Content-Type": "application/json"}))
    pack.start()
    resp = client.get("/api/comfy/monitor", headers=headers)
    pack.join(3)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json()["queue"] == {"running_count": 0}
    assert spy == []


def test_monitoring_url_utilisateur_refusee_repli_global(client, make_token, spy):
    """Monitoring : le repli global évite le 403 et l'appel sort vers GLOBAL_BASE."""
    _configure_global()
    headers = _bearer(make_token, "u-priv-mon-repli")
    _seed_refused_user_relay("u-priv-mon-repli")

    resp = client.get("/api/comfy/monitor", headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert spy and spy[0]["url"] == GLOBAL_BASE + "/aih/monitor"


def test_monitoring_url_utilisateur_refusee_sans_repli_403_actionnable(client, make_token,
                                                                       spy):
    """Monitoring : sans tunnel ni repli, 403 ``host_forbidden`` + message utile."""
    headers = _bearer(make_token, "u-priv-mon-seul")
    _seed_refused_user_relay("u-priv-mon-seul")

    resp = client.get("/api/comfy/monitor", headers=headers)
    assert resp.status_code == 403
    assert resp.headers["X-AIH-Reason"] == "host_forbidden"
    message = resp.get_json()["error"]
    assert "paramètres de l'app" in message and "comfy_allow_private_hosts" in message
    assert spy == []


# ── 4. Jetons de dessin : POST /api/comfy/draw-links ──────────────────

def test_draw_links_401_sans_authentification(client, spy):
    assert client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": 0}).status_code == 401
    assert client.delete("/api/comfy/draw-links/" + TOKEN).status_code == 401
    assert spy == []


@pytest.mark.parametrize("bad_token", ["court", TOKEN + "X", TOKEN[:-1] + "!",
                                       TOKEN[:10] + "." + TOKEN[:9], 42, None])
def test_draw_links_token_invalide_400(client, make_token, bad_token):
    headers = _bearer(make_token, "u-link")
    _seed_user_relay("u-link")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": bad_token, "expires": 0}, headers=headers)
    assert resp.status_code == 400
    conn = get_db()
    try:
        count = conn.execute("SELECT COUNT(*) FROM comfy_draw_links").fetchone()[0]
    finally:
        conn.close()
    assert count == 0


def test_draw_links_412_si_compte_non_configure(client, make_token):
    headers = _bearer(make_token, "u-vide")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": 0}, headers=headers)
    assert resp.status_code == 412
    body = resp.get_json()
    assert body["reason"] == "user_not_configured"
    assert body["error"]
    # Le motif est AUSSI dans l'en-tête : le pack (qui lit le corps) et les
    # autres clients savent POURQUOI le lien de dessin n'est pas enregistré.
    assert resp.headers["X-AIH-Reason"] == "user_not_configured"


def test_draw_links_400_porte_le_motif_dans_le_corps_et_l_en_tete(client, make_token):
    headers = _bearer(make_token, "u-link-motif")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": "court", "expires": 0}, headers=headers)
    assert resp.status_code == 400
    assert resp.get_json()["reason"] == "bad_request"
    assert resp.headers["X-AIH-Reason"] == "bad_request"


def test_draw_links_412_si_repli_coupe_et_pas_de_config(client, make_token):
    _configure_global()
    _write_setting("comfy_global_fallback", "0")
    headers = _bearer(make_token, "u-sans-config")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN}, headers=headers)
    assert resp.status_code == 412


def test_draw_links_enregistre_et_borne_expires(client, make_token):
    import time as _time

    headers = _bearer(make_token, "u-ok")
    _seed_user_relay("u-ok")
    now = _time.time()

    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": now + 999999}, headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    body = resp.get_json()
    assert body["status"] == "ok"
    # Plafonné à DRAW_LINK_TTL_MAX_S (24 h) : la session de dessin du pack peut
    # vivre aussi longtemps que la node ComfyUI reste ouverte, mais pas au-delà.
    assert body["expires_at"] <= int(now) + 86401
    assert body["expires_at"] > int(now) + 3600, "un expires de 2 h doit passer"

    # Un expires déjà passé n'est jamais conservé tel quel : ramené à maintenant,
    # donc immédiatement expiré et purgé à l'appel suivant.
    assert client.post("/api/comfy/draw-links",
                       json={"token": TOKEN_B, "expires": now - 5000},
                       headers=headers).status_code == 200
    assert client.post("/api/comfy/draw-links",
                       json={"token": TOKEN_C, "expires": now + 600},
                       headers=headers).status_code == 200

    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT token, user_id FROM comfy_draw_links ORDER BY token"
        ).fetchall()
    finally:
        conn.close()
    # TOKEN_B (expiré sur-le-champ) a été purgé par l'appel suivant.
    assert [r["token"] for r in rows] == [TOKEN, TOKEN_C]
    assert all(r["user_id"] == "u-ok" for r in rows)


def test_draw_links_expires_tres_lointain_borne_a_la_nouvelle_max(client, make_token):
    """Un expires très lointain est accepté ET ramené au plafond (24 h).

    La session de dessin n'a plus de limite de temps côté pack (elle vit tant
    que la node ComfyUI reste ouverte) : l'ancien plafond d'une heure jetait
    silencieusement une session d'une soirée. Le plafond reste nécessaire pour
    qu'un pack bavard ne pose pas un jeton éternel.
    """
    import time as _time

    from routes.comfy import DRAW_LINK_TTL_MAX_S

    headers = _bearer(make_token, "u-long")
    _seed_user_relay("u-long")
    now = _time.time()

    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": now + 10 * 365 * 86400},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    expires_at = resp.get_json()["expires_at"]
    assert expires_at <= int(now) + int(DRAW_LINK_TTL_MAX_S) + 1
    assert expires_at >= int(now) + int(DRAW_LINK_TTL_MAX_S) - 5
    assert DRAW_LINK_TTL_MAX_S == 86400, "plafond par défaut : 24 h"

    # Le jeton reste résolvable (lookup + purge paresseuse ne le coupent pas).
    from routes.comfy import draw_link_user_id
    assert draw_link_user_id(TOKEN) == "u-long"
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT expires_at FROM comfy_draw_links WHERE token = ?", (TOKEN,)
        ).fetchone()
    finally:
        conn.close()
    assert row is not None, "la purge paresseuse ne doit pas emporter un lien long"


def test_draw_links_plafond_pilote_par_env(client, make_token, monkeypatch):
    """``COMFY_DRAW_LINK_TTL_MAX_S`` pilote le plafond (défaut 86400 s)."""
    import time as _time

    headers = _bearer(make_token, "u-env")
    _seed_user_relay("u-env")
    now = _time.time()

    monkeypatch.setenv("COMFY_DRAW_LINK_TTL_MAX_S", "120")
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": now + 7200},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json()["expires_at"] <= int(now) + 121

    # Sans « expires » : le défaut est maintenant + plafond courant.
    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN_B}, headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json()["expires_at"] <= int(now) + 121

    # Valeur d'environnement absurde → retour au défaut (86400), jamais 0/infini.
    from routes.comfy import DRAW_LINK_TTL_MAX_S, draw_link_ttl_max_s

    monkeypatch.setenv("COMFY_DRAW_LINK_TTL_MAX_S", "n'importe quoi")
    assert draw_link_ttl_max_s() == float(DRAW_LINK_TTL_MAX_S)
    monkeypatch.setenv("COMFY_DRAW_LINK_TTL_MAX_S", "-10")
    assert draw_link_ttl_max_s() == float(DRAW_LINK_TTL_MAX_S)
    monkeypatch.setenv("COMFY_DRAW_LINK_TTL_MAX_S", "0")
    assert draw_link_ttl_max_s() == float(DRAW_LINK_TTL_MAX_S)
    monkeypatch.setenv("COMFY_DRAW_LINK_TTL_MAX_S", "inf")
    assert draw_link_ttl_max_s() == float(DRAW_LINK_TTL_MAX_S)


def test_draw_links_upsert_ne_change_pas_de_proprietaire(client, make_token):
    _bearer(make_token, "u-a")
    headers_b = _bearer(make_token, "u-b")
    _seed_user_relay("u-a")
    _seed_user_relay("u-b")
    _seed_draw_link(TOKEN, "u-a")

    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN, "expires": 0}, headers=headers_b)
    assert resp.status_code == 200

    conn = get_db()
    try:
        rows = conn.execute("SELECT token, user_id FROM comfy_draw_links").fetchall()
    finally:
        conn.close()
    assert len(rows) == 1, "l'UPSERT ne doit pas dupliquer le jeton"
    assert rows[0]["user_id"] == "u-a", "le propriétaire d'un jeton ne change pas"


def test_draw_links_purge_les_expires(client, make_token):
    headers = _bearer(make_token, "u-purge2")
    _seed_user_relay("u-purge2")
    _seed_draw_link(TOKEN, "u-purge2", expires_in=-30)

    resp = client.post("/api/comfy/draw-links",
                       json={"token": TOKEN_B, "expires": 0}, headers=headers)
    assert resp.status_code == 200
    conn = get_db()
    try:
        tokens = [r["token"] for r in
                  conn.execute("SELECT token FROM comfy_draw_links").fetchall()]
    finally:
        conn.close()
    assert tokens == [TOKEN_B]


def test_draw_links_delete_proprietaire_seulement(client, make_token):
    headers_a = _bearer(make_token, "u-del-a")
    headers_b = _bearer(make_token, "u-del-b")
    _seed_draw_link(TOKEN, "u-del-a")

    # Un autre utilisateur ne supprime rien.
    other = client.delete("/api/comfy/draw-links/" + TOKEN, headers=headers_b)
    assert other.status_code == 200
    assert other.get_json()["deleted"] is False

    mine = client.delete("/api/comfy/draw-links/" + TOKEN, headers=headers_a)
    assert mine.get_json()["deleted"] is True


def test_draw_links_ne_journalise_pas_le_jeton(client, make_token, caplog):
    caplog.set_level(logging.DEBUG, logger="ai_helper")
    headers = _bearer(make_token, "u-log")
    _seed_user_relay("u-log")
    client.post("/api/comfy/draw-links", json={"token": TOKEN, "expires": 0},
                headers=headers)
    client.delete("/api/comfy/draw-links/" + TOKEN, headers=headers)
    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert TOKEN not in logs
    assert "/api/comfy/draw-links/••••" in logs


# ── 5. Routage public par jeton ───────────────────────────────────────

def test_draw_page_est_une_information_sans_appel_au_pack(client, spy):
    """``GET /api/comfy/draw/<jeton>`` (QR / « Copier le lien ») ne relaie plus rien.

    Le pack n'expose plus de page web de dessin : le lien répond un HTML court
    qui renvoie vers l'application AI-Helper Companion (onglet Dessin).
    """
    _configure_global()
    _seed_user_relay("u-proprio", base_url=USER_BASE, token=USER_TOKEN)
    _seed_draw_link(TOKEN, "u-proprio")

    resp = client.get("/api/comfy/draw/" + TOKEN + "?l=fr")

    assert resp.status_code == 200
    assert "AI-Helper Companion (onglet Dessin)" in resp.get_data(as_text=True)
    assert resp.headers["Cache-Control"] == "no-store"
    assert spy == [], "la page d'information ne doit contacter AUCUN pack"


def test_draw_post_route_vers_le_pack_du_proprietaire(client, spy):
    """Le jeton route vers le pack de SON utilisateur, avec SON jeton MCP."""
    _configure_global()
    _seed_user_relay("u-proprio", base_url=USER_BASE, token=USER_TOKEN)
    _seed_user_relay("u-autre", base_url=USER_BASE_2, token="mcp_autre_0123456789")
    _seed_draw_link(TOKEN, "u-proprio")
    _seed_draw_link(TOKEN_B, "u-autre")

    assert _multipart(client, TOKEN).status_code == 200
    assert spy[0]["method"] == "POST"
    assert spy[0]["url"] == USER_BASE + "/aih/draw/" + TOKEN
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN

    assert _multipart(client, TOKEN_B).status_code == 200
    assert spy[1]["url"] == USER_BASE_2 + "/aih/draw/" + TOKEN_B
    assert spy[1]["headers"]["Authorization"] == "Bearer mcp_autre_0123456789"


def test_draw_jeton_inconnu_generique_sans_repli(client, spy):
    """Repli coupé : jeton inconnu ⇒ 404 générique + token_unknown, zéro appel."""
    _configure_global()
    _write_setting("comfy_global_fallback", "0")
    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 404
    assert resp.headers["X-AIH-Reason"] == "token_unknown"
    assert spy == []
    post = _multipart(client, TOKEN)
    assert post.status_code == 404
    assert post.headers["X-AIH-Reason"] == "token_unknown"
    assert spy == []


def test_draw_jeton_inconnu_repli_global(client, spy):
    """Repli activé : le POST relaie à la config du serveur ; le GET, non.

    La page du lien de dessin ne contacte plus aucun pack : un jeton inconnu y
    reçoit le 404 générique. Le POST garde le comportement historique (repli
    sur la config globale du serveur).
    """
    _configure_global()
    page = client.get("/api/comfy/draw/" + TOKEN)
    assert page.status_code == 404
    assert page.headers["X-AIH-Reason"] == "token_unknown"
    assert spy == []

    assert _multipart(client, TOKEN).status_code == 200
    assert spy[0]["url"] == GLOBAL_BASE + "/aih/draw/" + TOKEN
    assert spy[0]["headers"]["Authorization"] == "Bearer " + GLOBAL_TOKEN


def test_draw_aucun_oracle_entre_inconnu_et_non_configure(client, spy):
    """Même réponse pour un jeton inconnu et un compte sans configuration."""
    _write_setting("comfy_global_fallback", "0")
    _seed_user_relay("u-sans-config", base_url="")
    _seed_draw_link(TOKEN, "u-sans-config")

    inconnu = client.get("/api/comfy/draw/" + TOKEN_B)
    non_configure = client.get("/api/comfy/draw/" + TOKEN)
    assert inconnu.status_code == non_configure.status_code == 404
    assert inconnu.headers["X-AIH-Reason"] == non_configure.headers["X-AIH-Reason"]
    assert inconnu.get_data() == non_configure.get_data()
    assert spy == []


def test_draw_jeton_expire_est_purge_et_generique(client, spy):
    _write_setting("comfy_global_fallback", "0")
    _seed_user_relay("u-exp", base_url=USER_BASE, token=USER_TOKEN)
    _seed_draw_link(TOKEN, "u-exp", expires_in=-1)
    resp = client.get("/api/comfy/draw/" + TOKEN)
    assert resp.status_code == 404
    assert resp.headers["X-AIH-Reason"] == "token_unknown"
    conn = get_db()
    try:
        count = conn.execute("SELECT COUNT(*) FROM comfy_draw_links").fetchone()[0]
    finally:
        conn.close()
    assert count == 0, "le jeton expiré doit être purgé"


def test_draw_jeton_malforme_400_toujours(client, spy):
    assert client.get("/api/comfy/draw/court").status_code == 400
    assert spy == []


# ── 6. node-image/size par jeton ──────────────────────────────────────

def test_size_par_jeton_utilise_le_pack_du_proprietaire(client, spy):
    _configure_global()
    _seed_user_relay("u-size", base_url=USER_BASE, token=USER_TOKEN)
    _seed_draw_link(TOKEN, "u-size")

    resp = client.get("/api/comfy/draw/" + TOKEN +
                      "/node-image/size?model_type=SDXL&evil=1")
    assert resp.status_code == 200
    assert resp.get_json() == {"width": 64, "height": 48}
    assert spy[0]["url"] == USER_BASE + "/aih/node-image/size"
    assert set(spy[0]["params"]) == {"model_type", "use_hd", "megapixels",
                                     "multiple_of", "aspect_ratio", "orientation"}
    assert "evil" not in spy[0]["params"]
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN


def test_size_par_jeton_inconnu_generique(client, spy):
    _write_setting("comfy_global_fallback", "0")
    resp = client.get("/api/comfy/draw/" + TOKEN + "/node-image/size?model_type=SDXL")
    assert resp.status_code == 404
    assert resp.headers["X-AIH-Reason"] == "token_unknown"
    assert spy == []


def test_ancienne_route_size_globale_conservee(client, spy):
    """Compatibilité : /api/comfy/node-image/size utilise la config globale."""
    _configure_global()
    resp = client.get("/api/comfy/node-image/size?model_type=SDXL")
    assert resp.status_code == 200
    assert spy[0]["url"] == GLOBAL_BASE + "/aih/node-image/size"
    assert spy[0]["headers"]["Authorization"] == "Bearer " + GLOBAL_TOKEN


# ── 7. Monitoring par utilisateur ──────────────────────────────────────

def test_monitor_utilise_la_config_de_l_utilisateur(client, spy, make_token):
    _configure_global()
    _seed_user_relay("u-mon", base_url=USER_BASE, token=USER_TOKEN)
    headers = _bearer(make_token, "u-mon")

    resp = client.get("/api/comfy/monitor", headers=headers)
    assert resp.status_code == 200
    assert spy[0]["url"] == USER_BASE + "/aih/monitor"
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN

    # Un autre utilisateur (sans config) retombe sur la config du serveur.
    other = _bearer(make_token, "u-sans-relay")
    assert client.get("/api/comfy/monitor", headers=other).status_code == 200
    assert spy[1]["url"] == GLOBAL_BASE + "/aih/monitor"


def test_monitor_preview_suit_la_config_utilisateur(client, spy, make_token,
                                                    monkeypatch):
    _seed_user_relay("u-prev", base_url=USER_BASE, token=USER_TOKEN)
    headers = _bearer(make_token, "u-prev")
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: (spy.append({"method": "GET", "url": url, **kw})
                           or _FakeResponse(200, b"\xff\xd8\xff\xe0" + b"\x00" * 8,
                                            {"Content-Type": "image/jpeg"})),
    )
    resp = client.get("/api/comfy/monitor/preview", headers=headers)
    assert resp.status_code == 200
    assert spy[0]["url"] == USER_BASE + "/aih/monitor/preview"


def test_monitor_503_si_aucune_config(client, spy, make_token):
    headers = _bearer(make_token, "u-mon-vide")
    resp = client.get("/api/comfy/monitor", headers=headers)
    assert resp.status_code == 503
    assert "pas configuré" in resp.get_json()["error"]
    assert spy == []


# ── 8. /api/comfy/config (CRUD de la ligne utilisateur) ───────────────

def test_config_401_sans_authentification(client):
    assert client.get("/api/comfy/config").status_code == 401
    assert client.post("/api/comfy/config", json={"base_url": USER_BASE}).status_code == 401
    assert client.delete("/api/comfy/config").status_code == 401


def test_config_post_masque_et_ne_renvoie_jamais_le_jeton(client, make_token):
    headers = _bearer(make_token, "u-cfg")
    resp = client.post("/api/comfy/config",
                       json={"base_url": USER_BASE + "/", "token": USER_TOKEN,
                             "label": "Mon pack", "enabled": True},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    data = resp.get_json()
    assert USER_TOKEN not in str(data)
    assert data["token_set"] is True
    assert data["token"].endswith(USER_TOKEN[-4:])
    assert data["base_url"] == USER_BASE          # slash final retiré
    assert data["label"] == "Mon pack"
    assert data["enabled"] is True
    assert data["source"] == "user"
    assert data["effective"]["base_url"] == USER_BASE
    # Le tunnel inverse est exposé (vue PUBLIQUE : aucun secret), inactif ici.
    assert data["tunnel"] == {"active": False, "last_seen": None, "pack_id": "",
                             "polling": False, "pack_ready": None,
                             "pack_reason": "", "last_miss": ""}

    # Le jeton est CHIFFRÉ en base.
    conn = get_db()
    try:
        stored = conn.execute(
            "SELECT mcp_token_encrypted FROM comfy_relays WHERE user_id = 'u-cfg'"
        ).fetchone()[0]
    finally:
        conn.close()
    assert stored != USER_TOKEN and stored.startswith("gAAAA")


def test_config_post_vide_ou_masque_conserve_le_jeton(client, make_token, spy):
    headers = _bearer(make_token, "u-cfg2")
    client.post("/api/comfy/config",
                json={"base_url": USER_BASE, "token": USER_TOKEN}, headers=headers)
    client.post("/api/comfy/config", json={"token": ""}, headers=headers)
    client.post("/api/comfy/config", json={"token": "••••1234"}, headers=headers)
    data = client.get("/api/comfy/config", headers=headers).get_json()
    assert data["token_set"] is True

    _seed_draw_link(TOKEN, "u-cfg2")
    _multipart(client, TOKEN)
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN


def test_config_ignore_le_user_id_du_corps(client, make_token):
    from routes.comfy import comfy_user_row

    headers = _bearer(make_token, "u-cfg3")
    _ensure_user("u-victime")
    resp = client.post("/api/comfy/config",
                       json={"base_url": USER_BASE, "user_id": "u-victime",
                             "token": USER_TOKEN},
                       headers=headers)
    assert resp.status_code == 200
    assert comfy_user_row("u-cfg3") is not None
    assert comfy_user_row("u-victime") is None, "le user_id du corps est ignoré"


def test_config_get_expose_source_et_effectif(client, make_token):
    headers = _bearer(make_token, "u-cfg4")
    _configure_global()
    data = client.get("/api/comfy/config", headers=headers).get_json()
    assert data["base_url"] == ""
    assert data["configured"] is False
    assert data["source"] == "global"
    assert data["effective"]["base_url"] == GLOBAL_BASE
    assert data["token_set"] is False


def test_config_delete_revient_au_repli_global(client, make_token):
    headers = _bearer(make_token, "u-cfg5")
    _configure_global()
    client.post("/api/comfy/config",
                json={"base_url": USER_BASE, "token": USER_TOKEN}, headers=headers)
    assert client.get("/api/comfy/config", headers=headers).get_json()["source"] == "user"

    assert client.delete("/api/comfy/config", headers=headers).status_code == 200
    data = client.get("/api/comfy/config", headers=headers).get_json()
    assert data["base_url"] == ""
    assert data["source"] == "global"


def test_config_test_sonde_le_pack_et_ne_fuit_pas_le_jeton(client, spy, make_token):
    headers = _bearer(make_token, "u-test")
    client.post("/api/comfy/config",
                json={"base_url": USER_BASE, "token": USER_TOKEN}, headers=headers)
    resp = client.post("/api/comfy/config/test", headers=headers)
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["ok"] is True
    assert data["status"] == 200
    assert USER_TOKEN not in str(data)
    assert spy[0]["url"] == USER_BASE + "/aih/monitor"
    assert spy[0]["headers"]["Authorization"] == "Bearer " + USER_TOKEN


def test_config_test_refuse_une_url_interdite(client, spy, make_token):
    headers = _bearer(make_token, "u-test-ssrf")
    resp = client.post("/api/comfy/config/test",
                       json={"base_url": "http://10.0.0.9:8188"}, headers=headers)
    assert resp.status_code == 400
    assert spy == []


def test_config_test_signale_un_pack_en_erreur(client, make_token, monkeypatch):
    headers = _bearer(make_token, "u-test-ko")
    _seed_user_relay("u-test-ko")
    monkeypatch.setattr("requests.get",
                        lambda url, **kw: _FakeResponse(503, "{}", {}))
    data = client.post("/api/comfy/config/test", headers=headers).get_json()
    assert data["ok"] is False
    assert data["status"] == 503


def test_config_test_sans_config(client, spy, make_token):
    headers = _bearer(make_token, "u-test-vide")
    resp = client.post("/api/comfy/config/test", headers=headers)
    assert resp.status_code == 200
    assert resp.get_json()["ok"] is False
    assert spy == []


def test_config_reprend_la_config_serveur_pour_un_admin(client, spy, make_token):
    """Copie EXPLICITE de la config du serveur (admin) : jeton recopié chiffré."""
    from routes.comfy import resolve_comfy_config

    _configure_global()
    headers = _bearer(make_token, "admin-comfy-5", role="admin")
    resp = client.post("/api/comfy/config", json={"copy_server_config": True},
                       headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert GLOBAL_TOKEN not in str(resp.get_json())
    base, token, source = resolve_comfy_config("admin-comfy-5")
    assert source == "user"
    assert base == GLOBAL_BASE and token == GLOBAL_TOKEN


def test_config_reprend_la_config_serveur_refuse_a_un_non_admin(client, make_token):
    _configure_global()
    headers = _bearer(make_token, "u-adopt")
    resp = client.post("/api/comfy/config", json={"copy_server_config": True},
                       headers=headers)
    assert resp.status_code == 403


# ── 9. Réglages admin : repli + opt-in + compteur ─────────────────────

def test_admin_settings_expose_fallback_et_users_configured(client, make_token):
    headers = _bearer(make_token, "admin-comfy-2", role="admin")
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["fallback_enabled"] is True      # défaut
    assert data["users_configured"] == 0

    _seed_user_relay("u-c1")
    _seed_user_relay("u-c2", enabled=0)
    _seed_user_relay("u-c3", base_url="")
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["users_configured"] == 1, "seules les configs utilisables comptent"


def test_admin_settings_post_fallback_et_optin(client, make_token):
    from routes.comfy import comfy_global_fallback_enabled

    headers = _bearer(make_token, "admin-comfy-3", role="admin")
    resp = client.post("/api/admin/settings/comfy",
                       json={"fallback_enabled": False,
                             "comfy_allow_private_hosts": "192.168.1.0/24, comfy.local"},
                       headers=headers)
    assert resp.status_code == 200
    assert comfy_global_fallback_enabled() is False
    data = client.get("/api/admin/settings/comfy", headers=headers).get_json()
    assert data["fallback_enabled"] is False
    assert "192.168.1.0/24" in data["comfy_allow_private_hosts"]

    # Réactivation.
    client.post("/api/admin/settings/comfy", json={"fallback_enabled": True},
                headers=headers)
    assert comfy_global_fallback_enabled() is True


def test_admin_settings_refuse_un_optin_non_textuel(client, make_token):
    headers = _bearer(make_token, "admin-comfy-4", role="admin")
    resp = client.post("/api/admin/settings/comfy",
                       json={"comfy_allow_private_hosts": 42}, headers=headers)
    assert resp.status_code == 400


# ── 10. Masquage dans les logs ────────────────────────────────────────

def test_loggable_path_masque_les_sous_chemins():
    from routes.comfy import loggable_path

    assert loggable_path("/api/comfy/draw/" + TOKEN) == "/api/comfy/draw/••••"
    assert loggable_path("/api/comfy/draw/" + TOKEN + "/node-image/size") \
        == "/api/comfy/draw/••••/node-image/size"
    assert loggable_path("/api/comfy/draw-links/" + TOKEN) == "/api/comfy/draw-links/••••"
    assert loggable_path("/api/comfy/monitor") == "/api/comfy/monitor"
