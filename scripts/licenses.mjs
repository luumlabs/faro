#!/usr/bin/env node
/*
 * Writes the license file a built Faro carries: the name, version, declared license and full text of every
 * third-party package inside it. What goes in is what the build really holds, never a hand-kept list:
 *
 *   --meta <dir>:<metafile>   an esbuild metafile; every package with bytes in an output counts. Its input paths are
 *                             relative to <dir>, the folder esbuild ran in (a workspace: server, desktop).
 *   --copied <node_modules>   a folder of packages copied whole into the app (server/scripts/vendor.mjs), with the
 *                             node_modules nested inside any of them.
 *   --package <dir>           one npm package folder (the native code of a Capacitor plugin, say).
 *   --dir <name|version|license|folder>   a component that is not an npm package or a Go module: the license, notice
 *                             and patent files in that folder.
 *   --go <binary>             a Go binary: its modules (`go version -m`) and the Go runtime. The `go` on PATH and its
 *                             GOMODCACHE must be the ones that built it.
 *   --texts <json>            the texts of packages that ship none, kept in the repository:
 *                             {"name": {"files": [...], "source"}}, files relative to the JSON. Else a "License" section
 *                             of the package's README is taken. With "append": true they go after the package's own
 *                             texts too (a license its file only names, like HyperFormula's GPL-3.0).
 *   --out <file>              where to write it (Markdown).
 *
 * A package without any text is named on stderr; with --strict (a version to publish) that fails the build.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const fail = (msg) => {
  console.error(`licenses: ${msg}`)
  process.exit(1)
}

const opt = { metas: [], copied: [], go: [], texts: [], packages: [], dirs: [], strict: false }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--strict') {
    opt.strict = true
    continue
  }
  const v = argv[++i]
  if (v === undefined) fail(`${a} needs a value`)
  if (a === '--out') opt.out = v
  else if (a === '--meta') opt.metas.push(v)
  else if (a === '--copied') opt.copied.push(v)
  else if (a === '--go') opt.go.push(v)
  else if (a === '--texts') opt.texts.push(v)
  else if (a === '--package') opt.packages.push(v)
  else if (a === '--dir') opt.dirs.push(v)
  else fail(`unknown option ${a}`)
}
if (!opt.out) fail('--out is required')

// License, notice and patent files; never source files that happen to share the name (license_test.go).
const LICENSE_FILE = /^(un)?licen[cs]e|^copying|^notice|^patents|^copyright/i
const NOT_TEXT = /\.(go|[cm]?js|ts|json|py|c|h|cc|swift|sh|ya?ml|map)$/i
const read = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n').replace(/^(\s*\n)+/, '').trimEnd()
const licenseFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && !NOT_TEXT.test(f) && statSync(join(dir, f)).isFile())
    .sort((a, b) => Number(/^notice|^patents/i.test(a)) - Number(/^notice|^patents/i.test(b)) || a.localeCompare(b))

const kept = new Map()
for (const file of opt.texts) {
  const base = dirname(resolve(file))
  for (const [name, t] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
    kept.set(name, { base, files: t.files, source: t.source, append: t.append === true })
  }
}

/** A README's own "License" section, when that is where the package keeps it. */
function readmeLicense(dir) {
  const readme = readdirSync(dir).find((f) => /^readme(\.md|\.markdown)?$/i.test(f))
  if (!readme) return null
  const lines = read(join(dir, readme)).split('\n')
  const at = lines.findIndex((l) => /^#{1,6}\s*licen[cs]e\b/i.test(l))
  if (at < 0) return null
  const level = lines[at].match(/^#+/)[0].length
  const end = lines.findIndex((l, i) => i > at && /^#{1,6}\s/.test(l) && l.match(/^#+/)[0].length <= level)
  const text = lines.slice(at + 1, end < 0 ? undefined : end).join('\n').trim()
  return text.length > 40 ? text : null
}

const packages = new Map() // "name@version" → entry
const missing = []

function addNpm(dir) {
  const pkgFile = join(dir, 'package.json')
  if (!existsSync(pkgFile)) return
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  if (!pkg.name || !pkg.version) return
  const key = `${pkg.name}@${pkg.version}`
  if (packages.has(key)) return
  const listed = Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type ?? l).join(' OR ') : 'not declared'
  const declared = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? listed)
  const files = licenseFiles(dir)
  let texts = files.map((f) => ({ title: f, text: read(join(dir, f)) }))
  const own = kept.get(pkg.name)
  if (own && (own.append || !texts.length)) {
    for (const file of own.files) {
      texts.push({ title: `${basename(file)}, from ${own.source}`, text: read(join(own.base, file)), note: true })
    }
  }
  if (!texts.length) {
    const fromReadme = readmeLicense(dir)
    if (fromReadme) texts = [{ title: "From the package's README", text: fromReadme, note: true }]
  }
  if (!texts.length) missing.push(key)
  packages.set(key, { name: pkg.name, version: pkg.version, license: declared, texts })
}

/** The package folder holding a bundled file: the path up to the name that follows the last node_modules/. */
function packageDir(path) {
  const at = path.lastIndexOf('node_modules/')
  if (at < 0) return null
  const rest = path.slice(at + 'node_modules/'.length).split('/')
  const name = rest[0].startsWith('@') ? rest.slice(0, 2).join('/') : rest[0]
  return path.slice(0, at + 'node_modules/'.length) + name
}

for (const spec of opt.metas) {
  const colon = spec.lastIndexOf(':')
  if (colon < 1) fail(`--meta wants <dir>:<metafile>, not ${spec}`)
  const dir = resolve(spec.slice(0, colon))
  const meta = JSON.parse(readFileSync(resolve(dir, spec.slice(colon + 1)), 'utf8'))
  for (const output of Object.values(meta.outputs ?? {})) {
    for (const [input, info] of Object.entries(output.inputs ?? {})) {
      if (!info.bytesInOutput) continue
      const pkg = packageDir(input)
      if (pkg) addNpm(resolve(dir, pkg))
    }
  }
}

/** Every package in a node_modules folder, and in the node_modules nested inside each of them. */
function addCopied(folder) {
  for (const entry of readdirSync(folder)) {
    if (entry.startsWith('.')) continue
    const dirs = entry.startsWith('@') ? readdirSync(join(folder, entry)).map((sub) => join(folder, entry, sub)) : [join(folder, entry)]
    for (const dir of dirs) {
      addNpm(dir)
      const nested = join(dir, 'node_modules')
      if (existsSync(nested) && statSync(nested).isDirectory()) addCopied(nested)
    }
  }
}
for (const folder of opt.copied) {
  if (!existsSync(folder)) fail(`${folder} does not exist`)
  addCopied(folder)
}

for (const dir of opt.packages) {
  if (!existsSync(join(dir, 'package.json'))) fail(`${dir} is not an npm package`)
  addNpm(dir)
}

for (const spec of opt.dirs) {
  const [name, version, license, folder] = spec.split('|')
  if (!name || !version || !license || !folder) fail(`--dir wants <name|version|license|folder>, not ${spec}`)
  if (!existsSync(folder)) fail(`${folder} does not exist`)
  const texts = licenseFiles(folder).map((f) => ({ title: f, text: read(join(folder, f)) }))
  if (!texts.length) missing.push(`${name}@${version}`)
  packages.set(`${name}@${version}`, { name, version, license, texts })
}

// Go: the module cache escapes capitals as "!" + lowercase.
const goEscape = (p) => p.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)
for (const bin of opt.go) {
  const go = process.env.FARO_GO || 'go'
  const info = execFileSync(go, ['version', '-m', bin], { encoding: 'utf8' })
  const [goroot, modcache] = execFileSync(go, ['env', 'GOROOT', 'GOMODCACHE'], { encoding: 'utf8' }).trim().split('\n')
  const goVersion = info.split('\n')[0].split(': ').pop().trim()
  const runtime = licenseFiles(goroot).map((f) => ({ title: f, text: read(join(goroot, f)) }))
  if (!runtime.length) missing.push(`Go ${goVersion}`)
  packages.set(`go@${goVersion}`, { name: 'Go (runtime and standard library)', version: goVersion.replace(/^go/, ''), license: 'BSD-3-Clause', texts: runtime })
  const mods = []
  for (const line of info.split('\n')) {
    const f = line.trim().split('\t')
    if (f[0] === 'dep') mods.push({ path: f[1], version: f[2] })
    else if (f[0] === '=>' && mods.length) {
      // Faro precomputes one public initialization hash in this pinned module. Its upstream notices still apply.
      if (mods.at(-1).path === 'github.com/tailscale/wireguard-go' && f[1] === './wireguard') continue
      mods[mods.length - 1] = { path: f[1], version: f[2] }
    }
  }
  for (const m of mods) {
    const key = `${m.path}@${m.version}`
    if (packages.has(key)) continue
    const dir = join(modcache, `${goEscape(m.path)}@${m.version}`)
    const texts = existsSync(dir) ? licenseFiles(dir).map((f) => ({ title: f, text: read(join(dir, f)) })) : []
    if (!texts.length) missing.push(key)
    packages.set(key, { name: m.path, version: m.version, license: 'see the text', texts })
  }
}

const entries = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
const fence = (text) => {
  const ticks = '`'.repeat(Math.max(3, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)))
  return `${ticks}\n${text}\n${ticks}`
}
const out = [
  '# Third-party licenses',
  '',
  `The third-party code inside this part of Faro: ${entries.length} components, each with its version, the license it declares`,
  "and the full text. Faro's own license is in LICENSE.md, its additional terms in NOTICE.md, its marks in TRADEMARKS.md",
  'and the rest of the notices in THIRD_PARTY_NOTICES.md.',
  '',
]
for (const e of entries) {
  out.push(`## ${e.name} ${e.version} (${e.license})`, '')
  if (!e.texts.length) out.push('No license text found in the package.', '')
  for (const t of e.texts) out.push(...(e.texts.length > 1 || t.note ? [`${t.title}:`, ''] : []), fence(t.text), '')
}
mkdirSync(dirname(resolve(opt.out)), { recursive: true })
writeFileSync(opt.out, `${out.join('\n').trim()}\n`)
if (missing.length) {
  console.error(`licenses: no license text for ${missing.join(', ')}: add it to a --texts file`)
  if (opt.strict) process.exit(1)
}
console.log(`licenses: ${entries.length} components → ${opt.out}`)
