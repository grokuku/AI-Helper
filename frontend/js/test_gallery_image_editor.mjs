// Test headless (jsdom) — PHASE P0 : brique `holaf-image-editor` côté front web.
// Usage : node frontend/js/test_gallery_image_editor.mjs   (via ./js/run_js_tests.sh)
//
// La brique `holaf-image-editor` est un module PUR : elle ne pose VOLONTAIREMENT
// aucun global (`window` est interdit dans sa source). La galerie web
// (`app-gallery.js`, script classique) la consomme donc via un ADAPTATEUR
// module (`holaf-image-editor-bridge.js`) chargé par `index.html` AVANT
// `app-gallery.js`.
//
// Contrôles :
//   1. `index.html` charge l'adaptateur en module AVANT `app-gallery.js` ;
//   2. `galleryInit` REFUSE de démarrer si `window.HolafImageEditor` manque
//      (message d'erreur visible, aucun état `started`) ;
//   3. l'adaptateur importe la brique VENDUE et pose un `window.HolafImageEditor`
//      GELÉ, identique au `default` de la brique ;
//   4. échec propre : si le module de la brique est introuvable, l'adaptateur
//      n'expose AUCUN global (aucun fantôme) et l'import échoue explicitement.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_gallery_image_editor");
const HERE = dirname(fileURLToPath(import.meta.url));

let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) { ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")"); }

/* ── 1. Câblage statique de index.html + garde de galleryInit ───────────── */
console.log("1. Câblage statique (index.html + garde galleryInit)");
{
  const html = readFileSync(resolve(HERE, "..", "index.html"), "utf8");
  const bridgeTag = html.match(/<script[^>]*src="\/js\/holaf-image-editor-bridge\.js"[^>]*>/);
  ok(!!bridgeTag, "index.html charge /js/holaf-image-editor-bridge.js");
  ok(/type="module"/.test(bridgeTag[0]), "l'adaptateur est chargé en module (import ESM)");
  ok(html.indexOf("/js/holaf-image-editor-bridge.js") > html.indexOf("/vendor/holaf/holaf-qrcode.js"),
    "adaptateur chargé APRÈS les briques vendorées");
  ok(html.indexOf("/js/holaf-image-editor-bridge.js") < html.indexOf("/js/app-gallery.js"),
    "adaptateur chargé AVANT app-gallery.js (global prêt pour galleryInit)");

  const js = readFileSync(resolve(HERE, "app-gallery.js"), "utf8");
  const init = js.slice(js.indexOf("function galleryInit()"));
  const guard = init.slice(0, init.indexOf("galleryShowError"));
  ok(/window\.HolafImageEditor/.test(guard),
    "galleryInit consulte window.HolafImageEditor dans sa garde de briques");
  ok(/return false/.test(guard), "galleryInit refuse de démarrer si une brique manque");
}

/* ── 2. Démarrage refusé sans la brique, puis accepté avec l'adaptateur ── */
const dom = new JSDOM(`<!doctype html><html><body>
  <div id="tab-gallery">
    <input type="range" id="gallery-thumb-size" min="80" max="300" step="10" value="150">
    <span id="gallery-thumb-size-value"></span>
    <span id="gallery-thumb-resolution"></span>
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
globalThis.safeJson = async (res) => { try { return await res.json(); } catch { return { error: "Erreur serveur " + res.status }; } };
globalThis.fetch = async () => ({
  ok: true, status: 200,
  json: async () => ({ items: [], total: 0, page: 1, limit: 60 }),
  text: async () => JSON.stringify({ items: [], total: 0, page: 1, limit: 60 }),
});

for (const b of ["collection", "thumbcache", "virtual-grid", "viewport", "lightbox", "infopane"]) {
  await import("../vendor/holaf/holaf-" + b + ".js");
}
const brick = await import("../vendor/holaf/holaf-image-editor.js");
await import("./app-gallery.js");
const AppGallery = window.AppGallery;

console.log("2. Garde de galleryInit sans window.HolafImageEditor");
ok(window.HolafImageEditor === undefined, "préalable : la brique NE pose AUCUN global toute seule");
AppGallery.start();
eq(AppGallery.state.started, false, "sans la brique, galleryInit refuse de démarrer");
const errEl = window.document.getElementById("gallery-error");
ok(!errEl.classList.contains("hidden"), "message d'erreur affiché");
ok(/vendor\/holaf/.test(errEl.textContent), "le message nomme la cause (briques vendor/holaf)");

/* ── 3. L'adaptateur pose le module gelé ─────────────────────────────────── */
console.log("3. L'adaptateur pose window.HolafImageEditor");
await import("./holaf-image-editor-bridge.js");
ok(!!window.HolafImageEditor, "window.HolafImageEditor posé par l'adaptateur");
ok(Object.isFrozen(window.HolafImageEditor), "le module exposé est GELÉ");
eq(window.HolafImageEditor, brick.default, "window.HolafImageEditor === default de la brique vendue");
eq(window.HolafImageEditor.VERSION, "0.1.1", "version de la brique image-editor");
eq(typeof window.HolafImageEditor.render, "function", "la fonction render est exposée");
eq(window.HolafImageEditor.EDIT_SCHEMA_VERSION, 2, "schéma .edt v2");
AppGallery.start();
ok(AppGallery.state.started === true, "avec la brique, la galerie démarre");

/* ── 4. Échec propre si le module de la brique est introuvable ──────────── */
console.log("4. Échec propre de l'adaptateur (module introuvable)");
{
  delete window.HolafImageEditor;
  globalThis.window.HolafImageEditor = undefined;
  const src = readFileSync(resolve(HERE, "holaf-image-editor-bridge.js"), "utf8");
  const broken = src.replace(/from\s+["'][^"']+["']/, 'from "./absent-brique-image-editor.js"');
  ok(broken !== src, "mutation : import cassé pour la preuve négative");
  let failed = false;
  try {
    await import("data:text/javascript;base64," + Buffer.from(broken, "utf8").toString("base64"));
  } catch (e) {
    failed = true;
  }
  ok(failed, "module introuvable → l'import de l'adaptateur échoue explicitement");
  ok(window.HolafImageEditor === undefined, "[négatif] aucun global fantôme posé");
}

console.log("\n✅ test_gallery_image_editor : " + n + " assertions PASSENT");
