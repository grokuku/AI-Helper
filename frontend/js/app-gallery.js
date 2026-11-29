/* ══════════════════════════════════════════════════════════════════════════
 * app-gallery.js — Onglet « Galerie » du front AI-Helper.
 *
 * CONSULTATION (commit backend 0d5e8c6) : liste paginée + grille virtualisée +
 * visionneuse + panneau d'informations.
 * GESTION (cette étape) : FILTRES (type / sous-dossier / nom / dates / tri),
 * vue CORBEILLE (status=trashed), SUPPRESSION (optimiste + rollback) et
 * ACTIONS GROUPÉES (delete/restore/purge + téléchargement), restauration,
 * purge (avec confirmation), téléchargement de l'original (grille, infopane,
 * lightbox), toasts et verrouillage pendant les appels.
 * ALBUMS PUBLICS (phase 3, app-albums.js) : cet adaptateur expose les helpers
 * partagés (apiRequest/setBusy/confirm) et route l'action « Purger » vers
 * l'avertissement « figure dans N album(s) public(s) » ; la création/gestion
 * des albums vit dans le script frère frontend/js/app-albums.js.
 *
 * ADAPTATEUR des briques holaf VENDUES (frontend/vendor/holaf/, jamais
 * modifiées — cf. holaf-manifest.json + `holaf check`) :
 *   - window.HolafCollection  → liste paginée virtualisée (données pures)
 *   - window.HolafThumbCache  → cache + ordonnanceur de vignettes (stratégie URL)
 *   - window.HolafGrid        → grille virtualisée DOM
 *   - window.HolafLightbox    → visionneuse (zoom/pan via HolafViewport)
 *   - window.HolafViewport    → géométrie zoom/pan injectée dans la lightbox
 *   - window.HolafInfoPane    → panneau d'informations (champs + blocs copiables)
 *
 * Ce fichier ne contient QUE le métier de l'hôte : endpoints, construction des
 * URL, formatage FR, i18n FR injectée, et le branchement des callbacks des
 * briques. AUCUNE mécanique générique n'est réimplémentée ici.
 *
 * Réglage de taille d'affichage : SLIDER IDENTIQUE À ComfyUI
 * (js/image_viewer/image_viewer_ui.js : min=80 max=300 step=10, défaut 150) ;
 * il pilote à la fois la taille des cellules de la grille ET la taille de
 * vignette demandée au serveur, « snappée » sur les tailles servies par le
 * backend AI-Helper {128, 256, 512} (backend/routes/media.py : THUMB_SIZES).
 * ────────────────────────────────────────────────────────────────────────── */

/* ── Constantes ──────────────────────────────────────────────────────────── */

// Pagination de GET /api/media (limit max backend = 200).
var GALLERY_PAGE_SIZE = 60;
// Fenêtre de préchargement autour d'un média ouvert (navigation visionneuse).
var GALLERY_PREFETCH = 10;

// Slider de taille d'affichage — MÊMES bornes que la galerie ComfyUI.
var GALLERY_DISPLAY_MIN = 80;
var GALLERY_DISPLAY_MAX = 300;
var GALLERY_DISPLAY_STEP = 10;
var GALLERY_DISPLAY_DEFAULT = 150;
var GALLERY_DISPLAY_KEY = 'gallery-display-size';

// Mode d'affichage des vignettes — PRÉFÉRENCE LOCALE (aucune requête) :
//   'cover'   = la vignette REMPLIT la cellule (recadrée) — DÉFAUT historique ;
//   'contain' = image ENTIÈRE visible (lettrage sur le fond de la cellule).
var GALLERY_VIEW_MODE_KEY = 'gallery-view-mode';
var GALLERY_VIEW_MODES = ['cover', 'contain'];
var GALLERY_VIEW_MODE_DEFAULT = 'cover';
// Classe posée sur la grille quand « Entière » est actif : le CSS de l'hôte en
// dérive `object-fit: contain` pour TOUTES les cellules — y compris celles
// RECYCLÉES par la brique — donc aucun re-rendu ni requête n'est nécessaire.
var GALLERY_VIEW_MODE_CLASS = 'gallery-grid--contain';

// ÉTAT DE TRAVAIL de l'onglet (filtres + tri + vue + sélection dossiers/tags +
// favori + position de défilement) — PRÉFÉRENCE LOCALE (localStorage), comme
// GALLERY_DISPLAY_KEY / GALLERY_VIEW_MODE_KEY. Persisté pour que fermer puis
// rouvrir l'onglet (ou recharger la page) retrouve le contexte de travail.
// Un OBJET unique validé à la lecture (valeurs invalides/obsolètes → défauts).
var GALLERY_STATE_KEY = 'gallery-state';
// Types acceptés par le filtre « Type » (options du <select>) : '' = Tous.
var GALLERY_KINDS = ['', 'image', 'video', 'audio'];
// PORTÉE de la recherche `?q_scope=` (miroir de `Q_SCOPES` côté backend) :
// `filename` est le DÉFAUT (comportement et coût historiques, rien n'est
// envoyé) ; `prompt` / `workflow` / `all` sont OPT-IN explicites.
var GALLERY_Q_SCOPES = ['filename', 'prompt', 'workflow', 'all'];
// SÉMANTIQUE du filtre multi-tags (miroir de `TAGS_MODES`) : `any` = DÉFAUT
// historique (OU, rien n'est envoyé) ; `all` = ET, SEUL cas où l'on écrit
// `tags_mode=all` (une valeur inconnue ferait répondre 400).
var GALLERY_TAGS_MODES = ['any', 'all'];
// DISPONIBILITÉ du workflow : '' (aucun filtre) | '1' (avec) | '0' (sans).
// Un SEUL toggle côté web : le couple Interne/Externe du pack ComfyUI n'a
// aucun sens ici (tous les médias sont « de la galerie »).
var GALLERY_WORKFLOW_FILTERS = ['', '1', '0'];
// Paramètre d'EMBED des métadonnées à l'export (PNG seulement, cf.
// GET /api/media/export/capabilities → metadata.param).
var GALLERY_EXPORT_METADATA_PARAM = 'include_metadata';
// Bornes de sûreté des listes persistées (anti-payload) et de la position.
var GALLERY_STATE_LIST_MAX = 200;
// Délai de débounce avant d'écrire la position de défilement (une écriture
// après la fin du scroll, jamais une par pixel).
var GALLERY_SCROLL_PERSIST_MS = 300;

// Tailles de vignettes servies par le backend AI-Helper (THUMB_SIZES).
var GALLERY_THUMB_SIZES = [128, 256, 512];

// Debounce de la recherche par nom (ms) avant de relancer la liste.
var GALLERY_SEARCH_DEBOUNCE = 350;

// Rafraîchissement AUTOMATIQUE de la galerie (ms). Poll léger : on interroge
// seulement la TÊTE de liste (page 1, limit GALLERY_POLL_LIMIT, MÊMES filtres
// et tri que la vue courante) et on réconcilie. Détecte les médias poussés par
// l'extérieur (node ComfyUI, autre onglet) sans action manuelle.
//   10 s : compromis réactivité / charge. La requête de tête est minuscule et
//   bornée (GALLERY_POLL_LIMIT items), soit ~6 req/min — négligeable devant les
//   vignettes, et assez court pour que l'utilisateur voie arriver un média
//   poussé par ComfyUI presque en direct. (Avant : 15 s, mais le tick était
//   suspendu dès que la liste était scrollée — cf. galleryPollCheck.)
var GALLERY_POLL_MS = 10000;
// Items lus à chaque tick de tête. Assez pour couvrir plusieurs ajouts d'un
// coup ET pour retrouver la tête courante ; au-delà, on resynchronise.
var GALLERY_POLL_LIMIT = 30;

// Reprise UNIQUE et bornée d'une vignette après un échec de chargement <img>
// (un <img> en erreur ne se recharge pas tout seul, la cellule resterait
// bloquée sur l'état d'erreur). Délai court (ms) : laisse passer un aléa
// réseau transitoire, puis on renonce et on affiche l'état d'erreur.
var GALLERY_THUMB_RETRY_MS = 1500;

// Délai MAXIMAL d'attente d'une vignette avant de basculer sur un état
// d'erreur EXPLICITE. Un <img> dont la requête reste bloquée (réseau figé,
// serveur/proxy bloqué, stockage qui ne répond pas) ne déclenche NI `load`
// NI `error` : sans cette borne, la cellule resterait sur un placeholder
// neutre — visuellement « vide » et impossible à diagnostiquer.
// Surchargeable via `AppGallery.state.thumbPendingMs` (tests headless).
var GALLERY_THUMB_PENDING_MS = 20000;

/* ── Pré-chargement des vignettes autour de la zone visible ──────────────── */

// Facteur de buffer de RENDU de la grille (multiple de la hauteur de vue).
// La brique HolafGrid rend les cellules dans [scrollTop − vh×k, scrollTop +
// vh + vh×k] et CHAQUE cellule rendue pose son `<img src>` : c'est le
// pré-chargement réseau principal (le navigateur télécharge en avance).
//   1,5 (défaut de la brique, ancien réglage) → ~5 rangées d'avance ;
//   2,5 (ici)                                → ~8 rangées d'avance.
// Justification : à la vitesse de scroll mesurée (~1 rangée / 87 ms au
// harnais), l'avance utile passe de ~0,4 s à ~0,7 s, sans faire exploser le
// DOM (~+1/3 de cellules en pool au repos : 54→72 en haut, 84→120 au milieu,
// recyclées par la brique).
var GALLERY_GRID_BUFFER_FACTOR = 2.5;
// Gouttière de grille — passée à la brique ET utilisée par le calcul des
// rangées de pré-charge ci-dessous (mêmes entrées que la brique).
var GALLERY_GRID_GAP = 12;

// Pré-chargement EXPLICITE de pixels AU-DELÀ de la fenêtre rendue : en
// stratégie 'url', `thumbCache.prefetch()` ne mémorise que l'URL (AUCUNE
// requête réseau) ; le téléchargement réel est fait par l'hôte avec des
// `<img>` invisibles, à concurrence bornée pour ne pas saturer la file de
// connexions du navigateur. Les rangées les plus proches du visible partent
// en premier.
var GALLERY_PRELOAD_EXTRA_ROWS = 4;   // rangées au-delà du rendu, par côté
var GALLERY_PRELOAD_CONCURRENCY = 3;  // téléchargements simultanés max
var GALLERY_PRELOAD_MAX_ITEMS = 48;   // budget par mise à jour de plage
// Borne d'attente d'une pré-charge : un <img> qui ne déclenche NI load NI
// error (requête morte) ne doit pas immobiliser un créneau pour toujours.
var GALLERY_PRELOAD_TIMEOUT_MS = 30000;

/* Ordre + purge de la file de pré-charge (inspiré du pack ComfyUI).
 *
 * La galerie du pack (js/image_viewer/image_viewer_gallery.js :
 * prefetchAhead(), l.499-528) ne pré-charge QUE dans le sens de lecture et
 * borne chaque passe par les créneaux LIBRES de la file (« slots =
 * concurrency − active »). Adapté ici à la fenêtre SYMÉTRIQUE du web :
 *   1. les rangées du côté VERS lequel on défile entrent EN PREMIER dans la
 *      file — le sens est déduit du déplacement de la plage visible émise par
 *      la grille (start qui augmente = vers le bas) ;
 *   2. une entrée ENCORE EN FILE qui sort de la bande de pré-charge courante
 *      (rangées rendues ± GALLERY_PRELOAD_EXTRA_ROWS) est ABANDONNÉE : un
 *      scroll très rapide ne charge plus les rangées intermédiaires sautées
 *      (harnais Chromium, 960 médias / 120 ms : file 203 → 33 après un saut,
 *      requêtes « laissées derrière » 108 → 0, requêtes serveur −28 %).
 * GALLERY_PRELOAD_STALE_GRACE_ROWS : marge (en rangées) avant d'abandonner —
 * évite un va-et-vient purge/remise en file sur un scroll régulier ; le coût
 * d'un retour est nul (dédup LRU + in-flight à la ré-entrée dans la bande).
 */
var GALLERY_PRELOAD_STALE_GRACE_ROWS = 1;
// Annulation des pré-charges EN VOL devenues périmées (rangée hors bande de
// plus de N rangées) : libère un créneau de connexion au profit des rangées
// qui arrivent, au prix d'un éventuel re-téléchargement au retour (le LRU ne
// garde que l'URL, pas les pixels en stratégie 'url'). 0 = désactivé.
// Mesuré au harnais Chromium : AUCUNE différence sur requêtes, placeholders
// ni temps de stabilisation → désactivé par défaut.
var GALLERY_PRELOAD_CANCEL_STALE_ROWS = 0;

// Cache LRU d'URL de vignettes (brique holaf-thumbcache). Une URL ≈ 70 octets:
// 3000 entrées ≈ 200 Ko — couvre plusieurs écrans de remontée pour qu'un
// retour sur une zone déjà vue soit un « hit » (aucune re-demande).
var GALLERY_THUMB_CACHE_CAPACITY = 3000;
// Chargements simultanés de la brique. En stratégie 'url', `load` ne fait
// qu'un aller-retour mémoire : ce n'est PAS le régulateur réseau ici (cf.
// GALLERY_PRELOAD_CONCURRENCY + file du navigateur). Défaut conservé.
var GALLERY_THUMB_CONCURRENCY = 6;
// Piste UI — NON implémentée : un réglage « Pré-charge : normale / élevée »
// pourrait multiplier GALLERY_PRELOAD_EXTRA_ROWS et
// GALLERY_PRELOAD_CONCURRENCY (×1 / ×2, plafonné à GALLERY_PRELOAD_MAX_ITEMS)
// et persister dans localStorage comme GALLERY_DISPLAY_KEY. Non retenu pour
// l'instant : les valeurs actuelles mesurent 0 placeholder en scroll rapide.

// Glyphes des états de vignette : VISIBLES et DISTINCTS les uns des autres.
//   ⏳ = en attente de chargement ; ⚠ = échec de chargement (image) ;
//   🚫 = aucune vignette produisible (décision backend, image).
//   ▶ = visuel VIDÉO explicite : ni erreur, ni indisponibilité générique.
// Le glyphe de TYPE (🖼️/🎬/🎵) reste réservé au badge et à l'audio.
var GALLERY_PH_PENDING = '⏳';
var GALLERY_PH_ERROR = '⚠';
var GALLERY_PH_UNAVAILABLE = '🚫';
// Visuel de repli pour une VIDÉO sans vignette (extraction impossible côté
// serveur : source illisible, format, délai) : un état « vidéo » CLAIR plutôt
// qu'un triangle d'alerte.
var GALLERY_PH_VIDEO = '▶';

/* ── Miniatures ANIMÉES des vidéos (aperçu au survol) ────────────────────
 *
 * Stratégie retenue : la vignette STATIQUE reste l'état par défaut (aucun coût),
 * et une VIDÉO est jouée — muette, en boucle, lecture automatique — UNIQUEMENT
 * au survol de sa cellule, dans un <video> superposé à la vignette. C'est
 * EXACTEMENT le principe de la galerie LOCALE du pack ComfyUI
 * (js/image_viewer/image_viewer_gallery.js#attachVideoHoverListeners, délai
 * HOVER_DELAY_MS = 100), reproduit ici. Pas de génération/transcodage côté
 * serveur : on streame l'original via la route existante
 * `/api/media/<id>/download` (Range supporté par send_file), et le NAVIGATEUR
 * cache/revalide l'URL (ETag/Last-Modified) — aucun cache JS n'est nécessaire
 * (le pack local s'appuie de même sur le cache HTTP de son URL `/images/full`).
 *
 * Coût maîtrisé :
 *   - UNE SEULE vidéo animée à la fois (GALLERY_VIDEO_PREVIEW_MAX) — le pointeur
 *     ne survole qu'une cellule, la borne protège des cas stylet/tactile ;
 *   - arrêt + retrait du <video> au `mouseleave`, au recyclage de la cellule
 *     (release) et quand l'onglet passe en arrière-plan (visibilitychange) ;
 *   - léger délai (GALLERY_VIDEO_PREVIEW_DELAY, identique au local) avant de
 *     démarrer : un survol furtif ne déclenche aucun téléchargement.
 * Options ÉCARTÉES : WebP/GIF animé généré par ffmpeg (transcodage systématique
 * + stockage dérivé), et lecture simultanée de N vidéos (surcharge CPU/décodage
 * et saccades de la grille). */
var GALLERY_VIDEO_PREVIEW_MAX = 1;
// MÊME délai que la galerie LOCALE du pack (image_viewer_gallery.js :
// HOVER_DELAY_MS = 100) : un survol furtif ne déclenche rien.
var GALLERY_VIDEO_PREVIEW_DELAY = 100;

// Vidéos d'aperçu EN COURS (borne de simultanéité) + fonction d'arrêt global.
var galleryVideoPreviewEls = new Set();

// Valeurs de tri exposées par le backend (GET /api/media?sort=).
// Union FERMÉE des 6 tris de ``backend/routes/media.py::_SORT_SQL`` : c'est
// aussi la liste qui valide l'état persisté (localStorage), donc une valeur
// ajoutée ici DOIT exister dans le <select> de index.html et dans le backend.
var GALLERY_SORTS = [
  'created_at_desc', 'created_at_asc',
  'name_asc', 'name_desc',
  'size_desc', 'size_asc',
];

// Longueur maximale d'un tag (miroir de TAG_MAX_LEN côté backend).
var GALLERY_TAG_MAX_LEN = 50;

/* ── Export : FORMAT de fichier + QUALITÉ (galerie web) ─────────────────────
 *
 * Liste FERMÉE, miroir EXACT de ``EXPORT_IMAGE_FORMATS`` du backend
 * (backend/routes/media.py), consommée par `GET /api/media/<id>/export`.
 * `frontend/js/test_gallery_export.mjs` vérifie la parité DANS LES DEUX SENS :
 *   (a) cette liste ↔ source Python ;
 *   (b) les <option> de index.html ↔ cette liste ;
 *   (c) les libellés ↔ cette liste.
 * Ajouter un format d'un seul côté fait donc échouer la suite : c'est ce
 * contrôle qui aurait évité le bug WAV/MP3 du pack ComfyUI (une option d'UI
 * que le backend refusait).
 *
 * PHASE F : `tiff` entre ici en même temps que dans le pack ComfyUI, qui
 * exportait déjà TIFF. La cohérence INTER-HÔTES (même union d'images des deux
 * côtés) est épinglée par ``backend/tests/test_export_format_parity_cross_host.py``.
 *
 * La valeur `''` (DÉFAUT) signifie ORIGINAL : aucun paramètre `format` n'est
 * envoyé, le fichier est servi tel quel par `/download` — comportement
 * historique inchangé, y compris pour les vidéos et les audios (aucune
 * conversion n'existe côté backend pour ces types).
 */
var GALLERY_EXPORT_FORMATS = ['png', 'jpg', 'webp', 'tiff'];
// Formats acceptant une QUALITÉ (miroir de ``EXPORT_QUALITY_FORMATS``) : PNG et
// TIFF sont sans perte, la qualité y est sans objet (paramètre JAMAIS envoyé).
var GALLERY_EXPORT_QUALITY_FORMATS = ['jpg', 'webp'];
// Libellés affichés (liste fermée locale : aucune valeur serveur en HTML).
var GALLERY_EXPORT_FORMAT_LABELS = { png: 'PNG', jpg: 'JPG', webp: 'WEBP', tiff: 'TIFF' };
// Persistance : clés DÉDIÉES (même motif que GALLERY_DISPLAY_KEY /
// GALLERY_VIEW_MODE_KEY — préférences locales, jamais dans users.settings, dont
// le POST REMPLACE tout l'objet). L'état de travail (GALLERY_STATE_KEY) n'est
// pas touché : sa forme reste inchangée.
var GALLERY_EXPORT_FORMAT_KEY = 'gallery-export-format';
var GALLERY_EXPORT_QUALITY_KEY = 'gallery-export-quality';
// Bornes du slider de qualité : SOUS-ENSEMBLE assumé des bornes backend
// (1-100). En dessous de 10 un JPEG est inutilisable, et le backend REFUSE
// (400) toute valeur hors de SES bornes : l'UI ne propose donc que du valide.
var GALLERY_EXPORT_QUALITY_MIN = 10;
var GALLERY_EXPORT_QUALITY_MAX = 100;
var GALLERY_EXPORT_QUALITY_STEP = 5;
var GALLERY_EXPORT_QUALITY_DEFAULT = 90;

/* ── Helpers purs (testables sans DOM) ───────────────────────────────────── */

/**
 * Taille de vignette à demander au serveur pour une taille d'affichage donnée.
 *
 * On garde le SLIDER de ComfyUI tel quel (80..300) et on choisit la plus petite
 * taille serveur disponible >= l'affichage demandé, pour éviter tout upscale :
 *   0..128  -> 128
 *   129..256 -> 256
 *   257..∞  -> 512
 * Justification : le pack ComfyUI génère ses vignettes à une taille FIXE
 * (holaf_utils.py : THUMBNAIL_SIZE = (200, 200)) tandis que le backend web
 * n'expose que des paliers discrets {128, 256, 512}. On aligne donc le front
 * sur ces paliers sans casser l'UX du slider.
 */
function galleryServerThumbSize(displayPx) {
  var n = Number(displayPx);
  if (!isFinite(n) || n <= 0) n = GALLERY_DISPLAY_MIN;
  for (var i = 0; i < GALLERY_THUMB_SIZES.length; i++) {
    if (n <= GALLERY_THUMB_SIZES[i]) return GALLERY_THUMB_SIZES[i];
  }
  return GALLERY_THUMB_SIZES[GALLERY_THUMB_SIZES.length - 1];
}

function galleryApiBase() {
  return (typeof API !== 'undefined') ? API : (window.API || '/api');
}

function galleryLocalMode() {
  return (typeof LOCAL_MODE !== 'undefined') ? !!LOCAL_MODE : !!window.LOCAL_MODE;
}

function galleryById(id) {
  return (typeof $ === 'function') ? $(id) : document.getElementById(id);
}

function galleryJson(res) {
  if (typeof safeJson === 'function') return safeJson(res);
  return res.json().catch(function () { return { error: 'Erreur serveur ' + res.status }; });
}

/**
 * URL de vignette d'un média pour une taille serveur donnée.
 *
 * `&v=<thumb_rev>` n'est ajouté QUE si le média porte une révision > 0 : le
 * backend fait entrer cette révision dans l'ETag ET dans l'URL exposée
 * (`items[].thumb`), donc après une RÉGÉNÉRATION c'est une URL neuve — seule
 * façon de ne pas resservir l'ancienne image depuis le cache `immutable` du
 * navigateur. Sans révision, l'URL historique est inchangée à l'octet.
 */
function galleryThumbUrl(item, size) {
  var url = galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/thumbnail?size=' + size;
  var rev = (item && item.thumb_rev !== undefined && item.thumb_rev !== null)
    ? Number(item.thumb_rev) : 0;
  if (isFinite(rev) && rev > 0) url += '&v=' + rev;
  return url;
}

/**
 * Ajoute un cache-buster `_retry=` à une URL de vignette (PUR).
 *
 * Utilisé UNIQUEMENT pour la reprise après échec : force le navigateur (et un
 * éventuel cache heuristique) à redemander l'image. On ne touche PAS au param
 * `size` — le backend ignore les paramètres inconnus, le cache serveur/navigateur
 * reste indexé par (média, taille) et l'ETag est inchangé.
 */
function galleryThumbRetryUrl(url, attempt) {
  if (!url) return url;
  var sep = (url.indexOf('?') === -1) ? '?' : '&';
  return url + sep + '_retry=' + (attempt || 1);
}

function galleryDownloadUrl(item) {
  return galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/download';
}

/**
 * Construit l'URL de GET /api/media pour une page donnée et un état de filtres.
 *
 * PUR (testable hors DOM) : l'ordre des paramètres est STABLE (page, limit,
 * sort d'abord — les tests de non-régression s'appuient sur ce préfixe), puis
 * les filtres optionnels ne sont ajoutés QUE s'ils sont renseignés (un filtre
 * vide n'apparaît donc jamais dans la requête).
 *
 * @param {number} page    page 1-indexée
 * @param {number} limit   taille de page
 * @param {object} filters { kind, subfolder, subfolders, q, from, to, status, favorite, tags }
 * @param {string} sort    valeur de tri backend (déf. created_at_desc)
 */
function galleryMediaUrl(page, limit, filters, sort) {
  filters = filters || {};
  var parts = [
    'page=' + page,
    'limit=' + limit,
    'sort=' + encodeURIComponent(sort || 'created_at_desc'),
  ];
  if (filters.kind) parts.push('kind=' + encodeURIComponent(filters.kind));
  if (filters.subfolder) parts.push('subfolder=' + encodeURIComponent(filters.subfolder));
  if (filters.subfolders && filters.subfolders.length) {
    for (var i = 0; i < filters.subfolders.length; i++) {
      parts.push('subfolders=' + encodeURIComponent(filters.subfolders[i]));
    }
  }
  if (filters.q) parts.push('q=' + encodeURIComponent(filters.q));
  if (filters.from) parts.push('from=' + encodeURIComponent(filters.from));
  if (filters.to) parts.push('to=' + encodeURIComponent(filters.to));
  if (filters.status) parts.push('status=' + encodeURIComponent(filters.status));
  if (filters.favorite) parts.push('favorite=' + encodeURIComponent(filters.favorite));
  // Filtre MULTI-tags : paramètre RÉPÉTÉ (sémantique OU côté backend).
  if (filters.tags && filters.tags.length) {
    for (var t = 0; t < filters.tags.length; t++) {
      parts.push('tags=' + encodeURIComponent(filters.tags[t]));
    }
  }
  // Filtre FORMATS : paramètre RÉPÉTÉ d'extensions normalisées (`.png`).
  if (filters.formats && filters.formats.length) {
    for (var f = 0; f < filters.formats.length; f++) {
      parts.push('formats=' + encodeURIComponent(filters.formats[f]));
    }
  }
  // Disponibilité du workflow : '1'/'0' seulement (jamais '' pour un filtre).
  if (filters.has_workflow) {
    parts.push('has_workflow=' + encodeURIComponent(filters.has_workflow));
  }
  // Sémantique des tags : SEUL `all` s'écrit — le défaut `any` (OU) reste
  // implicite, donc l'URL historique des requêtes « tags en OU » est intacte.
  if (filters.tags_mode === 'all' && filters.tags && filters.tags.length) {
    parts.push('tags_mode=all');
  }
  // Portée de `q` : SEUL un écart au défaut `filename` s'écrit (une valeur
  // inconnue ferait répondre 400 : elle est normalisée en amont).
  if (filters.q && filters.q_scope && filters.q_scope !== 'filename') {
    parts.push('q_scope=' + encodeURIComponent(filters.q_scope));
  }
  return galleryApiBase() + '/media?' + parts.join('&');
}

function galleryEsc(s) {
  if (s === undefined || s === null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function galleryFormatBytes(n) {
  n = Number(n) || 0;
  if (n <= 0) return '0 o';
  var units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  var i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  var v = (i === 0) ? String(Math.round(n)) : n.toFixed(n < 10 ? 1 : 0);
  return v + ' ' + units[i];
}

function galleryFormatDate(iso) {
  if (!iso) return '';
  try {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var pad = function (x) { return x < 10 ? '0' + x : '' + x; };
    return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear()
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  } catch (e) { return String(iso); }
}

function galleryFormatDuration(seconds) {
  var s = Number(seconds);
  if (!isFinite(s) || s < 0) return '';
  var m = Math.floor(s / 60);
  var r = s - m * 60;
  return m > 0 ? (m + ' min ' + r.toFixed(1) + ' s') : (r.toFixed(2) + ' s');
}

function galleryKindLabel(kind) {
  if (kind === 'image') return 'Image';
  if (kind === 'video') return 'Vidéo';
  if (kind === 'audio') return 'Audio';
  return kind || 'Média';
}

function galleryKindIcon(kind) {
  if (kind === 'video') return '🎬';
  if (kind === 'audio') return '🎵';
  return '🖼️';
}

function galleryPrettyJson(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') { try { return JSON.stringify(raw, null, 2); } catch (e) { return ''; } }
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { return String(raw); }
}

/**
 * HTML des chips de tags (rendu par la brique infoPane via `html: true` et
 * `field.raw`). Chaque chip porte un bouton croix (attribut
 * `data-gallery-tag-remove`) ; un champ d'ajout est TOUJOURS présent.
 *
 * L'`innerHTML` reçoit du contenu ÉCHAPPÉ (`galleryEsc`) : aucun tag ne peut
 * injecter de HTML. La source (`manual`/`ai`) pilote une classe distincte —
 * le terrain est prêt pour l'auto-tagging IA (chips IA visuellement différenciées).
 */
function galleryTagsFieldHtml(detail) {
  detail = Array.isArray(detail) ? detail : [];
  var html = '<span class="gallery-tags">';
  for (var i = 0; i < detail.length; i++) {
    var t = detail[i] || {};
    var name = (t.tag === undefined || t.tag === null) ? '' : String(t.tag);
    var src = (t.source === 'ai') ? 'ai' : 'manual';
    html += '<span class="gallery-tag-chip gallery-tag-chip--' + src + '" data-gallery-tag-source="' + src + '">'
      + '<span class="gallery-tag-name">' + galleryEsc(name) + '</span>'
      + '<button type="button" class="gallery-tag-remove" data-gallery-tag-remove="' + galleryEsc(name) + '"'
      + ' title="Retirer ce tag" aria-label="Retirer le tag ' + galleryEsc(name) + '">&#215;</button>'
      + '</span>';
  }
  html += '</span>';
  html += '<input type="text" class="gallery-tag-input" maxlength="' + GALLERY_TAG_MAX_LEN + '"'
    + ' placeholder="Ajouter un tag…" aria-label="Ajouter un tag (valider par Entrée)">';
  return html;
}

/**
 * Champs du panneau d'informations à partir des métadonnées /metadata.
 * Une valeur vide ('') est omise par la brique (champ masqué).
 */
function galleryInfoFields(data) {
  data = data || {};
  var resolution = (data.width && data.height) ? (data.width + ' × ' + data.height + ' px') : '';
  return [
    { label: 'Nom', value: data.filename || '', stacked: true },
    { label: 'Type', value: galleryKindLabel(data.kind) },
    // FORMAT = extension RÉELLE du média (`ext` est déjà renvoyé par /metadata).
    { label: 'Format', value: galleryFormatLabel(data.ext) },
    { label: 'Taille', value: galleryFormatBytes(data.size) },
    { label: 'Résolution', value: resolution },
    { label: 'Ratio', value: data.ratio ? String(data.ratio) : '' },
    { label: 'Durée', value: (data.duration !== null && data.duration !== undefined) ? galleryFormatDuration(data.duration) : '' },
    { label: 'Codec', value: data.codec || '' },
    // « Dossier » (et non « Sous-dossier ») : c'est le vocabulaire de l'UI.
    // ⚠️ AUCUN champ « Modifié » : `media_files` n'a que `created_at` — afficher
    // une date de modification serait un mensonge.
    { label: 'Dossier', value: data.subfolder || '' },
    { label: 'Favori', value: data.favorite ? '★ Oui' : '' },
    // Tags : chips interactives (ajout/retrait) — rendu HTML dédié.
    { label: 'Tags', stacked: true, raw: galleryTagsFieldHtml(data.tags_detail), value: '' },
    { label: 'Ajouté le', value: galleryFormatDate(data.created_at) },
  ];
}

/** Blocs copiables (prompt + workflow JSON). AUCUNE action « charger ». */
function galleryInfoBlocks(data) {
  data = data || {};
  return [
    {
      id: 'prompt',
      label: 'Prompt',
      text: data.prompt || '',
      copyable: true,
      copyLabel: 'Copier le prompt',
      copyPlacement: 'before',
      copyDisabled: !data.prompt,
      empty: 'Aucun prompt pour ce média',
    },
    {
      id: 'workflow',
      label: 'Workflow',
      text: galleryPrettyJson(data.workflow),
      copyable: true,
      copyLabel: 'Copier le workflow',
      copyPlacement: 'before',
      copyDisabled: !data.workflow,
      empty: 'Aucun workflow pour ce média',
    },
  ];
}

/** Champs « preview » synchrones (aucun réseau) affichés avant /metadata. */
function galleryPreviewFields(item) {
  item = item || {};
  return [
    { label: 'Nom', value: item.filename || '', stacked: true },
    { label: 'Type', value: galleryKindLabel(item.kind) },
    { label: 'Format', value: galleryFormatLabel(item.ext) },
    { label: 'Taille', value: galleryFormatBytes(item.size) },
    { label: 'Dossier', value: item.subfolder || '' },
    { label: 'Favori', value: item.favorite ? '★ Oui' : '' },
    { label: 'Tags', stacked: true, raw: galleryTagsFieldHtml(item.tags_detail), value: '' },
    { label: 'Ajouté le', value: galleryFormatDate(item.created_at) },
  ];
}

/**
 * Focus dans un champ de SAISIE ? Le clavier global doit l'ignorer.
 * Les CONTRÔLES de choix (checkbox/radio/button) ne sont PAS de la saisie :
 * les flèches doivent continuer à naviguer dans la grille quand la case à
 * cocher a le focus (l'hôte neutralise Spécifiquement « Espace » plus bas
 * pour ne pas doubler l'activation native du navigateur).
 */
function galleryIsInputFocused(e) {
  var t = e && e.target;
  if (!t || !t.tagName) return false;
  var tag = t.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select' || t.isContentEditable === true) return true;
  if (tag === 'input') {
    var type = String(t.type || 'text').toLowerCase();
    return type !== 'checkbox' && type !== 'radio' && type !== 'button';
  }
  return false;
}

/* ── État de l'onglet ────────────────────────────────────────────────────── */

var galleryState = {
  started: false,
  displaySize: GALLERY_DISPLAY_DEFAULT,
  serverSize: 0,
  // Affichage des vignettes : 'cover' (remplir, défaut) | 'contain' (entière).
  viewMode: GALLERY_VIEW_MODE_DEFAULT,
  collection: null,
  thumbCache: null,
  grid: null,
  lightbox: null,
  infoPane: null,
  selectionIds: [],
  lightboxIndex: -1,
  lightboxItem: null,
  loadedOnce: false,
  // GESTION : vue courante + filtres + tri (relancent la liste).
  view: 'normal',
  filters: {},
  sort: 'created_at_desc',
  // Filtre DOSSIERS : dossiers sélectionnés (multi, OU) + contrôleur de modale.
  selectedFolders: [],
  foldersModal: null,
  // Filtre TAGS : tags sélectionnés (multi, OU) + contrôleur de modale.
  selectedTags: [],
  tagsModal: null,
  // Filtre FAVORIS : bascule simple (true = n'afficher que les favoris).
  favoriteOnly: false,
  // Verrou d'actions pendant un appel réseau (désactive les boutons).
  busy: false,
  // Retrait optimiste en vol : la vérité LOCALE a changé mais le serveur ne l'a
  // pas encore appliquée → toute demande de PAGE est gelée (cf. onVisibleRange).
  removalPending: false,
  // Rafraîchissement automatique : timer du poll + listener de visibilité.
  pollTimer: null,
  visibilityHandler: null,
  pollInFlight: false,
  // Resynchronisation complète demandée par le poll mais pas encore sûre à
  // exécuter (sélection/visionneuse/scroll actifs) : rejouée au tick suivant.
  pollPendingReload: false,
  // Compteur de MUTATIONS LOCALES de la collection (retrait optimiste, insert,
  // reload). Un tick de poll démarré AVANT une mutation locale est PÉRIMÉ : sa
  // réponse décrit un état antérieur (ex. total d'avant notre suppression) et
  // ne doit pas être interprétée comme un changement hors-bande.
  mutationSeq: 0,
  // Observable de test : nb d'items insérés en tête par le dernier tick utile.
  lastPollInserted: 0,
  // Observables de test : dernier appel réseau et derniers téléchargements.
  lastRequest: null,
  lastDownload: null,
  lastDownloadBatch: [],
  // JOURNAL des téléchargements réellement déclenchés (id, url, format,
  // métadonnées) — borné ; observable de la FILE d'export.
  downloadLog: [],
  // EXPORT : format de fichier choisi ('' = original) + qualité (JPEG/WEBP).
  // Préférences LOCALES persistées à part de l'état de travail (cf. clés
  // GALLERY_EXPORT_*_KEY) : elles ne relancent AUCUNE requête de liste.
  exportFormat: '',
  exportQuality: GALLERY_EXPORT_QUALITY_DEFAULT,
  // EXPORT : cases/drapeaux de la MODALE + cache de SESSION des capacités
  // (`GET /api/media/export/capabilities`, appelé une seule fois).
  exportIncludeMetadata: false,
  exportCapabilities: null,
  exportCapabilitiesPromise: null,
  exportMetadataSupported: false,
  exportModal: null,
  // FILE D'EXPORT (CLIENTE) : N téléchargements SÉQUENTIELS, aucun ZIP. La
  // vérité serveur ne change pas — on suit juste l'avancement pour l'utilisateur.
  exporting: { queue: [], running: false, done: 0, total: 0, toast: null },
  // FILTRES enrichis (L3) : extensions sélectionnées, sémantique des tags et
  // portée de la recherche. `'any'` / `'filename'` = DÉFAUTS (rien n'est envoyé).
  formats: [],
  tagsMode: 'any',
  qScope: 'filename',
  workflowFilter: '',
  // FACETTES serveur (dossiers + formats) affichées dans la colonne de gauche.
  facets: { folders: [], formats: [] },
  // BARRE D'ÉTAT : `totalAll` = `total_all` du backend (hors filtres, dans la
  // portée de statut) et `visibleCount` = taille de la fenêtre rendue.
  totalAll: null,
  visibleCount: 0,
  // Observable de test : dernier changement de tags d'un média (add/remove).
  lastTagsRequest: null,
  // Presets compatibles vision (cache de session) pour l'auto-tag IA.
  visionPresets: null,
  // Demande d'annulation de la boucle d'auto-tag (lue entre deux médias).
  autoTagCancel: false,
  // Observable de test : dernier lot d'auto-tag lancé (ids + preset_id).
  lastAutoTagRequest: null,
  // Borne d'attente d'une vignette (surchargeable en test).
  thumbPendingMs: GALLERY_THUMB_PENDING_MS,
  // Pré-chargement des vignettes : dernière plage visible émise par la
  // grille (reprise au retour d'onglet) + file bornée de pré-charge pixels.
  //   dir       : sens du défilement déduit des plages successives
  //               (+1 vers le bas, -1 vers le haut, 0 inconnu) — il ordonne
  //               la file (cf. galleryPreloadRows).
  //   lastStart : index du début de la dernière plage visible (calcul du sens).
  //   queue     : entrées { item, row } en attente de créneau.
  //   inflight  : { [id]: { img, timer, row, done } } — chargements en vol
  //               (sert à l'annulation optionnelle des entrées périmées).
  lastVisibleRange: null,
  preload: { queue: [], pending: {}, active: 0, dir: 0, lastStart: null, inflight: {} },
  // Reprise de la position de défilement (localStorage) : valeur mémorisée +
  // drapeau « à appliquer au prochain chargement » (une seule fois).
  pendingScrollTop: 0,
  restoreScrollPending: false,
};

var galleryKeyHandler = null;
var gallerySearchTimer = null;
// Débounce d'écriture de la position de défilement (cf. galleryPersistScroll).
var galleryScrollTimer = null;

/* ── Cycle de vie de l'onglet ────────────────────────────────────────────── */

function galleryStart() {
  if (galleryLocalMode()) return;
  if (!galleryState.started) {
    if (!galleryInit()) return;
    galleryState.started = true;
  }
  galleryStartPolling();
}

function galleryStop() {
  // Ferme la visionneuse si elle est ouverte (l'onglet quitté ne doit pas
  // garder un overlay plein écran). Les données sont conservées.
  if (galleryState.lightbox && galleryState.lightbox.isOpen()) {
    try { galleryState.lightbox.close(); } catch (e) { /* ignore */ }
  }
  galleryPreloadPause(); // quitter l'onglet ne laisse pas de pré-charge en file
  // ... ni de vidéo d'aperçu en lecture (décodage inutile).
  galleryVideoPreviewPauseAll();
  galleryStopPolling();
}

/* ── Rafraîchissement automatique (poll léger + retour d'onglet) ─────────── */

/**
 * Démarre le rafraîchissement automatique : un poll périodique ET un
 * rafraîchissement quand l'onglet redevient visible (retour du navigateur).
 * Idempotent : un 2e appel ne crée pas de doublon (listener + timer uniques).
 */
function galleryStartPolling() {
  galleryStopPolling();
  if (typeof document !== 'undefined' && !galleryState.visibilityHandler) {
    galleryState.visibilityHandler = function () {
      if (document.hidden) {
        // Onglet masqué : plus AUCUNE pré-charge supplémentaire (les
        // chargements déjà en vol se terminent, le navigateur les ralentit
        // déjà) — le prochain rendu/reprise repartira de lastVisibleRange.
        galleryPreloadPause();
        // Aucune vidéo d'aperçu ne doit continuer à décoder en arrière-plan, et
        // on mémorise l'état de travail courant.
        galleryVideoPreviewPauseAll();
        galleryPersistState();
        return;
      }
      galleryPollNow();
      galleryPrefetchResume();
    };
    document.addEventListener('visibilitychange', galleryState.visibilityHandler);
  }
  galleryPollSchedule();
}

/** Arrête le poll et retire le listener de visibilité. */
function galleryStopPolling() {
  if (galleryState.pollTimer) {
    clearTimeout(galleryState.pollTimer);
    galleryState.pollTimer = null;
  }
  if (galleryState.visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', galleryState.visibilityHandler);
    galleryState.visibilityHandler = null;
  }
}

/** (Re)programme le prochain tick de poll. */
function galleryPollSchedule() {
  if (!galleryState.started) return;
  galleryState.pollTimer = setTimeout(galleryPollTick, GALLERY_POLL_MS);
  // En Node (tests headless), setTimeout renvoie un objet Timeout : unref()
  // évite de maintenir la boucle d'événements vivante. En navigateur, c'est
  // un nombre (pas de unref) → aucun effet.
  if (galleryState.pollTimer && typeof galleryState.pollTimer.unref === 'function') {
    galleryState.pollTimer.unref();
  }
}

function galleryPollTick() {
  galleryState.pollTimer = null;
  galleryPollCheck();
  galleryPollSchedule();
}

/** Rafraîchissement immédiat (retour d'onglet), si la page est visible. */
function galleryPollNow() {
  if (typeof document !== 'undefined' && document.hidden) return;
  galleryPollCheck();
}

/**
 * Signale une MUTATION LOCALE de la collection (retrait optimiste, insertion
 * en tête, reload). Les ticks de poll démarrés avant sont marqués PÉRIMÉS :
 * leurs réponses seront ignorées (cf. galleryPollHead).
 */
function galleryMarkLocalMutation() {
  galleryState.mutationSeq++;
}

/**
 * Vérifie s'il y a du nouveau, SANS jamais perturber l'utilisateur.
 *
 * AVANT, ce contrôle s'arrêtait (retour silencieux) dès que la liste était
 * scrollée, qu'une sélection existait, que la visionneuse était ouverte ou
 * qu'un appel était en cours. Comme on ne savait alors rafraîchir qu'en
 * RELANÇANT toute la liste (scroll remonté + sélection vidée), il fallait
 * suspendre pour ne pas casser la vue… résultat : en usage réel (liste
 * scrollée), la galerie ne se rafraîchissait JAMAIS toute seule.
 *
 * Désormais le rafraîchissement est INCRÉMENTAL (cf. galleryPollInsert) : on
 * peut donc TOUJOURS interroger la tête. Seuls deux garde-fous subsistent :
 *   - `busy`   : une action réseau est en cours, on ne la double pas ;
 *   - `pollInFlight` : un tick est déjà en vol.
 * La visionneuse/sélection/scroll ne suspendent plus, ils sont PRÉSERVÉS par
 * l'insertion. Une resynchronisation complète éventuelle est différée
 * (galleryPollTryPendingReload).
 */
function galleryPollCheck() {
  if (!galleryState.started) return;
  if (galleryState.busy) return;
  if (galleryState.pollInFlight) return;
  // Une resynchronisation complète était demandée : on la rejoue si elle ne
  // perturbe plus rien. Si elle vient d'être faite, la liste est à jour.
  if (galleryPollTryPendingReload()) return;
  var col = galleryState.collection;
  if (!col) return;
  // Chargement initial / rechargement de filtre en cours : rien à comparer.
  if (!galleryState.loadedOnce) return;
  galleryPollHead(col);
}

/**
 * Interroge la TÊTE de liste (page 1, limit GALLERY_POLL_LIMIT) avec les MÊMES
 * filtres et le MÊME tri que la vue courante, puis réconcilie la collection.
 * Silencieux en cas d'erreur réseau : le prochain tick réessaiera (le poll ne
 * meurt jamais sur une erreur).
 */
function galleryPollHead(col) {
  galleryState.pollInFlight = true;
  // État des mutations locales AU DÉPART de la requête (cf. mutationSeq).
  var seq = galleryState.mutationSeq;
  var url = galleryMediaUrl(1, GALLERY_POLL_LIMIT, galleryReadFilterInputs(), galleryState.sort);
  return fetch(url, { credentials: 'same-origin' }).then(function (res) {
    if (!res.ok) return null;
    return galleryJson(res);
  }).then(function (data) {
    // Une mutation LOCALE est survenue pendant que la requête était en vol :
    // la réponse décrit l'état d'AVANT (son total ne reflète pas notre propre
    // suppression/insertion) → on la jette. Sans ce garde-fou, notre propre
    // suppression — total local déjà décrémenté — ferait passer la réponse
    // périmée pour une suppression hors-bande et déclencherait un reload
    // complet injustifié (toutes les vignettes rechargées). Le prochain tick
    // repart de l'état courant.
    if (seq !== galleryState.mutationSeq) return { action: 'stale' };
    galleryApplyPollHead(col, data);
    return data;
  }).catch(function () {
    return null; // erreur réseau : avalée, on retente au tick suivant
  }).then(function (r) {
    galleryState.pollInFlight = false;
    return r;
  });
}

/**
 * Réconcilie la tête de liste reçue par le poll.
 *
 * Cas nominal (NOUVELLES IMAGES) : si le total AUGMENTE, que la vue est triée
 * par date décroissante (le tri par défaut) et que la tête courante est
 * retrouvée dans la page reçue à la position k>0, alors les k premiers items
 * sont NOUVEAUX → insertion incrémentale (galleryPollInsert).
 *
 * Tout le reste (suppression, tri non-descendant, plus de nouveaux items que
 * la limite lue, tête courante absente, liste vide) → resynchronisation
 * COMPLÈTE, mais différée si elle remonterait le scroll / viderait une
 * sélection / fermerait la visionneuse.
 *
 * RÈGLE « notre suppression » vs « suppression hors-bande » : à chaque
 * mutation LOCALE (retrait optimiste, insertion en tête, reload), le total de
 * `col` est mis à jour EN MÊME TEMPS que l'item — donc au tick suivant,
 * `data.total === col.total` et il ne se passe rien. Une BAISSE de total vue
 * ici (hors réponse périmée, cf. galleryPollHead/mutationSeq) est donc, par
 * construction, un changement venu d'AILLEURS (ComfyUI, autre onglet) : seule
 * cette baisse-là déclenche une resynchronisation complète (différée).
 *
 * @returns {{action:string, count?:number}}
 */
function galleryApplyPollHead(col, data) {
  if (!data || typeof data.total !== 'number') return { action: 'none' };
  var total = data.total;
  var curTotal = col.total || 0;
  if (total === curTotal) return { action: 'none' };

  var curTop = (col.length > 0) ? col.at(0) : null;
  var curTopId = (curTop && curTop.id != null) ? curTop.id : null;

  if (total > curTotal && curTopId !== null && galleryState.sort === 'created_at_desc') {
    var items = Array.isArray(data.items) ? data.items : [];
    var delta = total - curTotal;
    var k = -1;
    for (var i = 0; i < items.length; i++) {
      if (items[i] && items[i].id === curTopId) { k = i; break; }
    }
    // k > 0 : k items inédits précèdent la tête connue. On exige que leur
    // nombre colle EXACTEMENT à la hausse du total (sinon des suppressions se
    // sont glissées dans le lot → resynchronisation).
    if (k > 0 && k === delta) {
      return galleryPollInsert(col, items.slice(0, k));
    }
  }

  galleryPollRequestReload();
  return { action: 'reload-deferred' };
}

/**
 * Intègre de NOUVEAUX items en tête SANS recharger la liste ni rien remettre à
 * zéro : `insertTop` ré-ancre les fenêtres déjà chargées (objets conservés).
 *
 * Ce qui est PRÉSERVÉ / compensé :
 *   - sélection : la grille sélectionne par ID → les items cochés le restent ;
 *   - visionneuse : l'index courant glisse de +n, on le réaligne sur le MÊME
 *     média (sinon le prochain ‹/› pointerait un autre item) ; elle n'est
 *     JAMAIS fermée ;
 *   - scroll : à contenu constant, les items déjà affichés glissent de n
 *     positions ; on compense de `rangées × hauteur de rangée` pour que
 *     l'utilisateur continue de lire EXACTEMENT ce qu'il lisait. En haut de
 *     liste (scrollTop=0) on ne compense pas : il voit directement arriver les
 *     nouveautés.
 *
 * Signal discret : un toast « n nouveaux médias » UNIQUEMENT si la liste est
 * scrollée (sinon les nouveaux items sont déjà sous les yeux).
 *
 * @returns {{action:string, count:number}}
 */
function galleryPollInsert(col, newItems) {
  var n = 0;
  try { n = col.insertTop(newItems) || 0; } catch (e) { n = 0; }
  galleryState.lastPollInserted = n;
  if (n <= 0) return { action: 'none', count: 0 };
  galleryMarkLocalMutation();

  var grid = galleryState.grid;
  var gridEl = galleryById('gallery-grid');
  var atTop = !gridEl || !gridEl.scrollTop;

  // Visionneuse ouverte : réaligne son index sur le même média (jamais fermée).
  // (On ne décale que si elle est réellement ouverte : un index mémorisé d'une
  // visionneuse déjà fermée ne doit pas dériver.)
  if (galleryState.lightbox && galleryState.lightbox.isOpen() && galleryState.lightboxIndex >= 0) {
    galleryState.lightboxIndex += n;
  }

  if (!atTop && gridEl) {
    var cols = (grid && typeof grid.getColumnCount === 'function')
      ? Math.max(1, grid.getColumnCount()) : 1;
    var rows = Math.ceil(n / cols);
    var m = (grid && typeof grid.getMetrics === 'function') ? grid.getMetrics() : null;
    var rowH = ((m && m.itemHeight) || galleryState.displaySize)
      + ((m && m.gap != null) ? m.gap : GALLERY_GRID_GAP);
    gridEl.scrollTop = gridEl.scrollTop + rows * rowH;
  }

  // `relayout()` recalcule le sizer (nouveau total) et re-rend la fenêtre.
  if (grid && typeof grid.relayout === 'function') grid.relayout();

  if (!atTop) {
    galleryToast(n + ' nouveau' + (n > 1 ? 'x' : '') + ' média' + (n > 1 ? 's' : '') + ' ajouté' + (n > 1 ? 's' : '')
      + ' — remontez la liste', 'info');
  }
  // Un nouveau dossier a pu apparaître : si la modale est ouverte, on rafraîchit
  // sa liste et ses comptes sans fermer ni décocher.
  galleryRefreshFoldersModalIfOpen();
  return { action: 'inserted', count: n };
}

/** Enregistre une resynchronisation complète à exécuter dès que possible. */
function galleryPollRequestReload() {
  galleryState.pollPendingReload = true;
}

/**
 * Exécute la resynchronisation en attente SI elle ne perturbe pas l'utilisateur
 * (aucune sélection, pas de visionneuse ouverte, pas d'action en cours, liste
 * en haut). Sinon elle reste en attente et sera rejouée au tick suivant.
 * @returns {boolean} true si un reload vient d'être lancé.
 */
function galleryPollTryPendingReload() {
  if (!galleryState.pollPendingReload) return false;
  if (galleryState.busy) return false;
  if (gallerySelectedIds().length) return false;
  if (galleryState.lightbox && galleryState.lightbox.isOpen()) return false;
  var gridEl = galleryById('gallery-grid');
  if (gridEl && gridEl.scrollTop > 0) return false; // ne pas remonter la vue
  galleryState.pollPendingReload = false;
  galleryReload();
  // Un changement structurel a pu modifier la liste des dossiers : si la modale
  // est ouverte, on remet ses comptes à jour.
  galleryRefreshFoldersModalIfOpen();
  return true;
}

/** Relance le chargement depuis la première page (bouton Rafraîchir). */
function galleryRefresh() {
  if (!galleryState.started) { galleryStart(); return; }
  galleryReload();
}

/**
 * RELOAD COMPLET de la liste : lit les filtres de la barre d'outils, réinitialise
 * la collection (annule les fetch en vol), vide la sélection, remonte en haut et
 * recharge la première page.
 *
 * ⚠️ On n'utilise JAMAIS le chemin « delta » (insertTop/applyDelta) pour un
 * changement de filtre : la sémantique d'un filtre est un NOUVEAU JEU de
 * données, pas un patch — c'est la conception de la brique (reset + refetch).
 * Utilisé aussi comme ROLLBACK après un échec d'action optimiste.
 */
function galleryReload() {
  var col = galleryState.collection;
  if (!col) return Promise.resolve();
  var filters = galleryReadFilterInputs();
  col.setFilters(filters); // = reset() + remplace les filtres
  // Nouveau jeu de données : les réponses de poll en vol sont périmées.
  galleryMarkLocalMutation();
  // Nouveau jeu de données : la file de pré-charge porte des items de l'ANCIEN
  // jeu (rangées/indexs sans rapport) → on la vide, et le sens mémorisé du
  // défilement ne veut plus rien dire.
  galleryPreloadPause();
  if (galleryState.preload) {
    galleryState.preload.dir = 0;
    galleryState.preload.lastStart = null;
  }
  galleryState.loadedOnce = false;
  galleryClearSelection();
  var gridEl = galleryById('gallery-grid');
  if (gridEl) gridEl.scrollTop = 0;
  galleryHideStates();
  galleryShowLoading();
  var p = col.ensureRange(0, GALLERY_PAGE_SIZE - 1);
  // Les COMPTEURS des facettes (dossiers / formats) dépendent du statut et des
  // mutations : on les rafraîchit après le lancement de la requête de LISTE
  // (2 GET bornés, en parallèle, silencieux en échec) — jamais avant, pour que
  // la priorité réseau reste à la liste.
  galleryRefreshFacets();
  return p;
}

/* ── Initialisation : création des briques + branchements ────────────────── */

function galleryInit() {
  var gridEl = galleryById('gallery-grid');
  var infoEl = galleryById('gallery-info');
  if (!gridEl || !infoEl) return false;

  if (!window.HolafCollection || !window.HolafThumbCache || !window.HolafGrid
      || !window.HolafLightbox || !window.HolafInfoPane) {
    galleryShowError('Briques de galerie indisponibles (vendor/holaf).');
    return false;
  }

  // 1) Taille d'affichage : reprise de la dernière valeur (comme ComfyUI) sinon défaut.
  var saved = 0;
  try { saved = parseInt(localStorage.getItem(GALLERY_DISPLAY_KEY), 10); } catch (e) { saved = 0; }
  var initial = isFinite(saved) && saved >= GALLERY_DISPLAY_MIN && saved <= GALLERY_DISPLAY_MAX
    ? saved : GALLERY_DISPLAY_DEFAULT;
  galleryState.displaySize = initial;
  galleryState.serverSize = galleryServerThumbSize(initial);

  var slider = galleryById('gallery-thumb-size');
  if (slider) {
    slider.min = String(GALLERY_DISPLAY_MIN);
    slider.max = String(GALLERY_DISPLAY_MAX);
    slider.step = String(GALLERY_DISPLAY_STEP);
    slider.value = String(initial);
    slider.addEventListener('input', function () {
      gallerySetDisplaySize(parseInt(slider.value, 10));
    });
  }
  galleryRenderSizeLabels();

  // 1bis) Affichage des vignettes : mode MÉMORISÉ (défaut « Remplir » =
  // comportement historique `object-fit: cover`), reflété par une classe de la
  // grille — purement local, aucun réseau.
  galleryState.viewMode = galleryReadViewMode();
  galleryRenderViewMode();

  // 2) Collection (données paginées) — mode 'append' = scroll infini.
  galleryState.collection = window.HolafCollection.create({
    pageSize: GALLERY_PAGE_SIZE,
    mode: 'append',
    getId: function (m) { return m.id; },
    sortKey: function (m) { return m.created_at; },
    fetchPage: galleryFetchPage,
  });

  // 3) Cache de vignettes — stratégie 'url' (le navigateur cache via ETag).
  galleryState.thumbCache = window.HolafThumbCache.create({
    capacity: GALLERY_THUMB_CACHE_CAPACITY,
    concurrency: GALLERY_THUMB_CONCURRENCY,
    strategy: 'url',
    getId: function (m) { return m.id; },
    load: function (m) { return galleryThumbUrl(m, galleryState.serverSize); },
  });

  // 4) Grille virtualisée DOM.
  galleryState.grid = window.HolafGrid.create(gridEl, {
    itemSize: function () { return galleryState.displaySize; },
    gap: GALLERY_GRID_GAP,
    aspect: 1,
    bufferFactor: GALLERY_GRID_BUFFER_FACTOR,
    getId: function (m) { return m.id; },
    keyboard: false, // clavier piloté globalement via galleryOnKeyDown
    activateOnClick: false,
    labels: { grid: 'Galerie des médias', cell: 'Média' },
    cell: galleryCellRenderer(),
    onVisibleRange: galleryOnVisibleRange,
    onSelectionChange: galleryOnSelectionChange,
    onActivate: galleryOnActivate,
    onAction: galleryOnAction,
  });
  galleryState.grid.setSource(galleryState.collection);

  // 5) Visionneuse (zoom/pan via HolafViewport injecté).
  galleryState.lightbox = window.HolafLightbox.create({
    host: document.body,
    getId: function (m) { return m.id; },
    urlFor: function (m) { return galleryDownloadUrl(m); },
    renderMedia: galleryRenderMedia,
    viewport: window.HolafViewport,
    viewportOptions: { maxZoom: 12, doubleClickZoom: true, wheel: true, drag: true },
    preload: GALLERY_PREFETCH,
    modes: ['zoom', 'fullscreen'],
    getColumnCount: function () { return galleryState.grid ? galleryState.grid.getColumnCount() : 1; },
    getIndex: function () { return galleryState.lightboxIndex; },
    shouldHandleKey: function (e) { return !galleryIsInputFocused(e); },
    shouldPreload: function (m) { return m && m.kind === 'image'; },
    labels: { prev: '‹', next: '›', close: '✕', region: 'Visionneuse média' },
    onNavigate: function (dir, item, index) { galleryState.lightboxIndex = index; },
  });
  galleryState.lightbox.setSource({
    total: function () { return galleryState.collection ? galleryState.collection.total : 0; },
    getAt: galleryEnsureItem,
    getAtSync: function (i) { return galleryState.collection ? (galleryState.collection.at(i) || null) : null; },
  });

  // 6) Panneau d'informations (champs + blocs copiables FR, sans édition).
  galleryState.infoPane = window.HolafInfoPane.create(infoEl, {
    preview: galleryPreviewFields,
    resolve: galleryResolveMetadata,
    // `html: true` autorise le rendu `field.raw` en innerHTML : SEUL le champ
    // « Tags » l'utilise (contenu ÉCHAPPÉ par `galleryEsc`), les autres
    // champs restent en textContent (comportement inchangé).
    html: true,
    actions: [
      {
        id: 'download',
        label: 'Télécharger',
        isEnabled: function (item) { return !!item; },
        run: function (item) { galleryDownloadItem(item); },
      },
      {
        id: 'favorite',
        label: '★ Favori',
        isEnabled: function (item) { return !!item; },
        run: function (item) {
          return galleryToggleFavorite(item).then(function () {
            // Re-rend le panneau pour refléter le champ « Favori » à jour.
            if (galleryState.infoPane && typeof galleryState.infoPane.show === 'function') {
              galleryState.infoPane.show(item);
            }
          });
        },
      },
      // TÉLlÉCHARGEMENT du WORKFLOW (.json) côté CLIENT (Blob) : aucune route
      // dédiée n'existe, et le web n'a PAS de canevas ComfyUI — on ne propose
      // donc JAMAIS « Charger le workflow » (décision produit), seulement de
      // récupérer le JSON. Désactivé quand le média n'en a pas (`has_workflow`
      // est déjà exposé par la liste) : jamais de bouton mort.
      {
        id: 'download-workflow',
        label: 'Exporter le workflow (.json)',
        isEnabled: function (item) { return !!(item && item.has_workflow); },
        run: function (item) { return galleryDownloadWorkflowJson(item); },
      },
    ],
    labels: {
      copy: 'Copier',
      copied: 'Copié !',
      copyFailed: 'Échec de la copie',
      loading: 'Chargement…',
      selectItem: 'Sélectionnez un média pour afficher ses informations.',
      notAvailable: 'Non disponible',
      error: 'Erreur',
    },
  });

  // 7) Branchements globaux.
  // Clic dans la ZONE VIDE de la grille → désélection (correctif UX : la
  // brique ne consomme que les clics sur une cellule, l'hôte peut traiter le
  // fond sans conflit).
  gridEl.addEventListener('click', galleryOnGridClick);
  // Position de défilement mémorisée (débounce : une écriture après le scroll).
  gridEl.addEventListener('scroll', galleryPersistScroll, { passive: true });
  galleryBindCollectionEvents();
  galleryBindKeyHandler();
  galleryBindLightboxEvents();
  galleryBindFilterControls();
  // EXPORT : sélecteur de format + qualité (préférences locales, aucun réseau).
  galleryBindExportControls();
  galleryRestoreExportPrefs();
  galleryUpdateViewToggle();
  galleryUpdateActionBar();
  galleryUpdateFoldersButton();
  galleryUpdateTagsButton();
  galleryUpdateTagsModeToggle();
  galleryUpdateStatusBar();
  // Facettes (dossiers + formats) de la colonne de gauche : premier chargement.
  galleryRefreshFacets();
  galleryBindInfoPaneEvents();

  // 8) Premier chargement : on restaure d'abord l'état de travail mémorisé
  // (filtres/tri/vue/dossiers/tags/favori + position de défilement) pour que
  // la PREMIÈRE requête parte déjà avec le bon contexte et que la vue soit
  // reconstituée après un rechargement de page.
  galleryRestoreState();
  galleryState.collection.setFilters(galleryReadFilterInputs());
  galleryHideStates();
  galleryShowLoading();
  galleryState.collection.ensureRange(0, GALLERY_PAGE_SIZE - 1);
  return true;
}

/* ── Collection : chargement d'une page via GET /api/media ───────────────── */

function galleryFetchPage(ctx) {
  var page = (ctx.page || 0) + 1; // l'API est 1-indexée
  var limit = ctx.limit || GALLERY_PAGE_SIZE;
  var url = galleryMediaUrl(page, limit, ctx.filters, galleryState.sort);
  return fetch(url, { signal: ctx.signal, credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      var items = Array.isArray(data.items) ? data.items : [];
      var total = (typeof data.total === 'number') ? data.total : items.length;
      // `total_all` (ADDITIF) = total HORS FILTRES dans la portée de statut :
      // c'est lui qu'affiche la barre d'état (« X sur Y »). Il n'est PAS
      // transmis à la collection, dont le `total` reste le total FILTRÉ.
      if (typeof data.total_all === 'number') {
        galleryState.totalAll = data.total_all;
        galleryUpdateStatusBar();
      }
      return { items: items, total: total };
    });
  });
}

function galleryBindCollectionEvents() {
  var col = galleryState.collection;
  col.on('load', function () {
    galleryState.loadedOnce = true;
    galleryHideStates();
    if (!col.total) galleryShowEmpty();
    // relayout() recalcule le sizer (total) et re-rend la fenêtre SANS vider le
    // pool de cellules (efficace en scroll infini 'append').
    if (galleryState.grid) galleryState.grid.relayout();
    // Position de défilement mémorisée : appliquée UNE fois, une fois le total
    // connu (sinon le navigateur clampe scrollTop à 0 faute de hauteur).
    if (galleryState.restoreScrollPending) {
      galleryState.restoreScrollPending = false;
      var ge = galleryById('gallery-grid');
      if (ge && galleryState.pendingScrollTop > 0) ge.scrollTop = galleryState.pendingScrollTop;
      galleryState.pendingScrollTop = 0;
    }
    galleryUpdateCount();
  });
  col.on('total', galleryUpdateCount);
  col.on('error', function (p) {
    if (galleryState.loadedOnce && col.length > 0) return; // erreur d'une page suivante
    galleryShowError(galleryErrorMessage(p && p.error));
  });
}

function galleryErrorMessage(err) {
  if (!err) return 'Erreur de chargement.';
  var msg = err.message || String(err);
  if (/HTTP 401/.test(msg)) return 'Connexion requise pour accéder à la galerie.';
  if (/HTTP 403/.test(msg)) return 'Accès refusé.';
  return 'Erreur de chargement : ' + msg;
}

/* ── Grille : renderer de cellule + callbacks ────────────────────────────── */

/* Debug vignettes (OPT-IN) : trace l'URL + le statut HTTP réel d'un échec.
   Activé par window.AIH_GALLERY_DEBUG === true, localStorage 'aihGalleryDebug'
   = '1', ou l'URL ?galleryDebug=1. JAMAIS actif par défaut (aucun bruit). */
function galleryThumbDebugEnabled() {
  try {
    if (window.AIH_GALLERY_DEBUG === true) return true;
    if (window.localStorage && window.localStorage.getItem('aihGalleryDebug') === '1') return true;
    return /(?:[?&])galleryDebug=1(?:&|$)/.test(window.location.search || '');
  } catch (e) { return false; }
}

/* Sonde de diagnostic : rejoue un GET sur l'URL de vignette en échec pour
   exposer le statut ET le corps JSON (code/reason renvoyés par le backend),
   puis trace le tout. Uniquement appelé en debug. */
function galleryThumbProbe(url) {
  try {
    fetch(url, { credentials: 'same-origin' }).then(function (res) {
      if (!res) { console.warn('[gallery] vignette échec', url, 'réponse vide'); return null; }
      if (res.status >= 400 && typeof res.json === 'function') {
        return res.json().then(function (j) {
          console.warn('[gallery] vignette échec', url, 'HTTP', res.status, j);
        }).catch(function () {
          console.warn('[gallery] vignette échec', url, 'HTTP', res.status);
        });
      }
      console.warn('[gallery] vignette échec', url, 'HTTP', res.status);
      return null;
    }).catch(function (e) {
      console.warn('[gallery] vignette échec', url, 'fetch_error', e && e.message);
    });
  } catch (e) { /* ignore */ }
}

/* États VISIBLES et DISTINCTS d'une vignette de cellule :
     - ⏳ `--pending`     : chargement en attente (placeholder ACTIF, non vide) ;
     - ⚠ `--error`       : échec de chargement d'une IMAGE (HTTP non-2xx, onerror, délai) ;
     - 🚫 `--unavailable` : aucune vignette produisible pour une IMAGE (`thumb_available=false`) ;
     - ▶ `--video`       : VIDÉO sans vignette (extraction impossible : source
                           illisible, format, délai) — un visuel « vidéo »
                           explicite, jamais le triangle d'alerte (non confondu
                           avec un média corrompu).
   Objectif : ne JAMAIS laisser une cellule muette/vide — un échec doit être
   lisible au premier coup d'œil, sans ouvrir la console. */
function galleryCellSetPh(el, glyph, stateClass, title) {
  var ph = el._gPh;
  if (!ph) return;
  ph.textContent = glyph;
  ph.classList.remove('is-hidden');
  ph.classList.remove('gallery-cell-ph--error', 'gallery-cell-ph--pending', 'gallery-cell-ph--unavailable', 'gallery-cell-ph--video');
  if (stateClass) ph.classList.add(stateClass);
  if (title) ph.title = title; else ph.removeAttribute('title');
}

function galleryCellShowThumbPending(el) {
  galleryCellSetPh(el, GALLERY_PH_PENDING, 'gallery-cell-ph--pending',
    'Chargement de la vignette…');
}

/* Visuel VIDÉO explicite : ni triangle d'alerte, ni cellule muette.

   Affiche ▶ (+ la durée si elle est connue des métadonnées) avec un libellé
   clair. Utilisé pour une vidéo dont la vignette n'existe pas ou n'a pas pu
   être chargée : la cause est propre à la vidéo (extraction impossible côté
   serveur : source illisible/format/délai) — JAMAIS un « média corrompu ».
   L'utilisateur voit qu'il s'agit d'une vidéo et peut l'ouvrir normalement. */
function galleryCellShowVideoPlaceholder(el) {
  galleryCellClearThumbTimer(el);
  if (el._gImg) el._gImg.classList.add('gallery-cell-img--hidden');
  var title = 'Vidéo';
  var ms = Number(el._gDurationMs);
  if (isFinite(ms) && ms > 0) title += ' — ' + galleryFormatDuration(ms / 1000);
  title += ' (aperçu indisponible)';
  galleryCellSetPh(el, GALLERY_PH_VIDEO, 'gallery-cell-ph--video', title);
}

/* État d'ERREUR : distinct de l'attente et de l'indisponibilité.

   VIDÉO : un échec de vignette (extraction impossible, source illisible,
   délai serveur) n'est PAS un « média corrompu » — on affiche le visuel VIDÉO
   explicite (▶ + durée) au lieu du triangle d'alerte générique. Les IMAGES
   gardent l'état ⚠ (elles ne sont pas dégradables en visuel de type). */
function galleryCellShowThumbError(el, url) {
  galleryCellClearThumbTimer(el);
  if (el && el._gKind === 'video') {
    galleryCellShowVideoPlaceholder(el);
    return;
  }
  if (el._gImg) el._gImg.classList.add('gallery-cell-img--hidden');
  galleryCellSetPh(el, GALLERY_PH_ERROR, 'gallery-cell-ph--error',
    'Échec du chargement de la vignette');
  if (url && galleryThumbDebugEnabled()) galleryThumbProbe(url);
}

/* État d'INDISPONIBILITÉ : aucune vignette produisible dans cet environnement
   (décision backend `thumb_available=false`), distinct d'un échec réseau.
   Réservé aux IMAGES : une VIDÉO bascule sur le visuel « vidéo » (▶), l'AUDIO
   sur son icône de type (gérés en amont dans le renderer). */
function galleryCellShowThumbUnavailable(el, kind) {
  galleryCellClearThumbTimer(el);
  if (el._gImg) el._gImg.classList.add('gallery-cell-img--hidden');
  var title = 'Aucune vignette disponible pour ce média';
  if (kind && kind !== 'audio') title += ' (outil backend absent : Pillow ?)';
  galleryCellSetPh(el, GALLERY_PH_UNAVAILABLE, 'gallery-cell-ph--unavailable', title);
}

/* Retire tout marqueur d'état du placeholder (icône de type normale, release). */
function galleryCellResetPh(el) {
  var ph = el._gPh;
  if (!ph) return;
  ph.classList.remove('gallery-cell-ph--error', 'gallery-cell-ph--pending', 'gallery-cell-ph--unavailable', 'gallery-cell-ph--video');
  ph.removeAttribute('title');
}

/* Borne d'attente par cellule (nettoyée au load/error/release). */
function galleryCellClearThumbTimer(el) {
  if (el._gPendingTimer) {
    clearTimeout(el._gPendingTimer);
    el._gPendingTimer = null;
  }
}

function galleryCellStartThumbTimer(el, item) {
  galleryCellClearThumbTimer(el);
  var ms = Number(galleryState.thumbPendingMs);
  if (!isFinite(ms) || ms <= 0) return; // borne désactivée (0 = pas de timeout)
  el._gPendingTimer = setTimeout(function () {
    el._gPendingTimer = null;
    // Ne bascule que si la cellule attend encore (sinon load/error a déjà statué).
    var ph = el._gPh;
    if (!ph || !ph.classList.contains('gallery-cell-ph--pending')) return;
    galleryCellShowThumbError(el,
      el._gExpectedUrl || galleryThumbUrl(item, galleryState.serverSize));
  }, ms);
  // En Node (tests headless), le timer est un objet Timeout : unref() évite de
  // maintenir la boucle d'événements vivante. En navigateur : un nombre.
  if (el._gPendingTimer && typeof el._gPendingTimer.unref === 'function') {
    el._gPendingTimer.unref();
  }
}

/* ── Miniatures ANIMÉES des vidéos : aperçu au survol ────────────────────── */

/** Arrête et retire un <video> d'aperçu (libère le décodage/la connexion). */
function galleryVideoPreviewStopVideo(v) {
  if (!v) return;
  galleryVideoPreviewEls.delete(v);
  try { v.pause(); } catch (e) { /* ignore */ }
  v.removeAttribute('src');
  if (typeof v.load === 'function') { try { v.load(); } catch (e) { /* ignore */ } }
  if (v.parentNode) v.parentNode.removeChild(v);
}

/** Nettoie l'aperçu vidéo d'une cellule (timer + <video>). */
function galleryCellVideoStop(el) {
  if (!el) return;
  if (el._gVideoTimer) { clearTimeout(el._gVideoTimer); el._gVideoTimer = null; }
  var v = el._gVideo;
  el._gVideo = null;
  galleryVideoPreviewStopVideo(v);
}

/** Démarre l'aperçu vidéo d'une cellule (sous la borne de simultanéité). */
function galleryCellVideoStart(el) {
  el._gVideoTimer = null;
  if (!el || !el.isConnected) return;
  if (el._gVideo) return;
  if (el._gKind !== 'video') return;
  var item = el._gItem;
  if (!item) return;
  if (galleryVideoPreviewEls.size >= GALLERY_VIDEO_PREVIEW_MAX) return;
  var v = document.createElement('video');
  v.className = 'gallery-cell-video';
  v.muted = true;
  v.loop = true;
  v.autoplay = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.draggable = false;
  var fit = 'cover';
  try {
    if (el._gImg && typeof getComputedStyle === 'function') {
      fit = getComputedStyle(el._gImg).objectFit || 'cover';
    }
  } catch (e) { /* ignore */ }
  // Même ergonomie que la galerie locale : <video> superposé à la vignette,
  // muet/en boucle/autoplay, `object-fit` hérité de la vignette, z-index 2.
  v.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;'
    + 'object-fit:' + fit + ';z-index:2;pointer-events:none;background:#000;';
  // Un flux illisible (format non décodable par le navigateur) ne doit jamais
  // laisser un rectangle noir : on retire l'aperçu, la vignette statique reste.
  v.addEventListener('error', function () { galleryCellVideoStop(el); });
  v.src = galleryDownloadUrl(item);
  el.appendChild(v);
  el._gVideo = v;
  galleryVideoPreviewEls.add(v);
}

/** Survol : démarre l'aperçu après un léger délai (anti-clignotement). */
function galleryCellVideoEnter(e) {
  var el = e && e.currentTarget;
  if (!el || el._gKind !== 'video') return;
  if (el._gVideoTimer) clearTimeout(el._gVideoTimer);
  el._gVideoTimer = setTimeout(function () { galleryCellVideoStart(el); }, GALLERY_VIDEO_PREVIEW_DELAY);
  if (el._gVideoTimer && typeof el._gVideoTimer.unref === 'function') el._gVideoTimer.unref();
}

/** Sortie du survol : arrêt immédiat de l'aperçu. */
function galleryCellVideoLeave(e) {
  galleryCellVideoStop(e && e.currentTarget);
}

/** Arrête TOUTES les vidéos d'aperçu (onglet masqué, sortie de l'onglet). */
function galleryVideoPreviewPauseAll() {
  var els = Array.from(galleryVideoPreviewEls);
  for (var i = 0; i < els.length; i++) {
    var v = els[i];
    var parent = v && v.parentNode;
    if (parent && parent._gVideo === v) parent._gVideo = null;
    galleryVideoPreviewStopVideo(v);
  }
}

function galleryCellRenderer() {
  // Icône ⤓ / 🗑 / ♻ / ✖ : actions rapides au survol, marquées
  // `data-holaf-action` → la brique émet onAction() SANS changer la sélection.
  function makeAction(action, label, title) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'gallery-cell-action';
    b.dataset.holafAction = action;
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    return b;
  }

  return {
    create: function () {
      var el = document.createElement('div');
      el.className = 'gallery-cell';
      var img = document.createElement('img');
      img.className = 'gallery-cell-img gallery-cell-img--hidden';
      img.alt = '';
      // `eager` : la grille est VIRTUALISÉE (seules les cellules proches de la
      // vue existent dans le DOM) → le lazy n'apporte aucun gain et, combiné au
      // masquage `display:none` jusqu'au load, risque de ne jamais déclencher le
      // chargement sur certains moteurs (cellule vide, sans load ni error).
      img.loading = 'eager';
      img.draggable = false;
      el.appendChild(img);
      var ph = document.createElement('div');
      ph.className = 'gallery-cell-ph';
      el.appendChild(ph);
      var badge = document.createElement('span');
      badge.className = 'gallery-cell-badge';
      el.appendChild(badge);
      // CASE À COCHER de sélection (correction UX : remplace l'ancienne icône
      // en haut à gauche). La brique traite tout `<input>` cliqué comme un
      // TOGGLE unitaire (elle ne touche pas aux autres) et synchronise elle-
      // même `checked` sur l'état de sélection — aucun besoin de la modifier.
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'gallery-cell-check';
      check.title = 'Sélectionner ce média (Ctrl+clic : ajouter à la sélection)';
      check.setAttribute('aria-label', 'Sélectionner ce média');
      el.appendChild(check);
      var trash = document.createElement('span');
      trash.className = 'gallery-cell-trash is-hidden';
      trash.textContent = '🗑';
      el.appendChild(trash);
      // ÉTOILE de FAVORI (« à exposer ») : bouton marqué `data-holaf-action` →
      // la brique émet onAction() SANS changer la sélection ni ouvrir la
      // visionneuse. Toujours visible quand le média est favori, sinon au
      // survol (comme la case à cocher) ; posée en bas-droite (créneau libre,
      // pas de chevauchement avec case/badge/actions).
      var fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'gallery-cell-fav';
      fav.dataset.holafAction = 'favorite';
      fav.textContent = '☆';
      fav.title = 'Marquer comme favori';
      fav.setAttribute('aria-label', 'Marquer comme favori');
      el.appendChild(fav);
      var actions = document.createElement('div');
      actions.className = 'gallery-cell-actions';
      // Titre HONNÊTE : le fichier livré respecte le format d'export choisi
      // dans la barre (et non forcément l'original).
      actions.appendChild(makeAction('download', '⤓', "Télécharger (format d'export de la galerie)"));
      actions.appendChild(makeAction('delete', '🗑', 'Mettre à la corbeille'));
      actions.appendChild(makeAction('restore', '♻', 'Restaurer'));
      actions.appendChild(makeAction('purge', '✖', 'Supprimer définitivement'));
      el.appendChild(actions);
      el._gImg = img;
      el._gPh = ph;
      el._gBadge = badge;
      el._gCheck = check;
      el._gTrash = trash;
      el._gFav = fav;
      el._gActions = actions;
      el._gToken = 0;
      // Aperçu VIDÉO au survol (cf. galleryCellVideo*).
      el._gItem = null;
      el._gVideo = null;
      el._gVideoTimer = null;
      el.addEventListener('mouseenter', galleryCellVideoEnter);
      el.addEventListener('mouseleave', galleryCellVideoLeave);
      // Reprise de vignette : URL attendue + drapeau « déjà retenté » (borné).
      el._gExpectedUrl = '';
      el._gThumbRetried = false;
      el._gPendingTimer = null;
      img.addEventListener('load', function () {
        galleryCellClearThumbTimer(el);
        el._gPh.classList.add('is-hidden');
        img.classList.remove('gallery-cell-img--hidden');
      });
      img.addEventListener('error', function () {
        // Reprise UNIQUE et bornée : un <img> en erreur ne se recharge pas
        // seul → la cellule resterait sur l'état d'erreur même après
        // correction côté serveur (ex. Pillow installé). On retente UNE fois
        // avec un cache-buster, puis on affiche l'état d'erreur.
        var base = el._gExpectedUrl;
        if (base && !el._gThumbRetried) {
          el._gThumbRetried = true;
          setTimeout(function () {
            // Cellule recyclée / autre média entre-temps → ne rien écraser.
            if (el._gExpectedUrl !== base) return;
            // L'erreur a masqué l'<img> (`display:none`) : on lui redonne une
            // boîte et on force un chargement EAGER (sinon `loading=lazy`
            // pourrait ne jamais déclencher le rechargement).
            img.classList.remove('gallery-cell-img--hidden');
            img.loading = 'eager';
            img.src = galleryThumbRetryUrl(base, 1);
          }, GALLERY_THUMB_RETRY_MS);
        }
        galleryCellShowThumbError(el, base || img.getAttribute('src'));
      });
      return el;
    },

    update: function (el, item, ctx) {
      var token = ++el._gToken;
      el.dataset.mediaId = String(item.id);
      // La cellule change de média : on stoppe tout aperçu vidéo de l'ancien.
      galleryCellVideoStop(el);
      el._gItem = item;
      // Type + durée (ms) mémorisés sur la cellule : le handler d'erreur peut
      // ainsi choisir le visuel VIDÉO (▶ + durée) sans dépendre de `item`.
      el._gKind = item.kind || '';
      el._gDurationMs = item.duration_ms;
      el._gBadge.textContent = galleryKindIcon(item.kind);
      el._gBadge.dataset.kind = item.kind || '';
      // Case à cocher : état reflété (la brique le re-synchronise aussi après
      // update/sélection, mais on le pose ici pour rester correct même isolé).
      if (el._gCheck) {
        el._gCheck.checked = !!(ctx && ctx.selected);
        el._gCheck.setAttribute('aria-label',
          'Sélectionner ' + (item.filename || 'ce média'));
      }
      // Étoile de favori : étoile pleine + classe d'état quand le média est
      // favori (l'état visuel de la cellule est posé plus bas).
      if (el._gFav) {
        var isFav = !!item.favorite;
        el._gFav.classList.toggle('is-fav', isFav);
        el._gFav.textContent = isFav ? '★' : '☆';
        el._gFav.title = isFav ? 'Retirer des favoris' : 'Marquer comme favori';
        el._gFav.setAttribute('aria-label',
          isFav ? 'Retirer des favoris' : 'Marquer comme favori');
      }
      el.classList.toggle('gallery-cell--favorite', !!item.favorite);

      // UI distincte en corbeille : marqueur + opacité + actions Restaurer/Purger.
      var trashed = galleryIsTrashed(item);
      el.classList.toggle('gallery-cell--trashed', trashed);
      el._gTrash.classList.toggle('is-hidden', !trashed);
      gallerySetActionVisibility(el, 'delete', !trashed);
      gallerySetActionVisibility(el, 'restore', trashed);
      gallerySetActionVisibility(el, 'purge', trashed);

      var img = el._gImg;

      // Pas de vignette produisible (décision backend `thumb_available=false`) :
      //   - audio → icône de TYPE (état normal) ;
      //   - vidéo → visuel VIDÉO ▶ explicite (JAMAIS un triangle d'alerte) ;
      //   - image → état « indisponible » 🚫 (outil Pillow absent côté backend).
      // Dans tous les cas, une cellule ne reste jamais muette.
      if (!item.thumb_available) {
        el._gExpectedUrl = '';
        el._gThumbRetried = false;
        galleryCellClearThumbTimer(el);
        img.classList.add('gallery-cell-img--hidden');
        img.removeAttribute('src');
        if (item.kind === 'audio') {
          // Audio : icône de TYPE normale (choix documenté, pas une erreur).
          galleryCellSetPh(el, galleryKindIcon(item.kind), null, null);
        } else if (item.kind === 'video') {
          // Vidéo sans vignette produisible → visuel VIDÉO explicite (▶ + durée
          // si connue), jamais le triangle d'alerte ni un état « indisponible »
          // générique.
          galleryCellShowVideoPlaceholder(el);
          if (galleryThumbDebugEnabled()) {
            console.warn('[gallery] thumb_available=false (média ' + item.kind + ', id=' + item.id + ')');
          }
        } else {
          galleryCellShowThumbUnavailable(el, item.kind);
          if (galleryThumbDebugEnabled()) {
            console.warn('[gallery] thumb_available=false (média ' + item.kind + ', id=' + item.id + ')');
          }
        }
        return;
      }

      galleryCellShowThumbPending(el);
      img.classList.add('gallery-cell-img--hidden');

      // Borne d'attente : un chargement qui ne se conclut jamais (ni load ni
      // error) devient un ÉTAT D'ERREUR visible au lieu d'une cellule vide.
      galleryCellStartThumbTimer(el, item);

      // Le cache 'url' est synchrone en pratique (aucun fetch de la brique).
      var cache = galleryState.thumbCache;
      var cached = cache.peek(item.id);
      if (cached) {
        el._gExpectedUrl = cached;
        el._gThumbRetried = false;
        img.src = cached;
        return;
      }
      cache.request(item, window.HolafThumbCache.PRIORITY_HIGH).then(function (url) {
        if (el._gToken !== token || !url) return; // cellule recyclée entre-temps
        el._gExpectedUrl = url;
        el._gThumbRetried = false;
        img.src = url;
      }).catch(function () {
        if (el._gToken !== token) return;
        galleryCellShowThumbError(el, galleryThumbUrl(item, galleryState.serverSize));
      });
    },

    release: function (el) {
      el._gToken++;
      galleryCellVideoStop(el);
      el._gItem = null;
      el._gExpectedUrl = '';
      el._gThumbRetried = false;
      el._gKind = '';
      el._gDurationMs = null;
      if (el._gCheck) el._gCheck.checked = false;
      if (el._gFav) { el._gFav.classList.remove('is-fav'); el._gFav.textContent = '☆'; }
      el.classList.remove('gallery-cell--favorite');
      galleryCellClearThumbTimer(el);
      if (el._gImg) { el._gImg.removeAttribute('src'); el._gImg.classList.add('gallery-cell-img--hidden'); }
      if (el._gPh) { el._gPh.textContent = ''; el._gPh.classList.add('is-hidden'); }
      galleryCellResetPh(el);
    },
  };
}

function galleryOnVisibleRange(start, end, ids) {
  if (!galleryState.started && !galleryState.grid) return;
  // Taille de la FENÊTRE VISIBLE (indices inclusifs) → barre d'état.
  var shown = (typeof start === 'number' && typeof end === 'number' && end >= start)
    ? (end - start + 1) : 0;
  galleryState.visibleCount = shown;
  galleryUpdateStatusBar();
  var col = galleryState.collection;
  var cache = galleryState.thumbCache;
  var pre = galleryState.preload;
  if (cache && ids && ids.length) cache.onVisible(ids);
  // Aucune demande de PAGE tant qu'un retrait OPTIMISTE est en vol : la vérité
  // locale vient de changer et le serveur ne l'a pas encore appliquée — une
  // page partie maintenant démentirait le retrait (média ré-injecté dans la
  // fenêtre, total rétabli). La réparation du bord
  // (galleryRepairLoadedWindows) recharge ce qu'il faut APRÈS confirmation, via
  // ensureIndex (non gelé). Depuis holaf-collection 0.2.0 la frontière 'append'
  // ne bloque plus ces re-demandes : ce gel est donc nécessaire.
  if (col && end >= start && !galleryState.removalPending) col.ensureRange(start, end);
  // Sens du défilement : la plage visible se DÉPLACE (start qui avance ou
  // recule). Un start identique (même rangée) conserve le sens mémorisé.
  if (pre && end >= start) {
    if (pre.lastStart !== null && start !== pre.lastStart) {
      pre.dir = (start > pre.lastStart) ? 1 : -1;
    }
    pre.lastStart = start;
  }
  galleryPrefetchAround(start, end);
}

/* ── Pré-chargement autour de la zone visible ────────────────────────────── */

/**
 * Pré-charge les vignettes AUTOUR de la plage visible émise par la grille.
 *
 * Deux étages, dédupliqués par le cache (id déjà en LRU ou en vol) et bornés
 * par les données réellement disponibles (`collection.total`) :
 *   1. `thumbCache.prefetch(item)` — PRIORITÉ BASSE, mémorise l'URL dans le
 *      LRU au démarrage de chaque téléchargement. NB : en stratégie 'url' la
 *      brique ne fait AUCUNE requête réseau ici (elle stocke une chaîne
 *      d'URL) ;
 *   2. `<img>` hors DOM — téléchargement RÉEL des pixels des rangées situées
 *      AU-DELÀ de la fenêtre rendue, à concurrence bornée
 *      (GALLERY_PRELOAD_CONCURRENCY) pour ne pas saturer la file de
 *      connexions du navigateur ni retarder les vignettes visibles.
 *
 * Appelé à chaque rendu (le dédup rend les rappels répétés gratuits) ; ne fait
 * rien quand l'onglet est masqué (visibilitychange) — `galleryPrefetchResume`
 * reprend au retour.
 */
function galleryPrefetchAround(start, end) {
  var grid = galleryState.grid;
  var col = galleryState.collection;
  var cache = galleryState.thumbCache;
  var pre = galleryState.preload;
  if (!grid || !col || !cache || !(end >= start) || !pre) return;
  galleryState.lastVisibleRange = { start: start, end: end };
  if (typeof document !== 'undefined' && document.hidden) return; // onglet masqué
  var total = col.total;
  if (!(total > 0)) return;
  var cols = Math.max(1, grid.getColumnCount());
  // Bande de pré-charge COURANTE (rangées rendues ± EXTRA) : elle sert à la
  // fois à ordonner la file selon le sens du défilement et à ABANDONNER les
  // entrées devenues périmées (rangées sautées lors d'un scroll très rapide).
  var band = galleryPreloadBand(cols, total);
  galleryPreloadPrune(band.first, band.last);
  var rows = galleryPreloadRows(cols, total);
  // Les pixels ne peuvent être pré-chargés que pour des items DÉJÀ chargés :
  // on avance donc le chargement de pages du scroll infini jusqu'au bas de la
  // zone de pré-charge, BORNÉ par `total`. Sans cela la grille n'affiche que
  // des squelettes et les vignettes arrivent à l'instant même où elles
  // entrent dans la vue — rafale de placeholders au scroll rapide. Quand la
  // page arrive, son événement 'load' relance un rendu → nouvelle passe ici,
  // qui pré-charge alors ses pixels.
  if (rows.length) {
    var tail = Math.min(total - 1, (Math.max.apply(null, rows) + 1) * cols - 1);
    if (tail > end && typeof col.ensureRange === 'function' && !galleryState.removalPending) col.ensureRange(start, tail);
  }
  var scheduled = 0;
  for (var r = 0; r < rows.length && scheduled < GALLERY_PRELOAD_MAX_ITEMS; r++) {
    var row = rows[r];
    for (var i = row * cols; i < (row + 1) * cols && i < total; i++) {
      if (scheduled >= GALLERY_PRELOAD_MAX_ITEMS) break;
      var item = col.at(i);
      if (!item || item.thumb_available === false) continue; // pas de vignette
      var id = item.id;
      // Dédup : déjà en LRU (peek), déjà en vol (cellule rendue ou pré-charge
      // en cours) → ne JAMAIS re-demander une vignette déjà connue.
      if (cache.peek(id) || cache.isLoading(id) || pre.pending[id]) continue;
      pre.pending[id] = true;
      pre.queue.push({ item: item, row: row });
      scheduled++;
    }
  }
  galleryPreloadPump();
}

/**
 * Fenêtre RENDUE par la brique (rangées), recalculée avec EXACTEMENT les
 * mêmes entrées que HolafGrid (itemSize de l'hôte, GALLERY_GRID_GAP,
 * bufferFactor) : zone rendue = [scrollTop − vh×k, scrollTop + vh + vh×k].
 * Hauteur de rangée RÉELLE lue via getMetrics() : avec `aspect: 1`, elle
 * découle de la LARGEUR de colonne (pas de `itemSize`).
 * @returns {{firstRendered:number,lastRendered:number,lastRow:number}}
 */
function galleryPreloadWindow(cols, total) {
  var el = galleryById('gallery-grid');
  var vh = el ? (el.clientHeight || 0) : 0;
  var st = el ? (el.scrollTop || 0) : 0;
  var m = galleryState.grid ? galleryState.grid.getMetrics() : null;
  var itemH = (m && m.itemHeight) || galleryState.displaySize;
  var gap = (m && m.gap != null) ? m.gap : GALLERY_GRID_GAP;
  var rowH = Math.max(1, itemH + gap);
  var buffer = vh * GALLERY_GRID_BUFFER_FACTOR;
  var lastRow = Math.max(0, Math.ceil(total / cols) - 1);
  var firstRendered = Math.max(0, Math.floor(Math.max(0, st - buffer) / rowH));
  var lastRendered = Math.min(lastRow, Math.ceil((st + vh + buffer) / rowH));
  return { firstRendered: firstRendered, lastRendered: lastRendered, lastRow: lastRow };
}

/**
 * Rangées à pré-charger EXPLICITEMENT en pixels : juste AU-DELÀ de la zone
 * rendue par la grille, des DEUX côtés, les plus proches d'abord — mais
 * ORDONNÉES PAR LE SENS DU DÉFILEMENT : le côté vers lequel l'utilisateur se
 * dirige part EN PREMIER (adaptation du prefetchAhead() du pack, qui ne
 * pré-charge que vers l'avant). Sens inconnu (ouverture, saut) : alternance
 * historique haut/bas par profondeur.
 *
 * Les cellules rendues ont DÉJÀ leur `<img src>` : le dédup de l'appelant
 * évite tout doublon avec elles.
 */
function galleryPreloadRows(cols, total) {
  var w = galleryPreloadWindow(cols, total);
  var above = [];
  var below = [];
  for (var d = 1; d <= GALLERY_PRELOAD_EXTRA_ROWS; d++) {
    if (w.firstRendered - d >= 0) above.push(w.firstRendered - d);   // au-dessus
    if (w.lastRendered + d <= w.lastRow) below.push(w.lastRendered + d); // en dessous
  }
  var dir = galleryState.preload ? galleryState.preload.dir : 0;
  if (dir > 0) return below.concat(above); // défile vers le bas → le bas d'abord
  if (dir < 0) return above.concat(below); // défile vers le haut → le haut d'abord
  var rows = [];
  for (var i = 0; i < Math.max(above.length, below.length); i++) {
    if (i < above.length) rows.push(above[i]);
    if (i < below.length) rows.push(below[i]);
  }
  return rows;
}

/**
 * Bande de pré-charge courante : rangées rendues ± GALLERY_PRELOAD_EXTRA_ROWS,
 * bornées par la dernière rangée du total. Toute entrée en file HORS de cette
 * bande (avec la marge GALLERY_PRELOAD_STALE_GRACE_ROWS) est périmée.
 * @returns {{first:number,last:number}}
 */
function galleryPreloadBand(cols, total) {
  var w = galleryPreloadWindow(cols, total);
  return {
    first: Math.max(0, w.firstRendered - GALLERY_PRELOAD_EXTRA_ROWS),
    last: Math.min(w.lastRow, w.lastRendered + GALLERY_PRELOAD_EXTRA_ROWS),
  };
}

/**
 * Abandonne les entrées ENCORE EN FILE devenues périmées (rangées sorties de
 * la bande courante de plus de GALLERY_PRELOAD_STALE_GRACE_ROWS) : un scroll
 * très rapide ne fait plus télécharger les rangées intermédiaires sautées.
 * Les marqueurs de dédup sont oubliés pour qu'une ré-entrée dans la bande
 * (retour en arrière) soit re-proposée normalement.
 *
 * Si GALLERY_PRELOAD_CANCEL_STALE_ROWS > 0, les chargements EN VOL sortis de
 * la bande de plus de cette marge sont annulés (libère un créneau).
 * @returns {number} nombre d'entrées abandonnées
 */
function galleryPreloadPrune(bandFirst, bandLast) {
  var pre = galleryState.preload;
  if (!pre) return 0;
  var lo = bandFirst - GALLERY_PRELOAD_STALE_GRACE_ROWS;
  var hi = bandLast + GALLERY_PRELOAD_STALE_GRACE_ROWS;
  var dropped = 0;
  if (pre.queue.length) {
    var kept = [];
    for (var i = 0; i < pre.queue.length; i++) {
      var entry = pre.queue[i];
      if (!entry || entry.row < lo || entry.row > hi) {
        dropped++;
        if (entry && entry.item && pre.pending[entry.item.id]) delete pre.pending[entry.item.id];
      } else {
        kept.push(entry);
      }
    }
    if (dropped) pre.queue = kept;
  }
  if (GALLERY_PRELOAD_CANCEL_STALE_ROWS > 0 && pre.inflight) {
    var nlo = bandFirst - GALLERY_PRELOAD_CANCEL_STALE_ROWS;
    var nhi = bandLast + GALLERY_PRELOAD_CANCEL_STALE_ROWS;
    for (var id in pre.inflight) {
      var act = pre.inflight[id];
      if (act && act.row != null && (act.row < nlo || act.row > nhi)) galleryPreloadAbort(id);
    }
  }
  return dropped;
}

/**
 * Démarre des pré-chargements tant qu'il reste de la place sous la borne de
 * concurrence. Ne fait rien onglet masqué (les entrées restent en file).
 */
function galleryPreloadPump() {
  var pre = galleryState.preload;
  if (!pre) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  while (pre.active < GALLERY_PRELOAD_CONCURRENCY && pre.queue.length) {
    galleryPreloadStart(pre.queue.shift());
  }
}

/**
 * Télécharge les pixels d'UNE entrée { item, row } en priorité basse, hors
 * DOM : `prefetch()` (LRU, priorité basse de la brique) puis un `<img>`
 * invisible dont les `load` / `error` libèrent le créneau — un échec ne
 * bloque jamais la file. L'entrée est tracée dans `pre.inflight` pour
 * permettre l'annulation optionnelle des pré-charges périmées.
 */
function galleryPreloadStart(entry) {
  var pre = galleryState.preload;
  if (!pre || !entry || !entry.item) return;
  var item = entry.item;
  var id = item.id;
  pre.active++;
  try { galleryState.thumbCache.prefetch(item); } catch (e) { /* jamais bloquant */ }
  var rec = { img: null, timer: null, row: entry.row, done: false };
  pre.inflight[id] = rec;
  var finish = function () {
    if (rec.done) return;
    rec.done = true;
    if (pre.inflight && pre.inflight[id] === rec) delete pre.inflight[id];
    if (pre.pending[id]) delete pre.pending[id];
    pre.active = Math.max(0, pre.active - 1);
    galleryPreloadPump();
  };
  var img = document.createElement('img');
  rec.img = img;
  var timer = setTimeout(function () {
    img.onload = null;
    img.onerror = null;
    finish(); // requête morte : libère le créneau au lieu de le figer
  }, GALLERY_PRELOAD_TIMEOUT_MS);
  // En Node (tests headless) le timer est un objet Timeout : unref() évite de
  // maintenir la boucle d'événements vivante (comme les autres timers du front).
  if (timer && typeof timer.unref === 'function') timer.unref();
  rec.timer = timer;
  img.decoding = 'async';
  img.onload = function () { clearTimeout(timer); finish(); };
  img.onerror = function () { clearTimeout(timer); finish(); }; // échec réseau : pas de retry ici
  img.src = galleryThumbUrl(item, galleryState.serverSize);
}

/**
 * Annule une pré-charge EN VOL (rangée périmée) : détache les handlers, vide
 * `src` (le navigateur abandonne la requête), libère le créneau et oublie le
 * marqueur de dédup — l'item pourra être re-proposé s'il revient dans la bande.
 * Utilisé UNIQUEMENT quand GALLERY_PRELOAD_CANCEL_STALE_ROWS > 0.
 */
function galleryPreloadAbort(id) {
  var pre = galleryState.preload;
  var rec = (pre && pre.inflight) ? pre.inflight[id] : null;
  if (!rec || rec.done) return;
  rec.done = true;
  delete pre.inflight[id];
  if (pre.pending[id]) delete pre.pending[id];
  if (rec.timer) clearTimeout(rec.timer);
  if (rec.img) {
    rec.img.onload = null;
    rec.img.onerror = null;
    try { rec.img.src = ''; } catch (e) { /* ignore */ }
  }
  pre.active = Math.max(0, pre.active - 1);
  galleryPreloadPump();
}

/**
 * Vide la file de pré-charge (les chargements en vol se terminent seuls).
 * Les items ENCORE EN FILE ne sont pas « actifs » : on oublie aussi leur
 * marqueur de dédup, sinon ils ne seraient JAMAIS reproposés au retour.
 */
function galleryPreloadPause() {
  var pre = galleryState.preload;
  if (!pre) return;
  for (var i = 0; i < pre.queue.length; i++) {
    var entry = pre.queue[i];
    var id = entry && entry.item && entry.item.id;
    if (id !== undefined && id !== null && pre.pending[id]) delete pre.pending[id];
  }
  pre.queue.length = 0;
}

/** Reprend la pré-charge de la dernière plage visible (retour d'onglet). */
function galleryPrefetchResume() {
  var r = galleryState.lastVisibleRange;
  if (r) galleryPrefetchAround(r.start, r.end);
}

/**
 * Clic dans la ZONE VIDE de la grille (fond, padding, zone sous les
 * vignettes) → vide la sélection et masque la barre d'actions.
 *
 * La brique HolafGrid ne consomme QUE les clics sur une cellule
 * (`[data-holaf-index]`) : un clic sur le fond ne fait rien chez elle, l'hôte
 * peut donc le traiter sans conflit. On ignore les clics sur une cellule, une
 * action rapide ou la case à cocher (gérés par la brique/l'hôte), les clics
 * non primaires, et un clic dans la barre de défilement du conteneur.
 */
function galleryOnGridClick(e) {
  if (!e) return;
  if (typeof e.button === 'number' && e.button !== 0) return; // clic droit/molette
  var target = e.target;
  if (!target || typeof target.closest !== 'function') return;
  // Ni cellule (même en squelette de chargement), ni action rapide, ni case.
  if (target.closest('.holaf-grid-cell, [data-holaf-index], [data-holaf-action], input, button')) return;
  var gridEl = galleryById('gallery-grid');
  // Clic sur la barre de défilement (bord droit du conteneur) : pas « le vide ».
  if (gridEl && target === gridEl && typeof e.offsetX === 'number'
      && gridEl.clientWidth > 0 && e.offsetX >= gridEl.clientWidth) return;
  if (!gallerySelectedIds().length) return; // rien à vider → aucun travail inutile
  galleryClearSelection();
}

function galleryOnSelectionChange(ids, items) {
  galleryState.selectionIds = ids.slice();
  galleryUpdateSelectionLabel(ids.length);
  galleryUpdateActionBar();
  var pane = galleryState.infoPane;
  if (!pane) return;
  if (ids.length === 1 && items && items.length === 1) {
    pane.show(items[0]);
  } else {
    // 0 ou multi-sélection : on revient à l'état « sélectionnez un média ».
    pane.clear();
  }
}

function galleryOnActivate(item, index, kind) {
  if (kind !== 'dblclick' || !item) return;
  galleryState.lightboxIndex = index;
  // Garantit la présence de l'item (et de ses voisins) avant d'ouvrir.
  galleryEnsureItem(index).then(function () {
    if (galleryState.collection) {
      galleryState.collection.ensureRange(Math.max(0, index - 1), index + GALLERY_PREFETCH);
    }
    if (galleryState.lightbox) galleryState.lightbox.openZoom(item);
  });
}

/** Clic sur une action rapide d'une cellule (`data-holaf-action`). */
function galleryOnAction(actionId, item, index) {
  if (!item) return;
  if (actionId === 'download') galleryDownloadItem(item);
  else if (actionId === 'delete') galleryDeleteItem(item);
  else if (actionId === 'restore') galleryRestoreItem(item);
  else if (actionId === 'purge') {
    // Albums publics (phase 3) : avertit « figure dans N album(s) » avant la purge
    // définitive (replie sur la purge simple si app-albums.js n'est pas chargé).
    var albumsApi = window.AppAlbums;
    if (albumsApi && typeof albumsApi.purgeItemWarned === 'function') albumsApi.purgeItemWarned(item);
    else galleryPurgeItem(item);
  }
  else if (actionId === 'favorite') galleryToggleFavorite(item);
}

/* ── Visionneuse : renderer média (img/vidéo/audio, PAS d'éditeur) ───────── */

function galleryRenderMedia(ctx) {
  var item = ctx.item;
  var container = ctx.container;
  var kind = item.kind;

  if (kind === 'video') {
    var video = document.createElement('video');
    video.className = 'gallery-lightbox-video';
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.src = galleryDownloadUrl(item);
    video.onloadedmetadata = function () { ctx.onReady({ width: video.videoWidth, height: video.videoHeight }); };
    video.onerror = function () { ctx.onReady({}); };
    container.appendChild(video);
    return {
      el: video,
      destroy: function () {
        try { video.pause(); } catch (e) { /* ignore */ }
        video.onloadedmetadata = null; video.onerror = null;
        video.removeAttribute('src');
        if (video.load) { try { video.load(); } catch (e) { /* ignore */ } }
        if (video.parentNode) video.parentNode.removeChild(video);
      },
    };
  }

  if (kind === 'audio') {
    var audio = document.createElement('audio');
    audio.className = 'gallery-lightbox-audio';
    audio.controls = true;
    audio.autoplay = true;
    audio.src = galleryDownloadUrl(item);
    audio.onloadedmetadata = function () { ctx.onReady({}); };
    audio.onerror = function () { ctx.onReady({}); };
    container.appendChild(audio);
    return {
      el: audio,
      destroy: function () {
        try { audio.pause(); } catch (e) { /* ignore */ }
        audio.onloadedmetadata = null; audio.onerror = null;
        audio.removeAttribute('src');
        if (audio.load) { try { audio.load(); } catch (e) { /* ignore */ } }
        if (audio.parentNode) audio.parentNode.removeChild(audio);
      },
    };
  }

  // Image (défaut). La vignette peut servir de placeholder flou le temps du
  // chargement pleine résolution — ici on va droit au download (simple).
  var img = document.createElement('img');
  img.className = 'gallery-lightbox-img';
  img.draggable = false;
  img.alt = item.filename || '';
  img.onload = function () { ctx.onReady({ width: img.naturalWidth, height: img.naturalHeight }); };
  img.onerror = function () { ctx.onReady({}); };
  img.src = galleryDownloadUrl(item);
  container.appendChild(img);
  return {
    el: img,
    destroy: function () {
      img.onload = null; img.onerror = null;
      img.removeAttribute('src');
      if (img.parentNode) img.parentNode.removeChild(img);
    },
  };
}

function galleryBindLightboxEvents() {
  var lb = galleryState.lightbox;
  if (!lb) return;
  lb.on('navigate', function (p) {
    if (p && typeof p.index === 'number') galleryState.lightboxIndex = p.index;
    if (p && p.item) galleryState.lightboxItem = p.item;
    // L'étoile ★/☆ suit l'image AFFICHÉE (précédente / suivante).
    galleryUpdateLightboxFavorite();
  });
  lb.on('open', function (p) {
    // On mémorise l'item courant (les contrôles hôte ne dépendent PAS de
    // lightbox.current() qui, chez nous, s'appuie sur getIndex() — l'hôte fait
    // autorité sur l'index).
    if (p && p.item) galleryState.lightboxItem = p.item;
    // ⤓ + ★ : injectés dans l'overlay créé par la brique (on NE modifie PAS la
    // brique — on ajoute des boutons hôte dans son overlay).
    galleryInjectLightboxControls();
  });
}

/**
 * Crée un bouton de CONTRÔLE HÔTE dans l'overlay de la visionneuse : on
 * réutilise la classe `.holaf-lightbox-nav` de la brique pour l'apparence,
 * sans jamais la modifier.
 */
function galleryLightboxControlButton(cls, glyph, title, rightPx, onClick) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'holaf-lightbox-nav ' + cls;
  btn.textContent = glyph;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.style.top = '20px';
  btn.style.right = rightPx + 'px';
  btn.style.width = '40px';
  btn.style.height = '40px';
  btn.style.borderRadius = '50%';
  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

/**
 * Ajoute les contrôles HÔTE à l'overlay de la visionneuse : ⤓ (télécharger
 * l'original) et ★/☆ (favori de l'image affichée). Idempotent (marqueurs par
 * classe) ; appelé à chaque `open`.
 *
 * La brique HolafLightbox ne propose pas de slot de contrôles personnalisés :
 * on se contente d'appender dans `.holaf-lightbox-overlay`. Les boutons lisent
 * `galleryState.lightboxItem` (mémorisé sur les events open/navigate) plutôt
 * que `lightbox.current()` — car notre option `getIndex()` fait autorité sur
 * l'index et peut renvoyer null. Besoin futur de brique : un vrai slot
 * `controls` dans le chrome de la lightbox.
 */
function galleryInjectLightboxControls() {
  var overlays;
  try { overlays = document.querySelectorAll('.holaf-lightbox-overlay'); } catch (e) { overlays = null; }
  if (!overlays) return;
  for (var i = 0; i < overlays.length; i++) {
    var ov = overlays[i];
    if (!ov) continue;
    if (!ov.querySelector('.gallery-lightbox-download')) {
      ov.appendChild(galleryLightboxControlButton(
        'gallery-lightbox-download', '⤓', "Télécharger (format d'export de la galerie)", 70,
        function () {
          var cur = galleryState.lightboxItem ||
            ((galleryState.lightbox && galleryState.lightbox.current) ? galleryState.lightbox.current() : null);
          if (cur) galleryDownloadItem(cur);
        }));
    }
    if (!ov.querySelector('.gallery-lightbox-favorite')) {
      ov.appendChild(galleryLightboxControlButton(
        'gallery-lightbox-favorite', '☆', 'Marquer comme favori', 120,
        function () { galleryLightboxToggleFavorite(); }));
    }
  }
  galleryUpdateLightboxFavorite();
}

/**
 * Reflète l'état FAVORI de l'item AFFICHÉ sur le bouton ★/☆ de la visionneuse
 * (ouverture, navigation ‹/›, bascule optimiste, rollback). Sûr sans bouton
 * (visionneuse fermée / overlay absent).
 */
function galleryUpdateLightboxFavorite() {
  var btns;
  try { btns = document.querySelectorAll('.gallery-lightbox-favorite'); } catch (e) { return; }
  if (!btns || !btns.length) return;
  var lb = galleryState.lightbox;
  var item = galleryState.lightboxItem ||
    ((lb && typeof lb.current === 'function') ? lb.current() : null);
  var isFav = !!(item && item.favorite);
  var title = isFav ? 'Retirer des favoris' : 'Marquer comme favori';
  for (var i = 0; i < btns.length; i++) {
    var b = btns[i];
    b.textContent = isFav ? '★' : '☆'; // U+2605 / U+2606 (rendu fiable)
    b.title = title;
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    b.classList.toggle('is-fav', isFav);
  }
}

/**
 * Bascule le FAVORI de l'item AFFICHÉ en plein écran : MÊME endpoint que la
 * grille (POST /api/media/<id>/favorite {favorite}).
 *
 * La mise à jour est OPTIMISTE (l'étoile ET la cellule de la grille — si elle
 * est chargée — basculent immédiatement), avec ROLLBACK + toast d'erreur si
 * l'appel échoue (géré par galleryToggleFavorite). La visionneuse n'est JAMAIS
 * fermée et la navigation n'est pas interrompue : l'icône suit l'image
 * AFFICHÉE (events open/navigate).
 */
function galleryLightboxToggleFavorite() {
  var lb = galleryState.lightbox;
  if (!lb || !lb.isOpen()) return Promise.resolve(false);
  var item = galleryState.lightboxItem ||
    ((typeof lb.current === 'function') ? lb.current() : null);
  if (!item || galleryState.busy) return Promise.resolve(false);
  var p = galleryToggleFavorite(item);
  galleryUpdateLightboxFavorite(); // optimiste : l'étoile bascule tout de suite
  return p.then(function (ok) {
    galleryUpdateLightboxFavorite(); // état final (rollback éventuel)
    return ok;
  });
}

/**
 * Index (dans la collection) de l'item AFFICHÉ par la visionneuse. En temps
 * normal, l'index de l'hôte (`lightboxIndex`, mis à jour par open/navigate)
 * est la référence ; s'il est incohérent (ex. openZoom direct sans passer par
 * la grille), on retrouve l'item parmi les items CHARGÉS de la collection.
 */
function galleryLightboxIndexOf(item) {
  var index = galleryState.lightboxIndex;
  var col = galleryState.collection;
  if (!col || !item) return index;
  var at = (index >= 0 && index < (col.total || 0)) ? col.at(index) : null;
  if (at && String(at.id) === String(item.id)) return index;
  var found = -1;
  col.forEachLoaded(function (it, i) {
    if (found < 0 && it && String(it.id) === String(item.id)) found = i;
  });
  return found >= 0 ? found : index;
}

/**
 * Touche « Suppr » en plein écran : envoie l'item AFFICHÉ par la visionneuse à
 * la corbeille (suppression DOUCE, réversible → donc SANS confirmation, comme
 * la suppression unitaire de la grille), puis enchaîne sur l'image SUIVANTE.
 *
 * Choix documentés :
 *   - la cible est l'item COURANT de la visionneuse, jamais la sélection ;
 *   - si l'item supprimé était le DERNIER, on recule sur le précédent ;
 *   - si c'était le SEUL média, la visionneuse se ferme proprement ;
 *   - en cas d'échec : toast d'erreur (par galleryDeleteItem) et AUCUNE
 *     navigation — la visionneuse reste sur l'image courante ;
 *   - la touche est gérée par l'HÔTE (la brique lightbox ne connaît pas
 *     « Suppr » et n'est PAS modifiée). L'auto-répétition est ignorée : pas de
 *     suppressions en chaîne si la touche reste enfoncée.
 */
function galleryLightboxDeleteCurrent() {
  var lb = galleryState.lightbox;
  if (!lb || !lb.isOpen()) return Promise.resolve(false);
  var item = galleryState.lightboxItem ||
    ((typeof lb.current === 'function') ? lb.current() : null);
  if (!item || galleryState.busy) return Promise.resolve(false);
  var col = galleryState.collection;
  var totalBefore = col ? (col.total || 0) : 0;
  // Index cible APRÈS retrait : les items suivants glissent d'un cran, l'index
  // courant pointe donc naturellement le suivant ; si l'on supprimait le
  // dernier, l'index serait hors bornes → on recule d'un cran.
  var index = galleryLightboxIndexOf(item);
  var target;
  if (index < 0) target = 0;
  else if (index >= totalBefore - 1) target = index - 1;
  else target = index;
  return galleryDeleteItem(item).then(function (ok) {
    if (!ok) return false; // échec : toast déjà affiché, on NE navigue pas
    galleryLightboxResyncAfterRemoval(target);
    return true;
  });
}

/**
 * Re-synchronise la visionneuse après le retrait de l'item courant : re-rend
 * l'item de l'index cible via l'API PUBLIQUE de la brique (`navigate(0)` relit
 * notre `getIndex()` et re-rend la vue), ou ferme la visionneuse s'il ne reste
 * plus rien. Aucune brique modifiée.
 */
function galleryLightboxResyncAfterRemoval(target) {
  var lb = galleryState.lightbox;
  if (!lb || !lb.isOpen()) return;
  var col = galleryState.collection;
  var total = col ? (col.total || 0) : 0;
  if (!total) {
    galleryState.lightboxIndex = -1;
    galleryState.lightboxItem = null;
    try { lb.close(); } catch (e) { /* ignore */ }
    return;
  }
  if (target < 0) target = 0;
  if (target > total - 1) target = total - 1;
  galleryState.lightboxItem = null;
  galleryState.lightboxIndex = target;
  try {
    var r = lb.navigate(0); // dir 0 = « reste sur l'index courant, re-rend »
    if (r && typeof r.catch === 'function') r.catch(function () { /* ignore */ });
  } catch (e) { /* ignore */ }
}

/* ── Infos : resolve via GET /api/media/<id>/metadata ────────────────────── */

function galleryResolveMetadata(item, ctx) {
  var url = galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/metadata';
  return fetch(url, { signal: ctx.signal, credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return {
        fields: galleryInfoFields(data),
        blocks: galleryInfoBlocks(data),
      };
    });
  });
}

/* ── GESTION : filtres, vue (média/corbeille), actions, téléchargement ───── */

/** Valeur texte d'un champ de filtre ('' si absent), rognée. */
function galleryInputValue(id) {
  var el = galleryById(id);
  if (!el || el.value === undefined || el.value === null) return '';
  return String(el.value).trim();
}

/** Écrit la valeur d'un champ de filtre (silencieux si le champ est absent). */
function gallerySetInputValue(id, value) {
  var el = galleryById(id);
  if (el && value !== undefined && value !== null) el.value = String(value);
}

/* ── Persistance de l'ÉTAT DE TRAVAIL (localStorage) ─────────────────────── */

/** Date 'YYYY-MM-DD' (sinon '') — miroir du format <input type="date">. */
function galleryNormalizeDate(v) {
  var s = (typeof v === 'string') ? v.trim() : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

/** Liste de chaînes propres (dédup, non vides, bornée). PUR (testable). */
function galleryNormalizeStringList(v) {
  if (!Array.isArray(v)) return [];
  var out = [];
  var seen = {};
  for (var i = 0; i < v.length && out.length < GALLERY_STATE_LIST_MAX; i++) {
    if (typeof v[i] !== 'string' || !v[i]) continue;
    var s = v[i];
    if (Object.prototype.hasOwnProperty.call(seen, s)) continue;
    seen[s] = true;
    out.push(s);
  }
  return out;
}

/** Position de défilement valide (finie, ≥ 0) sinon 0. PUR (testable). */
function galleryNormalizeScroll(v) {
  var n = Number(v);
  return (isFinite(n) && n > 0) ? Math.floor(n) : 0;
}

/**
 * Normalise une valeur de tri : un tri inconnu/obsolète retombe sur le défaut.
 * PUR (testable sans DOM).
 * @param {*} v
 * @returns {string}
 */
function galleryNormalizeSort(v) {
  return (typeof v === 'string' && GALLERY_SORTS.indexOf(v) !== -1) ? v : 'created_at_desc';
}

/**
 * Normalise la PORTÉE de la recherche : une valeur inconnue retombe sur
 * `filename` (le défaut backend). PUR. Indispensable : une valeur inconnue
 * envoyée telle quelle fait répondre **400** au serveur.
 * @param {*} v
 * @returns {string} 'filename' | 'prompt' | 'workflow' | 'all'
 */
function galleryNormalizeQScope(v) {
  return (typeof v === 'string' && GALLERY_Q_SCOPES.indexOf(v) !== -1) ? v : 'filename';
}

/** Normalise la sémantique des tags : `any` (DÉFAUT, OU) sinon `all` (ET). PUR. */
function galleryNormalizeTagsMode(v) {
  return (v === 'all') ? 'all' : 'any';
}

/**
 * Normalise la disponibilité du workflow : '' | '1' | '0'. PUR.
 * Accepte aussi les booléens (état persisté écrit par une version antérieure).
 */
function galleryNormalizeWorkflowFilter(v) {
  if (v === true) return '1';
  if (v === false) return '0';
  var s = (v === undefined || v === null) ? '' : String(v).trim();
  return (GALLERY_WORKFLOW_FILTERS.indexOf(s) === -1) ? '' : s;
}

/**
 * Normalise une liste d'EXTENSIONS de filtre (`?formats=`). PUR.
 * Miroir client de `_normalize_ext` + `_SAFE_EXT_RE` du backend : minuscules,
 * point initial ajouté (`png` ≡ `.png`), 1 à 8 alphanumériques, dédup, ordre
 * conservé. Une valeur mal formée est **rejetée** (jamais envoyée) : elle
 * ferait répondre 400.
 * @param {*} list
 * @returns {string[]} ex. ['.png', '.jpg']
 */
function galleryNormalizeFormats(list) {
  var out = [];
  var seen = {};
  var arr = Array.isArray(list) ? list : [];
  for (var i = 0; i < arr.length && out.length < GALLERY_STATE_LIST_MAX; i++) {
    if (typeof arr[i] !== 'string') continue;
    var v = arr[i].trim().toLowerCase();
    if (!v) continue;
    if (v.charAt(0) !== '.') v = '.' + v;
    if (!/^\.[a-z0-9]{1,8}$/.test(v)) continue;
    if (Object.prototype.hasOwnProperty.call(seen, v)) continue;
    seen[v] = true;
    out.push(v);
  }
  return out;
}

/**
 * Le FORMAT d'export peut-il EMBARQUER prompt/workflow ? PUR.
 * Lit le cache de capacités (`capabilities.metadata.formats`, aujourd'hui
 * `['png']`). Sans capacités chargées → `false` : on n'active jamais une case
 * sur une supposition, et l'option n'est proposée qu'après la réponse serveur.
 */
function galleryExportSupportsMetadata(fmt, caps) {
  var v = galleryNormalizeExportFormat(fmt);
  if (!v) return false;
  var meta = (caps && caps.metadata) ? caps.metadata : null;
  var list = (meta && Array.isArray(meta.formats)) ? meta.formats : [];
  return list.indexOf(v) !== -1;
}

/**
 * Normalise l'état persisté lu : toute valeur invalide/obsolète est ramenée à
 * son DÉFAUT (aucun throw). PUR — exporté pour les tests.
 * @param {*} raw objet JSON (potentiellement corrompu)
 */
function galleryNormalizePersistedState(raw) {
  var d = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  var kind = (typeof d.kind === 'string' && GALLERY_KINDS.indexOf(d.kind) !== -1) ? d.kind : '';
  var sort = galleryNormalizeSort(d.sort);
  return {
    view: (d.view === 'trash') ? 'trash' : 'normal',
    sort: sort,
    kind: kind,
    q: (typeof d.q === 'string') ? d.q.slice(0, 500) : '',
    from: galleryNormalizeDate(d.from),
    to: galleryNormalizeDate(d.to),
    selectedFolders: galleryNormalizeStringList(d.selectedFolders),
    selectedTags: galleryNormalizeStringList(d.selectedTags),
    favoriteOnly: d.favoriteOnly === true,
    scrollTop: galleryNormalizeScroll(d.scrollTop),
    // L3 : filtres avancés. Toute valeur inconnue retombe sur le DÉFAUT (rien
    // ne part dans la requête) — indispensable pour `q_scope` / `tags_mode`,
    // dont une valeur inconnue ferait répondre 400 au serveur.
    formats: galleryNormalizeFormats(d.formats),
    tagsMode: galleryNormalizeTagsMode(d.tagsMode),
    qScope: galleryNormalizeQScope(d.qScope),
    workflowFilter: galleryNormalizeWorkflowFilter(d.workflowFilter),
  };
}

/** Lit l'état persisté (normalisé) ou null si absent/corrompu. */
function galleryReadPersistedState() {
  var raw = null;
  try { raw = localStorage.getItem(GALLERY_STATE_KEY); } catch (e) { return null; }
  if (!raw) return null;
  var parsed = null;
  try { parsed = JSON.parse(raw); } catch (e) { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return galleryNormalizePersistedState(parsed);
}

/** Écrit l'état de travail courant (filtres + vue + défilement). */
function galleryPersistState() {
  var gridEl = galleryById('gallery-grid');
  var payload = {
    view: galleryState.view,
    sort: galleryState.sort,
    kind: galleryInputValue('gallery-filter-kind'),
    q: galleryInputValue('gallery-search'),
    from: galleryInputValue('gallery-filter-from'),
    to: galleryInputValue('gallery-filter-to'),
    selectedFolders: (galleryState.selectedFolders || []).slice(),
    selectedTags: (galleryState.selectedTags || []).slice(),
    favoriteOnly: !!galleryState.favoriteOnly,
    scrollTop: gridEl ? (gridEl.scrollTop || 0) : 0,
    // L3 : état des filtres avancés (formats, sémantique des tags, portée).
    formats: galleryNormalizeFormats(galleryState.formats),
    tagsMode: galleryNormalizeTagsMode(galleryState.tagsMode),
    qScope: galleryNormalizeQScope(galleryState.qScope),
    workflowFilter: galleryNormalizeWorkflowFilter(galleryState.workflowFilter),
  };
  try { localStorage.setItem(GALLERY_STATE_KEY, JSON.stringify(payload)); } catch (e) { /* ignore */ }
  return payload;
}

/** Écrit l'état après la fin du défilement (débounce, une écriture). */
function galleryPersistScroll() {
  if (galleryScrollTimer) clearTimeout(galleryScrollTimer);
  galleryScrollTimer = setTimeout(function () {
    galleryScrollTimer = null;
    // En Node (tests headless), le timer est un objet Timeout : unref() évite de
    // maintenir la boucle d'événements vivante. En navigateur : un nombre.
    galleryPersistState();
  }, GALLERY_SCROLL_PERSIST_MS);
  if (galleryScrollTimer && typeof galleryScrollTimer.unref === 'function') galleryScrollTimer.unref();
}

/**
 * Applique l'état persisté (DOM + galleryState) AVANT le premier chargement.
 * @returns {null|object} l'état appliqué, ou null si rien de mémorisé.
 */
function galleryRestoreState() {
  var s = galleryReadPersistedState();
  if (!s) return null;
  gallerySetInputValue('gallery-filter-kind', s.kind);
  gallerySetInputValue('gallery-search', s.q);
  gallerySetInputValue('gallery-filter-from', s.from);
  gallerySetInputValue('gallery-filter-to', s.to);
  gallerySetInputValue('gallery-filter-sort', s.sort);
  gallerySetInputValue('gallery-filter-q-scope', galleryNormalizeQScope(s.qScope));
  gallerySetInputValue('gallery-filter-workflow', galleryNormalizeWorkflowFilter(s.workflowFilter));
  galleryState.sort = s.sort;
  galleryState.view = s.view;
  galleryState.selectedFolders = s.selectedFolders.slice();
  galleryState.selectedTags = s.selectedTags.slice();
  galleryState.favoriteOnly = s.favoriteOnly;
  galleryState.formats = galleryNormalizeFormats(s.formats);
  galleryState.tagsMode = galleryNormalizeTagsMode(s.tagsMode);
  galleryState.qScope = galleryNormalizeQScope(s.qScope);
  galleryState.workflowFilter = galleryNormalizeWorkflowFilter(s.workflowFilter);
  // La position de défilement est appliquée au PREMIER chargement (le sizer
  // doit connaître le total pour que scrollTop soit valable).
  galleryState.pendingScrollTop = s.scrollTop;
  galleryState.restoreScrollPending = s.scrollTop > 0;
  galleryUpdateViewToggle();
  galleryUpdateFoldersButton();
  galleryUpdateTagsButton();
  galleryUpdateTagsModeToggle();
  galleryUpdateFavoriteButton();
  // Les facettes (dossiers/formats) sont re-rendues APRÈS leur chargement :
  // la sélection restaurée est déjà dans `galleryState`, le rendu la coche.
  galleryRenderFormatList();
  galleryRenderFolderList();
  return s;
}

/** Un item est-il en corbeille ? (le backend expose status ET trashed). */
function galleryIsTrashed(item) {
  return !!(item && (item.status === 'trashed' || item.trashed === true));
}

/**
 * Lit l'état des filtres depuis la barre d'outils et met à jour
 * `galleryState.filters` + `galleryState.sort`. La vue corbeille force
 * `status=trashed` (le backend exclut les corbeillés par défaut).
 */
function galleryReadFilterInputs() {
  var kind = galleryInputValue('gallery-filter-kind');
  var q = galleryInputValue('gallery-search');
  var from = galleryInputValue('gallery-filter-from');
  var to = galleryInputValue('gallery-filter-to');
  var sort = galleryNormalizeSort(galleryInputValue('gallery-filter-sort'));
  galleryState.sort = sort;
  // PORTÉE de la recherche : normalisée côté client (une valeur inconnue
  // envoyée telle quelle ferait répondre 400 au backend).
  var qScope = galleryNormalizeQScope(galleryInputValue('gallery-filter-q-scope'));
  galleryState.qScope = qScope;
  // DISPONIBILITÉ du workflow (un seul toggle) : '' | '1' | '0'.
  var wf = galleryNormalizeWorkflowFilter(galleryInputValue('gallery-filter-workflow'));
  galleryState.workflowFilter = wf;

  var filters = {};
  if (kind) filters.kind = kind;
  // Dossiers sélectionnés via la LISTE INLINE (multi, sémantique OU).
  var folders = galleryState.selectedFolders || [];
  if (folders.length) filters.subfolders = folders.slice();
  // Formats sélectionnés via la GRILLE DE CASES (`?formats=`).
  var formats = galleryNormalizeFormats(galleryState.formats);
  if (formats.length) filters.formats = formats;
  if (q) {
    filters.q = q;
    // Portée : SEULEMENT si elle diffère du défaut `filename`.
    if (qScope !== 'filename') filters.q_scope = qScope;
  }
  if (from) filters.from = from;
  if (to) filters.to = to;
  if (galleryState.view === 'trash') filters.status = 'trashed';
  // Filtre FAVORIS (bascule toolbar) : « 1 » = n'afficher que les favoris.
  if (galleryState.favoriteOnly) filters.favorite = '1';
  // Disponibilité du workflow : `has_workflow=1|0` (un seul toggle côté web).
  if (wf) filters.has_workflow = wf;
  // Filtre TAGS (modale, multi-sélection) : `any` = OU (défaut, rien envoyé),
  // `all` = ET (`tags_mode=all`).
  var tags = galleryState.selectedTags || [];
  if (tags.length) {
    filters.tags = tags.slice();
    if (galleryNormalizeTagsMode(galleryState.tagsMode) === 'all') filters.tags_mode = 'all';
  }
  galleryState.filters = filters;
  return filters;
}

/** Un changement de filtre = RELOAD COMPLET de la liste (reset + page 1). */
function galleryApplyFilterChange() {
  galleryPersistState(); // mémorise les filtres/tri avant le reload
  galleryReload();
}

/** Branche les champs de filtre (selects/dates : 'change', nom : 'input'). */
function galleryBindFilterControls() {
  var selectIds = [
    'gallery-filter-kind', 'gallery-filter-sort',
    'gallery-filter-from', 'gallery-filter-to',
    // L3 : portée de la recherche + disponibilité du workflow.
    'gallery-filter-q-scope', 'gallery-filter-workflow',
  ];
  for (var i = 0; i < selectIds.length; i++) {
    var el = galleryById(selectIds[i]);
    if (el) el.addEventListener('change', galleryApplyFilterChange);
  }
  var foldersBtn = galleryById('gallery-filter-folders');
  if (foldersBtn) foldersBtn.addEventListener('click', galleryOpenFoldersModal);
  var favBtn = galleryById('gallery-filter-favorite');
  if (favBtn) favBtn.addEventListener('click', galleryToggleFavoriteFilter);
  var tagsBtn = galleryById('gallery-filter-tags');
  if (tagsBtn) tagsBtn.addEventListener('click', galleryOpenTagsModal);
  var search = galleryById('gallery-search');
  if (search) {
    search.addEventListener('input', function () {
      if (gallerySearchTimer) clearTimeout(gallerySearchTimer);
      gallerySearchTimer = setTimeout(galleryApplyFilterChange, GALLERY_SEARCH_DEBOUNCE);
    });
  }
}

/* ── Filtre DOSSIERS : bouton + modale (liste + comptes) ─────────────────── */

/** Libellé d'un dossier (chaîne vide = racine). */
function galleryFolderLabel(subfolder) {
  return subfolder ? subfolder : '(sans dossier)';
}

/** URL de GET /api/media/folders (statut aligné sur la vue courante). */
function galleryFoldersUrl() {
  var base = galleryApiBase() + '/media/folders';
  return (galleryState.view === 'trash') ? (base + '?status=trashed') : base;
}

/** Récupère les sous-dossiers ({subfolder,count}) depuis le backend. */
function galleryFetchFolders() {
  return fetch(galleryFoldersUrl(), { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return Array.isArray(data.folders) ? data.folders : [];
    });
  });
}

/**
 * Rafraîchit la liste des dossiers SI la modale est ouverte (le poll appelle
 * ceci quand un changement est détecté). Silencieux et non bloquant : ne pose
 * pas de `busy`, donc l'utilisateur peut continuer à cocher/décocher pendant
 * l'aller-retour. Ne fait rien si aucune modale n'est ouverte.
 */
function galleryRefreshFoldersModalIfOpen() {
  var ctrl = galleryState.foldersModal;
  if (!ctrl || typeof ctrl.__galleryRefreshFolders !== 'function') return;
  galleryFetchFolders().then(function (rows) {
    if (galleryState.foldersModal !== ctrl) return; // modale fermée entre-temps
    ctrl.__galleryRefreshFolders(rows);
  }).catch(function () { /* silencieux : on retentera au prochain changement */ });
}

/** Met à jour le libellé du bouton selon la sélection courante. */
function galleryUpdateFoldersButton() {
  var btn = galleryById('gallery-filter-folders');
  if (!btn) return;
  var n = (galleryState.selectedFolders || []).length;
  if (n > 0) {
    btn.textContent = 'Dossiers (' + n + ')';
    btn.title = n + ' dossier(s) sélectionné(s)';
    btn.setAttribute('aria-label', 'Filtrer par dossiers : ' + n + ' sélectionné(s)');
  } else {
    btn.textContent = 'Dossiers : tous';
    btn.title = 'Tous les dossiers';
    btn.setAttribute('aria-label', 'Filtrer par dossiers : tous');
  }
  btn.classList.toggle('is-active', n > 0);
}

/** Applique une sélection de dossiers (liste) : état + bouton + RELOAD complet. */
function galleryApplyFolders(list) {
  var clean = [];
  var seen = {};
  (list || []).forEach(function (sf) {
    var v = (sf === undefined || sf === null) ? '' : String(sf);
    if (!Object.prototype.hasOwnProperty.call(seen, v)) { seen[v] = true; clean.push(v); }
  });
  clean.sort();
  galleryState.selectedFolders = clean;
  galleryUpdateFoldersButton();
  galleryPersistState();
  return galleryReload();
}

/**
 * Filtre FAVORIS (bascule simple) : n'affiche QUE les médias favoris.
 * L'état vit dans `galleryState.favoriteOnly` et se traduit par `favorite=1`
 * dans la requête ; la bascule relance la liste (reset + page 1).
 */
function galleryToggleFavoriteFilter() {
  galleryState.favoriteOnly = !galleryState.favoriteOnly;
  galleryUpdateFavoriteButton();
  galleryPersistState();
  return galleryReload();
}

/** Synchronise l'apparence du bouton « Favoris » (actif/inactif). */
function galleryUpdateFavoriteButton() {
  var btn = galleryById('gallery-filter-favorite');
  if (!btn) return;
  var on = !!galleryState.favoriteOnly;
  btn.classList.toggle('is-active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = on ? 'Afficher tous les médias' : 'Afficher uniquement les favoris';
}

/**
 * Ouvre la MODALE de sélection des dossiers (déplaçable + redimensionnable via
 * la brique holaf-modal : options `draggable`/`resizable`). La liste et les
 * comptes viennent de GET /api/media/folders (PAS des items chargés).
 */
function galleryOpenFoldersModal() {
  if (!window.HolafModal || typeof window.HolafModal.open !== 'function') {
    galleryToast('Modale indisponible (vendor/holaf).', 'error');
    return null;
  }
  if (galleryState.foldersModal) {
    try { galleryState.foldersModal.close(); } catch (e) { /* ignore */ }
    galleryState.foldersModal = null;
  }

  var selected = {};
  (galleryState.selectedFolders || []).forEach(function (sf) { selected[sf] = true; });
  var folders = [];

  var wrap = document.createElement('div');
  wrap.className = 'gallery-folders';

  var bar = document.createElement('div');
  bar.className = 'gallery-folders-bar';
  var search = document.createElement('input');
  search.type = 'search';
  search.className = 'gallery-folders-search';
  search.placeholder = 'Rechercher un dossier…';
  search.setAttribute('aria-label', 'Rechercher un dossier');
  bar.appendChild(search);
  var actions = document.createElement('div');
  actions.className = 'gallery-folders-actions';
  function mkAction(label, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'gallery-folders-action';
    b.textContent = label;
    b.addEventListener('click', fn);
    return b;
  }
  actions.appendChild(mkAction('Tout', function () { setAll(true); }));
  actions.appendChild(mkAction('Aucun', function () { setAll(false); }));
  actions.appendChild(mkAction('Inverser', function () { invertAll(); }));
  bar.appendChild(actions);
  wrap.appendChild(bar);

  var status = document.createElement('div');
  status.className = 'gallery-folders-status';
  status.setAttribute('role', 'status');
  wrap.appendChild(status);

  var list = document.createElement('div');
  list.className = 'gallery-folders-list';
  wrap.appendChild(list);

  function updateStatus() {
    var n = Object.keys(selected).length;
    status.textContent = n === 0 ? 'Tous les dossiers' : (n + ' dossier(s) sélectionné(s)');
  }

  function render() {
    while (list.firstChild) list.removeChild(list.firstChild);
    var q = (search.value || '').trim().toLowerCase();
    var shown = folders.filter(function (f) {
      return !q || galleryFolderLabel(f.subfolder).toLowerCase().indexOf(q) !== -1;
    });
    if (shown.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'gallery-folders-empty';
      empty.textContent = folders.length === 0 ? 'Aucun dossier.' : 'Aucun résultat.';
      list.appendChild(empty);
    }
    shown.forEach(function (f) {
      var row = document.createElement('label');
      row.className = 'gallery-folder-item';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'gallery-folder-check';
      cb.value = f.subfolder;
      cb.checked = !!selected[f.subfolder];
      cb.addEventListener('change', function () {
        if (cb.checked) selected[f.subfolder] = true;
        else delete selected[f.subfolder];
        updateStatus();
      });
      var name = document.createElement('span');
      name.className = 'gallery-folder-name';
      name.textContent = galleryFolderLabel(f.subfolder);
      var count = document.createElement('span');
      count.className = 'gallery-folder-count';
      count.textContent = '(' + f.count + ')';
      row.appendChild(cb);
      row.appendChild(name);
      row.appendChild(count);
      list.appendChild(row);
    });
    updateStatus();
  }

  function setAll(on) {
    folders.forEach(function (f) { if (on) selected[f.subfolder] = true; else delete selected[f.subfolder]; });
    render();
  }
  function invertAll() {
    folders.forEach(function (f) {
      if (selected[f.subfolder]) delete selected[f.subfolder];
      else selected[f.subfolder] = true;
    });
    render();
  }
  search.addEventListener('input', render);

  var ctrl = window.HolafModal.open({
    id: 'gallery-folders-modal',
    title: 'Filtrer par dossiers',
    size: 'md',
    width: 420,
    draggable: true,
    resizable: true,
    minWidth: 320,
    minHeight: 240,
    storageKey: 'gallery-folders-modal',
    content: wrap,
    buttons: [
      { text: 'Annuler', value: false, type: 'cancel' },
      {
        text: 'Appliquer', value: true, type: 'primary', autoFocus: true,
        onClick: function () { galleryApplyFolders(Object.keys(selected)); },
      },
    ],
    onClose: function () { galleryState.foldersModal = null; },
  });
  galleryState.foldersModal = ctrl;

  // Rafraîchissement LÉGER tant que la modale est ouverte : le poll pousse la
  // liste et les comptes à jour SANS fermer la modale ni réinitialiser les
  // cases déjà cochées (`render()` relit `selected`). Choix documenté : la
  // liste est aussi rechargée à CHAQUE ouverture (galleryFetchFolders ci-dessous),
  // donc un rafraîchissement pendant l'ouverture est un « plus » de confort.
  ctrl.__galleryRefreshFolders = function (rows) {
    folders = Array.isArray(rows) ? rows : [];
    render();
  };

  ctrl.setBusy(true, 'Chargement des dossiers…');
  galleryFetchFolders().then(function (rows) {
    folders = rows;
    render();
    ctrl.setBusy(false);
  }).catch(function (err) {
    folders = [];
    render();
    status.textContent = 'Erreur de chargement : ' + ((err && err.message) ? err.message : err);
    ctrl.setBusy(false);
  });
  return ctrl;
}

/* ── Filtre TAGS : bouton + modale (liste + comptes) ─────────────────────── */

/** Libellé d'un tag (jamais vide côté backend, défensif ici). */
function galleryTagLabel(tag) {
  return tag ? String(tag) : '(sans nom)';
}

/** URL de GET /api/media/tags (statut aligné sur la vue courante). */
function galleryTagsUrl() {
  var base = galleryApiBase() + '/media/tags';
  return (galleryState.view === 'trash') ? (base + '?status=trashed') : base;
}

/** Récupère les tags ({tag,count}) depuis le backend. */
function galleryFetchTags() {
  return fetch(galleryTagsUrl(), { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return Array.isArray(data.tags) ? data.tags : [];
    });
  });
}

/** Met à jour le libellé du bouton selon la sélection courante. */
function galleryUpdateTagsButton() {
  var btn = galleryById('gallery-filter-tags');
  if (!btn) return;
  var n = (galleryState.selectedTags || []).length;
  if (n > 0) {
    btn.textContent = 'Tags (' + n + ')';
    btn.title = n + ' tag(s) sélectionné(s)';
    btn.setAttribute('aria-label', 'Filtrer par tags : ' + n + ' sélectionné(s)');
  } else {
    btn.textContent = 'Tags : tous';
    btn.title = 'Tous les tags';
    btn.setAttribute('aria-label', 'Filtrer par tags : tous');
  }
  btn.classList.toggle('is-active', n > 0);
}

/** Applique une sélection de tags (liste) : état + bouton + RELOAD complet. */
function galleryApplyTags(list) {
  var clean = [];
  var seen = {};
  (list || []).forEach(function (tag) {
    var v = (tag === undefined || tag === null) ? '' : String(tag);
    var key = v.toLowerCase();
    if (v && !Object.prototype.hasOwnProperty.call(seen, key)) { seen[key] = true; clean.push(v); }
  });
  clean.sort();
  galleryState.selectedTags = clean;
  galleryUpdateTagsButton();
  galleryPersistState();
  return galleryReload();
}

/**
 * Ouvre la MODALE de filtrage par tags (déplaçable + redimensionnable via la
 * brique holaf-modal). Liste et comptes viennent de GET /api/media/tags.
 * Réutilise le markup/CSS de la modale de dossiers (.gallery-folders*).
 */
function galleryOpenTagsModal() {
  if (!window.HolafModal || typeof window.HolafModal.open !== 'function') {
    galleryToast('Modale indisponible (vendor/holaf).', 'error');
    return null;
  }
  if (galleryState.tagsModal) {
    try { galleryState.tagsModal.close(); } catch (e) { /* ignore */ }
    galleryState.tagsModal = null;
  }

  var selected = {};
  (galleryState.selectedTags || []).forEach(function (tag) { selected[tag] = true; });
  var tags = [];

  var wrap = document.createElement('div');
  wrap.className = 'gallery-folders';

  var bar = document.createElement('div');
  bar.className = 'gallery-folders-bar';
  var search = document.createElement('input');
  search.type = 'search';
  search.className = 'gallery-folders-search';
  search.placeholder = 'Rechercher un tag…';
  search.setAttribute('aria-label', 'Rechercher un tag');
  bar.appendChild(search);
  var actions = document.createElement('div');
  actions.className = 'gallery-folders-actions';
  function mkAction(label, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'gallery-folders-action';
    b.textContent = label;
    b.addEventListener('click', fn);
    return b;
  }
  actions.appendChild(mkAction('Tout', function () { setAll(true); }));
  actions.appendChild(mkAction('Aucun', function () { setAll(false); }));
  actions.appendChild(mkAction('Inverser', function () { invertAll(); }));
  bar.appendChild(actions);
  wrap.appendChild(bar);

  var status = document.createElement('div');
  status.className = 'gallery-folders-status';
  status.setAttribute('role', 'status');
  wrap.appendChild(status);

  var list = document.createElement('div');
  list.className = 'gallery-folders-list';
  wrap.appendChild(list);

  function updateStatus() {
    var n = Object.keys(selected).length;
    status.textContent = n === 0 ? 'Tous les tags' : (n + ' tag(s) sélectionné(s)');
  }

  function render() {
    while (list.firstChild) list.removeChild(list.firstChild);
    var q = (search.value || '').trim().toLowerCase();
    var shown = tags.filter(function (f) {
      return !q || galleryTagLabel(f.tag).toLowerCase().indexOf(q) !== -1;
    });
    if (shown.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'gallery-folders-empty';
      empty.textContent = tags.length === 0 ? 'Aucun tag.' : 'Aucun résultat.';
      list.appendChild(empty);
    }
    shown.forEach(function (f) {
      var row = document.createElement('label');
      row.className = 'gallery-folder-item';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'gallery-folder-check';
      cb.value = f.tag;
      cb.checked = !!selected[f.tag];
      cb.addEventListener('change', function () {
        if (cb.checked) selected[f.tag] = true;
        else delete selected[f.tag];
        updateStatus();
      });
      var name = document.createElement('span');
      name.className = 'gallery-folder-name gallery-tag-name-cell';
      name.textContent = galleryTagLabel(f.tag);
      var count = document.createElement('span');
      count.className = 'gallery-folder-count';
      count.textContent = '(' + f.count + ')';
      row.appendChild(cb);
      row.appendChild(name);
      row.appendChild(count);
      list.appendChild(row);
    });
    updateStatus();
  }

  function setAll(on) {
    tags.forEach(function (f) { if (on) selected[f.tag] = true; else delete selected[f.tag]; });
    render();
  }
  function invertAll() {
    tags.forEach(function (f) {
      if (selected[f.tag]) delete selected[f.tag];
      else selected[f.tag] = true;
    });
    render();
  }
  search.addEventListener('input', render);

  var ctrl = window.HolafModal.open({
    id: 'gallery-tags-modal',
    title: 'Filtrer par tags',
    size: 'md',
    width: 420,
    draggable: true,
    resizable: true,
    minWidth: 320,
    minHeight: 240,
    storageKey: 'gallery-tags-modal',
    content: wrap,
    buttons: [
      { text: 'Annuler', value: false, type: 'cancel' },
      {
        text: 'Appliquer', value: true, type: 'primary', autoFocus: true,
        onClick: function () { galleryApplyTags(Object.keys(selected)); },
      },
    ],
    onClose: function () { galleryState.tagsModal = null; },
  });
  galleryState.tagsModal = ctrl;

  ctrl.setBusy(true, 'Chargement des tags…');
  galleryFetchTags().then(function (rows) {
    tags = rows;
    render();
    ctrl.setBusy(false);
  }).catch(function (err) {
    tags = [];
    render();
    status.textContent = 'Erreur de chargement : ' + ((err && err.message) ? err.message : err);
    ctrl.setBusy(false);
  });
  return ctrl;
}

/* ── Facettes INLINE (colonne de gauche) : DOSSIERS + FORMATS + TAGS ET/OU ──

/**
 * URL de GET /api/media/formats (même portée de statut que /folders).
 * Symétrique de `galleryFoldersUrl`.
 */
function galleryFormatsUrl() {
  var base = galleryApiBase() + '/media/formats';
  return (galleryState.view === 'trash') ? (base + '?status=trashed') : base;
}

/** Récupère les extensions ({ext,count}) depuis le backend. */
function galleryFetchFormats() {
  return fetch(galleryFormatsUrl(), { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return Array.isArray(data.formats) ? data.formats : [];
    });
  });
}

/**
 * Rafraîchit les DEUX facettes (dossiers + formats) et re-rend les listes.
 * Silencieux et non bloquant : un échec laisse la dernière liste connue (les
 * compteurs sont un CONFORT, jamais une condition d'affichage).
 */
function galleryRefreshFacets() {
  var jobs = [
    galleryFetchFolders().then(function (rows) {
      galleryState.facets.folders = Array.isArray(rows) ? rows : [];
      galleryRenderFolderList();
    }),
    galleryFetchFormats().then(function (rows) {
      galleryState.facets.formats = Array.isArray(rows) ? rows : [];
      galleryRenderFormatList();
    }),
  ];
  for (var i = 0; i < jobs.length; i++) {
    jobs[i].catch(function () { /* silencieux : compteurs facultatifs */ });
  }
  return jobs;
}

/** Libellé d'une extension ('' = ligne ancienne sans extension). */
function galleryFormatLabel(ext) {
  var v = (ext === undefined || ext === null) ? '' : String(ext);
  v = v.replace(/^\./, '');
  return v ? v.toUpperCase() : '(sans extension)';
}

/**
 * Re-rend la LISTE INLINE des dossiers (nom + compteur, cases à cocher).
 * Aucune valeur serveur n'est interprétée comme du HTML : tout passe par
 * `textContent` (jamais `innerHTML`).
 */
function galleryRenderFolderList() {
  var host = galleryById('gallery-folder-list');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  var rows = galleryState.facets.folders || [];
  if (!rows.length) {
    var empty = document.createElement('div');
    empty.className = 'gallery-folders-empty';
    empty.textContent = 'Aucun dossier.';
    host.appendChild(empty);
    return;
  }
  var selected = {};
  (galleryState.selectedFolders || []).forEach(function (sf) { selected[sf] = true; });
  rows.forEach(function (f) {
    var sub = (f && f.subfolder !== undefined && f.subfolder !== null) ? String(f.subfolder) : '';
    var row = document.createElement('label');
    row.className = 'gallery-folder-item';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'gallery-folder-check';
    cb.value = sub;
    cb.checked = !!selected[sub];
    cb.setAttribute('data-gallery-folder', sub);
    cb.addEventListener('change', function () {
      var list = (galleryState.selectedFolders || []).slice();
      var at = list.indexOf(sub);
      if (cb.checked) { if (at === -1) list.push(sub); }
      else if (at !== -1) list.splice(at, 1);
      galleryApplyFolders(list);
    });
    var name = document.createElement('span');
    name.className = 'gallery-folder-name';
    name.textContent = galleryFolderLabel(sub);
    var count = document.createElement('span');
    count.className = 'gallery-folder-count';
    count.textContent = '(' + (Number(f && f.count) || 0) + ')';
    row.appendChild(cb);
    row.appendChild(name);
    row.appendChild(count);
    host.appendChild(row);
  });
}

/**
 * Re-rend la GRILLE DE CASES des formats (3 colonnes) + compteurs.
 * Extensions ÉCHAPPÉES : le libellé vient du serveur (`ext`).
 */
function galleryRenderFormatList() {
  var host = galleryById('gallery-format-list');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  var rows = galleryState.facets.formats || [];
  if (!rows.length) {
    var empty = document.createElement('div');
    empty.className = 'gallery-folders-empty';
    empty.textContent = 'Aucun format.';
    host.appendChild(empty);
    return;
  }
  var selected = {};
  galleryNormalizeFormats(galleryState.formats).forEach(function (e) { selected[e] = true; });
  rows.forEach(function (f) {
    var ext = galleryNormalizeFormats([String((f && f.ext) || '')])[0] || '';
    var row = document.createElement('label');
    row.className = 'gallery-format-item';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'gallery-format-check';
    cb.value = ext;
    cb.checked = !!selected[ext];
    cb.setAttribute('data-gallery-format', ext);
    cb.addEventListener('change', function () { galleryToggleFormat(ext, cb.checked); });
    var name = document.createElement('span');
    name.className = 'gallery-format-name';
    name.textContent = galleryFormatLabel(f && f.ext);
    name.title = galleryFormatLabel(f && f.ext)
      + ' — ' + (Number(f && f.count) || 0) + ' média(s)';
    row.appendChild(cb);
    row.appendChild(name);
    host.appendChild(row);
  });
}

/** Ajoute/retire une extension du filtre `?formats=` (reload complet). */
function galleryToggleFormat(ext, on) {
  var list = galleryNormalizeFormats(galleryState.formats);
  var at = list.indexOf(ext);
  if (on === undefined) on = (at === -1);
  if (on) { if (at === -1 && ext) list.push(ext); }
  else if (at !== -1) list.splice(at, 1);
  galleryState.formats = galleryNormalizeFormats(list);
  galleryPersistState();
  return galleryReload();
}

/** Vide le filtre formats (bouton « Aucun » de la grille de cases). */
function galleryFormatsClear() {
  if (!(galleryState.formats || []).length) return Promise.resolve();
  galleryState.formats = [];
  galleryRenderFormatList();
  galleryPersistState();
  return galleryReload();
}

/** Sélectionne (true) ou désélectionne (false) TOUS les dossiers listés. */
function galleryFoldersSetAll(on) {
  var list = [];
  if (on) {
    (galleryState.facets.folders || []).forEach(function (f) {
      list.push((f && f.subfolder !== undefined && f.subfolder !== null) ? String(f.subfolder) : '');
    });
  }
  return galleryApplyFolders(list);
}

/** Inverse la sélection des dossiers listés. */
function galleryFoldersInvert() {
  var selected = {};
  (galleryState.selectedFolders || []).forEach(function (sf) { selected[sf] = true; });
  var out = [];
  (galleryState.facets.folders || []).forEach(function (f) {
    var sub = (f && f.subfolder !== undefined && f.subfolder !== null) ? String(f.subfolder) : '';
    if (!selected[sub]) out.push(sub);
  });
  return galleryApplyFolders(out);
}

/**
 * Sémantique du filtre tags : `any` (OU, DÉFAUT) ⇄ `all` (ET).
 * Seul `all` est transmis au backend (`tags_mode=all`) ; le OU historique ne
 * change pas d'un octet.
 */
function gallerySetTagsMode(mode) {
  var next = galleryNormalizeTagsMode(mode);
  if (next === galleryState.tagsMode && galleryState.started) {
    galleryUpdateTagsModeToggle();
    return Promise.resolve();
  }
  galleryState.tagsMode = next;
  galleryUpdateTagsModeToggle();
  galleryPersistState();
  return galleryReload();
}

/** Reflète la sémantique ET/OU sur les deux boutons (aria-pressed + classe). */
function galleryUpdateTagsModeToggle() {
  var any = galleryById('gallery-tags-mode-any');
  var all = galleryById('gallery-tags-mode-all');
  var isAll = galleryNormalizeTagsMode(galleryState.tagsMode) === 'all';
  if (any) {
    any.classList.toggle('is-active', !isAll);
    any.setAttribute('aria-pressed', isAll ? 'false' : 'true');
  }
  if (all) {
    all.classList.toggle('is-active', isAll);
    all.setAttribute('aria-pressed', isAll ? 'true' : 'false');
  }
}

/** Réinitialise tous les filtres + tri et relance la liste. */
function galleryResetFilters() {
  var ids = ['gallery-filter-kind', 'gallery-search', 'gallery-filter-from', 'gallery-filter-to'];
  for (var i = 0; i < ids.length; i++) {
    var el = galleryById(ids[i]);
    if (el) el.value = '';
  }
  var sort = galleryById('gallery-filter-sort');
  if (sort) sort.value = 'created_at_desc';
  galleryState.sort = 'created_at_desc';
  galleryState.selectedFolders = [];
  galleryUpdateFoldersButton();
  galleryState.selectedTags = [];
  galleryUpdateTagsButton();
  galleryState.favoriteOnly = false;
  galleryUpdateFavoriteButton();
  // L3 : filtres avancés ramenés à leurs DÉFAUTS (rien n'est envoyé).
  gallerySetInputValue('gallery-filter-q-scope', 'filename');
  gallerySetInputValue('gallery-filter-workflow', '');
  galleryState.qScope = 'filename';
  galleryState.workflowFilter = '';
  galleryState.tagsMode = 'any';
  galleryUpdateTagsModeToggle();
  galleryState.formats = [];
  galleryPersistState();
  galleryReload();
}

/** Bascule vue médias ⇄ corbeille (status=trashed) et relance la liste. */
function gallerySetView(view) {
  view = (view === 'trash') ? 'trash' : 'normal';
  if (galleryState.view === view && galleryState.started) return;
  galleryState.view = view;
  galleryUpdateViewToggle();
  galleryPersistState();
  galleryReload();
}

/** Synchronise l'apparence de la bascule de vue (aria-selected + classe). */
function galleryUpdateViewToggle() {
  var trash = galleryState.view === 'trash';
  var normalBtn = galleryById('gallery-view-normal');
  var trashBtn = galleryById('gallery-view-trash');
  if (normalBtn) {
    normalBtn.setAttribute('aria-selected', trash ? 'false' : 'true');
    normalBtn.classList.toggle('is-active', !trash);
  }
  if (trashBtn) {
    trashBtn.setAttribute('aria-selected', trash ? 'true' : 'false');
    trashBtn.classList.toggle('is-active', trash);
  }
  galleryUpdateActionBar();
}

/** Vide la sélection de la grille (si la brique l'expose). */
function galleryClearSelection() {
  var g = galleryState.grid;
  if (g && g.selection && typeof g.selection.clear === 'function') {
    try { g.selection.clear(); } catch (e) { /* ignore */ }
  }
}

function gallerySelectedIds() {
  return galleryState.selectionIds.slice();
}

function gallerySelectedItems() {
  var g = galleryState.grid;
  if (g && g.selection && typeof g.selection.items === 'function') {
    try { return g.selection.items() || []; } catch (e) { /* ignore */ }
  }
  return [];
}

/** Affiche/masque un bouton de la barre d'actions. */
function galleryShowButton(id, show) {
  var el = galleryById(id);
  if (!el) return;
  el.classList.toggle('hidden', !show);
}

/**
 * Met à jour la barre d'actions contextuelle (visible dès 1 item sélectionné).
 * En vue normale : Télécharger + Supprimer (corbeille). En vue corbeille :
 * Télécharger + Restaurer + Purger.
 */
function galleryUpdateActionBar() {
  var bar = galleryById('gallery-actions');
  if (!bar) return;
  var n = galleryState.selectionIds.length;
  if (n === 0) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  var label = galleryById('gallery-actions-label');
  if (label) label.textContent = n + ' média' + (n > 1 ? 's' : '') + ' sélectionné' + (n > 1 ? 's' : '');
  var trash = galleryState.view === 'trash';
  galleryShowButton('gallery-action-delete', !trash);
  galleryShowButton('gallery-action-favorite', !trash);
  // Albums publics (phase 3) : création à partir de la sélection, hors corbeille.
  galleryShowButton('gallery-action-create-album', !trash);
  // Le tag est disponible dans les DEUX vues (une corbeille conserve ses tags).
  galleryShowButton('gallery-action-tags', true);
  galleryShowButton('gallery-action-restore', trash);
  galleryShowButton('gallery-action-purge', trash);
  // Auto-tag IA : uniquement hors corbeille (on ne tagge pas la corbeille).
  galleryShowButton('gallery-action-auto-tag', !trash);
  var presetSel = galleryById('gallery-auto-tag-preset');
  if (presetSel) presetSel.classList.toggle('hidden', trash);
  if (!trash) {
    // Presets vision mis en cache (pas de refetch à chaque clic de sélection).
    galleryEnsureVisionPresets(false).then(galleryPopulateAutoTagSelectFrom);
  }
  // Libellé du bouton favori selon l'état de la sélection (marquer/démarquer).
  var favBtn = galleryById('gallery-action-favorite');
  if (favBtn && !trash) {
    var items = gallerySelectedItems();
    var allFav = items.length > 0 && items.every(function (it) { return !!it.favorite; });
    favBtn.textContent = allFav ? '★ Retirer favori' : '★ Favori';
    favBtn.title = allFav ? 'Retirer des favoris' : 'Marquer comme favori';
  }
}

/** (Interne renderer) masque/affiche une action rapide selon le statut de l'item. */
function gallerySetActionVisibility(el, action, visible) {
  if (!el || !el._gActions) return;
  var btn = el._gActions.querySelector('[data-holaf-action="' + action + '"]');
  if (btn) btn.classList.toggle('is-hidden', !visible);
}

/** Désactive les boutons d'action pendant un appel réseau. */
function gallerySetBusy(flag) {
  galleryState.busy = !!flag;
  var buttons = document.querySelectorAll('[data-gallery-action]');
  for (var i = 0; i < buttons.length; i++) buttons[i].disabled = !!flag;
  var gridEl = galleryById('gallery-grid');
  if (gridEl) gridEl.setAttribute('aria-busy', flag ? 'true' : 'false');
}

/**
 * Appel API générique (JSON), en mémorisant le dernier appel pour les tests.
 * Rejette sur HTTP hors 2xx ou sur `{ error }`.
 */
function galleryApiRequest(method, path, body) {
  var url = galleryApiBase() + path;
  var opts = { method: method, credentials: 'same-origin' };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  galleryState.lastRequest = { method: method, url: url, body: (body === undefined ? null : body) };
  return fetch(url, opts).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || (data && data.error)) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return data || {};
    });
  });
}

/** Thème des toasts aligné sur le mode clair/sombre de la page. */
function galleryToastTheme() {
  var dark = false;
  try {
    var root = document.documentElement;
    dark = root.classList.contains('dark') || root.getAttribute('data-theme') === 'dark';
  } catch (e) { /* ignore */ }
  return dark ? 'indigo-dark' : 'indigo-light';
}

/** Toast (brique HolafToast vendue). Sans brique : no-op silencieux. */
function galleryToast(message, type, opts) {
  var t = window.HolafToast;
  if (!t || typeof t.show !== 'function') return null;
  var o = { message: message, type: type || 'info', theme: galleryToastTheme() };
  if (opts) { for (var k in opts) { if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k]; } }
  try { return t.show(o); } catch (e) { return null; }
}

/**
 * Confirmation de destructif : réutilise `showConfirm` du front (app-admin.js)
 * si présent, sinon `window.confirm` (surchargeable en test). Le callback
 * reçoit `true` uniquement si l'utilisateur confirme.
 */
function galleryConfirm(title, message, cb) {
  if (typeof showConfirm === 'function') {
    showConfirm(title, message, function (ok) { cb(!!ok); });
    return;
  }
  var res = true;
  try { res = window.confirm(title + '\n\n' + message); } catch (e) { res = true; }
  cb(!!res);
}

function gallerySkippedSuffix(skipped) {
  if (!skipped) return '';
  return ' • ' + skipped + ' ignoré' + (skipped > 1 ? 's' : '');
}

/**
 * Fenêtres CHARGÉES de la collection (offsets alignés), via l'API PUBLIQUE de
 * la brique (`isWindowLoaded`, `pageSize`). Capturé AVANT un retrait local pour
 * pouvoir réparer le bord après (cf. galleryRemoveIdsLocally).
 *
 * @returns {number[]} offsets des fenêtres complètes chargées.
 */
function galleryLoadedWindowStarts(col) {
  var out = [];
  if (!col || typeof col.isWindowLoaded !== 'function') return out;
  var ps = col.pageSize || GALLERY_PAGE_SIZE;
  var total = col.total || 0;
  for (var w = 0; w < total; w += ps) {
    if (col.isWindowLoaded(w)) out.push(w);
  }
  return out;
}

/**
 * Retire des ids de la collection LOCALE sans recharger la galerie :
 * `HolafCollection.removeByIds` (ré-ancrage des fenêtres, items conservés).
 * Retourne les fenêtres chargées AVANT le retrait : la réparation du bord
 * (galleryRepairLoadedWindows) doit être faite APRÈS la confirmation serveur,
 * sinon un refetch parti avant le DELETE renverrait encore le média supprimé
 * et le ré-insérerait localement.
 *
 * @returns {number[]|null} fenêtres chargées avant le retrait, ou null si le
 *          retrait local a échoué (id hors mémoire → l'appelant resynchronise).
 */
function galleryRemoveIdsLocally(ids) {
  var col = galleryState.collection;
  if (!col || !ids || !ids.length) return null;
  var starts = galleryLoadedWindowStarts(col);
  var removed = col.removeByIds(ids);
  if (removed === false) return null; // un id hors mémoire → ré-ancrage ambigu
  galleryMarkLocalMutation();
  return starts;
}

/**
 * RÉPARE le bord après un retrait local (cf. galleryRemoveIdsLocally).
 *
 * POURQUOI : la brique (mode 'append', scroll infini) ne redemande une fenêtre
 * que si son offset atteint la frontière `images.length`. Or un retrait décale
 * tout vers la gauche et laisse un TROU au bout de la zone chargée (le dernier
 * créneau de la dernière fenêtre n'est plus rempli) : `_rebuildLoadedRanges`
 * oublie alors cette fenêtre ET la frontière (déjà étendue au nouveau total)
 * empêche de la redemander → un média resterait en squelette.
 *
 * On redemande donc explicitement les fenêtres chargées devenues incomplètes.
 * C'est une requête de PAGE (JSON), PAS de vignettes : les items refetchés
 * portent les MÊMES ids, la grille réutilise ses cellules et les `<img>` des
 * médias restants ne sont jamais réassignés.
 */
function galleryRepairLoadedWindows(starts) {
  var col = galleryState.collection;
  if (!col || !col.total || !starts || !starts.length) return;
  for (var i = 0; i < starts.length; i++) {
    if (!col.isWindowLoaded(starts[i])) {
      try { col.ensureIndex(starts[i]); } catch (e) { /* réparation best-effort */ }
    }
  }
}

/**
 * Retire des ids de la SÉLECTION sans toucher au reste (sélection restante
 * conservée : seule la sélection des médias partis disparaît).
 */
function galleryPruneSelection(ids) {
  var remove = Array.isArray(ids) ? ids : [ids];
  var current = gallerySelectedIds();
  if (!current.length) return;
  var next = current.filter(function (id) { return remove.indexOf(id) === -1; });
  if (next.length === current.length) return;
  var g = galleryState.grid;
  if (g && g.selection && typeof g.selection.set === 'function') {
    try { g.selection.set(next); return; } catch (e) { /* ignore */ }
  }
  galleryOnSelectionChange(next, []);
}

/**
 * Après un retrait local optimiste : compteur + mise à jour de la grille SANS
 * vider les fenêtres ni recharger les vignettes.
 *
 * `relayout()` recalcule le sizer (nouveau total) et re-rend la fenêtre en
 * RÉUTILISANT les cellules existantes (identité par id) : les `<img>` des
 * médias restants ne sont ni détruits ni rechargés — seul l'éventuel nouveau
 * créneau de bord (item suivant à l'écran) apparaît. L'ancien appel
 * `render(true)` vidait TOUT le pool de cellules : chaque vignette visible
 * repassait en attente puis était rechargée (bug « la suppression décharge
 * toutes les miniatures »).
 */
function galleryAfterLocalRemoval() {
  galleryUpdateCount();
  if (galleryState.grid) galleryState.grid.relayout();
  if (galleryState.collection && galleryState.collection.total === 0) galleryShowEmpty();
}

/** Re-rend UNE cellule (item modifié sur place : bascule favori optimiste). */
function galleryRefreshItem(item) {
  var g = galleryState.grid;
  if (!g || !item || typeof g.refresh !== 'function') return;
  try { g.refresh(item.id); } catch (e) { /* ignore */ }
}

/** Le média doit-il sortir de la vue courante après ce changement de favori ? */
function galleryFavoriteFilterMismatch(isFav) {
  return !!galleryState.favoriteOnly && !isFav;
}

/**
 * Bascule le FAVORI d'UN média (POST /api/media/<id>/favorite).
 *
 * OPTIMISTE : le drapeau est inversé en mémoire puis la cellule re-rendue
 * immédiatement ; ROLLBACK = restauration de l'ancien drapeau + re-rendu si
 * l'appel échoue (comme la suppression). Ne touche NI à la sélection NI à la
 * visionneuse (l'action arrive par `data-holaf-action`). Si un filtre
 * « Favoris » est actif et que le média cesse d'être favori, un reload complet
 * le retire de la vue (la vérité serveur est rechargée).
 */
function galleryToggleFavorite(item) {
  if (!item || galleryState.busy) return Promise.resolve(false);
  var next = !item.favorite;
  var prev = !!item.favorite;
  item.favorite = next;
  galleryRefreshItem(item);
  gallerySetBusy(true);
  return galleryApiRequest('POST', '/media/' + encodeURIComponent(item.id) + '/favorite', { favorite: next })
    .then(function () {
      galleryToast(next ? 'Ajouté aux favoris.' : 'Retiré des favoris.', 'success');
      if (galleryFavoriteFilterMismatch(next)) galleryReload();
      return true;
    })
    .catch(function (err) {
      item.favorite = prev; // ROLLBACK
      galleryRefreshItem(item);
      galleryToast('Favori impossible : ' + galleryErrorMessage(err), 'error');
      return false;
    })
    .then(function (r) { gallerySetBusy(false); return r; });
}

/* ── Tags d'un média : chips du panneau d'infos ──────────────────────────── */

/**
 * Normalise une saisie de tag CÔTÉ CLIENT (miroir léger de `_normalize_tag`
 * backend) : trim + espaces multiples réduits, borne 1..50. Le backend RESTE
 * l'autorité (un tag refusé par le serveur produit un toast d'erreur).
 *
 * @returns {string} le tag normalisé, ou '' si invalide.
 */
function galleryNormalizeTagInput(raw) {
  if (raw === undefined || raw === null) return '';
  var tag = String(raw).replace(/\s+/g, ' ').trim();
  if (!tag || tag.length > GALLERY_TAG_MAX_LEN) return '';
  // Caractères manifestement interdits (la virgule est le séparateur du filtre).
  if (/[,;<>"\\\x00-\x1f]/.test(tag)) return '';
  return tag;
}

/**
 * Branche les ÉVÉNEMENTS des chips de tags du panneau d'infos par DÉLÉGATION
 * sur la racine de la brique (survit aux re-rendus internes de l'infoPane) :
 *   - clic sur `.gallery-tag-remove` → retrait du tag ;
 *   - Entrée dans `.gallery-tag-input` → ajout du tag.
 * L'item courant est lu via `pane.current()` (jamais capturé dans une closure
 * obsolète). Idempotent (marqueur `_gTagsBound`).
 */
function galleryBindInfoPaneEvents() {
  var pane = galleryState.infoPane;
  if (!pane || typeof pane.element !== 'function') return;
  var root = pane.element();
  if (!root || root._gTagsBound) return;
  root._gTagsBound = true;
  root.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || typeof t.closest !== 'function') return;
    var btn = t.closest('[data-gallery-tag-remove]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    var item = pane.current();
    if (item) galleryRemoveTag(item, btn.getAttribute('data-gallery-tag-remove'));
  });
  root.addEventListener('keydown', function (e) {
    var t = e.target;
    if (!t || !t.classList || !t.classList.contains('gallery-tag-input')) return;
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var item = pane.current();
    if (item) galleryAddTag(item, t.value);
  });
}

/** Un filtre TAGS est-il actif ? (une édition de tags doit rafraîchir la vue). */
function galleryTagsFilterMismatch() {
  return (galleryState.selectedTags || []).length > 0;
}

/**
 * Applique un ajout/retrait de tags sur UN média (POST /api/media/<id>/tags).
 * Met à jour l'item EN MÉMOIRE (liste) et rafraîchit le panneau d'infos à
 * partir de la réponse serveur. Si un filtre tags est actif, recharge la vue.
 * Non optimiste (la vérité serveur est reflétée) ; verrouille pendant l'appel.
 */
function galleryApplyItemTags(item, add, remove) {
  add = add || [];
  remove = remove || [];
  if (!item || galleryState.busy) return Promise.resolve(false);
  if (!add.length && !remove.length) return Promise.resolve(false);
  galleryState.lastTagsRequest = { id: item.id, add: add.slice(), remove: remove.slice() };
  gallerySetBusy(true);
  return galleryApiRequest('POST', '/media/' + encodeURIComponent(item.id) + '/tags', {
      add: add, remove: remove,
    })
    .then(function (data) {
      item.tags = Array.isArray(data.tags) ? data.tags : [];
      item.tags_detail = Array.isArray(data.tags_detail) ? data.tags_detail : [];
      var pane = galleryState.infoPane;
      if (pane && typeof pane.show === 'function' && pane.current() && pane.current().id === item.id) {
        pane.show(item);
      }
      var parts = [];
      if (add.length) parts.push(add.length + ' tag' + (add.length > 1 ? 's' : '') + ' ajouté' + (add.length > 1 ? 's' : ''));
      if (remove.length) parts.push(remove.length + ' tag' + (remove.length > 1 ? 's' : '') + ' retiré' + (remove.length > 1 ? 's' : ''));
      galleryToast(parts.join(', ') + '.', 'success');
      if (galleryTagsFilterMismatch()) galleryReload();
      return true;
    })
    .catch(function (err) {
      galleryToast('Tags impossibles : ' + galleryErrorMessage(err), 'error');
      return false;
    })
    .then(function (r) { gallerySetBusy(false); return r; });
}

/** Retire UN tag d'un média (croix sur la chip). */
function galleryRemoveTag(item, tag) {
  if (!tag) return Promise.resolve(false);
  return galleryApplyItemTags(item, [], [tag]);
}

/** Ajoute UN tag à un média (champ + Entrée). */
function galleryAddTag(item, raw) {
  var tag = galleryNormalizeTagInput(raw);
  if (!tag) {
    galleryToast('Tag invalide (1..' + GALLERY_TAG_MAX_LEN + ' caractères, sans virgule).', 'error');
    return Promise.resolve(false);
  }
  return galleryApplyItemTags(item, [tag], []);
}

/* ── Suppression / restauration / purge d'un item ────────────────────────── */

/**
 * Envoie UN média à la corbeille (DELETE /api/media/<id>).
 *
 * OPTIMISTE : l'item est retiré de la collection AVANT la réponse (retrait
 * local via la brique, fenêtres ré-ancrées et réparées, AUCUN rechargement des
 * vignettes des autres médias), puis ROLLBACK = reload complet si l'appel
 * échoue. La sélection des AUTRES médias est conservée (seul l'id supprimé en
 * sort). Pas de confirmation : l'action est RÉVERSIBLE (corbeille).
 */
function galleryDeleteItem(item) {
  if (!item || galleryState.busy) return Promise.resolve(false);
  var id = item.id;
  gallerySetBusy(true);
  // Le re-rendu du retrait local ne doit pas partir chercher de PAGE (cf.
  // galleryOnVisibleRange) : une page partie avant que le serveur n'ait traité
  // ce DELETE contiendrait encore le média supprimé et son ancien total.
  galleryState.removalPending = true;
  var starts = galleryRemoveIdsLocally([id]);
  var optimistic = (starts !== null);
  if (optimistic) galleryAfterLocalRemoval();

  return galleryApiRequest('DELETE', '/media/' + encodeURIComponent(id))
    .then(function () {
      galleryState.removalPending = false; // DELETE confirmé : les pages sont fiables
      galleryToast('Média envoyé à la corbeille.', 'success');
      if (!optimistic) galleryReload(); // retrait local impossible → on resynchronise
      else {
        galleryPruneSelection([id]);
        // Réparation du bord UNIQUEMENT après confirmation serveur (un
        // refetch parti avant le DELETE renverrait encore le média).
        galleryRepairLoadedWindows(starts);
      }
      return true;
    })
    .catch(function (err) {
      galleryState.removalPending = false; // échec : le rollback recharge la vérité
      if (optimistic) galleryReload(); // ROLLBACK : on recharge la vérité serveur
      galleryToast('Suppression impossible : ' + galleryErrorMessage(err), 'error');
      return false;
    })
    .then(function (r) { gallerySetBusy(false); return r; });
}

/** Restaure UN média corbeillé (POST /api/media/<id>/restore). */
function galleryRestoreItem(item) {
  if (!item || galleryState.busy) return Promise.resolve(false);
  var id = item.id;
  gallerySetBusy(true);
  return galleryApiRequest('POST', '/media/' + encodeURIComponent(id) + '/restore')
    .then(function () {
      galleryToast('Média restauré.', 'success');
      galleryReload();
      return true;
    })
    .catch(function (err) {
      galleryToast('Restauration impossible : ' + galleryErrorMessage(err), 'error');
      return false;
    })
    .then(function (r) { gallerySetBusy(false); return r; });
}

/**
 * Purge DÉFINITIVEMENT UN média (DELETE /api/media/<id>/purge) — confirmation.
 * @param {object} item média visé.
 * @param {string} [warningText] avertissement albums publics ajouté au message
 *   (calculé par app-albums.js : « figure dans N album(s) public(s) »).
 */
function galleryPurgeItem(item, warningText) {
  if (!item || galleryState.busy) return Promise.resolve(false);
  var id = item.id;
  var name = item.filename || ('média #' + id);
  var message = 'Supprimer définitivement « ' + name + ' » ? Cette action est IRRÉVERSIBLE.';
  if (warningText) message += '\n\n' + warningText;
  return new Promise(function (resolve) {
    galleryConfirm('Supprimer définitivement', message,
      function (ok) {
        if (!ok) { resolve(false); return; }
        gallerySetBusy(true);
        galleryApiRequest('DELETE', '/media/' + encodeURIComponent(id) + '/purge')
          .then(function () {
            galleryToast('Média supprimé définitivement.', 'success');
            galleryReload();
            resolve(true);
          })
          .catch(function (err) {
            galleryToast('Purge impossible : ' + galleryErrorMessage(err), 'error');
            resolve(false);
          })
          .then(function () { gallerySetBusy(false); });
      });
  });
}

/* ── Actions groupées ────────────────────────────────────────────────────── */

/**
 * Action groupée : POST /api/media/<op> { ids } → récap { n, skipped }.
 * `opts.message(n, skipped)` construit le libellé du toast ; `opts.after(n,
 * skipped, data)` rafraîchit la liste (data = récap BRUT, ex. `skipped` en
 * ids pour un retrait local incrémental). Toute erreur réseau est toastée et
 * la liste n'est PAS patchée (les actions groupées rechargent, elles ne sont
 * pas optimistes — sauf la corbeille groupée, qui retire localement).
 */
function galleryBulkRequest(method, path, ids, opts) {
  opts = opts || {};
  if (!ids || !ids.length || galleryState.busy) return Promise.resolve(false);
  gallerySetBusy(true);
  var payload = { ids: ids };
  if (opts.body && typeof opts.body === 'object') {
    for (var k in opts.body) {
      if (Object.prototype.hasOwnProperty.call(opts.body, k)) payload[k] = opts.body[k];
    }
  }
  return galleryApiRequest(method, path, payload)
    .then(function (data) {
      var n = (data.trashed !== undefined) ? data.trashed
        : (data.restored !== undefined) ? data.restored
        : (data.updated !== undefined) ? data.updated
        : (data.purged !== undefined) ? data.purged : 0;
      var skipped = Array.isArray(data.skipped) ? data.skipped.length : 0;
      var msg = (typeof opts.message === 'function') ? opts.message(n, skipped)
        : (n + ' média' + (n > 1 ? 's' : '') + ' traité' + (n > 1 ? 's' : ''));
      galleryToast(msg, skipped ? 'warning' : 'success');
      if (typeof opts.after === 'function') opts.after(n, skipped, data);
      // Une MUTATION change les compteurs des facettes (dossiers / formats).
      galleryRefreshFacets();
      return true;
    })
    .catch(function (err) {
      galleryToast((opts.errorLabel || 'Opération') + ' impossible : ' + galleryErrorMessage(err), 'error');
      return false;
    })
    .then(function (r) { gallerySetBusy(false); return r; });
}

/**
 * Favori GROUPÉ : POST /api/media/favorite { ids, favorite } → récap updated.
 * Cible calculée sur la sélection : si TOUS les sélectionnés sont déjà favoris
 * → on démarque ; sinon on marque (bouton unique marquer/démarquer).
 */
function galleryBulkFavorite() {
  var ids = gallerySelectedIds();
  if (!ids.length) return Promise.resolve(false);
  var items = gallerySelectedItems();
  var allFav = items.length > 0 && items.every(function (it) { return !!it.favorite; });
  var target = !allFav;
  return galleryBulkRequest('POST', '/media/favorite', ids, {
    body: { favorite: target },
    errorLabel: target ? 'Ajout aux favoris' : 'Retrait des favoris',
    message: function (done, s) {
      return done + ' média' + (done > 1 ? 's' : '') + ' '
        + (target ? 'ajouté' : 'retiré') + (done > 1 ? 's' : '') + ' '
        + (target ? 'aux favoris' : 'des favoris') + gallerySkippedSuffix(s);
    },
    after: function () { galleryReload(); },
  });
}

/**
 * Tags GROUPÉS : ouvre une petite modale (tag à ajouter/retirer) puis
 * POST /api/media/tags ``{ids, add|remove:[tag]}`` → récap ``{updated, skipped}``.
 * Utile dès maintenant et INDISPENSABLE pour l'auto-tagging IA à venir
 * (poser un lot de tags sur une sélection).
 */
function galleryBulkTags() {
  var ids = gallerySelectedIds();
  if (!ids.length) return Promise.resolve(false);
  if (!window.HolafModal || typeof window.HolafModal.open !== 'function') {
    galleryToast('Modale indisponible (vendor/holaf).', 'error');
    return Promise.resolve(false);
  }

  var wrap = document.createElement('div');
  wrap.className = 'gallery-tags-action';
  var hint = document.createElement('p');
  hint.className = 'gallery-tags-action-hint';
  hint.textContent = 'Appliquer un tag aux ' + ids.length + ' média'
    + (ids.length > 1 ? 's' : '') + ' sélectionné' + (ids.length > 1 ? 's' : '') + ' :';
  wrap.appendChild(hint);
  var input = document.createElement('input');
  input.type = 'text';
  input.className = 'gallery-tags-action-input';
  input.maxLength = GALLERY_TAG_MAX_LEN;
  input.placeholder = 'Nom du tag…';
  input.setAttribute('aria-label', 'Nom du tag à appliquer');
  wrap.appendChild(input);

  function run(mode) {
    var tag = galleryNormalizeTagInput(input.value);
    if (!tag) {
      galleryToast('Tag invalide (1..' + GALLERY_TAG_MAX_LEN + ' caractères, sans virgule).', 'error');
      return false; // garde la modale ouverte pour corriger
    }
    var removing = (mode === 'remove');
    galleryBulkRequest('POST', '/media/tags', ids, {
      body: removing ? { remove: [tag] } : { add: [tag] },
      errorLabel: removing ? 'Retrait du tag' : 'Ajout du tag',
      message: function (n, s) {
        return n + ' média' + (n > 1 ? 's' : '') + ' « ' + tag + ' » '
          + (removing ? 'retiré' : 'ajouté') + (n > 1 ? 's' : '') + gallerySkippedSuffix(s);
      },
      after: function () { galleryReload(); },
    });
    return true;
  }

  var ctrl = window.HolafModal.open({
    id: 'gallery-tags-action-modal',
    title: 'Tag des médias sélectionnés',
    size: 'sm',
    width: 380,
    draggable: true,
    resizable: true,
    minWidth: 300,
    minHeight: 170,
    storageKey: 'gallery-tags-action-modal',
    content: wrap,
    buttons: [
      { text: 'Annuler', value: false, type: 'cancel' },
      { text: 'Retirer', value: 'remove', onClick: function () { return run('remove'); } },
      { text: 'Ajouter', value: 'add', type: 'primary', autoFocus: true, onClick: function () { return run('add'); } },
    ],
  });
  // Le champ est l'action principale : on lui donne le focus d'entrée.
  setTimeout(function () { try { input.focus(); } catch (e) { /* ignore */ } }, 0);
  return Promise.resolve(ctrl);
}

/* ── Auto-tagging IA (vision) ────────────────────────────────────────────── */

/**
 * Presets marqués « compatible vision » (champ `supports_vision`). On ne
 * propose QUE ceux-là : un preset classique n'accepte pas d'image.
 */
function galleryVisionPresets(presets) {
  return (presets || []).filter(function (p) { return !!(p && p.supports_vision); });
}

/** GET /api/presets → liste brute (rejette si indisponible). */
function galleryFetchPresets() {
  return fetch(galleryApiBase() + '/presets', { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !Array.isArray(data)) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return data;
    });
  });
}

/**
 * Presets vision disponibles (cache de session). `force` refait l'appel (ex.
 * l'utilisateur vient d'activer « compatible vision » dans Paramètres).
 */
function galleryEnsureVisionPresets(force) {
  if (!force && galleryState.visionPresets) return Promise.resolve(galleryState.visionPresets);
  return galleryFetchPresets().then(function (presets) {
    galleryState.visionPresets = galleryVisionPresets(presets);
    return galleryState.visionPresets;
  }).catch(function () {
    if (!galleryState.visionPresets) galleryState.visionPresets = [];
    return galleryState.visionPresets;
  });
}

/** Remplit le sélecteur de preset vision (défaut = premier ; conserve le choix). */
function galleryPopulateAutoTagSelectFrom(vision) {
  var sel = galleryById('gallery-auto-tag-preset');
  if (!sel) return;
  vision = vision || [];
  var prev = sel.value;
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  vision.forEach(function (p) {
    var opt = document.createElement('option');
    opt.value = String(p.id);
    opt.textContent = p.name || ('Preset ' + p.id);
    sel.appendChild(opt);
  });
  if (!vision.length) {
    var emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'Aucun preset vision';
    sel.appendChild(emptyOpt);
  }
  var hasPrev = vision.some(function (p) { return String(p.id) === prev; });
  sel.value = hasPrev ? prev : (vision.length ? String(vision[0].id) : '');
}

/** Affiche la progression « n/total » pendant/après la boucle d'auto-tag. */
function galleryUpdateAutoTagProgress(done, total, finished) {
  var el = galleryById('gallery-autotag-progress');
  if (!el) return;
  if (!total) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.classList.remove('hidden');
  el.textContent = finished
    ? 'Auto-tag : ' + done + '/' + total + ' traité' + (done > 1 ? 's' : '')
    : 'Auto-tag en cours… ' + done + '/' + total;
}

/** Bascule l'état « exécution auto-tag » (bouton Annuler + verrou du sélecteur). */
function gallerySetAutoTagRunning(on) {
  var cancel = galleryById('gallery-action-autotag-cancel');
  if (cancel) cancel.classList.toggle('hidden', !on);
  var btn = galleryById('gallery-action-auto-tag');
  if (btn) btn.disabled = !!on;
  var sel = galleryById('gallery-auto-tag-preset');
  if (sel) sel.disabled = !!on;
}

/** Demande l'annulation : la boucle s'arrête entre deux médias. */
function galleryCancelAutoTag() {
  galleryState.autoTagCancel = true;
}

/**
 * Boucle d'auto-tag sur la SÉLECTION : UN appel par média
 * (POST /api/media/<id>/auto-tag {preset_id}) → progression + ANNULATION.
 * Récap final (toast) distinguant succès / ignorés / erreurs, puis reload.
 */
function galleryRunAutoTag(ids, presetId) {
  if (!ids || !ids.length || galleryState.busy) return Promise.resolve(false);
  var total = ids.length;
  var done = 0, tagged = 0, skipped = 0, errors = 0, addedTags = 0;
  galleryState.autoTagCancel = false;
  galleryState.lastAutoTagRequest = { ids: ids.slice(), preset_id: presetId };
  gallerySetAutoTagRunning(true);
  gallerySetBusy(true);
  galleryUpdateAutoTagProgress(0, total);
  return new Promise(function (resolve) {
    function finish(cancelled) {
      galleryState.autoTagCancel = false;
      gallerySetAutoTagRunning(false);
      gallerySetBusy(false);
      galleryUpdateAutoTagProgress(done, total, true);
      var msg = tagged + ' média' + (tagged > 1 ? 's' : '') + ' auto-taggé' + (tagged > 1 ? 's' : '')
        + ' (' + addedTags + ' tag' + (addedTags > 1 ? 's' : '') + ')';
      if (skipped) msg += ' • ' + skipped + ' ignoré' + (skipped > 1 ? 's' : '');
      if (errors) msg += ' • ' + errors + ' erreur' + (errors > 1 ? 's' : '');
      if (cancelled) msg += ' • annulé';
      galleryToast(msg, errors ? 'warning' : 'success');
      galleryReload();
      resolve(true);
    }
    function step() {
      if (galleryState.autoTagCancel) { finish(true); return; }
      if (done >= total) { finish(false); return; }
      var id = ids[done];
      galleryApiRequest('POST', '/media/' + encodeURIComponent(id) + '/auto-tag', { preset_id: presetId })
        .then(function (data) {
          var at = (data && data.auto_tag) || {};
          if (at.status === 'tagged') { tagged++; addedTags += (at.added || 0); }
          else { skipped++; }
        })
        .catch(function () { errors++; })
        .then(function () {
          done++;
          galleryUpdateAutoTagProgress(done, total);
          step();
        });
    }
    step();
  });
}

/**
 * Action « 🤖 Auto-tag (IA) » : cible la sélection avec le preset vision choisi.
 * Les presets sont RECHARGÉS à chaque clic (l'utilisateur peut avoir activé/
 * retiré « compatible vision » dans Paramètres entre-temps). Sans preset vision
 * configuré → message actionnable (aucun appel).
 */
function galleryBulkAutoTag() {
  var ids = gallerySelectedIds();
  if (!ids.length) return Promise.resolve(false);
  return galleryEnsureVisionPresets(true).then(function (vision) {
    galleryPopulateAutoTagSelectFrom(vision);
    var sel = galleryById('gallery-auto-tag-preset');
    if (!vision.length || !sel || !sel.value) {
      galleryToast('Aucun preset compatible vision. Coche « Compatible vision » sur un preset dans Paramètres > Provider LLM.', 'warning');
      return false;
    }
    return galleryRunAutoTag(ids, parseInt(sel.value, 10));
  });
}

/**
 * Après une suppression GROUPÉE réussie : retrait INCRÉMENTAL des ids
 * réellement traités (le récap backend liste les `skipped`), sans recharger la
 * liste ni les vignettes. Les médias IGNORÉS restent en place et gardent leur
 * sélection. Fallback : reload complet si la brique ne peut pas ré-ancrer
 * (retrait local refusé → on resynchronise la vérité serveur).
 */
function galleryBulkAfterDelete(ids, data) {
  var skipped = (data && Array.isArray(data.skipped)) ? data.skipped : [];
  var done = [];
  for (var i = 0; i < ids.length; i++) {
    if (skipped.indexOf(ids[i]) === -1) done.push(ids[i]);
  }
  if (!done.length) return; // tout a été ignoré : rien à retirer localement
  var starts = galleryRemoveIdsLocally(done);
  if (starts === null) { galleryReload(); return; }
  galleryPruneSelection(done);
  galleryAfterLocalRemoval();
  galleryRepairLoadedWindows(starts); // confirmation serveur déjà acquise ici
}

/** Suppression groupée (corbeille) : POST /api/media/delete { ids }. */
function galleryBulkDelete() {
  var ids = gallerySelectedIds();
  if (!ids.length) return Promise.resolve(false);
  var label = ids.length + ' média' + (ids.length > 1 ? 's' : '');
  return new Promise(function (resolve) {
    galleryConfirm('Mettre à la corbeille', 'Mettre ' + label + ' à la corbeille ?', function (ok) {
      if (!ok) { resolve(false); return; }
      resolve(galleryBulkRequest('POST', '/media/delete', ids, {
        errorLabel: 'Suppression',
        message: function (n, s) { return n + ' média' + (n > 1 ? 's' : '') + ' mis à la corbeille' + gallerySkippedSuffix(s); },
        after: function (n, s, data) { galleryBulkAfterDelete(ids, data); },
      }));
    });
  });
}

/** Restauration groupée : POST /api/media/restore { ids } (pas de confirmation). */
function galleryBulkRestore() {
  var ids = gallerySelectedIds();
  return galleryBulkRequest('POST', '/media/restore', ids, {
    errorLabel: 'Restauration',
    message: function (n, s) { return n + ' média' + (n > 1 ? 's' : '') + ' restauré' + (n > 1 ? 's' : '') + gallerySkippedSuffix(s); },
    after: function () { galleryReload(); },
  });
}

/**
 * Purge groupée : POST /api/media/purge { ids } — confirmation explicite.
 * @param {string} [warningText] avertissement albums publics ajouté au message.
 */
function galleryBulkPurge(warningText) {
  var ids = gallerySelectedIds();
  if (!ids.length) return Promise.resolve(false);
  var label = ids.length + ' média' + (ids.length > 1 ? 's' : '');
  var message = 'Supprimer définitivement ' + label + ' ? Cette action est IRRÉVERSIBLE.';
  if (warningText) message += '\n\n' + warningText;
  return new Promise(function (resolve) {
    galleryConfirm('Supprimer définitivement',
      message,
      function (ok) {
        if (!ok) { resolve(false); return; }
        resolve(galleryBulkRequest('POST', '/media/purge', ids, {
          errorLabel: 'Purge',
          message: function (n, s) { return n + ' média' + (n > 1 ? 's' : '') + ' supprimé' + (n > 1 ? 's' : '') + ' définitivement' + gallerySkippedSuffix(s); },
          after: function () { galleryReload(); },
        }));
      });
  });
}

/* ── Export : format de fichier + qualité (préférences LOCALES) ──────────── */

/**
 * Normalise un format d'export : `''` (= original, défaut) ou un format
 * supporté. PUR (testable sans DOM) : toute valeur inconnue retombe sur
 * `''`, jamais sur un format que le backend refuserait.
 * @param {*} fmt valeur brute (localStorage, <select>, paramètre)
 * @returns {string} '' | 'png' | 'jpg' | 'webp' | 'tiff'
 */
function galleryNormalizeExportFormat(fmt) {
  if (fmt === undefined || fmt === null) return '';
  var v = String(fmt).trim().toLowerCase();
  return (GALLERY_EXPORT_FORMATS.indexOf(v) === -1) ? '' : v;
}

/**
 * Normalise une qualité d'export (entier borné). PUR.
 * Valeur absente / non numérique → défaut (90) ; hors bornes → borne.
 */
function galleryNormalizeExportQuality(q) {
  var n = parseInt(q, 10);
  if (!isFinite(n)) return GALLERY_EXPORT_QUALITY_DEFAULT;
  return Math.max(GALLERY_EXPORT_QUALITY_MIN, Math.min(GALLERY_EXPORT_QUALITY_MAX, n));
}

/** Le format accepte-t-il une qualité ? PUR (`jpg`/`webp` seulement : PNG et
 * TIFF sont sans perte). */
function galleryExportUsesQuality(fmt) {
  return GALLERY_EXPORT_QUALITY_FORMATS.indexOf(galleryNormalizeExportFormat(fmt)) !== -1;
}

/** Libellé affiché d'un format (`''` = original). PUR, liste fermée. */
function galleryExportFormatLabel(fmt) {
  var v = galleryNormalizeExportFormat(fmt);
  return v ? (GALLERY_EXPORT_FORMAT_LABELS[v] || v.toUpperCase()) : 'original';
}

/**
 * Le format choisi s'applique-t-il à CE média ? PUR.
 *
 * L'export avec conversion concerne les IMAGES uniquement : le backend répond
 * 400 pour une vidéo/un audio (aucune enveloppe de transcodage dans ce dépôt).
 * Le front ne demande donc JAMAIS un format image pour un autre type — il
 * télécharge l'original, comme avant.
 */
function galleryExportAppliesTo(item, fmt) {
  return !!item && item.kind === 'image' && galleryNormalizeExportFormat(fmt) !== '';
}

/** Format d'export mémorisé (localStorage), replié sur le DÉFAUT (original). */
function galleryReadExportFormat() {
  var saved = '';
  try { saved = localStorage.getItem(GALLERY_EXPORT_FORMAT_KEY) || ''; } catch (e) { saved = ''; }
  return galleryNormalizeExportFormat(saved);
}

/** Qualité d'export mémorisée (localStorage), repliée sur le DÉFAUT (90). */
function galleryReadExportQuality() {
  var saved = '';
  try { saved = localStorage.getItem(GALLERY_EXPORT_QUALITY_KEY) || ''; } catch (e) { saved = ''; }
  return galleryNormalizeExportQuality(saved);
}

/**
 * Reflète l'état d'export sur le DOM de la MODALE (radios, qualité, case
 * métadonnées, libellés). Aucun réseau.
 *
 * SANS modale ouverte, les `galleryById` renvoient `null` : la fonction est un
 * no-op silencieux — l'ÉTAT reste la seule vérité et la modale s'y aligne à
 * l'ouverture. Tous les textes écrits ici viennent de LISTES FERMÉES locales ou
 * des capacités serveur, toujours via `textContent` (aucun HTML injecté).
 */
function galleryRenderExportControls() {
  var fmt = galleryNormalizeExportFormat(galleryState.exportFormat);

  // 1) RADIOS de format : celles de la modale OUVERTE (le <template> n'est pas
  // dans le document → aucun doublon d'id, aucun radio fantôme coché).
  var radios = galleryExportFormatRadios();
  for (var r = 0; r < radios.length; r++) {
    radios[r].checked = (String(radios[r].value) === fmt);
  }

  // 2) QUALITÉ : le slider reste VISIBLE mais DÉSACTIVÉ quand le format est
  // sans perte (PNG, TIFF) ou « original » — avec la mention explicite.
  var usesQuality = galleryExportUsesQuality(fmt);
  var group = galleryById('gallery-export-quality-group');
  if (group) group.classList.toggle('gallery-export-quality--disabled', !usesQuality);
  var slider = galleryById('gallery-export-quality');
  if (slider) {
    slider.min = String(GALLERY_EXPORT_QUALITY_MIN);
    slider.max = String(GALLERY_EXPORT_QUALITY_MAX);
    slider.step = String(GALLERY_EXPORT_QUALITY_STEP);
    if (slider.value !== String(galleryState.exportQuality)) {
      slider.value = String(galleryState.exportQuality);
    }
    slider.disabled = !usesQuality;
    slider.title = usesQuality
      ? ('Qualité ' + GALLERY_EXPORT_QUALITY_MIN + '–' + GALLERY_EXPORT_QUALITY_MAX
         + ' (pas de ' + GALLERY_EXPORT_QUALITY_STEP + ') pour JPG et WEBP')
      : 'Sans perte : la qualité ne s\'applique pas';
  }
  var valueEl = galleryById('gallery-export-quality-value');
  if (valueEl) valueEl.textContent = String(galleryState.exportQuality);
  var note = galleryById('gallery-export-quality-note');
  if (note) {
    note.textContent = usesQuality
      ? ('Compression ' + GALLERY_EXPORT_QUALITY_MIN + '–' + GALLERY_EXPORT_QUALITY_MAX
         + ' (pas de ' + GALLERY_EXPORT_QUALITY_STEP + ').')
      : (fmt === 'png' || fmt === 'tiff'
        ? ('Sans perte : aucun réglage de qualité pour ' + galleryExportFormatLabel(fmt) + '.')
        : 'Aucune conversion : le fichier d\'origine est servi tel quel.');
  }

  // 3) MÉTADONNÉES : activée UNIQUEMENT si le format appartient à
  // `capabilities.metadata.formats` (aujourd'hui PNG). Jamais de refus APRÈS
  // clic : la case est désactivée ET expliquée avant.
  var caps = galleryState.exportCapabilities;
  var metaOk = galleryExportSupportsMetadata(fmt, caps);
  var metaBox = galleryById('gallery-export-metadata');
  if (metaBox) {
    metaBox.disabled = !metaOk;
    metaBox.checked = metaOk ? !!galleryState.exportIncludeMetadata : false;
  }
  // Un format qui n'embarque PAS les métadonnées REMET la demande à zéro : on
  // ne garde jamais une intention invisible qui se réactiverait en silence au
  // retour sur PNG (l'utilisateur verrait une case cochée qu'il n'a pas cochée).
  if (!metaOk) galleryState.exportIncludeMetadata = false;
  galleryState.exportMetadataSupported = metaOk;
  var metaHint = galleryById('gallery-export-metadata-hint');
  if (metaHint) {
    if (!caps) {
      metaHint.textContent = 'Capacités d\'export indisponibles pour le moment.';
    } else if (metaOk) {
      var fields = (caps.metadata && Array.isArray(caps.metadata.fields))
        ? caps.metadata.fields.join(', ') : 'parameters, prompt, workflow';
      metaHint.textContent = 'Chunks texte embarqués dans le ' + galleryExportFormatLabel(fmt)
        + ' (' + fields + ') — aucun fichier annexe (sidecar).';
    } else {
      var only = (caps.metadata && Array.isArray(caps.metadata.formats))
        ? caps.metadata.formats.map(function (f) { return galleryExportFormatLabel(f); }).join(', ')
        : 'PNG';
      metaHint.textContent = 'Disponible en ' + only
        + ' seulement : ' + galleryExportFormatLabel(fmt)
        + ' n\'a pas d\'emplacement texte libre équivalent.';
    }
  }

  // 4) Résumé honnête du format + rappel de la file.
  var hint = galleryById('gallery-export-hint');
  if (hint) {
    hint.textContent = !fmt
      ? 'Fichiers téléchargés tels quels (aucune conversion).'
      : ('Images reconverties en ' + galleryExportFormatLabel(fmt)
         + (usesQuality ? ' (qualité ' + galleryState.exportQuality + ')' : '')
         + ' ; vidéos et audio téléchargés dans leur format d\'origine.');
  }
  galleryUpdateExportQueueHint();

  // Le bouton d'export GROUPÉ annonce le format appliqué (une seule source de
  // vérité : l'état, pas le libellé d'un contrôle).
  var bulkBtn = galleryById('gallery-action-download');
  if (bulkBtn) {
    bulkBtn.textContent = '\u2913 Télécharger' + (fmt ? ' en ' + galleryExportFormatLabel(fmt) : '');
    bulkBtn.title = fmt
      ? ('Télécharger la sélection (images converties en ' + galleryExportFormatLabel(fmt)
         + ', autres types dans leur format d\'origine)')
      : 'Télécharger les originaux sélectionnés';
  }
}

/**
 * Remplace le `<select id="gallery-export-format">` du MODÈLE par un groupe de
 * RADIOS construit à partir de ses `<option>` (mêmes valeurs, même ordre, mêmes
 * libellés), puis retire le select du contenu cloné.
 *
 * Pourquoi cette indirection : le vocabulaire d'export doit être déclaré UNE
 * SEULE FOIS dans le HTML — c'est cette déclaration que le test INTER-HÔTES du
 * backend (`test_export_format_parity_cross_host.py`) compare à
 * `EXPORT_IMAGE_FORMATS`. La modale, elle, présente des radios (lisibilité et
 * accord avec le pack ComfyUI). Aucun contrôle mort : le select n'est jamais
 * affiché, il sert de MODÈLE puis disparaît.
 *
 * @param {Element} wrap racine du contenu cloné
 * @returns {number} nombre de radios créées (0 si le modèle est absent)
 */
function galleryBuildExportFormatRadios(wrap) {
  if (!wrap || typeof wrap.querySelector !== 'function') return 0;
  var select = wrap.querySelector('#gallery-export-format');
  var host = wrap.querySelector('#gallery-export-format-radios');
  if (!select || !host) return 0;
  var options = select.options || [];
  var built = 0;
  for (var i = 0; i < options.length; i++) {
    var opt = options[i];
    var label = document.createElement('label');
    label.className = 'gallery-export-choice';
    var radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'gallery-export-format';
    radio.value = opt.value;
    if (opt.value === '' && built === 0) radio.checked = true;
    label.appendChild(radio);
    var span = document.createElement('span');
    span.textContent = opt.textContent; // libellé du HTML, jamais du serveur
    label.appendChild(span);
    host.appendChild(label);
    built++;
  }
  if (select.parentNode) select.parentNode.removeChild(select);
  return built;
}

/** Radios de format présentes DANS LE DOCUMENT (aucune si la modale est fermée). */
function galleryExportFormatRadios() {
  var out = [];
  var nodes;
  try { nodes = document.querySelectorAll('input[name="gallery-export-format"]'); } catch (e) { nodes = null; }
  if (!nodes) return out;
  for (var i = 0; i < nodes.length; i++) out.push(nodes[i]);
  return out;
}

/**
 * Applique (et PERSISTE) le format d'export choisi.
 * @param {string} fmt '' (original) ou un format supporté
 * @returns {string} le format effectivement retenu
 */
function gallerySetExportFormat(fmt) {
  galleryState.exportFormat = galleryNormalizeExportFormat(fmt);
  try { localStorage.setItem(GALLERY_EXPORT_FORMAT_KEY, galleryState.exportFormat); } catch (e) { /* ignore */ }
  galleryRenderExportControls();
  return galleryState.exportFormat;
}

/**
 * Applique (et PERSISTE) la qualité d'export (JPEG/WEBP).
 * @param {number|string} q qualité demandée (bornée à l'intervalle de l'UI)
 * @returns {number} la qualité effectivement retenue
 */
function gallerySetExportQuality(q) {
  galleryState.exportQuality = galleryNormalizeExportQuality(q);
  try { localStorage.setItem(GALLERY_EXPORT_QUALITY_KEY, String(galleryState.exportQuality)); } catch (e) { /* ignore */ }
  galleryRenderExportControls();
  return galleryState.exportQuality;
}

/** Restaure les préférences d'export mémorisées (au démarrage de l'onglet). */
function galleryRestoreExportPrefs() {
  galleryState.exportFormat = galleryReadExportFormat();
  galleryState.exportQuality = galleryReadExportQuality();
  galleryRenderExportControls();
  return galleryState.exportFormat;
}

/**
 * Branche les contrôles de la MODALE d'export (radios, qualité, métadonnées).
 * Appelé à CHAQUE ouverture : le contenu est cloné depuis `<template>`, donc
 * les nœuds sont neufs (le drapeau `__galleryExportBound` couvre le cas d'un
 * appel répété sur les mêmes nœuds).
 */
function galleryBindExportControls() {
  var radios = galleryExportFormatRadios();
  for (var r = 0; r < radios.length; r++) {
    var radio = radios[r];
    if (radio.__galleryExportBound) continue;
    radio.__galleryExportBound = true;
    radio.addEventListener('change', function (e) {
      var t = e && e.target ? e.target : null;
      if (t && t.checked) gallerySetExportFormat(t.value);
    });
  }
  var slider = galleryById('gallery-export-quality');
  if (slider && !slider.__galleryExportBound) {
    slider.__galleryExportBound = true;
    slider.addEventListener('input', function () { gallerySetExportQuality(slider.value); });
  }
  var metaBox = galleryById('gallery-export-metadata');
  if (metaBox && !metaBox.__galleryExportBound) {
    metaBox.__galleryExportBound = true;
    metaBox.addEventListener('change', function () { gallerySetExportIncludeMetadata(metaBox.checked); });
  }
}

/* ── Capacités d'export (GET /api/media/export/capabilities) ────────────── */

/** URL des capacités d'export (route STATIQUE, aucun média). */
function galleryExportCapabilitiesUrl() {
  return galleryApiBase() + '/media/export/capabilities';
}

/**
 * Charge (et met en CACHE pour la session) les capacités d'export.
 *
 * Une seule requête par session : la réponse décrit le SERVEUR installé
 * (formats, formats à qualité, formats qui embarquent les métadonnées), pas
 * l'utilisateur. `force` permet au besoin de rafraîchir une fois.
 *
 * @param {boolean} [force]
 * @returns {Promise<object>} capacités
 */
function galleryLoadExportCapabilities(force) {
  if (galleryState.exportCapabilities && !force) {
    return Promise.resolve(galleryState.exportCapabilities);
  }
  if (galleryState.exportCapabilitiesPromise && !force) {
    return galleryState.exportCapabilitiesPromise;
  }
  var p = fetch(galleryExportCapabilitiesUrl(), { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      galleryState.exportCapabilities = data;
      galleryState.exportCapabilitiesPromise = null;
      galleryRenderExportControls();
      return data;
    });
  }).catch(function (err) {
    galleryState.exportCapabilitiesPromise = null;
    throw err;
  });
  galleryState.exportCapabilitiesPromise = p;
  return p;
}

/**
 * Active/désactive l'embarquement des métadonnées (case de la modale).
 * Refusé côté client si le format courant ne les supporte pas : le backend
 * répondrait 400 `export_metadata_unsupported` APRÈS le clic — exactement ce
 * qu'on ne veut pas.
 * @returns {boolean} état effectif
 */
function gallerySetExportIncludeMetadata(on) {
  var supported = galleryExportSupportsMetadata(galleryState.exportFormat, galleryState.exportCapabilities);
  galleryState.exportIncludeMetadata = !!on && supported;
  galleryRenderExportControls();
  return galleryState.exportIncludeMetadata;
}

/* ── MODALE d'export : ouverture, cible, file CLIENTE ───────────────────── */

/** Délai entre deux téléchargements de la file (ms), comme `downloadItems`. */
var GALLERY_EXPORT_QUEUE_DELAY = 400;

/**
 * Items concernés par la modale : la SÉLECTION, sinon le média AFFICHÉ
 * (panneau d'infos / visionneuse). Un export sans cible ne s'ouvre pas.
 */
function galleryExportTargetItems() {
  var sel = gallerySelectedItems();
  if (sel && sel.length) return sel;
  var cur = galleryCurrentItem();
  return cur ? [cur] : [];
}

/** Média actuellement AFFICHÉ (panneau d'infos, sinon visionneuse), ou null. */
function galleryCurrentItem() {
  var pane = galleryState.infoPane;
  if (pane && typeof pane.current === 'function') {
    try { var it = pane.current(); if (it) return it; } catch (e) { /* ignore */ }
  }
  return galleryState.lightboxItem || null;
}

/** Reflète le NOMBRE de fichiers que la file téléchargera (vérité, no ZIP). */
function galleryUpdateExportQueueHint() {
  var el = galleryById('gallery-export-queue-hint');
  if (!el) return;
  var n = galleryExportTargetItems().length;
  el.textContent = n === 0
    ? 'Aucun média sélectionné : sélectionnez au moins un média.'
    : (n + ' fichier' + (n > 1 ? 's' : '') + ' sera' + (n > 1 ? 'ont' : '') + ' téléchargé'
       + (n > 1 ? 's' : '') + ' un par un (aucune archive ZIP).');
}

/**
 * Ouvre la MODALE d'export (brique holaf-modal, NON modifiée).
 * Le contenu vient de `<template id="gallery-export-template">` : un seul
 * exemplaire dans le HTML, clone par ouverture, donc aucun id en double.
 * @returns {object|null} contrôleur de la modale
 */
function galleryOpenExportModal() {
  var modalApi = window.HolafModal;
  if (!modalApi || typeof modalApi.open !== 'function') {
    galleryToast('Modale indisponible (vendor/holaf).', 'error');
    return null;
  }
  var items = galleryExportTargetItems();
  if (!items.length) {
    galleryToast('Sélectionnez un média (ou affichez-le) pour l\'exporter.', 'info');
    return null;
  }
  if (galleryState.exportModal) {
    try { galleryState.exportModal.close(); } catch (e) { /* ignore */ }
    galleryState.exportModal = null;
  }
  var tpl = galleryById('gallery-export-template');
  if (!tpl || !tpl.content || typeof tpl.content.cloneNode !== 'function') {
    galleryToast('Modèle d\'export introuvable (index.html).', 'error');
    return null;
  }
  var wrap = document.createElement('div');
  wrap.className = 'gallery-export';
  wrap.appendChild(tpl.content.cloneNode(true));
  galleryBuildExportFormatRadios(wrap);

  var ctrl = modalApi.open({
    id: 'gallery-export-modal',
    title: 'Exportation de ' + items.length + ' élément' + (items.length > 1 ? 's' : ''),
    size: 'md',
    width: 460,
    content: wrap,
    buttons: [
      { text: 'Annuler', value: false, type: 'cancel' },
      {
        text: 'Ajouter à la file d\'export', value: true, type: 'primary', autoFocus: true,
        onClick: function () { return galleryExportFromModal(); },
      },
    ],
    onClose: function () { galleryState.exportModal = null; },
  });
  galleryState.exportModal = ctrl;

  // Les nœuds sont maintenant DANS le document : branchement + rendu, puis
  // chargement (mis en cache) des capacités qui active/désactive la case.
  galleryBindExportControls();
  galleryRenderExportControls();
  galleryLoadExportCapabilities(false).catch(function () {
    galleryRenderExportControls(); // hint « capacités indisponibles »
  });
  return ctrl;
}

/**
 * Valide la modale : met en file les médias ciblés (file CLIENTE) et ferme.
 * @returns {boolean} true = fermer la modale
 */
function galleryExportFromModal() {
  var items = galleryExportTargetItems();
  if (!items.length) {
    galleryToast('Aucun média à exporter.', 'info');
    return false;
  }
  galleryEnqueueExport(items);
  return true;
}

/**
 * Ajoute des médias à la FILE D'EXPORT CLIENTE (aucune route serveur de file,
 * aucun ZIP : ce sont N téléchargements séquentiels). Le FORMAT/QUALITÉ/
 * MÉTADONNÉES est FIGÉ à l'enfilement : changer le format ensuite ne réécrit
 * pas les fichiers déjà prévus.
 *
 * @param {Array<object>} items
 * @returns {number} longueur de la file après ajout
 */
function galleryEnqueueExport(items) {
  var q = galleryState.exporting;
  var list = (items || []).filter(Boolean);
  if (!list.length) return q.queue.length;
  var opts = {
    format: galleryNormalizeExportFormat(galleryState.exportFormat),
    quality: galleryNormalizeExportQuality(galleryState.exportQuality),
    metadata: !!galleryState.exportIncludeMetadata
      && galleryExportSupportsMetadata(galleryState.exportFormat, galleryState.exportCapabilities),
  };
  for (var i = 0; i < list.length; i++) {
    q.queue.push({ item: list[i], opts: opts });
  }
  q.total = q.done + q.queue.length;
  if (!q.running) {
    q.running = true;
    galleryExportQueueStep();
  }
  return q.queue.length;
}

/** Traite UNE entrée de la file, puis programme la suivante. */
function galleryExportQueueStep() {
  var q = galleryState.exporting;
  var entry = q.queue.shift();
  if (!entry) {
    galleryExportQueueFinish();
    return;
  }
  galleryDownloadItem(entry.item, entry.opts);
  q.done += 1;
  galleryExportQueueProgress(entry.item);
  // Dernier fichier : on clôt TOUT DE SUITE (pas d'attente résiduelle), sinon
  // la file resterait « en cours » 400 ms après le dernier téléchargement.
  if (!q.queue.length) { galleryExportQueueFinish(); return; }
  var timer = setTimeout(galleryExportQueueStep, GALLERY_EXPORT_QUEUE_DELAY);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

/** Met à jour le toast de progression (un seul toast, réutilisé/actualisé). */
function galleryExportQueueProgress(item) {
  var q = galleryState.exporting;
  var pct = q.total > 0 ? Math.round((q.done / q.total) * 100) : 0;
  var msg = 'Export ' + q.done + '/' + q.total + ' — '
    + ((item && item.filename) ? String(item.filename) : 'média');
  if (q.toast && typeof q.toast.update === 'function') {
    q.toast.update({ message: msg, progress: pct });
    return;
  }
  q.toast = galleryToast(msg, 'info', { id: 'gallery-export-queue', duration: 0, progress: 'manual' });
  if (q.toast && typeof q.toast.update === 'function') q.toast.update({ progress: pct });
}

/** Termine la file : toast final honnête sur le nombre réellement téléchargé. */
function galleryExportQueueFinish() {
  var q = galleryState.exporting;
  q.running = false;
  var n = q.done;
  var toast = q.toast;
  q.done = 0;
  q.total = 0;
  q.toast = null;
  if (!n) return;
  if (toast) {
    if (typeof toast.update === 'function') {
      toast.update({
        message: n + ' fichier' + (n > 1 ? 's' : '') + ' téléchargé' + (n > 1 ? 's' : '')
          + (q.queue.length ? ' (' + q.queue.length + ' en attente)' : ''),
        type: 'success',
        progress: 100,
      });
    }
    var closeTimer = setTimeout(function () {
      if (typeof toast.close === 'function') toast.close();
    }, 1800);
    if (closeTimer && typeof closeTimer.unref === 'function') closeTimer.unref();
  } else {
    galleryToast(n + ' fichier' + (n > 1 ? 's' : '') + ' téléchargé' + (n > 1 ? 's' : ''), 'success');
  }
  // Si des entrées ont été ajoutées pendant le dernier tour, on repart.
  if (q.queue.length) {
    q.total = q.done + q.queue.length;
    q.running = true;
    galleryExportQueueStep();
  }
}

/* ── Téléchargement de l'original / de l'export ──────────────────────────── */

/**
 * URL d'un média pour l'EXPORT dans un format donné (`''` = original).
 *
 * PUR (testable sans DOM). Ordre des paramètres STABLE (format puis quality
 * puis include_metadata), comme `galleryMediaUrl` : les tests de non-régression
 * s'appuient dessus.
 *
 * Quand le format ne s'applique pas (format `''`, ou média non image), on
 * renvoie l'URL `/download` historique — vidéos et audios ne sont jamais
 * convertis (le backend répondrait 400).
 *
 * @param {object} item
 * @param {string} fmt        format d'export (`''` = original)
 * @param {number|string} quality
 * @param {boolean} [meta]    demande d'embarquement prompt/workflow ; honorée
 *                            UNIQUEMENT pour un format qui le supporte (PNG
 *                            aujourd'hui) — sinon le backend répondrait 400
 *                            `export_metadata_unsupported`. C'est la seule
 *                            raison pour laquelle ce drapeau n'apparaît pas
 *                            toujours dans l'URL.
 */
function galleryExportUrlFor(item, fmt, quality, meta) {
  if (!item) return null;
  var base = galleryDownloadUrl(item);
  fmt = galleryNormalizeExportFormat(fmt);
  if (!galleryExportAppliesTo(item, fmt)) return base;
  var url = galleryApiBase() + '/media/' + encodeURIComponent(item.id)
    + '/export?format=' + fmt;
  if (galleryExportUsesQuality(fmt)) {
    url += '&quality=' + galleryNormalizeExportQuality(quality);
  }
  if (meta && galleryExportSupportsMetadata(fmt, galleryState.exportCapabilities)) {
    url += '&' + GALLERY_EXPORT_METADATA_PARAM + '=1';
  }
  return url;
}

/** URL d'export de CE média avec les préférences courantes de l'onglet. */
function galleryExportUrl(item) {
  return galleryExportUrlFor(item, galleryState.exportFormat, galleryState.exportQuality,
    galleryState.exportIncludeMetadata);
}

/**
 * Nom de fichier téléchargé, extension RÉELLEMENT produite.
 *
 * `clip.png` exporté en JPG devient `clip.jpg` : le nom ne doit pas mentir sur
 * le contenu (sinon l'OS ouvrirait le fichier avec la mauvaise application).
 * PUR ; sans conversion, le nom d'origine est rendu tel quel.
 */
function galleryExportFilename(item, fmt) {
  var name = (item && item.filename) ? String(item.filename) : '';
  fmt = galleryNormalizeExportFormat(fmt);
  if (!name || !galleryExportAppliesTo(item, fmt)) return name;
  var dot = name.lastIndexOf('.');
  var stem = (dot > 0) ? name.slice(0, dot) : name;
  return stem + '.' + fmt;
}

/**
 * Télécharge UN média via l'ancre `download` (même origine).
 *
 * Le format choisi s'applique ici (grille, panneau d'infos, visionneuse,
 * export groupé, file d'export) : c'est le POINT UNIQUE de passage, donc
 * impossible qu'un des chemins télécharge encore l'original quand un format est
 * sélectionné.
 *
 * `opts` (facultatif) fige le format/qualité/métadonnées d'une entrée de la
 * FILE d'export : une file déjà constituée ne change pas de format si
 * l'utilisateur modifie la modale entre-temps.
 *
 * Mémorise l'URL dans `state.lastDownload` (observable de test).
 */
function galleryDownloadItem(item, opts) {
  if (!item) return null;
  var fmt = (opts && opts.format !== undefined)
    ? galleryNormalizeExportFormat(opts.format) : galleryState.exportFormat;
  var quality = (opts && opts.quality !== undefined) ? opts.quality : galleryState.exportQuality;
  var meta = (opts && opts.metadata !== undefined) ? !!opts.metadata : !!galleryState.exportIncludeMetadata;
  var url = galleryExportUrlFor(item, fmt, quality, meta);
  galleryState.lastDownload = url;
  // Journal BORNÉ (observable de test de la file d'export) : la preuve qu'un
  // fichier est réellement parti, avec le format figé à l'enfilement.
  galleryState.downloadLog.push({ id: item.id, url: url, format: fmt, metadata: !!meta });
  if (galleryState.downloadLog.length > 200) galleryState.downloadLog.shift();
  try {
    var a = document.createElement('a');
    a.href = url;
    a.download = galleryExportFilename(item, fmt) || '';
    a.rel = 'noopener';
    a.style.display = 'none';
    if (document.body) document.body.appendChild(a);
    a.click();
    if (a.parentNode) a.parentNode.removeChild(a);
  } catch (e) { /* environnement sans DOM complet */ }
  return url;
}

/**
 * Téléchargement MULTI : le navigateur ne sait pas produire un zip sans
 * backend. On enchaîne les téléchargements (1er immédiat — geste utilisateur,
 * suivants décalés de 400 ms) pour ne pas se faire bloquer. Limite documentée :
 * certains navigateurs exigent un geste par fichier / peuvent en bloquer.
 * CHAQUE fichier part au format choisi (via `galleryDownloadItem`).
 * Mémorise la séquence dans `state.lastDownloadBatch` (observable de test).
 */
function galleryDownloadItems(items) {
  items = (items || []).filter(Boolean);
  var urls = [];
  for (var i = 0; i < items.length; i++) urls.push(galleryExportUrl(items[i]));
  galleryState.lastDownloadBatch = urls.slice();
  if (!items.length) return urls;
  galleryDownloadItem(items[0]);
  for (var j = 1; j < items.length; j++) {
    (function (it, delay) {
      setTimeout(function () { galleryDownloadItem(it); }, delay);
    })(items[j], j * 400);
  }
  return urls;
}

/** Bouton « Télécharger » de la barre d'actions (sélection courante). */
function galleryBulkDownload() {
  var items = gallerySelectedItems();
  if (!items.length) return [];
  var urls = galleryDownloadItems(items);
  var fmt = galleryNormalizeExportFormat(galleryState.exportFormat);
  var converted = 0;
  for (var i = 0; i < items.length; i++) {
    if (galleryExportAppliesTo(items[i], fmt)) converted++;
  }
  var msg = items.length + ' téléchargement' + (items.length > 1 ? 's' : '') + ' lancé' + (items.length > 1 ? 's' : '');
  if (converted > 0) {
    msg += ' en ' + galleryExportFormatLabel(fmt)
      + (converted < items.length
        ? ' (' + (items.length - converted) + ' dans leur format d\'origine)'
        : '');
  }
  galleryToast(msg, 'info');
  return urls;
}

/* ── Miniatures : RÉGÉNÉRATION (POST /api/media/thumbnails/regenerate) ───── */

/** URL de la régénération de vignettes. */
function galleryThumbRegenUrl() {
  return galleryApiBase() + '/media/thumbnails/regenerate';
}

/**
 * Régénère les vignettes : de la SÉLECTION si elle existe, sinon de TOUT.
 *
 * Le backend ne produit aucune image ici : il incrémente `thumb_rev` et jette
 * les fichiers de cache. C'est donc au CLIENT de suivre la nouvelle URL
 * (`items[].thumb`) — d'où `galleryApplyThumbRegen`, qui met à jour les items
 * chargés et les `src` VISIBLES sans recharger la liste.
 *
 * @returns {Promise<object|boolean>} réponse du backend, ou false en échec
 */
function galleryRegenerateThumbs() {
  if (galleryState.busy) return Promise.resolve(false);
  var ids = gallerySelectedIds();
  var body = ids.length ? { ids: ids.slice() } : { all: true };
  galleryState.lastThumbRegenRequest = body;
  galleryState.lastThumbRegenError = null;
  gallerySetBusy(true);
  return fetch(galleryThumbRegenUrl(), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || (data && data.error)) {
        var err = new Error((data && data.error) || ('HTTP ' + res.status));
        err.status = res.status;
        err.code = data && data.code;
        err.count = data && data.count;
        err.max = data && data.max;
        throw err;
      }
      return galleryApplyThumbRegen(data);
    });
  }).then(function (data) {
    gallerySetBusy(false);
    return data;
  }).catch(function (err) {
    gallerySetBusy(false);
    galleryRegenErrorMessage(err);
    return false;
  });
}

/**
 * Message d'erreur de régénération, EXPLICITE (toast brique + état observable).
 * `thumb_regen_too_many` (400) n'est pas une panne : c'est une garde-fou de
 * volume, on dit précisément COMBIEN et QUOI faire.
 */
function galleryRegenErrorMessage(err) {
  var msg;
  if (err && err.code === 'thumb_regen_too_many') {
    msg = 'Régénération globale refusée : ' + (Number(err.count) || 0) + ' médias (max '
      + (Number(err.max) || 0) + '). Sélectionnez des médias pour régénérer par lots.';
  } else {
    msg = 'Régénération des miniatures impossible : ' + ((err && err.message) ? err.message : String(err));
  }
  galleryState.lastThumbRegenError = msg;
  galleryToast(msg, 'error');
  return msg;
}

/**
 * Applique une réponse de régénération : items mis à jour + `src` des cellules
 * VISIBLES remplacés par l'URL à nouvelle révision. AUCUN rechargement de la
 * liste (le backend le recommande explicitement : `items[].thumb` suffit).
 *
 * Choix documenté : le `src` posé contient `?size=<palier>` ET `&v=<rev>` — on
 * suit la RÉVISION renvoyée par `items[].thumb`, en conservant la taille de
 * vignette demandée par le slider (sinon l'affichage changerait de taille sans
 * que l'utilisateur l'ait demandé).
 *
 * @param {object} data {queued, items:[{id,thumb_rev,thumb}], skipped}
 * @returns {object} data (pour les tests)
 */
function galleryApplyThumbRegen(data) {
  var rows = (data && Array.isArray(data.items)) ? data.items : [];
  var byId = {};
  var col = galleryState.collection;
  if (col && typeof col.forEachLoaded === 'function') {
    col.forEachLoaded(function (it) {
      if (it && it.id !== undefined && it.id !== null) byId[String(it.id)] = it;
    });
  }
  var updated = 0;
  var cache = galleryState.thumbCache;
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] || {};
    var id = row.id;
    if (id === undefined || id === null) continue;
    var rev = Number(row.thumb_rev) || 0;
    var item = byId[String(id)];
    if (item) {
      item.thumb_rev = rev;
      if (row.thumb) item.thumb = row.thumb;
      updated++;
    }
    // Nouvelle révision = nouvelle URL = nouvelle entrée de cache : l'ancienne
    // est INVALIDÉE (sinon le navigateur resservirait l'image périmée).
    if (cache && typeof cache.invalidate === 'function') {
      try { cache.invalidate(id); } catch (e) { /* ignore */ }
    }
  }
  var patch = galleryPatchVisibleThumbs(rows);
  galleryState.lastThumbRegen = { updated: updated, patched: patch, items: rows.slice() };
  var n = rows.length;
  if (n > 0) {
    galleryToast(n + ' vignette' + (n > 1 ? 's' : '') + ' régénérée' + (n > 1 ? 's' : '')
      + ((data && data.skipped && data.skipped.length)
        ? ' (' + data.skipped.length + ' ignoré' + (data.skipped.length > 1 ? 's' : '') + ')'
        : ''), 'success');
  } else {
    galleryToast('Aucune vignette à régénérer.', 'info');
  }
  return data;
}

/**
 * Remplace le `src` des vignettes VISIBLES des médias régénérés.
 * @param {Array<object>} rows items [{id, thumb_rev, thumb}]
 * @returns {number} nombre de `src` réécrits
 */
function galleryPatchVisibleThumbs(rows) {
  var map = {};
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    if (r.id !== undefined && r.id !== null) map[String(r.id)] = r;
  }
  var cells = null;
  try { cells = document.querySelectorAll('#gallery-grid [data-media-id]'); } catch (e) { cells = null; }
  if (!cells) return 0;
  var done = 0;
  for (var c = 0; c < cells.length; c++) {
    var cell = cells[c];
    var key = cell.getAttribute ? cell.getAttribute('data-media-id') : null;
    if (!key || !Object.prototype.hasOwnProperty.call(map, String(key))) continue;
    var row = map[String(key)];
    var item = cell._gItem || { id: key };
    var url = galleryThumbUrl({ id: item.id, thumb_rev: row.thumb_rev, thumb: row.thumb },
      galleryState.serverSize);
    var img = cell._gImg;
    if (img) {
      if (cell._gPendingTimer) { clearTimeout(cell._gPendingTimer); cell._gPendingTimer = null; }
      if (cell._gPh) cell._gPh.classList.add('is-hidden');
      cell._gToken = (cell._gToken || 0) + 1; // périme le chargement en cours
      cell._gExpectedUrl = url;
      cell._gThumbRetried = false;
      img.classList.remove('gallery-cell-img--hidden');
      img.src = url;
      done++;
    }
  }
  return done;
}

/* ── Affichage des vignettes : Remplir (défaut) ⇄ Entière ────────────────── */

/** Normalise un mode d'affichage ('cover' par défaut). PUR (testable sans DOM). */
function galleryNormalizeViewMode(mode) {
  return (GALLERY_VIEW_MODES.indexOf(mode) === -1) ? GALLERY_VIEW_MODE_DEFAULT : mode;
}

/** Mode mémorisé (localStorage), replié sur le DÉFAUT si absent ou invalide. */
function galleryReadViewMode() {
  var saved = '';
  try { saved = localStorage.getItem(GALLERY_VIEW_MODE_KEY) || ''; } catch (e) { saved = ''; }
  return galleryNormalizeViewMode(saved);
}

/**
 * Reflète l'état courant sur le DOM : classe de grille + boutons de bascule.
 * Aucun réseau, aucun re-rendu de cellules (le CSS de la grille s'applique aux
 * cellules existantes ET recyclées).
 */
function galleryRenderViewMode() {
  var contain = galleryState.viewMode === 'contain';
  var gridEl = galleryById('gallery-grid');
  if (gridEl) gridEl.classList.toggle(GALLERY_VIEW_MODE_CLASS, contain);
  var coverBtn = galleryById('gallery-fit-cover');
  var containBtn = galleryById('gallery-fit-contain');
  if (coverBtn) {
    coverBtn.classList.toggle('is-active', !contain);
    coverBtn.setAttribute('aria-pressed', contain ? 'false' : 'true');
  }
  if (containBtn) {
    containBtn.classList.toggle('is-active', contain);
    containBtn.setAttribute('aria-pressed', contain ? 'true' : 'false');
  }
}

/**
 * Bascule « Remplir / Entière » (appelée par la barre d'outils) — PRÉFÉRENCE
 * D'AFFICHAGE pure : le CSS de la grille applique `object-fit` à toutes les
 * cellules (même recyclées) → AUCUN rechargement de liste, AUCUNE requête.
 * Le choix est persisté (localStorage) pour survivre au rechargement de page.
 * @param {string} mode 'cover' (rempli/recadré, défaut) | 'contain' (entière).
 * @returns {string} le mode effectivement appliqué.
 */
function gallerySetViewMode(mode) {
  galleryState.viewMode = galleryNormalizeViewMode(mode);
  try { localStorage.setItem(GALLERY_VIEW_MODE_KEY, galleryState.viewMode); } catch (e) { /* ignore */ }
  galleryRenderViewMode();
  return galleryState.viewMode;
}

/* ── Taille d'affichage (slider) ─────────────────────────────────────────── */

function gallerySetDisplaySize(px) {
  var n = parseInt(px, 10);
  if (!isFinite(n)) n = GALLERY_DISPLAY_DEFAULT;
  n = Math.max(GALLERY_DISPLAY_MIN, Math.min(GALLERY_DISPLAY_MAX, n));
  galleryState.displaySize = n;
  try { localStorage.setItem(GALLERY_DISPLAY_KEY, String(n)); } catch (e) { /* ignore */ }

  var slider = galleryById('gallery-thumb-size');
  if (slider && slider.value !== String(n)) slider.value = String(n);
  galleryRenderSizeLabels();

  var server = galleryServerThumbSize(n);
  var serverChanged = server !== galleryState.serverSize;
  galleryState.serverSize = server;

  if (!galleryState.grid) return;
  if (serverChanged && galleryState.thumbCache) {
    // Les URL de vignettes dépendent de la taille : on vide le cache (clé = id,
    // pas id+taille) et on force une reconstruction des cellules.
    galleryState.thumbCache.clear();
    galleryState.grid.render(true);
  } else {
    galleryState.grid.relayout();
  }
}

function galleryRenderSizeLabels() {
  var valueEl = galleryById('gallery-thumb-size-value');
  if (valueEl) valueEl.textContent = galleryState.displaySize + ' px';
  var resEl = galleryById('gallery-thumb-resolution');
  if (resEl) resEl.textContent = 'vignettes ' + galleryServerThumbSize(galleryState.displaySize) + ' px';
}

/* ── Clavier global (grille + visionneuse) ───────────────────────────────── */

function galleryBindKeyHandler() {
  if (galleryKeyHandler) return;
  galleryKeyHandler = function (e) {
    if (!galleryState.started || galleryLocalMode()) return;
    if (galleryIsInputFocused(e)) return;
    var t = e && e.target;
    // Espace sur la CASE À COCHER focalisée : le navigateur gère nativement le
    // toggle (il émet un click → la brique met la sélection à jour). Ne pas le
    // traiter ici, sinon double toggle (clavier hôte + activation native).
    if (e.key === ' ' && t && t.classList && t.classList.contains('gallery-cell-check')) return;
    var lb = galleryState.lightbox;
    if (lb && lb.isOpen()) {
      // « Suppr » = corbeille de l'item AFFICHÉ. Touche gérée par l'hôte : la
      // brique lightbox ne la connaît pas (on ne la modifie pas).
      if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) galleryLightboxDeleteCurrent();
        return;
      }
      if (lb.handleKey(e)) e.preventDefault();
      return;
    }
    var grid = galleryState.grid;
    if (grid && grid.selection && grid.selection.handleKey(e)) e.preventDefault();
  };
  document.addEventListener('keydown', galleryKeyHandler);
}

/* ── États visuels ───────────────────────────────────────────────────────── */

function galleryShowLoading() {
  var el = galleryById('gallery-loading');
  if (el) el.classList.remove('hidden');
  galleryHide('gallery-empty');
  galleryHide('gallery-error');
}

function galleryShowEmpty() {
  galleryHide('gallery-loading');
  galleryHide('gallery-error');
  var el = galleryById('gallery-empty');
  if (el) el.classList.remove('hidden');
}

function galleryShowError(msg) {
  galleryHide('gallery-loading');
  galleryHide('gallery-empty');
  var el = galleryById('gallery-error');
  if (!el) return;
  el.textContent = msg || 'Erreur.';
  el.classList.remove('hidden');
}

function galleryHideStates() {
  galleryHide('gallery-loading');
  galleryHide('gallery-empty');
  galleryHide('gallery-error');
}

function galleryHide(id) {
  var el = galleryById(id);
  if (el) el.classList.add('hidden');
}

function galleryUpdateCount() {
  var el = galleryById('gallery-count');
  if (!el || !galleryState.collection) return;
  var total = galleryState.collection.total || 0;
  el.textContent = total + ' média' + (total > 1 ? 's' : '');
  // La barre d'état (X sur `total_all`) suit le même signal : elle est
  // rafraîchie à chaque changement de total, de sélection et de fenêtre.
  galleryUpdateStatusBar();
}

/**
 * Met à jour la BARRE D'ÉTAT du bas : « Affichage de X sur Y » + « Sélectionnés : n ».
 *
 *   X = taille de la FENÊTRE VISIBLE (items rendus à l'écran) ;
 *   Y = `total_all` du backend : total HORS FILTRES dans la portée de statut
 *       (décision documentée backend) — c'est ce qui donne le contexte
 *       « 60 sur 4 812 » sans mentir sur les filtres actifs.
 *
 * ⚠️ AUCUN compteur de miniatures (« Miniatures n/N ») : le web ne génère rien
 * en arrière-plan, l'afficher serait faux.
 */
function galleryUpdateStatusBar() {
  var col = galleryState.collection;
  var filtered = col ? (col.total || 0) : 0;
  // `total_all` prime (univers hors filtres) ; replis : total filtré.
  var totalAll = (typeof galleryState.totalAll === 'number' && galleryState.totalAll >= 0)
    ? galleryState.totalAll : filtered;
  var shown = galleryState.visibleCount;
  if (!(shown >= 0)) shown = 0;
  if (shown > filtered) shown = filtered;
  var countEl = galleryById('gallery-statusbar-count');
  if (countEl) {
    countEl.textContent = 'Affichage de ' + shown + ' sur ' + totalAll;
  }
  var selEl = galleryById('gallery-statusbar-selection');
  if (selEl) {
    var n = (galleryState.selectionIds || []).length;
    selEl.textContent = 'Sélectionnés : ' + n;
  }
}

/**
 * Défile jusqu'au média le PLUS RÉCENT (`'newest'`) ou le PLUS ANCIEN
 * (`'oldest'`) selon le tri courant — ce sont des SAUTS de défilement, JAMAIS
 * des filtres (l'état de la liste ne change pas).
 *
 * Tri par date décroissant (défaut) : le plus récent est l'index 0. Tri par
 * date croissant : c'est l'inverse. Tout autre tri (nom, taille) ne permet pas
 * de désigner « le plus récent » de façon honnête → on va au début / à la fin
 * et l'infobulle du bouton dit « début / fin de la liste ».
 * @param {string} edge 'newest' | 'oldest'
 */
function galleryScrollToEdge(edge) {
  var col = galleryState.collection;
  var grid = galleryState.grid;
  if (!col || !grid || typeof grid.scrollToIndex !== 'function') return false;
  var total = col.total || 0;
  if (!total) return false;
  var sort = galleryNormalizeSort(galleryState.sort);
  var byDate = (sort === 'created_at_desc' || sort === 'created_at_asc');
  var newestFirst = (sort !== 'created_at_asc');
  var wantNewest = (edge === 'newest');
  var index;
  if (!byDate) {
    index = wantNewest ? 0 : (total - 1);
  } else {
    var firstIsNewest = newestFirst;
    index = (wantNewest === firstIsNewest) ? 0 : (total - 1);
  }
  grid.scrollToIndex(index, { align: 'start' });
  return true;
}

/**
 * Télécharge le WORKFLOW d'un média en `.json` (côté CLIENT, Blob).
 *
 * Il n'existe AUCUNE route dédiée : le JSON vient de `/metadata` (déjà chargé
 * par le panneau d'infos). Décision produit : le web n'a pas de canevas
 * ComfyUI, donc on ne propose JAMAIS « Charger le workflow » — uniquement de
 * récupérer le fichier.
 * @param {object} item
 * @returns {Promise<boolean>} true si un fichier a été proposé au téléchargement
 */
function galleryDownloadWorkflowJson(item) {
  if (!item) return Promise.resolve(false);
  // `/metadata` DIRECTEMENT (et non `galleryResolveMetadata`, qui rend des
  // champs de panneau) : on a besoin du workflow BRUT.
  var url = galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/metadata';
  return fetch(url, { credentials: 'same-origin' }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      return data;
    });
  }).then(function (data) {
    var wf = data ? data.workflow : null;
    if (!wf) {
      galleryToast('Aucun workflow pour ce média.', 'info');
      return false;
    }
    var text = (typeof wf === 'string') ? wf : JSON.stringify(wf, null, 2);
    var blob = null;
    var url = '';
    try {
      blob = new Blob([text], { type: 'application/json' });
      url = URL.createObjectURL(blob);
    } catch (e) { url = ''; }
    if (!url) {
      galleryToast('Téléchargement du workflow impossible dans cet environnement.', 'error');
      return false;
    }
    var base = String(item.filename || ('media-' + item.id));
    var dot = base.lastIndexOf('.');
    var stem = (dot > 0) ? base.slice(0, dot) : base;
    try {
      var a = document.createElement('a');
      a.href = url;
      a.download = stem + '.workflow.json';
      a.rel = 'noopener';
      a.style.display = 'none';
      if (document.body) document.body.appendChild(a);
      a.click();
      if (a.parentNode) a.parentNode.removeChild(a);
    } catch (e) { /* environnement sans DOM complet */ }
    var timer = setTimeout(function () {
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
    }, 5000);
    if (timer && typeof timer.unref === 'function') timer.unref();
    galleryState.lastWorkflowDownload = { id: item.id, filename: stem + '.workflow.json' };
    return true;
  }).catch(function (err) {
    galleryToast('Workflow indisponible : ' + ((err && err.message) ? err.message : err), 'error');
    return false;
  });
}

function galleryUpdateSelectionLabel(count) {
  var el = galleryById('gallery-selected');
  if (!el) return;
  if (count > 0) {
    el.textContent = count + ' sélectionné' + (count > 1 ? 's' : '');
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
  galleryUpdateStatusBar();
}

/* ── Résolution d'un item par index (pour la navigation visionneuse) ─────── */

function galleryEnsureItem(index) {
  var col = galleryState.collection;
  if (!col || index < 0 || index >= col.total) return Promise.resolve(null);
  var existing = col.at(index);
  if (existing) return Promise.resolve(existing);
  return new Promise(function (resolve) {
    var settled = false;
    var timer = null, offLoad = null, offErr = null;
    function finish() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (offLoad) offLoad();
      if (offErr) offErr();
      resolve(col.at(index) || null);
    }
    timer = setTimeout(finish, 8000);
    offLoad = col.on('load', function () { if (col.at(index)) finish(); });
    offErr = col.on('error', finish);
    col.ensureIndex(index);
  });
}

/* ── Export (tests headless + accès interne) ─────────────────────────────── */

window.AppGallery = {
  start: galleryStart,
  stop: galleryStop,
  refresh: galleryRefresh,
  reload: galleryReload,
  pollNow: galleryPollNow,
  pollStop: galleryStopPolling,
  pollCheck: galleryPollCheck,
  setDisplaySize: gallerySetDisplaySize,
  setViewMode: gallerySetViewMode,
  readViewMode: galleryReadViewMode,
  normalizeViewMode: galleryNormalizeViewMode,
  serverThumbSize: galleryServerThumbSize,
  thumbUrl: galleryThumbUrl,
  thumbRetryUrl: galleryThumbRetryUrl,
  downloadUrl: galleryDownloadUrl,
  mediaUrl: galleryMediaUrl,
  // EXPORT (format de fichier + qualité) : helpers purs + état/persistance.
  exportUrl: galleryExportUrl,
  exportUrlFor: galleryExportUrlFor,
  exportFilename: galleryExportFilename,
  normalizeExportFormat: galleryNormalizeExportFormat,
  normalizeExportQuality: galleryNormalizeExportQuality,
  exportFormatLabel: galleryExportFormatLabel,
  exportUsesQuality: galleryExportUsesQuality,
  exportAppliesTo: galleryExportAppliesTo,
  setExportFormat: gallerySetExportFormat,
  setExportQuality: gallerySetExportQuality,
  readExportFormat: galleryReadExportFormat,
  readExportQuality: galleryReadExportQuality,
  restoreExportPrefs: galleryRestoreExportPrefs,
  bindExportControls: galleryBindExportControls,
  renderExportControls: galleryRenderExportControls,
  // MODALE d'export + capacités serveur + FILE d'export CLIENTE.
  openExportModal: galleryOpenExportModal,
  exportFromModal: galleryExportFromModal,
  enqueueExport: galleryEnqueueExport,
  exportTargetItems: galleryExportTargetItems,
  exportCapabilitiesUrl: galleryExportCapabilitiesUrl,
  loadExportCapabilities: galleryLoadExportCapabilities,
  supportsMetadata: galleryExportSupportsMetadata,
  setExportIncludeMetadata: gallerySetExportIncludeMetadata,
  exportFormatRadios: galleryExportFormatRadios,
  // RÉGÉNÉRATION des vignettes (suit items[].thumb, sans recharger la liste).
  regenerateThumbs: galleryRegenerateThumbs,
  applyThumbRegen: galleryApplyThumbRegen,
  regenErrorMessage: galleryRegenErrorMessage,
  thumbRegenUrl: galleryThumbRegenUrl,
  // WORKFLOW (.json) depuis le panneau d'infos (Blob client, aucune route).
  downloadWorkflowJson: galleryDownloadWorkflowJson,
  // FACETTES inline (dossiers + formats) et sémantique des tags (ET/OU).
  refreshFacets: galleryRefreshFacets,
  fetchFormats: galleryFetchFormats,
  formatsUrl: galleryFormatsUrl,
  renderFolderList: galleryRenderFolderList,
  renderFormatList: galleryRenderFormatList,
  toggleFormat: galleryToggleFormat,
  clearFormats: galleryFormatsClear,
  foldersSetAll: galleryFoldersSetAll,
  foldersInvert: galleryFoldersInvert,
  setTagsMode: gallerySetTagsMode,
  normalizeTagsMode: galleryNormalizeTagsMode,
  normalizeQScope: galleryNormalizeQScope,
  normalizeWorkflowFilter: galleryNormalizeWorkflowFilter,
  normalizeFormats: galleryNormalizeFormats,
  formatLabel: galleryFormatLabel,
  // BARRE D'ÉTAT (X sur total_all) + sauts Récentes / Anciennes.
  updateStatusBar: galleryUpdateStatusBar,
  scrollToEdge: galleryScrollToEdge,
  currentItem: galleryCurrentItem,
  infoFields: galleryInfoFields,
  infoBlocks: galleryInfoBlocks,
  previewFields: galleryPreviewFields,
  formatBytes: galleryFormatBytes,
  formatDate: galleryFormatDate,
  formatDuration: galleryFormatDuration,
  prettyJson: galleryPrettyJson,
  kindLabel: galleryKindLabel,
  kindIcon: galleryKindIcon,
  // GESTION
  setView: gallerySetView,
  resetFilters: galleryResetFilters,
  readFilters: galleryReadFilterInputs,
  // ÉTAT DE TRAVAIL persisté (localStorage) : lecture/normalisation/écriture/
  // restauration — exposés pour les tests headless.
  readPersistedState: galleryReadPersistedState,
  normalizePersistedState: galleryNormalizePersistedState,
  normalizeSort: galleryNormalizeSort,
  persistState: galleryPersistState,
  restoreState: galleryRestoreState,
  // MINIATURES ANIMÉES des vidéos : arrêt global (onglet masqué) + compte.
  pauseAllVideoPreviews: galleryVideoPreviewPauseAll,
  videoPreviewCount: function () { return galleryVideoPreviewEls.size; },
  // FILTRE DOSSIERS (bouton + modale multi-dossiers)
  openFoldersModal: galleryOpenFoldersModal,
  applyFolders: galleryApplyFolders,
  fetchFolders: galleryFetchFolders,
  foldersUrl: galleryFoldersUrl,
  updateFoldersButton: galleryUpdateFoldersButton,
  refreshFoldersModalIfOpen: galleryRefreshFoldersModalIfOpen,
  folderLabel: galleryFolderLabel,
  // PRÉ-CHARGEMENT des vignettes autour de la zone visible (testable).
  prefetchAround: galleryPrefetchAround,
  // FILTRE TAGS (bouton + modale multi-tags)
  openTagsModal: galleryOpenTagsModal,
  applyTags: galleryApplyTags,
  fetchTags: galleryFetchTags,
  tagsUrl: galleryTagsUrl,
  updateTagsButton: galleryUpdateTagsButton,
  tagLabel: galleryTagLabel,
  // TAGS d'un média (chips du panneau d'infos)
  tagsFieldHtml: galleryTagsFieldHtml,
  normalizeTagInput: galleryNormalizeTagInput,
  bindInfoPaneEvents: galleryBindInfoPaneEvents,
  applyItemTags: galleryApplyItemTags,
  addTag: galleryAddTag,
  removeTag: galleryRemoveTag,
  // FILTRE FAVORIS (bascule toolbar)
  toggleFavoriteFilter: galleryToggleFavoriteFilter,
  updateFavoriteButton: galleryUpdateFavoriteButton,
  clearSelection: galleryClearSelection,
  selectedIds: gallerySelectedIds,
  selectedItems: gallerySelectedItems,
  deleteItem: galleryDeleteItem,
  deleteLightboxCurrent: galleryLightboxDeleteCurrent,
  toggleFavorite: galleryToggleFavorite,
  restoreItem: galleryRestoreItem,
  purgeItem: galleryPurgeItem,
  bulkDelete: galleryBulkDelete,
  bulkFavorite: galleryBulkFavorite,
  bulkTags: galleryBulkTags,
  bulkAutoTag: galleryBulkAutoTag,
  runAutoTag: galleryRunAutoTag,
  cancelAutoTag: galleryCancelAutoTag,
  visionPresets: galleryVisionPresets,
  ensureVisionPresets: galleryEnsureVisionPresets,
  bulkRestore: galleryBulkRestore,
  bulkPurge: galleryBulkPurge,
  bulkDownload: galleryBulkDownload,
  downloadItem: galleryDownloadItem,
  downloadItems: galleryDownloadItems,
  toast: galleryToast,
  // Helpers partagés avec app-albums.js (phase 3) : mêmes état lastRequest,
  // verrou busy et confirmation que la galerie.
  apiRequest: galleryApiRequest,
  setBusy: gallerySetBusy,
  confirm: galleryConfirm,
  constants: {
    PAGE_SIZE: GALLERY_PAGE_SIZE,
    PREFETCH: GALLERY_PREFETCH,
    DISPLAY_MIN: GALLERY_DISPLAY_MIN,
    DISPLAY_MAX: GALLERY_DISPLAY_MAX,
    DISPLAY_STEP: GALLERY_DISPLAY_STEP,
    DISPLAY_DEFAULT: GALLERY_DISPLAY_DEFAULT,
    VIEW_MODES: GALLERY_VIEW_MODES.slice(),
    VIEW_MODE_DEFAULT: GALLERY_VIEW_MODE_DEFAULT,
    VIEW_MODE_KEY: GALLERY_VIEW_MODE_KEY,
    VIEW_MODE_CLASS: GALLERY_VIEW_MODE_CLASS,
    THUMB_SIZES: GALLERY_THUMB_SIZES.slice(),
    SEARCH_DEBOUNCE: GALLERY_SEARCH_DEBOUNCE,
    THUMB_RETRY_MS: GALLERY_THUMB_RETRY_MS,
    THUMB_PENDING_MS: GALLERY_THUMB_PENDING_MS,
    POLL_MS: GALLERY_POLL_MS,
    POLL_LIMIT: GALLERY_POLL_LIMIT,
    SORTS: GALLERY_SORTS.slice(),
    TAG_MAX_LEN: GALLERY_TAG_MAX_LEN,
    STATE_KEY: GALLERY_STATE_KEY,
    KINDS: GALLERY_KINDS.slice(),
    STATE_LIST_MAX: GALLERY_STATE_LIST_MAX,
    SCROLL_PERSIST_MS: GALLERY_SCROLL_PERSIST_MS,
    VIDEO_PREVIEW_MAX: GALLERY_VIDEO_PREVIEW_MAX,
    VIDEO_PREVIEW_DELAY: GALLERY_VIDEO_PREVIEW_DELAY,
    GRID_BUFFER_FACTOR: GALLERY_GRID_BUFFER_FACTOR,
    GRID_GAP: GALLERY_GRID_GAP,
    PRELOAD_EXTRA_ROWS: GALLERY_PRELOAD_EXTRA_ROWS,
    PRELOAD_CONCURRENCY: GALLERY_PRELOAD_CONCURRENCY,
    PRELOAD_MAX_ITEMS: GALLERY_PRELOAD_MAX_ITEMS,
    PRELOAD_TIMEOUT_MS: GALLERY_PRELOAD_TIMEOUT_MS,
    PRELOAD_STALE_GRACE_ROWS: GALLERY_PRELOAD_STALE_GRACE_ROWS,
    PRELOAD_CANCEL_STALE_ROWS: GALLERY_PRELOAD_CANCEL_STALE_ROWS,
    THUMB_CACHE_CAPACITY: GALLERY_THUMB_CACHE_CAPACITY,
    THUMB_CONCURRENCY: GALLERY_THUMB_CONCURRENCY,
    // EXPORT : listes fermées (miroir du backend) + clés et bornes de qualité.
    EXPORT_FORMATS: GALLERY_EXPORT_FORMATS.slice(),
    EXPORT_QUALITY_FORMATS: GALLERY_EXPORT_QUALITY_FORMATS.slice(),
    EXPORT_FORMAT_LABELS: JSON.parse(JSON.stringify(GALLERY_EXPORT_FORMAT_LABELS)),
    EXPORT_FORMAT_KEY: GALLERY_EXPORT_FORMAT_KEY,
    EXPORT_QUALITY_KEY: GALLERY_EXPORT_QUALITY_KEY,
    EXPORT_QUALITY_MIN: GALLERY_EXPORT_QUALITY_MIN,
    EXPORT_QUALITY_MAX: GALLERY_EXPORT_QUALITY_MAX,
    EXPORT_QUALITY_STEP: GALLERY_EXPORT_QUALITY_STEP,
    EXPORT_QUALITY_DEFAULT: GALLERY_EXPORT_QUALITY_DEFAULT,
    EXPORT_METADATA_PARAM: GALLERY_EXPORT_METADATA_PARAM,
    EXPORT_QUEUE_DELAY: GALLERY_EXPORT_QUEUE_DELAY,
    // FILTRES enrichis (L3) : portée de recherche, sémantique des tags,
    // disponibilité du workflow (listes fermées = miroir du backend).
    Q_SCOPES: GALLERY_Q_SCOPES.slice(),
    TAGS_MODES: GALLERY_TAGS_MODES.slice(),
    WORKFLOW_FILTERS: GALLERY_WORKFLOW_FILTERS.slice(),
  },
  state: galleryState,
};
