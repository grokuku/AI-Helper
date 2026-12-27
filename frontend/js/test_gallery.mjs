// Test headless (jsdom) — Onglet « Galerie » du front AI-Helper.
// Usage : node frontend/js/test_gallery.mjs   (via ./js/run_js_tests.sh)
//
// Prouve le CONTRAT D'ADAPTATION de app-gallery.js sur les briques holaf
// VENDUES (vendor/holaf/), SANS jamais en modifier une :
//   1. briques exposées en globals + constantes du slider alignées sur ComfyUI ;
//   2. mapping taille d'affichage -> taille de vignette serveur {128,256,512} ;
//   3. démarrage : grille virtualisée + 1re page /api/media (mock) + compteur ;
//   4. vignettes : URL .../thumbnail?size=… (stratégie 'url', aucun revoke) ;
//   5. slider : change la taille de grille ET la taille demandée au serveur ;
//   6. sélection → panneau d'informations (prompt + workflow copiables) ;
//   6bis. correctifs UX : user-select:none sur la grille (fin de l'overlay
//        jaune) SANS casser compteurs/panneau d'infos, et case à cocher de
//        sélection (vide/cochée) ;
//   7. double-clic → visionneuse (img/vidéo/audio) + navigation ‹/› ;
//   8. états vide / erreur ;
//   9. preuve : les fichiers vendor/holaf/*.js sont BYTE-IDENTIQUES à holaf-lib.
import assert from "node:assert";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery");
const HERE = dirname(fileURLToPath(import.meta.url));

/* ── DOM de l'onglet Galerie (structure minimale attendue par l'adaptateur) ── */
const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <div class="flex items-center gap-2 ml-1">
      <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
      <span id="gallery-thumb-size-value"></span>
      <span id="gallery-thumb-resolution"></span>
      <div id="gallery-fit-toggle" class="gallery-view-toggle" role="group" aria-label="Affichage des vignettes">
        <button type="button" id="gallery-fit-cover" class="gallery-view-btn is-active" aria-pressed="true"
                onclick="gallerySetViewMode('cover')">⛶ Remplir</button>
        <button type="button" id="gallery-fit-contain" class="gallery-view-btn" aria-pressed="false"
                onclick="gallerySetViewMode('contain')">▣ Entière</button>
      </div>
    </div>
    <span id="gallery-selected" class="hidden"></span>
    <span id="gallery-count"></span>
    <div id="gallery-grid"></div>
    <div id="gallery-loading"></div>
    <div id="gallery-empty" class="hidden"></div>
    <div id="gallery-error" class="hidden"></div>
    <!-- VUE « AFFICHAGE GRAND » : conteneur FOURNI à la brique (calque absolu
         au-dessus de la grille). Sans lui, la visionneuse retombe sur l'overlay
         par défaut de la brique. -->
    <div id="gallery-zoom-view" style="display: none">
      <button type="button" id="gallery-zoom-close">✕</button>
      <button type="button" id="gallery-zoom-favorite" class="gallery-lightbox-favorite">☆</button>
      <button type="button" id="gallery-zoom-download">⤓</button>
      <button type="button" id="gallery-zoom-fullscreen">⛶</button>
    </div>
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

// Globals fournis par app-core.js en production (ici substitués/stubbés).
globalThis.API = "/api";
globalThis.LOCAL_MODE = false;
globalThis.$ = (id) => window.document.getElementById(id);
globalThis.safeJson = async (res) => { try { return await res.json(); } catch { return { error: "Erreur serveur " + res.status }; } };

/* ── Géométrie du conteneur de grille (jsdom renvoie 0 par défaut) ────────── */
const gridEl = window.document.getElementById("gallery-grid");
let cw = 600, ch = 400, st = 0;
Object.defineProperty(gridEl, "clientWidth", { configurable: true, get: () => cw });
Object.defineProperty(gridEl, "clientHeight", { configurable: true, get: () => ch });
Object.defineProperty(gridEl, "scrollTop", { configurable: true, get: () => st, set: (v) => { st = Math.max(0, v); } });
gridEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch, x: 0, y: 0, toJSON() {} });

/* ── Jeu de données mocké + fetch simulé (cookie = même-origine implicite) ── */
function makeItem(id) {
  const kind = (id === 3) ? "audio" : (id === 6) ? "video" : "image";
  return {
    id,
    filename: "f" + id + (kind === "audio" ? ".mp3" : kind === "video" ? ".mp4" : ".png"),
    kind,
    size: 1024 * id,
    created_at: "2025-01-02T03:" + String(id % 60).padStart(2, "0") + ":00Z",
    subfolder: "sub",
    thumb_available: kind !== "audio",
    url: "/api/media/" + id + "/download",
    thumb: "/api/media/" + id + "/thumbnail",
  };
}
let mediaItems = [];
for (let i = 1; i <= 120; i++) mediaItems.push(makeItem(i));
let mediaTotal = 120;
let failNext = false;
const fetchCalls = [];

function makeRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}
function metadataFor(id) {
  const it = makeItem(id);
  return {
    id, filename: it.filename, subfolder: "sub", kind: it.kind, ext: "", size: it.size,
    created_at: it.created_at, width: 512, height: 512, ratio: 1,
    duration: it.kind === "audio" ? 12.5 : null, duration_ms: it.kind === "audio" ? 12500 : null,
    codec: it.kind === "video" ? "h264" : null,
    prompt: "a happy cat", workflow: '{"prompt":{"1":{"class_type":"KSampler"}}}',
    has_prompt: true, has_workflow: true,
  };
}
globalThis.fetch = async (url, opts) => {
  url = String(url);
  fetchCalls.push(url);
  if (failNext) { failNext = false; return makeRes(500, { error: "boom" }); }
  const m = url.match(/\/api\/media\/(\d+)\/metadata/);
  if (m) return makeRes(200, metadataFor(parseInt(m[1], 10)));
  if (url.indexOf("/api/media?") !== -1) {
    const u = new URL(url, "http://localhost");
    const page = parseInt(u.searchParams.get("page"), 10) || 1;
    const limit = parseInt(u.searchParams.get("limit"), 10) || 60;
    const start = (page - 1) * limit;
    return makeRes(200, { items: mediaItems.slice(start, start + limit), total: mediaTotal, page, limit });
  }
  return makeRes(404, { error: "not found" });
};

/* ── Chargement des briques (modules) + de l'adaptateur (script classique) ── */
for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
await import("./holaf-image-editor-bridge.js");
await import("./app-gallery.js");

const AppGallery = window.AppGallery;

/* ── Compteur d'assertions ────────────────────────────────────────────────── */
let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) { ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")"); }
const settle = async (times = 8) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };

const surface = () => window.document.querySelector(".holaf-grid-surface");
const cellEl = (i) => window.document.querySelector('.holaf-grid-surface [data-holaf-index="' + i + '"]');
const click = (el, mods = {}) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, shiftKey: !!mods.shift, ctrlKey: !!mods.ctrl }));
const dbl = (el) => el.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));

/* ═══ 1. Adaptateur + constantes alignées sur ComfyUI ═════════════════════ */
console.log("1. Adaptateur & convention de taille (ComfyUI)");
ok(AppGallery && typeof AppGallery.start === "function", "window.AppGallery.start exposé");
const C = AppGallery.constants;
eq(C.DISPLAY_MIN, 80, "display min = 80 (image_viewer_ui.js)");
eq(C.DISPLAY_MAX, 300, "display max = 300");
eq(C.DISPLAY_STEP, 10, "display step = 10");
eq(C.DISPLAY_DEFAULT, 150, "display défaut = 150");
eq(C.THUMB_SIZES.join(","), "128,256,512", "tailles serveur backend (THUMB_SIZES)");

console.log("2. Mapping taille d'affichage -> taille serveur");
eq(AppGallery.serverThumbSize(128), 128, "128 -> 128");
eq(AppGallery.serverThumbSize(80), 128, "80 -> 128");
eq(AppGallery.serverThumbSize(129), 256, "129 -> 256");
eq(AppGallery.serverThumbSize(150), 256, "150 -> 256");
eq(AppGallery.serverThumbSize(256), 256, "256 -> 256");
eq(AppGallery.serverThumbSize(257), 512, "257 -> 512");
eq(AppGallery.serverThumbSize(300), 512, "300 -> 512");
eq(AppGallery.serverThumbSize(9999), 512, "borne haute -> 512");
ok(AppGallery.thumbUrl({ id: 7 }, 256) === "/api/media/7/thumbnail?size=256", "URL vignette");
ok(AppGallery.downloadUrl({ id: 7 }) === "/api/media/7/download", "URL download");

/* ═══ 3. Démarrage : grille + 1re page ════════════════════════════════════ */
console.log("3. Démarrage & première page");
AppGallery.start();
await settle();
ok(!!window.document.querySelector(".holaf-grid-root"), "racine de grille créée");
eq(AppGallery.state.serverSize, 256, "taille serveur initiale = 256 (défaut 150)");
eq(AppGallery.state.collection.total, 120, "total collection = 120");
await settle();
const cells = surface().children.length;
ok(cells > 0 && cells < 120, "rendu virtualisé borné (" + cells + " cellules)");
eq(window.document.getElementById("gallery-count").textContent, "120 médias", "compteur de médias");
ok(window.document.getElementById("gallery-loading").classList.contains("hidden"), "loader masqué après 1re page");
ok(fetchCalls.some((u) => u.indexOf("/api/media?page=1&limit=60") !== -1), "1re page demandée (page=1&limit=60)");

/* ═══ 4. Vignettes (stratégie URL) ════════════════════════════════════════ */
console.log("4. Vignettes");
const img0 = cellEl(0).querySelector(".gallery-cell-img");
eq(img0.getAttribute("src"), "/api/media/1/thumbnail?size=256", "src vignette = size 256 (défaut)");
eq(cellEl(0).querySelector(".gallery-cell-badge").textContent, "🖼️", "badge type image");
const audioCell = cellEl(2);
ok(!!audioCell, "cellule audio (index 2) rendue");
eq(audioCell.querySelector(".gallery-cell-ph").textContent, "🎵", "audio : icône (pas de vignette)");
ok(audioCell.querySelector(".gallery-cell-img").classList.contains("gallery-cell-img--hidden"), "audio : <img> masquée");
ok(!audioCell.querySelector(".gallery-cell-ph").classList.contains("gallery-cell-ph--error"),
  "audio : icône de type, PAS un état d'erreur");
ok(!audioCell.querySelector(".gallery-cell-ph").classList.contains("gallery-cell-ph--pending")
  && !audioCell.querySelector(".gallery-cell-ph").classList.contains("gallery-cell-ph--unavailable"),
  "audio : aucun marqueur d'état (icône de type normale)");

// État d'attente ACTIF et DISTINCT (⏳) : une cellule ne reste jamais vide.
const failImg = cellEl(0).querySelector(".gallery-cell-img");
const failPh = cellEl(0).querySelector(".gallery-cell-ph");
ok(failPh.classList.contains("gallery-cell-ph--pending"), "attente → placeholder --pending actif");
eq(failPh.textContent, "⏳", "attente → glyphe ⏳");
ok(!failPh.classList.contains("gallery-cell-ph--error"), "placeholder d'attente : aucun marqueur d'erreur");
failImg.dispatchEvent(new window.Event("error"));
ok(failPh.classList.contains("gallery-cell-ph--error"), "échec vignette → classe d'erreur distincte");
ok(!failPh.classList.contains("gallery-cell-ph--pending"), "échec → placeholder d'attente retiré");
eq(failPh.textContent, "⚠", "échec vignette → glyphe ⚠");
eq(failPh.title, "Échec du chargement de la vignette", "échec vignette → title explicite");

// Reprise BORNÉE après échec : un <img> en erreur ne se recharge pas seul →
// l'adaptateur retente UNE fois (cache-buster) puis renonce (pas de boucle).
{
  AppGallery.state.grid.render(true);
  await settle();
  const rc = cellEl(1);
  const rim = rc.querySelector(".gallery-cell-img");
  const rph = rc.querySelector(".gallery-cell-ph");
  const base = rim.getAttribute("src");
  ok(!!base && base.indexOf("_retry=") === -1, "URL de vignette initiale sans cache-buster");
  eq(AppGallery.thumbRetryUrl(base, 1), base + "&_retry=1", "cache-buster calculé (URL avec query)");
  eq(AppGallery.thumbRetryUrl("/x", 1), "/x?_retry=1", "cache-buster calculé (URL sans query)");
  rim.dispatchEvent(new window.Event("error"));
  ok(rph.classList.contains("gallery-cell-ph--error"), "échec → état d'erreur affiché");
  await new Promise((r) => setTimeout(r, AppGallery.constants.THUMB_RETRY_MS + 200));
  eq(rim.getAttribute("src"), base + "&_retry=1", "1re erreur → rechargement UNE fois (cache-buster)");
  // 2e échec : borne atteinte, AUCUN nouveau retry.
  rim.dispatchEvent(new window.Event("error"));
  await new Promise((r) => setTimeout(r, AppGallery.constants.THUMB_RETRY_MS + 200));
  eq(rim.getAttribute("src"), base + "&_retry=1", "[négatif] 2e échec → aucun nouveau retry (borné)");
  AppGallery.state.grid.render(true);
  await settle();
}

// Chaque cellule image/vidéo pointe l'URL de SON item avec la taille courante
// (id 3 = audio : pas de src ; id 6 = vidéo : vignette).
for (const idx of [0, 1, 3, 4, 5]) {
  eq(cellEl(idx).querySelector(".gallery-cell-img").getAttribute("src"),
    "/api/media/" + (idx + 1) + "/thumbnail?size=256", "URL vignette de l'item id " + (idx + 1));
}

// Contrôle NÉGATIF du retry borné : un chargement RÉUSSI ne doit déclencher
// AUCUNE reprise (pas de cache-buster parasite, pas d'état d'erreur affiché).
{
  const sc = cellEl(3);
  const sim = sc.querySelector(".gallery-cell-img");
  const sph = sc.querySelector(".gallery-cell-ph");
  const sbase = sim.getAttribute("src");
  eq(sbase, "/api/media/4/thumbnail?size=256", "URL par item avant succès (id 4)");
  sim.dispatchEvent(new window.Event("load"));
  ok(!sim.classList.contains("gallery-cell-img--hidden"), "succès → <img> visible");
  ok(sph.classList.contains("is-hidden"), "succès → placeholder masqué");
  ok(!sph.classList.contains("gallery-cell-ph--error"), "succès → aucun état d'erreur");
  await new Promise((r) => setTimeout(r, AppGallery.constants.THUMB_RETRY_MS + 200));
  eq(sim.getAttribute("src"), sbase, "[négatif] succès → aucun retry déclenché");
  ok(!sph.classList.contains("gallery-cell-ph--error"), "[négatif] succès → toujours pas d'erreur après attente");
}

// Échec TRANSITOIRE puis succès au retry : l'état d'erreur se résorbe.
{
  const tc = cellEl(4);
  const tim = tc.querySelector(".gallery-cell-img");
  const tph = tc.querySelector(".gallery-cell-ph");
  const tbase = tim.getAttribute("src");
  tim.dispatchEvent(new window.Event("error"));
  ok(tph.classList.contains("gallery-cell-ph--error"), "échec transitoire → état d'erreur affiché");
  await new Promise((r) => setTimeout(r, AppGallery.constants.THUMB_RETRY_MS + 200));
  eq(tim.getAttribute("src"), tbase + "&_retry=1", "retry déclenché une fois (cache-buster)");
  tim.dispatchEvent(new window.Event("load"));
  ok(!tim.classList.contains("gallery-cell-img--hidden"), "succès au retry → <img> visible");
  ok(tph.classList.contains("is-hidden"), "succès au retry → placeholder masqué (erreur résorbée)");
}

// Dégradation backend (ex. Pillow absent) : thumb_available=false sur une image
// → état « INDISPONIBLE » distinct de l'échec de chargement (jamais muet).
mediaItems[0].thumb_available = false;
AppGallery.state.grid.render(true);
await settle();
const unavailPh = cellEl(0).querySelector(".gallery-cell-ph");
ok(unavailPh.classList.contains("gallery-cell-ph--unavailable"),
  "thumb_available=false → état « indisponible » distinct");
ok(!unavailPh.classList.contains("gallery-cell-ph--error"),
  "indisponible ≠ échec de chargement (états distincts)");
eq(unavailPh.textContent, "🚫", "indisponible → glyphe explicite 🚫");
ok(/Aucune vignette/.test(unavailPh.title), "indisponible → title explicite");
eq(cellEl(0).querySelector(".gallery-cell-img").getAttribute("src"), null,
  "indisponible → aucune requête de vignette lancée");
mediaItems[0].thumb_available = true;
AppGallery.state.grid.render(true);
await settle();

// VIDÉO sans vignette produisible (extraction impossible côté serveur) : l'état
// affiché est le VISUEL VIDÉO explicite (▶), JAMAIS le triangle d'alerte (⚠)
// ni l'indisponibilité générique (🚫) — une vidéo sans vignette n'est PAS un
// « média corrompu ». La durée est affichée si les métadonnées la connaissent.
{
  const videoIdx = 5; // id 6 = vidéo (cf. makeItem)
  mediaItems[videoIdx].duration_ms = 12500;
  mediaItems[videoIdx].thumb_available = false;
  AppGallery.state.grid.render(true);
  await settle();
  const vc = cellEl(videoIdx);
  const vph = vc.querySelector(".gallery-cell-ph");
  eq(vph.textContent, "▶", "vidéo sans vignette → glyphe vidéo ▶");
  ok(vph.classList.contains("gallery-cell-ph--video"),
    "vidéo sans vignette → classe « vidéo » dédiée");
  ok(!vph.classList.contains("gallery-cell-ph--error"),
    "[négatif] vidéo → JAMAIS le triangle d'alerte ⚠");
  ok(!vph.classList.contains("gallery-cell-ph--unavailable"),
    "[négatif] vidéo → pas l'indisponibilité générique 🚫");
  ok(!vph.classList.contains("gallery-cell-ph--pending"),
    "vidéo sans vignette → placeholder d'attente retiré");
  ok(/^Vidéo/.test(vph.title) && /12\.5/.test(vph.title),
    "vidéo → title explicite avec durée connue (" + vph.title + ")");
  eq(vc.querySelector(".gallery-cell-img").getAttribute("src"), null,
    "vidéo sans vignette → aucune requête de vignette lancée");

  // Rétablissement : la vignette est de nouveau demandée.
  mediaItems[videoIdx].thumb_available = true;
  AppGallery.state.grid.render(true);
  await settle();
  eq(cellEl(videoIdx).querySelector(".gallery-cell-img").getAttribute("src"),
    "/api/media/6/thumbnail?size=256", "vidéo restaurée → vignette re-demandée");
}

// VIDÉO dont la vignette ÉCHOUE au chargement (source illisible, délai, HTTP
// non-2xx côté serveur) : repli sur le visuel VIDÉO ▶, PAS le triangle ⚠.
// Contrôle négatif : une IMAGE en échec garde bien l'état ⚠ (média corrompu).
{
  const videoIdx = 5;
  const vc = cellEl(videoIdx);
  const vim = vc.querySelector(".gallery-cell-img");
  const vph = vc.querySelector(".gallery-cell-ph");
  vim.dispatchEvent(new window.Event("error"));
  ok(vph.classList.contains("gallery-cell-ph--video"),
    "échec de vignette VIDÉO → visuel vidéo ▶ (jamais ⚠)");
  eq(vph.textContent, "▶", "échec vidéo → glyphe ▶");
  ok(!vph.classList.contains("gallery-cell-ph--error"),
    "[négatif] échec vidéo → jamais le triangle ⚠");
  ok(!vph.classList.contains("gallery-cell-ph--unavailable"),
    "[négatif] échec vidéo → pas l'indisponibilité 🚫");
  // 2e échec (retry déjà consommé) → toujours ▶, aucune boucle ni alerte.
  vim.dispatchEvent(new window.Event("error"));
  ok(cellEl(videoIdx).querySelector(".gallery-cell-ph").classList.contains("gallery-cell-ph--video"),
    "[négatif] 2e échec vidéo → toujours ▶ (aucune boucle)");

  // Contrôle négatif : une IMAGE en échec affiche bien ⚠ (comportement inchangé).
  const ic = cellEl(1);
  const iim = ic.querySelector(".gallery-cell-img");
  const iph = ic.querySelector(".gallery-cell-ph");
  iim.dispatchEvent(new window.Event("error"));
  ok(iph.classList.contains("gallery-cell-ph--error"),
    "[négatif] échec IMAGE → état ⚠ conservé (média corrompu distinct)");
  eq(iph.textContent, "⚠", "[négatif] échec IMAGE → glyphe ⚠");
  AppGallery.state.grid.render(true);
  await settle();
}

// Borne d'attente : un chargement qui ne se conclut JAMAIS (ni load ni error,
// ex. requête réseau figée / stockage bloqué) bascule en état d'ERREUR
// explicite — plus de cellule vide indéfiniment.
{
  const prevMs = AppGallery.state.thumbPendingMs;
  AppGallery.state.thumbPendingMs = 50;
  AppGallery.state.grid.render(true);
  const hc = cellEl(1);
  const hph = hc.querySelector(".gallery-cell-ph");
  ok(hph.classList.contains("gallery-cell-ph--pending"), "attente → placeholder ⏳ avant la borne");
  await new Promise((r) => setTimeout(r, 250));
  ok(hph.classList.contains("gallery-cell-ph--error"), "délai dépassé → état d'ERREUR explicite");
  ok(!hph.classList.contains("is-hidden"), "délai dépassé → indicateur d'erreur VISIBLE");
  eq(hph.textContent, "⚠", "délai dépassé → glyphe ⚠");
  AppGallery.state.thumbPendingMs = prevMs;
  AppGallery.state.grid.render(true);
  await settle();
  // Contrôle NÉGATIF : une fois la borne rétablie (20 s), pas d'erreur parasite.
  ok(!cellEl(1).querySelector(".gallery-cell-ph").classList.contains("gallery-cell-ph--error"),
    "[négatif] borne rétablie → pas de faux échec immédiat");
}

/* ═══ 5. Slider : grille + taille serveur ═════════════════════════════════ */
console.log("5. Slider de taille");
AppGallery.setDisplaySize(100);
eq(AppGallery.state.displaySize, 100, "displaySize = 100");
eq(AppGallery.state.serverSize, 128, "serverSize = 128");
eq(window.document.getElementById("gallery-thumb-size-value").textContent, "100 px", "libellé taille");
eq(window.document.getElementById("gallery-thumb-resolution").textContent, "vignettes 128 px", "badge résolution");
await settle();
eq(cellEl(0).querySelector(".gallery-cell-img").getAttribute("src"), "/api/media/1/thumbnail?size=128", "vignette re-demandée en 128");
eq(window.document.getElementById("gallery-thumb-size").value, "100", "slider synchronisé à 100");

AppGallery.setDisplaySize(300);
eq(AppGallery.state.serverSize, 512, "300 -> serverSize 512");
await settle();
eq(cellEl(0).querySelector(".gallery-cell-img").getAttribute("src"), "/api/media/1/thumbnail?size=512", "vignette re-demandée en 512");
AppGallery.setDisplaySize(1000);
eq(AppGallery.state.displaySize, 300, "clamp haut à 300");
AppGallery.setDisplaySize(0);
eq(AppGallery.state.displaySize, 80, "clamp bas à 80");
AppGallery.setDisplaySize(150);
await settle();

/* ═══ 5bis. Affichage des vignettes : Remplir ⇄ Entière ══════════════════ */
console.log("5bis. Bascule d'affichage Remplir/Entière");
{
  const coverBtn = window.document.getElementById("gallery-fit-cover");
  const containBtn = window.document.getElementById("gallery-fit-contain");
  const toggle = window.document.getElementById("gallery-fit-toggle");
  const sliderEl = window.document.getElementById("gallery-thumb-size");
  const gridEl0 = window.document.getElementById("gallery-grid");
  const MODE_KEY = AppGallery.constants.VIEW_MODE_KEY;
  const MODE_CLASS = AppGallery.constants.VIEW_MODE_CLASS;

  // Présence + voisinage immédiat du slider de taille (rangée de la toolbar).
  ok(!!toggle && !!coverBtn && !!containBtn, "bascule à deux états présente (Remplir / Entière)");
  eq(toggle.parentElement, sliderEl.parentElement, "bascule DANS la rangée du slider de taille");
  eq(AppGallery.constants.VIEW_MODES.join(","), "cover,contain", "modes exposés = cover,contain");

  // DÉFAUT = comportement HISTORIQUE (rempli/recadré, object-fit:cover).
  eq(AppGallery.state.viewMode, "cover", "défaut = 'cover' (rempli/recadré)");
  eq(AppGallery.constants.VIEW_MODE_DEFAULT, "cover", "défaut documenté = cover");
  ok(!gridEl0.classList.contains(MODE_CLASS), "défaut : aucune classe « Entière » sur la grille");
  ok(coverBtn.classList.contains("is-active"), "défaut : bouton Remplir actif");
  eq(coverBtn.getAttribute("aria-pressed"), "true", "défaut : aria-pressed Remplir = true");
  eq(containBtn.getAttribute("aria-pressed"), "false", "défaut : aria-pressed Entière = false");
  eq(window.localStorage.getItem(MODE_KEY), null, "défaut : aucun choix utilisateur mémorisé");

  // Bascule « Entière » : classe de grille + état des boutons, SANS réseau.
  const fetchesBeforeMode = fetchCalls.length;
  const srcBefore = cellEl(0).querySelector(".gallery-cell-img").getAttribute("src");
  AppGallery.setViewMode("contain");
  await settle();
  ok(gridEl0.classList.contains(MODE_CLASS), "Entière : classe posée sur la grille (pilote object-fit)");
  eq(AppGallery.state.viewMode, "contain", "état viewMode = contain");
  ok(containBtn.classList.contains("is-active") && !coverBtn.classList.contains("is-active"),
    "Entière : bouton actif basculé (état VISIBLE)");
  eq(containBtn.getAttribute("aria-pressed"), "true", "Entière : aria-pressed = true");
  eq(coverBtn.getAttribute("aria-pressed"), "false", "Entière : aria-pressed Remplir = false");
  eq(window.localStorage.getItem(MODE_KEY), "contain", "choix persisté (localStorage)");
  eq(fetchCalls.length, fetchesBeforeMode, "[réseau] bascule SANS le moindre fetch");
  eq(cellEl(0).querySelector(".gallery-cell-img").getAttribute("src"), srcBefore,
    "[réseau] aucune vignette rechargée (même URL, aucun re-rendu imposé)");

  // Retour « Remplir » : tout revient à l'état par défaut.
  const fetchesBeforeBack = fetchCalls.length;
  AppGallery.setViewMode("cover");
  await settle();
  ok(!gridEl0.classList.contains(MODE_CLASS), "Remplir : classe retirée de la grille");
  eq(window.localStorage.getItem(MODE_KEY), "cover", "retour persisté (localStorage)");
  ok(coverBtn.classList.contains("is-active") && !containBtn.classList.contains("is-active"),
    "Remplir : bouton actif rétabli");
  eq(fetchCalls.length, fetchesBeforeBack, "[réseau] retour SANS fetch");

  // Valeurs inconnues / absentes → repli sur le DÉFAUT (contrôle négatif).
  eq(AppGallery.normalizeViewMode("zzz"), "cover", "[négatif] mode inconnu → défaut cover");
  eq(AppGallery.normalizeViewMode(undefined), "cover", "[négatif] mode absent → défaut cover");
  window.localStorage.setItem(MODE_KEY, "zzz");
  eq(AppGallery.readViewMode(), "cover", "[négatif] valeur stockée invalide → défaut cover");
  window.localStorage.setItem(MODE_KEY, "contain");
  eq(AppGallery.readViewMode(), "contain", "valeur stockée valide → relue telle quelle (persistance)");
  window.localStorage.removeItem(MODE_KEY);

  // Non-régression : le slider et la sélection restent opérationnels.
  AppGallery.setViewMode("contain");
  AppGallery.setDisplaySize(200);
  eq(AppGallery.state.displaySize, 200, "[non-régression] slider de taille toujours fonctionnel");
  eq(AppGallery.state.viewMode, "contain", "[non-régression] le slider ne touche pas au mode d'affichage");
  AppGallery.setDisplaySize(150);
  await settle();
  click(cellEl(0));
  await settle();
  ok(AppGallery.state.selectionIds.length >= 1, "[non-régression] sélection toujours fonctionnelle en mode Entière");
  AppGallery.clearSelection();
  AppGallery.setViewMode("cover");
  window.localStorage.removeItem(MODE_KEY);
}

/* ═══ 5ter. Anti-débordement de la grille (structure + CSS) ═══════════════ */
console.log("5ter. Anti-débordement (structure index.html + CSS)");
{
  const html = readFileSync(resolve(HERE, "..", "index.html"), "utf8");
  // Cause mesurée au navigateur : la brique HolafGrid calcule ses colonnes sur
  // `container.clientWidth` (PADDING INCLUS) alors que sa surface vit dans la
  // boîte de CONTENU → le padding doit vivre sur une ENVELOPPE, jamais sur
  // #gallery-grid (sinon 2×padding de débordement + scrollbar horizontale).
  ok(/<div class="absolute inset-0 p-3">\s*<div id="gallery-grid" class="w-full h-full overflow-y-auto"><\/div>/.test(html),
    "le padding de la galerie est porté par l'ENVELOPPE, pas par le conteneur de la brique");
  const gridTag = (html.match(/<div[^>]*id="gallery-grid"[^>]*>/) || [""])[0];
  ok(gridTag.length > 0, "#gallery-grid présent dans index.html");
  ok(!/\bp-3\b/.test(gridTag), "[négatif] AUCUN padding sur #gallery-grid (conteneur de la brique)");
  ok(/<div class="flex-1 relative min-w-0">/.test(html),
    "zone galerie rétrécissable sous sa taille de contenu (min-w-0)");
  ok(/id="gallery-side"[^>]*class="shrink-0[^"]*"/.test(html),
    "colonne droite à largeur garantie (shrink-0) — jamais recouverte par la grille");

  // CSS : gouttière réservée (le scrollbar ne peut plus invalider le layout
  // sans notifier la brique — son ResizeObserver observe la border-box) + la
  // règle qui pilote object-fit pour le mode « Entière ».
  const css = readFileSync(resolve(HERE, "..", "css", "app.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const decls = (needle) => {
    let out = "";
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(css))) {
      const hit = m[1].split(",").map((s) => s.trim()).some((s) =>
        s === needle || s.indexOf(needle + " ") === 0 || s.indexOf(needle + ":") === 0);
      if (hit) out += m[2] + ";";
    }
    return out;
  };
  ok(/scrollbar-gutter\s*:\s*stable/.test(decls("#gallery-grid")),
    "gouttière de scrollbar RÉSERVÉE sur la grille (layout stable)");
  ok(/object-fit\s*:\s*contain/.test(decls("#gallery-grid.gallery-grid--contain .gallery-cell-img")),
    "mode Entière : object-fit contain ciblé (classe de grille)");
  ok(/object-fit\s*:\s*cover/.test(decls(".gallery-cell-img")),
    "[non-régression] défaut object-fit:cover conservé");
  ok(!/object-fit\s*:\s*contain/.test(decls(".gallery-cell-img")),
    "[négatif] contain n'est PAS le défaut (mode opt-in)");

  // La bascule est bien câblée dans la rangée du slider (index.html).
  const row = (html.match(/<div class="flex items-center gap-2 ml-1">[\s\S]*?<\/div>\s*<\/div>/) || [""])[0];
  ok(/id="gallery-fit-cover"/.test(row) && /id="gallery-fit-contain"/.test(row),
    "bascule présente dans la rangée du slider (index.html)");
  ok(/onclick="gallerySetViewMode\('cover'\)"/.test(html)
    && /onclick="gallerySetViewMode\('contain'\)"/.test(html),
    "boutons câblés au global du front (onclick : gallerySetViewMode)");
  const js = readFileSync(resolve(HERE, "app-gallery.js"), "utf8");
  ok(/^function gallerySetViewMode\(/m.test(js),
    "gallerySetViewMode déclaré au niveau du fichier (global des scripts classiques)");
}

/* ═══ 6. Sélection → panneau d'informations ══════════════════════════════ */
console.log("6. Sélection & panneau d'informations");
click(cellEl(0));
await settle();
eq(AppGallery.state.selectionIds.length, 1, "1 média sélectionné");
eq(window.document.getElementById("gallery-selected").textContent, "1 sélectionné", "libellé sélection");
await settle();
const paneRoot = window.document.querySelector("#gallery-info .holaf-infopane");
ok(!!paneRoot, "panneau d'infos monté");
const textareas = paneRoot.querySelectorAll("textarea.holaf-infopane-text");
ok(textareas.length >= 2, "blocs prompt + workflow présents (" + textareas.length + ")");
const blockTexts = Array.prototype.map.call(textareas, (t) => t.value);
ok(blockTexts.indexOf("a happy cat") !== -1, "prompt copiable affiché");
ok(blockTexts.some((v) => v.indexOf('"class_type": "KSampler"') !== -1), "workflow JSON pretty affiché");
eq(paneRoot.querySelectorAll(".holaf-infopane-copy-button").length, 2, "2 boutons copier (prompt + workflow)");
ok(!paneRoot.textContent.match(/Load workflow|Charger le workflow/i), "AUCUN bouton « Load workflow »");
ok(fetchCalls.some((u) => u.indexOf("/api/media/1/metadata") !== -1), "metadata demandée pour le média 1");
const fieldValues = Array.prototype.map.call(paneRoot.querySelectorAll(".holaf-infopane-field-value"), (e) => e.textContent).join(" | ");
ok(fieldValues.indexOf("512 × 512 px") !== -1, "résolution 512 × 512 px");
ok(fieldValues.indexOf("Image") !== -1, "type Image");

/* ═══ 6bis. UX : user-select + case à cocher de sélection ════════════════ */
console.log("6bis. Correctifs UX (user-select, case à cocher)");
{
  // Règles CSS de l'hôte : parseur minimal (bloc → sélecteurs + déclarations).
  // Les commentaires sont retirés AVANT parsing (ils peuvent contenir du texte
  // et des virgules, voire « user-select » en prose).
  const css = readFileSync(resolve(HERE, "..", "css", "app.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const decls = (needle) => {
    let out = "";
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(css))) {
      const hit = m[1].split(",").map((s) => s.trim()).some((s) =>
        s === needle || s.indexOf(needle + " ") === 0 || s.indexOf(needle + ":") === 0);
      if (hit) out += m[2] + ";";
    }
    return out;
  };
  const gridCss = decls("#gallery-grid");
  ok(/user-select\s*:\s*none/.test(gridCss), "[point 1] user-select:none sur la grille (fin de l'overlay jaune)");
  ok(/-webkit-user-select\s*:\s*none/.test(gridCss), "[point 1] -webkit-user-select:none sur la grille");
  ok(/user-select\s*:\s*none/.test(decls(".gallery-cell")), "[point 1] user-select:none sur la cellule");
  const infoCss = decls("#gallery-info");
  ok(/user-select\s*:\s*text/.test(infoCss), "[point 1] panneau d'infos explicitement sélectionnable (copie prompt/workflow)");
  ok(!/user-select\s*:\s*none/.test(infoCss), "[négatif] le panneau d'infos n'est PAS en user-select:none");
  // Contrôle négatif : la règle ne doit pas être GLOBALE (html/body/*).
  {
    let globalNone = false;
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(css))) {
      const sels = m[1].split(",").map((s) => s.trim());
      if (sels.some((s) => s === "*" || s === "html" || s === "body" || s === ":root")
          && /user-select\s*:\s*none/.test(m[2])) globalNone = true;
    }
    ok(!globalNone, "[négatif] aucun user-select:none global (html/body/*)");
  }
  // Compteurs / libellés utiles HORS grille → jamais affectés par la règle.
  const gridEl = window.document.getElementById("gallery-grid");
  ok(!gridEl.contains(window.document.getElementById("gallery-count")), "[négatif] compteur de médias hors grille (non affecté)");
  ok(!gridEl.contains(window.document.getElementById("gallery-selected")), "[négatif] libellé de sélection hors grille (non affecté)");
  ok(!gridEl.contains(paneRoot), "[négatif] panneau d'infos hors grille (reste copiable)");
  eq(cellEl(0).querySelector(".gallery-cell-img").draggable, false, "[point 1] vignette non draggable (drag natif neutralisé)");
  // Case à cocher : style hôte présent (boîte custom + état coché rempli).
  ok(/appearance\s*:\s*none/.test(decls(".gallery-cell-check")), "[point 3] case custom (appearance:none) → contraste maîtrisé");
  ok(/border/.test(decls(".gallery-cell-check")), "[point 3] case bordée (visible sur vignette claire comme sombre)");
  ok(/background-color\s*:\s*var\(--accent\)/.test(decls(".gallery-cell-check:checked")), "[point 3] état coché rempli à la couleur du thème (var(--accent))");
}
// (3) Case à cocher dans la cellule : vide/cochée reflète la sélection.
{
  AppGallery.clearSelection();
  await settle();
  const c0 = cellEl(0).querySelector(".gallery-cell-check");
  ok(!!c0, "[point 3] case à cocher présente dans la cellule (haut gauche)");
  eq(c0 && c0.type, "checkbox", "[point 3] case = <input type=checkbox>");
  eq(c0 && c0.checked, false, "[point 3] case VIDE quand non sélectionné");
  click(cellEl(0));
  await settle();
  eq(c0.checked, true, "[point 3] case COCHÉE quand sélectionnée");
  AppGallery.clearSelection();
  await settle();
  eq(c0.checked, false, "[point 3] case redevenue vide après désélection");
  ok(!!cellEl(0).querySelector(".gallery-cell-badge"), "[négatif] badge de TYPE conservé (information non perdue)");
}

/* ═══ 7. Double-clic → visionneuse ═══════════════════════════════════════ */
console.log("7. Visionneuse (lightbox)");
dbl(cellEl(1));
await settle(12);
ok(AppGallery.state.lightbox.isOpen(), "visionneuse ouverte au double-clic");
eq(AppGallery.state.lightbox.current().id, 2, "média courant = 2");
// La vue « affichage grand » est le conteneur FOURNI de la colonne centrale
// (#gallery-zoom-view) — PAS l'overlay modal par défaut de la brique.
const overlay = window.document.getElementById("gallery-zoom-view");
ok(!!overlay && overlay.style.display !== "none", "vue zoom (affichage grand) visible");
ok(!window.document.querySelector(".holaf-lightbox-overlay"), "aucun overlay modal pour la vue zoom");
const bigImg = overlay.querySelector("img.gallery-lightbox-img");
ok(!!bigImg, "média <img> rendu par renderMedia");
eq(bigImg.getAttribute("src"), "/api/media/2/download", "URL download dans la visionneuse");
await AppGallery.state.lightbox.navigate(1);
await settle(4);
eq(AppGallery.state.lightbox.current().id, 3, "navigation › = média suivant (3)");
await AppGallery.state.lightbox.navigate(-1);
await settle(4);
eq(AppGallery.state.lightbox.current().id, 2, "navigation ‹ = média précédent (2)");

AppGallery.state.lightbox.close();
await settle(2);
await AppGallery.state.lightbox.openZoom(mediaItems[5]); // id 6 (vidéo)
await settle(6);
const vid = window.document.querySelector("video.gallery-lightbox-video");
ok(!!vid, "média <video> rendu");
eq(vid.controls, true, "<video controls>");
eq(vid.getAttribute("src"), "/api/media/6/download", "src vidéo = download");
AppGallery.state.lightbox.close();
await settle(2);
await AppGallery.state.lightbox.openZoom(mediaItems[2]); // id 3 (audio)
await settle(6);
const aud = window.document.querySelector("audio.gallery-lightbox-audio");
ok(!!aud, "média <audio> rendu");
eq(aud.controls, true, "<audio controls>");
AppGallery.state.lightbox.close();
await settle(2);

/* ═══ 8. États vide / erreur ═════════════════════════════════════════════ */
console.log("8. États vide & erreur");
mediaItems = []; mediaTotal = 0;
AppGallery.refresh();
await settle(12);
ok(!window.document.getElementById("gallery-empty").classList.contains("hidden"), "état VIDE affiché (total 0)");
ok(window.document.getElementById("gallery-loading").classList.contains("hidden"), "loader masqué en état vide");

mediaItems = [];
for (let i = 1; i <= 120; i++) mediaItems.push(makeItem(i));
mediaTotal = 120;
failNext = true;
AppGallery.refresh();
await settle(12);
ok(!window.document.getElementById("gallery-error").classList.contains("hidden"), "état ERREUR affiché (HTTP 500)");
ok(window.document.getElementById("gallery-error").textContent.indexOf("Erreur") !== -1, "message d'erreur présent");

/* ═══ 8bis. Auto-rafraîchissement (poll léger) ════════════════════════════ */
console.log("8bis. Auto-rafraîchissement (poll)");
// Déterminisme : la suite est longue (~10 s) et le poll automatique
// (setTimeout récurrent de 10 s) peut tirer un tick INTERMÉDIAIRE pendant cette
// section, faussant le comptage de requêtes. On arrête le timer automatique
// ici : les assertions ci-dessous pilotent le poll MANUELLEMENT (pollNow) et le
// test du timer réel vit dans test_gallery_poll.mjs.
AppGallery.pollStop();
ok(typeof AppGallery.pollNow === "function", "AppGallery.pollNow exposé");
eq(AppGallery.constants.POLL_MS, 10000, "intervalle de poll = 10 s");
eq(AppGallery.constants.POLL_LIMIT, 30, "limite de la requête de tête = 30");
// Retour à un état sain (la section 8 a laissé la liste vide/erreur).
mediaItems = [];
for (let i = 1; i <= 120; i++) mediaItems.push(makeItem(i));
mediaTotal = 120;
AppGallery.refresh();
await settle(12);
eq(AppGallery.state.collection.total, 120, "état sain rétabli avant poll");
const fetchesBeforePoll = fetchCalls.length;
// Un média arrive de l'extérieur (node ComfyUI) : tête + total changent.
mediaItems.unshift(makeItem(999));
mediaTotal = 121;
AppGallery.pollNow();
await settle(15);
eq(AppGallery.state.collection.total, 121, "poll a détecté le nouveau média et rechargé");
ok(fetchCalls.length > fetchesBeforePoll, "poll a bien interrogé le serveur");
// Contrôle négatif : sans changement, le poll ne relance PAS la liste.
const fetchesBeforeNoop = fetchCalls.length;
AppGallery.pollNow();
await settle(15);
eq(AppGallery.state.collection.total, 121, "[négatif] aucun changement → total stable");
ok(fetchCalls.length === fetchesBeforeNoop + 1, "[négatif] poll = 1 seule requête de tête (pas de reload)");
AppGallery.pollStop();

/* ═══ 9. Preuve : AUCUNE brique modifiée ════════════════════════════════ */
console.log("9. Briques non modifiées (vendor == holaf-lib)");
const LIB = "/projects/holaf-lib/js/";
const pairs = [
  ["holaf-collection.js", "holaf-collection.js"],
  ["holaf-thumbcache.js", "holaf-thumbcache.js"],
  ["holaf-virtual-grid.js", "holaf-virtual-grid.js"],
  ["holaf-viewport.js", "holaf-viewport.js"],
  ["holaf-lightbox.js", "holaf-lightbox.js"],
  ["holaf-infopane.js", "holaf-infopane.js"],
];
if (existsSync(LIB)) {
  let identical = 0;
  for (const [local, lib] of pairs) {
    const a = readFileSync(resolve(HERE, "..", "vendor", "holaf", local), "utf8");
    const b = readFileSync(LIB + lib, "utf8");
    if (a === b) identical++;
  }
  eq(identical, pairs.length, "les " + pairs.length + " briques vendor sont byte-identiques à holaf-lib");
} else {
  console.log("  (holaf-lib introuvable → preuve d'identité ignorée)");
}

console.log("\n✅ test_gallery : " + n + " assertions PASSENT");
