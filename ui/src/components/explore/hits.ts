/*
 * What light can fall on in a chart, and where (docs/visual/diseno-visuales.md §2.8, critica.md §3.3). Built once
 * per layout; every lookup is arithmetic (a band by division, a point by binary search, a cell by its grid, a slice by
 * its angle), never a DOM query, so a finger can be followed at 60 frames a second. Pure: no DOM, no React.
 */

/** A place in one chart that light can fall on. */
export type Spot =
  | { k: 'cat'; i: number; s?: number } // a category (bars, lines, areas, combo, histogram, waterfall, a lying row, a day); s = the series under the pointer
  | { k: 'part'; i: number } // a slice, or a part of the split bar
  | { k: 'dot'; s: number; i: number } // a point (scatter, bubble)
  | { k: 'cell'; r: number; c: number } // heatmap, calendar
  | { k: 'axis'; i: number } // a radar spoke
  | { k: 'link'; i: number }
  | { k: 'node'; i: number } // flow

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface Anchor {
  /** Where the hairline, the dot and the ficha point to, in plot pixels. */
  x: number
  y: number
  /** The region the light falls on: the veil's soft hole and the cone's base. */
  box: Box
  /** For a slice: the ring it is part of, so the light can come from its centre (radians, clockwise from 12). */
  arc?: { cx: number; cy: number; r0: number; r1: number; from: number; to: number }
}

export type Step = 'next' | 'prev' | 'up' | 'down' | 'first' | 'last'

/** Built once per layout (memoized with it); every lookup is arithmetic, never a DOM query. */
export interface Hits {
  at(x: number, y: number): Spot | undefined
  anchor(s: Spot): Anchor
  /** Skips gaps; from nothing, next and first go to the first, prev and last to the last. Past an end: undefined. */
  step(from: Spot | undefined, to: Step): Spot | undefined
  same(a: Spot, b: Spot): boolean
  /** Categories a stretch can span; absent where a stretch means nothing (rings, dots, cells, flows). */
  span?: { count: number; index(x: number): number; edges(i: number): [number, number] }
}

/** The same place: same kind, same numbers. */
export function sameSpot(a: Spot | undefined, b: Spot | undefined): boolean {
  if (!a || !b) return a === b
  if (a.k !== b.k) return false
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) if (x[key] !== y[key]) return false
  return true
}

/** A number for a spot, to tell one datum from the next (the haptic gate, the live region's wait). */
export function spotKey(s: Spot | undefined): number {
  if (!s) return -1
  switch (s.k) {
    case 'cat':
      return s.i * 64 + (s.s ?? 63)
    case 'dot':
      return s.i * 64 + s.s
    case 'cell':
      return s.r * 4096 + s.c
    default:
      return s.i
  }
}

/** Walks a list of indices 0…n-1 that may have gaps. */
function walk(n: number, from: number | undefined, to: Step, skip?: (i: number) => boolean): number | undefined {
  const ok = (i: number) => i >= 0 && i < n && !skip?.(i)
  const scan = (i: number, by: 1 | -1) => {
    for (; i >= 0 && i < n; i += by) if (ok(i)) return i
    return undefined
  }
  if (to === 'first' || (from === undefined && (to === 'next' || to === 'down'))) return scan(0, 1)
  if (to === 'last' || (from === undefined && (to === 'prev' || to === 'up'))) return scan(n - 1, -1)
  if (from === undefined) return undefined
  if (to === 'next') return scan(from + 1, 1)
  if (to === 'prev') return scan(from - 1, -1)
  return undefined
}

/** Index of the value nearest to `x` in ascending `xs` (binary search); -1 when there is none. */
export function nearest(xs: readonly number[], x: number): number {
  const n = xs.length
  if (!n) return -1
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (xs[mid]! < x) lo = mid + 1
    else hi = mid
  }
  return lo > 0 && Math.abs(xs[lo - 1]! - x) <= Math.abs(xs[lo]! - x) ? lo - 1 : lo
}

/**
 * Categories in even bands (bars, histogram, waterfall, months; a lying chart's rows with `axis: 'y'`): the band
 * under the pointer is lit, so she never has to hit the bar itself. `skip` marks gaps the keys step over.
 */
export function bandHits(n: number, start: number, step: number, anchor: (i: number) => Anchor, o: { axis?: 'x' | 'y'; skip?: (i: number) => boolean } = {}): Hits {
  const along = o.axis === 'y' ? (_x: number, y: number) => y : (x: number) => x
  const index = (v: number) => Math.floor((v - start) / step)
  const hits: Hits = {
    at(x, y) {
      if (!(step > 0) || !(n > 0)) return undefined
      const i = index(along(x, y))
      return i >= 0 && i < n ? { k: 'cat', i } : undefined
    },
    anchor: (s) => anchor(s.k === 'cat' || s.k === 'part' || s.k === 'axis' ? s.i : 0),
    step(from, to) {
      const i = walk(n, from && 'i' in from ? from.i : undefined, to, o.skip)
      return i === undefined ? undefined : { k: 'cat', i }
    },
    same: sameSpot,
  }
  if (o.axis !== 'y' && step > 0 && n > 0) {
    hits.span = {
      count: n,
      index: (x) => Math.min(n - 1, Math.max(0, index(x))),
      edges: (i) => [start + i * step, start + (i + 1) * step],
    }
  }
  return hits
}

/** Points along x (a line over time, the tide): the nearest in x is lit, found by binary search. */
export function pointHits(xs: readonly number[], anchor: (i: number) => Anchor, o: { skip?: (i: number) => boolean } = {}): Hits {
  const n = xs.length
  return {
    at(x) {
      const i = nearest(xs, x)
      return i < 0 ? undefined : { k: 'cat', i }
    },
    anchor: (s) => anchor(s.k === 'cat' || s.k === 'dot' ? s.i : 0),
    step(from, to) {
      const i = walk(n, from && 'i' in from ? from.i : undefined, to, o.skip)
      return i === undefined ? undefined : { k: 'cat', i }
    },
    same: sameSpot,
    span: n
      ? {
          count: n,
          index: (x) => Math.max(0, nearest(xs, x)),
          edges: (i) => [i > 0 ? (xs[i - 1]! + xs[i]!) / 2 : xs[i]!, i < n - 1 ? (xs[i]! + xs[i + 1]!) / 2 : xs[i]!],
        }
      : undefined,
  }
}

/**
 * A grid of cells (a heatmap, the days of a month). Left and right go along the row and wrap to the next one (the day
 * after Sunday is Monday); up and down keep the column; first and last are the row's own (Home and End, the week).
 * `skip` cells are never lit: blanks before the first day, days still to come.
 */
export function cellHits(cols: number, rows: number, box: Box, skip?: (c: number, r: number) => boolean): Hits {
  const cw = (box.x1 - box.x0) / Math.max(1, cols)
  const rh = (box.y1 - box.y0) / Math.max(1, rows)
  const count = cols * rows
  const flat = (i: number) => skip?.(i % cols, Math.floor(i / cols)) ?? false
  const cell = (i: number): Spot => ({ k: 'cell', c: i % cols, r: Math.floor(i / cols) })
  const at = (s: Spot) => (s.k === 'cell' ? s.r * cols + s.c : undefined)
  return {
    at(x, y) {
      if (!(cw > 0) || !(rh > 0)) return undefined
      const c = Math.floor((x - box.x0) / cw)
      const r = Math.floor((y - box.y0) / rh)
      if (c < 0 || c >= cols || r < 0 || r >= rows || skip?.(c, r)) return undefined
      return { k: 'cell', r, c }
    },
    anchor(s) {
      const c = s.k === 'cell' ? s.c : 0
      const r = s.k === 'cell' ? s.r : 0
      const x0 = box.x0 + c * cw
      const y0 = box.y0 + r * rh
      return { x: x0 + cw / 2, y: y0 + rh / 2, box: { x0, y0, x1: x0 + cw, y1: y0 + rh } }
    },
    step(from, to) {
      const i = from ? at(from) : undefined
      if (i === undefined || to === 'next' || to === 'prev') {
        const j = walk(count, i, to, flat)
        return j === undefined ? undefined : cell(j)
      }
      const c = i % cols
      const r = Math.floor(i / cols)
      if (to === 'up' || to === 'down') {
        const by = to === 'up' ? -1 : 1
        for (let k = r + by; k >= 0 && k < rows; k += by) if (!skip?.(c, k)) return { k: 'cell', r: k, c }
        return undefined
      }
      // Home and End: the row's first and last.
      const j = walk(cols, undefined, to, (k) => skip?.(k, r) ?? false)
      return j === undefined ? undefined : { k: 'cell', r, c: j }
    },
    same: sameSpot,
  }
}

const TAU = Math.PI * 2

/**
 * Slices of a ring or a pie, by angle (radians clockwise from 12 o'clock, as geometry.ts draws them). The hole of a
 * ring is not a slice: its middle says the total.
 */
export function angleHits(parts: { from: number; to: number }[], cx: number, cy: number, r0: number, r1: number): Hits {
  const empty = (i: number) => !(parts[i]!.to > parts[i]!.from)
  const anchor = (i: number): Anchor => {
    const { from, to } = parts[i] ?? { from: 0, to: 0 }
    const mid = (from + to) / 2
    const rm = r0 > 0 ? (r0 + r1) / 2 : r1 * 0.6
    // The box of the slice: its corners and wherever it crosses an axis.
    const xs: number[] = []
    const ys: number[] = []
    const add = (r: number, a: number) => {
      xs.push(cx + r * Math.sin(a))
      ys.push(cy - r * Math.cos(a))
    }
    for (const a of [from, to]) {
      add(r1, a)
      add(r0, a)
    }
    for (let q = Math.ceil(from / (Math.PI / 2)); q * (Math.PI / 2) < to; q++) add(r1, q * (Math.PI / 2))
    return {
      x: cx + rm * Math.sin(mid),
      y: cy - rm * Math.cos(mid),
      box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) },
      arc: { cx, cy, r0, r1, from, to },
    }
  }
  return {
    at(x, y) {
      const dx = x - cx
      const dy = y - cy
      const r = Math.hypot(dx, dy)
      if (r > r1 + 12 || (r0 > 0 && r < r0 - 4)) return undefined
      const a = (Math.atan2(dx, -dy) + TAU) % TAU
      const i = parts.findIndex((p, k) => !empty(k) && ((a >= p.from && a < p.to) || (a + TAU >= p.from && a + TAU < p.to)))
      return i < 0 ? undefined : { k: 'part', i }
    },
    anchor: (s) => anchor(s.k === 'part' ? s.i : 0),
    step(from, to) {
      const i = walk(parts.length, from && from.k === 'part' ? from.i : undefined, to, empty)
      return i === undefined ? undefined : { k: 'part', i }
    },
    same: sameSpot,
  }
}
