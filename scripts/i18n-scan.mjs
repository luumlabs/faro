#!/usr/bin/env node
// scripts/i18n-scan.mjs: texts she would read that are not going through t()/tr()/say() (docs/auditoria-ui/06-idiomas.md §8).
//   node scripts/i18n-scan.mjs                     → a summary; exits with 1 if a file has more than scripts/i18n-baseline.json
//   node scripts/i18n-scan.mjs --list <file>       → each fixed text of that file, with its line
//   node scripts/i18n-scan.mjs --all               → every fixed text, file by file
//   node scripts/i18n-scan.mjs --update-baseline   → writes today's counts (only ever to lower them)
// It finds them the way scripts/i18n-extract.mjs does (which can also move them into the catalogs):
//   - UI and Mac: JSX text, visible attributes, strings and templates that read as words;
//   - server: only what she reads (UserError, notices, Bitácora titles, approval titles); what the model reads stays.
// Texts that are not words for her (SVG paths, selectors, ids, brand names) are in scripts/i18n-allow.txt.
// It also counts calls that format dates or numbers with their own locale outside fmt.ts and i18n/ (they must use hers).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE = join(ROOT, 'scripts', 'i18n-baseline.json')
const ALLOW = join(ROOT, 'scripts', 'i18n-allow.txt')
const EXTRACT = join(ROOT, 'scripts', 'i18n-extract.mjs')

// The drawings (ui/src/art, the icons, the geometry of a chart, and which brand or kind of expense a movement is:
// every string there is an SVG path, a brand's own name or a keyword to match) are not words for her.
const SKIP = /\/i18n\/|\.test\.|\.d\.ts$|^ui\/src\/art\/(brands|marks-data|wash-paint|controls|lamp|skies|ways|blot)\.ts$|^ui\/src\/finanzas\/marks\.ts$|^ui\/src\/ui\/Icon\.tsx$|^ui\/src\/components\/chat\/visual\/geometry\.ts$/
/** Server files whose errors the model reads (tool results), not her: only their notices and titles count. */
const MODEL_ERRORS = /^server\/src\/(tools\/|skills\/|agents\/(dispatch|boards|tasks|broker|step-guards|cards)|services\/(attention|vigia|rhythm|automations|proactivity|bridge|handoff|remote-input|sleep|activity-signal)|memory\/)/
/** Formatting with a fixed locale (a date, a number) instead of hers. */
const OWN_LOCALE = /\.toLocale(Date|Time)?String\(\s*'es|\.toLocale(Upper|Lower)Case\(\s*'es|localeCompare\([^)]*,\s*'es|new Intl\.\w+\(\s*'es/
const FORMAT_HOME = /(^ui\/src\/fmt\.ts$|\/i18n\/)/

const files = (dir) =>
  readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = join(ROOT, dir, f)
    const rel = relative(ROOT, p)
    return statSync(p).isDirectory() ? files(rel) : /\.(tsx?|mts)$/.test(f) && !SKIP.test(rel) ? [rel] : []
  })

function detect(list, ...flags) {
  if (!list.length) return []
  const out = execFileSync(process.execPath, [EXTRACT, '--dry', '--scan', '--json', ...flags, ...list], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString()
  return JSON.parse(out || '[]')
}

const allow = new Set(
  existsSync(ALLOW)
    ? readFileSync(ALLOW, 'utf8')
        .split('\n')
        .filter((l) => l && !l.startsWith('#'))
    : [],
)

const ui = files('ui/src')
const desktop = files('desktop/src')
const server = files('server/src')
const found = [
  ...detect(ui, '--loose'),
  ...detect(desktop, '--loose'),
  ...detect(server.filter((f) => !MODEL_ERRORS.test(f))),
  ...detect(server.filter((f) => MODEL_ERRORS.test(f)), '--no-errors'),
].filter((x) => !allow.has(`${x.ns}\t${x.text.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}`))

for (const f of [...ui, ...desktop, ...server]) {
  if (FORMAT_HOME.test(f)) continue
  readFileSync(join(ROOT, f), 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (OWN_LOCALE.test(line) && !/^\s*(\/\/|\*)/.test(line)) found.push({ file: f, line: i + 1, text: `(formato con locale fijo) ${line.trim().slice(0, 80)}` })
    })
}

const args = process.argv.slice(2)
const counts = {}
for (const x of found) counts[x.file] = (counts[x.file] ?? 0) + 1

if (args[0] === '--list' || args[0] === '--all') {
  for (const x of found) if (args[0] === '--all' || x.file === args[1]) console.log(`${x.file}${x.line ? `:${x.line}` : ''}\t${x.ns ? `${x.ns}\t` : ''}${x.text.replace(/\n/g, '\\n').slice(0, 120)}`)
  process.exit(0)
}
if (args[0] === '--update-baseline') {
  writeFileSync(BASELINE, JSON.stringify(Object.fromEntries(Object.entries(counts).sort()), null, 2) + '\n')
  console.log(`línea base: ${found.length} textos en ${Object.keys(counts).length} archivos`)
  process.exit(0)
}
const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
const total = found.length
const worse = Object.entries(counts).filter(([f, n]) => n > (baseline[f] ?? 0))
console.log(`${total} textos sin traducir en ${Object.keys(counts).length} archivos (línea base: ${Object.values(baseline).reduce((a, b) => a + b, 0)})`)
for (const [f, n] of Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(String(n).padStart(5), f)
for (const [f, n] of worse) console.error(`✗ ${f}: ${n} (antes ${baseline[f] ?? 0}). Pásalos por t() o say(): node scripts/i18n-scan.mjs --list ${f}`)
process.exit(worse.length ? 1 : 0)
