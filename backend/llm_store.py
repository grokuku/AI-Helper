"""Configuration LLM en DEUX parties : fournisseurs + modèles.

Avant ce split, une seule table (``ai_presets``) portait à la fois les
identifiants d'accès au fournisseur (``base_url``, clé chiffrée, ``engine``) et
le modèle appelé (``model``, ``name``, ``supports_vision``, fenêtre de
contexte). Deux presets partageant la même URL et la même clé dupliquaient donc
la clé deux fois, et changer d'URL obligeait à ré-éditer chaque preset.

Désormais :

  - ``llm_providers`` — QUI on appelle : ``type`` (ex-``engine``),
    ``base_url``, ``api_key_encrypted``, ``is_client_side``, ``is_global``,
    ``user_id``. Dédupliqué par ``dedup_key`` (empreinte déterministe UNIQUE) :
    deux presets de même URL + même clé ⇒ UN seul fournisseur.
  - ``llm_models`` — QUOI on appelle : ``name``, ``model``,
    ``supports_vision``, fenêtre de contexte (``context_length`` /
    ``context_source`` / ``context_checked_at``), ``provider_id``
    (FK ``ON DELETE CASCADE``) et ``legacy_preset_id`` (UNIQUE) qui rattache le
    modèle à son ancienne ligne ``ai_presets`` (idempotence de la migration).

``ai_presets`` n'est plus la source de vérité : les six lecteurs lisent
``llm_models`` JOIN ``llm_providers``. La table est CONSERVÉE (sauvegarde de la
migration, jamais supprimée) et reste alimentée en MIROIR par la façade
``/api/presets`` : c'est ce qui permet aux outils externes (et aux tests) qui
écrivent encore dedans de continuer à fonctionner. Symétriquement, une ligne
``ai_presets`` modifiée hors API est répercutée sur sa projection à la première
lecture (``sync_legacy_presets``).

Aucune clé API en clair n'est jamais retournée : seule une vue masquée
(``api_key_preview`` = ``••••1234``) et un drapeau ``api_key_set`` sortent.
"""

import hashlib
import logging
import re
from urllib.parse import urlparse

from libry_client import is_masked_value, mask_api_key

logger = logging.getLogger('ai_helper')

# Type de fournisseur par défaut (ex-``engine`` d'``ai_presets``, toujours
# 'openai' en pratique) : ``COALESCE(NULLIF(engine,''), 'openai')``.
DEFAULT_PROVIDER_TYPE = 'openai'

_TYPE_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,31}$')

# ── DDL ────────────────────────────────────────────────────────────────

_LLM_PROVIDERS_DDL = """
    CREATE TABLE IF NOT EXISTS llm_providers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'openai',
        base_url TEXT NOT NULL DEFAULT '',
        api_key_encrypted TEXT NOT NULL DEFAULT '',
        is_global INTEGER NOT NULL DEFAULT 0,
        is_client_side INTEGER NOT NULL DEFAULT 0,
        dedup_key TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
"""

# NOTE (pas de FK sur ``user_id``) : la colonne porte la PROPRIÉTÉ, qui est la
# clé de la garde de visibilité. Or un ``INSERT OR REPLACE INTO users`` (très
# courant dans les harnais, et équivalent à un DELETE + INSERT) déclencherait un
# ``ON DELETE SET NULL`` qui effacerait silencieusement le propriétaire — donc
# rendrait le fournisseur et ses modèles invisibles. La seule FK est
# ``provider_id`` (cycle de vie réel : supprimer un fournisseur supprime ses
# modèles).
_LLM_MODELS_DDL = """
    CREATE TABLE IF NOT EXISTS llm_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        provider_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        is_global INTEGER NOT NULL DEFAULT 0,
        supports_vision INTEGER NOT NULL DEFAULT 0,
        context_length INTEGER,
        context_source TEXT,
        context_checked_at TEXT,
        legacy_preset_id INTEGER UNIQUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (provider_id) REFERENCES llm_providers(id) ON DELETE CASCADE
    )
"""

_LLM_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_llm_providers_user ON llm_providers(user_id)",
    "CREATE INDEX IF NOT EXISTS idx_llm_models_provider ON llm_models(provider_id)",
    "CREATE INDEX IF NOT EXISTS idx_llm_models_user ON llm_models(user_id)",
    "CREATE INDEX IF NOT EXISTS idx_llm_models_user_vision ON llm_models(user_id, supports_vision)",
)

# Cache de « schéma déjà vérifié » par fichier de base (jamais pour :memory:,
# où chaque connexion ouvre une base distincte).
_SCHEMA_READY = set()


# ── Utilitaires bas niveau ─────────────────────────────────────────────


def _dicts(cursor):
    """``cursor.fetchall()`` → liste de dicts (compatible Row ET tuples)."""
    cols = [d[0] for d in (cursor.description or [])]
    return [dict(zip(cols, r)) for r in cursor.fetchall()]


def _dict(cursor):
    """``cursor.fetchone()`` → dict ou ``None`` (compatible Row ET tuples)."""
    cols = [d[0] for d in (cursor.description or [])]
    row = cursor.fetchone()
    return dict(zip(cols, row)) if row is not None else None


def _get(obj, key, default=None):
    """Accès tolérant (dict ou sqlite3.Row) — None vaut absent."""
    if obj is None:
        return default
    try:
        val = obj[key]
    except (KeyError, IndexError):
        return default
    return default if val is None else val


def _db_key(conn):
    """Identité du fichier de base (``:memory:`` → jamais mis en cache)."""
    try:
        for row in conn.execute("PRAGMA database_list").fetchall():
            if row[1] == 'main':
                return row[2] or ':memory:'
    except Exception:
        pass
    return ':memory:'


def ensure_llm_schema(conn, force=False):
    """Crée ``llm_providers`` / ``llm_models`` + index (idempotent).

    Le résultat est mémorisé par fichier de base pour ne pas payer un DDL à
    chaque lecture (les chemins de lecture appellent cette fonction).
    """
    key = _db_key(conn)
    if not force and key != ':memory:' and key in _SCHEMA_READY:
        return
    conn.execute(_LLM_PROVIDERS_DDL)
    conn.execute(_LLM_MODELS_DDL)
    for stmt in _LLM_INDEXES:
        conn.execute(stmt)
    if key != ':memory:':
        _SCHEMA_READY.add(key)


def normalize_provider_type(value):
    """Normalise ``type`` de fournisseur → ``(type, err)``.

    Absent / vide → ``'openai'`` (défaut historique). Toute valeur hors du
    vocabulaire ``[a-z0-9_-]{1,32}`` est refusée (400).
    """
    raw = ('' if value is None else str(value)).strip().lower()
    if not raw:
        return DEFAULT_PROVIDER_TYPE, None
    if not _TYPE_RE.match(raw):
        return None, "type doit être une étiquette courte (lettres minuscules, chiffres, - et _)"
    return raw, None


def key_fingerprint(api_key_encrypted):
    """Empreinte STABLE de la clé (indépendante du chiffrement).

    Fernet est NON déterministe : deux chiffrements du même secret donnent deux
    jetons différents. Pour que « même URL + même clé ⇒ un seul fournisseur »
    tienne aussi pour deux créations successives, l'empreinte porte sur la clé
    EN CLAIR (SHA-256) quand elle est déchiffrable, et sur le jeton tel quel
    sinon (clé de chiffrement changée, jeton illisible) — jamais de crash, et le
    secret lui-même n'est jamais stocké.
    """
    enc = api_key_encrypted or ''
    if not enc:
        return ''
    plain = ''
    try:
        from security.crypto import decrypt_api_key
        plain = decrypt_api_key(enc)
    except Exception:
        plain = ''
    material = ('p:' + plain) if plain else ('e:' + enc)
    return hashlib.sha256(material.encode('utf-8')).hexdigest()


def dedup_key(user_id, base_url, api_key_encrypted, ptype, is_global, is_client_side):
    """Empreinte DÉTERMINISTE d'un fournisseur (colonne ``dedup_key`` UNIQUE).

    Champs, dans cet ordre exact : ``user_id`` (vide si global), ``base_url``
    (slash final retiré), ``key_fingerprint(api_key_encrypted)`` (voir
    ci-dessus : clé en clair si déchiffrable, sinon jeton), ``type``,
    ``is_global`` (0/1), ``is_client_side`` (0/1). Le tout haché en SHA-256.
    Deux appels aux mêmes valeurs produisent la même empreinte ⇒ un seul
    fournisseur (déduplication de la migration ET de ``POST``).
    """
    parts = [
        'u=%s' % (user_id or ''),
        'b=%s' % (base_url or '').strip().rstrip('/'),
        'k=%s' % key_fingerprint(api_key_encrypted),
        't=%s' % (ptype or DEFAULT_PROVIDER_TYPE),
        'g=%d' % (1 if is_global else 0),
        'c=%d' % (1 if is_client_side else 0),
    ]
    return hashlib.sha256('\x1f'.join(parts).encode('utf-8')).hexdigest()


def derive_provider_name(conn, base_url):
    """Nom de fournisseur dérivé de l'URL (hôte), suffixé en cas de collision.

    ``https://api.deepseek.com/v1`` → ``api.deepseek.com`` ;
    URL vide → ``Fournisseur`` ; doublon → ``api.deepseek.com (2)``.
    """
    host = ''
    try:
        host = (urlparse((base_url or '').strip()).netloc or '').strip()
    except Exception:
        host = ''
    base = host or (base_url or '').strip() or 'Fournisseur'
    base = base[:80]
    name = base
    n = 2
    while conn.execute("SELECT 1 FROM llm_providers WHERE name = ?", (name,)).fetchone():
        name = '%s (%d)' % (base, n)
        n += 1
        if n > 999:
            break
    return name


def next_shared_id(conn):
    """Prochain id commun à ``ai_presets`` et ``llm_models``.

    Les deux tables partagent le MÊME espace d'identifiants pour qu'une ligne
    ``ai_presets`` (miroir) et son modèle aient toujours le même id : c'est ce
    qui rend ``preset_id`` interchangeable entre l'ancien et le nouveau monde.
    """
    a = conn.execute("SELECT COALESCE(MAX(id), 0) FROM ai_presets").fetchone()[0]
    b = conn.execute("SELECT COALESCE(MAX(id), 0) FROM llm_models").fetchone()[0]
    return int(max(a or 0, b or 0)) + 1


# ── Vues masquées de la clé ────────────────────────────────────────────


def api_key_preview(encrypted):
    """Vue MASQUÉE (``••••1234``) de la clé stockée — jamais la clé."""
    if not encrypted:
        return ''
    try:
        from security.crypto import decrypt_api_key
        return mask_api_key(decrypt_api_key(encrypted))
    except Exception:
        # Jeton illisible (clé de chiffrement changée) : on ne divulgue rien
        # et on ne casse pas la liste pour autant.
        return mask_api_key('x' * 8)


def resolve_api_key_input(data, current_encrypted):
    """Sémantique D2 de ``api_key`` à l'écriture → jeton chiffré à stocker.

    - clé ABSENTE ou ``null``  → clé stockée conservée ;
    - valeur MASQUÉE (``••••1234``) → clé stockée conservée (le front renvoie
      le masque qu'on lui a donné) ;
    - ``api_key_clear: true`` → effacement ;
    - chaîne vide ``""`` → effacement (comportement historique des presets) ;
    - toute autre valeur → nouvelle clé chiffrée.

    Returns:
        str: le jeton à écrire (jamais ``None``).
    """
    if _get(data, 'api_key_clear', False) in (True, 1, '1', 'true', 'True'):
        return ''
    if 'api_key' not in data:
        return current_encrypted or ''
    value = data.get('api_key')
    if value is None:
        return current_encrypted or ''
    if not isinstance(value, str):
        value = str(value)
    if is_masked_value(value):
        return current_encrypted or ''
    value = value.strip()
    if not value:
        return ''
    from security.crypto import encrypt_api_key
    return encrypt_api_key(value)


# ── Fournisseurs ───────────────────────────────────────────────────────


def get_provider_raw(conn, provider_id):
    """Fournisseur par id, SANS filtre de visibilité (dict ou ``None``)."""
    return _dict(conn.execute("SELECT * FROM llm_providers WHERE id = ?", (provider_id,)))


def provider_visible(provider, user_id):
    """Vrai si le fournisseur est global ou appartient à ``user_id``."""
    if not provider:
        return False
    return bool(provider.get('is_global')) or provider.get('user_id') == user_id


def get_provider(conn, provider_id, user_id):
    """Fournisseur VISIBLE par ``user_id`` (sinon ``None`` → 404)."""
    prov = get_provider_raw(conn, provider_id)
    return prov if provider_visible(prov, user_id) else None


def find_provider_by_key(conn, key):
    """Fournisseur déjà porteur de cette empreinte (ou ``None``)."""
    return _dict(conn.execute("SELECT * FROM llm_providers WHERE dedup_key = ?", (key,)))


def find_or_create_provider(conn, user_id, base_url, api_key_encrypted,
                            ptype=DEFAULT_PROVIDER_TYPE, is_global=0,
                            is_client_side=0, name=None):
    """Fournisseur dédupliqué par ``dedup_key`` → ``(provider_dict, created)``.

    Un fournisseur de même empreinte réutilise la ligne existante (aucun
    doublon de clé) ; sinon la ligne est créée avec un nom dérivé de l'URL.
    """
    ptype = ptype or DEFAULT_PROVIDER_TYPE
    key = dedup_key(user_id, base_url, api_key_encrypted, ptype, is_global, is_client_side)
    existing = find_provider_by_key(conn, key)
    if existing:
        return existing, False
    pname = (name or '').strip() or derive_provider_name(conn, base_url)
    cur = conn.execute(
        "INSERT INTO llm_providers (user_id, name, type, base_url, api_key_encrypted, "
        "is_global, is_client_side, dedup_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (user_id, pname, ptype, (base_url or '').strip(), api_key_encrypted or '',
         int(bool(is_global)), int(bool(is_client_side)), key),
    )
    return get_provider_raw(conn, cur.lastrowid), True


def _refresh_provider(conn, provider_id, user_id, base_url, api_key_encrypted,
                      ptype, is_global, is_client_side):
    """Ré-aligne une ligne fournisseur sur les valeurs données.

    L'empreinte ``dedup_key`` étant UNIQUE, une empreinte déjà prise par une
    AUTRE ligne n'est pas réécrite : on renvoie ``False`` pour que l'appelant
    repointe le modèle vers ce fournisseur existant.
    """
    prov = get_provider_raw(conn, provider_id)
    if not prov:
        return False
    target_key = dedup_key(user_id, base_url, api_key_encrypted, ptype, is_global, is_client_side)
    if prov.get('dedup_key') != target_key:
        other = find_provider_by_key(conn, target_key)
        if other and other['id'] != provider_id:
            return False
    conn.execute(
        "UPDATE llm_providers SET user_id = ?, type = ?, base_url = ?, api_key_encrypted = ?, "
        "is_global = ?, is_client_side = ?, dedup_key = ?, updated_at = CURRENT_TIMESTAMP "
        "WHERE id = ?",
        (user_id, ptype, (base_url or '').strip(), api_key_encrypted or '',
         int(bool(is_global)), int(bool(is_client_side)), target_key, provider_id),
    )
    return True


# ── Modèles (lecture) ──────────────────────────────────────────────────

_MODEL_SELECT = """
    SELECT m.*,
           p.name AS provider_name,
           p.type AS provider_type,
           p.base_url AS base_url,
           p.api_key_encrypted AS api_key_encrypted,
           p.is_client_side AS is_client_side,
           p.is_global AS provider_is_global,
           p.user_id AS provider_user_id,
           u.username AS username,
           u.display_name AS display_name
    FROM llm_models m
    JOIN llm_providers p ON p.id = m.provider_id
    LEFT JOIN users u ON u.id = m.user_id
"""

# Double garde : un modèle n'est visible que si le MODÈLE ET son FOURNISSEUR le
# sont. Un modèle personnel rattaché au fournisseur d'autrui est donc
# introuvable (404 anti-énumération) même s'il porte le bon user_id.
_VISIBLE_WHERE = "(m.is_global = 1 OR m.user_id = ?) AND (p.is_global = 1 OR p.user_id = ?)"


def get_model(conn, model_id, user_id):
    """Modèle VISIBLE par ``user_id`` (double garde), sinon ``None``.

    L'identifiant accepté est l'id du modèle OU son ``legacy_preset_id``
    (D1 : ``preset_id`` reste valable partout).
    """
    return _dict(conn.execute(
        _MODEL_SELECT + " WHERE (m.id = ? OR m.legacy_preset_id = ?) AND " + _VISIBLE_WHERE +
        " LIMIT 1",
        (model_id, model_id, user_id, user_id),
    ))


def get_model_raw(conn, model_id):
    """Modèle par id/legacy id SANS filtre de visibilité (dict ou ``None``)."""
    return _dict(conn.execute(
        _MODEL_SELECT + " WHERE m.id = ? OR m.legacy_preset_id = ? LIMIT 1",
        (model_id, model_id),
    ))


def list_visible_models(conn, user_id, vision_only=False, select_vision=False):
    """Modèles visibles (double garde), globaux d'abord puis par nom.

    Args:
        vision_only: ne garder que ``supports_vision = 1`` (auto-tagging).
        select_vision: ``None`` = pas de filtre (alias historique de
            ``vision_only=False``).
    """
    sql = _MODEL_SELECT + " WHERE " + _VISIBLE_WHERE
    params = [user_id, user_id]
    if vision_only:
        sql += " AND m.supports_vision = 1"
    sql += " ORDER BY m.is_global DESC, m.name COLLATE NOCASE ASC"
    return _dicts(conn.execute(sql, tuple(params)))


def resolve_default_model(conn, user_id, vision_only=False):
    """Premier modèle visible (repli quand aucun ``preset_id`` n'est fourni)."""
    models = list_visible_models(conn, user_id, vision_only=vision_only)
    return models[0] if models else None


def api_key_for_model(conn, model_id):
    """Clé API DÉCHIFFRÉE du fournisseur d'un modèle (``''`` si absente)."""
    from security.crypto import decrypt_api_key
    row = conn.execute(
        "SELECT p.api_key_encrypted AS enc FROM llm_models m "
        "JOIN llm_providers p ON p.id = m.provider_id "
        "WHERE m.id = ? OR m.legacy_preset_id = ? LIMIT 1",
        (model_id, model_id),
    ).fetchone()
    if not row:
        return ''
    return decrypt_api_key(row[0])


# ── Modèles (écriture) ─────────────────────────────────────────────────


def insert_model(conn, user_id, provider_id, name, model, is_global=0,
                 supports_vision=0, context_length=None, context_source=None,
                 context_checked_at=None, legacy_preset_id=None, model_id=None):
    """Insère un modèle → id créé.

    ``model_id`` / ``legacy_preset_id`` servent à la projection des presets
    historiques (id partagé avec ``ai_presets``) ; un id déjà pris n'est jamais
    réutilisé (repli sur l'auto-incrément).
    """
    mid = model_id
    if mid is not None and conn.execute(
        "SELECT 1 FROM llm_models WHERE id = ?", (mid,)
    ).fetchone():
        mid = None
    if mid is None:
        mid = next_shared_id(conn)
    conn.execute(
        "INSERT INTO llm_models (id, user_id, provider_id, name, model, is_global, "
        "supports_vision, context_length, context_source, context_checked_at, "
        "legacy_preset_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (mid, user_id, provider_id, name, model or '', int(bool(is_global)),
         int(bool(supports_vision)), context_length, context_source,
         context_checked_at, legacy_preset_id),
    )
    return mid


def delete_model(conn, model_id):
    """Supprime un modèle (+ le miroir ``ai_presets`` et le fournisseur orphelin)."""
    row = get_model_raw(conn, model_id)
    if not row:
        return False
    legacy_id = row.get('legacy_preset_id')
    provider_id = row.get('provider_id')
    # ``generated_prompts.preset_id`` référence ai_presets : on détache AVANT
    # toute suppression (même règle que la façade historique).
    for pid in (row['id'], legacy_id):
        if pid is not None:
            conn.execute("UPDATE generated_prompts SET preset_id = NULL WHERE preset_id = ?", (pid,))
    conn.execute("DELETE FROM llm_models WHERE id = ?", (row['id'],))
    if legacy_id is not None:
        conn.execute("DELETE FROM ai_presets WHERE id = ?", (legacy_id,))
    drop_provider_if_orphan(conn, provider_id)
    return True


def drop_provider_if_orphan(conn, provider_id):
    """Supprime un fournisseur qui n'a plus aucun modèle (jamais un partagé)."""
    if provider_id is None:
        return False
    left = conn.execute(
        "SELECT 1 FROM llm_models WHERE provider_id = ? LIMIT 1", (provider_id,)
    ).fetchone()
    if left:
        return False
    conn.execute("DELETE FROM llm_providers WHERE id = ?", (provider_id,))
    return True


def repoint_model_provider(conn, model_id, user_id, base_url, api_key_encrypted,
                           ptype, is_global, is_client_side):
    """Rattache un modèle au fournisseur correspondant à ces valeurs.

    Le fournisseur cible est DÉDUPLIQUÉ (créé s'il n'existe pas). L'ancien
    fournisseur est supprimé s'il devient orphelin. Retourne l'id du
    fournisseur retenu.
    """
    row = get_model_raw(conn, model_id)
    if not row:
        return None
    old_provider = row.get('provider_id')
    prov, _created = find_or_create_provider(
        conn, user_id, base_url, api_key_encrypted, ptype, is_global, is_client_side)
    if prov['id'] != old_provider:
        conn.execute(
            "UPDATE llm_models SET provider_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (prov['id'], row['id']),
        )
        drop_provider_if_orphan(conn, old_provider)
    return prov['id']


# ── Migration / projection des presets historiques ─────────────────────


def _legacy_provider_fields(row):
    """Champs FOURNISSEUR attendus pour une ligne ``ai_presets``."""
    raw_type = (row.get('engine') or '').strip().lower()
    return {
        'user_id': row.get('user_id') or None,
        'type': raw_type or DEFAULT_PROVIDER_TYPE,
        'base_url': (row.get('base_url') or '').strip(),
        'api_key_encrypted': row.get('api_key_encrypted') or '',
        'is_global': int(bool(row.get('is_global'))),
        'is_client_side': int(bool(_get(row, 'is_client_side', 0))),
    }


def _legacy_model_fields(row):
    """Champs MODÈLE attendus pour une ligne ``ai_presets``."""
    return {
        'user_id': row.get('user_id') or None,
        'name': row.get('name') or '',
        'model': row.get('model') or '',
        'is_global': int(bool(row.get('is_global'))),
        'supports_vision': int(bool(_get(row, 'supports_vision', 0))),
        'context_length': _get(row, 'context_length', None),
        'context_source': _get(row, 'context_source', None),
        'context_checked_at': _get(row, 'context_checked_at', None),
    }


def _needs_sync(legacy, model_row, provider_row):
    """Vrai si la projection diverge de la ligne ``ai_presets``."""
    if model_row is None or provider_row is None:
        return True
    want_m = _legacy_model_fields(legacy)
    for key, value in want_m.items():
        if model_row.get(key) != value:
            return True
    want_p = _legacy_provider_fields(legacy)
    for key, value in want_p.items():
        if provider_row.get(key) != value:
            return True
    return False


def sync_legacy_presets(conn, commit=True):
    """Projette les lignes ``ai_presets`` (legacy) vers fournisseurs + modèles.

    IDEMPOTENT : la projection d'une ligne est retrouvée par son
    ``legacy_preset_id`` (UNIQUE) — jamais dupliquée au 2ᵉ passage. Utilisée à
    trois endroits : migration de démarrage (``db/init.py``), façade
    ``/api/presets``, et résolution des lecteurs (une ligne insérée directement
    dans ``ai_presets`` par un outil externe ou une version antérieure est
    promue à la première lecture).

    Le jeton Fernet est recopié TEL QUEL (aucun ré-encodage) : la clé maîtresse
    ne change pas, et une clé vide reste vide.

    Returns:
        dict: ``{'providers_created', 'models_created', 'models_updated'}``.
    """
    ensure_llm_schema(conn)
    stats = {'providers_created': 0, 'models_created': 0, 'models_updated': 0}
    legacy_rows = _dicts(conn.execute("SELECT * FROM ai_presets ORDER BY id"))
    if not legacy_rows:
        return stats

    for row in legacy_rows:
        legacy_id = row['id']
        model_row = _dict(conn.execute(
            _MODEL_SELECT + " WHERE m.legacy_preset_id = ? LIMIT 1", (legacy_id,)))
        provider_row = None
        if model_row is not None:
            provider_row = get_provider_raw(conn, model_row['provider_id'])
        if not _needs_sync(row, model_row, provider_row):
            continue

        want_p = _legacy_provider_fields(row)
        prov, created = find_or_create_provider(
            conn, want_p['user_id'], want_p['base_url'], want_p['api_key_encrypted'],
            want_p['type'], want_p['is_global'], want_p['is_client_side'])
        if created:
            stats['providers_created'] += 1

        want_m = _legacy_model_fields(row)
        if model_row is None:
            insert_model(conn, want_m['user_id'], prov['id'], want_m['name'], want_m['model'],
                         want_m['is_global'], want_m['supports_vision'],
                         want_m['context_length'], want_m['context_source'],
                         want_m['context_checked_at'], legacy_preset_id=legacy_id,
                         model_id=legacy_id)
            stats['models_created'] += 1
        else:
            conn.execute(
                "UPDATE llm_models SET user_id = ?, provider_id = ?, name = ?, model = ?, "
                "is_global = ?, supports_vision = ?, context_length = ?, context_source = ?, "
                "context_checked_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (want_m['user_id'], prov['id'], want_m['name'], want_m['model'],
                 want_m['is_global'], want_m['supports_vision'], want_m['context_length'],
                 want_m['context_source'], want_m['context_checked_at'], model_row['id']),
            )
            drop_provider_if_orphan(conn, model_row['provider_id'])
            stats['models_updated'] += 1

    if commit and (stats['providers_created'] or stats['models_created'] or stats['models_updated']):
        conn.commit()
    return stats


def mirror_model_to_legacy(conn, model_id):
    """Ré-alimente la ligne ``ai_presets`` (miroir) d'un modèle historique.

    ``ai_presets`` est conservée comme sauvegarde : la façade et le CRUD
    continuent d'y refléter l'état du modèle, ce qui garde les outils externes
    (et les harnais de test) capables de lire/écrire la table. Aucun effet pour
    un modèle créé par la nouvelle API (pas de ``legacy_preset_id``).
    """
    row = get_model_raw(conn, model_id)
    if not row or row.get('legacy_preset_id') is None:
        return False
    conn.execute(
        "UPDATE ai_presets SET name = ?, engine = ?, base_url = ?, api_key_encrypted = ?, "
        "model = ?, is_global = ?, is_client_side = ?, supports_vision = ?, "
        "context_length = ?, context_source = ?, context_checked_at = ?, "
        "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (row['name'], row['provider_type'], row['base_url'], row['api_key_encrypted'] or '',
         row['model'], int(bool(row['is_global'])), int(bool(row['is_client_side'])),
         int(bool(row['supports_vision'])), row['context_length'], row['context_source'],
         row['context_checked_at'], row['legacy_preset_id']),
    )
    return True


def insert_legacy_mirror(conn, model_id, user_id, name, provider_type, base_url,
                         api_key_encrypted, model, is_global, is_client_side,
                         supports_vision, context_length, context_source,
                         context_checked_at):
    """Crée la ligne miroir ``ai_presets`` avec l'id PARTAGÉ du modèle."""
    conn.execute(
        "INSERT INTO ai_presets (id, user_id, name, engine, base_url, api_key_encrypted, "
        "model, is_global, is_client_side, supports_vision, context_length, "
        "context_source, context_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (model_id, user_id, name, provider_type, base_url, api_key_encrypted or '', model or '',
         int(bool(is_global)), int(bool(is_client_side)), int(bool(supports_vision)),
         context_length, context_source, context_checked_at),
    )
    return model_id


def set_model_context(conn, model_id, context_length, context_source, context_checked_at):
    """Persiste la fenêtre de contexte d'un modèle (+ miroir ``ai_presets``)."""
    conn.execute(
        "UPDATE llm_models SET context_length = ?, context_source = ?, context_checked_at = ?, "
        "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (context_length, context_source, context_checked_at, model_id),
    )
    mirror_model_to_legacy(conn, model_id)
