import { finite, list } from './plot.ts'
import type { FlowChart } from './types.ts'

/*
 * A flow (sankey), laid out (diseno-visuales.md §1.6, §2.8): where something comes from and where it goes, its names
 * in columns and its flows as water between them. Pure and deterministic: the same flow at the same width is the same
 * picture on every device, and what the light finds in it (chart-hits.ts) comes from these same numbers.
 *
 *   columns     each name stands one column after the furthest name that flows into it (the longest path)
 *   order       in a column, by where the names it comes from (then where it goes) stand: two passes, ties by the
 *               order they were written in, so the water crosses as little as it can
 *   heights     a name is as tall as what goes through it (the larger of what comes in and what goes out); every flow
 *               as wide at both ends as its value; each name keeps room for its words even when it is thin
 *   water       each flow is a band of two cubic curves between its two names: only M L C Z (it can be painted)
 *
 * The server already sums pairs written twice and refuses circles (server/src/tools/visual-schema.ts readFlow); here a
 * flow that arrives some other way is still drawn: what cannot be (no value, to itself, a circle back) is left out.
 */

export interface FlowModel {
  /** Every name, in the order it first appears. */
  names: string[]
  /** Each pair once, its value summed; never to itself, never back round a circle. */
  links: { from: number; to: number; value: number }[]
  /** Each name's column: one after the furthest name that flows into it. */
  col: number[]
  cols: number
  /** What comes into each name, what goes out of it, and the larger, which is how tall it is drawn. */
  into: number[]
  away: number[]
  value: number[]
}

/** A flow as it is drawn: its names, its pairs once each, its columns. */
export function flowModel(c: FlowChart): FlowModel {
  const names: string[] = []
  const index = new Map<string, number>()
  const id = (s: string) => {
    if (!index.has(s)) {
      index.set(s, names.length)
      names.push(s)
    }
    return index.get(s)!
  }
  const sums = new Map<string, { from: number; to: number; value: number }>()
  for (const l of list(c.links).slice(0, 400)) {
    if (!l || typeof l.from !== 'string' || typeof l.to !== 'string' || l.from === l.to || !finite(l.value) || !(l.value > 0)) continue
    const from = id(l.from)
    const to = id(l.to)
    const key = `${from}>${to}`
    const was = sums.get(key)
    if (was) was.value += l.value
    else sums.set(key, { from, to, value: l.value })
  }
  const n = names.length
  // A circle cannot be drawn: walking the names in order, a flow back to one still being walked is left out.
  const next: number[][] = names.map(() => [])
  for (const l of sums.values()) next[l.from]!.push(l.to)
  const state = new Array<0 | 1 | 2>(n).fill(0)
  const back = new Set<string>()
  for (let s = 0; s < n; s++) {
    if (state[s]) continue
    const stack: { at: number; k: number }[] = [{ at: s, k: 0 }]
    state[s] = 1
    while (stack.length) {
      const top = stack.at(-1)!
      const to = next[top.at]![top.k++]
      if (to === undefined) {
        state[top.at] = 2
        stack.pop()
      } else if (state[to] === 1) back.add(`${top.at}>${to}`)
      else if (state[to] === 0) {
        state[to] = 1
        stack.push({ at: to, k: 0 })
      }
    }
  }
  const links = [...sums.entries()].filter(([k]) => !back.has(k)).map(([, l]) => l)
  // Columns by the longest path (Kahn's order).
  const waiting = names.map(() => 0)
  for (const l of links) waiting[l.to]!++
  const out: number[][] = names.map(() => [])
  for (const l of links) out[l.from]!.push(l.to)
  const col = names.map(() => 0)
  const ready = names.map((_, i) => i).filter((i) => waiting[i] === 0)
  while (ready.length) {
    const i = ready.shift()!
    for (const j of out[i]!) {
      col[j] = Math.max(col[j]!, col[i]! + 1)
      if (--waiting[j]! === 0) ready.push(j)
    }
  }
  const into = names.map(() => 0)
  const away = names.map(() => 0)
  for (const l of links) {
    away[l.from]! += l.value
    into[l.to]! += l.value
  }
  return { names, links, col, cols: n ? Math.max(...col) + 1 : 0, into, away, value: names.map((_, i) => Math.max(into[i]!, away[i]!)) }
}

/** The measures of a flow: a name's ink is 3 px wide; names 10 px apart (4 when a column is crowded); a name's room for its words. */
export const FLOW = { nodeW: 3, gap: 10, tight: 4, line: 14, minH: 160, pad: 4 } as const

export interface FlowNode {
  name: string
  col: number
  value: number
  /** Where its ink stands: its left edge, its top and its bottom. */
  x: number
  y0: number
  y1: number
  /** The middle of the room it keeps: where its words are written. */
  mid: number
  /** Its words go to the left of its ink (the first column) or to its right, and fit in this many pixels. */
  side: 'left' | 'right'
  room: number
}

export interface FlowRibbon {
  /** Which of the model's links it is. */
  link: number
  from: number
  to: number
  value: number
  /** From the right edge of its source's ink to the left edge of its target's. */
  x0: number
  x1: number
  /** Its top at the source and at the target; it is `w` wide at both. */
  sy: number
  ty: number
  w: number
  /** The band, in cubic curves (M L C Z only). */
  d: string
  /** The tone of its water: the column it comes from (sea, light, rose, sand). */
  tone: number
}

export interface FlowLayout {
  W: number
  H: number
  cols: number
  nodes: FlowNode[]
  ribbons: FlowRibbon[]
  /** Each column's names, from the top. */
  order: number[][]
  /** Each name's flows out and in, as they leave it and reach it from the top. */
  outs: number[][]
  ins: number[][]
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** The band of a flow from (x0, sy) to (x1, ty), `w` wide: two cubic curves, half way across. */
export function ribbonPath(x0: number, x1: number, sy: number, ty: number, w: number): string {
  const xm = r1((x0 + x1) / 2)
  const [a, b, s, t, s2, t2] = [r1(x0), r1(x1), r1(sy), r1(ty), r1(sy + w), r1(ty + w)]
  return `M${a} ${s}C${xm} ${s} ${xm} ${t} ${b} ${t}L${b} ${t2}C${xm} ${t2} ${xm} ${s2} ${a} ${s2}Z`
}

/**
 * Where a band of `ribbonPath` is at `x`: the fraction of its height-change done there (0 at its source, 1 at its
 * target), or undefined outside it. Its curves cross x as 1.5t − 1.5t² + t³ and rise as 3t² − 2t³.
 */
export function ribbonAt(r: Pick<FlowRibbon, 'x0' | 'x1'>, x: number): number | undefined {
  if (!(x >= r.x0 && x <= r.x1) || !(r.x1 > r.x0)) return undefined
  const u = (x - r.x0) / (r.x1 - r.x0)
  let t = u
  for (let k = 0; k < 6; k++) t -= (1.5 * t - 1.5 * t * t + t * t * t - u) / (1.5 - 3 * t + 3 * t * t)
  t = Math.min(1, Math.max(0, t))
  return 3 * t * t - 2 * t * t * t
}

/**
 * A flow laid out at width `W`. `words(i)`: how wide the words written beside name `i` are, in pixels (its name and
 * its value); they decide the room kept on the left of the first column and on the right of the last.
 */
export function layoutFlow(m: FlowModel, W: number, words: (i: number) => number): FlowLayout {
  const n = m.names.length
  const cols = Math.max(2, m.cols)
  const { nodeW, line, pad } = FLOW
  // Room for the words: the first column's on its left, the last's on its right; narrower with more columns.
  const share = cols <= 2 ? 0.32 : cols === 3 ? 0.26 : 0.2
  const widest = (c: number) => Math.max(0, ...m.names.map((_, i) => (m.col[i] === c ? words(i) : 0)))
  const room = (c: number) => Math.round(Math.min(W * share, Math.max(28, widest(c) + 8)))
  const left = room(0)
  const right = room(cols - 1)
  const across = Math.max(10, W - left - right - nodeW)
  const xOf = (c: number) => left + (across * c) / (cols - 1)
  const spacing = across / (cols - 1)
  // Each column's names, first in the order they were written.
  const order: number[][] = Array.from({ length: cols }, () => [])
  for (let i = 0; i < n; i++) order[Math.min(cols - 1, m.col[i]!)]!.push(i)
  const crowd = Math.max(1, ...order.map((o) => o.length))
  const base = Math.round(Math.min(W > 720 ? 460 : 300, Math.max(FLOW.minH, W * 0.5)))
  const gap = crowd * line + (crowd - 1) * FLOW.gap + 2 * pad <= Math.max(base, 300) ? FLOW.gap : FLOW.tight
  const H = Math.max(base, crowd * line + (crowd - 1) * gap + 2 * pad)
  // How many pixels a unit of value is: the most that lets every column fit, each name keeping its line.
  const fits = (k: number) => order.every((o) => o.reduce((s, i) => s + Math.max(m.value[i]! * k, line), 0) + (o.length - 1) * gap <= H - 2 * pad)
  const least = Math.min(...m.value.filter((v) => v > 0), Infinity)
  let lo = 0
  let hi = Number.isFinite(least) ? (H - 2 * pad) / least : 0
  for (let it = 0; it < 48 && hi > 0; it++) {
    const mid = (lo + hi) / 2
    if (fits(mid)) lo = mid
    else hi = mid
  }
  const k = lo
  const nodes: FlowNode[] = m.names.map((name, i) => ({ name, col: Math.min(cols - 1, m.col[i]!), value: m.value[i]!, x: 0, y0: 0, y1: 0, mid: 0, side: 'right', room: 0 }))
  const place = (c: number) => {
    const o = order[c]!
    const total = o.reduce((s, i) => s + Math.max(m.value[i]! * k, line), 0) + (o.length - 1) * gap
    let at = (H - total) / 2
    for (const i of o) {
      const h = m.value[i]! * k
      const slot = Math.max(h, line)
      const nd = nodes[i]!
      nd.x = xOf(c)
      nd.y0 = at + (slot - h) / 2
      nd.y1 = nd.y0 + h
      nd.mid = at + slot / 2
      nd.side = c === 0 ? 'left' : 'right'
      nd.room = c === 0 ? left - 6 : c === cols - 1 ? right - 6 : Math.max(0, spacing - nodeW - 10)
      at += slot + gap
    }
  }
  for (let c = 0; c < cols; c++) place(c)
  // Two passes by barycentre: left to right by where each name's sources stand, then right to left by its targets.
  const centre = (ends: { at: number; value: number }[], own: number) => {
    const w = ends.reduce((s, e) => s + e.value, 0)
    return w > 0 ? ends.reduce((s, e) => s + nodes[e.at]!.mid * e.value, 0) / w : own
  }
  const sortBy = (c: number, key: (i: number) => number) => {
    const o = order[c]!
    const was = new Map(o.map((i, j) => [i, j]))
    const keys = new Map(o.map((i) => [i, key(i)]))
    o.sort((a, b) => keys.get(a)! - keys.get(b)! || was.get(a)! - was.get(b)!)
    place(c)
  }
  for (let c = 1; c < cols; c++) sortBy(c, (i) => centre(m.links.filter((l) => l.to === i).map((l) => ({ at: l.from, value: l.value })), nodes[i]!.mid))
  for (let c = cols - 2; c >= 0; c--) sortBy(c, (i) => centre(m.links.filter((l) => l.from === i).map((l) => ({ at: l.to, value: l.value })), nodes[i]!.mid))
  // The flows: out of a name from its top, in the order their targets stand; into a name, in the order their sources stand.
  const outs = m.names.map((_, i) => m.links.map((l, j) => (l.from === i ? j : -1)).filter((j) => j >= 0))
  const ins = m.names.map((_, i) => m.links.map((l, j) => (l.to === i ? j : -1)).filter((j) => j >= 0))
  for (const o of outs) o.sort((a, b) => nodes[m.links[a]!.to]!.mid - nodes[m.links[b]!.to]!.mid || a - b)
  for (const o of ins) o.sort((a, b) => nodes[m.links[a]!.from]!.mid - nodes[m.links[b]!.from]!.mid || a - b)
  const sy: number[] = []
  const ty: number[] = []
  const stack = (lists: number[][], into: number[]) =>
    lists.forEach((o, i) => {
      let at = nodes[i]!.y0
      for (const j of o) {
        into[j] = at
        at += m.links[j]!.value * k
      }
    })
  stack(outs, sy)
  stack(ins, ty)
  const ribbons: FlowRibbon[] = m.links.map((l, j) => {
    const a = nodes[l.from]!
    const b = nodes[l.to]!
    const x0 = a.x + nodeW
    const x1 = b.x
    const w = l.value * k
    return { link: j, from: l.from, to: l.to, value: l.value, x0, x1, sy: sy[j]!, ty: ty[j]!, w, d: ribbonPath(x0, x1, sy[j]!, ty[j]!, w), tone: 1 + (a.col % 4) }
  })
  return { W, H: Math.ceil(H), cols, nodes, ribbons, order, outs, ins }
}
