import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * On the iPad Finanzas brought the whole app down: the pulse asked to write «2026-11-31» (October's 31st against
 * November) and WebKit throws where Chromium rolls the day over. A day that does not exist is never asked for, and a
 * date that is not one is written as nothing instead of throwing.
 */

const { pulseDay } = await import('../src/finanzas/charts-time.ts')
const fmt = await import('../src/fmt.ts')

test('the pulse names a real day: past a short month, the same day of the month before', () => {
  assert.equal(pulseDay('2026-11', 0), '2026-11-01')
  assert.equal(pulseDay('2026-11', 29), '2026-11-30')
  assert.equal(pulseDay('2026-11', 30), '2026-10-31')
  assert.equal(pulseDay('2026-03', 30), '2026-03-31')
  assert.equal(pulseDay('2026-03', 28), '2026-03-29')
  assert.equal(pulseDay('2027-03', 28), '2027-03-29')
  assert.equal(pulseDay('2026-02', 28), '2026-01-29')
  assert.equal(pulseDay('2026-02', 30), '2026-01-31')
  // Every index the pulse can draw (up to the longer month) is a day of the calendar.
  for (const month of ['2026-01', '2026-02', '2026-03', '2026-04', '2026-11', '2026-12', '2028-02', '2028-03'] as const) {
    for (let i = 0; i < 31; i++) {
      const day = pulseDay(month, i)
      const [y, m, d] = day.split('-').map(Number)
      const at = new Date(Date.UTC(y!, m! - 1, d!))
      assert.equal(at.getUTCDate(), d, `${month} #${i} → ${day}`)
    }
  }
})

test('a date that is not one is written as nothing, never thrown', () => {
  const bad = new Date(Number.NaN)
  for (const name of ['day', 'dayShort', 'weekday', 'monthShort', 'monthLong', 'weekdayNarrow', 'dayMonth', 'dayShortWeek', 'clock'] as const) {
    const f = (fmt as Record<string, unknown>)[name]
    if (typeof f !== 'function') continue
    assert.doesNotThrow(() => (f as (d: Date) => string)(bad), name)
    assert.equal(typeof (f as (d: Date) => string)(bad), 'string', name)
  }
  assert.doesNotThrow(() => fmt.dayShort('no es una fecha'))
})
