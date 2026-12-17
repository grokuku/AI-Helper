"""Tests du split de la configuration LLM : fournisseurs + modèles.

Couvre :
  1. DDL ``llm_providers`` / ``llm_models`` (+ index) et migration des lignes
     ``ai_presets`` : déduplication (3 presets → 2 fournisseurs), idempotence au
     2ᵉ passage, cas limites (URL vide, clé vide, noms en doublon, global sans
     ``user_id``), jeton Fernet recopié TEL QUEL (aucun ré-encodage) ;
  2. CRUD ``/api/llm-providers`` et ``/api/llm-models`` : clé masquée
     (``api_key_preview``), jamais exposée, masque qui n'écrase pas la clé,
     effacement explicite ;
  3. garde de propriété DOUBLE (modèle + fournisseur) : 404 anti-énumération,
     refus d'attacher un modèle au fournisseur d'autrui ;
  4. façade ``/api/presets`` : forme de réponse HISTORIQUE inchangée ;
  5. les 6 lecteurs + les 2 sondes lisent les NOUVELLES tables (un modèle créé
     par la nouvelle API et sans ligne ``ai_presets`` est utilisable partout) ;
  6. SSRF toujours active à l'écriture du fournisseur ;
  7. ``SENSITIVE_COLUMNS`` contient les deux tables ;
  8. preuve statique : plus aucun ``SELECT`` sur ``ai_presets`` hors migration.
"""

import re
import socket
import sqlite3
from pathlib import Path
from unittest import mock

import pytest

REPO = Path(__file__).resolve().parents[2]


# ── Outils ────────────────────────────────────────────────────────────


_PUBLIC_HOSTS = {"api.example.com": "8.8.8.8", "llm.example.com": "8.8.4.4"}


def _fake_getaddrinfo(host, *args, **kwargs):
    ip = _PUBLIC_HOSTS.get(str(host).lower())
    if ip is None:
        raise socket.gaierror(-2, "Name or service not known")
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443))]


@pytest.fixture(autouse=True)
def _dns_public_only():
    """Résolution DNS simulée : seuls les hôtes de test publics résolvent.

    La politique anti-SSRF reste donc EXERCÉE (un hôte inconnu ou privé est
    toujours refusé) ; on évite simplement d'avoir à mocker getaddrinfo à
    chaque création de fournisseur.
    """
    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        yield


def _ensure_user(user_id="test-user-123", role="user"):
    """``ON CONFLICT DO UPDATE`` (jamais ``INSERT OR REPLACE``) : un REPLACE
    déclencherait ``ON DELETE SET NULL`` sur ``ai_presets.user_id``."""
    from routes.helpers import get_db

    conn = get_db()
    conn.execute(
        "INSERT INTO users (id, username, role) VALUES (?, ?, ?) "
        "ON CONFLICT(id) DO UPDATE SET username = excluded.username, role = excluded.role",
        (user_id, "user_%s" % user_id[:8], role),
    )
    conn.commit()
    conn.close()


def _headers_for(make_token, user_id="test-user-123", role="user"):
    _ensure_user(user_id, role=role)
    return {"Authorization": "Bearer %s" % make_token(user_id, role=role)}


def _create_provider(client, headers, name="FournisseurTest", base_url="https://api.example.com",
                     api_key="sk-PROVIDER-SECRET-77", ptype="openai", **extra):
    payload = {"name": name, "type": ptype, "base_url": base_url, "api_key": api_key}
    payload.update(extra)
    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        r = client.post("/api/llm-providers", json=payload, headers=headers)
    assert r.status_code in (200, 201), r.get_data(as_text=True)
    return r.get_json()["id"]


def _create_model(client, headers, provider_id, name="ModeleTest", model="gpt-test", **extra):
    payload = {"name": name, "provider_id": provider_id, "model": model}
    payload.update(extra)
    r = client.post("/api/llm-models", json=payload, headers=headers)
    assert r.status_code == 201, r.get_data(as_text=True)
    return r.get_json()["id"]


def _legacy_db():
    """Base en mémoire au schéma HISTORIQUE (users + ai_presets complets)."""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT)")
    conn.execute("""
        CREATE TABLE ai_presets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT,
            name TEXT NOT NULL,
            engine TEXT DEFAULT 'openai',
            base_url TEXT NOT NULL DEFAULT '',
            api_key_encrypted TEXT DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            is_global INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            is_client_side INTEGER DEFAULT 0,
            supports_vision INTEGER NOT NULL DEFAULT 0,
            context_length INTEGER,
            context_source TEXT,
            context_checked_at TEXT
        )
    """)
    conn.execute("""
        CREATE TABLE generated_prompts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT,
            preset_id INTEGER
        )
    """)
    return conn


def _insert_legacy(conn, name, base_url="https://api.example.com", enc="", model="m1",
                   user_id="u1", engine="openai", is_global=0, is_client_side=0,
                   supports_vision=0, context_length=None, context_source=None,
                   context_checked_at=None):
    cur = conn.execute(
        "INSERT INTO ai_presets (user_id, name, engine, base_url, api_key_encrypted, model, "
        "is_global, is_client_side, supports_vision, context_length, context_source, "
        "context_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (user_id, name, engine, base_url, enc, model, is_global, is_client_side,
         supports_vision, context_length, context_source, context_checked_at),
    )
    conn.commit()
    return cur.lastrowid


# ── 1. DDL + migration ────────────────────────────────────────────────


def test_llm_tables_exist_with_expected_columns(app_ctx):
    from routes.helpers import get_db

    conn = get_db()
    prov_cols = {r[1] for r in conn.execute("PRAGMA table_info(llm_providers)").fetchall()}
    model_cols = {r[1] for r in conn.execute("PRAGMA table_info(llm_models)").fetchall()}
    conn.close()
    assert {"id", "user_id", "name", "type", "base_url", "api_key_encrypted",
            "is_global", "is_client_side", "dedup_key", "created_at", "updated_at"} <= prov_cols
    assert {"id", "user_id", "provider_id", "name", "model", "is_global",
            "supports_vision", "context_length", "context_source",
            "context_checked_at", "legacy_preset_id"} <= model_cols


def test_llm_models_has_index_on_provider_id(app_ctx):
    from routes.helpers import get_db

    conn = get_db()
    indexes = [r[1] for r in conn.execute("PRAGMA index_list(llm_models)").fetchall()]
    indexed_cols = []
    for name in indexes:
        indexed_cols.append([r[2] for r in conn.execute("PRAGMA index_info(%s)" % name).fetchall()])
    conn.close()
    assert ["provider_id"] in indexed_cols, indexed_cols


def test_migration_dedup_three_presets_one_provider():
    """3 presets dont 2 partagent URL + clé ⇒ 2 fournisseurs, 3 modèles."""
    import llm_store

    conn = _legacy_db()
    _insert_legacy(conn, "p1", base_url="https://api.example.com", enc="TOKEN-A", model="m1")
    _insert_legacy(conn, "p2", base_url="https://api.example.com", enc="TOKEN-A", model="m2")
    _insert_legacy(conn, "p3", base_url="https://llm.example.com", enc="TOKEN-B", model="m3")

    stats = llm_store.sync_legacy_presets(conn)
    assert stats["models_created"] == 3
    providers = conn.execute("SELECT * FROM llm_providers").fetchall()
    models = conn.execute("SELECT * FROM llm_models ORDER BY id").fetchall()
    assert len(providers) == 2, "M1 : la déduplication URL+clé doit fusionner p1 et p2"
    assert len(models) == 3
    # p1 et p2 pointent le MÊME fournisseur, p3 un autre
    assert models[0]["provider_id"] == models[1]["provider_id"]
    assert models[2]["provider_id"] != models[0]["provider_id"]
    # noms de fournisseurs dérivés de l'hôte (uniques)
    names = sorted(p["name"] for p in providers)
    assert names == ["api.example.com", "llm.example.com"]


def test_migration_is_idempotent():
    """M2 : rejouer la migration ne crée ni fournisseur ni modèle en double."""
    import llm_store

    conn = _legacy_db()
    _insert_legacy(conn, "p1", enc="TOKEN-A", model="m1")
    _insert_legacy(conn, "p2", enc="TOKEN-A", model="m2")
    first = llm_store.sync_legacy_presets(conn)
    assert first["models_created"] == 2

    second = llm_store.sync_legacy_presets(conn)
    assert second == {"providers_created": 0, "models_created": 0, "models_updated": 0}
    assert conn.execute("SELECT COUNT(*) FROM llm_models").fetchone()[0] == 2
    assert conn.execute("SELECT COUNT(*) FROM llm_providers").fetchone()[0] == 1
    # legacy_preset_id (UNIQUE) rattache chaque modèle à son preset
    rows = conn.execute("SELECT id, legacy_preset_id FROM llm_models ORDER BY id").fetchall()
    assert [r["legacy_preset_id"] for r in rows] == [1, 2]
    assert [r["id"] for r in rows] == [1, 2]


def test_migration_preserves_fernet_token_verbatim(app_ctx):
    """Le jeton Fernet est RECOPIÉ tel quel (aucun ré-encodage)."""
    import llm_store
    from routes.helpers import decrypt_api_key, encrypt_api_key

    token = encrypt_api_key("sk-FERNET-INTACT-123")
    conn = _legacy_db()
    _insert_legacy(conn, "p1", enc=token, model="m1")
    llm_store.sync_legacy_presets(conn)
    prov = conn.execute("SELECT api_key_encrypted FROM llm_providers").fetchone()
    assert prov["api_key_encrypted"] == token, "le jeton ne doit pas être ré-encodé"
    assert decrypt_api_key(prov["api_key_encrypted"]) == "sk-FERNET-INTACT-123"


def test_migration_edge_cases():
    """URL vide, clé vide, noms en doublon, global sans user_id : aucun crash."""
    import llm_store

    conn = _legacy_db()
    _insert_legacy(conn, "meme-nom", base_url="", enc="", model="", user_id="u1", engine="")
    _insert_legacy(conn, "meme-nom", base_url="", enc="", model="x", user_id="u1")
    _insert_legacy(conn, "global", base_url="https://api.example.com", enc="T", model="g",
                   user_id=None, is_global=1, is_client_side=1, supports_vision=1,
                   context_length=8192, context_source="manual",
                   context_checked_at="2026-01-01T00:00:00+00:00")

    stats = llm_store.sync_legacy_presets(conn)
    assert stats["models_created"] == 3
    # Les deux presets "meme-nom" (URL et clé vides) fusionnent sur UN fournisseur
    assert conn.execute("SELECT COUNT(*) FROM llm_providers").fetchone()[0] == 2
    # engine vide → type 'openai' (COALESCE(NULLIF(engine,''),'openai'))
    types = [r["type"] for r in conn.execute("SELECT type FROM llm_providers").fetchall()]
    assert types == ["openai", "openai"]
    # Ligne globale : user_id NULL, drapeaux et contexte recopiés
    glob = conn.execute(
        "SELECT m.*, p.is_client_side AS client, p.user_id AS prov_user FROM llm_models m "
        "JOIN llm_providers p ON p.id = m.provider_id WHERE m.name = 'global'").fetchone()
    assert glob["user_id"] is None
    assert glob["prov_user"] is None
    assert glob["is_global"] == 1
    assert glob["supports_vision"] == 1
    assert glob["client"] == 1
    assert glob["context_length"] == 8192
    assert glob["context_source"] == "manual"
    assert glob["context_checked_at"] == "2026-01-01T00:00:00+00:00"


def test_migration_provider_name_collision_suffixed():
    """Deux fournisseurs de même hôte (clés différentes) : noms distincts."""
    import llm_store

    conn = _legacy_db()
    _insert_legacy(conn, "p1", base_url="https://api.example.com", enc="TOKEN-A")
    _insert_legacy(conn, "p2", base_url="https://api.example.com", enc="TOKEN-B")
    llm_store.sync_legacy_presets(conn)
    names = sorted(r["name"] for r in conn.execute("SELECT name FROM llm_providers").fetchall())
    assert names == ["api.example.com", "api.example.com (2)"]


def test_migration_reprojects_direct_legacy_edit():
    """Une écriture directe dans ``ai_presets`` est répercutée à la relecture."""
    import llm_store

    conn = _legacy_db()
    pid = _insert_legacy(conn, "p1", enc="TOKEN-A", model="m1")
    llm_store.sync_legacy_presets(conn)
    conn.execute("UPDATE ai_presets SET context_length = 65536, context_source = 'family', "
                 "supports_vision = 1 WHERE id = ?", (pid,))
    conn.commit()
    stats = llm_store.sync_legacy_presets(conn)
    assert stats["models_updated"] == 1
    model = conn.execute("SELECT * FROM llm_models WHERE legacy_preset_id = ?", (pid,)).fetchone()
    assert model["context_length"] == 65536
    assert model["context_source"] == "family"
    assert model["supports_vision"] == 1


# ── 2. CRUD fournisseurs / modèles ────────────────────────────────────


def test_provider_crud_and_masked_key(client, make_token):
    headers = _headers_for(make_token)
    r = client.post("/api/llm-providers", json={
        "name": "MonFournisseur", "type": "ollama", "base_url": "https://api.example.com",
        "api_key": "sk-SECRET-1234"}, headers=headers)
    assert r.status_code == 201, r.get_data(as_text=True)
    body = r.get_json()
    pid = body["id"]
    assert body["api_key_set"] is True
    assert body["api_key_preview"].endswith("1234")
    assert "sk-SECRET-1234" not in r.get_data(as_text=True)

    listing = client.get("/api/llm-providers", headers=headers)
    assert listing.status_code == 200
    items = [p for p in listing.get_json() if p["id"] == pid]
    assert items and items[0]["type"] == "ollama"
    assert items[0]["base_url"] == "https://api.example.com"
    assert "sk-SECRET-1234" not in listing.get_data(as_text=True)

    single = client.get("/api/llm-providers/%d" % pid, headers=headers)
    assert single.status_code == 200
    assert single.get_json()["api_key_set"] is True
    assert "sk-SECRET-1234" not in single.get_data(as_text=True)

    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        upd = client.put("/api/llm-providers/%d" % pid, json={"name": "Renomme"}, headers=headers)
    assert upd.status_code == 200
    assert client.get("/api/llm-providers/%d" % pid, headers=headers).get_json()["name"] == "Renomme"

    assert client.delete("/api/llm-providers/%d" % pid, headers=headers).status_code == 200
    assert client.get("/api/llm-providers/%d" % pid, headers=headers).status_code == 404


def test_provider_masked_key_does_not_overwrite_stored_key(client, make_token):
    """M8 : renvoyer le masque (``••••1234``) conserve la VRAIE clé."""
    from routes.helpers import get_db, decrypt_api_key

    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="MaskProv", api_key="sk-VRAIE-CLE-9999")
    preview = client.get("/api/llm-providers/%d" % pid, headers=headers).get_json()["api_key_preview"]
    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        r = client.put("/api/llm-providers/%d" % pid,
                       json={"name": "MaskProv2", "api_key": preview}, headers=headers)
    assert r.status_code == 200
    conn = get_db()
    enc = conn.execute("SELECT api_key_encrypted FROM llm_providers WHERE id = ?", (pid,)).fetchone()[0]
    conn.close()
    assert decrypt_api_key(enc) == "sk-VRAIE-CLE-9999", "le masque ne doit jamais écraser la clé"


def test_provider_api_key_empty_clears_and_clear_flag(client, make_token):
    """D2 : ``""`` efface (comportement historique) ; ``api_key_clear`` aussi."""
    from routes.helpers import get_db

    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ClearProv", api_key="sk-TO-CLEAR-5555")
    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        client.put("/api/llm-providers/%d" % pid, json={"api_key": ""}, headers=headers)
    conn = get_db()
    enc = conn.execute("SELECT api_key_encrypted FROM llm_providers WHERE id = ?", (pid,)).fetchone()[0]
    conn.close()
    assert enc == ""
    out = client.get("/api/llm-providers/%d" % pid, headers=headers).get_json()
    assert out["api_key_set"] is False

    # api_key_clear explicite
    pid2 = _create_provider(client, headers, name="ClearProv2", api_key="sk-TO-CLEAR-6666",
                            base_url="https://llm.example.com")
    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        r = client.put("/api/llm-providers/%d" % pid2, json={"api_key_clear": True}, headers=headers)
    assert r.status_code == 200
    assert client.get("/api/llm-providers/%d" % pid2, headers=headers).get_json()["api_key_set"] is False


def test_provider_deduplicates_identical_creation(client, make_token):
    """Même URL + même clé + même propriétaire ⇒ le fournisseur existant."""
    headers = _headers_for(make_token)
    pid1 = _create_provider(client, headers, name="DupA", api_key="sk-DUP-0001")
    pid2 = _create_provider(client, headers, name="DupB", api_key="sk-DUP-0001")
    assert pid1 == pid2


def test_models_crud(client, make_token):
    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvCrud", api_key="sk-CRUD-1111")
    mid = _create_model(client, headers, pid, name="ModeleCRUD", model="gpt-x",
                        supports_vision=True, context_length=8192)

    listing = client.get("/api/llm-models", headers=headers)
    assert listing.status_code == 200
    items = [m for m in listing.get_json() if m["id"] == mid]
    assert items, "le modèle créé doit être listé"
    item = items[0]
    assert item["provider_id"] == pid
    assert item["provider_name"] == "ProvCrud"
    assert item["model"] == "gpt-x"
    assert item["supports_vision"] is True
    assert item["context_length"] == 8192
    assert item["context_source"] == "manual"

    single = client.get("/api/llm-models/%d" % mid, headers=headers)
    assert single.status_code == 200
    assert single.get_json()["id"] == mid

    r = client.put("/api/llm-models/%d" % mid, json={"name": "Renomme", "model": "gpt-y"},
                   headers=headers)
    assert r.status_code == 200
    assert client.get("/api/llm-models/%d" % mid, headers=headers).get_json()["model"] == "gpt-y"

    assert client.delete("/api/llm-models/%d" % mid, headers=headers).status_code == 200
    assert client.get("/api/llm-models/%d" % mid, headers=headers).status_code == 404


def test_models_list_never_exposes_provider_key(client, make_token):
    """M10 : la liste des modèles n'expose AUCUN champ de clé."""
    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvNoLeak", api_key="sk-NEVER-LEAK-4321")
    _create_model(client, headers, pid, name="ModeleNoLeak", model="m")

    listing = client.get("/api/llm-models", headers=headers)
    raw = listing.get_data(as_text=True)
    assert "sk-NEVER-LEAK-4321" not in raw
    assert "4321" not in raw, "même le masque ne doit pas apparaître dans la liste des modèles"
    for item in listing.get_json():
        for forbidden in ("api_key", "api_key_encrypted", "api_key_preview", "api_key_set"):
            assert forbidden not in item, "champ de clé exposé : %s" % forbidden


def test_models_delete_cascades_and_keeps_provider(client, make_token):
    from routes.helpers import get_db

    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvCascade", api_key="sk-CASCADE-1")
    m1 = _create_model(client, headers, pid, name="CascadeA")
    m2 = _create_model(client, headers, pid, name="CascadeB")
    assert client.delete("/api/llm-models/%d" % m1, headers=headers).status_code == 200
    # le fournisseur survit (un modèle reste)
    assert client.get("/api/llm-providers/%d" % pid, headers=headers).status_code == 200
    # supprimer le fournisseur supprime ses modèles (FK CASCADE)
    assert client.delete("/api/llm-providers/%d" % pid, headers=headers).status_code == 200
    conn = get_db()
    left = conn.execute("SELECT COUNT(*) FROM llm_models WHERE id = ?", (m2,)).fetchone()[0]
    conn.close()
    assert left == 0


# ── 3. Garde de propriété double ──────────────────────────────────────


def test_foreign_provider_invisible_and_attachable_refused(client, make_token):
    """M5 : fournisseur d'autrui = introuvable (404) partout."""
    owner = _headers_for(make_token, "owner-prov-1")
    intruder = _headers_for(make_token, "intruder-prov-1")
    pid = _create_provider(client, owner, name="ProvPrive", api_key="sk-PRIVE-2222")

    assert client.get("/api/llm-providers/%d" % pid, headers=intruder).status_code == 404
    assert client.put("/api/llm-providers/%d" % pid, json={"name": "x"},
                      headers=intruder).status_code == 404
    assert client.delete("/api/llm-providers/%d" % pid, headers=intruder).status_code == 404
    listing = client.get("/api/llm-providers", headers=intruder).get_json()
    assert all(p["id"] != pid for p in listing)

    # Attacher un modèle personnel au fournisseur d'autrui : refusé
    r = client.post("/api/llm-models", json={"name": "Pirate", "provider_id": pid, "model": "m"},
                    headers=intruder)
    assert r.status_code == 404
    assert "sk-PRIVE-2222" not in r.get_data(as_text=True)


def test_foreign_model_404_everywhere(client, make_token):
    owner = _headers_for(make_token, "owner-mod-1")
    intruder = _headers_for(make_token, "intruder-mod-1")
    pid = _create_provider(client, owner, name="ProvModPrive", api_key="sk-MODPRIVE-3333")
    mid = _create_model(client, owner, pid, name="ModelePrive", model="m")

    assert client.get("/api/llm-models/%d" % mid, headers=intruder).status_code == 404
    assert client.put("/api/llm-models/%d" % mid, json={"name": "x"},
                      headers=intruder).status_code == 404
    assert client.delete("/api/llm-models/%d" % mid, headers=intruder).status_code == 404
    # Façade : même 404 anti-énumération
    assert client.get("/api/presets/%d" % mid, headers=intruder).status_code == 404
    assert all(m["id"] != mid for m in client.get("/api/llm-models", headers=intruder).get_json())


def test_model_on_foreign_provider_is_not_resolvable(client, make_token):
    """M5 (double garde) : modèle personnel de B sur le fournisseur privé de A.

    Le modèle est bien visible de B (user_id = B) mais son FOURNISSEUR ne
    l'est pas : il doit être introuvable (ni listé, ni résolu par un lecteur).
    """
    from routes.helpers import get_db
    import llm_store
    from routes.enhance import _resolve_preset

    owner = _headers_for(make_token, "owner-dbl-1")
    intruder = _headers_for(make_token, "intruder-dbl-1")
    pid = _create_provider(client, owner, name="ProvDouble", api_key="sk-DOUBLE-4444")

    conn = get_db()
    mid = llm_store.insert_model(conn, "intruder-dbl-1", pid, "ModeleDouble", "m")
    conn.commit()
    conn.close()

    listing = client.get("/api/llm-models", headers=intruder).get_json()
    assert all(m["id"] != mid for m in listing), "M5 : modèle d'autrui ne doit pas être listé"
    assert client.get("/api/llm-models/%d" % mid, headers=intruder).status_code == 404
    assert client.get("/api/presets/%d" % mid, headers=intruder).status_code == 404

    conn = get_db()
    resolved = _resolve_preset(conn, mid, "intruder-dbl-1")
    conn.close()
    # soit l'erreur (jsonify, status) soit un AUTRE modèle (repli), jamais celui-là
    assert isinstance(resolved, tuple) or resolved["id"] != mid


# ── 4. Façade /api/presets : contrat inchangé ─────────────────────────


_PRESET_KEYS = {
    "id", "user_id", "name", "engine", "base_url", "model", "is_global",
    "is_client_side", "supports_vision", "owner_name", "created_at",
    "context_length", "context_source", "context_checked_at",
}


def test_presets_facade_list_shape_unchanged(client, make_token):
    """M9 : la façade rend EXACTEMENT les mêmes clés qu'avant le split."""
    headers = _headers_for(make_token)
    r = client.post("/api/presets", json={
        "name": "FacadeShape", "base_url": "https://api.example.com",
        "api_key": "sk-FACADE-1", "model": "m-facade"}, headers=headers)
    assert r.status_code == 201, r.get_data(as_text=True)
    pid = r.get_json()["id"]
    assert set(r.get_json().keys()) == {"id", "name"}

    listing = client.get("/api/presets", headers=headers)
    assert listing.status_code == 200
    items = [p for p in listing.get_json() if p["id"] == pid]
    assert items, "le preset créé doit être listé par la façade"
    assert set(items[0].keys()) == _PRESET_KEYS, set(items[0].keys()) ^ _PRESET_KEYS
    assert "sk-FACADE-1" not in listing.get_data(as_text=True)

    single = client.get("/api/presets/%d" % pid, headers=headers)
    assert single.status_code == 200
    assert set(single.get_json().keys()) == _PRESET_KEYS - {"owner_name"}
    assert single.get_json()["engine"] == "openai"
    assert single.get_json()["base_url"] == "https://api.example.com"
    assert single.get_json()["model"] == "m-facade"

    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo):
        assert client.put("/api/presets/%d" % pid, json={"name": "FacadeRenomme"},
                          headers=headers).status_code == 200
    assert client.get("/api/presets/%d" % pid, headers=headers).get_json()["name"] == "FacadeRenomme"

    dup = client.post("/api/presets/%d/duplicate" % pid, headers=headers)
    assert dup.status_code == 201
    assert dup.get_json()["name"] == "FacadeRenomme (copie)"

    assert client.delete("/api/presets/%d" % pid, headers=headers).status_code == 200
    assert client.get("/api/presets/%d" % pid, headers=headers).status_code == 404


def test_presets_facade_probe_endpoints_still_work(client, make_token):
    """Sondes : /presets/list-models et /presets/<id>/models (502 sans réseau)."""
    headers = _headers_for(make_token)
    r = client.post("/api/presets/list-models", json={"base_url": "https://api.example.com",
                                                     "api_key": "k"}, headers=headers)
    assert r.status_code == 502 or r.status_code == 200

    pid = _create_provider(client, headers, name="ProvSonde", api_key="sk-SONDE-1")
    mid = _create_model(client, headers, pid, name="ModeleSonde", model="m")
    with mock.patch("routes.llm_config._safe_llm_get") as mget:
        resp = type("R", (), {"ok": True, "status_code": 200,
                              "json": lambda self: {"data": [{"id": "m1", "name": "M1"}]},
                              "raise_for_status": lambda self: None})()
        mget.return_value = resp
        out = client.get("/api/presets/%d/models" % mid, headers=headers)
    assert out.status_code == 200
    assert out.get_json()[0]["id"] == "m1"


def test_presets_facade_detect_context_persists_on_model(client, make_token):
    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvDetect", api_key="sk-DETECT-1")
    mid = _create_model(client, headers, pid, name="ModeleDetect", model="deepseek-chat")

    class _FakeResp:
        ok = True
        status_code = 200

        def json(self):
            return {"data": [{"id": "deepseek-chat", "context_length": 65536}]}

    with mock.patch("socket.getaddrinfo", side_effect=_fake_getaddrinfo), \
         mock.patch("requests.get", return_value=_FakeResp()), \
         mock.patch("routes.llm_config._safe_llm_post"):
        r = client.post("/api/presets/%d/detect-context" % mid, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    assert r.get_json()["detected_length"] == 65536
    item = client.get("/api/llm-models/%d" % mid, headers=headers).get_json()
    assert item["context_length"] == 65536
    assert item["context_source"] == "auto"
    assert "sk-DETECT-1" not in r.get_data(as_text=True)


# ── 5. Les 6 lecteurs + 2 sondes lisent les NOUVELLES tables ──────────


def _new_style_model(client, make_token, headers=None, name="ModeleNouveau", model="gpt-neuf",
                     api_key="sk-NOUVEAU-8888", **extra):
    """Modèle créé par la NOUVELLE API (donc SANS ligne ``ai_presets``).

    C'est la preuve la plus forte que plus aucun lecteur ne lit l'ancienne
    table : rien n'existe dans ``ai_presets`` pour ce modèle.
    """
    headers = headers or _headers_for(make_token)
    pid = _create_provider(client, headers, name="Prov" + name, api_key=api_key)
    mid = _create_model(client, headers, pid, name=name, model=model, **extra)
    assert _legacy_row(mid) is None
    return mid, pid


def _legacy_row(preset_id):
    from routes.helpers import get_db

    conn = get_db()
    row = conn.execute("SELECT * FROM ai_presets WHERE id = ?", (preset_id,)).fetchone()
    conn.close()
    return row


def test_reader_resolve_preset_reads_new_tables(client, make_token, app_ctx):
    """Lecteur 1 (enhance._resolve_preset)."""
    from routes.helpers import get_db
    from routes.enhance import _resolve_preset

    mid, _pid = _new_style_model(client, make_token, name="Lecteur1")
    _ensure_user()
    conn = get_db()
    preset = _resolve_preset(conn, mid, "test-user-123")
    conn.close()
    assert isinstance(preset, dict), preset
    assert preset["id"] == mid
    assert preset["model"] == "gpt-neuf"
    assert preset["base_url"] == "https://api.example.com"
    assert preset["api_key_encrypted"], "la clé vit sur le fournisseur"


def test_reader_prepare_enhance_uses_new_tables(client, make_token):
    """Lecteur 2 (enhance._prepare_enhance) : bout en bout via /api/enhance/prepare."""
    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvLecteur2", api_key="sk-LECTEUR2-1",
                           is_client_side=1)
    mid = _create_model(client, headers, pid, name="Lecteur2", model="gpt-neuf")
    assert _legacy_row(mid) is None
    r = client.post("/api/enhance/prepare", json={
        "text": "a cat", "preset_id": mid, "template_id": 1}, headers=headers)
    assert r.status_code == 200, r.get_data(as_text=True)
    body = r.get_json()
    assert body["status"] == "awaiting_llm"
    assert body["llm_request"]["model"] == "gpt-neuf"
    assert "sk-LECTEUR2-1" not in r.get_data(as_text=True)


def test_reader_rehydrate_llm_config_reads_new_tables(client, make_token, app_ctx):
    """Lecteur 3 (enhance._rehydrate_llm_config)."""
    from routes.helpers import get_db
    from routes.enhance import _rehydrate_llm_config

    mid, _pid = _new_style_model(client, make_token, name="Lecteur3",
                                 api_key="sk-REHYDRATE-7777")
    conn = get_db()
    prepared = {"preset_id": mid, "llm_config": {}}
    _rehydrate_llm_config(conn, prepared)
    conn.close()
    assert prepared["llm_config"]["api_key"] == "sk-REHYDRATE-7777"


def test_reader_prepare_keywords_llm_call_reads_new_tables(client, make_token):
    """Lecteur 4 (enhance._prepare_keywords_llm_call) — requête PROPRE."""
    mid, _pid = _new_style_model(client, make_token, name="Lecteur4")
    headers = _headers_for(make_token)
    with mock.patch("routes.enhance._call_llm_internal") as mllm:
        mllm.return_value = {"choices": [{"message": {"content": "kw"}}], "usage": {}}
        r = client.post("/api/keywords/llm-process", headers=headers,
                        json={"preset_id": mid, "instruction": "genere"})
    assert r.status_code == 200, r.get_data(as_text=True)
    assert mllm.call_args.args[1]["base_url"] == "https://api.example.com"
    assert mllm.call_args.args[0]["model"] == "gpt-neuf"
    assert "sk-NOUVEAU-8888" not in r.get_data(as_text=True)


def test_reader_vision_preset_reads_new_tables(client, make_token, app_ctx):
    """Lecteur 5 (media._resolve_vision_preset)."""
    from routes.helpers import get_db
    from routes.media import _resolve_vision_preset

    mid, _pid = _new_style_model(client, make_token, name="Lecteur5",
                                 supports_vision=True, api_key="sk-VISION-6666")
    _ensure_user()
    conn = get_db()
    row, err = _resolve_vision_preset(conn, "test-user-123", mid)
    conn.close()
    assert err is None, err
    assert row["id"] == mid
    assert row["supports_vision"] == 1
    # sélection automatique (sans preset_id) : un modèle vision est trouvé
    conn = get_db()
    row2, err2 = _resolve_vision_preset(conn, "test-user-123", None)
    conn.close()
    assert err2 is None, err2
    assert row2["supports_vision"] == 1


def test_reader_music3_reads_new_tables(client, make_token, app_ctx):
    """Lecteur 6 (music3._resolve_music_llm_config) — délègue au résolveur."""
    from routes.music3 import _resolve_music_llm_config

    mid, _pid = _new_style_model(client, make_token, name="Lecteur6",
                                 api_key="sk-MUSIC-3131")
    _ensure_user()
    cfg = _resolve_music_llm_config("test-user-123", mid)
    assert cfg is not None
    assert cfg["base_url"] == "https://api.example.com"
    assert cfg["api_key"] == "sk-MUSIC-3131"
    assert cfg["model"] == "gpt-neuf"


def test_readers_use_the_requested_model_not_the_first(client, make_token, app_ctx):
    """Un modèle créé par la nouvelle API est bien CELUI résolu par son id."""
    from routes.helpers import get_db
    from routes.enhance import _resolve_preset

    mid, _pid = _new_style_model(client, make_token, name="Cible",
                                 model="gpt-cible", api_key="sk-CIBLE-5555")
    _ensure_user()
    conn = get_db()
    preset = _resolve_preset(conn, mid, "test-user-123")
    conn.close()
    assert preset["id"] == mid
    assert preset["name"] == "Cible"
    assert preset["model"] == "gpt-cible"


def test_no_legacy_select_outside_migration_and_facade():
    """M6/M7 : plus AUCUN ``SELECT`` sur ``ai_presets`` hors migration/miroir.

    Le seul module autorisé à lire (et à alimenter en miroir) ``ai_presets``
    est ``llm_store.py`` : c'est lui qui porte la migration/projection. Les six
    lecteurs (enhance, media, music3) et les sondes lisent ``llm_models``.
    """
    allowed = {"llm_store.py", "db/init.py", "routes/presets.py"}
    offenders = []
    pattern = re.compile(r"SELECT[^;]{0,400}?FROM\s+ai_presets", re.IGNORECASE | re.DOTALL)
    for py in sorted((REPO / "backend").rglob("*.py")):
        rel = py.relative_to(REPO / "backend").as_posix()
        if rel.startswith("tests/") or rel in allowed:
            continue
        text = py.read_text(encoding="utf-8")
        if pattern.search(text):
            offenders.append(rel)
    assert offenders == [], "lecture de ai_presets à migrer : %s" % offenders


def test_ai_presets_kept_as_backup_never_dropped(app_ctx):
    """``ai_presets`` est gelée mais CONSERVÉE (sauvegarde de la migration)."""
    from routes.helpers import get_db

    conn = get_db()
    cols = {r[1] for r in conn.execute("PRAGMA table_info(ai_presets)").fetchall()}
    conn.close()
    assert "api_key_encrypted" in cols


# ── 6. SSRF toujours active à l'écriture du fournisseur ───────────────


def test_provider_create_ssrf_blocked(client, make_token, monkeypatch):
    """M4 : POST /api/llm-providers valide l'URL (protection conservée)."""
    monkeypatch.delenv("AIH_ALLOW_PRIVATE_LLM_HOSTS", raising=False)
    headers = _headers_for(make_token)
    r = client.post("/api/llm-providers", json={
        "name": "Interne", "base_url": "https://192.168.1.10", "api_key": "k"}, headers=headers)
    assert r.status_code == 400
    body = r.get_json()["error"]
    assert "AIH_ALLOW_PRIVATE_LLM_HOSTS" in body
    assert "192.168.1.10" not in body
    listing = client.get("/api/llm-providers", headers=headers).get_json()
    assert all(p["name"] != "Interne" for p in listing)


def test_provider_put_ssrf_blocked_on_url_change(client, make_token, monkeypatch):
    monkeypatch.delenv("AIH_ALLOW_PRIVATE_LLM_HOSTS", raising=False)
    headers = _headers_for(make_token)
    pid = _create_provider(client, headers, name="ProvPutSsrf")
    r = client.put("/api/llm-providers/%d" % pid, json={"base_url": "https://192.168.1.10"},
                   headers=headers)
    assert r.status_code == 400
    assert "AIH_ALLOW_PRIVATE_LLM_HOSTS" in r.get_json()["error"]
    assert client.get("/api/llm-providers/%d" % pid, headers=headers).get_json()["base_url"] \
        == "https://api.example.com"


def test_presets_facade_create_ssrf_still_blocks(client, make_token, monkeypatch):
    monkeypatch.delenv("AIH_ALLOW_PRIVATE_LLM_HOSTS", raising=False)
    headers = _headers_for(make_token)
    r = client.post("/api/presets", json={
        "name": "FacadeSsrf", "base_url": "https://192.168.1.10", "api_key": "k"}, headers=headers)
    assert r.status_code == 400
    assert "AIH_ALLOW_PRIVATE_LLM_HOSTS" in r.get_json()["error"]


# ── 7. Sync : les nouvelles tables restent hors export ────────────────


def test_sensitive_columns_contains_llm_tables():
    from routes.sync import SENSITIVE_COLUMNS, SYNC_COLLECTIONS

    assert "llm_providers" in SENSITIVE_COLUMNS
    assert "llm_models" in SENSITIVE_COLUMNS
    assert "ai_presets" in SENSITIVE_COLUMNS
    # jamais exportées (elles portent des clés chiffrées)
    assert "llm_providers" not in SYNC_COLLECTIONS
    assert "llm_models" not in SYNC_COLLECTIONS


# ── 8. Journalisation assainie ─────────────────────────────────────────


def test_prepare_enhance_log_has_no_url_nor_key_length():
    """Le log de ``_prepare_enhance`` ne doit plus exposer base_url/api_key_len."""
    src = (REPO / "backend" / "routes" / "enhance.py").read_text(encoding="utf-8")
    assert "api_key_len" not in src
    assert "base_url='{base_url}'" not in src
