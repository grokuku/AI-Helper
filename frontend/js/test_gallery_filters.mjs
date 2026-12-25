// Test headless (jsdom) — FILTRES ENRICHIS de la galerie WEB (L3).
// Usage : node frontend/js/test_gallery_filters.mjs   (via ./js/run_js_tests.sh)
//
// Verrouille les cinq filtres ajoutés dans la colonne de gauche :
//   1. DOSSIERS inline : `GET /api/media/folders` → liste « nom (n) » avec
//      Tout / Aucun / Inverser, et `?subfolders=` émis (un par dossier) ;
//   2. FORMATS en grille 3 colonnes : `GET /api/media/formats` → cases, et
//      `?formats=` émis (une extension normalisée `.png` par case cochée) ;
//   3. WORKFLOW : UN SEUL toggle → `?has_workflow=1` (ou `=0`) ;
//   4. TAGS : sémantique ET/OU → `?tags_mode=all` émis SEULEMENT en ET (le OU
//      historique n'envoie RIEN : son URL reste identique à l'octet) ;
//   5. RECHERCHE : portée → `?q_scope=prompt` émis SEULEMENT si la portée n'est
//      pas « Nom du fichier » (défaut backend), avec normalisation client et
//      affichage propre d'un 400 ;
//   6. AUCUN debounce ajouté : celui de la recherche reste 350 ms.
//
// Contrôles négatifs par mutation :
//   M4  `tags_mode=all` envoyé en mode OU  → § 4 ROUGE ;
//   M5  `q_scope` envoyé par défaut        → § 5 ROUGE.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_filters");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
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
    <button type="button" id="gallery-filter-folders" aria-haspopup="dialog">Dossiers : tous</button>
    <button type="button" id="gallery-filter-tags">Tags : tous</button>
    <button type="button" id="gallery-filter-favorite" aria-pressed="false">★ Favoris</button>
    <input id="gallery-search" type="search">
    <select id="gallery-filter-q-scope">
      <option value="filename">Nom du fichier</option>
      <option value="prompt">Prompt</option>
      <option value="workflow">Workflow</option>
      <option value="all">Partout</option>
    </select>
    <input id="gallery-filter-from" type="date">
    <input id="gallery-filter-to" type="date">
    <select id="gallery-filter-sort">
      <option value="created_at_desc">Récents</option><option value="created_at_asc">Anciens</option>
      <option value="name_asc">Nom (A→Z)</option><option value="name_desc">Nom (Z→A)</option>
      <option value="size_desc">Taille (↓)</option><option value="size_asc">Taille (↑)</option>
    </select>
    <select id="gallery-filter-workflow">
      <option value="">Indifférent</option><option value="1">Avec workflow</option><option value="0">Sans workflow</option>
    </select>
    <div id="gallery-tags-mode" role="group">
      <button type="button" id="gallery-tags-mode-any" class="is-active" aria-pressed="true">OU</button>
      <button type="button" id="gallery-tags-mode-all" aria-pressed="false">ET</button>
    </div>
    <div id="gallery-folder-list"></div>
    <div id="gallery-format-list"></div>
    <span id="gallery-selected" class="hidden"></span>
    <span id="gallery-count"></span>
    <div id="gallery-grid"></div>
    <div id="gallery-loading"></div>
    <div id="gallery-empty" class="hidden"></div>
    <div id="gallery-error" class="hidden"></div>
    <aside id="gallery-info"></aside>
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

/* ── Géométrie du conteneur de grille ───────────────────────────────────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données + fetch simulé ──────────────────────────────────────── */
function makeItem(id) {
  return {
    id, filename: "f" + id + ".png", kind: "image", ext: ".png", size: 1024 * id,
    created_at: "2025-01-02T03:00:00Z", subfolder: (id % 2) ? "shot1" : "shot2",
    thumb_available: true, has_workflow: true,
  };
}
const mediaItems = [];
for (let i = 1; i <= 12; i++) mediaItems.push(makeItem(i));
const FOLDERS = [{ subfolder: "shot1", count: 6 }, { subfolder: "shot2", count: 6 }];
const FORMATS = [{ ext: ".png", count: 10 }, { ext: ".jpg", count: 2 }];
const listCalls = [];
let failNextWith400 = null;
function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
globalThis.fetch = async (url, opts) => {
  url = String(url);
  if (url.indexOf("/api/media?") !== -1) {
    listCalls.push(url);
    if (failNextWith400) { const err = failNextWith400; failNextWith400 = null; return makeRes(400, { error: err }); }
    const u = new URL(url, "http://localhost");
    const page = parseInt(u.searchParams.get("page"), 10) || 1;
    const limit = parseInt(u.searchParams.get("limit"), 10) || 60;
    const start = (page - 1) * limit;
    return makeRes(200, {
      items: mediaItems.slice(start, start + limit), total: mediaItems.length,
      total_all: 42, page, limit,
    });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: FOLDERS.slice(), total: 12 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: FORMATS.slice(), total: 12 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [{ tag: "ciel", count: 4 }], total: 4 });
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastUrl = () => listCalls[listCalls.length - 1] || "";
const setSelect = (id, v) => {
  const el = window.document.getElementById(id);
  el.value = v;
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
};
const params = (url) => new URL(url, "http://localhost").searchParams;
/** Coche/décoche une case de la grille de formats (vrai `change` DOM). */
const toggleFormatBox = (ext, on) => {
  const cb = window.document.querySelector('#gallery-format-list input[data-gallery-format="' + ext + '"]');
  ok(!!cb, "case de format " + ext + " rendue dans #gallery-format-list");
  cb.checked = on;
  cb.dispatchEvent(new window.Event("change", { bubbles: true }));
};
const toggleFolderBox = (sub, on) => {
  const cb = window.document.querySelector('#gallery-folder-list input[data-gallery-folder="' + sub + '"]');
  ok(!!cb, "case de dossier " + sub + " rendue dans #gallery-folder-list");
  cb.checked = on;
  cb.dispatchEvent(new window.Event("change", { bubbles: true }));
};

/* ══ 1. Défauts : RIEN d'émis ═════════════════════════════════════════════ */
console.log("1. Défauts : aucun filtre avancé dans la requête");
AppGallery.start();
await settle();
const first = listCalls[0] || "";
ok(first.indexOf("/api/media?") !== -1, "première requête de liste émise");
eq(params(first).get("formats"), null, "aucun ?formats= par défaut");
eq(params(first).get("has_workflow"), null, "aucun ?has_workflow= par défaut");
eq(params(first).get("tags_mode"), null, "aucun ?tags_mode= par défaut (OU historique)");
eq(params(first).get("q_scope"), null, "M5 : aucun ?q_scope= par défaut (filename)");
eq(AppGallery.constants.SEARCH_DEBOUNCE, 350,
  "le debounce de recherche reste 350 ms (aucun debounce ajouté)");
eq(AppGallery.constants.Q_SCOPES.join(","), "filename,prompt,workflow,all",
  "portées exposées = Q_SCOPES du backend");
eq(AppGallery.constants.TAGS_MODES.join(","), "any,all", "sémantiques exposées = TAGS_MODES");
eq(AppGallery.constants.WORKFLOW_FILTERS.join(","), ",1,0", "un seul toggle workflow ('', 1, 0)");

/* ══ 2. DOSSIERS inline : liste + compteurs + Tout/Aucun/Inverser ═════════ */
console.log("2. Dossiers inline alimentés par /api/media/folders");
await settle();
{
  const rows = Array.prototype.slice.call(
    window.document.querySelectorAll("#gallery-folder-list .gallery-folder-item"));
  eq(rows.length, 2, "2 dossiers listés (GET /api/media/folders)");
  eq(rows[0].querySelector(".gallery-folder-name").textContent, "shot1", "nom du dossier");
  eq(rows[0].querySelector(".gallery-folder-count").textContent, "(6)", "compteur du dossier");
  eq(rows[1].querySelector(".gallery-folder-count").textContent, "(6)", "compteur du 2e dossier");
  ok(!!rows[0].querySelector('input[type="checkbox"]'), "case à cocher par dossier");

  toggleFolderBox("shot1", true);
  await settle();
  eq(params(lastUrl()).getAll("subfolders").join(","), "shot1", "?subfolders=shot1 émis");
  eq(state.selectedFolders.join(","), "shot1", "état des dossiers à jour");

  // Tout / Aucun / Inverser (boutons de la colonne, appelés par onclick).
  AppGallery.foldersSetAll(true);
  await settle();
  eq(params(lastUrl()).getAll("subfolders").join(","), "shot1,shot2", "Tout → les deux dossiers");
  AppGallery.foldersInvert();
  await settle();
  eq(params(lastUrl()).getAll("subfolders").length, 0, "Inverser → plus aucun dossier");
  AppGallery.foldersSetAll(true);
  await settle();
  AppGallery.foldersSetAll(false);
  await settle();
  eq(params(lastUrl()).get("subfolders"), null, "Aucun → aucun ?subfolders=");
  eq(window.document.getElementById("gallery-filter-folders").textContent, "Dossiers : tous",
    "le bouton historique reflète « tous »");
}

/* ══ 3. FORMATS : grille 3 colonnes alimentée par /api/media/formats ══════ */
console.log("3. Formats : grille de cases → ?formats=");
{
  const boxes = window.document.querySelectorAll("#gallery-format-list input[data-gallery-format]");
  eq(boxes.length, 2, "une case par extension renvoyée par /api/media/formats");
  const names = Array.prototype.map.call(
    window.document.querySelectorAll("#gallery-format-list .gallery-format-name"),
    (e) => e.textContent);
  eq(names.join(","), "PNG,JPG", "libellés = extensions en majuscules");
  // La grille est bien en 3 colonnes (CSS de l'hôte, pas d'une brique).
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  ok(/\.gallery-format-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,/.test(css),
    "la grille de formats est en 3 colonnes");
  ok(css.indexOf(".gallery-format-grid") !== -1 && css.indexOf("display: grid") !== -1,
    "la grille de formats utilise CSS grid");

  toggleFormatBox(".png", true);
  await settle();
  eq(params(lastUrl()).getAll("formats").join(","), ".png", "?formats=.png émis");
  eq(state.formats.join(","), ".png", "état des formats à jour");
  toggleFormatBox(".jpg", true);
  await settle();
  eq(params(lastUrl()).getAll("formats").join(","), ".png,.jpg", "?formats= répété par case");
  toggleFormatBox(".png", false);
  await settle();
  eq(params(lastUrl()).getAll("formats").join(","), ".jpg", "décocher retire l'extension");
  AppGallery.clearFormats();
  await settle();
  eq(params(lastUrl()).get("formats"), null, "Aucun → aucun ?formats=");
  // Normalisation client (miroir du backend) : jamais de valeur mal formée.
  eq(AppGallery.normalizeFormats(["png", ".PNG", "exe!/", ".jpg"]).join(","), ".png,.jpg",
    "normalisation des extensions (minuscules, point, dédup, invalides rejetés)");
}

/* ══ 4. WORKFLOW : un seul toggle → ?has_workflow=1 ══════════════════════ */
console.log("4. Workflow : ?has_workflow=1|0, jamais un couple Interne/Externe");
{
  setSelect("gallery-filter-workflow", "1");
  await settle();
  eq(params(lastUrl()).get("has_workflow"), "1", "?has_workflow=1 émis");
  eq(state.workflowFilter, "1", "état du filtre workflow");
  setSelect("gallery-filter-workflow", "0");
  await settle();
  eq(params(lastUrl()).get("has_workflow"), "0", "?has_workflow=0 émis (sans workflow)");
  setSelect("gallery-filter-workflow", "");
  await settle();
  eq(params(lastUrl()).get("has_workflow"), null, "Indifférent → aucun paramètre");
  // Une valeur inconnue (état corrompu) retombe sur « aucun filtre ».
  eq(AppGallery.normalizeWorkflowFilter("yes"), "", "valeur inconnue → aucun filtre");
  eq(AppGallery.normalizeWorkflowFilter(1), "1", "booléen/nombre toléré → '1'");
}

/* ══ 5. TAGS : ET/OU — `tags_mode=all` SEULEMENT en ET ═══════════════════ */
console.log("5. Tags : OU par défaut (rien envoyé), ET → ?tags_mode=all");
{
  AppGallery.applyTags(["ciel"]);
  await settle();
  eq(params(lastUrl()).getAll("tags").join(","), "ciel", "?tags=ciel émis");
  eq(params(lastUrl()).get("tags_mode"), null, "M4 : OU → AUCUN tags_mode");
  eq(state.tagsMode, "any", "sémantique par défaut = OU");
  await AppGallery.setTagsMode("all");
  await settle();
  eq(params(lastUrl()).get("tags_mode"), "all", "ET → ?tags_mode=all");
  eq(params(lastUrl()).getAll("tags").join(","), "ciel", "les tags restent envoyés en ET");
  await AppGallery.setTagsMode("any");
  await settle();
  eq(params(lastUrl()).get("tags_mode"), null, "M4 : retour en OU → plus de tags_mode");
  // Les boutons reflètent la sémantique (aucun état muet).
  await AppGallery.setTagsMode("all");
  await settle();
  eq(window.document.getElementById("gallery-tags-mode-all").getAttribute("aria-pressed"), "true",
    "bouton ET pressé");
  eq(window.document.getElementById("gallery-tags-mode-any").getAttribute("aria-pressed"), "false",
    "bouton OU relâché");
  eq(window.document.getElementById("gallery-tags-mode-all").classList.contains("is-active"), true,
    "bouton ET visuellement actif");
  await AppGallery.setTagsMode("any");
  await settle();
  AppGallery.applyTags([]);
  await settle();
  eq(params(lastUrl()).get("tags"), null, "aucun tag → aucun paramètre tags");
}

/* ══ 6. RECHERCHE : portée → ?q_scope= seulement si ≠ Nom ════════════════ */
console.log("6. Recherche : ?q_scope=prompt seulement si la portée change");
{
  const search = window.document.getElementById("gallery-search");
  search.value = "chat";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(AppGallery.constants.SEARCH_DEBOUNCE + 80);
  await settle();
  eq(params(lastUrl()).get("q"), "chat", "?q=chat émis après le debounce de 350 ms");
  eq(params(lastUrl()).get("q_scope"), null, "M5 : portée « Nom » (défaut) → AUCUN q_scope");
  setSelect("gallery-filter-q-scope", "prompt");
  await settle();
  eq(params(lastUrl()).get("q_scope"), "prompt", "portée Prompt → ?q_scope=prompt");
  setSelect("gallery-filter-q-scope", "all");
  await settle();
  eq(params(lastUrl()).get("q_scope"), "all", "portée « Partout » → ?q_scope=all");
  setSelect("gallery-filter-q-scope", "filename");
  await settle();
  eq(params(lastUrl()).get("q_scope"), null, "M5 : retour sur Nom → plus de q_scope");
  // Normalisation : une valeur inconnue n'est JAMAIS envoyée (400 évité).
  eq(AppGallery.normalizeQScope("bogus"), "filename", "portée inconnue → défaut filename");
  eq(AppGallery.normalizePersistedState({ qScope: "bogus" }).qScope, "filename",
    "portée inconnue persistée → normalisée à la lecture");
  state.qScope = "bogus";
  const f = AppGallery.readFilters();
  eq(f.q_scope, undefined, "état corrompu : q_scope jamais émis");
  // Restauration complète d'un état persisté valide.
  {
    const restored = AppGallery.normalizePersistedState({
      qScope: "workflow", tagsMode: "all", workflowFilter: "1", formats: [".png"],
    });
    eq(restored.qScope, "workflow", "portée persistée restaurée");
    eq(restored.tagsMode, "all", "sémantique persistée restaurée");
    eq(restored.workflowFilter, "1", "workflow persisté restauré");
    eq(restored.formats.join(","), ".png", "formats persistés restaurés");
  }
  search.value = "";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(AppGallery.constants.SEARCH_DEBOUNCE + 80);
  await settle();
}

/* ══ 7. Un 400 du backend n'est jamais avalé ══════════════════════════════ */
console.log("7. 400 sur valeur de filtre inconnue : message affiché, pas de silence");
{
  setSelect("gallery-filter-q-scope", "prompt");
  await settle();
  failNextWith400 = "filtre invalide (kind/subfolder/subfolders/status/favorite/tags/formats/has_workflow/has_prompt/tags_mode/q_scope)";
  await AppGallery.reload();
  await settle();
  const errEl = window.document.getElementById("gallery-error");
  ok(!errEl.classList.contains("hidden"), "l'état ERREUR est affiché au lieu d'un écran muet");
  ok(errEl.textContent.indexOf("filtre invalide") !== -1,
    "le message du serveur (400) est repris tel quel");
  ok(errEl.textContent.indexOf("Erreur") !== -1, "le message est contextualisé (« Erreur… »)");
  eq(window.document.getElementById("gallery-loading").classList.contains("hidden"), true,
    "le loader est masqué en état d'erreur");
  // Retour à un état sain.
  setSelect("gallery-filter-q-scope", "filename");
  await settle();
}

/* ══ 8. Non-régression : les filtres historiques ═════════════════════════ */
console.log("8. Non-régression des filtres historiques");
{
  setSelect("gallery-filter-kind", "image");
  await settle();
  eq(params(lastUrl()).get("kind"), "image", "?kind=image toujours émis");
  setSelect("gallery-filter-kind", "");
  await settle();
  setSelect("gallery-filter-sort", "name_asc");
  await settle();
  eq(params(lastUrl()).get("sort"), "name_asc", "?sort=name_asc toujours émis");
  AppGallery.resetFilters();
  await settle();
  const u = params(lastUrl());
  eq(u.get("subfolders"), null, "reset → aucun sous-dossier");
  eq(u.get("formats"), null, "reset → aucun format");
  eq(u.get("has_workflow"), null, "reset → aucun filtre workflow");
  eq(u.get("tags_mode"), null, "reset → sémantique par défaut");
  eq(u.get("q_scope"), null, "reset → portée par défaut");
  eq(state.formats.length, 0, "reset → formats vidés");
  eq(state.tagsMode, "any", "reset → sémantique OU");
}

console.log("\n\u2705 test_gallery_filters : " + n + " assertions PASSENT");
