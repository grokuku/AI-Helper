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
    // Ligne de STATUT de l'édition : vide quand le média n'a aucune édition.
    { label: 'Édition', value: galleryEditionStatusLabel(item) },
    { label: 'Tags', stacked: true, raw: galleryTagsFieldHtml(item.tags_detail), value: '' },
    { label: 'Ajouté le', value: galleryFormatDate(item.created_at) },
  ];
}

/**
 * Ligne de statut de l'édition attachée au média (vide s'il n'y en a pas).
 *
 * Distingue la VERSION ÉDITÉE (miniPaint, `has_edition`) de l'ancienne édition
 * `.edt` : dans les deux cas l'original est conservé et `/download` le sert.
 */
function galleryEditionStatusLabel(item) {
  if (!item || !item.has_edits) return '';
  if (item.has_edition) return 'Version éditée — l\'original est conservé';
  return 'Édition enregistrée — l\'original est conservé';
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

/**
 * Garde STRICT des touches DESTRUCTIVES (Suppr, Maj+Suppr) et d'ACTIVATION
 * (Entrée, Ctrl/⌘+Entrée) : TOUT champ — y compris une CASE À COCHER ou un
 * RADIO, que le navigateur active nativement — les consomme. Sans ce garde,
 * « Suppr » depuis une case cochée focalisée mettrait un média à la corbeille
 * (la grille garde le focus clavier après un clic sur la case).
 * Les FLÈCHES, elles, gardent le garde historique `galleryIsInputFocused` : la
 * navigation clavier dans la grille doit continuer à fonctionner quand une case
 * à cocher a le focus (cf. galleryBindKeyHandler).
 */
function galleryIsFieldFocused(e) {
  var t = e && e.target;
  if (!t || !t.tagName) return false;
  if (t.isContentEditable === true) return true;
  var tag = t.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select';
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
  // CIBLE ÉPINGLÉE de la modale ouverte par une SAUVEGARDE unitaire (bouton
  // « Télécharger… » du panneau d'infos, ⤓ de la vue zoom, ⤓ d'une tuile) :
  // un TABLEAU d'items, ou `null` = cible par défaut (sélection, sinon média
  // affiché). Remis à `null` à la fermeture de la modale.
  exportTargets: null,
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
  // ÉDITION D'IMAGE (P3) : panneau PLEINE LARGEUR en surimpression de l'onglet
  // + état de l'édition et de l'aperçu rendu hors requête (media_render).
  editor: {
    open: false,
    item: null,
    loading: false,
    error: '',
    edits: null,          // document .edt v2 NORMALISÉ (brique normaliseEdits)
    rev: 0,               // révision serveur (GET /edits → rev)
    updatedAt: '',
    serverHasEdits: false,
    serverRender: null,   // { status, rev, error } exposé par GET /edits
    // P3b : copie de travail éditable du `.edt` + état d'enregistrement.
    draft: null,          // document .edt v2 en cours d'édition (brouillon)
    masks: {},            // P3c : { idContrôle: { gray: Uint8Array, w, h } }
    dirty: false,         // le brouillon diffère de l'édition enregistrée
    saving: false,
    deleting: false,
    saveError: '',
    // P3b : rendu CLIENT immédiat de la brique sur l'image d'origine (réduite
    // à GALLERY_EDITOR_PREVIEW_MAX_SIDE) — aucun appel serveur par mouvement.
    source: { status: 'idle', rgba: null, w: 0, h: 0, scale: 1, error: '', reduced: null },
    sourceRev: 0,         // P3e : incrémenté à chaque source d'aperçu chargée
    live: { status: 'idle', w: 0, h: 0, error: '', warnings: [], final: false, gen: 0 },
    liveRgba: null,
    liveTimer: null,
    liveFinalTimer: null, // P3e : échéance du rendu PLEINE résolution après arrêt
    liveGen: 0,           // P3e : génération du brouillon (dernière demande gagnante)
    liveDiscarded: 0,     // P3e : nb de résultats périmés jetés (observable)
    liveRenders: 0,       // observable : nb de rendus CLIENT effectivement lancés
    // P3e : rendu HORS thread principal (Worker module) — état + file.
    worker: null,
    workerBroken: false,  // Worker indisponible/échoué → repli synchrone
    workerSeq: 0,         // dernière demande émise
    workerAnswerSeq: 0,   // dernière réponse reçue (observable)
    workerSourceRev: 0,   // révision de source déjà poussée dans le Worker
    // P3c : masques au pinceau (zone des réglages).
    maskTool: { size: 24, erase: false },
    activeMaskId: null,
    maskDragging: false,
    maskDragLast: null,
    maskLimitError: '',
    // P3c : chargement du PNG d'un masque SERVEUR (GET /edits/masks/<id>).
    maskLoadPending: {},  // { idContrôle: true } pendant la requête
    maskLoadError: {},    // { idContrôle: message FR } si le PNG est illisible
    lastMaskLoad: null,   // observable de test : { id, ok, error }
    lastMaskPaint: null,  // observable de test : { id, tool, size, points }
    // P3b : suivi BORNÉ du rendu hors requête (GET /edits → render.status).
    pollTimer: null,
    renderRetries: 0,
    // Aperçu : état HONNÊTE du rendu hors requête.
    //   status : idle | loading | pending | timeout | error | ready | original
    preview: { status: 'idle', retries: 0, attempt: 0, timer: null, url: '', urlFromBlob: false, error: '' },
  },
  // Dernière disponibilité évaluée pour l'action « Éditer » (observable + hint).
  editHintScheduled: false,
  lastEditAvailability: null,
  // OUTIL EXTERNE (miniPaint) : UNE session d'édition à la fois — nouvelle
  // fenêtre (mode 'fenetre') ou overlay de repli (mode 'overlay').
  minipaint: {
    open: false,
    item: null,
    // '' | 'fenetre' (window.open) | 'overlay' (iframe de repli)
    mode: '',
    win: null,          // référence window.open quand mode === 'fenetre'
    doc: null,          // document déjà alimenté (détecte un RECHARGEMENT)
    pushed: false,      // l'image a-t-elle été poussée dans CE document ?
    timer: null,        // surveillance (hook on_save + fermeture)
    hookInstalls: 0,    // observable : nb d'installations du hook on_save
    loading: false,
    saving: false,
    error: '',
    // Chemin A (URL `?image=`) déjà tenté ? (jamais deux fois)
    triedImageParam: false,
  },
  toolHintScheduled: false,
  lastToolAvailability: null,
  // Dernière disponibilité évaluée pour « Réinitialiser les modifications ».
  lastResetAvailability: null,
  // Dernière disponibilité évaluée pour « Télécharger… » (sauvegarde unitaire).
  lastDownloadAvailability: null,
  // Dernière disponibilité évaluée pour « Exporter… » (modale de format).
  lastExportAvailability: null,
  // Période de surveillance de la fenêtre d'édition (surchargeable en test).
  minipaintWatchMs: GALLERY_MINIPAINT_WATCH_MS,
  // Délai entre deux tentatives d'aperçu (surchargeable en test headless).
  previewRetryMs: GALLERY_PREVIEW_RETRY_MS,
  // Debounce du rendu CLIENT d'aperçu (surchargeable en test headless).
  editorPreviewDebounceMs: GALLERY_EDITOR_PREVIEW_DEBOUNCE,
  // P3e : côté long de l'aperçu RAPIDE et délai d'arrêt du rendu PLEINE
  // résolution (surchargeables en test headless).
  editorLiveFastSide: GALLERY_EDITOR_LIVE_FAST_SIDE,
  editorLiveFinalDebounceMs: GALLERY_EDITOR_LIVE_FINAL_DEBOUNCE,
  // P3e : fabrique de Worker injectable en test (jsdom n'a pas de Worker) ;
  // `null` → `new window.Worker(<GALLERY_EDITOR_WORKER_URL>, {type:'module'})`.
  editorWorkerFactory: null,
  // Période de suivi du rendu hors requête (surchargeable en test headless).
  editorRenderPollMs: GALLERY_EDITOR_RENDER_POLL_MS,
  // Observables de test : dernier corps de PUT /edits + dernière erreur d'écriture.
  lastEditorSaveBody: null,
  lastEditsError: null,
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
  // L'éditeur d'image est un panneau de l'onglet : quitter l'onglet le ferme
  // (aucun minuteur de réessai d'aperçu ne continue en arrière-plan). Quitter
  // l'onglet n'est pas une fermeture volontaire : pas de confirmation ici.
  if (galleryState.editor && galleryState.editor.open) galleryCloseEditor(true);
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
      || !window.HolafLightbox || !window.HolafInfoPane
      || !window.HolafImageEditor) {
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
  //    DEUX vues : « zoom » (affichage grand) dans la COLONNE CENTRALE —
  //    conteneur FOURNI (#gallery-zoom-view) → la brique n'y construit aucun
  //    chrome, l'hôte pose ses boutons ; « fullscreen » = l'OVERLAY par défaut
  //    de la brique (aucun conteneur fourni). Si #gallery-zoom-view est absent
  //    du DOM (fixtures jsdom minimalistes), on ne passe AUCUNE vue : la brique
  //    reconstruit son overlay comme auparavant (câblage NULL-SAFE).
  var zoomContainerEl = galleryZoomViewEl();
  var lightboxOpts = {
    host: document.body,
    getId: function (m) { return m.id; },
    // URL de l'image ZOOMÉE : l'aperçu ÉDITÉ quand le média porte une édition,
    // l'original sinon (comportement historique inchangé). Sert aussi au
    // PRÉ-CHARGEMENT des voisins.
    urlFor: function (m) { return galleryImageUrl(m); },
    renderMedia: galleryRenderMedia,
    viewport: window.HolafViewport,
    // viewportOptions est une FONCTION (mode, container, element) — parité avec
    // la galerie du pack : le double-clic ZOOME dans le plein écran (la brique
    // HolafViewport le consomme) mais ouvrirait le plein écran depuis la vue
    // zoom, où l'image porte elle-même son `ondblclick` → on le DÉSACTIVE là.
    viewportOptions: function (mode, container, element) {
      return {
        maxZoom: 30,
        minZoom: 'fit',
        zoomFactor: 1.1,
        panClamp: true,
        wheel: true,
        drag: true,
        doubleClickZoom: mode !== 'zoom',
      };
    },
    preload: GALLERY_PREFETCH,
    modes: ['zoom', 'fullscreen'],
    getColumnCount: function () { return galleryState.grid ? galleryState.grid.getColumnCount() : 1; },
    getIndex: function () { return galleryState.lightboxIndex; },
    shouldHandleKey: function (e) { return !galleryIsInputFocused(e); },
    shouldPreload: function (m) { return m && m.kind === 'image'; },
    labels: { prev: '‹', next: '›', close: '✕', region: 'Visionneuse média' },
    onNavigate: function (dir, item, index) { galleryState.lightboxIndex = index; },
  };
  if (zoomContainerEl) {
    lightboxOpts.views = { zoom: { container: zoomContainerEl, display: 'flex' } };
  }
  galleryState.lightbox = window.HolafLightbox.create(lightboxOpts);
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
      // OUTIL EXTERNE (miniPaint) : envoie l'image vers l'éditeur vendoré
      // (/minipaint/), dans une NOUVELLE FENÊTRE same-origin (repli : overlay
      // plein onglet si le navigateur la bloque). Remplace l'action de
      // l'ancien éditeur `.edt` (dormant, plus aucun point d'entrée).
      // LIBELLÉ COURT « Éditer » (décision produit : un simple mot, comme la
      // clé `iv.mpSend` du pack ComfyUI-AI-Helper) ; l'explication (miniPaint,
      // nouvelle fenêtre, original jamais écrasé) vit dans le title/aria-label.
      // JAMAIS retiré : désactivé ET EXPLIQUÉ (title + aria-label
      // posés après rendu) quand l'outil est indisponible — média non-image,
      // outil désactivé dans les réglages, vendor absent du serveur. ACTIF
      // sur une image même si elle n'a jamais été éditée. L'ORIGINAL N'EST
      // JAMAIS ÉCRASÉ : l'enregistrement attache une VERSION ÉDITÉE au MÊME
      // média (vignette, aperçu et export la suivent).
      // C'est l'action d'INDEX 0 : le hint la retrouve par POSITION dans le
      // pied du panneau puis la marque par attribut (jamais par son texte).
      {
        id: 'minipaint',
        label: 'Éditer',
        isEnabled: function (item) {
          var av = galleryToolAvailability(item);
          galleryScheduleToolActionHint(av);
          return av.enabled;
        },
        run: function (item) { return galleryOpenTool(item); },
      },
      // RÉINITIALISER LES MODIFICATIONS : supprime la version éditée (ou
      // l'édition `.edt`) et fait réapparaître l'image d'origine — JAMAIS de
      // bouton mort : désactivé ET EXPLIQUÉ quand le média ne porte aucune
      // édition (le serveur répondrait 404 edition_absent).
      // INDEX 1 : marqué par POSITION, comme l'action de l'outil.
      {
        id: 'reset-edits',
        label: 'Réinitialiser les modifications',
        isEnabled: function (item) {
          var av = galleryResetAvailability(item);
          galleryScheduleResetActionHint(av);
          return av.enabled;
        },
        run: function (item) { return galleryResetEdits(item); },
      },
      // SAUVEGARDE (INDEX 2) : parité avec « Exporter » du pack ComfyUI — le
      // bouton DEMANDE le format au moment d'enregistrer. IMAGE → la modale
      // d'export s'ouvre (pré-remplie avec la préférence locale, cible = CE
      // média) ; VIDÉO / AUDIO → téléchargement direct (aucune conversion
      // possible). Le libellé (`Télécharger…` / `Télécharger`) et l'explication
      // sont posés après rendu par `galleryApplyDownloadFormatLabels` (le
      // libellé dépend du TYPE du média affiché, inconnu à la déclaration).
      // Jamais de bouton mort : sans média, désactivé ET EXPLIQUÉ.
      {
        id: 'download',
        label: 'Télécharger',
        isEnabled: function (item) {
          var av = galleryDownloadActionAvailability(item);
          galleryScheduleDownloadActionHint(av);
          return av.enabled;
        },
        run: function (item) { return gallerySaveItem(item); },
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
      // CHOIX DU FORMAT D'EXPORT (modale) : ouvre la modale « Format du fichier »
      // depuis le panneau d'infos — le choix de format n'est plus enterré en bas
      // de la colonne de gauche. JAMAIS de bouton mort : désactivé ET EXPLIQUÉ
      // quand aucun média n'est affiché (title + aria-label posés après rendu).
      // Dernière action : INDEX 5 (les index 0 et 1 restent ceux de l'outil et
      // de la réinitialisation).
      //
      // DÉCISION (deux voies assumées, libellés qui ne se contredisent pas) :
      //   • index 2 « Télécharger… » = SAUVEGARDER le média affiché (IMAGE →
      //     dialogue de format, cible = CE média) ;
      //   • index 5 « Exporter… » = OUVRIR le CHOIX DU FORMAT de la CIBLE
      //     (sélection groupée / file d'export), utile même quand plusieurs
      //     médias sont sélectionnés. Les deux ouvrent la MÊME modale, avec la
      //     même source de vérité (`galleryState.exportFormat`) — aucune
      //     contradiction possible.
      {
        id: 'exporter',
        label: GALLERY_EXPORT_ACTION_LABEL,
        isEnabled: function (item) {
          var av = galleryExportActionAvailability(item);
          galleryScheduleExportActionHint(av);
          return av.enabled;
        },
        run: function () { return galleryOpenExportModal(); },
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
  // Boutons HÔTE de la vue « affichage grand » (✕ ⤓ ★ ⛶) : liés UNE fois, si
  // le conteneur #gallery-zoom-view existe (idempotent, null-safe).
  galleryZoomBindControls();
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
  galleryBindEditorControls();
  // Capacités serveur (dont `minipaint` — outil externe — et `edits` pour
  // l'ancien éditeur dormant) : chargées tôt pour que l'action « Éditer »
  // (outil externe) soit active dès la première sélection (sinon elle resterait
  // désactivée à tort). Silencieux en échec : le bouton reste alors désactivé
  // ET expliqué.
  galleryPrimeEditCapabilities();
  galleryPrimeToolCapabilities();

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
      // PILE DE BADGES (phase 3 de l'alignement sur la galerie du pack) :
      // créneau BAS-DROITE, en colonne. Trois boutons marqués
      // `data-holaf-action` → la brique émet onAction() SANS changer la
      // sélection ni ouvrir la visionneuse d'elle-même.
      //   1. 🔍 afficher en grand (parité pack : « miniatures > grand > plein
      //      écran ») ;
      //   2. ⛶ plein écran (badge équivalent de celui du pack) ;
      //   3. ⭐ favori — spécificité WEB conservée, posée EN DERNIER pour
      //      rester dans le coin bas-droite où elle vit historiquement.
      // La barre d'actions au survol (⤓ 🗑 ♻ ✖) garde le coin haut-droite et
      // le badge de TYPE reste en bas-gauche : aucun chevauchement.
      // DÉCISION : ✎ (miniPaint) n'est PAS un badge de tuile — l'outil ouvre
      // une nouvelle fenêtre et sa disponibilité dépend du serveur (un badge
      // désactivé-expliqué sur une tuile serait illisible) ; l'action vit dans
      // le panneau d'infos.
      var badges = document.createElement('div');
      badges.className = 'gallery-cell-badges';
      // 🔍 « Afficher en grand » (même chemin que le double-clic / Entrée).
      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'gallery-cell-open';
      open.dataset.holafAction = 'zoom';
      open.textContent = '🔍';
      open.title = 'Afficher en grand (Entrée)';
      open.setAttribute('aria-label', 'Afficher en grand');
      badges.appendChild(open);
      // ⛶ « Plein écran » (overlay de la brique, comme le badge du pack).
      var fullscreen = document.createElement('button');
      fullscreen.type = 'button';
      fullscreen.className = 'gallery-cell-fullscreen';
      fullscreen.dataset.holafAction = 'fullscreen';
      fullscreen.textContent = '⛶';
      fullscreen.title = 'Plein écran';
      fullscreen.setAttribute('aria-label', 'Plein écran');
      badges.appendChild(fullscreen);
      // ÉTOILE de FAVORI (« à exposer ») : toujours visible quand le média est
      // favori, sinon discrète (comme la case à cocher).
      var fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'gallery-cell-fav';
      fav.dataset.holafAction = 'favorite';
      fav.textContent = '☆';
      fav.title = 'Marquer comme favori';
      fav.setAttribute('aria-label', 'Marquer comme favori');
      badges.appendChild(fav);
      el.appendChild(badges);
      var actions = document.createElement('div');
      actions.className = 'gallery-cell-actions';
      // Titre HONNÊTE de l'action ⤓ : pour une IMAGE il annonce le dialogue de
      // format (« Télécharger… »), pour une vidéo/un audio le téléchargement
      // direct. Le titre DÉFINITIF est posé par `galleryCellApplyDownloadTitle`
      // dans `update` (le média n'est pas connu ici) ; cette valeur de départ
      // n'est qu'un repli neutre.
      actions.appendChild(makeAction('download', '⤓', gallerySaveTitle(null)));
      actions.appendChild(makeAction('delete', '🗑', 'Mettre à la corbeille'));
      actions.appendChild(makeAction('restore', '♻', 'Restaurer'));
      actions.appendChild(makeAction('purge', '✖', 'Supprimer définitivement'));
      el.appendChild(actions);
      el._gImg = img;
      el._gPh = ph;
      el._gBadge = badge;
      el._gCheck = check;
      el._gTrash = trash;
      el._gBadges = badges;
      el._gOpen = open;
      el._gFullscreen = fullscreen;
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
      // Action ⤓ : son titre dit le FORMAT réellement téléchargé (recalculé à
      // chaque (re)liaison — la préférence d'export a pu changer entre-temps).
      galleryCellApplyDownloadTitle(el);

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
  // Deux chemins mènent à l'« affichage grand » : le DOUBLE-CLIC sur une tuile
  // (`dblclick`) et la touche ENTRÉE sur la tuile courante (`activate`, émis par
  // la brique HolafGrid). La touche Entrée est AUSSI interceptée par l'hôte
  // avant délégation (défense en profondeur), mais le contrat de la brique est
  // honoré ici : sans cela l'activation clavier resterait muette.
  if (!item) return;
  if (kind !== 'dblclick' && kind !== 'activate') return;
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
  if (actionId === 'download') gallerySaveItem(item);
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
  // 🔍 « Afficher en grand » : EXACTEMENT le chemin du double-clic sur la
  // tuile (`galleryOnActivate`) → vue zoom de la colonne centrale, jamais un
  // overlay modal. La sélection n'est pas touchée (la brique traite
  // `data-holaf-action` comme une ACTION, pas comme un clic de cellule).
  else if (actionId === 'zoom') galleryOnActivate(item, index, 'dblclick');
  // ⛶ « Plein écran » : overlay par défaut de la brique HolafLightbox, ouvert
  // directement depuis la tuile (parité avec le badge du pack).
  else if (actionId === 'fullscreen') galleryActivateFullscreen(item, index);
  // Tout autre actionId (inconnu) est ignoré EN SILENCE : un badge retiré ou
  // renommé ne doit ni lever d'exception ni perturber la sélection.
}

/**
 * Ouvre le PLEIN ÉCRAN depuis une TUILE (badge ⛶). L'item et ses voisins sont
 * garantis chargés avant l'ouverture, comme pour la vue zoom.
 * @param {object} item
 * @param {number} index
 */
function galleryActivateFullscreen(item, index) {
  if (!item) return;
  var idx = (typeof index === 'number' && index >= 0) ? index : galleryState.lightboxIndex;
  if (typeof idx === 'number' && idx >= 0) galleryState.lightboxIndex = idx;
  galleryEnsureItem(idx).then(function () {
    if (galleryState.collection && typeof idx === 'number' && idx >= 0) {
      galleryState.collection.ensureRange(Math.max(0, idx - 1), idx + GALLERY_PREFETCH);
    }
    galleryLightboxOpenFullscreen(item);
  });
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
  // ÉDITION (P3) : quand le média porte une édition, l'image affichée est
  // l'APERÇU rendu hors requête (`GET /preview`), dont le STATUT est lu
  // réellement (200 / 202 → réessai BORNÉ / 503 → message). Sans édition :
  // comportement historique inchangé (`/download` direct dans un <img>).
  if (item.kind === 'image' && item.has_edits) return galleryLightboxRenderEdited(ctx, item);
  var img = document.createElement('img');
  img.className = 'gallery-lightbox-img';
  img.draggable = false;
  img.alt = item.filename || '';
  // VUE ZOOM (conteneur fourni) : le double-clic sur l'IMAGE ouvre le PLEIN
  // ÉCRAN (la brique a désactivé son propre double-clic zoom dans cette vue,
  // cf. viewportOptions). Dans l'overlay plein écran, la brique garde son
  // double-clic de zoom. Jamais sur la vidéo ni l'audio.
  galleryBindZoomImageDblclick(img, item, ctx);
  img.onload = function () { ctx.onReady({ width: img.naturalWidth, height: img.naturalHeight }); };
  img.onerror = function () { ctx.onReady({}); };
  img.src = galleryDownloadUrl(item);
  container.appendChild(img);
  return {
    el: img,
    destroy: function () {
      img.onload = null; img.onerror = null;
      img.ondblclick = null;
      img.removeAttribute('src');
      if (img.parentNode) img.parentNode.removeChild(img);
    },
  };
}

/**
 * Branche le DOUBLE-CLIC de l'image → PLEIN ÉCRAN, uniquement dans la vue
 * « affichage grand » (`ctx.mode === 'zoom'`). Ailleurs (overlay par défaut de
 * la brique), rien n'est posé : le double-clic y reste le zoom du viewport.
 */
function galleryBindZoomImageDblclick(img, item, ctx) {
  if (!img || !item || !ctx) return;
  if (ctx.mode !== 'zoom') return;
  img.ondblclick = function (e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    return galleryLightboxOpenFullscreen(item);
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
    // Le panneau d'infos SUIT l'image affichée (parité avec la galerie du pack).
    galleryLightboxSyncInfoPane(p && p.item);
  });
  lb.on('open', function (p) {
    // On mémorise l'item courant (les contrôles hôte ne dépendent PAS de
    // lightbox.current() qui, chez nous, s'appuie sur getIndex() — l'hôte fait
    // autorité sur l'index).
    if (p && p.item) galleryState.lightboxItem = p.item;
    // ⤓ + ★ : injectés dans l'overlay créé par la brique (on NE modifie PAS la
    // brique — on ajoute des boutons hôte dans son overlay). Sans effet dans la
    // vue zoom (conteneur fourni) : ses boutons sont déjà dans le HTML.
    galleryInjectLightboxControls();
    galleryUpdateLightboxFavorite();
    galleryLightboxSyncInfoPane(p && p.item);
  });
  lb.on('close', function () {
    // `close` est AUSSI émis quand on referme le PLEIN ÉCRAN ouvert AU-DESSUS
    // de la vue zoom (la vue zoom reste alors ouverte) → on ne restaure l'état
    // de la grille que lorsque la visionneuse est réellement fermée.
    if (lb.isOpen()) return;
    galleryLightboxRestoreGridState();
  });
}

/**
 * Conteneur de la vue « affichage grand » (colonne centrale), s'il existe.
 * NULL-SAFE : les fixtures jsdom minimalistes ne le fournissent pas → la
 * visionneuse retombe sur l'overlay par défaut de la brique.
 */
function galleryZoomViewEl() {
  try { return document.getElementById('gallery-zoom-view'); } catch (e) { return null; }
}

/**
 * Ouvre le PLEIN ÉCRAN (overlay par défaut de la brique HolafLightbox) sur
 * `item` (défaut : l'item affiché par la visionneuse). Appelé par le bouton
 * ⛶ de la vue zoom, par le double-clic sur l'image zoomée et par Ctrl/⌘+Entrée
 * dans la grille.
 */
function galleryLightboxOpenFullscreen(item) {
  var lb = galleryState.lightbox;
  if (!lb || typeof lb.openFullscreen !== 'function') return Promise.resolve(false);
  var target = item || galleryLightboxCurrentItem();
  if (!target) return Promise.resolve(false);
  if (typeof lb.mode === 'function' && lb.mode() === 'fullscreen') return Promise.resolve(true);
  return Promise.resolve(lb.openFullscreen(target));
}

/**
 * Referme la vue courante : plein écran → vue zoom, vue zoom → grille. C'est
 * `back()` de la brique (jamais `close()`, qui écarterait aussi la vue zoom) —
 * Échap emprunte exactement le même chemin (lb.handleKey).
 */
function galleryLightboxBack() {
  var lb = galleryState.lightbox;
  if (!lb || typeof lb.back !== 'function') return false;
  return lb.back();
}

/** Item AFFICHÉ par la visionneuse (mémorisé sur open/navigate, sinon brique). */
function galleryLightboxCurrentItem() {
  if (galleryState.lightboxItem) return galleryState.lightboxItem;
  var lb = galleryState.lightbox;
  if (lb && typeof lb.current === 'function') {
    try { return lb.current(); } catch (e) { return null; }
  }
  return null;
}

/**
 * Lie les 4 boutons HÔTE de la vue « affichage grand » (#gallery-zoom-close ✕,
 * #gallery-zoom-favorite ★, #gallery-zoom-download ⤓, #gallery-zoom-fullscreen ⛶).
 * IDEMPOTENT (un seul branchement par bouton, marqué par une classe) et
 * NULL-SAFE (fixtures sans #gallery-zoom-view).
 */
function galleryZoomBindControls() {
  var zoomEl = galleryZoomViewEl();
  if (!zoomEl) return;
  var closeBtn = zoomEl.querySelector('#gallery-zoom-close');
  if (closeBtn && !closeBtn.classList.contains('is-bound')) {
    closeBtn.classList.add('is-bound');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      galleryLightboxBack();
    });
  }
  var favBtn = zoomEl.querySelector('#gallery-zoom-favorite');
  if (favBtn && !favBtn.classList.contains('is-bound')) {
    favBtn.classList.add('is-bound');
    favBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      galleryLightboxToggleFavorite();
    });
  }
  var dlBtn = zoomEl.querySelector('#gallery-zoom-download');
  if (dlBtn && !dlBtn.classList.contains('is-bound')) {
    dlBtn.classList.add('is-bound');
    dlBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var cur = galleryLightboxCurrentItem();
      if (cur) gallerySaveItem(cur);
    });
  }
  var fsBtn = zoomEl.querySelector('#gallery-zoom-fullscreen');
  if (fsBtn && !fsBtn.classList.contains('is-bound')) {
    fsBtn.classList.add('is-bound');
    fsBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      galleryLightboxOpenFullscreen(galleryLightboxCurrentItem());
    });
  }
}

/** Le panneau d'infos SUIT l'image affichée par la visionneuse. */
function galleryLightboxSyncInfoPane(item) {
  var pane = galleryState.infoPane;
  if (!pane || !item) return;
  if (typeof pane.show !== 'function') return;
  try { pane.show(item); } catch (e) { /* ignore */ }
}

/**
 * Retour à la GRILLE (plus aucune vue de visionneuse ouverte) : le panneau
 * d'infos reflète de nouveau la SÉLECTION de la grille — fiche du média quand
 * un seul est sélectionné, état « sélectionnez un média » sinon (exactement le
 * comportement de galleryOnSelectionChange). La grille, elle, n'a jamais été
 * masquée (la vue zoom est un calque absolu) : rien à ré-afficher.
 */
function galleryLightboxRestoreGridState() {
  var pane = galleryState.infoPane;
  if (pane) {
    var ids = galleryState.selectionIds || [];
    var items = gallerySelectedItems();
    try {
      if (ids.length === 1 && items && items.length === 1 && typeof pane.show === 'function') {
        pane.show(items[0]);
      } else if (typeof pane.clear === 'function') {
        pane.clear();
      }
    } catch (e) { /* ignore */ }
  }
  galleryUpdateLightboxFavorite();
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
          if (cur) gallerySaveItem(cur);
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
 * Touche « Suppr » dans la visionneuse (vue zoom OU plein écran) : envoie
 * l'item AFFICHÉ par la visionneuse à la corbeille (suppression DOUCE,
 * réversible) APRÈS CONFIRMATION, puis enchaîne sur l'image SUIVANTE.
 *
 * Choix documentés :
 *   - CONFIRMATION demandée (galleryConfirm) : depuis la visionneuse, l'item
 *     visé n'est pas la sélection de la grille — un appui accidentel ne doit
 *     pas retirer un média en silence (parité avec la galerie du pack) ;
 *   - la cible est l'item COURANT de la visionneuse, jamais la sélection ;
 *   - `permanent` (Maj+Suppr) = PURGE définitive de l'item affiché (même
 *     route que l'action « Supprimer définitivement » : AppAlbums
 *     .purgeItemWarned si présent — qui prévient « figure dans N album(s) » —
 *     sinon galleryPurgeItem) ; elle demande elle-même sa confirmation ;
 *   - si l'item supprimé était le DERNIER, on recule sur le précédent ;
 *   - si c'était le SEUL média, la visionneuse se ferme proprement ;
 *   - en cas d'échec : toast d'erreur (par galleryDeleteItem) et AUCUNE
 *     navigation — la visionneuse reste sur l'image courante ;
 *   - la touche est gérée par l'HÔTE (la brique lightbox ne connaît pas
 *     « Suppr » et n'est PAS modifiée). L'auto-répétition est ignorée : pas de
 *     suppressions en chaîne si la touche reste enfoncée.
 */
function galleryLightboxDeleteCurrent(permanent) {
  var lb = galleryState.lightbox;
  if (!lb || !lb.isOpen()) return Promise.resolve(false);
  var item = galleryLightboxCurrentItem();
  if (!item || galleryState.busy) return Promise.resolve(false);
  var name = item.filename || ('média #' + item.id);

  // Maj+Suppr = suppression DÉFINITIVE de l'item affiché.
  if (permanent) {
    return galleryLightboxPurgeCurrent(item);
  }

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
  return new Promise(function (resolve) {
    galleryConfirm('Mettre à la corbeille',
      'Mettre « ' + name + ' » à la corbeille ?', function (ok) {
        if (!ok) { resolve(false); return; }
        resolve(galleryDeleteItem(item).then(function (done) {
          if (!done) return false; // échec : toast déjà affiché, on NE navigue pas
          galleryLightboxResyncAfterRemoval(target);
          return true;
        }));
      });
  });
}

/**
 * Purge DÉFINITIVE de l'item AFFICHÉ par la visionneuse (Maj+Suppr). La
 * confirmation (et l'avertissement « figure dans N album(s) public(s) ») sont
 * portés par AppAlbums.purgeItemWarned / galleryPurgeItem : on ne demande pas
 * une seconde fois. Après succès, la visionneuse se resynchronise sur ce qu'il
 * reste (ou se ferme s'il n'y a plus rien).
 */
function galleryLightboxPurgeCurrent(item) {
  if (!item) return Promise.resolve(false);
  var albumsApi = window.AppAlbums;
  var index = galleryLightboxIndexOf(item);
  var pending = (albumsApi && typeof albumsApi.purgeItemWarned === 'function')
    ? albumsApi.purgeItemWarned(item)
    : galleryPurgeItem(item);
  return Promise.resolve(pending).then(function (ok) {
    if (!ok) return false;
    galleryLightboxResyncAfterRemoval(index);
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

/**
 * Libellé VÉRIDIQUE du bouton de TÉLÉCHARGEMENT GROUPÉ (barre de sélection,
 * #gallery-action-download) : dès qu'une préférence d'export est active, le
 * bouton DIT le format réellement produit — la conversion n'est JAMAIS
 * silencieuse. Sans préférence : « Télécharger » (original, inchangé).
 *
 * La sauvegarde UNITAIRE (panneau d'infos, vue zoom, tuile ⤓) n'utilise plus
 * ce libellé : elle passe par un DIALOGUE de format (`gallerySaveLabel`).
 * PUR (l'état est passé en paramètre implicite : `galleryState.exportFormat`),
 * liste fermée de libellés.
 * @returns {string}
 */
function galleryDownloadLabel() {
  var fmt = galleryNormalizeExportFormat(galleryState.exportFormat);
  return fmt ? ('Télécharger en ' + galleryExportFormatLabel(fmt)) : 'Télécharger';
}

/**
 * Explication (title) qui ACCOMPAGNE le libellé du téléchargement GROUPÉ : elle
 * dit aussi ce que deviennent les vidéos et l'audio (jamais convertis, aucune
 * enveloppe de transcodage côté backend).
 * @returns {string}
 */
function galleryDownloadTitle() {
  var fmt = galleryNormalizeExportFormat(galleryState.exportFormat);
  if (!fmt) return 'Télécharger l\'original (aucune conversion)';
  return 'Télécharger en ' + galleryExportFormatLabel(fmt)
    + ' (vidéos et audio dans leur format d\'origine)';
}

/* ── SAUVEGARDE UNITAIRE : le format se choisit au moment d'enregistrer ──── */

/** Libellé du bouton de sauvegarde d'une IMAGE : les points de suspension
 * annoncent le dialogue de format qui suit (parité avec « Exporter » du pack
 * ComfyUI, où le bouton ouvre le choix du format). */
var GALLERY_SAVE_IMAGE_LABEL = 'Télécharger…';
/** Libellé du bouton de sauvegarde d'un média NON convertible (vidéo, audio) :
 * aucun dialogue, le fichier part directement dans son format d'origine. */
var GALLERY_SAVE_DIRECT_LABEL = 'Télécharger';
/** Raison annoncée pour une IMAGE : le dialogue de format va s'ouvrir. */
var GALLERY_SAVE_IMAGE_REASON = 'Choisir le format du fichier (PNG / JPG / WEBP / TIFF) avant l\'enregistrement';
/** Raison annoncée pour une VIDÉO / un AUDIO : téléchargement direct assumé. */
var GALLERY_SAVE_DIRECT_REASON = 'Format d\'origine, aucune conversion possible (vidéo et audio)';
/** Raison annoncée quand aucun média n'est affiché (jamais de bouton mort). */
var GALLERY_SAVE_DISABLED_REASON = 'Aucun média affiché : choisissez un média pour le télécharger.';

/**
 * La sauvegarde de CE média passe-t-elle par le DIALOGUE de format ? PUR.
 *
 * IMAGE seulement : la modale d'export choisit entre original, PNG, JPG, WEBP
 * et TIFF. Vidéo et audio n'ont AUCUNE conversion possible (le backend répond
 * 400) → ils partent directement, sans question inutile.
 * @param {object|null} item
 * @returns {boolean}
 */
function gallerySaveOpensFormatDialog(item) {
  return !!(item && item.kind === 'image');
}

/**
 * Libellé du bouton de SAUVEGARDE unitaire (panneau d'infos, bouton ⤓ de la
 * vue zoom, action rapide ⤓ des tuiles, ⤓ de l'overlay plein écran). PUR.
 * @param {object|null} item
 * @returns {string}
 */
function gallerySaveLabel(item) {
  return gallerySaveOpensFormatDialog(item) ? GALLERY_SAVE_IMAGE_LABEL : GALLERY_SAVE_DIRECT_LABEL;
}

/**
 * Explication (title / aria-label) de la sauvegarde unitaire : elle dit ce qui
 * va se passer — dialogue de format pour une image, téléchargement direct pour
 * une vidéo/un audio, et POURQUOI le bouton est grisé quand il n'y a rien à
 * sauvegarder. PUR.
 * @param {object|null} item
 * @returns {string}
 */
function gallerySaveReason(item) {
  if (!item) return GALLERY_SAVE_DISABLED_REASON;
  return gallerySaveOpensFormatDialog(item) ? GALLERY_SAVE_IMAGE_REASON : GALLERY_SAVE_DIRECT_REASON;
}

/**
 * Texte complet (title / aria-label) d'un bouton de sauvegarde unitaire :
 * « <libellé> — <raison> ». PUR.
 * @param {object|null} item
 * @returns {string}
 */
function gallerySaveTitle(item) {
  var label = gallerySaveLabel(item);
  var reason = gallerySaveReason(item);
  if (!label) return reason;
  if (!reason) return label;
  return label + ' — ' + reason;
}

/**
 * Applique le libellé + l'explication VÉRIDIQUES du bouton « Télécharger » à
 * TOUS les emplacements qui téléchargent un média : barre de sélection
 * (GROUPÉ : format préféré collant), panneau d'infos, bouton ⤓ de la vue
 * zoom, action rapide ⤓ des tuiles (UNITAIRE : le format se choisit dans la
 * modale pour une image). Appelé (1) après chaque rendu du panneau d'infos et
 * (2) à chaque changement de préférence d'export.
 * Aucune écriture HTML : `textContent`, `title` et `aria-label` seulement.
 */
function galleryApplyDownloadFormatLabels() {
  var label = galleryDownloadLabel();
  var fmt = galleryNormalizeExportFormat(galleryState.exportFormat);

  // 1) BARRE DE SÉLECTION (#gallery-action-download) : libellé + explication
  //    propres à une SÉLECTION (téléchargements multiples, sans ZIP).
  var bulkBtn = galleryById('gallery-action-download');
  if (bulkBtn) {
    bulkBtn.textContent = '\u2913 ' + label;
    bulkBtn.title = fmt
      ? ('Télécharger la sélection (images converties en ' + galleryExportFormatLabel(fmt)
         + ', autres types dans leur format d\'origine)')
      : 'Télécharger les originaux sélectionnés';
  }

  // 2) PANNEAU D'INFOS : bouton marqué par POSITION lors du rendu
  //    (`data-gallery-download-action`, posé par galleryApplyToolActionHint).
  //    La sauvegarde est UNITAIRE : son libellé suit le TYPE du média affiché
  //    (« Télécharger… » pour une image → dialogue de format ; « Télécharger »
  //    pour une vidéo/un audio → téléchargement direct).
  var paneItem = galleryCurrentItem();
  var paneLabel = gallerySaveLabel(paneItem);
  var paneTitle = gallerySaveTitle(paneItem);
  var paneBtn = null;
  try {
    paneBtn = document.querySelector(
      '#gallery-info .holaf-infopane-actions--footer [data-gallery-download-action=\'1\']');
  } catch (e) { paneBtn = null; }
  if (paneBtn) {
    paneBtn.textContent = paneLabel;
    paneBtn.title = paneTitle;
    paneBtn.setAttribute('aria-label', paneTitle);
  }

  // 3) VUE ZOOM : le glyphe ⤓ reste ; le title / aria-label disent ce que le
  //    clic va faire (modale de format pour une image, direct sinon).
  var zoomItem = galleryLightboxCurrentItem() || paneItem;
  var zoomLabel = gallerySaveLabel(zoomItem);
  var zoomTitle = gallerySaveTitle(zoomItem);
  var zoomBtn = null;
  try { zoomBtn = document.querySelector('#gallery-zoom-download'); } catch (e) { zoomBtn = null; }
  if (zoomBtn) {
    zoomBtn.title = zoomTitle;
    zoomBtn.setAttribute('aria-label', zoomLabel);
  }

  // 4) TUILES : l'action rapide ⤓ (data-holaf-action) — chaque tuile DIT ce que
  //    SON média va produire, sans re-rendre la grille virtualisée (les cellules
  //    déjà montées sont mises à jour sur place ; les suivantes naissent avec
  //    le bon titre).
  var tiles = null;
  try { tiles = document.querySelectorAll('#gallery-grid [data-holaf-action="download"]'); } catch (e) { tiles = null; }
  if (tiles) {
    for (var i = 0; i < tiles.length; i++) {
      // Le bouton ⤓ vit DANS la cellule : le média est porté par l'ancêtre
      // `.gallery-cell` (`_gItem`, posé par `update`).
      var tileItem = tiles[i]._gItem || null;
      if (!tileItem && typeof tiles[i].closest === 'function') {
        var cell = tiles[i].closest('.gallery-cell');
        tileItem = (cell && cell._gItem) || null;
      }
      var tileTitle = gallerySaveTitle(tileItem);
      tiles[i].title = tileTitle;
      tiles[i].setAttribute('aria-label', tileTitle);
    }
  }
}

/** Applique le titre ⤓ à la cellule (re)liée (create ET update de la cellule). */
function galleryCellApplyDownloadTitle(el) {
  if (!el || !el._gActions) return;
  var b = null;
  try { b = el._gActions.querySelector('[data-holaf-action="download"]'); } catch (e) { b = null; }
  if (!b) return;
  var title = gallerySaveTitle(el._gItem || null);
  b.title = title;
  b.setAttribute('aria-label', title);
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
  if (hint) hint.textContent = galleryExportHintText(fmt, usesQuality);
  galleryUpdateExportQueueHint();

  // Les boutons « Télécharger » (barre de sélection, panneau d'infos, vue zoom,
  // tuiles) DISENT le format appliqué (une seule source de vérité : l'état, pas
  // le libellé d'un contrôle) — plus aucune conversion silencieuse.
  galleryApplyDownloadFormatLabels();
}

/**
 * Texte d'aide de la modale : ce que l'export va RÉELLEMENT produire pour la
 * cible courante (sélection, sinon média affiché).
 *
 * Cas particulier DIT explicitement : une cible sans AUCUNE image (vidéos et/ou
 * audio seulement) — le backend ne convertit ni les unes ni les autres, la
 * modale ne doit donc pas promettre « Images reconverties en X ».
 *
 * @param {string} fmt format normalisé (`''` = original)
 * @param {boolean} usesQuality le format accepte-t-il une qualité ?
 * @returns {string}
 */
function galleryExportHintText(fmt, usesQuality) {
  if (!fmt) return 'Fichiers téléchargés tels quels (aucune conversion).';
  var targets = galleryExportTargetItems();
  var convertible = 0;
  for (var i = 0; i < targets.length; i++) {
    if (galleryExportAppliesTo(targets[i], fmt)) convertible++;
  }
  if (targets.length && convertible === 0) {
    return 'Aucune image dans la cible : les vidéos et l\'audio sont téléchargés dans leur '
      + 'format d\'origine (' + galleryExportFormatLabel(fmt) + ' ne s\'applique qu\'aux images).';
  }
  return 'Images reconverties en ' + galleryExportFormatLabel(fmt)
    + (usesQuality ? ' (qualité ' + galleryState.exportQuality + ')' : '')
    + ' ; vidéos et audio téléchargés dans leur format d\'origine.';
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
 * Items concernés par la modale : la CIBLE ÉPINGLÉE (sauvegarde unitaire
 * depuis le panneau d'infos, la vue zoom ou une tuile), sinon la SÉLECTION,
 * sinon le média AFFICHÉ (panneau d'infos / visionneuse). Un export sans cible
 * ne s'ouvre pas.
 */
function galleryExportTargetItems() {
  var pinned = galleryState.exportTargets;
  if (pinned && pinned.length) return pinned.slice();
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
 *
 * @param {object|Array<object>} [target] CIBLE EXPLICITE (média ou liste de
 *        médias) : la sauvegarde UNITAIRE d'une image épingle ainsi SON média
 *        même si d'autres sont sélectionnés. Omis → cible par défaut
 *        (sélection, sinon média affiché).
 * @returns {object|null} contrôleur de la modale
 */
function galleryOpenExportModal(target) {
  var pinned = null;
  if (Object.prototype.toString.call(target) === '[object Array]') {
    pinned = target.filter(Boolean);
  } else if (target) {
    pinned = [target];
  }
  galleryState.exportTargets = (pinned && pinned.length) ? pinned : null;
  var modalApi = window.HolafModal;
  if (!modalApi || typeof modalApi.open !== 'function') {
    galleryState.exportTargets = null;
    galleryToast('Modale indisponible (vendor/holaf).', 'error');
    return null;
  }
  var items = galleryExportTargetItems();
  if (!items.length) {
    galleryState.exportTargets = null;
    galleryToast('Sélectionnez un média (ou affichez-le) pour l\'exporter.', 'info');
    return null;
  }
  if (galleryState.exportModal) {
    try { galleryState.exportModal.close(); } catch (e) { /* ignore */ }
    galleryState.exportModal = null;
  }
  var tpl = galleryById('gallery-export-template');
  if (!tpl || !tpl.content || typeof tpl.content.cloneNode !== 'function') {
    galleryState.exportTargets = null;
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
    onClose: function () {
      galleryState.exportModal = null;
      galleryState.exportTargets = null;
    },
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
 * SAUVEGARDE UNITAIRE d'un média (action « Télécharger… » du panneau d'infos,
 * bouton ⤓ de la vue zoom, action rapide ⤓ d'une tuile, ⤓ de l'overlay plein
 * écran).
 *
 * PARITÉ avec la galerie ComfyUI, où le bouton d'export ouvre le DIALOGUE de
 * format : pour une IMAGE on ouvre la modale « Format du fichier » (déjà
 * pré-remplie avec `galleryState.exportFormat`, cible = CE média) au lieu de
 * télécharger en silence. Pour une VIDÉO ou un AUDIO, aucune conversion n'est
 * possible (le backend répondrait 400) : téléchargement direct.
 *
 * Repli : si la modale n'a pas pu s'ouvrir (brique vendor ou modèle
 * introuvable), on télécharge quand même l'original — le clic ne reste JAMAIS
 * sans effet.
 *
 * @param {object|null} item
 * @returns {string|null} URL téléchargée, ou null si la modale a pris la main
 */
function gallerySaveItem(item) {
  if (!item) return null;
  if (gallerySaveOpensFormatDialog(item)) {
    var ctrl = galleryOpenExportModal(item);
    if (ctrl) return null; // la modale enfilera le fichier à la validation
  }
  return galleryDownloadItem(item);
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
    // OUTIL EXTERNE (miniPaint) ouvert DANS L'OVERLAY de repli : Échap ferme
    // l'overlay, tout le reste des raccourcis de la grille est neutralisé (le
    // clavier appartient à l'iframe — on ne supprime pas un média pendant
    // qu'on édite). En mode NOUVELLE FENÊTRE, le clavier de l'onglet reste
    // celui de la galerie (l'éditeur a le sien).
    var mpTool = galleryState.minipaint;
    if (mpTool && mpTool.open && mpTool.mode === 'overlay') {
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        galleryCloseTool();
      }
      return;
    }
    // ÉDITEUR ouvert : Échap ferme le panneau, le reste des raccourcis de la
    // grille/visionneuse est neutralisé (pas de suppression en pleine édition).
    if (galleryState.editor && galleryState.editor.open) {
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        // P-UI2 : le picker se ferme D'ABORD ; le panneau reste ouvert.
        if (galleryState.editor.picker && galleryState.editor.picker.open) {
          galleryEditorSetPickerOpen(false);
          return;
        }
        galleryCloseEditor();
        return;
      }
      // Raccourcis du VIEWPORT (zoom/pan) : ignorés dans un champ de saisie.
      if (galleryIsInputFocused(e)) return;
      if (galleryEditorHandleViewportKey(e)) e.preventDefault();
      return;
    }
    if (galleryIsInputFocused(e)) return;
    var t = e && e.target;
    // Garde STRICT (cases à cocher et radios inclus) pour Suppr / Entrée : une
    // case focalisée garde son clavier (le navigateur l'active lui-même).
    if ((e.key === 'Delete' || e.key === 'Enter') && galleryIsFieldFocused(e)) return;
    // Espace sur la CASE À COCHER focalisée : le navigateur gère nativement le
    // toggle (il émet un click → la brique met la sélection à jour). Ne pas le
    // traiter ici, sinon double toggle (clavier hôte + activation native).
    if (e.key === ' ' && t && t.classList && t.classList.contains('gallery-cell-check')) return;
    var lb = galleryState.lightbox;
    if (lb && lb.isOpen()) {
      // « Suppr » = corbeille de l'item AFFICHÉ (avec confirmation) ;
      // « Maj+Suppr » = purge définitive du même item. Touches gérées par
      // l'hôte : la brique lightbox ne les connaît pas (on ne la modifie pas).
      if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) galleryLightboxDeleteCurrent(!!e.shiftKey);
        return;
      }
      // Entrée = vue zoom, Ctrl/⌘+Entrée = plein écran, Échap = back(),
      // flèches = navigation, +/−/0 = zoom : tout est déjà dans la brique.
      if (lb.handleKey(e)) e.preventDefault();
      return;
    }
    var grid = galleryState.grid;
    // GRILLE — Entrée = vue « affichage grand », Ctrl/⌘+Entrée = plein écran.
    // Intercepté AVANT la délégation à la brique (qui consomme Entrée en
    // `activate`) ; galleryOnActivate accepte AUSSI `activate` (défense en
    // profondeur). Un BOUTON focalisé (case, étoile, action de tuile) n'est pas
    // détourné : le navigateur l'active nativement.
    if (e.key === 'Enter' && !e.altKey) {
      var tagName = t && t.tagName ? String(t.tagName).toLowerCase() : '';
      if (tagName === 'button' || tagName === 'a') return;
      e.preventDefault();
      galleryOpenFromGrid(!!(e.ctrlKey || e.metaKey));
      return;
    }
    // GRILLE — Suppr = corbeille de la SÉLECTION, Maj+Suppr = purge définitive.
    // Sans sélection : AUCUN appel (ni requête, ni confirmation). L'auto-
    // répétition est ignorée (pas de suppressions en chaîne).
    if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var selIds = galleryState.selectionIds || [];
      if (!selIds.length) return;
      e.preventDefault();
      if (e.repeat) return;
      if (e.shiftKey) galleryPurgeSelectionFromKeyboard();
      else galleryBulkDelete();
      return;
    }
    // Ctrl+A (tout sélectionner) reste HORS PÉRIMÈTRE : le web n'a pas de zone
    // de texte éditable dans le panneau d'infos (prompt/workflow sont en lecture
    // seule, copiables par bouton) → le raccourci navigateur reste natif.
    if (grid && grid.selection && grid.selection.handleKey(e)) e.preventDefault();
  };
  document.addEventListener('keydown', galleryKeyHandler);
}

/**
 * Ouvre la visionneuse sur l'item sous le CURSEUR clavier de la grille
 * (`grid.selection.anchor()`), ou sur le premier média s'il n'y en a pas.
 * `fullscreen` = true → PLEIN ÉCRAN direct (Ctrl/⌘+Entrée) ; sinon vue
 * « affichage grand » (Entrée).
 */
function galleryOpenFromGrid(fullscreen) {
  var col = galleryState.collection;
  var total = col ? (col.total || 0) : 0;
  if (!total) return Promise.resolve(false);
  var grid = galleryState.grid;
  var index = -1;
  if (grid && grid.selection && typeof grid.selection.anchor === 'function') {
    try { index = grid.selection.anchor(); } catch (e) { index = -1; }
  }
  if (typeof index !== 'number' || index < 0 || index >= total) index = 0;
  galleryState.lightboxIndex = index;
  return galleryEnsureItem(index).then(function () {
    var item = col.at(index);
    if (!item) return false;
    if (typeof col.ensureRange === 'function') {
      col.ensureRange(Math.max(0, index - 1), index + GALLERY_PREFETCH);
    }
    var lb = galleryState.lightbox;
    if (!lb) return false;
    if (fullscreen) return galleryLightboxOpenFullscreen(item);
    return lb.openZoom(item);
  });
}

/** Maj+Suppr dans la GRILLE : purge DÉFINITIVE de la sélection (déjà confirmée). */
function galleryPurgeSelectionFromKeyboard() {
  var api = window.AppAlbums;
  if (api && typeof api.bulkPurgeWarned === 'function') return api.bulkPurgeWarned();
  return galleryBulkPurge();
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

/* ══════════════════════════════════════════════════════════════════════════
 * ÉDITION D'IMAGE (P3) — panneau plein écran + aperçu rendu hors requête
 * ──────────────────────────────────────────────────────────────────────────
 * Contrat serveur (backend/routes/media.py + backend/media_render.py) :
 *   GET    /api/media/<id>/edits    → { edits, rev, updated_at, has_edits, render }
 *   PUT    /api/media/<id>/edits    → { edits, masks } (P3b/P3c)
 *   DELETE /api/media/<id>/edits    → réinitialise (P3b)
 *   GET    /api/media/<id>/preview  → 200 PNG rendu | 202 render_pending | 503 render_failed
 *
 * Sans édition, l'aperçu EST l'original (/download) : comportement historique
 * inchangé. Le rendu n'est JAMAIS fait ici ni dans la requête : un PUT enfile
 * un job (media_render). L'UI affiche donc HONNÊTEMENT 200 / 202 (réessai
 * BORNÉ, jamais un spinner éternel) / 503 (message d'erreur renvoyé).
 *
 * Toutes les bornes et libellés de contrôles viennent de la brique
 * `window.HolafImageEditor.CONTROLS_EXPORT` — AUCUNE borne n'est recopiée ici
 * (les unités ×100 du pack ComfyUI n'ont aucune existence côté web).
 * ══════════════════════════════════════════════════════════════════════════ */

// Délai entre deux tentatives d'aperçu pendant un rendu (ms) et nombre MAXIMAL
// de tentatives : au-delà, l'état « trop long » est affiché avec un bouton
// « Réessayer » (jamais un spinner éternel). 24 × 2,5 s ≈ 60 s : le rendu mesuré
// d'un pipeline typique 12 Mpx prend ~38 s hors requête (backend/media_render).
var GALLERY_PREVIEW_RETRY_MS = 2500;
var GALLERY_PREVIEW_MAX_RETRY = 24;

// Aperçu LOCAL en direct (brique côté client) : débounce des mouvements de
// curseur (aucun appel serveur par mouvement) et côté max de la source réduite
// (le rendu client est une PRÉVISUALISATION ; le fichier final reste rendu par
// le serveur à pleine résolution).
var GALLERY_EDITOR_PREVIEW_DEBOUNCE = 120;
var GALLERY_EDITOR_PREVIEW_MAX_SIDE = 1024;

// P3e — RÉACTIVITÉ de l'aperçu (mesuré : rendu brique 1024×1024 = 63 ms pour
// 1 contrôle, 350 ms pour 4, 1,9 s pour 16 passes → inutilisable sur le thread
// principal). Le rendu part dans un WORKER module, à une résolution RÉDUITE
// pendant le mouvement, puis à la résolution d'aperçu après l'arrêt.
//   GALLERY_EDITOR_LIVE_FAST_SIDE      côté long de l'aperçu RAPIDE (jamais final)
//   GALLERY_EDITOR_LIVE_FINAL_DEBOUNCE délai d'arrêt → rendu PLEINE résolution
//                                      (mesuré : 180 ms = meilleur compromis entre
//                                      netteté et reprise du geste sans à-coup)
//   GALLERY_EDITOR_WORKER_URL          Worker module du front (fichier statique)
var GALLERY_EDITOR_LIVE_FAST_SIDE = 384;
var GALLERY_EDITOR_LIVE_FINAL_DEBOUNCE = 180;
var GALLERY_EDITOR_WORKER_URL = '/js/holaf-image-editor-worker.js';
// P-UI3b — REPLI SANS Worker : le rendu synchrone coûte 350 ms (4 contrôles) à
// 1,9 s (16 passes) sur 1024×1024 sur le fil principal. Le délai d'arrêt est
// donc ALLONGÉ quand le Worker a échoué (jamais un calcul par mouvement).
var GALLERY_EDITOR_FALLBACK_DEBOUNCE = 180;

// Suivi BORNÉ du rendu hors requête après un enregistrement (GET /edits).
var GALLERY_EDITOR_RENDER_POLL_MS = 1500;
var GALLERY_EDITOR_RENDER_POLL_MAX = 40;

// Libellés FR des contrôles (les ids viennent du `.edt` / de CONTROLS_EXPORT).
var GALLERY_EDIT_CONTROL_LABELS = {
  brightness: 'Luminosité',
  contrast: 'Contraste',
  saturation: 'Saturation',
  hue: 'Teinte',
  blur: 'Flou',
  pixelate: 'Pixellisation',
  vignette: 'Vignette',
  sharpen: 'Netteté',
  mask: 'Masque',
};
var GALLERY_EDIT_ZONE_LABELS = {
  all: 'Toutes les zones',
  shadows: 'Ombres',
  midtones: 'Tons moyens',
  highlights: 'Hautes lumières',
};

function galleryEditControlLabel(type) {
  return GALLERY_EDIT_CONTROL_LABELS[type] || String(type || 'Contrôle');
}

function galleryEditZoneLabel(zone) {
  return GALLERY_EDIT_ZONE_LABELS[zone] || String(zone || '');
}

/** Définition d'un contrôle dans la brique (bornes du MODÈLE + displayScale). */
function galleryEditorDef(type) {
  var api = window.HolafImageEditor;
  var list = (api && api.CONTROLS_EXPORT && Array.isArray(api.CONTROLS_EXPORT.controls))
    ? api.CONTROLS_EXPORT.controls : [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].id === type) return list[i];
  }
  return null;
}

/** Bloc `CONTROLS_EXPORT` (seule source des bornes/types/limites côté web). */
function galleryEditorExport() {
  var api = window.HolafImageEditor;
  return (api && api.CONTROLS_EXPORT && typeof api.CONTROLS_EXPORT === 'object')
    ? api.CONTROLS_EXPORT : null;
}

/** Capacités d'édition annoncées par le serveur (GET /export/capabilities). */
function galleryEditCapability() {
  var caps = galleryState.exportCapabilities;
  return (caps && caps.edits && typeof caps.edits === 'object') ? caps.edits : null;
}

/**
 * Capacités de l'OUTIL EXTERNE (miniPaint) annoncées par le serveur
 * (`GET /api/media/export/capabilities` → bloc `minipaint`).
 *
 * `{enabled, url, lang, available, formats}` ou `null` si le serveur n'annonce
 * rien (serveur plus ancien, réponse en erreur).
 */
function galleryToolCapability() {
  var caps = galleryState.exportCapabilities;
  return (caps && caps.minipaint && typeof caps.minipaint === 'object') ? caps.minipaint : null;
}

/**
 * L'action « Éditer » (outil externe miniPaint) est-elle possible pour CE
 * média ?
 * Rend `{enabled, reason}` — un bouton grisé n'est JAMAIS muet.
 *
 * Quatre refus RÉELS, tous expliqués :
 *   1. aucun média sélectionné ;
 *   2. média non-image (libellé via galleryKindLabel) ;
 *   3. capacités serveur absentes (le serveur ne sait pas servir l'outil) ;
 *   4. outil désactivé dans les réglages admin (`enabled === false`) ou vendor
 *      absent du serveur (`available === false`) → mutant U1/U9 : sans ces
 *      deux gardes, le bouton resterait actif et ouvrirait une iframe morte.
 */
function galleryToolAvailability(item) {
  if (!item) return { enabled: false, reason: 'Aucun média sélectionné.' };
  if (item.kind !== 'image') {
    return {
      enabled: false,
      reason: "Édition indisponible : seule une image peut être éditée (média de type "
        + galleryKindLabel(item.kind).toLowerCase() + ').',
    };
  }
  var caps = galleryToolCapability();
  if (!caps) {
    return {
      enabled: false,
      reason: "Édition indisponible : ce serveur n'annonce pas les capacités de l'éditeur externe.",
    };
  }
  if (caps.available === false) {
    return {
      enabled: false,
      reason: "Édition indisponible : l'éditeur externe (miniPaint) n'est pas installé sur ce serveur.",
    };
  }
  if (caps.enabled === false) {
    return {
      enabled: false,
      reason: "Édition désactivée dans les réglages (Admin → Édition d'images).",
    };
  }
  return {
    enabled: true,
    reason: "Ouvrir dans l'éditeur d'images (miniPaint) — l'original n'est jamais écrasé",
  };
}

/**
 * L'action « Éditer » de l'ancien éditeur `.edt` (DORMANT). Conservée parce
 * que `galleryOpenEditor` reste appelable (les médias `has_edits=1` gardent
 * leur aperçu /preview) ; plus aucun bouton ne la déclenche.
 *
 * Décision produit documentée : sur une IMAGE, l'action est ACTIVE même sans
 * édition existante — c'est le seul chemin pour en CRÉER une (l'original n'est
 * jamais écrasé). Elle n'est désactivée que pour une cause RÉELLE, toujours
 * expliquée : média non-image, brique absente, capacités serveur absentes.
 */
function galleryEditAvailability(item) {
  if (!item) return { enabled: false, reason: 'Aucun média sélectionné.' };
  if (item.kind !== 'image') {
    return {
      enabled: false,
      reason: "Édition indisponible : seule une image peut être éditée (média de type "
        + galleryKindLabel(item.kind).toLowerCase() + ').',
    };
  }
  if (!window.HolafImageEditor) {
    return { enabled: false, reason: "Édition indisponible : la brique image-editor n'est pas chargée." };
  }
  if (!galleryEditCapability()) {
    return { enabled: false, reason: "Édition indisponible : ce serveur n'annonce pas les capacités d'édition." };
  }
  return {
    enabled: true,
    reason: item.has_edits
      ? "Modifier l'édition enregistrée de cette image"
      : "Créer une édition pour cette image (aucune édition enregistrée pour l'instant)",
  };
}

/**
 * Index de l'action « Éditer » (outil externe miniPaint) dans les actions du
 * panneau d'infos (c'est la PREMIÈRE : cf. `actions: [...]` de
 * `HolafInfoPane.create`).
 * La brique HolafInfoPane n'expose pas d'attribut d'id d'action sur ses
 * boutons : on repère donc le bouton par sa POSITION dans le pied du panneau,
 * puis on le MARQUE (`data-gallery-tool-action`) pour que tout le reste le
 * cible par attribut — plus jamais par son texte (qui peut changer).
 */
var GALLERY_TOOL_ACTION_INDEX = 0;
// Libellé COURT (un simple mot, comme `iv.mpSend` du pack) : le préfixe de
// l'aria-label explicité par `galleryMarkActionButton`.
var GALLERY_TOOL_ACTION_LABEL = 'Éditer';

/**
 * Index + libellé de l'action « Réinitialiser les modifications » dans le pied
 * du panneau d'infos (2e action, juste après l'outil externe).
 */
var GALLERY_RESET_ACTION_INDEX = 1;
var GALLERY_RESET_ACTION_LABEL = 'Réinitialiser les modifications';

/**
 * Index de l'action « Télécharger… » dans le pied du panneau d'infos (3e
 * action, juste après la réinitialisation). Repérée par POSITION puis MARQUÉE
 * (`data-gallery-download-action`) pour que son libellé et son explication
 * disent ce que le clic va faire (`galleryApplyDownloadFormatLabels`).
 */
var GALLERY_DOWNLOAD_ACTION_INDEX = 2;

/**
 * Disponibilité de l'action « Télécharger… » : jamais de bouton mort — sans
 * média affiché, le bouton est DÉSACTIVÉ ET EXPLIQUÉ (title + aria-label).
 * Avec un média, la raison annonce le dialogue de format (image) ou le
 * téléchargement direct dans le format d'origine (vidéo / audio).
 * @param {object|null} item média affiché par le panneau
 * @returns {{enabled: boolean, reason: string}}
 */
function galleryDownloadActionAvailability(item) {
  if (!item) return { enabled: false, reason: GALLERY_SAVE_DISABLED_REASON };
  return { enabled: true, reason: gallerySaveReason(item) };
}

/**
 * Index + libellé + explication de l'action « Exporter… » (dernière action du
 * pied du panneau d'infos : elle ouvre la modale de choix du format).
 */
var GALLERY_EXPORT_ACTION_INDEX = 5;
var GALLERY_EXPORT_ACTION_LABEL = 'Exporter…';
var GALLERY_EXPORT_ACTION_TITLE = 'Choisir le format d\'export (PNG / JPG / WEBP / TIFF)';
var GALLERY_EXPORT_ACTION_DISABLED_REASON = 'Aucun média affiché : choisissez un média pour ouvrir le choix du format d\'export.';

/**
 * Disponibilité de l'action « Exporter… » : jamais de bouton mort — sans média
 * affiché, le bouton est DÉSACTIVÉ ET EXPLIQUÉ (title + aria-label).
 * @param {object|null} item média affiché par le panneau
 * @returns {{enabled: boolean, reason: string}}
 */
function galleryExportActionAvailability(item) {
  if (!item) return { enabled: false, reason: GALLERY_EXPORT_ACTION_DISABLED_REASON };
  return { enabled: true, reason: GALLERY_EXPORT_ACTION_TITLE };
}

/**
 * Pose (après rendu de la brique) l'explication d'un bouton « Éditer »
 * DÉSACTIVÉ : un bouton grisé n'est jamais muet — `title` +
 * `aria-label` disent POURQUOI. Microtâche post-rendu (la brique n'a pas de
 * slot de hint).
 */
function galleryScheduleToolActionHint(av) {
  galleryState.lastToolAvailability = av;
  if (galleryState.toolHintScheduled) return;
  galleryState.toolHintScheduled = true;
  var run = function () {
    galleryState.toolHintScheduled = false;
    galleryApplyToolActionHint();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

/**
 * Même mécanisme pour l'action « Réinitialiser les modifications » : un
 * bouton grisé n'est JAMAIS muet (title + aria-label disent POURQUOI).
 */
function galleryScheduleResetActionHint(av) {
  galleryState.lastResetAvailability = av;
  if (galleryState.toolHintScheduled) return;
  galleryState.toolHintScheduled = true;
  var run = function () {
    galleryState.toolHintScheduled = false;
    galleryApplyToolActionHint();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

/**
 * Même mécanisme pour l'action « Télécharger… » : un bouton grisé n'est JAMAIS
 * muet (title + aria-label disent POURQUOI).
 */
function galleryScheduleDownloadActionHint(av) {
  galleryState.lastDownloadAvailability = av;
  if (galleryState.toolHintScheduled) return;
  galleryState.toolHintScheduled = true;
  var run = function () {
    galleryState.toolHintScheduled = false;
    galleryApplyToolActionHint();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

/**
 * Même mécanisme pour l'action « Exporter… » (modale de format) : un bouton
 * grisé n'est JAMAIS muet — même microtâche post-rendu que les deux autres.
 */
function galleryScheduleExportActionHint(av) {
  galleryState.lastExportAvailability = av;
  if (galleryState.toolHintScheduled) return;
  galleryState.toolHintScheduled = true;
  var run = function () {
    galleryState.toolHintScheduled = false;
    galleryApplyToolActionHint();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

/**
 * Marque un bouton du pied du panneau par POSITION (la brique n'expose aucun
 * attribut d'id d'action) : état + explication (title/aria-label).
 */
function galleryMarkActionButton(btns, index, attr, enabledAttr, label, av) {
  var b = btns[index] || null;
  if (!b) return null;
  var reason = (av && av.reason) ? av.reason : '';
  b.setAttribute(attr, '1');
  b.setAttribute(enabledAttr, (av && av.enabled) ? '1' : '0');
  b.title = reason;
  b.setAttribute('aria-label', reason ? (label + ' — ' + reason) : label);
  return b;
}

function galleryApplyToolActionHint() {
  var btns;
  try {
    btns = document.querySelectorAll(
      '#gallery-info .holaf-infopane-actions--footer .holaf-infopane-button');
  } catch (e) { return; }
  if (!btns || !btns.length) return;
  galleryMarkActionButton(btns, GALLERY_TOOL_ACTION_INDEX, 'data-gallery-tool-action',
    'data-gallery-tool-enabled', GALLERY_TOOL_ACTION_LABEL,
    galleryState.lastToolAvailability);
  galleryMarkActionButton(btns, GALLERY_RESET_ACTION_INDEX, 'data-gallery-reset-action',
    'data-gallery-reset-enabled', GALLERY_RESET_ACTION_LABEL,
    galleryState.lastResetAvailability);
  // Action « Exporter… » : marquée par position, puis état + explication
  // (title / aria-label) — activée elle ANNONCE la modale de format.
  galleryMarkActionButton(btns, GALLERY_EXPORT_ACTION_INDEX, 'data-gallery-export-action',
    'data-gallery-export-enabled', GALLERY_EXPORT_ACTION_LABEL,
    galleryState.lastExportAvailability);
  // Bouton « Télécharger… » du panneau : marqué par position, avec l'état et
  // l'explication (dialogue de format pour une image, direct sinon, ou raison
  // du grisage sans média) — puis libellé/explication définitifs.
  var cur = galleryCurrentItem();
  galleryMarkActionButton(btns, GALLERY_DOWNLOAD_ACTION_INDEX, 'data-gallery-download-action',
    'data-gallery-download-enabled', gallerySaveLabel(cur),
    galleryState.lastDownloadAvailability);
  galleryApplyDownloadFormatLabels();
}

/**
 * Charge les capacités (une seule requête par session, mise en cache) pour que
 * l'action « Éditer » (outil externe) ne reste pas désactivée faute de connaître
 * le bloc `minipaint`.
 * Re-rend le panneau courant UNIQUEMENT si la disponibilité change.
 */
function galleryPrimeToolCapabilities() {
  var state = function () {
    var av = null;
    try { av = galleryToolAvailability(galleryState.minipaint.item || null); } catch (e) { av = null; }
    var caps = galleryToolCapability();
    return !!(av && av.enabled) + ':' + !!caps;
  };
  var before = state();
  var done = function () {
    if (before !== state()) galleryRefreshToolActionForCurrent();
    return galleryState.exportCapabilities;
  };
  return galleryLoadExportCapabilities(false).then(done, function () { done(); return null; });
}

/**
 * Charge les capacités (une seule requête par session, mise en cache) pour que
 * l'action « Éditer » (dormante) ne reste pas désactivée faute de connaître
 * `edits`. Re-rend le panneau courant UNIQUEMENT si la disponibilité change.
 */
function galleryPrimeEditCapabilities() {
  var before = !!galleryEditCapability();
  var done = function () {
    var after = !!galleryEditCapability();
    if (before !== after) galleryRefreshEditActionForCurrent();
    return galleryState.exportCapabilities;
  };
  return galleryLoadExportCapabilities(false).then(done, function () { done(); return null; });
}

/** Re-rend le panneau d'infos de l'item courant (repose l'explication du bouton). */
function galleryRefreshToolActionForCurrent() {
  var pane = galleryState.infoPane;
  if (!pane) return;
  var cur = null;
  try { cur = (typeof pane.current === 'function') ? pane.current() : null; } catch (e) { cur = null; }
  if (!cur) { galleryApplyToolActionHint(); return; }
  if (typeof pane.refresh === 'function') pane.refresh();
  else if (typeof pane.show === 'function') pane.show(cur);
}

/** Re-rend le panneau d'infos de l'item courant (repose l'explication du bouton). */
function galleryRefreshEditActionForCurrent() {
  var pane = galleryState.infoPane;
  if (!pane) return;
  var cur = null;
  try { cur = (typeof pane.current === 'function') ? pane.current() : null; } catch (e) { cur = null; }
  if (!cur) { galleryApplyToolActionHint(); return; }
  if (typeof pane.refresh === 'function') pane.refresh();
  else if (typeof pane.show === 'function') pane.show(cur);
}

/* ── URLs de l'aperçu édité ─────────────────────────────────────────────── */

/** URL de GET /api/media/<id>/preview (cache-buster `?v=<thumb_rev>`). */
function galleryPreviewUrl(item) {
  if (!item) return null;
  var url = galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/preview';
  var rev = Number(item.thumb_rev || 0);
  if (isFinite(rev) && rev > 0) url += '?v=' + rev;
  return url;
}

/**
 * URL de l'image AFFICHÉE d'un média : l'APERÇU ÉDITÉ quand le média porte une
 * édition, l'ORIGINAL sinon (comportement historique inchangé). Utilisée par
 * la visionneuse (urlFor + préchargement) ET par l'éditeur.
 */
function galleryImageUrl(item) {
  if (!item) return null;
  if (item.kind === 'image' && item.has_edits) return galleryPreviewUrl(item);
  return galleryDownloadUrl(item);
}

/** API URL() du contexte (browser : window.URL ; jsdom : window.URL aussi). */
function galleryUrlApi() {
  try {
    if (typeof window !== 'undefined' && window.URL) return window.URL;
    if (typeof URL !== 'undefined') return URL;
  } catch (e) { /* ignore */ }
  return null;
}

function galleryPreviewObjectUrl(blob) {
  try {
    var api = galleryUrlApi();
    if (blob && api && typeof api.createObjectURL === 'function') return api.createObjectURL(blob);
  } catch (e) { /* ignore */ }
  return '';
}

function galleryPreviewRevokeUrl(url) {
  if (!url || String(url).indexOf('blob:') !== 0) return;
  try {
    var api = galleryUrlApi();
    if (api && typeof api.revokeObjectURL === 'function') api.revokeObjectURL(url);
  } catch (e) { /* ignore */ }
}

/**
 * Lit l'aperçu édité en LISANT LE STATUT HTTP (jamais un <img src> aveugle :
 * un 202 est du JSON, pas une image).
 *
 * @returns {Promise<{state:'ready',url:string,fromBlob:boolean}
 *   | {state:'pending',rev:number} | {state:'error',error:string}>}
 */
function galleryFetchPreview(item) {
  var url = galleryPreviewUrl(item);
  return fetch(url, { credentials: 'same-origin' }).then(function (res) {
    if (res.status === 200) {
      if (typeof res.blob === 'function') {
        return res.blob().then(function (blob) {
          var objectUrl = galleryPreviewObjectUrl(blob);
          return { state: 'ready', url: objectUrl || url, fromBlob: !!objectUrl };
        }, function () {
          return { state: 'error', error: "Aperçu édité illisible (lecture de la réponse impossible)." };
        });
      }
      return { state: 'ready', url: url, fromBlob: false };
    }
    return galleryJson(res).then(function (data) {
      if (res.status === 202) return { state: 'pending', rev: Number((data && data.rev) || 0) || 0 };
      if (res.status === 503) {
        return { state: 'error', error: (data && data.error) || "Le rendu de l'édition a échoué." };
      }
      if (res.status === 403) return { state: 'error', error: "Accès refusé à l'aperçu de ce média." };
      if (res.status === 404) return { state: 'error', error: 'Aperçu introuvable (média supprimé ?).' };
      return {
        state: 'error',
        error: (data && data.error) || ('Aperçu indisponible (HTTP ' + res.status + ').'),
      };
    }, function () {
      return { state: 'error', error: 'Aperçu indisponible (réponse illisible).' };
    });
  }, function (err) {
    return {
      state: 'error',
      error: 'Aperçu indisponible : ' + ((err && err.message) ? err.message : 'erreur réseau'),
    };
  });
}

/**
 * Appel JSON du contrat d'édition : même forme que `galleryApiRequest`, mais
 * l'erreur porte le STATUT (`err.status`), le CODE stable (`err.code`) et les
 * erreurs détaillées de la brique (`err.errors`) — indispensables pour
 * afficher un refus de validation (400) autrement qu'en « erreur inconnue ».
 */
function galleryEditsRequest(method, path, body) {
  var url = galleryApiBase() + path;
  var opts = { method: method, credentials: 'same-origin' };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  galleryState.lastRequest = { method: method, url: url, body: (body === undefined ? null : body) };
  return fetch(url, opts).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok) {
        var err = new Error((data && data.error) || ('HTTP ' + res.status));
        err.status = res.status;
        err.code = (data && data.code) || '';
        err.errors = (data && data.errors) || null;
        throw err;
      }
      return data || {};
    }, function () {
      var err = new Error('HTTP ' + res.status);
      err.status = res.status;
      err.code = '';
      err.errors = null;
      throw err;
    });
  });
}

/** Message FR d'une erreur du contrat d'édition (statut + message serveur). */
function galleryEditorErrorMessage(err) {
  var status = (err && err.status) || 0;
  var msg = (err && err.message) ? String(err.message) : '';
  if (status === 401) return 'Connexion requise pour éditer ce média.';
  if (status === 403) return "Accès refusé : vous ne pouvez pas éditer ce média.";
  if (status === 404) return 'Média introuvable (il a peut-être été supprimé).';
  if (status === 400 && msg) return 'Édition refusée : ' + msg;
  return 'Édition indisponible' + (msg ? ' : ' + msg : '.');
}

/* ── Panneau d'édition : ouverture / fermeture / état ───────────────────── */

function galleryEditorEl() { return galleryById('gallery-editor'); }

function galleryEditorCancelPreviewRetry() {
  var p = galleryState.editor.preview;
  if (p && p.timer) { clearTimeout(p.timer); p.timer = null; }
}

function galleryEditorRevokePreviewUrl() {
  var p = galleryState.editor.preview;
  if (p && p.urlFromBlob && p.url) galleryPreviewRevokeUrl(p.url);
  if (p) { p.url = ''; p.urlFromBlob = false; }
}

/* ── P-UI1 : VIEWPORT (zoom/pan) + aperçu WYSIWYG sur l'image affichée ────── */

function galleryEditorViewportEl() { return galleryById('gallery-editor-viewport'); }

function galleryEditorImageEl() { return galleryById('gallery-editor-image'); }

/**
 * Garde-fou du pan (option `canDrag` de HolafViewport, lue À CHAQUE
 * événement) : le pan ne démarre JAMAIS depuis le bandeau, la barre flottante
 * des outils de masque, ni depuis le CANVAS du masque actif — sinon un
 * pointerdown sur le canvas lancerait le pan au lieu de peindre. Le reste de
 * l'image (et les bandes letterbox du follower, transparentes) reste
 * glissable. La molette n'est jamais concernée (elle ne passe pas par
 * `canDrag`).
 *
 * P-UI3b (H5) : avec un masque actif, le canvas recouvre TOUTE l'image → le
 * pan au bouton gauche y était impossible. Il le redevient en MAINTENANT
 * ESPACE (geste standard « main ») : le dessin garde le bouton gauche, Espace
 * rend le glisser au viewport (le canvas n'amorce alors pas de trait).
 */
function galleryEditorCanDrag(e) {
  var t = e && e.target;
  if (!t || typeof t.closest !== 'function') return true;
  try {
    if (t.closest('#gallery-editor-banner')) return false;
    if (t.closest('#gallery-editor-mask-bar')) return false;
  } catch (err) { return true; }
  // Le dessin n'a la main que si un masque ACTIF a des pixels locaux ET que la
  // cible est le canvas du masque (le follower lui-même est transparent).
  var ed = galleryState.editor;
  var drawing = !!(ed && ed.activeMaskId && ed.masks && ed.masks[ed.activeMaskId]);
  if (drawing) {
    try {
      if (t.closest('#gallery-editor-mask-canvas')) return !!(ed && ed.spacePan);
    } catch (err2) { return true; }
  }
  return true;
}

/**
 * `is-dragging` (curseur « grabbing ») n'est posé QUE si le pan va RÉELLEMENT
 * démarrer : bouton gauche ET `canDrag` favorable (H6 : plus de curseur de
 * glisser quand on clique sur le canvas du masque pour dessiner).
 */
function galleryEditorOnViewportDown(e) {
  var el = galleryEditorViewportEl();
  if (!el) return;
  if (e && e.button !== undefined && e.button !== 0) return;
  if (e && e.target && !galleryEditorCanDrag(e)) return;
  el.classList.add('is-dragging');
}

function galleryEditorOnViewportUp() {
  var el = galleryEditorViewportEl();
  if (el) el.classList.remove('is-dragging');
}

/**
 * Crée (une seule fois par ouverture) le viewport HolafViewport de l'éditeur.
 * Le CONTENU est l'UNIQUE <img> affichée : le zoom/pan s'applique donc
 * automatiquement à l'aperçu d'édition (WYSIWYG). L'aperçu LOCAL est un canvas
 * FOLLOWER superposé (P-UI3b), comme l'overlay de masque.
 *
 * H5/H6 : `dragTarget` est le CONTENEUR (pas le content) pour que TOUT clic
 * dans le viewport (img, canvas de masque, bandes du follower) arrive à
 * `onMouseDown` de la brique et passe par `canDrag` — seul juge du droit au
 * pan. H6 : si le module différé `holaf-viewport.js` n'est pas encore évalué
 * (window.HolafViewport absent), on RÉESSAIE (borné) au lieu de rester sans
 * viewport pour toute la session.
 */
function galleryEditorEnsureViewport() {
  var ed = galleryState.editor;
  if (ed && ed.viewport) return ed.viewport;
  var container = galleryEditorViewportEl();
  var img = galleryEditorImageEl();
  if (!container || !img) return null;
  var api = (typeof window !== 'undefined') ? window.HolafViewport : null;
  if (!api || typeof api.create !== 'function') {
    galleryEditorScheduleViewportRetry();
    return null;
  }
  // Écouteur de load sur l'image affichée : dimensions de la SOURCE (jamais
  // celles d'un rendu) — H4b.
  if (!img.__galleryEditorImgBound) {
    img.__galleryEditorImgBound = true;
    img.addEventListener('load', galleryEditorOnImageLoad);
    img.addEventListener('error', galleryEditorOnImageError);
  }
  try {
    ed.viewport = api.create(container, {
      content: img,
      dragTarget: container,
      minZoom: 'fit',
      maxZoom: 30,
      wheel: true,
      drag: true,
      dragButton: 0,
      doubleClickZoom: true,
      panClamp: true,
      zoomFactor: 1.1,
      canDrag: galleryEditorCanDrag,
      // P-UI3a/3b : à chaque changement de transform, on repose UNIQUEMENT les
      // boîtes des canvases (masque + aperçu local) dans le repère LOCAL de
      // leur follower (aucun rendu d'aperçu, aucune lecture de pixels).
      onChange: function (vpInstance) { galleryEditorMaskRelayout(vpInstance); },
    });
  } catch (e) { ed.viewport = null; }
  if (ed.viewport) {
    container.addEventListener('mousedown', galleryEditorOnViewportDown);
    container.addEventListener('mouseleave', galleryEditorOnViewportUp);
    // Le relâchement d'un glisser peut arriver HORS du conteneur (la brique
    // écoute mousemove/mouseup sur window) → même écoute sur window.
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('mouseup', galleryEditorOnViewportUp);
    }
    container.classList.remove('is-dragging');
  }
  return ed.viewport;
}

/**
 * H6 : le module `holaf-viewport.js` est un module DIFFÉRÉ. S'il n'est pas
 * encore évalué à l'ouverture, on retente (borné à ~2 s) — et dès que le
 * viewport existe, on lui applique les dimensions de la SOURCE.
 */
function galleryEditorScheduleViewportRetry() {
  var ed = galleryState.editor;
  if (!ed || ed.viewportRetry) return;
  if ((ed.viewportRetries || 0) >= 40) return;
  ed.viewportRetries = (ed.viewportRetries || 0) + 1;
  var timer = setTimeout(function () {
    ed.viewportRetry = null;
    if (!ed.open || ed.viewport) return;
    if (!galleryEditorEnsureViewport()) return;   // réessaie tant que borné
    var display = galleryEditorLiveDisplaySize();
    if (display && display.w > 0 && display.h > 0) {
      galleryEditorSetViewportImageSize(display.w, display.h);
    } else if (ed.item && ed.item.width > 0 && ed.item.height > 0) {
      galleryEditorSetViewportImageSize(ed.item.width, ed.item.height);
    }
    galleryRenderEditorPreview();
  }, 50);
  if (timer && typeof timer.unref === 'function') timer.unref();
  ed.viewportRetry = timer;
}

function galleryEditorDestroyViewport() {
  var ed = galleryState.editor;
  var container = galleryEditorViewportEl();
  if (ed && ed.viewportRetry) { clearTimeout(ed.viewportRetry); ed.viewportRetry = null; }
  if (container) {
    container.removeEventListener('mousedown', galleryEditorOnViewportDown);
    container.removeEventListener('mouseleave', galleryEditorOnViewportUp);
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('mouseup', galleryEditorOnViewportUp);
    }
    container.classList.remove('is-dragging');
  }
  if (ed && ed.viewport) {
    // P-UI3a : le follower du masque est DÉTACHÉ avant la destruction.
    galleryEditorMaskDetach();
    try { ed.viewport.destroy(); } catch (e) { /* ignore */ }
    ed.viewport = null;
  }
}

/**
 * Load de l'image affichée (source serveur : original ou /preview).
 * H4b : les dimensions IMAGE du viewport viennent TOUJOURS de la source
 * d'aperçu (`galleryEditorLiveDisplaySize`, recadrage compris) — jamais des
 * dimensions naturelles de l'URL chargée (qui sont celles du rendu serveur ou
 * de l'original, pas de l'espace de travail).
 */
function galleryEditorOnImageLoad() {
  var ed = galleryState.editor;
  if (!ed || !ed.open || ed.dirty) return;
  var display = galleryEditorLiveDisplaySize();
  if (display && display.w > 0 && display.h > 0) {
    galleryEditorSetViewportImageSize(display.w, display.h);
    return;
  }
  var img = galleryEditorImageEl();
  var w = img ? (img.naturalWidth || 0) : 0;
  var h = img ? (img.naturalHeight || 0) : 0;
  if (w > 0 && h > 0) galleryEditorSetViewportImageSize(w, h);
}

function galleryEditorOnImageError() {
  /* l'échec de chargement est déjà reflété par le bandeau d'aperçu */
}

/**
 * Dimensions IMAGE du viewport = celles du RENDU (espace image, recadrage
 * compris). N'a AUCUN lien avec le cadrage affiché (vp.getTransform /
 * getImageRect, espace écran). Ne touche au viewport QUE si elles changent :
 * entre deux rendus de même taille, le transform (zoom/pan) survit au swap de
 * src. `vp.fit()` est appelé UNE seule fois, au premier passage.
 * @returns {boolean} true si le viewport a été modifié
 */
function galleryEditorSetViewportImageSize(w, h) {
  var ed = galleryState.editor;
  var vp = ed && ed.viewport;
  w = Math.floor(Number(w));
  h = Math.floor(Number(h));
  if (!vp || !(w > 0) || !(h > 0)) return false;
  if (ed.viewportSize && ed.viewportSize.w === w && ed.viewportSize.h === h) return false;
  ed.viewportSize = { w: w, h: h };
  try { vp.setImageSize(w, h); } catch (e) { return false; }
  if (!ed.viewportFitted) {
    ed.viewportFitted = true;
    try { vp.fit(); } catch (e2) { /* ignore */ }
  }
  return true;
}

/** Pose l'URL de l'image AFFICHÉE (source serveur : original ou /preview). */
function galleryEditorSetImageSrc(url) {
  var img = galleryEditorImageEl();
  if (!img || !url) return false;
  if (img.getAttribute('src') === url) return true;
  img.src = url;
  return true;
}

/**
 * Raccourcis clavier du viewport de l'éditeur : '+'/'=' zoom avant, '-'/'_'
 * zoom arrière, '0' = ajuster (fit). Ne s'applique jamais dans un champ de
 * saisie (l'appelant a déjà filtré) et ne touche pas à Échap.
 * @returns {boolean} true si la touche a été consommée
 */
function galleryEditorHandleViewportKey(e) {
  var ed = galleryState.editor;
  if (!ed || !ed.open || !ed.viewport) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  var k = e.key;
  if (k === '+' || k === '=' || k === 'Add') {
    try { ed.viewport.zoomBy(1.25); } catch (err) { return false; }
    return true;
  }
  if (k === '-' || k === '_' || k === 'Subtract') {
    try { ed.viewport.zoomBy(1 / 1.25); } catch (err) { return false; }
    return true;
  }
  if (k === '0') {
    try { ed.viewport.fit(); } catch (err) { return false; }
    return true;
  }
  return false;
}

function galleryEditorResetState() {
  var ed = galleryState.editor;
  galleryEditorDestroyViewport();
  galleryEditorCancelPreviewRetry();
  galleryEditorRevokePreviewUrl();
  galleryEditorCancelLive();
  galleryEditorStopRenderPoll();
  // P3e : le Worker d'aperçu est libéré (un nouveau panneau en recrée un).
  galleryEditorReleaseWorker(false);
  ed.workerBroken = false;
  ed.workerSeq = 0;
  ed.workerAnswerSeq = 0;
  ed.workerSourceRev = 0;
  ed.workerMaskRev = 0;
  ed.maskRev = 0;
  ed.sourceRev = 0;
  ed.liveGen = 0;
  ed.liveDiscarded = 0;
  ed.open = false;
  ed.item = null;
  ed.loading = false;
  ed.error = '';
  ed.edits = null;
  ed.draft = null;
  ed.masks = {};
  ed.rev = 0;
  ed.updatedAt = '';
  ed.serverHasEdits = false;
  ed.serverRender = null;
  ed.dirty = false;
  ed.saving = false;
  ed.deleting = false;
  ed.saveError = '';
  ed.source = { status: 'idle', rgba: null, w: 0, h: 0, scale: 1, error: '', reduced: null };
  ed.live = { status: 'idle', w: 0, h: 0, error: '', warnings: [], final: false, gen: 0 };
  ed.liveRgba = null;
  ed.liveTimer = null;
  ed.liveFinalTimer = null;
  ed.liveRenders = 0;
  ed.maskTool = { size: 24, erase: false };
  ed.activeMaskId = null;
  ed.maskDragging = false;
  ed.maskDragLast = null;
  ed.maskLimitError = '';
  ed.maskLoadPending = {};
  ed.maskLoadError = {};
  ed.lastMaskLoad = null;
  ed.lastMaskPaint = null;
  ed.pollTimer = null;
  ed.renderRetries = 0;
  ed.preview = { status: 'idle', retries: 0, attempt: 0, timer: null, url: '', urlFromBlob: false, error: '' };
  // P-UI1 : viewport (zoom/pan). P-UI3b : plus AUCUNE URL blob d'aperçu local
  // (l'aperçu est peint dans un canvas follower — ni PNG, ni blob).
  ed.viewport = null;
  ed.viewportSize = null;
  ed.viewportFitted = false;
  ed.viewportRetry = null;
  ed.viewportRetries = 0;
  ed.spacePan = false;
  ed.chromeFrame = null;
  // P-UI2 : rail en ACCORDÉON. `active` = types de réglages AFFICHÉS (ordonnés),
  // distincts de `draft.controls` (seuls les réglages NON NEUTRES et les masques
  // y entrent, cf. galleryEditorSetControlValue) ; `openRow` = la SEULE ligne
  // dépliée ; `picker` = dialogue d'ajout (2 colonnes familles → items) ;
  // `masksOpen` = section Masques (repliée par défaut).
  ed.active = [];
  ed.openRow = '';
  ed.picker = { open: false, family: '' };
  ed.masksOpen = false;
  // P-UI3a : overlay de masque masqué (le follower a été détaché par
  // galleryEditorDestroyViewport) et barre flottante remise à zéro.
  var maskWrap = galleryById('gallery-editor-mask-wrap');
  if (maskWrap) maskWrap.classList.add('hidden');
  // P-UI3b : l'aperçu local est masqué et l'image affichée redevient visible.
  var liveWrap = galleryById('gallery-editor-live-wrap');
  if (liveWrap) liveWrap.classList.add('hidden');
  var imgEl = galleryEditorImageEl();
  if (imgEl && imgEl.classList) imgEl.classList.remove('gallery-editor-image--covered');
  galleryRenderMaskBar();
}

/**
 * H5 : touche ESPACE = « main » (pan) dans le viewport. Maintenue pendant un
 * glisser sur le canvas du masque, elle rend le geste au viewport
 * (`galleryEditorCanDrag`) et le dessin ne démarre pas. Branchée UNE fois.
 */
function galleryBindEditorPanKeys() {
  if (typeof window === 'undefined' || !window.addEventListener) return;
  if (window.__galleryEditorPanKeysBound) return;
  window.__galleryEditorPanKeysBound = true;
  var targetOk = function (e) {
    if (galleryIsInputFocused(e)) return false;
    var t = e && e.target;
    var tag = (t && t.tagName) ? String(t.tagName).toLowerCase() : '';
    return tag !== 'button';
  };
  var setPan = function (down) {
    var ed = galleryState.editor;
    if (!ed) return;
    ed.spacePan = !!down;
    var vpEl = galleryEditorViewportEl();
    if (vpEl && vpEl.classList) vpEl.classList.toggle('is-pan-key', !!down);
  };
  window.addEventListener('keydown', function (e) {
    if (!e || e.key !== ' ') return;
    var ed = galleryState.editor;
    if (!ed || !ed.open) return;
    if (!targetOk(e)) return;
    setPan(true);
  });
  window.addEventListener('keyup', function (e) {
    if (!e || e.key !== ' ') return;
    setPan(false);
  });
  window.addEventListener('blur', function () { setPan(false); });
}

/** Branche les boutons fixes du panneau (une seule fois). */
function galleryBindEditorControls() {
  var closeBtn = galleryById('gallery-editor-close');
  if (closeBtn && !closeBtn.__galleryEditorBound) {
    closeBtn.__galleryEditorBound = true;
    closeBtn.addEventListener('click', function () { galleryCloseEditor(); });
  }
  galleryBindEditorPanKeys();
}

function galleryEditorMessage(text, kind) {
  var p = document.createElement('p');
  p.className = 'gallery-editor-msg' + (kind ? ' gallery-editor-msg--' + kind : '');
  p.textContent = String(text === null || text === undefined ? '' : text);
  return p;
}

/**
 * Ouvre l'éditeur en LECTURE SEULE pour un média (P3a). Ne s'ouvre que si
 * `galleryEditAvailability` l'autorise (l'action du panneau est déjà
 * désactivée sinon).
 */
function galleryOpenEditor(item) {
  if (!item) { galleryToast('Sélectionnez une image à éditer.', 'info'); return false; }
  var av = galleryEditAvailability(item);
  if (!av.enabled) { galleryToast(av.reason, 'info'); return false; }
  var el = galleryEditorEl();
  if (!el) { galleryToast('Éditeur introuvable (index.html).', 'error'); return false; }
  galleryEditorResetState();
  var ed = galleryState.editor;
  ed.open = true;
  ed.item = item;
  ed.loading = true;
  el.classList.remove('hidden');
  el.setAttribute('aria-hidden', 'false');
  galleryBindEditorControls();
  // P-UI1 : viewport créé APRÈS l'affichage (conteneur mesurable) ; dimensions
  // de départ = celles du média (corrigées au load de l'image).
  galleryEditorEnsureViewport();
  if (item.width > 0 && item.height > 0) {
    galleryEditorSetViewportImageSize(item.width, item.height);
  }
  galleryRenderEditor();
  galleryEditorLoadEdits(item);
  return true;
}

function galleryCloseEditor(force) {
  var ed = galleryState.editor;
  if (!ed || !ed.open) return false;
  // P-UI2 : un brouillon MODIFIÉ n'est jamais jeté en silence. Refus = panneau
  // ouvert, aucune requête (le PUT reste un geste explicite).
  if (!force && ed.dirty && typeof window.confirm === 'function') {
    var msg = "Fermer l'éditeur ? Les modifications non enregistrées seront perdues.";
    if (!window.confirm(msg)) return false;
  }
  galleryEditorResetState();
  var el = galleryEditorEl();
  if (el) {
    el.classList.add('hidden');
    el.setAttribute('aria-hidden', 'true');
  }
  return true;
}

/* ── OUTIL EXTERNE (miniPaint) : VERSION ÉDITÉE du média ───────────────────
 *
 * L'image part dans miniPaint (vendoré, servi sur /minipaint/), dans une
 * NOUVELLE FENÊTRE `window.open(...)` — SAME-ORIGIN, ce qui est OBLIGATOIRE :
 * son API JS est `win.miniPaint` (open/export/save/on_save), il n'y a pas de
 * postMessage en 5.0.1. Si le navigateur BLOQUE la fenêtre (`window.open` rend
 * `null`), on retombe sur l'overlay plein onglet `#gallery-minipaint` (iframe
 * same-origin), qui reste dans le DOM — jamais d'échec sec.
 *
 * Au retour, `on_save({blob, name})` livre le rendu : il est envoyé par
 * `PUT /api/media/<id>/edition` SUR LE MÊME MÉDIA. La version éditée REMPLACE
 * donc l'original DANS LA GALERIE (vignette, aperçu, export) SANS créer de
 * nouveau média. L'ORIGINAL N'EST JAMAIS ÉCRASÉ : il reste servi par /download
 * et « Réinitialiser les modifications » y revient complètement.
 */

/** Taille maximale acceptée côté client (miroir du plafond serveur : 2 GiB). */
var GALLERY_MINIPAINT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Plafond du PROJET À CALQUES (miroir de `AIH_EDITION_PROJECT_MAX` : 64 Mio).
 *
 * Un projet de calques pèse ≈ 1,33 × pixels × nombre de calques (données
 * d'image encodées en base64) : 12 Mpx ≈ 16 Mio par calque. Au-delà, le serveur
 * répond 413 `edition_project_too_large` — on refuse AVANT d'envoyer des
 * dizaines de mégaoctets pour rien, avec le même message.
 */
var GALLERY_MINIPAINT_PROJECT_MAX_BYTES = 64 * 1024 * 1024;

/** Types MIME acceptés → extension (miroir de `_EXT_BY_KIND['image']`). */
var GALLERY_MINIPAINT_EXT_BY_TYPE = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

/** Dimensions de la NOUVELLE FENÊTRE d'édition (pixels). */
var GALLERY_MINIPAINT_WIN_WIDTH = 1280;
var GALLERY_MINIPAINT_WIN_HEIGHT = 860;
/**
 * Nom de la fenêtre : RÉUTILISÉ à chaque ouverture. Un même nom réattribue la
 * fenêtre existante au lieu d'en ouvrir une seconde — c'est la garantie
 * navigateur qu'on n'a jamais deux éditions concurrentes.
 */
var GALLERY_MINIPAINT_WIN_NAME = 'aih_minipaint_editor';
/** Période (ms) de la surveillance de la fenêtre : hook `on_save` + fermeture. */
var GALLERY_MINIPAINT_WATCH_MS = 700;

function galleryMinipaintEl() { return galleryById('gallery-minipaint'); }

function galleryMinipaintFrameEl() { return galleryById('gallery-minipaint-frame'); }

/** Chemin de montage de l'outil (capacités serveur, défaut « /minipaint/ »). */
function galleryMinipaintBaseUrl() {
  var caps = galleryToolCapability();
  var url = (caps && caps.url) ? String(caps.url) : '/minipaint/';
  if (url.charAt(url.length - 1) !== '/') url += '/';
  return url;
}

/** Langue d'ouverture de l'outil (capacités serveur, défaut « fr »). */
function galleryMinipaintLang() {
  var caps = galleryToolCapability();
  return (caps && caps.lang) ? String(caps.lang) : 'fr';
}

function galleryMinipaintBannerSet(parts) {
  var banner = galleryById('gallery-minipaint-banner');
  if (!banner) return;
  while (banner.firstChild) banner.removeChild(banner.firstChild);
  if (!parts || !parts.length) { banner.classList.add('hidden'); return; }
  banner.classList.remove('hidden');
  for (var i = 0; i < parts.length; i++) banner.appendChild(parts[i]);
}

function galleryMinipaintSetSpinner(on) {
  var sp = galleryById('gallery-minipaint-spinner');
  if (sp) sp.classList.toggle('hidden', !on);
}

function galleryMinipaintSetState(text) {
  var el = galleryById('gallery-minipaint-state');
  if (el) el.textContent = String(text === null || text === undefined ? '' : text);
}

/**
 * Accède à l'API JS de l'outil dans une fenêtre (iframe OU popup) : `null` si
 * la fenêtre n'est pas (encore) same-origin ou si le paquet n'a pas fini de
 * s'initialiser.
 */
function galleryMinipaintApiFrom(win) {
  if (!win) return null;
  try {
    var api = win.miniPaint;
    return (api && typeof api === 'object') ? api : null;
  } catch (e) {
    // cross-origin (ne doit jamais arriver : le vendor est servi par CE
    // serveur) → aucun accès possible, on le dit plus haut.
    return null;
  }
}

/** Accède à l'API JS de l'outil dans l'iframe de l'overlay de repli. */
function galleryMinipaintApi() {
  var frame = galleryMinipaintFrameEl();
  return frame ? galleryMinipaintApiFrom(frame.contentWindow) : null;
}

/** Bouton ✕ de l'overlay : branché UNE seule fois. */
function galleryBindMinipaintControls() {
  var btn = galleryById('gallery-minipaint-close');
  if (btn && !btn.__galleryMinipaintBound) {
    btn.__galleryMinipaintBound = true;
    btn.addEventListener('click', function () { galleryCloseTool(); });
  }
  var frame = galleryMinipaintFrameEl();
  if (frame && !frame.__galleryMinipaintBound) {
    frame.__galleryMinipaintBound = true;
    frame.addEventListener('load', function () { galleryMinipaintOnFrameLoad(); });
  }
}

/* ── Nouvelle fenêtre : ouverture, surveillance, fermeture ───────────────── */

/**
 * Ouvre l'outil dans une NOUVELLE FENÊTRE same-origin.
 *
 * @returns {Window|null} la fenêtre, ou `null` si le navigateur l'a bloquée
 *   (`window.open` rend `null`/`undefined`, ou une fenêtre déjà fermée) —
 *   l'appelant retombe alors sur l'overlay.
 */
function galleryMinipaintOpenWindow() {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
  var url = galleryMinipaintBaseUrl() + '?lang=' + encodeURIComponent(galleryMinipaintLang());
  var features = 'width=' + GALLERY_MINIPAINT_WIN_WIDTH
    + ',height=' + GALLERY_MINIPAINT_WIN_HEIGHT
    + ',menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes';
  var win = null;
  try {
    win = window.open(url, GALLERY_MINIPAINT_WIN_NAME, features);
  } catch (e) {
    win = null;
  }
  if (!win) return null;
  try { if (win.closed) return null; } catch (e2) { return null; }
  return win;
}

/** Met la fenêtre d'édition au premier plan (ou l'overlay). */
function galleryMinipaintFocus() {
  var mp = galleryState.minipaint;
  if (!mp || !mp.open) return false;
  if (mp.mode === 'fenetre' && mp.win) {
    try {
      if (!mp.win.closed && typeof mp.win.focus === 'function') {
        mp.win.focus();
        return true;
      }
    } catch (e) { /* ignoré */ }
    return false;
  }
  var el = galleryMinipaintEl();
  if (el && typeof el.focus === 'function') {
    try { el.focus(); return true; } catch (e2) { /* ignoré */ }
  }
  return false;
}

/** Période de surveillance (surchargeable en test headless). */
function galleryMinipaintWatchMs() {
  var ms = Number(galleryState.minipaintWatchMs);
  return (isFinite(ms) && ms >= 0) ? ms : GALLERY_MINIPAINT_WATCH_MS;
}

function galleryMinipaintStopWatch() {
  var mp = galleryState.minipaint;
  if (mp && mp.timer) {
    try { clearInterval(mp.timer); } catch (e) { /* ignoré */ }
    mp.timer = null;
  }
}

/**
 * Démarre la surveillance LÉGÈRE de la fenêtre d'édition (idempotent).
 *
 * Pourquoi : `on_save` vit dans le DOCUMENT de la fenêtre. Si l'utilisateur la
 * recharge (F5), le hook disparaît et « Enregistrer » redeviendrait un
 * téléchargement local — la surveillance le réinstalle (et repousse l'image).
 * Elle sert aussi à détecter la FERMETURE de la fenêtre (arrêt propre).
 */
function galleryMinipaintStartWatch() {
  galleryMinipaintStopWatch();
  var mp = galleryState.minipaint;
  if (!mp || typeof setInterval !== 'function') return false;
  mp.timer = setInterval(function () { galleryMinipaintWatchTick(); }, galleryMinipaintWatchMs());
  if (mp.timer && typeof mp.timer.unref === 'function') mp.timer.unref();
  return true;
}

/**
 * UN tour de surveillance de la fenêtre d'édition.
 *
 *  * fenêtre fermée → arrêt complet (aucun minuteur orphelin) ;
 *  * API `miniPaint` pas encore là → on repasse au tour suivant ;
 *  * `on_save` absent (fenêtre RECHARGÉE) → réinstallation du hook ;
 *  * DOCUMENT neuf (rechargement) → l'image est repoussée dans l'éditeur.
 *
 * @returns {boolean} vrai si l'API est prête (observable de test).
 */
function galleryMinipaintWatchTick() {
  var mp = galleryState.minipaint;
  if (!mp || mp.mode !== 'fenetre' || !mp.win) return false;
  var win = mp.win;
  var closed = false;
  try { closed = !!win.closed; } catch (e) { closed = true; }
  if (closed) { galleryMinipaintWindowClosed(); return false; }
  var api = galleryMinipaintApiFrom(win);
  if (!api || typeof api.open !== 'function') return false;
  var doc = null;
  try { doc = win.document || null; } catch (e) { doc = null; }
  // Document NEUF = fenêtre rechargée : le hook ET l'image sont perdus.
  if (doc && mp.doc !== doc) { mp.doc = doc; mp.pushed = false; }
  if (api.on_save !== galleryMinipaintSaveHook) galleryMinipaintInstallSaveHook(api);
  if (!mp.pushed) {
    mp.pushed = true;
    galleryMinipaintPushImage(api, mp.item);
  }
  return true;
}

/**
 * La fenêtre d'édition a été FERMÉE par l'utilisateur : arrêt de la
 * surveillance et remise à zéro de l'état (la galerie garde l'état enregistré,
 * déjà reflété par la vignette).
 */
function galleryMinipaintWindowClosed() {
  var mp = galleryState.minipaint;
  galleryMinipaintStopWatch();
  if (!mp) return false;
  mp.mode = '';
  mp.win = null;
  mp.doc = null;
  mp.pushed = false;
  mp.open = false;
  mp.item = null;
  mp.loading = false;
  mp.saving = false;
  mp.error = '';
  return true;
}

/** Ouvre l'overlay de REPLI (iframe same-origin) sur CE média. */
function galleryMinipaintStartOverlay(item) {
  var el = galleryMinipaintEl();
  var frame = galleryMinipaintFrameEl();
  if (!el || !frame) {
    galleryToast("Outil externe introuvable (index.html : #gallery-minipaint).", 'error');
    return false;
  }
  var mp = galleryState.minipaint;
  mp.open = true;
  mp.mode = 'overlay';
  mp.item = item;
  mp.win = null;
  mp.doc = null;
  mp.pushed = false;
  mp.hookInstalls = 0;
  mp.loading = true;
  mp.saving = false;
  mp.error = '';
  mp.triedImageParam = false;
  var fn = galleryById('gallery-minipaint-filename');
  if (fn) fn.textContent = item.filename || '';
  el.classList.remove('hidden');
  el.setAttribute('aria-hidden', 'false');
  galleryBindMinipaintControls();
  galleryMinipaintBannerSet(null);
  galleryMinipaintSetSpinner(true);
  galleryMinipaintSetState('Chargement…');
  frame.src = galleryMinipaintBaseUrl() + '?lang=' + encodeURIComponent(galleryMinipaintLang());
  return true;
}

/** Masque l'overlay et libère son iframe (le document chargé est détruit). */
function galleryMinipaintHideOverlay() {
  var frame = galleryMinipaintFrameEl();
  if (frame) {
    // Débranche l'API de l'iframe (référence morte) puis vide-la : le
    // document miniPaint et son historique sont libérés.
    try { var w = frame.contentWindow; if (w) w.miniPaint = null; } catch (e) { /* ignoré */ }
    try { frame.src = 'about:blank'; } catch (e2) { /* ignoré */ }
  }
  galleryMinipaintSetSpinner(false);
  galleryMinipaintBannerSet(null);
  galleryMinipaintSetState('');
  var fn = galleryById('gallery-minipaint-filename');
  if (fn) fn.textContent = '';
  var el = galleryMinipaintEl();
  if (el) {
    el.classList.add('hidden');
    el.setAttribute('aria-hidden', 'true');
  }
}

/**
 * Ouvre l'outil externe sur CE média : NOUVELLE FENÊTRE d'abord, overlay de
 * REPLI si le navigateur bloque la fenêtre.
 *
 * Refuse poliment quand `galleryToolAvailability` dit non (jamais de bouton
 * mort ni de fenêtre vide) : le message est le MÊME que celui du bouton.
 *
 * UNE SEULE session d'édition à la fois (fenêtre ou overlay) : l'état
 * `minipaint` porte UN média. Rouvrir sur la même image refocalise l'éditeur ;
 * sur une autre image, on refuse et on explique (aucun travail perdu).
 *
 * Chargement (fenêtre comme iframe) :
 *
 *   * CHEMIN B (par défaut — l'API JS existe) : le média est téléchargé ici
 *     (`GET /api/media/<id>/preview` si une VERSION ÉDITÉE existe, sinon
 *     `/api/media/<id>/download`, même origine, COOKIE DE SESSION COMPRIS)
 *     puis passé à `miniPaint.open(file, {name})` ;
 *   * CHEMIN A (repli de l'overlay, si l'API JS manque) : `?image=<url>` —
 *     miniPaint 5.0.1 ne décode PAS le paramètre (`location.search` brut),
 *     l'URL doit donc être passée TELLE QUELLE, et seulement si elle ne porte
 *     aucun caractère réservé.
 *
 * ⚠️ On n'utilise JAMAIS `/api/media/<id>/export` comme source : cette route
 * est un TÉLÉCHARGEMENT (`as_attachment=True`), elle reconvertit l'image et
 * peut répondre 202/503.
 */
function galleryOpenTool(item) {
  if (!item) { galleryToast("Sélectionnez une image à éditer.", 'info'); return false; }
  var av = galleryToolAvailability(item);
  if (!av.enabled) { galleryToast(av.reason, 'info'); return false; }
  var mp = galleryState.minipaint;
  if (mp.open && mp.item) {
    galleryMinipaintFocus();
    if (String(mp.item.id) === String(item.id)) {
      galleryToast("L'éditeur est déjà ouvert pour cette image.", 'info');
      return true;
    }
    galleryToast(
      "Un éditeur est déjà ouvert (" + (mp.item.filename || 'autre image')
      + "). Fermez-le avant d'en ouvrir un autre.", 'info');
    return false;
  }
  // 1) NOUVELLE FENÊTRE (chemin nominal).
  var win = galleryMinipaintOpenWindow();
  if (win) {
    mp.open = true;
    mp.mode = 'fenetre';
    mp.item = item;
    mp.win = win;
    mp.doc = null;
    mp.pushed = false;
    mp.hookInstalls = 0;
    mp.loading = true;
    mp.saving = false;
    mp.error = '';
    mp.triedImageParam = false;
    galleryMinipaintHideOverlay();
    galleryMinipaintStartWatch();
    galleryMinipaintWatchTick();
    return true;
  }
  // 2) REPLI : overlay plein onglet (iframe same-origin), jamais d'échec sec.
  galleryToast(
    "Fenêtre bloquée par le navigateur : l'éditeur s'ouvre dans l'onglet.",
    'info');
  return galleryMinipaintStartOverlay(item);
}

/** Ferme l'éditeur (fenêtre OU overlay) et libère ses ressources. */
function galleryCloseTool(force) {
  var mp = galleryState.minipaint;
  if (!mp || !mp.open) return false;
  if (!force && mp.saving && typeof window.confirm === 'function') {
    if (!window.confirm("Fermer l'éditeur ? L'enregistrement en cours sera abandonné.")) return false;
  }
  galleryMinipaintStopWatch();
  if (mp.mode === 'fenetre' && mp.win) {
    var w = mp.win;
    mp.win = null;
    try { if (!w.closed && typeof w.close === 'function') w.close(); } catch (e) { /* ignoré */ }
  }
  galleryMinipaintHideOverlay();
  mp.open = false;
  mp.mode = '';
  mp.item = null;
  mp.doc = null;
  mp.pushed = false;
  mp.loading = false;
  mp.saving = false;
  mp.error = '';
  mp.triedImageParam = false;
  return true;
}

/**
 * `load` de l'iframe (overlay de repli) : installe le HOOK DE RETOUR puis
 * pousse l'image.
 *
 * Le hook `on_save` est posé AVANT l'ouverture du document : sans lui, le
 * "File > Save" de l'outil écrirait sur le disque local au lieu de revenir
 * ici.
 */
function galleryMinipaintOnFrameLoad() {
  var mp = galleryState.minipaint;
  if (!mp || mp.mode !== 'overlay' || !mp.item) return;
  var frame = galleryMinipaintFrameEl();
  if (frame && frame.src === 'about:blank') return; // fermeture en cours
  var api = galleryMinipaintApi();
  if (api && typeof api.open === 'function') {
    galleryMinipaintInstallSaveHook(api);
    galleryMinipaintPushImage(api, mp.item);
    return;
  }
  // CHEMIN A : pas d'API JS exploitable → paramètre `?image=` (URL brute).
  if (!mp.triedImageParam) {
    mp.triedImageParam = true;
    var url = galleryMinipaintSourceUrl(mp.item);
    // miniPaint 5.0.1 lit `location.search` SANS décoder : le paramètre doit
    // donc être passé brut. On accepte l'URL TANT QU'elle ne porte aucun
    // caractère qui casserait la chaîne de requête (séparateurs, fragment,
    // espace, guillemets…) — sinon on refuse plutôt que de concaténer une
    // URL tronquée.
    if (/[&#=?%\s"'<>\\]/.test(url)) {
      galleryMinipaintFail(
        "L'API de l'éditeur externe est indisponible et l'URL du média ne peut "
        + 'pas être transmise telle quelle.'
      );
      return;
    }
    galleryMinipaintSetState('Chargement de l\'image…');
    var base = galleryMinipaintBaseUrl();
    frame.src = base + '?lang=' + encodeURIComponent(galleryMinipaintLang()) + '&image=' + url;
    return;
  }
  galleryMinipaintFail("L'éditeur externe n'a pas répondu (API miniPaint introuvable).");
}

/** Erreur visible de l'overlay (bandeau + etat + spinner off). */
function galleryMinipaintFail(message) {
  var mp = galleryState.minipaint;
  if (mp) { mp.loading = false; mp.error = String(message || ''); }
  galleryMinipaintSetSpinner(false);
  galleryMinipaintSetState('Erreur');
  galleryMinipaintBannerSet([galleryEditorMessage(message, 'error')]);
}

/**
 * Le hook de retour de l'outil — RÉFÉRENCE STABLE : la surveillance compare
 * l'IDENTITÉ (`api.on_save !== galleryMinipaintSaveHook`) pour savoir s'il faut
 * le réinstaller après un rechargement de la fenêtre.
 */
function galleryMinipaintSaveHook(file) {
  // La valeur rendue est une PROMESSE : rejetée → l'outil affiche l'erreur et
  // le document reste « non enregistré » (c'est exactement le contrat de
  // l'exemple officiel open-edit-save.html).
  return galleryMinipaintOnSave(file);
}

/** Branche le RETOUR de l'outil : `on_save({blob, name})` (contrat 5.0.1). */
function galleryMinipaintInstallSaveHook(api) {
  var mp = galleryState.minipaint;
  try {
    api.on_save = galleryMinipaintSaveHook;
    if (mp) mp.hookInstalls = (mp.hookInstalls || 0) + 1;
  } catch (e) {
    galleryMinipaintFail("Impossible d'installer le retour de l'éditeur externe.");
  }
}

/**
 * URL de la SOURCE poussée dans l'outil : la VERSION ÉDITÉE quand le média en
 * porte une (la ré-édition repart du travail précédent), sinon l'ORIGINAL.
 */
function galleryMinipaintSourceUrl(item) {
  if (!item) return '';
  if (item.kind === 'image' && item.has_edits) return galleryPreviewUrl(item);
  return galleryDownloadUrl(item);
}

/**
 * URL du PROJET À CALQUES miniPaint (`GET /api/media/<id>/project`).
 *
 * `null` quand le média n'en porte pas (`has_project` faux) : on n'émet alors
 * AUCUNE requête (jamais de 404 à l'ouverture de l'éditeur).
 *
 * ⚠️ Cette URL n'est JAMAIS utilisée pour le repli `?image=<url>` (chemin A,
 * qui attend une IMAGE) : seul le chemin B (`miniPaint.open`) la consomme.
 */
function galleryMinipaintProjectUrl(item) {
  if (!item || item.id === undefined || item.id === null) return null;
  if (!item.has_project) return null;
  return galleryApiBase() + '/media/' + encodeURIComponent(item.id) + '/project';
}

/** GET d'une URL → Blob (200 seulement : 202/503 ne sont PAS des images). */
function galleryMinipaintFetchBlob(url, expectType) {
  return fetch(url, { credentials: 'same-origin' }).then(function (res) {
    if (res.status !== 200) {
      throw new Error('Téléchargement du média impossible (HTTP ' + res.status + ').');
    }
    return res.blob().then(function (blob) {
      // Le TYPE du Blob est ce que miniPaint inspecte pour choisir le chemin
      // JSON (`application/json` → « JSON file of miniPaint ») : on ne dépend
      // pas du type renvoyé par le serveur (proxy, no-store, etc.).
      if (expectType && blob && blob.type !== expectType
          && typeof window.Blob === 'function') {
        try { return new window.Blob([blob], { type: expectType }); }
        catch (e) { return blob; }
      }
      return blob;
    });
  });
}

/**
 * Télécharge la source à pousser dans l'outil (même origine : cookie de
 * session compris) et l'habille en `File` dont l'EXTENSION correspond au type
 * réel des octets (miniPaint déduit le format de sortie de l'extension du nom).
 *
 * ORDRE DE PRIORITÉ (mutant W9) :
 *   1. PROJET À CALQUES (`GET /project` → `application/json`) — la ré-édition
 *      repart des CALQUES, pas de l'image aplatie ;
 *   2. VERSION ÉDITÉE (`/preview`) — mutant V7 : jamais l'original quand une
 *      édition existe ;
 *   3. ORIGINAL (`/download`).
 *
 * Un échec du téléchargement du projet (404 entre-temps, 503…) ne bloque pas
 * l'ouverture : on retombe sur la version éditée, puis sur l'original, plutôt
 * que d'afficher une erreur sèche.
 */
function galleryMinipaintFetchSource(item) {
  var original = galleryDownloadUrl(item);
  var edited = (item && item.kind === 'image' && item.has_edits)
    ? galleryPreviewUrl(item) : '';
  var project = (item && item.kind === 'image')
    ? galleryMinipaintProjectUrl(item) : null;
  var fallbackImage = edited
    ? galleryMinipaintFetchBlob(edited).then(function (blob) { return blob; },
      function () {
        // /preview peut répondre 202/503 (édition .edt en cours de rendu) :
        // repli HONNÊTE sur l'original plutôt qu'une erreur sèche.
        return galleryMinipaintFetchBlob(original);
      })
    : galleryMinipaintFetchBlob(original);
  var chain = project
    ? galleryMinipaintFetchBlob(project, 'application/json').then(function (blob) {
      // Marqueur de « c'est un projet » : le nom du File porte .json et le type
      // application/json — miniPaint 5.0.1 détecte le JSON sur l'un OU l'autre.
      return { blob: blob, project: true };
    }, function () {
      return fallbackImage.then(function (blob) { return { blob: blob, project: false }; });
    })
    : fallbackImage.then(function (blob) { return { blob: blob, project: false }; });
  return chain.then(function (got) {
    var blob = got.blob;
    var name = (item && item.filename) ? String(item.filename) : 'image.png';
    var stem = name.replace(/\.[A-Za-z0-9]+$/, '') || 'image';
    if (got.project) {
      name = stem + '.json';
      if (typeof window.File === 'function') {
        try { return new window.File([blob], name, { type: 'application/json' }); }
        catch (e) { /* repli : un Blob suffit à miniPaint.open */ }
      }
      return blob;
    }
    var ext = (blob && blob.type) ? galleryMinipaintExtForType(blob.type) : null;
    if (ext) name = stem + ext;
    try {
      if (typeof window.File === 'function') {
        return new window.File([blob], name, { type: blob.type || 'image/png' });
      }
    } catch (e) { /* repli : un Blob suffit à miniPaint.open */ }
    return blob;
  });
}

/** CHEMIN B : pousse l'image dans l'outil via son API JS.
 *
 * Le hook `on_save` est installé par l'APPELANT (chargement de l'iframe ou tour
 * de surveillance de la fenêtre) : une seule responsabilité, et la surveillance
 * reste la SEULE à réparer un hook perdu.
 */
function galleryMinipaintPushImage(api, item) {
  var id = item.id;
  galleryMinipaintFetchSource(item).then(function (source) {
    var mp = galleryState.minipaint;
    if (!mp || !mp.open || !mp.item || String(mp.item.id) !== String(id)) return null;
    // Le NOM du fichier source fait foi : `.json` pour un projet à calques
    // (miniPaint choisit alors `FileOpen.load_json`), l'extension de l'image
    // sinon.
    var name = (source && source.name)
      ? String(source.name) : String(item.filename || 'image.png');
    return Promise.resolve(api.open(source, { name: name })).then(function () {
      var cur = galleryState.minipaint;
      if (!cur || !cur.open || !cur.item || String(cur.item.id) !== String(id)) return;
      cur.loading = false;
      galleryMinipaintSetSpinner(false);
      galleryMinipaintBannerSet(null);
      galleryMinipaintSetState('Prêt');
    });
  }).catch(function (err) {
    var cur = galleryState.minipaint;
    if (!cur || !cur.open || !cur.item || String(cur.item.id) !== String(id)) return;
    galleryMinipaintFail((err && err.message) ? err.message : "Ouverture de l'image impossible.");
  });
}

/** Extension acceptée pour un type MIME (sinon `null` → refus expliqué). */
function galleryMinipaintExtForType(type) {
  var t = String(type || '').toLowerCase();
  if (t === 'image/jpg') t = 'image/jpeg';
  return GALLERY_MINIPAINT_EXT_BY_TYPE[t] || null;
}

/**
 * Valide le blob rendu par l'outil. LÈVE (message clair) plutôt que de
 * laisser passer un fichier que le serveur refusera APRÈS l'attente.
 */
function galleryMinipaintValidate(file) {
  var blob = (file && file.blob) ? file.blob : null;
  if (!blob) throw new Error("L'éditeur n'a renvoyé aucune image.");
  if (!(blob.size > 0)) throw new Error('Image vide : rien à enregistrer.');
  if (blob.size > GALLERY_MINIPAINT_MAX_BYTES) {
    throw new Error('Image trop volumineuse (maximum 2 Go).');
  }
  var ext = galleryMinipaintExtForType(blob.type);
  if (!ext) {
    throw new Error(
      'Format non pris en charge (« ' + (blob.type || 'inconnu')
      + " ») : exporte l'image en PNG, JPG ou WEBP."
    );
  }
  return { blob: blob, ext: ext, name: (file && file.name) ? String(file.name) : '' };
}

/**
 * API miniPaint de la SESSION d'édition en cours (fenêtre OU overlay iframe).
 *
 * Sert à l'export du projet à calques au moment où `on_save` est appelé :
 * `on_save` ne reçoit que l'IMAGE aplatie.
 */
function galleryMinipaintSessionApi() {
  var mp = galleryState.minipaint;
  if (!mp) return null;
  if (mp.mode === 'fenetre' && mp.win) return galleryMinipaintApiFrom(mp.win);
  return galleryMinipaintApi();
}

/**
 * Exporte le PROJET À CALQUES de la session : `miniPaint.export({type:'JSON'})`
 * (contrat 5.0.1 : `DocumentFile.encode('JSON')` → Blob `application/json`).
 *
 * Rend une promesse résolue à `Blob` ou `null` :
 *   - `null` quand l'API n'expose PAS `export` (paquet plus ancien) : on
 *     enregistre l'image seule, sans faire échouer le retour de l'outil ;
 *   - REJET quand `export` existe mais échoue : on n'enregistre RIEN plutôt
 *     que de perdre les calques en silence (le PUT aurait effacé l'ancien
 *     projet, qui ne correspondrait plus au nouveau rendu).
 */
function galleryMinipaintExportProject(api) {
  if (!api || typeof api.export !== 'function') return Promise.resolve(null);
  var out;
  try {
    out = api.export({ type: 'JSON' });
  } catch (e) {
    return Promise.reject(new Error(
      "Le projet à calques n'a pas pu être exporté (" + ((e && e.message) ? e.message : e)
      + ") : l'image n'a pas été enregistrée."
    ));
  }
  return Promise.resolve(out).then(function (blob) {
    if (!blob || !(blob.size > 0)) return null;
    return blob;
  }, function (e) {
    throw new Error(
      "Le projet à calques n'a pas pu être exporté (" + ((e && e.message) ? e.message : e)
      + ") : l'image n'a pas été enregistrée."
    );
  });
}

/**
 * Valide le projet à calques avant l'envoi (miroir du plafond serveur).
 *
 * Rend le Blob (ou `null` s'il n'y a rien à envoyer). LÈVE un message clair
 * au-delà de `GALLERY_MINIPAINT_PROJECT_MAX_BYTES` : le serveur répondrait 413
 * `edition_project_too_large` APRÈS avoir reçu des dizaines de mégaoctets.
 */
function galleryMinipaintValidateProject(project) {
  if (!project || !(project.size > 0)) return null;
  if (project.size > GALLERY_MINIPAINT_PROJECT_MAX_BYTES) {
    throw new Error(
      'Projet à calques trop volumineux (max '
      + Math.max(Math.floor(GALLERY_MINIPAINT_PROJECT_MAX_BYTES / (1024 * 1024)), 1)
      + " Mo) : l'image n'a pas été enregistrée. Supprimez ou fusionnez des calques, "
      + 'puis réessayez.'
    );
  }
  return project;
}

/**
 * Enregistre la VERSION ÉDITÉE du média : `PUT /api/media/<id>/edition`
 * (multipart, un seul envoi).
 *
 * MUTANT V1 : on n'appelle PLUS `init`/`chunk`/`complete` — aucun nouveau
 * média n'est créé. MUTANT V2 : la requête ne touche ni `final_path` ni le
 * fichier de l'original (le serveur écrit `edit/<base>_edited.<ext>` et met à
 * jour `has_edits`/`has_edition`/`thumb_rev`).
 */
function galleryMinipaintUploadEdition(file, item, project) {
  var v;
  try { v = galleryMinipaintValidate(file); }
  catch (e) { return Promise.reject(e); }
  if (!item || item.id === undefined || item.id === null) {
    return Promise.reject(new Error('Aucun média à mettre à jour.'));
  }
  var proj = null;
  try { proj = galleryMinipaintValidateProject(project); }
  catch (e2) { return Promise.reject(e2); }
  var base = galleryApiBase();
  var url = base + '/media/' + encodeURIComponent(item.id) + '/edition';
  var stem = String(item.filename || 'image').replace(/\.[A-Za-z0-9]+$/, '') || 'image';
  var fd = new FormData();
  fd.append('ext', v.ext);
  fd.append('data', v.blob, stem + v.ext);
  // PROJET À CALQUES (part OPTIONNELLE) : présent = conservé pour la
  // réouverture ; ABSENT = le serveur EFFACE l'ancien (il ne correspondrait
  // plus au rendu enregistré).
  if (proj) fd.append('project', proj, stem + '.json');
  galleryState.lastRequest = {
    method: 'PUT', url: url,
    body: { ext: v.ext, size: v.blob.size, project_size: proj ? proj.size : 0 },
  };
  return fetch(url, { method: 'PUT', credentials: 'same-origin', body: fd }).then(function (res) {
    return galleryJson(res).then(function (data) {
      if (!res.ok || !data || data.error) {
        var err = new Error((data && data.error) || ('HTTP ' + res.status));
        err.status = res.status;
        err.code = (data && data.code) || '';
        throw err;
      }
      return data;
    }, function () {
      var err2 = new Error('HTTP ' + res.status);
      err2.status = res.status;
      throw err2;
    });
  });
}

/** Le média est-il dans la page courante de la collection ? */
function galleryCollectionHasId(id) {
  var col = galleryState.collection;
  if (!col) return false;
  var total = (typeof col.total === 'number') ? col.total : 0;
  for (var i = 0; i < total; i++) {
    var it = (typeof col.at === 'function') ? col.at(i) : null;
    if (it && String(it.id) === String(id)) return true;
  }
  return false;
}

/** Sélectionne un média par id (après rechargement de la grille). */
function gallerySelectMediaById(id) {
  var grid = galleryState.grid;
  if (!grid || !grid.selection) return false;
  if (!galleryCollectionHasId(id)) return false;
  try {
    grid.selection.set([id]);
    return true;
  } catch (e) { return false; }
}

/**
 * RETOUR de l'outil : `on_save({blob, name})`.
 *
 * Succès → le MÊME média reçoit sa version éditée : l'item de la grille est
 * rafraîchi sur place (vignette `?v=<nouvelle révision>`), AUCUNE ligne n'est
 * ajoutée à la galerie, et l'éditeur reste ouvert (l'utilisateur peut itérer :
 * la ré-édition repart de la version éditée). Échec → la promesse est REJETÉE :
 * miniPaint affiche l'erreur et le document reste « non enregistré » (mutant
 * U5 : avaler l'erreur ferait croire à un enregistrement réussi).
 */
function galleryMinipaintOnSave(file) {
  var mp = galleryState.minipaint;
  var item = mp ? mp.item : null;
  if (mp) mp.saving = true;
  galleryMinipaintSetState('Enregistrement…');
  galleryMinipaintSetSpinner(true);
  // PROJET À CALQUES : l'outil ne livre que l'IMAGE aplatie via `on_save` — le
  // projet est demandé séparément (`export({type:'JSON'})`) sur la MÊME API,
  // puis joint au PUT : sans lui, rouvrir l'éditeur repartirait de l'image
  // plate et les calques seraient perdus.
  var upload;
  try {
    upload = galleryMinipaintExportProject(galleryMinipaintSessionApi())
      .then(function (project) {
        return galleryMinipaintUploadEdition(file, item, project);
      });
  } catch (e) {
    upload = Promise.reject(e);
  }
  return upload.then(function (updated) {
    var cur = galleryState.minipaint;
    if (cur) cur.saving = false;
    galleryMinipaintSetSpinner(false);
    galleryMinipaintBannerSet(null);
    if (cur && cur.mode === 'overlay') galleryMinipaintSetState('Prêt');
    if (item && updated) galleryApplyItemEditState(item, updated);
    // Le panneau d'infos suit : « Réinitialiser les modifications » devient
    // actif DÈS qu'une version éditée existe.
    galleryRefreshToolActionForCurrent();
    galleryToast(
      "Image enregistrée dans la galerie (version éditée). L'original est "
      + "conservé — « Réinitialiser les modifications » y revient.", 'success');
    return updated;
  }, function (err) {
    var cur = galleryState.minipaint;
    if (cur) cur.saving = false;
    var msg = (err && err.message) ? err.message : String(err || 'Échec inconnu');
    galleryMinipaintSetSpinner(false);
    galleryMinipaintSetState('Non enregistré');
    galleryMinipaintBannerSet([galleryEditorMessage(msg, 'error')]);
    throw new Error(msg);
  });
}

/* ── Réinitialiser les modifications (retour à l'original) ──────────────── */

/**
 * L'action « Réinitialiser les modifications » est-elle possible ?
 * Rend `{enabled, reason}` — un bouton grisé n'est JAMAIS muet.
 *
 * Elle n'est active QUE si le média porte une édition (`has_edits`) : le
 * serveur répondrait 404 `edition_absent` sinon (mutant V5).
 */
function galleryResetAvailability(item) {
  if (!item) return { enabled: false, reason: 'Aucun média sélectionné.' };
  if (!item.has_edits) {
    return {
      enabled: false,
      reason: "Aucune modification enregistrée pour ce média : il n'y a rien à réinitialiser.",
    };
  }
  return {
    enabled: true,
    reason: "Supprimer la version éditée et revenir à l'image d'origine (jamais modifiée).",
  };
}

/**
 * « Réinitialiser les modifications » : confirmation, puis
 * `DELETE /api/media/<id>/edition` (version éditée miniPaint) — ou
 * `DELETE /api/media/<id>/edits` si le média ne porte QUE l'ancienne édition
 * `.edt` (jamais de bouton mort : on ne renvoie pas l'utilisateur vers un 404).
 */
function galleryResetEdits(item) {
  var av = galleryResetAvailability(item);
  if (!av.enabled) { galleryToast(av.reason, 'info'); return Promise.resolve(false); }
  return new Promise(function (resolve) {
    galleryConfirm('Réinitialiser les modifications ?',
      "La version éditée sera supprimée et l'image d'origine (jamais modifiée) "
      + 'réapparaîtra dans la galerie.',
      function (ok) {
        if (!ok) { resolve(false); return; }
        resolve(galleryDeleteEdition(item));
      });
  });
}

/** Supprime l'édition du média et remet l'item (grille + vignette) à l'original. */
function galleryDeleteEdition(item) {
  if (!item || item.id === undefined || item.id === null) return Promise.resolve(false);
  var path = (item.has_edition === false)
    ? '/media/' + encodeURIComponent(item.id) + '/edits'
    : '/media/' + encodeURIComponent(item.id) + '/edition';
  return galleryEditsRequest('DELETE', path).then(function (data) {
    galleryApplyItemEditState(item, {
      thumb_rev: data.thumb_rev,
      thumb: data.thumb,
      has_edits: (data.has_edits !== undefined) ? !!data.has_edits : false,
      has_edition: false,
      // Le DELETE efface AUSSI le projet à calques : la réouverture repartira
      // de l'original, jamais d'un projet orphelin.
      has_project: (data && data.has_project !== undefined) ? !!data.has_project : false,
    });
    galleryRefreshToolActionForCurrent();
    galleryToast("Modifications réinitialisées : l'image d'origine est de nouveau affichée.", 'success');
    return true;
  }, function (err) {
    var msg = (err && err.message) ? String(err.message) : '';
    galleryToast('Réinitialisation impossible' + (msg ? ' : ' + msg : '.'), 'error');
    return false;
  });
}

/** GET /api/media/<id>/edits → document NORMALISÉ + état du rendu. */
function galleryEditorLoadEdits(item) {
  var ed = galleryState.editor;
  var id = item.id;
  ed.loading = true;
  ed.error = '';
  galleryRenderEditor();
  return galleryEditsRequest('GET', '/media/' + encodeURIComponent(id) + '/edits')
    .then(function (data) {
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return null;
      ed.loading = false;
      var api = window.HolafImageEditor;
      var doc = (data && data.edits) ? data.edits : null;
      var normalized = doc
        ? ((api && typeof api.normalizeEdits === 'function') ? api.normalizeEdits(doc) : doc)
        : null;
      // Modèle LOGIQUE de l'éditeur web : un réglage par type + les masques
      // (cf. galleryEditorLogicalFromDoc).
      ed.edits = normalized ? galleryEditorLogicalFromDoc(normalized) : null;
      ed.rev = Number((data && data.rev) || 0) || 0;
      ed.updatedAt = (data && data.updated_at) || '';
      ed.serverHasEdits = !!(data && data.has_edits);
      ed.serverRender = (data && data.render) || null;
      // Copie de TRAVAIL éditable (brouillon) : les curseurs ne touchent jamais
      // l'édition enregistrée avant le PUT.
      ed.draft = ed.edits
        ? (galleryEditorCloneEdits(ed.edits) || galleryEditorEmptyDraft())
        : galleryEditorEmptyDraft();
      // P-UI2 : le rail n'affiche que ce que le brouillon porte déjà (aucune
      // ligne pour une image sans édition).
      ed.active = galleryEditorActiveTypes(ed.draft);
      ed.openRow = '';
      ed.dirty = false;
      ed.saveError = '';
      // L'aperçu suit la VÉRITÉ serveur : `has_edits` a pu changer depuis la
      // liste (édition créée/supprimée dans un autre onglet).
      ed.item.has_edits = !!ed.serverHasEdits;
      galleryRenderEditor();
      galleryEditorStartPreview(ed.item);
      // Source du rendu CLIENT (original) : chargée une fois par ouverture.
      galleryEditorLoadSource(ed.item);
      return data;
    })
    .catch(function (err) {
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return null;
      ed.loading = false;
      ed.error = galleryEditorErrorMessage(err);
      galleryRenderEditor();
      return null;
    });
}

/* ── Aperçu de l'éditeur : 200 / 202 (réessai borné) / 503 ──────────────── */

/** Délai courant entre deux tentatives d'aperçu (surchargeable en test). */
function galleryPreviewRetryMs() {
  var ms = Number(galleryState.previewRetryMs);
  return (isFinite(ms) && ms >= 0) ? ms : GALLERY_PREVIEW_RETRY_MS;
}

function galleryEditorStartPreview(item) {
  var ed = galleryState.editor;
  galleryEditorCancelPreviewRetry();
  galleryEditorRevokePreviewUrl();
  var p = ed.preview;
  p.retries = 0;
  p.error = '';
  if (!ed.serverHasEdits) {
    // Sans édition : l'aperçu EST l'original (comportement historique).
    p.status = 'original';
    p.url = galleryDownloadUrl(item);
    p.urlFromBlob = false;
    galleryRenderEditorPreview();
    return Promise.resolve(null);
  }
  return galleryEditorPreviewAttempt(item);
}

function galleryEditorPreviewAttempt(item) {
  var ed = galleryState.editor;
  var p = ed.preview;
  p.attempt = (p.attempt || 0) + 1;
  var token = p.attempt;
  p.status = 'loading';
  p.error = '';
  galleryRenderEditorPreview();
  return galleryFetchPreview(item).then(function (r) {
    if (!ed.open || ed.item !== item || p.attempt !== token) return;
    if (r.state === 'ready') {
      p.status = 'ready';
      p.url = r.url;
      p.urlFromBlob = !!r.fromBlob;
      galleryRenderEditorPreview();
      return;
    }
    if (r.state === 'pending') {
      if (p.retries < GALLERY_PREVIEW_MAX_RETRY) {
        p.retries += 1;
        p.status = 'pending';
        galleryRenderEditorPreview();
        var timer = setTimeout(function () {
          p.timer = null;
          if (!ed.open || ed.item !== item || p.attempt !== token) return;
          galleryEditorPreviewAttempt(item);
        }, galleryPreviewRetryMs());
        if (timer && typeof timer.unref === 'function') timer.unref();
        p.timer = timer;
      } else {
        p.status = 'timeout';
        galleryRenderEditorPreview();
      }
      return;
    }
    p.status = 'error';
    p.error = r.error || "Le rendu de l'édition a échoué.";
    galleryRenderEditorPreview();
  });
}

function galleryEditorRetryButton() {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'gallery-action-btn gallery-editor-retry';
  btn.textContent = '↻ Réessayer';
  btn.title = "Relancer la demande d'aperçu";
  btn.addEventListener('click', function () {
    var ed = galleryState.editor;
    if (!ed.open || !ed.item) return;
    galleryEditorCancelPreviewRetry();
    ed.preview.retries = 0;
    galleryEditorPreviewAttempt(ed.item);
  });
  return btn;
}

/* ── Rendu du panneau : en-tête, contrôles (lecture seule), aperçu ────────── */

function galleryEditNumber(v) {
  if (typeof v !== 'number' || !isFinite(v)) return String(v === undefined || v === null ? '' : v);
  if (Math.round(v) === v) return String(v);
  return String(Math.round(v * 1000) / 1000);
}

/**
 * Résumé SÉRIALISABLE et en LECTURE SEULE des contrôles d'une édition (PUR,
 * testable) : bornes lues dans `CONTROLS_EXPORT` (jamais recopiées), zones
 * dans `zoneKeys`. Sert de vue de contrôle (tests de bornes) — l'UI éditable
 * de P3b construit ses curseurs directement depuis CONTROLS_EXPORT
 * (`galleryEditorSliderCard`).
 */
function galleryEditControlsSummary(edits) {
  var exp = galleryEditorExport() || {};
  var zoneKeys = Array.isArray(exp.zoneKeys) ? exp.zoneKeys : [];
  var neutral = exp.neutral || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = (edits && Array.isArray(edits.controls)) ? edits.controls : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var ctrl = list[i] || {};
    var type = String(ctrl.type || '');
    var entry = {
      position: i + 1,
      id: String(ctrl.id || ''),
      type: type,
      label: galleryEditControlLabel(type),
      model: 'unknown',
      values: [],
      file: '',
      feather: null,
    };
    if (maskType && type === maskType) {
      entry.model = 'mask';
      entry.label = galleryEditControlLabel(maskType);
      entry.file = (typeof ctrl.file === 'string') ? ctrl.file : '';
      entry.feather = (typeof ctrl.value === 'number') ? ctrl.value : 0;
      out.push(entry);
      continue;
    }
    var def = galleryEditorDef(type);
    if (!def) { out.push(entry); continue; }
    entry.model = (def.model === 'zones') ? 'zones' : 'value';
    if (entry.model === 'zones') {
      var zones = (ctrl.zones && typeof ctrl.zones === 'object') ? ctrl.zones : {};
      var nv = neutral[type];
      for (var z = 0; z < zoneKeys.length; z++) {
        var zone = zoneKeys[z];
        var v = (typeof zones[zone] === 'number') ? zones[zone] : nv;
        entry.values.push({
          zone: zone,
          zoneLabel: galleryEditZoneLabel(zone),
          value: v,
          min: def.min,
          max: def.max,
          unit: def.unit || '',
          displayScale: def.displayScale,
        });
      }
    } else {
      entry.values.push({
        zone: '',
        zoneLabel: '',
        value: (typeof ctrl.value === 'number') ? ctrl.value : def.neutral,
        min: def.min,
        max: def.max,
        unit: def.unit || '',
        displayScale: def.displayScale,
      });
    }
    out.push(entry);
  }
  return { count: out.length, controls: out };
}


/* ── P3b : brouillon éditable (curseurs générés depuis CONTROLS_EXPORT) ─── */

function galleryEditorCloneEdits(doc) {
  if (!doc || typeof doc !== 'object') return null;
  try { return JSON.parse(JSON.stringify(doc)); } catch (e) { return null; }
}

function galleryEditorEmptyDraft() {
  var exp = galleryEditorExport() || {};
  return {
    v: (typeof exp.schemaVersion === 'number') ? exp.schemaVersion : 2,
    controls: [],
  };
}

/** Définitions de contrôles de la brique (bornes MODÈLE + displayScale). */
function galleryEditorSliderDefs() {
  var exp = galleryEditorExport();
  var list = (exp && Array.isArray(exp.controls)) ? exp.controls : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && typeof list[i].id === 'string' && list[i].id) out.push(list[i]);
  }
  return out;
}

/** Libellés FR des FAMILLES de réglages (`CONTROLS_EXPORT.controls[].category`). */
var GALLERY_EDIT_FAMILY_LABELS = {
  basic: 'Essentiels',
  color: 'Couleur',
  effects: 'Effets',
};

/**
 * Familles de réglages du picker : groupées par `category` de la brique, dans
 * l'ordre du document (`CONTROLS_EXPORT.controls`). Aucune liste recopiée ici.
 */
function galleryEditorFamilies() {
  var defs = galleryEditorSliderDefs();
  var out = [];
  var byKey = {};
  for (var i = 0; i < defs.length; i++) {
    var def = defs[i];
    var key = (typeof def.category === 'string' && def.category) ? def.category : 'basic';
    if (!byKey[key]) {
      byKey[key] = {
        key: key,
        label: GALLERY_EDIT_FAMILY_LABELS[key] || key,
        defs: [],
      };
      out.push(byKey[key]);
    }
    byKey[key].defs.push(def);
  }
  return out;
}

/** Premier contrôle du brouillon ayant ce type (les autres sont conservés). */
function galleryEditorDraftControl(draft, type) {
  if (!draft || !Array.isArray(draft.controls)) return null;
  for (var i = 0; i < draft.controls.length; i++) {
    var c = draft.controls[i];
    if (c && typeof c === 'object' && c.type === type) return c;
  }
  return null;
}

/** Id de contrôle libre du brouillon (`c_<type>`, suffixé si collision). */
function galleryEditorUniqueId(draft, base) {
  var used = {};
  var list = (draft && Array.isArray(draft.controls)) ? draft.controls : [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && typeof list[i].id === 'string') used[list[i].id] = true;
  }
  if (!used[base]) return base;
  var n = 2;
  while (used[base + '_' + n]) n += 1;
  return base + '_' + n;
}

/** Valeur MODÈLE courante d'un contrôle/bande du brouillon (défaut : neutre). */
function galleryEditorDraftValue(draft, def, zone) {
  var ctrl = galleryEditorDraftControl(draft, def.id);
  var neutral = (typeof def.neutral === 'number') ? def.neutral : 0;
  if (def.model === 'zones') {
    var z = (ctrl && ctrl.zones && typeof ctrl.zones === 'object') ? ctrl.zones[zone] : null;
    if (typeof z === 'number') return z;
    var exp = galleryEditorExport() || {};
    var nv = (exp.neutral && typeof exp.neutral[def.id] === 'number') ? exp.neutral[def.id] : neutral;
    return nv;
  }
  if (ctrl && typeof ctrl.value === 'number') return ctrl.value;
  return neutral;
}

/**
 * Insère un NOUVEAU contrôle dans le brouillon : à la fin, ou juste AVANT le
 * premier masque (un contrôle placé après un masque ne s'appliquerait qu'à
 * l'intérieur de ce segment) — l'ordre relatif aux masques est preservé.
 */
function galleryEditorInsertControl(draft, ctrl) {
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var idx = -1;
  for (var i = 0; i < draft.controls.length; i++) {
    if (maskType && draft.controls[i] && draft.controls[i].type === maskType) { idx = i; break; }
  }
  if (idx < 0) draft.controls.push(ctrl);
  else draft.controls.splice(idx, 0, ctrl);
}

/* ── P-UI2 : rail en accordéon + picker (modèle PUR, testable) ──────────── */

/**
 * Types de réglages AFFICHÉS dans le rail (PUR) : tout ce que le brouillon
 * porte SAUF les masques, dans l'ordre du document, sans doublon (« un seul
 * réglage par type » — contrat de galleryEditorLogicalFromDoc).
 */
function galleryEditorActiveTypes(doc) {
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = (doc && Array.isArray(doc.controls)) ? doc.controls : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || typeof c !== 'object') continue;
    var type = (typeof c.type === 'string') ? c.type : '';
    if (!type) continue;
    if (maskType && type === maskType) continue;
    if (seen[type]) continue;
    seen[type] = true;
    out.push(type);
  }
  return out;
}

/**
 * Réordonne les contrôles du brouillon selon la liste de types du rail : les
 * réglages D'ABORD (dans l'ordre de `types`), les masques ENSUITE (inchangés) —
 * un réglage placé après un masque ne s'appliquerait qu'à ce segment.
 * Rend `true` si l'ordre du brouillon a RÉELLEMENT changé.
 */
function galleryEditorSyncDraftOrder(draft, types) {
  if (!draft || !Array.isArray(draft.controls)) return false;
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = draft.controls;
  var masks = [];
  var others = [];
  var byType = {};
  var order = [];
  var i;
  for (i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || typeof c !== 'object') { others.push(c); continue; }
    if (maskType && c.type === maskType) { masks.push(c); continue; }
    var t = (typeof c.type === 'string') ? c.type : '';
    if (!byType[t]) { byType[t] = []; order.push(t); }
    byType[t].push(c);
  }
  var out = [];
  var wanted = Array.isArray(types) ? types : [];
  for (i = 0; i < wanted.length; i++) {
    var bucket = byType[wanted[i]];
    if (!bucket) continue;
    for (var b = 0; b < bucket.length; b++) out.push(bucket[b]);
    delete byType[wanted[i]];
  }
  // Contrôles hors rail (ne devrait pas arriver) : conservés, dans l'ordre.
  for (i = 0; i < order.length; i++) {
    var rest = byType[order[i]];
    if (!rest) continue;
    for (var r = 0; r < rest.length; r++) out.push(rest[r]);
  }
  for (i = 0; i < others.length; i++) out.push(others[i]);
  for (i = 0; i < masks.length; i++) out.push(masks[i]);
  var same = out.length === list.length;
  for (i = 0; same && i < out.length; i++) if (out[i] !== list[i]) same = false;
  if (same) return false;
  draft.controls = out;
  return true;
}

/**
 * Ajoute une LIGNE au rail (aucun appel serveur). Le contrôle n'entre dans le
 * brouillon qu'au premier mouvement NON NEUTRE (galleryEditorSetControlValue) :
 * une ligne ajoutée ne salit donc pas le brouillon.
 */
function galleryEditorAddControl(type) {
  var ed = galleryState.editor;
  if (!ed || !ed.open) return false;
  var def = galleryEditorDef(type);
  if (!def) return false;
  if (!Array.isArray(ed.active)) ed.active = [];
  // Un seul réglage par type (contrat du modèle logique) : jamais de doublon.
  if (ed.active.indexOf(type) !== -1) return false;
  ed.active.push(type);
  ed.openRow = type;
  if (ed.picker) { ed.picker.open = false; ed.picker.family = ''; }
  galleryRenderEditorControls();
  return true;
}

/**
 * Retire une ligne du rail ET son contrôle du brouillon — le brouillon change
 * (donc `dirty`) : rien n'est envoyé avant « Enregistrer ».
 */
function galleryEditorRemoveControl(type) {
  var ed = galleryState.editor;
  if (!ed || !ed.open) return false;
  if (Array.isArray(ed.active)) {
    var idx = ed.active.indexOf(type);
    if (idx !== -1) ed.active.splice(idx, 1);
  }
  if (ed.draft && Array.isArray(ed.draft.controls)) {
    var kept = [];
    for (var i = 0; i < ed.draft.controls.length; i++) {
      var c = ed.draft.controls[i];
      if (c && typeof c === 'object' && c.type === type) continue;
      kept.push(c);
    }
    ed.draft.controls = kept;
  }
  if (ed.openRow === type) ed.openRow = '';
  ed.dirty = true;
  ed.saveError = '';
  galleryRenderEditorControls();
  galleryRenderEditorState();
  galleryRenderEditorFooter();
  galleryEditorScheduleLive();
  return true;
}

/**
 * Déplace une ligne du rail de `delta` (±1) ET l'ordre des contrôles du
 * brouillon (toujours AVANT le premier masque). Rend `true` si la ligne a bougé.
 */
function galleryEditorMoveControl(type, delta) {
  var ed = galleryState.editor;
  if (!ed || !ed.open || !Array.isArray(ed.active)) return false;
  var step = (Number(delta) < 0) ? -1 : 1;
  var i = ed.active.indexOf(type);
  if (i === -1) return false;
  var j = i + step;
  if (j < 0 || j >= ed.active.length) return false;
  ed.active.splice(i, 1);
  ed.active.splice(j, 0, type);
  // Le document suit le rail : sinon l'ordre affiché mentirait sur le rendu.
  if (galleryEditorSyncDraftOrder(ed.draft, ed.active)) {
    ed.dirty = true;
    ed.saveError = '';
    galleryEditorScheduleLive();
  }
  galleryRenderEditorControls();
  galleryRenderEditorState();
  galleryRenderEditorFooter();
  return true;
}

/**
 * Pastilles d'une ligne repliée (PUR) : une entrée par bande, `on` = la bande
 * n'est PAS au neutre de la brique (`CONTROLS_EXPORT.neutral` / `def.neutral`).
 * `value` est la valeur AFFICHÉE (modèle × displayScale), jamais recopiée.
 */
function galleryEditorControlChips(def, ctrl) {
  var out = [];
  if (!def || typeof def !== 'object') return out;
  var exp = galleryEditorExport() || {};
  var zoneKeys = Array.isArray(exp.zoneKeys) ? exp.zoneKeys : [];
  var scale = (typeof def.displayScale === 'number' && def.displayScale > 0) ? def.displayScale : 1;
  if (def.model === 'zones') {
    var neutralModel = (exp.neutral && typeof exp.neutral[def.id] === 'number')
      ? exp.neutral[def.id]
      : ((typeof def.neutral === 'number') ? def.neutral : 0);
    var zones = (ctrl && ctrl.zones && typeof ctrl.zones === 'object') ? ctrl.zones : {};
    for (var i = 0; i < zoneKeys.length; i++) {
      var zone = zoneKeys[i];
      var v = (typeof zones[zone] === 'number') ? zones[zone] : neutralModel;
      out.push({
        zone: zone,
        label: galleryEditZoneLabel(zone),
        value: galleryEditorSliderNumber(v * scale),
        on: v !== neutralModel,
      });
    }
    return out;
  }
  var nv = (typeof def.neutral === 'number') ? def.neutral : 0;
  var val = (ctrl && typeof ctrl.value === 'number') ? ctrl.value : nv;
  out.push({
    zone: '',
    label: '',
    value: galleryEditorSliderNumber(val * scale),
    on: val !== nv,
  });
  return out;
}

/**
 * Pose une valeur MODÈLE dans le brouillon (borne aux bornes de la brique).
 * Crée le contrôle s'il n'existe pas. Rend `true` si le brouillon a changé.
 */
function galleryEditorSetControlValue(def, zone, modelValue) {
  var ed = galleryState.editor;
  if (!def || typeof def.id !== 'string') return false;
  if (!ed.draft) ed.draft = galleryEditorEmptyDraft();
  if (!Array.isArray(ed.draft.controls)) ed.draft.controls = [];
  var v = Number(modelValue);
  if (!isFinite(v)) return false;
  if (v < def.min) v = def.min;
  if (v > def.max) v = def.max;
  var exp = galleryEditorExport() || {};
  var zoneKeys = Array.isArray(exp.zoneKeys) ? exp.zoneKeys : [];
  var neutral = (typeof def.neutral === 'number') ? def.neutral : 0;
  var ctrl = galleryEditorDraftControl(ed.draft, def.id);
  if (!ctrl) {
    ctrl = { id: galleryEditorUniqueId(ed.draft, 'c_' + def.id), type: def.id };
    if (def.model === 'zones') {
      ctrl.zones = {};
      for (var i = 0; i < zoneKeys.length; i++) ctrl.zones[zoneKeys[i]] = neutral;
      if (zoneKeys.indexOf(zone) === -1 && zone) ctrl.zones[zone] = neutral;
    } else {
      ctrl.value = neutral;
    }
    galleryEditorInsertControl(ed.draft, ctrl);
  }
  var changed = false;
  if (def.model === 'zones') {
    if (!ctrl.zones || typeof ctrl.zones !== 'object') ctrl.zones = {};
    if (ctrl.zones[zone] !== v) { ctrl.zones[zone] = v; changed = true; }
  } else {
    if (ctrl.value !== v) { ctrl.value = v; changed = true; }
  }
  if (changed) {
    ed.dirty = true;
    ed.saveError = '';
    galleryRenderEditorState();
    galleryRenderEditorFooter();
    // P-UI2 : les pastilles de la ligne suivent la valeur SANS re-rendre le
    // curseur (le focus et le défilement du rail sont préservés).
    galleryEditorUpdateControlHeader(def.id);
  }
  return changed;
}

/**
 * « Réinitialiser les réglages » (LOCAL, non enregistré) : retire les contrôles
 * tonaux/spatiaux du brouillon ; les MASQUES et le recadrage sont conservés.
 */
function galleryEditorResetDraft() {
  var ed = galleryState.editor;
  if (!ed.draft) ed.draft = galleryEditorEmptyDraft();
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = Array.isArray(ed.draft.controls) ? ed.draft.controls : [];
  var kept = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (c && typeof c === 'object' && maskType && c.type === maskType) kept.push(c);
  }
  ed.draft.controls = kept;
  ed.dirty = true;
  ed.saveError = '';
  galleryRenderEditorControls();
  galleryRenderEditorState();
  galleryRenderEditorFooter();
  galleryEditorScheduleLive();
  return true;
}


/* ── P3b/P3e : source client + aperçu LOCAL hors thread principal ──────────── */

function galleryEditorDebounceMs() {
  var ms = Number(galleryState.editorPreviewDebounceMs);
  return (isFinite(ms) && ms >= 0) ? ms : GALLERY_EDITOR_PREVIEW_DEBOUNCE;
}

/** Délai d'ARRÊT du mouvement avant le rendu d'aperçu PLEINE résolution. */
function galleryEditorFinalDebounceMs() {
  var ms = Number(galleryState.editorLiveFinalDebounceMs);
  return (isFinite(ms) && ms >= 0) ? ms : GALLERY_EDITOR_LIVE_FINAL_DEBOUNCE;
}

/** Côté long de l'aperçu RÉDUIT rendu pendant un mouvement. */
function galleryEditorLiveFastSide() {
  var side = Number(galleryState.editorLiveFastSide);
  if (!isFinite(side) || side < 16) return GALLERY_EDITOR_LIVE_FAST_SIDE;
  return Math.floor(side + 0.5);
}

function galleryEditorCancelLive() {
  var ed = galleryState.editor;
  if (!ed) return;
  if (ed.liveTimer) { clearTimeout(ed.liveTimer); ed.liveTimer = null; }
  if (ed.liveFinalTimer) { clearTimeout(ed.liveFinalTimer); ed.liveFinalTimer = null; }
}

/**
 * Charge l'ORIGINAL du média et le réduit à une taille d'aperçu (≤ 1024 px)
 * pour le rendu CLIENT de la brique. Une seule requête par ouverture.
 */
function galleryEditorLoadSource(item) {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!src || src.status === 'loading' || src.status === 'ready') return Promise.resolve(null);
  src.status = 'loading';
  src.error = '';
  var doc = (typeof window !== 'undefined' && window.document) ? window.document : document;
  return fetch(galleryDownloadUrl(item), { credentials: 'same-origin' }).then(function (res) {
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0));
    return res.blob();
  }).then(function (blob) {
    return new Promise(function (resolve, reject) {
      var objUrl = galleryPreviewObjectUrl(blob);
      if (!objUrl) { reject(new Error('Blob URL indisponible')); return; }
      var ImgCtor = (typeof window !== 'undefined' && window.Image) ? window.Image : Image;
      var img = new ImgCtor();
      img.onload = function () {
        try {
          var w = img.naturalWidth || img.width || 0;
          var h = img.naturalHeight || img.height || 0;
          if (!(w > 0) || !(h > 0)) { reject(new Error('dimensions source invalides')); return; }
          var scale = Math.min(1, GALLERY_EDITOR_PREVIEW_MAX_SIDE / Math.max(w, h));
          var pw = Math.max(1, Math.round(w * scale));
          var ph = Math.max(1, Math.round(h * scale));
          var canvas = doc.createElement('canvas');
          canvas.width = pw;
          canvas.height = ph;
          var ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx) { reject(new Error('Canvas 2D indisponible')); return; }
          ctx.drawImage(img, 0, 0, pw, ph);
          var data = ctx.getImageData(0, 0, pw, ph);
          resolve({ rgba: new Uint8ClampedArray(data.data), w: pw, h: ph, scale: scale });
        } catch (e) {
          reject(e);
        } finally {
          galleryPreviewRevokeUrl(objUrl);
        }
      };
      img.onerror = function () {
        galleryPreviewRevokeUrl(objUrl);
        reject(new Error('image source illisible'));
      };
      img.src = objUrl;
    });
  }).then(function (source) {
    if (!ed.open || ed.item !== item) return null;
    src.status = 'ready';
    src.rgba = source.rgba;
    src.w = source.w;
    src.h = source.h;
    src.scale = source.scale;
    src.error = '';
    src.reduced = null;             // P3e : recalculée à la demande (une fois)
    ed.sourceRev = (ed.sourceRev || 0) + 1;
    // P3e : avec un Worker, l'aperçu part HORS du thread principal (réduit
    // puis pleine résolution) ; sans Worker, repli synchrone (P3b).
    if (galleryEditorWorkerUsable()) galleryEditorScheduleLive();
    else galleryEditorApplyLivePreview();
    return source;
  }).catch(function (err) {
    if (!ed.open || ed.item !== item) return null;
    src.status = 'error';
    src.error = (err && err.message) ? err.message : 'source illisible';
    galleryRenderEditorLiveNote();
    return null;
  });
}

/* ── P3e : réduction ENTIÈRE de la source d'aperçu (aperçu rapide) ───────── */

/**
 * Réduit un tableau RGBA au côté long `maxSide` — ENTIER, sans flottant :
 * moyenne de bloc `(somme + n/2) // n` sur la région source de chaque pixel
 * de sortie. Ne sert QU'À l'aperçu RAPIDE pendant un mouvement : ce résultat
 * n'est JAMAIS présenté comme l'aperçu final (qui reste le rendu de la brique
 * à la résolution d'aperçu, 0 LSB).
 * @returns {{rgba:Uint8ClampedArray,w:number,h:number}|null} null si rien à réduire
 */
function galleryEditorDownscaleRgba(rgba, w, h, maxSide) {
  var W = Math.floor(Number(w) + 0.5);
  var H = Math.floor(Number(h) + 0.5);
  var side = Math.floor(Number(maxSide) + 0.5);
  if (!rgba || !(W > 0) || !(H > 0) || !(side > 0)) return null;
  if (rgba.length !== W * H * 4) return null;
  var longSide = W > H ? W : H;
  if (longSide <= side) return null;
  var outW = (W === longSide)
    ? side
    : Math.max(1, Math.floor((W * side * 2 + longSide) / (2 * longSide)));
  var outH = (H === longSide)
    ? side
    : Math.max(1, Math.floor((H * side * 2 + longSide) / (2 * longSide)));
  var out = new Uint8ClampedArray(outW * outH * 4);
  for (var oy = 0; oy < outH; oy++) {
    var y0 = Math.floor((oy * H) / outH);
    var y1 = Math.floor(((oy + 1) * H) / outH);
    if (y1 <= y0) y1 = Math.min(H, y0 + 1);
    for (var ox = 0; ox < outW; ox++) {
      var x0 = Math.floor((ox * W) / outW);
      var x1 = Math.floor(((ox + 1) * W) / outW);
      if (x1 <= x0) x1 = Math.min(W, x0 + 1);
      var sr = 0;
      var sg = 0;
      var sb = 0;
      var sa = 0;
      var count = 0;
      for (var y = y0; y < y1; y++) {
        var row = y * W;
        for (var x = x0; x < x1; x++) {
          var i = (row + x) * 4;
          sr += rgba[i];
          sg += rgba[i + 1];
          sb += rgba[i + 2];
          sa += rgba[i + 3];
          count += 1;
        }
      }
      var di = (oy * outW + ox) * 4;
      var half = count >> 1;
      out[di] = Math.floor((sr + half) / count);
      out[di + 1] = Math.floor((sg + half) / count);
      out[di + 2] = Math.floor((sb + half) / count);
      out[di + 3] = Math.floor((sa + half) / count);
    }
  }
  return { rgba: out, w: outW, h: outH };
}

/** Source d'aperçu RÉDUITE (calculée une seule fois, mémoïsée sur ed.source). */
function galleryEditorLiveReducedSource() {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!src || src.status !== 'ready' || !src.rgba) return null;
  var side = galleryEditorLiveFastSide();
  if (Math.max(src.w, src.h) <= side) return null;
  if (src.reduced && src.reduced.w > 0 && src.reduced.h > 0) return src.reduced;
  var reduced = galleryEditorDownscaleRgba(src.rgba, src.w, src.h, side);
  if (!reduced) return null;
  src.reduced = reduced;
  return reduced;
}

/**
 * Vrai si un aperçu RÉDUIT est possible : source plus grande que le côté
 * réduit ET pas de masque NON VIDE.
 *
 * P-UI3b (H2/T2) : un masque VIDE (tous zéros) ne bloque plus la réduction —
 * un simple clic « Nouveau masque » ne dégrade plus l'aperçu en pleine
 * résolution. Un masque est « vide » d'après le drapeau `nonEmpty` tenu par le
 * dessin (aucun parcours de 786 432 octets à chaque mouvement).
 */
function galleryEditorLiveCanReduce() {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!src || src.status !== 'ready' || !src.rgba) return false;
  if (Math.max(src.w, src.h) <= galleryEditorLiveFastSide()) return false;
  var masks = ed.masks || {};
  var keys = Object.keys(masks);
  for (var i = 0; i < keys.length; i++) {
    var m = masks[keys[i]];
    if (!m || !m.gray || !(m.w > 0) || !(m.h > 0)) continue;
    if (!galleryEditorMaskIsEmpty(m)) return false;   // masque NON VIDE : pleine résolution
  }
  return !!galleryEditorLiveReducedSource();
}

/* ── P3e : Worker module (rendu hors thread principal) ───────────────────── */

/** Fabrique de Worker : injectable en test, `window.Worker` sinon. */
function galleryEditorWorkerFactory() {
  var custom = galleryState.editorWorkerFactory;
  if (typeof custom === 'function') return custom;
  var W = (typeof window !== 'undefined') ? window.Worker : null;
  if (typeof W !== 'function') return null;
  var url = GALLERY_EDITOR_WORKER_URL;
  return function () { return new W(url, { type: 'module' }); };
}

/** Vrai si le rendu peut être délégué à un Worker. */
function galleryEditorWorkerUsable() {
  var ed = galleryState.editor;
  if (ed.workerBroken) return false;
  return !!galleryEditorWorkerFactory();
}

/** Worker en service (créé à la demande) ou `null` si indisponible. */
function galleryEditorEnsureWorker() {
  var ed = galleryState.editor;
  if (ed.worker) return ed.worker;
  if (ed.workerBroken) return null;
  var factory = galleryEditorWorkerFactory();
  if (!factory) { ed.workerBroken = true; return null; }
  var worker = null;
  try { worker = factory(); } catch (e) { worker = null; }
  if (!worker || typeof worker.postMessage !== 'function') {
    ed.workerBroken = true;
    return null;
  }
  ed.worker = worker;
  ed.workerSourceRev = 0;
  worker.onmessage = function (ev) { galleryEditorOnWorkerMessage(ev && ev.data); };
  worker.onerror = function () { galleryEditorWorkerFallback(); };
  return worker;
}

/**
 * Libère le Worker (fermeture du panneau, erreur) ; `broken` → abandon
 * DÉFINITIF (plus aucun Worker pour ce panneau).
 * Ne déclenche AUCUN rendu : le repli est décidé par l'appelant, une seule
 * fois (`galleryEditorWorkerFallback` ou le repli débouncé de
 * `galleryEditorScheduleLive`) — un échec ne produit jamais deux rendus.
 * @returns {object|null} le Worker libéré (ou null s'il n'y en avait pas)
 */
function galleryEditorReleaseWorker(broken) {
  var ed = galleryState.editor;
  var worker = ed.worker;
  ed.worker = null;
  ed.workerSourceRev = 0;
  if (worker) {
    try { worker.onmessage = null; worker.onerror = null; } catch (e) { /* ignore */ }
    try { if (typeof worker.terminate === 'function') worker.terminate(); } catch (e2) { /* ignore */ }
  }
  if (broken) ed.workerBroken = true;
  return worker;
}

/**
 * Repli après un échec du Worker (`worker.onerror`, ou message `error` d'un
 * rendu) : le Worker est abandonné définitivement et les minuteries d'aperçu
 * en cours sont vidées. P-UI3b (H3) : le repli est PLANIFIÉ à la prochaine
 * frame (jamais un calcul synchrone dans le gestionnaire d'évènement du
 * Worker) — un seul rendu, et la note dit honnêtement que le repli est lent.
 * @returns {null}
 */
function galleryEditorWorkerFallback() {
  var ed = galleryState.editor;
  galleryEditorReleaseWorker(true);
  if (!ed || !ed.open) return null;
  galleryEditorCancelLive();
  var gen = ed.liveGen;
  galleryEditorNextFrame(function () {
    var st = galleryState.editor;
    if (!st || !st.open || st.liveGen !== gen) return;
    if (st.live && st.live.status === 'ready' && st.live.gen === gen) return;
    galleryEditorApplyLivePreview();
  });
  galleryRenderEditorLiveNote();
  return null;
}

/** Prochaine frame (rAF si disponible) — sinon un timer court. */
function galleryEditorNextFrame(fn) {
  try {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      return window.requestAnimationFrame(fn);
    }
  } catch (e) { /* repli timer */ }
  var timer = setTimeout(fn, 16);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

/** Pousse la source d'aperçu (pleine + réduite) dans le Worker — une fois. */
function galleryEditorPushSource(worker) {
  var ed = galleryState.editor;
  var src = ed.source;
  if (ed.workerSourceRev === ed.sourceRev) return true;
  var reduced = galleryEditorLiveReducedSource();
  try {
    worker.postMessage({
      type: 'source',
      full: { w: src.w, h: src.h, rgba: new Uint8ClampedArray(src.rgba) },
      reduced: reduced
        ? { w: reduced.w, h: reduced.h, rgba: new Uint8ClampedArray(reduced.rgba) }
        : null,
    });
  } catch (e) { return false; }
  ed.workerSourceRev = ed.sourceRev;
  return true;
}

/**
 * Document de pipeline NORMALISÉ du brouillon : c'est EXACTEMENT celui que le
 * PUT enverrait (`galleryEditorSave`) — l'aperçu et l'enregistrement rendent
 * donc le même document.
 */
function galleryEditorLiveDoc() {
  var ed = galleryState.editor;
  var api = window.HolafImageEditor;
  var doc = galleryEditorRenderControlsDoc(ed.draft || galleryEditorEmptyDraft());
  if (api && typeof api.normalizeEdits === 'function') {
    try { return api.normalizeEdits(doc); } catch (e) { return doc; }
  }
  return doc;
}

/** Masques locaux au format de la brique ({id: {gray, w, h}}). */
function galleryEditorLiveMasks() {
  var ed = galleryState.editor;
  var out = {};
  var masks = ed.masks || {};
  var keys = Object.keys(masks);
  for (var i = 0; i < keys.length; i++) {
    var m = masks[keys[i]];
    if (m && m.gray && m.w > 0 && m.h > 0) out[keys[i]] = { gray: m.gray, w: m.w, h: m.h };
  }
  return out;
}

/**
 * Pousse les MASQUES dans le Worker — UNE FOIS PAR RÉVISION (P-UI3b/H2/T4).
 * Avant : chaque demande finale re-clonait until 786 Ko de gris. Ici, le
 * Worker garde les masques et `render` ne porte plus que le document.
 */
function galleryEditorPushMasks(worker) {
  var ed = galleryState.editor;
  if (ed.workerMaskRev === ed.maskRev) return true;
  var masks = galleryEditorLiveMasks();
  try { worker.postMessage({ type: 'masks', masks: masks }); } catch (e) { return false; }
  ed.workerMaskRev = ed.maskRev;
  return true;
}

/** Ids des masques locaux VIDES (tous zéros) : le rendu RÉDUIT les reçoit en
 * masques zéro de la taille réduite (le Worker en tient un seul en cache). */
function galleryEditorEmptyMaskIds() {
  var ed = galleryState.editor;
  var out = [];
  var masks = ed.masks || {};
  var keys = Object.keys(masks);
  for (var i = 0; i < keys.length; i++) {
    var m = masks[keys[i]];
    if (m && m.gray && m.w > 0 && m.h > 0 && galleryEditorMaskIsEmpty(m)) out.push(keys[i]);
  }
  return out;
}

/**
 * Demande un rendu d'aperçu au Worker.
 * @param {string} mode 'fast' (résolution réduite, pendant le mouvement) ou
 *                      'final' (résolution d'aperçu, après l'arrêt)
 * @returns {boolean} vrai si la demande est partie dans le Worker
 */
function galleryEditorRequestLive(mode) {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!ed.open || !src || src.status !== 'ready' || !src.rgba) return false;
  var worker = galleryEditorEnsureWorker();
  if (!worker) return false;
  if (!galleryEditorPushSource(worker)) { galleryEditorReleaseWorker(true); return false; }
  var isFinal = (mode === 'final');
  if (isFinal && !galleryEditorPushMasks(worker)) { galleryEditorReleaseWorker(true); return false; }
  var msg = {
    type: 'render',
    seq: ++ed.workerSeq,
    gen: ed.liveGen,
    mode: isFinal ? 'final' : 'fast',
    edits: galleryEditorLiveDoc(),
  };
  // P-UI3b : les masques ne voyagent PLUS dans la demande (ils sont poussés
  // une fois par révision) ; le rendu RÉDUIT ne reçoit que les masques VIDES.
  if (!isFinal) msg.emptyMasks = galleryEditorEmptyMaskIds();
  try { worker.postMessage(msg); } catch (e) {
    galleryEditorReleaseWorker(true);
    return false;
  }
  if (!ed.live || ed.live.status !== 'ready') {
    ed.live = {
      status: 'pending', w: 0, h: 0, error: '', warnings: [],
      final: false, gen: ed.liveGen,
    };
  }
  return true;
}

/**
 * Réponse du Worker : `result` (affiché si la génération est la DERNIÈRE —
 * sinon JETÉ : le plus ancien n'écrase jamais le dernier) ou `error`.
 */
function galleryEditorOnWorkerMessage(data) {
  var ed = galleryState.editor;
  if (!data || typeof data !== 'object' || !ed || !ed.open) return;
  if (data.type === 'error') {
    if (data.gen !== undefined && data.gen !== ed.liveGen) {
      ed.liveDiscarded = (ed.liveDiscarded || 0) + 1;
      return;
    }
    // P3e : un échec DÉTERMINISTE de rendu ne laisse pas l'aperçu en erreur —
    // même traitement que `worker.onerror` : le Worker est abandonné et le
    // repli synchrone rend l'aperçu (UN seul rendu).
    var srcErr = ed.source;
    if (srcErr && srcErr.status === 'ready' && srcErr.rgba) {
      galleryEditorWorkerFallback();
      return;
    }
    // Aucune source utilisable : l'erreur du Worker est affichée honnêtement.
    galleryEditorReleaseWorker(true);
    ed.live = {
      status: 'error', w: 0, h: 0,
      error: String(data.message || 'rendu local impossible'),
      warnings: [], final: false, gen: data.gen,
    };
    galleryRenderEditorLiveNote();
    galleryRenderEditorPreview();
    return;
  }
  if (data.type !== 'result') return;
  if (!data.rgba || !(data.w > 0) || !(data.h > 0)) return;
  // ANNULATION : seule la dernière génération du brouillon gagne.
  if (data.gen !== ed.liveGen) {
    ed.liveDiscarded = (ed.liveDiscarded || 0) + 1;
    return;
  }
  var isFinal = (data.mode === 'final');
  // Un aperçu PLEINE résolution déjà affiché pour cette génération n'est
  // jamais dégradé par un rendu réduit arrivé après lui.
  if (!isFinal && ed.live && ed.live.final && ed.live.gen === data.gen) {
    ed.liveDiscarded = (ed.liveDiscarded || 0) + 1;
    return;
  }
  ed.workerAnswerSeq = data.seq;
  galleryEditorApplyLiveResult(
    { rgba: data.rgba, w: data.w, h: data.h, warnings: data.warnings || [] },
    { final: isFinal, gen: data.gen });
}

/**
 * Applique un résultat de la brique (Worker OU repli synchrone) : état `live`,
 * blit dans le canvas d'aperçu, note honnête et bascule d'affichage.
 */
function galleryEditorApplyLiveResult(result, meta) {
  var ed = galleryState.editor;
  var isFinal = !(meta && meta.final === false);
  ed.live = {
    status: 'ready', w: result.w, h: result.h, error: '',
    warnings: (result && result.warnings) || [],
    final: isFinal,
    gen: (meta && typeof meta.gen === 'number') ? meta.gen : ed.liveGen,
  };
  ed.liveRgba = result.rgba;
  ed.liveRenders = (ed.liveRenders || 0) + 1;
  // P-UI1 : l'aperçu local est appliqué à l'UNIQUE image affichée (WYSIWYG).
  galleryEditorShowLive(result);
  galleryRenderEditorLiveNote();
  galleryRenderEditorPreview();
  return result;
}

/**
 * Planifie l'aperçu LOCAL après un mouvement (curseur, pinceau, feather,
 * masque) :
 *   - brouillon PROPRE (ouverture) → rendu PLEINE résolution TOUT DE SUITE
 *     (H4a : jamais l'aperçu réduit flou comme premier affichage) ;
 *   - Worker utilisable et source RÉDUCTIBLE → rendu RÉDUIT immédiat (le
 *     Worker coalesce) puis rendu PLEINE résolution après l'arrêt du mouvement ;
 *   - Worker utilisable mais source non réductible (petite source ou masque
 *     NON VIDE) → demande FINALE DÉBOUNCÉE (H2/T3 : plus une demande par
 *     mouvement) ;
 *   - sinon (sans Worker) → UN rendu synchrone après un débounce ALLONGÉ
 *     quand le Worker a échoué (H3 : jamais un calcul par input).
 */
function galleryEditorScheduleLive() {
  var ed = galleryState.editor;
  if (!ed.open) return;
  ed.liveGen = (ed.liveGen || 0) + 1;
  var gen = ed.liveGen;
  galleryEditorCancelLive();
  var src = ed.source;
  var ready = !!(src && src.status === 'ready' && src.rgba);
  if (ready && galleryEditorWorkerUsable()) {
    if (!ed.dirty) {
      // H4a : ouverture d'une image sans modification → premier rendu FINAL.
      if (galleryEditorRequestLive('final')) return;
    } else if (galleryEditorLiveCanReduce()) {
      // Réduit TOUT DE SUITE (le Worker coalesce : la dernière demande gagne),
      // puis PLEINE résolution après l'arrêt du mouvement.
      if (galleryEditorRequestLive('fast')) {
        galleryEditorScheduleFinalLive(gen);
        return;
      }
    } else {
      // Masque non vide / petite source : pleine résolution, DÉBOUNCÉE.
      galleryEditorScheduleFinalLive(gen);
      return;
    }
    // Worker qui vient de lâcher → repli synchrone ci-dessous.
  }
  // REPLI SYNCHRONE (sans Worker) : un seul rendu après le débounce.
  var timer = setTimeout(function () {
    ed.liveTimer = null;
    if (!galleryState.editor.open || ed.liveGen !== gen) return;
    galleryEditorApplyLivePreview();
  }, galleryEditorFallbackDebounceMs());
  if (timer && typeof timer.unref === 'function') timer.unref();
  ed.liveTimer = timer;
}

/** Demande FINALE différée (arrêt du mouvement) — repli synchrone si le
 * Worker lâche entre-temps. */
function galleryEditorScheduleFinalLive(gen) {
  var ed = galleryState.editor;
  var timer = setTimeout(function () {
    ed.liveFinalTimer = null;
    if (!galleryState.editor.open || ed.liveGen !== gen) return;
    if (!galleryEditorRequestLive('final')) galleryEditorApplyLivePreview();
  }, galleryEditorFinalDebounceMs());
  if (timer && typeof timer.unref === 'function') timer.unref();
  ed.liveFinalTimer = timer;
}

/** Débounce du repli synchrone : ALLONGÉ quand le Worker a échoué (H3). */
function galleryEditorFallbackDebounceMs() {
  var base = galleryEditorDebounceMs();
  var ed = galleryState.editor;
  if (ed && ed.workerBroken) return Math.max(base, GALLERY_EDITOR_FALLBACK_DEBOUNCE);
  return base;
}

/**
 * Aperçu IMMÉDIAT côté client (REPLI SYNCHRONE — sans Worker) :
 * `window.HolafImageEditor.render` (le MÊME code que le serveur, 0 LSB)
 * appliqué au brouillon NORMALISÉ sur la source réduite. C'est le chemin de
 * repli quand aucun Worker n'est disponible ; le chemin normal est le Worker
 * (`galleryEditorRequestLive`). AUCUN appel serveur.
 * @returns {object|null} résultat de la brique ({rgba,w,h,warnings})
 */
function galleryEditorApplyLivePreview() {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!ed.open) return null;
  if (!src || src.status !== 'ready' || !src.rgba) {
    ed.live = { status: 'idle', w: 0, h: 0, error: '', warnings: [], final: false, gen: ed.liveGen };
    galleryRenderEditorLiveNote();
    galleryRenderEditorPreview();
    return null;
  }
  var api = window.HolafImageEditor;
  if (!api || typeof api.render !== 'function') {
    ed.live = {
      status: 'error', w: 0, h: 0, error: 'brique image-editor indisponible',
      warnings: [], final: false, gen: ed.liveGen,
    };
    galleryRenderEditorLiveNote();
    return null;
  }
  var result;
  try {
    result = api.render(src.rgba, src.w, src.h, galleryEditorLiveDoc(), { masks: ed.masks || {} });
  } catch (e) {
    ed.live = {
      status: 'error', w: 0, h: 0,
      error: (e && e.message) ? e.message : 'rendu local impossible',
      warnings: [], final: false, gen: ed.liveGen,
    };
    galleryRenderEditorLiveNote();
    galleryRenderEditorPreview();
    return null;
  }
  return galleryEditorApplyLiveResult(result, { final: true, gen: ed.liveGen });
}

/**
 * Dimensions d'AFFICHAGE de l'aperçu = celles du rendu PLEINE résolution du
 * brouillon courant (recadrage compris) : la taille affichée ne saute donc
 * jamais entre un aperçu réduit et l'aperçu final.
 */
function galleryEditorLiveDisplaySize() {
  var ed = galleryState.editor;
  var src = ed.source;
  if (!src || !(src.w > 0) || !(src.h > 0)) return null;
  var api = window.HolafImageEditor;
  if (api && typeof api.resolveCrop === 'function') {
    try {
      var rect = api.resolveCrop(galleryEditorLiveDoc(), src.w, src.h);
      if (rect && rect.w > 0 && rect.h > 0) return { w: rect.w, h: rect.h };
    } catch (e) { /* repli : dimensions de la source d'aperçu */ }
  }
  return { w: src.w, h: src.h };
}

/** Canvas d'AFFICHAGE de l'aperçu local (follower du viewport). */
function galleryEditorLiveCanvasEl() { return galleryById('gallery-editor-live-canvas'); }

/**
 * AFFICHE l'aperçu local (WYSIWYG) dans le CANVAS du viewport — P-UI3b (H1).
 *
 * Avant : les RGBA étaient encodés en PNG NON COMPRESSÉ en JS pur (3,1 Mo
 * pour 1024×768, ~43 ms), posés en Blob + objectURL, puis DÉCODÉS par le
 * navigateur à chaque image d'aperçu — plus un putImageData sur un canvas
 * hors écran jamais relu.
 * Maintenant : `putImageData` DIRECT dans le canvas affiché (0 encodage, 0 blob,
 * 0 décodage, 0 LSB), à la résolution du rendu (aucun agrandissement) ; le
 * viewport applique le transform au follower qui le contient.
 * Les dimensions IMAGE du viewport restent celles de la SOURCE (recadrage
 * compris) et ne changent qu'à l'ouverture d'un crop/source : le zoom/pan
 * survit aux rendus.
 * @returns {boolean}
 */
function galleryEditorShowLive(result) {
  var ed = galleryState.editor;
  if (!ed || !ed.open || !result) return false;
  var w = Math.floor(Number(result.w));
  var h = Math.floor(Number(result.h));
  if (!(w > 0) || !(h > 0) || !result.rgba) return false;
  var n = w * h * 4;
  if (result.rgba.length < n) return false;
  galleryEditorEnsureViewport();
  // Dimensions du RENDU (espace image) — posées AVANT le blit.
  var display = galleryEditorLiveDisplaySize();
  var outW = (display && display.w > 0) ? display.w : w;
  var outH = (display && display.h > 0) ? display.h : h;
  galleryEditorSetViewportImageSize(outW, outH);
  var canvas = galleryEditorLiveCanvasEl();
  if (!canvas) return false;
  var ctx = null;
  try { ctx = canvas.getContext && canvas.getContext('2d'); } catch (e) { ctx = null; }
  if (!ctx) return false;
  try {
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      canvas.__galleryLiveImage = null;
    }
    // ImageData réutilisé tant que la taille ne change pas (zéro allocation
    // par image d'aperçu) — `set` copie les octets tels quels (0 LSB).
    var img = canvas.__galleryLiveImage;
    if (!img || img.width !== w || img.height !== h) {
      img = ctx.createImageData(w, h);
      canvas.__galleryLiveImage = img;
    }
    img.data.set(result.rgba.length === n ? result.rgba : result.rgba.subarray(0, n));
    ctx.putImageData(img, 0, 0);
  } catch (e2) { return false; }
  // Boîte du canvas au letterbox de l'image (repère local du follower).
  galleryEditorMaskRelayout();
  return true;
}

/**
 * Vrai si l'aperçu tourne SANS Worker (repli synchrone lent sur le fil
 * principal). H3 : l'utilisateur doit le SAVOIR — jamais une lenteur muette.
 */
function galleryEditorWorkerUnavailable() {
  var ed = galleryState.editor;
  if (!ed) return false;
  if (ed.workerBroken) return true;
  return !galleryEditorWorkerFactory();
}

function galleryRenderEditorLiveNote() {
  var ed = galleryState.editor;
  var note = galleryById('gallery-editor-live-note');
  if (!note) return;
  if (ed.live && ed.live.status === 'error') {
    note.className = 'gallery-editor-live-note gallery-editor-live-note--error';
    note.textContent = 'Aperçu local indisponible : ' + (ed.live.error || 'erreur');
  } else if (ed.source && ed.source.status === 'error') {
    note.className = 'gallery-editor-live-note gallery-editor-live-note--error';
    note.textContent = 'Aperçu local indisponible : ' + (ed.source.error || 'source illisible');
  } else if (ed.dirty) {
    note.className = 'gallery-editor-live-note';
    // H3 : repli sans Worker SIGNALÉ (texte honnête, aucun bouton mort).
    var slow = galleryEditorWorkerUnavailable() ? ' — aperçu sans Worker (repli lent)' : '';
    if (ed.live && ed.live.w) {
      // P3e : l'aperçu de MOUVEMENT est rendu à résolution RÉDUITE (jamais
      // présenté comme la résolution finale) — le libellé le dit.
      note.textContent = (ed.live.final === false)
        ? 'Aperçu local réduit pendant le mouvement (non enregistré) — '
          + ed.live.w + '×' + ed.live.h + slow
        : 'Aperçu local (non enregistré) — ' + ed.live.w + '×' + ed.live.h + slow;
    } else {
      note.textContent = 'Aperçu local (non enregistré) — calcul en cours…' + slow;
    }
  } else {
    note.className = 'gallery-editor-live-note';
    note.textContent = '';
  }
}

/* ── P3b : enregistrement (PUT) / suppression (DELETE) / suivi du rendu ─── */

/** Message FR d'un refus d'écriture (statut + CODE de validation + message). */
function galleryEditorSaveMessage(err) {
  var status = (err && err.status) || 0;
  var code = (err && err.code) ? String(err.code) : '';
  var msg = (err && err.message) ? String(err.message) : '';
  var suffix = (code ? ' (' + code + ')' : '') + (msg ? ' : ' + msg : '');
  if (status === 401) return 'Connexion requise pour enregistrer cette édition.';
  if (status === 403) return "Accès refusé : vous ne pouvez pas éditer ce média.";
  if (status === 404) return 'Média introuvable (il a peut-être été supprimé).';
  if (status === 400) return 'Édition refusée' + suffix;
  return 'Enregistrement impossible' + suffix;
}

/**
 * Met à jour l'item (liste) + la vignette affichée après un PUT/DELETE :
 * nouvelle révision → NOUVELLE URL (`?v=<rev>`), cache local invalidé, cellules
 * visibles repeintes. L'ancienne vignette n'est JAMAIS resservie.
 */
function galleryApplyItemEditState(item, data) {
  if (!item) return null;
  var col = galleryState.collection;
  var target = null;
  if (col && typeof col.forEachLoaded === 'function') {
    col.forEachLoaded(function (it) {
      if (!target && it && String(it.id) === String(item.id)) target = it;
    });
  }
  var row = {
    id: item.id,
    thumb_rev: (data && data.thumb_rev !== undefined && data.thumb_rev !== null)
      ? (Number(data.thumb_rev) || 0) : (Number(item.thumb_rev) || 0),
    thumb: (data && data.thumb) ? String(data.thumb) : String(item.thumb || ''),
    has_edits: (data && data.has_edits !== undefined) ? !!data.has_edits : !!item.has_edits,
    // VERSION ÉDITÉE (miniPaint) : ``has_edition`` n'est fourni que par les
    // réponses du modèle « version éditée » — sinon on laisse l'état local.
    has_edition: (data && data.has_edition !== undefined)
      ? !!data.has_edition : !!item.has_edition,
    // PROJET À CALQUES conservé : ``has_project`` dit si la réouverture peut
    // repartir des calques (GET /project) plutôt que du rendu plat (/preview).
    has_project: (data && data.has_project !== undefined)
      ? !!data.has_project : !!item.has_project,
  };
  var refs = [item];
  if (target && target !== item) refs.push(target);
  for (var i = 0; i < refs.length; i++) {
    refs[i].thumb_rev = row.thumb_rev;
    refs[i].has_edits = row.has_edits;
    refs[i].has_edition = row.has_edition;
    refs[i].has_project = row.has_project;
    if (row.thumb) refs[i].thumb = row.thumb;
  }
  var cache = galleryState.thumbCache;
  if (cache && typeof cache.invalidate === 'function') {
    try { cache.invalidate(item.id); } catch (e) { /* ignore */ }
  }
  galleryPatchVisibleThumbs([{ id: item.id, thumb_rev: row.thumb_rev, thumb: row.thumb }]);
  return row;
}

/**
 * Force le rechargement des cellules visibles de CET item sur la MÊME URL
 * révisée (déjà en échec pendant le rendu) : un `_retry=` est nécessaire, car
 * réaffecter un `src` identique ne relance AUCUNE requête.
 */
function galleryEditorForceThumbReload(item) {
  if (!item) return 0;
  var cells = null;
  try { cells = document.querySelectorAll('#gallery-grid [data-media-id]'); } catch (e) { cells = null; }
  if (!cells) return 0;
  var url = galleryThumbUrl(item, galleryState.serverSize);
  var retry = galleryThumbRetryUrl(url, 1);
  var done = 0;
  for (var c = 0; c < cells.length; c++) {
    var cell = cells[c];
    if (!cell.getAttribute || String(cell.getAttribute('data-media-id')) !== String(item.id)) continue;
    var img = cell._gImg;
    if (!img) continue;
    if (cell._gPendingTimer) { clearTimeout(cell._gPendingTimer); cell._gPendingTimer = null; }
    if (cell._gPh) cell._gPh.classList.add('is-hidden');
    cell._gToken = (cell._gToken || 0) + 1;
    cell._gExpectedUrl = url;
    cell._gThumbRetried = true;
    img.classList.remove('gallery-cell-img--hidden');
    img.src = retry;
    done++;
  }
  return done;
}

/**
 * Enregistre le brouillon : `PUT /api/media/<id>/edits` avec le `.edt` v2
 * NORMALISÉ par la brique (`normalizeEdits`). 200 → vignette révisée + suivi
 * du rendu ; 400 → code de validation + message affichés ; 403/404 → message.
 */
function galleryEditorSave() {
  var ed = galleryState.editor;
  if (!ed.open || !ed.item || ed.saving || ed.deleting) return Promise.resolve(false);
  var api = window.HolafImageEditor;
  if (!api || typeof api.normalizeEdits !== 'function') {
    ed.saveError = "Enregistrement impossible : la brique image-editor n'est pas chargée.";
    galleryRenderEditorFooter();
    return Promise.resolve(false);
  }
  // NORMALISATION OBLIGATOIRE du corps envoyé (le serveur renormalise aussi).
  var draft = galleryEditorCloneEdits(ed.draft) || galleryEditorEmptyDraft();
  // Les masques scoped les réglages : le document de pipeline est EXPANSÉ
  // (un segment par masque, réglages dupliqués avec des ids uniques).
  var pipelineDoc = galleryEditorRenderControlsDoc(draft);
  var normalized = api.normalizeEdits(pipelineDoc);
  var body = { edits: normalized };
  // P3c : bornes des masques AVANT tout décaissement réseau — un masque
  // hors limites est REFUSÉ avec un message, jamais envoyé tronqué.
  var maskError = galleryEditorMaskLimitError();
  ed.maskLimitError = maskError;
  if (maskError) {
    ed.saveError = maskError;
    galleryRenderEditorMasks();
    galleryRenderEditorFooter();
    galleryToast(maskError, 'error');
    return Promise.resolve(false);
  }
  var masks = galleryEditorMasksPayload();
  if (masks && Object.keys(masks).length) body.masks = masks;
  galleryState.lastEditorSaveBody = body;
  galleryState.lastEditsError = null;
  ed.saving = true;
  ed.saveError = '';
  galleryRenderEditorFooter();
  var item = ed.item;
  var id = item.id;
  return galleryEditsRequest('PUT', '/media/' + encodeURIComponent(id) + '/edits', body)
    .then(function (data) {
      ed.saving = false;
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return false;
      var savedRaw = (data && data.edits) ? data.edits : normalized;
      var saved = galleryEditorLogicalFromDoc(savedRaw) || galleryEditorEmptyDraft();
      ed.edits = saved;
      ed.draft = galleryEditorCloneEdits(saved) || galleryEditorEmptyDraft();
      ed.active = galleryEditorActiveTypes(ed.draft);
      ed.openRow = '';
      ed.rev = Number((data && data.rev) || 0) || ed.rev;
      ed.updatedAt = (data && data.updated_at) || ed.updatedAt;
      ed.serverHasEdits = true;
      ed.serverRender = (data && data.render) || null;
      ed.dirty = false;
      ed.error = '';
      ed.saveError = '';
      // Vignette : révision suivante → nouvelle URL (jamais l'ancienne relue
      // depuis le cache immutable du navigateur) ; le rendu n'est pas prêt.
      galleryApplyItemEditState(item, {
        thumb_rev: (data && data.thumb_rev !== undefined) ? data.thumb_rev : undefined,
        thumb: data && data.thumb,
        has_edits: true,
      });
      galleryRenderEditor();
      galleryEditorStartPreview(item);
      galleryEditorPollRender(item);
      galleryToast('Édition enregistrée (révision ' + ed.rev + ').', 'success');
      return true;
    })
    .catch(function (err) {
      ed.saving = false;
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return false;
      galleryState.lastEditsError = {
        status: (err && err.status) || 0,
        code: (err && err.code) || '',
        message: (err && err.message) || '',
        errors: (err && err.errors) || null,
      };
      // Le brouillon est CONSERVÉ : l'utilisateur peut corriger et réessayer.
      ed.dirty = true;
      ed.saveError = galleryEditorSaveMessage(err);
      galleryRenderEditorFooter();
      galleryToast(ed.saveError, 'error');
      return false;
    });
}

/** Demande de suppression de l'édition (confirmation AVANT le DELETE). */
function galleryEditorRequestDelete() {
  var ed = galleryState.editor;
  if (!ed.open || !ed.item || ed.deleting) return false;
  if (!ed.serverHasEdits) {
    galleryToast('Aucune édition enregistrée à supprimer.', 'info');
    return false;
  }
  var item = ed.item;
  galleryConfirm("Supprimer l'édition de cette image ?",
    "L'image d'origine n'est jamais modifiée : seule l'édition enregistrée (réglages + masques) est supprimée.",
    function (ok) { if (ok) galleryEditorDeleteEdits(item); });
  return true;
}

/** `DELETE /api/media/<id>/edits` : réinitialise l'édition (original retrouvé). */
function galleryEditorDeleteEdits(item) {
  var ed = galleryState.editor;
  if (!ed.open || !item || ed.deleting) return Promise.resolve(false);
  var id = item.id;
  ed.deleting = true;
  ed.saveError = '';
  galleryRenderEditorFooter();
  return galleryEditsRequest('DELETE', '/media/' + encodeURIComponent(id) + '/edits')
    .then(function (data) {
      ed.deleting = false;
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return false;
      galleryEditorStopRenderPoll();
      ed.edits = null;
      ed.draft = galleryEditorEmptyDraft();
      ed.masks = {};
      ed.rev = Number((data && data.rev) || 0) || 0;
      ed.serverHasEdits = false;
      ed.serverRender = null;
      ed.dirty = false;
      ed.liveRgba = null;
      ed.live = { status: 'idle', w: 0, h: 0, error: '', warnings: [] };
      galleryApplyItemEditState(item, {
        thumb_rev: (data && data.thumb_rev !== undefined) ? data.thumb_rev : undefined,
        thumb: data && data.thumb,
        has_edits: false,
      });
      galleryRenderEditor();
      galleryEditorStartPreview(item);
      galleryToast("Édition supprimée : l'original est de nouveau affiché.", 'success');
      return true;
    })
    .catch(function (err) {
      ed.deleting = false;
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return false;
      galleryState.lastEditsError = {
        status: (err && err.status) || 0,
        code: (err && err.code) || '',
        message: (err && err.message) || '',
        errors: (err && err.errors) || null,
      };
      ed.saveError = galleryEditorSaveMessage(err);
      galleryRenderEditorFooter();
      galleryToast(ed.saveError, 'error');
      return false;
    });
}

/** Arrête le suivi du rendu (fermeture de l'éditeur, nouvelle sauvegarde). */
function galleryEditorStopRenderPoll() {
  var ed = galleryState.editor;
  if (ed && ed.pollTimer) { clearTimeout(ed.pollTimer); ed.pollTimer = null; }
}

function galleryEditorPollMs() {
  var ms = Number(galleryState.editorRenderPollMs);
  return (isFinite(ms) && ms >= 0) ? ms : GALLERY_EDITOR_RENDER_POLL_MS;
}

/**
 * Suit HONNÊTEMENT le rendu hors requête après un enregistrement : `GET /edits`
 * → `render.status` (pending/running → ready/error), borné à
 * GALLERY_EDITOR_RENDER_POLL_MAX. Quand le rendu est prêt : l'état est mis à
 * jour, la vignette en échec est rechargée sur la nouvelle révision et
 * l'aperçu est relancé s'il avait abandonné.
 */
function galleryEditorPollRender(item) {
  var ed = galleryState.editor;
  galleryEditorStopRenderPoll();
  ed.renderRetries = 0;
  return galleryEditorPollTick(item);
}

function galleryEditorPollTick(item) {
  var ed = galleryState.editor;
  var id = item && item.id;
  if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return Promise.resolve(null);
  return galleryEditsRequest('GET', '/media/' + encodeURIComponent(id) + '/edits')
    .then(function (data) {
      if (!ed.open || !ed.item || String(ed.item.id) !== String(id)) return null;
      var render = (data && data.render) || null;
      var prevStatus = ed.serverRender && ed.serverRender.status;
      ed.serverRender = render;
      galleryRenderEditorState();
      var status = render && render.status;
      if (status === 'ready') {
        // Rendu prêt : la vignette de la cellule visée a échoué pendant
        // l'attente → on la redemande (même URL révisée, cache-buster).
        if (prevStatus !== 'ready') galleryEditorForceThumbReload(ed.item);
        var p = ed.preview;
        if (p && (p.status === 'timeout' || p.status === 'error' || p.status === 'pending')) {
          p.retries = 0;
          galleryEditorPreviewAttempt(ed.item);
        }
        return render;
      }
      if (status === 'error') return render;
      if (ed.renderRetries >= GALLERY_EDITOR_RENDER_POLL_MAX) return render;
      ed.renderRetries += 1;
      var timer = setTimeout(function () {
        ed.pollTimer = null;
        galleryEditorPollTick(item);
      }, galleryEditorPollMs());
      if (timer && typeof timer.unref === 'function') timer.unref();
      ed.pollTimer = timer;
      return render;
    })
    .catch(function () {
      // Erreur réseau sur le suivi : silencieuse mais BORNÉE (on abandonne).
      if (ed.renderRetries < GALLERY_EDITOR_RENDER_POLL_MAX) {
        ed.renderRetries += 1;
        var timer = setTimeout(function () {
          ed.pollTimer = null;
          galleryEditorPollTick(item);
        }, galleryEditorPollMs());
        if (timer && typeof timer.unref === 'function') timer.unref();
        ed.pollTimer = timer;
      }
      return null;
    });
}

/* ══════════════════════════════════════════════════════════════════════════
 * P3c : MASQUES AU PINCEAU
 * ──────────────────────────────────────────────────────────────────────────
 * Sémantique de l'éditeur WEB (documentée) : les réglages s'appliquent À
 * L'INTÉRIEUR de chaque masque dessiné. Le `.edt` envoyé est donc EXPANSÉ en
 * segments (un par masque, réglages dupliqués avec des ids uniques) — c'est
 * exactement ce que `buildPipeline` de la brique attend : un contrôle `mask`
 * ouvre un segment, les passes qui suivent s'appliquent à travers le masque.
 * Sans masque, le document est inchangé (réglages globaux).
 *
 * Contrat serveur (backend/routes/media.py: PUT /edits) :
 *   { "edits": {..., "controls": [{"id":"m_1","type":"mask","value":<feather>,"file":
 *       "edit/<base>_mask_m_1.png"}]},
 *     "masks": { "m_1": "data:image/png;base64,..." } }
 * Le serveur remplit `file` lui-même, normalise le PNG en mode `L`, refuse
 * au-delà de max_mask_bytes / max_mask_side / max_masks et supprime les
 * masques orphelins (anciens − actifs). L'original n'est JAMAIS touché.
 *
 * PNG côté client : encodeur MINIMAL en JavaScript pur (type couleur 0 =
 * niveaux de gris `L`, 8 bits, zlib en blocs STOCKÉS) — aucune dépendance,
 * aucun accès réseau, résultat déterministe et vérifiable octet pour octet.
 *
 * Relecture (P3d) : `GET /api/media/<id>/edits/masks/<maskId>` sert le PNG mode
 * `L` du masque (`image/png`, `Cache-Control: no-store` — le sidecar est
 * réécrit au même chemin à chaque PUT). Le `maskId` n'est jamais un chemin :
 * le serveur le compare aux contrôles `mask` de l'édition courante (404 sinon).
 * L'éditeur décode ce PNG par le CANVAS (`Image` → `drawImage` →
 * `getImageData` → gris) vers `ed.masks[id]` : le masque serveur redevient
 * DESSINABLE (même chemin de dessin que P3c) et le PUT suivant renvoie ses
 * pixels modifiés. Échec de chargement → bouton « Dessiner » désactivé et
 * EXPLIQUÉ (jamais de bouton mort).
 * ══════════════════════════════════════════════════════════════════════════ */

// Bornes de feather du contrôle `mask` : celles de la brique (validateEdits :
// « feather hors bornes [0, 64] ») — CONTROLS_EXPORT ne les expose pas
// (mask n'est pas un type de CONTROL_TYPES).
var GALLERY_EDITOR_MASK_FEATHER_MAX = 64;
var GALLERY_EDITOR_MASK_SIZE_MIN = 4;
var GALLERY_EDITOR_MASK_SIZE_MAX = 128;
var GALLERY_EDITOR_MASK_SIZE_STEP = 4;
var GALLERY_EDITOR_MASK_SIZE_DEFAULT = 24;

/** Contrôles `mask` du brouillon (dans l'ordre). */
function galleryEditorMaskControls(draft) {
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = (draft && Array.isArray(draft.controls)) ? draft.controls : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    if (maskType && list[i] && list[i].type === maskType) out.push(list[i]);
  }
  return out;
}

/**
 * Modèle LOGIQUE de l'éditeur web à partir d'un `.edt` (serveur) : un seul
 * réglage par type (le premier), les masques conservés dans l'ordre, les
 * autres champs (crop, v, clés inconnues) recopiés.
 */
function galleryEditorLogicalFromDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var out = {};
  for (var k in doc) {
    if (Object.prototype.hasOwnProperty.call(doc, k) && k !== 'controls') out[k] = doc[k];
  }
  var adjustments = [];
  var masks = [];
  var seenType = {};
  var list = Array.isArray(doc.controls) ? doc.controls : [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || typeof c !== 'object') continue;
    if (maskType && c.type === maskType) {
      var dup = false;
      for (var z = 0; z < masks.length; z++) {
        if (masks[z].id === c.id) { dup = true; break; }
      }
      if (!dup) masks.push(c);
      continue;
    }
    if (seenType[c.type]) continue; // un seul réglage par type dans l'éditeur web
    seenType[c.type] = true;
    adjustments.push(c);
  }
  out.controls = adjustments.concat(masks);
  return out;
}

/**
 * Document de PIPELINE (`.edt` prêt à rendre/envoyer) à partir du brouillon
 * logique : sans masque, copie à l'identique ; avec masques, un segment par
 * masque (`mask` suivi des réglages, ids suffixés au-delà du premier).
 */
function galleryEditorRenderControlsDoc(draft) {
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : '';
  var list = (draft && Array.isArray(draft.controls)) ? draft.controls : [];
  var adjustments = [];
  var masks = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || typeof c !== 'object') continue;
    if (maskType && c.type === maskType) masks.push(c);
    else adjustments.push(c);
  }
  var doc = {};
  if (draft && typeof draft === 'object') {
    for (var k in draft) {
      if (Object.prototype.hasOwnProperty.call(draft, k) && k !== 'controls') doc[k] = draft[k];
    }
  }
  if (!masks.length) { doc.controls = adjustments; return doc; }
  var out = [];
  for (var m = 0; m < masks.length; m++) {
    out.push(masks[m]);
    for (var a = 0; a < adjustments.length; a++) {
      var copy = galleryEditorCloneEdits(adjustments[a]);
      if (!copy) continue;
      if (m > 0) {
        copy.id = String(copy.id || copy.type || 'c') + '__' + String(masks[m].id || ('m' + m));
      }
      out.push(copy);
    }
  }
  doc.controls = out;
  return doc;
}

/* ── Encodeur PNG minimal (mode L) + base64 ─────────────────────────────── */

var GALLERY_PNG_CRC_TABLE = null;

function galleryPngCrcTable() {
  if (GALLERY_PNG_CRC_TABLE) return GALLERY_PNG_CRC_TABLE;
  var table = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  GALLERY_PNG_CRC_TABLE = table;
  return table;
}

function galleryPngCrc32(bytes, start, end) {
  var table = galleryPngCrcTable();
  var crc = 0xFFFFFFFF;
  for (var i = start; i < end; i++) {
    crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function galleryAdler32(bytes) {
  var a = 1, b = 0;
  for (var i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return (((b << 16) | a) >>> 0);
}

/** Flux zlib valide en blocs DEFLATE STOCKÉS (aucune compression, sans zlib). */
function galleryZlibStored(raw) {
  var blocks = Math.max(1, Math.ceil(raw.length / 65535));
  var out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  var p = 0;
  out[p++] = 0x78;
  out[p++] = 0x01;
  for (var b = 0; b < blocks; b++) {
    var start = b * 65535;
    var len = Math.min(65535, raw.length - start);
    out[p++] = (b === blocks - 1) ? 1 : 0; // BFINAL + BTYPE=00 (stocké)
    out[p++] = len & 0xFF;
    out[p++] = (len >> 8) & 0xFF;
    var nlen = (~len) & 0xFFFF;
    out[p++] = nlen & 0xFF;
    out[p++] = (nlen >> 8) & 0xFF;
    out.set(raw.subarray(start, start + len), p);
    p += len;
  }
  var ad = galleryAdler32(raw);
  out[p++] = (ad >>> 24) & 0xFF;
  out[p++] = (ad >>> 16) & 0xFF;
  out[p++] = (ad >>> 8) & 0xFF;
  out[p++] = ad & 0xFF;
  return out.subarray(0, p);
}

function galleryPngChunk(type, data) {
  var out = new Uint8Array(12 + data.length);
  var dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, data.length);
  for (var i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  var crc = galleryPngCrc32(out, 4, 8 + data.length);
  dv.setUint32(8 + data.length, crc);
  return out;
}

/**
 * Encode un masque de gris (0..255, `w×h` octets) en PNG **mode L** (type
 * couleur 0, 8 bits, filtre 0, zlib stocké). Pur, déterministe, sans
 * dépendance : identique octet pour octet dans le navigateur et sous Node.
 * @returns {Uint8Array|string} les octets PNG (ou '' si dimensions invalides)
 */
function galleryEncodeMaskPng(gray, w, h) {
  w = Math.floor(Number(w));
  h = Math.floor(Number(h));
  if (!(w > 0) || !(h > 0) || !gray || gray.length < w * h) return '';
  var raw = new Uint8Array((w + 1) * h);
  for (var y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filtre None
    raw.set(gray.subarray(y * w, y * w + w), y * (w + 1) + 1);
  }
  var idat = galleryZlibStored(raw);
  var ihdr = new Uint8Array(13);
  var dv = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 0;  // color type 0 = niveaux de gris (mode L)
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filtre
  ihdr[12] = 0; // entrelacement
  var chunks = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    galleryPngChunk('IHDR', ihdr),
    galleryPngChunk('IDAT', idat),
    galleryPngChunk('IEND', new Uint8Array(0)),
  ];
  var total = 0;
  for (var i = 0; i < chunks.length; i++) total += chunks[i].length;
  var png = new Uint8Array(total);
  var off = 0;
  for (var c = 0; c < chunks.length; c++) {
    png.set(chunks[c], off);
    off += chunks[c].length;
  }
  return png;
}


var GALLERY_B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64 pur (aucun `btoa`/`Buffer` : même résultat partout). */
function galleryBytesToBase64(bytes) {
  if (!bytes || !bytes.length) return '';
  var out = [];
  var i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out.push(GALLERY_B64_CHARS[(n >> 18) & 63] + GALLERY_B64_CHARS[(n >> 12) & 63]
      + GALLERY_B64_CHARS[(n >> 6) & 63] + GALLERY_B64_CHARS[n & 63]);
  }
  var rem = bytes.length - i;
  if (rem === 1) {
    var a = bytes[i] << 16;
    out.push(GALLERY_B64_CHARS[(a >> 18) & 63] + GALLERY_B64_CHARS[(a >> 12) & 63] + '==');
  } else if (rem === 2) {
    var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out.push(GALLERY_B64_CHARS[(b >> 18) & 63] + GALLERY_B64_CHARS[(b >> 12) & 63]
      + GALLERY_B64_CHARS[(b >> 6) & 63] + '=');
  }
  return out.join('');
}

function galleryPngDataUrl(png) {
  return 'data:image/png;base64,' + galleryBytesToBase64(png);
}

/* ── Modèle des masques : création, dessin, feather, suppression ────────── */

/** Id de masque libre (`m_N`), aligné sur les masques déjà présents. */
function galleryEditorNextMaskId() {
  var ed = galleryState.editor;
  var max = 0;
  var controls = galleryEditorMaskControls(ed.draft);
  for (var i = 0; i < controls.length; i++) {
    var m = /^m_(\d+)$/.exec(String(controls[i].id || ''));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  var keys = Object.keys(ed.masks || {});
  for (var k = 0; k < keys.length; k++) {
    var mk = /^m_(\d+)$/.exec(String(keys[k]));
    if (mk) max = Math.max(max, parseInt(mk[1], 10));
  }
  return galleryEditorUniqueId(ed.draft, 'm_' + (max + 1));
}

/** PNG encodé d'un masque local (mis en cache, invalidé à chaque trait). */
function galleryEditorMaskPng(id) {
  var m = galleryState.editor.masks[id];
  if (!m || !m.gray) return null;
  if (!m.png) m.png = galleryEncodeMaskPng(m.gray, m.w, m.h);
  return m.png || null;
}

function galleryEditorMaskInvalidate(id) {
  var m = galleryState.editor.masks[id];
  if (m) m.png = null;
}

/**
 * Dépasse-t-on une borne annoncée par le serveur (max_masks / max_mask_side /
 * max_mask_bytes) ? Rend un message FR (ou '' si tout est dans les bornes).
 */
function galleryEditorMaskLimitError() {
  var ed = galleryState.editor;
  var cap = galleryEditCapability() || {};
  var maxMasks = Number(cap.max_masks);
  var maxSide = Number(cap.max_mask_side);
  var maxBytes = Number(cap.max_mask_bytes);
  var controls = galleryEditorMaskControls(ed.draft);
  if (isFinite(maxMasks) && maxMasks > 0 && controls.length > maxMasks) {
    return 'Trop de masques : ' + controls.length + ' pour un maximum de ' + maxMasks + '.';
  }
  var ids = Object.keys(ed.masks || {});
  for (var i = 0; i < ids.length; i++) {
    var m = ed.masks[ids[i]];
    if (!m || !m.gray) continue;
    if (isFinite(maxSide) && maxSide > 0 && (m.w > maxSide || m.h > maxSide)) {
      return 'Masque trop grand : ' + m.w + '×' + m.h + ' (côté maximum ' + maxSide + ').';
    }
    var png = galleryEditorMaskPng(ids[i]);
    if (png && isFinite(maxBytes) && maxBytes > 0 && png.length > maxBytes) {
      return 'Masque trop volumineux : ' + png.length + ' octets pour un maximum de '
        + maxBytes + ' par masque.';
    }
  }
  return '';
}

/**
 * Masques à joindre au PUT : uniquement ceux dont on a les PIXELS (dessinés
 * ici). Les masques chargés du serveur (sans pixels locaux) gardent leur
 * `file` dans le `.edt` et ne sont pas renvoyés. Le backend supprime les
 * orphelins (anciens − actifs).
 */
function galleryEditorMasksPayload() {
  var ed = galleryState.editor;
  var controls = galleryEditorMaskControls(ed.draft);
  var payload = {};
  var any = false;
  for (var i = 0; i < controls.length; i++) {
    var id = String(controls[i].id || '');
    if (!id) continue;
    var m = ed.masks[id];
    if (!m || !m.gray) continue;
    var png = galleryEditorMaskPng(id);
    if (!png) continue;
    payload[id] = galleryPngDataUrl(png);
    any = true;
  }
  return any ? payload : {};
}

/** Crée un masque vierge (même résolution que la source d'aperçu) et l'active. */
function galleryEditorAddMask() {
  var ed = galleryState.editor;
  if (!ed.open || !ed.item) return null;
  var cap = galleryEditCapability() || {};
  var maxMasks = Number(cap.max_masks);
  var controls = galleryEditorMaskControls(ed.draft);
  if (isFinite(maxMasks) && maxMasks > 0 && controls.length >= maxMasks) {
    galleryToast('Maximum de ' + maxMasks + ' masque' + (maxMasks > 1 ? 's' : '') + ' atteint.', 'info');
    return null;
  }
  if (!ed.source || ed.source.status !== 'ready' || !ed.source.w || !ed.source.h) {
    galleryToast("Impossible de créer un masque : l'image source n'est pas chargée (aperçu local indisponible).", 'error');
    return null;
  }
  var maxSide = Number(cap.max_mask_side);
  if (isFinite(maxSide) && maxSide > 0
      && (ed.source.w > maxSide || ed.source.h > maxSide)) {
    galleryToast('Impossible de créer un masque : image de ' + ed.source.w + '×' + ed.source.h
      + ' pour un côté maximum de ' + maxSide + '.', 'error');
    return null;
  }
  if (!ed.draft) ed.draft = galleryEditorEmptyDraft();
  if (!Array.isArray(ed.draft.controls)) ed.draft.controls = [];
  var id = galleryEditorNextMaskId();
  var exp = galleryEditorExport() || {};
  var maskType = (typeof exp.maskType === 'string') ? exp.maskType : 'mask';
  var ctrl = { id: id, type: maskType, value: 0 };
  ed.draft.controls.push(ctrl);
  ed.masks[id] = {
    gray: new Uint8Array(ed.source.w * ed.source.h),
    w: ed.source.w,
    h: ed.source.h,
    png: null,
    // P-UI3b : état incrémental du masque — « non vide » (drapeau), nombre de
    // pixels non nuls, révision de peinture, rectangle sale du dernier trait.
    nonEmpty: false,
    nonZero: 0,
    paintRev: 0,
    dirtyRect: null,
  };
  ed.activeMaskId = id;
  ed.maskRev = (ed.maskRev || 0) + 1;
  ed.dirty = true;
  ed.maskLimitError = '';
  ed.saveError = '';
  galleryRenderEditorState();
  galleryRenderEditorMasks();
  // P-UI3a : l'overlay devient FOLLOWER du viewport (il suit l'image au pixel).
  galleryEditorMaskSyncFollower();
  galleryRenderEditorPreview();
  galleryRenderEditorFooter();
  galleryEditorScheduleLive();
  return ctrl;
}

/** Retire un masque du brouillon (le backend supprimera son PNG orphelin). */
function galleryEditorRemoveMask(id) {
  var ed = galleryState.editor;
  if (!ed.open || !id) return false;
  var controls = galleryEditorMaskControls(ed.draft);
  var found = false;
  for (var i = 0; i < controls.length; i++) {
    if (String(controls[i].id) === String(id)) { found = true; break; }
  }
  if (!found) return false;
  ed.draft.controls = (ed.draft.controls || []).filter(function (c) {
    return !(c && String(c.id) === String(id) && String(c.type) === String((galleryEditorExport() || {}).maskType || 'mask'));
  });
  if (ed.masks[id]) delete ed.masks[id];
  ed.maskRev = (ed.maskRev || 0) + 1;
  if (String(ed.activeMaskId) === String(id)) {
    var left = galleryEditorMaskControls(ed.draft);
    ed.activeMaskId = left.length ? String(left[0].id) : null;
  }
  ed.dirty = true;
  ed.maskLimitError = '';
  ed.saveError = '';
  galleryRenderEditorState();
  galleryRenderEditorMasks();
  // P-UI3a : plus de masque actif → le follower est DÉTACHÉ.
  galleryEditorMaskSyncFollower();
  galleryRenderEditorPreview();
  galleryRenderEditorFooter();
  galleryEditorScheduleLive();
  return true;
}

/** Active (ou désactive) un masque pour le dessin. */
function galleryEditorSelectMask(id) {
  var ed = galleryState.editor;
  if (String(ed.activeMaskId) === String(id)) return false;
  ed.activeMaskId = (id === null || id === undefined) ? null : String(id);
  galleryRenderEditorMasks();
  // P-UI3a : change de masque actif → (dé)attache le follower de l'overlay.
  galleryEditorMaskSyncFollower();
  galleryRenderEditorPreview();
  return true;
}

/* ── Masque SERVEUR : relecture du PNG sidecar pour le redessiner ────────── */

/** URL du PNG d'un masque du serveur (`GET /api/media/<id>/edits/masks/<maskId>`). */
function galleryEditorMaskUrl(item, maskId) {
  if (!item || item.id === null || item.id === undefined) return '';
  var id = String(maskId === null || maskId === undefined ? '' : maskId);
  if (!id) return '';
  return galleryApiBase() + '/media/' + encodeURIComponent(item.id)
    + '/edits/masks/' + encodeURIComponent(id);
}

/**
 * Décode le PNG (mode L) d'un masque en `gray` (w×h octets, gris 0..255).
 *
 * C'est le CANVAS du navigateur qui lit l'image (`drawImage` → `getImageData`) :
 * aucun décodeur PNG maison, aucun flottant, et pour un PNG niveaux de gris
 * opaque les composantes R/G/B sont ÉGALES à la valeur du pixel → `R` suffit.
 * @returns {Promise<{gray: Uint8Array, w: number, h: number}>}
 */
function galleryEditorDecodeMaskPng(blob) {
  return new Promise(function (resolve, reject) {
    var objUrl = galleryPreviewObjectUrl(blob);
    if (!objUrl) { reject(new Error('Blob URL indisponible')); return; }
    var ImgCtor = (typeof window !== 'undefined' && window.Image) ? window.Image : Image;
    var img = new ImgCtor();
    img.onload = function () {
      try {
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (!(w > 0) || !(h > 0)) { reject(new Error('dimensions de masque invalides')); return; }
        var doc = (typeof window !== 'undefined' && window.document) ? window.document : document;
        var canvas = doc.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) { reject(new Error('Canvas 2D indisponible')); return; }
        ctx.drawImage(img, 0, 0, w, h);
        var data = ctx.getImageData(0, 0, w, h);
        var rgba = data && data.data;
        if (!rgba || rgba.length < w * h * 4) {
          reject(new Error('pixels du masque illisibles')); return;
        }
        var gray = new Uint8Array(w * h);
        for (var i = 0; i < w * h; i++) gray[i] = rgba[i * 4];
        resolve({ gray: gray, w: w, h: h });
      } catch (e) {
        reject(e);
      } finally {
        galleryPreviewRevokeUrl(objUrl);
      }
    };
    img.onerror = function () {
      galleryPreviewRevokeUrl(objUrl);
      reject(new Error('masque PNG illisible'));
    };
    img.src = objUrl;
  });
}

/**
 * Charge le PNG d'un masque SERVEUR et le rend DESSINABLE (pixels locaux).
 *
 * Chemin : GET `/api/media/<id>/edits/masks/<maskId>` → Blob → `Image` →
 * canvas → `ImageData` → `ed.masks[id]` (même modèle que `editorAddMask`) puis
 * masque ACTIF : le dessin réutilise `galleryMaskPaintDot/Line` et
 * `galleryBindMaskCanvas` sans modification. Les bornes annoncées par le
 * serveur (max_mask_bytes / max_mask_side) sont vérifiées AVANT d'accepter les
 * pixels. En cas d'échec, RIEN n'est chargé : le bouton « Dessiner » reste
 * désactivé et EXPLIQUÉ (`ed.maskLoadError[id]`) — jamais un bouton mort.
 * @returns {Promise<boolean>} true si le masque est chargé et actif
 */
function galleryEditorLoadServerMask(id) {
  var ed = galleryState.editor;
  var item = ed.item;
  var maskId = String(id === null || id === undefined ? '' : id);
  if (!ed.open || !item || !maskId) return Promise.resolve(false);
  if (ed.masks[maskId] && ed.masks[maskId].gray) {
    galleryEditorSelectMask(maskId);
    return Promise.resolve(true);
  }
  if (ed.maskLoadPending && ed.maskLoadPending[maskId]) return Promise.resolve(false);
  if (!ed.maskLoadPending) ed.maskLoadPending = {};
  if (!ed.maskLoadError) ed.maskLoadError = {};
  ed.maskLoadPending[maskId] = true;
  ed.maskLoadError[maskId] = '';
  galleryRenderEditorMasks();

  var cap = galleryEditCapability() || {};
  var maxSide = Number(cap.max_mask_side);
  var maxBytes = Number(cap.max_mask_bytes);
  var url = galleryEditorMaskUrl(item, maskId);
  return fetch(url, { credentials: 'same-origin' }).then(function (res) {
    if (!res || !res.ok) {
      throw new Error(res && res.status === 404
        ? 'masque introuvable sur le serveur'
        : 'HTTP ' + (res ? res.status : 0));
    }
    return res.blob();
  }).then(function (blob) {
    if (!blob) throw new Error('réponse vide');
    if (isFinite(maxBytes) && maxBytes > 0 && Number(blob.size || 0) > maxBytes) {
      throw new Error('masque trop volumineux : ' + blob.size + ' octets pour un maximum de '
        + maxBytes + ' par masque');
    }
    return galleryEditorDecodeMaskPng(blob);
  }).then(function (mask) {
    if (isFinite(maxSide) && maxSide > 0 && (mask.w > maxSide || mask.h > maxSide)) {
      throw new Error('masque trop grand : ' + mask.w + '×' + mask.h
        + ' (côté maximum ' + maxSide + ')');
    }
    delete ed.maskLoadPending[maskId];
    if (!ed.open || ed.item !== item) return false;
    // Drapeau « non vide » calculé UNE fois au chargement (jamais par mouvement).
    var maskNonZero = 0;
    for (var mi = 0; mi < mask.gray.length; mi++) if (mask.gray[mi]) maskNonZero += 1;
    ed.masks[maskId] = {
      gray: mask.gray, w: mask.w, h: mask.h, png: null,
      nonEmpty: maskNonZero > 0, nonZero: maskNonZero,
      paintRev: 0, dirtyRect: null,
    };
    ed.maskRev = (ed.maskRev || 0) + 1;
    ed.maskLoadError[maskId] = '';
    ed.activeMaskId = maskId;
    ed.maskLimitError = '';
    ed.saveError = '';
    ed.lastMaskLoad = { id: maskId, ok: true, error: '' };
    galleryRenderEditorState();
    galleryRenderEditorMasks();
    galleryRenderEditorPreview();
    galleryRenderEditorFooter();
    galleryEditorScheduleLive();
    return true;
  }).catch(function (err) {
    delete ed.maskLoadPending[maskId];
    var msg = (err && err.message) ? err.message : 'masque illisible';
    if (!ed.open || ed.item !== item) return false;
    ed.lastMaskLoad = { id: maskId, ok: false, error: msg };
    ed.maskLoadError[maskId] = msg;
    // Aucun pixel local n'est posé : le bouton « Dessiner » redevient
    // DÉSACTIVÉ avec l'explication (feather et suppression restent possibles).
    galleryRenderEditorMasks();
    return false;
  });
}

/** Change le feather (valeur du contrôle `mask`) — rendu serveur inchangé. */
function galleryEditorSetMaskFeather(id, feather) {
  var ed = galleryState.editor;
  var controls = galleryEditorMaskControls(ed.draft);
  var f = Number(feather);
  if (!isFinite(f)) return false;
  if (f < 0) f = 0;
  if (f > GALLERY_EDITOR_MASK_FEATHER_MAX) f = GALLERY_EDITOR_MASK_FEATHER_MAX;
  var ctrl = null;
  for (var i = 0; i < controls.length; i++) {
    if (String(controls[i].id) === String(id)) { ctrl = controls[i]; break; }
  }
  if (!ctrl) return false;
  if (ctrl.value === f) return false;
  ctrl.value = f;
  ed.dirty = true;
  ed.saveError = '';
  galleryRenderEditorState();
  galleryRenderEditorFooter();
  galleryEditorScheduleLive();
  return true;
}

/* ── Dessin (pinceau / gomme) : pur, testable, sans canvas ──────────────── */

/**
 * Le masque est-il VIDE (aucun pixel non nul) ? P-UI3b (H2/T2) : le drapeau
 * `nonEmpty` est tenu par le dessin (création/peinture/chargement) — AUCUN
 * parcours des 786 432 octets à chaque mouvement. Un masque construit hors des
 * chemins de l'éditeur (tests) est scanné UNE fois puis mémoïsé.
 */
function galleryEditorMaskIsEmpty(mask) {
  if (!mask || !mask.gray) return true;
  if (typeof mask.nonEmpty === 'boolean') return !mask.nonEmpty;
  var gray = mask.gray;
  var nz = 0;
  for (var i = 0; i < gray.length; i++) if (gray[i]) { nz += 1; break; }
  mask.nonEmpty = nz > 0;
  return !mask.nonEmpty;
}

function galleryMaskPaintDot(mask, cx, cy, radius, erase) {
  if (!mask || !mask.gray) return 0;
  var w = mask.w, h = mask.h, gray = mask.gray;
  // Compteur de pixels non nuls : entretenu par le dessin (scan UNIQUE pour un
  // masque qui n'en a pas encore).
  if (typeof mask.nonZero !== 'number') {
    var nz0 = 0;
    for (var s = 0; s < gray.length; s++) if (gray[s]) nz0 += 1;
    mask.nonZero = nz0;
  }
  var r = Math.max(0.5, Number(radius) || 0.5);
  var r2 = r * r;
  var x0 = Math.max(0, Math.floor(cx - r));
  var x1 = Math.min(w - 1, Math.ceil(cx + r));
  var y0 = Math.max(0, Math.floor(cy - r));
  var y1 = Math.min(h - 1, Math.ceil(cy + r));
  var value = erase ? 0 : 255;
  var painted = 0;
  var minX = w, maxX = -1, minY = h, maxY = -1;
  for (var y = y0; y <= y1; y++) {
    for (var x = x0; x <= x1; x++) {
      var dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      var idx = y * w + x;
      if (gray[idx] === value) continue;
      if (gray[idx] === 0) mask.nonZero += 1;
      else if (value === 0) mask.nonZero -= 1;
      gray[idx] = value;
      painted += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (painted > 0) {
    mask.nonEmpty = mask.nonZero > 0;
    // Rectangle SALE du trait : l'overlay ne repeindra QUE cette zone.
    var d = mask.dirtyRect;
    if (!d) {
      mask.dirtyRect = { x0: minX, y0: minY, x1: maxX, y1: maxY };
    } else {
      if (minX < d.x0) d.x0 = minX;
      if (minY < d.y0) d.y0 = minY;
      if (maxX > d.x1) d.x1 = maxX;
      if (maxY > d.y1) d.y1 = maxY;
    }
    mask.paintRev = (mask.paintRev || 0) + 1;
  }
  return painted;
}

/** Trace un segment (pinceau ou gomme) — interpolation pas à pas. */
function galleryMaskPaintLine(mask, x0, y0, x1, y1, radius, erase) {
  if (!mask || !mask.gray) return 0;
  var dx = x1 - x0, dy = y1 - y0;
  var dist = Math.sqrt(dx * dx + dy * dy);
  var steps = Math.max(1, Math.ceil(dist));
  var painted = 0;
  for (var i = 0; i <= steps; i++) {
    var t = i / steps;
    painted += galleryMaskPaintDot(mask, x0 + dx * t, y0 + dy * t, radius, erase);
  }
  return painted;
}

/** Peint UN point (coordonnées du masque) sur le masque actif + rafraîchit. */
function galleryEditorMaskPaintAt(x, y, erase) {
  var ed = galleryState.editor;
  var id = ed.activeMaskId;
  var mask = id ? ed.masks[id] : null;
  if (!mask) return 0;
  var tool = ed.maskTool || { size: GALLERY_EDITOR_MASK_SIZE_DEFAULT, erase: false };
  var useErase = (erase === undefined) ? !!tool.erase : !!erase;
  var radius = Math.max(0.5, (Number(tool.size) || GALLERY_EDITOR_MASK_SIZE_DEFAULT) / 2);
  var painted = galleryMaskPaintLine(mask, x, y, x, y, radius, useErase);
  galleryEditorAfterMaskPaint(id, painted);
  return painted;
}

/** Trace un trait (coordonnées du masque) sur le masque actif. */
function galleryEditorMaskPaintStroke(x0, y0, x1, y1) {
  var ed = galleryState.editor;
  var id = ed.activeMaskId;
  var mask = id ? ed.masks[id] : null;
  if (!mask) return 0;
  var tool = ed.maskTool || { size: GALLERY_EDITOR_MASK_SIZE_DEFAULT, erase: false };
  var radius = Math.max(0.5, (Number(tool.size) || GALLERY_EDITOR_MASK_SIZE_DEFAULT) / 2);
  var painted = galleryMaskPaintLine(mask, x0, y0, x1, y1, radius, !!tool.erase);
  galleryEditorAfterMaskPaint(id, painted);
  return painted;
}

function galleryEditorAfterMaskPaint(id, painted) {
  var ed = galleryState.editor;
  var mask = id ? ed.masks[id] : null;
  galleryEditorMaskInvalidate(id);
  if (painted > 0) {
    ed.dirty = true;
    ed.maskLimitError = '';
    ed.saveError = '';
    ed.maskRev = (ed.maskRev || 0) + 1;
    // H2/T5 : overlay INCRÉMENTAL — seul le rectangle sale du trait est
    // recomposé (pas createImageData(1024×768) + boucle sur 786 432 pixels).
    var rect = mask && mask.dirtyRect;
    if (mask) mask.dirtyRect = null;
    if (rect) galleryEditorMaskOverlayPaint(id, rect);
    else galleryEditorMaskOverlay();
  }
  galleryEditorMaskDirtyHook();
  galleryEditorScheduleLive();
}

/**
 * H2/H6 : l'état + le pied du panneau sont reconstruits AU PLUS UNE FOIS PAR
 * FRAME (marqués sales) — plus à chaque pointermove du pinceau.
 */
function galleryEditorScheduleChrome() {
  var ed = galleryState.editor;
  if (!ed || ed.chromeFrame) return;
  var token = {};
  ed.chromeFrame = token;
  galleryEditorNextFrame(function () {
    if (ed.chromeFrame !== token) return;
    ed.chromeFrame = null;
    if (!ed.open) return;
    galleryRenderEditorState();
    galleryRenderEditorFooter();
  });
}

function galleryEditorMaskDirtyHook() {
  // Pas de reconstruction du panneau des masques ici : appelé à CHAQUE trait,
  // il ne change pas (seuls l'état et le pied d'actions suivent le dirty, une
  // fois par frame au plus).
  galleryEditorScheduleChrome();
}

/**
 * P-UI3a : boîte du canvas de masque À L'INTÉRIEUR du follower.
 *
 * Le follower (#gallery-editor-mask-wrap) a la MÊME BOÎTE DE REPOS que le
 * content du viewport (img#gallery-editor-image) et reçoit donc EXACTEMENT le
 * même transform (translate(tx,ty) scale(s), transform-origin 0 0 — contrat de
 * la brique holaf-viewport.js). Son repère LOCAL est donc l'image en unités
 * non zoomées : le letterbox (object-fit:contain) s'y trouve à
 *   r = vp.getImageRect()  → rect ÉCRAN (coords conteneur), DÉJÀ zoomé/panné
 *   t = vp.getTransform()  → { scale, tx, ty }
 *   x = (r.x − tx) / s     y = (r.y − ty) / s
 *   width = r.width / s    height = r.height / s
 * Ces valeurs sont INVARIANTES sous zoom/pan (elles ne dépendent que de la
 * géométrie de l'image) : un zoom ne déclenche donc aucun recadrage.
 * @returns {{x: number, y: number, width: number, height: number}|null}
 */
function galleryEditorMaskLayout(vpRef) {
  var ed = galleryState.editor;
  var vp = vpRef || (ed && ed.viewport);
  if (!vp || typeof vp.getImageRect !== 'function'
      || typeof vp.getTransform !== 'function') return null;
  var r = null;
  var t = null;
  try { r = vp.getImageRect(); t = vp.getTransform(); } catch (e) { return null; }
  var s = t ? Number(t.scale) : 0;
  if (!r || !(s > 0)) return null;
  var x = (Number(r.x) - Number(t.tx)) / s;
  var y = (Number(r.y) - Number(t.ty)) / s;
  var w = Number(r.width) / s;
  var h = Number(r.height) / s;
  if (!isFinite(x) || !isFinite(y) || !(w > 0) || !(h > 0)) return null;
  return { x: x, y: y, width: w, height: h };
}

/**
 * Repose les canvases FOLLOWER (masque + aperçu local) au letterbox de l'image
 * (aucune lecture de pixels, aucun rendu : simple écriture de styles). Appelé
 * à chaque changement de transform du viewport (zoom, pan, refit) et à chaque
 * surimpression.
 * @returns {boolean} true si la boîte a été posée
 */
function galleryEditorMaskRelayout(vpRef) {
  var canvas = galleryById('gallery-editor-mask-canvas');
  var live = galleryEditorLiveCanvasEl();
  if (!canvas && !live) return false;
  var L = galleryEditorMaskLayout(vpRef);
  if (!L) return false;
  var els = [canvas, live];
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    if (!el || !el.style) continue;
    el.style.left = L.x + 'px';
    el.style.top = L.y + 'px';
    el.style.width = L.width + 'px';
    el.style.height = L.height + 'px';
  }
  return true;
}

/**
 * Attache/détache #gallery-editor-mask-wrap comme FOLLOWER du viewport.
 * addFollower est idempotent (Set de la brique) et applique immédiatement le
 * transform courant : le follower est synchro dès l'attachement.
 * @returns {boolean} true si un masque dessinable est actif (donc attaché)
 */
function galleryEditorMaskSyncFollower() {
  var ed = galleryState.editor;
  var vp = ed && ed.viewport;
  var wrap = galleryById('gallery-editor-mask-wrap');
  var active = !!(ed && ed.open && ed.activeMaskId && ed.masks && ed.masks[ed.activeMaskId]);
  if (!vp || !wrap) return active;
  try {
    if (active) vp.addFollower(wrap);
    else vp.removeFollower(wrap);
  } catch (e) { return active; }
  return active;
}

/** Détache le follower du masque (fermeture / réinitialisation de l'éditeur). */
function galleryEditorMaskDetach() {
  var ed = galleryState.editor;
  var vp = ed && ed.viewport;
  var wrap = galleryById('gallery-editor-mask-wrap');
  if (!wrap) return;
  if (vp) {
    try { vp.removeFollower(wrap); } catch (e) { /* ignore */ }
  }
  // Le transform inline appartient au viewport : on le rend au repos.
  if (wrap.style) {
    wrap.style.transform = '';
    wrap.style.transition = '';
    wrap.style.transformOrigin = '';
  }
}

/**
 * Recopie le masque actif dans le canvas de surimpression (rouge translucide)
 * et le pose AU LETTERBOX de l'image affichée. L'overlay SURMONTE l'aperçu :
 * l'image reste affichée dessous (plus de surface exclusive).
 *
 * P-UI3b (H2/T5) : la repeinte COMPLÈTE n'a lieu que si le canvas vient d'être
 * dimensionné, si le masque actif a changé, ou si sa révision de peinture a
 * bougé sans rectangle sale (peinture hors trait). Un appel de plus dans le
 * même cycle (galleryRenderEditorPreview après galleryEditorAfterMaskPaint)
 * n'écrit AUCUN pixel.
 * @returns {boolean} true si la surimpression est à jour
 */
function galleryEditorMaskOverlay(vpRef) {
  var ed = galleryState.editor;
  var canvas = galleryById('gallery-editor-mask-canvas');
  var wrap = galleryById('gallery-editor-mask-wrap');
  var id = ed.activeMaskId;
  var mask = id ? ed.masks[id] : null;
  var show = !!(ed.open && id && mask);
  if (wrap) wrap.classList.toggle('hidden', !show);
  galleryEditorMaskSyncFollower();
  if (!canvas) return false;
  if (!show) {
    canvas.width = 1; canvas.height = 1;
    canvas.__galleryMaskId = null;
    canvas.__galleryMaskRev = -1;
    return false;
  }
  galleryEditorMaskRelayout(vpRef);
  var resized = galleryEditorMaskOverlayPrepare(canvas, mask);
  var rev = mask.paintRev || 0;
  if (!resized && canvas.__galleryMaskId === String(id) && canvas.__galleryMaskRev === rev) {
    return true;   // déjà à jour : aucune lecture de pixels
  }
  var ctx = null;
  try { ctx = canvas.getContext && canvas.getContext('2d'); } catch (e) { ctx = null; }
  if (!ctx) return false;
  if (galleryEditorMaskIsEmpty(mask)) {
    // Masque VIDE : le canvas (redimensionné ou déjà propre) est transparent.
    if (!resized && ctx.clearRect) {
      try { ctx.clearRect(0, 0, mask.w, mask.h); } catch (e0) { /* ignore */ }
    }
    canvas.__galleryMaskId = String(id);
    canvas.__galleryMaskRev = rev;
    return true;
  }
  try {
    galleryEditorMaskOverlayFill(ctx, mask, 0, 0, mask.w, mask.h);
    canvas.__galleryMaskId = String(id);
    canvas.__galleryMaskRev = rev;
    return true;
  } catch (e) { return false; }
}

/** Dimensionne le canvas du masque (invalide le cache de peinture s'il change). */
function galleryEditorMaskOverlayPrepare(canvas, mask) {
  if (canvas.width !== mask.w || canvas.height !== mask.h) {
    canvas.width = mask.w;
    canvas.height = mask.h;
    canvas.__galleryMaskId = null;
    canvas.__galleryMaskRev = -1;
    return true;
  }
  return false;
}

/** Peint le rectangle [x0,y0,w,h] du masque en rouge translucide (overlay). */
function galleryEditorMaskOverlayFill(ctx, mask, x0, y0, w, h) {
  var img = ctx.createImageData(w, h);
  var out = img.data;
  var gray = mask.gray;
  var stride = mask.w;
  for (var y = 0; y < h; y++) {
    var src = (y0 + y) * stride + x0;
    var dst = y * w * 4;
    for (var x = 0; x < w; x++) {
      var v = gray[src + x] || 0;
      out[dst] = 235;
      out[dst + 1] = 40;
      out[dst + 2] = 40;
      out[dst + 3] = Math.round(v * 0.55);
      dst += 4;
    }
  }
  ctx.putImageData(img, x0, y0);
  return true;
}

/**
 * Peint INCRÉMENTALEMENT le rectangle sale `rect` du masque dans l'overlay.
 * @returns {boolean}
 */
function galleryEditorMaskOverlayPaint(id, rect) {
  var ed = galleryState.editor;
  var canvas = galleryById('gallery-editor-mask-canvas');
  var mask = id ? ed.masks[id] : null;
  if (!ed || !ed.open || !canvas || !mask || !rect) return false;
  if (String(ed.activeMaskId) !== String(id)) return false;
  var resized = galleryEditorMaskOverlayPrepare(canvas, mask);
  if (resized || canvas.__galleryMaskId !== String(id)) {
    return galleryEditorMaskOverlay();   // canvas neuf / autre masque : une fois
  }
  var x0 = Math.max(0, Math.floor(rect.x0));
  var y0 = Math.max(0, Math.floor(rect.y0));
  var x1 = Math.min(mask.w - 1, Math.ceil(rect.x1));
  var y1 = Math.min(mask.h - 1, Math.ceil(rect.y1));
  if (!(x1 >= x0) || !(y1 >= y0)) {
    canvas.__galleryMaskRev = mask.paintRev || 0;
    return true;
  }
  var ctx = null;
  try { ctx = canvas.getContext && canvas.getContext('2d'); } catch (e) { ctx = null; }
  if (!ctx) return false;
  try {
    galleryEditorMaskOverlayFill(ctx, mask, x0, y0, x1 - x0 + 1, y1 - y0 + 1);
  } catch (e) { return false; }
  canvas.__galleryMaskRev = mask.paintRev || 0;
  return true;
}

/** Coordonnées MASK d'un évènement souris sur le canvas (null si hors cadre). */
function galleryEditorMaskCoords(canvas, ev) {
  if (!canvas || !ev) return null;
  var rect = null;
  try { rect = canvas.getBoundingClientRect(); } catch (e) { rect = null; }
  if (!rect || !rect.width || !rect.height) return null;
  var x = (ev.clientX - rect.left) * (canvas.width / rect.width);
  var y = (ev.clientY - rect.top) * (canvas.height / rect.height);
  if (!isFinite(x) || !isFinite(y)) return null;
  return { x: x, y: y };
}

/** Branche les évènements de dessin du canvas de masque (une seule fois). */
function galleryBindMaskCanvas() {
  var canvas = galleryById('gallery-editor-mask-canvas');
  if (!canvas) return;
  if (!canvas.__galleryMaskBound) {
    canvas.__galleryMaskBound = true;
    var ed = galleryState.editor;
    var down = function (ev) {
      // H5 : Espace maintenu → le glisser est un PAN de l'image (le viewport le
      // reçoit par `canDrag`), le pinceau ne peint pas.
      if (ed.spacePan) return;
      var p = galleryEditorMaskCoords(canvas, ev);
      if (!p) return;
      var id = ed.activeMaskId;
      if (!id || !ed.masks[id]) return;
      ed.maskDragging = true;
      ed.maskDragLast = p;
      var painted = galleryEditorMaskPaintAt(p.x, p.y);
      ed.lastMaskPaint = {
        id: String(id),
        points: [{ x: p.x, y: p.y }],
        painted: painted,
        erase: !!(ed.maskTool && ed.maskTool.erase),
      };
      if (ev.preventDefault) ev.preventDefault();
    };
    var move = function (ev) {
      if (!ed.maskDragging || !ed.maskDragLast) return;
      var p = galleryEditorMaskCoords(canvas, ev);
      if (!p) return;
      var painted = galleryEditorMaskPaintStroke(ed.maskDragLast.x, ed.maskDragLast.y, p.x, p.y);
      if (ed.lastMaskPaint) {
        ed.lastMaskPaint.points.push({ x: p.x, y: p.y });
        ed.lastMaskPaint.painted += painted;
      }
      ed.maskDragLast = p;
      if (ev.preventDefault) ev.preventDefault();
    };
    var up = function () {
      ed.maskDragging = false;
      ed.maskDragLast = null;
    };
    var hasPointer = (typeof window !== 'undefined' && typeof window.PointerEvent !== 'undefined');
    if (hasPointer) {
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', move);
      canvas.addEventListener('pointerup', up);
      canvas.addEventListener('pointerleave', up);
    } else {
      canvas.addEventListener('mousedown', down);
      canvas.addEventListener('mousemove', move);
      canvas.addEventListener('mouseup', up);
      canvas.addEventListener('mouseleave', up);
    }
  }
  // La surimpression et l'image de fond sont (re)posées à chaque rendu.
  galleryEditorMaskOverlay();
}

/* ── Panneau « Masques » ─────────────────────────────────────────────────── */

/**
 * BARRE FLOTTANTE des outils du masque ACTIF (P-UI3a) : haut-centre du stage,
 * au-dessus du viewport. Pinceau / gomme / taille + nom du masque. Elle vit
 * HORS du rail (qui ne garde que la liste) et HORS du follower (jamais zoomée).
 * Masquée dès qu'aucun masque n'a de pixels locaux : aucun outil mort.
 */
function galleryRenderMaskBar() {
  var ed = galleryState.editor;
  var bar = galleryById('gallery-editor-mask-bar');
  if (!bar) return;
  while (bar.firstChild) bar.removeChild(bar.firstChild);
  var id = ed && ed.open ? ed.activeMaskId : null;
  var mask = (id && ed && ed.masks) ? ed.masks[id] : null;
  var stage = bar.parentNode;
  if (!id || !mask) {
    bar.classList.add('hidden');
    // Le bandeau d'état reprend sa place haute (aucune superposition).
    if (stage && stage.classList) stage.classList.remove('has-mask-bar');
    return;
  }
  bar.classList.remove('hidden');
  if (stage && stage.classList) stage.classList.add('has-mask-bar');

  var name = document.createElement('span');
  name.className = 'gallery-editor-mask-bar-name';
  name.setAttribute('data-mask-active-name', '1');
  name.textContent = String(id);
  name.title = 'Masque en cours de dessin : ' + String(id);
  bar.appendChild(name);

  var tools = document.createElement('div');
  tools.className = 'gallery-editor-mask-tools';
  var tool = ed.maskTool || { size: GALLERY_EDITOR_MASK_SIZE_DEFAULT, erase: false };
  var brush = document.createElement('button');
  brush.type = 'button';
  brush.className = 'gallery-action-btn gallery-editor-mask-tool' + (!tool.erase ? ' is-active' : '');
  brush.setAttribute('data-mask-tool', 'brush');
  brush.textContent = '✎ Pinceau';
  brush.title = 'Pinceau : ajoute de la zone masquée';
  brush.setAttribute('aria-pressed', tool.erase ? 'false' : 'true');
  brush.addEventListener('click', function () {
    ed.maskTool.erase = false;
    galleryRenderEditorMasks();
  });
  var eraser = document.createElement('button');
  eraser.type = 'button';
  eraser.className = 'gallery-action-btn gallery-editor-mask-tool' + (tool.erase ? ' is-active' : '');
  eraser.setAttribute('data-mask-tool', 'erase');
  eraser.textContent = '⌫ Gomme';
  eraser.title = 'Gomme : retire de la zone masquée';
  eraser.setAttribute('aria-pressed', tool.erase ? 'true' : 'false');
  eraser.addEventListener('click', function () {
    ed.maskTool.erase = true;
    galleryRenderEditorMasks();
  });
  tools.appendChild(brush);
  tools.appendChild(eraser);

  var sizeLabel = document.createElement('label');
  sizeLabel.className = 'gallery-editor-slider-label';
  sizeLabel.textContent = 'Taille';
  var sizeInput = document.createElement('input');
  sizeInput.type = 'range';
  sizeInput.className = 'gallery-editor-slider';
  sizeInput.setAttribute('data-mask-size', '1');
  sizeInput.min = String(GALLERY_EDITOR_MASK_SIZE_MIN);
  sizeInput.max = String(GALLERY_EDITOR_MASK_SIZE_MAX);
  sizeInput.step = String(GALLERY_EDITOR_MASK_SIZE_STEP);
  sizeInput.value = String(galleryEditorMaskSize(tool));
  sizeInput.title = 'Taille du pinceau en pixels du masque';
  sizeInput.setAttribute('aria-label', sizeInput.title);
  var sizeOut = document.createElement('span');
  sizeOut.className = 'gallery-editor-slider-value';
  sizeOut.textContent = galleryEditorMaskSize(tool) + ' px';
  sizeInput.addEventListener('input', function () {
    var v = Number(sizeInput.value);
    if (!isFinite(v)) return;
    ed.maskTool.size = v;
    sizeOut.textContent = v + ' px';
  });
  tools.appendChild(sizeLabel);
  tools.appendChild(sizeInput);
  tools.appendChild(sizeOut);
  // H5 : comment DÉPLACER l'image quand le canvas du masque couvre tout
  // (SINON le pan au bouton gauche était impossible en mode masque).
  var panHint = document.createElement('span');
  panHint.className = 'gallery-editor-mask-hint';
  panHint.setAttribute('data-mask-pan-hint', '1');
  panHint.textContent = 'Espace + glisser : déplacer l\'image';
  panHint.title = 'Maintenez Espace puis glissez pour déplacer l\'image '
    + '(la molette zoome toujours)';
  tools.appendChild(panHint);
  bar.appendChild(tools);
}

function galleryRenderEditorMasks() {
  var ed = galleryState.editor;
  // P-UI3a : la barre flottante suit le masque ACTIF (hors du rail).
  galleryRenderMaskBar();
  var host = galleryById('gallery-editor-masks');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  if (!ed.open) { host.classList.add('hidden'); return; }
  host.classList.remove('hidden');
  if (ed.loading || ed.error) return;

  var cap = galleryEditCapability() || {};
  var maxMasks = Number(cap.max_masks);
  var controls = galleryEditorMaskControls(ed.draft);
  var maxReached = isFinite(maxMasks) && maxMasks > 0 && controls.length >= maxMasks;

  // P-UI2 : section REPLIÉE PAR DÉFAUT (ed.masksOpen). Le contenu reste RENDU
  // (mêmes data-mask-pick / feather / remove / add) : rien n'est perdu, il est
  // simplement masqué tant que l'utilisateur ne déplie pas.
  var head = document.createElement('button');
  head.type = 'button';
  head.className = 'gallery-editor-masks-head';
  head.setAttribute('data-masks-toggle', '1');
  head.setAttribute('aria-expanded', ed.masksOpen ? 'true' : 'false');
  var title = document.createElement('span');
  title.className = 'gallery-editor-masks-title';
  title.textContent = 'MASQUES (' + controls.length
    + (isFinite(maxMasks) && maxMasks > 0 ? ' / ' + maxMasks : '') + ')';
  head.appendChild(title);
  var chevron = document.createElement('span');
  chevron.className = 'gallery-editor-masks-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = ed.masksOpen ? '▾' : '▸';
  head.appendChild(chevron);
  head.title = ed.masksOpen
    ? 'Replier la section Masques'
    : 'Déplier la section Masques (dessin au pinceau, feather, retrait)';
  // Nom accessible = le titre visible (« MASQUES (n / max) ») ; aria-expanded = état.
  head.addEventListener('click', function () {
    var st = galleryState.editor;
    st.masksOpen = !st.masksOpen;
    galleryRenderEditorMasks();
  });
  host.appendChild(head);

  var body = document.createElement('div');
  body.className = 'gallery-editor-masks-body' + (ed.masksOpen ? '' : ' hidden');
  host.appendChild(body);

  var help = galleryEditorMessage(
    'Les réglages s\'appliquent à l\'intérieur de chaque masque. Le feather adoucit le bord.');
  body.appendChild(help);

  // P-UI3a : les OUTILS (pinceau / gomme / taille) vivent dans la barre
  // flottante au-dessus de l'image (galleryRenderMaskBar). Le rail ne garde
  // que la LISTE (Dessiner / feather / ✕ / ＋ Nouveau) : aucun doublon.

  // Liste des masques du brouillon.
  for (var i = 0; i < controls.length; i++) {
    var ctrl = controls[i];
    var id = String(ctrl.id || '');
    var local = ed.masks[id] || null;
    var row = document.createElement('div');
    row.className = 'gallery-editor-mask-row'
      + (String(ed.activeMaskId) === id ? ' is-active' : '');
    row.setAttribute('data-mask-id', id);
    var name = document.createElement('span');
    name.className = 'gallery-editor-mask-name';
    name.textContent = id;
    row.appendChild(name);
    // Bouton « dessiner » : sélectionne un masque dont on a les PIXELS. Pour un
    // masque SERVEUR (aucun pixel local), le clic CHARGE son PNG
    // (`GET /api/media/<id>/edits/masks/<maskId>`) puis le rend dessinable.
    // Désactivé = toujours EXPLIQUÉ : chargement en cours, PNG illisible, ou
    // masque déjà en cours de dessin.
    var pending = !!(ed.maskLoadPending && ed.maskLoadPending[id]);
    var loadErr = (ed.maskLoadError && ed.maskLoadError[id]) || '';
    var isActive = String(ed.activeMaskId) === id;
    var serverMask = !local && !!ctrl.file;
    var pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'gallery-action-btn gallery-editor-mask-pick';
    pick.textContent = '✎ Dessiner';
    pick.disabled = pending || isActive || (!local && (!serverMask || !!loadErr));
    pick.title = pending
      ? 'Chargement du masque depuis le serveur…'
      : (isActive
        ? 'Masque en cours de dessin'
        : (loadErr
          ? "Masque du serveur illisible (" + loadErr
            + ") : impossible de le redessiner ici (feather et suppression restent possibles)"
          : (local
            ? 'Dessiner sur ce masque'
            : (serverMask
              ? 'Charger ce masque du serveur et le redessiner ici'
              : "Masque sans pixels ni fichier serveur : suppression seulement"))));
    pick.setAttribute('aria-label', pick.title);
    if (!pick.disabled) {
      pick.addEventListener('click', function () {
        var mid = pick.getAttribute('data-mask-pick');
        if (galleryState.editor.masks[mid]) galleryEditorSelectMask(mid);
        else galleryEditorLoadServerMask(mid);
      });
    }
    pick.setAttribute('data-mask-pick', id);
    row.appendChild(pick);
    // Feather (0..64).
    var featherInput = document.createElement('input');
    featherInput.type = 'range';
    featherInput.className = 'gallery-editor-slider';
    featherInput.setAttribute('data-mask-feather', id);
    featherInput.min = '0';
    featherInput.max = String(GALLERY_EDITOR_MASK_FEATHER_MAX);
    featherInput.step = '1';
    var featherVal = Number(ctrl.value) || 0;
    featherInput.value = String(featherVal);
    featherInput.title = 'Feather du masque (0 à ' + GALLERY_EDITOR_MASK_FEATHER_MAX + ' px)';
    featherInput.setAttribute('aria-label', featherInput.title);
    var featherOut = document.createElement('span');
    featherOut.className = 'gallery-editor-slider-value';
    featherOut.textContent = featherVal + ' px';
    featherInput.addEventListener('input', function () {
      var v = Number(featherInput.value);
      if (!isFinite(v)) return;
      galleryEditorSetMaskFeather(featherInput.getAttribute('data-mask-feather'), v);
      featherOut.textContent = v + ' px';
    });
    row.appendChild(featherInput);
    row.appendChild(featherOut);
    // Suppression du masque (le backend supprime le PNG orphelin au PUT).
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'gallery-action-btn gallery-editor-mask-remove';
    del.setAttribute('data-mask-remove', id);
    del.textContent = '✕';
    del.title = 'Retirer ce masque (son PNG sera supprimé du stockage à l\'enregistrement)';
    del.setAttribute('aria-label', del.title);
    del.addEventListener('click', function () {
      galleryEditorRemoveMask(del.getAttribute('data-mask-remove'));
    });
    row.appendChild(del);
    body.appendChild(row);

    // Ligne d'information pour un masque local (pixels locaux, à envoyer).
    if (local) {
      var meta = document.createElement('p');
      meta.className = 'gallery-editor-mask-meta';
      meta.setAttribute('data-mask-meta', id);
      meta.textContent = local.w + '×' + local.h + ' px — dessin local'
        + (String(ed.activeMaskId) === id ? ' (actif)' : '');
      body.appendChild(meta);
    } else if (ctrl.file) {
      var meta2 = document.createElement('p');
      meta2.className = 'gallery-editor-mask-meta';
      meta2.setAttribute('data-mask-meta', id);
      meta2.textContent = 'fichier ' + String(ctrl.file) + ' — pas encore chargé ici';
      body.appendChild(meta2);
    }
  }

  // Bouton « Nouveau masque » : jamais muet — désactivé = expliqué.
  var add = document.createElement('button');
  add.type = 'button';
  add.className = 'gallery-action-btn gallery-editor-mask-add';
  add.setAttribute('data-mask-add', '1');
  add.textContent = '＋ Nouveau masque';
  var srcOk = !!(ed.source && ed.source.status === 'ready' && ed.source.w && ed.source.h);
  add.disabled = maxReached || !srcOk;
  add.title = maxReached
    ? ('Maximum de ' + maxMasks + ' masque' + (maxMasks > 1 ? 's' : '') + ' atteint')
    : (!srcOk ? "Image source non chargée : impossible de dessiner un masque"
      : 'Créer un masque et le dessiner à la souris');
  add.setAttribute('aria-label', add.title);
  if (!add.disabled) add.addEventListener('click', function () { galleryEditorAddMask(); });
  body.appendChild(add);

  // Message de dépassement (max_masks / max_mask_side / max_mask_bytes).
  if (ed.maskLimitError) {
    var err = galleryEditorMessage(ed.maskLimitError, 'error');
    err.setAttribute('role', 'alert');
    body.appendChild(err);
  }

  galleryBindMaskCanvas();
}

function galleryEditorMaskSize(tool) {
  var v = Number(tool && tool.size);
  return (isFinite(v) && v > 0) ? v : GALLERY_EDITOR_MASK_SIZE_DEFAULT;
}

/* ── P3b : construction des CURSEURS depuis CONTROLS_EXPORT ──────────────── */

/** Nombre de curseur arrondi (évite 0.05 × 100 = 5.000000000000001). */
function galleryEditorSliderNumber(v) {
  var n = Number(v);
  if (!isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

function galleryEditorSliderRow(def, zone) {
  var scale = (typeof def.displayScale === 'number' && def.displayScale > 0) ? def.displayScale : 1;
  var row = document.createElement('div');
  row.className = 'gallery-editor-slider-row';
  var label = document.createElement('label');
  label.className = 'gallery-editor-slider-label';
  var input = document.createElement('input');
  input.type = 'range';
  input.className = 'gallery-editor-slider';
  input.id = 'gallery-editor-slider-' + def.id + (zone ? '-' + zone : '');
  label.setAttribute('for', input.id);
  label.textContent = zone ? galleryEditZoneLabel(zone) : galleryEditControlLabel(def.id);
  input.setAttribute('data-edit-type', def.id);
  if (zone) input.setAttribute('data-edit-zone', zone);
  // BORNES issues de CONTROLS_EXPORT (valeur MODÈLE × displayScale) — jamais
  // recopiées, jamais les unités ×100 du pack ComfyUI.
  input.min = String(galleryEditorSliderNumber(def.min * scale));
  input.max = String(galleryEditorSliderNumber(def.max * scale));
  input.step = String(galleryEditorSliderNumber((def.step || 1) * scale));
  input.title = galleryEditControlLabel(def.id)
    + (zone ? ' — ' + galleryEditZoneLabel(zone) : '')
    + ' (' + galleryEditNumber(def.min) + ' à ' + galleryEditNumber(def.max)
    + (def.unit || '') + ' en valeur modèle)';
  input.setAttribute('aria-label', input.title);
  var model = galleryEditorDraftValue(galleryState.editor.draft, def, zone);
  input.value = String(galleryEditorSliderNumber(model * scale));
  var readout = document.createElement('span');
  readout.className = 'gallery-editor-slider-value';
  readout.textContent = galleryEditNumber(galleryEditorSliderNumber(model * scale)) + (def.unit || '');
  input.addEventListener('input', function () {
    var shown = Number(input.value);
    if (!isFinite(shown)) return;
    var modelValue = shown / scale;
    galleryEditorSetControlValue(def, zone, modelValue);
    readout.textContent = galleryEditNumber(galleryEditorSliderNumber(shown)) + (def.unit || '');
    // Aperçu LOCAL debouncé : AUCUN appel serveur par mouvement.
    galleryEditorScheduleLive();
  });
  row.appendChild(label);
  row.appendChild(input);
  row.appendChild(readout);
  return row;
}

/* ── P-UI2 : ligne d'ACCORDÉON + pastilles + picker d'ajout ──────────────── */

/**
 * Pastilles d'une ligne (pastilles des seules bandes ≠ neutre, cf.
 * galleryEditorControlChips). Rend `true` s'il y a au moins une pastille.
 */
function galleryEditorFillChips(chipsHost, def, ctrl) {
  while (chipsHost.firstChild) chipsHost.removeChild(chipsHost.firstChild);
  var chips = galleryEditorControlChips(def, ctrl);
  var onCount = 0;
  var unit = def && def.unit ? String(def.unit) : '';
  for (var i = 0; i < chips.length; i++) {
    var chip = chips[i];
    if (!chip.on) continue;
    onCount += 1;
    var el = document.createElement('span');
    el.className = 'gallery-editor-chip gallery-editor-chip--on';
    el.setAttribute('data-chip-zone', chip.zone || 'value');
    var text = galleryEditNumber(chip.value) + unit;
    el.textContent = text;
    var label = chip.label || galleryEditControlLabel(def.id);
    var shown = chip.label ? (chip.label + ' : ' + text) : (label + ' : ' + text);
    el.title = shown;
    el.setAttribute('aria-label', shown);
    chipsHost.appendChild(el);
  }
  return onCount > 0;
}

/**
 * Met à jour l'en-tête d'UNE ligne (pastilles + compteur) SANS re-rendre le
 * curseur : appelé à chaque mouvement (galleryEditorSetControlValue) pour que
 * le focus et le défilement du rail survivent au geste.
 */
function galleryEditorUpdateControlHeader(type) {
  var ed = galleryState.editor;
  var root = galleryById('gallery-editor-controls');
  if (!root || !ed || typeof type !== 'string' || !type) return false;
  var def = galleryEditorDef(type);
  if (!def) return false;
  var cards = root.querySelectorAll('[data-control-type]');
  for (var i = 0; i < cards.length; i++) {
    if (cards[i].getAttribute('data-control-type') !== type) continue;
    var card = cards[i];
    var chipsHost = card.querySelector('.gallery-editor-control-chips');
    if (chipsHost) {
      galleryEditorFillChips(chipsHost, def, galleryEditorDraftControl(ed.draft, type));
    }
    galleryEditorUpdateCount(card, def);
    return true;
  }
  return false;
}

/** Compteur de bandes modifiées d'une ligne (« 2 / 4 ») + aria expliqué. */
function galleryEditorUpdateCount(card, def) {
  var ed = galleryState.editor;
  var counter = card.querySelector('.gallery-editor-control-count');
  if (!counter) return;
  var chips = galleryEditorControlChips(def, galleryEditorDraftControl(ed.draft, def.id));
  var on = 0;
  for (var i = 0; i < chips.length; i++) if (chips[i].on) on += 1;
  var isZones = (def && def.model === 'zones');
  counter.textContent = !isZones ? '' : (on ? (on + ' / ' + chips.length) : '');
  counter.title = !isZones ? ''
    : (on ? (on + ' bande' + (on > 1 ? 's' : '') + ' modifiée' + (on > 1 ? 's' : '')
      + ' sur ' + chips.length)
      : 'Aucune bande modifiée (tout est au neutre)');
}

/**
 * Déplie UNE SEULE ligne (accordéon) : `ed.openRow`. Les corps des autres
 * lignes sont masQUÉS par classe `hidden` sans quitter le DOM (les curseurs
 * restent vivants pour les tests et pour un futur retour d'état).
 */
function galleryEditorSetOpenRow(type) {
  var ed = galleryState.editor;
  if (!ed) return false;
  var next = (ed.openRow === type) ? '' : type;
  ed.openRow = next;
  var root = galleryById('gallery-editor-controls');
  if (!root) return true;
  var cards = root.querySelectorAll('[data-control-type]');
  for (var i = 0; i < cards.length; i++) {
    var open = cards[i].getAttribute('data-control-type') === next;
    cards[i].classList.toggle('is-open', open);
    var toggle = cards[i].querySelector('[data-control-toggle]');
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    var body = cards[i].querySelector('.gallery-editor-control-body');
    if (body) body.classList.toggle('hidden', !open);
  }
  return true;
}

/** Ouvre / ferme le PICKER d'ajout (bouton « Ajouter » + Échap). */
function galleryEditorSetPickerOpen(open) {
  var ed = galleryState.editor;
  if (!ed) return false;
  if (!ed.picker || typeof ed.picker !== 'object') ed.picker = { open: false, family: '' };
  ed.picker.open = !!open;
  if (ed.picker.open) {
    var families = galleryEditorFamilies();
    var known = false;
    for (var i = 0; i < families.length; i++) {
      if (families[i].key === ed.picker.family) { known = true; break; }
    }
    if (!known) ed.picker.family = families.length ? families[0].key : '';
  }
  var root = galleryById('gallery-editor-controls');
  var btn = root ? root.querySelector('[data-editor-action="add-control"]') : null;
  if (btn) btn.setAttribute('aria-expanded', ed.picker.open ? 'true' : 'false');
  galleryRenderEditorPicker();
  return true;
}

/**
 * PICKER d'ajout de réglage (2 colonnes) : familles à gauche (catégories de
 * `CONTROLS_EXPORT.controls`), items de la famille active à droite. Un clic
 * sur un item AJOUTE la ligne (galleryEditorAddControl) ; un item déjà présent
 * est DÉSACTIVÉ et EXPLIQUÉ (jamais un bouton muet).
 */
function galleryRenderEditorPicker() {
  var ed = galleryState.editor;
  var root = galleryById('gallery-editor-controls');
  if (!root || !ed) return;
  var host = root.querySelector('.gallery-editor-picker-host');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  var picker = (ed.picker && typeof ed.picker === 'object') ? ed.picker : { open: false, family: '' };
  if (!picker.open) { host.classList.add('hidden'); return; }
  host.classList.remove('hidden');
  var families = galleryEditorFamilies();
  if (!families.length) {
    host.appendChild(galleryEditorMessage(
      "Aucun réglage disponible : la brique image-editor n'expose pas de contrôle.", 'error'));
    return;
  }
  var current = null;
  for (var i = 0; i < families.length; i++) {
    if (families[i].key === picker.family) { current = families[i]; break; }
  }
  if (!current) current = families[0];
  picker.family = current.key;

  var grid = document.createElement('div');
  grid.className = 'gallery-editor-picker';
  grid.setAttribute('data-editor-picker', '1');

  var famCol = document.createElement('div');
  famCol.className = 'gallery-editor-picker-families';
  famCol.setAttribute('role', 'tablist');
  famCol.setAttribute('aria-label', 'Familles de réglages');
  var itemCol = document.createElement('div');
  itemCol.className = 'gallery-editor-picker-items';
  itemCol.setAttribute('role', 'group');
  itemCol.setAttribute('aria-label', 'Réglages de la famille ' + current.label);

  for (var f = 0; f < families.length; f++) {
    var fam = families[f];
    var fbtn = document.createElement('button');
    fbtn.type = 'button';
    fbtn.className = 'gallery-editor-picker-family' + (fam.key === current.key ? ' is-active' : '');
    fbtn.setAttribute('data-picker-family', fam.key);
    fbtn.setAttribute('role', 'tab');
    fbtn.setAttribute('aria-selected', fam.key === current.key ? 'true' : 'false');
    fbtn.textContent = fam.label + ' (' + fam.defs.length + ')';
    fbtn.title = 'Afficher les réglages de la famille ' + fam.label;
    fbtn.setAttribute('aria-label', fbtn.title);
    if (fam.key !== current.key) {
      fbtn.addEventListener('click', function () {
        var st = galleryState.editor;
        if (!st || !st.picker) return;
        st.picker.family = fam.key;
        galleryRenderEditorPicker();
      });
    }
    famCol.appendChild(fbtn);
  }

  var active = Array.isArray(ed.active) ? ed.active : [];
  if (!current.defs.length) {
    var empty = document.createElement('p');
    empty.className = 'gallery-editor-picker-note';
    empty.textContent = 'Aucun réglage dans cette famille.';
    itemCol.appendChild(empty);
  }
  for (var d = 0; d < current.defs.length; d++) {
    var def = current.defs[d];
    var label = galleryEditControlLabel(def.id);
    var added = active.indexOf(def.id) !== -1;
    var ibtn = document.createElement('button');
    ibtn.type = 'button';
    ibtn.className = 'gallery-editor-picker-item';
    ibtn.setAttribute('data-picker-item', def.id);
    ibtn.textContent = label + (added ? ' ✓' : ' ＋');
    ibtn.disabled = added;
    ibtn.title = added
      ? (label + ' — déjà ajouté dans le rail')
      : ('Ajouter le réglage ' + label);
    ibtn.setAttribute('aria-label', ibtn.title);
    if (!added) {
      ibtn.addEventListener('click', function () {
        var id = this.getAttribute('data-picker-item') || '';
        galleryEditorAddControl(id);
      });
    }
    itemCol.appendChild(ibtn);
  }

  grid.appendChild(famCol);
  grid.appendChild(itemCol);
  host.appendChild(grid);
  var note = document.createElement('p');
  note.className = 'gallery-editor-picker-note';
  note.textContent = 'Un clic ajoute la ligne au rail : elle n\'entre dans le brouillon '
    + 'qu\'au premier mouvement de son curseur (et n\'est enregistrée qu\'avec « Enregistrer »).';
  host.appendChild(note);
}

/** Bouton « ＋ Ajouter un réglage » : jamais muet (désactivé = expliqué). */
function galleryEditorAddControlButton() {
  var ed = galleryState.editor;
  var defs = galleryEditorSliderDefs();
  var active = Array.isArray(ed.active) ? ed.active : [];
  var allShown = defs.length > 0 && active.length >= defs.length;
  var btn = galleryEditorButton('add-control', '＋ Ajouter un réglage',
    allShown ? 'Tous les réglages sont déjà affichés'
      : 'Choisir un réglage à ajouter au rail (familles → items)',
    allShown, function () {
      galleryEditorSetPickerOpen(!(galleryState.editor.picker && galleryState.editor.picker.open));
    });
  btn.classList.add('gallery-editor-add-control');
  var open = !!(ed.picker && ed.picker.open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  return btn;
}

/**
 * Bouton ↑ / ↓ d'une ligne : désactivé = toujOURS expliqué (jamais muet).
 * Fabriqué par une fonction dédiée pour que `delta` soit capturé PAR BOUTON
 * (une boucle `var` partagerait la même variable entre ↑ et ↓).
 */
function galleryEditorMoveButton(def, act) {
  var mb = document.createElement('button');
  mb.type = 'button';
  mb.setAttribute('data-control-move', act.dir);
  mb.setAttribute('data-control-move-type', def.id);
  mb.textContent = act.glyph;
  mb.disabled = !!act.off;
  mb.title = act.off ? act.offTitle : act.title;
  mb.setAttribute('aria-label', mb.title);
  if (!act.off) {
    mb.addEventListener('click', function () {
      galleryEditorMoveControl(def.id, act.delta);
    });
  }
  return mb;
}

function galleryEditorSliderCard(def) {
  var ed = galleryState.editor;
  var active = Array.isArray(ed.active) ? ed.active : [];
  var idx = active.indexOf(def.id);
  var isOpen = ed.openRow === def.id;
  var label = galleryEditControlLabel(def.id);

  var card = document.createElement('section');
  card.className = 'gallery-editor-control' + (isOpen ? ' is-open' : '');
  card.setAttribute('data-control-type', def.id);

  var header = document.createElement('div');
  header.className = 'gallery-editor-control-header';

  // En-tête = BOUTON d'accordéon : nom FR + pastilles des bandes ≠ neutre.
  var toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'gallery-editor-control-head';
  toggle.setAttribute('data-control-toggle', def.id);
  toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  toggle.setAttribute('aria-controls', 'gallery-editor-body-' + def.id);
  toggle.title = (isOpen ? 'Replier « ' : 'Déplier « ') + label + ' »';
  // Pas d'aria-label : le nom accessible du bouton reste son contenu (nom FR +
  // pastilles + compteur) et `aria-expanded` porte l'état.
  var name = document.createElement('span');
  name.className = 'gallery-editor-control-name';
  name.textContent = label;
  toggle.appendChild(name);
  var chipsHost = document.createElement('span');
  chipsHost.className = 'gallery-editor-control-chips';
  toggle.appendChild(chipsHost);
  galleryEditorFillChips(chipsHost, def, galleryEditorDraftControl(ed.draft, def.id));
  var counter = document.createElement('span');
  counter.className = 'gallery-editor-control-count';
  toggle.appendChild(counter);
  toggle.addEventListener('click', function () { galleryEditorSetOpenRow(def.id); });
  header.appendChild(toggle);

  // Actions compactes ↑ ↓ ✕ : désactivées = toujOURS expliquées.
  var actions = document.createElement('div');
  actions.className = 'gallery-editor-control-actions';
  var first = (idx <= 0);
  var last = (idx === -1 || idx >= active.length - 1);
  var moveActions = [
    { dir: 'up', delta: -1, glyph: '↑', off: first,
      offTitle: 'Déjà le premier réglage du rail',
      title: 'Monter « ' + label + ' » (appliqué plus tôt dans le rendu)' },
    { dir: 'down', delta: 1, glyph: '↓', off: last,
      offTitle: 'Déjà le dernier réglage du rail',
      title: 'Descendre « ' + label + ' » (appliqué plus tard dans le rendu)' },
  ];
  for (var m = 0; m < moveActions.length; m++) {
    actions.appendChild(galleryEditorMoveButton(def, moveActions[m]));
  }
  var rm = document.createElement('button');
  rm.type = 'button';
  rm.setAttribute('data-control-remove', def.id);
  rm.textContent = '✕';
  rm.title = 'Retirer « ' + label + ' » du rail (son réglage est retiré du brouillon)';
  rm.setAttribute('aria-label', rm.title);
  rm.addEventListener('click', function () { galleryEditorRemoveControl(def.id); });
  actions.appendChild(rm);
  header.appendChild(actions);
  card.appendChild(header);
  galleryEditorUpdateCount(card, def);

  // Corps : MÊMES curseurs (data-edit-type / data-edit-zone, bornes issues de
  // CONTROLS_EXPORT × displayScale) ; replié par simple classe `hidden` → les
  // <input> restent dans le DOM.
  var body = document.createElement('div');
  body.className = 'gallery-editor-control-body' + (isOpen ? '' : ' hidden');
  body.id = 'gallery-editor-body-' + def.id;
  var exp = galleryEditorExport() || {};
  if (def.model === 'zones') {
    var zoneKeys = Array.isArray(exp.zoneKeys) ? exp.zoneKeys : [];
    for (var i = 0; i < zoneKeys.length; i++) body.appendChild(galleryEditorSliderRow(def, zoneKeys[i]));
  } else {
    body.appendChild(galleryEditorSliderRow(def, ''));
  }
  card.appendChild(body);
  return card;
}

/* ── P3b : pied d'actions (enregistrer / réinitialiser / supprimer) ──────── */

function galleryEditorButton(action, label, title, disabled, onClick) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'gallery-action-btn gallery-editor-action';
  btn.setAttribute('data-editor-action', action);
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.disabled = !!disabled;
  if (!disabled) btn.addEventListener('click', onClick);
  return btn;
}

function galleryRenderEditorFooter() {
  var ed = galleryState.editor;
  var host = galleryById('gallery-editor-footer');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  if (!ed.open) { host.classList.add('hidden'); return; }
  host.classList.remove('hidden');

  if (ed.saveError) {
    var err = document.createElement('p');
    err.className = 'gallery-editor-msg gallery-editor-msg--error';
    err.setAttribute('role', 'alert');
    err.textContent = ed.saveError;
    host.appendChild(err);
  }

  var busy = ed.saving || ed.deleting;
  var row = document.createElement('div');
  row.className = 'gallery-editor-footer-row';

  // Enregistrer : désactivé SANS modification (expliqué), jamais muet.
  var saveDisabled = busy || !ed.dirty || ed.loading || !!ed.error;
  var saveTitle = ed.saving ? 'Enregistrement en cours…'
    : (ed.loading ? "Chargement de l'édition en cours…"
      : (ed.error ? 'Édition indisponible : impossible d\'enregistrer'
        : (!ed.dirty ? 'Aucune modification à enregistrer — déplacez un curseur d\'abord'
          : 'Enregistrer les réglages sur le serveur (l\'original n\'est jamais modifié)')));
  row.appendChild(galleryEditorButton('save', ed.saving ? 'Enregistrement…' : 'Enregistrer',
    saveTitle, saveDisabled, function () { galleryEditorSave(); }));

  // Réinitialiser les réglages (LOCAL, non enregistré).
  var resetTitle = ed.dirty ? 'Remettre tous les curseurs au neutre (non enregistré)'
    : 'Réinitialiser les réglages (local, non enregistré)';
  row.appendChild(galleryEditorButton('reset', '↶ Réinitialiser', resetTitle,
    busy || ed.loading || !!ed.error, function () { galleryEditorResetDraft(); }));

  // Supprimer l'édition enregistrée (DELETE avec confirmation).
  var delDisabled = busy || ed.loading || !ed.serverHasEdits;
  var delTitle = ed.deleting ? 'Suppression en cours…'
    : (!ed.serverHasEdits ? 'Aucune édition enregistrée à supprimer'
      : "Supprimer l'édition enregistrée (l'original est conservé)");
  row.appendChild(galleryEditorButton('delete', '✖ Supprimer l\'édition', delTitle,
    delDisabled, function () { galleryEditorRequestDelete(); }));

  host.appendChild(row);
}

/* ── Rendu du panneau ─────────────────────────────────────────────────────── */

function galleryRenderEditor() {
  var ed = galleryState.editor;
  var item = ed.item;
  if (!ed.open || !item) return;
  var fnEl = galleryById('gallery-editor-filename');
  if (fnEl) fnEl.textContent = item.filename ? String(item.filename) : ('média ' + item.id);
  var modeEl = galleryById('gallery-editor-mode');
  if (modeEl) {
    modeEl.textContent = "Édition : ouvrez un réglage puis déplacez ses curseurs — "
      + "l'aperçu local est immédiat, rien n'est enregistré avant « Enregistrer ». "
      + "L'original n'est jamais écrasé.";
  }
  galleryRenderEditorState();
  galleryRenderEditorControls();
  galleryRenderEditorPreview();
  galleryRenderEditorFooter();
  galleryRenderEditorLiveNote();
}

function galleryRenderEditorState() {
  var ed = galleryState.editor;
  var el = galleryById('gallery-editor-state');
  if (!el) return;
  var parts = [];
  if (ed.loading) parts.push("Chargement de l'édition…");
  else if (ed.error) parts.push('Édition indisponible');
  else if (!ed.serverHasEdits) parts.push('Aucune édition enregistrée');
  else parts.push('Édition enregistrée — révision ' + ed.rev);
  var rs = ed.serverRender && ed.serverRender.status;
  if (!ed.loading && !ed.error && rs && ed.serverHasEdits) {
    if (rs === 'ready') parts.push('rendu prêt');
    else if (rs === 'pending' || rs === 'running') parts.push('rendu en cours');
    else if (rs === 'error') parts.push('rendu en échec');
  }
  if (ed.dirty) parts.push('modifications non enregistrées');
  el.textContent = parts.join(' • ');
  el.classList.toggle('gallery-editor-state--error', !!ed.error);
}

function galleryRenderEditorControls() {
  var ed = galleryState.editor;
  var host = galleryById('gallery-editor-controls');
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  if (ed.loading) {
    host.appendChild(galleryEditorMessage("Chargement de l'édition…"));
    return;
  }
  if (ed.error) {
    host.appendChild(galleryEditorMessage(ed.error, 'error'));
    return;
  }
  if (!ed.draft) ed.draft = galleryEditorEmptyDraft();
  var defs = galleryEditorSliderDefs();
  if (!defs.length) {
    host.appendChild(galleryEditorMessage(
      "Contrôles indisponibles : la brique image-editor n'expose pas CONTROLS_EXPORT.", 'error'));
    return;
  }
  if (!Array.isArray(ed.active)) ed.active = galleryEditorActiveTypes(ed.draft);
  if (!ed.picker || typeof ed.picker !== 'object') ed.picker = { open: false, family: '' };

  // P-UI2 : le rail n'affiche QUE les types de `ed.active` (accordéon), dans
  // leur ordre — aucune borne recopiée : les curseurs viennent toujours de
  // CONTROLS_EXPORT (via galleryEditorSliderRow).
  // P-UI3b (H4c) : image sans édition → le rail est VIDE, et il le dit
  // clairement (invite encadrée, pas un gris muet) : réglage global OU masque.
  if (!ed.active.length) {
    host.appendChild(galleryEditorMessage(
      "Aucun réglage affiché : « ＋ Ajouter un réglage » pour commencer "
      + '(les curseurs apparaissent ici, un seul déplié à la fois). '
      + 'Pour ne retoucher qu\'une zone, dépliez « MASQUES » et peignez un masque au pinceau.',
      'hint'));
  }
  for (var i = 0; i < ed.active.length; i++) {
    var def = galleryEditorDef(ed.active[i]);
    if (def) host.appendChild(galleryEditorSliderCard(def));
  }
  host.appendChild(galleryEditorAddControlButton());
  var pickerHost = document.createElement('div');
  pickerHost.className = 'gallery-editor-picker-host';
  host.appendChild(pickerHost);
  galleryRenderEditorPicker();
  galleryRenderEditorMasks();
}

/**
 * Bandeau NON BLOQUANT de l'éditeur : messages d'état serveur + « Réessayer ».
 * Ne masque jamais l'image affichée (contrairement aux surfaces exclusives
 * d'avant P-UI1).
 */
function galleryEditorBannerSet(parts) {
  var banner = galleryById('gallery-editor-banner');
  if (!banner) return;
  while (banner.firstChild) banner.removeChild(banner.firstChild);
  if (!parts || !parts.length) { banner.classList.add('hidden'); return; }
  banner.classList.remove('hidden');
  for (var i = 0; i < parts.length; i++) banner.appendChild(parts[i]);
}

/**
 * P-UI1 : l'aperçu ne pilote plus 3 surfaces — UNE SEULE source (`img.src`),
 * le bandeau de messages, la note (galleryRenderEditorLiveNote) et la
 * visibilité de l'overlay de masque. WYSIWYG : l'image AFFICHÉE porte l'aperçu
 * local quand le brouillon est modifié, sinon l'aperçu serveur (/preview) ou
 * l'original (/download).
 * P-UI3a : en mode masque, l'overlay est un FOLLOWER du viewport posé au
 * letterbox de l'image — il la SURMONTE, l'aperçu reste AFFICHÉ DESSOUS (plus
 * de surface exclusive qui masquait la vue).
 */
function galleryRenderEditorPreview() {
  var ed = galleryState.editor;
  var img = galleryEditorImageEl();
  var p = ed.preview;
  var item = ed.item;
  // MODE MASQUE : un masque est actif (et ses pixels locaux existent) →
  // l'overlay est SUPERPOSÉ à l'image affichée (jamais à la place).
  var showMask = !!(ed.open && ed.activeMaskId && ed.masks[ed.activeMaskId]);
  var maskWrap = galleryById('gallery-editor-mask-wrap');
  if (maskWrap) maskWrap.classList.toggle('hidden', !showMask);
  // Attaché (addFollower) quand un masque est dessinable, détaché sinon.
  if (showMask) galleryEditorMaskOverlay();
  else galleryEditorMaskSyncFollower();
  // Aperçu LOCAL (P-UI3b/H1) : un canvas FOLLOWER superposé porte les pixels
  // du rendu (`putImageData` direct — ni PNG, ni blob, ni décodage). L'<img>
  // reste le contenu géométrique du viewport et redevient visible dès que
  // l'aperçu local n'est plus affiché.
  var showLive = !!(ed.open && ed.dirty && ed.source && ed.source.status === 'ready'
    && ed.live && ed.live.status === 'ready');
  var liveWrap = galleryById('gallery-editor-live-wrap');
  if (liveWrap) liveWrap.classList.toggle('hidden', !showLive);
  if (img && img.classList) img.classList.toggle('gallery-editor-image--covered', showLive);
  if (!img) return;
  if (showLive) {
    galleryEditorMaskRelayout();
    galleryEditorBannerSet(null);
    return;
  }
  if (ed.loading) {
    galleryEditorBannerSet([galleryEditorMessage("Chargement de l'aperçu…")]);
    return;
  }
  if (ed.error) {
    galleryEditorBannerSet([galleryEditorMessage(ed.error, 'error')]);
    return;
  }
  if (p.status === 'ready' || p.status === 'original') {
    var url = (p.status === 'original') ? galleryDownloadUrl(item) : p.url;
    if (url) {
      img.alt = (item && item.filename) ? String(item.filename) : 'Aperçu';
      galleryEditorSetImageSrc(url);
    }
    if (p.status === 'ready') {
      galleryEditorBannerSet([
        galleryEditorMessage("Aperçu de l'édition (rendu serveur)", 'info'),
      ]);
    } else {
      galleryEditorBannerSet(null);
    }
    return;
  }
  if (p.status === 'pending') {
    galleryEditorBannerSet([galleryEditorMessage(
      "Rendu de l'édition en cours… (tentative " + p.retries + ' sur '
      + GALLERY_PREVIEW_MAX_RETRY + ')', 'pending')]);
    return;
  }
  if (p.status === 'loading') {
    galleryEditorBannerSet([galleryEditorMessage("Rendu de l'édition en cours…", 'pending')]);
    return;
  }
  if (p.status === 'timeout') {
    galleryEditorBannerSet([
      galleryEditorMessage('Le rendu prend plus de temps que prévu ('
        + GALLERY_PREVIEW_MAX_RETRY + ' tentatives).', 'error'),
      galleryEditorRetryButton(),
    ]);
    return;
  }
  if (p.status === 'error') {
    galleryEditorBannerSet([
      galleryEditorMessage(p.error || "Le rendu de l'édition a échoué.", 'error'),
      galleryEditorRetryButton(),
    ]);
    return;
  }
  galleryEditorBannerSet([galleryEditorMessage('Aucun aperçu.')]);
}

/* ── Visionneuse : média IMAGE édité (statut /preview lu réellement) ─────── */

/**
 * Rend l'image ÉDITÉE dans la visionneuse en lisant le statut de /preview :
 *   - 200 → image rendue (Blob URL) ;
 *   - 202 → état « rendu en cours » + RÉESSAI BORNÉ (jamais un spinner éternel,
 *           au-delà : message + bouton « Réessayer » fonctionnel) ;
 *   - 503 → message d'erreur renvoyé par le serveur + « Réessayer ».
 *
 * MUTANT W3 (boîte de l'image) : l'<img> est un ENFANT DIRECT de
 * `ctx.container` (`.holaf-lightbox-surface` : `width/height: 100%`,
 * `position: relative`, `display: flex` centré) — EXACTEMENT comme le chemin
 * NON édité (`galleryRenderMedia`). L'ancien wrapper `div.gallery-lightbox-edited`
 * n'avait AUCUNE règle CSS : sa boîte était indéterminée, donc les
 * `max-width/max-height: 100%` de l'image étaient ignorés (image rendue à sa
 * taille NATURELLE) et HolafViewport, créé en mode « content », calculait
 * `fitScale = 1` → impossible de DÉZOOMER sous 100 %. Le message d'état et
 * « Réessayer » sont désormais des CALQUES HORS FLUX (`position: absolute`,
 * cf. `frontend/css/app.css`), qui ne participent jamais à la boîte de l'image.
 *
 * `onReady` n'est JAMAIS appelé avant le chargement de l'image (mutant W4) :
 * c'est l'`onload` de l'img qui signale `{width, height}`, comme le chemin non
 * édité ; les états transitoires (202/503) le signalent explicitement en
 * `{}` pour lever le spinner de la brique.
 */
function galleryLightboxRenderEdited(ctx, item) {
  var container = ctx.container;
  var status = document.createElement('p');
  status.className = 'gallery-lightbox-status';
  status.setAttribute('role', 'status');
  status.textContent = "Rendu de l'édition en cours…";
  var img = document.createElement('img');
  img.className = 'gallery-lightbox-img';
  img.draggable = false;
  img.alt = item.filename || '';
  img.style.display = 'none';
  // Vue zoom : le double-clic sur l'aperçu édité ouvre aussi le plein écran.
  galleryBindZoomImageDblclick(img, item, ctx);
  container.appendChild(img);
  container.appendChild(status);

  var destroyed = false;
  var timer = null;
  var token = 0;
  var retries = 0;
  var urlFromBlob = false;
  // Dernier bouton « Réessayer » posé (calque hors flux) : retiré au destroy.
  var retryEl = null;

  function setStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle('gallery-lightbox-status--error', !!isError);
    status.style.display = '';
  }

  function retryButton() {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gallery-lightbox-retry';
    btn.textContent = '↻ Réessayer';
    btn.title = "Relancer la demande d'aperçu";
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (destroyed) return;
      if (btn.parentNode) btn.parentNode.removeChild(btn);
      retryEl = null;
      retries = 0;
      attempt();
    });
    retryEl = btn;
    return btn;
  }

  function attempt() {
    if (destroyed) return;
    if (timer) { clearTimeout(timer); timer = null; }
    token += 1;
    var myToken = token;
    // PAS d'`onReady()` ici (mutant W4) : la vue n'est déclarée prête que
    // lorsque l'image est RÉELLEMENT chargée (ou sur un échec terminal).
    // Appeler `onReady({})` avant le chargement initialisait la vue sans les
    // dimensions de l'image — mêmes symptômes que le wrapper sans boîte.
    setStatus(retries > 0
      ? ("Rendu de l'édition en cours… (tentative " + retries + ' sur '
         + GALLERY_PREVIEW_MAX_RETRY + ')')
      : "Rendu de l'édition en cours…", false);
    galleryFetchPreview(item).then(function (r) {
      if (destroyed || myToken !== token) {
        if (r && r.fromBlob && r.url) galleryPreviewRevokeUrl(r.url);
        return;
      }
      if (r.state === 'ready') {
        status.style.display = 'none';
        img.style.display = '';
        img.onload = function () {
          if (destroyed) return;
          ctx.onReady({ width: img.naturalWidth, height: img.naturalHeight });
        };
        img.onerror = function () {
          if (destroyed) return;
          img.style.display = 'none';
          setStatus("L'aperçu édité n'a pas pu être affiché.", true);
          ctx.onReady({});
        };
        img.src = r.url;
        urlFromBlob = !!r.fromBlob;
        return;
      }
      if (r.state === 'pending') {
        if (retries < GALLERY_PREVIEW_MAX_RETRY) {
          retries += 1;
          setStatus("Rendu de l'édition en cours… (tentative " + retries + ' sur '
            + GALLERY_PREVIEW_MAX_RETRY + ')', false);
          timer = setTimeout(function () {
            timer = null;
            attempt();
          }, galleryPreviewRetryMs());
          if (timer && typeof timer.unref === 'function') timer.unref();
        } else {
          setStatus('Le rendu prend plus de temps que prévu.', true);
          container.appendChild(retryButton());
          // Échec TERMINAL : la vue est prête (le spinner de la brique tombe,
          // le message reste) — jamais un spinner éternel.
          ctx.onReady({});
        }
        return;
      }
      setStatus(r.error || "Le rendu de l'édition a échoué.", true);
      container.appendChild(retryButton());
      ctx.onReady({});
    });
  }

  attempt();

  return {
    el: img,
    destroy: function () {
      destroyed = true;
      token += 1;
      if (timer) { clearTimeout(timer); timer = null; }
      img.onload = null;
      img.onerror = null;
      img.ondblclick = null;
      if (urlFromBlob && img.src) galleryPreviewRevokeUrl(img.src);
      img.removeAttribute('src');
      if (img.parentNode) img.parentNode.removeChild(img);
      if (status.parentNode) status.parentNode.removeChild(status);
      if (retryEl && retryEl.parentNode) retryEl.parentNode.removeChild(retryEl);
      retryEl = null;
    },
  };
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
  // ÉDITION D'IMAGE (P3) : aperçu édité + panneau plein écran (lecture seule
  // en P3a). Helpers purs, requête /edits et bascule /preview exposés pour les
  // tests headless.
  previewUrl: galleryPreviewUrl,
  imageUrl: galleryImageUrl,
  fetchPreview: galleryFetchPreview,
  editCapability: galleryEditCapability,
  editAvailability: galleryEditAvailability,
  editControlsSummary: galleryEditControlsSummary,
  editControlLabel: galleryEditControlLabel,
  editZoneLabel: galleryEditZoneLabel,
  primeEditCapabilities: galleryPrimeEditCapabilities,
  // OUTIL EXTERNE (miniPaint) : disponibilité du bouton, fenêtre d'édition
  // (window.open + surveillance) avec repli overlay, retour `on_save` et
  // enregistrement de la VERSION ÉDITÉE — tout est exposé pour les tests
  // headless (jsdom).
  toolCapability: galleryToolCapability,
  toolAvailability: galleryToolAvailability,
  primeToolCapabilities: galleryPrimeToolCapabilities,
  minipaintBaseUrl: galleryMinipaintBaseUrl,
  minipaintApi: galleryMinipaintApi,
  openTool: galleryOpenTool,
  closeTool: galleryCloseTool,
  minipaintOnFrameLoad: galleryMinipaintOnFrameLoad,
  minipaintOnSave: galleryMinipaintOnSave,
  minipaintUploadEdition: galleryMinipaintUploadEdition,
  minipaintValidate: galleryMinipaintValidate,
  minipaintExtForType: galleryMinipaintExtForType,
  minipaintSourceUrl: galleryMinipaintSourceUrl,
  minipaintProjectUrl: galleryMinipaintProjectUrl,
  minipaintExportProject: galleryMinipaintExportProject,
  minipaintValidateProject: galleryMinipaintValidateProject,
  minipaintProjectMaxBytes: GALLERY_MINIPAINT_PROJECT_MAX_BYTES,
  minipaintFetchSource: galleryMinipaintFetchSource,
  minipaintSaveHook: galleryMinipaintSaveHook,
  minipaintOpenWindow: galleryMinipaintOpenWindow,
  minipaintWatchTick: galleryMinipaintWatchTick,
  minipaintWatchMs: galleryMinipaintWatchMs,
  minipaintMaxBytes: GALLERY_MINIPAINT_MAX_BYTES,
  minipaintWinName: GALLERY_MINIPAINT_WIN_NAME,
  // RÉINITIALISER LES MODIFICATIONS : disponibilité (jamais de bouton mort) et
  // suppression de l'édition (retour à l'original).
  resetAvailability: galleryResetAvailability,
  resetEdits: galleryResetEdits,
  deleteEdition: galleryDeleteEdition,
  editionStatusLabel: galleryEditionStatusLabel,
  openEditor: galleryOpenEditor,
  closeEditor: galleryCloseEditor,
  editorLoadEdits: galleryEditorLoadEdits,
  renderEditor: galleryRenderEditor,
  editsRequest: galleryEditsRequest,
  editorSave: galleryEditorSave,
  editorRequestDelete: galleryEditorRequestDelete,
  editorDeleteEdits: galleryEditorDeleteEdits,
  editorResetDraft: galleryEditorResetDraft,
  editorPollRender: galleryEditorPollRender,
  editorApplyLivePreview: galleryEditorApplyLivePreview,
  // P3e : aperçu HORS thread principal (Worker) + résolution adaptative.
  editorScheduleLive: galleryEditorScheduleLive,
  editorCancelLive: galleryEditorCancelLive,
  editorRequestLive: galleryEditorRequestLive,
  editorWorkerMessage: galleryEditorOnWorkerMessage,
  editorReleaseWorker: galleryEditorReleaseWorker,
  editorWorkerUsable: galleryEditorWorkerUsable,
  editorLiveCanReduce: galleryEditorLiveCanReduce,
  editorLiveReducedSource: galleryEditorLiveReducedSource,
  editorLiveDisplaySize: galleryEditorLiveDisplaySize,
  editorLiveDoc: galleryEditorLiveDoc,
  editorLiveMasks: galleryEditorLiveMasks,
  editorDownscaleRgba: galleryEditorDownscaleRgba,
  editorApplyLiveResult: galleryEditorApplyLiveResult,
  editorShowLive: galleryEditorShowLive,
  editorSetControlValue: galleryEditorSetControlValue,
  editorDraftValue: galleryEditorDraftValue,
  editorCloneEdits: galleryEditorCloneEdits,
  editorEmptyDraft: galleryEditorEmptyDraft,
  editorSliderDefs: galleryEditorSliderDefs,
  // P-UI2 : rail en accordéon (lignes affichées ≠ brouillon) + pastilles.
  editorAddControl: galleryEditorAddControl,
  editorRemoveControl: galleryEditorRemoveControl,
  editorMoveControl: galleryEditorMoveControl,
  editorActiveTypes: galleryEditorActiveTypes,
  editorControlChips: galleryEditorControlChips,
  editorSaveMessage: galleryEditorSaveMessage,
  editorErrorMessage: galleryEditorErrorMessage,
  applyItemEditState: galleryApplyItemEditState,
  // P3c : masques au pinceau (modèle, dessin pur, encodeur PNG mode L, bornes).
  editorMaskControls: galleryEditorMaskControls,
  editorLogicalFromDoc: galleryEditorLogicalFromDoc,
  editorRenderControlsDoc: galleryEditorRenderControlsDoc,
  editorAddMask: galleryEditorAddMask,
  editorRemoveMask: galleryEditorRemoveMask,
  editorSelectMask: galleryEditorSelectMask,
  editorSetMaskFeather: galleryEditorSetMaskFeather,
  editorMaskPng: galleryEditorMaskPng,
  editorMaskLimitError: galleryEditorMaskLimitError,
  editorMasksPayload: galleryEditorMasksPayload,
  editorMaskPaintAt: galleryEditorMaskPaintAt,
  editorMaskPaintStroke: galleryEditorMaskPaintStroke,
  // P-UI3a : overlay follower du viewport (letterbox, canDrag) + barre flottante.
  editorMaskLayout: galleryEditorMaskLayout,
  editorMaskRelayout: galleryEditorMaskRelayout,
  editorMaskOverlay: galleryEditorMaskOverlay,
  editorMaskOverlayPaint: galleryEditorMaskOverlayPaint,
  editorMaskIsEmpty: galleryEditorMaskIsEmpty,
  editorMaskSyncFollower: galleryEditorMaskSyncFollower,
  editorRenderMaskBar: galleryRenderMaskBar,
  editorCanDrag: galleryEditorCanDrag,
  // P3c : PNG d'un masque SERVEUR relu par le canvas (route dédiée).
  editorMaskUrl: galleryEditorMaskUrl,
  editorDecodeMaskPng: galleryEditorDecodeMaskPng,
  editorLoadServerMask: galleryEditorLoadServerMask,
  maskPaintDot: galleryMaskPaintDot,
  maskPaintLine: galleryMaskPaintLine,
  encodeMaskPng: galleryEncodeMaskPng,
  pngDataUrl: galleryPngDataUrl,
  bytesToBase64: galleryBytesToBase64,
  // EXPORT (format de fichier + qualité) : helpers purs + état/persistance.
  exportUrl: galleryExportUrl,
  exportUrlFor: galleryExportUrlFor,
  exportFilename: galleryExportFilename,
  normalizeExportFormat: galleryNormalizeExportFormat,
  normalizeExportQuality: galleryNormalizeExportQuality,
  exportFormatLabel: galleryExportFormatLabel,
  // Libellé / explication VÉRIDIQUES des boutons « Télécharger » (panneau
  // d'infos, barre de sélection, vue zoom, tuiles) + texte d'aide de la modale
  // (aucune conversion silencieuse).
  downloadLabel: galleryDownloadLabel,
  downloadTitle: galleryDownloadTitle,
  // SAUVEGARDE UNITAIRE : le format se choisit dans la modale (image) ;
  // vidéo/audio partent directement.
  saveItem: gallerySaveItem,
  saveLabel: gallerySaveLabel,
  saveTitle: gallerySaveTitle,
  saveReason: gallerySaveReason,
  saveOpensFormatDialog: gallerySaveOpensFormatDialog,
  downloadActionAvailability: galleryDownloadActionAvailability,
  applyDownloadFormatLabels: galleryApplyDownloadFormatLabels,
  exportHintText: galleryExportHintText,
  exportActionAvailability: galleryExportActionAvailability,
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
  // VUE « AFFICHAGE GRAND » (zoom) : conteneur fourni de la colonne centrale,
  // plein écran (overlay par défaut de la brique), retour arrière, boutons hôte.
  zoomViewEl: galleryZoomViewEl,
  bindZoomControls: galleryZoomBindControls,
  openFullscreen: galleryLightboxOpenFullscreen,
  lightboxBack: galleryLightboxBack,
  openFromGrid: galleryOpenFromGrid,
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
    PREVIEW_RETRY_MS: GALLERY_PREVIEW_RETRY_MS,
    PREVIEW_MAX_RETRY: GALLERY_PREVIEW_MAX_RETRY,
    EDITOR_PREVIEW_DEBOUNCE: GALLERY_EDITOR_PREVIEW_DEBOUNCE,
    EDITOR_PREVIEW_MAX_SIDE: GALLERY_EDITOR_PREVIEW_MAX_SIDE,
    EDITOR_LIVE_FAST_SIDE: GALLERY_EDITOR_LIVE_FAST_SIDE,
    EDITOR_LIVE_FINAL_DEBOUNCE: GALLERY_EDITOR_LIVE_FINAL_DEBOUNCE,
    EDITOR_WORKER_URL: GALLERY_EDITOR_WORKER_URL,
    EDITOR_RENDER_POLL_MS: GALLERY_EDITOR_RENDER_POLL_MS,
    EDITOR_RENDER_POLL_MAX: GALLERY_EDITOR_RENDER_POLL_MAX,
    EDITOR_MASK_FEATHER_MAX: GALLERY_EDITOR_MASK_FEATHER_MAX,
    EDITOR_MASK_SIZE_MIN: GALLERY_EDITOR_MASK_SIZE_MIN,
    EDITOR_MASK_SIZE_MAX: GALLERY_EDITOR_MASK_SIZE_MAX,
    EDITOR_MASK_SIZE_DEFAULT: GALLERY_EDITOR_MASK_SIZE_DEFAULT,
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
