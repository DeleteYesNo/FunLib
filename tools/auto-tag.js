#!/usr/bin/env node
/**
 * auto-tag.js — suggest missing *type* tags (hmv / pmv / fap-hero / …) for
 * library rows from their titles, using Claude, then apply the reviewed list.
 *
 * Why: forum tags are incomplete (70 titles with "HMV" had no hmv tag, 21
 * with "PMV" no pmv tag), so tag-based exclusion misses works. The model only
 * sees the title, the "(Author)" prefix and the existing tags — nothing it
 * cannot see is guessed, and words inside the author name never count
 * (CyberHMV is a creator, not an hmv).
 *
 * Usage (needs ANTHROPIC_API_KEY for `suggest`):
 *   node tools/auto-tag.js suggest [--limit N] [--model claude-opus-5-5]
 *                                  [--concurrency 4] [--batch 40] [--effort medium]
 *                                  [--tags hmv,pmv,...] [--out <file.jsonl>]
 *   node tools/auto-tag.js apply <suggest.jsonl> [--min-confidence 0.7] [--dry-run]
 *   node tools/auto-tag.js undo  <applied.jsonl>
 *   node tools/auto-tag.js export [--chunks 10] [--dir <dir>]   (for a Claude Code subagent run: no API key)
 *   node tools/auto-tag.js review <a.jsonl> [b.jsonl …]         (merge + markdown table)
 *
 * Files land in <data dir>/auto-tags/. ERODECK_DATA_DIR is honoured like the
 * server, so a test copy (tools/make-test-data.js) can be tagged first.
 * Tags added here survive rescans: applyLibraryMetadata keeps the row's own
 * non-auto tags and only refreshes sidecar + axis tags.
 */
'use strict'

const fs = require('fs')
const path = require('path')
const Database = require('better-sqlite3')

const ROOT = path.join(__dirname, '..')
const DATA_DIR = process.env.ERODECK_DATA_DIR ? path.resolve(process.env.ERODECK_DATA_DIR) : path.join(ROOT, 'data')
const DB_PATH = path.join(DATA_DIR, 'erodeck.db')
const OUT_DIR = path.join(DATA_DIR, 'auto-tags')

// Type tags the library page groups under 類型 (library.js TYPE_TAGS minus the
// free / paid ones, which say nothing about content).
const DEFAULT_TAGS = ['hmv', 'pmv', 'fap-hero', 'cock-hero', 'joi', 'mmd', 'sfm', 'vam', '3d', '2d', 'cgi', 'animation', 'real', 'game', 'cosplay', 'compilation', 'hentai']
const TAG_NOTES = {
  'hmv': 'hentai music video — animated / hentai clips cut to music',
  'pmv': 'porn music video — live-action porn clips cut to music',
  'fap-hero': 'Fap Hero style game / challenge video (beat bars, rounds)',
  'cock-hero': 'Cock Hero style game / challenge video',
  'joi': 'jerk-off instruction',
  'mmd': 'MikuMikuDance animation',
  'sfm': 'Source Filmmaker animation',
  'vam': 'Virt-a-Mate animation',
  '3d': '3D-rendered animation',
  '2d': '2D / drawn animation',
  'cgi': 'computer-generated imagery (3D render)',
  'animation': 'any animated content',
  'real': 'live-action footage',
  'game': 'gameplay capture or an actual game',
  'cosplay': 'cosplay performers',
  'compilation': 'a compilation of several clips',
  'hentai': 'hentai / anime-style content',
}

const PRICE_PER_MTOK = { 'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }, 'claude-opus-5': { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 }, 'claude-sonnet-5': { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 } }

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[k] = true
      else { out[k] = next; i++ }
    } else out._.push(a)
  }
  return out
}

function stamp() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-') }
function parseTags(s) { try { const t = JSON.parse(s || '[]'); return Array.isArray(t) ? t.map(x => String(x).toLowerCase()) : [] } catch (e) { return [] } }
function authorOf(name) { const m = String(name || '').match(/^\(([^)]+)\)\s*/); return m ? m[1] : '' }
function titleOf(name) { return String(name || '').replace(/^\([^)]+\)\s*/, '') }

function openDb(readonly) {
  if (!fs.existsSync(DB_PATH)) throw new Error('database not found: ' + DB_PATH)
  const db = new Database(DB_PATH, readonly ? { readonly: true } : undefined)
  db.pragma('journal_mode = WAL')
  return db
}

// One row per work (the primary); a variant shares the title and gets the
// same tags at apply time.
function loadRows(limit, vocab) {
  const db = openDb(true)
  let rows = db.prepare("SELECT id, threadName, threadOPName, threadTags, workKey FROM videos WHERE (isPrimary = 1 OR workKey = '' OR workKey IS NULL) ORDER BY threadName COLLATE NOCASE").all()
  db.close()
  rows = rows.map(r => ({ id: r.id, name: r.threadName || '', author: (r.threadOPName && r.threadOPName !== 'Local Scan') ? r.threadOPName : authorOf(r.threadName), tags: parseTags(r.threadTags), workKey: r.workKey || '' }))
  // Rows that already carry every vocabulary tag they could plausibly get are
  // still sent: the model may add a second one (an hmv that is also mmd).
  if (limit > 0) rows = rows.slice(0, limit)
  return rows
}

function systemPrompt(vocab) {
  const lines = vocab.map(t => `- ${t}: ${TAG_NOTES[t] || ''}`.trimEnd())
  return [
    'You label entries of a personal adult-video library (videos paired with interactive scripts) with content-type tags so the owner can filter and exclude categories. This is a classification task over titles only.',
    '',
    'Allowed tags (add only these):',
    ...lines,
    '',
    'Rules:',
    '- You see only the title, the creator name and the tags the entry already has. Add a tag only when the TITLE itself makes it clear (e.g. "… - PMV", "Fap Hero …", "[MMD] …", "HMV" as a standalone word). If the title is ambiguous, add nothing.',
    '- The creator name is NOT evidence: "CyberHMV", "XrPMV" or "HeroicsHMV" are names of people. A word that only appears inside the creator name never justifies a tag. If the creator name is also repeated in the title, ignore it there too.',
    '- Do not repeat tags the entry already has; only list tags to ADD. Never suggest removing anything.',
    '- hmv and pmv are mutually exclusive: hmv for animated / hentai sources, pmv for live-action. When the title says PMV but existing tags say the content is animated (hmv, hentai, mmd, animation), keep it consistent with the existing tags and explain.',
    '- Titles are in English, Japanese, Chinese, Korean or mixed. Anime / game character names, "MMD", "SFM", "VAM", "Fap Hero", "Cock Hero", "JOI", "compilation" are useful signals.',
    '- confidence is your probability (0-1) that the owner would agree. Use 0.9+ only when the title states it outright.',
    '- Return one item per input id, in the same order, with an empty add list when nothing applies.',
  ].join('\n')
}

function outputSchema(vocab) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'add', 'confidence', 'reason'],
          properties: {
            id: { type: 'string' },
            add: { type: 'array', items: { type: 'string', enum: vocab } },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            reason: { type: 'string', description: 'one short sentence, may be empty when add is empty' },
          },
        },
      },
    },
  }
}

function userPrompt(batch) {
  const items = batch.map(r => ({ id: r.id, title: titleOf(r.name), creator: r.author, existing_tags: r.tags }))
  return 'Entries:\n' + JSON.stringify(items, null, 0) + '\n\nReturn the JSON object.'
}

async function suggest(args) {
  const model = String(args.model || 'claude-opus-5-5')
  const effort = String(args.effort || 'medium')
  const vocab = args.tags ? String(args.tags).split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_TAGS
  const limit = parseInt(args.limit || '0', 10) || 0
  const batchSize = Math.max(5, parseInt(args.batch || '40', 10) || 40)
  const concurrency = Math.max(1, parseInt(args.concurrency || '4', 10) || 4)

  const rows = loadRows(limit, vocab)
  if (rows.length === 0) { console.log('nothing to do'); return }
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const outFile = args.out ? path.resolve(String(args.out)) : path.join(OUT_DIR, 'suggest-' + stamp() + '.jsonl')

  if (args['print-prompt']) {
    console.log('--- system ---\n' + systemPrompt(vocab) + '\n--- user (first batch) ---\n' + userPrompt(rows.slice(0, batchSize)))
    return
  }
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set (PowerShell: $env:ANTHROPIC_API_KEY = "sk-ant-…")')

  const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk')
  const client = new Anthropic()
  const system = [{ type: 'text', text: systemPrompt(vocab), cache_control: { type: 'ephemeral' } }]
  const format = { type: 'json_schema', schema: outputSchema(vocab) }
  const byId = new Map(rows.map(r => [r.id, r]))

  const batches = []
  for (let i = 0; i < rows.length; i += batchSize) batches.push(rows.slice(i, i + batchSize))
  console.log(`> ${rows.length} works in ${batches.length} request(s) of ≤${batchSize}, model ${model}, effort ${effort}`)
  console.log(`> output: ${outFile}`)

  const out = fs.createWriteStream(outFile, { flags: 'a' })
  const usage = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }
  const stats = { batches: 0, items: 0, withAdd: 0, refused: 0, failed: 0, missing: 0 }
  let next = 0

  async function worker() {
    while (next < batches.length) {
      const idx = next++
      const batch = batches[idx]
      try {
        const resp = await client.messages.create({
          model,
          max_tokens: 16000,
          system,
          output_config: { effort, format },
          messages: [{ role: 'user', content: userPrompt(batch) }],
        })
        usage.in += resp.usage.input_tokens || 0
        usage.out += resp.usage.output_tokens || 0
        usage.cacheRead += resp.usage.cache_read_input_tokens || 0
        usage.cacheWrite += resp.usage.cache_creation_input_tokens || 0
        if (resp.stop_reason === 'refusal') {
          stats.refused++
          console.warn(`  batch ${idx + 1}: refused (${resp.stop_details && resp.stop_details.category})`)
          continue
        }
        const text = resp.content.filter(b => b.type === 'text').map(b => b.text).join('')
        let parsed
        try { parsed = JSON.parse(text) } catch (e) { stats.failed++; console.warn(`  batch ${idx + 1}: unparsable output (${resp.stop_reason})`); continue }
        const seen = new Set()
        for (const it of (parsed.items || [])) {
          const row = byId.get(it.id)
          if (!row || seen.has(it.id)) continue
          seen.add(it.id)
          const add = Array.from(new Set((it.add || []).map(t => String(t).toLowerCase()))).filter(t => vocab.includes(t) && !row.tags.includes(t))
          stats.items++
          if (add.length) stats.withAdd++
          out.write(JSON.stringify({ id: row.id, name: row.name, creator: row.author, existing: row.tags, add, confidence: Number(it.confidence) || 0, reason: it.reason || '' }) + '\n')
        }
        stats.missing += batch.filter(r => !seen.has(r.id)).length
        stats.batches++
        process.stdout.write(`  batch ${idx + 1}/${batches.length} ok (${stats.withAdd} works with additions so far)\n`)
      } catch (e) {
        stats.failed++
        console.warn(`  batch ${idx + 1}: ${e && e.status ? 'HTTP ' + e.status + ' ' : ''}${e && e.message ? e.message : e}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker))
  await new Promise(r => out.end(r))

  const p = PRICE_PER_MTOK[model] || PRICE_PER_MTOK['claude-opus-5-5']
  const cost = (usage.in * p.in + usage.out * p.out + usage.cacheRead * p.cacheRead + usage.cacheWrite * p.cacheWrite) / 1e6
  console.log(`> done: ${stats.batches} batches ok, ${stats.refused} refused, ${stats.failed} failed; ${stats.items} works answered, ${stats.withAdd} with suggested additions, ${stats.missing} unanswered`)
  console.log(`> tokens in ${usage.in} (cache read ${usage.cacheRead}, write ${usage.cacheWrite}) out ${usage.out} ≈ $${cost.toFixed(3)}`)
  writeReview(outFile)
}

// Human-readable companion: one line per suggested addition, sorted by confidence.
function writeReview(jsonlFile) {
  const lines = fs.readFileSync(jsonlFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).filter(x => x.add && x.add.length)
  lines.sort((a, b) => b.confidence - a.confidence)
  const md = ['# Suggested tag additions', '', `Source: ${path.basename(jsonlFile)} — ${lines.length} works`, '', '| conf | add | title | creator | existing | reason |', '|---|---|---|---|---|---|']
  for (const x of lines) md.push(`| ${x.confidence.toFixed(2)} | ${x.add.join(', ')} | ${x.name.replace(/\|/g, '\\|')} | ${x.creator.replace(/\|/g, '\\|')} | ${x.existing.join(', ')} | ${String(x.reason).replace(/\|/g, '\\|')} |`)
  const mdFile = jsonlFile.replace(/\.jsonl$/, '') + '.md'
  fs.writeFileSync(mdFile, md.join('\n') + '\n')
  console.log(`> review table: ${mdFile}`)
}

function apply(args) {
  const file = args._[1]
  if (!file) throw new Error('usage: apply <suggest.jsonl> [--min-confidence 0.7] [--dry-run]')
  const minConf = parseFloat(args['min-confidence'] || '0.7')
  const dry = !!args['dry-run']
  const items = fs.readFileSync(path.resolve(file), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).filter(x => x.add && x.add.length && (Number(x.confidence) || 0) >= minConf)
  const db = openDb(dry)
  const getRow = db.prepare('SELECT id, threadTags, workKey FROM videos WHERE id = ?')
  const siblings = db.prepare("SELECT id, threadTags FROM videos WHERE workKey = ? AND workKey != ''")
  const upd = dry ? null : db.prepare('UPDATE videos SET threadTags = ?, updatedAt = ? WHERE id = ?')
  const now = new Date().toISOString()
  const log = []
  let rowsChanged = 0
  const perTag = {}
  const run = db.transaction(() => {
    for (const it of items) {
      const row = getRow.get(it.id)
      if (!row) continue
      const targets = row.workKey ? siblings.all(row.workKey) : [row]
      for (const t of targets) {
        const before = parseTags(t.threadTags)
        const add = it.add.filter(x => !before.includes(x))
        if (!add.length) continue
        const after = before.concat(add)
        if (upd) upd.run(JSON.stringify(after), now, t.id)
        log.push({ id: t.id, added: add, before })
        rowsChanged++
        for (const x of add) perTag[x] = (perTag[x] || 0) + 1
      }
    }
  })
  run()
  db.close()
  console.log(`> ${dry ? '[dry run] would change' : 'changed'} ${rowsChanged} row(s) from ${items.length} suggestion(s) ≥ ${minConf}:`, perTag)
  if (!dry && log.length) {
    fs.mkdirSync(OUT_DIR, { recursive: true })
    const logFile = path.join(OUT_DIR, 'applied-' + stamp() + '.jsonl')
    fs.writeFileSync(logFile, log.map(x => JSON.stringify(x)).join('\n') + '\n')
    console.log(`> undo with: node tools/auto-tag.js undo "${logFile}"`)
    console.log('> restart FunLib (or wait for auto-sync) so facets / cards pick the tags up')
  }
}

// export: the same batches suggest() would send, as files a Claude Code
// subagent can classify without an API key — <dir>/instructions.md (the
// system prompt + the output line format) and <dir>/chunk-NN.json. The agent
// writes <dir>/chunk-NN.out.jsonl in suggest()'s line format, so `review` and
// `apply` work on it unchanged.
function exportChunks(args) {
  const vocab = args.tags ? String(args.tags).split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_TAGS
  const chunks = Math.max(1, parseInt(args.chunks || '10', 10) || 10)
  const rows = loadRows(parseInt(args.limit || '0', 10) || 0, vocab)
  const dir = args.dir ? path.resolve(String(args.dir)) : path.join(OUT_DIR, 'export-' + stamp())
  fs.mkdirSync(dir, { recursive: true })
  const per = Math.ceil(rows.length / chunks)
  let n = 0
  for (let i = 0; i < rows.length; i += per) {
    const name = 'chunk-' + String(++n).padStart(2, '0')
    const items = rows.slice(i, i + per).map(r => ({ id: r.id, title: titleOf(r.name), creator: r.author, existing_tags: r.tags }))
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(items, null, 0) + '\n')
  }
  const instr = [
    '# Tagging instructions', '',
    systemPrompt(vocab), '',
    '## Input / output', '',
    'Each chunk-NN.json is a JSON array of {id, title, creator, existing_tags}. For every entry write ONE line to chunk-NN.out.jsonl (same folder), in input order, as a JSON object:',
    '',
    '{"id": "<id>", "name": "<title, prefixed with (creator) and a space when creator is non-empty>", "creator": "<creator>", "existing": [<existing_tags>], "add": [<tags to add, from the allowed list only, none already present>], "confidence": <0-1>, "reason": "<one short sentence, empty when add is empty>"}',
    '',
    'Write an entry for every id, including those with an empty add list. Do not skip, reorder, or invent ids. Do not modify the input files.',
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'instructions.md'), instr + '\n')
  console.log(`> exported ${rows.length} works into ${n} chunk(s) of ≤${per}: ${dir}`)
}

// review: merge one or more jsonl files (suggest output or subagent output)
// into <first>.merged.jsonl and write the markdown table for it.
function review(args) {
  const files = args._.slice(1).map(f => path.resolve(f))
  if (!files.length) throw new Error('usage: review <a.jsonl> [b.jsonl …]')
  const seen = new Set()
  const lines = []
  let bad = 0
  for (const f of files) {
    for (const l of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      if (!l.trim()) continue
      let x
      try { x = JSON.parse(l) } catch (e) { bad++; continue }
      if (!x || typeof x.id !== 'string' || seen.has(x.id)) continue
      seen.add(x.id)
      x.add = Array.isArray(x.add) ? Array.from(new Set(x.add.map(t => String(t).toLowerCase()))) : []
      x.existing = Array.isArray(x.existing) ? x.existing : []
      x.name = String(x.name || '')
      x.creator = String(x.creator || '')
      x.confidence = Number(x.confidence) || 0
      x.reason = String(x.reason || '')
      lines.push(x)
    }
  }
  const outFile = files.length === 1 ? files[0] : files[0].replace(/\.jsonl$/, '') + '.merged.jsonl'
  if (files.length > 1) fs.writeFileSync(outFile, lines.map(x => JSON.stringify(x)).join('\n') + '\n')
  const withAdd = lines.filter(x => x.add.length).length
  console.log(`> ${lines.length} works (${withAdd} with additions), ${bad} unparsable line(s) skipped${files.length > 1 ? ' → ' + outFile : ''}`)
  writeReview(outFile)
}

function undo(args) {
  const file = args._[1]
  if (!file) throw new Error('usage: undo <applied.jsonl>')
  const log = fs.readFileSync(path.resolve(file), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const db = openDb(false)
  const getRow = db.prepare('SELECT threadTags FROM videos WHERE id = ?')
  const upd = db.prepare('UPDATE videos SET threadTags = ?, updatedAt = ? WHERE id = ?')
  const now = new Date().toISOString()
  let n = 0
  db.transaction(() => {
    for (const e of log) {
      const row = getRow.get(e.id)
      if (!row) continue
      const cur = parseTags(row.threadTags)
      const next = cur.filter(t => !e.added.includes(t))
      if (next.length !== cur.length) { upd.run(JSON.stringify(next), now, e.id); n++ }
    }
  })()
  db.close()
  console.log(`> removed the added tags from ${n} row(s)`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cmd = args._[0]
  console.log('> data dir:', DATA_DIR)
  if (cmd === 'suggest') await suggest(args)
  else if (cmd === 'apply') apply(args)
  else if (cmd === 'undo') undo(args)
  else if (cmd === 'export') exportChunks(args)
  else if (cmd === 'review') review(args)
  else {
    console.log('usage:\n  node tools/auto-tag.js suggest [--limit N] [--model claude-opus-5-5] [--effort medium] [--batch 40] [--concurrency 4] [--tags a,b] [--out file] [--print-prompt]\n  node tools/auto-tag.js apply <suggest.jsonl> [--min-confidence 0.7] [--dry-run]\n  node tools/auto-tag.js undo <applied.jsonl>\n  node tools/auto-tag.js export [--chunks 10] [--dir <dir>] [--limit N]\n  node tools/auto-tag.js review <a.jsonl> [b.jsonl …]')
    process.exitCode = 1
  }
}

main().catch(e => { console.error('error:', e && e.message ? e.message : e); process.exit(1) })
