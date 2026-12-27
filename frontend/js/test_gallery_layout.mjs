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
//   M9 un padding ajouté sur #gallery-grid    → § 4 ROUGE ;
//   M16 #gallery-filters revenu à 260 px      → § 1 ROUGE ;
//   M16bis colonne centrale NON flexible (la barre de sauts recouvrirait la
//         grille)                            → § 1 ROUGE ;
//   M17 pilules Récentes/Anciennes restées dans le pied d'onglet (ou
//         supprimées)                        → § 1bis ROUGE ;
//   M18 id ajouté (`gallery-grid-toolbar`) non déclaré dans ADDED_IDS
//                                            → § 2 ROUGE.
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
  // REFONTE DES ACTIONS (parité galerie ComfyUI — UN SEUL bouton d'export) :
  // le bouton groupé « ⤓ Télécharger » (format collant) disparaît, remplacé
  // par le seul « ⤓ Exporter… » du bloc « Actions » (dialogue de format).
  "gallery-action-download",
];
const ADDED_IDS = [
  // L1 : gabarit de la modale (ids INERTES dans <template>, clonés à l'ouverture).
  "gallery-export-template", "gallery-export-form", "gallery-export-format-radios",
  "gallery-export-quality-group", "gallery-export-quality",
  "gallery-export-quality-value", "gallery-export-quality-note",
  "gallery-export-metadata", "gallery-export-metadata-hint",
  "gallery-export-hint", "gallery-export-queue-hint",
  // L2 : colonne de gauche + actions globales.
  "gallery-filters", "gallery-action-regenerate-thumbs",
  // REFONTE DES ACTIONS (parité galerie ComfyUI) : le bloc « Actions » de la
  // colonne de gauche porte TOUTES les actions ; le panneau d'infos de droite
  // n'en porte plus aucune. UN SEUL bouton d'export (dialogue de format).
  // (`gallery-action-open-export` et `gallery-export-open-bar` ont été
  // supprimés : ils doublonnaient ce bouton unique.)
  "gallery-action-edit", "gallery-action-reset-edits",
  "gallery-action-export", "gallery-action-reset-filters",
  "gallery-action-clear-selection",
  // L3 : portée de recherche, workflow, ET/OU, dossiers + formats inline.
  "gallery-filter-q-scope", "gallery-filter-workflow",
  "gallery-tags-mode", "gallery-tags-mode-any", "gallery-tags-mode-all",
  "gallery-folder-list", "gallery-format-list",
  // L4 : barre d'état + pilules de défilement.
  "gallery-statusbar", "gallery-statusbar-count", "gallery-statusbar-selection",
  "gallery-goto-newest", "gallery-goto-oldest",
  // P4 : BARRE DE SAUTS en HAUT de la colonne centrale — les deux pilules
  // ci-dessus y DÉMÉNAGENT depuis le pied d'onglet (ids inchangés).
  "gallery-grid-toolbar",
  // P3 : éditeur d'image (panneau PLEINE LARGEUR en surimpression de l'onglet).
  "gallery-editor", "gallery-editor-close", "gallery-editor-title",
  "gallery-editor-filename", "gallery-editor-state",
  // P-UI1 : viewport (zoom/pan) + UNE image affichée + bandeau non bloquant +
  // note d'aperçu local. Les surfaces exclusives (#gallery-editor-preview,
  // #gallery-editor-live-wrap, #gallery-editor-live) ont disparu.
  "gallery-editor-viewport", "gallery-editor-image", "gallery-editor-banner",
  "gallery-editor-live-note",
  // P-UI3b : canvas d'AFFICHAGE de l'aperçu local (follower du viewport, posé
  // au letterbox de l'image — putImageData direct, plus de PNG/blob).
  "gallery-editor-live-wrap", "gallery-editor-live-canvas",
  // P-UI3a : overlay de masque FOLLOWER du viewport dans la boîte de l'image
  // (plus de fond #gallery-editor-mask-bg : l'overlay SURMONTE l'aperçu),
  // barre flottante des outils dans le stage, note du masque hors follower.
  "gallery-editor-mask-wrap", "gallery-editor-mask-canvas",
  "gallery-editor-mask-bar", "gallery-editor-mask-note",
  "gallery-editor-side", "gallery-editor-mode", "gallery-editor-controls",
  "gallery-editor-masks", "gallery-editor-footer",
  // OUTIL EXTERNE (miniPaint) : overlay plein onglet qui remplace l'action
  // « Éditer » (l'ancien bloc #gallery-editor reste dans le DOM, dormant).
  "gallery-minipaint", "gallery-minipaint-close", "gallery-minipaint-title",
  "gallery-minipaint-filename", "gallery-minipaint-state",
  "gallery-minipaint-banner", "gallery-minipaint-spinner",
  "gallery-minipaint-frame",
  // P1 : VUE « AFFICHAGE GRAND » (zoom) — conteneur FOURNI à HolafLightbox dans
  // la colonne centrale + les 4 boutons HÔTE (aucun chrome brique dans un
  // conteneur fourni). L'image/la vidéo/l'audio restent créés par le rendu.
  "gallery-zoom-view", "gallery-zoom-close", "gallery-zoom-favorite",
  "gallery-zoom-download", "gallery-zoom-fullscreen",
];
const KEPT_IDS = BEFORE_IDS.filter((id) => RETIRED_IDS.indexOf(id) === -1);
const EXPECTED_IDS = KEPT_IDS
  .concat(ADDED_IDS.filter((id) => KEPT_IDS.indexOf(id) === -1));

/* ══ 1. Trois colonnes ════════════════════════════════════════════════════ */
console.log("1. Trois colonnes : filtres (gauche) | grille (centre) | infos (droite)");
ok(/<aside id="gallery-filters"[^>]*style="width:\s*240px;\s*min-width:\s*220px;/.test(TAB_HTML),
  "colonne de gauche #gallery-filters large de 240 px (parité pack, holaf_image_viewer.css:81-90)");
ok(!/width:\s*260px/.test(INDEX_HTML),
  "M16 : AUCUN retour à 260 px (colonne de gauche ni ailleurs dans index.html)");
ok(/\bid="gallery-filters"/.test(TAB_HTML) && /\bid="gallery-side"/.test(TAB_HTML),
  "colonnes gauche ET droite présentes");
// La grille garde EXACTEMENT la classe historique (test_gallery.mjs § 5ter la
// verrouille) : « flex-1 relative min-w-0 » → elle est FLUIDE, jamais centrée.
ok(/<div class="flex-1 relative min-w-0">/.test(TAB_HTML),
  "colonne CENTRALE fluide (`flex-1 relative min-w-0`)");
// M16bis : la colonne centrale est une PILE VERTICALE flexible (le wrapper
// interne porte `flex flex-col h-full min-h-0` : la div elle-même ne peut pas,
// sa classe est figée par deux suites). Sans cela, l'enveloppe ABSOLUE de la
// grille recouvrirait la barre de sauts.
{
  const iCol = TAB_HTML.indexOf('<div class="flex-1 relative min-w-0">');
  const iFlex = TAB_HTML.indexOf('<div class="flex flex-col h-full min-h-0">', iCol);
  ok(iCol !== -1 && iFlex > iCol,
    "M16bis : colonne centrale = pile VERTICALE flexible (`flex flex-col h-full min-h-0`)");
  const iTool0 = TAB_HTML.indexOf('id="gallery-grid-toolbar"');
  const iEnv = TAB_HTML.indexOf('<div class="absolute inset-0 p-3">', iCol);
  ok(iFlex < iTool0 && iTool0 < iEnv,
    "M16bis : la barre de sauts vit DANS la colonne flexible, AVANT l'enveloppe absolue de la grille");
}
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

/* ══ 1bis. Barre « Récentes / Anciennes » EN HAUT de la colonne centrale ══ */
console.log("1bis. Pilules de défilement : #gallery-grid-toolbar en haut de la colonne centrale");
{
  const iTool = TAB_HTML.indexOf('id="gallery-grid-toolbar"');
  const iGrid = TAB_HTML.indexOf('id="gallery-grid"');
  const iSide = TAB_HTML.indexOf('id="gallery-side"');
  const iStatus = TAB_HTML.indexOf('id="gallery-statusbar"');
  const iFilters = TAB_HTML.indexOf('id="gallery-filters"');
  ok(iTool !== -1, "M17 : #gallery-grid-toolbar présent dans l'onglet Galerie");
  ok(iTool < iGrid, "la barre de sauts est AVANT #gallery-grid");
  ok(iTool > iFilters && iTool < iSide,
    "la barre de sauts vit dans la COLONNE CENTRALE (après les filtres, avant les infos)");
  // Les DEUX pilules (ids inchangés) vivent dans la barre, avec leur handler.
  const toolHtml = TAB_HTML.slice(iTool, iGrid);
  for (const id of ["gallery-goto-newest", "gallery-goto-oldest"]) {
    ok(toolHtml.indexOf('id="' + id + '"') !== -1,
      "M17 : la pilule " + id + " vit DANS #gallery-grid-toolbar");
    ok(toolHtml.indexOf("galleryScrollToEdge(") !== -1,
      "M17 : la barre garde le handler de défilement (galleryScrollToEdge)");
  }
  ok(toolHtml.indexOf('galleryScrollToEdge(\'newest\')') !== -1
    && toolHtml.indexOf('galleryScrollToEdge(\'oldest\')') !== -1,
    "M17 : les deux sauts sont câblés (newest / oldest)");
  // ... et elles ne sont PLUS dans le pied d'onglet.
  const footHtml = TAB_HTML.slice(iStatus, TAB_HTML.indexOf("</footer>", iStatus));
  ok(footHtml.indexOf("gallery-goto-newest") === -1
    && footHtml.indexOf("gallery-goto-oldest") === -1,
    "M17 : les pilules ne sont PLUS dans #gallery-statusbar");
  ok(footHtml.indexOf('id="gallery-statusbar-count"') !== -1
    && footHtml.indexOf('id="gallery-statusbar-selection"') !== -1,
    "le pied d'onglet garde « Affichage de X sur Y » + « Sélectionnés : n »");
  // CSS : la barre est une rangée flex qui ne peut PAS être écrasée par la grille.
  {
    const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const tool = (css.match(/#gallery-grid-toolbar\s*\{([^{}]*)\}/) || [])[1] || "";
    ok(tool.length > 0, "règle CSS #gallery-grid-toolbar trouvée");
    ok(/\bdisplay\s*:\s*flex\s*;/.test(tool), "la barre aligne ses pilules en rangée (flex)");
    ok(/\bflex-shrink\s*:\s*0\s*;/.test(tool),
      "M16bis : la barre ne peut pas être écrasée (flex-shrink:0)");
    ok(/\bborder-bottom\s*:/.test(tool),
      "bordure BASSE sur la barre (elle sépare la barre de la grille)");
    ok(!/\bposition\s*:\s*absolute\b/.test(tool),
      "[négatif] la barre est dans le FLUX (jamais un calque au-dessus de la grille)");
  }
}

/* ══ 1ter. Bloc « Actions » : UN SEUL bouton de sauvegarde, dans la colonne
      de gauche (parité galerie ComfyUI) ══════════════════════════════════ */
console.log("1ter. Bloc Actions (colonne gauche) : un seul bouton d'export, dialogue de format");
{
  const iBar = TAB_HTML.indexOf('id="gallery-actions"');
  const iEnd = TAB_HTML.indexOf('</aside>', iBar);
  ok(iBar !== -1 && iEnd > iBar, "#gallery-actions trouvée dans la colonne de gauche");
  const bar = TAB_HTML.slice(iBar, iEnd);
  // UN SEUL bouton de sauvegarde dans TOUT l'onglet (mutant W2) : il vit dans le
  // bloc « Actions », ouvre le dialogue de format, et porte l'id stable.
  ok(bar.indexOf('id="gallery-action-export"') !== -1,
    "le bouton « ⤓ Exporter… » vit dans le bloc #gallery-actions");
  const expTag = (bar.match(/<button[^>]*id="gallery-action-export"[^>]*>/) || [""])[0];
  ok(expTag.length > 0, "le bouton d'export est bien un <button>");
  ok(expTag.indexOf("galleryActionExport()") !== -1,
    "W3 : le bouton d'export OUVRE le dialogue de format (handler branché)");
  ok(/title="[^"]*format d'export[^"]*"/.test(expTag) || expTag.indexOf("title=") === -1,
    "le title est posé par le JS (galleryUpdateActionBar) : jamais un bouton muet");
  ok(bar.indexOf('>⤓ Exporter…<') !== -1, "libellé visible du bouton : « ⤓ Exporter… »");
  // W2 : AUCUN second bouton de sauvegarde dans l'onglet.
  eq((TAB_HTML.match(/gallery-action-download/g) || []).length, 0,
    "W2 : plus de bouton groupé « ⤓ Télécharger » (format collant)");
  eq((TAB_HTML.match(/gallery-export-open-bar/g) || []).length, 0,
    "W2 : plus de second bouton d'export dans une barre de sélection");
  eq((TAB_HTML.match(/gallery-action-open-export/g) || []).length, 0,
    "W2 : plus de doublon d'export dans la section « Actions globales »");
  eq((TAB_HTML.match(/>[^<>]*⤓ Exporter…[^<>]*</g) || []).length, 1,
    "W2 : UN SEUL libellé « ⤓ Exporter… » dans tout l'onglet");
  // Le vocabulaire d'export reste déclaré UNE SEULE FOIS, dans le <template> :
  // aucun id `gallery-export-format` (ni <select> d'export actif) hors modèle.
  eq((TAB_HTML.match(/id="gallery-export-format"/g) || []).length, 1,
    "M19 : un seul id `gallery-export-format` dans l'onglet (jamais dupliqué)");
  ok(TAB_HTML.indexOf('id="gallery-export-format"')
    > TAB_HTML.indexOf('<template id="gallery-export-template">'),
    "M19 : cet id vit APRÈS le début du <template> (contenu inerte, cloné à l'ouverture)");
}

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

/* ══ 4bis. Vue « AFFICHAGE GRAND » (P1) : calque ABSOLU de la colonne centrale ══ */
console.log("4bis. Vue zoom : conteneur de la colonne centrale, absolu, jamais fixe");
{
  const iGrid = TAB_HTML.indexOf('id="gallery-grid"');
  const iZoom = TAB_HTML.indexOf('id="gallery-zoom-view"');
  const iSide = TAB_HTML.indexOf('id="gallery-side"');
  ok(iZoom !== -1, "#gallery-zoom-view présent dans l'onglet");
  ok(iGrid < iZoom, "la vue zoom vient APRÈS #gallery-grid (calque au-dessus)");
  ok(iZoom < iSide, "la vue zoom vit DANS la colonne centrale (avant #gallery-side)");
  // Les 4 boutons hôte (le conteneur est FOURNI → pas de chrome brique).
  for (const id of ["gallery-zoom-close", "gallery-zoom-favorite",
    "gallery-zoom-download", "gallery-zoom-fullscreen"]) {
    ok(TAB_HTML.indexOf('id="' + id + '"') !== -1, "bouton hôte de la vue zoom : " + id);
  }
  const zoomTag = (TAB_HTML.match(/<div[^>]*id="gallery-zoom-view"[^>]*>/) || [""])[0];
  ok(/class="[^"]*\bgallery-zoom-view\b/.test(zoomTag), "la vue zoom porte la classe .gallery-zoom-view");
  ok(/style="[^"]*display\s*:\s*none/.test(zoomTag), "la vue zoom est cachée au chargement");
  ok(/id="gallery-zoom-favorite"[\s\S]{0,200}?gallery-lightbox-favorite/.test(TAB_HTML)
    || /gallery-lightbox-favorite[\s\S]{0,200}?id="gallery-zoom-favorite"/.test(TAB_HTML),
    "l'étoile de la vue zoom porte .gallery-lightbox-favorite (pilotée par galleryUpdateLightboxFavorite)");
  ok(/id="gallery-zoom-fullscreen"[^>]*title="[^"]*Ctrl\+Entrée/.test(TAB_HTML)
    || /title="[^"]*Ctrl\+Entrée[^"]*"[\s\S]{0,200}?id="gallery-zoom-fullscreen"/.test(TAB_HTML),
    "le bouton ⛶ annonce son raccourci (Ctrl+Entrée)");

  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (css.match(/\.gallery-zoom-view\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(rule.length > 0, "règle CSS .gallery-zoom-view trouvée");
  ok(/\bposition\s*:\s*absolute\s*;/.test(rule),
    "M4 : la vue zoom est ABSOLUE (calque de la colonne centrale)");
  ok(!/\bposition\s*:\s*fixed\b/.test(rule),
    "M4 : JAMAIS position:fixed (ce serait un overlay modal, plus la colonne centrale)");
  ok(/\binset\s*:\s*0\s*;/.test(rule), "la vue zoom couvre toute la colonne (inset:0)");
  ok(/\bbackground-color\s*:\s*var\(--bg-body\)/.test(rule),
    "la vue zoom est OPAQUE (calque au-dessus de la grille)");
  ok(/display\s*:\s*flex/.test(rule), "la vue zoom centre son média (flex)");
  // Le média remplit la vue (mêmes règles que la vue zoom du pack).
  ok(/\.gallery-zoom-view\s*>\s*\.gallery-lightbox-img/.test(css)
    && /\.gallery-zoom-view\s*>\s*\.gallery-lightbox-video/.test(css),
    "img/vidéo de la vue zoom : width/height 100% + object-fit:contain");
  // Boutons hôte positionnés en absolu (✕ haut-droite, ⛶ bas-droite).
  const btnCls = (css.match(/\.gallery-zoom-btn\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/\bposition\s*:\s*absolute\s*;/.test(btnCls), "boutons de la vue zoom en position absolue");
  ok(/\.gallery-zoom-btn--close\s*\{[^{}]*top\s*:\s*15px[^{}]*right\s*:\s*15px/.test(css),
    "✕ en haut à droite");
  ok(/\.gallery-zoom-btn--fullscreen\s*\{[^{}]*bottom\s*:\s*15px[^{}]*right\s*:\s*15px/.test(css),
    "⛶ en bas à droite");
  ok(/\.gallery-zoom-btn--download\s*\{[^{}]*top\s*:\s*15px[^{}]*right\s*:\s*87px/.test(css)
    && /\.gallery-zoom-btn--favorite\s*\{[^{}]*top\s*:\s*15px[^{}]*right\s*:\s*51px/.test(css),
    "⤓ et ★ à gauche de ✕ (pas de chevauchement)");
  // Calques hors flux du rendu édité : centrés dans la vue zoom.
  ok(/\.gallery-zoom-view\s+\.gallery-lightbox-status\s*\{[^{}]*top\s*:\s*50%/.test(css),
    "message d'état du rendu édité centré dans la vue zoom (hors flux)");
  // La grille n'est JAMAIS masquée par la vue zoom : aucun display:none posé
  // sur #gallery-grid par le JS de l'hôte.
  ok(!/gallery-grid[^\n]*\.style\.display\s*=\s*['"]none/.test(APP_GALLERY),
    "M5 : l'hôte ne masque jamais #gallery-grid");
}

/* ══ 5. Rail de l'éditeur : 300 px + accordéon (P-UI2) ═════════════════════ */
console.log("5. Rail de l'éditeur : 300 px, accordéon et picker en CSS");
{
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const side = (css.match(/\.gallery-editor-side\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(side.length > 0, "règle CSS .gallery-editor-side trouvée");
  ok(/\bwidth\s*:\s*300px\s*;/.test(side),
    "le rail de l'éditeur est large de 300 px (aligné sur le pack)");
  ok(!/min-width\s*:\s*320px/.test(side),
    "plus de min-width:320px : le rail peut se resserrer dans la colonne");
  ok(/\.gallery-editor-control-body\.hidden\s*\{[^{}]*display\s*:\s*none/.test(css),
    "corps de ligne replié = display:none (les <input> restent dans le DOM)");
  ok(/\.gallery-editor-picker\s*\{[^{}]*grid-template-columns\s*:\s*1fr 1fr/.test(css),
    "picker d'ajout en 2 colonnes (familles → items)");
}

/* ══ 6. Overlay de masque FOLLOWER + barre flottante (P-UI3a) ═════════════ */
console.log("6. Masque : follower dans la boîte de l'img, barre flottante hors rail");
{
  // Le follower doit avoir la MÊME BOÎTE DE REPOS que l'image affichée :
  // il vit donc DANS #gallery-editor-viewport, juste après l'<img>.
  const iVp = TAB_HTML.indexOf('id="gallery-editor-viewport"');
  const iImg = TAB_HTML.indexOf('id="gallery-editor-image"');
  const iWrap = TAB_HTML.indexOf('id="gallery-editor-mask-wrap"');
  const iSide = TAB_HTML.indexOf('id="gallery-editor-side"');
  ok(iVp !== -1 && iImg !== -1 && iWrap !== -1, "viewport, image et overlay présents");
  ok(iImg < iWrap, "l'overlay vient APRÈS l'image affichée (il la surmonte)");
  ok(iWrap < iSide, "l'overlay est DANS la boîte du viewport (avant le rail)");
  ok(iWrap < TAB_HTML.indexOf('id="gallery-editor-banner"'),
    "l'overlay est À L'INTÉRIEUR du viewport (avant le bandeau, enfant du stage)");
  // La barre flottante est dans le STAGE, jamais dans le rail.
  const iStage = TAB_HTML.indexOf('class="gallery-editor-stage"');
  const iBar = TAB_HTML.indexOf('id="gallery-editor-mask-bar"');
  ok(iBar !== -1, "barre flottante des outils de masque déclarée dans index.html");
  ok(iStage !== -1 && iBar > iStage && iBar < iSide,
    "la barre flottante vit dans .gallery-editor-stage (au-dessus du viewport)");
  // Aucun id ne vit dans le rail ET dans le stage à la fois.
  const railHtml = TAB_HTML.slice(iSide, TAB_HTML.indexOf('id="gallery-editor-footer"'));
  ok(railHtml.indexOf('gallery-editor-mask-bar') === -1,
    "la barre flottante n'est pas dans le rail");
  ok(TAB_HTML.indexOf('id="gallery-editor-mask-bg"') === -1,
    "plus de fond d'origine (#gallery-editor-mask-bg) : l'aperçu reste dessous");
  // CSS : follower transparent, seul le canvas reçoit les évènements.
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const wrap = (css.match(/\.gallery-editor-mask-wrap\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/pointer-events\s*:\s*none/.test(wrap), "le follower est transparent aux évènements");
  ok(/position\s*:\s*absolute/.test(wrap) && /inset\s*:\s*0/.test(wrap),
    "le follower est absolu sur la boîte de l'image (inset:0)");
  const canvas = (css.match(/\.gallery-editor-mask-canvas\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/pointer-events\s*:\s*auto/.test(canvas), "le canvas du masque reçoit les évènements");
  ok(/position\s*:\s*absolute/.test(canvas) && /touch-action\s*:\s*none/.test(canvas),
    "canvas de masque : absolu et touch-action:none (letterbox posé par le JS)");
  // P-UI3b : le canvas d'AFFICHAGE de l'aperçu est un follower lui aussi,
  // placé entre l'image et l'overlay de masque (le masque reste AU-DESSUS).
  const iLive = TAB_HTML.indexOf('id="gallery-editor-live-wrap"');
  ok(iLive !== -1, "canvas d'affichage de l'aperçu déclaré dans index.html");
  ok(iImg < iLive && iLive < iWrap,
    "P-UI3b : le canvas d'aperçu vient après l'image et AVANT l'overlay de masque");
  const liveWrap = (css.match(/\.gallery-editor-live-wrap\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/pointer-events\s*:\s*none/.test(liveWrap), "le follower d'aperçu est transparent aux évènements");
  ok(/position\s*:\s*absolute/.test(liveWrap) && /inset\s*:\s*0/.test(liveWrap),
    "le follower d'aperçu est absolu sur la boîte de l'image (inset:0)");
  ok(/\.gallery-editor-image--covered\s*\{[^{}]*visibility\s*:\s*hidden/.test(css),
    "l'img est couverte par visibility:hidden (la boîte de layout survit au viewport)");
  const bar = (css.match(/\.gallery-editor-mask-bar\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/top\s*:\s*8px/.test(bar) && /left\s*:\s*50%/.test(bar)
    && /translateX\(-50%\)/.test(bar), "barre flottante : haut-centre du stage");
  const note = (css.match(/\.gallery-editor-mask-note\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/position\s*:\s*absolute/.test(note) && /bottom\s*:/.test(note) && /left\s*:/.test(note),
    "note du masque : bas-gauche, en absolu (hors follower, jamais zoomée)");
}

/* ══ 7. Panneau d'infos SANS action + bloc « Actions » en CSS (parité pack) ═
      Refonte : le panneau d'infos de droite ne porte QUE de l'information
      (mutant W1 : aucune action métier) ; les actions vivent dans le bloc
      « Actions » de la colonne de gauche, en boutons pleine largeur / rangées
      de 2 (modèle holaf_image_viewer.css:204-240).                        ══ */
console.log("7. Panneau d'infos sans action, bloc Actions en rangées de 2 (style pack)");
{
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  // W1 : plus AUCUN pied d'actions dans le panneau d'infos (ni CSS, ni action
  // déclarée dans la brique).
  ok(!/#gallery-info\s+\.holaf-infopane-actions--footer/.test(css),
    "W1 : plus de règle CSS de pied d'actions sous #gallery-info");
  ok(APP_GALLERY.indexOf("holaf-infopane-actions--footer") === -1
    || !/querySelector[^\n]*holaf-infopane-actions--footer/.test(APP_GALLERY),
    "W1 : le JS de l'hôte ne cible plus de pied d'actions du panneau d'infos");
  // Les boutons de BLOC (copie / workflow) restent lisibles : pas de coupure
  // au milieu d'un mot (la brique hérite `word-break: break-word`).
  const blockBtn = (css.match(/#gallery-info\s+\.holaf-infopane-actions\s+\.holaf-infopane-button\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(blockBtn.length > 0, "les boutons de bloc du panneau d'infos ont leur règle sous #gallery-info");
  ok(/word-break\s*:\s*normal/.test(blockBtn),
    "[Z5] word-break:normal — aucun libellé coupé en plein mot");
  ok(/overflow-wrap\s*:\s*normal/.test(blockBtn),
    "[Z5] overflow-wrap:normal — aucune coupure au milieu d'un mot");
  ok(/hyphens\s*:\s*none/.test(blockBtn), "[Z5] hyphens:none — pas de césure automatique");
  ok(/min-width\s*:\s*0/.test(blockBtn),
    "min-width:0 : le bouton peut se contraindre sans déborder de la colonne");

  // Le BLOC « ACTIONS » de la colonne de gauche : pile de rangées, boutons qui
  // partagent la largeur (`flex: 1 1 0`) — gabarit du pack.
  const group = (css.match(/\.gallery-actions-group\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(group.length > 0, "règle CSS .gallery-actions-group trouvée");
  ok(/flex-direction\s*:\s*column/.test(group), "le bloc Actions est une PILE verticale (parité pack)");
  const rows = (css.match(/\.gallery-actions-rows\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/flex-direction\s*:\s*column/.test(rows) && /\bgap\s*:/.test(rows),
    "les rangées d'actions sont empilées avec un espacement régulier");
  const row = (css.match(/\.gallery-actions-row\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/\bdisplay\s*:\s*flex\s*;/.test(row) && /\bgap\s*:/.test(row),
    "une rangée d'actions = flex (2 boutons côte à côte)");
  const btn = (css.match(/\.gallery-action-button,\s*\.gallery-actions-select\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(btn.length > 0, "règle CSS .gallery-action-button trouvée");
  ok(/flex\s*:\s*1 1 0/.test(btn), "chaque bouton partage la largeur de sa rangée (flex: 1 1 0)");
  ok(/white-space\s*:\s*normal/.test(btn) && /word-break\s*:\s*normal/.test(btn),
    "les libellés se replient aux ESPACES, jamais coupés en plein mot");
  ok(/box-sizing\s*:\s*border-box/.test(btn) && /width\s*:\s*100%/.test(btn),
    "chaque bouton remplit sa cellule sans déborder");
  ok(/\.gallery-action-button:disabled\s*\{[^{}]*cursor\s*:\s*not-allowed/.test(css),
    "un bouton désactivé ne se clique pas (curseur) et reste lisible (opacité)");
  // Les rangées de 2 du modèle pack : Supprimer|Restaurer, Éditer|Réinitialiser,
  // Exporter|Réinitialiser (filtres). On vérifie l'ORDRE et le REGROUPEMENT.
  const iBar = TAB_HTML.indexOf('id="gallery-actions"');
  const bar = TAB_HTML.slice(iBar, TAB_HTML.indexOf('</aside>', iBar));
  const rowOf = (id) => {
    const i = bar.indexOf('id="' + id + '"');
    return i === -1 ? -1 : bar.lastIndexOf('<div class="gallery-actions-row">', i);
  };
  ok(rowOf("gallery-action-favorite") !== -1 && rowOf("gallery-action-tags") !== -1,
    "Favori et Tags vivent dans le bloc Actions");
  for (const pair of [["gallery-action-delete", "gallery-action-restore"],
    ["gallery-action-edit", "gallery-action-reset-edits"],
    ["gallery-action-export", "gallery-action-reset-filters"]]) {
    eq(rowOf(pair[0]), rowOf(pair[1]),
      "rangée de 2 : " + pair[0] + " | " + pair[1]);
  }
  ok(rowOf("gallery-action-favorite") !== rowOf("gallery-action-delete"),
    "Favori et Supprimer ne partagent pas la même rangée");
  // Les 6 actions MÉTIER ne vivent plus que dans le bloc Actions (mutant W1).
  for (const [id, fn] of [["gallery-action-edit", "galleryActionEdit()"],
    ["gallery-action-reset-edits", "galleryActionResetEdits()"],
    ["gallery-action-export", "galleryActionExport()"],
    ["gallery-action-favorite", "galleryBulkFavorite()"],
    ["gallery-action-tags", "galleryBulkTags()"],
    ["gallery-action-delete", "galleryBulkDelete()"]]) {
    const tag = (bar.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>')) || [""])[0];
    ok(tag.length > 0, "bouton du bloc Actions présent : " + id);
    ok(tag.indexOf(fn) !== -1, id + " est câblé sur " + fn);
  }
  // Pleine largeur : le panneau d'infos n'est pas une colonne étroite centrée.
  ok(!/#gallery-info\s*\{[^}]*max-width/s.test(css),
    "[négatif] #gallery-info n'est pas borné en largeur (pas de colonne étroite centrée)");
}

/* ══ 7bis. Bloc « Actions » : le JS suit la sélection (W4/W5) ═════════════
      Un bouton actif sans sélection, ou un bouton grisé sans explication,
      sont des défauts : le contrôle est STATIQUE ici (source + code), le
      contrôle DYNAMIQUE vit dans test_gallery_export.mjs §11.            ══ */
console.log("7bis. Bloc Actions : source unique de l'état (sélection + explication)");
{
  const upd = (APP_GALLERY.match(/function galleryUpdateActionBar\(\)\s*\{([\s\S]*?)\n\}/) || [])[1] || "";
  ok(upd.length > 0, "galleryUpdateActionBar() trouvée dans app-gallery.js");
  ok(/galleryActionTargets\(\)/.test(upd),
    "W4 : l'état du bloc est calculé depuis les CIBLES (la sélection)");
  ok(!/classList\.add\('hidden'\)/.test(upd),
    "W4 : le bloc n'est JAMAIS masqué (parité pack : boutons grisés à la place)");
  for (const id of ["gallery-action-favorite", "gallery-action-tags", "gallery-action-delete",
    "gallery-action-edit", "gallery-action-reset-edits", "gallery-action-export",
    "gallery-action-create-album", "gallery-action-auto-tag", "gallery-action-clear-selection"]) {
    ok(upd.indexOf("'" + id + "'") !== -1,
      "W4 : le bloc pilote l'état de " + id);
  }
  // W5 : chaque état posé passe par gallerySetActionState (title + aria-label).
  ok(/gallerySetActionState\(/.test(upd), "W5 : les états passent par gallerySetActionState");
  const setter = (APP_GALLERY.match(/function gallerySetActionState\(id, opts\)\s*\{([\s\S]*?)\n\}/) || [])[1] || "";
  ok(setter.length > 0, "gallerySetActionState() trouvée");
  ok(/el\.disabled\s*=/.test(setter), "W5 : le bouton est réellement désactivé (disabled)");
  ok(/el\.title\s*=/.test(setter) && /setAttribute\('aria-label'/.test(setter),
    "W5 : le bouton porte TOUJOURS une explication (title + aria-label)");
  ok(/galleryState\.busy/.test(setter), "un appel réseau en cours grise le bouton");
}

/* ══ 7ter. Barre d'état : le compteur « Sélectionnés » n'est JAMAIS coupé ══
      (mutant W6 : le texte était rogné au bord droit).                     ══ */
console.log("7ter. Barre d'état : compteurs jamais coupés (flex-wrap + ellipse propre)");
{
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const footTag = (TAB_HTML.match(/<footer[^>]*id="gallery-statusbar"[^>]*>/) || [""])[0];
  ok(footTag.length > 0, "#gallery-statusbar présent dans l'onglet Galerie");
  ok(/\bflex-wrap\b/.test(footTag),
    "W6 : la barre se replie (flex-wrap) : le second compteur passe à la ligne si besoin");
  ok(/\bmin-w-0\b|min-width/.test(footTag) || /#gallery-statusbar\s*\{[^}]*min-width\s*:\s*0/.test(css),
    "W6 : la barre peut se contraindre (min-width: 0) dans la rangée flexible");
  const bar = (css.match(/#gallery-statusbar\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(/\boverflow\s*:\s*hidden/.test(bar), "W6 : la barre borne son débordement (overflow: hidden)");
  const span = (css.match(/#gallery-statusbar\s*>\s*span\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(span.length > 0, "W6 : les compteurs de la barre d'état ont leur propre règle");
  ok(/\bmin-width\s*:\s*0/.test(span), "W6 : chaque compteur peut se contraindre (min-width: 0)");
  ok(/\bmax-width\s*:\s*100%/.test(span), "W6 : un compteur ne dépasse jamais la barre (max-width: 100%)");
  ok(/\boverflow\s*:\s*hidden/.test(span), "W6 : le débordement du texte est maîtrisé");
  ok(/\btext-overflow\s*:\s*ellipsis/.test(span),
    "W6 : si la place manque encore, le texte est TRONQUÉ PROPREMENT (ellipse)");
  ok(/\bwhite-space\s*:\s*nowrap/.test(span),
    "W6 : le compteur reste sur une ligne (il est renvoyé à la ligne par le parent, pas coupé en plein mot)");
  // Les deux compteurs restent des <span> DIRECTS de la barre (la règle `> span`
  // s'applique à eux) : un <div> intermédiaire les sortirait de la règle.
  const footHtml = TAB_HTML.slice(TAB_HTML.indexOf('id="gallery-statusbar"'),
    TAB_HTML.indexOf("</footer>", TAB_HTML.indexOf('id="gallery-statusbar"')));
  for (const id of ["gallery-statusbar-count", "gallery-statusbar-selection"]) {
    const tag = (footHtml.match(new RegExp('<[a-z]+[^>]*id="' + id + '"')) || [""])[0];
    ok(/^<span/.test(tag), "le compteur " + id + " est un <span> DIRECT de la barre");
  }
}

/* ══ 8. Menus : libellés alignés sur la galerie ComfyUI (mêmes mots) ═══════ */
console.log("8. Menus : tri, plage de dates et recherche alignés sur le pack");
{
  const sortSel = (TAB_HTML.match(/<select id="gallery-filter-sort"[\s\S]*?<\/select>/) || [""])[0];
  ok(sortSel.length > 0, "#gallery-filter-sort trouvé");
  ok(/<option value="created_at_desc">Plus récents<\/option>/.test(sortSel),
    "[Z7] tri par défaut : « Plus récents » (comme le pack)");
  ok(/<option value="created_at_asc">Plus anciens<\/option>/.test(sortSel),
    "[Z7] tri inverse : « Plus anciens » (comme le pack)");
  ok(!/>Récents</.test(sortSel) && !/>Anciens</.test(sortSel),
    "[Z7] [négatif] plus de libellé « Récents » / « Anciens » isolés dans le tri");
  const fromLabel = (TAB_HTML.match(/<label for="gallery-filter-from"[^>]*>([^<]*)</) || [])[1] || "";
  const toLabel = (TAB_HTML.match(/<label for="gallery-filter-to"[^>]*>([^<]*)</) || [])[1] || "";
  eq(fromLabel.trim(), "De", "[Z7] plage de dates : borne basse « De » (comme le pack)");
  eq(toLabel.trim(), "À", "[Z7] plage de dates : borne haute « À » (comme le pack)");
  const search = (TAB_HTML.match(/<input id="gallery-search"[^>]*>/) || [])[0] || "";
  ok(search.indexOf('placeholder="Rechercher un nom de fichier..."') !== -1,
    "[Z7] recherche : placeholder « Rechercher un nom de fichier... » (comme le pack)");
  // Les libellés des formats (modale d'export) ne bougent pas.
  ok(TAB_HTML.indexOf("Original (sans conversion)") !== -1,
    "les libellés de format de la modale restent inchangés");
}

console.log("\n\u2705 test_gallery_layout : " + n + " assertions PASSENT");
