// ─────────────────────────────────────────────────────────────────────────
// FRONT AI-HELPER — liste des MEMBRES : dernière visite / dernière activité.
//
// Deux informations DISTINCTES, jamais fusionnées :
//   - « Dernière visite »         : last_seen_web_at (cookie de session),
//     avec repli sur last_login (connexion Discord) pour les comptes créés
//     AVANT l'ajout de la colonne ;
//   - « Dernière activité nodes » : last_seen_api_at (requêtes Bearer).
//
// Affichage RELATIF en français (« il y a 3 min », « il y a 2 h », « hier »,
// « il y a 12 jours », « jamais ») et date ABSOLUE dans l'attribut `title`.
// Aucun « undefined », aucun « Invalid Date », aucun « 1970 » pour un NULL.
//
// Ce banc exécute le VRAI fichier app-admin.js dans jsdom (script classique,
// eval côté fenêtre) avec un fetch factice qui simule GET /api/admin/users.
//
// Contrôles négatifs par mutation (chacun tue un test ci-dessous) :
//   - M7  NULL rendu comme 1970 (au lieu de « jamais ») → §2/§3 ;
//   - M10 escapeHtml retiré sur le pseudo → §4 (le HTML injecté apparaît) ;
//   - un title sans date absolue (chaîne vide / « Invalid Date ») → §2 ;
//   - un libellé unique fusionné (perte d'une des deux informations) → §1.
//
// Usage : node frontend/js/test_admin_users_activity.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_admin_users_activity");

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(resolve(HERE, "app-admin.js"), "utf8");

const HTML = `<!doctype html><html lang="fr"><body>
    <div id="admin-users-list"></div>
</body></html>`;

const dom = new JSDOM(HTML, { url: "https://aih.example/", runScripts: "outside-only" });
const { window } = dom;
const doc = window.document;

window.API = "/api";
window.currentUser = { id: "admin-1", username: "admin" };
window.showModal = () => {};
window.confirm = () => true;
window.localStorage.setItem("aih_locale", "fr");
// escapeHtml vient de app-keywords.js (script global) : même implémentation.
window.escapeHtml = function (str) {
    if (typeof str !== "string") return "";
    const div = doc.createElement("div");
    div.textContent = str;
    return div.innerHTML;
};

// ── Serveur factice (GET /api/admin/users) ───────────────────────────────
const now = Date.now();
// Horodatage au format SQLite (UTC, « YYYY-MM-DD HH:MM:SS »).
const sqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let payload = [];
window.fetch = async (url) => {
    if (url === "/api/admin/users") {
        return {
            ok: true,
            status: 200,
            json: async () => payload.slice(),
        };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
};

window.eval(SRC);

const flush = () => new Promise((r) => setTimeout(r, 10));

// ── 1. Formatage RELATIF + « jamais » (unités) ────────────────────────────
assert.strictEqual(typeof window._relativeActivity, "function", "_relativeActivity exposée");
assert.strictEqual(window._relativeActivity(null), "jamais", "NULL ⇒ jamais");
assert.strictEqual(window._relativeActivity(""), "jamais", "chaîne vide ⇒ jamais");
assert.strictEqual(window._relativeActivity("pas-une-date"), "jamais", "date illisible ⇒ jamais (jamais Invalid Date)");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 10 * 1000), now), "à l'instant", "10 s ⇒ à l'instant");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 3 * MIN), now), "il y a 3 min", "3 min");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 59 * MIN), now), "il y a 59 min", "59 min");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 2 * HOUR), now), "il y a 2 h", "2 h");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 30 * HOUR), now), "hier", "30 h ⇒ hier");
assert.strictEqual(window._relativeActivity(sqliteUtc(now - 12 * DAY), now), "il y a 12 jours", "12 jours");
assert.strictEqual(
    window._relativeActivity(sqliteUtc(now + 5 * MIN), now), "à l'instant",
    "horloge en avance ⇒ à l'instant (jamais de durée négative)"
);
// Les époques lointaines restent lisibles et ne fabriquent pas « 1970 ».
assert.ok(
    window._relativeActivity(sqliteUtc(Date.UTC(2024, 0, 2, 3, 4, 5)), Date.UTC(2024, 0, 2, 3, 4, 5)) === "à l'instant",
    "une date passée connue est rendue en relatif"
);

// ── 2. Rendu de la liste : deux informations distinctes ───────────────────
payload = [
    {
        id: "u-alice", username: "alice", display_name: "Alice", avatar: null,
        role: "admin", guild_nickname: null,
        created_at: "2023-01-01 00:00:00", last_login: sqliteUtc(now - 40 * DAY),
        last_seen_web_at: sqliteUtc(now - 3 * MIN),
        last_seen_api_at: sqliteUtc(now - 2 * HOUR),
    },
    {
        id: "u-bob", username: "bob", display_name: "Bob", avatar: null,
        role: "user", guild_nickname: null,
        created_at: "2023-01-01 00:00:00", last_login: sqliteUtc(now - 12 * DAY),
        last_seen_web_at: null, last_seen_api_at: null,
    },
    {
        id: "u-carol", username: "carol", display_name: "Carol", avatar: null,
        role: "user", guild_nickname: null,
        created_at: "2023-01-01 00:00:00", last_login: null,
        last_seen_web_at: null, last_seen_api_at: null,
    },
];

await window.loadAdminUsers();
await flush();

const container = doc.getElementById("admin-users-list");
const rows = container.querySelectorAll("div.flex.items-center");
assert.strictEqual(rows.length, 3, "une ligne par membre");

const text = container.textContent;
for (const label of ["Dernière visite", "Dernière activité nodes"]) {
    assert.ok(text.includes(label), `le libellé « ${label} » est affiché`);
}
assert.ok(text.includes("Dernière visite : il y a 3 min"), "Alice : visite relative");
assert.ok(text.includes("Dernière activité nodes : il y a 2 h"), "Alice : activité nodes relative");

// Chaque ligne porte EXACTEMENT deux cellules d'activité (web + api).
for (const row of rows) {
    assert.strictEqual(row.querySelectorAll("[data-activity]").length, 2, "2 informations par membre");
    assert.ok(row.querySelector('[data-activity="web"]'), "cellule web présente");
    assert.ok(row.querySelector('[data-activity="api"]'), "cellule api présente");
}

// ── 3. NULL ⇒ « jamais », repli last_login, absolute dans le title ────────
const bobRow = Array.from(rows).find((r) => r.textContent.includes("Bob"));
assert.ok(bobRow, "ligne de Bob trouvée");
const bobWeb = bobRow.querySelector('[data-activity="web"]');
const bobApi = bobRow.querySelector('[data-activity="api"]');
assert.ok(bobWeb.textContent.includes("il y a 12 jours"),
    "repli sur last_login (connexion Discord) : jamais de « jamais » pour un compte connecté");
assert.ok(bobApi.textContent.includes("jamais"), "activité nodes NULL ⇒ « jamais »");

const carolRow = Array.from(rows).find((r) => r.textContent.includes("Carol"));
const carolCells = carolRow.querySelectorAll("[data-activity]");
assert.strictEqual(carolCells.length, 2, "deux cellules même sans aucune date");
for (const cell of carolCells) {
    assert.ok(cell.textContent.includes("jamais"), "NULL affiché « jamais », jamais vide");
    assert.ok(cell.getAttribute("title").includes("jamais"), "title « jamais » (pas de date fantôme)");
}

const aliceRow = Array.from(rows).find((r) => r.textContent.includes("Alice"));
const aliceWebTitle = aliceRow.querySelector('[data-activity="web"]').getAttribute("title");
assert.ok(aliceWebTitle.startsWith("Dernière visite : "), "title porte le libellé et la date absolue");
assert.ok(/\d{4}/.test(aliceWebTitle), "title contient une ANNÉE (date absolue)");
assert.ok(!/Invalid Date|undefined|NaN/.test(aliceWebTitle), "aucune date invalide dans le title");
const aliceApiTitle = aliceRow.querySelector('[data-activity="api"]').getAttribute("title");
assert.ok(aliceApiTitle.startsWith("Dernière activité nodes : "), "title api libellé");
assert.ok(/\d{4}/.test(aliceApiTitle), "title api date absolue");

// Aucune valeur technique ne doit fuiter dans la liste.
const html = container.innerHTML;
assert.ok(!html.includes("undefined"), "jamais de « undefined » affiché");
assert.ok(!html.includes("Invalid Date"), "jamais de « Invalid Date » affiché");
assert.ok(!html.includes("1970"), "un NULL n'est JAMAIS rendu comme 1970");

// ── 4. escapeHtml sur toute valeur serveur ────────────────────────────────
payload = [
    {
        id: "u-evil", username: "evil", display_name: "<img src=x onerror=alert(1)>",
        avatar: null, role: "user", guild_nickname: null,
        created_at: "2023-01-01 00:00:00", last_login: "2023-01-01 00:00:00",
        last_seen_web_at: sqliteUtc(now - MIN), last_seen_api_at: null,
    },
];
await window.loadAdminUsers();
await flush();
const evilRow = doc.getElementById("admin-users-list").querySelector("div.flex.items-center");
assert.strictEqual(evilRow.querySelectorAll("img").length, 0, "aucune balise injectée (escapeHtml)");
assert.ok(
    evilRow.textContent.includes("<img src=x onerror=alert(1)>"),
    "le pseudo est affiché en TEXTE, échappé"
);

console.log("test_admin_users_activity : PASS (4 sections)");
