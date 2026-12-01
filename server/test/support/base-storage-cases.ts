import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { defaultDataDir, serverDataDir, validUnixSocket } from '../../src/host-paths.ts'
import { ServerCredentials } from '../../src/headless/credentials.ts'

test('Linux chooses its XDG database without stranding an existing standalone installation', t => {
  const home = mkdtempSync(join(tmpdir(), 'faro-xdg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { XDG_DATA_HOME: join(home, 'xdg') }
  const legacy = join(home, 'Library', 'Application Support', 'Faro')
  const target = join(env.XDG_DATA_HOME, 'faro')
  assert.equal(defaultDataDir('darwin', env, home), legacy)
  assert.equal(defaultDataDir('linux', env, home), target)
  assert.equal(defaultDataDir('linux', { XDG_DATA_HOME: 'relative' }, home), join(home, '.local/share/faro'))
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'faro.db'), '')
  assert.equal(defaultDataDir('linux', env, home), legacy)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'faro.db'), '')
  assert.equal(defaultDataDir('linux', env, home), target)
})

test('standalone Mac bases and their owner commands cannot select the desktop database through an alias', t => {
  const home = mkdtempSync(join(tmpdir(), 'faro-mac-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const desktop = defaultDataDir('darwin', {}, home)
  const isolated = join(home, 'Library/Application Support/Faro Server/data')
  assert.equal(serverDataDir('darwin', {}, home), isolated)
  assert.throws(() => serverDataDir('darwin', { FARO_DATA_DIR: desktop }, home), /Faro.app/)
  mkdirSync(desktop, { recursive: true })
  const alias = join(home, 'alias')
  symlinkSync(desktop, alias)
  assert.throws(() => serverDataDir('darwin', { FARO_DATA_DIR: join(alias, 'future/data') }, home), /Faro.app/)
  assert.equal(existsSync(join(desktop, 'future')), false)
  assert.equal(serverDataDir('darwin', { FARO_DATA_DIR: desktop + '-test' }, home), desktop + '-test')
  assert.equal(serverDataDir('linux', { FARO_DATA_DIR: isolated }, home), isolated)
})

test('Unix socket length counts bytes and reserves a terminator on Darwin and Linux', () => {
  const path = '/' + 'é'.repeat(51)
  assert.equal(validUnixSocket(path, 'darwin'), true)
  assert.equal(validUnixSocket(path + 'x', 'darwin'), false)
  assert.equal(validUnixSocket(path + 'abcd', 'linux'), true)
  assert.equal(validUnixSocket(path + 'abcde', 'linux'), false)
  assert.equal(validUnixSocket('relative', 'darwin'), false)
  assert.equal(validUnixSocket('/a\0b', 'linux'), false)
})

test('server credentials survive restarts, keep names and values private and reject a missing or wrong key', async t => {
  const home = mkdtempSync(join(tmpdir(), 'faro-cred-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, 'data'), file = join(data, 'server-secrets.sqlite'), env = { XDG_CONFIG_HOME: join(home, 'config') }
  const key = join(env.XDG_CONFIG_HOME, 'faro/server.key')
  const store = new ServerCredentials(data, env)
  assert.equal(await store.get('provider-secret-label'), undefined)
  await store.set('provider-secret-label', 'first-private-content')
  await store.set('provider-secret-label', 'changed-private-content')
  await store.set('another-private-label', '')
  store.close()
  const bytes = readFileSync(file)
  for (const secret of ['provider-secret-label', 'first-private-content', 'changed-private-content', 'another-private-label']) assert.equal(bytes.includes(secret), false)
  assert.equal(statSync(key).mode & 0o777, 0o600)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const reopened = new ServerCredentials(data, env)
  assert.equal(await reopened.get('provider-secret-label'), 'changed-private-content')
  assert.equal(await reopened.get('another-private-label'), '')
  await reopened.delete('provider-secret-label')
  reopened.close()
  const original = readFileSync(key)
  writeFileSync(key, randomBytes(32))
  assert.throws(() => new ServerCredentials(data, env))
  writeFileSync(key, original)
  const restored = new ServerCredentials(data, env)
  assert.equal(await restored.get('provider-secret-label'), undefined)
  assert.equal(await restored.get('another-private-label'), '')
  restored.close()
  rmSync(key)
  assert.throws(() => new ServerCredentials(data, env))
  assert.equal(existsSync(key), false)
})

test('restart finishes an interrupted key publication and reopens the original credentials', async t => {
  const home = mkdtempSync(join(tmpdir(), 'faro-key-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, 'data'), env = { XDG_CONFIG_HOME: join(home, 'config') }
  const dir = join(env.XDG_CONFIG_HOME, 'faro'), key = join(dir, 'server.key')
  const initial = new ServerCredentials(data, env)
  await initial.set('paired-service', 'same-secret-after-restart')
  initial.close()
  // The public name was linked and synced, but the process died before removing its staging name.
  const stage = join(dir, '.server-key-' + '1'.repeat(24))
  linkSync(key, stage)
  const unrelated = join(dir, '.server-key-' + '2'.repeat(24))
  writeFileSync(unrelated, 'independent file')
  const external = join(data, 'other-copy')
  linkSync(key, external)
  assert.throws(() => new ServerCredentials(data, env), /private 32-byte/)
  assert.ok(existsSync(external))
  rmSync(external)
  const recovered = new ServerCredentials(data, env)
  try { assert.equal(await recovered.get('paired-service'), 'same-secret-after-restart') }
  finally { recovered.close() }
  assert.equal(statSync(key).nlink, 1)
  assert.equal(existsSync(stage), false)
  assert.equal(readFileSync(unrelated, 'utf8'), 'independent file')
})

test('a key cannot be linked into the data backup or read from an exposed file', t => {
  const root = mkdtempSync(join(tmpdir(), 'faro-key-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), key = join(root, 'credential')
  mkdirSync(data, { mode: 0o700 })
  writeFileSync(key, randomBytes(32), { mode: 0o600 })
  chmodSync(key, 0o644)
  assert.throws(() => new ServerCredentials(data, { FARO_SERVER_KEY_FILE: key }))
  chmodSync(key, 0o600)
  const linked = join(data, 'key-copy')
  linkSync(key, linked)
  assert.throws(() => new ServerCredentials(data, { FARO_SERVER_KEY_FILE: key }), /private 32-byte/)
  rmSync(linked)
  symlinkSync(key, join(root, 'linked'))
  assert.throws(() => new ServerCredentials(data, { FARO_SERVER_KEY_FILE: join(root, 'linked') }))
  writeFileSync(join(data, 'inside'), randomBytes(32), { mode: 0o600 })
  assert.throws(() => new ServerCredentials(data, { FARO_SERVER_KEY_FILE: join(data, 'inside') }), /outside/)
  const store = new ServerCredentials(data, { FARO_SERVER_KEY_FILE: key })
  store.close()
})

test('authenticated encryption detects a value transplanted to a different credential', async t => {
  const root = mkdtempSync(join(tmpdir(), 'faro-credential-integrity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), env = { XDG_CONFIG_HOME: join(root, 'config') }
  const store = new ServerCredentials(data, env)
  await store.set('first', 'one')
  await store.set('second', 'two')
  store.close()
  const db = new DatabaseSync(join(data, 'server-secrets.sqlite'))
  const rows = db.prepare("SELECT id, payload FROM entries WHERE id != 'key-check'").all()
  db.prepare('UPDATE entries SET payload = ? WHERE id = ?').run(rows[0]!.payload, rows[1]!.id)
  db.close()
  const reopened = new ServerCredentials(data, env)
  const result = await Promise.allSettled([reopened.get('first'), reopened.get('second')])
  assert.equal(result.filter(entry => entry.status === 'rejected').length, 1)
  reopened.close()
})
