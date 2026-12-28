"""Routes enhance for AI-Helper backend."""

import codecs
import contextlib
import logging
import queue
import re

from context import *

import llm_store
from security.llm_url import (
    LLM_URL_OPTIN_HINT,
    _safe_llm_get,
    _safe_llm_post,
    _validate_llm_base_url,
)

# ── Enhance ─────────────────────────────────────────────────────────

def _clean_output(text, output_format="rich"):
    """Nettoie la sortie LLM selon le format choisi.

    rich: garde markdown, JSON, retours à la ligne. Nettoie seulement:
      - code fences en début/fin
      - marqueurs [PRIORITE ...]
      - doubles virgules

    basic: aplatit tout en une seule ligne comma-separated:
      - remplace \n par ', '
      - supprime markdown (*, _, #, `, ~)
      - nettoie doubles virgules
    """
    if not text:
        return ""

    # --- Nettoyage commun aux deux modes ---
    # Code fences en début/fin
    if text.startswith('```'):
        lines = text.split('\n')
        if lines and lines[0].startswith('```'):
            lines = lines[1:]
        if lines and lines[-1].strip() == '```':
            lines = lines[:-1]
        text = '\n'.join(lines).strip()

    # Marqueurs [PRIORITE ...]
    text = re.sub(r'\[PRIORITE\s+(HAUTE|MOYENNE|BASSE)\]', '', text, flags=re.IGNORECASE)

    if output_format == "basic":
        # Aplatir en une seule ligne
        text = text.replace('\n', ', ')
        # Supprimer le markdown
        text = re.sub(r'[\*\_\#\`\~]', '', text)

    # Nettoyage des virgules (commun aux deux modes)
    text = re.sub(r'\s*,\s*', ', ', text)
    text = re.sub(r',+', ',', text).strip(' ,')

    return text

def _coerce_bbox_number(value):
    """Coerce une valeur bbox (nombre ou string) en float.

    Retourne None si la valeur n'est pas convertible (ex: string non numerique,
    bool, None). Cela permet de ne jamais laisser remonter un TypeError depuis
    max()/min()/round() lorsque le LLM renvoie des bboxes en strings.
    """
    if isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def convert_bboxes_to_normalized(json_text, width, height):
    """
    Convertit les bboxes du JSON caption de pixels vers 0-1000 normalise.
    Le LLM genere les bboxes en coordonnees pixels (car c'est plus intuitif),
    mais l'API Ideogram 4 attend du 0-1000 normalise.

    Pour chaque element avec un bbox [y_min, x_min, y_max, x_max] en pixels :
      y_min_norm = round(y_min / height * 1000)
      x_min_norm = round(x_min / width * 1000)
      y_max_norm = round(y_max / height * 1000)
      x_max_norm = round(x_max / width * 1000)
    """
    import re
    if not json_text or not width or not height:
        return json_text
    try:
        s = json_text.strip()
        # Strip code fences si present
        m = re.search(r'```(?:json)?\s*([\s\S]+?)\s*```', s)
        if m:
            s = m.group(1)
        data = json.loads(s)
    except Exception:
        logging.exception("convert_bboxes_to_normalized: JSON parse failed")
        return json_text

    elements = (data.get("compositional_deconstruction") or {}).get("elements") or []
    # Global heuristic: if ANY bbox has a value > 1000, assume ALL bboxes are in
    # pixels and convert all of them. This prevents the known bug where the LLM
    # mixes coordinate systems (some pixel-based, some already normalized).
    # Les valeurs non numeriques sont ignorees pour ne pas lever de TypeError.
    need_convert = False
    for el in elements:
        bbox = el.get("bbox")
        if not isinstance(bbox, list) or len(bbox) != 4:
            continue
        coerced = [_coerce_bbox_number(v) for v in bbox]
        if any(v is None for v in coerced):
            continue
        if max(coerced) > 1000:
            need_convert = True
            break
    if not need_convert:
        return json_text  # All bboxes already in 0-1000

    changed = False
    for el in elements:
        bbox = el.get("bbox")
        if not isinstance(bbox, list) or len(bbox) != 4:
            continue
        coerced = [_coerce_bbox_number(v) for v in bbox]
        if any(v is None for v in coerced):
            # Bbox invalide (string non numerique, bool, etc.) : on skip
            # l'element sans toucher au JSON d'origine pour cet element.
            continue
        y_min, x_min, y_max, x_max = coerced
        # Clamp aux dimensions de l'image
        y_min = max(0, min(y_min, height))
        x_min = max(0, min(x_min, width))
        y_max = max(y_min + 1, min(y_max, height))
        x_max = max(x_min + 1, min(x_max, width))
        # Convertir en 0-1000
        el["bbox"] = [
            round(y_min / height * 1000),
            round(x_min / width * 1000),
            round(y_max / height * 1000),
            round(x_max / width * 1000),
        ]
        changed = True

    if changed:
        # Re-serialiser en gardant le meme format
        try:
            return json.dumps(data, ensure_ascii=False)
        except Exception:
            logging.exception("convert_bboxes_to_normalized: JSON serialize failed")
            return json_text
    return json_text


def _build_debug_markdown(sections, conversion_debug, width, height):
    """Assemble un markdown de debug a partir des sections collectees."""
    lines = []
    lines.append("# AI-Helper Ideogram 4 — Debug")
    lines.append("")
    lines.append(f"**Image** : {width}x{height}")
    lines.append("")

    for sec in sections:
        if 'title' in sec:
            # Passe 1 : generation
            lines.append(f"## {sec['title']}")
            lines.append("")
            lines.append(f"**Model** : `{sec.get('model', '?')}`  ")
            lines.append(f"**Temperature** : {sec.get('temperature', '?')}  ")
            lines.append(f"**Max tokens** : {sec.get('max_tokens', '?')}")
            lines.append("")
            lines.append("### System Prompt")
            lines.append("```")
            lines.append(sec.get('system_prompt', ''))
            lines.append("```")
            lines.append("")
            lines.append("### User Prompt")
            lines.append("```")
            lines.append(sec.get('user_prompt', ''))
            lines.append("```")
            lines.append("")
            if 'raw_output' in sec:
                lines.append("### Sortie brute LLM")
                lines.append("```")
                lines.append(sec['raw_output'])
                lines.append("```")
                lines.append("")
        elif 'pass' in sec:
            # Passe de validation
            lines.append(f"## Passe {sec['pass']} : Validation spatiale")
            lines.append("")
            for i, call in enumerate(sec.get('api_calls', [])):
                lines.append(f"### Appel LLM {i+1}")
                lines.append("")
                lines.append(f"**Model** : `{call.get('model', '?')}`  ")
                lines.append(f"**Temperature** : {call.get('temperature', '?')}")
                lines.append("")
                lines.append("#### System Prompt")
                lines.append("```")
                lines.append(call.get('system_prompt', ''))
                lines.append("```")
                lines.append("")
                lines.append("#### User Prompt")
                lines.append("```")
                lines.append(call.get('user_prompt', ''))
                lines.append("```")
                lines.append("")
                if 'raw_output' in call:
                    lines.append("#### Sortie brute LLM")
                    lines.append("```")
                    lines.append(call['raw_output'])
                    lines.append("```")
                    lines.append("")
                if 'error' in call:
                    lines.append(f"**Erreur** : {call['error']}")
                    lines.append("")
                if 'status' in call:
                    lines.append(f"**Statut** : {call['status']}")
                    lines.append("")

    if conversion_debug:
        lines.append("## Conversion pixels \u2192 0-1000")
        lines.append("")
        lines.append(f"**Dimensions** : {conversion_debug['width']}x{conversion_debug['height']}")
        lines.append("")
        lines.append("### Avant conversion (pixels)")
        lines.append("```")
        lines.append(conversion_debug.get('before', ''))
        lines.append("```")
        lines.append("")
        lines.append("### Apres conversion (0-1000 normalise)")
        lines.append("```")
        lines.append(conversion_debug.get('after', ''))
        lines.append("```")
        lines.append("")

    return '\n'.join(lines)


@app.route('/api/enhance', methods=['POST'])
def enhance_prompt():
    """
    Endpoint streaming pour /api/enhance.
    Envoie un keepalive JSON toutes les 5s pendant l'appel LLM
    pour eviter que le client (ComfyUI) timeout sur cold start Ollama (~66s).
    Format: ndjson (1 ligne JSON par chunk)
    """
    guard = _login_required()
    if guard: return guard
    rl = _check_rate_limit("enhance", max_calls=20, window_seconds=60)
    if rl: return rl
    user_id = _get_current_user_id()
    data = request.get_json() or {}

    # Resultat partage entre thread et generator
    result_box = {'done': False, 'value': None, 'error': None}

    def worker():
        # Le thread n'hérite PAS du contexte d'application/requête Flask.
        # On pousse un contexte d'application (pour jsonify(...) des chemins
        # d'erreur de _prepare_enhance) et on y pose g.user_id : les helpers
        # qui liraient encore flask.g (ex. _get_current_user_id) retrouvent
        # l'identité, sans jamais dépendre du contexte de requête.
        ctx = app.app_context()
        ctx.push()
        try:
            g.user_id = user_id
            result_box['value'] = _do_enhance(user_id, data)
        except Exception as e:
            import traceback
            result_box['error'] = f'{e}\n{traceback.format_exc()}'
        finally:
            result_box['done'] = True
            ctx.pop()

    thread = Thread(target=worker, daemon=True)
    thread.start()

    def generate():
        # Premier chunk immediat pour confirmer la connexion
        yield json.dumps({'status': 'pending', 'message': 'starting'}) + '\n'
        # Keepalive toutes les 5s pendant que le thread bosse
        while not result_box['done']:
            time.sleep(5)
            if not result_box['done']:
                yield json.dumps({'status': 'pending', 'message': 'waiting for LLM'}) + '\n'
        # Resultat
        if result_box['error']:
            yield json.dumps({'status': 'error', 'error': result_box['error']}) + '\n'
        else:
            val = result_box['value']
            # Cas special : _do_enhance a capture une erreur (ex: 429, LLM injoignable)
            # et l'a retournee comme dict {'_status': N, 'error': '...'} (sans jsonify
            # car on est dans un Thread sans contexte Flask).
            if isinstance(val, dict) and '_status' in val and 'error' in val:
                error_chunk = {'status': 'error', 'error': val['error']}
                if val.get('code') is not None:
                    error_chunk['code'] = val['code']
                yield json.dumps(error_chunk) + '\n'
            elif isinstance(val, tuple):
                # Securite : _prepare_enhance peut renvoyer (Response, status).
                # On convertit en erreur ndjson propre plutot que de faire
                # json.dumps({'status': 'done', **tuple}) -> TypeError -> 500.
                try:
                    payload = val[0].get_json() or {}
                except Exception:
                    payload = {}
                yield json.dumps({
                    'status': 'error',
                    'error': payload.get('error', 'Erreur de validation'),
                    'code': val[1],
                }) + '\n'
            else:
                yield json.dumps({'status': 'done', **val}) + '\n'

    return Response(generate(), mimetype='application/x-ndjson')


@app.route('/api/enhance/prepare', methods=['POST'])
def enhance_prepare():
    """
    Etape 1 du flow /api/enhance en mode decouple.
    Construit le payload LLM et decide du routage :

    - Si le preset a is_client_side=1 : stocke la session en BDD et retourne
      {session_id, llm_request, llm_config, status: 'awaiting_llm'}.
      Le client doit alors faire l'appel LLM lui-meme, puis rappeler
      /api/enhance/finish avec {session_id, llm_response}.

    - Sinon : fait l'appel LLM en interne (comme /api/enhance), appelle
      _finish_enhance, et retourne directement le resultat final.
      (Pas de streaming : pour le streaming cloud, utiliser /api/enhance.)
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    data = request.get_json() or {}

    prepared = _prepare_enhance(user_id, data)
    if isinstance(prepared, tuple):  # erreur (jsonify, status)
        return prepared

    if prepared['is_client_side']:
        # ── Mode client-side : le client fait l'appel LLM ──────────
        session_id = _save_enhance_session(user_id, prepared)

        import logging
        logging.warning(f"[enhance/prepare] session={session_id} user={user_id} preset='{prepared['preset_name']}' is_client_side=1 -> awaiting_llm")

        # Sécurité : on ne renvoie JAMAIS llm_config (contient la clé API
        # décryptée) au client. Le frontend ne consomme que session_id +
        # llm_request (cf. app-filters.js callEnhanceLocalLLM).
        return jsonify({
            'status': 'awaiting_llm',
            'session_id': session_id,
            'llm_request': prepared['llm_request'],
            'debug_meta': {
                'preset_id': prepared['preset_id'],
                'preset_name': prepared['preset_name'],
                'is_client_side': True,
                'validation_passes': prepared['validation_passes'],
                'model': prepared['model'],
            },
        })
    else:
        # ── Mode cloud : on fait l'appel LLM en interne puis finish ──
        try:
            llm_response = _call_llm_internal(prepared['llm_request'], prepared['llm_config'])
        except Exception as e:
            msg = str(e)
            import logging
            logging.warning(f"[enhance/prepare] LLM EXCEPTION: {msg!r}")
            if '429' in msg:
                return jsonify({'error': 'Rate limit atteint sur le serveur LLM. Attends un peu et reessaye.'}), 429
            if 'connect' in msg.lower() or 'refused' in msg.lower():
                return jsonify({'error': f'Serveur LLM inaccessible : verifie l\'URL ({prepared["llm_config"]["base_url"]})'}), 502
            return jsonify({'error': f'Erreur LLM: {msg}'}), 502
        result = _finish_enhance_pass1(user_id, prepared, llm_response,
                                       prepared.get('clean_output_format', 'rich'))
        # Passes de validation en interne (mode cloud)
        if prepared['validation_passes'] > 0:
            result['output'] = _run_validation_passes_internal(
                prepared, result['output'], result['debug_sections']
            )
        final = _build_final_result(
            result, prepared['output_format'], prepared['width'], prepared['height']
        )
        final['status'] = 'done'
        return jsonify(final)


@app.route('/api/enhance/prompts', methods=['POST'])
def enhance_prompts():
    """
    Variante legerement decouplee de /api/enhance/prepare pour le node ComfyUI
    AI-Helper Prompt Prep.

    Fait le meme travail de preparation (merge texte, fetch preset, build system
    prompt depuis template) mais NE FAIT PAS d'appel LLM et NE CREE PAS de
    session. Retourne directement les 3 chaines pretes a etre injectees dans
    n'importe quel node LLM compatible OpenAI :

        {
          "llm_prompt":     "...",  # le prompt utilisateur fusionne
          "system_prompt":  "...",  # le prompt systeme (template + examples + rules)
          "neg_prompt":     "...",  # le negative prompt (depuis le style selectionne)
          "model":          "...",  # le modele configure dans le preset
          "validation_passes": 0,   # le Prep ne gere pas les passes de validation
        }

    Le client ComfyUI prend ces 3 chaines et les branche sur n'importe quel
    node LLM (LM Studio, Ollama, llama.cpp, etc.). L'utilisateur a ainsi le
    controle total sur la VRAM et le moteur d'inference.
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    data = request.get_json() or {}

    import logging
    logging.warning(
        f"[enhance/prompts] REQUEST user={user_id} "
        f"keys={list(data.keys())} style_id={data.get('style_id')} "
        f"template_id={data.get('template_id') or data.get('prompt_type')} text_len={len(data.get('text', ''))}"
    )

    prepared = _prepare_enhance(user_id, data)
    if isinstance(prepared, tuple):  # erreur (jsonify, status)
        return prepared

    # Log diagnostic: le style est-il arrive jusqu'au system_prompt ?
    _sys_content = ''
    for _m in prepared.get('llm_request', {}).get('messages', []):
        if _m.get('role') == 'system':
            _sys_content = _m.get('content', '')
            break
    _has_style_rule = 'STYLE PRESERVATION RULE' in _sys_content
    logging.warning(
        f"[enhance/prompts] DIAG style_id_sent={data.get('style_id')} "
        f"style_text_len={len(prepared.get('style_text') or '')} "
        f"has_style_rule_in_sys={_has_style_rule} "
        f"preset_id_resolved={prepared.get('preset_id')}"
    )

    # Extraire system + user depuis llm_request['messages']
    messages = prepared.get('llm_request', {}).get('messages', [])
    system_prompt = ''
    llm_prompt = ''
    for m in messages:
        if m.get('role') == 'system':
            system_prompt = m.get('content', '')
        elif m.get('role') == 'user':
            llm_prompt = m.get('content', '')

    neg_prompt = prepared.get('negative_prompt') or ''

    import logging
    logging.warning(
        f"[enhance/prompts] user={user_id} preset='{prepared['preset_name']}' "
        f"model='{prepared['model']}' sys_len={len(system_prompt)} "
        f"user_len={len(llm_prompt)} neg_len={len(neg_prompt)}"
    )

    return jsonify({
        'llm_prompt': llm_prompt,
        'system_prompt': system_prompt,
        'neg_prompt': neg_prompt,
        'model': prepared['model'],
        'validation_passes': 0,  # le Prep ne gere pas les passes de validation
        'preset_name': prepared['preset_name'],
    })


@app.route('/api/enhance/finish', methods=['POST'])
def enhance_finish():
    """
    Etape 2 du flow /api/enhance en mode client-side (multi-passes).

    Reçoit {session_id, llm_response, pass} :
    - llm_response : la reponse OpenAI brute renvoyee par le serveur LLM du client
    - pass : numero de passe qu'on vient de finir (1, 2 ou 3). Defaut : 1.

    Pour le mode cloud (preset is_client_side=0) : fait TOUTES les passes en
    interne et retourne directement le resultat final.

    Pour le mode local (preset is_client_side=1) :
    - pass=1 : post-traitement passe 1 + sauvegarde state
      - si validation_passes <= 1 : retourne {status: done, ...}
      - sinon : retourne {status: awaiting_validation, pass: 2, llm_request, llm_config}
    - pass=2+ : parse la reponse, met a jour le state
      - si c'etait la derniere passe : retourne {status: done, ...}
      - sinon : retourne {status: awaiting_validation, pass: N+1, llm_request, llm_config}
    """
    guard = _login_required()
    if guard: return guard
    user_id = _get_current_user_id()
    data = request.get_json() or {}

    session_id = data.get('session_id', '').strip()
    llm_response = data.get('llm_response')
    pass_idx = int(data.get('pass', 1))  # 1, 2 ou 3

    if not session_id:
        return jsonify({'error': 'session_id requis'}), 400
    if not llm_response or not isinstance(llm_response, dict):
        return jsonify({'error': 'llm_response doit etre un objet JSON (reponse OpenAI brute)'}), 400
    if pass_idx < 1 or pass_idx > 3:
        return jsonify({'error': 'pass doit etre 1, 2 ou 3'}), 400

    try:
        prepared = _load_enhance_session(session_id, user_id)
    except ValueError as e:
        return jsonify({'error': f'Session invalide : {e}'}), 404

    import logging
    logging.warning(f"[enhance/finish] session={session_id} user={user_id} preset='{prepared.get('preset_name')}' pass={pass_idx}")

    # ── Mode cloud : on fait tout en interne, comme /api/enhance ─────────
    if not prepared.get('is_client_side'):
        try:
            pass1_result = _finish_enhance_pass1(user_id, prepared, llm_response,
                                                prepared.get('clean_output_format', 'rich'))
        except Exception as e:
            return jsonify({'error': f'Erreur post-traitement : {e}'}), 500
        # Passes de validation en interne
        if prepared['validation_passes'] > 0:
            pass1_result['output'] = _run_validation_passes_internal(
                prepared, pass1_result['output'], pass1_result['debug_sections']
            )
        result = _build_final_result(
            pass1_result, prepared['output_format'], prepared['width'], prepared['height']
        )
        _delete_enhance_session(session_id)
        result['status'] = 'done'
        result['session_id'] = session_id
        return jsonify(result)

    # ── Mode client-side (local) : multi-passes, state machine en BDD ──────
    if pass_idx == 1:
        # Premier appel : on vient de finir la passe 1
        try:
            pass1_result = _finish_enhance_pass1(user_id, prepared, llm_response,
                                                prepared.get('clean_output_format', 'rich'))
        except Exception as e:
            return jsonify({'error': f'Erreur post-traitement passe 1 : {e}'}), 500
        # Sauvegarder le state pour les passes suivantes
        _update_enhance_session(session_id, user_id, {
            'state': 'awaiting_validation',
            'current_output': pass1_result['output'],
            'pass_idx_done': 1,
            'debug_sections': pass1_result['debug_sections'],
            'conversion_debug': pass1_result['conversion_debug'],
        })
        # Si on n'a pas de passe 2, on a fini
        if prepared['validation_passes'] <= 1:
            _delete_enhance_session(session_id)
            result = _build_final_result(
                pass1_result, prepared['output_format'], prepared['width'], prepared['height']
            )
            result['status'] = 'done'
            result['session_id'] = session_id
            return jsonify(result)
        # Sinon, préparer la passe 2 pour le client
        return _prepare_next_validation_pass(session_id, user_id, prepared, next_pass_idx=2)
    else:
        # Appel N+1 (N >= 2) : on a fini la passe N, on attend la reponse
        current_output = prepared.get('current_output', '')
        debug_sections = list(prepared.get('debug_sections', []))
        prev_pass_idx = pass_idx - 1  # la passe qu'on vient de finir
        llm_request, val_debug = _prepare_validation_pass(
            current_output, prepared['merged_text'], prepared['style_text'],
            prepared['width'], prepared['height'],
            prepared['llm_config']['model'], prev_pass_idx
        )
        # Parser la reponse
        new_output, val_debug = _finish_validation_pass(llm_response, val_debug)
        if new_output is not None:
            current_output = new_output
        debug_sections.append(val_debug)
        # Si c'etait la derniere passe, retourner le resultat final
        if pass_idx >= prepared['validation_passes']:
            _delete_enhance_session(session_id)
            pass1_result = {
                'output': current_output,
                'negative_prompt': prepared['negative_prompt'],
                'model_used': prepared['model'],
                'debug_sections': debug_sections,
                'conversion_debug': prepared.get('conversion_debug'),
            }
            result = _build_final_result(
                pass1_result, prepared['output_format'], prepared['width'], prepared['height']
            )
            result['status'] = 'done'
            result['session_id'] = session_id
            return jsonify(result)
        # Sinon, préparer la passe suivante
        _update_enhance_session(session_id, user_id, {
            'state': 'awaiting_validation',
            'current_output': current_output,
            'pass_idx_done': pass_idx,
            'debug_sections': debug_sections,
        })
        return _prepare_next_validation_pass(
            session_id, user_id, prepared,
            next_pass_idx=pass_idx + 1,
            current_output=current_output
        )


def _prepare_next_validation_pass(session_id, user_id, prepared, next_pass_idx, current_output=None):
    """
    Helper : prepare le payload LLM de la passe de validation suivante.
    Sauvegarde le state et retourne la reponse awaiting_validation.
    """
    if current_output is None:
        current_output = prepared.get('current_output', '')
    llm_request, _ = _prepare_validation_pass(
        current_output, prepared['merged_text'], prepared['style_text'],
        prepared['width'], prepared['height'],
        prepared['llm_config']['model'], next_pass_idx - 1,
        validation_system_prompt=prepared.get('validation_system_prompt', ''),
        validation_examples=prepared.get('validation_examples')
    )
    # Note : on NE sauve pas le llm_request en BDD (regenerable a partir de current_output)
    # Sécurité : on ne renvoie JAMAIS llm_config (contient la clé API décryptée)
    # au client. Le frontend ne consomme que session_id + llm_request + pass.
    return jsonify({
        'status': 'awaiting_validation',
        'session_id': session_id,
        'pass': next_pass_idx,
        'llm_request': llm_request,
        'debug_meta': {
            'preset_name': prepared['preset_name'],
            'is_client_side': True,
            'validation_pass': next_pass_idx,
            'validation_passes_total': prepared['validation_passes'],
            'model': prepared['model'],
        },
    })


def _do_enhance(user_id, data):
    """Orchestrateur cloud: prepare + appel LLM interne + finish (passe 1) + passes de validation."""
    prepared = _prepare_enhance(user_id, data)
    if isinstance(prepared, tuple):  # erreur (Response, status)
        # _do_enhance tourne dans un Thread sans contexte Flask : on convertit
        # le tuple en dict pur pour que le generator de /api/enhance puisse
        # le serialiser en ndjson sans TypeError.
        try:
            payload = prepared[0].get_json() or {}
        except Exception:
            payload = {}
        return {
            '_status': prepared[1],
            'code': prepared[1],
            'error': payload.get('error', 'Erreur de validation'),
        }
    try:
        llm_response = _call_llm_internal(prepared['llm_request'], prepared['llm_config'])
    except Exception as e:
        msg = str(e)
        import logging
        logging.warning(f"[enhance] LLM EXCEPTION: {msg!r}")
        # IMPORTANT : _do_enhance tourne dans un Thread sans contexte Flask actif.
        # On retourne des DICTS purs (pas jsonify). C'est le generator de /api/enhance
        # qui serialise en ndjson.
        if '429' in msg:
            return {'_status': 429, 'error': 'Rate limit atteint sur le serveur LLM. Attends un peu et reessaye.'}
        if 'connect' in msg.lower() or 'refused' in msg.lower():
            return {'_status': 502, 'error': f'Serveur LLM inaccessible : verifie l\'URL ({prepared["llm_config"]["base_url"]})'}
        return {'_status': 502, 'error': f'Erreur LLM: {msg}'}
    # Post-traitement passe 1 (toujours commun cloud/local)
    pass1_result = _finish_enhance_pass1(user_id, prepared, llm_response,
                                        prepared.get('clean_output_format', 'rich'))
    # Passes de validation en mode cloud : le backend les fait toutes en interne
    if prepared['validation_passes'] > 0:
        pass1_result['output'] = _run_validation_passes_internal(
            prepared, pass1_result['output'], pass1_result['debug_sections']
        )
    # IMPORTANT : retourner un dict pur, pas jsonify(...).
    # _do_enhance est appele dans un Thread separe, sans contexte Flask actif.
    # C'est le generator de /api/enhance qui serialise en json.dumps(...).
    return _build_final_result(
        pass1_result, prepared['output_format'], prepared['width'], prepared['height']
    )


# ── Sessions /api/enhance en mode client-side (LLM local) ──────────────
# En mode local, le frontend (ou un node ComfyUI) fait 2 requêtes HTTP :
#   1. POST /api/enhance/prepare   → le backend construit le payload LLM
#                                    et le stocke dans enhance_sessions
#   2. POST /api/enhance/finish    → le client envoie la reponse LLM,
#                                    le backend fait le post-traitement
# Les sessions expirent automatiquement apres 1h.

ENHANCE_SESSION_TTL = 3600  # 1 heure


def _save_enhance_session(user_id, prepared):
    """
    Persiste le contexte de generation (payload + metadata) en BDD pour
    permettre au client de le rappeler dans /api/enhance/finish.
    Retourne le session_id.
    """
    session_id = secrets.token_urlsafe(24)
    # Stocker le session_id DANS le payload aussi (pour qu'il survive au aller-retour BDD)
    prepared = dict(prepared)
    prepared['session_id'] = session_id
    # Sécurité : ne JAMAIS persister la clé API décryptée en clair dans
    # enhance_sessions. On garde preset_id (déjà présent) et on re-décrypte
    # via decrypt_api_key au chargement (_load_enhance_session).
    if isinstance(prepared.get('llm_config'), dict):
        prepared['llm_config'] = dict(prepared['llm_config'])
        prepared['llm_config'].pop('api_key', None)
    expires_at = (datetime.utcnow() + timedelta(seconds=ENHANCE_SESSION_TTL)).strftime('%Y-%m-%d %H:%M:%S')
    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO enhance_sessions (id, user_id, expires_at, state, payload_json) VALUES (?, ?, ?, 'prepared', ?)",
            (session_id, user_id, expires_at, json.dumps(prepared, ensure_ascii=False))
        )
        conn.commit()
    finally:
        conn.close()
    return session_id


def _load_enhance_session(session_id, user_id):
    """
    Recupere le contexte de generation depuis la BDD.
    Verifie que la session appartient bien a user_id et n'a pas expire.
    Retourne le dict 'prepared' ou leve une ValueError si invalide.
    """
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT payload_json, expires_at, state FROM enhance_sessions WHERE id = ? AND user_id = ?",
            (session_id, user_id)
        ).fetchone()
        if not row:
            raise ValueError('Session inconnue ou expiree')
        # Verifier expiration
        try:
            expires = datetime.strptime(row['expires_at'], '%Y-%m-%d %H:%M:%S')
            if datetime.utcnow() > expires:
                conn.execute("DELETE FROM enhance_sessions WHERE id = ?", (session_id,))
                conn.commit()
                raise ValueError('Session expiree')
        except ValueError:
            raise  # propager notre propre erreur
        payload = json.loads(row['payload_json'])
        # Re-décrypter la clé API au chargement (jamais persistée en clair).
        _rehydrate_llm_config(conn, payload)
        return payload
    finally:
        conn.close()


def _rehydrate_llm_config(conn, prepared):
    """Re-injecte la clé API décryptée dans llm_config d'une session chargée.

    La clé n'est jamais persistée en clair dans enhance_sessions : on stocke
    preset_id et on re-décrypte ici au moment de l'utilisation (finish / passes
    de validation). Si la clé est déjà présente (mode cloud, pas de session),
    on ne fait rien.
    """
    preset_id = prepared.get('preset_id')
    llm_config = prepared.get('llm_config')
    if not preset_id or not isinstance(llm_config, dict):
        return
    if llm_config.get('api_key'):
        return  # déjà présent
    # La clé vit sur le FOURNISSEUR du modèle (llm_providers), jamais sur le
    # modèle lui-même : on la relit via le modèle (legacy_preset_id accepté).
    api_key = llm_store.api_key_for_model(conn, preset_id)
    if api_key:
        llm_config['api_key'] = api_key


def _delete_enhance_session(session_id):
    """Supprime une session apres utilisation (cleanup)."""
    conn = get_db()
    try:
        conn.execute("DELETE FROM enhance_sessions WHERE id = ?", (session_id,))
        conn.commit()
    finally:
        conn.close()


def _update_enhance_session(session_id, user_id, updates):
    """
    Met a jour le payload_json d'une session en fusionnant 'updates' dans le dict existant.
    Utilise pour sauvegarder le state au fur et a mesure des passes de validation.
    Leve ValueError si la session est introuvable ou expiree.
    """
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT payload_json, expires_at FROM enhance_sessions WHERE id = ? AND user_id = ?",
            (session_id, user_id)
        ).fetchone()
        if not row:
            raise ValueError('Session inconnue ou expiree')
        try:
            expires = datetime.strptime(row['expires_at'], '%Y-%m-%d %H:%M:%S')
            if datetime.utcnow() > expires:
                conn.execute("DELETE FROM enhance_sessions WHERE id = ?", (session_id,))
                conn.commit()
                raise ValueError('Session expiree')
        except ValueError:
            raise
        payload = json.loads(row['payload_json'])
        payload.update(updates)  # fusion
        # Update DB
        conn.execute(
            "UPDATE enhance_sessions SET payload_json = ?, state = ? WHERE id = ?",
            (json.dumps(payload, ensure_ascii=False), updates.get('state', 'in_progress'), session_id)
        )
        conn.commit()
        return payload
    finally:
        conn.close()


def _validate_enhance_inputs(data):
    """Valide et normalise les entrees brutes de la requete /api/enhance.

    Resout template_id (avec l'alias legacy `prompt_type`) et extrait tous les
    scalaires utiles depuis le corps de la requete.

    Args:
        data (dict): corps JSON de la requete.

    Returns:
        tuple: (template_id:int, scalars:dict) si OK, sinon (jsonify, status)
            en cas d'erreur de validation. `scalars` contient les cles :
            preset_id, text, style_id, style_text, special_instructions,
            ep_elements, random_count, width, height.
    """
    template_id = data.get('template_id')
    # Accepter aussi 'prompt_type' comme ancien alias le temps de la transition
    if not template_id and data.get('prompt_type'):
        with contextlib.suppress(ValueError, TypeError):
            template_id = int(data.get('prompt_type'))
    if not template_id:
        return jsonify({'error': 'template_id requis'}), 400
    try:
        template_id = int(template_id)
    except (ValueError, TypeError):
        return jsonify({'error': 'template_id invalide'}), 400

    scalars = {
        'preset_id': data.get('preset_id'),
        'text': data.get('text', '').strip(),
        'style_id': data.get('style_id'),
        'style_text': data.get('style_text', '').strip(),
        'special_instructions': data.get('special_instructions', '').strip(),
        'ep_elements': data.get('ep_elements', []),
        'random_count': int(data.get('random_count', 0)),
        'width': int(data.get('width') or 0),
        'height': int(data.get('height') or 0),
        'output_format': data.get('output_format', 'rich'),
        'image_base64': data.get('image_base64', ''),
    }
    return template_id, scalars


def _resolve_template(conn, template_id, user_id, text, preset_id):
    """Charge le template selectionne depuis la BDD et journalise la requete.

    Args:
        conn: connexion sqlite3 active.
        template_id (int): identifiant du template a charger.
        user_id (int): utilisateur courant (pour le filtre de visibilite).
        text (str): texte saisi (uniquement pour le log de diagnostic).
        preset_id: identifiant du preset demande (uniquement pour le log).

    Returns:
        dict: {output_format, system_prompt, name, examples} si OK, sinon
        (jsonify, status) si le template est introuvable ou inaccessible.
    """
    template_row = conn.execute(
        "SELECT id, name, output_format, system_prompt, examples FROM prompt_templates WHERE id = ? AND (is_public = 1 OR is_default = 1 OR user_id = ?)",
        (template_id, user_id)
    ).fetchone()
    if not template_row:
        return jsonify({'error': f"Template {template_id} introuvable ou inaccessible."}), 404
    output_format = template_row['output_format'] or 'text'
    template_system_prompt = template_row['system_prompt'] or ''
    template_name = template_row['name'] or ''
    try:
        template_examples = json.loads(template_row['examples']) if template_row['examples'] else []
    except Exception:
        logging.exception("enhance: template examples JSON parse failed")
        template_examples = []

    logging.warning(f"[enhance] REQUEST user={user_id} preset_id={preset_id} template_id={template_id} name='{template_name}' output_format='{output_format}' text_len={len(text)}")

    return {
        'output_format': output_format,
        'system_prompt': template_system_prompt,
        'name': template_name,
        'examples': template_examples,
    }


def _resolve_style(conn, style_id, style_text):
    """Resout le style et le negative_prompt depuis la BDD si style_id fourni.

    Si `style_text` est deja fourni dans la requete, il est preserve tel quel ;
    sinon on le recupere depuis la BDD.

    Args:
        conn: connexion sqlite3 active.
        style_id: identifiant du style (peut etre None/falsy).
        style_text (str): texte de style fourni dans la requete (peut etre '').

    Returns:
        tuple: (style_text:str, negative_prompt:str).
    """
    negative_prompt = ''
    if style_id:
        row = conn.execute("SELECT style_text, negative_prompt FROM styles WHERE id = ?", (style_id,)).fetchone()
        if row:
            if not style_text:
                style_text = row['style_text'] or ''
            negative_prompt = row['negative_prompt'] or ''
    return style_text, negative_prompt


def _resolve_ep_filter_keyword(cur, user_id, elem):
    """Resout un mot-cle EP depuis un filtre (type 'filter').

    Recupere les keyword_ids lies au filtre via filter_cache, puis pioche un
    mot-cle au hasard parmi eux.

    C4 : le filtre n'est utilise QUE s'il appartient a l'utilisateur courant
    (user_id = ?) ou est public (is_public = 1). Sinon, on ignore silencieusement
    l'element (aucun nom/mot-cle renvoye).

    IMPORTANT : ``user_id`` est RECU en parametre, jamais lu depuis le contexte
    Flask. Cette fonction s'execute aussi dans le thread ``worker`` de
    ``/api/enhance`` (aucun contexte requete/application) : appeler
    ``_get_current_user_id()`` (qui lit ``flask.g``) y leverait
    ``RuntimeError: Working outside of application context``.

    Args:
        cur: curseur sqlite3 reutilisable.
        user_id (int|str): utilisateur courant, fourni par l'appelant.
        elem (dict): element EP de type 'filter' (doit contenir 'id').

    Returns:
        str|None: un mot-cle choisi au hasard, ou None si aucun trouve ou non autorise.
    """
    row = cur.execute(
        "SELECT user_id, is_public FROM saved_filters WHERE id = ?",
        (elem['id'],)
    ).fetchone()
    if not row:
        return None
    if not (row['user_id'] == user_id or row['is_public']):
        return None
    cur.execute("SELECT keyword_id FROM filter_cache WHERE filter_id = ?", (elem['id'],))
    kids = [r[0] for r in cur.fetchall()]
    if not kids:
        return None
    cur.execute("SELECT keyword FROM keywords WHERE id IN (" + ','.join('?' for _ in kids) + ")", kids)
    kws = [r[0] for r in cur.fetchall()]
    if kws:
        return random.choice(kws)
    return None


def _resolve_ep_semantic_keyword(cur, user_id, elem):
    """Resout un mot-cle EP par recherche semantique (type 'text').

    Calcule l'embedding du texte, cherche les keywords similaires (seuil 0.45),
    garde le top 5 et en pioche un au hasard.

    Args:
        cur: curseur sqlite3 reutilisable.
        user_id (int): utilisateur courant (pour le filtre de confidentialite).
        elem (dict): element EP de type 'text' (doit contenir 'text').

    Returns:
        str|None: un mot-cle choisi au hasard, ou None si aucun match.
    """
    try:
        qv = generate_embedding(elem['text'])
        ep_privacy_where, ep_privacy_params = _privacy_filter(user_id)
        cur.execute(f"SELECT k.keyword, ke.embedding FROM keywords k JOIN keyword_embeddings ke ON ke.keyword_id = k.id WHERE {ep_privacy_where}", ep_privacy_params)
        rows = cur.fetchall()
        scored = []
        qv_norm = vector_norm(qv)  # norme de la requete : calculee une fois
        for r in rows:
            vec = json.loads(r['embedding']) if r['embedding'] else None
            if vec:
                s = cosine_similarity_normed(qv, qv_norm, vec, vector_norm(vec))
                if s >= 0.45:
                    scored.append((r['keyword'], s))
        scored.sort(key=lambda x: x[1], reverse=True)
        top5 = [k for k, _ in scored[:5]]
        if top5:
            return random.choice(top5)
    except Exception:
        logging.exception("enhance: semantic EP lookup failed")
    return None


def _resolve_ep_keywords(conn, user_id, ep_elements):
    """Resout les mots-cles EP depuis les filtres ou la recherche semantique.

    Pour chaque element EP, dans l'ordre original :
    - type 'filter' : pioche un mot-cle parmi ceux du filtre (filter_cache).
    - type 'text'  : utilise le texte original (recherche semantique en fallback).

    Retourne une liste ordonnee de tous les resultats, dans le meme ordre
    que les ep_elements d'origine.

    Args:
        conn: connexion sqlite3 active.
        user_id (int): utilisateur courant (pour le filtre de confidentialite).
        ep_elements (list): elements EP [{type, id?, text?}, ...].

    Returns:
        list[str]: ordered_ep_results (liste ordonnee des resultats),
                   ou [] si aucun.
    """
    ordered_ep_results = []
    if ep_elements:
        cur = conn.cursor()
        for elem in ep_elements:
            if elem.get('type') == 'filter' and elem.get('id'):
                kw = _resolve_ep_filter_keyword(cur, user_id, elem)
                hint = elem.get('hint', '').strip()
                if kw:
                    if hint:
                        ordered_ep_results.append(f"{hint}: {kw}")
                    else:
                        ordered_ep_results.append(kw)
            elif elem.get('type') == 'text' and elem.get('text'):
                # Utiliser le texte original comme resolution.
                # Le hint optionnel est un prefixe (aucun « : » si vide),
                # exactement comme pour les filtres.
                hint = elem.get('hint', '').strip()
                text_val = elem['text'].strip()
                if hint:
                    ordered_ep_results.append(f"{hint}: {text_val}")
                else:
                    ordered_ep_results.append(text_val)
    return ordered_ep_results


def _collect_used_sections(cur, text, ordered_ep_results):
    """Determine les sections de keywords deja utilisees dans le texte et l'EP.

    Tokenise le texte combine (split sur espaces/virgules), garde les tokens de
    longueur >= 3, et recupere leurs section_id depuis la BDD.

    Args:
        cur: curseur sqlite3 reutilisable.
        text (str): texte saisi.
        ordered_ep_results (list): liste ordonnee des resultats EP.

    Returns:
        set: ensemble des section_id deja utilises (vide si aucun token).
    """
    ep_text_flat = ', '.join(ordered_ep_results) if ordered_ep_results else ''
    all_kw_text = (text + ' ' + ep_text_flat).lower()
    existing = []
    for kw in all_kw_text.replace(',', ' ').split():
        kw = kw.strip()
        if len(kw) >= 3:
            existing.append(kw)
    if not existing:
        return set()
    placeholders = ','.join('?' for _ in existing)
    # SAFE: placeholders are parameterized '?' marks from a fixed-length list, not user input
    cur.execute(f"SELECT DISTINCT section_id FROM keywords WHERE LOWER(keyword) IN ({placeholders})", existing)
    return {r[0] for r in cur.fetchall() if r[0]}


def _resolve_random_keywords(conn, text, ordered_ep_results, random_count):
    """Pioche des mots-cles aleatoires depuis des sections non encore utilisees.

    Les sections deja presentes dans `text` + `ordered_ep_results` sont exclues
    pour eviter les doublons. La requete SQL utilise des placeholders parametres
    (sure).

    Args:
        conn: connexion sqlite3 active.
        text (str): texte saisi.
        ordered_ep_results (list): liste ordonnee des resultats EP.
        random_count (int): nombre de mots-cles a piocher.

    Returns:
        str: rand_text (mots-cles separes par ', '), ou '' si aucun/demande nulle.
    """
    if random_count <= 0:
        return ''
    cur = conn.cursor()
    used_sections = _collect_used_sections(cur, text, ordered_ep_results)
    # Piocher des keywords depuis des sections inutilisees
    if used_sections:
        ph = ','.join('?' for _ in used_sections)
        cur.execute(f"SELECT keyword FROM keywords WHERE (section_id NOT IN ({ph}) OR section_id IS NULL) AND privacy_status = 'public' ORDER BY RANDOM() LIMIT ?", list(used_sections) + [random_count])
    else:
        cur.execute("SELECT keyword FROM keywords WHERE privacy_status = 'public' ORDER BY RANDOM() LIMIT ?", (random_count,))
    rand_keywords = [r[0] for r in cur.fetchall()]
    return ', '.join(rand_keywords) if rand_keywords else ''


def _format_image_dimensions(width, height):
    """Formate la ligne de dimensions image avec le ratio reduit.

    Args:
        width (int): largeur (doit etre > 0).
        height (int): hauteur (doit etre > 0).

    Returns:
        str: chaine "IMAGE DIMENSIONS: ... (aspect ratio: w:h)".
    """
    from math import gcd
    g = gcd(width, height)
    return f"IMAGE DIMENSIONS: {width}x{height} pixels (aspect ratio: {width//g}:{height//g})"


def _format_named_elements(ep_elements):
    """Formate la liste des elements EP nommes a placer dans la scene.

    Args:
        ep_elements (list): elements EP (on extrait ceux de type 'text').

    Returns:
        str|None: bloc "ELEMENTS TO PLACE IN THE SCENE: ..." ou None si aucun.
    """
    named_elems = [e.get('text', '').strip() for e in ep_elements
                   if e.get('type') == 'text' and e.get('text', '').strip()]
    if not named_elems:
        return None
    elems_str = '\n'.join(f"  {i+1}. {desc}" for i, desc in enumerate(named_elems))
    return f"ELEMENTS TO PLACE IN THE SCENE:\n{elems_str}"


def _build_merged_text(text, ordered_ep_results, rand_text, style_text):
    """Construit le prompt utilisateur fusionne.

    Concatene dans l'ordre : texte (base_prompt), EP (dans l'ordre original),
    random, style (texte brut, sans prefixe).

    Args:
        text (str): texte saisi (base_prompt + elements deja fusionnes par le node).
        ordered_ep_results (list): liste ordonnee des resultats EP (filtres + textes).
        rand_text (str): mots-cles aleatoires.
        style_text (str): texte du style (brut, sans prefixe).

    Returns:
        str: merged_text si non vide, sinon (jsonify, status) si aucun contenu.
    """
    merged_parts = []
    if text:
        merged_parts.append(text)
    ep_text_joined = ', '.join(ordered_ep_results) if ordered_ep_results else ''
    if ep_text_joined:
        merged_parts.append(ep_text_joined)
    if rand_text:
        merged_parts.append(rand_text)
    if style_text:
        merged_parts.append(style_text)
    merged_text = '\n\n'.join(merged_parts)
    if not merged_text.strip():
        return jsonify({'error': 'Aucun contenu a generer'}), 400
    return merged_text


def _resolve_preset(conn, preset_id, user_id):
    """Resout le modele LLM a utiliser (par id ou fallback personnel/global).

    Lecture des tables ISSUES DU SPLIT : ``llm_models`` JOIN ``llm_providers``
    (plus aucune lecture de ``ai_presets``). Une ligne ``ai_presets`` ecrite
    hors API est d'abord promulgee par ``sync_legacy_presets``.

    Double garde de propriete : le modele ET son fournisseur doivent etre
    visibles de l'utilisateur courant — un modele personnel rattache au
    fournisseur d'autrui est traite comme inexistant (pas d'enumeration d'ids).

    Args:
        conn: connexion sqlite3 active.
        preset_id: identifiant du preset/modele demande (peut etre None/falsy).
        user_id (str): utilisateur courant.

    Returns:
        dict (modele + fournisseur joints, cle chiffree incluse) si OK, sinon
        (jsonify, status) si aucun modele disponible.
    """
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    preset = None
    if preset_id:
        # C5 : propriete obligatoire — modele personnel ou global uniquement
        preset = llm_store.get_model(conn, preset_id, user_id)
    if not preset:
        # Fallback : premier modele personnel ou global dispo
        preset = llm_store.resolve_default_model(conn, user_id)
    if not preset:
        return jsonify({'error': 'Aucun preset IA configure. Cree un preset dans la configuration.'}), 400
    return preset


# Role fixe approuve — identique dans le node ComfyUI et le backend
_FIXED_ROLE = (
    "You are an expert prompt engineer for image generation.\n"
    "Your task is to enhance and expand the user's prompt.\n"
    "Preserve the style provided in the user message. Remove duplicates.\n"
    "Follow the format rules provided.\n"
    "Output only the enhanced prompt — no explanations, no comments."
)


def _build_system_prompt(template_system_prompt, template_examples, special_instructions, template_id):
    """Construit le prompt systeme unifie.

    Ordre d'injection : (1) role fixe, (2) instructions du template,
    (3) exemples, (4) instructions speciales.

    Args:
        template_system_prompt (str): system_prompt du template.
        template_examples (list): exemples du template.
        special_instructions (str): instructions speciales (peut etre '').
        template_id (int): identifiant du template (pour le message d'erreur).

    Returns:
        str: system_prompt si OK, sinon (jsonify, status) si le template n'a pas
        de system_prompt.
    """
    system_parts = []

    # 1) ROLE FIXE — toujours en haut
    system_parts.append(_FIXED_ROLE)

    # 2) INSTRUCTIONS — system_prompt du template (doc, schema, tips, output format)
    if template_system_prompt and template_system_prompt.strip():
        system_parts.append(template_system_prompt.strip())
    else:
        return jsonify({'error': f"Aucun template trouve pour template_id={template_id}. Cree un template dans l'onglet Templates."}), 400

    # 3) EXAMPLES — injectes depuis le champ examples du template
    if template_examples:
        ex_list = '\n'.join(f'- {ex}' for ex in template_examples)
        system_parts.append(
            "## Examples\n"
            "Here are well-structured examples for reference — study them but do NOT copy verbatim:\n"
            f"{ex_list}"
        )

    # 4) Instructions speciales (toujours en dernier)
    if special_instructions:
        system_parts.append(f"Additional instructions: {special_instructions}")

    return '\n\n'.join(system_parts)


def _resolve_validation_template(conn, validation_passes, validation_template_id):
    """Charge le template de validation optionnel (Ideogram 4 passe 2+).

    Si `validation_template_id` est fourni (et que validation_passes > 0), on
    utilise son system_prompt et ses exemples ; sinon on garde le comportement
    hardcode par defaut (chaines vides).

    Args:
        conn: connexion sqlite3 active.
        validation_passes (int): nombre de passes de validation.
        validation_template_id: identifiant du template de validation (peut
            etre None/falsy).

    Returns:
        tuple: (validation_system_prompt:str, validation_examples:list).
    """
    validation_system_prompt = ''
    validation_examples = []
    if validation_passes > 0 and validation_template_id:
        val_row = conn.execute(
            "SELECT system_prompt, examples FROM prompt_templates WHERE id = ?",
            (int(validation_template_id),)
        ).fetchone()
        if val_row:
            validation_system_prompt = val_row['system_prompt'] or ''
            try:
                validation_examples = json.loads(val_row['examples']) if val_row['examples'] else []
            except Exception:
                logging.exception("enhance: validation examples JSON parse failed")
                validation_examples = []
    return validation_system_prompt, validation_examples


def _build_prepared_result(preset, user_id, template_id, template_name, output_format,
                            width, height, style_text, style_id, negative_prompt,
                            merged_text, model, llm_request, llm_config,
                            validation_passes, validation_template_id,
                            validation_system_prompt, validation_examples,
                            debug_sections, clean_output_format='rich'):
    """Assemble le dict final contenant le payload LLM et les metadata.

    Ce dict est consomme par _finish_enhance et les routes /api/enhance/*. En
    mode cloud, session_id reste None (pas de session persistante).

    Args:
        preset: Row sqlite3 du preset resolu.
        user_id (int): utilisateur courant.
        template_id (int): identifiant du template utilise.
        template_name (str): nom du template.
        output_format (str): format de sortie du template.
        width (int): largeur image.
        height (int): hauteur image.
        style_text (str): texte du style.
        style_id: identifiant du style (peut etre None).
        negative_prompt (str): negative prompt.
        merged_text (str): prompt utilisateur fusionne.
        model (str): modele LLM du preset.
        llm_request (dict): payload OpenAI (/chat/completions).
        llm_config (dict): config de connexion LLM (base_url, api_key, model).
        validation_passes (int): nombre de passes de validation.
        validation_template_id: identifiant du template de validation.
        validation_system_prompt (str): system_prompt de validation.
        validation_examples (list): exemples de validation.
        debug_sections (list): sections de debug collectees.

    Returns:
        dict: contexte de generation pret pour _finish_enhance.
    """
    return {
        # Identifiant unique de cette session de generation.
        # En mode local (client-side), le caller doit conserver ce session_id
        # pour le rappeler dans /api/enhance/finish.
        'session_id': None,  # pas de session persistante en mode cloud (un seul appel HTTP)
        'llm_request': llm_request,
        'llm_config': llm_config,
        # Metadata necessaires a _finish_enhance (tout ce qui n'est pas dans le payload LLM)
        'user_id': user_id,
        'preset_id': preset['id'],
        'preset_name': preset['name'],
        'is_global': preset['is_global'],
        # Indique si le preset est marque client-side (= appel LLM deleste au client).
        # Utilise par /api/enhance/prepare pour decider du routage.
        'is_client_side': bool(_row_get(preset, 'is_client_side', 0)),
        'template_id': template_id,
        'template_name': template_name,
        'output_format': output_format,
        'width': width,
        'height': height,
        'style_text': style_text,
        'style_id': style_id,
        'negative_prompt': negative_prompt,
        'merged_text': merged_text,
        'model': model,
        'validation_passes': validation_passes,
        'validation_template_id': validation_template_id,
        'validation_system_prompt': validation_system_prompt,
        'validation_examples': validation_examples,
        'debug_sections': debug_sections,
        'clean_output_format': clean_output_format,
    }


# Cache du contexte modèle (process backend séparé du node ComfyUI).
_model_context_cache = {}  # key: (base_url, model) -> (context_length, fetched_at)


def _get_model_context(base_url, api_key, model, cache_ttl=3600):
    """Interroge l'API pour récupérer la fenêtre de contexte du modèle.
    Retourne un int (tokens) ou 0 si indisponible. Cache par (base_url, model).

    Les appels sortants passent par la MÊME politique anti-SSRF que les routes
    presets (``_validate_llm_base_url`` + ``_safe_llm_get``/``_safe_llm_post``) :
    hôte privé refusé sans opt-in ``AIH_ALLOW_PRIVATE_LLM_HOSTS``, https requis
    sauf ``AIH_ALLOW_HTTP_LLM=1``, anti DNS-rebinding, redirections revalidées.
    Une URL refusée ne déclenche AUCUNE requête réseau (retour 0).
    """
    import time as _time

    key = (base_url, model)
    now = _time.time()
    cached = _model_context_cache.get(key)
    if cached and now - cached[1] < cache_ttl:
        return cached[0]
    ctx = 0
    base = (base_url or "").rstrip("/")
    is_ollama = "ollama" in base.lower() or ":1143" in base
    native_base = base[:-3] if base.endswith("/v1") else base
    probe_url = f"{native_base}/api/show" if is_ollama else f"{base}/models"

    # Garde anti-SSRF AVANT tout appel réseau : une cible refusée ne doit
    # jamais générer de requête (mêmes règles + opt-in que les routes presets).
    err = _validate_llm_base_url(probe_url)
    if err:
        logging.warning("[enhance] Détection contexte refusée (%s) : %s. %s",
                        base, err, LLM_URL_OPTIN_HINT)
        return 0

    try:
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        if is_ollama:
            resp = _safe_llm_post(probe_url, {"model": model}, headers=headers)
            if resp.ok:
                info = resp.json().get("model_info", {})
                for k, v in info.items():
                    if "context_length" in k:
                        ctx = int(v)
                        break
        else:
            resp = _safe_llm_get(probe_url, headers=headers)
            if resp.ok:
                data = resp.json()
                models = data.get("data", []) if isinstance(data, dict) else []
                for m in models:
                    if m.get("id") == model:
                        for k in ("context_length", "max_model_len", "context_window", "max_context_length"):
                            if m.get(k):
                                ctx = int(m[k])
                                break
                        break
    except ValueError:
        # Refus anti-SSRF pendant la sonde (ex : redirection vers un hôte privé) :
        # aucune requête vers la cible refusée, fenêtre indisponible.
        logging.warning("[enhance] Détection contexte refusée en cours de sonde (%s)", base)
        ctx = 0
    except Exception:
        ctx = 0
    if ctx > 0:
        _model_context_cache[key] = (ctx, now)
    return ctx


# ── Fenêtre de contexte par famille de modèle ────────────────────────
# Minimum CONSERVATEUR documenté par famille. Matching par sous-chaîne,
# premier match gagnant → les clés les plus spécifiques d'abord
# ('gpt-4o' AVANT 'gpt-4', sinon 'gpt-4o' tomberait dans la clé 'gpt-4').
#
# NOTE : cette table module-level remplace la table inline périmée de
# keywords_llm_process ('deepseek': 4096, 'gpt-4': 8192, 'claude': 100000, …)
# qui affichait une fenêtre fausse (ex. DeepSeek affiché 4096 au lieu de 64K).
# Elle est partagée avec POST /api/presets/<id>/detect-context (routes/presets.py).
#
# Sources : doc officielle de chaque fournisseur (plateforme OpenAI « models »,
# api-docs.deepseek.com, docs.anthropic.com, model cards Meta/Alibaba/Mistral/
# Google/Cohere). Une valeur non vérifiable est gardée au plus bas et signalée
# en commentaire ; les exceptions les plus basses connues sont listées.
_MODEL_FAMILY_CONTEXT = {
    # OpenAI — platform.openai.com/docs/models (context window) :
    'gpt-4.1': 1047576,     # gpt-4.1 / mini / nano : 1 047 576 (doc OpenAI)
    'gpt-4o': 128000,       # gpt-4o, gpt-4o-mini : 128 000 (doc OpenAI)
    'gpt-4-turbo': 128000,  # gpt-4-turbo / -preview : 128 000 (doc OpenAI)
    'gpt-4': 8192,          # gpt-4 (legacy 0613) : 8 192 (doc OpenAI)
    'gpt-3.5': 16384,       # gpt-3.5-turbo : 16 385 → arrondi conservateur 16 384
                            #   (variante legacy 0301/instruct = 4 096, plus basse)
    # DeepSeek — api-docs.deepseek.com (models) :
    'deepseek': 65536,      # deepseek-chat / reasoner (V3, R1) : 64K = 65 536
    # Anthropic — docs.anthropic.com (models overview) :
    'claude': 200000,       # Claude 3 / 3.5 / 4 : 200K (Claude 2.0/Instant = 100K, plus bas)
    # Alibaba — model cards Qwen2.5 / Qwen3 (context length) :
    'qwen': 131072,         # Qwen2.5/Qwen3 mainstream (≥7B) : 128K = 131 072
                            #   (variantes ≤3B et qwen-max DashScope = 32K, plus basses)
    # Meta — model cards Llama :
    'llama': 8192,          # Llama 3 : 8 192 (Llama 2 = 4 096, plus bas ;
                            #   Llama 3.1+ = 131 072 → sous-estimation, sens sûr)
    # Mistral AI — docs.mistral.ai (models) :
    'mistral': 32768,       # mistral-small/medium : 32K (Mistral-7B v0.1 = 8 192, plus bas)
    'mixtral': 32768,       # Mixtral-8x7B : 32 768 (model card Mistral)
    # Google — ai.google.dev/gemma (model cards) :
    'gemma': 8192,          # Gemma 1/2 : 8 192 (Gemma 3 = 131 072 → sous-estimation, sens sûr)
    # Cohere — docs.cohere.com :
    'command': 4096,        # Command (legacy) : 4 096 (command-r = 131 072 → sens sûr)
}


def guess_family_context(model):
    """Fenêtre de contexte conservatrice par famille de modèle.

    Args:
        model: nom du modèle (ex. 'deepseek-chat', 'gpt-4o-2024-11-20').

    Returns:
        tuple: (context_length:int|None, family_key:str|None).
        (None, None) si aucune famille connue → l'appelant doit rester
        explicite ('unknown') : JAMAIS de valeur inventée.
    """
    name = (model or '').lower()
    for key, value in _MODEL_FAMILY_CONTEXT.items():
        if key in name:
            return value, key
    return None, None


def _prepare_enhance(user_id, data):
    """
    Construit le payload LLM a partir des params de la requete.
    Retourne un dict {session_id, llm_request, llm_config, debug_sections, ...}
    ou un tuple (jsonify, status) en cas d'erreur.

    Le payload est le format OpenAI standard envoye a /chat/completions.
    Les metadata (preset, template_id, merged_text, etc.) sont stockees
    dans le dict pour etre reutilisees par _finish_enhance.

    Cette fonction orchestre des sous-fonctions specialisees (validation des
    entrees, resolution du template/style/EP/preset, construction des prompts).
    """
    # 1. Valider et normaliser les entrees brutes
    inputs = _validate_enhance_inputs(data)
    # _validate_enhance_inputs returns (template_id, scalars) on success (a tuple)
    # or (jsonify, status_int) on error (also a tuple). Distinguish by checking
    # if the second element is an int (error status code) vs a dict (scalars).
    if isinstance(inputs, tuple) and isinstance(inputs[1], int):
        return inputs
    template_id, scalars = inputs
    text = scalars['text']
    style_id = scalars['style_id']
    style_text = scalars['style_text']
    special_instructions = scalars['special_instructions']
    ep_elements = scalars['ep_elements']
    random_count = scalars['random_count']
    width = scalars['width']
    height = scalars['height']
    preset_id = scalars['preset_id']
    output_format_clean = scalars['output_format']
    image_base64 = scalars['image_base64']

    # Debug : collecter les etapes pour le markdown de debug
    debug_sections = []

    # ── Une seule connexion DB pour toute la fonction (try/finally) ──
    conn = get_db()
    try:
        # 2. Resoudre le template selectionne
        template = _resolve_template(conn, template_id, user_id, text, preset_id)
        if isinstance(template, tuple):  # erreur (jsonify, status)
            return template
        output_format = template['output_format']
        template_system_prompt = template['system_prompt']
        template_name = template['name']
        template_examples = template['examples']

        # 3. Resoudre le style si style_id fourni
        style_text, negative_prompt = _resolve_style(conn, style_id, style_text)

        # 4. Resoudre les elements EP (liste ordonnee)
        ordered_ep_results = _resolve_ep_keywords(conn, user_id, ep_elements)

        # 5. Random elements : piocher depuis sections non encore utilisees
        rand_text = _resolve_random_keywords(conn, text, ordered_ep_results, random_count)

        # 6. Construction de l'entree utilisateur (genérique)
        merged = _build_merged_text(text, ordered_ep_results, rand_text, style_text)
        if isinstance(merged, tuple):  # erreur (jsonify, status)
            return merged
        merged_text = merged

        # 7. Recuperer le preset (meme connexion DB)
        preset = _resolve_preset(conn, preset_id, user_id)
        if isinstance(preset, tuple):  # erreur (jsonify, status)
            return preset
        api_key = decrypt_api_key(preset['api_key_encrypted'])
        base_url = preset['base_url'].rstrip('/')
        model = preset['model']
        # Trace du preset utilise — SANS l'URL ni aucun element de la cle
        # (base_url et la longueur de cle ne doivent pas atterrir dans les logs).
        logging.info(f"[enhance] user={user_id} preset_id={preset['id']} name='{preset['name']}' is_global={preset['is_global']} model='{model}' api_key_set={bool(api_key)}")
        # Construire le prompt systeme a partir du template selectionne
        logging.warning(f"[enhance] template_id={template_id} name='{template_name}' output_format='{output_format}' found={'yes' if template_system_prompt else 'no'} sys_len={len(template_system_prompt)}")

        # 8. Construire le prompt systeme
        sys_prompt = _build_system_prompt(template_system_prompt,
                                          template_examples, special_instructions,
                                          template_id)
        if isinstance(sys_prompt, tuple):  # erreur (jsonify, status)
            return sys_prompt
        system_prompt = sys_prompt

        # 9. Construire le payload LLM (format OpenAI standard pour /chat/completions)
        # NOTE: 'repeat_penalty' est un paramètre spécifique à Ollama/llama.cpp, NON
        # supporté par les APIs compatible OpenAI (DeepSeek, OpenAI, etc.).
        # Il provoque un 400 Bad Request → on ne l'envoie pas.
        # 'frequency_penalty' (0.0–2.0) et 'temperature' sont standard OpenAI.
        #
        # ATTENTION: certains endpoints (Ollama ancien, certains proxies) ne supportent
        # pas frequency_penalty et renvoient 400. On ne l'envoie QUE pour les APIs cloud
        # connues (DeepSeek, OpenAI, etc.), pas pour les serveurs locaux.
        is_local_llm = any(h in base_url.lower() for h in ['localhost', '127.0.0.1', '0.0.0.0'])
        # ── Construire le message user : multipart si image_base64 fourni ──
        # Format OpenAI objet {'url': ...} pour TOUS les providers.
        if image_base64:
            user_content = [
                {'type': 'text', 'text': merged_text + "\n\n[An image is provided as visual reference. Incorporate relevant visual elements from the image into the enhanced prompt.]"},
                {'type': 'image_url', 'image_url': {'url': f'data:image/png;base64,{image_base64}'}},
            ]
        else:
            user_content = merged_text
        llm_request = {
            'model': model,
            'messages': [
                {'role': 'system', 'content': system_prompt},
                {'role': 'user', 'content': user_content}
            ],
            'temperature': 0.3,
        }
        if not is_local_llm:
            # frequency_penalty uniquement pour les APIs cloud compatibles OpenAI
            llm_request['frequency_penalty'] = 0.5

        # num_ctx (taille de la fenêtre de contexte) — paramètre SPÉCIFIQUE Ollama.
        # Ne PAS l'envoyer aux APIs OpenAI / DeepSeek / LM Studio (400 Bad Request).
        # Contrairement à max_tokens (limite de réponse), num_ctx définit la taille
        # totale du contexte (ex: image 2MP ≈ 75K tokens vision) pour que Ollama
        # utilise le contexte complet du modèle au lieu de son petit défaut (8K-32K).
        #
        # Règle :
        #   - data['num_ctx'] > 0 → override utilisateur explicite
        #   - sinon (Ollama)      → auto-détection depuis /api/show avec marge de
        #                          sécurité (ctx - 512, min 4096)
        #   - sinon               → pas de num_ctx du tout
        requested_num_ctx = int(data.get('num_ctx', 0) or 0)
        num_ctx = 0
        if requested_num_ctx > 0:
            num_ctx = requested_num_ctx
        elif "ollama" in base_url.lower() or ":1143" in base_url:
            ctx = _get_model_context(base_url, api_key, model)
            if ctx > 0:
                num_ctx = max(ctx - 512, 4096)
        if num_ctx > 0 and ("ollama" in base_url.lower() or ":1143" in base_url):
            llm_request['num_ctx'] = num_ctx

        llm_config = {
            'base_url': base_url,
            'api_key': api_key,
            'model': model,
        }
        # Debug : enregistrer la passe 1
        debug_sections.append({
            'title': 'Passe 1 : Generation',
            'model': model,
            'system_prompt': system_prompt[:2000],
            'user_prompt': merged_text[:2000],
            'temperature': llm_request['temperature'],
        })

        # 10. Auto-critique : passes de validation (Ideogram 4 uniquement)
        # Pour les autres types, pas de bbox/structure a valider, on garde 0.
        validation_passes = int(data.get('validation_passes', 0))
        validation_passes = max(0, min(validation_passes, 3))  # borne 0..3
        validation_template_id = data.get('validation_template_id')
        validation_system_prompt, validation_examples = _resolve_validation_template(
            conn, validation_passes, validation_template_id
        )

        # 11. Assembler le resultat final
        return _build_prepared_result(
            preset=preset,
            user_id=user_id,
            template_id=template_id,
            template_name=template_name,
            output_format=output_format,
            width=width,
            height=height,
            style_text=style_text,
            style_id=data.get('style_id'),
            negative_prompt=negative_prompt,
            merged_text=merged_text,
            model=model,
            llm_request=llm_request,
            llm_config=llm_config,
            validation_passes=validation_passes,
            validation_template_id=validation_template_id,
            validation_system_prompt=validation_system_prompt,
            validation_examples=validation_examples,
            debug_sections=debug_sections,
            clean_output_format=output_format_clean,
        )
    finally:
        conn.close()


def _relay_tool_calls(message):
    """
    Relaie message.tool_calls au client dans la forme EXACTE attendue par l'API
    OpenAI-compatible (OpenAI, DeepSeek, ...) :
        [{id, type: 'function', function: {name, arguments}}, ...]

    Pourquoi VERBATIM et pas une forme normalisee {id, name, arguments} :
    le client (pack JS) reinjecte ce message assistant tel quel dans le tour
    suivant via `messages`. L'API exige le champ `type` et le wrapper
    `function` ; une forme normalisee est rejetee (DeepSeek renvoie 400
    "messages[i]: missing field type"). En relayant la structure du provider,
    l'echo reste conforme quel que soit le fournisseur.

    - copie defensive : le body provider n'est jamais mute ;
    - `type` absent -> 'function' (seul type supporte par l'API) ;
    - `function` absent/!dict -> entree inexploitable, ignoree.

    Retourne None si le message ne contient aucun tool_call exploitable
    (reponse texte pure) — permet un test `if tool_calls:` sans ambiguite.
    """
    raw = message.get('tool_calls') if isinstance(message, dict) else None
    if not raw or not isinstance(raw, list):
        return None
    relayed = []
    for tc in raw:
        if not isinstance(tc, dict):
            continue
        fn = tc.get('function')
        if not isinstance(fn, dict):
            continue
        entry = dict(tc)              # copie defensive (id, index, ... preserves)
        entry['type'] = tc.get('type') or 'function'
        entry['function'] = dict(fn)  # copie defensive du wrapper function
        relayed.append(entry)
    return relayed or None


def _call_llm_internal(llm_request, llm_config):
    """
    Helper: fait l'appel LLM via requests (avec retry logic Ollama Cloud).
    Leve une exception en cas d'erreur — l'appelant decide du code HTTP.
    Retourne le dict de reponse OpenAI ({choices: [{message: {content: ...}}], ...}).

    Tool-calling : si le modele repond par des appels d'outils (message.tool_calls,
    content souvent null), le tour est transmis IMMEDIATEMENT (pas de retry — un
    tour d'outil n'est pas une reponse vide ratee) et le dict retourne porte en plus
    une cle 'tool_calls' = [{id, type, function:{name, arguments}}] (forme provider
    VERBATIM, reinjectable telle quelle par le client) qui permet de distinguer
    reponse texte vs reponse tool_calls. Les reponses texte sont retournees a
    l'identique (aucune cle ajoutee).
    """
    import logging
    import time

    import requests
    base_url = llm_config['base_url']
    api_key = llm_config.get('api_key', '')
    headers = {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key}'} if api_key else {'Content-Type': 'application/json'}

    # ── Construire l'URL complete ──────────────────────────────────────
    # DeepSeek: base_url peut etre "https://api.deepseek.com" ou "https://api.deepseek.com/v1"
    # Dans les deux cas, l'endpoint est /chat/completions.
    # (DeepSeek supporte les deux formes, avec ou sans /v1/)
    url = f'{base_url}/chat/completions'

    # ── Log diagnostique : payload complet (sans API key) ───────────────
    # On clone le payload pour le log sans risque de modification
    safe_payload = dict(llm_request.items())
    logging.warning(
        f"[enhance] LLM CALL url={url!r} "
        f"model={llm_request.get('model')!r} "
        f"payload_keys={list(llm_request.keys())} "
        f"temperature={llm_request.get('temperature')} "
        f"frequency_penalty={llm_request.get('frequency_penalty')} "
        f"max_tokens={llm_request.get('max_tokens')} "
        f"messages_count={len(llm_request.get('messages', []))} "
        f"has_api_key={bool(api_key)} "
        f"headers={ {k: ('***' if k.lower() == 'authorization' else v) for k, v in headers.items()} }"
    )
    logging.warning(f"[enhance] LLM PAYLOAD (sans api_key): {json.dumps(safe_payload, ensure_ascii=False, default=str)[:2000]}")

    def _do_request():
        """Effectue la requete et leve une exception detaillee en cas d'erreur HTTP."""
        resp = requests.post(url, headers=headers, json=llm_request, timeout=(10, 180))
        if not resp.ok:
            # Capturer le body de la reponse — DeepSeek renvoie un JSON d'erreur detaille
            error_body = ''
            with contextlib.suppress(Exception):
                error_body = resp.text
            logging.error(
                f"[enhance] LLM HTTP {resp.status_code} ERROR "
                f"url={url!r} body={error_body[:1000]!r}"
            )
            _model_name = llm_request.get('model', 'unknown')
            raise requests.HTTPError(
                f"{resp.status_code} — {_model_name} response body: {error_body[:500]}",
                response=resp
            )
        return resp

    r = _do_request()
    # Encodage : la réponse JSON d'une API OpenAI-compatible est de l'UTF-8.
    # Sans ce forçage, un provider qui répond en ``text/plain`` (ou tout autre
    # type ``text/*`` sans charset) fait déduire ISO-8859-1 par requests, et
    # ``resp.json()`` relit alors le JSON en latin-1 → mojibake identique à
    # celui du flux SSE (même cause racine, autre porte d'entrée).
    _llm_force_utf8(r)
    result = r.json()
    message = result['choices'][0]['message']
    # content peut etre null sur un tour d'outil pur (OpenAI-compatible) :
    # on normalise en '' au lieu de crasser sur None.strip().
    output = (message.get('content') or '').strip()
    # Tool-calling : un tour d'outil (message.tool_calls) n'est PAS une reponse
    # vide ratee — transmission immediate au caller (relais client), sans retry.
    if message.get('tool_calls'):
        logging.warning(f"[enhance] LLM tool_calls recus ({len(message['tool_calls'])}) — relais immediat, pas de retry")
        result['tool_calls'] = _relay_tool_calls(message)
        return result
    # Retry si l'output est vide OU manifestement tronque (Ollama Cloud est instable)
    for retry in range(3):
        if len(output) >= 50:
            break
        time.sleep(2 ** retry)  # exponential backoff: 1s, 2s, 4s
        if not output:
            logging.warning(f"[enhance] LLM output vide, retry {retry+1}/3")
        else:
            logging.warning(f"[enhance] LLM output trop court (len={len(output)}), retry {retry+1}/3")
        try:
            r = _do_request()
            # Même forçage que le premier essai : sans lui, un retry sur un
            # provider en ``text/*`` sans charset ré-introduisait le mojibake
            # (le correctif ne doit pas dépendre du nombre d'essais).
            _llm_force_utf8(r)
            result = r.json()
            message = result['choices'][0]['message']
            if message.get('tool_calls'):
                # Un retry qui aboutit a un tour d'outil n'est pas re-tente non plus.
                logging.warning("[enhance] LLM tool_calls recus apres retry — relais immediat")
                result['tool_calls'] = _relay_tool_calls(message)
                return result
            output = (message.get('content') or '').strip()
        except requests.RequestException as e:
            if retry == 2:
                raise
            logging.warning(f"[enhance] Retry {retry+1}/3 failed: {e}")
            continue
    logging.warning(f"[enhance] LLM response status=200 output_len={len(output)} output_preview={output[:100]!r}")
    return result


def _finish_enhance_pass1(user_id, prepared, llm_response, output_format="rich"):
    """
    Post-traitement apres l'appel LLM passe 1.
    - Nettoyage output (code fences, [PRIORITE ...]) via _clean_output
    - Sauvegarde BDD (generated_prompts)
    - Conversion bbox pixels -> 0-1000 (Ideogram 4)
    - Construction du debug_md initial (passe 1 uniquement)

    Les passes de validation sont orchestrées par l'appelant :
    - _do_enhance (cloud) appelle _run_validation_passes_internal apres
    - /api/enhance/finish (client-side) appelle _finish_validation_step en boucle

    Retourne un dict contenant les donnees brutes :
    {
        'output': str,                       # sortie nettoyee + bbox converties
        'negative_prompt': str,
        'model_used': str,
        'debug_sections': list,              # contient la passe 1
        'conversion_debug': dict|None,       # pour reconstruire debug_md final
    }
    """
    output = llm_response['choices'][0]['message']['content'].strip()
    debug_sections = list(prepared['debug_sections'])  # copie locale pour eviter de polluer prepared

    # Debug : sortie brute passe 1
    if debug_sections:
        debug_sections[-1]['raw_output'] = output[:3000]

    # Post-nettoyage unifié de la sortie via _clean_output
    output = _clean_output(output, output_format)

    # Metadata
    template_id = prepared['template_id']
    prepared.get('template_name', '')
    merged_text = prepared['merged_text']
    width = prepared['width']
    height = prepared['height']
    model = prepared['model']

    # Sauvegarde du prompt genere
    conn2 = None
    try:
        conn2 = get_db()
        conn2.execute(
            """INSERT INTO generated_prompts (user_id, preset_id, template_id, input_text, output_text, style_id, model_used)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (user_id, prepared['preset_id'], template_id, merged_text, output, prepared['style_id'], model)
        )
        conn2.commit()
    except Exception:
        logging.exception("enhance: generated_prompts save failed (non-bloquant)")
    finally:
        if conn2 is not None:
            conn2.close()

    # Conversion bbox pixels → 0-1000 (Ideogram 4)
    # Le LLM génère les bboxes en pixels (plus intuitif), l'API Ideogram 4 attend du 0-1000.
    # convert_bboxes_to_normalized retourne le texte inchangé si non-JSON ou déjà normalisé.
    output_before = output
    output_converted = convert_bboxes_to_normalized(output, width, height)
    conversion_debug = None
    if output_converted != output:
        conversion_debug = {
            'width': width,
            'height': height,
            'before': output_before,
            'after': output_converted,
        }
        output = output_converted

    return {
        'output': output,
        'negative_prompt': prepared['negative_prompt'],
        'model_used': model,
        'debug_sections': debug_sections,
        'conversion_debug': conversion_debug,
    }


def _build_final_result(pass1_result, output_format, width, height):
    """
    Assemble le dict final a partir des resultats de _finish_enhance_pass1
    et des sections de debug (qui peuvent inclure les passes de validation).
    """
    debug_sections = pass1_result['debug_sections']

    # Reconstruire le debug_md pour tous les templates (plus de filtrage ideogram)
    debug_md = ''
    if debug_sections:
        debug_md = _build_debug_markdown(debug_sections, pass1_result.get('conversion_debug'), width, height)

    return {
        'output': pass1_result['output'],
        'negative_prompt': pass1_result['negative_prompt'],
        'model_used': pass1_result['model_used'],
        'debug_md': debug_md,
    }


def _run_validation_passes_internal(prepared, output, debug_sections):
    """
    Orchestrateur des passes de validation pour le mode CLOUD.
    Execute TOUTES les passes en interne (le backend fait les appels LLM).
    Modifie 'output' en place. Met a jour debug_sections.

    A terme, cette fonction sera jumelée avec une variante client-side
    (cf. TODO dans /api/enhance/finish).
    """
    for pass_idx in range(prepared['validation_passes']):
        try:
            corrected, val_debug = _do_validation_pass(
                output, prepared['merged_text'], prepared['style_text'],
                prepared['width'], prepared['height'],
                prepared['llm_config'], pass_idx,
                validation_system_prompt=prepared.get('validation_system_prompt', ''),
                validation_examples=prepared.get('validation_examples')
            )
            debug_sections.append(val_debug)
            if corrected:
                output = corrected
        except Exception:
            # En cas d'erreur de validation, on garde la sortie precedente
            logging.exception("enhance: validation pass failed, keeping previous output")
    return output


def _prepare_validation_pass(current_output, original_input, style_text, width, height, model, pass_idx, validation_system_prompt='', validation_examples=None):
    """
    Etape 1 d'une passe de validation (Ideogram 4).
    Construit le payload LLM.

    - system prompt : le template de validation (ou hardcodé si vide)
      + les exemples du template (si fournis)
    - user prompt   : le JSON brut de la passe 1 (current_output)

    Retourne (llm_request, debug_dict).
    """
    debug = {'pass': pass_idx + 1, 'api_calls': []}

    system_content = validation_system_prompt
    if not system_content:
        system_content = 'You are a spatial composition expert. You output ONLY corrected JSON with properly placed bounding boxes.'

    # Ajouter les exemples du template au system prompt
    if validation_examples and isinstance(validation_examples, list):
        ex_list = '\n'.join(f'- {ex}' for ex in validation_examples)
        system_content += f"\n\n## Examples\nHere are examples of well-structured Ideogram 4 captions — study the bbox placement:\n{ex_list}"

    # User prompt = la sortie brute de la passe 1
    user_content = current_output

    # NOTE: 'repeat_penalty' est spécifique à Ollama/llama.cpp et provoque un
    # 400 Bad Request sur les APIs compatible OpenAI (DeepSeek, etc.).
    llm_request = {
        'model': model,
        'messages': [
            {'role': 'system', 'content': system_content},
            {'role': 'user', 'content': user_content},
        ],
        'temperature': 0.1,
    }
    # Debug : enregistrer l'appel de validation
    debug['api_calls'].append({
        'system_prompt': llm_request['messages'][0]['content'],
        'user_prompt': user_content[:3000],
        'temperature': llm_request['temperature'],
        'model': model,
    })
    return llm_request, debug


def _finish_validation_pass(llm_response, debug):
    """
    Etape 2 d'une passe de validation (Ideogram 4).
    Prend la reponse LLM, verifie que c'est du JSON valide.
    Retourne (new_output|None, debug_updated).
    - new_output : la string JSON corrigee, ou None si invalide
    - debug_updated : debug avec le raw_output et le status ajoutes
    """
    import re as _re
    new_output = llm_response['choices'][0]['message']['content'].strip()
    debug['api_calls'][-1]['raw_output'] = new_output[:3000]

    # Nettoyer les fences
    if new_output.startswith('```'):
        nl = new_output.split('\n')
        if nl[0].startswith('```'):
            nl = nl[1:]
        if nl and nl[-1].strip() == '```':
            nl = nl[:-1]
        new_output = '\n'.join(nl).strip()

    # Verifier que c'est du JSON valide
    try:
        s2 = new_output.strip()
        m2 = _re.search(r"```(?:json)?\s*([\s\S]+?)\s*```", s2)
        if m2:
            s2 = m2.group(1)
        json.loads(s2)
        debug['api_calls'][-1]['status'] = 'valid_json'
        return new_output, debug
    except Exception as e:
        debug['api_calls'][-1]['status'] = f'invalid_json: {e}'
        return None, debug


def _do_validation_pass(current_output, original_input, style_text, width, height, llm_config, pass_idx, validation_system_prompt='', validation_examples=None):
    """
    Helper retro-compatible : prepare + appel LLM interne + finish d'une passe.
    Utilise uniquement par le flow cloud (mode local delegue au client).
    Retourne (new_output|None, debug_dict).
    """
    import requests as _req
    llm_request, debug = _prepare_validation_pass(
        current_output, original_input, style_text, width, height,
        llm_config['model'], pass_idx,
        validation_system_prompt=validation_system_prompt,
        validation_examples=validation_examples
    )
    base_url = llm_config['base_url']
    api_key = llm_config.get('api_key', '')
    headers = {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key}'} if api_key else {'Content-Type': 'application/json'}
    url = f'{base_url}/chat/completions'
    try:
        r = _req.post(url, headers=headers, json=llm_request, timeout=180)
        if not r.ok:
            error_body = r.text
            logging.error(f"[enhance] VALIDATION HTTP {r.status_code} ERROR url={url!r} body={error_body[:1000]!r}")
            debug['api_calls'][-1]['error'] = f"HTTP {r.status_code}: {error_body[:500]}"
            return None, debug
        result = r.json()
    except Exception as e:
        logging.error(f"[enhance] VALIDATION EXCEPTION: {e!r}")
        debug['api_calls'][-1]['error'] = str(e)
        return None, debug
    return _finish_validation_pass(result, debug)


# ── LLM utilitaire pour keywords (bulk import / generation) ─────────────

# ── Préparation PARTAGÉE par la route JSON et la route streaming ──────
# Une seule validation, un seul montage de la conversation : les deux routes
# répondent EXACTEMENT les mêmes erreurs 400/404 pour un corps invalide.
def _prepare_keywords_llm_call(data, user_id):
    """Valide le corps de /api/keywords/llm-process (JSON ET /stream) et
    construit l'appel LLM.

    Retourne ``(prepared, None)`` en cas de succès, sinon ``(None,
    (response, status))`` — la même paire (jsonify, code) que la route
    historique renvoie telle quelle.
    """
    preset_id = data.get('preset_id')
    instruction = (data.get('instruction') or '').strip()
    input_text = (data.get('input_text') or '').strip()

    if not preset_id:
        return None, (jsonify({'error': 'preset_id requis'}), 400)
    tools = data.get('tools')
    tool_choice = data.get('tool_choice')
    client_messages = data.get('messages')
    if tools is not None and not isinstance(tools, list):
        return None, (jsonify({'error': 'tools doit etre une liste'}), 400)
    if client_messages is not None and (
        not isinstance(client_messages, list) or not all(isinstance(m, dict) for m in client_messages)
    ):
        return None, (jsonify({'error': 'messages doit etre une liste de messages {role, content}'}), 400)
    # messages fournie => instruction optionnelle (la conversation est deja construite)
    if not instruction and not client_messages:
        return None, (jsonify({'error': 'instruction requise'}), 400)

    # Resolution par les tables du split (llm_models + llm_providers) : cette
    # route a sa propre requete et NE passe PAS par ``_resolve_preset``.
    conn = get_db()
    llm_store.ensure_llm_schema(conn)
    llm_store.sync_legacy_presets(conn)
    preset = llm_store.get_model(conn, preset_id, user_id)
    conn.close()

    if not preset:
        return None, (jsonify({'error': 'Preset introuvable'}), 404)

    api_key = decrypt_api_key(preset['api_key_encrypted'])
    base_url = preset['base_url'].rstrip('/')
    model = preset['model']

    # Construire le message systeme
    system_msg = "Tu es un assistant specialise dans la gestion de mots-cles pour un outil de generation de prompt d'images."
    if client_messages:
        # Boucle multi-tours (tool-calling) : conversation fournie telle quelle.
        messages = [dict(m) for m in client_messages]  # copie defensive
        if messages[0].get('role') != 'system':
            # Contexte d'identite preserve : prefixer le systeme par defaut.
            messages.insert(0, {'role': 'system', 'content': system_msg})
    elif input_text:
        messages = [
            {'role': 'system', 'content': system_msg},
            {'role': 'user', 'content': f"{instruction}\n\nVoici le texte a traiter :\n\n{input_text}"}
        ]
    else:
        messages = [
            {'role': 'system', 'content': system_msg},
            {'role': 'user', 'content': instruction}
        ]

    llm_request = {
        'model': model,
        'messages': messages,
        'temperature': 0.3,
    }
    # Tool-calling : transmission telle quelle au provider (schemas JSON-Schema).
    # - tools absent/vide => rien d'injecte (comportement historique strict) ;
    # - tool_choice ignore sans tools (providers OpenAI-compatibles le refusent).
    if tools:
        llm_request['tools'] = tools
        if tool_choice is not None:
            llm_request['tool_choice'] = tool_choice

    return {
        'preset': preset,
        'base_url': base_url,
        'model': model,
        'api_key': api_key,
        'llm_request': llm_request,
        'llm_config': {'base_url': base_url, 'api_key': api_key},
    }, None


def _keywords_context_window(preset, base_url, api_key, model):
    """Fenêtre de contexte effective — précédence validée :
      1. manual : context_length posé sur le preset (jamais réinterrogé) ;
      2. auto   : sonde API mise en cache (_get_model_context, TTL 3600) ;
      3. family : table de familles (minimum conservateur documenté) ;
      4. unknown: inconnu EXPLICITE (None) — jamais de valeur inventée.
    """
    manual_ctx = _row_get(preset, 'context_length', None)
    if manual_ctx is not None:
        return int(manual_ctx), (_row_get(preset, 'context_source', None) or 'manual')
    probed = _get_model_context(base_url, api_key, model)
    if probed and probed > 0:
        return int(probed), 'auto'
    family_value, family_key = guess_family_context(model)
    if family_value:
        return int(family_value), 'family'
    return None, 'unknown'


# ── Watchdog d'INACTIVITÉ du chat Blobby (streaming) ──────────────────────
# PAS un plafond de durée TOTALE : le flux SSE du LLM envoie des octets en
# continu ; le seuil est RÉARMÉ à chaque morceau. Seul un SILENCE > seuil coupe.
#   AIH_LLM_IDLE_TIMEOUT     : secondes sans aucun octet du LLM (défaut 120).
#   AIH_LLM_STREAM_KEEPALIVE : intervalle des keepalives NDJSON (défaut 5 s).
class _LLMIdleTimeoutError(Exception):
    """Le flux LLM est resté SILENCIEUX plus longtemps que le seuil d'inactivité."""

    def __init__(self, idle_timeout):
        self.idle_timeout = idle_timeout
        super().__init__(f"le modèle ne renvoie plus rien depuis {int(idle_timeout)} s")


def _llm_idle_timeout():
    """Seuil d'inactivité (s) de l'appel LLM sortant. Jamais une durée totale."""
    try:
        return max(1, int(os.environ.get('AIH_LLM_IDLE_TIMEOUT', '120')))
    except (TypeError, ValueError):
        return 120


def _llm_stream_keepalive():
    """Intervalle (s) des keepalives NDJSON vers le client pendant l'appel LLM."""
    try:
        return max(0.5, float(os.environ.get('AIH_LLM_STREAM_KEEPALIVE', '5')))
    except (TypeError, ValueError):
        return 5.0


# ── ENCODAGE des réponses LLM (accents) ───────────────────────────────────
# Cause PROUVÉE du mojibake « CafÃ© » : ``requests`` ne laisse pas l'encodage
# vide quand le provider omet ``charset``. ``HTTPAdapter.build_response`` pose
# ``response.encoding = get_encoding_from_headers(headers)``, et cette fonction
# renvoie **ISO-8859-1** dès que le ``Content-Type`` commence par ``text/`` —
# ce qui est le cas de ``text/event-stream`` (norme SSE) ET de ``text/plain``.
# Tout octet UTF-8 non ASCII était donc relu en latin-1 : « é » → « Ã© »,
# « — » → « â€” », « 😀 » → « ð\x9f\x98\x80 ». Aucune exception, aucun log :
# les accents partaient faux jusque dans le NDJSON du chat.
#
# L'API OpenAI-compatible (SSE **et** JSON) impose UTF-8 : on l'AFFIRME au lieu
# de laisser deviner. Ce n'est pas une hypothèse mais la seule lecture
# interopérable d'un flux SSE (WHATWG) ou d'un JSON (RFC 8259).
_LLM_ENCODING = 'utf-8'


def _llm_force_utf8(resp):
    """Force l'encodage UTF-8 d'une réponse LLM AVANT toute lecture.

    À appeler immédiatement après ``requests.post`` : ``resp.text``,
    ``resp.json()`` et ``iter_lines(decode_unicode=True)`` consultent tous
    ``resp.encoding``. Idempotent, jamais bloquant (un objet de test sans
    attribut ``encoding`` n'explose pas).
    """
    with contextlib.suppress(Exception):
        resp.encoding = _LLM_ENCODING
    return resp


# Taille de lecture du corps SSE : assez grosse pour limiter les appels,
# assez petite pour que le client voie arriver les fragments sans rafale.
_SSE_CHUNK_SIZE = 4096


def _iter_sse_lines(resp):
    """Itère les LIGNES d'un flux SSE en ``str`` (décodage UTF-8 fait ICI).

    Deux pièges sont fermés, tous deux indépendants de ``resp.encoding`` :

    1. ``Response.iter_lines(decode_unicode=True)`` découpe les lignes avec
       ``str.splitlines()`` APRÈS décodage. Or ``str.splitlines()`` reconnaît
       bien plus que ``\\n`` / ``\\r\\n`` : ``U+0085`` (NEL), ``U+2028``
       (LINE SEPARATOR), ``U+2029`` (PARAGRAPH SEPARATOR), ``\\x0b``, ``\\x0c``,
       ``\\x1c``-``\\x1e``. Un provider qui renvoie un de ces caractères dans
       le ``content`` d'un delta (JSON valide, un seul « data: » d'une ligne)
       voyait sa ligne COUPÉE EN DEUX au milieu du JSON : les deux morceaux
       échouaient ``json.loads`` et le fragment était **silencieusement
       perdu**. Mesuré sur ce dépôt : « avant\\u2028apres » arrivait vide.
    2. ``iter_lines`` délègue le décodage à ``stream_decode_response_unicode``,
       donc à ``resp.encoding`` (ISO-8859-1 déduit des en-têtes). Ici le
       décodage est INCRÉMENTAL et UTF-8, quoi qu'ait deviné ``requests`` : un
       caractère multi-octets à cheval sur deux morceaux est recollé.

    On ne découpe QUE sur ``\\n`` (protocole SSE) et on retire un éventuel
    ``\\r`` final (flux CRLF).

    Chemin de REPLI (objet sans ``iter_content`` — uniquement des doubles de
    test) : ``iter_lines(decode_unicode=True)``, contrat documenté de requests
    (une ligne par élément, décodage délégué). Il reste SÛR parce que
    ``_llm_force_utf8`` a déjà fixé ``resp.encoding`` ; il n'est jamais
    emprunté en production (``requests.Response`` expose toujours
    ``iter_content``).
    """
    decoder = codecs.getincrementaldecoder(_LLM_ENCODING)(errors='replace')
    buffer = ''

    if not hasattr(resp, 'iter_content'):
        for raw_line in resp.iter_lines(decode_unicode=True):
            if raw_line is None:
                continue
            text = raw_line if isinstance(raw_line, str) else decoder.decode(raw_line, False)
            yield text[:-1] if text.endswith('\r') else text
        return

    for chunk in resp.iter_content(chunk_size=_SSE_CHUNK_SIZE):
        if chunk is None:
            continue
        buffer += chunk if isinstance(chunk, str) else decoder.decode(chunk, False)
        while '\n' in buffer:
            line, buffer = buffer.split('\n', 1)
            yield line[:-1] if line.endswith('\r') else line

    buffer += decoder.decode(b'', True)  # vidage final du décodeur
    if buffer:
        for line in buffer.split('\n'):
            yield line[:-1] if line.endswith('\r') else line


def _is_timeout_error(exc):
    """Vrai pour un timeout de LECTURE (requests/urllib3/socket), quelle que
    soit la couche qui l'a empaqueté (requests.ConnectionError englobe parfois
    un ReadTimeoutError de urllib3 lors de la lecture d'un flux)."""
    import requests
    if isinstance(exc, requests.exceptions.Timeout):
        return True
    if 'timeout' in type(exc).__name__.lower():
        return True
    text = str(exc).lower()
    return 'timed out' in text or 'read timeout' in text


def _call_llm_stream_internal(llm_request, llm_config, on_delta=None, idle_timeout=None):
    """Appel LLM en STREAMING (SSE OpenAI-compatible) avec watchdog d'INACTIVITÉ.

    Différence clé avec ``_call_llm_internal`` : le corps est lu au fur et à
    mesure (``stream=True``) et le timeout de lecture de ``requests`` est un
    INACTIVITÉ PAR LECTURE — un appel long mais ACTIF (des octets arrivent
    régulièrement) n'est jamais coupé, seul un silence > ``idle_timeout`` l'est.
    ``on_delta(piece)`` est rappelé pour chaque fragment de contenu (affichage
    progressif côté client).

    Repli SÛR : si le provider ignore ``stream`` (Content-Type non SSE), on
    retombe sur ``_call_llm_internal`` (JSON classique) — jamais de crash.

    Lève ``_LLMIdleTimeoutError`` quand le flux reste muet plus de ``idle_timeout`` s.
    Retourne le dict provider OpenAI ({choices:[{message:{content, tool_calls}}]}).
    """
    import requests
    if idle_timeout is None:
        idle_timeout = _llm_idle_timeout()
    base_url = llm_config['base_url']
    api_key = llm_config.get('api_key', '')
    headers = ({'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key}'}
               if api_key else {'Content-Type': 'application/json'})
    url = f'{base_url}/chat/completions'
    payload = dict(llm_request)
    payload['stream'] = True
    logging.warning(
        f"[enhance] LLM STREAM CALL url={url!r} model={llm_request.get('model')!r} "
        f"messages_count={len(llm_request.get('messages', []))} idle_timeout={idle_timeout}s"
    )
    # timeout=(connect, read) : le READ est PAR LECTURE → inactivité, jamais la
    # durée totale. Un flux SSE actif réarme le watchdog à chaque octet.
    resp = requests.post(url, headers=headers, json=payload,
                         timeout=(10, idle_timeout), stream=True)
    # UTF-8 AVANT toute lecture (corps d'erreur, flux SSE, repli JSON) : voir
    # ``_llm_force_utf8`` — requests déduit sinon ISO-8859-1 d'un
    # ``text/event-stream`` sans charset et les accents deviennent du mojibake.
    _llm_force_utf8(resp)
    try:
        if not resp.ok:
            error_body = ''
            with contextlib.suppress(Exception):
                error_body = resp.text
            raise requests.HTTPError(
                f"{resp.status_code} — response body: {error_body[:500]}", response=resp)
        ctype = (resp.headers.get('Content-Type') or '').lower()
        if 'event-stream' not in ctype:
            # Provider sans SSE : repli JSON (le read timeout y borne l'attente).
            logging.warning(f"[enhance] LLM STREAM: Content-Type={ctype!r} → repli non-streaming")
            with contextlib.suppress(Exception):
                resp.close()
            return _call_llm_internal(llm_request, llm_config)

        content_parts = []
        tool_acc = {}
        usage = {}
        try:
            # Lignes SSE décodées par NOUS en UTF-8 (incrémental), jamais par
            # ``iter_lines`` : voir ``_iter_sse_lines`` (double piège :
            # encodage deviné + ``str.splitlines()`` qui coupe sur U+2028/U+0085).
            for raw_line in _iter_sse_lines(resp):
                if raw_line is None:
                    continue
                line = raw_line.strip()
                if not line or line.startswith(':'):
                    continue
                data_str = line[5:].strip() if line.startswith('data:') else line
                if data_str == '[DONE]':
                    break
                try:
                    chunk = json.loads(data_str)
                except Exception:
                    continue
                if not isinstance(chunk, dict):
                    continue
                if chunk.get('usage'):
                    usage = chunk['usage']
                choices = chunk.get('choices') or []
                if not choices:
                    continue
                delta = choices[0].get('delta') or {}
                piece = delta.get('content')
                if piece:
                    content_parts.append(piece)
                    if on_delta is not None:
                        # Un consommateur défaillant ne casse pas le flux.
                        with contextlib.suppress(Exception):
                            on_delta(piece)
                for tc in (delta.get('tool_calls') or []):
                    if not isinstance(tc, dict):
                        continue
                    idx = tc.get('index', 0)
                    slot = tool_acc.setdefault(
                        idx, {'id': None, 'type': 'function',
                              'function': {'name': '', 'arguments': ''}})
                    if tc.get('id'):
                        slot['id'] = tc['id']
                    if tc.get('type'):
                        slot['type'] = tc['type']
                    fn = tc.get('function') or {}
                    if fn.get('name'):
                        slot['function']['name'] += fn['name']
                    if fn.get('arguments'):
                        slot['function']['arguments'] += fn['arguments']
        except Exception as e:
            if _is_timeout_error(e):
                raise _LLMIdleTimeoutError(idle_timeout) from e
            raise
    finally:
        with contextlib.suppress(Exception):
            resp.close()

    content = ''.join(content_parts)
    message = {'role': 'assistant', 'content': content or None}
    if tool_acc:
        message['tool_calls'] = [tool_acc[k] for k in sorted(tool_acc)]
    result = {'choices': [{'message': message}]}
    if usage:
        result['usage'] = usage
    if message.get('tool_calls'):
        result['tool_calls'] = _relay_tool_calls(message)
    return result


@app.route('/api/keywords/llm-process', methods=['POST'])
def keywords_llm_process():
    """
    Appel LLM simple pour les operations sur les mots-cles (+ relais tool-calling).
    Corps : {preset_id, instruction, input_text?, tools?, tool_choice?, messages?}
    - instruction : le prompt / instruction utilisateur
    - input_text (optionnel) : texte a reformater (bulk import conversion)
    - tools (optionnel, liste) : schemas d'outils JSON-Schema, transmis tels quels
      au provider (liste vide => rien d'injecte, comportement historique)
    - tool_choice (optionnel) : 'auto' | 'none' | {...} — transmis tel quel si
      tools est fourni (ignore sinon : les providers OpenAI-compatibles refusent
      un tool_choice orphelin)
    - messages (optionnel, liste) : messages OpenAI pre-construits ({role, content,
      tool_calls, tool_call_id...}) — REMPLACENT la construction classique
      system+user (boucle multi-tours de tool-calling, messages role:'tool').
      Si la liste ne commence pas par un message 'system', le systeme par defaut
      est prefixe pour preserver le contexte d'identite. Liste vide => non fournie.
    Retourne : {output, usage, max_context, context_source[, tool_calls]}
      - tool_calls : [{id, type, function:{name, arguments}}] (forme provider
        VERBATIM) quand le modele repond par des appels d'outils (output est alors
        null pour un tour d'outil pur). Le client reinjecte ce champ tel quel
        dans le message assistant du tour suivant.
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json() or {}
    prepared, error = _prepare_keywords_llm_call(data, user_id)
    if error:
        return error
    base_url = prepared['base_url']

    try:
        llm_response = _call_llm_internal(prepared['llm_request'], prepared['llm_config'])
    except Exception as e:
        msg = str(e)
        import logging
        logging.warning(f"[keywords/llm-process] LLM EXCEPTION: {msg!r}")
        if '429' in msg:
            return jsonify({'error': 'Rate limite atteint sur le serveur LLM. Attends un peu et reessaye.'}), 429
        if 'connect' in msg.lower() or 'refused' in msg.lower():
            return jsonify({'error': f'Serveur LLM inaccessible : verifie l\'URL ({base_url})'}), 502
        return jsonify({'error': f'Erreur LLM: {msg}'}), 502

    # Extraction tolérante : content peut être null quand le modèle répond par
    # un pur tool_call (OpenAI-compatible) — pas de crash None.strip().
    message = llm_response['choices'][0]['message']
    output = (message.get('content') or '').strip()
    tool_calls = _relay_tool_calls(message)
    usage = llm_response.get('usage', {})

    max_context, context_source = _keywords_context_window(
        prepared['preset'], prepared['base_url'], prepared['api_key'], prepared['model'])

    if tool_calls:
        # Relais tool-calling : le client exécute les outils puis renvoie la
        # conversation (messages avec role:'tool') pour le tour suivant.
        # Tour d'outil pur => pas de texte => output null.
        return jsonify({'output': output or None, 'tool_calls': tool_calls,
                        'usage': usage, 'max_context': max_context,
                        'context_source': context_source})
    return jsonify({'output': output, 'usage': usage,
                    'max_context': max_context, 'context_source': context_source})


@app.route('/api/keywords/llm-process/stream', methods=['POST'])
def keywords_llm_process_stream():
    """
    Variante STREAMING (NDJSON) de /api/keywords/llm-process pour le chat Blobby.

    Même corps + mêmes erreurs de validation que la route JSON ; le LLM est
    appelé en SSE et ses fragments de contenu sont relayés AU FUR ET À MESURE
    sous forme de lignes JSON :
        {"status":"start","idle_timeout":N}
        {"status":"delta","text":"..."}        (fragment de contenu)
        {"status":"keepalive"}                  (aucun octet LLM depuis ~5 s)
        {"status":"done", output, usage, max_context, context_source[, tool_calls]}
        {"status":"error", "error":"...", "code":"llm_idle_timeout"|"rate_limited"|...}

    Objectif : remplacer tout plafond de DURÉE TOTALE par un watchdog
    d'INACTIVITÉ. Un tour long mais actif aboutit ; un vrai silence produit une
    erreur explicite « le modèle ne renvoie plus rien depuis N s ».
    """
    guard = _login_required()
    if guard:
        return guard
    user_id = _get_current_user_id()

    data = request.get_json() or {}
    prepared, error = _prepare_keywords_llm_call(data, user_id)
    if error:
        return error

    idle_timeout = _llm_idle_timeout()
    events = queue.Queue()
    state = {'error': None, 'code': None, 'payload': None}

    def worker():
        try:
            llm_response = _call_llm_stream_internal(
                prepared['llm_request'], prepared['llm_config'],
                on_delta=lambda piece: events.put(('delta', piece)),
                idle_timeout=idle_timeout,
            )
            message = llm_response['choices'][0]['message']
            output = (message.get('content') or '').strip()
            tool_calls = _relay_tool_calls(message)
            usage = llm_response.get('usage', {})
            max_context, context_source = _keywords_context_window(
                prepared['preset'], prepared['base_url'], prepared['api_key'], prepared['model'])
            payload = {'output': output, 'usage': usage,
                       'max_context': max_context, 'context_source': context_source}
            if tool_calls:
                payload['output'] = output or None
                payload['tool_calls'] = tool_calls
            state['payload'] = payload
        except _LLMIdleTimeoutError as e:
            logging.warning(f"[keywords/llm-process/stream] LLM SILENCE: {e}")
            state['error'] = str(e)
            state['code'] = 'llm_idle_timeout'
        except Exception as e:
            msg = str(e)
            logging.warning(f"[keywords/llm-process/stream] LLM EXCEPTION: {msg!r}")
            if '429' in msg:
                state['error'] = 'Rate limite atteint sur le serveur LLM. Attends un peu et reessaye.'
                state['code'] = 'rate_limited'
            elif 'connect' in msg.lower() or 'refused' in msg.lower():
                state['error'] = f'Serveur LLM inaccessible : verifie l\'URL ({prepared["base_url"]})'
                state['code'] = 'llm_unreachable'
            else:
                state['error'] = f'Erreur LLM: {msg}'
                state['code'] = 'llm_error'
        finally:
            events.put(('__end__', None))

    Thread(target=worker, daemon=True).start()
    keepalive = _llm_stream_keepalive()

    def generate():
        # Premier chunk immédiat : le client obtient vite des en-têtes/octets.
        yield json.dumps({'status': 'start', 'idle_timeout': idle_timeout}) + '\n'
        while True:
            try:
                kind, payload = events.get(timeout=keepalive)
            except queue.Empty:
                yield json.dumps({'status': 'keepalive'}) + '\n'
                continue
            if kind == 'delta':
                yield json.dumps({'status': 'delta', 'text': payload}) + '\n'
            elif kind == '__end__':
                break
        if state['error']:
            yield json.dumps({'status': 'error', 'error': state['error'],
                              'code': state['code']}) + '\n'
        else:
            payload = dict(state['payload'] or {})
            payload['status'] = 'done'
            yield json.dumps(payload) + '\n'

    # ``charset=utf-8`` explicite : ``application/x-ndjson`` n'en reçoit pas
    # automatiquement (werkzeug ne l'ajoute que pour ``text/*``/``+xml``). Les
    # lignes sont sérialisées en ASCII (``json.dumps`` échappe en \uXXXX) mais
    # le contrat doit rester sans ambiguïté pour tout client qui décoderait le
    # corps en UTF-8 par défaut.
    return Response(generate(), content_type='application/x-ndjson; charset=utf-8',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})
