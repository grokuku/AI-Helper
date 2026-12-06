"""Chat Blobby — ENCODAGE du flux SSE (accents cassés « CafÃ© »).

Contexte (demande utilisateur : « j'aimerais que les accents soient affichés
correctement ») : la réponse streamée d'un provider est servie en
``Content-Type: text/event-stream`` SANS paramètre ``charset``. Dans ce cas
``requests`` déduit l'encodage avec ``get_encoding_from_headers``, qui renvoie
**ISO-8859-1** dès que le type contient « text ». ``iter_lines(decode_unicode=
True)`` décodait donc des octets UTF-8 en latin-1 : « é » devenait « Ã© »,
« — » devenait « â€” », et le mojibake partait tel quel dans le NDJSON vers le
chat (JSON ``ensure_ascii`` le rendait même invisible côté octets). Aucune
erreur n'était levée : les accents étaient simplement faux.

Ce fichier verrouille :
  1. la CAUSE : un ``text/event-stream`` sans charset est décodé en ISO-8859-1
     par requests (preuve exécutable, pas une intuition) ;
  2. le CORRECTIF : ``_call_llm_stream_internal`` force l'UTF-8 avant de
     décoder — y compris quand un caractère multi-octets est COUPÉ entre deux
     morceaux du flux (décodage incrémental) ;
  3. les deltas relayés (``on_delta``) et le contenu final gardent les accents ;
  4. le ``Content-Type`` de la route NDJSON déclare ``charset=utf-8``.

Contrôle négatif : le test (2) ROUGIT si la ligne ``resp.encoding = 'utf-8'``
est retirée (le faux flux retombe alors sur l'encodage déduit des en-têtes).
"""

import codecs
import json
from unittest import mock

import requests
from requests.utils import get_encoding_from_headers
from requests.structures import CaseInsensitiveDict

from routes.enhance import _call_llm_stream_internal


LLM_REQ = {"model": "deepseek-chat", "messages": [{"role": "user", "content": "x"}]}
LLM_CONF = {"base_url": "https://api.example.com", "api_key": "sk-x"}


class _FakeSseResp:
    """Faux ``requests`` streamé qui reproduit FIDÈLEMENT le décodage réel.

    ``iter_lines(decode_unicode=True)`` de requests utilise
    ``stream_decode_response_unicode`` : décodeur INCRÉMENTAL dont l'encodage
    vient de ``r.encoding``, lui-même déduit des en-têtes quand il n'est pas
    fixé. On reproduit les deux comportements, sinon le test ne prouverait
    rien sur le vrai chemin.
    """

    def __init__(self, byte_chunks, ctype="text/event-stream", status=200):
        self.status_code = status
        self.ok = 200 <= status < 300
        self.headers = {"Content-Type": ctype}
        self._chunks = [c if isinstance(c, bytes) else c.encode("utf-8") for c in byte_chunks]
        self.encoding = None  # requests : None ⇒ déduit des en-têtes
        self.text = ""
        self.closed = False
        self.encoding_seen_before_iter = None

    def _effective_encoding(self):
        if self.encoding:
            return self.encoding
        return get_encoding_from_headers(CaseInsensitiveDict(self.headers))

    def iter_lines(self, decode_unicode=False):
        self.encoding_seen_before_iter = self._effective_encoding()
        # UN SEUL décodeur incrémental pour tout le flux (comme requests) : un
        # caractère coupé entre deux morceaux est recollé, pas remplacé.
        decoder = (codecs.getincrementaldecoder(self._effective_encoding())(errors="replace")
                   if decode_unicode else None)
        pending = ""
        for raw in self._chunks:
            if not decode_unicode:
                yield raw
                continue
            pending += decoder.decode(raw)
            while "\n" in pending:
                line, pending = pending.split("\n", 1)
                yield line
        if decode_unicode and pending:
            yield pending

    def close(self):
        self.closed = True

    def json(self):
        return {"choices": [{"message": {"content": "json-fallback"}}]}


def _sse_bytes(contents):
    """Lignes SSE OpenAI-compatibles encodées en UTF-8 (octets réels).

    ``ensure_ascii=False`` : les providers (OpenAI, DeepSeek, Ollama…) envoient
    le texte ACCENTUÉ en UTF-8 BRUT dans le JSON du delta, pas en échappements
    ``\\u00e9``. C'est cette forme qui était mal décodée.
    """
    out = []
    for c in contents:
        out.append(("data: " + json.dumps({"choices": [{"delta": {"content": c}}]}, ensure_ascii=False) + "\n").encode("utf-8"))
    out.append(b"data: [DONE]\n")
    return out


# ── 1. La CAUSE : sans charset, requests déduit ISO-8859-1 ─────────────


def test_requests_deduces_latin1_for_event_stream_without_charset():
    headers = CaseInsensitiveDict({"Content-Type": "text/event-stream"})
    assert get_encoding_from_headers(headers) == "ISO-8859-1", (
        "requests déduit ISO-8859-1 d'un text/*: c'est la cause du mojibake"
    )
    raw = "é".encode("utf-8")
    assert raw.decode("ISO-8859-1") == "Ã©", "preuve : 'é' UTF-8 relu en latin-1 = 'Ã©'"
    assert raw.decode("utf-8") == "é"


# ── 2. Le CORRECTIF : accents justes, caractère coupé entre deux morceaux ──


def test_accents_preserved_and_multibyte_char_split_across_chunks():
    payload = "Café terminé — déjà vu, à côté, où ça ? 😀"
    lines = _sse_bytes([payload])
    # Coupe AU MILIEU d'un caractère multi-octets : l'octet 0xC3 de « é » finit
    # un morceau, 0xA9 ouvre le suivant. Un décodeur non incrémental produirait
    # U+FFFD ; un décodeur latin-1 produirait « Ã© ».
    raw = b"".join(lines)
    idx = raw.index("é".encode("utf-8")) + 1  # après le 1ᵉʳ octet de « é »
    chunks = [raw[:idx], raw[idx:]]
    resp = _FakeSseResp(chunks)

    deltas = []
    with mock.patch("requests.post", return_value=resp):
        result = _call_llm_stream_internal(
            LLM_REQ, LLM_CONF, on_delta=deltas.append, idle_timeout=5)

    assert resp.encoding_seen_before_iter == "utf-8", (
        "le flux doit être décodé en UTF-8 (et pas en ISO-8859-1 déduit des en-têtes)"
    )
    out = result["choices"][0]["message"]["content"]
    assert out == payload, f"accents altérés : {out!r}"
    assert "Ã©" not in out and "â€" not in out, "aucun mojibake"
    assert "\ufffd" not in out, "aucun caractère de remplacement (caractère recollé)"
    assert deltas == [payload], "les deltas relayés au chat portent les accents justes"
    assert resp.closed is True


def test_non_ascii_tool_arguments_and_usage_survive():
    """Le même décodage sert aux tool_calls (arguments accentués)."""
    lines = [
        ("data: " + json.dumps({"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "call_1", "type": "function",
             "function": {"name": "blobby_set_input", "arguments": '{"title":"été"}'}}]}}]}, ensure_ascii=False) + "\n").encode("utf-8"),
        b"data: [DONE]\n",
    ]
    resp = _FakeSseResp(lines)
    with mock.patch("requests.post", return_value=resp):
        result = _call_llm_stream_internal(LLM_REQ, LLM_CONF, idle_timeout=5)
    assert result["tool_calls"][0]["function"]["arguments"] == '{"title":"été"}'


# ── 4. La route NDJSON déclare charset=utf-8 ───────────────────────────


def test_ndjson_route_declares_utf8_charset(client, auth_headers, monkeypatch):
    """``application/x-ndjson`` ne reçoit pas de charset automatiquement."""
    import socket
    from unittest import mock as _mock

    public = {"api.example.com": "8.8.8.8"}

    def fake_getaddrinfo(host, *args, **kwargs):
        ip = public.get(host.lower())
        if ip is None:
            raise socket.gaierror(-2, "Name or service not known")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443))]

    from routes.helpers import get_db

    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO users (id, username, role) VALUES (?, ?, ?)",
        ("test-user-123", "user_test", "user"),
    )
    conn.commit()
    conn.close()

    with _mock.patch("socket.getaddrinfo", side_effect=fake_getaddrinfo):
        r = client.post("/api/presets", headers=auth_headers, json={
            "name": "EncodingTest", "base_url": "https://api.example.com",
            "api_key": "sk-ENC-1", "model": "deepseek-chat", "context_length": 8192,
        })
    assert r.status_code == 201, r.get_data(as_text=True)
    pid = r.get_json()["id"]

    def fake_stream(llm_request, llm_config, on_delta=None, idle_timeout=None):
        if on_delta:
            on_delta("Café")
        return {"choices": [{"message": {"content": "Café"}}]}

    monkeypatch.setattr("routes.enhance._call_llm_stream_internal", fake_stream)
    resp = client.post("/api/keywords/llm-process/stream", headers=auth_headers,
                       json={"preset_id": pid, "instruction": "salut"})
    assert resp.status_code == 200
    ctype = resp.headers["Content-Type"].lower()
    assert ctype.startswith("application/x-ndjson")
    assert "charset=utf-8" in ctype, f"charset manquant : {ctype!r}"
    # Le corps reste du NDJSON lisible et accentué.
    evts = [json.loads(ln) for ln in resp.get_data(as_text=True).split("\n") if ln.strip()]
    assert any(e.get("status") == "delta" and e.get("text") == "Café" for e in evts)
    assert [e for e in evts if e.get("status") == "done"][-1]["output"] == "Café"
