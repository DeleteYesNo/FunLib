/* Axis "style fingerprint" analysis shared by server.js (Node, builds the
 * library-wide style table) and the player (browser). ES2017, UMD.
 *
 * A style is, per secondary axis, what a scripter did relative to their own
 * stroke: frequency ratio, phase offset, centre and amplitude. The player
 * re-synthesises axes on top of a target video's L0 clock from these four
 * numbers, so the table stays tiny while the flavour comes from real scripts.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.EroDeckAxisStyle = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var AXIS_IDS = ['L0', 'L1', 'L2', 'L3', 'R0', 'R1', 'R2', 'V0', 'V1', 'V2', 'A0', 'A1', 'A2'];
  var DRIVABLE = ['L1', 'L2', 'R0', 'R1', 'R2', 'V0', 'V1'];   // what the player synthesises
  var LABEL_TO_AXIS = {
    Default: 'L0', Stroke: 'L0', Surge: 'L1', Sway: 'L2', Suck: 'L3',
    Twist: 'R0', Roll: 'R1', Pitch: 'R2', Vibe: 'V0', Pump: 'V1', Valve: 'V2',
    A0: 'A0', A1: 'A1', A2: 'A2'
  };
  var CHANNEL_TO_AXIS = { stroke: 'L0', surge: 'L1', sway: 'L2', suck: 'L3', twist: 'R0', roll: 'R1', pitch: 'R2', vib: 'V0', lube: 'V1', suckmanual: 'A0' };
  var SUFFIXES = [
    ['.surge', 'L1'], ['.l1', 'L1'], ['.sway', 'L2'], ['.l2', 'L2'], ['.suck', 'L3'], ['.l3', 'L3'],
    ['.twist', 'R0'], ['.r0', 'R0'], ['.roll', 'R1'], ['.r1', 'R1'], ['.pitch', 'R2'], ['.r2', 'R2'],
    ['.vibe', 'V0'], ['.vibration', 'V0'], ['.vib', 'V0'], ['.v0', 'V0'], ['.pump', 'V1'], ['.lube', 'V1'], ['.v1', 'V1'],
    ['.valve', 'V2'], ['.v2', 'V2'], ['.stroke', 'L0'], ['.l0', 'L0']
  ];
  var MIN_AXIS_RANGE = 6;   // flatter than this = the author did not drive the axis
  var PROM = 6;             // pos-unit prominence for stroke/peak detection

  function detectAxisFromFilename(name) {
    var lower = String(name || '').toLowerCase();
    for (var i = 0; i < SUFFIXES.length; i++) {
      if (lower.indexOf(SUFFIXES[i][0] + '.funscript') !== -1) return SUFFIXES[i][1];
    }
    return null;
  }
  function labelToAxisId(label) { return LABEL_TO_AXIS[label] || null; }

  function sortedActions(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a || typeof a.at !== 'number' || typeof a.pos !== 'number') continue;
      out.push({ at: a.at, pos: a.pos });
    }
    out.sort(function (x, y) { return x.at - y.at; });
    return out;
  }

  // {axisId: actions[]} from one funscript document. `label` is the
  // funscriptLinks key (Default/Twist/…), `filename` the file's name; a
  // merged multi-axis file (axes[] / channels{}) contributes every axis.
  function axesFromFunscriptJson(doc, label, filename) {
    var out = {};
    if (!doc || typeof doc !== 'object') return out;
    var primary = labelToAxisId(label) || detectAxisFromFilename(filename) || (label === 'Default' ? 'L0' : null);
    if (!primary && Array.isArray(doc.actions) && doc.actions.length && !Array.isArray(doc.axes)) primary = 'L0';
    if (primary && Array.isArray(doc.actions) && doc.actions.length) out[primary] = sortedActions(doc.actions);
    if (Array.isArray(doc.axes)) {
      for (var i = 0; i < doc.axes.length; i++) {
        var ax = doc.axes[i];
        if (!ax || !ax.id || !Array.isArray(ax.actions) || !ax.actions.length) continue;
        var aid = String(ax.id).toUpperCase();
        if (!out[aid]) out[aid] = sortedActions(ax.actions);
      }
    }
    if (doc.channels && typeof doc.channels === 'object' && !Array.isArray(doc.channels)) {
      var names = Object.keys(doc.channels);
      for (var j = 0; j < names.length; j++) {
        var ch = doc.channels[names[j]];
        if (!ch || !Array.isArray(ch.actions) || !ch.actions.length) continue;
        var cid = CHANNEL_TO_AXIS[names[j].toLowerCase()] || names[j].toUpperCase();
        if (!out[cid]) out[cid] = sortedActions(ch.actions);
      }
    }
    return out;
  }

  function maximaTimes(actions, prom) {
    var out = [];
    if (!actions || actions.length < 3) return out;
    var lastEx = actions[0], dir = 0;
    for (var i = 1; i < actions.length; i++) {
      var d = actions[i].pos - actions[i - 1].pos;
      var nd = d > 0 ? 1 : d < 0 ? -1 : dir;
      if (dir > 0 && nd < 0) {
        var c = actions[i - 1];
        if (Math.abs(c.pos - lastEx.pos) >= prom) { out.push(c.at); lastEx = c; }
      } else if (dir < 0 && nd > 0) {
        lastEx = actions[i - 1];
      }
      if (nd !== 0) dir = nd;
    }
    return out;
  }
  function medianOf(arr) {
    if (!arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function strokePeriodMs(actions, prom) {
    var mx = maximaTimes(actions, prom == null ? PROM : prom);
    var iv = [];
    for (var i = 1; i < mx.length; i++) iv.push(mx[i] - mx[i - 1]);
    return medianOf(iv);
  }
  function sampleActionsAt(a, t) {
    if (!a || !a.length) return 50;
    if (t <= a[0].at) return a[0].pos;
    if (t >= a[a.length - 1].at) return a[a.length - 1].pos;
    var lo = 0, hi = a.length - 1;
    while (lo < hi - 1) { var m = (lo + hi) >> 1; if (a[m].at <= t) lo = m; else hi = m; }
    var x = a[lo], y = a[hi];
    var f = (t - x.at) / (y.at - x.at);
    return x.pos + (y.pos - x.pos) * f;
  }
  // Phase offset (radians) of `ax` relative to `ref`, by max cross-correlation
  // within ±half a period; 0 when not measurable. Sampled over at most ~4 min
  // so a long script does not cost seconds to analyse.
  function phaseOffsetRad(ref, ax, periodMs) {
    if (!ref || !ref.length || !periodMs) return 0;
    var dt = Math.max(20, periodMs / 16);
    var t0 = Math.max(ref[0].at, ax[0].at), t1 = Math.min(ref[ref.length - 1].at, ax[ax.length - 1].at);
    if (t1 - t0 < periodMs * 2) return 0;
    t1 = Math.min(t1, t0 + 240000);
    var R = [], A = [];
    for (var t = t0; t <= t1; t += dt) { R.push(sampleActionsAt(ref, t)); A.push(sampleActionsAt(ax, t)); }
    var dm = function (arr) { var m = 0; for (var i = 0; i < arr.length; i++) m += arr[i]; m /= arr.length; return arr.map(function (v) { return v - m; }); };
    var Rn = dm(R), An = dm(A);
    var maxLag = Math.max(1, Math.round((periodMs / 2) / dt));
    var best = -Infinity, bestLag = 0;
    for (var lag = -maxLag; lag <= maxLag; lag++) {
      var s = 0, c = 0;
      for (var i = 0; i < Rn.length; i++) { var j = i + lag; if (j < 0 || j >= An.length) continue; s += Rn[i] * An[j]; c++; }
      if (c && s / c > best) { best = s / c; bestLag = lag; }
    }
    return -(bestLag * dt / periodMs) * 2 * Math.PI;
  }

  // {axisId: {ratio, phaseRad, center, amp}} for the drivable non-L0 axes of
  // one script set, or null when the author drove none of them.
  function analyzeAxes(axesMap) {
    var l0 = axesMap.L0 || null;
    var l0p = l0 ? strokePeriodMs(l0, PROM) : 0;
    var style = {};
    var ids = Object.keys(axesMap);
    for (var i = 0; i < ids.length; i++) {
      var aid = ids[i];
      if (aid === 'L0' || DRIVABLE.indexOf(aid) === -1) continue;
      var acts = axesMap[aid];
      if (!acts || acts.length < 4) continue;
      var mn = Infinity, mx = -Infinity, sum = 0;
      for (var k = 0; k < acts.length; k++) { var p = acts[k].pos; if (p < mn) mn = p; if (p > mx) mx = p; sum += p; }
      var range = mx - mn;
      if (range < MIN_AXIS_RANGE) continue;
      var axisP = strokePeriodMs(acts, PROM);
      var ratio = (l0p && axisP) ? l0p / axisP : (axisP ? 1 : 0.5);
      ratio = Math.max(0.1, Math.min(3, ratio));
      var phaseRad = l0 ? phaseOffsetRad(l0, acts, l0p || axisP || 600) : 0;
      style[aid] = {
        ratio: Math.round(ratio * 1000) / 1000,
        phaseRad: Math.round(phaseRad * 1000) / 1000,
        center: Math.round(sum / acts.length),
        amp: Math.round(range / 2)
      };
    }
    return Object.keys(style).length ? style : null;
  }

  return {
    AXIS_IDS: AXIS_IDS, DRIVABLE: DRIVABLE, MIN_AXIS_RANGE: MIN_AXIS_RANGE, PROM: PROM,
    detectAxisFromFilename: detectAxisFromFilename, labelToAxisId: labelToAxisId,
    axesFromFunscriptJson: axesFromFunscriptJson, maximaTimes: maximaTimes, medianOf: medianOf,
    strokePeriodMs: strokePeriodMs, sampleActionsAt: sampleActionsAt, phaseOffsetRad: phaseOffsetRad,
    analyzeAxes: analyzeAxes
  };
});
