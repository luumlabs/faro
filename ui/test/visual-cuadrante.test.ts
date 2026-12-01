import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { quadrantHits } from '../src/components/chat/visual/chart-hits.ts'
import { textWidth } from '../src/components/chat/visual/geometry.ts'
import { layoutQuadrant, QUAD, type QuadrantLayout, type QuadrantName } from '../src/components/chat/visual/quadrant.ts'
import type { QuadrantChart, QuadrantPoint } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'

/*
 * The quadrant (components/chat/visual/quadrant.ts, chat/plot/Quadrant.tsx), by what is seen of it:
 *   - two axes of ink that cross at the middle, each ending in an arrow and the name of its measure; four fields of wash that
 *     meet at them, with their names in their corners; no frame, no caption under it;
 *   - a wash means a tone she gave and nothing else: a point is a dot of ink (a hollow ring of ink round it when it has a
 *     size), or, with a tone, a blot of wash at full pigment with the pen's rim round it; the dot of ink is at its exact place;
 *   - every name stands beside its point, inside its own field, and touches nothing: the axes are walls (a name goes to the
 *     other side of its dot, in two lines, or off on a short line of ink, before it crosses one), and none is ever written
 *     over the crossing; two lines before a cut, a taller sheet when the names need it, and left out only when there is no
 *     place at all.
 */

const P = (label: string, x: number, y: number, more: Partial<QuadrantPoint> = {}): QuadrantPoint => ({ label, x, y, ...more })

/** Sixteen things to do, as the lead saw them overlap: close points, long names, tones and sizes. */
const MANY: QuadrantChart = {
  type: 'quadrant',
  xLabel: 'Esfuerzo',
  yLabel: 'Importa',
  quadrants: ['Hazlo ya', 'Planéalo', 'Si sobra tiempo', 'Déjalo'],
  points: [
    P('Renovar el pasaporte', 20, 90, { tone: 'warning', size: 8, detail: 'Caduca en marzo' }),
    P('Renovar el DNI', 24, 84, { size: 6 }),
    P('Seguro del coche', 70, 80, { size: 10 }),
    P('Reservar el vuelo a Tenerife', 55, 95, { tone: 'good', size: 14 }),
    P('Pedir cita al dentista', 14, 70),
    P('Regalo para Lucía', 40, 60, { tone: 'good', size: 5 }),
    P('Revisar las suscripciones', 35, 48),
    P('Llamar a la abuela', 10, 56, { tone: 'good' }),
    P('Cambiar los neumáticos', 62, 42, { size: 9 }),
    P('Comprar plantas', 48, 28),
    P('Ordenar las fotos', 30, 25),
    P('Limpiar el correo', 22, 12, { tone: 'bad' }),
    P('Ordenar el trastero', 78, 12, { size: 7 }),
    P('Cambiar de banco', 85, 30, { size: 12 }),
    P('Aprender a bucear', 90, 68, { tone: 'accent', size: 6 }),
    P('Pintar el salón', 88, 52, { size: 11 }),
  ],
}
const FEW: QuadrantChart = { ...MANY, points: [P('Pasaporte', 20, 90, { tone: 'warning', detail: 'Caduca en marzo' }), P('Seguro del coche', 70, 80), P('Ordenar fotos', 30, 25), P('Cambiar de banco', 85, 30)] }

interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}
const touches = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

/** Where a name's words are, by where the layout wrote them. */
function wordsBox(p: QuadrantLayout['points'][number], wide = 1): Box {
  const w = Math.max(...p.lines.map((l) => textWidth(l, QUAD.label))) * wide
  const x0 = p.anchor === 'start' ? p.lx : p.anchor === 'end' ? p.lx - w : p.lx - w / 2
  return { x0, y0: p.ly - 10, x1: x0 + w, y1: p.ly - 10 + 13 * p.lines.length }
}
function nameBox(n: QuadrantName | undefined, size: number): Box | undefined {
  if (!n) return undefined
  const w = textWidth(n.text, size)
  const x0 = n.anchor === 'start' ? n.x : n.anchor === 'end' ? n.x - w : n.x - w / 2
  return { x0, y0: n.y - 10, x1: x0 + w, y1: n.y + 3 }
}
/** How far a box is from a point (0 inside it). */
const apart = (b: Box, x: number, y: number) => Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1))

/** Everything that must hold of a laid-out quadrant, whatever it is. */
function holds(L: QuadrantLayout, what: string) {
  const { W, H, f, mx, my } = L
  const [x0, x1, y0, y1] = [f.l, W - f.r, f.t, H - f.b]
  const placed = L.points.filter((p) => p.lines.length)
  const reserved = [...L.fields.map((q) => nameBox(q.name, QUAD.field)), nameBox(L.axes.x.name, QUAD.axis)].filter((b): b is Box => !!b)
  for (const p of L.points) assert.ok(p.px >= x0 && p.px <= x1 && p.py >= y0 && p.py <= y1, `${what}: «${p.label}» is off the sheet at ${p.px},${p.py}`)
  placed.forEach((p, k) => {
    const b = wordsBox(p)
    assert.ok(b.x0 >= x0 - 0.5 && b.x1 <= x1 + 0.5 && b.y0 >= y0 - 0.5 && b.y1 <= y1 + 0.5, `${what}: the name of «${p.label}» leaves the sheet (${JSON.stringify(b)})`)
    assert.ok(p.lines.length <= 2, `${what}: «${p.label}» in ${p.lines.length} lines`)
    // Not on any point (its own included), not on another name, not on a field's or an axis'.
    for (const o of L.points) assert.ok(apart(b, o.px, o.py) >= o.r - 0.5, `${what}: the name of «${p.label}» lies on the point «${o.label}»`)
    placed.forEach((o, j) => j > k && assert.ok(!touches(b, wordsBox(o)), `${what}: the names of «${p.label}» and «${o.label}» overlap`))
    for (const r of reserved) assert.ok(!touches(b, r), `${what}: the name of «${p.label}» lies on a name of the sheet`)
    // A line of ink joins a name that stands off: from the edge of its dot to its words.
    if (p.leader) {
      const [a, c, d, e] = p.leader
      assert.ok(Math.abs(Math.hypot(a - p.px, c - p.py) - (p.r + 1.5)) < 0.3, `${what}: the line of «${p.label}» does not start at its dot`)
      // (A medium sans is a hair wider than the sans the geometry counts: the layout reserves that, and the line stops just short of the letters.)
      assert.ok(apart(wordsBox(p, 1.04), d, e) <= 3, `${what}: the line of «${p.label}» does not reach its name`)
    }
    // Never written over the crossing of the axes; and in its own point's field, a hair off the axes, unless the sheet had no room.
    assert.ok(!(b.x0 < mx + 6 && b.x1 > mx - 6 && b.y0 < my + 6 && b.y1 > my - 6), `${what}: the name of «${p.label}» is over the crossing`)
    if (!p.crosses) {
      const [left, top] = [p.xVal < L.midX, p.yVal >= L.midY]
      assert.ok((left ? b.x1 <= mx - 5.5 : b.x0 >= mx + 5.5) && (top ? b.y1 <= my - 5.5 : b.y0 >= my + 5.5), `${what}: the name of «${p.label}» is not inside its own field (${JSON.stringify(b)} against the axes at ${mx},${my})`)
    }
  })
  // The fields tile the plot and meet at the axes, which cross at the same place.
  const [tl, tr, bl, br] = L.fields as [QuadrantLayout['fields'][number], QuadrantLayout['fields'][number], QuadrantLayout['fields'][number], QuadrantLayout['fields'][number]]
  assert.ok(Math.abs(tl.x + tl.w - mx) < 0.01 && Math.abs(tr.x - mx) < 0.01 && Math.abs(tl.y + tl.h - my) < 0.01 && Math.abs(bl.y - my) < 0.01, `${what}: the fields do not meet at the axes`)
  assert.ok(Math.abs(tl.w + tr.w - (x1 - x0)) < 0.01 && Math.abs(tl.h + bl.h - (y1 - y0)) < 0.01 && Math.abs(br.x + br.w - x1) < 0.01 && Math.abs(br.y + br.h - y1) < 0.01, `${what}: the fields do not tile the plot`)
  assert.equal(L.axes.x.y, my)
  assert.equal(L.axes.y.x, mx)
  assert.ok(L.axes.x.x1 > x1 && L.axes.y.y0 < y0, `${what}: each axis ends past its fields, where its arrow and its name are`)
}

// ── The sheet ────────────────────────────────────────────────────────────────────────────────────────────

test('the axes cross at the middle, the four fields meet at them, and the letters are never under 11 px', () => {
  assert.ok(QUAD.label >= 11 && QUAD.field >= 11 && QUAD.axis >= 11)
  for (const W of [280, 350, 592]) {
    const L = layoutQuadrant(FEW, W)
    holds(L, `few at ${W}`)
    assert.deepEqual(L.fields.map((q) => q.tone), [1, 2, 3, 4], 'sea, light, rose and sand, top left first')
    assert.deepEqual(L.fields.map((q) => q.name?.text), ['Hazlo ya', 'Planéalo', 'Si sobra tiempo', 'Déjalo'])
    assert.equal(L.axes.x.name?.text, 'Esfuerzo')
    assert.equal(L.axes.y.name?.text, 'Importa')
  }
  // No names for the measures, no names for the fields: the axes and the fields are still there.
  const bare = layoutQuadrant({ type: 'quadrant', points: FEW.points }, 350)
  assert.equal(bare.axes.x.name, undefined)
  assert.equal(bare.axes.y.name, undefined)
  assert.deepEqual(bare.fields.map((q) => q.name), [undefined, undefined, undefined, undefined])
  holds(bare, 'bare')
})

test('a wash means a tone: a point is a dot of ink, a ring of ink with a size, or a blot of wash only when she gave it a tone', () => {
  const L = layoutQuadrant({ type: 'quadrant', points: [P('Sola', 10, 10), P('Con tono', 20, 20, { tone: 'bad' }), P('Pequeña', 70, 70, { size: 1 }), P('Grande', 80, 30, { size: 16 }), P('Buena', 30, 80, { tone: 'good', size: 4 })] }, 390)
  const by = Object.fromEntries(L.points.map((p) => [p.label, p]))
  assert.deepEqual([by['Sola']!.blot, by['Sola']!.ring, by['Sola']!.tone, by['Sola']!.told, by['Sola']!.r], [false, false, 0, false, 3.8])
  // With a size on some, every point with a size is a ring of ink (a size is a thing to compare) and wears no wash, whatever field it is in.
  assert.deepEqual([by['Con tono']!.blot, by['Con tono']!.ring, by['Con tono']!.tone, by['Con tono']!.told], [true, false, 3, true])
  assert.deepEqual([by['Pequeña']!.blot, by['Pequeña']!.ring, by['Pequeña']!.told, by['Pequeña']!.tone], [false, true, false, 0], 'top right: ink, not the light of its field')
  assert.deepEqual([by['Grande']!.blot, by['Grande']!.ring, by['Grande']!.tone], [false, true, 0], 'bottom right: ink, not sand')
  assert.deepEqual([by['Buena']!.blot, by['Buena']!.ring, by['Buena']!.tone], [true, false, 1], 'good: sea, at full pigment')
  assert.ok(by['Grande']!.r > by['Buena']!.r && by['Buena']!.r > by['Pequeña']!.r, 'wider as the size is bigger')
  assert.ok(by['Grande']!.r <= 13 && by['Pequeña']!.r >= 5, 'from 5 to 13 px')
  // Without a size, only the toned are blots, and none is a ring.
  const none = layoutQuadrant({ type: 'quadrant', points: [P('Sola', 10, 10), P('Con tono', 20, 20, { tone: 'warning' })] }, 390)
  assert.deepEqual(none.points.map((p) => [p.blot, p.ring, p.r]), [[false, false, 3.8], [true, false, 6.5]])
})

// ── Names ────────────────────────────────────────────────────────────────────────────────────────────────

test('sixteen things on a phone (390 and 320 px): every name is written whole, beside its point, in its own field, touching nothing', () => {
  for (const W of [320, 350, 390, 430]) {
    const L = layoutQuadrant(MANY, W)
    holds(L, `sixteen at ${W}`)
    for (const p of L.points) {
      assert.ok(p.lines.length > 0, `${W}px: «${p.label}» has no name`)
      assert.equal(p.lines.join(' '), p.label, `${W}px: «${p.label}» is written whole`)
      // «Regalo para Lucía» is a Hazlo ya, and is not written in Planéalo; none straddles an axis: the sheet grows before a name crosses.
      assert.ok(!p.crosses, `${W}px: the name of «${p.label}» crosses an axis`)
    }
  }
  // The one that stood close to the vertical axis keeps its name on its own side of it: not written to the right of its blot, in the next field.
  const [wide, lucia] = [layoutQuadrant(MANY, 390), layoutQuadrant(MANY, 390).points.find((p) => p.label === 'Regalo para Lucía')!]
  assert.ok(lucia.px < wide.mx && lucia.lx < wide.mx, 'a Hazlo ya, written in Hazlo ya')
})

test('a cramped sheet still names every point, and never writes a name over the crossing', () => {
  // Points on the axes of a sheet so narrow that a field has no room for a long word beside its point.
  const slim: QuadrantChart = { type: 'quadrant', points: [P('Una palabra larguísima', 49, 80), P('Otra', 51, 20), P('Medio', 50, 50)] }
  const L = layoutQuadrant(slim, 200)
  holds(L, 'slim')
  assert.ok(L.points.every((p) => p.lines.length > 0), 'all named')
})

test('the sheet is taller when its names need the room, and only then', () => {
  // Four names on a plain sheet: the height it has always had.
  assert.equal(layoutQuadrant(FEW, 350).H, 224)
  // Sixteen well apart, with short names: they have room, and the sheet is a little taller for them only.
  const spread: QuadrantChart = { type: 'quadrant', points: Array.from({ length: 16 }, (_, i) => P(`P${i + 1}`, 8 + (i % 4) * 28, 8 + Math.floor(i / 4) * 28)) }
  const roomy = layoutQuadrant(spread, 350)
  holds(roomy, 'sixteen well apart')
  // Sixteen with long names and neighbours: a good deal taller, and never a page.
  const tight = layoutQuadrant(MANY, 350)
  assert.ok(tight.H > roomy.H + 60, `${tight.H} against ${roomy.H}`)
  assert.ok(tight.H <= 620)
  // And on a wide sheet the same sixteen need less.
  assert.ok(layoutQuadrant(MANY, 592).H < tight.H + 1)
})

test('two points in the same place are both named, apart, and a name that stands off has its line of ink', () => {
  const twin: QuadrantChart = { type: 'quadrant', xLabel: 'x', yLabel: 'y', points: [P('Marta', 50, 50), P('Lucía', 50, 50), P('Leo', 51, 52), P('Ana', 49, 48), P('Pablo', 50, 55)] }
  for (const W of [280, 350, 592]) {
    const L = layoutQuadrant(twin, W)
    holds(L, `twins at ${W}`)
    assert.ok(L.points.every((p) => p.lines.length > 0), `${W}px: all five are named`)
  }
  const crowd = layoutQuadrant(twin, 350)
  assert.ok(crowd.points.some((p) => p.leader), 'five in one place: some stand off, with a line')
})

test('when there is no place for a name it is left out, and only then: the dot, the light and the table still say it', () => {
  // Forty points on a postage stamp: some names must give way, never overlapping (holds) and never silently inventing one.
  const crowd: QuadrantChart = { type: 'quadrant', points: Array.from({ length: 40 }, (_, i) => P(`Punto número ${i + 1}`, 40 + (i % 8) * 2, 40 + Math.floor(i / 8) * 2)) }
  const L = layoutQuadrant(crowd, 200)
  holds(L, 'a crowd on 200 px')
  assert.equal(L.points.length, 40)
  assert.ok(L.points.some((p) => !p.lines.length) && L.points.some((p) => p.lines.length), 'some are left out, some are named')
  for (const p of L.points) if (!p.lines.length) assert.equal(p.labelFit, '')
})

let seed = 20261123
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
const WORDS = ['Faro', 'viajes', 'Revisar', 'plan', 'Guardar', 'el', 'aviso', 'Esperar', 'mañana', 'resumen', 'Leo', 'Marta', 'Lucía', 'pago', 'cuenta', 'Supercalifragilístico', 'Administración', 'Sí', 'No']

test('300 random matrices at every width: every point on the sheet, every name where it touches nothing, the fields tiling it', () => {
  for (let k = 0; k < 300; k++) {
    const n = 1 + Math.floor(rnd() * 24)
    const scale = pick([100, 100, 1, 5000, 1e6])
    const chart: QuadrantChart = {
      type: 'quadrant',
      ...(rnd() < 0.7 ? { xLabel: pick(['Esfuerzo', 'Coste', 'Tiempo que lleva y lo que cuesta']), yLabel: pick(['Importa', 'Impacto']) } : {}),
      ...(rnd() < 0.7 ? { quadrants: ['Hazlo ya', 'Planéalo', 'Si sobra tiempo', 'Déjalo'] as [string, string, string, string] } : {}),
      points: Array.from({ length: n }, () => P(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(WORDS)).join(' '), rnd() * scale, rnd() * scale, { ...(rnd() < 0.3 ? { tone: pick(['good', 'warning', 'bad', 'accent', 'neutral'] as const) } : {}), ...(rnd() < 0.3 ? { size: rnd() * 50 } : {}) })),
    }
    for (const W of [280, 320, 360, 390, 430, 592, 760]) holds(layoutQuadrant(chart, W), `matrix ${k} at ${W} (${n} points)`)
  }
})

test('it can be touched and lit: a point is found within reach, and the keys walk them by x', () => {
  const L = layoutQuadrant(FEW, 390)
  const frame = quadrantHits(L)!
  L.points.forEach((p) => assert.deepEqual(frame.hits.at(p.px, p.py), { k: 'dot', s: 0, i: p.i }))
  assert.equal(frame.hits.at(L.W / 2, L.H / 2 + 80), undefined, 'the middle of nowhere is nobody\'s')
})

// ── What is drawn ────────────────────────────────────────────────────────────────────────────────────────

/** The elements that carry the class `cls` (a whole class: `pq-axis` is not `pq-axis-name`). */
const tags = (svg: string, cls: string) => [...svg.matchAll(/<[a-z]+ class="([^"]*)"[^>]*>/g)].filter((m) => m[1]!.split(/\s+/).includes(cls)).map((m) => m[0])
const count = (svg: string, cls: string) => tags(svg, cls).length
const texts = (svg: string, cls: string) => [...svg.matchAll(new RegExp(`<text class="${cls}"([^>]*)>([^<]*)</text>`, 'g'))].map((m) => ({ attrs: m[1]!, text: m[2]! }))

test('two axes with their arrows and names, four fields, a dot for each point, blots for the toned and the sized: no frame, no box, no filter', async () => {
  const { QuadrantPlot } = await load<{ QuadrantPlot: (p: unknown) => unknown }>('src/chat/plot/Quadrant.tsx')
  for (const [chart, W] of [[MANY, 390], [FEW, 592], [FEW, 280]] as const) {
    const L = layoutQuadrant(chart, W)
    const svg = html(createElement(QuadrantPlot as never, { L, label: 'Una matriz', seed: 5 }))
    assert.match(svg, /role="img" aria-label="Una matriz"/)
    assert.equal(count(svg, 'pq-axis'), 2, 'two axes')
    assert.equal(count(svg, 'pq-head'), 2, 'an arrow at the end of each')
    assert.equal(count(svg, 'pq-field'), 4, 'four fields')
    assert.deepEqual(texts(svg, 'pq-field-name').map((t) => t.text), ['Hazlo ya', 'Planéalo', 'Si sobra tiempo', 'Déjalo'])
    assert.deepEqual(texts(svg, 'pq-axis-name').map((t) => t.text).sort(), ['Esfuerzo', 'Importa'])
    assert.equal(count(svg, 'pq-pin'), L.points.length, 'a dot of ink at the exact place of every value')
    // A wash means a tone she gave: a drop (with its own water edge, no ring of the pen: a ring with the light in it says
    // «now» in a line of time) only for those; a ring of ink for a size without a tone.
    assert.equal(count(svg, 'pq-blot'), L.points.filter((p) => p.blot).length)
    assert.equal(count(svg, 'pq-rim'), 0, 'no ring of the pen round a drop')
    assert.equal(count(svg, 'pq-size'), L.points.filter((p) => p.ring).length, 'a hollow ring of ink for each size she gave without a tone')
    assert.ok(L.points.every((p) => !(p.blot && p.ring)) && L.points.every((p) => !p.blot || p.told), 'a blot is always a tone she gave, never the colour of a field')
    // Each field is laid in glazes from the crossing, and runs out to nothing: no outline of a box, nothing but a gradient and paths.
    assert.equal(count(svg, 'pq-glaze'), 12, 'three glazes in each of the four fields')
    assert.equal((svg.match(/<radialGradient/g) ?? []).length, 4, 'the colour of each field is deepest at the crossing')
    assert.equal(count(svg, 'pq-leader'), L.points.filter((p) => p.leader).length)
    // Every name that was placed is written, in the lines it was given; the ones left out are not.
    const written = texts(svg, 'pq-name').map((t) => t.text)
    assert.deepEqual(written, L.points.flatMap((p) => p.lines))
    for (const forbidden of ['<rect', '<filter', '<image', 'foreignObject', 'rx=']) assert.ok(!svg.includes(forbidden), `no ${forbidden}`)
    assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i, 'no colour of its own')
    // The four fields are the four washes, in their places.
    const fields = tags(svg, 'pq-field')
    assert.deepEqual(fields.map((t) => /\bs([1-4])\b/.exec(t)![1]), ['1', '2', '3', '4'])
    // A blot of a tone she gave is loaded, in the wash that tone means.
    assert.equal(count(svg, 'pq-told'), L.points.filter((p) => p.told).length)
    for (const [k, p] of L.points.filter((q) => q.blot).entries()) assert.match(tags(svg, 'pq-blot')[k]!, new RegExp(`\\bs${p.tone}\\b`), `«${p.label}» wears the wash of its tone`)
  }
})

test('the same matrix is drawn the same for the same seed; the light shows how far the point is from each axis, in the same ink', async () => {
  const { QuadrantPlot, QuadrantLight } = await load<{ QuadrantPlot: (p: unknown) => unknown; QuadrantLight: (p: unknown) => unknown }>('src/chat/plot/Quadrant.tsx')
  const L = layoutQuadrant(FEW, 390)
  const [a, b, c] = [3, 3, 4].map((seed) => html(createElement(QuadrantPlot as never, { L, label: 'x', seed })))
  assert.equal(a, b)
  assert.notEqual(a, c)
  const p = L.points[1]!
  const light = html(createElement(QuadrantLight as never, { L, seen: { lit: { spot: { k: 'dot', s: 0, i: 1 }, by: 'mouse' }, picked: [] }, seed: 3 }))
  const guides = [...light.matchAll(/<line class="pq-guide" x1="([^"]+)" x2="([^"]+)" y1="([^"]+)" y2="([^"]+)"/g)].map((m) => m.slice(1).map(Number))
  assert.deepEqual(guides, [
    [p.px, L.mx, p.py, p.py],
    [p.px, p.px, p.py, L.my],
  ])
  assert.equal(count(light, 'pq-ring'), 1)
  assert.equal(html(createElement(QuadrantLight as never, { L, seen: { picked: [] }, seed: 3 })), '')
})

test('a matrix with no points, one point or values past any sane number is laid out and drawn without a NaN', async () => {
  const { QuadrantPlot } = await load<{ QuadrantPlot: (p: unknown) => unknown }>('src/chat/plot/Quadrant.tsx')
  for (const chart of [
    { type: 'quadrant', points: [] },
    { type: 'quadrant', points: [P('Solo', 5, 5)] },
    { type: 'quadrant', xLabel: 'x', points: [P('Min', -1e308, 0, { size: 1e308 }), P('Max', 1e308, 100, { size: 1e308 })] },
    { type: 'quadrant', points: [P('', 1, 1), P('Sin sitio', Number.NaN, 4)] },
  ] as QuadrantChart[]) {
    const L = layoutQuadrant(chart, 320)
    const svg = html(createElement(QuadrantPlot as never, { L, label: 'x', seed: 1 }))
    assert.doesNotMatch(svg, /NaN|Infinity|undefined/)
  }
})

test('a lit point has a halo of light outside its blot, not over the colour it wears; a picked one, a brush of ink under its name', async () => {
  const { QuadrantLight } = await load<{ QuadrantLight: (p: unknown) => unknown }>('src/chat/plot/Quadrant.tsx')
  const L = layoutQuadrant(MANY, 390)
  for (const p of L.points) {
    const lit = html(createElement(QuadrantLight as never, { L, seen: { lit: { spot: { k: 'dot', s: 0, i: p.i }, by: 'mouse' }, picked: [] }, seed: 2 }))
    assert.equal(count(lit, 'pq-halo'), 1, `«${p.label}»`)
    // Three rings, each a path with a hole where the point's blot or ring is (even-odd).
    const rings = [...lit.matchAll(/<path d="([^"]*)" fill-rule="evenodd"/g)].map((m) => m[1]!)
    assert.equal(rings.length, 3)
    for (const d of rings) assert.equal((d.match(/M/g) ?? []).length, 2)
    const picked = html(createElement(QuadrantLight as never, { L, seen: { picked: [{ k: 'dot', s: 0, i: p.i }] }, seed: 2 }))
    if (!p.lines.length) continue
    const d = /class="ex-brush pq-pick" d="([^"]*)"/.exec(picked)?.[1]
    assert.ok(d, `«${p.label}»: the brush of what is picked`)
    // Under its last line of words, as wide as they are and no wider: on its name, not on its blot.
    const nums = (d!.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
    const [xs, ys] = [nums.filter((_, i) => i % 2 === 0), nums.filter((_, i) => i % 2 === 1)]
    const w = Math.max(...p.lines.map((l) => textWidth(l, QUAD.label * 1.04)))
    assert.ok(Math.max(...xs) - Math.min(...xs) <= Math.max(16, w) + 2, `«${p.label}»: no wider than its name`)
    assert.ok(Math.min(...ys) > p.ly + 13 * (p.lines.length - 1) - 1, `«${p.label}»: under its last line`)
  }
})
