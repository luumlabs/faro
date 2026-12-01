// Finanzas, time drawn (src/finanzas/charts-time.ts): the tide (her net, day by day) and the pulse (this month's
// spending against the last). Never a datum invented: the tide has only days read and a hole of more than 3 days cuts
// it; the pulse starts where the kept movements start and adds up with the very sums of the list (facts.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addDays, monthOf, type DayKey } from '../../shared/finance-sums.ts'
import { paintShape, HAND } from '../src/art/paint-data.ts'
import { factsFor, tallyOf } from '../src/finanzas/facts.ts'
import { airy, pulseDrawing, pulseModel, tideChange, tideDomain, tideDrawing, tideModel } from '../src/finanzas/charts-time.ts'
import { inventedBank } from './support/finanzas-datos.ts'

const TODAY = '2026-11-16'
const frame = { W: 600, H: 116, plot: { l: 2, t: 12, r: 8, b: 20 } }
/** A history of `n` days back from today, with the days in `skip` unread. */
function history(n: number, skip: (i: number) => boolean = () => false, value = (i: number) => 1000 + Math.sin(i / 5) * 300 + i) {
  const out: { date: string; totals: Record<string, number> }[] = []
  for (let i = 0; i < n; i++) if (!skip(i)) out.push({ date: addDays(TODAY, i - n + 1), totals: { EUR: Math.round(value(i) * 100) / 100, USD: 50 } })
  return out
}

test('the tide: fewer than three days read is no line; days read only, a hole of more than 3 days cuts it, its extremes', () => {
  assert.equal(tideModel([], 'EUR'), null)
  assert.equal(tideModel(history(2), 'EUR'), null)
  assert.equal(tideModel(history(30), 'GBP'), null, 'a currency it never read')
  // Broken points are not days read; a day read twice keeps the last.
  const odd = [...history(3), { date: 'ayer', totals: { EUR: 1 } }, { date: TODAY, totals: { EUR: Number.NaN } }, { date: addDays(TODAY, -1), totals: { EUR: 7 } }]
  const m0 = tideModel(odd, 'EUR')!
  assert.equal(m0.points.length, 3)
  assert.equal(m0.points[1]!.value, 7)
  // 60 days, with a single day unread (joined) and a hole of 6 days (cut).
  const m = tideModel(history(60, (i) => i === 10 || (i >= 30 && i < 36)), 'EUR')!
  assert.equal(m.points.length, 53)
  assert.ok(m.points.every((p, i) => i === 0 || p.t > m.points[i - 1]!.t), 'ascending, one point per day read')
  assert.deepEqual(m.runs, [[0, 28], [29, 52]], 'one unread day joins; six cut')
  const values = m.points.map((p) => p.value)
  assert.equal(m.points[m.max]!.value, Math.max(...values))
  assert.equal(m.points[m.min]!.value, Math.min(...values))
  assert.ok(m.lo < Math.min(...values) && m.hi > Math.max(...values), 'with air')
  assert.ok(!m.crossesZero)
  const crossing = tideModel(history(20, () => false, (i) => (i - 10) * 50), 'EUR')!
  assert.ok(crossing.crossesZero)
  // The hair of zero only when the net crosses it, never because the air under a low balance goes below zero.
  assert.notEqual(tideDrawing(crossing, frame, tideDomain(crossing)).zero, null)
  const low = tideModel(history(20, () => false, (i) => 300 + (i % 5) * 900), 'EUR')!
  assert.ok(low.lo < 0 && !low.crossesZero)
  assert.equal(tideDrawing(low, frame, tideDomain(low)).zero, null)
  const flat = airy([5, 5, 5])
  assert.ok(flat.lo < 5 && flat.hi > 5, 'all equal still has height')
})

test('the tide in pixels: never a day without its reading, breaks where the line breaks, a zoomed window fits what it shows', () => {
  const m = tideModel(history(120, (i) => i >= 50 && i < 57), 'EUR')!
  const whole = tideDrawing(m, frame, tideDomain(m))
  assert.equal(whole.xs.length, m.points.length)
  assert.equal(whole.xs[0], frame.plot.l)
  assert.equal(whole.xs.at(-1), frame.W - frame.plot.r)
  assert.equal(whole.lines.length, 2, 'the line is cut where nothing was read')
  for (const d of [...whole.lines, ...whole.areas]) assert.match(d, /^[MLHVQCZ0-9.,\s-]+$/, 'only what paintShape paints')
  assert.ok(whole.ys.every((y) => y >= frame.plot.t && y <= frame.H - frame.plot.b))
  // The aguada of the tide goes through the hand without a filter, the same every time.
  const painted = paintShape(whole.areas[0]!, 7, HAND.tide, { to: 'base', y: whole.base })
  assert.deepEqual(paintShape(whole.areas[0]!, 7, HAND.tide, { to: 'base', y: whole.base }), painted)
  // A window of indices: the domain in days, with air; the line outside it falls outside the plot.
  const domain = tideDomain(m, { from: 80, to: 95 })
  assert.ok(domain.t0 < m.points[80]!.t && domain.t1 > m.points[95]!.t)
  const near = tideDrawing(m, frame, domain)
  assert.ok(near.xs[80]! > frame.plot.l && near.xs[95]! < frame.W - frame.plot.r)
  assert.ok(near.xs[70]! < frame.plot.l && near.xs[110]! > frame.W - frame.plot.r)
  assert.ok(near.perDay > whole.perDay * 5)
  const visible = near.ys.slice(80, 96)
  assert.ok(Math.min(...visible) < frame.plot.t + 20 && Math.max(...visible) > frame.H - frame.plot.b - 20, 'y fits what is seen')
  assert.deepEqual(tideDomain(m, { from: 0, to: m.points.length - 1 }), tideDomain(m), 'the whole window is no window')
})

test('what the net did over a stretch: either way round, to the cent, in days', () => {
  const m = tideModel([{ date: '2026-11-03', totals: { EUR: 12340.25 } }, { date: '2026-11-05', totals: { EUR: 12100.1 } }, { date: '2026-11-17', totals: { EUR: 11920.1 } }], 'EUR')!
  assert.deepEqual(tideChange(m, 0, 2), { from: '2026-11-03', to: '2026-11-17', change: -420.15, days: 14 })
  assert.deepEqual(tideChange(m, 2, 0), tideChange(m, 0, 2))
  assert.equal(tideChange(m, 1, 1).change, 0)
})

test('the pulse adds up with the list: cumulative, never going down, the month before from where it was kept, and where this month goes above', () => {
  const { accounts, rows } = inventedBank(3, TODAY, 70, 4)
  const facts = factsFor(rows, accounts, 'EUR', TODAY)
  const m = pulseModel(facts, TODAY)!
  assert.equal(m.month, '2026-11')
  assert.equal(m.previous, '2026-10')
  assert.equal(m.length, 31)
  assert.equal(m.today, 16)
  assert.equal(m.now.length, 16)
  // Day by day, the same as the list's sums up to that day.
  for (let d = 1; d <= 16; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`
    assert.equal(m.now[d - 1], tallyOf(facts, '2026-11-01', day).out, day)
  }
  for (let i = 1; i < m.now.length; i++) assert.ok(m.now[i]! >= m.now[i - 1]!, 'cumulative never goes down')
  assert.equal(m.before!.length, 31)
  assert.equal(m.before!.at(-1), tallyOf(facts, '2026-10-01', '2026-10-31').out)
  for (const [a, b] of m.above) for (let i = a; i <= b; i++) assert.ok(m.now[i]! > m.before![i]!)
  for (let i = 0; i < m.now.length; i++) if (!m.above.some(([a, b]) => i >= a && i <= b)) assert.ok(m.now[i]! <= m.before![i]!)
  // Kept only from the 18th of last month: the line before starts there; nothing before it is invented.
  const late = factsFor(rows.filter((r) => (r.date ?? '') >= '2026-10-18'), accounts, 'EUR', TODAY)
  const p = pulseModel(late, TODAY)!
  assert.ok(p.before!.slice(0, 17).every((v) => v === null))
  assert.equal(p.before![17], tallyOf(late, '2026-10-18', '2026-10-18').out)
  // Nothing kept of last month: no line before; nothing at all to draw: no pulse.
  const fresh = factsFor(rows.filter((r) => (r.date ?? '') >= '2026-11-01'), accounts, 'EUR', TODAY)
  assert.equal(pulseModel(fresh, TODAY)!.before, null)
  assert.equal(pulseModel(factsFor([], accounts, 'EUR', TODAY), TODAY), null)
})

test('the pulse in pixels: from zero up, the gap only where this month goes above, closed and paintable', () => {
  const { accounts, rows } = inventedBank(5, TODAY, 70, 4)
  const m = pulseModel(factsFor(rows, accounts, 'EUR', TODAY), TODAY)!
  const d = pulseDrawing(m, frame)
  assert.equal(d.xs.length, 31)
  assert.equal(d.y(0), frame.H - frame.plot.b, 'zero is the base')
  assert.ok(d.y(m.top) > frame.plot.t, 'the top has air')
  assert.equal(d.gaps.length, m.above.length)
  for (const g of d.gaps) {
    assert.match(g, /Z$/)
    assert.doesNotThrow(() => paintShape(g, 9, HAND.chart))
  }
  assert.ok(d.now.startsWith('M') && d.before.startsWith('M'))
  assert.equal(monthOf(TODAY as DayKey), m.month)
})

test('where nothing was read the tide says so calmly: each side of a hole has its end, and nothing is drawn in it', () => {
  const m = tideModel(history(120, (i) => i >= 50 && i < 57), 'EUR')!
  const whole = tideDrawing(m, frame, tideDomain(m))
  assert.deepEqual(m.runs, [[0, 49], [50, 112]])
  assert.equal(whole.holes.length, 1, 'one hole, between its two runs')
  const [hole] = whole.holes
  assert.deepEqual([hole!.x0, hole!.y0, hole!.x1, hole!.y1], [whole.xs[49], whole.ys[49], whole.xs[50], whole.ys[50]], 'from the last day read to the next')
  assert.ok(hole!.x1 - hole!.x0 > whole.perDay * 6, 'as wide as the days unread')
  // A window that does not reach the hole has none; nor does a tide read every day.
  const near = tideDrawing(m, frame, tideDomain(m, { from: 80, to: 95 }))
  assert.equal(near.holes.length, 0)
  const full = tideModel(history(60), 'EUR')!
  assert.equal(tideDrawing(full, frame, tideDomain(full)).holes.length, 0)
})
