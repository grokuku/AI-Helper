"""Configuration LLM : fournisseurs (/api/llm-providers) et modèles (/api/llm-models).

Le stockage est décrit dans ``llm_store`` : un FOURNISSEUR porte l'accès
(``type``, ``base_url``, clé chiffrée, client-side, global) et un MODÈLE porte
le modèle appelé (``name``, ``model``, vision, fenêtre de contexte).

Ce module contient aussi le CŒUR partagé avec la façade ``/api/presets`` :

  - parsing/validation des champs (``context_length``, ``supports_vision``,
    ``type``) ;
  - sondes réseau (liste des modèles d'un fournisseur, détection de la fenêtre
    de contexte) — TOUTES derrière la garde anti-SSRF ``_validate_llm_base_url``.

Sécurité :
  - la clé API ne sort JAMAIS : seule la vue ``api_key_preview`` (``••••1234``)
    et le drapeau ``api_key_set`` sont exposés ;
  - la liste des modèles n'expose AUCUN champ de clé (même masqué) ;
  - double garde de propriété : un modèle n'est résolu que si le modèle ET son
    fournisseur sont visibles, sinon 404 anti-énumération ;
  - écrire un modèle sur le fournisseur d'autrui est refusé (404) ;
  - SSRF validée à l'ÉCRITURE du fournisseur (comme avant pour ``base_url``) et
    à chaque sonde — jamais à l'appel LLM (lot séparé).
"""

from context import *

import logging
from datetime import datetime, timezone

import llm_store
from security.llm_url import (
    LLM_URL_OPTIN_HINT,
    _safe_llm_get,
    _safe_llm_post,
    _validate_llm_base_url,
)

logger = logging.getLogger('ai_helper')


# Champs de fenêtre de contexte exposés par les fournisseurs OpenAI-compat.
#   context_length       : OpenRouter, Together, …
#   max_model_len        : vLLM
#   context_window       : LiteLLM, certains proxies
#   max_context_length   : ancien format (vLLM obsolète, …)
_CONTEXT_FIELDS = ('context_length', 'max_model_len', 'context_window', 'max_context_length')


# Borne haute raisonnable d'un réglage manuel de fenêtre de contexte.
_CONTEXT_LENGTH_MAX = 10_000_000


# ── Parsing / validation (partagé avec la façade /api/presets) ─────────


def _context_from_entry(m):
    """Extrait la fenêtre de contexte d'une entrée /models (4 champs connus).

    Returns:
        int|None: la fenêtre (> 0) ou None si absente/invalide.
    """
    for field in _CONTEXT_FIELDS:
        value = m.get(field)
        if value is None:
            continue
        try:
            ctx = int(value)
        except (TypeError, ValueError):
            continue
        if ctx > 0:
            return ctx
    return None


def _context_from_model_entry(models, model):
    """Extrait la fenêtre de contexte d'une liste de modèles (/models).

    Args:
        models: liste brute renvoyée par le fournisseur.
        model: nom du modèle ciblé (correspondance exacte puis sous-chaîne).

    Returns:
        int|None: la fenêtre (> 0) ou None si absente/invalide.
    """
    target = (model or '').strip().lower()
    if not target:
        return None
    chosen = None
    for m in models:
        if not isinstance(m, dict):
            continue
        mid = (m.get('id') or m.get('name') or '').strip().lower()
        if mid == target:
            chosen = m
            break
        if chosen is None and target in mid:
            chosen = m
    if not isinstance(chosen, dict):
        return None
    return _context_from_entry(chosen)


def _parse_models(data):
    """Normalise la réponse /models d'un fournisseur OpenAI-compatible.

    Le contrat ``{id, name, owned_by}`` est conservé ; si le fournisseur
    expose la fenêtre de contexte du modèle (OpenRouter ``context_length``,
    vLLM ``max_model_len``, ``context_window`` ou ``max_context_length``),
    elle est ajoutée sous la clé ``context_length`` (champ optionnel : rien
    n'est remplacé, les consommateurs existants ne sont pas cassés).
    """
    models = []
    raw = data.get('data', data.get('models', []))
    for m in raw:
        if isinstance(m, dict):
            entry = {'id': m.get('id', ''), 'name': m.get('name', m.get('id', '')), 'owned_by': m.get('owned_by', '')}
            ctx = _context_from_entry(m)
            if ctx is not None:
                entry['context_length'] = ctx
            models.append(entry)
        elif isinstance(m, str):
            models.append({'id': m, 'name': m, 'owned_by': ''})
    return models


def _parse_context_length_input(value):
    """Valide le champ ``context_length`` fourni par un client (POST/PUT).

    Args:
        value: valeur JSON brute du champ (int, str, None, bool, …).

    Returns:
        tuple: ``(context_length, source, checked_at, error)`` :
        - ``(None, None, None, None)``        → remise en auto (null / '' / absent) ;
        - ``(N, 'manual', iso_utc, None)``    → réglage manuel valide ;
        - ``(None, None, None, message)``     → valeur invalide (→ 400).
    """
    if value is None:
        return None, None, None, None
    if isinstance(value, bool):
        return None, None, None, "context_length doit être un entier strictement positif (ex. 8192)"
    if isinstance(value, str):
        stripped = value.strip()
        if stripped == '':
            return None, None, None, None
        try:
            value = int(stripped)
        except ValueError:
            return None, None, None, "context_length doit être un entier strictement positif (ex. 8192)"
    if isinstance(value, float):
        if not value.is_integer():
            return None, None, None, "context_length doit être un entier strictement positif (ex. 8192)"
        value = int(value)
    if not isinstance(value, int):
        return None, None, None, "context_length doit être un entier strictement positif (ex. 8192)"
    if value <= 0 or value > _CONTEXT_LENGTH_MAX:
        return None, None, None, f"context_length doit être un entier entre 1 et {_CONTEXT_LENGTH_MAX}"
    return value, 'manual', datetime.now(timezone.utc).isoformat(), None


def _parse_supports_vision(value):
    """Valide le flag ``supports_vision`` fourni par un client (POST/PUT).

    Args:
        value: valeur JSON brute (bool, int 0/1, str, None, …).

    Returns:
        tuple: ``(flag, error)`` où ``flag`` ∈ {0, 1} et ``error`` un message
        (str) ou ``None``. Absent/``null`` = 0 (non-vision) ; un booléen JSON
        ou les entiers 0/1 par tolérance API ; toute autre valeur est refusée.
    """
    if value is None:
        return 0, None
    if isinstance(value, bool):
        return int(value), None
    if isinstance(value, int) and value in (0, 1):
        return value, None
    return None, "supports_vision doit être un booléen (true/false) ou 0/1"


def _parse_int_flag(value, default=0):
    """``is_global`` / ``is_client_side`` : entier 0/1 tolérant."""
    if value is None:
        return default
    try:
        return 1 if int(value) else 0
    except (TypeError, ValueError):
        return default


# ── Sondes réseau (anti-SSRF) ──────────────────────────────────────────


def list_provider_models(base_url, api_key):
    """``GET {base_url}/models`` → ``(models, None)`` ou ``(None, (response, status))``.

    La garde anti-SSRF est appliquée AVANT tout appel réseau ; le message
    retourné ne reflète jamais l'URL ni le détail réseau.
    """
    base = (base_url or '').rstrip('/')
    err = _validate_llm_base_url(base)
    if err:
        logger.warning("[llm] Appel LLM refusé (list-models) : %s", err)
        return None, (jsonify({'error': 'Impossible de lister les modeles : fournisseur inaccessible'}), 502)
    try:
        headers = {'Authorization': f'Bearer {api_key}'} if api_key else {}
        r = _safe_llm_get(f'{base}/models', headers=headers)
        r.raise_for_status()
        return _parse_models(r.json()), None
    except Exception as e:
        logger.warning("[llm] Erreur liste modèles : %s", e)
        return None, (jsonify({'error': 'Impossible de lister les modeles : fournisseur inaccessible'}), 502)


def detect_context(base_url, api_key, model):
    """Sonde la fenêtre de contexte d'un modèle → ``(result, persist)``.

    Enchaîne, dans l'ordre :
      (a) API OpenAI-compat : GET {base_url}/models ;
      (b) Ollama : POST {base_url}/api/show ;
      (c) llama.cpp : GET {base_url}/props ;
      (d) table de familles (minimum conservateur documenté).

    ``persist`` vaut ``False`` quand rien ne doit être écrit (valeur manuelle
    existante, sonde bloquée par la garde anti-SSRF, redirection refusée).
    """
    base = (base_url or '').rstrip('/')

    err = _validate_llm_base_url(base)
    if err:
        logger.warning("[llm] Détection contexte refusée : %s", err)
        return {'detected_length': None, 'source': 'unknown', 'probe': 'none',
                'status': 'blocked', 'detail': 'Fournisseur refusé (protection SSRF).'}, False

    headers = {'Authorization': f'Bearer {api_key}'} if api_key else {}

    # Meilleur statut d'échec rencontré (le plus actionnable gagne).
    best = {'status': 'unreachable', 'detail': 'Fournisseur inaccessible.'}
    priority = {'unauthorized': 3, 'not_found': 2, 'unreachable': 1}

    def _note(status, detail):
        if priority.get(status, 0) > priority.get(best['status'], 0):
            best['status'], best['detail'] = status, detail

    def _http_note(resp, what):
        if resp.status_code in (401, 403):
            _note('unauthorized', f"{what} : authentification refusée (HTTP {resp.status_code}).")
        elif resp.status_code == 404:
            _note('not_found', f"{what} : introuvable (HTTP 404).")
        else:
            _note('unreachable', f"{what} : HTTP {resp.status_code}.")

    # (a) API OpenAI-compat : GET {base}/models
    try:
        r = _safe_llm_get(f'{base}/models', headers=headers)
        if not r.ok:
            _http_note(r, f"{base}/models")
        else:
            data = r.json()
            models = data.get('data', data.get('models', [])) if isinstance(data, dict) else []
            ctx = _context_from_model_entry(models, model)
            if ctx:
                return {'detected_length': ctx, 'source': 'auto', 'probe': 'api',
                        'status': 'ok', 'detail': 'Détecté via /models.'}, True
            _note('not_found', 'Modèle absent de la réponse /models.')
    except ValueError:
        # Refus anti-SSRF en cours de sonde : on arrête tout (conservateur).
        return {'detected_length': None, 'source': 'unknown', 'probe': 'none',
                'status': 'blocked', 'detail': 'Fournisseur refusé (protection SSRF).'}, False
    except Exception:
        _note('unreachable', 'Fournisseur inaccessible.')

    # (b) Ollama : POST {base}/api/show — même logique de parsing que
    # _get_model_context (routes/enhance.py) mais avec granularité de statut.
    try:
        native_base = base[:-3] if base.endswith('/v1') else base
        r = _safe_llm_post(f'{native_base}/api/show', {'model': model}, headers=headers)
        if not r.ok:
            _http_note(r, f"{native_base}/api/show")
        else:
            info = r.json().get('model_info', {})
            ctx = None
            for k, v in info.items():
                if 'context_length' in k:
                    try:
                        vi = int(v)
                    except (TypeError, ValueError):
                        continue
                    if vi > 0:
                        ctx = vi
                        break
            if ctx:
                return {'detected_length': ctx, 'source': 'auto', 'probe': 'ollama',
                        'status': 'ok', 'detail': 'Détecté via /api/show (Ollama).'}, True
    except ValueError:
        return {'detected_length': None, 'source': 'unknown', 'probe': 'none',
                'status': 'blocked', 'detail': 'Fournisseur refusé (protection SSRF).'}, False
    except Exception:
        _note('unreachable', 'Fournisseur inaccessible.')

    # (c) llama.cpp : GET {base}/props → n_ctx
    try:
        r = _safe_llm_get(f'{base}/props', headers=headers)
        if not r.ok:
            _http_note(r, f"{base}/props")
        else:
            props = r.json()
            n_ctx = None
            if isinstance(props, dict):
                n_ctx = props.get('n_ctx')
                if n_ctx is None and isinstance(props.get('default_generation_settings'), dict):
                    n_ctx = props['default_generation_settings'].get('n_ctx')
            try:
                n_ctx = int(n_ctx) if n_ctx is not None else None
            except (TypeError, ValueError):
                n_ctx = None
            if n_ctx and n_ctx > 0:
                return {'detected_length': n_ctx, 'source': 'auto', 'probe': 'llama',
                        'status': 'ok', 'detail': 'Détecté via /props (llama.cpp).'}, True
            _note('not_found', 'n_ctx absent de /props.')
    except ValueError:
        return {'detected_length': None, 'source': 'unknown', 'probe': 'none',
                'status': 'blocked', 'detail': 'Fournisseur refusé (protection SSRF).'}, False
    except Exception:
        _note('unreachable', 'Fournisseur inaccessible.')

    # (d) Table de familles (minimum conservateur documenté).
    from routes.enhance import guess_family_context
    family_value, family_key = guess_family_context(model)
    if family_value:
        return {'detected_length': int(family_value), 'source': 'family', 'probe': 'family',
                'status': 'ok',
                'detail': f"Famille '{family_key}' : minimum conservateur documenté."}, True

    # Inconnu explicite : jamais de valeur inventée.
    return {'detected_length': None, 'source': 'unknown', 'probe': 'none',
            'status': best['status'], 'detail': best['detail']}, True


# ── Vues publiques (jamais de clé en clair) ────────────────────────────


def public_provider(row, models_count=None):
    """Vue publique d'un fournisseur — clé MASQUÉE uniquement."""
    out = {
        'id': row['id'],
        'user_id': row['user_id'],
        'name': row['name'],
        'type': row['type'],
        'base_url': row['base_url'],
        'is_global': bool(row['is_global']),
        'is_client_side': bool(row['is_client_side']),
        'api_key_set': bool(row['api_key_encrypted']),
        'api_key_preview': llm_store.api_key_preview(row['api_key_encrypted']),
        'created_at': row['created_at'],
        'updated_at': row['updated_at'],
    }
    if models_count is not None:
        out['models_count'] = models_count
    return out


def public_model(row):
    """Vue publique d'un modèle — AUCUN champ de clé (même masqué)."""
    return {
        'id': row['id'],
        'user_id': row['user_id'],
        'name': row['name'],
        'provider_id': row['provider_id'],
        'provider_name': _row_get(row, 'provider_name', ''),
        'provider_base_url': _row_get(row, 'base_url', ''),
        'model': row['model'],
        'is_global': bool(row['is_global']),
        'supports_vision': bool(row['supports_vision']),
        'owner_name': _row_get(row, 'display_name', None) or _row_get(row, 'username', '') or '',
        'created_at': row['created_at'],
        'updated_at': row['updated_at'],
        'context_length': row['context_length'],
        'context_source': row['context_source'],
        'context_checked_at': row['context_checked_at'],
    }


# ── Routes : fournisseurs ──────────────────────────────────────────────


@app.route('/api/llm-providers', methods=['GET', 'POST'])
def llm_providers():
    """Liste les fournisseurs visibles (GET) ou en crée un (POST)."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        if request.method == 'GET':
            rows = llm_store._dicts(conn.execute(
                "SELECT * FROM llm_providers WHERE is_global = 1 OR user_id = ? "
                "ORDER BY is_global DESC, name COLLATE NOCASE ASC", (user_id,)))
            counts = {}
            for r in conn.execute(
                "SELECT provider_id, COUNT(*) AS n FROM llm_models GROUP BY provider_id"
            ).fetchall():
                counts[r[0]] = r[1]
            return jsonify([public_provider(r, counts.get(r['id'], 0)) for r in rows])

        data = request.get_json() or {}
        name = (data.get('name') or '').strip()
        base_url = (data.get('base_url') or '').strip()
        if not name or not base_url:
            return jsonify({'error': 'Nom et URL requis'}), 400
        ptype, type_err = llm_store.normalize_provider_type(data.get('type'))
        if type_err:
            return jsonify({'error': type_err}), 400
        is_global = _parse_int_flag(data.get('is_global'), 0)
        is_client_side = _parse_int_flag(data.get('is_client_side'), 0)
        if is_global:
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard

        # Validation anti-SSRF de l'URL à l'écriture.
        url_err = _validate_llm_base_url(base_url)
        if url_err:
            logger.warning("[llm-providers] Création refusée (base_url) : %s", url_err)
            return jsonify({'error': f"URL de fournisseur refusée : {url_err}. {LLM_URL_OPTIN_HINT}"}), 400

        api_key = data.get('api_key')
        api_key = '' if api_key is None else str(api_key).strip()
        enc = encrypt_api_key(api_key) if api_key else ''

        owner = user_id if not is_global else None
        prov, created = llm_store.find_or_create_provider(
            conn, owner, base_url, enc, ptype, is_global, is_client_side, name=name)
        if not created:
            # Déduplication : même URL + même clé ⇒ le fournisseur existant est
            # renvoyé tel quel (jamais une deuxième copie de la clé).
            conn.commit()
            out = public_provider(prov)
            out['deduplicated'] = True
            return jsonify(out), 200
        conn.commit()
        return jsonify(public_provider(prov)), 201
    finally:
        conn.close()


@app.route('/api/llm-providers/<int:provider_id>', methods=['GET', 'PUT', 'DELETE'])
def single_llm_provider(provider_id):
    """Lit, met à jour (partiel) ou supprime un fournisseur."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        row = llm_store.get_provider_raw(conn, provider_id)
        if not row:
            return jsonify({'error': 'Not found'}), 404

        if request.method == 'GET':
            if not llm_store.provider_visible(row, user_id):
                return jsonify({'error': 'Not found'}), 404
            n = conn.execute(
                "SELECT COUNT(*) FROM llm_models WHERE provider_id = ?", (provider_id,)
            ).fetchone()[0]
            return jsonify(public_provider(row, n))

        # Écriture : global → admin ; perso d'autrui → 404 anti-énumération.
        if row['is_global']:
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard
        elif row['user_id'] != user_id:
            return jsonify({'error': 'Not found'}), 404

        if request.method == 'DELETE':
            for m in llm_store._dicts(conn.execute(
                    "SELECT id FROM llm_models WHERE provider_id = ?", (provider_id,))):
                llm_store.delete_model(conn, m['id'])
            llm_store.drop_provider_if_orphan(conn, provider_id)
            conn.commit()
            return jsonify({'status': 'ok'})

        data = request.get_json() or {}
        new_name = (data.get('name', row['name']) or '').strip() or row['name']
        new_base_url = (data.get('base_url', row['base_url']) or '').strip()

        # SSRF : uniquement si l'URL change (un fournisseur interne déjà
        # enregistré reste éditable — pas d'invalidation rétroactive).
        if new_base_url != row['base_url']:
            url_err = _validate_llm_base_url(new_base_url)
            if url_err:
                logger.warning("[llm-providers] Mise à jour %s refusée (base_url) : %s",
                               provider_id, url_err)
                return jsonify({'error': f"URL de fournisseur refusée : {url_err}. {LLM_URL_OPTIN_HINT}"}), 400

        ptype, type_err = llm_store.normalize_provider_type(data.get('type', row['type']))
        if type_err:
            return jsonify({'error': type_err}), 400

        new_is_global = _parse_int_flag(data.get('is_global', row['is_global']), int(row['is_global']))
        if new_is_global != int(row['is_global']):
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard
        new_client = _parse_int_flag(data.get('is_client_side', row['is_client_side']),
                                     int(row['is_client_side']))

        enc = llm_store.resolve_api_key_input(data, row['api_key_encrypted'])
        owner = row['user_id'] if not new_is_global else None
        key = llm_store.dedup_key(owner, new_base_url, enc, ptype, new_is_global, new_client)
        other = llm_store.find_provider_by_key(conn, key)
        if other and other['id'] != provider_id:
            return jsonify({'error': 'Un fournisseur identique existe déjà (même URL et même clé).',
                            'existing_id': other['id']}), 409
        conn.execute(
            "UPDATE llm_providers SET user_id = ?, name = ?, type = ?, base_url = ?, "
            "api_key_encrypted = ?, is_global = ?, is_client_side = ?, dedup_key = ?, "
            "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (owner, new_name, ptype, new_base_url, enc, new_is_global, new_client, key, provider_id),
        )
        # Les modèles rattachés reflètent le fournisseur dans le miroir legacy.
        for m in llm_store._dicts(conn.execute(
                "SELECT id FROM llm_models WHERE provider_id = ?", (provider_id,))):
            llm_store.mirror_model_to_legacy(conn, m['id'])
        conn.commit()
        return jsonify({'status': 'ok'})
    finally:
        conn.close()


@app.route('/api/llm-providers/<int:provider_id>/models', methods=['GET'])
def llm_provider_models(provider_id):
    """Liste les modèles proposés par un fournisseur enregistré (sonde)."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        prov = llm_store.get_provider(conn, provider_id, user_id)
        if not prov:
            return jsonify({'error': 'Not found'}), 404
        base_url = prov['base_url'].rstrip('/')
        api_key = decrypt_api_key(prov['api_key_encrypted'])
    finally:
        conn.close()
    models, err = list_provider_models(base_url, api_key)
    if err:
        return err
    return jsonify(models)


# ── Routes : modèles ───────────────────────────────────────────────────


@app.route('/api/llm-models', methods=['GET', 'POST'])
def llm_models():
    """Liste les modèles visibles (GET) ou en crée un (POST)."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        llm_store.sync_legacy_presets(conn)
        if request.method == 'GET':
            provider_id = request.args.get('provider_id', type=int)
            rows = llm_store.list_visible_models(conn, user_id)
            if provider_id is not None:
                rows = [r for r in rows if r['provider_id'] == provider_id]
            return jsonify([public_model(r) for r in rows])

        data = request.get_json() or {}
        name = (data.get('name') or '').strip()
        model = (data.get('model') or '').strip()
        provider_id = data.get('provider_id')
        if not name:
            return jsonify({'error': 'Nom requis'}), 400
        if provider_id is None or isinstance(provider_id, bool) or not isinstance(provider_id, int):
            return jsonify({'error': 'provider_id requis (entier)'}), 400

        # Garde de propriété : le fournisseur doit être VISIBLE (global ou à
        # moi). Celui d'un autre utilisateur est introuvable (404).
        prov = llm_store.get_provider(conn, provider_id, user_id)
        if not prov:
            return jsonify({'error': 'Fournisseur introuvable'}), 404

        supports_vision, vision_err = _parse_supports_vision(data.get('supports_vision'))
        if vision_err:
            return jsonify({'error': vision_err}), 400
        ctx_len, ctx_src, ctx_at, ctx_err = _parse_context_length_input(data.get('context_length'))
        if ctx_err:
            return jsonify({'error': ctx_err}), 400
        is_global = _parse_int_flag(data.get('is_global'), 0)
        if is_global:
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard

        mid = llm_store.insert_model(
            conn, None if is_global else user_id, provider_id, name, model,
            is_global, supports_vision, ctx_len, ctx_src, ctx_at)
        conn.commit()
        return jsonify({'id': mid, 'name': name}), 201
    finally:
        conn.close()


@app.route('/api/llm-models/<int:model_id>', methods=['GET', 'PUT', 'DELETE'])
def single_llm_model(model_id):
    """Lit, met à jour (partiel) ou supprime un modèle."""
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        llm_store.sync_legacy_presets(conn)
        row = llm_store.get_model_raw(conn, model_id)
        if not row:
            return jsonify({'error': 'Not found'}), 404

        if request.method == 'GET':
            if not llm_store.get_model(conn, row['id'], user_id):
                return jsonify({'error': 'Not found'}), 404
            return jsonify(public_model(row))

        # Écriture : global → admin ; perso d'autrui → 404.
        if row['is_global']:
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard
        elif row['user_id'] != user_id:
            return jsonify({'error': 'Not found'}), 404

        if request.method == 'DELETE':
            llm_store.delete_model(conn, row['id'])
            conn.commit()
            return jsonify({'status': 'ok'})

        data = request.get_json() or {}

        # context_length (optionnel) : entier > 0 → manuel ; null / '' → auto ;
        # clé ABSENTE → inchangé. Une valeur IDENTIQUE ne promeut pas en manual.
        context_update = None
        if 'context_length' in data:
            ctx_len, ctx_src, ctx_at, ctx_err = _parse_context_length_input(data.get('context_length'))
            if ctx_err:
                return jsonify({'error': ctx_err}), 400
            stored_len = row['context_length']
            if ctx_len is not None and stored_len is not None and int(stored_len) == ctx_len:
                context_update = (int(stored_len), row['context_source'], row['context_checked_at'])
            else:
                context_update = (ctx_len, ctx_src, ctx_at)

        if 'supports_vision' in data:
            new_vision, vision_err = _parse_supports_vision(data.get('supports_vision'))
            if vision_err:
                return jsonify({'error': vision_err}), 400
        else:
            new_vision = int(row['supports_vision'] or 0)

        new_is_global = _parse_int_flag(data.get('is_global', row['is_global']), int(row['is_global']))
        if new_is_global != int(row['is_global']):
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard

        new_provider_id = row['provider_id']
        if 'provider_id' in data:
            pid = data.get('provider_id')
            if pid is None or isinstance(pid, bool) or not isinstance(pid, int):
                return jsonify({'error': 'provider_id doit être un entier'}), 400
            if not llm_store.get_provider(conn, pid, user_id):
                return jsonify({'error': 'Fournisseur introuvable'}), 404
            new_provider_id = pid

        conn.execute(
            "UPDATE llm_models SET user_id = ?, provider_id = ?, name = ?, model = ?, "
            "is_global = ?, supports_vision = ?, context_length = ?, context_source = ?, "
            "context_checked_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (row['user_id'], new_provider_id,
             (data.get('name', row['name']) or '').strip() or row['name'],
             data.get('model', row['model']) or '',
             new_is_global, new_vision,
             *(context_update if context_update is not None
               else (row['context_length'], row['context_source'], row['context_checked_at'])),
             row['id']),
        )
        llm_store.mirror_model_to_legacy(conn, row['id'])
        conn.commit()
        return jsonify({'status': 'ok'})
    finally:
        conn.close()


@app.route('/api/llm-models/<int:model_id>/detect-context', methods=['POST'])
def detect_llm_model_context(model_id):
    """Sonde la fenêtre de contexte du modèle et la persiste (bouton « Détecter »).

    Mêmes garanties que la façade ``/api/presets/<id>/detect-context`` :
    n'écrase jamais une valeur manuelle, ne refuse jamais par SSRF sans
    réponse explicite, jamais de clé dans la réponse.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    try:
        llm_store.ensure_llm_schema(conn)
        llm_store.sync_legacy_presets(conn)
        row = llm_store.get_model_raw(conn, model_id)
        if not row:
            return jsonify({'error': 'Not found'}), 404
        is_owner = (row['user_id'] == user_id)
        if row['is_global']:
            admin_guard = _admin_required()
            if admin_guard:
                return admin_guard
        elif not is_owner:
            admin_guard = _admin_required()
            if admin_guard:
                return jsonify({'error': 'Not found'}), 404

        manual_ctx = row['context_length']
        if manual_ctx is not None:
            return jsonify({
                'detected_length': int(manual_ctx),
                'source': 'manual',
                'probe': 'none',
                'status': 'ok',
                'detail': "Valeur manuelle existante conservée (aucune sonde exécutée).",
            })

        base_url = (row['base_url'] or '').rstrip('/')
        api_key = decrypt_api_key(row['api_key_encrypted'] or '')
        model = row['model']
        mid = row['id']
    finally:
        conn.close()

    result, persist = detect_context(base_url, api_key, model)
    if persist:
        c2 = get_db()
        try:
            llm_store.set_model_context(
                c2, mid, result.get('detected_length'), result.get('source'),
                datetime.now(timezone.utc).isoformat())
            c2.commit()
        finally:
            c2.close()
    return jsonify(result)
