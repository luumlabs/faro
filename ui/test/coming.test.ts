import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DAY_LINES, dayDate, dayLines, isTomorrow } from '../src/components/coming.ts'
import type { AgendaItem } from '../src/api/today.ts'

/* «Lo que viene» in the Bitácora must stay light: a few lines a day, and the days said in her words. */

const item = (title: string): AgendaItem => ({ kind: 'event', title, at: '2026-11-12T10:00:00.000Z' })

test('a day shows a few lines and says how many more there are', () => {
  const four = ['a', 'b', 'c', 'd'].map(item)
  assert.deepEqual(dayLines(four), { shown: four, more: 0 })
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(item)
  const cut = dayLines(six)
  // The line that says «y N más» takes the place of one item: the day is never taller than DAY_LINES rows.
  assert.equal(cut.shown.length + 1, DAY_LINES)
  assert.equal(cut.shown.length + cut.more, six.length)
})

test('tomorrow is tomorrow across a month and a year, and a day formats as itself in any time zone', () => {
  assert.equal(isTomorrow('2026-11-12', new Date(2026, 10, 11, 23, 59)), true)
  assert.equal(isTomorrow('2026-11-12', new Date(2026, 10, 12, 0, 1)), false)
  assert.equal(isTomorrow('2026-12-01', new Date(2026, 10, 30, 8)), true)
  assert.equal(isTomorrow('2027-01-01', new Date(2026, 11, 31, 8)), true)
  const d = dayDate('2026-11-12')
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()], [2026, 10, 12, 12])
})
