/**
 * EroDeck queue builder — the ONE place that turns library rows into a play
 * queue. Shared by the desktop library (inject.js, Shuffle / Play All) and the
 * player-side remote bridge (remote-bridge.js, phone commands) so both paths
 * build identical queues from the same preference flags.
 *
 * Pure by design: no DOM, no localStorage, no fetch. Randomness is injectable
 * (spec.rng) so results are reproducible in tests.
 *
 * UMD: window.EroDeckQueueBuilder in browsers, module.exports in Node.
 * Plain ES2017 (no optional chaining / ??) — this also runs in old WebViews.
 */
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.EroDeckQueueBuilder = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Canonical axis labels as used in funscriptLinks keys. Keep in sync with
  // inject.js and axisLabelFromSuffix() in server.js.
  var ALL_AXIS_LABELS = ['Default', 'Surge', 'Sway', 'Twist', 'Roll', 'Pitch', 'Vibe', 'Pump', 'Valve', 'Suck'];
  var AXIS_LABEL_DISPLAY = { Default: 'Default (Stroke / L0)', Surge: 'Surge (L1)', Sway: 'Sway (L2)', Twist: 'Twist (R0)', Roll: 'Roll (R1)', Pitch: 'Pitch (R2)', Vibe: 'Vibe (V0)', Pump: 'Pump (V1)', Valve: 'Valve', Suck: 'Suck' };
  var BORROW_POOL_SIZE = 3; // donors per single-axis item (Random multi-axis)

  var hasOwn = Object.prototype.hasOwnProperty;

  function firstLink(links) {
    var obj = links || {};
    return obj.Local || obj[Object.keys(obj)[0]] || '';
  }

  // "Has a playable video" — same test the library uses for the Video/Script-only filter.
  function hasVideo(v) {
    return !!firstLink(v && v.videoLinks);
  }

  // "Has at least one funscript" — queues normally require this.
  function hasScript(v) {
    var fLinks = (v && v.funscriptLinks) || {};
    return Object.keys(fLinks).length > 0;
  }

  // Row (from /api/videos/list or /api/videos) → queue item. Returns null when
  // there is neither a video nor a script to play.
  function makeVideoItem(videoData) {
    if (!videoData) return null;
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

  // Does this row's script contain the required axes? axisNames = [] → always true.
  function videoMatchesAxisNames(v, axisNames, mode) {
    if (!axisNames || !axisNames.length) return true;
    var fLinks = (v && v.funscriptLinks) || {};
    if (mode === 'all') {
      for (var i = 0; i < axisNames.length; i++) {
        if (!hasOwn.call(fLinks, axisNames[i])) return false;
      }
      return true;
    }
    for (var j = 0; j < axisNames.length; j++) {
      if (hasOwn.call(fLinks, axisNames[j])) return true;
    }
    return false;
  }

  // Variant grouping: items whose videos live in sibling folders that share a
  // name prefix (e.g. "Foo" / "Foo (4K)" / "Foo_v2") under the same parent are
  // treated as variants of one video. Script-only items all share one parent.
  function computeVariantGroups(items) {
    function getFolderName(videoUrl) {
      if (!videoUrl) return { folder: '', parent: '_scriptonly' };
      var decoded;
      try { decoded = decodeURIComponent(videoUrl); } catch (e) { decoded = videoUrl; }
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
    for (var i = 0; i < items.length; i++) {
      var info = getFolderName(items[i].videoUrl);
      var key = info.parent;
      if (!parentGroups[key]) parentGroups[key] = [];
      parentGroups[key].push({ video: items[i], folder: info.folder });
    }

    var variantGroups = []; // array of arrays
    var assigned = {}; // id -> true
    var separators = ['.', '_', ' ', '-', '('];

    for (var pKey in parentGroups) {
      if (!hasOwn.call(parentGroups, pKey)) continue;
      var group = parentGroups[pKey];
      // Sort by folder name length (shortest first) so the base name leads its group
      group.sort(function (a, b) { return a.folder.length - b.folder.length; });

      // An entry joins the group whose base folder + one separator prefixes its
      // own folder; the earliest-created such group wins. Because entries are
      // processed shortest-first, groups are created in ascending base length,
      // so "earliest group" == "shortest matching prefix". Indexing the FIRST
      // group per base lets each entry be resolved by walking its own folder
      // once (O(len)) instead of scanning every group (O(n^2) on a 6k library).
      var localGroups = []; // array of arrays of entries
      var groupByBase = new Map(); // base folder -> first group created with that base
      for (var gi = 0; gi < group.length; gi++) {
        var entry = group[gi];
        if (assigned[entry.video.id]) continue;
        var folder = entry.folder;
        var target = null;
        for (var k = 0; k < folder.length; k++) {
          if (separators.indexOf(folder.charAt(k)) === -1) continue;
          var candidate = groupByBase.get(folder.slice(0, k));
          if (candidate) { target = candidate; break; }
        }
        if (target) {
          target.push(entry);
        } else {
          target = [entry];
          localGroups.push(target);
          if (!groupByBase.has(folder)) groupByBase.set(folder, target);
        }
        assigned[entry.video.id] = true;
      }
      for (var lk = 0; lk < localGroups.length; lk++) {
        variantGroups.push(localGroups[lk].map(function (e) { return e.video; }));
      }
    }

    return variantGroups;
  }

  // Random multi-axis donors: funscriptLinks of every multi-axis row. Single-axis
  // items borrow the non-L0 axes of a few of these at playback time.
  function collectDonors(videos) {
    var donors = [];
    var list = Array.isArray(videos) ? videos : [];
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (!v || (v.axisCount || 0) <= 1) continue;
      var fl = v.funscriptLinks || {};
      if (Object.keys(fl).length > 0) donors.push(fl);
    }
    return donors;
  }

  // Up to n distinct random indices into the donor table. Items store indices
  // (not the funscriptLinks) so the saved queue stays small.
  function pickBorrowRefs(donorCount, n, rng) {
    if (!donorCount) return null;
    var rand = typeof rng === 'function' ? rng : Math.random;
    var count = Math.min(n, donorCount);
    var used = {};
    var refs = [];
    var guard = 0;
    while (refs.length < count && guard < 100) {
      var idx = Math.floor(rand() * donorCount);
      if (!used[idx]) { used[idx] = true; refs.push(idx); }
      guard++;
    }
    return refs;
  }

  // In-place Fisher–Yates with injectable rng. Returns the same array.
  function shuffleInPlace(arr, rng) {
    var rand = typeof rng === 'function' ? rng : Math.random;
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(rand() * (i + 1));
      var temp = arr[i]; arr[i] = arr[j]; arr[j] = temp;
    }
    return arr;
  }

  // "Deprioritize recently played": items not in history first (keeping their
  // current order), then history items with the longest-ago played first.
  // history is newest-first, so a higher index = played longer ago.
  function deprioritizeByHistory(items, history) {
    var historyMap = {};
    var list = Array.isArray(history) ? history : [];
    for (var h = 0; h < list.length; h++) {
      if (list[h] && list[h].id !== undefined && list[h].id !== null) historyMap[list[h].id] = h;
    }
    var notPlayed = [];
    var played = [];
    for (var i = 0; i < items.length; i++) {
      if (hasOwn.call(historyMap, items[i].id)) {
        played.push({ item: items[i], rank: historyMap[items[i].id] });
      } else {
        notPlayed.push(items[i]);
      }
    }
    played.sort(function (a, b) { return b.rank - a.rank; });
    return notPlayed.concat(played.map(function (p) { return p.item; }));
  }

  // Filter library rows. Order: dedupe by id → requireScript → videoFilter →
  // axis-count mode → axis-names. Returns the surviving rows plus skip counts.
  function filterVideos(videos, spec) {
    var s = spec || {};
    var requireScript = s.requireScript !== false;
    var videoFilter = s.videoFilter || 'all';
    var mode = s.mode || 'all';
    var axisNames = Array.isArray(s.axisNames) ? s.axisNames : [];
    var axisNamesMode = s.axisNamesMode === 'all' ? 'all' : 'any';
    var kept = [];
    var skipped = { noScript: 0, videoFilter: 0, axisMode: 0, axisNames: 0 };
    var seenIds = {};
    var list = Array.isArray(videos) ? videos : [];
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (!v || !v.id || seenIds[v.id]) continue;
      if (requireScript && !hasScript(v)) { skipped.noScript++; continue; }
      var hasVid = hasVideo(v);
      if (videoFilter === 'videoOnly' && !hasVid) { skipped.videoFilter++; continue; }
      if (videoFilter === 'scriptOnly' && hasVid) { skipped.videoFilter++; continue; }
      var ac = v.axisCount || 0;
      if (mode === 'multi' && ac <= 1) { skipped.axisMode++; continue; }
      if (mode === 'single' && ac !== 1) { skipped.axisMode++; continue; }
      if (!videoMatchesAxisNames(v, axisNames, axisNamesMode)) { skipped.axisNames++; continue; }
      seenIds[v.id] = true;
      kept.push(v);
    }
    return { kept: kept, skipped: skipped };
  }

  // Build a queue. spec shape is documented in SPEC B1; briefly:
  //   shuffle : filter → items(+borrowRefs) → dedupe (random member) → Fisher–Yates → deprioritize
  //   playall : filter → items(+borrowRefs) → dedupe (first member) → sort by dateAdded|name
  //   filtered: filter → items(+borrowRefs) in input order → dedupe (first) → [shuffle → deprioritize]
  // The rng is consumed in exactly that order, so a seeded rng reproduces a queue.
  function buildQueue(videos, spec) {
    var s = spec || {};
    var source = (s.source === 'playall' || s.source === 'filtered') ? s.source : 'shuffle';
    var mode = s.mode || 'all';
    var rng = typeof s.rng === 'function' ? s.rng : Math.random;
    var shuffle = source === 'shuffle' ? true : (source === 'playall' ? false : !!s.shuffle);
    var sortKey = source === 'playall' ? (s.sortKey === 'name' ? 'name' : 'dateAdded') : (source === 'filtered' ? 'asIs' : null);
    var borrow = !!s.borrow;
    var poolSize = (typeof s.borrowPoolSize === 'number' && s.borrowPoolSize > 0) ? s.borrowPoolSize : BORROW_POOL_SIZE;
    var donorPool = Array.isArray(s.donorPool) ? s.donorPool : videos;
    var donors = borrow ? collectDonors(donorPool) : [];
    var borrowUsed = false;

    var filtered = filterVideos(videos, {
      requireScript: s.requireScript,
      videoFilter: s.videoFilter,
      mode: mode,
      axisNames: s.axisNames,
      axisNamesMode: s.axisNamesMode
    });

    var items = [];
    for (var i = 0; i < filtered.kept.length; i++) {
      var v = filtered.kept[i];
      var item = makeVideoItem(v);
      if (!item) continue;
      // Random multi-axis: attach donor index refs to single-axis items
      if (borrow && (v.axisCount || 0) === 1 && donors.length) {
        var refs = pickBorrowRefs(donors.length, poolSize, rng);
        if (refs && refs.length) { item.borrowRefs = refs; borrowUsed = true; }
      }
      if (source === 'playall') {
        item._importDate = v.importDate || '';
        item._sortName = (v.threadName || '').toLowerCase();
      }
      items.push(item);
    }

    // Variant deduplication: Shuffle keeps a random member of each group; the
    // ordered sources keep the first so playback order is deterministic.
    // computeVariantGroups emits groups by folder, so 'filtered' (server-sorted,
    // sortKey asIs) puts the survivors back into their input order afterwards.
    if (s.dedupe && items.length) {
      var inputPos = null;
      if (source === 'filtered') {
        inputPos = new Map();
        for (var p = 0; p < items.length; p++) inputPos.set(items[p], p);
      }
      var groups = computeVariantGroups(items);
      var deduped = [];
      for (var g = 0; g < groups.length; g++) {
        deduped.push(source === 'shuffle' ? groups[g][Math.floor(rng() * groups[g].length)] : groups[g][0]);
      }
      if (inputPos) deduped.sort(function (a, b) { return inputPos.get(a) - inputPos.get(b); });
      items = deduped;
    }

    if (shuffle) {
      shuffleInPlace(items, rng);
      if (s.deprioritize) items = deprioritizeByHistory(items, s.history);
    } else if (source === 'playall') {
      if (sortKey === 'name') {
        items.sort(function (a, b) {
          if (a._sortName < b._sortName) return -1;
          if (a._sortName > b._sortName) return 1;
          return 0;
        });
      } else { // 'dateAdded' — newest first
        items.sort(function (a, b) {
          if (a._importDate > b._importDate) return -1;
          if (a._importDate < b._importDate) return 1;
          return 0;
        });
      }
    }

    // Strip helper fields before handing the items out
    for (var k = 0; k < items.length; k++) { delete items[k]._importDate; delete items[k]._sortName; }

    return {
      items: items,
      donors: borrowUsed ? donors : null,
      skipped: filtered.skipped,
      meta: { source: source, mode: mode, sortKey: sortKey, shuffled: shuffle, count: items.length }
    };
  }

  return {
    ALL_AXIS_LABELS: ALL_AXIS_LABELS,
    AXIS_LABEL_DISPLAY: AXIS_LABEL_DISPLAY,
    BORROW_POOL_SIZE: BORROW_POOL_SIZE,
    makeVideoItem: makeVideoItem,
    computeVariantGroups: computeVariantGroups,
    collectDonors: collectDonors,
    pickBorrowRefs: pickBorrowRefs,
    videoMatchesAxisNames: videoMatchesAxisNames,
    hasVideo: hasVideo,
    hasScript: hasScript,
    filterVideos: filterVideos,
    buildQueue: buildQueue,
    // extras (handy for the player's own queue helpers)
    shuffleInPlace: shuffleInPlace,
    deprioritizeByHistory: deprioritizeByHistory
  };
}));
