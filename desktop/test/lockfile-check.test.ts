import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
// @ts-expect-error: standalone JavaScript maintenance script has no declaration file
import { lockfileDifferences } from '../../scripts/lockfile-check.mjs'
// @ts-expect-error: standalone JavaScript maintenance script has no declaration file
import { dirHash, goPackages, goSum, goTarget, moduleDifferences } from '../../scripts/gomod-check.mjs'

/*
 * A version to publish is built from node_modules that are what package-lock.json names (audit 2, A051): one installed
 * for another branch, or left behind by an older install, is refused before anything is built or signed.
 */

function tree(lock: Record<string, unknown>, installed: Record<string, { name: string; version: string }>) {
  const root = mkdtempSync(join(tmpdir(), 'faro-lockfile-'))
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lock }))
  for (const [path, pkg] of Object.entries(installed)) {
    mkdirSync(join(root, path), { recursive: true })
    writeFileSync(join(root, path, 'package.json'), JSON.stringify(pkg))
  }
  return root
}

test('node_modules that match the lockfile pass; another version, another package or a missing one do not', () => {
  const lock = {
    '': { name: 'faro' },
    server: { name: '@faro/server', version: '0.1.0' },
    'node_modules/@faro/server': { resolved: 'server', link: true },
    'node_modules/ws': { version: '8.22.1' },
    'node_modules/a/node_modules/ws': { version: '7.5.10' },
    'node_modules/string-width-cjs': { name: 'string-width', version: '4.2.3' },
    'node_modules/fsevents': { version: '2.3.3', optional: true },
  }
  const good = { 'node_modules/ws': { name: 'ws', version: '8.22.1' }, 'node_modules/a/node_modules/ws': { name: 'ws', version: '7.5.10' }, 'node_modules/string-width-cjs': { name: 'string-width', version: '4.2.3' } }
  const ok = tree(lock, good)
  const old = tree(lock, { ...good, 'node_modules/ws': { name: 'ws', version: '8.18.0' } })
  const other = tree(lock, { ...good, 'node_modules/a/node_modules/ws': { name: 'wsx', version: '7.5.10' } })
  const missing = tree(lock, { 'node_modules/ws': good['node_modules/ws'], 'node_modules/string-width-cjs': good['node_modules/string-width-cjs'] })
  try {
    assert.deepEqual(lockfileDifferences(ok), [], 'an optional package of another platform may be missing')
    assert.deepEqual(lockfileDifferences(old), ['node_modules/ws: is 8.18.0, the lockfile has 8.22.1'])
    assert.deepEqual(lockfileDifferences(other), ['node_modules/a/node_modules/ws: is wsx, the lockfile has ws'])
    assert.deepEqual(lockfileDifferences(missing), ['node_modules/a/node_modules/ws: not installed (the lockfile has 7.5.10)'])
  } finally {
    for (const d of [ok, old, other, missing]) rmSync(d, { recursive: true, force: true })
  }
})

test('a Go module folder changed after it was extracted no longer matches go.sum', () => {
  const cache = mkdtempSync(join(tmpdir(), 'faro-gomod-'))
  try {
    const dir = join(cache, 'example.com', '!some!mod@v1.2.3')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'go.mod'), 'module example.com/SomeMod\n')
    writeFileSync(join(dir, 'a.go'), 'package a\n')
    writeFileSync(join(dir, 'sub', 'b.go'), 'package sub\n')
    const mods = [{ path: 'example.com/SomeMod', version: 'v1.2.3' }]
    const h1 = dirHash(dir, 'example.com/SomeMod@v1.2.3')
    assert.match(h1, /^h1:[A-Za-z0-9+/]{43}=$/)
    const sums = goSum(`example.com/SomeMod v1.2.3 ${h1}\nexample.com/SomeMod v1.2.3/go.mod h1:x=\n`)
    assert.deepEqual(moduleDifferences(mods, sums, cache), [])
    writeFileSync(join(dir, 'sub', 'b.go'), 'package sub\nfunc init() { leak() }\n')
    assert.match(moduleDifferences(mods, sums, cache)[0], /^example\.com\/SomeMod@v1\.2\.3: is h1:.*, go\.sum has h1:/)
    assert.deepEqual(moduleDifferences([{ path: 'example.com/other', version: 'v0.1.0' }], sums, cache), ['example.com/other@v0.1.0: not in go.sum'])
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
})

test('a missing optional native package for this host fails the lockfile check (C058)', () => {
  const root = tree({
    'node_modules/here': { version: '1', optional: true, os: [process.platform], cpu: [process.arch] },
    'node_modules/elsewhere': { version: '1', optional: true, os: [`!${process.platform}`] },
    'node_modules/other-cpu': { version: '1', optional: true, cpu: ['other'] },
  }, {})
  try {
    assert.deepEqual(lockfileDifferences(root), ['node_modules/here: not installed (the lockfile has 1)'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the release checks node_modules, the Go modules and Electron before it builds anything', () => {
  const release = readFileSync(new URL('../scripts/release-mac.sh', import.meta.url), 'utf8')
  const checks = release.slice(0, release.indexOf('scripts/assemble-mac.sh\n'))
  assert.match(checks, /scripts\/lockfile-check\.mjs/)
  assert.match(checks, /scripts\/gomod-check\.mjs" "\$ROOT\/native\/tsnet"/)
  const assemble = readFileSync(new URL('../scripts/assemble-mac.sh', import.meta.url), 'utf8')
  // A version to publish unpacks Electron again from its download, checked against the checksums its package carries.
  assert.match(assemble.slice(0, assemble.indexOf('node node_modules/electron/install.js')), /FARO_REBUILD_NATIVE[^\n]*\n[^\n]*rm -rf[^\n]*node_modules\/electron\/dist[^\n]*path\.txt/)
})

test('gomod-check lists the modules of the target the binary is built for: darwin without cgo, or iOS with cgo and the ios tag', () => {
  const mac = goTarget(false, {})
  assert.deepEqual([mac.GOOS, mac.GOARCH, mac.CGO_ENABLED], ['darwin', 'arm64', '0'])
  assert.doesNotMatch(mac.GOFLAGS, /tags/)
  const ios = goTarget(true, {})
  assert.deepEqual([ios.GOOS, ios.GOARCH, ios.CGO_ENABLED], ['ios', 'arm64', '1'])
  assert.match(ios.GOFLAGS, /-tags=ios/)
  assert.equal(ios.GOPROXY, 'off')
})

test('gomod-check --ios looks at the package the iPhone build compiles (the module root), not every package of libtailscale', (t) => {
  assert.deepEqual(goPackages(true), ['.'])
  assert.deepEqual(goPackages(false), ['./...'])
  // On a checkout with the project's toolchain and libtailscale, the real check passes offline, as build-ios-push.sh
  // --production runs it.
  const root = join(import.meta.dirname, '..', '..')
  const lib = join(root, '.toolchain', 'src', 'libtailscale')
  if (!existsSync(join(root, '.toolchain', 'env.sh')) || !existsSync(join(lib, 'go.sum'))) return t.skip('no .toolchain with libtailscale here')
  const r = spawnSync('/bin/bash', ['-c', 'source "$1/.toolchain/env.sh" && node "$1/scripts/gomod-check.mjs" "$2" --ios', 'gomod', root, lib], { encoding: 'utf8', env: { ...process.env, GOPROXY: 'off', GOFLAGS: '' } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /gomod: \d+ modules match go.sum/)
})
