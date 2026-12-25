// Test headless (jsdom) — PANNEAU D'INFOS + ACTIONS de la galerie WEB (L5).
// Usage : node frontend/js/test_gallery_infopane.mjs   (via ./js/run_js_tests.sh)
//
// Verrouille :
//   1. le champ « Format » est affiché (l'extension `ext` est DÉJÀ renvoyée par
//      `/metadata`) et « Sous-dossier » est devenu « Dossier » ;
//   2. AUCUN champ « Modifié » (la base n'a que `created_at` : ce serait faux) ;
//   3. AUCUN bouton « Charger le workflow » (le web n'a pas de canevas ComfyUI) ;
//      l'export du workflow en `.json` reste possible, côté client (Blob) ;
//   4. « Regen miniatures » : POST /api/media/thumbnails/regenerate avec
//      `{ids}` si sélection sinon `{all:true}`, puis les `src` des vignettes
//      SUIVENT `items[].thumb` (révision) SANS recharger la liste ;
//   5. `thumb_regen_too_many` (400) produit un message explicite (pas un
//      « erreur inconnue ») et ne casse rien ;
//   6. « Extraire » / « Injecter » n'existent pas (aucun backend ⇒ aucun bouton
//      mort).
//
// Contrôles négatifs par mutation :
//   M7  `src` non mis à jour après Regen → § 4 ROUGE ;
//   M8  bouton « Charger le workflow » présent → § 3 ROUGE.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_infopane");
const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const INDEX_HTML = readFileSync(join(FRONT, "index.html"), "utf8");
const APP_GALLERY = readFileSync(join(HERE, "app-gallery.js"), "utf8");
// LIGNES DE CODE seulement : un commentaire qui CITE « injecter du HTML » ne
// doit pas faire rougir un garde-fou statique.
const APP_GALLERY_CODE = APP_GALLERY
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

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
const WORKFLOW = JSON.stringify({ "3": { class_type: "KSampler", inputs: { seed: 42 } } });
const mediaItems = [
  { id: 1, filename: "a.png", kind: "image", ext: ".png", size: 100, width: 512, height: 512,
    created_at: "2025-01-01T00:00:00Z", subfolder: "shot1", thumb_available: true,
    has_workflow: true, has_prompt: true },
  { id: 2, filename: "b.png", kind: "image", ext: ".png", size: 200, width: 256, height: 256,
    created_at: "2025-01-02T00:00:00Z", subfolder: "shot2", thumb_available: true,
    has_workflow: false, has_prompt: false },
];
const calls = [];
function makeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
let regenMode = "ok";          // 'ok' | 'too_many'
globalThis.fetch = async (url, opts) => {
  url = String(url);
  const method = (opts && opts.method) || "GET";
  calls.push({ url, method, body: opts && opts.body ? JSON.parse(opts.body) : null });
  if (url.indexOf("/api/media?") !== -1) {
    return makeRes(200, { items: mediaItems.slice(), total: 2, total_all: 2, page: 1, limit: 60 });
  }
  if (url.indexOf("/api/media/thumbnails/regenerate") !== -1) {
    if (regenMode === "too_many") {
      return makeRes(400, {
        error: "Régénération 'all' refusée : 4500 médias (max 1000) — passez une liste d'ids",
        code: "thumb_regen_too_many", count: 4500, max: 1000,
      });
    }
    const body = JSON.parse(opts.body);
    const ids = body.all ? mediaItems.map((m) => m.id) : body.ids;
    return makeRes(200, {
      queued: ids.length,
      items: ids.map((id) => ({ id, thumb_rev: 7, thumb: "/api/media/" + id + "/thumbnail?v=7" })),
      skipped: [],
    });
  }
  if (/\/api\/media\/(\d+)\/metadata/.test(url)) {
    const id = parseInt(url.match(/\/api\/media\/(\d+)\/metadata/)[1], 10);
    const it = mediaItems.filter((m) => m.id === id)[0] || mediaItems[0];
    return makeRes(200, {
      id: it.id, filename: it.filename, kind: it.kind, ext: it.ext, size: it.size,
      width: it.width, height: it.height, subfolder: it.subfolder,
      created_at: it.created_at, prompt: "a happy cat",
      workflow: it.has_workflow ? WORKFLOW : "",
    });
  }
  if (url.indexOf("/api/media/folders") !== -1) return makeRes(200, { folders: [{ subfolder: "shot1", count: 1 }], total: 1 });
  if (url.indexOf("/api/media/formats") !== -1) return makeRes(200, { formats: [{ ext: ".png", count: 2 }], total: 2 });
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
const settle = async (times = 12) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };
const paneRoot = () => window.document.querySelector("#gallery-info .holaf-infopane");
const fieldLabels = () => Array.prototype.map.call(
  window.document.querySelectorAll("#gallery-info .holaf-infopane-field-label"), (e) => e.textContent.trim());
const fieldValues = () => Array.prototype.map.call(
  window.document.querySelectorAll("#gallery-info .holaf-infopane-field-value"), (e) => e.textContent.trim());

/* ══ 1. Champs du panneau : Format + Dossier, jamais Modifié ═════════════ */
console.log("1. Champs : Format affiché, « Dossier », aucun « Modifié »");
{
  const fields = AppGallery.infoFields({
    filename: "a.png", kind: "image", ext: ".png", size: 100,
    width: 512, height: 512, subfolder: "shot1", created_at: "2025-01-01T00:00:00Z",
  });
  const labels = fields.map((f) => f.label);
  ok(labels.indexOf("Format") !== -1, "champ « Format » présent");
  eq(fields.filter((f) => f.label === "Format")[0].value, "PNG",
    "Format = extension en majuscules (ext du /metadata)");
  ok(labels.indexOf("Dossier") !== -1, "champ « Dossier » présent");
  eq(labels.indexOf("Sous-dossier"), -1, "« Sous-dossier » RENOMMÉ (plus de libellé historique)");
  eq(labels.indexOf("Modifié"), -1, "AUCUN champ « Modifié » (la base n'a que created_at)");
  eq(labels.indexOf("Modifié le"), -1, "AUCUN champ « Modifié le »");
  ok(labels.indexOf("Ajouté le") !== -1, "« Ajouté le » (created_at) conservé");
  // L'aperçu SYNCHRONE (avant /metadata) expose aussi Format et Dossier.
  const preview = AppGallery.previewFields({ filename: "a.png", kind: "image", ext: ".png", subfolder: "shot1" });
  ok(preview.map((f) => f.label).indexOf("Format") !== -1, "aperçu : Format présent");
  ok(preview.map((f) => f.label).indexOf("Dossier") !== -1, "aperçu : Dossier présent");
  eq(AppGallery.formatLabel(""), "(sans extension)", "extension vide → libellé explicite");
  eq(AppGallery.formatLabel(".webp"), "WEBP", "extension → libellé majuscule");
}

/* ══ 2. Le panneau RÉEL affiche Format (après /metadata) ══════════════════ */
console.log("2. Panneau monté : Format et Dossier visibles");
AppGallery.start();
await settle();
state.grid.selection.set([1]);
await settle();
ok(!!paneRoot(), "panneau d'infos monté");
{
  const labels = fieldLabels();
  ok(labels.indexOf("Format") !== -1, "« Format » affiché dans le panneau");
  const values = fieldValues();
  ok(values.indexOf("PNG") !== -1, "valeur « PNG » affichée (" + values.join(" | ") + ")");
  ok(labels.indexOf("Dossier") !== -1, "« Dossier » affiché dans le panneau");
  ok(values.indexOf("shot1") !== -1, "valeur du dossier affichée");
  eq(labels.indexOf("Sous-dossier"), -1, "plus de « Sous-dossier » dans le panneau");
  eq(labels.indexOf("Modifié"), -1, "aucun « Modifié » dans le panneau");
}

/* ══ 3. Aucun « Charger le workflow » (décision produit) ═════════════════ */
console.log("3. Pas de « Charger le workflow », export .json côté client");
{
  const paneText = paneRoot().textContent;
  ok(!/charger le workflow/i.test(paneText), "M8 : AUCUN libellé « Charger le workflow »");
  ok(!/load workflow/i.test(paneText), "M8 : aucun « Load workflow »");
  ok(!/charger le workflow/i.test(APP_GALLERY.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")),
    "M8 : le JS de l'hôte ne contient aucun libellé « Charger le workflow »");
  ok(!/load workflow/i.test(INDEX_HTML), "M8 : index.html ne propose aucun « Load workflow »");
  // L'option AUTORISÉE existe et télécharge un vrai .json (Blob CLIENT).
  ok(paneText.indexOf("Exporter le workflow") !== -1,
    "option « Exporter le workflow (.json) » proposée");
  eq(AppGallery.downloadWorkflowJson instanceof Function, true, "helper exposé");
  // jsdom n'implémente pas `URL.createObjectURL` : on l'instrumente pour
  // VÉRIFIER le contenu réellement embarqué dans le Blob.
  const blobs = [];
  window.URL.createObjectURL = (b) => { blobs.push(b); return "blob:test/" + blobs.length; };
  window.URL.revokeObjectURL = () => {};
  const okDl = await AppGallery.downloadWorkflowJson(mediaItems[0]);
  eq(okDl, true, "workflow exporté en .json");
  eq(blobs.length, 1, "un Blob JSON a été créé côté client");
  eq(blobs[0].type, "application/json", "type MIME du Blob");
  const text = await blobs[0].text();
  const parsed = JSON.parse(text);
  ok(!!parsed["3"] && parsed["3"].class_type === "KSampler",
    "le .json contient RÉELLEMENT le workflow du média");
  eq(state.lastWorkflowDownload.filename, "a.workflow.json", "nom de fichier .workflow.json");
  eq(await AppGallery.downloadWorkflowJson(mediaItems[1]), false,
    "[négatif] média sans workflow → aucun téléchargement (pas de bouton mort)");
  eq(blobs.length, 1, "[négatif] aucun Blob supplémentaire pour un média sans workflow");
}

/* ══ 4. Regen miniatures : body correct + src suivis (M7) ════════════════ */
console.log("4. Regen miniatures : {ids} / {all} et src suivis via items[].thumb");
{
  // Les vignettes sont chargées : on lit le src AVANT régénération.
  state.grid.render(true);
  await settle();
  const cell = window.document.querySelector('.holaf-grid-surface [data-media-id="1"]');
  ok(!!cell, "cellule du média 1 rendue");
  const imgBefore = cell.querySelector("img.gallery-cell-img");
  ok(!!imgBefore, "vignette présente");
  const srcBefore = imgBefore.getAttribute("src");
  ok(srcBefore.indexOf("/api/media/1/thumbnail?size=") === 0, "URL de vignette historique (sans v=)");

  // 1) Avec SÉLECTION → body { ids: [...] }
  state.grid.selection.set([1]);
  await settle();
  const countListBefore = calls.filter((c) => c.url.indexOf("/api/media?") !== -1).length;
  const data = await AppGallery.regenerateThumbs();
  await settle();
  const regenCalls = calls.filter((c) => c.url.indexOf("/api/media/thumbnails/regenerate") !== -1);
  eq(regenCalls.length, 1, "un seul POST de régénération");
  eq(regenCalls[0].method, "POST", "méthode POST");
  eq(regenCalls[0].url, "/api/media/thumbnails/regenerate", "URL de la route");
  eq(JSON.stringify(regenCalls[0].body), JSON.stringify({ ids: [1] }),
    "body { ids: [1] } quand une sélection existe");
  ok(!!data && data.queued === 1, "réponse appliquée");
  // M7 : le src SUIT la nouvelle révision, sans recharger la liste.
  const cellAfter = window.document.querySelector('.holaf-grid-surface [data-media-id="1"]');
  const srcAfter = cellAfter.querySelector("img.gallery-cell-img").getAttribute("src");
  ok(srcAfter !== srcBefore, "M7 : le src de la vignette a CHANGÉ");
  ok(srcAfter.indexOf("v=7") !== -1, "M7 : le src porte la révision renvoyée (v=7)");
  eq(srcAfter, "/api/media/1/thumbnail?size=256&v=7",
    "M7 : src = items[].thumb suivi, à la taille d'affichage demandée");
  eq(state.collection.at(0).thumb_rev, 7, "item mis à jour (thumb_rev)");
  eq(state.collection.at(0).thumb, "/api/media/1/thumbnail?v=7", "item.thumb = items[].thumb");
  eq(calls.filter((c) => c.url.indexOf("/api/media?") !== -1).length, countListBefore,
    "aucun rechargement de la liste (pas un GET /api/media supplémentaire)");
  eq(AppGallery.thumbUrl({ id: 1, thumb_rev: 7 }, 128), "/api/media/1/thumbnail?size=128&v=7",
    "helper d'URL : la révision entre dans l'URL");
  eq(AppGallery.thumbUrl({ id: 1 }, 128), "/api/media/1/thumbnail?size=128",
    "[non-régression] sans révision, l'URL historique est intacte");

  // 2) Sans sélection → body { all: true }
  state.grid.selection.clear();
  await settle();
  await AppGallery.regenerateThumbs();
  await settle();
  const all = calls.filter((c) => c.url.indexOf("/api/media/thumbnails/regenerate") !== -1).pop();
  eq(JSON.stringify(all.body), JSON.stringify({ all: true }),
    "body { all: true } quand rien n'est sélectionné");
}

/* ══ 5. thumb_regen_too_many : message clair, rien de cassé ══════════════ */
console.log("5. thumb_regen_too_many : message explicite (pas d'erreur muette)");
{
  regenMode = "too_many";
  state.grid.selection.clear();
  await settle();
  const res = await AppGallery.regenerateThumbs();
  await settle();
  eq(res, false, "l'appel échoue proprement (false)");
  const msg = state.lastThumbRegenError || "";
  ok(msg.length > 0, "un message est mémorisé (observable)");
  ok(msg.indexOf("4500") !== -1, "le message cite le NOMBRE réel de médias");
  ok(msg.indexOf("1000") !== -1, "le message cite le MAXIMUM autorisé");
  ok(/sélectionnez/i.test(msg), "le message dit QUOI FAIRE (sélectionner des médias)");
  ok(msg.indexOf("thumb_regen_too_many") === -1, "le code technique n'est pas servi à l'utilisateur");
  eq(state.busy, false, "l'interface n'est pas laissée verrouillée");
  // La vignette affichée garde sa révision précédente (aucune casse visuelle).
  eq(state.collection.at(0).thumb_rev, 7, "révision inchangée après l'échec");
  regenMode = "ok";
}

/* ══ 6. Aucun bouton mort : ni Extraire, ni Injecter ═════════════════════ */
console.log("6. Pas d'« Extraire » ni d'« Injecter » (aucun backend)");
{
  ok(!/extraire/i.test(INDEX_HTML), "M8 : aucun bouton « Extraire » dans index.html");
  ok(!/injecter/i.test(INDEX_HTML), "M8 : aucun bouton « Injecter » dans index.html");
  ok(!/extraire/i.test(APP_GALLERY_CODE), "aucune action « Extraire » dans le JS de la galerie");
  ok(!/injecter/i.test(APP_GALLERY_CODE), "aucune action « Injecter » dans le JS de la galerie");
  // Et chaque action déclarée a bien une route derrière elle.
  ok(INDEX_HTML.indexOf('id="gallery-action-regenerate-thumbs"') !== -1,
    "bouton « Regen miniatures » présent");
  ok(APP_GALLERY.indexOf("'/media/thumbnails/regenerate'") !== -1,
    "route de régénération bien appelée par l'hôte");
}

console.log("\n\u2705 test_gallery_infopane : " + n + " assertions PASSENT");
