// Keep a local copy of what is hardest to get back: every work's scripts and
// funlib.json, FunLib's database and settings, and the rclone config that
// reaches the cloud drive. Videos are not copied.
//
//   node tools/backup-scripts.js --to D:\FunLib-backup
//
// Works on a local disk are copied from it; works moved to the cloud drive
// (directory junctions, see cloud-tier.js) are fetched with rclone straight
// from the remote, which lists far faster than walking the mount. The backup
// only ever adds or updates files: scripts of works deleted from the library
// stay in it.
//
//   <to>\scripts\<drive>\<root name>\<work>\...   *.funscript, funlib.json
//   <to>\funlib-data\                             erodeck.db (online backup), *.json, manifest
//   <to>\rclone.conf
//   <to>\last-run.json
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const DATA_DIR = process.env.ERODECK_DATA_DIR ? path.resolve(process.env.ERODECK_DATA_DIR) : path.join(__dirname, '..', 'data')
const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1] }
const TO = flag('--to')
if (!TO) { console.error('usage: node tools/backup-scripts.js --to <backup folder>'); process.exit(2) }
const roots = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'folders.json'), 'utf8')).folders.map(r => path.resolve(r))
const tierFile = path.join(DATA_DIR, 'cloud-tier.json')
const tier = fs.existsSync(tierFile) ? JSON.parse(fs.readFileSync(tierFile, 'utf8')) : null

const isScript = name => /\.funscript$/i.test(name) || name.toLowerCase() === 'funlib.json'
const destRoot = root => path.join(TO, 'scripts', root[0].toUpperCase(), path.basename(root))
const stats = { copied: 0, unchanged: 0, cloudWorks: 0, errors: [] }

function copyIfChanged(src, dst) {
  const s = fs.statSync(src)
  try {
    const d = fs.statSync(dst)
    if (d.size === s.size && d.mtimeMs >= s.mtimeMs - 2000) { stats.unchanged++; return }
  } catch (e) {}
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
  fs.utimesSync(dst, s.atime, s.mtime)
  stats.copied++
}

// Local works: walk without following links; a link is a cloud-tier work.
function walk(dir, root, links) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { stats.errors.push(dir + ': ' + e.code); return }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isSymbolicLink()) { links.push(p); continue }
    if (e.isDirectory()) { if (dir === root && e.name === '_trash') continue; walk(p, root, links); continue }
    if (e.isFile() && isScript(e.name)) {
      try { copyIfChanged(p, path.join(destRoot(root), path.relative(root, p))) } catch (err) { stats.errors.push(p + ': ' + err.message) }
    }
  }
}

// The remote holds two spellings of a full-width name: works pushed before
// cloud-tier.js passed --local-encoding None stored "？" for an ASCII "?",
// later ones store a real "？" as rclone's escape "‛？". No one download
// encoding restores both, so names come down as "‛？" for the later ones:
// drop the escape. "‛" before a full-width stand-in is never a real name.
const ESCAPED = /‛(?=[＂＊／：＜＞？＼｜．␀-␟␡])/g
function unescapeNames(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    let p = path.join(dir, e.name)
    if (ESCAPED.test(e.name)) {
      ESCAPED.lastIndex = 0
      const to = path.join(dir, e.name.replace(ESCAPED, ''))
      if (e.isDirectory() && fs.existsSync(to)) { mergeInto(p, to); p = to }
      else { fs.renameSync(p, to); p = to } // a file replaces the older copy
      stats.unescaped = (stats.unescaped || 0) + 1
    }
    ESCAPED.lastIndex = 0
    if (e.isDirectory()) unescapeNames(p)
  }
}
function mergeInto(from, to) {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name)
    if (e.isDirectory() && fs.existsSync(b)) mergeInto(a, b)
    else fs.renameSync(a, b)
  }
  fs.rmdirSync(from)
}

function rclone(...a) { return execFileSync(tier.rclone, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 }) }

async function main() {
  const t0 = Date.now()
  for (const root of roots) {
    const links = []
    walk(root, root, links)
    stats.cloudWorks += links.length
    // Cloud works: same layout on the remote as cloud-tier.js pushes it.
    if (links.length && tier) {
      const remote = tier.remote + [tier.prefix || 'FunLib', root[0].toUpperCase(), path.basename(root)].join('/')
      try {
        // Default local encoding here, unlike cloud-tier.js's uploads: it turns
        // the remote's names back into the ones on disk ("／" in a work name
        // would otherwise become a real "/" and split the folder in two).
        rclone('copy', remote, destRoot(root), '--include', '*.funscript', '--include', 'funlib.json', '--ignore-case',
          '--transfers', '8', '--checkers', '16')
      } catch (e) { stats.errors.push('rclone ' + remote + ': ' + String(e.stderr || e.message).trim().split('\n').pop()) }
      try { unescapeNames(destRoot(root)) } catch (e) { stats.errors.push('unescape: ' + e.message) }
    }
  }

  // FunLib's own data: an online backup of the database, so a running server is fine.
  const dataTo = path.join(TO, 'funlib-data')
  fs.mkdirSync(dataTo, { recursive: true })
  const Database = require('better-sqlite3')
  const db = new Database(path.join(DATA_DIR, 'erodeck.db'), { readonly: true })
  await db.backup(path.join(dataTo, 'erodeck.db'))
  db.close()
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (/\.(json|jsonl)$/i.test(f)) copyIfChanged(path.join(DATA_DIR, f), path.join(dataTo, f))
  }
  if (tier) {
    try {
      const conf = rclone('config', 'file').trim().split('\n').pop().trim()
      copyIfChanged(conf, path.join(TO, 'rclone.conf'))
    } catch (e) { stats.errors.push('rclone.conf: ' + e.message) }
  }

  const summary = { at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), ...stats, errors: stats.errors.slice(0, 50) }
  fs.writeFileSync(path.join(TO, 'last-run.json'), JSON.stringify(summary, null, 1))
  console.log(`backup: ${stats.copied} copied, ${stats.unchanged} unchanged, ${stats.cloudWorks} cloud works fetched via rclone, ${stats.errors.length} errors, ${summary.seconds}s`)
  for (const e of stats.errors.slice(0, 10)) console.log('  ' + e)
  if (stats.errors.length) process.exitCode = 1
}
main().catch(e => { console.error(e); process.exit(1) })
