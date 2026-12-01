import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { passWorkingRoot, preparePassPackage } from '../src/pass-package.ts'

const key = Buffer.from('synthetic extension public key').toString('base64')
const id = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)))
const expected = { id, version: '1.43.0' }
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-pass-copy-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'signed-extension'), profile = join(dir, 'profile'), outside = join(dir, 'outside')
  for (const path of [source, profile, outside, join(source, '_metadata'), join(source, 'assets')]) mkdirSync(path)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ key, version: expected.version }))
  writeFileSync(join(source, 'worker.js'), 'synthetic worker v1')
  writeFileSync(join(source, 'assets', 'icon.svg'), '<svg/>')
  writeFileSync(join(source, '_metadata', 'verified_contents.json'), 'signed metadata')
  writeFileSync(join(profile, 'existing-session'), 'KEEP SESSION')
  writeFileSync(join(outside, 'private'), 'DO NOT TOUCH')
  return { dir, source, profile, outside }
}

test('a loader may delete unpacked metadata without changing any signed source bytes or session data', async t => {
  const f = fixture(t), manifest = readFileSync(join(f.source, 'manifest.json'))
  chmodSync(join(f.source, '_metadata', 'verified_contents.json'), 0o444)
  const copy = await preparePassPackage(f.source, f.profile, expected)
  assert.notEqual(copy.directory, f.source)
  assert.ok(copy.directory.startsWith(passWorkingRoot(f.profile) + '/'))
  assert.deepEqual(readFileSync(join(copy.directory, 'manifest.json')), manifest)
  const loadExtension = async (directory: string) => { rmSync(join(directory, '_metadata', 'verified_contents.json')); return { id } }
  assert.equal((await loadExtension(copy.directory)).id, id)
  assert.equal(readFileSync(join(f.source, '_metadata', 'verified_contents.json'), 'utf8'), 'signed metadata')
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'KEEP SESSION')
  await copy.dispose(); await copy.dispose()
  assert.equal(existsSync(copy.directory), false)
  assert.deepEqual(readFileSync(join(f.source, 'manifest.json')), manifest)
})

test('every load is fresh; corrupted earlier working assets are never reused', async t => {
  const f = fixture(t), first = await preparePassPackage(f.source, f.profile, expected)
  writeFileSync(join(first.directory, 'worker.js'), 'modified by a previous runtime')
  rmSync(join(first.directory, '_metadata', 'verified_contents.json'))
  const second = await preparePassPackage(f.source, f.profile, expected)
  assert.notEqual(first.directory, second.directory); assert.equal(first.digest, second.digest)
  assert.equal(readFileSync(join(second.directory, 'worker.js'), 'utf8'), 'synthetic worker v1')
  assert.ok(existsSync(join(second.directory, '_metadata', 'verified_contents.json')))
  await second.dispose(); assert.ok(existsSync(first.directory)); await first.dispose()
})

test('an audited version upgrade gets its own complete assets and preserves the manifest identity and profile', async t => {
  const f = fixture(t), first = await preparePassPackage(f.source, f.profile, expected)
  writeFileSync(join(f.source, 'manifest.json'), JSON.stringify({ key, version: '1.44.0' }))
  writeFileSync(join(f.source, 'worker.js'), 'synthetic worker v2')
  const second = await preparePassPackage(f.source, f.profile, { id, version: '1.44.0' })
  assert.notEqual(first.directory, second.directory); assert.notEqual(first.digest, second.digest)
  assert.equal(JSON.parse(readFileSync(join(second.directory, 'manifest.json'), 'utf8')).key, key)
  assert.equal(readFileSync(join(first.directory, 'worker.js'), 'utf8'), 'synthetic worker v1')
  assert.equal(readFileSync(join(second.directory, 'worker.js'), 'utf8'), 'synthetic worker v2')
  await first.dispose(); assert.ok(existsSync(second.directory)); await second.dispose()
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'KEEP SESSION')
})

test('concurrent loads cannot read partial assets or interfere with another working copy', async t => {
  const f = fixture(t), copies = await Promise.all(Array.from({ length: 5 }, () => preparePassPackage(f.source, f.profile, expected)))
  assert.equal(new Set(copies.map(c => c.directory)).size, 5); assert.equal(new Set(copies.map(c => c.digest)).size, 1)
  rmSync(join(copies[0]!.directory, '_metadata', 'verified_contents.json'))
  for (const copy of copies.slice(1)) assert.ok(existsSync(join(copy.directory, '_metadata', 'verified_contents.json')))
  await Promise.all(copies.map(c => c.dispose()))
  assert.deepEqual(readdirSync(passWorkingRoot(f.profile)), [])
})

for (const kind of ['file', 'directory', 'root'] as const) test(`source ${kind} symlinks are rejected without traversing them`, async t => {
  const f = fixture(t)
  const link = kind === 'root' ? join(f.dir, 'linked-source') : join(f.source, 'linked')
  symlinkSync(kind === 'file' ? join(f.outside, 'private') : kind === 'root' ? f.source : f.outside, link)
  await assert.rejects(preparePassPackage(kind === 'root' ? link : f.source, f.profile, expected))
  assert.equal(readFileSync(join(f.outside, 'private'), 'utf8'), 'DO NOT TOUCH')
  const cache = passWorkingRoot(f.profile)
  if (existsSync(cache)) assert.deepEqual(readdirSync(cache), [])
})

for (const level of ['runtime', 'extension'] as const) test(`a pre-existing ${level} cache symlink is never followed`, async t => {
  const f = fixture(t), runtime = join(f.profile, 'runtimes')
  if (level === 'extension') mkdirSync(runtime, { mode: 0o755 })
  symlinkSync(f.outside, level === 'runtime' ? runtime : passWorkingRoot(f.profile))
  await assert.rejects(preparePassPackage(f.source, f.profile, expected))
  assert.deepEqual(readdirSync(f.outside), ['private'])
})

test('cleanup never follows a substituted working-copy symlink into another profile', async t => {
  const f = fixture(t), copy = await preparePassPackage(f.source, f.profile, expected)
  rmSync(copy.directory, { recursive: true }); symlinkSync(f.outside, copy.directory)
  await copy.dispose()
  assert.equal(existsSync(copy.directory), false)
  assert.equal(readFileSync(join(f.outside, 'private'), 'utf8'), 'DO NOT TOUCH')
})

test('cleanup refuses an exchanged ancestor and never removes another session', async t => {
  const f = fixture(t), copy = await preparePassPackage(f.source, f.profile, expected)
  const root = passWorkingRoot(f.profile)
  rmSync(root, { recursive: true }); symlinkSync(f.outside, root)
  await copy.dispose()
  assert.equal(readFileSync(join(f.outside, 'private'), 'utf8'), 'DO NOT TOUCH')
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'KEEP SESSION')
})

test('wrong identity/version and a shared writable cache are rejected before loading', async t => {
  const f = fixture(t)
  await assert.rejects(preparePassPackage(f.source, f.profile, { ...expected, version: '2.0.0' }))
  await assert.rejects(preparePassPackage(f.source, f.profile, { ...expected, id: 'a'.repeat(32) }))
  mkdirSync(passWorkingRoot(f.profile), { recursive: true, mode: 0o755 })
  chmodSync(passWorkingRoot(f.profile), 0o755)
  await assert.rejects(preparePassPackage(f.source, f.profile, expected))
  assert.deepEqual(readdirSync(passWorkingRoot(f.profile)), [])
})

test('the working copy sits where no box can write, the terminal’s in «Automático» included; the old place was open to it', async t => {
  // Chromium reads the copy's files each time a page of Pass loads: code a box could add there would run inside Pass.
  const { SANDBOX_EXEC, sandboxProfile } = await import('../../server/src/tools/seatbelt.ts')
  if (!existsSync(SANDBOX_EXEC)) return t.skip('no sandbox-exec on this Mac')
  const f = fixture(t), copy = await preparePassPackage(f.source, f.profile, expected)
  t.after(() => copy.dispose())
  const work = join(f.dir, 'Faro', 'Trabajo', 'agt_1')
  mkdirSync(work, { recursive: true })
  const profile = sandboxProfile({ workDir: work, dataDir: f.profile, home: f.dir, network: 'none', scope: 'home', ports: [47820] })
  const write = (file: string) => spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', 'printf "injected" >> "$1"', 'sh', file], { encoding: 'utf8' })
  const worker = join(copy.directory, 'worker.js')
  assert.notEqual(write(worker).status, 0)
  assert.equal(readFileSync(worker, 'utf8'), 'synthetic worker v1')
  assert.notEqual(write(join(copy.directory, 'new.js')).status, 0)
  assert.equal(existsSync(join(copy.directory, 'new.js')), false)
  // The same box could write where the copies used to live (<data>/runtime-extensions).
  const old = join(f.profile, 'runtime-extensions', 'proton-pass', '1.43.0-x')
  mkdirSync(old, { recursive: true })
  assert.equal(write(join(old, 'worker.js')).status, 0)
})

test('startup sweeps abandoned copies and links while preserving live copies and other profiles', async t => {
  const { sweepPassPackages } = await import('../src/pass-package.ts')
  const f = fixture(t), live = await preparePassPackage(f.source, f.profile, expected), root = passWorkingRoot(f.profile)
  const stale = join(root, '1.0.0-abandoned'), link = join(root, 'old-link')
  mkdirSync(stale, { mode: 0o700 }); writeFileSync(join(stale, 'old-code.js'), 'synthetic')
  symlinkSync(f.outside, link)
  await sweepPassPackages(f.profile)
  assert.deepEqual(readdirSync(root), [live.directory.split('/').at(-1)])
  assert.equal(readFileSync(join(f.outside, 'private'), 'utf8'), 'DO NOT TOUCH')
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'KEEP SESSION')
  await live.dispose(); await sweepPassPackages(f.profile)
  assert.deepEqual(readdirSync(root), [])
})
