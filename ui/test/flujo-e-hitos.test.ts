import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { flowHits } from '../src/components/chat/visual/chart-hits.ts'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { FLOW, flowModel, layoutFlow, ribbonAt, ribbonPath, type FlowLayout } from '../src/components/chat/visual/flow.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import { layoutUpright, MARK, placeMarks } from '../src/components/chat/visual/layout.ts'
import { drawn, upright } from '../src/components/chat/visual/plot.ts'
import { readout } from '../src/components/chat/visual/readout.ts'
import { summary } from '../src/components/chat/visual/summary.ts'
import type { Chart, FlowChart } from '../src/components/chat/visual/types.ts'
import type { Exploring } from '../src/components/explore/state.ts'
import es from '../src/i18n/es/index.ts'
import { html, load } from './support/render.ts'

/*
 * V4 · Flujo e hitos (docs/visual/critica.md §11.4, diseno-visuales.md §1.6, §2.7–2.8, §5.2–5.3): a flow laid out,
 * explored and drawn as water, with its own light; milestones on a category axis, drawn, in the ficha and in the
 * numbers. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
type Comp = (p: Record<string, unknown> & { children?: ReactNode }) => unknown
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|<filter/
const NBSP = /[\u00a0\u202f]/g
const plain = (s: string | undefined) => (s ?? '').replace(NBSP, ' ')
const near = (a: number, b: number, d = 0.5) => Math.abs(a - b) <= d

const salary: FlowChart = {
  type: 'flow',
  title: 'A dónde va el sueldo',
  format: 'currency',
  currency: 'EUR',
  links: [
    { from: 'Nómina', to: 'Casa', value: 1150 },
    { from: 'Nómina', to: 'Comida', value: 420 },
    { from: 'Nómina', to: 'Ahorro', value: 530 },
    { from: 'Extras', to: 'Ahorro', value: 300 },
    { from: 'Casa', to: 'Alquiler', value: 850 },
    { from: 'Casa', to: 'Luz', value: 300 },
    { from: 'Ahorro', to: 'Fondo', value: 830 },
  ],
}
const width = (m: ReturnType<typeof flowModel>) => (i: number) => textWidth(m.names[i]!, 12) + 30

// ── The flow, laid out ──────────────────────────────────────────────────────────────────────────────────────────

test('a flow\'s columns come from its longest path; each pair once; what cannot be drawn is left out', () => {
  const m = flowModel(salary)
  assert.deepEqual(m.names, ['Nómina', 'Casa', 'Comida', 'Ahorro', 'Extras', 'Alquiler', 'Luz', 'Fondo'])
  assert.deepEqual(m.col, [0, 1, 1, 1, 0, 2, 2, 2])
  assert.equal(m.cols, 3)
  // A name is as tall as the larger of what comes in and what goes out.
  assert.equal(m.value[m.names.indexOf('Ahorro')], 830)
  assert.equal(m.value[m.names.indexOf('Nómina')], 2100)
  // A shortcut does not pull a name back: the longest path decides.
  const skip = flowModel({ type: 'flow', links: [{ from: 'a', to: 'b', value: 1 }, { from: 'b', to: 'c', value: 1 }, { from: 'a', to: 'c', value: 1 }] })
  assert.deepEqual(skip.col, [0, 1, 2])
  // Arriving some other way: pairs summed, nothing to itself, nothing of nothing, no circle back.
  const odd = flowModel({ type: 'flow', links: [{ from: 'a', to: 'b', value: 2 }, { from: 'a', to: 'b', value: 3 }, { from: 'b', to: 'b', value: 9 }, { from: 'b', to: 'c', value: 0 }, { from: 'b', to: 'a', value: 1 }, { from: 'b', to: 'c', value: Number.NaN }, null as never, { from: 'b', to: 'c', value: 4 }] })
  assert.deepEqual(odd.links, [{ from: 0, to: 1, value: 5 }, { from: 1, to: 2, value: 4 }])
  assert.deepEqual(odd.col, [0, 1, 2])
  assert.equal(drawn(salary), true)
  assert.equal(drawn({ type: 'flow', links: [{ from: 'a', to: 'a', value: 1 }] }), false)
})

test('every flow is as wide at both ends as its value, they fill each name exactly, and no two names of a column touch', () => {
  const m = flowModel(salary)
  for (const W of [320, 343, 592, 1000]) {
    const L = layoutFlow(m, W, width(m))
    for (const [i, nd] of L.nodes.entries()) {
      const out = L.outs[i]!.reduce((s, j) => s + L.ribbons[j]!.w, 0)
      const into = L.ins[i]!.reduce((s, j) => s + L.ribbons[j]!.w, 0)
      assert.ok(near(Math.max(out, into), nd.y1 - nd.y0), `${W}: ${nd.name}`)
      // Out of a name from its top, one after the other.
      L.outs[i]!.reduce((at, j) => (assert.ok(near(L.ribbons[j]!.sy, at, 0.01)), at + L.ribbons[j]!.w), nd.y0)
      L.ins[i]!.reduce((at, j) => (assert.ok(near(L.ribbons[j]!.ty, at, 0.01)), at + L.ribbons[j]!.w), nd.y0)
    }
    for (const o of L.order) {
      for (let k = 1; k < o.length; k++) {
        const [a, b] = [L.nodes[o[k - 1]!]!, L.nodes[o[k]!]!]
        assert.ok(b.y0 >= a.y1 + FLOW.tight - 1e-6, `${W}: ${a.name} and ${b.name} overlap`)
        assert.ok(b.mid - a.mid >= FLOW.line - 1e-6, `${W}: their words would touch`)
      }
      for (const i of o) assert.ok(L.nodes[i]!.y0 >= 0 && L.nodes[i]!.y1 <= L.H, 'inside the chart')
    }
    // The water is written with curves the paint can read: M L C Z only.
    for (const r of L.ribbons) assert.match(r.d, /^M[\d. -]+C[\d. -]+L[\d. -]+C[\d. -]+Z$/)
  }
  // Always the same picture for the same flow and width.
  assert.deepEqual(layoutFlow(m, 592, width(m)), layoutFlow(m, 592, width(m)))
})

test('the names of a column are ordered by where the water comes from, so it crosses as little as it can', () => {
  // Written in the worst order: the second source feeds the first target.
  const m = flowModel({ type: 'flow', links: [{ from: 'A', to: 'Y', value: 10 }, { from: 'B', to: 'X', value: 10 }] })
  const L = layoutFlow(m, 592, width(m))
  const [y, x] = [L.nodes[m.names.indexOf('Y')]!, L.nodes[m.names.indexOf('X')]!]
  const [a, b] = [L.nodes[m.names.indexOf('A')]!, L.nodes[m.names.indexOf('B')]!]
  assert.equal(y.mid < x.mid, a.mid < b.mid, 'Y stands by A, X by B: the two flows do not cross')
})

test('where a flow is across: 0 at its source, 1 at its target, a half at its middle; nothing outside it', () => {
  const r = { x0: 100, x1: 300 }
  assert.equal(ribbonAt(r, 100), 0)
  assert.ok(near(ribbonAt(r, 300)!, 1, 1e-9))
  assert.ok(near(ribbonAt(r, 200)!, 0.5, 1e-9))
  assert.equal(ribbonAt(r, 99), undefined)
  // It follows the drawn curve: the point at t on the top edge is where ribbonAt says it is.
  const d = ribbonPath(100, 300, 40, 140, 10)
  assert.equal(d, 'M100 40C200 40 200 140 300 140L300 150C200 150 200 50 100 50Z')
  for (const t of [0.2, 0.37, 0.8]) {
    const x = (1 - t) ** 3 * 100 + 3 * (1 - t) ** 2 * t * 200 + 3 * (1 - t) * t * t * 200 + t ** 3 * 300
    const y = (1 - t) ** 3 * 40 + 3 * (1 - t) ** 2 * t * 40 + 3 * (1 - t) * t * t * 140 + t ** 3 * 140
    assert.ok(near(40 + 100 * ribbonAt(r, x)!, y, 1e-6), `t ${t}`)
  }
})

test('twenty-four names are legible at 375 px: none touches another in its column and each keeps its words', () => {
  const many = ['Alquiler', 'Luz', 'Agua', 'Internet', 'Móvil', 'Súper', 'Mercado', 'Panadería', 'Cafés', 'Cenas', 'Cine', 'Libros', 'Gimnasio', 'Farmacia', 'Ropa', 'Regalos', 'Tren', 'Gasolina']
  const c: FlowChart = {
    type: 'flow',
    links: [
      { from: 'Nómina', to: 'Cuenta', value: 2100 },
      { from: 'Clases', to: 'Cuenta', value: 300 },
      { from: 'Intereses', to: 'Cuenta', value: 40 },
      { from: 'Regalo', to: 'Efectivo', value: 150 },
      ...many.map((to, i) => ({ from: i % 5 === 4 ? 'Efectivo' : 'Cuenta', to, value: 20 + ((i * 37) % 300) })),
    ],
  }
  const m = flowModel(c)
  assert.equal(m.names.length, 24)
  const L = layoutFlow(m, 343, width(m))
  for (const o of L.order) for (let k = 1; k < o.length; k++) assert.ok(L.nodes[o[k]!]!.mid - L.nodes[o[k - 1]!]!.mid >= 13, 'a line each')
  // The names at the ends have their room; none is cut to less than its first four letters.
  for (const nd of L.nodes) if (nd.col !== 1) assert.ok(nd.room >= Math.min(textWidth(nd.name, 12), textWidth(nd.name.slice(0, 4), 12) + 8), nd.name)
})

// ── The flow, explored ──────────────────────────────────────────────────────────────────────────────────────────

const frameOf = (c: FlowChart, W = 592) => {
  const m = flowModel(c)
  const L = layoutFlow(m, W, width(m))
  return { m, L, f: flowHits(L, width(m))! }
}

test('the light finds a name by its ink or its words, and the water by where it runs; the thinnest where they cross', () => {
  const { m, L, f } = frameOf(salary)
  assert.equal(f.kind, 'free')
  const casa = m.names.indexOf('Casa')
  const nd = L.nodes[casa]!
  assert.deepEqual(f.hits.at(nd.x + 1, (nd.y0 + nd.y1) / 2), { k: 'node', i: casa })
  assert.deepEqual(f.hits.at(nd.x + 3 + 20, nd.mid), { k: 'node', i: casa }, 'its words too')
  const r = L.ribbons.find((x) => x.from === m.names.indexOf('Nómina') && x.to === casa)!
  const xm = (r.x0 + r.x1) / 2
  const top = r.sy + (r.ty - r.sy) * ribbonAt(r, xm)!
  assert.deepEqual(f.hits.at(xm, top + r.w / 2), { k: 'link', i: r.link })
  assert.equal(f.hits.at(xm, -50), undefined)
  // Its anchor is the middle of its water.
  const a = f.hits.anchor({ k: 'link', i: r.link })
  assert.ok(near(a.x, xm) && near(a.y, top + r.w / 2))
})

test('the keys follow the water: → out of a name and on to where it goes, ← back, ↑ ↓ along a column or a name\'s flows', () => {
  const { m, L, f } = frameOf(salary)
  const h = f.hits
  const first = h.step(undefined, 'next')!
  assert.equal(first.k, 'node')
  assert.equal(L.nodes[(first as { i: number }).i]!.col, 0)
  const nomina = { k: 'node', i: m.names.indexOf('Nómina') } as const
  const out = h.step(nomina, 'next')!
  assert.equal(out.k, 'link')
  assert.equal(L.ribbons[(out as { i: number }).i]!.from, nomina.i)
  assert.deepEqual(h.step(out, 'prev'), nomina)
  const there = h.step(out, 'next')!
  assert.deepEqual(there, { k: 'node', i: L.ribbons[(out as { i: number }).i]!.to })
  // The next flow of the same name, and the name under it in its column.
  const second = h.step(out, 'down')!
  assert.equal(L.ribbons[(second as { i: number }).i]!.from, nomina.i)
  const col = L.order[0]!
  assert.deepEqual(h.step({ k: 'node', i: col[0]! }, 'down'), { k: 'node', i: col[1]! })
  assert.equal(h.step({ k: 'node', i: col.at(-1)! }, 'down'), undefined)
  assert.equal(h.step({ k: 'node', i: m.names.indexOf('Fondo') }, 'next'), undefined, 'where the water ends')
})

test('a flow\'s ficha: from where to where, how much and its share of where it comes from; a name, where it goes', () => {
  const { m, L } = frameOf(salary)
  const r = L.ribbons.find((x) => m.names[x.from] === 'Nómina' && m.names[x.to] === 'Casa')!
  const one = readout(salary, { lit: { spot: { k: 'link', i: r.link }, by: 'mouse' }, picked: [] }, 'es')!
  assert.deepEqual([one.kicker, plain(one.value), plain(one.delta?.text)], ['Nómina → Casa', '1150 €', '55 % de Nómina'])
  assert.equal(plain(one.spoken), 'De Nómina a Casa: 1150 €. 55 % de Nómina.')
  const casa = readout(salary, { lit: { spot: { k: 'node', i: m.names.indexOf('Casa') }, by: 'key' }, picked: [] }, 'es')!
  assert.deepEqual([casa.kicker, plain(casa.value)], ['Casa', '1150 €'])
  assert.deepEqual(casa.rows.map((x) => [x.name, plain(x.value)]), [['→ Alquiler', '850 €'], ['→ Luz', '300 €']])
  // Where the water ends, where it comes from.
  const ahorro = readout(salary, { picked: [{ k: 'node', i: m.names.indexOf('Fondo') }] }, 'es')!
  assert.deepEqual(ahorro.rows.map((x) => x.name), ['← Ahorro'])
  // More flows than fit: the largest five and one row for the rest.
  const wide: FlowChart = { type: 'flow', links: Array.from({ length: 9 }, (_, i) => ({ from: 'Sueldo', to: `G${i}`, value: 10 * (i + 1) })) }
  const rows = readout(wide, { lit: { spot: { k: 'node', i: 0 }, by: 'mouse' }, picked: [] }, 'es')!.rows
  assert.deepEqual(rows.map((x) => x.name), ['→ G8', '→ G7', '→ G6', '→ G5', '→ G4', es.visual.yMas.replace('{n:num}', '4')])
  assert.equal(rows.at(-1)!.value, '100')
  for (const x of [one, casa, ahorro]) assert.doesNotMatch(`${x.kicker}${x.value}${x.spoken}${JSON.stringify(x.rows)}`, /NaN|undefined/)
})

test('a flow\'s numbers: from, to, how much and its share of the source; its sentence names the largest', () => {
  const t = chartTable(salary, 'es')
  assert.deepEqual(t.columns, [es.visual.vDe, es.visual.vA, es.chat.vValor, es.visual.vDelOrigen])
  assert.deepEqual(t.raw[0]!.slice(0, 3), ['Nómina', 'Casa', 1150])
  assert.deepEqual(t.rows[0]!.map(plain), ['Nómina', 'Casa', '1150 €', '55 %'])
  assert.equal(plain(summary(salary, 'es')), 'A dónde va el sueldo: 7 flujos. El flujo mayor va de Nómina a Casa: 1150 €.')
})

test('a flow is drawn as water: a painted band per flow, an ink stroke per name, the names as text, nothing from outside', async () => {
  const { FlowPlot, FlowLight, flowWords, wordsWidth } = await load<{ FlowPlot: Comp; FlowLight: Comp; flowWords: (c: FlowChart, m: ReturnType<typeof flowModel>, l: string) => { name: string; value: string }[]; wordsWidth: (w: { name: string; value: string }) => number }>('src/chat/plot/Flow.tsx')
  const m = flowModel(salary)
  const words = flowWords(salary, m, 'es')
  const L: FlowLayout = layoutFlow(m, 592, (i) => wordsWidth(words[i]!))
  const svg = html(createElement(FlowPlot as never, { L, words, label: 'x', seed: 3 }))
  assert.equal((svg.match(/class="(pp-wash|fill) s[1-4] pf-ribbon"/g) ?? []).length, salary.links.length, 'a band of water per flow')
  assert.equal((svg.match(/class="pf-node"/g) ?? []).length, m.names.length)
  assert.match(plain(svg), /class="value pf-name"[^>]*>Nómina<tspan class="pf-v"> 2100 €<\/tspan><\/text>/)
  assert.ok([...svg.matchAll(/ d="([^"]*)"/g)].every((x) => !/[Aa]/.test(x[1]!)), 'no arc command')
  assert.doesNotMatch(svg, SAFE)
  assert.doesNotMatch(svg, /NaN|undefined/)
  // The water of the first column is sea; the next, light.
  assert.match(svg, /class="(pp-wash|fill) s1 pf-ribbon"/)
  assert.match(svg, /class="(pp-wash|fill) s2 pf-ribbon"/)
  // Under the light: the rest of the water under paper, the beam in its own blended layer, and the names over both.
  const casa = m.names.indexOf('Casa')
  const lit: Exploring = { lit: { spot: { k: 'node', i: casa }, by: 'key' }, picked: [] }
  const over = html(createElement(FlowLight as never, { L, words, seen: lit }))
  assert.match(over, /class="pl-flow pl-flow-veil"/)
  assert.match(over, /class="pl-flow pl-flow-light"/)
  assert.equal((over.match(/fill="url\(#[^)]+b\)"/g) ?? []).length, L.outs[casa]!.length + L.ins[casa]!.length, 'every flow of the name is lit')
  assert.match(over, /class="ex-ring"/, 'with the keys, the ring of the lamp')
  assert.match(over, />Casa<tspan/)
  assert.doesNotMatch(over, SAFE)
  assert.equal(html(createElement(FlowLight as never, { L, words, seen: { picked: [] } })), '', 'nothing looked at, nothing over it')
})

// ── Milestones ───────────────────────────────────────────────────────────────────────────────────────────────────

const months = ['jun', 'jul', 'ago', 'sep', 'oct', 'nov']
const spend: C<'bar'> = { type: 'bar', title: 'Gasto', format: 'currency', currency: 'EUR', labels: months, series: [{ name: 'Gasto', values: [1100, 1320, 980, 1210, 1240, 840] }], marks: [{ at: 'ago', label: 'rebajas' }, { at: 'sep', label: 'vuelta al cole' }, { at: 'zzz', label: 'nunca' }] }

test('milestones stand on their category, once each; their words go on one line, or on the next when they would touch', () => {
  const m = upright(spend, 'es')
  assert.deepEqual(m.marks, [{ i: 2, label: 'rebajas' }, { i: 3, label: 'vuelta al cole' }])
  const x = (i: number) => 50 + 40 * i
  const placed = placeMarks([{ i: 0, label: 'uno' }, { i: 1, label: 'un hito bastante largo' }, { i: 6, label: 'lejos' }], x, 0, 400)
  assert.deepEqual(placed.map((p) => p.row), [0, 1, 0])
  // Kept inside the plot: at its left edge it starts there.
  assert.equal(placeMarks([{ i: 0, label: 'empieza el año' }], () => 2, 0, 400)[0]!.anchor, 'start')
  // Both lines taken: cut to what is left on the freer one, never under three letters.
  const crowd = placeMarks([0, 1, 2].map((i) => ({ i, label: 'hito largo de verdad' })), (i) => 100 + i * 4, 0, 400)
  assert.deepEqual(crowd.map((p) => [p.row, p.text]), [[0, 'hito largo de verdad'], [1, 'hito largo de verdad'], [0, '']], 'too far from its hairline: unwritten')
  const close = placeMarks([{ i: 0, label: 'a' }, { i: 1, label: 'b' }, { i: 2, label: 'otra cosa más' }], (i) => 100 + i * 6, 0, 160)
  assert.equal(close[2]!.row, 0)
  assert.match(close[2]!.text, /…$/, 'just after the words before, cut to the room left')
  assert.ok(close[2]!.tx - close[2]!.x <= MARK.drift)
  // The plot keeps its height: the room for the words is added over it.
  const L = layoutUpright(m, 640, 'es')
  const bare = layoutUpright(upright({ ...spend, marks: undefined }, 'es'), 640, 'es')
  assert.equal(L.H - bare.H, L.f.t - bare.f.t)
  assert.ok(L.f.t - bare.f.t >= MARK.line)
})

test('a milestone is drawn: a dashed hairline at its category and its words over the plot; its numbers get a column', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const svg = html(createElement(UprightPlot as never, { m: upright(spend, 'es'), W: 640, locale: 'es', label: 'x' }))
  assert.match(svg, /<text class="pp-mark" [^>]*>rebajas<\/text>/)
  assert.match(svg, /<text class="pp-mark" [^>]*>vuelta al cole<\/text>/)
  assert.equal((svg.match(/class="pp-mark-line"/g) ?? []).length, 2)
  assert.doesNotMatch(svg, />nunca</)
  const t = chartTable(spend, 'es')
  assert.equal(t.columns.at(-1), es.visual.vHito)
  assert.deepEqual(t.raw.map((r) => r.at(-1)), ['', '', 'rebajas', 'vuelta al cole', '', ''])
  assert.equal(readout(spend, { lit: { spot: { k: 'cat', i: 3 }, by: 'mouse' }, picked: [] }, 'es')!.note, es.visual.hito.replace('{label}', 'vuelta al cole'))
})

test('a flow is explored inside the light, as a picture that says its sentence, and stays text', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const flow = html(createElement(Plot as never, { chart: salary, locale: 'es', width: 592 }))
  assert.match(flow, /<div class="pl-stage" data-plot="flow"/)
  assert.match(flow, /class="ex-surface"/)
  assert.match(flow, /role="img" aria-label="A dónde va el sueldo: 7 flujos\./)
  assert.doesNotMatch(flow, SAFE)
})
