"""Tests de ``POST /api/librarian/read`` — barrière web et délégation à Libry.

Ce que ces tests PROUVENT (et non pas affirment) :

  1. BARRIÈRE AVANT RÉSEAU : avec ``webRead`` faux (état par défaut), la route
     renvoie ``403 web_disabled`` et l'espion de ``requests.post`` n'observe
     AUCUN appel — le service Libry n'est jamais contacté ;
  2. le mapping COMPLET des erreurs typées de Libry vers les codes stables
     rendus à l'agent (10 codes + les erreurs de transport) ;
  3. la distinction 401 (non authentifié) / 403 (web désactivé) / 503 (backend
     Libry en échec) / 429 (débit) ;
  4. la validation stricte des entrées AVANT tout appel réseau ;
  5. la clé API Libry ne sort ni dans une réponse HTTP ni dans un log ;
  6. le contrat de réponse EXACT (et ``offset`` qui reste interne).

Contrôles négatifs par mutation — chacun DOIT faire rougir ce fichier :
  M1 barrière ``webRead`` retirée                     → test_barriere_avant_reseau ;
  M2 appel Libry déplacé AVANT la barrière            → test_barriere_avant_reseau ;
  M3 code d'erreur Libry écrasé par un 500 générique  → test_mapping_* ;
  M4 clé Libry dans un message d'erreur ou un log     → test_cle_jamais_exposee.
"""

import json
import logging

import pytest
import requests

# ── Doublures HTTP ────────────────────────────────────────────────────

class _FakeResponse:
    """Réponse ``requests`` minimale (statut + corps JSON)."""

    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


def _page_payload(url="https://example.com/page", text="Bonjour le monde", total=120, truncated=True):
    return {
        "url": url,
        "finalUrl": url + "#final",
        "title": "Titre de la page",
        "text": text,
        "totalChars": total,
        "offset": 0,
        "truncated": truncated,
        "contentType": "text/html; charset=utf-8",
    }


@pytest.fixture()
def spy_post(monkeypatch):
    """Espion de ``requests.post`` : renvoie une page OK et COMPTE les appels."""
    calls = []

    def _fake_post(url, **kwargs):
        calls.append({"url": url, **kwargs})
        return _FakeResponse(200, _page_payload())

    monkeypatch.setattr("libry_client.requests.post", _fake_post)
    return calls


@pytest.fixture(autouse=True)
def _clear_rate_buckets():
    """Isole le compteur de débit (global en mémoire) entre les tests."""
    from security import ratelimit

    ratelimit._rate_buckets.clear()
    yield
    ratelimit._rate_buckets.clear()


# ── Utilisateurs de test ──────────────────────────────────────────────

def _make_user(user_id, role="user", settings=None, api_key="libry_TESTKEY_1234"):
    """Crée/écrase un utilisateur avec ses réglages (dont la clé Libry)."""
    from routes.helpers import get_db

    payload = {"webRead": True, "libryUrl": "http://10.10.0.5:3007", "libryApiKey": api_key}
    if settings is not None:
        payload = settings
    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO users (id, username, role, settings) VALUES (?, ?, ?, ?)",
        (user_id, f"u_{user_id[:10]}", role, json.dumps(payload)),
    )
    conn.commit()
    conn.close()


def _headers(make_token, user_id, role="user"):
    return {"Authorization": f"Bearer {make_token(user_id, role=role)}"}


def _settings_of(user_id):
    """Réglages bruts relus en BDD."""
    from routes.helpers import get_db

    conn = get_db()
    row = conn.execute("SELECT settings FROM users WHERE id = ?", (user_id,)).fetchone()
    conn.close()
    return json.loads(row["settings"]) if row and row["settings"] else {}


# ── 1. Barrière évaluée AVANT tout appel réseau ───────────────────────

def test_barriere_avant_reseau(client, make_token, spy_post):
    """MUTATIONS M1/M2 : sans barrière (ou si elle passait après l'appel),
    l'espion verrait un appel HTTP. Ici : 403 et ZÉRO appel réseau.
    """
    _make_user("lib-off-1", settings={"libryUrl": "http://10.10.0.5:3007",
                                      "libryApiKey": "libry_TESTKEY_1234"})

    resp = client.post("/api/librarian/read", json={"url": "https://example.com/page"},
                       headers=_headers(make_token, "lib-off-1"))

    assert resp.status_code == 403, resp.get_data(as_text=True)
    body = resp.get_json()
    assert body["code"] == "web_disabled"
    assert body["ok"] is False
    assert "webRead" not in json.dumps(body)
    # LE point du test : la barrière précède le réseau, donc il n'y a AUCUN appel.
    assert spy_post == [], f"aucun appel HTTP ne doit partir quand webRead=false, vu : {spy_post}"


def test_barriere_avant_reseau_meme_sans_configuration(client, make_token, spy_post):
    """``webRead`` faux + aucune URL/clé Libry → 403 ``web_disabled``.

    Si l'ordre était inversé, la route renverrait 503 ``web_backend_down``
    (URL absente) : ce test distingue les deux ordres par le CODE, pas par une
    supposition.
    """
    _make_user("lib-off-2", settings={})

    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, "lib-off-2"))

    assert resp.status_code == 403
    assert resp.get_json()["code"] == "web_disabled"
    assert spy_post == []


def test_validation_avant_reseau(client, make_token, spy_post):
    """Les entrées sont validées AVANT l'appel : ``url`` absente → 400, zéro réseau."""
    _make_user("lib-bad-1")

    for payload in ({}, {"url": ""}, {"url": "   "}, {"url": 42}, {"url": "https://a/" + "x" * 2048}):
        resp = client.post("/api/librarian/read", json=payload,
                           headers=_headers(make_token, "lib-bad-1"))
        assert resp.status_code == 400, (payload, resp.get_data(as_text=True))
        assert resp.get_json()["code"] == "bad_argument"
    assert spy_post == []


def test_validation_offset_et_limit(client, make_token, spy_post):
    """``offset`` entier ≥ 0 et ``limit`` entier 1..20000 (aucune coercition)."""
    _make_user("lib-bad-2")

    for payload in (
        {"url": "https://example.com", "offset": -1},
        {"url": "https://example.com", "offset": "abc"},
        {"url": "https://example.com", "offset": True},
        {"url": "https://example.com", "limit": 0},
        {"url": "https://example.com", "limit": 20001},
        {"url": "https://example.com", "limit": "dix"},
    ):
        resp = client.post("/api/librarian/read", json=payload,
                           headers=_headers(make_token, "lib-bad-2"))
        assert resp.status_code == 400, (payload, resp.get_data(as_text=True))
        assert resp.get_json()["code"] == "bad_argument"
    assert spy_post == []


def test_corps_non_json(client, make_token, spy_post):
    """Corps non-objet → 400 ``bad_argument`` (jamais 500)."""
    _make_user("lib-bad-3")
    resp = client.post("/api/librarian/read", data="pas du json",
                       headers={**_headers(make_token, "lib-bad-3"),
                                "Content-Type": "application/json"})
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "bad_argument"
    assert spy_post == []


# ── 2. Contrat de réponse exact ───────────────────────────────────────

def test_contrat_reponse_exact(client, make_token, spy_post):
    """Réponse = ``{ok, url, final_url, title, text, total_chars, truncated}``.

    ``offset`` reste INTERNE (il pilote la pagination côté serveur mais n'est
    pas exposé à l'agent) : sa présence ferait échouer ce test.
    """
    _make_user("lib-ok-1")

    resp = client.post("/api/librarian/read", json={"url": "https://example.com/page"},
                       headers=_headers(make_token, "lib-ok-1"))

    assert resp.status_code == 200, resp.get_data(as_text=True)
    body = resp.get_json()
    assert set(body) == {"ok", "url", "final_url", "title", "text", "total_chars", "truncated"}
    assert body["ok"] is True
    assert body["url"] == "https://example.com/page"
    assert body["final_url"] == "https://example.com/page#final"
    assert body["title"] == "Titre de la page"
    assert body["text"] == "Bonjour le monde"
    assert body["total_chars"] == 120
    assert body["truncated"] is True


def test_requete_envoyee_a_libry(client, make_token, spy_post):
    """La requête sortante porte le bon chemin, la bonne clé et les bons champs."""
    _make_user("lib-ok-2")

    client.post("/api/librarian/read",
                json={"url": "https://example.com/page", "offset": 10, "limit": 500},
                headers=_headers(make_token, "lib-ok-2"))

    assert len(spy_post) == 1
    call = spy_post[0]
    assert call["url"] == "http://10.10.0.5:3007/api/librarian/read"
    assert call["headers"]["X-API-Key"] == "libry_TESTKEY_1234"
    assert call["json"] == {"url": "https://example.com/page", "offset": 10, "limit": 500}
    assert call["timeout"] >= 20  # > LIBRY_READ_TIMEOUT_MS (15 s)


def test_limit_absent_utilise_le_budget_de_page(client, make_token, spy_post):
    """Sans ``limit`` explicite, le réglage ``webMaxCharsPerPage`` est appliqué."""
    _make_user("lib-ok-3", settings={"webRead": True, "libryApiKey": "libry_TESTKEY_1234",
                                     "webMaxCharsPerPage": 5000})

    client.post("/api/librarian/read", json={"url": "https://example.com"},
                headers=_headers(make_token, "lib-ok-3"))

    assert spy_post[0]["json"]["limit"] == 5000


# ── 3. Mapping COMPLET des erreurs Libry → codes Blobby ───────────────

@pytest.mark.parametrize("libry_code,libry_status,expected_code,expected_status", [
    ("INVALID_URL", 400, "bad_url", 400),
    ("INVALID_ARGUMENT", 400, "bad_argument", 400),
    ("BLOCKED_URL", 403, "web_blocked_url", 403),
    ("TOO_LARGE", 413, "too_large", 413),
    ("NOT_TEXT", 415, "non_text_content", 415),
    ("TIMEOUT", 504, "fetch_timeout", 504),
    ("TOO_MANY_REDIRECTS", 502, "too_many_redirects", 502),
    ("DNS", 502, "fetch_failed", 502),
    ("NETWORK", 502, "fetch_failed", 502),
    ("HTTP_404", 502, "fetch_failed", 502),
])
def test_mapping_erreurs_libry(client, make_token, monkeypatch, libry_code,
                               libry_status, expected_code, expected_status):
    """MUTATION M3 : tout écraser en ``500`` générique → ces 10 cas rougissent."""
    user_id = f"lib-err-{libry_code.lower()}"
    _make_user(user_id)
    monkeypatch.setattr(
        "libry_client.requests.post",
        lambda url, **kw: _FakeResponse(
            libry_status,
            {"error": "english detail from libry", "code": libry_code, "url": "https://example.com"},
        ),
    )

    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, user_id))

    assert resp.status_code == expected_status, resp.get_data(as_text=True)
    body = resp.get_json()
    assert body["code"] == expected_code
    assert body["ok"] is False
    # Le texte anglais de Libry n'est JAMAIS relayé (message FR court).
    assert "english detail from libry" not in resp.get_data(as_text=True)
    if libry_code.startswith("HTTP_"):
        assert body["http_status"] == 404


def test_bloque_url_nest_pas_une_erreur_dauthentification(client, make_token, monkeypatch):
    """Un 403 ``BLOCKED_URL`` reste un refus de CIBLE, pas un ``web_backend_auth``."""
    _make_user("lib-blocked-1")
    monkeypatch.setattr(
        "libry_client.requests.post",
        lambda url, **kw: _FakeResponse(403, {"error": "URL not allowed", "code": "BLOCKED_URL"}),
    )
    resp = client.post("/api/librarian/read", json={"url": "http://10.10.1.110"},
                       headers=_headers(make_token, "lib-blocked-1"))
    assert resp.status_code == 403
    assert resp.get_json()["code"] == "web_blocked_url"


# ── 4. 401 / 403 / 503 distincts, et 429 ─────────────────────────────

def test_401_sans_authentification(client, spy_post):
    """Sans jeton : 401 (barrière d'authentification), aucun appel réseau."""
    resp = client.post("/api/librarian/read", json={"url": "https://example.com"})
    assert resp.status_code == 401
    assert spy_post == []


def test_503_cle_refusee_par_libry(client, make_token, monkeypatch):
    """Clé refusée par Libry (401 sans code typé) → 503 ``web_backend_auth``."""
    _make_user("lib-auth-1")
    monkeypatch.setattr(
        "libry_client.requests.post",
        lambda url, **kw: _FakeResponse(401, {"error": "Invalid or missing API key"}),
    )
    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, "lib-auth-1"))
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "web_backend_auth"


def test_503_aucune_cle_configuree(client, make_token, spy_post):
    """Aucune clé Libry configurée → 503 ``web_backend_auth``, sans appel réseau."""
    _make_user("lib-auth-2", settings={"webRead": True})
    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, "lib-auth-2"))
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "web_backend_auth"
    assert spy_post == []


def test_503_libry_injoignable(client, make_token, monkeypatch):
    """Libry injoignable (erreur réseau) → 503 ``web_backend_down``."""
    _make_user("lib-down-1")

    def _boom(url, **kw):
        raise requests.ConnectionError("Connection refused")

    monkeypatch.setattr("libry_client.requests.post", _boom)
    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, "lib-down-1"))
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "web_backend_down"


def test_504_delai_client_depasse(client, make_token, monkeypatch):
    """Délai client dépassé (Libry muet) → 504 ``fetch_timeout``."""
    _make_user("lib-timeout-1")

    def _slow(url, **kw):
        raise requests.Timeout("read timed out")

    monkeypatch.setattr("libry_client.requests.post", _slow)
    resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                       headers=_headers(make_token, "lib-timeout-1"))
    assert resp.status_code == 504
    assert resp.get_json()["code"] == "fetch_timeout"


def test_429_rate_limited(client, make_token, spy_post):
    """Au-delà du débit autorisé : 429 ``rate_limited`` (code distinct du 403)."""
    from routes.librarian import READ_RATE_MAX_CALLS

    _make_user("lib-rate-1")
    codes = []
    statuses = []
    for _ in range(READ_RATE_MAX_CALLS + 1):
        resp = client.post("/api/librarian/read", json={"url": "https://example.com"},
                           headers=_headers(make_token, "lib-rate-1"))
        statuses.append(resp.status_code)
        codes.append(resp.get_json().get("code"))

    assert statuses[:-1] == [200] * READ_RATE_MAX_CALLS
    assert statuses[-1] == 429
    assert codes[-1] == "rate_limited"


# ── 5. La clé Libry ne sort JAMAIS ────────────────────────────────────

def test_cle_jamais_exposee(client, make_token, monkeypatch, caplog):
    """MUTATION M4 : un message d'erreur ou un log citant la clé → rouge.

    Vérifie un succès ET un échec, sur le corps HTTP comme sur les logs.
    """
    secret = "libry_SUPERSECRET_9876"
    _make_user("lib-key-1", api_key=secret)
    caplog.set_level(logging.DEBUG)

    monkeypatch.setattr("libry_client.requests.post",
                        lambda url, **kw: _FakeResponse(200, _page_payload()))
    ok = client.post("/api/librarian/read", json={"url": "https://example.com"},
                     headers=_headers(make_token, "lib-key-1"))
    assert ok.status_code == 200
    assert secret not in ok.get_data(as_text=True)
    assert secret not in caplog.text

    monkeypatch.setattr("libry_client.requests.post",
                        lambda url, **kw: _FakeResponse(401, {"error": "Invalid or missing API key"}))
    ko = client.post("/api/librarian/read", json={"url": "https://example.com"},
                     headers=_headers(make_token, "lib-key-1"))
    assert ko.status_code == 503
    assert secret not in ko.get_data(as_text=True)
    assert secret not in caplog.text

    # Un proxy qui recopie la clé dans son corps d'erreur ne la fait pas fuiter
    # pour autant : le client masque avant de composer son message.
    monkeypatch.setattr(
        "libry_client.requests.post",
        lambda url, **kw: _FakeResponse(500, {"error": f"bad header X-API-Key: {secret}"}),
    )
    leaky = client.post("/api/librarian/read", json={"url": "https://example.com"},
                        headers=_headers(make_token, "lib-key-1"))
    assert leaky.status_code == 502
    assert secret not in leaky.get_data(as_text=True)
    assert secret not in caplog.text


# ── 6. Réglages (relire-puis-réécrire, clé masquée) ───────────────────

def test_reglages_defauts(client, make_token):
    """Défauts : webRead FAUX, 20000 caractères par page, 3 pages par tour."""
    _make_user("lib-set-1", settings={"theme": "dark"})

    body = client.get("/api/librarian/settings",
                      headers=_headers(make_token, "lib-set-1")).get_json()

    assert body["webRead"] is False
    assert body["webMaxCharsPerPage"] == 20000
    assert body["webMaxPagesPerTurn"] == 3
    assert body["libryApiKey"] == ""
    assert body["libryApiKeySet"] is False
    # URL : aucune valeur stockée par défaut ; l'URL effective est publiée à part.
    assert body["libryUrl"] == ""
    assert body["libryUrlEffective"] == "http://10.10.0.5:3007"


def test_reglages_aller_retour_ne_fige_pas_lurl(client, make_token):
    """Renvoyer tel quel le payload du GET ne PIN pas l'URL par défaut.

    Sans cela, la première ouverture de l'UI figerait le défaut (ou la valeur
    d'environnement) dans ``users.settings`` : une évolution du défaut ne
    s'appliquerait plus jamais à cet utilisateur.
    """
    # Utilisateur SANS URL Libry explicite (état par défaut du compte).
    _make_user("lib-set-6", settings={"theme": "dark"})
    headers = _headers(make_token, "lib-set-6")

    payload = client.get("/api/librarian/settings", headers=headers).get_json()
    payload["webRead"] = True
    resp = client.post("/api/librarian/settings", json=payload, headers=headers)
    assert resp.status_code == 200, resp.get_data(as_text=True)

    stored = _settings_of("lib-set-6")
    assert "libryUrl" not in stored, "l'URL par défaut ne doit pas être persistée"
    assert resp.get_json()["libryUrlEffective"] == "http://10.10.0.5:3007"


def test_reglages_relire_puis_reecrire(client, make_token):
    """Écrire un réglage ne doit pas écraser les autres clés de ``users.settings``."""
    _make_user("lib-set-2", settings={"theme": "dark", "blobbyMode": "active"})

    resp = client.post("/api/librarian/settings", json={"webRead": True, "webMaxPagesPerTurn": 5},
                       headers=_headers(make_token, "lib-set-2"))
    assert resp.status_code == 200
    assert resp.get_json()["webRead"] is True

    stored = _settings_of("lib-set-2")
    assert stored["theme"] == "dark"
    assert stored["blobbyMode"] == "active"
    assert stored["webRead"] is True
    assert stored["webMaxPagesPerTurn"] == 5


def test_reglages_bornes(client, make_token):
    """Valeurs hors bornes → 400 ``bad_argument`` (plafond dur 100000 / 20)."""
    _make_user("lib-set-3")

    for payload in ({"webMaxCharsPerPage": 0}, {"webMaxCharsPerPage": 100001},
                    {"webMaxPagesPerTurn": 0}, {"webMaxPagesPerTurn": 21},
                    {"webMaxCharsPerPage": "beaucoup"}):
        resp = client.post("/api/librarian/settings", json=payload,
                           headers=_headers(make_token, "lib-set-3"))
        assert resp.status_code == 400, (payload, resp.get_data(as_text=True))
        assert resp.get_json()["code"] == "bad_argument"


def test_reglages_cle_masquee_admin_seulement(client, make_token):
    """La clé n'est jamais renvoyée en clair ; seul un admin peut la définir."""
    _make_user("lib-set-4")
    _make_user("lib-set-admin", role="admin")

    refused = client.post("/api/librarian/settings",
                          json={"libryApiKey": "libry_NEWKEY_0001"},
                          headers=_headers(make_token, "lib-set-4"))
    assert refused.status_code == 403
    assert refused.get_json()["code"] == "admin_required"

    written = client.post("/api/admin/settings/librarian",
                          json={"libryUrl": "http://10.10.0.5:3007", "libryApiKey": "libry_NEWKEY_0001"},
                          headers=_headers(make_token, "lib-set-admin", role="admin"))
    assert written.status_code == 200, written.get_data(as_text=True)
    body = written.get_json()
    assert body["libryApiKey"] == "••••0001"
    assert body["libryApiKeySet"] is True
    assert "libry_NEWKEY_0001" not in written.get_data(as_text=True)

    # Un ré-enregistrement avec l'aperçu masqué ne détruit PAS la clé stockée.
    resaved = client.post("/api/admin/settings/librarian",
                          json={"libryApiKey": body["libryApiKey"]},
                          headers=_headers(make_token, "lib-set-admin", role="admin"))
    assert resaved.status_code == 200
    assert _settings_of("lib-set-admin")["libryApiKey"] == "libry_NEWKEY_0001"


def test_reglages_admin_route_protegee(client, make_token):
    """``/api/admin/settings/librarian`` suit le patron admin : 403/401."""
    _make_user("lib-set-5")
    assert client.get("/api/admin/settings/librarian").status_code == 401
    refused = client.get("/api/admin/settings/librarian",
                         headers=_headers(make_token, "lib-set-5"))
    assert refused.status_code == 403
