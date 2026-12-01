import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { calTone, CELL_TYPE, dayLines, layoutCalendar, localIso, MONTH_GUTTER, WEEK_COLUMNS_FROM, wrapLines, wrapWhole, type AgendaCalendarLayout, type CalendarRow, type MonthCalendarLayout, type WeekCalendarLayout } from '../src/components/chat/visual/calendar.ts'
import { calendarHits } from '../src/components/chat/visual/chart-hits.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import type { CalendarChart } from '../src/components/chat/visual/types.ts'
import { EMPTY } from '../src/components/explore/state.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The calendar (components/chat/visual/calendar.ts, chat/plot/Calendar.tsx), by what is seen of it:
 *   - a day is a line of hours, as the Bitácora's: the hour on the right of a narrow column, a drop of paint for each
 *     thing (and a thread to join them, only where a day has several), the title in sans and the place small under it;
 *     what has no hour says «todo el día» and leaves the hour column empty; a day with nothing keeps its name, faint,
 *     days with nothing in a row are one line, and a week with nothing is one;
 *   - today is the only day marked: a brush under its name, a ring of the light round its number in the month;
 *   - the light is for a warning only: «accent» is ink, so a sheet of birthdays is not a sheet on fire;
 *   - the month is a sheet with a hairline between its weeks: a number for each day, a blot of paint for each thing (up to
 *     three, then how many more) right after the number, never against the next day's, and, where there is room, the
 *     first thing written whole (three lines, a long word broken between syllables); each week as tall as its fullest day;
 *   - the sheet's own caption is only there when the piece's title does not already say it;
 *   - a week is a list under 640 px and seven columns from there; no title is cut while there is room to wrap it, and no
 *     word is cut, it is broken between syllables;
 *   - nothing is a box: no rectangle anywhere, no filter, no arc.
 */

const TODAY = '2026-11-23'

const WEEK: CalendarChart = {
  type: 'calendar',
  view: 'week',
  start: '2026-11-23',
  events: [
    { date: '2026-11-23', time: '09:30', end: '10:30', title: 'Revisión semanal', place: 'Sala Norte', tone: 'accent' },
    { date: '2026-11-23', time: '14:00', title: 'Comida con Marta y Leo', tone: 'good' },
    { date: '2026-11-25', time: '07:45', title: 'Vuelo a Tenerife', place: 'Terminal 4', tone: 'warning' },
    { date: '2026-11-25', title: 'Entrega de la documentación del viaje', tone: 'bad' },
  ],
}
const MONTH: CalendarChart = { ...WEEK, view: 'month', start: '2026-11' }
const AGENDA: CalendarChart = { ...WEEK, view: 'agenda' }

const week = (c: CalendarChart, W: number, today = TODAY) => layoutCalendar(c, W, 'es', today) as WeekCalendarLayout
const month = (c: CalendarChart, W: number, today = TODAY) => layoutCalendar(c, W, 'es', today) as MonthCalendarLayout
const agenda = (c: CalendarChart, W: number, today = TODAY) => layoutCalendar(c, W, 'es', today) as AgendaCalendarLayout
const day = (L: MonthCalendarLayout, n: number) => L.cells.find((c) => c.day === n && c.inMonth)!
/** The words of a piece of SVG, in the order they are written. */
const words = (svg: string) => svg.replace(/<[^>]+>/g, '\n').split('\n').map((w) => w.trim()).filter(Boolean)
/** The same title put back together from its lines: a broken word joins again. */
const joined = (lines: string[]) => lines.join(' ').replace(/- /g, '')

async function plot() {
  return (await load<{ CalendarPlot: (p: unknown) => unknown; CalendarLight: (p: unknown) => unknown }>('src/chat/plot/Calendar.tsx')) as { CalendarPlot: never; CalendarLight: never }
}

// ── A day as a line of hours ─────────────────────────────────────────────────────────────────────────────

test('a thing with an hour has it on the right of the hour column, its end under it only when it ends later', () => {
  const L = week(WEEK, 350)
  const [review, lunch] = L.blocks
  assert.equal(review!.hour!.start, '09:30')
  assert.equal(review!.hour!.end, '10:30')
  assert.equal(review!.hour!.anchor, 'end', 'right-aligned, as the Bitácora\'s hours')
  assert.ok(review!.hour!.endBase! > review!.hour!.base, 'the end is under the start')
  assert.equal(lunch!.hour!.end, undefined)
  const backwards = week({ ...WEEK, events: [{ date: '2026-11-23', time: '10:00', end: '09:00', title: 'Al revés' }] }, 350)
  assert.equal(backwards.blocks[0]!.hour!.end, undefined, 'an end before the start is not an end')
})

test('what has no hour says «todo el día» under its name and leaves the hour column empty', () => {
  const L = week(WEEK, 350)
  const wholeDay = L.blocks.find((b) => b.event.title.startsWith('Entrega'))!
  assert.equal(wholeDay.hour, undefined)
  assert.deepEqual(wholeDay.subLines, ['todo el día'])
  assert.ok(wholeDay.subBase > wholeDay.base, 'under the title')
  const placed = L.blocks.find((b) => b.event.title.startsWith('Vuelo'))!
  assert.deepEqual(placed.subLines, ['Terminal 4'], 'a thing with an hour has only its place under it')
  // With a place too, both are written under the name.
  const both = week({ ...WEEK, events: [{ date: '2026-11-23', title: 'Congreso', place: 'Madrid' }] }, 350)
  assert.deepEqual(both.blocks[0]!.subLines, ['todo el día · Madrid'])
})

test('the drops sit between the hours and the words, one for each thing, and a thread joins them only where a day has several', () => {
  for (const L of [week(WEEK, 350), agenda(AGENDA, 350), week(WEEK, 280)]) {
    const rows = L.kind === 'week' ? L.blocks : L.rows
    for (const r of rows) {
      assert.ok(r.hour === undefined || r.hour.x < r.dot.x, 'the hour is left of the thread')
      assert.ok(r.dot.x < r.textX, 'the words are right of it')
      assert.ok(r.dot.y < r.base && r.dot.y > r.base - 10, 'the drop is at the first line of its title')
    }
    const heads = L.kind === 'week' ? L.days : L.groups
    for (const h of heads) {
      const mine = rows.filter((r) => r.event.date === h.date)
      if (mine.length < 2) {
        assert.equal(h.thread, undefined, mine.length ? 'a day with one thing has only its drop: the thread is what joins things' : 'a day with nothing has no thread')
        continue
      }
      assert.ok(h.thread!.y0 < mine[0]!.dot.y && h.thread!.y1 > mine.at(-1)!.dot.y, 'the thread runs from before the first drop to past the last')
      assert.ok(h.thread!.y1 <= mine.at(-1)!.y + mine.at(-1)!.h, 'and stays in the last row')
    }
  }
})

test('a row is a whole line she can touch: 44 tall at least, the width of the sheet, one under another with nothing between', () => {
  for (const W of [280, 350, 480, 592]) {
    const L = week(WEEK, W)
    for (const r of L.blocks) {
      assert.ok(r.h >= 44, `${W}px: a row is ${r.h} tall`)
      assert.equal(r.x, 0)
      assert.equal(r.w, W)
    }
    for (const [i, r] of L.blocks.entries()) {
      const next = L.blocks[i + 1]
      if (next && next.dayIndex === r.dayIndex) assert.equal(next.y, r.y + r.h, `${W}px: the rows of a day touch`)
    }
  }
})

test('the place goes under the title, however many lines the title takes', () => {
  const long = { date: '2026-11-23', time: '10:00', title: 'Reunión de seguimiento del proyecto con el equipo de diseño y producto', place: 'Auditorio del Palacio de Congresos, planta baja, sala 3' }
  const L = agenda({ ...AGENDA, events: [long] }, 350)
  const r = L.rows[0]!
  assert.equal(joined(r.titleLines), long.title, 'the whole title')
  assert.ok(r.titleLines.length >= 2)
  assert.equal(joined(r.subLines), long.place, 'the whole place')
  assert.ok(r.subBase >= r.base + (r.titleLines.length - 1) * r.lead.title + 14, 'under the last line of the title')
  assert.ok(r.y + r.h >= r.subBase + (r.subLines.length - 1) * r.lead.sub, 'inside its row')
})

test('a lone day with nothing keeps only its faint name, days with nothing in a row are one line, a week with nothing is one', () => {
  // Monday and Wednesday have things, Tuesday is alone between them, Thursday to Sunday are four in a row.
  const L = week(WEEK, 350)
  assert.deepEqual(L.days.map((d) => d.name), ['Lunes', 'Martes', 'Miércoles', 'Jueves'])
  const [, tuesday, , run] = L.days
  assert.equal(tuesday!.empty, true)
  assert.deepEqual([tuesday!.quiet, tuesday!.span, tuesday!.thread], [undefined, undefined, undefined], 'a lone empty day says no words')
  assert.deepEqual([run!.empty, run!.date, run!.span, run!.quiet], [true, '2026-11-26', { name: 'domingo', when: '29' }, 'nada apuntado'], '«Jueves 26 – domingo 29», and what it says')
  assert.ok(L.blocks.every((b) => !['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'].includes(b.event.date)))
  assert.equal(L.empty, undefined)
  // Today keeps its own marked line even when it is empty: it is not swallowed by a run.
  const lonely = week({ ...WEEK, events: [{ date: '2026-11-25', time: '10:00', title: 'Peluquería' }] }, 350)
  assert.deepEqual(lonely.days.map((d) => d.name), ['Lunes', 'Martes', 'Miércoles', 'Jueves'])
  assert.deepEqual(lonely.days.map((d) => d.ring !== undefined), [true, false, false, false])
  assert.equal(lonely.days[0]!.quiet, undefined, 'today, empty, says no words either')
  assert.equal(lonely.days[1]!.span, undefined, 'and the day after it is alone')
  // The week with nothing is one line, in Faro's own words; «Sin eventos» is nowhere.
  const none = week({ ...WEEK, events: [] }, 350)
  assert.deepEqual(none.days, [])
  assert.deepEqual(none.blocks, [])
  assert.equal(none.empty?.words, 'Nada apuntado esta semana')
  assert.ok(none.H < 80, 'one line, not seven')
  // Things outside the week do not make it a busy one.
  assert.ok(week({ ...WEEK, events: [{ date: '2026-12-24', title: 'Nochebuena' }] }, 350).empty)
})

test('the day she opens under the month says so when it has nothing: she asked about it', () => {
  const opened = dayLines(day(month(MONTH, 350), 24), 350)!
  assert.deepEqual([opened.head.empty, opened.head.quiet], [true, 'nada apuntado'])
  const tight = dayLines(day(month(MONTH, 350), 26), 200)!
  assert.ok(tight.head.quietAt && tight.head.quietAt.base > tight.head.base, 'where there is no room beside the name, the words go under it')
  assert.ok(tight.H > tight.head.quietAt!.base, 'and the sheet is tall enough for them')
})

// ── The sheet's own caption ─────────────────────────────────────────────────────────────────────────────────

test('the sheet leaves out its own caption when the title of the piece already says it; says only the year when that is what is missing; keeps all of it when not', () => {
  const m = (title: string | undefined, start = '2026-11', t = TODAY) => month({ ...MONTH, title, start }, 592, t).title
  assert.equal(m(undefined), 'Noviembre de 2026', 'no title of the piece: the sheet says it')
  assert.equal(m('Noviembre'), undefined, 'the title names the month and the year is this one')
  assert.equal(m('Los gastos de noviembre'), undefined, 'in a sentence')
  assert.equal(m('NOVIEMBRE'), undefined, 'in capitals')
  assert.equal(m('Mi mes'), 'Noviembre de 2026', 'a title that does not name it')
  assert.equal(m('Noviembre', '2027-11'), '2027', 'another year than this one, not in the title: the sheet says only the year, the month is not said twice')
  assert.equal(m('Noviembre de 2027', '2027-11'), undefined, 'the year written in the title')
  assert.equal(m('Mayor', '2026-05'), 'Mayo de 2026', '«mayo» is a month, «mayor» is not')
  assert.equal(m('Septiembre', '2026-09'), undefined, 'a month with a letter that has no accent in the title')
  const w = (title: string | undefined, start = '2026-12-07') => week({ ...WEEK, title, start, events: [] }, 350).title
  assert.equal(w(undefined), '7 dic – 13 dic 2026')
  assert.equal(w('Del 7 al 13 de diciembre'), undefined, 'both ends of the week, with their month')
  assert.equal(w('Del 7 al 13'), '7 dic – 13 dic 2026', 'without the month it does not say where the week is')
  assert.equal(w('Del 7 de diciembre'), '7 dic – 13 dic 2026', 'one end only')
  assert.equal(w('Una semana tranquila'), '7 dic – 13 dic 2026')
  assert.equal(w('Del 30 de noviembre al 6 de diciembre', '2026-11-30'), undefined, 'a week over two months, each said')
  assert.equal(w('Del 30 al 6 de diciembre', '2026-11-30'), '30 nov – 6 dic 2026', 'only one of its two months')
  assert.equal(w('Del 28 de diciembre al 3 de enero', '2026-12-28'), '2026 – 2027', 'over a New Year the second year is not this one and the title does not write it: only the years are missing')
  assert.equal(w('Esa semana', '2026-12-28'), '28 dic 2026 – 3 ene 2027', 'a title that does not say the week: the whole caption, with both years')
  assert.equal(w('Del 28 de diciembre de 2026 al 3 de enero de 2027', '2026-12-28'), undefined)
  // English: a month starts with a capital, «may» is not May.
  const en = (title: string) => (layoutCalendar({ ...MONTH, title, start: '2026-05' }, 592, 'en', TODAY) as MonthCalendarLayout).title
  assert.equal(en('May'), undefined)
  assert.equal(en('What may happen'), 'May 2026')
})

test('without its caption the sheet starts higher, and everything still lands where it is drawn', () => {
  for (const W of [350, 592]) {
    const [withIt, without] = [month(MONTH, W), month({ ...MONTH, title: 'Noviembre' }, W)]
    assert.ok(without.H < withIt.H - 20, `${W}px: the month is shorter`)
    assert.ok(without.grid.y0 < withIt.grid.y0)
    assert.ok(without.weekdayBase < without.grid.y0 && without.weekdayBase > 8, 'the weekday names still sit over their line')
    const frame = calendarHits(without)!
    const c = day(without, 14)
    assert.deepEqual(frame.hits.at(c.x + 3, c.y + 3), { k: 'cell', r: c.r, c: c.c })
  }
  const [a, b] = [week({ ...WEEK, start: '2026-11-23' }, 350), week({ ...WEEK, title: 'Del 23 al 29 de noviembre' }, 350)]
  assert.equal(b.title, undefined)
  assert.ok(b.days[0]!.base < a.days[0]!.base - 20, 'the list starts higher')
  assert.ok(week({ ...WEEK, title: 'Del 23 al 29 de noviembre' }, 760).days[0]!.base < week(WEEK, 760).days[0]!.base - 20, 'and so do the seven columns')
  assert.ok(week({ ...WEEK, title: 'Del 23 al 29 de noviembre', events: [] }, 350).H < week({ ...WEEK, events: [] }, 350).H)
})

// ── Today ────────────────────────────────────────────────────────────────────────────────────────────────

test('today is the only day marked, as in the month: a ring round its number, in a list, in columns and in the agenda', () => {
  for (const L of [week(WEEK, 350), week(WEEK, 760)]) {
    assert.deepEqual(L.days.filter((d) => d.today).map((d) => d.date), [TODAY])
    assert.deepEqual(L.days.filter((d) => d.ring).map((d) => d.date), [TODAY])
    // Round the number, after the name: «Lunes ⃝23», its digits where `when` writes them.
    const head = L.days.find((d) => d.ring)!
    assert.equal(head.when.slice(head.ring!.at, head.ring!.at + head.ring!.len), '23')
    assert.ok(head.ring!.cx > head.x + 30 && head.ring!.cy < head.base && head.ring!.r >= 10)
  }
  const A = agenda(AGENDA, 350)
  assert.deepEqual(A.groups.filter((g) => g.ring).map((g) => g.date), [TODAY])
  const g = A.groups.find((x) => x.ring)!
  assert.equal(g.when.slice(g.ring!.at, g.ring!.at + g.ring!.len), '23', 'the number inside «23 de noviembre»')
  assert.deepEqual(week(WEEK, 350, '2026-11-25').days.filter((d) => d.ring).map((d) => d.date), ['2026-11-25'])
  assert.equal(week(WEEK, 350, '2026-12-01').days.filter((d) => d.ring).length, 0, 'a week that does not hold today marks nothing')
})

test('today in the month is the one number with a ring, and only the month that holds it has one', () => {
  const L = month(MONTH, 350)
  assert.deepEqual(L.cells.filter((c) => c.ring).map((c) => c.date), [TODAY])
  const ring = day(L, 23).ring!
  assert.deepEqual([ring.cx, ring.cy], [day(L, 23).num!.cx, day(L, 23).num!.cy], 'round its number')
  assert.ok(ring.r * 2 < day(L, 23).w && ring.r * 2 < day(L, 23).h, 'inside its day')
  assert.equal(month(MONTH, 350, '2026-12-01').cells.filter((c) => c.ring).length, 0)
})

test('today is read from the clock where she is, not in UTC', () => {
  assert.equal(localIso(new Date(2026, 10, 23, 23, 59)), '2026-11-23')
  assert.equal(localIso(new Date(2026, 10, 24, 0, 1)), '2026-11-24')
})

// ── The month ────────────────────────────────────────────────────────────────────────────────────────────

test('a day of the month has a blot of paint for each thing, up to three, then how many more, each in its thing\'s tone', () => {
  const events = [
    ...Array.from({ length: 5 }, (_, i) => ({ date: '2026-11-14', title: `Cita ${i}`, ...(i === 0 ? { tone: 'good' as const } : i === 1 ? { tone: 'bad' as const } : {}) })),
    { date: '2026-11-17', title: 'Dentista', tone: 'warning' as const },
  ]
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events }, 592)
  assert.deepEqual(day(L, 14).blots.map((b) => b.tone), [1, 3, 4], 'sea, rose and sand, in the order of the day')
  assert.equal(day(L, 14).more, 2)
  assert.deepEqual(day(L, 17).blots.map((b) => b.tone), [2])
  assert.equal(day(L, 17).more, 0)
  assert.equal(day(L, 20).blots.length, 0)
  for (const c of L.cells) assert.equal(c.blots.length + c.more, c.events.length, `day ${c.day}`)
})

test('the days of other months are left empty: no number, no blots', () => {
  const L = month(MONTH, 350)
  const blanks = L.cells.filter((c) => !c.inMonth)
  assert.equal(blanks.length, L.rows * 7 - 30)
  for (const c of blanks) assert.deepEqual([c.num, c.blots, c.said, c.ring], [undefined, [], undefined, undefined])
  assert.equal(day(L, 1).c, 6, '1 November 2026 is a Sunday')
})

test('on a phone the month is only numbers and blots; from 520 px a day writes its first thing, whole, or nothing', () => {
  const phone = month(MONTH, 350)
  assert.equal(phone.compact, true)
  assert.ok(phone.cells.every((c) => !c.said))
  const events = [
    { date: '2026-11-17', title: 'Comida con Marta', tone: 'good' as const },
    { date: '2026-11-17', title: 'Vuelo a Tenerife con una escala larguísima en Madrid' },
    { date: '2026-11-18', title: 'Dentista' },
    { date: '2026-11-19', title: 'Una reunión de seguimiento con el equipo de diseño y producto' },
    { date: '2026-11-20', title: 'Supercalifragilísticoespialidosísimo' },
  ]
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events }, 592)
  assert.equal(L.compact, false)
  assert.deepEqual(day(L, 17).said!.lines, ['Comida con', 'Marta'], 'the first one only')
  assert.deepEqual(day(L, 18).said!.lines, ['Dentista'])
  assert.equal(day(L, 19).said, undefined, 'a title the day cannot hold in three lines is not cut: the day only has its blot')
  assert.equal(day(L, 20).said, undefined, 'nor is a word that would need more lines than it has')
  for (const c of L.cells) if (c.said) assert.equal(joined(c.said.lines), c.events[0]!.title)
})

test('a day writes up to three lines of 11.5 px, a long word broken between syllables; the 30th\'s deadline and Rosalía are written, not left to a drop', () => {
  assert.ok(CELL_TYPE.size >= 11.5, 'the house floor for the small type of a chart is 11 px')
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events: [
    { date: '2026-11-30', title: 'Fin del plazo de la declaración', tone: 'bad' },
    { date: '2026-11-05', title: 'Concierto de Rosalía' },
    { date: '2026-11-10', title: 'Revisión del seguimiento' },
    { date: '2026-11-11', title: 'Reunión de seguimiento del proyecto con diseño' },
  ] }, 592)
  assert.deepEqual(day(L, 30).said!.lines, ['Fin del', 'plazo de la', 'declaración'], 'three lines')
  assert.deepEqual(day(L, 5).said!.lines, ['Concierto', 'de Rosalía'])
  // «seguimiento» is a hair wider than the room of a day: it is broken where its syllable ends, with a hyphen, not cut.
  assert.deepEqual(day(L, 10).said!.lines.slice(0, 2), ['Revisión del', 'seguimien-'])
  assert.equal(joined(day(L, 10).said!.lines), 'Revisión del seguimiento')
  assert.equal(day(L, 11).said, undefined, 'five lines would be needed: only its blot, and the day opens when she touches it')
  assert.ok(L.cells.every((c) => !c.said || c.said.lines.length <= 3))
  assert.deepEqual(wrapWhole('Supercalifragilísticoespialidosísimo', 11.5, 64, 3), undefined)
  assert.deepEqual(wrapWhole('seguimiento', 11.5, 64, 2), ['seguimien-', 'to'])
  assert.deepEqual(wrapWhole('', 11.5, 64, 3), undefined)
  assert.equal(wrapWhole('Dentista', 11.5, 64, 1)!.join(), 'Dentista')
})

test('everything a day writes is inside it, at every width', () => {
  const titles = ['Comida con Marta y Leo', 'Dentista', 'Vuelo a Tenerife', 'Ana llega', 'Cena', 'Yoga', 'Pago del alquiler', 'Cumple de Leo']
  const events = titles.flatMap((title, i) => [{ date: `2026-11-${String(10 + (i % 3)).padStart(2, '0')}`, title }, { date: '2026-11-14', title: `Otra ${i}` }])
  for (const W of [280, 320, 350, 440, 519, 520, 592, 720, 900, 1100]) {
    const L = month({ type: 'calendar', view: 'month', start: '2026-11', events }, W)
    for (const c of L.cells) {
      if (!c.inMonth) continue
      const inside = (x: number, y: number, what: string) => assert.ok(x >= c.x - 0.5 && x <= c.x + c.w + 0.5 && y >= c.y && y <= c.y + c.h, `${W}px: ${what} of day ${c.day} is outside it`)
      for (const b of c.blots) {
        inside(b.x - b.r, b.y, 'a blot')
        inside(b.x + b.r, b.y + b.r, 'a blot')
        assert.ok(b.r >= 3, 'a blot is big enough to be painted')
      }
      const countW = c.more ? textWidth(`+${c.more}`, 11) : 0
      if (c.moreAt) inside(c.moreAt.x + countW, c.moreAt.base, 'the count')
      for (const [k, line] of (c.said?.lines ?? []).entries()) {
        inside(c.said!.x + textWidth(line, CELL_TYPE.size), c.said!.base + k * c.said!.lead + 3, 'a line')
        if (!L.compact) assert.ok(c.said!.x + textWidth(line, CELL_TYPE.size) <= c.x + c.w - CELL_TYPE.gutter + 0.5, `${W}px: a line of day ${c.day} leaves no room before the next day`)
      }
      // The blots never touch each other, nor the number, nor the count.
      for (const [i, b] of c.blots.entries()) if (i) assert.ok(b.x - c.blots[i - 1]!.x >= b.r + c.blots[i - 1]!.r - 0.01, `${W}px: the blots of day ${c.day} touch`)
      if (!L.compact && c.blots.length) assert.ok(c.blots[0]!.x - c.blots[0]!.r >= c.num!.x + c.num!.w + 1, `${W}px: the blots of day ${c.day} touch its number`)
      if (c.moreAt && c.blots.length) assert.ok(c.moreAt.x >= c.blots.at(-1)!.x + c.blots.at(-1)!.r + 3, `${W}px: the count of day ${c.day} touches its blots`)
      if (!L.compact && c.moreAt && !c.blots.length) assert.ok(c.moreAt.x >= c.num!.x + c.num!.w + 1, `${W}px: the count of day ${c.day} touches its number`)
      // In a wide month, a gutter stays empty at the right of every day.
      if (!L.compact) assert.ok(Math.max(c.blots.length ? c.blots.at(-1)!.x + c.blots.at(-1)!.r : 0, c.moreAt ? c.moreAt.x + countW : 0) <= c.x + c.w - MONTH_GUTTER + 0.5, `${W}px: day ${c.day} reaches into its gutter`)
    }
  }
})

test('in a wide month the blots stand right after their own number, never nearer to the next day\'s', () => {
  const busy = [
    ...Array.from({ length: 5 }, (_, i) => ({ date: '2026-11-14', title: `Cita ${i}` })),
    ...Array.from({ length: 9 }, (_, i) => ({ date: '2026-11-17', title: `Otra ${i}` })),
    { date: '2026-11-03', title: 'Dentista', tone: 'good' as const },
    { date: '2026-11-12', title: 'Reunión' },
    { date: '2026-11-23', title: 'Hoy' },
    { date: '2026-11-23', title: 'Y más' },
    { date: '2026-11-24', title: 'Uno' },
    { date: '2026-11-24', title: 'Dos' },
    { date: '2026-11-24', title: 'Tres' },
  ]
  for (const W of [520, 560, 592, 720, 820, 1000, 1152]) {
    const L = month({ type: 'calendar', view: 'month', start: '2026-11', events: busy }, W)
    for (const c of L.cells) {
      if (!c.inMonth || !c.blots.length) continue
      const numRight = c.num!.x + c.num!.w
      const first = c.blots[0]!
      const gap = first.x - first.r - numRight
      assert.ok(gap >= 5 && gap <= 6.5 + (c.ring ? c.ring.r - c.num!.w / 2 : 0), `${W}px: day ${c.day}: its first blot is ${gap.toFixed(1)} px after its number`)
      // Whatever it draws is nearer to its own number than to the number of the next day (8 px into it).
      for (const b of c.blots) assert.ok(b.x - b.r - numRight < c.x + c.w + 8 - (b.x + b.r), `${W}px: a blot of day ${c.day} sits nearer to the next day`)
      assert.ok(first.x < c.x + c.w / 2 + 8, `${W}px: day ${c.day} starts its blots at the left half of its day`)
    }
  }
  // Where three blots and a count do not fit even at the smallest, fewer blots say the rest.
  const narrow = month({ type: 'calendar', view: 'month', start: '2026-11', events: busy }, 520)
  assert.deepEqual([day(narrow, 14).blots.length + day(narrow, 14).more, day(narrow, 17).blots.length + day(narrow, 17).more], [5, 9])
  assert.ok(day(narrow, 14).blots.length >= 1 && day(narrow, 14).more >= 1, 'blots and a count')
  assert.equal(day(month({ type: 'calendar', view: 'month', start: '2026-11', events: busy }, 592), 14).blots.length, 3, 'with room, three')
})

test('each week of the month is as tall as its fullest day needs, and the sheet has a hairline between its weeks', async () => {
  const events = [
    { date: '2026-11-03', title: 'Dentista' },
    { date: '2026-11-30', title: 'Fin del plazo de la declaración', tone: 'bad' as const },
    { date: '2026-11-05', title: 'Concierto de Rosalía' },
  ]
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events }, 592)
  const heights = [...new Set(L.cells.map((c) => `${c.r}:${c.h}`))].map((k) => k.split(':').map(Number) as [number, number])
  assert.equal(new Set(L.cells.filter((c) => c.r === 4).map((c) => c.h)).size, 1, 'the days of a week are as tall as each other')
  const rowH = (r: number) => heights.find(([row]) => row === r)![1]
  assert.ok(rowH(5) > rowH(1) && rowH(1) > rowH(0) - 1, 'the week of three lines is taller than the one of two, which is not shorter than one with nothing written')
  assert.ok(rowH(0) <= 52 && rowH(2) <= 52, 'a week of numbers stays low')
  assert.ok(rowH(5) >= 34 + 2 * CELL_TYPE.lead + 11 - 1, 'three lines fit under their number')
  assert.deepEqual(L.grid.ys, L.grid.ys.map((_, k) => L.grid.y0 + L.cells.filter((c) => c.c === 0 && c.r < k).reduce((n, c) => n + c.h, 0)), 'the hairlines are where the weeks end')
  assert.equal(L.H, Math.ceil(L.grid.ys.at(-1)! + 6))
  for (const c of L.cells) assert.equal(c.y, L.grid.ys[c.r], 'a day starts at its week\'s hairline')
  const { CalendarPlot } = await plot()
  const svg = html(createElement(CalendarPlot, { L, label: 'Noviembre' }))
  const hairlines = [...svg.matchAll(/<line [^>]*class="(base|grid)"[^>]*y1="([\d.]+)"/g)]
  assert.equal(hairlines.length, L.rows + 1, 'one under the weekday names, one between weeks, one closing')
  assert.equal(hairlines[0]![1], 'base')
  assert.deepEqual(hairlines.slice(1).map((m) => m[1]), new Array(L.rows).fill('grid'))
  assert.deepEqual(hairlines.map((m) => Number(m[2])), L.grid.ys)
  assert.doesNotMatch(svg, /<rect/, 'no cell is a box')
  // A phone's month has all its weeks alike.
  assert.equal(new Set(month(MONTH, 350).cells.map((c) => c.h)).size, 1)
})

test('a day of the month lands where it is touched, and the light falls on its number', () => {
  const L = month(MONTH, 350)
  const frame = calendarHits(L)!
  const c = day(L, 25)
  assert.deepEqual(frame.hits.at(c.x + c.w - 2, c.y + c.h - 2), { k: 'cell', r: c.r, c: c.c })
  assert.equal(frame.hits.at(day(L, 1).x - 40, day(L, 1).y), undefined)
  const blank = L.cells.find((x) => !x.inMonth)!
  assert.equal(frame.hits.at(blank.x + 3, blank.y + 3), undefined, 'a day of another month is not lit')
  const a = frame.hits.anchor({ k: 'cell', r: c.r, c: c.c })
  assert.deepEqual([a.x, a.y], [c.num!.cx, c.num!.cy])
  assert.deepEqual(frame.hits.step({ k: 'cell', r: day(L, 30).r, c: day(L, 30).c }, 'next'), undefined, 'the month ends where its days do')
})

test('a touch finds its day by the hairlines when the weeks are not all as tall', () => {
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events: [{ date: '2026-11-30', title: 'Fin del plazo de la declaración' }, { date: '2026-11-05', title: 'Concierto de Rosalía' }] }, 592)
  const frame = calendarHits(L)!
  for (const c of L.cells) {
    if (!c.inMonth) continue
    assert.deepEqual(frame.hits.at(c.x + c.w / 2, c.y + 1), { k: 'cell', r: c.r, c: c.c }, `day ${c.day}, at its top`)
    assert.deepEqual(frame.hits.at(c.x + 1, c.y + c.h - 1), { k: 'cell', r: c.r, c: c.c }, `day ${c.day}, at its bottom`)
    const a = frame.hits.anchor({ k: 'cell', r: c.r, c: c.c })
    assert.deepEqual([a.box!.y0, a.box!.y1], [c.y, c.y + c.h], 'the box of the day is its own')
  }
  const last = L.grid.ys.at(-1)!
  assert.equal(frame.hits.at(10, last + 0.5), undefined, 'below the last hairline nothing is lit')
  assert.equal(frame.hits.at(10, L.grid.y0 - 1), undefined, 'nor above the first')
  assert.equal(frame.hits.at(L.W + 5, L.grid.y0 + 5), undefined, 'nor beyond the sheet')
})

test('a phone\'s month of few things writes them under the sheet, day by day, as the agenda does; a wide month, or a full one, does not', async () => {
  const L = month(MONTH, 350)
  assert.ok(L.compact)
  assert.deepEqual(L.list!.heads.map((h) => [h.name, h.when]), [['Lunes', '23 de noviembre'], ['Miércoles', '25 de noviembre']])
  assert.deepEqual(L.list!.rows.map((r) => [r.event.title, r.hour?.start ?? '']), [['Revisión semanal', '09:30'], ['Comida con Marta y Leo', '14:00'], ['Entrega de la documentación del viaje', ''], ['Vuelo a Tenerife', '07:45']])
  assert.ok(L.list!.heads[0]!.ring, 'today has its ring there too')
  // It is drawn under the month whatever she has touched, and a day she picks opens nothing more.
  const { CalendarLight } = await plot()
  const under = html(createElement(CalendarLight, { L, seen: EMPTY }))
  assert.match(under, /class="plot pc pc-under pc-list"/)
  for (const w of ['Revisión semanal', 'Vuelo a Tenerife', '07:45']) assert.ok(words(under).includes(w), w)
  const picked = html(createElement(CalendarLight, { L, seen: { ...EMPTY, picked: [{ k: 'cell', r: day(L, 25).r, c: day(L, 25).c }] } }))
  assert.equal((picked.match(/pc-under/g) ?? []).length, 1, 'the list, and no day opened over it')
  // A wide month writes each day's first thing in it; a month with more than a few has its blots, and a day opens on a tap.
  assert.equal(month(MONTH, 592).list, undefined)
  const seven = { ...MONTH, events: Array.from({ length: 7 }, (_, i) => ({ date: `2026-11-${String(2 + i * 3).padStart(2, '0')}`, title: `Pago ${i + 1}` })) }
  assert.equal(month(seven, 350).list, undefined)
})

test('a day picked is opened under the month as a line of hours, with its words for a heading', () => {
  const L = month(MONTH, 350)
  const opened = dayLines(day(L, 23), 350)!
  assert.equal(opened.head.name, 'Lunes')
  assert.equal(opened.head.when, '23 de noviembre')
  assert.ok(opened.head.ring, 'today, even there')
  assert.deepEqual(opened.rows.map((r) => r.event.title), ['Revisión semanal', 'Comida con Marta y Leo'])
  assert.ok(opened.rows.every((r) => r.hour))
  assert.ok(opened.H > opened.rows.at(-1)!.y)
  const quiet = dayLines(day(L, 24), 350)!
  assert.equal(quiet.head.quiet, 'nada apuntado')
  assert.deepEqual(quiet.rows, [])
  assert.equal(dayLines(L.cells.find((c) => !c.inMonth)!, 350), undefined)
})

// ── The week: a list, or seven columns ───────────────────────────────────────────────────────────────────

test('a week is a list by day under 640 px, and seven columns from there', () => {
  assert.equal(WEEK_COLUMNS_FROM, 640)
  for (const W of [280, 320, 480, 592, 639]) assert.equal(week(WEEK, W).stacked, true, `${W}px`)
  for (const W of [640, 700, 900]) assert.equal(week(WEEK, W).stacked, false, `${W}px`)
})

test('at 592 px (the Mac\'s column) every title of the week is read whole, and so in the list at 280', () => {
  for (const W of [592, 280]) {
    const L = week(WEEK, W)
    assert.deepEqual(
      L.blocks.map((b) => joined(b.titleLines)),
      ['Revisión semanal', 'Comida con Marta y Leo', 'Entrega de la documentación del viaje', 'Vuelo a Tenerife'],
    )
    for (const b of L.blocks) assert.ok(!b.titleLines.some((l) => l.includes('…')), b.titleLines.join(' '))
  }
})

test('in seven columns each day is a column with its own thread, and its letters are as large as the longest word lets them be', () => {
  const L = week(WEEK, 760)
  assert.equal(L.days.length, 7)
  const cw = 760 / 7
  for (const b of L.blocks) {
    const d = b.dayIndex
    assert.ok(b.x >= d * cw - 0.5 && b.x + b.w <= (d + 1) * cw + 0.5, 'a thing is inside its day')
    assert.ok(b.hour === undefined || b.hour.anchor === 'start', 'the hour is above the title, from the left')
    assert.ok(b.dot.x < b.textX)
  }
  for (const d of L.days) {
    if (d.thread) assert.ok(d.thread.x >= L.days.indexOf(d) * cw && d.thread.x < (L.days.indexOf(d) + 1) * cw)
    else if (!L.blocks.some((b) => b.event.date === d.date)) assert.deepEqual([d.empty, d.quiet, d.span], [true, undefined, undefined], 'a column with nothing keeps its faint name and says no words')
    else assert.equal(L.blocks.filter((b) => b.event.date === d.date).length, 1, 'a column with one thing has no thread: only its drop')
  }
  // «documentación» is the longest word: the letters shrink until it fits its column, and it is not cut.
  const wholeDay = L.blocks.find((b) => b.event.title.startsWith('Entrega'))!
  assert.equal(joined(wholeDay.titleLines), 'Entrega de la documentación del viaje')
  assert.ok(L.type!.title < 13.5, 'the letters are a step smaller')
  const wide = week(WEEK, 1100)
  assert.equal(wide.type!.title, 13.5, 'with room, the largest')
  assert.ok(wide.blocks.length === L.blocks.length)
})

// ── Titles are never cut for want of a line ─────────────────────────────────────────────────────────────

test('a title fills its lines like a paragraph, and the last is not a lone short word', () => {
  assert.deepEqual(wrapLines('Comida con Marta', 15, 400, 3), ['Comida con Marta'])
  const lines = wrapLines('Revisión semanal con el equipo de producto', 15, 265, 4)
  assert.deepEqual(lines, ['Revisión semanal con el equipo', 'de producto'], 'the orphan «producto» takes «de» with it')
  const three = wrapLines('Paella en casa de los abuelos con toda la familia y los primos que vengan de fuera', 15, 250, 4)
  assert.equal(joined(three), 'Paella en casa de los abuelos con toda la familia y los primos que vengan de fuera')
  assert.ok(three.every((l) => textWidth(l, 15) <= 250), 'every line fits')
  assert.notEqual(three.at(-1), 'fuera')
})

test('a word wider than its line is broken between syllables with a hyphen, never cut; only past the last line is the text cut', () => {
  const lines = wrapLines('Entrega de la documentación del viaje', 11.5, 77, 8)
  assert.deepEqual(lines, ['Entrega de la', 'documenta-', 'ción del viaje'])
  assert.equal(joined(lines), 'Entrega de la documentación del viaje')
  assert.ok(lines.every((l) => textWidth(l, 11.5) <= 77))
  const cut = wrapLines('Una reunión larguísima con muchísimas personas de varios equipos distintos', 15, 120, 2)
  assert.equal(cut.length, 2)
  assert.ok(cut[1]!.endsWith('…'), 'two lines were not enough')
  assert.ok(textWidth(cut[1]!, 15) <= 120)
  assert.deepEqual(wrapLines('   ', 15, 100, 2), [])
})

test('in the list and the agenda a long title takes the lines it needs and the row grows with it, down to 280 px', () => {
  const long = 'Reunión de seguimiento del proyecto con el equipo de diseño y producto'
  for (const W of [280, 350, 480]) {
    const events = [{ date: '2026-11-23', time: '10:00', title: long, place: 'Sala Norte' }, { date: '2026-11-23', time: '12:00', title: 'Café' }]
    for (const L of [week({ ...WEEK, events }, W), agenda({ ...AGENDA, events }, W)]) {
      const rows = L.kind === 'week' ? L.blocks : L.rows
      const [first, second] = rows
      assert.equal(joined(first!.titleLines), long, `${L.kind} at ${W}`)
      assert.ok(first!.titleLines.length > second!.titleLines.length)
      assert.ok(first!.h > second!.h)
      assert.equal(second!.y, first!.y + first!.h, 'the next one starts below')
    }
  }
})

// ── The drawing ──────────────────────────────────────────────────────────────────────────────────────────

/** What a drawn calendar must never have: a box, a filter, a picture, an arc. */
function plain(svg: string, what: string) {
  assert.doesNotMatch(svg, /<rect|<foreignObject|<image\b|<script|<filter|url\((?!#)/, `${what}: no box, no filter, nothing from outside`)
  for (const d of [...svg.matchAll(/ d="([^"]*)"/g)].map((m) => m[1]!)) assert.doesNotMatch(d, /[Aa]/, `${what}: no arc command`)
}

test('a list is drawn with its hours, its thread, a painted drop for each thing, its words, and only today\'s ring; no boxes', async () => {
  const { CalendarPlot } = await plot()
  const svg = html(createElement(CalendarPlot, { L: week(WEEK, 350), label: '4 eventos' }))
  plain(svg, 'week')
  assert.match(svg, /role="img"[^>]*aria-label="4 eventos"|aria-label="4 eventos"[^>]*role="img"/)
  const text = words(svg)
  for (const w of ['23 nov – 29 nov 2026', 'Lunes', '23', '09:30', '10:30', 'Revisión semanal', 'Sala Norte', 'Comida con Marta y Leo', 'todo el día', 'Terminal 4']) assert.ok(text.includes(w), `«${w}» is written`)
  assert.equal(text.filter((w) => w === 'Sin eventos').length, 0, 'the stock phrase of an empty calendar is nowhere')
  assert.deepEqual(text.filter((w) => /^(Martes|Jueves)$/.test(w)), ['Martes', 'Jueves'], 'a lone empty day is only its name; four in a row are one line')
  assert.ok(text.includes('– domingo') && text.includes('26') && text.includes('29') && text.includes('nada apuntado'), '«Jueves 26 – domingo 29», and what it says')
  assert.equal(text.filter((w) => w === 'nada apuntado').length, 1, 'said once, for the run')
  assert.equal((svg.match(/class="pc-ring"/g) ?? []).length, 1, 'only today is marked, by its ring')
  assert.equal((svg.match(/class="pp-wash pc-blot s2 pc-sun"/g) ?? []).length, 1, 'over a small wash of the light, as in the month')
  assert.equal((svg.match(/class="pc-thread"/g) ?? []).length, 2, 'a thread for each day that has several things to join')
  assert.equal((svg.match(/class="pp-wash pc-blot s\d"/g) ?? []).length, 4, 'a drop of paint for each thing, painted')
  assert.match(svg, /class="pp-body"/)
  assert.match(svg, /class="pp-pool"/)
  assert.doesNotMatch(svg, /[A-ZÁÉÍÓÚ]{4,}/, 'no word in capitals')
})

test('the month is drawn with a ring round today, blots of paint, its first things written and no boxes; the weekdays are not in capitals', async () => {
  const { CalendarPlot } = await plot()
  const events = [{ date: '2026-11-23', title: 'Comida con Lucía' }, { date: '2026-11-23', title: 'Cena' }, { date: '2026-11-24', title: 'Vuelo' }, ...Array.from({ length: 5 }, (_, i) => ({ date: '2026-11-14', title: `Cita ${i}` }))]
  const wide = html(createElement(CalendarPlot, { L: month({ type: 'calendar', view: 'month', start: '2026-11', events }, 592), label: 'Noviembre' }))
  plain(wide, 'month')
  assert.equal((wide.match(/class="pc-ring"/g) ?? []).length, 1)
  assert.equal((wide.match(/class="pp-wash pc-blot s\d"/g) ?? []).length, 2 + 1 + 3)
  const text = words(wide)
  assert.deepEqual(text.slice(0, 8), ['Noviembre de 2026', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'])
  assert.ok(text.includes('+2'), 'the day with five says how many are more than the blots')
  assert.ok(text.includes('Comida con'), 'its first thing, written')
  assert.ok(!text.includes('Cena'), 'and only its first')
  const phone = html(createElement(CalendarPlot, { L: month({ type: 'calendar', view: 'month', start: '2026-11', events }, 350), label: 'Noviembre' }))
  plain(phone, 'month on a phone')
  assert.ok(!words(phone).includes('Comida con'), 'no title on a phone')
  assert.ok(words(phone).includes('+2'))
})

test('the agenda is drawn like the list, day by day, with the year only when the things span more than one', async () => {
  const { CalendarPlot } = await plot()
  const svg = html(createElement(CalendarPlot, { L: agenda(AGENDA, 350), label: 'x' }))
  plain(svg, 'agenda')
  // Today's number is written apart, with air round it for its ring: «Lunes ⃝23 de noviembre».
  const said = words(svg)
  assert.deepEqual(said.filter((w) => /de noviembre|de diciembre/.test(w)), ['de noviembre', '25 de noviembre'])
  assert.equal(said[said.indexOf('de noviembre') - 1], '23')
  const spans = agenda({ ...AGENDA, events: [{ date: '2026-12-30', title: 'A' }, { date: '2027-01-02', title: 'B' }] }, 350)
  assert.deepEqual(spans.groups.map((g) => g.when), ['30 de diciembre de 2026', '2 de enero de 2027'])
})

test('a calendar of hundreds of things is drawn with plain washes, not painted: the budget of the hand', async () => {
  const { CalendarPlot } = await plot()
  const events = Array.from({ length: 200 }, (_, i) => ({ date: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`, time: `${String(i % 24).padStart(2, '0')}:00`, title: `Cita ${i}` }))
  const svg = html(createElement(CalendarPlot, { L: agenda({ type: 'calendar', view: 'agenda', events }, 350), label: 'x' }))
  assert.doesNotMatch(svg, /pp-body/)
  assert.equal((svg.match(/class="fill pc-blot s\d"/g) ?? []).length, 200)
  plain(svg, 'agenda of 200')
})

test('the light is only for a warning: an accent is a drop of ink, good is sea, bad is rose, nothing in particular is sand', async () => {
  assert.deepEqual(['accent', 'good', 'warning', 'bad', 'neutral', undefined].map((t) => calTone(t as never)), [0, 1, 2, 3, 4, 4])
  const { CalendarPlot } = await plot()
  const tones = (svg: string) => [...svg.matchAll(/class="pp-wash pc-blot (s\d)"/g)].map((m) => m[1]).sort()
  assert.deepEqual(tones(html(createElement(CalendarPlot, { L: week(WEEK, 350), label: 'x' }))), ['s0', 's1', 's2', 's3'], 'a week: ink, sea, the light and rose, one each')
  const birthdays = { ...WEEK, events: ['23', '24', '26'].map((d) => ({ date: `2026-11-${d}`, title: 'Cumpleaños', tone: 'accent' as const })) }
  for (const L of [week(birthdays, 350), month({ ...birthdays, view: 'month', start: '2026-11' }, 592), agenda(birthdays, 350)]) {
    assert.deepEqual(tones(html(createElement(CalendarPlot, { L, label: 'x' }))), ['s0', 's0', 's0'], `${L.kind}: three accents are three drops of ink, none of them lit`)
  }
  // The month holds today's wash of light behind its ring; it is not one of the drops of the days.
  const wash = (svg: string) => (svg.match(/class="pp-wash pc-blot s2 pc-sun"/g) ?? []).length
  assert.equal(wash(html(createElement(CalendarPlot, { L: month(MONTH, 592), label: 'x' }))), 1, 'one wash of light, behind today\'s number')
  assert.equal(wash(html(createElement(CalendarPlot, { L: month(MONTH, 592, '2026-12-05'), label: 'x' }))), 0, 'a month that does not hold today has none')
  assert.equal(wash(html(createElement(CalendarPlot, { L: month(MONTH, 350), label: 'x' }))), 1, 'nor does a phone\'s')
})

// ── The light ────────────────────────────────────────────────────────────────────────────────────────────

test('what she picks is underlined by a brush of ink, with the keys it wears the ring of the lamp, a day of the month opens under it', async () => {
  const { CalendarLight } = await plot()
  // A month with more than a few things (a phone's month of few writes them all under it instead: see above).
  const more = ['2026-11-03', '2026-11-10', '2026-11-17'].map((date, i) => ({ date, title: `Clase ${i + 1}` }))
  const M = month({ ...MONTH, events: [...MONTH.events, ...more] }, 350)
  assert.equal(M.list, undefined)
  const lit = (L: ReturnType<typeof layoutCalendar>, seen: object) => html(createElement(CalendarLight, { L, seen: { ...EMPTY, ...seen } }))
  assert.equal(lit(M, {}), '', 'nothing lit, nothing drawn')
  const pick = { k: 'cell' as const, r: day(M, 23).r, c: day(M, 23).c }
  const picked = lit(M, { picked: [pick] })
  assert.match(picked, /class="pc-picked"/)
  assert.match(picked, /class="plot pc pc-under"/, 'the day is opened under the month')
  assert.ok(words(picked).includes('Revisión semanal'))
  // Each of its things says its hour there, and its end when it has one: the month itself only counts them.
  const under = picked.slice(picked.indexOf('pc-under'))
  assert.deepEqual([...under.matchAll(/class="pc-hour[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]), ['09:30', '10:30', '14:00'])
  assert.doesNotMatch(picked, /pc-focus/)
  const keyed = lit(M, { lit: { spot: pick, by: 'key' } })
  assert.match(keyed, /class="pc-focus"/)
  assert.doesNotMatch(keyed, /pc-under/, 'only what is picked opens')
  plain(picked, 'the light')
  const W = week(WEEK, 350)
  const row = lit(W, { picked: [{ k: 'cat', i: 1 }], lit: { spot: { k: 'cat', i: 2 }, by: 'key' } })
  assert.match(row, /class="pc-picked"/)
  assert.match(row, /class="pc-focus"/)
  assert.doesNotMatch(row, /pc-under/)
  const brush = /class="pc-picked"[^>]*transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)/.exec(row)
  assert.ok(brush, 'a brush')
  const target = W.blocks[1]!
  assert.ok(Number(brush![1]) >= target.textX - 3 && Number(brush![2]) > target.base, 'under the title of the thing picked')
})

test('with the keys, the ring of the lamp round a day of a wide month hugs its number: it crosses neither its blots nor the first thing written under it', async () => {
  const { CalendarLight } = await plot()
  const L = month({ type: 'calendar', view: 'month', start: '2026-11', events: [{ date: '2026-11-14', title: 'Mercadillo' }, { date: '2026-11-14', title: 'Cine' }, { date: '2026-11-14', title: 'Cena' }, { date: '2026-11-14', title: 'Paseo' }, { date: '2026-11-23', title: 'Hoy' }] }, 592)
  for (const n of [14, 23, 5]) {
    const c = day(L, n)
    const out = html(createElement(CalendarLight, { L, seen: { ...EMPTY, lit: { spot: { k: 'cell', r: c.r, c: c.c }, by: 'key' } } }))
    const d = /class="pc-focus" d="([^"]*)"/.exec(out)?.[1]
    assert.ok(d, `day ${n}: a ring`)
    const nums = (d!.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
    const xs = nums.filter((_, i) => i % 2 === 0)
    const ys = nums.filter((_, i) => i % 2 === 1)
    assert.ok(Math.min(...xs) - 0.9 >= c.x - 1, `day ${n}: the ring stays in its day, on the left`)
    if (c.blots.length) assert.ok(Math.max(...xs) + 0.9 <= c.blots[0]!.x - c.blots[0]!.r + 0.8, `day ${n}: the ring is clear of its first blot`)
    if (c.said) assert.ok(Math.max(...ys) + 0.9 <= c.said.base - 0.72 * CELL_TYPE.size + 1.2, `day ${n}: the ring is clear of the first thing written under the number`)
    assert.ok(Math.max(...xs) - Math.min(...xs) > c.num!.w + 4, 'and it goes round the number')
  }
  // On a phone the number has the room of its day, and the ring is wider.
  const phone = month(MONTH, 350)
  const c = day(phone, 25)
  const out = html(createElement(CalendarLight, { L: phone, seen: { ...EMPTY, lit: { spot: { k: 'cell', r: c.r, c: c.c }, by: 'key' } } }))
  const xs = ((/class="pc-focus" d="([^"]*)"/.exec(out)?.[1] ?? '').match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number).filter((_, i) => i % 2 === 0)
  assert.ok(Math.max(...xs) - Math.min(...xs) > 28, 'a phone\'s ring is wide')
})

test('what she picks in a list is underlined as wide as the last line of its title, with air above the place and below the words', async () => {
  const { CalendarLight } = await plot()
  const [short, long] = ['Revisión semanal con el equipo de producto', 'Reunión de seguimiento del proyecto con el equipo de diseño y producto de la tienda en línea y de la aplicación del móvil']
  for (const [W, kind, title] of [[350, 'list', short], [592, 'list', long], [760, 'columns', long]] as const) {
    const L = week({ ...WEEK, events: [{ date: '2026-11-23', time: '10:00', title, place: 'Sala Norte, planta 3' }] }, W)
    const r = L.blocks[0]!
    const size = kind === 'list' ? 15 : L.type!.title
    assert.ok(r.titleLines.length >= 2, `${kind} at ${W}: a title of several lines`)
    const out = html(createElement(CalendarLight, { L, seen: { ...EMPTY, picked: [{ k: 'cat', i: 0 }] } }))
    const m = /class="pc-picked"[^>]*transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+) ([\d.]+)\)"/.exec(out)
    assert.ok(m, `${kind} at ${W}: a stroke`)
    const [x, y, w] = [Number(m![1]), Number(m![2]), Number(m![3]) * 100]
    const last = textWidth(r.titleLines.at(-1)!, size)
    assert.ok(w >= last && w <= last + 8.6, `${kind} at ${W}: the stroke is ${w.toFixed(1)} px wide under a line of ${last.toFixed(1)}`)
    assert.ok(x <= r.textX && x + w >= r.textX + last, 'and it covers the words it is under')
    // «Revisión semanal con el equipo | de producto»: the stroke is not as long as the line above it.
    if (W === 350) assert.ok(w < textWidth(r.titleLines[0]!, size) - 60, 'not as long as the longest line: it runs under «de producto» only')
    const below = r.base + (r.titleLines.length - 1) * r.lead.title
    assert.ok(y >= below + 3, 'below the last line, not across its letters')
    const placeTop = r.subBase - 0.72 * (kind === 'list' ? 12.5 : L.type!.sub)
    assert.ok(placeTop - (y + 3.4) >= 3, `${kind} at ${W}: ${(placeTop - (y + 3.4)).toFixed(1)} px of air between the stroke and the place: it is not a rule between title and place`)
  }
})

test('a calendar sheet is explored thing by thing: the whole row is where a tap lands and the light falls on its drop', () => {
  const L = week(WEEK, 350)
  const frame = calendarHits(L)!
  const r = L.blocks[1]!
  assert.deepEqual(frame.hits.at(300, r.y + r.h / 2), { k: 'cat', i: 1 })
  assert.deepEqual(frame.hits.at(5, r.y + 6), { k: 'cat', i: 1 })
  const a = frame.hits.anchor({ k: 'cat', i: 1 })
  assert.deepEqual([a.x, a.y], [r.dot.x, r.dot.y])
  assert.deepEqual(frame.hits.step({ k: 'cat', i: 1 }, 'down'), { k: 'cat', i: 2 })
  assert.equal(frame.hits.step({ k: 'cat', i: 3 }, 'down'), undefined)
  assert.equal(calendarHits(week({ ...WEEK, events: [] }, 350)), undefined, 'a week with nothing has nothing to light')
})

test('in the chat a calendar is one explorable sheet that lights its own days; with nothing to light it is only the picture', async () => {
  const { Plot } = await load<{ Plot: (p: unknown) => unknown }>('src/chat/Chart.tsx')
  for (const chart of [WEEK, MONTH, AGENDA]) {
    for (const width of [280, 350, 760]) {
      const out = html(createElement(Plot as never, { chart, locale: 'es', width }))
      assert.match(out, /data-plot="sheet"/, `${chart.view} at ${width}`)
      assert.equal((out.match(/class="ex-surface"/g) ?? []).length, 1, 'one tab stop')
      assert.match(out, /role="img"/, 'and still a picture with its label')
      // The kit's own light has a clip; the calendar's drawing, a box or a filter never.
      assert.doesNotMatch(/<svg class="plot pc[\s\S]*?<\/svg>/.exec(out)![0], /<rect|<filter/)
    }
  }
  const nothing = html(createElement(Plot as never, { chart: { ...WEEK, events: [] }, locale: 'es', width: 350 }))
  assert.doesNotMatch(nothing, /ex-surface/)
  assert.match(nothing, /Nada apuntado esta semana/)
  assert.doesNotMatch(nothing, /Sin eventos/)
})

// ── Any week, any month, any width ───────────────────────────────────────────────────────────────────────

let seed = 20261123
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
const WORDS = ['Comida', 'con', 'Marta', 'Leo', 'Ana', 'Vuelo', 'a', 'Tenerife', 'Dentista', 'Reunión', 'de', 'seguimiento', 'Cena', 'Pago', 'alquiler', 'Supercalifragilístico', 'viaje', 'Faro', 'documentación', 'internacionalización']

test('200 random calendars at every width: titles whole, everything inside the sheet, no row over another', () => {
  for (let k = 0; k < 200; k++) {
    const events = Array.from({ length: 1 + Math.floor(rnd() * 14) }, () => ({
      date: `2026-11-${String(1 + Math.floor(rnd() * 28)).padStart(2, '0')}`,
      ...(rnd() < 0.5 ? { time: `${String(Math.floor(rnd() * 24)).padStart(2, '0')}:30`, ...(rnd() < 0.4 ? { end: '23:59' } : {}) } : {}),
      title: Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(WORDS)).join(' '),
      ...(rnd() < 0.3 ? { place: Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(WORDS)).join(' ') } : {}),
    }))
    for (const W of [280, 320, 400, 480, 592, 640, 720, 900]) {
      for (const view of ['month', 'week', 'agenda'] as const) {
        const L = layoutCalendar({ type: 'calendar', view, start: view === 'week' ? '2026-11-16' : '2026-11', events }, W, 'es', TODAY)
        const what = `calendar ${k} ${view} at ${W}`
        if (L.kind === 'month') {
          for (const c of L.cells) {
            assert.equal(c.blots.length + c.more, c.events.length, what)
            if (c.said) assert.equal(joined(c.said.lines), c.events[0]!.title.replace(/\s+/g, ' ').trim(), `${what}: a title written is whole`)
            assert.ok(c.y + c.h <= L.H && c.x + c.w <= W + 0.5, what)
          }
          continue
        }
        const rows: CalendarRow[] = L.kind === 'week' ? L.blocks : L.rows
        for (const r of rows) {
          assert.ok(r.x >= 0 && r.x + r.w <= W + 0.5 && r.y >= 0 && r.y + r.h <= L.H, `${what}: a row is outside the sheet`)
          assert.ok(r.titleLines.length >= 1, what)
          const whole = joined(r.titleLines) === r.event.title.replace(/\s+/g, ' ').trim()
          assert.ok(whole || r.titleLines.at(-1)!.endsWith('…'), `${what}: a title is whole, or cut at the end with an ellipsis: ${r.titleLines.join(' | ')}`)
          const last = r.subLines.length ? r.subBase + (r.subLines.length - 1) * r.lead.sub : r.base + (r.titleLines.length - 1) * r.lead.title
          assert.ok(r.base > r.y && last <= r.y + r.h, `${what}: the words are in the row`)
          // The words fit their row: the sheet's width in a list, the column's in a week of seven.
          const size: number = L.kind === 'week' && !L.stacked ? L.type!.title : 15
          for (const l of r.titleLines) assert.ok(r.textX + textWidth(l, size) <= r.x + r.w + 0.5, `${what}: «${l}» is wider than its row`)
        }
        for (const a of rows) for (const b of rows) if (a.i < b.i && Math.abs(a.x - b.x) < 1) assert.ok(a.y + a.h <= b.y + 0.5 || b.y + b.h <= a.y + 0.5, `${what}: two rows overlap`)
      }
    }
  }
})

test('odd data never breaks the sheet: a place that is a number, a time that is not one, a title of spaces, a month nobody has', async () => {
  const { CalendarPlot } = await plot()
  const odd = [
    { date: '2026-11-05', title: 'Uno', place: 5, time: 930, end: null },
    { date: '2026-11-05', title: '   ', tone: 'nope' },
    { date: '2026-11-06', title: 'Dos', time: 'tarde', end: 'noche' },
    { date: 'mañana', title: 'Sin fecha' },
    { title: 'Sin día' },
    null,
  ] as unknown as CalendarChart['events']
  for (const view of ['month', 'week', 'agenda'] as const) {
    for (const W of [120, 280, 350, 640, 900]) {
      const L = layoutCalendar({ type: 'calendar', view, start: view === 'week' ? '2026-11-02' : view === 'month' ? '2026-02' : undefined, events: odd }, W, 'es', TODAY)
      const svg = html(createElement(CalendarPlot, { L, label: 'x' }))
      assert.doesNotMatch(svg, /NaN|undefined|Infinity/, `${view} at ${W}`)
    }
  }
  const empty = layoutCalendar({ type: 'calendar', view: 'agenda', events: [] }, 350, 'es', TODAY) as AgendaCalendarLayout
  assert.deepEqual([empty.groups, empty.rows], [[], []])
  assert.equal(empty.empty?.words, 'Nada apuntado', 'an agenda with nothing is one quiet line')
  assert.ok(empty.H >= 30 && empty.H < 60)
  assert.match(html(createElement(CalendarPlot, { L: empty, label: 'x' })), /Nada apuntado/)
})

test('a calendar of 200 events, one of them with a title of thousands of words, is laid out in a blink in every view and width', () => {
  const events = Array.from({ length: 200 }, (_, i) => ({
    date: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`,
    time: `${String(i % 24).padStart(2, '0')}:00`,
    title: Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(WORDS)).join(' '),
    place: 'Sala Norte',
  }))
  events[7]!.title = Array.from({ length: 2000 }, (_, i) => `palabra${i}`).join(' ')
  const t0 = cpuNow()
  for (const view of ['month', 'week', 'agenda'] as const) for (const W of [280, 350, 480, 592, 640, 760, 900]) layoutCalendar({ type: 'calendar', view, start: view === 'week' ? '2026-11-16' : '2026-11', events }, W, 'es', TODAY)
  const took = cpuNow() - t0
  assert.ok(took < 3000, `21 layouts took ${Math.round(took)} ms`)
})
