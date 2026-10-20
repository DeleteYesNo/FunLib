/* FunLib library page (replaces the original Next.js UI).
 * Plain ES2017. Talks to server.js only:
 *   GET  /api/videos            (cookie path: sort/order/noscript/axis come from inject.js cookies)
 *   GET  /api/library/facets    tag + category counts
 *   GET/POST /api/settings      groupVariants
 *   POST /api/videos/:id/favorite, /reveal
 *   PATCH /api/videos/:id       edit dialog
 *   WS   /ws/remote             listen only: {type:'library'} after an auto-sync / scan
 * inject.js (loaded by index.html) adds the Tools sidebar, queue/trash buttons
 * and heatmap strips to the cards; the markup here keeps the hooks it expects
 * (.sidebar-scrollbar.w-64 > .p-4 > h2 "Tools", .grid.grid-cols*.gap-6,
 * card = .group.rounded-lg with an <img> and a button[title="Favorite"],
 * a "Sort by:" span next to a button[aria-haspopup]).
 */
(function () {
  'use strict';

  var CATEGORY_NAMES = { 0: '未分類', 5: 'Scripts', 11: 'Script Requests', 13: 'Script Collections', 14: 'Free Scripts', 15: 'Paid Scripts', 23: 'Feedback' };
  var LEN_ORDER = ['len-0-2', 'len-2-5', 'len-5-10', 'len-10-25', 'len-25-60', 'len-60-plus', 'len-multiple'];
  var TYPE_TAGS = ['hmv', 'pmv', 'fap-hero', 'cock-hero', 'joi', 'mmd', '3d', '2d', 'cgi', 'animation', 'real', 'game', 'cosplay', 'compilation', 'hentai', 'sfm', 'vam', 'free', 'paid', 'free-script', 'paid-script'];
  var DEVICE_TAGS = ['the-handy', 'osr2', 'sr6', 'launch', 'keon', 'kiiroo', 'lovense', 'stroker', 'onyx', 'autoblow'];

  // Filter sections. `exclusive` = one pick at a time; `param` sections are
  // server filters rather than tags. Order = order in the sidebar.
  var GROUPS = [
    { key: 'cat', title: '分類', exclusive: false, param: 'cat', open: true },
    { key: 'axis', title: '軸數', exclusive: true, open: true, match: function (t) { return t === 'single-axis' || t === 'multi-axis'; } },
    { key: 'media', title: '媒體', exclusive: true, param: 'media', open: true, options: [{ v: 'video', label: '有影片' }, { v: 'script', label: '只有腳本' }] },
    { key: 'view', title: '視角', exclusive: true, match: function (t) { return t === 'vr' || t === 'non-vr'; } },
    { key: 'len', title: '長度', exclusive: true, match: function (t) { return t.indexOf('len-') === 0; }, order: LEN_ORDER },
    { key: 'type', title: '類型', exclusive: false, match: function (t) { return TYPE_TAGS.indexOf(t) !== -1; } },
    { key: 'device', title: '裝置', exclusive: false, match: function (t) { return DEVICE_TAGS.indexOf(t) !== -1; } },
    { key: 'source', title: '來源', exclusive: true, match: function (t) { return t.indexOf('source-') === 0; } },
    { key: 'variant', title: '變體', exclusive: true, match: function (t) { return t === 'variant' || t.indexOf('variant:') === 0; } },
    { key: 'pack', title: '合集', exclusive: true, match: function (t) { return t.indexOf('pack-') === 0; }, limit: 12 },
    { key: 'other', title: '內容標籤', exclusive: false, match: function () { return true; }, anyMode: true, searchable: true, limit: 30 }
  ];

  var TAG_CHIP_TITLE = '點一下＝要有這個標籤；再點一下＝排除有這個標籤的作品；第三下取消';

  // ── settings (localStorage) ──
  var SETTINGS_KEY = 'funlib_settings';
  var DEFAULTS = { cols: 5, rows: 2, blur: false, blurHover: true, cardTags: true, cardMeta: true, cardActions: true, newTab: true, anyMode: false };
  var settings = loadSettings();
  var groupVariants = true;   // server-side (/api/settings)

  function loadSettings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch (e) { s = {}; }
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = (k in s) ? s[k] : DEFAULTS[k]; });
    // migrate the first version's keys
    if (!('blur' in s) && lsGet('funlib_blur', null) !== null) out.blur = lsGet('funlib_blur', '0') === '1';
    if (!('blurHover' in s) && lsGet('funlib_blur_hover', null) !== null) out.blurHover = lsGet('funlib_blur_hover', '1') === '1';
    if (!('anyMode' in s) && lsGet('funlib_any_mode', null) !== null) out.anyMode = lsGet('funlib_any_mode', '0') === '1';
    out.cols = Math.min(8, Math.max(3, parseInt(out.cols, 10) || 5));
    out.rows = Math.min(6, Math.max(1, parseInt(out.rows, 10) || 2));
    return out;
  }
  function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {} }
  function pageSize() { return settings.cols * settings.rows; }

  // ── state (mirrored in the URL so inject.js's location.reload() keeps it) ──
  // tags = must have every one, any = at least one of them, not = must have none
  // xt = title must not contain any of these words (tags are not always complete)
  var state = { q: '', page: 1, cats: [], tags: [], any: [], not: [], xt: [], media: '', fav: false, variants: false };
  var facets = { categories: [], tags: [] };
  var showAll = {};
  var groupQuery = {};
  var openSections = loadOpen();
  var fetchSeq = 0;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function loadOpen() {
    var o = null;
    try { o = JSON.parse(localStorage.getItem('funlib_sections') || 'null'); } catch (e) {}
    if (o && typeof o === 'object') return o;
    o = {};
    GROUPS.forEach(function (g) { o[g.key] = !!g.open; });
    return o;
  }
  function saveOpen() { lsSet('funlib_sections', JSON.stringify(openSections)); }

  function readState() {
    var p = new URLSearchParams(location.search);
    state.q = p.get('q') || '';
    state.page = Math.max(1, parseInt(p.get('page') || '1', 10) || 1);
    state.cats = p.getAll('cat').map(Number).filter(function (n) { return !isNaN(n); });
    state.tags = p.getAll('tag').filter(Boolean);
    state.any = p.getAll('any').filter(Boolean);
    state.not = p.getAll('not').filter(Boolean);
    state.xt = p.getAll('xt').filter(Boolean);
    state.media = p.get('media') || '';
    state.fav = p.get('fav') === '1';
    state.variants = p.get('variants') === 'all';
    var blur = p.get('blur');
    if (blur === '1' || blur === '0') { settings.blur = blur === '1'; saveSettings(); }
  }

  function writeState(push) {
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.page > 1) p.set('page', String(state.page));
    state.cats.forEach(function (c) { p.append('cat', String(c)); });
    state.tags.forEach(function (t) { p.append('tag', t); });
    state.any.forEach(function (t) { p.append('any', t); });
    state.not.forEach(function (t) { p.append('not', t); });
    state.xt.forEach(function (t) { p.append('xt', t); });
    if (state.media) p.set('media', state.media);
    if (state.fav) p.set('fav', '1');
    if (state.variants) p.set('variants', 'all');
    var qs = p.toString();
    var url = location.pathname + (qs ? '?' + qs : '');
    if (push) history.pushState(null, '', url); else history.replaceState(null, '', url);
  }
  function hasFilters() { return !!(state.q || state.cats.length || state.tags.length || state.any.length || state.not.length || state.xt.length || state.media || state.fav); }
  function filterSummary() {
    var parts = [];
    if (state.q) parts.push('搜尋 ' + state.q);
    state.cats.forEach(function (c) { parts.push(CATEGORY_NAMES[c] || ('#' + c)); });
    if (state.media) parts.push(state.media === 'video' ? '有影片' : '只有腳本');
    if (state.fav) parts.push('收藏');
    parts = parts.concat(state.tags, state.any.map(function (t) { return t + '∪'; }), state.not.map(function (t) { return '−' + t; }), state.xt.map(function (t) { return '標題−' + t; }));
    return parts.join(', ');
  }

  // ── tag classification ──
  function groupOf(tag) {
    for (var i = 0; i < GROUPS.length; i++) {
      var g = GROUPS[i];
      if (g.match && g.match(tag)) return g;
    }
    return GROUPS[GROUPS.length - 1];
  }
  function selectedInGroup(g) {
    if (g.param === 'media') return state.media ? [state.media] : [];
    if (g.param === 'cat') return state.cats.map(String);
    return state.tags.concat(state.any, state.not).filter(function (t) { return g.match(t); });
  }
  // '' | 'in' (must have) | 'out' (must not have)
  function tagState(tag) {
    if (state.tags.indexOf(tag) !== -1 || state.any.indexOf(tag) !== -1) return 'in';
    if (state.not.indexOf(tag) !== -1) return 'out';
    return '';
  }
  function isSelected(tag) { return tagState(tag) !== ''; }
  function dropTag(tag) {
    state.tags = state.tags.filter(function (t) { return t !== tag; });
    state.any = state.any.filter(function (t) { return t !== tag; });
    state.not = state.not.filter(function (t) { return t !== tag; });
  }

  // One click = must have, a second = must not have, a third = off.
  function toggleTag(tag) {
    var g = groupOf(tag);
    var inAny = g.anyMode && settings.anyMode;
    var cur = tagState(tag);
    dropTag(tag);
    if (cur === '') {
      if (g.exclusive) {
        state.tags = state.tags.filter(function (t) { return !g.match(t); });
        state.any = state.any.filter(function (t) { return !g.match(t); });
        state.not = state.not.filter(function (t) { return !g.match(t); });
      }
      if (inAny) state.any.push(tag); else state.tags.push(tag);
    } else if (cur === 'in') {
      state.not.push(tag);
    }
    state.page = 1;
    refresh(true);
  }
  function toggleCat(id) {
    var i = state.cats.indexOf(id);
    if (i === -1) state.cats.push(id); else state.cats.splice(i, 1);
    state.page = 1;
    refresh(true);
  }
  function setMedia(v) {
    state.media = state.media === v ? '' : v;
    state.page = 1;
    refresh(true);
  }
  function setAnyMode(on) {
    settings.anyMode = !!on;
    saveSettings();
    var other = GROUPS[GROUPS.length - 1];
    var moved = state.tags.filter(function (t) { return groupOf(t) === other; }).concat(state.any);
    state.tags = state.tags.filter(function (t) { return groupOf(t) !== other; });
    state.any = [];
    if (on) state.any = moved; else state.tags = state.tags.concat(moved);
    state.page = 1;
    refresh(true);
  }

  // ── sidebar ──
  // on: true / 'in' = selected, 'out' = excluded (red, with a leading −)
  function chipHtml(attr, value, label, on, count, title) {
    var cls = on === 'out' ? ' off' : (on ? ' on' : '');
    return '<span class="chip' + cls + '" ' + attr + '="' + esc(value) + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + (on === 'out' ? '− ' : '') + esc(label) +
      (count != null ? ' <span class="n">' + count + '</span>' : '') + '</span>';
  }

  function renderSidebar() {
    var root = $('tag-groups');
    var html = '';
    var used = {};
    GROUPS.forEach(function (g) {
      var members;
      if (g.param === 'cat') {
        members = facets.categories.map(function (c) { return { name: String(c.id), label: CATEGORY_NAMES[c.id] || ('#' + c.id), count: c.count }; });
      } else if (g.param === 'media') {
        members = g.options.map(function (o) { return { name: o.v, label: o.label, count: null }; });
      } else {
        members = facets.tags.filter(function (t) { return !used[t.name] && g.match(t.name); });
        if (g.key !== 'other') members.forEach(function (t) { used[t.name] = true; });
        if (g.order) members.sort(function (a, b) { return g.order.indexOf(a.name) - g.order.indexOf(b.name); });
      }
      if (members.length === 0) return;
      var sel = selectedInGroup(g);
      var q = (groupQuery[g.key] || '').toLowerCase();
      var visible = q ? members.filter(function (m) { return m.name.indexOf(q) !== -1 || (m.label || '').toLowerCase().indexOf(q) !== -1; }) : members;
      var limitN = g.limit || 60;
      var truncated = false;
      if (!showAll[g.key] && visible.length > limitN) {
        var head = visible.slice(0, limitN);
        sel.forEach(function (s) {
          if (!head.some(function (m) { return m.name === s; })) {
            var m = members.filter(function (x) { return x.name === s; })[0];
            if (m) head.push(m);
          }
        });
        visible = head;
        truncated = true;
      }
      var open = !!openSections[g.key];
      html += '<div class="sec' + (open ? ' open' : '') + '" data-sec="' + g.key + '">' +
        '<div class="sec-h" title="' + (g.exclusive ? '一次只能選一個' : '可多選') + '"><span class="caret">▶</span><span class="name">' + esc(g.title) + '</span>' +
        (sel.length ? '<span class="sel-n">' + sel.length + '</span>' : '') +
        (g.anyMode ? '<span class="mode" title="多個內容標籤：全部符合，或符合其中一個"><button data-mode="all" class="' + (settings.anyMode ? '' : 'on') + '">全部</button><button data-mode="any" class="' + (settings.anyMode ? 'on' : '') + '">任一</button></span>' : '') +
        '</div><div class="sec-b">';
      if (g.searchable) html += '<input class="chip-search" data-group="' + g.key + '" placeholder="搜尋…" value="' + esc(groupQuery[g.key] || '') + '">';
      html += '<div class="chip-list">';
      visible.forEach(function (m) {
        var label = m.label || m.name;
        if (g.param === 'cat') html += chipHtml('data-cat', m.name, label, state.cats.indexOf(Number(m.name)) !== -1, m.count);
        else if (g.param === 'media') html += chipHtml('data-media', m.name, label, state.media === m.name, null);
        else html += chipHtml('data-tag', m.name, label, tagState(m.name), m.count, TAG_CHIP_TITLE);
      });
      html += '</div>';
      if (truncated) html += '<div class="more-link" data-more="' + g.key + '">更多（' + members.length + '）</div>';
      else if (showAll[g.key] && members.length > limitN) html += '<div class="more-link" data-less="' + g.key + '">收合</div>';
      html += '</div></div>';
    });
    root.innerHTML = html;
    $('btn-clear').hidden = !hasFilters();

    Array.prototype.forEach.call(root.querySelectorAll('.sec-h'), function (h) {
      h.addEventListener('click', function (e) {
        if (e.target.closest('.mode')) return;
        var key = h.parentElement.getAttribute('data-sec');
        openSections[key] = !openSections[key];
        saveOpen();
        h.parentElement.classList.toggle('open', openSections[key]);
      });
    });
    Array.prototype.forEach.call(root.querySelectorAll('.chip[data-tag]'), function (chip) {
      chip.addEventListener('click', function () { toggleTag(chip.getAttribute('data-tag')); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('.chip[data-cat]'), function (chip) {
      chip.addEventListener('click', function () { toggleCat(parseInt(chip.getAttribute('data-cat'), 10)); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('.chip[data-media]'), function (chip) {
      chip.addEventListener('click', function () { setMedia(chip.getAttribute('data-media')); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-mode]'), function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); setAnyMode(b.getAttribute('data-mode') === 'any'); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-more]'), function (b) {
      b.addEventListener('click', function () { showAll[b.getAttribute('data-more')] = true; renderSidebar(); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-less]'), function (b) {
      b.addEventListener('click', function () { showAll[b.getAttribute('data-less')] = false; renderSidebar(); });
    });
    Array.prototype.forEach.call(root.querySelectorAll('.chip-search'), function (inp) {
      inp.addEventListener('input', function () {
        var key = inp.getAttribute('data-group');
        groupQuery[key] = inp.value.trim();
        var pos = inp.selectionStart;
        renderSidebar();
        var again = root.querySelector('.chip-search[data-group="' + key + '"]');
        if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (e) {} }
      });
    });
  }

  function renderActiveFilters() {
    var el = $('active-filters');
    var html = '';
    if (state.q) html += '<span class="chip" data-clear="q">搜尋：' + esc(state.q) + ' <span class="x">✕</span></span>';
    state.cats.forEach(function (c) { html += '<span class="chip" data-clear="cat" data-v="' + c + '">' + esc(CATEGORY_NAMES[c] || ('#' + c)) + ' <span class="x">✕</span></span>'; });
    if (state.media) html += '<span class="chip" data-clear="media">' + (state.media === 'video' ? '有影片' : '只有腳本') + ' <span class="x">✕</span></span>';
    if (state.fav) html += '<span class="chip" data-clear="fav">♥ 收藏 <span class="x">✕</span></span>';
    state.tags.forEach(function (t) { html += '<span class="chip" data-clear="tag" data-v="' + esc(t) + '">' + esc(t) + ' <span class="x">✕</span></span>'; });
    state.any.forEach(function (t) { html += '<span class="chip" data-clear="tag" data-v="' + esc(t) + '" title="任一">' + esc(t) + ' ∪ <span class="x">✕</span></span>'; });
    state.not.forEach(function (t) { html += '<span class="chip off" data-clear="not" data-v="' + esc(t) + '" title="排除">− ' + esc(t) + ' <span class="x">✕</span></span>'; });
    state.xt.forEach(function (t) { html += '<span class="chip off" data-clear="xt" data-v="' + esc(t) + '" title="標題不含">標題− ' + esc(t) + ' <span class="x">✕</span></span>'; });
    el.innerHTML = html;
    Array.prototype.forEach.call(el.querySelectorAll('.chip'), function (chip) {
      chip.addEventListener('click', function () {
        var k = chip.getAttribute('data-clear'), v = chip.getAttribute('data-v');
        if (k === 'q') { state.q = ''; $('q').value = ''; }
        else if (k === 'cat') state.cats = state.cats.filter(function (c) { return String(c) !== v; });
        else if (k === 'media') state.media = '';
        else if (k === 'fav') state.fav = false;
        else if (k === 'tag') { state.tags = state.tags.filter(function (t) { return t !== v; }); state.any = state.any.filter(function (t) { return t !== v; }); }
        else if (k === 'not') state.not = state.not.filter(function (t) { return t !== v; });
        else if (k === 'xt') { state.xt = state.xt.filter(function (t) { return t !== v; }); syncXtInput(); }
        state.page = 1;
        refresh(true);
      });
    });
  }

  // ── data ──
  // The filter part of the /api/videos query (no paging / sort). Shared with
  // window.FunLibFilter so the sidebar's Shuffle / Play All build their queue
  // from the same rows this page shows.
  function filterParams(p) {
    if (state.q) p.set('search', state.q);
    state.cats.forEach(function (c) { p.append('categories[]', String(c)); });
    state.tags.forEach(function (t) { p.append('tags[]', t); });
    state.any.forEach(function (t) { p.append('tagsAny[]', t); });
    state.not.forEach(function (t) { p.append('tagsNot[]', t); });
    state.xt.forEach(function (t) { p.append('titleNot[]', t); });
    if (state.media) p.set('media', state.media);
    if (state.fav) p.set('favorite', '1');
    if (state.variants) p.set('variants', 'all');
    return p;
  }
  function buildQuery() {
    var p = new URLSearchParams();
    p.set('page', String(state.page));
    p.set('limit', String(pageSize()));
    filterParams(p);
    return p.toString();
  }
  window.FunLibFilter = {
    active: hasFilters,
    params: function () { return filterParams(new URLSearchParams()); },
    summary: filterSummary
  };

  // ── title keyword exclusion box ──
  function parseXt(text) {
    var seen = {};
    return String(text || '').split(/[,，\n]/).map(function (s) { return s.trim(); }).filter(function (s) { if (!s || seen[s]) return false; seen[s] = true; return true; });
  }
  function syncXtInput() {
    var el = $('xt');
    if (!el) return;
    if (document.activeElement !== el) el.value = state.xt.join(', ');
    el.classList.toggle('on', state.xt.length > 0);
  }
  function commitXt() {
    var next = parseXt($('xt').value);
    if (next.join('\n') === state.xt.join('\n')) { syncXtInput(); return; }
    state.xt = next;
    state.page = 1;
    refresh(true);
  }

  function loadFacets() {
    return fetch('/api/library/facets').then(function (r) { return r.json(); }).then(function (f) {
      facets.categories = (f.categories || []).slice();
      facets.tags = (f.tags || []).slice();
      renderSidebar();
      fillCategorySelect();
    }).catch(function (e) { console.error('facets', e); });
  }

  function loadVideos() {
    var seq = ++fetchSeq;
    $('stats').textContent = '載入中…';
    return fetch('/api/videos?' + buildQuery()).then(function (r) { return r.json(); }).then(function (data) {
      if (seq !== fetchSeq) return;
      var pages = Math.max(1, data.pages || 1);
      if (state.page > pages) { state.page = pages; writeState(false); return loadVideos(); }
      renderGrid(data.videos || []);
      renderPager(pages);
      $('stats').textContent = data.total + ' 部 · ' + state.page + ' / ' + pages + ' 頁';
    }).catch(function (e) {
      console.error('videos', e);
      $('stats').textContent = '載入失敗';
    });
  }

  function refresh(push) {
    writeState(push);
    renderSidebar();
    renderActiveFilters();
    $('btn-fav').classList.toggle('on', state.fav);
    syncXtInput();
    loadVideos();
  }

  // ── grid ──
  function fmtDuration(sec) {
    sec = Math.round(sec || 0);
    if (!sec) return '';
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = (h ? String(m).padStart(2, '0') : String(m)), ss = String(s).padStart(2, '0');
    return (h ? h + ':' : '') + mm + ':' + ss;
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }
  function firstLink(obj) {
    if (!obj) return '';
    if (obj.Local) return obj.Local;
    var k = Object.keys(obj);
    return k.length ? obj[k[0]] : '';
  }
  function playerUrl(v) { return '/player/?id=' + encodeURIComponent(v.id); }
  function openPlayer(v) {
    if (settings.newTab) window.open(playerUrl(v), '_blank'); else location.href = playerUrl(v);
  }

  function renderGrid(videos) {
    var grid = $('grid');
    $('empty').hidden = videos.length > 0;
    var html = '';
    videos.forEach(function (v) {
      var hasVideo = !!firstLink(v.videoLinks);
      var thumb = v.thumbnailUrl || '/svg/EroDeck_CodeReady.svg';
      var tags = (v.threadTags || []).filter(function (t) { return t !== 'single-axis' && t !== 'non-vr'; }).slice(0, 5);
      var axes = v.axisCount || 0;
      var author = v.threadOPName && v.threadOPName !== 'Local Scan' ? v.threadOPName : '';
      // Topic OP (sidecar posted_by); shown next to the work author when it differs
      var poster = v.postedBy && v.postedBy.toLowerCase() !== author.toLowerCase() ? v.postedBy : '';
      // Paid / store / membership links from the post (sidecar other_links)
      var otherLinks = (Array.isArray(v.otherLinks) ? v.otherLinks : []).filter(function (o) {
        return o && /^https?:\/\//i.test(o.url || '');
      });
      var posterHtml = poster
        ? (v.postedByURL ? '<a class="poster" href="' + esc(v.postedByURL) + '" target="_blank" rel="noopener" title="發帖者 ' + esc(poster) + '">' + esc(poster) + '</a>' : '<span class="poster" title="發帖者">' + esc(poster) + '</span>')
        : '';
      html += '<article class="card group rounded-lg" data-id="' + esc(v.id) + '">' +
        '<div class="thumb" title="播放">' +
          '<img src="' + esc(thumb) + '" alt="" loading="lazy">' +
          (!hasVideo ? '<span class="badge novid">Script only</span>' : '') +
          (v.duration ? '<span class="badge dur">' + fmtDuration(v.duration / 1000) + '</span>' : '') +
          (axes > 1 ? '<span class="badge axes">' + axes + ' 軸</span>' : '') +
          '<button class="fav' + (v.isFavorite ? ' on' : '') + '" title="Favorite">' + (v.isFavorite ? '♥' : '♡') + '</button>' +
        '</div>' +
        '<div class="meta">' +
          '<h3 class="title truncate" title="' + esc(v.threadName) + '">' + esc(v.threadName) + '</h3>' +
          '<div class="sub">' + (author ? '<span>' + esc(author) + '</span>' : '') +
            (posterHtml ? '<span>' + (author ? '· ' : '') + '\uD83D\uDCDD ' + posterHtml + '</span>' : '') +
            (v.variantLabel ? '<span>· ' + esc(v.variantLabel) + (v.variantAuthor ? ' (' + esc(v.variantAuthor) + ')' : '') + '</span>' : '') +
            (v.threadPostDate ? '<span>· ' + fmtDate(v.threadPostDate) + '</span>' : '') + '</div>' +
          '<div class="tags">' + tags.map(function (t) { return '<span class="t" data-tag="' + esc(t) + '">' + esc(t) + '</span>'; }).join('') + '</div>' +
          '<div class="actions">' +
            '<button data-act="play">▶ 播放</button>' +
            '<button data-act="edit">✎ 編輯</button>' +
            '<button data-act="reveal" title="在檔案總管顯示">📂</button>' +
            (v.sourceURL ? '<button data-act="source" title="原帖">🔗</button>' : '') +
            (otherLinks.length ? '<button data-act="links" title="帖子裡的其他連結（付費版、商店、贊助頁）">🛒 ' + otherLinks.length + '</button>' : '') +
          '</div>' +
          (otherLinks.length ? '<ul class="other-links" hidden>' + otherLinks.map(function (o) {
            return '<li><a href="' + esc(o.url) + '" target="_blank" rel="noopener noreferrer">' + esc(o.label || o.host || o.url) + '</a>' +
              (o.host && o.label ? ' <span class="host">' + esc(o.host) + '</span>' : '') +
              (o.note ? ' <span class="note">' + esc(o.note) + '</span>' : '') + '</li>';
          }).join('') + '</ul>' : '') +
        '</div>' +
      '</article>';
    });
    grid.innerHTML = html;
    var byId = {};
    videos.forEach(function (v) { byId[v.id] = v; });

    Array.prototype.forEach.call(grid.querySelectorAll('.card'), function (card) {
      var v = byId[card.getAttribute('data-id')];
      if (!v) return;
      var play = function (e) {
        // inject.js takes over clicks on script-only cards (data-scriptonly-click)
        if (card.hasAttribute('data-scriptonly-click') || e.defaultPrevented) return;
        openPlayer(v);
      };
      card.querySelector('.thumb').addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        play(e);
      });
      card.querySelector('h3').addEventListener('click', play);
      card.querySelector('.fav').addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        toggleFavorite(v, e.currentTarget);
      });
      Array.prototype.forEach.call(card.querySelectorAll('.tags .t'), function (t) {
        t.addEventListener('click', function () { toggleTag(t.getAttribute('data-tag')); });
      });
      Array.prototype.forEach.call(card.querySelectorAll('[data-act]'), function (b) {
        b.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation();
          var act = b.getAttribute('data-act');
          if (act === 'play') openPlayer(v);
          else if (act === 'edit') openEdit(v);
          else if (act === 'reveal') fetch('/api/videos/' + encodeURIComponent(v.id) + '/reveal', { method: 'POST' }).catch(function () {});
          else if (act === 'source' && v.sourceURL) window.open(v.sourceURL, '_blank');
          else if (act === 'links') {
            var list = card.querySelector('.other-links');
            if (list) list.hidden = !list.hidden;
          }
        });
      });
    });
  }

  function toggleFavorite(v, btn) {
    fetch('/api/videos/' + encodeURIComponent(v.id) + '/favorite', { method: 'POST' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var on = d && (d.isFavorite === true || d.isFavorite === 1);
        v.isFavorite = on;
        btn.classList.toggle('on', on);
        btn.textContent = on ? '♥' : '♡';
      }).catch(function () { toast('收藏失敗'); });
  }

  // ── pager ──
  function renderPager(pages) {
    var cur = state.page;
    var html = '';
    if (pages > 1) {
      html += '<button class="pg" data-p="1"' + (cur === 1 ? ' disabled' : '') + ' title="最前頁">«</button>';
      html += '<button class="pg" data-p="' + (cur - 1) + '"' + (cur === 1 ? ' disabled' : '') + ' title="上一頁">‹</button>';
      var lo = Math.max(1, cur - 3), hi = Math.min(pages, cur + 3);
      if (lo > 1) { html += '<button class="pg" data-p="1">1</button>'; if (lo > 2) html += '<span class="gap">…</span>'; }
      for (var i = lo; i <= hi; i++) html += '<button class="pg' + (i === cur ? ' cur' : '') + '" data-p="' + i + '">' + i + '</button>';
      if (hi < pages) { if (hi < pages - 1) html += '<span class="gap">…</span>'; html += '<button class="pg" data-p="' + pages + '">' + pages + '</button>'; }
      html += '<button class="pg" data-p="' + (cur + 1) + '"' + (cur === pages ? ' disabled' : '') + ' title="下一頁">›</button>';
      html += '<button class="pg" data-p="' + pages + '"' + (cur === pages ? ' disabled' : '') + ' title="最後頁">»</button>';
      html += '<span class="jump">第 <input type="number" min="1" max="' + pages + '" value="' + cur + '" title="輸入頁數後按 Enter"> / ' + pages + ' 頁</span>';
    }
    ['pager-top', 'pager-bottom'].forEach(function (id) {
      var nav = $(id);
      nav.innerHTML = html;
      Array.prototype.forEach.call(nav.querySelectorAll('.pg'), function (b) {
        b.addEventListener('click', function () { gotoPage(parseInt(b.getAttribute('data-p'), 10), pages); });
      });
      var inp = nav.querySelector('.jump input');
      if (inp) {
        inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') gotoPage(parseInt(inp.value, 10), pages); });
        inp.addEventListener('change', function () { gotoPage(parseInt(inp.value, 10), pages); });
      }
    });
  }
  function gotoPage(n, pages) {
    if (!n || isNaN(n)) return;
    n = Math.min(Math.max(1, n), pages || 1);
    if (n === state.page) return;
    state.page = n;
    writeState(true);
    loadVideos();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ── edit dialog ──
  var editing = null;
  function fillCategorySelect() {
    var sel = $('e-cat');
    var ids = {};
    facets.categories.forEach(function (c) { ids[c.id] = true; });
    Object.keys(CATEGORY_NAMES).forEach(function (k) { ids[k] = true; });
    sel.innerHTML = Object.keys(ids).map(Number).sort(function (a, b) { return a - b; }).map(function (id) {
      return '<option value="' + id + '">' + esc(CATEGORY_NAMES[id] || ('#' + id)) + '</option>';
    }).join('');
  }
  function openEdit(v) {
    editing = v;
    $('e-title').value = v.threadName || '';
    $('e-author').value = v.threadOPName === 'Local Scan' ? '' : (v.threadOPName || '');
    $('e-cat').value = String(v.threadCategory || 0);
    $('e-tags').value = (v.threadTags || []).join(', ');
    $('edit-modal').hidden = false;
    $('e-title').focus();
  }
  function closeEdit() { $('edit-modal').hidden = true; editing = null; }
  function saveEdit() {
    if (!editing) return;
    var body = {
      threadName: $('e-title').value.trim(),
      threadOPName: $('e-author').value.trim(),
      threadCategory: parseInt($('e-cat').value, 10) || 0,
      threadTags: $('e-tags').value.split(/[,\n]/).map(function (t) { return t.trim(); }).filter(Boolean)
    };
    fetch('/api/videos/' + encodeURIComponent(editing.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function () { closeEdit(); toast('已儲存'); loadFacets().then(loadVideos); })
      .catch(function (e) { toast('儲存失敗：' + e.message); });
  }

  // ── settings dialog ──
  function openSettings() {
    $('s-cols').value = String(settings.cols);
    $('s-rows').value = String(settings.rows);
    $('s-blur').checked = settings.blur;
    $('s-blur-hover').checked = settings.blurHover;
    $('s-card-tags').checked = settings.cardTags;
    $('s-card-meta').checked = settings.cardMeta;
    $('s-card-actions').checked = settings.cardActions;
    $('s-new-tab').checked = settings.newTab;
    $('s-group-variants').checked = groupVariants;
    $('s-any-mode').checked = settings.anyMode;
    $('s-borrow').checked = lsGet('erodeck_borrow_multiaxis', '0') === '1';
    var inten = parseFloat(lsGet('erodeck_borrow_intensity', '0.6'));
    $('s-borrow-int').value = String(isFinite(inten) ? inten : 0.6);
    $('s-borrow-int-v').textContent = $('s-borrow-int').value;
    $('s-borrow-axes').value = lsGet('erodeck_borrow_axes', '2');
    $('s-borrow-seeded').checked = lsGet('erodeck_borrow_seeded', '0') === '1';
    updateLimitNote();
    $('settings-modal').hidden = false;
  }
  function updateLimitNote() {
    var c = parseInt($('s-cols').value, 10), r = parseInt($('s-rows').value, 10);
    $('s-limit-note').textContent = '每頁 ' + (c * r) + ' 部（' + c + ' × ' + r + '）';
  }
  function closeSettings() { $('settings-modal').hidden = true; }
  function saveSettingsDialog() {
    var before = pageSize();
    var anyBefore = settings.anyMode;
    settings.cols = parseInt($('s-cols').value, 10) || 5;
    settings.rows = parseInt($('s-rows').value, 10) || 2;
    settings.blur = $('s-blur').checked;
    settings.blurHover = $('s-blur-hover').checked;
    settings.cardTags = $('s-card-tags').checked;
    settings.cardMeta = $('s-card-meta').checked;
    settings.cardActions = $('s-card-actions').checked;
    settings.newTab = $('s-new-tab').checked;
    var gv = $('s-group-variants').checked;
    var anyAfter = $('s-any-mode').checked;
    // Random multi-axis: the player and inject.js read these keys
    lsSet('erodeck_borrow_multiaxis', $('s-borrow').checked ? '1' : '0');
    lsSet('erodeck_borrow_intensity', $('s-borrow-int').value);
    lsSet('erodeck_borrow_axes', $('s-borrow-axes').value);
    lsSet('erodeck_borrow_seeded', $('s-borrow-seeded').checked ? '1' : '0');
    if (window._edSyncBorrowUi) window._edSyncBorrowUi();
    saveSettings();
    applySettings();
    closeSettings();
    var done = Promise.resolve();
    if (gv !== groupVariants) {
      done = fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupVariants: gv }) })
        .then(function () { groupVariants = gv; }).catch(function () { toast('合併變體設定儲存失敗'); });
    }
    done.then(function () {
      if (anyAfter !== anyBefore) { settings.anyMode = anyBefore; setAnyMode(anyAfter); return; }
      if (pageSize() !== before) state.page = 1;
      refresh(false);
    });
  }
  function applySettings() {
    document.documentElement.style.setProperty('--cols', String(settings.cols));
    document.body.classList.toggle('blur', settings.blur);
    document.body.classList.toggle('blur-hover', settings.blurHover);
    document.body.classList.toggle('no-card-tags', !settings.cardTags);
    document.body.classList.toggle('no-card-meta', !settings.cardMeta);
    document.body.classList.toggle('no-card-actions', !settings.cardActions);
    $('btn-blur').classList.toggle('on', settings.blur);
  }

  // ── sort (inject.js mounts its own controls next to "Sort by:"; if that does
  // not happen the fallback here does the same thing: cookies + reload) ──
  function initSort() {
    var sel = $('sort-fallback'), ord = $('order-fallback');
    var cur = lsGet('erodeck_sort', 'dateAdded');
    var desc = lsGet('erodeck_sort_desc', 'true') !== 'false';
    sel.value = cur;
    ord.textContent = desc ? '↓' : '↑';
    function reseed() {
      var seed = String(Math.floor(Math.random() * 999999) + 1);
      lsSet('erodeck_random_seed', seed);
      document.cookie = 'erodeck_random_seed=' + seed + ';path=/';
    }
    sel.addEventListener('change', function () {
      lsSet('erodeck_sort', sel.value);
      document.cookie = 'erodeck_sort=' + encodeURIComponent(sel.value) + ';path=/';
      if (sel.value === 'random') reseed();
      state.page = 1; writeState(false); location.reload();
    });
    ord.addEventListener('click', function () {
      if (sel.value === 'random') reseed();
      else {
        desc = !desc;
        lsSet('erodeck_sort_desc', String(desc));
        document.cookie = 'erodeck_order=' + (desc ? 'desc' : 'asc') + ';path=/';
      }
      state.page = 1; writeState(false); location.reload();
    });
    setTimeout(function () {
      if ($('erodeck-sort-controls')) { sel.hidden = true; ord.hidden = true; }
    }, 2500);
  }

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.hidden = true; }, 2200);
  }

  // ── live updates: server.js pushes {type:'library'} over the remote
  // WebSocket after its folder watcher (or a manual scan) changed the library.
  // A visible page offers a refresh bar instead of reshuffling the cards under
  // the pointer; a hidden one refreshes by itself when it is shown again. ──
  var libUpdate = { added: 0, removed: 0, stale: false, retryMs: 2000 };
  function connectLibraryEvents() {
    var ws;
    try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/remote'); }
    catch (e) { return; }
    ws.onopen = function () { libUpdate.retryMs = 2000; };
    ws.onmessage = function (ev) {
      var msg = null;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg && msg.type === 'library') onLibraryChanged(msg);
    };
    ws.onclose = function () {
      setTimeout(connectLibraryEvents, libUpdate.retryMs);
      libUpdate.retryMs = Math.min(60000, libUpdate.retryMs * 2);
    };
  }
  function libUpdateText() {
    var parts = [];
    if (libUpdate.added) parts.push('新增 ' + libUpdate.added + ' 部');
    if (libUpdate.removed) parts.push('移除 ' + libUpdate.removed + ' 部');
    return '媒體庫已更新' + (parts.length ? '（' + parts.join('、') + '）' : '');
  }
  function onLibraryChanged(msg) {
    libUpdate.added += msg.imported || 0;
    libUpdate.removed += msg.removed || 0;
    libUpdate.stale = true;
    if (document.hidden) return;
    $('lib-update').textContent = libUpdateText() + ' · 點此重新整理';
    $('lib-update').hidden = false;
  }
  function applyLibraryUpdate(announce) {
    if (announce) toast(libUpdateText());
    libUpdate.added = 0; libUpdate.removed = 0; libUpdate.stale = false;
    $('lib-update').hidden = true;
    // inject.js keeps its own id → video map for queues and card hooks
    try { window.dispatchEvent(new Event('funlib-library-changed')); } catch (e) {}
    loadFacets().then(function () { renderActiveFilters(); loadVideos(); });
  }

  // ── init ──
  function init() {
    readState();
    $('q').value = state.q;
    applySettings();
    initSort();
    fetch('/api/settings').then(function (r) { return r.json(); }).then(function (s) { groupVariants = s.groupVariants !== false; }).catch(function () {});

    var qTimer = null;
    $('q').addEventListener('input', function () {
      clearTimeout(qTimer);
      qTimer = setTimeout(function () { state.q = $('q').value.trim(); state.page = 1; refresh(true); }, 300);
    });
    $('btn-fav').addEventListener('click', function () { state.fav = !state.fav; state.page = 1; refresh(true); });
    $('xt').addEventListener('change', commitXt);
    $('xt').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); commitXt(); $('xt').blur(); } });
    syncXtInput();
    $('btn-blur').addEventListener('click', function () { settings.blur = !settings.blur; saveSettings(); applySettings(); });
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-clear').addEventListener('click', function () {
      state.q = ''; $('q').value = '';
      state.cats = []; state.tags = []; state.any = []; state.not = []; state.xt = []; state.media = ''; state.fav = false;
      state.page = 1; refresh(true);
    });
    $('e-cancel').addEventListener('click', closeEdit);
    $('e-save').addEventListener('click', saveEdit);
    $('edit-modal').addEventListener('click', function (e) { if (e.target === $('edit-modal')) closeEdit(); });
    $('s-cancel').addEventListener('click', closeSettings);
    $('s-save').addEventListener('click', saveSettingsDialog);
    $('s-cols').addEventListener('change', updateLimitNote);
    $('s-borrow-int').addEventListener('input', function () { $('s-borrow-int-v').textContent = $('s-borrow-int').value; });
    $('s-rows').addEventListener('change', updateLimitNote);
    $('settings-modal').addEventListener('click', function (e) { if (e.target === $('settings-modal')) closeSettings(); });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!$('edit-modal').hidden) closeEdit();
      if (!$('settings-modal').hidden) closeSettings();
    });
    window.addEventListener('popstate', function () { readState(); $('q').value = state.q; syncXtInput(); refresh(false); });
    $('lib-update').addEventListener('click', function () { applyLibraryUpdate(false); });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && libUpdate.stale) applyLibraryUpdate(true);
    });
    connectLibraryEvents();

    loadFacets().then(function () { renderActiveFilters(); $('btn-fav').classList.toggle('on', state.fav); loadVideos(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
