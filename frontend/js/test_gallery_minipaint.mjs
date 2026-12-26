// Test headless (jsdom) — ÉDITION D'IMAGE par l'OUTIL EXTERNE (miniPaint).
// Usage : node frontend/js/test_gallery_minipaint.mjs   (via ./js/run_js_tests.sh)
//
// Ce qui est verrouillé ici :
//   1. l'action du panneau d'infos est « Envoyer vers l'outil » et PLUS
//      « Éditer » (mutant U8) ; elle est ACTIVE sur une image ;
//   2. elle est DÉSACTIVÉE ET EXPLIQUÉE (title + aria-label) sur une vidéo
//      (U2), quand l'outil est désactivé dans les réglages (U1) et quand le
//      serveur ne le sert pas (available=false) ou n'annonce rien (U9) ;
//   3. l'overlay #gallery-minipaint s'ouvre, l'iframe est montée sur
//      `/minipaint/?lang=…` — JAMAIS sur `/api/media/<id>/export` (U10) — et,
//      l'API JS de miniPaint étant présente, l'image lui est poussée par
//      `miniPaint.open(file, {name})` (chemin B) ;
//   4. sans API JS, le repli `?image=` (chemin A) utilise l'URL
//      `/api/media/<id>/download` NON encodée (miniPaint 5.0.1 ne décode pas) ;
//   5. `on_save({blob, name})` crée un média DÉRIVÉ : `init` avec
//      `source_media_id` (U4), `chunk`, `complete` — l'ORIGINAL n'est jamais
//      touché (U3 : aucun PUT/DELETE, aucun POST sur le média source) ; puis
//      l'overlay se ferme, la grille se recharge et le nouveau média est
//      sélectionné ;
//   6. un échec d'upload REJETTE la promesse de `on_save` (U5 : miniPaint
//      affiche l'erreur et le document reste non enregistré) ;
//   7. un blob de type non accepté (ex. TIFF) est refusé AVANT tout appel
//      réseau, avec un message qui dit quoi exporter.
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
    <div id="gallery-actions" class="hidden">
      <span id="gallery-actions-label"></span>
      <button type="button" id="gallery-action-download">⤓ Télécharger</button>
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
    thumb_rev: 0, has_edits: false, has_workflow: false, has_prompt: false, source_media_id: null },
  { id: 3, filename: "clip.mp4", kind: "video", ext: ".mp4", size: 300, width: 640, height: 360,
    created_at: "2025-01-03T00:00:00Z", subfolder: "shot3", thumb_available: true,
    thumb_rev: 0, has_edits: false, has_workflow: false, has_prompt: false, source_media_id: null },
];

// Références STABLES : la liste `items` est mutée par l'upload simulé (le
// nouveau média s'insère en tête), donc on ne relit jamais `items[0]`.
const IMG = items[0];   // image source (id 1)
const VID = items[1];   // vidéo (id 3)

const calls = [];
let nextId = 500;
let uploadMode = "ok";     // 'ok' | 'init-fail' | 'complete-fail'
let capsOverride = null;   // objet renvoyé à la place du bloc `minipaint`

function makeRes(status, body, blob) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    blob: async () => blob || new window.Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
  };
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
  if (url.indexOf("/api/media/init") !== -1) {
    if (uploadMode === "init-fail") return makeRes(500, { error: "Stockage indisponible" });
    return makeRes(200, {
      upload_id: "up-1", media_id: nextId, chunk_size: 25 * 1024 * 1024, total_chunks: 1,
    });
  }
  if (url.indexOf("/api/media/chunk") !== -1) {
    return makeRes(200, { received: 0, total_received: 1, total_chunks: 1 });
  }
  if (url.indexOf("/api/media/complete") !== -1) {
    if (uploadMode === "complete-fail") return makeRes(500, { error: "Échec de l'upload vers le stockage" });
    const initCall = calls.filter((c) => c.url.indexOf("/api/media/init") !== -1).slice(-1)[0];
    const payload = (initCall && initCall.body) || {};
    const created = {
      id: nextId++, filename: (payload.filename || "image") + (payload.ext || ".png"),
      kind: "image", ext: payload.ext || ".png", size: payload.size || 0,
      width: 64, height: 64, created_at: "2026-01-01T00:00:00Z",
      subfolder: payload.subfolder || "", thumb_available: true, thumb_rev: 0,
      has_edits: false, has_workflow: false, has_prompt: false,
      source_media_id: payload.source_media_id === undefined ? null : payload.source_media_id,
    };
    // Le nouveau média devient visible dans la liste rechargée (en tête).
    items = [created].concat(items);
    return makeRes(200, created);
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
const footerButtons = () => Array.from(
  window.document.querySelectorAll("#gallery-info .holaf-infopane-actions--footer .holaf-infopane-button"));
const toolButton = () => window.document.querySelector(
  "#gallery-info .holaf-infopane-actions--footer [data-gallery-tool-action='1']");
window.confirm = () => true;

async function selectItem(id) {
  state.grid.selection.clear();
  await settle();
  state.grid.selection.set([id]);
  await settle(24);
}

/** Installe une API miniPaint simulée dans l'iframe (same-origin). */
function installFakeApi() {
  const frame = byId("gallery-minipaint-frame");
  const api = {
    opened: [],
    on_save: null,
    async open(source, options) {
      this.opened.push({ source, options });
      return undefined;
    },
  };
  frame.contentWindow.miniPaint = api;
  return api;
}

/** Retire l'API (iframe « sans » API → chemin A). */
function removeFakeApi() {
  const frame = byId("gallery-minipaint-frame");
  try { frame.contentWindow.miniPaint = undefined; } catch (e) { /* ignoré */ }
}

/* ══ 0. Câblage statique ═════════════════════════════════════════════════ */
console.log("0. Câblage statique");
{
  ok(INDEX_HTML.indexOf('id="gallery-minipaint"') !== -1, "index.html porte l'overlay #gallery-minipaint");
  ok(/id="gallery-minipaint"[^>]*class="gallery-minipaint hidden"/.test(INDEX_HTML),
    "l'overlay est masqué par défaut");
  ok(/<iframe id="gallery-minipaint-frame"[^>]*sandbox="allow-same-origin allow-scripts/.test(INDEX_HTML),
    "l'iframe porte le sandbox attendu (same-origin obligatoire pour l'API JS)");
  ok(INDEX_HTML.indexOf("/api/media/") === -1 || INDEX_HTML.indexOf("/export") === -1,
    "aucune URL /export dans le HTML de l'outil");
  // U8 : plus d'action « Éditer » dans les actions du panneau d'infos.
  ok(APP_GALLERY.indexOf("id: 'minipaint'") !== -1, "l'action du panneau d'infos est 'minipaint'");
  ok(!/id:\s*'edit'/.test(APP_GALLERY), "U8 : l'action 'edit' a DISPARU des actions du panneau");
  ok(APP_GALLERY.indexOf("label: '✎ Éditer'") === -1, "U8 : plus de libellé « ✎ Éditer »");
  // U10 : la source de l'image n'est jamais /export.
  ok(APP_GALLERY.indexOf("galleryDownloadUrl") !== -1, "l'URL source passe par galleryDownloadUrl");
}

/* ══ 1. Bouton : ACTIF sur une image, PLUS d'« Éditer » (U8) ══════════════ */
console.log("1. Bouton « Envoyer vers l'outil » : actif sur une image, aucun « Éditer »");
AppGallery.start();
await settle(24);
{
  await selectItem(1);
  const btn = toolButton();
  ok(!!btn, "bouton présent dans le panneau d'infos");
  eq(btn.disabled, false, "ACTIF sur une image");
  eq(btn.getAttribute("data-gallery-tool-enabled"), "1", "état exposé");
  ok(/jamais écrasé/i.test(btn.title), "title explique (« l'original n'est jamais écrasé ») : " + btn.title);
  eq(footerButtons().filter((b) => /Éditer/.test(b.textContent)).length, 0,
    "U8 : aucun bouton « Éditer » dans le pied du panneau");
}

/* ══ 2. Vidéo : désactivé ET expliqué (U2) ════════════════════════════════ */
console.log("2. Vidéo : bouton désactivé, expliqué, sans effet (U2)");
{
  await selectItem(3);
  const btn = toolButton();
  ok(!!btn, "bouton toujours présent sur une vidéo");
  eq(btn.disabled, true, "U2 : désactivé sur une vidéo");
  ok(/image/i.test(btn.title) && /vidéo/i.test(btn.title), "title dit POURQUOI : " + btn.title);
  ok(/^Envoyer vers l'outil — /.test(btn.getAttribute("aria-label") || ""), "aria-label explicité");
  const before = calls.length;
  btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(calls.length, before, "aucun appel réseau au clic sur un bouton désactivé");
  eq(AppGallery.toolAvailability(VID).enabled, false, "disponibilité : vidéo → refusée");
  eq(AppGallery.openTool(VID), false, "openTool refuse une vidéo");
  eq(state.minipaint.open, false, "l'overlay ne s'ouvre pas");
}

/* ══ 3. Désactivé / indisponible côté serveur (U1, U9) ════════════════════ */
console.log("3. enabled=false / available=false / capacités absentes → désactivé expliqué (U1/U9)");
{
  const saved = state.exportCapabilities;

  // U1 : outil désactivé dans les réglages admin.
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

  // U9 : vendor absent du serveur.
  state.exportCapabilities = Object.assign({}, saved, {
    minipaint: Object.assign({}, saved.minipaint, { available: false }),
  });
  await selectItem(1);
  btn = toolButton();
  eq(btn.disabled, true, "U9 : bouton DÉSACTIVÉ quand le vendor n'est pas servi");
  ok(/pas installé/i.test(btn.title), "title dit POURQUOI (vendor absent) : " + btn.title);

  // Serveur muet (aucun bloc minipaint).
  state.exportCapabilities = Object.assign({}, saved, { minipaint: undefined });
  await selectItem(1);
  btn = toolButton();
  eq(btn.disabled, true, "bouton DÉSACTIVÉ quand le serveur n'annonce pas l'outil");
  ok(/capacités/i.test(btn.title), "title dit POURQUOI (capacités absentes) : " + btn.title);

  // Retour à l'état nominal pour la suite.
  state.exportCapabilities = saved;
  await selectItem(1);
  eq(toolButton().disabled, false, "capacités revenues → bouton de nouveau actif");
}

/* ══ 4. Ouverture : iframe sur /minipaint/ (jamais /export) (U10) ═════════ */
console.log("4. Ouverture de l'overlay : iframe montée sur /minipaint/, jamais /export (U10)");
{
  removeFakeApi();
  const before = calls.length;
  eq(AppGallery.openTool(IMG), true, "openTool ouvre l'overlay sur une image");
  await settle();
  ok(state.minipaint.open === true, "état : overlay ouvert");
  ok(!byId("gallery-minipaint").classList.contains("hidden"), "overlay visible (classe hidden retirée)");
  eq(byId("gallery-minipaint").getAttribute("aria-hidden"), "false", "aria-hidden=false");
  eq(byId("gallery-minipaint-filename").textContent, "originale.png", "nom du média affiché");
  ok(!byId("gallery-minipaint-spinner").classList.contains("hidden"), "spinner affiché pendant le chargement");
  const src = String(byId("gallery-minipaint-frame").src);
  ok(src.indexOf("/minipaint/?lang=fr") !== -1, "iframe chargée sur /minipaint/?lang=fr (src=" + src + ")");
  ok(src.indexOf("/export") === -1, "U10 : l'URL de l'iframe ne pointe JAMAIS sur /export");
  ok(src.indexOf("image=") === -1, "chemin B : l'iframe est d'abord montée SANS image");
}

/* ══ 5. Chemin B : API JS présente → fetch /download → miniPaint.open ══════ */
console.log("5. Chemin B : miniPaint.open(file, {name}) avec le média téléchargé");
{
  const frame = byId("gallery-minipaint-frame");
  const api = installFakeApi();
  const before = calls.length;
  AppGallery.minipaintOnFrameLoad();
  await settle();
  const newCalls = calls.slice(before);
  const dl = newCalls.filter((c) => /\/api\/media\/1\/download/.test(c.url));
  ok(dl.length === 1, "le média source est téléchargé par /download (1 appel)");
  ok(newCalls.filter((c) => /\/export/.test(c.url)).length === 0,
    "U10 : AUCUN appel à /api/media/<id>/export");
  ok(api.opened.length === 1, "miniPaint.open a été appelé une fois");
  eq(api.opened[0].options && api.opened[0].options.name, "originale.png", "nom transmis (extension = type)");
  eq(typeof api.on_save, "function", "le hook on_save est installé");
  eq(state.minipaint.loading, false, "chargement terminé");
  ok(byId("gallery-minipaint-spinner").classList.contains("hidden"), "spinner masqué une fois l'image ouverte");
  eq(frame.contentWindow.miniPaint, api, "l'API de l'iframe est intacte");
}

/* ══ 6. on_save : média DÉRIVÉ créé (U3, U4) ══════════════════════════════ */
console.log("6. on_save : init+chunk+complete → média dérivé, overlay fermé, grille rechargée");
{
  const api = byId("gallery-minipaint-frame").contentWindow.miniPaint;
  const beforeCalls = calls.length;
  const beforeItems = items.length;
  const png = new window.Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])], { type: "image/png" });
  const res = await api.on_save({ blob: png, name: "originale.png" });
  await settle(24);
  ok(!!res, "on_save résout et rend le média créé");

  const made = calls.slice(beforeCalls);
  const init = made.filter((c) => c.url.indexOf("/api/media/init") !== -1)[0];
  ok(!!init, "POST /api/media/init émis");
  eq(init.body.kind, "image", "kind=image");
  eq(init.body.ext, ".png", "extension déduite du type MIME");
  eq(init.body.filename, "originale-edite", "nom dérivé « <stem>-edite »");
  eq(init.body.subfolder, "shot1", "dossier de la source recopié");
  eq(init.body.source_media_id, 1, "U4 : source_media_id transmis");
  ok(init.body.size > 0, "taille transmise");
  ok(init.body.prompt === undefined && init.body.workflow === undefined,
    "prompt/workflow ne sont pas renvoyés : le serveur les HÉRITE de la source");
  ok(made.filter((c) => c.url.indexOf("/api/media/chunk") !== -1).length === 1, "1 chunk envoyé (taille < 25 Mio)");
  const chunk = made.filter((c) => c.url.indexOf("/api/media/chunk") !== -1)[0];
  ok(chunk.body instanceof window.FormData, "le chunk part en FormData (multipart)");
  eq(String(chunk.body.get("upload_id")), "up-1", "upload_id transmis au chunk");
  eq(String(chunk.body.get("chunk_index")), "0", "index du chunk");
  const complete = made.filter((c) => c.url.indexOf("/api/media/complete") !== -1)[0];
  ok(!!complete, "POST /api/media/complete émis");
  eq(complete.body.upload_id, "up-1", "complete reçoit l'upload_id");

  // U3 : l'ORIGINAL n'est JAMAIS touché.
  ok(made.filter((c) => c.method === "PUT" || c.method === "DELETE").length === 0,
    "U3 : aucun PUT/DELETE (l'original n'est jamais réécrit)");
  ok(made.filter((c) => /\/api\/media\/1\//.test(c.url) && c.method !== "GET").length === 0,
    "U3 : aucune écriture sur le média source");
  ok(items.length === beforeItems + 1, "un NOUVEAU média est apparu dans la liste");

  eq(state.minipaint.open, false, "overlay fermé après enregistrement");
  ok(byId("gallery-minipaint").classList.contains("hidden"), "overlay masqué (classe hidden)");
  ok(made.filter((c) => c.url.indexOf("/api/media?") !== -1).length >= 1, "la grille est rechargée");
  const selIds = state.grid.selection.ids();
  ok(selIds.length === 1 && selIds[0] === 500, "le NOUVEAU média est sélectionné (ids=" + JSON.stringify(selIds) + ")");
}

/* ══ 7. Échec d'upload : on_save REJETTE (U5) ═════════════════════════════ */
console.log("7. Échec d'upload : la promesse de on_save est REJETÉE (U5)");
{
  uploadMode = "init-fail";
  await selectItem(1);
  AppGallery.openTool(IMG);
  await settle();
  const api = installFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle();
  const png = new window.Blob([new Uint8Array([137, 80, 78, 67])], { type: "image/png" });
  let error = null;
  try {
    await api.on_save({ blob: png, name: "originale.png" });
  } catch (e) { error = e; }
  ok(!!error, "U5 : l'échec LÈVE (le document reste « non enregistré » dans miniPaint)");
  ok(/Stockage indisponible/.test(error.message), "le message du serveur remonte : " + error.message);
  ok(state.minipaint.open === true, "l'overlay reste ouvert (rien n'a été perdu)");
  ok(!byId("gallery-minipaint-banner").classList.contains("hidden"), "bandeau d'erreur visible");
  eq(byId("gallery-minipaint-state").textContent, "Non enregistré", "état annoncé « Non enregistré »");
  uploadMode = "ok";
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 8. Type non accepté : refus AVANT le réseau ══════════════════════════ */
console.log("8. Type non accepté (TIFF) : refus expliqué, aucun appel réseau");
{
  await selectItem(1);
  AppGallery.openTool(IMG);
  await settle();
  const api = installFakeApi();
  AppGallery.minipaintOnFrameLoad();
  await settle();
  const before = calls.length;
  const tiff = new window.Blob([new Uint8Array([1, 2, 3])], { type: "image/tiff" });
  let error = null;
  try {
    await api.on_save({ blob: tiff, name: "x.tiff" });
  } catch (e) { error = e; }
  ok(!!error, "le blob TIFF est refusé");
  ok(/PNG/.test(error.message) && /JPG/.test(error.message) && /WEBP/.test(error.message),
    "le message dit quoi exporter : " + error.message);
  eq(calls.length, before, "aucun appel réseau pour un type refusé");

  // Blob vide : refusé aussi.
  let err2 = null;
  try { await api.on_save({ blob: new window.Blob([], { type: "image/png" }), name: "x.png" }); }
  catch (e) { err2 = e; }
  ok(!!err2 && /vide/i.test(err2.message), "un blob vide est refusé : " + (err2 && err2.message));

  // Absence de blob.
  let err3 = null;
  try { await api.on_save({ name: "x.png" }); } catch (e) { err3 = e; }
  ok(!!err3, "l'absence de blob est refusée");
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 9. Chemin A (repli) : ?image=<url /download brute> ═══════════════════ */
console.log("9. Chemin A (sans API JS) : repli ?image= avec l'URL /download brute");
{
  await selectItem(1);
  AppGallery.openTool(IMG);
  await settle();
  removeFakeApi();
  AppGallery.minipaintOnFrameLoad();     // pas d'API → repli
  await settle();
  const src = String(byId("gallery-minipaint-frame").src);
  ok(src.indexOf("/minipaint/?lang=fr&image=") !== -1, "repli : ?image= ajouté (src=" + src + ")");
  ok(src.indexOf("/api/media/1/download") !== -1, "U10 : la source reste /download");
  ok(src.indexOf("/export") === -1, "U10 : jamais /export");
  ok(src.indexOf("%2F") === -1, "l'URL n'est PAS encodée (miniPaint 5.0.1 ne décode pas le paramètre)");
  AppGallery.closeTool(true);
  await settle();
}

/* ══ 10. Fermeture : ✕ et Échap ═══════════════════════════════════════════ */
console.log("10. Fermeture par ✕ et par Échap");
{
  await selectItem(1);
  AppGallery.openTool(IMG);
  await settle();
  byId("gallery-minipaint-close").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
  eq(state.minipaint.open, false, "le bouton ✕ ferme l'overlay");
  ok(byId("gallery-minipaint").classList.contains("hidden"), "overlay masqué");
  eq(String(byId("gallery-minipaint-frame").src), "about:blank", "l'iframe est vidée (document libéré)");

  AppGallery.openTool(IMG);
  await settle();
  eq(state.minipaint.open, true, "réouverture");
  window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  eq(state.minipaint.open, false, "Échap ferme l'overlay");
}

/* ══ 11. Helpers purs ════════════════════════════════════════════════════ */
console.log("11. Helpers purs (extension, nom dérivé, validation)");
{
  eq(AppGallery.minipaintExtForType("image/png"), ".png", "PNG → .png");
  eq(AppGallery.minipaintExtForType("image/jpeg"), ".jpg", "JPEG → .jpg");
  eq(AppGallery.minipaintExtForType("image/webp"), ".webp", "WEBP → .webp");
  eq(AppGallery.minipaintExtForType("image/tiff"), null, "TIFF → refusé");
  eq(AppGallery.minipaintExtForType(""), null, "type vide → refusé");
  eq(AppGallery.minipaintDerivedName({ filename: "photo.webp", ext: ".webp" }), "photo-edite",
    "nom dérivé sans extension");
  eq(AppGallery.minipaintDerivedName({ filename: "sans-ext", ext: "" }), "sans-ext-edite",
    "nom dérivé sans extension source");
  ok(AppGallery.minipaintMaxBytes === 2 * 1024 * 1024 * 1024, "plafond client = 2 GiB");
  const v = AppGallery.minipaintValidate({ blob: new window.Blob([new Uint8Array([1])], { type: "image/png" }) });
  eq(v.ext, ".png", "validation : extension retenue");
  eq(AppGallery.minipaintBaseUrl(), "/minipaint/", "URL de montage par défaut");
}

console.log("\n\u2705 test_gallery_minipaint : " + n + " assertions PASSENT");
