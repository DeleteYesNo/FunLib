// Copy the library data into a folder a test instance can use instead of ./data.
//
//   node tools/make-test-data.js <dir> [--media <folder>]...
//
// <dir> gets erodeck.db (a consistent snapshot, WAL included), settings.json,
// axis-styles.json, folders.json and an empty thumbnails/ folder. --media
// replaces the media folders of the copy (repeatable); use a folder outside
// the real media roots for tests that add or delete files, because the real
// server watches those roots too. Without --media the real roots are kept.
// Then start the test instance with
//
//   ERODECK_DATA_DIR=<dir> PORT=31xx ERODECK_NO_TRAY=1 node server.js
//
// Running it again on the same <dir> starts over from the current library.
const fs = require('fs')
const path = require('path')
const Database = require('better-sqlite3')

const SRC = path.join(__dirname, '..', 'data')

async function main() {
  const args = process.argv.slice(2)
  const media = []
  let dir = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--media') media.push(path.resolve(args[++i] || ''))
    else if (!dir) dir = path.resolve(args[i])
  }
  if (!dir) {
    console.error('usage: node tools/make-test-data.js <dir> [--media <folder>]...')
    process.exit(1)
  }
  if (dir.toLowerCase() === path.resolve(SRC).toLowerCase()) {
    console.error('refusing to write into the real data folder')
    process.exit(1)
  }
  fs.mkdirSync(path.join(dir, 'thumbnails'), { recursive: true })
  for (const f of ['erodeck.db', 'erodeck.db-wal', 'erodeck.db-shm']) fs.rmSync(path.join(dir, f), { force: true })

  const db = new Database(path.join(SRC, 'erodeck.db'), { readonly: true })
  try { await db.backup(path.join(dir, 'erodeck.db')) } finally { db.close() }

  for (const f of ['settings.json', 'axis-styles.json']) {
    const src = path.join(SRC, f)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, f))
  }
  let folders = []
  try { folders = JSON.parse(fs.readFileSync(path.join(SRC, 'folders.json'), 'utf8')).folders || [] } catch (e) {}
  if (media.length) {
    for (const m of media) fs.mkdirSync(m, { recursive: true })
    folders = media
  }
  fs.writeFileSync(path.join(dir, 'folders.json'), JSON.stringify({ folders }, null, 2))

  console.log('Test data ready in ' + dir)
  console.log('Media folders: ' + folders.join(', '))
  console.log('Start: ERODECK_DATA_DIR="' + dir + '" PORT=31xx ERODECK_NO_TRAY=1 node server.js')
}

main().catch(e => { console.error(e.message); process.exit(1) })
