import { sectorPath, type Pt } from './geometry.ts'
import { finite, list } from './plot.ts'
import type { GaugeChart } from './types.ts'

/*
 * The gauge as a dial (diseno-visuales.md §1.6, §2.8): an arc of 240° that opens at the bottom, its zones washed
 * outside it (good → sea, warning → light, bad → rose), the value laid on it as one stroke of a brush (soft where it
 * touches down, cut exactly where the value is), the goal as a tick across the arc itself, and the figure in serif in
 * the middle. Pure: paths and points for a centre and a radius. Every curve is a cubic Bézier or a run of straight
 * stretches, never an arc command (`A`): the paint of art/paint-data.ts cannot read one.
 */

/** Degrees, 0 = up, clockwise: the dial goes from −120 to 120. */
export const DIAL = { from: -120, to: 120 } as const

/** Where the arc lies for the radius of the dial (its zones are outside it, from `zones` to 1). */
export const ARC = 0.74
/** The zones' inner edge, for the radius of the dial. */
export const ZONES = 0.86

const RAD = Math.PI / 180
const r2 = (v: number) => Math.round(v * 100) / 100
const p = (q: Pt) => `${r2(q[0])} ${r2(q[1])}`
/** A point at `deg` (0 up, clockwise) on radius r round (cx, cy). */
export const polar = (cx: number, cy: number, r: number, deg: number): Pt => [cx + r * Math.sin(deg * RAD), cy - r * Math.cos(deg * RAD)]

/** Where a value falls on the dial, in degrees: clamped to it (what passes the end stays at the end). */
export function angleOf(v: number, min: number, max: number): number {
  if (!(max > min) || !finite(v)) return DIAL.from
  const k = Math.min(1, Math.max(0, (v - min) / (max - min)))
  return DIAL.from + (DIAL.to - DIAL.from) * k
}

/** An open arc on radius r from a0 to a1 (degrees, either way round), as cubic Béziers of at most 90° each. */
export function arcStroke(cx: number, cy: number, r: number, a0: number, a1: number): string {
  if (!(r > 0) || a0 === a1) return ''
  const n = Math.max(1, Math.ceil(Math.abs(a1 - a0) / 90 - 1e-9))
  const step = ((a1 - a0) / n) * RAD
  const k = (4 / 3) * Math.tan(step / 4)
  let d = `M${p(polar(cx, cy, r, a0))}`
  for (let i = 0; i < n; i++) {
    const u = a0 * RAD + step * i
    const v = u + step
    const [x0, y0] = [cx + r * Math.sin(u), cy - r * Math.cos(u)]
    const [x3, y3] = [cx + r * Math.sin(v), cy - r * Math.cos(v)]
    // The tangent at angle a is (r·cos a, r·sin a) per radian.
    d += `C${p([x0 + k * r * Math.cos(u), y0 + k * r * Math.sin(u)])} ${p([x3 - k * r * Math.cos(v), y3 - k * r * Math.sin(v)])} ${p([x3, y3])}`
  }
  return d
}

/**
 * One stroke of a brush laid along an arc from `a0` to `a1`, as a closed shape: it touches down thin at `a0`, swells to
 * its full `width` in the first ninth of its way and keeps it, and ends cut square at `a1`, where the value is. The
 * outline is a run of short straight stretches (one every 3° at most), so the paint can shake it like any other shape.
 */
export function brushArc(cx: number, cy: number, r: number, a0: number, a1: number, width: number): string {
  if (!(r > 0) || !(width > 0) || a0 === a1) return ''
  const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / 3))
  const half = (u: number) => (width / 2) * (0.3 + 0.7 * Math.sin((Math.PI / 2) * Math.min(1, u * 9)))
  const out: Pt[] = []
  const back: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const u = i / n
    const a = a0 + (a1 - a0) * u
    out.push(polar(cx, cy, r + half(u), a))
    back.push(polar(cx, cy, r - half(u), a))
  }
  return [...out, ...back.reverse()].map((q, i) => `${i ? 'L' : 'M'}${p(q)}`).join('') + 'Z'
}

export interface DialShape {
  /** The whole dial: a hairline arc. */
  track: string
  /** From the start to the value: one stroke of a brush, closed. */
  brush: string
  /** The value's own edge: a short stroke across the arc where the brush stops (exact, over the paint). */
  edge?: [Pt, Pt]
  /**
   * The goal: a tick from just inside the stroke to the outer edge of the zones (or, with no zones, just past the stroke),
   * across everything between. It is drawn with a notch of paper under it, so it shows even where it crosses the stroke.
   */
  target?: [Pt, Pt]
  /** The zones, washed outside the dial, as closed shapes (sectors in Béziers). */
  bands: { d: string; tone: 'good' | 'warning' | 'bad' }[]
  /** Under each end of the dial, centred on it: where its least and its most are written. */
  ends: [Pt, Pt]
  /** Where the goal's words go, just past the tick: the point and the side the words stand on. */
  words?: { at: Pt; anchor: 'start' | 'middle' | 'end' }
}

/**
 * How thick the brush is, for the dial's radius: 3.6 px at least, and 7 px at most until the dial is as big as a phone's
 * can be (R 93); seen large, where the zones are a band of 50 px, it keeps growing, slowly (11 px at R 370).
 */
export const brushWidth = (R: number) => Math.max(3.6, Math.min(R * 0.075, 7 + Math.max(0, R - 93) * 0.015))

/** The dial of a gauge, centred on (cx, cy) with outer radius R. */
export function dial(c: GaugeChart, cx: number, cy: number, R: number): DialShape {
  const { min, max } = c
  const at = (v: number) => angleOf(v, min, max)
  const arcR = R * ARC
  const bands: DialShape['bands'] = []
  let from = min
  for (const b of list(c.bands)) {
    if (!b || !finite(b.to) || (b.tone !== 'good' && b.tone !== 'warning' && b.tone !== 'bad')) continue
    const to = Math.min(max, Math.max(min, b.to))
    if (to > from) bands.push({ d: sectorPath(cx, cy, R * ZONES, R, at(from) * RAD, at(to) * RAD), tone: b.tone })
    from = Math.max(from, to)
  }
  const v = Math.min(max, Math.max(min, c.value))
  const half = brushWidth(R) / 2
  const goal = finite(c.target) && c.target >= min && c.target <= max ? c.target : undefined
  // The tick crosses the stroke, the track and the zones, and no more; its words go at its outer end, past whichever is
  // the outermost, the arc or its zones.
  const reach = bands.length ? R : arcR + half + 6
  const gA = goal === undefined ? 0 : at(goal)
  const side = Math.sin(gA * RAD)
  return {
    track: arcStroke(cx, cy, arcR, DIAL.from, DIAL.to),
    brush: v > min ? brushArc(cx, cy, arcR, DIAL.from, at(v), brushWidth(R)) : '',
    edge: v > min ? [polar(cx, cy, arcR - half - 2, at(v)), polar(cx, cy, arcR + half + 2, at(v))] : undefined,
    target: goal === undefined ? undefined : [polar(cx, cy, arcR - half - 4, gA), polar(cx, cy, reach, gA)],
    bands,
    ends: [polar(cx, cy, arcR, DIAL.from), polar(cx, cy, arcR, DIAL.to)],
    words: goal === undefined ? undefined : { at: polar(cx, cy, reach + 9, gA), anchor: Math.abs(side) < 0.2 ? 'middle' : side > 0 ? 'start' : 'end' },
  }
}
