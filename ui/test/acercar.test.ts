import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { dotHits, gridHits, uprightHits, webHits } from '../src/components/chat/visual/chart-hits.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import { axisRoom, inView, layoutDots, layoutGrid, layoutUpright, layoutWeb } from '../src/components/chat/visual/layout.ts'
import { upright } from '../src/components/chat/visual/plot.ts'
import { readout } from '../src/components/chat/visual/readout.ts'
import type { Chart, LineChart, ScatterChart } from '../src/components/chat/visual/types.ts'
import { explore, wheelPan, type Exploring } from '../src/components/explore/state.ts'
import es from '../src/i18n/es/index.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * V5 · Acercar (docs/visual/critica.md §11.4, diseno-visuales.md §1.5–1.6, §4.3, §5.2–5.3): a long series zoomed, its
 * layout and its light only for what is in view, moved by its ruler through the kit's own wheel; and the light on
 * dots, cells and webs. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
type Comp = (p: Record<string, unknown> & { children?: ReactNode }) => unknown
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|<filter/
const NBSP = /[\u00a0\u202f]/g
const plain = (s: string | undefined) => (s ?? '').replace(NBSP, ' ')
const near = (a: number, b: number, d = 0.5) => Math.abs(a - b) <= d

// ── Zoom ────────────────────────────────────────────────────────────────────────────────────────────────────────

const days = Array.from({ length: 400 }, (_, i) => `d${i}`)
const steps: LineChart = { type: 'line', title: 'Pasos', labels: days, series: [{ name: 'Pasos', values: days.map((_, i) => 6000 + 3000 * Math.sin(i / 20) + (i === 300 ? 9000 : 0)) }] }

test('zoomed, the bands take only what is in view and the values axis fits it; without a window nothing changes', () => {
  const m = upright(steps, 'es')
  const all = layoutUpright(m, 640, 'es')
  assert.deepEqual([all.from, all.to], [0, 399])
  // A window of all of it is none.
  const whole = layoutUpright(m, 640, 'es', { window: { from: 0, to: 399 } })
  const same = (L: typeof all) => ({ H: L.H, f: L.f, step: L.band.step, x: [0, 7, 399].map(L.x), y: L.y.domain, stride: L.stride })
  assert.deepEqual(same(whole), same(all))
  const z = layoutUpright(m, 640, 'es', { window: { from: 100, to: 159 } })
  assert.deepEqual([z.from, z.to], [100, 159])
  assert.ok(near(z.x(100), z.f.l + z.band.step / 2, 1e-6) && near(z.x(159), 640 - z.f.r - z.band.step / 2, 1e-6), 'the first and the last in view fill the plot')
  assert.ok(z.y.domain[1] < all.y.domain[1], 'the spike at 300 is out of view: the axis fits what is in it')
  assert.deepEqual(inView(400, { from: -5, to: 9.6 }), { from: 0, to: 10 })
  assert.deepEqual(inView(400, undefined), { from: 0, to: 399 })
})

test('zoomed, only what is in view is lit or walked to; a line past an edge reads its edge, bars past it nothing', () => {
  const m = upright(steps, 'es')
  const z = layoutUpright(m, 640, 'es', { window: { from: 100, to: 159 } })
  const f = uprightHits(m, z, 640)!
  assert.deepEqual(f.hits.at(z.x(120), 50), { k: 'cat', i: 120 })
  assert.deepEqual(f.hits.at(0, 50), { k: 'cat', i: 100 }, 'over the axis, the first in view')
  assert.deepEqual(f.hits.step(undefined, 'first'), { k: 'cat', i: 100 })
  assert.deepEqual(f.hits.step(undefined, 'last'), { k: 'cat', i: 159 })
  assert.equal(f.hits.step({ k: 'cat', i: 159 }, 'next'), undefined)
  assert.equal(f.hits.span!.count, 400, 'a stretch and the zoom count in the whole chart')
  assert.equal(f.hits.span!.index(10_000), 159)
  const bars: C<'bar'> = { type: 'bar', labels: days.slice(0, 60), series: [{ name: 'x', values: days.slice(0, 60).map((_, i) => i + 1) }] }
  const mb = upright(bars, 'es')
  const zb = layoutUpright(mb, 640, 'es', { window: { from: 30, to: 44 } })
  const fb = uprightHits(mb, zb, 640)!
  assert.equal(fb.hits.at(zb.f.l - 4, 100), undefined)
  assert.deepEqual(fb.hits.at(zb.band.center(30), 100), { k: 'cat', i: 30 })
  assert.deepEqual([fb.hits.span!.edges(30)[0], fb.hits.span!.edges(44)[1]].map((v) => Math.round(v)), [Math.round(zb.f.l), Math.round(640 - zb.f.r)])
})

test('zoomed, the drawing has only what is in view: the line cut at the plot\'s edges, the names under it, its milestones', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const m = upright({ ...steps, marks: [{ at: 'd120', label: 'en vista' }, { at: 'd300', label: 'fuera' }] }, 'es')
  const t0 = cpuNow()
  const svg = html(createElement(UprightPlot as never, { m, W: 343, locale: 'es', label: 'x', window: { from: 100, to: 159 } }))
  const ms = cpuNow() - t0
  assert.match(svg, /<clipPath id="[^"]+z"><rect /, 'the data stay inside the plot')
  assert.match(svg, />d100</)
  assert.doesNotMatch(svg, />d99<|>d160</)
  assert.match(svg, />en vista</)
  assert.doesNotMatch(svg, />fuera</)
  assert.ok(ms < 40, `${ms.toFixed(1)} ms for a zoomed window of 400 points`)
})

test('zoomed or moved along, the plot stays where it was: the milestones keep their lines, the values axis its room', () => {
  // Thirty days with four milestones that take two lines at full view; four hundred days whose values axis is written
  // «6 mil» in one stretch and «2000» in another; sixty weeks of bars.
  const nov = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
  const gasto: LineChart = { type: 'line', format: 'currency', currency: 'EUR', labels: nov, series: [{ name: 'Gasto', values: nov.map((_, i) => Math.round(42 + 28 * Math.sin(i / 2.6) + (i === 9 ? 160 : 0) + (i === 20 ? 95 : 0))) }], marks: [{ at: nov[9]!, label: 'seguro del coche' }, { at: nov[11]!, label: 'cumpleaños' }, { at: nov[20]!, label: 'rebajas' }, { at: nov[27]!, label: 'cena de empresa' }] }
  const pasos: LineChart = { type: 'line', format: 'integer', labels: days, series: [{ name: 'Pasos', values: days.map((_, i) => Math.round(7200 + 2600 * Math.sin(i / 23) + 1400 * Math.sin(i / 5.3) + (i % 7 === 6 ? -2100 : 0) + i * 4)) }] }
  const weeks = Array.from({ length: 60 }, (_, i) => `S${i + 1}`)
  const semanas: C<'bar'> = { type: 'bar', format: 'currency', currency: 'EUR', labels: weeks, series: [{ name: 'Gasto', values: weeks.map((_, i) => Math.round(260 + 90 * Math.sin(i / 4) + 40 * Math.cos(i / 1.7))) }] }
  // Thirty days against a daily budget: the whole chart writes «Presupuesto 60 €» along its line, and some weeks have
  // a weekend over it at both ends.
  const presupuesto: C<'bar'> = { type: 'bar', format: 'currency', currency: 'EUR', labels: nov, series: [{ name: 'Comida', values: nov.map((_, i) => (i === 0 || i === 29 ? 30 : i % 7 === 5 || i % 7 === 6 ? 95 : 35 + (i % 3) * 5)) }], target: { value: 60, label: 'Presupuesto' } }
  for (const c of [gasto, pasos, semanas, presupuesto]) {
    const m = upright(c, 'es')
    const n = m.labels.length
    for (const W of [640, 592, 343, 288]) {
      const whole = layoutUpright(m, W, 'es')
      // Every window a zoom or a drag of the ruler can leave, from the narrowest to nearly the whole.
      for (const span of [7, 11, 16, 31, 60]) {
        if (span >= n) continue
        const left = axisRoom(m, W, 'es', span)
        assert.ok(left >= whole.f.l, 'never less room than the whole chart has')
        for (let from = 0; from + span <= n; from += Math.max(1, Math.floor(span / 3))) {
          const L = layoutUpright(m, W, 'es', { window: { from, to: from + span - 1 }, left })
          const at = `${c.series[0]!.name} at ${W} px, ${from}–${from + span - 1}`
          assert.deepEqual([L.H, L.f.t], [whole.H, whole.f.t], `${at}: as tall, its plot as high (the milestones and a target's words keep their lines)`)
          assert.equal(L.f.l, left, `${at}: moved along at this zoom, its plot starts where it did`)
          assert.ok(L.f.l >= whole.f.l && layoutUpright(m, W, 'es', { window: { from, to: from + span - 1 } }).f.l >= whole.f.l, `${at}: never further left than the whole chart's`)
        }
      }
    }
  }
})

test('zoomed, a target\'s words keep the whole chart\'s line over the plot, or find a place along their line in what is in view', () => {
  const nov = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
  const presupuesto: C<'bar'> = { type: 'bar', format: 'currency', currency: 'EUR', labels: nov, series: [{ name: 'Comida', values: nov.map((_, i) => (i === 0 || i === 29 ? 30 : i % 7 === 5 || i % 7 === 6 ? 95 : 35 + (i % 3) * 5)) }], target: { value: 60, label: 'Presupuesto' } }
  const m = upright(presupuesto, 'es')
  assert.equal(layoutUpright(m, 640, 'es').target?.key, false, 'at 640 px the whole chart writes them along the line')
  for (const W of [640, 592, 343, 288]) {
    const whole = layoutUpright(m, W, 'es')
    for (const span of [7, 11, 16]) {
      const left = axisRoom(m, W, 'es', span)
      for (let from = 0; from + span <= 30; from++) {
        const L = layoutUpright(m, W, 'es', { window: { from, to: from + span - 1 }, left })
        const t = L.target!
        const at = `${W} px, days ${from + 1}–${from + span}`
        assert.equal(t.key, whole.target?.key, `${at}: a line of their own only when the whole chart gives them one`)
        if (t.key) continue
        // Days 6–12: a weekend over the line at both ends, but weekdays under it in between.
        const w = textWidth(t.words, 11)
        const box = { x0: t.anchor === 'end' ? t.x - w : t.x, x1: t.anchor === 'end' ? t.x : t.x + w, y0: t.y - 8, y1: t.y + 3 }
        for (const r of m.rects.filter((r) => r.i >= L.from && r.i <= L.to)) {
          const bx = L.band.start(r.i)
          const crossX = box.x1 > bx && box.x0 < bx + L.band.width
          const crossY = box.y1 > L.y(r.to) && box.y0 < L.y(r.from)
          assert.ok(!(crossX && crossY), `${at}: «${t.words}» over the bar of ${m.labels[r.i]} (${r.to})`)
        }
      }
    }
  }
  // A chart that gives them their own line over the plot keeps it in every zoom.
  const over: C<'bar'> = { ...presupuesto, series: [{ name: 'Comida', values: nov.map((_, i) => 80 + (i % 4) * 5) }] }
  const mo = upright(over, 'es')
  const wo = layoutUpright(mo, 640, 'es')
  assert.equal(wo.target?.key, true)
  for (const from of [0, 9, 23]) {
    const L = layoutUpright(mo, 640, 'es', { window: { from, to: from + 6 }, left: axisRoom(mo, 640, 'es', 7) })
    assert.deepEqual([L.H, L.f.t, L.target?.key, L.target?.y], [wo.H, wo.f.t, true, wo.target?.y])
  }
})

test('a zoom lets go of what falls out of view (a pick, the light, a stretch); what stays in view stays held', () => {
  const cat = (i: number) => ({ k: 'cat' as const, i })
  const held: Exploring = { lit: { spot: cat(12), by: 'mouse' }, picked: [cat(10), cat(50)], range: { from: 40, to: 45 } }
  const near = explore(held, { t: 'zoom', window: { from: 7, to: 15 } })
  assert.deepEqual(near.picked, [cat(10)], 'the pick at 50 is out of view')
  assert.deepEqual(near.lit, held.lit)
  assert.equal(near.range, undefined, 'the stretch 40–45 is out of view')
  const far = explore(held, { t: 'zoom', window: { from: 41, to: 60 } })
  assert.deepEqual([far.picked, far.lit, far.range], [[cat(50)], undefined, { from: 40, to: 45 }], 'a stretch half in view stays')
  // Moved along by the ruler, a pick that leaves the view goes with it; the whole again keeps all of it.
  assert.deepEqual(explore(near, { t: 'zoom', window: { from: 30, to: 38 } }).picked, [])
  assert.equal(explore(near, { t: 'zoom', window: undefined }).picked.length, 1)
  // What is not a category is never out of a window.
  const part: Exploring = { picked: [{ k: 'part', i: 3 }] }
  assert.deepEqual(explore(part, { t: 'zoom', window: { from: 7, to: 15 } }).picked, [{ k: 'part', i: 3 }])
})

test('the ruler moves what is in view through the kit\'s own wheel, exactly the categories it asked for', async () => {
  const { rulerLevels, rulerPath, Ruler } = await load<{ rulerLevels: (m: unknown) => (number | null)[]; rulerPath: (l: (number | null)[], w: number) => string; Ruler: Comp }>('src/chat/plot/Ruler.tsx')
  const m = upright(steps, 'es')
  const levels = rulerLevels(m)
  assert.equal(levels.length, 400)
  assert.equal(levels[300], steps.series[0]!.values[300])
  assert.match(rulerPath(levels, 300), /^M[\d.]+ [\d.]+(L[\d.]+ [\d.]+)+$/)
  // What the ruler sends (step × width / categories in view) is what the kit moves by: never one more or one less.
  const z = layoutUpright(m, 640, 'es', { window: { from: 100, to: 159 } })
  const hits = uprightHits(m, z, 640)!.hits
  const width = 640 - z.f.l - z.f.r
  for (const step of [1, -1, 7, -40, 250]) {
    const s: Exploring = { picked: [], window: { from: 100, to: 159 } }
    const e = wheelPan(s, hits, (step * width) / 60, width)
    const from = Math.max(0, Math.min(400 - 60, 100 + step))
    assert.deepEqual(e && e.t === 'zoom' ? e.window : undefined, { from, to: from + 59 }, `step ${step}`)
  }
  const ruler = html(createElement(Ruler as never, { m, window: { from: 100, to: 159 }, labels: m.labels, left: z.f.l, width, surface: () => null }))
  assert.match(ruler, /role="slider"/)
  assert.match(ruler, new RegExp(`aria-label="${es.visual.regla}"`))
  assert.match(ruler, /aria-valuenow="100"/)
  assert.match(ruler, /aria-valuemax="340"/)
  assert.match(ruler, /aria-valuetext="De d100 a d159"/)
  assert.doesNotMatch(ruler, SAFE)
})

// ── Dots, cells and webs under the light ─────────────────────────────────────────────────────────────────────────

const homes: ScatterChart = { type: 'scatter', xLabel: 'Metros', yLabel: 'Precio', format: 'currency', currency: 'EUR', series: [{ name: 'Centro', points: [{ x: 45, y: 210000 }, { x: 72, y: 300000, label: 'Ático' }, { x: 90, y: 390000 }] }, { name: 'Afueras', points: [{ x: 55, y: 150000 }, { x: 80, y: 190000 }, { x: Number.NaN, y: 1 }] }] }

test('dots: the nearest point within reach, walked from left to right; its ficha has its label, x and y', () => {
  const L = layoutDots(homes, 640, 'es')
  const f = dotHits(L, 640)!
  assert.equal(f.kind, 'free')
  const q = L.series[0]![1]!
  assert.deepEqual(f.hits.at(L.x(q.x) + 5, L.y(q.y) - 4), { k: 'dot', s: 0, i: 1 })
  assert.equal(f.hits.at(640 - 12, L.H - L.f.b - 2), undefined, 'too far from any')
  assert.deepEqual(f.hits.step(undefined, 'next'), { k: 'dot', s: 0, i: 0 }, '45 m first')
  assert.deepEqual(f.hits.step({ k: 'dot', s: 0, i: 0 }, 'next'), { k: 'dot', s: 1, i: 0 }, 'then 55 m, of the other series')
  assert.deepEqual(f.hits.step(undefined, 'last'), { k: 'dot', s: 0, i: 2 })
  const r = readout(homes, { lit: { spot: { k: 'dot', s: 0, i: 1 }, by: 'mouse' }, picked: [] }, 'es')!
  assert.equal(r.kicker, 'Ático')
  assert.equal(r.note, 'Centro')
  assert.deepEqual(r.rows.map((x) => [x.name, plain(x.value)]), [['Metros', '72'], ['Precio', '300.000 €']])
  const two = readout(homes, { picked: [{ k: 'dot', s: 0, i: 2 }, { k: 'dot', s: 1, i: 0 }] }, 'es')!
  assert.equal(two.kicker, 'Afueras → Centro')
  assert.deepEqual(two.rows.map((x) => plain(x.value)), ['+35', '+240.000 €'])
  // 600 points: each lookup is a few buckets, never all of them.
  const big: ScatterChart = { type: 'scatter', series: [{ name: 'x', points: Array.from({ length: 600 }, (_, i) => ({ x: (i * 7919) % 1000, y: (i * 104729) % 997 })) }] }
  const Lb = layoutDots(big, 640, 'es')
  const fb = dotHits(Lb, 640)!
  const t0 = cpuNow()
  for (let k = 0; k < 600; k++) fb.hits.at((k * 13) % 640, (k * 7) % Lb.H)
  assert.ok((cpuNow() - t0) / 600 < 0.2, 'under 0.2 ms a lookup')
})

test('cells: an empty one is never lit; the ficha says its row, its column and its value; two give their difference', () => {
  const c: C<'heatmap'> = { type: 'heatmap', x: ['8', '10', '12'], y: ['Lun', 'Mar'], values: [[3, 8, null], [4, 9, 6]] }
  const L = layoutGrid(c, 300)
  const f = gridHits(L, 300)!
  const at = (r: number, k: number) => [L.names + k * L.cw + L.cw / 2, r * L.ch + L.ch / 2] as const
  assert.deepEqual(f.hits.at(...at(1, 1)), { k: 'cell', r: 1, c: 1 })
  assert.equal(f.hits.at(...at(0, 2)), undefined)
  assert.deepEqual(f.plot, { l: L.names, t: 0, r: 0, b: L.H - 2 * L.ch })
  const r = readout(c, { lit: { spot: { k: 'cell', r: 1, c: 1 }, by: 'mouse' }, picked: [] }, 'es')!
  assert.deepEqual([r.kicker, r.value, plain(r.spoken)], ['Mar · 10', '9', 'Mar, 10: 9.'])
  const two = readout(c, { picked: [{ k: 'cell', r: 0, c: 0 }, { k: 'cell', r: 1, c: 1 }] }, 'es')!
  assert.deepEqual([two.kicker, plain(two.value), plain(two.delta?.text)], ['Lun · 8 → Mar · 10', '+6', '+200 %'])
})

test('a web: the spoke nearest in angle, lit from the middle in the beam\'s own width; no veil falls on its names', () => {
  const c: C<'radar'> = { type: 'radar', axes: ['Batería', 'Peso', 'Pantalla', 'Precio', 'Teclado'], max: 10, series: [{ name: 'Uno', values: [9, 7, 8, 5, 8] }, { name: 'Otro', values: [6, 9, 7, 8, 6] }] }
  const L = layoutWeb(c, 640)
  const f = webHits(L)!
  assert.equal(f.kind, 'radial')
  const [x, y] = L.at(1, 0.6)
  assert.deepEqual(f.hits.at(x + 3, y - 2), { k: 'axis', i: 1 })
  assert.equal(f.hits.at(L.cx + L.R * 2, L.cy), undefined)
  const a = f.hits.anchor({ k: 'axis', i: 1 })
  assert.ok(near(a.arc!.to - a.arc!.from, 2 * Math.atan(34 / 150), 1e-9), 'the lighthouse\'s beam')
  assert.equal(f.size.W - f.plot.l - f.plot.r, 0, 'no area for a veil')
  const r = readout(c, { lit: { spot: { k: 'axis', i: 1 }, by: 'mouse' }, picked: [] }, 'es')!
  assert.deepEqual([r.kicker, r.rows.map((x) => [x.name, x.value])], ['Peso', [['Uno', '7'], ['Otro', '9']]])
})

test('every drawn chart is explored and stays text: dots, a grid and a web inside the light', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const dots = html(createElement(Plot as never, { chart: homes, locale: 'es', width: 640 }))
  const grid = html(createElement(Plot as never, { chart: { type: 'heatmap', x: ['a', 'b'], y: ['c'], values: [[1, 2]] }, locale: 'es', width: 300 }))
  assert.match(grid, /data-plot="grid"/)
  assert.doesNotMatch(grid, /<title>/, 'no tooltip of its own per cell')
  const web = html(createElement(Plot as never, { chart: { type: 'radar', axes: ['a', 'b', 'c'], series: [{ name: 's', values: [1, 2, 3] }] }, locale: 'es', width: 375 }))
  for (const svg of [dots, grid, web]) {
    assert.match(svg, /class="ex-surface"/)
    assert.doesNotMatch(svg, SAFE)
  }
  // A long series is zoomable: its surface says how, and the ruler waits for the zoom.
  const long = html(createElement(Plot as never, { chart: steps, locale: 'es', width: 640 }))
  assert.match(long, new RegExp(es.explorar.comoAcercar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(long, /pl-ruler/)
  const short = html(createElement(Plot as never, { chart: { ...steps, labels: days.slice(0, 24), series: [{ name: 'x', values: days.slice(0, 24).map((_, i) => i) }] }, locale: 'es', width: 640 }))
  assert.doesNotMatch(short, new RegExp(es.explorar.comoAcercar.slice(0, 12)))
})

