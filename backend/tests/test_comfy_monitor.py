"""Tests du relais de MONITORING AI-Helper → pack ComfyUI-AI-Helper.

Ce que ces tests PROUVENT (et non pas affirment) :

  1. RELAIS : ``GET /api/comfy/monitor`` appelle EXACTEMENT
     ``{COMFY_BASE_URL}/aih/monitor`` avec le jeton MCP en ``Authorization:
     Bearer`` et rend le JSON du pack VERBATIM (aucun en-tête du pack relayé) ;
  2. PRÉVISUALISATION : ``GET /api/comfy/monitor/preview`` relaie les OCTETS de
     l'image avec son type mime et ``Cache-Control: no-store`` ; le 404 du pack
     (aucune trame) est relayé comme tel ;
  3. BEARER DE L'APP : les deux routes exigent l'utilisateur (401 sans Bearer,
     ZÉRO appel sortant) — contrairement aux routes de dessin, ce n'est pas le
     jeton qui est la capacité ;
  4. CACHE : l'instantané est mis en cache ``MONITOR_CACHE_S`` (un sondage
     rapide de l'app ne multiplie pas les allers-retours) ; un changement de
     configuration salue l'entrée ;
  5. PACK NON CONFIGURÉ : 503 explicite et ZÉRO appel sortant ; erreurs typées
     (502 pack muet/statut inattendu, 504 délai dépassé) ;
  6. SECRETS : le jeton MCP ne sort ni dans une réponse, ni dans un log.

Contrôles négatifs par mutation — chacun DOIT faire rougir ce fichier :
  M5 garde du Bearer retirée            → test_monitor_exige_le_bearer / preview ;
  M6 Bearer MCP non transmis au pack    → test_monitor_transmet_le_bearer_mcp ;
  M7 cache retiré                       → test_monitor_met_en_cache ;
  M8 503 non géré (base vide)           → test_non_configure_*.
"""

import base64
import json
import logging
import threading

import pytest
import requests
from db import get_db

BASE = "http://comfy.local:8188"
MCP_TOKEN = "mcp_SECRET_du_pack_9876543210"

#: Instantané tel que le sert le pack (clés EXACTES du contrat).
INSTANTANE = (
    '{"queue":{"running_count":1,"pending_count":2,'
    '"running":[{"number":3,"prompt_id":"p-1"}],'
    '"pending":[{"number":4,"prompt_id":"p-2"}]},'
    '"system":{"vram_total":25769803776,"vram_free":10737418240,'
    '"ram_total":68719476736,"ram_free":21474836480,'
    '"cpu_percent":12.5,"memory_percent":42.0},'
    '"gpu":{"util_percent":null,"vram_used":null},'
    '"preview":null,'
    '"last_runs":[]}'
)

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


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


@pytest.fixture()
def spy(monkeypatch):
    """Espion des appels sortants (``requests.get``)."""
    calls = []

    def _fake_get(url, **kwargs):
        calls.append({"method": "GET", "url": url, **kwargs})
        if str(url).endswith("/aih/monitor/preview"):
            return _FakeResponse(200, JPEG, {"Content-Type": "image/jpeg"})
        return _FakeResponse(
            200, INSTANTANE,
            {
                "Content-Type": "application/json",
                # En-tête PROPRE au pack : il ne doit JAMAIS être relayé.
                "X-Pack-Monitor": "interne",
                "Cache-Control": "max-age=600",
            },
        )

    monkeypatch.setattr("requests.get", _fake_get)
    return calls


@pytest.fixture(autouse=True)
def _isolated_settings(monkeypatch):
    """Réglages + cache du relais REMIS À ZÉRO autour de chaque test."""
    from routes.comfy import vider_cache_monitor

    monkeypatch.delenv("COMFY_BASE_URL", raising=False)
    monkeypatch.delenv("COMFY_MCP_TOKEN", raising=False)
    _clear_settings()
    vider_cache_monitor()
    yield
    _clear_settings()
    vider_cache_monitor()


def _clear_settings():
    conn = get_db()
    try:
        conn.execute(
            "DELETE FROM app_settings WHERE key IN ('comfy_base_url', 'comfy_mcp_token')"
        )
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


@pytest.fixture()
def auth_headers(make_token):
    """Bearer de l'APP (l'utilisateur propriétaire du Companion)."""
    _ensure_user("app-companion", "user")
    return {"Authorization": "Bearer " + make_token("app-companion", role="user")}


# ── 1. Relais de l'instantané ─────────────────────────────────────────

def test_monitor_relaie_le_json_verbatim(client, spy, auth_headers):
    """Le corps du pack revient OCTET POUR OCTET, sans ses en-têtes."""
    _configure()

    resp = client.get("/api/comfy/monitor", headers=auth_headers)

    assert resp.status_code == 200
    assert resp.get_data() == INSTANTANE.encode("utf-8")
    assert resp.headers["Content-Type"].startswith("application/json")
    assert resp.headers["Cache-Control"] == "no-store"
    assert "X-Pack-Monitor" not in resp.headers
    assert len(spy) == 1
    call = spy[0]
    assert call["url"] == BASE + "/aih/monitor"
    assert call["allow_redirects"] is False
    assert call["timeout"] and all(0 < float(t) <= 30 for t in call["timeout"])


def test_monitor_transmet_le_bearer_mcp(client, spy, auth_headers):
    """M6 : l'appel sortant porte le jeton MCP du pack (jamais celui de l'app)."""
    _configure()
    client.get("/api/comfy/monitor", headers=auth_headers)
    assert spy[0]["headers"]["Authorization"] == "Bearer " + MCP_TOKEN


def test_monitor_sans_jeton_mcp_n_invente_pas_d_en_tete(client, spy, auth_headers):
    _configure(token="")
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200
    assert "Authorization" not in spy[0]["headers"]


def test_monitor_exige_le_bearer(client, spy):
    """M5 : sans Bearer, 401 et AUCUN appel sortant."""
    _configure()
    resp = client.get("/api/comfy/monitor")
    assert resp.status_code == 401
    assert resp.get_json()["error"]
    assert spy == []


def test_monitor_bearer_invalide_401(client, spy):
    _configure()
    resp = client.get("/api/comfy/monitor", headers={"Authorization": "Bearer faux"})
    assert resp.status_code == 401
    assert spy == []


# ── 2. Cache serveur de l'instantané ──────────────────────────────────

def test_monitor_met_en_cache(client, spy, auth_headers):
    """M7 : deux sondages rapprochés = UN seul appel au pack."""
    _configure()
    premier = client.get("/api/comfy/monitor", headers=auth_headers)
    second = client.get("/api/comfy/monitor", headers=auth_headers)
    assert premier.status_code == second.status_code == 200
    assert premier.get_data() == second.get_data() == INSTANTANE.encode("utf-8")
    assert len(spy) == 1


def test_monitor_reinterroge_apres_le_ttl(client, spy, auth_headers, monkeypatch):
    _configure()
    monkeypatch.setattr("routes.comfy.MONITOR_CACHE_S", 0.0)
    client.get("/api/comfy/monitor", headers=auth_headers)
    client.get("/api/comfy/monitor", headers=auth_headers)
    assert len(spy) == 2


def test_le_cache_ne_sert_jamais_une_erreur(client, spy, auth_headers, monkeypatch):
    """Un pack muet n'est pas mis en cache : la requête suivante réessaie."""
    _configure()

    def _boom(url, **kw):
        raise requests.ConnectionError("connexion refusée")

    monkeypatch.setattr("requests.get", _boom)
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 502

    monkeypatch.setattr("requests.get", _fake_get_instantane(spy))
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200


def _fake_get_instantane(spy):
    def _get(url, **kwargs):
        spy.append({"method": "GET", "url": url, **kwargs})
        return _FakeResponse(200, INSTANTANE, {"Content-Type": "application/json"})

    return _get


def test_un_changement_de_configuration_salue_le_cache(client, spy, auth_headers):
    """Nouvelle URL de pack ⇒ l'instantané en cache n'est plus servi."""
    _configure()
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200
    _configure(base_url="http://autre-comfy.local:8188")
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200
    assert len(spy) == 2
    assert spy[1]["url"] == "http://autre-comfy.local:8188/aih/monitor"


# ── 3. Pack non configuré / erreurs typées ────────────────────────────

def test_non_configure_monitor_503_sans_appel(client, spy, auth_headers):
    """M8 : sans URL de pack, 503 explicite (jamais 500) et zéro appel."""
    resp = client.get("/api/comfy/monitor", headers=auth_headers)
    assert resp.status_code == 503
    assert "pas configuré" in resp.get_json()["error"]
    assert resp.headers["Cache-Control"] == "no-store"
    assert spy == []


def test_non_configure_preview_503_sans_appel(client, spy, auth_headers):
    resp = client.get("/api/comfy/monitor/preview", headers=auth_headers)
    assert resp.status_code == 503
    assert "pas configuré" in resp.get_json()["error"]
    assert spy == []


def test_url_de_pack_invalide_est_ignoree(client, spy, auth_headers):
    _configure(base_url="file:///etc/passwd")
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 503
    assert spy == []


def test_env_utilisee_si_le_reglage_est_vide(client, spy, auth_headers, monkeypatch):
    monkeypatch.setenv("COMFY_BASE_URL", "https://comfy.holaf.fr/")
    monkeypatch.setenv("COMFY_MCP_TOKEN", "env_token_123456")
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200
    assert spy[0]["url"] == "https://comfy.holaf.fr/aih/monitor"
    assert spy[0]["headers"]["Authorization"] == "Bearer env_token_123456"


def test_monitor_pack_muet_502_et_delai_504(client, spy, auth_headers, monkeypatch):
    _configure()

    def _boom(url, **kw):
        raise requests.ConnectionError("connexion refusée vers " + url)

    monkeypatch.setattr("requests.get", _boom)
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 502

    def _slow(url, **kw):
        raise requests.Timeout("trop lent")

    monkeypatch.setattr("requests.get", _slow)
    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 504


@pytest.mark.parametrize("status", [301, 302, 500, 503])
def test_monitor_statut_inattendu_devient_502(client, spy, auth_headers, monkeypatch, status):
    """Redirection (portail), 5xx ou 503 du pack : 502 générique, jamais relayé."""
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(
            status, '{"error":"fuite interne /srv/comfy"}', {"Content-Type": "application/json"}),
    )
    resp = client.get("/api/comfy/monitor", headers=auth_headers)
    assert resp.status_code == 502
    assert "/srv/comfy" not in resp.get_data(as_text=True)


def test_monitor_corps_illisible_502(client, spy, auth_headers, monkeypatch):
    _configure()
    for corps in ("ceci n'est pas du JSON", "[1, 2, 3]", ""):
        monkeypatch.setattr(
            "requests.get",
            lambda url, _c=corps, **kw: _FakeResponse(200, _c,
                                                     {"Content-Type": "application/json"}),
        )
        assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 502


# ── 4. Prévisualisation ───────────────────────────────────────────────

def test_preview_relaie_les_octets(client, spy, auth_headers):
    _configure()
    resp = client.get("/api/comfy/monitor/preview", headers=auth_headers)
    assert resp.status_code == 200
    assert resp.get_data() == JPEG
    assert resp.headers["Content-Type"] == "image/jpeg"
    assert resp.headers["Cache-Control"] == "no-store"
    call = spy[0]
    assert call["url"] == BASE + "/aih/monitor/preview"
    assert call["headers"]["Authorization"] == "Bearer " + MCP_TOKEN
    assert call["allow_redirects"] is False


def test_preview_exige_le_bearer(client, spy):
    _configure()
    resp = client.get("/api/comfy/monitor/preview")
    assert resp.status_code == 401
    assert spy == []


def test_preview_404_relaye(client, spy, auth_headers, monkeypatch):
    """Aucune trame en mémoire côté pack : 404 relayé en JSON."""
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(404, '{"error":"aucune image"}',
                                        {"Content-Type": "application/json"}),
    )
    resp = client.get("/api/comfy/monitor/preview", headers=auth_headers)
    assert resp.status_code == 404
    assert resp.get_json()["error"]
    assert resp.headers["Cache-Control"] == "no-store"


def test_preview_mime_deduit_des_octets_si_absent(client, spy, auth_headers, monkeypatch):
    """Un pack qui ne donne pas de ``Content-Type`` exploitable : on renifle."""
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(200, JPEG, {"Content-Type": "application/octet-stream"}),
    )
    resp = client.get("/api/comfy/monitor/preview", headers=auth_headers)
    assert resp.status_code == 200
    assert resp.headers["Content-Type"] == "image/jpeg"


def test_preview_contenu_non_image_502(client, spy, auth_headers, monkeypatch):
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(200, b"<html>pas une image</html>",
                                        {"Content-Type": "text/html"}),
    )
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 502


def test_preview_vide_ou_trop_grosse_502(client, spy, auth_headers, monkeypatch):
    _configure()
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(200, b"", {"Content-Type": "image/jpeg"}),
    )
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 502

    monkeypatch.setattr("routes.comfy.MAX_PREVIEW_BYTES", 8)
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(200, JPEG, {"Content-Type": "image/jpeg"}),
    )
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 502


def test_preview_pack_muet_502_et_delai_504(client, spy, auth_headers, monkeypatch):
    _configure()

    def _boom(url, **kw):
        raise requests.ConnectionError("connexion refusée")

    monkeypatch.setattr("requests.get", _boom)
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 502

    def _slow(url, **kw):
        raise requests.Timeout("trop lent")

    monkeypatch.setattr("requests.get", _slow)
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 504


def test_preview_non_cachee(client, spy, auth_headers):
    """La trame est vivante : deux appels = deux allers-retours vers le pack."""
    _configure()
    client.get("/api/comfy/monitor/preview", headers=auth_headers)
    client.get("/api/comfy/monitor/preview", headers=auth_headers)
    assert len(spy) == 2


# ── 5. Le jeton MCP ne sort jamais ────────────────────────────────────

def test_jeton_mcp_absent_des_reponses_et_des_logs(client, spy, auth_headers, caplog, monkeypatch):
    _configure()
    caplog.set_level(logging.DEBUG, logger="ai_helper")

    assert client.get("/api/comfy/monitor", headers=auth_headers).status_code == 200
    assert client.get("/api/comfy/monitor/preview", headers=auth_headers).status_code == 200

    def _boom(url, **kw):
        raise requests.ConnectionError(f"échec Authorization: Bearer {MCP_TOKEN} vers {url}")

    monkeypatch.setattr("requests.get", _boom)
    for route in ("/api/comfy/monitor", "/api/comfy/monitor/preview"):
        from routes.comfy import vider_cache_monitor

        vider_cache_monitor()
        resp = client.get(route, headers=auth_headers)
        assert resp.status_code == 502
        assert MCP_TOKEN not in resp.get_data(as_text=True)
        assert MCP_TOKEN not in str(resp.headers)

    logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert MCP_TOKEN not in logs, "le jeton MCP ne doit jamais être journalisé"


def test_jeton_mcp_masque_s_il_traine_dans_le_json_du_pack(client, spy, auth_headers, monkeypatch):
    """Un pack qui répéterait le jeton MCP ne le ferait pas sortir d'ici."""
    _configure()
    corps = '{"queue":{"running_count":0},"note":"jeton ' + MCP_TOKEN + '"}'
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _FakeResponse(200, corps, {"Content-Type": "application/json"}),
    )
    resp = client.get("/api/comfy/monitor", headers=auth_headers)
    assert resp.status_code == 200
    assert MCP_TOKEN not in resp.get_data(as_text=True)
    assert resp.get_json()["note"] == "jeton ••••"


# ── 6. Monitoring par le TUNNEL (pack derrière un NAT) ─────────────────


def _drop_user_relays(user_id):
    """Aucune URL ComfyUI par utilisateur : le tunnel est le SEUL chemin."""
    conn = get_db()
    try:
        conn.execute("DELETE FROM comfy_relays WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM comfy_draw_links WHERE user_id = ?", (user_id,))
        conn.commit()
    finally:
        conn.close()


def _register_tunnel(client, headers, pack_id="pack-companion"):
    """Enregistre le tunnel du pack SANS job (poll ``wait=0`` → 204)."""
    resp = client.get(f"/api/comfy/tunnel/poll?wait=0&pack_id={pack_id}",
                      headers=headers)
    assert resp.status_code == 204


class _PackPermanent(threading.Thread):
    """Simule le pack PERMANENT : long-polle, exécute la frame, poste le résultat."""

    def __init__(self, client, headers, body, pack_id="pack-companion",
                 content_type="application/json", wait=5):
        super().__init__(daemon=True)
        self.client = client
        self.headers = headers
        self.body = body.encode("utf-8") if isinstance(body, str) else body
        self.pack_id = pack_id
        self.content_type = content_type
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
            self.client.post("/api/comfy/tunnel/result", headers=self.headers,
                             json={
                                 "id": self.frame["id"],
                                 "status": 200,
                                 "headers": {"Content-Type": self.content_type},
                                 "body_b64": base64.b64encode(self.body).decode("ascii"),
                                 "error": None,
                             })
        except Exception as exc:  # pragma: no cover - remonté par le test
            self.error = exc


def test_un_tunnel_actif_sert_le_monitoring_sans_aucune_config(
        client, spy, auth_headers):
    """RÉGRESSION (onglet Monitoring hors dessin) : le tunnel PERMANENT suffit.

    Cas réel : le pack est derrière un NAT (son URL http privée serait refusée
    → 403 ``host_forbidden``) et AUCUN ``comfy_relays`` n'est configuré. Le pack
    ouvre son tunnel dès son démarrage (sans session de dessin) et la frame
    ``GET /aih/monitor`` — whitelistée côté pack — ramène l'instantané.
    """
    _drop_user_relays("app-companion")
    _register_tunnel(client, auth_headers)
    pack = _PackPermanent(client, auth_headers, INSTANTANE)
    pack.start()

    resp = client.get("/api/comfy/monitor", headers=auth_headers)

    assert resp.status_code == 200, resp.get_data(as_text=True)
    assert resp.get_json() == json.loads(INSTANTANE)
    assert spy == [], "aucun appel HTTP direct : tout passe par le tunnel"
    pack.join(timeout=5)
    assert pack.error is None
    assert pack.frame is not None
    assert pack.frame["method"] == "GET"
    assert pack.frame["path"] == "/aih/monitor"
    assert pack.frame["query"] == {}


def test_un_tunnel_actif_sert_la_previsualisation_sans_aucune_config(
        client, spy, auth_headers):
    """Idem pour la dernière trame de prévisualisation (octets + type mime)."""
    _drop_user_relays("app-companion")
    _register_tunnel(client, auth_headers)
    pack = _PackPermanent(client, auth_headers, JPEG, content_type="image/jpeg")
    pack.start()

    resp = client.get("/api/comfy/monitor/preview", headers=auth_headers)

    assert resp.status_code == 200
    assert resp.get_data() == JPEG
    assert resp.headers["Content-Type"].startswith("image/jpeg")
    assert spy == [], "aucun appel HTTP direct"
    pack.join(timeout=5)
    assert pack.error is None
    assert pack.frame["path"] == "/aih/monitor/preview"
