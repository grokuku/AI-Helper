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
  // CHOIX DU FORMAT D'EXPORT accessible depuis la BARRE DE SÉLECTION d'un
  // bouton dédié (à côté de « ⤓ Télécharger »), en plus du panneau d'infos et
  // du bas de la colonne de gauche.
  "gallery-export-open-bar",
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

/* ══ 1ter. Barre de SÉLECTION : « ⤓ Exporter… » à côté de « ⤓ Télécharger » ══ */
console.log("1ter. Barre de sélection : le choix du format d'export est à portée de main");
{
  const iBar = TAB_HTML.indexOf('id="gallery-actions"');
  const iEnd = TAB_HTML.indexOf('</aside>', iBar);
  ok(iBar !== -1 && iEnd > iBar, "#gallery-actions trouvée dans la colonne de gauche");
  const bar = TAB_HTML.slice(iBar, iEnd);
  const iDl = bar.indexOf('id="gallery-action-download"');
  const iExp = bar.indexOf('id="gallery-export-open-bar"');
  ok(iExp !== -1, "M19 : bouton « ⤓ Exporter… » présent dans #gallery-actions");
  ok(iDl !== -1 && iDl < iExp, "le bouton d'export suit « ⤓ Télécharger » (voisinage immédiat)");
  const expTag = (bar.match(/<button[^>]*id="gallery-export-open-bar"[^>]*>/) || [""])[0];
  ok(expTag.length > 0, "le bouton d'export est bien un <button>");
  ok(expTag.indexOf("galleryOpenExportModal()") !== -1,
    "M19 : le bouton de la barre OUVRE la modale d'export (handler branché)");
  ok(/title="[^"]*format d'export[^"]*"/.test(expTag),
    "le bouton DIT ce qu'il fait (title = choix du format d'export)");
  ok(bar.indexOf('>⤓ Exporter…<') !== -1, "libellé visible du bouton : « ⤓ Exporter… »");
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

/* ══ 7. Panneau d'infos LISIBLE : grille 2 colonnes, jamais coupé en plein
      mot (les 6 actions du pied se partageaient 300 px, ~42 px chacune). ══ */
console.log("7. Panneau d'infos : grille 2 colonnes, libellés jamais coupés en plein mot");
{
  const css = APP_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const footer = (css.match(/#gallery-info\s+\.holaf-infopane-actions--footer\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(footer.length > 0, "le pied du panneau d'infos est mis en page sous #gallery-info");
  ok(/display\s*:\s*grid/.test(footer), "pied du panneau : GRILLE (plus une rangée de 6 boutons flex)");
  ok(/grid-template-columns\s*:\s*repeat\(\s*2\s*,/.test(footer),
    "grille à 2 COLONNES (chaque bouton ~137 px dans 300 px)");
  const btn = (css.match(/#gallery-info\s+\.holaf-infopane-actions--footer\s+\.holaf-infopane-button\s*\{([^{}]*)\}/) || [])[1] || "";
  ok(btn.length > 0, "les boutons du pied du panneau ont leur propre règle");
  ok(/word-break\s*:\s*normal/.test(btn),
    "[Z5] word-break:normal — fini le `break-word` hérité de la racine de la brique");
  ok(/overflow-wrap\s*:\s*normal/.test(btn),
    "[Z5] overflow-wrap:normal — aucune coupure au milieu d'un mot");
  ok(/hyphens\s*:\s*none/.test(btn), "[Z5] hyphens:none — pas de césure automatique");
  ok(/box-sizing\s*:\s*border-box/.test(btn) && /width\s*:\s*100%/.test(btn),
    "chaque bouton remplit sa colonne (largeur = 100 % de la cellule grille)");
  ok(/min-width\s*:\s*0/.test(btn), "min-width:0 : la cellule grille peut se contraindre sans déborder");
  ok(/flex\s*:\s*(initial|none|0)/.test(btn),
    "le `flex: 1` de la brique est neutralisé (la grille dimensionne)");
  // Les 6 actions sont TOUJOURS là, dans le MÊME ordre (index 0..5 marqués par
  // position dans app-gallery.js) : la mise en page ne touche pas aux index.
  for (const [idx, id] of [[0, "minipaint"], [1, "reset-edits"], [2, "download"],
    [3, "favorite"], [4, "download-workflow"], [5, "exporter"]]) {
    const i = APP_GALLERY.indexOf("id: '" + id + "'");
    ok(i !== -1, "action `" + id + "` toujours déclarée dans le panneau d'infos");
    ok(APP_GALLERY.indexOf("var GALLERY_" + (idx === 0 ? "TOOL" : idx === 1 ? "RESET"
      : idx === 2 ? "DOWNLOAD" : idx === 5 ? "EXPORT" : "FAVORITE") + "_ACTION_INDEX") !== -1
      || idx === 3 || idx === 4,
      "index " + idx + " (`" + id + "`) toujours repérable par position");
  }
  eq((APP_GALLERY.match(/var GALLERY_DOWNLOAD_ACTION_INDEX = (\d+);/) || [])[1], "2",
    "GALLERY_DOWNLOAD_ACTION_INDEX reste 2 (les tests et le hint par position en dépendent)");
  eq((APP_GALLERY.match(/var GALLERY_EXPORT_ACTION_INDEX = (\d+);/) || [])[1], "5",
    "GALLERY_EXPORT_ACTION_INDEX reste 5 (dernière action du pied)");
  // Pleine largeur : le panneau d'infos n'est pas une colonne étroite centrée.
  ok(!/#gallery-info\s*\{[^}]*max-width/s.test(css),
    "[négatif] #gallery-info n'est pas borné en largeur (pas de colonne étroite centrée)");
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
