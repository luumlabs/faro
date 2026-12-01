import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * Third audit B062: a hundred steps of one run bumped the activity version a hundred times and Hoy read /api/today and
 * /api/health/parts after each. A burst now ends in one read; the first read and her own retry are not delayed.
 */

const { afterQuiet, TODAY_QUIET_MS, TODAY_MAX_WAIT_MS } = await import('../src/api/quiet.ts')

test('a burst of events is one read at its end, and the first read goes at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let reads = 0
  const burst = {}
  let cancel = afterQuiet(() => reads++, TODAY_QUIET_MS, true, burst)
  assert.equal(reads, 1, 'the first read is not delayed')
  // A hundred steps within a second.
  for (let i = 0; i < 100; i++) {
    cancel()
    cancel = afterQuiet(() => reads++, TODAY_QUIET_MS, false, burst)
    t.mock.timers.tick(5)
  }
  assert.equal(reads, 1, 'nothing was read while the events kept coming')
  t.mock.timers.tick(TODAY_QUIET_MS)
  assert.equal(reads, 2, 'one read once it was quiet')
})

test('a run that keeps acting for a minute (an event every half second) still has Hoy read every few seconds, never only at its end', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let reads = 0
  const burst = {}
  let cancel = () => {}
  for (let i = 0; i < 120; i++) {
    cancel()
    cancel = afterQuiet(() => reads++, TODAY_QUIET_MS, false, burst)
    t.mock.timers.tick(500)
  }
  assert.ok(reads >= Math.floor(60_000 / TODAY_MAX_WAIT_MS) - 1, `${reads} reads in a minute of events`)
  assert.ok(reads <= Math.ceil(60_000 / TODAY_MAX_WAIT_MS) + 1, `${reads} reads: still far fewer than the events`)
})
