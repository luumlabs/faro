import { test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createElement, useReducer, type ReactNode } from 'react'
import type { BankCategory } from '../../shared/banking.ts'
import { addDays, lastDay, transactionDay } from '../../shared/finance-sums.ts'
import { paintShape, HAND } from '../src/art/paint-data.ts'
import { blotPath, blotRadius, calendarModel, meanBefore, monthsDrawing, monthsModel, monthsSum, takenBy, weekStart } from '../src/finanzas/charts-days.ts'
import { factsFor, tallyOf } from '../src/finanzas/facts.ts'
import { foldedIn, insideOther, lensReducer, lensTally, plainLens, spanDays, type Focus, type Lens, type Span } from '../src/finanzas/lens.ts'
import { lensCount } from '../src/finanzas/lens-words.ts'
import { MAX_LINES, rowsInCurrency, spendLines } from '../src/finanzas/model.ts'
import { compactMoney, roundMoney } from '../src/finanzas/money.ts'
import { compactNum, monthShort, weekdayNarrow } from '../src/fmt.ts'
import { FakeElement, FakeEvent, installDom, settle, type EventInit } from './support/dom.ts'
import { inventedBank } from './support/finanzas-datos.ts'
import { html, load } from './support/render.ts'

/*
 * The months and the days of Finanzas (src/finanzas/charts-days.ts, Months.tsx, Days.tsx; diseno-finanzas.md §2.4,
 * §2.6, §4.5; critica.md §4.3, §4.8, §11.3 F2b). What a column and a day add up to is exactly what the lens lists under
 * them, with or without a category; the chosen part goes down to the base of every column; the calendar starts on
 * Monday or Sunday as the region says, and never invents a day. Rendered for real, and played with in a page: a click
 * on a month, a stretch of months, a day, Shift and a click, and a screen reader's own press. Invented data only.
 */

const TODAY = '2026-11-16'
const { accounts, rows } = inventedBank(21, TODAY, 150, 4)
const facts = factsFor(rows, accounts, 'EUR', TODAY)
const cents = (v: number) => Math.round(v * 100)

type Comp = (p: Record<string, unknown>) => ReactNode
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|\bhref=/
type Display = 'symbol' | 'narrowSymbol'
type DaysModule = {
  Days: Comp
  dayFigure: (out: number, currency: string, display?: Display) => string
  dayFigures: (outs: number[], currency: string, cw: number) => { size: number; display: Display }
  figureWidth: (text: string, size: number) => number
  figureBlot: (cw: number) => { x: number; y: number; most: number }
}
const es = {
  Spending: (await load<{ Spending: Comp }>('src/finanzas/Spending.tsx')).Spending,
  Months: (await load<{ Months: Comp }>('src/finanzas/Months.tsx')).Months,
  ...(await load<DaysModule>('src/finanzas/Days.tsx')),
}
process.env.FARO_LANG = 'en'
const en = {
  Months: (await load<{ Months: Comp }>('src/finanzas/Months.tsx')).Months,
  ...(await load<DaysModule>('src/finanzas/Days.tsx')),
}
delete process.env.FARO_LANG
const dom = installDom()
dom.document.documentElement.setAttribute('data-still', '')
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')
const W = 592


test('the months: one column per month kept (seven at most), the same order in all, sorted and loose make the total', () => {
  const m = monthsModel(facts, null, [])
  assert.equal(m.columns.length, facts.months.length)
  assert.ok(m.columns.length <= 7 && m.columns.length >= 5)
  assert.equal(m.focused, false)
  for (const c of m.columns) {
    assert.equal(cents(c.sorted + c.loose), cents(c.out), `${c.month}: sorted + loose = out`)
    assert.equal(c.chosen, 0)
    assert.equal(c.restAt, 0)
  }
  // The order is by the total of all the months, the largest first, and the same in every one.
  const totals = m.order.map((id) => m.columns.reduce((s, c) => s + (facts.months.find((x) => x.month === c.month)!.byCategory[id] ?? 0), 0))
  assert.deepEqual(totals, [...totals].sort((a, b) => b - a))
  const most = Math.max(...m.columns.map((c) => c.out))
  assert.equal(m.top, most * 1.12)
  assert.deepEqual(m.clamped, m.columns.map((c) => c.in > m.top))
  assert.equal(m.columns[0]!.partial, 'start', 'the first month kept begins half way')
  assert.equal(m.columns.at(-1)!.partial, 'today')
})

test('a column and the lens list the same: for every month, with no category, a category, «Otros» and «Sin ordenar»', () => {
  const lensOf = (month: string, focus: Focus | null): Lens => ({ currency: 'EUR', span: { kind: 'month', from: month, to: month }, focus })
  const named = Object.keys(facts.months.at(-2)!.byCategory) as BankCategory[]
  for (const focus of [null, named[0]!, named[3]!, 'other' as const, 'loose' as const]) {
    for (const c of monthsModel(facts, focus, []).columns) {
      const lens = lensOf(c.month, focus)
      const folded = focus === 'other' ? foldedIn(facts, lens.span) : []
      const column = monthsModel(facts, focus, folded).columns.find((x) => x.month === c.month)!
      const listed = lensTally(facts, lens)!
      assert.equal(cents(focus ? column.chosen : column.out), cents(listed.out), `${c.month} with ${focus}`)
    }
  }
  // A stretch of months adds up exactly, and so does what came in.
  const m = monthsModel(facts, null, [])
  const sum = monthsSum(m, 1, 3)
  const tally = tallyOf(facts, `${m.columns[1]!.month}-01`, lastDay(m.columns[3]!.month))
  assert.equal(cents(sum.out), cents(tally.out))
  assert.equal(cents(sum.in), cents(tally.in))
})

test('«Otros» keeps what it held when she chose it: every column, every day and its line read what tapping them lists', () => {
  // She chooses «Otros» on November's line; then she taps a month, and then a day.
  const nov: Span = { kind: 'month', from: '2026-11', to: '2026-11' }
  const linesOf = (from: string, to: string, held?: readonly BankCategory[]) =>
    spendLines(rowsInCurrency(rows, accounts, 'EUR').filter((r) => { const d = transactionDay(r.date); return d !== null && d >= from && d <= to }), MAX_LINES, held)
  const otros = linesOf('2026-11-01', TODAY).lines.find((l) => l.id === 'other')!
  assert.ok(otros && otros.folded!.length > 1, 'November folds some categories into «Otros»')
  const lens = lensReducer({ ...plainLens('EUR'), span: nov }, { type: 'focus', focus: 'other', folded: otros.folded! })
  assert.equal(lens.focus, 'other')
  const held = insideOther(facts, lens)
  assert.deepEqual(new Set(held), new Set([...otros.folded!, 'other']), 'what the line held, and the «other» category always')
  const m = monthsModel(facts, 'other', held)
  let differ = 0
  for (const col of m.columns) {
    const tapped = lensReducer(lens, { type: 'span', span: { kind: 'month', from: col.month, to: col.month } })
    assert.equal(tapped.focus, 'other', `${col.month}: «Otros» stays chosen`)
    assert.deepEqual(insideOther(facts, tapped), held, `${col.month}: and holds the same`)
    assert.equal(cents(lensTally(facts, tapped)!.out), cents(col.chosen), `${col.month}: the column reads what tapping it lists`)
    const { from, to } = spanDays(tapped.span, TODAY)
    // Its line in «En qué se fue» while «Otros» is chosen: the same figure (and none when it holds nothing there).
    const line = linesOf(from, to, insideOther(facts, tapped)).lines.find((l) => l.id === 'other')
    assert.equal(cents(line?.amount ?? 0), cents(col.chosen), `${col.month}: and its line says the same`)
    const own = new Set(foldedIn(facts, tapped.span))
    const here = held.filter((c) => (facts.months.find((x) => x.month === col.month)!.byCategory[c] ?? 0) > 0)
    if (own.size !== here.length || here.some((c) => !own.has(c))) differ++
  }
  assert.ok(differ > 0, 'some month would fold other categories on its own: the test means something')
  // The mean of the months before is made of the same categories.
  const i = m.columns.length - 1
  const whole = m.columns.slice(0, i).filter((c) => c.partial === null)
  const same = whole.map((c) => cents(lensTally(facts, lensReducer(lens, { type: 'span', span: { kind: 'month', from: c.month, to: c.month } }))!.out))
  assert.ok(Math.abs(cents(meanBefore(m, i)!) - same.reduce((s, v) => s + v, 0) / whole.length) <= 0.5, 'the mean of what tapping each month lists')
  // Every day of November with «Otros»: what the day reads is what tapping it lists, and its line says it too.
  const cal = calendarModel(facts, '2026-11', 1, TODAY, takenBy('other', held))
  assert.ok(cal.spentDays > 2)
  for (const d of cal.days.filter((x) => x.state === 'past' || x.state === 'today')) {
    const tapped = lensReducer(lens, { type: 'span', span: { kind: 'days', from: d.day, to: d.day } })
    const listed = lensTally(facts, tapped)!
    assert.equal(cents(listed.out), cents(d.out), `${d.day}: the day reads what tapping it lists`)
    assert.equal(listed.outCount, d.count, d.day)
    const line = linesOf(d.day, d.day, insideOther(facts, tapped)).lines.find((l) => l.id === 'other')
    assert.equal(cents(line?.amount ?? 0), cents(d.out), `${d.day}: and its line`)
  }
  // Let go and chosen again on a day: it holds that day's «Otros» from then on.
  const free = lensReducer(lens, { type: 'focus', focus: 'other', folded: otros.folded! })
  assert.equal(free.focus, null)
  assert.equal('folded' in free, false, 'nothing of «Otros» stays in the lens')
  assert.equal('folded' in lensReducer(lens, { type: 'focus', focus: 'dining' }), false)
  assert.equal('folded' in lensReducer(lens, { type: 'clear', facet: 'focus' }), false)
  assert.deepEqual(lensReducer(lens, { type: 'currency', currency: 'USD' }).folded, lens.folded, 'another currency keeps it, as it keeps a category')
})

test('with a category, its part goes to the base of every column; with «Sin ordenar», the loose part; the mean counts only whole months before', () => {
  const m = monthsModel(facts, 'dining', [])
  assert.equal(m.focused, 'sorted')
  for (const c of m.columns) {
    assert.ok(c.chosen <= c.sorted + 1e-9)
    assert.ok(c.restAt >= 0 && c.restAt + c.chosen <= c.sorted + 1e-6, 'it sat inside the sorted part')
  }
  const loose = monthsModel(facts, 'loose', [])
  assert.equal(loose.focused, 'loose')
  for (const c of loose.columns) {
    assert.equal(cents(c.chosen), cents(c.loose))
    assert.equal(c.restAt, c.sorted, 'at rest it sits on top')
  }
  // The mean before a month: only whole months (not the one that begins half way, not this one).
  const i = m.columns.length - 1
  const whole = m.columns.slice(0, i).filter((c) => c.partial === null)
  assert.equal(meanBefore(m, i), Math.round((whole.reduce((s, c) => s + c.chosen, 0) / whole.length) * 100) / 100)
  assert.equal(meanBefore(m, 1), null, 'before the second month there is only the half one')
  // The drawing: the chosen part in solid ink from the base, the rest in a wash above it, the exact edge at the total.
  const d = monthsDrawing(m, { W: 592, H: 168, plot: { l: 0, t: 18, r: 0, b: 30 } })
  for (const s of d.shapes) {
    if (s.ink) assert.match(s.ink, /^M[\d.,]+V/, 'a bar from the base')
    assert.ok(s.rise >= 0)
    assert.ok(s.w <= 32 && s.w >= 6)
    for (const p of [s.ink, s.wash, s.sea, s.edge, s.angle]) assert.doesNotMatch(p, /[Aa]/, 'no arc anywhere')
    if (s.wash) assert.doesNotThrow(() => paintShape(s.wash, 1, HAND.chart))
  }
})

test('what came in above the top is drawn at the top with its angle; nothing came in, no mark', () => {
  const m = monthsModel(facts, null, [])
  const big = { ...m, clamped: m.columns.map((_, i) => i === 2), columns: m.columns.map((c, i) => (i === 2 ? { ...c, in: m.top * 2 } : i === 3 ? { ...c, in: 0 } : c)) }
  const d = monthsDrawing(big, { W: 600, H: 168, plot: { l: 0, t: 18, r: 0, b: 30 } })
  assert.equal(d.shapes[2]!.tide!.y, 18, 'pinned to the top of the plot')
  assert.equal(d.shapes[2]!.tide!.w, d.shapes[2]!.w + 8, '8 px wider than its column')
  assert.match(d.shapes[2]!.angle, /^M[\d.]+ [\d.]+L[\d.]+ 13L/)
  assert.equal(d.shapes[3]!.tide, null)
  assert.equal(d.shapes[3]!.angle, '')
})

test('the calendar: Monday or Sunday first, 28 to 31 days, nothing invented, and its days add up to the lens', () => {
  // November 2026 begins on a Sunday.
  const mon = calendarModel(facts, '2026-11', 1, TODAY)
  const sun = calendarModel(facts, '2026-11', 7, TODAY)
  assert.equal(mon.lead, 6)
  assert.equal(sun.lead, 0)
  assert.equal(mon.rows, 6)
  assert.equal(sun.rows, 5)
  assert.equal(mon.days.length, 30)
  assert.equal(calendarModel(facts, '2026-02', 1, TODAY).days.length, 28)
  assert.equal(calendarModel(facts, '2024-02', 1, TODAY).days.length, 29)
  assert.equal(calendarModel(facts, '2026-02', 1, TODAY).lead, 6, 'February 2026 begins on a Sunday too')
  assert.deepEqual([...new Set(mon.days.filter((d) => d.day > TODAY).map((d) => d.state))], ['future'])
  assert.equal(mon.days.find((d) => d.day === TODAY)!.state, 'today')
  assert.ok(mon.days.filter((d) => d.state === 'future').every((d) => d.out === 0 && d.count === 0), 'what has not come has nothing')
  // Before the movements kept: uncovered, and nothing.
  const old = calendarModel(facts, '2025-01', 1, TODAY)
  assert.ok(old.days.every((d) => d.state === 'uncovered' && d.out === 0))
  // Each day is the lens's day, to the cent; the month is the column.
  const column = monthsModel(facts, null, []).columns.at(-1)!
  assert.equal(cents(mon.total), cents(column.out))
  for (const d of mon.days.filter((x) => x.state === 'past' || x.state === 'today')) {
    const lens: Lens = { currency: 'EUR', span: { kind: 'days', from: d.day, to: d.day }, focus: null }
    const listed = lensTally(facts, lens)!
    assert.equal(cents(d.out), cents(listed.out), d.day)
    assert.equal(d.count, listed.outCount, d.day)
  }
  // With a category, only hers: what the lens lists that day.
  const dining = calendarModel(facts, '2026-11', 1, TODAY, takenBy('dining', []))
  for (const d of dining.days.filter((x) => x.out > 0)) {
    const lens: Lens = { currency: 'EUR', span: { kind: 'days', from: d.day, to: d.day }, focus: 'dining' }
    assert.equal(cents(d.out), cents(lensTally(facts, lens)!.out))
  }
  assert.equal(mon.spentDays, mon.days.filter((d) => d.out > 0).length)
  assert.equal(mon.max, Math.max(...mon.days.map((d) => d.out)))
})

test('the week starts where her region says; a blot is as big by area as what went out; numbers and months from Intl', () => {
  assert.equal(weekStart('es-ES'), 1)
  assert.equal(weekStart('en-US'), 7)
  assert.equal(weekStart('en-GB'), 1)
  assert.equal(weekStart('en-ES'), 1, 'English with the Mac in Spain: Monday')
  assert.equal(weekStart('pt-BR'), 7)
  assert.equal(weekStart('es-MX'), 7)
  assert.equal(weekStart('nope'), 1)
  assert.equal(blotRadius(0, 100), 0)
  assert.equal(blotRadius(100, 100), 18)
  assert.equal(blotRadius(25, 100), 9, 'a quarter of the money, a quarter of the area')
  assert.equal(blotRadius(0.01, 100), 3, 'never smaller than 3')
  assert.equal(blotRadius(100, 100, 14), 14)
  assert.doesNotMatch(blotPath(20, 20, 9), /[Aa]/)
  assert.doesNotThrow(() => paintShape(blotPath(20, 20, 9), 7, HAND.blot))
  assert.equal(blotPath(1, 1, 0), '')
  assert.match(compactNum(1240), /^1,2\smil$/)
  assert.equal(compactNum(840), '840')
  assert.match(compactMoney(12000, 'EUR'), /^12\smil\s€$/)
  assert.equal(compactMoney(Number.NaN, 'EUR'), '—')
  assert.equal(monthShort(new Date(2026, 10, 15, 12)), 'nov')
  assert.equal(weekdayNarrow(new Date(2026, 10, 18, 12)), 'X', 'Wednesday in Spanish')
})

// ── Rendered ──

const base = { facts, lens: plainLens('EUR'), dispatch: () => {}, today: TODAY, width: 592 }
const draw = (c: Comp, p: Record<string, unknown>) => html(createElement(c as never, p))

test('the months, rendered: a figure, one tab stop, a button per month with its whole reading as its name, painted with no filter', () => {
  const out = draw(es.Months, base)
  assert.match(out, /<figure class="fz-months"/)
  assert.match(out, /role="group"[^>]*aria-label="Los meses"/)
  const buttons = [...out.matchAll(/<button type="button" tabindex="-1" class="fz-mon"[^>]*>/g)].map((m) => m[0])
  assert.equal(buttons.length, facts.months.length)
  assert.ok(buttons.every((b) => /aria-pressed="false"/.test(b)), 'nothing chosen')
  assert.match(buttons.at(-1)!, /aria-label="Noviembre, hasta hoy: salieron [\d.,]+\s€(, entraron [\d.]+\s€)?"/)
  assert.match(buttons[0]!, /aria-label="\w+, desde el \d+: salieron/)
  assert.match(buttons.at(-1)!, /data-now=""/, 'this month, said in ink')
  assert.match(out, /class="fz-reading-label">noviembre, hasta hoy</)
  assert.equal(out.match(/class="fz-mwash-body"/g)?.length, facts.months.length, 'one painted wash per column')
  // Each wash is filled by its column's light (an even wash by day, light fading to the foot by night: finanzas-meses.css).
  const waters = new Set([...out.matchAll(/class="fz-mwash-body" d="[^"]+" fill="(url\(#[^)]+\))"/g)].map((m) => m[1]))
  assert.equal(waters.size, 1, 'one light for every column')
  assert.match(out, /<linearGradient id="[^"]+w" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="fz-wash-top"><\/stop><stop offset="1" class="fz-wash-foot"><\/stop><\/linearGradient>/)
  assert.ok((out.match(/class="fz-mtide"/g)?.length ?? 0) >= 5, 'what came in, as a mark')
  const brushes = new Set([...out.matchAll(/class="fz-mtide"[^>]*fill="(url\(#[^)]+\))"/g)].map((m) => m[1]))
  assert.equal(brushes.size, 1, 'one brush for every mark of what came in')
  assert.doesNotMatch(out, /\bfilter=|<filter/)
  assert.doesNotMatch(out, SAFE)
  assert.match(out, /touch-action:pan-y/)
  // A month in the lens is pressed, and the reading says it.
  const oct = draw(es.Months, { ...base, lens: { currency: 'EUR', span: { kind: 'month', from: '2026-10', to: '2026-10' }, focus: null } })
  assert.match(oct, /aria-pressed="true"[^>]*aria-label="Octubre: /)
  assert.match(oct, /class="fz-reading-label">octubre</)
  // A category: its part in solid ink from the base, the rest in the sand; the mean of the months before.
  const dining = draw(es.Months, { ...base, lens: { currency: 'EUR', span: null, focus: 'dining' } })
  assert.match(dining, /data-focus=""/)
  assert.ok((dining.match(/class="fz-mink"/g)?.length ?? 0) >= 5)
  assert.match(dining, /class="fz-reading-label">Restaurantes · noviembre, hasta hoy</)
  assert.match(dining, /La media de los meses anteriores: [\d.]+\s€\./)
})

test('a time nobody kept is said as such, never as 0,00 €: the lens line, what the reader hears and the reading of the months', () => {
  // The tide keeps a year of the net; the movements, less: a day of the tide can fall before the first one kept.
  const first = facts.covered!.from
  const day = addDays(first, -20)
  const one: Lens = { currency: 'EUR', span: { kind: 'days', from: day, to: day }, focus: null }
  assert.equal(lensCount(one, lensTally(facts, one)!, 0, facts), 'no guardo ese día')
  const stretch: Lens = { currency: 'EUR', span: { kind: 'days', from: addDays(first, -40), to: addDays(first, -1) }, focus: 'dining' }
  assert.equal(lensCount(stretch, lensTally(facts, stretch)!, 0, facts), 'no guardo esos días')
  const month: Lens = { currency: 'EUR', span: { kind: 'month', from: '2025-12', to: '2026-01' }, focus: null }
  assert.ok(lastDay('2026-01') < first)
  assert.equal(lensCount(month, lensTally(facts, month)!, 0, facts), 'no guardo esos días')
  // A time that reaches what is kept keeps its figures (the note under the lens says from when).
  const reaches: Lens = { currency: 'EUR', span: { kind: 'days', from: addDays(first, -5), to: addDays(first, 10) }, focus: null }
  assert.match(lensCount(reaches, lensTally(facts, reaches)!, 3, facts), /^3 movimientos · salieron [\d.,]+\s€ · entraron [\d.,]+\s€$/)
  // Above the months: no figure for that day, and what the reader hears with it.
  const out = draw(es.Months, { ...base, lens: one })
  const reading = out.slice(out.indexOf('fz-reading'), out.indexOf('</div>', out.indexOf('fz-reading')))
  assert.doesNotMatch(reading, /\d,\d\d/, `${reading}: no figure`)
  assert.match(reading, /No guardo movimientos de ese día\./)
  const many = draw(es.Months, { ...base, lens: stretch })
  assert.match(many.slice(many.indexOf('fz-reading')), /No guardo movimientos de esos días\./)
  assert.doesNotMatch(draw(en.Months, { ...base, lens: one }).slice(0, 800), /0\.00/)
})

test('the days, rendered: a table with its caption and weekdays, a button per day named whole, a blot per day with spending', () => {
  const out = draw(es.Days, base)
  assert.match(out, /<table class="fz-cal"/)
  assert.match(out, /<caption class="sr">Los días de noviembre<\/caption>/)
  const heads = [...out.matchAll(/<th scope="col" abbr="([^"]+)">(\w)<\/th>/g)]
  assert.deepEqual(heads.map((m) => m[2]), ['L', 'M', 'X', 'J', 'V', 'S', 'D'])
  assert.equal(heads[0]![1], 'lunes')
  assert.equal(out.match(/class="fz-day"/g)?.length, 30)
  assert.match(out, /aria-label="Jueves, 12 de noviembre: [\d.,]+\s€ en (un movimiento|\d+ movimientos)"/)
  assert.match(out, /data-state="future"[^>]*aria-disabled="true"[^>]*aria-label="Martes, 17 de noviembre: Todavía no ha llegado\."/)
  assert.match(out, /data-state="today"/)
  const cal = calendarModel(facts, '2026-11', 1, TODAY)
  assert.equal(out.match(/class="fz-blot-body"/g)?.length, cal.spentDays)
  // Each blot is filled by the light of a day (an even wash by day, a small light by night: finanzas-meses.css).
  assert.equal(out.match(/class="fz-blot-body" d="[^"]+" fill="url\(#[^)]+d\)"/g)?.length, cal.spentDays)
  assert.match(out, /<radialGradient id="[^"]+d" cx="0.5" cy="0.5" r="0.5"><stop offset="0" class="fz-glow-core"><\/stop><stop offset="0.55" class="fz-glow-mid"><\/stop><stop offset="1" class="fz-glow-rim"><\/stop><\/radialGradient>/)
  assert.match(out, /class="fz-reading-label">noviembre</)
  assert.match(out, /en \d+ días con gasto/)
  assert.doesNotMatch(out, /\bfilter=|<filter/)
  assert.doesNotMatch(out, SAFE)
  // On a phone the cells carry no figure; on the Mac they do, as money under its blot: the date stays apart, alone in
  // its corner, and never reads as one more number of the stack.
  const sums = [...out.matchAll(/<span class="fz-day-sum">([^<]+)<\/span>/g)].map((m) => m[1]!)
  assert.equal(sums.length, cal.days.filter((d) => d.out > 0).length)
  for (const sum of sums) assert.match(sum, /^[\d.,]+(\smil)?\s€$/)
  for (const n of [...out.matchAll(/<span class="fz-day-n">([^<]+)<\/span>/g)].map((m) => m[1]!)) assert.match(n, /^\d{1,2}$/)
  assert.equal(draw(es.Days, { ...base, width: 335 }).match(/class="fz-day-sum"/g), null)
  // The figures of the month share one size, the cell's on the Mac; the date sits on the bare paper, with no box.
  assert.match(out, /--fz-sum-size:12px/)
  assert.doesNotMatch(/<svg class="fz-days-art"[\s\S]*?<\/svg>/.exec(out)?.[0] ?? '', /<rect|fz-day-wash/)
  // A stretch of days in the lens: a band of light behind its cells, row by row (12 to 16 crosses a week).
  const band = draw(es.Days, { ...base, lens: { currency: 'EUR', span: { kind: 'days', from: '2026-11-07', to: '2026-11-12' }, focus: null } })
  assert.equal(band.match(/class="fz-held-band"/g)?.length, 2)
  // A day: its light at half strength and its brush.
  const day = draw(es.Days, { ...base, lens: { currency: 'EUR', span: { kind: 'days', from: '2026-11-12', to: '2026-11-12' }, focus: null } })
  assert.match(day, /class="fz-held-beam"/)
  assert.match(day, /class="fz-held-brush"/)
  assert.match(day, /data-picked=""/)
  // Its brush goes under its figure (the 12th, on the third row of 56 px); on a phone, at the foot of its cell of 46.
  assert.match(day, /class="fz-held-brush"[^>]* y="187.25"/)
  const phoneDay = draw(es.Days, { ...base, width: 335, lens: { currency: 'EUR', span: { kind: 'days', from: '2026-11-12', to: '2026-11-12' }, focus: null } })
  assert.match(phoneDay, /class="fz-held-brush"[^>]* y="158.75"/)
})

test('on a phone the calendar stays as it was: the day\'s number in --t-small at 6 px (4 on the narrowest), its blot below and to its right; the small date is only for cells with figures', () => {
  const css = readFileSync(new URL('../src/styles/finanzas-meses.css', import.meta.url), 'utf8')
  const rule = (selector: string, within = css) => new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(within)?.[1] ?? ''
  assert.match(rule('.fz-day-n'), /left: 6px;\s*top: 3px;\s*font: var\(--t-small\);/)
  assert.match(rule('.fz-cal th'), /padding: 0 0 0 6px;/)
  const narrow = /@media \(max-width: 359px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  assert.match(rule('.fz-day-n', narrow), /left: 4px;/)
  assert.match(rule('.fz-cal th', narrow), /padding-left: 4px;/)
  // With figures: the date small in its corner, the weekdays with it, and in ink while its day is read.
  assert.match(rule('.fz-cal[data-sums] .fz-day-n'), /left: 7px;\s*top: 5px;\s*font: 500 0.6875rem\/1 var\(--sans\);/)
  assert.match(rule('.fz-cal[data-sums] th'), /padding-left: 7px;/)
  assert.match(rule('.fz-cal[data-sums] .fz-day-n[data-lit]'), /color: var\(--ink\);/)
  // The table says which it is: on a phone nothing marks it, and its numbers are the plain ones.
  const phone = draw(es.Days, { ...base, width: 335 })
  assert.match(phone, /<table class="fz-cal" style=/)
  assert.match(draw(es.Days, base), /<table class="fz-cal" data-sums="" style=/)
  // Its blots, as before: on the whole, centred 4 px right of the middle of their cell and 5 px below it (each one
  // trembles a little about that, by hand).
  const cw = 335 / 7
  const offsets = [...phone.matchAll(/<path class="fz-blot-body" d="([^"]+)"/g)].map(([, d]) => {
    const points = [...d!.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const)
    const x = (Math.min(...points.map((p) => p[0])) + Math.max(...points.map((p) => p[0]))) / 2
    const y = (Math.min(...points.map((p) => p[1])) + Math.max(...points.map((p) => p[1]))) / 2
    return [x - (Math.floor(x / cw) + 0.5) * cw, y - 24 - (Math.floor((y - 24) / 46) + 0.5) * 46] as const
  })
  assert.ok(offsets.length > 5)
  const mean = (i: 0 | 1) => offsets.reduce((a, o) => a + o[i], 0) / offsets.length
  assert.ok(Math.abs(mean(0) - 4) < 0.4 && Math.abs(mean(1) - 5) < 0.4, `${mean(0)}, ${mean(1)}`)
})

test('with figures a blot never touches its date: as before on the Mac and the iPad, smaller and lower in Split View, and its figure as far as ever', () => {
  // The date's box in its cell: 7 px in and two figures of 11 px (13 px) across, 5 px down and its line of 11.
  const date = { l: 7, t: 5, r: 20, b: 16 }
  const off = (x: number, y: number) => Math.hypot(Math.max(date.l - x, 0, x - date.r), Math.max(date.t - y, 0, y - date.b))
  let last = 0
  for (let cw = 64; cw <= 140; cw += 0.25) {
    const b = es.figureBlot(cw)
    const at = `cells of ${cw} px: ${JSON.stringify(b)}`
    assert.equal(b.x, cw / 2, at)
    // The month's biggest, with its tremble and its edge (1.5 px), leaves 2.5 px of paper to the date's box…
    assert.ok(off(b.x, b.y) >= b.most + 4 - 1e-9, at)
    // …its foot is never lower than on the Mac (34 px, 2 above the line of its figure), and it only grows with its cell.
    assert.ok(b.y + b.most <= 34 + 1e-9, at)
    assert.ok(b.most >= last - 1e-9, at)
    last = b.most
  }
  // The Mac and the iPad (cells of 78 px and more): 15 px with its centre at 19, as it was. At 64 px, still 10.
  for (const cw of [78, 592 / 7, 88, 120]) assert.deepEqual(es.figureBlot(cw), { x: cw / 2, y: 19, most: 15 })
  assert.ok(es.figureBlot(64).most > 10)
  // Drawn, tremble and all: every blot's outline (an edge of 0.9) keeps clear of its date, and never reaches the line of
  // its figure (36 px) any more than on the Mac. A month whose biggest day is a two-figure date, in every cell width.
  const big = factsFor([...rows, { id: 'grande', accountId: 'eur-main', date: '2026-11-14', amount: -5_000, description: 'OBRA', pending: false, category: 'home', categorySource: 'user' }], accounts, 'EUR', TODAY)
  const cal = calendarModel(big, '2026-11', 1, TODAY)
  assert.equal(cal.days.find((d) => d.out === cal.max)?.n, 14)
  let mac = 0
  for (const width of [W, 448, 456, 464, 480, 492, 500, 516, 532, 548]) {
    const cw = width / 7
    const outlines = [...draw(es.Days, { ...base, facts: big, width }).matchAll(/<path class="fz-blot-body" d="([^"]+)"/g)].map(([, d]) => [...d!.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const))
    assert.equal(outlines.length, cal.spentDays)
    let near = Infinity
    let low = 0
    for (const points of outlines) {
      const cx = points.reduce((a, p) => a + p[0], 0) / points.length
      const cy = points.reduce((a, p) => a + p[1], 0) / points.length
      const x0 = Math.floor(cx / cw) * cw
      const y0 = 24 + Math.floor((cy - 24) / 56) * 56
      for (const [x, y] of points) {
        near = Math.min(near, off(x - x0, y - y0))
        low = Math.max(low, y - y0)
      }
    }
    assert.ok(near >= 2.5 + 0.45, `${width}: ${near.toFixed(2)} px from the date`)
    if (width === W) mac = low
    assert.ok(low <= mac + 0.05 && low < 36 - 0.45, `${width}: its lowest point at ${low.toFixed(2)} px (the Mac's, ${mac.toFixed(2)})`)
  }
})

test('a day\'s figure is money, short and without cents: «131 €», «1,2 mil €» · «€131», «€1.2K»; under one, with its cents', () => {
  const nb = (s: string) => s.replace(/\s/g, ' ')
  assert.equal(nb(es.dayFigure(131.47, 'EUR')), '131 €')
  assert.equal(nb(es.dayFigure(1004.7, 'EUR')), '1 mil €')
  assert.equal(nb(es.dayFigure(1249, 'EUR')), '1,2 mil €')
  assert.equal(nb(es.dayFigure(12_345, 'EUR')), '12 mil €', 'a decimal only when one figure leads')
  assert.equal(nb(es.dayFigure(123_456, 'EUR')), '123 mil €')
  assert.equal(nb(es.dayFigure(2.58, 'EUR')), '3 €')
  assert.equal(nb(es.dayFigure(0.4, 'EUR')), '0,40 €')
  assert.equal(nb(es.dayFigure(131.47, 'USD')), '131 US$')
  assert.equal(nb(es.dayFigure(1249, 'USD', 'narrowSymbol')), '1,2 mil $')
  assert.equal(nb(es.dayFigure(0.4, 'GBP', 'narrowSymbol')), '0,40 £')
  assert.equal(nb(es.dayFigure(1249, 'CHF', 'narrowSymbol')), '1,2 mil CHF', 'the franc has no other sign')
  assert.equal(en.dayFigure(131.47, 'EUR'), '€131')
  assert.equal(en.dayFigure(1249, 'EUR'), '€1.2K')
  assert.equal(en.dayFigure(0.4, 'USD'), '$0.40')
})

test('a day\'s figure in money is never cut: from cells of 64 px, the widest of the usual currencies fits whole, in Spanish and in English', () => {
  const nb = (s: string) => s.replace(/\s/g, ' ')
  // What the system's sans (SF Pro at 500, tabular figures) takes for the widest figures, measured in Chrome on a Mac:
  // the estimate is never short of it, and only a little over.
  const measured: [string, number, number][] = [
    ['1,2 mil US$', 10, 57.34],
    ['1,2 mil GBP', 10, 57.64],
    ['1,2 mil CHF', 10, 57.56],
    ['1,2 mil MXN', 10, 60.27],
    ['12 mil MXN', 10, 57.02],
    ['1,2 mil JPY', 10, 55.53],
    ['100 mil JPY', 10, 58.83],
    ['100 mil CHF', 10, 60.86],
    ['100 mil CHF', 9, 55.45],
    ['1,2 mil $', 11, 46.89],
    ['123 mil ¥', 11, 50.52],
    ['1,2 M US$', 11, 56.38],
    ['12 mil JPY', 11, 56.86],
    ['0,40 US$', 11, 50.64],
    ['CHF 123K', 11, 54.88],
    ['MX$123K', 11, 53.59],
    ['€1.2K', 12, 35.17],
    ['131 €', 12, 34.3],
  ]
  for (const [text, size, px] of measured) {
    const width = es.figureWidth(text.replace(/ /g, '\u00a0'), size)
    assert.ok(width >= px && width <= px * 1.05, `«${text}» at ${size} px: ${width.toFixed(2)} for ${px}`)
  }
  // The CSS gives each figure the room the fit counts on: its cell, less 2 px of paper on each side.
  const css = readFileSync(new URL('../src/styles/finanzas-meses.css', import.meta.url), 'utf8')
  assert.match(/\.fz-day-sum \{([^}]*)\}/.exec(css)?.[1] ?? '', /max-width: calc\(var\(--fz-cell-w\) - 4px\);[\s\S]*font: 500 var\(--fz-sum-size/)
  // The widest of each usual currency, alone in its month or beside the usual ones, in cells of 64 to 66 px (the iPad
  // in Split View): whole, with its currency, at 10 px or more; only francs from a hundred thousand up, which have no
  // other sign, go to 9.
  const most = [0.4, 999, 1249, 9_949, 12_345, 99_949, 123_456, 999_499, 1_234_567]
  for (const [lang, m] of [['es', es], ['en', en]] as const) {
    for (const currency of ['EUR', 'USD', 'GBP', 'CHF', 'MXN', 'JPY']) {
      for (const out of currency === 'JPY' ? [...most, 12_345_678, 123_456_789] : most) {
        for (const cw of [64, 65, 66]) {
          for (const month of [[out], [out, 131.47, 0.4, 1004.7]]) {
            const fit = m.dayFigures(month, currency, cw)
            const text = m.dayFigure(out, currency, fit.display)
            const at = `${lang} ${currency} ${out} at ${cw} px: «${nb(text)}» at ${fit.size} px`
            assert.ok(m.figureWidth(text, fit.size) <= cw - 4, at)
            assert.ok(fit.size >= (/^\d{3}\smil\sCHF$/.test(text) ? 9 : 10), at)
            assert.match(text, currency === 'CHF' ? /CHF/ : /[€$£¥A-Z]/, at)
          }
        }
      }
    }
  }
  // The three seen cut at 64 px: whole now, at 10 px and with their currency as Finanzas writes it.
  for (const currency of ['USD', 'GBP', 'CHF']) {
    const fit = es.dayFigures([1249, 131.47], currency, 64)
    assert.deepEqual(fit, { size: 10, display: 'symbol' })
    assert.match(nb(es.dayFigure(1249, currency, fit.display)), /^1,2 mil (US\$|GBP|CHF)$/)
  }
  // Pesos and large yen take their sign at 64 px; on the Mac and the iPad (cells of 85 px) everything keeps its 12 px.
  assert.equal(nb(es.dayFigure(1249, 'MXN', es.dayFigures([1249], 'MXN', 64).display)), '1,2 mil $')
  assert.equal(nb(es.dayFigure(123_456, 'JPY', es.dayFigures([123_456], 'JPY', 64).display)), '123 mil ¥')
  for (const currency of ['EUR', 'USD', 'GBP', 'CHF', 'MXN', 'JPY']) assert.deepEqual(es.dayFigures([0.4, 131.47, 1249, 12_345, 123_456], currency, 85), { size: 12, display: 'symbol' })
  // In Split View the calendar takes its figures' size as well.
  assert.match(draw(es.Days, { ...base, width: 448 }), /--fz-sum-size:1[01]px/)
})

test('on the narrowest screens the months take the margin, as the calendar does: a band of 42 pt for each of seven months', () => {
  const css = readFileSync(new URL('../src/styles/finanzas-meses.css', import.meta.url), 'utf8')
  const narrow = /@media \(max-width: 359px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
  for (const box of ['fz-days-box', 'fz-months-box']) assert.match(narrow, new RegExp(`\\.${box}[^{}]*\\{\\s*margin-inline: -8px;`), box)
  // The chart is drawn to the width of that box, under its reading (which keeps the margin of the page).
  const out = draw(es.Months, base)
  assert.match(out, /<div class="fz-months-wrap"><div class="fz-reading"[\s\S]*?<\/div><div class="fz-months-box"><figure class="fz-months"/)
  // 320 px less the page's 20 px a side, plus 8 a side: 296 px over 7 months.
  const m = monthsModel(facts, null, [])
  const { step } = monthsDrawing({ ...m, columns: [...m.columns, ...m.columns].slice(0, 7) }, { W: 320 - 40 + 16, H: 144, plot: { l: 0, t: 18, r: 0, b: 30 } })
  assert.ok(step >= 42, `${step}`)
})

test('in English: Sunday first in the US, and not a word of Spanish', () => {
  const months = draw(en.Months, base)
  const days = draw(en.Days, base)
  assert.match(months, /aria-label="The months"/)
  assert.match(months, /aria-label="November, so far: [^"]+ out/)
  const heads = [...days.matchAll(/<th scope="col" abbr="([^"]+)">(\w)<\/th>/g)].map((m) => m[2])
  assert.deepEqual(heads, ['S', 'M', 'T', 'W', 'T', 'F', 'S'])
  assert.match(days, /<caption class="sr">The days of November<\/caption>/)
  assert.match(days, /Not here yet\./)
  for (const sum of [...days.matchAll(/<span class="fz-day-sum">([^<]+)<\/span>/g)].map((m) => m[1]!)) assert.match(sum, /^€[\d.,]+K?$/)
  const words = (s: string) => [...s.matchAll(/>([^<>]+)</g), ...s.matchAll(/aria-(?:label|valuetext)="([^"]+)"/g)].map((m) => m[1]!).join(' ')
  for (const spanish of [/\bmeses\b/, /\bhasta\b/, /\bsalieron\b/, /\bentraron\b/, /\bdías\b/, /\bmovimientos?\b/, /\bnoviembre\b/, /\bmil\b/, /\bTodavía\b/]) {
    assert.doesNotMatch(words(months), spanish)
    assert.doesNotMatch(words(days), spanish)
  }
})

// ── In a page ──

interface Seen {
  lens: Lens
}
function Host({ seen, chart }: { seen: Seen; chart: 'months' | 'days' | 'spending' }) {
  const [lens, dispatch] = useReducer(lensReducer, plainLens('EUR'))
  seen.lens = lens
  if (chart === 'spending') return createElement(es.Spending as never, { transactions: rows, accounts, currencies: ['EUR'], lens, dispatch, facts, today: TODAY, width: W })
  return createElement((chart === 'months' ? es.Months : es.Days) as never, { facts, lens, dispatch, today: TODAY, width: W })
}
async function mount(t: TestContext, chart: 'months' | 'days' | 'spending') {
  const seen: Seen = { lens: plainLens('EUR') }
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Host, { seen, chart })))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  const surface = () => {
    const s = host.querySelector('.ex-surface')!
    // The months: 18 + 120 + 30; the days of November with Monday first: 24 + 6 weeks of 56 + 2.
    s.box = { left: 0, top: 0, width: W, height: chart === 'days' ? 362 : 168 }
    return s
  }
  return { host, seen, surface }
}
const fire = async (el: FakeElement, type: string, init: EventInit = {}) => {
  el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, ...init }))
  await settle()
}
const mouse = (x: number, y: number, buttons = 0, shiftKey = false) => ({ pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, buttons, button: 0, shiftKey })
const click = async (el: FakeElement, x: number, y: number, shiftKey = false) => {
  await fire(el, 'pointerdown', mouse(x, y, 1, shiftKey))
  await fire(el, 'pointerup', mouse(x, y, 0, shiftKey))
}
const months = monthsModel(facts, null, []).columns
const column = (i: number) => (W * (i + 0.5)) / months.length

test('in a page: a click on a month puts it in the lens and a second lets it go; a drag over three is a stretch of months', async (t) => {
  const { host, seen, surface } = await mount(t, 'months')
  const i = months.length - 3
  await fire(surface(), 'pointermove', mouse(column(i), 80))
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, new RegExp(`^${monthNameOf(months[i]!.month)}$`, 'i'), 'reading says the month under the pointer')
  assert.equal(seen.lens.span, null, 'reading chooses nothing')
  await click(surface(), column(i), 80)
  assert.deepEqual(seen.lens.span, { kind: 'month', from: months[i]!.month, to: months[i]!.month })
  await settle(360)
  await click(surface(), column(i), 80)
  assert.equal(seen.lens.span, null, 'the same month again lets it go')
  await settle(360)
  await fire(surface(), 'pointerdown', mouse(column(1), 80, 1))
  for (let x = column(1); x <= column(3); x += 20) await fire(surface(), 'pointermove', mouse(x, 80, 1))
  await fire(surface(), 'pointerup', mouse(column(3), 80, 0))
  assert.deepEqual(seen.lens.span, { kind: 'month', from: months[1]!.month, to: months[3]!.month })
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, / – /)
})

test('a screen reader presses a month or a day by itself (no pointer): it goes to the lens all the same', async (t) => {
  const { host, seen } = await mount(t, 'months')
  const buttons = host.querySelectorAll('button.fz-mon')
  await fire(buttons.at(-2)!, 'click', { detail: 0 })
  assert.deepEqual(seen.lens.span, { kind: 'month', from: months.at(-2)!.month, to: months.at(-2)!.month })
  assert.equal(host.querySelectorAll('button.fz-mon').at(-2)!.getAttribute('aria-pressed'), 'true')
  const days = await mount(t, 'days')
  const twelve = days.host.querySelectorAll('button.fz-day').find((b) => b.querySelector('.fz-day-n')?.textContent === '12')!
  await fire(twelve, 'click', { detail: 0 })
  assert.deepEqual(days.seen.lens.span, { kind: 'days', from: '2026-11-12', to: '2026-11-12' })
  // A day still to come is not chosen.
  const later = days.host.querySelectorAll('button.fz-day').find((b) => b.querySelector('.fz-day-n')?.textContent === '20')!
  await fire(later, 'click', { detail: 0 })
  assert.deepEqual(days.seen.lens.span, { kind: 'days', from: '2026-11-12', to: '2026-11-12' })
})

test('the days in a page: a click chooses a day, Shift and a click make a stretch from it, the keys walk the weeks', async (t) => {
  const { host, seen, surface } = await mount(t, 'days')
  const cw = W / 7
  // November 2026 with Monday first: the 1st is on the first row's Sunday; the 12th is a Thursday on the third row.
  const at = (c: number, r: number): [number, number] => [cw * (c + 0.5), 24 + 56 * r + 28]
  await fire(surface(), 'pointermove', mouse(...at(3, 2)))
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, /^jueves 12$/)
  // The date of the day being read goes in ink (the light of its blot reaches it); only that one.
  const lit = () => host.querySelectorAll('.fz-day-n[data-lit]').map((n) => n.textContent)
  assert.deepEqual(lit(), ['12'])
  await fire(surface(), 'pointermove', mouse(...at(2, 2)))
  assert.deepEqual(lit(), ['11'])
  await fire(surface(), 'pointermove', mouse(...at(3, 2)))
  await click(surface(), ...at(3, 2))
  assert.deepEqual(seen.lens.span, { kind: 'days', from: '2026-11-12', to: '2026-11-12' })
  await settle(360)
  await click(surface(), ...at(5, 1), true)
  assert.deepEqual(seen.lens.span, { kind: 'days', from: '2026-11-07', to: '2026-11-12' }, 'from the chosen day to the one clicked with Shift')
  assert.equal(host.querySelectorAll('.fz-held-band').length, 2, 'a band of light, row by row')
  // A day still to come is never lit.
  await fire(surface(), 'pointermove', mouse(...at(3, 3)))
  assert.doesNotMatch(host.querySelector('.fz-reading-label')!.textContent!, /19/)
  // The keys: from nothing, the first day; down a week; Enter chooses it.
  const s = surface()
  s.focus()
  await fire(s, 'keydown', { key: 'ArrowRight' })
  await fire(s, 'keydown', { key: 'ArrowDown' })
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, /^domingo 8$/)
  await fire(s, 'keydown', { key: 'Enter' })
  assert.deepEqual(seen.lens.span, { kind: 'days', from: '2026-11-08', to: '2026-11-08' })
})

test('the days in a page: a pressed mouse dragged across them marks nothing, so no stretch is painted over their dates', async (t) => {
  const { host, seen, surface } = await mount(t, 'days')
  const cw = W / 7
  const at = (c: number, r: number): [number, number] => [cw * (c + 0.5), 24 + 56 * r + 28]
  const lit = () => host.querySelectorAll('.fz-day-n[data-lit]').map((n) => n.textContent)
  // Pressed on Friday the 6th and dragged to Monday the 9th, across five columns: the reading stays on the 6th.
  await fire(surface(), 'pointermove', mouse(...at(4, 1)))
  await fire(surface(), 'pointerdown', mouse(...at(4, 1), 1))
  for (let k = 1; k <= 8; k++) await fire(surface(), 'pointermove', mouse(at(4, 1)[0] - (4 * cw * k) / 8, at(4, 1)[1] + (56 * k) / 8, 1))
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, /^viernes 6$/)
  assert.deepEqual(lit(), ['6'])
  // The layer of light draws its stretch as on any chart; the calendar never shows it, nor its two edges.
  assert.ok(host.querySelector('.fz-days .ex-band'), 'the layer draws a band while the mouse is dragged')
  const css = readFileSync(new URL('../src/styles/finanzas-meses.css', import.meta.url), 'utf8')
  assert.match(css, /\n\.fz-days \.ex-band,\n\.fz-days \.ex-edges \{\n {2}display: none;\n\}/)
  await fire(surface(), 'pointerup', mouse(...at(0, 2), 0))
  assert.equal(seen.lens.span, null, 'and it chose nothing')
})

function monthNameOf(month: string): string {
  return new Intl.DateTimeFormat('es-ES', { month: 'long' }).format(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 15, 12))
}

test('while the light reads another month, the total under the lines says which time it adds up; at rest, the reading and the total agree', async (t) => {
  const { host, seen } = await mount(t, 'spending')
  const surface = () => {
    const s = host.querySelector('.ex-surface')!
    s.box = { left: 0, top: 0, width: W, height: 168 }
    return s
  }
  const total = () => host.querySelector('.fz-total')!.textContent!.replace(/\s+/g, ' ').trim()
  const now = months.at(-1)!
  // At rest the reading is this month and the lines are this month: the same figure, and the total needs no time.
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, /^noviembre, hasta hoy$/)
  assert.equal(total(), `${roundMoney(now.out, 'EUR')} en total`.replace(/\s+/g, ' '))
  // The light on June: the reading says June, the lines still say this month, and the total says so.
  await fire(surface(), 'pointermove', mouse(column(1), 80))
  assert.match(host.querySelector('.fz-reading-label')!.textContent!, new RegExp(`^${monthNameOf(months[1]!.month)}$`, 'i'))
  assert.equal(seen.lens.span, null)
  assert.equal(total(), `${roundMoney(now.out, 'EUR')} en total · noviembre, hasta hoy`.replace(/\s+/g, ' '))
  // June chosen: the lines are June's, and agree with the reading again.
  await click(surface(), column(1), 80)
  assert.deepEqual(seen.lens.span, { kind: 'month', from: months[1]!.month, to: months[1]!.month })
  await fire(surface(), 'pointerleave', mouse(-10, 80))
  assert.match(total(), new RegExp(`^${roundMoney(months[1]!.out, 'EUR').replace(/\s/g, '\\s')} en total`))
})
