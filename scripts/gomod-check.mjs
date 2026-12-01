#!/usr/bin/env node
/*
 * Whether the Go modules a binary is built from are, in the module cache, what go.sum says: each module the build uses
 * (`go list -deps`) is hashed again from its extracted folder, the way go.sum's h1: hashes are made (dirhash Hash1).
 * `go build` never re-checks a folder it already extracted, and `go mod verify` wants every module of the graph in
 * the cache, also the ones no build uses. A version to publish (desktop/scripts/release-mac.sh) runs this for
 * faro-tsnet. It reads files and changes nothing; `go` and its GOMODCACHE are the ones on PATH.
 *
 *   node scripts/gomod-check.mjs <module folder> [--ios]    exit 0: they match; 1: what differs, on stderr
 * Default target: darwin/arm64 without cgo (faro-tsnet), every package of the module. --ios: iOS arm64 with cgo and
 * the `ios` tag, and only the module's root package: that is what native/ios/build-tailscalekit.sh builds for the
 * iPhone app (libtailscale's other packages, tests and tools, need modules the build never fetches).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The module cache escapes capitals as "!" + lowercase. */
export const goEscape = (p) => p.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)

/** go.sum's h1: hash of a module folder (golang.org/x/mod/sumdb/dirhash: HashDir with Hash1). */
export function dirHash(dir, prefix) {
  const files = []
  const walk = (d, rel) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      const r = rel ? `${rel}/${name}` : name
      const st = statSync(full)
      if (st.isDirectory()) walk(full, r)
      else files.push({ name: `${prefix}/${r}`, full })
    }
  }
  walk(dir, '')
  files.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
  const h = createHash('sha256')
  for (const f of files) {
    if (f.name.includes('\n')) throw new Error(`a file name with a newline: ${f.name}`)
    h.update(`${createHash('sha256').update(readFileSync(f.full)).digest('hex')}  ${f.name}\n`)
  }
  return `h1:${h.digest('base64')}`
}

/** The h1: hashes go.sum holds for module folders, by "path version". */
export function goSum(text) {
  const out = new Map()
  for (const line of text.split('\n')) {
    const [path, version, hash] = line.trim().split(/\s+/)
    if (path && version && hash && !version.endsWith('/go.mod')) out.set(`${path} ${version}`, hash)
  }
  return out
}

/** What differs between go.sum and the cache for `modules` ({path, version}) under `modcache` (empty: nothing). */
export function moduleDifferences(modules, sums, modcache) {
  const out = []
  for (const m of modules) {
    const want = sums.get(`${m.path} ${m.version}`)
    if (!want) {
      out.push(`${m.path}@${m.version}: not in go.sum`)
      continue
    }
    const dir = join(modcache, `${goEscape(m.path)}@${m.version}`)
    if (!existsSync(dir)) {
      out.push(`${m.path}@${m.version}: not in the module cache`)
      continue
    }
    const got = dirHash(dir, `${m.path}@${m.version}`)
    if (got !== want) out.push(`${m.path}@${m.version}: is ${got}, go.sum has ${want}`)
  }
  return out
}

/** The packages `go list -deps` starts from for that target. */
export const goPackages = (ios) => (ios ? ['.'] : ['./...'])

/** The environment `go list` runs in for the target a binary is built for. */
export function goTarget(ios, base = process.env) {
  return ios
    ? { ...base, GOFLAGS: '-mod=readonly -tags=ios', GOPROXY: 'off', CGO_ENABLED: '1', GOOS: 'ios', GOARCH: 'arm64' }
    : { ...base, GOFLAGS: '-mod=readonly', GOPROXY: 'off', CGO_ENABLED: '0', GOOS: 'darwin', GOARCH: 'arm64' }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const mod = resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '.')
  const ios = process.argv.includes('--ios')
  const env = goTarget(ios)
  const listed = execFileSync('go', ['list', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{if .Replace}}{{.Replace.Path}} {{.Replace.Version}}{{else}}{{.Path}} {{.Version}}{{end}}{{end}}{{end}}', ...goPackages(ios)], { cwd: mod, env, encoding: 'utf8' })
  const modules = [...new Set(listed.split('\n').map((l) => l.trim()).filter((l) => l && !l.endsWith(' ')))].map((l) => {
    const [path, version] = l.split(' ')
    return { path, version }
  })
  const modcache = execFileSync('go', ['env', 'GOMODCACHE'], { cwd: mod, env, encoding: 'utf8' }).trim()
  const diff = moduleDifferences(modules, goSum(readFileSync(join(mod, 'go.sum'), 'utf8')), modcache)
  if (diff.length) {
    for (const d of diff) console.error(`gomod: ${d}`)
    process.exit(1)
  }
  console.log(`gomod: ${modules.length} modules match go.sum`)
}
