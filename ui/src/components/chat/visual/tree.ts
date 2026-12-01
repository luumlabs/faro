import { cubicPath, textWidth, twoLines, wrapTwo } from './geometry.ts'
import type { Tone, TreeChart, TreeNode } from './types.ts'

/*
 * A hierarchy, mind map or org chart laid out as a drawn tree (chat/plot/Tree.tsx): pure arithmetic (no DOM, no React).
 * What branches is a blot of wash with its name; what ends a branch is only a name on a short line of ink; and the root is
 * not a box at all: its name in serif, as a title, with the brush of a title under it. It is a
 * column of names top-down on a wide sheet with few leaves, a mind map from left to right while its columns have room,
 * and, on a phone or when it is deep, an outline: one name to a row, each hung from its parent's thread. A name is
 * written in two lines before it is cut, and no letter is smaller than 11 px.
 */

export type TreeKind = 'root' | 'branch' | 'leaf'

export interface TreeFlatNode {
  i: number
  label: string
  subtitle?: string
  tone?: Tone
  depth: number
  parent: number | null
  children: number[]
  /** The whole of it, for the light and for the finger: a blot, or a leaf's name with its line. */
  x: number
  y: number
  w: number
  h: number
  cx: number
  cy: number
  /** A blot (a branch), only a name on its line (a leaf), or the root: its name as a title, with no box. */
  kind: TreeKind
  /** The name in at most two lines (cut with an ellipsis only when two are not enough), and the subtitle the same. */
  lines: string[]
  subLines: string[]
  /** The baseline of each line of the name, and of the subtitle. */
  base: number[]
  subBase: number[]
  /** A leaf's line: its two ends and its height, under the last line of its name. */
  rule?: { x0: number; x1: number; y: number }
  /** The root's brush, the one a title has (styles/bitacora.css .bt-label): the box it is painted in, under the last line of its name. */
  brush?: { x: number; y: number; w: number; h: number }
  /** Where the branch from its parent arrives. */
  ax: number
  ay: number
}

export interface TreeEdge {
  from: number
  to: number
  /** The child's depth: the nearer the root, the thicker the branch. */
  depth: number
  d: string
}

export interface TreeLayout {
  W: number
  H: number
  dir: 'TD' | 'LR'
  /** Hung from a thread, one to a row: a phone, or a tree too deep for columns. */
  outline: boolean
  maxDepth: number
  nodes: TreeFlatNode[]
  edges: TreeEdge[]
}

const MAX_NODES = 120
const MAX_DEPTH = 6
const r1 = (v: number) => Math.round(v * 10) / 10

/** The letters: a name (sans, medium), the root's (serif, a title), the subtitle, and the height of their lines. */
export const TREE = { label: 12, root: 14, sub: 11, line: 15, rootLine: 18, subLine: 13 } as const
/** A medium sans and a serif are a hair wider than the sans geometry.ts counts. */
const WEIGHT = 1.04
const SERIF = 1.07

interface RawFlat {
  i: number
  label: string
  subtitle?: string
  tone?: Tone
  depth: number
  parent: number | null
  children: number[]
  leaves: number
}

/** Flattens a tree safely (bounded depth and node count) and computes leaf spans for balanced placement. */
export function flattenTree(c: TreeChart): { nodes: RawFlat[]; maxDepth: number } {
  const nodes: RawFlat[] = []
  let maxDepth = 0
  const walk = (n: TreeNode | undefined, depth: number, parent: number | null): number | undefined => {
    if (!n || typeof n.label !== 'string' || !n.label.trim() || nodes.length >= MAX_NODES || depth > MAX_DEPTH) return undefined
    const i = nodes.length
    const item: RawFlat = {
      i,
      label: n.label.trim(),
      subtitle: typeof n.subtitle === 'string' && n.subtitle.trim() ? n.subtitle.trim() : undefined,
      tone: n.tone,
      depth,
      parent,
      children: [],
      leaves: 0,
    }
    nodes.push(item)
    if (depth > maxDepth) maxDepth = depth
    if (Array.isArray(n.children)) {
      for (const ch of n.children) {
        const ci = walk(ch, depth + 1, i)
        if (ci !== undefined) item.children.push(ci)
      }
    }
    return i
  }
  walk(c.root, 1, null)
  for (let i = nodes.length - 1; i >= 0; i--) {
    const nd = nodes[i]!
    nd.leaves = nd.children.length ? nd.children.reduce((s, ci) => s + nodes[ci]!.leaves, 0) : 1
  }
  return { nodes, maxDepth }
}

/**
 * The wash of a node, as one of Faro's tones (1 sea, 2 light, 3 rose): a tone she gave is the wash it has always meant
 * (good sea, warning and accent light, bad rose), loaded; every other branch is the same faint sea. A wash means a tone and
 * nothing else: no branch is told from another by its place, and the root carries none (its title has the brush of a title).
 */
export function treeTone(tone: Tone | undefined): number {
  if (tone === 'good') return 1
  if (tone === 'warning' || tone === 'accent') return 2
  if (tone === 'bad') return 3
  return 1
}

const kindOf = (n: RawFlat): TreeKind => (n.parent === null ? 'root' : n.children.length ? 'branch' : 'leaf')

interface Measured {
  lines: string[]
  sub: string[]
  /** The width of its widest line, in px. */
  tw: number
}

/** The letter size a name is written at (a title in serif for the root, a medium sans for the rest). */
const sizeFor = (kind: TreeKind) => (kind === 'root' ? TREE.root * SERIF : TREE.label * WEIGHT)

/** A name in the room it has, and its subtitle: each in two lines before a cut. */
function measure(n: RawFlat, kind: TreeKind, room: number): Measured {
  const size = sizeFor(kind)
  const r = Math.max(24, room)
  const lines = wrapTwo(n.label, size, r)
  const sub = n.subtitle ? wrapTwo(n.subtitle, TREE.sub, r) : []
  const tw = Math.max(...lines.map((l) => textWidth(l, size)), ...sub.map((l) => textWidth(l, TREE.sub)))
  return { lines, sub, tw }
}

/** The narrowest room (px of text) a node's words fit in without a cut: its two most even lines, or its longest word. */
function need(n: RawFlat, kind: TreeKind): number {
  const narrow = (text: string, size: number) => {
    const s = twoLines(text, size)
    return s.at ? s.width : s.whole
  }
  return Math.max(narrow(n.label, sizeFor(kind)), n.subtitle ? narrow(n.subtitle, TREE.sub) : 0)
}

/** The room a node's words would take on one line each. */
function want(n: RawFlat, kind: TreeKind): number {
  return Math.max(textWidth(n.label, sizeFor(kind)), n.subtitle ? textWidth(n.subtitle, TREE.sub) : 0)
}

const PAD = { root: { x: 12, y: 9 }, branch: { x: 10, y: 8 } } as const
const lineOf = (kind: TreeKind) => (kind === 'root' ? TREE.rootLine : TREE.line)
/** The room the root's brush takes between its name and its subtitle. */
const BRUSH_GAP = 5
/** What a leaf keeps either side of its name. */
const LEAF_PAD = 5

/** The size of what a node is drawn as: a blot round its words, or a leaf's name with its line (and a subtitle under it). */
function sizeOf(kind: TreeKind, m: Measured): { w: number; h: number } {
  if (kind === 'leaf') {
    const block = m.lines.length * TREE.line + 5 + m.sub.length * TREE.subLine + (m.sub.length ? 1 : 0)
    return { w: Math.ceil(m.tw) + LEAF_PAD * 2, h: Math.max(33, Math.ceil(block) + 10) }
  }
  const pad = PAD[kind]
  const block = m.lines.length * lineOf(kind) + m.sub.length * TREE.subLine + (kind === 'root' && m.sub.length ? BRUSH_GAP : 0)
  return { w: Math.ceil(m.tw) + pad.x * 2, h: Math.max(kind === 'root' ? 38 : 32, Math.ceil(block) + pad.y * 2) }
}

/** A node placed in its box, with where each line of its words stands and, for a leaf, its line. The branch arrives at (ax, ay). */
function put(n: RawFlat, kind: TreeKind, m: Measured, x: number, y: number, w: number, h: number, arrive: 'left' | 'top'): TreeFlatNode {
  const fs = kind === 'root' ? TREE.root : TREE.label
  const lh = lineOf(kind)
  const lines = m.lines.length
  const block = kind === 'leaf' ? lines * lh + 5 + m.sub.length * TREE.subLine + (m.sub.length ? 1 : 0) : lines * lh + m.sub.length * TREE.subLine + (kind === 'root' && m.sub.length ? BRUSH_GAP : 0)
  const top = y + (h - block) / 2
  const base = m.lines.map((_, k) => r1(top + (lh - fs) / 2 + 0.8 * fs + k * lh))
  let rule: TreeFlatNode['rule']
  let brush: TreeFlatNode['brush']
  let from = top + lines * lh
  if (kind === 'leaf') {
    const ry = r1(base[base.length - 1]! + 4.5)
    rule = { x0: r1(x), x1: r1(x + w), y: ry }
    from = ry + 5
  } else if (kind === 'root') {
    // The brush of a title: as wide as the name is written, a little out on both sides, under its last line.
    const tw = Math.max(...m.lines.map((l) => textWidth(l, sizeFor('root'))))
    brush = { x: r1(x + w / 2 - tw / 2 - 3), y: r1(base[base.length - 1]! + 2.9), w: r1(tw + 13), h: 8 }
    from += m.sub.length ? BRUSH_GAP : 0
  }
  const subBase = m.sub.map((_, k) => r1(from + (TREE.subLine - TREE.sub) / 2 + 0.8 * TREE.sub + k * TREE.subLine))
  const cx = x + w / 2
  const into = arrive === 'left' ? { ax: x, ay: rule ? rule.y : y + h / 2 } : { ax: cx, ay: kind === 'leaf' ? top - 3 : y }
  return {
    i: n.i,
    label: n.label,
    subtitle: n.subtitle,
    tone: n.tone,
    depth: n.depth,
    parent: n.parent,
    children: n.children,
    x: r1(x),
    y: r1(y),
    w: r1(w),
    h: r1(h),
    cx: r1(cx),
    cy: r1(y + h / 2),
    kind,
    lines: m.lines,
    subLines: m.sub,
    base,
    subBase,
    rule,
    brush,
    ax: r1(into.ax),
    ay: r1(into.ay),
  }
}

/** Lays out the tree cleanly for `W` px: top-down when compact and wide, left to right in columns, or as an outline. */
export function layoutTree(c: TreeChart, W: number): TreeLayout {
  const { nodes: raw, maxDepth } = flattenTree(c)
  if (!raw.length) return { W, H: 60, dir: 'LR', outline: false, maxDepth: 0, nodes: [], edges: [] }

  const kinds = raw.map(kindOf)
  const perLevel = new Array<number>(maxDepth + 1).fill(0)
  for (const n of raw) perLevel[n.depth] = (perLevel[n.depth] ?? 0) + 1
  const maxAtLevel = Math.max(...perLevel)
  const totalLeaves = raw[0]!.leaves
  const padX = 8
  const padY = 14
  const tdGapX = 14
  const tdSlotW = (W - padX * 2) / Math.max(1, totalLeaves)
  // Every leaf must fit its slot without a cut: its name in two lines, or its longest word.
  const slotFits = raw.every((n, i) => kinds[i] !== 'leaf' || need(n, 'leaf') + LEAF_PAD * 2 <= tdSlotW - tdGapX)
  const useTD = W >= 440 && maxDepth <= 4 && totalLeaves <= 5 && maxAtLevel <= 5 && tdSlotW - tdGapX >= 76 && slotFits

  const placed: TreeFlatNode[] = new Array(raw.length)
  const edges: TreeEdge[] = []

  if (useTD) {
    const gapX = tdGapX
    const gapY = 46
    const slotW = tdSlotW
    // First every node's width and the middle of its span; then the rows, as tall as their tallest.
    const cxs: number[] = []
    const sized: { m: Measured; w: number; h: number }[] = []
    const walk = (idx: number, leftSlot: number) => {
      const n = raw[idx]!
      const kind = kinds[idx]!
      const spanW = n.leaves * slotW
      const cx = padX + leftSlot * slotW + spanW / 2
      const pad = kind === 'leaf' ? LEAF_PAD : PAD[kind].x
      // A node over several leaves may be as wide as those leaves are together; one over a single slot, as the slot.
      const most = Math.max(76, Math.min(kind === 'leaf' ? 168 : 200, spanW - (n.leaves > 1 ? 8 : gapX)))
      const w0 = Math.max(kind === 'leaf' ? 40 : 74, Math.min(most, want(n, kind) + pad * 2))
      const m = measure(n, kind, w0 - pad * 2)
      const s = sizeOf(kind, m)
      cxs[idx] = cx
      sized[idx] = { m, w: Math.max(kind === 'leaf' ? 40 : 74, Math.min(w0, s.w)), h: s.h }
      let cursor = leftSlot
      for (const ch of n.children) {
        walk(ch, cursor)
        cursor += raw[ch]!.leaves
      }
    }
    walk(0, 0)
    const rowH = new Array<number>(maxDepth + 1).fill(0)
    raw.forEach((n, i) => (rowH[n.depth] = Math.max(rowH[n.depth]!, sized[i]!.h)))
    const rowY = new Array<number>(maxDepth + 1).fill(padY)
    for (let d = 2; d <= maxDepth; d++) rowY[d] = rowY[d - 1]! + rowH[d - 1]! + gapY
    raw.forEach((n, i) => {
      const s = sized[i]!
      const x = Math.max(padX, Math.min(W - padX - s.w, cxs[i]! - s.w / 2))
      const y = rowY[n.depth]! + (rowH[n.depth]! - s.h) / 2
      placed[i] = put(n, kinds[i]!, s.m, x, y, s.w, s.h, 'top')
    })
    for (const nd of placed) {
      for (const ci of nd.children) {
        const ch = placed[ci]!
        const [x0, y0, x1, y1] = [nd.cx, nd.y + nd.h, ch.ax, ch.ay]
        const my = (y0 + y1) / 2
        edges.push({ from: nd.i, to: ch.i, depth: ch.depth, d: cubicPath(x0, y0, x0, my, x1, my, x1, y1) })
      }
    }
    const H = Math.ceil(rowY[maxDepth]! + rowH[maxDepth]! + padY)
    return { W, H, dir: 'TD', outline: false, maxDepth, nodes: placed, edges }
  }

  // Columns from left to right while each has room for its blots without cutting a name (and the names at the end of
  // the branches have the rest); an outline, hung from threads, when they do not.
  const cols = Math.max(1, maxDepth)
  const usable = W - padX * 2
  const gaps = Math.max(0, cols - 1)
  const minGap = 16
  const blotCols = cols === 1 ? 1 : cols - 1
  /** The room each depth's blots must have at least (need) and would like (want), with their padding. */
  const lo = new Array<number>(cols + 1).fill(0)
  const hi = new Array<number>(cols + 1).fill(0)
  raw.forEach((n, i) => {
    const kind = kinds[i]!
    if (kind === 'leaf') return
    const pad = PAD[kind].x * 2
    lo[n.depth] = Math.max(lo[n.depth]!, Math.min(190, need(n, kind) + pad))
    hi[n.depth] = Math.max(hi[n.depth]!, Math.min(kind === 'root' ? 150 : 170, want(n, kind) + pad))
  })
  // What the names at the end need: where each leaf starts, its words must fit before the edge of the sheet.
  const leafNeed = (d: number) => Math.max(0, ...raw.flatMap((n, i) => (kinds[i] === 'leaf' && n.depth === d ? [need(n, 'leaf') + LEAF_PAD * 2] : [])))
  const widths = Array.from({ length: cols }, (_, k) => (k < blotCols ? Math.max(70, lo[k + 1]!) : 0))
  const xAt = (k: number, g: number) => padX + widths.slice(0, k).reduce((s, v) => s + v, 0) + g * k
  const fitsLR = cols <= 1 || Array.from({ length: cols }, (_, k) => k).every((k) => xAt(k, minGap) + leafNeed(k + 1) <= W - padX)

  if (!fitsLR) {
    const indent = Math.max(12, Math.min(22, Math.floor((usable - 130) / Math.max(1, cols - 1))))
    const rowGap = 4
    let y = padY
    const hang = (idx: number) => {
      const n = raw[idx]!
      const kind = kinds[idx]!
      const x = padX + (n.depth - 1) * indent
      const pad = kind === 'leaf' ? LEAF_PAD : PAD[kind].x
      const availW = Math.max(72, W - padX - x)
      const m = measure(n, kind, availW - pad * 2)
      const s = sizeOf(kind, m)
      const w = Math.min(availW, s.w)
      placed[idx] = put(n, kind, m, x, y, w, s.h, 'left')
      y += s.h + (kind === 'leaf' ? rowGap : rowGap + 2)
      for (const ci of n.children) hang(ci)
    }
    hang(0)
    for (const nd of placed) {
      for (const ci of nd.children) {
        const ch = placed[ci]!
        // Down the parent's thread, then into the child: the elbow every sibling shares its upright with.
        const x0 = Math.min(nd.x + 11, ch.x - 6)
        const y0 = nd.y + nd.h - 1
        edges.push({ from: nd.i, to: ch.i, depth: ch.depth, d: cubicPath(x0, y0, x0, ch.ay, x0, ch.ay, ch.ax - 1, ch.ay) })
      }
    }
    const maxY = placed.reduce((m, n) => Math.max(m, n.y + n.h), 60)
    return { W, H: Math.ceil(maxY + padY), dir: 'LR', outline: true, maxDepth, nodes: placed, edges }
  }

  // Room to spare: first a gap that lets a branch curve, then the blots as wide as their words would like; the names at
  // the end keep what is left.
  let gapX = 0
  if (gaps) {
    const spare = usable - widths.reduce((s, v) => s + v, 0) - gaps * minGap - (cols === 1 ? 0 : leafNeed(cols))
    gapX = minGap + Math.max(0, Math.min((cols <= 2 ? 34 : W >= 480 ? 26 : 20) - minGap, spare / gaps))
  }
  let spare = usable - widths.reduce((s, v) => s + v, 0) - gapX * gaps - (cols === 1 ? 0 : leafNeed(cols))
  for (let k = 0; k < blotCols && spare > 0; k++) {
    const room = Math.max(0, hi[k + 1]! - widths[k]!)
    const take = Math.min(room, spare / (blotCols - k))
    widths[k] = widths[k]! + take
    spare -= take
  }
  const xs: number[] = []
  let at = padX
  for (let k = 0; k < cols; k++) {
    xs.push(at)
    at += widths[k]! + gapX
  }

  // Every node's box first (a branch is as tall as its words, a leaf as its name with its line)...
  const sized: { m: Measured; w: number; h: number }[] = []
  raw.forEach((n, i) => {
    const kind = kinds[i]!
    const x = xs[n.depth - 1]!
    if (kind === 'leaf') {
      const m = measure(n, kind, W - padX - x - LEAF_PAD * 2)
      const s = sizeOf(kind, m)
      sized[i] = { m, w: Math.min(s.w, W - padX - x), h: s.h }
    } else {
      const col = widths[n.depth - 1]!
      const m = measure(n, kind, col - PAD[kind].x * 2)
      const s = sizeOf(kind, m)
      sized[i] = { m, w: Math.min(col, s.w), h: s.h }
    }
  })
  // ...then each leaf in the next row, each branch half way down its children (and never higher than the row it starts).
  const centre: number[] = []
  const bottom: number[] = []
  const rows = (idx: number, top: number) => {
    const n = raw[idx]!
    const s = sized[idx]!
    if (!n.children.length) {
      centre[idx] = top + s.h / 2
      bottom[idx] = top + s.h + 1
      return
    }
    let cursor = top
    for (const ci of n.children) {
      rows(ci, cursor)
      cursor = bottom[ci]!
    }
    const mid = (centre[n.children[0]!]! + centre[n.children.at(-1)!]!) / 2
    const lift = Math.max(0, top - (mid - s.h / 2))
    if (lift > 0) {
      const down = (k: number) => {
        centre[k] = centre[k]! + lift
        bottom[k] = bottom[k]! + lift
        raw[k]!.children.forEach(down)
      }
      n.children.forEach(down)
      cursor += lift
    }
    centre[idx] = mid + lift
    bottom[idx] = Math.max(cursor, centre[idx]! + s.h / 2) + 5
  }
  rows(0, padY)
  raw.forEach((n, i) => {
    const s = sized[i]!
    placed[i] = put(n, kinds[i]!, s.m, xs[n.depth - 1]!, centre[i]! - s.h / 2, s.w, s.h, 'left')
  })
  for (const nd of placed) {
    for (const ci of nd.children) {
      const ch = placed[ci]!
      const [x0, y0, x1, y1] = [nd.x + nd.w, nd.cy, ch.ax - 1, ch.ay]
      const mx = (x0 + x1) / 2
      edges.push({ from: nd.i, to: ch.i, depth: ch.depth, d: cubicPath(x0, y0, mx, y0, mx, y1, x1, y1) })
    }
  }
  const maxY = placed.reduce((m, n) => Math.max(m, n.y + n.h), 60)
  return { W, H: Math.ceil(maxY + padY), dir: 'LR', outline: false, maxDepth, nodes: placed, edges }
}

/** Every ancestor index from `idx` back to the root, plus `idx` itself. */
export function treePath(L: TreeLayout, idx: number): Set<number> {
  const path = new Set<number>()
  let cur: number | null = idx
  while (cur !== null && L.nodes[cur] && !path.has(cur)) {
    path.add(cur)
    cur = L.nodes[cur]!.parent
  }
  return path
}
