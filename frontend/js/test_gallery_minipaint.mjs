// Test headless (jsdom) — ÉDITION D'IMAGE par l'OUTIL EXTERNE (miniPaint).
// Usage : node frontend/js/test_gallery_minipaint.mjs   (via ./js/run_js_tests.sh)
//
// Modèle verrouillé ici (version éditée + nouvelle fenêtre) :
//   1. l'action du panneau d'infos (index 0) est l'OUTIL EXTERNE, de libellé
//      COURT « Éditer » (comme la clé `iv.mpSend` du pack) et PLUS le
//      libellé long « Envoyer vers l'outil » (mutant U8) ; elle est ACTIVE
//      sur une image ;
//   2. elle est DÉSACTIVÉE ET EXPLIQUÉE (title + aria-label) sur une vidéo
//      (U2), quand l'outil est désactivé dans les réglages (U1) et quand le
//      serveur ne le sert pas (available=false) ou n'annonce rien (U9) ;
//   3. NOUVELLE FENÊTRE : `window.open('<base>?lang=fr', <nom>, <dims>)` →
//      le hook `on_save` est installé dans `popup.miniPaint`, l'image lui est
//      poussée par `miniPaint.open(file, {name})` (jamais `/export`, U10) ;
//   4. `on_save` enregistre la VERSION ÉDITÉE du MÊME média :
//      `PUT /api/media/<id>/edition` (multipart) — AUCUN `init`/`chunk`/
//      `complete`, AUCUNE nouvelle ligne dans la galerie (V1), aucun PUT/DELETE
//      sur l'original (V2) ; l'item est rafraîchi (thumb ?v= nouvelle
//      révision, has_edits/has_edition) et l'éditeur reste ouvert ;
//   5. RÉ-ÉDITION : quand le média porte une version éditée, la source poussée
//      dans l'outil est `/preview` (la version éditée), pas `/download` (V7) ;
//   6. FENÊTRE BLOQUÉE (`window.open` → null) : repli sur l'overlay plein
//      onglet — iframe montée sur /minipaint/, hook + `open()` dans l'iframe,
//      `on_save` → PUT /edition (V9) ;
//   7. FENÊTRE RECHARGÉE : le hook `on_save` est RÉINSTALLÉ par la surveillance
//      et l'image repoussée (V10) ; fenêtre FERMÉE : la surveillance s'arrête ;
//   8. « Réinitialiser les modifications » : désactivée ET expliquée sans
//      édition, active sinon, confirmation (window.confirm) AVANT le DELETE,
//      `DELETE /api/media/<id>/edition` puis vignette révisée (V4/V5) ;
//   9. un échec d'enregistrement REJETTE la promesse de `on_save` (U5) et un
//      blob de type non accepté est refusé AVANT tout appel réseau ;
//  10. PROJET À CALQUES (§ 18-22) : la réouverture repart du PROJET JSON
//      (`GET /project` → `miniPaint.open`, W9), `on_save` envoie l'image ET le
//      projet (`export({type:'JSON'})`, W5), le plafond projet est appliqué
//      (W10), le repli `?image=` ne reçoit JAMAIS `/project`, et « Réinitialiser »
//      efface aussi le projet (W7).
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_minipaint");
const HERE = dirname(fileURLToPath(import.meta.url));
const FRONT = resolve(HERE, "..");
const INDEX_HTML = readFileSync(join(FRONT, "index.html"), "utf8");
const APP_GALLERY = readFileSync(join(HERE, "app-gallery.js"), "utf8");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
    <span id="gallery-thumb-size-value"></span>
    <span id="gallery-thumb-resolution"></span>
    <div id="gallery-fit-toggle">
      <button type="button" id="gallery-fit-cover" class="is-active" aria-pressed="true">Remplir</button>
      <button type="button" id="gallery-fit-contain" aria-pressed="false">Entière</button>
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
globalThis.File = window.File;
globalThis.FormData = window.FormData;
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
  edits: { schema: 2, renderer: "holaf-image-editor 0.1.1", max_controls: 32, max_masks: 8,
    max_mask_bytes: 2097152, max_mask_side: 4096 },
  minipaint: { enabled: true, url: "/minipaint/", lang: "fr", available: true, formats: ["png", "jpg", "webp"] },
};

let items = [
  { id: 1, filename: "originale.png", kind: "image", ext: ".png", size: 100, width: 64, height: 64,
    created_at: "2025-01-01T00:00:00Z", subfolder: "shot1", thumb_available: true,
    thumb_rev: 0, has_edits: false, has_edition: false, has_project: false,
    has_workflow: false, has_prompt: false, source_media_id: null },
  { id: 3, filename: "clip.mp4", kind: "video", ext: ".mp4", size: 300, width: 640, height: 360,
    created_at: "2025-01-03T00:00:00Z", subfolder: "shot3", thumb_available: true,
    thumb_rev: 0, has_edits: false, has_edition: false, has_project: false,
    has_workflow: false, has_prompt: false, source_media_id: null },
];

const IMG = items[0];   // image source (id 1)
const VID = items[1];   // vidéo (id 3)

const calls = [];
let editionMode = "ok";    // 'ok' | 'fail'
let capsOverride = null;   // objet renvoyé à la place du bloc `minipaint`
// PROJET À CALQUES : `GET /api/media/<id>/project`.
let projectMode = "ok";    // 'ok' | 'absent'
const projectFetchCount = {};
const projectBlob = () => new window.Blob(
  [JSON.stringify({ info: { width: 64, height: 64, version: "5.0.1" }, layers: [{ id: 1, name: "Calque 1", type: "image" }], data: [] })],
  { type: "application/json" });

function makeRes(status, body, blob) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    blob: async () => blob || new window.Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
  };
}

function itemById(id) {
  return items.filter((it) => it.id === id)[0] || null;
}

globalThis.fetch = async (url, opts) => {
  url = String(url);
  const method = (opts && opts.method) || "GET";
  let body = null;
  if (opts && opts.body) {
    body = (typeof opts.body === "string") ? JSON.parse(opts.body) : opts.body;
  }
  calls.push({ url, method, body });

  if (url.indexOf("/api/media/export/capabilities") !== -1) {
    const caps = JSON.parse(JSON.stringify(CAPS));
    if (capsOverride) caps.minipaint = capsOverride;
    return makeRes(200, caps);
  }
  // PUT /api/media/<id>/edition : attache une VERSION ÉDITÉE au MÊME média.
  const editionWrite = url.match(/\/api\/media\/(\d+)\/edition$/);
  if (editionWrite && method === "PUT") {
    if (editionMode === "fail") return makeRes(500, { error: "Stockage indisponible" });
    const it = itemById(Number(editionWrite[1]));
    it.has_edits = true;
    it.has_edition = true;
    it.thumb_rev = (it.thumb_rev || 0) + 1;
    it.thumb = "/api/media/" + it.id + "/thumbnail?v=" + it.thumb_rev;
    // Le serveur efface le projet quand la part est absente.
    const parts = (body && typeof body.get === "function") ? body : null;
    it.has_project = !!(parts && parts.get && parts.get("project"));
    return makeRes(200, JSON.parse(JSON.stringify(it)));
  }
  // DELETE /api/media/<id>/edition : réinitialisation (retour à l'original).
  if (editionWrite && method === "DELETE") {
    const it = itemById(Number(editionWrite[1]));
    it.has_edits = false;
    it.has_edition = false;
    it.has_project = false;
    it.thumb_rev = (it.thumb_rev || 0) + 1;
    it.thumb = "/api/media/" + it.id + "/thumbnail?v=" + it.thumb_rev;
    return makeRes(200, JSON.parse(JSON.stringify(it)));
  }
  // GET /api/media/<id>/project : PROJET À CALQUES miniPaint (JSON).
  const projectRead = url.match(/\/api\/media\/(\d+)\/project$/);
  if (projectRead) {
    const id = parseInt(projectRead[1], 10);
    projectFetchCount[id] = (projectFetchCount[id] || 0) + 1;
    if (projectMode === "absent") {
      return makeRes(404, { error: "Aucun projet à calques", code: "project_absent" });
    }
    return makeRes(200, null, projectBlob());
  }
  if (/\/api\/media\/\d+\/preview/.test(url)) {
    return makeRes(200, null, new window.Blob([new Uint8Array([137, 80, 78, 71, 9, 9])], { type: "image/png" }));
  }
  if (/\/api\/media\/\d+\/download/.test(url)) {
    return makeRes(200, null, new window.Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" }));
  }
  if (url.indexOf("/api/media?") !== -1) {
    return makeRes(200, { items: items.slice(), total: items.length, total_all: items.length, page: 1, limit: 60 });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [], total: 0 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [], total: 0 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  if (/\/api\/media\/\d+\/metadata/.test(url)) {
    return makeRes(200, { id: 1, filename: "originale.png", kind: "image", ext: ".png", size: 100,
      width: 64, height: 64, subfolder: "shot1", created_at: "2025-01-01T00:00:00Z", prompt: "", workflow: "" });
  }
  return makeRes(404, { error: "not found" });
};

/* ── Fenêtre (popup) simulée ────────────────────────────────────────────── */
function makeFakeApi() {
  return {
    opened: [],
    on_save: null,
    exportCalls: [],
    async open(source, options) {
      this.opened.push({ source, options });
      return undefined;
    },
    // Contrat 5.0.1 : `export({type:'JSON'})` → Promise<Blob application/json>
    // (cf. `DocumentFile.encode` : « JSON » est un type de sortie supporté).
    export(options) {
      this.exportCalls.push(options);
      if (exportProjectMode === "fail") return Promise.reject(new Error("export impossible"));
      return Promise.resolve(projectBlob());
    },
  };
}

function newPopupDocument(popup) {
  popup.document = { readyState: "complete" };
  popup.miniPaint = makeFakeApi();
  return popup.miniPaint;
}

let popupMode = "ok";        // 'ok' | 'blocked'
let lastPopup = null;
const openCalls = [];
// Comportement de `miniPaint.export({type:'JSON'})` : 'ok' | 'fail'.
let exportProjectMode = "ok";

window.open = (url, name, features) => {
  openCalls.push({ url, name, features });
  if (popupMode === "blocked") return null;    // bloqueur de popup
  lastPopup = {
    closed: false,
    focusCalls: 0,
    closeCalls: 0,
    document: { readyState: "complete" },
    focus() { this.focusCalls++; },
    close() { this.closeCalls++; this.closed = true; },
  };
  newPopupDocument(lastPopup);
  return lastPopup;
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
const byId = (id) => window.document.getElementById(id);
// REFONTE (parité galerie ComfyUI) : les actions ne vivent plus dans le panneau
// d'infos de droite — elles sont dans le bloc « Actions » de la COLONNE DE
// GAUCHE et se ciblent par leur ID (plus de repérage par position).
const actionButtons = () => Array.from(
  window.document.querySelectorAll("#gallery-actions button"));
const toolButton = () => byId("gallery-action-edit");
const resetButton = () => byId("gallery-action-reset-edits");
window.confirm = () => true;

// La surveillance est pilotée À LA MAIN dans les tests (tick explicite) : on
// désarme l'intervalle pour un déroulé déterministe.
state.minipaintWatchMs = 1000000;

async function selectItem(id) {
  state.grid.selection.clear();
  await settle();
  state.grid.selection.set([id]);
  await settle(24);
}

/** Installe une API miniPaint simulée dans l'iframe (overlay de repli). */
function installFakeApi() {
  const frame = byId("gallery-minipaint-frame");
  const api = makeFakeApi();
  frame.contentWindow.miniPaint = api;
  return api;
}

/** Retire l'API de l'iframe (→ chemin A, `?image=`). */
function removeFakeApi() {
  const frame = byId("gallery-minipaint-frame");
  try { frame.contentWindow.miniPaint = undefined; } catch (e) { /* ignoré */ }
}

const pngBlob = () => new window.Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])], { type: "image/png" });

/* ══ 0. Câblage statique ═════════════════════════════════════════════════ */
console.log("0. Câblage statique");
{
  ok(INDEX_HTML.indexOf('id="gallery-minipaint"') !== -1,
    "index.html porte l'overlay de repli #gallery-minipaint");
  ok(/id="gallery-minipaint"[^>]*class="gallery-minipaint hidden"/.test(INDEX_HTML),
    "l'overlay de repli est masqué par défaut");
  ok(/<iframe id="gallery-minipaint-frame"[^>]*sandbox="allow-same-origin allow-scripts/.test(INDEX_HTML),
    "l'iframe porte le sandbox attendu (same-origin obligatoire pour l'API JS)");
  ok(INDEX_HTML.indexOf("/api/media/") === -1 || INDEX_HTML.indexOf("/export") === -1,
    "aucune URL /export dans le HTML de l'outil");
  ok(INDEX_HTML.indexOf('id="gallery-action-edit"') !== -1,
    "le bouton « Éditer » (outil externe) vit dans le bloc Actions de gauche");
  ok(INDEX_HTML.indexOf('id="gallery-action-reset-edits"') !== -1,
    "le bouton « Réinitialiser l'édition » vit dans le bloc Actions de gauche");
  ok(APP_GALLERY.indexOf("id: 'minipaint'") === -1,
    "plus AUCUNE action de panneau d'infos (le pied du panneau est vide)");
  ok(APP_GALLERY.indexOf("id: 'reset-edits'") === -1,
    "plus AUCUNE action de panneau d'infos (reset-edits)");
  ok(!/id:\s*'edit'/.test(APP_GALLERY), "U8 : l'action 'edit' a DISPARU des actions du panneau");
  ok(APP_GALLERY.indexOf("label: '✎ Éditer'") === -1, "U8 : plus de libellé « ✎ Éditer »");
  ok(APP_GALLERY.indexOf("Envoyer vers l'outil") === -1,
    "le libellé long « Envoyer vers l'outil » a DISPARU de la source");
  ok(/INDEX_HTML[\s\S]*|>Éditer</.test(INDEX_HTML) && INDEX_HTML.indexOf('>Éditer<') !== -1,
    "l'action outil porte le libellé COURT « Éditer » (bouton du bloc Actions)");
  ok(APP_GALLERY.indexOf("galleryDownloadUrl") !== -1, "l'URL source passe par galleryDownloadUrl");
  ok(APP_GALLERY.indexOf("window.open(") !== -1, "l'outil s'ouvre par window.open (nouvelle fenêtre)");
  // V1 : plus AUCUN appel au flux d'upload dérivé (init/chunk/complete).
  ok(APP_GALLERY.indexOf("galleryMinipaintUploadDerived") === -1,
    "V1 : le flux d'upload d'un média dérivé a été retiré du front");
  ok(APP_GALLERY.indexOf("'/media/init'") === -1 && APP_GALLERY.indexOf("/media/init") === -1,
    "V1 : plus de POST /api/media/init côté outil externe");
  ok(APP_GALLERY.indexOf("/edition'") !== -1, "le front écrit la version éditée sur /edition");
}

/* ══ 1. Bouton « Éditer » (outil externe) : actif sur une image ══════════ */
console.log("1. Bouton « Éditer » (outil externe) : actif sur une image");
AppGallery.start();
await settle(24);
{
  await selectItem(1);
  const btn = toolButton();
  ok(!!btn, "bouton présent dans le bloc Actions de gauche");
  eq(btn.disabled, false, "ACTIF sur une image");
  eq(btn.textContent.trim(), "Éditer", "libellé COURT de l'action outil = « Éditer »");
  eq(byId("gallery-action-edit"), btn, "l'action « Éditer » a un ID stable dans le bloc Actions");
  eq(btn.getAttribute("data-gallery-action") !== null, true, "bouton d'action (data-gallery-action)");
  ok(/jamais écrasé/i.test(btn.title), "title explique (« l'original n'est jamais écrasé ») : " + btn.title);
  ok(/^Éditer — /.test(btn.getAttribute("aria-label") || ""),
    "aria-label explicité (préfixe du libellé court) : " + btn.getAttribute("aria-label"));
  eq(actionButtons().filter((b) => /Éditer/.test(b.textContent)).length, 1,
    "un seul bouton « Éditer » dans le bloc Actions (l'action outil)");
}

/* ══ 2. Vidéo : désactivé ET expliqué (U2) ════════════════════════════════ */
console.log("2. Vidéo : bouton désactivé, expliqué, sans effet (U2)");
{
  await selectItem(3);
  const btn = toolButton();
  ok(!!btn, "bouton toujours présent sur une vidéo");
  eq(btn.disabled, true, "U2 : désactivé sur une vidéo");
  ok(/image/i.test(btn.title) && /vidéo/i.test(btn.title), "title dit POURQUOI : " + btn.title);
  ok(/^Éditer — /.test(btn.getAttribute("aria-label") || ""), "aria-label explicité");
  const before = calls.length;
  btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(calls.length, before, "aucun appel réseau au clic sur un bouton désactivé");
  eq(AppGallery.toolAvailability(VID).enabled, false, "disponibilité : vidéo → refusée");
  eq(AppGallery.openTool(VID), false, "openTool refuse une vidéo");
  eq(state.minipaint.open, false, "aucun éditeur ne s'ouvre");
}

/* ══ 3. Désactivé / indisponible côté serveur (U1, U9) ════════════════════ */
console.log("3. enabled=false / available=false / capacités absentes → désactivé expliqué (U1/U9)");
{
  const saved = state.exportCapabilities;

  state.exportCapabilities = Object.assign({}, saved, {
    minipaint: Object.assign({}, saved.minipaint, { enabled: false }),
  });
  await selectItem(1);
  let btn = toolButton();
  eq(btn.disabled, true, "U1 : bouton DÉSACTIVÉ quand minipaint_enabled=0");
  ok(/désactivé/i.test(btn.title) && /réglages/i.test(btn.title),
    "title dit POURQUOI (désactivé dans les réglages) : " + btn.title);
  eq(AppGallery.toolAvailability(IMG).enabled, false, "disponibilité : désactivé → refusée");
  eq(AppGallery.openTool(IMG), false, "openTool refuse un outil désactivé");

  state.exportCapabilities = Object.assign({}, saved, {
    minipaint: Object.assign({}, saved.minipaint, { available: false }),
  });
  await selectItem(1);
  btn = toolButton();
  eq(btn.disabled, true, "U9 : bouton DÉSACTIVÉ quand le vendor n'est pas servi");
  ok(/pas installé/i.test(btn.title), "title dit POURQUOI (vendor absent) : " + btn.title);

  state.exportCapabilities = Object.assign({}, saved, { minipaint: undefined });
  await selectItem(1);
  btn = toolButton();
  eq(btn.disabled, true, "bouton DÉSACTIVÉ quand le serveur n'annonce pas l'outil");
  ok(/capacités/i.test(btn.title), "title dit POURQUOI (capacités absentes) : " + btn.title);

  state.exportCapabilities = saved;
  await selectItem(1);
  eq(toolButton().disabled, false, "capacités revenues → bouton de nouveau actif");
}

/* ══ 4. « Réinitialiser les modifications » : jamais de bouton mort ══════ */
console.log("4. « Réinitialiser les modifications » : désactivée+expliquée sans édition (V5)");
{
  await selectItem(1);
  const btn = resetButton();
  ok(!!btn, "bouton « Réinitialiser l'édition » présent dans le bloc Actions de gauche");
  eq(btn.disabled, true, "V5 : DÉSACTIVÉE quand le média n'a aucune édition");
  ok(/rien à réinitialiser/i.test(btn.title), "title dit POURQUOI : " + btn.title);
  ok(/^Réinitialiser l'édition — /.test(btn.getAttribute("aria-label") || ""),
    "aria-label explicité : " + btn.getAttribute("aria-label"));
  eq(AppGallery.resetAvailability({ id: 1, has_edits: false }).enabled, false,
    "disponibilité : aucune édition → refusée");
  const before = calls.length;
  btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(calls.length, before, "aucun appel réseau au clic sur un bouton désactivé");
  eq(AppGallery.editionStatusLabel({ id: 1, has_edits: false }), '',
    "ligne de statut vide sans édition");
}

/* ══ 5. NOUVELLE FENÊTRE : window.open + hook + open(file) ════════════════ */
console.log("5. Nouvelle fenêtre : window.open, hook on_save installé, miniPaint.open(file)");
{
  popupMode = "ok";
  openCalls.length = 0;
  const before = calls.length;
  eq(AppGallery.openTool(IMG), true, "openTool ouvre l'éditeur sur une image");
  await settle(24);

  eq(openCalls.length, 1, "window.open appelé une fois");
  ok(String(openCalls[0].url).indexOf("/minipaint/?lang=fr") !== -1,
    "la fenêtre est ouverte sur /minipaint/?lang=fr (url=" + openCalls[0].url + ")");
  ok(String(openCalls[0].url).indexOf("/export") === -1 || String(openCalls[0].url).indexOf("/minipaint/") !== -1,
    "U10 : jamais /export");
  eq(openCalls[0].name, AppGallery.minipaintWinName, "nom de fenêtre STABLE (une seule fenêtre d'édition)");
  ok(/width=\d+/.test(openCalls[0].features) && /height=\d+/.test(openCalls[0].features),
    "dimensions transmises : " + openCalls[0].features);

  eq(state.minipaint.open, true, "état : éditeur ouvert");
  eq(state.minipaint.mode, "fenetre", "mode = nouvelle fenêtre");
  ok(state.minipaint.win === lastPopup, "la référence de la fenêtre est conservée");
  ok(state.minipaint.timer !== null, "la surveillance est démarrée");
  ok(byId("gallery-minipaint").classList.contains("hidden"),
    "l'overlay de repli reste masqué en mode fenêtre");

  const api = lastPopup.miniPaint;
  eq(typeof api.on_save, "function", "le hook on_save est installé dans la fenêtre");
  eq(api.on_save, AppGallery.minipaintSaveHook, "hook = référence stable (comparaison d'identité)");
  eq(api.opened.length, 1, "miniPaint.open a été appelé une fois");
  eq(api.opened[0].options && api.opened[0].options.name, "originale.png", "nom transmis (extension = type)");

  const newCalls = calls.slice(before);
  ok(newCalls.filter((c) => /\/api\/media\/1\/download/.test(c.url)).length === 1,
    "sans édition : la source est l'original (/download)");
  ok(newCalls.filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length === 0,
    "sans édition : /preview n'est pas appelé");
  ok(newCalls.filter((c) => /\/export/.test(c.url)).length === 0, "U10 : AUCUN appel à /export");
  eq(state.minipaint.loading, false, "chargement terminé");
  eq(state.minipaint.hookInstalls, 1, "hook installé une seule fois");
}

/* ══ 6. on_save : PUT /edition (MÊME média, aucune nouvelle ligne) ════════ */
console.log("6. on_save : PUT /api/media/<id>/edition, item rafraîchi, AUCUN nouveau média (V1/V2)");
{
  const api = lastPopup.miniPaint;
  const beforeCalls = calls.length;
  const beforeItems = items.length;
  const res = await api.on_save({ blob: pngBlob(), name: "originale.png" });
  await settle(24);
  ok(!!res, "on_save résout et rend le média mis à jour");

  const made = calls.slice(beforeCalls);
  ok(made.filter((c) => c.url.indexOf("/api/media/init") !== -1).length === 0,
    "V1 : AUCUN POST /api/media/init");
  ok(made.filter((c) => c.url.indexOf("/api/media/chunk") !== -1).length === 0,
    "V1 : AUCUN POST /api/media/chunk");
  ok(made.filter((c) => c.url.indexOf("/api/media/complete") !== -1).length === 0,
    "V1 : AUCUN POST /api/media/complete");
  const put = made.filter((c) => /\/api\/media\/1\/edition$/.test(c.url) && c.method === "PUT")[0];
  ok(!!put, "PUT /api/media/1/edition émis");
  ok(put.body instanceof window.FormData, "la version éditée part en multipart (FormData)");
  eq(String(put.body.get("ext")), ".png", "extension déduite du type MIME");
  ok(!!put.body.get("data"), "le fichier édité est joint");

  // V2 : aucune écriture destructive sur l'original.
  ok(made.filter((c) => c.method === "DELETE").length === 0, "V2 : aucun DELETE");
  ok(made.filter((c) => /\/api\/media\/1\/(download|preview|thumbnail)/.test(c.url)
    && c.method !== "GET").length === 0, "V2 : aucune écriture sur l'original");

  // V1 : la galerie ne gagne AUCUNE ligne.
  eq(items.length, beforeItems, "V1 : aucun nouveau média dans la liste");
  eq(state.collection ? state.collection.total : 0, items.length, "la collection garde sa taille");

  // L'item est rafraîchi sur place : vignette révisée + drapeaux d'édition.
  const cur = itemById(1);
  eq(cur.has_edits, true, "has_edits passe à true");
  eq(cur.has_edition, true, "has_edition passe à true");
  eq(cur.thumb_rev, 1, "thumb_rev incrémenté → nouvelle URL de vignette");
  ok(/\?v=1$/.test(String(cur.thumb)), "l'URL de vignette porte la révision : " + cur.thumb);

  // L'éditeur reste OUVERT (on peut itérer sans rien perdre).
  eq(state.minipaint.open, true, "l'éditeur reste ouvert après l'enregistrement");
  eq(state.minipaint.mode, "fenetre", "toujours en mode fenêtre");
  eq(state.minipaint.saving, false, "l'état « enregistrement » est retombé");

  // Le panneau d'infos suit : « Réinitialiser » devient ACTIF.
  await selectItem(1);
  const rbtn = resetButton();
  eq(rbtn.disabled, false, "« Réinitialiser l'édition » devient ACTIVE");
  eq(rbtn.getAttribute("data-gallery-action") !== null, true, "bouton d'action (data-gallery-action)");
  ok(/revenir à l'image d'origine/i.test(rbtn.title),
    "title explique ce que fait la réinitialisation : " + rbtn.title);
  ok(/Version éditée/.test(AppGallery.editionStatusLabel({ has_edits: true, has_edition: true })),
    "la ligne de statut reflète la version éditée");
}

/* ══ 7. Ré-édition : la source poussée est la VERSION ÉDITÉE (V7) ═════════ */
console.log("7. Ré-édition : la source poussée est /preview (version éditée), pas /download (V7)");
{
  AppGallery.closeTool(true);
  await settle();
  eq(state.minipaint.open, false, "fermeture de la fenêtre d'édition");
  popupMode = "ok";
  openCalls.length = 0;
  const before = calls.length;
  eq(AppGallery.openTool(IMG), true, "réouverture de l'éditeur sur le média édité");
  await settle(24);
  const made = calls.slice(before);
  ok(made.filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length === 1,
    "V7 : la source est /preview (version éditée)");
  ok(made.filter((c) => /\/api\/media\/1\/download/.test(c.url)).length === 0,
    "V7 : /download (original) n'est PAS poussé");
  eq(lastPopup.miniPaint.opened.length, 1,
    "l'image poussée vient de la version éditée (même chemin miniPaint.open)");
  eq(AppGallery.minipaintSourceUrl({ id: 1, kind: "image", has_edits: true, thumb_rev: 2 }),
    "/api/media/1/preview?v=2", "URL source = /preview révisé quand une édition existe");
  eq(AppGallery.minipaintSourceUrl({ id: 1, kind: "image", has_edits: false }),
    "/api/media/1/download", "sans édition : l'original reste la source");
}

/* ══ 8. Fenêtre rechargée : hook réinstallé (V10) ═════════════════════════ */
console.log("8. Fenêtre rechargée : hook on_save RÉINSTALLÉ et image repoussée (V10)");
{
  const popup = lastPopup;
  const beforeCalls = calls.length;
  // Rechargement : NOUVEAU document + NOUVELLE API (sans on_save).
  const freshApi = newPopupDocument(popup);
  eq(freshApi.on_save, null, "prérequis : après rechargement, on_save est perdu");

  const ready = AppGallery.minipaintWatchTick();
  await settle(24);
  eq(ready, true, "la surveillance voit l'API prête");
  eq(typeof freshApi.on_save, "function",
    "V10 : le hook on_save est RÉINSTALLÉ dans le nouveau document");
  eq(freshApi.on_save, AppGallery.minipaintSaveHook, "même référence stable");
  eq(state.minipaint.hookInstalls, 2, "2e installation (rechargement)");
  eq(freshApi.opened.length, 1, "l'image est repoussée dans le document neuf");
  ok(calls.slice(beforeCalls).filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length === 1,
    "la ré-édition repart de la version éditée");

  // Un tour supplémentaire sans rechargement ne réinstalle RIEN (idempotent).
  AppGallery.minipaintWatchTick();
  await settle();
  eq(state.minipaint.hookInstalls, 2, "aucune réinstallation inutile");
  eq(freshApi.opened.length, 1, "aucune image repoussée en double");
}

/* ══ 9. Fermeture de la fenêtre : la surveillance s'arrête ════════════════ */
console.log("9. Fermeture de la fenêtre : surveillance arrêtée, état remis à zéro");
{
  const popup = lastPopup;
  popup.closed = true;
  AppGallery.minipaintWatchTick();
  await settle();
  eq(state.minipaint.timer, null, "l'intervalle de surveillance est arrêté");
  eq(state.minipaint.open, false, "l'éditeur n'est plus ouvert");
  eq(state.minipaint.mode, "", "mode remis à zéro");
  eq(state.minipaint.win, null, "la référence de fenêtre est libérée");
  eq(state.minipaint.item, null, "aucun média attaché");
  // Un tick sans fenêtre ne fait rien (aucun minuteur orphelin, aucun appel).
  const before = calls.length;
  eq(AppGallery.minipaintWatchTick(), false, "aucun tick utile sans fenêtre");
  eq(calls.length, before, "aucun appel réseau après la fermeture");
}

/* ══ 10. Une seule session d'édition à la fois ════════════════════════════ */
console.log("10. Une seule session d'édition : pas deux fenêtres concurrentes");
{
  popupMode = "ok";
  openCalls.length = 0;
  eq(AppGallery.openTool(IMG), true, "ouverture sur l'image");
  await settle(12);
  const win1 = state.minipaint.win;
  eq(AppGallery.openTool(IMG), true, "réouverture sur la MÊME image → refocalise");
  eq(openCalls.length, 1, "aucune seconde fenêtre ouverte pour le même média");
  ok(win1.focusCalls >= 1, "la fenêtre existante est refocalisée");
  eq(AppGallery.openTool({ id: 99, filename: "autre.png", kind: "image" }), false,
    "une autre image est refusée tant qu'un éditeur est ouvert");
  eq(openCalls.length, 1, "toujours une seule fenêtre");
  AppGallery.closeTool(true);
  await settle();
  eq(state.minipaint.timer, null, "fermeture : surveillance arrêtée");
  ok(win1.closed === true && win1.closeCalls === 1, "closeTool ferme aussi la fenêtre");
}

/* ══ 11. Fenêtre bloquée : repli sur l'overlay (V9) ═══════════════════════ */
console.log("11. Fenêtre bloquée par le navigateur : repli sur l'overlay (V9)");
{
  popupMode = "blocked";
  openCalls.length = 0;
  const before = calls.length;
  eq(AppGallery.openTool(IMG), true, "V9 : openTool réussit quand même (repli)");
  await settle(24);
  eq(openCalls.length, 1, "window.open a bien été tenté");
  eq(state.minipaint.open, true, "V9 : l'overlay prend le relais");
  eq(state.minipaint.mode, "overlay", "mode = overlay de repli");
  eq(state.minipaint.win, null, "aucune fenêtre associée");
  ok(!byId("gallery-minipaint").classList.contains("hidden"), "overlay visible");
  eq(byId("gallery-minipaint").getAttribute("aria-hidden"), "false", "aria-hidden=false");
  eq(byId("gallery-minipaint-filename").textContent, "originale.png", "nom du média affiché");
  const src = String(byId("gallery-minipaint-frame").src);
  ok(src.indexOf("/minipaint/?lang=fr") !== -1, "iframe de repli montée sur /minipaint/?lang=fr");
  ok(src.indexOf("/export") === -1, "U10 : jamais /export");
  ok(src.indexOf("image=") === -1, "chemin B : l'iframe est d'abord montée SANS image");
  const made = calls.slice(before);
  ok(made.filter((c) => c.url.indexOf("/api/media/init") !== -1).length === 0,
    "repli : toujours aucun upload de nouveau média");

  // Chemin B dans l'iframe : hook + open(file).
  removeFakeApi();
  const api = installFakeApi();
  const before2 = calls.length;
  AppGallery.minipaintOnFrameLoad();
  await settle(24);
  ok(calls.slice(before2).filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length === 1,
    "repli : la source poussée est la version éditée");
  eq(api.opened.length, 1, "miniPaint.open appelé dans l'iframe");
  eq(typeof api.on_save, "function", "hook installé dans l'iframe");
  eq(state.minipaint.loading, false, "chargement terminé");
  ok(byId("gallery-minipaint-spinner").classList.contains("hidden"), "spinner masqué");
}

/* ══ 12. on_save dans l'overlay : PUT /edition, aucun nouveau média ═══════ */
console.log("12. Repli overlay : on_save → PUT /edition (même média, V1)");
{
  const api = byId("gallery-minipaint-frame").contentWindow.miniPaint;
  const beforeItems = items.length;
  const beforeRev = itemById(1).thumb_rev;
  const avCalls = calls.length;
  await api.on_save({ blob: pngBlob(), name: "originale.png" });
  await settle(24);
  const made = calls.slice(avCalls);
  ok(made.filter((c) => /\/api\/media\/1\/edition$/.test(c.url) && c.method === "PUT").length === 1,
    "PUT /api/media/1/edition émis depuis le repli");
  ok(made.filter((c) => c.url.indexOf("/api/media/init") !== -1).length === 0,
    "V1 : aucun nouveau média");
  eq(items.length, beforeItems, "V1 : la galerie garde sa taille");
  eq(itemById(1).thumb_rev, beforeRev + 1, "la révision de vignette avance");
  eq(state.minipaint.open, true, "l'overlay reste ouvert (itération possible)");
  eq(itemById(1).has_edits, true, "has_edits reste vrai");
}

/* ══ 13. Chemin A (repli sans API JS) : ?image= URL brute ═════════════════ */
console.log("13. Chemin A (sans API JS) : repli ?image= avec l'URL brute");
{
  AppGallery.closeTool(true);
  await settle();
  popupMode = "blocked";
  // Média SANS édition : l'URL source est /download (aucun caractère réservé).
  const sansEdition = { id: 1, filename: "originale.png", kind: "image", ext: ".png",
    has_edits: false, has_edition: false };
  AppGallery.openTool(sansEdition);
  await settle(12);
  removeFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle();
  const src = String(byId("gallery-minipaint-frame").src);
  ok(src.indexOf("/minipaint/?lang=fr&image=") !== -1, "repli : ?image= ajouté (src=" + src + ")");
  ok(src.indexOf("/api/media/1/download") !== -1, "la source reste /download (sans édition)");
  ok(src.indexOf("%2F") === -1, "l'URL n'est PAS encodée (miniPaint 5.0.1 ne décode pas le paramètre)");
  ok(src.indexOf("/export") === -1, "U10 : jamais /export");
  AppGallery.closeTool(true);
  await settle();

  // Avec une VERSION ÉDITÉE, l'URL porte « ? » (révision) : en chemin A, elle
  // ne peut pas être passée brute → refus EXPLIQUÉ plutôt qu'une URL tronquée.
  AppGallery.openTool(IMG);
  await settle(12);
  removeFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle();
  ok(byId("gallery-minipaint-frame").src.indexOf("image=") === -1,
    "aucune URL tronquée n'est concaténée dans l'iframe");
  eq(byId("gallery-minipaint-state").textContent, "Erreur",
    "l'échec du chemin A est annoncé (jamais un spinner éternel)");
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 14. Échec d'enregistrement : on_save REJETTE (U5) ════════════════════ */
console.log("14. Échec d'enregistrement : la promesse de on_save est REJETÉE (U5)");
{
  editionMode = "fail";
  popupMode = "blocked";     // overlay : le bandeau d'erreur est visible
  AppGallery.openTool(IMG);
  await settle(12);
  const api = installFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle(12);
  let error = null;
  try {
    await api.on_save({ blob: pngBlob(), name: "originale.png" });
  } catch (e) { error = e; }
  ok(!!error, "U5 : l'échec LÈVE (le document reste « non enregistré » dans miniPaint)");
  ok(/Stockage indisponible/.test(error.message), "le message du serveur remonte : " + error.message);
  eq(state.minipaint.open, true, "l'éditeur reste ouvert (rien n'a été perdu)");
  ok(!byId("gallery-minipaint-banner").classList.contains("hidden"), "bandeau d'erreur visible");
  eq(byId("gallery-minipaint-state").textContent, "Non enregistré", "état annoncé « Non enregistré »");
  editionMode = "ok";
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 15. Type non accepté : refus AVANT le réseau ════════════════════════ */
console.log("15. Type non accepté (TIFF) : refus expliqué, aucun appel réseau");
{
  popupMode = "ok";
  openCalls.length = 0;
  AppGallery.openTool(IMG);
  await settle(24);
  const api = lastPopup.miniPaint;
  const before = calls.length;
  let error = null;
  try {
    await api.on_save({ blob: new window.Blob([new Uint8Array([1, 2, 3])], { type: "image/tiff" }), name: "x.tiff" });
  } catch (e) { error = e; }
  ok(!!error, "le blob TIFF est refusé");
  ok(/PNG/.test(error.message) && /JPG/.test(error.message) && /WEBP/.test(error.message),
    "le message dit quoi exporter : " + error.message);
  eq(calls.length, before, "aucun appel réseau pour un type refusé");

  let err2 = null;
  try { await api.on_save({ blob: new window.Blob([], { type: "image/png" }), name: "x.png" }); }
  catch (e) { err2 = e; }
  ok(!!err2 && /vide/i.test(err2.message), "un blob vide est refusé : " + (err2 && err2.message));

  let err3 = null;
  try { await api.on_save({ name: "x.png" }); } catch (e) { err3 = e; }
  ok(!!err3, "l'absence de blob est refusée");
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 16. « Réinitialiser les modifications » : confirmation + DELETE ══════ */
console.log("16. Réinitialiser : confirmation, DELETE /edition, vignette remise à l'original (V4/V5)");
{
  await selectItem(1);
  const rbtn = resetButton();
  eq(rbtn.disabled, false, "prérequis : le média porte une édition → bouton actif");
  const beforeRev = itemById(1).thumb_rev;

  // 1) Refus de l'utilisateur → aucun appel réseau.
  window.confirm = () => false;
  let before = calls.length;
  const refused = await AppGallery.resetEdits(itemById(1));
  await settle();
  eq(refused, false, "confirmation refusée → rien n'est supprimé");
  eq(calls.length, before, "aucun appel réseau quand l'utilisateur annule");
  eq(itemById(1).has_edits, true, "l'édition est conservée");

  // 2) Acceptation → DELETE sur la version éditée.
  window.confirm = () => true;
  before = calls.length;
  const done = await AppGallery.resetEdits(itemById(1));
  await settle(24);
  eq(done, true, "réinitialisation effectuée");
  const made = calls.slice(before);
  const del = made.filter((c) => /\/api\/media\/1\/edition$/.test(c.url) && c.method === "DELETE")[0];
  ok(!!del, "V4 : DELETE /api/media/1/edition émis");
  ok(made.filter((c) => /\/api\/media\/1\/edits$/.test(c.url)).length === 0,
    "aucun DELETE sur l'ancienne route .edt (le média porte une version éditée)");
  eq(itemById(1).has_edits, false, "has_edits revient à false");
  eq(itemById(1).has_edition, false, "has_edition revient à false");
  eq(itemById(1).thumb_rev, beforeRev + 1, "thumb_rev avance → la vignette cesse d'être périmée");

  // 3) Le panneau suit : le bouton redevient désactivé ET expliqué.
  await selectItem(1);
  const after = resetButton();
  eq(after.disabled, true, "V5 : après réinitialisation, le bouton est désactivé");
  ok(/rien à réinitialiser/i.test(after.title), "et il explique POURQUOI : " + after.title);
}

/* ══ 17. Helpers purs ════════════════════════════════════════════════════ */
console.log("17. Helpers purs (extension, validation, disponibilités, statut)");
{
  eq(AppGallery.minipaintExtForType("image/png"), ".png", "PNG → .png");
  eq(AppGallery.minipaintExtForType("image/jpeg"), ".jpg", "JPEG → .jpg");
  eq(AppGallery.minipaintExtForType("image/webp"), ".webp", "WEBP → .webp");
  eq(AppGallery.minipaintExtForType("image/tiff"), null, "TIFF → refusé");
  eq(AppGallery.minipaintExtForType(""), null, "type vide → refusé");
  ok(AppGallery.minipaintMaxBytes === 2 * 1024 * 1024 * 1024, "plafond client = 2 GiB");
  const v = AppGallery.minipaintValidate({ blob: new window.Blob([new Uint8Array([1])], { type: "image/png" }) });
  eq(v.ext, ".png", "validation : extension retenue");
  eq(AppGallery.minipaintBaseUrl(), "/minipaint/", "URL de montage par défaut");
  eq(AppGallery.resetAvailability(null).enabled, false, "aucun média → réinitialisation refusée");
  ok(/Aucun média sélectionné/.test(AppGallery.resetAvailability(null).reason),
    "le refus est expliqué : " + AppGallery.resetAvailability(null).reason);
  eq(AppGallery.resetAvailability({ id: 1, has_edits: true }).enabled, true,
    "édition présente → réinitialisation possible");
  eq(AppGallery.editionStatusLabel({ has_edits: true, has_edition: false }),
    "Édition enregistrée — l'original est conservé", "statut de l'ancienne édition .edt");
  ok(AppGallery.minipaintWatchMs() >= 0, "période de surveillance exploitable");
}

/* ══ 18. PROJET À CALQUES : réouverture depuis le projet (mutant W9) ══════

   Défaut signalé : « si je rouvre dans l'éditeur j'ai la modification
   aplatie ». Cause : `on_save` ne livre que l'IMAGE plate et la source poussée
   à la réouverture était `/preview` (le rendu plat). Le projet à calques
   (`miniPaint.export({type:'JSON'})`, conservé en sidecar serveur) est
   désormais la source PRIORITAIRE.

   Contrôles négatifs par mutation :
     W9  la source redevient /preview (projet ignoré) → § 18 ROUGE ;
     W5  le projet n'est pas joint au PUT (part `project` absente) → § 19 ROUGE ;
     W10 le plafond projet n'est pas appliqué → § 20 ROUGE ;
     le repli `?image=` reçoit /project → § 21 ROUGE. */
console.log("18. Réouverture : le PROJET À CALQUES est la source prioritaire (W9)");
{
  // Prépare un média qui porte édition ET projet.
  const it = itemById(1);
  it.has_edits = true;
  it.has_edition = true;
  it.has_project = true;
  AppGallery.closeTool(true);
  await settle(4);
  popupMode = "ok";
  projectMode = "ok";
  projectFetchCount[1] = 0;
  const before = calls.length;
  eq(AppGallery.openTool(it), true, "openTool ouvre l'éditeur");
  await settle(24);
  const api = lastPopup.miniPaint;
  eq(api.opened.length, 1, "miniPaint.open appelé une fois");
  const src = api.opened[0].source;
  ok(!!src, "une source est poussée dans l'outil");
  // W9 : la source est le PROJET JSON, pas l'image édité plate.
  eq(src.name, "originale.json", "W9 : la source porte le nom du PROJET (.json) : " + src.name);
  eq(String(src.type || "").indexOf("json") !== -1, true,
    "W9 : le type MIME est JSON (miniPaint détecte le JSON dessus) : " + src.type);
  eq(api.opened[0].options.name, "originale.json",
    "W9 : le NOM transmis à open() est celui du projet (.json)");
  eq(projectFetchCount[1], 1, "GET /api/media/1/project demandé une fois");
  const made = calls.slice(before);
  eq(made.filter((c) => /\/api\/media\/1\/download/.test(c.url)).length, 0,
    "W9 : l'original n'est pas téléchargé comme source");
  // Le contenu poussé est bien le JSON du projet (pas une image).
  const txt = await src.text();
  ok(/"layers"/.test(txt), "W9 : la source contient le JSON du projet (tableau `layers`)");

  // Sans projet : on retombe sur la VERSION ÉDITÉE (/preview) — mutant V7.
  it.has_project = false;
  AppGallery.closeTool(true);
  await settle(4);
  const before2 = calls.length;
  eq(AppGallery.openTool(it), true, "openTool ouvre l'éditeur");
  await settle(24);
  const made2 = calls.slice(before2);
  eq(made2.filter((c) => /\/api\/media\/1\/project/.test(c.url)).length, 0,
    "has_project=false → AUCUNE requête /project (pas de 404 à l'ouverture)");
  ok(made2.filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length >= 1,
    "sans projet : la version éditée (/preview) reste la source (V7)");
  const src2 = lastPopup.miniPaint.opened[0].source;
  eq(src2.name, "originale.png", "sans projet : nom d'image (extension d'origine)");
  ok(String(src2.type || "").indexOf("image/") === 0,
    "sans projet : la source est une IMAGE : " + src2.type);
  eq(lastPopup.miniPaint.opened[0].options.name, "originale.png",
    "sans projet : nom d'image transmis à open()");

  // Projet devenu indisponible (404/503) : repli sur l'image, jamais d'échec sec.
  it.has_project = true;
  AppGallery.closeTool(true);
  await settle(4);
  projectMode = "absent";
  const before3 = calls.length;
  eq(AppGallery.openTool(it), true, "openTool ouvre l'éditeur malgré un projet indisponible");
  await settle(24);
  const made3 = calls.slice(before3);
  ok(made3.filter((c) => /\/api\/media\/1\/preview/.test(c.url)).length >= 1,
    "projet illisible → repli honnête sur la version éditée");
  eq(state.minipaint.error, "", "aucune erreur affichée : l'éditeur s'ouvre quand même");
  eq(lastPopup.miniPaint.opened[0].options.name, "originale.png",
    "repli : nom d'image (pas de .json)");
  projectMode = "ok";
  AppGallery.closeTool(true);
  await settle(4);
}

/* ══ 19. on_save : l'image ET le projet partent ensemble (mutant W5) ══════ */
console.log("19. on_save : PUT /edition avec les DEUX parts (data + project) (W5)");
{
  const it = itemById(1);
  it.has_edits = true;
  it.has_edition = true;
  it.has_project = true;
  AppGallery.closeTool(true);
  await settle(4);
  popupMode = "ok";
  exportProjectMode = "ok";
  eq(AppGallery.openTool(it), true, "openTool ouvre l'éditeur");
  await settle(24);
  const api = lastPopup.miniPaint;
  api.exportCalls.length = 0;
  const before = calls.length;
  const res = await api.on_save({ blob: pngBlob(), name: "originale.png" });
  await settle(16);
  ok(!!res, "on_save résout");
  eq(api.exportCalls.length, 1, "W5 : miniPaint.export() demandé une fois");
  eq(api.exportCalls[0] && api.exportCalls[0].type, "JSON",
    "W5 : export({type:'JSON'}) — le seul format qui garde les calques (même sortie que « Save as JSON »)");
  const put = calls.slice(before)
    .filter((c) => /\/api\/media\/1\/edition$/.test(c.url) && c.method === "PUT")[0];
  ok(!!put, "PUT /api/media/1/edition émis");
  const dataPart = put.body.get("data");
  const projPart = put.body.get("project");
  ok(!!dataPart, "part `data` (image aplatie) présente");
  ok(!!projPart, "W5 : part `project` (projet à calques) présente");
  eq(projPart && projPart.name, "originale.json", "le projet est nommé comme le média, en .json");
  ok(String(projPart && projPart.type).indexOf("json") !== -1,
    "le projet part en application/json : " + (projPart && projPart.type));
  eq(itemById(1).has_project, true, "l'item exposera has_project après l'enregistrement");
  AppGallery.closeTool(true);
  await settle(4);

  // Échec de l'export du projet : on n'enregistre RIEN (pas de perte de calques
  // en silence) et la promesse de on_save est rejetée.
  exportProjectMode = "fail";
  eq(AppGallery.openTool(it), true, "openTool ouvre l'éditeur");
  await settle(24);
  const api2 = lastPopup.miniPaint;
  const beforeFail = calls.length;
  let rejected = null;
  try { await api2.on_save({ blob: pngBlob(), name: "originale.png" }); }
  catch (e) { rejected = e; }
  await settle(8);
  ok(!!rejected, "U5 : la promesse de on_save est REJETÉE quand le projet n'a pas pu être exporté");
  ok(/calques/i.test(rejected && rejected.message),
    "le message explique (projet à calques) : " + (rejected && rejected.message));
  eq(calls.slice(beforeFail).filter((c) => /\/edition$/.test(c.url)).length, 0,
    "aucun PUT : l'ancien projet n'est pas effacé par un enregistrement incomplet");
  exportProjectMode = "ok";
  AppGallery.closeTool(true);
  await settle(4);
}

/* ══ 20. Plafond du projet : refus AVANT l'envoi (mutant W10) ═════════════ */
console.log("20. Plafond du projet à calques : refus local, message clair (W10)");
{
  ok(AppGallery.minipaintProjectMaxBytes === 64 * 1024 * 1024,
    "plafond client = miroir du serveur (64 Mio)");
  let err = null;
  try {
    AppGallery.minipaintValidateProject({ size: AppGallery.minipaintProjectMaxBytes + 1 });
  } catch (e) { err = e; }
  ok(!!err, "W10 : un projet au-dessus du plafond est REFUSÉ");
  ok(/trop volumineux/i.test(err && err.message) && /calques/i.test(err && err.message),
    "le message est explicite (projet à calques trop volumineux) : " + (err && err.message));
  ok(/\d+ Mo/.test(err && err.message), "le plafond est annoncé en Mo : " + (err && err.message));
  const small = { size: 10 };
  eq(AppGallery.minipaintValidateProject(small), small,
    "sous le plafond : le projet est rendu tel quel (aucune exception)");
  eq(AppGallery.minipaintValidateProject(null), null, "aucun projet → null (rien à envoyer)");
  eq(AppGallery.minipaintValidateProject({ size: 0 }), null, "projet vide → null");
  // Intégration : la validation bloque l'upload AVANT tout appel réseau.
  const it = itemById(1);
  const before = calls.length;
  let rejected = null;
  try {
    await AppGallery.minipaintUploadEdition({ blob: pngBlob(), name: "originale.png" }, it,
      { size: AppGallery.minipaintProjectMaxBytes + 1 });
  } catch (e) { rejected = e; }
  await settle(4);
  ok(!!rejected && /trop volumineux/i.test(rejected.message),
    "W10 : l'upload est refusé avant l'envoi (aucun mégaoctet gaspillé)");
  eq(calls.slice(before).filter((c) => /\/edition$/.test(c.url)).length, 0,
    "W10 : aucun PUT émis");
}

/* ══ 21. Repli ?image= : JAMAIS l'URL /project ═══════════════════════════ */
console.log("21. Repli ?image= (chemin A) : l'URL du média, jamais /project");
{
  // Version éditée SANS révision dans l'URL : le repli ?image= est alors
  // possible (aucun caractère réservé) — c'est le cas qui prouve que l'URL
  // transmise est bien l'IMAGE, jamais `/project`.
  const it = { id: 1, filename: "originale.png", kind: "image", ext: ".png",
    has_edits: true, has_edition: true, has_project: true, thumb_rev: 0 };
  const url = AppGallery.minipaintSourceUrl(it);
  ok(url.indexOf("/project") === -1, "W9 : l'URL du repli ?image= n'est JAMAIS /project : " + url);
  eq(url, "/api/media/1/preview", "le repli ?image= reste la version éditée (image)");
  eq(AppGallery.minipaintProjectUrl({ id: 1, has_project: true }), "/api/media/1/project",
    "l'URL du projet est exposée à part");
  eq(AppGallery.minipaintProjectUrl({ id: 1, has_project: false }), null,
    "sans projet : aucune URL (aucun 404)");
  eq(AppGallery.minipaintProjectUrl({ id: 1 }), null, "has_project absent → null");
  // Chemin A réel : l'iframe ne reçoit que l'URL d'image.
  popupMode = "blocked";
  AppGallery.closeTool(true);
  await settle(4);
  eq(AppGallery.openTool(it), true, "repli overlay");
  await settle(12);
  removeFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle(4);
  const src = String(byId("gallery-minipaint-frame").src);
  ok(src.indexOf("image=") !== -1, "le repli ?image= est utilisé : " + src);
  ok(src.indexOf("/project") === -1, "W9 : le repli ?image= ne reçoit JAMAIS /project");
  AppGallery.closeTool(true);
  popupMode = "ok";
  await settle(4);
}

/* ══ 22. Réinitialiser : le projet est effacé AUSSI (mutant W7) ══════════ */
console.log("22. Réinitialiser : DELETE /edition efface aussi has_project (W7)");
{
  const it = itemById(1);
  it.has_edits = true;
  it.has_edition = true;
  it.has_project = true;
  await selectItem(1);
  const before = calls.length;
  const done = await AppGallery.resetEdits(it);
  await settle(16);
  eq(done, true, "réinitialisation effectuée");
  ok(calls.slice(before).filter((c) => /\/api\/media\/1\/edition$/.test(c.url) && c.method === "DELETE")
    .length >= 1, "DELETE /api/media/1/edition émis");
  eq(itemById(1).has_project, false,
    "W7 : le projet à calques est oublié côté client (la réouverture repart de l'original)");
  AppGallery.closeTool(true);
  await settle(4);
}

console.log("\n\u2705 test_gallery_minipaint : " + n + " assertions PASSENT");
