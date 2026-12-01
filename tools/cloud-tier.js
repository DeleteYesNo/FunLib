// Move whole work folders to a cloud drive and back, without FunLib noticing.
//
//   node tools/cloud-tier.js status
//   node tools/cloud-tier.js plan [--max-mbps 16] [--out plan.json]
//   node tools/cloud-tier.js push <work folder>... | --plan plan.json [--limit N] [--shard i/n] [--min-age-hours 24]
//                                 [--batch 8] [--bwlimit "09:00,3M 01:00,6M"] [--dry-run]
//   node tools/cloud-tier.js commit [<work folder>...]      (delete the local copies kept by push)
//   node tools/cloud-tier.js pull <work folder>... [--purge-remote]
//   node tools/cloud-tier.js index [--rebuild]                (<media root>\.funlib-cloud.json)
//
// A pushed work folder is uploaded with rclone, checked (MD5 on the remote),
// read back through the mounted cloud drive, and then replaced by a directory
// junction pointing at its copy on that drive. The library keeps seeing the
// same path, so media URLs, row ids, favorites and history never change.
// The local files are moved aside to <drive>:\_funlib_cloud_pending and only
// deleted by `commit`. Settings: <data dir>/cloud-tier.json, e.g.
//
//   { "rclone": "C:\\...\\rclone.exe", "remote": "funlib-gofile:", "mount": "X:\\",
//     "rcUrl": "http://127.0.0.1:5572/", "prefix": "FunLib" }
//
// A root D:\Media is stored as <remote><prefix>/D/Media.
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const args = process.argv.slice(2)
// --data-dir first: the pull command in the cloud index names its data folder
const dataDirArg = args[0] === '--data-dir' ? (args.shift(), args.shift()) : null
const DATA_DIR = path.resolve(dataDirArg || process.env.ERODECK_DATA_DIR || path.join(__dirname, '..', 'data'))
const FFPROBE = 'C:\\Program Files\\ffmpeg-7.0.2-essentials_build\\bin\\ffprobe.exe'
const VIDEO_RE = /\.(mp4|mkv|webm|mov|avi|wmv|m4v|flv|ts)$/i
const VR_RE = /(^|[^a-z])(vr|180|360|sbs|fisheye|_lr)([^a-z]|$)/i
const TRASH = '_trash'

const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'cloud-tier.json'), 'utf8'))
const roots = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'folders.json'), 'utf8')).folders.map(r => path.resolve(r))
const MANIFEST = path.join(DATA_DIR, 'cloud-tier-manifest.jsonl')

const cmd = args.shift()
const flag = (name, dflt) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v }
const has = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true }

// rclone's Windows local encoding reads a full-width "：" or "？" in a file
// name as the ASCII character it stands in for — "directory not found", or a
// remote name that no longer matches the local one. Only "Slash" is kept: with
// no encoding at all ("None") a "／" is the one that breaks instead — a folder
// named with it is "directory not found" and a file goes up as "‛／".
const LOCAL = ['--local-encoding', 'Slash']
function rclone(...a) { return execFileSync(cfg.rclone, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 }) }
// An upload can stall on the remote for hours with no error (2026-10-11: four
// copies sat 18 h). Give it ten minutes plus 2 MB/s for its bytes (the scheduled push is
// limited to 3 MB/s a shard by day; big uploads tend to hang near the end), then kill
// it; the work fails, stays local and goes again on the next run.
function rcloneFor(bytes, ...a) {
  return execFileSync(cfg.rclone, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: Math.round(600e3 + bytes / 2e3) })
}
// rc calls and listings through the mount get a limit too: a stuck mount
// otherwise holds the push (and its half-done swap) forever.
function rc(...a) { return execFileSync(cfg.rclone, ['rc', ...a, '--url', cfg.rcUrl], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180e3 }) }
function listFilesBounded(dir) {
  const out = execFileSync(process.execPath, [__filename, 'ls-json', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: 300e3 })
  return JSON.parse(out)
}
const say = (...a) => console.log(new Date().toLocaleString('sv-SE'), ...a)
function rootOf(work) {
  const w = path.resolve(work)
  const root = roots.find(r => path.dirname(w).toLowerCase() === r.toLowerCase())
  if (!root) throw new Error('not a work folder directly inside a media root: ' + work)
  return root
}
function remoteDirOf(root) { return [cfg.prefix || 'FunLib', root[0].toUpperCase(), path.basename(root)].join('/') }
function remotePath(work) { return cfg.remote + remoteDirOf(rootOf(work)) + '/' + path.basename(work) }
function mountPath(work) { return path.join(cfg.mount, ...remoteDirOf(rootOf(work)).split('/'), path.basename(work)) }
function pendingDir(work) { return path.join(path.parse(path.resolve(work)).root, '_funlib_cloud_pending') }
function isLink(p) { try { return fs.lstatSync(p).isSymbolicLink() } catch (e) { return false } }
function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) listFiles(p, base, out)
    else if (e.isFile()) out.push({ rel: path.relative(base, p), size: fs.statSync(p).size })
  }
  return out
}
// fs.rmSync({ recursive }) silently does nothing, or kills the process, on a
// path holding a full-width character such as "？" (Node 24, Windows), so
// delete by hand and check the folder is really gone.
function removeTree(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) removeTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
  if (fs.existsSync(dir)) throw new Error('could not delete ' + dir)
}
function log(rec) { fs.appendFileSync(MANIFEST, JSON.stringify({ ...rec, at: new Date().toISOString() }) + '\n') }
function manifest() {
  const m = new Map()
  if (fs.existsSync(MANIFEST)) for (const l of fs.readFileSync(MANIFEST, 'utf8').split('\n')) { if (l.trim()) { const r = JSON.parse(l); m.set(r.work.toLowerCase(), r) } }
  return m
}
// The mount caches directory listings: refresh every level from the top, since
// a first push creates the parent folders too. Listing the root's folder takes
// ~12 s with 2,800 works in it and holds up every lookup in it meanwhile, so
// push refreshes the parents once per batch and then only the work's own folder.
function vfsRefresh(work, parents = true) {
  if (!cfg.rcUrl) return
  const parts = (remoteDirOf(rootOf(work)) + '/' + path.basename(work)).split('/')
  for (let i = parents ? 0 : parts.length; i <= parts.length; i++) {
    const dir = i ? ['dir=' + parts.slice(0, i).join('/')] : [] // no dir = the root
    try { rc('vfs/refresh', ...dir, 'recursive=false') } catch (e) { if (e.code === 'ETIMEDOUT') throw new Error('mount refresh timed out') }
  }
}
// b is on the mount (or behind a junction into it): listed in a child process
// with a time limit.
function sameSizes(a, b, label, skip = () => false) {
  const want = new Map(listFiles(a).filter(f => !skip(f)).map(f => [f.rel.toLowerCase(), f.size]))
  let listed
  try { listed = listFilesBounded(b) } catch (e) { throw new Error(label + ': ' + (e.code === 'ETIMEDOUT' ? 'listing timed out' : String(e.stderr || e.message).trim().split('\n').pop())) }
  const got = new Map(listed.map(f => [f.rel.toLowerCase(), f.size]))
  for (const [k, s] of want) if (got.get(k) !== s) throw new Error(`${label}: ${k} is ${got.get(k)} bytes, expected ${s}`)
  return want.size
}

function probeVideo(p) {
  try {
    const j = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=bit_rate,duration,size', '-of', 'json', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60e3 }))
    const s = (j.streams || [])[0] || {}, f = j.format || {}
    const br = Number(f.bit_rate) || (Number(f.size) * 8 / Number(f.duration)) || 0
    return { mbps: br / 1e6, w: s.width || 0, h: s.height || 0, duration: Number(f.duration) || 0 }
  } catch (e) { return null }
}

// <media root>\.funlib-cloud.json says what each cloud work holds (file
// sizes, video lengths) and how to bring one back, for programs that must
// not list the cloud drive: FunPairDL's "the library already has this
// video" check, and its downloads, which pull a cloud work back before
// writing into it (docs/library-layout.md). It is written from the local
// copy, so it outlives `commit`.
const INDEX_NAME = '.funlib-cloud.json'
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
// Push shards run side by side: one writer at a time per root.
function withIndex(root, fn) {
  const file = path.join(root, INDEX_NAME), lock = file + '.lock'
  let fd
  for (let i = 0; fd === undefined; i++) {
    try { fd = fs.openSync(lock, 'wx') } catch (e) {
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 120e3) { fs.unlinkSync(lock); continue } } catch (e2) {}
      if (i > 600) throw new Error('index locked: ' + lock)
      sleepMs(100)
    }
  }
  try {
    let idx
    try { idx = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { idx = {} }
    idx.works = idx.works || {}
    const changed = fn(idx.works)
    if (changed === false) return
    idx.version = 1
    // node + this script + its data folder + "pull" + <work folder>
    idx.pull = [process.execPath, path.resolve(__filename), '--data-dir', DATA_DIR, 'pull']
    const tmp = file + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(idx))
    fs.renameSync(tmp, file)
  } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
}
// What a work folder holds: its files ('/' separated, relative to it), the
// videos with their length and frame size.
function describe(dir, files = listFiles(dir)) {
  return {
    files: files.map(f => {
      const e = { rel: f.rel.split(path.sep).join('/'), size: f.size }
      if (VIDEO_RE.test(f.rel)) {
        const v = probeVideo(path.join(dir, f.rel))
        if (v) Object.assign(e, { duration: Math.round(v.duration * 1000) / 1000, w: v.w, h: v.h })
      }
      return e
    }),
  }
}
function indexSet(work, entry) {
  withIndex(rootOf(work), works => { works[path.basename(work)] = entry })
}
function indexDrop(work) {
  withIndex(rootOf(work), works => { if (!(path.basename(work) in works)) return false; delete works[path.basename(work)] })
}
// Every cloud work gets its entry (from its local copy while there is one,
// else listed through the mount); works no longer in the cloud lose theirs.
function index(rebuild) {
  const recs = [...manifest().values()].filter(r => r.state !== 'local' && isLink(r.work))
  for (const root of roots) {
    const mine = recs.filter(r => rootOf(r.work).toLowerCase() === root.toLowerCase())
    const want = new Set(mine.map(r => path.basename(r.work)))
    let have = {}
    withIndex(root, works => {
      let n = 0
      for (const k of Object.keys(works)) if (!want.has(k)) { delete works[k]; n++ }
      have = { ...works }
      if (n) say(`index: ${n} works no longer in the cloud dropped`, root)
      return n > 0
    })
    const todo = mine.filter(r => rebuild || !have[path.basename(r.work)])
    say(`index: ${todo.length} of ${mine.length} cloud works to describe in`, root)
    const done = {}
    const flush = () => { const d = { ...done }; for (const k in done) delete done[k]; if (Object.keys(d).length) withIndex(root, works => { Object.assign(works, d) }) }
    todo.forEach((r, i) => {
      try {
        const local = r.local && fs.existsSync(r.local)
        done[path.basename(r.work)] = local ? describe(r.local) : { files: listFilesBounded(r.work).map(f => ({ rel: f.rel.split(path.sep).join('/'), size: f.size })) }
      } catch (e) { say('index FAILED', r.work, '-', e.message) }
      if ((i + 1) % 100 === 0) { flush(); say(`index: ${i + 1}/${todo.length}`) }
    })
    flush()
  }
}

function plan() {
  // Played straight from the mount, a video above ~16 Mbps stalls now and
  // then even with parallel chunk reads (2026-10-23, headless Brave: 1 in 10
  // at 22 Mbps); those works stay local.
  const max = Number(flag('--max-mbps', 16)), out = flag('--out', null)
  const picks = []; let skipped = { vr: 0, bitrate: 0, unreadable: 0, linked: 0, noVideo: 0 }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const work = path.join(root, e.name)
      if (e.name.toLowerCase() === TRASH) continue
      if (e.isSymbolicLink()) { skipped.linked++; continue }
      if (!e.isDirectory()) continue
      const files = listFiles(work), videos = files.filter(f => VIDEO_RE.test(f.rel))
      if (!videos.length) { skipped.noVideo++; continue }
      let why = null, peak = 0
      for (const v of videos) {
        const p = probeVideo(path.join(work, v.rel))
        if (!p) { why = 'unreadable'; break }
        if ((p.w >= 3840 && p.w >= 2 * p.h - 10) || VR_RE.test(v.rel)) { why = 'vr'; break }
        if (p.mbps >= max) { why = 'bitrate'; break }
        peak = Math.max(peak, p.mbps)
      }
      if (why) { skipped[why]++; continue }
      picks.push({ work, bytes: files.reduce((a, f) => a + f.size, 0), peakMbps: +peak.toFixed(1) })
    }
  }
  const gb = picks.reduce((a, p) => a + p.bytes, 0) / 1e9
  console.log(`${picks.length} work folders, ${gb.toFixed(1)} GB under ${max} Mbps; skipped`, skipped)
  if (out) fs.writeFileSync(out, JSON.stringify(picks, null, 1))
}

function newestMtime(dir) {
  let t = 0
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    t = Math.max(t, e.isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs)
  }
  return t
}

// Work folders the library has rows for ("<root>|<folder name>", lower
// case). The scan does not go into a cloud work, so a folder pushed before
// FunLib imported it would never show up in the library (2026-10-22: 149).
function libraryWorks() {
  const Database = require('better-sqlite3')
  const db = new Database(path.join(DATA_DIR, 'erodeck.db'), { readonly: true })
  const known = new Set()
  try {
    for (const r of db.prepare('SELECT videoLinks, funscriptLinks FROM videos').all()) {
      for (const col of [r.videoLinks, r.funscriptLinks]) {
        let links = {}
        try { links = JSON.parse(col || '{}') } catch (e) {}
        for (const u of Object.values(links)) {
          const m = typeof u === 'string' && /^\/media\/(\d+)\/([^/]+)\//.exec(u)
          if (m && roots[+m[1]]) known.add((roots[+m[1]] + '|' + decodeURIComponent(m[2])).toLowerCase())
        }
      }
    }
  } finally { db.close() }
  return known
}

function push(works, dryRun, minAgeHours, opts = {}) {
  const sum = { pushed: 0, failed: 0, inCloud: 0, recent: 0, notInLibrary: 0 }
  const batch = Math.max(1, opts.batch || 8)
  opts.known = libraryWorks()
  for (let i = 0; i < works.length; i += batch) pushBatch(works.slice(i, i + batch).map(w => path.resolve(w)), dryRun, minAgeHours, opts, sum)
  say(`done: ${sum.pushed} pushed, ${sum.failed} failed, ${sum.inCloud} already in the cloud, ${sum.recent} changed recently, ${sum.notInLibrary} not in the library yet`)
}

function pushBatch(works, dryRun, minAgeHours, opts, sum) {
  const BW = opts.bwlimit ? ['--bwlimit', opts.bwlimit] : []
  const fail = (work, e) => { sum.failed++; say('FAILED', work, '-', e.code === 'ETIMEDOUT' ? 'rclone timed out' : (e.stderr || e.message || String(e)).toString().trim().split('\n').pop()) }
  // 1. upload each, and let the remote's MD5 vouch for every byte
  const ready = []
  for (const work of works) {
    try {
      if (isLink(work)) { sum.inCloud++; continue }
      if (!fs.statSync(work).isDirectory()) throw new Error('not a folder')
      // A folder FunPairDL wrote to recently may still be getting files (and
      // is likely to be watched soon): leave it local for now.
      const ageH = (Date.now() - newestMtime(work)) / 3600e3
      if (ageH < minAgeHours) { sum.recent++; say(`skip (changed ${ageH.toFixed(1)} h ago):`, work); continue }
      if (!opts.known.has((rootOf(work) + '|' + path.basename(work)).toLowerCase())) { sum.notInLibrary++; say('skip (not in the library yet):', work); continue }
      const files = listFiles(work), bytes = files.reduce((a, f) => a + f.size, 0)
      const w = { work, t0: Date.now(), files, bytes, rp: remotePath(work), mp: mountPath(work), pend: pendingDir(work) }
      if (dryRun) { say(`would push ${(bytes / 1e6).toFixed(0)} MB  ${work} -> ${w.rp}`); continue }
      rcloneFor(bytes, 'copy', work, w.rp, '--transfers', '4', ...BW, ...LOCAL)
      rcloneFor(bytes, 'check', work, w.rp, '--one-way', ...LOCAL)
      ready.push(w)
    } catch (e) { fail(work, e) }
  }
  if (!ready.length) return
  // 2. the mount learns about the whole batch with one refresh of the parents
  //    (once per media root: a batch can run from the end of one into the next)
  try {
    const firstOfRoot = new Map(ready.map(w => [rootOf(w.work).toLowerCase(), w.work]))
    for (const work of firstOfRoot.values()) vfsRefresh(work)
  } catch (e) { for (const w of ready) fail(w.work, e); return }
  for (const { work, t0, files, bytes, rp, mp, pend } of ready) {
    try {
      vfsRefresh(work, false)
      // 3. the mounted drive must show the same files
      sameSizes(work, mp, 'mount')
      // 4. a junction next to the root (never inside it, so a scan can't see a
      //    second copy), checked, then two renames swap it in
      fs.mkdirSync(pend, { recursive: true })
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6) // shards run side by side
      const link = path.join(pend, 'link-' + id), keep = path.join(pend, path.basename(work) + ' [' + id + ']')
      fs.symlinkSync(mp, link, 'junction')
      sameSizes(work, link, 'junction')
      fs.renameSync(work, keep)
      try { fs.renameSync(link, work) } catch (e) { fs.renameSync(keep, work); throw e }
      // From here until log() the work is only half recorded; a push killed
      // in between is finished or undone by recoverOrphans() on the next run.
      // A file written into the folder between the upload and the swap is only
      // in the local copy now: send it up as well (copy skips what is there).
      rcloneFor(bytes, 'copy', keep, rp, '--transfers', '4', ...BW, ...LOCAL)
      vfsRefresh(work, false)
      sameSizes(keep, work, 'cloud after swap')
      log({ work, state: 'pushed', remote: rp, mount: mp, local: keep, files: files.length, bytes })
      try { indexSet(work, describe(keep)) } catch (e) { say('index not updated (run index):', work, '-', e.message) }
      sum.pushed++
      say(`pushed ${(bytes / 1e6).toFixed(0)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s  ${work}`)
    } catch (e) { fail(work, e) }
  }
}

// A push killed between the swap and its manifest line leaves a local copy in
// _funlib_cloud_pending that no record points to (and maybe a stray link-*).
// Finish it when the cloud side checks out, else put the folder back. Only
// copies older than two hours: a running shard may be in the middle of one.
function recoverOrphans() {
  const lock = path.join(DATA_DIR, 'cloud-tier-recover.lock')
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 30 * 60e3) fs.unlinkSync(lock) } catch (e) {}
  let fd
  try { fd = fs.openSync(lock, 'wx') } catch (e) { return }
  try {
    const known = new Set([...manifest().values()].filter(r => r.local).map(r => r.local.toLowerCase()))
    const old = id => { const t = parseInt(id.slice(0, -4), 36); return t > 0 && Date.now() - t > 2 * 3600e3 }
    for (const drive of new Set(roots.map(r => path.parse(r).root))) {
      const pend = path.join(drive, '_funlib_cloud_pending')
      if (!fs.existsSync(pend)) continue
      for (const name of fs.readdirSync(pend)) {
        const p = path.join(pend, name)
        let m = /^link-([0-9a-z]+)$/.exec(name)
        if (m) { if (old(m[1]) && isLink(p)) { fs.rmdirSync(p); say('RECOVERED (stray junction removed)', p) } continue }
        m = /^(.*) \[([0-9a-z]+)\]$/.exec(name)
        if (!m || !old(m[2]) || known.has(p.toLowerCase())) continue
        const root = roots.find(r => path.parse(r).root === drive && (isLink(path.join(r, m[1])) || !fs.existsSync(path.join(r, m[1]))))
        const work = root && path.join(root, m[1])
        try {
          if (!work) throw new Error('its work folder exists as a normal folder again')
          if (isLink(work)) {
            try {
              const files = listFiles(p), bytes = files.reduce((a, f) => a + f.size, 0)
              rcloneFor(bytes, 'copy', p, remotePath(work), '--transfers', '4', ...LOCAL)
              vfsRefresh(work, false)
              sameSizes(p, work, 'recovered')
              log({ work, state: 'pushed', remote: remotePath(work), mount: mountPath(work), local: p, files: files.length, bytes, recovered: true })
              try { indexSet(work, describe(p)) } catch (e) { say('index not updated (run index):', work, '-', e.message) }
              say('RECOVERED (push finished)', work)
              continue
            } catch (e) {
              fs.rmdirSync(work) // the junction only
              say('RECOVERED (cloud copy did not check out: ' + e.message + ')', work)
            }
          }
          fs.renameSync(p, work)
          say('RECOVERED (back to local)', work)
        } catch (e) { say('ORPHAN needs a look:', p, '-', e.message) }
      }
    }
  } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
}

function commit(works) {
  const m = manifest()
  const targets = works.length ? works.map(w => m.get(path.resolve(w).toLowerCase())).filter(Boolean) : [...m.values()]
  for (const r of targets) {
    if (r.state !== 'pushed' || !r.local || !fs.existsSync(r.local)) continue
    try {
      if (!isLink(r.work)) throw new Error('work folder is not a cloud link any more')
      sameSizes(r.local, r.work, 'cloud copy')
      removeTree(r.local)
      log({ ...r, state: 'committed', local: null })
      console.log(`committed (local copy deleted, ${(r.bytes / 1e6).toFixed(0)} MB freed)  ${r.work}`)
    } catch (e) { console.log('NOT committed', r.work, '-', e.message) }
  }
}

function pull(works, purge) {
  const m = manifest()
  for (const work of works.map(w => path.resolve(w))) {
    try {
      const r = m.get(work.toLowerCase())
      if (!isLink(work) || !r) throw new Error('not a cloud-tier work folder')
      const pend = pendingDir(work), id = Date.now().toString(36)
      const back = path.join(pend, 'pull-' + id), oldLink = path.join(pend, 'oldlink-' + id)
      fs.mkdirSync(pend, { recursive: true })
      // Never committed: the local copy is still here, but FunPairDL may have
      // added scripts to the cloud folder since — bring those down first.
      // Copied through the mounted drive (the junction itself), which shows
      // the files under their local names whichever way the remote stored
      // them (works pushed before LOCAL hold "：" as an ASCII ":" there).
      if (r.local && fs.existsSync(r.local)) fs.renameSync(r.local, back)
      for (const f of listFiles(work)) {
        const dst = path.join(back, f.rel)
        // An empty file in the cloud next to a local one is a write that
        // failed there (FunPairDL left funlib.json at 0 bytes): keep ours.
        if (fs.existsSync(dst) && (fs.statSync(dst).size === f.size || f.size === 0)) continue
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        fs.copyFileSync(path.join(work, f.rel), dst)
      }
      sameSizes(work, back, 'pulled copy', f => f.size === 0 && fs.existsSync(path.join(back, f.rel)))
      fs.renameSync(work, oldLink)
      try { fs.renameSync(back, work) } catch (e) { fs.renameSync(oldLink, work); throw e }
      fs.rmdirSync(oldLink) // removes the junction only
      if (purge) rclone('purge', r.remote)
      log({ work, state: 'local', remote: purge ? null : r.remote, local: null })
      try { indexDrop(work) } catch (e) { console.log('index not updated (run index):', e.message) }
      console.log(`pulled back${purge ? ' (cloud copy deleted)' : ''}  ${work}`)
    } catch (e) { console.log('FAILED', work, '-', (e.stderr || e.message).toString().trim().split('\n').pop()) }
  }
}

function status() {
  const m = manifest(); let n = 0, dead = 0, bytes = 0, pending = 0
  for (const r of m.values()) {
    if (r.state === 'local') continue
    n++; bytes += r.bytes || 0
    const ok = isLink(r.work) && fs.existsSync(r.work)
    if (!ok) { dead++; console.log('UNREACHABLE', r.work) }
    if (r.local && fs.existsSync(r.local)) pending++
  }
  console.log(`${n} work folders in the cloud (${(bytes / 1e9).toFixed(1)} GB), ${dead} unreachable, ${pending} still have a local copy (run commit)`)
}

if (cmd === 'ls-json') {
  try { console.log(JSON.stringify(listFiles(path.resolve(args[0])))) } catch (e) { console.error(e.code || e.message); process.exit(1) }
}
else if (cmd === 'plan') plan()
else if (cmd === 'push') {
  const dry = has('--dry-run'), planFile = flag('--plan', null), limit = Number(flag('--limit', 0))
  const minAge = Number(flag('--min-age-hours', 24))
  const opts = { batch: Number(flag('--batch', 8)), bwlimit: flag('--bwlimit', null) }
  // --shard i/n: this process takes every n-th work, so n processes can push
  // side by side (each work has ~20-30 s of fixed checking overhead).
  const shard = /^(\d+)\/(\d+)$/.exec(flag('--shard', '0/1'))
  let works = planFile ? JSON.parse(fs.readFileSync(planFile, 'utf8')).map(p => p.work) : args
  if (limit) works = works.slice(0, limit)
  works = works.filter((w, i) => i % Number(shard[2]) === Number(shard[1]))
  if (!dry) recoverOrphans()
  push(works, dry, minAge, opts)
} else if (cmd === 'commit') commit(args)
else if (cmd === 'pull') { const purge = has('--purge-remote'); pull(args, purge) }
else if (cmd === 'index') index(has('--rebuild'))
else if (cmd === 'status') status()
else { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(0, 20).join('\n')); process.exit(1) }
