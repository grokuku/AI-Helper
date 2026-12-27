// Test headless (jsdom) — EXPORT de la galerie WEB (L1) : MODALE de choix du
// FORMAT (PNG / JPG / WEBP / TIFF, plus « Original ») + QUALITÉ (JPG/WEBP) +
// EMBARQUEMENT des métadonnées (PNG seulement) + FILE D'EXPORT CLIENTE.
// Usage : node frontend/js/test_gallery_export.mjs   (via ./js/run_js_tests.sh)
//
// Verrouille :
//   1. PARITÉ STRICTE, DANS LES DEUX SENS, entre les <input type="radio"> du
//      <template id="gallery-export-template"> de index.html, le littéral de
//      app-gallery.js et le backend (`EXPORT_IMAGE_FORMATS` /
//      `EXPORT_QUALITY_FORMATS` / `EXPORT_METADATA_FORMATS`). C'est CE contrôle
//      qui aurait empêché le bug WAV/MP3 du pack ComfyUI (une option d'UI que le
//      backend refusait) ;
//   2. la rangée d'export INLINE a bien DISPARU (remplacée par la modale) ;
//   3. le DÉFAUT est l'ORIGINAL : aucun paramètre, URL `/download` inchangée ;
//   4. le choix d'un format émet la BONNE URL (`/export?format=…[&quality=…]`) ;
//   5. la case « Inclure prompt et workflow » n'est ACTIVÉE que sur un format
//      de `capabilities.metadata.formats` (PNG) et `include_metadata=1` n'est
//      ajouté QUE si la case est cochée ET le format compatible ;
//   6. PARITÉ radios ↔ `capabilities.formats` dans les DEUX sens (une capacité
//      sans radio, ou une radio sans capacité, fait échouer le test) ;
//   7. la file d'export télécharge N fichiers (N = sélection, sinon média
//      affiché), un par un, sans ZIP — et le libellé dit la vérité ;
//   8. la qualité reste un SOUS-ENSEMBLE VALIDE des bornes backend (1..100).
//
// Contrôles négatifs par mutation :
//   M1  case métadonnées active sur JPG        → § 6 ROUGE ;
//   M2  `include_metadata` non envoyé          → § 6 ROUGE ;
//   M10 parité radios ↔ capacités cassée       → § 3 / § 6 ROUGE ;
//   M3  une radio de format que le backend refuse (ex. `avif`) → § 1 ROUGE.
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
console.log("1. Parité des formats : HTML (radios) ↔ app-gallery.js ↔ backend (2 sens)");

/** Tuple Python `NAME = ("a", "b")` → ['a', 'b']. */
function pyTuple(name) {
  const m = BACKEND_MEDIA.match(new RegExp("^" + name + "\\s*=\\s*\\(([^)]*)\\)", "m"));
  assert.ok(m, name + " introuvable dans backend/routes/media.py");
  return [...m[1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
}

const backendFormats = pyTuple("EXPORT_IMAGE_FORMATS");
const backendQualityFormats = pyTuple("EXPORT_QUALITY_FORMATS");
const backendMetadataFormats = pyTuple("EXPORT_METADATA_FORMATS");
const backendQualityDefault = Number(
  (BACKEND_MEDIA.match(/^EXPORT_QUALITY_DEFAULT\s*=\s*(\d+)/m) || [])[1]);
const backendQualityMin = Number(
  (BACKEND_MEDIA.match(/^EXPORT_QUALITY_MIN\s*=\s*(\d+)/m) || [])[1]);
const backendQualityMax = Number(
  (BACKEND_MEDIA.match(/^EXPORT_QUALITY_MAX\s*=\s*(\d+)/m) || [])[1]);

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
// Le vocabulaire vient du <template> de la MODALE (L1) : plus aucun <select>.
const TEMPLATE_HTML = (() => {
  const m = INDEX_HTML.match(/<template id="gallery-export-template">[\s\S]*?<\/template>/);
  assert.ok(m, "<template id=\"gallery-export-template\"> introuvable dans frontend/index.html");
  return m[0];
})();
// Le vocabulaire est déclaré dans le <select> du MODÈLE (épingle de parité
// partagée avec le test inter-hôtes du backend) ; la modale en DÉRIVE ses
// radios à l'ouverture (§ 4 vérifie la dérivation).
const htmlOptions = [...TEMPLATE_HTML.matchAll(/<option value="([a-z]*)"[^>]*>[^<]*<\/option>/g)]
  .map((m) => m[1]);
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
// (c) SENS 2 (le mutant M3) : aucune radio de l'UI n'est refusée par le backend.
assert.deepStrictEqual(jsFormats.filter((f) => backendFormats.indexOf(f) === -1), [],
  "format(s) de l'UI que le backend REFUSE : " + jsFormats.filter((f) => backendFormats.indexOf(f) === -1));
n++;
// (d) vocabulaire du <template> ↔ littéral : mêmes valeurs, AUCUN doublon.
eqSet(htmlFormats, jsFormats, "vocabulaire de index.html ≠ GALLERY_EXPORT_FORMATS");
eq(htmlFormats.length, jsFormats.length, "aucun doublon dans le vocabulaire de format");
// Une SEULE radio « Original » (valeur vide = aucune conversion).
eq(htmlOptions.filter((v) => v === "").length, 1, "exactement une radio « Original » (valeur vide)");
for (const fmt of jsFormats) {
  ok(htmlOptions.indexOf(fmt) !== -1, "radio <input value=\"" + fmt + "\"> présente");
}
// (e) Libellés : une clé par format, ni plus ni moins (aucun libellé orphelin).
eqSet(jsLabels, jsFormats, "GALLERY_EXPORT_FORMAT_LABELS ≠ GALLERY_EXPORT_FORMATS");
// (f) Formats à qualité : parité dans les deux sens avec le backend.
eqSet(jsQualityFormats, backendQualityFormats, "formats à qualité : UI ≠ backend");
eqSet(backendQualityFormats, ["jpg", "webp"], "formats à qualité attendus (JPEG/WEBP)");
// (g) La route existe vraiment (URL documentée dans le front).
ok(BACKEND_MEDIA.indexOf("/api/media/<int:media_id>/export") !== -1,
  "route GET /api/media/<id>/export absente de backend/routes/media.py");
// (h) TIFF exposé des DEUX côtés (retirer `tiff` de l'UI alors que le backend
// l'accepte → (b) ci-dessus devient ROUGE).
ok(backendFormats.indexOf("tiff") !== -1, "tiff accepté par le backend");
ok(jsFormats.indexOf("tiff") !== -1, "tiff proposé par GALLERY_EXPORT_FORMATS");
ok(htmlOptions.indexOf("tiff") !== -1, "tiff proposé dans les radios de index.html");
ok(jsQualityFormats.indexOf("tiff") === -1, "tiff n'est PAS un format à qualité (sans perte)");
// (i) MÉTADONNÉES : le sous-ensemble UI (PNG) est EXACTEMENT celui du backend.
eqSet(backendMetadataFormats, ["png"], "formats à métadonnées attendus (PNG)");
ok(BACKEND_MEDIA.indexOf("'param': EXPORT_METADATA_PARAM") !== -1,
  "les capacités exposent le nom du paramètre (metadata.param)");
ok(APP_GALLERY.indexOf("var GALLERY_EXPORT_METADATA_PARAM = 'include_metadata';") !== -1,
  "le front connaît le nom du paramètre include_metadata");
// (j) BORNE DE QUALITÉ : l'UI est un SOUS-ENSEMBLE VALIDE des bornes backend.
{
  const uiMin = Number((APP_GALLERY.match(/var GALLERY_EXPORT_QUALITY_MIN = (\d+);/) || [])[1]);
  const uiMax = Number((APP_GALLERY.match(/var GALLERY_EXPORT_QUALITY_MAX = (\d+);/) || [])[1]);
  const uiStep = Number((APP_GALLERY.match(/var GALLERY_EXPORT_QUALITY_STEP = (\d+);/) || [])[1]);
  const uiDefault = Number((APP_GALLERY.match(/var GALLERY_EXPORT_QUALITY_DEFAULT = (\d+);/) || [])[1]);
  ok(uiMin >= backendQualityMin, "borne basse UI (" + uiMin + ") ≥ borne backend (" + backendQualityMin + ")");
  ok(uiMax <= backendQualityMax, "borne haute UI (" + uiMax + ") ≤ borne backend (" + backendQualityMax + ")");
  ok(uiStep > 0 && (uiMax - uiMin) % uiStep === 0, "le pas divise l'intervalle de l'UI");
  ok(uiDefault >= uiMin && uiDefault <= uiMax, "défaut UI dans l'intervalle de l'UI");
  eq(backendQualityDefault, 90, "défaut backend = 90 (aligné sur l'UI)");
}

/* ══ 2. La rangée INLINE a disparu (L1) ═══════════════════════════════════ */
console.log("2. Rangée d'export inline supprimée, remplacée par la modale");
ok(INDEX_HTML.indexOf('id="gallery-export-bar"') === -1,
  "l'ancienne rangée #gallery-export-bar n'existe plus dans index.html");
// Le <select> n'existe plus comme CONTRÔLE : il ne vit que dans le modèle, et
// il est remplacé par des radios à l'ouverture (aucun contrôle mort).
{
  const beforeTemplate = INDEX_HTML.split('<template id="gallery-export-template">')[0];
  ok(beforeTemplate.indexOf('gallery-export-format') === -1,
    "aucun contrôle d'export hors du <template> (la rangée inline a disparu)");
  ok(/<select id="gallery-export-format"[^>]*hidden/.test(TEMPLATE_HTML),
    "le modèle déclare le vocabulaire dans un <select hidden> (jamais rendu)");
  ok(TEMPLATE_HTML.indexOf('id="gallery-export-format-radios"') !== -1,
    "le modèle prévoit le groupe de radios qui remplace le select");
}
ok(INDEX_HTML.indexOf('<template id="gallery-export-template">') !== -1,
  "le MODÈLE de la modale d'export est dans index.html (cloné à l'ouverture)");
ok(!/id="gallery-export-quality"/.test(INDEX_HTML.split('<template id="gallery-export-template">')[0]),
  "aucun id d'export actif HORS du <template> (contenu de template inerte)");

/* ══ DOM de l'onglet Galerie (extrait de index.html pour le <template>) ═══ */
const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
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
    <select id="gallery-filter-q-scope">
      <option value="filename">Nom</option><option value="prompt">Prompt</option>
      <option value="workflow">Workflow</option><option value="all">Partout</option>
    </select>
    <select id="gallery-filter-workflow">
      <option value="">Indifférent</option><option value="1">Avec</option><option value="0">Sans</option>
    </select>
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
      <button type="button" id="gallery-export-open-bar">⤓ Exporter…</button>
    </div>
    <div id="gallery-zoom-view" class="gallery-zoom-view" style="display: none">
      <button type="button" id="gallery-zoom-download" title="Télécharger">⤓</button>
    </div>
    ${TEMPLATE_HTML}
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

/* ── Géométrie du conteneur de grille (jsdom renvoie 0 par défaut) ────────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données + fetch simulé (aucune requête réseau réelle) ────────── */
const mediaItems = [
  { id: 1, filename: "a.png", kind: "image", ext: ".png", size: 100, created_at: "2025-01-01T00:00:00Z", subfolder: "s", thumb_available: true, has_workflow: true },
  { id: 2, filename: "b.png", kind: "image", ext: ".png", size: 200, created_at: "2025-01-02T00:00:00Z", subfolder: "s", thumb_available: true },
  { id: 3, filename: "c.mp4", kind: "video", size: 300, created_at: "2025-01-03T00:00:00Z", subfolder: "s", thumb_available: true },
  { id: 4, filename: "d.mp3", kind: "audio", size: 400, created_at: "2025-01-04T00:00:00Z", subfolder: "s", thumb_available: false },
];
// Réponse RÉALISTE des capacités serveur (contrat de /export/capabilities).
const CAPS = {
  formats: backendFormats.slice(),
  quality_formats: backendQualityFormats.slice(),
  quality_default: backendQualityDefault,
  metadata: {
    param: "include_metadata", default: 0,
    formats: backendMetadataFormats.slice(),
    fields: ["parameters", "prompt", "workflow"],
    chunk: "tEXt|iTXt", sidecar: false, reason: "PNG seulement.",
  },
  codecs: { png: true, jpg: true, webp: true, tiff: true },
};
const fetchCalls = [];
function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
globalThis.fetch = async (url) => {
  url = String(url);
  fetchCalls.push(url);
  if (url.indexOf("/api/media?") !== -1) {
    return makeRes(200, { items: mediaItems.slice(), total: mediaItems.length, total_all: 42, page: 1, limit: 60 });
  }
  if (url.indexOf("/api/media/export/capabilities") !== -1) return makeRes(200, CAPS);
  if (/\/api\/media\/(\d+)\/metadata/.test(url)) return makeRes(200, { id: 1, filename: "a.png", kind: "image", ext: ".png" });
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [], total: 0 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [{ ext: ".png", count: 2 }], total: 2 });
  if (url.indexOf("/api/media/tags") !== -1) return makeRes(200, { tags: [], total: 0 });
  return makeRes(404, { error: "not found" });
};

/* ── Briques holaf vendues + adaptateur ──────────────────────────────────── */
for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane", "toast", "modal"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
await import("./holaf-image-editor-bridge.js");
if (window.HolafToast && window.HolafToast.configure) {
  window.HolafToast.configure({ duration: 0, position: "bottom-right" });
}
await import("./app-gallery.js");

const AppGallery = window.AppGallery;
const state = AppGallery.state;
const settle = async (times = 10) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMG = { id: 10, filename: "a.png", kind: "image" };
const VID = { id: 11, filename: "v.mp4", kind: "video" };
const AUD = { id: 12, filename: "s.mp3", kind: "audio" };

/* ── Modale : ouvrir / interroger / fermer ──────────────────────────────── */
const modalRoot = () => window.document.getElementById("gallery-export-modal");
const radios = () => Array.prototype.slice.call(window.document.querySelectorAll('input[name="gallery-export-format"]'));
const radioByValue = (v) => radios().filter((r) => r.value === v)[0] || null;
const pickRadio = (v) => {
  const r = radioByValue(v);
  ok(!!r, "radio de format " + (v || "original") + " présente");
  r.checked = true;
  r.dispatchEvent(new window.Event("change", { bubbles: true }));
};
const modalBtn = (label) => Array.prototype.slice
  .call(modalRoot().querySelectorAll(".holaf-modal-btn"))
  .filter((b) => b.textContent.indexOf(label) !== -1)[0] || null;

/* ══ 3. Défaut = ORIGINAL : contrat historique intact ═════════════════════ */
console.log("3. Défaut « Original » : aucune conversion, URL inchangée");
eq(AppGallery.constants.EXPORT_FORMAT_KEY, "gallery-export-format", "clé localStorage documentée");
eq(AppGallery.constants.EXPORT_QUALITY_KEY, "gallery-export-quality", "clé qualité documentée");
eq(AppGallery.constants.EXPORT_QUALITY_DEFAULT, 90, "qualité par défaut = 90");
eq(AppGallery.constants.EXPORT_METADATA_PARAM, "include_metadata", "paramètre d'embed documenté");
eq(AppGallery.readExportFormat(), "", "aucun format mémorisé au départ → original");
eq(AppGallery.readExportQuality(), 90, "aucune qualité mémorisée → défaut");
eq(AppGallery.exportUrl(IMG), "/api/media/10/download", "défaut : /download, aucun paramètre");
eq(AppGallery.exportFilename(IMG, ""), "a.png", "défaut : nom d'origine inchangé");
eq(AppGallery.downloadItem(IMG), "/api/media/10/download", "téléchargement unitaire inchangé");
eq(state.lastDownload, "/api/media/10/download", "state.lastDownload mémorisé");

AppGallery.start();
await settle();
eq(state.exportFormat, "", "démarrage : original (aucune préférence)");
// Sans sélection NI média affiché : la modale ne s'ouvre pas (aucun bouton mort).
eq(AppGallery.openExportModal(), null, "[négatif] aucune cible → aucune modale");
eq(state.lastDownload, "/api/media/10/download", "[négatif] aucun téléchargement déclenché");

/* ══ 4. MODALE : radios ↔ capacités (parité DANS LES DEUX SENS) ═══════════ */
console.log("4. Modale ouverte : titre N, radios = capabilities.formats, qualité/PNG");
state.grid.selection.set([1, 2]);
await settle();
const ctrl = AppGallery.openExportModal();
ok(!!ctrl && !!modalRoot(), "modale d'export ouverte (#gallery-export-modal)");
await settle();
ok(!!state.exportCapabilities, "capacités d'export chargées depuis /export/capabilities");
ok(modalRoot().classList.contains("holaf-modal-root"), "racine de la brique holaf-modal (vendor, non modifiée)");
ok(modalRoot().querySelector(".holaf-modal-header").textContent.indexOf("Exportation de 2") !== -1,
  "titre = « Exportation de 2 élément(s) »");
eq(radios().length, htmlOptions.length, "une radio par valeur du <template>");
ok(!window.document.getElementById("gallery-export-format"),
  "le <select> du modèle a bien été REMPLACÉ par les radios (aucun doublon)");
eq(radios().map((r) => r.value).join(","), htmlOptions.join(","),
  "les radios suivent l'ORDRE et les valeurs du vocabulaire HTML");
eq(radios().map((r) => r.parentElement.textContent.trim()).join("|"),
  ["Original (sans conversion)", "PNG", "JPG", "WEBP", "TIFF"].join("|"),
  "libellés des radios issus du HTML (aucune valeur serveur)");
ok(radios().every((r) => r.type === "radio"), "ce sont bien des RADIOS (pas un select)");
const modalFormats = radios().map((r) => r.value).filter((v) => v !== "");
eqSet(modalFormats, CAPS.formats,
  "M10 : radios de la modale ↔ capabilities.formats (les deux sens)");
eqSet(modalFormats, jsFormats, "radios ↔ littéral GALLERY_EXPORT_FORMATS");
ok(radioByValue("").checked, "défaut de la modale : « Original (sans conversion) » coché");
// Qualité : grisée + mention « sans perte » sur l'original.
const qualitySlider = () => window.document.getElementById("gallery-export-quality");
const qualityNote = () => window.document.getElementById("gallery-export-quality-note");
ok(!!qualitySlider(), "slider de qualité présent dans la modale");
eq(qualitySlider().disabled, true, "original : slider de qualité DÉSACTIVÉ");
ok(qualityNote().textContent.indexOf("Aucune conversion") !== -1,
  "original : la note explique l'absence de réglage");
// Métadonnées : désactivées sur l'original.
const metaBox = () => window.document.getElementById("gallery-export-metadata");
eq(metaBox().disabled, true, "original : case métadonnées DÉSACTIVÉE");
eq(modalRoot().textContent.indexOf("Ajouter à la file d'export") !== -1, true,
  "pied : bouton « Ajouter à la file d'export »");
ok(!!modalBtn("Annuler"), "pied : bouton « Annuler »");
// Le nombre de fichiers annoncé est la VÉRITÉ (2 sélectionnés, aucun ZIP).
ok(window.document.getElementById("gallery-export-queue-hint").textContent.indexOf("2 fichiers") !== -1,
  "la file annonce 2 fichiers");
ok(window.document.getElementById("gallery-export-queue-hint").textContent.indexOf("ZIP") !== -1,
  "la file dit explicitement qu'aucune archive ZIP n'est produite");

/* ══ 5. Format choisi : URL + qualité transmises ══════════════════════════ */
console.log("5. JPG : URL d'export + qualité transmise, métadonnées refusées");
pickRadio("jpg");
eq(state.exportFormat, "jpg", "état mis à jour par la radio JPG");
eq(qualitySlider().disabled, false, "JPG : slider de qualité ACTIF");
eq(metaBox().disabled, true, "M1 : métadonnées DÉSACTIVÉES sur JPG (PNG seulement)");
ok(window.document.getElementById("gallery-export-metadata-hint").textContent.indexOf("PNG") !== -1,
  "l'explication nomme le seul format qui embarque (PNG)");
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
  const slider = qualitySlider();
  slider.value = "50";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
  eq(state.exportQuality, 50, "curseur de qualité → état");
  ok(AppGallery.exportUrl(IMG).indexOf("&quality=50") !== -1,
    "la qualité choisie apparaît dans l'URL");
  eq(window.document.getElementById("gallery-export-quality-value").textContent, "50",
    "valeur de qualité affichée");
}

/* ══ 6. PNG / WEBP / TIFF : qualité ET métadonnées ════════════════════════ */
console.log("6. PNG embarque les métadonnées, WEBP/TIFF sans qualité dans l'URL");
pickRadio("png");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=png",
  "PNG (sans perte) : aucun paramètre de qualité");
eq(qualitySlider().disabled, true, "PNG : slider de qualité DÉSACTIVÉ");
ok(qualityNote().textContent.indexOf("Sans perte") !== -1, "PNG : mention « sans perte »");
eq(AppGallery.exportFilename(IMG, "png"), "a.png", "extension PNG");
// M10 / M1 : la case métadonnées n'est activable QUE sur un format compatible.
eq(metaBox().disabled, false, "PNG : case métadonnées ACTIVE (capabilities.metadata.formats)");
eq(metaBox().checked, false, "PNG : case décochée par défaut (include_metadata=0)");
// M2 : include_metadata n'est envoyé QUE si la case est cochée.
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=png",
  "case décochée → AUCUN include_metadata");
metaBox().checked = true;
metaBox().dispatchEvent(new window.Event("change", { bubbles: true }));
eq(state.exportIncludeMetadata, true, "case cochée → état");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=png&include_metadata=1",
  "M2 : case cochée + PNG → include_metadata=1 dans l'URL");
// Changer de format DÉSACTIVE la case ET retire le paramètre (jamais de refus
// après clic : le backend répondrait 400 export_metadata_unsupported).
pickRadio("webp");
eq(metaBox().disabled, true, "WEBP : case métadonnées DÉSACTIVÉE");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=webp&quality=50",
  "M2 : WEBP → aucun include_metadata, même si l'état mémorisait la demande");
eq(AppGallery.exportFilename(IMG, "webp"), "a.webp", "extension WEBP");
pickRadio("tiff");
eq(AppGallery.exportUrl(IMG), "/api/media/10/export?format=tiff",
  "TIFF (sans perte) : aucun paramètre de qualité");
eq(qualitySlider().disabled, true, "TIFF : slider de qualité DÉSACTIVÉ");
eq(metaBox().disabled, true, "TIFF : métadonnées DÉSACTIVÉES");
ok(window.document.getElementById("gallery-export-hint").textContent.indexOf("TIFF") !== -1,
  "l'indice d'export annonce TIFF (aucune valeur serveur rendue)");
eq(AppGallery.exportFilename(IMG, "tiff"), "a.tiff", "extension TIFF");
// Remise en état pour les sections suivantes (JPG qualité 60).
pickRadio("jpg");
{
  const slider = qualitySlider();
  slider.value = "60";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
}

/* ══ 7. Médias non image : jamais convertis (le backend répondrait 400) ═══ */
console.log("7. Vidéo / audio : format d'origine (aucun 400 possible)");
for (const fmt of jsFormats) {
  eq(AppGallery.exportUrlFor(VID, fmt, 90), "/api/media/11/download",
    "vidéo en " + fmt + " → /download (pas d'export)");
  eq(AppGallery.exportUrlFor(AUD, fmt, 90), "/api/media/12/download",
    "audio en " + fmt + " → /download (pas d'export)");
  eq(AppGallery.exportFormatLabel(fmt), AppGallery.constants.EXPORT_FORMAT_LABELS[fmt],
    "libellé du format " + fmt);
}
eq(AppGallery.exportUrlFor(IMG, "jpeg", 90), "/api/media/10/download",
  "[négatif] alias `jpeg` = format inconnu → original, jamais une URL que le backend refuserait");
eq(AppGallery.exportUrlFor(IMG, "avif", 90), "/api/media/10/download",
  "[négatif] format non exposé → original");
eq(AppGallery.exportUrlFor(IMG, "png", 90, true),
  "/api/media/10/export?format=png&include_metadata=1",
  "include_metadata honoré sur PNG (4ᵉ argument)");
eq(AppGallery.exportUrlFor(VID, "png", 90, true), "/api/media/11/download",
  "[négatif] include_metadata ne s'applique jamais à une vidéo");
eq(AppGallery.normalizeExportFormat(" JPEG "), "", "normalisation : alias → original");
eq(AppGallery.normalizeExportFormat("TIFF"), "tiff", "TIFF est un format VALIDE");
eq(AppGallery.normalizeExportFormat("JPG"), "jpg", "normalisation : casse ignorée");
eq(AppGallery.supportsMetadata("png", CAPS), true, "PNG supporte les métadonnées");
eq(AppGallery.supportsMetadata("jpg", CAPS), false, "JPG ne les supporte pas");
eq(AppGallery.supportsMetadata("png", null), false,
  "[négatif] sans capacités chargées, on ne suppose rien");

/* ══ 8. Persistance (localStorage) : aller-retour + valeurs invalides ═════ */
console.log("8. Persistance du format et de la qualité");
eq(localStorage.getItem("gallery-export-format"), "jpg", "format persisté");
eq(localStorage.getItem("gallery-export-quality"), "60", "qualité persistée");
eq(AppGallery.readExportFormat(), "jpg", "format relu depuis localStorage");
eq(AppGallery.readExportQuality(), 60, "qualité relue depuis localStorage");
{
  // Valeurs invalides mémorisées → DÉFAUTS, aucun throw (auto-guérison).
  localStorage.setItem("gallery-export-format", "exe");
  localStorage.setItem("gallery-export-quality", "999");
  eq(AppGallery.readExportFormat(), "", "format invalide mémorisé → original");
  eq(AppGallery.readExportQuality(), 100, "qualité hors bornes mémorisée → borne haute");
  eq(AppGallery.normalizeExportQuality("abc"), 90, "qualité non numérique → défaut");
  eq(AppGallery.normalizeExportQuality(-5), AppGallery.constants.EXPORT_QUALITY_MIN,
    "qualité négative → borne basse");
  // La borne basse reste DANS les bornes backend (jamais un 400).
  ok(AppGallery.normalizeExportQuality(-5) >= backendQualityMin,
    "borne basse de l'UI dans les bornes backend");
  AppGallery.restoreExportPrefs();
  eq(state.exportFormat, "", "état réparé : retour à l'original");
  pickRadio("jpg");
  const slider = qualitySlider();
  slider.value = "60";
  slider.dispatchEvent(new window.Event("input", { bubbles: true }));
}

/* ══ 9. FILE D'EXPORT : N fichiers, un par un, format figé ════════════════ */
console.log("9. File d'export : N téléchargements séquentiels (aucun ZIP)");
{
  eq(state.exportFormat, "jpg", "format courant JPG");
  eq(state.exportQuality, 60, "qualité courante 60");
  state.downloadLog.length = 0;

  // 1) La modale enfile la SÉLECTION (2 médias image) et se ferme.
  ok(!!modalRoot(), "prérequis : modale encore ouverte");
  const addBtn = modalBtn("Ajouter à la file d'export");
  ok(!!addBtn, "bouton « Ajouter à la file d'export » présent");
  addBtn.click();
  await settle();
  eq(state.exporting.total, 2, "la file compte 2 fichiers");
  ok(!modalRoot(), "la modale se ferme après validation");
  eq(state.downloadLog.length >= 1, true, "le 1er fichier part immédiatement");
  eq(state.downloadLog[0].url, "/api/media/1/export?format=jpg&quality=60",
    "1er fichier : URL d'export du format choisi");
  await sleep(520);
  await settle();
  eq(state.downloadLog.length, 2, "exactement 2 téléchargements (aucun ZIP)");
  eq(state.downloadLog.map((d) => d.id).join(","), "1,2", "les 2 médias sélectionnés");
  ok(state.downloadLog.every((d) => d.url.indexOf("/export?format=jpg&quality=60") !== -1),
    "chaque fichier part dans le format choisi");
  eq(state.exporting.running, false, "file terminée (plus rien en cours)");
  eq(state.exporting.queue.length, 0, "file vidée");
}
{
  // 2) Sans sélection, la cible est le média AFFICHÉ (panneau d'infos).
  state.grid.selection.clear();
  await settle();
  state.downloadLog.length = 0;
  await AppGallery.state.infoPane.show(mediaItems[0]);
  await settle();
  const ctrl2 = AppGallery.openExportModal();
  ok(!!ctrl2, "modale ouverte avec le média affiché");
  ok(modalRoot().querySelector(".holaf-modal-header").textContent.indexOf("Exportation de 1") !== -1,
    "titre = « Exportation de 1 élément »");
  modalBtn("Ajouter à la file d'export").click();
  await settle();
  await sleep(120);
  await settle();
  eq(state.downloadLog.length, 1, "1 seul fichier (le média affiché)");
  eq(state.downloadLog[0].id, 1, "c'est bien le média affiché");
}
{
  // 3) La file FIGE le format : changer la préférence n'altère pas les entrées
  //    déjà enfilées.
  state.downloadLog.length = 0;
  state.grid.selection.set([1, 2]);
  await settle();
  AppGallery.setExportFormat("png");
  AppGallery.enqueueExport([IMG]);            // entrée figée sur PNG
  await settle();
  AppGallery.setExportFormat("");             // l'utilisateur revient à l'original
  await sleep(520);
  await settle();
  eq(state.downloadLog.length, 1, "1 fichier enfilé, 1 téléchargement");
  eq(state.downloadLog[0].url, "/api/media/10/export?format=png",
    "l'entrée garde le format figé à l'enfilement (PNG)");
  state.grid.selection.clear();
  await settle();
  AppGallery.setExportFormat("jpg");
}

/* ══ 10. Aucune régression du contrat de la LISTE ═════════════════════════ */
console.log("10. Non-régression : la liste n'est pas affectée par le format");
eq(AppGallery.downloadUrl(IMG), "/api/media/10/download",
  "[négatif] downloadUrl (visionneuse / aperçu vidéo) INCHANGÉ");
ok(fetchCalls.every((u) => u.indexOf("format=") === -1),
  "[négatif] aucune requête de LISTE ne porte de paramètre format=");
ok(fetchCalls.every((u) => u.indexOf("include_metadata") === -1),
  "[négatif] aucune requête de LISTE ne porte include_metadata");
eq(state.exportFormat, "jpg", "état final : le format choisi est stable");
eq(AppGallery.exportCapabilitiesUrl(), "/api/media/export/capabilities",
  "URL des capacités exposée telle quelle");
eq(fetchCalls.filter((u) => u.indexOf("/export/capabilities") !== -1).length, 1,
  "capacités chargées UNE seule fois (cache de session)");

/* ══ 11. Le CHOIX DU FORMAT est accessible, et la conversion N'EST JAMAIS
      SILENCIEUSE : action du panneau d'infos, bouton de la barre de sélection,
      libellés/tooltips véridiques partout (panneau, barre, vue zoom, tuiles). ══ */
console.log("11. Accès au choix du format + libellés véridiques (aucune conversion silencieuse)");
{
  const footer = () => Array.prototype.slice.call(
    window.document.querySelectorAll("#gallery-info .holaf-infopane-actions--footer .holaf-infopane-button"));
  const paneExportBtn = () => window.document.querySelector(
    "#gallery-info .holaf-infopane-actions--footer [data-gallery-export-action='1']");
  const paneDownloadBtn = () => window.document.querySelector(
    "#gallery-info .holaf-infopane-actions--footer [data-gallery-download-action='1']");
  const bulkBtn = () => window.document.getElementById("gallery-action-download");
  const zoomBtn = () => window.document.getElementById("gallery-zoom-download");

  // 0) État connu : original, une sélection, panneau d'infos affiché.
  AppGallery.setExportFormat("");
  state.grid.selection.set([1]);
  await settle();
  await state.infoPane.show(mediaItems[0]);
  await settle(16);

  // 1) Y1 : l'action « Exporter… » existe dans le PIED du panneau d'infos,
  //    en DERNIÈRE position (les index 0/1 restent outil + réinitialisation).
  const btns = footer();
  ok(btns.length >= 6, "prérequis : le pied du panneau exposes ses actions (" + btns.length + ")");
  eq(btns.filter((b) => b.textContent.trim() === "Exporter…").length, 1,
    "Y1 : une seule action « Exporter… » dans le panneau d'infos");
  eq(btns[btns.length - 1].textContent.trim(), "Exporter…",
    "Y1 : « Exporter… » est la DERNIÈRE action du pied (index stable)");
  ok(!!paneExportBtn(), "Y1 : le bouton d'export est marqué `data-gallery-export-action`");
  eq(paneExportBtn().disabled, false, "avec un média affiché, « Exporter… » est ACTIF");
  eq(paneExportBtn().getAttribute("data-gallery-export-enabled"), "1", "état actif marqué");
  eq(paneExportBtn().title, "Choisir le format d'export (PNG / JPG / WEBP / TIFF)",
    "l'action ANNONCE ce qu'elle ouvre (title)");
  ok(paneExportBtn().getAttribute("aria-label").indexOf("Exporter…") === 0,
    "aria-label de l'action d'export");

  // 2) Y5 : sans média affiché, l'action est DÉSACTIVÉE ET EXPLIQUÉE (jamais
  //    de bouton mort). On interroge l'action telle que la brique la consomme.
  {
    const actions = (state.infoPane && state.infoPane._actions) || [];
    const exp = actions.filter((a) => a && a.id === "exporter")[0] || null;
    ok(!!exp, "action `exporter` déclarée dans le panneau d'infos");
    eq(exp.isEnabled(null), false, "Y5 : isEnabled(null) = false (bouton DÉSACTIVÉ sans média)");
    eq(exp.isEnabled(undefined), false, "Y5 : isEnabled(undefined) = false");
    ok(state.lastExportAvailability && state.lastExportAvailability.enabled === false,
      "Y5 : la disponibilité évaluée est mémorisée (pour le title/aria-label)");
    ok(!!(state.lastExportAvailability && state.lastExportAvailability.reason),
      "Y5 : un bouton désactivé n'est JAMAIS muet (raison non vide)");
    eq(AppGallery.exportActionAvailability(null).enabled, false,
      "helper : aucun média → indisponible");
    eq(AppGallery.exportActionAvailability(IMG).enabled, true, "helper : média affiché → disponible");
    eq(exp.isEnabled(IMG), true, "isEnabled(média) = true (bouton actif)");
    ok(typeof exp.run === "function", "action `exporter` : `run` branché");
    // Re-rendu pour rétablir l'état du bouton (l'appel ci-dessus l'a évalué à vide).
    await state.infoPane.show(mediaItems[0]);
    await settle(16);
    eq(paneExportBtn().disabled, false, "bouton d'export réactivé après réaffichage du média");
  }

  // 3) Clic sur l'action du PANNEAU → modale ouverte (Y1).
  paneExportBtn().click();
  await settle(16);
  ok(!!modalRoot(), "Y1 : l'action « Exporter… » du panneau OUVRE la modale d'export");
  ok(modalRoot().textContent.indexOf("Ajouter à la file d'export") !== -1,
    "c'est bien la modale d'export (bouton de validation)");
  ok(radios().length === htmlOptions.length, "la modale expose les radios de format");
  modalBtn("Annuler").click();
  await settle(16);
  ok(!modalRoot(), "la modale se referme (Annuler)");

  // 4) Y2 : le bouton « ⤓ Exporter… » de la BARRE DE SÉLECTION ouvre la MÊME
  //    modale. Le handler vient du HTML (onclick inline) : on le résout contre
  //    le GLOBAL que la page expose (script classique), comme le navigateur.
  {
    const barTag = (INDEX_HTML.match(/<button[^>]*id="gallery-export-open-bar"[^>]*>/) || [""])[0];
    ok(barTag.length > 0, "Y2 : bouton #gallery-export-open-bar présent dans index.html");
    const onclickCode = (barTag.match(/onclick="([^"]+)"/) || [])[1] || "";
    eq(onclickCode, "galleryOpenExportModal()",
      "Y2 : le bouton de la barre appelle bien galleryOpenExportModal()");
    ok(/^\s*function galleryOpenExportModal\(/m.test(APP_GALLERY),
      "Y2 : galleryOpenExportModal est une fonction GLOBALE (résolue par l'onclick)");
    const bar = window.document.getElementById("gallery-export-open-bar");
    globalThis.galleryOpenExportModal = AppGallery.openExportModal;
    bar.addEventListener("click", new Function(onclickCode));
    bar.click();
    await settle(16);
    ok(!!modalRoot(), "Y2 : le bouton de la barre de sélection OUVRE la modale d'export");
    modalBtn("Annuler").click();
    await settle(16);
  }

  // 5) Y3 : les libellés/tooltips DISENT ce que le clic va faire — plus
  //    aucune conversion silencieuse. TROIS niveaux :
  //      • sauvegarde UNITAIRE d'une IMAGE = « Télécharger… » (dialogue de
  //        format, parité avec « Exporter » du pack ComfyUI) ;
  //      • sauvegarde UNITAIRE d'une VIDÉO / AUDIO = « Télécharger » (direct) ;
  //      • téléchargement GROUPÉ (barre de sélection) = format préféré collant.
  eq(AppGallery.downloadLabel(), "Télécharger",
    "sans préférence : libellé groupé inchangé (« Télécharger »)");
  ok(AppGallery.saveOpensFormatDialog(mediaItems[0]),
    "prérequis : mediaItems[0] est une image → dialogue de format");
  eq(AppGallery.saveLabel(mediaItems[0]), "Télécharger…",
    "[Z4] image : libellé « Télécharger… » (les points de suspension annoncent la modale)");
  eq(AppGallery.saveLabel(mediaItems[2]), "Télécharger",
    "vidéo : libellé « Télécharger » (aucun dialogue)");
  eq(AppGallery.saveLabel(mediaItems[3]), "Télécharger",
    "audio : libellé « Télécharger » (aucun dialogue)");
  eq(paneDownloadBtn().textContent, "Télécharger…",
    "[Z4] panneau d'infos, image affichée : « Télécharger… »");
  ok(paneDownloadBtn().title.indexOf("Télécharger…") === 0,
    "panneau d'infos : le title reprend le libellé");
  ok(/PNG \/ JPG \/ WEBP \/ TIFF/.test(paneDownloadBtn().title),
    "panneau d'infos : le title nomme les formats de la modale");
  eq(bulkBtn().textContent.trim(), "⤓ Télécharger", "barre de sélection : « ⤓ Télécharger » (original)");
  ok(bulkBtn().title.indexOf("originaux") !== -1,
    "barre de sélection : le title dit « les originaux sélectionnés »");
  eq(zoomBtn().getAttribute("aria-label"), "Télécharger…",
    "vue zoom (image) : aria-label « Télécharger… »");
  ok(/PNG \/ JPG \/ WEBP \/ TIFF/.test(String(zoomBtn().title)),
    "vue zoom : le title nomme les formats de la modale");

  AppGallery.setExportFormat("jpg");
  await settle();
  eq(AppGallery.downloadLabel(), "Télécharger en JPG",
    "format actif : downloadLabel() (GROUPÉ) dit le format");
  ok(AppGallery.downloadTitle().indexOf("Télécharger en JPG") === 0,
    "format actif : downloadTitle() (GROUPÉ) dit le format");
  eq(paneDownloadBtn().textContent, "Télécharger…",
    "Y3 : panneau d'infos, image : reste « Télécharger… » (le format se choisit dans la modale)");
  ok(paneDownloadBtn().title.indexOf("JPG") !== -1,
    "Y3 : panneau d'infos : le title nomme quand même JPG (formats proposés)");
  ok(bulkBtn().textContent.indexOf("Télécharger en JPG") !== -1,
    "Y3 : barre de sélection → « ⤓ Télécharger en JPG » (groupé, format préféré collant)");
  eq(zoomBtn().getAttribute("aria-label"), "Télécharger…",
    "vue zoom (image) : aria-label « Télécharger… » (le glyphe ⤓ ne change pas)");
  eq(zoomBtn().textContent, "⤓", "le glyphe de la vue zoom est inchangé");
  {
    const tileDl = window.document.querySelector('#gallery-grid [data-holaf-action="download"]');
    ok(!!tileDl, "prérequis : action ⤓ d'une tuile");
    ok(String(tileDl.title).indexOf("Télécharger…") === 0,
      "Y3 : tuile d'image → le titre de l'action ⤓ annonce le dialogue de format");
    ok(String(tileDl.title).indexOf("PNG / JPG / WEBP / TIFF") !== -1,
      "tuile : le titre nomme les formats proposés");
    eq(tileDl.getAttribute("aria-label"), tileDl.title,
      "tuile : aria-label aligné sur le title (média de CETTE tuile)");
  }
  // Retour à l'original : le groupé redevient neutre (aucune trace).
  AppGallery.setExportFormat("");
  await settle();
  eq(paneDownloadBtn().textContent, "Télécharger…", "retour à l'original : panneau toujours « Télécharger… »");
  eq(bulkBtn().textContent.trim(), "⤓ Télécharger", "retour à l'original : barre neutre");
  eq(zoomBtn().getAttribute("aria-label"), "Télécharger…", "retour à l'original : vue zoom « Télécharger… »");
  eq(AppGallery.downloadLabel(), "Télécharger", "retour à l'original : downloadLabel() neutre");

  // 6) Cible SANS IMAGE (vidéo seule) : la modale le DIT au lieu de promettre
  //    une conversion qui n'aura pas lieu (le backend ne convertit pas la vidéo).
  AppGallery.setExportFormat("jpg");
  state.grid.selection.clear();
  await settle();
  await state.infoPane.show(mediaItems[2]);          // c.mp4 (vidéo)
  await settle(16);
  const ctrl3 = AppGallery.openExportModal();
  ok(!!ctrl3, "modale ouverte sur une vidéo");
  await settle(16);
  const hintEl = () => window.document.getElementById("gallery-export-hint");
  ok(hintEl().textContent.indexOf("Aucune image") !== -1,
    "cible vidéo seule : la modale DIT qu'aucune conversion n'aura lieu");
  ok(hintEl().textContent.indexOf("JPEG") === -1 && hintEl().textContent.indexOf("JPG") !== -1,
    "l'aide nomme quand même le format qui ne s'applique pas");
  ok(radios().some((r) => r.value === "jpg"), "les radios restent proposées (le backend gère le repli)");
  modalBtn("Annuler").click();
  await settle(16);
  // Cible MIXTE (image + vidéo) : la phrase historique reste vraie.
  state.grid.selection.set([1, 3]);
  await settle();
  const ctrl4 = AppGallery.openExportModal();
  ok(!!ctrl4, "modale ouverte sur une sélection mixte");
  await settle(16);
  ok(hintEl().textContent.indexOf("Images reconverties en JPG") !== -1,
    "cible mixte : « Images reconverties en JPG ; vidéos et audio … »");
  modalBtn("Annuler").click();
  await settle(16);
  AppGallery.setExportFormat("");
  state.grid.selection.clear();
  await settle();
}

/* ══ 12. SAUVEGARDE : le format se choisit AU MOMENT D'ENREGISTRER ═══════
   Parité avec la galerie ComfyUI (le bouton d'export ouvre le dialogue de
   format) : le bouton « Télécharger… » d'une IMAGE ouvre la modale ; une
   VIDÉO / un AUDIO part directement (aucune conversion possible).            */
console.log("12. Sauvegarde unitaire : modale de format pour une image, direct sinon");
{
  const paneDownloadBtn = () => window.document.querySelector(
    "#gallery-info .holaf-infopane-actions--footer [data-gallery-download-action='1']");
  const zoomBtn = () => window.document.getElementById("gallery-zoom-download");
  const tileDl = () => window.document.querySelector('#gallery-grid [data-holaf-action="download"]');
  const resetLog = () => { state.downloadLog.length = 0; state.lastDownload = null; };

  // État connu : aucune préférence, UNE image sélectionnée, panneau d'infos sur
  // une AUTRE image (id 1 vs id 2) → prouve que la cible est ÉPINGLÉE sur le
  // média sauvegardé, pas sur la sélection.
  AppGallery.setExportFormat("");
  state.grid.selection.set([2]);
  await settle();
  await state.infoPane.show(mediaItems[0]);        // a.png (image, id 1)
  await settle(16);
  ok(!modalRoot(), "prérequis : aucune modale ouverte");

  // 1) Z1 : clic « Télécharger… » sur une IMAGE → MODALE, aucun téléchargement
  //    direct.
  resetLog();
  eq(paneDownloadBtn().textContent, "Télécharger…",
    "[Z4] image affichée : le bouton dit « Télécharger… »");
  paneDownloadBtn().click();
  await settle(16);
  ok(!!modalRoot(), "[Z1] « Télécharger… » sur une image OUVRE la modale de format");
  eq(state.downloadLog.length, 0,
    "[Z1] aucun téléchargement direct avant le choix du format");
  eq(state.lastDownload, null, "[Z1] state.lastDownload reste vide (rien n'est parti)");
  ok(modalRoot().textContent.indexOf("Ajouter à la file d'export") !== -1,
    "c'est bien la modale d'export");
  ok(modalRoot().querySelector(".holaf-modal-header").textContent.indexOf("Exportation de 1") !== -1,
    "la modale cible UN seul élément (le média sauvegardé)");

  // 2) Validation : le fichier part au format choisi, pour la cible ÉPINGLÉE.
  pickRadio("jpg");
  modalBtn("Ajouter à la file d'export").click();
  await settle(16);
  eq(state.downloadLog.length, 1, "1 fichier enfilé après validation");
  eq(state.downloadLog[0].id, 1, "cible épinglée : le média SAUVEGARDÉ (id 1), pas la sélection (id 2)");
  ok(state.downloadLog[0].url.indexOf("/api/media/1/export?format=jpg") === 0,
    "le fichier part bien au format choisi dans la modale (JPG)");
  ok(!modalRoot(), "la modale se referme après validation");
  AppGallery.setExportFormat("");
  await settle();

  // 3) Z3 : une VIDÉO se télécharge DIRECTEMENT (aucune modale, aucune question
  //    inutile — le backend ne convertit pas la vidéo).
  await state.infoPane.show(mediaItems[2]);        // c.mp4 (vidéo, id 3)
  await settle(16);
  resetLog();
  eq(paneDownloadBtn().textContent, "Télécharger",
    "vidéo affichée : le bouton dit « Télécharger » (sans points de suspension)");
  ok(paneDownloadBtn().title.indexOf("origine") !== -1,
    "vidéo : le title dit que le fichier part dans son format d'origine");
  paneDownloadBtn().click();
  await settle(16);
  ok(!modalRoot(), "[Z3] une vidéo n'ouvre PAS la modale de format");
  eq(state.downloadLog.length, 1, "[Z3] la vidéo part directement");
  eq(state.downloadLog[0].url, "/api/media/3/download", "[Z3] URL d'origine de la vidéo");

  // 4) Un AUDIO : même règle que la vidéo (direct, aucune modale).
  await state.infoPane.show(mediaItems[3]);        // d.mp3 (audio, id 4)
  await settle(16);
  resetLog();
  eq(paneDownloadBtn().textContent, "Télécharger", "audio affiché : « Télécharger »");
  paneDownloadBtn().click();
  await settle(16);
  ok(!modalRoot(), "[Z3] un audio n'ouvre PAS la modale de format");
  eq(state.downloadLog.length, 1, "[Z3] l'audio part directement");
  eq(state.downloadLog[0].url, "/api/media/4/download", "[Z3] URL d'origine de l'audio");

  // 5) Z2 : le bouton ⤓ de la VUE ZOOM suit la même règle (modale pour une
  //    image, direct pour une vidéo).
  state.lightboxItem = mediaItems[0];               // image
  AppGallery.applyDownloadFormatLabels();
  await settle(4);
  resetLog();
  eq(zoomBtn().getAttribute("aria-label"), "Télécharger…",
    "vue zoom (image) : aria-label « Télécharger… »");
  zoomBtn().click();
  await settle(16);
  ok(!!modalRoot(), "[Z2] ⤓ de la vue zoom (image) OUVRE la modale de format");
  eq(state.downloadLog.length, 0, "[Z2] aucun téléchargement direct");
  modalBtn("Annuler").click();
  await settle(16);
  ok(!modalRoot(), "Annuler referme la modale sans rien télécharger");
  eq(state.downloadLog.length, 0, "[négatif] Annuler ne télécharge rien");
  ok(state.exportTargets === null, "la cible épinglée est relâchée à la fermeture");

  state.lightboxItem = mediaItems[2];               // vidéo
  AppGallery.applyDownloadFormatLabels();
  await settle(4);
  resetLog();
  eq(zoomBtn().getAttribute("aria-label"), "Télécharger",
    "vue zoom (vidéo) : aria-label « Télécharger »");
  zoomBtn().click();
  await settle(16);
  ok(!modalRoot(), "[Z3] ⤓ de la vue zoom (vidéo) n'ouvre PAS la modale");
  eq(state.downloadLog.length, 1, "[Z3] la vidéo part directement depuis la vue zoom");
  state.lightboxItem = null;
  AppGallery.applyDownloadFormatLabels();
  await settle(4);

  // 6) L'action rapide ⤓ d'une TUILE : même règle. La grille a été montée sur
  //    les images (a.png/b.png) → modale.
  await state.infoPane.show(mediaItems[0]);
  await settle(16);
  {
    const t = tileDl();
    ok(!!t, "prérequis : action ⤓ d'une tuile");
    resetLog();
    t.click();
    await settle(16);
    ok(!!modalRoot(), "⤓ d'une tuile d'image OUVRE la modale de format");
    eq(state.downloadLog.length, 0, "⤓ d'une tuile : aucun téléchargement direct");
    // La cible épinglée est le média de LA TUILE cliquée.
    eq(AppGallery.exportTargetItems().length, 1, "cible unique (le média de la tuile)");
    modalBtn("Annuler").click();
    await settle(16);
  }

  // 7) Z6 : sans média affiché, l'action est DÉSACTIVÉE ET EXPLIQUÉE (jamais
  //    de bouton mort). On interroge l'action telle que la brique la consomme.
  {
    const actions = (state.infoPane && state.infoPane._actions) || [];
    const dl = actions.filter((a) => a && a.id === "download")[0] || null;
    ok(!!dl, "action `download` déclarée dans le panneau d'infos");
    const av0 = AppGallery.downloadActionAvailability(null);
    eq(av0.enabled, false, "[Z6] aucun média → action désactivée");
    ok(typeof av0.reason === "string" && av0.reason.length > 0,
      "[Z6] un bouton désactivé n'est JAMAIS muet (raison non vide)");
    eq(dl.isEnabled(null), false, "[Z6] isEnabled(null) = false");
    eq(dl.isEnabled(undefined), false, "[Z6] isEnabled(undefined) = false");
    ok(state.lastDownloadAvailability && state.lastDownloadAvailability.enabled === false,
      "[Z6] la disponibilité évaluée est mémorisée (pour le title/aria-label)");
    ok(!!(state.lastDownloadAvailability && state.lastDownloadAvailability.reason),
      "[Z6] la raison du grisage est conservée");
    eq(AppGallery.downloadActionAvailability(IMG).enabled, true,
      "helper : média affiché → action disponible");
    eq(dl.isEnabled(IMG), true, "isEnabled(image) = true");
    await state.infoPane.show(mediaItems[0]);
    await settle(16);
    eq(paneDownloadBtn().disabled, false, "bouton réactivé après réaffichage du média");
  }

  // 8) La barre de SÉLECTION garde le comportement GROUPÉ : format préféré
  //    collant, aucun modal par item.
  AppGallery.setExportFormat("webp");
  state.grid.selection.set([1, 2]);
  await settle();
  resetLog();
  {
    const bulk = window.document.getElementById("gallery-action-download");
    ok(!!bulk, "prérequis : bouton de téléchargement groupé");
    ok(bulk.textContent.indexOf("Télécharger en WEBP") !== -1,
      "barre de sélection : le libellé dit le format préféré (WEBP)");
    globalThis.galleryBulkDownload = AppGallery.bulkDownload;
    ok(typeof globalThis.galleryBulkDownload === "function",
      "(le handler de la barre est branché par index.html)");
    AppGallery.bulkDownload();
    await settle();
    ok(!modalRoot(), "[négatif] le téléchargement groupé n'ouvre AUCUNE modale");
    eq(state.downloadLog.length >= 1, true, "le groupé télécharge bien");
    ok(state.downloadLog.every((d) => d.url.indexOf("format=webp") !== -1),
      "chaque fichier du lot part au format préféré collant");
  }
  await sleep(520);
  await settle();
  AppGallery.setExportFormat("");
  state.grid.selection.clear();
  resetLog();
  await settle();
}

console.log("\n\u2705 test_gallery_export : " + n + " assertions PASSENT");