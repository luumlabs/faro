import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * On the iPad a chart once brought the whole app down: it asked to write «2026-11-31» (October's 31st against
 * November) and WebKit throws where Chromium rolls the day over. A date that is not one is written as nothing instead
 * of throwing.
 */

const fmt = await import('../src/fmt.ts')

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
