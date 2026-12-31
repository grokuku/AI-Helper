// ─────────────────────────────────────────────────────────────────────────
// FRONT AI-HELPER — BADGE D'ÉTAT DU TUNNEL DANS L'ONGLET « ComfyUI ».
//
// Modèle ACTUEL : le DESSIN passe par le TUNNEL INVERSE (le pack long-poll
// AI-Helper) ; l'URL du pack n'est plus qu'un REPLI HTTP et l'adresse du pack
// sur le réseau local se règle dans les paramètres de l'application téléphone.
//
// Ce banc vérifie :
//   1. le contrat de l'onglet : les zones du badge sont dans index.html, dans
//      #tab-comfy, et les libellés du nouveau modèle y sont écrits en clair
//      (« rien à configurer ici », « paramètres de l'application téléphone »,
//      « optionnel — repli … même réseau ») ;
//   2. la mise en forme PURE (aucun DOM) : userComfyTunnelSummary /
//      userComfyTunnelAge — actif → « Pack connecté par tunnel » + « vu il y a
//      3 s » ; inactif → « Pack non connecté » + « dernière activité il y a … » ;
//      entrées malformées (absent, chaîne, last_seen non numérique) tolérées ;
//   3. l'AFFICHAGE réel de GET /api/comfy/config : badge vert quand
//      tunnel.active, badge gris sinon ; la dernière activité et le pack_id
//      sont rendus par textContent ;
//   4. l'ÉCHAPPEMENT : un pack_id / une URL hostiles n'injectent AUCUN élément
//      (tout est textContent, jamais d'innerHTML) ;
//   5. le RAFRAÎCHISSEMENT : premier tick à l'ouverture, timer de 5 s, tick
//      sauté quand la modale est fermée ou qu'un autre onglet est affiché,
//      arrêt propre — et un rafraîchissement ne réécrit JAMAIS les champs de
//      saisie en cours (pas d'écrasement de la frappe) ;
//   6. aucune régression : loadUserComfyConfig remplit toujours URL, nom,
//      case « activer » et le masque du jeton.
//
// Le VRAI app-admin.js est exécuté dans jsdom (script classique, eval côté
// fenêtre) avec un serveur factice (fetch) qui simule GET /api/comfy/config.
//
// Usage : node frontend/js/test_admin_comfy_tunnel.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_admin_comfy_tunnel");

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(resolve(HERE, "app-admin.js"), "utf8");
const INDEX_HTML = readFileSync(resolve(HERE, "..", "index.html"), "utf8");

const HTML = `<!doctype html><html lang="fr"><body>
  <div id="modal-user-settings">
    <div id="tab-comfy" class="tab-content">
      <div class="flex gap-2 items-center">
        <span id="user-comfy-tunnel-badge">...</span>
        <span id="user-comfy-tunnel-activity"></span>
      </div>
      <p id="user-comfy-tunnel-pack"></p>
      <input type="text" id="user-comfy-base-url">
      <input type="password" id="user-comfy-token">
      <input type="text" id="user-comfy-label">
      <input type="checkbox" id="user-comfy-enabled">
      <span id="user-comfy-status">...</span>
      <p id="user-comfy-state"></p>
    </div>
  </div>
</body></html>`;

const dom = new JSDOM(HTML, { url: "https://aih.example/", runScripts: "outside-only" });
const { window } = dom;
const doc = window.document;

window.API = "/api";
window.LOCAL_MODE = false;
window.currentUser = { username: "alice", display_name: "Alice", role: "user" };
window.showModal = () => {};
window.confirm = () => true;
window.localStorage.setItem("aih_locale", "fr");
// safeJson vient de app-core.js (script global) : même implémentation.
window.safeJson = async function (res) {
    try { return await res.json(); } catch (e) { return { error: "Erreur serveur " + res.status }; }
};

// ── Serveur factice : GET /api/comfy/config ──────────────────────────────
let comfyPayload = {
    base_url: "https://comfy.mondomaine.fr",
    label: "Mon pack (salon)",
    enabled: true,
    configured: true,
    token: "••••1234",
    token_set: true,
    source: "user",
    effective: { base_url: "https://comfy.mondomaine.fr", source: "user", token_set: true },
    tunnel: { active: false, last_seen: null, pack_id: "" },
};
let fetchCalls = [];

const jsonResponse = (status, obj) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
});

window.fetch = async (url, init) => {
    init = init || {};
    fetchCalls.push({ url, method: init.method || "GET" });
    if (url === "/api/comfy/config" && (init.method || "GET") === "GET") {
        return jsonResponse(200, JSON.parse(JSON.stringify(comfyPayload)));
    }
    return jsonResponse(404, { error: "not found" });
};

// Timers ESPIONNÉS (jamais de vraie horloge : le banc reste instantané).
const intervals = [];
const clearedIntervals = [];
window.setInterval = (fn, ms) => {
    intervals.push({ fn, ms, id: 1000 + intervals.length });
    return 1000 + intervals.length - 1;
};
window.clearInterval = (id) => { clearedIntervals.push(id); };

window.eval(SRC);

const $ = (id) => doc.getElementById(id);
const flush = () => new Promise((r) => setTimeout(r, 10));
const fetchCount = () => fetchCalls.filter((c) => c.url === "/api/comfy/config").length;
const nowSec = () => Date.now() / 1000;

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n += 1; };

// ── 0. Contrat de l'onglet dans index.html ───────────────────────────────
for (const id of ["user-comfy-tunnel-badge", "user-comfy-tunnel-activity", "user-comfy-tunnel-pack"]) {
    ok(INDEX_HTML.indexOf('id="' + id + '"') !== -1, `index.html contient #${id}`);
}
ok(
    INDEX_HTML.indexOf('id="user-comfy-tunnel-badge"') > INDEX_HTML.indexOf('id="tab-comfy"'),
    "le badge du tunnel vit DANS l'onglet #tab-comfy"
);
ok(
    INDEX_HTML.indexOf('id="user-comfy-tunnel-badge"') < INDEX_HTML.indexOf('id="user-comfy-base-url"'),
    "le badge du tunnel est affiché AVANT les champs de repli HTTP"
);
ok(
    INDEX_HTML.indexOf("<b>rien à configurer ici</b>") !== -1,
    "le nouveau modèle est dit en clair : « rien à configurer ici »"
);
ok(
    INDEX_HTML.indexOf("<b>les paramètres de l'application téléphone</b>") !== -1,
    "l'adresse LAN se règle dans les paramètres de l'application téléphone"
);
ok(
    INDEX_HTML.indexOf("URL de mon pack (optionnel)") !== -1,
    "le champ URL est explicitement marqué « optionnel »"
);
ok(
    /Optionnel — <b>repli<\/b> si le PC qui héberge AI-Helper peut joindre le pack \(même réseau\)/.test(INDEX_HTML),
    "l'indice « optionnel — repli si le PC peut joindre le pack (même réseau) » est présent"
);
ok(
    INDEX_HTML.indexOf("passe désormais par le <b>tunnel inverse</b>") !== -1,
    "la section admin « Relais ComfyUI » explique le tunnel inverse et le repli HTTP"
);
// Aucune valeur serveur n'est concaténée dans du HTML pour la zone tunnel.
ok(
    !/innerHTML[^;\n]*user-comfy-tunnel/.test(SRC),
    "la zone tunnel est construite par textContent, jamais par innerHTML"
);

// ── 1. Mise en forme PURE (sans DOM) ─────────────────────────────────────
const T0 = 1700000000;
const S_ACTIVE = window.userComfyTunnelSummary(
    { active: true, last_seen: T0 - 3, pack_id: "pack-salon-1" }, T0);
assert.deepStrictEqual({ ...S_ACTIVE }, {
    active: true,
    label: "Pack connecté par tunnel",
    activity: "vu il y a 3 s",
    pack_id: "pack-salon-1",
}, "tunnel actif : libellé + dernière activité + pack_id");
const S_IDLE = window.userComfyTunnelSummary(
    { active: false, last_seen: T0 - 120, pack_id: "" }, T0);
assert.deepStrictEqual({ ...S_IDLE }, {
    active: false,
    label: "Pack non connecté",
    activity: "dernière activité il y a 2 min",
    pack_id: "",
}, "tunnel inactif : libellé gris + dernière activité");
const S_NEVER = window.userComfyTunnelSummary(
    { active: false, last_seen: null, pack_id: "" }, T0);
assert.strictEqual(S_NEVER.label, "Pack non connecté", "jamais connecté → « Pack non connecté »");
assert.strictEqual(S_NEVER.activity, "", "aucune activité connue → pas de texte d'activité");

// Le PACK a DÉCLARÉ ne pas avoir pu ouvrir le tunnel : la ligne d'activité
// dit POURQUOI (et remplace la date) — c'est le seul endroit où l'utilisateur
// apprend qu'il manque une clé API côté pack.
const S_PACK_KO = window.userComfyTunnelSummary(
    { active: false, last_seen: null, pack_id: "", pack_ready: false,
      pack_reason: "no_api_key" }, T0);
assert.strictEqual(S_PACK_KO.label, "Pack non connecté", "tunnel non démarré → badge gris");
assert.strictEqual(S_PACK_KO.activity,
    "tunnel non démarré côté pack : clé API AI-Helper absente dans le pack",
    "motif déclaré par le pack affiché en clair");
const S_PACK_KO_INCONNU = window.userComfyTunnelSummary(
    { active: false, last_seen: null, pack_id: "", pack_ready: false,
      pack_reason: "code_inconnu" }, T0);
assert.strictEqual(S_PACK_KO_INCONNU.activity,
    "tunnel non démarré côté pack : code_inconnu", "code inconnu rendu littéralement");
const S_PACK_OK = window.userComfyTunnelSummary(
    { active: true, last_seen: T0 - 5, pack_id: "pack-1", pack_ready: true }, T0);
assert.strictEqual(S_PACK_OK.activity, "vu il y a 5 s",
    "pack_ready=true → la date suffit");
const S_PACK_NO_SERVER = window.userComfyTunnelSummary(
    { active: false, last_seen: null, pack_id: "", pack_ready: false,
      pack_reason: "no_server" }, T0);
assert.strictEqual(S_PACK_NO_SERVER.activity,
    "tunnel non démarré côté pack : URL du serveur AI-Helper absente du pack",
    "motif no_server (URL du serveur absente du pack) traduit");

// Unités de l'âge relatif.
assert.strictEqual(window.userComfyTunnelAge(T0 - 0, T0), "0 s", "0 s");
assert.strictEqual(window.userComfyTunnelAge(T0 - 59, T0), "59 s", "secondes < 60");
assert.strictEqual(window.userComfyTunnelAge(T0 - 60, T0), "1 min", "60 s → 1 min");
assert.strictEqual(window.userComfyTunnelAge(T0 - 7200, T0), "2 h", "7200 s → 2 h");
assert.strictEqual(window.userComfyTunnelAge(T0 - 172800, T0), "2 j", "172800 s → 2 j");
assert.strictEqual(window.userComfyTunnelAge(T0 + 30, T0), "0 s", "horodatage futur borné à 0 s");

// Entrées MALFORMÉES tolérées (aucune exception, jamais de faux « actif »).
for (const bad of [undefined, null, "actif", 7, {}, { active: "true" }, { active: 1 }]) {
    const s = window.userComfyTunnelSummary(bad, T0);
    assert.strictEqual(s.active, false, "seul `active === true` rend le badge vert");
    assert.strictEqual(s.label, "Pack non connecté", "entrée malformée → « Pack non connecté »");
    assert.strictEqual(s.activity, "", "entrée malformée → aucune activité");
    assert.strictEqual(s.pack_id, "", "entrée malformée → aucun pack_id");
}
assert.strictEqual(window.userComfyTunnelAge("1700000000", T0), "",
    "last_seen non numérique → ignoré (pas de NaN à l'écran)");
assert.strictEqual(window.userComfyTunnelAge(0, T0), "", "last_seen = 0 → ignoré");

// ── 2. Affichage réel : pack CONNECTÉ par le tunnel ──────────────────────
comfyPayload.tunnel = { active: true, last_seen: nowSec() - 3, pack_id: "pack-salon-1" };
fetchCalls = [];
await window.loadUserComfyConfig();
await flush();
const badge = $("user-comfy-tunnel-badge");
const activity = $("user-comfy-tunnel-activity");
assert.strictEqual(badge.textContent, "Pack connecté par tunnel", "badge actif : texte exact");
ok(/bg-emerald-100/.test(badge.className), "badge actif : fond vert (emerald)");
ok(/text-emerald-600/.test(badge.className), "badge actif : texte vert");
ok(/^vu il y a \d+ s$/.test(activity.textContent), "dernière activité affichée : « vu il y a N s »");
assert.strictEqual($("user-comfy-tunnel-pack").textContent, "Pack : pack-salon-1",
    "pack_id affiché (information publique)");
assert.strictEqual(fetchCount(), 1, "un seul GET /api/comfy/config par chargement");

// Pas de régression : les champs de repli HTTP sont toujours remplis.
assert.strictEqual($("user-comfy-base-url").value, "https://comfy.mondomaine.fr", "URL remplie");
assert.strictEqual($("user-comfy-label").value, "Mon pack (salon)", "nom rempli");
assert.strictEqual($("user-comfy-enabled").checked, true, "case « activer » cochée");
assert.strictEqual($("user-comfy-token").value, "", "le jeton n'est jamais réaffiché en clair");
assert.strictEqual($("user-comfy-token").placeholder, "••••1234", "le masque du jeton est en placeholder");
assert.ok(/votre pack/.test($("user-comfy-state").textContent), "l'état de la source HTTP est conservé");

// ── 3. Affichage réel : pack NON connecté ─────────────────────────────────
comfyPayload.tunnel = { active: false, last_seen: nowSec() - 7200, pack_id: "" };
await window.loadUserComfyConfig();
await flush();
assert.strictEqual(badge.textContent, "Pack non connecté", "badge inactif : texte exact");
ok(/bg-slate-100/.test(badge.className), "badge inactif : fond gris (slate)");
ok(!/emerald/.test(badge.className), "badge inactif : aucune couleur verte");
assert.strictEqual(activity.textContent, "dernière activité il y a 2 h",
    "inactif : la dernière activité est datée");
assert.strictEqual($("user-comfy-tunnel-pack").textContent, "", "aucun pack_id → aucune ligne « Pack : »");

// Tunnel absent de la réponse (serveur plus ancien) → état gris, pas de crash.
comfyPayload.tunnel = undefined;
await window.loadUserComfyConfig();
await flush();
assert.strictEqual(badge.textContent, "Pack non connecté", "tunnel absent → « Pack non connecté »");
assert.strictEqual(activity.textContent, "", "tunnel absent → aucune activité");

// ── 4. ÉCHAPPEMENT : valeurs serveur hostiles ────────────────────────────
const MEAN = '<img src=x onerror="window.__xss=1">';
comfyPayload.tunnel = { active: true, last_seen: nowSec() - 1, pack_id: MEAN };
comfyPayload.base_url = MEAN;
comfyPayload.label = MEAN;
await window.loadUserComfyConfig();
await flush();
assert.strictEqual(doc.querySelector("img"), null, "aucun élément injecté dans la page");
assert.strictEqual(window.__xss, undefined, "aucun script exécuté");
assert.strictEqual($("user-comfy-tunnel-pack").textContent, "Pack : " + MEAN,
    "le pack_id hostile est rendu LITTÉRALEMENT (textContent)");
assert.strictEqual(badge.textContent, "Pack connecté par tunnel", "le badge n'est pas pollué");
assert.strictEqual($("user-comfy-base-url").value, MEAN, "l'URL hostile reste une valeur de champ");

// ── 5. Rafraîchissement : premier tick, 5 s, pause, arrêt ────────────────
comfyPayload.tunnel = { active: false, last_seen: null, pack_id: "" };
$("modal-user-settings").classList.remove("hidden");
$("tab-comfy").classList.remove("hidden");
fetchCalls = [];
intervals.length = 0;
window.startUserComfyTunnelPoll();
await flush();
assert.strictEqual(fetchCount(), 1, "ouverture de l'onglet : premier tick IMMÉDIAT");
assert.strictEqual(badge.textContent, "Pack non connecté",
    "le premier tick reflète l'état INACTIF (badge gris)");
assert.strictEqual(intervals.length, 1, "un seul timer armé");
assert.strictEqual(intervals[0].ms, 5000, "période de rafraîchissement : 5 s");
assert.strictEqual(window.USER_COMFY_TUNNEL_POLL_MS, 5000, "constante de période = 5000 ms");

// Le pack se connecte entre deux ticks : le tick suivant allume le badge.
comfyPayload.tunnel = { active: true, last_seen: nowSec() - 2, pack_id: "pack-salon-1" };
intervals[0].fn();
await flush();
assert.strictEqual(fetchCount(), 2, "tick suivant : nouveau GET");
assert.strictEqual(badge.textContent, "Pack connecté par tunnel", "le tick a bien allumé le badge");
ok(/bg-emerald-100/.test(badge.className), "le tick a bien passé le badge au vert");

// Modale FERMÉE → le tick ne fait AUCUNE requête (pause).
$("modal-user-settings").classList.add("hidden");
intervals[0].fn();
await flush();
assert.strictEqual(fetchCount(), 2, "modale fermée : aucun GET au tick (pause)");

// Modale ouverte mais AUTRE onglet affiché → pause aussi.
$("modal-user-settings").classList.remove("hidden");
$("tab-comfy").classList.add("hidden");
intervals[0].fn();
await flush();
assert.strictEqual(fetchCount(), 2, "autre onglet affiché : aucun GET au tick (pause)");
$("tab-comfy").classList.remove("hidden");

// Arrêt : le timer est démonté, un second arrêt est sans effet.
clearedIntervals.length = 0;
window.stopUserComfyTunnelPoll();
assert.deepStrictEqual(clearedIntervals, [1000], "stop : clearInterval sur le timer armé");
window.stopUserComfyTunnelPoll();
assert.strictEqual(clearedIntervals.length, 1, "stop idempotent (aucun clearInterval en trop)");

// Ré-ouverture : jamais deux timers en parallèle.
intervals.length = 0;
window.startUserComfyTunnelPoll();
window.startUserComfyTunnelPoll();
await flush();
assert.strictEqual(intervals.length, 2, "deux ouvertures → deux timers créés");
assert.strictEqual(clearedIntervals.length, 2, "…mais le premier est TOUJOURS arrêté");
window.stopUserComfyTunnelPoll();

// ── 6. Le tick ne réécrit JAMAIS les champs en cours de saisie ───────────
comfyPayload.tunnel = { active: true, last_seen: nowSec() - 1, pack_id: "pack-salon-1" };
$("user-comfy-base-url").value = "https://en-cours-de-frappe.example";
$("user-comfy-label").value = "Nom en cours";
$("user-comfy-token").value = "jeton-en-cours";
fetchCalls = [];
await window.refreshUserComfyTunnel();
await flush();
assert.strictEqual(fetchCount(), 1, "refreshUserComfyTunnel : un GET");
assert.strictEqual($("user-comfy-base-url").value, "https://en-cours-de-frappe.example",
    "le tick n'écrase pas l'URL en cours de frappe");
assert.strictEqual($("user-comfy-label").value, "Nom en cours", "le tick n'écrase pas le nom");
assert.strictEqual($("user-comfy-token").value, "jeton-en-cours", "le tick n'efface pas le jeton saisi");
assert.strictEqual(badge.textContent, "Pack connecté par tunnel", "…mais il met bien le badge à jour");

// Réseau coupé : pas d'exception, badge inchangé.
const savedFetch = window.fetch;
const savedError = console.error;
console.error = () => {};   // l'erreur réseau est journalisée par le code : on la tait ici
window.fetch = async () => { throw new Error("réseau coupé"); };
const before = badge.textContent;
const res = await window.refreshUserComfyTunnel();
console.error = savedError;
assert.strictEqual(res, null, "erreur réseau → null");
assert.strictEqual(badge.textContent, before, "erreur réseau → badge inchangé");
window.fetch = savedFetch;

console.log(`\n✅ test_admin_comfy_tunnel : ${n} contrôles + 5 groupes PASSENT`);
