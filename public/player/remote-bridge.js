(function() {
  'use strict';

  const REMOTE_WS_PATH = '/ws/remote';
  const REMOTE_SYNC_MS = 250;
  const REMOTE_HEATMAP_SEGMENTS = 160;
  // Per-axis point budget for the timeline snapshot shipped to the phone.
  // Denser axes are min-max downsampled to fit; the player's own funscripts
  // are never modified.
  const REMOTE_TIMELINE_MAX_POINTS = 2000;
  // Player-side WS backpressure cap (bytes). When the socket's send buffer
  // exceeds this, periodic light state frames (no timeline/queueItems) are
  // skipped for the tick. The server applies its own 256KB cap per controller.
  const REMOTE_SEND_BUFFER_LIMIT = 131072;
  const SESSION_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const AXES_META = [
    { id: 'L0', name: 'Stroke' },
    { id: 'L1', name: 'Surge' },
    { id: 'L2', name: 'Sway' },
    { id: 'R0', name: 'Twist' },
    { id: 'R1', name: 'Roll' },
    { id: 'R2', name: 'Pitch' },
    { id: 'V0', name: 'Vibe' },
    { id: 'V1', name: 'Pump' }
  ];

  let remoteSession = '';
  let remoteSocket = null;
  let remoteReconnectTimer = null;
  let remoteSyncTimer = null;
  let remoteNetworkInfo = null;
  let remotePresence = { controllerCount: 0, playerConnected: false };
  let remoteUi = null;
  let remoteLastSignature = '';
  let remoteLastTimelineKey = '';
  let remoteLastQueueKey = '';
  let remoteTimelineCache = { key: '', snapshot: null };
  let remoteQueueCache = { key: '', items: [], title: '' };

  // ---- Phone-driven library / queue / playlist / history ------------------
  // WHY: the phone remote can build queues and edit playlists / history /
  // preference flags exactly like the desktop sidebar. Everything persists
  // through the same localStorage keys inject.js uses, so both UIs agree.
  const PREF_KEYS = {
    dedupe: 'erodeck_shuffle_dedupe',
    deprioritize: 'erodeck_shuffle_deprioritize',
    borrow: 'erodeck_borrow_multiaxis',
    blankFill: 'erodeck_blank_fill',
    videoFilter: 'erodeck_shuffle_video_filter',
    playAllAxis: 'erodeck_playall_axis',
    axisNames: 'erodeck_axis_names',
    axisNamesMode: 'erodeck_axis_names_mode'
  };
  const ALL_AXIS_LABELS = ['Default', 'Surge', 'Sway', 'Twist', 'Roll', 'Pitch', 'Vibe', 'Pump', 'Valve', 'Suck'];
  const PLAYLISTS_KEY = 'erodeck_playlists';
  const HISTORY_KEY = 'erodeck_play_history';
  const BORROW_DONORS_KEY = 'erodeck_borrow_donors';
  const BORROW_POOL_SIZE = 3;       // donors per single-axis item (= inject.js)
  const REMOTE_HISTORY_LIMIT = 30;  // entries shipped in state.history
  const REMOTE_FETCH_TIMEOUT_MS = 60000;
  let libraryBusy = false;
  let remoteNotice = null;          // { id, text, ts } - last toast-worthy event
  let remoteNoticeSeq = 0;
  let remoteLastPlaylistsKey = '';
  let remoteLastHistoryKey = '';
  let remotePlaylistsCache = { raw: null, key: 'none', list: [] };
  let remoteHistoryCache = { raw: null, key: 'none', list: [] };
  let remoteAxisNamesCache = { raw: null, list: [] };

  // Loop / repeat state — driven by the phone controller.
  //   'off'   no looping
  //   'full'  whole video loops continuously
  //   'range' loop within [loopRangeStart, loopRangeEnd]
  let loopMode = 'off';
  let loopRangeStart = 0;
  let loopRangeEnd = 0;
  let loopWatchTimer = null;
  const LOOP_WATCH_MS = 40;
  // Guard against re-entrant seeks immediately after we snap back to start.
  let loopJustSnappedAt = 0;

  function sanitizeSession(value) {
    return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  }

  function randomSessionCode() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += SESSION_CHARS[bytes[i] % SESSION_CHARS.length];
    }
    return out;
  }

  // Stable per-browser session code. A phone that paired once keeps following
  // this machine's NEWEST player tab: opening another player tab joins the same
  // code, which replaces the old player socket on the server. No QR / code
  // re-entry on the phone.
  const REMOTE_SESSION_KEY = 'erodeck_remote_session';
  function readStoredSession() {
    try { return sanitizeSession(localStorage.getItem(REMOTE_SESSION_KEY) || ''); } catch (e) { return ''; }
  }
  function storeSession(code) {
    try { localStorage.setItem(REMOTE_SESSION_KEY, code); } catch (e) {}
  }

  function ensureRemoteSession() {
    const url = new URL(window.location.href);
    let nextSession = sanitizeSession(url.searchParams.get('session'));
    if (!nextSession) {
      nextSession = readStoredSession() || randomSessionCode();
      url.searchParams.set('session', nextSession);
      history.replaceState({}, '', url.toString());
    }
    storeSession(nextSession);
    return nextSession;
  }

  function setRemoteSession(nextSession, options) {
    remoteSession = sanitizeSession(nextSession) || randomSessionCode();
    // A 'replaced' rotation (another tab took the stable code) must not
    // overwrite the stable code that the newer tab is using.
    if (!options || options.persist !== false) storeSession(remoteSession);
    const url = new URL(window.location.href);
    url.searchParams.set('session', remoteSession);
    history.replaceState({}, '', url.toString());
    remoteLastSignature = '';
    remoteLastTimelineKey = '';
    remoteLastQueueKey = '';
    remoteLastPlaylistsKey = '';
    remoteLastHistoryKey = '';
    updateRemoteUi();
    fetchRemoteNetworkInfo();
    if (remoteSocket && remoteSocket.readyState === WebSocket.OPEN) {
      sendRemote({ type: 'join', role: 'player', session: remoteSession });
      pushRemoteState(true);
    }
  }

  function sendRemote(payload) {
    if (!remoteSocket || remoteSocket.readyState !== WebSocket.OPEN) return;
    remoteSocket.send(JSON.stringify(payload));
  }

  function getRemoteSocketUrl() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return protocol + '//' + window.location.host + REMOTE_WS_PATH;
  }

  function ensureRemoteStyles() {
    if (document.getElementById('remoteBridgeStyles')) return;
    const style = document.createElement('style');
    style.id = 'remoteBridgeStyles';
    style.textContent = [
      '.remote-launch-btn{display:flex;align-items:center;gap:8px;padding:4px 12px;border:1px solid var(--border);border-radius:999px;background:linear-gradient(135deg,rgba(14,116,144,0.22),rgba(217,119,6,0.18));color:var(--text);cursor:pointer;font-size:12px;font-weight:600;transition:transform .15s ease,background .15s ease,border-color .15s ease;}',
      '.remote-launch-btn:hover{transform:translateY(-1px);border-color:rgba(56,189,248,.45);background:linear-gradient(135deg,rgba(14,116,144,.32),rgba(217,119,6,.24));}',
      '.remote-launch-dot{width:9px;height:9px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 2px rgba(239,68,68,.16);}',
      '.remote-launch-dot.online{background:#22c55e;box-shadow:0 0 0 2px rgba(34,197,94,.18);}',
      '.remote-launch-count{min-width:18px;height:18px;padding:0 6px;border-radius:999px;background:rgba(255,255,255,.08);display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;}',
      '.remote-modal{position:fixed;inset:0;display:none;align-items:center;justify-content:center;background:rgba(2,6,23,.76);backdrop-filter:blur(10px);z-index:1400;padding:20px;}',
      '.remote-modal.open{display:flex;}',
      '.remote-sheet{width:min(780px,100%);border-radius:24px;background:linear-gradient(165deg,#091018,#141b2a 58%,#22110f 100%);border:1px solid rgba(148,163,184,.18);box-shadow:0 22px 80px rgba(0,0,0,.45);padding:20px;color:#e5eef8;}',
      '.remote-sheet-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:18px;}',
      '.remote-sheet-title{font-size:22px;font-weight:700;letter-spacing:.02em;}',
      '.remote-sheet-subtitle{font-size:13px;color:#9fb1c8;line-height:1.5;margin-top:6px;}',
      '.remote-close-btn{width:38px;height:38px;border-radius:12px;border:1px solid rgba(148,163,184,.18);background:rgba(15,23,42,.55);color:#e5eef8;cursor:pointer;font-size:20px;}',
      '.remote-session-chip{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border-radius:999px;border:1px solid rgba(56,189,248,.32);background:rgba(8,47,73,.45);font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;margin-top:12px;}',
      '.remote-sheet-grid{display:grid;grid-template-columns:280px 1fr;gap:18px;}',
      '.remote-qr-card,.remote-link-card{background:rgba(15,23,42,.56);border:1px solid rgba(148,163,184,.16);border-radius:20px;padding:16px;}',
      '.remote-qr-shell{width:240px;max-width:100%;aspect-ratio:1;border-radius:18px;background:#fff;display:flex;align-items:center;justify-content:center;margin:0 auto;overflow:hidden;}',
      '.remote-qr-shell img{width:100%;height:100%;object-fit:cover;display:block;}',
      '.remote-qr-fallback{padding:18px;text-align:center;color:#475569;font-size:13px;line-height:1.5;}',
      '.remote-url-label{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#9fb1c8;margin-bottom:8px;}',
      '.remote-url-input{width:100%;border:none;border-radius:16px;background:rgba(2,6,23,.6);color:#f8fafc;padding:12px 14px;font-size:13px;line-height:1.5;}',
      '.remote-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;}',
      '.remote-action-btn{border:none;border-radius:14px;padding:11px 16px;cursor:pointer;font-size:13px;font-weight:700;color:#08111e;background:linear-gradient(135deg,#38bdf8,#f59e0b);}',
      '.remote-action-btn.secondary{background:rgba(15,23,42,.72);color:#e5eef8;border:1px solid rgba(148,163,184,.18);}',
      '.remote-meta{display:grid;gap:8px;margin-top:14px;font-size:13px;color:#cbd5e1;}',
      '.remote-meta-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 12px;border-radius:14px;background:rgba(2,6,23,.35);}',
      '.remote-meta-row strong{color:#f8fafc;font-size:13px;}',
      '.remote-note{margin-top:14px;padding:12px 14px;border-radius:16px;background:rgba(8,47,73,.35);color:#bfdbfe;font-size:12px;line-height:1.6;}',
      '.remote-alt-hosts{margin-top:12px;font-size:12px;color:#94a3b8;line-height:1.7;word-break:break-all;}',
      '@media (max-width:700px){.remote-sheet-grid{grid-template-columns:1fr;}.remote-sheet{padding:16px;}.remote-sheet-title{font-size:18px;}}'
    ].join('');
    document.head.appendChild(style);
  }

  function buildRemoteUi() {
    if (remoteUi) return remoteUi;

    ensureRemoteStyles();

    const headerRight = document.querySelector('.header-right');
    if (headerRight) {
      const launchBtn = document.createElement('button');
      launchBtn.className = 'remote-launch-btn';
      launchBtn.type = 'button';
      launchBtn.innerHTML = [
        '<span class="remote-launch-dot" id="remoteLaunchDot"></span>',
        '<span>Remote</span>',
        '<span class="remote-launch-count" id="remoteLaunchCount">0</span>'
      ].join('');
      headerRight.insertBefore(launchBtn, headerRight.firstChild);
      launchBtn.addEventListener('click', function() {
        remoteUi.modal.classList.add('open');
      });
      remoteUi = { launchBtn: launchBtn };
    } else {
      remoteUi = {};
    }

    const modal = document.createElement('div');
    modal.className = 'remote-modal';
    modal.innerHTML = [
      '<div class="remote-sheet">',
      '  <div class="remote-sheet-header">',
      '    <div>',
      '      <div class="remote-sheet-title">Mobile Remote</div>',
      '      <div class="remote-sheet-subtitle">Scan the QR code from your phone or open the link manually. The player and phone must stay on the same LAN.</div>',
      '      <div class="remote-session-chip">Session <strong id="remoteSessionValue"></strong></div>',
      '    </div>',
      '    <button class="remote-close-btn" id="remoteCloseBtn" type="button">&times;</button>',
      '  </div>',
      '  <div class="remote-sheet-grid">',
      '    <div class="remote-qr-card">',
      '      <div class="remote-qr-shell"><img id="remoteQrImage" alt="Remote QR code"><div class="remote-qr-fallback" id="remoteQrFallback" style="display:none;">QR service is unavailable right now.<br>Use the short code or copy the link below.</div></div>',
      '    </div>',
      '    <div class="remote-link-card">',
      '      <div class="remote-url-label">Phone Link</div>',
      '      <input class="remote-url-input" id="remoteUrlInput" type="text" readonly value="">',
      '      <div class="remote-actions">',
      '        <button class="remote-action-btn" id="remoteCopyBtn" type="button">Copy Link</button>',
      '        <button class="remote-action-btn secondary" id="remoteOpenBtn" type="button">Open Remote Here</button>',
      '        <button class="remote-action-btn secondary" id="remoteRefreshBtn" type="button">New Code</button>',
      '      </div>',
      '      <div class="remote-meta">',
      '        <div class="remote-meta-row"><span>LAN Host</span><strong id="remoteHostValue">Resolving...</strong></div>',
      '        <div class="remote-meta-row"><span>Controllers</span><strong id="remoteControllerValue">0 connected</strong></div>',
      '      </div>',
      '      <div class="remote-note">First-time SR6 pairing still needs a click on the desktop player. After pairing, the phone can reconnect and disconnect the device.</div>',
      '      <div class="remote-alt-hosts" id="remoteAltHosts"></div>',
      '    </div>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(modal);

    modal.addEventListener('click', function(event) {
      if (event.target === modal) modal.classList.remove('open');
    });
    modal.querySelector('#remoteCloseBtn').addEventListener('click', function() {
      modal.classList.remove('open');
    });

    modal.querySelector('#remoteCopyBtn').addEventListener('click', async function() {
      const input = modal.querySelector('#remoteUrlInput');
      if (!input.value) return;
      try {
        await navigator.clipboard.writeText(input.value);
      } catch (err) {
        input.select();
        document.execCommand('copy');
      }
    });

    modal.querySelector('#remoteOpenBtn').addEventListener('click', function() {
      const input = modal.querySelector('#remoteUrlInput');
      if (input.value) window.open(input.value, '_blank', 'noopener');
    });

    modal.querySelector('#remoteRefreshBtn').addEventListener('click', function() {
      setRemoteSession(randomSessionCode());
    });

    remoteUi.modal = modal;
    remoteUi.launchDot = document.getElementById('remoteLaunchDot');
    remoteUi.launchCount = document.getElementById('remoteLaunchCount');
    remoteUi.sessionValue = modal.querySelector('#remoteSessionValue');
    remoteUi.urlInput = modal.querySelector('#remoteUrlInput');
    remoteUi.hostValue = modal.querySelector('#remoteHostValue');
    remoteUi.controllerValue = modal.querySelector('#remoteControllerValue');
    remoteUi.altHosts = modal.querySelector('#remoteAltHosts');
    remoteUi.qrImage = modal.querySelector('#remoteQrImage');
    remoteUi.qrFallback = modal.querySelector('#remoteQrFallback');
    return remoteUi;
  }

  function renderQrCode(url) {
    if (!remoteUi) return;
    remoteUi.qrFallback.style.display = 'none';
    remoteUi.qrImage.style.display = 'block';
    remoteUi.qrImage.onerror = function() {
      if (!remoteUi.qrImage.dataset.fallbackTried) {
        remoteUi.qrImage.dataset.fallbackTried = '1';
        remoteUi.qrImage.src = 'https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=' + encodeURIComponent(url);
        return;
      }
      remoteUi.qrImage.style.display = 'none';
      remoteUi.qrFallback.style.display = 'block';
    };
    remoteUi.qrImage.dataset.fallbackTried = '';
    remoteUi.qrImage.referrerPolicy = 'no-referrer';
    remoteUi.qrImage.src = 'https://quickchart.io/qr?size=240&text=' + encodeURIComponent(url);
  }

  async function fetchRemoteNetworkInfo() {
    try {
      const resp = await fetch('/api/remote/network?session=' + encodeURIComponent(remoteSession));
      if (!resp.ok) throw new Error('remote network unavailable');
      remoteNetworkInfo = await resp.json();
      updateRemoteUi();
    } catch (error) {
      remoteNetworkInfo = null;
      updateRemoteUi();
    }
  }

  function updateRemoteUi() {
    if (!remoteUi) return;

    remoteUi.sessionValue.textContent = remoteSession;

    const countLabel = String(remotePresence.controllerCount || 0);
    if (remoteUi.launchCount) remoteUi.launchCount.textContent = countLabel;
    if (remoteUi.controllerValue) {
      remoteUi.controllerValue.textContent = countLabel + (countLabel === '1' ? ' connected' : ' connected');
    }

    if (remoteUi.launchDot) {
      remoteUi.launchDot.classList.toggle('online', !!remotePresence.playerConnected);
    }

    const controllerUrl = remoteNetworkInfo && remoteNetworkInfo.controllerUrl ? remoteNetworkInfo.controllerUrl : '';
    remoteUi.urlInput.value = controllerUrl;
    remoteUi.hostValue.textContent = remoteNetworkInfo && remoteNetworkInfo.preferredHost ? remoteNetworkInfo.preferredHost + ':' + remoteNetworkInfo.port : 'LAN host unavailable';

    if (controllerUrl) {
      renderQrCode(controllerUrl);
    } else if (remoteUi.qrImage) {
      remoteUi.qrImage.style.display = 'none';
      remoteUi.qrFallback.style.display = 'block';
    }

    const addresses = remoteNetworkInfo && Array.isArray(remoteNetworkInfo.addresses) ? remoteNetworkInfo.addresses : [];
    if (addresses.length > 1) {
      remoteUi.altHosts.textContent = 'Alt hosts: ' + addresses.map(function(item) {
        return item.address + ':' + remoteNetworkInfo.port;
      }).join('  |  ');
    } else {
      remoteUi.altHosts.textContent = '';
    }
  }

  function updateRemoteControlsUi() {
    const speedEl = document.getElementById('globalSpeed');
    const speedValueEl = document.getElementById('globalSpeedVal');
    if (speedEl) speedEl.value = String(globalSpeed);
    if (speedValueEl) speedValueEl.textContent = globalSpeed.toFixed(1) + 'x';

    const offsetEl = document.getElementById('globalOffset');
    const offsetValueEl = document.getElementById('globalOffsetVal');
    if (offsetEl) offsetEl.value = String(globalOffset);
    if (offsetValueEl) offsetValueEl.textContent = String(globalOffset) + 'ms';
  }

  function getAxisColor(axisId) {
    if (typeof AXES !== 'undefined' && Array.isArray(AXES)) {
      for (let i = 0; i < AXES.length; i++) {
        if (AXES[i].id === axisId && AXES[i].color) return AXES[i].color;
      }
    }
    const fallback = {
      L0: '#6366f1',
      L1: '#8b5cf6',
      L2: '#a78bfa',
      R0: '#f97316',
      R1: '#22c55e',
      R2: '#ef4444',
      V0: '#ec4899',
      V1: '#14b8a6'
    };
    return fallback[axisId] || '#94a3b8';
  }

  function cloneTimelineAction(action) {
    return {
      at: Math.round(Number(action.at) || 0),
      pos: Math.max(0, Math.min(100, Number(action.pos) || 0))
    };
  }

  function cloneTimelineActions(actions) {
    if (!Array.isArray(actions) || actions.length === 0) return [];
    return actions.map(cloneTimelineAction);
  }

  // Min-max bucket downsampling for the phone-bound timeline copy. Dense axes
  // would otherwise serialize into multi-MB state frames that stall the
  // controller. Splitting the time range into buckets and keeping each
  // bucket's lowest- and highest-pos original points preserves the waveform
  // envelope the phone actually renders. Only the transmitted copy is shaped;
  // the player's funscripts stay untouched.
  function downsampleTimelineActions(actions) {
    if (!Array.isArray(actions) || actions.length <= REMOTE_TIMELINE_MAX_POINTS) {
      return cloneTimelineActions(actions);
    }
    const n = actions.length;
    const t0 = Number(actions[0].at) || 0;
    const span = (Number(actions[n - 1].at) || 0) - t0;
    if (!(span > 0)) {
      // Degenerate script (all points share one timestamp) — truncate but keep
      // the real last point so the tail of the envelope survives.
      const head = actions.slice(0, REMOTE_TIMELINE_MAX_POINTS - 1);
      head.push(actions[n - 1]);
      return cloneTimelineActions(head);
    }
    // First + last are always kept, so the interior budget is (max - 2)
    // points, i.e. (max - 2) / 2 buckets each holding a {min, max} pair.
    const bucketCount = (REMOTE_TIMELINE_MAX_POINTS - 2) >> 1;
    const minIdxByBucket = new Int32Array(bucketCount).fill(-1);
    const maxIdxByBucket = new Int32Array(bucketCount).fill(-1);
    const minPosByBucket = new Float64Array(bucketCount);
    const maxPosByBucket = new Float64Array(bucketCount);
    for (let i = 1; i < n - 1; i++) {
      const at = Number(actions[i].at) || 0;
      let b = Math.floor(((at - t0) / span) * bucketCount);
      if (b < 0) b = 0;
      else if (b >= bucketCount) b = bucketCount - 1;
      const pos = Number(actions[i].pos) || 0;
      if (minIdxByBucket[b] < 0) {
        minIdxByBucket[b] = i;
        minPosByBucket[b] = pos;
        maxIdxByBucket[b] = i;
        maxPosByBucket[b] = pos;
      } else {
        if (pos < minPosByBucket[b]) { minIdxByBucket[b] = i; minPosByBucket[b] = pos; }
        if (pos > maxPosByBucket[b]) { maxIdxByBucket[b] = i; maxPosByBucket[b] = pos; }
      }
    }
    const out = [cloneTimelineAction(actions[0])];
    for (let b = 0; b < bucketCount; b++) {
      const lo = minIdxByBucket[b];
      if (lo < 0) continue;
      const hi = maxIdxByBucket[b];
      // Actions are time-sorted, so emitting by ascending index keeps the
      // bucket's two survivors in time order.
      if (lo === hi) {
        out.push(cloneTimelineAction(actions[lo]));
      } else if (lo < hi) {
        out.push(cloneTimelineAction(actions[lo]));
        out.push(cloneTimelineAction(actions[hi]));
      } else {
        out.push(cloneTimelineAction(actions[hi]));
        out.push(cloneTimelineAction(actions[lo]));
      }
    }
    out.push(cloneTimelineAction(actions[n - 1]));
    return out;
  }

  function getTimelineSnapshot() {
    // While the player is switching tracks and synthesis (multi-axis borrow /
    // blank fill) hasn't landed yet, `funscripts` briefly holds pre-synthesis
    // data. Ship a lightweight pending placeholder instead — remote.html
    // renders it as "Loading script timeline…" rather than a stale waveform.
    // index.html owns the flag: it clears it and calls
    // notifyRemoteStateChange(true) once synthesis completes, so the real
    // snapshot goes out exactly once via the key change.
    if (window.erodeckSynthPending) {
      return {
        key: 'pending',
        snapshot: { key: 'pending', pending: true, duration: 0, heatmap: [], axes: [] }
      };
    }

    const durationSec = timingSource && timingSource.duration ? timingSource.duration : 0;
    if (!durationSec || !isFinite(durationSec)) {
      if (remoteTimelineCache.key !== 'none') remoteTimelineCache = { key: 'none', snapshot: null };
      return remoteTimelineCache;
    }

    const loadedAxes = [];
    for (let i = 0; i < AXES_META.length; i++) {
      const axisId = AXES_META[i].id;
      const fs = funscripts[axisId];
      if (fs && fs.actions && fs.actions.length > 1) {
        loadedAxes.push(axisId);
      }
    }

    if (loadedAxes.length === 0) {
      if (remoteTimelineCache.key !== 'none') remoteTimelineCache = { key: 'none', snapshot: null };
      return remoteTimelineCache;
    }

    const durationMs = durationSec * 1000;
    // The media token must be unique per actually-playing item. Title alone is
    // not enough: same-named variants (multi-axis vs single-axis builds of one
    // work) sit next to each other in shuffle/play-all queues and share a
    // title, so a title-only token lets the timeline key collide across a track
    // switch — the controller then thinks the waveform hasn't changed and keeps
    // showing the previous (or previous-previous) track's graph. Fold in the
    // queue item's id and its video/script URL so distinct items never collide.
    const curItem = (Array.isArray(queue) && typeof currentQueueIndex === 'number' && currentQueueIndex >= 0 && currentQueueIndex < queue.length)
      ? queue[currentQueueIndex] : null;
    const mediaToken = [
      document.getElementById('videoTitle') ? document.getElementById('videoTitle').textContent : '',
      typeof currentQueueIndex === 'number' ? currentQueueIndex : -1,
      isScriptOnly ? '1' : '0',
      curItem && curItem.id ? curItem.id : '',
      curItem ? (curItem.videoUrl || curItem.scriptUrl || '') : ''
    ].join('~');
    const key = mediaToken + '|' + durationSec.toFixed(2) + '|' + loadedAxes.map(function(axisId) {
      const actions = funscripts[axisId].actions;
      return [
        axisId,
        actions.length,
        actions[0].at,
        actions[0].pos,
        actions[actions.length - 1].at,
        actions[actions.length - 1].pos
      ].join(':');
    }).join('|');

    if (remoteTimelineCache.key === key && remoteTimelineCache.snapshot) {
      return remoteTimelineCache;
    }

    const primaryAxisId = loadedAxes[0];
    const primaryActions = funscripts[primaryAxisId].actions;
    const heatmap = typeof generateHeatmap === 'function'
      ? (generateHeatmap(primaryActions, durationMs, REMOTE_HEATMAP_SEGMENTS) || []).map(function(entry) { return entry.color; })
      : [];

    const axes = loadedAxes.map(function(axisId) {
      const meta = AXES_META.find(function(axis) { return axis.id === axisId; }) || { id: axisId, name: axisId };
      return {
        id: axisId,
        name: meta.name,
        color: getAxisColor(axisId),
        actions: downsampleTimelineActions(funscripts[axisId].actions)
      };
    });

    remoteTimelineCache = {
      key: key,
      snapshot: {
        key: key,
        duration: Number(durationSec.toFixed(2)),
        heatmap: heatmap,
        axes: axes
      }
    };
    return remoteTimelineCache;
  }

  // Fold a string into a running FNV-1a hash without allocating intermediates.
  function fnvStr(h, str) {
    if (str) {
      for (let j = 0; j < str.length; j++) {
        h ^= str.charCodeAt(j);
        h = (h * 16777619) >>> 0;
      }
    }
    h ^= 31; // field separator so a|bc and ab|c don't collide
    h = (h * 16777619) >>> 0;
    return h;
  }

  function getQueueSnapshot() {
    const titleEl = document.querySelector('.queue-header-title');
    const title = titleEl ? titleEl.textContent : 'Queue';
    const len = Array.isArray(queue) ? queue.length : 0;

    // PERF: the queue can hold ~6k items and this runs every 250 ms tick. The
    // key must be O(1): index.html bumps `queueVersion` on every mutation
    // (persist / reconcile / load), so title|length|version identifies the
    // list without touching a single item. Hashing id+title+thumb of 6k rows
    // here cost ~5-10 ms per tick on the thread that drives the device.
    // Fallback for an index.html without the counter: hash ids only.
    let key;
    if (typeof queueVersion === 'number') {
      key = title + '|' + len + '|v' + queueVersion;
    } else {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < len; i++) {
        const it = queue[i];
        h = fnvStr(h, it && it.id ? String(it.id) : '');
      }
      key = title + '|' + len + '|' + (h >>> 0).toString(36);
    }

    if (remoteQueueCache.key === key) return remoteQueueCache;

    // Queue identity changed (or first build) — now pay for the full item array.
    const items = new Array(len);
    for (let i = 0; i < len; i++) {
      const item = queue[i];
      items[i] = {
        index: i,
        id: item.id || '',
        title: item.title || 'Untitled',
        thumbnailUrl: item.thumbnailUrl || '/svg/EroDeck_CodeReady.svg',
        scriptOnly: !item.videoUrl
      };
    }
    remoteQueueCache = { key: key, items: items, title: title };
    return remoteQueueCache;
  }

  // ---- Preferences (shared localStorage flags) ----------------------------
  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function lsSet(key, value) {
    localStorage.setItem(key, value);
  }

  function toBool(v) {
    return v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
  }

  function parseJsonArray(raw) {
    try {
      const arr = JSON.parse(raw || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  // Accepts an array, a JSON array string or a comma list; keeps known labels.
  function normalizeAxisNames(value) {
    let arr = [];
    if (Array.isArray(value)) {
      arr = value;
    } else if (typeof value === 'string' && value) {
      try {
        const parsed = JSON.parse(value);
        arr = Array.isArray(parsed) ? parsed : value.split(',');
      } catch (e) {
        arr = value.split(',');
      }
    }
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const name = String(arr[i] || '').trim();
      if (ALL_AXIS_LABELS.indexOf(name) !== -1 && out.indexOf(name) === -1) out.push(name);
    }
    return out;
  }

  function readAxisNamesPref() {
    const raw = lsGet(PREF_KEYS.axisNames) || '';
    if (raw !== remoteAxisNamesCache.raw) {
      remoteAxisNamesCache = { raw: raw, list: normalizeAxisNames(raw) };
    }
    return remoteAxisNamesCache.list;
  }

  // Effective preference flags with inject.js semantics ('1' = on, else off).
  // Cheap enough to run on every 250 ms tick (8 tiny localStorage reads).
  function readPrefs() {
    const videoFilter = lsGet(PREF_KEYS.videoFilter);
    const playAllAxis = lsGet(PREF_KEYS.playAllAxis);
    return {
      dedupe: lsGet(PREF_KEYS.dedupe) !== '0', // one variant per work unless explicitly off
      deprioritize: lsGet(PREF_KEYS.deprioritize) === '1',
      borrow: lsGet(PREF_KEYS.borrow) === '1',
      blankFill: lsGet(PREF_KEYS.blankFill) === '1',
      videoFilter: (videoFilter === 'videoOnly' || videoFilter === 'scriptOnly') ? videoFilter : 'all',
      playAllAxis: (playAllAxis === 'multi' || playAllAxis === 'single') ? playAllAxis : 'all',
      axisNames: readAxisNamesPref().slice(),
      axisNamesMode: lsGet(PREF_KEYS.axisNamesMode) === 'all' ? 'all' : 'any'
    };
  }

  function writePref(key, value) {
    const lsKey = PREF_KEYS[key];
    if (!lsKey) throw new Error('unknown pref: ' + key);
    switch (key) {
      case 'dedupe':
      case 'deprioritize':
      case 'borrow':
      case 'blankFill':
        lsSet(lsKey, toBool(value) ? '1' : '0');
        break;
      case 'videoFilter':
        lsSet(lsKey, (value === 'videoOnly' || value === 'scriptOnly') ? value : 'all');
        break;
      case 'playAllAxis':
        lsSet(lsKey, (value === 'multi' || value === 'single') ? value : 'all');
        break;
      case 'axisNames':
        lsSet(lsKey, JSON.stringify(normalizeAxisNames(value)));
        break;
      case 'axisNamesMode':
        lsSet(lsKey, value === 'all' ? 'all' : 'any');
        break;
    }
  }

  // ---- Notices (one-shot toasts for the phone) ----------------------------
  function setNotice(text) {
    remoteNoticeSeq += 1;
    remoteNotice = { id: remoteNoticeSeq, text: String(text || ''), ts: Date.now() };
    return remoteNotice;
  }

  // ---- Playlists / history snapshots --------------------------------------
  function hashRaw(raw) {
    let h = 2166136261 >>> 0;
    h = fnvStr(h, raw);
    return raw.length + ':' + (h >>> 0).toString(36);
  }

  function summarizePlaylists(arr) {
    const list = [];
    for (let i = 0; i < arr.length; i++) {
      const pl = arr[i];
      if (!pl) continue;
      list.push({
        id: String(pl.id || ''),
        name: String(pl.name || 'Untitled'),
        count: Array.isArray(pl.items) ? pl.items.length : 0
      });
    }
    return list;
  }

  function historyEntries(arr, limit) {
    const out = [];
    const n = limit > 0 ? Math.min(limit, arr.length) : arr.length;
    for (let i = 0; i < n; i++) {
      const h = arr[i];
      if (!h) continue;
      out.push({
        id: h.id,
        title: h.title || 'Untitled',
        thumbnailUrl: h.thumbnailUrl || '',
        timestamp: Number(h.timestamp) || 0
      });
    }
    return out;
  }

  // Recomputed only when the raw localStorage string changes: the per-tick
  // cost is one getItem + a native string compare; the hash/parse only runs
  // when the desktop or a remote command actually edits the list.
  function getPlaylistsSnapshot() {
    const raw = lsGet(PLAYLISTS_KEY) || '';
    if (raw === remotePlaylistsCache.raw) return remotePlaylistsCache;
    remotePlaylistsCache = { raw: raw, key: hashRaw(raw), list: summarizePlaylists(parseJsonArray(raw)) };
    return remotePlaylistsCache;
  }

  function getHistorySnapshot() {
    const raw = lsGet(HISTORY_KEY) || '';
    if (raw === remoteHistoryCache.raw) return remoteHistoryCache;
    remoteHistoryCache = { raw: raw, key: hashRaw(raw), list: historyEntries(parseJsonArray(raw), REMOTE_HISTORY_LIMIT) };
    return remoteHistoryCache;
  }

  function readPlaylists() {
    return parseJsonArray(lsGet(PLAYLISTS_KEY));
  }

  function writePlaylists(list) {
    lsSet(PLAYLISTS_KEY, JSON.stringify(list));
  }

  function findPlaylistIndex(list, id) {
    const want = String(id === undefined || id === null ? '' : id);
    for (let i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id) === want) return i;
    }
    return -1;
  }

  function requirePlaylist(list, id) {
    const i = findPlaylistIndex(list, id);
    if (i < 0) throw new Error('playlist not found');
    const pl = list[i];
    if (!Array.isArray(pl.items)) pl.items = [];
    return pl;
  }

  function itemsView(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] || {};
      out.push({
        index: i,
        id: item.id || '',
        title: item.title || 'Untitled',
        thumbnailUrl: item.thumbnailUrl || '/svg/EroDeck_CodeReady.svg',
        scriptOnly: !item.videoUrl
      });
    }
    return out;
  }

  // Queue items carry borrowRefs (indices into the shared donor table); those
  // are meaningless outside the queue they were built for, so strip them when
  // saving into a playlist.
  function stripQueueItem(item) {
    const out = {};
    for (const k in item) {
      if (!Object.prototype.hasOwnProperty.call(item, k)) continue;
      if (k === 'borrowRefs' || k === 'borrowPool') continue;
      out[k] = item[k];
    }
    return out;
  }

  // index.html sets queuePersistFailed when localStorage rejected the queue
  // (QuotaExceeded): playback continues on the in-memory list, but the phone
  // should know it is not saved.
  function queuePersisted() {
    return !(typeof queuePersistFailed === 'boolean' && queuePersistFailed);
  }

  function queueSummary() {
    return {
      length: Array.isArray(queue) ? queue.length : 0,
      currentQueueIndex: typeof currentQueueIndex === 'number' ? currentQueueIndex : -1,
      persisted: queuePersisted()
    };
  }

  // Strict integer index (same rule as index.html toQueueIndex): null / '' /
  // true / [] / 1.5 all coerce through Number() into values that pass a plain
  // range test, then playQueueItem(1.5) tears playback down and throws.
  function toIndex(v, len) {
    if (typeof v === 'boolean' || v === null || v === '' || Array.isArray(v)) return -1;
    const n = Number(v);
    return (Number.isInteger(n) && n >= 0 && n < len) ? n : -1;
  }

  // ---- Library fetch + queue building -------------------------------------
  async function fetchJson(url) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(function() { controller.abort(); }, REMOTE_FETCH_TIMEOUT_MS) : 0;
    try {
      const resp = await fetch(url, controller ? { cache: 'no-store', signal: controller.signal } : { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status + ' (' + url.split('?')[0] + ')');
      return await resp.json();
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  }

  async function fetchLibraryList() {
    const rows = await fetchJson('/api/videos/list');
    return Array.isArray(rows) ? rows : [];
  }

  function getQueueBuilder() {
    const qb = window.EroDeckQueueBuilder;
    if (!qb || typeof qb.buildQueue !== 'function') {
      throw new Error('queue-builder.js not loaded - hard refresh the player (Ctrl+F5)');
    }
    return qb;
  }

  // ---- Off-thread queue building ------------------------------------------
  // WHY: with 'Dedupe variants' on, buildQueue runs computeVariantGroups over
  // the whole library (~1-1.5 s for 6k rows). This page also drives the
  // device from a rAF loop, so that block would freeze TCode output. The
  // builder is pure, so the same file runs unchanged in a Worker
  // (importScripts); structured-clone of the rows costs ~10-20 ms. Only the
  // dedupe path uses it - the plain build is ~3 ms and not worth the copy.
  // Any worker problem falls back to the synchronous call.
  const QUEUE_BUILD_WORKER_TIMEOUT_MS = 30000;
  let queueBuildWorker = null;
  let queueBuildWorkerBroken = false;
  let queueBuildSeq = 0;
  const queueBuildPending = new Map();

  function failQueueBuildWorker(reason) {
    queueBuildWorkerBroken = true;
    if (queueBuildWorker) {
      try { queueBuildWorker.terminate(); } catch (e) {}
      queueBuildWorker = null;
    }
    queueBuildPending.forEach(function(p) { p.reject(new Error(reason || 'worker failed')); });
    queueBuildPending.clear();
  }

  function getQueueBuildWorker() {
    if (queueBuildWorker || queueBuildWorkerBroken) return queueBuildWorker;
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || !window.URL || typeof URL.createObjectURL !== 'function') {
      queueBuildWorkerBroken = true;
      return null;
    }
    try {
      const src = 'importScripts(' + JSON.stringify(location.origin + '/player/queue-builder.js') + ');'
        + 'self.onmessage=function(e){var d=e.data||{};'
        + 'try{var r=self.EroDeckQueueBuilder.buildQueue(d.videos,d.spec);self.postMessage({seq:d.seq,ok:true,res:r});}'
        + 'catch(err){self.postMessage({seq:d.seq,ok:false,error:String(err&&err.message||err)});}};';
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      const w = new Worker(url);
      w.onmessage = function(e) {
        const m = e && e.data ? e.data : {};
        const p = queueBuildPending.get(m.seq);
        if (!p) return;
        queueBuildPending.delete(m.seq);
        if (m.ok) p.resolve(m.res);
        else p.reject(new Error(m.error || 'worker build failed'));
      };
      w.onerror = function(e) {
        failQueueBuildWorker(e && e.message ? e.message : 'worker error');
      };
      queueBuildWorker = w;
    } catch (e) {
      queueBuildWorkerBroken = true;
      queueBuildWorker = null;
    }
    return queueBuildWorker;
  }

  async function buildQueueOffThread(qb, videos, spec) {
    const w = spec && spec.dedupe ? getQueueBuildWorker() : null;
    if (w) {
      const seq = ++queueBuildSeq;
      const wireSpec = Object.assign({}, spec);
      if (wireSpec.donorPool === videos) delete wireSpec.donorPool; // builder defaults to `videos`; avoid cloning twice
      delete wireSpec.rng; // functions do not clone; builder defaults to Math.random
      const t0 = Date.now();
      try {
        const res = await new Promise(function(resolve, reject) {
          const timer = window.setTimeout(function() {
            queueBuildPending.delete(seq);
            reject(new Error('worker build timed out'));
          }, QUEUE_BUILD_WORKER_TIMEOUT_MS);
          queueBuildPending.set(seq, {
            resolve: function(v) { window.clearTimeout(timer); resolve(v); },
            reject: function(err) { window.clearTimeout(timer); reject(err); }
          });
          w.postMessage({ seq: seq, videos: videos, spec: wireSpec });
        });
        console.log('[FunLib remote] queue built in worker (' + (Date.now() - t0) + ' ms)');
        return res;
      } catch (e) {
        console.warn('[FunLib remote] worker build failed, building on the main thread:', e);
      }
    }
    return qb.buildQueue(videos, spec);
  }

  // Local fallbacks (same semantics as inject.js) so per-video actions keep
  // working even if queue-builder.js failed to load.
  function makeVideoItemLocal(videoData) {
    const vLinks = (videoData && videoData.videoLinks) || {};
    const videoUrl = vLinks.Local || vLinks[Object.keys(vLinks)[0]] || '';
    const fLinks = (videoData && videoData.funscriptLinks) || {};
    const scriptUrl = fLinks.Default || fLinks[Object.keys(fLinks)[0]] || '';
    if (!videoUrl && !scriptUrl) return null;
    const item = {
      id: videoData.id,
      title: videoData.threadName || 'Untitled',
      videoUrl: videoUrl,
      scriptUrl: scriptUrl,
      thumbnailUrl: videoData.thumbnailUrl || ''
    };
    if (!videoUrl && Object.keys(fLinks).length > 0) item.funscriptLinks = fLinks;
    return item;
  }

  function pickBorrowRefsLocal(donorCount, n) {
    if (!donorCount) return null;
    const count = Math.min(n, donorCount);
    const used = {};
    const refs = [];
    let guard = 0;
    while (refs.length < count && guard < 100) {
      const idx = Math.floor(Math.random() * donorCount);
      if (!used[idx]) { used[idx] = true; refs.push(idx); }
      guard++;
    }
    return refs;
  }

  function makeVideoItemShared(data) {
    const qb = window.EroDeckQueueBuilder;
    if (qb && typeof qb.makeVideoItem === 'function') return qb.makeVideoItem(data);
    return makeVideoItemLocal(data);
  }

  function pickBorrowRefsShared(donorCount, n) {
    const qb = window.EroDeckQueueBuilder;
    if (qb && typeof qb.pickBorrowRefs === 'function') return qb.pickBorrowRefs(donorCount, n);
    return pickBorrowRefsLocal(donorCount, n);
  }

  function readDonorTable() {
    if (typeof getBorrowDonorTable === 'function') return getBorrowDonorTable();
    const t = parseJsonArray(lsGet(BORROW_DONORS_KEY));
    return t.length ? t : null;
  }

  async function fetchVideoDetail(id) {
    const vid = String(id === undefined || id === null ? '' : id).trim();
    if (!vid) throw new Error('missing video id');
    return fetchJson('/api/videos/' + encodeURIComponent(vid) + '/detail');
  }

  // Query params for the phone's filtered result set (server "remote query
  // mode": cookies ignored, everything from the query string, no paging).
  function buildFilteredUrl(query) {
    const params = new URLSearchParams();
    params.set('nocookie', '1');
    params.set('slim', '1');
    params.set('limit', '0');
    const q = query && typeof query === 'object' ? query : {};
    const scalars = ['search', 'sort', 'order', 'seed', 'favorite', 'media', 'axis', 'axisNames', 'axisNamesMode', 'noscript', 'hasScript'];
    for (let i = 0; i < scalars.length; i++) {
      const k = scalars[i];
      let v = q[k];
      if (v === undefined || v === null || v === '' || v === false || v === '0' || v === 0) continue;
      if (v === true) v = '1';
      else if (Array.isArray(v)) v = v.join(',');
      params.set(k, String(v));
    }
    const lists = ['categories', 'tags', 'tagsAny', 'tagsNot', 'titleNot'];
    for (let j = 0; j < lists.length; j++) {
      const k = lists[j];
      const raw = q[k];
      const arr = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
      for (let m = 0; m < arr.length; m++) params.append(k + '[]', String(arr[m]));
    }
    return '/api/videos?' + params.toString();
  }

  const SHUFFLE_MODE_LABELS = { all: 'All', multi: 'Multi-axis', single: 'Single-axis' };

  // Does a phone query narrow the library at all? (sort / order / seed alone do not.)
  function hasFilterQuery(q) {
    if (!q || typeof q !== 'object') return false;
    const keys = ['search', 'favorite', 'media', 'axis', 'axisNames', 'noscript', 'hasScript', 'categories', 'tags', 'tagsAny', 'tagsNot', 'titleNot'];
    for (let i = 0; i < keys.length; i++) {
      const v = q[keys[i]];
      if (Array.isArray(v) ? v.length > 0 : (v !== undefined && v !== null && v !== '' && v !== false && v !== '0')) return true;
    }
    return false;
  }

  async function handleLibraryBuildQueue(payload) {
    const qb = getQueueBuilder();
    if (libraryBusy) throw new Error('busy');
    const source = (payload.source === 'playall' || payload.source === 'filtered') ? payload.source : 'shuffle';

    // 1. Persist any option the phone sent, so the desktop sidebar agrees.
    if (payload.options && typeof payload.options === 'object' && payload.persistOptions !== false) {
      const keys = Object.keys(payload.options);
      for (let i = 0; i < keys.length; i++) {
        if (PREF_KEYS[keys[i]]) writePref(keys[i], payload.options[keys[i]]);
      }
    }

    libraryBusy = true;
    pushRemoteState(true);
    try {
      // 2. Effective options always come from localStorage (inject.js semantics).
      const prefs = readPrefs();
      const history = prefs.deprioritize ? parseJsonArray(lsGet(HISTORY_KEY)) : [];

      // 4. Fetch the candidate rows (+ the whole library as donor pool when
      //    borrow is on; for 'filtered' that is a second, parallel request).
      // A phone view with filters active sends its query along with shuffle /
      // playall too, so those build from the rows the phone shows (the desktop
      // sidebar does the same through window.FunLibFilter).
      const filteredRows = source === 'filtered' || hasFilterQuery(payload.query);
      let videos;
      let donorPool = null;
      if (filteredRows) {
        const jobs = [fetchJson(buildFilteredUrl(payload.query))];
        if (prefs.borrow) jobs.push(fetchLibraryList());
        const results = await Promise.all(jobs);
        videos = results[0] && Array.isArray(results[0].videos) ? results[0].videos : [];
        if (prefs.borrow) donorPool = results[1];
      } else {
        videos = await fetchLibraryList();
        donorPool = videos;
      }

      // 5. Build the spec exactly like the desktop sidebar would.
      const common = {
        videoFilter: prefs.videoFilter,
        axisNames: prefs.axisNames,
        axisNamesMode: prefs.axisNamesMode,
        requireScript: true,
        dedupe: prefs.dedupe,
        deprioritize: prefs.deprioritize,
        history: history,
        borrow: prefs.borrow,
        borrowPoolSize: BORROW_POOL_SIZE,
        donorPool: donorPool
      };
      let spec;
      let title;
      if (source === 'shuffle') {
        const mode = (payload.mode === 'multi' || payload.mode === 'single') ? payload.mode : 'all';
        spec = Object.assign({}, common, { source: 'shuffle', mode: mode, shuffle: true });
        title = 'Shuffle ' + SHUFFLE_MODE_LABELS[mode] + (filteredRows ? ' \u00b7 filtered' : '');
      } else if (source === 'playall') {
        const sortKey = payload.sortKey === 'name' ? 'name' : 'dateAdded';
        spec = Object.assign({}, common, { source: 'playall', mode: prefs.playAllAxis, sortKey: sortKey, shuffle: false });
        title = 'Play All \u00b7 ' + (sortKey === 'name' ? 'by name' : 'by date added') + (filteredRows ? ' \u00b7 filtered' : '');
      } else {
        // The phone already filtered server-side; only script presence,
        // dedupe / deprioritize / borrow apply here.
        spec = Object.assign({}, common, {
          source: 'filtered',
          mode: 'all',
          videoFilter: 'all',
          axisNames: [],
          axisNamesMode: 'any',
          requireScript: payload.requireScript !== false,
          sortKey: 'asIs',
          shuffle: toBool(payload.shuffle)
        });
        title = payload.title ? String(payload.title) : 'Library results';
      }

      // 6. Build, 8. load, 9. notify.
      const res = await buildQueueOffThread(qb, videos, spec);
      const items = res && Array.isArray(res.items) ? res.items : [];
      if (items.length === 0) {
        setNotice('No videos available for this selection');
        return { count: 0, skipped: res ? res.skipped : null, title: title };
      }
      loadQueueItems(items, { title: title, shuffle: !!spec.shuffle, autoplayIndex: 0, donors: res.donors || null });
      const persisted = queuePersisted();
      setNotice('Queue: ' + items.length + ' videos (' + title + ')' + (persisted ? '' : ' \u2014 not saved, storage full'));
      return { count: items.length, skipped: res.skipped, title: title, persisted: persisted };
    } finally {
      libraryBusy = false;
    }
  }

  async function handleQueuePlayVideo(payload) {
    const position = (payload.position === 'now' || payload.position === 'next') ? payload.position : 'end';
    const data = await fetchVideoDetail(payload.id);
    const item = makeVideoItemShared(data);
    if (!item) throw new Error('not playable');
    // Random multi-axis: single-axis items borrow from the queue's donor table
    // (only when one exists - i.e. a queue built with borrow on).
    if (readPrefs().borrow && Number(data.axisCount) === 1) {
      const donors = readDonorTable();
      if (donors && donors.length) {
        const refs = pickBorrowRefsShared(donors.length, BORROW_POOL_SIZE);
        if (refs && refs.length) item.borrowRefs = refs;
      }
    }
    let index;
    if (!Array.isArray(queue) || queue.length === 0) {
      loadQueueItems([item], { title: 'Queue', shuffle: false, autoplayIndex: position === 'now' ? 0 : -1 });
      index = 0;
    } else {
      index = insertQueueItem(item, position);
      if (position === 'now') {
        isQueueMode = true; // the queue drives playback from here on
        playQueueItem(index).catch(function(e) { console.error('[FunLib] playQueueItem error:', e); });
      }
    }
    const title = item.title || 'Untitled';
    if (position === 'now') setNotice('Playing: ' + title);
    else if (position === 'next') setNotice('Queued next: ' + title);
    else setNotice('Added to queue (' + queue.length + ')');
    return { index: index, position: position, title: title, persisted: queuePersisted() };
  }

  function handleQueueJump(payload) {
    const index = toIndex(payload.index, Array.isArray(queue) ? queue.length : 0);
    if (index < 0) throw new Error('index out of range');
    isQueueMode = true;
    playQueueItem(index).catch(function(e) { console.error('[FunLib] playQueueItem error:', e); });
    return { index: index };
  }

  function handleQueueSavePlaylist(payload) {
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('name required');
    if (!Array.isArray(queue) || queue.length === 0) throw new Error('queue is empty');
    const items = queue.map(stripQueueItem);
    const list = readPlaylists();
    const pl = { id: 'pl_' + Date.now(), name: name, items: items };
    list.push(pl);
    writePlaylists(list);
    setNotice('Saved playlist "' + name + '" (' + items.length + ')');
    return { id: pl.id, count: items.length };
  }

  function handlePlaylistPlay(payload) {
    const pl = requirePlaylist(readPlaylists(), payload.id);
    const items = pl.items.slice();
    if (items.length === 0) throw new Error('playlist is empty');
    const shuffle = toBool(payload.shuffle);
    loadQueueItems(items, { title: pl.name || 'Playlist', shuffle: shuffle, autoplayIndex: 0, donors: null });
    setNotice('Queue: ' + items.length + ' videos (' + (pl.name || 'Playlist') + (shuffle ? ', shuffled' : '') + ')');
    return { id: pl.id, count: items.length, title: pl.name };
  }

  async function handlePlaylistAdd(payload) {
    const list = readPlaylists();
    const pl = requirePlaylist(list, payload.playlistId);
    const data = await fetchVideoDetail(payload.videoId);
    const item = makeVideoItemShared(data);
    if (!item) throw new Error('not playable');
    for (let i = 0; i < pl.items.length; i++) {
      if (pl.items[i] && pl.items[i].id === item.id) {
        setNotice('Already in "' + pl.name + '"');
        return { id: pl.id, count: pl.items.length, duplicate: true };
      }
    }
    pl.items.push(item);
    writePlaylists(list);
    setNotice('Added to "' + pl.name + '" (' + pl.items.length + ')');
    return { id: pl.id, count: pl.items.length, duplicate: false };
  }

  function handlePlaylistCreate(payload) {
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('name required');
    const list = readPlaylists();
    const pl = { id: 'pl_' + Date.now(), name: name, items: [] };
    list.push(pl);
    writePlaylists(list);
    setNotice('Created playlist "' + name + '"');
    return { id: pl.id, name: name };
  }

  function handlePlaylistRename(payload) {
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('name required');
    const list = readPlaylists();
    const pl = requirePlaylist(list, payload.id);
    pl.name = name;
    writePlaylists(list);
    return { id: pl.id, name: name };
  }

  function handlePlaylistDelete(payload) {
    const list = readPlaylists();
    const idx = findPlaylistIndex(list, payload.id);
    if (idx < 0) throw new Error('playlist not found');
    const removed = list.splice(idx, 1)[0];
    writePlaylists(list);
    setNotice('Deleted playlist "' + (removed.name || '') + '"');
    return { id: removed.id, deleted: true };
  }

  function handlePlaylistRemoveItem(payload) {
    const list = readPlaylists();
    const pl = requirePlaylist(list, payload.id);
    const index = toIndex(payload.index, pl.items.length);
    if (index < 0) throw new Error('index out of range');
    pl.items.splice(index, 1);
    writePlaylists(list);
    return { id: pl.id, count: pl.items.length };
  }

  function handlePlaylistItems(payload) {
    const pl = requirePlaylist(readPlaylists(), payload.id);
    return { id: pl.id, name: pl.name || 'Untitled', items: itemsView(pl.items) };
  }

  function handleHistoryList(payload) {
    let limit = Number(payload.limit);
    if (!(limit > 0)) limit = REMOTE_HISTORY_LIMIT;
    limit = Math.min(500, Math.floor(limit));
    return historyEntries(parseJsonArray(lsGet(HISTORY_KEY)), limit);
  }

  async function handleSetPref(payload) {
    const key = String(payload.key || '');
    if (!PREF_KEYS[key]) throw new Error('unknown pref: ' + key);
    writePref(key, payload.value);
    // Borrow / blank-fill affect the item that is playing right now.
    if ((key === 'borrow' || key === 'blankFill') && typeof rebakeSynthesis === 'function') await rebakeSynthesis();
    return { prefs: readPrefs() };
  }

  function applyRemoteAxisSetting(axisId, key, rawValue) {
    if (!axisSettings[axisId]) axisSettings[axisId] = Object.assign({}, DEFAULT_AXIS_SETTINGS);

    if (key === 'invert') {
      axisSettings[axisId].invert = !!rawValue;
    } else if (key === 'speed') {
      axisSettings[axisId].speed = Math.max(0.1, Math.min(3, Number(rawValue) || 1));
    } else if (key === 'offset') {
      axisSettings[axisId].offset = Math.max(-500, Math.min(500, Math.round(Number(rawValue) || 0)));
    } else if (key === 'min') {
      axisSettings[axisId].min = Math.max(0, Math.min(100, Math.round(Number(rawValue) || 0)));
      if (axisSettings[axisId].min > axisSettings[axisId].max) {
        axisSettings[axisId].max = axisSettings[axisId].min;
      }
    } else if (key === 'max') {
      axisSettings[axisId].max = Math.max(0, Math.min(100, Math.round(Number(rawValue) || 0)));
      if (axisSettings[axisId].max < axisSettings[axisId].min) {
        axisSettings[axisId].min = axisSettings[axisId].max;
      }
    }

    buildRangeControls();
    saveSettings();
  }

  function applyRemoteGlobalSpeed(value) {
    globalSpeed = Math.max(0.1, Math.min(3, Number(value) || 1));
    updateRemoteControlsUi();
    saveSettings();
  }

  function applyRemoteGlobalOffset(value) {
    globalOffset = Math.max(-500, Math.min(500, Math.round(Number(value) || 0)));
    updateRemoteControlsUi();
    saveSettings();
  }

  function seekToTime(targetTime) {
    if (!timingSource || !timingSource.duration) return;
    triggerSeekRamp();
    timingSource.currentTime = Math.max(0, Math.min(timingSource.duration, targetTime));
    if (typeof updateSeekBar === 'function') updateSeekBar();
    if (typeof updateTimeDisplay === 'function') updateTimeDisplay();
    if (typeof drawTimelinePlayhead === 'function') drawTimelinePlayhead();
  }

  function smoothSeekToRemoteTime(targetTime) {
    if (typeof smoothSeekToTime === 'function') {
      smoothSeekToTime(targetTime);
      return;
    }
    seekToTime(targetTime);
  }

  function hasValidLoopRange() {
    return loopRangeEnd > loopRangeStart + 0.05;
  }

  function stopLoopWatcher() {
    if (loopWatchTimer) {
      window.clearInterval(loopWatchTimer);
      loopWatchTimer = null;
    }
  }

  function startLoopWatcher() {
    stopLoopWatcher();
    loopWatchTimer = window.setInterval(function() {
      if (loopMode === 'off') {
        stopLoopWatcher();
        return;
      }
      if (!timingSource || !timingSource.duration) return;
      // If the player paused because the media reached its natural end, treat
      // that as a loop trigger when full-loop is on; otherwise we have nothing
      // to enforce while paused, so bail.
      const naturalEnd = timingSource.ended === true
        || (timingSource.paused && timingSource.currentTime >= timingSource.duration - 0.05);
      if (timingSource.paused && !(loopMode === 'full' && naturalEnd)) return;
      // Suppress the next check briefly after we just snapped back, so the
      // play-head has a chance to actually move past loopRangeStart before we
      // re-evaluate (otherwise a slightly-late `timeupdate` from the video can
      // still report a value past the end and trigger a second snap).
      if (Date.now() - loopJustSnappedAt < 120) return;

      const dur = timingSource.duration;
      const now = timingSource.currentTime;

      if (loopMode === 'full') {
        // Snap a fraction before the actual end so we don't briefly fire
        // 'ended' on the underlying media element.
        if (now >= dur - 0.15) {
          seekToTime(0);
          loopJustSnappedAt = Date.now();
          if (timingSource.paused && typeof timingSource.play === 'function') timingSource.play();
        }
        return;
      }

      if (loopMode === 'range' && hasValidLoopRange()) {
        const start = Math.max(0, Math.min(dur, loopRangeStart));
        const end = Math.max(start + 0.05, Math.min(dur, loopRangeEnd));
        if (now >= end - 0.05 || now < start - 0.05) {
          seekToTime(start);
          loopJustSnappedAt = Date.now();
          if (timingSource.paused && typeof timingSource.play === 'function') timingSource.play();
        }
      }
    }, LOOP_WATCH_MS);
  }

  function applyLoopMode(nextMode) {
    const valid = (nextMode === 'full' || nextMode === 'range') ? nextMode : 'off';
    if (valid === 'range' && !hasValidLoopRange()) {
      loopMode = 'off';
    } else {
      loopMode = valid;
    }
    if (loopMode === 'off') stopLoopWatcher();
    else startLoopWatcher();
  }

  function applyLoopRange(start, end) {
    const s = Number(start);
    const e = Number(end);
    if (!isFinite(s) || !isFinite(e)) return;
    loopRangeStart = Math.max(0, Math.min(s, e));
    loopRangeEnd = Math.max(loopRangeStart, Math.max(s, e));
    if (loopMode === 'range') {
      if (!hasValidLoopRange()) {
        loopMode = 'off';
        stopLoopWatcher();
      } else {
        startLoopWatcher();
      }
    }
  }

  function clearLoopRange() {
    loopRangeStart = 0;
    loopRangeEnd = 0;
    if (loopMode === 'range') {
      loopMode = 'off';
      stopLoopWatcher();
    }
  }

  // Commands arrive from the phone via the WS relay. `from` is the relay's id
  // of the sending controller: when the payload carries a reqId, the outcome
  // is routed back to that controller as a {type:'reply'} so the phone can
  // await commands (RPC). Handler exceptions become error replies, never
  // unhandled rejections.
  async function handleRemoteCommand(command, payload, from) {
    payload = payload || {};
    let ok = true;
    let result = null;
    let error = null;
    try {
      switch (command) {
        case 'toggle_play':
          togglePlay();
          break;
        case 'play':
          if (timingSource && timingSource.paused) timingSource.play();
          break;
        case 'pause':
          if (timingSource && !timingSource.paused) timingSource.pause();
          break;
        case 'prev':
          playPrev();
          break;
        case 'next':
          playNext();
          break;
        case 'play_queue_index': {
          const idx = toIndex(payload.index, Array.isArray(queue) ? queue.length : 0);
          if (idx >= 0) playQueueItem(idx);
          break;
        }
        case 'seek_relative':
          seekToTime((timingSource ? timingSource.currentTime : 0) + (Number(payload.seconds) || 0));
          break;
        case 'seek_to':
          if (typeof payload.time === 'number') {
            seekToTime(payload.time);
          } else if (typeof payload.fraction === 'number' && timingSource && timingSource.duration) {
            seekToTime(timingSource.duration * payload.fraction);
          }
          break;
        case 'seek_to_smooth':
          if (typeof payload.time === 'number') {
            smoothSeekToRemoteTime(payload.time);
          } else if (typeof payload.fraction === 'number' && timingSource && timingSource.duration) {
            smoothSeekToRemoteTime(timingSource.duration * payload.fraction);
          }
          break;
        case 'connect_device':
          if (!isConnected) await connectDevice();
          break;
        case 'disconnect_device':
          if (isConnected) await disconnectDevice();
          break;
        case 'set_global_speed':
          applyRemoteGlobalSpeed(payload.value);
          break;
        case 'set_playback_rate':
          if (typeof setPlaybackRate === 'function') setPlaybackRate(payload.value);
          break;
        case 'set_global_offset':
          applyRemoteGlobalOffset(payload.value);
          break;
        case 'set_volume':
          if (typeof setPlayerVolume === 'function') setPlayerVolume(payload.value, true);
          break;
        case 'set_view':
          if (typeof setViewMode === 'function') setViewMode(payload.mode, true);
          break;
        case 'set_axis_setting':
          if (payload.axisId && payload.key) applyRemoteAxisSetting(payload.axisId, payload.key, payload.value);
          break;
        case 'reset_all':
          resetAllSettings();
          break;
        case 'set_loop_mode':
          applyLoopMode(payload.mode);
          break;
        case 'set_loop_range':
          applyLoopRange(payload.start, payload.end);
          break;
        case 'clear_loop_range':
          clearLoopRange();
          break;
        case 'set_borrow':
          localStorage.setItem('erodeck_borrow_multiaxis', payload.enabled ? '1' : '0');
          if (typeof rebakeSynthesis === 'function') await rebakeSynthesis();
          break;
        case 'set_blank_fill':
          localStorage.setItem('erodeck_blank_fill', payload.enabled ? '1' : '0');
          if (typeof rebakeSynthesis === 'function') await rebakeSynthesis();
          break;
        case 'toggle_favorite':
          if (typeof toggleFavorite === 'function') return await toggleFavorite();
          break;
        case 'refresh_favorite':
          // the phone changed a favorite through REST; re-read ours
          if (typeof refreshFavoriteState === 'function') await refreshFavoriteState(true);
          break;
        case 'trash_current':
          if (typeof trashCurrent === 'function') return await trashCurrent(payload && payload.scope === 'work' ? 'work' : 'variant');
          break;
        case 'set_variant':
          if (typeof switchVariant === 'function' && payload && payload.id) return { switched: await switchVariant(String(payload.id)) };
          break;

        // ---- library / queue / playlists / history / prefs (phone) ----
        case 'library_build_queue':
          result = await handleLibraryBuildQueue(payload);
          break;
        case 'queue_play_video':
          result = await handleQueuePlayVideo(payload);
          break;
        case 'queue_remove':
          if (!removeQueueIndex(payload.index)) throw new Error('index out of range');
          result = queueSummary();
          break;
        case 'queue_move':
          // A clamped no-op (▲ on the first row) still replies ok; only a
          // malformed / out-of-range source index is an error.
          if (toIndex(payload.from, Array.isArray(queue) ? queue.length : 0) < 0) throw new Error('index out of range');
          moveQueueItem(payload.from, payload.to);
          result = queueSummary();
          break;
        case 'queue_clear':
          clearQueue();
          result = queueSummary();
          break;
        case 'queue_shuffle':
          shuffleQueueRest();
          result = queueSummary();
          break;
        case 'queue_jump':
          result = handleQueueJump(payload);
          break;
        case 'queue_save_playlist':
          result = handleQueueSavePlaylist(payload);
          break;
        case 'playlist_list':
          result = getPlaylistsSnapshot().list.slice();
          break;
        case 'playlist_items':
          result = handlePlaylistItems(payload);
          break;
        case 'playlist_play':
          result = handlePlaylistPlay(payload);
          break;
        case 'playlist_add':
          result = await handlePlaylistAdd(payload);
          break;
        case 'playlist_create':
          result = handlePlaylistCreate(payload);
          break;
        case 'playlist_rename':
          result = handlePlaylistRename(payload);
          break;
        case 'playlist_delete':
          result = handlePlaylistDelete(payload);
          break;
        case 'playlist_remove_item':
          result = handlePlaylistRemoveItem(payload);
          break;
        case 'history_list':
          result = handleHistoryList(payload);
          break;
        case 'history_clear':
          lsSet(HISTORY_KEY, '[]');
          result = { count: 0 };
          break;
        case 'set_pref':
          result = await handleSetPref(payload);
          break;
        default:
          if (payload.reqId) {
            ok = false;
            error = 'unknown command: ' + String(command);
          }
      }
    } catch (e) {
      ok = false;
      error = (e && e.message) ? String(e.message) : String(e);
      console.error('[FunLib remote] command failed:', command, e);
    } finally {
      try {
        pushRemoteState(true);
      } catch (e) {
        console.error('[FunLib remote] state push failed:', e);
      }
      if (payload && payload.reqId) {
        sendRemote({ type: 'reply', to: from || undefined, reqId: payload.reqId, ok: ok, result: result, error: error });
      }
    }
  }

  function collectRemoteState(snaps) {
    const axisValueMap = {};
    for (let i = 0; i < AXES_META.length; i++) {
      const axisId = AXES_META[i].id;
      if (axisValues[axisId] !== undefined) {
        axisValueMap[axisId] = Math.round(axisValues[axisId] * 100);
      }
    }

    const loadedAxes = [];
    for (let i = 0; i < AXES_META.length; i++) {
      if (funscripts[AXES_META[i].id]) loadedAxes.push(AXES_META[i].id);
    }

    // Snapshots are computed once per push (pushRemoteState passes them in).
    const queueSnapshot = snaps && snaps.queue ? snaps.queue : getQueueSnapshot();
    const timelineSnapshot = snaps && snaps.timeline ? snaps.timeline : getTimelineSnapshot();
    const playlistsSnapshot = snaps && snaps.playlists ? snaps.playlists : getPlaylistsSnapshot();
    const historySnapshot = snaps && snaps.history ? snaps.history : getHistorySnapshot();

    return {
      session: remoteSession,
      shortCode: remoteSession,
      title: document.getElementById('videoTitle') ? document.getElementById('videoTitle').textContent : 'FunLib Player',
      currentTime: timingSource && isFinite(timingSource.currentTime) ? Number(timingSource.currentTime.toFixed(2)) : 0,
      duration: timingSource && isFinite(timingSource.duration) ? Number(timingSource.duration.toFixed(2)) : 0,
      paused: !timingSource || !!timingSource.paused,
      connected: !!isConnected,
      deviceStatus: document.getElementById('deviceStatus') ? document.getElementById('deviceStatus').textContent : '',
      devicePort: document.getElementById('devicePort') ? document.getElementById('devicePort').textContent : '',
      queueMode: !!isQueueMode,
      queueLength: Array.isArray(queue) ? queue.length : 0,
      currentQueueIndex: typeof currentQueueIndex === 'number' ? currentQueueIndex : -1,
      queueTitle: queueSnapshot.title,
      queueKey: queueSnapshot.key,
      canPrev: !!(isQueueMode && currentQueueIndex > 0),
      canNext: !!(isQueueMode && currentQueueIndex >= 0 && (currentQueueIndex < queue.length - 1 || isShuffleMode)),
      globalSpeed: globalSpeed,
      globalOffset: globalOffset,
      axisSettings: axisSettings,
      axisValues: axisValueMap,
      loadedAxes: loadedAxes,
      controllerCount: remotePresence.controllerCount || 0,
      scriptOnly: !!isScriptOnly,
      vizMode: !!vizMode,
      volume: (typeof getPlayerVolume === 'function') ? Math.round(getPlayerVolume() * 100) : 100,
      viewMode: (typeof viewMode === 'string') ? viewMode : 'normal',
      timelineKey: timelineSnapshot.key,
      loopMode: loopMode,
      playbackRate: (typeof playbackRate === 'number') ? playbackRate : 1,
      loopRangeStart: loopRangeStart,
      loopRangeEnd: loopRangeEnd,
      // Same rule as prefs.borrow / inject.js / queue-builder: on only when
      // the key is '1' (an unset key builds queues without borrowRefs).
      borrow: (typeof localStorage !== 'undefined' && localStorage.getItem('erodeck_borrow_multiaxis') === '1'),
      blankFill: (typeof localStorage !== 'undefined' && localStorage.getItem('erodeck_blank_fill') === '1'),
      borrowAvailable: !!((typeof _synthPool !== 'undefined' && _synthPool) || (typeof synthCanBorrow === 'function' && synthCanBorrow())),
      // Script variants of the current work (player selector mirrored on the phone)
      canTrash: !!(typeof currentTrashTarget === 'function' && currentTrashTarget()),
      canFavorite: !!(typeof currentFavoriteInfo === 'function' && currentFavoriteInfo()),
      isFavorite: !!(typeof currentFavoriteInfo === 'function' && currentFavoriteInfo() && currentFavoriteInfo().isFavorite),
      variantId: (typeof currentVariants !== 'undefined' && currentVariants) ? currentVariants.currentId : '',
      variants: (typeof currentVariants !== 'undefined' && currentVariants && currentVariants.variants.length > 1)
        ? currentVariants.variants.map(function (v) { return { id: v.id, label: v.label, isPrimary: !!v.isPrimary, axisCount: v.axisCount || 0, author: v.author || '' }; })
        : [],
      // Phone library/queue control (see handleLibraryBuildQueue & friends).
      prefs: readPrefs(),
      playlistsKey: playlistsSnapshot.key,
      historyKey: historySnapshot.key,
      notice: remoteNotice,
      libraryBusy: !!libraryBusy,
      syncedAt: Date.now()
    };
  }

  function pushRemoteState(force) {
    if (!remoteSocket || remoteSocket.readyState !== WebSocket.OPEN) return;
    const snaps = {
      queue: getQueueSnapshot(),
      timeline: getTimelineSnapshot(),
      playlists: getPlaylistsSnapshot(),
      history: getHistorySnapshot()
    };
    const state = collectRemoteState(snaps);
    const timelineSnapshot = snaps.timeline;
    const queueSnapshot = snaps.queue;
    const playlistsSnapshot = snaps.playlists;
    const historySnapshot = snaps.history;
    const signature = JSON.stringify({
      title: state.title,
      currentTime: state.paused ? state.currentTime : Math.round(state.currentTime * 2) / 2,
      duration: state.duration,
      paused: state.paused,
      connected: state.connected,
      deviceStatus: state.deviceStatus,
      queueLength: state.queueLength,
      currentQueueIndex: state.currentQueueIndex,
      queueKey: state.queueKey,
      canPrev: state.canPrev,
      canNext: state.canNext,
      globalSpeed: state.globalSpeed,
      globalOffset: state.globalOffset,
      axisSettings: state.axisSettings,
      axisValues: state.axisValues,
      loadedAxes: state.loadedAxes,
      controllerCount: state.controllerCount,
      scriptOnly: state.scriptOnly,
      vizMode: state.vizMode,
      timelineKey: state.timelineKey,
      loopMode: state.loopMode,
      loopRangeStart: Math.round(state.loopRangeStart * 100) / 100,
      loopRangeEnd: Math.round(state.loopRangeEnd * 100) / 100,
      borrow: state.borrow,
      blankFill: state.blankFill,
      borrowAvailable: state.borrowAvailable,
      prefs: state.prefs,
      playlistsKey: state.playlistsKey,
      historyKey: state.historyKey,
      noticeId: state.notice ? state.notice.id : 0,
      libraryBusy: state.libraryBusy,
      volume: state.volume,
      viewMode: state.viewMode,
      // Including these in the signature ensures a state push fires the moment
      // the timeline/queue actually changes (e.g. after a shuffle switches
      // tracks and new funscripts finish loading), instead of waiting for an
      // unrelated field like currentTime to tick over.
      _timelineKey: timelineSnapshot.key,
      _queueKey: queueSnapshot.key
    });

    // `force` only skips the signature dedupe below; the heavy timeline /
    // queueItems payloads ride along purely on key changes, so command
    // responses and burst notifies no longer re-serialize megabytes of data.
    const timelineChanged = timelineSnapshot.key !== remoteLastTimelineKey;
    const queueChanged = queueSnapshot.key !== remoteLastQueueKey;
    const playlistsChanged = playlistsSnapshot.key !== remoteLastPlaylistsKey;
    const historyChanged = historySnapshot.key !== remoteLastHistoryKey;

    // Backpressure: when the socket's send buffer is congested, drop this
    // periodic light frame before any bookkeeping mutates, so the update is
    // simply retried on the next sync tick. Heavy frames (timeline/queueItems)
    // and forced pushes (command responses) always go through.
    if (!force && !timelineChanged && !queueChanged && !playlistsChanged && !historyChanged
        && remoteSocket.bufferedAmount > REMOTE_SEND_BUFFER_LIMIT) {
      return;
    }

    if (!force && signature === remoteLastSignature) return;
    remoteLastSignature = signature;

    if (timelineChanged) {
      remoteLastTimelineKey = timelineSnapshot.key;
      state.timeline = timelineSnapshot.snapshot;
    }

    if (queueChanged) {
      remoteLastQueueKey = queueSnapshot.key;
      state.queueItems = queueSnapshot.items;
    }

    // Playlist summaries / recent history ride along only on key change.
    if (playlistsChanged) {
      remoteLastPlaylistsKey = playlistsSnapshot.key;
      state.playlists = playlistsSnapshot.list;
    }

    if (historyChanged) {
      remoteLastHistoryKey = historySnapshot.key;
      state.history = historySnapshot.list;
    }

    sendRemote({ type: 'state', state: state });
  }

  function startRemoteSync() {
    if (remoteSyncTimer) window.clearInterval(remoteSyncTimer);
    remoteSyncTimer = window.setInterval(function() {
      pushRemoteState(false);
    }, REMOTE_SYNC_MS);
  }

  function connectRemoteSocket() {
    if (remoteSocket && (remoteSocket.readyState === WebSocket.OPEN || remoteSocket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (remoteReconnectTimer) {
      window.clearTimeout(remoteReconnectTimer);
      remoteReconnectTimer = null;
    }

    remoteSocket = new WebSocket(getRemoteSocketUrl());

    remoteSocket.addEventListener('open', function() {
      // A fresh connection may follow a server restart, in which case the
      // server-side lastState is empty. Null the heavy-payload keys so the
      // push below re-ships timeline + queueItems unconditionally; this also
      // covers the subsequent 'joined' confirmation without a duplicate send.
      remoteLastTimelineKey = null;
      remoteLastQueueKey = null;
      remoteLastPlaylistsKey = null;
      remoteLastHistoryKey = null;
      sendRemote({ type: 'join', role: 'player', session: remoteSession });
      pushRemoteState(true);
    });

    remoteSocket.addEventListener('message', function(event) {
      let msg = null;
      try {
        msg = JSON.parse(event.data);
      } catch (error) {
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'presence') {
        remotePresence = {
          controllerCount: Number(msg.controllerCount) || 0,
          playerConnected: !!msg.playerConnected
        };
        updateRemoteUi();
        pushRemoteState(false);
        return;
      }

      if (msg.type === 'joined') {
        remotePresence = {
          controllerCount: Number(msg.controllerCount) || 0,
          playerConnected: !!msg.playerConnected
        };
        updateRemoteUi();
        pushRemoteState(true);
        return;
      }

      if (msg.type === 'command') {
        handleRemoteCommand(msg.command, msg.payload, msg.from);
        return;
      }

      if (msg.type === 'replaced') {
        setRemoteSession(randomSessionCode(), { persist: false });
        return;
      }
    });

    remoteSocket.addEventListener('close', function() {
      remotePresence.playerConnected = false;
      updateRemoteUi();
      if (remoteReconnectTimer) window.clearTimeout(remoteReconnectTimer);
      remoteReconnectTimer = window.setTimeout(connectRemoteSocket, 1500);
    });

    remoteSocket.addEventListener('error', function() {});
  }

  function initRemoteBridge() {
    remoteSession = ensureRemoteSession();
    buildRemoteUi();
    updateRemoteUi();
    fetchRemoteNetworkInfo();
    connectRemoteSocket();
    startRemoteSync();

    window.addEventListener('beforeunload', function() {
      if (remoteSyncTimer) window.clearInterval(remoteSyncTimer);
      if (remoteReconnectTimer) window.clearTimeout(remoteReconnectTimer);
      if (remoteSocket && remoteSocket.readyState < WebSocket.CLOSING) {
        remoteSocket.close();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initRemoteBridge);
  } else {
    initRemoteBridge();
  }

  // Expose a tiny hook so the player can flush state immediately after major
  // changes (track switch, funscripts loaded) without waiting for the 250ms
  // sync tick.
  //
  // Two defenses against pulling on the player thread when nothing is
  // listening:
  //   1) Bail out unless a controller is actually connected. pushRemoteState
  //      already returns early if the socket is closed, but collecting the
  //      timeline snapshot (clone all axis actions) and queue snapshot is
  //      cheap-but-not-free, so we want to skip even that cost when nobody is
  //      watching.
  //   2) Coalesce a burst of calls (e.g. playQueueItem fires several in quick
  //      succession across funscript loads + loadedmetadata) into one push on
  //      the next animation frame. Without this, switching to the next video
  //      could trigger 3–4 full timeline serializations within a few ms.
  // rAF never fires while the tab is hidden, so coalescing must fall back to
  // setTimeout(0) there — otherwise a pending rAF handle swallows every later
  // notification until the tab is visible again (minimised player driven from
  // the phone = timeline/heatmap pushes stall). The handle can therefore be a
  // rAF id or a timeout id; track which so cancellation uses the right API.
  let pendingNotifyHandle = 0;
  let pendingNotifyIsTimeout = false;
  let pendingNotifyForce = false;

  function runPendingNotify() {
    pendingNotifyHandle = 0;
    const force = pendingNotifyForce;
    pendingNotifyForce = false;
    pushRemoteState(force);
  }

  window.notifyRemoteStateChange = function(force) {
    if (!remotePresence || (remotePresence.controllerCount | 0) <= 0) return;
    // Coalesced calls keep the strongest force semantics of the burst.
    pendingNotifyForce = pendingNotifyForce || force !== false;
    if (pendingNotifyHandle) return;
    if (document.visibilityState === 'hidden') {
      pendingNotifyIsTimeout = true;
      pendingNotifyHandle = window.setTimeout(runPendingNotify, 0);
    } else {
      pendingNotifyIsTimeout = false;
      pendingNotifyHandle = window.requestAnimationFrame(runPendingNotify);
    }
  };

  document.addEventListener('visibilitychange', function() {
    // Close the gap where a notify was scheduled via rAF while visible and the
    // tab hid before the frame fired: convert the stranded rAF into a timeout.
    if (document.visibilityState === 'hidden' && pendingNotifyHandle && !pendingNotifyIsTimeout) {
      window.cancelAnimationFrame(pendingNotifyHandle);
      pendingNotifyIsTimeout = true;
      pendingNotifyHandle = window.setTimeout(runPendingNotify, 0);
    }
  });
})();
