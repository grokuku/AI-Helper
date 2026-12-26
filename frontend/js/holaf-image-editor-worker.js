/* ═══════════════════════════════════════════════════════════════════════════
 * holaf-image-editor-worker.js — rendu d'APERÇU de l'éditeur d'image HORS du
 * fil principal (Worker module, `new Worker(url, { type: 'module' })`).
 * ─────────────────────────────────────────────────────────────────────────────
 * Pourquoi : mesuré sur une source d'aperçu réelle (1024×1024), la brique
 * `holaf-image-editor` coûte 63 ms pour 1 contrôle, 350 ms pour 4 et 1,9 s
 * pour 16 passes — un calcul SYNCHRONE de cette taille sur le fil principal
 * gèle les curseurs. Le calcul part donc dans ce Worker ; le fil principal ne
 * fait plus que poster la demande et recopier le résultat (`putImageData`).
 *
 * Protocole (messages structurés, transfert du tampon de sortie) :
 *   → { type: 'source', full: {w,h,rgba}, reduced: {w,h,rgba}|null }
 *       poussée UNE FOIS par ouverture (le Worker garde la source) ;
 *   → { type: 'masks', masks: {id: {gray,w,h}} }
 *       masques poussés UNE FOIS PAR RÉVISION (plus de clone de 786 Ko à
 *       chaque demande) ; le Worker les garde pour les rendus `final` ;
 *   → { type: 'render', seq, gen, mode: 'fast'|'final', edits, emptyMasks? }
 *       `fast`   : rendu sur la source RÉDUITE (pendant un mouvement) ; les
 *                  masques NON VIDES sont interdits dans ce mode ; `emptyMasks`
 *                  liste les ids de masques VIDES (tous zéros) — le Worker
 *                  leur applique UN masque zéro mémoïsé à la taille réduite,
 *                  ce qui rend le composite IDENTIQUE (segment inchangé) ;
 *       `final`  : rendu sur la source d'aperçu complète (masques mémorisés,
 *                  ou `masks` de la demande s'il est fourni) ;
 *   → { type: 'reset' } : oublie la source ET les masques (fermeture).
 *   ← { type: 'result', seq, gen, mode, w, h, rgba, warnings }
 *   ← { type: 'error',  seq, gen, mode, message }
 *
 * COALESCENCE : une seule demande tourne à la fois ; toute demande reçue
 * pendant un calcul ÉCRASE la précédente (la DERNIÈRE gagne). Les résultats
 * obsolètes sont ensuite jetés côté fil principal (comparaison de `gen`).
 *
 * La brique n'est JAMAIS modifiée ni dupliquée : ce module importe la copie
 * VENDUE (`../vendor/holaf/holaf-image-editor.js`) — même code que le serveur,
 * donc 0 LSB sur l'aperçu final.
 * ═══════════════════════════════════════════════════════════════════════════ */
import HolafImageEditor from "../vendor/holaf/holaf-image-editor.js";

/**
 * Crée le gestionnaire de messages du Worker (injectable : le banc de test
 * jsdom n'a pas de Worker et appelle cette fabrique avec une portée simulée).
 * @param {{postMessage: Function}} scope portée de Worker (self)
 * @returns {{handle: Function, stats: Function, size: Function}}
 */
export function createHolafImageEditorWorker(scope) {
    let full = null;      // source d'aperçu complète {w,h,rgba}
    let reduced = null;   // même source réduite (aperçu rapide) {w,h,rgba}
    let storedMasks = {}; // masques poussés une fois par révision {id: {gray,w,h}}
    let zeroMask = null;  // masque ZÉRO mémoïsé pour les masques vides du mode fast
    let pending = null;   // DERNIÈRE demande de rendu reçue
    let scheduled = false;
    let rendered = 0;     // nb de rendus réellement exécutés (observable)

    function post(msg, transfer) {
        try {
            if (transfer && transfer.length) scope.postMessage(msg, transfer);
            else scope.postMessage(msg);
        } catch (e) {
            // Portée sans transfert : on retombe sur un envoi simple.
            scope.postMessage(msg);
        }
    }

    function takeSource(part) {
        if (!part || !part.rgba || !(part.w > 0) || !(part.h > 0)) return null;
        const w = Math.floor(part.w);
        const h = Math.floor(part.h);
        if (part.rgba.length !== w * h * 4) return null;
        return { w, h, rgba: part.rgba };
    }

    /**
     * Masques d'un rendu `fast` : seuls les masques VIDES sont reconnus, via
     * UN tableau zéro mémoïsé à la taille de la source réduite (le composite
     * d'un segment à travers un masque nul rend le segment INCHANGÉ).
     */
    function fastMasks(src, ids) {
        const out = {};
        const list = Array.isArray(ids) ? ids : [];
        if (!list.length) return out;
        if (!zeroMask || zeroMask.w !== src.w || zeroMask.h !== src.h) {
            zeroMask = { w: src.w, h: src.h, gray: new Uint8Array(src.w * src.h) };
        }
        for (const id of list) {
            if (typeof id === "string" && id) out[id] = zeroMask;
        }
        return out;
    }

    function pump() {
        scheduled = false;
        const msg = pending;
        pending = null;
        if (!msg) return;
        const mode = (msg.mode === "fast") ? "fast" : "final";
        const src = (mode === "fast" && reduced) ? reduced : full;
        if (!src) {
            post({
                type: "error", seq: msg.seq, gen: msg.gen, mode,
                message: "source d'aperçu absente dans le Worker",
            });
        } else {
            try {
                // `final` : les masques mémorisés (poussés une fois par révision),
                // ou `msg.masks` s'il est fourni (protocole historique).
                // `fast` : UNIQUEMENT les masques VIDES, en zéro mémoïsé.
                const opts = (mode === "final")
                    ? { masks: (msg.masks && typeof msg.masks === "object") ? msg.masks : (storedMasks || {}) }
                    : { masks: fastMasks(src, msg.emptyMasks) };
                const res = HolafImageEditor.render(src.rgba, src.w, src.h, msg.edits, opts);
                rendered += 1;
                post({
                    type: "result", seq: msg.seq, gen: msg.gen, mode,
                    w: res.w, h: res.h, rgba: res.rgba, warnings: res.warnings || [],
                }, [res.rgba.buffer]);
            } catch (e) {
                post({
                    type: "error", seq: msg.seq, gen: msg.gen, mode,
                    message: (e && e.message) ? e.message : "rendu local impossible",
                });
            }
        }
        // Une demande est arrivée pendant le calcul : elle seule repart.
        if (pending) {
            scheduled = true;
            setTimeout(pump, 0);
        }
    }

    function handle(message) {
        const msg = message;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "source") {
            full = takeSource(msg.full);
            reduced = takeSource(msg.reduced);
            zeroMask = null;   // la taille a pu changer : cache périmé
            pending = null;    // une source neuve périme les demandes en attente
            return;
        }
        if (msg.type === "masks") {
            storedMasks = (msg.masks && typeof msg.masks === "object") ? msg.masks : {};
            return;
        }
        if (msg.type === "reset") {
            full = null;
            reduced = null;
            storedMasks = {};
            zeroMask = null;
            pending = null;
            return;
        }
        if (msg.type === "render") {
            pending = msg;     // la DERNIÈRE demande écrase la précédente
            if (!scheduled) {
                scheduled = true;
                // Laisse la file de messages se vider : une rafale de mouvements
                // ne déclenche qu'UN calcul (celui de la dernière demande).
                setTimeout(pump, 0);
            }
        }
    }

    return {
        handle,
        stats: () => ({ rendered, scheduled, queued: !!pending }),
        size: () => ({ full: full ? { w: full.w, h: full.h } : null, reduced: reduced ? { w: reduced.w, h: reduced.h } : null }),
        masks: () => Object.keys(storedMasks || {}).length,
    };
}

// Câblage automatique dans un VRAI Worker (aucun `window` dans une portée de
// Worker dédiée) ; en banc de test (jsdom) la fabrique est appelée à la main.
const isWorkerScope = (typeof self !== "undefined") && !!self
    && (typeof self.postMessage === "function")
    && (typeof window === "undefined");
if (isWorkerScope) {
    const manager = createHolafImageEditorWorker(self);
    self.onmessage = function (ev) { manager.handle(ev && ev.data); };
}
