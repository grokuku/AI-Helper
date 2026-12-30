// ─────────────────────────────────────────────────────────────────────────
// FRONT AI-HELPER — QR D'APPAIRAGE À LA CRÉATION D'UNE CLÉ API.
//
// Contrat PARTAGÉ avec l'app Android AI-Helper-Companion (décodage zxing) :
//   {"v":1,"k":"aih-pair","u":"<base_url>","t":"<clé en clair>","n":"<nom>"}
// JSON COMPACT, une seule ligne, ordre des clés FIXE, `n` FACULTATIF.
//
// Ce banc vérifie :
//   1. le payload EXACT (ordre des clés, valeurs, absence d'espaces, `n`
//      omis sans nom, « / » final retiré de l'URL de base) ;
//   2. l'ÉCHAPPEMENT : un nom de clé contenant guillemets / antislash / HTML
//      ne casse ni le JSON (aller-retour JSON.parse identique) ni la page
//      (aucun élément injecté — tout passe par textContent) ;
//   3. l'affichage : le QR est rendu dans la zone de succès, À CÔTÉ de la clé
//      affichée une seule fois, avec l'avertissement « Ce QR contient votre
//      clé API — ne le partagez pas » et « Copier le lien » (JSON exact) ;
//   4. la RÉSILIENCE : brique QR absente ou rendu en erreur → la clé reste
//      affichée ET copiable (le QR ne casse jamais l'affichage de la clé) ;
//   5. la DISPARITION : un rechargement de la liste efface clé ET QR ;
//   6. aucune fuite : le jeton n'apparaît nulle part ailleurs dans le DOM.
//
// Le VRAI app-admin.js est exécuté dans jsdom (script classique, eval côté
// fenêtre) et le VRAI rendu est fait par la brique vendue holaf-qrcode.
//
// Usage : node frontend/js/test_admin_api_token_pairing.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_admin_api_token_pairing");

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(resolve(HERE, "app-admin.js"), "utf8");
const INDEX_HTML = readFileSync(resolve(HERE, "..", "index.html"), "utf8");
const { HolafQrcode } = await import(resolve(HERE, "..", "vendor", "holaf", "holaf-qrcode.js"));

const HTML = `<!doctype html><html lang="fr"><body>
    <span id="settings-username"></span>
    <h3 id="api-tokens-title"></h3>
    <p id="api-tokens-desc"></p>
    <div id="api-tokens-list"></div>
    <p id="api-tokens-empty" class="hidden"></p>
    <input id="api-token-new-name">
    <button id="api-token-create-btn" type="button"></button>
    <p id="api-tokens-status" class="hidden"></p>
    <div id="api-token-reveal" class="hidden">
        <p id="api-token-reveal-warning"></p>
        <input type="text" id="settings-api-key" readonly>
        <button id="settings-copy-key" type="button" disabled></button>
        <p id="settings-key-status" class="hidden"></p>
        <div id="api-token-pairing" class="hidden">
            <p id="api-token-pairing-warning"></p>
            <div id="api-token-pairing-qr"></div>
            <p id="api-token-pairing-hint"></p>
            <button id="api-token-pairing-copy" type="button" disabled></button>
            <button id="api-token-pairing-download" type="button" disabled></button>
            <p id="api-token-pairing-status" class="hidden"></p>
        </div>
    </div>
</body></html>`;

const dom = new JSDOM(HTML, { url: "https://aih.example/", runScripts: "outside-only" });
const { window } = dom;
const doc = window.document;
// La brique QR (module ES) rend via le `document` GLOBAL : on lui donne celui
// de la fenêtre jsdom — le rendu testé est donc le VRAI.
globalThis.document = doc;

window.API = "/api";
window.LOCAL_MODE = false;
window.currentUser = { username: "alice", display_name: "Alice" };
window.showModal = () => {};
window.confirm = () => true;
window.prompt = () => null;
window.localStorage.setItem("aih_locale", "fr");
try { Object.defineProperty(window.navigator, "language", { value: "fr-FR", configurable: true }); } catch (e) {}

const copied = [];
Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText: async (text) => { copied.push(String(text)); } },
    configurable: true,
});

// ── Espion du rendu QR : la brique VENDUE (jamais un faux) ───────────────
const qrRenderCalls = [];
window.HolafQrcode = {
    render: (opts) => { qrRenderCalls.push(opts); return HolafQrcode.render(opts); },
};

// ── Serveur factice (routes /api/auth/tokens) ────────────────────────────
let tokens = [];
let nextId = 1;
let lastCreatedToken = null;
let lastCreatedName = null;

const jsonResponse = (status, obj) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
});

window.fetch = async (url, init) => {
    init = init || {};
    const method = init.method || "GET";
    if (url === "/api/auth/tokens" && method === "GET") {
        return jsonResponse(200, { tokens: tokens.slice() });
    }
    if (url === "/api/auth/tokens" && method === "POST") {
        const body = JSON.parse(init.body);
        lastCreatedName = body.name;
        lastCreatedToken = "aih_created_secret_0123456789";
        const t = {
            id: nextId++, name: body.name, prefix: "aih_created_",
            created_at: "2024-01-02 03:04:05", last_used_at: null,
            last_used_ip: null, last_used_user_agent: null,
            revoked: false, revoked_at: null,
        };
        tokens.push(t);
        return jsonResponse(201, {
            token: lastCreatedToken, id: t.id, name: t.name,
            prefix: t.prefix, created_at: t.created_at,
        });
    }
    return jsonResponse(404, { error: "not found" });
};

window.eval(SRC);

const $ = (id) => doc.getElementById(id);
const flush = () => new Promise((r) => setTimeout(r, 10));

// ── 0. Le contrat est câblé : brique QR chargée + zone dédiée dans la page ─
assert.ok(
    INDEX_HTML.indexOf("/vendor/holaf/holaf-qrcode.js") !== -1,
    "index.html charge la brique HolafQrcode"
);
for (const id of ["api-token-pairing", "api-token-pairing-qr", "api-token-pairing-warning",
    "api-token-pairing-copy", "api-token-pairing-download", "api-token-pairing-hint"]) {
    assert.ok(INDEX_HTML.indexOf('id="' + id + '"') !== -1, `index.html contient #${id}`);
}
assert.ok(
    INDEX_HTML.indexOf("api-token-pairing") > INDEX_HTML.indexOf('id="api-token-reveal"'),
    "le QR vit DANS la zone de révélation (affiché avec la clé, une seule fois)"
);
// Aucune valeur serveur n'est concaténée dans du HTML pour la zone QR.
assert.ok(
    !/innerHTML[^;\n]*api-token-pairing/.test(SRC),
    "la zone QR est construite par le DOM (textContent), jamais par innerHTML"
);

// ── 1. Payload : ORDRE, CLÉS, VALEURS, compacité ─────────────────────────
const P1 = window.apiPairingPayload("aih_abc123", "ComfyUI salon", "https://aih.example");
assert.strictEqual(
    P1,
    '{"v":1,"k":"aih-pair","u":"https://aih.example","t":"aih_abc123","n":"ComfyUI salon"}',
    "payload EXACT du contrat (JSON compact, une ligne)"
);
assert.ok(!/\s/.test(P1.replace("ComfyUI salon", "ComfyUIsalon")), "aucun espace inutile dans le JSON");
const order = ['"v":1', '"k":"aih-pair"', '"u":', '"t":', '"n":'].map((k) => P1.indexOf(k));
assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order, "ordre des clés v, k, u, t, n");
assert.deepStrictEqual(JSON.parse(P1), {
    v: 1, k: "aih-pair", u: "https://aih.example", t: "aih_abc123", n: "ComfyUI salon",
}, "le JSON se re-parse à l'identique");

// Sans nom : la clé `n` est OMISE (facultative) et rien d'autre ne bouge.
const P2 = window.apiPairingPayload("aih_abc123", "", "https://aih.example");
assert.strictEqual(P2, '{"v":1,"k":"aih-pair","u":"https://aih.example","t":"aih_abc123"}',
    "`n` omis quand le nom est vide");
assert.ok(P2.indexOf('"n"') === -1, "aucune clé `n` vide dans le payload");

// URL de base : « / » final retiré, espaces ignorés ; défaut = location.origin.
assert.strictEqual(window.apiPairingBaseUrl(), "https://aih.example", "base = location.origin");
assert.strictEqual(window.apiPairingPayload("k", "n"), 
    '{"v":1,"k":"aih-pair","u":"https://aih.example","t":"k","n":"n"}',
    "base par défaut (location.origin) quand baseUrl est omise");
assert.strictEqual(window.apiPairingPayload("k", "n", "https://aih.example///"),
    '{"v":1,"k":"aih-pair","u":"https://aih.example","t":"k","n":"n"}',
    "« / » final retiré de l'URL de base");
assert.strictEqual(window.apiPairingPayload("", "n", "https://aih.example"), "",
    "jeton vide → aucun payload (pas de QR)");

// ── 2. ÉCHAPPEMENT du nom (guillemets, antislash, HTML, saut de ligne) ───
const MEAN_NAME = 'Clé "salon" \\ <img src=x onerror="window.__xss=1">\nfin';
const P3 = window.apiPairingPayload("aih_tok", MEAN_NAME, "https://aih.example");
const parsed = JSON.parse(P3);
assert.strictEqual(parsed.n, MEAN_NAME, "le nom échappé revient EXACTEMENT (aller-retour JSON)");
assert.strictEqual(parsed.t, "aih_tok", "la clé n'est pas altérée par l'échappement du nom");
assert.strictEqual(P3.split("\n").length, 1, "le payload reste sur UNE seule ligne (saut de ligne échappé)");
assert.strictEqual(Object.keys(parsed).join(","), "v,k,u,t,n", "ordre des clés préservé après échappement");
// Un jeton avec guillemets/antislash reste sérialisé correctement.
assert.deepStrictEqual(JSON.parse(window.apiPairingPayload('a"b\\c', "n", "https://x.example")).t,
    'a"b\\c', "la clé est échappée par JSON.stringify");

// ── 3. Affichage : QR + avertissement, à côté de la clé révélée ──────────
$("api-token-new-name").value = "  ComfyUI salon  ";
await window.createApiToken();
await flush();

assert.strictEqual(lastCreatedName, "ComfyUI salon", "nom trimé envoyé à la création");
assert.strictEqual($("settings-api-key").value, lastCreatedToken, "la clé reste révélée dans son champ");
assert.ok(!$("api-token-reveal").classList.contains("hidden"), "bloc de révélation visible");
assert.ok(!$("api-token-pairing").classList.contains("hidden"), "bloc QR d'appairage visible");
assert.strictEqual(
    $("api-token-pairing-warning").textContent,
    "⚠️ Ce QR contient votre clé API — ne le partagez pas.",
    "avertissement du QR affiché"
);
const expectedPayload = '{"v":1,"k":"aih-pair","u":"https://aih.example",'
    + '"t":"' + lastCreatedToken + '","n":"ComfyUI salon"}';
assert.strictEqual(qrRenderCalls.length, 1, "HolafQrcode.render appelé pour la création");
assert.strictEqual(qrRenderCalls[0].text, expectedPayload, "la brique QR encode le PAYLOAD exact");
const qrSvg = $("api-token-pairing-qr").querySelector("svg.holaf-qrcode");
assert.ok(!!qrSvg, "QR rendu en SVG par la brique vendue");
assert.ok(qrSvg.getAttribute("data-holaf-qr-version"), "la brique a produit une matrice QR réelle");
assert.strictEqual($("api-token-pairing-copy").disabled, false, "bouton « Copier le lien » actif");
assert.strictEqual($("api-token-pairing-download").disabled, false, "bouton « Télécharger le QR » actif");
assert.strictEqual(window.apiPairingText, expectedPayload, "payload copiable mémorisé");

// « Copier le lien » : le presse-papiers reçoit le JSON EXACT du QR.
copied.length = 0;
window.copyApiTokenPairingLink();
await flush();
assert.deepStrictEqual(copied, [expectedPayload], "« Copier le lien » copie le JSON exact du QR");
assert.ok(/copié/i.test($("api-token-pairing-status").textContent), "retour utilisateur sur la copie");

// La clé reste copiable comme avant.
copied.length = 0;
window.copyApiKey();
await flush();
assert.deepStrictEqual(copied, [lastCreatedToken], "« Copier » copie toujours la clé seule");

// Aucune fuite : le jeton n'apparaît QUE dans le champ de la clé et dans le
// payload du QR (jamais ailleurs dans la page, jamais dans un autre attribut).
const leaksOutside = Array.from(doc.body.querySelectorAll("*")).filter((el) => {
    if (el.id === "settings-api-key") return false;
    if (el.closest && el.closest("#api-token-pairing")) return false;
    return (el.textContent || "").indexOf(lastCreatedToken) !== -1;
});
assert.deepStrictEqual(leaksOutside.map((e) => e.id || e.tagName), [],
    "le jeton n'apparaît nulle part ailleurs dans le DOM");

// ── 4. Un nom hostile n'injecte RIEN dans la page ────────────────────────
// (un <input type="text"> ne peut pas porter de saut de ligne : celui-ci n'est
// testé que sur le payload pur, ci-dessus)
const HOSTILE_NAME = 'Clé "salon" \\ <img src=x onerror="window.__xss=1">';
$("api-token-new-name").value = HOSTILE_NAME;
await window.createApiToken();
await flush();
assert.strictEqual(doc.querySelectorAll("img").length, 0, "aucun <img> injecté par le nom de clé");
assert.strictEqual(window.__xss, undefined, "aucun script exécuté depuis le nom de clé");
const rowNames = Array.from(doc.querySelectorAll(".api-token-name")).map((e) => e.textContent);
assert.ok(rowNames.indexOf(HOSTILE_NAME) !== -1, "le nom est affiché en TEXTE brut (textContent)");
assert.strictEqual(JSON.parse(qrRenderCalls[qrRenderCalls.length - 1].text).n, HOSTILE_NAME,
    "le QR porte le nom brut, échappé en JSON");
assert.strictEqual($("api-token-pairing-warning").textContent,
    "⚠️ Ce QR contient votre clé API — ne le partagez pas.",
    "l'avertissement n'est pas altéré par le nom hostile");

// ── 5. Résilience : brique QR absente → la clé reste affichée et copiable ─
const savedQr = window.HolafQrcode;
delete window.HolafQrcode;
$("api-token-new-name").value = "Sans brique";
await window.createApiToken();
await flush();
assert.strictEqual($("settings-api-key").value, lastCreatedToken,
    "[brique absente] la clé reste affichée");
assert.strictEqual($("settings-copy-key").disabled, false,
    "[brique absente] bouton Copier la clé actif");
copied.length = 0;
window.copyApiKey();
await flush();
assert.deepStrictEqual(copied, [lastCreatedToken], "[brique absente] la clé reste copiable");
assert.strictEqual($("api-token-pairing-qr").querySelector("svg"), null, "[brique absente] aucun SVG");
const helpAbsent = $("api-token-pairing-qr-help");
assert.ok(!!helpAbsent && /HolafQrcode/.test(helpAbsent.textContent),
    "[brique absente] message d'aide « brique HolafQrcode absente »");
assert.strictEqual($("api-token-pairing-download").disabled, true,
    "[brique absente] pas de téléchargement sans QR");
// Le payload reste copiable même sans QR.
copied.length = 0;
window.copyApiTokenPairingLink();
await flush();
assert.strictEqual(copied.length, 1, "[brique absente] « Copier le lien » fonctionne encore");
assert.deepStrictEqual(JSON.parse(copied[0]), {
    v: 1, k: "aih-pair", u: "https://aih.example", t: lastCreatedToken, n: "Sans brique",
}, "[brique absente] payload toujours conforme");

// Rendu qui EXPLOSE → même confinement (la clé reste affichée).
window.HolafQrcode = { render: () => { throw new Error("boom"); } };
$("api-token-new-name").value = "Rendu cassé";
await window.createApiToken();
await flush();
assert.strictEqual($("settings-api-key").value, lastCreatedToken,
    "[rendu en erreur] la clé reste affichée");
assert.ok(!$("api-token-reveal").classList.contains("hidden"),
    "[rendu en erreur] le bloc de révélation reste visible");
assert.ok(/rendu impossible/.test($("api-token-pairing-qr-help").textContent),
    "[rendu en erreur] message d'aide dédié");
window.HolafQrcode = savedQr;

// ── 6. Rechargement de la liste → clé ET QR disparaissent ────────────────
$("api-token-new-name").value = "Éphémère";
await window.createApiToken();
await flush();
assert.ok(!!$("api-token-pairing-qr").querySelector("svg"), "QR présent après création");
await window.loadApiKey();
assert.strictEqual($("settings-api-key").value, "", "la clé n'est plus affichée");
assert.ok($("api-token-pairing").classList.contains("hidden"), "le bloc QR est masqué");
assert.strictEqual($("api-token-pairing-qr").children.length, 0, "le SVG du QR est retiré du DOM");
assert.strictEqual(window.apiPairingText, "", "le payload copiable est oublié");
assert.strictEqual($("api-token-pairing-copy").disabled, true, "« Copier le lien » désactivé");
assert.strictEqual($("api-token-pairing-download").disabled, true, "« Télécharger le QR » désactivé");
assert.strictEqual(doc.body.innerHTML.indexOf(lastCreatedToken), -1,
    "plus aucune trace du jeton dans la page après rechargement");
// « Copier le lien » hors QR : refus explicite, rien dans le presse-papiers.
copied.length = 0;
window.copyApiTokenPairingLink();
await flush();
assert.deepStrictEqual(copied, [], "aucune copie quand il n'y a pas de QR affiché");

// ── 7. Parité i18n FR/EN des libellés du QR ─────────────────────────────
const dict = window.API_TOKENS_I18N;
for (const k of ["pairingWarning", "pairingHint", "pairingCopy", "pairingDownload"]) {
    assert.ok(dict.fr[k] && dict.en[k], `libellé ${k} présent en FR et en EN`);
}
window.localStorage.setItem("aih_locale", "en");
assert.ok(/do not share/i.test(window.tApi("pairingWarning")), "avertissement EN");
window.localStorage.setItem("aih_locale", "fr");

console.log("✅ Front AI-HELPER — QR d'appairage à la création d'une clé API : TOUS LES TESTS PASSENT");
