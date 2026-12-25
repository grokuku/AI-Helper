// Test headless (jsdom) — TRI de la galerie WEB (front AI-Helper)
// Usage : node frontend/js/test_gallery_sort.mjs
//
// P3-3c : le backend accepte SIX tris (``_SORT_SQL``) alors que le <select> n'en
// offrait que quatre (``name_desc`` et ``size_asc`` manquaient). Ce test
// verrouille la PARITÉ sur les trois étages et le câblage état → ``?sort=`` :
//   1. union fermée identique dans backend/routes/media.py, dans
//      ``GALLERY_SORTS`` (app-gallery.js) et dans les <option> de index.html
//      — MUTANT « option manquante » ⇒ ROUGE ;
//   2. ``normalizeSort`` : valeur inconnue/obsolète → défaut (aucun throw) ;
//   3. persistance localStorage : un tri des 2 nouveaux survit à un
//      rechargement (MUTANT « persistance cassée » ⇒ ROUGE), une valeur
//      inconnue retombe sur le défaut, le champ DOM est restauré ;
//   4. état → requête : ``galleryMediaUrl`` émet ``sort=`` attendu.
//
// Convention i18n de CE dépôt : libellés FR en dur dans index.html (pas de
// dictionnaire FR/EN, un emoji préexistant « ★ Favoris »). On n'ajoute aucun
// emoji nouveau (vérifié), sans imposer la règle du pack ComfyUI.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_sort");

const REPO = new URL("../../", import.meta.url).pathname;
const INDEX_HTML = readFileSync(`${REPO}frontend/index.html`, "utf-8");
const APP_GALLERY = readFileSync(`${REPO}frontend/js/app-gallery.js`, "utf-8");
const BACKEND_MEDIA = readFileSync(`${REPO}backend/routes/media.py`, "utf-8");

/* ── Union fermée des six tris, aux trois étages ─────────────────────────── */
const backendSorts = (() => {
  const block = BACKEND_MEDIA.match(/_SORT_SQL\s*=\s*\{([\s\S]*?)\n\}/);
  assert.ok(block, "_SORT_SQL introuvable dans backend/routes/media.py");
  return [...block[1].matchAll(/"([a-z_]+)":/g)].map((m) => m[1]);
})();
const htmlSorts = (() => {
  const select = INDEX_HTML.match(/<select id="gallery-filter-sort"[\s\S]*?<\/select>/);
  assert.ok(select, "#gallery-filter-sort introuvable dans frontend/index.html");
  return [...select[0].matchAll(/<option value="([a-z_]+)"/g)].map((m) => m[1]);
})();
const jsSorts = (() => {
  const block = APP_GALLERY.match(/var GALLERY_SORTS = \[([\s\S]*?)\];/);
  assert.ok(block, "GALLERY_SORTS introuvable dans app-gallery.js");
  return [...block[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
})();

assert.deepStrictEqual(htmlSorts.slice().sort(), backendSorts.slice().sort(),
  `[M1] options du <select> ≠ tris du backend — HTML=${htmlSorts} backend=${backendSorts}`);
assert.deepStrictEqual(jsSorts.slice().sort(), backendSorts.slice().sort(),
  `GALLERY_SORTS ≠ tris du backend — JS=${jsSorts} backend=${backendSorts}`);
assert.strictEqual(new Set(htmlSorts).size, htmlSorts.length, "option dupliquée dans le <select>");
for (const v of ["name_desc", "size_asc"]) {
  assert.ok(htmlSorts.includes(v), `[M1] l'option ${v} manque dans index.html`);
  assert.ok(jsSorts.includes(v), `la valeur ${v} manque dans GALLERY_SORTS (état persisté invalidé)`);
}
let n = 0;
const ok = (m) => { n++; console.log("  ✓ " + m); };
ok(`parité des 6 tris : backend (${backendSorts.length}) == GALLERY_SORTS == <option> du <select>`);

/* Aucun emoji NOUVEAU dans les libellés ajoutés (convention du pack, non
   globale dans ce dépôt : on vérifie seulement ce qu'on ajoute). */
{
  const labels = [...INDEX_HTML.matchAll(/<option value="(name_desc|size_asc)">([^<]*)</g)];
  assert.strictEqual(labels.length, 2, "libellés des 2 nouvelles options introuvables");
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const [, value, label] of labels) {
    assert.ok(label.trim().length > 0, `libellé vide pour ${value}`);
    assert.ok(!emojiRe.test(label), `aucun emoji dans le libellé de ${value} (got ${label})`);
  }
  ok("libellés FR des 2 options ajoutées : non vides, sans emoji (convention locale)");
}

/* ── DOM minimal de la galerie ──────────────────────────────────────────── */
const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <div class="flex items-center gap-2 ml-1">
      <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
      <span id="gallery-thumb-size-value"></span>
      <span id="gallery-thumb-resolution"></span>
      <div id="gallery-fit-toggle">
        <button type="button" id="gallery-fit-cover" class="gallery-view-btn is-active" aria-pressed="true">Remplir</button>
        <button type="button" id="gallery-fit-contain" class="gallery-view-btn" aria-pressed="false">Entière</button>
      </div>
    </div>
    <div role="tablist">
      <button type="button" id="gallery-view-normal" role="tab" aria-selected="true">Médias</button>
      <button type="button" id="gallery-view-trash" role="tab" aria-selected="false">Corbeille</button>
    </div>
    <select id="gallery-filter-kind"><option value="">Tous</option><option value="image">Images</option></select>
    <button type="button" id="gallery-filter-folders">Dossiers : tous</button>
    <button type="button" id="gallery-filter-tags">Tags : tous</button>
    <button type="button" id="gallery-filter-favorite" aria-pressed="false">Favoris</button>
    <input id="gallery-search" type="search">
    <input id="gallery-filter-from" type="date">
    <input id="gallery-filter-to" type="date">
    <select id="gallery-filter-sort">
      <option value="created_at_desc">Récents</option><option value="created_at_asc">Anciens</option>
      <option value="name_asc">Nom (A→Z)</option><option value="name_desc">Nom (Z→A)</option>
      <option value="size_desc">Taille (↓)</option><option value="size_asc">Taille (↑)</option>
    </select>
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
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.MouseEvent = window.MouseEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.localStorage = window.localStorage;
globalThis.API = "/api";
globalThis.LOCAL_MODE = false;
globalThis.$ = (id) => window.document.getElementById(id);
globalThis.safeJson = async (res) => { try { return await res.json(); } catch { return {}; } };

const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ items: [], total: 0, page: 1, limit: 60 }) });

for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
await import("./holaf-image-editor-bridge.js");
await import("./app-gallery.js");
const AppGallery = window.AppGallery;

// Démarre la galerie (branche les écouteurs de la barre de filtres) puis coupe
// le poll : le test ne teste que le câblage tri → état → URL.
AppGallery.start();
await new Promise((r) => setTimeout(r, 0));
AppGallery.pollStop();

/* ── 2. normalizeSort (PUR) ──────────────────────────────────────────────── */
assert.strictEqual(AppGallery.normalizeSort("name_desc"), "name_desc");
assert.strictEqual(AppGallery.normalizeSort("size_asc"), "size_asc");
assert.strictEqual(AppGallery.normalizeSort("boom"), "created_at_desc", "tri inconnu → défaut");
assert.strictEqual(AppGallery.normalizeSort(""), "created_at_desc");
assert.strictEqual(AppGallery.normalizeSort(null), "created_at_desc");
assert.strictEqual(AppGallery.normalizeSort(42), "created_at_desc");
ok("normalizeSort : les 6 tris conservés, toute autre valeur → défaut");

/* ── 3. État persisté : les 2 nouveaux tris survivent ───────────────────── */
const N = AppGallery.normalizePersistedState;
assert.strictEqual(N({ sort: "name_desc" }).sort, "name_desc", "[M2] name_desc doit être persistable");
assert.strictEqual(N({ sort: "size_asc" }).sort, "size_asc", "[M2] size_asc doit être persistable");
assert.strictEqual(N({ sort: "nope" }).sort, "created_at_desc", "valeur inconnue → défaut");
ok("[M2] persistance : name_desc / size_asc conservés, valeur inconnue → défaut");

/* ── 4. Aller-retour localStorage + restauration du champ ───────────────── */
const fire = (id, value) => {
  const el = window.document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
};
fire("gallery-filter-sort", "size_asc");
assert.strictEqual(AppGallery.state.sort, "size_asc", "état live suit le <select>");
const persisted = AppGallery.persistState();
assert.strictEqual(persisted.sort, "size_asc", "tri écrit dans localStorage");
const reread = AppGallery.readPersistedState();
assert.strictEqual(reread.sort, "size_asc", "tri relu depuis localStorage");

// Simulation d'un rechargement : champ remis au défaut, puis restauration.
window.document.getElementById("gallery-filter-sort").value = "created_at_desc";
AppGallery.state.sort = "created_at_desc";
AppGallery.restoreState();
assert.strictEqual(window.document.getElementById("gallery-filter-sort").value, "size_asc",
  "champ tri restauré après rechargement");

// État corrompu : on ne restaure jamais une valeur inconnue.
localStorage.setItem("gallery-state", JSON.stringify({ sort: "sort_invalide", scrollTop: 0 }));
AppGallery.restoreState();
assert.strictEqual(AppGallery.state.sort, "created_at_desc", "état corrompu → défaut (M2)");
ok("[M2] persistance non cassée : écriture, relecture, restauration, valeur corrompue → défaut");

/* ── 5. État → paramètre `?sort=` ────────────────────────────────────────── */
fire("gallery-filter-sort", "name_desc");
const filters = AppGallery.readFilters();
const url = AppGallery.mediaUrl(1, 50, filters, AppGallery.state.sort);
assert.ok(url.includes("sort=name_desc"), `?sort= doit suivre l'état (URL=${url})`);
assert.strictEqual(AppGallery.state.sort, "name_desc");
// Le tri est le 3ᵉ paramètre, préfixe stable exigé par les tests de non-régression.
assert.ok(url.indexOf("?page=1&limit=50&sort=name_desc") !== -1, `préfixe stable (URL=${url})`);
// Champ DOM contenant une valeur inconnue (injection/extension) → jamais émise.
window.document.getElementById("gallery-filter-sort").value = "evil; DROP TABLE";
AppGallery.readFilters();
assert.strictEqual(AppGallery.state.sort, "created_at_desc", "valeur DOM inconnue → défaut, jamais émise");
ok("état → requête : `sort=` correct, préfixe stable, valeur inconnue jamais émise");

/* ── 6. Réinitialisation ─────────────────────────────────────────────────── */
fire("gallery-filter-sort", "size_desc");
AppGallery.resetFilters();
assert.strictEqual(window.document.getElementById("gallery-filter-sort").value, "created_at_desc",
  "reset → tri par défaut dans le champ");
assert.strictEqual(AppGallery.state.sort, "created_at_desc", "reset → tri par défaut dans l'état");
ok("reset : tri ramené au défaut (champ + état)");

console.log(`\n${n} groupes — PASS`);
