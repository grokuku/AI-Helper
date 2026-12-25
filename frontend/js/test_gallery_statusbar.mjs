// Test headless (jsdom) — BARRE D'ÉTAT de la galerie WEB (L4).
// Usage : node frontend/js/test_gallery_statusbar.mjs   (via ./js/run_js_tests.sh)
//
// Verrouille :
//   1. la barre d'état affiche « Affichage de X sur Y » avec Y = `total_all`
//      (total HORS FILTRES, dans la portée de statut) et NON `total` (filtré) ;
//   2. AUCUN compteur de miniatures (« Miniatures n/N ») : le web ne génère
//      rien en arrière-plan — l'afficher serait faux ;
//   3. `#gallery-count` et `#gallery-selected` sont CONSERVÉS et continuent de
//      refléter le total filtré et la sélection (lus par les autres suites) ;
//   4. « Récentes » / « Anciennes » sont des SAUTS de défilement, PAS des
//      filtres : cliquer ne déclenche AUCUNE requête de liste.
//
// Contrôles négatifs par mutation :
//   M6 `total` utilisé au lieu de `total_all` → § 1 ROUGE.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_statusbar");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const INDEX_HTML = readFileSync(join(FRONT, "index.html"), "utf8");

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
    <aside id="gallery-info"></aside>
    <div id="gallery-actions" class="hidden"><span id="gallery-actions-label"></span></div>
    <footer id="gallery-statusbar">
      <span id="gallery-statusbar-count" role="status" aria-live="polite">Affichage de 0 sur 0</span>
      <span id="gallery-statusbar-selection">Sélectionnés : 0</span>
      <button type="button" id="gallery-goto-newest" class="gallery-statusbar-pill">↑ Récentes</button>
      <button type="button" id="gallery-goto-oldest" class="gallery-statusbar-pill">↓ Anciennes</button>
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

/* ── Géométrie du conteneur de grille (jsdom renvoie 0 par défaut) ───────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données : 120 items FILTRÉS, 500 dans l'univers (total_all) ─── */
const TOTAL_FILTERED = 120;
const TOTAL_ALL = 500;
const mediaItems = [];
for (let i = 1; i <= TOTAL_FILTERED; i++) {
  mediaItems.push({
    id: i, filename: "f" + i + ".png", kind: "image", ext: ".png", size: 1000 + i,
    created_at: "2025-01-02T03:00:00Z", subfolder: "s", thumb_available: true,
  });
}
const listCalls = [];
function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
globalThis.fetch = async (url) => {
  url = String(url);
  if (url.indexOf("/api/media?") !== -1) {
    listCalls.push(url);
    const u = new URL(url, "http://localhost");
    const page = parseInt(u.searchParams.get("page"), 10) || 1;
    const limit = parseInt(u.searchParams.get("limit"), 10) || 60;
    const start = (page - 1) * limit;
    return makeRes(200, {
      items: mediaItems.slice(start, start + limit),
      total: TOTAL_FILTERED,
      total_all: TOTAL_ALL,
      page, limit,
    });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [{ subfolder: "s", count: 120 }], total: 120 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [{ ext: ".png", count: 120 }], total: 120 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  if (/\/api\/media\/(\d+)\/metadata/.test(url)) return makeRes(200, { id: 1, filename: "f1.png", kind: "image", ext: ".png" });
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
const settle = async (times = 12) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const countText = () => window.document.getElementById("gallery-statusbar-count").textContent;
const selText = () => window.document.getElementById("gallery-statusbar-selection").textContent;

/* ══ 1. « Affichage de X sur Y » avec Y = total_all ══════════════════════ */
console.log("1. Affichage de X sur total_all (jamais le total filtré)");
AppGallery.start();
await settle();
const txt = countText();
ok(/^Affichage de \d+ sur \d+$/.test(txt), "format attendu « Affichage de X sur Y » (got « " + txt + " »)");
{
  const m = txt.match(/^Affichage de (\d+) sur (\d+)$/);
  const x = parseInt(m[1], 10);
  const y = parseInt(m[2], 10);
  eq(y, TOTAL_ALL, "M6 : Y = total_all (500), PAS le total filtré (120)");
  eq(state.collection.total, TOTAL_FILTERED, "la collection garde le total FILTRÉ (aucune régression)");
  eq(window.document.getElementById("gallery-count").textContent, TOTAL_FILTERED + " médias",
    "#gallery-count conserve le total filtré (lu par les autres suites)");
  ok(x > 0, "X = nombre d'items de la fenêtre visible (> 0)");
  eq(x, state.visibleCount, "X = taille de la fenêtre visible suivie par l'hôte");
  ok(x <= TOTAL_FILTERED, "X ne dépasse jamais le total filtré");
}

/* ══ 2. Aucun compteur de miniatures (ce serait faux) ════════════════════ */
console.log("2. Aucun compteur de miniatures dans la barre d'état");
{
  const footer = window.document.getElementById("gallery-statusbar").textContent;
  ok(!/miniature/i.test(footer), "aucun libellé « Miniatures »");
  ok(!/\bn\s*\/\s*N\b/i.test(footer), "aucun compteur « n/N »");
  ok(!/\d+\s*\/\s*\d+/.test(footer), "aucun ratio numérique (x/y) dans la barre d'état");
  // Le HTML livré ne contient pas non plus de compteur de miniatures.
  ok(!/Miniatures?\s+(générées?|\d)/i.test(INDEX_HTML), "index.html n'annonce aucun compteur de miniatures");
  // Le JS de l'hôte ne fabrique pas un tel compteur.
  ok(AppGallery.state.exporting !== undefined, "sanity : module chargé");
}

/* ══ 3. Sélection : « Sélectionnés : n » + #gallery-selected conservé ════ */
console.log("3. Sélection reflétée (footer + #gallery-selected conservé)");
{
  eq(selText(), "Sélectionnés : 0", "aucune sélection au départ");
  state.grid.selection.set([1, 2, 3]);
  await settle();
  eq(selText(), "Sélectionnés : 3", "3 médias sélectionnés");
  const legacy = window.document.getElementById("gallery-selected");
  eq(legacy.textContent, "3 sélectionnés", "#gallery-selected conservé et à jour");
  ok(!legacy.classList.contains("hidden"), "#gallery-selected visible dès 1 sélection");
  state.grid.selection.clear();
  await settle();
  eq(selText(), "Sélectionnés : 0", "sélection vidée → compteur à 0");
  eq(window.document.getElementById("gallery-selected").textContent, "",
    "#gallery-selected vidé (comportement historique)");
}

/* ══ 4. Pilules Récentes / Anciennes = DÉFILEMENT, pas des filtres ═══════ */
console.log("4. Récentes / Anciennes : sauts de défilement, jamais des filtres");
{
  const before = listCalls.length;
  st = 1200; // au milieu de la liste
  state.grid.render(true);
  await settle();
  const filtersBefore = JSON.stringify(state.filters) + "|" + state.sort;
  ok(AppGallery.scrollToEdge("newest"), "saut vers le plus récent effectué");
  await settle();
  eq(gridEl.scrollTop, 0, "plus récent (tri par date décroissant) → début de liste");
  ok(AppGallery.scrollToEdge("oldest"), "saut vers le plus ancien effectué");
  await settle();
  ok(gridEl.scrollTop > 0, "plus ancien → défilement vers le bas");
  // CE N'EST PAS UN FILTRE : ni les filtres, ni le tri ne bougent.
  eq(JSON.stringify(state.filters) + "|" + state.sort, filtersBefore,
    "M[non-régression] les sauts ne modifient NI les filtres NI le tri");
  // Le défilement virtuel peut charger des PAGES SUPPLÉMENTAIRES : ce n'est pas
  // un changement de filtre (aucune requête page=1, mêmes filtres).
  const extra = listCalls.slice(before);
  ok(extra.every((u) => new URL(u, "http://localhost").searchParams.get("page") !== "1"),
    "les requêtes éventuelles sont de la pagination (jamais un rechargement page=1)");
  ok(extra.every((u) => {
    const q = new URL(u, "http://localhost").searchParams;
    return q.get("q") === null && q.get("formats") === null && q.get("tags") === null;
  }), "les requêtes éventuelles conservent les MÊMES filtres (aucun filtre ajouté)");
  // Un tri CROISSANT inverse les deux extrémités (aucun mensonge).
  const asc = window.document.getElementById("gallery-filter-sort");
  asc.value = "created_at_asc";
  asc.dispatchEvent(new window.Event("change", { bubbles: true }));
  await settle();
  AppGallery.scrollToEdge("newest");
  await settle();
  ok(gridEl.scrollTop > 0, "tri croissant : le plus récent est en FIN de liste");
  AppGallery.scrollToEdge("oldest");
  await settle();
  eq(gridEl.scrollTop, 0, "tri croissant : le plus ancien est en DÉBUT de liste");
  // Les deux boutons portent un intitulé honnête (Récentes / Anciennes).
  eq(window.document.getElementById("gallery-goto-newest").textContent.indexOf("Récentes") !== -1, true,
    "pilule « Récentes »");
  eq(window.document.getElementById("gallery-goto-oldest").textContent.indexOf("Anciennes") !== -1, true,
    "pilule « Anciennes »");
}

/* ══ 5. La barre d'état suit les rechargements ═══════════════════════════ */
console.log("5. Mise à jour après rechargement (total_all relu)");
{
  await AppGallery.reload();
  await settle();
  const m = countText().match(/^Affichage de (\d+) sur (\d+)$/);
  ok(!!m, "format conservé après rechargement");
  eq(parseInt(m[2], 10), TOTAL_ALL, "Y toujours = total_all");
  // Une réponse SANS total_all (serveur plus ancien) ne casse rien : repli sur
  // le total filtré, sans planter ni afficher « undefined ».
  state.totalAll = null;
  AppGallery.updateStatusBar();
  ok(/^Affichage de \d+ sur \d+$/.test(countText()), "repli lisible sans total_all");
  ok(countText().indexOf("undefined") === -1, "jamais « undefined » dans la barre d'état");
  ok(countText().indexOf("NaN") === -1, "jamais « NaN » dans la barre d'état");
}

console.log("\n\u2705 test_gallery_statusbar : " + n + " assertions PASSENT");
