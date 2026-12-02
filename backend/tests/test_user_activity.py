"""Tests de la DERNIÈRE ACTIVITÉ par utilisateur (``users.last_seen_*``).

Deux horodatages, deux questions DIFFÉRENTES :

  - ``last_seen_web_at`` : l'utilisateur s'est-il servi du SITE (cookie de
    session Flask) ?
  - ``last_seen_api_at`` : ses nodes ComfyUI tournent-ils (Bearer) ?

Contrat couvert ici :
  - migration ``ALTER TABLE ADD COLUMN`` IDEMPOTENTE (aucun rebuild) et lignes
    existantes laissées à ``NULL`` (``last_login`` intact) ;
  - appel par cookie ⇒ ``last_seen_web_at`` seul ; appel par Bearer ⇒
    ``last_seen_api_at`` seul ;
  - écriture THROTTLÉE (deux requêtes rapprochées ⇒ UNE seule écriture) ;
  - une écriture qui échoue (base qui « tousse ») ne fait JAMAIS échouer la
    requête ;
  - ``/api/auth/me`` (route que les nodes utilisent pour tester leur clé)
    trace bien l'activité API ;
  - ``/api/admin/users`` expose les nouvelles clés SANS retirer les anciennes
    (contrat additif) ;
  - le service public (2ᵉ process, sans identité) n'écrit rien.

Contrôles négatifs par mutation (chacun tue un test de ce fichier) :
  - M1 hook déplacé dans ``_sync_session_user`` ⇒ aveugle au Bearer (§3) ;
  - M2 throttle retiré ⇒ écriture à chaque requête (§4) ;
  - M3 kind inversé (web/api) ⇒ §2 et §3 ;
  - M4 écriture non protégée ⇒ §5 (la requête échouerait) ;
  - M5 garde ``_activity_touched`` retirée ⇒ §6 ;
  - M6 migration non idempotente ⇒ §1 ;
  - M8 ``/api/auth/me`` non couverte ⇒ §7 ;
  - M9 contrat qui retire une clé ⇒ §8.
"""

import sqlite3

import pytest
import security.auth as sa
from routes.helpers import get_db

PUBLIC_APP_PATH = "public_app.py"


# ── Helpers ────────────────────────────────────────────────────────────


def _ensure_user(user_id, role="user"):
    conn = get_db()
    conn.execute(
        "INSERT OR IGNORE INTO users (id, username, role) VALUES (?, ?, ?)",
        (user_id, f"user_{user_id[-8:]}", role),
    )
    conn.commit()
    conn.close()


def _read_activity(user_id):
    """(last_seen_web_at, last_seen_api_at) lus en BDD."""
    conn = get_db()
    row = conn.execute(
        "SELECT last_seen_web_at, last_seen_api_at FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    conn.close()
    assert row is not None, "l'utilisateur doit exister"
    return (row["last_seen_web_at"], row["last_seen_api_at"])


def _force_activity(user_id, **cols):
    """Écrit des valeurs SENTINELLES (pour prouver qu'une requête n'écrit pas)."""
    conn = get_db()
    sets = ", ".join(f"{name} = ?" for name in cols)
    conn.execute(
        f"UPDATE users SET {sets} WHERE id = ?",
        (*cols.values(), user_id),
    )
    conn.commit()
    conn.close()


def _clear_throttle():
    sa._ACTIVITY_LAST_WRITE.clear()


def _session_login(client, user_id):
    with client.session_transaction() as sess:
        sess["user"] = {
            "id": user_id,
            "username": f"user_{user_id[-8:]}",
            "display_name": f"User {user_id[-8:]}",
            "role": "user",
            "settings": {},
        }


def _jwt(user_id, role="user"):
    from auth import create_jwt

    return create_jwt(user_id, role=role)


def _bearer(token):
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
def _reset_activity_state():
    """Chaque test part d'un throttle VIDE (état mémoire du module)."""
    _clear_throttle()
    yield
    _clear_throttle()


# ── 1. Migration idempotente, lignes existantes à NULL ────────────────


def test_migration_is_idempotent_and_keeps_existing_rows(tmp_path):
    """Les 2 colonnes sont ajoutées, NULL pour l'existant, sans rebuild.

    Un ``ALTER TABLE`` non gardé lèverait « duplicate column name » au 2ᵉ
    passage (mutation M6) ; un rebuild de table perdrait ``last_login``.
    """
    from db.init import _migrate_users

    db_file = tmp_path / "legacy.db"
    conn = sqlite3.connect(str(db_file))
    conn.execute(
        "CREATE TABLE users ("
        " id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT,"
        " avatar TEXT, role TEXT DEFAULT 'user', settings TEXT DEFAULT '{}',"
        " guild_nickname TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,"
        " last_login TIMESTAMP DEFAULT CURRENT_TIMESTAMP)"
    )
    conn.execute(
        "INSERT INTO users (id, username, last_login) VALUES (?, ?, ?)",
        ("legacy-1", "legacy", "2023-04-05 06:07:08"),
    )
    conn.commit()

    _migrate_users(conn)  # 1ᵉʳ passage : ajoute les colonnes
    _migrate_users(conn)  # 2ᵉ passage : doit être un no-op silencieux
    conn.commit()

    cols = [r[1] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
    assert "last_seen_web_at" in cols, "colonne web ajoutée"
    assert "last_seen_api_at" in cols, "colonne api ajoutée"

    row = conn.execute(
        "SELECT last_login, last_seen_web_at, last_seen_api_at FROM users WHERE id = ?",
        ("legacy-1",),
    ).fetchone()
    conn.close()
    assert row[0] == "2023-04-05 06:07:08", "last_login INCHANGÉ"
    assert row[1] is None, "ligne existante : dernière visite inconnue (NULL)"
    assert row[2] is None, "ligne existante : activité nodes inconnue (NULL)"


# ── 2. Requête par COOKIE ⇒ web seulement ─────────────────────────────


def test_session_request_updates_web_only(client):
    user_id = "activity-session-user"
    _ensure_user(user_id)
    _force_activity(user_id, last_seen_web_at=None, last_seen_api_at=None)
    _session_login(client, user_id)

    resp = client.get("/api/settings")
    assert resp.status_code == 200, resp.get_json()

    web, api = _read_activity(user_id)
    assert web is not None, "la visite web est tracée"
    assert api is None, "une visite web ne doit PAS toucher last_seen_api_at"


# ── 3. Requête par BEARER ⇒ api seulement ─────────────────────────────


def test_bearer_request_updates_api_only(client):
    user_id = "activity-bearer-user"
    _ensure_user(user_id)
    _force_activity(user_id, last_seen_web_at=None, last_seen_api_at=None)

    resp = client.get("/api/settings", headers=_bearer(_jwt(user_id)))
    assert resp.status_code == 200, resp.get_json()

    web, api = _read_activity(user_id)
    assert api is not None, "l'activité nodes (Bearer) est tracée"
    assert web is None, "un appel Bearer ne doit PAS toucher last_seen_web_at"


# ── 4. Throttle : UNE écriture par fenêtre ────────────────────────────


def test_throttle_writes_once_per_window(client):
    """Deux requêtes rapprochées ⇒ une seule écriture (cf. ``_ACTIVITY_THROTTLE_S``).

    Prouvé par SENTINELLE : après la 1ʳᵉ requête on réécrit une valeur
    reconnaissable ; si la 2ᵉ requête avait écrit, la sentinelle aurait
    disparu.
    """
    user_id = "activity-throttle-user"
    _ensure_user(user_id)
    _session_login(client, user_id)

    sentinel = "2000-01-01 00:00:00"
    _force_activity(user_id, last_seen_web_at=sentinel)
    assert client.get("/api/settings").status_code == 200
    assert _read_activity(user_id)[0] != sentinel, "1ʳᵉ requête : écriture attendue"

    sentinel2 = "2001-01-01 00:00:00"
    _force_activity(user_id, last_seen_web_at=sentinel2)
    assert client.get("/api/settings").status_code == 200
    assert _read_activity(user_id)[0] == sentinel2, (
        "2ᵉ requête dans la fenêtre de throttle : AUCUNE écriture attendue"
    )


def test_touch_activity_honours_injected_clock():
    """Le throttle est logique : 0 s → écrit, 30 s → sauté, 61 s → écrit."""
    user_id = "activity-clock-user"
    _ensure_user(user_id)
    assert sa._touch_user_activity(user_id, "web", now=1000.0) is True
    assert sa._touch_user_activity(user_id, "web", now=1030.0) is False
    assert sa._touch_user_activity(user_id, "web", now=1061.0) is True
    # kind « api » a son PROPRE compteur
    assert sa._touch_user_activity(user_id, "api", now=1061.0) is True


# ── 5. Une écriture ne peut pas casser une requête ────────────────────


def test_write_failure_does_not_break_request(client, monkeypatch):
    """Base qui « tousse » ⇒ la requête répond quand même (jamais bloquant).

    Mesure : ``security.auth.get_db`` (SEUL utilisé par le traçage) lève ;
    la route doit tout de même rendre 200, et la colonne rester ``NULL``.
    """
    user_id = "activity-broken-db-user"
    _ensure_user(user_id)
    _force_activity(user_id, last_seen_web_at=None, last_seen_api_at=None)
    _session_login(client, user_id)

    def _boom(*_args, **_kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(sa, "get_db", _boom)

    resp = client.get("/api/settings")
    assert resp.status_code == 200, "le traçage ne doit JAMAIS faire échouer la requête"
    assert resp.get_json() == {}, "la réponse métier est intacte"

    monkeypatch.undo()
    assert _read_activity(user_id) == (None, None), "aucune écriture partielle"


def test_touch_activity_swallows_errors_outside_request():
    """``_touch_user_activity`` retourne False (sans lever) si la BDD échoue."""
    user_id = "activity-swallow-user"
    _ensure_user(user_id)
    _clear_throttle()
    import security.auth as module

    real = module.get_db
    module.get_db = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom"))
    try:
        assert module._touch_user_activity(user_id, "api") is False
    finally:
        module.get_db = real


# ── 6. Une seule écriture par requête (garde ``_activity_touched``) ───


def test_note_activity_is_idempotent_per_request(app, monkeypatch):
    """``_login_required`` empilé ⇒ le traçage ne s'exécute qu'UNE fois."""
    from flask import g

    calls = []
    monkeypatch.setattr(sa, "_touch_user_activity", lambda *a, **k: calls.append(a) or True)

    with app.test_request_context("/api/settings"):
        g.user_id = "activity-dedup-user"
        sa._note_user_activity()  # _login_required
        sa._note_user_activity()  # _admin_required → _login_required
        sa._note_user_activity()  # garde supplémentaire
        assert len(calls) == 1, f"une seule écriture par requête (got {len(calls)})"

        # Requête SUIVANTE : le hook ``before_request`` de app.py purge le
        # marqueur (sinon il fuiterait avec le contexte préservé par le test
        # client Flask) ⇒ le traçage redevient autorisé.
        g.pop("_activity_touched", None)
        sa._note_user_activity()
        assert len(calls) == 2, "la garde est par requête, pas par process"


def test_activity_marker_is_reset_between_requests(client, monkeypatch):
    """Deux requêtes successives ⇒ deux traçages (aucun marqueur qui fuit)."""
    calls = []
    monkeypatch.setattr(sa, "_touch_user_activity", lambda *a, **k: calls.append(a) or True)
    user_id = "activity-reset-user"
    _ensure_user(user_id)
    _session_login(client, user_id)

    assert client.get("/api/settings").status_code == 200
    assert len(calls) == 1, "1ʳᵉ requête tracée"
    assert client.get("/api/settings").status_code == 200
    assert len(calls) == 2, "2ᵉ requête tracée aussi (marqueur purgé par app.py)"


# ── 7. /api/auth/me trace l'activité API (clé nommée) ─────────────────


def test_auth_me_updates_api_activity_with_named_key(client):
    """``/api/auth/me`` contourne ``_login_required`` : le hook doit y être."""
    user_id = "activity-me-user"
    _ensure_user(user_id)
    headers = _bearer(_jwt(user_id))
    created = client.post("/api/auth/tokens", json={"name": "Node ComfyUI"}, headers=headers)
    assert created.status_code == 201, created.get_json()
    key = created.get_json()["token"]

    _force_activity(user_id, last_seen_web_at=None, last_seen_api_at=None)
    _clear_throttle()

    resp = client.get("/api/auth/me", headers=_bearer(key))
    assert resp.status_code == 200, resp.get_json()
    assert resp.get_json()["id"] == user_id

    web, api = _read_activity(user_id)
    assert api is not None, "une clé testée via /api/auth/me doit être vue comme active"
    assert web is None, "aucune visite web dans cet appel"


# ── 8. /api/admin/users : contrat ADDITIF ─────────────────────────────


LEGACY_USER_KEYS = {
    "id", "username", "display_name", "avatar", "role", "guild_nickname",
    "created_at", "last_login",
}


def test_admin_users_exposes_activity_keys_additively(client):
    admin_id = "activity-admin-user"
    target_id = "activity-target-user"
    _ensure_user(admin_id, role="admin")
    _ensure_user(target_id)
    _force_activity(
        target_id,
        last_seen_web_at="2024-03-04 05:06:07",
        last_seen_api_at="2024-03-05 06:07:08",
    )
    _session_login(client, admin_id)

    resp = client.get("/api/admin/users")
    assert resp.status_code == 200, resp.get_json()
    users = resp.get_json()
    target = next(u for u in users if u["id"] == target_id)

    assert LEGACY_USER_KEYS.issubset(target.keys()), (
        f"contrat additif : clés historiques manquantes {LEGACY_USER_KEYS - set(target)}"
    )
    assert target["last_login"] is not None, "last_login reste exposé et renseigné"
    assert target["last_seen_web_at"] == "2024-03-04 05:06:07"
    assert target["last_seen_api_at"] == "2024-03-05 06:07:08"


# ── 9. Le service public (2ᵉ process) n'écrit rien ────────────────────


def test_public_app_never_touches_activity(tmp_path, monkeypatch):
    """``public_app.py`` n'a AUCUNE identité : il ne doit jamais tracer.

    Double preuve : (a) la source ne référence ni le hook ni les colonnes ;
    (b) une requête réelle sur le client public laisse les sentinelles
    intactes.
    """
    with open(PUBLIC_APP_PATH, encoding="utf-8") as f:
        source = f.read()
    for forbidden in ("_note_user_activity", "_touch_user_activity", "last_seen_"):
        assert forbidden not in source, f"le service public ne doit pas référencer {forbidden}"

    import public_app

    root = tmp_path / "albums"
    root.mkdir()
    monkeypatch.setenv(public_app.ALBUM_WEB_DIR_ENV, str(root))
    public_app.clear_manifest_cache()
    public_app.clear_guard_state()
    try:
        user_id = "activity-public-user"
        _ensure_user(user_id)
        _force_activity(
            user_id,
            last_seen_web_at="2002-02-02 02:02:02",
            last_seen_api_at="2002-02-03 03:03:03",
        )
        public_app.app.config["TESTING"] = True
        pub = public_app.app.test_client()
        assert pub.get("/a/cle-inexistante").status_code == 404
        assert pub.get("/", headers=_bearer("peu-importe")).status_code == 404
        assert _read_activity(user_id) == (
            "2002-02-02 02:02:02",
            "2002-02-03 03:03:03",
        ), "le process public ne doit RIEN écrire dans users"
    finally:
        public_app.clear_manifest_cache()
        public_app.clear_guard_state()
