"""TUNNEL INVERSE ComfyUI : le pack se connecte, AI-Helper lui confie les requêtes.

Contexte
--------
Le relais de dessin (``routes/comfy.py``) appelait le pack ComfyUI-AI-Helper en
HTTP DIRECT : cela suppose qu'AI-Helper peut JOINDRE le pack. Derrière une box
(NAT) un pack installé chez quelqu'un n'est pas joignable. Le tunnel inverse
renverse le sens de l'établissement de connexion : c'est le PACK qui ouvre un
LONG-POLL sortant vers AI-Helper, qui lui CONFIE les requêtes du relais. Le
chemin nominal du dessin ne dépend donc PLUS d'une URL ComfyUI configurée dans
AI-Helper (la config ``comfy_relays`` ne sert plus que de repli HTTP direct).

Contrat (le pack l'implémente en parallèle, ``aih/draw_tunnel.py``)
--------------------------------------------------------------
    GET  /api/comfy/tunnel/poll?wait=25&pack_id=<id>   Bearer <clé API>
         → 200 {FRAME requête} | 204 (rien dans le wait) | 401
    POST /api/comfy/tunnel/result                      Bearer <clé API>
         corps = FRAME résultat → 200 {"status":"ok"}

    FRAME requête : {"v":1,"id":"<uuid4>","method":"GET|POST",
                     "path":"/aih/draw/<jeton>","query":{...},
                     "headers":{"Content-Type":"..."},"body_b64":"..."|null,
                     "deadline_ms":30000}
    FRAME résultat : {"id":"<uuid4>","status":200,
                      "headers":{"Content-Type":"...","Content-Security-Policy":"..."},
                      "body_b64":"...","error":null}
    error ∈ {denied, local_timeout, too_large, null}

Le POLL vaut ENREGISTREMENT du tunnel : ``user_id`` = celui du Bearer,
``pack_id`` vient de la query, ``last_seen`` est remis à jour à chaque tour de
long-poll (donc pendant toute la durée de l'attente).

État EN MÉMOIRE (AI-Helper tourne en Flask ``threaded`` dans UN processus) :
perdu au redémarrage — le pack se reconnecte de lui-même. Aucun secret ne
transite par une frame : les en-têtes relayés sont filtrés par liste blanche
(:data:`RESULT_HEADERS`) et le jeton MCP du pack ne sort jamais d'AI-Helper.

Concurrence
-----------
Un objet unique ``threading.Condition`` protège le registre ET sert de
« signal » au long-poll : ``enqueue_job`` dépose un job et ``notify_all()``
réveille le poll en attente ; ``post_result`` remplit le job et réveille
l'appelant. Les attentes (côté requête et côté poll) se font DONC en dehors du
verrou, jamais sous celui-ci.
"""

import base64
import binascii
import collections
import logging
import re
import threading
import time
import uuid

logger = logging.getLogger('ai_helper')

# ── Contrat de frame ───────────────────────────────────────────────────

#: Version du protocole de frame (le pack doit parler la même).
FRAME_VERSION = 1
#: Méthodes admises dans une frame requête.
JOB_METHODS = ('GET', 'POST')
#: Motifs d'erreur admis dans une frame résultat (``None`` = succès).
FRAME_ERRORS = ('denied', 'local_timeout', 'too_large')
#: En-têtes d'une frame RÉSULTAT conservés (liste blanche stricte) : seule la
#: ``Content-Type`` est ensuite exploitée (le type binaire est revalidé par
#: liste blanche côté route) — défense en profondeur.
RESULT_HEADERS = (
    'Content-Type',
    'Content-Security-Policy',
    'Cache-Control',
    'X-Robots-Tag',
    'Referrer-Policy',
    'X-Content-Type-Options',
)

# ── Bornes ─────────────────────────────────────────────────────────────

#: Nombre maximal de jobs EN ATTENTE par tunnel (au-delà : ``TunnelBusy``).
MAX_QUEUE = 8
#: Durée de vie d'un job (secondes) : en file ou livré, il est jeté après ça.
JOB_TTL_S = 30.0
#: Un tunnel sans poll depuis ce délai est purgé (secondes) : c'est le filet de
#: sécurité d'un pack MORT (process tué, réseau coupé). Un pack VIVANT ne peut
#: pas être purgé : ``last_seen`` est remis à jour pendant toute l'attente du
#: long-poll (au moins une fois par seconde) ET à sa sortie, si bien qu'un
#: tunnel PERMANENT (``wait`` = 25 s, re-poll immédiat après un 204) ne laisse
#: jamais plus d'une seconde d'écart. Le seul trou est l'exécution d'une frame
#: chez le pack : bornée à 30 s (``deadline_ms``) + 10 s de dépôt du résultat,
#: donc très en-dessous de :data:`INACTIVE_TTL_S`.
INACTIVE_TTL_S = 60.0
#: Attente maximale d'un long-poll (secondes) — borne défensive de ``wait``.
MAX_POLL_WAIT_S = 25.0
#: Grâce accordée à un job quand AUCUN long-poll n'est en attente (secondes).
#: Un pack qui écoute le tunnel a TOUJOURS un poll en attente (``wait`` ≈ 25 s) :
#: sans poller, inutile de faire patienter l'appelant (et le téléphone) 35 s
#: avant de répondre 504. Dès qu'un poll arrive, le budget complet est réarmé.
POLLER_GRACE_S = 1.5
#: Plafond du CORPS binaire d'une frame REQUÊTE (octets DÉCODÉS) : le pack
#: plafonne la chaîne base64 à 16 Mio (``MAX_BODY_B64_CHARS``), soit 12 Mio
#: d'octets décodés — on aligne la borne sur les octets décodés pour refuser ICI
#: ce que le pack refuserait (et ne pas transformer un refus de REQUÊTE en
#: message de « réponse trop grosse »).
MAX_REQUEST_BYTES = 12 * 1024 * 1024
#: Plafond du CORPS binaire d'une frame RÉSULTAT (octets DÉCODÉS) — miroir du
#: ``MAX_RESPONSE_BYTES`` du pack (8 Mio).
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
#: Longueur maximale d'un ``pack_id`` (identifiant libre du pack, non secret).
MAX_PACK_ID_LEN = 64
#: Nombre maximal de paramètres de query dans une frame requête.
MAX_QUERY_PARAMS = 32

#: ``pack_id`` : caractères sûrs seulement (aucun secret, mais pas de bavardage).
_PACK_ID_RE = re.compile(r'[^A-Za-z0-9_.:-]')
#: Identifiant de job : uuid4 (ou tout identifiant opaque de la même famille).
_JOB_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}$')


# ── Erreurs ────────────────────────────────────────────────────────────

class TunnelError(Exception):
    """Base des erreurs du tunnel inverse."""


class TunnelInactive(TunnelError):
    """Aucun pack connecté (aucun tunnel actif) pour cet utilisateur."""


class TunnelBusy(TunnelError):
    """File du tunnel pleine (:data:`MAX_QUEUE` jobs déjà en attente)."""


class TunnelTimeout(TunnelError):
    """Aucun résultat dans le délai imparti."""


class FrameTooLarge(TunnelError):
    """Corps (ou frame) au-delà du plafond de frame."""


class FrameInvalid(TunnelError):
    """Frame illisible ou hors contrat."""


# ── État en mémoire ────────────────────────────────────────────────────

class _Job:
    """Un job confié au pack : sa frame, son événement de réveil, son résultat."""

    __slots__ = ('id', 'frame', 'created', 'event', 'result', 'closed')

    def __init__(self, frame):
        self.id = frame['id']
        self.frame = frame
        self.created = time.monotonic()
        #: Réveillé par ``post_result`` (``closed='ok'``), par l'expiration du
        #: TTL (``'expired'``) ou par la purge du tunnel (``'aborted'``).
        self.event = threading.Event()
        self.result = None
        self.closed = ''


class _Tunnel:
    """Tunnel d'UN utilisateur : identité du pack, file de jobs, job in-flight."""

    __slots__ = ('pack_id', 'last_seen', 'jobs', 'inflight', 'inflight_at', 'pollers',
                 'last_miss')

    def __init__(self):
        self.pack_id = ''
        #: ``time.monotonic()`` du dernier poll (mis à jour pendant l'attente).
        self.last_seen = time.monotonic()
        #: Nombre de long-polls EN ATTENTE (un pack vivant en a toujours un).
        self.pollers = 0
        #: Motif du DERNIER échec d'attente : ``''`` (aucun), ``no_poller`` (le
        #: pack n'écoutait pas) ou ``timeout`` (il écoutait mais n'a pas rendu
        #: son résultat dans le délai). Sert à ne pas confondre les deux.
        self.last_miss = ''
        self.jobs = collections.deque()
        #: 1 job in-flight par pack : le pack exécute UNE requête à la fois.
        self.inflight = None
        self.inflight_at = 0.0


class TunnelResult:
    """Frame RÉSULTAT normalisée : statut HTTP, en-têtes filtrés, corps binaire."""

    __slots__ = ('status', 'headers', 'body', 'error')

    def __init__(self, status=502, headers=None, body=b'', error=None):
        self.status = int(status)
        self.headers = dict(headers or {})
        self.body = bytes(body or b'')
        self.error = error


#: Verrou UNIQUE du registre ; sert aussi de ``Condition`` pour le long-poll.
_LOCK = threading.Condition(threading.RLock())
#: ``user_id`` → :class:`_Tunnel`.
_TUNNELS = {}
#: ``user_id`` → dernier état DÉCLARÉ par le pack (``{ready, reason, at}``) :
#: le pack dit s'il a pu ouvrir le tunnel (credentials + serveur local) au
#: moment où il enregistre le jeton de dessin. Conservé ici (et non en base)
#: car c'est un état d'EXÉCUTION, perdu avec le process comme le tunnel.
_PACK_STATES = {}
#: Durée de vie d'un état déclaré par le pack (secondes).
PACK_STATE_TTL_S = 600.0


# ── Utilitaires ────────────────────────────────────────────────────────

def clean_pack_id(raw):
    """Identifiant de pack nettoyé (caractères sûrs, longueur bornée)."""
    return _PACK_ID_RE.sub('', str(raw or '')).strip()[:MAX_PACK_ID_LEN]


def _b64_size(value):
    """Taille estimée (octets binaires) d'un corps base64, sans le décoder."""
    return max(0, (len(value) // 4) * 3)


def _clean_result_headers(raw):
    """En-têtes d'une frame résultat, filtrés par :data:`RESULT_HEADERS`."""
    out = {}
    if not isinstance(raw, dict):
        return out
    wanted = {name.lower(): name for name in RESULT_HEADERS}
    for name, value in raw.items():
        if not isinstance(name, str) or not isinstance(value, str):
            continue
        canon = wanted.get(name.strip().lower())
        if not canon:
            continue
        out[canon] = value.strip()[:512]
    return out


def _purge_pack_states_locked(now):
    """Oublie les états de pack trop anciens (appelée sous ``_LOCK``)."""
    for uid in [u for u, st in _PACK_STATES.items()
                if (now - st['at']) >= PACK_STATE_TTL_S]:
        _PACK_STATES.pop(uid, None)


def note_pack_state(user_id, ready, reason=''):
    """Enregistre ce que le PACK déclare de son tunnel (jamais un secret).

    Appelé par ``POST /api/comfy/draw-links`` : le pack y joint ``tunnel_ready``
    (vrai si la boucle de long-poll a pu démarrer) et ``tunnel_reason`` (code
    court : ``no_api_key``, ``no_loopback``…). Le relais peut alors dire
    POURQUOI aucun tunnel ne se présentera, au lieu de laisser l'appelant
    attendre puis répondre « n'a pas répondu à temps ».

    Args:
        user_id (str): propriétaire du pack (Bearer qui a enregistré le jeton).
        ready (bool): le pack a-t-il pu ouvrir le tunnel ?
        reason (str): code court du motif quand ``ready`` est faux (vide sinon).
    """
    user_id = str(user_id or '').strip()
    if not user_id:
        return
    with _LOCK:
        now = time.monotonic()
        _purge_pack_states_locked(now)
        _PACK_STATES[user_id] = {
            'ready': bool(ready),
            'reason': clean_pack_id(reason),
            'at': now,
        }


def _build_request_frame(frame, timeout):
    """Frame REQUÊTE complétée (``v``, ``id`` uuid4, ``deadline_ms``), validée.

    Raises:
        FrameInvalid: hors contrat (méthode, chemin, corps…).
        FrameTooLarge: corps de la REQUÊTE au-delà de :data:`MAX_REQUEST_BYTES`.
    """
    if not isinstance(frame, dict):
        raise FrameInvalid("frame requête illisible")

    method = str(frame.get('method') or 'GET').strip().upper()
    if method not in JOB_METHODS:
        raise FrameInvalid("méthode hors contrat")

    path = frame.get('path')
    if not isinstance(path, str) or not path.startswith('/') or '://' in path \
            or '\n' in path or '\r' in path or len(path) > 512:
        raise FrameInvalid("chemin hors contrat")

    query = frame.get('query') or {}
    if not isinstance(query, dict) or len(query) > MAX_QUERY_PARAMS:
        raise FrameInvalid("query hors contrat")
    clean_query = {str(k)[:64]: str(v)[:512] for k, v in query.items()}

    headers = frame.get('headers') or {}
    if not isinstance(headers, dict):
        raise FrameInvalid("en-têtes hors contrat")
    clean_headers = {}
    for name, value in headers.items():
        if isinstance(name, str) and isinstance(value, str) and name.strip():
            # Seul ``Content-Type`` est utile côté pack : le reste (dont toute
            # trace d'authentification) ne sort pas d'ici.
            if name.strip().lower() == 'content-type':
                clean_headers['Content-Type'] = value.strip()[:256]

    body_b64 = frame.get('body_b64')
    if body_b64 is not None:
        if not isinstance(body_b64, str):
            raise FrameInvalid("« body_b64 » doit être une chaîne ou null")
        if _b64_size(body_b64) > MAX_REQUEST_BYTES:
            raise FrameTooLarge("corps de requête au-delà du plafond")
    else:
        body_b64 = None

    deadline_ms = frame.get('deadline_ms')
    if isinstance(deadline_ms, bool) or not isinstance(deadline_ms, int) \
            or not (1000 <= deadline_ms <= 30000):
        try:
            budget = float(timeout)
        except (TypeError, ValueError):
            budget = 8.0
        deadline_ms = int(max(1.0, min(budget, 30.0)) * 1000)

    frame_id = frame.get('id')
    if not isinstance(frame_id, str) or not _JOB_ID_RE.match(frame_id.strip()):
        frame_id = str(uuid.uuid4())
    else:
        frame_id = frame_id.strip()

    return {
        'v': FRAME_VERSION,
        'id': frame_id,
        'method': method,
        'path': path,
        'query': clean_query,
        'headers': clean_headers,
        'body_b64': body_b64,
        'deadline_ms': deadline_ms,
    }


# ── Purge / expiration (toujours appelées sous ``_LOCK``) ──────────────

def _close_job(job, state):
    """Ferme un job (une seule fois) et réveille l'appelant en attente."""
    if job is None or job.closed:
        return
    job.closed = state
    job.event.set()


def _expire_locked(tunnel, now):
    """Jette les jobs périmés (TTL :data:`JOB_TTL_S`) d'un tunnel."""
    while tunnel.jobs and (now - tunnel.jobs[0].created) >= JOB_TTL_S:
        _close_job(tunnel.jobs.popleft(), 'expired')
    if tunnel.inflight is not None and (now - tunnel.inflight_at) >= JOB_TTL_S:
        job = tunnel.inflight
        tunnel.inflight = None
        tunnel.inflight_at = 0.0
        _close_job(job, 'expired')


def _purge_locked(now):
    """Supprime les tunnels inactifs (aucun poll depuis :data:`INACTIVE_TTL_S`)."""
    perimes = [uid for uid, tun in _TUNNELS.items()
                if (now - tun.last_seen) >= INACTIVE_TTL_S]
    for uid in perimes:
        tunnel = _TUNNELS.pop(uid, None)
        if tunnel is None:
            continue
        for job in list(tunnel.jobs):
            _close_job(job, 'aborted')
        tunnel.jobs.clear()
        inflight = tunnel.inflight
        tunnel.inflight = None
        tunnel.inflight_at = 0.0
        _close_job(inflight, 'aborted')


# ── API publique ───────────────────────────────────────────────────────

def reset():
    """Vide le registre des tunnels (tests ; réveille les appelants en attente)."""
    with _LOCK:
        for tunnel in _TUNNELS.values():
            for job in list(tunnel.jobs):
                _close_job(job, 'aborted')
            tunnel.jobs.clear()
            inflight = tunnel.inflight
            tunnel.inflight = None
            tunnel.inflight_at = 0.0
            _close_job(inflight, 'aborted')
        _TUNNELS.clear()
        _PACK_STATES.clear()
        _LOCK.notify_all()


def tunnel_active(user_id):
    """Vrai si un pack est CONNECTÉ (poll récent) pour cet utilisateur."""
    user_id = str(user_id or '').strip()
    if not user_id:
        return False
    now = time.monotonic()
    with _LOCK:
        _purge_locked(now)
        tunnel = _TUNNELS.get(user_id)
        return bool(tunnel and (now - tunnel.last_seen) < INACTIVE_TTL_S)


def tunnel_status(user_id):
    """Vue PUBLIQUE (sans secret) du tunnel d'un utilisateur, pour l'UI.

    Returns:
        dict: ``{'active': bool, 'last_seen': float | None, 'pack_id': str,
            'polling': bool, 'pack_ready': bool | None, 'pack_reason': str,
            'last_miss': str}`` —
            ``last_seen`` est un epoch (secondes), ``None`` sans tunnel ;
            ``polling`` dit qu'un pack ÉCOUTE à cet instant (un long-poll en
            attente, ou un job en cours d'exécution chez lui) — un tunnel
            « actif » mais sans poller ne répondra pas ;
            ``pack_ready``/``pack_reason`` reprennent ce que le pack a DÉCLARÉ
            de son tunnel (``None``/``''`` s'il n'a rien dit) ; ``last_miss``
            est le motif du dernier échec d'attente (``''``, ``no_poller`` ou
            ``timeout``) : c'est lui qui distingue « le pack n'écoute pas » de
            « le pack n'a pas répondu à temps ».
    """
    user_id = str(user_id or '').strip()
    now = time.monotonic()
    with _LOCK:
        _purge_locked(now)
        _purge_pack_states_locked(now)
        declared = _PACK_STATES.get(user_id) if user_id else None
        tunnel = _TUNNELS.get(user_id) if user_id else None
        pack_ready = declared['ready'] if declared else None
        pack_reason = declared['reason'] if declared else ''
        if tunnel is None:
            return {'active': False, 'last_seen': None, 'pack_id': '',
                    'polling': False, 'pack_ready': pack_ready,
                    'pack_reason': pack_reason, 'last_miss': ''}
        age = max(0.0, now - tunnel.last_seen)
        return {
            'active': age < INACTIVE_TTL_S,
            'last_seen': round(time.time() - age, 3),
            'pack_id': tunnel.pack_id,
            'polling': tunnel.pollers > 0 or tunnel.inflight is not None,
            'pack_ready': pack_ready,
            'pack_reason': pack_reason,
            'last_miss': tunnel.last_miss,
        }


def enqueue_job(user_id, frame, timeout=8.0):
    """Met un job en file pour le pack de ``user_id`` et ATTEND son résultat.

    Args:
        user_id (str): propriétaire du pack (``g.user_id`` ou propriétaire du
            jeton de dessin).
        frame (dict): frame REQUÊTE sans ``v``/``id``/``deadline_ms`` (posés
            ici) : ``method``, ``path``, ``query``, ``headers``, ``body_b64``.
        timeout (float): budget d'attente du serveur, en secondes.

    Returns:
        TunnelResult: résultat normalisé (``error`` éventuellement non nul).

    Raises:
        TunnelInactive: aucun pack connecté pour cet utilisateur.
        TunnelBusy: :data:`MAX_QUEUE` jobs déjà en attente.
        TunnelTimeout: pas de résultat dans ``timeout`` secondes.
        FrameTooLarge: corps de la REQUÊTE au-delà de :data:`MAX_REQUEST_BYTES`.
        FrameInvalid: frame hors contrat.
    """
    user_id = str(user_id or '').strip()
    if not user_id:
        raise TunnelInactive("utilisateur inconnu")
    job_frame = _build_request_frame(frame, timeout)
    try:
        budget = float(timeout)
    except (TypeError, ValueError):
        budget = 8.0
    if not (budget > 0):  # NaN inclus
        budget = 0.0

    now = time.monotonic()
    with _LOCK:
        _purge_locked(now)
        tunnel = _TUNNELS.get(user_id)
        if tunnel is None:
            raise TunnelInactive("aucun tunnel actif pour cet utilisateur")
        _expire_locked(tunnel, now)
        if len(tunnel.jobs) >= MAX_QUEUE:
            raise TunnelBusy("file du tunnel pleine")
        job = _Job(job_frame)
        tunnel.jobs.append(job)
        _LOCK.notify_all()

    had_poller = _wait_for_result(job, tunnel, budget)

    with _LOCK:
        if job.closed == 'ok' and job.result is not None:
            return job.result
        # Abandon : le job ne doit PAS être livré plus tard au pack.
        try:
            tunnel.jobs.remove(job)
        except ValueError:
            pass  # déjà livré (in-flight) ou déjà retiré
        if tunnel.inflight is job:
            tunnel.inflight = None
            tunnel.inflight_at = 0.0
        etat = job.closed
        if etat == 'ok':
            tunnel.last_miss = ''
        else:
            tunnel.last_miss = 'timeout' if had_poller else 'no_poller'
    if etat == 'aborted':
        raise TunnelInactive("tunnel fermé pendant l'attente")
    raise TunnelTimeout("le pack n'a pas répondu dans le délai")


def _wait_for_result(job, tunnel, budget):
    """Attend le résultat de ``job`` au plus ``budget`` secondes.

    Le budget est ÉCOURTÉ à :data:`POLLER_GRACE_S` tant qu'AUCUN long-poll
    n'est en attente pour ce tunnel : un pack qui écoute a toujours un poll en
    attente (``wait`` ≈ 25 s), donc une file sans poller signifie « le pack ne
    répondra pas » — inutile de faire attendre l'appelant 35 s. Dès qu'un poll
    se met en attente, le budget complet est réarmé.

    Returns:
        bool: ``True`` si un pack ÉCOUTAIT le tunnel (un long-poll en attente
            ou un job en cours chez lui) pendant l'attente — ``False`` si
            personne n'a jamais écouté (le job est alors resté EN FILE).
    """
    deadline = time.monotonic() + budget
    with _LOCK:
        had_poller = tunnel.pollers > 0 or tunnel.inflight is not None
    idle_deadline = deadline if had_poller else time.monotonic() + POLLER_GRACE_S
    while True:
        remaining = min(deadline, idle_deadline) - time.monotonic()
        if remaining <= 0:
            return had_poller
        job.event.wait(min(remaining, 0.25))
        if job.closed:
            return had_poller
        with _LOCK:
            if tunnel.pollers > 0 or tunnel.inflight is not None:
                had_poller = True
                idle_deadline = deadline


def poll(user_id, pack_id, wait_s=0.0):
    """LONG-POLL du pack : enregistre le tunnel et sert le prochain job.

    Le poll VAUT ENREGISTREMENT (``user_id`` du Bearer, ``pack_id`` de la query)
    et remet ``last_seen`` à jour — y compris pendant l'attente.

    Args:
        user_id (str): utilisateur authentifié (Bearer).
        pack_id (str): identifiant libre du pack (info UI, jamais un secret).
        wait_s (float): durée d'attente maximale (bornée à
            :data:`MAX_POLL_WAIT_S`).

    Returns:
        dict | None: la frame REQUÊTE à exécuter, ou ``None`` (204 : rien dans
            le wait).
    """
    user_id = str(user_id or '').strip()
    if not user_id:
        return None
    try:
        wait_s = float(wait_s if wait_s is not None else 0.0)
    except (TypeError, ValueError):
        wait_s = 0.0
    if not (wait_s > 0):  # NaN inclus
        wait_s = 0.0
    wait_s = min(wait_s, MAX_POLL_WAIT_S)
    pack_id = clean_pack_id(pack_id)

    deadline = time.monotonic() + wait_s
    with _LOCK:
        now = time.monotonic()
        _purge_locked(now)
        tunnel = _TUNNELS.get(user_id)
        if tunnel is None:
            tunnel = _Tunnel()
            _TUNNELS[user_id] = tunnel
        if pack_id:
            tunnel.pack_id = pack_id
        tunnel.last_seen = now
        # Compté pendant TOUTE l'attente : ``enqueue_job`` s'en sert pour
        # savoir si un pack écoute réellement le tunnel.
        tunnel.pollers += 1
        try:
            while True:
                now = time.monotonic()
                _expire_locked(tunnel, now)
                if tunnel.inflight is None and tunnel.jobs:
                    job = tunnel.jobs.popleft()
                    tunnel.inflight = job
                    tunnel.inflight_at = now
                    return dict(job.frame)
                remaining = deadline - now
                if remaining <= 0:
                    return None
                _LOCK.wait(timeout=min(remaining, 1.0))
                tunnel.last_seen = time.monotonic()
        finally:
            tunnel.pollers = max(0, tunnel.pollers - 1)
            tunnel.last_seen = time.monotonic()


def post_result(user_id, frame):
    """Enregistre la frame RÉSULTAT du pack pour le job in-flight.

    Args:
        user_id (str): utilisateur authentifié (Bearer).
        frame (dict): frame RÉSULTAT (``{id,status,headers,body_b64,error}``).

    Returns:
        bool: ``True`` si le résultat a été remis au job en attente, ``False``
            si aucun job correspondant n'est in-flight (résultat tardif, doublon
            ou inconnu — le pack reçoit quand même 200).

    Raises:
        FrameInvalid: frame hors contrat.
        FrameTooLarge: corps de la RÉPONSE au-delà de :data:`MAX_RESPONSE_BYTES`
            — le job en attente est alors soldé en ``error='too_large'`` (la
            route répond 413 sans rester bloquée).
    """
    user_id = str(user_id or '').strip()
    if not isinstance(frame, dict):
        raise FrameInvalid("frame résultat illisible")
    job_id = str(frame.get('id') or '').strip()
    if not _JOB_ID_RE.match(job_id):
        raise FrameInvalid("« id » de frame invalide")

    error = frame.get('error')
    if error in (None, ''):
        error = None
    elif error not in FRAME_ERRORS:
        raise FrameInvalid("« error » hors contrat")

    # Décodage HORS verrou (jusqu'à 8 Mio) : on ne bloque pas le registre.
    body = b''
    headers = {}
    status = 502
    too_large = False
    raw_b64 = frame.get('body_b64')
    if raw_b64 is not None:
        if not isinstance(raw_b64, str):
            raise FrameInvalid("« body_b64 » doit être une chaîne ou null")
        if _b64_size(raw_b64) > MAX_RESPONSE_BYTES:
            too_large = True
        else:
            try:
                body = base64.b64decode(raw_b64)
            except (binascii.Error, ValueError):
                raise FrameInvalid("« body_b64 » n'est pas du base64")
            if len(body) > MAX_RESPONSE_BYTES:
                too_large = True
    if error is None and not too_large:
        raw_status = frame.get('status')
        if isinstance(raw_status, bool):
            raise FrameInvalid("« status » invalide")
        try:
            status = int(raw_status)
        except (TypeError, ValueError):
            raise FrameInvalid("« status » invalide")
        if not (100 <= status <= 599):
            raise FrameInvalid("« status » hors bornes")
        headers = _clean_result_headers(frame.get('headers'))

    result = TunnelResult(status, headers, b'' if too_large else body,
                          error='too_large' if too_large else error)

    with _LOCK:
        now = time.monotonic()
        _purge_locked(now)
        tunnel = _TUNNELS.get(user_id)
        if tunnel is None:
            return False
        tunnel.last_seen = now
        inflight = tunnel.inflight
        if inflight is None or inflight.id != job_id:
            # Résultat tardif (l'appelant a abandonné) ou inconnu : ignoré.
            return False
        tunnel.inflight = None
        tunnel.inflight_at = 0.0
        inflight.result = result
        _close_job(inflight, 'ok')

    if too_large:
        raise FrameTooLarge("corps de frame résultat au-delà du plafond")
    return True
