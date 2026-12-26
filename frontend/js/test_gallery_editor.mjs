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
//   P6 le document d'aperçu n'est pas normalisé                      → § 20 ROUGE.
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
    <div id="gallery-actions" class="hidden">
      <span id="gallery-actions-label"></span>
      <button type="button" id="gallery-action-download">⤓ Télécharger</button>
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
          <div id="gallery-editor-preview" class="gallery-editor-preview"></div>
          <div id="gallery-editor-live-wrap" class="gallery-editor-live-wrap hidden">
            <canvas id="gallery-editor-live" class="gallery-editor-live" width="1" height="1"></canvas>
            <p id="gallery-editor-live-note" class="gallery-editor-preview-note"></p>
          </div>
          <div id="gallery-editor-mask-wrap" class="gallery-editor-mask-wrap hidden">
            <div class="gallery-editor-mask-surface">
              <img id="gallery-editor-mask-bg" class="gallery-editor-mask-bg" alt="">
              <canvas id="gallery-editor-mask-canvas" class="gallery-editor-mask-canvas" width="1" height="1"></canvas>
            </div>
            <p id="gallery-editor-mask-note" class="gallery-editor-preview-note"></p>
          </div>
        </div>
        <aside id="gallery-editor-side" class="gallery-editor-side">
          <p id="gallery-editor-mode" class="gallery-editor-mode"></p>
          <div id="gallery-editor-controls" class="gallery-editor-controls"></div>
          <div id="gallery-editor-masks" class="gallery-editor-masks hidden"></div>
          <div id="gallery-editor-footer" class="gallery-editor-footer hidden"></div>
        </aside>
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
    renderer: "holaf-image-editor 0.1.0",
    max_controls: 32,
    max_masks: 8,
    max_mask_bytes: 2097152,
    max_mask_side: 4096,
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
      const { edits, ...rest } = CAPS;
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
const footerButtons = () => Array.from(
  window.document.querySelectorAll("#gallery-info .holaf-infopane-actions--footer .holaf-infopane-button"));
const editButton = () => footerButtons().filter((b) => /Éditer/.test(b.textContent))[0] || null;
const byId = (id) => window.document.getElementById(id);

// jsdom n'implémente pas URL.createObjectURL : on l'instrumente pour vérifier
// que l'image rendue (200 /preview) est bien affichée depuis le Blob.
const objectUrls = [];
window.URL.createObjectURL = (b) => { objectUrls.push(b); return "blob:test/" + objectUrls.length; };
window.URL.revokeObjectURL = () => {};

// Délai de réessai d'aperçu réduit pour le test (borné par la constante).
state.previewRetryMs = 1;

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

/* ══ 1. Action « Éditer » : présente et ACTIVE sur une image ══════════════ */
console.log("1. « Éditer » : active sur une image (même sans édition) + expliquée");
AppGallery.start();
await settle(24);
{
  await selectItem(1);
  const btn = editButton();
  ok(!!btn, "bouton « Éditer » présent dans le panneau d'infos");
  eq(btn.disabled, false, "ACTIF sur une image SANS édition (chemin pour en créer une)");
  ok(/créer une édition/i.test(btn.title), "title explique l'état (« créer une édition ») (title=" + btn.title + ")");
  eq(btn.getAttribute("data-gallery-edit-action"), "1", "le bouton est repérable (data-gallery-edit-action)");
  const av = AppGallery.editAvailability(items[0]);
  eq(av.enabled, true, "disponibilité : image + capacités edits → actif");
  eq(!!AppGallery.editCapability(), true, "capacités d'édition chargées depuis /export/capabilities");
}

/* ══ 2. Vidéo : bouton PRÉSENT mais désactivé ET expliqué (mutant N1) ══════ */
console.log("2. Vidéo : « Éditer » désactivé, expliqué, sans effet (N1)");
{
  await selectItem(3);
  const btn = editButton();
  ok(!!btn, "bouton « Éditer » TOUJOURS présent sur une vidéo (jamais supprimé)");
  eq(btn.disabled, true, "N1 : désactivé sur une vidéo");
  ok(/image/i.test(btn.title) && /vidéo/i.test(btn.title),
    "title explique POURQUOI (seule une image s'édite) : " + btn.title);
  ok(/Éditer — /.test(btn.getAttribute("aria-label") || ""),
    "aria-label porte aussi l'explication");
  const before = calls.filter((c) => /\/edits$/.test(c.url)).length;
  btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(calls.filter((c) => /\/edits$/.test(c.url)).length, before,
    "N1 : aucun appel /edits au clic sur un bouton désactivé");
  eq(AppGallery.editAvailability(items[2]).enabled, false, "disponibilité : vidéo → refusée");
  eq(AppGallery.openEditor(items[2]), false, "openEditor refuse une vidéo (garde de sécurité)");
  eq(state.editor.open, false, "l'éditeur ne s'ouvre pas pour une vidéo");
}

/* ══ 3. Capacités `edits` absentes : désactivé ET expliqué ════════════════ */
console.log("3. Capacités edits absentes : désactivé et expliqué");
{
  capsEnabled = false;
  const saved = state.exportCapabilities;
  state.exportCapabilities = null;
  await AppGallery.primeEditCapabilities();
  eq(AppGallery.editCapability(), null, "prérequis : capacités sans bloc `edits`");
  await selectItem(1);
  const btn = editButton();
  ok(!!btn, "bouton présent même sans capacités");
  eq(btn.disabled, true, "désactivé quand le serveur n'annonce pas `edits`");
  ok(/capacités/i.test(btn.title) && /édition/i.test(btn.title),
    "title explique POURQUOI (capacités d'édition absentes) : " + btn.title);
  eq(AppGallery.editAvailability(items[0]).enabled, false, "disponibilité : capacités absentes → refusée");
  // Restaure les capacités complètes (serveur à jour) pour la suite.
  capsEnabled = true;
  state.exportCapabilities = saved;
  await selectItem(1);
  eq(editButton().disabled, false, "capacités revenues → bouton de nouveau actif");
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
  ok(!!byId("gallery-editor-preview").querySelector(".gallery-editor-retry"),
    "éditeur : bouton « Réessayer » présent");
  ok(/plus de temps que prévu/i.test(byId("gallery-editor-preview").textContent),
    "éditeur : message clair (pas un spinner éternel)");
  previewMode[2] = "ok";
  byId("gallery-editor-preview").querySelector(".gallery-editor-retry")
    .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(12);
  eq(state.editor.preview.status, "ready", "Réessayer → aperçu prêt");
  const img = byId("gallery-editor-preview").querySelector("img.gallery-editor-img");
  ok(!!img, "l'aperçu édité est affiché dans l'éditeur");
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
  ok(byId("gallery-editor-preview").textContent.indexOf(PREVIEW_ERROR) !== -1,
    "éditeur : l'erreur RENVOYÉE par le serveur est affichée");
  ok(/rendu/i.test(byId("gallery-editor-preview").textContent), "le message est en français");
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
  ok(!byId("gallery-editor-live-wrap").classList.contains("hidden"),
    "l'aperçu LOCAL est affiché pendant le réglage");
  ok(byId("gallery-editor-preview").classList.contains("hidden"),
    "l'aperçu serveur est masqué pendant le réglage local");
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
  ok(byId("gallery-editor-preview").classList.contains("hidden"), "aperçu masqué pendant le dessin");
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
  const sizeInput = masksHost.querySelector("input[data-mask-size]");
  ok(!!sizeInput, "curseur de taille du pinceau présent");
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
  masksHost.querySelector('[data-mask-tool="erase"]')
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
  masksHost.querySelector('[data-mask-tool="brush"]')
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
 *   P6 le document d'aperçu n'est pas normalisé                        → § 20 ROUGE.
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
  // Le canvas d'affichage reste à la taille de l'aperçu ENTIER (pas de saut).
  eq(byId("gallery-editor-live").width, SRC_W,
    "P2 : le rendu réduit est agrandi à la taille d'affichage de l'aperçu entier");
  eq(byId("gallery-editor-live").height, SRC_H, "hauteur d'affichage idem");

  // ── Après l'arrêt du mouvement : rendu PLEINE résolution (P2) ────────────
  await sleep(80);
  const finalMsgs = fake.sent.filter((m) => m.type === "render" && m.mode === "final");
  eq(finalMsgs.length, 1, "P2 : UNE demande finale après l'arrêt du mouvement");
  eq(finalMsgs[0].gen, 3, "la demande finale porte la dernière génération");
  eq(finalMsgs[0].edits.controls[0].zones.all, 1.5, "la demande finale porte le dernier réglage");
  ok(!!finalMsgs[0].masks, "la demande finale porte les masques (objet, même vide)");
  for (const m of fake.sent.slice(fake.sent.indexOf(finalMsgs[0]))) realWorker.handle(m);
  await sleep(40);
  const finalRes = posted.filter((m) => m.type === "result" && m.mode === "final").pop();
  ok(!!finalRes, "le Worker réel a rendu la résolution complète");
  eq(finalRes.w, SRC_W, "P2 : résultat final à la résolution d'aperçu (64), pas 32");
  eq(finalRes.h, SRC_H, "hauteur finale = 64");
  fake.onmessage({ data: finalRes });
  eq(state.editor.live.final, true, "P2 : l'aperçu final est marqué FINAL (jamais réduit)");
  eq(state.editor.live.w, SRC_W, "l'état live porte la résolution d'aperçu");
  // 0 LSB : l'aperçu final est EXACTEMENT la sortie de la brique.
  const expected = realEditor.render(srcRgba, SRC_W, SRC_H, AppGallery.editorLiveDoc(), { masks: {} });
  eq(Array.from(state.editor.liveRgba).join(","), Array.from(expected.rgba).join(","),
    "0 LSB : l'aperçu final est identique à la sortie de la brique");
  eq(expected.rgba[4] !== srcRgba[4], true,
    "prérequis : le rendu MODIFIE réellement la source (pixel 1 : "
    + srcRgba[4] + " → " + expected.rgba[4] + ")");
  // Un rendu réduit arrivé APRÈS le final ne dégrade pas l'aperçu.
  fake.onmessage({ data: results[0] });
  eq(state.editor.live.final, true, "un rendu réduit tardif ne remplace pas l'aperçu final");
  eq(Array.from(state.editor.liveRgba).join(","), Array.from(expected.rgba).join(","),
    "les pixels de l'aperçu final sont conservés");

  // ── Masque local → pas de réduction (aperçu pleine résolution) ───────────
  eq(AppGallery.editorLiveCanReduce(), true, "source 64×64 sans masque : réduction possible");
  state.editor.masks = { m_1: { gray: new Uint8Array(SRC_W * SRC_H), w: SRC_W, h: SRC_H, png: null } };
  eq(AppGallery.editorLiveCanReduce(), false,
    "un masque local (taille de l'aperçu) interdit l'aperçu réduit");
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

  // ── Worker en ÉCHEC → repli immédiat, aucun aperçu perdu ─────────────────
  resetEditorForWorker();
  const dying = makeFakeWorker();
  state.editorWorkerFactory = function () { return dying; };
  state.editor.draft = AppGallery.editorEmptyDraft();
  syncRenders = 0;
  slider.value = "120";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  ok(dying.sent.length >= 2, "la demande est partie dans le Worker");
  dying.onmessage({ data: { type: "error", seq: 1, gen: state.editor.liveGen, mode: "fast", message: "boom" } });
  eq(state.editor.live.status, "error", "une erreur du Worker est affichée honnêtement");
  ok(/boom/.test(state.editor.live.error), "le message d'erreur du Worker est remonté");
  dying.onerror && dying.onerror(new window.Event("error"));
  eq(state.editor.workerBroken, true, "un Worker en erreur est abandonné (workerBroken)");
  eq(syncRenders, 1, "P4 : le repli synchrone reprend la main immédiatement");
  eq(state.editor.live.status, "ready", "l'aperçu est rétabli après l'abandon du Worker");
  ok(/boom/.test(state.editor.live.error) === false, "l'erreur périmée est effacée par le repli");
  state.editorWorkerFactory = null;
  window.HolafImageEditor = realEditor;         // retire l'espion du rendu synchrone
  AppGallery.closeEditor();
  await settle(6);
  eq(state.editor.worker, null, "le Worker est libéré à la fermeture du panneau");
}

console.log("\n\u2705 test_gallery_editor (P3c + P3e) : " + n + " assertions PASSENT");
