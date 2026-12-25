// Test headless (jsdom) — LAYOUT 3 COLONNES de la galerie WEB (L2).
// Usage : node frontend/js/test_gallery_layout.mjs   (via ./js/run_js_tests.sh)
//
// LE test critique du lot : le passage d'une barre de filtres HORIZONTALE à une
// COLONNE DE GAUCHE est un DÉPLACEMENT PUR. Si un seul `id` de filtre est perdu
// ou dupliqué au passage, la galerie casse EN SILENCE (les `galleryById(...)`
// renvoient null, plus aucun filtre ne réagit, aucune exception). D'où :
//   1. les TROIS colonnes existent (#gallery-filters | grille fluide | #gallery-side) ;
//   2. l'ENSEMBLE des `id` de l'onglet Galerie est EXACTEMENT celui attendu —
//      « avant + ajouts L2/L3/L4/L5 − rangée d'export inline » — et AUCUN id
//      n'est dupliqué ;
//   3. chaque `id` de filtre HISTORIQUE est encore là (liste figée) ;
//   4. #gallery-grid ne porte AUCUN padding (la brique calcule ses colonnes sur
//      `clientWidth`, padding inclus) et le JS de l'hôte n'écrit aucun
//      re-layout manuel (le ResizeObserver de la brique suffit).
//
// Contrôles négatifs par mutation :
//   M3 un `id` de filtre perdu au déplacement → § 2 / § 3 ROUGE ;
//   M9 un padding ajouté sur #gallery-grid    → § 4 ROUGE.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));      // frontend/js
const FRONT = resolve(HERE, "..");                          // frontend
const read = (p) => readFileSync(p, "utf8");
const INDEX_HTML = read(join(FRONT, "index.html"));
const APP_GALLERY = read(join(HERE, "app-gallery.js"));
const APP_CSS = read(join(FRONT, "css", "app.css"));

let n = 0;
function ok(cond, msg) { if (!cond) throw new Error("ASSERT FAIL: " + msg); n++; }
function eq(a, b, msg) {
  ok(a === b, msg + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")");
}
function eqSet(a, b, msg) {
  assert.deepStrictEqual(a.slice().sort(), b.slice().sort(),
    msg + "\n  en trop : " + JSON.stringify(a.filter((x) => b.indexOf(x) === -1))
    + "\n  manquants : " + JSON.stringify(b.filter((x) => a.indexOf(x) === -1)));
  n++;
}

/** Région de l'onglet Galerie (entre #tab-gallery et la modale d'import). */
const TAB_HTML = (() => {
  const i = INDEX_HTML.indexOf('id="tab-gallery"');
  const j = INDEX_HTML.indexOf("<!-- Bulk import modal");
  assert.ok(i !== -1 && j !== -1 && j > i, "onglet #tab-gallery introuvable dans index.html");
  return INDEX_HTML.slice(i, j);
})();

/** Tous les `id="…"` d'un fragment HTML (ordre d'apparition). */
const idsOf = (html) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const TAB_IDS = idsOf(TAB_HTML);

/* ══ 0. ENSEMBLE ATTENDU (figé) ════════════════════════════════════════════
   AVANT le déplacement (mesuré sur index.html d'origine) :
     tab-gallery, gallery-thumb-size, gallery-thumb-size-value,
     gallery-thumb-resolution, gallery-fit-toggle, gallery-fit-cover,
     gallery-fit-contain, gallery-view-normal, gallery-view-trash,
     gallery-selected, gallery-count, gallery-open-albums, gallery-filter-kind,
     gallery-filter-folders, gallery-filter-tags, gallery-filter-favorite,
     gallery-search, gallery-filter-from, gallery-filter-to, gallery-filter-sort,
     gallery-export-bar, gallery-export-format, gallery-export-quality-group,
     gallery-export-quality, gallery-export-quality-value, gallery-export-hint,
     gallery-grid, gallery-loading, gallery-empty, gallery-error, gallery-side,
     gallery-info, gallery-actions, gallery-actions-label,
     gallery-action-download, gallery-action-create-album,
     gallery-action-favorite, gallery-action-tags, gallery-action-delete,
     gallery-action-restore, gallery-action-purge, gallery-auto-tag-preset,
     gallery-action-auto-tag, gallery-action-autotag-cancel,
     gallery-autotag-progress                                        (45 ids)
   RETIRÉS (L1 : la rangée d'export inline devient une MODALE) :
     gallery-export-bar, gallery-export-format, gallery-export-quality-group,
     gallery-export-quality, gallery-export-quality-value, gallery-export-hint
   AJOUTÉS : colonne de gauche (L2), contrôles L3, barre d'état L4,
   gabarit de la modale L1, boutons L5.
   ───────────────────────────────────────────────────────────────────────── */
const BEFORE_IDS = [
  "tab-gallery",
  "gallery-thumb-size", "gallery-thumb-size-value", "gallery-thumb-resolution",
  "gallery-fit-toggle", "gallery-fit-cover", "gallery-fit-contain",
  "gallery-view-normal", "gallery-view-trash",
  "gallery-selected", "gallery-count", "gallery-open-albums",
  "gallery-filter-kind", "gallery-filter-folders", "gallery-filter-tags",
  "gallery-filter-favorite", "gallery-search",
  "gallery-filter-from", "gallery-filter-to", "gallery-filter-sort",
  "gallery-export-bar", "gallery-export-format", "gallery-export-quality-group",
  "gallery-export-quality", "gallery-export-quality-value", "gallery-export-hint",
  "gallery-grid", "gallery-loading", "gallery-empty", "gallery-error",
  "gallery-side", "gallery-info",
  "gallery-actions", "gallery-actions-label",
  "gallery-action-download", "gallery-action-create-album",
  "gallery-action-favorite", "gallery-action-tags", "gallery-action-delete",
  "gallery-action-restore", "gallery-action-purge",
  "gallery-auto-tag-preset", "gallery-action-auto-tag",
  "gallery-action-autotag-cancel", "gallery-autotag-progress",
];
// Rangée d'export inline REMPLACÉE par la modale (L1) : ids volontairement partis.
const RETIRED_IDS = [
  // La RANGÉE inline disparaît (L1) ; `gallery-export-format` reste, mais comme
  // vocabulaire déclaré DANS le <template> (remplacé par des radios à l'ouverture).
  "gallery-export-bar", "gallery-export-quality-group",
  "gallery-export-quality", "gallery-export-quality-value", "gallery-export-hint",
];
const ADDED_IDS = [
  // L1 : gabarit de la modale (ids INERTES dans <template>, clonés à l'ouverture).
  "gallery-export-template", "gallery-export-form", "gallery-export-format-radios",
  "gallery-export-quality-group", "gallery-export-quality",
  "gallery-export-quality-value", "gallery-export-quality-note",
  "gallery-export-metadata", "gallery-export-metadata-hint",
  "gallery-export-hint", "gallery-export-queue-hint",
  // L2 : colonne de gauche + actions globales.
  "gallery-filters", "gallery-action-open-export", "gallery-action-regenerate-thumbs",
  // L3 : portée de recherche, workflow, ET/OU, dossiers + formats inline.
  "gallery-filter-q-scope", "gallery-filter-workflow",
  "gallery-tags-mode", "gallery-tags-mode-any", "gallery-tags-mode-all",
  "gallery-folder-list", "gallery-format-list",
  // L4 : barre d'état + pilules de défilement.
  "gallery-statusbar", "gallery-statusbar-count", "gallery-statusbar-selection",
  "gallery-goto-newest", "gallery-goto-oldest",
  // P3 : éditeur d'image (panneau PLEINE LARGEUR en surimpression de l'onglet).
  "gallery-editor", "gallery-editor-close", "gallery-editor-title",
  "gallery-editor-filename", "gallery-editor-state", "gallery-editor-preview",
  "gallery-editor-live-wrap", "gallery-editor-live", "gallery-editor-live-note",
  "gallery-editor-mask-wrap", "gallery-editor-mask-bg", "gallery-editor-mask-canvas",
  "gallery-editor-mask-note",
  "gallery-editor-side", "gallery-editor-mode", "gallery-editor-controls",
  "gallery-editor-masks", "gallery-editor-footer",
];
const KEPT_IDS = BEFORE_IDS.filter((id) => RETIRED_IDS.indexOf(id) === -1);
const EXPECTED_IDS = KEPT_IDS
  .concat(ADDED_IDS.filter((id) => KEPT_IDS.indexOf(id) === -1));

/* ══ 1. Trois colonnes ════════════════════════════════════════════════════ */
console.log("1. Trois colonnes : filtres (gauche) | grille (centre) | infos (droite)");
ok(/<aside id="gallery-filters"[^>]*style="width:\s*2[5-7]\d px?;/.test(TAB_HTML)
  || /<aside id="gallery-filters"[^>]*style="width:\s*260px;/.test(TAB_HTML),
  "colonne de gauche #gallery-filters large de ~250-270 px");
ok(/\bid="gallery-filters"/.test(TAB_HTML) && /\bid="gallery-side"/.test(TAB_HTML),
  "colonnes gauche ET droite présentes");
// La grille garde EXACTEMENT la classe historique (test_gallery.mjs § 5ter la
// verrouille) : « flex-1 relative min-w-0 » → elle est FLUIDE, jamais centrée.
ok(/<div class="flex-1 relative min-w-0">/.test(TAB_HTML),
  "colonne CENTRALE fluide (`flex-1 relative min-w-0`)");
ok(/id="gallery-side"[^>]*class="shrink-0[^"]*"/.test(TAB_HTML),
  "colonne de droite à largeur garantie (`shrink-0`)");
ok(/id="gallery-side"[^>]*style="width:\s*300px;/.test(TAB_HTML),
  "colonne de droite ramenée à 300 px (alignée sur le pack)");
// Ordre des colonnes : filtres AVANT la grille, grille AVANT les infos.
{
  const iFilters = TAB_HTML.indexOf('id="gallery-filters"');
  const iGrid = TAB_HTML.indexOf('id="gallery-grid"');
  const iSide = TAB_HTML.indexOf('id="gallery-side"');
  ok(iFilters < iGrid, "colonne de gauche avant la grille");
  ok(iGrid < iSide, "grille avant la colonne de droite");
}
// Barre d'état en BAS de l'onglet (après les colonnes).
ok(TAB_HTML.indexOf('id="gallery-statusbar"') > TAB_HTML.indexOf('id="gallery-side"'),
  "barre d'état en pied d'onglet (après les colonnes)");

/* ══ 2. L'ENSEMBLE des ids est IDENTIQUE (le test qui protège du silence) ══ */
console.log("2. Ids de l'onglet : ensemble attendu, aucun doublon");
eqSet(TAB_IDS, EXPECTED_IDS,
  "M3 : l'ensemble des id de l'onglet Galerie a CHANGÉ (un id perdu = une "
  + "fonction muette : galleryById renvoie null, sans exception)");
eq(TAB_IDS.length, new Set(TAB_IDS).size,
  "M3 : aucun id dupliqué dans l'onglet (les ids doivent être UNIQUES)");

/* ══ 3. Chaque id de FILTRE historique est encore là ══════════════════════ */
console.log("3. Ids de FILTRES historiques présents (aucun renommage)");
const FILTER_IDS = [
  "gallery-search", "gallery-filter-kind", "gallery-filter-sort",
  "gallery-filter-from", "gallery-filter-to",
  "gallery-filter-favorite", "gallery-filter-tags",
  "gallery-thumb-size", "gallery-thumb-size-value", "gallery-thumb-resolution",
  "gallery-fit-toggle", "gallery-fit-cover", "gallery-fit-contain",
];
for (const id of FILTER_IDS) {
  ok(TAB_IDS.indexOf(id) !== -1, "id de filtre conservé : " + id);
  ok(new RegExp('\\bid="' + id + '"').test(TAB_HTML), "id unique et non vide : " + id);
}
// Les ids lus par le JS de l'hôte (galleryById) existent ENCORE dans le HTML.
for (const id of ["gallery-filter-kind", "gallery-filter-sort", "gallery-filter-from",
  "gallery-filter-to", "gallery-filter-q-scope", "gallery-filter-workflow",
  "gallery-search", "gallery-filter-folders", "gallery-filter-tags",
  "gallery-filter-favorite", "gallery-count", "gallery-selected",
  "gallery-grid", "gallery-info", "gallery-actions"]) {
  ok(APP_GALLERY.indexOf("'" + id + "'") !== -1,
    "le JS lit '" + id + "' ET le HTML le fournit");
  ok(TAB_IDS.indexOf(id) !== -1, "'" + id + "' lu par le JS est présent dans le HTML");
}
// La colonne de gauche CONTIENT bien les filtres (déplacement, pas duplication).
{
  const iStart = TAB_HTML.indexOf('id="gallery-filters"');
  const iEnd = TAB_HTML.indexOf('id="gallery-side"');
  const column = TAB_HTML.slice(iStart, iEnd);
  for (const id of ["gallery-search", "gallery-filter-sort", "gallery-filter-from",
    "gallery-filter-to", "gallery-filter-workflow", "gallery-filter-tags",
    "gallery-tags-mode-any", "gallery-folder-list", "gallery-format-list",
    "gallery-thumb-size", "gallery-fit-cover", "gallery-actions"]) {
    ok(column.indexOf('id="' + id + '"') !== -1, "'" + id + "' vit dans la colonne de gauche");
  }
}

/* ══ 4. #gallery-grid : AUCUN padding, aucun re-layout manuel ═════════════ */
console.log("4. #gallery-grid sans padding, resize délégué à la brique");
{
  const gridTag = (TAB_HTML.match(/<div[^>]*id="gallery-grid"[^>]*>/) || [""])[0];
  ok(gridTag.length > 0, "#gallery-grid présent dans index.html");
  ok(!/\bp[trblxy]?-\d/.test(gridTag), "M9 : AUCUNE classe de padding sur #gallery-grid");
  ok(!/padding/i.test(gridTag), "M9 : aucun style inline de padding sur #gallery-grid");
  // Le padding vit sur l'ENVELOPPE (une seule), juste au-dessus.
  ok(/<div class="absolute inset-0 p-3">\s*<div id="gallery-grid"/.test(TAB_HTML),
    "le padding est porté par l'ENVELOPPE de #gallery-grid");
  // CSS : aucune déclaration de padding sur le sélecteur #gallery-grid.
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  let decls = "";
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const hit = m[1].split(",").map((s) => s.trim()).some((s) =>
      s === "#gallery-grid" || s.indexOf("#gallery-grid ") === 0 || s.indexOf("#gallery-grid:") === 0);
    if (hit) decls += m[2] + ";";
  }
  ok(decls.length > 0, "règles CSS de #gallery-grid trouvées (gouttière de scrollbar)");
  ok(!/\bpadding\s*:/.test(decls), "M9 : aucune déclaration CSS `padding` sur #gallery-grid");
  // Aucun re-layout manuel de la grille sur resize : la brique a son
  // ResizeObserver, un appel concurrent produirait un double calcul de colonnes.
  ok(APP_GALLERY.indexOf("window.addEventListener('resize'") === -1,
    "aucun listener de resize écrit par l'hôte (ResizeObserver de la brique)");
  ok(APP_GALLERY.indexOf('addEventListener("resize"') === -1,
    "aucun listener de resize écrit par l'hôte (guillemets doubles)");
}

console.log("\n\u2705 test_gallery_layout : " + n + " assertions PASSENT");
