"""Chat Blobby — ENCODAGE du flux LLM, BOUT EN BOUT (provider → backend → NDJSON).

Pourquoi ce fichier en plus de ``test_llm_stream_encoding.py`` : ce dernier
utilise un DOUBLE de ``requests`` (classe écrite à la main). Un double prouve
l'intention, pas le comportement réel du client HTTP. Ici c'est un VRAI serveur
HTTP sur 127.0.0.1 qui écrit des OCTETS dans un vrai socket, et le VRAI
``requests`` qui les lit : les cas « charset absent », « caractère coupé entre
deux écritures » et « séparateur de ligne Unicode dans le JSON » sont mesurés
sur le chemin réellement exécuté.

Symptôme rapporté : « les accents sont toujours mal affichés » dans le chat.

Cause PROUVÉE (mesurée ici, test 1) : un flux ``Content-Type:
text/event-stream`` SANS ``charset`` (la norme) fait poser à requests
``response.encoding = 'ISO-8859-1'`` (``get_encoding_from_headers`` : tout
``text/*``). Les octets UTF-8 sont alors relus en latin-1 : « é » → « Ã© »,
« — » → « â€” », « 😀 » → « ð\\x9f\\x98\\x80 » — sans aucune erreur.

Deux DÉFAUTS distincts sont verrouillés :
  A. l'encodage (``resp.encoding`` deviné) — correctif ``_llm_force_utf8`` +
     décodage par OCTETS dans ``_iter_sse_lines`` ;
  B. le découpage de lignes (``iter_lines(decode_unicode=True)`` découpe avec
     ``str.splitlines()``, qui reconnaît U+0085/U+2028/U+2029/\\x0b/\\x0c/\\x1c-
     \\x1e) : un delta contenant un de ces caractères était coupé au milieu du
     JSON puis **silencieusement perdu** (``json.loads`` échoue → ``continue``).

Contrôles négatifs (chaque mutant DOIT faire rougir un test de ce fichier) :
  M1  revenir à ``iter_lines(decode_unicode=True)`` sans forcer l'encodage
      (état d'AVANT le correctif) → test 2/3/5 rouges ;
  M2  revenir à ``iter_lines`` (même avec l'encodage forcé) → test 4 rouge ;
  M3  retirer ``_llm_force_utf8`` du repli JSON (``_call_llm_internal``)
      → test 6 rouge ;
  M4  retirer le marqueur ``features.llm_stream_utf8`` de /api/health
      → test 7 rouge.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests


# ── Faux provider SSE : un VRAI serveur, des VRAIES écritures socket ────────
class _DaemonServer(ThreadingHTTPServer):
    """Threads de service en daemon : aucune connexion keep-alive ne bloque la
    fin de la suite pytest (un handler en attente de requête serait sinon
    attendu indéfiniment à l'extinction)."""

    daemon_threads = True
    allow_reuse_address = True


class _Provider:
    """Serveur HTTP local qui rejoue ``writes`` tel quel (un chunk par write)."""

    def __init__(self):
        self.writes = []
        self.content_type = 'text/event-stream'
        self.status = 200
        self.requests_seen = 0
        provider = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_POST(self):  # noqa: N802 — API BaseHTTPRequestHandler
                length = int(self.headers.get('Content-Length') or 0)
                self.rfile.read(length)
                provider.requests_seen += 1
                body_writes = list(provider.writes)
                self.send_response(provider.status)
                self.send_header('Content-Type', provider.content_type)
                self.send_header('Transfer-Encoding', 'chunked')
                self.end_headers()
                for part in body_writes:
                    self.wfile.write(f'{len(part):x}\r\n'.encode() + part + b'\r\n')
                    self.wfile.flush()
                self.wfile.write(b'0\r\n\r\n')
                self.wfile.flush()

            def log_message(self, *args):  # silence
                pass

        self._srv = _DaemonServer(('127.0.0.1', 0), Handler)
        self.port = self._srv.server_address[1]
        self.base_url = f'http://127.0.0.1:{self.port}'
        self._thread = threading.Thread(target=self._srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        self._thread.start()

    def stop(self):
        self._srv.shutdown()
        self._srv.server_close()


@pytest.fixture()
def provider():
    p = _Provider()
    try:
        yield p
    finally:
        p.stop()


@pytest.fixture()
def llm_host_allowed(monkeypatch):
    """Opt-in documenté pour un provider local (127.0.0.1 en http)."""
    monkeypatch.setenv('AIH_ALLOW_PRIVATE_LLM_HOSTS', '127.0.0.1')
    monkeypatch.setenv('AIH_ALLOW_HTTP_LLM', '1')


def _sse(content, ensure_ascii=False):
    """Une ligne ``data:`` SSE portant un delta de contenu (octets UTF-8)."""
    payload = json.dumps({'choices': [{'delta': {'content': content}}]},
                         ensure_ascii=ensure_ascii)
    return ('data: ' + payload + '\n').encode('utf-8')


LLM_REQ = {'model': 'deepseek-chat', 'messages': [{'role': 'user', 'content': 'x'}]}
PAYLOAD = 'Café terminé — déjà vu, à côté, où ça ? 😀'


def _stream(provider, llm_conf=None, on_delta=None):
    from routes.enhance import _call_llm_stream_internal

    conf = llm_conf or {'base_url': provider.base_url, 'api_key': 'sk-x'}
    return _call_llm_stream_internal(LLM_REQ, conf, on_delta=on_delta, idle_timeout=10)


# ═══════ 1. La cause : requests déduit ISO-8859-1 (mesuré sur un vrai socket) ══


def test_requests_devine_latin1_sur_un_vrai_socket(provider):
    """Preuve exécutable de la cause, sur le chemin RÉEL de requests."""
    provider.writes = [_sse('Café')]
    resp = requests.post(provider.base_url + '/chat/completions',
                         headers={'Content-Type': 'application/json'},
                         json={'model': 'm'}, stream=True, timeout=(5, 20))
    try:
        assert resp.headers['Content-Type'] == 'text/event-stream', 'aucun charset annoncé'
        assert resp.encoding == 'ISO-8859-1', (
            'requests déduit ISO-8859-1 d\'un text/event-stream sans charset '
            '(c\'est la cause racine du mojibake)')
        # Le corps en octets est bien de l'UTF-8 valide.
        raw = resp.raw.read()
        assert 'Café'.encode() in raw
        assert 'Café'.encode().decode('ISO-8859-1') == 'CafÃ©'
    finally:
        resp.close()


# ═══════ 2. Accents exacts + caractère coupé entre deux écritures socket ═════


def test_accents_exacts_caractere_coupe_entre_deux_ecritures(provider):
    raw = _sse(PAYLOAD)
    cut = raw.index('é'.encode()) + 1  # entre 0xC3 et 0xA9
    provider.writes = [raw[:cut], raw[cut:]]

    deltas = []
    result = _stream(provider, on_delta=deltas.append)

    content = result['choices'][0]['message']['content']
    assert content == PAYLOAD, f'accents altérés : {content!r}'
    assert 'Ã©' not in content and 'â€' not in content, 'aucun mojibake'
    assert '\ufffd' not in content, 'aucun caractère de remplacement (octets recollés)'
    assert deltas == [PAYLOAD], 'les deltas relayés au chat portent les accents justes'


# ═══════ 3. Accent coupé au milieu de l'en-tête ``data:`` / du JSON ══════════


def test_coupure_a_un_autre_endroit_du_flux(provider):
    """La coupure ne tombe pas sur le texte : elle tombe dans la structure."""
    line = _sse('déjà')
    # Coupe à l'intérieur du mot-clé JSON "delta" (octet non-ASCII plus loin).
    provider.writes = [line[:12], line[12:20], line[20:]]
    result = _stream(provider)
    assert result['choices'][0]['message']['content'] == 'déjà'


# ═══════ 4. PIÈGE ``iter_lines`` : séparateurs de ligne Unicode ══════════════


@pytest.mark.parametrize('separator', ['\u2028', '\u2029', '\u0085', '\x0b', '\x0c'])
def test_separateur_unicode_dans_le_json_ne_perd_pas_le_delta(provider, separator):
    """``str.splitlines()`` (utilisé par ``iter_lines``) coupe AUSSI sur U+2028,
    U+2029, U+0085, \\x0b et \\x0c. Un delta qui en contient un était coupé au
    milieu de son JSON puis perdu en silence : le texte final était AMPUTÉ.
    C'est un piège DISTINCT de l'encodage (il survit à ``resp.encoding='utf-8'``).
    """
    text = f'avant{separator}apres'
    provider.writes = [_sse(text)]
    deltas = []
    result = _stream(provider, on_delta=deltas.append)
    content = result['choices'][0]['message']['content']
    assert content == text, (
        f'le delta contenant {separator!r} doit être restitué INTÉGRALEMENT '
        '(perdu avec iter_lines)')
    assert deltas == [text], 'le delta relayé au chat est complet'


def test_le_piege_est_documente_par_le_comportement_de_splitlines():
    """Rappel exécutable : c'est bien ``str.splitlines()`` qui coupe."""
    assert len('a\u2028b'.splitlines()) == 2
    assert len('a\u0085b'.splitlines()) == 2
    assert len('a\nb'.split('\n')) == 2  # noqa: SIM905 — on illustre le découpage
    assert len('a\u2028b'.split('\n')) == 1  # noqa: SIM905 — notre découpage ne coupe pas


# ═══════ 5. Route NDJSON réelle : octets → texte final du chat ══════════════


def _seed_preset(client, auth_headers, base_url):
    from routes.helpers import get_db

    conn = get_db()
    conn.execute(
        'INSERT OR REPLACE INTO users (id, username, role) VALUES (?, ?, ?)',
        ('test-user-123', 'user_test', 'user'),
    )
    conn.commit()
    conn.close()
    r = client.post('/api/presets', headers=auth_headers, json={
        'name': 'EncodingE2E', 'base_url': base_url,
        'api_key': 'sk-E2E-1', 'model': 'deepseek-chat', 'context_length': 8192,
    })
    assert r.status_code == 201, r.get_data(as_text=True)
    return r.get_json()['id']


def test_chaine_complete_provider_route_ndjson_texte_final(
        client, auth_headers, provider, llm_host_allowed):
    """Provider SSE -> ``_call_llm_stream_internal`` -> route NDJSON -> octets.

    On décode le corps EXACTEMENT comme le navigateur (UTF-8) puis on applique
    le contrat du client (une ligne = un événement JSON) : le texte final doit
    être identique à ce qu'a émis le provider, accents compris.
    """
    raw = _sse(PAYLOAD)
    cut = raw.index('é'.encode()) + 1
    provider.writes = [raw[:cut], raw[cut:]]
    pid = _seed_preset(client, auth_headers, provider.base_url)

    resp = client.post('/api/keywords/llm-process/stream', headers=auth_headers,
                       json={'preset_id': pid, 'instruction': 'salut'})
    assert resp.status_code == 200, resp.get_data(as_text=True)
    ctype = resp.headers['Content-Type'].lower()
    assert 'charset=utf-8' in ctype, f'charset attendu dans {ctype!r}'

    body = resp.get_data()                      # octets BRUTS sur le fil
    text = body.decode('utf-8')                 # ce que fait TextDecoder
    events = [json.loads(ln) for ln in text.split('\n') if ln.strip()]
    deltas = ''.join(e['text'] for e in events if e.get('status') == 'delta')
    done = [e for e in events if e.get('status') == 'done'][-1]
    assert deltas == PAYLOAD, f'deltas NDJSON altérés : {deltas!r}'
    assert done['output'] == PAYLOAD, f'sortie finale altérée : {done["output"]!r}'
    # Le NDJSON reste de l'ASCII (ensure_ascii) : aucun octet non-ASCII sur le
    # fil, donc aucun décodage client ne peut le casser. On le vérifie.
    body.decode('ascii')


# ═══════ 6. Repli JSON (Content-Type text/*) : même cause, autre porte ══════


def test_repli_json_en_text_plain_garde_les_accents(provider):
    """Un provider qui répond en ``text/plain`` (sans charset) fait déduire
    ISO-8859-1 à requests : ``resp.json()`` relisait alors le JSON en latin-1.
    ``_llm_force_utf8`` ferme cette seconde porte (repli non-streamé).

    Contenu > 50 caractères : le repli JSON re-tente les réponses courtes
    (instabilité Ollama Cloud), on ne veut pas mesurer le chemin du retry ici
    (il est couvert par le forçage identique dans la boucle).
    """
    import routes.enhance as enhance_mod

    long_text = PAYLOAD + ' — relu après réessai, toujours accentué, très long.'
    body = json.dumps({'choices': [{'message': {'content': long_text}}]},
                      ensure_ascii=False).encode('utf-8')
    provider.content_type = 'text/plain'
    provider.writes = [body]

    result = enhance_mod._call_llm_internal(LLM_REQ, {'base_url': provider.base_url,
                                                      'api_key': 'sk-x'})
    assert result['choices'][0]['message']['content'] == long_text


# ═══════ 7. Marqueur de version : comment vérifier le backend DÉPLOYÉ ═══════


def test_health_expose_le_marqueur_du_correctif(client):
    """Sans marqueur, l'utilisateur ne peut pas distinguer « correctif actif »
    de « backend pas redémarré » : ``GET /api/health`` doit le dire.
    """
    data = client.get('/api/health').get_json()
    assert data['features'].get('llm_stream_utf8') is True, (
        'le backend en cours doit déclarer le décodage UTF-8 des flux LLM '
        '(absent ⇒ ancien code ⇒ accents cassés)')
    assert data['features'].get('llm_stream_decoder') == 'incremental-utf-8'
    assert data['build'] != 'backend-2026-10-01-r1', 'le build doit avoir été incrémenté'
