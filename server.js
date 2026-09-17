const path = require('path')
const http = require('http')
const fs = require('fs')
const net = require('net')
const os = require('os')
const { execFile, exec } = require('child_process')
const SysTray = require('systray2').default
const { hideConsole, showConsole: showConsoleWin } = require('node-hide-console-window')
const { WebSocketServer } = require('ws')

// --- Settings ---
const SETTINGS_PATH = path.join(__dirname, 'data', 'settings.json')
const DEFAULT_SETTINGS = { autoOpenBrowser: true, showConsole: true, importOrphanScripts: false }

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) }
    }
  } catch (e) { console.error('> Failed to load settings:', e.message) }
  return { ...DEFAULT_SETTINGS }
}
function saveSettings(s) {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true })
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2), 'utf8')
  } catch (e) { console.error('> Failed to save settings:', e.message) }
}

function getPathname(reqUrl) {
  try { return new URL(reqUrl, 'http://localhost').pathname }
  catch (e) { return reqUrl.split('?')[0] }
}

// decodeURIComponent throws URIError on malformed escapes (e.g. "%zz");
// return null so callers can answer 400 instead of crashing the request
function safeDecode(value) {
  try { return decodeURIComponent(value) } catch (e) { return null }
}

const REMOTE_WS_PATH = '/ws/remote'
const REMOTE_SESSION_RE = /[^A-Z0-9]/g
const remoteSessions = new Map()
let remoteWss = null

function sanitizeRemoteSession(value) {
  return String(value || '').trim().toUpperCase().replace(REMOTE_SESSION_RE, '').slice(0, 12)
}

function isPrivateIPv4(address) {
  return address.startsWith('10.') ||
    address.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)
}

function rankRemoteAddress(address) {
  if (address.startsWith('192.168.')) return 0
  if (address.startsWith('10.')) return 1
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) return 2
  return 3
}

function getLocalNetworkAddresses() {
  const seen = new Set()
  const result = []
  const interfaces = os.networkInterfaces()
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      const family = typeof entry.family === 'string' ? entry.family : (entry.family === 4 ? 'IPv4' : '')
      if (family !== 'IPv4' || entry.internal || !entry.address) continue
      if (seen.has(entry.address)) continue
      seen.add(entry.address)
      result.push({
        name,
        address: entry.address,
        private: isPrivateIPv4(entry.address),
      })
    }
  }
  result.sort((a, b) => {
    const diff = rankRemoteAddress(a.address) - rankRemoteAddress(b.address)
    if (diff !== 0) return diff
    return a.address.localeCompare(b.address)
  })
  return result
}

function pickRemoteHost(req) {
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
  const host = rawHost.replace(/:\d+$/, '')
  if (host && !['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'].includes(host)) {
    return host
  }
  const addresses = getLocalNetworkAddresses()
  return addresses[0] ? addresses[0].address : 'localhost'
}

function sendRemoteMessage(ws, payload) {
  if (!ws || ws.readyState !== 1) return
  try {
    ws.send(JSON.stringify(payload))
  } catch (e) {}
}

function touchRemoteSession(sessionCode) {
  let session = remoteSessions.get(sessionCode)
  if (!session) {
    session = {
      player: null,
      controllers: new Set(),
      lastState: null,
      updatedAt: Date.now(),
    }
    remoteSessions.set(sessionCode, session)
  } else {
    session.updatedAt = Date.now()
  }
  return session
}

function maybeDeleteRemoteSession(sessionCode) {
  const session = remoteSessions.get(sessionCode)
  if (!session) return
  if (!session.player && session.controllers.size === 0) {
    remoteSessions.delete(sessionCode)
  }
}

function broadcastRemotePresence(sessionCode) {
  const session = remoteSessions.get(sessionCode)
  if (!session) return
  const payload = {
    type: 'presence',
    session: sessionCode,
    playerConnected: !!session.player,
    controllerCount: session.controllers.size,
  }
  if (session.player) sendRemoteMessage(session.player, payload)
  for (const controller of session.controllers) sendRemoteMessage(controller, payload)
}

function detachRemoteSocket(ws) {
  const meta = ws._remoteMeta
  if (!meta || !meta.session || !meta.role) return
  const session = remoteSessions.get(meta.session)
  ws._remoteMeta = { session: null, role: null }
  if (!session) return

  if (meta.role === 'player') {
    if (session.player === ws) session.player = null
  } else if (meta.role === 'controller') {
    session.controllers.delete(ws)
  }

  if (session.player || session.controllers.size > 0) {
    broadcastRemotePresence(meta.session)
  } else {
    remoteSessions.delete(meta.session)
  }
}

function joinRemoteSession(ws, role, sessionCode) {
  detachRemoteSocket(ws)

  const session = touchRemoteSession(sessionCode)
  ws._remoteMeta = { session: sessionCode, role }

  if (role === 'player') {
    if (session.player && session.player !== ws) {
      sendRemoteMessage(session.player, { type: 'replaced', session: sessionCode })
      try { session.player.close(1012, 'player replaced') } catch (e) {}
    }
    session.player = ws
  } else {
    session.controllers.add(ws)
  }

  sendRemoteMessage(ws, {
    type: 'joined',
    id: ws._remoteId,
    role,
    session: sessionCode,
    playerConnected: !!session.player,
    controllerCount: session.controllers.size,
  })

  if (role === 'controller' && session.lastState) {
    sendRemoteMessage(ws, {
      type: 'state',
      session: sessionCode,
      state: session.lastState,
    })
  }

  broadcastRemotePresence(sessionCode)
}

function setupRemoteWebSocketServer(server) {
  if (remoteWss) return

  remoteWss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, socket, head) => {
    const pathname = getPathname(req.url)
    if (pathname !== REMOTE_WS_PATH) {
      socket.destroy()
      return
    }
    remoteWss.handleUpgrade(req, socket, head, (ws) => {
      remoteWss.emit('connection', ws, req)
    })
  })

  remoteWss.on('connection', (ws) => {
    ws._remoteMeta = { session: null, role: null }
    // Stable per-socket id: join/detach reset _remoteMeta, this must survive
    // them so the player can address a `reply` to the controller that asked.
    ws._remoteId = nanoid(10)
    sendRemoteMessage(ws, { type: 'hello', id: ws._remoteId })

    ws.on('message', (raw) => {
      let msg = null
      try { msg = JSON.parse(String(raw)) } catch (e) {
        sendRemoteMessage(ws, { type: 'error', message: 'Invalid JSON payload' })
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'join') {
        const role = msg.role === 'player' ? 'player' : (msg.role === 'controller' ? 'controller' : '')
        const sessionCode = sanitizeRemoteSession(msg.session)
        if (!role || !sessionCode) {
          sendRemoteMessage(ws, { type: 'error', message: 'Invalid remote session' })
          return
        }
        joinRemoteSession(ws, role, sessionCode)
        return
      }

      const meta = ws._remoteMeta
      if (!meta || !meta.session || !meta.role) {
        sendRemoteMessage(ws, { type: 'error', message: 'Join a session first' })
        return
      }

      const session = remoteSessions.get(meta.session)
      if (!session) {
        sendRemoteMessage(ws, { type: 'error', message: 'Remote session expired' })
        return
      }
      session.updatedAt = Date.now()

      if (msg.type === 'ping') {
        sendRemoteMessage(ws, { type: 'pong', ts: Date.now() })
        return
      }

      if (meta.role === 'player' && msg.type === 'state') {
        const state = msg.state || {}
        // Keep the merged snapshot only for hydrating controllers that join
        // later; broadcasting it would resend heavy timeline/queue payloads
        // on every lightweight periodic frame, so relay just this delta.
        session.lastState = { ...(session.lastState || {}), ...state }
        // "Heavy" = any one-shot field the bridge ships only on key change
        // (timeline, queueItems, playlists, history) and never re-sends until
        // the key changes again; dropping such a frame would leave the phone
        // stale until reconnect. Everything else is re-sent every tick.
        const heavy = state.timeline !== undefined || state.queueItems !== undefined
          || state.playlists !== undefined || state.history !== undefined
        for (const controller of session.controllers) {
          // Lightweight state frames are idempotent (next one comes soon) —
          // skip controllers whose socket buffer is already backed up.
          if (!heavy && controller.bufferedAmount > 262144) continue
          sendRemoteMessage(controller, {
            type: 'state',
            session: meta.session,
            state: state,
          })
        }
        return
      }

      if (meta.role === 'player' && msg.type === 'reply') {
        // RPC answer to one controller's command. Never merged into lastState
        // (it is not a state delta). Addressed (`to` set) but the controller
        // is gone -> drop it: reqIds are per-phone counters, so fanning it out
        // could settle another phone's same-numbered pending call, and the
        // departed phone already rejected its pending calls on close (a
        // reconnect gets a fresh id). Only an unaddressed reply fans out.
        const to = typeof msg.to === 'string' ? msg.to : ''
        const reply = {
          type: 'reply',
          session: meta.session,
          to,
          reqId: msg.reqId,
          ok: !!msg.ok,
          result: msg.result,
          error: msg.error,
        }
        let target = null
        if (to) {
          for (const controller of session.controllers) {
            if (controller._remoteId === to) { target = controller; break }
          }
        }
        if (target) {
          sendRemoteMessage(target, reply)
        } else if (!to) {
          for (const controller of session.controllers) sendRemoteMessage(controller, reply)
        }
        return
      }

      if (meta.role === 'controller' && msg.type === 'command') {
        if (!session.player) {
          sendRemoteMessage(ws, { type: 'error', message: 'Player is offline' })
          return
        }
        sendRemoteMessage(session.player, {
          type: 'command',
          session: meta.session,
          command: msg.command || '',
          payload: msg.payload || {},
          from: ws._remoteId,
        })
        return
      }
      // Anything else (e.g. a `reply` sent by a controller) is ignored.
    })

    ws.on('close', () => {
      detachRemoteSocket(ws)
    })
    ws.on('error', () => {
      detachRemoteSocket(ws)
    })
  })
}

const dir = path.join(__dirname)

process.env.NODE_ENV = 'production'
process.chdir(__dirname)

const requestedPort = parseInt(process.env.PORT, 10) || 3000
let currentPort = requestedPort
const hostname = '0.0.0.0'

let keepAliveTimeout = parseInt(process.env.KEEP_ALIVE_TIMEOUT, 10)
const nextConfig = {"env":{},"eslint":{"ignoreDuringBuilds":false},"typescript":{"ignoreBuildErrors":false,"tsconfigPath":"tsconfig.json"},"distDir":"./.next","cleanDistDir":true,"assetPrefix":"","cacheMaxMemorySize":52428800,"configOrigin":"next.config.js","useFileSystemPublicRoutes":true,"generateEtags":true,"pageExtensions":["tsx","ts","jsx","js"],"poweredByHeader":false,"compress":true,"images":{"deviceSizes":[640,750,828,1080,1200,1920,2048,3840],"imageSizes":[16,32,48,64,96,128,256,384],"path":"/_next/image","loader":"default","loaderFile":"","domains":[],"disableStaticImages":false,"minimumCacheTTL":60,"formats":["image/webp"],"dangerouslyAllowSVG":false,"contentSecurityPolicy":"script-src 'none'; frame-src 'none'; sandbox;","contentDispositionType":"attachment","remotePatterns":[{"protocol":"https","hostname":"**"}],"unoptimized":false},"devIndicators":{"position":"bottom-left"},"onDemandEntries":{"maxInactiveAge":60000,"pagesBufferLength":5},"amp":{"canonicalBase":""},"basePath":"","sassOptions":{},"trailingSlash":false,"i18n":null,"productionBrowserSourceMaps":false,"excludeDefaultMomentLocales":true,"serverRuntimeConfig":{},"publicRuntimeConfig":{},"reactProductionProfiling":false,"reactStrictMode":true,"reactMaxHeadersLength":6000,"httpAgentOptions":{"keepAlive":true},"logging":{},"expireTime":31536000,"staticPageGenerationTimeout":60,"output":"standalone","modularizeImports":{"@mui/icons-material":{"transform":"@mui/icons-material/{{member}}"},"lodash":{"transform":"lodash/{{member}}"}},"outputFileTracingRoot":"F:\\Test\\erodeck","experimental":{"nodeMiddleware":false,"cacheLife":{"default":{"stale":300,"revalidate":900,"expire":4294967294},"seconds":{"stale":0,"revalidate":1,"expire":60},"minutes":{"stale":300,"revalidate":60,"expire":3600},"hours":{"stale":300,"revalidate":3600,"expire":86400},"days":{"stale":300,"revalidate":86400,"expire":604800},"weeks":{"stale":300,"revalidate":604800,"expire":2592000},"max":{"stale":300,"revalidate":2592000,"expire":4294967294}},"cacheHandlers":{},"cssChunking":true,"multiZoneDraftMode":false,"appNavFailHandling":false,"prerenderEarlyExit":true,"serverMinification":true,"serverSourceMaps":false,"linkNoTouchStart":false,"caseSensitiveRoutes":false,"clientSegmentCache":false,"dynamicOnHover":false,"preloadEntriesOnStart":true,"clientRouterFilter":true,"clientRouterFilterRedirects":false,"fetchCacheKeyPrefix":"","middlewarePrefetch":"flexible","optimisticClientCache":true,"manualClientBasePath":false,"cpus":15,"memoryBasedWorkersCount":false,"imgOptConcurrency":null,"imgOptTimeoutInSeconds":7,"imgOptMaxInputPixels":268402689,"imgOptSequentialRead":null,"isrFlushToDisk":true,"workerThreads":false,"optimizeCss":false,"nextScriptWorkers":false,"scrollRestoration":false,"externalDir":false,"disableOptimizedLoading":false,"gzipSize":true,"craCompat":false,"esmExternals":true,"fullySpecified":false,"swcTraceProfiling":false,"forceSwcTransforms":false,"largePageDataBytes":128000,"typedRoutes":false,"typedEnv":false,"parallelServerCompiles":false,"parallelServerBuildTraces":false,"ppr":false,"authInterrupts":false,"webpackMemoryOptimizations":false,"optimizeServerReact":true,"useEarlyImport":false,"viewTransition":false,"routerBFCache":false,"staleTimes":{"dynamic":0,"static":300},"serverComponentsHmrCache":true,"staticGenerationMaxConcurrency":8,"staticGenerationMinPagesPerWorker":25,"dynamicIO":false,"inlineCss":false,"useCache":false,"optimizePackageImports":["lucide-react","date-fns","lodash-es","ramda","antd","react-bootstrap","ahooks","@ant-design/icons","@headlessui/react","@headlessui-float/react","@heroicons/react/20/solid","@heroicons/react/24/solid","@heroicons/react/24/outline","@visx/visx","@tremor/react","rxjs","@mui/material","@mui/icons-material","recharts","react-use","effect","@effect/schema","@effect/platform","@effect/platform-node","@effect/platform-browser","@effect/platform-bun","@effect/sql","@effect/sql-mssql","@effect/sql-mysql2","@effect/sql-pg","@effect/sql-squlite-node","@effect/sql-squlite-bun","@effect/sql-squlite-wasm","@effect/sql-squlite-react-native","@effect/rpc","@effect/rpc-http","@effect/typeclass","@effect/experimental","@effect/opentelemetry","@material-ui/core","@material-ui/icons","@tabler/icons-react","mui-core","react-icons/ai","react-icons/bi","react-icons/bs","react-icons/cg","react-icons/ci","react-icons/di","react-icons/fa","react-icons/fa6","react-icons/fc","react-icons/fi","react-icons/gi","react-icons/go","react-icons/gr","react-icons/hi","react-icons/hi2","react-icons/im","react-icons/io","react-icons/io5","react-icons/lia","react-icons/lib","react-icons/lu","react-icons/md","react-icons/pi","react-icons/ri","react-icons/rx","react-icons/si","react-icons/sl","react-icons/tb","react-icons/tfi","react-icons/ti","react-icons/vsc","react-icons/wi"],"trustHostHeader":false,"isExperimentalCompile":false},"htmlLimitedBots":"Mediapartners-Google|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti","bundlePagesRouterDependencies":false,"configFileName":"next.config.js","turbopack":{"root":"F:\\Test\\erodeck"},"_originalRewrites":{"beforeFiles":[],"afterFiles":[{"source":"/interactive/:path*","destination":"/interactive/:path*"}],"fallback":[]}}

process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)

if (
  Number.isNaN(keepAliveTimeout) ||
  !Number.isFinite(keepAliveTimeout) ||
  keepAliveTimeout < 0
) {
  keepAliveTimeout = undefined
}

// --- Multi-folder media config ---
const FOLDERS_CONFIG_PATH = path.join(__dirname, 'data', 'folders.json')
const DEFAULT_MEDIA_DIR = 'D:\\Media'

function loadFolderConfig() {
  try {
    if (fs.existsSync(FOLDERS_CONFIG_PATH)) {
      const data = JSON.parse(fs.readFileSync(FOLDERS_CONFIG_PATH, 'utf-8'))
      if (Array.isArray(data.folders) && data.folders.length > 0) return data.folders
    }
  } catch (e) { console.error('> Failed to load folders.json:', e.message) }
  return [DEFAULT_MEDIA_DIR]
}

function saveFolderConfig(folders) {
  fs.writeFileSync(FOLDERS_CONFIG_PATH, JSON.stringify({ folders }, null, 2), 'utf-8')
}

let MEDIA_DIRS = loadFolderConfig()
console.log(`> Loaded ${MEDIA_DIRS.length} media folder(s):`, MEDIA_DIRS)

// --- Thumbnail generation ---
const FFMPEG_PATH = 'C:\\Program Files\\ffmpeg-7.0.2-essentials_build\\bin\\ffmpeg.exe'
const THUMBNAILS_DIR = path.join(__dirname, 'public', 'thumbnails')

// Ensure thumbnails directory exists
if (!fs.existsSync(THUMBNAILS_DIR)) {
  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true })
}

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.funscript': 'application/json',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.svg': 'image/svg+xml',
}

// --- Player static file serving ---
const PLAYER_DIR = path.join(__dirname, 'public', 'player')

function servePlayerFile(req, res) {
  const pathname = getPathname(req.url)
  let relativePath = safeDecode(pathname.slice('/player'.length))
  if (relativePath === null) {
    res.writeHead(400, { 'Content-Type': 'text/plain' })
    res.end('Bad Request')
    return
  }
  // Default to index.html
  if (relativePath === '/' || relativePath === '') relativePath = '/index.html'
  const filePath = path.join(PLAYER_DIR, relativePath)

  // Prevent directory traversal
  if (!filePath.startsWith(PLAYER_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('Forbidden')
    return
  }

  const ext = path.extname(filePath).toLowerCase()
  const mimeType = MIME_TYPES[ext] || 'application/octet-stream'

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    })
    res.end(data)
  })
}

// --- Video detail API ---
const DB_PATH = path.join(__dirname, 'data', 'erodeck.db')

// Ensure 'duration' column exists (migration for existing DBs)
try {
  const _migDb = require('better-sqlite3')(DB_PATH)
  const cols = _migDb.pragma('table_info(videos)').map(c => c.name)
  if (!cols.includes('duration')) {
    _migDb.exec('ALTER TABLE videos ADD COLUMN duration INTEGER DEFAULT 0')
    console.log('> Migration: added duration column to videos table')
  }
  if (!cols.includes('axisCount')) {
    _migDb.exec('ALTER TABLE videos ADD COLUMN axisCount INTEGER DEFAULT 0')
    console.log('> Migration: added axisCount column to videos table')
  }
  // Forum topic URL from funlib.json (docs/library-layout.md). threadURL keeps
  // being the row type (local://scan / scriptonly / variant), so the source
  // link needs its own column.
  if (!cols.includes('sourceURL')) {
    _migDb.exec("ALTER TABLE videos ADD COLUMN sourceURL TEXT DEFAULT ''")
    console.log('> Migration: added sourceURL column to videos table')
  }
  _migDb.close()
} catch (e) { /* DB may not exist yet, that's fine */ }

const Database = require('better-sqlite3')

function openDb(readonly) {
  const db = new Database(DB_PATH, readonly ? { readonly: true } : undefined)
  db.pragma('journal_mode = WAL')
  return db
}

function serveVideoDetail(req, res, videoId) {
  try {
    const db = openDb(true)
    const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId)
    db.close()

    if (!row) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Video not found' }))
      return
    }

    // Parse JSON fields
    const result = { ...row }
    try { result.videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) { result.videoLinks = {} }
    try { result.funscriptLinks = JSON.parse(row.funscriptLinks || '{}') } catch (e) { result.funscriptLinks = {} }
    try { result.threadTags = JSON.parse(row.threadTags || '[]') } catch (e) { result.threadTags = [] }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    })
    res.end(JSON.stringify(result))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

// Player discovery for the phone: every session that currently has a player
// socket, with a little of its last state so the phone can label the row.
// Lets the phone pick (or auto-join) a player without scanning a QR code.
function serveRemotePlayers(req, res) {
  const now = Date.now()
  const players = []
  for (const [code, session] of remoteSessions) {
    if (!session.player || session.player.readyState !== 1) continue
    const st = session.lastState || {}
    players.push({
      session: code,
      title: typeof st.title === 'string' ? st.title : '',
      queueTitle: typeof st.queueTitle === 'string' ? st.queueTitle : '',
      queueLength: Number(st.queueLength) || 0,
      paused: st.paused !== false,
      deviceConnected: !!st.connected,
      controllerCount: session.controllers.size,
      idleMs: Math.max(0, now - (session.updatedAt || now)),
    })
  }
  players.sort((a, b) => a.idleMs - b.idleMs)
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify({ players }))
}

// ---- Desktop player window control (Windows) --------------------------------
// The phone can open the player on this PC, choose the monitor / window size /
// volume, move an open window, or close it. All window work is delegated to
// launch-player.ps1 (Win32 via PowerShell); this side validates + persists the
// chosen settings in data/settings.json so every phone sees the same defaults.
const LAUNCH_SCRIPT = path.join(__dirname, 'launch-player.ps1')
const LAUNCH_MODES = ['window', 'maximized', 'fullscreen']
const DEFAULT_LAUNCH = { screen: -1, width: 1280, height: 720, mode: 'window', browser: 'default', volume: 100, view: 'full' }
let launchInFlight = false
let screensCache = { at: 0, data: null }

function runLaunchScript(args, timeoutMs) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') { resolve({ ok: false, error: 'Player launch is only supported on Windows' }); return }
    const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LAUNCH_SCRIPT].concat(args)
    execFile('powershell.exe', psArgs, { timeout: timeoutMs || 30000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || '')
      const line = text.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'))
      if (line) {
        try { resolve(JSON.parse(line)); return } catch (e) {}
      }
      resolve({ ok: false, error: (err && err.message) || String(stderr || '').trim() || 'launch script produced no result' })
    })
  })
}

function readLaunchSettings() {
  const s = loadSettings()
  return { ...DEFAULT_LAUNCH, ...(s.remoteLaunch && typeof s.remoteLaunch === 'object' ? s.remoteLaunch : {}) }
}

function sanitizeLaunchSettings(input, base) {
  const out = { ...base }
  if (!input || typeof input !== 'object') return out
  if (input.screen !== undefined) { const n = parseInt(input.screen, 10); if (Number.isInteger(n) && n >= -1 && n < 16) out.screen = n }
  if (input.width !== undefined) { const n = parseInt(input.width, 10); if (Number.isInteger(n)) out.width = Math.max(320, Math.min(7680, n)) }
  if (input.height !== undefined) { const n = parseInt(input.height, 10); if (Number.isInteger(n)) out.height = Math.max(240, Math.min(4320, n)) }
  if (typeof input.mode === 'string' && LAUNCH_MODES.includes(input.mode)) out.mode = input.mode
  if (typeof input.browser === 'string' && /^[a-z]{0,16}$/.test(input.browser)) out.browser = input.browser || 'default'
  if (input.volume !== undefined) { const n = Number(input.volume); if (isFinite(n)) out.volume = Math.max(0, Math.min(100, Math.round(n))) }
  if (input.view === 'full' || input.view === 'normal') out.view = input.view
  return out
}

function serveRemoteScreens(req, res) {
  const settings = readLaunchSettings()
  const send = (data) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ...data, settings, platform: process.platform }))
  }
  if (screensCache.data && Date.now() - screensCache.at < 30000) { send(screensCache.data); return }
  runLaunchScript(['-ListScreens'], 20000).then((data) => {
    if (data && data.ok) screensCache = { at: Date.now(), data }
    send(data || { ok: false, error: 'no result' })
  })
}

function serveRemoteLaunchPlayer(req, res) {
  let body = ''
  req.on('data', chunk => { body += chunk; if (body.length > 65536) req.destroy() })
  req.on('end', () => {
    let input = {}
    try { input = body ? JSON.parse(body) : {} } catch (e) { input = {} }
    const settings = sanitizeLaunchSettings(input, readLaunchSettings())
    const all = loadSettings()
    all.remoteLaunch = settings
    saveSettings(all)
    const reply = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    if (input.saveOnly) { reply(200, { ok: true, saved: true, settings }); return }
    if (launchInFlight) { reply(409, { ok: false, error: 'A launch is already in progress' }); return }
    launchInFlight = true
    const args = ['-Screen', String(settings.screen), '-Width', String(settings.width), '-Height', String(settings.height), '-Mode', settings.mode]
    if (input.reposition) {
      args.push('-NoLaunch')
    } else {
      const session = sanitizeRemoteSession(input.session)
      const url = 'http://localhost:' + currentPort + '/player/?volume=' + settings.volume + '&view=' + (settings.view === 'normal' ? 'normal' : 'full') + (session ? '&session=' + encodeURIComponent(session) : '')
      args.push('-Url', url, '-Browser', settings.browser || 'default')
    }
    runLaunchScript(args, 45000).then((data) => {
      launchInFlight = false
      reply(200, { ...(data || { ok: false, error: 'no result' }), settings })
    })
  })
}

function serveRemoteClosePlayer(req, res) {
  runLaunchScript(['-Close'], 15000).then((data) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data || { ok: false, error: 'no result' }))
  })
}

function serveRemoteNetworkInfo(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const session = sanitizeRemoteSession(url.searchParams.get('session'))
  const protocol = req.socket.encrypted ? 'https' : 'http'
  const preferredHost = pickRemoteHost(req)
  const addresses = getLocalNetworkAddresses().map(info => ({
    name: info.name,
    address: info.address,
    private: info.private,
    baseUrl: `${protocol}://${info.address}:${currentPort}`,
  }))
  const baseUrl = `${protocol}://${preferredHost}:${currentPort}`
  const controllerUrl = session
    ? `${baseUrl}/player/remote.html?session=${encodeURIComponent(session)}`
    : `${baseUrl}/player/remote.html`

  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  })
  res.end(JSON.stringify({
    session,
    shortCode: session,
    preferredHost,
    port: currentPort,
    protocol,
    baseUrl,
    controllerUrl,
    addresses,
  }))
}

function parseCookies(cookieStr) {
  const cookies = {}
  if (!cookieStr) return cookies
  cookieStr.split(';').forEach(function(pair) {
    const idx = pair.indexOf('=')
    if (idx > 0) {
      cookies[pair.substring(0, idx).trim()] = decodeURIComponent(pair.substring(idx + 1).trim())
    }
  })
  return cookies
}

// Shared SQL predicates: "has script" / "has video" are stored as JSON object
// strings, so empty means NULL, '' or '{}'. Used by the query mode and facets.
const SQL_HAS_SCRIPT = "(funscriptLinks IS NOT NULL AND funscriptLinks != '' AND funscriptLinks != '{}')"
const SQL_NO_SCRIPT = "(funscriptLinks = '{}' OR funscriptLinks = '' OR funscriptLinks IS NULL)"
const SQL_HAS_VIDEO = "(videoLinks IS NOT NULL AND videoLinks != '' AND videoLinks != '{}')"
const SQL_NO_VIDEO = "(videoLinks IS NULL OR videoLinks = '' OR videoLinks = '{}')"

// Columns the phone grid needs. `SELECT *` would also ship threadURL/OP/avatar
// text for up to ~6k rows when the remote asks for limit=0.
const VIDEO_SLIM_COLUMNS = 'id, threadName, thumbnailUrl, videoLinks, funscriptLinks, threadPostDate, importDate, isFavorite, axisCount, duration, threadCategory, threadTags, threadOPName, sourceURL'

const VIDEO_SORT_FIELDS = ['dateAdded', 'title', 'datePosted', 'favorites', 'duration', 'random']

function parseVideoRow(row) {
  const v = { ...row, isFavorite: row.isFavorite === 1 }
  try { v.threadTags = JSON.parse(row.threadTags || '[]') } catch (e) { v.threadTags = [] }
  try { v.videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) { v.videoLinks = {} }
  try { v.funscriptLinks = JSON.parse(row.funscriptLinks || '{}') } catch (e) { v.funscriptLinks = {} }
  return v
}

// /api/videos?nocookie=1 -- "remote query mode" for the phone controller.
// The desktop tab keeps its sort/filter state in cookies; the phone has its own
// view state and must neither read nor disturb those cookies, so every knob is
// a query param here. Kept as a separate function so the cookie-driven path in
// serveVideosPage stays exactly as it was. Response shape is identical.
function serveVideosQuery(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost')
    const q = url.searchParams
    const sortField = VIDEO_SORT_FIELDS.includes(q.get('sort')) ? q.get('sort') : 'dateAdded'
    const sortDesc = q.get('order') !== 'asc'
    const randomSeed = parseInt(q.get('seed') || '0', 10) || 0
    let page = parseInt(q.get('page') || '1', 10)
    if (!Number.isFinite(page) || page < 1) page = 1
    // limit=0 -> no pagination (whole result set, pages = 1)
    let limit = parseInt(q.get('limit') === null ? '12' : q.get('limit'), 10)
    if (!Number.isFinite(limit) || limit < 0) limit = 12
    const slim = q.get('slim') === '1'
    const search = q.get('search') || ''
    const categories = q.getAll('categories[]').map(Number).filter(n => !isNaN(n))
    const tags = q.getAll('tags[]').map(t => String(t).replace(/"/g, '').trim()).filter(Boolean)
    const noScript = q.get('noscript') === '1'
    const hasScript = q.get('hasScript') === '1'
    const axis = q.get('axis') || ''
    const media = q.get('media') || ''
    const favorite = q.get('favorite') === '1'
    // Same technique as the cookie path: funscriptLinks holds '"<Axis>":' per
    // axis; labels are alphanumeric, so sanitize to [A-Za-z0-9].
    const axisNames = String(q.get('axisNames') || '')
      .split(',').map(s => s.trim().replace(/[^A-Za-z0-9]/g, '')).filter(Boolean)
    const axisNamesMode = q.get('axisNamesMode') === 'all' ? 'all' : 'any'

    const whereParts = ['1=1']
    const params = []
    if (search) {
      whereParts.push('threadName LIKE ?')
      params.push('%' + search + '%')
    }
    if (categories.length > 0) {
      whereParts.push('threadCategory IN (' + categories.map(() => '?').join(',') + ')')
      params.push(...categories)
    }
    // threadTags is a JSON array string, so a tag appears quoted; require ALL
    for (const tag of tags) {
      whereParts.push('threadTags LIKE ?')
      params.push('%"' + tag + '"%')
    }
    if (noScript) whereParts.push(SQL_NO_SCRIPT)
    if (hasScript) whereParts.push(SQL_HAS_SCRIPT)
    if (axis === 'multi') {
      whereParts.push('axisCount > 1')
    } else if (axis === 'single') {
      whereParts.push('axisCount = 1')
    }
    if (axisNames.length > 0) {
      const conds = axisNames.map(() => 'funscriptLinks LIKE ?')
      whereParts.push('(' + conds.join(axisNamesMode === 'all' ? ' AND ' : ' OR ') + ')')
      for (const name of axisNames) params.push('%"' + name + '":%')
    }
    if (favorite) whereParts.push('isFavorite = 1')
    if (media === 'video') {
      whereParts.push(SQL_HAS_VIDEO)
    } else if (media === 'script') {
      whereParts.push(SQL_NO_VIDEO)
    }
    const whereClause = 'WHERE ' + whereParts.join(' AND ')

    // ORDER BY mirrors the cookie path, except `random`: the legacy formula only
    // adds the seed to a 3-char hash, so a new seed barely changes the order and
    // the phone's "Reshuffle" would look broken. Here the seed picks the
    // multipliers (deterministic per seed, so pages stay stable) and `id`
    // breaks ties so LIMIT/OFFSET paging never skips or repeats a row.
    const dir = sortDesc ? 'DESC' : 'ASC'
    let orderBy
    switch (sortField) {
      case 'title':
        orderBy = 'threadName COLLATE NOCASE ' + dir
        break
      case 'datePosted':
        orderBy = 'threadPostDate ' + dir
        break
      case 'favorites':
        orderBy = 'isFavorite ' + dir
        break
      case 'duration':
        orderBy = 'duration ' + dir
        break
      case 'random': {
        let s = (Math.abs(randomSeed) >>> 0) || 1
        const mul = []
        for (let i = 0; i < 4; i++) {
          s = (Math.imul(s, 1103515245) + 12345) >>> 0
          mul.push(1 + (s % 9973) * 2)
        }
        orderBy = '((UNICODE(SUBSTR(id,1,1))*' + mul[0] + '+UNICODE(SUBSTR(id,2,1))*' + mul[1] +
          '+UNICODE(SUBSTR(id,3,1))*' + mul[2] + '+UNICODE(SUBSTR(id,4,1))*' + mul[3] + ')%999983), id'
        break
      }
      case 'dateAdded':
      default:
        orderBy = 'importDate ' + dir
        break
    }

    const db = openDb(true)
    let total
    let rows
    try {
      total = db.prepare('SELECT COUNT(*) AS count FROM videos ' + whereClause).get(...params).count
      let sql = 'SELECT ' + (slim ? VIDEO_SLIM_COLUMNS : '*') + ' FROM videos ' + whereClause + ' ORDER BY ' + orderBy
      const queryParams = params.slice()
      if (limit > 0) {
        sql += ' LIMIT ? OFFSET ?'
        queryParams.push(limit, (page - 1) * limit)
      }
      rows = db.prepare(sql).all(...queryParams)
    } finally {
      db.close()
    }

    const pages = limit > 0 ? Math.ceil(total / limit) : 1
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(JSON.stringify({ videos: rows.map(parseVideoRow), total, pages }))
  } catch (e) {
    console.error('> Error in serveVideosQuery:', e)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

// Intercepts Next.js /api/videos to support custom sort/direction/random
function serveVideosPage(req, res) {
  let nocookie = false
  try { nocookie = new URL(req.url, 'http://localhost').searchParams.get('nocookie') === '1' } catch (e) {}
  if (nocookie) {
    serveVideosQuery(req, res)
    return
  }
  try {
    const db = openDb(true)

    const url = new URL(req.url, 'http://localhost')
    const page = parseInt(url.searchParams.get('page') || '1')
    const limit = parseInt(url.searchParams.get('limit') || '12')
    const search = url.searchParams.get('search') || ''
    const categories = url.searchParams.getAll('categories[]').map(Number).filter(n => !isNaN(n))
    const tags = url.searchParams.getAll('tags[]')

    // Read custom sort from cookies (fallback to query param)
    const cookies = parseCookies(req.headers.cookie)
    const sortField = cookies.erodeck_sort || url.searchParams.get('sort') || 'importDate'
    const sortDesc = cookies.erodeck_order !== 'asc'
    const randomSeed = parseInt(cookies.erodeck_random_seed || '0') || 0
    const noScriptFilter = cookies.erodeck_noscript === '1'
    const axisFilter = cookies.erodeck_axis_filter || ''
    // Per-axis filter: comma-separated canonical axis labels (Default, Surge,
    // Sway, Twist, Roll, Pitch, Vibe, Pump, Valve, Suck, A0/A1/A2). Match mode
    // is "any" (has at least one of them) or "all" (has every one of them).
    // funscriptLinks is stored as a JSON object string like {"Default":"...","Twist":"..."},
    // so each axis appears as the substring "<Name>":  — match on that so e.g.
    // "Twist" won't also hit "Twister".
    const axisNames = String(cookies.erodeck_axis_names || '')
      .split(',').map(s => decodeURIComponent(s).trim()).filter(Boolean)
      .map(s => s.replace(/[^A-Za-z0-9]/g, '')) // sanitize — labels are alphanumeric
    const axisNamesMode = cookies.erodeck_axis_names_mode === 'all' ? 'all' : 'any'

    // Build WHERE clause
    let whereParts = ['1=1']
    let params = []

    if (search) {
      whereParts.push('threadName LIKE ?')
      params.push('%' + search + '%')
    }
    if (categories.length > 0) {
      whereParts.push('threadCategory IN (' + categories.map(() => '?').join(',') + ')')
      params.push(...categories)
    }
    if (tags.length > 0) {
      whereParts.push('threadTags LIKE ?')
      params.push('%' + tags[0] + '%')
    }
    if (noScriptFilter) {
      whereParts.push("(funscriptLinks = '{}' OR funscriptLinks = '' OR funscriptLinks IS NULL)")
    }
    if (axisFilter === 'multi') {
      whereParts.push('axisCount > 1')
    } else if (axisFilter === 'single') {
      whereParts.push('axisCount = 1')
    }
    if (axisNames.length > 0) {
      const conds = axisNames.map(() => 'funscriptLinks LIKE ?')
      const joiner = axisNamesMode === 'all' ? ' AND ' : ' OR '
      whereParts.push('(' + conds.join(joiner) + ')')
      for (const name of axisNames) params.push('%"' + name + '":%')
    }

    const whereClause = 'WHERE ' + whereParts.join(' AND ')

    // Count total
    const countRow = db.prepare('SELECT COUNT(*) as count FROM videos ' + whereClause).get(...params)
    const total = countRow.count
    const pages = Math.ceil(total / limit)

    // Build ORDER BY
    const dir = sortDesc ? 'DESC' : 'ASC'
    let orderBy
    switch (sortField) {
      case 'title':
        orderBy = 'threadName COLLATE NOCASE ' + dir
        break
      case 'datePosted':
        orderBy = 'threadPostDate ' + dir
        break
      case 'favorites':
        orderBy = 'isFavorite ' + dir
        break
      case 'duration':
        orderBy = 'duration ' + dir
        break
      case 'random':
        orderBy = '((UNICODE(SUBSTR(id,1,1))*31+UNICODE(SUBSTR(id,2,1))*37+UNICODE(SUBSTR(id,3,1))*41+' + (Math.abs(randomSeed) % 999983) + ')%999983)'
        break
      case 'dateAdded':
      default:
        orderBy = 'importDate ' + dir
        break
    }

    // Query with pagination
    const query = 'SELECT * FROM videos ' + whereClause + ' ORDER BY ' + orderBy + ' LIMIT ? OFFSET ?'
    const queryParams = [...params, limit, (page - 1) * limit]
    const rows = db.prepare(query).all(...queryParams)
    db.close()

    // Parse JSON fields (same format as Next.js route)
    const videos = rows.map(row => ({
      ...row,
      isFavorite: row.isFavorite === 1,
      threadTags: JSON.parse(row.threadTags || '[]'),
      videoLinks: JSON.parse(row.videoLinks || '{}'),
      funscriptLinks: JSON.parse(row.funscriptLinks || '{}')
    }))

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(JSON.stringify({ videos, total, pages }))
  } catch (e) {
    console.error('> Error in serveVideosPage:', e)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

function serveVideoList(req, res) {
  try {
    const db = openDb(true)
    const rows = db.prepare('SELECT id, threadName, thumbnailUrl, videoLinks, funscriptLinks, threadPostDate, importDate, isFavorite, axisCount, duration FROM videos').all()
    db.close()

    const results = rows.map(row => {
      const r = { ...row }
      try { r.videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) { r.videoLinks = {} }
      try { r.funscriptLinks = JSON.parse(row.funscriptLinks || '{}') } catch (e) { r.funscriptLinks = {} }
      return r
    })

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    })
    res.end(JSON.stringify(results))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

// --- Library facets (phone filter sheets) ---
// Category / tag / axis counts for the remote's filter UI. Tags and axis labels
// live inside JSON strings, so they need one JS pass over the table (~6k
// JSON.parse calls); favourites and scans change the numbers, so the cache is
// deliberately short.
const FACETS_CACHE_MS = 5000
let facetsCache = { ts: 0, body: '' }

function computeLibraryFacets() {
  const db = openDb(true)
  try {
    const c = db.prepare(
      'SELECT COUNT(*) AS total, ' +
      'SUM(CASE WHEN ' + SQL_HAS_SCRIPT + ' THEN 1 ELSE 0 END) AS withScript, ' +
      'SUM(CASE WHEN ' + SQL_NO_SCRIPT + ' THEN 1 ELSE 0 END) AS noScript, ' +
      'SUM(CASE WHEN ' + SQL_HAS_VIDEO + ' THEN 1 ELSE 0 END) AS video, ' +
      'SUM(CASE WHEN ' + SQL_NO_VIDEO + ' THEN 1 ELSE 0 END) AS scriptOnly, ' +
      'SUM(CASE WHEN axisCount > 1 THEN 1 ELSE 0 END) AS multiAxis, ' +
      'SUM(CASE WHEN axisCount = 1 THEN 1 ELSE 0 END) AS singleAxis, ' +
      'SUM(CASE WHEN isFavorite = 1 THEN 1 ELSE 0 END) AS favorites ' +
      'FROM videos'
    ).get()
    const categories = db.prepare(
      'SELECT threadCategory AS id, COUNT(*) AS count FROM videos GROUP BY threadCategory ORDER BY count DESC, id ASC'
    ).all().map(r => ({ id: Number(r.id) || 0, count: r.count }))

    const tagCounts = new Map()
    const axes = {}
    const rows = db.prepare('SELECT threadTags, funscriptLinks FROM videos').all()
    for (const row of rows) {
      let tagList = null
      try { tagList = JSON.parse(row.threadTags || '[]') } catch (e) {}
      if (Array.isArray(tagList)) {
        // count videos per tag, not occurrences (a row may repeat a tag)
        const seen = new Set()
        for (const t of tagList) {
          if (typeof t !== 'string' || !t || seen.has(t)) continue
          seen.add(t)
          tagCounts.set(t, (tagCounts.get(t) || 0) + 1)
        }
      }
      if (row.funscriptLinks && row.funscriptLinks !== '{}') {
        let links = null
        try { links = JSON.parse(row.funscriptLinks) } catch (e) {}
        if (links && typeof links === 'object' && !Array.isArray(links)) {
          for (const k of Object.keys(links)) axes[k] = (axes[k] || 0) + 1
        }
      }
    }
    const tags = Array.from(tagCounts, ([name, count]) => ({ name, count }))
      .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name))
      .slice(0, 300)

    // SUM() over an empty table is NULL -- coerce every count to a number
    const num = v => Number(v) || 0
    return {
      categories,
      tags,
      counts: {
        total: num(c.total),
        withScript: num(c.withScript),
        noScript: num(c.noScript),
        video: num(c.video),
        scriptOnly: num(c.scriptOnly),
        multiAxis: num(c.multiAxis),
        singleAxis: num(c.singleAxis),
        favorites: num(c.favorites),
        axes,
      },
    }
  } finally {
    db.close()
  }
}

function serveLibraryFacets(req, res) {
  try {
    const now = Date.now()
    if (!facetsCache.body || now - facetsCache.ts > FACETS_CACHE_MS) {
      facetsCache = { ts: now, body: JSON.stringify(computeLibraryFacets()) }
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
    })
    res.end(facetsCache.body)
  } catch (e) {
    console.error('> Error in serveLibraryFacets:', e)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

function resolveMediaPath(urlRelativePath) {
  // New format: /media/<folderIndex>/rest/of/path
  const match = urlRelativePath.match(/^(\d+)\/(.+)$/)
  if (match) {
    const folderIdx = parseInt(match[1], 10)
    const relPath = match[2]
    if (folderIdx >= 0 && folderIdx < MEDIA_DIRS.length) {
      const baseDir = MEDIA_DIRS[folderIdx]
      const filePath = path.join(baseDir, relPath)
      if (filePath.startsWith(baseDir)) return filePath
    }
    return null
  }
  // Backwards compat: no folder index, try MEDIA_DIRS[0]
  if (MEDIA_DIRS.length > 0) {
    const baseDir = MEDIA_DIRS[0]
    const filePath = path.join(baseDir, urlRelativePath)
    if (filePath.startsWith(baseDir)) return filePath
  }
  return null
}

function serveMediaFile(req, res) {
  const pathname = getPathname(req.url)
  const relativePath = safeDecode(pathname.slice('/media/'.length))
  if (relativePath === null) {
    res.writeHead(400, { 'Content-Type': 'text/plain' })
    res.end('Bad Request')
    return
  }
  const filePath = resolveMediaPath(relativePath)

  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('Forbidden')
    return
  }

  const ext = path.extname(filePath).toLowerCase()
  const mimeType = MIME_TYPES[ext] || 'application/octet-stream'

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }

    // Answers headers-only for HEAD (axis probes send lots of these — never
    // open the file for them), streams the body otherwise.
    const sendStream = (statusCode, headers, streamOpts) => {
      if (req.method === 'HEAD') {
        res.writeHead(statusCode, headers)
        res.end()
        return
      }
      try {
        const stream = fs.createReadStream(filePath, streamOpts)
        stream.on('error', () => res.destroy())
        // Release the fd if the client disconnects mid-stream
        res.on('close', () => stream.destroy())
        res.writeHead(statusCode, headers)
        stream.pipe(res)
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Internal Server Error')
        } else {
          res.destroy()
        }
      }
    }

    // Empty file: no byte range can be satisfied, answer 200 with no body
    if (stats.size === 0) {
      res.writeHead(200, {
        'Content-Length': 0,
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      })
      res.end()
      return
    }

    // Handle range requests for video streaming
    const range = req.headers.range
    if (range) {
      // Supported forms: bytes=start-, bytes=start-end, bytes=-suffix
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
      let start = NaN
      let end = NaN
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          // bytes=-N — last N bytes of the file
          const suffix = Number(m[2])
          if (Number.isFinite(suffix)) {
            start = Math.max(0, stats.size - suffix)
            end = stats.size - 1
          }
        } else {
          start = Number(m[1])
          end = m[2] === '' ? stats.size - 1 : Number(m[2])
        }
      }
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        // Unsupported form (multipart ranges, garbage): per RFC 9110 ignore the
        // Range header and serve the full file rather than rejecting.
        sendStream(200, {
          'Content-Length': stats.size,
          'Content-Type': mimeType,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        })
        return
      }
      if (end > stats.size - 1) end = stats.size - 1
      if (start > end || start >= stats.size) {
        res.writeHead(416, {
          'Content-Range': `bytes */${stats.size}`,
          'Content-Type': 'text/plain',
          'Access-Control-Allow-Origin': '*',
        })
        res.end()
        return
      }
      const chunkSize = end - start + 1

      sendStream(206, {
        'Content-Range': `bytes ${start}-${end}/${stats.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': mimeType,
        'Access-Control-Allow-Origin': '*',
      }, { start, end })
    } else {
      sendStream(200, {
        'Content-Length': stats.size,
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      })
    }
  })
}

// --- Thumbnail serving ---
function serveThumbnailFile(req, res) {
  const pathname = getPathname(req.url)
  const relativePath = safeDecode(pathname.slice('/thumbnails/'.length))
  if (relativePath === null) {
    res.writeHead(400, { 'Content-Type': 'text/plain' })
    res.end('Bad Request')
    return
  }
  const filePath = path.join(THUMBNAILS_DIR, relativePath)

  if (!filePath.startsWith(THUMBNAILS_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('Forbidden')
    return
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=86400',
    })
    res.end(data)
  })
}

// --- Thumbnail generation with ffmpeg ---
function extractThumbnail(videoPath, outputPath) {
  return new Promise((resolve, reject) => {
    // Try at 10s, then 3s, then 0s
    const tryAt = (seconds) => {
      const args = [
        '-ss', String(seconds),
        '-i', videoPath,
        '-vframes', '1',
        '-vf', 'scale=480:-1',
        '-q:v', '6',
        '-y',
        outputPath,
      ]
      execFile(FFMPEG_PATH, args, { timeout: 30000 }, (err) => {
        if (!err && fs.existsSync(outputPath)) {
          resolve(true)
        } else if (seconds > 0) {
          tryAt(seconds > 3 ? 3 : 0)
        } else {
          resolve(false)
        }
      })
    }
    tryAt(10)
  })
}

let thumbnailGenerating = false

async function generateAllThumbnails() {
  if (thumbnailGenerating) return { status: 'already_running' }
  thumbnailGenerating = true

  const results = { generated: 0, skipped: 0, failed: 0, errors: [] }

  try {
    // Check ffmpeg exists
    if (!fs.existsSync(FFMPEG_PATH)) {
      thumbnailGenerating = false
      return { status: 'error', error: 'ffmpeg not found at ' + FFMPEG_PATH }
    }

    const db = openDb()

    // Get all videos that still have placeholder thumbnails
    const rows = db.prepare(
      "SELECT id, videoLinks, thumbnailUrl FROM videos WHERE thumbnailUrl LIKE '%svg%' OR thumbnailUrl IS NULL OR thumbnailUrl = ''"
    ).all()

    console.log(`> Thumbnail generation: ${rows.length} videos need thumbnails`)

    for (const row of rows) {
      const thumbFile = row.id.replace(/[^a-zA-Z0-9_-]/g, '_') + '.jpg'
      const thumbPath = path.join(THUMBNAILS_DIR, thumbFile)

      // Skip if already generated
      if (fs.existsSync(thumbPath)) {
        const thumbUrl = '/thumbnails/' + encodeURIComponent(thumbFile)
        db.prepare('UPDATE videos SET thumbnailUrl = ? WHERE id = ?').run(thumbUrl, row.id)
        results.skipped++
        continue
      }

      // Find local video file
      let videoLinks = {}
      try { videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) {}

      // Skip script-only entries (no video to extract thumbnail from)
      if (Object.keys(videoLinks).length === 0) {
        results.skipped++
        continue
      }

      let localVideoPath = null
      for (const key of Object.keys(videoLinks)) {
        const link = videoLinks[key]
        if (typeof link === 'string' && link.startsWith('/media/')) {
          const relPath = decodeURIComponent(link.slice('/media/'.length))
          const fullPath = resolveMediaPath(relPath)
          if (fullPath && fs.existsSync(fullPath)) {
            localVideoPath = fullPath
            break
          }
        }
      }

      if (!localVideoPath) {
        results.failed++
        results.errors.push({ id: row.id, error: 'No local video file found' })
        continue
      }

      // Skip audio-only files — ffmpeg cannot extract a video frame from them
      if (AUDIO_ONLY_EXTS.has(path.extname(localVideoPath).toLowerCase())) {
        results.skipped++
        continue
      }

      console.log(`> Generating thumbnail for: ${row.id}`)
      const ok = await extractThumbnail(localVideoPath, thumbPath)

      if (ok) {
        const thumbUrl = '/thumbnails/' + encodeURIComponent(thumbFile)
        db.prepare('UPDATE videos SET thumbnailUrl = ? WHERE id = ?').run(thumbUrl, row.id)
        results.generated++
        console.log(`  -> OK: ${thumbFile}`)
      } else {
        results.failed++
        results.errors.push({ id: row.id, error: 'ffmpeg extraction failed' })
        console.log(`  -> FAILED`)
      }
    }

    db.close()
  } catch (e) {
    results.error = e.message
    console.error('> Thumbnail generation error:', e.message)
  }

  thumbnailGenerating = false
  console.log(`> Thumbnail generation complete: ${results.generated} generated, ${results.skipped} skipped, ${results.failed} failed`)
  return { status: 'done', ...results }
}

function serveThumbnailGenerate(req, res) {
  generateAllThumbnails().then((result) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result))
  }).catch((e) => {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  })
}

// --- Unmatched videos API ---
function serveUnmatchedVideos(req, res) {
  try {
    const db = openDb(true)
    const rows = db.prepare('SELECT id, threadName, thumbnailUrl, videoLinks, funscriptLinks FROM videos').all()
    db.close()

    const unmatched = rows.filter(row => {
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        return Object.keys(fLinks).length === 0
      } catch(e) { return true }
    }).map(row => {
      const r = { ...row }
      try { r.videoLinks = JSON.parse(row.videoLinks || '{}') } catch(e) { r.videoLinks = {} }
      r.funscriptLinks = {}
      return r
    })

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    })
    res.end(JSON.stringify(unmatched))
  } catch(e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

// --- Fuzzy matching API ---
function levenshtein(a, b) {
  const m = a.length, n = b.length
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1])
    }
  }
  return dp[m][n]
}

function similarity(a, b) {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  return 1 - levenshtein(a, b) / maxLen
}

function collectFunscriptFiles(dir, collected) {
  collected = collected || []
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        collectFunscriptFiles(fullPath, collected)
      } else if (entry.name.toLowerCase().endsWith('.funscript')) {
        collected.push(fullPath)
      }
    }
  } catch(e) { /* skip unreadable dirs */ }
  return collected
}

function serveFuzzyMatches(req, res) {
  try {
    const db = openDb(true)
    const rows = db.prepare('SELECT id, threadName, videoLinks, funscriptLinks FROM videos').all()
    db.close()

    // Find videos with no funscripts
    const unmatched = rows.filter(row => {
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        return Object.keys(fLinks).length === 0
      } catch(e) { return true }
    })

    // Collect all known script paths from matched videos
    const knownScripts = new Set()
    for (const row of rows) {
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        for (const url of Object.values(fLinks)) {
          if (typeof url === 'string' && url.startsWith('/media/')) {
            const resolved = resolveMediaPath(decodeURIComponent(url.slice('/media/'.length)))
            if (resolved) knownScripts.add(resolved)
          }
        }
      } catch(e) {}
    }

    // Scan for orphan funscript files across all folders
    let allScripts = []
    for (const dir of MEDIA_DIRS) {
      allScripts = allScripts.concat(collectFunscriptFiles(dir))
    }
    const orphanScripts = allScripts.filter(s => !knownScripts.has(s))

    const results = []

    for (const video of unmatched) {
      let videoLinks = {}
      try { videoLinks = JSON.parse(video.videoLinks || '{}') } catch(e) {}

      // Get video basename
      let videoBasename = ''
      for (const url of Object.values(videoLinks)) {
        if (typeof url === 'string' && url.startsWith('/media/')) {
          const filePath = decodeURIComponent(url.slice('/media/'.length))
          videoBasename = path.basename(filePath).replace(/\.[^.]+$/, '').toLowerCase()
          break
        }
      }

      if (!videoBasename || videoBasename.length < 8) continue

      const matches = []
      for (const scriptPath of orphanScripts) {
        const scriptBasename = path.basename(scriptPath)
          .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
          .replace(/\.funscript$/i, '')
          .toLowerCase()

        if (scriptBasename.length < 8) continue

        const sim = similarity(videoBasename, scriptBasename)
        if (sim > 0.6) {
          // Find which folder this script belongs to
          let scriptMediaUrl = null
          for (let fi = 0; fi < MEDIA_DIRS.length; fi++) {
            if (scriptPath.startsWith(MEDIA_DIRS[fi])) {
              const relPath = path.relative(MEDIA_DIRS[fi], scriptPath).replace(/\\/g, '/')
              scriptMediaUrl = '/media/' + fi + '/' + encodeURIComponent(relPath).replace(/%2F/g, '/')
              break
            }
          }
          if (scriptMediaUrl) {
            matches.push({
              scriptPath: scriptMediaUrl,
              scriptBasename: path.basename(scriptPath),
              similarity: Math.round(sim * 100),
            })
          }
        }
      }

      if (matches.length > 0) {
        matches.sort((a, b) => b.similarity - a.similarity)
        results.push({
          videoId: video.id,
          threadName: video.threadName,
          matches: matches.slice(0, 5),
        })
      }
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    })
    res.end(JSON.stringify(results))
  } catch(e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

function serveApplyFuzzyMatch(req, res) {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    try {
      const { videoId, scriptUrl } = JSON.parse(body)
      if (!videoId || !scriptUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'videoId and scriptUrl required' }))
        return
      }

      const db = openDb()
      const row = db.prepare('SELECT funscriptLinks FROM videos WHERE id = ?').get(videoId)
      if (!row) {
        db.close()
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Video not found' }))
        return
      }

      let fLinks = {}
      try { fLinks = JSON.parse(row.funscriptLinks || '{}') } catch(e) {}
      fLinks.Default = scriptUrl
      db.prepare('UPDATE videos SET funscriptLinks = ? WHERE id = ?').run(JSON.stringify(fLinks), videoId)
      db.close()

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      })
      res.end(JSON.stringify({ ok: true }))
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    }
  })
}

// --- Favorite toggle API ---
function serveRevealVideo(req, res, videoId) {
  try {
    const db = openDb(true)
    const row = db.prepare('SELECT videoLinks, funscriptLinks FROM videos WHERE id = ?').get(videoId)
    db.close()
    if (!row) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ error: 'Video not found' }))
      return
    }
    let mediaUrl = null
    try {
      const vLinks = JSON.parse(row.videoLinks || '{}')
      mediaUrl = vLinks.Local || vLinks[Object.keys(vLinks)[0]]
    } catch (e) {}
    if (!mediaUrl || typeof mediaUrl !== 'string' || !mediaUrl.startsWith('/media/')) {
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        const f = fLinks.Default || fLinks[Object.keys(fLinks)[0]]
        if (typeof f === 'string' && f.startsWith('/media/')) mediaUrl = f
      } catch (e) {}
    }
    if (!mediaUrl || typeof mediaUrl !== 'string' || !mediaUrl.startsWith('/media/')) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ error: 'No local media path' }))
      return
    }
    const relativePath = decodeURIComponent(mediaUrl.slice('/media/'.length))
    const absPath = resolveMediaPath(relativePath)
    if (!absPath || !fs.existsSync(absPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ error: 'File not found on disk', path: absPath || null }))
      return
    }
    if (process.platform === 'win32') {
      // explorer.exe returns non-zero on success with /select, so swallow err
      execFile('explorer.exe', ['/select,', absPath], () => {})
    } else if (process.platform === 'darwin') {
      execFile('open', ['-R', absPath], () => {})
    } else {
      execFile('xdg-open', [path.dirname(absPath)], () => {})
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ status: 'ok', path: absPath }))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

function serveToggleFavorite(req, res, videoId) {
  try {
    const db = openDb()
    const row = db.prepare('SELECT isFavorite FROM videos WHERE id = ?').get(videoId)
    if (!row) {
      db.close()
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Video not found' }))
      return
    }
    const newVal = row.isFavorite ? 0 : 1
    db.prepare('UPDATE videos SET isFavorite = ? WHERE id = ?').run(newVal, videoId)
    db.close()
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ isFavorite: newVal }))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: e.message }))
  }
}

// --- Folder management API ---
function serveFolderList(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify({ folders: MEDIA_DIRS }))
}

function serveFolderAdd(req, res) {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    try {
      const { path: folderPath } = JSON.parse(body)
      if (!folderPath || typeof folderPath !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'path is required' }))
        return
      }
      const normalized = path.resolve(folderPath)
      if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Folder does not exist: ' + normalized }))
        return
      }
      if (MEDIA_DIRS.includes(normalized)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Folder already added' }))
        return
      }
      MEDIA_DIRS.push(normalized)
      saveFolderConfig(MEDIA_DIRS)
      console.log(`> Added media folder: ${normalized}`)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ folders: MEDIA_DIRS }))
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    }
  })
}

function serveFolderRemove(req, res) {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    try {
      const { path: folderPath } = JSON.parse(body)
      if (!folderPath) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'path is required' }))
        return
      }
      const idx = MEDIA_DIRS.indexOf(folderPath)
      if (idx === -1) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Folder not in list' }))
        return
      }
      MEDIA_DIRS.splice(idx, 1)
      saveFolderConfig(MEDIA_DIRS)
      console.log(`> Removed media folder: ${folderPath}`)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ folders: MEDIA_DIRS }))
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    }
  })
}

// --- Folder scan engine ---
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.wmv', '.mp3', '.wav'])
const AUDIO_ONLY_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.wma'])

// All recognized funscript axis suffixes (descriptive names + TCode axis IDs).
// A descriptive axis word may carry an author modifier (`.suckManual`,
// `.vib2`, `.twist_v2`, `.roll-v2`). The regex itself is case-insensitive and
// loose; matchAxisSuffix() rejects modifiers that start with a lowercase
// letter so `.rolling` / `.pitcher` are still treated as part of the title.
const AXIS_WORDS = 'twist|surge|sway|roll|pitch|vibe|vibration|vib|pump|stroke|suck|valve|lube'
const TCODE_AXES = 'L0|L1|L2|L3|R0|R1|R2|V0|V1|V2|A0|A1|A2'
const AXIS_SUFFIX_RE = new RegExp('\\.((' + AXIS_WORDS + ')([A-Za-z0-9_-]*)|' + TCODE_AXES + ')\\.funscript$', 'i')

// Parse the axis suffix of a funscript filename.
// Returns null when the file is not an axis script, otherwise
// { suffix, base, modifier, label } — e.g. "X.suckManual.funscript" →
// { suffix: 'suckManual', base: 'suck', modifier: 'Manual', label: 'Suck' }.
function matchAxisSuffix(fileName) {
  const m = String(fileName).match(AXIS_SUFFIX_RE)
  if (!m) return null
  const modifier = m[3] || ''
  // Modifier must start with an uppercase letter, digit, `_` or `-` (case is
  // checked here because the regex runs with the `i` flag).
  if (modifier && !/^[A-Z0-9_-]/.test(modifier)) return null
  const base = m[2] ? m[2] : m[1]
  return { suffix: m[1], base, modifier, label: axisLabelFromBase(base) }
}

function isAxisScript(fileName) {
  return matchAxisSuffix(fileName) !== null
}

// Replacer for `name.replace(AXIS_SUFFIX_RE, axisSuffixReplacer)`: removes the
// axis segment (keeps `.funscript`) — "X.suckManual.funscript" → "X.funscript",
// but leaves "X.rolling.funscript" untouched (lowercase modifier = not an axis).
function axisSuffixReplacer(match) {
  return matchAxisSuffix(match) ? '.funscript' : match
}

function stripAxisSuffix(fileName) {
  return String(fileName).replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
}

const AXIS_LABEL_MAP = {
  stroke: 'Default', l0: 'Default',
  surge: 'Surge', l1: 'Surge',
  sway: 'Sway', l2: 'Sway',
  suck: 'Suck', l3: 'Suck',
  twist: 'Twist', r0: 'Twist',
  roll: 'Roll', r1: 'Roll',
  pitch: 'Pitch', r2: 'Pitch',
  vibe: 'Vibe', vibration: 'Vibe', vib: 'Vibe', v0: 'Vibe',
  pump: 'Pump', lube: 'Pump', v1: 'Pump',
  valve: 'Valve', v2: 'Valve',
  a0: 'A0', a1: 'A1', a2: 'A2',
}

// Canonical label for a bare axis word / TCode id (no modifier).
function axisLabelFromBase(base) {
  const s = String(base).toLowerCase()
  return AXIS_LABEL_MAP[s] || (s.charAt(0).toUpperCase() + s.slice(1))
}

// Map any axis suffix (with or without modifier) to its canonical label:
// "suckManual" → "Suck", "vib2" → "Vibe", "L1" → "Surge".
function axisLabelFromSuffix(suffix) {
  const ax = matchAxisSuffix('x.' + suffix + '.funscript')
  return axisLabelFromBase(ax ? ax.base : suffix)
}

// Sort helper: plain axis files (`.suck`) before modified ones (`.suckManual`)
// so the canonical label goes to the unmodified script when both exist.
function axisScriptOrder(a, b) {
  const am = matchAxisSuffix(path.basename(a)), bm = matchAxisSuffix(path.basename(b))
  const ak = am && am.modifier ? 1 : 0, bk = bm && bm.modifier ? 1 : 0
  if (ak !== bk) return ak - bk
  return path.basename(a).localeCompare(path.basename(b))
}

// Add one script file to a funscriptLinks object under its axis label.
// "X.suckManual.funscript" alone → { Suck }. Together with "X.suck.funscript"
// (which must be added first, see axisScriptOrder) → { Suck, "Suck (Manual)" }.
function addAxisLink(links, fileName, url) {
  const ax = matchAxisSuffix(fileName)
  let label = ax ? ax.label : 'Default'
  if (ax && ax.modifier && Object.prototype.hasOwnProperty.call(links, label)) {
    const shown = ax.modifier.replace(/^[_-]+/, '') || ax.modifier
    label = label + ' (' + shown + ')'
  }
  links[label] = url
  return label
}

// /media/<idx>/<encoded rel path> URL for an absolute file inside a media root
function mediaUrlFor(folder, folderIdx, absPath) {
  const relPath = path.relative(folder, absPath).replace(/\\/g, '/')
  return '/media/' + folderIdx + '/' + encodeURIComponent(relPath).replace(/%2F/g, '/')
}

// Build a funscriptLinks object from a list of absolute script paths that all
// belong to one work (same core basename).
function buildFunscriptLinks(folder, folderIdx, scriptPaths) {
  const links = {}
  for (const sp of scriptPaths.slice().sort(axisScriptOrder)) {
    addAxisLink(links, path.basename(sp), mediaUrlFor(folder, folderIdx, sp))
  }
  return links
}

// Script basename → video in the SAME directory that this script is a variant
// of. Handles the pre-2026-05 FunPairDL layout where a second main script sits
// next to the video as "<work> (Soft).funscript", "<work>-max.funscript",
// "<work> alt.funscript" etc.  Rule (validated against the library on
// 2026-09-17): the video basename must be a proper prefix of the script
// basename and be followed by a non-alphanumeric character; failing that, the
// two names must be identical once whitespace and punctuation are removed
// ("いたずらっ娘 ルエカちゃん" vs "いたずらっ娘ルエカちゃん").  Levenshtein
// similarity and "only one video in the folder" were both tried and rejected:
// each paired unrelated works about half the time.
// `videosInDir` = absolute video paths in the script's directory.
// Returns the absolute video path or null.
function findVariantParent(scriptCoreBasenameLower, videosInDir) {
  if (!videosInDir || videosInDir.length === 0) return null
  const s = scriptCoreBasenameLower
  // "X.raw.funscript" is the unprocessed copy of X's script (see
  // cleanupRawFiles), not a playable variant — leave it script-only.
  if (/\.raw$/i.test(s)) return null
  let best = null, bestLen = 0
  for (const vp of videosInDir) {
    const v = path.basename(vp).replace(/\.[^.]+$/, '').trim().toLowerCase()
    if (!v || v.length >= s.length || !s.startsWith(v)) continue
    if (/[a-z0-9À-￿]/i.test(s.charAt(v.length))) continue // "X" vs "X2": not a variant
    if (v.length > bestLen) { best = vp; bestLen = v.length }
  }
  if (best) return best
  const norm = str => str.replace(/[\s\-_.,;:!?'’"“”()\[\]{}~]+/g, '')
  const ns = norm(s)
  if (!ns) return null
  for (const vp of videosInDir) {
    const v = path.basename(vp).replace(/\.[^.]+$/, '').trim().toLowerCase()
    if (v && v !== s && norm(v) === ns) return vp
  }
  return null
}

function nanoid(size) {
  size = size || 21
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
  let id = ''
  const bytes = require('crypto').randomBytes(size)
  for (let i = 0; i < size; i++) id += chars[bytes[i] % chars.length]
  return id
}

function pathToThreadId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    hash = ((hash << 5) - hash + filePath.charCodeAt(i)) | 0
  }
  return Math.abs(hash)
}

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100)
}

// --- Safe utility functions for organize operations ---

function getTrashDir(filePath) {
  // Find which media root this file belongs to, put _trash/ there
  for (const mediaDir of MEDIA_DIRS) {
    if (filePath.startsWith(mediaDir + path.sep) || filePath.startsWith(mediaDir + '/')) {
      return path.join(mediaDir, '_trash')
    }
  }
  // Fallback: put _trash/ next to the file
  return path.join(path.dirname(filePath), '_trash')
}

function moveToTrash(filePath, dryRun) {
  const trashDir = getTrashDir(filePath)
  const datePrefix = new Date().toISOString().slice(0, 10)
  const trashName = datePrefix + '_' + path.basename(filePath)
  const trashPath = path.join(trashDir, trashName)
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would trash: ${path.basename(filePath)} → _trash/${trashName}`)
    return trashPath
  }
  if (!fs.existsSync(trashDir)) fs.mkdirSync(trashDir, { recursive: true })
  fs.renameSync(filePath, trashPath)
  console.log(`>   Trashed: ${path.basename(filePath)} → _trash/${trashName}`)
  return trashPath
}

function safeMkdir(dirPath, dryRun) {
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would mkdir: ${dirPath}`)
    return
  }
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true })
}

function safeRename(src, dst, dryRun) {
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would move: ${path.basename(src)} → ${path.basename(path.dirname(dst))}/${path.basename(dst)}`)
    return
  }
  fs.renameSync(src, dst)
}

async function safeLink(src, dst, dryRun) {
  // Returns true if hardlink succeeded, false if fell back to copy
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would hardlink: ${path.basename(src)} → ${path.basename(dst)}`)
    return true
  }
  try {
    fs.linkSync(src, dst)
    return true
  } catch (e) {
    // EXDEV = cross-device link not permitted; also handle other link errors.
    // Copy async — a sync copy of a large video would stall the event loop.
    await fs.promises.copyFile(src, dst)
    return false
  }
}

function safeWriteFile(filePath, content, dryRun) {
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would write: ${path.basename(filePath)}`)
    return
  }
  fs.writeFileSync(filePath, content, 'utf-8')
}

function safeDbRun(db, sql, params, dryRun) {
  if (dryRun) {
    console.log(`>   [DRY-RUN] Would execute SQL: ${sql.substring(0, 80)}...`)
    return { changes: 0 }
  }
  return db.prepare(sql).run(...params)
}

function collectAllFiles(dir, collected) {
  collected = collected || []
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        collectAllFiles(fullPath, collected)
      } else {
        collected.push(fullPath)
      }
    }
  } catch (e) { /* skip unreadable dirs */ }
  return collected
}

// Yield the event loop between batches of synchronous work so media
// streaming and WS relay keep flowing during long maintenance jobs
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve))

// Async variant of collectAllFiles — yields every ~50 directory entries.
// The sync version above is kept for callers that must stay synchronous.
async function collectAllFilesAsync(dir, collected, walkState) {
  collected = collected || []
  walkState = walkState || { entries: 0 }
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      walkState.entries++
      if (walkState.entries % 50 === 0) await yieldToEventLoop()
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await collectAllFilesAsync(fullPath, collected, walkState)
      } else {
        collected.push(fullPath)
      }
    }
  } catch (e) { /* skip unreadable dirs */ }
  return collected
}

// Compute total axis count from funscriptLinks keys and embedded axes in funscript content
function computeAxisCount(funscriptLinks, fsContent) {
  const linkKeys = Object.keys(funscriptLinks).length
  let embeddedAxes = 0
  if (fsContent) {
    if (Array.isArray(fsContent.axes)) embeddedAxes = fsContent.axes.length
    if (fsContent.channels && typeof fsContent.channels === 'object' && !Array.isArray(fsContent.channels)) {
      embeddedAxes = Math.max(embeddedAxes, Object.keys(fsContent.channels).length)
    }
  }
  // linkKeys already counts separate-file axes (Default, Surge, etc.)
  // embeddedAxes counts axes merged inside a single file
  // Total = max of (linkKeys, 1 + embeddedAxes) if embedded, else linkKeys
  if (embeddedAxes > 0) return Math.max(linkKeys, 1 + embeddedAxes)
  return linkKeys
}

let scanRunning = false

// Maintenance jobs (scan / organize-all / verify-links / startup chain) used to
// be fully synchronous, so blocking the event loop doubled as a mutex. Now that
// they yield, overlapping runs could interleave renames/hardlinks over the same
// media tree - serialize them explicitly instead.
let maintenanceRunning = false
function acquireMaintenanceLock(res) {
  if (maintenanceRunning) {
    if (res) {
      res.writeHead(409, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ status: 'busy', error: 'Another maintenance task (scan/organize/verify) is still running' }))
    }
    return false
  }
  maintenanceRunning = true
  return true
}
function releaseMaintenanceLock() {
  maintenanceRunning = false
}

async function scanFolders(specificFolder) {
  if (scanRunning) return { status: 'already_running' }
  scanRunning = true

  const results = { scanned: 0, imported: 0, skipped: 0, errors: [] }

  try {
    const foldersToScan = specificFolder
      ? MEDIA_DIRS.filter(f => f === specificFolder)
      : MEDIA_DIRS.slice()

    if (foldersToScan.length === 0) {
      scanRunning = false
      return { ...results, status: 'error', error: 'No matching folder found' }
    }

    const db = openDb()

    // Collect all existing video URLs from DB for dedup (normalize both old and new format)
    const existingRows = db.prepare('SELECT id, threadName, videoLinks, threadURL, funscriptLinks, thumbnailUrl, axisCount FROM videos').all()
    const existingUrls = new Set()
    // mediaUrl -> primary (non-variant) row, used to attach variants / recycle
    // script-only rows at the end of the scan
    const rowsByMediaUrl = new Map()
    // script-only rows to re-check once the folder's videos are known
    const scriptOnlyRows = []
    for (const row of existingRows) {
      try {
        const links = JSON.parse(row.videoLinks || '{}')
        for (const url of Object.values(links)) {
          if (typeof url === 'string') {
            existingUrls.add(url)
            if (row.threadURL !== 'local://variant' && !rowsByMediaUrl.has(url)) {
              let fl = {}
              try { fl = JSON.parse(row.funscriptLinks || '{}') } catch (e) {}
              rowsByMediaUrl.set(url, { id: row.id, funscriptLinks: fl, thumbnailUrl: row.thumbnailUrl, axisCount: row.axisCount || 0 })
            }
            // Also add normalized forms: /media/path <-> /media/0/path
            if (url.match(/^\/media\/\d+\//)) {
              // New format /media/0/path -> also register old format /media/path (for folder 0)
              const m = url.match(/^\/media\/(\d+)\/(.+)$/)
              if (m && m[1] === '0') existingUrls.add('/media/' + m[2])
            } else if (url.startsWith('/media/')) {
              // Old format /media/path -> also register new format /media/0/path
              existingUrls.add('/media/0/' + url.slice('/media/'.length))
            }
          }
        }
      } catch (e) {}
      // Also track script-only / variant dedup keys
      if (row.threadURL === 'local://scriptonly' || row.threadURL === 'local://variant') {
        try {
          const fLinks = JSON.parse(row.funscriptLinks || '{}')
          const firstUrl = Object.values(fLinks)[0]
          if (typeof firstUrl === 'string') {
            const m = firstUrl.match(/^\/media\/(\d+)\//)
            if (m) {
              // Reconstruct the dedup key from funscript basename
              const fBasename = path.basename(decodeURIComponent(firstUrl.split('/').pop()))
                .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
                .replace(/\.funscript$/i, '')
                .trim()
                .toLowerCase()
              const kind = row.threadURL === 'local://variant' ? 'variant://' : 'scriptonly://'
              existingUrls.add(kind + m[1] + '/' + fBasename)
              if (row.threadURL === 'local://scriptonly') {
                scriptOnlyRows.push({ id: row.id, folderIdx: parseInt(m[1]), basename: fBasename, funscriptLinks: fLinks, threadName: row.threadName || '' })
              }
            }
          }
        } catch (e) {}
      }
    }

    const updateVariantStmt = db.prepare('UPDATE videos SET threadURL = ?, videoLinks = ?, thumbnailUrl = ?, updatedAt = ? WHERE id = ?')
    const updateLinksStmt = db.prepare('UPDATE videos SET funscriptLinks = ?, axisCount = ?, updatedAt = ? WHERE id = ?')
    const updateNameLinksStmt = db.prepare('UPDATE videos SET threadName = ?, threadSlug = ?, funscriptLinks = ?, axisCount = ?, updatedAt = ? WHERE id = ?')
    const deleteRowStmt = db.prepare('DELETE FROM videos WHERE id = ?')

    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO videos (id, threadURL, threadID, threadSlug, threadName, threadTags, threadPostDate, threadCategory, threadOPName, threadOPAvatarURL, thumbnailUrl, videoLinks, funscriptLinks, importDate, isFavorite, createdAt, updatedAt, duration, axisCount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )

    for (let folderIdx = 0; folderIdx < MEDIA_DIRS.length; folderIdx++) {
      const folder = MEDIA_DIRS[folderIdx]
      if (!foldersToScan.includes(folder)) continue
      if (!fs.existsSync(folder)) {
        results.errors.push({ folder, error: 'Folder does not exist' })
        continue
      }

      console.log(`> Scanning folder [${folderIdx}]: ${folder}`)
      const allFiles = await collectAllFilesAsync(folder)
      results.scanned += allFiles.length

      // Separate videos and scripts
      const videoFiles = []
      const scriptFiles = []
      for (const filePath of allFiles) {
        const ext = path.extname(filePath).toLowerCase()
        if (VIDEO_EXTS.has(ext)) videoFiles.push(filePath)
        else if (ext === '.funscript') scriptFiles.push(filePath)
      }

      // directory -> video files directly inside it (variant / recycle lookups)
      const videosByDir = new Map()
      for (const vp of videoFiles) {
        const d = path.dirname(vp)
        if (!videosByDir.has(d)) videosByDir.set(d, [])
        videosByDir.get(d).push(vp)
      }

      // Build script lookup: basename (without axis suffix) -> array of script paths
      const scriptMap = {}
      for (const sp of scriptFiles) {
        const basename = path.basename(sp)
          .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
          .replace(/\.funscript$/i, '')
          .trim()
          .toLowerCase()
        if (!scriptMap[basename]) scriptMap[basename] = []
        scriptMap[basename].push(sp)
      }

      const matchedScriptBasenames = new Set()

      let scannedVideoCount = 0
      for (const videoPath of videoFiles) {
        // Yield every ~25 files so streaming/WS traffic stays responsive
        if (++scannedVideoCount % 25 === 0) await yieldToEventLoop()
        try {
          const relPath = path.relative(folder, videoPath).replace(/\\/g, '/')
          const mediaUrl = '/media/' + folderIdx + '/' + encodeURIComponent(relPath).replace(/%2F/g, '/')

          const videoBasename = path.basename(videoPath).replace(/\.[^.]+$/, '').trim().toLowerCase()

          // Dedup check — still mark basename as matched so orphan scripts aren't imported
          if (existingUrls.has(mediaUrl)) {
            results.skipped++
            if (scriptMap[videoBasename]) matchedScriptBasenames.add(videoBasename)
            continue
          }

          // Match funscripts — prefer scripts in the same directory as the video
          const funscriptLinks = {}
          const allMatchedScripts = scriptMap[videoBasename] || []
          const videoDir = path.dirname(videoPath)
          const sameDirScripts = allMatchedScripts.filter(sp => path.dirname(sp) === videoDir)
          const matchedScripts = sameDirScripts.length > 0 ? sameDirScripts : allMatchedScripts
          Object.assign(funscriptLinks, buildFunscriptLinks(folder, folderIdx, matchedScripts))
          // Track this basename as matched to a video
          if (Object.keys(funscriptLinks).length > 0) matchedScriptBasenames.add(videoBasename)

          // Also check for exact basename match (case-insensitive) for scripts that weren't caught
          // Prefer same-directory scripts first
          if (!funscriptLinks.Default) {
            for (const sp of scriptFiles) {
              const spName = path.basename(sp).toLowerCase()
              if (spName === videoBasename + '.funscript') {
                if (path.dirname(sp) === videoDir) {
                  const spRelPath = path.relative(folder, sp).replace(/\\/g, '/')
                  const spUrl = '/media/' + folderIdx + '/' + encodeURIComponent(spRelPath).replace(/%2F/g, '/')
                  funscriptLinks.Default = spUrl
                  break
                }
              }
            }
          }

          // Extract duration and axis count from funscript
          let duration = 0
          let axisCount = Object.keys(funscriptLinks).length
          const durationScript = funscriptLinks.Default || funscriptLinks[Object.keys(funscriptLinks)[0]]
          if (durationScript) {
            try {
              // durationScript is a URL like /media/0/path, resolve to filesystem path
              const scriptMatch = durationScript.match(/^\/media\/(\d+)\/(.+)$/)
              if (scriptMatch) {
                const sFolderIdx = parseInt(scriptMatch[1])
                const sRelPath = decodeURIComponent(scriptMatch[2])
                const sAbsPath = path.join(MEDIA_DIRS[sFolderIdx], sRelPath)
                const fsContent = JSON.parse(await fs.promises.readFile(sAbsPath, 'utf-8'))
                if (fsContent.actions && fsContent.actions.length > 1) {
                  duration = fsContent.actions[fsContent.actions.length - 1].at || 0
                }
                axisCount = computeAxisCount(funscriptLinks, fsContent)
              }
            } catch (e) { /* ignore read errors */ }
          }

          const filename = path.basename(videoPath).replace(/\.[^.]+$/, '')
          let mtime
          try { mtime = fs.statSync(videoPath).mtime.toISOString() } catch (e) { mtime = new Date().toISOString() }
          const now = new Date().toISOString()

          const newId = nanoid()
          insertStmt.run(
            newId,
            'local://scan',
            pathToThreadId(videoPath),
            slugify(filename),
            filename,
            '[]',
            mtime,
            0,
            'Local Scan',
            '',
            '/svg/EroDeck_CodeReady.svg',
            JSON.stringify({ Local: mediaUrl }),
            JSON.stringify(funscriptLinks),
            now,
            0,
            now,
            now,
            duration,
            axisCount
          )

          existingUrls.add(mediaUrl) // prevent dups within same scan
          rowsByMediaUrl.set(mediaUrl, { id: newId, funscriptLinks, thumbnailUrl: '/svg/EroDeck_CodeReady.svg', axisCount })
          results.imported++
        } catch (e) {
          results.errors.push({ file: videoPath, error: e.message })
        }
      }

      // --- Import orphan (unmatched) funscripts ---
      // A script whose core basename differs from every video but that sits
      // next to a video it is clearly a variant of ("X (Soft).funscript" beside
      // "X.mp4") becomes a `local://variant` row: its own entry, its own
      // scripts, videoLinks pointing at the parent video. Everything else
      // becomes a `local://scriptonly` row as before.
      const settings = loadSettings()
      if (settings.importOrphanScripts) {
        let orphanCount = 0
        for (const [basename, scripts] of Object.entries(scriptMap)) {
          if (++orphanCount % 25 === 0) await yieldToEventLoop()
          if (matchedScriptBasenames.has(basename)) continue

          const variantParent = findVariantParent(basename, videosByDir.get(path.dirname(scripts[0])))
          const dedupKey = (variantParent ? 'variant://' : 'scriptonly://') + folderIdx + '/' + basename
          if (existingUrls.has(dedupKey)) { results.skipped++; continue }
          // Legacy: a script-only row already exists for this variant — the
          // recycle pass below converts it in place, don't add a second row.
          if (variantParent && existingUrls.has('scriptonly://' + folderIdx + '/' + basename)) { results.skipped++; continue }

          try {
            // Build funscriptLinks from all scripts with this basename
            const funscriptLinks = buildFunscriptLinks(folder, folderIdx, scripts)

            // Extract duration and axis count from the primary funscript
            let duration = 0
            let axisCount = Object.keys(funscriptLinks).length
            const primaryScript = funscriptLinks.Default || funscriptLinks[Object.keys(funscriptLinks)[0]]
            if (primaryScript) {
              try {
                const scriptMatch = primaryScript.match(/^\/media\/(\d+)\/(.+)$/)
                if (scriptMatch) {
                  const sFolderIdx = parseInt(scriptMatch[1])
                  const sRelPath = decodeURIComponent(scriptMatch[2])
                  const sAbsPath = path.join(MEDIA_DIRS[sFolderIdx], sRelPath)
                  const fsContent = JSON.parse(await fs.promises.readFile(sAbsPath, 'utf-8'))
                  if (fsContent.actions && fsContent.actions.length > 1) {
                    duration = fsContent.actions[fsContent.actions.length - 1].at || 0
                  }
                  axisCount = computeAxisCount(funscriptLinks, fsContent)
                }
              } catch (e) { /* ignore read errors */ }
            }

            // Use original-case basename for display name
            const displayName = path.basename(scripts[0])
              .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
              .replace(/\.funscript$/i, '')
              .trim()
            let mtime
            try { mtime = fs.statSync(scripts[0]).mtime.toISOString() } catch (e) { mtime = new Date().toISOString() }
            const now = new Date().toISOString()

            let videoLinks = '{}'
            let thumbnailUrl = '/svg/EroDeck_CodeReady.svg'
            if (variantParent) {
              const parentUrl = mediaUrlFor(folder, folderIdx, variantParent)
              videoLinks = JSON.stringify({ Local: parentUrl })
              const parentRow = rowsByMediaUrl.get(parentUrl)
              if (parentRow && parentRow.thumbnailUrl && !/\.svg$/i.test(parentRow.thumbnailUrl)) thumbnailUrl = parentRow.thumbnailUrl
            }

            insertStmt.run(
              nanoid(),
              variantParent ? 'local://variant' : 'local://scriptonly',
              pathToThreadId(dedupKey),
              slugify(displayName),
              displayName,
              '[]',
              mtime,
              0,
              'Local Scan',
              '',
              thumbnailUrl,
              videoLinks,
              JSON.stringify(funscriptLinks),
              now,
              0,
              now,
              now,
              duration,
              axisCount
            )

            existingUrls.add(dedupKey)
            results.imported++
            if (variantParent) {
              results.variants = (results.variants || 0) + 1
              console.log(`>   Variant: ${displayName} → ${path.basename(variantParent)} (${axisCount} axes)`)
            } else {
              console.log(`>   Script-only: ${displayName} (${axisCount} axes, ${Math.round(duration / 1000)}s)`)
            }
          } catch (e) {
            results.errors.push({ file: basename, error: e.message })
          }
        }
      }

      // --- Recycle script-only rows whose folder now has a video ---
      // Rows created while the video had not been downloaded yet, or by the
      // old exact-basename matching, are folded back in:
      //  * same core basename as a video in the same directory → merge the
      //    scripts into that video row (if missing) and delete the row;
      //  * variant of a video in the same directory → convert the row in
      //    place (keeps id / favorite / tags) into a `local://variant` row.
      let recycled = 0
      for (const so of scriptOnlyRows) {
        if (so.folderIdx !== folderIdx || so.done) continue
        const firstUrl = Object.values(so.funscriptLinks)[0]
        const um = typeof firstUrl === 'string' ? firstUrl.match(/^\/media\/\d+\/(.+)$/) : null
        if (!um) continue
        let scriptAbs
        try { scriptAbs = path.join(folder, decodeURIComponent(um[1])) } catch (e) { continue }
        const dir = path.dirname(scriptAbs)
        if (++recycled % 25 === 0) await yieldToEventLoop()
        const now = new Date().toISOString()

        // (D) row created before modified axis suffixes were recognised: its
        // title still ends in ".vib2" / ".suckManual". Re-derive the title
        // and the axis labels from the files on disk.
        const staleName = so.threadName.trim()
        if (staleName && matchAxisSuffix(staleName + '.funscript')) {
          const scripts = (scriptMap[so.basename] || []).filter(sp => path.dirname(sp) === dir).sort(axisScriptOrder)
          // Derive the new title from the file itself so title and labels
          // agree ("X.surge .funscript" with a stray space stays as is).
          const newName = scripts.length > 0 ? stripAxisSuffix(path.basename(scripts[0])).replace(/\.funscript$/i, '').trim() : staleName
          if (scripts.length > 0 && newName !== staleName) {
            const links = buildFunscriptLinks(folder, folderIdx, scripts)
            const axisCount = Object.keys(links).length
            updateNameLinksStmt.run(newName, slugify(newName), JSON.stringify(links), axisCount, now, so.id)
            so.threadName = newName
            so.funscriptLinks = links
            results.recycled = (results.recycled || 0) + 1
            console.log(`>   Renamed script-only row: ${staleName} → ${newName} (${Object.keys(links).join(', ')})`)
          }
        }

        const videosInDir = videosByDir.get(dir)
        if (!videosInDir || videosInDir.length === 0) continue

        // (B) exact same core basename as a video in this directory
        const sameBase = videosInDir.find(vp => path.basename(vp).replace(/\.[^.]+$/, '').trim().toLowerCase() === so.basename)
        if (sameBase) {
          const parentUrl = mediaUrlFor(folder, folderIdx, sameBase)
          const parentRow = rowsByMediaUrl.get(parentUrl)
          if (!parentRow) continue
          const merged = Object.assign({}, parentRow.funscriptLinks)
          const have = new Set(Object.values(merged))
          let added = 0
          for (const [label, url] of Object.entries(so.funscriptLinks)) {
            if (typeof url !== 'string' || have.has(url)) continue
            let key = label
            if (Object.prototype.hasOwnProperty.call(merged, key)) { let n = 2; while (merged[key + ' (' + n + ')']) n++; key = key + ' (' + n + ')' }
            merged[key] = url
            added++
          }
          if (added > 0) {
            const axisCount = Math.max(parentRow.axisCount || 0, Object.keys(merged).length)
            updateLinksStmt.run(JSON.stringify(merged), axisCount, now, parentRow.id)
            parentRow.funscriptLinks = merged
            parentRow.axisCount = axisCount
          }
          deleteRowStmt.run(so.id)
          so.done = true
          results.recycled = (results.recycled || 0) + 1
          console.log(`>   Recycled script-only row → ${path.basename(sameBase)}${added ? ` (+${added} script(s))` : ''}`)
          continue
        }

        // (A/C) variant of a video in this directory
        const variantParent = findVariantParent(so.basename, videosInDir)
        if (!variantParent) continue
        const variantKey = 'variant://' + folderIdx + '/' + so.basename
        if (existingUrls.has(variantKey)) {
          // A variant row for this script already exists — drop the duplicate
          deleteRowStmt.run(so.id)
          so.done = true
          results.recycled = (results.recycled || 0) + 1
          continue
        }
        const parentUrl = mediaUrlFor(folder, folderIdx, variantParent)
        const parentRow = rowsByMediaUrl.get(parentUrl)
        let thumbnailUrl = '/svg/EroDeck_CodeReady.svg'
        if (parentRow && parentRow.thumbnailUrl && !/\.svg$/i.test(parentRow.thumbnailUrl)) thumbnailUrl = parentRow.thumbnailUrl
        updateVariantStmt.run('local://variant', JSON.stringify({ Local: parentUrl }), thumbnailUrl, now, so.id)
        existingUrls.add(variantKey)
        so.done = true
        results.variants = (results.variants || 0) + 1
        results.recycled = (results.recycled || 0) + 1
        console.log(`>   Variant (converted): ${so.basename} → ${path.basename(variantParent)}`)
      }
    }

    db.close()
  } catch (e) {
    results.errors.push({ error: e.message })
    console.error('> Scan error:', e.message)
  }

  scanRunning = false
  console.log(`> Scan complete: ${results.imported} imported, ${results.skipped} skipped`)
  return { status: 'done', ...results }
}

// --- Cleanup: remove DB entries whose video files no longer exist on disk ---
// Async version: yields event loop between batches so server stays responsive
async function cleanupMissingVideos() {
  console.log('> Starting cleanup of missing videos...')
  try {
    const db = openDb()
    const rows = db.prepare('SELECT id, threadURL, videoLinks, funscriptLinks, thumbnailUrl FROM videos').all()
    const toDelete = []

    const BATCH_SIZE = 50
    for (let bi = 0; bi < rows.length; bi += BATCH_SIZE) {
      const batch = rows.slice(bi, bi + BATCH_SIZE)
      for (const row of batch) {
        try {
          const links = JSON.parse(row.videoLinks || '{}')
          const urls = Object.values(links).filter(u => typeof u === 'string')

          // Script-only entry: no video URLs, check funscript files instead
          if (urls.length === 0) {
            const fLinks = JSON.parse(row.funscriptLinks || '{}')
            const fUrls = Object.values(fLinks).filter(u => typeof u === 'string')
            if (fUrls.length === 0) continue
            let anyScriptExists = false
            for (const url of fUrls) {
              const resolved = resolveMediaPath(decodeURIComponent(url.replace(/^\/media\//, '')))
              if (resolved && fs.existsSync(resolved)) { anyScriptExists = true; break }
            }
            if (!anyScriptExists) toDelete.push(row)
            continue
          }

          // Check if ANY video file still exists
          let anyExists = false
          for (const url of urls) {
            const resolved = resolveMediaPath(decodeURIComponent(url.replace(/^\/media\//, '')))
            if (resolved && fs.existsSync(resolved)) {
              anyExists = true
              break
            }
          }
          if (!anyExists) {
            toDelete.push(row)
            continue
          }
          // Variant row: the shared video is still there, but the row only
          // makes sense while at least one of its own scripts exists.
          if (row.threadURL === 'local://variant') {
            const fLinks = JSON.parse(row.funscriptLinks || '{}')
            const fUrls = Object.values(fLinks).filter(u => typeof u === 'string')
            let anyScriptExists = false
            for (const url of fUrls) {
              const resolved = resolveMediaPath(decodeURIComponent(url.replace(/^\/media\//, '')))
              if (resolved && fs.existsSync(resolved)) { anyScriptExists = true; break }
            }
            if (!anyScriptExists) toDelete.push(row)
          }
        } catch (e) {}
      }
      // Yield event loop between batches so HTTP requests can be served
      if (bi + BATCH_SIZE < rows.length) {
        await new Promise(resolve => setImmediate(resolve))
      }
    }

    if (toDelete.length > 0) {
      const deleteStmt = db.prepare('DELETE FROM videos WHERE id = ?')
      const deleteTx = db.transaction((ids) => {
        for (const id of ids) deleteStmt.run(id)
      })
      deleteTx(toDelete.map(r => r.id))

      // Also clean up orphaned thumbnails
      for (const row of toDelete) {
        if (row.thumbnailUrl && row.thumbnailUrl.startsWith('/thumbnails/')) {
          const thumbPath = path.join(THUMBNAILS_DIR, path.basename(row.thumbnailUrl))
          try { if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath) } catch (e) {}
        }
      }

      console.log(`> Cleanup: removed ${toDelete.length} entries for missing files`)
    } else {
      console.log('> Cleanup: all files present, nothing to remove')
    }

    db.close()
    return { removed: toDelete.length }
  } catch (e) {
    console.error('> Cleanup error:', e.message)
    return { removed: 0, error: e.message }
  }
}

function serveFolderScan(req, res) {
  let body = ''
  req.on('data', chunk => { body += chunk })
  // Async handler is safe here: the route ignores the return value and the
  // handler ends the response itself; the try/catch below turns any throw
  // (sync or awaited) into a 500 instead of a hung request.
  req.on('end', async () => {
    let specificFolder = null
    try {
      if (body) {
        const parsed = JSON.parse(body)
        if (parsed.path) specificFolder = parsed.path
      }
    } catch (e) {}

    if (!acquireMaintenanceLock(res)) return
    try {
      // Cleanup missing files first (async), then scan for new ones
      const cleanupResult = await cleanupMissingVideos()
      const result = await scanFolders(specificFolder)
      result.removed = cleanupResult.removed || 0
      // Update funscript links for existing videos
      const linkResult = await updateMissingFunscriptLinks()
      if (linkResult.updated) result.linked = linkResult.updated
      // Sidecars / derived author + tags (docs/library-layout.md)
      const metaResult = await applyLibraryMetadata()
      if (metaResult.updated) result.metadata = metaResult.updated
      // Trigger thumbnail generation after scan
      if (result.imported > 0) {
        setTimeout(() => {
          console.log('> Triggering post-scan thumbnail generation...')
          generateAllThumbnails()
        }, 1000)
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify(result))
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    } finally {
      releaseMaintenanceLock()
    }
  })
}

// --- RAW file cleanup: delete .RAW video/audio files if non-RAW counterpart exists ---
// Scans `dir` for files matching `videoBasename` with a `.raw.` segment.
// `searchDirs` is an array of dirs to check for the non-RAW counterpart (defaults to [dir]).
function cleanupRawFiles(dir, videoBasename, dryRun, searchDirs) {
  searchDirs = searchDirs || [dir]
  const cleaned = []
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    const basenameLower = videoBasename.toLowerCase()
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      const nameLower = entry.name.toLowerCase()
      if (nameLower.endsWith('.funscript')) continue  // protect .raw.funscript
      const rawIdx = nameLower.indexOf('.raw.')
      if (rawIdx === -1) continue
      if (nameLower.substring(0, rawIdx) !== basenameLower) continue
      const nonRawName = entry.name.substring(0, rawIdx) + entry.name.substring(rawIdx + 4)
      const found = searchDirs.some(d => fs.existsSync(path.join(d, nonRawName)))
      if (found) {
        moveToTrash(path.join(dir, entry.name), dryRun)
        cleaned.push(entry.name)
      }
    }
  } catch (e) {}
  return cleaned
}

// --- Organize video files into subfolders ---
function organizeVideoFiles(videoId, dryRun = false) {
  const db = openDb()
  const row = db.prepare('SELECT id, threadName, videoLinks, funscriptLinks FROM videos WHERE id = ?').get(videoId)
  if (!row) { db.close(); return { status: 'error', error: 'Video not found' } }

  let videoLinks = {}
  try { videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) {}
  let funscriptLinks = {}
  try { funscriptLinks = JSON.parse(row.funscriptLinks || '{}') } catch (e) {}

  // Find the local video URL and resolve to filesystem path
  const videoUrl = videoLinks.Local || videoLinks[Object.keys(videoLinks)[0]]
  if (!videoUrl || !videoUrl.startsWith('/media/')) {
    db.close()
    return { status: 'skipped', reason: 'no_local_url' }
  }

  // Support both new format /media/<idx>/path and old format /media/path
  let folderIdx, relPath
  const urlMatch = videoUrl.match(/^\/media\/(\d+)\/(.+)$/)
  if (urlMatch) {
    folderIdx = parseInt(urlMatch[1])
    relPath = decodeURIComponent(urlMatch[2])
  } else {
    // Old format: /media/path (treat as folder 0)
    folderIdx = 0
    relPath = decodeURIComponent(videoUrl.slice('/media/'.length))
  }
  if (!MEDIA_DIRS[folderIdx]) { db.close(); return { status: 'error', error: 'Folder index out of range' } }

  const baseDir = MEDIA_DIRS[folderIdx]
  const videoAbsPath = path.join(baseDir, relPath)
  if (!fs.existsSync(videoAbsPath)) { db.close(); return { status: 'error', error: 'File missing: ' + videoAbsPath } }

  const videoDir = path.dirname(videoAbsPath)
  const videoExt = path.extname(videoAbsPath)
  const videoBasename = path.basename(videoAbsPath, videoExt)

  // Skip if already organized: parent dir name matches video basename (case-insensitive)
  // BUT still check grandparent dir for stranded axis scripts to move in
  if (path.basename(videoDir).toLowerCase() === videoBasename.toLowerCase()) {
    const grandParent = path.dirname(videoDir)
    const strandedMoved = []
    const rawCleaned = []

    // RAW cleanup in subfolder and grandparent dir
    rawCleaned.push(...cleanupRawFiles(videoDir, videoBasename, dryRun))
    rawCleaned.push(...cleanupRawFiles(grandParent, videoBasename, dryRun, [grandParent, videoDir]))

    // Stranded file logic in grandparent dir
    try {
      const gpEntries = fs.readdirSync(grandParent, { withFileTypes: true })
      const basenameLower = videoBasename.toLowerCase()
      for (const entry of gpEntries) {
        if (entry.isDirectory()) continue
        const entryNameLower = entry.name.toLowerCase()

        // Existing stranded file logic
        const entryBase = entryNameLower.replace(/\.[^.]+$/, '')
        const isExactMatch = entryBase === basenameLower
        const isAxisScript = entryNameLower.startsWith(basenameLower + '.') && entryNameLower.endsWith('.funscript')
        if (!isExactMatch && !isAxisScript) continue
        const srcPath = path.join(grandParent, entry.name)
        const dstPath = path.join(videoDir, entry.name)
        if (!fs.existsSync(dstPath)) {
          safeRename(srcPath, dstPath, dryRun)
          strandedMoved.push(entry.name)
        }
      }
    } catch (e) {}
    if (strandedMoved.length > 0) {
      console.log(`>   Already organized ${videoBasename}/ — moved ${strandedMoved.length} stranded file(s): ${strandedMoved.join(', ')}`)
    }
    if (rawCleaned.length > 0) {
      console.log(`>   Already organized ${videoBasename}/ — cleaned ${rawCleaned.length} RAW file(s): ${rawCleaned.join(', ')}`)
    }
    db.close()
    return { status: 'skipped', reason: 'already_organized', strandedMoved, rawCleaned }
  }

  // --- RAW file cleanup: delete .RAW video/audio files if non-RAW counterpart exists ---
  const rawDeleted = cleanupRawFiles(videoDir, videoBasename, dryRun)

  // Create subfolder
  const subfolderPath = path.join(videoDir, videoBasename)
  safeMkdir(subfolderPath, dryRun)

  // Scan parent directory for files matching this video basename exactly
  // (exact basename match for video/funscript, or axis suffix like .twist.funscript)
  const filesMoved = []
  try {
    const entries = fs.readdirSync(videoDir, { withFileTypes: true })
    const basenameLower = videoBasename.toLowerCase()
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      const entryNameLower = entry.name.toLowerCase()
      const entryBase = entryNameLower.replace(/\.[^.]+$/, '')
      const isExactMatch = entryBase === basenameLower
      const isAxisScript = entryNameLower.startsWith(basenameLower + '.') && entryNameLower.endsWith('.funscript')
      if (!isExactMatch && !isAxisScript) continue

      const srcPath = path.join(videoDir, entry.name)
      const dstPath = path.join(subfolderPath, entry.name)
      if (fs.existsSync(dstPath)) continue
      safeRename(srcPath, dstPath, dryRun)
      filesMoved.push(entry.name)
    }
  } catch (e) {
    db.close()
    return { status: 'error', error: 'Move failed: ' + e.message }
  }

  if (filesMoved.length === 0) {
    db.close()
    return { status: 'skipped', reason: 'no_files_to_move' }
  }

  // Update DB paths: rewrite videoLinks and funscriptLinks URLs
  function rewriteUrl(url) {
    if (!url || typeof url !== 'string' || !url.startsWith('/media/')) return url
    let m = url.match(/^\/media\/(\d+)\/(.+)$/)
    let urlFolderIdx, urlRelPath
    if (m) {
      urlFolderIdx = parseInt(m[1])
      urlRelPath = decodeURIComponent(m[2])
    } else if (url.startsWith('/media/')) {
      urlFolderIdx = 0
      urlRelPath = decodeURIComponent(url.slice('/media/'.length))
    } else {
      return url
    }
    if (urlFolderIdx !== folderIdx) return url
    const oldAbsPath = path.join(baseDir, urlRelPath)
    const oldDir = path.dirname(oldAbsPath)
    // Only rewrite if the file was in the same directory as the video (not already in a subfolder)
    if (path.normalize(oldDir) !== path.normalize(videoDir)) return url
    const filename = path.basename(oldAbsPath)
    const newRelPath = path.join(path.relative(baseDir, subfolderPath), filename).replace(/\\/g, '/')
    return '/media/' + folderIdx + '/' + encodeURIComponent(newRelPath).replace(/%2F/g, '/')
  }

  const newVideoLinks = {}
  for (const key of Object.keys(videoLinks)) {
    newVideoLinks[key] = rewriteUrl(videoLinks[key])
  }
  const newFunscriptLinks = {}
  for (const key of Object.keys(funscriptLinks)) {
    newFunscriptLinks[key] = rewriteUrl(funscriptLinks[key])
  }

  safeDbRun(db, 'UPDATE videos SET videoLinks = ?, funscriptLinks = ? WHERE id = ?',
    [JSON.stringify(newVideoLinks), JSON.stringify(newFunscriptLinks), videoId], dryRun)
  db.close()

  return { status: 'ok', folder: subfolderPath, filesMoved, rawDeleted, dryRun }
}

function serveOrganizeVideo(req, res, videoId) {
  try {
    const url = new URL(req.url, 'http://localhost')
    const dryRun = url.searchParams.get('dryRun') === '1'
    const result = organizeVideoFiles(videoId, dryRun)
    if (dryRun) result.dryRun = true
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(result))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'error', error: e.message }))
  }
}

// Phase 2: Organize variant scripts — hardlink video for each orphan script variant
async function organizeVariantScripts(dryRun = false, folderFilter = null) {
  const results = { variants: 0, videosCopied: 0, videosLinked: 0, videosConverted: 0, skipped: 0, errors: [] }

  for (let folderIdx = 0; folderIdx < MEDIA_DIRS.length; folderIdx++) {
    if (folderFilter !== null && folderIdx !== folderFilter) continue
    const baseDir = MEDIA_DIRS[folderIdx]
    if (!fs.existsSync(baseDir)) continue

    const allFiles = await collectAllFilesAsync(baseDir)

    // Group scripts by their parent directory
    const dirScripts = {}
    for (const filePath of allFiles) {
      if (!filePath.toLowerCase().endsWith('.funscript')) continue
      // Skip .raw.funscript files — they are raw versions of scripts, not variants
      if (/\.raw\./i.test(path.basename(filePath))) continue
      const dir = path.dirname(filePath)
      const name = path.basename(filePath)
      // Core basename: strip axis suffix then .funscript
      const coreBasename = name
        .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
        .replace(/\.funscript$/i, '')
      // Skip if already in a subfolder matching core basename (already organized)
      if (path.basename(dir).toLowerCase() === coreBasename.toLowerCase()) continue
      if (!dirScripts[dir]) dirScripts[dir] = []
      dirScripts[dir].push({ name, coreBasename, absPath: filePath })
    }

    for (const [dir, scripts] of Object.entries(dirScripts)) {
      // Each directory does several readdir/stat/rename calls — yield between them
      await yieldToEventLoop()
      // Collect video/audio files: in this dir + inside immediate subdirs
      const videos = []
      let dirEntries
      try { dirEntries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { continue }

      for (const entry of dirEntries) {
        if (entry.isDirectory()) {
          try {
            const subPath = path.join(dir, entry.name)
            const subEntries = fs.readdirSync(subPath)
            for (const se of subEntries) {
              if (VIDEO_EXTS.has(path.extname(se).toLowerCase())) {
                videos.push({ basename: se.replace(/\.[^.]+$/, ''), absPath: path.join(subPath, se) })
              }
            }
          } catch (e) {}
        } else {
          if (VIDEO_EXTS.has(path.extname(entry.name).toLowerCase())) {
            videos.push({ basename: entry.name.replace(/\.[^.]+$/, ''), absPath: path.join(dir, entry.name) })
          }
        }
      }
      if (videos.length === 0) continue

      // Separate orphans (no exact video match) from non-orphans (exact match exists)
      const videoBases = new Set(videos.map(v => v.basename.toLowerCase()))
      const orphans = scripts.filter(s => !videoBases.has(s.coreBasename.toLowerCase()))
      const nonOrphans = scripts.filter(s => videoBases.has(s.coreBasename.toLowerCase()))

      // Move non-orphan scripts into their matching video's existing subfolder
      for (const s of nonOrphans) {
        const targetDir = path.join(dir, s.coreBasename)
        if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
          const dest = path.join(targetDir, s.name)
          if (!fs.existsSync(dest) && fs.existsSync(s.absPath)) {
            try {
              safeRename(s.absPath, dest, dryRun)
              results.variants++
              console.log(`>   Moved stranded script: ${s.name} → ${s.coreBasename}/`)
            } catch (e) {}
          }
        }
      }

      if (orphans.length === 0) continue

      // Group orphan scripts by core basename
      const groups = {}
      for (const s of orphans) {
        if (!groups[s.coreBasename]) groups[s.coreBasename] = []
        groups[s.coreBasename].push(s)
      }

      for (const [coreName, groupScripts] of Object.entries(groups)) {
        const coreLower = coreName.toLowerCase()

        // Axis scripts (e.g. .surge.funscript) should NEVER create variant folders.
        // Instead, move them into the best matching EXISTING video subfolder.
        const isAxisGroup = groupScripts.every(s => isAxisScript(s.name))
        if (isAxisGroup) {
          // Find existing subfolders whose name starts with coreName
          const candidates = []
          for (const entry of dirEntries) {
            if (!entry.isDirectory()) continue
            const eLower = entry.name.toLowerCase()
            if (eLower === coreLower || eLower.startsWith(coreLower + ' ') || eLower.startsWith(coreLower + '_') || eLower.startsWith(coreLower + '-')) {
              candidates.push(entry.name)
            }
          }
          if (candidates.length === 1) {
            // Unambiguous match — move axis scripts into this folder
            const targetDir = path.join(dir, candidates[0])
            for (const s of groupScripts) {
              const dest = path.join(targetDir, s.name)
              if (!fs.existsSync(dest) && fs.existsSync(s.absPath)) {
                try { safeRename(s.absPath, dest, dryRun); results.variants++; console.log(`>   Axis script: ${s.name} → ${candidates[0]}/`) } catch (e) {}
              }
            }
          } else {
            // Ambiguous (0 or 2+ matches) — skip, don't create variant folder
            results.skipped += groupScripts.length
            if (candidates.length > 1) console.log(`>   Skipped axis scripts for "${coreName}" — ambiguous (${candidates.length} folders match: ${candidates.join(', ')})`)
          }
          continue
        }

        // Find best matching video: longest common prefix at word boundary
        let bestVideo = null
        let bestLen = 0
        for (const v of videos) {
          const vLower = v.basename.toLowerCase()
          let ci = 0
          while (ci < coreLower.length && ci < vLower.length && coreLower[ci] === vLower[ci]) ci++
          if (ci === 0) continue
          let wbLen = ci
          if (ci < coreLower.length && ci < vLower.length) {
            const prefix = coreLower.substring(0, ci)
            const lastSep = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('_'), prefix.lastIndexOf('-'))
            if (lastSep <= 0) continue
            wbLen = lastSep
          }
          const maxNameLen = Math.max(coreLower.length, vLower.length)
          if (wbLen < 8 || wbLen < maxNameLen * 0.5) continue
          if (wbLen > bestLen) {
            bestVideo = v
            bestLen = wbLen
          }
        }
        if (!bestVideo) { results.skipped += groupScripts.length; continue }

        try {
          const subfolderPath = path.join(dir, coreName)
          safeMkdir(subfolderPath, dryRun)

          // Hardlink (or copy as fallback) video renamed to match the variant's core basename
          const videoExt = path.extname(bestVideo.absPath)
          const destVideoPath = path.join(subfolderPath, coreName + videoExt)
          let wasLinked = false
          if (!fs.existsSync(destVideoPath)) {
            wasLinked = await safeLink(bestVideo.absPath, destVideoPath, dryRun)
            if (wasLinked) {
              results.videosLinked = (results.videosLinked || 0) + 1
              const linkInfoContent = [
                '[hardlink]',
                'original=' + bestVideo.absPath,
                'linked=' + destVideoPath,
                'created=' + new Date().toISOString().slice(0, 10)
              ].join('\n') + '\n'
              safeWriteFile(path.join(subfolderPath, '.linkinfo'), linkInfoContent, dryRun)
            } else {
              results.videosCopied++
            }
          }
          // Note: existing copies are converted to hardlinks by Phase 3 (verifyHardlinks)

          // Move all scripts in this group into the subfolder
          for (const s of groupScripts) {
            const dest = path.join(subfolderPath, s.name)
            if (!fs.existsSync(dest) && fs.existsSync(s.absPath)) {
              safeRename(s.absPath, dest, dryRun)
            }
          }

          results.variants++
          console.log(`>   Variant: ${coreName}/ (${wasLinked ? 'linked' : 'copied'} ${path.basename(bestVideo.absPath)} → ${coreName}${videoExt}, ${groupScripts.length} scripts)`)
        } catch (e) {
          results.errors.push({ basename: coreName, error: e.message })
        }
      }
    }
  }

  return results
}

// Phase 3: Verify hardlinks and optionally convert existing duplicates
async function verifyHardlinks(dryRun = false, convertDuplicates = false, folderFilter = null) {
  const results = { linksVerified: 0, linksRepaired: 0, errors: [], duplicatesFound: 0, duplicatesConverted: 0 }
  const targetDirs = folderFilter !== null
    ? (MEDIA_DIRS[folderFilter] ? [MEDIA_DIRS[folderFilter]] : [])
    : MEDIA_DIRS

  // Step 1: Scan all .linkinfo files and verify/repair hardlinks
  for (const baseDir of targetDirs) {
    if (!fs.existsSync(baseDir)) continue
    const allFiles = await collectAllFilesAsync(baseDir)
    const linkInfoFiles = allFiles.filter(f => path.basename(f) === '.linkinfo')

    for (const infoFile of linkInfoFiles) {
      await yieldToEventLoop()
      try {
        const content = fs.readFileSync(infoFile, 'utf-8')
        const lines = content.split('\n')
        let originalPath = '', linkedPath = ''
        for (const line of lines) {
          if (line.startsWith('original=')) originalPath = line.substring(9).trim()
          if (line.startsWith('linked=')) linkedPath = line.substring(7).trim()
        }
        if (!originalPath || !linkedPath) continue
        if (!fs.existsSync(originalPath) || !fs.existsSync(linkedPath)) {
          results.errors.push({ linkinfo: infoFile, error: 'File(s) missing' })
          continue
        }

        const origStat = fs.statSync(originalPath)
        const linkStat = fs.statSync(linkedPath)

        if (origStat.dev === linkStat.dev && origStat.ino === linkStat.ino) {
          // Hardlink intact
          results.linksVerified++
        } else if (origStat.size === linkStat.size) {
          // Same size but different inode — hardlink broken, repair
          if (!dryRun) {
            fs.unlinkSync(linkedPath)
            try {
              fs.linkSync(originalPath, linkedPath)
            } catch (e) {
              // Fallback: copy back (async — these are full-size videos)
              await fs.promises.copyFile(originalPath, linkedPath)
            }
          }
          results.linksRepaired++
          console.log(`>   ${dryRun ? '[DRY-RUN] Would repair' : 'Repaired'} hardlink: ${path.basename(linkedPath)}`)
        } else {
          // Size mismatch — don't touch
          results.errors.push({ linkinfo: infoFile, error: `Size mismatch: original=${origStat.size} linked=${linkStat.size}` })
        }
      } catch (e) {
        results.errors.push({ linkinfo: infoFile, error: e.message })
      }
    }
  }

  // Step 2: Convert existing duplicates to hardlinks (optional)
  // This handles both same-filename copies AND variant copies (different name, same content)
  if (convertDuplicates) {
    // Build a map of ALL video files: {absPath, size, ino, dev, dir, basename}
    const allVideos = []
    for (const baseDir of targetDirs) {
      if (!fs.existsSync(baseDir)) continue
      const allFiles = await collectAllFilesAsync(baseDir)
      let statCount = 0
      for (const f of allFiles) {
        const ext = path.extname(f).toLowerCase()
        if (!VIDEO_EXTS.has(ext)) continue
        if (++statCount % 25 === 0) await yieldToEventLoop()
        try {
          const stat = fs.statSync(f)
          allVideos.push({ absPath: f, size: stat.size, ino: stat.ino, dev: stat.dev, dir: path.dirname(f), basename: path.basename(f, ext).toLowerCase(), ext })
        } catch (e) {}
      }
    }

    // Group by size+dev (potential duplicates must be same size on same device)
    const sizeGroups = {}
    for (const v of allVideos) {
      const key = v.size + ':' + v.dev
      if (!sizeGroups[key]) sizeGroups[key] = []
      sizeGroups[key].push(v)
    }

    let groupCount = 0
    for (const group of Object.values(sizeGroups)) {
      if (++groupCount % 25 === 0) await yieldToEventLoop()
      if (group.length < 2) continue
      const uniqueInodes = new Set(group.map(g => g.ino))
      if (uniqueInodes.size === 1) continue // all already hardlinked

      // For each pair, check if they're related (same filename, or parent-child/sibling dirs)
      // Pick the video in the shallowest directory as the "original"
      const sorted = group.slice().sort((a, b) => a.dir.split(path.sep).length - b.dir.split(path.sep).length)
      const original = sorted[0]

      for (let i = 1; i < sorted.length; i++) {
        const dup = sorted[i]
        if (dup.ino === original.ino) continue // already linked

        // Check relationship — parentChild alone is strong enough, but
        // sameParent / sharedPrefix require sameName to avoid false positives
        // (e.g. different videos by same creator that happen to share file size)
        const sameName = path.basename(dup.absPath).toLowerCase() === path.basename(original.absPath).toLowerCase()
        const sameParent = path.dirname(dup.dir) === path.dirname(original.dir)
        const parentChild = dup.dir.startsWith(original.dir + path.sep) || original.dir.startsWith(dup.dir + path.sep)
        const dupFolder = path.basename(dup.dir).toLowerCase()
        const origFolder = path.basename(original.dir).toLowerCase()
        const sharedPrefix = dupFolder.length >= 8 && origFolder.length >= 8 &&
          dupFolder.substring(0, Math.min(8, dupFolder.length)) === origFolder.substring(0, Math.min(8, origFolder.length))
        const grandParentMatch = path.dirname(path.dirname(dup.dir)) === path.dirname(path.dirname(original.dir))

        const related = parentChild || (sameName && (sameParent || (sharedPrefix && grandParentMatch)))
        if (!related) continue

        results.duplicatesFound++
        try {
          if (!dryRun) {
            fs.unlinkSync(dup.absPath)
            fs.linkSync(original.absPath, dup.absPath)
            const linkInfoContent = [
              '[hardlink]',
              'original=' + original.absPath,
              'linked=' + dup.absPath,
              'created=' + new Date().toISOString().slice(0, 10)
            ].join('\n') + '\n'
            fs.writeFileSync(path.join(dup.dir, '.linkinfo'), linkInfoContent, 'utf-8')
          }
          results.duplicatesConverted++
          console.log(`>   ${dryRun ? '[DRY-RUN] Would convert' : 'Converted'} duplicate: ${path.basename(dup.absPath)} (${path.basename(dup.dir)}) → hardlink to ${path.basename(original.absPath)} (${path.basename(original.dir)})`)
        } catch (e) {
          results.errors.push({ file: dup.absPath, error: e.message })
        }
      }
    }
  }

  return results
}

// Async handler: route ignores the return value; the try/catch covers the
// whole body, so the returned promise can never reject unhandled.
async function serveVerifyLinks(req, res) {
  if (!acquireMaintenanceLock(res)) return
  try {
    const url = new URL(req.url, 'http://localhost')
    const dryRun = url.searchParams.get('dryRun') === '1'
    const folderParam = url.searchParams.get('folder')
    const folderFilter = folderParam !== null ? parseInt(folderParam) : null
    const result = await verifyHardlinks(dryRun, false, folderFilter)
    if (dryRun) result.dryRun = true
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(result))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'error', error: e.message }))
  } finally {
    releaseMaintenanceLock()
  }
}

// --- Cleanup wrongly-created axis-script variant folders ---
// When axis scripts (e.g. .twist.funscript) get their own subfolder by mistake,
// move them back to the parent and remove the empty folder.
async function cleanupAxisScriptFolders(dryRun, folderFilter) {
  let cleanedUp = 0
  for (let fi = 0; fi < MEDIA_DIRS.length; fi++) {
    if (folderFilter !== null && fi !== folderFilter) continue
    const baseDir = MEDIA_DIRS[fi]
    if (!fs.existsSync(baseDir)) continue
    // Collect all files, then derive unique directory entries
    const allFiles = await collectAllFilesAsync(baseDir)
    const dirSet = new Map()  // absPath → {dir, name, absPath}
    for (const f of allFiles) {
      const d = path.dirname(f)
      if (d === baseDir || dirSet.has(d)) continue
      dirSet.set(d, { dir: path.dirname(d), name: path.basename(d), absPath: d })
    }
    const allDirs = Array.from(dirSet.values())

    let dirCount = 0
    for (const folder of allDirs) {
      if (++dirCount % 25 === 0) await yieldToEventLoop()
      let files
      try { files = fs.readdirSync(folder.absPath) } catch (e) { continue }
      const scripts = files.filter(f => f.toLowerCase().endsWith('.funscript'))
      const videoFiles = files.filter(f => VIDEO_EXTS.has(path.extname(f).toLowerCase()))
      if (scripts.length === 0 || videoFiles.length === 0) continue
      const allAxis = scripts.every(s => isAxisScript(s))
      if (!allAxis) continue
      const folderLower = folder.name.toLowerCase()
      const videoMatchesFolder = videoFiles.some(v => v.replace(/\.[^.]+$/, '').toLowerCase() === folderLower)
      if (!videoMatchesFolder) continue
      let siblings
      try { siblings = fs.readdirSync(folder.dir, { withFileTypes: true }) } catch (e) { continue }
      const siblingDirs = siblings.filter(e => e.isDirectory() && e.name !== folder.name)
      const hasSiblingMatch = siblingDirs.some(e => {
        const sLower = e.name.toLowerCase()
        return sLower.startsWith(folderLower + ' ') || sLower.startsWith(folderLower + '_') || sLower.startsWith(folderLower + '-')
      })
      if (!hasSiblingMatch) continue
      console.log(`>   Cleanup: ${folder.name}/ (${scripts.length} axis scripts wrongly given variant folder)`)
      try {
        for (const s of scripts) {
          const src = path.join(folder.absPath, s)
          const dst = path.join(folder.dir, s)
          if (!fs.existsSync(dst)) safeRename(src, dst, dryRun)
          else moveToTrash(src, dryRun)
        }
        for (const v of videoFiles) {
          const vPath = path.join(folder.absPath, v)
          if (fs.existsSync(vPath)) moveToTrash(vPath, dryRun)
        }
        // Remove folder if empty
        if (!dryRun) {
          const remaining = fs.readdirSync(folder.absPath)
          if (remaining.length === 0) fs.rmdirSync(folder.absPath)
        }
        cleanedUp++
        // Also remove the phantom DB entry for this folder
        try {
          const db2 = openDb()
          const relFolder = path.relative(baseDir, folder.absPath).replace(/\\/g, '/')
          const encodedFolder = encodeURIComponent(relFolder).replace(/%2F/g, '/')
          const likePattern = '%/media/' + fi + '/' + encodedFolder + '/%'
          const result = safeDbRun(db2, "DELETE FROM videos WHERE videoLinks LIKE ?", [likePattern], dryRun)
          if (result.changes > 0) console.log(`>     Removed ${result.changes} phantom DB entry(s)`)
          db2.close()
        } catch (e) { console.log(`>     DB cleanup warning: ${e.message}`) }
      } catch (e) {
        console.log(`>     Cleanup error: ${e.message}`)
      }
    }
  }
  return cleanedUp
}

// Async handler: route ignores the return value; the try/catch covers the
// whole body, so the returned promise can never reject unhandled.
async function serveOrganizeAll(req, res) {
  if (!acquireMaintenanceLock(res)) return
  try {
    const url = new URL(req.url, 'http://localhost')
    const dryRun = url.searchParams.get('dryRun') === '1'
    const convertDuplicates = url.searchParams.get('convertDuplicates') === '1'
    const folderParam = url.searchParams.get('folder')
    const folderFilter = folderParam !== null ? parseInt(folderParam) : null

    if (dryRun) console.log('> [DRY-RUN MODE] No files will be modified')
    if (folderFilter !== null) console.log(`> Target folder: [${folderFilter}] ${MEDIA_DIRS[folderFilter] || '(invalid)'}`)

    const db = openDb(true)
    const allRows = db.prepare('SELECT id, videoLinks FROM videos').all()
    db.close()

    // Filter rows by folder if specified
    const rows = folderFilter !== null
      ? allRows.filter(r => {
          try {
            const links = JSON.parse(r.videoLinks || '{}')
            const vUrl = links.Local || links[Object.keys(links)[0]] || ''
            const m = vUrl.match(/^\/media\/(\d+)\//)
            return m ? parseInt(m[1]) === folderFilter : folderFilter === 0
          } catch (e) { return false }
        })
      : allRows

    // Phase 1: Organize videos (move video + exact scripts + axis scripts into subfolder)
    console.log(`> Phase 1: Organizing ${rows.length} videos...`)
    let organized = 0, skipped = 0, errors = []
    const skipReasons = {}
    for (const row of rows) {
      // Each row does DB + several fs calls — yield so requests keep flowing
      await yieldToEventLoop()
      try {
        const result = organizeVideoFiles(row.id, dryRun)
        if (result.status === 'ok') {
          organized++
          console.log(`>   OK: ${result.filesMoved.length} files → ${path.basename(result.folder)}/`)
        } else if (result.status === 'skipped') {
          skipped++
          const r = result.reason || 'unknown'
          skipReasons[r] = (skipReasons[r] || 0) + 1
        } else if (result.status === 'error') {
          errors.push({ id: row.id, error: result.error })
        }
      } catch (e) {
        errors.push({ id: row.id, error: e.message })
      }
    }
    console.log(`> Phase 1 done: ${organized} organized, ${skipped} skipped, ${errors.length} errors`)
    if (Object.keys(skipReasons).length > 0) console.log(`>   Skip reasons:`, JSON.stringify(skipReasons))

    // Phase 1.5: Cleanup wrongly-created axis-script variant folders
    console.log(`> Phase 1.5: Cleaning up mis-classified axis-script folders...`)
    const cleanedUp = await cleanupAxisScriptFolders(dryRun, folderFilter)
    console.log(`> Phase 1.5 done: ${cleanedUp} wrongly-created folders cleaned up`)

    // Phase 2: Organize variant scripts (hardlink video for each orphan variant)
    console.log(`> Phase 2: Organizing variant scripts...`)
    const variantResult = await organizeVariantScripts(dryRun, folderFilter)
    console.log(`> Phase 2 done: ${variantResult.variants} variants, ${variantResult.videosLinked} linked, ${variantResult.videosCopied} copied, ${variantResult.videosConverted} converted, ${variantResult.skipped} skipped`)

    // Phase 3: Verify hardlinks
    console.log('> Phase 3: Verifying hardlinks...')
    const linkResult = await verifyHardlinks(dryRun, convertDuplicates, folderFilter)
    console.log(`> Phase 3 done: ${linkResult.linksVerified} verified, ${linkResult.linksRepaired} repaired, ${linkResult.duplicatesConverted || 0} duplicates converted`)

    const response = {
      status: 'done', organized, skipped, skipReasons, cleanedUp,
      variants: variantResult.variants,
      videosLinked: variantResult.videosLinked,
      videosCopied: variantResult.videosCopied,
      videosConverted: variantResult.videosConverted,
      variantsSkipped: variantResult.skipped,
      linksVerified: linkResult.linksVerified,
      linksRepaired: linkResult.linksRepaired,
      linkErrors: linkResult.errors.length,
      errors: errors.concat(variantResult.errors).slice(0, 20)
    }
    if (convertDuplicates) {
      response.duplicatesFound = linkResult.duplicatesFound || 0
      response.duplicatesConverted = linkResult.duplicatesConverted || 0
    }
    if (dryRun) response.dryRun = true

    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(response))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'error', error: e.message }))
  } finally {
    releaseMaintenanceLock()
  }
}

// --- Fix DB collisions: detect videos where funscript paths point to unrelated directories ---
function serveFixCollisions(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost')
    const dryRun = url.searchParams.get('dryRun') === '1'

    const db = openDb()
    const rows = db.prepare('SELECT id, threadName, videoLinks, funscriptLinks FROM videos').all()

    const collisions = []
    for (const row of rows) {
      let videoLinks = {}, funscriptLinks = {}
      try { videoLinks = JSON.parse(row.videoLinks || '{}') } catch (e) {}
      try { funscriptLinks = JSON.parse(row.funscriptLinks || '{}') } catch (e) {}

      const videoUrl = videoLinks.Local || videoLinks[Object.keys(videoLinks)[0]]
      const fsUrl = funscriptLinks.Default || funscriptLinks[Object.keys(funscriptLinks)[0]]
      if (!videoUrl || !fsUrl) continue

      // Extract top-level directory (first 2 segments after /media/<idx>/)
      function getTopDir(urlStr) {
        const m = urlStr.match(/^\/media\/\d+\/([^/]+(?:\/[^/]+)?)/)
        return m ? decodeURIComponent(m[1]).toLowerCase() : null
      }

      const videoTop = getTopDir(videoUrl)
      const fsTop = getTopDir(fsUrl)
      if (!videoTop || !fsTop) continue
      if (videoTop === fsTop) continue

      // Different top-level directories — collision
      collisions.push({
        id: row.id,
        threadName: row.threadName,
        videoPath: videoUrl,
        funscriptPath: fsUrl,
        videoTop,
        fsTop
      })

      if (!dryRun) {
        db.prepare("UPDATE videos SET funscriptLinks = '{}' WHERE id = ?").run(row.id)
      }
    }

    db.close()

    const result = {
      status: 'done',
      collisionsFound: collisions.length,
      collisions: collisions.slice(0, 50)
    }
    if (dryRun) result.dryRun = true

    console.log(`> Fix collisions: found ${collisions.length} collision(s)${dryRun ? ' (dry-run)' : ', cleared funscriptLinks'}`)

    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(result))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'error', error: e.message }))
  }
}

// --- HTML response injection (inject.js into Next.js pages) ---
// queue-builder.js first: `defer` preserves document order, so inject.js can
// rely on window.EroDeckQueueBuilder (shared with the player/remote path).
const INJECT_TAG = '<script src="/player/queue-builder.js" defer></script>\n<script src="/player/inject.js" defer></script>'

function shouldInjectScript(pathname) {
  // Only inject into HTML page navigations, not assets/API
  if (pathname.startsWith('/_next/')) return false
  if (pathname.startsWith('/api/')) return false
  if (pathname.startsWith('/media/')) return false
  if (pathname.startsWith('/player')) return false
  if (pathname.startsWith('/thumbnails/')) return false
  if (pathname.startsWith('/favicon')) return false
  if (pathname.startsWith('/svg/')) return false
  if (pathname.startsWith('/placeholders/')) return false
  return true
}

function forwardWithInjection(req, res, listener) {
  // Strip encoding so we get uncompressed HTML we can modify
  delete req.headers['accept-encoding']

  const _writeHead = res.writeHead
  const _write = res.write
  const _end = res.end
  let statusCode = 200
  let statusMessage
  let chunks = []

  res.writeHead = function(code, msgOrHeaders, headers) {
    statusCode = code
    if (typeof msgOrHeaders === 'string') {
      statusMessage = msgOrHeaders
      if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
      }
    } else if (msgOrHeaders && typeof msgOrHeaders === 'object') {
      for (const [k, v] of Object.entries(msgOrHeaders)) res.setHeader(k, v)
    }
    return res
  }

  res.write = function(chunk) {
    if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }

  res.end = function(chunk) {
    if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))

    const ct = String(res.getHeader('content-type') || '')
    let body = Buffer.concat(chunks)

    if (ct.includes('text/html') && body.length > 0) {
      let html = body.toString('utf-8')
      if (html.includes('</head>')) {
        html = html.replace('</head>', INJECT_TAG + '\n</head>')
        body = Buffer.from(html, 'utf-8')
      }
    }

    res.removeHeader('content-encoding')
    res.removeHeader('transfer-encoding')
    res.setHeader('content-length', body.length)
    _writeHead.call(res, statusCode, statusMessage)
    _end.call(res, body)
  }

  listener(req, res)
}

// Monkey-patch http.createServer to inject middleware
// This is necessary because Next.js standalone mode creates its own HTTP server internally
const origCreateServer = http.createServer.bind(http)
http.createServer = function(listener) {
  const server = origCreateServer(function(req, res) {
    const pathname = getPathname(req.url)
    // CORS preflight for API routes
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      })
      res.end()
      return
    }
    if (pathname.startsWith('/media/')) {
      serveMediaFile(req, res)
    } else if (pathname === '/player' || pathname.startsWith('/player/')) {
      servePlayerFile(req, res)
    } else if (pathname.startsWith('/thumbnails/')) {
      serveThumbnailFile(req, res)
    } else if (pathname === '/api/thumbnails/generate') {
      serveThumbnailGenerate(req, res)
    } else if (pathname === '/api/videos/list') {
      serveVideoList(req, res)
    } else if (pathname === '/api/library/facets' && req.method === 'GET') {
      serveLibraryFacets(req, res)
    } else if (pathname === '/api/videos/unmatched') {
      serveUnmatchedVideos(req, res)
    } else if (pathname === '/api/videos/fuzzy-matches') {
      serveFuzzyMatches(req, res)
    } else if (pathname === '/api/videos/apply-fuzzy-match' && req.method === 'POST') {
      serveApplyFuzzyMatch(req, res)
    } else if (pathname === '/api/settings' && req.method === 'GET') {
      const settings = loadSettings()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify(settings))
    } else if (pathname === '/api/settings' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        try {
          const incoming = JSON.parse(body)
          const current = loadSettings()
          const merged = { ...current, ...incoming }
          saveSettings(merged)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
          res.end(JSON.stringify(merged))
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
    } else if (pathname === '/api/remote/network' && req.method === 'GET') {
      serveRemoteNetworkInfo(req, res)
    } else if (pathname === '/api/remote/players' && req.method === 'GET') {
      serveRemotePlayers(req, res)
    } else if (pathname === '/api/remote/screens' && req.method === 'GET') {
      serveRemoteScreens(req, res)
    } else if (pathname === '/api/remote/launch-player' && req.method === 'POST') {
      serveRemoteLaunchPlayer(req, res)
    } else if (pathname === '/api/remote/close-player' && req.method === 'POST') {
      serveRemoteClosePlayer(req, res)
    } else if (pathname === '/api/folders' && req.method === 'GET') {
      serveFolderList(req, res)
    } else if (pathname === '/api/folders' && req.method === 'POST') {
      serveFolderAdd(req, res)
    } else if (pathname === '/api/folders' && req.method === 'DELETE') {
      serveFolderRemove(req, res)
    } else if (pathname === '/api/folders/scan' && req.method === 'POST') {
      serveFolderScan(req, res)
    } else if (pathname === '/api/videos/organize-all' && req.method === 'POST') {
      serveOrganizeAll(req, res)
    } else if (pathname === '/api/videos/verify-links' && req.method === 'POST') {
      serveVerifyLinks(req, res)
    } else if (pathname === '/api/videos/fix-collisions' && req.method === 'POST') {
      serveFixCollisions(req, res)
    } else if (pathname.match(/^\/api\/videos\/([^/]+)\/organize$/) && req.method === 'POST') {
      var orgVideoId = decodeURIComponent(pathname.match(/^\/api\/videos\/([^/]+)\/organize$/)[1])
      serveOrganizeVideo(req, res, orgVideoId)
    } else if (pathname === '/api/videos' && req.method === 'GET') {
      serveVideosPage(req, res)
    } else if (pathname.match(/^\/api\/videos\/([^/]+)\/favorite$/) && req.method === 'POST') {
      const videoId = decodeURIComponent(pathname.match(/^\/api\/videos\/([^/]+)\/favorite$/)[1])
      serveToggleFavorite(req, res, videoId)
    } else if (pathname.match(/^\/api\/videos\/([^/]+)\/reveal$/) && req.method === 'POST') {
      const videoId = decodeURIComponent(pathname.match(/^\/api\/videos\/([^/]+)\/reveal$/)[1])
      serveRevealVideo(req, res, videoId)
    } else if (pathname.match(/^\/api\/videos\/([^/]+)\/detail$/)) {
      const videoId = decodeURIComponent(pathname.match(/^\/api\/videos\/([^/]+)\/detail$/)[1])
      serveVideoDetail(req, res, videoId)
    } else if (listener) {
      if (shouldInjectScript(pathname)) {
        forwardWithInjection(req, res, listener)
      } else {
        listener(req, res)
      }
    }
  })
  setupRemoteWebSocketServer(server)
  return server
}

// --- Backfill duration for existing videos that have duration=0 ---
async function backfillDurations() {
  try {
    const db = openDb()
    const rows = db.prepare("SELECT id, funscriptLinks FROM videos WHERE (duration IS NULL OR duration = 0) AND funscriptLinks != '{}' AND funscriptLinks != '' AND funscriptLinks IS NOT NULL").all()
    if (rows.length === 0) { db.close(); return { updated: 0 } }
    console.log(`> Backfilling duration for ${rows.length} videos...`)
    const updateStmt = db.prepare('UPDATE videos SET duration = ? WHERE id = ?')
    let updated = 0
    let rowCount = 0
    for (const row of rows) {
      if (++rowCount % 25 === 0) await yieldToEventLoop()
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        const scriptUrl = fLinks.Default || fLinks[Object.keys(fLinks)[0]]
        if (!scriptUrl) continue
        const scriptMatch = scriptUrl.match(/^\/media\/(\d+)\/(.+)$/)
        if (!scriptMatch) continue
        const sFolderIdx = parseInt(scriptMatch[1])
        if (!MEDIA_DIRS[sFolderIdx]) continue
        const sRelPath = decodeURIComponent(scriptMatch[2])
        const sAbsPath = path.join(MEDIA_DIRS[sFolderIdx], sRelPath)
        const fsContent = JSON.parse(await fs.promises.readFile(sAbsPath, 'utf-8'))
        if (fsContent.actions && fsContent.actions.length > 1) {
          const dur = fsContent.actions[fsContent.actions.length - 1].at || 0
          if (dur > 0) {
            updateStmt.run(dur, row.id)
            updated++
          }
        }
      } catch (e) { /* skip unreadable scripts */ }
    }
    db.close()
    console.log(`> Backfill complete: ${updated} durations updated`)
    return { updated }
  } catch (e) {
    console.error('> Backfill duration error:', e.message)
    return { error: e.message }
  }
}

// --- Backfill axisCount for existing videos ---
async function backfillAxisCounts() {
  try {
    const db = openDb()
    // Only rows still missing axisCount — scan/import and link updates already
    // write it, so a full re-read of every funscript on startup is wasted IO
    const rows = db.prepare("SELECT id, funscriptLinks, axisCount FROM videos WHERE funscriptLinks != '{}' AND funscriptLinks != '' AND funscriptLinks IS NOT NULL AND (axisCount IS NULL OR axisCount = 0)").all()
    if (rows.length === 0) { db.close(); return { updated: 0 } }
    console.log(`> Backfilling axisCount for ${rows.length} videos...`)
    const updateStmt = db.prepare('UPDATE videos SET axisCount = ? WHERE id = ?')
    let updated = 0
    let rowCount = 0
    for (const row of rows) {
      if (++rowCount % 25 === 0) await yieldToEventLoop()
      try {
        const fLinks = JSON.parse(row.funscriptLinks || '{}')
        if (Object.keys(fLinks).length === 0) continue
        const scriptUrl = fLinks.Default || fLinks[Object.keys(fLinks)[0]]
        if (!scriptUrl) { updateStmt.run(Object.keys(fLinks).length, row.id); updated++; continue }
        const scriptMatch = scriptUrl.match(/^\/media\/(\d+)\/(.+)$/)
        if (!scriptMatch) { updateStmt.run(Object.keys(fLinks).length, row.id); updated++; continue }
        const sFolderIdx = parseInt(scriptMatch[1])
        if (!MEDIA_DIRS[sFolderIdx]) { updateStmt.run(Object.keys(fLinks).length, row.id); updated++; continue }
        const sRelPath = decodeURIComponent(scriptMatch[2])
        const sAbsPath = path.join(MEDIA_DIRS[sFolderIdx], sRelPath)
        let fsContent = null
        try { fsContent = JSON.parse(await fs.promises.readFile(sAbsPath, 'utf-8')) } catch(e) {}
        const count = computeAxisCount(fLinks, fsContent)
        if (count > 0 && count !== (row.axisCount || 0)) { updateStmt.run(count, row.id); updated++ }
      } catch (e) { /* skip */ }
    }
    db.close()
    console.log(`> Backfill complete: ${updated} axisCount values updated`)
    return { updated }
  } catch (e) {
    console.error('> Backfill axisCount error:', e.message)
    return { error: e.message }
  }
}

// --- Fix video names truncated by original EroDeck import ---
// The original app strips [Author] and author- prefixes, leaving truncated threadNames.
// This restores threadName to the full video filename.
async function fixVideoNames() {
  try {
    const db = openDb()
    const rows = db.prepare('SELECT id, threadURL, threadName, videoLinks FROM videos').all()
    const updateStmt = db.prepare('UPDATE videos SET threadName = ? WHERE id = ?')
    let fixed = 0
    let rowCount = 0
    for (const row of rows) {
      if (++rowCount % 50 === 0) await yieldToEventLoop()
      if (row.threadURL === 'local://variant') continue // named after its script, not the shared video
      let vl = {}
      try { vl = JSON.parse(row.videoLinks || '{}') } catch (e) { continue }
      const url = vl.Local || vl[Object.keys(vl)[0]]
      if (!url || !url.startsWith('/media/')) continue
      const decoded = decodeURIComponent(url)
      const fullBasename = path.basename(decoded).replace(/\.[^.]+$/, '')
      if (fullBasename && fullBasename !== row.threadName) {
        updateStmt.run(fullBasename, row.id)
        fixed++
      }
    }
    db.close()
    if (fixed > 0) console.log(`> Fixed ${fixed} truncated video name(s)`)
  } catch (e) {
    console.error('> fixVideoNames error:', e.message)
  }
}

// --- Update funscript links for existing videos (missing or incomplete) ---
async function updateMissingFunscriptLinks() {
  try {
    const db = openDb()
    // Check ALL videos with local media paths — some may have partial axis links
    const rows = db.prepare("SELECT id, threadURL, videoLinks, funscriptLinks, duration FROM videos").all()
    if (rows.length === 0) { db.close(); return { updated: 0 } }

    // Build per-folder script maps (reuse same logic as scan)
    const folderScriptMaps = {}
    for (let fi = 0; fi < MEDIA_DIRS.length; fi++) {
      const folder = MEDIA_DIRS[fi]
      if (!fs.existsSync(folder)) continue
      const allFiles = await collectAllFilesAsync(folder)
      const sMap = {}
      for (const fp of allFiles) {
        if (path.extname(fp).toLowerCase() !== '.funscript') continue
        const basename = path.basename(fp)
          .replace(AXIS_SUFFIX_RE, axisSuffixReplacer)
          .replace(/\.funscript$/i, '')
          .trim()
          .toLowerCase()
        if (!sMap[basename]) sMap[basename] = []
        sMap[basename].push(fp)
      }
      folderScriptMaps[fi] = { folder, sMap }
    }

    const updateStmt = db.prepare('UPDATE videos SET funscriptLinks = ?, duration = ?, axisCount = ? WHERE id = ?')
    let updated = 0

    let rowCount = 0
    for (const row of rows) {
      if (++rowCount % 25 === 0) await yieldToEventLoop()
      // Variant rows point at another work's video; their scripts are keyed
      // by the variant name, so the exact-basename rebuild below must not
      // overwrite them with the parent's scripts.
      if (row.threadURL === 'local://variant') continue
      let videoLinks = {}
      try { videoLinks = JSON.parse(row.videoLinks || '{}') } catch(e) { continue }

      // Find the local media URL to determine folder and basename
      let videoMediaUrl = videoLinks.Local || videoLinks[Object.keys(videoLinks)[0]]
      if (!videoMediaUrl || !videoMediaUrl.startsWith('/media/')) continue

      const urlMatch = videoMediaUrl.match(/^\/media\/(\d+)\/(.+)$/)
      if (!urlMatch) continue
      const folderIdx = parseInt(urlMatch[1])
      const relPath = decodeURIComponent(urlMatch[2])
      const videoBasename = path.basename(relPath).replace(/\.[^.]+$/, '').trim().toLowerCase()

      const fData = folderScriptMaps[folderIdx]
      if (!fData) continue

      const allMatchedScripts = fData.sMap[videoBasename] || []
      if (allMatchedScripts.length === 0) continue

      // Prefer scripts in the same directory as the video
      const videoDir = path.dirname(path.join(fData.folder, relPath))
      const sameDirScripts = allMatchedScripts.filter(sp => path.dirname(sp) === videoDir)
      const matchedScripts = sameDirScripts.length > 0 ? sameDirScripts : allMatchedScripts

      // Build funscriptLinks from filesystem
      const newLinks = buildFunscriptLinks(fData.folder, folderIdx, matchedScripts)

      // Compare with existing links — update if keys OR values differ
      let existingLinks = {}
      try { existingLinks = JSON.parse(row.funscriptLinks || '{}') } catch(e) {}
      const existingSorted = JSON.stringify(existingLinks, Object.keys(existingLinks).sort())
      const newSorted = JSON.stringify(newLinks, Object.keys(newLinks).sort())
      if (existingSorted === newSorted) continue // No change needed

      // Extract duration and axis count
      let duration = row.duration || 0
      let axisCount = Object.keys(newLinks).length
      const durationScript = newLinks.Default || newLinks[Object.keys(newLinks)[0]]
      if (durationScript) {
        try {
          const sm = durationScript.match(/^\/media\/(\d+)\/(.+)$/)
          if (sm) {
            const sAbsPath = path.join(MEDIA_DIRS[parseInt(sm[1])], decodeURIComponent(sm[2]))
            const fsContent = JSON.parse(await fs.promises.readFile(sAbsPath, 'utf-8'))
            if (fsContent.actions && fsContent.actions.length > 1) {
              if (!duration) duration = fsContent.actions[fsContent.actions.length - 1].at || 0
            }
            axisCount = computeAxisCount(newLinks, fsContent)
          }
        } catch(e) {}
      }

      updateStmt.run(JSON.stringify(newLinks), duration, axisCount, row.id)
      updated++
    }

    db.close()
    if (updated > 0) console.log(`> Updated funscript links for ${updated} videos`)
    return { updated }
  } catch (e) {
    console.error('> Update funscript links error:', e.message)
    return { error: e.message }
  }
}


// --- Library metadata: funlib.json sidecars + derived author / tags ---
// Contract: docs/library-layout.md. FunPairDL writes `funlib.json` into a
// work folder; we read it on every scan and fill the forum-ish columns the
// original UI already filters on (threadOPName, threadTags, threadCategory,
// threadPostDate) plus sourceURL. Without a sidecar the author comes from the
// "(Author) Title" prefix and a small fixed set of auto tags is derived.
const AUTO_TAGS_FIXED = ['multi-axis', 'single-axis', 'script-only', 'variant']
const AUTO_TAG_VARIANT_PREFIX = 'variant:'
const SIDECAR_NAME = 'funlib.json'

function readSidecar(dir) {
  // The work folder's funlib.json, or the parent's when `dir` is an .alt*
  // subfolder that has none of its own.
  const candidates = [path.join(dir, SIDECAR_NAME)]
  if (/\.alt\d*$/i.test(path.basename(dir))) candidates.push(path.join(path.dirname(dir), SIDECAR_NAME))
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue
      const data = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (data && typeof data === 'object') {
        if (data.version && data.version !== 1) console.log(`> Sidecar ${p}: version ${data.version} read as v1`)
        return data
      }
    } catch (e) {
      console.warn(`> Sidecar ${p}: ${e.message}`)
    }
  }
  return null
}

const AUTHOR_PREFIX_STOPLIST = /^(multi-?axis|single-?axis|unknown|hmv|pmv|cock ?hero|fap ?hero|vr|sbs|[0-9]+p|[0-9]+fps|[0-9]+k|request(ed)?|hq script|soft|hard|filler|loop|remake|remastered|uncensored|censored|no ?video|script ?only)$/i

// "(Author) Title" / "[Author] Title" → "Author". A leading pack code such
// as "(CS-FREE-0118)(Crisisbeat)Title" is skipped when another group follows.
function authorFromName(name) {
  let rest = String(name || '')
  for (let i = 0; i < 3; i++) {
    const m = rest.match(/^\s*[\(\[]([^\)\]]{1,60})[\)\]]\s*(\S)/)
    if (!m) return ''
    const group = m[1].trim()
    const nextIsGroup = m[2] === '(' || m[2] === '['
    if (nextIsGroup && /^[A-Z0-9][A-Z0-9_-]*$/.test(group) && /\d/.test(group)) { rest = rest.slice(m[0].length - 1); continue }
    // Descriptive prefixes that are not authors: "(Multi-axis) Title", "(Unknown) Title"
    if (AUTHOR_PREFIX_STOPLIST.test(group)) { if (nextIsGroup) { rest = rest.slice(m[0].length - 1); continue } return '' }
    return group
  }
  return ''
}

// "Title (Soft)" → "soft"; "Title (Handy 2 Pro)" → "handy-2-pro"
function variantLabelFromName(name) {
  const m = String(name || '').match(/[\(\[]([^\(\)\[\]]{1,40})[\)\]]\s*$/)
  if (!m) return ''
  return m[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function normalizeTag(t) {
  return String(t || '').trim().toLowerCase().replace(/\s+/g, '-')
}

// Folder on disk that a row's media lives in (from the first video URL, else
// the first funscript URL). Returns { dir, folderIdx } or null.
function rowMediaDir(row) {
  for (const col of ['videoLinks', 'funscriptLinks']) {
    let links = {}
    try { links = JSON.parse(row[col] || '{}') } catch (e) {}
    for (const url of Object.values(links)) {
      if (typeof url !== 'string') continue
      const m = url.match(/^\/media\/(\d+)\/(.+)$/)
      if (!m) continue
      const folderIdx = parseInt(m[1])
      if (!MEDIA_DIRS[folderIdx]) continue
      try { return { dir: path.dirname(path.join(MEDIA_DIRS[folderIdx], decodeURIComponent(m[2]))), folderIdx } } catch (e) { return null }
    }
  }
  return null
}

// Compute the metadata columns for one row. Returns the new values (only the
// columns that differ from the row) or null when nothing changes.
function computeRowMetadata(row, sidecar) {
  const sc = sidecar || {}
  const hasVideo = row.videoLinks && row.videoLinks !== '{}' && row.videoLinks !== ''
  const isVariant = row.threadURL === 'local://variant' || /\.alt\d*$/i.test(row.threadName || '')

  // Author
  // Sidecar wins; otherwise the value is always re-derived from the name so a
  // rule fix (e.g. the stoplist) also corrects rows derived by an older rule.
  let author = typeof sc.author === 'string' ? sc.author.trim() : ''
  if (!author) author = authorFromName(row.threadName) || 'Local Scan'

  // Tags: keep the user's own tags, refresh sidecar + auto tags
  let existing = []
  try { existing = JSON.parse(row.threadTags || '[]') } catch (e) {}
  if (!Array.isArray(existing)) existing = []
  const isAuto = t => AUTO_TAGS_FIXED.includes(t) || t.startsWith(AUTO_TAG_VARIANT_PREFIX)
  const keep = existing.map(normalizeTag).filter(t => t && !isAuto(t))
  const fromSidecar = Array.isArray(sc.tags) ? sc.tags.map(normalizeTag).filter(Boolean) : []
  const auto = []
  auto.push((row.axisCount || 0) > 1 ? 'multi-axis' : 'single-axis')
  if (!hasVideo) auto.push('script-only')
  let variantLabel = sc.variant && typeof sc.variant.label === 'string' ? normalizeTag(sc.variant.label).replace(/[^a-z0-9-]+/g, '-') : ''
  if (row.threadURL === 'local://variant' && !variantLabel) variantLabel = variantLabelFromName(row.threadName)
  if (isVariant || (sc.variant && sc.variant.kind)) auto.push('variant')
  if (variantLabel) auto.push(AUTO_TAG_VARIANT_PREFIX + variantLabel)
  const tags = Array.from(new Set([...keep, ...fromSidecar, ...auto]))

  // Category / source / dates
  let category = row.threadCategory || 0
  if (sc.category && Number.isInteger(sc.category.id)) category = sc.category.id
  else if (Number.isInteger(sc.category)) category = sc.category
  let sourceURL = row.sourceURL || ''
  if (sc.source && typeof sc.source.url === 'string' && sc.source.url.trim()) sourceURL = sc.source.url.trim()
  let threadID = row.threadID
  if (sc.source && Number.isInteger(sc.source.topic_id) && sc.source.topic_id > 0) threadID = sc.source.topic_id
  let postDate = row.threadPostDate
  if (typeof sc.posted_at === 'string' && !isNaN(Date.parse(sc.posted_at))) postDate = new Date(sc.posted_at).toISOString()

  const next = { threadOPName: author, threadTags: JSON.stringify(tags), threadCategory: category, sourceURL, threadID, threadPostDate: postDate }
  const changed = {}
  for (const [k, v] of Object.entries(next)) if (row[k] !== v) changed[k] = v
  return Object.keys(changed).length ? changed : null
}

async function applyLibraryMetadata() {
  try {
    const db = openDb()
    const rows = db.prepare("SELECT id, threadURL, threadID, threadName, threadTags, threadPostDate, threadCategory, threadOPName, videoLinks, funscriptLinks, axisCount, sourceURL FROM videos WHERE threadURL LIKE 'local://%'").all()
    const sidecarCache = new Map()
    const stmtCache = new Map()
    let updated = 0, withSidecar = 0, rowCount = 0
    const tx = db.transaction(batch => {
      for (const { id, changed } of batch) {
        const keys = Object.keys(changed).sort()
        const sig = keys.join(',')
        if (!stmtCache.has(sig)) stmtCache.set(sig, db.prepare('UPDATE videos SET ' + keys.map(k => k + ' = ?').join(', ') + ', updatedAt = ? WHERE id = ?'))
        stmtCache.get(sig).run(...keys.map(k => changed[k]), new Date().toISOString(), id)
      }
    })
    let batch = []
    for (const row of rows) {
      if (++rowCount % 50 === 0) await yieldToEventLoop()
      const loc = rowMediaDir(row)
      let sidecar = null
      if (loc) {
        if (!sidecarCache.has(loc.dir)) sidecarCache.set(loc.dir, readSidecar(loc.dir))
        sidecar = sidecarCache.get(loc.dir)
      }
      if (sidecar) withSidecar++
      const changed = computeRowMetadata(row, sidecar)
      if (changed) batch.push({ id: row.id, changed })
      if (batch.length >= 200) { tx(batch); updated += batch.length; batch = [] }
    }
    if (batch.length) { tx(batch); updated += batch.length }
    db.close()
    if (updated > 0 || withSidecar > 0) console.log(`> Library metadata: ${updated} row(s) updated, ${withSidecar} with funlib.json`)
    return { updated, withSidecar }
  } catch (e) {
    console.error('> Library metadata error:', e.message)
    return { error: e.message }
  }
}

// --- Start Next.js with original startServer ---
require('next')
const { startServer } = require('next/dist/server/lib/start-server')

const PORT_CANDIDATES = Array.from(new Set([
  requestedPort,
  3345,
  3388,
  3900,
  4300,
  5200,
]))

function shouldRetryPort(err) {
  return !!(err && (err.code === 'EACCES' || err.code === 'EADDRINUSE'))
}

function probePortAvailability(port) {
  return new Promise((resolve) => {
    const tester = net.createServer()
    tester.unref()
    tester.once('error', (err) => {
      resolve({ available: false, err })
    })
    tester.once('listening', () => {
      tester.close(() => resolve({ available: true }))
    })
    tester.listen(port, hostname)
  })
}

async function findAvailablePort(startIndex) {
  for (let i = startIndex; i < PORT_CANDIDATES.length; i++) {
    const port = PORT_CANDIDATES[i]
    const result = await probePortAvailability(port)
    if (result.available) return port
    if (shouldRetryPort(result.err) && i < PORT_CANDIDATES.length - 1) {
      console.warn(`> Port ${port} unavailable (${result.err.code}); probing ${PORT_CANDIDATES[i + 1]}...`)
      continue
    }
    if (result.err) throw result.err
  }
  throw new Error('No available ports found')
}

function handleServerReady() {
  console.log(`> FunLib ready on http://localhost:${currentPort}`)
  console.log(`> Serving media from ${MEDIA_DIRS.length} folder(s):`, MEDIA_DIRS)

  // Test guards (default behaviour unchanged): ERODECK_NO_TRAY=1 skips the
  // tray, browser auto-open and console hiding; ERODECK_NO_MAINTENANCE=1 skips
  // the startup scan chain, which would otherwise mutate the media tree / DB
  // underneath a test run.
  if (process.env.ERODECK_NO_TRAY === '1') {
    console.log('> ERODECK_NO_TRAY=1: system tray / auto-open disabled')
  } else {
    startSystemTray()
  }
  if (process.env.ERODECK_NO_MAINTENANCE === '1') {
    console.log('> ERODECK_NO_MAINTENANCE=1: startup maintenance skipped')
  } else {
    scheduleStartupMaintenance()
  }
}

function startSystemTray() {
  // --- System Tray ---
  const settings = loadSettings()
  const ICO_ICON_PATH = path.join(__dirname, 'assets', 'erodeck.ico')
  const PNG_ICON_PATH = path.join(__dirname, 'public', 'favicon', 'eroDeckFavicon_512_Dark.png')
  let trayIconB64 = ''
  try {
    const iconPath = fs.existsSync(ICO_ICON_PATH) ? ICO_ICON_PATH : PNG_ICON_PATH
    trayIconB64 = fs.readFileSync(iconPath).toString('base64')
  } catch (e) { console.error('> Tray icon not found') }

  const menuItems = [
    { title: '開啟瀏覽器 (Open Browser)', tooltip: 'Open in browser', enabled: true },
    { title: '自動開啟瀏覽器 (Auto Open Browser)', tooltip: 'Toggle auto open', checked: !!settings.autoOpenBrowser, enabled: true },
    { title: '顯示 Log 視窗 (Show Console)', tooltip: 'Toggle console window', checked: !!settings.showConsole, enabled: true },
    SysTray.separator,
    { title: '退出 (Quit)', tooltip: 'Exit FunLib', enabled: true },
  ]

  const systray = new SysTray({
    menu: {
      icon: trayIconB64,
      title: 'FunLib',
      tooltip: `EroDeck v0.2.0 — localhost:${currentPort}`,
      items: menuItems,
    },
    debug: false,
    copyDir: false,
  })

  ;(async () => {
    try {
      await systray.ready()
      console.log('> System tray ready')

      // Auto open browser on startup
      if (settings.autoOpenBrowser) {
        exec(`start http://localhost:${currentPort}`)
      }
      // Auto hide console if setting says so
      if (!settings.showConsole) {
        hideConsole()
      }

      systray.onClick(action => {
        const title = action.item.title
        if (title === menuItems[0].title) {
          // Open Browser
          exec(`start http://localhost:${currentPort}`)
        } else if (title === menuItems[1].title) {
          // Toggle Auto Open Browser
          settings.autoOpenBrowser = !settings.autoOpenBrowser
          action.item.checked = settings.autoOpenBrowser
          systray.sendAction({ type: 'update-item', item: action.item, seq_id: action.seq_id })
          saveSettings(settings)
          console.log(`> Auto open browser: ${settings.autoOpenBrowser}`)
        } else if (title === menuItems[2].title) {
          // Toggle Show Console
          settings.showConsole = !settings.showConsole
          action.item.checked = settings.showConsole
          systray.sendAction({ type: 'update-item', item: action.item, seq_id: action.seq_id })
          saveSettings(settings)
          if (settings.showConsole) { showConsoleWin() } else { hideConsole() }
          console.log(`> Show console: ${settings.showConsole}`)
        } else if (title === menuItems[4].title) {
          // Quit
          systray.kill(false)
          process.exit(0)
        }
      })
    } catch (e) {
      console.error('> System tray failed to start:', e.message)
    }
  })()
}

// Auto-cleanup + scan + thumbnails 3s after startup (all async, non-blocking)
function scheduleStartupMaintenance() {
  setTimeout(async () => {
    try {
      if (acquireMaintenanceLock(null)) {
        try {
          // 1. Cleanup entries for files that no longer exist (async, yields event loop)
          const cleanupResult = await cleanupMissingVideos()
          console.log('> Cleanup result:', JSON.stringify(cleanupResult))

          // 2. Scan for new files
          console.log('> Starting automatic folder scan...')
          const result = await scanFolders()
          console.log('> Auto scan result:', JSON.stringify(result))

          // 2.5. Fix video names truncated by original EroDeck import
          await fixVideoNames()

          // 3. Link funscripts to existing videos that have none yet
          await updateMissingFunscriptLinks()

          // 4. Backfill duration for existing videos missing it
          await backfillDurations()

          // 5. Backfill axisCount for existing videos missing it
          await backfillAxisCounts()

          // 6. funlib.json sidecars + derived author / auto tags
          await applyLibraryMetadata()
        } finally {
          releaseMaintenanceLock()
        }
      }

      // 6. Generate thumbnails for new imports (own guard, doesn't reshape the tree)
      console.log('> Starting automatic thumbnail generation...')
      const thumbResult = await generateAllThumbnails()
      console.log('> Auto thumbnail generation result:', JSON.stringify(thumbResult))
    } catch (e) {
      console.error('> Auto startup tasks error:', e.message)
    }
  }, 3000)
}

async function bootServer() {
  try {
    currentPort = await findAvailablePort(0)
    await startServer({
      dir,
      isDev: false,
      config: nextConfig,
      hostname,
      port: currentPort,
      allowRetry: false,
      keepAliveTimeout,
    })
    handleServerReady()
  } catch (err) {
    console.error('> Failed to start server')
    console.error(err)
    process.exit(1)
  }
}

bootServer()
