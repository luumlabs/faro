import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { createElement, type ReactNode } from 'react'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { temporalCategories } from '../src/components/chat/visual/format.ts'
import { firstColumnNamesRows } from '../src/components/chat/table-heading.ts'
import { lyingHits, ringHits, splitHits, uprightHits } from '../src/components/chat/visual/chart-hits.ts'
import { layoutLying, layoutParts, layoutUpright } from '../src/components/chat/visual/layout.ts'
import { asFigures, falls, lying, progress, upright } from '../src/components/chat/visual/plot.ts'
import { readout } from '../src/components/chat/visual/readout.ts'
import { columnKind, sortOrder, tsv } from '../src/components/chat/visual/sort.ts'
import { summary } from '../src/components/chat/visual/summary.ts'
import type { Chart } from '../src/components/chat/visual/types.ts'
import type { Spot } from '../src/components/explore/hits.ts'
import type { Exploring } from '../src/components/explore/state.ts'
import es from '../src/i18n/es/index.ts'
import { html, load } from './support/render.ts'

/*
 * V1 · La luz en el chat (docs/visual/critica.md §11.3, diseno-visuales.md §1–§2.8): where the light falls in each
 * chart of the chat, what the ficha and the live region say for a category, two picked and a stretch, the sentence a
 * screen reader hears for the whole chart, and the numbers that sort and copy. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
const months = ['jun', 'jul', 'ago', 'sep', 'oct', 'nov']
const spend: C<'bar'> = { type: 'bar', title: 'Gasto por mes', format: 'currency', currency: 'EUR', labels: months, series: [{ name: 'Gasto', values: [1100, 1320, 980, 1210, null, 840] }], marks: [{ at: 'ago', label: 'rebajas' }] }
const two: C<'bar'> = { type: 'bar', title: 'Casa y comida', format: 'currency', currency: 'EUR', labels: months, stacked: true, series: [{ name: 'Casa', values: [500, 520, 480, 510, 530, 400] }, { name: 'Comida', values: [300, 340, 280, 320, 310, 250] }] }
const temp: Extract<Chart, { type: 'line' | 'area' }> = { type: 'line', title: 'Temperatura', unit: '°C', labels: ['L', 'M', 'X', 'J', 'V'], series: [{ name: 'Máxima', values: [20, 23, null, 25, 26] }, { name: 'Mínima', values: [12, 13, 14, 15, 15] }] }
const lit = (spot: Spot, by: 'mouse' | 'touch' | 'key' = 'mouse'): Exploring => ({ lit: { spot, by }, picked: [] })
const cat = (i: number, s?: number): Spot => (s === undefined ? { k: 'cat', i } : { k: 'cat', i, s })
const NBSP = / | /g
const plain = (s: string | undefined) => (s ?? '').replace(NBSP, ' ')

// ── What the ficha says ─────────────────────────────────────────────────────────────────────────────────────────────

test('one category: its name as the kicker, its value in the visual\'s language, its milestone; with several series a row each and the Total of a stack', () => {
  const r = readout(spend, lit(cat(2)), 'es')!
  assert.deepEqual([r.kicker, plain(r.value), r.rows, r.note], ['ago', '980 €', [], es.visual.hito.replace('{label}', 'rebajas')])
  assert.equal(plain(r.spoken), 'ago: 980 €. Hito: rebajas.')
  assert.equal(plain(readout(spend, lit(cat(4)), 'es')!.value), es.visual.sinDato, 'a gap is said as such, never 0')
  const s = readout(two, lit(cat(1)), 'es')!
  assert.equal(s.value, '', 'with rows, the rows are the figures')
  // The tones are the ones the picture is painted in (tones.ts): sea, then light; the Total in the faint ink.
  assert.deepEqual(s.rows.map((x) => [x.name, plain(x.value), !!x.strong, x.tone]), [['Casa', '520 €', false, 1], ['Comida', '340 €', false, 2], [es.visual.total, '860 €', true, 5]])
  assert.equal(plain(s.spoken), 'jul. Casa: 520 €. Comida: 340 €. Total: 860 €.')
  // With the keys on one series (↓), that row is strong and that series is what is said.
  const k = readout(two, lit(cat(1, 1), 'key'), 'es')!
  assert.deepEqual(k.rows.map((x) => !!x.strong), [false, true, true])
  assert.equal(plain(k.spoken), 'jul. Comida: 340 €.')
  // A series left alone from the legend reads alone.
  assert.equal(plain(readout(two, lit(cat(1)), 'es', { solo: 1 })!.value), '340 €')
})

test('two picked: their difference from the first on the axis to the second, whatever the order, its % in soft ink and none from zero', () => {
  const r = readout(spend, { picked: [cat(3), cat(1)] }, 'es')!
  assert.equal(r.kicker, 'jul → sep')
  assert.equal(plain(r.value), '-110 €')
  assert.deepEqual(r.delta && { ...r.delta, text: plain(r.delta.text) }, { text: '-8,3 %', tone: 'soft' })
  assert.equal(plain(r.spoken), 'De jul a sep: -110 € (-8,3 %).')
  // Lit on one of the two (the second click is still under the cursor): the difference; lit elsewhere: that one.
  assert.equal(readout(spend, { lit: { spot: cat(3), by: 'mouse' }, picked: [cat(1), cat(3)] }, 'es')!.kicker, 'jul → sep')
  assert.equal(readout(spend, { lit: { spot: cat(5), by: 'mouse' }, picked: [cat(1), cat(3)] }, 'es')!.kicker, 'nov')
  // One picked and nothing lit: that one stays.
  assert.equal(readout(spend, { picked: [cat(0)] }, 'es')!.kicker, 'jun')
  const zero: C<'bar'> = { ...spend, series: [{ name: 'x', values: [0, 5, 1, 1, 1, 1] }] }
  assert.equal(readout(zero, { picked: [cat(0), cat(1)] }, 'es')!.delta, undefined, 'no percent from zero')
  // A missing value on either side: said, not computed.
  assert.equal(plain(readout(spend, { picked: [cat(4), cat(1)] }, 'es')!.value), es.visual.sinDato)
  // Several series: a row each with its difference, and the Total of a stack.
  const s = readout(two, { picked: [cat(0), cat(2)] }, 'es')!
  assert.deepEqual(s.rows.map((x) => plain(x.value)), ['-20 €', '-20 €', '-40 €'])
  // The same category picked twice (by the keys on a series, then by a click) is one.
  assert.equal(readout(two, { picked: [cat(1, 0), cat(1)] }, 'es')!.kicker, 'jul')
})

test('a stretch: bars add up (with the average of one series), lines change (with their % and average); several series a row each', () => {
  const r = readout(spend, { picked: [], range: { from: 1, to: 4 } }, 'es')!
  assert.equal(r.kicker, 'jul – oct')
  assert.equal(plain(r.value), '3510 €', 'the gap of oct adds nothing')
  assert.equal(plain(r.note), `${es.visual.media}: 1170 €`)
  assert.equal(plain(r.spoken), `De jul a oct. ${es.visual.suma}: 3510 €. ${es.visual.media}: 1170 €.`)
  const one: Chart = { ...temp, series: [temp.series[1]!] }
  const l = readout(one, { picked: [], range: { from: 0, to: 4 } }, 'es')!
  assert.deepEqual([plain(l.value), plain(l.delta?.text)], ['+3 °C', '+25 %'])
  const s = readout(two, { picked: [], range: { from: 0, to: 1 } }, 'es')!
  assert.deepEqual(s.rows.map((x) => [x.name, plain(x.value)]), [['Casa', '1020 €'], ['Comida', '640 €'], [es.visual.total, '1660 €']])
  assert.equal(s.note, es.visual.suma)
  const both = readout(temp, { picked: [], range: { from: 0, to: 4 } }, 'es')!
  assert.deepEqual(both.rows.map((x) => plain(x.value)), ['+6 °C', '+3 °C'])
  assert.equal(both.note, es.visual.cambio)
})

test('each kind says what it is: a waterfall\'s step and running total, a slice\'s share, a funnel from its start, progress against its goal', () => {
  const w: C<'waterfall'> = { type: 'waterfall', format: 'currency', currency: 'EUR', steps: [{ label: 'Nómina', value: 2100 }, { label: 'Alquiler', value: -800 }, { label: 'Queda', value: 0, total: true }] }
  const a = readout(w, lit(cat(1)), 'es')!
  assert.deepEqual([plain(a.value), plain(a.note)], ['-800 €', `${es.visual.acumulado}: 1300 €`])
  assert.equal(plain(readout(w, lit(cat(2)), 'es')!.value), '1300 €', 'a total says where it stands')
  assert.equal(plain(readout(w, { picked: [cat(0), cat(2)] }, 'es')!.value), '-800 €', 'two steps: how far the running total moved')
  const pie: Extract<Chart, { type: 'pie' | 'donut' }> = { type: 'donut', slices: [{ label: 'Casa', value: 600 }, { label: 'Nada', value: 0 }, { label: 'Ocio', value: 200 }] }
  const p = readout(pie, { lit: { spot: { k: 'part', i: 1 }, by: 'mouse' }, picked: [] }, 'es')!
  assert.deepEqual([p.kicker, p.value, plain(p.delta?.text)], ['Ocio', '200', '25 % del total'], 'a part of nothing is not drawn, nor counted')
  const f: C<'funnel'> = { type: 'funnel', stages: [{ label: 'Visitas', value: 1000 }, { label: 'Compras', value: 120 }] }
  assert.equal(plain(readout(f, lit(cat(1)), 'es')!.note), '12 % del inicio')
  const g: C<'progress'> = { type: 'progress', items: [{ label: 'Ahorro', value: 300, max: 1200 }] }
  const pr = readout(g, lit(cat(0)), 'es')!
  assert.deepEqual([plain(pr.value), plain(pr.note)], ['300 / 1200', '25 % de la meta'])
})

test('no state, no chart, no category ever reads as NaN or undefined', () => {
  const charts: Chart[] = [spend, two, temp, { type: 'area', labels: ['a', 'b'], stacked: true, series: [{ name: 'x', values: [null, null] }, { name: 'y', values: [1, null] }] }, { type: 'combo', labels: ['a', 'b', 'c'], series: [{ name: 'v', values: [1, 2, 3], kind: 'bar' }, { name: 'm', values: [null, 0.5, 0.2], kind: 'line' }] }, { type: 'histogram', bins: [{ from: 0, to: 10, count: 3 }] }]
  for (const c of charts) {
    for (let i = -1; i < 8; i++) {
      for (const s of [lit(cat(i)), lit(cat(i, 0), 'key'), lit(cat(i, 1), 'key'), { picked: [cat(i), cat(i + 1)] }, { picked: [], range: { from: i, to: i + 2 } }] as Exploring[]) {
        const r = readout(c, s, 'es')
        const text = JSON.stringify(r ?? {})
        assert.doesNotMatch(text, /NaN|undefined|Infinity/, `${c.type} ${JSON.stringify(s)}: ${text}`)
      }
    }
  }
})

test('in English the ficha speaks English and its figures follow the visual\'s locale', async () => {
  const before = process.env.FARO_LANG
  process.env.FARO_LANG = 'en'
  try {
    const { readout: en } = await load<{ readout: typeof readout }>('src/components/chat/visual/readout.ts')
    const s = en(two, { picked: [], range: { from: 0, to: 1 } }, 'en-GB')!
    assert.deepEqual(s.rows.map((x) => [x.name, plain(x.value)]), [['Casa', '€1,020'], ['Comida', '€640'], ['Total', '€1,660']])
    assert.equal(plain(s.spoken), 'From jun to jul. Total. Casa: €1,020. Comida: €640. Total: €1,660.')
    assert.equal(plain(en(spend, lit(cat(2)), 'en-GB')!.note), 'Milestone: rebajas')
  } finally {
    if (before === undefined) delete process.env.FARO_LANG
    else process.env.FARO_LANG = before
  }
})

// ── The sentence of the whole chart ─────────────────────────────────────────────────────────────────────────────────

test('a screen reader hears what the chart is about and what stands out, not only «Gráfica: título»', () => {
  assert.equal(plain(summary(spend, 'es')), 'Gasto por mes: 6 categorías. Lo más alto, 1320 € en jul; lo más bajo, 840 € en nov.')
  assert.equal(plain(summary(temp, 'es')), 'Temperatura: 5 categorías. De 20 °C a 26 °C (+30 %).')
  assert.equal(plain(summary(two, 'es')), 'Casa y comida: 6 categorías. Lo más alto, 860 € en jul; lo más bajo, 650 € en nov.', 'a stack: what each category comes to')
  const comparison: Chart = { type: 'bar', labels: ['Norte', 'Sur'], unit: 'km', series: [{ name: 'Mañana', values: [156, 0] }, { name: 'Tarde', values: [-8, 196] }] }
  assert.equal(plain(summary(comparison, 'es')), 'Gráfica: 2 categorías. Lo más alto, 196 km en Sur (Tarde); lo más bajo, -8 km en Norte (Tarde).')
  assert.equal(plain(summary({ type: 'donut', slices: [{ label: 'Casa', value: 3 }, { label: 'Ocio', value: 1 }] }, 'es')), 'Gráfica: 2 categorías. La parte mayor es Casa, con 75 %.')
  assert.equal(plain(summary({ type: 'gauge', title: 'Ahorro', value: 40, min: 0, max: 100 }, 'es')), 'Ahorro: 40 de 100.')
  assert.equal(plain(summary({ type: 'gauge', title: 'Ahorro', value: 40, min: 0, max: 100, target: 60 }, 'es')), 'Ahorro: 40 de 100. Meta: 60.', 'the goal is a tick on the dial: a screen reader hears it in words')
  assert.equal(plain(summary({ type: 'scatter', series: [{ name: 'a', points: [{ x: 1, y: 2 }, { x: 2, y: 3 }] }] }, 'es')), 'Gráfica: 2 puntos.')
  // Whatever arrives broken, a sentence and never a throw.
  assert.equal(summary({ type: 'bar', title: 'Roto', labels: null, series: null } as unknown as Chart, 'es'), 'Roto: 0 categorías.')
})

// ── The numbers: they sort and copy ─────────────────────────────────────────────────────────────────────────────────

test('a column sorts by value, words as she reads them, dates by time; what is empty goes last both ways, and ties keep their order', () => {
  const raw = [['Mesa', 89.5, '2026-03-01'], ['lámpara 10', null, '2026-01-15'], ['Lámpara 2', 129, ''], ['Silla', 89.5, '2025-12-31']]
  assert.deepEqual([0, 1, 2].map((j) => columnKind(raw, j)), ['text', 'number', 'date'])
  assert.deepEqual(sortOrder(raw, 1, 'ascending', 'number', 'es'), [0, 3, 2, 1], 'equal prices keep their order; the empty one last')
  assert.deepEqual(sortOrder(raw, 1, 'descending', 'number', 'es'), [2, 0, 3, 1], 'and still last going down')
  assert.deepEqual(sortOrder(raw, 0, 'ascending', 'text', 'es'), [2, 1, 0, 3], '«2» before «10», capitals or not')
  assert.deepEqual(sortOrder(raw, 2, 'ascending', 'date', 'es'), [3, 1, 0, 2])
})

test('copied, the table is tab-separated with its numbers raw; a tab or a line inside a cell does not break it', () => {
  const text = tsv(['Producto', 'Precio'], [['Mesa\tredonda', 89.5], ['Silla\nnueva', null], ['Lámpara', 1234.5]], [2, 0, 1])
  assert.equal(text, 'Producto\tPrecio\nLámpara\t1234.5\nMesa redonda\t89.5\nSilla nueva\t')
  assert.equal(tsv(['', ''], [['a', 1]], [0]), 'a\t1', 'no header when no column has a name')
})

// ── Where the light falls ───────────────────────────────────────────────────────────────────────────────────────────

test('bars: the band under the pointer, its anchor on the drawn bar, gaps skipped by the keys; ↓ walks the series of a stack and ↑ comes back', () => {
  const m = upright(spend, 'es')
  const L = layoutUpright(m, 640, 'es')
  const f = uprightHits(m, L, 640)!
  assert.equal(f.kind, 'categorical')
  assert.deepEqual(f.plot, { l: L.f.l, t: L.f.t, r: L.f.r, b: L.f.b })
  assert.deepEqual(f.size, { W: 640, H: L.H })
  // Anywhere over a column lights it, not only the bar.
  assert.deepEqual(f.hits.at(L.band.start(2) - L.band.step * 0.1, 5), { k: 'cat', i: 2 })
  const a = f.hits.anchor(cat(1))
  assert.equal(a.x, L.x(1))
  assert.equal(a.y, L.y(1320), 'the anchor is the top of the bar drawn')
  assert.deepEqual([a.box.x0, a.box.x1, a.box.y1], [L.band.start(1), L.band.start(1) + L.band.width, L.base])
  assert.deepEqual(f.hits.step(cat(3), 'next'), cat(5), 'the gap of oct is stepped over')
  assert.equal(f.hits.step(cat(0), 'down'), undefined, 'one series: ↑ ↓ are the page\'s')
  const s = upright(two, 'es')
  const g = uprightHits(s, layoutUpright(s, 640, 'es'), 640, 2)!
  assert.deepEqual(g.hits.step(cat(2), 'down'), cat(2, 0))
  assert.deepEqual(g.hits.step(cat(2, 0), 'down'), cat(2, 1))
  assert.equal(g.hits.step(cat(2, 1), 'down'), undefined)
  assert.deepEqual(g.hits.step(cat(2, 1), 'up'), cat(2, 0))
  assert.deepEqual(g.hits.step(cat(2, 0), 'up'), cat(2), 'back to the whole category')
  assert.deepEqual(g.hits.step(cat(2, 1), 'next'), cat(3, 1), 'along, it keeps the series')
  const L2 = layoutUpright(s, 640, 'es')
  assert.equal(g.hits.anchor(cat(2, 1)).y, L2.y(480 + 280), 'on a stack, a series\' anchor is the top of its own piece')
})

test('lines: the nearest point in x, nothing veiled; a series left alone is where the light stands', () => {
  const m = upright(temp, 'es')
  const L = layoutUpright(m, 375, 'es')
  const f = uprightHits(m, L, 375, 2)!
  assert.equal(f.kind, 'continuous')
  assert.deepEqual(f.hits.at(L.x(2) + 3, 0), cat(2))
  assert.equal(f.hits.anchor(cat(2)).y, L.y(14), 'the point there is (Máxima has none on X)')
  assert.equal(f.hits.anchor(cat(3)).y, L.y(25), 'the highest point')
  assert.equal(f.hits.anchor(cat(3, 1)).y, L.y(15))
  assert.equal(f.hits.step(cat(1, 0), 'next')!.k, 'cat')
  assert.deepEqual(f.hits.step(cat(1, 0), 'next'), cat(2), 'Máxima has no value on X: the light stands on the category')
  const solo = uprightHits(m, L, 375, 2, 1)!
  assert.equal(solo.hits.anchor(cat(3)).y, L.y(15))
  assert.equal(solo.hits.step(cat(3), 'down'), undefined, 'alone, it has no other series')
})

test('names down: the row under the pointer, half way to the next; the light along it; the waterfall\'s totals light too', () => {
  const c: C<'bar'> = { type: 'bar', horizontal: true, labels: ['Súper', 'Bares', 'Casa'], series: [{ name: 'x', values: [37, null, 23] }] }
  const m = lying(c, 'es')
  const L = layoutLying(m, 300)
  const f = lyingHits(m, L, 300)!
  assert.equal(f.kind, 'lying')
  assert.deepEqual(f.plot, { l: L.l, t: 0, r: L.r, b: 0 })
  assert.deepEqual(f.hits.at(10, L.rows[0]!.at + 2), cat(0))
  assert.equal(f.hits.at(10, L.rows[1]!.at + 2), undefined, 'a row without a bar is not lit')
  assert.deepEqual(f.hits.step(cat(0), 'next'), cat(2))
  const a = f.hits.anchor(cat(2))
  assert.deepEqual([a.box.x0, Math.round(a.x)], [L.l, Math.round(L.x(23))])
  const p = progress({ type: 'progress', items: [{ label: 'a', value: 1, max: 2 }, { label: 'b', value: 2, max: 2 }] }, 'es')
  assert.equal(lyingHits(p, layoutLying(p, 300), 300)!.hits.step(undefined, 'last')!.k, 'cat')
  const w = falls({ type: 'waterfall', steps: [{ label: 'a', value: 5 }, { label: 'b', value: -2 }, { label: 't', value: 0, total: true }] })
  const wf = uprightHits(w, layoutUpright(w, 400, 'es'), 400)!
  assert.deepEqual(wf.hits.step(cat(1), 'next'), cat(2))
})

test('the parts of a whole: a slice by its angle from the ring\'s centre; one bar split in its parts by where it lies', () => {
  const ring = layoutParts({ type: 'donut', slices: [{ label: 'a', value: 3 }, { label: 'b', value: 1 }] }, 375)
  const f = ringHits(ring)!
  assert.deepEqual([f.kind, f.size.W, f.size.H], ['radial', ring.D, ring.D])
  const mid = (ring.r0 + ring.R) / 2
  assert.deepEqual(f.hits.at(ring.D / 2 + mid, ring.D / 2), { k: 'part', i: 0 }, 'three o\'clock is in the first three quarters')
  assert.deepEqual(f.hits.at(ring.D / 2 - mid, ring.D / 2 - 2), { k: 'part', i: 1 })
  assert.equal(f.hits.at(ring.D / 2, ring.D / 2), undefined, 'the hole says the total')
  const many = layoutParts({ type: 'pie', slices: Array.from({ length: 7 }, (_, i) => ({ label: `p${i}`, value: i + 1 })) }, 280)
  const s = splitHits(many, 280)!
  assert.equal(s.size.H, many.bar + 10)
  assert.deepEqual(s.hits.at(279.9, 3), { k: 'part', i: 6 })
  assert.deepEqual(s.hits.at(1, 3), { k: 'part', i: 0 })
  const a = s.hits.anchor({ k: 'part', i: 3 })
  assert.ok(a.box.x0 >= many.parts[3]!.from * 280 - 1e-9 && a.box.x1 <= many.parts[3]!.to * 280 + 1e-9)
  assert.ok(a.box.y1 < s.size.H - 1, 'the ink brush of a picked part goes under the bar itself, inside its own room')
  assert.equal(ringHits(many), undefined, 'a split bar is not a ring')
})

// ── The pieces, rendered ────────────────────────────────────────────────────────────────────────────────────────────

type Props = Record<string, unknown> & { children?: ReactNode }
type Comp = (p: Props) => unknown
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)/

test('closed, a chart\'s numbers stay in the page out of sight with nothing to Tab to; open, each heading sorts and the table copies', async () => {
  const { Numbers } = await load<{ Numbers: Comp }>('src/chat/plot/Numbers.tsx')
  const table = { columns: ['', 'Gasto'], rows: [['jun', '1100 €'], ['jul', '1320 €']], raw: [['jun', 1100], ['jul', 1320]] as (string | number | null)[][] }
  const closed = html(createElement(Numbers as never, { chart: spend, table, locale: 'es', id: 'n1', open: false }))
  assert.match(closed, /^<div id="n1" class="pl-numbers sr"><div class="vis-scroll" role="group" aria-label="Gasto por mes">/)
  assert.doesNotMatch(closed, /<button|tabindex/, 'out of sight, nothing in it can take the focus')
  assert.ok(closed.includes('<td class="num">1320 €</td>'))
  const open = html(createElement(Numbers as never, { chart: spend, table, locale: 'es', id: 'n1', open: true }))
  assert.match(open, /<div class="vis-scroll" tabindex="0" role="group"/)
  assert.ok(open.includes(`<button type="button" class="pl-sort" title="${es.visual.ordenarPor.replace('{name}', 'Gasto')}"><span>Gasto</span></button>`))
  assert.ok(open.includes(`aria-label="${es.visual.ordenarPor.replace('{name}', '1')}"`), 'a heading without words still has a name')
  assert.ok(open.includes(`<button type="button" class="pl-copy" aria-label="${es.visual.copiarTabla}" title="${es.visual.copiarTabla}">`))
  assert.doesNotMatch(open + closed, SAFE)
})

test('years identify rows while formatted amounts remain data and a missing observation stays distinct from zero', async () => {
  const { Numbers } = await load<{ Numbers: Comp }>('src/chat/plot/Numbers.tsx')
  const render = (chart: C<'table'>) => html(createElement(Numbers as never, { chart, table: chartTable(chart, 'es'), locale: 'es', open: true }))
  const chart: C<'table'> = { type: 'table', columns: [{ label: 'Año de medición' }, { label: 'Distancia', unit: 'km' }], rows: [[2024, null], [2025, 0]] }
  const years = render(chart)
  assert.match(years, /<th scope="row" class="num">2024<\/th>/)
  assert.ok(years.includes(es.visual.sinDato))
  assert.match(years, /0\s*km/)
  const amounts = render({ ...chart, columns: [{ label: 'Importe' }, { label: 'Distancia' }], rows: [['EUR 125,50', 0], ['29,99 EUR', 1]] })
  assert.doesNotMatch(amounts, /scope="row"/)
  assert.equal(firstColumnNamesRows('Pedido', ['2025-03-01', '2025-03-03']), true)
  assert.equal(firstColumnNamesRows('Distrito', ['Centro Norte', 'Sierra Sur']), true)
  assert.equal(firstColumnNamesRows('N.º de pedido', [102, 103]), true)
  assert.equal(firstColumnNamesRows('Importe', ['125,50 EUR', 'No aplica']), false)
})

test('a table\'s total row stays at the bottom; a legend of several series is made of buttons with their painted drop', async () => {
  const { Numbers } = await load<{ Numbers: Comp }>('src/chat/plot/Numbers.tsx')
  const chart: C<'table'> = { type: 'table', total: true, columns: [{ label: 'Producto' }, { label: 'Precio', format: 'currency' }], rows: [['Mesa', 89.5], ['Lámpara', 129], ['Total', 218.5]] }
  const out = html(createElement(Numbers as never, { chart, table: { columns: ['Producto', 'Precio'], rows: [['Mesa', '89,50 €'], ['Lámpara', '129,00 €'], ['Total', '218,50 €']], raw: chart.rows }, locale: 'es', open: true }))
  assert.match(out, /<tr class="total"><th scope="row">Total<\/th>/)
  assert.ok(out.indexOf('Lámpara') < out.indexOf('<tr class="total">'))
  const { Legend } = await load<{ Legend: Comp }>('src/chat/plot/Legend.tsx')
  const legend = html(createElement(Legend as never, { items: [{ label: 'Casa', tone: 0 }, { label: '<b>Comida</b>', tone: 1 }], solo: 1, onSolo: () => {} }))
  assert.match(legend, /<ul class="plot-legend" data-solo="">/)
  assert.match(legend, /<li data-off=""><button type="button" class="pl-key" aria-pressed="false" title="Solo Casa"><svg class="pl-drop s0" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M[^"]+"><\/path><\/svg><span class="pl-name">Casa<\/span><\/button><\/li>/)
  assert.ok(legend.includes(`aria-pressed="true" title="${es.visual.todasLasSeries}"`))
  assert.ok(legend.includes('&lt;b&gt;Comida&lt;/b&gt;'), 'a series\' name is text, never markup')
  // The parts of a whole: no buttons, the part the light is on marked.
  const parts = html(createElement(Legend as never, { items: [{ label: 'a', tone: 0, value: '3 · 75 %' }, { label: 'b', tone: 1, value: '1 · 25 %' }], lit: 1 }))
  assert.doesNotMatch(parts, /<button/)
  assert.match(parts, /<li data-lit=""><svg class="pl-drop s1"/)
})

/** Visual.tsx with React's rendering replaced (as in cimientos-chat.test.ts): an element is { type, props }. */
function shallow(file: string, dependencies: Record<string, unknown>) {
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const react = { memo: (f: unknown) => f, useMemo: (f: () => unknown) => f(), useState: (v: unknown) => [v, () => {}], useContext: () => undefined, useId: () => 'id' }
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const require = (name: string) => (name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (dependencies[name] ?? {}))
  runInNewContext(code, { module, exports: module.exports, require })
  return module.exports
}
type El = { type: unknown; props: Record<string, any> }
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(n, out)
  else if (node && typeof node === 'object' && 'type' in node) {
    out.push(node as El)
    all((node as El).props?.children, out)
  }
  return out
}

test('a drawn chart in a board: its drawn controls beside the title (no loose word), and its few numbers in the page, closed', async () => {
  const { keptHidden } = await load<{ keptHidden: (t: unknown) => boolean }>('src/chat/plot/Numbers.tsx')
  const { chartTable } = await import('../src/components/chat/visual/data.ts')
  const exports = shallow('chat/Visual.tsx', {
    '../components/chat/visual/read.ts': { readVisual: (v: unknown) => v },
    '../components/chat/visual/data.ts': { chartTable },
    '../components/chat/visual/plot.ts': { asFigures },
    '../ui/Safe.tsx': { Safe: 'Safe' },
    '../i18n/index.ts': { t: (k: string) => k },
    './Chart.tsx': { drawn: (c: Chart) => c.type !== 'table', Plot: 'Plot' },
    './plot/Numbers.tsx': { Numbers: 'Numbers', keptHidden },
    './plot/Controls.tsx': { Controls: 'Controls' },
    './plot/Large.tsx': { Large: 'Large' },
    './context.ts': { useVisualMessage: () => undefined },
    './plot/context.ts': { IN_CHAT: {}, PlotContext: 'PlotContext' },
    '../components/explore/motion.ts': { fresh: () => false, stillNow: () => true },
  })
  const block = (chart: Chart) => {
    const board = exports.Visual({ visual: { kind: 'board', locale: 'es', charts: [chart] } }) as El
    const piece = all(board).find((e) => typeof e.type === 'function' && (e.type as { name: string }).name === 'Piece')!
    const inner = (piece.type as (p: unknown) => El)(piece.props)
    return all((inner.type as (p: unknown) => El)(inner.props))
  }
  const els = block(spend)
  const cap = els.find((e) => e.type === 'figcaption')!
  assert.equal(cap.props.className, 'pl-cap')
  const controls = all(cap.props.children).find((e) => e.type === 'Controls')!
  assert.equal(typeof controls.props.onLarge, 'function')
  assert.deepEqual([controls.props.numbers.open, controls.props.numbers.id], [false, 'id'])
  // The ledger points at the numbers, which are there even closed; «Ver los números» is no longer a word on the page.
  const numbers = els.filter((e) => e.type === 'Numbers')
  assert.equal(numbers.length, 1)
  assert.deepEqual([numbers[0]!.props.open, numbers[0]!.props.id], [false, 'id'])
  assert.ok(!els.some((e) => e.props?.children === 'chat.verLosNumeros'))
  assert.ok(!els.some((e) => e.type === 'Large'), 'nothing is seen large until she asks')
  // Many cells: closed, only the sentence and the drawing; the ledger points at nothing that is not in the page.
  const big: C<'bar'> = { ...spend, labels: Array.from({ length: 160 }, (_, i) => `d${i}`), series: [{ name: 'a', values: Array.from({ length: 160 }, (_, i) => i) }] }
  assert.equal(block(big).filter((e) => e.type === 'Numbers').length, 0)
  const ledger = all(block(big).find((e) => e.type === 'figcaption')!.props.children).find((e) => e.type === 'Controls')!
  assert.equal(ledger.props.numbers.id, undefined, 'no aria-controls to numbers that are not there')
  // A table is its numbers, open (they sort and copy), and has no drawn controls.
  const table = block({ type: 'table', columns: [{ label: 'a' }], rows: [['x'], ['y']] })
  assert.deepEqual(table.filter((e) => e.type === 'Numbers').map((e) => e.props.open), [true])
  assert.ok(!table.some((e) => e.type === 'Controls'))
})

test('dense category bars keep every series label and figure with its category, with the original axes available', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const labels = Array.from({ length: 12 }, (_, i) => `Distrito operativo ${i + 1}`)
  const chart: C<'bar'> = { type: 'bar', labels, unit: 'km', decimals: 3, series: [
    { name: 'Mañana', values: labels.map((_, i) => i ? 1.125 : -2.625) },
    { name: 'Tarde', values: labels.map((_, i) => i ? 0 : null) },
  ] }
  const render = (axes: boolean) => html(createElement(Plot as never, { chart, locale: 'es', width: 280, mode: { axes, setAxes: () => {} } }))
  const rows = render(false)
  assert.equal((rows.match(/class="pl-category-name"/g) ?? []).length, 12)
  assert.equal((rows.match(/class="pl-category-reading"/g) ?? []).length, 24)
  assert.match(rows, /-2,625\s*km/)
  assert.match(rows, /sin dato/)
  assert.match(render(true), /class="ex-surface"/)
  const mixed = { ...chart, series: [{ name: 'Turno', values: labels.map((_, i) => i ? 12 : 0.001) }] }
  const marks = html(createElement(Plot as never, { chart: mixed, locale: 'es', width: 280 }))
  assert.equal((marks.match(/class="pp-pool"/g) ?? []).length, labels.length - 1)
  assert.equal(temporalCategories(['ene.', 'feb.', 'mar.', 'abr.'], 'es'), true)
  assert.equal(temporalCategories(['Q1 2024', 'Q2 2024', 'Q3 2024', 'Q4 2024'], 'en'), true)
  assert.equal(temporalCategories(['Mercado de mayo', 'Mercado de junio'], 'es'), false)
  const many = Array.from({ length: 24 }, (_, i) => `Distrito ${i + 1}`)
  const dense = { ...chart, labels: many, series: Array.from({ length: 4 }, (_, j) => ({ name: `Turno ${j + 1}`, values: many.map((_, i) => 80 + j * many.length + i) })) }
  const compact = html(createElement(Plot as never, { chart: dense, locale: 'es', width: 280 }))
  assert.equal((compact.match(/class="pp-edge"/g) ?? []).length, 96)
  assert.doesNotMatch(compact, /class="pp-pool"/)
})

test('a chart drawn at its width is one tab stop inside the light, the sentence on its picture, the ficha in the ring\'s middle', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const bars = html(createElement(Plot as never, { chart: spend, locale: 'es', width: 640 }))
  assert.match(bars, /<div class="pl-stage" style="width:640px"><div class="ex" style="width:640px;height:\d+px"><div class="ex-surface" data-where="chat" style="width:640px;height:\d+px;touch-action:pan-y" tabindex="0" role="group" aria-roledescription="[^"]+" aria-label="Gasto por mes"/)
  assert.ok(bars.includes(`role="img" aria-label="${summary(spend, 'es')}"`), 'the picture says the whole chart in a sentence')
  const one: Chart = { ...temp, series: [temp.series[0]!] }
  assert.match(html(createElement(Plot as never, { chart: one, locale: 'es', width: 640 })), /role="slider" aria-label="Temperatura"/, 'one series along time is a slider')
  const multi = html(createElement(Plot as never, { chart: temp, locale: 'es', width: 640 }))
  assert.match(multi, /role="group"/)
  assert.match(multi, /<button type="button" class="pl-key" aria-pressed="false" title="Solo Máxima">/)
  const ring = html(createElement(Plot as never, { chart: { type: 'donut', title: 'Partes', slices: [{ label: 'a', value: 3 }, { label: 'b', value: 1 }] }, locale: 'es', width: 640 }))
  assert.match(ring, /<div class="plot-ring"><div class="pl-stage"/)
  // Dots, grids and webs came with the zoom (V5): they are explored too (ui/test/flujo-y-acercar.test.ts).
  const dots = html(createElement(Plot as never, { chart: { type: 'scatter', series: [{ name: 'a', points: [{ x: 1, y: 2 }] }] }, locale: 'es', width: 640 }))
  assert.match(dots, /class="ex"/)
  assert.doesNotMatch(bars + multi + ring + dots, SAFE)
})

test('the drawn controls each keep their 44 points under a finger: the one beside never covers the ledger', () => {
  const css = readFileSync(new URL('../src/styles/plot-light.css', import.meta.url), 'utf8')
  const touch = css.slice(css.indexOf('@media (hover: none), (pointer: coarse) {'))
  const [, inset] = /\.pl-ctl::before \{[^}]*inset: -(\d+)px;/.exec(touch) ?? []
  const [, gap] = /\.pl-controls \{[^}]*gap: (\d+)px;/.exec(touch) ?? []
  assert.ok(inset && gap, 'a finger\'s own reach and room between the drawings')
  assert.ok(30 + 2 * Number(inset) >= 44, 'each one 44 points')
  assert.ok(Number(gap) >= 2 * Number(inset), `two reaches of ${inset} px never meet across ${gap} px`)
  const [, room] = /figcaption\.pl-cap \{[^}]*padding-right: (\d+)px;/.exec(touch) ?? []
  assert.ok(Number(room) >= 2 * 30 + Number(gap), 'the title leaves them their room')
})

test('over a finger the ficha stays put while the finger wobbles: at the chart\'s top while it can, above it only when it must', async () => {
  const { overFinger } = await load<{ overFinger: (f: { x: number; y: number }, box: { w: number; h: number; W: number; below?: number }, above: boolean) => { left: number; top: number; above: boolean } }>('src/explore/Ficha.tsx')
  const box = { w: 120, h: 75, W: 335 }
  // Room for the whole lift: 52 px over the finger.
  assert.deepEqual(overFinger({ x: 160, y: 160 }, box, false), { left: 100, top: 160 - 52 - 75, above: false })
  // A finger reading sideways while it wobbles ±9 px round y 128 (a chart 168 px tall): the ficha never jumps.
  let above = false
  const tops: number[] = []
  for (const y of [128, 119, 137, 120, 136, 119, 128]) {
    const p = overFinger({ x: 160, y }, box, above)
    above = p.above
    tops.push(p.top)
  }
  assert.ok(tops.every((t) => t >= 0), `inside the chart: ${tops}`)
  assert.ok(Math.max(...tops) - Math.min(...tops) <= 18, `it moves with the finger, never by a jump: ${tops}`)
  // High up the chart it goes above it, over the title; it comes back only once the whole lift fits again.
  const up = overFinger({ x: 160, y: 60 }, box, false)
  assert.deepEqual([up.top, up.above], [-75 - 8, true])
  assert.equal(overFinger({ x: 160, y: 120 }, box, true).above, true, 'still too close for the whole lift: it stays above')
  assert.equal(overFinger({ x: 160, y: 130 }, box, true).above, false)
  // Never under the finger, never outside the chart sideways.
  for (const y of [40, 80, 100, 110, 128, 200]) for (const was of [false, true]) {
    const p = overFinger({ x: 330, y }, box, was)
    assert.ok(p.top + box.h <= y - 20, `y ${y}: its lower edge stays clear of the finger`)
    assert.ok(p.left >= 0 && p.left + box.w <= box.W)
  }
})
