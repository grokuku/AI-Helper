/* ═══════════════════════════════════════════════════════════════════════════
 * Adaptateur de la brique VENDUE `holaf-image-editor` (vendor/holaf/).
 * ─────────────────────────────────────────────────────────────────────────────
 * Pourquoi cet adaptateur existe : la brique `holaf-image-editor` est un module
 * PUR qui ne pose VOLONTAIREMENT aucun global (`window` est interdit dans sa
 * source, verrouillé par `holaf-lib/tests/holaf-image-editor.test.js`) alors
 * que la galerie web (`app-gallery.js`) est un script classique qui consomme
 * `window.HolafXxx`. Cet adaptateur est le SEUL endroit qui expose le module
 * (gelé) sous `window.HolafImageEditor`, sur le motif des autres briques.
 *
 * La copie vendorée n'est JAMAIS éditée à la main : propagation par
 * `holaf-lib/scripts/holaf install imageeditor <dest>`.
 * ═══════════════════════════════════════════════════════════════════════════ */
import HolafImageEditor from "../vendor/holaf/holaf-image-editor.js";

// Exposition globale pour les scripts classiques de la page (pattern du kit).
// `HolafImageEditor` est déjà gelé par la brique ; on gèle le module exporté
// par sécurité (aucun consommateur ne peut muter le contrat).
const api = Object.freeze(HolafImageEditor);
if (typeof window !== "undefined") {
    window.HolafImageEditor = api;
}

export default api;
