/**
 * FunLib Main Page Injection Script
 * - Redirects Play button (window.open) to /player/
 * - Integrates controls into left sidebar
 * - Renders funscript heatmap strips on video cards
 * - Adds queue buttons on cards
 */
(function() {
  'use strict';
  console.log('[FunLib inject.js] loaded');

  // ===== 1. PLAY BUTTON REDIRECT =====
  var VIDEO_EXTS = ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.wmv', '.wav', '.mp3'];
  var lastIveData = null;

  document.addEventListener('ive:events:save_script', function(e) {
    if (e.detail) {
      lastIveData = e.detail;
      console.log('[FunLib inject.js] captured IVE script data:', e.detail.scriptUrl);
    }
  });

  function isLocalVideoUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      var parsed = new URL(url, window.location.origin);
      if (parsed.origin !== window.location.origin) return false;
      var lower = decodeURIComponent(parsed.pathname).toLowerCase();
      return parsed.pathname.startsWith('/media/') && VIDEO_EXTS.some(function(ext) { return lower.endsWith(ext); });
    } catch(e) {
      return false;
    }
  }

  var _origOpen = window.open;
  window.open = function(url, target) {
    console.log('[FunLib inject.js] window.open intercepted:', url);
    if (isLocalVideoUrl(url)) {
      var playerUrl = '/player/?video=' + encodeURIComponent(url);
      if (lastIveData && lastIveData.scriptUrl) {
        playerUrl += '&script=' + encodeURIComponent(lastIveData.scriptUrl);
      }
      lastIveData = null;
      console.log('[FunLib inject.js] redirecting to player:', playerUrl);
      return _origOpen.call(window, playerUrl, target);
    }
    // Intercept empty/falsy URLs (script-only entries) — detect video ID from current page
    if (!url || url === '' || url === 'about:blank') {
      var pageMatch = window.location.pathname.match(/\/videos\/([^/]+)/);
      if (pageMatch) {
        var videoId = decodeURIComponent(pageMatch[1]);
        var vData = videoDataById[videoId];
        if (vData) {
          var vLinks = vData.videoLinks || {};
          var hasVideo = !!(vLinks.Local || vLinks[Object.keys(vLinks)[0]]);
          var fLinks = vData.funscriptLinks || {};
          if (!hasVideo && Object.keys(fLinks).length > 0) {
            console.log('[FunLib inject.js] script-only play, redirecting to player id:', videoId);
            return _origOpen.call(window, '/player/?id=' + encodeURIComponent(videoId), target);
          }
        }
      }
    }
    return _origOpen.apply(window, arguments);
  };

  // ===== 2. DEVICE PAIRING STATE =====
  var hasSerial = ('serial' in navigator);
  var paired = false;
  var pairedInfo = null;

  function initDeviceCheck() {
    if (hasSerial) {
      navigator.serial.getPorts().then(function(ports) {
        if (ports.length > 0) {
          paired = true;
          try { pairedInfo = ports[0].getInfo(); } catch(e) {}
          updateSidebarDeviceStatus();
        }
      });
    }
  }

  function updateSidebarDeviceStatus() {
    var dot = document.getElementById('ed-device-dot');
    var label = document.getElementById('ed-device-label');
    if (!dot || !label) return;
    if (paired) {
      dot.style.background = '#22c55e';
      label.textContent = 'Paired';
      label.style.color = '#22c55e';
    } else {
      dot.style.background = '#ef4444';
      label.textContent = 'Not paired';
      label.style.color = '#a1a1aa';
    }
  }

  async function doPairDevice() {
    if (!hasSerial) { showToast('Web Serial not available'); return; }
    try {
      var port = await navigator.serial.requestPort();
      pairedInfo = port.getInfo();
      paired = true;
      updateSidebarDeviceStatus();
      showToast('Device paired');
    } catch(e) {
      if (e.name !== 'NotFoundError') console.warn('Pair error:', e);
    }
  }

  async function doUnpairDevice() {
    if (!hasSerial) return;
    try {
      var ports = await navigator.serial.getPorts();
      for (var i = 0; i < ports.length; i++) {
        try { await ports[i].forget(); } catch(e) {}
      }
    } catch(e) {}
    paired = false;
    pairedInfo = null;
    updateSidebarDeviceStatus();
    showToast('Device unpaired');
  }

  // ===== 3. FUNSCRIPT HEATMAP ON CARDS =====
  var videoDataMap = {};
  var filenameMap = {};
  var funscriptCache = {};
  var FUNSCRIPT_CACHE_MAX = 200;
  var processedCards = new WeakSet();
  var videoDataById = {};
  var allVideosList = [];
  var videoDurationMap = {};
  var currentSort = localStorage.getItem('erodeck_sort') || 'dateAdded';
  var sortDescending = localStorage.getItem('erodeck_sort_desc') !== 'false';
  var noScriptFilterActive = localStorage.getItem('erodeck_noscript') === '1';
  var currentPage = 1;
  var itemsPerPage = 0;
  var sortedVideos = [];
  var customGridActive = false;

  // Set sort cookies immediately so server reads them for /api/videos requests
  // (inject.js runs in <head> before React scripts, so cookies are set before any fetch)
  document.cookie = 'erodeck_sort=' + encodeURIComponent(currentSort) + ';path=/';
  document.cookie = 'erodeck_order=' + (sortDescending ? 'desc' : 'asc') + ';path=/';
  if (currentSort === 'random') {
    var _seed = localStorage.getItem('erodeck_random_seed');
    if (!_seed) {
      _seed = String(Math.floor(Math.random() * 999999) + 1);
      localStorage.setItem('erodeck_random_seed', _seed);
    }
    document.cookie = 'erodeck_random_seed=' + _seed + ';path=/';
  }
  document.cookie = 'erodeck_noscript=' + (noScriptFilterActive ? '1' : '0') + ';path=/';

  var axisFilter = localStorage.getItem('erodeck_axis_filter') || '';
  document.cookie = 'erodeck_axis_filter=' + encodeURIComponent(axisFilter) + ';path=/';

  // Per-axis ("which axes does the script contain") filter. Canonical labels as
  // used in funscriptLinks keys. axisNamesFilter is an array; axisNamesMode is
  // 'any' (has at least one) or 'all' (has every one). Persisted to localStorage
  // and mirrored to cookies so server.js can apply it to /api/videos queries.
  // Keep this list in sync with axisLabelFromSuffix() in server.js.
  var ALL_AXIS_LABELS = ['Default', 'Surge', 'Sway', 'Twist', 'Roll', 'Pitch', 'Vibe', 'Pump', 'Valve', 'Suck'];
  var AXIS_LABEL_DISPLAY = { Default: 'Default (Stroke / L0)', Surge: 'Surge (L1)', Sway: 'Sway (L2)', Twist: 'Twist (R0)', Roll: 'Roll (R1)', Pitch: 'Pitch (R2)', Vibe: 'Vibe (V0)', Pump: 'Pump (V1)', Valve: 'Valve', Suck: 'Suck' };
  var axisNamesFilter = [];
  try {
    var _an = JSON.parse(localStorage.getItem('erodeck_axis_names') || '[]');
    if (Array.isArray(_an)) axisNamesFilter = _an.filter(function(x) { return ALL_AXIS_LABELS.indexOf(x) !== -1; });
  } catch (e) {}
  var axisNamesMode = localStorage.getItem('erodeck_axis_names_mode') === 'all' ? 'all' : 'any';
  document.cookie = 'erodeck_axis_names=' + axisNamesFilter.join(',') + ';path=/';
  document.cookie = 'erodeck_axis_names_mode=' + axisNamesMode + ';path=/';

  // Shared pure queue builder (public/player/queue-builder.js; server.js injects
  // it before this script). Resolved lazily so a stale cached page without the
  // tag degrades to the local fallbacks below instead of throwing at load.
  function getQueueBuilder() {
    return (typeof window !== 'undefined' && window.EroDeckQueueBuilder) ? window.EroDeckQueueBuilder : null;
  }

  // Does this video (from /api/videos/list) contain the axes required by the
  // current per-axis filter? Used by Shuffle / Play All queue builders.
  function videoMatchesAxisNames(v) {
    var qb = getQueueBuilder();
    if (qb) return qb.videoMatchesAxisNames(v, axisNamesFilter, axisNamesMode);
    // Local fallback (same semantics as the shared module)
    if (!axisNamesFilter.length) return true;
    var fLinks = (v && v.funscriptLinks) || {};
    if (axisNamesMode === 'all') {
      for (var i = 0; i < axisNamesFilter.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(fLinks, axisNamesFilter[i])) return false;
      }
      return true;
    }
    for (var j = 0; j < axisNamesFilter.length; j++) {
      if (Object.prototype.hasOwnProperty.call(fLinks, axisNamesFilter[j])) return true;
    }
    return false;
  }

  var HISTORY_KEY = 'erodeck_play_history';
  var shuffleDeprioritize = localStorage.getItem('erodeck_shuffle_deprioritize') === '1';
  var shuffleDedupe = localStorage.getItem('erodeck_shuffle_dedupe') !== '0'; // one variant per work unless explicitly off
  var shuffleVideoFilter = localStorage.getItem('erodeck_shuffle_video_filter') || 'all'; // 'all' | 'videoOnly' | 'scriptOnly'
  var playAllAxis = localStorage.getItem('erodeck_playall_axis') || 'all'; // 'all' | 'multi' | 'single'
  // Random multi-axis: when on, single-axis (L0-only) items get a random pool of
  // multi-axis "donor" scripts attached (item.borrowPool); the player stitches
  // their non-L0 axes onto the original L0 at playback time.
  var borrowMultiAxis = localStorage.getItem('erodeck_borrow_multiaxis') === '1';
  // Blank-fill: fill the original L0's idle gaps with synthesised L0 + Twist
  // motifs. Independent of borrow; no donor data needed — the player reads this
  // flag at play time, so this checkbox just persists the preference.
  var blankFill = localStorage.getItem('erodeck_blank_fill') === '1';
  var BORROW_POOL_SIZE = 3; // donors per single-axis item
  var BORROW_DONORS_KEY = 'erodeck_borrow_donors'; // shared donor table for current queue
  var historyPanelOpen = false;

  function speedToColor(speed) {
    var stops = [
      { s: 0,   r: 30,  g: 30,  b: 50 },
      { s: 50,  r: 30,  g: 140, b: 60 },
      { s: 150, r: 200, g: 200, b: 30 },
      { s: 250, r: 240, g: 130, b: 20 },
      { s: 400, r: 230, g: 40,  b: 40 },
      { s: 600, r: 180, g: 50,  b: 200 },
    ];
    if (speed <= stops[0].s) return 'rgb(' + stops[0].r + ',' + stops[0].g + ',' + stops[0].b + ')';
    if (speed >= stops[stops.length - 1].s) {
      var last = stops[stops.length - 1];
      return 'rgb(' + last.r + ',' + last.g + ',' + last.b + ')';
    }
    for (var i = 0; i < stops.length - 1; i++) {
      if (speed >= stops[i].s && speed <= stops[i + 1].s) {
        var t = (speed - stops[i].s) / (stops[i + 1].s - stops[i].s);
        var r = Math.round(stops[i].r + (stops[i + 1].r - stops[i].r) * t);
        var g = Math.round(stops[i].g + (stops[i + 1].g - stops[i].g) * t);
        var b = Math.round(stops[i].b + (stops[i + 1].b - stops[i].b) * t);
        return 'rgb(' + r + ',' + g + ',' + b + ')';
      }
    }
    var ll = stops[stops.length - 1];
    return 'rgb(' + ll.r + ',' + ll.g + ',' + ll.b + ')';
  }

  function generateHeatmap(actions, durationMs, segments) {
    if (!actions || actions.length < 2 || durationMs <= 0) return null;
    var segmentMs = durationMs / segments;
    var totalSpeed = new Float64Array(segments);
    var counts = new Uint32Array(segments);
    for (var j = 1; j < actions.length; j++) {
      var a = actions[j - 1], b = actions[j];
      var dt = b.at - a.at;
      if (dt <= 0) continue;
      var mid = (a.at + b.at) * 0.5;
      var idx = Math.floor(mid / segmentMs);
      if (idx < 0) idx = 0;
      if (idx >= segments) idx = segments - 1;
      var distance = Math.abs(b.pos - a.pos);
      totalSpeed[idx] += (distance / dt) * 1000;
      counts[idx]++;
    }
    var result = [];
    for (var i = 0; i < segments; i++) {
      var avgSpeed = counts[i] > 0 ? totalSpeed[i] / counts[i] : 0;
      result.push({ color: speedToColor(avgSpeed) });
    }
    return result;
  }

  function renderHeatmapCanvas(container, heatmapData) {
    var canvas = document.createElement('canvas');
    var width = container.offsetWidth || 300;
    var height = 6;
    canvas.width = width * 2;
    canvas.height = height * 2;
    canvas.setAttribute('style', 'width:100%;height:' + height + 'px;display:block;border-radius:0 0 4px 4px;');
    canvas.className = 'erodeck-heatmap';
    var ctx = canvas.getContext('2d');
    ctx.scale(2, 2);
    var segW = width / heatmapData.length;
    for (var i = 0; i < heatmapData.length; i++) {
      ctx.fillStyle = heatmapData[i].color;
      ctx.fillRect(i * segW, 0, segW + 1, height);
    }
    return canvas;
  }

  async function fetchFunscript(url) {
    if (funscriptCache[url]) return funscriptCache[url];
    try {
      var resp = await fetch(url);
      if (!resp.ok) return null;
      var data = await resp.json();
      if (data && data.actions && data.actions.length > 1) {
        var sorted = true;
        for (var si = 1; si < data.actions.length; si++) {
          if (data.actions[si].at < data.actions[si - 1].at) { sorted = false; break; }
        }
        if (!sorted) data.actions.sort(function(a, b) { return a.at - b.at; });
        var cacheKeys = Object.keys(funscriptCache);
        if (cacheKeys.length >= FUNSCRIPT_CACHE_MAX) {
          for (var ci = 0; ci < cacheKeys.length - FUNSCRIPT_CACHE_MAX + 1; ci++) {
            delete funscriptCache[cacheKeys[ci]];
          }
        }
        funscriptCache[url] = data;
        return data;
      }
    } catch(e) {}
    return null;
  }

  async function loadVideoData() {
    try {
      var resp = await fetch('/api/videos/list');
      if (!resp.ok) return;
      var videos = await resp.json();
      console.log('[FunLib inject.js] loaded ' + videos.length + ' videos');
      allVideosList = videos;
      for (var i = 0; i < videos.length; i++) {
        var v = videos[i];
        if (v.id) videoDataById[v.id] = v;
        // Only map unique thumbnails (skip shared placeholders like SVGs)
        if (v.thumbnailUrl && v.thumbnailUrl.indexOf('/svg/') === -1) {
          videoDataMap[v.thumbnailUrl] = v;
          var thumbFilename = v.thumbnailUrl.split('/').pop();
          if (thumbFilename) filenameMap[thumbFilename] = v;
        }
        var vLinks = v.videoLinks || {};
        for (var key in vLinks) {
          if (vLinks.hasOwnProperty(key)) videoDataMap['video:' + vLinks[key]] = v;
        }
        // Map by threadName for cards that only show title (script-only fallback)
        if (v.threadName) videoDataMap['name:' + v.threadName] = v;
      }
      initSortControls();
    } catch(e) {
      console.warn('[FunLib inject.js] failed to load video list:', e);
    }
  }

  // Find the outermost card grid item (motion.div with "group" and "rounded-lg" classes)
  function findGridItem(img) {
    var el = img;
    for (var i = 0; i < 10; i++) {
      if (!el || !el.parentElement) break;
      el = el.parentElement;
      var cls = el.className || '';
      if (typeof cls === 'string' && cls.indexOf('group') !== -1 && cls.indexOf('rounded-lg') !== -1) {
        return el;
      }
    }
    return null;
  }

  async function processCard(img) {
    if (processedCards.has(img)) return;
    processedCards.add(img);
    var src = img.getAttribute('src') || '';
    var videoData = videoDataMap[src];
    if (!videoData && src) {
      var srcFilename = src.split('/').pop();
      if (srcFilename) videoData = filenameMap[srcFilename];
    }
    // Fallback: for placeholder thumbnails (SVG), find by card title text
    if (!videoData && src.indexOf('/svg/') !== -1) {
      var gridItem = findGridItem(img);
      if (gridItem) {
        // Look for title text in card (usually an <h3> or <p> or <span> with the name)
        var titleEl = gridItem.querySelector('h3, h2, [class*="font-semibold"], [class*="font-medium"], [class*="truncate"]');
        if (titleEl) {
          var titleText = titleEl.textContent.trim();
          if (titleText && videoDataMap['name:' + titleText]) {
            videoData = videoDataMap['name:' + titleText];
          }
        }
      }
    }
    if (!videoData) return;

    // Tag the grid item for No Script filter
    var gridItem = findGridItem(img);
    if (gridItem && !gridItem.hasAttribute('data-erodeck-id')) {
      gridItem.setAttribute('data-erodeck-id', videoData.id);
      var fLinks = videoData.funscriptLinks || {};
      gridItem.setAttribute('data-has-script', Object.keys(fLinks).length > 0 ? '1' : '0');
      addCardTrashButton(gridItem, img, videoData);
    }

    // Script-only badge + click handler
    var vLinks = videoData.videoLinks || {};
    var hasVideo = (vLinks.Local || vLinks[Object.keys(vLinks)[0]]) ? true : false;
    var fLinks = videoData.funscriptLinks || {};
    var hasScript = Object.keys(fLinks).length > 0;

    if (!hasVideo && hasScript && gridItem) {
      gridItem.setAttribute('data-script-only', '1');
      // Add purple "Script Only" badge
      var imageArea = findCardImageArea(img);
      if (imageArea && !imageArea.querySelector('.erodeck-scriptonly-badge')) {
        var badge = document.createElement('div');
        badge.className = 'erodeck-scriptonly-badge';
        badge.textContent = 'Script Only';
        badge.setAttribute('style', [
          'position:absolute', 'top:8px', 'left:8px', 'z-index:15',
          'background:rgba(139,92,246,0.9)', 'color:#fff',
          'padding:2px 8px', 'border-radius:4px',
          'font-size:10px', 'font-weight:600', 'letter-spacing:0.3px',
          'pointer-events:none',
          'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
        ].join(';'));
        var wrapStyle = window.getComputedStyle(imageArea);
        if (wrapStyle.position === 'static') imageArea.style.position = 'relative';
        imageArea.appendChild(badge);
      }
      // Intercept ALL clicks to open /player/?id=<id>
      // Only let through: queue button (+) and favorite button (heart)
      if (gridItem && !gridItem.hasAttribute('data-scriptonly-click')) {
        gridItem.setAttribute('data-scriptonly-click', '1');
        gridItem.addEventListener('click', function(e) {
          // Let queue and favorite buttons work normally
          var clicked = e.target.closest('.erodeck-queue-btn') || e.target.closest('button[title*="avorit"]') || e.target.closest('button[title*="favorite"]');
          if (clicked) return;
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          _origOpen.call(window, '/player/?id=' + encodeURIComponent(videoData.id), '_blank');
        }, true);
        // Also block <a> navigation inside the card
        var links = gridItem.querySelectorAll('a');
        for (var li = 0; li < links.length; li++) {
          links[li].addEventListener('click', function(e) {
            if (gridItem.getAttribute('data-script-only') === '1') {
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();
              _origOpen.call(window, '/player/?id=' + encodeURIComponent(videoData.id), '_blank');
            }
          }, true);
        }
      }
    }

    // Inject queue button
    injectQueueButton(img, videoData);

    // Heatmap
    var scriptUrl = fLinks.Default || fLinks[Object.keys(fLinks)[0]];
    if (!scriptUrl) return;
    var fsData = await fetchFunscript(scriptUrl);
    if (!fsData || !fsData.actions || fsData.actions.length < 2) return;
    var durationMs = fsData.actions[fsData.actions.length - 1].at;
    if (durationMs <= 0) return;
    var segments = Math.max(80, Math.min(300, Math.floor((img.offsetWidth || 200) * 1.5)));
    var heatmapData = generateHeatmap(fsData.actions, durationMs, segments);
    if (!heatmapData) return;
    var heatWrapper = findCardImageArea(img);
    if (!heatWrapper || heatWrapper.querySelector('.erodeck-heatmap')) return;
    var canvas = renderHeatmapCanvas(heatWrapper, heatmapData);
    canvas.setAttribute('style', canvas.getAttribute('style') + 'position:absolute;bottom:0;left:0;z-index:10;pointer-events:none;');
    var wrapStyle = window.getComputedStyle(heatWrapper);
    if (wrapStyle.position === 'static') heatWrapper.style.position = 'relative';
    heatWrapper.appendChild(canvas);
  }

  function scanCards() {
    var root = findVideoGrid() || document;
    var imgs = root.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var src = imgs[i].getAttribute('src') || '';
      if (src.includes('/svg/') || src.includes('/thumbnails/') || src.includes('/placeholders/')) {
        processCard(imgs[i]);
      }
    }
  }

  function startCardObserver() {
    var scanAndPaginate = function() { scanCards(); processPagination(); };
    var scheduleScan = function() {
      clearTimeout(startCardObserver._timer);
      startCardObserver._timer = setTimeout(scanAndPaginate, 300);
    };
    var mutationCb = function(mutations) {
      for (var i = 0; i < mutations.length; i++) {
        if (mutations[i].addedNodes.length > 0) { scheduleScan(); return; }
      }
    };

    var grid = findVideoGrid();
    if (grid) {
      var obs = new MutationObserver(mutationCb);
      obs.observe(grid, { childList: true, subtree: true });
      return;
    }
    // Grid not yet in DOM — watch body until grid appears, then switch
    var bodyObs = new MutationObserver(function(mutations) {
      for (var i = 0; i < mutations.length; i++) {
        if (mutations[i].addedNodes.length > 0) {
          var g = findVideoGrid();
          if (g) {
            bodyObs.disconnect();
            var gridObs = new MutationObserver(mutationCb);
            gridObs.observe(g, { childList: true, subtree: true });
            scheduleScan();
            return;
          }
          scheduleScan();
          return;
        }
      }
    });
    bodyObs.observe(document.body, { childList: true, subtree: true });
  }

  // ===== 4. QUEUE & PLAYLIST LOGIC =====
  var QUEUE_KEY = 'erodeck_queue';
  var PLAYLISTS_KEY = 'erodeck_playlists';

  function getQueue() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch(e) { return []; } }
  function saveQueue(queue) {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); }
    catch (e) { console.error('[FunLib] saveQueue failed (quota?):', e); showToast('Queue too large to save'); }
    updateSidebarQueueBadge();
  }
  function getPlaylists() { try { return JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || '[]'); } catch(e) { return []; } }
  function savePlaylists(playlists) { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists)); }

  function makeVideoItem(videoData) {
    var qb = getQueueBuilder();
    if (qb) return qb.makeVideoItem(videoData);
    // Local fallback (same semantics as the shared module)
    var vLinks = videoData.videoLinks || {};
    var videoUrl = vLinks.Local || vLinks[Object.keys(vLinks)[0]] || '';
    var fLinks = videoData.funscriptLinks || {};
    var scriptUrl = fLinks.Default || fLinks[Object.keys(fLinks)[0]] || '';
    // Allow script-only entries (no videoUrl but has scriptUrl)
    if (!videoUrl && !scriptUrl) return null;
    var item = { id: videoData.id, title: videoData.threadName || 'Untitled', videoUrl: videoUrl, scriptUrl: scriptUrl, thumbnailUrl: videoData.thumbnailUrl || '' };
    // Store full funscriptLinks for script-only entries so player can load all axes
    if (!videoUrl && Object.keys(fLinks).length > 0) {
      item.funscriptLinks = fLinks;
    }
    return item;
  }

  function addToQueue(videoData) {
    var queue = getQueue();
    var item = makeVideoItem(videoData);
    if (!item) return;
    for (var i = 0; i < queue.length; i++) { if (queue[i].id === videoData.id) { showToast('Already in queue'); return; } }
    queue.push(item);
    saveQueue(queue);
    showToast('Added to queue (' + queue.length + ')');
  }

  function addToPlaylist(playlistId, videoData) {
    var playlists = getPlaylists();
    var pl = null;
    for (var i = 0; i < playlists.length; i++) { if (playlists[i].id === playlistId) { pl = playlists[i]; break; } }
    if (!pl) return;
    var item = makeVideoItem(videoData);
    if (!item) return;
    for (var i = 0; i < pl.items.length; i++) { if (pl.items[i].id === videoData.id) { showToast('Already in "' + pl.name + '"'); return; } }
    pl.items.push(item);
    savePlaylists(playlists);
    showToast('Added to "' + pl.name + '" (' + pl.items.length + ')');
  }

  function createPlaylist(name) {
    var playlists = getPlaylists();
    var pl = { id: 'pl_' + Date.now(), name: name, items: [] };
    playlists.push(pl);
    savePlaylists(playlists);
    return pl;
  }

  function updateSidebarQueueBadge() {
    var badge = document.getElementById('ed-queue-badge');
    var count = getQueue().length;
    if (badge) {
      badge.textContent = count;
      badge.style.display = count > 0 ? 'inline-flex' : 'none';
    }
  }

  // ---- Trash (soft delete) on library cards ----
  function addCardTrashButton(gridItem, img, videoData) {
    var imageArea = findCardImageArea(img);
    if (!imageArea || imageArea.querySelector('.erodeck-trash-btn')) return;
    var wrapStyle = window.getComputedStyle(imageArea);
    if (wrapStyle.position === 'static') imageArea.style.position = 'relative';
    var btn = document.createElement('button');
    btn.className = 'erodeck-trash-btn';
    btn.title = 'Move to trash\u2026';
    btn.innerHTML = '&#128465;';
    btn.setAttribute('style', [
      'position:absolute', 'top:8px', 'right:8px', 'z-index:16', 'width:28px', 'height:28px',
      'border-radius:6px', 'border:1px solid rgba(255,255,255,0.15)', 'background:rgba(20,20,30,0.85)',
      'color:#e4e4e7', 'font-size:14px', 'cursor:pointer', 'opacity:0', 'transition:opacity 0.15s',
      'display:flex', 'align-items:center', 'justify-content:center'
    ].join(';'));
    gridItem.addEventListener('mouseenter', function() { btn.style.opacity = '1'; });
    gridItem.addEventListener('mouseleave', function() { btn.style.opacity = '0'; var m = imageArea.querySelector('.erodeck-trash-menu'); if (m) m.remove(); });
    btn.addEventListener('click', function(e) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      var old = imageArea.querySelector('.erodeck-trash-menu');
      if (old) { old.remove(); return; }
      fetch('/api/videos/' + encodeURIComponent(videoData.id) + '/variants').then(function(r) { return r.json(); }).catch(function() { return null; }).then(function(info) {
        var list = info && info.variants ? info.variants : [];
        var cur = list.filter(function(v) { return v.id === videoData.id; })[0];
        var menu = document.createElement('div');
        menu.className = 'erodeck-trash-menu';
        menu.setAttribute('style', [
          'position:absolute', 'top:40px', 'right:8px', 'z-index:17', 'min-width:200px',
          'background:#1a1a2e', 'border:1px solid #444', 'border-radius:8px', 'padding:6px',
          'box-shadow:0 8px 24px rgba(0,0,0,0.6)', 'font-size:12px', 'color:#e4e4e7', 'text-align:left'
        ].join(';'));
        var opts = [{ scope: 'variant', label: 'Move to trash: this script set' + (list.length > 1 && cur ? ' (' + cur.label + (cur.author ? ' \u00b7 ' + cur.author : '') + ')' : '') }];
        if (list.length > 1) opts.push({ scope: 'work', label: 'Move to trash: whole work (' + list.length + ' sets)' });
        opts.push({ scope: '', label: 'Cancel' });
        opts.forEach(function(o) {
          var it = document.createElement('div');
          it.textContent = o.label;
          it.setAttribute('style', 'padding:7px 10px;border-radius:6px;cursor:pointer;' + (o.scope ? 'color:#fca5a5' : 'color:#a1a1aa'));
          it.addEventListener('mouseenter', function() { it.style.background = 'rgba(255,255,255,0.06)'; });
          it.addEventListener('mouseleave', function() { it.style.background = ''; });
          it.addEventListener('click', function(ev) {
            ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
            menu.remove();
            if (!o.scope) return;
            fetch('/api/videos/' + encodeURIComponent(videoData.id) + '/trash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: o.scope }) })
              .then(function(r) { return r.json().then(function(d) { return { ok: r.ok && d.ok, d: d }; }); })
              .then(function(res) {
                if (!res.ok) { showToast('Delete failed: ' + (res.d && res.d.error ? res.d.error : 'unknown')); return; }
                var ids = res.d.removedIds || [videoData.id];
                for (var i = 0; i < ids.length; i++) {
                  var g = document.querySelector('[data-erodeck-id="' + ids[i].replace(/"/g, '') + '"]');
                  if (g) g.remove();
                }
                showToast('Moved to trash \u2014 restore from Trash in the sidebar');
              })
              .catch(function(err) { showToast('Delete failed: ' + err); });
          }, true);
          menu.appendChild(it);
        });
        imageArea.appendChild(menu);
      });
    }, true);
    imageArea.appendChild(btn);
  }

  // ---- Trash panel (restore / purge) ----
  var trashPanelOpen = false;
  function toggleTrashPanel() {
    trashPanelOpen = !trashPanelOpen;
    if (trashPanelOpen && historyPanelOpen) toggleHistoryPanel();
    var panel = document.getElementById('erodeck-trash-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'erodeck-trash-panel';
      panel.setAttribute('style', [
        'position:fixed', 'top:0', 'left:-400px', 'width:400px', 'height:100vh',
        'background:#141414', 'border-left:1px solid #2a2a2a', 'z-index:100004',
        'transition:left 0.25s ease', 'overflow-y:auto', 'display:flex', 'flex-direction:column',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif', 'font-size:13px', 'color:#e0e0e0'
      ].join(';'));
      document.body.appendChild(panel);
    }
    panel.style.left = trashPanelOpen ? '256px' : '-400px';
    if (trashPanelOpen) renderTrashPanel();
  }
  function fmtTrashTs(ts) { try { return new Date(ts).toLocaleString(); } catch (e) { return ts || ''; } }
  function renderTrashPanel() {
    var panel = document.getElementById('erodeck-trash-panel');
    if (!panel) return;
    var btnStyle = 'padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;cursor:pointer;font-size:12px;';
    panel.innerHTML = '<div style="padding:14px 16px;border-bottom:1px solid #2a2a2a;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">' +
      '<span style="font-size:15px;font-weight:600">Trash</span><div style="display:flex;gap:6px">' +
      '<button id="erodeck-trash-empty" style="' + btnStyle + 'color:#ef4444">Empty trash</button>' +
      '<button id="erodeck-trash-close" style="' + btnStyle + 'color:#e0e0e0">Close</button></div></div>' +
      '<div id="erodeck-trash-list" style="flex:1;overflow-y:auto;padding:8px;color:#888">Loading\u2026</div>';
    panel.querySelector('#erodeck-trash-close').addEventListener('click', toggleTrashPanel);
    panel.querySelector('#erodeck-trash-empty').addEventListener('click', function() {
      if (!confirm('Permanently delete everything in the trash? This cannot be undone.')) return;
      trashApi('/api/trash/purge', { id: 'all' }).then(function() { showToast('Trash emptied'); renderTrashPanel(); });
    });
    fetch('/api/trash').then(function(r) { return r.json(); }).then(function(data) {
      var list = panel.querySelector('#erodeck-trash-list');
      var entries = data.entries || [];
      if (!entries.length) { list.innerHTML = '<div style="padding:40px 16px;text-align:center">Trash is empty</div>'; return; }
      list.innerHTML = '';
      entries.forEach(function(e) {
        var row = document.createElement('div');
        row.setAttribute('style', 'padding:8px 6px;border-bottom:1px solid #2a2a2a;font-size:12px;color:#e0e0e0');
        var what = e.scope === 'work' ? 'whole work' : ('script set' + (e.label ? ' \u00b7 ' + e.label : ''));
        row.innerHTML = '<div style="font-weight:600;word-break:break-word"></div>' +
          '<div style="color:#888;margin:2px 0 6px">' + what + ' \u00b7 ' + (e.paths ? e.paths.length : 0) + ' path(s) \u00b7 ' + fmtTrashTs(e.ts) + '</div>' +
          '<div style="display:flex;gap:6px"><button class="erodeck-trash-restore" style="' + btnStyle + 'color:#4ade80">Restore</button>' +
          '<button class="erodeck-trash-purge" style="' + btnStyle + 'color:#ef4444">Delete forever</button></div>';
        row.querySelector('div').textContent = e.title || e.work || '(untitled)';
        row.querySelector('.erodeck-trash-restore').addEventListener('click', function() {
          trashApi('/api/trash/restore', { id: e.id }).then(function(r) {
            if (r && r.ok) { showToast('Restored \u2014 rescanning, reload the page in a moment'); renderTrashPanel(); }
            else showToast('Restore failed: ' + ((r && (r.error || (r.conflicts && r.conflicts.join(', ')))) || 'unknown'));
          });
        });
        row.querySelector('.erodeck-trash-purge').addEventListener('click', function() {
          if (!confirm('Permanently delete "' + (e.title || e.work) + '"?')) return;
          trashApi('/api/trash/purge', { id: e.id }).then(function() { showToast('Deleted forever'); renderTrashPanel(); });
        });
        list.appendChild(row);
      });
    }).catch(function() { panel.querySelector('#erodeck-trash-list').textContent = 'Could not load the trash list'; });
  }
  function trashApi(url, body) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function(r) { return r.json().then(function(d) { d.ok = r.ok && d.ok !== false; return d; }); })
      .catch(function(e) { return { ok: false, error: String(e) }; });
  }

  function showToast(msg) {
    var toast = document.createElement('div');
    toast.textContent = msg;
    toast.setAttribute('style', [
      'position:fixed', 'bottom:40px', 'left:50%', 'transform:translateX(-50%)', 'z-index:100000',
      'background:#1e1e1e', 'color:#e0e0e0', 'padding:8px 20px',
      'border-radius:8px', 'font-size:13px', 'border:1px solid #2a2a2a',
      'box-shadow:0 4px 12px rgba(0,0,0,0.5)', 'pointer-events:none',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'animation:erodeck-toast-fade 2s ease-out forwards'
    ].join(';'));
    document.body.appendChild(toast);
    setTimeout(function() { toast.remove(); }, 2000);
  }

  function escapeHtml(str) { var div = document.createElement('div'); div.textContent = str; return div.innerHTML; }

  // Context menu for "+" button on cards
  function showAddMenu(videoData, anchorEl) {
    closeAddMenu();
    var menu = document.createElement('div');
    menu.id = 'erodeck-add-menu';
    menu.setAttribute('style', [
      'position:fixed', 'z-index:100001',
      'background:#1e1e1e', 'border:1px solid #2a2a2a', 'border-radius:8px',
      'padding:4px 0', 'min-width:180px', 'box-shadow:0 4px 16px rgba(0,0,0,0.6)',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'font-size:13px', 'color:#e0e0e0'
    ].join(';'));
    function addMenuItem(label, onClick) {
      var item = document.createElement('div');
      item.textContent = label;
      item.setAttribute('style', 'padding:8px 14px;cursor:pointer;transition:background 0.1s;white-space:nowrap;');
      item.addEventListener('mouseenter', function() { item.style.background = '#2a2a2a'; });
      item.addEventListener('mouseleave', function() { item.style.background = 'none'; });
      item.addEventListener('click', function(e) { e.stopPropagation(); onClick(); closeAddMenu(); });
      menu.appendChild(item);
    }
    addMenuItem('\u25B6 Add to Queue', function() { addToQueue(videoData); });
    var sep = document.createElement('div');
    sep.setAttribute('style', 'height:1px;background:#2a2a2a;margin:4px 0;');
    menu.appendChild(sep);
    var playlists = getPlaylists();
    for (var i = 0; i < playlists.length; i++) {
      (function(pl) { addMenuItem('\u266A ' + pl.name + ' (' + pl.items.length + ')', function() { addToPlaylist(pl.id, videoData); }); })(playlists[i]);
    }
    addMenuItem('+ New Playlist...', function() {
      var name = prompt('Playlist name:');
      if (name && name.trim()) { var pl = createPlaylist(name.trim()); addToPlaylist(pl.id, videoData); }
    });
    var sep2 = document.createElement('div');
    sep2.setAttribute('style', 'height:1px;background:#2a2a2a;margin:4px 0;');
    menu.appendChild(sep2);
    addMenuItem('\uD83D\uDCC1 Organize', function() {
      showToast('Organizing...');
      fetch('/api/videos/' + encodeURIComponent(videoData.id) + '/organize', { method: 'POST' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.status === 'ok') showToast('Organized: ' + data.filesMoved.length + ' files moved');
          else if (data.status === 'skipped') showToast('Skipped: ' + data.reason);
          else showToast('Error: ' + (data.error || 'Unknown'));
        })
        .catch(function() { showToast('Organize failed'); });
    });
    document.body.appendChild(menu);
    var rect = anchorEl.getBoundingClientRect();
    var menuTop = rect.bottom + 4;
    var menuLeft = rect.left;
    requestAnimationFrame(function() {
      var mRect = menu.getBoundingClientRect();
      if (menuLeft + mRect.width > window.innerWidth) menuLeft = window.innerWidth - mRect.width - 8;
      if (menuTop + mRect.height > window.innerHeight) menuTop = rect.top - mRect.height - 4;
      menu.style.top = menuTop + 'px';
      menu.style.left = menuLeft + 'px';
    });
    menu.style.top = menuTop + 'px';
    menu.style.left = menuLeft + 'px';
    setTimeout(function() { document.addEventListener('click', closeAddMenu, { once: true }); }, 0);
  }

  function closeAddMenu() { var m = document.getElementById('erodeck-add-menu'); if (m) m.remove(); }

  function findCardImageArea(img) {
    // Walk up from img to find the card's image area container
    // This is the div with position:relative that contains both the img and the favorite button
    var el = img.parentElement;
    for (var i = 0; i < 6; i++) {
      if (!el) break;
      // Look for the container that has absolute-positioned children (fav button, badges)
      var hasFavBtn = el.querySelector('button[title*="avorit"], button[title*="favorite"]');
      if (hasFavBtn && el.offsetWidth > 100) return el;
      el = el.parentElement;
    }
    // Fallback: return a reasonably sized ancestor
    el = img.parentElement;
    for (var j = 0; j < 6; j++) {
      if (!el) break;
      if (el.offsetWidth > 100 && el.offsetHeight > 60) return el;
      el = el.parentElement;
    }
    return img.parentElement;
  }

  function injectQueueButton(img, videoData) {
    var wrapper = findCardImageArea(img);
    if (!wrapper || wrapper.querySelector('.erodeck-queue-btn')) return;
    // Position: always offset from right to avoid overlapping the favorite button (which is at right:8px)
    var btn = document.createElement('button');
    btn.className = 'erodeck-queue-btn';
    btn.textContent = '+';
    btn.title = 'Add to Queue / Playlist';
    btn.setAttribute('style', [
      'position:absolute', 'top:8px', 'right:46px', 'z-index:15',
      'width:32px', 'height:32px', 'border-radius:50%',
      'background:rgba(0,0,0,0.5)', 'border:none',
      'color:#fff', 'font-size:18px', 'line-height:1',
      'cursor:pointer', 'display:flex', 'align-items:center', 'justify-content:center',
      'transition:all 0.15s', 'opacity:0', 'pointer-events:auto',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
    ].join(';'));
    btn.addEventListener('mouseenter', function() { btn.style.background = 'rgba(99,102,241,0.9)'; btn.style.transform = 'scale(1.1)'; });
    btn.addEventListener('mouseleave', function() { btn.style.background = 'rgba(0,0,0,0.5)'; btn.style.transform = 'scale(1)'; });
    btn.addEventListener('click', function(e) { e.preventDefault(); e.stopPropagation(); showAddMenu(videoData, btn); });
    var wrapStyle = window.getComputedStyle(wrapper);
    if (wrapStyle.position === 'static') wrapper.style.position = 'relative';
    wrapper.addEventListener('mouseenter', function() { btn.style.opacity = '1'; });
    wrapper.addEventListener('mouseleave', function() { btn.style.opacity = '0'; });
    wrapper.appendChild(btn);
  }

  // ===== 5. PLAYLIST PANEL (slides from left) =====
  var playlistPanelOpen = false;

  function togglePlaylistPanel() {
    playlistPanelOpen = !playlistPanelOpen;
    // Close settings if open
    if (playlistPanelOpen && settingsPanelOpen) toggleSettingsPanel();
    var panel = document.getElementById('erodeck-playlist-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'erodeck-playlist-panel';
      panel.setAttribute('style', [
        'position:fixed', 'top:0', 'left:-360px', 'width:360px', 'height:100vh',
        'background:#141414', 'border-left:1px solid #2a2a2a', 'z-index:100002',
        'transition:left 0.25s ease', 'overflow-y:auto',
        'display:flex', 'flex-direction:column',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'font-size:13px', 'color:#e0e0e0'
      ].join(';'));
      document.body.appendChild(panel);
    }
    // Position next to sidebar (256px = w-64)
    panel.style.left = playlistPanelOpen ? '256px' : '-360px';
    if (playlistPanelOpen) renderPlaylistPanel();
  }

  function renderPlaylistPanel() {
    var panel = document.getElementById('erodeck-playlist-panel');
    if (!panel) return;
    var playlists = getPlaylists();
    var html = '<div style="padding:14px 16px;border-bottom:1px solid #2a2a2a;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">';
    html += '<span style="font-size:15px;font-weight:600">Playlists</span>';
    html += '<div style="display:flex;gap:6px">';
    html += '<button id="erodeck-pl-new" style="padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:12px">+ New</button>';
    html += '<button id="erodeck-pl-close" style="padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:12px">Close</button>';
    html += '</div></div>';
    if (playlists.length === 0) {
      html += '<div style="padding:40px 16px;text-align:center;color:#888">No playlists yet</div>';
    } else {
      html += '<div style="flex:1;overflow-y:auto;padding:8px">';
      for (var i = 0; i < playlists.length; i++) {
        var pl = playlists[i];
        html += '<div style="background:#1e1e1e;border:1px solid #2a2a2a;border-radius:8px;padding:10px 12px;margin-bottom:8px">';
        html += '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">';
        html += '<span style="font-weight:600;font-size:14px">' + escapeHtml(pl.name) + '</span>';
        html += '<span style="font-size:11px;color:#888">' + pl.items.length + ' items</span></div>';
        html += '<div style="display:flex;gap:6px">';
        html += '<button data-action="play" data-plid="' + pl.id + '" style="flex:1;padding:5px 0;border-radius:6px;border:1px solid #2a2a2a;background:#6366f1;color:#fff;cursor:pointer;font-size:12px">\u25B6 Play</button>';
        html += '<button data-action="rename" data-plid="' + pl.id + '" style="flex:1;padding:5px 0;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:12px">Rename</button>';
        html += '<button data-action="delete" data-plid="' + pl.id + '" style="flex:1;padding:5px 0;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#ef4444;cursor:pointer;font-size:12px">Delete</button></div>';
        if (pl.items.length > 0) {
          html += '<div style="margin-top:8px;max-height:150px;overflow-y:auto">';
          for (var j = 0; j < pl.items.length; j++) {
            html += '<div style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;border-bottom:1px solid #2a2a2a">';
            html += '<span style="color:#888;width:20px;text-align:right">' + (j + 1) + '</span>';
            html += '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(pl.items[j].title) + '</span>';
            html += '<button data-action="remove-item" data-plid="' + pl.id + '" data-idx="' + j + '" style="background:none;border:none;color:#888;cursor:pointer;font-size:12px;padding:2px 4px">\u2715</button></div>';
          }
          html += '</div>';
        }
        html += '</div>';
      }
      html += '</div>';
    }
    panel.innerHTML = html;
    panel.querySelector('#erodeck-pl-close').addEventListener('click', togglePlaylistPanel);
    panel.querySelector('#erodeck-pl-new').addEventListener('click', function() {
      var name = prompt('Playlist name:');
      if (name && name.trim()) { createPlaylist(name.trim()); renderPlaylistPanel(); }
    });
    panel.querySelectorAll('button[data-action]').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        var action = btn.dataset.action, plid = btn.dataset.plid;
        if (action === 'play') playPlaylist(plid);
        else if (action === 'rename') renamePlaylist(plid);
        else if (action === 'delete') deletePlaylist(plid);
        else if (action === 'remove-item') removePlaylistItem(plid, parseInt(btn.dataset.idx));
      });
    });
  }

  function playPlaylist(plid) {
    var playlists = getPlaylists(); var pl = null;
    for (var i = 0; i < playlists.length; i++) { if (playlists[i].id === plid) { pl = playlists[i]; break; } }
    if (!pl || pl.items.length === 0) { showToast('Playlist is empty'); return; }
    saveQueue(pl.items.slice());
    _origOpen.call(window, '/player/?queue=1&playlist=' + encodeURIComponent(plid), '_blank');
  }
  function renamePlaylist(plid) {
    var playlists = getPlaylists();
    for (var i = 0; i < playlists.length; i++) {
      if (playlists[i].id === plid) { var name = prompt('Rename playlist:', playlists[i].name); if (name && name.trim()) { playlists[i].name = name.trim(); savePlaylists(playlists); renderPlaylistPanel(); } break; }
    }
  }
  function deletePlaylist(plid) { if (!confirm('Delete this playlist?')) return; savePlaylists(getPlaylists().filter(function(pl) { return pl.id !== plid; })); renderPlaylistPanel(); }
  function removePlaylistItem(plid, idx) {
    var playlists = getPlaylists();
    for (var i = 0; i < playlists.length; i++) { if (playlists[i].id === plid) { playlists[i].items.splice(idx, 1); savePlaylists(playlists); renderPlaylistPanel(); break; } }
  }

  // ===== 6. NO-SCRIPT FILTER =====
  // noScriptFilterActive is now declared at the top with cookie sync

  function toggleNoScriptFilter() {
    noScriptFilterActive = !noScriptFilterActive;
    localStorage.setItem('erodeck_noscript', noScriptFilterActive ? '1' : '0');
    document.cookie = 'erodeck_noscript=' + (noScriptFilterActive ? '1' : '0') + ';path=/';
    location.reload();
  }

  function setAxisFilter(value) {
    // Toggle: if already active, clear it; otherwise set it
    if (axisFilter === value) {
      axisFilter = '';
    } else {
      axisFilter = value;
    }
    localStorage.setItem('erodeck_axis_filter', axisFilter);
    document.cookie = 'erodeck_axis_filter=' + encodeURIComponent(axisFilter) + ';path=/';
    location.reload();
  }

  // ===== PER-AXIS ("contains axis X") FILTER =====
  function persistAxisNames() {
    localStorage.setItem('erodeck_axis_names', JSON.stringify(axisNamesFilter));
    localStorage.setItem('erodeck_axis_names_mode', axisNamesMode);
    document.cookie = 'erodeck_axis_names=' + axisNamesFilter.join(',') + ';path=/';
    document.cookie = 'erodeck_axis_names_mode=' + axisNamesMode + ';path=/';
  }
  function toggleAxisName(label) {
    var i = axisNamesFilter.indexOf(label);
    if (i === -1) axisNamesFilter.push(label);
    else axisNamesFilter.splice(i, 1);
    persistAxisNames();
  }
  function setAxisNamesMode(mode) {
    axisNamesMode = mode === 'all' ? 'all' : 'any';
    persistAxisNames();
  }
  function clearAxisNames() {
    axisNamesFilter = [];
    persistAxisNames();
  }
  function axisNamesSummary() {
    if (!axisNamesFilter.length) return 'Any axes';
    return axisNamesFilter.join(', ') + ' (' + (axisNamesMode === 'all' ? 'ALL' : 'ANY') + ')';
  }

  // ===== 7. SHUFFLE ALL =====
  // ===== PLAY HISTORY UTILITIES =====
  function getPlayHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch(e) { return []; }
  }
  function addToPlayHistory(item) {
    var history = getPlayHistory();
    history = history.filter(function(h) { return h.id !== item.id; });
    history.unshift({ id: item.id, title: item.title || 'Untitled', thumbnailUrl: item.thumbnailUrl || '', timestamp: Date.now() });
    if (history.length > 500) history = history.slice(0, 500);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  }
  function clearPlayHistory() { localStorage.setItem(HISTORY_KEY, '[]'); }
  function removeFromPlayHistory(id) {
    var history = getPlayHistory().filter(function(h) { return h.id !== id; });
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  }
  // Favorite state for history rows: the library list first (primary rows),
  // else a one-off detail fetch (variants are hidden from the list).
  var favStateById = {};
  function favStateFor(id) {
    if (favStateById.hasOwnProperty(id)) return favStateById[id];
    for (var i = 0; i < allVideosList.length; i++) if (allVideosList[i].id === id) { favStateById[id] = !!allVideosList[i].isFavorite; return favStateById[id]; }
    return null;
  }
  function formatTimeAgo(ts) {
    var diff = Date.now() - ts;
    if (diff < 60000) return Math.floor(diff / 1000) + 's ago';
    if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    return Math.floor(diff / 86400000) + 'd ago';
  }

  // ===== VARIANT GROUPING =====
  function computeVariantGroups(videos) {
    var qb = getQueueBuilder();
    if (qb) return qb.computeVariantGroups(videos);
    // Local fallback (same semantics as the shared module)
    // Extract folder name from videoUrl
    function getFolderName(videoUrl) {
      if (!videoUrl) return { folder: '', parent: '_scriptonly' };
      var decoded = decodeURIComponent(videoUrl);
      // Remove trailing slashes and filename
      var parts = decoded.replace(/\\/g, '/').split('/');
      // Find the last non-empty segment that looks like a folder (the parent of the video file)
      // URL pattern: /videos/<folder>/file.mp4
      for (var i = parts.length - 2; i >= 0; i--) {
        if (parts[i] && parts[i] !== 'videos') return { folder: parts[i], parent: parts.slice(0, i).join('/') };
      }
      return { folder: videoUrl, parent: '' };
    }

    // Group by parent directory
    var parentGroups = {};
    for (var i = 0; i < videos.length; i++) {
      var info = getFolderName(videos[i].videoUrl);
      var key = info.parent;
      if (!parentGroups[key]) parentGroups[key] = [];
      parentGroups[key].push({ video: videos[i], folder: info.folder });
    }

    var variantGroups = []; // array of arrays
    var assigned = {}; // id -> true

    for (var pKey in parentGroups) {
      var group = parentGroups[pKey];
      // Sort by folder name length (shortest first)
      group.sort(function(a, b) { return a.folder.length - b.folder.length; });

      var localGroups = []; // array of arrays of video items
      for (var gi = 0; gi < group.length; gi++) {
        var entry = group[gi];
        if (assigned[entry.video.id]) continue;
        var matched = false;
        for (var lg = 0; lg < localGroups.length; lg++) {
          var base = localGroups[lg][0].folder;
          var separators = ['.', '_', ' ', '-', '('];
          for (var si = 0; si < separators.length; si++) {
            if (entry.folder.indexOf(base + separators[si]) === 0) { matched = true; break; }
          }
          if (matched) {
            localGroups[lg].push(entry);
            assigned[entry.video.id] = true;
            break;
          }
        }
        if (!matched) {
          localGroups.push([entry]);
          assigned[entry.video.id] = true;
        }
      }
      for (var lg = 0; lg < localGroups.length; lg++) {
        variantGroups.push(localGroups[lg].map(function(e) { return e.video; }));
      }
    }

    return variantGroups;
  }

  // ===== RANDOM MULTI-AXIS DONOR SELECTION =====
  // Collect funscriptLinks of every multi-axis video (axisCount > 1). These act
  // as "donors" whose non-L0 axes can be borrowed by single-axis items.
  function collectDonors(sourceList) {
    var qb = getQueueBuilder();
    if (qb) return qb.collectDonors(sourceList);
    // Local fallback (same semantics as the shared module)
    var donors = [];
    for (var i = 0; i < sourceList.length; i++) {
      var v = sourceList[i];
      if (!v || (v.axisCount || 0) <= 1) continue;
      var fl = v.funscriptLinks || {};
      if (Object.keys(fl).length > 0) donors.push(fl);
    }
    return donors;
  }
  // Pick up to n distinct random donor *indices* into the donor table. We store
  // indices (not the funscriptLinks themselves) on each item so the queue stays
  // small enough for localStorage — the donors are kept once in a shared table.
  function pickBorrowRefs(donorCount, n) {
    var qb = getQueueBuilder();
    if (qb) return qb.pickBorrowRefs(donorCount, n);
    // Local fallback (same semantics as the shared module)
    if (!donorCount) return null;
    var count = Math.min(n, donorCount);
    var used = {};
    var refs = [];
    var guard = 0;
    while (refs.length < count && guard < 100) {
      var idx = Math.floor(Math.random() * donorCount);
      if (!used[idx]) { used[idx] = true; refs.push(idx); }
      guard++;
    }
    return refs;
  }
  // Persist (or clear) the shared donor table for the current queue. The player
  // reads this to resolve each item's borrowRefs back to funscriptLinks.
  function saveBorrowDonors(donors) {
    try {
      if (donors && donors.length) localStorage.setItem(BORROW_DONORS_KEY, JSON.stringify(donors));
      else localStorage.removeItem(BORROW_DONORS_KEY);
    } catch (e) { console.warn('[FunLib] failed to store borrow donors:', e); }
  }

  // ===== BUILD SHUFFLE / PLAY-ALL QUEUES =====
  // Filtering, borrow refs, dedupe and ordering live in queue-builder.js so the
  // phone remote builds identical queues. These only assemble the spec from the
  // sidebar flags, persist the result and open the player.
  var QB_MISSING_TOAST = 'queue-builder.js not loaded — hard refresh (Ctrl+F5)';

  function buildQueueSpec(source, mode, sortKey, shuffle) {
    return {
      source: source,
      mode: mode,
      sortKey: sortKey,
      shuffle: shuffle,
      videoFilter: shuffleVideoFilter,
      axisNames: axisNamesFilter,
      axisNamesMode: axisNamesMode,
      requireScript: true,
      dedupe: shuffleDedupe,
      deprioritize: shuffleDeprioritize,
      history: shuffleDeprioritize ? getPlayHistory() : [],
      borrow: borrowMultiAxis,
      borrowPoolSize: BORROW_POOL_SIZE,
      donorPool: allVideosList
    };
  }

  // Random multi-axis is on but the library has no multi-axis donors: warn like before.
  function warnIfNoDonors() {
    if (borrowMultiAxis && collectDonors(allVideosList).length === 0) {
      showToast('Random multi-axis: no multi-axis donors found, playing as-is');
    }
  }

  // Rows a Shuffle / Play All queue is built from. When the library page has
  // filters active (tags include / exclude, category, search, title words…)
  // it is that filter's result — the same rows the grid shows — otherwise the
  // whole library. window.FunLibFilter is set by library.js; on /legacy it is
  // missing and the whole library is used as before.
  function pageFilter() {
    var f = window.FunLibFilter;
    return f && typeof f.active === 'function' && f.active() ? f : null;
  }
  function queueCandidates() {
    var f = pageFilter();
    if (!f) return Promise.resolve({ rows: allVideosList, filtered: false });
    var p = f.params();
    p.set('nocookie', '1');
    p.set('slim', '1');
    p.set('limit', '0');
    return fetch('/api/videos?' + p.toString())
      .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function(d) { return { rows: (d && d.videos) || [], filtered: true }; })
      .catch(function() { showToast('Filter query failed, using the whole library'); return { rows: allVideosList, filtered: false }; });
  }
  // The player tab has to be opened inside the click (popup blockers), but the
  // filtered rows arrive later: open it blank first, navigate once the queue
  // is saved, close it when there is nothing to play.
  function openPlayerWhenBuilt(build, url) {
    var win = pageFilter() ? _origOpen.call(window, 'about:blank', '_blank') : null;
    queueCandidates().then(function(c) {
      var ok = build(c);
      if (!ok) { if (win) { try { win.close(); } catch (e) {} } return; }
      if (win) win.location.href = url; else _origOpen.call(window, url, '_blank');
    });
  }

  // mode: 'all' | 'multi' | 'single'
  function buildShuffleQueue(mode) {
    var qb = getQueueBuilder();
    if (!qb) { showToast(QB_MISSING_TOAST); return; }
    warnIfNoDonors();
    openPlayerWhenBuilt(function(c) {
      var res = qb.buildQueue(c.rows, buildQueueSpec('shuffle', mode, null, true));
      if (res.items.length === 0) { showToast('No videos available for this mode' + (c.filtered ? ' with the current filters' : '')); return false; }
      saveBorrowDonors(res.donors);
      saveQueue(res.items);
      showToast('Queue: ' + res.items.length + ' videos (' + mode + (c.filtered ? ', current filters' : '') + ')');
      return true;
    }, '/player/?queue=1&shuffle=1');
  }

  // sortKey: 'dateAdded' (newest importDate first) | 'name' (threadName A→Z)
  // Axis filter comes from playAllAxis: 'all' | 'multi' | 'single'
  function buildPlayAllQueue(sortKey) {
    var qb = getQueueBuilder();
    if (!qb) { showToast(QB_MISSING_TOAST); return; }
    warnIfNoDonors();
    openPlayerWhenBuilt(function(c) {
      var res = qb.buildQueue(c.rows, buildQueueSpec('playall', playAllAxis, sortKey, false));
      saveBorrowDonors(res.donors);
      if (res.items.length === 0) { showToast('No videos available for this filter' + (c.filtered ? ' with the current filters' : '')); return false; }
      saveQueue(res.items);
      var axisLabel = playAllAxis === 'multi' ? 'multi-axis' : (playAllAxis === 'single' ? 'single-axis' : 'all axes');
      var sortLabel = sortKey === 'name' ? 'by name' : 'by date added';
      showToast('Queue: ' + res.items.length + ' videos (' + sortLabel + ', ' + axisLabel + (c.filtered ? ', current filters' : '') + ')');
      return true;
    }, '/player/?queue=1');
  }

  // ===== HISTORY PANEL =====
  function toggleHistoryPanel() {
    historyPanelOpen = !historyPanelOpen;
    if (historyPanelOpen && playlistPanelOpen) togglePlaylistPanel();
    if (historyPanelOpen && settingsPanelOpen) toggleSettingsPanel();
    var panel = document.getElementById('erodeck-history-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'erodeck-history-panel';
      panel.setAttribute('style', [
        'position:fixed', 'top:0', 'left:-360px', 'width:360px', 'height:100vh',
        'background:#141414', 'border-left:1px solid #2a2a2a', 'z-index:100004',
        'transition:left 0.25s ease', 'overflow-y:auto',
        'display:flex', 'flex-direction:column',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'font-size:13px', 'color:#e0e0e0'
      ].join(';'));
      document.body.appendChild(panel);
    }
    panel.style.left = historyPanelOpen ? '256px' : '-360px';
    if (historyPanelOpen) renderHistoryPanel();
  }

  function renderHistoryPanel() {
    var panel = document.getElementById('erodeck-history-panel');
    if (!panel) return;
    var history = getPlayHistory();
    var histBtnStyle = 'flex-shrink:0;width:26px;height:24px;border-radius:5px;border:1px solid #2a2a2a;background:#1e1e1e;cursor:pointer;font-size:12px;padding:0;';
    var html = '<div style="padding:14px 16px;border-bottom:1px solid #2a2a2a;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">';
    html += '<span style="font-size:15px;font-weight:600">Play History</span>';
    html += '<div style="display:flex;gap:6px">';
    html += '<button id="erodeck-hist-clear" style="padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#ef4444;cursor:pointer;font-size:12px">Clear</button>';
    html += '<button id="erodeck-hist-close" style="padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:12px">Close</button>';
    html += '</div></div>';
    if (history.length === 0) {
      html += '<div style="padding:40px 16px;text-align:center;color:#888">No history yet</div>';
    } else {
      html += '<div style="flex:1;overflow-y:auto;padding:8px">';
      for (var i = 0; i < history.length; i++) {
        var h = history[i];
        html += '<div style="display:flex;align-items:center;gap:8px;padding:6px 4px;border-bottom:1px solid #2a2a2a;font-size:12px">';
        html += '<span style="color:#888;width:24px;text-align:right;flex-shrink:0">' + (i + 1) + '</span>';
        if (h.thumbnailUrl) {
          html += '<img src="' + escapeHtml(h.thumbnailUrl) + '" style="width:40px;height:28px;object-fit:cover;border-radius:3px;flex-shrink:0" onerror="this.style.display=\'none\'">';
        }
        html += '<span class="erodeck-hist-title" data-id="' + escapeHtml(h.id) + '" title="Open in player" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer">' + escapeHtml(h.title) + '</span>';
        html += '<span style="color:#888;font-size:11px;flex-shrink:0">' + formatTimeAgo(h.timestamp) + '</span>';
        var fav = favStateFor(h.id);
        html += '<button class="erodeck-hist-play" data-id="' + escapeHtml(h.id) + '" title="Open in player" style="' + histBtnStyle + 'color:#a5b4fc">&#9654;</button>';
        html += '<button class="erodeck-hist-fav" data-id="' + escapeHtml(h.id) + '" title="Favorite" style="' + histBtnStyle + (fav ? 'color:#f43f5e' : 'color:#71717a') + '">' + (fav ? '&#9829;' : '&#9825;') + '</button>';
        html += '<button class="erodeck-hist-del" data-id="' + escapeHtml(h.id) + '" title="Remove from history" style="' + histBtnStyle + 'color:#71717a">&#10005;</button>';
        html += '</div>';
      }
      html += '</div>';
    }
    panel.innerHTML = html;
    panel.querySelector('#erodeck-hist-close').addEventListener('click', toggleHistoryPanel);
    panel.querySelector('#erodeck-hist-clear').addEventListener('click', function() {
      if (!confirm('Clear all play history?')) return;
      clearPlayHistory();
      renderHistoryPanel();
    });
    function openInPlayer(id) { _origOpen.call(window, '/player/?id=' + encodeURIComponent(id), '_blank'); }
    Array.prototype.forEach.call(panel.querySelectorAll('.erodeck-hist-title, .erodeck-hist-play'), function(el) {
      el.addEventListener('click', function() { openInPlayer(el.getAttribute('data-id')); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('.erodeck-hist-del'), function(el) {
      el.addEventListener('click', function() { removeFromPlayHistory(el.getAttribute('data-id')); renderHistoryPanel(); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('.erodeck-hist-fav'), function(el) {
      var id = el.getAttribute('data-id');
      // unknown state (a hidden variant row): look it up once so the heart is right
      if (favStateFor(id) === null) {
        fetch('/api/videos/' + encodeURIComponent(id) + '/detail').then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
          if (!d) return;
          favStateById[id] = !!d.isFavorite;
          el.innerHTML = d.isFavorite ? '&#9829;' : '&#9825;';
          el.style.color = d.isFavorite ? '#f43f5e' : '#71717a';
        }).catch(function() {});
      }
      el.addEventListener('click', function() {
        el.disabled = true;
        fetch('/api/videos/' + encodeURIComponent(id) + '/favorite', { method: 'POST' })
          .then(function(r) { return r.json(); })
          .then(function(d) {
            var on = d.isFavorite === 1 || d.isFavorite === true;
            favStateById[id] = on;
            for (var i = 0; i < allVideosList.length; i++) if (allVideosList[i].id === id) allVideosList[i].isFavorite = on;
            el.innerHTML = on ? '&#9829;' : '&#9825;';
            el.style.color = on ? '#f43f5e' : '#71717a';
            showToast(on ? 'Added to favorites' : 'Removed from favorites');
          })
          .catch(function() { showToast('Favorite failed'); })
          .then(function() { el.disabled = false; });
      });
    });
  }

  // ===== 8. FOLDER MANAGEMENT =====
  var settingsPanelOpen = false;

  function toggleSettingsPanel() {
    settingsPanelOpen = !settingsPanelOpen;
    // Close playlists if open
    if (settingsPanelOpen && playlistPanelOpen) togglePlaylistPanel();
    var panel = document.getElementById('erodeck-settings-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'erodeck-settings-panel';
      panel.setAttribute('style', [
        'position:fixed', 'top:0', 'left:-380px', 'width:380px', 'height:100vh',
        'background:#141414', 'border-left:1px solid #2a2a2a', 'z-index:100003',
        'transition:left 0.25s ease', 'overflow-y:auto',
        'display:flex', 'flex-direction:column',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'font-size:13px', 'color:#e0e0e0'
      ].join(';'));
      document.body.appendChild(panel);
    }
    // Position next to sidebar (256px = w-64)
    panel.style.left = settingsPanelOpen ? '256px' : '-380px';
    if (settingsPanelOpen) renderSettingsPanel();
  }

  function renderSettingsPanel() {
    var panel = document.getElementById('erodeck-settings-panel');
    if (!panel) return;
    panel.innerHTML = '<div style="padding:14px 16px;border-bottom:1px solid #2a2a2a;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">'
      + '<span style="font-size:15px;font-weight:600">Media Folders</span>'
      + '<button id="erodeck-settings-close" style="padding:4px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:12px">Close</button>'
      + '</div>'
      + '<div id="erodeck-folders-list" style="flex:1;overflow-y:auto;padding:12px 16px"><div style="color:#888;padding:20px 0;text-align:center">Loading...</div></div>'
      + '<div style="padding:12px 16px;border-top:1px solid #2a2a2a;flex-shrink:0">'
      + '<div style="display:flex;gap:8px;margin-bottom:10px">'
      + '<input id="erodeck-folder-input" type="text" placeholder="Enter folder path..." style="flex:1;padding:8px 10px;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;font-size:13px;font-family:inherit;outline:none">'
      + '<button id="erodeck-folder-add" style="padding:8px 14px;border-radius:6px;border:1px solid #2a2a2a;background:#6366f1;color:#fff;cursor:pointer;font-size:12px;white-space:nowrap">Add</button></div>'
      + '<label id="erodeck-orphan-label" style="display:flex;align-items:center;gap:8px;margin-bottom:10px;cursor:pointer;font-size:13px;color:#e0e0e0;user-select:none">'
      + '<input type="checkbox" id="erodeck-orphan-toggle" style="accent-color:#8b5cf6;width:16px;height:16px">'
      + '<span>Import orphan scripts <span style="font-size:11px;color:#888">(funscripts without matching video)</span></span></label>'
      + '<label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;cursor:pointer;font-size:13px;color:#e0e0e0;user-select:none">'
      + '<input type="checkbox" id="erodeck-autosync-toggle" style="accent-color:#8b5cf6;width:16px;height:16px">'
      + '<span>Auto-sync <span style="font-size:11px;color:#888">(scan by itself when works are added or removed)</span></span></label>'
      + '<button id="erodeck-scan-all" style="width:100%;padding:10px 0;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#e0e0e0;cursor:pointer;font-size:13px;font-weight:500">Scan All Folders</button>'
      + '<div id="erodeck-scan-status" style="font-size:11px;color:#888;margin-top:8px;text-align:center">Status: Idle</div>'
      + '<div id="erodeck-autosync-status" style="font-size:11px;color:#888;margin-top:4px;text-align:center"></div></div>';
    panel.querySelector('#erodeck-settings-close').addEventListener('click', toggleSettingsPanel);
    panel.querySelector('#erodeck-folder-add').addEventListener('click', function() { var v = document.getElementById('erodeck-folder-input').value.trim(); if (v) addFolder(v); });
    panel.querySelector('#erodeck-folder-input').addEventListener('keydown', function(e) { if (e.key === 'Enter') { var v = e.target.value.trim(); if (v) addFolder(v); } });
    panel.querySelector('#erodeck-scan-all').addEventListener('click', function() { doScanFolder(null); });

    // Load orphan scripts toggle state from server settings
    fetch('/api/settings').then(function(r) { return r.json(); }).then(function(s) {
      var cb = document.getElementById('erodeck-orphan-toggle');
      if (cb) cb.checked = !!s.importOrphanScripts;
    }).catch(function() {});
    panel.querySelector('#erodeck-orphan-toggle').addEventListener('change', function() {
      var checked = this.checked;
      fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ importOrphanScripts: checked }) })
        .then(function() { showToast(checked ? 'Orphan script import enabled' : 'Orphan script import disabled'); })
        .catch(function() { showToast('Failed to save setting'); });
    });
    panel.querySelector('#erodeck-autosync-toggle').addEventListener('change', function() {
      var checked = this.checked;
      fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoSync: checked }) })
        .then(function() { showToast(checked ? 'Auto-sync on' : 'Auto-sync off'); loadAutoSyncStatus(); })
        .catch(function() { showToast('Failed to save setting'); });
    });
    loadAutoSyncStatus();

    loadFolders();
  }

  // Folder watcher state (server.js auto-sync): toggle + one status line
  function loadAutoSyncStatus() {
    if (!document.getElementById('erodeck-autosync-status')) return;
    fetch('/api/library/sync', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(s) {
      var cb = document.getElementById('erodeck-autosync-toggle');
      if (cb) cb.checked = !!s.enabled;
      var el = document.getElementById('erodeck-autosync-status');
      if (!el) return;
      if (!s.enabled) { el.textContent = 'Auto-sync off — use Scan after adding works'; return; }
      var n = (s.watching || []).length, total = (s.folders || []).length;
      var text = 'Watching ' + n + ' of ' + total + ' folder' + (total === 1 ? '' : 's');
      if (s.running) text += ' · syncing…';
      else if (s.pending) text += ' · change seen, syncing soon';
      else if (s.last) {
        var t = new Date(s.last.at);
        text += ' · last sync ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0')
          + (s.last.imported ? ' (+' + s.last.imported + ')' : '') + (s.last.removed ? ' (−' + s.last.removed + ')' : '');
      }
      el.textContent = text;
    }).catch(function() {});
  }

  function loadFolders() {
    fetch('/api/folders').then(function(r) { return r.json(); }).then(function(data) { renderFolderList(data.folders || []); })
    .catch(function() { var l = document.getElementById('erodeck-folders-list'); if (l) l.innerHTML = '<div style="color:#ef4444;padding:10px">Error loading folders</div>'; });
  }

  function renderFolderList(folders) {
    var list = document.getElementById('erodeck-folders-list');
    if (!list) return;
    if (folders.length === 0) { list.innerHTML = '<div style="color:#888;padding:20px 0;text-align:center">No folders configured</div>'; return; }
    var html = '';
    for (var i = 0; i < folders.length; i++) {
      html += '<div style="background:#1e1e1e;border:1px solid #2a2a2a;border-radius:8px;padding:10px 12px;margin-bottom:8px">';
      html += '<div style="font-size:12px;color:#888;margin-bottom:2px">Folder ' + i + '</div>';
      html += '<div style="font-size:13px;margin-bottom:8px;word-break:break-all">' + escapeHtml(folders[i]) + '</div>';
      html += '<div style="display:flex;gap:6px">';
      html += '<button data-action="scan" data-folder="' + escapeHtml(folders[i]) + '" style="flex:1;padding:5px 0;border-radius:6px;border:1px solid #2a2a2a;background:#6366f1;color:#fff;cursor:pointer;font-size:12px">Scan</button>';
      html += '<button data-action="remove" data-folder="' + escapeHtml(folders[i]) + '" style="flex:1;padding:5px 0;border-radius:6px;border:1px solid #2a2a2a;background:#1e1e1e;color:#ef4444;cursor:pointer;font-size:12px">Remove</button>';
      html += '</div></div>';
    }
    list.innerHTML = html;
    list.querySelectorAll('button[data-action]').forEach(function(btn) {
      btn.addEventListener('click', function(e) { e.stopPropagation(); if (btn.dataset.action === 'scan') doScanFolder(btn.dataset.folder); else if (btn.dataset.action === 'remove') removeFolder(btn.dataset.folder); });
    });
  }

  function setStatus(msg) { var el = document.getElementById('erodeck-scan-status'); if (el) el.textContent = 'Status: ' + msg; }

  function addFolder(folderPath) {
    setStatus('Adding...');
    fetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: folderPath }) })
    .then(function(r) { return r.json(); }).then(function(data) {
      if (data.error) { setStatus('Error: ' + data.error); showToast('Error: ' + data.error); }
      else { document.getElementById('erodeck-folder-input').value = ''; renderFolderList(data.folders || []); setStatus('Folder added'); showToast('Folder added'); }
    }).catch(function() { setStatus('Error adding folder'); });
  }

  function removeFolder(folderPath) {
    if (!confirm('Remove folder?\n\n' + folderPath)) return;
    setStatus('Removing...');
    fetch('/api/folders', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: folderPath }) })
    .then(function(r) { return r.json(); }).then(function(data) {
      if (data.error) { setStatus('Error: ' + data.error); } else { renderFolderList(data.folders || []); setStatus('Removed'); showToast('Folder removed'); }
    }).catch(function() { setStatus('Error'); });
  }

  function doScanFolder(folderPath) {
    var label = folderPath ? folderPath.split('\\').pop().split('/').pop() : 'all folders';
    setStatus('Scanning ' + label + '...');
    showToast('Scanning ' + label + '...');
    fetch('/api/folders/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: folderPath ? JSON.stringify({ path: folderPath }) : '{}' })
    .then(function(r) { return r.json(); }).then(function(data) {
      if (data.error) { setStatus('Error: ' + data.error); showToast('Scan error'); }
      else { var msg = data.imported + ' imported, ' + data.skipped + ' skipped' + (data.removed ? ', ' + data.removed + ' removed' : ''); setStatus(msg); showToast('Scan: ' + msg); if (data.imported > 0 || data.removed > 0) loadVideoData(); }
    }).catch(function() { setStatus('Scan failed'); showToast('Scan failed'); });
  }

  // ===== 9. CUSTOM SORT CONTROLS =====
  function findVideoGrid() {
    var candidates = document.querySelectorAll('[class*="gap-6"]');
    for (var i = 0; i < candidates.length; i++) {
      var cls = candidates[i].className || '';
      if (typeof cls === 'string' && cls.indexOf('grid') !== -1 && cls.indexOf('grid-cols') !== -1) {
        return candidates[i];
      }
    }
    return null;
  }

  function detectItemsPerPage() {
    if (itemsPerPage > 0) return;
    var grid = findVideoGrid();
    if (grid) {
      var count = 0;
      for (var i = 0; i < grid.children.length; i++) {
        if (grid.children[i].nodeType === 1) count++;
      }
      if (count > 0) itemsPerPage = count;
    }
    if (itemsPerPage <= 0) itemsPerPage = 24;
  }

  var sortOrderMap = {};

  function performGlobalSort(resetPage) {
    if (allVideosList.length === 0) return;
    sortedVideos = allVideosList.slice();

    if (currentSort === 'random') {
      for (var i = sortedVideos.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var tmp = sortedVideos[i]; sortedVideos[i] = sortedVideos[j]; sortedVideos[j] = tmp;
      }
    } else {
      sortedVideos.sort(function(a, b) {
        var va, vb, cmp;
        switch (currentSort) {
          case 'title':
            va = (a.threadName || '').toLowerCase();
            vb = (b.threadName || '').toLowerCase();
            cmp = va.localeCompare(vb);
            return sortDescending ? -cmp : cmp;
          case 'datePosted':
            va = a.threadPostDate || '';
            vb = b.threadPostDate || '';
            cmp = va.localeCompare(vb);
            return sortDescending ? -cmp : cmp;
          case 'favorites':
            va = a.isFavorite || 0;
            vb = b.isFavorite || 0;
            return sortDescending ? vb - va : va - vb;
          case 'duration':
            va = videoDurationMap[a.id] || 0;
            vb = videoDurationMap[b.id] || 0;
            return sortDescending ? vb - va : va - vb;
          case 'dateAdded':
          default:
            va = a.importDate || '';
            vb = b.importDate || '';
            cmp = va.localeCompare(vb);
            return sortDescending ? -cmp : cmp;
        }
      });
    }

    // Build order map: videoId -> sort position
    sortOrderMap = {};
    for (var i = 0; i < sortedVideos.length; i++) {
      sortOrderMap[sortedVideos[i].id] = i;
    }

    applySort();
  }

  // Tag grid items with video IDs (synchronous, for sorting)
  function tagGridItems(grid) {
    var imgs = grid.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var src = imgs[i].getAttribute('src') || '';
      if (!src.includes('/svg/') && !src.includes('/thumbnails/') && !src.includes('/placeholders/')) continue;
      var videoData = videoDataMap[src];
      if (!videoData) {
        for (var key in videoDataMap) {
          if (!key.startsWith('video:') && src && src.includes(key.split('/').pop())) {
            videoData = videoDataMap[key];
            break;
          }
        }
      }
      if (!videoData) continue;
      var gridItem = findGridItem(imgs[i]);
      if (gridItem && !gridItem.hasAttribute('data-erodeck-id')) {
        gridItem.setAttribute('data-erodeck-id', videoData.id);
        var fLinks = videoData.funscriptLinks || {};
        gridItem.setAttribute('data-has-script', Object.keys(fLinks).length > 0 ? '1' : '0');
      }
    }
  }

  // Reorder existing React grid items in-place (no custom cards)
  function applySort() {
    var origGrid = findVideoGrid();
    if (!origGrid) return;

    // Ensure grid items are tagged with video IDs
    tagGridItems(origGrid);

    // Collect grid item elements
    var items = [];
    for (var i = 0; i < origGrid.children.length; i++) {
      var el = origGrid.children[i];
      if (el.nodeType === 1) items.push(el);
    }
    if (items.length === 0) return;

    // Apply no-script filter (show/hide)
    for (var i = 0; i < items.length; i++) {
      if (noScriptFilterActive) {
        var hasScript = items[i].getAttribute('data-has-script');
        items[i].style.display = hasScript === '1' ? 'none' : '';
      } else {
        items[i].style.display = '';
      }
    }

    // Apply sort via CSS order property (React won't undo inline styles)
    for (var i = 0; i < items.length; i++) {
      var id = items[i].getAttribute('data-erodeck-id');
      var order = (id && sortOrderMap[id] !== undefined) ? sortOrderMap[id] : 999999;
      items[i].style.order = order;
    }
  }

  function initSortControls() {
    function tryAttachSort() {
      if (document.getElementById('erodeck-sort-controls')) return;

      var sortLabel = null;
      var allSpans = document.querySelectorAll('span');
      for (var i = 0; i < allSpans.length; i++) {
        if (allSpans[i].textContent.trim() === 'Sort by:') {
          sortLabel = allSpans[i];
          break;
        }
      }
      if (!sortLabel) { setTimeout(tryAttachSort, 500); return; }

      var parent = sortLabel.parentElement;
      if (!parent) { setTimeout(tryAttachSort, 500); return; }

      var origButton = parent.querySelector('button[aria-haspopup]');

      // Hide originals
      sortLabel.style.display = 'none';
      if (origButton) origButton.style.display = 'none';

      // Build custom controls
      var wrapper = document.createElement('div');
      wrapper.id = 'erodeck-sort-controls';
      wrapper.setAttribute('style', 'display:flex;align-items:center;gap:8px;');

      var label = document.createElement('span');
      label.textContent = 'Sort by:';
      label.setAttribute('style', 'font-size:14px;color:#9ca3af;white-space:nowrap;');

      var select = document.createElement('select');
      select.id = 'erodeck-sort-select';
      var opts = [
        ['dateAdded', 'Date Added'],
        ['title', 'Title'],
        ['datePosted', 'Date Posted'],
        ['favorites', 'Favorites'],
        ['duration', 'Duration'],
        ['random', 'Random'],
      ];
      for (var j = 0; j < opts.length; j++) {
        var opt = document.createElement('option');
        opt.value = opts[j][0];
        opt.textContent = opts[j][1];
        if (opts[j][0] === currentSort) opt.selected = true;
        select.appendChild(opt);
      }
      select.setAttribute('style', [
        '-webkit-appearance:none', 'appearance:none',
        'background:#1a1a2e',
        'border:1px solid #374151',
        'color:#e5e7eb',
        'color-scheme:dark',
        'padding:6px 30px 6px 12px',
        'border-radius:6px',
        'font-size:14px',
        'font-family:inherit',
        'cursor:pointer',
        'outline:none',
        'min-width:140px',
        'height:36px',
        "background-image:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%239ca3af' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
        'background-repeat:no-repeat',
        'background-position:right 10px center',
      ].join(';'));

      var toggleBtn = document.createElement('button');
      toggleBtn.id = 'erodeck-sort-dir';
      toggleBtn.innerHTML = sortDescending ? '&#9660;' : '&#9650;';
      toggleBtn.title = sortDescending ? 'Descending' : 'Ascending';
      toggleBtn.setAttribute('style', [
        'background:#1a1a2e',
        'border:1px solid #374151',
        'color:#e5e7eb',
        'width:36px',
        'height:36px',
        'border-radius:6px',
        'cursor:pointer',
        'font-size:14px',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'transition:all 0.15s',
        'flex-shrink:0',
      ].join(';'));
      function updateToggleBtn() {
        if (currentSort === 'random') {
          toggleBtn.innerHTML = '&#128256;';
          toggleBtn.title = 'Re-shuffle';
        } else {
          toggleBtn.innerHTML = sortDescending ? '&#9660;' : '&#9650;';
          toggleBtn.title = sortDescending ? 'Descending' : 'Ascending';
        }
      }
      updateToggleBtn();
      toggleBtn.addEventListener('mouseenter', function() { toggleBtn.style.borderColor = '#6366f1'; });
      toggleBtn.addEventListener('mouseleave', function() { toggleBtn.style.borderColor = '#374151'; });

      wrapper.appendChild(label);
      wrapper.appendChild(select);
      wrapper.appendChild(toggleBtn);
      parent.appendChild(wrapper);

      select.addEventListener('change', function() {
        currentSort = select.value;
        localStorage.setItem('erodeck_sort', currentSort);
        document.cookie = 'erodeck_sort=' + encodeURIComponent(currentSort) + ';path=/';
        document.cookie = 'erodeck_order=' + (sortDescending ? 'desc' : 'asc') + ';path=/';
        if (currentSort === 'random') {
          var seed = String(Math.floor(Math.random() * 999999) + 1);
          localStorage.setItem('erodeck_random_seed', seed);
          document.cookie = 'erodeck_random_seed=' + seed + ';path=/';
        }
        updateToggleBtn();
        location.reload();
      });

      toggleBtn.addEventListener('click', function() {
        if (currentSort === 'random') {
          // Re-shuffle: new seed → reload
          var seed = String(Math.floor(Math.random() * 999999) + 1);
          localStorage.setItem('erodeck_random_seed', seed);
          document.cookie = 'erodeck_random_seed=' + seed + ';path=/';
        } else {
          sortDescending = !sortDescending;
          localStorage.setItem('erodeck_sort_desc', String(sortDescending));
          document.cookie = 'erodeck_order=' + (sortDescending ? 'desc' : 'asc') + ';path=/';
        }
        location.reload();
      });

      // Watch for React re-renders
      var sortObserver = new MutationObserver(function() {
        if (!parent.querySelector('#erodeck-sort-controls')) {
          sortObserver.disconnect();
          setTimeout(tryAttachSort, 200);
        }
      });
      sortObserver.observe(parent, { childList: true, subtree: true });

      console.log('[FunLib inject.js] sort controls attached');
    }

    tryAttachSort();
  }

  // ===== 10. SIDEBAR INTEGRATION =====
  function initSidebar() {
    // Add CSS
    var style = document.createElement('style');
    style.textContent = [
      '@keyframes erodeck-toast-fade { 0% { opacity: 1; } 70% { opacity: 1; } 100% { opacity: 0; } }',
      '#erodeck-toolbar button { display:flex; align-items:center; gap:8px; width:100%; padding:8px 12px; border:none; background:none; color:#a1a1aa; cursor:pointer; font-size:13px; border-radius:6px; transition:all 0.15s; text-align:left; font-family:inherit; }',
      '#erodeck-toolbar button:hover { background:hsl(240 3.7% 15.9%); color:#e0e0e0; }',
      '#erodeck-toolbar button.active { background:#6366f1; color:#fff; }',
      '#erodeck-toolbar .ed-sep { height:1px; background:hsl(240 3.7% 15.9%); margin:6px 0; }',
      '#erodeck-toolbar .ed-badge { min-width:18px; height:18px; border-radius:9px; background:#ef4444; color:#fff; font-size:10px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; padding:0 4px; margin-left:auto; }',
    ].join('\n');
    document.head.appendChild(style);

    // Wait for the REAL left sidebar (not the video grid which also has .sidebar-scrollbar)
    function tryAttach() {
      // Find the .sidebar-scrollbar that has w-64 (the left sidebar, not the video grid)
      var sidebar = null;
      var candidates = document.querySelectorAll('.sidebar-scrollbar');
      for (var i = 0; i < candidates.length; i++) {
        if ((candidates[i].className || '').indexOf('w-64') !== -1) {
          sidebar = candidates[i];
          break;
        }
      }
      if (!sidebar) { setTimeout(tryAttach, 500); return; }

      // Wait for React hydration: the h2 heading must exist with "Filters" or "Tools" (already renamed)
      var filtersH2 = sidebar.querySelector('h2');
      if (!filtersH2) { setTimeout(tryAttach, 500); return; }
      var h2Text = filtersH2.textContent.trim();
      if (h2Text !== 'Filters' && h2Text !== 'Tools') { setTimeout(tryAttach, 500); return; }

      // Already attached?
      if (sidebar.querySelector('#erodeck-toolbar')) return;

      // Rename "Filters" to "Tools"
      filtersH2.textContent = 'Tools';

      // Create our toolbar section
      var toolbar = document.createElement('div');
      toolbar.id = 'erodeck-toolbar';
      toolbar.setAttribute('style', 'padding:12px;border-bottom:1px solid hsl(240 3.7% 15.9%);margin-bottom:12px;');

      toolbar.innerHTML = [
        '<div style="font-size:11px;font-weight:600;color:#71717a;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px;padding:0 4px">FunLib</div>',
        '<button id="ed-device-btn" title="Pair / unpair OSR device"><span style="font-size:15px">&#9889;</span> Device <span id="ed-device-dot" style="width:8px;height:8px;border-radius:50%;background:#ef4444;display:inline-block;margin-left:4px"></span><span id="ed-device-label" style="font-size:11px;color:#a1a1aa;margin-left:2px">Not paired</span></button>',
        '<button id="ed-queue-btn"><span style="font-size:14px">&#9654;</span> Play Queue <span id="ed-queue-badge" class="ed-badge" style="display:none">0</span></button>',
        '<button id="ed-playlists-btn"><span style="font-size:14px">&#9835;</span> Playlists</button>',
        '<div class="ed-sep"></div>',
        '<div id="ed-shuffle-wrap" style="position:relative">',
        '<button id="ed-shuffle-btn"><span style="font-size:14px">&#128256;</span> Shuffle <span style="font-size:10px;opacity:0.6">&#9660;</span></button>',
        '<div id="ed-shuffle-menu" style="display:none;position:absolute;left:0;right:0;top:100%;margin-top:2px;background:#1a1a2e;border:1px solid #333;border-radius:6px;padding:4px 0;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,0.5)"></div>',
        '</div>',
        '<div id="ed-playall-wrap" style="position:relative">',
        '<button id="ed-playall-btn"><span style="font-size:14px">&#9654;</span> Play All <span style="font-size:10px;opacity:0.6">&#9660;</span></button>',
        '<div id="ed-playall-menu" style="display:none;position:absolute;left:0;right:0;top:100%;margin-top:2px;background:#1a1a2e;border:1px solid #333;border-radius:6px;padding:4px 0;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,0.5)"></div>',
        '</div>',
        '<button id="ed-history-btn"><span style="font-size:14px">&#128336;</span> History</button>',
        '<button id="ed-trash-btn"><span style="font-size:14px">&#128465;</span> Trash</button>',
        '<button id="ed-noscript-btn"><span style="font-size:14px">&#128683;</span> No Script</button>',
        '<button id="ed-borrow-btn" title="單軸作品播放時自動生成其他軸（風格取自媒體庫）；任何播放方式都適用"><span style="font-size:14px">&#127922;</span> Random multi-axis</button>',
        '<div style="display:flex;gap:4px;padding:0 0 0 0">',
        '<button id="ed-multi-btn" style="flex:1;justify-content:center"><span style="font-size:12px">&#9733;</span> Multi</button>',
        '<button id="ed-single-btn" style="flex:1;justify-content:center"><span style="font-size:12px">&#9679;</span> Single</button>',
        '</div>',
        '<div id="ed-axes-wrap" style="position:relative">',
        '<button id="ed-axes-btn"><span style="font-size:14px">&#127899;</span> Axes <span id="ed-axes-summary" style="font-size:10px;color:#71717a;margin-left:auto;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span><span style="font-size:10px;opacity:0.6">&#9660;</span></button>',
        '<div id="ed-axes-menu" style="display:none;position:absolute;left:0;right:0;top:100%;margin-top:2px;background:#1a1a2e;border:1px solid #333;border-radius:6px;padding:4px 0;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,0.5);max-height:60vh;overflow-y:auto"></div>',
        '</div>',
        '<div class="ed-sep"></div>',
        '<button id="ed-folders-btn"><span style="font-size:14px">&#9881;</span> Folders</button>',
      ].join('');

      // Insert toolbar above Categories/Tags: find .p-4 container, walk h2 up
      // to its direct child, then insert toolbar right after that ancestor
      var innerDiv = sidebar.querySelector('.p-4');
      if (innerDiv) {
        // Walk up from h2 to find the direct child of .p-4 that contains it
        var h2Ancestor = filtersH2;
        while (h2Ancestor && h2Ancestor.parentElement !== innerDiv) {
          h2Ancestor = h2Ancestor.parentElement;
        }
        if (h2Ancestor && h2Ancestor.nextElementSibling) {
          // Insert between heading block and first content block (Categories)
          innerDiv.insertBefore(toolbar, h2Ancestor.nextElementSibling);
        } else {
          // Fallback: insert as second child of .p-4
          var firstChild = innerDiv.firstElementChild;
          if (firstChild && firstChild.nextElementSibling) {
            innerDiv.insertBefore(toolbar, firstChild.nextElementSibling);
          } else {
            innerDiv.appendChild(toolbar);
          }
        }
      } else {
        sidebar.appendChild(toolbar);
      }

      // Wire up buttons
      document.getElementById('ed-device-btn').addEventListener('click', function() {
        if (paired) doUnpairDevice(); else doPairDevice();
      });
      // Random multi-axis: one global switch (the player reads the same flag for
      // every playback path; the Shuffle / Play All checkboxes mirror it)
      var borrowBtn = document.getElementById('ed-borrow-btn');
      function syncBorrowUi() {
        if (borrowBtn) borrowBtn.classList.toggle('active', borrowMultiAxis);
        var a = document.getElementById('ed-chk-borrow'); if (a) a.textContent = borrowMultiAxis ? '\u2611' : '\u2610';
        var b = document.getElementById('ed-chk-borrow-pa'); if (b) b.textContent = borrowMultiAxis ? '\u2611' : '\u2610';
      }
      window._edSyncBorrowUi = syncBorrowUi;
      syncBorrowUi();
      if (borrowBtn) borrowBtn.addEventListener('click', function() {
        borrowMultiAxis = !borrowMultiAxis;
        localStorage.setItem('erodeck_borrow_multiaxis', borrowMultiAxis ? '1' : '0');
        syncBorrowUi();
        showToast('Random multi-axis ' + (borrowMultiAxis ? 'on' : 'off'));
      });
      document.getElementById('ed-queue-btn').addEventListener('click', function() {
        var queue = getQueue();
        if (queue.length === 0) { showToast('Queue is empty'); return; }
        _origOpen.call(window, '/player/?queue=1', '_blank');
      });
      document.getElementById('ed-playlists-btn').addEventListener('click', togglePlaylistPanel);
      // Shuffle dropdown menu
      var shuffleMenu = document.getElementById('ed-shuffle-menu');
      var chkStyle = 'display:flex;align-items:center;gap:8px;padding:7px 12px;cursor:pointer;font-size:12px;color:#e4e4e7;white-space:nowrap';
      var optStyle = 'display:block;padding:7px 12px;cursor:pointer;font-size:12px;color:#e4e4e7;border:none;background:none;width:100%;text-align:left';

      // Checkbox: Deprioritize recently played
      var depriWrap = document.createElement('div');
      depriWrap.setAttribute('style', chkStyle);
      depriWrap.innerHTML = '<span id="ed-chk-depri" style="font-size:14px">' + (shuffleDeprioritize ? '\u2611' : '\u2610') + '</span><span>Deprioritize recently played</span>';
      depriWrap.addEventListener('click', function(e) {
        e.stopPropagation();
        shuffleDeprioritize = !shuffleDeprioritize;
        localStorage.setItem('erodeck_shuffle_deprioritize', shuffleDeprioritize ? '1' : '0');
        document.getElementById('ed-chk-depri').textContent = shuffleDeprioritize ? '\u2611' : '\u2610';
      });
      shuffleMenu.appendChild(depriWrap);

      // Checkbox: Deduplicate variants
      var dedupeWrap = document.createElement('div');
      dedupeWrap.setAttribute('style', chkStyle);
      dedupeWrap.innerHTML = '<span id="ed-chk-dedupe" style="font-size:14px">' + (shuffleDedupe ? '\u2611' : '\u2610') + '</span><span>Deduplicate variants</span>';
      dedupeWrap.addEventListener('click', function(e) {
        e.stopPropagation();
        shuffleDedupe = !shuffleDedupe;
        localStorage.setItem('erodeck_shuffle_dedupe', shuffleDedupe ? '1' : '0');
        document.getElementById('ed-chk-dedupe').textContent = shuffleDedupe ? '\u2611' : '\u2610';
      });
      shuffleMenu.appendChild(dedupeWrap);

      // Checkbox: Random multi-axis (borrow axes for single-axis items)
      var borrowWrap = document.createElement('div');
      borrowWrap.setAttribute('style', chkStyle);
      borrowWrap.innerHTML = '<span id="ed-chk-borrow" style="font-size:14px">' + (borrowMultiAxis ? '☑' : '☐') + '</span><span>Random multi-axis <span style="font-size:10px;color:#888">(borrow for single-axis)</span></span>';
      borrowWrap.addEventListener('click', function(e) {
        e.stopPropagation();
        borrowMultiAxis = !borrowMultiAxis;
        localStorage.setItem('erodeck_borrow_multiaxis', borrowMultiAxis ? '1' : '0');
        document.getElementById('ed-chk-borrow').textContent = borrowMultiAxis ? '☑' : '☐';
        var pa = document.getElementById('ed-chk-borrow-pa');
        if (pa) pa.textContent = borrowMultiAxis ? '☑' : '☐';
        if (window._edSyncBorrowUi) window._edSyncBorrowUi();
      });
      shuffleMenu.appendChild(borrowWrap);

      // Checkbox: Blank-fill (synthesise L0 + Twist in the original L0's idle gaps)
      var blankFillWrap = document.createElement('div');
      blankFillWrap.setAttribute('style', chkStyle);
      blankFillWrap.innerHTML = '<span id="ed-chk-blankfill" style="font-size:14px">' + (blankFill ? '☑' : '☐') + '</span><span>Blank-fill <span style="font-size:10px;color:#888">(L0 + Twist in idle gaps)</span></span>';
      blankFillWrap.addEventListener('click', function(e) {
        e.stopPropagation();
        blankFill = !blankFill;
        localStorage.setItem('erodeck_blank_fill', blankFill ? '1' : '0');
        document.getElementById('ed-chk-blankfill').textContent = blankFill ? '☑' : '☐';
        var pa = document.getElementById('ed-chk-blankfill-pa');
        if (pa) pa.textContent = blankFill ? '☑' : '☐';
      });
      shuffleMenu.appendChild(blankFillWrap);

      // Video filter: cycle all → videoOnly → scriptOnly
      var videoFilterLabels = { all: 'All (Video + Script-only)', videoOnly: 'Video only', scriptOnly: 'Script-only' };
      var videoFilterWrap = document.createElement('div');
      videoFilterWrap.setAttribute('style', chkStyle);
      videoFilterWrap.innerHTML = '<span style="font-size:14px">\uD83C\uDFAC</span><span id="ed-vfilter-label">' + videoFilterLabels[shuffleVideoFilter] + '</span>';
      videoFilterWrap.addEventListener('click', function(e) {
        e.stopPropagation();
        var order = ['all', 'videoOnly', 'scriptOnly'];
        var idx = order.indexOf(shuffleVideoFilter);
        shuffleVideoFilter = order[(idx + 1) % order.length];
        localStorage.setItem('erodeck_shuffle_video_filter', shuffleVideoFilter);
        document.getElementById('ed-vfilter-label').textContent = videoFilterLabels[shuffleVideoFilter];
      });
      shuffleMenu.appendChild(videoFilterWrap);

      // Axis-names filter status (set via the sidebar "Axes" menu; applies here too)
      var shuffleAxesRow = document.createElement('div');
      shuffleAxesRow.setAttribute('style', chkStyle + ';color:#a78bfa');
      shuffleAxesRow.innerHTML = '<span style="font-size:14px">🎛️</span><span id="ed-shuffle-axes-label"></span>';
      shuffleAxesRow.addEventListener('click', function(e) {
        e.stopPropagation();
        shuffleMenu.style.display = 'none';
        var axm = document.getElementById('ed-axes-menu');
        if (axm) axm.style.display = 'block';
      });
      shuffleMenu.appendChild(shuffleAxesRow);
      function refreshShuffleAxesLabel() {
        var el = document.getElementById('ed-shuffle-axes-label');
        if (el) el.textContent = 'Axes: ' + axisNamesSummary();
      }

      // Separator
      var sep = document.createElement('div');
      sep.setAttribute('style', 'border-top:1px solid #333;margin:2px 0');
      shuffleMenu.appendChild(sep);

      // Shuffle options
      var shuffleOptions = [
        { label: 'Shuffle All', desc: 'All videos with scripts', mode: 'all' },
        { label: 'Shuffle Multi-axis', desc: 'Only multi-axis videos', mode: 'multi' },
        { label: 'Shuffle Single-axis', desc: 'Only single-axis videos', mode: 'single' }
      ];
      for (var si = 0; si < shuffleOptions.length; si++) {
        (function(opt) {
          var btn = document.createElement('button');
          btn.setAttribute('style', optStyle);
          btn.innerHTML = '<div style="font-weight:500">' + opt.label + '</div><div style="font-size:11px;color:#888;margin-top:1px">' + opt.desc + '</div>';
          btn.addEventListener('mouseenter', function() { btn.style.background = '#2a2a4a'; });
          btn.addEventListener('mouseleave', function() { btn.style.background = 'none'; });
          btn.addEventListener('click', function(e) {
            e.stopPropagation();
            shuffleMenu.style.display = 'none';
            buildShuffleQueue(opt.mode);
          });
          shuffleMenu.appendChild(btn);
        })(shuffleOptions[si]);
      }

      document.getElementById('ed-shuffle-btn').addEventListener('click', function(e) {
        e.stopPropagation();
        var willOpen = shuffleMenu.style.display === 'none';
        shuffleMenu.style.display = willOpen ? 'block' : 'none';
        if (willOpen) refreshShuffleAxesLabel();
      });
      refreshShuffleAxesLabel();

      // ===== Play All dropdown menu =====
      var playAllMenu = document.getElementById('ed-playall-menu');

      // Axis filter: cycle all → multi → single (single-select via 3 radio-style rows)
      var playAllAxisLabels = { all: 'All axes', multi: 'Multi-axis only', single: 'Single-axis only' };
      function renderPlayAllAxisRows() {
        var rows = playAllMenu.querySelectorAll('[data-ed-axis]');
        for (var r = 0; r < rows.length; r++) {
          var key = rows[r].getAttribute('data-ed-axis');
          rows[r].querySelector('.ed-axis-mark').textContent = (playAllAxis === key) ? '◉' : '○';
        }
      }
      var axisOrder = ['all', 'multi', 'single'];
      for (var ai = 0; ai < axisOrder.length; ai++) {
        (function(key) {
          var row = document.createElement('div');
          row.setAttribute('style', chkStyle);
          row.setAttribute('data-ed-axis', key);
          row.innerHTML = '<span class="ed-axis-mark" style="font-size:14px">' + (playAllAxis === key ? '◉' : '○') + '</span><span>' + playAllAxisLabels[key] + '</span>';
          row.addEventListener('click', function(e) {
            e.stopPropagation();
            playAllAxis = key;
            localStorage.setItem('erodeck_playall_axis', playAllAxis);
            renderPlayAllAxisRows();
          });
          playAllMenu.appendChild(row);
        })(axisOrder[ai]);
      }

      // Axis-names filter status (set via the sidebar "Axes" menu; applies here too)
      var paAxesRow = document.createElement('div');
      paAxesRow.setAttribute('style', chkStyle + ';color:#a78bfa');
      paAxesRow.innerHTML = '<span style="font-size:14px">🎛️</span><span id="ed-playall-axes-label"></span>';
      paAxesRow.addEventListener('click', function(e) {
        e.stopPropagation();
        playAllMenu.style.display = 'none';
        var axm = document.getElementById('ed-axes-menu');
        if (axm) axm.style.display = 'block';
      });
      playAllMenu.appendChild(paAxesRow);

      // Checkbox: Random multi-axis (shared state with the Shuffle menu)
      var borrowWrapPa = document.createElement('div');
      borrowWrapPa.setAttribute('style', chkStyle);
      borrowWrapPa.innerHTML = '<span id="ed-chk-borrow-pa" style="font-size:14px">' + (borrowMultiAxis ? '☑' : '☐') + '</span><span>Random multi-axis <span style="font-size:10px;color:#888">(borrow for single-axis)</span></span>';
      borrowWrapPa.addEventListener('click', function(e) {
        e.stopPropagation();
        borrowMultiAxis = !borrowMultiAxis;
        localStorage.setItem('erodeck_borrow_multiaxis', borrowMultiAxis ? '1' : '0');
        document.getElementById('ed-chk-borrow-pa').textContent = borrowMultiAxis ? '☑' : '☐';
        if (window._edSyncBorrowUi) window._edSyncBorrowUi();
        var sh = document.getElementById('ed-chk-borrow');
        if (sh) sh.textContent = borrowMultiAxis ? '☑' : '☐';
      });
      playAllMenu.appendChild(borrowWrapPa);

      // Checkbox: Blank-fill (shared state with the Shuffle menu)
      var blankFillWrapPa = document.createElement('div');
      blankFillWrapPa.setAttribute('style', chkStyle);
      blankFillWrapPa.innerHTML = '<span id="ed-chk-blankfill-pa" style="font-size:14px">' + (blankFill ? '☑' : '☐') + '</span><span>Blank-fill <span style="font-size:10px;color:#888">(L0 + Twist in idle gaps)</span></span>';
      blankFillWrapPa.addEventListener('click', function(e) {
        e.stopPropagation();
        blankFill = !blankFill;
        localStorage.setItem('erodeck_blank_fill', blankFill ? '1' : '0');
        document.getElementById('ed-chk-blankfill-pa').textContent = blankFill ? '☑' : '☐';
        var sh = document.getElementById('ed-chk-blankfill');
        if (sh) sh.textContent = blankFill ? '☑' : '☐';
      });
      playAllMenu.appendChild(blankFillWrapPa);

      function refreshPlayAllAxesLabel() {
        var el = document.getElementById('ed-playall-axes-label');
        if (el) el.textContent = 'Axes: ' + axisNamesSummary();
      }

      // Separator
      var paSep = document.createElement('div');
      paSep.setAttribute('style', 'border-top:1px solid #333;margin:2px 0');
      playAllMenu.appendChild(paSep);

      // Play options (ordered playback)
      var playAllOptions = [
        { label: 'Play by Date Added', desc: 'Newest media first', sortKey: 'dateAdded' },
        { label: 'Play by Name', desc: 'Alphabetical (A→Z)', sortKey: 'name' }
      ];
      for (var pi = 0; pi < playAllOptions.length; pi++) {
        (function(opt) {
          var btn = document.createElement('button');
          btn.setAttribute('style', optStyle);
          btn.innerHTML = '<div style="font-weight:500">' + opt.label + '</div><div style="font-size:11px;color:#888;margin-top:1px">' + opt.desc + '</div>';
          btn.addEventListener('mouseenter', function() { btn.style.background = '#2a2a4a'; });
          btn.addEventListener('mouseleave', function() { btn.style.background = 'none'; });
          btn.addEventListener('click', function(e) {
            e.stopPropagation();
            playAllMenu.style.display = 'none';
            buildPlayAllQueue(opt.sortKey);
          });
          playAllMenu.appendChild(btn);
        })(playAllOptions[pi]);
      }

      refreshPlayAllAxesLabel();
      document.getElementById('ed-playall-btn').addEventListener('click', function(e) {
        e.stopPropagation();
        var paWillOpen = playAllMenu.style.display === 'none';
        if (paWillOpen) refreshPlayAllAxesLabel();
        playAllMenu.style.display = paWillOpen ? 'block' : 'none';
      });

      document.getElementById('ed-history-btn').addEventListener('click', toggleHistoryPanel);
      document.getElementById('ed-trash-btn').addEventListener('click', toggleTrashPanel);
      document.getElementById('ed-noscript-btn').addEventListener('click', toggleNoScriptFilter);
      document.getElementById('ed-multi-btn').addEventListener('click', function() { setAxisFilter('multi'); });
      document.getElementById('ed-single-btn').addEventListener('click', function() { setAxisFilter('single'); });

      // ===== Axes ("contains axis X") dropdown menu =====
      var axesMenu = document.getElementById('ed-axes-menu');
      var axesSummaryEl = document.getElementById('ed-axes-summary');
      var axesChkStyle = 'display:flex;align-items:center;gap:8px;padding:7px 12px;cursor:pointer;font-size:12px;color:#e4e4e7;white-space:nowrap';
      function refreshAxesSummary() {
        if (axesSummaryEl) axesSummaryEl.textContent = axisNamesFilter.length ? axisNamesFilter.join(',') : '';
        var btn = document.getElementById('ed-axes-btn');
        if (btn) btn.classList.toggle('active', axisNamesFilter.length > 0);
      }
      function renderAxesMenu() {
        axesMenu.innerHTML = '';
        // Header / hint
        var hint = document.createElement('div');
        hint.setAttribute('style', 'padding:6px 12px 4px;font-size:10px;color:#71717a;line-height:1.4');
        hint.textContent = 'Show videos whose script contains:';
        axesMenu.appendChild(hint);
        // Mode toggle: ANY / ALL
        var modeWrap = document.createElement('div');
        modeWrap.setAttribute('style', 'display:flex;gap:4px;padding:4px 12px 6px');
        ['any', 'all'].forEach(function(m) {
          var b = document.createElement('button');
          b.setAttribute('style', 'flex:1;justify-content:center;padding:5px 0;border:1px solid #444;border-radius:5px;font-size:11px;cursor:pointer;background:' + (axisNamesMode === m ? '#6366f1' : 'transparent') + ';color:' + (axisNamesMode === m ? '#fff' : '#a1a1aa'));
          b.textContent = m === 'any' ? 'Match ANY' : 'Match ALL';
          b.addEventListener('click', function(e) { e.stopPropagation(); setAxisNamesMode(m); renderAxesMenu(); refreshAxesSummary(); });
          modeWrap.appendChild(b);
        });
        axesMenu.appendChild(modeWrap);
        // Separator
        var sep1 = document.createElement('div');
        sep1.setAttribute('style', 'border-top:1px solid #333;margin:2px 0');
        axesMenu.appendChild(sep1);
        // Axis checkboxes
        ALL_AXIS_LABELS.forEach(function(label) {
          var row = document.createElement('div');
          row.setAttribute('style', axesChkStyle);
          var checked = axisNamesFilter.indexOf(label) !== -1;
          row.innerHTML = '<span style="font-size:14px">' + (checked ? '☑' : '☐') + '</span><span>' + (AXIS_LABEL_DISPLAY[label] || label) + '</span>';
          row.addEventListener('click', function(e) {
            e.stopPropagation();
            toggleAxisName(label);
            renderAxesMenu();
            refreshAxesSummary();
          });
          axesMenu.appendChild(row);
        });
        // Separator + actions
        var sep2 = document.createElement('div');
        sep2.setAttribute('style', 'border-top:1px solid #333;margin:2px 0');
        axesMenu.appendChild(sep2);
        var applyBtn = document.createElement('button');
        applyBtn.setAttribute('style', 'display:block;width:100%;text-align:left;padding:7px 12px;border:none;background:none;color:#6ee7b7;cursor:pointer;font-size:12px');
        applyBtn.textContent = 'Apply to media library (reload)';
        applyBtn.addEventListener('click', function(e) { e.stopPropagation(); axesMenu.style.display = 'none'; location.reload(); });
        axesMenu.appendChild(applyBtn);
        var clearBtn = document.createElement('button');
        clearBtn.setAttribute('style', 'display:block;width:100%;text-align:left;padding:7px 12px;border:none;background:none;color:#fca5a5;cursor:pointer;font-size:12px');
        clearBtn.textContent = 'Clear axis filter';
        clearBtn.addEventListener('click', function(e) { e.stopPropagation(); clearAxisNames(); renderAxesMenu(); refreshAxesSummary(); });
        axesMenu.appendChild(clearBtn);
        var noteEl = document.createElement('div');
        noteEl.setAttribute('style', 'padding:4px 12px 6px;font-size:10px;color:#52525b;line-height:1.4');
        noteEl.textContent = 'Shuffle & Play All use this filter live (no reload needed).';
        axesMenu.appendChild(noteEl);
      }
      renderAxesMenu();
      refreshAxesSummary();
      document.getElementById('ed-axes-btn').addEventListener('click', function(e) {
        e.stopPropagation();
        axesMenu.style.display = axesMenu.style.display === 'none' ? 'block' : 'none';
      });

      document.addEventListener('click', function() {
        var smenu = document.getElementById('ed-shuffle-menu');
        if (smenu) smenu.style.display = 'none';
        var pamenu = document.getElementById('ed-playall-menu');
        if (pamenu) pamenu.style.display = 'none';
        var axmenu = document.getElementById('ed-axes-menu');
        if (axmenu) axmenu.style.display = 'none';
      });
      document.getElementById('ed-folders-btn').addEventListener('click', toggleSettingsPanel);

      // Show active state for no-script filter if persisted
      if (noScriptFilterActive) {
        var nsBtn = document.getElementById('ed-noscript-btn');
        if (nsBtn) { nsBtn.style.background = '#ef4444'; nsBtn.style.color = '#fff'; }
      }

      // Show active state for axis filter
      if (axisFilter === 'multi') {
        var mb = document.getElementById('ed-multi-btn');
        if (mb) { mb.style.background = '#6366f1'; mb.style.color = '#fff'; }
      } else if (axisFilter === 'single') {
        var sb = document.getElementById('ed-single-btn');
        if (sb) { sb.style.background = '#6366f1'; sb.style.color = '#fff'; }
      }

      updateSidebarQueueBadge();
      updateSidebarDeviceStatus();
      console.log('[FunLib inject.js] sidebar toolbar attached');

      // Watch for React re-renders that might remove our toolbar
      var sidebarObserver = new MutationObserver(function() {
        if (!sidebar.querySelector('#erodeck-toolbar')) {
          console.log('[FunLib inject.js] toolbar removed by React re-render, re-attaching...');
          sidebarObserver.disconnect();
          setTimeout(tryAttach, 200);
        }
      });
      sidebarObserver.observe(sidebar, { childList: true, subtree: true });
    }

    tryAttach();
  }

  // ===== 11. PAGINATION: SHOW MAX 10 PAGES + FIRST/LAST + TOP BAR =====
  var _edLastPage = -1;
  var _edPaginationKey = '';

  function processPagination() {
    // 1. Find the original React nav (before any DOM changes)
    var nav = document.querySelector('nav.inline-flex:not(.ed-top-nav)');
    if (!nav) return;

    // Get ONLY original React buttons (exclude our custom ones)
    var allBtns = Array.from(nav.querySelectorAll('button:not(.ed-fl-btn)'));
    if (allBtns.length < 3) return;

    var prevBtn = allBtns[0];
    var nextBtn = allBtns[allBtns.length - 1];
    var pageBtns = allBtns.slice(1, -1);
    var totalPages = pageBtns.length;
    if (totalPages <= 1) return;

    // 2. Find current page
    var currentIdx = 0;
    for (var i = 0; i < pageBtns.length; i++) {
      if (pageBtns[i].className.indexOf('text-primary-600') !== -1) {
        currentIdx = i;
        break;
      }
    }

    // 3. Skip if already processed for this exact state (prevents infinite observer loop)
    var key = currentIdx + '/' + totalPages;
    if (_edPaginationKey === key && document.querySelector('.ed-fl-btn')) return;
    _edPaginationKey = key;

    // 4. Remove old custom elements now that we know we need to rebuild
    var oldEls = document.querySelectorAll('.ed-fl-btn, .ed-top-pagination');
    for (var r = 0; r < oldEls.length; r++) oldEls[r].remove();

    // 5. Scroll to top on page change
    if (_edLastPage >= 0 && _edLastPage !== currentIdx) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    _edLastPage = currentIdx;

    // 5. Compute visible window (max 10 pages)
    var windowSize = Math.min(10, totalPages);
    var half = Math.floor(windowSize / 2);
    var start = currentIdx - half;
    var end = start + windowSize - 1;
    if (start < 0) { start = 0; end = windowSize - 1; }
    if (end >= totalPages) { end = totalPages - 1; start = Math.max(0, end - windowSize + 1); }

    // 6. Hide/show page buttons in bottom nav
    for (var j = 0; j < pageBtns.length; j++) {
      pageBtns[j].style.display = (j >= start && j <= end) ? '' : 'none';
    }

    // 7. Add First/Last buttons to bottom nav
    var btnClass = prevBtn.className.replace('rounded-l-md', '').replace('rounded-r-md', '');
    function addFlBtn(text, title, disabled, targetBtn, insertBefore) {
      var btn = document.createElement('button');
      btn.className = btnClass + ' ed-fl-btn';
      btn.textContent = text;
      btn.title = title;
      btn.style.cssText = 'font-size:16px;padding:4px 10px;';
      if (disabled) { btn.disabled = true; btn.style.opacity = '0.5'; btn.style.cursor = 'not-allowed'; }
      else { btn.addEventListener('click', function() { targetBtn.click(); }); }
      if (insertBefore) nav.insertBefore(btn, insertBefore);
      else nav.appendChild(btn);
      return btn;
    }
    addFlBtn('\u00AB', 'First page', currentIdx === 0, pageBtns[0], prevBtn);
    addFlBtn('\u00BB', 'Last page', currentIdx === totalPages - 1, pageBtns[pageBtns.length - 1], null);

    // 8. Move Previous after « and Next before »
    // Order: « Previous [pages] Next »
    var flFirst = nav.querySelector('.ed-fl-btn');
    nav.insertBefore(prevBtn, flFirst.nextSibling);
    var flLast = nav.lastChild; // » is last
    nav.insertBefore(nextBtn, flLast);

    // 9. Build top pagination bar above the grid
    buildTopPagination(pageBtns, prevBtn, nextBtn, currentIdx, totalPages, start, end, btnClass);
  }

  function buildTopPagination(pageBtns, origPrev, origNext, currentIdx, totalPages, start, end, btnClass) {
    var grid = findVideoGrid();
    if (!grid) return;
    var wrapper = document.createElement('div');
    wrapper.className = 'ed-top-pagination';
    wrapper.style.cssText = 'display:flex;justify-content:center;margin-bottom:12px;';
    var topNav = document.createElement('nav');
    topNav.className = 'ed-top-nav inline-flex rounded-md shadow-sm -space-x-px';
    wrapper.appendChild(topNav);

    var activeClass = 'text-primary-600 dark:text-primary-400 bg-primary-50 dark:bg-primary-900/20';
    var normalClass = 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600';
    var pageBaseClass = 'relative inline-flex items-center px-4 py-2 border border-gray-300 dark:border-gray-600 bg-base text-sm font-medium ';

    function makeNavBtn(text, disabled, onClick, extra) {
      var btn = document.createElement('button');
      btn.className = btnClass + (extra || '');
      btn.textContent = text;
      if (disabled) { btn.disabled = true; btn.style.opacity = '0.5'; btn.style.cursor = 'not-allowed'; }
      else if (onClick) btn.addEventListener('click', onClick);
      return btn;
    }

    // « First
    topNav.appendChild(makeNavBtn('\u00AB', currentIdx === 0, function() { pageBtns[0].click(); }, ''));
    // Previous
    topNav.appendChild(makeNavBtn('Previous', currentIdx === 0, function() { origPrev.click(); }, ''));
    // Page numbers
    for (var i = start; i <= end; i++) {
      (function(idx) {
        var btn = document.createElement('button');
        btn.className = pageBaseClass + (idx === currentIdx ? activeClass : normalClass);
        btn.textContent = idx + 1;
        if (idx !== currentIdx) btn.addEventListener('click', function() { pageBtns[idx].click(); });
        topNav.appendChild(btn);
      })(i);
    }
    // Next
    topNav.appendChild(makeNavBtn('Next', currentIdx === totalPages - 1, function() { origNext.click(); }, ''));
    // » Last
    topNav.appendChild(makeNavBtn('\u00BB', currentIdx === totalPages - 1, function() { pageBtns[pageBtns.length - 1].click(); }, ''));

    grid.parentNode.insertBefore(wrapper, grid);
  }

  // ===== REVEAL FILE LOCATION (adds item to original three-dot menu) =====
  var pendingRevealVideoId = null;
  var lastTriggerButton = null;
  var lastTriggerCard = null;

  function isMoreVerticalButton(btn) {
    if (!btn) return false;
    var svg = btn.querySelector('svg');
    if (!svg) return false;
    var circles = svg.querySelectorAll('circle');
    if (circles.length !== 3) return false;
    // Three circles aligned vertically (cx=12 for all)
    for (var i = 0; i < 3; i++) {
      if (circles[i].getAttribute('cx') !== '12') return false;
    }
    return true;
  }

  // Walk upward looking for a card-like ancestor and try to extract a video id.
  function resolveVideoIdFromElement(el) {
    if (!el) return null;
    // 1) direct closest with data-erodeck-id
    var withAttr = el.closest && el.closest('[data-erodeck-id]');
    if (withAttr) return withAttr.getAttribute('data-erodeck-id');
    // 2) walk up a few ancestors and search inside each for a thumbnail <img>
    var node = el;
    for (var depth = 0; depth < 12 && node; depth++) {
      if (node.querySelectorAll) {
        var imgs = node.querySelectorAll('img');
        for (var i = 0; i < imgs.length; i++) {
          var src = imgs[i].getAttribute('src') || '';
          if (!src) continue;
          var v = videoDataMap[src];
          if (!v && src) {
            var fname = src.split('/').pop();
            if (fname && filenameMap[fname]) v = filenameMap[fname];
          }
          if (v && v.id) return v.id;
        }
        // 3) try title text → name lookup
        var titleEl = node.querySelector('h3, h2, [class*="font-semibold"], [class*="font-medium"], [class*="truncate"]');
        if (titleEl) {
          var titleText = (titleEl.textContent || '').trim();
          if (titleText && videoDataMap['name:' + titleText]) {
            return videoDataMap['name:' + titleText].id;
          }
        }
      }
      node = node.parentElement;
    }
    return null;
  }

  function rememberTrigger(btn) {
    if (!btn) return;
    lastTriggerButton = btn;
    var card = btn.closest && btn.closest('[data-erodeck-id]');
    lastTriggerCard = card || null;
    var id = resolveVideoIdFromElement(btn);
    if (id) pendingRevealVideoId = id;
  }

  function injectRevealMenuItem(menuEl) {
    if (!menuEl || menuEl.querySelector('.erodeck-reveal-item')) return;
    var items = menuEl.querySelectorAll('[role="menuitem"]');
    if (items.length === 0) return;
    var hasEdit = false, deleteItem = null, templateItem = null;
    for (var i = 0; i < items.length; i++) {
      var txt = (items[i].textContent || '').trim();
      if (txt === 'Edit') { hasEdit = true; templateItem = items[i]; }
      else if (txt === 'Delete') { deleteItem = items[i]; }
    }
    if (!hasEdit || !deleteItem) return;
    if (!templateItem) templateItem = items[0];

    var newItem = document.createElement('div');
    newItem.className = templateItem.className;
    newItem.classList.add('erodeck-reveal-item');
    newItem.setAttribute('role', 'menuitem');
    newItem.setAttribute('tabindex', '-1');
    newItem.innerHTML = ''
      + '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-4 h-4">'
      + '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>'
      + '</svg>'
      + '<span>開啟檔案位置</span>';

    function closeMenu() {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
    }
    newItem.addEventListener('click', function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      // Resolve id at click time (not at injection time) so portal-rendered or
      // reused menus still find the right video.
      var vid = pendingRevealVideoId
        || resolveVideoIdFromElement(menuEl)
        || resolveVideoIdFromElement(lastTriggerButton)
        || (lastTriggerCard && lastTriggerCard.getAttribute && lastTriggerCard.getAttribute('data-erodeck-id'))
        || null;
      if (!vid) { showToast('No video selected'); closeMenu(); return; }
      fetch('/api/videos/' + encodeURIComponent(vid) + '/reveal', { method: 'POST' })
        .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
        .then(function(res) {
          if (res.ok) showToast('已開啟檔案位置');
          else showToast('開啟失敗：' + ((res.data && res.data.error) || '未知錯誤'));
        })
        .catch(function() { showToast('開啟失敗'); });
      closeMenu();
    });

    deleteItem.parentNode.insertBefore(newItem, deleteItem);
  }

  function startRevealMenuObserver() {
    function onTriggerEvent(e) {
      var btn = e.target && e.target.closest && e.target.closest('button');
      if (!isMoreVerticalButton(btn)) return;
      rememberTrigger(btn);
    }
    // Listen on multiple event types so we capture the trigger regardless of
    // which one the framework reacts to (mouse, pointer, touch).
    document.addEventListener('pointerdown', onTriggerEvent, true);
    document.addEventListener('mousedown', onTriggerEvent, true);
    document.addEventListener('click', onTriggerEvent, true);

    var observer = new MutationObserver(function(mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (!node || node.nodeType !== 1) continue;
          if (node.getAttribute && node.getAttribute('role') === 'menu') {
            injectRevealMenuItem(node);
          }
          if (node.querySelectorAll) {
            var menus = node.querySelectorAll('[role="menu"]');
            for (var k = 0; k < menus.length; k++) injectRevealMenuItem(menus[k]);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ===== INITIALIZATION =====
  // Self-heal: the server normally injects /player/queue-builder.js before this
  // script, but a server process that predates that change (not restarted yet)
  // only injects inject.js. The static file is still served from disk, so load
  // it ourselves; Shuffle / Play All only need it by the time the user clicks.
  function ensureQueueBuilderLoaded() {
    if (getQueueBuilder()) return;
    var existing = document.querySelector('script[src^="/player/queue-builder.js"]');
    if (existing) return;
    var s = document.createElement('script');
    s.src = '/player/queue-builder.js?v=' + Date.now();
    s.async = false;
    s.onerror = function() { console.warn('[FunLib inject.js] failed to load /player/queue-builder.js'); };
    (document.head || document.documentElement).appendChild(s);
  }
  function initAll() {
    ensureQueueBuilderLoaded();
    initDeviceCheck();
    initSidebar();
    loadVideoData();
    // library.js fires this after the server's folder watcher changed the library
    window.addEventListener('funlib-library-changed', function() { loadVideoData(); loadAutoSyncStatus(); });
    startCardObserver();
    startRevealMenuObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
