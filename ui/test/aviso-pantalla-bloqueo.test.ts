import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lockScreenStale, type LockScreenMark } from '../src/api/notices/rules.ts'

/*
 * The lock screen's registration with the Mac belongs to one pairing (audit of 13 Nov 2026): unpairing takes the
 * native copy (narrow token, notice key, background refresh) with it, and pairing again with the same Mac registers
 * the new device instead of trusting the old marker.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const now = 1_000_000
const week = 7 * 86_400_000
const mark: LockScreenMark = { at: now - 1000, host: 'mac.tail1234.ts.net', apnsToken: 'apns', device: 'hash-a' }
const stale = (over: { configured?: boolean; host?: string; last?: LockScreenMark | null; apns?: string; device?: string; at?: number } = {}) =>
  lockScreenStale({ configured: over.configured ?? true, host: over.host ?? 'mac.tail1234.ts.net' }, 'mac.tail1234.ts.net', over.last === undefined ? mark : over.last, over.apns ?? 'apns', over.device ?? 'hash-a', over.at ?? now, week)

test('a registration made under the same pairing, Mac, push token and week stands', () => {
  assert.equal(stale(), false)
})

test('pairing again with the same Mac (another device token) registers again', () => {
  assert.equal(stale({ device: 'hash-b' }), true)
  assert.equal(stale({ last: { ...mark, device: undefined } }), true, 'a marker from before the device was recorded')
})

test('the native side lost it, the Mac or the push token changed, or a week went by: again', () => {
  assert.equal(stale({ configured: false }), true)
  assert.equal(stale({ host: 'otra.tail1234.ts.net' }), true)
  assert.equal(stale({ last: null }), true)
  assert.equal(stale({ apns: 'otro' }), true)
  assert.equal(stale({ at: now + week + 1 }), true)
})

test('unpairing takes the lock screen\'s own copy of the pairing with it', () => {
  const platform = read('src/api/platform.ts')
  assert.match(platform, /await import\('\.\/notices\/iphone\.ts'\)\.then\(\(m\) => m\.forgetLockScreen\(\)\)\.catch\(\(\) => undefined\)\n\s+if \(opts\.tailnet !== 'keep'\)/)
  const iphone = read('src/api/notices/iphone.ts')
  assert.match(iphone, /forget\(\): Promise<void>/)
  assert.match(iphone, /export async function forgetLockScreen\(\)[\s\S]{0,160}localStorage\.removeItem\(SETUP_KEY\)[\s\S]{0,80}FaroNotices\.forget\(\)/)
  assert.match(iphone, /const device = await storedDeviceToken\(\)\.then\(\(t\) => \(t \? tokenHash\(t\) : undefined\), \(\) => undefined\)/)
})

test('the question buttons of notifications already delivered are registered once the questions are read, never from a timer (A192)', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  const notifications = read('../src/api/notifications.ts')
  const ready = notifications.slice(notifications.indexOf("case 'ready':"), notifications.indexOf("case 'notification': {"))
  assert.doesNotMatch(ready, /registerAskTypes/)
  assert.doesNotMatch(ready, /setTimeout\([^)]*registerAskTypes/)
  assert.match(notifications, /if \(platform === 'mobile'\) onAsksLoaded\(\(\) => void phone\.registerAskTypes\(\)\)/)
  const asks = read('../src/api/asks.ts')
  const load = asks.slice(asks.indexOf('export async function loadAsks()'), asks.indexOf('let rhythmSoon'))
  assert.ok(load.indexOf('return { asks }') < load.indexOf('for (const fn of loadedListeners) fn()'), 'after the asks are in the store')
  assert.ok(load.indexOf('for (const fn of loadedListeners) fn()') < load.indexOf('catch'), 'only when the read succeeded')
})
