import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withLocale } from './support/reloj.ts'

/*
 * Hours on her clock, of twenty-four (es-US with h23, as her Mac writes them since she set it): every hour of the
 * calendar, a journey and a line of time in it, however the model wrote it («2:05 p. m.» is «14:05»), and the column of
 * hours no wider than it was. ui/test/horas-reloj-12.test.ts is the other clock.
 */

withLocale('es-US-u-hc-h23')
const { clockText, H24 } = await import('../src/fmt.ts')
const { layoutCalendar } = await import('../src/components/chat/visual/calendar.ts')
const { routeStops } = await import('../src/components/chat/visual/route.ts')
const { marginDate } = await import('../src/components/chat/visual/read.ts')

test('her clock of twenty-four writes every hour its way, however the model wrote it', () => {
  assert.equal(H24, true)
  for (const written of ['14:05', '2:05 p. m.', '2:05 PM', '14h05', '14.05']) assert.equal(clockText(written), '14:05', written)
  assert.equal(clockText('7:45 a. m.'), '07:45')
  const stops = routeStops({ type: 'route', stops: [{ title: 'Casa', time: '5:50 a. m.' }, { title: 'La Laguna', time: '10:20 p. m.' }] } as never)
  assert.deepEqual(stops.map((s) => s.time), ['05:50', '22:20'])
  assert.equal(marginDate('2:05 p. m.', 'es', new Date(2026, 10, 23)).when, '14:05')
})

test('the calendar\'s column of hours stays as narrow as a clock of twenty-four needs', () => {
  const chart = { type: 'calendar', view: 'agenda', events: [{ date: '2026-11-24', time: '07:45', end: '10:05', title: 'Vuelo a Tenerife' }] }
  for (const [W, x] of [[320, 40], [390, 44]] as const) {
    const L = layoutCalendar(chart as never, W, 'es', '2026-11-23') as { rows: { hour?: { x: number; start: string; end?: string } }[] }
    assert.deepEqual([L.rows[0]!.hour!.x, L.rows[0]!.hour!.start, L.rows[0]!.hour!.end], [x, '07:45', '10:05'])
  }
})
