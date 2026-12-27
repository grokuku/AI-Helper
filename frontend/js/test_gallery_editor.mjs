// Test headless (jsdom) — PHASE P3a : ÉDITION D'IMAGE dans la galerie WEB
// (lecture seule + aperçu). Usage : node frontend/js/test_gallery_editor.mjs
//   (via ./js/run_js_tests.sh)
//
// Ce qui est verrouillé ici (P3a — RIEN ne s'écrit) :
//   1. l'action « Éditer » du panneau d'infos est PRÉSENTE sur tout média et
//      jamais supprimée ; elle est ACTIVE sur une image (même SANS édition :
//      c'est le chemin pour en créer une) et DÉSACTIVÉE + EXPLIQUÉE (title +
//      aria-label) sur une vidéo et quand les capacités `edits` manquent ;
//   2. l'aperçu bascule sur `GET /api/media/<id>/preview` quand `has_edits`
//      est vrai (lightbox ET éditeur), et reste `/download` sinon ;
//   3. le statut HTTP de /preview est lu RÉELLEMENT :
//        200 → image rendue ; 202 → état « rendu en cours » + RÉESSAI BORNÉ
//        (puis « trop long » + bouton Réessayer, jamais un spinner éternel) ;
//        503 → message d'erreur renvoyé par le serveur ;
//   4. le panneau plein écran affiche l'édition NORMALISÉE (v1 → v2) avec
//      libellés FR, positions et BORNES lues dans CONTROLS_EXPORT ;
//   5. Échap / ✕ ferment l'éditeur ;
//   6. P3a n'écrit RIEN : aucun PUT ni DELETE sur /edits.
//
// P3c (masques au pinceau) : création, bornes (max_masks / max_mask_bytes /
// max_mask_side), pinceau/gomme, PNG mode L, PUT avec masques, orphelin.
//
// P3d (masque SERVEUR redessinable, § 19) : le PNG du masque est relu par
// `GET /api/media/<id>/edits/masks/<maskId>` et DÉCODÉ PAR LE CANVAS (Image →
// drawImage → getImageData → gris) ; le masque devient local ET actif, le tracé
// le modifie et le PUT le renvoie modifié. Un échec de chargement (404, PNG
// illisible, hors borne) laisse le bouton « Dessiner » DÉSACTIVÉ et EXPLIQUÉ.
//
// Contrôles négatifs par mutation (harnais hors dépôt) :
//   N1 « Éditer » actif sur une vidéo             → § 2 ROUGE ;
//   N2 la lightbox n'utilise pas /preview         → § 4 ROUGE ;
//   N3 le 202 est traité comme une image prête     → § 5 ROUGE ;
//   N11 « Dessiner » désactivé pour un masque serveur → § 19 ROUGE ;
//   N12 échec de chargement laissant le bouton actif  → § 19 ROUGE.
//
// P3e (RÉACTIVITÉ de l'aperçu, § 20) : le rendu de la brique part dans un
// Worker module (`holaf-image-editor-worker.js`) — le fil principal ne calcule
// plus rien pendant un mouvement de curseur ; l'aperçu est RÉDUIT pendant le
// mouvement puis rendu à la résolution d'aperçu après l'arrêt (jamais le
// réduit comme résultat final) ; la dernière demande gagne (les résultats
// périmés sont jetés) ; repli synchrone si aucun Worker n'est disponible.
// Contrôles négatifs par mutation (harnais hors dépôt) :
//   P1 rendus obsolètes non annulés (le plus ancien écrase le dernier) → § 20 ROUGE ;
//   P2a l'aperçu après mouvement reste à la résolution réduite        → § 20 ROUGE ;
//   P2b la demande « finale » est envoyée en mode réduit              → § 20 ROUGE ;
//   P3 le rendu d'aperçu bloque le fil principal (render direct)      → § 20 ROUGE ;
//   P4 le repli sans Worker ne rend rien                             → § 20 ROUGE ;
//   P5 1 LSB d'écart dans la brique optimisée (tests holaf-lib)       → vitest ROUGE ;
//   P6 le document d'aperçu n'est pas normalisé                      → § 20 ROUGE ;
//   P7 une erreur de RENDU du Worker laisse l'aperçu en erreur (aucun repli) → § 20 ROUGE ;
//   P8 le repli du Worker rend DEUX fois (libération + débounce)     → § 20 ROUGE ;
//   P9 la note d'aperçu annonce la résolution réduite comme l'aperçu final → § 20 ROUGE.
// P-UI1 (VIEWPORT + aperçu WYSIWYG, § 21) : l'éditeur a un vrai viewport
// zoom/pan (HolafViewport) et l'aperçu d'édition est appliqué à l'ÉLÉMENT
// RÉELLEMENT AFFICHÉ (#gallery-editor-image) : rendu local → canvas hors écran
// aux dimensions du rendu (jamais agrandi, 0 LSB) → PNG pur → Blob URL révoquée
// après le load. Zoomer/paner ne déclenche aucun rendu et le transform survit
// aux rendus de même taille (setImageSize seulement si les dimensions du rendu
// changent, ex. crop).
// Contrôles négatifs par mutation (harnais hors dépôt) :
//   Q1 le zoom/pan ne fonctionne pas                     → § 21 ROUGE ;
//   Q2 la preview ne suit pas l'affichage réel           → § 21 ROUGE ;
//   Q3 un zoom déclenche un rendu                        → § 21 ROUGE ;
//   Q4 la version fast est présentée comme finale        → § 20/21 ROUGE ;
//   Q5 le blob n'est pas libéré (revoke manquant)        → § 21 ROUGE ;
//   Q6 le rendu perd le 0 LSB (agrandissement/source)    → § 20/21 ROUGE ;
//   Q7 setImageSize manquant après un crop                → § 21 ROUGE ;
//   Q8 Réessayer devient inatteignable                    → § 5 ROUGE ;
//   Q9 un id DOM non déclaré dans ADDED_IDS               → test_gallery_layout ROUGE.
// P-UI2 (RAIL en accordéon + picker, § 22) : le rail n'affiche plus les 20
// curseurs d'office mais les seules lignes de `ed.active` (types affichés,
// distincts de `draft.controls` qui ne porte que les réglages NON NEUTRES et les
// masques) ; une seule ligne dépliée à la fois ; ligne repliée = nom FR +
// pastilles des seules bandes ≠ neutre + ↑ ↓ ✕ ; ajout par un picker 2 colonnes
// (familles → items, items déjà ajoutés désactivés) ; l'id technique n'est plus
// affiché ; section Masques repliée par défaut ; fermeture confirmée si brouillon
// sale.
// Contrôles négatifs par mutation (harnais hors dépôt) :
//   R1  les réglages réapparaissent tous visibles par défaut      → § 22 ROUGE ;
//   R2  la liste ne montre pas les pastilles                     → § 22 ROUGE ;
//   R3  le picker ajoute un contrôle en double                    → § 22 ROUGE ;
//   R4  ✕ retire la ligne sans retirer le contrôle              → § 22 ROUGE ;
//   R5  ↑ ↓ ne réordonne que l'affichage (pas draft.controls)   → § 22 ROUGE ;
//   R6  l'id technique est réaffiché                           → § 22 ROUGE ;
//   R7  un bouton devient inerte (Ajouter sans handler / disabled muet) → § 22 ROUGE ;
//   R8  Réinitialiser vide aussi les lignes                    → § 11/22 ROUGE ;
//   R9  la confirmation de fermeture est supprimée               → § 22 ROUGE ;
//   R10 deux lignes dépliées à la fois                          → § 22 ROUGE.
// Visionneuse ÉDITÉE (§ 25) : correctif du dézoom impossible en plein écran.
//   W3  un wrapper sans boîte (ou un calque dans le flux)        → § 25 ROUGE ;
//   W4  `ctx.onReady({})` rappelé avant le chargement de l'image → § 25 ROUGE.
import assert from "node:assert";
import zlib from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_editor");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const INDEX_HTML = readFileSync(join(FRONT, "index.html"), "utf8");
const APP_GALLERY = readFileSync(join(HERE, "app-gallery.js"), "utf8");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <div class="flex items-center gap-2 ml-1">
      <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
      <span id="gallery-thumb-size-value"></span>
      <span id="gallery-thumb-resolution"></span>
      <div id="gallery-fit-toggle">
        <button type="button" id="gallery-fit-cover" class="is-active" aria-pressed="true">Remplir</button>
        <button type="button" id="gallery-fit-contain" aria-pressed="false">Entière</button>
      </div>
    </div>
    <div role="tablist">
      <button type="button" id="gallery-view-normal" role="tab" aria-selected="true">Médias</button>
      <button type="button" id="gallery-view-trash" role="tab" aria-selected="false">Corbeille</button>
    </div>
    <select id="gallery-filter-kind"><option value="">Tous</option><option value="image">Images</option></select>
    <button type="button" id="gallery-filter-folders">Dossiers : tous</button>
    <button type="button" id="gallery-filter-tags">Tags : tous</button>
    <button type="button" id="gallery-filter-favorite" aria-pressed="false">★ Favoris</button>
    <input id="gallery-search" type="search">
    <input id="gallery-filter-from" type="date">
    <input id="gallery-filter-to" type="date">
    <select id="gallery-filter-sort"><option value="created_at_desc">Récents</option></select>
    <select id="gallery-filter-q-scope"><option value="filename">Nom</option></select>
    <select id="gallery-filter-workflow"><option value="">Indifférent</option></select>
    <span id="gallery-selected" class="hidden"></span>
    <span id="gallery-count"></span>
    <div id="gallery-grid"></div>
    <div id="gallery-loading"></div>
    <div id="gallery-empty" class="hidden"></div>
    <div id="gallery-error" class="hidden"></div>
    <aside id="gallery-info"></aside>
    <div id="gallery-actions">
      <span id="gallery-actions-label"></span>
      <button type="button" id="gallery-action-favorite" data-gallery-action>★ Favori</button>
      <button type="button" id="gallery-action-tags" data-gallery-action>🏷 Tags</button>
      <button type="button" id="gallery-action-delete" data-gallery-action>🗑 Supprimer</button>
      <button type="button" id="gallery-action-edit" data-gallery-action>Éditer</button>
      <button type="button" id="gallery-action-reset-edits" data-gallery-action>Réinitialiser l'édition</button>
      <button type="button" id="gallery-action-export" data-gallery-action>⤓ Exporter…</button>
      <button type="button" id="gallery-action-reset-filters">Réinitialiser</button>
    </div>
    <button type="button" id="gallery-action-regenerate-thumbs">⟳ Regen miniatures</button>
    <footer id="gallery-statusbar">
      <span id="gallery-statusbar-count"></span><span id="gallery-statusbar-selection"></span>
    </footer>
    <div id="gallery-editor" class="gallery-editor hidden" role="dialog" aria-modal="true"
         aria-labelledby="gallery-editor-title" aria-hidden="true">
      <header class="gallery-editor-head">
        <button type="button" id="gallery-editor-close" class="gallery-editor-close">✕</button>
        <h3 id="gallery-editor-title" class="gallery-editor-title">Édition de l'image</h3>
        <span id="gallery-editor-filename" class="gallery-editor-filename"></span>
        <span id="gallery-editor-state" class="gallery-editor-state"></span>
      </header>
      <div class="gallery-editor-body">
        <div class="gallery-editor-stage">
          <div id="gallery-editor-viewport" class="gallery-editor-viewport">
            <img id="gallery-editor-image" class="gallery-editor-image" alt="" draggable="false">
            <div id="gallery-editor-live-wrap" class="gallery-editor-live-wrap hidden">
              <canvas id="gallery-editor-live-canvas" class="gallery-editor-live-canvas" width="1" height="1"></canvas>
            </div>
            <div id="gallery-editor-mask-wrap" class="gallery-editor-mask-wrap hidden">
              <canvas id="gallery-editor-mask-canvas" class="gallery-editor-mask-canvas" width="1" height="1"></canvas>
            </div>
          </div>
          <div id="gallery-editor-banner" class="gallery-editor-banner hidden"
               role="status" aria-live="polite"></div>
          <p id="gallery-editor-live-note" class="gallery-editor-live-note"></p>
          <div id="gallery-editor-mask-bar" class="gallery-editor-mask-bar hidden"></div>
          <p id="gallery-editor-mask-note" class="gallery-editor-preview-note gallery-editor-mask-note"></p>
        </div>
        <aside id="gallery-editor-side" class="gallery-editor-side">
          <p id="gallery-editor-mode" class="gallery-editor-mode"></p>
          <div id="gallery-editor-controls" class="gallery-editor-controls"></div>
          <div id="gallery-editor-masks" class="gallery-editor-masks hidden"></div>
          <div id="gallery-editor-footer" class="gallery-editor-footer hidden"></div>
        </aside>
      </div>
    </div>
    <!-- OUTIL EXTERNE (miniPaint) : overlay plein onglet + iframe same-origin. -->
    <div id="gallery-minipaint" class="gallery-minipaint hidden" role="dialog" aria-modal="true"
         aria-labelledby="gallery-minipaint-title" aria-hidden="true">
      <header class="gallery-editor-head">
        <button type="button" id="gallery-minipaint-close" class="gallery-editor-close">✕</button>
        <h3 id="gallery-minipaint-title" class="gallery-editor-title">Édition de l'image (outil externe)</h3>
        <span id="gallery-minipaint-filename" class="gallery-editor-filename"></span>
        <span id="gallery-minipaint-state" class="gallery-editor-state"></span>
      </header>
      <div class="gallery-minipaint-body">
        <div id="gallery-minipaint-banner" class="gallery-editor-banner hidden"
             role="status" aria-live="polite"></div>
        <div id="gallery-minipaint-spinner" class="gallery-minipaint-spinner hidden"
             role="status" aria-live="polite">
          <span class="gallery-minipaint-spinner-ring" aria-hidden="true"></span>
          <span>Chargement de l'éditeur…</span>
        </div>
        <iframe id="gallery-minipaint-frame" class="gallery-minipaint-frame"
                title="Éditeur d'images miniPaint"
                sandbox="allow-same-origin allow-scripts allow-forms allow-modals allow-downloads"></iframe>
      </div>
    </div>
  </div>
</body></html>`, { pretendToBeVisual: true, url: "http://localhost/" });

const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Event = window.Event;
globalThis.Blob = window.Blob;
globalThis.URL = window.URL;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.MouseEvent = window.MouseEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.localStorage = window.localStorage;

globalThis.API = "/api";
globalThis.LOCAL_MODE = false;
globalThis.$ = (id) => window.document.getElementById(id);
globalThis.safeJson = async (res) => {
  try { return await res.json(); } catch { return { error: "Erreur serveur " + res.status }; }
};

/* ── Géométrie du conteneur de grille ───────────────────────────────────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Données + fetch simulé ─────────────────────────────────────────────── */
const CAPS = {
  formats: ["png", "jpg", "webp", "tiff"],
  quality_formats: ["jpg", "webp"],
  quality_default: 90,
  metadata: { param: "include_metadata", default: 0, formats: ["png"], fields: ["parameters", "prompt", "workflow"] },
  codecs: { png: true, jpg: true, webp: true, tiff: true },
  edits: {
    schema: 2,
    renderer: "holaf-image-editor 0.1.1",
    max_controls: 32,
    max_masks: 8,
    max_mask_bytes: 2097152,
    max_mask_side: 4096,
  },
  // OUTIL EXTERNE (miniPaint) : bloc annoncé par le serveur. C'est lui qui
  // décide du bouton « Éditer » (outil externe) du panneau d'infos.
  minipaint: {
    enabled: true,
    url: "/minipaint/",
    lang: "fr",
    available: true,
    formats: ["png", "jpg", "webp"],
  },
};

let items = [
  { id: 1, filename: "originale.png", kind: "image", ext: ".png", size: 100, width: 512, height: 512,
    created_at: "2025-01-01T00:00:00Z", subfolder: "shot1", thumb_available: true,
    thumb_rev: 0, has_edits: false, has_workflow: false, has_prompt: false },
  { id: 2, filename: "editee.png", kind: "image", ext: ".png", size: 200, width: 512, height: 512,
    created_at: "2025-01-02T00:00:00Z", subfolder: "shot2", thumb_available: true,
    thumb_rev: 3, has_edits: true, has_workflow: false, has_prompt: false },
  { id: 3, filename: "clip.mp4", kind: "video", ext: ".mp4", size: 300, width: 640, height: 360,
    created_at: "2025-01-03T00:00:00Z", subfolder: "shot3", thumb_available: true,
    thumb_rev: 0, has_edits: false, has_workflow: false, has_prompt: false },
];

// Édition stockée du média 2 (.edt v1 pour vérifier la NORMALISATION v2).
const EDITS_BY_ID = {
  2: {
    edits: {
      controls: [
        { id: "c_1", type: "brightness", value: 1.2, range: "shadows" },
        { id: "c_2", type: "blur", value: 8 },
      ],
      crop: { x: 0, y: 0, w: 0.75, h: 1 },
    },
    rev: 4,
    updated_at: "2025-01-05T10:00:00Z",
    has_edits: true,
    render: { status: "ready", rev: 4, error: "" },
  },
};

// Comportement de /preview par média : 'ok' | 'pending' | 'fail'.
let previewMode = { 1: "ok", 2: "ok" };
const PREVIEW_ERROR = "Le rendu a échoué (erreur simulée du moteur).";
const previewFetchCount = {};

// Comportement des écritures : PUT (validation/403/404) et DELETE (403).
let putMode = "ok";
let deleteMode = "ok";
// Rendu prêt (par id) : pilote `render.status` de GET /edits après un PUT.
const renderReadyAt = {};
// Masques SERVEUR : PNG mode L servi par GET /api/media/<id>/edits/masks/<maskId>.
const SERVER_MASKS = {};   // { "<mediaId>:<maskId>": Uint8Array }
let maskRouteMode = "ok";  // 'ok' | 'notfound' | 'error'

const calls = [];
function makeRes(status, body, blob) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    blob: async () => blob || new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
  };
}

let capsEnabled = true;
globalThis.fetch = async (url, opts) => {
  url = String(url);
  const method = (opts && opts.method) || "GET";
  calls.push({ url, method, body: opts && opts.body ? JSON.parse(opts.body) : null });

  if (url.indexOf("/api/media/export/capabilities") !== -1) {
    if (!capsEnabled) {
      // Serveur sans blocs d'édition : ni `edits` (ancien éditeur), ni
      // `minipaint` (outil externe).
      const { edits, minipaint, ...rest } = CAPS;
      return makeRes(200, rest);
    }
    return makeRes(200, CAPS);
  }
  if (url.indexOf("/api/media?") !== -1) {
    return makeRes(200, { items: items.slice(), total: items.length, total_all: items.length, page: 1, limit: 60 });
  }
  let m = url.match(/\/api\/media\/(\d+)\/edits$/);
  if (m) {
    const id = parseInt(m[1], 10);
    if (method === "GET") {
      const doc = EDITS_BY_ID[id];
      if (!doc) {
        return makeRes(200, { edits: null, rev: 0, updated_at: "", has_edits: false, render: null });
      }
      const base = doc.render ? doc.render.status : "pending";
      const status = renderReadyAt[id] ? "ready" : base;
      return makeRes(200, Object.assign({}, doc, {
        render: { status, rev: doc.rev, error: "" },
      }));
    }
    if (method === "PUT") {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      if (putMode === "validation") {
        return makeRes(400, {
          error: "5 hors bornes [0, 2] pour brightness",
          code: "out_of_bounds",
          errors: [{ code: "out_of_bounds", path: "controls[0].zones.all",
            message: "5 hors bornes [0, 2] pour brightness" }],
        });
      }
      if (putMode === "forbidden") return makeRes(403, { error: "Accès refusé", code: "forbidden" });
      if (putMode === "notfound") return makeRes(404, { error: "Média introuvable", code: "not_found" });
      const prev = EDITS_BY_ID[id];
      const rev = (prev ? prev.rev : 0) + 1;
      EDITS_BY_ID[id] = {
        edits: body.edits,
        rev,
        updated_at: "2025-01-06T10:00:00Z",
        has_edits: true,
        render: { status: "pending", rev, error: "" },
      };
      renderReadyAt[id] = false;
      return makeRes(200, {
        ok: true, rev, edits: body.edits, has_edits: true,
        thumb_rev: rev, thumb: "/api/media/" + id + "/thumbnail?v=" + rev,
        render: { status: "pending", rev, error: "" },
      });
    }
    if (method === "DELETE") {
      if (deleteMode === "fail") return makeRes(403, { error: "Accès refusé", code: "forbidden" });
      const prev = EDITS_BY_ID[id];
      const rev = (prev ? prev.rev : 0) + 1;
      delete EDITS_BY_ID[id];
      renderReadyAt[id] = false;
      return makeRes(200, {
        ok: true, deleted: !!prev, masks_removed: 0, has_edits: false,
        thumb_rev: rev, thumb: "/api/media/" + id + "/thumbnail?v=" + rev,
      });
    }
    return makeRes(405, { error: "method not allowed" });
  }
  m = url.match(/\/api\/media\/(\d+)\/edits\/masks\/([^/?#]+)/);
  if (m) {
    const key = m[1] + ":" + decodeURIComponent(m[2]);
    const bytes = SERVER_MASKS[key];
    if (maskRouteMode === "error") return makeRes(500, { error: "stockage indisponible" });
    if (maskRouteMode === "notfound" || !bytes) {
      return makeRes(404, { error: "Masque introuvable", code: "edits_mask_not_found" });
    }
    return makeRes(200, null, new Blob([bytes], { type: "image/png" }));
  }
  m = url.match(/\/api\/media\/(\d+)\/preview/);
  if (m) {
    const id = parseInt(m[1], 10);
    previewFetchCount[id] = (previewFetchCount[id] || 0) + 1;
    const mode = previewMode[id] || "ok";
    if (mode === "pending") {
      return makeRes(202, { code: "render_pending", status: "pending", rev: 4, error: "" });
    }
    if (mode === "fail") {
      return makeRes(503, { code: "render_failed", status: "error", rev: 4, error: PREVIEW_ERROR });
    }
    return makeRes(200, null);
  }
  m = url.match(/\/api\/media\/(\d+)\/metadata/);
  if (m) {
    const id = parseInt(m[1], 10);
    const it = items.filter((x) => x.id === id)[0] || items[0];
    return makeRes(200, {
      id: it.id, filename: it.filename, kind: it.kind, ext: it.ext, size: it.size,
      width: it.width, height: it.height, subfolder: it.subfolder,
      created_at: it.created_at, prompt: "", workflow: "",
    });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [], total: 0 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [{ ext: ".png", count: 2 }], total: 1 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  return makeRes(404, { error: "not found" });
};

/* ── Briques + adaptateur ───────────────────────────────────────────────── */
for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane", "toast"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
await import("./holaf-image-editor-bridge.js");
if (window.HolafToast && window.HolafToast.configure) {
  window.HolafToast.configure({ duration: 0, position: "bottom-right" });
}
await import("./app-gallery.js");

const AppGallery = window.AppGallery;
const state = AppGallery.state;
let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) {
  ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}
const settle = async (times = 16) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// REFONTE (parité galerie ComfyUI) : le panneau d'infos de droite ne porte PLUS
// aucune action — les actions vivent dans le bloc « Actions » de la COLONNE DE
// GAUCHE et se ciblent par leur ID (plus de repérage par position).
const actionButton = (id) => window.document.getElementById(id);
const infoPaneActionButtons = () => Array.from(
  window.document.querySelectorAll("#gallery-info .holaf-infopane-actions--footer .holaf-infopane-button"));
// U8 : l'ancien bouton « Éditer » de l'éditeur `.edt` (dormant) a DISPARU.
// Le libellé court « Éditer » appartient à l'action OUTIL EXTERNE (bloc Actions).
const editButtons = () => Array.from(
  window.document.querySelectorAll("#gallery-actions button")).filter((b) => /Éditer/.test(b.textContent));
const toolButton = () => actionButton("gallery-action-edit");
const byId = (id) => window.document.getElementById(id);

// jsdom n'implémente pas URL.createObjectURL : on l'instrumente pour vérifier
// que l'image rendue (200 /preview) est bien affichée depuis le Blob.
const objectUrls = [];
const revokedUrls = [];
window.URL.createObjectURL = (b) => { objectUrls.push(b); return "blob:test/" + objectUrls.length; };
window.URL.revokeObjectURL = (u) => { revokedUrls.push(String(u)); };

// Délai de réessai d'aperçu réduit pour le test (borné par la constante).
state.previewRetryMs = 1;

// jsdom n'implémente pas window.confirm() (retour undefined = refus). Défaut du
// banc : ACCEPTER les confirmations ; les sections qui testent le refus
// remplacent puis restaurent cette fonction.
window.confirm = () => true;

// Sélectionne UN média (passe par clear puis set : la brique émet le change).
async function selectItem(id) {
  state.grid.selection.clear();
  await settle();
  state.grid.selection.set([id]);
  await settle(24);
}

/* ══ 0. Câblage statique ══════════════════════════════════════════════════ */
console.log("0. Câblage statique (index.html + app-gallery.js)");
{
  ok(INDEX_HTML.indexOf('id="gallery-editor"') !== -1, "index.html porte le panneau #gallery-editor");
  ok(/id="gallery-editor"[^>]*class="gallery-editor hidden"/.test(INDEX_HTML),
    "le panneau est masqué par défaut (class hidden)");
  ok(APP_GALLERY.indexOf("urlFor: function (m) { return galleryImageUrl(m); }") !== -1,
    "la visionneuse résout son URL via galleryImageUrl (aperçu si édition)");
  ok(APP_GALLERY.indexOf("galleryLightboxRenderEdited(ctx, item)") !== -1,
    "le renderer de la visionneuse lit le statut de /preview pour une image éditée");
}

/* ══ 1. Action « Éditer » (outil externe) : présente et ACTIVE sur une image ═

   Depuis le remplacement du `.edt` par l'outil EXTERNE (miniPaint), le
   panneau d'infos n'a plus d'action « Éditer » de l'ancien éditeur : la
   première action (index 0) est l'action OUTIL EXTERNE, de libellé COURT
   « Éditer » (comme la clé `iv.mpSend` du pack). Le reste du fichier continue
   d'exercer l'ANCIEN éditeur, DORMANT, via `AppGallery.openEditor(...)` (les
   médias `has_edits=1` gardent leur aperçu /preview). */
console.log("1. « Éditer » (outil externe) : active sur une image, un seul bouton");
AppGallery.start();
await settle(24);
{
  await selectItem(1);
  const btn = toolButton();
  ok(!!btn, "bouton « Éditer » (outil externe) présent dans le bloc Actions de gauche");
  eq(btn.disabled, false, "ACTIF sur une image (l'original n'est jamais écrasé)");
  ok(/jamais écrasé/i.test(btn.title), "title explique l'état (title=" + btn.title + ")");
  eq(btn.getAttribute("data-gallery-action") !== null, true,
    "le bouton est repérable par son ID (gallery-action-edit) + data-gallery-action");
  eq(infoPaneActionButtons().length, 0,
    "le panneau d'infos n'a AUCUNE action (ni pied, ni bouton)");
  const av = AppGallery.toolAvailability(items[0]);
  eq(av.enabled, true, "disponibilité : image + capacités minipaint → actif");
  eq(!!AppGallery.toolCapability(), true, "capacités de l'outil chargées depuis /export/capabilities");
  // U8 : l'ancien bouton « Éditer » de l'éditeur dormant a DISPARU ; le seul
  // bouton « Éditer » est l'action OUTIL EXTERNE du bloc Actions.
  eq(btn.textContent.trim(), "Éditer", "libellé COURT de l'action outil = « Éditer »");
  eq(editButtons().length, 1, "un seul bouton « Éditer » dans la galerie");
  ok(editButtons()[0] === btn,
    "le bouton « Éditer » est bien l'action OUTIL EXTERNE (gallery-action-edit)");
  ok(!/id:\s*'edit'/.test(APP_GALLERY),
    "U8 : l'action 'edit' (ancien éditeur dormant) reste absente du panneau");
}

/* ══ 2. Vidéo : bouton PRÉSENT mais désactivé ET expliqué (mutant N1/U2) ══ */
console.log("2. Vidéo : bouton désactivé, expliqué, sans effet (N1/U2)");
{
  await selectItem(3);
  const btn = toolButton();
  ok(!!btn, "bouton TOUJOURS présent sur une vidéo (jamais supprimé)");
  eq(btn.disabled, true, "N1/U2 : désactivé sur une vidéo");
  ok(/image/i.test(btn.title) && /vidéo/i.test(btn.title),
    "title explique POURQUOI (seule une image s'édite) : " + btn.title);
  ok(/^Éditer — /.test(btn.getAttribute("aria-label") || ""),
    "aria-label porte aussi l'explication");
  const before = calls.filter((c) => /\/edits$/.test(c.url)).length;
  btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(calls.filter((c) => /\/edits$/.test(c.url)).length, before,
    "N1 : aucun appel /edits au clic sur un bouton désactivé");
  eq(AppGallery.toolAvailability(items[2]).enabled, false, "disponibilité : vidéo → refusée");
  eq(AppGallery.openTool(items[2]), false, "openTool refuse une vidéo (garde de sécurité)");
  eq(state.minipaint.open, false, "l'overlay de l'outil ne s'ouvre pas pour une vidéo");
  // L'ancien éditeur dormant reste injoignable pour une vidéo.
  eq(AppGallery.editAvailability(items[2]).enabled, false, "disponibilité (edt dormant) : vidéo → refusée");
  eq(AppGallery.openEditor(items[2]), false, "openEditor refuse une vidéo (garde de sécurité)");
  eq(state.editor.open, false, "l'éditeur ne s'ouvre pas pour une vidéo");
}

/* ══ 3. Capacités absentes : désactivé ET expliqué (U9) ══════════════════ */
console.log("3. Capacités absentes : bouton désactivé et expliqué (U9)");
{
  capsEnabled = false;
  const saved = state.exportCapabilities;
  state.exportCapabilities = null;
  await AppGallery.primeEditCapabilities();
  await AppGallery.primeToolCapabilities();
  eq(AppGallery.editCapability(), null, "prérequis : capacités sans bloc `edits`");
  eq(AppGallery.toolCapability(), null, "prérequis : capacités sans bloc `minipaint`");
  await selectItem(1);
  const btn = toolButton();
  ok(!!btn, "bouton présent même sans capacités");
  eq(btn.disabled, true, "U9 : désactivé quand le serveur n'annonce pas l'outil externe");
  ok(/capacités/i.test(btn.title),
    "title explique POURQUOI (capacités de l'outil absentes) : " + btn.title);
  eq(AppGallery.toolAvailability(items[0]).enabled, false,
    "disponibilité : capacités absentes → refusée");
  eq(AppGallery.editAvailability(items[0]).enabled, false, "disponibilité edt : capacités absentes → refusée");
  // Restaure les capacités complètes (serveur à jour) pour la suite.
  capsEnabled = true;
  state.exportCapabilities = saved;
  await selectItem(1);
  eq(toolButton().disabled, false, "capacités revenues → bouton de nouveau actif");
}

/* ══ 4. Aperçu : /preview dès que has_edits, /download sinon (mutant N2) ═══ */
console.log("4. Aperçu : bascule sur /preview quand has_edits (N2)");
{
  // (a) SANS édition : comportement historique inchangé (/download, no fetch).
  previewFetchCount[1] = 0;
  const plain = state.collection.at(0);
  eq(plain.has_edits, false, "prérequis : média 1 sans édition");
  eq(AppGallery.imageUrl(plain), "/api/media/1/download", "sans édition → URL /download inchangée");
  state.lightboxIndex = -1;
  await state.lightbox.openZoom(plain);
  await settle();
  ok(state.lightbox.isOpen(), "visionneuse ouverte sur le média 1");
  const imgPlain = window.document.querySelector(".gallery-lightbox-img");
  ok(!!imgPlain, "image affichée");
  eq(imgPlain.getAttribute("src"), "/api/media/1/download",
    "sans édition : <img> pointe /download (comportement actuel inchangé)");
  eq(previewFetchCount[1] || 0, 0, "sans édition : AUCUN appel /preview");
  state.lightbox.close();
  await settle(4);

  // (b) AVEC édition : l'URL de l'image ET le chargement passent par /preview.
  const edited = state.collection.at(1);
  eq(edited.has_edits, true, "prérequis : média 2 édité");
  eq(AppGallery.imageUrl(edited), "/api/media/2/preview?v=3",
    "URL de la visionneuse = /preview (+ révision en cache-buster)");
  eq(AppGallery.previewUrl(edited), "/api/media/2/preview?v=3", "previewUrl cohérent");
  eq(AppGallery.imageUrl({ id: 9, kind: "video", has_edits: true }), "/api/media/9/download",
    "[négatif] jamais de /preview pour une vidéo");
  previewFetchCount[2] = 0;
  state.lightboxIndex = -1;
  await state.lightbox.openZoom(edited);
  await settle(10);
  eq(previewFetchCount[2], 1, "N2 : la visionneuse DEMANDE /api/media/2/preview");
  const req = calls.filter((c) => /\/api\/media\/2\/preview/.test(c.url)).pop();
  ok(!!req && req.url === "/api/media/2/preview?v=3", "N2 : URL /preview?v=3 demandée");
  const imgEdited = window.document.querySelector(".gallery-lightbox-img");
  ok(!!imgEdited, "image rendue présente dans la visionneuse (200)");
  eq(imgEdited.style.display, "", "image visible (le message d'attente est masqué)");
  ok(/^blob:test\//.test(imgEdited.getAttribute("src") || ""),
    "image affichée depuis le Blob rendu (pas l'original)");
  state.lightbox.close();
  await settle(4);
}

/* ══ 5. 202 : état « rendu en cours » + réessai BORNÉ (mutant N3) ══════════ */
console.log("5. 202 : rendu en cours, réessai borné, puis « trop long » + Réessayer (N3)");
{
  const edited = state.collection.at(1);
  previewMode[2] = "pending";
  previewFetchCount[2] = 0;
  const max = AppGallery.constants.PREVIEW_MAX_RETRY;
  eq(state.previewRetryMs, 1, "prérequis : délai de réessai réduit pour le test");

  // (a) Visionneuse : jamais d'image prête sur un 202.
  state.lightboxIndex = -1;
  await state.lightbox.openZoom(edited);
  await settle(6);
  ok(state.lightbox.isOpen(), "visionneuse ouverte pendant le rendu");
  eq(window.document.querySelector(".gallery-lightbox-img").style.display, "none",
    "N3 : aucun <img> affiché tant que le rendu n'est pas prêt");
  const st1 = window.document.querySelector(".gallery-lightbox-status");
  ok(!!st1 && /rendu de l'édition en cours/i.test(st1.textContent),
    "message « rendu en cours » affiché (pas un spinner muet) : " + (st1 && st1.textContent));
  // Laisse le réessai borné s'épuiser (délai 1 ms, max = PREVIEW_MAX_RETRY).
  await sleep(40); await settle(40);
  eq(previewFetchCount[2], max + 1,
    "N3 : réessai BORNÉ — " + (max + 1) + " tentatives exactement (1 + " + max + " réessais)");
  const st2 = window.document.querySelector(".gallery-lightbox-status");
  ok(!!st2 && /plus de temps que prévu/i.test(st2.textContent),
    "après la borne : message honnête « trop long » (pas de spinner éternel) : " + (st2 && st2.textContent));
  const retryBtn = window.document.querySelector(".gallery-lightbox-retry");
  ok(!!retryBtn, "un bouton « Réessayer » fonctionnel est proposé");
  // Le rendu devient prêt : « Réessayer » affiche l'image.
  previewMode[2] = "ok";
  retryBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(12);
  eq(window.document.querySelector(".gallery-lightbox-img").style.display, "",
    "Réessayer → l'image rendue s'affiche dès que le rendu est prêt");
  ok(/^blob:test\//.test(window.document.querySelector(".gallery-lightbox-img").getAttribute("src") || ""),
    "image affichée depuis le Blob rendu");
  state.lightbox.close();
  await settle(4);

  // (b) Éditeur : même contrat (202 → réessai borné → « trop long » + Réessayer).
  previewMode[2] = "pending";
  previewFetchCount[2] = 0;
  ok(AppGallery.openEditor(edited), "éditeur ouvert sur le média 2");
  await sleep(40); await settle(40);
  eq(state.editor.preview.status, "timeout", "éditeur : état final « trop long » après la borne");
  eq(previewFetchCount[2], max + 1, "éditeur : réessai BORNÉ (" + (max + 1) + " tentatives)");
  ok(!!byId("gallery-editor-banner").querySelector(".gallery-editor-retry"),
    "éditeur : bouton « Réessayer » présent (bandeau non bloquant)");
  ok(/plus de temps que prévu/i.test(byId("gallery-editor-banner").textContent),
    "éditeur : message clair (pas un spinner éternel)");
  previewMode[2] = "ok";
  byId("gallery-editor-banner").querySelector(".gallery-editor-retry")
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(12);
  eq(state.editor.preview.status, "ready", "Réessayer → aperçu prêt");
  const img = byId("gallery-editor-image");
  ok(!!img, "l'aperçu édité est affiché sur l'UNIQUE image de l'éditeur");
  ok(/^blob:test\//.test(img.getAttribute("src") || ""), "aperçu = image rendue (Blob)");
  AppGallery.closeEditor();
  await settle(4);
}

/* ══ 6. 503 : message d'erreur renvoyé par le serveur ═════════════════════ */
console.log("6. 503 : message d'erreur du serveur (éditeur + visionneuse)");
{
  const edited = state.collection.at(1);
  previewMode[2] = "fail";
  AppGallery.openEditor(edited);
  await settle(12);
  eq(state.editor.preview.status, "error", "éditeur : état d'erreur");
  ok(byId("gallery-editor-banner").textContent.indexOf(PREVIEW_ERROR) !== -1,
    "éditeur : l'erreur RENVOYÉE par le serveur est affichée (bandeau non bloquant)");
  ok(/rendu/i.test(byId("gallery-editor-banner").textContent), "le message est en français");
  AppGallery.closeEditor();
  await settle(4);

  state.lightboxIndex = -1;
  await state.lightbox.openZoom(edited);
  await settle(10);
  const st = window.document.querySelector(".gallery-lightbox-status");
  ok(!!st && st.textContent.indexOf(PREVIEW_ERROR) !== -1,
    "visionneuse : l'erreur du serveur est affichée");
  eq(window.document.querySelector(".gallery-lightbox-status--error") !== null, true,
    "l'état d'erreur est visuellement distinct");
  ok(!!window.document.querySelector(".gallery-lightbox-retry"), "Réessayer proposé");
  state.lightbox.close();
  previewMode[2] = "ok";
  await settle(4);
}

/* ══ 7. P3b : curseurs GÉNÉRÉS depuis CONTROLS_EXPORT (mutant N4) ══════════ */
console.log("7. Panneau éditable : curseurs depuis CONTROLS_EXPORT, aucun borne recopiée (N4)");
{
  const edited = state.collection.at(1);
  ok(AppGallery.openEditor(edited), "éditeur ouvert sur le média édité");
  ok(!byId("gallery-editor").classList.contains("hidden"), "panneau visible");
  eq(byId("gallery-editor-filename").textContent, "editee.png", "nom du fichier affiché");
  await settle(16);
  eq(state.editor.loading, false, "chargement terminé");
  eq(state.editor.rev, 4, "révision serveur mémorisée (rev=4)");
  eq(state.editor.edits && state.editor.edits.v, 2,
    "l'édition est NORMALISÉE v2 (brique normalizeEdits)");
  eq(JSON.stringify(state.editor.edits.controls[0].zones),
    JSON.stringify({ all: 1, shadows: 1.2, midtones: 1, highlights: 1 }),
    "v1 {value, range} migré en zones v2 (aucune valeur perdue)");
  ok(/révision 4/.test(byId("gallery-editor-state").textContent),
    "en-tête : révision affichée (" + byId("gallery-editor-state").textContent + ")");
  ok(/rendu prêt/.test(byId("gallery-editor-state").textContent),
    "en-tête : état du rendu honnête (render.status=ready)");
  ok(!byId("gallery-editor-footer").classList.contains("hidden"),
    "pied d'actions affiché (enregistrer / réinitialiser / supprimer)");
  ok(/curseurs/i.test(byId("gallery-editor-mode").textContent),
    "le mode est annoncé : édition par curseurs (" + byId("gallery-editor-mode").textContent + ")");

  // TOUS les curseurs sont générés depuis CONTROLS_EXPORT (bornes × displayScale).
  // P-UI2 : le rail n'affiche QUE les lignes de `ed.active` (accordéon) — on
  // déplie donc les 8 types pour vérifier les bornes de CHACUN d'eux.
  state.editor.active = AppGallery.editorSliderDefs().map((d) => d.id);
  AppGallery.renderEditor();
  const exp = window.HolafImageEditor.CONTROLS_EXPORT;
  const controlsHost = byId("gallery-editor-controls");
  const sliders = Array.from(controlsHost.querySelectorAll("input[type=range]"));
  const expectedCount = exp.controls.reduce((acc, d) => acc + (d.model === "zones" ? exp.zoneKeys.length : 1), 0);
  eq(sliders.length, expectedCount, "un curseur par bande tonale + un par effet spatial (" + expectedCount + ")");
  for (const def of exp.controls) {
    const scale = def.displayScale || 1;
    const zones = def.model === "zones" ? exp.zoneKeys : [""];
    for (const zone of zones) {
      const sel = zone
        ? `input[data-edit-type="${def.id}"][data-edit-zone="${zone}"]`
        : `input[data-edit-type="${def.id}"]`;
      const input = controlsHost.querySelector(sel);
      ok(!!input, "curseur présent pour " + def.id + (zone ? "/" + zone : ""));
      eq(Number(input.min), def.min * scale, "N4 : min de " + def.id + (zone ? "/" + zone : "") + " = CONTROLS_EXPORT × displayScale");
      eq(Number(input.max), def.max * scale, "N4 : max de " + def.id + (zone ? "/" + zone : "") + " = CONTROLS_EXPORT × displayScale");
      eq(Number(input.step), def.step * scale, "pas de " + def.id + " = CONTROLS_EXPORT × displayScale");
    }
  }
  // Preuves chiffrées (bornes du MODÈLE, jamais les unités ×100 du pack) :
  eq(Number(controlsHost.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]').max), 200,
    "luminosité : curseur 0..200 (= modèle 0..2 × 100)");
  eq(Number(controlsHost.querySelector('input[data-edit-type="hue"]').min), -180,
    "teinte : curseur -180..180 (displayScale 1)");
  eq(Number(controlsHost.querySelector('input[data-edit-type="blur"]').max), 50,
    "N4 : flou : curseur 0..50 px (PAS 5000)");
  eq(Number(controlsHost.querySelector('input[data-edit-type="pixelate"]').max), 64,
    "pixellisation : curseur 2..64 px");
  eq(Number(controlsHost.querySelector('input[data-edit-type="vignette"]').max), 100,
    "vignette : curseur 0..100 %");
  eq(Number(controlsHost.querySelector('input[data-edit-type="sharpen"]').max), 300,
    "netteté : curseur 0..300 %");
  // Libellés FR + unités :
  ok(/Luminosité/.test(controlsHost.textContent), "libellé FR Luminosité présent");
  ok(/Netteté/.test(controlsHost.textContent), "libellé FR Netteté présent");
  // Préremplissage depuis l'édition NORMALISÉE (v1 → v2) :
  eq(Number(controlsHost.querySelector('input[data-edit-type="brightness"][data-edit-zone="shadows"]').value), 120,
    "curseur Ombres prérempli à 120 (= 1.2 modèle × 100)");
  eq(Number(controlsHost.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]').value), 100,
    "curseur Toutes zones prérempli au neutre 100 (= 1 modèle × 100)");
  eq(Number(controlsHost.querySelector('input[data-edit-type="blur"]').value), 8,
    "curseur Flou prérempli à 8 px");

  // Résumé PUR (bornes toujours issues de CONTROLS_EXPORT, jamais recopiées).
  const summary = AppGallery.editControlsSummary(state.editor.edits);
  eq(summary.controls[0].values[0].min, 0, "summary : min brightness = CONTROLS_EXPORT");
  eq(summary.controls[0].values[0].max, 2, "summary : max brightness = CONTROLS_EXPORT");
  eq(summary.controls[1].values[0].max, 50, "summary : max blur = CONTROLS_EXPORT");
  eq(summary.controls[0].values.length, 4, "summary : 4 bandes (zoneKeys de la brique)");
  eq(AppGallery.editControlLabel("vignette"), "Vignette", "libellé FR d'un autre contrôle");
  eq(AppGallery.editZoneLabel("highlights"), "Hautes lumières", "libellé FR d'une bande");
}

/* ══ 8. P3b : aperçu LOCAL en direct, debouncé, aucun appel serveur ═══════ */
console.log("8. Aperçu local : rendu de la brique côté client, debouncé, zéro appel");
{
  state.editorPreviewDebounceMs = 5;
  // Brouillon VIERGE : le pixel attendu est calculable analytiquement.
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.dirty = false;
  AppGallery.renderEditor();
  // Source d'aperçu simulée (2×2) : jsdom n'implémente pas le décodage d'image.
  state.editor.source = {
    status: "ready", w: 2, h: 2, scale: 1, error: "",
    rgba: new Uint8ClampedArray([10, 10, 10, 255, 20, 20, 20, 255, 30, 30, 30, 255, 40, 40, 40, 255]),
  };
  const brightnessAll = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="brightness"][data-edit-zone="all"]');
  const callsBefore = calls.length;
  const rendersBefore = state.editor.liveRenders;
  // Rafale de 3 mouvements : un SEUL rendu après le débounce.
  for (const v of [120, 130, 150]) {
    brightnessAll.value = String(v);
    brightnessAll.dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  eq(state.editor.dirty, true, "le brouillon est marqué modifié");
  ok(/non enregistrées/i.test(byId("gallery-editor-state").textContent),
    "en-tête : « modifications non enregistrées »");
  eq(calls.length, callsBefore, "aucun appel serveur pendant les mouvements");
  await sleep(30); await settle(10);
  eq(state.editor.live.status, "ready", "rendu CLIENT de la brique terminé");
  eq(state.editor.liveRenders - rendersBefore, 1, "débounce : UN SEUL rendu pour la rafale de mouvements");
  eq(calls.length, callsBefore, "aucun appel serveur pendant le rendu local");
  // Vérification du pixel : gris 10 × luminosité 1.5 = 15 (arrondi half-up).
  eq(state.editor.liveRgba[0], 15, "la brique a appliqué luminosité 1.5 sur le pixel source (10 → 15)");
  eq(state.editor.liveRgba[1], 15, "canal G identique (10 → 15)");
  eq(state.editor.liveRgba[4], 30, "pixel 2 : 20 × 1.5 = 30");
  eq(state.editor.live.w, 2, "rendu local aux dimensions de la source d'aperçu");
  ok(/^blob:test\//.test(byId("gallery-editor-image").getAttribute("src") || ""),
    "l'aperçu LOCAL est affiché sur l'UNIQUE image (WYSIWYG, src = blob)");
  ok(byId("gallery-editor-banner").classList.contains("hidden"),
    "bandeau serveur masqué pendant le réglage local (aucune surface exclusive)");
  ok(/non enregistré/i.test(byId("gallery-editor-live-note").textContent),
    "note honnête : aperçu local non enregistré (" + byId("gallery-editor-live-note").textContent + ")");
  const v = AppGallery.editorDraftValue(state.editor.draft,
    window.HolafImageEditor.CONTROLS_EXPORT.controls.find((d) => d.id === "brightness"), "all");
  eq(v, 1.5, "le brouillon porte la valeur MODÈLE (150 / displayScale 100 = 1.5)");
}

/* ══ 9. P3b : PUT normalisé (N5), 200 → pending + vignette révisée (N9) ════ */
console.log("9. Enregistrer : PUT avec edits normalisé (N5), pending + vignette révisée (N9)");
{
  state.editorRenderPollMs = 1;
  // Brouillon volontairement NON normalisé (format v1 plat) : le corps envoyé
  // DOIT avoir été normalisé par la brique avant l'envoi (N5).
  state.editor.draft = {
    controls: [{ id: "c_1", type: "brightness", value: 1.2, range: "shadows" }],
  };
  state.editor.dirty = true;
  state.editorRenderPollMs = 1000; // pas de tick pendant la vérification du corps
  const item = state.collection.at(1);
  const payload = AppGallery.editorSave();
  await settle(12);
  const put = calls.filter((c) => c.method === "PUT" && /\/api\/media\/2\/edits$/.test(c.url)).pop();
  ok(!!put, "PUT /api/media/2/edits envoyé");
  const sent = put.body && put.body.edits;
  ok(!!sent, "le corps porte `edits`");
  eq(sent.v, 2, "N5 : le corps envoyé est NORMALISÉ v2 (v: 2)");
  eq(JSON.stringify(sent.controls[0].zones),
    JSON.stringify({ all: 1, shadows: 1.2, midtones: 1, highlights: 1 }),
    "N5 : le contrôle v1 {value, range} a été migré en zones avant l'envoi");
  eq(sent.controls[0].value, undefined, "N5 : plus de champ `value` v1 dans le corps envoyé");
  eq(sent.controls[0].range, undefined, "N5 : plus de champ `range` v1 dans le corps envoyé");
  const okSave = await payload;
  eq(okSave, true, "sauvegarde réussie");
  eq(state.editor.rev, 5, "révision serveur mise à jour (5)");
  eq(state.editor.dirty, false, "brouillon enregistré : plus de modifications en attente");
  eq(item.has_edits, true, "item : has_edits = true");
  eq(item.thumb_rev, 5, "N9 : la vignette suit la nouvelle révision (thumb_rev = 5)");
  eq(item.thumb, "/api/media/2/thumbnail?v=5", "N9 : item.thumb suit la réponse du PUT");
  // La cellule visible ne sert plus l'ancienne vignette (URL révisée).
  const cell = window.document.querySelector('#gallery-grid [data-media-id="2"]');
  ok(!!cell, "cellule du média 2 rendue");
  const img = cell.querySelector("img.gallery-cell-img");
  ok(!!img, "vignette présente dans la cellule");
  ok(/[?&]v=5(?:&|$)/.test(img.getAttribute("src") || ""),
    "N9 : l'ancienne URL (v=3) n'est plus servie — src porte la révision 5 (" + img.getAttribute("src") + ")");
  // État honnête du rendu : pending (rendu hors requête pas encore prêt).
  eq(state.editor.serverRender && state.editor.serverRender.status, "pending", "render.status = pending");
  ok(/rendu en cours/.test(byId("gallery-editor-state").textContent),
    "en-tête : « rendu en cours » affiché (" + byId("gallery-editor-state").textContent + ")");
  // Suivi borné : GET /edits jusqu'à render.status = ready.
  previewMode[2] = "pending";
  state.editorRenderPollMs = 1;
  const pollBefore = calls.filter((c) => c.method === "GET" && /\/api\/media\/2\/edits$/.test(c.url)).length;
  AppGallery.editorPollRender(item);
  await settle(8);
  ok(calls.filter((c) => c.method === "GET" && /\/api\/media\/2\/edits$/.test(c.url)).length > pollBefore,
    "le suivi interroge GET /edits");
  renderReadyAt[2] = true;
  await sleep(10); await settle(20);
  eq(state.editor.serverRender && state.editor.serverRender.status, "ready", "rendu prêt détecté par le suivi");
  ok(/rendu prêt/.test(byId("gallery-editor-state").textContent),
    "en-tête : « rendu prêt » affiché après le suivi");
  const imgAfter = window.document.querySelector('#gallery-grid [data-media-id="2"] img.gallery-cell-img');
  ok(/[?&]_retry=1/.test(imgAfter.getAttribute("src") || ""),
    "vignette en échec rechargée quand le rendu est prêt (_retry=1)");
  previewMode[2] = "ok";
  state.editorRenderPollMs = 1000;
  state.editor.pollTimer && clearTimeout(state.editor.pollTimer);
  state.editor.pollTimer = null;
}

/* ══ 10. P3b : refus 400 (code de validation affiché, N6), 403, 404 ═══════ */
console.log("10. Refus d'écriture : 400 (code de validation), 403, 404");
{
  // P-UI2 : le PUT de §9 a réduit le rail aux types enregistrés — on réclame
  // aussi Contraste pour vérifier qu'un refus ne remet PAS le curseur à zéro.
  state.editor.active = ["brightness", "contrast"];
  AppGallery.renderEditor();
  const item = state.collection.at(1);
  const slider = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="contrast"][data-edit-zone="all"]');
  ok(!!slider, "curseur Contraste présent");
  slider.value = "140";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  eq(state.editor.dirty, true, "prérequis : brouillon modifié");
  putMode = "validation";
  const res = await AppGallery.editorSave();
  eq(res, false, "sauvegarde refusée");
  eq(state.lastEditsError && state.lastEditsError.status, 400, "N6 : statut 400 capté");
  eq(state.lastEditsError && state.lastEditsError.code, "out_of_bounds", "N6 : code stable de la brique capté");
  const footer = byId("gallery-editor-footer");
  const errEl = footer.querySelector(".gallery-editor-msg--error");
  ok(!!errEl, "N6 : l'erreur de validation est AFFICHÉE dans le panneau");
  ok(/out_of_bounds/.test(errEl.textContent), "N6 : le code de validation est affiché (" + errEl.textContent + ")");
  ok(/hors bornes/.test(errEl.textContent), "N6 : le message serveur est affiché");
  eq(errEl.getAttribute("role"), "alert", "l'erreur est annoncée (role=alert)");
  eq(state.editor.dirty, true, "le brouillon est CONSERVÉ après le refus");
  ok(!!slider && slider.value === "140", "le curseur n'est pas remis à zéro par le refus");
  eq(state.editor.saving, false, "l'interface n'est pas laissée verrouillée");

  putMode = "forbidden";
  await AppGallery.editorSave();
  ok(/Accès refusé/.test(state.editor.saveError || ""), "403 : message « Accès refusé » (" + state.editor.saveError + ")");
  putMode = "notfound";
  await AppGallery.editorSave();
  ok(/introuvable/i.test(state.editor.saveError || ""), "404 : message « Média introuvable » (" + state.editor.saveError + ")");
  putMode = "ok";
}

/* ══ 11. P3b : bouton Réinitialiser (local, non enregistré) ══════════════ */
console.log("11. Bouton « Réinitialiser » : remet les curseurs au neutre (local)");
{
  const callsBefore = calls.length;
  const resetBtn = byId("gallery-editor-footer").querySelector('[data-editor-action="reset"]');
  ok(!!resetBtn, "bouton Réinitialiser présent");
  eq(resetBtn.disabled, false, "bouton Réinitialiser actif");
  resetBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(8);
  const controls = state.editor.draft.controls || [];
  eq(controls.length, 0, "contrôles tonaux/spatiaux retirés du brouillon");
  eq(state.editor.dirty, true, "le brouillon reste modifié (rien n'est enregistré)");
  eq(calls.length, callsBefore, "Réinitialiser n'émet AUCUN appel serveur");
  const brightnessAll = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="brightness"][data-edit-zone="all"]');
  eq(Number(brightnessAll.value), 100, "curseur Luminosité revenu au neutre (100)");
  const contrast = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="contrast"][data-edit-zone="all"]');
  eq(Number(contrast.value), 100, "curseur Contraste revenu au neutre (100)");
}

/* ══ 12. P3b : suppression de l'édition (confirmation + DELETE) ══════════ */
console.log("12. Supprimer l'édition : confirmation, DELETE, retour à l'original");
{
  const item = state.collection.at(1);
  const delBtn = () => byId("gallery-editor-footer").querySelector('[data-editor-action="delete"]');
  ok(!!delBtn(), "bouton Supprimer l'édition présent");
  eq(delBtn().disabled, false, "actif quand une édition est enregistrée");
  // (a) Confirmation REFUSÉE → aucun appel.
  const before = calls.filter((c) => c.method === "DELETE").length;
  window.confirm = () => false;
  delBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(6);
  eq(calls.filter((c) => c.method === "DELETE").length, before,
    "confirmation refusée → AUCUN DELETE");
  eq(state.editor.serverHasEdits, true, "l'édition est toujours là");
  // (b) Confirmation ACCEPTÉE → DELETE + retour à l'original.
  window.confirm = () => true;
  delBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(16);
  const dels = calls.filter((c) => c.method === "DELETE" && /\/api\/media\/2\/edits$/.test(c.url));
  eq(dels.length, 1, "DELETE /api/media/2/edits envoyé (une fois)");
  eq(state.editor.serverHasEdits, false, "édition supprimée côté état");
  eq(state.editor.edits, null, "plus d'édition chargée");
  eq(item.has_edits, false, "item : has_edits = false");
  eq(item.thumb_rev, 6, "N9 : vignette révisée après suppression (thumb_rev = 6)");
  const cellImg = window.document.querySelector('#gallery-grid [data-media-id="2"] img.gallery-cell-img');
  ok(/[?&]v=6(?:&|$)/.test(cellImg.getAttribute("src") || ""),
    "N9 : la vignette affichée porte la nouvelle révision (v=6)");
  ok(/aucune édition/i.test(byId("gallery-editor-state").textContent),
    "en-tête : aucune édition enregistrée");
  eq(state.editor.preview.status, "original", "aperçu = ORIGINAL après suppression");
  eq(delBtn().disabled, true, "bouton Supprimer désactivé quand plus aucune édition");
  ok(/aucune édition/i.test(delBtn().title),
    "bouton désactivé EXPLIQUÉ (title : " + delBtn().title + ")");
  eq(AppGallery.imageUrl(item), "/api/media/2/download", "sans édition → l'image redevient l'original");
  // Média SANS édition : panneau honnête + aperçu original (non-régression).
  AppGallery.closeEditor();
  await settle(4);
  AppGallery.openEditor(state.collection.at(0));
  await settle(16);
  eq(state.editor.preview.status, "original", "média 1 : aperçu = ORIGINAL (aucune édition)");
  eq(state.editor.draft && state.editor.draft.controls.length, 0, "brouillon vide (aucun contrôle)");
  ok(/aucune édition/i.test(byId("gallery-editor-state").textContent), "en-tête : aucune édition");
  const del1 = byId("gallery-editor-footer").querySelector('[data-editor-action="delete"]');
  eq(del1.disabled, true, "Supprimer désactivé sans édition");
  const save1 = byId("gallery-editor-footer").querySelector('[data-editor-action="save"]');
  eq(save1.disabled, true, "Enregistrer désactivé sans modification");
  ok(/aucune modification/i.test(save1.title),
    "Enregistrer désactivé EXPLIQUÉ (title : " + save1.title + ")");
  AppGallery.closeEditor();
  await settle(4);
}

/* ══ 13. Fermeture : ✕ et Échap ══════════════════════════════════════════ */
console.log("13. Fermeture par le bouton ✕ et par Échap");
{
  AppGallery.openEditor(state.collection.at(0));
  await settle(8);
  ok(!byId("gallery-editor").classList.contains("hidden"), "éditeur ouvert");
  byId("gallery-editor-close").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  ok(byId("gallery-editor").classList.contains("hidden"), "✕ ferme l'éditeur");
  eq(state.editor.open, false, "état éditeur refermé");

  AppGallery.openEditor(state.collection.at(0));
  await settle(8);
  window.document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle(4);
  ok(byId("gallery-editor").classList.contains("hidden"), "Échap ferme l'éditeur");
  eq(state.editor.open, false, "état éditeur refermé (Échap)");
  ok(!!byId("gallery-editor-close"), "le bouton ✕ reste présent dans le DOM (jamais supprimé)");
}

/* ══ 14. Contrat d'écriture : uniquement PUT/DELETE explicites ═══════════ */
console.log("14. Contrat : les mouvements de curseur n'émettent AUCUNE écriture");
{
  const writes = calls.filter((c) => /\/edits$/.test(c.url)
    && (c.method === "PUT" || c.method === "DELETE" || c.method === "POST"));
  ok(writes.length >= 1, "des écritures ont eu lieu (sections 9-12), toutes explicites (" + writes.length + ")");
  // Chaque écriture a été déclenchée par Enregistrer ou Supprimer : aucune ne
  // peut être antérieure au dernier movement de curseur sans clic associé.
  ok(writes.every((c) => c.method === "PUT" || c.method === "DELETE"),
    "aucune écriture d'un autre type (POST) sur /edits");
}

/* ══ 15. P3c : masques au pinceau — création, limite, dessin, PNG L ═══════ */
console.log("15. Masques : création, max_masks, pinceau/gomme, export PNG mode L");
const maskHelper = (() => {
  const table = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (bytes, s, e) => {
    let crc = 0xFFFFFFFF;
    for (let i = s; i < e; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  };
  const u32 = (b, o) => (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  return {
    decodeL(bytes) {
      const sig = [137, 80, 78, 71, 13, 10, 26, 10];
      for (let i = 0; i < 8; i++) assert.strictEqual(bytes[i], sig[i], "signature PNG");
      let off = 8;
      let ihdr = null;
      const idat = [];
      while (off < bytes.length) {
        const len = u32(bytes, off);
        const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
        const data = bytes.subarray(off + 8, off + 8 + len);
        const crc = u32(bytes, off + 8 + len);
        assert.strictEqual(crc, crc32(bytes, off + 4, off + 8 + len), "CRC32 du chunk " + type);
        if (type === "IHDR") {
          ihdr = {
            w: u32(data, 0), h: u32(data, 4), depth: data[8], color: data[9],
            compression: data[10], filter: data[11], interlace: data[12],
          };
        } else if (type === "IDAT") idat.push(Buffer.from(data));
        off += 12 + len;
      }
      const raw = zlib.inflateSync(Buffer.concat(idat));
      const pixels = new Uint8Array(ihdr.w * ihdr.h);
      for (let y = 0; y < ihdr.h; y++) {
        assert.strictEqual(raw[y * (ihdr.w + 1)], 0, "filtre PNG 0 attendu");
        pixels.set(raw.subarray(y * (ihdr.w + 1) + 1, y * (ihdr.w + 1) + 1 + ihdr.w), y * ihdr.w);
      }
      return Object.assign(ihdr, { pixels });
    },
    decodeRgba(bytes) {
      const sig = [137, 80, 78, 71, 13, 10, 26, 10];
      for (let i = 0; i < 8; i++) assert.strictEqual(bytes[i], sig[i], "signature PNG");
      let off = 8;
      let ihdr = null;
      const idat = [];
      while (off < bytes.length) {
        const len = u32(bytes, off);
        const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
        const data = bytes.subarray(off + 8, off + 8 + len);
        const crc = u32(bytes, off + 8 + len);
        assert.strictEqual(crc, crc32(bytes, off + 4, off + 8 + len), "CRC32 du chunk " + type);
        if (type === "IHDR") {
          ihdr = { w: u32(data, 0), h: u32(data, 4), depth: data[8], color: data[9],
            compression: data[10], filter: data[11], interlace: data[12] };
        } else if (type === "IDAT") idat.push(Buffer.from(data));
        off += 12 + len;
      }
      assert.strictEqual(ihdr.color, 6, "PNG RGBA (type couleur 6)");
      assert.strictEqual(ihdr.depth, 8, "PNG 8 bits");
      const raw = zlib.inflateSync(Buffer.concat(idat));
      const stride = ihdr.w * 4;
      const rgba = new Uint8Array(ihdr.w * ihdr.h * 4);
      for (let y = 0; y < ihdr.h; y++) {
        assert.strictEqual(raw[y * (stride + 1)], 0, "filtre PNG 0 attendu");
        rgba.set(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride), y * stride);
      }
      return Object.assign(ihdr, { rgba });
    },
  };
})();
{
  state.editorPreviewDebounceMs = 5;
  AppGallery.openEditor(state.collection.at(0));
  await settle(16);
  // Source d'aperçu 16×16 (gris 100) : dimensionne le masque dessiné.
  const srcRgba = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    srcRgba[i * 4] = 100; srcRgba[i * 4 + 1] = 100; srcRgba[i * 4 + 2] = 100; srcRgba[i * 4 + 3] = 255;
  }
  state.editor.source = { status: "ready", w: 16, h: 16, scale: 1, error: "", rgba: srcRgba };
  AppGallery.renderEditor();

  // (a) Création d'un masque.
  const masksHost = byId("gallery-editor-masks");
  const addBtn = () => masksHost.querySelector('[data-mask-add="1"]');
  ok(!!addBtn(), "bouton « Nouveau masque » présent");
  eq(addBtn().disabled, false, "actif quand la source d'aperçu est chargée");
  addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(6);
  const controls0 = state.editor.draft.controls || [];
  eq(controls0.length, 1, "un contrôle mask créé dans le brouillon");
  eq(controls0[0].type, "mask", "type = mask (CONTROLS_EXPORT.maskType)");
  eq(controls0[0].value, 0, "feather initial = 0");
  const maskId = controls0[0].id;
  eq(maskId, "m_1", "id de masque aligné (m_1)");
  ok(!!state.editor.masks[maskId], "masque local créé (pixels 16×16)");
  eq(state.editor.masks[maskId].w, 16, "largeur du masque = source d'aperçu");
  eq(state.editor.activeMaskId, maskId, "masque actif pour le dessin");
  ok(!byId("gallery-editor-mask-wrap").classList.contains("hidden"), "surface de dessin affichée");
  // P-UI3a : l'overlay SURMONTE l'image affichée — l'aperçu reste AFFICHÉ DESSOUS.
  ok(!byId("gallery-editor-viewport").classList.contains("hidden"),
    "l'aperçu reste affiché pendant le dessin (overlay superposé, plus de surface exclusive)");
  ok(!byId("gallery-editor-image").classList.contains("hidden"),
    "l'image affichée n'est jamais masquée par le mode masque");
  eq(state.editor.dirty, true, "brouillon modifié");

  // (b) Limite max_masks : bouton désactivé ET expliqué (pas de bouton mort).
  const savedCaps = state.exportCapabilities;
  state.exportCapabilities = JSON.parse(JSON.stringify(savedCaps));
  state.exportCapabilities.edits.max_masks = 1;
  AppGallery.renderEditor();
  eq(addBtn().disabled, true, "max_masks atteint → bouton Nouveau masque désactivé");
  ok(/Maximum de 1 masque atteint/.test(addBtn().title), "title l'explique : " + addBtn().title);
  addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.draft.controls.length, 1, "aucun masque créé au-delà de max_masks");
  state.exportCapabilities = savedCaps;
  AppGallery.renderEditor();
  eq(addBtn().disabled, false, "capacités réelles revenues : bouton de nouveau actif");

  // (c) Taille du pinceau + tracé à la souris (pinceau).
  // P-UI3a : les OUTILS vivent dans la BARRE FLOTTANTE (#gallery-editor-mask-bar),
  // pas dans le rail (#gallery-editor-masks qui ne garde que la liste).
  const maskBar = byId("gallery-editor-mask-bar");
  ok(!maskBar.classList.contains("hidden"), "barre flottante des outils visible en mode masque");
  eq(masksHost.querySelectorAll("[data-mask-tool]").length, 0,
    "aucun outil de dessin dans la section MASQUES du rail (pas de doublon)");
  eq(masksHost.querySelectorAll("input[data-mask-size]").length, 0,
    "aucun curseur de taille dans la section MASQUES du rail");
  const sizeInput = maskBar.querySelector("input[data-mask-size]");
  ok(!!sizeInput, "curseur de taille du pinceau présent (barre flottante)");
  sizeInput.value = "4"; // diamètre 4 px (minimum) → rayon 2
  sizeInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  eq(state.editor.maskTool.size, 4, "taille du pinceau appliquée");
  const canvas = byId("gallery-editor-mask-canvas");
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 16, height: 16, right: 16, bottom: 16, x: 0, y: 0, toJSON() {} });
  const EvCtor = window.PointerEvent || window.MouseEvent;
  const mev = (type, x, y) => new EvCtor(type, { bubbles: true, clientX: x, clientY: y });
  const downType = window.PointerEvent ? "pointerdown" : "mousedown";
  const moveType = window.PointerEvent ? "pointermove" : "mousemove";
  const upType = window.PointerEvent ? "pointerup" : "mouseup";
  canvas.dispatchEvent(mev(downType, 2, 2));
  await settle(2);
  canvas.dispatchEvent(mev(moveType, 10, 2));
  await settle(2);
  canvas.dispatchEvent(mev(upType, 10, 2));
  await settle(2);
  const mask = state.editor.masks[maskId];
  eq(mask.gray[2 * 16 + 2], 255, "pinceau : pixel (2,2) masqué");
  eq(mask.gray[2 * 16 + 10], 255, "pinceau : pixel (10,2) masqué (trait continu)");
  eq(mask.gray[10 * 16 + 10], 0, "hors du trait : pixel intact (0)");
  ok(state.editor.lastMaskPaint && state.editor.lastMaskPaint.points.length === 2,
    "le tracé souris a produit 2 points (appui + déplacement)");

  // (d) Gomme : efface le trait.
  maskBar.querySelector('[data-mask-tool="erase"]')
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.maskTool.erase, true, "outil Gomme sélectionné");
  canvas.dispatchEvent(mev(downType, 2, 2));
  canvas.dispatchEvent(mev(moveType, 10, 2));
  canvas.dispatchEvent(mev(upType, 10, 2));
  await settle(2);
  eq(mask.gray[2 * 16 + 2], 0, "gomme : pixel (2,2) effacé");
  eq(mask.gray[2 * 16 + 10], 0, "gomme : pixel (10,2) effacé");
  // Retour au pinceau + nouveau trait (zone conservée pour la suite).
  maskBar.querySelector('[data-mask-tool="brush"]')
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  canvas.dispatchEvent(mev(downType, 1, 1));
  canvas.dispatchEvent(mev(moveType, 6, 1));
  canvas.dispatchEvent(mev(upType, 6, 1));
  await settle(4);
  eq(mask.gray[1 * 16 + 1], 255, "pinceau de nouveau actif : (1,1) masqué");
  eq(mask.gray[15 * 16 + 15], 0, "pixel éloigné non masqué");

  // (e) Export PNG mode L : signature, IHDR, CRC, pixels identiques au masque.
  const png = AppGallery.editorMaskPng(maskId);
  ok(png && png.length > 8, "PNG encodé côté client (" + (png ? png.length : 0) + " octets)");
  const dec = maskHelper.decodeL(png);
  eq(dec.w, 16, "IHDR largeur 16");
  eq(dec.h, 16, "IHDR hauteur 16");
  eq(dec.depth, 8, "IHDR bit depth 8");
  eq(dec.color, 0, "IHDR color type 0 = mode L (niveaux de gris)");
  eq(dec.compression, 0, "IHDR compression 0");
  eq(dec.filter, 0, "IHDR filtre 0");
  eq(dec.interlace, 0, "IHDR entrelacement 0");
  eq(Array.from(dec.pixels).join(","), Array.from(mask.gray).join(","),
    "les pixels du PNG mode L sont EXACTEMENT le masque dessiné");
  const dataUrl = AppGallery.pngDataUrl(png);
  ok(dataUrl.indexOf("data:image/png;base64,") === 0, "data URL PNG attendue pour le PUT");
  const roundtrip = new Uint8Array(Buffer.from(dataUrl.split(",")[1], "base64"));
  eq(Array.from(roundtrip).join(","), Array.from(png).join(","), "base64 aller-retour identique");
}

/* ══ 16. P3c : aperçu client masqué (brique render/compositeMask) + feather */
console.log("16. Aperçu client masqué (render/compositeMask) + feather");
{
  // P-UI2 : le média 1 ne porte qu'un masque → le rail est vide à l'ouverture ;
  // on y affiche Luminosité (le contrôle entrera AVANT le masque).
  state.editor.active = ["brightness"];
  AppGallery.renderEditor();
  const bright = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="brightness"][data-edit-zone="all"]');
  bright.value = "150";
  bright.dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(30); await settle(10);
  eq(state.editor.live.status, "ready", "rendu local prêt");
  const rgba = state.editor.liveRgba;
  const at = (x, y) => rgba[(y * 16 + x) * 4];
  eq(at(1, 1), 150, "DANS le masque : 100 × 1.5 = 150 (segment masqué appliqué)");
  eq(at(3, 1), 150, "le long du trait : masqué (150)");
  eq(at(15, 15), 100, "HORS du masque : pixel INCHANGÉ (100) — compositeMask de la brique");

  const callsBefore = calls.length;
  const featherInput = byId("gallery-editor-masks").querySelector("input[data-mask-feather]");
  ok(!!featherInput, "curseur feather présent");
  featherInput.value = "12";
  featherInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(30); await settle(10);
  const maskCtrl = AppGallery.editorMaskControls(state.editor.draft)[0];
  eq(maskCtrl.value, 12, "feather 12 enregistré dans le contrôle mask (valeur du .edt)");
  eq(calls.length, callsBefore, "feather : aucun appel serveur");
  eq(state.editor.live.status, "ready", "rendu local recalculé avec le feather");
}

/* ══ 17. P3c : PUT contient le masque (N7) + .edt expansé ════════════════ */
console.log("17. PUT contient le masque (N7) — .edt expansé + masques data URL");
{
  state.editorRenderPollMs = 1000;
  const payload = AppGallery.editorSave();
  await settle(16);
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }
  const put = calls.filter((c) => c.method === "PUT" && /\/api\/media\/1\/edits$/.test(c.url)).pop();
  ok(!!put, "PUT /api/media/1/edits envoyé");
  ok(!!put.body.masks, "N7 : le corps du PUT porte `masks`");
  const maskId = AppGallery.editorMaskControls(state.editor.draft)[0].id;
  ok(typeof put.body.masks[maskId] === "string", "N7 : le masque est joint sous son id de contrôle");
  const bytes = new Uint8Array(Buffer.from(put.body.masks[maskId].split(",")[1], "base64"));
  const dec = maskHelper.decodeL(bytes);
  eq(dec.color, 0, "N7 : le masque envoyé est un PNG mode L");
  eq(dec.w, 16, "N7 : largeur du masque envoyé");
  eq(Array.from(dec.pixels).join(","), Array.from(state.editor.masks[maskId].gray).join(","),
    "N7 : les pixels envoyés sont ceux du masque dessiné");
  const controls = put.body.edits.controls;
  eq(controls[0].type, "mask", "le .edt EXPANSÉ commence par le contrôle mask (segment)");
  eq(controls[0].value, 12, "feather transmis dans le .edt");
  ok(controls.some((c) => c.type === "brightness"), "les réglages suivent le masque (segment masqué)");
  eq(put.body.edits.v, 2, "document normalisé v2");
  eq(await payload, true, "sauvegarde avec masque réussie");
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }
  ok(!!state.editor.masks[maskId], "pixels du masque conservés après sauvegarde");
  ok(state.editor.draft.controls.some((c) => c.type === "mask"), "contrôle mask conservé dans le brouillon");
}

/* ══ 18. P3c : suppression du masque (orphelin) + max_mask_bytes (N8) ═════ */
console.log("18. Suppression du masque (orphelin) + dépassement max_mask_bytes (N8)");
{
  const maskId = AppGallery.editorMaskControls(state.editor.draft)[0].id;
  const removeBtn = byId("gallery-editor-masks").querySelector('[data-mask-remove="' + maskId + '"]');
  ok(!!removeBtn, "bouton de retrait du masque présent");
  removeBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(8);
  eq(AppGallery.editorMaskControls(state.editor.draft).length, 0, "contrôle mask retiré du brouillon");
  eq(Object.keys(state.editor.masks).length, 0, "pixels locaux du masque oubliés");
  eq(state.editor.activeMaskId, null, "plus de masque actif");
  ok(byId("gallery-editor-mask-wrap").classList.contains("hidden"), "surface de dessin refermée");
  ok(/non enregistrées/i.test(byId("gallery-editor-state").textContent), "en-tête : modifications non enregistrées");
  const payload = AppGallery.editorSave();
  await settle(16);
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }
  const put = calls.filter((c) => c.method === "PUT" && /\/api\/media\/1\/edits$/.test(c.url)).pop();
  ok(!!put, "PUT après retrait du masque");
  eq(put.body.masks, undefined, "plus aucun masque joint (le backend supprime l'orphelin)");
  ok(!put.body.edits.controls.some((c) => c.type === "mask"), "plus de contrôle mask dans le .edt");
  eq(await payload, true, "sauvegarde réussie");
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }

  // N8 : dépassement de max_mask_bytes → REFUS avec message, AUCUN PUT.
  const savedCaps = state.exportCapabilities;
  state.exportCapabilities = JSON.parse(JSON.stringify(savedCaps));
  state.exportCapabilities.edits.max_mask_bytes = 200; // un PNG 16×16 en fait davantage
  AppGallery.editorAddMask();
  await settle(4);
  const id2 = AppGallery.editorMaskControls(state.editor.draft)[0].id;
  ok(!!id2, "masque créé pour le test de borne");
  AppGallery.editorMaskPaintAt(4, 4, false);
  const pngSize = AppGallery.editorMaskPng(id2).length;
  ok(pngSize > 200, "prérequis : le PNG du masque dépasse la borne simulée (" + pngSize + " > 200)");
  const putsBefore = calls.filter((c) => c.method === "PUT").length;
  const saved = await AppGallery.editorSave();
  eq(saved, false, "N8 : sauvegarde refusée");
  eq(calls.filter((c) => c.method === "PUT").length, putsBefore,
    "N8 : AUCUN PUT émis avec un masque hors bornes");
  ok(/trop volumineux/i.test(state.editor.saveError || ""),
    "N8 : message honnête « trop volumineux » (" + state.editor.saveError + ")");
  ok(/trop volumineux/i.test(byId("gallery-editor-masks").textContent),
    "N8 : le message est affiché dans le panneau des masques");
  ok(byId("gallery-editor-masks").querySelector('[role="alert"]') !== null,
    "N8 : message d'alerte annoncé (role=alert)");
  ok(state.editor.dirty, "le brouillon (masque dessiné) est conservé après le refus");
  // Restaure les capacités réelles et retire le masque.
  state.exportCapabilities = savedCaps;
  AppGallery.editorRemoveMask(id2);
  await settle(4);
  eq(AppGallery.editorMaskLimitError(), "", "limites revenues : plus d'erreur");

  // Borne max_mask_side : source 16×16 > côté max 8 → création refusée.
  state.exportCapabilities = JSON.parse(JSON.stringify(savedCaps));
  state.exportCapabilities.edits.max_mask_side = 8;
  eq(AppGallery.editorAddMask(), null, "max_mask_side : création refusée (16 > 8)");
  eq(AppGallery.editorMaskControls(state.editor.draft).length, 0, "aucun masque créé hors côté max");
  // Modèle : un masque local plus grand que la borne est signalé AVANT l'envoi.
  state.editor.draft.controls.push({ id: "m_4", type: "mask", value: 0 });
  state.editor.masks.m_4 = { gray: new Uint8Array(16 * 16), w: 16, h: 16, png: null };
  ok(/côté maximum/i.test(AppGallery.editorMaskLimitError()), "max_mask_side : dépassement signalé");
  AppGallery.editorRemoveMask("m_4");
  state.exportCapabilities = savedCaps;
  await settle(4);
}

/* ══ 19. P3c : masque chargé du serveur — PNG relu, redessinable (N11) ════ */
console.log("19. Masque serveur : PNG relu (GET /edits/masks/<id>) → redessinable (N11)");
{
  // ── Banc navigateur : Image + canvas 2D simulés à partir d'ici ──────────
  // Le PNG servi est réellement DÉCODÉ par maskHelper (mêmes octets que le
  // serveur) : le test vérifie le chemin complet fetch → Blob → Image →
  // canvas → ImageData → `ed.masks[id]`, pas un raccourci.
  class FakeImage {
    constructor() {
      this.onload = null; this.onerror = null;
      this.naturalWidth = 0; this.naturalHeight = 0;
      this.width = 0; this.height = 0;
      this.__src = ''; this.__gray = null;
    }
    get src() { return this.__src; }
    set src(url) {
      this.__src = String(url);
      const hit = /^blob:test\/(\d+)$/.exec(this.__src);
      const blob = hit ? objectUrls[Number(hit[1]) - 1] : null;
      Promise.resolve().then(async () => {
        try {
          if (!blob || typeof blob.arrayBuffer !== "function") throw new Error("blob illisible");
          const dec = maskHelper.decodeL(new Uint8Array(await blob.arrayBuffer()));
          this.naturalWidth = dec.w; this.naturalHeight = dec.h;
          this.width = dec.w; this.height = dec.h;
          this.__gray = dec.pixels;
          if (this.onload) this.onload();
        } catch (e) {
          if (this.onerror) this.onerror(e);
        }
      });
    }
  }
  const ctxByCanvas = new Map();
  function fakeGetContext(kind) {
    if (kind !== "2d") return null;
    let ctx = ctxByCanvas.get(this);
    if (ctx) return ctx;
    const canvas = this;
    ctx = {
      canvas,
      __drawn: null,
      createImageData(w, h) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      putImageData(img) { canvas.__lastPut = img; },
      drawImage(img) { this.__drawn = img; },
      getImageData(x, y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        const g = this.__drawn && this.__drawn.__gray;
        if (g) {
          for (let i = 0; i < w * h; i++) {
            const v = g[i] === undefined ? 0 : g[i];
            data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
          }
        }
        return { width: w, height: h, data };
      },
    };
    ctxByCanvas.set(this, ctx);
    return ctx;
  }
  window.Image = FakeImage;
  window.HTMLCanvasElement.prototype.getContext = fakeGetContext;

  // Masque serveur 16×16 : bande gauche (x < 5) à 255, le reste à 0.
  const gray = new Uint8Array(16 * 16);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 5; x++) gray[y * 16 + x] = 255;
  SERVER_MASKS["1:m_7"] = new Uint8Array(AppGallery.encodeMaskPng(gray, 16, 16));

  state.editor.draft.controls = [
    { id: "c_1", type: "brightness", zones: { all: 1, shadows: 1, midtones: 1, highlights: 1 } },
    { id: "m_7", type: "mask", value: 6, file: "edit/originale_mask_m_7.png" },
  ];
  state.editor.masks = {};
  state.editor.activeMaskId = null;
  state.editor.maskLoadPending = {};
  state.editor.maskLoadError = {};
  state.editor.maskTool = { size: 4, erase: false };
  state.editor.dirty = false;   // état propre : le chargement ne doit rien salir
  AppGallery.renderEditor();
  await settle(8);
  const host = byId("gallery-editor-masks");
  let pick = host.querySelector('[data-mask-pick="m_7"]');
  ok(!!pick, "ligne du masque serveur affichée");
  eq(pick.disabled, false, "N11 : le bouton Dessiner est ACTIF pour un masque serveur");
  ok(/serveur/i.test(pick.title) && /redessiner/i.test(pick.title),
    "title explique l'action : " + pick.title);
  ok(/originale_mask_m_7\.png/.test(host.textContent), "référence de fichier affichée");
  eq(state.editor.masks.m_7, undefined, "aucun pixel local avant le clic");
  eq(AppGallery.editorMaskUrl(state.editor.item, "m_7"),
    "/api/media/1/edits/masks/m_7", "URL du PNG du masque conforme au contrat");

  // Clic → GET du PNG → décodage canvas → masque DESSINABLE.
  pick.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(24);
  const maskCalls = calls.filter((c) => /\/api\/media\/1\/edits\/masks\/m_7$/.test(c.url));
  eq(maskCalls.length, 1, "un seul GET du PNG du masque");
  eq(maskCalls[0].method, "GET", "lecture pure du PNG");
  ok(!!(state.editor.masks.m_7 && state.editor.masks.m_7.gray),
    "le masque serveur a des PIXELS locaux après chargement");
  const loaded = state.editor.masks.m_7;
  eq(loaded.w, 16, "largeur du masque relu = celle du PNG");
  eq(loaded.h, 16, "hauteur du masque relu = celle du PNG");
  eq(Array.from(loaded.gray).join(","), Array.from(gray).join(","),
    "les pixels relus sont EXACTEMENT ceux du PNG mode L servi");
  eq(state.editor.activeMaskId, "m_7", "le masque serveur devient le masque ACTIF");
  eq(state.editor.lastMaskLoad.ok, true, "chargement réussi (observable)");
  eq(state.editor.dirty, false, "charger un masque ne salit pas le brouillon (aucune modification)");
  ok(!byId("gallery-editor-mask-wrap").classList.contains("hidden"),
    "surface de dessin affichée pour ce masque");
  pick = host.querySelector('[data-mask-pick="m_7"]');
  eq(pick.disabled, true, "une fois actif : bouton désactivé");
  ok(/en cours de dessin/i.test(pick.title), "désactivé EXPLIQUÉ : " + pick.title);
  ok(/dessin local/.test(host.textContent), "méta du masque : pixels locaux disponibles");

  // Tracé souris sur le masque rechargé (même chemin de dessin que P3c).
  const canvas = byId("gallery-editor-mask-canvas");
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 16, height: 16, right: 16, bottom: 16, x: 0, y: 0, toJSON() {} });
  const EvCtor = window.PointerEvent || window.MouseEvent;
  const mev = (type, x, y) => new EvCtor(type, { bubbles: true, clientX: x, clientY: y });
  const downType = window.PointerEvent ? "pointerdown" : "mousedown";
  const moveType = window.PointerEvent ? "pointermove" : "mousemove";
  const upType = window.PointerEvent ? "pointerup" : "mouseup";
  canvas.dispatchEvent(mev(downType, 12, 12));
  canvas.dispatchEvent(mev(moveType, 14, 12));
  canvas.dispatchEvent(mev(upType, 14, 12));
  await settle(6);
  eq(loaded.gray[12 * 16 + 12], 255, "le tracé MODIFIE le masque rechargé (pixel peint)");
  eq(loaded.gray[12 * 16 + 14], 255, "le trait continu couvre jusqu'au dernier point");
  eq(loaded.gray[12 * 16 + 8], 0, "hors du trait : pixel du PNG d'origine intact");
  eq(loaded.gray[12 * 16 + 2], 255, "la zone d'origine (bande gauche) est conservée");
  eq(state.editor.dirty, true, "le brouillon est marqué modifié après le tracé");
  ok(byId("gallery-editor-mask-canvas").__lastPut !== undefined,
    "surimpression rouge recomposée sur le canvas (putImageData)");

  // PUT : le masque MODIFIÉ est renvoyé au serveur.
  state.editorRenderPollMs = 1000;
  const savePromise = AppGallery.editorSave();
  await settle(16);
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }
  const put = calls.filter((c) => c.method === "PUT" && /\/api\/media\/1\/edits$/.test(c.url)).pop();
  ok(!!put, "PUT /api/media/1/edits envoyé après le tracé du masque rechargé");
  ok(put.body.masks && typeof put.body.masks.m_7 === "string",
    "le masque rechargé est joint sous son id de contrôle");
  const sent = maskHelper.decodeL(new Uint8Array(Buffer.from(put.body.masks.m_7.split(",")[1], "base64")));
  eq(sent.color, 0, "le masque envoyé est un PNG mode L");
  eq(sent.w, 16, "largeur du masque envoyé");
  eq(Array.from(sent.pixels).join(","), Array.from(loaded.gray).join(","),
    "le PUT renvoie le masque MODIFIÉ (octet pour octet les pixels locaux)");
  eq(sent.pixels[12 * 16 + 12], 255, "le pixel peint est bien dans le masque envoyé");
  const maskCtrl = put.body.edits.controls.filter((c) => c.type === "mask")[0];
  eq(maskCtrl.id, "m_7", "le contrôle mask conserve son id");
  eq(maskCtrl.file, "edit/originale_mask_m_7.png", "le même fichier sidecar est réécrit (id inchangé)");
  eq(maskCtrl.value, 6, "feather transmis");
  eq(await savePromise, true, "sauvegarde réussie");
  if (state.editor.pollTimer) { clearTimeout(state.editor.pollTimer); state.editor.pollTimer = null; }

  // Feather et retrait restent possibles sur un masque serveur.
  const featherInput = host.querySelector('input[data-mask-feather="m_7"]');
  ok(!!featherInput, "curseur feather présent pour le masque serveur");
  AppGallery.editorSetMaskFeather("m_7", 9);
  eq(AppGallery.editorMaskControls(state.editor.draft).filter((c) => c.id === "m_7")[0].value, 9,
    "feather du masque serveur modifiable");

  // ── N12 : échec de chargement du PNG → bouton DÉSACTIVÉ + EXPLIQUÉ ──────
  state.editor.draft.controls.push(
    { id: "m_9", type: "mask", value: 0, file: "edit/originale_mask_m_9.png" });
  AppGallery.renderEditor();
  await settle(8);
  let pick9 = host.querySelector('[data-mask-pick="m_9"]');
  ok(!!pick9, "ligne du masque serveur m_9 affichée");
  eq(pick9.disabled, false, "actif tant que le chargement n'a pas échoué");
  maskRouteMode = "notfound";
  pick9.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(24);
  maskRouteMode = "ok";
  eq(state.editor.masks.m_9, undefined, "N12 : AUCUN pixel local posé après l'échec");
  eq(state.editor.lastMaskLoad.ok, false, "N12 : échec enregistré (observable)");
  eq(state.editor.activeMaskId, "m_7", "le masque actif n'a pas changé après l'échec");
  pick9 = host.querySelector('[data-mask-pick="m_9"]');
  eq(pick9.disabled, true, "N12 : le bouton Dessiner est DÉSACTIVÉ après l'échec de chargement");
  ok(/illisible/i.test(pick9.title) && /introuvable/i.test(pick9.title),
    "N12 : désactivé EXPLIQUÉ (cause) : " + pick9.title);
  ok(/feather/i.test(pick9.title),
    "l'explication dit ce qui reste possible : " + pick9.title);
  ok(!!host.querySelector('input[data-mask-feather="m_9"]'),
    "le feather du masque illisible reste modifiable");
  ok(!!host.querySelector('[data-mask-remove="m_9"]'),
    "le retrait du masque illisible reste possible");
  // Un second clic sur le bouton désactivé n'émet AUCUNE requête.
  const maskCallsBefore = calls.filter((c) => /\/edits\/masks\//.test(c.url)).length;
  pick9.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(8);
  eq(calls.filter((c) => /\/edits\/masks\//.test(c.url)).length, maskCallsBefore,
    "N12 : bouton désactivé → aucune requête");

  // ── Borne max_mask_side à la relecture d'un masque serveur trop grand ───
  const savedCaps = state.exportCapabilities;
  state.exportCapabilities = JSON.parse(JSON.stringify(savedCaps));
  state.exportCapabilities.edits.max_mask_side = 8;
  SERVER_MASKS["1:m_big"] = new Uint8Array(AppGallery.encodeMaskPng(new Uint8Array(16 * 16), 16, 16));
  state.editor.draft.controls.push(
    { id: "m_big", type: "mask", value: 0, file: "edit/originale_mask_m_big.png" });
  AppGallery.renderEditor();
  await settle(8);
  const pickBig = host.querySelector('[data-mask-pick="m_big"]');
  ok(!!pickBig, "ligne du masque serveur hors borne affichée");
  pickBig.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(24);
  eq(state.editor.masks.m_big, undefined, "masque serveur 16×16 refusé (côté max 8)");
  ok(/trop grand/i.test(state.editor.lastMaskLoad.error || ""),
    "message honnête « trop grand » : " + state.editor.lastMaskLoad.error);
  eq(host.querySelector('[data-mask-pick="m_big"]').disabled, true,
    "hors borne → bouton désactivé");
  state.exportCapabilities = savedCaps;
  AppGallery.editorRemoveMask("m_big");
  await settle(4);
  AppGallery.editorRemoveMask("m_9");
  await settle(4);
  AppGallery.editorRemoveMask("m_7");
  await settle(4);
  eq(AppGallery.editorMaskControls(state.editor.draft).length, 0, "masques retirés du brouillon");
  AppGallery.closeEditor();
  await settle(4);
  eq(Object.keys(state.editor.maskLoadPending).length, 0,
    "état de chargement remis à zéro à la fermeture");
  eq(Object.keys(state.editor.maskLoadError).length, 0,
    "erreurs de chargement remises à zéro à la fermeture");
}

/* ══ 20. P3e : aperçu HORS thread principal (Worker) + résolution adaptative ══
 * Contrôles négatifs (harnais hors dépôt) :
 *   P1 rendus obsolètes non annulés (le plus ancien écrase le dernier) → § 20 ROUGE ;
 *   P2 l'aperçu après mouvement reste à la résolution réduite          → § 20 ROUGE ;
 *   P3 le rendu d'aperçu bloque le fil principal (render direct)       → § 20 ROUGE ;
 *   P4 le repli sans Worker ne rend rien                               → § 20 ROUGE ;
 *   P6 le document d'aperçu n'est pas normalisé                        → § 20 ROUGE ;
 *   P7 erreur de RENDU du Worker sans repli                            → § 20 ROUGE ;
 *   P8 le repli du Worker rend DEUX fois                               → § 20 ROUGE ;
 *   P9 la note annonce la résolution réduite comme l'aperçu final      → § 20 ROUGE.
 */
console.log("20. P3e : Worker de rendu, dernière demande gagnante, résolution adaptative");
{
  const workerMod = await import("./holaf-image-editor-worker.js");
  ok(typeof workerMod.createHolafImageEditorWorker === "function",
    "le module Worker expose sa fabrique (testable sans Worker réel)");

  // ── Le module Worker lui-même : la DERNIÈRE demande gagne ────────────────
  {
    const posted = [];
    const mgr = workerMod.createHolafImageEditorWorker({ postMessage: (m) => posted.push(m) });
    mgr.handle({
      type: "source",
      full: { w: 4, h: 4, rgba: new Uint8ClampedArray(4 * 4 * 4).fill(100) },
      reduced: null,
    });
    ok(!!mgr.size().full && mgr.size().full.w === 4, "source d'aperçu mémorisée dans le Worker");
    const doc = (v) => ({ v: 2, controls: [{ id: "c_1", type: "brightness", zones: { all: v } }] });
    // Trois demandes dans la MÊME tâche : une seule doit être calculée.
    mgr.handle({ type: "render", seq: 1, gen: 1, mode: "final", edits: doc(0.5), masks: {} });
    mgr.handle({ type: "render", seq: 2, gen: 2, mode: "final", edits: doc(1.0), masks: {} });
    mgr.handle({ type: "render", seq: 3, gen: 3, mode: "final", edits: doc(1.5), masks: {} });
    await sleep(20);
    eq(posted.length, 1, "coalescence : UN SEUL calcul pour une rafale de demandes");
    eq(posted[0].seq, 3, "la DERNIÈRE demande est celle qui est calculée (seq 3)");
    eq(posted[0].gen, 3, "le résultat porte la génération de la dernière demande");
    eq(posted[0].rgba[0], 150, "le résultat est bien celui de la dernière demande (100 × 1,5 = 150)");
    eq(mgr.stats().rendered, 1, "un seul rendu exécuté (observable du Worker)");
    // Une demande arrivée PENDANT un calcul repart juste après.
    posted.length = 0;
    mgr.handle({ type: "render", seq: 4, gen: 4, mode: "final", edits: doc(1), masks: {} });
    await sleep(20);
    eq(posted.length, 1, "demande isolée : calcul immédiat");
    eq(posted[0].seq, 4, "seq 4 calculée");
    // `fast` utilise la source RÉDUITE quand elle existe.
    mgr.handle({
      type: "source",
      full: { w: 4, h: 4, rgba: new Uint8ClampedArray(4 * 4 * 4).fill(200) },
      reduced: { w: 2, h: 2, rgba: new Uint8ClampedArray(2 * 2 * 4).fill(40) },
    });
    posted.length = 0;
    mgr.handle({ type: "render", seq: 5, gen: 5, mode: "fast", edits: doc(1) });
    await sleep(20);
    eq(posted.length, 1, "rendu rapide calculé");
    eq(posted[0].w, 2, "mode fast → source RÉDUITE (2×2)");
    eq(posted[0].rgba[0], 40, "les pixels sont ceux de la source réduite (40)");
    mgr.handle({ type: "render", seq: 6, gen: 6, mode: "final", edits: doc(1), masks: {} });
    await sleep(20);
    eq(posted.length, 2, "rendu final calculé");
    eq(posted[1].w, 4, "mode final → source COMPLÈTE (4×4)");
    eq(posted[1].rgba[0], 200, "les pixels sont ceux de la source complète (200)");
  }

  // ── Banc applicatif : éditeur ouvert + source d'aperçu 64×64 ─────────────
  state.editorPreviewDebounceMs = 5;
  state.editorLiveFastSide = 32;
  state.editorLiveFinalDebounceMs = 25;
  AppGallery.openEditor(state.collection.at(0));
  await settle(40);
  if (state.editor.preview && state.editor.preview.timer) {
    clearTimeout(state.editor.preview.timer);
    state.editor.preview.timer = null;
  }
  const SRC_W = 64, SRC_H = 64;
  const srcRgba = new Uint8ClampedArray(SRC_W * SRC_H * 4);
  for (let i = 0; i < SRC_W * SRC_H; i++) {
    srcRgba[i * 4] = (i * 7) & 255;
    srcRgba[i * 4 + 1] = (i * 13) & 255;
    srcRgba[i * 4 + 2] = (i * 29) & 255;
    srcRgba[i * 4 + 3] = 255;
  }
  const resetEditorForWorker = () => {
    state.editor.source = {
      status: "ready", w: SRC_W, h: SRC_H, scale: 1, error: "", reduced: null, rgba: srcRgba,
    };
    state.editor.sourceRev = (state.editor.sourceRev || 0) + 1;
    state.editor.worker = null;
    state.editor.workerBroken = false;
    state.editor.workerSourceRev = 0;
    state.editor.workerMaskRev = -1;   // P-UI3b : force la poussée des masques
    state.editor.maskRev = (state.editor.maskRev || 0) + 1;
    state.editor.workerSeq = 0;
    state.editor.workerAnswerSeq = 0;
    state.editor.liveGen = 0;
    state.editor.liveDiscarded = 0;
    state.editor.live = { status: "idle", w: 0, h: 0, error: "", warnings: [], final: false, gen: 0 };
    state.editor.liveRgba = null;
    state.editor.liveRenders = 0;
    state.editor.masks = {};
    state.editor.draft = AppGallery.editorEmptyDraft();
    state.editor.dirty = false;
  };

  // Worker simulé : on CAPTURE ce que l'appli poste et on décide quand répondre.
  function makeFakeWorker() {
    const w = {
      sent: [],
      terminated: 0,
      onmessage: null,
      onerror: null,
      postMessage(msg) { w.sent.push(msg); },
      terminate() { w.terminated += 1; },
    };
    return w;
  }

  // ── Espion du rendu SYNCHRONE (fil principal) ────────────────────────────
  const realEditor = window.HolafImageEditor;
  let syncRenders = 0;
  const spied = Object.freeze(Object.assign({}, realEditor, {
    render: function () {
      syncRenders += 1;
      return realEditor.render.apply(null, arguments);
    },
  }));
  window.HolafImageEditor = spied;

  // ── P3 / P1 / P6 : le rendu est DÉLÉGUÉ, la dernière demande gagne ───────
  resetEditorForWorker();
  state.editor.draft = { controls: [{ id: "c_1", type: "brightness", value: 1.5, range: "all" }] };
  const fake = makeFakeWorker();
  const builtWorkerArgs = [];
  state.editorWorkerFactory = function () { builtWorkerArgs.push(arguments.length); return fake; };
  // P-UI2 : le rail n'affiche que les lignes de ed.active (ici : Luminosité,
  // seule ligne de l'édition du média 1) — garde explicite de la ligne.
  if (state.editor.active.indexOf("brightness") === -1) {
    state.editor.active.push("brightness");
    AppGallery.renderEditor();
  }
  const slider = byId("gallery-editor-controls").querySelector(
    'input[data-edit-type="brightness"][data-edit-zone="all"]');
  const rendersBefore = state.editor.liveRenders;
  // Rafale de 3 mouvements de curseur (comme un glissement réel).
  for (const v of [120, 130, 150]) {
    slider.value = String(v);
    slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  eq(syncRenders, 0, "P3 : AUCUN rendu de la brique sur le fil principal pendant les mouvements");
  eq(state.editor.liveRenders - rendersBefore, 0,
    "P3 : l'aperçu n'est pas calculé tant que le Worker n'a pas répondu (fil principal libre)");
  eq(builtWorkerArgs.length, 1, "le Worker est créé UNE seule fois (réutilisé ensuite)");
  ok(fake.sent.length >= 4, "source + 3 demandes de rendu postées dans le Worker");
  eq(fake.sent[0].type, "source", "la source d'aperçu est poussée d'abord");
  eq(fake.sent[0].full.w, SRC_W, "source complète poussée (64×64)");
  ok(!!fake.sent[0].reduced && fake.sent[0].reduced.w === 32,
    "P2 : source RÉDUITE poussée avec la source (côté long 32 = editorLiveFastSide)");
  const fastMsgs = fake.sent.filter((m) => m.type === "render");
  eq(fastMsgs.length, 3, "une demande par mouvement (le Worker coalesce, pas l'appli)");
  eq(fastMsgs.map((m) => m.mode).join(","), "fast,fast,fast",
    "pendant le mouvement : rendus RÉDUITS (mode fast)");
  eq(fastMsgs.map((m) => m.gen).join(","), "1,2,3", "chaque demande porte sa GÉNÉRATION de brouillon");
  eq(fastMsgs.map((m) => m.seq).join(","), "1,2,3", "numéro de demande croissant");
  eq(fastMsgs[2].edits.v, 2, "P6 : le document envoyé est NORMALISÉ (v: 2)");
  eq(JSON.stringify(fastMsgs[2].edits.controls[0].zones),
    JSON.stringify({ all: 1.5, shadows: 1, midtones: 1, highlights: 1 }),
    "P6 : v1 {value, range} migré en zones v2 dans le document d'aperçu");
  eq(fastMsgs[2].edits.controls[0].zones.all, 1.5, "la dernière valeur du curseur est celle envoyée");
  ok(!fastMsgs[0].masks, "aucun masque envoyé pour un rendu réduit");

  // ── Réponses du VRAI Worker, livrées à l'ENVERS (P1) ─────────────────────
  const posted = [];
  const realWorker = workerMod.createHolafImageEditorWorker({ postMessage: (m) => posted.push(m) });
  for (const m of fake.sent) realWorker.handle(m);
  await sleep(40);
  const results = posted.filter((m) => m.type === "result");
  eq(results.length, 1, "le Worker réel ne rend QUE la dernière demande de la rafale");
  eq(results[0].seq, 3, "résultat de seq 3 (dernière demande)");
  eq(results[0].w, 32, "P2 : résultat de mouvement en résolution RÉDUITE (32×32)");
  // Livraison dans le désordre : le résultat PÉRIMÉ (seq 1) arrive en DERNIER.
  fake.onmessage({ data: results[0] });
  const firstRgba = state.editor.liveRgba;
  ok(!!firstRgba && firstRgba[0] === results[0].rgba[0], "le résultat courant est affiché");
  eq(state.editor.live.final, false, "l'aperçu de mouvement n'est PAS marqué final");
  eq(state.editor.live.w, 32, "l'état live porte la résolution réduite");
  const stale = { type: "result", seq: 1, gen: 1, mode: "fast",
    w: 32, h: 32, rgba: new Uint8ClampedArray(32 * 32 * 4).fill(7), warnings: [] };
  fake.onmessage({ data: stale });
  eq(state.editor.liveRgba[0], firstRgba[0],
    "P1 : un résultat PÉRIMÉ (gen 1) n'écrase pas le dernier (gen 3)");
  eq(state.editor.liveDiscarded, 1, "P1 : le résultat périmé est compté comme jeté");
  eq(state.editor.liveRgba[0] !== 7, true, "P1 : les pixels périmés (valeur 7) ne sont jamais affichés");
  // La note dit HONNÊTEMENT qu'il s'agit d'un aperçu RÉDUIT de mouvement
  // (P-UI1 : le blob est à SA résolution 32×32, plus aucun agrandissement ; la
  // note ne fait pas passer « 32×32 » pour la résolution de l'aperçu).
  const noteFast = byId("gallery-editor-live-note").textContent;
  ok(/réduit pendant le mouvement/i.test(noteFast),
    "P9 : la note annonce un aperçu RÉDUIT pendant le mouvement (" + noteFast + ")");
  ok(/32×32/.test(noteFast),
    "P9 : la note donne les dimensions RÉELLES du rendu réduit affiché (" + noteFast + ")");
  ok(/non enregistré/i.test(noteFast), "la note rappelle que rien n'est enregistré");
  // P-UI1 : le RENDU RÉDUIT est affiché dans le CANVAS du viewport (P-UI3b :
  // putImageData direct, plus de PNG/blob à décoder) ; le viewport garde les
  // dimensions du rendu PLEIN (64×64) pour que le cadrage ne saute pas.
  const liveCanvas = byId("gallery-editor-live-canvas");
  ok(!!liveCanvas, "P-UI3b : canvas d'affichage de l'aperçu présent dans le viewport");
  ok(!byId("gallery-editor-live-wrap").classList.contains("hidden"),
    "P2 : l'aperçu réduit est AFFICHÉ (follower d'aperçu visible)");
  const putFast = liveCanvas.__lastPut;
  ok(!!putFast, "P-UI3b (H1) : l'aperçu est posé par putImageData dans le canvas d'affichage");
  eq(putFast.width, 32, "P2 : canvas d'affichage à la résolution du rendu réduit (32), JAMAIS agrandi");
  eq(putFast.height, 32, "hauteur du canvas réduit = 32");
  eq(Buffer.compare(Buffer.from(putFast.data), Buffer.from(results[0].rgba)), 0,
    "0 LSB : pixels du canvas d'affichage = sortie exacte de la brique");
  eq(state.editor.viewportSize && state.editor.viewportSize.w, SRC_W,
    "P2 : dimensions IMAGE du viewport = rendu PLEIN (64), pas la résolution réduite");

  // ── Après l'arrêt du mouvement : rendu PLEINE résolution (P2) ────────────
  await sleep(80);
  const finalMsgs = fake.sent.filter((m) => m.type === "render" && m.mode === "final");
  eq(finalMsgs.length, 1, "P2 : UNE demande finale après l'arrêt du mouvement");
  eq(finalMsgs[0].gen, 3, "la demande finale porte la dernière génération");
  eq(finalMsgs[0].edits.controls[0].zones.all, 1.5, "la demande finale porte le dernier réglage");
  ok(finalMsgs[0].masks === undefined,
    "P-UI3b (T4) : les masques ne voyagent plus dans la demande de rendu");
  eq(fake.sent.filter((m) => m.type === "masks").length, 1,
    "P-UI3b (T4) : masques poussés UNE fois par révision dans le Worker");
  for (const m of fake.sent.slice(fake.sent.indexOf(finalMsgs[0]))) realWorker.handle(m);
  await sleep(40);
  const finalRes = posted.filter((m) => m.type === "result" && m.mode === "final").pop();
  ok(!!finalRes, "le Worker réel a rendu la résolution complète");
  eq(finalRes.w, SRC_W, "P2 : résultat final à la résolution d'aperçu (64), pas 32");
  eq(finalRes.h, SRC_H, "hauteur finale = 64");
  fake.onmessage({ data: finalRes });
  eq(state.editor.live.final, true, "P2 : l'aperçu final est marqué FINAL (jamais réduit)");
  eq(state.editor.live.w, SRC_W, "l'état live porte la résolution d'aperçu");
  const noteFinal = byId("gallery-editor-live-note").textContent;
  ok(!/réduit pendant le mouvement/i.test(noteFinal),
    "P9 : l'aperçu FINAL n'est plus annoncé comme réduit (" + noteFinal + ")");
  ok(new RegExp(SRC_W + "×" + SRC_H).test(noteFinal),
    "P9 : la note finale donne la résolution d'aperçu (" + noteFinal + ")");
  // 0 LSB : l'aperçu final est EXACTEMENT la sortie de la brique.
  const expected = realEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  eq(Array.from(state.editor.liveRgba).join(","), Array.from(expected.rgba).join(","),
    "0 LSB : l'aperçu final est identique à la sortie de la brique");
  // P-UI1/P-UI3b : l'aperçu final est écrit dans le canvas d'affichage
  // (putImageData), 0 LSB avec la sortie de la brique — aucun PNG, aucun blob.
  const putFinal = liveCanvas.__lastPut;
  ok(!!putFinal, "l'aperçu final est posé par putImageData dans le canvas d'affichage");
  eq(putFinal.width, SRC_W, "canvas d'affichage final à la résolution d'aperçu (64)");
  eq(putFinal.height, SRC_H, "hauteur finale = 64");
  eq(Buffer.compare(Buffer.from(putFinal.data), Buffer.from(expected.rgba)), 0,
    "0 LSB : pixels du canvas affiché == sortie de la brique (octet pour octet)");
  ok(byId("gallery-editor-image").classList.contains("gallery-editor-image--covered"),
    "P-UI3b : l'<img> est couverte (visibility) pendant l'aperçu local");
  eq(expected.rgba[4] !== srcRgba[4], true,
    "prérequis : le rendu MODIFIE réellement la source (pixel 1 : "
    + srcRgba[4] + " → " + expected.rgba[4] + ")");
  // Un rendu réduit arrivé APRÈS le final ne dégrade pas l'aperçu.
  fake.onmessage({ data: results[0] });
  eq(state.editor.live.final, true, "un rendu réduit tardif ne remplace pas l'aperçu final");
  eq(Array.from(state.editor.liveRgba).join(","), Array.from(expected.rgba).join(","),
    "les pixels de l'aperçu final sont conservés");

  // ── Masque local → pas de réduction SEULEMENT s'il a des pixels (T2) ────
  eq(AppGallery.editorLiveCanReduce(), true, "source 64×64 sans masque : réduction possible");
  const emptyMask = { gray: new Uint8Array(SRC_W * SRC_H), w: SRC_W, h: SRC_H, png: null,
    nonEmpty: false, nonZero: 0 };
  state.editor.masks = { m_1: emptyMask };
  eq(AppGallery.editorLiveCanReduce(), true,
    "T2 : un masque VIDE (tous zéros) ne bloque PAS l'aperçu réduit");
  emptyMask.nonEmpty = true;
  state.editor.masks = {};
  state.editor.masks = { m_1: { gray: new Uint8Array(SRC_W * SRC_H).fill(255), w: SRC_W, h: SRC_H, png: null,
    nonEmpty: true, nonZero: SRC_W * SRC_H } };
  eq(AppGallery.editorLiveCanReduce(), false,
    "un masque NON VIDE (taille de l'aperçu) interdit l'aperçu réduit");
  state.editor.masks = {};

  // ── Réduction entière (pure) ─────────────────────────────────────────────
  const small = new Uint8ClampedArray([0, 0, 0, 255, 200, 200, 200, 255, 200, 200, 200, 255, 200, 200, 200, 255]);
  const red = AppGallery.editorDownscaleRgba(small, 2, 2, 1);
  ok(!!red && red.w === 1 && red.h === 1, "réduction 2×2 → 1×1");
  eq(red.rgba[0], 150, "moyenne entière (0 + 200 + 200 + 200) / 4 = 150");
  eq(red.rgba[3], 255, "alpha moyen conservé");
  eq(AppGallery.editorDownscaleRgba(small, 2, 2, 8), null, "source plus petite que le côté : rien à réduire");
  eq(AppGallery.editorDownscaleRgba(null, 2, 2, 1), null, "entrée invalide → null");

  // ── P4 : repli quand AUCUN Worker n'est disponible ───────────────────────
  resetEditorForWorker();
  state.editorWorkerFactory = null;             // jsdom n'a pas de window.Worker
  state.editor.worker = null;
  state.editor.workerBroken = false;
  state.editor.draft = AppGallery.editorEmptyDraft();
  syncRenders = 0;
  const rendersBeforeFallback = state.editor.liveRenders;
  for (const v of [110, 140]) {
    slider.value = String(v);
    slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  await sleep(60);
  eq(AppGallery.editorWorkerUsable(), false, "P4 : aucun Worker disponible → repli synchrone");
  eq(syncRenders, 1, "P4 : le repli rend UNE fois sur le fil principal (débouncé)");
  eq(state.editor.liveRenders - rendersBeforeFallback, 1, "P4 : un seul rendu pour la rafale");
  eq(state.editor.live.status, "ready", "P4 : l'aperçu est PRODUIT sans Worker");
  eq(state.editor.live.final, true, "P4 : le repli produit la résolution d'aperçu complète");
  eq(state.editor.live.w, SRC_W, "P4 : dimensions de la source d'aperçu");
  ok(!!state.editor.liveRgba, "P4 : les pixels de l'aperçu sont là");
  const expectedFallback = realEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  eq(Array.from(state.editor.liveRgba).join(","), Array.from(expectedFallback.rgba).join(","),
    "P4 : le repli rend le même résultat que la brique (0 LSB)");

  // ── Erreur de RENDU du Worker (P7) → repli immédiat, UN SEUL rendu (P8) ────
  resetEditorForWorker();
  const dying = makeFakeWorker();
  state.editorWorkerFactory = function () { return dying; };
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.dirty = true;
  syncRenders = 0;
  const rendersBeforeBoom = state.editor.liveRenders;
  slider.value = "120";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  ok(dying.sent.length >= 2, "la demande est partie dans le Worker");
  eq(syncRenders, 0, "aucun rendu sur le fil principal tant que le Worker travaille");
  // Échec DÉTERMINISTE du rendu : le Worker répond `error` (il ne plante pas).
  dying.onmessage({ data: { type: "error", seq: 1, gen: state.editor.liveGen, mode: "fast", message: "boom" } });
  eq(state.editor.workerBroken, true,
    "P7 : un échec de rendu du Worker l'abandonne (workerBroken)");
  eq(state.editor.worker, null, "P7 : le Worker fautif est lâché");
  eq(dying.terminated, 1, "P7 : le Worker fautif est terminé");
  // H3 : le repli n'est PAS calculé dans le gestionnaire d'évènement du Worker
  // (planifié à la prochaine frame) — et il est SIGNALÉ dans la note (T6).
  eq(syncRenders, 0, "H3 : le repli n'est pas exécuté dans le gestionnaire du Worker (différé)");
  ok(/sans Worker/i.test(byId("gallery-editor-live-note").textContent)
    && /repli lent/i.test(byId("gallery-editor-live-note").textContent),
    "T6/H3 : la note d'aperçu annonce le repli sans Worker : "
    + byId("gallery-editor-live-note").textContent);
  await sleep(60); await settle(6);
  eq(syncRenders, 1, "P7 : le repli synchrone rend l'aperçu (une fois, à la frame suivante)");
  eq(state.editor.live.status, "ready", "P7 : l'aperçu n'est pas laissé en erreur");
  eq(state.editor.live.final, true, "P7 : le repli produit la résolution d'aperçu complète");
  eq(state.editor.live.w, SRC_W, "P7 : dimensions de la source d'aperçu");
  ok(!/boom/.test(state.editor.live.error), "P7 : l'erreur du Worker est effacée par le repli");
  eq(state.editor.liveRenders - rendersBeforeBoom, 1, "P8 : UN SEUL rendu pour l'échec");
  // Un `worker.onerror` tardif (le Worker est déjà lâché) ne relance rien.
  dying.onerror && dying.onerror(new window.Event("error"));
  // P8 : le repli débouncé ne vient PAS par-dessus le repli immédiat.
  await sleep(60);
  eq(syncRenders, 1, "P8 : pas de second rendu après l'échec (repli débouncé vidé)");
  eq(state.editor.liveRenders - rendersBeforeBoom, 1, "P8 : toujours un seul rendu");
  eq(state.editor.live.status, "ready", "l'aperçu reste affiché après l'abandon du Worker");
  // ── Erreur du Worker sans source exploitable : l'erreur est affichée ──────
  resetEditorForWorker();
  const dying2 = makeFakeWorker();
  state.editorWorkerFactory = function () { return dying2; };
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.dirty = true;
  slider.value = "130";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  ok(typeof dying2.onmessage === "function", "le Worker de secours est branché");
  // La source d'aperçu devient illisible pendant le rendu : plus rien à replier.
  state.editor.source = { status: "error", w: 0, h: 0, scale: 1,
    error: "source illisible", reduced: null, rgba: null };
  dying2.onmessage({ data: { type: "error", seq: 1, gen: state.editor.liveGen, mode: "fast", message: "boom" } });
  eq(state.editor.live.status, "error",
    "sans source prête, l'erreur du Worker est affichée honnêtement");
  ok(/boom/.test(state.editor.live.error), "le message d'erreur du Worker est remonté");
  eq(state.editor.workerBroken, true, "le Worker est abandonné même sans source");
  eq(syncRenders, 1, "sans source prête, un échec du Worker ne rend rien de plus");
  state.editorWorkerFactory = null;
  window.HolafImageEditor = realEditor;         // retire l'espion du rendu synchrone
  AppGallery.closeEditor();
  await settle(6);
  eq(state.editor.worker, null, "le Worker est libéré à la fermeture du panneau");
}

/* ══ 21. P-UI1 : viewport (zoom/pan) + aperçu WYSIWYG sur l'image affichée ══
 * Contrôles négatifs par mutation (harnais hors dépôt) :
 *   Q1 le zoom/pan ne fonctionne pas dans l'éditeur                 → § 21 ROUGE ;
 *   Q2 la preview ne suit pas l'affichage réel (transform divergent) → § 21 ROUGE ;
 *   Q3 un zoom déclenche un rendu                                  → § 21 ROUGE ;
 *   Q4 la version fast est présentée comme finale                  → § 20/21 ROUGE ;
 *   Q5 le blob n'est pas libéré (revoke manquant)                   → § 21 ROUGE ;
 *   Q6 le rendu perd le 0 LSB (agrandissement/mauvaise source)       → § 20/21 ROUGE ;
 *   Q7 setImageSize manquant après un crop (dims/cadrage confondus)  → § 21 ROUGE ;
 *   Q8 Réessayer devient inatteignable                              → § 5 ROUGE ;
 *   Q9 un id DOM non déclaré dans ADDED_IDS                          → test_gallery_layout ROUGE.
 */
console.log("21. P-UI1 : viewport zoom/pan + preview WYSIWYG (Q1-Q8)");
{
  state.editorPreviewDebounceMs = 5;
  state.editorWorkerFactory = null;   // repli synchrone (déterministe)
  state.editor.worker = null;
  state.editor.workerBroken = false;

  // ── Géométrie du viewport (jsdom n'a pas de layout) ────────────────────
  const vpEl = byId("gallery-editor-viewport");
  const imgEl = byId("gallery-editor-image");
  const rect = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} };
  vpEl.getBoundingClientRect = () => rect;
  Object.defineProperty(vpEl, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(vpEl, "clientHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(imgEl, "offsetHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(imgEl, "offsetTop", { configurable: true, get: () => 0 });

  // ── Banc viewport : espionne create/setImageSize/fit/destroy autour de la
  //    VRAIE brique HolafViewport (0 dépendance, géométrie réelle). ──
  const realViewport = window.HolafViewport;
  const vpCalls = { create: [], resize: [], fit: 0, destroyed: 0 };
  let lastVp = null;
  window.HolafViewport = {
    version: realViewport.version,
    create(container, opts) {
      vpCalls.create.push({ container, opts });
      const inst = realViewport.create(container, opts);
      const origSet = inst.setImageSize.bind(inst);
      inst.setImageSize = function (w, h) { vpCalls.resize.push({ w, h }); return origSet(w, h); };
      const origFit = inst.fit.bind(inst);
      inst.fit = function () { vpCalls.fit += 1; return origFit(); };
      const origDestroy = inst.destroy.bind(inst);
      inst.destroy = function () { vpCalls.destroyed += 1; return origDestroy(); };
      lastVp = inst;
      return inst;
    },
  };

  AppGallery.openEditor(state.collection.at(0));
  await settle(16);
  // (l'aperçu serveur a pu échouer sur le fetch simulé : ce n'est pas le sujet)
  ok(vpCalls.create.length === 1, "Q1 : le viewport HolafViewport est créé UNE fois à l'ouverture");
  const created = vpCalls.create[0];
  eq(created.container, vpEl, "viewport créé dans #gallery-editor-viewport");
  eq(created.opts.content, imgEl, "le CONTENU du viewport est l'UNIQUE image affichée");
  eq(created.opts.maxZoom, 30, "maxZoom 30");
  eq(created.opts.minZoom, "fit", "minZoom 'fit'");
  eq(created.opts.wheel, true, "molette active");
  eq(created.opts.drag, true, "glisser actif");
  eq(created.opts.dragButton, 0, "bouton de glisser = 0 (gauche)");
  eq(created.opts.doubleClickZoom, true, "double-clic zoom actif");
  eq(created.opts.panClamp, true, "pan borné à la vue");
  eq(created.opts.zoomFactor, 1.1, "facteur de zoom 1.1");
  eq(typeof created.opts.canDrag, "function", "canDrag fourni par l'hôte");
  ok(state.editor.viewport === lastVp, "le viewport est mémorisé dans l'état de l'éditeur");
  for (const fn of ["setImageSize", "fit", "getTransform", "zoomBy", "panBy", "on", "addFollower"]) {
    eq(typeof lastVp[fn], "function", "API HolafViewport exposée : " + fn);
  }

  // Source d'aperçu 64×64 + brouillon vierge.
  const SRC_W = 64, SRC_H = 64;
  const srcRgba = new Uint8ClampedArray(SRC_W * SRC_H * 4);
  for (let i = 0; i < SRC_W * SRC_H; i++) {
    srcRgba[i * 4] = (i * 7 + 11) & 255;
    srcRgba[i * 4 + 1] = (i * 13 + 23) & 255;
    srcRgba[i * 4 + 2] = (i * 29 + 37) & 255;
    srcRgba[i * 4 + 3] = 255;
  }
  state.editor.source = { status: "ready", w: SRC_W, h: SRC_H, scale: 1, error: "", reduced: null, rgba: srcRgba };
  state.editor.sourceRev = (state.editor.sourceRev || 0) + 1;
  state.editor.masks = {};
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.dirty = false;
  state.editor.live = { status: "idle", w: 0, h: 0, error: "", warnings: [], final: false, gen: 0 };
  state.editor.liveRgba = null;
  state.editor.liveRenders = 0;

  const slider21 = () => {
    // P-UI2 : le rail n'affiche que les lignes de ed.active — on garantit
    // Luminosité (seule ligne de l'édition du média 1).
    if (state.editor.active.indexOf("brightness") === -1) {
      state.editor.active.push("brightness");
      AppGallery.renderEditor();
    }
    return byId("gallery-editor-controls").querySelector(
      'input[data-edit-type="brightness"][data-edit-zone="all"]');
  };
  // ── (a) Un mouvement de curseur → putImageData dans le canvas d'affichage ─
  const liveCanvas21 = byId("gallery-editor-live-canvas");
  const objsBefore21 = objectUrls.length;
  const imgSrcBefore21 = imgEl.getAttribute("src") || "";
  const s1 = slider21();
  s1.value = "150";
  s1.dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(40); await settle(10);
  eq(state.editor.live.status, "ready", "rendu local prêt après le mouvement");
  eq(state.editor.liveRenders, 1, "un seul rendu pour un mouvement");
  const doc1 = AppGallery.editorLiveDoc();
  const exp1 = window.HolafImageEditor.render(srcRgba, SRC_W, SRC_H, doc1, { masks: {} });
  // P-UI3b (H1/T1) : l'aperçu est posé par putImageData dans le canvas affiché
  // — AUCUN encodage PNG, AUCUN Blob, AUCUN objectURL, AUCUN décodage.
  const put1 = liveCanvas21.__lastPut;
  ok(!!put1, "T1 : l'aperçu local est posé par putImageData dans le canvas d'affichage");
  eq(put1.width, SRC_W, "canvas d'affichage à la largeur du rendu");
  eq(put1.height, SRC_H, "hauteur du canvas d'affichage");
  eq(Buffer.compare(Buffer.from(put1.data), Buffer.from(exp1.rgba)), 0,
    "Q6/T9 : pixels du canvas affiché == sortie de la brique (0 LSB)");
  eq(objectUrls.length, objsBefore21,
    "T1/H1 : AUCUN Blob / objectURL créé pour l'aperçu local");
  ok(!byId("gallery-editor-live-wrap").classList.contains("hidden"),
    "le follower d'aperçu est visible");
  ok(imgEl.classList.contains("gallery-editor-image--covered"),
    "l'<img> est couverte (visibility) pendant l'aperçu local");
  eq(imgEl.getAttribute("src") || "", imgSrcBefore21,
    "l'aperçu local ne touche PLUS au src de l'image affichée (H1)");

  // ── (b) 10 molette + 5 glisser font varier le transform SANS rendu (Q1/Q3) ─
  eq(typeof state.editor.source, "object", "source prête");
  const vp = state.editor.viewport;
  const makeWheel = (deltaY, clientX, clientY) => {
    const ev = typeof window.WheelEvent === "function"
      ? new window.WheelEvent("wheel", { deltaY, clientX, clientY, bubbles: true, cancelable: true })
      : new window.Event("wheel", { bubbles: true, cancelable: true });
    if (ev.deltaY === undefined) ev.deltaY = deltaY;
    if (ev.clientX === undefined) ev.clientX = clientX;
    if (ev.clientY === undefined) ev.clientY = clientY;
    return ev;
  };
  const T0 = Object.assign({}, vp.getTransform());
  for (let i = 0; i < 10; i++) vpEl.dispatchEvent(makeWheel(-100, 400, 300));
  const T1 = Object.assign({}, vp.getTransform());
  ok(T1.scale > T0.scale * 2, "Q1 : 10 mouvements de molette zooment (" + T0.scale + " → " + T1.scale + ")");
  ok(/scale\(/.test(imgEl.style.transform || ""),
    "Q2 : le transform du viewport est appliqué à l'IMAGE AFFICHÉE (content) : " + imgEl.style.transform);
  // Glisser : mousedown sur l'image (dragTarget = content) + 5 mousemove.
  imgEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 400, clientY: 300 }));
  for (let i = 1; i <= 5; i++) {
    window.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 400 + i * 12, clientY: 300 + i * 6 }));
  }
  window.dispatchEvent(new window.MouseEvent("mouseup", { clientX: 460, clientY: 330 }));
  const T2 = Object.assign({}, vp.getTransform());
  ok(T2.tx !== T1.tx || T2.ty !== T1.ty, "Q1 : le glisser (5 mouvements) déplace l'image (pan)");
  // Laisse le temps à un éventuel rendu débouncé : zoomer/glisser n'en produit AUCUN.
  await sleep(30); await settle(4);
  eq(state.editor.liveRenders, 1, "Q3 : zoomer/glisser ne déclenche AUCUN rendu (liveRenders inchangé)");
  eq(state.editor.live.w, SRC_W, "le rendu local courant reste intact après zoom");

  // ── (c) Un rendu qui arrive PENDANT un zoom s'affiche au transform courant
  const T3 = Object.assign({}, vp.getTransform());
  const resizeBefore = vpCalls.resize.length;
  state.editor.liveGen += 1;
  const genZoom = state.editor.liveGen;
  const exp2 = window.HolafImageEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  AppGallery.editorWorkerMessage({ type: "result", seq: 200, gen: genZoom, mode: "final",
    w: SRC_W, h: SRC_H, rgba: exp2.rgba, warnings: [] });
  await settle(4);
  const put2 = liveCanvas21.__lastPut;
  ok(Buffer.compare(Buffer.from(put2.data), Buffer.from(exp2.rgba)) === 0,
    "T1 : le nouveau rendu remplace les pixels du canvas affiché");
  eq(state.editor.liveRenders, 2, "le rendu arrivé pendant le zoom est appliqué");
  const T3b = vp.getTransform();
  ok(T3b.scale === T3.scale && T3b.tx === T3.tx && T3b.ty === T3.ty,
    "Q2/Q7 : le rendu arrive AU TRANSFORM COURANT (zoom/pan non remis à zéro)");
  eq(vpCalls.resize.length, resizeBefore, "Q7 : rendu de même taille → AUCUN appel setImageSize");

  // ── (d) Aucun blob d'aperçu à révoquer : rien n'est créé (H1/Q5) ────────
  eq(objectUrls.length, objsBefore21,
    "Q5/H1 : les rendus locaux ne créent AUCUN objectURL (plus rien à révoquer)");
  const revokedBefore = revokedUrls.length;
  imgEl.dispatchEvent(new window.Event("load"));
  eq(revokedUrls.length, revokedBefore,
    "Q5/H1 : un load de l'image n'a plus d'URL blob d'aperçu à libérer");

  // ── (e) Note honnête fast vs final (Q4) ─────────────────────────────────
  state.editor.liveGen += 1;
  const genNote = state.editor.liveGen;
  const red = AppGallery.editorDownscaleRgba(srcRgba, SRC_W, SRC_H, 32);
  AppGallery.editorWorkerMessage({ type: "result", seq: 201, gen: genNote, mode: "fast",
    w: red.w, h: red.h, rgba: red.rgba, warnings: [] });
  const noteFast21 = byId("gallery-editor-live-note").textContent;
  ok(/réduit pendant le mouvement/i.test(noteFast21),
    "Q4 : la version fast est annoncée comme RÉDUITE pendant le mouvement (" + noteFast21 + ")");
  const expNote = window.HolafImageEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  AppGallery.editorWorkerMessage({ type: "result", seq: 202, gen: genNote, mode: "final",
    w: SRC_W, h: SRC_H, rgba: expNote.rgba, warnings: [] });
  const noteFinal21 = byId("gallery-editor-live-note").textContent;
  ok(!/réduit pendant le mouvement/i.test(noteFinal21),
    "Q4 : la version finale n'est pas annoncée comme réduite (" + noteFinal21 + ")");

  // ── (f) Crop : les DIMENSIONS DU RENDU changent → setImageSize (Q7) ──────
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.draft.crop = { x: 0, y: 0, w: 0.5, h: 1 };
  state.editor.dirty = true;
  AppGallery.editorScheduleLive();
  await sleep(40); await settle(10);
  const expCrop = window.HolafImageEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  eq(expCrop.w, 32, "le crop divise la largeur du rendu (64 → 32)");
  eq(expCrop.h, 64, "hauteur du rendu recadré");
  const lastResize = vpCalls.resize[vpCalls.resize.length - 1];
  eq(lastResize && lastResize.w, 32,
    "Q7 : setImageSize appelé avec la largeur du RENDU recadré (32)");
  eq(lastResize && lastResize.h, 64, "Q7 : setImageSize appelé avec la hauteur du RENDU recadré (64)");
  ok(state.editor.viewportSize && state.editor.viewportSize.w === 32 && state.editor.viewportSize.h === 64,
    "Q7 : dimensions IMAGE du viewport mises à jour après le crop");
  const putCrop = liveCanvas21.__lastPut;
  eq(putCrop.width, 32, "T1 : canvas d'affichage à la largeur du rendu recadré (32)");
  eq(putCrop.height, 64, "T1 : canvas d'affichage à la hauteur du rendu recadré (64)");
  eq(Buffer.compare(Buffer.from(putCrop.data), Buffer.from(expCrop.rgba)), 0,
    "le rendu recadré est la sortie exacte (0 LSB) dans le canvas affiché");

  // ── (g) Raccourcis + − 0 (viewport) et Échap toujours fonctionnel ───────
  const key = (k, target) => (target || window.document).dispatchEvent(
    new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  vp.fit();
  const sFit = vp.getScale();
  const fit = vp.getFitScale();
  for (let i = 0; i < 3; i++) key("+");
  ok(vp.getScale() > sFit * 1.5, "'+' zoome avant (" + sFit + " → " + vp.getScale() + ")");
  const sZoom = vp.getScale();
  key("-");
  ok(vp.getScale() < sZoom, "'-' zoome arrière (" + sZoom + " → " + vp.getScale() + ")");
  key("0");
  eq(vp.getScale(), fit, "'0' ramène au fit (" + vp.getScale() + ")");
  // Raccourci ignoré dans un champ de saisie (curseur focalisé).
  const sBeforeInput = vp.getScale();
  key("+", slider21());
  eq(vp.getScale(), sBeforeInput, "les raccourcis sont ignorés dans un champ de saisie");
  // La note d'état de l'éditeur n'est pas cassée par Échap.
  key("Escape");
  await settle(6);
  eq(state.editor.open, false, "Échap ferme toujours l'éditeur");
  ok(vpCalls.destroyed >= 1, "le viewport est détruit à la fermeture (destroy)");
  eq(state.editor.viewport, null, "aucun viewport résiduel après fermeture");
  window.HolafViewport = realViewport;   // retire l'espion du viewport
}

/* ══ 22. P-UI2 : rail en ACCORDÉON + picker, id technique retiré, masques
 *        repliés, confirmation de fermeture ══════════════════════════════════
 * Contrôles négatifs par mutation (harnais hors dépôt) :
 *   R1 les réglages réapparaissent tous visibles par défaut     → § 22 ROUGE ;
 *   R2 la liste ne montre pas les pastilles                    → § 22 ROUGE ;
 *   R3 le picker ajoute un contrôle en double                 → § 22 ROUGE ;
 *   R4 ✕ retire la ligne sans retirer le contrôle             → § 22 ROUGE ;
 *   R5 ↑ ↓ ne réordonne que l'affichage (pas draft.controls)   → § 22 ROUGE ;
 *   R6 l'id technique est réaffiché                            → § 22 ROUGE ;
 *   R7 un bouton devient inerte (Ajouter sans handler / disabled muet) → § 22 ROUGE ;
 *   R8 Réinitialiser vide AUSSI les lignes                     → § 22 ROUGE ;
 *   R9 la confirmation de fermeture est supprimée              → § 22 ROUGE ;
 *   R10 deux lignes dépliées à la fois                        → § 22 ROUGE.
 */
console.log("22. P-UI2 : accordéon + picker, 0 curseur à l'ouverture, pastilles, ↑ ↓ ✕, confirmation");
{
  const savedConfirm = window.confirm;
  window.confirm = () => true;
  state.editorPreviewDebounceMs = 5;
  state.editorWorkerFactory = null;
  state.editor.worker = null;
  state.editor.workerBroken = false;

  // ── (a) Média SANS édition : 0 curseur affiché, 0 ligne ──────────────────
  const plain = state.collection.at(1);   // média 2 : édition supprimée en § 12
  ok(AppGallery.openEditor(plain), "éditeur ouvert sur un média SANS édition");
  await settle(16);
  eq(state.editor.draft && state.editor.draft.controls.length, 0, "brouillon vide");
  eq(state.editor.active.length, 0, "R1 : ed.active est VIDE (aucune ligne d'office)");
  const host = byId("gallery-editor-controls");
  eq(host.querySelectorAll("[data-control-type]").length, 0, "R1 : 0 ligne dans le rail à l'ouverture");
  eq(host.querySelectorAll("input[type=range]").length, 0, "R1 : 0 curseur affiché à l'ouverture");
  ok(/Ajouter un réglage/.test(host.textContent), "le rail invite à ajouter un réglage");
  const addBtn = () => host.querySelector('[data-editor-action="add-control"]');
  ok(!!addBtn(), "bouton « ＋ Ajouter un réglage » présent");
  eq(addBtn().disabled, false, "R7 : bouton actif quand des réglages restent à ajouter");
  ok(/ajouter/i.test(addBtn().title), "R7 : title explique : " + addBtn().title);
  eq(addBtn().getAttribute("aria-expanded"), "false", "picker replié au départ");
  eq(state.editor.openRow, "", "aucune ligne dépliée");

  // ── (b) Picker 2 colonnes : clic Ajouter → famille → item ──────────────────
  addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(2);
  const picker = () => host.querySelector("[data-editor-picker]");
  ok(!!picker(), "le picker s'ouvre au clic sur Ajouter");
  eq(addBtn().getAttribute("aria-expanded"), "true", "aria-expanded suit l'ouverture");
  const fam = (k) => picker().querySelector('[data-picker-family="' + k + '"]');
  const item = (t) => picker().querySelector('[data-picker-item="' + t + '"]');
  ok(!!fam("basic") && !!fam("color") && !!fam("effects"),
    "3 familles issues de CONTROLS_EXPORT.controls[].category");
  ok(/Essentiels/.test(fam("basic").textContent) && /Couleur/.test(fam("color").textContent)
    && /Effets/.test(fam("effects").textContent), "libellés FR des familles (Essentiels / Couleur / Effets)");
  eq(picker().querySelectorAll("[data-picker-family]").length, 3, "colonne 1 : les 3 familles");
  eq(state.editor.picker.family, "basic", "la première famille est active à l'ouverture");
  fam("effects").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(2);
  eq(state.editor.picker.family, "effects", "la famille cliquée devient la famille active");
  ok(!!item("blur") && !!item("sharpen"), "colonne 2 : les items de la famille Effets");
  eq(item("blur").disabled, false, "item non affiché : cliquable");
  ok(/Ajouter le réglage/i.test(item("blur").title), "R7 : title de l'item : " + item("blur").title);
  item("blur").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.active.join(","), "blur", "la ligne est ajoutée au rail (ed.active)");
  eq(state.editor.draft.controls.length, 0, "ajouter une ligne ne salit PAS le brouillon");
  eq(state.editor.dirty, false, "brouillon propre après ajout d'une ligne");
  eq(state.editor.openRow, "blur", "la nouvelle ligne est dépliée");
  eq(state.editor.picker.open, false, "le picker se referme après l'ajout");
  eq(host.querySelectorAll("[data-control-type]").length, 1, "une ligne dans le rail");

  const card = (t) => host.querySelector('[data-control-type="' + t + '"]');
  const bodyOf = (t) => card(t).querySelector(".gallery-editor-control-body");
  const openRows = () => Array.from(host.querySelectorAll("[data-control-type]"))
    .filter((c) => !c.querySelector(".gallery-editor-control-body").classList.contains("hidden"));

  // ── (c) Bornes du curseur ajouté = CONTROLS_EXPORT × displayScale ─────────
  {
    const defBlur = window.HolafImageEditor.CONTROLS_EXPORT.controls.find((d) => d.id === "blur");
    const sc = defBlur.displayScale || 1;
    const input = card("blur").querySelector('input[data-edit-type="blur"]');
    ok(!!input, "curseur de la ligne ajoutée présent (data-edit-type inchangé)");
    eq(Number(input.min), defBlur.min * sc, "min = CONTROLS_EXPORT × displayScale");
    eq(Number(input.max), defBlur.max * sc, "max = CONTROLS_EXPORT × displayScale");
    eq(Number(input.step), defBlur.step * sc, "pas = CONTROLS_EXPORT × displayScale");
    eq(bodyOf("blur").classList.contains("hidden"), false, "le corps de la ligne ajoutée est visible");
    eq(card("blur").querySelector('[data-control-toggle="blur"]').getAttribute("aria-expanded"),
      "true", "aria-expanded=true sur la ligne dépliée");
  }

  // ── (d) UNE SEULE ligne dépliée à la fois (R10) ────────────────────────────
  addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(2);
  fam("basic").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(2);
  item("brightness").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.active.join(","), "blur,brightness", "deux lignes : blur puis brightness");
  eq(openRows().length, 1, "R10 : une SEULE ligne dépliée à la fois");
  eq(openRows()[0].getAttribute("data-control-type"), "brightness", "c'est la dernière ajoutée");
  eq(Array.from(host.querySelectorAll("[data-control-toggle]"))
    .filter((t) => t.getAttribute("aria-expanded") === "true").length, 1,
    "un seul aria-expanded=true dans tout le rail");
  eq(bodyOf("blur").classList.contains("hidden"), true, "l'autre ligne est repliée (classe hidden)");
  ok(!!card("blur").querySelector('input[data-edit-type="blur"]'),
    "repliée : ses <input> restent dans le DOM (sélecteurs historiques vivants)");
  // Déplier l'autre ligne referme la première.
  card("blur").querySelector('[data-control-toggle="blur"]')
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(2);
  eq(openRows().length, 1, "R10 : toujours une seule ligne dépliée après clic sur l'autre");
  eq(openRows()[0].getAttribute("data-control-type"), "blur", "la ligne cliquée est dépliée");
  eq(state.editor.openRow, "blur", "ed.openRow suit le clic");

  // ── (e) Pastilles : seulement les bandes ≠ neutre (R2) ──────────────────
  {
    const brightAll = host.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]');
    brightAll.value = "150";
    brightAll.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settle(4);
    const chips = () => Array.from(card("brightness").querySelectorAll(".gallery-editor-chip"));
    eq(chips().length, 1, "R2 : une SEULE pastille — la bande modifiée");
    eq(chips()[0].getAttribute("data-chip-zone"), "all", "pastille de la bande « all »");
    eq(chips()[0].textContent, "150", "la pastille porte la valeur AFFICHÉE (150 = 1.5 × 100)");
    ok(/Toutes les zones : 150/.test(chips()[0].title), "title lisible : " + chips()[0].title);
    eq(card("brightness").querySelectorAll('.gallery-editor-chip[data-chip-zone="shadows"]').length, 0,
      "R2 : aucune pastille pour une bande restée au neutre (Ombres)");
    ok(/1 \/ 4/.test(card("brightness").querySelector(".gallery-editor-control-count").textContent),
      "compteur : 1 bande modifiée sur 4");
    eq(state.editor.draft.controls.map((c) => c.type).join(","), "brightness",
      "seul le réglage NON NEUTRE entre dans le brouillon");
    eq(host.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]'), brightAll,
      "le curseur n'est PAS remplacé pendant le mouvement (focus et défilement préservés)");
    // Pastille d'un réglage SPATIAL (une valeur, avec son unité).
    const blurInput = card("blur").querySelector('input[data-edit-type="blur"]');
    blurInput.value = "8";
    blurInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settle(4);
    const bchips = Array.from(card("blur").querySelectorAll(".gallery-editor-chip"));
    eq(bchips.length, 1, "pastille du réglage spatial modifié");
    eq(bchips[0].textContent, "8px", "valeur + unité de la brique");
    eq(state.editor.draft.controls.map((c) => c.type).join(","), "brightness,blur",
      "les deux réglages non neutres sont dans le brouillon");
    // Helper PUR : chips = une entrée par bande, `on` = valeur ≠ neutre.
    const defB = window.HolafImageEditor.CONTROLS_EXPORT.controls.find((d) => d.id === "brightness");
    const pure = AppGallery.editorControlChips(defB,
      { id: "c_b", type: "brightness", zones: { all: 1.5, shadows: 1, midtones: 1, highlights: 1 } });
    eq(pure.length, 4, "editorControlChips : une entrée par bande (zoneKeys)");
    eq(pure.filter((c) => c.on).length, 1, "une seule bande non neutre");
    eq(pure[0].value, 150, "valeur affichée = modèle × displayScale");
    eq(AppGallery.editorControlChips(defB, null).filter((c) => c.on).length, 0,
      "sans contrôle : tout est neutre, aucune pastille");
  }

  // ── (f) ↑ ↓ : réordonne ed.active ET draft.controls (R5, avant les masques) ─
  {
    // Un masque dans le brouillon : les réglages doivent rester AVANT lui.
    state.editor.draft.controls.push({ id: "m_1", type: "mask", value: 0 });
    eq(state.editor.active.join(","), "blur,brightness", "prérequis : ordre du rail");
    host.querySelector('[data-control-move="up"][data-control-move-type="brightness"]')
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.active.join(","), "brightness,blur", "↑ : ed.active réordonné");
    eq(state.editor.draft.controls.map((c) => c.type).join(","), "brightness,blur,mask",
      "R5 : l'ordre de draft.controls suit — et le masque reste EN DERNIER");
    eq(state.editor.dirty, true, "réordonner change le document → brouillon modifié");
    // Bornes : désactivé = EXPLIQUÉ (R7 : jamais un bouton muet).
    const upFirst = host.querySelector('[data-control-move="up"][data-control-move-type="brightness"]');
    eq(upFirst.disabled, true, "↑ désactivé sur la première ligne");
    ok(/premier/i.test(upFirst.title), "R7 : title explique : " + upFirst.title);
    const downLast = host.querySelector('[data-control-move="down"][data-control-move-type="blur"]');
    eq(downLast.disabled, true, "↓ désactivé sur la dernière ligne");
    ok(/dernier/i.test(downLast.title), "R7 : title explique : " + downLast.title);
    // ↓ sur brightness : retour à l'ordre de départ.
    host.querySelector('[data-control-move="down"][data-control-move-type="brightness"]')
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.active.join(","), "blur,brightness", "↓ : ed.active revient à l'ordre initial");
    eq(state.editor.draft.controls.map((c) => c.type).join(","), "blur,brightness,mask",
      "↓ : draft.controls suit aussi");
    state.editor.draft.controls = state.editor.draft.controls.filter((c) => c.type !== "mask");
  }

  // ── (g) ✕ retire la ligne ET le contrôle du brouillon (R4) ────────────────
  {
    const callsBefore = calls.length;
    state.editor.dirty = false;
    host.querySelector('[data-control-remove="blur"]')
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(4);
    eq(state.editor.active.join(","), "brightness", "la ligne est retirée du rail");
    ok(!card("blur"), "la ligne n'est plus dans le DOM");
    eq(state.editor.draft.controls.some((c) => c.type === "blur"), false,
      "R4 : le contrôle est aussi retiré du brouillon");
    eq(state.editor.draft.controls.some((c) => c.type === "brightness"), true,
      "les autres réglages sont conservés");
    eq(state.editor.dirty, true, "✕ salit le brouillon (à enregistrer ou annuler)");
    eq(calls.length, callsBefore, "✕ n'émet AUCUN appel serveur");
  }

  // ── (h) Item déjà ajouté : désactivé + expliqué, aucun doublon (R3) ────────
  {
    addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    fam("basic").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    const already = item("brightness");
    eq(already.disabled, true, "R3 : item déjà affiché → désactivé");
    ok(/déjà ajouté/i.test(already.title), "R7 : title explique : " + already.title);
    eq(item("contrast").disabled, false, "un item non affiché reste cliquable");
    already.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.active.join(","), "brightness", "R3 : aucun doublon dans ed.active");
    eq(state.editor.draft.controls.filter((c) => c.type === "brightness").length, 1,
      "R3 : aucun doublon dans draft.controls");
    eq(AppGallery.editorAddControl("brightness"), false,
      "R3 : editorAddControl refuse un type déjà présent");
    eq(AppGallery.editorActiveTypes({ controls: [{ type: "blur" }, { type: "mask" },
      { type: "blur" }, { type: "brightness" }] }).join(","), "blur,brightness",
      "editorActiveTypes : hors masque, ordre du document, uniques");
    // Item d'une autre famille : ajout par API (contrôle du désordre).
    eq(AppGallery.editorAddControl("sharpen"), true, "editorAddControl ajoute un type absent");
    eq(AppGallery.editorAddControl("inconnu"), false, "editorAddControl refuse un type inconnu");
    AppGallery.editorRemoveControl("sharpen");
    await settle(2);
    eq(state.editor.active.join(","), "brightness", "retour à une seule ligne");
  }

  // ── (i) L'id technique n'est plus affiché (R6) ────────────────────────────
  {
    const railText = host.textContent;
    eq(host.querySelectorAll(".gallery-editor-control-id").length, 0,
      "R6 : aucun span.gallery-editor-control-id");
    ok(!/brightness|midtones|pixelate|sharp\b/.test(railText),
      "R6 : le texte du rail ne contient aucun id technique : " + railText.slice(0, 160));
    const html = host.innerHTML;
    ok(html.indexOf(">brightness<") === -1, "R6 : aucun noeud dont le TEXTE est l'id technique");
    ok(html.indexOf("data-control-type=\"brightness\"") !== -1,
      "mais l'id reste un ATTRIBUT technique (data-control-type)");
  }

  // ── (j) Section Masques : repliée par défaut, contenu toujours rendu ───────
  {
    const masksHost = byId("gallery-editor-masks");
    const mToggle = () => masksHost.querySelector("[data-masks-toggle]");
    ok(!!mToggle(), "bouton de section Masques présent");
    eq(mToggle().getAttribute("aria-expanded"), "false", "section Masques REPLIÉE par défaut");
    ok(/MASQUES \(0 \/ 8\)/.test(mToggle().textContent),
      "titre « MASQUES (n / max) » : " + mToggle().textContent);
    ok(/déplier/i.test(mToggle().title), "title explique : " + mToggle().title);
    eq(masksHost.querySelector(".gallery-editor-masks-body").classList.contains("hidden"), true,
      "corps des masques masqué (classe hidden)");
    ok(!!masksHost.querySelector('[data-mask-add="1"]'),
      "le contenu reste RENDU dans le DOM (Nouveau masque, feather, …)");
    mToggle().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.masksOpen, true, "ed.masksOpen suit le clic");
    eq(mToggle().getAttribute("aria-expanded"), "true", "dépliée : aria-expanded=true");
    eq(masksHost.querySelector(".gallery-editor-masks-body").classList.contains("hidden"), false,
      "corps des masques visible");
    ok(/replier/i.test(mToggle().title), "title dit maintenant « replier » : " + mToggle().title);
    mToggle().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.masksOpen, false, "repliée de nouveau");
  }

  // ── (k) Fermeture : confirmation si brouillon SALE (R9) ───────────────────
  {
    ok(state.editor.dirty, "prérequis : brouillon modifié");
    const callsBefore = calls.length;
    const asked = [];
    window.confirm = (m) => { asked.push(String(m)); return false; };
    byId("gallery-editor-close").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(6);
    eq(asked.length, 1, "R9 : une confirmation est demandée à la fermeture d'un brouillon sale");
    ok(/Fermer l'éditeur \? Les modifications non enregistrées seront perdues\./.test(asked[0]),
      "R9 : message exact : " + asked[0]);
    ok(!byId("gallery-editor").classList.contains("hidden"), "refus → le panneau reste ouvert");
    eq(state.editor.open, true, "refus → état : éditeur ouvert");
    eq(calls.length, callsBefore, "refus → AUCUNE requête");
    // Échap suit exactement la même règle.
    window.document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(4);
    eq(asked.length, 2, "R9 : Échap demande aussi confirmation sur brouillon sale");
    eq(state.editor.open, true, "refus (Échap) → toujours ouvert");
    eq(calls.length, callsBefore, "refus (Échap) → aucune requête");
    // Acceptation → fermé, sans requête.
    window.confirm = () => true;
    byId("gallery-editor-close").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(6);
    ok(byId("gallery-editor").classList.contains("hidden"), "confirmation acceptée → panneau fermé");
    eq(state.editor.open, false, "état : éditeur fermé");
    eq(calls.length, callsBefore, "la fermeture n'émet aucune requête (aucun PUT implicite)");
  }

  // ── (l) Échap avec le picker ouvert : ferme le picker, panneau ouvert ─────
  {
    ok(AppGallery.openEditor(state.collection.at(1)), "réouverture sur un média sans édition");
    await settle(16);
    eq(state.editor.dirty, false, "brouillon propre : aucune confirmation attendue");
    addBtn().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(2);
    eq(state.editor.picker.open, true, "picker ouvert");
    window.document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(4);
    eq(state.editor.picker.open, false, "Échap ferme D'ABORD le picker");
    eq(state.editor.open, true, "le panneau reste ouvert");
    eq(addBtn().getAttribute("aria-expanded"), "false", "aria-expanded du bouton Ajouter remis à false");
    ok(!picker(), "le picker n'est plus rendu");
    // Échap suivant : brouillon propre → ferme sans demander confirmation.
    let asked = 0;
    window.confirm = () => { asked += 1; return true; };
    window.document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(6);
    eq(asked, 0, "brouillon propre → aucune confirmation demandée");
    eq(state.editor.open, false, "Échap ferme le panneau quand rien n'est modifié");
  }

  // ── (m) Réinitialiser GARDE les lignes (R8) ────────────────────────────────
  {
    ok(state.editor.open === false, "prérequis : panneau fermé");
    AppGallery.openEditor(state.collection.at(1));
    await settle(16);
    AppGallery.editorAddControl("brightness");
    await settle(2);
    const bs = host.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]');
    bs.value = "140";
    bs.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settle(4);
    eq(state.editor.draft.controls.map((c) => c.type).join(","), "brightness",
      "prérequis : un contrôle non neutre dans le brouillon");
    byId("gallery-editor-footer").querySelector('[data-editor-action="reset"]')
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(8);
    eq(state.editor.draft.controls.length, 0, "Réinitialiser vide les contrôles du brouillon");
    eq(state.editor.active.join(","), "brightness",
      "R8 : Réinitialiser GARDE la ligne affichée (ed.active inchangé)");
    eq(host.querySelectorAll("[data-control-type]").length, 1, "la ligne est toujours dans le rail");
    eq(Number(host.querySelector('input[data-edit-type="brightness"][data-edit-zone="all"]').value), 100,
      "son curseur est revenu au neutre (100)");
    eq(card("brightness").querySelectorAll(".gallery-editor-chip").length, 0,
      "plus aucune pastille : tout est au neutre");
    AppGallery.closeEditor();
    await settle(4);
  }

  window.confirm = savedConfirm;
}

/* ══ 23. P-UI3a : masques DESSINÉS SUR l'image affichée (overlay follower
 *        du viewport + barre flottante des outils) ═══════════════════════
 * Contrôles négatifs par mutation (harnais hors dépôt) :
 *   S1 le zoom/pan ne fonctionne pas dans le masque (canDrag toujours false) → § 23 ROUGE ;
 *   S2 la preview ne suit pas l'affichage réel (follower non enregistré)    → § 23 ROUGE ;
 *   S3 overlay collé à (0,0) au lieu du letterbox (dérive dx×(1−s))          → § 23 ROUGE ;
 *   S4 coordonnées divisées deux fois par le zoom (screenToImage)          → § 23 ROUGE ;
 *   S5 un zoom déclenche un rendu                                          → § 23 ROUGE ;
 *   S6 un bouton devient inerte (pinceau/gomme sans handler)              → § 23 ROUGE ;
 *   S7 surface de dessin de nouveau séparée (aperçu masqué)               → § 15/23 ROUGE ;
 *   S8 un id DOM non déclaré dans ADDED_IDS                              → test_gallery_layout ROUGE.
 */
console.log("23. P-UI3a : overlay follower du viewport, letterbox, barre flottante");
{
  state.editorPreviewDebounceMs = 5;
  state.editorWorkerFactory = null;   // repli synchrone (déterministe)
  state.editor.worker = null;
  state.editor.workerBroken = false;

  // ── Géométrie du viewport (jsdom n'a pas de layout) ────────────────────
  const vpEl = byId("gallery-editor-viewport");
  const imgEl = byId("gallery-editor-image");
  const vpRect = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} };
  vpEl.getBoundingClientRect = () => vpRect;
  Object.defineProperty(vpEl, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(vpEl, "clientHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(imgEl, "offsetHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(imgEl, "offsetTop", { configurable: true, get: () => 0 });

  // ── Banc : espionne addFollower / removeFollower autour de la VRAIE brique ──
  const realVp23 = window.HolafViewport;
  const follow = { created: [], add: [], remove: [], destroyed: 0 };
  const maskWrap = byId("gallery-editor-mask-wrap");
  let vp23 = null;
  window.HolafViewport = {
    version: realVp23.version,
    create(container, opts) {
      const inst = realVp23.create(container, opts);
      follow.created.push({ container, opts });
      const origAdd = inst.addFollower.bind(inst);
      inst.addFollower = function (el) { follow.add.push(el); return origAdd(el); };
      const origRemove = inst.removeFollower.bind(inst);
      inst.removeFollower = function (el) { follow.remove.push(el); return origRemove(el); };
      const origDestroy = inst.destroy.bind(inst);
      inst.destroy = function () { follow.destroyed += 1; return origDestroy(); };
      vp23 = inst;
      return inst;
    },
  };

  AppGallery.openEditor(state.collection.at(0));
  await settle(16);
  ok(follow.created.length === 1 && !!vp23, "viewport créé pour la session de dessin");

  // Source d'aperçu 16×16 (gris 100) : dimensionne le masque.
  const SRC = 16;
  const srcRgba = new Uint8ClampedArray(SRC * SRC * 4);
  for (let i = 0; i < SRC * SRC; i++) {
    srcRgba[i * 4] = 100; srcRgba[i * 4 + 1] = 100; srcRgba[i * 4 + 2] = 100; srcRgba[i * 4 + 3] = 255;
  }
  state.editor.source = { status: "ready", w: SRC, h: SRC, scale: 1, error: "", reduced: null, rgba: srcRgba };
  state.editor.sourceRev = (state.editor.sourceRev || 0) + 1;
  state.editor.masks = {};
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.activeMaskId = null;
  state.editor.dirty = false;
  state.editor.maskTool = { size: 4, erase: false };
  AppGallery.renderEditor();
  await settle(6);

  // ── (a) Section MASQUES repliée par défaut, barre flottante montée ─────
  eq(state.editor.masksOpen, false, "la section MASQUES est repliée par défaut");
  const rail = byId("gallery-editor-masks");
  eq(rail.querySelector(".gallery-editor-masks-body").classList.contains("hidden"), true,
    "son corps est masqué (display:none) tant qu'elle est repliée");
  eq(rail.querySelector("[data-masks-toggle]").getAttribute("aria-expanded"), "false",
    "aria-expanded à false");
  const bar = byId("gallery-editor-mask-bar");
  ok(!!bar.closest(".gallery-editor-stage"), "barre flottante dans .gallery-editor-stage");
  eq(bar.closest("#gallery-editor-side"), null, "la barre flottante n'est PAS dans le rail");
  eq(bar.closest("#gallery-editor-viewport"), null, "la barre flottante n'est pas dans le follower (jamais zoomée)");
  ok(bar.classList.contains("hidden"), "barre masquée sans masque actif");
  eq(maskWrap.parentNode, vpEl, "le follower vit DANS la boîte du viewport (même boîte que l'image)");

  // ── (b) Création d'un masque : addFollower + barre flottante ────────────
  const addBtn23 = () => rail.querySelector('[data-mask-add="1"]');
  ok(!!addBtn23(), "bouton « Nouveau masque » présent dans le rail");
  addBtn23().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(6);
  const maskId = state.editor.activeMaskId;
  ok(!!maskId, "un masque est créé et activé");
  const mask = state.editor.masks[maskId];
  eq(mask.w, SRC, "limitation documentée : le masque est créé à la taille de la source d'aperçu");
  eq(mask.h, SRC, "hauteur du masque = source d'aperçu (indépendante du zoom)");
  ok(follow.add.indexOf(maskWrap) !== -1, "S2 : #gallery-editor-mask-wrap est enregistré comme FOLLOWER");
  ok(!maskWrap.classList.contains("hidden"), "overlay de masque visible");
  ok(!vpEl.classList.contains("hidden"), "S7 : l'aperçu reste affiché dessous (pas de surface exclusive)");
  ok(!bar.classList.contains("hidden"), "barre flottante visible pour le masque actif");
  ok(bar.querySelector("[data-mask-active-name]").textContent.indexOf(maskId) !== -1,
    "la barre porte le nom du masque actif : " + bar.querySelector("[data-mask-active-name]").textContent);
  eq(rail.querySelectorAll("[data-mask-tool]").length, 0, "aucun outil de dessin dans le rail (pas de doublon)");
  eq(rail.querySelectorAll("input[data-mask-size]").length, 0, "aucun curseur de taille dans le rail");
  eq(bar.querySelectorAll("[data-mask-tool]").length, 2, "pinceau + gomme dans la barre flottante");
  ok(!!bar.querySelector("input[data-mask-size]"), "curseur de taille dans la barre flottante");

  // ── (c) Les boutons de la barre AGISSENT (S6 : aucun bouton inerte) ────
  const barBtn = (t) => bar.querySelector('[data-mask-tool="' + t + '"]');
  ok(/gomme/i.test(barBtn("erase").title) && /pinceau/i.test(barBtn("brush").title),
    "chaque outil de la barre porte un title explicite");
  barBtn("erase").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.maskTool.erase, true, "S6 : le bouton Gomme de la barre agit");
  eq(barBtn("erase").getAttribute("aria-pressed"), "true", "aria-pressed suit l'outil actif");
  barBtn("brush").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(4);
  eq(state.editor.maskTool.erase, false, "S6 : le bouton Pinceau de la barre agit");
  const sizeBar = bar.querySelector("input[data-mask-size]");
  sizeBar.value = "4";
  sizeBar.dispatchEvent(new window.Event("input", { bubbles: true }));
  eq(state.editor.maskTool.size, 4, "le curseur de taille de la barre agit");
  ok(!barBtn("brush").disabled && !barBtn("erase").disabled,
    "aucun outil désactivé sans explication (jamais de bouton mort)");

  // ── (d) Le follower suit le transform de l'image (même string) ──────────
  const canvas23 = byId("gallery-editor-mask-canvas");
  vp23.setScale(1);
  const tf1 = imgEl.style.transform || "";
  ok(/scale\(/.test(tf1), "le viewport applique un transform à l'image : " + tf1);
  eq(maskWrap.style.transform, tf1, "S2 : le follower reçoit le MÊME transform que l'image (fit)");
  vp23.setScale(2);
  const tf2 = imgEl.style.transform || "";
  ok(/scale\(2\)/.test(tf2), "setScale(2) : zoom appliqué à l'image : " + tf2);
  eq(maskWrap.style.transform, tf2,
    "S2 : MÊME style.transform que img#gallery-editor-image après vp.setScale(2)");

  // ── (e) Letterbox : le canvas est posé DANS l'image, pas à (0,0) (S3) ───
  vp23.setScale(1);
  const L1 = AppGallery.editorMaskLayout();
  ok(!!L1, "galleryEditorMaskLayout() rend la boîte du canvas dans le follower");
  // 800×600 conteneur, image 16×16 en contain : 600×600 centrée → dx = 100, dy = 0.
  eq(Math.round(L1.x), 100, "letterbox : dx = 100 (image centrée horizontalement)");
  eq(Math.round(L1.y), 0, "letterbox : dy = 0");
  eq(Math.round(L1.width), 600, "letterbox : largeur affichée 600");
  eq(Math.round(L1.height), 600, "letterbox : hauteur affichée 600");
  eq(canvas23.style.left, "100px", "S3 : canvas posé à left:dx (pas à 0)");
  eq(canvas23.style.top, "0px", "canvas posé à top:dy");
  eq(canvas23.style.width, "600px", "canvas large de la zone affichée");
  eq(canvas23.style.height, "600px", "canvas haut de la zone affichée");
  vp23.setScale(2);
  eq(canvas23.style.left, "100px", "S3 : la boîte du canvas ne dérive PAS au zoom (dx×(1−s))") ;
  eq(canvas23.style.width, "600px", "la boîte du canvas est invariante sous zoom");
  // Géométrie SIMULÉE : s = 2 avec pan (tx, ty) non nuls.
  const origRect = vp23.getImageRect.bind(vp23);
  const origTr = vp23.getTransform.bind(vp23);
  vp23.getImageRect = () => ({ x: 130, y: 170, width: 400, height: 300 });
  vp23.getTransform = () => ({ scale: 2, tx: 30, ty: -10 });
  AppGallery.editorMaskRelayout();
  eq(canvas23.style.left, "50px", "s=2 : dx = (130 − 30) / 2 = 50");
  eq(canvas23.style.top, "90px", "s=2 : dy = (170 + 10) / 2 = 90");
  eq(canvas23.style.width, "200px", "s=2 : largeur = 400 / 2 = 200");
  eq(canvas23.style.height, "150px", "s=2 : hauteur = 300 / 2 = 150");
  vp23.getImageRect = origRect;
  vp23.getTransform = origTr;

  // ── (f) Peinture à zoom 2 : rect TRANSFORMÉ, coordonnées justes (S4) ────
  vp23.setScale(2);
  canvas23.getBoundingClientRect = () => ({
    left: 100, top: 50, width: 32, height: 32, right: 132, bottom: 82, x: 100, y: 50, toJSON() {},
  });
  const EvCtor23 = window.PointerEvent || window.MouseEvent;
  const mev23 = (type, x, y) => new EvCtor23(type, { bubbles: true, clientX: x, clientY: y });
  const downT = window.PointerEvent ? "pointerdown" : "mousedown";
  const moveT = window.PointerEvent ? "pointermove" : "mousemove";
  const upT = window.PointerEvent ? "pointerup" : "mouseup";
  const rendersBeforePaint = state.editor.liveRenders;
  canvas23.dispatchEvent(mev23(downT, 104, 54));
  await settle(2);
  canvas23.dispatchEvent(mev23(upT, 104, 54));
  await settle(4);
  const p0 = state.editor.lastMaskPaint && state.editor.lastMaskPaint.points[0];
  ok(!!p0, "un tracé a été enregistré");
  eq(p0.x, 2, "S4 : clientX 104 → (104 − 100) × 16 / 32 = 2 (pas de double division par le zoom)");
  eq(p0.y, 2, "S4 : clientY 54 → (54 − 50) × 16 / 32 = 2");
  eq(mask.gray[2 * SRC + 2], 255, "pixel du masque (2,2) peint au zoom 2");
  eq(mask.gray[0], 0, "pixel (0,0) intact : les coordonnées ne sont pas divisées deux fois");
  eq(mask.gray[15 * SRC + 15], 0, "pixel éloigné intact");
  ok(state.editor.liveRenders - rendersBeforePaint >= 0,
    "la peinture suit son propre chemin (rendu d'aperçu débouncé)");

  // ── (g) canDrag : le canvas bloque le pan, le reste non (S1) ───────────
  const cd = AppGallery.editorCanDrag;
  eq(cd({ target: canvas23 }), false, "S1 : canDrag refuse le pan depuis le canvas du masque actif");
  eq(cd({ target: imgEl }), true, "canDrag autorise le pan depuis l'image affichée");
  eq(cd({ target: maskWrap }), true,
    "canDrag autorise le pan depuis la bande letterbox du follower (transparente)");
  eq(cd({ target: bar }), false, "canDrag refuse le pan depuis la barre flottante");
  eq(cd({ target: barBtn("brush") }), false, "canDrag refuse le pan depuis un bouton de la barre");
  eq(cd({ target: byId("gallery-editor-banner") }), false, "canDrag refuse le pan depuis le bandeau");
  eq(typeof follow.created[0].opts.canDrag, "function", "l'option canDrag est bien passée à la brique");
  eq(follow.created[0].opts.canDrag({ target: canvas23 }), false,
    "S1 : la fonction passée à HolafViewport refuse le pan sur le canvas");
  eq(follow.created[0].opts.canDrag({ target: imgEl }), true,
    "S1 : … et l'autorise partout ailleurs (le pan reste utilisable)");
  // Sans masque actif, le canvas ne bloque plus rien.
  const savedActive = state.editor.activeMaskId;
  state.editor.activeMaskId = null;
  eq(cd({ target: canvas23 }), true, "sans masque actif, le canvas ne bloque pas le pan");
  state.editor.activeMaskId = savedActive;

  // ── (h) Molette en mode masque : zoom, follower synchro, AUCUN rendu (S5) ─
  state.editor.liveRenders = 0;
  const makeWheel23 = (deltaY, clientX, clientY) => {
    const ev = typeof window.WheelEvent === "function"
      ? new window.WheelEvent("wheel", { deltaY, clientX, clientY, bubbles: true, cancelable: true })
      : new window.Event("wheel", { bubbles: true, cancelable: true });
    if (ev.deltaY === undefined) ev.deltaY = deltaY;
    if (ev.clientX === undefined) ev.clientX = clientX;
    if (ev.clientY === undefined) ev.clientY = clientY;
    return ev;
  };
  const sBefore = vp23.getScale();
  for (let i = 0; i < 6; i++) vpEl.dispatchEvent(makeWheel23(-100, 400, 300));
  ok(vp23.getScale() > sBefore * 1.5,
    "S1 : la molette zoome ENCORE en mode masque (" + sBefore + " → " + vp23.getScale() + ")");
  eq(maskWrap.style.transform, imgEl.style.transform,
    "S2 : après zoom, le follower porte toujours le MÊME transform que l'image");
  await sleep(30); await settle(6);
  eq(state.editor.liveRenders, 0, "S5 : zoomer en mode masque ne déclenche AUCUN rendu d'aperçu");
  eq(state.editor.masks[maskId].w, SRC, "le masque ne change pas de résolution au zoom");

  // ── (i) Retrait du masque : follower détaché, barre masquée ─────────────
  rail.querySelector('[data-mask-remove="' + maskId + '"]')
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(6);
  eq(state.editor.activeMaskId, null, "plus de masque actif");
  ok(follow.remove.indexOf(maskWrap) !== -1, "le follower est DÉTACHÉ quand le masque disparaît");
  ok(maskWrap.classList.contains("hidden"), "overlay masqué");
  ok(bar.classList.contains("hidden"), "barre flottante masquée");

  // ── (j) Fermeture : removeFollower + destroy ───────────────────────────
  addBtn23().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(6);
  ok(!!state.editor.activeMaskId, "un masque est de nouveau actif");
  const removeBefore = follow.remove.length;
  AppGallery.closeEditor(true);
  await settle(6);
  ok(follow.remove.slice(removeBefore).indexOf(maskWrap) !== -1,
    "S2 : removeFollower appelé à la fermeture de l'éditeur");
  ok(follow.destroyed >= 1, "le viewport est détruit à la fermeture");
  ok(maskWrap.classList.contains("hidden"), "overlay masqué à la fermeture");
  ok(bar.classList.contains("hidden"), "barre flottante masquée à la fermeture");
  eq(maskWrap.style.transform || "", "", "le follower est rendu au repos (transform effacé)");

  // ── (k) galleryBindMaskCanvas reste IDEMPOTENT si le canvas est recréé ──
  AppGallery.openEditor(state.collection.at(0));
  await settle(16);
  state.editor.source = { status: "ready", w: SRC, h: SRC, scale: 1, error: "", reduced: null, rgba: srcRgba };
  state.editor.sourceRev = (state.editor.sourceRev || 0) + 1;
  state.editor.masks = {};
  state.editor.draft = AppGallery.editorEmptyDraft();
  state.editor.maskTool = { size: 4, erase: false };
  AppGallery.editorAddMask();
  await settle(4);
  const id2 = state.editor.activeMaskId;
  ok(!!id2, "second masque créé");
  const oldCanvas = byId("gallery-editor-mask-canvas");
  const fresh = oldCanvas.cloneNode(false);   // nouvel ÉLÉMENT : drapeau neuf
  oldCanvas.parentNode.replaceChild(fresh, oldCanvas);
  AppGallery.renderEditor();
  AppGallery.renderEditor();   // deux rendus : ne doit PAS doubler les écouteurs
  await settle(4);
  eq(fresh.__galleryMaskBound, true, "le nouveau canvas est lié");
  fresh.getBoundingClientRect = () => ({ left: 0, top: 0, width: 16, height: 16, right: 16, bottom: 16, x: 0, y: 0, toJSON() {} });
  const gray2 = state.editor.masks[id2].gray;
  fresh.dispatchEvent(mev23(downT, 4, 4));
  fresh.dispatchEvent(mev23(moveT, 8, 4));
  fresh.dispatchEvent(mev23(upT, 8, 4));
  await settle(4);
  eq(state.editor.lastMaskPaint.points.length, 2,
    "écouteurs liés UNE SEULE fois sur le canvas recréé (appui + mouvement)");
  eq(gray2[4 * SRC + 4], 255, "le tracé peint le masque actif (pinceau)");
  AppGallery.closeEditor(true);
  await settle(4);
  window.HolafViewport = realVp23;   // retire l'espion du viewport
}

/* ══ 24. P-UI3b : réactivité et ergonomie de l'éditeur ═══════════════════
 * Contrôles négatifs par mutation (harnais hors dépôt) :
 *   T1  l'aperçu repasse par un encodage PNG/Blob (canvas d'affichage non
 *       mis à jour par putImageData)                              → § 24 ROUGE ;
 *   T2  un masque VIDE repasse en pleine résolution                 → § 24 ROUGE ;
 *   T3  la branche « finale » n'est plus débouncée                  → § 24 ROUGE ;
 *   T4  les masques sont re-clonés à chaque demande                 → § 24 ROUGE ;
 *   T5  l'overlay reconstruit tout l'ImageData au pointermove       → § 24 ROUGE ;
 *   T6  le repli Worker ne se signale pas                         → § 20/24 ROUGE ;
 *   T7  le zoom est remis à 1 à la première édition (setImageSize
 *       depuis les dimensions naturelles du blob d'aperçu)          → § 24 ROUGE ;
 *   T8  le pan est impossible avec un masque actif                 → § 24 ROUGE ;
 *   T9  1 LSB d'écart entre l'aperçu affiché et la brique          → § 24 ROUGE.
 */
console.log("24. P-UI3b : aperçu sans PNG/blob, masque vide, débounce, repli signalé, pan au masque");
{
  const W = 256, H = 192;
  state.editorPreviewDebounceMs = 5;
  state.editorLiveFinalDebounceMs = 20;
  state.editorLiveFastSide = 128;

  const vpEl = byId("gallery-editor-viewport");
  const imgEl = byId("gallery-editor-image");
  const vpRect = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} };
  vpEl.getBoundingClientRect = () => vpRect;
  Object.defineProperty(vpEl, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(vpEl, "clientHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(imgEl, "offsetHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(imgEl, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(imgEl, "offsetTop", { configurable: true, get: () => 0 });

  // ── Espion des canvases : tailles de createImageData + putImageData ──────
  const realGetContext24 = window.HTMLCanvasElement.prototype.getContext;
  const ctxSizes = [];
  let putCount = 0;
  window.HTMLCanvasElement.prototype.getContext = function (kind) {
    const ctx = realGetContext24.call(this, kind);
    if (!ctx || ctx.__spy24) return ctx;
    ctx.__spy24 = true;
    const canvas = this;
    const origCreate = ctx.createImageData.bind(ctx);
    ctx.createImageData = function (w, h) {
      ctxSizes.push({ id: canvas.id || "(hors-écran)", w, h, px: w * h });
      return origCreate(w, h);
    };
    ctx.putImageData = function (img) {
      putCount += 1;
      canvas.__lastPut = img;
    };
    return ctx;
  };

  function makeFakeWorker() {
    const w = {
      sent: [], terminated: 0, onmessage: null, onerror: null,
      postMessage(msg) { w.sent.push(msg); },
      terminate() { w.terminated += 1; },
    };
    return w;
  }

  const srcRgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    srcRgba[i * 4] = (i * 3 + 5) & 255;
    srcRgba[i * 4 + 1] = (i * 7 + 11) & 255;
    srcRgba[i * 4 + 2] = (i * 11 + 17) & 255;
    srcRgba[i * 4 + 3] = 255;
  }
  const resetSession = (factory) => {
    state.editor.source = { status: "ready", w: W, h: H, scale: 1, error: "", reduced: null, rgba: srcRgba };
    state.editor.sourceRev = (state.editor.sourceRev || 0) + 1;
    state.editor.worker = null;
    state.editor.workerBroken = false;
    state.editor.workerSourceRev = 0;
    state.editor.workerMaskRev = -1;
    state.editor.maskRev = (state.editor.maskRev || 0) + 1;
    state.editor.workerSeq = 0;
    state.editor.liveGen = 0;
    state.editor.liveDiscarded = 0;
    state.editor.masks = {};
    state.editor.activeMaskId = null;
    state.editor.draft = AppGallery.editorEmptyDraft();
    state.editor.dirty = false;
    state.editor.live = { status: "idle", w: 0, h: 0, error: "", warnings: [], final: false, gen: 0 };
    state.editor.liveRgba = null;
    state.editor.liveRenders = 0;
    state.editor.maskTool = { size: 4, erase: false };
    state.editorWorkerFactory = factory ? function () { return factory; } : null;
  };

  AppGallery.openEditor(state.collection.at(0));
  await settle(20);
  if (state.editor.preview && state.editor.preview.timer) {
    clearTimeout(state.editor.preview.timer);
    state.editor.preview.timer = null;
  }

  // ── (a) H1/T1/T9 : putImageData direct, zéro PNG, zéro blob, 0 LSB ──────
  eq(typeof AppGallery.encodeRgbaPng, "undefined",
    "T1 : l'encodeur PNG RGBA pur a été retiré (plus utilisé)");
  {
    resetSession(makeFakeWorker());
    state.editor.dirty = true;
    const expected = window.HolafImageEditor.render(srcRgba, W, H, AppGallery.editorLiveDoc(), { masks: {} });
    const objsBefore = objectUrls.length;
    ctxSizes.length = 0;
    putCount = 0;
    AppGallery.editorWorkerMessage({ type: "result", seq: 1, gen: state.editor.liveGen,
      mode: "final", w: W, h: H, rgba: expected.rgba, warnings: [] });
    const live = byId("gallery-editor-live-canvas");
    ok(!!live.__lastPut, "T1 : le canvas d'affichage est mis à jour par putImageData");
    eq(live.__lastPut.width, W, "canvas d'affichage à la largeur du rendu");
    eq(live.__lastPut.height, H, "hauteur du canvas d'affichage");
    eq(Buffer.compare(Buffer.from(live.__lastPut.data), Buffer.from(expected.rgba)), 0,
      "T9 : pixels du canvas affiché == sortie de la brique (0 LSB, octet pour octet)");
    eq(objectUrls.length, objsBefore,
      "T1 : AUCUN objectURL / Blob créé pour l'aperçu local");
    eq(ctxSizes.filter((c) => c.id === "(hors-écran)").length, 0,
      "T1 : plus de canvas hors écran (le putImageData mort a disparu)");
    ok(ctxSizes.some((c) => c.id === "gallery-editor-live-canvas"),
      "le seul canvas peint est le canvas d'affichage");
    ok(!byId("gallery-editor-live-wrap").classList.contains("hidden"),
      "le follower d'aperçu est visible");
    ok(imgEl.classList.contains("gallery-editor-image--covered"),
      "l'<img> est couverte pendant l'aperçu local");
    // 1 LSB de différence → l'égalité précédente échoue (mutant T9) : on
    // vérifie que la comparaison est bien faite sur TOUS les octets.
    eq(live.__lastPut.data.length, expected.rgba.length, "tampon d'affichage complet");
  }

  // ── (b) H4a : ouverture (dirty=false) → premier rendu FINAL, jamais réduit ─
  {
    const fake = makeFakeWorker();
    resetSession(fake);
    state.editor.dirty = false;
    AppGallery.editorScheduleLive();
    const renders = fake.sent.filter((m) => m.type === "render");
    eq(renders.length, 1, "ouverture : UNE demande de rendu");
    eq(renders[0].mode, "final",
      "H4a : à l'ouverture (brouillon propre) le premier rendu est FINAL (jamais 384 flou)");
  }

  // ── (c) H2/T2 : un masque VIDE ne bloque pas l'aperçu réduit ────────────
  {
    const fake = makeFakeWorker();
    resetSession(fake);
    state.editor.masksOpen = true;
    AppGallery.renderEditor();
    await settle(6);
    AppGallery.editorAddMask();
    await settle(8);
    const mid = state.editor.activeMaskId;
    ok(!!mid, "un masque local est créé");
    eq(AppGallery.editorLiveCanReduce(), true,
      "T2 : masque VIDE (tous zéros) → la réduction reste possible");
    const fastMsgs = fake.sent.filter((m) => m.type === "render" && m.mode === "fast");
    ok(fastMsgs.length >= 1, "un rendu RÉDUIT part pour le masque vide (aucune pleine résolution)");
    ok(Array.isArray(fastMsgs[0].emptyMasks) && fastMsgs[0].emptyMasks.indexOf(mid) !== -1,
      "le masque VIDE est transmis en emptyMasks au rendu réduit : "
      + JSON.stringify(fastMsgs[0].emptyMasks));
    eq(fake.sent.filter((m) => m.type === "render" && m.mode === "final").length, 0,
      "T2 : clic « Nouveau masque » → AUCUN rendu pleine résolution");
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }

    // Le premier pixel peint rend le masque NON VIDE → pleine résolution.
    AppGallery.editorMaskPaintAt(10, 10, false);
    eq(AppGallery.editorLiveCanReduce(), false,
      "un masque avec un pixel non nul interdit l'aperçu réduit");
    await settle(4);
    eq(fake.sent.filter((m) => m.type === "render" && m.mode === "final").length, 0,
      "T3 : la demande finale n'est PAS postée immédiatement (débounce)");
    await sleep(80); await settle(8);
    eq(fake.sent.filter((m) => m.type === "render" && m.mode === "final").length, 1,
      "T3 : UNE seule demande finale après le débounce");
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }
  }

  // ── (d) H2/T4 : masques poussés UNE fois par révision (jamais par demande) ─
  {
    const fake = makeFakeWorker();
    resetSession(fake);
    AppGallery.editorAddMask();
    await settle(4);
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }
    state.editor.masks = {};
    state.editor.masks.m_1 = {
      gray: new Uint8Array(W * H), w: W, h: H, png: null,
      nonEmpty: true, nonZero: 1, paintRev: 1, dirtyRect: null,
    };
    state.editor.masks.m_1.gray[5] = 255;
    state.editor.maskRev = (state.editor.maskRev || 0) + 1;
    fake.sent.length = 0;
    // Trois demandes finales de suite SANS changement de masque.
    for (let i = 0; i < 3; i++) {
      state.editor.dirty = true;
      state.editor.liveGen = (state.editor.liveGen || 0) + 1;
      eq(AppGallery.editorRequestLive("final"), true, "demande finale postée (" + (i + 1) + "/3)");
    }
    const pushes = fake.sent.filter((m) => m.type === "masks");
    eq(pushes.length, 1, "T4 : les masques sont poussés UNE SEULE fois par révision");
    eq(pushes[0].masks.m_1.gray.length, W * H, "le masque poussé porte ses pixels");
    const renders = fake.sent.filter((m) => m.type === "render");
    ok(renders.length >= 3, "trois demandes de rendu final");
    for (const m of renders) {
      ok(m.masks === undefined,
        "T4 : AUCUNE demande de rendu ne re-clone les masques (" + renders.length + " demandes)");
    }
    // Une peinture change la révision → nouvelle poussée (une seule).
    AppGallery.editorMaskPaintAt(20, 20, false);
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }
    state.editor.activeMaskId = "m_1";
    AppGallery.editorScheduleLive();
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }
    AppGallery.editorRequestLive("final");
    eq(fake.sent.filter((m) => m.type === "masks").length, 2,
      "T4 : une nouvelle révision de masque → une nouvelle poussée (pas plus)");
  }

  // ── (e) H2/T5 : overlay INCRÉMENTAL (jamais tout l'ImageData au pointermove) ─
  {
    const fake = makeFakeWorker();
    resetSession(fake);
    state.editor.masks.m_1 = {
      gray: new Uint8Array(W * H), w: W, h: H, png: null,
      nonEmpty: false, nonZero: 0, paintRev: 0, dirtyRect: null,
    };
    state.editor.draft.controls.push({ id: "m_1", type: "mask", value: 0 });
    state.editor.activeMaskId = "m_1";
    state.editor.maskRev = (state.editor.maskRev || 0) + 1;
    AppGallery.renderEditor();
    await settle(6);
    const maskCanvas = byId("gallery-editor-mask-canvas");
    maskCanvas.getBoundingClientRect = () => ({
      left: 0, top: 0, width: W, height: H, right: W, bottom: H, x: 0, y: 0, toJSON() {},
    });
    const Ev24 = window.PointerEvent || window.MouseEvent;
    const downT24 = window.PointerEvent ? "pointerdown" : "mousedown";
    const moveT24 = window.PointerEvent ? "pointermove" : "mousemove";
    const upT24 = window.PointerEvent ? "pointerup" : "mouseup";
    // Un premier trait « sale » pour dimensionner le canvas (peinture complète
    // UNE fois), puis on mesure les mouvements suivants.
    maskCanvas.dispatchEvent(new Ev24(downT24, { bubbles: true, clientX: 40, clientY: 40 }));
    await settle(2);
    ctxSizes.length = 0;
    for (let i = 1; i <= 6; i++) {
      maskCanvas.dispatchEvent(new Ev24(moveT24, { bubbles: true, clientX: 40 + i * 3, clientY: 40 + i * 2 }));
    }
    maskCanvas.dispatchEvent(new Ev24(upT24, { bubbles: true, clientX: 60, clientY: 55 }));
    await settle(4);
    const maskPaints = ctxSizes.filter((c) => c.id === "gallery-editor-mask-canvas");
    ok(maskPaints.length >= 1, "l'overlay du masque est peint");
    ok(maskPaints.every((c) => c.px < W * H),
      "T5 : aucune repeinte de TOUT l'ImageData au pointermove (max "
      + Math.max.apply(null, maskPaints.map((c) => c.px)) + " px pour " + (W * H) + ")");
    eq(maskPaints.length, 6,
      "T5 : UNE repeinte incrémentale par mouvement (" + maskPaints.length + " pour 6 mouvements)");
    const totalPx = maskPaints.reduce((a, c) => a + c.px, 0);
    ok(totalPx < W * H,
      "T5 : total peint par les 6 mouvements (" + totalPx + " px) < une seule image complète");
    if (state.editor.liveFinalTimer) { clearTimeout(state.editor.liveFinalTimer); state.editor.liveFinalTimer = null; }
  }

  // ── (f) H3 : repli sans Worker SIGNALÉ + débounce allongé ───────────────
  {
    resetSession(null);
    state.editor.workerBroken = true;
    state.editorPreviewDebounceMs = 5;
    state.editor.dirty = true;
    // Le rendu synchrone est compté via l'espion du rendu de la brique.
    const realEditor24 = window.HolafImageEditor;
    let syncRenders = 0;
    window.HolafImageEditor = Object.freeze(Object.assign({}, realEditor24, {
      render: function () { syncRenders += 1; return realEditor24.render.apply(null, arguments); },
    }));
    AppGallery.editorScheduleLive();
    AppGallery.editorScheduleLive();
    AppGallery.editorScheduleLive();
    await sleep(25);
    eq(syncRenders, 0,
      "H3 : en repli, le débounce est ALLONGÉ (aucun rendu synchrone après 25 ms)");
    await sleep(260); await settle(6);
    eq(syncRenders, 1, "H3 : UN SEUL rendu synchrone après le débounce allongé");
    ok(/sans Worker/i.test(byId("gallery-editor-live-note").textContent),
      "T6 : la note d'aperçu annonce « sans Worker » : "
      + byId("gallery-editor-live-note").textContent);
    ok(/repli lent/i.test(byId("gallery-editor-live-note").textContent),
      "T6 : la note qualifie le repli de LENT (jamais une lenteur muette)");
    window.HolafImageEditor = realEditor24;
    state.editorPreviewDebounceMs = 5;
    state.editorLiveFinalDebounceMs = 20;
  }

  // ── (g) H4b/T7 : les dimensions du viewport viennent de la SOURCE ───────
  {
    resetSession(makeFakeWorker());
    AppGallery.renderEditor();
    await settle(6);
    state.editor.viewportSize = { w: 1, h: 1 };
    state.editor.dirty = false;
    // L'<img> affichée est un APERÇU SERVEUR 384×288 (pas la source 256×192).
    Object.defineProperty(imgEl, "naturalWidth", { configurable: true, get: () => 384 });
    Object.defineProperty(imgEl, "naturalHeight", { configurable: true, get: () => 288 });
    imgEl.dispatchEvent(new window.Event("load"));
    eq(state.editor.viewportSize.w, W,
      "T7/H4b : setImageSize prend la largeur de la SOURCE d'aperçu (" + state.editor.viewportSize.w + ")");
    eq(state.editor.viewportSize.h, H,
      "T7/H4b : setImageSize prend la hauteur de la SOURCE d'aperçu (" + state.editor.viewportSize.h + ")");
    delete imgEl.naturalWidth;
    delete imgEl.naturalHeight;
  }

  // ── (h) H4c : invitation CLAIRE à l'ouverture d'une image sans édition ──
  {
    resetSession(makeFakeWorker());
    state.editor.active = [];
    AppGallery.renderEditor();
    await settle(4);
    const host = byId("gallery-editor-controls");
    const hint = host.querySelector(".gallery-editor-msg--hint");
    ok(!!hint, "H4c : l'invite de départ a sa propre classe (lisible, encadrée)");
    ok(/Ajouter un réglage/.test(hint.textContent),
      "H4c : l'invite dit COMMENT commencer : " + hint.textContent);
    ok(/MASQUES/.test(hint.textContent),
      "H4c : l'invite signale aussi la section MASQUES (repliée) : " + hint.textContent);
    eq(state.editor.active.length, 0,
      "H4c : ed.active reste VIDE à l'ouverture (contrat §22(i) préservé)");
  }

  // ── (i) H5/T8 : pan avec un masque actif (Espace + glisser) ────────────
  {
    resetSession(makeFakeWorker());
    state.editor.masks.m_1 = {
      gray: new Uint8Array(W * H), w: W, h: H, png: null,
      nonEmpty: true, nonZero: 1, paintRev: 1, dirtyRect: null,
    };
    state.editor.masks.m_1.gray[5] = 255;
    state.editor.draft.controls.push({ id: "m_1", type: "mask", value: 0 });
    state.editor.activeMaskId = "m_1";
    state.editor.maskRev = (state.editor.maskRev || 0) + 1;
    state.editor.dirty = false;
    AppGallery.renderEditor();
    await settle(6);
    const vp = state.editor.viewport;
    ok(!!vp, "viewport présent pour le test du pan au masque");
    // Zoome un peu pour que le pan soit mesurable (panClamp à fit = centré).
    vp.setScale(2);
    const maskCanvas = byId("gallery-editor-mask-canvas");
    maskCanvas.getBoundingClientRect = () => ({
      left: 100, top: 50, width: 320, height: 240, right: 420, bottom: 290, x: 100, y: 50, toJSON() {},
    });
    // (1) SANS Espace : canDrag refuse le pan depuis le canvas du masque.
    eq(AppGallery.editorCanDrag({ target: maskCanvas }), false,
      "T8/H5 : sans Espace, le canvas du masque garde le DESSIN (pas de pan)");
    const before = Object.assign({}, vp.getTransform());
    maskCanvas.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
    for (let i = 1; i <= 4; i++) {
      window.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 300 + i * 15, clientY: 200 + i * 10 }));
    }
    window.dispatchEvent(new window.MouseEvent("mouseup", { clientX: 360, clientY: 240 }));
    const afterNoPan = Object.assign({}, vp.getTransform());
    eq(afterNoPan.tx, before.tx,
      "T8/H5 : sans Espace, le glisser sur le canvas du masque ne déplace PAS l'image");
    eq(afterNoPan.ty, before.ty, "T8/H5 : idem en ordonnée");
    // Aucun trait n'a été peint par ces mousedown (PointerEvent présent : le
    // canvas n'écoute que pointerdown).
    // (2) AVEC Espace : le glisser sur le canvas DÉPLACE l'image.
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: " ", bubbles: true }));
    eq(state.editor.spacePan, true, "H5 : la touche Espace active le mode « main »");
    eq(AppGallery.editorCanDrag({ target: maskCanvas }), true,
      "T8/H5 : Espace rend le glisser au viewport même sur le canvas du masque");
    ok(vpEl.classList.contains("is-pan-key"), "H5 : curseur « main » annoncé sur le viewport");
    maskCanvas.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
    for (let i = 1; i <= 4; i++) {
      window.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 300 + i * 15, clientY: 200 + i * 10 }));
    }
    window.dispatchEvent(new window.MouseEvent("mouseup", { clientX: 360, clientY: 240 }));
    const afterPan = Object.assign({}, vp.getTransform());
    ok(afterPan.tx !== afterNoPan.tx || afterPan.ty !== afterNoPan.ty,
      "T8/H5 : Espace + glisser DÉPLACE l'image malgré le masque actif ("
      + afterNoPan.tx + "," + afterNoPan.ty + " → " + afterPan.tx + "," + afterPan.ty + ")");
    // Un pointerdown pendant Espace ne peint pas le masque.
    const paintBefore = state.editor.lastMaskPaint;
    const Ev24 = window.PointerEvent || window.MouseEvent;
    const downT24 = window.PointerEvent ? "pointerdown" : "mousedown";
    maskCanvas.dispatchEvent(new Ev24(downT24, { bubbles: true, clientX: 300, clientY: 200 }));
    eq(state.editor.lastMaskPaint, paintBefore,
      "H5 : Espace maintenu → le pointerdown ne démarre pas de trait");
    window.dispatchEvent(new window.KeyboardEvent("keyup", { key: " ", bubbles: true }));
    eq(state.editor.spacePan, false, "H5 : relâcher Espace rend le dessin au pinceau");
    ok(!vpEl.classList.contains("is-pan-key"), "H5 : curseur « main » retiré");
    // La barre flottante EXPLIQUE le geste (aucun pan muet).
    const panHint = byId("gallery-editor-mask-bar").querySelector("[data-mask-pan-hint]");
    ok(!!panHint && /Espace/i.test(panHint.textContent),
      "H5 : la barre flottante explique « Espace + glisser » : "
      + (panHint && panHint.textContent));
  }

  // ── (j) H6 : is-dragging seulement quand le pan démarre + reprise viewport ─
  {
    resetSession(makeFakeWorker());
    state.editor.masks.m_1 = {
      gray: new Uint8Array(W * H), w: W, h: H, png: null,
      nonEmpty: true, nonZero: 1, paintRev: 1, dirtyRect: null,
    };
    state.editor.masks.m_1.gray[5] = 255;
    state.editor.draft.controls.push({ id: "m_1", type: "mask", value: 0 });
    state.editor.activeMaskId = "m_1";
    AppGallery.renderEditor();
    await settle(6);
    vpEl.classList.remove("is-dragging");
    const maskCanvas = byId("gallery-editor-mask-canvas");
    maskCanvas.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 200, clientY: 150 }));
    window.dispatchEvent(new window.MouseEvent("mouseup", { clientX: 200, clientY: 150 }));
    ok(!vpEl.classList.contains("is-dragging"),
      "H6 : cliquer sur le canvas du masque ne pose PAS is-dragging (pas de faux curseur de glisser)");
    imgEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 200, clientY: 150 }));
    ok(vpEl.classList.contains("is-dragging"),
      "H6 : un vrai départ de pan (sur l'image) pose bien is-dragging");
    window.dispatchEvent(new window.MouseEvent("mouseup", { clientX: 200, clientY: 150 }));
    ok(!vpEl.classList.contains("is-dragging"), "is-dragging retiré au relâchement");

    // H6 : module holaf-viewport.js différé → le viewport est créé au RÉESSAI.
    AppGallery.closeEditor(true);
    await settle(4);
    const realVp = window.HolafViewport;
    window.HolafViewport = undefined;
    AppGallery.openEditor(state.collection.at(0));
    await settle(8);
    eq(state.editor.viewport, null, "H6 : module différé absent → viewport non créé à l'instant T");
    window.HolafViewport = realVp;
    await sleep(160); await settle(6);
    ok(!!state.editor.viewport,
      "H6 : le viewport est créé dès que le module holaf-viewport.js est évalué (réessai)");
    AppGallery.closeEditor(true);
    await settle(4);
    window.HTMLCanvasElement.prototype.getContext = realGetContext24;
  }
}

/* ══ 25. VISIONNEUSE ÉDITÉE : boîte de l'image + ready après chargement ══

   Défaut signalé : « quand j'affiche en plein écran j'ai bien le dessin mais
   je ne peux pas dézoomer correctement ». Cause racine : la visionneuse
   enveloppait l'<img class="gallery-lightbox-img"> dans un
   `div.gallery-lightbox-edited` qui n'avait AUCUNE règle CSS → boîte de taille
   indéterminée → les `max-width/max-height: 100%` de l'image étaient ignorés
   (image à sa taille NATURELLE) et HolafViewport (mode « content ») calculait
   `fitScale = 1` → impossible de dézoomer sous 100 %. S'y ajoutait un
   `ctx.onReady({})` émis AVANT le chargement de l'image.

   Contrôles négatifs par mutation (harnais hors dépôt) :
     W3 réintroduire un wrapper sans boîte (ou retirer la règle du calque)
        → § 25 ROUGE ;
     W4 rappeler `onReady({})` avant le chargement → § 25 ROUGE. */
console.log("25. W3/W4 : visionneuse éditée — img sans boîte indéterminée, ready après load");
{
  const APP_CSS = readFileSync(join(FRONT, "css", "app.css"), "utf8");
  // (a) Câblage : plus AUCUN wrapper, et les calques sont HORS FLUX.
  ok(APP_GALLERY.indexOf("className = 'gallery-lightbox-edited'") === -1
    && APP_GALLERY.indexOf('className = "gallery-lightbox-edited"') === -1,
    "W3 : le wrapper `div.gallery-lightbox-edited` (sans aucune règle CSS) a disparu");
  ok(!/querySelector\(["']\.gallery-lightbox-edited/.test(APP_GALLERY),
    "W3 : plus aucun sélecteur sur `.gallery-lightbox-edited` dans le code de la galerie");
  ok(/\.gallery-lightbox-status\s*\{[^}]*position:\s*absolute/.test(APP_CSS),
    "W3 : le message d'état est un CALQUE hors flux (position: absolute), jamais un frère flex de l'img");
  ok(/\.gallery-lightbox-retry\s*\{[^}]*position:\s*absolute/.test(APP_CSS),
    "W3 : le bouton « Réessayer » est aussi hors flux");
  ok(/\.gallery-lightbox-img\s*\{[^}]*max-width:\s*100%/.test(APP_CSS),
    "la règle de boîte de l'image est toujours là (max-width/max-height 100%)");

  // (b) Structure DOM réelle : l'img est un ENFANT DIRECT de la surface.
  // Média 2 = média ÉDITÉ (les sections précédentes ont pu remettre ses
  // drapeaux à zéro : on repart d'un item explicite, comme le fait la grille).
  const edited = Object.assign({}, state.collection.at(1), {
    has_edits: true, has_edition: true, has_project: false, thumb_rev: 3,
  });
  previewMode[2] = "ok";
  const readies = [];
  const off = state.lightbox.on("ready", (p) => readies.push(p));
  state.lightboxIndex = -1;
  await state.lightbox.openZoom(edited);
  await settle(10);
  const imgEdited = window.document.querySelector(".gallery-lightbox-img");
  ok(!!imgEdited, "image rendue présente dans la visionneuse");
  const surface = imgEdited.parentNode;
  ok(!!surface && /holaf-lightbox-surface|holaf-lightbox-layer/.test(surface.className || ""),
    "W3 : l'img est un enfant DIRECT de la surface (boîte définie 100%/100%) : "
    + (surface && surface.className));
  ok(!window.document.querySelector(".gallery-lightbox-edited"),
    "W3 : aucun wrapper `.gallery-lightbox-edited` dans la visionneuse");
  ok(!!surface.querySelector(".gallery-lightbox-status"),
    "le message d'état reste présent (calque absolu, hors flux)");

  // (c) W4 : aucune vue « prête » tant que l'image n'a pas RÉELLEMENT chargé.
  eq(readies.length, 0,
    "W4 : onReady n'est PAS appelé avant le chargement de l'image (payload d'image seulement au load)");
  // Le chargement (jsdom ne charge pas les images) : on le simule.
  Object.defineProperty(imgEdited, "naturalWidth", { value: 800, configurable: true });
  Object.defineProperty(imgEdited, "naturalHeight", { value: 600, configurable: true });
  ok(typeof imgEdited.onload === "function", "l'img porte un handler de chargement");
  imgEdited.onload();
  await settle(4);
  ok(readies.length >= 1, "le load signale la vue prête");
  const last = readies[readies.length - 1];
  eq(last.payload && last.payload.width, 800, "les dimensions RÉELLES sont transmises (largeur)");
  eq(last.payload && last.payload.height, 600, "les dimensions RÉELLES sont transmises (hauteur)");

  // (d) Échec du rendu (503) : ready est bien signalé (jamais un spinner éternel).
  state.lightbox.close();
  await settle(4);
  previewMode[2] = "fail";
  readies.length = 0;
  state.lightboxIndex = -1;
  await state.lightbox.openZoom(edited);
  await settle(10);
  ok(readies.length >= 1, "échec terminal : la vue est signalée prête (message + Réessayer)");
  ok(!!window.document.querySelector(".gallery-lightbox-retry"), "Réessayer proposé");
  ok(!window.document.querySelector(".gallery-lightbox-edited"),
    "W3 : le bouton est un calque de la surface, pas d'un wrapper");
  state.lightbox.close();
  previewMode[2] = "ok";
  await settle(4);
  if (typeof off === "function") off();
}

console.log("\n\u2705 test_gallery_editor (P3c + P3e + P-UI1 + P-UI2 + P-UI3a + P-UI3b + W3/W4) : " + n + " assertions PASSENT");
