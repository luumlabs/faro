import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { createElement, type ReactNode } from 'react'
import { angleOf, ARC, arcStroke, brushArc, brushWidth, DIAL, dial, polar } from '../src/components/chat/visual/dial.ts'
import { endLabels, NAMED, namesAtEnd, targetSpot } from '../src/components/chat/visual/labels.ts'
import { layoutUpright, layoutWeb, NAME_ROW } from '../src/components/chat/visual/layout.ts'
import { falls, histogram, upright } from '../src/components/chat/visual/plot.ts'
import type { Chart, PieChart } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * V2 · La pintura (docs/visual/critica.md §11.3, diseno-visuales.md §1.6–§1.8, §4.3): the shapes of a chat chart
 * painted with the hand in the path and their exact edge of ink, slices in Béziers (never an arc command), the gauge
 * as a dial, each line's name at its end, what has just arrived drawing itself in, and two small pieces side by side
 * on a wide board. Measured against the plan: ≤ 12 ms and ≤ 150 KB of paths per chart. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
type Props = Record<string, unknown> & { children?: ReactNode }
type Comp = (p: Props) => unknown
const months = ['jun', 'jul', 'ago', 'sep', 'oct', 'nov']
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|<filter/
/** Every path's data in a piece of SVG. */
const paths = (svg: string) => [...svg.matchAll(/ d="([^"]*)"/g)].map((m) => m[1]!)
const arcFree = (svg: string) => paths(svg).every((d) => !/[Aa]/.test(d))

// ── The dial ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the dial opens 240° at the bottom; a value past its ends stays at the end; every curve a Bézier', () => {
  assert.deepEqual([DIAL.from, DIAL.to], [-120, 120])
  assert.deepEqual([angleOf(0, 0, 100), angleOf(50, 0, 100), angleOf(100, 0, 100), angleOf(140, 0, 100), angleOf(-5, 0, 100)], [-120, 0, 120, 120, -120])
  const d = arcStroke(100, 100, 50, -120, 120)
  assert.match(d, /^M[\d. ]+(C[\d. ]+){3}$/, 'three quarter-turns at most, no arc command')
  // The curve ends where the dial ends.
  const end = d.split(' ').slice(-2).map(Number)
  const want = polar(100, 100, 50, 120)
  assert.ok(Math.abs(end[0]! - want[0]) < 0.01 && Math.abs(end[1]! - want[1]) < 0.01)
  const g: C<'gauge'> = { type: 'gauge', value: 72, min: 0, max: 100, target: 80, bands: [{ to: 60, tone: 'good' }, { to: 85, tone: 'warning' }, { to: 140, tone: 'bad' }, { to: 120, tone: 'good' }] }
  const s = dial(g, 100, 100, 60)
  assert.deepEqual(s.bands.map((b) => b.tone), ['good', 'warning', 'bad'], 'a zone past the end is cut there; one that adds nothing is not drawn')
  assert.ok([s.track, s.brush, ...s.bands.map((b) => b.d)].every((x) => !/[Aa]/.test(x) && !/NaN/.test(x)))
  assert.equal(dial({ ...g, value: 0 }, 100, 100, 60).brush, '', 'nothing to draw from the start to the start')
  assert.equal(dial({ ...g, value: 0 }, 100, 100, 60).edge, undefined)
  assert.equal(dial({ ...g, target: 150 }, 100, 100, 60).target, undefined, 'a goal outside the dial is not drawn')
  assert.equal(dial({ ...g, target: 150 }, 100, 100, 60).words, undefined, 'nor its words')
})

test('the value is one stroke of a brush, thin where it touches down and cut square where the value is; the goal is a tick across the arc itself', () => {
  const [cx, cy, R] = [100, 100, 60]
  const g: C<'gauge'> = { type: 'gauge', value: 72, min: 0, max: 100, target: 80 }
  const s = dial(g, cx, cy, R)
  const arcR = R * ARC
  const radius = (q: readonly number[]) => Math.hypot(q[0]! - cx, q[1]! - cy)
  const degrees = (q: readonly number[]) => (Math.atan2(q[0]! - cx, cy - q[1]!) * 180) / Math.PI
  // A closed shape of straight stretches (the paint shakes it like any other shape), never an arc command.
  assert.match(s.brush, /^M[\d. -]+(L[\d. -]+)+Z$/)
  const pts = s.brush.slice(1, -1).split('L').map((q) => q.trim().split(' ').map(Number))
  const half = pts.length / 2
  const [outer, inner] = [pts.slice(0, half), pts.slice(half).reverse()]
  const wide = (k: number) => radius(outer[k]!) - radius(inner[k]!)
  // It is the arc's own radius, and as wide as the brush: thin at the start, full at the end.
  assert.ok(Math.abs((radius(outer[half - 1]!) + radius(inner[half - 1]!)) / 2 - arcR) < 0.02, 'laid on the arc')
  assert.ok(Math.abs(wide(half - 1) - brushWidth(R)) < 0.02, 'full width where the value is')
  assert.ok(wide(0) < wide(half - 1) * 0.5, 'thin where it touches down')
  assert.ok(wide(1) <= wide(2) + 1e-9 && wide(2) <= wide(half - 1) + 1e-9, 'it swells and does not shrink again')
  // It stops at the value, square: its last two points are on the value's own ray.
  assert.ok(Math.abs(degrees(outer[half - 1]!) - angleOf(72, 0, 100)) < 0.01 && Math.abs(degrees(inner[half - 1]!) - angleOf(72, 0, 100)) < 0.01)
  assert.ok(Math.abs(degrees(outer[0]!) - DIAL.from) < 0.01, 'and starts where the dial starts')
  // The value's own edge, exact, over the paint: across the arc at the value's angle.
  const [e0, e1] = s.edge!
  assert.ok(radius(e0) < arcR && radius(e1) > arcR)
  assert.ok(Math.abs(degrees(e0) - angleOf(72, 0, 100)) < 0.01 && Math.abs(degrees(e1) - angleOf(72, 0, 100)) < 0.01)
  // The goal sits ON the arc: its tick starts inside the arc and ends outside it, at the goal's angle; no stroke floats off it.
  const [a, b] = s.target!
  assert.ok(radius(a) < arcR - 1 && radius(b) > arcR + 1, 'across the arc')
  assert.ok(radius(b) < R, 'and no further than the dial itself')
  assert.ok(Math.abs(degrees(a) - angleOf(80, 0, 100)) < 0.01 && Math.abs(degrees(b) - angleOf(80, 0, 100)) < 0.01)
  // Its words stand just past the tick, on the side it is on.
  assert.equal(s.words!.anchor, 'start')
  assert.ok(radius(s.words!.at) > radius(b))
  assert.equal(dial({ ...g, target: 20 }, cx, cy, R).words!.anchor, 'end')
  assert.equal(dial({ ...g, target: 50 }, cx, cy, R).words!.anchor, 'middle', 'right over the dial, centred')
  // Its ends are written under the dial's ends.
  assert.deepEqual(s.ends.map((q) => q.map((v) => Math.round(v * 100) / 100)), [polar(cx, cy, arcR, DIAL.from), polar(cx, cy, arcR, DIAL.to)].map((q) => q.map((v) => Math.round(v * 100) / 100)))
  assert.equal(brushArc(cx, cy, arcR, -120, 0, 0), '')
  assert.equal(brushArc(cx, cy, 0, -120, 0, 5), '')
})

// ── The names at the end of the lines ───────────────────────────────────────────────────────────────────────────────

test('each line\'s name sits above its end, at least 13 px from the next, never outside the plot; only with 2 to 5 lines and 560 px', () => {
  assert.deepEqual([namesAtEnd(1, 640), namesAtEnd(2, 640), namesAtEnd(5, 640), namesAtEnd(6, 640), namesAtEnd(3, 559)], [false, true, true, false, false])
  const ends = [
    { x: 600, y: 100, name: 'a', tone: 0 },
    { x: 600, y: 104, name: 'b', tone: 1 },
    { x: 600, y: 102, name: 'c', tone: 2 },
    { x: 600, y: 30, name: 'd', tone: 3 },
  ]
  const out = endLabels(ends, { top: 20, bottom: 120 })
  assert.deepEqual(out.map((e) => e.name), ['a', 'b', 'c', 'd'], 'in the order the lines were given')
  const ys = out.map((e) => e.at).sort((a, b) => a - b)
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i]! - ys[i - 1]! >= NAMED.gap - 1e-9, `${ys}`)
  assert.ok(ys.every((y) => y >= 20 && y <= 120))
  assert.equal(out[3]!.at, 30 - NAMED.lift, 'one far from the rest stays just above its end')
  // Crowded at the bottom: they go up together.
  const low = endLabels([0, 1, 2].map((k) => ({ x: 1, y: 200, name: `${k}`, tone: k })), { top: 0, bottom: 120 })
  assert.deepEqual(low.map((e) => e.at).sort((a, b) => a - b), [120 - 26, 120 - 13, 120])
})

test('a line\'s name never sits on its own last stretch: above its end when the line comes up to it, under it when it comes down', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const temp: Extract<Chart, { type: 'line' | 'area' }> = { type: 'line', title: 'Temperatura', curve: 'smooth', labels: ['L', 'M', 'X', 'J', 'V', 'S', 'D'], series: [{ name: 'Máxima', values: [21, 23, 22, null, 26, 27, 25] }, { name: 'Mínima', values: [12, 13, 14, 15, 15, 16, 14] }], unit: '°C' }
  const rising: typeof temp = { ...temp, series: [{ name: 'Máxima', values: [21, 23, 22, 24, 25, 26, 29] }, { name: 'Mínima', values: [12, 13, 14, 15, 15, 16, 19] }] }
  const flat: typeof temp = { ...temp, series: [{ name: 'Máxima', values: [25, 25, 25, 25, 25, 25, 25] }, { name: 'Mínima', values: [14, 14, 14, 14, 14, 14, 14] }] }
  for (const c of [temp, rising, flat]) {
    for (const W of [560, 640, 1000]) {
      const m = upright(c, 'es')
      const L = layoutUpright(m, W, 'es')
      const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x', names: ['Máxima', 'Mínima'] }))
      for (const [k, line] of m.lines.entries()) {
        const name = ['Máxima', 'Mínima'][k]!
        const [, x, y] = new RegExp(`<text x="([\\d.]+)" y="([\\d.]+)" text-anchor="end" class="value pp-name">${name}</text>`).exec(svg) ?? []
        assert.ok(x && y, `${name} is written at the end of its line`)
        // The words' box (11 px letters: 8 above the baseline, 3 under it) against the line's own straight steps.
        const box = { x0: Number(x) - textWidth(name, 11), x1: Number(x), y0: Number(y) - 8, y1: Number(y) + 3 }
        const pts = line.values.flatMap((v, i) => (v === null ? [] : [[L.x(i), L.y(v)] as const]))
        for (let i = 1; i < pts.length; i++) {
          const [[ax, ay], [bx, by]] = [pts[i - 1]!, pts[i]!]
          for (let f = 0; f <= 1; f += 0.05) {
            const [px, py] = [ax + (bx - ax) * f, ay + (by - ay) * f]
            const inside = px > box.x0 && px < box.x1 && py > box.y0 - 1 && py < box.y1 + 1
            assert.ok(!inside, `${c.series[0]!.values.join(',')} at ${W} px: «${name}» is written over its own line at (${px.toFixed(1)}, ${py.toFixed(1)})`)
          }
        }
      }
    }
  }
})

// ── The paint, rendered ─────────────────────────────────────────────────────────────────────────────────────────────

test('zoomed, a chart keeps its height: a target\'s words also look all along their line, and at worst go where they cover least', () => {
  const frame = { y: 100, width: 70, left: 40, right: 600, size: 11, top: 10, bottom: 200, fixed: true }
  // Tall bars at both ends, short ones in between: over the line, in the middle, as far right as is free.
  const ends = [{ x0: 40, x1: 140, y0: 60, y1: 200 }, { x0: 500, x1: 600, y0: 60, y1: 200 }]
  assert.deepEqual(targetSpot(frame, ends), { x: 496, y: 95, anchor: 'end' })
  assert.equal(targetSpot({ ...frame, fixed: false }, ends), undefined, 'the whole chart gives them a line over the plot instead')
  // Nothing free anywhere: where they cover least (under the line, where what stands there starts lowest).
  const full = [{ x0: 0, x1: 640, y0: 0, y1: 99 }, { x0: 0, x1: 400, y0: 101, y1: 300 }, { x0: 400, x1: 480, y0: 115, y1: 300 }, { x0: 480, x1: 640, y0: 101, y1: 300 }]
  assert.deepEqual(targetSpot(frame, full), { x: 476, y: 114, anchor: 'end' })
})

const two: C<'bar'> = { type: 'bar', title: 'Gasto e ingresos', format: 'currency', currency: 'EUR', labels: months, series: [{ name: 'Gasto', values: [1100, 1320, 980, 1210, 1240, 840] }, { name: 'Ingresos', values: [2100, 2100, 2350, 2100, 2100, 2100] }] }

test('every bar is a painted wash, the first series in sea and the second in light, each with its exact edge of ink at the value: no slab of ink, no filter, no arc', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const m = upright(two, 'es')
  const svg = html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x', seed: 7 }))
  const wash = (tone: number) => new RegExp(`<g class="pp-wash s${tone} pp-shape"><path class="pp-body" d="M[^"]+"></path><path class="pp-pool" d="M[^"]+"></path></g>`, 'g')
  assert.equal((svg.match(wash(1)) ?? []).length, 6, 'the first series: sea, painted, its water and its pigment')
  assert.equal((svg.match(wash(2)) ?? []).length, 6, 'the second: light')
  assert.doesNotMatch(svg, /class="fill s0/, 'the ink is no flat slab')
  assert.equal((svg.match(/class="pp-edge"/g) ?? []).length, 12, 'each wash has its edge of ink')
  // The edge of a bar is at its value, across its whole width.
  const L = layoutUpright(m, 640, 'es')
  const edge = svg.match(/class="pp-edge" d="M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)"/)!
  assert.equal(Number(edge[2]), Math.round(L.y(1100) * 10) / 10, 'the first bar of the first series')
  assert.equal(Number(edge[2]), Number(edge[4]))
  assert.ok(arcFree(svg))
  assert.doesNotMatch(svg, SAFE)
  assert.doesNotMatch(svg, /NaN|undefined/)
  // The same chart, the same paint: on every device and every time.
  assert.equal(html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x', seed: 7 })), svg)
  assert.notEqual(html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x', seed: 8 })), svg, 'another chart, its own tremor')
  // One bar highlighted stays in its wash at full strength; the rest step back (never in the colour of the lamp).
  const lit = html(createElement(UprightPlot as never, { m: upright({ ...two, series: [two.series[0]!], highlight: 'ago' }, 'es'), W: 640, locale: 'es', label: 'x', seed: 7 }))
  assert.equal((lit.match(/<g class="rest">/g) ?? []).length, 5, 'the others retire')
  assert.equal((lit.match(/<g clip-path/g) ?? []).length, 6)
  assert.doesNotMatch(lit, /lamp/)
})

test('the sand (the fourth series) carries its hatch, defined once; the fifth is the ink as a wash, never a slab; an area fades to its base under its line; names at the end of lines', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const five: C<'bar'> = { type: 'bar', labels: months, stacked: true, series: ['Casa', 'Comida', 'Ocio', 'Ropa', 'Libros'].map((name, j) => ({ name, values: months.map((_, i) => 100 + 10 * i + j * 30) })) }
  const draw = (c: C<'bar'>) => html(createElement(UprightPlot as never, { m: upright(c, 'es'), W: 640, locale: 'es', label: 'x' }))
  const s5 = draw(five)
  assert.equal((s5.match(/<pattern /g) ?? []).length, 1, 'the hatch is defined once')
  assert.equal((s5.match(/class="pp-hatch"/g) ?? []).length, 6, 'over each sand piece')
  assert.equal((s5.match(/class="pp-wash s0 pp-shape"/g) ?? []).length, 6, 'the fifth series is the ink: painted like the rest, diluted')
  assert.doesNotMatch(s5, /class="fill s0/, 'and never a flat slab')
  assert.match(draw({ ...five, series: five.series.slice(0, 4) }), /<pattern/, 'with four series the sand is the fourth: it has its hatch')
  assert.doesNotMatch(draw({ ...five, series: five.series.slice(0, 3) }), /<pattern|pp-hatch/, 'without sand, the edge and the name are enough')
  const area: Extract<Chart, { type: 'line' | 'area' }> = { type: 'area', labels: months, series: [{ name: 'Cuenta', values: [800, 1200, 1900, 2300, 2800, 3500] }, { name: 'Fondo', values: [400, 450, 520, 600, 640, 700] }] }
  const a = html(createElement(UprightPlot as never, { m: upright(area, 'es'), W: 640, locale: 'es', label: 'x', names: ['Cuenta', 'Fondo'] }))
  // An area is a wash of its own tone (sea, then light) that fades from its line to its base, and only to a quarter of its
  // strength, never to paper and never to grey.
  assert.match(a, /<linearGradient id="[^"]+" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var\(--wash-sea\)" stop-opacity="0.72"><\/stop><stop offset="1" stop-color="var\(--wash-sea\)" stop-opacity="0.25"><\/stop><\/linearGradient>/)
  assert.match(a, /stop-color="var\(--wash-light\)" stop-opacity="0.72"/)
  assert.doesNotMatch(a, /stop-color="var\(--ink\)"/)
  assert.equal((a.match(/<g class="pp-area s\d" clip-path="url\(#[^)]+\)"><path d="M[^"]+" fill="url\(#[^)]+\)"><\/path>/g) ?? []).length, 2, 'painted, inside the plot')
  assert.equal((a.match(/class="pp-pool"/g) ?? []).length, 2, 'each wash keeps its pigment along the bottom')
  assert.equal((a.match(/class="line brim s[12]"/g) ?? []).length, 2, 'under an edge that is ink with a hint of its wash')
  // Under its line, the drying edge: the line's own path, once, drawn three times by strokes moved down half their widths.
  assert.equal((a.match(/<g class="pp-dry s[12]"><defs><path id="[^"]+" d="M[^"]+"><\/path><\/defs><use href="#[^"]+" class="pp-dry-0" transform="translate\(0 5.5\)"><\/use><use href="#[^"]+" class="pp-dry-1" transform="translate\(0 3.25\)"><\/use><use href="#[^"]+" class="pp-dry-2" transform="translate\(0 1.5\)"><\/use><\/g>/g) ?? []).length, 2, 'one under each line')
  assert.match(a, /<clipPath id="[^"]+"><rect /, 'no wash crosses the axis')
  assert.match(a, /class="value pp-name">Cuenta<\/text>/)
  assert.match(a, /class="value pp-name">Fondo<\/text>/)
  assert.doesNotMatch(html(createElement(UprightPlot as never, { m: upright(area, 'es'), W: 400, locale: 'es', label: 'x', names: ['Cuenta', 'Fondo'] })), /pp-name/, 'too narrow for them')
  assert.ok(arcFree(s5 + a))
})

test('a stack of areas is even bands, each with its own rim and its own drying edge, none fading to paper; a single area thins only to a quarter', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const stack: Extract<Chart, { type: 'line' | 'area' }> = { type: 'area', stacked: true, labels: months, series: [{ name: 'Corriente', values: [1800, 2000, 1700, 2300, 2700, 2800] }, { name: 'Ahorro', values: [7200, 7600, 7900, 8400, 8900, 9100] }, { name: 'Fondo', values: [900, 1000, 1100, 1200, 1300, 1450] }] }
  const svg = html(createElement(UprightPlot as never, { m: upright(stack, 'es'), W: 640, locale: 'es', label: 'x' }))
  // The wash of a band is one strength from its top line to its bottom one: the same stop at both ends, .55.
  const gradients = [...svg.matchAll(/<linearGradient id="[^"]+" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var\(--wash-(\w+)\)" stop-opacity="([\d.]+)"><\/stop><stop offset="1" stop-color="var\(--wash-\w+\)" stop-opacity="([\d.]+)">/g)].map((m) => [m[1], m[2], m[3]])
  assert.deepEqual(gradients, [['sea', '0.55', '0.55'], ['light', '0.55', '0.55'], ['rose', '0.55', '0.55']], 'no band fades inside itself, so the one under another never looks like the bottom of the page')
  assert.equal((svg.match(/<g class="pp-dry s\d">/g) ?? []).length, 3, 'a drying edge under each band\'s top line')
  assert.equal((svg.match(/class="line brim s\d"/g) ?? []).length, 3, 'and its own edge of ink on it')
  // The bottom of the stack is the base, as a line of its own is not drawn there: the first band's base is the axis.
  assert.doesNotMatch(svg, /fill="url\(#[^)]+\)" style/)
  // A single area still fades, but the foot of it is a quarter of its strength: the bottom half is washed, not paper.
  const one = html(createElement(UprightPlot as never, { m: upright({ type: 'area', labels: months, series: [{ name: 'Cuenta', values: [800, 1200, 1900, 2300, 2800, 3500] }] }, 'es'), W: 640, locale: 'es', label: 'x' }))
  assert.match(one, /stop-opacity="0.72"><\/stop><stop offset="1" stop-color="var\(--wash-sea\)" stop-opacity="0.25">/)
  // Five bands: the fifth is the ink, and as a wash it is thinner than a pigment, which would be the darkest thing there.
  const five = html(createElement(UprightPlot as never, { m: upright({ ...stack, series: ['a', 'b', 'c', 'd', 'e'].map((name, j) => ({ name, values: months.map((_, i) => 100 + 10 * i + 40 * j) })) }, 'es'), W: 640, locale: 'es', label: 'x' }))
  assert.match(five, /stop-color="var\(--ink\)" stop-opacity="0.14"><\/stop><stop offset="1" stop-color="var\(--ink\)" stop-opacity="0.14"/)
  assert.ok(arcFree(svg + one + five))
})

test('a pie is full sectors and a donut a ring with its total; both in Béziers, painted in sea, light, rose and sand, with paper between the parts', async () => {
  const { PartsSvg } = await load<{ PartsSvg: Comp }>('src/chat/plot/Parts.tsx')
  const slices = [{ label: 'Casa', value: 800 }, { label: 'Comida', value: 420 }, { label: 'Ocio', value: 180 }, { label: 'Ropa', value: 90 }]
  const pie = html(createElement(PartsSvg as never, { c: { type: 'pie', slices }, W: 375, locale: 'es', label: 'x' }))
  const donut = html(createElement(PartsSvg as never, { c: { type: 'donut', slices, centerLabel: 'gastado' }, W: 375, locale: 'es', label: 'x' }))
  for (const svg of [pie, donut]) {
    assert.ok(arcFree(svg), 'no arc command in any slice')
    assert.deepEqual([...svg.matchAll(/class="pp-wash (s\d) pp-shape"/g)].map((m) => m[1]), ['s1', 's2', 's3', 's4'], 'every part a painted wash: the first is sea, no wedge of ink')
    assert.doesNotMatch(svg, /class="fill s0/)
    assert.equal((svg.match(/class="pp-cut"/g) ?? []).length, 4, 'paper between every two parts')
    assert.doesNotMatch(svg, SAFE)
  }
  assert.doesNotMatch(pie, /class="total"/, 'a pie has no hole to write in')
  assert.match(donut, /class="total">1490<\/text>/)
  assert.match(donut, />gastado<\/text>/)
  // The fifth part is the ink, diluted; the sixth, the faint ink; both painted.
  const six = { type: 'pie', slices: Array.from({ length: 5 }, (_, i) => ({ label: `p${i}`, value: 10 - i })) } as const
  assert.deepEqual([...html(createElement(PartsSvg as never, { c: six, W: 375, locale: 'es', label: 'x' })).matchAll(/class="pp-wash (s\d) pp-shape"/g)].map((m) => m[1]), ['s1', 's2', 's3', 's4', 's0'])
})

test('the gauge is a dial: zones washed outside, the value one stroke of a brush with its edge, the goal on the arc with its words, the figure in serif; small, and never an arc command', async () => {
  const { DialPlot, radius } = await load<{ DialPlot: Comp; radius: (W: number) => number }>('src/chat/plot/Dial.tsx')
  const g: C<'gauge'> = { type: 'gauge', value: 72, min: 0, max: 100, target: 80, label: 'Noviembre', unit: '%', bands: [{ to: 60, tone: 'good' }, { to: 85, tone: 'warning' }, { to: 100, tone: 'bad' }] }
  const svg = html(createElement(DialPlot as never, { c: g, W: 320, locale: 'es', label: 'Presupuesto usado: 72 % de 100 %.' }))
  assert.match(svg, /<svg class="plot pp-dial" width="320" height="\d+" viewBox="0 0 320 \d+" role="img" aria-label="Presupuesto usado: 72 % de 100 %.">/)
  assert.deepEqual([...svg.matchAll(/class="pp-wash (s\d)"/g)].map((m) => m[1]), ['s1', 's2', 's3'], 'good in sea, warning in light, bad in rose')
  for (const part of ['pp-track', 'pp-brush', 'pp-edge', 'pp-goal']) assert.ok(svg.includes(`class="${part}"`), part)
  assert.doesNotMatch(svg, /pp-needle|pp-pivot|pp-arc/, 'the stroke says the value: there is no needle on top of it')
  const plain = svg.replace(/\u00a0|\u202f/g, ' ')
  assert.match(plain, /class="total pp-figure">72 %<\/text>/)
  assert.match(svg, />Noviembre<\/text>/)
  assert.match(plain, /class="value pp-goal-words">Meta 80 %<\/text>/, 'the goal says what it is, beside its tick')
  assert.ok(arcFree(svg))
  assert.doesNotMatch(svg, SAFE)
  // It does not waste the screen: on a phone the whole piece, words and all, takes less than 175 px; wider, it grows with the room (a fifth of it).
  for (const W of [240, 320, 375, 400, 600, 1000]) {
    const out = html(createElement(DialPlot as never, { c: g, W, locale: 'es', label: 'x' }))
    const height = Number(/height="(\d+)"/.exec(out)![1])
    assert.ok(height <= (W <= 400 ? 175 : 24 + 1.5 * radius(W) + 24), `${W}: ${height} px tall`)
    for (const m of out.matchAll(/ x="(-?[\d.]+)"/g)) assert.ok(Number(m[1]) >= 0 && Number(m[1]) <= W, `${W}: a word at ${m[1]} leaves the piece`)
  }
  assert.deepEqual([320, 375, 400].map(radius), [84, 84, 84], 'a phone: small on purpose')
  assert.ok(radius(1000) > 140 && radius(720) > 130, 'seen large, or in a wide column, it grows')
  // Without a goal there are no words for one.
  assert.doesNotMatch(html(createElement(DialPlot as never, { c: { ...g, target: undefined }, W: 320, locale: 'es', label: 'x' })), /pp-goal/)
})

test('the goal is a tick of ink in a notch of paper that crosses the stroke, the track and the zones, with its words at its outer end', async () => {
  const { DialPlot } = await load<{ DialPlot: Comp }>('src/chat/plot/Dial.tsx')
  // 138 of 150 with the goal at 100: the value has passed the goal, so the tick crosses the stroke itself.
  const g: C<'gauge'> = { type: 'gauge', value: 138, min: 0, max: 150, target: 100, label: 'GB', bands: [{ to: 100, tone: 'good' }, { to: 130, tone: 'warning' }, { to: 150, tone: 'bad' }] }
  const W = 320
  const svg = html(createElement(DialPlot as never, { c: g, W, locale: 'es', label: 'x' }))
  const line = (cls: string) => {
    const m = new RegExp(`<line class="${cls}" x1="([\\d.-]+)" y1="([\\d.-]+)" x2="([\\d.-]+)" y2="([\\d.-]+)"`).exec(svg)
    assert.ok(m, cls)
    return m!.slice(1).map(Number) as [number, number, number, number]
  }
  const cut = line('pp-goal-cut')
  const tick = line('pp-goal')
  assert.deepEqual(cut, tick, 'the notch lies exactly under the tick')
  assert.ok(svg.indexOf('class="pp-goal-cut"') < svg.indexOf('class="pp-goal"') && svg.indexOf('class="pp-goal-cut"') > svg.indexOf('class="pp-brush'), 'over the stroke and the zones, the tick over its notch')
  // From inside the stroke out to the zones' outer edge.
  const R = Math.round(Math.max(48, Math.min(W / 2 - 64, Math.max(84, W * 0.2))))
  const cx = W / 2
  const cy = R + 20
  const [r0, r1] = [Math.hypot(tick[0] - cx, tick[1] - cy), Math.hypot(tick[2] - cx, tick[3] - cy)]
  assert.ok(r0 < R * ARC - brushWidth(R) / 2 - 3, `starts inside the stroke (${r0.toFixed(1)})`)
  assert.ok(Math.abs(r1 - R) < 0.2, `ends at the outer edge of the zones (${r1.toFixed(1)} of ${R})`)
  // Its words stand just past that end.
  const words = /<text x="([\d.-]+)" y="([\d.-]+)" text-anchor="(\w+)" class="value pp-goal-words">Meta 100<\/text>/.exec(svg)
  assert.ok(words)
  assert.ok(Math.hypot(Number(words![1]) - cx, Number(words![2]) - cy) > R)
  // No zones: the tick goes just past the stroke, as before, and still crosses it and the track.
  const plain = html(createElement(DialPlot as never, { c: { ...g, bands: undefined }, W, locale: 'es', label: 'x' }))
  const m = /<line class="pp-goal" x1="([\d.-]+)" y1="([\d.-]+)" x2="([\d.-]+)" y2="([\d.-]+)"/.exec(plain)!
  const [p0, p1] = [Math.hypot(Number(m[1]) - cx, Number(m[2]) - cy), Math.hypot(Number(m[3]) - cx, Number(m[4]) - cy)]
  assert.ok(p0 < R * ARC && p1 > R * ARC && p1 < R)
})

test('seen large the dial takes the window\'s height, as wide as its words allow; in a column it stays as small as it was', async () => {
  const { DialPlot, radius } = await load<{ DialPlot: Comp; radius: (W: number, room?: number) => number }>('src/chat/plot/Dial.tsx')
  // 737 px of chart (a large view on a Mac) and 462 px of height left under the title: half of it.
  assert.equal(radius(737, 462), 231)
  assert.equal(radius(737), radius(737, undefined), 'in the column, nothing changes')
  assert.ok(radius(737, 462) > radius(737), 'large, it grows')
  // Never wider than its words let it, and never smaller than the dial of a column.
  assert.equal(radius(400, 2000), 400 / 2 - 64, 'by the width')
  assert.equal(radius(400, 50), radius(400), 'a tiny window does not shrink it')
  // The piece is as tall as the dial is, and fits the room it was given; its figure grows with it.
  const g: C<'gauge'> = { type: 'gauge', value: 96, min: 0, max: 150, target: 120, label: '96 de 150 €' }
  const big = html(createElement(DialPlot as never, { c: g, W: 737, locale: 'es', label: 'x', room: 462 }))
  const height = Number(/height="(\d+)"/.exec(big)![1])
  assert.ok(height <= 462 && height > 462 * 0.6, `${height} px tall in 462`)
  assert.match(big, /class="total pp-figure" style="font-size:44px"/)
  // Its brush and its goal grow with it, a little: the same on a phone as before (3.6 to 7 px), 11 px at R 370.
  assert.deepEqual([48, 84, 93].map(brushWidth).map((v) => Math.round(v * 100) / 100), [3.6, 6.3, 6.98])
  assert.equal(Math.round(brushWidth(370) * 10) / 10, 11.2)
  assert.match(big, /class="pp-goal-cut" [^>]*style="stroke-width:\d+(\.\d)?"/)
  const bold = Number(/class="pp-goal" [^>]*style="stroke-width:([\d.]+)"/.exec(big)![1])
  assert.ok(bold > 2 && bold < 4, `${bold} px: more than on a phone (1.5) and well under the brush`)
  assert.doesNotMatch(html(createElement(DialPlot as never, { c: g, W: 320, locale: 'es', label: 'x' })), /class="pp-goal[^"]*" [^>]*style=/, 'on a phone, the sheet\'s own widths')
  const small = html(createElement(DialPlot as never, { c: g, W: 320, locale: 'es', label: 'x' }))
  assert.doesNotMatch(small, /style="font-size/, 'on a phone the figure is the sheet\'s own')
})



test('what has just arrived draws itself in (bars one after another, lines written, slices one by one); the history is already drawn', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { PartsSvg } = await load<{ PartsSvg: Comp }>('src/chat/plot/Parts.tsx')
  const m = upright(two, 'es')
  const now = html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x', fresh: true }))
  assert.match(now, /<svg class="plot" [^>]*data-fresh="">/)
  assert.equal((now.match(/<g class="pp-rise" style="--i:\d">/g) ?? []).length, 12, 'every bar, whatever its tone')
  const before = html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x' }))
  assert.doesNotMatch(before, /data-fresh|pp-rise|--i/)
  const line = html(createElement(UprightPlot as never, { m: upright({ type: 'line', labels: months, series: [{ name: 'a', values: [1, 2, 3, 2, 1, 2] }] }, 'es'), W: 640, locale: 'es', label: 'x', fresh: true }))
  assert.match(line, /class="line s0" pathLength="100"/)
  const ring = html(createElement(PartsSvg as never, { c: { type: 'donut', slices: [{ label: 'a', value: 2 }, { label: 'b', value: 1 }] }, W: 375, locale: 'es', label: 'x', fresh: true }))
  assert.match(ring, /<g class="pp-part" style="--i:1"><g class="pp-wash s2 pp-shape">/)
})

test('within budget: a chart paints in ≤ 12 ms and ≤ 150 KB of paths; past what paints() allows it stays precise and fast', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const bytes = (svg: string) => paths(svg).reduce((n, d) => n + d.length, 0)
  // The best of three, each with its own seed (so each is painted for the first time): what the drawing costs, not
  // what a machine busy with other test files lends it.
  const time = (props: Props) => {
    let best = { ms: Infinity, kb: 0, svg: '' }
    for (let k = 0; k < 3; k++) {
      const t0 = cpuNow()
      const svg = html(createElement(UprightPlot as never, { ...props, seed: Number(props.seed ?? 0) * 10 + k }))
      const ms = cpuNow() - t0
      if (ms < best.ms) best = { ms, kb: bytes(svg) / 1024, svg }
    }
    return best
  }
  // Warm React and the bundle once (not the paint: every case below has its own seed, painted for the first time).
  time({ m: upright(two, 'es'), W: 320, locale: 'es', label: 'x', seed: 1 })
  const labels = Array.from({ length: 24 }, (_, i) => `m${i}`)
  const cases: [string, Props][] = [
    ['two series of six bars', { m: upright(two, 'es'), W: 640, locale: 'es', label: 'x', seed: 2 }],
    ['four stacked series of 24 bars', { m: upright({ type: 'bar', labels, stacked: true, series: [0, 1, 2, 3].map((j) => ({ name: `s${j}`, values: labels.map((_, i) => 50 + ((i * 37 + j * 11) % 90)) })) }, 'es'), W: 1180, locale: 'es', label: 'x', seed: 3 }],
    ['three areas of 90 days', { m: upright({ type: 'area', labels: Array.from({ length: 90 }, (_, i) => `d${i}`), series: [0, 1, 2].map((j) => ({ name: `s${j}`, values: Array.from({ length: 90 }, (_, i) => 1000 + 400 * Math.sin(i / (6 + j)) + j * 300) })) }, 'es'), W: 1180, locale: 'es', label: 'x', seed: 4 }],
  ]
  const out: string[] = []
  for (const [name, props] of cases) {
    const r = time(props)
    out.push(`${name}: ${r.ms.toFixed(1)} ms, ${r.kb.toFixed(1)} KB`)
    assert.ok(r.kb <= 150, `${name}: ${r.kb.toFixed(1)} KB`)
    assert.ok(r.ms <= 12, `${name}: ${r.ms.toFixed(1)} ms`)
  }
  // 480 bars: more than paints() allows; precise, and still quick.
  const many = Array.from({ length: 240 }, (_, i) => `d${i}`)
  const dense = time({ m: upright({ type: 'bar', labels: many, series: [0, 1].map((j) => ({ name: `s${j}`, values: many.map((_, i) => 10 + ((i * 13 + j * 7) % 40)) })) }, 'es'), W: 1180, locale: 'es', label: 'x', seed: 5 })
  out.push(`480 bars: ${dense.ms.toFixed(1)} ms, ${dense.kb.toFixed(1)} KB`)
  assert.doesNotMatch(dense.svg, /pp-body/, 'too many to paint: precise')
  assert.ok(dense.ms <= 30 && dense.kb <= 150, out.join(' · '))
  console.log(`# ${out.join(' · ')}`)
})

test('within budget: a grid of 144 cells and sixty bubbles paint in ≤ 150 KB of paths and a few ms; past what paints() allows they stay precise', async () => {
  const { GridPlot } = await load<{ GridPlot: Comp }>('src/chat/plot/Grid.tsx')
  const { DotsPlot } = await load<{ DotsPlot: Comp }>('src/chat/plot/Dots.tsx')
  const bytes = (svg: string) => paths(svg).reduce((n, d) => n + d.length, 0)
  const time = (make: (k: number) => string) => {
    let best = { ms: Infinity, kb: 0, svg: '' }
    // The best of five: what the drawing costs, not what a machine busy with other test files (and other work) lends it.
    for (let k = 0; k < 5; k++) {
      const t0 = cpuNow()
      const svg = make(k)
      const ms = cpuNow() - t0
      if (ms < best.ms) best = { ms, kb: bytes(svg) / 1024, svg }
    }
    return best
  }
  const side = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`)
  const grid = (n: number): Extract<Chart, { type: 'heatmap' }> => ({ type: 'heatmap', x: side(12), y: side(n), values: side(n).map((_, i) => side(12).map((__, j) => ((i * 7 + j * 3) % 23) + 1)) })
  // Each try with its own seed: painted for the first time, not served from what an earlier try kept.
  time((k) => html(createElement(GridPlot as never, { c: grid(2), W: 340, label: 'x', seed: 900 + k })))
  const cells = time((k) => html(createElement(GridPlot as never, { c: grid(12), W: 340, label: 'x', seed: 100 + k })))
  assert.ok(cells.svg.includes('pp-body'), '144 cells are painted')
  assert.ok(cells.kb <= 150 && cells.ms <= 20, `144 cells: ${cells.ms.toFixed(1)} ms, ${cells.kb.toFixed(1)} KB`)
  const past = time((k) => html(createElement(GridPlot as never, { c: grid(14), W: 340, label: 'x', seed: 200 + k })))
  assert.doesNotMatch(past.svg, /pp-body/, '168 cells: more than paints() allows, precise')
  assert.ok(past.kb <= 150 && past.ms <= 20, `168 cells, precise: ${past.ms.toFixed(1)} ms, ${past.kb.toFixed(1)} KB`)
  const bubbles = (n: number, k: number) => html(createElement(DotsPlot as never, { c: { type: 'bubble', series: [{ name: 'a', points: Array.from({ length: n }, (_, i) => ({ x: (i * 37) % 100, y: (i * 53) % 90, size: 5 + ((i * 11) % 40) })) }] }, W: 358, locale: 'es', label: 'x', seed: 300 + k }))
  const crowd = time((k) => bubbles(60, k))
  assert.ok(crowd.svg.includes('pp-body'), 'sixty bubbles are painted')
  assert.ok(crowd.kb <= 150 && crowd.ms <= 20, `60 bubbles: ${crowd.ms.toFixed(1)} ms, ${crowd.kb.toFixed(1)} KB`)
  const many = time((k) => bubbles(150, k))
  assert.doesNotMatch(many.svg, /pp-body/, 'a hundred and fifty: precise')
  assert.ok(many.kb <= 150 && many.ms <= 20, `150 bubbles, precise: ${many.ms.toFixed(1)} ms, ${many.kb.toFixed(1)} KB`)
  console.log(`# 144 cells: ${cells.ms.toFixed(1)} ms, ${cells.kb.toFixed(1)} KB · 168 cells precise: ${past.ms.toFixed(1)} ms · 60 bubbles: ${crowd.ms.toFixed(1)} ms, ${crowd.kb.toFixed(1)} KB`)
})

test('a board puts two small pieces side by side from 721 px: what the model said, else parts, dials, webs and two figures', () => {
  // Visual.tsx with its imports left out (as in cimientos-chat.test.ts): spanOf is pure.
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/chat/Visual.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => (name === 'react' ? { memo: (f: unknown) => f } : {}) })
  const spanOf = module.exports.spanOf as (c: Chart, n: number) => string
  // (Copied into this realm: an array made in the other one is not deep-equal to one made here.)
  const spansOf = (c: Chart[]) => [...(module.exports.spansOf as (c: Chart[]) => string[])(c)]
  const pie: Chart = { type: 'pie', slices: [{ label: 'a', value: 1 }] }
  assert.equal(spanOf(pie, 1), 'full', 'alone, it has the whole width')
  assert.equal(spanOf(pie, 3), 'half')
  // Past five parts the ring is one bar split in its parts: it has the width.
  const parts = (n: number): PieChart => ({ type: 'donut', slices: Array.from({ length: n }, (_, i) => ({ label: `p${i}`, value: i + 1 })) })
  assert.deepEqual([5, 6, 8].map((n) => spanOf(parts(n), 3)), ['half', 'full', 'full'])
  assert.equal(spanOf({ type: 'donut', slices: [...parts(5).slices, { label: 'x', value: 0 }] }, 3), 'half', 'a part of nothing is not drawn: five are drawn, a ring')
  assert.equal(spanOf({ ...parts(7), span: 'half' }, 3), 'half', 'what the model said')
  assert.equal(spanOf({ type: 'gauge', value: 1, min: 0, max: 2 }, 2), 'half')
  assert.equal(spanOf(two, 3), 'full')
  assert.equal(spanOf({ ...two, span: 'half' }, 3), 'half', 'what the model said')
  assert.equal(spanOf({ ...pie, span: 'full' }, 3), 'full')
  assert.equal(spanOf({ type: 'kpi', items: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] }, 2), 'half')
  assert.equal(spanOf({ type: 'kpi', items: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }, { label: 'c', value: 3 }] }, 2), 'full')
  // A half stays half only beside another half: alone in its row it takes the row («El mes en casa» before a tree).
  const figures: Chart = { type: 'kpi', items: [{ label: 'Ahorro', value: 1240 }, { label: 'Recibos', value: 14 }] }
  const tree: Chart = { type: 'tree', root: { label: 'Casa', children: [] } } as unknown as Chart
  assert.deepEqual(spansOf([figures, tree]), ['full', 'full'], 'the figures take the row, side by side')
  assert.deepEqual(spansOf([figures, pie, tree]), ['half', 'half', 'full'])
  assert.deepEqual(spansOf([tree, figures, pie, parts(3)]), ['full', 'half', 'half', 'full'], 'three halves: two share a row, the third has its own')
  assert.deepEqual(spansOf([tree, { ...pie, span: 'half' }]), ['full', 'full'], 'what the model said, when there is a half to stand beside')
  assert.deepEqual(spansOf([{ ...tree, span: 'half' } as Chart, { ...pie, span: 'half' }]), ['half', 'half'])
  // Two columns from a window of 721 px, when the board itself has room for two: the chat's column measures 592 on any
  // Mac and 611 on an iPad at 768 (and 616 in a window of 700, which is already one column).
  const css = readFileSync(new URL('../src/styles/plot-paint.css', import.meta.url), 'utf8')
  const [, screen, from] = /@media \(min-width: (\d+)px\) \{\n  @container board \(min-width: (\d+)px\) \{\n    \.pp-pieces \{\n      grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/.exec(css) ?? []
  assert.equal(screen, '721', 'two columns on a wide board, from 721 px of window')
  for (const board of [592, 611]) assert.ok(board >= Number(from), `a board of ${board} px has two columns`)
})

// ── Round R: words that sat on other things ─────────────────────────────────────────────────────────────────────────

test('a name is never written over another line either: in a stack, the lower one goes under its own line, inside its wash', () => {
  // «Cuenta» comes up to its end, but «Fondo» runs just over it there: over its line it would sit on Fondo's.
  const [cuenta, fondo] = endLabels(
    [
      { x: 600, y: 140, name: 'Cuenta', tone: 0, under: { top: 140, bottom: 160 }, others: [{ top: 104, bottom: 128 }] },
      { x: 600, y: 100, name: 'Fondo', tone: 1, under: { top: 100, bottom: 124 }, others: [{ top: 140, bottom: 160 }] },
    ],
    { top: 20, bottom: 300 },
  )
  assert.equal(fondo!.at, 100 - NAMED.lift, 'Fondo, over its own line, where nothing else runs')
  assert.equal(cuenta!.at, 160 + NAMED.drop, 'Cuenta, under its own line')
})

test('the words of a target go where no bar or value stands: over its line at the right, else at the left, else under it, else over the plot', () => {
  const frame = { y: 100, width: 70, left: 40, right: 600, size: 11, top: 10, bottom: 200 }
  assert.deepEqual(targetSpot(frame, []), { x: 600, y: 95, anchor: 'end' }, 'nothing in the way: as always')
  const tallAtRight = [{ x0: 560, x1: 590, y0: 90, y1: 200 }]
  assert.deepEqual(targetSpot(frame, tallAtRight), { x: 40, y: 95, anchor: 'start' })
  // Two values written just over the line at both ends (their bars stay under it): under the line, at the right.
  const valuesOver = [{ x0: 560, x1: 590, y0: 84, y1: 97 }, { x0: 50, x1: 80, y0: 84, y1: 97 }]
  assert.deepEqual(targetSpot(frame, valuesOver), { x: 600, y: 114, anchor: 'end' }, 'under the line, at the right')
  const everywhere = [{ x0: 0, x1: 640, y0: 0, y1: 300 }]
  assert.equal(targetSpot(frame, everywhere), undefined, 'nowhere free along the line: the layout gives the words a line over the plot')
})

test('rendered: «Meta 2000 €» never sits on a bar, and no line\'s name sits on another line', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const goal: C<'bar'> = { ...two, target: { value: 2000, label: 'Meta' } }
  for (const W of [375, 560, 700, 1000]) {
    const m = upright(goal, 'es')
    const L = layoutUpright(m, W, 'es')
    const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' }))
    const [, x, y, anchor] = /<text x="([\d.]+)" y="([\d.]+)" text-anchor="(start|end)" class="value pp-target">Meta/.exec(svg) ?? []
    assert.ok(x && y, `${W}: the target's words are written`)
    const w = textWidth(`Meta ${'2000 €'}`, 11)
    const box = anchor === 'end' ? { x0: Number(x) - w, x1: Number(x) } : { x0: Number(x), x1: Number(x) + w }
    for (const r of m.rects) {
      const slots = r.slots
      const bw = L.band.width / slots - (slots > 1 ? 1 : 0)
      const bx = L.band.start(r.i) + (L.band.width / slots) * r.slot
      const top = L.y(Math.max(r.from, r.to))
      const crossX = box.x1 > bx && box.x0 < bx + bw
      const crossY = Number(y) + 3 > top && Number(y) - 8 < L.y(Math.min(r.from, r.to))
      assert.ok(!(crossX && crossY), `${W}: «Meta» over the bar of ${m.labels[r.i]} (${r.to})`)
    }
  }
  const savings: Extract<Chart, { type: 'line' | 'area' }> = { type: 'area', stacked: true, labels: months, series: [{ name: 'Cuenta', values: [800, 1200, 1900, 2300, 2800, 3500] }, { name: 'Fondo', values: [400, 450, 520, 600, 640, 700] }] }
  for (const W of [560, 608, 640, 700, 1000]) {
    const m = upright(savings, 'es')
    const L = layoutUpright(m, W, 'es')
    const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x', names: ['Cuenta', 'Fondo'] }))
    for (const name of ['Cuenta', 'Fondo']) {
      const [, x, y] = new RegExp(`<text x="([\\d.]+)" y="([\\d.]+)" text-anchor="end" class="value pp-name">${name}</text>`).exec(svg) ?? []
      assert.ok(x && y, `${W}: ${name} is written`)
      // The letters as the system's font draws them (a little wider than geometry.ts counts).
      const box = { x0: Number(x) - textWidth(name, 11) * 1.2, x1: Number(x), y0: Number(y) - 8, y1: Number(y) + 3 }
      for (const layer of m.layers) {
        const pts = layer.to.map((v, i) => [L.x(i), L.y(v)] as const)
        for (let i = 1; i < pts.length; i++) {
          const [[ax, ay], [bx, by]] = [pts[i - 1]!, pts[i]!]
          for (let f = 0; f <= 1; f += 0.05) {
            const [px, py] = [ax + (bx - ax) * f, ay + (by - ay) * f]
            assert.ok(!(px > box.x0 && px < box.x1 && py > box.y0 - 1 && py < box.y1 + 1), `${W}: «${name}» over a line at (${px.toFixed(1)}, ${py.toFixed(1)})`)
          }
        }
      }
    }
  }
})

/** The words an upright chart writes, each as the box its letters take (11 px; a milestone's, 12 px serif). */
function words(svg: string, textWidth: (s: string, size: number) => number) {
  return [...svg.matchAll(/<text([^>]*)>([^<]+)<\/text>/g)].map(([, attrs, text]) => {
    const at = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(attrs!)?.[1]
    const size = /pp-mark/.test(at('class') ?? '') ? 12 : 11
    const x = Number(at('x'))
    const y = Number(at('y'))
    const w = textWidth(text!, size)
    const anchor = at('text-anchor') ?? 'start'
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x
    return { text: text!, cls: at('class') ?? '', x0, x1: x0 + w, y0: y - (size === 12 ? 9 : 8), y1: y + 3 }
  })
}
const touch = (a: { x0: number; x1: number; y0: number; y1: number }, b: typeof a) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

test('a target with a line of its own over the plot and the milestones: each on its own line, never words on words', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  // A year of spending against a monthly budget: over it at both ends of the year, so «Meta» has nowhere along its line.
  const year = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']
  const gasto: C<'bar'> = { type: 'bar', format: 'currency', currency: 'EUR', labels: year, series: [{ name: 'Gasto', values: [2400, 2300, 2100, 1800, 1700, 1600, 1500, 1900, 1700, 2200, 2500, 2600] }], target: { value: 2000, label: 'Meta' }, marks: [{ at: 'Nov', label: 'Black Friday' }] }
  for (const chart of [gasto, { ...gasto, marks: [{ at: 'Oct', label: 'Rebajas de otoño' }, { at: 'Nov', label: 'Black Friday' }, { at: 'Dic', label: 'Navidad' }] }, { ...gasto, yLabel: 'Gasto del mes' }]) {
    for (const W of [320, 343, 375, 640, 1000]) {
      const m = upright(chart, 'es')
      assert.equal(layoutUpright(m, W, 'es').target?.key, true, `${W}: a line of its own`)
      const all = words(html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' })), textWidth)
      const meta = all.find((t) => t.cls.includes('pp-target'))!
      assert.ok(meta, `${W}: «Meta» is written`)
      for (const t of all) if (t !== meta) assert.ok(!touch(meta, t), `${W}: «${meta.text}» on «${t.text}»`)
    }
  }
})

test('the words of a target moved to the left keep off the name of the values axis and the milestones', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  // Savings that cross the goal at the right end: its words go to the left, near the top of the plot.
  const ahorro: Extract<Chart, { type: 'line' | 'area' }> = { type: 'line', format: 'currency', currency: 'EUR', labels: months, series: [{ name: 'Ahorro', values: [600, 900, 1200, 1500, 1800, 2000] }], target: { value: 1950, label: 'Meta' }, yLabel: 'Ahorro acumulado' }
  for (const chart of [ahorro, { ...ahorro, yLabel: undefined, marks: [{ at: 'jun', label: 'Paga extra' }] }]) {
    for (const W of [320, 343, 375, 640, 1000]) {
      const m = upright(chart, 'es')
      const all = words(html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' })), textWidth)
      const meta = all.find((t) => t.cls.includes('pp-target'))!
      assert.ok(meta, `${W}: «Meta» is written`)
      for (const t of all) if (t !== meta) assert.ok(!touch(meta, t), `${W}: «${meta.text}» on «${t.text}»`)
    }
  }
})

test('a value that is missing leaves a gap with two shores: the line ends with its dot and starts again with another', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const temp: Extract<Chart, { type: 'line' | 'area' }> = { type: 'line', labels: ['L', 'M', 'X', 'J', 'V', 'S', 'D'], series: [{ name: 'Máxima', values: [21, 23, 22, null, 26, 27, 25] }, { name: 'Mínima', values: [12, 13, 14, 15, 15, 16, 14] }] }
  const m = upright(temp, 'es')
  const L = layoutUpright(m, 640, 'es')
  const svg = html(createElement(UprightPlot as never, { m, W: 640, locale: 'es', label: 'x' }))
  const dots = (tone: string) => [...svg.matchAll(new RegExp(`<circle cx="([\\d.]+)" cy="([\\d.]+)" r="2.5" class="fill bare ${tone}"`, 'g'))].map((d) => Math.round(Number(d[1])))
  assert.deepEqual(dots('s0'), [2, 4, 6].map((i) => Math.round(L.x(i))), 'Máxima: Wednesday, Friday and its end')
  assert.deepEqual(dots('s1'), [Math.round(L.x(6))], 'Mínima, read every day: only its end')
})

test('the names under a long series stay inside the chart: the last one is written up to the edge, or left out if it would touch the one before', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const days = Array.from({ length: 400 }, (_, i) => new Date(Date.UTC(2025, 9, 13 + i)).toISOString().slice(0, 10))
  const steps: Extract<Chart, { type: 'line' | 'area' }> = { type: 'line', format: 'integer', labels: days, series: [{ name: 'Pasos', values: days.map((_, i) => 7000 + ((i * 37) % 3000)) }] }
  for (const W of [320, 343, 375, 600, 702, 720, 1000, 1180]) {
    const m = upright(steps, 'es')
    const L = layoutUpright(m, W, 'es')
    const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' }))
    const names = [...svg.matchAll(new RegExp(`<text x="([\\d.]+)" y="${L.H - L.f.b + 15}" text-anchor="(start|middle|end)">([^<]+)</text>`, 'g'))].map((n) => {
      const w = textWidth(n[3]!, 11) * 1.15
      const x = Number(n[1])
      return n[2] === 'end' ? [x - w, x] : n[2] === 'start' ? [x, x + w] : [x - w / 2, x + w / 2]
    })
    assert.ok(names.length > 2, `${W}: names are written`)
    for (const [a, b] of names) assert.ok(a >= -0.5 && b <= W + 0.5, `${W}: a name from ${a.toFixed(1)} to ${b.toFixed(1)} leaves the chart`)
    for (let i = 1; i < names.length; i++) assert.ok(names[i]![0] >= names[i - 1]![1] + 2, `${W}: two names touch`)
  }
})

// ── The names under the axis ────────────────────────────────────────────────────────────────────────────────────────────

const steps: Extract<Chart, { type: 'waterfall' }> = { type: 'waterfall', title: 'De la nómina a hoy', format: 'currency', currency: 'EUR', steps: [{ label: 'Nómina', value: 2150 }, { label: 'Alquiler', value: -850 }, { label: 'Comida', value: -412 }, { label: 'Viajes', value: -343 }, { label: 'Extra', value: 120 }, { label: 'Queda', value: 665, total: true }] }

test('a waterfall never skips a step: each name is whole in its band, or on one of two alternating rows, and the total is always named', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const m = falls(steps)
  for (const W of [288, 320, 343, 358, 390, 640]) {
    const L = layoutUpright(m, W, 'es')
    assert.deepEqual(L.names.map((n) => n.key), [0, 1, 2, 3, 4, 5], `${W}: every step is named`)
    assert.ok(L.names.every((n) => n.text.length > 0))
    assert.equal(L.names.at(-1)!.text.replace('…', '').length > 3, true, `${W}: the total keeps most of its name`)
    // On one row the names are each inside their own band; on two, each is inside two bands' room and the next on its row is two bands away.
    const rows = new Set(L.names.map((n) => n.row)).size
    for (const n of L.names) {
      const w = textWidth(n.text, 11)
      const room = (L.band.step * rows - 3) / 1.1
      assert.ok(w <= room + 1e-6 || n.anchor !== 'middle', `${W}: «${n.text}» (${w.toFixed(1)}) fits ${room.toFixed(1)}`)
    }
    // What is drawn is what the layout says: the svg has a text for each, on its row.
    const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' }))
    for (const n of L.names) assert.match(svg, new RegExp(`<text x="[\\d.]+" y="${L.H - L.f.b + 15 + n.row * NAME_ROW}" text-anchor="\\w+">${n.text}</text>`), `${W}: «${n.text}»`)
  }
  // Wide enough, they are whole on one row; narrow, on two, and the second row makes room under the axis.
  assert.equal(new Set(layoutUpright(m, 640, 'es').names.map((n) => n.row)).size, 1)
  assert.deepEqual(layoutUpright(m, 640, 'es').names.map((n) => n.text), ['Nómina', 'Alquiler', 'Comida', 'Viajes', 'Extra', 'Queda'])
  const tight = layoutUpright(m, 288, 'es')
  assert.deepEqual(tight.names.map((n) => n.row), [0, 1, 0, 1, 0, 1], 'alternating')
  assert.deepEqual(tight.names.map((n) => n.text), ['Nómina', 'Alquiler', 'Comida', 'Viajes', 'Extra', 'Queda'], 'whole: twice the room each')
  // The second row has its room under the axis, and the plot keeps the height it has with one row (short names).
  const short = layoutUpright(falls({ ...steps, steps: steps.steps.map((x, i) => ({ ...x, label: `p${i}` })) }), 288, 'es')
  assert.equal(new Set(short.names.map((n) => n.row)).size, 1)
  assert.equal(tight.f.b, short.f.b + NAME_ROW)
  assert.equal(tight.H - tight.f.b, short.H - short.f.b, 'the same plot')
  // A waterfall of so many steps that not even two rows keep four letters falls back to every few, as any axis does.
  const many = falls({ type: 'waterfall', steps: Array.from({ length: 30 }, (_, i) => ({ label: `Paso largo ${i}`, value: i % 2 ? -3 : 5 })) })
  const crowded = layoutUpright(many, 320, 'es')
  assert.ok(crowded.names.length > 0 && crowded.names.length < 30)
})

test('a histogram writes the edges of its bins at the boundaries they name, seven short numbers even at 320', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const bins = [0, 10, 20, 30, 40, 50].map((from, i) => ({ from, to: from + 10, count: [2, 10, 4, 2, 1, 1][i]! }))
  const c: C<'histogram'> = { type: 'histogram', title: 'Lo que cuestan tus comidas', unit: '€', bins }
  const m = histogram(c, 'es')
  assert.deepEqual(m.edges!.map((e) => [e.at, e.text.replace(/\u00a0|\u202f/g, ' ')]), [[0, '0 €'], [1, '10 €'], [2, '20 €'], [3, '30 €'], [4, '40 €'], [5, '50 €'], [6, '60 €']], 'the boundaries, one number each')
  assert.deepEqual(m.labels, m.labels.map((l) => l), 'the bins keep their ranges for the ficha and the numbers')
  assert.match(m.labels[1]!, /10\s*€–20\s*€/)
  for (const W of [288, 320, 358, 390, 640]) {
    const L = layoutUpright(m, W, 'es')
    assert.deepEqual(L.names.map((n) => n.key), [0, 1, 2, 3, 4, 5, 6], `${W}: all seven edges`)
    // Each stands at its boundary: the middle of the gap between two bars, and the ends at the plot's edges.
    const gap = L.band.step - L.band.width
    for (const n of L.names) {
      const at = L.band.start(n.key) - gap / 2
      const w = textWidth(n.text, 11) * 1.1
      const left = n.anchor === 'middle' ? n.x - w / 2 : n.anchor === 'start' ? n.x : n.x - w
      assert.ok(left <= at + 1 && left + w >= at - 1, `${W}: ${n.text} over its boundary`)
      assert.ok(left >= -0.5 && left + w <= W + 0.5, `${W}: ${n.text} inside the chart`)
    }
    for (let i = 1; i < L.names.length; i++) assert.ok(L.names[i]!.x > L.names[i - 1]!.x, `${W}: in order`)
    const svg = html(createElement(UprightPlot as never, { m, W, locale: 'es', label: 'x' }))
    assert.equal([...svg.matchAll(new RegExp(`<text x="[\\d.]+" y="${L.H - L.f.b + 15}" text-anchor="\\w+">[\\d\\u00a0 ]+€</text>`, 'g'))].length, 7, `${W}: seven edges drawn`)
  }
  // Bins that do not touch: the right edge of one and the left edge of the next are two numbers at one boundary, and one is written.
  const gaps = histogram({ type: 'histogram', bins: [{ from: 0, to: 4, count: 1 }, { from: 6, to: 10, count: 2 }] }, 'es')
  assert.deepEqual(gaps.edges!.map((e) => e.at), [0, 1, 2])
  // So many bins that the edges would touch: every few, and the last is always there, the one before it making way.
  const sixty = histogram({ type: 'histogram', bins: Array.from({ length: 60 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, count: 3 })) }, 'es')
  const dense = layoutUpright(sixty, 320, 'es').names
  assert.ok(dense.length > 3 && dense.length < 30)
  assert.equal(dense.at(-1)!.key, 60, 'the last edge, where the bins end')
})

test('a web names each series at its outermost vertex, never over another name, another vertex or an axis name; the outline is its own water edge', async () => {
  const { WebPlot } = await load<{ WebPlot: Comp }>('src/chat/plot/Web.tsx')
  const { placeWebNames, outermost } = await import('../src/components/chat/visual/web-words.ts')
  const { textWidth } = await import('../src/components/chat/visual/geometry.ts')
  const radar: C<'radar'> = { type: 'radar', title: 'Tres hoteles', axes: ['Precio', 'Vistas', 'Cerca', 'Desayuno', 'Opiniones'], series: [{ name: 'Mirador', values: [6, 9, 7, 8, 9] }, { name: 'La Rambla', values: [8, 5, 9, 6, 7] }, { name: 'Plaza', values: [7, 6, 6, 9, 5] }], max: 10 }
  assert.deepEqual(outermost([0.6, 0.9, 0.7]), { i: 1, k: 0.9 })
  assert.deepEqual(outermost([0.9, 0.9, 0.7]), { i: 0, k: 0.9 }, 'the first of two that tie')
  assert.equal(outermost([0, 0.01]), undefined, 'a series that reaches nothing has no vertex to name')
  const box = (x: number, y: number, text: string, anchor: string, size = 11) => {
    const w = textWidth(text, size) * 1.2
    const x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2
    return { x0, x1: x0 + w, y0: y - 8, y1: y + 3 }
  }
  const touch = (a: { x0: number; x1: number; y0: number; y1: number }, b: typeof a) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
  for (const W of [288, 320, 358, 440, 640]) {
    const L = layoutWeb(radar, W)
    assert.equal(L.words.length, 3, `${W}: each of the three hotels is named`)
    const axes = L.labels.map((l) => box(l.x, l.y, l.text, l.anchor))
    const names = L.words.map((w) => box(w.x, w.y, w.text, w.anchor))
    for (const [k, w] of L.words.entries()) {
      // It stands beside its own series' outermost vertex.
      const s = L.series[w.j]!
      const top = outermost(s.values.map((v) => L.reach(v)))!
      const [vx, vy] = L.at(top.i, top.k)
      const mine = names[k]!
      const nearest = Math.hypot(Math.max(mine.x0 - vx, 0, vx - mine.x1), Math.max(mine.y0 - vy, 0, vy - mine.y1))
      assert.ok(nearest < 12, `${W}: «${w.text}» is ${nearest.toFixed(1)} px from its vertex`)
      for (const a of axes) assert.ok(!touch(mine, a), `${W}: «${w.text}» over an axis name`)
      for (const [j, o] of names.entries()) if (j !== k) assert.ok(!touch(mine, o), `${W}: «${w.text}» over «${L.words[j]!.text}»`)
      assert.ok(mine.x0 >= 0 && mine.x1 <= L.W + 0.5 && mine.y0 >= 0 && mine.y1 <= L.H, `${W}: «${w.text}» stays in the picture`)
    }
  }
  // Seen large it takes the window's height, as wide as its names allow, and stays centred; in a column it is as small as ever.
  const small = layoutWeb(radar, 592)
  assert.deepEqual([small.W, small.R, small.H], [440, 110, 272])
  assert.deepEqual([layoutWeb(radar, 592, undefined).R, layoutWeb(radar, 358).R, layoutWeb(radar, 288).R], [110, 110, 78], 'a phone: as before')
  const big = layoutWeb(radar, 718, 740)
  assert.ok(big.R > 250 && big.R <= (740 - 92) / 2, `${big.R}`)
  assert.ok(big.H <= 740 - 40 && big.W <= 718 && big.W >= 2 * (big.R + 66) - 1, 'in the window and as wide as its names need')
  assert.equal(layoutWeb(radar, 718, 100).R, 110, 'a tiny window does not shrink it')
  assert.equal(layoutWeb(radar, 300, 900).R, 300 / 2 - 66, 'never wider than its names allow')
  for (const w of big.words) assert.ok(w.x > 0 && w.x < big.W && w.y > 0 && w.y < big.H, 'its names stay inside it')
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  assert.match(html(createElement(Plot as never, { chart: radar, locale: 'es', width: 592 })), /<div class="pl-stage" data-plot="web" style="width:440px">/, 'in the middle of the column')
  const svg = html(createElement(WebPlot as never, { c: radar, W: 358, label: 'x', seed: 4 }))
  assert.deepEqual([...svg.matchAll(/class="value pp-web-name">([^<]+)<\/text>/g)].map((m) => m[1]), ['Mirador', 'La Rambla', 'Plaza'])
  // Each polygon is a light wash under an outline in its own tone's water edge; never the near-ink of an area's edge.
  assert.deepEqual([...svg.matchAll(/class="line rim (s\d)"/g)].map((m) => m[1]), ['s1', 's2', 's3'])
  assert.doesNotMatch(svg, /line brim/)
  assert.equal((svg.match(/class="pp-wash s\d pp-web many"/g) ?? []).length, 3, 'three washes, each lighter where they overlap')
  assert.doesNotMatch(svg, SAFE)
  // A name too long for any place is cut, and one with none is left out: the legend still says it.
  const cramped = layoutWeb({ ...radar, series: [{ name: 'x'.repeat(100), values: [1, 1, 1, 1, 1] }] }, 120)
  assert.ok(cramped.words.length <= 1)
  assert.deepEqual(placeWebNames({ W: 50, H: 50, cx: 25, cy: 25, at: () => [25, 25], series: [{ name: 'Sola', reach: [0.9] }], taken: [{ x0: 0, x1: 50, y0: 0, y1: 50 }] }), [], 'no place: unnamed')
})
