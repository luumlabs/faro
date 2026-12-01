import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readDelivered } from '../src/api/notices/rules.ts'

/*
 * A push Apple took is not yet a notice the iPhone showed (APNs keeps one notification for a phone that is offline):
 * the phone confirms what it really showed, and the Mac counts the rest as shown only provisionally (A114).
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('what the Mac says was shown splits into settled ones and ones still waiting for the phone to confirm', () => {
  assert.deepEqual(readDelivered({ ids: ['ntf_a', 'ntf_b', 'apr:c'], provisional: ['ntf_b'] }), { settled: ['ntf_a', 'apr:c'], waiting: ['ntf_b'] })
})

test('an answer from a Mac without confirmations counts everything as settled, and garbage as nothing', () => {
  assert.deepEqual(readDelivered({ ids: ['ntf_a'] }), { settled: ['ntf_a'], waiting: [] })
  assert.deepEqual(readDelivered({ ids: 'x', provisional: [3] }), { settled: [], waiting: [] })
  assert.deepEqual(readDelivered(null), { settled: [], waiting: [] })
  assert.deepEqual(readDelivered({ ids: ['ntf_a', 4, null], provisional: 'ntf_a' }), { settled: ['ntf_a'], waiting: [] })
})

test('coming back, the page confirms what the phone showed before asking the Mac what was shown', () => {
  const notices = read('../src/api/notifications.ts')
  const catchUp = notices.slice(notices.indexOf('async function catchUp()'), notices.indexOf("/** A line in the window; when it is a notice's own words"))
  assert.match(catchUp, /phone\.confirmShown\(\)[\s\S]*deliveredHere\(\)/, 'confirmed first')
  // A push still unconfirmed is not announced now, but never remembered for good (it may have been lost).
  assert.match(catchUp, /for \(const id of delivered\.settled\) remember\(id\)/)
  assert.doesNotMatch(catchUp, /delivered\.waiting\)\s*remember/)
  assert.match(catchUp, /shown\.has\(id\) \|\| awaitingConfirmation\.has\(id\)/)
  // What the page itself counted as said is confirmed too: it is not offered again to the lock screen.
  assert.match(catchUp, /phone\.confirmShown\(plan\.remember\)/)
})

test('the page tells the native side which notices it has live, so a push in front is hidden only for those', () => {
  const notices = read('../src/api/notifications.ts')
  const remember = notices.slice(notices.indexOf('function remember(id: string)'), notices.indexOf('/**\n * Notices whose own words this page put'))
  assert.match(remember, /platform === 'mobile'\) phone\.handled\(\[id\]\)/)
})

test('the confirmation goes to the Mac and the native answers travel inside objects', () => {
  const iphone = read('../src/api/notices/iphone.ts')
  assert.match(iphone, /api\(\)\.post\('\/api\/push\/confirm', \{ ids \}\)/)
  // Even an empty list goes: it tells the Mac this app confirms, so its pushes are provisional from then on.
  const confirm = iphone.slice(iphone.indexOf('export async function confirmShown'), iphone.indexOf('/** The native side hides a push'))
  assert.doesNotMatch(confirm, /if \(ids\.length\)/)
  // The plugin is only called, never handed on as a promise's value.
  assert.match(iphone, /shown\(\): Promise<\{ ids: string\[\] \}>/)
  assert.match(iphone, /FaroNotices\.shown\(\)\.then\(\(r\) =>/)
})
