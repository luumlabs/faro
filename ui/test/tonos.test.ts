import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { uprightHits } from '../src/components/chat/visual/chart-hits.ts'
import { layoutUpright } from '../src/components/chat/visual/layout.ts'
import { lying, upright } from '../src/components/chat/visual/plot.ts'
import { readout } from '../src/components/chat/visual/readout.ts'
import { comboBar, FALL, hatched, hue, LINE_ORDER, lap, lineTone, ONE, SHAPE_ORDER, seriesStyles, seriesTones, shapeTone } from '../src/components/chat/visual/tones.ts'
import type { Chart } from '../src/components/chat/visual/types.ts'
import type { Spot } from '../src/components/explore/hits.ts'
import { html, load } from './support/render.ts'

/*
 * Which tone every series of a classic chart is drawn in (components/chat/visual/tones.ts): shapes are washes, so the
 * pigments come first and the ink after them, diluted; a line is ink, so the ink comes first. One function decides it,
 * and the picture, the legend and the ficha all say the same. Invented figures only.
 */

type C<T extends Chart['type']> = Extract<Chart, { type: T }>
type Comp = (p: Record<string, unknown>) => unknown
const labels = ['a', 'b', 'c']
const named = (n: number) => Array.from({ length: n }, (_, j) => ({ name: `s${j}`, values: labels.map((__, i) => 10 + i + j) }))
const bar = (n: number, extra: object = {}): C<'bar'> => ({ type: 'bar', labels, series: named(n), ...extra })
const cat = (i: number, s?: number): Spot => (s === undefined ? { k: 'cat', i } : { k: 'cat', i, s })

test('a shape is a wash: sea, light, rose, sand, then the ink, then the faint ink, and a seventh starts over, hatched; a line is ink first', () => {
  assert.deepEqual([...SHAPE_ORDER], [1, 2, 3, 4, 0, 5])
  assert.deepEqual([...LINE_ORDER], [0, 1, 2, 3, 4, 5])
  // The colours come round again, but never as they were: the tone carries the lap it is on (6 for the second), which the class ignores and the drawing reads as a hatch.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(shapeTone), [1, 2, 3, 4, 0, 5, 7, 8])
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(lineTone), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual([1, 2, 3, 4, 0, 5, 7, 8].map(hue), [1, 2, 3, 4, 0, 5, 1, 2], 'the colour of every tone is one of the six')
  assert.deepEqual([0, 5, 6, 7, 11, 12].map(lap), [0, 0, 1, 1, 1, 2])
  assert.deepEqual([0, 1, 4, 5, 6, 7, 10].map((n) => hatched(n)), [false, false, false, false, true, true, true], 'only a repeat wears the pen hatch')
  assert.deepEqual([FALL.up, FALL.down, FALL.total, ONE], [1, 3, 0, 1], 'a waterfall: up in sea, down in rose, a total in ink; a single measure in sea')
})

test('every kind of chart asks the same function: shapes take the washes in order, lines and plain dots the ink first', () => {
  const sets = (n: number): { name: string; values: number[] }[] => named(n)
  // Shapes: grouped or stacked bars, an area (stacked or not), a web, bubbles, the parts of a ring.
  for (const c of [bar(6), bar(6, { stacked: true }), { type: 'area', labels, series: sets(6) }, { type: 'area', stacked: true, labels, series: sets(6) }, { type: 'radar', axes: labels, series: sets(6) }] as Chart[]) assert.deepEqual(seriesTones(c), [1, 2, 3, 4, 0, 5], c.type)
  const points = Array.from({ length: 3 }, (_, j) => ({ name: `s${j}`, points: [{ x: 1, y: 2 }] }))
  assert.deepEqual(seriesTones({ type: 'bubble', series: points }), [1, 2, 3], 'bubbles are washes')
  assert.deepEqual(seriesTones({ type: 'scatter', series: points }), [0, 1, 2], 'plain dots are ink, then the pigments')
  assert.deepEqual(seriesTones({ type: 'line', labels, series: sets(3) }), [0, 1, 2], 'a line is ink')
  // The parts of a ring: only those that are drawn (a finite value over zero) take a tone, in order.
  assert.deepEqual(seriesTones({ type: 'donut', slices: [{ label: 'a', value: 5 }, { label: 'b', value: 0 }, { label: 'c', value: -1 }, { label: 'd', value: 2 }, { label: 'e', value: Number.NaN }, { label: 'f', value: 1 }] }), [1, 2, 3])
  // One measure, one wash: a histogram, a funnel, progress and a grid of numbers are all sea. A waterfall says three things (FALL).
  for (const c of [{ type: 'histogram', bins: [] }, { type: 'funnel', stages: [] }, { type: 'progress', items: [] }, { type: 'heatmap', x: [], y: [], values: [] }] as Chart[]) assert.deepEqual(seriesTones(c), [ONE], c.type)
  assert.deepEqual(seriesTones({ type: 'waterfall', steps: [] }), [])
  assert.deepEqual(seriesTones({ type: 'kpi', items: [] }), [])
  // What is not a series is no series: a broken one takes no tone, so the next keeps its place.
  const broken = { type: 'bar', labels, series: [named(1)[0], null, { name: 'x' }, named(2)[1]] } as unknown as Chart
  assert.deepEqual(seriesTones(broken), [1, 2])
  // The shape of every style says which is which.
  assert.deepEqual(seriesStyles(bar(2)).map((s) => s.shape), [true, true])
  assert.deepEqual(seriesStyles({ type: 'line', labels, series: named(2) }).map((s) => s.shape), [false, false])
})

test('in a combo the bars take the shapes\' order and the lines the ink first, and a line never has the tone of a bar', () => {
  const combo = (kinds: ('bar' | 'line' | undefined)[]): C<'combo'> => ({ type: 'combo', labels, series: kinds.map((kind, j) => ({ name: `s${j}`, values: [1, 2, 3], ...(kind ? { kind } : {}) })) })
  assert.deepEqual(seriesTones(combo(['bar', 'line'])), [1, 0], 'sea bars with an ink line')
  assert.deepEqual(seriesTones(combo(['bar', 'bar', 'line', 'line'])), [1, 2, 0, 3], 'the second line skips the sea and the light the bars have')
  assert.deepEqual(seriesTones(combo(['line', 'bar', 'line'])), [0, 1, 2], 'a line before the bars is ink all the same; the next skips the bar\'s sea')
  assert.deepEqual(seriesTones(combo([undefined, undefined, undefined])), [1, 0, 2], 'unsaid: the first is bars, the rest are lines')
  assert.deepEqual(seriesStyles(combo(['bar', 'line'])).map((s) => s.shape), [true, false])
  assert.equal(comboBar({ kind: 'line' }, 0), false)
  assert.equal(comboBar({}, 0), true)
  assert.equal(comboBar({}, 1), false)
  // Five bars take sea, light, rose, sand and ink: the one line left has the faint ink; with six, no tone is free and it is ink.
  assert.deepEqual(seriesTones(combo(['bar', 'bar', 'bar', 'bar', 'bar', 'line'])), [1, 2, 3, 4, 0, 5])
  assert.deepEqual(seriesTones(combo(['bar', 'bar', 'bar', 'bar', 'bar', 'bar', 'line'])), [1, 2, 3, 4, 0, 5, 0])
  // The bars and lines the plot draws carry exactly these.
  const m = upright(combo(['bar', 'bar', 'line', 'line']), 'es')
  assert.deepEqual(m.rects.map((r) => [r.series, r.tone]).filter((_, k) => k % 3 === 0), [[0, 1], [1, 2]])
  assert.deepEqual(m.lines.map((l) => [l.series, l.tone]), [[2, 0], [3, 3]])
})

test('the plot says every series with the tone the function gives it, apart from the series it is', () => {
  const stacked = upright(bar(5, { stacked: true }), 'es')
  assert.deepEqual([...new Set(stacked.rects.map((r) => `${r.series}:${r.tone}`))].sort(), ['0:1', '1:2', '2:3', '3:4', '4:0'])
  const grouped = upright(bar(2), 'es')
  assert.deepEqual(grouped.rects.map((r) => [r.series, r.tone]), [[0, 1], [0, 1], [0, 1], [1, 2], [1, 2], [1, 2]])
  const area = upright({ type: 'area', stacked: true, labels, series: named(2) }, 'es')
  assert.deepEqual(area.layers.map((l) => [l.series, l.tone]), [[0, 1], [1, 2]])
  assert.deepEqual(upright({ type: 'area', labels, series: named(2) }, 'es').lines.map((l) => [l.series, l.tone, l.fill]), [[0, 1, true], [1, 2, true]], 'the line of an area is the edge of a wash: its tone is the wash\'s')
  assert.deepEqual(upright({ type: 'line', labels, series: named(2) }, 'es').lines.map((l) => [l.series, l.tone, l.fill]), [[0, 0, false], [1, 1, false]])
  const wide = lying(bar(3, { horizontal: true, stacked: true }), 'es')
  assert.deepEqual(wide.rows[0]!.bars[0]!.segs.map((x) => [x.series, x.tone]), [[0, 1], [1, 2], [2, 3]])
})

test('the ficha\'s rows, the legend\'s drops and the painted bars are one tone for one series; the keys and the solo count series, not tones', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const chart: C<'bar'> = { ...bar(3), title: 'Tres', series: named(3) }
  const out = html(createElement(Plot as never, { chart, locale: 'es', width: 640 }))
  const drops = [...out.matchAll(/<svg class="pl-drop (s\d)/g)].map((m) => m[1])
  assert.deepEqual(drops, ['s1', 's2', 's3'], 'the legend, in the order of the series')
  assert.deepEqual([...new Set([...out.matchAll(/class="pp-wash (s\d)/g)].map((m) => m[1]))], drops, 'the bars are painted in those tones')
  // Its ficha, for one category: a row per series, in the same tones.
  const r = readout(chart, { lit: { spot: cat(1), by: 'mouse' }, picked: [] }, 'es')!
  assert.deepEqual(r.rows.map((x) => x.tone), [1, 2, 3])
  // With the keys on the third series (↓ ↓ ↓), that row is the strong one: the third series is series 2, painted in tone 3.
  const k = readout(chart, { lit: { spot: cat(1, 2), by: 'key' }, picked: [] }, 'es')!
  assert.deepEqual(k.rows.map((x) => !!x.strong), [false, false, true])
  assert.equal(k.rows[2]!.tone, 3)
  // A series left alone from the legend reads alone, in its own tone.
  const solo = readout(chart, { lit: { spot: cat(1), by: 'mouse' }, picked: [] }, 'es', { solo: 2 })!
  assert.equal(solo.value.replace(/ | /g, ' '), '13')
  // The light stands on that series alone: the bar it lands on is series 2's, whatever tone it has.
  const m = upright(chart, 'es')
  const L = layoutUpright(m, 640, 'es')
  const frame = uprightHits(m, L, 640, 3, 2)!
  const at = frame.hits.anchor(cat(1, 2))
  const bar2 = m.rects.find((q) => q.i === 1 && q.series === 2)!
  assert.ok(Math.abs(at.y - Math.min(L.y(bar2.from), L.y(bar2.to))) < 1e-6, 'on series 2\'s own bar')
  assert.equal(uprightHits(m, L, 640, 3, 7)!.hits.step({ k: 'cat', i: 0 }, 'next')?.k, undefined, 'a series that is not there has nothing to land on')
})

test('the ink as a shape is told from the ink of a line: the legend\'s drop is the ink diluted only for a shape', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const five = html(createElement(Plot as never, { chart: bar(5, { title: 'Cinco' }), locale: 'es', width: 640 }))
  assert.match(five, /<svg class="pl-drop s0 pl-shape"/, 'the fifth bar series: diluted ink')
  const line = html(createElement(Plot as never, { chart: { type: 'line', title: 'Dos', labels, series: named(2) }, locale: 'es', width: 640 }))
  assert.match(line, /<svg class="pl-drop s0"/, 'the first line: ink')
  assert.doesNotMatch(line, /pl-shape/)
  const combo = html(createElement(Plot as never, { chart: { type: 'combo', title: 'Uno y uno', labels, series: [{ name: 'a', kind: 'bar', values: [1, 2, 3] }, { name: 'b', kind: 'line', values: [3, 2, 1] }] }, locale: 'es', width: 640 }))
  assert.deepEqual([...combo.matchAll(/<svg class="pl-drop (s\d)( pl-shape)?"/g)].map((m) => [m[1], !!m[2]]), [['s1', true], ['s0', false]], 'sea bars, an ink line')
  // The ficha's rows say it as the legend does: the fifth bar's drop is the ink diluted, the first line's is ink.
  const { Ficha } = await load<{ Ficha: Comp }>('src/explore/Ficha.tsx')
  const slip = (chart: Chart) => {
    const r = readout(chart, { lit: { spot: cat(1), by: 'mouse' }, picked: [] }, 'es')!
    const out = html(createElement(Ficha as never, { readout: r, mode: 'float', anchor: { x: 10, y: 10, box: { x0: 0, y0: 0, x1: 20, y1: 100 } }, size: { W: 300, H: 200 }, plot: { l: 40, t: 10, r: 0, b: 30 } }))
    return [...out.matchAll(/<svg class="ex-sw (ex-tone-\d)( ex-shape)?"/g)].map((m) => [m[1], !!m[2]])
  }
  assert.deepEqual(slip(bar(5, { title: 'Cinco' })).at(-1), ['ex-tone-0', true], 'the fifth bar series: diluted ink')
  assert.deepEqual(slip({ type: 'line', title: 'Dos', labels, series: named(2) })[0], ['ex-tone-0', false], 'the first line: ink')
})

test('past the sixth the colours come round under the pen hatch, in the bars, the slices, the split bar and the legend\'s drop, and the first six wear none', async () => {
  const { Plot } = await load<{ Plot: Comp }>('src/chat/Chart.tsx')
  const seven = html(createElement(Plot as never, { chart: bar(7, { title: 'Siete', stacked: true }), locale: 'es', width: 640 }))
  // Stacked: three categories of seven series. The seventh is sea again (the first one's colour) over its pen hatch.
  assert.deepEqual([...seven.matchAll(/class="pp-wash (s\d) pp-shape"/g)].map((m) => m[1]).slice(-3), ['s1', 's1', 's1'], 'the seventh is the colour of the first')
  assert.equal((seven.match(/class="pp-hatch"/g) ?? []).length, 6, 'a hatch over each seventh bar and each sand one (the fourth series)')
  assert.equal((seven.match(/<pattern /g) ?? []).length, 1, 'defined once')
  const drops = [...seven.matchAll(/<svg class="pl-drop (s\d)( pl-shape)?"[^>]*>(.*?)<\/svg>/g)]
  assert.equal(drops.length, 7)
  assert.deepEqual(drops.map((d) => /class="pl-pen"/.test(d[3]!)), [false, false, false, false, false, false, true], 'only the seventh drop is hatched')
  assert.equal(drops[6]![1], 's1')
  assert.doesNotMatch(html(createElement(Plot as never, { chart: bar(6, { title: 'Seis', stacked: true }), locale: 'es', width: 640 })), /pl-pen/, 'six colours need none')
  // Lying down, the same: the seventh part of each row is sea again under the hatch.
  const wide = html(createElement(Plot as never, { chart: bar(7, { title: 'Siete', stacked: true, horizontal: true }), locale: 'es', width: 640 }))
  assert.equal((wide.match(/class="pp-hatch"/g) ?? []).length, 3, 'one for each row\'s seventh part')
  assert.equal((wide.match(/<pattern /g) ?? []).length, 1)
  // Seven parts of a whole: the split bar and its legend; the ring too, with its hatch moving with the slice.
  const parts = Array.from({ length: 7 }, (_, i) => ({ label: `p${i}`, value: 10 + i }))
  const split = html(createElement(Plot as never, { chart: { type: 'donut', title: 'Partes', slices: parts }, locale: 'es', width: 358 }))
  assert.deepEqual([...split.matchAll(/class="pp-wash (s\d) pp-shape"/g)].map((m) => m[1]), ['s1', 's2', 's3', 's4', 's0', 's5', 's1'])
  assert.equal((split.match(/class="pp-hatch"/g) ?? []).length, 1, 'over the seventh')
  assert.equal((split.match(/class="pl-pen"/g) ?? []).length, 1)
  const ring = html(createElement(Plot as never, { chart: { type: 'pie', title: 'Seis', slices: parts.slice(0, 5) }, locale: 'es', width: 358 }))
  assert.doesNotMatch(ring, /pp-hatch|pl-pen/)
  // The ficha's rows say it too: the seventh series' swatch is sea again, under the same hatch; the first six wear none.
  const { Ficha } = await load<{ Ficha: Comp }>('src/explore/Ficha.tsx')
  const rows = [1, 4, 0, 7].map((t, i) => ({ tone: t, name: `s${i}`, value: String(i) }))
  const slip = html(createElement(Ficha as never, { readout: { kicker: 'a', value: '1', rows, spoken: '' }, mode: 'float', anchor: { x: 10, y: 10, box: { x0: 0, y0: 0, x1: 20, y1: 100 } }, size: { W: 300, H: 200 }, plot: { l: 40, t: 10, r: 0, b: 30 } }))
  assert.deepEqual([...slip.matchAll(/<svg class="ex-sw (ex-tone-\d)"[^>]*>(.*?)<\/svg>/g)].map((m) => [m[1], /ex-sw-pen/.test(m[2]!)]), [['ex-tone-1', false], ['ex-tone-4', false], ['ex-tone-0', false], ['ex-tone-1', true]])
  // The hatch goes where the slice goes when it comes in.
  const fresh = await load<{ PartsSvg: Comp }>('src/chat/plot/Parts.tsx')
  const eight = html(createElement(fresh.PartsSvg as never, { c: { type: 'donut', slices: Array.from({ length: 4 }, (_, i) => ({ label: `p${i}`, value: i + 1 })) }, W: 300, locale: 'es', label: 'x', fresh: true }))
  assert.match(eight, /<g class="pp-part" style="--i:1"><g class="pp-wash s2 pp-shape">/)
})
