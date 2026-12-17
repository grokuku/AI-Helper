"""Façade ``/api/presets`` — compatibilité stricte après le split LLM.

La configuration LLM vit désormais dans ``llm_providers`` (fournisseur) +
``llm_models`` (modèle). Ce module conserve l'ANCIENNE API mot pour mot
(mêmes routes, mêmes codes, même forme de réponse, ``preset_id`` toujours
accepté partout) pour que les consommateurs existants — le pack ComfyUI, les
fronts, les nodes — n'aient RIEN à changer.

Correspondance :
    preset.id          → llm_models.id (les ids sont PARTAGÉS avec
                         ``llm_models.legacy_preset_id`` : un ``preset_id``
                         historique reste valable tel quel) ;
    preset.engine      → llm_providers.type ;
    preset.base_url    → llm_providers.base_url ;
    preset.api_key     → llm_providers.api_key_encrypted (jamais retournée) ;
    preset.is_client_side → llm_providers.is_client_side ;
    preset.name / model / is_global / supports_vision / context_* → llm_models.

``ai_presets`` est conservée (sauvegarde de la migration) et reste alimentée en
MIROIR par cette façade ; elle n'est plus lue par les lecteurs internes
(``enhance``, ``media``, ``music3``), qui lisent les nouvelles tables.
"""

from context import *

import logging
from datetime import datetime, timezone

import llm_store
from routes.llm_config import (  # noqa: F401 — noms ré-exportés (contrat + tests)
    _CONTEXT_FIELDS,
    _CONTEXT_LENGTH_MAX,
    _context_from_entry,
    _context_from_model_entry,
    _parse_context_length_input,
    _parse_models,
    _parse_supports_vision,
    detect_context,
    list_provider_models,
)
from security.llm_url import LLM_URL_OPTIN_HINT, _validate_llm_base_url

logger = logging.getLogger('ai_helper')


# ── Helpers ────────────────────────────────────────────────────────────


def _preset_payload(row):
    """Forme de réponse HISTORIQUE d'un preset (inchangée)."""
    return {
        'id': row['id'],
        'user_id': row['user_id'],
        'name': row['name'],
        'engine': _row_get(row, 'provider_type', 'openai') or 'openai',
        'base_url': _row_get(row, 'base_url', '') or '',
        'model': row['model'],
        'is_global': bool(row['is_global']),
        'is_client_side': bool(_row_get(row, 'is_client_side', 0)),
        # Compat vision (auto-tagging IA) : faux par défaut.
        'supports_vision': bool(row['supports_vision']),
        'owner_name': _row_get(row, 'display_name', None) or _row_get(row, 'username', '') or '',
        'created_at': row['created_at'],
        # Fenêtre de contexte (None = détection auto à l'exécution).
        'context_length': row['context_length'],
        'context_source': row['context_source'],
        'context_checked_at': row['context_checked_at'],
    }


def _create_preset_rows(conn, user_id, name, base_url, enc, ptype, model,
                        is_global, is_client_side, supports_vision,
                        context_length, context_source, context_checked_at):
    """Crée fournisseur (dédupliqué) + modèle + miroir ``ai_presets`` → id."""
    owner = user_id if not is_global else None
    prov, _created = llm_store.find_or_create_provider(
        conn, owner, base_url, enc, ptype, is_global, is_client_side)
    mid = llm_store.next_shared_id(conn)
    llm_store.insert_legacy_mirror(
        conn, mid, owner, name, prov['type'], prov['base_url'], enc, model,
        is_global, is_client_side, supports_vision, context_length,
        context_source, context_checked_at)
    llm_store.insert_model(
        conn, owner, prov['id'], name, model, is_global, supports_vision,
        context_length, context_source, context_checked_at,
        legacy_preset_id=mid, model_id=mid)
    return mid


# ── Presets ─────────────────────────────────────────────────────────

@app.route('/api/presets', methods=['GET', 'POST'])
def presets():
    """Liste les presets IA visibles (GET) ou crée un nouveau preset (POST).

    Returns:
        flask.Response: JSON listant les presets (GET) ou l'ID du preset créé (POST).
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    conn = get_db()

    if request.method == 'GET':
        try:
            llm_store.ensure_llm_schema(conn)
            llm_store.sync_legacy_presets(conn)
            rows = llm_store.list_visible_models(conn, user_id)
        except Exception as e:
            conn.close()
            return jsonify({'error': f'DB error: {e}'}), 500
        conn.close()
        return jsonify([_preset_payload(r) for r in rows])

    # POST : creation (admin pour global, tout le monde pour perso)
    data = request.get_json() or {}
    name = data.get('name', '').strip()
    base_url = data.get('base_url', '').strip()
    api_key = (data.get('api_key') or '').strip()
    model = data.get('model', '').strip()
    is_global = int(data.get('is_global', 0))
    is_client_side = int(data.get('is_client_side', 0))
    supports_vision, vision_err = _parse_supports_vision(data.get('supports_vision'))

    if not name or not base_url:
        conn.close()
        return jsonify({'error': 'Nom et URL requis'}), 400

    if vision_err:
        conn.close()
        return jsonify({'error': vision_err}), 400

    # context_length (optionnel) : entier > 0 → réglage manuel ; null/absent/'' → auto.
    ctx_len, ctx_src, ctx_at, ctx_err = _parse_context_length_input(data.get('context_length'))
    if ctx_err:
        conn.close()
        return jsonify({'error': ctx_err}), 400

    # Validation anti-SSRF de l'URL à l'écriture (même politique que les sondes
    # list-models / detect-context). Un LLM local/privé reste possible via
    # l'opt-in AIH_ALLOW_PRIVATE_LLM_HOSTS : l'erreur 400 indique explicitement
    # comment l'activer (message actionnable, sans reflet de l'URL).
    url_err = _validate_llm_base_url(base_url)
    if url_err:
        conn.close()
        logger.warning("[presets] Création preset refusée (base_url) : %s", url_err)
        return jsonify({'error': f"URL de fournisseur refusée : {url_err}. {LLM_URL_OPTIN_HINT}"}), 400

    if is_global:
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return admin_guard

    enc = encrypt_api_key(api_key)
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    pid = _create_preset_rows(conn, user_id, name, base_url, enc, 'openai', model,
                              is_global, is_client_side, supports_vision,
                              ctx_len, ctx_src, ctx_at)
    conn.commit()
    conn.close()
    return jsonify({'id': pid, 'name': name}), 201


@app.route('/api/presets/<int:preset_id>', methods=['GET', 'PUT', 'DELETE'])
def single_preset(preset_id):
    """Lit (GET), met à jour (PUT) ou supprime (DELETE) un preset IA.

    Args:
        preset_id: Identifiant du preset à consulter, modifier ou supprimer.

    Returns:
        flask.Response: JSON du preset (GET) ou confirmation de l'opération
        (PUT/DELETE) ou une erreur 403/404.
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    conn = get_db()
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    row = llm_store.get_model_raw(conn, preset_id)
    if not row:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    if request.method == 'GET':
        # Lecture : preset global visible par tous, personnel par son
        # propriétaire (sinon 404 anti-énumération, règle de list-models).
        # Double garde : le fournisseur doit être visible aussi.
        if not llm_store.get_model(conn, row['id'], user_id):
            conn.close()
            return jsonify({'error': 'Not found'}), 404
        out = _preset_payload(row)
        # Le détail n'a JAMAIS exposé ``owner_name`` (seule la liste le fait) :
        # on garde la forme historique à l'identique.
        out.pop('owner_name', None)
        conn.close()
        return jsonify(out)

    # Verifier propriete : global = admin only, perso = owner or admin
    if row['is_global']:
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return admin_guard
    elif row['user_id'] != user_id:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    if request.method == 'DELETE':
        llm_store.delete_model(conn, row['id'])
        conn.commit()
        conn.close()
        return jsonify({'status': 'ok'})

    # PUT
    data = request.get_json() or {}

    # Validation anti-SSRF du nouveau base_url — UNIQUEMENT s'il est modifié :
    # un preset interne existant doit rester éditable (renommage, contexte) même
    # sans opt-in. Pas d'invalidation rétroactive des presets déjà enregistrés.
    new_base_url = data.get('base_url', row['base_url'])
    if new_base_url != row['base_url']:
        url_err = _validate_llm_base_url((new_base_url or '').strip())
        if url_err:
            conn.close()
            logger.warning("[presets] Mise à jour preset %s refusée (base_url) : %s", preset_id, url_err)
            return jsonify({'error': f"URL de fournisseur refusée : {url_err}. {LLM_URL_OPTIN_HINT}"}), 400

    # context_length (optionnel) : entier > 0 → réglage manuel ; null / ''
    # explicites → remise en auto ; clé ABSENTE → valeur existante inchangée
    # (les clients existants qui ne renvoient pas ce champ ne perdent rien).
    context_update = None
    if 'context_length' in data:
        ctx_len, ctx_src, ctx_at, ctx_err = _parse_context_length_input(data.get('context_length'))
        if ctx_err:
            conn.close()
            return jsonify({'error': ctx_err}), 400
        # Valeur reçue IDENTIQUE à la valeur stockée : ne PAS promouvoir en
        # 'manual'. Les fronts pré-remplissent le champ et le renvoient tel quel
        # à chaque sauvegarde : sans ce garde, un simple renommage figerait une
        # source auto/family (plus jamais re-sondée). Une valeur DIFFÉRENTE →
        # manual ; null/vide → auto (inchangé).
        stored_len = row['context_length']
        same_as_stored = ctx_len is not None and stored_len is not None and int(stored_len) == ctx_len
        if same_as_stored:
            context_update = (int(stored_len), row['context_source'], row['context_checked_at'])
        else:
            context_update = (ctx_len, ctx_src, ctx_at)

    # api_key : D2 — masquée/absente → conserve ; "" ou api_key_clear → efface.
    enc = llm_store.resolve_api_key_input(data, row['api_key_encrypted'])

    # supports_vision (optionnel) : clé ABSENTE → valeur existante inchangée
    # (les clients pré-remplissent le champ et le renvoient tel quel) ; valeur
    # fournie → validée strictement (bool ou 0/1).
    stored_vision = int(row['supports_vision'] or 0)
    if 'supports_vision' in data:
        new_vision, vision_err = _parse_supports_vision(data.get('supports_vision'))
        if vision_err:
            conn.close()
            return jsonify({'error': vision_err}), 400
    else:
        new_vision = stored_vision

    # Si on tente de passer en global (ou rester global), il faut etre admin
    new_is_global = int(data.get('is_global', row['is_global']))
    if new_is_global and not row['is_global']:
        # Transition perso -> global : admin only
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return admin_guard
    if new_is_global != int(row['is_global']):
        # Changement d'etat is_global : admin only dans tous les cas
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return admin_guard

    new_client = int(data.get('is_client_side', _row_get(row, 'is_client_side', 0)))

    # Côté FOURNISSEUR : le preset ne duplique plus la clé, il pointe sur le
    # fournisseur correspondant à (URL, clé, type, client-side, global). Un
    # changement d'URL ou de clé REPOINTE ce seul preset (les autres modèles du
    # fournisseur restent intacts) — sémantique identique à l'ancien monde.
    prov_owner = row['provider_user_id']
    llm_store.repoint_model_provider(
        conn, row['id'], prov_owner, new_base_url, enc,
        row['provider_type'] or 'openai', new_is_global, new_client)

    if context_update is not None:
        ctx_vals = context_update
    else:
        ctx_vals = (row['context_length'], row['context_source'], row['context_checked_at'])
    conn.execute(
        "UPDATE llm_models SET name = ?, model = ?, is_global = ?, supports_vision = ?, "
        "context_length = ?, context_source = ?, context_checked_at = ?, "
        "updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (data.get('name', row['name']), data.get('model', row['model']), new_is_global,
         new_vision, ctx_vals[0], ctx_vals[1], ctx_vals[2], row['id']),
    )
    llm_store.mirror_model_to_legacy(conn, row['id'])
    conn.commit()
    conn.close()
    return jsonify({'status': 'ok'})


@app.route('/api/presets/<int:preset_id>/duplicate', methods=['POST'])
def duplicate_preset(preset_id):
    """Duplique un preset IA existant vers un preset personnel.

    Args:
        preset_id: Identifiant du preset à dupliquer.

    Returns:
        flask.Response: JSON avec l'ID du nouveau preset créé.
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    conn = get_db()
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    row = llm_store.get_model_raw(conn, preset_id)
    if not row:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    # Seulement les globaux ou ses propres presets peuvent être dupliques
    if not row['is_global'] and row['user_id'] != user_id:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    # La copie est PERSONNELLE : elle emporte la clé (même jeton Fernet, aucun
    # ré-encodage) dans un fournisseur dédupliqué au nom de l'utilisateur.
    name = row['name'] + ' (copie)'
    enc = row['api_key_encrypted'] or ''
    prov, _created = llm_store.find_or_create_provider(
        conn, user_id, row['base_url'], enc, row['provider_type'] or 'openai',
        0, int(bool(_row_get(row, 'is_client_side', 0))))
    mid = llm_store.next_shared_id(conn)
    llm_store.insert_legacy_mirror(
        conn, mid, user_id, name, prov['type'], prov['base_url'], enc, row['model'],
        0, int(bool(_row_get(row, 'is_client_side', 0))),
        int(bool(row['supports_vision'])), row['context_length'],
        row['context_source'], row['context_checked_at'])
    llm_store.insert_model(
        conn, user_id, prov['id'], name, row['model'], 0,
        int(bool(row['supports_vision'])), row['context_length'],
        row['context_source'], row['context_checked_at'],
        legacy_preset_id=mid, model_id=mid)
    conn.commit()
    conn.close()
    return jsonify({'id': mid, 'name': name}), 201


@app.route('/api/presets/<int:preset_id>/models', methods=['GET'])
def list_preset_models(preset_id):
    """Liste les modèles disponibles via l'API d'un preset IA.

    Args:
        preset_id: Identifiant du preset dont on veut lister les modèles.

    Returns:
        flask.Response: JSON listant les modèles ou une erreur 502 si l'API est injoignable.
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    conn = get_db()
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    # C5 : propriete obligatoire — double garde (modèle ET fournisseur visibles).
    # Sinon, un preset prive d'autrui serait sonde via {base_url}/models avec
    # sa cle API dechiffree. Un preset inaccessible = preset inexistant (404)
    # pour eviter l'enumeration d'ids.
    row = llm_store.get_model(conn, preset_id, user_id)
    if not row:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    base_url = (row['base_url'] or '').rstrip('/')
    api_key = decrypt_api_key(row['api_key_encrypted'] or '')
    conn.close()

    models, err = list_provider_models(base_url, api_key)
    if err:
        return err
    return jsonify(models)


@app.route('/api/presets/list-models', methods=['POST'])
def list_models_temp():
    """Endpoint temporaire pour lister les modeles sans preset enregistre."""
    guard = _login_required()
    if guard: return guard
    data = request.get_json() or {}
    base_url = (data.get('base_url') or '').rstrip('/')
    api_key = (data.get('api_key') or '').strip()
    if not base_url:
        return jsonify({'error': 'URL requise'}), 400

    models, err = list_provider_models(base_url, api_key)
    if err:
        return err
    return jsonify(models)


@app.route('/api/presets/<int:preset_id>/detect-context', methods=['POST'])
def detect_preset_context(preset_id):
    """Sonde la fenêtre de contexte du modèle d'un preset (bouton « Détecter »).

    Garanties (identiques à avant le split) :
      - accès : propriétaire, ou admin pour un preset global (la détection
        PERSISTE sur la ligne, donc pas d'écriture partagée non-admin) ;
      - mêmes protections anti-SSRF que list-models (``_validate_llm_base_url``
        + ``_safe_llm_get``/``_safe_llm_post``, opt-in
        ``AIH_ALLOW_PRIVATE_LLM_HOSTS`` inchangé) ;
      - n'écrase JAMAIS une valeur manuelle (context_source='manual') ;
      - si la valeur effective est vide (source NULL) le résultat est persisté ;
      - jamais de clé API ni de secret dans la réponse.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()
    conn = get_db()
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    row = llm_store.get_model_raw(conn, preset_id)
    if not row:
        conn.close()
        return jsonify({'error': 'Not found'}), 404

    is_owner = (row['user_id'] == user_id)
    if row['is_global']:
        # Preset global partagé : la détection persiste → admin only.
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return admin_guard
    elif not is_owner:
        # Preset personnel d'autrui : admin autorisé, sinon 404
        # (anti-énumération, même règle que PUT / list-models).
        admin_guard = _admin_required()
        if admin_guard:
            conn.close()
            return jsonify({'error': 'Not found'}), 404

    # Jamais d'écrasement d'une valeur manuelle : court-circuit sans sonde.
    manual_ctx = row['context_length']
    if manual_ctx is not None:
        conn.close()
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
    conn.close()

    result, persist = detect_context(base_url, api_key, model)
    if persist:
        c2 = get_db()
        llm_store.set_model_context(
            c2, mid, result.get('detected_length'), result.get('source'),
            datetime.now(timezone.utc).isoformat())
        c2.commit()
        c2.close()
    return jsonify(result)
