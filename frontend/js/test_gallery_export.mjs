// Test headless (jsdom) — EXPORT de la galerie WEB : choix du FORMAT de fichier
// (PNG / JPG / WEBP / TIFF) + QUALITÉ pour JPEG/WEBP.
// Usage : node frontend/js/test_gallery_export.mjs   (via ./js/run_js_tests.sh)
//
// Verrouille la demande « dans la galerie web, ajouter la sélection du format
// de fichier quand on exporte » côté front :
//   1. PARITÉ STRICTE, DANS LES DEUX SENS, entre les options du sélecteur
//      (<option> de index.html), le littéral de app-gallery.js et le backend
//      (`EXPORT_IMAGE_FORMATS` / `EXPORT_QUALITY_FORMATS` de
//      backend/routes/media.py). C'est CE contrôle qui aurait empêché le bug
//      WAV/MP3 du pack ComfyUI (une option d'UI que le backend refusait) :
//      un format ajouté d'un seul côté fait échouer ce test ;
//   2. le DÉFAUT est l'ORIGINAL : aucun paramètre n'est ajouté, l'URL reste
//      `/api/media/<id>/download` (contrat existant inchangé) ;
//   3. choisir un format émet la BONNE URL (`/export?format=…`) et QUALITÉ ;
//   4. un média NON image (vidéo/audio) n'est jamais converti : il repart sur
//      `/download` (le backend répondrait 400) ;
//   5. le choix est PERSISTÉ (localStorage) et RELU au démarrage, valeurs
//      invalides → défauts ;
//   6. l'export GROUPÉ applique le format à CHAQUE fichier (toujours N
//      téléchargements séquentiels, aucun ZIP).
//
// Contrôles négatifs par mutation (l'assertion échoue si on retire la logique) :
//   M3 une <option> que le backend refuse (ex. `jpeg`, `avif`) → § 1 ROUGE ;
//   M4 la qualité ignorée (paramètre omis de l'URL) → § 3 ROUGE ;
//   M5 `tiff` retiré de l'UI alors que le backend l'accepte → § 1 (b) ROUGE
//      (« format(s) du backend ABSENT(s) de l'UI »), et le test inter-hôtes
//      backend/tests/test_export_format_parity_cross_host.py aussi.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_export");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const REPO = resolve(FRONT, "..");                          // dépôt AI-Helper

const read = (p) => readFileSync(p, "utf8");
const APP_GALLERY = read(join(HERE, "app-gallery.js"));
const INDEX_HTML = read(join(FRONT, "index.html"));
const BACKEND_MEDIA = read(join(REPO, "backend", "routes", "media.py"));

let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) {
  ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}
function eqSet(a, b, msg) {
  assert.deepStrictEqual(a.slice().sort(), b.slice().sort(),
    msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
  n++;
}

/* ══ 1. Parité du vocabulaire d'export, DANS LES DEUX SENS ════════════════ */
console.log("1. Parité des formats : HTML ↔ app-gallery.js ↔ backend (2 sens)");

/** Tuple Python `NAME = ("a", "b")` → ['a', 'b']. */
function pyTuple(name) {
  const m = BACKEND_MEDIA.match(new RegExp("^" + name + "\\s*=\\s*\\(([^)]*)\\)", "m"));
  assert.ok(m, name + " introuvable dans backend/routes/media.py");
  return [...m[1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
}

const backendFormats = pyTuple("EXPORT_IMAGE_FORMATS");
const backendQualityFormats = pyTuple("EXPORT_QUALITY_FORMATS");

const jsFormats = (() => {
  const m = APP_GALLERY.match(/var GALLERY_EXPORT_FORMATS = \[([\s\S]*?)\];/);
  assert.ok(m, "GALLERY_EXPORT_FORMATS introuvable dans app-gallery.js");
  return [...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]);
})();
const jsQualityFormats = (() => {
  const m = APP_GALLERY.match(/var GALLERY_EXPORT_QUALITY_FORMATS = \[([\s\S]*?)\];/);
  assert.ok(m, "GALLERY_EXPORT_QUALITY_FORMATS introuvable dans app-gallery.js");
  return [...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]);
})();
const jsLabels = (() => {
  const m = APP_GALLERY.match(/var GALLERY_EXPORT_FORMAT_LABELS = \{([\s\S]*?)\};/);
  assert.ok(m, "GALLERY_EXPORT_FORMAT_LABELS introuvable dans app-gallery.js");
  return [...m[1].matchAll(/([a-z]+)\s*:/g)].map((x) => x[1]);
})();
const htmlOptions = (() => {
  const sel = INDEX_HTML.match(/<select id="gallery-export-format"[\s\S]*?<\/select>/);
  assert.ok(sel, "#gallery-export-format introuvable dans frontend/index.html");
  return [...sel[0].matchAll(/<option value="([a-z]*)"/g)].map((m) => m[1]);
})();
const htmlFormats = htmlOptions.filter((v) => v !== "");

// (a) app-gallery.js ↔ backend : ORDRE compris (l'UI suit l'ordre du backend).
assert.deepStrictEqual(jsFormats, backendFormats,
  "GALLERY_EXPORT_FORMATS (" + jsFormats + ") ≠ EXPORT_IMAGE_FORMATS (" + backendFormats + ")");
n++;
ok(jsFormats.length > 0, "au moins un format d'export est proposé");
// (b) SENS 1 : tout format du backend est proposé par l'UI.
assert.deepStrictEqual(backendFormats.filter((f) => jsFormats.indexOf(f) === -1), [],
  "format(s) du backend ABSENT(s) de l'UI : " + backendFormats.filter((f) => jsFormats.indexOf(f) === -1));
n++;
// (c) SENS 2 (le mutant M3) : aucune option de l'UI n'est refusée par le backend.
assert.deepStrictEqual(jsFormats.filter((f) => backendFormats.indexOf(f) === -1), [],
  "format(s) de l'UI que le backend REFUSE : " + jsFormats.filter((f) => backendFormats.indexOf(f) === -1));
n++;
// (d) <option> de index.html ↔ littéral : mêmes valeurs, AUCUN doublon.
eqSet(htmlFormats, jsFormats, "<option> de index.html ≠ GALLERY_EXPORT_FORMATS");
eq(htmlFormats.length, jsFormats.length, "aucun doublon dans les <option>");
// Une SEULE option « Original » (valeur vide = aucune conversion).
eq(htmlOptions.filter((v) => v === "").length, 1, "exactement une option « Original » (valeur vide)");
for (const fmt of jsFormats) {
  ok(htmlOptions.indexOf(fmt) !== -1, "option <option value=\"" + fmt + "\"> présente");
}
// (e) Libellés : une clé par format, ni plus ni moins (aucun libellé orphelin).
eqSet(jsLabels, jsFormats, "GALLERY_EXPORT_FORMAT_LABELS ≠ GALLERY_EXPORT_FORMATS");
// (f) Formats à qualité : parité dans les deux sens avec le backend.
eqSet(jsQualityFormats, backendQualityFormats, "formats à qualité : UI ≠ backend");
eqSet(backendQualityFormats, ["jpg", "webp"], "formats à qualité attendus (JPEG/WEBP)");
// (g) La route existe vraiment (URL documentée dans le front).
ok(BACKEND_MEDIA.indexOf("/api/media/<int:media_id>/export") !== -1,
  "route GET /api/media/<id>/export absente de backend/routes/media.py");
// (h) PHASE F — TIFF exposé des DEUX côtés (mutant M5 : retirer `tiff` de l'UI
// alors que le backend l'accepte → (b) ci-dessus devient ROUGE).
ok(backendFormats.indexOf("tiff") !== -1, "tiff accepté par le backend");
ok(jsFormats.indexOf("tiff") !== -1, "tiff proposé par GALLERY_EXPORT_FORMATS");
ok(htmlOptions.indexOf("tiff") !== -1, "tiff proposé dans les <option> de index.html");
ok(jsQualityFormats.indexOf("tiff") === -1, "tiff n'est PAS un format à qualité (sans perte)");

/* ══ DOM de l'onglet Galerie (rangée d'export + barre d'actions) ═══════════ */
const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <div class="flex items-center gap-2">${INDEX_HTML.match(/<div class="px-4 py-2 shrink-0 flex flex-wrap items-center gap-2 border-b border-slate-200 dark:border-slate-700 text-xs"\s+id="gallery-export-bar">[\s\S]*?<\/div>\s*<!-- Corps/)[0].replace(/\s*<!-- Corps[\s\S]*$/, "")}</div>
    <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
    <span id="gallery-thumb-size-value"></span>
    <span id="gallery-thumb-resolution"></span>
    <div class="gallery-view-toggle">
      <button id="gallery-view-normal" aria-selected="true" class="is-active">Médias</button>
      <button id="gallery-view-trash" aria-selected="false">Corbeille</button>
    </div>
    <select id="gallery-filter-kind"><option value="">Tous</option><option value="image">Images</option></select>
    <button type="button" id="gallery-filter-folders">Dossiers : tous</button>
    <button type="button" id="gallery-filter-tags">Tags : tous</button>
    <button type="button" id="gallery-filter-favorite" aria-pressed="false">★ Favoris</button>
    <input id="gallery-search" type="search">
    <input id="gallery-filter-from" type="date">
    <input id="gallery-filter-to" type="date">
    <select id="gallery-filter-sort"><option value="created_at_desc">Récents</option></select>
    <div id="gallery-grid"></div>
    <div id="gallery-loading"></div>
    <div id="gallery-empty" class="hidden"></div>
    <div id="gallery-error" class="hidden"></div>
    <aside id="gallery-info"></aside>
    <div id="gallery-actions" class="hidden">
      <span id="gallery-actions-label"></span>
      <button type="button" id="gallery-action-download">⤓ Télécharger</button>
    </div>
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
globalThis.safeJson = async (res) => {
  try { return await res.json(); } catch { return { error: "Erreur serveur " + res.status }; }
};

// Le fragment d'export doit avoir été EXTRAIT de index.html (pas recopié) : une
// option ajoutée dans la page est ainsi vue par le test § 1... et une option
// ajoutée ICI ne pourrait pas exister.
ok(!!window.document.getElementById("gallery-export-format"), "rangée d'export extraite de index.html");
ok(!!window.document.getElementById("gallery-export-quality"), "slider de qualité présent");

/* ── Géométrie du conteneur de grille (jsdom renvoie 0 par défaut) ────────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données + fetch simulé (aucune requête réseau réelle) ────────── */
const mediaItems = [
  { id: 1, filename: "a.png", kind: "image", size: 100, created_at: "2025-01-01T00:00:00Z", subfolder: "s", thumb_available: true },
  { id: 2, filename: "b.png", kind: "image", size: 200, created_at: "2025-01-02T00:00:00Z", subfolder: "s", thumb_available: true },
  { id: 3, filename: "c.mp4", kind: "video", size: 300, created_at: "2025-01-03T00:00:00Z", subfolder: "s", thumb_available: true },
  { id: 4, filename: "d.mp3", kind: "audio", size: 400, created_at: "2025-01-04T00:00:00Z", subfolder: "s", thumb_available: false },
];
const fetchCalls = [];
function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
globalThis.fetch = async (url) => {
  url = String(url);
  fetchCalls.push(url);
  if (url.indexOf("/api/media?") !== -1) {
    return makeRes(200, { items: mediaItems.slice(), total: mediaItems.length, page: 1, limit: 60 });
  }
  if (/\/api\/media\/(\d+)\/metadata/.test(url)) return makeRes(200, { id: 1, filename: "a.png", kind: "image" });
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [], total: 0 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  return makeRes(404, { error: "not found" });
};

/* ── Briques holaf vendues + adaptateur ──────────────────────────────────── */
for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane", "toast"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
if (window.HolafToast && window.HolafToast.configure) {
  window.HolafToast.configure({ duration: 0, position: "bottom-right" });
}
await import("./app-gallery.js");

const AppGallery = window.AppGallery;
const state = AppGallery.state;
const settle = async (times = 10) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const setSelect = (id, v) => {
  const el = window.document.getElementById(id);
  el.value = v;
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
};
const fireInput = (id, v) => {
  const el = window.document.getElementById(id);
  el.value = v;
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
};
const IMG = { id: 10, filename: "a.png", kind: "image" };
const VID = { id: 11, filename: "v.mp4", kind: "video" };
const AUD = { id: 12, filename: "s.mp3", kind: "audio" };

/* ══ 2. Défaut = ORIGINAL : contrat historique intact ═════════════════════ */
console.log("2. Défaut « Original » : aucune conversion, URL inchangée");
eq(AppGallery.constants.EXPORT_FORMAT_KEY, "gallery-export-format", "clé localStorage documentée");
eq(AppGallery.constants.EXPORT_QUALITY_KEY, "gallery-export-quality", "clé qualité documentée");
eq(AppGallery.constants.EXPORT_QUALITY_DEFAULT, 90, "qualité par défaut = 90");
eq(AppGallery.readExportFormat(), "", "aucun format mémorisé au départ → original");
eq(AppGallery.readExportQuality(), 90, "aucune qualité mémorisée → défaut");
eq(AppGallery.exportUrl(IMG), "/api/media/10/download", "défaut : /download, aucun paramètre");
eq(AppGallery.exportFilename(IMG, ""), "a.png", "défaut : nom d'origine inchangé");
eq(AppGallery.downloadItem(IMG), "/api/media/10/download", "téléchargement unitaire inchangé");
eq(state.lastDownload, "/api/media/10/download", "state.lastDownload mémorisé");

AppGallery.start();
await settle();
eq(state.exportFormat, "", "démarrage : original (aucune préférence)");
eq(window.document.getElementById("gallery-export-format").value, "", "sélecteur sur « Original »");
ok(window.document.getElementById("gallery-export-quality-group").classList.contains("hidden"),
  "groupe « qualité » masqué en mode original");

/* ══ 3. Choix d'un format : URL + qualité transmises ══════════════════════ */
console.log("3. Format JPG : URL d'export + qualité transmise");
setSelect("gallery-export-format", "jpg");
eq(state.exportFormat, "jpg", "état mis à jour par le <select>");
ok(!window.document.getElementById("gallery-export-quality-group").classList.contains("hidden"),
  "groupe « qualité » visible pour JPG");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=jpg&quality=90",
  "URL d'export JPG + qualité par défaut");
eq(AppGallery.downloadItem(IMG), "/api/media/10/export?format=jpg&quality=90",
  "le téléchargement unitaire passe par /export");
eq(state.lastDownload, "/api/media/10/export?format=jpg&quality=90", "state.lastDownload = URL d'export");
eq(AppGallery.exportFilename(IMG, "jpg"), "a.jpg", "extension du nom téléchargé = format produit");
ok(window.document.getElementById("gallery-action-download").textContent.indexOf("JPG") !== -1,
  "le bouton d'export groupé annonce le format");
{
  // M4 : la qualité est RÉELLEMENT transmise (paramètre présent et à jour).
  fireInput("gallery-export-quality", "50");
  eq(state.exportQuality, 50, "curseur de qualité → état");
  ok(AppGallery.exportUrl(IMG).indexOf("&quality=50") !== -1,
    "M4 : la qualité choisie apparaît dans l'URL");
  eq(window.document.getElementById("gallery-export-quality-value").textContent, "50",
    "valeur de qualité affichée");
}

/* ══ 4. PNG / WEBP : qualité seulement quand elle a un sens ═══════════════ */
console.log("4. PNG sans qualité, WEBP avec qualité");
setSelect("gallery-export-format", "png");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=png",
  "PNG (sans perte) : aucun paramètre de qualité");
ok(window.document.getElementById("gallery-export-quality-group").classList.contains("hidden"),
  "groupe « qualité » masqué pour PNG");
eq(AppGallery.exportFilename(IMG, "png"), "a.png", "extension PNG");
setSelect("gallery-export-format", "webp");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=webp&quality=50",
  "WEBP : qualité transmise");
eq(AppGallery.exportFilename(IMG, "webp"), "a.webp", "extension WEBP");
// TIFF : SANS PERTE → comme PNG, aucune qualité dans l'URL (pas d'erreur).
setSelect("gallery-export-format", "tiff");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=tiff",
  "TIFF (sans perte) : aucun paramètre de qualité");
ok(window.document.getElementById("gallery-export-quality-group").classList.contains("hidden"),
  "groupe « qualité » masqué pour TIFF");
eq(AppGallery.exportFilename(IMG, "tiff"), "a.tiff", "extension TIFF");
ok(window.document.getElementById("gallery-export-hint").textContent.indexOf("TIFF") !== -1,
  "l'indice d'export annonce TIFF (aucune valeur serveur rendue)");
// Remise en état pour les sections suivantes (WEBP avec qualité 50).
setSelect("gallery-export-format", "webp");

/* ══ 5. Médias non image : jamais convertis (le backend répondrait 400) ═══ */
console.log("5. Vidéo / audio : format d'origine (aucun 400 possible)");
for (const fmt of jsFormats) {
  eq(AppGallery.exportUrlFor(VID, fmt, 90), "/api/media/11/download",
    "vidéo en " + fmt + " → /download (pas d'export)");
  eq(AppGallery.exportUrlFor(AUD, fmt, 90), "/api/media/12/download",
    "audio en " + fmt + " → /download (pas d'export)");
  eq(AppGallery.exportFormatLabel(fmt), AppGallery.constants.EXPORT_FORMAT_LABELS[fmt],
    "libellé du format " + fmt);
}
eq(AppGallery.exportUrlFor(VID, "png", 90), "/api/media/11/download", "[négatif] vidéo jamais en /export");
// Un format inconnu demandé par un appelant ne produit JAMAIS d'export.
eq(AppGallery.exportUrlFor(IMG, "jpeg", 90), "/api/media/10/download",
  "[négatif] alias `jpeg` = format inconnu → original, jamais une URL que le backend refuserait");
eq(AppGallery.exportUrlFor(IMG, "avif", 90), "/api/media/10/download",
  "[négatif] format non exposé → original");
eq(AppGallery.normalizeExportFormat(" JPEG "), "", "normalisation : alias → original");
eq(AppGallery.normalizeExportFormat("TIFF"), "tiff",
  "TIFF est un format VALIDE (PHASE F) : casse normalisée, pas de repli");
eq(AppGallery.normalizeExportFormat("JPG"), "jpg", "normalisation : casse ignorée");

/* ══ 6. Persistance (localStorage) : aller-retour + valeurs invalides ═════ */
console.log("6. Persistance du format et de la qualité");
eq(localStorage.getItem("gallery-export-format"), "webp", "format persisté");
eq(localStorage.getItem("gallery-export-quality"), "50", "qualité persistée");
eq(AppGallery.readExportFormat(), "webp", "format relu depuis localStorage");
eq(AppGallery.readExportQuality(), 50, "qualité relue depuis localStorage");
{
  // Simule un RECHARGEMENT de page : état neuf, DOM dans son état HTML d'origine.
  state.exportFormat = "";
  state.exportQuality = 90;
  window.document.getElementById("gallery-export-format").value = "";
  window.document.getElementById("gallery-export-quality").value = "90";
  const group = window.document.getElementById("gallery-export-quality-group");
  group.classList.add("hidden");   // état du HTML livré (aucun format en mémoire)
  group.classList.remove("flex");
  ok(group.classList.contains("hidden"), "état neuf : groupe qualité masqué");

  AppGallery.restoreExportPrefs();
  eq(state.exportFormat, "webp", "après rechargement : format restauré");
  eq(state.exportQuality, 50, "après rechargement : qualité restaurée");
  eq(window.document.getElementById("gallery-export-format").value, "webp",
    "après rechargement : <select> reflète le format mémorisé");
  eq(window.document.getElementById("gallery-export-quality").value, "50",
    "après rechargement : curseur reflète la qualité mémorisée");
  ok(!window.document.getElementById("gallery-export-quality-group").classList.contains("hidden"),
    "après rechargement : groupe qualité visible (WEBP)");
}
{
  // Valeurs invalides mémorisées → DÉFAUTS, aucun throw (auto-guérison).
  localStorage.setItem("gallery-export-format", "exe");
  localStorage.setItem("gallery-export-quality", "999");
  eq(AppGallery.readExportFormat(), "", "format invalide mémorisé → original");
  eq(AppGallery.readExportQuality(), 100, "qualité hors bornes mémorisée → borne haute");
  eq(AppGallery.normalizeExportQuality("abc"), 90, "qualité non numérique → défaut");
  eq(AppGallery.normalizeExportQuality(-5), 10, "qualité négative → borne basse");
  AppGallery.restoreExportPrefs();
  eq(state.exportFormat, "", "état réparé : retour à l'original");
  // Remise en état pour la suite.
  setSelect("gallery-export-format", "jpg");
  fireInput("gallery-export-quality", "60");
}

/* ══ 7. Export GROUPÉ : le format s'applique à CHAQUE fichier ══════════════ */
console.log("7. Export groupé : N téléchargements, tous au format choisi (aucun ZIP)");
eq(state.exportFormat, "jpg", "format courant JPG");
eq(state.exportQuality, 60, "qualité courante 60");
{
  const urls = AppGallery.downloadItems([IMG, { id: 2, filename: "b.png", kind: "image" }, VID]);
  eq(urls.join(","),
    "/api/media/10/export?format=jpg&quality=60,/api/media/2/export?format=jpg&quality=60,/api/media/11/download",
    "chaque fichier part dans le format choisi (non-images en original)");
  eq(state.lastDownloadBatch.join(","), urls.join(","), "state.lastDownloadBatch mémorisé");
  eq(state.lastDownload, "/api/media/10/export?format=jpg&quality=60", "1er téléchargement immédiat");
  await sleep(450);
  await settle();
  eq(state.lastDownload, "/api/media/2/export?format=jpg&quality=60", "2e téléchargement en séquence");
}
{
  // Depuis la BARRE D'ACTIONS (sélection réelle de la grille) : même format.
  state.grid.selection.set([1, 2]);
  await settle();
  const urls = AppGallery.bulkDownload();
  eq(urls.length, 2, "2 fichiers téléchargés depuis la sélection");
  for (const u of urls) {
    ok(u.indexOf("/export?format=jpg&quality=60") !== -1,
      "export groupé : format appliqué à CHAQUE fichier (" + u + ")");
  }
  state.grid.selection.clear();
  await settle();
  eq(AppGallery.bulkDownload().length, 0, "[négatif] sélection vide → aucun téléchargement");
}

/* ══ 8. Aucune régression du contrat de la LISTE ═══════════════════════════ */
console.log("8. Non-régression : la liste n'est pas affectée par le format");
eq(AppGallery.downloadUrl(IMG), "/api/media/10/download",
  "[négatif] downloadUrl (visionneuse / aperçu vidéo) INCHANGÉ");
ok(fetchCalls.every((u) => u.indexOf("format=") === -1),
  "[négatif] aucune requête de LISTE ne porte de paramètre format=");
eq(state.exportFormat, "jpg", "état final : le format choisi est stable");

console.log("\n\u2705 test_gallery_export : " + n + " assertions PASSENT");
