/* remote-library.js — Library + Queue-view logic for the FunLib phone remote.
 *
 * Why a separate file: remote.html's inline script is the latency-critical
 * transport/timeline path; the library browser is a lot of UI that only needs
 * the globals remote.html exposes (sendCommand, rpc, latestState, openSheet,
 * closeSheet, refreshSheet, sheetBack, sheetIsOpen, showToast, formatTime,
 * holdControl, controlHeld, getRemoteView). Plain ES2017 — no ?. / ?? /
 * async-await — so an older Android WebView still runs it.
 *
 * Data flow: REST (/api/videos?nocookie=1&slim=1…, /api/library/facets,
 * /api/videos/:id/favorite) for browsing; WS commands (rpc / sendCommand) for
 * anything the DESKTOP PLAYER executes — the phone never plays media itself.
 */
(function() {
'use strict';

const PAGE_LIMIT = 30;
const PLACEHOLDER_THUMB = '/svg/EroDeck_CodeReady.svg';
const FACETS_MAX_AGE_MS = 60000;
const SEARCH_DEBOUNCE_MS = 300;
const BUILD_TIMEOUT_MS = 60000;
const PLAY_TIMEOUT_MS = 20000;

const SORT_FIELDS = [
  { key: 'dateAdded', label: 'Date added' },
  { key: 'title', label: 'Title' },
  { key: 'datePosted', label: 'Date posted' },
  { key: 'favorites', label: 'Favorites' },
  { key: 'duration', label: 'Duration' },
  { key: 'random', label: 'Random' }
];
// EroScripts category ids as the desktop library shows them.
const CATEGORY_NAMES = {
  0: 'Local', 5: 'Scripts', 11: 'Script Requests', 13: 'Script Collections',
  14: 'Free Scripts', 15: 'Paid Scripts', 21: 'Incomplete', 31: 'Archive'
};
const ALL_AXIS_LABELS = ['Default', 'Surge', 'Sway', 'Twist', 'Roll', 'Pitch', 'Vibe', 'Pump', 'Valve', 'Suck'];
const PREF_TOGGLES = [
  { key: 'dedupe', label: 'Dedupe variants', sub: 'One version per work' },
  { key: 'deprioritize', label: 'Deprioritize recently played', sub: 'Unplayed first, longest-ago next' },
  { key: 'borrow', label: 'Random multi-axis', sub: 'Single-axis items borrow multi-axis scripts' },
  { key: 'blankFill', label: 'Blank-fill', sub: 'Generate motion where L0 is idle' }
];
const PREF_DEFAULTS = {
  dedupe: false, deprioritize: false, borrow: false, blankFill: false,
  videoFilter: 'all', playAllAxis: 'all', axisNames: [], axisNamesMode: 'any'
};
const VIDEO_FILTER_ORDER = ['all', 'videoOnly', 'scriptOnly'];
const VIDEO_FILTER_LABELS = { all: 'All', videoOnly: 'Video only', scriptOnly: 'Script-only' };
const PLAYALL_AXIS_LABELS = { all: 'All', multi: 'Multi-axis', single: 'Single-axis' };

const DEFAULT_VIEW = {
  search: '', sort: 'dateAdded', order: 'desc', seed: 0,
  favorite: false, media: '', axis: '', axisNames: [], axisNamesMode: 'any',
  noscript: false, hasScript: false, category: '', tags: [], tagsNot: [], titleNot: []
};

function $(id) { return document.getElementById(id); }

const ui = {
  search: $('libSearch'), sortBtn: $('libSortBtn'), filterBtn: $('libFilterBtn'),
  filterBadge: $('libFilterBadge'), chips: $('libChips'),
  playResultsBtn: $('libPlayResultsBtn'), shuffleBtn: $('libShuffleBtn'), playAllBtn: $('libPlayAllBtn'),
  resultLine: $('libResultLine'), showing: $('libShowing'),
  grid: $('libGrid'), empty: $('libEmpty'), error: $('libError'), errorText: $('libErrorText'),
  retryBtn: $('libRetryBtn'), loading: $('libLoading'), moreBtn: $('libMoreBtn'), sentinel: $('libSentinel'),
  plList: $('plList'), plEmpty: $('plEmpty'), plNewBtn: $('plNewBtn'), plSub: $('plSub'),
  histList: $('histList'), histEmpty: $('histEmpty'), histClearBtn: $('histClearBtn'), histSub: $('histSub'),
  optVideoFilter: $('optVideoFilter'), optVideoFilterVal: $('optVideoFilterVal'),
  optAxes: $('optAxes'), optAxesVal: $('optAxesVal')
};
if (!ui.grid || !ui.search) return; // markup missing — nothing to bind

// ---- small helpers -----------------------------------------------------------
function formatNum(n) {
  return String(Math.max(0, Math.round(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function toDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return new Date(value < 1e12 ? value * 1000 : value);
  const str = String(value).trim();
  if (/^\d+$/.test(str)) { const num = Number(str); return new Date(num < 1e12 ? num * 1000 : num); }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}
function relTime(value) {
  const d = toDate(value);
  if (!d) return '';
  const s = Math.floor(Math.max(0, Date.now() - d.getTime()) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  const days = Math.floor(h / 24);
  if (days < 30) return days + 'd ago';
  const months = Math.floor(days / 30);
  if (months < 12) return months + 'mo ago';
  return Math.floor(days / 365) + 'y ago';
}
function fmtDate(value) {
  const d = toDate(value);
  if (!d) return '—';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function hasVideo(v) {
  const links = v && v.videoLinks;
  return !!(links && typeof links === 'object' && Object.keys(links).length);
}
function scriptAxes(v) {
  const links = v && v.funscriptLinks;
  return links && typeof links === 'object' ? Object.keys(links) : [];
}
function categoryName(id) {
  const n = CATEGORY_NAMES[id];
  return n ? n : ('Category ' + id);
}
function sameJson(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return a === b; }
}
function newSeed() { return Math.floor(Math.random() * 2147483646) + 1; }
function safeState() { return (typeof latestState !== 'undefined' && latestState) ? latestState : {}; }
function currentView() { return typeof getRemoteView === 'function' ? getRemoteView() : 'player'; }
function toastError(prefix, err) {
  showToast(prefix + ': ' + (err && err.message ? err.message : String(err)));
}
function askText(question, suggested) {
  const answer = window.prompt(question, suggested || '');
  if (answer === null) return null;
  const trimmed = String(answer).trim();
  return trimmed ? trimmed : null;
}

// ---- persisted view state -----------------------------------------------------
function uniq(a) { return a.filter(function(x, i) { return a.indexOf(x) === i; }); }
function sanitizeView(raw) {
  const v = Object.assign({}, DEFAULT_VIEW);
  if (!raw || typeof raw !== 'object') return v;
  v.search = typeof raw.search === 'string' ? raw.search : '';
  v.sort = SORT_FIELDS.some(function(f) { return f.key === raw.sort; }) ? raw.sort : 'dateAdded';
  v.order = raw.order === 'asc' ? 'asc' : 'desc';
  v.seed = Number(raw.seed) > 0 ? Math.floor(Number(raw.seed)) : 0;
  v.favorite = !!raw.favorite;
  v.media = (raw.media === 'video' || raw.media === 'script') ? raw.media : '';
  v.axis = (raw.axis === 'multi' || raw.axis === 'single') ? raw.axis : '';
  v.axisNames = Array.isArray(raw.axisNames)
    ? raw.axisNames.filter(function(x) { return typeof x === 'string'; })
        .map(function(x) { return x.replace(/[^A-Za-z0-9]/g, ''); }).filter(Boolean)
    : [];
  v.axisNamesMode = raw.axisNamesMode === 'all' ? 'all' : 'any';
  v.noscript = !!raw.noscript;
  v.hasScript = !!raw.hasScript && !v.noscript;
  v.category = (raw.category === '' || raw.category == null) ? '' : String(raw.category);
  // tags: every one must be present; tagsNot: none may be. `tag` (a string)
  // is the older single-tag view, folded into tags.
  const strs = function(x) { return Array.isArray(x) ? x.filter(function(s) { return typeof s === 'string' && s; }) : []; };
  v.tags = uniq(strs(raw.tags).concat(typeof raw.tag === 'string' && raw.tag ? [raw.tag] : []));
  v.tagsNot = uniq(strs(raw.tagsNot)).filter(function(t) { return v.tags.indexOf(t) < 0; });
  // titleNot: leave out titles containing any of these words (tags are not always complete)
  v.titleNot = uniq(strs(raw.titleNot).map(function(s) { return s.trim(); }).filter(Boolean));
  return v;
}
function loadView() {
  try {
    const raw = localStorage.getItem('erodeck_remote_lib');
    if (raw) return sanitizeView(JSON.parse(raw));
  } catch (e) {}
  return Object.assign({}, DEFAULT_VIEW);
}
function saveView() {
  try { localStorage.setItem('erodeck_remote_lib', JSON.stringify(view)); } catch (e) {}
}
let view = loadView();
if (view.sort === 'random' && !view.seed) view.seed = newSeed();

// Query object in the server's own parameter vocabulary. Used both for the
// phone's paged fetch and (verbatim, minus page/limit) for the player-side
// `library_build_queue {source:'filtered'}` so both see the same result set.
function queryFromView(v) {
  const q = { search: v.search || '', sort: v.sort, order: v.order };
  if (v.sort === 'random') q.seed = v.seed;
  if (v.favorite) q.favorite = '1';
  if (v.media) q.media = v.media;
  if (v.axis) q.axis = v.axis;
  if (v.axisNames.length) { q.axisNames = v.axisNames.join(','); q.axisNamesMode = v.axisNamesMode; }
  if (v.noscript) q.noscript = '1';
  if (v.hasScript) q.hasScript = '1';
  if (v.category !== '') q.categories = [Number(v.category)];
  if (v.tags.length) q.tags = v.tags.slice();
  if (v.tagsNot.length) q.tagsNot = v.tagsNot.slice();
  if (v.titleNot.length) q.titleNot = v.titleNot.slice();
  return q;
}
function buildParams(v, pageNo, limit) {
  const p = new URLSearchParams();
  p.set('nocookie', '1');
  p.set('slim', '1');
  p.set('page', String(pageNo));
  p.set('limit', String(limit));
  const q = queryFromView(v);
  Object.keys(q).forEach(function(k) {
    const val = q[k];
    if (Array.isArray(val)) val.forEach(function(x) { p.append(k + '[]', String(x)); });
    else if (val !== '' && val != null) p.set(k, String(val));
  });
  return p;
}

// ---- facets -------------------------------------------------------------------
const EMPTY_FACETS = { categories: [], tags: [], counts: { axes: {} } };
let facets = null;
let facetsAt = 0;
let facetsLoading = false;
function normalizeFacets(d) {
  const out = { categories: [], tags: [], counts: {} };
  if (d && typeof d === 'object') {
    out.categories = Array.isArray(d.categories) ? d.categories.filter(function(c) { return c && c.id != null; }) : [];
    out.tags = Array.isArray(d.tags) ? d.tags.filter(function(t) { return t && t.name; }) : [];
    out.counts = d.counts && typeof d.counts === 'object' ? d.counts : {};
  }
  if (!out.counts.axes || typeof out.counts.axes !== 'object') out.counts.axes = {};
  return out;
}
function ensureFacets(force) {
  if (facetsLoading) return;
  if (facets && !force && Date.now() - facetsAt < FACETS_MAX_AGE_MS) return;
  facetsLoading = true;
  fetch('/api/library/facets', { cache: 'no-store' })
    .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(d) { facets = normalizeFacets(d); })
    .catch(function() { if (!facets) facets = EMPTY_FACETS; })
    .then(function() {
      facetsAt = Date.now();
      facetsLoading = false;
      if (sheetIsOpen()) refreshSheet();
      renderOptions();
    });
}
function axisCounts() { return facets && facets.counts && facets.counts.axes ? facets.counts.axes : {}; }
function axisLabelList() {
  const counts = axisCounts();
  const list = ALL_AXIS_LABELS.slice();
  Object.keys(counts).forEach(function(k) { if (list.indexOf(k) < 0) list.push(k); });
  return list;
}

// ---- results / paging ----------------------------------------------------------
let items = [];
let page = 1;
let total = 0;
let pages = 1;
let loading = false;
let reqSeq = 0;         // every fetch bumps this; stale responses are dropped
let listGen = 0;        // bumped when the list is rebuilt from page 1
let lastError = '';
let loadedOnce = false;
let localBusy = false;  // a library_build_queue rpc is in flight from this phone
let sentinelVisible = false;
const cardById = {};    // id -> card node (for favorite / now-playing updates)
let highlightedId = '';

function loadPage(reset) {
  const seq = ++reqSeq;
  if (reset) {
    page = 1;
    items = [];
    total = 0;
    pages = 1;
    listGen++;
    favKey = null; // the new list starts a new baseline
    clearGrid();
  }
  loading = true;
  lastError = '';
  renderFooter();
  renderResultLine();
  const url = '/api/videos?' + buildParams(view, page, PAGE_LIMIT).toString();
  fetch(url, { cache: 'no-store' })
    .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(data) {
      if (seq !== reqSeq) return; // stale
      const rows = Array.isArray(data && data.videos) ? data.videos : [];
      total = Number(data && data.total) || 0;
      pages = Math.max(1, Number(data && data.pages) || 1);
      // Server rows can repeat across pages when the random seed changes
      // mid-scroll; drop ids we already show.
      const fresh = rows.filter(function(v) { return v && v.id != null && !cardById[String(v.id)]; });
      items = items.concat(fresh);
      appendCards(fresh);
      loading = false;
      loadedOnce = true;
      renderResultLine();
      renderFooter();
      renderActionButtons();
      updatePlayingHighlight();
      if (reset && view.favorite) refreshFavorites(true); // take the baseline
      // The observer flag lags layout; measure directly so a page that didn't
      // fill the screen pulls the next one, and a full one doesn't.
      if (sentinelNear()) maybeLoadMore();
    })
    .catch(function(err) {
      if (seq !== reqSeq) return;
      loading = false;
      lastError = err && err.message ? err.message : String(err);
      renderFooter();
      renderResultLine();
      renderActionButtons();
    });
}
function hasMore() { return loadedOnce && page < pages; }
function sentinelNear() {
  const rect = ui.sentinel.getBoundingClientRect();
  return rect.top < (window.innerHeight || document.documentElement.clientHeight || 0) + 600;
}
function maybeLoadMore() {
  if (loading || lastError || !hasMore()) return;
  if (currentView() !== 'library') return;
  page += 1;
  loadPage(false);
}
function applyView(patch) {
  const next = sanitizeView(Object.assign({}, view, patch || {}));
  if (next.sort === 'random' && !next.seed) next.seed = newSeed();
  if (sameJson(next, view)) return;
  view = next;
  saveView();
  renderToolbar();
  loadPage(true);
}

// ---- toolbar / chips / result line ----------------------------------------------
function sortLabel(v) {
  let label = v.sort;
  SORT_FIELDS.forEach(function(f) { if (f.key === v.sort) label = f.label; });
  return label + ' ' + (v.order === 'asc' ? '↑' : '↓');
}
function axesSummary(names, mode) {
  if (!names || !names.length) return 'Any';
  return names.join(' + ') + (names.length > 1 ? (mode === 'all' ? ' (all)' : ' (any)') : '');
}
// Every active filter as {label, patch-to-clear}; drives the chips, the badge
// count, the Filters sheet subtitle and the queue title summary.
function activeFilters(v) {
  const out = [];
  if (v.search) out.push({ key: 'search', label: '“' + v.search + '”', clear: { search: '' } });
  if (v.favorite) out.push({ key: 'favorite', label: '★ Favorites', clear: { favorite: false } });
  if (v.media === 'video') out.push({ key: 'media', label: 'Video only', clear: { media: '' } });
  if (v.media === 'script') out.push({ key: 'media', label: 'Script only', clear: { media: '' } });
  if (v.axis === 'multi') out.push({ key: 'axis', label: 'Multi-axis', clear: { axis: '' } });
  if (v.axis === 'single') out.push({ key: 'axis', label: 'Single-axis', clear: { axis: '' } });
  if (v.axisNames.length) out.push({ key: 'axisNames', label: 'Axes: ' + axesSummary(v.axisNames, v.axisNamesMode), clear: { axisNames: [] } });
  if (v.hasScript) out.push({ key: 'hasScript', label: 'Has script', clear: { hasScript: false } });
  if (v.noscript) out.push({ key: 'noscript', label: 'No script', clear: { noscript: false } });
  if (v.category !== '') out.push({ key: 'category', label: categoryName(v.category), clear: { category: '' } });
  v.tags.forEach(function(t) { out.push({ key: 'tag', label: '#' + t, clear: { tags: v.tags.filter(function(x) { return x !== t; }) } }); });
  v.tagsNot.forEach(function(t) { out.push({ key: 'tagNot', label: '− #' + t, clear: { tagsNot: v.tagsNot.filter(function(x) { return x !== t; }) } }); });
  v.titleNot.forEach(function(t) { out.push({ key: 'titleNot', label: 'Title − ' + t, clear: { titleNot: v.titleNot.filter(function(x) { return x !== t; }) } }); });
  return out;
}
function filterCount(v) { return activeFilters(v).filter(function(f) { return f.key !== 'search'; }).length; }
function filterSummary(v) {
  return activeFilters(v).map(function(f) { return f.label; }).join(', ');
}
function renderToolbar() {
  ui.sortBtn.textContent = 'Sort: ' + sortLabel(view);
  const count = filterCount(view);
  ui.filterBadge.textContent = count ? String(count) : '';
  if (ui.search.value !== view.search && document.activeElement !== ui.search) ui.search.value = view.search;
  renderChips();
}
function renderChips() {
  ui.chips.innerHTML = '';
  const frag = document.createDocumentFragment();
  activeFilters(view).forEach(function(f) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.filter = f.key;
    const label = document.createElement('span');
    label.textContent = f.label;
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = '✕';
    chip.appendChild(label);
    chip.appendChild(x);
    chip.addEventListener('click', function() {
      if (f.key === 'search') ui.search.value = '';
      applyView(f.clear);
    });
    frag.appendChild(chip);
  });
  ui.chips.appendChild(frag);
}
function renderResultLine() {
  if (!loadedOnce && loading) {
    ui.resultLine.textContent = 'Loading library…';
    ui.showing.textContent = '';
    return;
  }
  if (!loadedOnce) {
    ui.resultLine.textContent = lastError ? 'Library unavailable' : 'Library';
    ui.showing.textContent = '';
    return;
  }
  ui.resultLine.textContent = formatNum(total) + ' result' + (total === 1 ? '' : 's') + ' · ' + sortLabel(view);
  ui.showing.textContent = total ? ('Showing ' + formatNum(items.length) + ' of ' + formatNum(total)) : '';
}
function renderFooter() {
  ui.loading.hidden = !loading;
  ui.error.hidden = !lastError;
  if (lastError) ui.errorText.textContent = 'Could not load the library (' + lastError + ').';
  ui.empty.hidden = !(loadedOnce && !loading && !lastError && total === 0);
  ui.moreBtn.hidden = !(loadedOnce && !loading && !lastError && hasMore());
  if (!ui.moreBtn.hidden) ui.moreBtn.textContent = 'Load more (' + formatNum(total - items.length) + ' left)';
}
function renderActionButtons() {
  const busy = localBusy || !!safeState().libraryBusy;
  ui.playResultsBtn.disabled = busy || !loadedOnce || total === 0;
  ui.playResultsBtn.textContent = busy
    ? '⏳ Building queue…'
    : ('▶ Play results' + (loadedOnce ? ' (' + formatNum(total) + ')' : ''));
  ui.shuffleBtn.disabled = busy;
  ui.playAllBtn.disabled = busy;
}

// ---- grid cards ------------------------------------------------------------------
function clearGrid() {
  ui.grid.innerHTML = '';
  Object.keys(cardById).forEach(function(k) { delete cardById[k]; });
  highlightedId = '';
}
function makeOverlay(cls, text) {
  const o = document.createElement('span');
  o.className = 'lib-ov ' + cls;
  o.textContent = text;
  return o;
}
function axesBadge(v) {
  const axes = scriptAxes(v);
  if (!axes.length) return { cls: 'none', text: 'no script' };
  const n = Math.max(Number(v.axisCount) || 0, axes.length);
  return n > 1 ? { cls: 'multi', text: n + '-axis' } : { cls: 'single', text: '1-axis' };
}
function makeCard(v) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'lib-card';
  card.dataset.id = String(v.id);

  const wrap = document.createElement('div');
  wrap.className = 'lib-thumb-wrap';
  const img = document.createElement('img');
  img.className = 'lib-thumb';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.src = v.thumbnailUrl || PLACEHOLDER_THUMB;
  img.addEventListener('error', function() {
    if (img.src.indexOf(PLACEHOLDER_THUMB) >= 0) return;
    img.src = PLACEHOLDER_THUMB;
  });
  wrap.appendChild(img);

  const badge = axesBadge(v);
  wrap.appendChild(makeOverlay('axes ' + badge.cls, badge.text));
  const star = makeOverlay('star', '★');
  star.hidden = !v.isFavorite;
  wrap.appendChild(star);
  if (Number(v.duration) > 0) wrap.appendChild(makeOverlay('dur', formatTime(Number(v.duration) / 1000)));
  if (!hasVideo(v)) wrap.appendChild(makeOverlay('so', 'Script only'));
  card.appendChild(wrap);

  const body = document.createElement('div');
  body.className = 'lib-body';
  const title = document.createElement('div');
  title.className = 'lib-title';
  title.textContent = v.threadName || 'Untitled';
  const sub = document.createElement('div');
  sub.className = 'lib-sub';
  const rel = relTime(v.importDate);
  sub.textContent = rel ? ('Added ' + rel) : '';
  body.appendChild(title);
  body.appendChild(sub);
  card.appendChild(body);

  card.addEventListener('click', function() { openCardSheet(v); });
  return card;
}
function appendCards(rows) {
  const frag = document.createDocumentFragment();
  rows.forEach(function(v) {
    const card = makeCard(v);
    cardById[String(v.id)] = card;
    frag.appendChild(card);
  });
  ui.grid.appendChild(frag);
}
function updateCardFav(v) {
  const card = cardById[String(v.id)];
  if (!card) return;
  const star = card.querySelector('.lib-ov.star');
  if (star) star.hidden = !v.isFavorite;
}
// Favorites change behind the phone's back (desktop player heart, library
// page, another phone). Re-read the id list — a few hundred ids at most —
// and patch the stars; with the Favorites filter on and a different set than
// the list was built from, mark it stale so new ones appear and removed ones
// go once that doesn't throw the scroll position away.
const FAV_SYNC_MIN_MS = 4000;
let favSyncAt = 0;
let favSyncBusy = false;
let favKey = null; // the favorite ids the list was last compared with
function refreshFavorites(force) {
  if (favSyncBusy || !loadedOnce) return;
  if (!force && Date.now() - favSyncAt < FAV_SYNC_MIN_MS) return;
  favSyncAt = Date.now();
  favSyncBusy = true;
  const gen = listGen;
  fetch('/api/library/favorites', { cache: 'no-store' })
    .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(d) {
      const idList = (d && Array.isArray(d.ids) ? d.ids : []).map(String).sort();
      const ids = {};
      idList.forEach(function(id) { ids[id] = true; });
      let changed = false;
      items.forEach(function(v) {
        const on = !!ids[String(v.id)];
        if (on !== !!v.isFavorite) { v.isFavorite = on; updateCardFav(v); changed = true; }
      });
      if (changed && sheetIsOpen()) refreshSheet();
      if (gen !== listGen) return; // rebuilt meanwhile: not its baseline
      const key = idList.join(',');
      const differs = changed || (favKey !== null && key !== favKey);
      favKey = key;
      if (view.favorite && differs) markLibraryStale('Favorites changed');
    })
    .catch(function() {})
    .then(function() { favSyncBusy = false; });
}
document.addEventListener('visibilitychange', function() {
  if (!document.hidden && currentView() === 'library') {
    syncShownLibrary();
  }
});

// The server's folder watcher (or a scan) changed the library: `library`
// frame from remote.html. Reload only when that can't lose the user's place:
// right away if the Library tab shows its top, otherwise once it does again.
// Reopening the tab or the page keeps a scrolled list as it was.
const LIB_TOP_PX = 120;
let libraryStale = false;
let staleText = '';     // what changed, until the user has been told
function reloadStaleLibrary() {
  if (!libraryStale || !loadedOnce) return;
  libraryStale = false;
  staleText = '';
  ensureFacets(true);
  loadPage(true);
}
function libraryAtTop() {
  return !document.hidden && currentView() === 'library' && !sheetIsOpen() && pageScrollY() < LIB_TOP_PX;
}
function tellStale() {
  if (!staleText || document.hidden || currentView() !== 'library') return;
  showToast(staleText + ' (scroll to top)');
  staleText = '';
}
function markLibraryStale(text) {
  libraryStale = true;
  staleText = text;
  if (libraryAtTop()) reloadStaleLibrary(); else tellStale();
}
// The Library tab (or the page on it) was just shown again.
function syncShownLibrary() {
  if (libraryStale && libraryAtTop()) { reloadStaleLibrary(); return; }
  tellStale();
  ensureFacets(false);
  refreshFavorites(false);
}
window.onRemoteLibraryChanged = function(msg) {
  if (!loadedOnce) return; // the first open loads a fresh list anyway
  const n = Number(msg && msg.imported) || 0;
  markLibraryStale(n > 0 ? 'Library updated: ' + n + ' new' : 'Library updated');
};
window.addEventListener('scroll', function() {
  if (libraryStale && libraryAtTop()) reloadStaleLibrary();
}, { passive: true });
function currentPlayingId(state) {
  const idx = state.currentQueueIndex;
  const list = state.queueItems;
  if (!Array.isArray(list) || typeof idx !== 'number' || idx < 0) return '';
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].index === idx) return list[i].id != null ? String(list[i].id) : '';
  }
  const it = list[idx];
  return it && it.id != null ? String(it.id) : '';
}
function updatePlayingHighlight() {
  const id = currentPlayingId(safeState());
  if (highlightedId && cardById[highlightedId]) cardById[highlightedId].classList.remove('is-playing');
  highlightedId = '';
  if (id && cardById[id]) {
    cardById[id].classList.add('is-playing');
    highlightedId = id;
  }
}

// ---- prefs (shared playback flags, mirrored from latestState.prefs) --------------
// setPref sends the new value and holds it locally (holdControl/controlHeld
// with keys pref_<key>) until the player echoes it back, so the UI doesn't
// flicker back to the old value on the next 250 ms state push.
const prefHoldValues = {};
function statePrefs() {
  const s = safeState();
  return s.prefs && typeof s.prefs === 'object' ? s.prefs : null;
}
function serverPref(key) {
  const p = statePrefs();
  if (p && p[key] !== undefined && p[key] !== null) return p[key];
  const s = safeState();
  if (key === 'borrow' && s.borrow !== undefined) return !!s.borrow;
  if (key === 'blankFill' && s.blankFill !== undefined) return !!s.blankFill;
  return PREF_DEFAULTS[key];
}
function prefHeld(key, serverValue) {
  if (!(key in prefHoldValues)) return false;
  if (typeof serverValue === 'boolean') {
    const held = controlHeld('pref_' + key, serverValue ? 1 : 0);
    if (!held) delete prefHoldValues[key];
    return held;
  }
  // Strings / arrays: controlHeld compares numerically, so do our own check
  // against the same timed hold entry.
  const holds = (typeof controlHolds !== 'undefined') ? controlHolds : null;
  const h = holds ? holds.get('pref_' + key) : null;
  if (!h || Date.now() > h.until || sameJson(prefHoldValues[key], serverValue)) {
    if (holds) holds.delete('pref_' + key);
    delete prefHoldValues[key];
    return false;
  }
  return true;
}
function getPref(key) {
  const server = serverPref(key);
  if (prefHeld(key, server)) return prefHoldValues[key];
  return server;
}
function setPref(key, value) {
  prefHoldValues[key] = value;
  holdControl('pref_' + key, typeof value === 'boolean' ? (value ? 1 : 0) : 1);
  sendCommand('set_pref', { key: key, value: value });
  renderOptions();
}
function prefToggleItems() {
  return PREF_TOGGLES.map(function(t) {
    return {
      label: t.label, sub: t.sub, active: !!getPref(t.key), keepOpen: true,
      onClick: function() { setPref(t.key, !getPref(t.key)); }
    };
  });
}
function cycleVideoFilter() {
  const cur = getPref('videoFilter');
  const idx = VIDEO_FILTER_ORDER.indexOf(cur);
  setPref('videoFilter', VIDEO_FILTER_ORDER[(idx + 1) % VIDEO_FILTER_ORDER.length]);
}
function openPrefAxesSheet() {
  openAxesSheet({
    title: 'Axes for shuffle / play-all',
    selected: getPref('axisNames'),
    mode: getPref('axisNamesMode'),
    onChange: function(selected, mode) {
      if (!sameJson(selected, getPref('axisNames'))) setPref('axisNames', selected);
      if (mode !== getPref('axisNamesMode')) setPref('axisNamesMode', mode);
    }
  });
}

// ---- queue building (executed by the desktop player) -----------------------------
function buildQueue(payload, fallbackTitle) {
  if (localBusy || safeState().libraryBusy) { showToast('The player is still building a queue'); return; }
  localBusy = true;
  renderActionButtons();
  rpc('library_build_queue', payload, BUILD_TIMEOUT_MS)
    .then(function(r) {
      const count = r && typeof r.count === 'number' ? r.count : null;
      if (count === 0) showToast('No videos available for this selection');
      else if (count !== null) showToast('Queue: ' + count + ' videos (' + ((r && r.title) || fallbackTitle) + ')');
      else showToast('Queue built');
    })
    .catch(function(err) { toastError('Queue failed', err); })
    .then(function() { localBusy = false; renderActionButtons(); });
}
function filteredTitle() {
  const summary = filterSummary(view);
  return 'Library · ' + sortLabel(view) + (summary ? ' · ' + summary : '');
}
// Shuffle / Play All honour the view's filters (tags, category, search, title
// words…) the way Play results does: the query rides along and the player
// builds from those rows instead of the whole library.
function withViewFilters(payload) {
  if (filterCount(view) || view.search) payload.query = queryFromView(view);
  return payload;
}
function viewFilterNote() {
  const summary = filterSummary(view);
  return summary ? ' · current filters: ' + summary : '';
}
function buildFiltered(shuffle) {
  const title = filteredTitle();
  buildQueue({
    source: 'filtered', shuffle: !!shuffle, requireScript: true, title: title,
    query: queryFromView(view)
  }, title);
}
function playById(id, title, position) {
  rpc('queue_play_video', { id: id, position: position }, PLAY_TIMEOUT_MS)
    .then(function(r) {
      const idx = r && typeof r.index === 'number' ? r.index : -1;
      // Wording mirrors the player's notice (it arrives just before the reply)
      // so showToast's dedupe collapses the pair. The notice prints the queue
      // length: the state frame carrying it precedes the reply, so prefer it
      // whenever it is past the index (an already-queued id keeps its slot).
      const len = safeState().queueLength;
      const shown = (typeof len === 'number' && len > idx) ? len : (idx + 1);
      if (position === 'now') showToast('Playing: ' + title);
      else if (position === 'next') showToast('Queued next: ' + title);
      else showToast('Added to queue' + (idx >= 0 ? ' (' + shown + ')' : ''));
    })
    .catch(function(err) { toastError('Play failed', err); });
}
function playActionItems(id, title) {
  return [
    { icon: '▶', label: 'Play now', onClick: function() { playById(id, title, 'now'); } },
    { icon: '⏭', label: 'Play next', onClick: function() { playById(id, title, 'next'); } },
    { icon: '＋', label: 'Add to queue', onClick: function() { playById(id, title, 'end'); } }
  ];
}

// ---- sheets: sort / filters / axes / category / tag ------------------------------
function openSortSheet() {
  openSheet(function() {
    const itemsList = SORT_FIELDS.map(function(f) {
      return {
        label: f.label, active: view.sort === f.key,
        onClick: function() {
          const patch = { sort: f.key };
          if (f.key === 'random' && !view.seed) patch.seed = newSeed();
          applyView(patch);
        }
      };
    });
    if (view.sort === 'random') {
      itemsList.push({ separator: true });
      itemsList.push({ icon: '🎲', label: 'Reshuffle', sub: 'New random order', keepOpen: true,
        onClick: function() { applyView({ seed: newSeed() }); showToast('Reshuffled'); } });
    }
    return {
      title: 'Sort', subtitle: sortLabel(view), items: itemsList,
      footer: { buttons: [
        { label: 'Ascending ↑', active: view.order === 'asc', keepOpen: true, onClick: function() { applyView({ order: 'asc' }); } },
        { label: 'Descending ↓', active: view.order === 'desc', keepOpen: true, onClick: function() { applyView({ order: 'desc' }); } }
      ] }
    };
  });
}

function openFiltersSheet() {
  ensureFacets(false);
  openSheet(function() {
    const v = view;
    const list = [
      { icon: '★', label: 'Favorites', active: v.favorite, keepOpen: true, onClick: function() { applyView({ favorite: !v.favorite }); } },
      { separator: true },
      { label: 'Video only', sub: 'Has a local video file', active: v.media === 'video', keepOpen: true, onClick: function() { applyView({ media: v.media === 'video' ? '' : 'video' }); } },
      { label: 'Script only', sub: 'No video — script plays alone', active: v.media === 'script', keepOpen: true, onClick: function() { applyView({ media: v.media === 'script' ? '' : 'script' }); } },
      { separator: true },
      { label: 'Multi-axis', active: v.axis === 'multi', keepOpen: true, onClick: function() { applyView({ axis: v.axis === 'multi' ? '' : 'multi' }); } },
      { label: 'Single-axis', active: v.axis === 'single', keepOpen: true, onClick: function() { applyView({ axis: v.axis === 'single' ? '' : 'single' }); } },
      { separator: true },
      { label: 'Has script', active: v.hasScript, keepOpen: true, onClick: function() { applyView({ hasScript: !v.hasScript, noscript: false }); } },
      { label: 'No script', active: v.noscript, keepOpen: true, onClick: function() { applyView({ noscript: !v.noscript, hasScript: false }); } },
      { separator: true },
      { icon: '⇶', label: 'Axes…', sub: axesSummary(v.axisNames, v.axisNamesMode), active: v.axisNames.length > 0,
        onClick: function() {
          openAxesSheet({
            title: 'Contains axes', selected: v.axisNames, mode: v.axisNamesMode,
            onChange: function(selected, mode) { applyView({ axisNames: selected, axisNamesMode: mode }); }
          });
        } }
    ];
    if (facets && facets.categories.length > 1) {
      list.push({ icon: '▤', label: 'Category', sub: v.category !== '' ? categoryName(v.category) : 'Any', active: v.category !== '', onClick: openCategorySheet });
    }
    if (facets && facets.tags.length) {
      list.push({ icon: '#', label: 'Tags', sub: tagsSummary(v), active: !!(v.tags.length || v.tagsNot.length), onClick: openTagSheet });
    }
    list.push({ icon: 'T', label: 'Title must not contain…', sub: v.titleNot.length ? v.titleNot.join(', ') : 'Any', active: v.titleNot.length > 0, keepOpen: true,
      onClick: function() {
        const answer = window.prompt('Leave out titles containing (comma-separated), e.g. HMV, PMV:', v.titleNot.join(', '));
        if (answer === null) return;
        applyView({ titleNot: answer.split(/[,，]/).map(function(s) { return s.trim(); }).filter(Boolean) });
      } });
    const count = filterCount(v);
    return {
      title: 'Filters', subtitle: count ? (count + ' active · ' + formatNum(total) + ' results') : 'No filters · ' + formatNum(total) + ' results',
      items: list,
      footer: { buttons: [
        { label: 'Clear filters', disabled: count === 0, keepOpen: true, onClick: function() {
          applyView({ favorite: false, media: '', axis: '', axisNames: [], noscript: false, hasScript: false, category: '', tags: [], tagsNot: [], titleNot: [] });
        } },
        { label: 'Done', onClick: function() { closeSheet(); } }
      ] }
    };
  });
}

// Shared axes picker. `opts.onChange(selected, mode)` fires on every change
// (filters reload the grid; prefs send set_pref).
function openAxesSheet(opts) {
  let selected = (opts.selected || []).slice();
  let mode = opts.mode === 'all' ? 'all' : 'any';
  function emit() { opts.onChange(selected.slice(), mode); }
  openSheet(function() {
    const counts = axisCounts();
    const list = axisLabelList().map(function(name) {
      const n = counts[name];
      return {
        label: name, sub: (n != null ? formatNum(n) + ' scripts' : ''), active: selected.indexOf(name) >= 0, keepOpen: true,
        onClick: function() {
          const i = selected.indexOf(name);
          if (i >= 0) selected.splice(i, 1); else selected.push(name);
          emit();
        }
      };
    });
    return {
      title: opts.title || 'Axes', subtitle: axesSummary(selected, mode), items: list,
      footer: { buttons: [
        { label: 'Match ANY', active: mode === 'any', keepOpen: true, onClick: function() { mode = 'any'; emit(); } },
        { label: 'Match ALL', active: mode === 'all', keepOpen: true, onClick: function() { mode = 'all'; emit(); } },
        { label: 'Clear', disabled: !selected.length, keepOpen: true, onClick: function() { selected = []; emit(); } },
        { label: 'Done', onClick: function() { sheetBack(); } }
      ] }
    };
  });
}

function openCategorySheet() {
  openSheet(function() {
    const list = [{ label: 'Any category', active: view.category === '', keepOpen: true, onClick: function() { applyView({ category: '' }); sheetBack(); } }];
    (facets ? facets.categories : []).forEach(function(c) {
      list.push({
        label: categoryName(c.id), sub: formatNum(c.count) + ' items', active: String(c.id) === view.category, keepOpen: true,
        onClick: function() { applyView({ category: String(c.id) }); sheetBack(); }
      });
    });
    return { title: 'Category', items: list };
  });
}

// '' | 'in' (must have) | 'out' (must not have) for one tag in the current view.
function tagState(name) {
  if (view.tags.indexOf(name) >= 0) return 'in';
  if (view.tagsNot.indexOf(name) >= 0) return 'out';
  return '';
}
function tagsSummary(v) {
  const parts = v.tags.map(function(t) { return '+' + t; }).concat(v.tagsNot.map(function(t) { return '−' + t; }));
  return parts.length ? parts.join(' ') : 'Any';
}
// A tap cycles must have → must not have → off.
function cycleTag(name) {
  const st = tagState(name);
  const tags = view.tags.filter(function(t) { return t !== name; });
  const not = view.tagsNot.filter(function(t) { return t !== name; });
  if (st === '') tags.push(name); else if (st === 'in') not.push(name);
  applyView({ tags: tags, tagsNot: not });
}
function openTagSheet() {
  openSheet(function() {
    const all = facets ? facets.tags : [];
    const picked = all.filter(function(t) { return tagState(t.name) !== ''; });
    const rest = all.filter(function(t) { return tagState(t.name) === ''; });
    const list = [
      { static: true, label: 'Tap a tag: ✓ must have → ✕ must not have → off', sub: 'Every ✓ tag has to match; anything carrying a ✕ tag is left out.' },
      { label: 'Clear tags', disabled: !picked.length, keepOpen: true, onClick: function() { applyView({ tags: [], tagsNot: [] }); } },
      { separator: true }
    ];
    picked.concat(rest).forEach(function(t) {
      const st = tagState(t.name);
      const item = {
        icon: st === 'in' ? '✓' : (st === 'out' ? '✕' : '#'),
        label: t.name,
        sub: formatNum(t.count) + (st === 'in' ? ' · must have' : (st === 'out' ? ' · must not have' : '')),
        active: st === 'in', keepOpen: true,
        onClick: function() { cycleTag(t.name); }
      };
      if (st === 'out') item.trailing = { label: '−', onClick: function() { cycleTag(t.name); } };
      list.push(item);
    });
    return {
      title: 'Tags', subtitle: tagsSummary(view) + ' · ' + all.length + ' tags', items: list,
      footer: { buttons: [{ label: 'Done', onClick: function() { sheetBack(); } }] }
    };
  });
}

// ---- sheets: play results / shuffle / play all -----------------------------------
function openPlayResultsSheet() {
  openSheet(function() {
    const busy = localBusy || !!safeState().libraryBusy;
    const summary = filterSummary(view);
    const list = [
      { icon: '▶', label: 'Play in this order', sub: sortLabel(view), disabled: busy, onClick: function() { buildFiltered(false); } },
      { icon: '🔀', label: 'Shuffle these', disabled: busy, onClick: function() { buildFiltered(true); } },
      { separator: true }
    ].concat(prefToggleItems());
    return {
      title: 'Play results', subtitle: summary || 'Whole library · ' + sortLabel(view), items: list,
      footer: formatNum(total) + ' item' + (total === 1 ? '' : 's') + ' · requires script (items without one are skipped)'
    };
  });
}

function openShuffleSheet() {
  openSheet(function() {
    const busy = localBusy || !!safeState().libraryBusy;
    const counts = facets && facets.counts ? facets.counts : {};
    function modeItem(mode, label, count) {
      return {
        icon: '🔀', label: label, sub: count != null ? formatNum(count) + ' with script' : '', disabled: busy,
        onClick: function() { buildQueue(withViewFilters({ source: 'shuffle', mode: mode }), 'Shuffle ' + label.replace('Shuffle ', '')); }
      };
    }
    const list = [
      modeItem('all', 'Shuffle All', counts.withScript),
      modeItem('multi', 'Multi-axis', counts.multiAxis),
      modeItem('single', 'Single-axis', counts.singleAxis),
      { separator: true }
    ].concat(prefToggleItems(), [
      { label: 'Video filter', sub: VIDEO_FILTER_LABELS[getPref('videoFilter')] || 'All', keepOpen: true, onClick: cycleVideoFilter },
      { label: 'Axes', sub: axesSummary(getPref('axisNames'), getPref('axisNamesMode')), active: (getPref('axisNames') || []).length > 0, onClick: openPrefAxesSheet }
    ]);
    return { title: 'Shuffle', subtitle: 'Builds a shuffled queue on the desktop player' + viewFilterNote(), items: list };
  });
}

function openPlayAllSheet() {
  openSheet(function() {
    const busy = localBusy || !!safeState().libraryBusy;
    const axis = getPref('playAllAxis');
    const list = [
      { icon: '▶', label: 'By date added', sub: 'Newest first', disabled: busy, onClick: function() { buildQueue(withViewFilters({ source: 'playall', sortKey: 'dateAdded' }), 'Play All · by date added'); } },
      { icon: '▶', label: 'By name', sub: 'A → Z', disabled: busy, onClick: function() { buildQueue(withViewFilters({ source: 'playall', sortKey: 'name' }), 'Play All · by name'); } },
      { separator: true },
      { label: 'All axes', active: axis === 'all', keepOpen: true, onClick: function() { setPref('playAllAxis', 'all'); } },
      { label: 'Multi-axis only', active: axis === 'multi', keepOpen: true, onClick: function() { setPref('playAllAxis', 'multi'); } },
      { label: 'Single-axis only', active: axis === 'single', keepOpen: true, onClick: function() { setPref('playAllAxis', 'single'); } },
      { separator: true }
    ].concat(prefToggleItems());
    return { title: 'Play All', subtitle: (filterCount(view) || view.search ? 'Filtered library, in order' : 'Whole library, in order') + viewFilterNote(), items: list };
  });
}

// ---- sheets: card actions / playlist add / details -------------------------------
function cardSubtitle(v) {
  const axes = scriptAxes(v);
  const parts = [];
  parts.push(axes.length ? (axes.length + '-axis: ' + axes.join(', ')) : 'No script');
  if (Number(v.duration) > 0) parts.push(formatTime(Number(v.duration) / 1000));
  if (!hasVideo(v)) parts.push('Script only');
  return parts.join(' · ');
}
function openCardSheet(v) {
  openSheet(function() {
    const fav = !!v.isFavorite;
    const list = playActionItems(v.id, v.threadName || 'Untitled').concat([
      { icon: fav ? '★' : '☆', label: fav ? 'Unfavorite' : 'Favorite', keepOpen: true, onClick: function() { toggleFavorite(v); } },
      { icon: '♪', label: 'Add to playlist…', onClick: function() { openAddToPlaylistSheet(v); } },
      { icon: 'ℹ', label: 'Details', onClick: function() { openDetailsSheet(v); } }
    ]);
    return { title: v.threadName || 'Untitled', subtitle: cardSubtitle(v), items: list };
  });
}
function toggleFavorite(v) {
  const before = !!v.isFavorite;
  v.isFavorite = !before;   // optimistic
  updateCardFav(v);
  fetch('/api/videos/' + encodeURIComponent(v.id) + '/favorite', { method: 'POST' })
    .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(d) {
      v.isFavorite = !!(d && d.isFavorite);
      updateCardFav(v);
      if (sheetIsOpen()) refreshSheet();
      showToast(v.isFavorite ? 'Added to favorites' : 'Removed from favorites');
      // the desktop player's heart (and our status card) show its own copy
      if (String(v.id) === lastPlayingId && typeof sendCommand === 'function') sendCommand('refresh_favorite');
    })
    .catch(function(err) {
      v.isFavorite = before;
      updateCardFav(v);
      if (sheetIsOpen()) refreshSheet();
      toastError('Favorite failed', err);
    });
}
function playlistList() {
  const s = safeState();
  return Array.isArray(s.playlists) ? s.playlists : [];
}
function addToPlaylist(pl, v) {
  rpc('playlist_add', { playlistId: pl.id, videoId: v.id })
    .then(function(r) {
      if (r && r.duplicate) showToast('Already in "' + pl.name + '"');
      else showToast('Added to "' + pl.name + '"' + (r && typeof r.count === 'number' ? ' (' + r.count + ')' : ''));
    })
    .catch(function(err) { toastError('Add failed', err); });
}
function openAddToPlaylistSheet(v) {
  openSheet(function() {
    const list = playlistList().map(function(pl) {
      return { icon: '♪', label: pl.name || 'Untitled', sub: (Number(pl.count) || 0) + ' items', onClick: function() { addToPlaylist(pl, v); } };
    });
    list.push({ icon: '＋', label: 'New playlist…', onClick: function() {
      const name = askText('New playlist name:', '');
      if (!name) return;
      rpc('playlist_create', { name: name })
        .then(function(r) { return addToPlaylist({ id: r && r.id, name: name }, v); })
        .catch(function(err) { toastError('Create failed', err); });
    } });
    return { title: 'Add to playlist', subtitle: v.threadName || '', items: list };
  });
}
function openDetailsSheet(v) {
  const axes = scriptAxes(v);
  const tags = Array.isArray(v.threadTags) ? v.threadTags : [];
  const rows = [
    { static: true, label: 'Axes', sub: axes.length ? axes.join(', ') : 'No script' },
    { static: true, label: 'Duration', sub: Number(v.duration) > 0 ? formatTime(Number(v.duration) / 1000) : 'Unknown' },
    { static: true, label: 'Added', sub: fmtDate(v.importDate) + (relTime(v.importDate) ? ' (' + relTime(v.importDate) + ')' : '') },
    { static: true, label: 'Posted', sub: fmtDate(v.threadPostDate) },
    { static: true, label: 'Category', sub: v.threadCategory != null ? categoryName(v.threadCategory) : '—' },
    { static: true, label: 'Tags', sub: tags.length ? tags.join(', ') : '—' },
    { static: true, label: 'Media', sub: hasVideo(v) ? (axes.length ? 'Video + script' : 'Video (no script)') : 'Script only' },
    { static: true, label: 'Favorite', sub: v.isFavorite ? 'Yes' : 'No' }
  ];
  openSheet({
    title: v.threadName || 'Untitled', items: rows,
    footer: { buttons: [
      { label: '▶ Play now', onClick: function() { playById(v.id, v.threadName || 'Untitled', 'now'); } },
      { label: '＋ Add to queue', onClick: function() { playById(v.id, v.threadName || 'Untitled', 'end'); } }
    ] }
  });
}

// ---- Queue view: playlists ------------------------------------------------------
function renderPlaylists() {
  const list = playlistList();
  ui.plList.innerHTML = '';
  ui.plEmpty.hidden = list.length > 0;
  ui.plList.hidden = list.length === 0;
  if (ui.plSub) ui.plSub.textContent = list.length ? (list.length + ' playlist' + (list.length === 1 ? '' : 's') + ' · tap one for actions') : 'Saved on the desktop player.';
  const frag = document.createDocumentFragment();
  list.forEach(function(pl) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pl-row';
    const main = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'pl-name';
    name.textContent = pl.name || 'Untitled';
    main.appendChild(name);
    const count = document.createElement('span');
    count.className = 'pl-count';
    count.textContent = (Number(pl.count) || 0) + ' items';
    row.appendChild(main);
    row.appendChild(count);
    row.addEventListener('click', function() { openPlaylistSheet(pl); });
    frag.appendChild(row);
  });
  ui.plList.appendChild(frag);
}
function openPlaylistSheet(pl) {
  openSheet(function() {
    const live = playlistList().filter(function(p) { return p.id === pl.id; })[0] || pl;
    const empty = !(Number(live.count) > 0);
    return {
      title: live.name || 'Untitled', subtitle: (Number(live.count) || 0) + ' items',
      items: [
        { icon: '▶', label: 'Play', disabled: empty, onClick: function() { playPlaylist(live, false); } },
        { icon: '🔀', label: 'Play shuffled', disabled: empty, onClick: function() { playPlaylist(live, true); } },
        { icon: '☰', label: 'View items', disabled: empty, onClick: function() { openPlaylistItemsSheet(live); } },
        { separator: true },
        { icon: '✎', label: 'Rename', onClick: function() {
          const name = askText('Rename playlist:', live.name || '');
          if (!name || name === live.name) return;
          rpc('playlist_rename', { id: live.id, name: name })
            .then(function() { showToast('Renamed to "' + name + '"'); })
            .catch(function(err) { toastError('Rename failed', err); });
        } },
        { icon: '🗑', label: 'Delete', onClick: function() {
          if (!window.confirm('Delete playlist "' + (live.name || 'Untitled') + '"?')) return;
          rpc('playlist_delete', { id: live.id })
            .then(function() { showToast('Deleted playlist "' + (live.name || '') + '"'); })
            .catch(function(err) { toastError('Delete failed', err); });
        } }
      ]
    };
  });
}
function playPlaylist(pl, shuffle) {
  rpc('playlist_play', { id: pl.id, shuffle: !!shuffle }, PLAY_TIMEOUT_MS)
    .then(function(r) {
      // Same text as the player's notice so the two toasts collapse into one.
      const count = r && typeof r.count === 'number' ? r.count : null;
      const title = (r && r.title) || pl.name || 'Playlist';
      showToast(count !== null
        ? 'Queue: ' + count + ' videos (' + title + (shuffle ? ', shuffled' : '') + ')'
        : (shuffle ? 'Shuffling ' : 'Playing ') + '"' + title + '"');
    })
    .catch(function(err) { toastError('Play failed', err); });
}
function openPlaylistItemsSheet(pl) {
  let rows = null;
  let error = '';
  function load() {
    rpc('playlist_items', { id: pl.id })
      .then(function(r) { rows = Array.isArray(r && r.items) ? r.items : []; })
      .catch(function(err) {
        error = err && err.message ? err.message : String(err);
        if (!sheetIsOpen()) toastError('Could not load items', err);
      })
      .then(function() { if (sheetIsOpen()) refreshSheet(); });
  }
  load();
  openSheet(function() {
    let list;
    if (error) list = [{ static: true, label: 'Could not load items', sub: error }];
    else if (!rows) list = [{ static: true, label: 'Loading…' }];
    else if (!rows.length) list = [{ static: true, label: 'This playlist is empty' }];
    else list = rows.map(function(it) {
      return {
        label: it.title || 'Untitled', sub: '#' + (it.index + 1) + (it.scriptOnly ? ' · Script only' : ''),
        onClick: function() { openIdActionsSheet({ id: it.id, title: it.title }); },
        trailing: { label: '✕', keepOpen: true, onClick: function() {
          rpc('playlist_remove_item', { id: pl.id, index: it.index })
            .then(function() { rows = null; load(); })
            .catch(function(err) { toastError('Remove failed', err); });
        } }
      };
    });
    return { title: pl.name || 'Untitled', subtitle: rows ? (rows.length + ' items') : '', items: list };
  });
}

// ---- Queue view: history ---------------------------------------------------------
function historyList() {
  const s = safeState();
  return Array.isArray(s.history) ? s.history : [];
}
function renderHistory() {
  const list = historyList();
  ui.histList.innerHTML = '';
  ui.histEmpty.hidden = list.length > 0;
  ui.histList.hidden = list.length === 0;
  ui.histClearBtn.disabled = list.length === 0;
  const frag = document.createDocumentFragment();
  list.forEach(function(entry) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'hist-row';
    const img = document.createElement('img');
    img.className = 'hist-thumb';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = entry.thumbnailUrl || PLACEHOLDER_THUMB;
    img.addEventListener('error', function() {
      if (img.src.indexOf(PLACEHOLDER_THUMB) < 0) img.src = PLACEHOLDER_THUMB;
    });
    const main = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'hist-name';
    name.textContent = entry.title || 'Untitled';
    const sub = document.createElement('div');
    sub.className = 'hist-sub';
    sub.textContent = relTime(entry.timestamp) || '';
    main.appendChild(name);
    main.appendChild(sub);
    row.appendChild(img);
    row.appendChild(main);
    row.addEventListener('click', function() { openIdActionsSheet(entry); });
    frag.appendChild(row);
  });
  ui.histList.appendChild(frag);
}
function openIdActionsSheet(entry) {
  const title = entry.title || 'Untitled';
  openSheet({ title: title, items: playActionItems(entry.id, title) });
}

// ---- Queue view: playback options card ------------------------------------------
function renderOptions() {
  Array.prototype.forEach.call(document.querySelectorAll('[data-pref]'), function(btn) {
    const on = !!getPref(btn.dataset.pref);
    btn.classList.toggle('is-on', on);
  });
  ui.optVideoFilterVal.textContent = VIDEO_FILTER_LABELS[getPref('videoFilter')] || 'All';
  const axis = getPref('playAllAxis');
  Array.prototype.forEach.call(document.querySelectorAll('[data-playall-axis]'), function(btn) {
    btn.classList.toggle('is-on', btn.dataset.playallAxis === axis);
  });
  ui.optAxesVal.textContent = axesSummary(getPref('axisNames'), getPref('axisNamesMode'));
}

// ---- state sync from remote.html --------------------------------------------------
let lastPrefsJson = '';
let lastPlaylistsRef;
let lastHistoryRef;
let lastPlayingId = '';
let lastBusy = false;
let lastFavPid = null;
let lastFavOn = false;
window.onRemoteState = function(state) {
  const s = state || {};
  const prefsJson = JSON.stringify(s.prefs || null) + (s.borrow ? '1' : '0') + (s.blankFill ? '1' : '0');
  if (prefsJson !== lastPrefsJson) {
    lastPrefsJson = prefsJson;
    renderOptions();
    if (sheetIsOpen()) refreshSheet();
  }
  if (s.playlists !== lastPlaylistsRef) {
    lastPlaylistsRef = s.playlists;
    renderPlaylists();
    if (sheetIsOpen()) refreshSheet();
  }
  if (s.history !== lastHistoryRef) {
    lastHistoryRef = s.history;
    renderHistory();
  }
  const pid = currentPlayingId(s);
  if (pid !== lastPlayingId) {
    lastPlayingId = pid;
    updatePlayingHighlight();
  }
  // Same item, heart flipped on the desktop → our cards are stale.
  const favOn = !!s.isFavorite;
  if (lastFavPid !== null && pid === lastFavPid && favOn !== lastFavOn) refreshFavorites(true);
  lastFavPid = pid;
  lastFavOn = favOn;
  const busy = !!s.libraryBusy;
  if (busy !== lastBusy) {
    lastBusy = busy;
    renderActionButtons();
    if (sheetIsOpen()) refreshSheet();
  }
};
window.onRemoteViewChange = function(name) {
  if (name !== 'library') return;
  syncShownLibrary();
  if (!loadedOnce && !loading) loadPage(true);
  else if (sentinelNear()) maybeLoadMore();
};

// ---- bindings ---------------------------------------------------------------------
let searchTimer = null;
function commitSearch() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  applyView({ search: ui.search.value.trim() });
}
ui.search.addEventListener('input', function() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(commitSearch, SEARCH_DEBOUNCE_MS);
});
ui.search.addEventListener('keydown', function(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    commitSearch();
    ui.search.blur();
  }
});
ui.search.addEventListener('search', commitSearch); // the native ✕ clear button
ui.sortBtn.addEventListener('click', openSortSheet);
ui.filterBtn.addEventListener('click', openFiltersSheet);
ui.playResultsBtn.addEventListener('click', openPlayResultsSheet);
ui.shuffleBtn.addEventListener('click', openShuffleSheet);
ui.playAllBtn.addEventListener('click', openPlayAllSheet);
ui.retryBtn.addEventListener('click', function() { loadPage(page === 1 || !items.length); });
ui.moreBtn.addEventListener('click', maybeLoadMore);

ui.plNewBtn.addEventListener('click', function() {
  const name = askText('New playlist name:', '');
  if (!name) return;
  rpc('playlist_create', { name: name })
    .then(function() { showToast('Created playlist "' + name + '"'); })
    .catch(function(err) { toastError('Create failed', err); });
});
ui.histClearBtn.addEventListener('click', function() {
  if (!window.confirm('Clear the play history on the player?')) return;
  rpc('history_clear', {})
    .then(function() { showToast('History cleared'); })
    .catch(function(err) { toastError('Clear failed', err); });
});
Array.prototype.forEach.call(document.querySelectorAll('[data-pref]'), function(btn) {
  btn.addEventListener('click', function() {
    const key = btn.dataset.pref;
    setPref(key, !getPref(key));
  });
});
ui.optVideoFilter.addEventListener('click', cycleVideoFilter);
Array.prototype.forEach.call(document.querySelectorAll('[data-playall-axis]'), function(btn) {
  btn.addEventListener('click', function() { setPref('playAllAxis', btn.dataset.playallAxis); });
});
ui.optAxes.addEventListener('click', openPrefAxesSheet);

if (typeof IntersectionObserver === 'function') {
  const io = new IntersectionObserver(function(entries) {
    sentinelVisible = entries.some(function(e) { return e.isIntersecting; });
    if (sentinelVisible) maybeLoadMore();
  }, { rootMargin: '600px 0px' });
  io.observe(ui.sentinel);
} else {
  ui.moreBtn.hidden = false;
}

// ---- init -------------------------------------------------------------------------
renderToolbar();
renderResultLine();
renderFooter();
renderActionButtons();
renderOptions();
renderPlaylists();
renderHistory();
ensureFacets(false);
if (currentView() === 'library') loadPage(true);
})();
