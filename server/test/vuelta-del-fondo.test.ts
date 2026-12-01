import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resumedLine } from '../src/api/ws.ts'

/*
 * An app back from a suspension tells the Mac how long coming back took (ui/src/api/client.ts «resumed»): the log is
 * the only place where a slow return can be seen afterwards. What it says comes from a device: the line carries the
 * device's id and three bounded numbers, nothing else.
 */

test('a return is one line of the log: which device, how long away, how long to be ready, how many tries', () => {
  const phone = { kind: 'device', deviceId: 'dev_abc', name: 'iPhone de Ana\n[faro] otra línea', publicKey: null } as const
  assert.equal(resumedLine(phone, { away: 754_321, ms: 1432.6, tries: 1 }), 'resumed dev_abc: away 754 s, ready in 1433 ms, 1 tries')
  assert.equal(resumedLine({ kind: 'desktop', strong: false }, { away: 4000, ms: 90, tries: 1 }), 'resumed desktop: away 4 s, ready in 90 ms, 1 tries')
})

test('what a device sends is not trusted: only numbers, each within bounds', () => {
  const phone = { kind: 'device', deviceId: 'dev_abc', name: 'x', publicKey: null } as const
  assert.equal(resumedLine(phone, { away: 'mucho\n[faro] turn failed', ms: Number.NaN, tries: -3 }), 'resumed dev_abc: away 0 s, ready in 0 ms, 0 tries')
  assert.equal(resumedLine(phone, { away: 1e15, ms: 1e15, tries: 1e9 }), 'resumed dev_abc: away 2592000 s, ready in 600000 ms, 99 tries')
  assert.equal(resumedLine(phone, null), 'resumed dev_abc: away 0 s, ready in 0 ms, 0 tries')
})
