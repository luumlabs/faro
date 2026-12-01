import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { EDGE, layoutDiagram, LINE, SUB_LINE, wordsBox, wrapLabel, wrapThree, type DiagramLayout, type PlacedDiagramEdge, type PlacedDiagramNode } from '../src/components/chat/visual/diagram.ts'
import { fit, textWidth, wrapTwo } from '../src/components/chat/visual/geometry.ts'
import type { DiagramChart } from '../src/components/chat/visual/types.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The diagram (components/chat/visual/diagram.ts, chat/plot/Diagram.tsx), by what is seen of it:
 *   - a shape is as big as its label needs, in two lines before a cut (three in a diamond, which grows taller where its
 *     width is limited, and a subtitle in two lines): «¿Horas tranquilas?» in its diamond whole;
 *   - an arrow that skips over nodes goes around them, on the nearer side that crosses nothing, with its label on the arc;
 *   - whatever the diagram and the width: every node inside the sheet, none on another, no arrow through a node it
 *     does not join, every label inside the sheet and on no ink but its own arrow's;
 *   - a group's field follows its members: a node that is in no group is never under one, and its name is never struck
 *     through by an arrow;
 *   - what is drawn: each node a shape in the hand of a pen over the wash of its tone (a wash means a tone she gave and
 *     nothing else), each arrow a line of ink with a hand's head, its words on a patch of paper, each group a field of
 *     wash with its name in a corner (no frame, no box), and no letter under 11 px.
 */

/** Her quiet hours, as the lead saw them drawn at 592 px: the dashed arrow skips the nodes in between. */
const QUIET: DiagramChart = {
  type: 'diagram',
  direction: 'LR',
  nodes: [
    { id: 'f', label: 'Faro detecta algo' },
    { id: 'd', label: '¿Horas tranquilas?', shape: 'diamond' },
    { id: 'r', label: 'Guarda el aviso' },
    { id: 'a', label: 'Espera a las 8' },
    { id: 'i', label: 'Te lo cuenta' },
  ],
  edges: [
    { from: 'f', to: 'd' },
    { from: 'd', to: 'r', label: 'no' },
    { from: 'r', to: 'a' },
    { from: 'a', to: 'i' },
    { from: 'd', to: 'i', label: 'sí: espera', dashed: true },
  ],
}

type Pt = [number, number]
/** The points of an edge's own path (`M x y`, then lines `L x y` and cubics `C x y x y x y`). */
function sample(d: string): Pt[] {
  const pts: Pt[] = []
  let at: Pt = [0, 0]
  for (const [, cmd, args] of d.matchAll(/([MLC])([^MLC]*)/g)) {
    const v = args!.trim().split(/[\s,]+/).map(Number)
    if (cmd === 'M') {
      at = [v[0]!, v[1]!]
      pts.push(at)
    } else if (cmd === 'L') {
      for (let t = 0.05; t <= 1.0001; t += 0.05) pts.push([at[0] + (v[0]! - at[0]) * t, at[1] + (v[1]! - at[1]) * t])
      at = [v[0]!, v[1]!]
    } else {
      for (let t = 0.05; t <= 1.0001; t += 0.05) {
        const u = 1 - t
        pts.push([u ** 3 * at[0] + 3 * u * u * t * v[0]! + 3 * u * t * t * v[2]! + t ** 3 * v[4]!, u ** 3 * at[1] + 3 * u * u * t * v[1]! + 3 * u * t * t * v[3]! + t ** 3 * v[5]!])
      }
      at = [v[4]!, v[5]!]
    }
  }
  return pts
}
const inside = (n: PlacedDiagramNode, [x, y]: Pt, pad = 0) => x > n.x - pad && x < n.x + n.w + pad && y > n.y - pad && y < n.y + n.h + pad

/** A label's box, by where its text starts and ends and its baseline: the words of an arrow, in serif italics at EDGE px, in its lines. */
function labelBox(lx: number, ly: number, anchor: 'middle' | 'end' | 'start', text: string | readonly string[]) {
  const lines = typeof text === 'string' ? [text] : text
  const w = Math.max(...lines.map((l) => textWidth(l, EDGE)))
  const x0 = anchor === 'end' ? lx - w : anchor === 'start' ? lx : lx - w / 2
  return { x0, x1: x0 + w, y0: ly - 9, y1: ly + 13 * (lines.length - 1) + 2 }
}
const boxOf = (e: PlacedDiagramEdge) => labelBox(e.lx, e.ly, e.anchor, e.labelLines ?? e.labelFit ?? '')

/** Everything that must hold of a laid-out diagram, whatever it is. */
function holds(L: DiagramLayout, what: string) {
  const { W, H } = L
  for (const n of L.nodes) {
    assert.ok(n.x >= 0 && n.x + n.w <= W + 0.01 && n.y >= 0 && n.y + n.h <= H + 0.01, `${what}: «${n.label}» is outside the sheet (${n.x},${n.y} ${n.w}×${n.h} in ${W}×${H})`)
    assert.ok(n.lines.length >= 1 && n.lines.length <= (n.shape === 'diamond' ? 3 : 2), `${what}: «${n.label}» in ${n.lines.length} lines`)
    assert.ok(n.subLines.length <= 2 && (n.subLines.length > 0) === !!n.subFit, `${what}: the subtitle of «${n.label}» in ${n.subLines.length} lines`)
    const tw = Math.max(...n.lines.map((l) => textWidth(l, 12)), ...n.subLines.map((l) => textWidth(l, 11)))
    const th = n.lines.length * LINE + n.subLines.length * SUB_LINE
    if (n.shape === 'diamond') assert.ok(tw / n.w + th / n.h <= 1.02, `${what}: «${n.label}» does not fit its diamond (${tw / n.w + th / n.h})`)
    else if (n.shape === 'circle') assert.ok(Math.hypot(tw, th) / 2 <= n.w / 2 + 0.5, `${what}: «${n.label}» does not fit its circle`)
    else assert.ok(tw <= n.w - 10 + 0.5, `${what}: «${n.label}» (${tw}px) does not fit its ${n.w}px shape`)
  }
  for (const a of L.nodes) for (const b of L.nodes) if (a.i < b.i) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${what}: «${a.label}» and «${b.label}» overlap`)
  // The words of an arrow lie on no node and on no other arrow's words, wherever it goes and however narrow the sheet.
  const said = L.edges.flatMap((e) => (e.labelFit ? [{ e, box: boxOf(e) }] : []))
  for (const { e, box } of said) {
    for (const n of L.nodes) assert.ok(!(box.x0 < n.x + n.w && box.x1 > n.x && box.y0 < n.y + n.h && box.y1 > n.y), `${what}: the label «${e.labelFit}» of ${L.nodes[e.from]!.label} → ${L.nodes[e.to]!.label} lies on «${n.label}»`)
  }
  said.forEach(({ e, box }, k) => said.slice(k + 1).forEach((o) => assert.ok(!(box.x0 < o.box.x1 && box.x1 > o.box.x0 && box.y0 < o.box.y1 && box.y1 > o.box.y0), `${what}: the labels «${e.labelFit}» and «${o.e.labelFit}» overlap`)))
  // A field follows its members: no node of another group (or of none) is under it.
  for (const g of L.groups) {
    for (const n of L.nodes) if (n.group !== g.name) for (const r of g.parts) assert.ok(!(n.x < r.x + r.w - 0.5 && n.x + n.w > r.x + 0.5 && n.y < r.y + r.h - 0.5 && n.y + n.h > r.y + 0.5), `${what}: the field of «${g.name}» covers «${n.label}», which is not in it`)
    for (const n of L.nodes) if (n.group === g.name) assert.ok(g.parts.some((r) => n.x >= r.x - 0.5 && n.x + n.w <= r.x + r.w + 0.5 && n.y >= r.y - 0.5 && n.y + n.h <= r.y + r.h + 0.5), `${what}: «${n.label}» is not inside the field of its group «${g.name}»`)
  }
  for (const e of L.edges) {
    const [from, to] = [L.nodes[e.from]!, L.nodes[e.to]!]
    // No arrow runs through a node, a feedback arrow no more than any other; nor through its own two, but at their edge.
    for (const n of L.nodes) for (const p of sample(e.d)) assert.ok(!inside(n, p, n === from || n === to ? -2 : 0), `${what}: the arrow ${from.label} → ${to.label}${e.back ? ' (back)' : ''} goes through «${n.label}»`)
    if (e.labelFit) {
      const box = boxOf(e)
      assert.ok(box.x0 >= 0 && box.x1 <= W && box.y0 >= 0 && box.y1 <= H, `${what}: the label «${e.labelFit}» of ${from.label} → ${to.label} is outside the sheet (${JSON.stringify(box)} in ${W}×${H})`)
      // Never over another arrow's ink: its own line it may break (the words stand on a patch of paper).
      for (const other of L.edges) if (other !== e) for (const [x, y] of sample(other.d)) assert.ok(!(x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1), `${what}: the words «${e.labelFit}» of ${from.label} → ${to.label} lie on the arrow ${L.nodes[other.from]!.label} → ${L.nodes[other.to]!.label}`)
      // Words are cut at a word, never in the middle of one.
      if (e.labelFit.endsWith('…')) assert.ok(e.label!.startsWith(e.labelFit.slice(0, -1).trimEnd()) && /\s/.test(e.label![e.labelFit.slice(0, -1).trimEnd().length] ?? ''), `${what}: «${e.labelFit}» is cut inside a word of «${e.label}»`)
    }
    for (const [x, y] of sample(e.d)) assert.ok(x >= -0.5 && x <= W + 0.5 && y >= -0.5 && y <= H + 0.5, `${what}: the arrow ${from.label} → ${to.label} leaves the sheet at ${x},${y}`)
  }
}

// ── The lead's case ──────────────────────────────────────────────────────────────────────────────────────

test('at 592 px the diamond holds «¿Horas tranquilas?» whole, in two lines, and no label of the row is cut', () => {
  const L = layoutDiagram(QUIET, 592)
  assert.equal(L.dir, 'LR')
  const diamond = L.nodes[1]!
  assert.deepEqual(diamond.lines, ['¿Horas', 'tranquilas?'])
  for (const n of L.nodes) assert.ok(!n.lines.some((l) => l.includes('…')), `«${n.label}» is cut: ${n.lines.join(' / ')}`)
  assert.ok(diamond.w > 100, `its diamond is as wide as its label needs (${diamond.w})`)
  holds(L, 'quiet hours at 592')
})

test('the dashed arrow that skips the nodes in between goes over them, and its label is on the arc, above the row', () => {
  const L = layoutDiagram(QUIET, 592)
  const skip = L.edges[4]!
  assert.equal(skip.dashed, true)
  assert.equal(skip.around, 'above')
  const [d, i, r, a] = [L.nodes[1]!, L.nodes[4]!, L.nodes[2]!, L.nodes[3]!]
  const peak = Math.min(...sample(skip.d).map(([, y]) => y))
  assert.ok(peak < Math.min(r.y, a.y, d.y, i.y), 'its highest point clears every node of the row')
  const label = boxOf(skip)
  const reachOf = (b: { x0: number; x1: number; y0: number; y1: number }) => Math.min(...sample(skip.d).map(([x, y]) => Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1))))
  assert.ok(reachOf(label) <= 3 && label.y0 >= 0, 'the label is on the arc (beside it), not on the row')
  assert.ok(label.y1 <= Math.min(r.y, a.y, d.y, i.y) + 2, 'and above the row')
  assert.ok(skip.mx > d.cx && skip.mx < i.cx, 'in the middle of the span')
  // It leaves over the diamond (its top corner), crosses above the row and comes down on the last node, as a feedback
  // arrow does: it shares no stretch with the plain arrows, so no arrow of the row is drawn twice.
  const [start, end] = [sample(skip.d)[0]!, sample(skip.d).at(-1)!]
  assert.ok(Math.abs(start[0] - d.cx) < 1 && Math.abs(start[1] - d.y) < 1, `starts at ${start}`)
  assert.ok(Math.abs(end[0] - i.cx) < 1 && Math.abs(end[1] - (i.y - 1)) < 1, `ends at ${end}`)
  for (const [x, y] of sample(skip.d)) for (const n of [r, a]) assert.ok(!(x > n.x - 2 && x < n.x + n.w + 2 && y > n.y - 2 && y < n.y + n.h + 2), 'it never touches the nodes it skips')
  // The edge between two neighbours is still the plain line.
  assert.equal(L.edges[2]!.around, undefined)
})

test('no arrow crosses the label of another: the «no» of the diamond stays clear of the arc that leaves it', () => {
  for (const W of [320, 360, 400, 480, 592, 640, 760]) {
    const L = layoutDiagram(QUIET, W)
    for (const e of L.edges) {
      if (!e.labelFit) continue
      const box = boxOf(e)
      for (const other of L.edges) {
        if (other === e) continue
        for (const [x, y] of sample(other.d)) assert.ok(!(x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1), `${W}px: an arrow crosses the label «${e.labelFit}» at ${x.toFixed(1)},${y.toFixed(1)}`)
      }
    }
  }
})

test('when another node stands over the place it would leave from, the arrow goes out of the gaps beside the columns, never through a node', () => {
  // «b» is a second node in the column of «a», right over it: a riser from «a»'s top would cross it.
  const d: DiagramChart = {
    type: 'diagram',
    direction: 'LR',
    nodes: [
      { id: 'a', label: 'Entra' },
      { id: 'b', label: 'Aviso urgente' },
      { id: 'c', label: 'Revisa' },
      { id: 'd', label: 'Decide' },
      { id: 'e', label: 'Cierra' },
    ],
    edges: [
      { from: 'a', to: 'c' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
      { from: 'b', to: 'e', label: 'sin revisar', dashed: true },
      { from: 'a', to: 'e', label: 'directo', dashed: true },
    ],
  }
  for (const W of [480, 592, 760]) {
    const L = layoutDiagram(d, W)
    assert.equal(L.dir, 'LR')
    assert.ok(L.edges[4]!.around && L.edges[5]!.around, `${W}px: both skip the row`)
    // The upper of the two leaves over its own place; the lower, which has the other over it, out of its right side.
    const [upper, lower] = L.nodes[0]!.y < L.nodes[1]!.y ? [L.nodes[0]!, L.nodes[1]!] : [L.nodes[1]!, L.nodes[0]!]
    const startOf = (node: PlacedDiagramNode) => sample(L.edges.slice(4).find((e) => e.from === node.i)!.d)[0]!
    assert.ok(Math.abs(startOf(upper)[0] - upper.cx) < 1 && Math.abs(startOf(upper)[1] - upper.y) < 1, `${W}px: the upper one leaves over itself, at ${startOf(upper)}`)
    assert.ok(Math.abs(startOf(lower)[0] - (lower.x + lower.w)) < 1 && Math.abs(startOf(lower)[1] - lower.cy) < 1, `${W}px: the lower one leaves from its right side, at ${startOf(lower)}`)
    holds(L, `a node over the place, ${W}px`)
  }
})

test('in a column (a phone) the same arrow goes down the left margin, out of the diamond\'s side and into the last node\'s, its label left of it', () => {
  for (const W of [320, 360, 400]) {
    const L = layoutDiagram(QUIET, W)
    assert.equal(L.dir, 'TD', `${W}px`)
    const skip = L.edges[4]!
    assert.equal(skip.around, 'left')
    const [d, i] = [L.nodes[1]!, L.nodes[4]!]
    const pts = sample(skip.d)
    assert.ok(Math.abs(pts[0]![0] - d.x) < 1 && Math.abs(pts[0]![1] - d.cy) < 1, `${W}px: leaves the diamond's left corner, at ${pts[0]}`)
    assert.ok(Math.abs(pts.at(-1)![0] - (i.x - 1)) < 1 && Math.abs(pts.at(-1)![1] - i.cy) < 1, `${W}px: enters the last node from the left, at ${pts.at(-1)}`)
    assert.ok(Math.min(...pts.map(([x]) => x)) < Math.min(...L.nodes.map((n) => n.x)), `${W}px: the margin is left of every node`)
    // Its words are beside its rail, on the side where no other line is.
    const words = boxOf(skip)
    assert.ok(Math.min(...pts.map(([x, y]) => Math.hypot(Math.max(words.x0 - x, 0, x - words.x1), Math.max(words.y0 - y, 0, y - words.y1)))) <= 14, `${W}px: the words of the rail are not by it`)
    holds(L, `quiet hours at ${W}`)
  }
})

test('with feedback arrows already over the row, the arrow that skips nodes goes under it', () => {
  const d: DiagramChart = {
    ...QUIET,
    edges: [...QUIET.edges, { from: 'i', to: 'f', label: 'otra vez', dashed: true }],
  }
  const L = layoutDiagram(d, 640)
  assert.equal(L.edges[4]!.around, 'below')
  assert.ok(L.edges[5]!.back)
  holds(L, 'with feedback')
})

/** How a piece of news is published, as the critic saw it on the phone and the Mac: «no» to correct it, and back. */
const NEWS: DiagramChart = {
  type: 'diagram',
  direction: 'TD',
  nodes: [
    { id: 'a', label: 'Alguien escribe' },
    { id: 'b', label: '¿La revisa Marta?', shape: 'diamond' },
    { id: 'c', label: 'Se corrige', tone: 'warning' },
    { id: 'd', label: 'Se publica', tone: 'good', shape: 'pill' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'd', label: 'sí' },
    { from: 'b', to: 'c', label: 'no' },
    { from: 'c', to: 'b', dashed: true, label: 'otra vez' },
  ],
}

test('a feedback arrow never runs through a node: «Se corrige» goes back up its own rail on the left, into the diamond\'s left point', () => {
  for (const W of [320, 360, 390, 592, 640]) {
    const L = layoutDiagram(NEWS, W)
    const back = L.edges[3]!
    assert.ok(back.back, `${W}px`)
    const [diamond, fix, publish] = [L.nodes[1]!, L.nodes[2]!, L.nodes[3]!]
    // Side by side under the diamond: the one that is corrected on the left, the one that is published on the right.
    if (Math.abs(fix.cy - publish.cy) < 1 && fix.cx < publish.cx) {
      assert.equal(back.around, 'left', `${W}px: by the rail on the side «Se corrige» has to itself`)
      const pts = sample(back.d)
      assert.ok(Math.abs(pts[0]![0] - fix.x) < 1 && Math.abs(pts[0]![1] - fix.cy) < 1, `${W}px: leaves «Se corrige» by its left side, at ${pts[0]}`)
      assert.ok(Math.abs(pts.at(-1)![0] - (diamond.x - 1)) < 1 && Math.abs(pts.at(-1)![1] - diamond.cy) < 1, `${W}px: enters the diamond by its left point, at ${pts.at(-1)}`)
      assert.ok(Math.max(...pts.map(([x]) => x)) < publish.x, `${W}px: it keeps left of «Se publica», never over it`)
    }
    // Its words lie on its outer side, clear of every node and line: holds() says so of every arrow.
    holds(L, `news at ${W}`)
  }
})

test('every feedback and every arrow inside a layer goes round, in a row and in a column, never through a node: the ones it joins included', () => {
  const loop: DiagramChart = {
    type: 'diagram',
    nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: `Paso ${id}` })),
    edges: [
      { from: 'a', to: 'b' },
      { from: 'a', to: 'c' },
      { from: 'b', to: 'd' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
      // Back from the lower of two in a column, and between the two of one layer.
      { from: 'c', to: 'a', label: 'otra vez', dashed: true },
      { from: 'b', to: 'c', label: 'y luego' },
      { from: 'e', to: 'b', dashed: true },
    ],
  }
  for (const direction of ['LR', 'TD'] as const) for (const W of [320, 400, 592, 760]) holds(layoutDiagram({ ...loop, direction }, W), `loop ${direction} at ${W}`)
})

test('arrows that skip nodes and nest are told apart: the longer goes further out', () => {
  const d: DiagramChart = {
    type: 'diagram',
    nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: `Paso ${id}` })),
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
      { from: 'b', to: 'd', label: 'corto' },
      { from: 'a', to: 'e', label: 'largo' },
    ],
  }
  const L = layoutDiagram(d, 640)
  const peaks = [4, 5].map((i) => Math.min(...sample(L.edges[i]!.d).map(([, y]) => y)))
  assert.ok(peaks[1]! < peaks[0]!, `${peaks}`)
  holds(L, 'nested')
})

test('a diagram with nothing to go around is laid out as before: the plain line, no room made for an arc', () => {
  const plain: DiagramChart = { type: 'diagram', nodes: [{ id: 'a', label: 'Uno' }, { id: 'b', label: 'Dos' }, { id: 'c', label: 'Tres' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'c' }] }
  const L = layoutDiagram(plain, 560)
  // a → c skips b, but sits in another row than nothing: b is in its way only if it shares its height.
  assert.ok(L.edges.every((e) => e.d.startsWith('M')))
  holds(L, 'plain')
  assert.ok(L.H < 120)
})

// ── Labels in their shapes ───────────────────────────────────────────────────────────────────────────────

test('a label is split in two lines where they come out most even, and cut only when two are not enough', () => {
  assert.deepEqual(wrapLabel('Corta', 200), ['Corta'])
  assert.deepEqual(wrapLabel('Guarda el aviso para luego', 90), ['Guarda el aviso', 'para luego'])
  const [first, second] = wrapLabel('Una frase demasiado larga para caber entera en dos líneas de un nodo', 80)
  assert.ok(second!.endsWith('…') && textWidth(first!, 12) <= 80 && textWidth(second!, 12) <= 80)
  assert.deepEqual(wrapLabel('Supercalifragilístico', 40).length, 1)
  assert.ok(wrapLabel('Supercalifragilístico', 40)[0]!.endsWith('…'))
})

test('splitting a text in two lines gives what measuring every possible split would, only in one pass', () => {
  /** The slow way: each split measured as the two strings it makes (a width that is exactly the room fits). */
  const slow = (text: string, size: number, room: number): string[] => {
    const fits = (width: number) => width <= room + 1e-9
    const clean = text.replace(/\s+/g, ' ').trim()
    if (fits(textWidth(clean, size))) return [clean]
    const words = clean.split(' ')
    if (words.length < 2) return [fit(clean, size, room)]
    let best: [string, string] | undefined
    let widest = Infinity
    for (let k = 1; k < words.length; k++) {
      const [a, b] = [words.slice(0, k).join(' '), words.slice(k).join(' ')]
      const w = Math.max(textWidth(a, size), textWidth(b, size))
      if (fits(w) && w < widest - 1e-9) [best, widest] = [[a, b], w]
    }
    if (best) return best
    let k = 1
    while (k < words.length - 1 && fits(textWidth(words.slice(0, k + 1).join(' '), size))) k++
    return [fit(words.slice(0, k).join(' '), size, room), fit(words.slice(k).join(' '), size, room)]
  }
  for (let i = 0; i < 3000; i++) {
    const text = Array.from({ length: 1 + Math.floor(rnd() * 9) }, () => (rnd() < 0.1 ? '  ' : '') + pick(WORDS)).join(' ')
    const [size, room] = [pick([9.5, 10, 11, 11.5, 12]), 20 + Math.floor(rnd() * 200)]
    assert.deepEqual(wrapTwo(text, size, room), slow(text, size, room), `«${text}» in ${room}px at ${size}`)
  }
})

test('each shape is sized to its label and holds it, in a row or in a column, with a subtitle or without', () => {
  const shapes = ['box', 'pill', 'diamond', 'circle'] as const
  for (const W of [320, 400, 592, 760]) {
    for (const direction of ['LR', 'TD'] as const) {
      const d: DiagramChart = {
        type: 'diagram',
        direction,
        nodes: shapes.flatMap((shape) => [
          { id: `${shape}1`, label: 'Sí', shape },
          { id: `${shape}2`, label: 'Revisar las condiciones del plan', subtitle: 'cada mes', shape },
        ]),
        edges: shapes.flatMap((shape) => [{ from: `${shape}1`, to: `${shape}2` }]),
      }
      holds(layoutDiagram(d, W), `shapes ${direction} ${W}`)
    }
  }
})

test('the drawing says each line of a label, the arrow\'s label where the layout put it, and an arrow that goes around is dashed like the rest', async () => {
  const { DiagramPlot } = await load<{ DiagramPlot: (p: unknown) => unknown }>('src/chat/plot/Diagram.tsx')
  const svg = html(createElement(DiagramPlot as never, { L: layoutDiagram(QUIET, 592), label: 'Horas tranquilas' }))
  assert.match(svg, />¿Horas</)
  assert.match(svg, />tranquilas\?</)
  assert.match(svg, />sí: espera</)
  assert.match(svg, /pd-dashed/)
  const phone = layoutDiagram(QUIET, 320)
  const written = html(createElement(DiagramPlot as never, { L: phone, label: 'Horas tranquilas' }))
  for (const e of phone.edges) for (const line of e.labelLines ?? []) assert.ok(written.includes(`>${line}</text>`), `«${line}» is written on the phone`)
  assert.ok(phone.edges[4]!.labelLines && phone.edges[4]!.labelLines.join(' ').startsWith('sí:'), 'the words of the rail are written')
})

// ── Any diagram, any width ───────────────────────────────────────────────────────────────────────────────

let seed = 20261123
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
const WORDS = ['Faro', 'avisa', 'Revisar', 'plan', '¿Aprobado?', 'Guardar', 'el', 'aviso', 'Esperar', 'hasta', 'mañana', 'Enviar', 'resumen', 'Leo', 'Marta', 'Ana', 'pago', 'cuenta', 'Supercalifragilístico', 'Dirección', 'Producto', 'Sí', 'No']

test('300 random diagrams at every width: inside the sheet, nothing over anything, no arrow through a node, every label in', () => {
  const widths = [320, 360, 400, 480, 592, 640, 760]
  for (let k = 0; k < 300; k++) {
    const n = 2 + Math.floor(rnd() * 9)
    const nodes = Array.from({ length: n }, (_, i) => ({
      id: `n${i}`,
      label: Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(WORDS)).join(' '),
      shape: pick(['box', 'pill', 'diamond', 'circle'] as const),
      ...(rnd() < 0.25 ? { subtitle: pick(['uno', 'cada mes', 'solo hoy']) } : {}),
      ...(rnd() < 0.2 ? { group: pick(['Casa', 'Faro']) } : {}),
    }))
    const edges: { from: string; to: string; label?: string; dashed?: boolean }[] = []
    for (let i = 1; i < n; i++) edges.push({ from: `n${Math.floor(rnd() * i)}`, to: `n${i}`, ...(rnd() < 0.3 ? { label: pick(['sí', 'no', 'sí: espera', 'cada día']) } : {}) })
    for (let j = 0, extra = Math.floor(rnd() * 4); j < extra; j++) {
      const a = Math.floor(rnd() * n)
      const b = Math.floor(rnd() * n)
      if (a !== b) edges.push({ from: `n${a}`, to: `n${b}`, ...(rnd() < 0.5 ? { label: pick(['volver', 'sí: espera']) } : {}), dashed: rnd() < 0.5 })
    }
    const chart: DiagramChart = { type: 'diagram', direction: pick(['LR', 'TD'] as const), nodes, edges }
    for (const W of widths) holds(layoutDiagram(chart, W), `diagram ${k} at ${W} (${JSON.stringify(chart).slice(0, 160)})`)
  }
})

test('a diagram at the limit (32 nodes, 60 arrows) and one with a hostile label are laid out in a blink at every width', () => {
  const nodes = Array.from({ length: 32 }, (_, i) => ({
    id: `n${i}`,
    label: Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(WORDS)).join(' '),
    shape: pick(['box', 'pill', 'diamond', 'circle'] as const),
    ...(rnd() < 0.3 ? { subtitle: 'cada mes' } : {}),
    ...(rnd() < 0.3 ? { group: pick(['Casa', 'Faro']) } : {}),
  }))
  const edges: { from: string; to: string; label?: string; dashed?: boolean }[] = []
  for (let i = 1; i < 32; i++) edges.push({ from: `n${Math.floor(rnd() * i)}`, to: `n${i}`, ...(rnd() < 0.5 ? { label: 'sí: espera' } : {}) })
  while (edges.length < 60) {
    const [a, b] = [Math.floor(rnd() * 32), Math.floor(rnd() * 32)]
    if (a !== b) edges.push({ from: `n${a}`, to: `n${b}`, ...(rnd() < 0.5 ? { label: 'volver' } : {}), dashed: rnd() < 0.5 })
  }
  // A label of thousands of words must not make the shape's size quadratic in its text.
  nodes[3]!.label = Array.from({ length: 1500 }, (_, i) => `palabra${i}`).join(' ')
  for (const direction of ['LR', 'TD'] as const) {
    const t0 = cpuNow()
    for (const W of [320, 360, 400, 480, 592, 640, 760]) holds(layoutDiagram({ type: 'diagram', direction, nodes, edges }, W), `at the limit ${direction} ${W}`)
    const took = cpuNow() - t0
    assert.ok(took < 3000, `${direction}: 7 layouts took ${Math.round(took)} ms`)
  }
})

// ── The wash and the ink ─────────────────────────────────────────────────────────────────────────────────

/** How an expense is approved: two groups, a decision, a loop, a dashed arrow with its words, and three tones she gave. */
const GROUPS: DiagramChart = {
  type: 'diagram',
  direction: 'TD',
  nodes: [
    { id: 'p', label: 'Llega un presupuesto', shape: 'pill' },
    { id: 'r', label: 'Revisar el importe', group: 'En casa' },
    { id: 'c', label: '¿Pasa de 500 €?', shape: 'diamond', group: 'En casa' },
    { id: 'a', label: 'Pedir la firma de Lucía', subtitle: 'por mensaje', group: 'En casa' },
    { id: 'f', label: 'Pagar desde la cuenta común', group: 'En el banco', tone: 'good' },
    { id: 'n', label: 'Archivar el recibo', group: 'En el banco' },
    { id: 'x', label: 'Rechazar y avisar', tone: 'bad' },
    { id: 'e', label: 'Hecho', shape: 'circle', tone: 'warning' },
  ],
  edges: [
    { from: 'p', to: 'r' },
    { from: 'r', to: 'c' },
    { from: 'c', to: 'a', label: 'sí' },
    { from: 'c', to: 'f', label: 'no' },
    { from: 'a', to: 'f', label: 'firmada' },
    { from: 'a', to: 'x', label: 'no firma', dashed: true },
    { from: 'f', to: 'n' },
    { from: 'n', to: 'e' },
    { from: 'x', to: 'e' },
    { from: 'x', to: 'r', label: 'no se puede aprobar sin cambios', dashed: true },
  ],
}

/** The elements that carry the class `cls` (a whole class: `pd-edge` is not `pd-edge-lit`). */
const tags = (svg: string, cls: string) => [...svg.matchAll(/<[a-z]+ class="([^"]*)"[^>]*>/g)].filter((m) => m[1]!.split(/\s+/).includes(cls)).map((m) => m[0])
const count = (svg: string, cls: string) => tags(svg, cls).length
const dOf = (tag: string) => /\sd="([^"]*)"/.exec(tag)?.[1] ?? ''

test('a wash means a tone she gave and nothing else: an untoned node is the faint sea (in a group or out of it), the tones she gave are loaded, and a field is the ground', () => {
  for (const W of [320, 400, 592]) {
    const L = layoutDiagram(GROUPS, W)
    const by = Object.fromEntries(L.nodes.map((nd) => [nd.id, nd]))
    // Every group is a field of sand (the ground): no colour a node can have, so no group is mistaken for a tone.
    assert.deepEqual(L.groups.map((g) => [g.name, g.tone]), [['En casa', 4], ['En el banco', 4]], 'sand, for both')
    // The ones with no tone: the sea, whatever their group; not told.
    for (const id of ['r', 'c', 'a', 'n', 'p']) assert.deepEqual([by[id]!.tone, by[id]!.told], [1, false], `${W}px: ${id}`)
    // The tones she gave mean what they have always meant, and are told from the rest.
    assert.deepEqual([by['f']!.tone, by['x']!.tone, by['e']!.tone], [1, 3, 2])
    assert.ok(['f', 'x', 'e'].every((id) => by[id]!.told))
    holds(L, `groups at ${W}`)
  }
})

test('a field follows its members: «Rechazar y avisar», in no group, stands beside the field of «En el banco», not half under it', () => {
  for (const W of [320, 360, 390, 400, 480, 592]) {
    const L = layoutDiagram(GROUPS, W)
    const [x] = L.nodes.filter((n) => n.id === 'x')
    const bank = L.groups.find((g) => g.name === 'En el banco')!
    for (const r of bank.parts) assert.ok(!(x!.x < r.x + r.w && x!.x + x!.w > r.x && x!.y < r.y + r.h && x!.y + x!.h > r.y), `${W}px: «Rechazar y avisar» is under the field of «En el banco»`)
    holds(L, `field at ${W}`)
  }
  // Without anything in its way a field is the plain box round its members, as before.
  const alone = layoutDiagram({ type: 'diagram', direction: 'TD', nodes: [{ id: 'a', label: 'Uno', group: 'Casa' }, { id: 'b', label: 'Dos', group: 'Casa' }], edges: [{ from: 'a', to: 'b' }] }, 360)
  assert.equal(alone.groups[0]!.parts.length, 1)
})

test('an arrow that skips a row goes round the nearer side that crosses nothing: «Rechazar y avisar» → «Hecho» keeps to the right, where «Archivar el recibo» has room', () => {
  for (const W of [360, 390, 400, 480, 592]) {
    const L = layoutDiagram(GROUPS, W)
    const e = L.edges[8]!
    assert.equal([L.nodes[e.from]!.id, L.nodes[e.to]!.id].join(), 'x,e')
    assert.equal(e.around, 'right', `${W}px`)
    // It does not cross the arrow from the payment to the archive, nor the rail of «no».
    const mine = sample(e.d)
    for (const other of L.edges) {
      if (other === e) continue
      const theirs = sample(other.d)
      let crossed = 0
      for (let i = 1; i < mine.length; i++) for (let j = 1; j < theirs.length; j++) {
        const [p, q, r, t] = [mine[i - 1]!, mine[i]!, theirs[j - 1]!, theirs[j]!]
        const side = (a: Pt, b: Pt, c: Pt) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if (side(p, q, r) * side(p, q, t) < 0 && side(r, t, p) * side(r, t, q) < 0) crossed++
      }
      assert.equal(crossed, 0, `${W}px: it crosses another arrow`)
    }
    holds(L, `skip at ${W}`)
  }
})

test('the name of a group is in a corner of its field where no arrow runs through it, or on a patch of paper that is drawn over the arrows', () => {
  for (const W of [320, 360, 400, 480, 592]) {
    const L = layoutDiagram(GROUPS, W)
    for (const g of L.groups) {
      const w = textWidth(g.nameFit, EDGE + 0.5) * 0.96
      const box = { x0: g.anchor === 'start' ? g.lx : g.lx - w, y0: g.ly - 12, x1: g.anchor === 'start' ? g.lx + w : g.lx, y1: g.ly + 4 }
      assert.ok(g.parts.some((r) => box.x0 >= r.x - 0.5 && box.x1 <= r.x + r.w + 0.5 && box.y0 >= r.y - 0.5 && box.y1 <= r.y + r.h + 0.5), `${W}px: the name of «${g.name}» is in its field`)
      for (const n of L.nodes) assert.ok(!(box.x0 < n.x + n.w && box.x1 > n.x && box.y0 < n.y + n.h && box.y1 > n.y), `${W}px: the name of «${g.name}» is over «${n.label}»`)
      const crossed = L.edges.some((e) => sample(e.d).some(([x, y]) => x > box.x0 - 1 && x < box.x1 + 1 && y > box.y0 && y < box.y1))
      if (!g.patched) assert.ok(!crossed, `${W}px: an arrow runs through the name of «${g.name}», which has no patch`)
    }
  }
})

test('the name of a group is written over the arrows, so none is ever drawn through a letter of it', async () => {
  const { DiagramPlot } = await load<{ DiagramPlot: (p: unknown) => unknown }>('src/chat/plot/Diagram.tsx')
  const L = layoutDiagram(GROUPS, 360)
  const svg = html(createElement(DiagramPlot as never, { L, label: 'x', seed: 2 }))
  const [firstEdge, firstName] = [svg.indexOf('pd-edge-g'), svg.indexOf('class="pd-group-name"')]
  assert.ok(firstEdge > 0 && firstName > firstEdge, 'the names come after the connectors')
  // A group whose name has an arrow where it is written carries its patch of paper.
  for (const g of L.groups) if (g.patched) assert.match(svg, new RegExp(`pd-patch-wash[^>]*>`), `«${g.name}»`)
})

test('an arrow\'s words are not cut when the room is there, and never under 11 px', () => {
  assert.ok(EDGE >= 11)
  const L = layoutDiagram(GROUPS, 390)
  const loop = L.edges[9]!
  assert.equal(loop.back, true)
  assert.ok(loop.labelFit!.length > 12, `the feedback arrow keeps most of its words: «${loop.labelFit}»`)
  holds(L, 'loop words')
})

test('each node is a shape in a pen\'s outline over its wash; each arrow a line of ink with a head; no box, no frame, no filter, no colour of its own', async () => {
  const { DiagramPlot } = await load<{ DiagramPlot: (p: unknown) => unknown }>('src/chat/plot/Diagram.tsx')
  for (const [chart, W] of [[GROUPS, 360], [GROUPS, 592], [QUIET, 592], [QUIET, 320]] as const) {
    const L = layoutDiagram(chart, W)
    const svg = html(createElement(DiagramPlot as never, { L, label: 'Un diagrama', seed: 9 }))
    assert.match(svg, /role="img" aria-label="Un diagrama"/)
    assert.equal(count(svg, 'pd-outline'), L.nodes.length, `${W}px: a pen's outline round each node`)
    assert.equal(count(svg, 'pd-wash'), L.nodes.length, `${W}px: the wash of each`)
    assert.equal(count(svg, 'pd-edge'), L.edges.length, `${W}px: a line of ink for each arrow`)
    assert.equal(count(svg, 'pd-head'), L.edges.length, `${W}px: a head for each`)
    assert.equal(count(svg, 'pd-dashed'), L.edges.filter((e) => e.dashed).length, `${W}px: the dashed ones`)
    assert.equal(count(svg, 'pd-field'), L.groups.length, `${W}px: a field of wash for each group`)
    // The words of an arrow are on a patch of paper.
    assert.equal(tags(svg, 'pd-edge-name').length, L.edges.reduce((n, e) => n + (e.labelLines?.length ?? 0), 0), 'a line of words for each line of each arrow\'s label')
    // A patch of paper only where the arrow's own line runs under its words (it breaks the line there): two layers (the soft edge and the patch).
    assert.ok(count(svg, 'pd-patch') >= L.edges.filter((e) => e.labelFit && e.patched).length * 2, 'two layers of paper under each patched label')
    for (const e of L.edges) {
      if (!e.labelFit) continue
      const box = boxOf(e)
      const under = sample(e.d).some(([x, y]) => x > box.x0 - 3 && x < box.x1 + 3 && y > box.y0 - 3 && y < box.y1 + 3)
      if (e.patched) assert.ok(under, `${W}px: «${e.labelFit}» has a patch and no line under it`)
    }
    for (const forbidden of ['<rect', '<circle', '<ellipse', '<filter', '<image', 'foreignObject', 'rx=', 'pd-group-box']) assert.ok(!svg.includes(forbidden), `${W}px: no ${forbidden}`)
    assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i, `${W}px: no colour of its own`)
    // A tone she gave is a loaded wash.
    assert.equal(count(svg, 'pd-told'), L.nodes.filter((nd) => nd.told).length)
    // Every line of every word is written.
    for (const nd of L.nodes) for (const line of [...nd.lines, ...(nd.subFit ? [nd.subFit] : [])]) assert.ok(svg.includes(`>${line}</text>`), `${W}px: «${line}»`)
    for (const e of L.edges) for (const line of e.labelLines ?? []) assert.ok(svg.includes(`>${line}</text>`), `${W}px: «${line}»`)
    // One line of pen round each node: the wash is a little off, with no second stroke of its own.
    assert.equal((svg.match(/class="pp-body"[^>]*stroke/g) ?? []).length, 0)
  }
})

test('the same hand draws the picture and its light: what is thickened is a line of the picture, a node\'s arrows with it', async () => {
  const { DiagramPlot, DiagramLight } = await load<{ DiagramPlot: (p: unknown) => unknown; DiagramLight: (p: unknown) => unknown }>('src/chat/plot/Diagram.tsx')
  const L = layoutDiagram(GROUPS, 360)
  const picture = html(createElement(DiagramPlot as never, { L, label: 'x', seed: 4 }))
  const drawn = new Set([...tags(picture, 'pd-edge'), ...tags(picture, 'pd-head'), ...tags(picture, 'pd-outline')].map(dOf))
  for (const nd of L.nodes) {
    const light = html(createElement(DiagramLight as never, { L, seen: { lit: { spot: { k: 'node', i: nd.i }, by: 'mouse' }, picked: [] }, seed: 4 }))
    const lit = [...tags(light, 'pd-edge-lit'), ...tags(light, 'pd-head-lit'), ...tags(light, 'pd-focus')].map(dOf)
    assert.equal(count(light, 'pd-edge-lit'), L.outs[nd.i]!.length + L.ins[nd.i]!.length, `«${nd.label}»: all its arrows are lit`)
    for (const d of lit) assert.ok(drawn.has(d), `«${nd.label}»: a lit line that is not in the picture`)
  }
  // An arrow lit lights its two nodes.
  const light = html(createElement(DiagramLight as never, { L, seen: { lit: { spot: { k: 'link', i: 4 }, by: 'mouse' }, picked: [] }, seed: 4 }))
  assert.equal(count(light, 'pd-edge-lit'), 1)
  assert.equal(count(light, 'pd-focus'), 2)
  // The words of a lit arrow are written again over its thick ink, so the ink never runs through them.
  for (const nd of L.nodes) {
    const lit = html(createElement(DiagramLight as never, { L, seen: { lit: { spot: { k: 'node', i: nd.i }, by: 'mouse' }, picked: [] }, seed: 4 }))
    const arrows = [...L.outs[nd.i]!, ...L.ins[nd.i]!].filter((ei) => L.edges[ei]!.labelFit)
    assert.equal(count(lit, 'pd-note'), arrows.length, `«${nd.label}»: the words of its arrows are over their ink`)
    for (const ei of arrows) for (const line of L.edges[ei]!.labelLines!) assert.ok(lit.includes(`>${line}</text>`))
  }
})

// ── Room: names whole before anything is squeezed, words in the gaps ─────────────────────────────────────────

/** How an article is published: two nodes in one layer, a feedback arrow with long words, and an arrow that goes around. */
const PUBLICA: DiagramChart = {
  type: 'diagram',
  direction: 'LR',
  nodes: [
    { id: 'i', label: 'Idea', shape: 'pill' },
    { id: 'b', label: 'Borrador', subtitle: 'Leo' },
    { id: 'r', label: '¿Está listo?', shape: 'diamond', tone: 'warning' },
    { id: 'e', label: 'Edición con cambios', subtitle: 'Lucía' },
    { id: 'p', label: 'Publicar en la web', tone: 'good' },
    { id: 's', label: 'Compartir en redes', shape: 'pill' },
  ],
  edges: [
    { from: 'i', to: 'b' },
    { from: 'b', to: 'r' },
    { from: 'r', to: 'e', label: 'no' },
    { from: 'e', to: 'b', label: 'de nuevo al borrador', dashed: true },
    { from: 'r', to: 'p', label: 'sí' },
    { from: 'p', to: 's' },
    { from: 'r', to: 's', label: 'urgente: directo', dashed: true },
  ],
}

test('on a phone the nodes of a layer stack rather than squeeze: no name is cut while a row would hold it whole', () => {
  for (const W of [350, 390, 430]) {
    const L = layoutDiagram(PUBLICA, W)
    assert.equal(L.dir, 'TD', `${W}px: five layers do not fit across`)
    for (const n of L.nodes) assert.ok(!n.lines.some((l) => l.includes('…')), `${W}px: «${n.label}» is cut: ${n.lines.join(' / ')}`)
    assert.equal(L.nodes.find((n) => n.id === 'e')!.lines.join(' '), 'Edición con cambios', `${W}px: whole, in one line or two`)
    holds(L, `publica at ${W}`)
  }
  // The two that shared a layer are one above the other when the sheet cannot hold both with their names whole.
  const [e, p] = [layoutDiagram(PUBLICA, 350).nodes.find((n) => n.id === 'e')!, layoutDiagram(PUBLICA, 350).nodes.find((n) => n.id === 'p')!]
  assert.ok(e.y + e.h <= p.y || p.y + p.h <= e.y, 'stacked')
})

test('the words of a feedback arrow in a column are whole, by its own curve, clear of every node and of every other line', () => {
  for (const W of [350, 390, 430]) {
    const L = layoutDiagram(PUBLICA, W)
    const back = L.edges.find((e) => e.back)!
    assert.equal(back.labelFit, 'de nuevo al borrador', `${W}px`)
    const box = boxOf(back)
    for (const n of L.nodes) assert.ok(!(box.x0 < n.x + n.w && box.x1 > n.x && box.y0 < n.y + n.h && box.y1 > n.y), `${W}px: on «${n.label}»`)
    // It is by its own arrow: some point of the curve is within a few px of the words.
    const near = Math.min(...sample(back.d).map(([x, y]) => Math.hypot(Math.max(box.x0 - x, 0, x - box.x1), Math.max(box.y0 - y, 0, y - box.y1))))
    assert.ok(near < 12, `${W}px: the words are ${Math.round(near)} px from their arrow`)
  }
})

test('words too wide for the gap they lie in go on two lines, or are cut at a word: never in the middle of one, over a node, or over each other', () => {
  const wide: DiagramChart = {
    type: 'diagram',
    direction: 'LR',
    nodes: ['a', 'b', 'c', 'd'].map((id) => ({ id, label: `Paso ${id}` })),
    edges: [
      { from: 'a', to: 'b', label: 'una explicación muy larga de por qué' },
      { from: 'b', to: 'c', label: 'otra todavía más larga que la de antes' },
      { from: 'c', to: 'd', label: 'sí' },
    ],
  }
  for (const W of [320, 400, 480, 592, 760]) {
    const L = layoutDiagram(wide, W)
    holds(L, `wide words at ${W}`)
    const short = L.edges[2]!
    assert.equal(short.labelFit, 'sí', `${W}px: a short word is never cut`)
    // The long ones are shown whole in two lines, or cut at a word (the start of the words and an ellipsis), and only left out
    // (the light and the table still say them) where a gap holds not even that.
    for (const e of L.edges.slice(0, 2)) {
      if (!e.labelFit) continue
      if (e.labelFit.endsWith('…')) assert.ok(e.label!.startsWith(e.labelFit.slice(0, -1).trimEnd()), `${W}px: a cut is the start of the words and an ellipsis`)
      else assert.equal(e.labelFit, e.label, `${W}px: whole, on one line or two`)
    }
  }
  // With room all of it is said.
  const roomy = layoutDiagram(wide, 760)
  for (const e of roomy.edges.slice(0, 2)) assert.ok(e.labelFit, `760px: «${e.label}» is written`)
})

// ── Nothing cut that has room: a diamond grows taller, a subtitle wraps, a word is never cut in the middle ──────────

/** «¿Estás en horas tranquilas?» in its diamond, and «cifrado de extremo a extremo» under «Relevo»: as the lead saw them cut at 320 px. */
const AVISO: DiagramChart = {
  type: 'diagram',
  direction: 'LR',
  nodes: [
    { id: 'f', label: 'Faro detecta algo', subtitle: 'en tu Mac', shape: 'pill' },
    { id: 'd', label: '¿Estás en horas tranquilas?', shape: 'diamond', tone: 'warning' },
    { id: 'g', label: 'Guardar el aviso hasta las ocho', subtitle: 'cifrado en tu Mac' },
    { id: 'r', label: 'Relevo', subtitle: 'cifrado de extremo a extremo' },
    { id: 'a', label: 'Servicio de avisos de Apple' },
  ],
  edges: [
    { from: 'f', to: 'd' },
    { from: 'd', to: 'r', label: 'no' },
    { from: 'd', to: 'g', label: 'sí: espera', dashed: true },
    { from: 'g', to: 'r' },
    { from: 'r', to: 'a', label: 'no firma', dashed: true },
  ],
}

test('three lines in a diamond: it grows taller before its label is cut, and a subtitle takes two lines before it is cut', () => {
  assert.deepEqual(wrapThree('¿Estás en horas tranquilas?', 12, 70), ['¿Estás', 'en horas', 'tranquilas?'], 'the most even three, the first of those that tie')
  assert.deepEqual(wrapThree('Corta', 12, 70), ['Corta'])
  assert.deepEqual(wrapThree('Dos palabras', 12, 80), ['Dos palabras'])
  const cut = wrapThree('Una frase larguísima que no cabe ni en tres líneas de esta columna tan estrecha de aquí', 12, 90)
  assert.equal(cut.length, 3)
  assert.ok(cut[2]!.endsWith('…') && cut.every((l) => textWidth(l, 12) <= 90 + 1e-9), `${cut}`)
  for (const W of [320, 360, 390, 592]) {
    const L = layoutDiagram(AVISO, W)
    const [d, r] = [L.nodes.find((n) => n.id === 'd')!, L.nodes.find((n) => n.id === 'r')!]
    assert.equal(d.lines.join(' '), '¿Estás en horas tranquilas?', `${W}px: the diamond holds its words whole (${d.lines.join(' / ')})`)
    assert.equal(r.subLines.join(' '), 'cifrado de extremo a extremo', `${W}px: the subtitle of «Relevo» is whole (${r.subLines.join(' / ')})`)
    for (const n of L.nodes) assert.ok(!n.lines.some((l) => l.includes('…')) && !n.subLines.some((l) => l.includes('…')), `${W}px: «${n.label}» is cut`)
    holds(L, `aviso at ${W}`)
  }
  // A narrow sheet makes the diamond taller, not cut: its third line is a taller shape.
  const [narrow, wide] = [layoutDiagram(AVISO, 320).nodes.find((n) => n.id === 'd')!, layoutDiagram(AVISO, 760).nodes.find((n) => n.id === 'd')!]
  assert.ok(narrow.lines.length >= wide.lines.length && narrow.h >= wide.h, `${narrow.lines.length} lines ${narrow.h} high against ${wide.lines.length} lines ${wide.h}`)
})

test('the words of an arrow that do not fit across go beside its vertical stretch, or in two lines: «no firma» is never «no f…»', () => {
  for (const W of [320, 340, 360, 390]) {
    const L = layoutDiagram(GROUPS, W)
    const e = L.edges[5]!
    assert.equal(e.label, 'no firma')
    assert.ok(e.labelFit, `${W}px: the words are written`)
    assert.ok(!e.labelFit!.endsWith('…'), `${W}px: «${e.labelFit}» is cut`)
    assert.equal(e.labelFit, 'no firma')
    holds(L, `no firma at ${W}`)
  }
})

test('a decision\'s words stand by their own line: «sí» is not written on the dashed rail of another arrow, on a phone', () => {
  for (const W of [320, 350, 390, 430]) {
    const L = layoutDiagram(PUBLICA, W)
    const ready = L.nodes.find((n) => n.id === 'r')!
    const yes = L.edges.find((e) => L.nodes[e.from]!.id === 'r' && L.nodes[e.to]!.id === 'p')!
    assert.equal(yes.label, 'sí')
    assert.ok(yes.labelFit === 'sí', `${W}px: the word of the solid branch is written`)
    const box = boxOf(yes)
    // It is by its own line (a patch of paper breaks it there), and nearer to it than to the line of any other arrow.
    const dist = (e: PlacedDiagramEdge) => Math.min(...sample(e.d).map(([x, y]) => Math.hypot(Math.max(box.x0 - x, 0, x - box.x1), Math.max(box.y0 - y, 0, y - box.y1))))
    assert.ok(dist(yes) <= 12, `${W}px: «sí» is ${Math.round(dist(yes))} px from its own line`)
    for (const other of L.edges) if (other !== yes) assert.ok(dist(other) > 0, `${W}px: «sí» lies on the ink of ${L.nodes[other.from]!.label} → ${L.nodes[other.to]!.label}`)
    // And the dashed one has its own words too: both lines read.
    const urgent = L.edges.find((e) => e.label === 'urgente: directo')!
    assert.ok(urgent.labelFit, `${W}px: the dashed arrow keeps its words (${ready.label})`)
    holds(L, `publica at ${W}`)
  }
})

test('the words of a decision are on the outer side of their own line, never between the two lines where either could be read as the other\'s', () => {
  const fork: DiagramChart = {
    type: 'diagram',
    direction: 'LR',
    nodes: [
      { id: 'a', label: 'Llega algo' },
      { id: 'd', label: '¿Está listo?', shape: 'diamond' },
      { id: 'b', label: 'Edición con cambios' },
      { id: 'c', label: 'Publicar en la web' },
    ],
    edges: [
      { from: 'a', to: 'd' },
      { from: 'd', to: 'b', label: 'no' },
      { from: 'd', to: 'c', label: 'sí' },
    ],
  }
  for (const W of [480, 592, 760]) {
    const L = layoutDiagram(fork, W)
    assert.equal(L.dir, 'LR', `${W}px`)
    const [no, yes] = [L.edges[1]!, L.edges[2]!]
    const [upper, lower] = L.nodes[2]!.cy < L.nodes[3]!.cy ? [no, yes] : [yes, no]
    const reach = (e: PlacedDiagramEdge, other: PlacedDiagramEdge) => {
      const b = boxOf(e)
      const away = (o: PlacedDiagramEdge) => Math.min(...sample(o.d).map(([x, y]) => Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1))))
      return [away(e), away(other)] as const
    }
    for (const [e, o] of [[upper, lower], [lower, upper]] as const) {
      const [own, theirs] = reach(e, o)
      assert.ok(e.labelFit, `${W}px: the decision's «${e.label}» is written`)
      assert.ok(own <= theirs + 0.01, `${W}px: «${e.label}» is nearer to the other line (${Math.round(own)} against ${Math.round(theirs)} px)`)
    }
    // The upper line's words are above the lower line's: the one outside the fork, the other outside it on the other side.
    assert.ok(boxOf(upper).y0 < boxOf(lower).y0, `${W}px: the upper arrow's words are over the lower's`)
    holds(L, `fork at ${W}`)
  }
})

test('a lit node has a halo of light outside its outline, with its words on clean wash; a picked one, a brush of ink under its words inside it', async () => {
  const { DiagramLight } = await load<{ DiagramLight: (p: unknown) => unknown }>('src/chat/plot/Diagram.tsx')
  for (const W of [320, 400, 592]) {
    const L = layoutDiagram(GROUPS, W)
    for (const nd of L.nodes) {
      const lit = html(createElement(DiagramLight as never, { L, seen: { lit: { spot: { k: 'node', i: nd.i }, by: 'mouse' }, picked: [] }, seed: 4 }))
      // Three rings, each a path with a hole where the node is (even-odd): the light never lies over its words.
      assert.equal(count(lit, 'pd-halo'), 1, `${W}px: «${nd.label}» has a halo`)
      const rings = [...lit.matchAll(/<path d="([^"]*)" fill-rule="evenodd"/g)].map((m) => m[1]!)
      assert.equal(rings.length, 3, `${W}px: three rings of light`)
      for (const d of rings) assert.equal((d.match(/M/g) ?? []).length, 2, 'an outer outline and the hole of the node')
      // An arrow lit has none: the light is on a node.
      const arrow = html(createElement(DiagramLight as never, { L, seen: { lit: { spot: { k: 'link', i: 4 }, by: 'mouse' }, picked: [] }, seed: 4 }))
      assert.equal(count(arrow, 'pd-halo'), 0)
      // Picked: the brush under its last line of words, inside its shape and no wider than the words; never on the outline.
      const picked = html(createElement(DiagramLight as never, { L, seen: { picked: [{ k: 'node', i: nd.i }] }, seed: 4 }))
      const d = dOf(tags(picked, 'pd-pick')[0]!)
      const p = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
      const [xs, ys] = [p.filter((_, i) => i % 2 === 0), p.filter((_, i) => i % 2 === 1)]
      assert.ok(Math.min(...xs) > nd.x + 4 && Math.max(...xs) < nd.x + nd.w - 4 && Math.min(...ys) > nd.y + 2 && Math.max(...ys) < nd.y + nd.h - 2, `${W}px: the brush of «${nd.label}» is inside it`)
      const words = Math.max(...nd.lines.map((l) => textWidth(l, 12 * 1.04)), ...nd.subLines.map((l) => textWidth(l, 11)))
      assert.ok(Math.max(...xs) - Math.min(...xs) <= Math.max(16, words) + 2, `${W}px: and no wider than its words`)
    }
  }
})

test('two labelled arrows that skip nodes: each word on its own arrow, outside it, crossed by none, at every width', () => {
  // A chain with a short shortcut nested inside a long one (a → e round b → d), as on a phone and on the Mac.
  const ids = ['a', 'b', 'c', 'd', 'e']
  const chart = (direction: 'TD' | 'LR', names: string[]): DiagramChart => ({
    type: 'diagram',
    direction,
    nodes: ids.map((id, i) => ({ id, label: names[i]! })),
    edges: [...ids.slice(1).map((id, i) => ({ from: ids[i]!, to: id })), { from: 'b', to: 'd', label: 'corto', dashed: true }, { from: 'a', to: 'e', label: 'largo', dashed: true }],
  })
  const cases: ['TD' | 'LR', number][] = [...[320, 360, 390, 430, 480, 560, 640, 760].map((W) => ['TD', W] as ['TD', number]), ['LR', 640]]
  for (const names of [ids.map((id) => `Paso ${id}`), ['Pedido', 'Pago', 'Almacén', 'Envío', 'Entrega']]) {
    for (const [direction, W] of cases) {
      const at = `${W} (${direction}, ${names[0]})`
      const L = layoutDiagram(chart(direction, names), W)
      const paths = L.edges.map((e) => sample(e.d))
      for (const [k, e] of L.edges.entries()) {
        if (!e.label) continue
        assert.ok(e.labelLines, `«${e.label}» is written at ${at}`)
        const b = wordsBox(e.lx, e.ly, e.anchor, e.labelLines!)
        const crossing = L.edges.findIndex((_, j) => j !== k && paths[j]!.some(([x, y]) => x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1))
        assert.equal(crossing, -1, `«${e.label}» is crossed at ${at}`)
        // Down a rail round the nodes, the words stand outside it: inside they would be between it and the nodes' own arrows.
        if (e.around === 'left') assert.ok(b.x1 <= e.mx, `«${e.label}» outside its rail at ${at}`)
        if (e.around === 'right') assert.ok(b.x0 >= e.mx, `«${e.label}» outside its rail at ${at}`)
        // Its own arrow is the nearest to its words, and clearly: they are read as that arrow's.
        const c: Pt = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2]
        const near = (pts: Pt[]) => Math.min(...pts.map(([x, y]) => Math.hypot(x - c[0], y - c[1])))
        const own = near(paths[k]!)
        for (const [j, pts] of paths.entries()) if (j !== k) assert.ok(own + 4 < near(pts), `«${e.label}» at ${at} is as near another arrow (${own.toFixed(1)} against ${near(pts).toFixed(1)})`)
      }
    }
  }
})
