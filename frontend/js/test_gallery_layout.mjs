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

console.log("\n\u2705 test_gallery_layout : " + n + " assertions PASSENT");
