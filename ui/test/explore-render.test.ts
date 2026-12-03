import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { HAND } from '../src/art/paint-data.ts'
import { angleHits, bandHits, pointHits, type Anchor, type Hits } from '../src/components/explore/hits.ts'
import type { Exploring, Readout } from '../src/components/explore/state.ts'
import es from '../src/i18n/es/index.ts'
import { html, load } from './support/render.ts'

/*
 * The kit's layers, rendered for real (docs/visual/critica.md §3.3, K2): what a screen reader meets, what the finger
 * may take from the page, and what the light, the veil, the ink and the ficha draw for a given state. Whatever the
 * model wrote (a label, a month, a figure) arrives as a text node, never as markup.
 */

type Props = Record<string, unknown> & { children?: ReactNode }
type Comp = (p: Props) => unknown
const { Explore } = await load<{ Explore: Comp }>('src/explore/Explore.tsx')
const { Light } = await load<{ Light: Comp }>('src/explore/Light.tsx')
const { Ficha } = await load<{ Ficha: Comp }>('src/explore/Ficha.tsx')
const el = (c: Comp, p: Props, ...children: ReactNode[]) => createElement(c as never, p, ...children)

const size = { W: 320, H: 200 }
const plot = { l: 40, t: 10, r: 0, b: 30 }
// Six bands of 46.67 px from x = 40; the data from y = 10 to 170.
const bands6 = bandHits(6, 40, 280 / 6, (i): Anchor => ({ x: 40 + (280 / 6) * (i + 0.5), y: 60 + i * 10, box: { x0: 40 + (280 / 6) * i + 5, y0: 10, x1: 40 + (280 / 6) * (i + 1) - 5, y1: 170 } }))
const said = (s: Exploring): Readout | undefined => {
  const spot = s.lit?.spot ?? s.picked.at(-1)
  return spot && spot.k === 'cat' ? { kicker: `mes ${spot.i}`, value: `${spot.i * 100} €`, rows: [], spoken: `Mes ${spot.i}: ${spot.i * 100} €.` } : undefined
}
const chart = () => createElement('svg', { className: 'plot', width: 320, height: 200, role: 'img', 'aria-label': 'Gasto por mes' }, createElement('rect', { x: 1, y: 2, width: 3, height: 4 }))
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)/

test('a chart is one tab stop: a group that says what it is and how to walk it; the finger keeps the page\'s scroll', () => {
  const out = html(el(Explore, { hits: bands6, size, plot, read: said, kind: 'categorical', where: 'chat', label: 'Gasto por mes' }, chart()))
  assert.match(out, /^<div class="ex" style="width:320px;height:200px">/)
  assert.match(out, new RegExp(`<div class="ex-surface" data-where="chat" style="width:320px;height:200px;touch-action:pan-y" tabindex="0" role="group" aria-roledescription="${es.explorar.grafica}" aria-label="Gasto por mes" aria-describedby="([^"]+)how"`))
  const id = out.match(/aria-describedby="([^"]+)"/)![1]!
  assert.match(out, new RegExp(`<p id="${id}" class="sr">${es.explorar.comoRecorrer}</p>`))
  assert.match(out, /<p class="sr" aria-live="polite"><\/p>/, 'a polite live region, quiet at rest')
  // The chart underneath, as its owner drew it, then the three layers; nothing lit, no ficha.
  assert.ok(out.includes('<svg class="plot" width="320" height="200" role="img" aria-label="Gasto por mes"><rect x="1" y="2" width="3" height="4"></rect></svg>'))
  assert.match(out, /<svg class="ex-light" data-by="mouse" width="320"/)
  assert.doesNotMatch(out, /data-on|ex-veil|ex-ficha|ex-tools/)
  assert.doesNotMatch(out, SAFE)
  // In a deck strip the finger may also turn the slide; with zoom the walk says how to zoom.
  const deck = html(el(Explore, { hits: bands6, size, plot, read: said, kind: 'categorical', where: 'deck', zoom: true }, chart()))
  assert.match(deck, /touch-action:pan-x pan-y/)
  assert.ok(deck.includes(`${es.explorar.comoRecorrer} ${es.explorar.comoAcercar}`))
})

test('one series along time is a slider that stands on its last day and says it, for VoiceOver\'s swipe', () => {
  const xs = [40, 100, 160, 220, 280]
  const days = pointHits(xs, (i): Anchor => ({ x: xs[i]!, y: 80, box: { x0: xs[i]! - 2, y0: 10, x1: xs[i]! + 2, y1: 170 } }))
  const out = html(el(Explore, { hits: days, size, plot, read: said, kind: 'continuous', where: 'page', ficha: 'none', label: 'Neto' }, chart()))
  assert.match(out, /role="slider" aria-label="Neto" aria-describedby="[^"]+" aria-valuemin="0" aria-valuemax="4" aria-valuenow="4" aria-valuetext="Mes 4: 400 €\."/)
  assert.doesNotMatch(out, /aria-roledescription/, 'a slider is already said as one')
  const sparse = pointHits(xs, (i) => days.anchor({ k: 'cat', i }), { skip: (i) => i === 0 || i === xs.length - 1 })
  const withGaps = html(el(Explore, { hits: sparse, size, plot, read: said, kind: 'continuous', where: 'chat' }, chart()))
  assert.match(withGaps, /aria-valuemin="1" aria-valuemax="3" aria-valuenow="3"/)
  // Two series (up and down mean something): a group.
  const two: Hits = { ...days, step: (from, to) => (to === 'up' || to === 'down' ? from && { k: 'cat', i: 0, s: 1 } : days.step(from, to)) }
  assert.match(html(el(Explore, { hits: two, size, plot, read: said, kind: 'continuous', where: 'page' }, chart())), /role="group"/)
})

test('lit: the veil retires the rest of the data (never the axes), the beam stands on the bar\'s top and rises feathered, the hairline marks it', () => {
  const s: Exploring = { lit: { spot: { k: 'cat', i: 2 }, by: 'mouse' }, picked: [] }
  const out = html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical' }))
  // The veil covers only the data area (x 40–320, y 10–170) and has its hole round the column, feathered.
  assert.match(out, /<svg class="ex-veil"/)
  assert.match(out, /<rect class="ex-veil-paper" x="40" y="10" width="280" height="160" mask="url\(#[^)]+\)"><\/rect>/)
  assert.match(out, /<rect x="128.3" y="10" width="56.7" height="160" fill="url\(#[^)]+\)"><\/rect>/, 'the hole: the column ± 10 px of feather')
  // The light: its own svg, on; the beam moved by a transform to the datum (the top of the column: 80, not the axis at
  // 170) and rising from there to the plot's top (70 px), as wide as the column and opening a little as it goes.
  assert.match(out, /<svg class="ex-light" data-on="" data-by="mouse"/)
  const beam = /<g class="ex-beam" style="transform:translate\(156.7px, 80px\)">(.*?)<\/g><\/g><\/svg>/.exec(out)
  assert.ok(beam, 'the beam stands on the datum')
  assert.match(beam![1]!, /<g mask="url\(#[^)]+fb\)"><g mask="url\(#[^)]+fl\)"><path d="M-18.3 0L-32.3 -70L32.3 -70L18.3 0Z" fill="url\(#[^)]+\)" mask="url\(#[^)]+fr\)"><\/path>/, 'a trapezoid from the column\'s width at its top to a wider one at the far edge, masked at both sides and at its foot')
  // Its foot is soft too: nothing at the bar's top, all of it ten pixels up, so the light does not begin along a straight line on the paper above a shorter bar beside it.
  assert.match(out, /<linearGradient id="[^"]+fbg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="-10"><stop offset="0" stop-color="#fff" stop-opacity="0"><\/stop><stop offset="1" stop-color="#fff" stop-opacity="1">/)
  assert.doesNotMatch(out, /<path d="M0 0L-36.3 -160L36.3 -160Z"/, 'no cone through the whole of the column: no V to cut the paint under it in two')
  // Both sides are feathered: a mask per side whose gradient runs from nothing at the edge to all of it inside, across the
  // edge (perpendicular to it) and no more than a quarter of the beam's width.
  const grads = [...out.matchAll(/<linearGradient id="[^"]+(fl|fr)g" gradientUnits="userSpaceOnUse" x1="([\d.-]+)" y1="([\d.-]+)" x2="([\d.-]+)" y2="([\d.-]+)"><stop offset="0" stop-color="#fff" stop-opacity="0"><\/stop><stop offset="1" stop-color="#fff" stop-opacity="1"><\/stop><\/linearGradient>/g)]
  assert.deepEqual(grads.map((g) => g[1]), ['fl', 'fr'], 'one for each side')
  for (const [k, g] of grads.entries()) {
    const [x0, y0, x1, y1] = g.slice(2).map(Number) as [number, number, number, number]
    const side = k === 0 ? -1 : 1
    // The edge it starts on: from (±18.3, 0) to (±32.3, −70); the gradient's own vector must start on it and be perpendicular to it.
    assert.ok(Math.abs(x0 - side * 18.3) < 0.06 && Math.abs(y0) < 0.06, 'starts on the edge')
    const [ex, ey] = [side * (32.3 - 18.3), -70]
    const dot = ((x1 - x0) * ex + (y1 - y0) * ey) / Math.hypot(ex, ey) / Math.hypot(x1 - x0, y1 - y0)
    assert.ok(Math.abs(dot) < 0.03, `perpendicular to the edge (${dot.toFixed(3)})`)
    assert.ok((x1 - x0) * side < 0, 'and pointing in to the beam\'s own axis')
    const width = Math.hypot(x1 - x0, y1 - y0)
    assert.ok(width >= 6 && width <= 36.67 * 0.25 + 0.06, `a feather of ${width.toFixed(1)} px: a quarter of the 36.7 px column`)
  }
  assert.equal((out.match(/<mask id="[^"]+f[lr]" maskUnits="userSpaceOnUse"/g) ?? []).length, 2)
  // Its gradient is the lighthouse's, but as long as the beam itself, so it is nothing where the beam ends.
  assert.match(out, /<radialGradient id="[^"]+b" cx="0" cy="0" r="70" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var\(--wash-light\)" stop-opacity="0.85"><\/stop><stop offset="0.55" stop-color="var\(--wash-light\)" stop-opacity="0.22"><\/stop><stop offset="1" stop-color="var\(--wash-light\)" stop-opacity="0">/)
  assert.match(out, /<g class="ex-pin" style="transform:translate\(156.7px, 0\)"><line class="ex-hair" x1="0" x2="0" y1="80" y2="170"><\/line><\/g>/)
  assert.doesNotMatch(out, /ex-ring/, 'a cursor wears no ring')
  // A line along time: nothing is veiled; the lantern is the datum, with its glow and its dot.
  const line = html(el(Light, { state: s, hits: bands6, size, plot, kind: 'continuous' }))
  assert.doesNotMatch(line, /ex-veil/)
  assert.match(line, /<g class="ex-beam" style="transform:translate\(156.7px, 80px\)">.*<circle r="11" fill="url\(#[^)]+\)"><\/circle><\/g>/)
  // On a line both cones show, each feathered at its sides (they come to a point at the datum, which fades in: the lantern is the datum's own glow).
  assert.equal((line.match(/<mask id="/g) ?? []).length, 4, 'a mask for each side of each cone, and none for a foot: the lantern is the datum')
  assert.doesNotMatch(line, /fbg/)
  assert.match(line, /<path d="M0 0L-36.3 -160L36.3 -160Z" fill="url\(#[^)]+\)" mask="url\(#[^)]+\)">/)
  assert.match(line, /<g mask="url\(#[^)]+kfl\)" opacity="0.6"><path d="M0 0L-23.5 160L23.5 160Z"/, 'the one behind, at .6')
  assert.match(line, /<circle class="ex-dot" cx="0" cy="80" r="3.5"><\/circle>/)
  assert.doesNotMatch(out + line, SAFE)
})

test('over a bar lying down the beam stands on the bar\'s end and runs to the right, as wide as its row, opening no more than the row is wide', () => {
  // Three rows of 20 px from y = 10; the bar of the second ends at x = 120, the plot reaching to 320.
  const rows = bandHits(3, 10, 24, (i): Anchor => ({ x: 60 + i * 30, y: 10 + 24 * i + 12, box: { x0: 40, y0: 10 + 24 * i + 2, x1: 60 + i * 30, y1: 10 + 24 * i + 22 } }))
  const lying = { ...plot, l: 40, t: 10, r: 0, b: 30 }
  const s: Exploring = { lit: { spot: { k: 'cat', i: 1 }, by: 'mouse' }, picked: [] }
  const out = html(el(Light, { state: s, hits: rows, size, plot: lying, kind: 'lying' }))
  const beam = /<g class="ex-beam" style="transform:translate\(([\d.]+)px, ([\d.]+)px\) rotate\(90deg\)">.*?<path d="M(-?[\d.]+) 0L(-?[\d.]+) (-?[\d.]+)L([\d.]+) (-?[\d.]+)L([\d.]+) 0Z"/.exec(out)
  assert.ok(beam, 'rotated a quarter turn: its length runs along the row')
  const [, x, y, a, b, len, b2, , a2] = beam!.map(Number) as number[]
  assert.equal(x, 90, 'on the bar\'s end')
  assert.equal(y, 46, 'at the middle of its row')
  assert.equal(-len!, 320 - 90, 'as far as the plot goes to the right')
  assert.equal(Math.abs(a!), Math.abs(a2!), 'the same on both sides')
  assert.ok(Math.abs(a!) <= 10 + 20 * 0.8 + 1e-6, 'no wider than the row plus four fifths of it each side')
  assert.ok(Math.abs(b!) >= Math.abs(a!) && Math.abs(b2!) >= Math.abs(a2!), 'it opens as it goes')
  // The gradient is as long as the beam, so it is nothing where the plot ends.
  assert.match(out, new RegExp(`<radialGradient id="[^"]+b" cx="0" cy="0" r="${320 - 90}"`))
  assert.equal((out.match(/<mask id="[^"]+f[lr]" maskUnits/g) ?? []).length, 2, 'both sides feathered')
  assert.equal((out.match(/<mask id="[^"]+fb" maskUnits/g) ?? []).length, 1, 'and its foot')
})

test('picked: a brush of ink under the label, in a gradient along it; held with nothing lit, the light stays at .55', () => {
  const s: Exploring = { picked: [{ k: 'cat', i: 1 }, { k: 'cat', i: 4 }] }
  const out = html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical' }))
  assert.equal(out.match(/class="ex-brush"/g)?.length, 2)
  // The brush is a straight stroke: its gradient is in user space (a box of no height would paint nothing).
  assert.equal(out.match(/<linearGradient id="[^"]+p\d" gradientUnits="userSpaceOnUse"/g)?.length, 2)
  assert.match(out, /<rect class="ex-brush" x="[\d.]+" y="187.8" width="[\d.]+" height="2.5" rx="1.25" fill="url\(#[^)]+p0\)"><\/rect>/, 'under the labels, 19 px below the axis')
  assert.match(out, /data-held=""/)
  assert.equal(out.match(/<rect x="[\d.]+" y="10" width="[\d.]+" height="160" fill="url\(#[^)]+h\d\)">/g)?.length, 2, 'two holes in the veil')
})

test('a stretch is its own light: a band in the brush\'s gradient, two hairlines at its edges, and the beam rests', () => {
  const s: Exploring = { lit: { spot: { k: 'cat', i: 1 }, by: 'mouse' }, picked: [], range: { from: 1, to: 3 } }
  const out = html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical' }))
  assert.match(out, /<rect class="ex-band" data-settled="" x="0" y="10" width="1" height="160" fill="url\(#[^)]+s\)" style="transform:translateX\(86.7px\) scaleX\(140\)"><\/rect>/)
  assert.match(out, /<stop offset="0.12" stop-color="var\(--wash-light\)" stop-opacity="0.35"><\/stop><stop offset="0.8" stop-color="var\(--wash-light\)" stop-opacity="0.35">/, 'the brush: 0 / .12 / .80 / 1')
  assert.equal(out.match(/<g class="ex-edges"><line x1="86.7" x2="86.7" y1="10" y2="170"><\/line><line x1="226.7" x2="226.7"/g)?.length, 1)
  assert.doesNotMatch(out, /ex-beam|ex-pin/)
  // While it is being dragged it follows the pointer to the pixel, without settling.
  const drag = html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical', drag: { x0: 200, x1: 95.5 } }))
  assert.match(drag, /<rect class="ex-band" x="0" y="10" width="1" height="160" fill="url\(#[^)]+s\)" style="transform:translateX\(95.5px\) scaleX\(104.5\)">/)
})

test('the keys\' ring of --lamp, 3 px off the datum, only with the keys; a ring\'s slice is lit from its centre, on the slice and not the hole, without an arc', () => {
  const s: Exploring = { lit: { spot: { k: 'cat', i: 0 }, by: 'key' }, picked: [] }
  assert.match(html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical', focus: true })), /<rect class="ex-ring" x="42" y="7" width="42.7" height="166" rx="6"><\/rect>/)
  assert.doesNotMatch(html(el(Light, { state: s, hits: bands6, size, plot, kind: 'categorical', focus: false })), /ex-ring/)
  const T = Math.PI * 2
  const ring = angleHits([{ from: 0, to: T / 4 }, { from: T / 4, to: T }], 100, 100, 50, 90)
  const lit = html(el(Light, { state: { lit: { spot: { k: 'part', i: 0 }, by: 'key' }, picked: [{ k: 'part', i: 1 }] }, hits: ring, size: { W: 200, H: 200 }, plot: { l: 0, t: 0, r: 0, b: 0 }, kind: 'radial', focus: true }))
  assert.match(lit, /class="ex-brush ex-brush-arc"/)
  assert.match(lit, /class="ex-ring"/)
  for (const d of lit.match(/ d="[^"]+"/g)!) assert.match(d, /^ d="[MLQCZ0-9 .,-]+"$/, 'no arc command anywhere')
  // The light falls on the slice, not on the hole: from just past the ring's inner edge (50, and 2.5 for its painted
  // rim, which trembles about it) out past the outer one (90 + 16), brightest where it begins (.85 at 52.5/106, .22
  // further out, nothing at 106).
  const beam = lit.match(/<g class="ex-beam" style="transform:translate\(100px, 100px\)"><path d="([^"]+)"/)![1]!
  assert.match(beam, /^M0 -106L/)
  // How close each straight step comes to the centre: the inner edge follows the hole in steps of 6° (a chord that
  // close to the circle stays within 0.07 px of it), never across it.
  const nearest = (d: string, cx = 0, cy = 0) => {
    const p = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    let near = Infinity
    for (let i = 0; i + 3 < p.length; i += 2) {
      const [ax, ay, bx, by] = [p[i]! - cx, p[i + 1]! - cy, p[i + 2]! - cx, p[i + 3]! - cy]
      const t = Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2 || 1)))
      near = Math.min(near, Math.hypot(ax + t * (bx - ax), ay + t * (by - ay)))
    }
    return near
  }
  // The painted rim (art/paint-data.ts) moves up to 1.4 × the hand's tremor either way, with its 0.9 px edge of water.
  const rim = 50 + HAND.chart.amount * 1.4 + 0.45
  assert.ok(nearest(beam) > rim, `the light reaches ${nearest(beam).toFixed(1)} px from the centre, into the painted rim of the hole (${rim.toFixed(1)})`)
  // The keys' ring goes round the slice the same way, 3 px off it on both sides.
  const keys = lit.match(/<path class="ex-ring" d="([^"]+)"/)![1]!
  assert.ok(nearest(keys, 100, 100) > 46.8, `the keys' ring cuts ${nearest(keys, 100, 100).toFixed(1)} px from the centre, into the hole`)
  assert.match(lit, /<radialGradient id="[^"]+b" cx="0" cy="0" r="106" gradientUnits="userSpaceOnUse"><stop offset="0.495" stop-color="var\(--wash-light\)" stop-opacity="0.85"><\/stop><stop offset="0.773" stop-color="var\(--wash-light\)" stop-opacity="0.22"><\/stop><stop offset="1" /)
  // A pie has no hole: its light starts at the centre.
  const pie = angleHits([{ from: 0, to: T / 4 }, { from: T / 4, to: T }], 100, 100, 0, 90)
  const pieLit = html(el(Light, { state: { lit: { spot: { k: 'part', i: 0 }, by: 'mouse' }, picked: [] }, hits: pie, size: { W: 200, H: 200 }, plot: { l: 0, t: 0, r: 0, b: 0 }, kind: 'radial' }))
  assert.match(pieLit, /<g class="ex-beam" style="transform:translate\(100px, 100px\)"><path d="M0 0L0 -106L/)
  assert.match(pieLit, /<stop offset="0" stop-color="var\(--wash-light\)" stop-opacity="0.85"><\/stop><stop offset="0.55" /)
})

test('the ficha: a slip of paper whose every word is text, never markup, whatever the model wrote', async () => {
  const words: Readout = { kicker: '<img src=x onerror=alert(1)>', value: '1.240 €', rows: [{ tone: 1, name: '</span><script>x()</script>', value: '12' }, { tone: 9, name: 'Total', value: '30', strong: true }], delta: { text: '−21 %', tone: 'soft' }, note: 'Hito: rebajas', spoken: '' }
  const anchor: Anchor = { x: 50, y: 50, box: { x0: 40, y0: 10, x1: 60, y1: 170 } }
  const out = html(el(Ficha, { readout: words, mode: 'float', anchor, size, plot }))
  assert.match(out, /^<div class="ex-ficha" aria-hidden="true"><span class="ex-kicker">&lt;img src=x onerror=alert\(1\)&gt;<\/span><span class="ex-value">1.240 €<\/span><span class="ex-delta">−21 %<\/span>/)
  assert.ok(out.includes('<span class="ex-name">&lt;/span&gt;&lt;script&gt;x()&lt;/script&gt;</span>'))
  assert.match(out, /<span class="ex-row ex-strong"><svg class="ex-sw ex-tone-3"/, 'a tone past the six wraps round')
  assert.match(out, /<span class="ex-note">Hito: rebajas<\/span><\/div>$/)
  assert.doesNotMatch(out, SAFE)
  assert.equal(html(el(Ficha, { readout: undefined, mode: 'float', anchor, size, plot })), '', 'nothing to say, no slip')
  // In a ring's middle: the slice instead of the total, as wide as the hole lets it.
  const centre = html(el(Ficha, { readout: words, mode: 'center', anchor: { ...anchor, arc: { cx: 100, cy: 100, r0: 50, r1: 90, from: 0, to: 1 } }, size, plot }))
  assert.match(centre, /^<div class="ex-ficha ex-ficha-center" style="width:85px;--hole:100px" aria-hidden="true"><span class="ex-kicker">/)
  // The hole says how big the letters are: in a small ring (a board's, 72 px) the slip still fits inside it.
  const small = html(el(Ficha, { readout: words, mode: 'center', anchor: { ...anchor, arc: { cx: 60, cy: 60, r0: 36, r1: 58, from: 0, to: 1 } }, size, plot }))
  assert.match(small, /style="width:61px;--hole:72px"/)
  const pie = html(el(Ficha, { readout: words, mode: 'center', anchor: { ...anchor, arc: { cx: 60, cy: 60, r0: 0, r1: 58, from: 0, to: 1 } }, size, plot }))
  assert.match(pie, /style="width:61px;--hole:72px"/, 'a pie: the hole a ring of its size would have')
  const css = (await import('node:fs')).readFileSync(new URL('../src/styles/explore.css', import.meta.url), 'utf8')
  assert.match(css, /\.ex-ficha-center \.ex-value \{[^}]*font-size: min\([^)]*var\(--hole\)/, 'the figure grows with the hole')
})

test('the kit never keeps anything: no storage and no network in any of its files', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  for (const dir of ['../src/components/explore/', '../src/explore/']) {
    for (const name of readdirSync(new URL(dir, import.meta.url))) {
      const src = readFileSync(new URL(dir + name, import.meta.url), 'utf8')
      assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket/, `${dir}${name}`)
    }
  }
})
