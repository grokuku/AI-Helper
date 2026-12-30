"""Politique anti-SSRF partagée pour les appels sortants (LLM, relais ComfyUI…).

Ce module centralise la validation des URLs de fournisseurs LLM utilisée par
les routes presets (sondes ``list-models`` / ``detect-context``) ET par la
détection de fenêtre de contexte (``_get_model_context``, routes/enhance.py).
Aucune duplication de la politique : une seule implémentation, un seul opt-in.

Il expose AUSSI le moteur GÉNÉRIQUE ``validate_base_url`` (politique
paramétrée : opt-in d'hôtes, http autorisé ou non, réseaux interdits en dur,
port libre ou non), réutilisé tel quel par ``security/comfy_url.py`` pour les
base_url ComfyUI saisies par un NON-ADMIN. Les règles LLM historiques ne
changent pas d'un iota : ``_validate_llm_base_url`` est une simple
instanciation du moteur avec la politique LLM.

Règles LLM (inchangées, extraites telles quelles de ``routes/presets.py``) :
- https:// uniquement, sauf hôte privé opt-in ou ``AIH_ALLOW_HTTP_LLM=1`` ;
- pas de credentials embarquées (user:pass@) ;
- port standard (443/80), sauf hôte privé opt-in ;
- hôte : pas d'IP privée/loopback/link-local, ni de DNS rebinding (toutes les
  IP résolues sont vérifiées) ;
- opt-in par variables d'environnement ``AIH_ALLOW_PRIVATE_LLM_HOSTS`` (LLM
  locaux type Ollama/LM Studio) et ``AIH_ALLOW_HTTP_LLM``.
"""

import ipaddress
import os
import socket
from urllib.parse import urljoin, urlparse

# ── Protection anti-SSRF (appels LLM sortants) ───────────────────────

_PRIVATE_NETWORKS = (
    ipaddress.ip_network('0.0.0.0/8'),
    ipaddress.ip_network('10.0.0.0/8'),
    ipaddress.ip_network('100.64.0.0/10'),   # CGNAT
    ipaddress.ip_network('127.0.0.0/8'),
    ipaddress.ip_network('169.254.0.0/16'),  # link-local
    ipaddress.ip_network('172.16.0.0/12'),
    ipaddress.ip_network('192.168.0.0/16'),
    ipaddress.ip_network('::/128'),
    ipaddress.ip_network('::1/128'),
    ipaddress.ip_network('::ffff:0:0/96'),   # IPv4-mapped IPv6
    ipaddress.ip_network('fc00::/7'),        # ULA
    ipaddress.ip_network('fe80::/10'),       # link-local IPv6
)

#: Valeurs d'opt-in signifiant « TOUT hôte privé est autorisé » (joker).
_WILDCARD_OPTIN = frozenset({'*', '1', 'true', 'oui', 'yes', 'all'})


_MAX_REDIRECTS = 3


# Message actionnable (sans détail réseau) expliquant comment autoriser un LLM
# local/privé. Partagé par les erreurs HTTP (presets) et les logs (enhance).
LLM_URL_OPTIN_HINT = (
    "Pour un LLM local/privé (Ollama, LM Studio, vLLM…), autorisez son hôte via "
    "AIH_ALLOW_PRIVATE_LLM_HOSTS (ex. AIH_ALLOW_PRIVATE_LLM_HOSTS=localhost,192.168.1.20) "
    "et, pour du http://, ajoutez AIH_ALLOW_HTTP_LLM=1."
)


def _is_private_ip(ip_str):
    """True si l'adresse est privée/loopback/link-local (ou non parsable)."""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return True  # non parsable → refuser par défaut
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped  # ::ffff:127.0.0.1 → vérifier la forme IPv4
    return any(ip in net for net in _PRIVATE_NETWORKS)


# ── Moteur GÉNÉRIQUE (politique paramétrée) ──────────────────────────

def parse_host_list(raw):
    """Liste d'opt-in (chaîne « a,b,c ») → ensemble normalisé en minuscules."""
    return {h.strip().lower() for h in str(raw or '').split(',') if h.strip()}


def _opt_in_private_hosts():
    """Hôtes privés explicitement autorisés (LLM locaux type ollama).

    Variable d'environnement ``AIH_ALLOW_PRIVATE_LLM_HOSTS`` : liste de
    hostnames/IP séparés par des virgules. Toujours vide par défaut.
    """
    return parse_host_list(os.environ.get('AIH_ALLOW_PRIVATE_LLM_HOSTS', ''))


def _is_ip_literal(host):
    """Vrai si ``host`` est déjà une adresse IP littérale."""
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


def _resolved_ips(host):
    """IPs d'un hôte : lui-même s'il est littéral, sinon la résolution DNS.

    Returns:
        list[str] | None: les IP (jamais vide), ou ``None`` si la résolution
            échoue (hôte introuvable / DNS muet).
    """
    host = str(host or '').lower()
    if not host:
        return None
    if _is_ip_literal(host):
        return [host]
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return None
    ips = [info[4][0] for info in infos if info and info[4]]
    return ips or None


def _ip_in_entries(ip_str, entries):
    """Vrai si l'IP est couverte par une entrée d'opt-in (IP littérale ou CIDR)."""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    candidates = (ip, ip.ipv4_mapped) if (ip.version == 6 and ip.ipv4_mapped) else (ip,)
    for entry in entries:
        try:
            network = ipaddress.ip_network(entry, strict=False)
        except ValueError:
            continue
        if any(candidate.version == network.version and candidate in network
               for candidate in candidates):
            return True
    return False


def _ip_in_networks(ip_str, networks):
    """Vrai si l'IP appartient à l'un des réseaux fournis (comparaison par version)."""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    candidates = (ip, ip.ipv4_mapped) if (ip.version == 6 and ip.ipv4_mapped) else (ip,)
    for network in networks:
        if any(candidate.version == network.version and candidate in network
               for candidate in candidates):
            return True
    return False


def host_allowed(host, opt_in_hosts=()):
    """Vrai si l'hôte peut être ciblé, selon une liste d'opt-in donnée.

    Vérifie : IP littérale non privée, ou hostname dont TOUTES les IP résolues
    sont publiques (anti DNS-rebinding). Un hôte (nom, IP, CIDR ou joker)
    présent dans ``opt_in_hosts`` est toujours accepté (opt-in admin).

    Args:
        host (str): nom d'hôte ou IP littérale.
        opt_in_hosts (Iterable[str]): liste d'opt-in (noms/IP/CIDR/joker).

    Returns:
        bool: ``True`` si l'hôte est acceptable.
    """
    host = str(host or '').lower()
    entries = {str(e).strip().lower() for e in (opt_in_hosts or ()) if str(e).strip()}
    if host in entries or (entries & _WILDCARD_OPTIN):
        return True
    ips = _resolved_ips(host)
    if not ips:
        return False
    if any(_ip_in_entries(ip, entries) for ip in ips):
        return True
    return all(not _is_private_ip(ip) for ip in ips)


def _host_allowed(host):
    """``host_allowed`` avec la politique LLM (opt-in ``AIH_ALLOW_PRIVATE_LLM_HOSTS``)."""
    return host_allowed(host, _opt_in_private_hosts())


def validate_base_url(base_url, opt_in_hosts=(), allow_http=False, forbid_private=True,
                      allow_nonstandard_port=False, forbidden_networks=()):
    """Valide une URL de base avant appel sortant (anti-SSRF), politique paramétrée.

    Args:
        base_url (str): URL à valider.
        opt_in_hosts (Iterable[str]): hôtes/IP/CIDR/joker explicitement
            autorisés par l'admin (``*`` ou ``1`` = tout hôte privé).
        allow_http (bool): autorise ``http://`` pour un hôte NON opt-in.
        forbid_private (bool): refuse les IP privées/loopback/link-local hors
            opt-in (anti DNS-rebinding : TOUTES les IP résolues sont vérifiées).
        allow_nonstandard_port (bool): autorise un port non standard (443/80)
            pour un hôte NON opt-in.
        forbidden_networks (Iterable[ipaddress._BaseNetwork]): réseaux interdits
            EN DUR — refusés même pour un hôte opt-in (ex. 169.254.0.0/16).

    Returns:
        str | None: un message d'erreur court (jamais l'URL ni une IP), ou
            ``None`` si l'URL est acceptée.
    """
    try:
        parsed = urlparse(str(base_url or ''))
    except ValueError:
        return "URL invalide"
    if parsed.scheme not in ('http', 'https'):
        return "URL non supportée (https requis)"
    if parsed.username or parsed.password:
        return "Credentials embarquées interdites"
    host = (parsed.hostname or '').lower()
    if not host:
        return "Hôte manquant"

    entries = {str(e).strip().lower() for e in (opt_in_hosts or ()) if str(e).strip()}
    wildcard = bool(entries & _WILDCARD_OPTIN)

    ips = _resolved_ips(host)
    # L'hôte est-il couvert par l'opt-in ? Nom tel quel, joker, ou (pour un
    # CIDR) l'une des IP résolues.
    opt_in = wildcard or host in entries or bool(
        ips and any(_ip_in_entries(ip, entries) for ip in ips)
    )
    if parsed.scheme == 'http' and not opt_in and not allow_http:
        return "URL non supportée (https requis)"

    # Réseaux interdits EN DUR : refusés même avec un opt-in (métadonnées cloud…).
    if forbidden_networks:
        for ip in (ips or []):
            if _ip_in_networks(ip, forbidden_networks):
                return "Hôte refusé (adresse interdite)"

    if opt_in:
        return None

    if not ips:
        return "Hôte refusé (adresse privée ou introuvable)"
    if forbid_private and any(_is_private_ip(ip) for ip in ips):
        return "Hôte refusé (adresse privée ou introuvable)"
    if not allow_nonstandard_port:
        default_port = 443 if parsed.scheme == 'https' else 80
        if parsed.port is not None and parsed.port != default_port:
            return "Port non autorisé"
    return None


def _validate_llm_base_url(base_url):
    """Valide un base_url d'API LLM avant appel sortant (anti-SSRF).

    Retourne un message d'erreur (str) ou ``None`` si l'URL est acceptée.
    Règles :
    - https:// uniquement (http:// si hôte privé opt-in ou AIH_ALLOW_HTTP_LLM=1)
    - pas de credentials embarquées (user:pass@)
    - port standard (443/80), sauf hôte privé opt-in
    - hôte : pas d'IP privée/loopback/link-local, ni de DNS rebinding
      (toutes les IP résolues sont vérifiées)
    """
    return validate_base_url(
        base_url,
        opt_in_hosts=_opt_in_private_hosts(),
        allow_http=os.environ.get('AIH_ALLOW_HTTP_LLM', '') == '1',
        forbid_private=True,
        allow_nonstandard_port=False,
        forbidden_networks=(),
    )


def _safe_llm_get(url, headers, timeout=(5, 10)):
    """GET HTTP avec validation anti-SSRF, redirection par redirection.

    Lève ``ValueError`` (message générique, sans détail réseau) si un hôte
    est refusé ou si le nombre maximal de redirections est dépassé.
    """
    import requests
    current = url
    for _ in range(_MAX_REDIRECTS + 1):
        err = _validate_llm_base_url(current)
        if err:
            raise ValueError(f"Hôte refusé : {err}")
        resp = requests.get(current, headers=headers, timeout=timeout, allow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get('Location')
            if not loc:
                raise ValueError("Redirection sans destination")
            current = urljoin(current, loc)
            continue
        return resp
    raise ValueError("Trop de redirections")


def _safe_llm_post(url, json_payload, headers, timeout=(5, 10)):
    """POST HTTP avec validation anti-SSRF (pas de suivi de redirection).

    Mêmes règles que ``_safe_llm_get`` pour l'hôte (IP privée interdites sauf
    opt-in ``AIH_ALLOW_PRIVATE_LLM_HOSTS``, anti DNS-rebinding, https requis).
    Une redirection sur un POST est traitée comme un échec (conservateur).
    """
    import requests
    err = _validate_llm_base_url(url)
    if err:
        raise ValueError(f"Hôte refusé : {err}")
    return requests.post(url, json=json_payload, headers=headers,
                         timeout=timeout, allow_redirects=False)
