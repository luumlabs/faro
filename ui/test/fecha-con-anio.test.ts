import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ago, dayShort, stamp } from '../src/fmt.ts'

// «13 nov» for 13 Nov of last year read as today's date, and «26 dic» of last year as a date next month.
test('a date from another year says its year', () => {
  const year = new Date().getFullYear()
  assert.equal(dayShort(new Date(year, 10, 2)), '2 nov')
  assert.equal(dayShort(new Date(year - 1, 10, 13)), `13 nov ${year - 1}`)
  assert.equal(dayShort(new Date(year - 1, 11, 26)), `26 dic ${year - 1}`)
  const old = new Date(Date.now() - 400 * 86_400_000)
  assert.equal(ago(old), dayShort(old))
  assert.match(ago(old), /\d{4}$/)
  assert.match(stamp(old), new RegExp(`${old.getFullYear()} · `))
  // Within the week, and within this year, nothing changes.
  assert.doesNotMatch(ago(new Date(Date.now() - 2 * 86_400_000)), /\d{4}/)
})
