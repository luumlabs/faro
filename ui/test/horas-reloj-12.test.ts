import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withLocale } from './support/reloj.ts'

/*
 * Hours on a clock of twelve (es-US: «2:05 p. m.»), as other people's Macs write them: the calendar, a journey and a line
 * of time write every hour that way, whichever way the model wrote it, and the calendar's column of hours is as wide as
 * its widest hour, so none is cut at the edge or runs into the thread. ui/test/horas-reloj-24.test.ts is her clock.
 */

withLocale('es-US')
const { clockText, H24 } = await import('../src/fmt.ts')
const { layoutCalendar } = await import('../src/components/chat/visual/calendar.ts')
const { routeStops } = await import('../src/components/chat/visual/route.ts')
const { marginDate } = await import('../src/components/chat/visual/read.ts')
const { textWidth } = await import('../src/components/chat/visual/geometry.ts')

/** An hour as read aloud, whatever spaces and dots the locale's data puts in «p. m.» («p.m.», «p. m.»). */
const said = (s: string) => s.replace(/[  ]/g, ' ').replace(/([ap])\.\s?m\./, '$1. m.')

test('a clock of twelve writes every hour its way, however the model wrote it; what is not an hour stays as written', () => {
  assert.equal(H24, false)
  for (const written of ['14:05', '2:05 p. m.', '2:05 PM', '14h05', '14.05']) assert.equal(said(clockText(written)), '2:05 p. m.', written)
  assert.equal(said(clockText('00:15')), '12:15 a. m.')
  for (const words of ['Semana 1', 'al mediodía', '9:00–10:30', '3']) assert.equal(clockText(words), words)
})

test('the calendar\'s hours are hers, and their column as wide as the widest of them, in a list of 320 and of 390', () => {
  const chart = { type: 'calendar', view: 'agenda', events: [{ date: '2026-11-24', time: '07:45', end: '10:05', title: 'Vuelo a Tenerife' }, { date: '2026-11-24', time: '22:20', title: 'Cena con Lucía' }] }
  for (const W of [320, 390]) {
    const L = layoutCalendar(chart as never, W, 'es', '2026-11-23') as { kind: string; rows: { hour?: { x: number; start: string; end?: string }; dot: { x: number } }[] }
    assert.equal(L.kind, 'agenda')
    assert.deepEqual(L.rows.map((r) => said(r.hour!.start)), ['7:45 a. m.', '10:20 p. m.'])
    assert.equal(said(L.rows[0]!.hour!.end!), '10:05 a. m.')
    for (const r of L.rows) {
      // Written right-aligned at its x: it begins inside the sheet, and ends before the thread.
      const widest = Math.max(textWidth(r.hour!.start, 12.5), r.hour!.end ? textWidth(r.hour!.end, 11.5) : 0)
      assert.ok(r.hour!.x - widest >= 0, `${r.hour!.start} at ${r.hour!.x}`)
      assert.ok(r.hour!.x < r.dot.x - 4, 'the hour ends before the thread')
    }
  }
})

test('a journey\'s and a line of time\'s hours are hers too, and a line of time keeps an hour whole on its line', () => {
  const stops = routeStops({ type: 'route', stops: [{ title: 'Casa', time: '05:50' }, { title: 'La Laguna', time: '10:20 p. m.' }] } as never)
  assert.deepEqual(stops.map((s) => said(s.time!)), ['5:50 a. m.', '10:20 p. m.'])
  const at = marginDate('22:20', 'es', new Date(2026, 10, 23))
  assert.equal(said(at.when), '10:20 p. m.')
  assert.equal(at.dated, true, 'kept whole on its line, as a date')
  assert.deepEqual(marginDate('Semana 1', 'es', new Date(2026, 10, 23)), { when: 'Semana 1', today: false, current: false, dated: false })
})
