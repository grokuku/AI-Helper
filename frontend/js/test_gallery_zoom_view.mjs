// Test headless (jsdom) — VUE « AFFICHAGE GRAND » (zoom) + CLAVIER de la galerie
// WEB (phases 1 et 2 de l'alignement sur la galerie du pack ComfyUI-AI-Helper).
// Usage : node frontend/js/test_gallery_zoom_view.mjs   (via ./js/run_js_tests.sh)
//
// Ce que ce test verrouille :
//   1. le double-clic sur une TUILE ouvre la vue zoom dans la COLONNE CENTRALE
//      (#gallery-zoom-view = conteneur FOURNI à HolafLightbox) : AUCUN overlay
//      modal (.holaf-lightbox-overlay), #gallery-grid jamais masqué, défilement
//      conservé ;
//   2. le PLEIN ÉCRAN est l'overlay par défaut de la brique : double-clic sur
//      l'IMAGE zoomée, bouton hôte ⛶, ou Ctrl/⌘+Entrée depuis la grille ;
//   3. Échap = `back()` (plein écran → zoom → grille) ; #gallery-zoom-close
//      ferme et cache la vue ;
//   4. viewportOptions (FONCTION) : doubleClickZoom DÉSACTIVÉ dans la vue zoom
//      (l'image y porte son propre ondblclick → plein écran), ACTIVÉ dans le
//      plein écran ;
//   5. le panneau d'infos SUIT l'image affichée puis revient sur la SÉLECTION
//      de la grille à la fermeture ;
//   6. clavier de la GRILLE : Entrée = vue zoom sur l'item du curseur
//      (`grid.selection.anchor()`), Ctrl/⌘+Entrée = plein écran ;
//   7. Suppr en GRILLE = corbeille de la SÉLECTION (confirmée) ; sans sélection
//      = AUCUN appel ; Maj+Suppr = purge DÉFINITIVE ; auto-répétition ignorée ;
//      champ de saisie ET case à cocher focalisée = AUCUN appel ;
//   8. Suppr dans la vue zoom = CONFIRMATION demandée ; Maj+Suppr = purge de
//      l'item affiché (route /purge, jamais la suppression douce) ;
//   9. BADGES DE TUILE (phase 3) : la pile .gallery-cell-badges porte 🔍
//      (`data-holaf-action="zoom"` → vue zoom) et ⛶ (`fullscreen` → plein
//      écran) en plus de ⭐ favori ; un clic de badge ne touche JAMAIS la
//      sélection (la brique traite `data-holaf-action` comme une action) ; les
//      4 actions de survol (⤓ 🗑 ♻ ✖) restent présentes et fonctionnelles ;
//      aucun badge ✎ d'édition sur la tuile ; un actionId inconnu ne casse
//      rien.
//
// Contrôles négatifs par mutation :
//   M1  `views` retiré (la vue zoom redevient un overlay modal)      → § 1 ;
//   M2  doubleClickZoom laissé true sur la vue zoom                   → § 4 ;
//   M3  openFullscreen non câblé (bouton ⛶ ou Ctrl+Entrée)            → § 2/§ 5 ;
//   M4  conteneur en position:fixed ou hors colonne centrale          → § 1 ;
//   M5  #gallery-grid masqué à l'ouverture                            → § 1 ;
//   M19 Échap qui fait close() au lieu de back()                      → § 3 ;
//   M20 panneau d'infos non restauré à la fermeture                   → § 6 ;
//   M6  'activate' non accepté (Entrée muette)                        → § 5 ;
//   M7  Ctrl+Entrée en grille sans effet                              → § 5 ;
//   M8  Suppr grille sans effet ou appel sans sélection               → § 7 ;
//   M9  Suppr en zoom sans confirmation                               → § 8 ;
//   M10 Maj+Suppr qui fait une suppression douce                      → § 7/§ 8 ;
//   M11 garde champ retiré (case à cocher focalisée → DELETE)         → § 7 ;
//   M12 badge 🔍 retiré de la tuile                                   → § 10 ;
//   M13 badge ⛶ retiré de la tuile                                    → § 10 ;
//   M14 `data-holaf-action` manquant sur un badge (le clic bascule la
//       sélection au lieu d'agir, ou n'ouvre rien)                    → § 10 ;
//   M15 une des 4 actions de survol (⤓ 🗑 ♻ ✖) perdue                → § 10.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_zoom_view");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const INDEX_HTML = readFileSync(join(FRONT, "index.html"), "utf8");
const APP_CSS = readFileSync(join(FRONT, "css", "app.css"), "utf8");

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
    <select id="gallery-filter-q-scope"><option value="filename">Nom</option><option value="prompt">Prompt</option></select>
    <input id="gallery-filter-from" type="date">
    <input id="gallery-filter-to" type="date">
    <select id="gallery-filter-sort"><option value="created_at_desc">Récents</option><option value="created_at_asc">Anciens</option></select>
    <select id="gallery-filter-workflow"><option value="">Indifférent</option><option value="1">Avec</option></select>
    <span id="gallery-selected" class="hidden"></span>
    <span id="gallery-count"></span>
    <div id="gallery-grid"></div>
    <div id="gallery-loading"></div>
    <div id="gallery-empty" class="hidden"></div>
    <div id="gallery-error" class="hidden"></div>
    <!-- VUE « AFFICHAGE GRAND » : conteneur FOURNI à la brique (calque absolu
         au-dessus de la grille, dans la colonne centrale). -->
    <div id="gallery-zoom-view" class="gallery-zoom-view" style="display: none">
      <button type="button" id="gallery-zoom-close" class="gallery-zoom-btn gallery-zoom-btn--close"
              title="Fermer l'affichage en grand (Échap)">✕</button>
      <button type="button" id="gallery-zoom-favorite"
              class="gallery-zoom-btn gallery-zoom-btn--favorite gallery-lightbox-favorite"
              title="Marquer comme favori">☆</button>
      <button type="button" id="gallery-zoom-download" class="gallery-zoom-btn gallery-zoom-btn--download"
              title="Télécharger (format d'export de la galerie)" aria-label="Télécharger">⤓</button>
      <button type="button" id="gallery-zoom-fullscreen" class="gallery-zoom-btn gallery-zoom-btn--fullscreen"
              title="Plein écran (Ctrl+Entrée)">⛶</button>
    </div>
    <aside id="gallery-info"></aside>
    <div id="gallery-actions" class="hidden"><span id="gallery-actions-label"></span></div>
    <footer id="gallery-statusbar">
      <span id="gallery-statusbar-count" role="status" aria-live="polite">Affichage de 0 sur 0</span>
      <span id="gallery-statusbar-selection">Sélectionnés : 0</span>
      <button type="button" id="gallery-goto-newest">↑ Récentes</button>
      <button type="button" id="gallery-goto-oldest">↓ Anciennes</button>
    </footer>
  </div>
</body></html>`, { pretendToBeVisual: true, url: "http://localhost/" });

const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Event = window.Event;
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

/* ── Confirmation ESPIONNÉE (galleryConfirm retombe sur window.confirm) ──── */
let confirmCalls = [];
let confirmAnswer = true;
window.confirm = (msg) => { confirmCalls.push(String(msg)); return confirmAnswer; };

/* ── Géométrie du conteneur de grille (jsdom renvoie 0 par défaut) ───────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données : 12 médias (images) ─────────────────────────────────── */
const TOTAL = 12;
let mediaItems = [];
function makeItem(id) {
  return {
    id,
    filename: "f" + id + ".png",
    kind: "image", ext: ".png", size: 1000 + id,
    created_at: "2025-01-02T03:00:00Z", subfolder: "s",
    thumb_available: true, favorite: false,
  };
}
function resetItems() {
  mediaItems = [];
  for (let i = 1; i <= TOTAL; i++) mediaItems.push(makeItem(i));
}
resetItems();

function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
/* Journal des requêtes (méthode + URL + body) : sert aux contrôles négatifs. */
const requests = [];
globalThis.fetch = async (url, opts) => {
  url = String(url);
  const method = String((opts && opts.method) || "GET").toUpperCase();
  requests.push({ method, url, body: opts && opts.body ? opts.body : null });
  if (url.indexOf("/api/media?") !== -1) {
    const u = new URL(url, "http://localhost");
    const page = parseInt(u.searchParams.get("page"), 10) || 1;
    const limit = parseInt(u.searchParams.get("limit"), 10) || 60;
    const start = (page - 1) * limit;
    return makeRes(200, {
      items: mediaItems.slice(start, start + limit),
      total: mediaItems.length,
      total_all: mediaItems.length,
      page, limit,
    });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [{ subfolder: "s", count: TOTAL }], total: TOTAL });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [{ ext: ".png", count: TOTAL }], total: TOTAL });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  if (/\/api\/media\/\d+\/metadata/.test(url)) {
    const id = parseInt(url.match(/\/api\/media\/(\d+)\/metadata/)[1], 10);
    const it = makeItem(id);
    return makeRes(200, { id, filename: it.filename, kind: "image", ext: ".png", size: it.size, subfolder: "s" });
  }
  if (/\/api\/media\/\d+\/purge$/.test(url)) return makeRes(200, { purged: 1 });
  if (/\/api\/media\/\d+$/.test(url)) {
    if (method === "DELETE") {
      const id = parseInt(url.match(/\/api\/media\/(\d+)$/)[1], 10);
      mediaItems = mediaItems.filter((m) => m.id !== id);
      return makeRes(200, { trashed: 1 });
    }
    return makeRes(200, {});
  }
  if (/\/api\/media\/(delete|purge)$/.test(url)) {
    const body = opts && opts.body ? JSON.parse(opts.body) : { ids: [] };
    const ids = body.ids || [];
    mediaItems = mediaItems.filter((m) => ids.indexOf(m.id) === -1);
    return makeRes(200, { trashed: ids.length, purged: ids.length, skipped: [] });
  }
  if (/\/api\/media\/\d+\/favorite$/.test(url)) {
    const id = parseInt(url.match(/\/api\/media\/(\d+)\/favorite/)[1], 10);
    const it = mediaItems.filter((m) => m.id === id)[0];
    // Le serveur APPLIQUE la valeur demandée (`{ favorite: bool }`) : un toggle
    // aveugle du mock démentait l'état optimiste déjà posé par l'hôte.
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    if (it) it.favorite = (typeof body.favorite === 'boolean') ? body.favorite : !it.favorite;
    return makeRes(200, { favorite: it ? it.favorite : false });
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
/* ── Espion sur HolafViewport.create : on enregistre les OPTIONS par vue ──── */
const realViewport = window.HolafViewport;
const vpCalls = [];
window.HolafViewport = {
  version: realViewport.version,
  create(container, opts) {
    vpCalls.push({ container, opts });
    return realViewport.create(container, opts);
  },
};
const lastVpCall = () => vpCalls[vpCalls.length - 1];

await import("./app-gallery.js");

const AppGallery = window.AppGallery;
const state = AppGallery.state;
let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) {
  ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}
const settle = async (times = 12) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const byId = (id) => window.document.getElementById(id);
const zoomView = () => byId("gallery-zoom-view");
const surface = () => window.document.querySelector(".holaf-grid-surface");
const cellEl = (i) => window.document.querySelector('.holaf-grid-surface [data-holaf-index="' + i + '"]');
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
const dbl = (el) => el.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
const keyDown = (el, k, mods = {}) => el.dispatchEvent(new window.KeyboardEvent("keydown", {
  key: k, bubbles: true, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta, altKey: !!mods.alt,
  shiftKey: !!mods.shift, repeat: !!mods.repeat,
}));
const overlayCount = () => window.document.querySelectorAll(".holaf-lightbox-overlay").length;
const visibleOverlays = () => Array.from(window.document.querySelectorAll(".holaf-lightbox-overlay"))
  .filter((o) => o.style.display !== "none").length;
const reqsSince = (mark) => requests.slice(mark);
const mark = () => requests.length;

/* ── Espion sur le panneau d'infos (show/clear) ──────────────────────────── */
const paneCalls = { show: [], clear: 0 };
function spyInfoPane() {
  const pane = state.infoPane;
  const origShow = pane.show.bind(pane);
  pane.show = function (item) { paneCalls.show.push(item && item.id); return origShow(item); };
  const origClear = pane.clear.bind(pane);
  pane.clear = function () { paneCalls.clear += 1; return origClear(); };
}
const paneReset = () => { paneCalls.show.length = 0; paneCalls.clear = 0; };
const lastPaneShow = () => paneCalls.show[paneCalls.show.length - 1];

/* ── Sonde de structure (CSS/HTML) ───────────────────────────────────────── */
const cssNoComments = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
const zoomRule = (cssNoComments.match(/\.gallery-zoom-view\s*\{([^{}]*)\}/) || [])[1] || "";

/* ══ 1. Double-clic tuile → vue zoom dans la colonne centrale ═════════════ */
console.log("1. Affichage grand : conteneur fourni dans la colonne centrale");
AppGallery.start();
await settle();
spyInfoPane();
eq(TOTAL, state.collection.total, "prérequis : 12 médias chargés");
st = 123; // défilement de la grille avant l'ouverture
state.grid.render(true);
await settle();

ok(!!zoomView(), "#gallery-zoom-view présent dans le DOM");
dbl(cellEl(1));
await settle(16);
ok(state.lightbox.isOpen(), "visionneuse ouverte au double-clic");
eq(state.lightbox.mode(), "zoom", "mode 'zoom' (affichage grand)");
eq(overlayCount(), 0, "M1 : AUCUN overlay modal (.holaf-lightbox-overlay) pour la vue zoom");
{
  const zv = zoomView();
  ok(zv.style.display !== "none", "la vue zoom est visible");
  const img = zv.querySelector("img.gallery-lightbox-img");
  ok(!!img, "l'image est rendue DANS #gallery-zoom-view (conteneur fourni)");
  eq(img.getAttribute("src"), "/api/media/2/download", "URL de l'image = download de l'item 2");
  // M4 : conteneur dans la colonne centrale (HTML) et calque ABSOLU (CSS).
  ok(/position\s*:\s*absolute\s*;/.test(zoomRule), "M4 : la vue zoom est en position:absolute");
  ok(!/position\s*:\s*fixed/.test(zoomRule), "M4 : jamais position:fixed");
  ok(/inset\s*:\s*0\s*;/.test(zoomRule), "la vue zoom couvre la colonne (inset:0)");
  ok(/background-color\s*:\s*var\(--bg-body\)/.test(zoomRule), "calque OPAQUE au-dessus de la grille");
  const iGrid = INDEX_HTML.indexOf('id="gallery-grid"');
  const iZoom = INDEX_HTML.indexOf('id="gallery-zoom-view"');
  const iSide = INDEX_HTML.indexOf('id="gallery-side"');
  ok(iGrid < iZoom && iZoom < iSide,
    "M4 : #gallery-zoom-view est dans la colonne centrale (après la grille, avant le panneau d'infos)");
}
// M5 : la grille n'est NI masquée NI recréée ; son défilement est conservé.
{
  ok(gridEl.style.display !== "none", "M5 : #gallery-grid n'est jamais masqué (calque, pas d'écran)");
  ok(!gridEl.classList.contains("hidden"), "M5 : #gallery-grid ne porte pas .hidden");
  eq(gridEl.scrollTop, 123, "M5 : défilement de la grille conservé");
  ok(!!cellEl(1), "les cellules de la grille restent dans le DOM (pool conservé)");
}

/* ══ 2. Plein écran : double-clic sur l'image zoomée + bouton ⛶ ══════════ */
console.log("2. Plein écran depuis la vue zoom (image et bouton ⛶)");
{
  const img = zoomView().querySelector("img.gallery-lightbox-img");
  dbl(img);
  await settle(16);
  eq(state.lightbox.mode(), "fullscreen", "M3 : double-clic sur l'IMAGE zoomée → plein écran");
  ok(visibleOverlays() === 1, "le plein écran est l'overlay VISIBLE de la brique");
  const ov = window.document.querySelector(".holaf-lightbox-overlay");
  ok(!!ov.querySelector("img.gallery-lightbox-img"), "l'image est rendue dans l'overlay plein écran");
  // Retour à la vue zoom (Échap = back()) — traité au § 3.
  keyDown(window.document.body, "Escape");
  await settle(10);
  eq(state.lightbox.mode(), "zoom", "Échap depuis le plein écran → retour à la vue zoom (back)");
  eq(visibleOverlays(), 0, "l'overlay plein écran est masqué (la vue zoom reprend la main)");
  // Bouton hôte ⛶ de la vue zoom → plein écran.
  click(zoomView().querySelector("#gallery-zoom-fullscreen"));
  await settle(16);
  eq(state.lightbox.mode(), "fullscreen", "M3 : le bouton ⛶ ouvre le plein écran");
  ok(visibleOverlays() === 1, "overlay plein écran visible après le bouton ⛶");
}

/* ══ 3. Échap / fermeture : back() (jamais close()) puis vue cachée ════════ */
console.log("3. Échap : plein écran → zoom → grille ; ✕ ferme et cache la vue");
{
  // (a) Échap depuis le plein écran : la vue zoom reste ouverte (M19).
  keyDown(window.document.body, "Escape");
  await settle(10);
  ok(state.lightbox.isOpen(), "M19 : après Échap, la visionneuse est TOUJOURS ouverte");
  eq(state.lightbox.mode(), "zoom", "M19 : Échap = back() (fullscreen → zoom), pas close()");
  // (b) Échap depuis la vue zoom : retour à la grille.
  keyDown(window.document.body, "Escape");
  await settle(10);
  eq(state.lightbox.isOpen(), false, "Échap depuis la vue zoom → grille (visionneuse fermée)");
  eq(zoomView().style.display, "none", "la vue zoom est cachée (display:none)");
  // (c) Réouverture puis fermeture par le bouton ✕.
  dbl(cellEl(0));
  await settle(16);
  eq(state.lightbox.mode(), "zoom", "prérequis : vue zoom rouverte");
  click(zoomView().querySelector("#gallery-zoom-close"));
  await settle(10);
  eq(state.lightbox.isOpen(), false, "le bouton ✕ ferme la vue zoom");
  eq(zoomView().style.display, "none", "la vue zoom est cachée après ✕");
  eq(visibleOverlays(), 0, "aucun overlay visible après ✕");
}

/* ══ 4. viewportOptions (fonction) : doubleClickZoom par vue ══════════════ */
console.log("4. viewportOptions : doubleClickZoom désactivé en zoom, activé en plein écran");
{
  vpCalls.length = 0;
  dbl(cellEl(0));
  await settle(16);
  eq(state.lightbox.mode(), "zoom", "prérequis : vue zoom ouverte");
  const vpZoom = lastVpCall();
  ok(!!vpZoom, "un viewport HolafViewport a été créé pour la vue zoom");
  eq(vpZoom.container, zoomView(), "le viewport de la vue zoom vit dans #gallery-zoom-view");
  eq(vpZoom.opts.doubleClickZoom, false, "M2 : doubleClickZoom DÉSACTIVÉ dans la vue zoom");
  eq(vpZoom.opts.maxZoom, 30, "maxZoom = 30 (parité pack)");
  eq(vpZoom.opts.minZoom, "fit", "minZoom = 'fit' (parité pack)");
  ok(Math.abs(vpZoom.opts.zoomFactor - 1.1) < 1e-9, "zoomFactor = 1.1");
  eq(vpZoom.opts.panClamp, true, "panClamp actif");
  // Plein écran : le double-clic zoome (aucun ondblclick hôte dans l'overlay).
  click(zoomView().querySelector("#gallery-zoom-fullscreen"));
  await settle(16);
  eq(state.lightbox.mode(), "fullscreen", "prérequis : plein écran ouvert");
  const vpFs = lastVpCall();
  ok(!!vpFs && vpFs.container !== zoomView(), "le viewport du plein écran vit dans l'overlay de la brique");
  eq(vpFs.opts.doubleClickZoom, true, "M2 : doubleClickZoom ACTIVÉ dans le plein écran");
  // Fermeture complète.
  keyDown(window.document.body, "Escape");
  await settle(6);
  keyDown(window.document.body, "Escape");
  await settle(6);
  eq(state.lightbox.isOpen(), false, "prérequis : visionneuse refermée");
}

/* ══ 5. Clavier de la GRILLE : Entrée → zoom, Ctrl+Entrée → plein écran ══ */
console.log("5. Clavier grille : Entrée (zoom) et Ctrl/⌘+Entrée (plein écran)");
{
  state.grid.selection.clear();
  state.grid.selection.setAnchor(4); // curseur clavier sur l'index 4 (id 5)
  await settle();
  keyDown(window.document.body, "Enter");
  await settle(16);
  ok(state.lightbox.isOpen(), "M6 : Entrée dans la grille ouvre la visionneuse");
  eq(state.lightbox.mode(), "zoom", "M6 : Entrée → vue zoom (affichage grand)");
  eq(state.lightboxItem && state.lightboxItem.id, 5,
    "Entrée ouvre l'item du CURSEUR clavier (grid.selection.anchor())");
  ok(!!zoomView().querySelector("img.gallery-lightbox-img"), "l'image est dans la vue zoom");
  eq(visibleOverlays(), 0, "aucun overlay modal visible");
  keyDown(window.document.body, "Escape");
  await settle(10);
  eq(state.lightbox.isOpen(), false, "prérequis : retour à la grille");

  // Ctrl+Entrée → plein écran direct.
  state.grid.selection.setAnchor(2);
  await settle();
  keyDown(window.document.body, "Enter", { ctrl: true });
  await settle(16);
  ok(state.lightbox.isOpen(), "M7 : Ctrl+Entrée dans la grille ouvre la visionneuse");
  eq(state.lightbox.mode(), "fullscreen", "M7 : Ctrl+Entrée → PLEIN ÉCRAN");
  ok(visibleOverlays() === 1, "le plein écran est l'overlay par défaut de la brique");
  eq(state.lightboxItem && state.lightboxItem.id, 3, "Ctrl+Entrée ouvre l'item du curseur (index 2 → id 3)");
  // ⌘+Entrée (mac) : même chemin.
  keyDown(window.document.body, "Escape");
  await settle(10);
  state.grid.selection.setAnchor(1);
  await settle();
  keyDown(window.document.body, "Enter", { meta: true });
  await settle(16);
  eq(state.lightbox.mode(), "fullscreen", "⌘+Entrée → plein écran");
  eq(state.lightboxItem && state.lightboxItem.id, 2, "⌘+Entrée : item du curseur");
  // Nettoyage.
  state.lightbox.close();
  await settle(6);
  eq(state.lightbox.isOpen(), false, "prérequis : visionneuse refermée");

  // DÉFENSE EN PROFONDEUR : le CONTRAT de la brique HolafGrid — quand elle
  // consomme elle-même Entrée, elle émet `onActivate(item, index, 'activate')`.
  // galleryOnActivate doit l'accepter (sinon l'activation clavier resterait
  // muette sur ce chemin). On reproduit exactement ce que fait la brique :
  // flèche (pose du curseur) puis Entrée via `grid.selection.handleKey`.
  state.grid.selection.handleKey(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await settle(4);
  state.grid.selection.handleKey(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle(16);
  ok(state.lightbox.isOpen(), "M6 : kind 'activate' accepté → la visionneuse s'ouvre");
  eq(state.lightbox.mode(), "zoom", "M6 : kind 'activate' → vue zoom (affichage grand)");
  eq(state.lightboxItem && state.lightboxItem.id, 2,
    "kind 'activate' : ouvre l'item sous le curseur clavier de la grille");
  state.lightbox.close();
  await settle(6);
  eq(state.lightbox.isOpen(), false, "prérequis : visionneuse refermée (2)");
  // Entrée dans un CHAMP de saisie : rien (le champ garde son clavier).
  const mk = mark();
  keyDown(byId("gallery-search"), "Enter");
  await settle(6);
  eq(state.lightbox.isOpen(), false, "[négatif] Entrée dans #gallery-search → aucune ouverture");
  eq(reqsSince(mk).length, 0, "[négatif] Entrée dans un champ → aucune requête");
}

/* ══ 6. Panneau d'infos : suit l'image affichée, revient sur la sélection ═ */
console.log("6. Panneau d'infos : suit l'image, restauré sur la sélection à la fermeture");
{
  state.grid.selection.clear();
  await settle();
  state.grid.selection.set([3]); // sélection : id 3
  await settle();
  eq(lastPaneShow(), 3, "prérequis : le panneau montre le média sélectionné (id 3)");

  paneReset();
  state.grid.selection.set([3]);
  await settle();
  paneReset();
  state.grid.selection.setAnchor(0);
  await settle();
  keyDown(window.document.body, "Enter");
  await settle(16);
  eq(state.lightbox.mode(), "zoom", "prérequis : vue zoom ouverte sur l'item 1");
  eq(lastPaneShow(), 1, "ouverture : le panneau montre l'image AFFICHÉE (id 1)");
  await state.lightbox.navigate(1);
  await settle(10);
  eq(state.lightboxItem && state.lightboxItem.id, 2, "prérequis : navigation vers l'image suivante");
  eq(lastPaneShow(), 2, "navigation : le panneau SUIT l'image affichée (id 2)");
  await state.lightbox.navigate(-1);
  await settle(10);
  eq(lastPaneShow(), 1, "navigation arrière : le panneau revient sur l'image affichée (id 1)");
  // Fermeture : le panneau revient sur la SÉLECTION de la grille (id 3).
  keyDown(window.document.body, "Escape");
  await settle(12);
  eq(state.lightbox.isOpen(), false, "prérequis : visionneuse fermée");
  eq(lastPaneShow(), 3, "M20 : à la fermeture, le panneau est restauré sur la SÉLECTION (id 3)");
  ok(byId("gallery-info").textContent.indexOf("f3.png") !== -1,
    "le panneau affiche bien la fiche du média sélectionné");
  // Sans sélection unique → état « sélectionnez un média ».
  state.grid.selection.clear();
  await settle();
  paneReset();
  dbl(cellEl(0));
  await settle(16);
  eq(lastPaneShow(), 1, "prérequis : image 1 affichée");
  keyDown(window.document.body, "Escape");
  await settle(12);
  ok(paneCalls.clear >= 1, "M20 : sans sélection, la fermeture remet le panneau à l'état vide");
}

/* ══ 7. Suppr en GRILLE : sélection, garde champ, Maj+Suppr ═══════════════ */
console.log("7. Suppr en grille : sélection confirmée, aucun appel sans sélection");
{
  // (a) SANS sélection → aucune requête, aucune confirmation.
  state.grid.selection.clear();
  await settle();
  confirmCalls = [];
  let mk = mark();
  keyDown(window.document.body, "Delete");
  await settle(10);
  eq(reqsSince(mk).length, 0, "M8 : Suppr sans sélection → AUCUNE requête");
  eq(confirmCalls.length, 0, "M8 : Suppr sans sélection → aucune confirmation demandée");

  // (b) AVEC sélection → DEUX demandes de confirmation ? Non : 1 seule, et une
  //     requête de mise à la corbeille (POST /api/media/delete { ids }).
  state.grid.selection.set([2, 3]);
  await settle();
  confirmCalls = [];
  mk = mark();
  keyDown(window.document.body, "Delete");
  await settle(14);
  eq(confirmCalls.length, 1, "M8 : Suppr en grille → confirmation demandée une fois");
  const delReqs = reqsSince(mk).filter((r) => /\/api\/media\/delete$/.test(r.url));
  eq(delReqs.length, 1, "M8 : Suppr en grille → UNE requête de mise à la corbeille");
  eq(delReqs[0].method, "POST", "corbeille groupée = POST /api/media/delete");
  const payload = JSON.parse(delReqs[0].body);
  ok(payload.ids.indexOf(2) !== -1 && payload.ids.indexOf(3) !== -1, "payload = ids de la SÉLECTION");
  ok(reqsSince(mk).every((r) => !/\/api\/media\/\d+$/.test(r.url)),
    "aucune suppression unitaire (la cible est la SÉLECTION)");
  ok(reqsSince(mk).every((r) => !/\/purge$/.test(r.url)), "aucune purge pour un Suppr simple");

  // (c) AUTO-RÉPÉTITION → aucun appel.
  mediaItems = [];
  for (let i = 1; i <= TOTAL; i++) mediaItems.push(makeItem(i));
  await AppGallery.reload();
  await settle();
  state.grid.selection.set([1]);
  await settle();
  confirmCalls = [];
  mk = mark();
  keyDown(window.document.body, "Delete", { repeat: true });
  await settle(10);
  eq(reqsSince(mk).length, 0, "touche maintenue (repeat) → aucune requête");
  eq(confirmCalls.length, 0, "touche maintenue (repeat) → aucune confirmation");

  // (d) CHAMP DE SAISIE focalisé → aucun appel.
  mk = mark();
  keyDown(byId("gallery-search"), "Delete");
  await settle(10);
  eq(reqsSince(mk).length, 0, "M11 : Suppr depuis #gallery-search → aucune requête");

  // (e) CASE À COCHER focalisée → aucun appel (garde STRICT).
  const check = cellEl(0).querySelector("input.gallery-cell-check");
  ok(!!check, "prérequis : une case à cocher de tuile est présente");
  confirmCalls = [];
  mk = mark();
  keyDown(check, "Delete");
  await settle(10);
  eq(reqsSince(mk).length, 0, "M11 : Suppr depuis une CASE À COCHER focalisée → aucune requête");
  eq(confirmCalls.length, 0, "M11 : aucune confirmation demandée depuis une case à cocher");

  // (f) Maj+Suppr → PURGE de la sélection (jamais une suppression douce).
  confirmCalls = [];
  mk = mark();
  keyDown(window.document.body, "Delete", { shift: true });
  await settle(14);
  eq(confirmCalls.length, 1, "Maj+Suppr → confirmation unique");
  const purgeReqs = reqsSince(mk).filter((r) => /\/api\/media\/purge$/.test(r.url));
  eq(purgeReqs.length, 1, "M10 : Maj+Suppr en grille → POST /api/media/purge");
  ok(reqsSince(mk).every((r) => !/\/api\/media\/delete$/.test(r.url)),
    "M10 : Maj+Suppr n'emprunte PAS la route de suppression douce");
  ok(reqsSince(mk).every((r) => !/\/api\/media\/\d+$/.test(r.url)),
    "M10 : Maj+Suppr n'emprunte pas la route unitaire /media/<id>");
}

/* ══ 8. Suppr / Maj+Suppr dans la vue ZOOM ════════════════════════════════ */
console.log("8. Suppr en vue zoom : confirmation demandée ; Maj+Suppr = purge");
{
  mediaItems = [];
  for (let i = 1; i <= TOTAL; i++) mediaItems.push(makeItem(i));
  await AppGallery.reload();
  await settle();
  state.grid.selection.clear();
  await settle();

  // (a) Suppr en zoom → CONFIRMATION puis DELETE de l'item affiché.
  state.grid.selection.setAnchor(1);
  await settle();
  keyDown(window.document.body, "Enter");
  await settle(16);
  eq(state.lightbox.mode(), "zoom", "prérequis : vue zoom ouverte sur l'item 2");
  const shown = state.lightboxItem;
  eq(shown && shown.id, 2, "prérequis : item affiché = id 2");
  confirmCalls = [];
  let mk = mark();
  keyDown(window.document.body, "Delete");
  await settle(20);
  eq(confirmCalls.length, 1, "M9 : Suppr en vue zoom → confirmation demandée");
  const direct = reqsSince(mk).filter((r) => r.method === "DELETE" && /\/api\/media\/2$/.test(r.url));
  eq(direct.length, 1, "DELETE de l'item AFFICHÉ (et non de la sélection)");
  ok(state.lightbox.isOpen(), "la visionneuse reste ouverte après suppression (il reste des médias)");
  ok(reqsSince(mk).every((r) => !/\/purge$/.test(r.url)), "Suppr simple : aucune purge");

  // (b) Refus de la confirmation → AUCUN appel.
  confirmAnswer = false;
  mk = mark();
  keyDown(window.document.body, "Delete");
  await settle(16);
  eq(reqsSince(mk).filter((r) => r.method === "DELETE").length, 0,
    "confirmation refusée → aucune suppression");
  ok(state.lightbox.isOpen(), "confirmation refusée → visionneuse toujours ouverte");
  confirmAnswer = true;

  // (c) Maj+Suppr en zoom → PURGE de l'item affiché (jamais la suppression douce).
  const cur = state.lightboxItem;
  ok(!!cur, "prérequis : un item est affiché");
  confirmCalls = [];
  mk = mark();
  keyDown(window.document.body, "Delete", { shift: true });
  await settle(20);
  ok(confirmCalls.length >= 1, "Maj+Suppr en zoom → confirmation demandée");
  const purgeReqs = reqsSince(mk).filter((r) => /\/api\/media\/\d+\/purge$/.test(r.url));
  eq(purgeReqs.length, 1, "M10 : Maj+Suppr en zoom → DELETE /api/media/<id>/purge");
  eq(purgeReqs[0].method, "DELETE", "purge unitaire = DELETE");
  ok(purgeReqs[0].url.indexOf("/api/media/" + cur.id + "/purge") !== -1, "purge de l'item AFFICHÉ");
  ok(reqsSince(mk).every((r) => !(r.method === "DELETE" && /\/api\/media\/\d+$/.test(r.url))),
    "M10 : Maj+Suppr n'emprunte PAS la route de suppression douce (/media/<id>)");
  ok(reqsSince(mk).every((r) => !/\/api\/media\/delete$/.test(r.url)),
    "M10 : Maj+Suppr n'emprunte pas la corbeille groupée");
  if (state.lightbox.isOpen()) state.lightbox.close();
  await settle(6);
}

/* ══ 9. Aucune brique vendorée modifiée (rappel structurel) ══════════════ */
console.log("9. La vue zoom ne touche à aucune brique (HTML/CSS seulement)");
{
  // Le conteneur fourni est déclaré dans index.html et stylé par app.css :
  // aucune règle .gallery-zoom-* ne vit dans une brique vendorée.
  ok(INDEX_HTML.indexOf('id="gallery-zoom-view"') !== -1, "#gallery-zoom-view déclaré par l'hôte");
  ok(/\.gallery-zoom-view\s*\{/.test(cssNoComments), "règle CSS hôte .gallery-zoom-view");
  ok(/\.gallery-zoom-btn\s*\{/.test(cssNoComments), "règle CSS hôte .gallery-zoom-btn");
  ok(/\.gallery-zoom-btn--close\s*\{/.test(cssNoComments)
    && /\.gallery-zoom-btn--fullscreen\s*\{/.test(cssNoComments),
    "positions des boutons hôte (✕ / ⛶) dans app.css");
}

/* ══ 10. Badges de TUILE (phase 3) : 🔍 grand, ⛶ plein écran, ⭐ ══════════ */
console.log("10. Badges de tuile : 🔍 (zoom), ⛶ (plein écran), ⭐ + 4 actions de survol");
{
  // Point de départ propre : liste complète, aucune sélection, visionneuse fermée.
  mediaItems = [];
  for (let i = 1; i <= TOTAL; i++) mediaItems.push(makeItem(i));
  await AppGallery.reload();
  await settle();
  state.grid.selection.clear();
  await settle();
  if (state.lightbox.isOpen()) state.lightbox.close();
  await settle(6);

  const cell = cellEl(1);
  ok(!!cell, "prérequis : cellule 1 présente dans la grille");

  // (a) STRUCTURE : les trois badges vivent dans la pile .gallery-cell-badges.
  const pile = cell.querySelector(".gallery-cell-badges");
  ok(!!pile, "pile de badges .gallery-cell-badges présente dans la tuile");
  const openBtn = pile.querySelector('[data-holaf-action="zoom"]');
  ok(!!openBtn, 'M12 : badge 🔍 [data-holaf-action="zoom"] présent dans la pile');
  ok(openBtn.classList.contains("gallery-cell-open"), "le badge 🔍 porte la classe .gallery-cell-open");
  eq(openBtn.textContent, "🔍", "le badge 🔍 affiche la loupe");
  ok(/Afficher en grand/.test(openBtn.title), "infobulle du 🔍 = « Afficher en grand … »");
  ok(/Entrée/.test(openBtn.title), "infobulle du 🔍 : rappelle le raccourci Entrée");
  const fsBtn = pile.querySelector('[data-holaf-action="fullscreen"]');
  ok(!!fsBtn, 'M13 : badge ⛶ [data-holaf-action="fullscreen"] présent dans la pile');
  ok(fsBtn.classList.contains("gallery-cell-fullscreen"),
    "le badge ⛶ porte la classe .gallery-cell-fullscreen");
  eq(fsBtn.textContent, "⛶", "le badge ⛶ affiche bien l'icône plein écran");
  eq(fsBtn.title, "Plein écran", "infobulle du ⛶ = « Plein écran »");
  const favBtn = pile.querySelector('[data-holaf-action="favorite"]');
  ok(!!favBtn && favBtn.classList.contains("gallery-cell-fav"),
    "⭐ favori DÉPLACÉ dans la pile (spécificité web conservée)");
  eq(pile.children.length, 3, "la pile contient EXACTEMENT 3 badges (🔍, ⛶, ⭐)");
  ok(cell.querySelectorAll('[data-holaf-action="edit"]').length === 0
    && !cell.querySelector(".gallery-cell-open--edit"),
    "DÉCISION : aucun badge ✎ d'édition sur la tuile (l'action vit dans le panneau d'infos)");
  // Les 4 actions de SURVOL + le badge de TYPE + la case à cocher sont intacts.
  const bar = cell.querySelector(".gallery-cell-actions");
  ok(!!bar, "barre d'actions au survol toujours présente");
  for (const a of ["download", "delete", "restore", "purge"]) {
    ok(!!bar.querySelector('[data-holaf-action="' + a + '"]'),
      "M15 : action de survol conservée : " + a);
  }
  eq(bar.querySelectorAll("[data-holaf-action]").length, 4,
    "M15 : la barre d'actions contient EXACTEMENT 4 boutons (⤓ 🗑 ♻ ✖)");
  ok(!!cell.querySelector(".gallery-cell-badge"), "badge de TYPE conservé (bas-gauche)");
  ok(!!cell.querySelector("input.gallery-cell-check"), "case à cocher de sélection conservée");
  ok(!!cell.querySelector(".gallery-cell-trash"), "marqueur corbeille conservé");
  // CSS : pile en COLONNE dans le coin bas-droite, badges stylés par l'hôte.
  {
    const pileRule = (cssNoComments.match(/\.gallery-cell-badges\s*\{([^{}]*)\}/) || [])[1] || "";
    ok(pileRule.length > 0, "règle CSS hôte .gallery-cell-badges trouvée");
    ok(/position\s*:\s*absolute\s*;/.test(pileRule), "la pile est posée en absolu dans la tuile");
    ok(/flex-direction\s*:\s*column\s*;/.test(pileRule), "la pile empile les badges en COLONNE");
    ok(/\bbottom\s*:\s*\d+px/.test(pileRule) && /\bright\s*:\s*\d+px/.test(pileRule),
      "la pile vit dans le coin BAS-DROITE (aucun chevauchement avec case/badge/actions)");
    ok(/\.gallery-cell-open\s*[,{]/.test(cssNoComments),
      "règle CSS hôte du badge 🔍 (.gallery-cell-open)");
    ok(/\.gallery-cell-fullscreen\s*[,{]/.test(cssNoComments),
      "règle CSS hôte du badge ⛶ (.gallery-cell-fullscreen)");
  }

  // (b) CLIC 🔍 → VUE ZOOM, sélection d'une AUTRE tuile INTACTE (M14).
  state.grid.selection.set([3]); // une autre tuile (id 3)
  await settle();
  const selBefore = state.selectionIds.slice().sort();
  let mk = mark();
  click(cellEl(1).querySelector('[data-holaf-action="zoom"]'));
  await settle(16);
  ok(state.lightbox.isOpen(), "M12 : le clic 🔍 ouvre la visionneuse");
  eq(state.lightbox.mode(), "zoom", "le clic 🔍 ouvre la VUE ZOOM (affichage grand)");
  eq(state.lightboxItem && state.lightboxItem.id, 2, "le clic 🔍 ouvre le média de la TUILE cliquée (id 2)");
  eq(visibleOverlays(), 0, "aucun overlay modal visible : la vue zoom vit dans la colonne centrale");
  ok(!!zoomView().querySelector("img.gallery-lightbox-img"), "l'image est rendue dans #gallery-zoom-view");
  eq(JSON.stringify(state.selectionIds.slice().sort()), JSON.stringify(selBefore),
    "M14 : le clic sur un badge ne change PAS la sélection");
  ok(reqsSince(mk).every((r) => !/\/api\/media\/delete$/.test(r.url))
    && reqsSince(mk).every((r) => !(r.method === "DELETE")),
    "[négatif] clic 🔍 → aucune requête de suppression");
  keyDown(window.document.body, "Escape");
  await settle(10);
  eq(state.lightbox.isOpen(), false, "prérequis : Échap referme la vue zoom");
  eq(JSON.stringify(state.selectionIds.slice().sort()), JSON.stringify(selBefore),
    "[négatif] la sélection survit à l'ouverture/fermeture de la vue zoom");

  // (c) CLIC ⛶ → PLEIN ÉCRAN (overlay de la brique), sélection INTACTE.
  mk = mark();
  click(cellEl(0).querySelector('[data-holaf-action="fullscreen"]'));
  await settle(16);
  ok(state.lightbox.isOpen(), "M13 : le clic ⛶ ouvre la visionneuse");
  eq(state.lightbox.mode(), "fullscreen", "le clic ⛶ ouvre le PLEIN ÉCRAN");
  eq(visibleOverlays(), 1, "le plein écran est l'overlay VISIBLE de la brique");
  eq(state.lightboxItem && state.lightboxItem.id, 1, "le clic ⛶ ouvre le média de la TUILE cliquée (id 1)");
  eq(JSON.stringify(state.selectionIds.slice().sort()), JSON.stringify(selBefore),
    "M14 : le clic ⛶ ne change PAS la sélection");
  ok(reqsSince(mk).every((r) => !(r.method === "DELETE")), "[négatif] clic ⛶ → aucune suppression");
  keyDown(window.document.body, "Escape");
  await settle(10);
  eq(state.lightbox.isOpen(), false, "prérequis : Échap referme le plein écran");
  eq(visibleOverlays(), 0, "plus aucun overlay visible après Échap");

  // (d) ⭐ FAVORI (déplacé dans la pile) : toujours fonctionnel, sans ouvrir la
  //     visionneuse ni toucher la sélection.
  {
    mk = mark();
    const star = cellEl(0).querySelector('.gallery-cell-badges [data-holaf-action="favorite"]');
    ok(!!star, "prérequis : étoile de favori dans la pile");
    ok(star.textContent === "☆", "prérequis : item 0 non favori");
    click(star);
    await settle(12);
    eq(cellEl(0).querySelector(".gallery-cell-fav").textContent, "★",
      "le clic ⭐ bascule bien l'étoile (action de la pile fonctionnelle)");
    ok(reqsSince(mk).some((r) => r.method === "POST" && /\/api\/media\/1\/favorite$/.test(r.url)),
      "⭐ → POST /api/media/<id>/favorite");
    ok(!state.lightbox.isOpen(), "[négatif] clic ⭐ → visionneuse NON ouverte");
    eq(JSON.stringify(state.selectionIds.slice().sort()), JSON.stringify(selBefore),
      "[négatif] clic ⭐ → sélection inchangée");
    click(cellEl(0).querySelector(".gallery-cell-fav")); // remise à l'état initial
    await settle(12);
    eq(cellEl(0).querySelector(".gallery-cell-fav").textContent, "☆", "étoile revenue à vide");
  }

  // (e) ⤓ TÉLÉCHARGEMENT : l'action de survol part toujours (URL d'export).
  {
    state.lastDownload = null;
    const dl = cellEl(0).querySelector('.gallery-cell-actions [data-holaf-action="download"]');
    ok(!!dl, "prérequis : bouton ⤓ présent");
    click(dl);
    await settle(6);
    ok(!!state.lastDownload, "le clic ⤓ déclenche bien un téléchargement (state.lastDownload)");
    ok(String(state.lastDownload).indexOf("/api/media/1/") !== -1,
      "l'URL téléchargée vise le média de la tuile (id 1)");
    ok(!state.lightbox.isOpen(), "[négatif] clic ⤓ → visionneuse non ouverte");
  }

  // (f) 🗑 CORBEILLE : l'action de survol supprime toujours le média (DELETE).
  {
    mk = mark();
    const del = cellEl(0).querySelector('.gallery-cell-actions [data-holaf-action="delete"]');
    ok(!!del, "prérequis : bouton 🗑 présent");
    click(del);
    await settle(20);
    ok(reqsSince(mk).some((r) => r.method === "DELETE" && /\/api\/media\/1$/.test(r.url)),
      "le clic 🗑 envoie bien DELETE /api/media/<id>");
    ok(reqsSince(mk).every((r) => !/\/purge$/.test(r.url)), "[négatif] corbeille ≠ purge");
  }

  // (g) actionId INCONNU : ignoré en silence (aucune erreur, aucun effet).
  {
    mediaItems = [];
    for (let i = 1; i <= TOTAL; i++) mediaItems.push(makeItem(i));
    await AppGallery.reload();
    await settle();
    if (state.lightbox.isOpen()) state.lightbox.close();
    await settle(6);
    state.grid.selection.set([2]);
    await settle();
    const sel = state.selectionIds.slice().sort();
    const ghost = window.document.createElement("button");
    ghost.type = "button";
    ghost.setAttribute("data-holaf-action", "action-inconnue");
    cellEl(0).appendChild(ghost);
    const errors = [];
    const origErr = console.error;
    console.error = (...args) => { errors.push(args.join(" ")); };
    mk = mark();
    try {
      click(ghost);
      await settle(10);
    } finally {
      console.error = origErr;
      ghost.remove();
    }
    eq(errors.length, 0, "M14 : un actionId inconnu ne lève AUCUNE erreur (aucun console.error)");
    eq(reqsSince(mk).length, 0, "[négatif] actionId inconnu → aucune requête");
    ok(!state.lightbox.isOpen(), "[négatif] actionId inconnu → visionneuse non ouverte");
    eq(JSON.stringify(state.selectionIds.slice().sort()), JSON.stringify(sel),
      "[négatif] actionId inconnu → sélection inchangée");
  }
}

/* ══ 11. Bouton ⤓ de la vue zoom : le libellé DIT ce que le clic fait ══════ */
console.log("11. Bouton ⤓ de la vue zoom : libellé honnête (dialogue de format pour une image)");
{
  const zoomDl = () => window.document.getElementById("gallery-zoom-download");
  ok(!!zoomDl(), "prérequis : bouton ⤓ présent dans la vue zoom");
  // Une IMAGE : le format se choisit dans la modale → les points de suspension
  // l'annoncent (parité avec « Exporter » de la galerie ComfyUI).
  ok(AppGallery.saveOpensFormatDialog(mediaItems[0]),
    "prérequis : le média affiché est une image (dialogue de format)");
  // Le libellé suit le média AFFICHÉ : la visionneuse étant fermée ici, on
  // déclare explicitement l'item affiché (même procédé que pour la vidéo plus
  // bas — la brique garderait sinon un index courant périmé).
  state.lightboxItem = mediaItems[0];
  AppGallery.setExportFormat("");
  await settle(4);
  eq(zoomDl().textContent, "⤓", "le glyphe du bouton reste ⤓");
  eq(zoomDl().getAttribute("aria-label"), "Télécharger…",
    "image : aria-label « Télécharger… » (un dialogue de format suit)");
  ok(String(zoomDl().title).indexOf("Télécharger…") === 0,
    "image : le title annonce le dialogue de format");
  ok(/PNG \/ JPG \/ WEBP \/ TIFF/.test(String(zoomDl().title)),
    "le title nomme les formats proposés par la modale");
  ok(String(zoomDl().title).indexOf("aucune conversion") === -1,
    "[négatif] une image n'annonce PAS un téléchargement direct silencieux");
  AppGallery.setExportFormat("jpg");
  await settle(4);
  eq(zoomDl().getAttribute("aria-label"), "Télécharger…",
    "format préféré actif : le bouton reste un dialogue (« Télécharger… »)");
  AppGallery.setExportFormat("");
  await settle(4);
  // Une VIDÉO : aucune conversion possible → téléchargement direct assumé.
  {
    const video = {
      id: 990, filename: "clip.mp4", kind: "video", ext: ".mp4", size: 2000,
      created_at: "2025-01-02T03:00:00Z", subfolder: "s", thumb_available: true, favorite: false,
    };
    mediaItems.push(video);
    state.lightboxItem = video;
    AppGallery.applyDownloadFormatLabels();
    await settle(4);
    eq(zoomDl().getAttribute("aria-label"), "Télécharger",
      "vidéo : aria-label « Télécharger » (aucun dialogue)");
    ok(String(zoomDl().title).indexOf("Télécharger…") === -1,
      "[négatif] une vidéo n'annonce PAS de dialogue de format");
    ok(String(zoomDl().title).indexOf("origine") !== -1,
      "vidéo : le title dit que le fichier part dans son format d'origine");
    state.lightboxItem = null;
    mediaItems.pop();
    AppGallery.applyDownloadFormatLabels();
    await settle(4);
  }
  state.lightboxItem = null;
}

console.log("\n\u2705 test_gallery_zoom_view : " + n + " assertions PASSENT");
