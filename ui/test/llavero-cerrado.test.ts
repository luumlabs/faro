import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearDeviceSession, readDeviceSession, sessionKey, writeDeviceSession } from '../src/api/device-session.ts'
import { readFileSync } from 'node:fs'

/*
 * A web view that loads while the iPhone is locked cannot read the Keychain (its items open only while unlocked).
 * That is «try again when she is back», never «this phone is not paired»: the pairing screen would stay until she
 * quit the app or paired a second device.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('a replacement commits the base and bearer together and preserves the previous session on failure', async () => {
  const records = new Map<string, string>()
  const blocked = new Set<string>()
  const unavailable = new Error('Keychain is locked')
  const items = {
    async getItem({ key }: { key: string }) {
      if (blocked.has(key)) throw unavailable
      return { value: records.get(key) ?? null }
    },
    async setItem({ key, value }: { key: string; value: string }) {
      if (blocked.has(key)) throw unavailable
      records.set(key, value)
    },
    async removeItem({ key }: { key: string }) {
      if (blocked.has(key)) throw unavailable
      records.delete(key)
    },
  }
  const first = { mode: 'tailscale', host: 'faro-mac', port: 80, name: 'Mac' } as const
  const next = { mode: 'tailscale', host: 'faro-linux', port: 80, name: 'Linux' } as const
  const original = { pairing: first, token: 'first-fixture' }
  const second = { pairing: next, token: 'second-fixture' }

  assert.equal(await readDeviceSession(items, () => first), null)
  records.set('deviceToken', original.token)
  records.set('pairing', '{')
  assert.equal(await readDeviceSession(items, () => next), null, 'damaged Keychain metadata cannot select a base from web storage')
  records.set('pairing', JSON.stringify(first))
  assert.equal(await readDeviceSession(items, () => next), null, 'an inconsistent legacy pair must be paired again')
  records.delete('pairing')
  assert.deepEqual(await readDeviceSession(items, () => first), original, 'the earliest releases kept only the base in web storage')
  assert.deepEqual(JSON.parse(records.get(sessionKey)!), original)
  assert.equal(records.has('deviceToken'), false)
  blocked.add(sessionKey)
  await assert.rejects(writeDeviceSession(items, second), unavailable)
  await assert.rejects(readDeviceSession(items, () => next), unavailable)
  blocked.clear()
  assert.deepEqual(await readDeviceSession(items, () => null), original)

  // A failed cleanup after the commit cannot mix the new bearer and the older base.
  blocked.add('deviceToken')
  await writeDeviceSession(items, second)
  assert.deepEqual(await readDeviceSession(items, () => first), second)
  await assert.rejects(clearDeviceSession(items), unavailable)
  assert.deepEqual(await readDeviceSession(items, () => first), second)
  blocked.clear()
  const direct = { token: 'direct-fixture', pairing: { mode: 'direct', host: '', port: 0, url: 'http://127.0.0.1:47820', name: 'Faro' } } as const
  await writeDeviceSession(items, direct)
  assert.deepEqual(await readDeviceSession(items, () => null), direct)
  records.set(sessionKey, '{')
  assert.equal(await readDeviceSession(items, () => first), null, 'a damaged record returns to pairing')
  await clearDeviceSession(items)
  assert.equal(await readDeviceSession(items, () => first), null)
  assert.equal(records.size, 0)
})

test('a Keychain that does not answer is told apart from a pairing that is not there', () => {
  const platform = read('src/api/platform.ts')
  assert.match(platform, /export const keychainClosed = \(e: unknown\) => !!\(e as \{ keychain\?: boolean \} \| null\)\?\.keychain/)
  assert.match(platform, /changePairing\(loadDeviceSession\)\.catch\(e => \{ throw closed\(e\) \}\)/)
})

test('boot shows the retry (not the pairing screen) and tries again when she is back in the app', () => {
  const boot = read('src/api/boot.ts')
  assert.match(boot, /platform === 'mobile' && \(savedPairing\(\) \|\| keychainClosed\(e\)\)\) \{[\s\S]{0,200}setPhase\('failed'\)/)
  assert.match(boot, /retryOnReturn\.current = phase === 'failed' \|\| phase === 'tailnet'/)
  assert.match(boot, /document\.addEventListener\('visibilitychange', visible\)/)
  assert.match(boot, /App\.addListener\('appStateChange', \(\{ isActive \}\) => isActive && back\(\)\)/)
  assert.match(boot, /document\.removeEventListener\('visibilitychange', visible\)/)
})
