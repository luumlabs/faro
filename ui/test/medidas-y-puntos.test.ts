import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { dab } from '../src/components/chat/visual/dab.ts'
import { deltaTone, deltaWords } from '../src/components/chat/visual/data.ts'
import { placeWords, type Spot, type Words } from '../src/components/chat/visual/dot-words.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import { DOT, layoutDots, layoutGrid } from '../src/components/chat/visual/layout.ts'
import type { Box } from '../src/components/chat/visual/labels.ts'
import type { Chart, ScatterChart } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'

/*
 * The points, the cells and the figures of the classic charts, drawn in Faro's art: a bubble is a painted wash that says
 * its name, a dot is a dab of ink big enough to see, a grid of numbers is one wash of sea cell by cell with paper between,
 * progress is paint on a hairline, and a figure says how it changed in words, with its trend as a painted area under a
 * line of ink. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
type Comp = (p: Record<string, unknown>) => unknown
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|<filter/

// ── The words of the points ───────────────────────────────────────────────────────────────────────────────────────────

const plot: Box = { x0: 30, x1: 350, y0: 10, y1: 170 }
/** The box the letters of some words take, as the system draws them (a fifth wider than geometry.ts counts). */
const lettersOf = (w: Words): Box => {
  const width = textWidth(w.text, 11) * 1.2
  const x0 = w.anchor === 'start' ? w.x : w.anchor === 'end' ? w.x - width : w.x - width / 2
  return { x0, x1: x0 + width, y0: w.y - 8, y1: w.y + 3 }
}
const touch = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

test('a bubble that is big enough holds its words; a smaller one has them beside it, on the side with room', () => {
  const big: Spot = { s: 0, i: 0, x: 120, y: 90, r: 22, label: 'Fibra' }
  const small: Spot = { s: 0, i: 1, x: 200, y: 90, r: 6, label: 'Cine' }
  const [a, b] = placeWords([big, small], plot)
  assert.deepEqual([a!.inside, a!.anchor, a!.x, a!.y], [true, 'middle', 120, 94], 'inside, centred on it')
  assert.deepEqual([b!.inside, b!.anchor, b!.x], [false, 'start', 200 + 6 + 4], 'beside it, to its right')
  // At the right edge there is no room to the right: to the left.
  const edge = placeWords([{ s: 0, i: 0, x: 340, y: 90, r: 6, label: 'Radio Marea' }], plot)[0]!
  assert.deepEqual([edge.anchor, edge.x], ['end', 340 - 6 - 4])
  // Words too long for a bubble go beside it, never overflowing it.
  const long = placeWords([{ s: 0, i: 0, x: 120, y: 90, r: 14, label: 'Cine en Casa' }], plot)[0]!
  assert.equal(long.inside, false)
})

test('the words of two points never touch each other, another point, or the edge of the plot; the biggest points are named first', () => {
  // A crowd: forty labelled points on a grid and some bubbles among them.
  const spots: Spot[] = []
  for (let k = 0; k < 40; k++) spots.push({ s: k % 2, i: Math.floor(k / 2), x: 40 + ((k * 53) % 290), y: 20 + ((k * 31) % 140), r: k % 7 === 0 ? 14 : 4.5, label: `Punto ${k}` })
  const words = placeWords(spots, plot)
  assert.ok(words.length > 10, 'most of them are named')
  for (const [i, a] of words.entries()) {
    const box = lettersOf(a)
    assert.ok(box.x0 >= plot.x0 - 1e-6 && box.x1 <= plot.x1 + 1e-6 && box.y0 >= plot.y0 && box.y1 <= plot.y1, `«${a.text}» stays inside the plot`)
    for (const b of words.slice(i + 1)) assert.ok(!touch(box, lettersOf(b)), `«${a.text}» on «${b.text}»`)
    for (const p of spots) {
      if (p.s === a.s && p.i === a.i) continue
      assert.ok(!touch(box, { x0: p.x - p.r, x1: p.x + p.r, y0: p.y - p.r, y1: p.y + p.r }), `«${a.text}» over the point at (${p.x}, ${p.y})`)
    }
  }
  // In the order the points were given.
  assert.deepEqual(words.map((w) => [w.s, w.i]), words.map((w) => [w.s, w.i]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!))
  // The bigger point has the first choice of place: two that would have the same spot, the bigger is the one that gets it.
  const [one, two] = placeWords([{ s: 0, i: 0, x: 100, y: 90, r: 5, label: 'Chico' }, { s: 0, i: 1, x: 112, y: 90, r: 12, label: 'Grande' }], plot)
  assert.ok(one && two)
  assert.equal(two!.x, 112 + 12 + 4, 'the big one is written to its right')
})

test('words that do not all fit are cut to the room there is; a point with no room, or no label, is left unnamed', () => {
  const narrow: Box = { x0: 30, x1: 110, y0: 10, y1: 170 }
  const [cut] = placeWords([{ s: 0, i: 0, x: 60, y: 90, r: 6, label: 'Una etiqueta larguísima' }], narrow)
  assert.ok(cut, 'it is written')
  assert.match(cut!.text, /…$/)
  assert.ok(lettersOf(cut!).x1 <= narrow.x1 + 1e-6 && lettersOf(cut!).x0 >= narrow.x0 - 1e-6)
  assert.deepEqual(placeWords([{ s: 0, i: 0, x: 60, y: 90, r: 6 }, { s: 0, i: 1, x: 70, y: 90, r: 6, label: '   ' }], narrow), [], 'nothing to say, nothing written')
  // Boxed in on every side: unnamed.
  const tiny: Box = { x0: 50, x1: 70, y0: 80, y1: 100 }
  assert.deepEqual(placeWords([{ s: 0, i: 0, x: 60, y: 90, r: 6, label: 'Nombre' }], tiny), [])
})

// ── Dots and bubbles, drawn ───────────────────────────────────────────────────────────────────────────────────────────

const subs: ScatterChart = { type: 'bubble', title: 'Suscripciones', xLabel: 'Meses', yLabel: 'Veces', series: [{ name: 'Suscripciones', points: [{ x: 30, y: 22, size: 10, label: 'Radio Marea' }, { x: 14, y: 3, size: 20, label: 'Cine en Casa' }, { x: 6, y: 12, size: 39, label: 'Fibra' }] }] }

test('a bubble is a painted wash with its water edge, a speck of ink at its two numbers (unless its words are there) and its name; no black disc', async () => {
  const { DotsPlot } = await load<{ DotsPlot: Comp }>('src/chat/plot/Dots.tsx')
  const svg = html(createElement(DotsPlot as never, { c: subs, W: 358, locale: 'es', label: 'x', seed: 3 }))
  assert.equal((svg.match(/<g class="pp-wash s1 pp-shape"><path class="pp-body" d="M[^"]+"><\/path><path class="pp-pool" d="M[^"]+"><\/path><\/g>/g) ?? []).length, 3, 'three washes of sea')
  assert.doesNotMatch(svg, /class="fill dot|<circle[^>]*class="fill/, 'no flat disc')
  assert.equal((svg.match(/class="pp-core"/g) ?? []).length, 2, 'a speck of ink at the middle of the two that do not hold their words')
  for (const name of ['Radio Marea', 'Cine en Casa', 'Fibra']) assert.match(svg, new RegExp(`class="value pp-dot-words( in)?">${name}</text>`), `${name} is written`)
  assert.match(svg, /class="value pp-dot-words in">Fibra</, 'the big one holds its name')
  assert.ok([...svg.matchAll(/ d="([^"]*)"/g)].every((m) => !/[Aa]/.test(m[1]!)), 'no arc command in any of them')
  assert.doesNotMatch(svg, SAFE)
  assert.doesNotMatch(svg, /NaN|undefined/)
  // The same chart, the same paint.
  assert.equal(html(createElement(DotsPlot as never, { c: subs, W: 358, locale: 'es', label: 'x', seed: 3 })), svg)
  // A label is text, never markup.
  const risky = html(createElement(DotsPlot as never, { c: { ...subs, series: [{ name: 's', points: [{ x: 1, y: 1, size: 1, label: '<b>x</b>' }, { x: 5, y: 5, size: 3 }] }] }, W: 358, locale: 'es', label: 'x' }))
  assert.ok(risky.includes('&lt;b&gt;x&lt;/b&gt;') && !risky.includes('<b>'))
})

test('a scatter\'s dots are dabs of ink big enough to see; the points that have a label say it where there is room, and the rest stay unnamed', async () => {
  const { DotsPlot } = await load<{ DotsPlot: Comp }>('src/chat/plot/Dots.tsx')
  const c: ScatterChart = { type: 'scatter', series: [{ name: 'Norte', points: [{ x: 62, y: 8.4, label: 'Mirador' }, { x: 75, y: 8.9 }] }, { name: 'Sur', points: [{ x: 88, y: 8.1 }, { x: 110, y: 8.8, label: 'La Rambla' }] }] }
  const svg = html(createElement(DotsPlot as never, { c, W: 358, locale: 'es', label: 'x' }))
  assert.equal((svg.match(/<circle [^>]*class="fill dot s0"/g) ?? []).length, 2, 'the first series is ink')
  assert.equal((svg.match(/<circle [^>]*class="fill dot s1"/g) ?? []).length, 2, 'the second, a wash of sea')
  assert.ok([...svg.matchAll(/<circle [^>]*r="([\d.]+)"/g)].every((m) => Number(m[1]) === DOT && DOT >= 4), 'none smaller than a dab')
  assert.deepEqual([...svg.matchAll(/class="value pp-dot-words">([^<]+)</g)].map((m) => m[1]), ['Mirador', 'La Rambla'])
  const L = layoutDots(c, 358, 'es')
  assert.deepEqual(L.words.map((w) => [w.s, w.i]), [[0, 0], [1, 1]])
  assert.deepEqual(L.tones, [0, 1])
})

// ── The grid of numbers ───────────────────────────────────────────────────────────────────────────────────────────────

const heat: C<'heatmap'> = { type: 'heatmap', title: 'Cuándo gastas', x: ['L', 'M', 'X'], y: ['Mañana', 'Tarde'], values: [[12, null, 10], [20, 18, 60]] }

test('a grid of numbers is one wash of sea, deeper the more it is, with paper between the cells: plain glazes, the most with their drying edge and pool, the highest in the light', async () => {
  const { GridPlot, cellBox } = await load<{ GridPlot: Comp; cellBox: (L: unknown, r: number, c: number) => { x: number; y: number; w: number; h: number } }>('src/chat/plot/Grid.tsx')
  const svg = html(createElement(GridPlot as never, { c: heat, W: 300, label: 'Cuándo gastas: 6 categorías.', seed: 3 }))
  assert.match(svg, /role="img" aria-label="Cuándo gastas: 6 categorías\."/, 'the sentence of the whole grid, as before')
  // Five numbers, five painted cells, each as deep as its number: the opacity of its water, and (the most) of its rim and pool.
  const parts = [...svg.matchAll(/<g class="(pp-cell [^"]+)"><path class="pp-body" d="(M[^"]+)" style="fill-opacity:([\d.]+)(?:;stroke-opacity:([\d.]+))?"><\/path>(?:<path class="pp-pool" d="(M[^"]+)" style="fill-opacity:([\d.]+)"><\/path>)?<\/g>/g)]
  const cells = parts.map((m) => ({ kind: m[1]!, body: m[2]!, water: Number(m[3]), rim: m[4] === undefined ? undefined : Number(m[4]), pool: m[5], glaze: m[6] === undefined ? undefined : Number(m[6]) }))
  assert.deepEqual(cells.map((c) => c.water), [0.24, 0.21, 0.33, 0.3, 0.78], 'in the order of the grid; the highest has the most water, and never all of it: a light body')
  // The values of the grid, in its order: 12, 10, 20, 18 and 60. The deeper, the more water.
  const by = [12, 10, 20, 18, 60]
  for (const [k, c] of cells.entries()) for (const [j, o] of cells.entries()) if (by[k]! > by[j]!) assert.ok(c.water > o.water, `cell ${k} over cell ${j}`)
  // Under the most, a glaze alone: no edge of water round it (a grid of edged tiles is a keyboard) and no pool.
  for (const c of cells.slice(0, 4)) {
    assert.equal(c.kind, 'pp-cell s1 pp-plain')
    assert.ok(c.rim === undefined && c.pool === undefined, 'a plain glaze')
  }
  // The highest: the light, with its drying edge and a small pool off the middle, inside its water.
  const top = cells[4]!
  assert.equal(top.kind, 'pp-cell s2 pp-lit', 'the highest takes the light: one lit spot')
  assert.ok(top.rim! >= 0.3 && top.rim! <= 0.9 && top.glaze! >= 0.04 && top.glaze! <= 0.92)
  const box = (d: string) => {
    const n = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    const xs = n.filter((_, i) => i % 2 === 0)
    const ys = n.filter((_, i) => i % 2 === 1)
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
  }
  const [water, pool] = [box(top.body), box(top.pool!)]
  assert.ok(((pool.x1 - pool.x0) * (pool.y1 - pool.y0)) / ((water.x1 - water.x0) * (water.y1 - water.y0)) < 0.6, 'a small pool, not the whole of the body')
  assert.ok(pool.x0 > water.x0 && pool.x1 < water.x1 && pool.y0 > water.y0 && pool.y1 < water.y1, 'inside its water')
  assert.equal(new Set(cells.map((c) => c.body)).size, cells.length, 'no two cells are shaken alike')
  assert.equal((svg.match(/class="pp-cell-none"/g) ?? []).length, 1, 'the missing one is an empty cell')
  assert.doesNotMatch(svg, /class="cell/, 'no grey squares of ink')
  assert.doesNotMatch(svg, /pp-wash s[02-5]/, 'one wash')
  assert.ok(!/[Aa][\d-]/.test([...svg.matchAll(/ d="([^"]*)"/g)].map((m) => m[1]).join(' ')))
  assert.doesNotMatch(svg, SAFE)
  // A grid of one value has no highest: nothing is lit.
  const flat = html(createElement(GridPlot as never, { c: { ...heat, values: [[5, 5, 5], [5, 5, 5]] }, W: 300, label: 'x', seed: 3 }))
  assert.doesNotMatch(flat, /pp-lit/)
  // Paper between them: each cell is its room less the gap, so two neighbours are `gap` apart, across and down.
  const L = layoutGrid(heat, 300)
  const [a, b, d] = [cellBox(L, 0, 0), cellBox(L, 0, 1), cellBox(L, 1, 0)]
  assert.ok(L.gap >= 2 && L.gap <= 4)
  assert.ok(Math.abs(b.x - (a.x + a.w) - L.gap) < 1e-9 && Math.abs(d.y - (a.y + a.h) - L.gap) < 1e-9)
  assert.equal(cells.length + 1, 6, 'a cell for every place in the grid')
  assert.doesNotMatch(svg, /--k|calc\(/, 'the strengths are plain numbers, nothing the stylesheet has to work out')
})

test('a dab of pigment is one closed blob in Béziers, the same for the same seed, inside its cell and off its middle; it grows with its size', () => {
  const box = (d: string) => {
    const n = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    const [xs, ys] = [n.filter((_, i) => i % 2 === 0), n.filter((_, i) => i % 2 === 1)]
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
  }
  const a = dab(10, 20, 24, 14, 0.6, 5)
  assert.match(a, /^M[\d. -]+(C[\d. -]+){10}Z$/, 'ten curves round, closed; no arc command')
  assert.equal(a, dab(10, 20, 24, 14, 0.6, 5), 'the same seed, the same blob')
  assert.notEqual(a, dab(10, 20, 24, 14, 0.6, 6), 'another seed, another blob')
  const b = box(a)
  assert.ok(b.x0 > 10 && b.x1 < 34 && b.y0 > 20 && b.y1 < 34, 'inside its cell')
  // The middle of its pool is not the middle of its cell, and the pool of a deeper cell is the bigger.
  const [mx, my] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2]
  assert.ok(Math.hypot(mx - 22, my - 27) > 0.2, 'off the middle')
  const area = (size: number) => { const q = box(dab(10, 20, 24, 14, size, 5)); return (q.x1 - q.x0) * (q.y1 - q.y0) }
  assert.ok(area(0.4) < area(0.55) && area(0.55) < area(0.7))
  assert.equal(dab(10, 20, 0, 14, 0.6, 5), '')
  assert.equal(dab(10, 20, 24, 14, 0, 5), '')
  assert.doesNotMatch(a, /NaN|undefined|Infinity/)
})

test('a grid with more cells than paints() allows stays precise, in the same washes and never grey', async () => {
  const { GridPlot } = await load<{ GridPlot: Comp }>('src/chat/plot/Grid.tsx')
  const side = Array.from({ length: 20 }, (_, i) => String(i))
  const big: C<'heatmap'> = { type: 'heatmap', x: side, y: side, values: side.map((_, i) => side.map((__, j) => (i * j) % 17)) }
  const svg = html(createElement(GridPlot as never, { c: big, W: 340, label: 'x', seed: 1 }))
  assert.doesNotMatch(svg, /pp-body/, 'too many to paint')
  const kinds = [...svg.matchAll(/class="(pp-cell [^"]*pp-flat[^"]*)"/g)].map((m) => m[1]!)
  assert.equal(kinds.length, 400 - (svg.match(/pp-cell-none/g) ?? []).length, 'every number has its cell')
  // The deep ones, with no pool to settle in, take their second coat whole (the class `deep`), with their edge; the rest a glaze alone.
  assert.ok(kinds.filter((k) => k === 'pp-cell s1 pp-flat deep').length > 50, 'the deepest are in their second coat')
  assert.ok(kinds.filter((k) => k === 'pp-cell s1 pp-plain pp-flat').length > 50, 'the rest a plain glaze')
  // The highest (16) take the light.
  const highest = big.values.flat().filter((v) => v === 16).length
  assert.equal(kinds.filter((k) => k === 'pp-cell s2 pp-lit pp-flat deep').length, highest)
  assert.doesNotMatch(svg, /style="fill:/)
})

// ── Progress, on its hairline ─────────────────────────────────────────────────────────────────────────────────────────

test('progress is paint on a hairline with a tick where it ends; a finished goal is drawn like the rest, no louder', async () => {
  const { LyingPlot } = await load<{ LyingPlot: Comp }>('src/chat/plot/Lying.tsx')
  const { progress } = await import('../src/components/chat/visual/plot.ts')
  const c: C<'progress'> = { type: 'progress', items: [{ label: 'Fondo de viaje', value: 1450, max: 2000 }, { label: 'Colchón', value: 9120, max: 12000 }, { label: 'Regalo de mamá', value: 60, max: 60 }] }
  const svg = html(createElement(LyingPlot as never, { m: progress(c, 'es'), W: 358, label: 'x', seed: 5 }))
  assert.equal((svg.match(/class="pp-rule"/g) ?? []).length, 3, 'a hairline under each, with its tick at the end')
  assert.doesNotMatch(svg, /class="track"/, 'no grey slab for a track')
  // Each is painted in the same wash with its edge of ink; the finished one has no other class, no other tone.
  assert.equal((svg.match(/<g class="pp-wash s1 pp-shape">/g) ?? []).length, 3)
  assert.equal((svg.match(/class="pp-edge"/g) ?? []).length, 3)
  assert.doesNotMatch(svg, /lamp|class="[^"]*done|class="[^"]*full/)
  assert.match(svg, />60 \/ 60</)
})

test('a highlighted bar stays in its wash at full strength and the rest step back, their numbers still readable', async () => {
  const { LyingPlot } = await load<{ LyingPlot: Comp }>('src/chat/plot/Lying.tsx')
  const { lying } = await import('../src/components/chat/visual/plot.ts')
  const c: C<'bar'> = { type: 'bar', horizontal: true, labels: ['Casa', 'Comida', 'Viajes'], series: [{ name: 'Nov', values: [850, 412, 343] }], highlight: 'Viajes' }
  const svg = html(createElement(LyingPlot as never, { m: lying(c, 'es'), W: 358, label: 'x', seed: 2 }))
  assert.equal((svg.match(/<g class="rest">/g) ?? []).length, 2, 'the others retire')
  assert.equal((svg.match(/class="value back"/g) ?? []).length, 2, 'their numbers go quieter, not out')
  // The highlighted one is said as what she picks is: its figure and its name in ink, and the brush of ink under its name.
  assert.equal((svg.match(/class="value hi"/g) ?? []).length, 1, 'the highlighted one keeps its own, in ink')
  assert.match(svg, />Viajes</)
  assert.equal((svg.match(/class="name hi"/g) ?? []).length, 1)
  assert.equal((svg.match(/class="pp-hi-brush"/g) ?? []).length, 1, 'a brush under its name, and only there')
  assert.equal((svg.match(/<g class="pp-wash s1 pp-shape">/g) ?? []).length, 3, 'all in the same wash')
  assert.doesNotMatch(svg, /lamp/)
  // Without a highlight, nothing is said so.
  const plain = html(createElement(LyingPlot as never, { m: lying({ ...c, highlight: undefined }, 'es'), W: 358, label: 'x', seed: 2 }))
  assert.doesNotMatch(plain, /pp-hi-brush|class="(value|name) hi"/)
})

test('standing bars say the highlighted one the same way: the brush of ink under its name, its name in ink', async () => {
  const { UprightPlot } = await load<{ UprightPlot: Comp }>('src/chat/plot/Upright.tsx')
  const { upright } = await import('../src/components/chat/visual/plot.ts')
  const c: C<'bar'> = { type: 'bar', labels: ['S1', 'S2', 'S3', 'S4'], series: [{ name: 'Gasto', values: [520, 610, 480, 590] }], highlight: 'S2' }
  const svg = html(createElement(UprightPlot as never, { m: upright(c, 'es'), W: 358, locale: 'es', label: 'x', seed: 2 }))
  assert.deepEqual([...svg.matchAll(/<text[^>]*class="hi"[^>]*>([^<]+)</g)].map((m) => m[1]), ['S2'])
  assert.equal((svg.match(/class="pp-hi-brush"/g) ?? []).length, 1)
  assert.equal((svg.match(/<g class="rest"/g) ?? []).length, 3, 'the others step back')
})

// ── The figures ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('a change is told in words, in the card\'s units, with no sign and no badge; how it has been coming is a painted area under a line of ink', async () => {
  const { Kpis } = await load<{ Kpis: Comp }>('src/chat/plot/Kpis.tsx')
  const c: C<'kpi'> = {
    type: 'kpi',
    items: [
      { label: 'Gastado', value: 1843, format: 'currency', currency: 'EUR', delta: -6.2, deltaFormat: 'percent', deltaLabel: 'que en octubre', goodWhen: 'down', trend: [2100, 2040, 1990, 1900, 1843] },
      { label: 'Ahorro', value: 9120, format: 'currency', currency: 'EUR', delta: 220, deltaFormat: 'value', goodWhen: 'down' },
      { label: 'Pasos', value: 8420, format: 'integer', delta: 0 },
      { label: 'Días', value: 1 },
    ],
  }
  const svg = html(createElement(Kpis as never, { c, locale: 'es', seed: 3 })).replace(/ | /g, ' ')
  assert.deepEqual([...svg.matchAll(/<small class="plot-delta (\w+)">([^<]*)<\/small>/g)].map((m) => [m[1], m[2]]), [['good', '6,2 % menos que en octubre'], ['bad', '220 € más'], ['neutral', 'Sin cambios']])
  assert.doesNotMatch(svg, /[+−-]\d|<small[^>]*>\s*[+−-]/, 'no signed numbers: words')
  assert.equal((svg.match(/<small/g) ?? []).length, 3, 'a figure with no change has no words for one')
  // The trend: an area of sea, painted, fading to its base, under a line of ink with a dot at its end; only where there is a trend.
  assert.equal((svg.match(/<svg class="plot spark"/g) ?? []).length, 1)
  assert.match(svg, /<g class="pp-area s1"><path d="M[^"]+" fill="url\(#[^)]+\)"><\/path><path d="M[^"]+" class="pp-pool"><\/path><\/g><path d="M[^"]+" class="line s0"><\/path><circle [^>]*class="fill bare s0"/)
  assert.match(svg, /stop-color="var\(--wash-sea\)" stop-opacity="0.72"/)
  assert.doesNotMatch(svg, SAFE)
  // The figure stays quiet: its value in serif, its words small (the sheet of plot.css), the markup the same as it was.
  assert.match(svg, /<dd>1843 €<\/dd><dt>Gastado<small/)
})

test('the words of a change: more, less, none; in English too; the colour is only whether it is good news', async () => {
  const k = { format: 'currency' as const, currency: 'EUR' }
  assert.equal(deltaWords({ delta: -6.2, deltaFormat: 'percent' }, 'es').replace(/ /g, ' '), '6,2 % menos')
  assert.equal(deltaWords({ ...k, delta: 220 }, 'es').replace(/ /g, ' '), '220 € más')
  assert.equal(deltaWords({ delta: 12.5, deltaFormat: 'percent' }, 'es').replace(/ /g, ' '), '13 % más', 'ten percent or more, no decimals')
  assert.equal(deltaWords({ delta: 0 }, 'es'), 'Sin cambios')
  assert.equal(deltaWords({}, 'es'), '')
  assert.deepEqual([deltaTone({ delta: -1, goodWhen: 'down' }), deltaTone({ delta: -1 }), deltaTone({ delta: 1, goodWhen: 'neutral' })], ['good', 'bad', 'neutral'])
  const before = process.env.FARO_LANG
  process.env.FARO_LANG = 'en'
  try {
    const en = await load<{ deltaWords: typeof deltaWords }>('src/components/chat/visual/data.ts')
    assert.equal(en.deltaWords({ delta: -6.2, deltaFormat: 'percent' }, 'en-GB'), '6.2% less')
    assert.equal(en.deltaWords({ ...k, delta: 220 }, 'en-GB'), '€220 more')
    assert.equal(en.deltaWords({ delta: 0 }, 'en-GB'), 'No change')
  } finally {
    if (before === undefined) delete process.env.FARO_LANG
    else process.env.FARO_LANG = before
  }
})

// ── What is odd still draws ───────────────────────────────────────────────────────────────────────────────────────────

test('odd data draws all the same: no exception, never NaN, undefined or infinity, at any width from 120 to 1000', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const nul = null as unknown as number
  const odd: Chart[] = [
    { type: 'bar', labels: ['a', 'b', 'c'], series: [{ name: 'x', values: [-5, 3, -2] }, ...Array.from({ length: 6 }, (_, j) => ({ name: `s${j}`, values: [1, 2, 3] }))], stacked: true },
    { type: 'bar', labels: ['a', 'b'], series: [{ name: 'x', values: [nul, nul] }, { name: 'y', values: [1, 2] }], horizontal: true },
    { type: 'area', labels: ['a', 'b', 'c'], series: [{ name: 'x', values: [1, nul, 3] }] },
    { type: 'combo', labels: ['a', 'b'], series: [{ name: 'x', values: [1, 2], kind: 'line' }, { name: 'y', values: [2, 1], kind: 'line' }] },
    { type: 'waterfall', steps: [{ label: 'a', value: -3 }, { label: 'b', value: 0, total: true }] },
    { type: 'funnel', stages: [{ label: 'a', value: 0 }, { label: 'b', value: 0 }] },
    { type: 'progress', items: [{ label: 'a', value: -3, max: 10 }, { label: 'b', value: 3, max: 0 }] },
    { type: 'gauge', value: -10, min: 0, max: 100, target: 0, bands: [{ to: 50, tone: 'good' }, { to: 20, tone: 'bad' }] },
    { type: 'gauge', value: 500, min: 0, max: 100, target: 100 },
    { type: 'gauge', value: 5, min: 0, max: 10, label: 'x'.repeat(80) },
    { type: 'kpi', items: [{ label: 'a', value: 'texto' }, { label: 'b', value: 1, trend: [1] }, { label: 'c', value: 1, trend: [3, 3, 3] }, { label: 'd', value: 1, delta: 0.0001, deltaFormat: 'percent' }, { label: 'e', value: 1, trend: [1, nul, 3] }] },
    { type: 'heatmap', x: ['a'], y: ['b'], values: [[nul]] },
    { type: 'heatmap', x: ['a', 'b'], y: ['b'], values: [[-5, -1]] },
    { type: 'heatmap', x: ['a', 'b'], y: ['b', 'c'], values: [[0, 0], [0, 0]] },
    { type: 'bubble', series: [{ name: 'a', points: [{ x: 1, y: 1, size: 0, label: 'cero' }, { x: 1, y: 1, size: 0, label: 'cero otra vez' }, { x: 1, y: 1 }] }] },
    { type: 'bubble', series: [{ name: 'a', points: [{ x: 5, y: 5, size: 5, label: 'x'.repeat(200) }] }] },
    { type: 'radar', axes: ['a', 'b', 'c'], series: [{ name: 'x', values: [nul, 1, 2] }, ...Array.from({ length: 5 }, (_, j) => ({ name: `s${j}`, values: [1, 2, 3] }))] },
    { type: 'donut', slices: Array.from({ length: 8 }, (_, i) => ({ label: `p${i}`, value: i + 1 })) },
  ]
  for (const [k, chart] of odd.entries()) {
    for (const width of [120, 320, 640, 1000]) {
      const out = html(createElement(Plot as never, { chart, locale: 'es', width }))
      assert.doesNotMatch(out, /NaN|undefined|Infinity/, `#${k} ${chart.type} at ${width}`)
      assert.doesNotMatch(out, SAFE, `#${k} ${chart.type} at ${width}`)
    }
  }
})
