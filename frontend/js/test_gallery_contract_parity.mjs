// Test P4 — le VOCABULAIRE de la galerie web ne peut plus dériver du contrat.
// Usage : node frontend/js/test_gallery_contract_parity.mjs
//
// Depuis P4, la brique de contrat `gallery` est VENDUE dans
// frontend/vendor/holaf/ (installée par `scripts/holaf install gallery <dest>`,
// jamais éditée à la main). La galerie web garde son littéral `GALLERY_SORTS`
// (`test_gallery_sort.mjs` le lit DANS LA SOURCE, cf. P4.2 abandonné), mais ce
// littéral n'est plus une vérité isolée : ce test l'ÉPINGLE sur la brique.
//   1. la brique vendue est EXACTEMENT celle de holaf-lib et la version du
//      manifest → MUTANT « vendor non propagé / périmé » ⇒ ROUGE ;
//   2. parité des 4 étages du vocabulaire de tri : index.html == backend
//      (`_SORT_SQL`) == littéral de app-gallery.js == brique vendue → MUTANT
//      « vocabulaire de tri divergent » ⇒ ROUGE ;
//   3. aucun symbole du contrat n'est redéfini dans le front (boutons, tri,
//      capacités, normalisation d'item) : il vient de la brique ;
//   4. aucun `if (source === 'local'|'remote'|'online')` dans la galerie.
//
// Aucune dépendance (ni jsdom ni DOM) : le test lit des SOURCES. Code de
// sortie : 0 = PASS, 1 = FAIL (jamais 2 : pas de dépendance optionnelle).
import assert from "node:assert";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const REPO = resolve(FRONT, "..");                          // dépôt AI-Helper
const LIB_DIR = "/projects/holaf-lib/js";

const read = (p) => readFileSync(p, "utf8");
const BRICK_SRC = read(join(FRONT, "vendor", "holaf", "holaf-gallery.js"));
const MANIFEST = JSON.parse(read(join(FRONT, "vendor", "holaf", "holaf-manifest.json")));
const APP_GALLERY = read(join(HERE, "app-gallery.js"));
const INDEX_HTML = read(join(FRONT, "index.html"));
const BACKEND_MEDIA = read(join(REPO, "backend", "routes", "media.py"));

let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

/**
 * Lignes de CODE d'une source : on écarte les lignes de commentaire, qui
 * CITENT du code (`if (source === 'remote')`, `deriveButtons`…) et ne doivent
 * jamais faire rougir un garde-fou statique.
 * @param {string} src
 * @returns {Array<string>}
 */
function codeLines(src) {
    return src.split("\n").filter((line) => {
        const t = line.trim();
        return t !== "" && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    });
}

/* ══ 1. Brique `gallery` vendue : identique à holaf-lib, version du manifest ═ */
console.log("1. Brique `gallery` vendue : identique à holaf-lib, version du manifest");
{
    assert.ok(Object.prototype.hasOwnProperty.call(MANIFEST, "gallery"),
        "frontend/vendor/holaf/holaf-manifest.json doit déclarer `gallery`");
    const header = BRICK_SRC.match(/Brique HolafGallery · version ([0-9]+\.[0-9]+\.[0-9]+)/);
    assert.ok(header, "en-tête de version introuvable dans la brique vendue");
    assert.strictEqual(header[1], MANIFEST.gallery,
        `manifest (${MANIFEST.gallery}) ≠ en-tête de la brique (${header[1]})`);
    if (existsSync(join(LIB_DIR, "holaf-gallery.js"))) {
        assert.strictEqual(BRICK_SRC, read(join(LIB_DIR, "holaf-gallery.js")),
            "la copie vendue n'est pas BYTE-IDENTIQUE à holaf-lib " +
            "(propager par `scripts/holaf upgrade gallery <dest>`, jamais à la main)");
        ok(`brique vendue byte-identique à holaf-lib (${MANIFEST.gallery})`);
    } else {
        ok(`holaf-lib introuvable : contrôle d'identité réduit à la version (${MANIFEST.gallery})`);
    }
}

/* ══ 2. Parité du vocabulaire de tri sur les 4 étages ═══════════════════════ */
console.log("2. Parité du vocabulaire de tri (HTML ↔ backend ↔ hôte ↔ brique)");
{
    const brickSorts = (() => {
        const block = BRICK_SRC.match(/export const SORT_OPTIONS = Object\.freeze\(\[([\s\S]*?)\]\);/);
        assert.ok(block, "SORT_OPTIONS introuvable dans la brique vendue");
        return [...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    })();
    const hostSorts = (() => {
        const block = APP_GALLERY.match(/var GALLERY_SORTS = \[([\s\S]*?)\];/);
        assert.ok(block, "GALLERY_SORTS introuvable dans app-gallery.js");
        return [...block[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    })();
    const htmlSorts = (() => {
        const select = INDEX_HTML.match(/<select id="gallery-filter-sort"[\s\S]*?<\/select>/);
        assert.ok(select, "#gallery-filter-sort introuvable dans frontend/index.html");
        return [...select[0].matchAll(/<option value="([a-z_]+)"/g)].map((m) => m[1]);
    })();
    const backendSorts = (() => {
        const block = BACKEND_MEDIA.match(/_SORT_SQL\s*=\s*\{([\s\S]*?)\n\}/);
        assert.ok(block, "_SORT_SQL introuvable dans backend/routes/media.py");
        return [...block[1].matchAll(/"([a-z_]+)":/g)].map((m) => m[1]);
    })();

    // L'hôte et la brique doivent être IDENTIQUES, ordre compris (le contrat
    // publie cette liste dans cet ordre) : c'est le miroir local qu'on épingue.
    assert.deepStrictEqual(hostSorts, brickSorts,
        `GALLERY_SORTS (${hostSorts}) ≠ brique vendue (${brickSorts})`);
    // L'ordre d'AFFICHAGE du <select> et l'ordre d'un dict Python sont libres :
    // on compare les ensembles, comme test_gallery_sort.mjs.
    assert.deepStrictEqual(htmlSorts.slice().sort(), brickSorts.slice().sort(),
        `<option> de index.html (${htmlSorts}) ≠ brique (${brickSorts})`);
    assert.deepStrictEqual(backendSorts.slice().sort(), brickSorts.slice().sort(),
        `_SORT_SQL du backend (${backendSorts}) ≠ brique (${brickSorts})`);
    ok(`4 étages alignés : ${brickSorts.length} tris (HTML == backend == hôte == brique)`);
}

/* ══ 3. Aucune redéfinition d'un symbole du contrat dans le front ══════════ */
console.log("3. Aucune copie locale d'un symbole du contrat dans le front");
{
    const FORBIDDEN = [
        ["BUTTON_SPECS", /(?:function|const|let|var)\s+BUTTON_SPECS\b/],
        ["deriveButtons", /(?:function|const|let|var)\s+deriveButtons\b/],
        ["itemAllowsButton", /(?:function|const|let|var)\s+itemAllowsButton\b/],
        ["resolveSort", /(?:function|const|let|var)\s+resolveSort\b/],
        ["sortChoices", /(?:function|const|let|var)\s+sortChoices\b/],
        ["normalizeCapabilities", /(?:function|const|let|var)\s+normalizeCapabilities\b/],
        ["normalizeItem", /(?:function|const|let|var)\s+normalizeItem\b/],
        ["CAPABILITY_KEYS", /(?:function|const|let|var)\s+CAPABILITY_KEYS\b/],
    ];
    const offenders = [];
    for (const line of codeLines(APP_GALLERY)) {
        for (const [name, re] of FORBIDDEN) {
            if (re.test(line)) offenders.push(`${name} : ${line.trim().slice(0, 80)}`);
        }
    }
    // `GALLERY_SORTS` reste le SEUL miroir toléré (verrouillé par
    // test_gallery_sort.mjs) et il est épinglé sur la brique au § 2.
    assert.deepStrictEqual(offenders, [],
        "symbole(s) du contrat redéfinis dans app-gallery.js (ils viennent de " +
        "vendor/holaf/holaf-gallery.js) : " + offenders.join(" | "));
    ok("app-gallery.js : aucun symbole du contrat redéfini (GALLERY_SORTS = miroir épinglé)");
}

/* ══ 4. Aucun branchement sur l'IDENTITÉ de la source ═══════════════════════ */
console.log("4. Aucun `if (source === 'local' | 'remote' | 'online')` dans la galerie");
{
    const re = /(?:source|src|provider|galleryState\.source)\s*[!=]==\s*['"](?:local|remote|online)['"]/;
    const offenders = codeLines(APP_GALLERY).filter((line) => re.test(line));
    assert.deepStrictEqual(offenders, [],
        "la galerie ne doit pas brancher sur l'identité d'une source : " +
        offenders.map((l) => l.trim().slice(0, 80)).join(" | "));
    ok("app-gallery.js : aucun test d'identité de source");
}

console.log(`\n✅ test_gallery_contract_parity : ${n} groupes PASSENT`);
