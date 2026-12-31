"""Politique anti-SSRF du relais ComfyUI PAR UTILISATEUR.

Un utilisateur NON-ADMIN peut saisir sa propre URL de pack ComfyUI : cette
valeur déclenche des appels serveur→cible (relais de dessin, monitoring,
prévisualisation). Elle n'est donc PAS digne de confiance, contrairement au
réglage GLOBAL ``comfy_base_url`` (saisi par un admin ⇒ « admin = confiance »,
politique inchangée : ``http://`` accepté, port libre, aucun contrôle d'hôte).

Moteur : ``security/llm_url.py::validate_base_url`` (une seule implémentation
anti-SSRF dans le projet). Ici, seule la POLITIQUE diffère :

  - ``https://`` obligatoire, SAUF si l'hôte est dans l'opt-in admin ;
  - interdits EN DUR, même avec opt-in : ``169.254.0.0/16`` (link-local /
    métadonnées cloud) et les credentials embarquées (``user:pass@``) ;
  - hors opt-in : aucune IP privée/loopback/link-local (anti DNS-rebinding :
    TOUTES les IP résolues sont vérifiées) ;
  - port libre (un pack ComfyUI écoute rarement sur 443) ;
  - opt-in admin : variable d'environnement ``AIH_ALLOW_PRIVATE_COMFY_HOSTS``
    ET réglage ``app_settings`` ``comfy_allow_private_hosts`` (liste d'hôtes /
    IP / CIDR séparés par des virgules ; ``*`` ou ``1`` = tout hôte privé).

Aucun message d'erreur ne reflète l'URL ni une IP résolue.
"""

import ipaddress
import os

from security.llm_url import parse_host_list, validate_base_url

#: Variable d'environnement listant les hôtes privés autorisés (opt-in admin).
ENV_ALLOW_PRIVATE = 'AIH_ALLOW_PRIVATE_COMFY_HOSTS'

#: Clé ``app_settings`` équivalente (saisie par l'admin dans l'UI).
SETTING_ALLOW_PRIVATE = 'comfy_allow_private_hosts'

#: Réseaux interdits EN DUR : refusés même pour un hôte opt-in. Le link-local
#: est l'adresse des métadonnées des fournisseurs cloud — jamais un pack ComfyUI.
HARD_FORBIDDEN_NETWORKS = (
    ipaddress.ip_network('169.254.0.0/16'),
    ipaddress.ip_network('fe80::/10'),
)

#: Message actionnable joint aux 400 (sans jamais refléter l'URL saisie).
COMFY_URL_OPTIN_HINT = (
    "Une URL de pack ComfyUI doit être en https:// vers un hôte public. Pour un "
    "pack sur votre réseau local, demandez à l'administrateur d'ajouter son hôte "
    "dans « Hôtes privés autorisés » (réglage comfy_allow_private_hosts) ou via la "
    "variable d'environnement AIH_ALLOW_PRIVATE_COMFY_HOSTS "
    "(ex. AIH_ALLOW_PRIVATE_COMFY_HOSTS=192.168.1.20,comfy.local)."
)


def opt_in_hosts(setting_value=''):
    """Hôtes privés autorisés par l'admin (env ∪ réglage ``app_settings``).

    Args:
        setting_value (str): valeur brute du réglage ``comfy_allow_private_hosts``
            (liste d'hôtes/IP/CIDR séparés par des virgules, ou ``1``/``*`` =
            tout hôte privé).

    Returns:
        set[str]: ensemble normalisé (minuscules) d'entrées d'opt-in.
    """
    entries = parse_host_list(os.environ.get(ENV_ALLOW_PRIVATE, ''))
    entries |= parse_host_list(setting_value)
    return entries


def validate_comfy_url(base_url, setting_value=''):
    """Valide une ``base_url`` de pack saisie par un utilisateur (anti-SSRF).

    Args:
        base_url (str): URL saisie (ex. ``https://comfy.holaf.fr``).
        setting_value (str): valeur brute du réglage admin
            ``comfy_allow_private_hosts``.

    Returns:
        str | None: un message d'erreur court et actionnable, ou ``None`` si
            l'URL est acceptée.
    """
    return validate_base_url(
        base_url,
        opt_in_hosts=opt_in_hosts(setting_value),
        allow_http=False,
        forbid_private=True,
        allow_nonstandard_port=True,
        forbidden_networks=HARD_FORBIDDEN_NETWORKS,
    )


def comfy_url_error_message(error):
    """Message 400 complet (cause + marche à suivre) pour un refus d'URL."""
    return f"URL de pack ComfyUI refusée : {error}. {COMFY_URL_OPTIN_HINT}"
