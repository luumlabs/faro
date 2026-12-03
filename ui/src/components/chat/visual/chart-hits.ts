import { angleHits, bandHits, cellHits, pointHits, sameSpot, type Anchor, type Hits, type Spot } from '../../explore/hits.ts'
import type { CalendarLayout } from './calendar.ts'
import type { DiagramLayout } from './diagram.ts'
import { ribbonAt, type FlowLayout } from './flow.ts'
import type { DotsLayout, GridLayout, LyingLayout, PartsLayout, UprightLayout, WebLayout } from './layout.ts'
import { finite, type Lying, type Upright } from './plot.ts'
import type { QuadrantLayout } from './quadrant.ts'
import type { TreeLayout } from './tree.ts'

/*
 * Where the light can fall in each chart of the chat (diseno-visuales.md §2.8, critica.md §5.1): the kit's `Hits`
 * (components/explore/hits.ts) built from the same layout the plot is drawn from (layout.ts), so the light lands on
 * the bar that is drawn, never on what the page measures. Pure: no DOM, no React; every lookup is arithmetic.
 *
 *   categories across (bars, combo, histogram, waterfall)   a band per category, the veil over the rest
 *   along time (line, area)                                 the nearest point in x, nothing veiled
 *   names down (horizontal bars, funnel, progress)          a row per name, the light along it
 *   a ring                                                  a slice by its angle, the ring's middle says it
 *   one bar split in its parts                              a part by where it lies across
 *   a flow                                                  the name or the water under the pointer
 *   dots                                                    the nearest point, by a grid of 24 px buckets
 *   a grid of numbers                                       the cell, with the hairs to its row and its column
 *   a web                                                   the spoke nearest in angle, the light from the middle
 *
 * Zoomed (`L.from`…`L.to`, layout.ts), only what is in view can be lit or walked to; a stretch and the zoom still
 * count in the categories of the whole chart.
 *
 * With several series, ↓ goes from the whole category to its first series and on, ↑ back: the spot carries `s`.
 */

export type Kind = 'categorical' | 'continuous' | 'lying' | 'radial' | 'free'

/** What `<Explore>` needs to make a chart explorable. */
export interface ChartFrame {
  hits: Hits
  kind: Kind
  size: { W: number; H: number }
  /** The plot's margins inside `size`: the data are between them (the veil never covers the axes). */
  plot: { l: number; t: number; r: number; b: number }
}

/** Walks 0…n-1 skipping gaps; from nothing, next and first go to the first, prev and last to the last. */
function walk(n: number, from: number | undefined, to: 'next' | 'prev' | 'first' | 'last', skip: (i: number) => boolean): number | undefined {
  const scan = (i: number, by: 1 | -1) => {
    for (; i >= 0 && i < n; i += by) if (!skip(i)) return i
    return undefined
  }
  if (to === 'first' || (from === undefined && to === 'next')) return scan(0, 1)
  if (to === 'last' || (from === undefined && to === 'prev')) return scan(n - 1, -1)
  return from === undefined ? undefined : scan(from + (to === 'next' ? 1 : -1), to === 'next' ? 1 : -1)
}

/**
 * Several series at each category: ↓ from the whole category to its first series with a value there, and on; ↑ back
 * to the whole. Going along keeps the series where it has a value.
 */
function withSeries(base: Hits, count: number, has: (i: number, s: number) => boolean, anchor: (i: number, s?: number) => Anchor): Hits {
  if (count < 2) return base
  return {
    ...base,
    anchor: (sp) => (sp.k === 'cat' ? anchor(sp.i, sp.s) : base.anchor(sp)),
    step(from, to) {
      const at = from && from.k === 'cat' ? from : undefined
      if (to === 'up' || to === 'down') {
        if (!at) return undefined
        if (to === 'down') {
          for (let k = (at.s ?? -1) + 1; k < count; k++) if (has(at.i, k)) return { k: 'cat', i: at.i, s: k }
          return undefined
        }
        if (at.s === undefined) return undefined
        for (let k = at.s - 1; k >= 0; k--) if (has(at.i, k)) return { k: 'cat', i: at.i, s: k }
        return { k: 'cat', i: at.i }
      }
      const next = base.step(at ? { k: 'cat', i: at.i } : from, to)
      return next && next.k === 'cat' && at?.s !== undefined && has(next.i, at.s) ? { ...next, s: at.s } : next
    },
  }
}

/**
 * Categories across, values up. `series`: how many series the chart has (1 for a histogram or a waterfall, whose
 * tones are not series); the spot's `s` is a series' place in the chart, as plot.ts gives it (`series`, not the tone
 * it is painted in). `only`: the one series in front (the legend's): the light then stands on it alone.
 */
export function uprightHits(m: Upright, L: UprightLayout, W: number, series = 1, only?: number): ChartFrame | undefined {
  if (only !== undefined) {
    m = { ...m, rects: m.rects.filter((r) => r.series === only), lines: m.lines.filter((l) => l.series === only), layers: m.layers.filter((l) => l.series === only) }
    series = 1
  }
  const n = m.labels.length
  const { y, band, f, H, base } = L
  if (!n || !(band.step > 0)) return undefined
  // The highest and lowest pixel of what is drawn at each category.
  const top: (number | undefined)[] = new Array(n).fill(undefined)
  const foot: (number | undefined)[] = new Array(n).fill(undefined)
  const add = (i: number, v: number | null | undefined) => {
    if (!finite(v) || i < 0 || i >= n) return
    const p = y(v)
    top[i] = top[i] === undefined ? p : Math.min(top[i]!, p)
    foot[i] = foot[i] === undefined ? p : Math.max(foot[i]!, p)
  }
  const rects = new Map<string, Upright['rects'][number]>()
  for (const r of m.rects) {
    add(r.i, r.from)
    add(r.i, r.to)
    rects.set(`${r.i}:${r.series}`, r)
  }
  for (const l of m.lines) l.values.forEach((v, i) => add(i, v))
  for (const l of m.layers) l.to.forEach((v, i) => add(i, v))
  const valueOf = (i: number, s: number): number | undefined => {
    const r = rects.get(`${i}:${s}`)
    if (r) return Math.max(r.from, r.to)
    const line = m.lines.find((l) => l.series === s)?.values[i]
    if (finite(line)) return line
    const layer = m.layers.find((l) => l.series === s)?.to[i]
    return finite(layer) ? layer : undefined
  }
  const { from, to } = L
  const skip = (i: number) => top[i] === undefined || i < from || i > to
  const anchor = (i: number, s?: number): Anchor => {
    const x0 = band.start(i)
    const r = s !== undefined ? rects.get(`${i}:${s}`) : undefined
    if (r) {
      // One bar of a group: its own slot.
      const w = band.width / r.slots
      const [a, b] = [y(r.from), y(r.to)]
      return { x: x0 + w * (r.slot + 0.5), y: Math.min(a, b), box: { x0: x0 + w * r.slot, x1: x0 + w * (r.slot + 1), y0: Math.min(a, b), y1: Math.max(a, b) } }
    }
    const v = s !== undefined ? valueOf(i, s) : undefined
    const at = v !== undefined ? y(v) : (top[i] ?? base)
    return { x: L.x(i), y: at, box: { x0, x1: x0 + band.width, y0: Math.min(at, top[i] ?? at), y1: Math.max(foot[i] ?? base, base, at) } }
  }
  const continuous = !m.rects.length
  const all = continuous
    ? pointHits(
        m.labels.map((_, i) => L.x(i)),
        (i) => anchor(i),
        { skip },
      )
    : bandHits(n, band.start(0) - (band.step - band.width) / 2, band.step, (i) => anchor(i), { skip })
  const hits = from > 0 || to < n - 1 ? inView(all, from, to, continuous) : all
  const kinds = series > 1 ? withSeries(hits, series, (i, s) => valueOf(i, s) !== undefined, anchor) : hits
  return { hits: kinds, kind: continuous ? 'continuous' : 'categorical', size: { W, H }, plot: { l: f.l, t: f.t, r: f.r, b: f.b } }
}

/**
 * Only what is in view of a zoomed chart: the pointer past an edge of a line reads the point at that edge (past an
 * edge of bars, nothing); a stretch reaches the edges at most.
 */
function inView(h: Hits, from: number, to: number, clamp: boolean): Hits {
  const keep = (i: number) => Math.min(to, Math.max(from, i))
  return {
    ...h,
    step(spot, direction) {
      let next: Spot | undefined
      if (direction === 'first' || (!spot && direction === 'next')) next = h.step({ k: 'cat', i: from - 1 }, 'next')
      else if (direction === 'last' || (!spot && direction === 'prev')) next = h.step({ k: 'cat', i: to + 1 }, 'prev')
      else next = h.step(spot, direction)
      return next?.k === 'cat' && next.i >= from && next.i <= to ? next : undefined
    },
    at(x, y) {
      const s = h.at(x, y)
      if (!s || s.k !== 'cat' || (s.i >= from && s.i <= to)) return s
      return clamp ? { ...s, i: keep(s.i) } : undefined
    },
    span: h.span && { ...h.span, index: (x) => keep(h.span!.index(x)) },
  }
}

/** Names down, values across (horizontal bars, a funnel, progress): the row under the pointer, the light along it. */
export function lyingHits(m: Lying, L: LyingLayout, W: number): ChartFrame | undefined {
  const rows = L.rows
  const n = rows.length
  if (!n) return undefined
  const skip = (i: number) => !rows[i]!.row.bars.length
  // A row reaches half way to the next one; the bars of a row take its height but the room under them (a note).
  const tall = (i: number) => rows[i]!.row.bars.length * (L.thick(rows[i]!.row.bars.length) + 3)
  const edge = (i: number) => (i === 0 ? -Infinity : (rows[i - 1]!.at + rows[i - 1]!.h + rows[i]!.at) / 2)
  const anchor = (i: number): Anchor => {
    const { row, at } = rows[i] ?? rows[0]!
    const reach = Math.max(L.l, ...row.bars.flatMap((b) => b.segs.flatMap((s) => [L.x(s.from), L.x(s.to)])))
    const h = tall(i)
    return { x: reach, y: at + h / 2, box: { x0: L.l, x1: Math.max(L.l + 1, reach), y0: at - 2, y1: at + h } }
  }
  const hits: Hits = {
    at(_x, y) {
      if (!(y >= -2 && y <= L.H + 2)) return undefined
      let i = 0
      while (i + 1 < n && y >= edge(i + 1)) i++
      return skip(i) ? undefined : { k: 'cat', i }
    },
    anchor: (s) => anchor(s.k === 'cat' ? s.i : 0),
    step(from, to) {
      if (to === 'up' || to === 'down') return undefined
      const i = walk(n, from && from.k === 'cat' ? from.i : undefined, to, skip)
      return i === undefined ? undefined : { k: 'cat', i }
    },
    same: sameSpot,
  }
  return { hits, kind: 'lying', size: { W, H: L.H }, plot: { l: L.l, t: 0, r: L.r, b: 0 } }
}

/** A ring (or a pie, `r0` 0): a slice by its angle, the light from its centre. */
export function ringHits(L: PartsLayout, r0 = L.r0): ChartFrame | undefined {
  if (!L.arcs.length || L.split) return undefined
  return { hits: angleHits(L.arcs, L.D / 2, L.D / 2, r0, L.R), kind: 'radial', size: { W: L.D, H: L.D }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}

/** Room under the split bar, for the ink brush under a picked part. */
export const SPLIT_ROOM = 10

/** One bar split in its parts: the part under the pointer, as wide as it is. */
export function splitHits(L: PartsLayout, W: number): ChartFrame | undefined {
  if (!L.split || !L.parts.length) return undefined
  const n = L.parts.length
  const H = L.bar + SPLIT_ROOM
  const anchor = (i: number): Anchor => {
    const p = L.parts[i] ?? L.parts[0]!
    return { x: ((p.from + p.to) / 2) * W, y: L.bar / 2, box: { x0: p.from * W, x1: p.to * W, y0: 0, y1: L.bar + 4 } }
  }
  const skip = (i: number) => !(L.parts[i]!.to > L.parts[i]!.from)
  const hits: Hits = {
    at(x) {
      const u = x / W
      const i = L.parts.findIndex((p) => u >= p.from && u < p.to)
      return i < 0 ? (u >= 1 && u <= 1.01 ? { k: 'part', i: n - 1 } : undefined) : { k: 'part', i }
    },
    anchor: (s: Spot) => anchor(s.k === 'part' ? s.i : 0),
    step(from, to) {
      if (to === 'up' || to === 'down') return undefined
      const i = walk(n, from && from.k === 'part' ? from.i : undefined, to, skip)
      return i === undefined ? undefined : { k: 'part', i }
    },
    same: sameSpot,
  }
  return { hits, kind: 'categorical', size: { W, H }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}

// ── What is not along an axis ──────────────────────────────────────────────────────────────────────────────────

/** How far from a name's ink its words reach, for the pointer (a name is lit from its ink or its words). */
const NAME_REACH = 8

/**
 * A flow: a name (from its ink or its words) or the water under the pointer, the thinnest where they cross. Keys
 * follow the water: → from a name to its first flow out and from a flow to where it goes, ← back; ↑ ↓ the name
 * above or below, or the next flow of the same name.
 */
export function flowHits(L: FlowLayout, words: (i: number) => number): ChartFrame | undefined {
  if (!L.nodes.length) return undefined
  const { nodes, ribbons } = L
  // A name: its ink, from top to bottom; or the line of its words.
  const nameAt = (x: number, y: number) =>
    nodes.findIndex((nd, i) => {
      const ink = x >= nd.x - NAME_REACH && x <= nd.x + 3 + NAME_REACH && y >= Math.min(nd.y0, nd.mid - 8) - 2 && y <= Math.max(nd.y1, nd.mid + 8) + 2
      if (ink) return true
      const w = Math.min(nd.room, words(i))
      const [x0, x1] = nd.side === 'left' ? [nd.x - w - 6, nd.x] : [nd.x + 3, nd.x + 3 + 6 + w]
      return x >= x0 && x <= x1 && Math.abs(y - nd.mid) <= 9
    })
  const top = (r: (typeof ribbons)[number], x: number) => {
    const k = ribbonAt(r, x)
    return k === undefined ? undefined : r.sy + (r.ty - r.sy) * k
  }
  const anchor = (s: Spot): Anchor => {
    if (s.k === 'link') {
      const r = ribbons[s.i] ?? ribbons[0]!
      const x = (r.x0 + r.x1) / 2
      const y0 = top(r, x) ?? r.sy
      return { x, y: y0 + r.w / 2, box: { x0: x - 6, x1: x + 6, y0, y1: y0 + Math.max(1, r.w) } }
    }
    const nd = nodes[s.k === 'node' ? s.i : 0] ?? nodes[0]!
    return { x: nd.x + 1.5, y: (nd.y0 + nd.y1) / 2, box: { x0: nd.x - 2, x1: nd.x + 5, y0: Math.min(nd.y0, nd.mid - 7), y1: Math.max(nd.y1, nd.mid + 7) } }
  }
  const first = () => L.order.find((o) => o.length)?.[0]
  const last = () => [...L.order].reverse().find((o) => o.length)?.at(-1)
  const node = (i: number | undefined): Spot | undefined => (i === undefined ? undefined : { k: 'node', i })
  const link = (i: number | undefined): Spot | undefined => (i === undefined ? undefined : { k: 'link', i })
  const hits: Hits = {
    at(x, y) {
      const n = nameAt(x, y)
      if (n >= 0) return { k: 'node', i: n }
      let best: number | undefined
      for (const r of ribbons) {
        const y0 = top(r, x)
        if (y0 === undefined || y < y0 - 3 || y > y0 + r.w + 3) continue
        if (best === undefined || r.w < ribbons[best]!.w) best = r.link
      }
      return link(best)
    },
    anchor,
    step(from, to) {
      if (!from || to === 'first') return to === 'prev' || to === 'up' || to === 'last' ? node(last()) : node(first())
      if (to === 'last') return node(last())
      if (from.k === 'node') {
        const nd = nodes[from.i]
        if (!nd) return undefined
        if (to === 'next') return link(L.outs[from.i]![0])
        if (to === 'prev') return link(L.ins[from.i]![0])
        const o = L.order[nd.col]!
        return node(o[o.indexOf(from.i) + (to === 'down' ? 1 : -1)])
      }
      if (from.k === 'link') {
        const r = ribbons[from.i]
        if (!r) return undefined
        if (to === 'next') return node(r.to)
        if (to === 'prev') return node(r.from)
        const o = L.outs[r.from]!
        return link(o[o.indexOf(from.i) + (to === 'down' ? 1 : -1)])
      }
      return undefined
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}

/** Points within this many pixels of the pointer can be lit (a finger is not as exact as a cursor). */
const REACH = 24

/**
 * Dots: the nearest point within reach, found in buckets of 24 px (600 points in well under a millisecond). The keys
 * walk them from left to right (then from top to bottom, then by series).
 */
export function dotHits(L: DotsLayout, W: number): ChartFrame | undefined {
  const pts = L.series.flatMap((ps, s) => ps.map((q, i) => ({ s, i, x: L.x(q.x), y: L.y(q.y), r: L.r(q.size) })))
  if (!pts.length) return undefined
  const order = pts.map((_, k) => k).sort((a, b) => pts[a]!.x - pts[b]!.x || pts[a]!.y - pts[b]!.y || pts[a]!.s - pts[b]!.s)
  const rank = new Map(order.map((k, j) => [`${pts[k]!.s}:${pts[k]!.i}`, j]))
  const cell = (v: number) => Math.floor(v / REACH)
  const buckets = new Map<number, number[]>()
  const key = (cx: number, cy: number) => cx * 65_536 + cy
  pts.forEach((p, k) => {
    const id = key(cell(p.x), cell(p.y))
    const b = buckets.get(id)
    if (b) b.push(k)
    else buckets.set(id, [k])
  })
  const spot = (k: number | undefined): Spot | undefined => (k === undefined ? undefined : { k: 'dot', s: pts[k]!.s, i: pts[k]!.i })
  const find = (s: Spot) => (s.k === 'dot' ? rank.get(`${s.s}:${s.i}`) : undefined)
  const hits: Hits = {
    at(x, y) {
      let best: number | undefined
      let d = Infinity
      const [cx, cy] = [cell(x), cell(y)]
      for (let i = cx - 1; i <= cx + 1; i++)
        for (let j = cy - 1; j <= cy + 1; j++)
          for (const k of buckets.get(key(i, j)) ?? []) {
            const p = pts[k]!
            const e = Math.hypot(p.x - x, p.y - y) - p.r
            if (e < d) [d, best] = [e, k]
          }
      return d <= REACH ? spot(best) : undefined
    },
    anchor(s) {
      const j = find(s)
      const p = pts[j === undefined ? 0 : order[j]!]!
      const r = p.r + 2
      return { x: p.x, y: p.y, box: { x0: p.x - r, x1: p.x + r, y0: p.y - r, y1: p.y + r } }
    },
    step(from, to) {
      if (to === 'up' || to === 'down') return undefined
      const j = from ? find(from) : undefined
      const next = to === 'first' || (j === undefined && to === 'next') ? 0 : to === 'last' || (j === undefined && to === 'prev') ? order.length - 1 : j === undefined ? undefined : j + (to === 'next' ? 1 : -1)
      return next === undefined || next < 0 || next >= order.length ? undefined : spot(order[next])
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W, H: L.H }, plot: L.f }
}

/** A grid of numbers: the cell under the pointer (an empty one is never lit), with the hairs to its row and column. */
export function gridHits(L: GridLayout, W: number): ChartFrame | undefined {
  const cols = L.xs.length
  const rows = L.ys.length
  if (!cols || !rows) return undefined
  const box = { x0: L.names, y0: 0, x1: L.names + cols * L.cw, y1: rows * L.ch }
  const hits = cellHits(cols, rows, box, (c, r) => L.cell(r, c) === null)
  return { hits, kind: 'free', size: { W, H: L.H }, plot: { l: box.x0, t: 0, r: Math.max(0, W - box.x1), b: L.H - box.y1 } }
}

/**
 * A web: the spoke nearest in angle (its name around it counts too); the light comes from the middle along it, in
 * the lighthouse's own beam (34 for 150, or narrower with many spokes). A web retires nothing: its names and rings
 * stay as they are, so its plot is no area at all and no veil falls on it.
 */
export function webHits(L: WebLayout): ChartFrame | undefined {
  const n = L.axes.length
  if (n < 3) return undefined
  const step = (Math.PI * 2) / n
  const half = Math.min(step / 2 - 0.02, Math.atan(34 / 150))
  const anchor = (i: number): Anchor => {
    const [x, y] = L.at(i, 1)
    const a = i * step
    return { x, y, box: { x0: x - 8, x1: x + 8, y0: y - 8, y1: y + 8 }, arc: { cx: L.cx, cy: L.cy, r0: 0, r1: L.R, from: a - half, to: a + half } }
  }
  const skip = () => false
  const hits: Hits = {
    at(x, y) {
      const dx = x - L.cx
      const dy = y - L.cy
      const r = Math.hypot(dx, dy)
      if (r > L.R * 1.1 + 22) return undefined
      const a = (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2)
      return { k: 'axis', i: Math.round(a / step) % n }
    },
    anchor: (s) => anchor(s.k === 'axis' ? s.i : 0),
    step(from, to) {
      if (to === 'up' || to === 'down') return undefined
      const i = walk(n, from && from.k === 'axis' ? from.i : undefined, to, skip)
      return i === undefined ? undefined : { k: 'axis', i }
    },
    same: sameSpot,
  }
  return { hits, kind: 'radial', size: { W: L.W, H: L.H }, plot: { l: L.W / 2, t: 0, r: L.W / 2, b: L.H } }
}

/**
 * How far from a node's box a finger still counts as on it: with a node as tall as the smallest are (32 px), 44 pt of
 * touch, and nothing between two rows is nobody's (the nearest box wins).
 */
const BOX_REACH = 6

/** The node whose box the point is on, or nearest to within BOX_REACH. */
function nearestBox(boxes: readonly { x: number; y: number; w: number; h: number }[], x: number, y: number): number | undefined {
  let best: number | undefined
  let d = Infinity
  boxes.forEach((b, i) => {
    const dist = Math.hypot(Math.max(b.x - x, 0, x - (b.x + b.w)), Math.max(b.y - y, 0, y - (b.y + b.h)))
    if (dist < d) [d, best] = [dist, i]
  })
  return d <= BOX_REACH ? best : undefined
}

/** A tree: each blot and each leaf's name is hit directly; keys walk parents/children and siblings. */
export function treeHits(L: TreeLayout): ChartFrame | undefined {
  const n = L.nodes.length
  if (!n) return undefined
  const nodeSpot = (i: number | undefined): Spot | undefined => (i !== undefined && i >= 0 && i < n ? { k: 'node', i } : undefined)
  const hits: Hits = {
    at(x, y) {
      const at = nearestBox(L.nodes, x, y)
      return at === undefined ? undefined : { k: 'node', i: L.nodes[at]!.i }
    },
    anchor(s) {
      const nd = L.nodes[s.k === 'node' ? s.i : 0] ?? L.nodes[0]!
      return { x: nd.cx, y: nd.cy, box: { x0: nd.x, y0: nd.y, x1: nd.x + nd.w, y1: nd.y + nd.h } }
    },
    step(from, to) {
      if (!from || to === 'first') return to === 'prev' || to === 'up' || to === 'last' ? nodeSpot(n - 1) : nodeSpot(0)
      if (to === 'last') return nodeSpot(n - 1)
      if (from.k !== 'node' || !L.nodes[from.i]) return nodeSpot(0)
      const nd = L.nodes[from.i]!
      if (to === 'next') return nodeSpot(nd.children[0] ?? (nd.i + 1 < n ? nd.i + 1 : undefined))
      if (to === 'prev') return nodeSpot(nd.parent ?? (nd.i > 0 ? nd.i - 1 : undefined))
      const sibs = nd.parent === null ? [0] : L.nodes[nd.parent]!.children
      const at = sibs.indexOf(nd.i)
      return nodeSpot(sibs[at + (to === 'down' ? 1 : -1)])
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}

/**
 * A calendar sheet: the month's hits are its days, lit at their number; the week's and the agenda's, each thing on its
 * line (the whole row is where a tap lands), lit on its drop of paint.
 */
export function calendarHits(L: CalendarLayout): ChartFrame | undefined {
  if (L.kind === 'month') {
    const byRC = new Map(L.cells.map((c) => [`${c.r}:${c.c}`, c]))
    const { x0, y0, cw, ys } = L.grid
    const box = { x0, y0, x1: x0 + 7 * cw, y1: ys[ys.length - 1]! }
    const cells = cellHits(7, L.rows, box, (c, r) => !byRC.get(`${r}:${c}`)?.inMonth)
    const hits: Hits = {
      ...cells,
      // The weeks are not all as tall (each is as tall as its fullest day): a touch finds its week by the hairlines.
      at(x, y) {
        const c = Math.floor((x - x0) / cw)
        const r = ys.findIndex((top, k) => k < L.rows && y >= top && y < ys[k + 1]!)
        return x >= x0 && c < 7 && r >= 0 && byRC.get(`${r}:${c}`)?.inMonth ? { k: 'cell', r, c } : undefined
      },
      anchor(s) {
        const cell = s.k === 'cell' ? byRC.get(`${s.r}:${s.c}`) : undefined
        if (!cell) return cells.anchor(s)
        const own = { x0: cell.x, y0: cell.y, x1: cell.x + cell.w, y1: cell.y + cell.h }
        return cell.num ? { x: cell.num.cx, y: cell.num.cy, box: own } : { x: (own.x0 + own.x1) / 2, y: (own.y0 + own.y1) / 2, box: own }
      },
    }
    return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: { l: box.x0, t: box.y0, r: Math.max(0, L.W - box.x1), b: Math.max(0, L.H - box.y1) } }
  }
  const rows = L.kind === 'week' ? L.blocks : L.rows
  const boxes = rows.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h, at: b.light }))
  const n = boxes.length
  if (!n) return undefined
  const hits: Hits = {
    at(x, y) {
      const i = boxes.findIndex((b) => x >= b.x - 2 && x <= b.x + b.w + 2 && y >= b.y - 2 && y <= b.y + b.h + 2)
      return i >= 0 ? { k: 'cat', i } : undefined
    },
    anchor(s) {
      const b = boxes[s.k === 'cat' ? s.i : 0] ?? boxes[0]!
      return { x: b.at.x, y: b.at.y, box: { x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h } }
    },
    step(from, to) {
      if (to === 'up' || to === 'down') {
        const i = walk(n, from && from.k === 'cat' ? from.i : undefined, to === 'down' ? 'next' : 'prev', () => false)
        return i === undefined ? undefined : { k: 'cat', i }
      }
      const i = walk(n, from && from.k === 'cat' ? from.i : undefined, to, () => false)
      return i === undefined ? undefined : { k: 'cat', i }
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}

/** A strategic 2×2 quadrant: nearest point within reach, keys walk left-to-right. */
export function quadrantHits(L: QuadrantLayout): ChartFrame | undefined {
  const pts = L.points
  if (!pts.length) return undefined
  const order = pts.map((_, k) => k).sort((a, b) => pts[a]!.px - pts[b]!.px || pts[a]!.py - pts[b]!.py)
  const rank = new Map(order.map((k, j) => [k, j]))
  const spot = (k: number | undefined): Spot | undefined => (k === undefined ? undefined : { k: 'dot', s: 0, i: k })
  const hits: Hits = {
    at(x, y) {
      let best: number | undefined
      let d = Infinity
      for (const p of pts) {
        const dist = Math.hypot(p.px - x, p.py - y) - p.r
        if (dist < d) [d, best] = [dist, p.i]
      }
      return d <= REACH ? spot(best) : undefined
    },
    anchor(s) {
      const p = pts[s.k === 'dot' ? s.i : 0] ?? pts[0]!
      const r = p.r + 3
      return { x: p.px, y: p.py, box: { x0: p.px - r, y0: p.py - r, x1: p.px + r, y1: p.py + r } }
    },
    step(from, to) {
      if (to === 'up' || to === 'down') return undefined
      const j = from && from.k === 'dot' ? rank.get(from.i) : undefined
      const next = to === 'first' || (j === undefined && to === 'next') ? 0 : to === 'last' || (j === undefined && to === 'prev') ? order.length - 1 : j === undefined ? undefined : j + (to === 'next' ? 1 : -1)
      return next === undefined || next < 0 || next >= order.length ? undefined : spot(order[next])
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: L.f }
}

/** A directed diagram: hits typed nodes and edge midpoints/labels; keys follow topological order and edges. */
export function diagramHits(L: DiagramLayout): ChartFrame | undefined {
  if (!L.nodes.length) return undefined
  const order = L.layers.flat()
  const rank = new Map(order.map((i, k) => [i, k]))
  const nodeSpot = (i: number | undefined): Spot | undefined => (i === undefined ? undefined : { k: 'node', i })
  const edgeSpot = (i: number | undefined): Spot | undefined => (i === undefined ? undefined : { k: 'link', i })
  const hits: Hits = {
    at(x, y) {
      const at = nearestBox(L.nodes, x, y)
      if (at !== undefined) return { k: 'node', i: L.nodes[at]!.i }
      let best: number | undefined
      let d = Infinity
      for (const e of L.edges) {
        const dist = Math.hypot(e.mx - x, e.my - y)
        if (dist < d) [d, best] = [dist, e.i]
      }
      return d <= 18 ? edgeSpot(best) : undefined
    },
    anchor(s) {
      if (s.k === 'link' && L.edges[s.i]) {
        const e = L.edges[s.i]!
        return { x: e.mx, y: e.my, box: { x0: e.mx - 12, y0: e.my - 10, x1: e.mx + 12, y1: e.my + 10 } }
      }
      const nd = L.nodes[s.k === 'node' ? s.i : 0] ?? L.nodes[0]!
      return { x: nd.cx, y: nd.cy, box: { x0: nd.x, y0: nd.y, x1: nd.x + nd.w, y1: nd.y + nd.h } }
    },
    step(from, to) {
      if (!from || to === 'first') return to === 'prev' || to === 'up' || to === 'last' ? nodeSpot(order.at(-1)) : nodeSpot(order[0])
      if (to === 'last') return nodeSpot(order.at(-1))
      if (from.k === 'node' && L.nodes[from.i]) {
        const nd = L.nodes[from.i]!
        if (to === 'next') {
          const out = L.outs[from.i]?.[0]
          if (out !== undefined) return edgeSpot(out)
          const r = rank.get(from.i)
          return r !== undefined && r + 1 < order.length ? nodeSpot(order[r + 1]) : undefined
        }
        if (to === 'prev') {
          const inn = L.ins[from.i]?.[0]
          if (inn !== undefined) return edgeSpot(inn)
          const r = rank.get(from.i)
          return r !== undefined && r > 0 ? nodeSpot(order[r - 1]) : undefined
        }
        const col = L.layers[nd.layer] ?? []
        return nodeSpot(col[nd.order + (to === 'down' ? 1 : -1)])
      }
      if (from.k === 'link' && L.edges[from.i]) {
        const e = L.edges[from.i]!
        if (to === 'next') return nodeSpot(e.to)
        if (to === 'prev') return nodeSpot(e.from)
        const sibs = L.outs[e.from] ?? []
        return edgeSpot(sibs[sibs.indexOf(e.i) + (to === 'down' ? 1 : -1)])
      }
      return undefined
    },
    same: sameSpot,
  }
  return { hits, kind: 'free', size: { W: L.W, H: L.H }, plot: { l: 0, t: 0, r: 0, b: 0 } }
}
