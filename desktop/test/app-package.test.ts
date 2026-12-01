import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error: standalone JavaScript maintenance script has no declaration file
import { appPackage } from '../scripts/app-package.mjs'
import { carriedKeys, publicKeysFrom } from '../src/update-core.ts'

test('the app carries every release key and repo: a key rotation (publicKeys) reaches the installed copies', () => {
  const pkg = { faro: { updates: { repos: ['o/releases', 'o/app'], repo: 'o/releases', publicKey: 'NEW', publicKeys: ['OLD', 'NEW'], appStore: { appId: '' } } } }
  const inside = appPackage(pkg, '1.2.3', '7')
  assert.deepEqual(inside.faro, { build: 7, updates: { repos: ['o/releases', 'o/app'], repo: 'o/releases', publicKeys: ['OLD', 'NEW'], publicKey: 'NEW' } })
  assert.equal(inside.version, '1.2.3')
  assert.equal(inside.main, 'dist/main.cjs')
  // What desktop/package.json carries today travels whole.
  const real = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  const ours = appPackage(real, '0.0.0', '1').faro.updates
  assert.deepEqual(ours.repos, real.faro.updates.repos ?? [])
  assert.equal(ours.publicKey, real.faro.updates.publicKey)
  // Nothing that is not a string list gets in.
  assert.deepEqual(appPackage({ faro: { updates: { repos: 'x', publicKeys: [1, ' ', 'K'] } } }, '1', '1').faro.updates, { repos: [], repo: '', publicKeys: ['K'], publicKey: '' })
})

test('the packaged app gives its updater the real release key (package.json sets only publicKey)', () => {
  const desktop = join(import.meta.dirname, '..')
  const real = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'))
  const key = real.faro.updates.publicKey
  assert.ok(key, 'desktop/package.json carries faro.updates.publicKey')
  // Built the way assemble-mac.sh builds it: the script itself, plain node, from desktop/.
  const dir = mkdtempSync(join(tmpdir(), 'faro-app-package-'))
  try {
    const out = join(dir, 'package.json')
    execFileSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', 'scripts/app-package.mjs', out, '0.0.0', '1'], { cwd: desktop })
    const u = JSON.parse(readFileSync(out, 'utf8')).faro.updates
    // What updater.ts config() reads, and what builds before carriedKeys read.
    for (const keys of [publicKeysFrom(carriedKeys(u)), publicKeysFrom(u.publicKeys ?? u.publicKey)]) {
      assert.equal(keys.length, 1)
      assert.equal(keys[0].export({ format: 'der', type: 'spki' }).toString('base64'), key)
    }
    assert.deepEqual(carriedKeys(u), [key])
    for (const r of [...(real.faro.updates.repos ?? []), real.faro.updates.repo]) assert.ok(u.repos.includes(r))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('carriedKeys joins publicKeys and publicKey, once each, strings only', () => {
  assert.deepEqual(carriedKeys({ publicKeys: [], publicKey: 'K' }), ['K'])
  assert.deepEqual(carriedKeys({ publicKeys: ['OLD', 'NEW', 1, ' '], publicKey: 'NEW' }), ['OLD', 'NEW'])
  assert.deepEqual(carriedKeys({ publicKeys: 'X' }), [])
  assert.deepEqual(carriedKeys(undefined), [])
})

test('the isolated storage preload is built and included in the actual ASAR staging copy list', async () => {
  const { createRequire } = await import('node:module')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const require = createRequire(import.meta.url)
  const esbuild = require('esbuild')
  const asar = require('@electron/asar')
  const desktop = join(import.meta.dirname, '..')
  const folder = mkdtempSync(join(tmpdir(), 'faro-storage-package-'))
  try {
    const stage = join(folder, 'stage')
    mkdirSync(join(folder, 'dist'), { recursive: true })
    mkdirSync(join(stage, 'dist'), { recursive: true })
    const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'))
    const build = pkg.scripts.build.split(' && ').find((line: string) => line.startsWith('esbuild src/browser-storage-preload.ts '))
    assert.ok(build, 'the packaged app must build the isolated preload')
    assert.match(build, /--outfile=dist\/browser-storage-preload\.cjs/)
    const copies = readFileSync(join(desktop, 'scripts/assemble-mac.sh'), 'utf8').split('\n').filter(line => line.startsWith('cp dist/'))
    // Execute the real list that assembles the signed application, on synthetic artifacts only.
    for (const line of copies) for (const file of line.split(' ').filter(word => word.startsWith('dist/'))) writeFileSync(join(folder, file), 'synthetic artifact')
    esbuild.buildSync({ entryPoints: [join(desktop, 'src/browser-storage-preload.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: join(folder, 'dist/browser-storage-preload.cjs') })
    execFileSync('/bin/bash', ['-c', 'set -e\n' + copies.join('\n')], { cwd: folder, env: { ...process.env, STAGE: stage } })
    const archive = join(folder, 'app.asar')
    await asar.createPackage(stage, archive)
    const code = asar.extractFile(archive, 'dist/browser-storage-preload.cjs').toString()
    assert.match(code, /faro:storage-baseline/)
    assert.match(code, /localStorage\.length/)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
