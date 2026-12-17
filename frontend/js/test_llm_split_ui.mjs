// Test headless (jsdom) — Configuration LLM ÉCLATÉE en deux sections.
// Usage : node frontend/js/test_llm_split_ui.mjs   (via ./js/run_js_tests.sh)
//
// La modale « Paramètres AI-Helper » (onglet « Provider LLM ») doit présenter
// DEUX sections distinctes :
//   1. FOURNISSEURS — liste (#providers-list) + formulaire (nom, type, URL,
//      clé, client-side, global) ;
//   2. MODÈLES     — liste (#models-list) + formulaire (nom, fournisseur,
//      modèle, vision, contexte, boutons « Lister » / « Détecter »).
//
// Vérifie aussi :
//   - la modale n'est PLUS une colonne étroite centrée de 560 px (règle UI
//     pleine largeur : w-full + grille interne) ;
//   - le <select> de fournisseur est alimenté par /api/llm-providers ;
//   - les <select> d'USAGE (#enhance-preset, #gallery-auto-tag-preset,
//     #bi-llm-preset, #bi-gen-preset) gardent leurs ids et restent alimentés
//     par la façade /api/presets (= les modèles) ;
//   - toute valeur serveur est échappée (escapeHtml).
//
// Contrôles négatifs : retirer une section → § 1 ROUGE ; remettre width:560px
// → § 2 ROUGE ; ne plus alimenter #enhance-preset → § 5 ROUGE ; ne plus
// échapper un nom → § 6 ROUGE.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_llm_split_ui");
const HERE = dirname(fileURLToPath(import.meta.url));
const FRONT = resolve(HERE, "..");
const INDEX_HTML = readFileSync(resolve(FRONT, "index.html"), "utf8");
const APP_FILTERS = readFileSync(resolve(HERE, "app-filters.js"), "utf8");
const APP_GALLERY = readFileSync(resolve(HERE, "app-gallery.js"), "utf8");
const APP_KEYWORDS = readFileSync(resolve(HERE, "app-keywords.js"), "utf8");

let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) {
  ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}

/* ── Page réelle (index.html) exécutée en scripts « outside-only » ───────── */
const dom = new JSDOM(INDEX_HTML, {
  runScripts: "outside-only",
  pretendToBeVisual: true,
  url: "http://localhost/",
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;

const byId = (id) => window.document.getElementById(id);
const htmlOf = (id) => { const el = byId(id); return el ? el.outerHTML : ""; };

/* ── Globals attendus par app-filters.js (scripts classiques) ────────────── */
let lastModal = null;
window.API = "/api";
window.LOCAL_MODE = true;   // vrai le temps de l'eval : pas de timer de sync
window.escapeHtml = (s) => String(s === null || s === undefined ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
window.showModal = (title, msg, type) => { lastModal = { title, msg, type }; };
window.showConfirm = (title, msg, cb) => { if (typeof cb === "function") cb(false); };
window.safeJson = async (res) => { try { return await res.json(); } catch { return {}; } };
window.currentUser = { id: "test-user-123", username: "test", role: "user", settings: {} };
window.makeModalDraggable = () => {};
window.LOCAL_MODE = true;

/* ── Jeu de données + fetch simulé ───────────────────────────────────────── */
const PROVIDERS = [
  { id: 7, user_id: "test-user-123", name: "Mon Fournisseur <b>x</b>", type: "openai",
    base_url: "https://api.example.com", is_global: false, is_client_side: false,
    api_key_set: true, api_key_preview: "••••1234", models_count: 2 },
  { id: 9, user_id: null, name: "Ollama local", type: "ollama",
    base_url: "http://localhost:11434/v1", is_global: true, is_client_side: true,
    api_key_set: false, api_key_preview: "", models_count: 0 },
];
const MODELS = [
  { id: 42, user_id: "test-user-123", name: "DeepSeek <img src=x onerror=alert(1)>",
    provider_id: 7, provider_name: "Mon Fournisseur", provider_base_url: "https://api.example.com",
    model: "deepseek-chat", is_global: false, supports_vision: false, owner_name: "test",
    context_length: 65536, context_source: "auto", context_checked_at: "2026-01-01T00:00:00+00:00" },
  { id: 43, user_id: "test-user-123", name: "Vision", provider_id: 7,
    provider_name: "Mon Fournisseur", provider_base_url: "https://api.example.com",
    model: "gpt-vision", is_global: false, supports_vision: true, owner_name: "test",
    context_length: null, context_source: null, context_checked_at: null },
];
const calls = [];
function makeRes(status, body) {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body),
  };
}
window.fetch = (url, opts = {}) => {
  const method = (opts.method || "GET").toUpperCase();
  const raw = String(url);
  calls.push({ method, url: raw });
  if (raw.indexOf("/llm-providers") !== -1 && raw.indexOf("/models") === -1) {
    return Promise.resolve(makeRes(200, PROVIDERS));
  }
  if (raw.indexOf("/llm-models") !== -1) return Promise.resolve(makeRes(200, MODELS));
  if (raw.indexOf("/presets") !== -1) {
    // Façade : mêmes lignes que les modèles, forme historique.
    return Promise.resolve(makeRes(200, MODELS.map((m) => ({
      id: m.id, user_id: m.user_id, name: m.name, engine: "openai",
      base_url: m.provider_base_url, model: m.model, is_global: m.is_global,
      is_client_side: false, supports_vision: m.supports_vision, owner_name: m.owner_name,
      created_at: "2026-01-01 00:00:00", context_length: m.context_length,
      context_source: m.context_source, context_checked_at: m.context_checked_at,
    }))));
  }
  return Promise.resolve(makeRes(404, { error: "not found" }));
};

/* ── Exécution du script classique dans le realm jsdom ───────────────────── */
window.eval(APP_FILTERS);
window.LOCAL_MODE = false;

const settle = async (times = 12) => { for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0)); };

/* ═══ 1. Les DEUX sections existent ════════════════════════════════════════ */
console.log("1. Deux sections (fournisseurs / modèles)");
{
  ok(!!byId("llm-providers-section"), "section FOURNISSEURS absente (#llm-providers-section)");
  ok(!!byId("llm-models-section"), "section MODÈLES absente (#llm-models-section)");
  const provSection = byId("llm-providers-section");
  const modelSection = byId("llm-models-section");
  ok(provSection !== modelSection, "les deux sections doivent être distinctes");
  // Le formulaire fournisseur porte bien ses champs
  ["provider-form-name", "provider-form-type", "provider-form-url", "provider-form-key",
   "provider-form-global", "provider-form-client"].forEach((id) => {
    ok(!!provSection.querySelector("#" + id), "champ fournisseur manquant : #" + id);
  });
  ok(!!byId("providers-list"), "liste des fournisseurs absente (#providers-list)");
  // Le formulaire modèle porte bien ses champs
  ["model-form-name", "model-form-provider", "model-form-model", "model-form-vision",
   "model-form-context"].forEach((id) => {
    ok(!!modelSection.querySelector("#" + id), "champ modèle manquant : #" + id);
  });
  ok(!!byId("models-list"), "liste des modèles absente (#models-list)");
  // Boutons « Lister » et « Détecter »
  const modelHtml = htmlOf("llm-models-section");
  ok(/onclick="fetchModelsForForm\(\)"/.test(modelHtml), "bouton « Lister » absent de la section modèles");
  ok(/onclick="detectModelContext\(\)"/.test(modelHtml), "bouton « Détecter » absent de la section modèles");
  ok(/onclick="saveProvider\(\)"/.test(htmlOf("llm-providers-section")), "bouton « Sauvegarder » fournisseur absent");
  ok(/onclick="saveModel\(\)"/.test(modelHtml), "bouton « Sauvegarder » modèle absent");
  // Le <select> de fournisseur est bien un SELECT (pas un champ texte)
  eq(byId("model-form-provider").tagName, "SELECT", "#model-form-provider doit être un <select>");
  eq(byId("provider-form-type").tagName, "SELECT", "#provider-form-type doit être un <select>");
}

/* ═══ 2. La modale n'est plus une colonne étroite de 560 px ════════════════ */
console.log("2. Modale pleine largeur");
{
  const modal = byId("usettings-modal");
  ok(!!modal, "#usettings-modal introuvable");
  const style = (modal.getAttribute("style") || "");
  ok(!/560px/.test(style), "#usettings-modal est encore en 560px (colonne étroite)");
  const cls = modal.getAttribute("class") || "";
  ok(/\bw-full\b/.test(cls), "#usettings-modal doit être en pleine largeur (classe w-full)");
  ok(/max-w-\[min\(1280px,96vw\)\]/.test(cls), "#usettings-modal doit être quasi pleine largeur (max-w-[min(1280px,96vw)])");
  // Contenu organisé en GRILLE (jamais une colonne étroite centrée)
  const grid = byId("tab-provider").querySelector("div.grid");
  ok(!!grid, "le contenu de l'onglet Provider LLM doit être organisé en grille");
  ok(/lg:grid-cols-2/.test(grid.getAttribute("class") || ""),
    "la grille doit avoir DEUX colonnes (fournisseurs | modèles)");
  ok(!/mx-auto/.test(byId("tab-provider").getAttribute("class") || ""),
    "le contenu ne doit pas être centré étroitement");
}

/* ═══ 3. Les <select> d'USAGE gardent leurs ids ════════════════════════════ */
console.log("3. Selects d'usage intacts");
{
  ["enhance-preset", "gallery-auto-tag-preset", "bi-llm-preset", "bi-gen-preset"].forEach((id) => {
    const el = byId(id);
    ok(!!el, "select d'usage perdu : #" + id);
    eq(el.tagName, "SELECT", "#" + id + " doit rester un <select>");
  });
  // Ces selects restent alimentés par la façade /presets (aucun changement
  // de contrat côté consommation).
  ok(/fetch\(API \+ '\/presets'\)/.test(APP_FILTERS), "app-filters doit alimenter les selects via /presets");
  ok(/\/presets/.test(APP_GALLERY), "app-gallery doit continuer à lire /presets");
  ok(/\/presets/.test(APP_KEYWORDS), "app-keywords doit continuer à lire /presets");
}

/* ═══ 4. Chargement : sections alimentées par les nouvelles routes ═════════ */
console.log("4. Chargement fournisseurs + modèles");
await window.loadPresets();
await settle();
{
  const providerCalls = calls.filter((c) => c.url.endsWith("/api/llm-providers"));
  ok(providerCalls.length >= 1, "GET /api/llm-providers doit être appelé");
  const modelCalls = calls.filter((c) => c.url.endsWith("/api/llm-models"));
  ok(modelCalls.length >= 1, "GET /api/llm-models doit être appelé");

  // Le <select> de fournisseur liste les fournisseurs
  const sel = byId("model-form-provider");
  const values = Array.prototype.map.call(sel.options, (o) => String(o.value));
  ok(values.indexOf("7") !== -1, "le <select> de fournisseur doit contenir le fournisseur 7");
  ok(values.indexOf("9") !== -1, "le <select> de fournisseur doit contenir le fournisseur 9");
  eq(values[0], "", "la première option du <select> fournisseur reste le placebo vide");
  ok(/Mon Fournisseur/.test(sel.options[1].textContent), "libellé du fournisseur attendu dans le select");

  // La liste des fournisseurs est rendue
  const provList = byId("providers-list");
  ok(provList.children.length === 2, "2 fournisseurs doivent être rendus, got " + provList.children.length);
  ok(/api_key_preview|••••1234/.test(provList.innerHTML), "la vue masquée de la clé (••••1234) doit apparaître");
  ok(provList.innerHTML.indexOf("1234") !== -1, "les 4 derniers chiffres masqués doivent être visibles");

  // La liste des modèles est rendue, avec le fournisseur rattaché
  const modelList = byId("models-list");
  ok(modelList.children.length === 2, "2 modèles doivent être rendus, got " + modelList.children.length);
  ok(/deepseek-chat/.test(modelList.innerHTML), "le nom du modèle doit apparaître");
  ok(/Mon Fournisseur/.test(modelList.innerHTML), "le fournisseur du modèle doit apparaître");
  ok(/👁 vision/.test(modelList.innerHTML), "le badge vision doit apparaître pour un modèle vision");
  ok(/65536/.test(modelList.innerHTML), "la fenêtre de contexte doit apparaître");
}

/* ═══ 5. Les selects d'usage sont toujours alimentés ═══════════════════════ */
console.log("5. Selects d'usage alimentés");
{
  const sel = byId("enhance-preset");
  const values = Array.prototype.map.call(sel.options, (o) => String(o.value));
  ok(values.indexOf("42") !== -1, "#enhance-preset doit contenir le modèle 42");
  ok(values.indexOf("43") !== -1, "#enhance-preset doit contenir le modèle 43");
  eq(values[0], "", "#enhance-preset garde son option vide initiale");
  ok(/deepseek-chat|DeepSeek/.test(sel.options[1].textContent), "libellé du modèle dans #enhance-preset");
}

/* ═══ 6. escapeHtml sur TOUTE valeur serveur ═══════════════════════════════ */
console.log("6. Échappement des valeurs serveur");
{
  const provList = byId("providers-list").innerHTML;
  ok(provList.indexOf("<b>x</b>") === -1, "un nom de fournisseur contenant du HTML doit être échappé");
  ok(provList.indexOf("&lt;b&gt;x&lt;/b&gt;") !== -1, "le nom de fournisseur échappé doit être visible");
  const modelList = byId("models-list").innerHTML;
  ok(modelList.indexOf("<img src=x") === -1, "un nom de modèle contenant du HTML doit être échappé");
  ok(modelList.indexOf("&lt;img") !== -1, "le nom de modèle échappé doit être visible");
}

/* ═══ 7. Câblage : aucun appel à l'ancienne route unique ─────────────────── */
console.log("7. Plus d'écriture sur l'ancienne route unique");
{
  // Les formulaires écrivent sur les NOUVELLES routes (fournisseur / modèle).
  ok(/API \+ '\/llm-providers'/.test(APP_FILTERS), "app-filters doit écrire sur /llm-providers");
  ok(/API \+ '\/llm-models'/.test(APP_FILTERS), "app-filters doit écrire sur /llm-models");
  ok(!/endpoint = '\/presets'/.test(APP_FILTERS), "plus aucun POST/PUT vers l'ancienne route /presets depuis le formulaire");
  ok(!/function checkPresetUrl\(/.test(APP_FILTERS), "l'ancien helper checkPresetUrl doit avoir disparu");
}

console.log("\n✅ test_llm_split_ui : " + n + " assertions OK");
