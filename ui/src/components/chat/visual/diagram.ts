import { chevronPath, cubicPath, fit, textWidth, twoLines, wrapTwo } from './geometry.ts'
import type { DiagramChart, DiagramShape, Tone } from './types.ts'

/*
 * A directed architecture, process or workflow diagram laid out automatically (chat/plot/Diagram.tsx):
 * pure topological layering with graceful cycle handling (feedback loops route cleanly around the outside),
 * barycenter layer ordering to reduce edge crossings, named group fields (that follow their members: a node that is in no
 * group is never under one), 4 node shapes (box, pill, diamond, circle) each sized to its own label (two lines before a
 * cut, three in a diamond, whose height is free where its width is not, and a subtitle in two lines before it is cut), and
 * crisp Bezier ink arrows with drawn chevrons. An arrow that skips over nodes goes around them, on the nearer side that
 * crosses nothing, with its label on the arc. The words of an arrow are written where no other line runs through them: beside
 * its own line (where it leaves a decision, or by a rail), on two lines, or cut at a word, never in the middle of one.
 */

export interface PlacedDiagramNode {
  i: number
  id: string
  label: string
  subtitle?: string
  group?: string
  /** Its wash: 1 sea, 2 light, 3 rose, 4 sand. */
  tone: number
  /** She gave it a tone: its wash is loaded, to be told from the rest at a glance. */
  told: boolean
  shape: DiagramShape
  layer: number
  order: number
  x: number
  y: number
  w: number
  h: number
  cx: number
  cy: number
  /** The label in at most two lines (three in a diamond) that fit the shape: cut with an ellipsis only when they are not enough. */
  lines: string[]
  /** The same label on one line. */
  labelFit: string
  /** The subtitle in at most two lines, and on one (empty when there is none). */
  subLines: string[]
  subFit?: string
}

export interface PlacedDiagramEdge {
  i: number
  from: number
  to: number
  label?: string
  /** The words as they are written, on one line (whole, or cut at a word) and in the lines they are written in. */
  labelFit?: string
  labelLines?: string[]
  /** Its own line runs under the words: they stand on a patch of paper, which breaks it there. Beside the line there is none. */
  patched?: boolean
  dashed: boolean
  back: boolean
  d: string
  arrow: string
  /** Where the arrow is pointed at, for Explore. */
  mx: number
  my: number
  /** Where its label is written: the first line's baseline and the anchor («end» left of a line, «start» right of it). */
  lx: number
  ly: number
  anchor: 'middle' | 'end' | 'start'
  /** An arrow that skips over nodes goes around them, on this side. */
  around?: 'above' | 'below' | 'left' | 'right'
}

export interface PlacedDiagramGroup {
  name: string
  /** The wash its field has: sand, the colour of the ground (a field is paper with a little pigment, never a tone: that is for nodes). */
  tone: number
  /** What its field covers: one sheet round each member and, where there are several, the bridges between them; a plain box when no other node is in the way. */
  parts: { x: number; y: number; w: number; h: number; member: boolean }[]
  /** Its name cut to the field, and where it is written (a corner no arrow or label runs through): the baseline and its anchor. */
  nameFit: string
  lx: number
  ly: number
  anchor: 'start' | 'end'
  /** Something still runs through its name: it is written on a patch of paper, as an arrow's words are. */
  patched: boolean
  x: number
  y: number
  w: number
  h: number
}

export interface DiagramLayout {
  W: number
  H: number
  dir: 'LR' | 'TD'
  nodes: PlacedDiagramNode[]
  edges: PlacedDiagramEdge[]
  groups: PlacedDiagramGroup[]
  layers: number[][]
  outs: number[][]
  ins: number[][]
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** The wash a tone she gave means (good sea, warning and accent light, bad rose); 0 when she gave none. */
function diagramTone(tone: Tone | undefined): number {
  if (tone === 'good') return 1
  if (tone === 'warning' || tone === 'accent') return 2
  if (tone === 'bad') return 3
  return 0
}

/** The wash of the field of a group: sand, the ground. A wash means a tone she gave and nothing else, so no group is told by a colour that a node can have. */
const GROUND = 4

/** Assigns topological layers cleanly even when edges contain feedback cycles. */
function assignLayers(count: number, edges: readonly { from: number; to: number }[]): { layer: number[]; back: boolean[] } {
  const adj: number[][] = Array.from({ length: count }, () => [])
  edges.forEach((e, idx) => adj[e.from]!.push(idx))

  // 1. Identify back-edges via DFS so the remaining graph is a strict DAG.
  const state = new Uint8Array(count) // 0 unvisited, 1 visiting, 2 done
  const back = new Array<boolean>(edges.length).fill(false)
  const dfs = (u: number) => {
    state[u] = 1
    for (const ei of adj[u]!) {
      const v = edges[ei]!.to
      if (state[v] === 1) back[ei] = true
      else if (state[v] === 0) dfs(v)
    }
    state[u] = 2
  }
  // Prefer roots (nodes with no incoming edges) first so natural flow order starts at layer 0.
  const indeg = new Array<number>(count).fill(0)
  for (const e of edges) indeg[e.to] = indeg[e.to]! + 1
  for (let i = 0; i < count; i++) if (indeg[i] === 0 && state[i] === 0) dfs(i)
  for (let i = 0; i < count; i++) if (state[i] === 0) dfs(i)

  // 2. Longest-path layer assignment on the DAG edges via Kahn's algorithm.
  const dagIn = new Array<number>(count).fill(0)
  const dagOut: number[][] = Array.from({ length: count }, () => [])
  edges.forEach((e, ei) => {
    if (back[ei]) return
    dagOut[e.from]!.push(e.to)
    dagIn[e.to] = dagIn[e.to]! + 1
  })
  const layer = new Array<number>(count).fill(0)
  const queue: number[] = []
  for (let i = 0; i < count; i++) if (dagIn[i] === 0) queue.push(i)
  while (queue.length) {
    const u = queue.shift()!
    for (const v of dagOut[u]!) {
      if (layer[v]! < layer[u]! + 1) layer[v] = layer[u]! + 1
      dagIn[v] = dagIn[v]! - 1
      if (dagIn[v] === 0) queue.push(v)
    }
  }
  return { layer, back }
}

// ── Shapes sized to their labels ──

const LABEL = 12
const SUBTITLE = 11
/** What is written on an arrow and on the field of a group: in serif italics, as a note in the margin of a drawing. */
export const EDGE = 11.5
/** The height one line of a label, and of the subtitle under it, takes inside a shape (chat/plot/Diagram.tsx writes them at these heights). */
export const LINE = 14.5
export const SUB_LINE = 13
/** The widest a shape grows for one node. */
const MOST_W = 170

interface RawNode {
  label: string
  subtitle?: string
  shape?: DiagramShape
}

interface Fitted {
  w: number
  h: number
  lines: string[]
  sub: string[]
}

/** A text in at most three lines of `room` px, split where the three come out most even; cut (the last) only when three are not enough. */
export function wrapThree(text: string, size: number, room: number): string[] {
  const two = wrapTwo(text, size, room)
  if (!two.some((l) => l.endsWith('…') && !text.includes(l))) return two
  const s = twoLines(text, size)
  const n = s.words.length
  if (n < 3 || n > 40) return two
  const space = textWidth(' ', size)
  const span = (i: number, j: number) => s.upTo[j]! - s.upTo[i]! - (i > 0 ? space : 0)
  let best: [number, number] | undefined
  let widest = Infinity
  for (let i = 1; i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      const w = Math.max(span(0, i), span(i, j), span(j, n))
      if (w <= room + 1e-9 && w < widest - 1e-9) [best, widest] = [[i, j], w]
    }
  }
  if (!best) {
    // Not even three lines hold it: the first two as full as they go, the rest cut.
    const lines: string[] = []
    let from = 0
    for (let k = 0; k < 2 && from < n; k++) {
      let to = from + 1
      while (to < n && span(from, to + 1) <= room + 1e-9) to++
      lines.push(s.words.slice(from, to).join(' '))
      from = to
    }
    if (from < n) lines.push(fit(s.words.slice(from).join(' '), size, room))
    return lines.map((l) => fit(l, size, room))
  }
  return [s.words.slice(0, best[0]).join(' '), s.words.slice(best[0], best[1]).join(' '), s.words.slice(best[1]).join(' ')]
}

/** What a label needs to stand in one line, or in the most even two (or, in a diamond, three) lines its words allow. */
function roomFor(text: string, lines: 1 | 2 | 3): number {
  const s = twoLines(text, LABEL)
  if (lines === 1 || !s.at) return s.whole
  if (lines === 2) return s.width
  // Three lines: found by trying the room down from the two-line one.
  let room = s.width
  while (room > 24 && wrapThree(text, LABEL, room - 1).length <= 3 && !wrapThree(text, LABEL, room - 1).some((l) => l.endsWith('…') && !text.includes(l))) room -= 1
  return room
}

/** The label in at most two lines of `room` px: split where the two come out most even, cut only when that is not enough. */
export const wrapLabel = (text: string, room: number): string[] => wrapTwo(text, LABEL, room)

/** The size of a shape that holds `lines` lines of text `tw` px wide, and `sub` lines of subtitle under them. */
function shapeSize(shape: DiagramShape, tw: number, lines: number, sub: number): { w: number; h: number } {
  const th = lines * LINE + sub * SUB_LINE
  if (shape === 'diamond') {
    // The text block's corners must lie inside the diamond: tw / w + th / h <= 1. Its height is free (the two rails of an
    // arrow round it limit its width, not its height), so a third line makes it taller before it makes it wider.
    const h = Math.max(sub ? 56 : 48, Math.ceil(th * 2 + 8))
    return { w: Math.max(64, Math.ceil((tw + 6) / (1 - th / h))), h }
  }
  if (shape === 'circle') {
    const d = Math.max(48, Math.ceil(Math.hypot(tw, th) + 12))
    return { w: d, h: d }
  }
  return { w: Math.max(52, Math.ceil(tw + (shape === 'pill' ? 30 : 22))), h: Math.max(sub ? 48 : 36, Math.ceil(th + 18)) }
}

/** The text room inside a shape `maxW` wide that holds `lines` lines and `sub` lines of subtitle (the inverse of shapeSize). */
function roomIn(shape: DiagramShape, maxW: number, lines: number, sub: number): number {
  const th = lines * LINE + sub * SUB_LINE
  if (shape === 'diamond') return Math.max(0, maxW * (1 - th / Math.max(sub ? 56 : 48, Math.ceil(th * 2 + 8))) - 6)
  if (shape === 'circle') return Math.max(0, Math.sqrt(Math.max(0, (maxW - 12) ** 2 - th * th)))
  return Math.max(0, maxW - (shape === 'pill' ? 30 : 22))
}

const isCut = (lines: readonly string[], whole: string) => lines.some((l) => l.endsWith('…') && !whole.includes(l))

/**
 * A node's shape sized to its words: the label in one line when it fits `maxW`, else in two (three in a diamond), and the
 * subtitle in one line, else two; cut only when that is not enough. What takes more lines makes the shape taller: it is never
 * cut while there is room to grow in height.
 */
function fitNode(n: RawNode, maxW: number): Fitted {
  const shape = n.shape ?? 'box'
  const most = shape === 'diamond' ? 3 : 2
  let last: Fitted | undefined
  for (let lines = 1; lines <= most; lines++) {
    for (const subs of n.subtitle ? [1, 2] : [0]) {
      const room = roomIn(shape, maxW, lines, subs)
      if (lines === 1 && textWidth(n.label, LABEL) > room) continue
      const text = lines === 1 ? [n.label] : lines === 2 ? wrapLabel(n.label, room) : wrapThree(n.label, LABEL, room)
      const sub = n.subtitle ? wrapTwo(n.subtitle, SUBTITLE, room) : []
      // It wanted one line of subtitle and needs two: the next try has the room for them.
      if (sub.length > subs) continue
      const tw = Math.max(...text.map((l) => textWidth(l, LABEL)), ...sub.map((l) => textWidth(l, SUBTITLE)))
      const size = shapeSize(shape, tw, text.length, sub.length)
      last = { w: Math.min(size.w, maxW), h: size.h, lines: text, sub }
      if (!isCut(text, n.label) && !isCut(sub, n.subtitle ?? '')) return last
    }
  }
  if (last) return last
  // Not even the last try made a shape (a very narrow room): the label cut to what there is.
  const size = shapeSize(shape, Math.max(0, roomIn(shape, maxW, most, n.subtitle ? 2 : 0)), 1, n.subtitle ? 1 : 0)
  return { w: Math.min(size.w, maxW), h: size.h, lines: [fit(n.label, LABEL, roomIn(shape, maxW, 1, 0))], sub: n.subtitle ? [fit(n.subtitle, SUBTITLE, roomIn(shape, maxW, 1, 1))] : [] }
}

/** The narrowest a node can be without cutting its words: its label in the most even lines they allow (three in a diamond), its subtitle in two. */
function narrowest(n: RawNode): number {
  const shape = n.shape ?? 'box'
  const [one, two] = [roomFor(n.label, 1), roomFor(n.label, 2)]
  let room = two < one ? two : one
  let lines = two < one ? 2 : 1
  if (shape === 'diamond' && n.label.trim().split(/\s+/).length >= 3) {
    const three = roomFor(n.label, 3)
    if (three < room - 8) [room, lines] = [three, 3]
  }
  const sub = n.subtitle ? twoLines(n.subtitle, SUBTITLE) : undefined
  const subRoom = sub ? (sub.at ? sub.width : sub.whole) : 0
  return Math.min(MOST_W, shapeSize(shape, Math.max(room, subRoom), lines, sub ? (sub.at && sub.width < sub.whole ? 2 : 1) : 0).w)
}

// ── Layout ──

type Pt = [number, number]

/** A path of M, L and C (what the routes are written in) as points no further apart than `step`: close enough to tell what it touches. */
function densePath(d: string, step = 3): Pt[] {
  const out: Pt[] = []
  let at: Pt = [0, 0]
  for (const m of d.matchAll(/([MLC])([^MLC]*)/g)) {
    const v = m[2]!.trim().split(/[\s,]+/).map(Number)
    if (m[1] === 'M') {
      at = [v[0]!, v[1]!]
      out.push(at)
    } else if (m[1] === 'L') {
      const n = Math.max(1, Math.ceil(Math.hypot(v[0]! - at[0], v[1]! - at[1]) / step))
      for (let k = 1; k <= n; k++) out.push([at[0] + ((v[0]! - at[0]) * k) / n, at[1] + ((v[1]! - at[1]) * k) / n])
      at = [v[0]!, v[1]!]
    } else {
      const len = Math.hypot(v[0]! - at[0], v[1]! - at[1]) + Math.hypot(v[2]! - v[0]!, v[3]! - v[1]!) + Math.hypot(v[4]! - v[2]!, v[5]! - v[3]!)
      const n = Math.min(240, Math.max(2, Math.ceil(len / step)))
      for (let k = 1; k <= n; k++) {
        const [t, u] = [k / n, 1 - k / n]
        out.push([u ** 3 * at[0] + 3 * u * u * t * v[0]! + 3 * u * t * t * v[2]! + t ** 3 * v[4]!, u ** 3 * at[1] + 3 * u * u * t * v[1]! + 3 * u * t * t * v[3]! + t ** 3 * v[5]!])
      }
      at = [v[4]!, v[5]!]
    }
  }
  return out
}

/** A path as points, with a coarse grid of its segments: what another path is asked whether it crosses. */
interface Segments {
  pts: readonly Pt[]
  box: readonly [number, number, number, number]
  cells: Map<number, number[]>
}
const CELL = 24
const cellKey = (cx: number, cy: number) => (cx + 1000) * 4096 + (cy + 1000)
function segmentsOf(pts: readonly Pt[]): Segments {
  const cells = new Map<number, number[]>()
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (let j = 0; j < pts.length; j++) {
    const [x, y] = pts[j]!
    box[0] = Math.min(box[0], x)
    box[1] = Math.min(box[1], y)
    box[2] = Math.max(box[2], x)
    box[3] = Math.max(box[3], y)
    if (j === 0) continue
    const q = pts[j - 1]!
    for (let cx = Math.floor(Math.min(x, q[0]) / CELL); cx <= Math.floor(Math.max(x, q[0]) / CELL); cx++) {
      for (let cy = Math.floor(Math.min(y, q[1]) / CELL); cy <= Math.floor(Math.max(y, q[1]) / CELL); cy++) {
        const key = cellKey(cx, cy)
        const cell = cells.get(key)
        if (cell) cell.push(j)
        else cells.set(key, [j])
      }
    }
  }
  return { pts, box, cells }
}

/** How many times a path (as points) crosses another (as its segments): the segments of the one are only tried against those near them in the other. */
function crossings(a: readonly Pt[], b: Segments): number {
  const side = (p: Pt, q: Pt, r: Pt) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  let n = 0
  const tried = new Int32Array(b.pts.length).fill(-1)
  for (let i = 1; i < a.length; i++) {
    const [p, q] = [a[i - 1]!, a[i]!]
    if (Math.max(p[0], q[0]) < b.box[0] || Math.min(p[0], q[0]) > b.box[2] || Math.max(p[1], q[1]) < b.box[1] || Math.min(p[1], q[1]) > b.box[3]) continue
    for (let cx = Math.floor(Math.min(p[0], q[0]) / CELL); cx <= Math.floor(Math.max(p[0], q[0]) / CELL); cx++) {
      for (let cy = Math.floor(Math.min(p[1], q[1]) / CELL); cy <= Math.floor(Math.max(p[1], q[1]) / CELL); cy++) {
        for (const j of b.cells.get(cellKey(cx, cy)) ?? []) {
          if (tried[j] === i) continue
          tried[j] = i
          const [r, t] = [b.pts[j - 1]!, b.pts[j]!]
          if (side(p, q, r) * side(p, q, t) < 0 && side(r, t, p) * side(r, t, q) < 0) n++
        }
      }
    }
  }
  return n
}

/** Whether a polyline doubles back at `q`: from p to q, then back the way it came (a turn of more than about 120°). */
function turnsBack(p: Pt, q: Pt, r: Pt): boolean {
  const [ux, uy, vx, vy] = [q[0] - p[0], q[1] - p[1], r[0] - q[0], r[1] - q[1]]
  const [lu, lv] = [Math.hypot(ux, uy), Math.hypot(vx, vy)]
  return lu > 0.5 && lv > 0.5 && (ux * vx + uy * vy) / (lu * lv) < -0.5
}

interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}
const overlaps = (a: Box, b: Box, pad = 0) => a.x0 < b.x1 + pad && a.x1 + pad > b.x0 && a.y0 < b.y1 + pad && a.y1 + pad > b.y0

/** The height of a line of an arrow's words, and the box a block of lines takes by where its first baseline is written. */
const WORD_LH = 13
export function wordsBox(lx: number, ly: number, anchor: 'middle' | 'end' | 'start', lines: readonly string[]): Box {
  const w = Math.max(0, ...lines.map((l) => textWidth(l, EDGE)))
  const x0 = anchor === 'end' ? lx - w : anchor === 'start' ? lx : lx - w / 2
  return { x0, y0: ly - 11, x1: x0 + w, y1: ly + WORD_LH * (lines.length - 1) + 4 }
}

/** The ways an arrow's words can be written: whole, in two lines, in three, or cut at a word (never in the middle of one), the plainest first. */
function wordVariants(label: string): { lines: string[]; penalty: number }[] {
  const s = twoLines(label, EDGE)
  const out = [{ lines: [s.clean], penalty: 0 }]
  if (s.at) out.push({ lines: [s.words.slice(0, s.at).join(' '), s.words.slice(s.at).join(' ')], penalty: 7 })
  const n = s.words.length
  if (n >= 3 && n <= 24) {
    // Three lines as even as they go: the split of the words that makes the widest line the narrowest.
    const space = textWidth(' ', EDGE)
    const span = (i: number, j: number) => s.upTo[j]! - s.upTo[i]! - (i > 0 ? space : 0)
    let best: [number, number] | undefined
    let widest = Infinity
    for (let i = 1; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const w = Math.max(span(0, i), span(i, j), span(j, n))
      if (w < widest - 1e-9) [best, widest] = [[i, j], w]
    }
    if (best && widest < (s.at ? s.width : s.whole) - 6) out.push({ lines: [s.words.slice(0, best[0]).join(' '), s.words.slice(best[0], best[1]).join(' '), s.words.slice(best[1]).join(' ')], penalty: 11 })
  }
  if (n >= 3) {
    // Cut at a word: all but the last, three quarters, half, and the first two.
    const keeps = [...new Set([n - 1, Math.ceil(n * 0.75), Math.ceil(n / 2), 2])].filter((k) => k >= 2 && k < n)
    keeps.forEach((k, tries) => out.push({ lines: [`${s.words.slice(0, k).join(' ')}…`], penalty: 16 + 3 * tries }))
  }
  return out
}

/** Margins the first pass found missing: an arrow that goes around nodes needs room outside them. */
interface Room {
  top: number
  left: number
  right: number
}

function build(c: DiagramChart, W: number, extra: Room): { layout: DiagramLayout; missing: Room } {
  const rawNodes = Array.isArray(c.nodes) ? c.nodes.filter((n) => n && typeof n.id === 'string' && typeof n.label === 'string') : []
  const nothing: Room = { top: 0, left: 0, right: 0 }
  if (!rawNodes.length) return { layout: { W, H: 60, dir: 'LR', nodes: [], edges: [], groups: [], layers: [], outs: [], ins: [] }, missing: nothing }

  const indexOf = new Map(rawNodes.map((n, i) => [n.id, i]))
  const rawEdges = (Array.isArray(c.edges) ? c.edges : [])
    .filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string' && indexOf.has(e.from) && indexOf.has(e.to) && e.from !== e.to)
    .map((e) => ({ from: indexOf.get(e.from)!, to: indexOf.get(e.to)!, label: e.label, dashed: !!e.dashed }))

  const { layer, back } = assignLayers(rawNodes.length, rawEdges)
  const layerCount = Math.max(1, ...layer.map((l) => l + 1))
  const layers: number[][] = Array.from({ length: layerCount }, () => [])
  layer.forEach((l, i) => layers[l]!.push(i))

  // Order within each layer using barycenter of parents (reduces crossings neatly).
  const pos = new Array<number>(rawNodes.length).fill(0)
  layers.forEach((col) => col.forEach((i, k) => (pos[i] = k)))
  for (let l = 1; l < layerCount; l++) {
    layers[l]!.sort((a, b) => {
      const avg = (idx: number) => {
        const ps = rawEdges.filter((e, ei) => !back[ei] && e.to === idx).map((e) => pos[e.from]!)
        return ps.length ? ps.reduce((s, v) => s + v, 0) / ps.length : pos[idx]!
      }
      return avg(a) - avg(b) || a - b
    })
    layers[l]!.forEach((i, k) => (pos[i] = k))
  }
  // The members of a group stand side by side in their layer (at the place of the first of them), so a field wraps them and
  // not a node of another group, or of none, that the order had put between them.
  for (const col of layers) {
    const seen = new Set<string>()
    const clustered: number[] = []
    for (const i of col) {
      const g = rawNodes[i]!.group
      if (!g) clustered.push(i)
      else if (!seen.has(g)) {
        seen.add(g)
        clustered.push(...col.filter((j) => rawNodes[j]!.group === g))
      }
    }
    col.splice(0, col.length, ...clustered)
  }

  const wanted = c.direction === 'TD' ? 'TD' : 'LR'
  const hasGroups = rawNodes.some((n) => !!n.group)
  const hasBack = back.some(Boolean)
  const padX = hasGroups ? 18 : 10
  // LR only while every layer fits in its narrowest shape with room for an arrow between (6 layers do not at 360 px).
  const minGapX = 22
  const narrows = layers.map((col) => Math.max(...col.map((i) => narrowest(rawNodes[i]!))))
  // The words of an arrow that crosses a gap lie in it, over the line: a gap a little wider than a short word asks for.
  const gapWords = Math.max(0, ...rawEdges.filter((e, i) => !back[i] && e.label && layer[e.to]! - layer[e.from]! === 1).map((e) => Math.min(textWidth(e.label!, EDGE), 110) + 14))
  const lrNeedsW = padX * 2 + narrows.reduce((s, v) => s + v, 0) + Math.max(0, layerCount - 1) * Math.max(minGapX, Math.min(gapWords, 48))
  const dir: 'LR' | 'TD' = wanted === 'LR' && layerCount > 1 && W < lrNeedsW ? 'TD' : wanted

  const padLeft = padX + extra.left
  // A column's feedback arrows go down the right margin, with their labels on them: room for the widest.
  const backLabelW = Math.max(0, ...rawEdges.filter((e, i) => back[i] && e.label).map((e) => Math.min(textWidth(e.label!, EDGE), 150)))
  const padRight = (dir === 'TD' && hasBack ? Math.max(padX, 24, Math.ceil(backLabelW / 2) + 22) : padX) + extra.right
  const padTop = (hasGroups ? 32 : 12) + (hasBack && dir === 'LR' ? 18 : 0) + extra.top
  const padBottom = hasGroups ? 20 : 12

  const placed: PlacedDiagramNode[] = new Array(rawNodes.length)
  /** In a row: where each layer's column begins and ends. In a column: each sub-row's top and bottom. */
  const cols: { from: number; to: number }[] = []
  const bands: { from: number; to: number }[] = []
  const bandOf = new Array<number>(rawNodes.length).fill(0)
  const put = (idx: number, layerIx: number, order: number, x: number, y: number, f: Fitted) => {
    const n = rawNodes[idx]!
    placed[idx] = {
      i: idx,
      id: n.id,
      label: n.label,
      subtitle: n.subtitle,
      group: n.group,
      // Untoned: the faint sea, whatever its group (a wash means a tone she gave and nothing else).
      tone: diagramTone(n.tone) || 1,
      told: diagramTone(n.tone) !== 0,
      shape: n.shape ?? 'box',
      layer: layerIx,
      order,
      x: r1(x),
      y: r1(y),
      w: r1(f.w),
      h: r1(f.h),
      cx: r1(x + f.w / 2),
      cy: r1(y + f.h / 2),
      lines: f.lines,
      labelFit: f.lines.join(' '),
      subLines: f.sub,
      subFit: f.sub.length ? f.sub.join(' ') : undefined,
    }
  }

  if (dir === 'LR') {
    const usableW = Math.max(100, W - padLeft - padRight)
    // The gap between layers has room for the label of an arrow that crosses it, when there is room to spare.
    const crossing = Math.max(0, ...rawEdges.filter((e, i) => !back[i] && e.label && layer[e.to]! - layer[e.from]! === 1).map((e) => Math.min(textWidth(e.label!, EDGE), 110) + 18))
    const wantedGap = Math.max(layerCount <= 2 ? 44 : W >= 520 ? 38 : 26, Math.min(crossing, 100))
    // Each layer is as wide as its widest node wants, all of them shrinking toward their narrowest to fit.
    const wants = layers.map((col) => Math.max(...col.map((i) => fitNode(rawNodes[i]!, MOST_W).w)))
    const gaps = Math.max(0, layerCount - 1)
    const spare = usableW - minGapX * gaps
    const widths = wants.slice()
    const over = widths.reduce((s, v) => s + v, 0) - spare
    if (over > 0) {
      const slack = widths.map((w, l) => Math.max(0, w - narrows[l]!))
      const total = slack.reduce((s, v) => s + v, 0)
      widths.forEach((w, l) => (widths[l] = w - (total > 0 ? Math.min(1, over / total) * slack[l]! : 0)))
    }
    const gapX = gaps ? Math.max(minGapX, Math.min(wantedGap, (usableW - widths.reduce((s, v) => s + v, 0)) / gaps)) : 0
    const rowGap = hasGroups ? 24 : 16
    const used = widths.reduce((s, v) => s + v, 0) + gapX * gaps
    const left = padLeft + Math.max(0, (usableW - used) / 2)

    const fitted = rawNodes.map((n, i) => fitNode(n, widths[layer[i]!]!))
    const colHeights = layers.map((col) => col.reduce((s, i) => s + fitted[i]!.h, 0) + Math.max(0, col.length - 1) * rowGap)
    const bodyH = Math.max(72, ...colHeights)
    let colLeft = left
    layers.forEach((col, l) => {
      let y = padTop + (bodyH - colHeights[l]!) / 2
      col.forEach((idx, order) => {
        const f = fitted[idx]!
        put(idx, l, order, colLeft + (widths[l]! - f.w) / 2, y, f)
        y += f.h + rowGap
      })
      cols.push({ from: colLeft, to: colLeft + widths[l]! })
      colLeft += widths[l]! + gapX
    })
  } else {
    // Top-down layout: each layer wraps into balanced sub-rows whenever wide layers exceed usableW,
    // guaranteeing zero clipping outside [padLeft, W - padRight] even with 6+ nodes in one layer at 320 px.
    const gapY = hasGroups ? 54 : 44
    const subGapY = 16
    const gapX = W < 380 ? 10 : 14
    const minTdCardW = 70
    const usableW = Math.max(100, W - padLeft - padRight)
    const maxPerRow = Math.max(1, Math.floor((usableW + gapX) / (minTdCardW + gapX)))
    let y = padTop
    /** A layer in `count` sub-rows as even as they can be (6 nodes in 2: 3 + 3; 5 in 2: 3 + 2). */
    const split = (row: number[], count: number): number[][] => {
      const out: number[][] = []
      let cursor = 0
      for (let s = 0; s < count; s++) {
        const take = Math.ceil((row.length - cursor) / (count - s))
        out.push(row.slice(cursor, cursor + take))
        cursor += take
      }
      return out
    }
    /** What a row of nodes needs across, at the least: each as narrow as its label can be without a cut, with the gaps. */
    const across = (sub: number[]) => sub.reduce((s, idx) => s + narrowest(rawNodes[idx]!), 0) + Math.max(0, sub.length - 1) * gapX
    layers.forEach((row, l) => {
      // Split wide layers into sub-rows: no more nodes in one than fit across with each label whole (two lines before a
      // cut), however narrow the sheet is (the rails of arrows that go around take their share of it).
      let subCount = Math.max(1, Math.ceil(row.length / maxPerRow))
      let subRows = split(row, subCount)
      while (subCount < row.length && subRows.some((sub) => across(sub) > usableW)) subRows = split(row, ++subCount)
      let order = 0
      subRows.forEach((sub, sIdx) => {
        // The room the row has is shared: every node gets what it needs, and what is left goes to those that want more.
        const room = usableW - gapX * (sub.length - 1)
        const needs = sub.map((idx) => narrowest(rawNodes[idx]!))
        const wants = sub.map((idx) => fitNode(rawNodes[idx]!, MOST_W + 10).w)
        const [sumNeed, sumWant] = [needs.reduce((s, v) => s + v, 0), wants.reduce((s, v) => s + v, 0)]
        const share = sumWant <= room ? 1 : sumNeed >= room ? 0 : (room - sumNeed) / (sumWant - sumNeed)
        const dims = sub.map((idx, k) => ({ idx, f: fitNode(rawNodes[idx]!, Math.max(48, Math.min(room, needs[k]! + (wants[k]! - needs[k]!) * share))) }))
        const rowW = dims.reduce((s, d) => s + d.f.w, 0) + Math.max(0, dims.length - 1) * gapX
        const rowH = Math.max(...dims.map((d) => d.f.h))
        let x = padLeft + Math.max(0, (usableW - rowW) / 2)
        dims.forEach((d) => {
          put(d.idx, l, order++, x, y + (rowH - d.f.h) / 2, d.f)
          bandOf[d.idx] = bands.length
          x += d.f.w + gapX
        })
        bands.push({ from: y, to: y + rowH })
        y += rowH + (sIdx < subRows.length - 1 ? subGapY : gapY)
      })
    })
  }

  // Named group fields wrapping their member nodes with soft padding. A field follows its members: a plain box round them when
  // no node of another group (or of none) lies in it; else a sheet round each member with a bridge between neighbours, so a
  // node that is in no group is never half under a field that is not its own.
  const groupMap = new Map<string, PlacedDiagramNode[]>()
  for (const nd of placed) {
    if (!nd.group) continue
    const arr = groupMap.get(nd.group)
    if (arr) arr.push(nd)
    else groupMap.set(nd.group, [nd])
  }
  type Part = PlacedDiagramGroup['parts'][number]
  const groups: PlacedDiagramGroup[] = [...groupMap.entries()].map(([name, list]) => {
    const x0 = Math.min(...list.map((n) => n.x)) - 12
    const y0 = Math.min(...list.map((n) => n.y)) - 27
    const x1 = Math.max(...list.map((n) => n.x + n.w)) + 12
    const y1 = Math.max(...list.map((n) => n.y + n.h)) + 12
    const [gx, gy] = [Math.max(2, x0), Math.max(2, y0)]
    const box: Part = { x: r1(gx), y: r1(gy), w: r1(Math.min(W - 4, x1) - gx), h: r1(y1 - gy), member: true }
    const foreign = placed.filter((n) => n.group !== name)
    const hits = (r: { x: number; y: number; w: number; h: number }) => foreign.some((n) => n.x < r.x + r.w + 1 && n.x + n.w > r.x - 1 && n.y < r.y + r.h + 1 && n.y + n.h > r.y - 1)
    let parts: Part[] = [box]
    if (hits(box)) {
      const top = Math.min(...list.map((n) => n.y))
      parts = list.map((n) => {
        const up = Math.abs(n.y - top) < 1 ? 27 : 12
        let [px0, py0, px1, py1] = [Math.max(2, n.x - 12), Math.max(2, n.y - up), Math.min(W - 2, n.x + n.w + 12), n.y + n.h + 12]
        // Its sheet stops short of any node that is not in the group (2 px clear of it): the side that costs the least of it.
        for (const f of foreign) {
          if (!(f.x < px1 && f.x + f.w > px0 && f.y < py1 && f.y + f.h > py0)) continue
          const trims = [
            { ok: f.x >= n.x + n.w - 0.5, lost: (px1 - (f.x - 2)) * (py1 - py0), set: () => (px1 = f.x - 2) },
            { ok: f.x + f.w <= n.x + 0.5, lost: (f.x + f.w + 2 - px0) * (py1 - py0), set: () => (px0 = f.x + f.w + 2) },
            { ok: f.y >= n.y + n.h - 0.5, lost: (py1 - (f.y - 2)) * (px1 - px0), set: () => (py1 = f.y - 2) },
            { ok: f.y + f.h <= n.y + 0.5, lost: (f.y + f.h + 2 - py0) * (px1 - px0), set: () => (py0 = f.y + f.h + 2) },
          ].filter((t) => t.ok)
          trims.sort((a, b) => a.lost - b.lost)[0]?.set()
        }
        return { x: r1(px0), y: r1(py0), w: r1(px1 - px0), h: r1(py1 - py0), member: true }
      })
      // The nearest of the others joins each (a minimum spanning tree over the gaps between them), where nothing is in the way.
      const gap = (a: Part, b: Part) => ({ gx: Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)), gy: Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)) })
      const joined = new Set([0])
      const members = parts.slice()
      while (joined.size < members.length) {
        let best: { a: number; b: number; d: number } | undefined
        for (const a of joined) for (let b = 0; b < members.length; b++) if (!joined.has(b)) {
          const g = gap(members[a]!, members[b]!)
          const d = Math.hypot(g.gx, g.gy)
          if (!best || d < best.d) best = { a, b, d }
        }
        joined.add(best!.b)
        const [pa, pb] = [members[best!.a]!, members[best!.b]!]
        const g = gap(pa, pb)
        let bridge: { x: number; y: number; w: number; h: number } | undefined
        if (g.gx === 0 && g.gy > 0) {
          const [lo, hi] = [Math.max(pa.x, pb.x) + 9, Math.min(pa.x + pa.w, pb.x + pb.w) - 9]
          const [upper, lower] = pa.y < pb.y ? [pa, pb] : [pb, pa]
          if (hi - lo >= 8) bridge = { x: lo, y: upper.y + upper.h - 1, w: hi - lo, h: lower.y - upper.y - upper.h + 2 }
        } else if (g.gy === 0 && g.gx > 0) {
          const [lo, hi] = [Math.max(pa.y, pb.y) + 9, Math.min(pa.y + pa.h, pb.y + pb.h) - 9]
          const [left, right] = pa.x < pb.x ? [pa, pb] : [pb, pa]
          if (hi - lo >= 8) bridge = { x: left.x + left.w - 1, y: lo, w: right.x - left.x - left.w + 2, h: hi - lo }
        }
        if (bridge && !hits(bridge)) parts.push({ x: r1(bridge.x), y: r1(bridge.y), w: r1(bridge.w), h: r1(bridge.h), member: false })
      }
    }
    const [hx0, hy0, hx1, hy1] = [Math.min(...parts.map((r) => r.x)), Math.min(...parts.map((r) => r.y)), Math.max(...parts.map((r) => r.x + r.w)), Math.max(...parts.map((r) => r.y + r.h))]
    const widest = Math.max(...parts.filter((r) => r.member).map((r) => r.w))
    // Its name is placed once the arrows are (below): the top left until something runs through it.
    return { name, tone: GROUND, parts, nameFit: fit(name, EDGE + 0.5, widest - 28), lx: r1(box.x + 14), ly: r1(box.y + 18), anchor: 'start' as const, patched: false, x: r1(hx0), y: r1(hy0), w: r1(hx1 - hx0), h: r1(hy1 - hy0) }
  })

  // ── Routes: directed edges with Bezier curves and drawn arrowheads ──
  const minTop = Math.min(...placed.map((n) => n.y))
  const maxRight = Math.max(...placed.map((n) => n.x + n.w))
  const maxBottom = Math.max(...placed.map((n) => n.y + n.h))
  const outs: number[][] = Array.from({ length: rawNodes.length }, () => [])
  const ins: number[][] = Array.from({ length: rawNodes.length }, () => [])
  rawEdges.forEach((e, i) => {
    outs[e.from]!.push(i)
    ins[e.to]!.push(i)
  })

  type Step = { to: Pt; c0?: Pt; c1?: Pt }
  interface Route {
    from: Pt
    steps: Step[]
  }
  const n2 = (v: number) => Math.round(v * 100) / 100
  const pathOf = (r: Route) => `M${n2(r.from[0])} ${n2(r.from[1])}${r.steps.map((st) => (st.c0 && st.c1 ? `C${n2(st.c0[0])} ${n2(st.c0[1])} ${n2(st.c1[0])} ${n2(st.c1[1])} ${n2(st.to[0])} ${n2(st.to[1])}` : `L${n2(st.to[0])} ${n2(st.to[1])}`)).join('')}`
  /** Points along a route, close enough to tell whether it touches a node. */
  const pointsOf = (r: Route): Pt[] => {
    const out: Pt[] = [r.from]
    let at = r.from
    for (const st of r.steps) {
      for (let k = 1; k <= 48; k++) {
        const t = k / 48
        const u = 1 - t
        out.push(st.c0 && st.c1 ? [u ** 3 * at[0] + 3 * u * u * t * st.c0[0] + 3 * u * t * t * st.c1[0] + t ** 3 * st.to[0], u ** 3 * at[1] + 3 * u * u * t * st.c0[1] + 3 * u * t * t * st.c1[1] + t ** 3 * st.to[1]] : [at[0] + (st.to[0] - at[0]) * t, at[1] + (st.to[1] - at[1]) * t])
      }
      at = st.to
    }
    return out
  }
  /** A path through straight runs with its corners rounded: by `r`, never more than half of a run. */
  const rounded = (corners: Pt[], r: number): Route => {
    const pts = corners.filter((p, k) => k === 0 || Math.hypot(p[0] - corners[k - 1]![0], p[1] - corners[k - 1]![1]) > 0.5)
    const steps: Step[] = []
    for (let k = 1; k < pts.length - 1; k++) {
      const [p0, p1, p2] = [pts[k - 1]!, pts[k]!, pts[k + 1]!]
      const [l0, l1] = [Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), Math.hypot(p2[0] - p1[0], p2[1] - p1[1])]
      const rr = Math.min(r, l0 / 2, l1 / 2)
      steps.push({ to: [p1[0] - ((p1[0] - p0[0]) / l0) * rr, p1[1] - ((p1[1] - p0[1]) / l0) * rr] }, { c0: p1, c1: p1, to: [p1[0] + ((p2[0] - p1[0]) / l1) * rr, p1[1] + ((p2[1] - p1[1]) / l1) * rr] })
    }
    steps.push({ to: pts[pts.length - 1]! })
    return { from: pts[0]!, steps }
  }
  const touches = (r: Route, a: PlacedDiagramNode, b: PlacedDiagramNode) => {
    const pts = pointsOf(r)
    return placed.some((n) => n !== a && n !== b && pts.some(([x, y]) => x > n.x - 3 && x < n.x + n.w + 3 && y > n.y - 3 && y < n.y + n.h + 3))
  }

  // Where the gaps between rows are (a column of nodes that wraps into sub-rows keeps a gap between them).
  const gapBelow = (n: PlacedDiagramNode) => ((bands[bandOf[n.i]!]?.to ?? n.y + n.h) + (bands[bandOf[n.i]! + 1]?.from ?? (bands[bandOf[n.i]!]?.to ?? n.y + n.h) + 16)) / 2
  const gapAbove = (n: PlacedDiagramNode) => ((bands[bandOf[n.i]! - 1]?.to ?? (bands[bandOf[n.i]!]?.from ?? n.y) - 16) + (bands[bandOf[n.i]!]?.from ?? n.y)) / 2

  const missing: Room = { top: 0, left: 0, right: 0 }
  let reach = 0
  /**
   * The arrows that went around, on which side and over which layers (and, in a row, how far out; in a column, how much
   * room they take beside the nodes, their words included): the next that nests over them goes further out.
   */
  const taken: { side: string; from: number; to: number; lift: number; room: number }[] = []
  /** The rails the arrows that skip rows took on the right: what the feedback arrows go outside of. */
  const rightRails: number[] = []
  const routed = new Map<number, PlacedDiagramEdge>()
  /** What each routed arrow is, as segments in a grid (made once, asked by every arrow that has to choose its side). */
  const segmentsKept = new Map<number, Segments>()

  // First the arrows that go forward, the short ones before the long: one that has a node in its way goes around the
  // nodes — over them in a row (under, when the feedback arrows already take the top), down the nearer free side in a
  // column — and a longer one that nests over a shorter goes further out.
  rawEdges
    .map((e, i) => ({ e, i, span: placed[e.to]!.layer - placed[e.from]!.layer }))
    .filter(({ i, span }) => !back[i]! && span > 0)
    .sort((x, y) => x.span - y.span)
    .forEach(({ e, i }) => {
      const a = placed[e.from]!
      const b = placed[e.to]!
      const labelW = e.label ? Math.min(textWidth(e.label, EDGE), 150) : 0
      let route: Route
      let tip: Pt
      let dirOut: Pt
      let [mx, my]: [number, number] = [0, 0]
      let around: PlacedDiagramEdge['around']
      if (dir === 'LR') {
        const [ax, bx] = [a.x + a.w, b.x - 1]
        const [x0, x1] = [cols[a.layer]!.to, cols[b.layer]!.from]
        const mid = (x0 + x1) / 2
        // Out of its own row to the edge of its column, across, and into the next one: never over a neighbour's corner.
        route = { from: [ax, a.cy], steps: [...(x0 - ax > 0.5 ? [{ to: [x0, a.cy] as Pt }] : []), { c0: [mid, a.cy], c1: [mid, b.cy], to: [x1, b.cy] }, ...(bx - x1 > 0.5 ? [{ to: [bx, b.cy] as Pt }] : [])] }
        tip = [bx, b.cy]
        dirOut = [1, 0]
        ;[mx, my] = [mid, (a.cy + b.cy) / 2]
        if (touches(route, a, b)) {
          around = hasBack ? 'below' : 'above'
          // A lane further out than any it nests over, with room between for the label of the one inside.
          const nested = taken.filter((t) => t.side === around && t.from < b.layer && t.to > a.layer)
          const lift = Math.max(16, ...nested.map((t) => t.lift + (around === 'above' ? 15 : 17)))
          taken.push({ side: around, from: a.layer, to: b.layer, lift, room: 0 })
          const laneY = around === 'above' ? minTop - lift : maxBottom + lift
          // The tidy way: out of the node's own top (or bottom) and into the target's the same way, as a feedback arrow
          // goes, so that it shares no stretch with the plain arrows nor crosses their labels. With a node over that
          // place, out of the gaps beside the columns instead, which no node is ever in.
          const [pa, pb]: [Pt, Pt] = around === 'above' ? [[a.cx, a.y], [b.cx, b.y - 1]] : [[a.cx, a.y + a.h], [b.cx, b.y + b.h + 1]]
          const tidy = rounded([pa, [a.cx, laneY], [b.cx, laneY], pb], 10)
          if (!touches(tidy, a, b)) {
            route = tidy
            tip = pb
            dirOut = [0, around === 'above' ? 1 : -1]
            mx = (a.cx + b.cx) / 2
          } else {
            const gx0 = (cols[a.layer]!.to + (cols[a.layer + 1]?.from ?? cols[a.layer]!.to)) / 2
            const gx1 = ((cols[b.layer - 1]?.to ?? cols[b.layer]!.from) + cols[b.layer]!.from) / 2
            route = rounded([[ax, a.cy], [gx0, a.cy], [gx0, laneY], [gx1, laneY], [gx1, b.cy], [bx, b.cy]], 10)
            mx = (gx0 + gx1) / 2
          }
          my = laneY
          // The room the lane needs over (or under) the row for the words written on it.
          if (around === 'above') missing.top = Math.max(missing.top, Math.ceil(3 - (e.label ? laneY - 13 : laneY - 3)))
          else reach = Math.max(reach, laneY + (e.label ? 17 : 4))
        }
      } else {
        const [ay, by] = [a.y + a.h, b.y - 1]
        // Down out of its own place to the bottom of its row, across the gap, and into the next row: never over a
        // neighbour taller than itself.
        const [y0, y1] = [bands[bandOf[a.i]!]?.to ?? ay, bands[bandOf[b.i]!]?.from ?? by]
        const mid = (y0 + y1) / 2
        route = { from: [a.cx, ay], steps: [...(y0 - ay > 0.5 ? [{ to: [a.cx, y0] as Pt }] : []), { c0: [a.cx, mid], c1: [b.cx, mid], to: [b.cx, y1] }, ...(by - y1 > 0.5 ? [{ to: [b.cx, by] as Pt }] : [])] }
        tip = [b.cx, by]
        dirOut = [0, 1]
        ;[mx, my] = [(a.cx + b.cx) / 2, mid]
        if (touches(route, a, b)) {
          // Round the nodes it skips, on whichever side is nearer and crosses nothing: the left margin or the right of the rows
          // between the two (and of the two themselves). Out of the node's own side and into the target's, sharing nothing
          // with the plain arrows; with a neighbour in the way, out of the gaps between the rows instead.
          const [lo, hi] = [Math.min(a.y, b.y), Math.max(a.y + a.h, b.y + b.h)]
          const rows = placed.filter((n) => n.y < hi + 1 && n.y + n.h > lo - 1)
          const [leftOf, rightOf] = [Math.min(...rows.map((n) => n.x)), Math.max(...rows.map((n) => n.x + n.w))]
          const [gy0, gy1] = [gapBelow(a), gapAbove(b)]
          // How far out the rails it nests over already are: each takes 12 px, and its words (written on its outer side,
          // where nothing but the rails further out runs) their width more, so a rail outside it never runs through them.
          const outward = (side: 'left' | 'right') => taken.filter((t) => t.side === side && t.from < b.layer && t.to > a.layer).reduce((n, t) => n + t.room, 0)
          const room = 12 + (labelW ? labelW + 10 : 0)
          // (Sampled every 8 px: enough to tell whether two arrows cross.)
          const others = [...routed.values()].map((o) => {
            let seg = segmentsKept.get(o.i)
            if (!seg) segmentsKept.set(o.i, (seg = segmentsOf(densePath(o.d, 8))))
            return seg
          })
          type Way = { side: 'left' | 'right'; route: Route; tip: Pt; dirOut: Pt; rail: number; my: number; cost: number; fits: boolean }
          const ways: Way[] = []
          for (const side of ['left', 'right'] as const) {
            const sign = side === 'left' ? -1 : 1
            const wanted = side === 'left' ? leftOf - 12 - outward(side) : rightOf + 12 + outward(side)
            // Never off the sheet: with no room left the rails of a crowd of nested arrows share the margin.
            const rail = side === 'left' ? Math.max(4, wanted) : Math.min(W - 4, wanted)
            const fits = side === 'left' ? wanted >= 4 : wanted <= W - 4
            const [pa, pb]: [Pt, Pt] = side === 'left' ? [[a.x, a.cy], [b.x - 1, b.cy]] : [[a.x + a.w, a.cy], [b.x + b.w + 1, b.cy]]
            const tidy = rounded([pa, [rail, a.cy], [rail, b.cy], pb], 9)
            const gaps = rounded([[a.cx, ay], [a.cx, gy0], [rail, gy0], [rail, gy1], [b.cx, gy1], [b.cx, by]], 9)
            const options: [Route, Pt, Pt, number, number][] = [[tidy, pb, [-sign, 0], (a.cy + b.cy) / 2, 0], [gaps, [b.cx, by], [0, 1], (gy0 + gy1) / 2, 14]]
            for (const [r, t, dOut, my2, extra] of options) {
              if (touches(r, a, b)) continue
              const pts = densePath(pathOf(r), 8)
              // Crossing another arrow costs a great deal; the way round, little; the left is the margin the rails have always used.
              ways.push({ side, route: r, tip: t, dirOut: dOut, rail, my: my2, fits, cost: others.reduce((n, o) => n + crossings(pts, o), 0) * 40 + pts.length * 0.05 + extra + (side === 'right' ? 1 : 0) })
              break
            }
          }
          const pick = ways.filter((w) => w.fits).sort((p, q) => p.cost - q.cost)[0] ?? ways.sort((p, q) => p.cost - q.cost)[0]
          if (pick) {
            around = pick.side
            ;({ route, tip, dirOut, my } = pick)
            mx = pick.rail
            // The room the sheet lacks beside the rail, for the arrow and its words (the layout makes it: layoutDiagram).
            const need = pick.side === 'left' ? leftOf - 12 - outward('left') : rightOf + 12 + outward('right')
            taken.push({ side: pick.side, from: a.layer, to: b.layer, lift: 0, room })
            if (pick.side === 'right') rightRails.push(pick.rail)
            if (pick.side === 'left') missing.left = Math.max(missing.left, Math.ceil(2 * ((labelW ? 10 + labelW : 4) - need)))
            else missing.right = Math.max(missing.right, Math.ceil(need + (labelW ? 10 + labelW : 4) - (W - 4)))
          } else {
            // Nothing is clear: the left margin, as before, whatever it crosses.
            around = 'left'
            const rail = Math.max(4, leftOf - 12 - outward('left'))
            taken.push({ side: 'left', from: a.layer, to: b.layer, lift: 0, room })
            route = rounded([[a.x, a.cy], [rail, a.cy], [rail, b.cy], [b.x - 1, b.cy]], 9)
            tip = [b.x - 1, b.cy]
            dirOut = [1, 0]
            my = (a.cy + b.cy) / 2
            mx = rail
            missing.left = Math.max(missing.left, Math.ceil(2 * ((labelW ? 10 + labelW : 4) - (leftOf - 12))))
          }
        }
      }
      routed.set(i, {
        i,
        from: e.from,
        to: e.to,
        label: e.label,
        // Where its words go is decided once every line is drawn (placeWords, below).
        labelFit: undefined,
        dashed: e.dashed,
        back: false,
        d: pathOf(route),
        arrow: chevronPath(tip[0], tip[1], dirOut[0], dirOut[1]),
        mx: r1(mx),
        my: r1(my),
        lx: r1(mx),
        ly: r1(my - 4),
        anchor: 'middle',
        ...(around ? { around } : {}),
      })
    })

  // Feedback (and edges inside a layer): an arrow that goes back never runs through a node, the one it leaves and the one
  // it enters included. In a row, the arc over everything, as it has always gone, while nothing stands over the places
  // it leaves and enters; else a lane over the row (under it, when that is all that is clear), out of the node's top or
  // of the gap beside its column. In a column, the outer rail on the side the node it leaves has to itself: out of its
  // own side when nothing stands between it and the margin («Se corrige», on the left, goes up the left rail into the
  // diamond's left point), else out of the gap under its row; into the target's side, or out of the gap by its row.
  // Every rail is outside the rails it nests over, its words on its outer side, as the forward ones are.
  /** Whether a route runs through no node: none at all, and neither of its own two but where it touches their edge. */
  const clear = (r: Route, a: PlacedDiagramNode, b: PlacedDiagramNode) => {
    const pts = pointsOf(r)
    return !placed.some((n) => {
      const pad = n === a || n === b ? -2 : 3
      return pts.some(([x, y]) => x > n.x - pad && x < n.x + n.w + pad && y > n.y - pad && y < n.y + n.h + pad)
    })
  }
  const segmentsOfRouted = () =>
    [...routed.values()].map((o) => {
      let seg = segmentsKept.get(o.i)
      if (!seg) segmentsKept.set(o.i, (seg = segmentsOf(densePath(o.d, 8))))
      return seg
    })
  /** In a row, the gap beside a node's column, on its left or its right (the margin, beside the first and the last). */
  const besideColumn = (n: PlacedDiagramNode, side: 'left' | 'right') => {
    const col = cols[n.layer]!
    if (side === 'left') return cols[n.layer - 1] ? (cols[n.layer - 1]!.to + col.from) / 2 : Math.max(3, col.from - 7)
    return cols[n.layer + 1] ? (col.to + cols[n.layer + 1]!.from) / 2 : Math.min(W - 3, col.to + 7)
  }
  type Leg = { pts: Pt[]; cost: number }
  type Arrival = Leg & { tip: Pt; dir: Pt }
  rawEdges.forEach((e, i) => {
    if (routed.has(i)) return
    const a = placed[e.from]!
    const b = placed[e.to]!
    const labelW = e.label ? Math.min(textWidth(e.label, EDGE), 150) : 0
    const [loL, hiL] = [Math.min(a.layer, b.layer), Math.max(a.layer, b.layer)]
    const others = segmentsOfRouted()
    let d: string | undefined
    let arrow = ''
    let [mx, my] = [0, 0]
    let around: PlacedDiagramEdge['around']
    const ways: { route: Route; tip: Pt; dir: Pt; cost: number; fits: boolean; side: 'above' | 'below' | 'left' | 'right' | 'near'; rail: number; mx: number; my: number }[] = []
    const consider = (side: (typeof ways)[number]['side'], rail: number, fits: boolean, exits: Leg[], arrivals: Arrival[], prefer: number, at: (r: Route) => [number, number]) => {
      for (const ex of exits) {
        for (const ar of arrivals) {
          const corners = [...ex.pts, ...ar.pts].filter((p, k, all) => k === 0 || Math.hypot(p[0] - all[k - 1]![0], p[1] - all[k - 1]![1]) > 0.5)
          // A way that turns back on itself (out to the rail and back along the same gap) is no way.
          if (corners.some((p, k) => k > 1 && turnsBack(corners[k - 2]!, corners[k - 1]!, p))) continue
          const r = rounded(corners, 9)
          if (!clear(r, a, b)) continue
          const pts = densePath(pathOf(r), 8)
          const [wx, wy] = at(r)
          ways.push({ route: r, tip: ar.tip, dir: ar.dir, side, rail, fits, mx: wx, my: wy, cost: others.reduce((n, o) => n + crossings(pts, o), 0) * 40 + pts.length * 0.05 + ex.cost + ar.cost + prefer })
        }
      }
    }
    // Two nodes of one layer side by side with nothing between them: a short arrow from the one to the other.
    if (a.layer === b.layer) {
      const across = dir === 'TD'
      const ahead = across ? b.cx > a.cx : b.cy > a.cy
      const from: Pt = across ? [ahead ? a.x + a.w : a.x, a.cy] : [a.cx, ahead ? a.y + a.h : a.y]
      const tip: Pt = across ? [ahead ? b.x - 1 : b.x + b.w + 1, b.cy] : [b.cx, ahead ? b.y - 1 : b.y + b.h + 1]
      const mid = across ? (from[0] + tip[0]) / 2 : (from[1] + tip[1]) / 2
      const pts: Pt[] = across ? [from, [mid, from[1]], [mid, tip[1]], tip] : [from, [from[0], mid], [tip[0], mid], tip]
      consider('near', 0, true, [{ pts, cost: 0 }], [{ pts: [], tip, dir: across ? [ahead ? 1 : -1, 0] : [0, ahead ? 1 : -1], cost: 0 }], 0, () => [(from[0] + tip[0]) / 2, (from[1] + tip[1]) / 2])
    }
    if (dir === 'LR') {
      // The arc over everything, as before, when nothing stands over where it leaves or where it enters.
      const [x0, y0, x1, y1] = [a.cx, a.y, b.cx, b.y - 1]
      const arch = Math.max(8, minTop - 22)
      if (clear({ from: [x0, y0], steps: [{ c0: [x0, arch], c1: [x1, arch], to: [x1, y1] }] }, a, b)) {
        d = cubicPath(x0, y0, x0, arch, x1, arch, x1, y1)
        arrow = chevronPath(x1, y1, 0, 1)
        ;[mx, my] = [r1((x0 + x1) / 2), r1(arch + 6)]
      } else {
        for (const side of ['above', 'below'] as const) {
          const nested = taken.filter((t) => t.side === side && t.from <= hiL && t.to >= loL)
          const lift = Math.max(16, ...nested.map((t) => t.lift + (side === 'above' ? 15 : 17)))
          const lane = side === 'above' ? minTop - lift : maxBottom + lift
          const [aEdge, bEdge, down] = side === 'above' ? [a.y, b.y - 1, 1] : [a.y + a.h, b.y + b.h + 1, -1]
          const exits: Leg[] = [
            { pts: [[a.cx, aEdge], [a.cx, lane]], cost: 0 },
            ...(['left', 'right'] as const).map((s, k) => ({ pts: [[s === 'left' ? a.x : a.x + a.w, a.cy], [besideColumn(a, s), a.cy], [besideColumn(a, s), lane]] as Pt[], cost: 12 + 2 * k })),
          ]
          const arrivals: Arrival[] = [
            { pts: [[b.cx, lane], [b.cx, bEdge]], tip: [b.cx, bEdge], dir: [0, down], cost: 0 },
            ...(['right', 'left'] as const).map((s, k) => {
              const tip: Pt = s === 'left' ? [b.x - 1, b.cy] : [b.x + b.w + 1, b.cy]
              return { pts: [[besideColumn(b, s), lane], [besideColumn(b, s), b.cy], tip] as Pt[], tip, dir: [s === 'left' ? 1 : -1, 0] as Pt, cost: 12 + 2 * k }
            }),
          ]
          consider(side, lane, true, exits, arrivals, side === 'below' ? 6 : 0, () => [(a.cx + b.cx) / 2, lane])
        }
      }
    } else {
      const [lo, hi] = [Math.min(a.y, b.y), Math.max(a.y + a.h, b.y + b.h)]
      const rows = placed.filter((n) => n.y < hi + 1 && n.y + n.h > lo - 1)
      const [leftOf, rightOf] = [Math.min(...rows.map((n) => n.x)), Math.max(...rows.map((n) => n.x + n.w))]
      const outward = (side: 'left' | 'right') => taken.filter((t) => t.side === side && t.from <= hiL && t.to >= loL).reduce((n, t) => n + t.room, 0)
      for (const side of ['right', 'left'] as const) {
        const sign = side === 'left' ? -1 : 1
        const wanted = side === 'left' ? leftOf - 12 - outward(side) : rightOf + 12 + outward(side)
        // Never off the sheet: with no room left the rails of a crowd of nested arrows share the margin.
        const rail = side === 'left' ? Math.max(4, wanted) : Math.min(W - 4, wanted)
        const fits = side === 'left' ? wanted >= 4 : wanted <= W - 4
        const [below, above] = [gapBelow(a), gapAbove(a)]
        const exits: Leg[] = [
          { pts: [side === 'left' ? [a.x, a.cy] : [a.x + a.w, a.cy], [rail, a.cy]], cost: 0 },
          { pts: [[a.cx, a.y + a.h], [a.cx, below], [rail, below]], cost: 14 },
          { pts: [[a.cx, a.y], [a.cx, above], [rail, above]], cost: 16 },
        ]
        const bSide: Pt = side === 'left' ? [b.x - 1, b.cy] : [b.x + b.w + 1, b.cy]
        const arrivals: Arrival[] = [
          { pts: [[rail, b.cy], bSide], tip: bSide, dir: [-sign, 0], cost: 0 },
          { pts: [[rail, gapBelow(b)], [b.cx, gapBelow(b)], [b.cx, b.y + b.h + 1]], tip: [b.cx, b.y + b.h + 1], dir: [0, -1], cost: 14 },
          { pts: [[rail, gapAbove(b)], [b.cx, gapAbove(b)], [b.cx, b.y - 1]], tip: [b.cx, b.y - 1], dir: [0, 1], cost: 16 },
        ]
        // The forward arrows that skip rows keep to the left first; the feedback ones, to the right.
        consider(side, rail, fits, exits, arrivals, side === 'left' ? 1 : 0, () => [rail, (a.cy + b.cy) / 2])
      }
    }
    if (d === undefined) {
      const pick = ways.filter((w) => w.fits).sort((p, q) => p.cost - q.cost)[0] ?? ways.sort((p, q) => p.cost - q.cost)[0]
      if (pick) {
        d = pathOf(pick.route)
        arrow = chevronPath(pick.tip[0], pick.tip[1], pick.dir[0], pick.dir[1])
        ;[mx, my] = [r1(pick.mx), r1(pick.my)]
        around = pick.side === 'near' ? undefined : pick.side
        if (pick.side === 'near') {
          // Between two neighbours: no rail, no room to make.
        } else if (pick.side === 'above' || pick.side === 'below') {
          const nested = taken.filter((t) => t.side === pick.side && t.from <= hiL && t.to >= loL)
          taken.push({ side: pick.side, from: loL, to: hiL, lift: Math.max(16, ...nested.map((t) => t.lift + (pick.side === 'above' ? 15 : 17))), room: 0 })
          if (pick.side === 'above') missing.top = Math.max(missing.top, Math.ceil(3 - (e.label ? pick.rail - 13 : pick.rail - 3)))
          else reach = Math.max(reach, pick.rail + (e.label ? 17 : 4))
        } else {
          const room = 12 + (labelW ? labelW + 10 : 0)
          taken.push({ side: pick.side, from: loL, to: hiL, lift: 0, room })
          if (pick.side === 'right') rightRails.push(pick.rail)
          // The room the sheet lacks beside the rail, for the arrow and its words on its outer side: on the left all of them
          // (as a forward rail asks); on the right half, since the right margin keeps room for a feedback arrow's words
          // already (padRight) and they may stand across their own rail. The layout makes it (layoutDiagram).
          if (pick.side === 'left') missing.left = Math.max(missing.left, Math.ceil(2 * ((labelW ? 10 + labelW : 4) - pick.rail)))
          else missing.right = Math.max(missing.right, Math.ceil(pick.rail + (labelW ? 4 + labelW / 2 : 4) - (W - 4)))
        }
      } else {
        // Nothing is clear (it cannot happen while the gaps between rows and columns are free): the outer right margin.
        const backRail = Math.min(W - 8, Math.max(maxRight, ...rightRails) + 22)
        const [x0, y0, x1, y1] = [a.x + a.w, a.cy, b.x + b.w + 1, b.cy]
        d = cubicPath(x0, y0, backRail, y0, backRail, y1, x1, y1)
        arrow = chevronPath(x1, y1, -1, 0)
        ;[mx, my] = [r1(backRail - 6), r1((y0 + y1) / 2)]
      }
    }
    routed.set(i, { i, from: e.from, to: e.to, label: e.label, labelFit: undefined, dashed: e.dashed, back: true, d, arrow, mx, my, lx: mx, ly: r1(my - 4), anchor: 'middle', ...(around ? { around } : {}) })
  })
  const edges: PlacedDiagramEdge[] = rawEdges.map((_, i) => routed.get(i)!)

  // ── The words of the arrows: each where no other line runs through them ──
  // A decision (a node with several ways out) writes its words where each line leaves it, on its own line's side; every
  // other arrow, beside the middle of its way. Never over a node, over another arrow's words, or over another arrow's ink
  // (its own it may break: the words stand on a patch of paper); a place beside the line first, two lines or cut at a word
  // after; and left out, to the light and the table, only when there is no place at all.
  const decides = (e: PlacedDiagramEdge) => (outs[e.from]?.length ?? 0) >= 2
  const paths = edges.map((e) => densePath(e.d, 3))
  const polys = edges.map((e, k) => [...paths[k]!, ...densePath(e.arrow, 2)])
  const grid = new Map<number, { e: number; x: number; y: number }[]>()
  const cellOf = (x: number, y: number) => Math.floor(x / 12) * 4096 + Math.floor(y / 12)
  polys.forEach((pts, k) => pts.forEach(([x, y]) => {
    const key = cellOf(x, y)
    const cell = grid.get(key)
    if (cell) cell.push({ e: k, x, y })
    else grid.set(key, [{ e: k, x, y }])
  }))
  /** Whether another arrow's ink lies in `box` (the words of arrow `own` may break its own line, never another's). */
  const inked = (box: Box, own: number) => {
    for (let cx = Math.floor((box.x0 - 1.5) / 12); cx <= Math.floor((box.x1 + 1.5) / 12); cx++) {
      for (let cy = Math.floor((box.y0 - 1.5) / 12); cy <= Math.floor((box.y1 + 1.5) / 12); cy++) {
        for (const p of grid.get(cx * 4096 + cy) ?? []) if (p.e !== own && p.x > box.x0 - 1.5 && p.x < box.x1 + 1.5 && p.y > box.y0 - 1.5 && p.y < box.y1 + 1.5) return true
      }
    }
    return false
  }
  /** Whether another arrow runs along this one at `p` (two lines that share a stretch: words there would belong to both). */
  const shared = (p: Pt, own: number) => {
    for (let cx = Math.floor((p[0] - 3) / 12); cx <= Math.floor((p[0] + 3) / 12); cx++) {
      for (let cy = Math.floor((p[1] - 3) / 12); cy <= Math.floor((p[1] + 3) / 12); cy++) {
        for (const q of grid.get(cx * 4096 + cy) ?? []) if (q.e !== own && Math.hypot(q.x - p[0], q.y - p[1]) < 3) return true
      }
    }
    return false
  }
  const nodeBoxes: Box[] = placed.map((n) => ({ x0: n.x, y0: n.y, x1: n.x + n.w, y1: n.y + n.h }))
  const said: Box[] = []
  const heightNow = Math.max(64, ...placed.map((n) => n.y + n.h), ...groups.map((g) => g.y + g.h)) + padBottom
  const order = edges.map((_, k) => k).filter((k) => edges[k]!.label).sort((p, q) => Number(decides(edges[q]!)) - Number(decides(edges[p]!)) || textWidth(edges[q]!.label!, EDGE) - textWidth(edges[p]!.label!, EDGE) || p - q)
  for (const k of order) {
    const e = edges[k]!
    const pts = paths[k]!
    if (pts.length < 3) continue
    const want = decides(e) ? 0.3 : 0.5
    // The other ways out of the same decision: its words go on the outer side of its own line, away from them, so «sí» and «no»
    // are never between the two lines where either could be read as belonging to the other.
    const siblings = decides(e) ? (outs[e.from] ?? []).filter((o) => o !== k).flatMap((o) => (paths[o] ?? []).filter((_, j) => j % 3 === 0)) : []
    let best: { cost: number; lines: string[]; lx: number; ly: number; anchor: 'middle' | 'end' | 'start'; box: Box } | undefined
    for (const t of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.12, 0.88, 0.05, 0.95]) {
      const at = Math.min(pts.length - 2, Math.max(1, Math.round(t * (pts.length - 1))))
      const p = pts[at]!
      const [tx, ty] = [pts[at + 1]![0] - pts[at - 1]![0], pts[at + 1]![1] - pts[at - 1]![1]]
      const flat = Math.abs(tx) >= Math.abs(ty)
      const ambiguous = shared(p, k) ? 30 : 0
      // Down a rail that goes round the nodes, its words on its outer side: on the inner one they would stand between it and
      // the arrows of the nodes, and read as theirs.
      const [inner, outer] = e.around === 'left' ? [6, 0] : e.around === 'right' ? [0, 6] : [0, 1.5]
      for (const v of wordVariants(e.label!)) {
        const n = v.lines.length
        const sides: { anchor: 'middle' | 'end' | 'start'; lx: number; ly: number; side: number }[] = [
          { anchor: 'middle', lx: p[0], ly: p[1] - 4 - WORD_LH * (n - 1), side: flat ? 0 : 4 },
          { anchor: 'middle', lx: p[0], ly: p[1] + 15, side: flat ? 3 : 6 },
          { anchor: 'start', lx: p[0] + 8, ly: p[1] + 4 - (WORD_LH * (n - 1)) / 2, side: flat ? 9 : inner },
          { anchor: 'end', lx: p[0] - 8, ly: p[1] + 4 - (WORD_LH * (n - 1)) / 2, side: flat ? 9 : outer },
          { anchor: 'middle', lx: p[0], ly: p[1] + 4 - (WORD_LH * (n - 1)) / 2, side: flat ? 5 : 2 },
        ]
        for (const c of sides) {
          const box = wordsBox(c.lx, c.ly, c.anchor, v.lines)
          if (box.x0 < 1 || box.x1 > W - 1 || box.y0 < 1 || box.y1 > heightNow + 24) continue
          if (nodeBoxes.some((nb) => overlaps(box, nb, 1)) || said.some((o) => overlaps(box, o, 1)) || inked(box, k)) continue
          let cost = v.penalty + c.side + Math.abs(t - want) * 16 + ambiguous
          if (siblings.length) {
            const [bx, by] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2]
            cost -= Math.min(26, Math.min(...siblings.map(([x, y]) => Math.hypot(x - bx, y - by)))) * 0.45
          }
          if (!best || cost < best.cost) best = { cost, lines: v.lines, lx: c.lx, ly: c.ly, anchor: c.anchor, box }
        }
      }
    }
    if (best) {
      e.labelLines = best.lines
      e.labelFit = best.lines.join(' ')
      ;[e.lx, e.ly, e.anchor] = [r1(best.lx), r1(best.ly), best.anchor]
      // Its own line runs under the words: they need their patch of paper. Beside the line, none.
      e.patched = pts.some(([x, y]) => x > best!.box.x0 - 3 && x < best!.box.x1 + 3 && y > best!.box.y0 - 3 && y < best!.box.y1 + 3)
      said.push(best.box)
    }
  }
  // A lane or a rail whose words went below the rows asks the sheet for the room.
  for (const e of edges) if (e.labelLines) reach = Math.max(reach, wordsBox(e.lx, e.ly, e.anchor, e.labelLines).y1 + 2)

  // A group's name goes where the fewest arrows, words of arrows and nodes run through it: along the top of its field (the room
  // over its first row of members), else under it. Where something still does, the name is written on its patch of paper,
  // above the arrows, so that no arrow is ever drawn through a letter.
  const marks: Pt[] = polys.flat()
  for (const g of groups) {
    const w = textWidth(g.nameFit, EDGE + 0.5) * 0.96
    const spots: { lx: number; ly: number; anchor: 'start' | 'end'; pull: number }[] = []
    const top = Math.min(...g.parts.filter((r) => r.member).map((r) => r.y))
    for (const r of g.parts) {
      // Only over the first row of its members: the room the field leaves over them is where a name is written.
      if (!r.member || Math.abs(r.y - top) > 1) continue
      for (let dx = 12; dx + w <= r.w - 8; dx += 10) spots.push({ lx: r.x + dx, ly: r.y + 18, anchor: 'start', pull: (r.x + dx - g.x) * 0.012 })
      spots.push({ lx: r.x + r.w - 12, ly: r.y + 18, anchor: 'end', pull: 0.4 })
    }
    const bottom = Math.max(...g.parts.filter((r) => r.member).map((r) => r.y + r.h))
    const last = g.parts.filter((r) => r.member && Math.abs(r.y + r.h - bottom) < 1)[0]
    if (last) spots.push({ lx: last.x + 12, ly: last.y + last.h - 7, anchor: 'start', pull: 2 }, { lx: last.x + last.w - 12, ly: last.y + last.h - 7, anchor: 'end', pull: 2 })
    const cost = (c: (typeof spots)[number]) => {
      const box = { x0: (c.anchor === 'start' ? c.lx : c.lx - w) - 4, y0: c.ly - 14, x1: (c.anchor === 'start' ? c.lx + w : c.lx) + 4, y1: c.ly + 6 }
      // A node under the name hides it, an arrow only crosses it: the first costs a great deal more.
      const cells = new Set(marks.filter(([x, y]) => x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1).map(([x, y]) => `${Math.round(x / 4)}:${Math.round(y / 4)}`))
      return nodeBoxes.filter((nb) => overlaps(box, nb)).length * 100 + said.filter((o) => overlaps(box, o)).length * 10 + cells.size
    }
    const costs = spots.map((c) => cost(c) + c.pull)
    const best = costs.indexOf(Math.min(...costs))
    const at = spots[best]!
    ;[g.lx, g.ly, g.anchor] = [r1(at.lx), r1(at.ly), at.anchor]
    g.patched = cost(at) > 0
  }

  const maxY = Math.max(
    64,
    ...placed.map((n) => n.y + n.h),
    ...groups.map((g) => g.y + g.h),
  )
  const height = Math.ceil(Math.max(maxY + padBottom, reach + 4))
  return { layout: { W, H: height, dir, nodes: placed, edges, groups, layers, outs, ins }, missing }
}

export function layoutDiagram(c: DiagramChart, W: number): DiagramLayout {
  // A first pass finds out whether an arrow that goes around nodes needs more room outside them; a second gives it.
  // On the left it is never more than a third of the sheet: the nodes keep the rest, and a crowd of arrows crowds.
  const mostLeft = Math.floor(W * 0.3)
  let room: Room = { top: 0, left: 0, right: 0 }
  let out = build(c, W, room)
  for (let pass = 0; pass < 3 && (out.missing.top > 0 || (out.missing.left > 0 && room.left < mostLeft) || (out.missing.right > 0 && room.right < mostLeft)); pass++) {
    room = { top: room.top + out.missing.top, left: Math.min(mostLeft, room.left + out.missing.left), right: Math.min(mostLeft, room.right + out.missing.right) }
    out = build(c, W, room)
  }
  return out.layout
}
