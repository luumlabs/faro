/*
 * The geometry of a drawn chart: scales, ticks, paths and the small sums behind stacks, rings and waterfalls. Pure
 * (no DOM, no React): chat/Chart.tsx draws with it and ui/test/geometry.test.ts proves it.
 */

// ── Scales ──

/** Round tick values covering [min, max]; `minStep` 1 keeps counts and whole numbers on whole ticks. */
export function niceTicks(min: number, max: number, count = 5, minStep = 0): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1]
  if (min > max) [min, max] = [max, min]
  if (min === max) {
    if (min === 0) return [0, 1]
    const pad = Math.abs(min) * 0.5
    ;[min, max] = min > 0 ? [0, max + pad] : [min - pad, 0]
  }
  const raw = (max - min) / Math.max(1, count)
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = Math.max(minStep, [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw && (!minStep || Number.isInteger(s))) ?? raw)
  const lo = Math.floor(min / step + 1e-9) * step
  const hi = Math.ceil(max / step - 1e-9) * step
  const ticks: number[] = []
  for (let v = lo; v <= hi + step * 1e-6 && ticks.length < 50; v += step) ticks.push(Number(v.toPrecision(12)))
  return ticks
}

export interface Linear {
  (v: number): number
  domain: [number, number]
  ticks: number[]
}

/**
 * A linear scale over nice ticks; `zero` keeps the baseline in view (bars always start at 0); `integer` keeps the
 * ticks whole (counts: never «0, 3, 5, 8» for 0, 2.5, 5, 7.5).
 */
export function linear(values: number[], range: [number, number], o: { zero?: boolean; count?: number; min?: number; max?: number; integer?: boolean } = {}): Linear {
  const vals = values.filter(Number.isFinite)
  let lo = vals.length ? Math.min(...vals) : 0
  let hi = vals.length ? Math.max(...vals) : 1
  if (o.zero) [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)]
  const fixed = o.min !== undefined && o.max !== undefined
  if (o.min !== undefined) lo = o.min
  if (o.max !== undefined) hi = o.max
  const minStep = o.integer ? 1 : 0
  const ticks = fixed ? niceTicks(lo, hi, o.count, minStep).filter((t) => t >= lo - 1e-9 && t <= hi + 1e-9) : niceTicks(lo, hi, o.count, minStep)
  const d0 = fixed ? lo : ticks[0]!
  const d1 = fixed ? hi : ticks[ticks.length - 1]!
  const [r0, r1] = range
  const f = ((v: number) => (d1 === d0 ? r0 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0))) as Linear
  f.domain = [d0, d1]
  f.ticks = ticks
  return f
}

/** Evenly spaced bands for categories. */
export function bands(n: number, start: number, length: number, padding = 0.2) {
  const step = length / Math.max(1, n)
  return {
    step,
    width: step * (1 - padding),
    start: (i: number) => start + i * step + (step * padding) / 2,
    center: (i: number) => start + i * step + step / 2,
  }
}

/** Every how many category labels fit without touching: 1 = all of them. */
export function labelStride(widest: number, step: number, gap = 10): number {
  if (!(step > 0)) return 1
  return Math.max(1, Math.ceil((widest + gap) / step))
}

// ── Paths ──

export type Pt = [number, number]

const r2 = (v: number) => Math.round(v * 100) / 100
const p = (pt: Pt) => `${r2(pt[0])},${r2(pt[1])}`

/** Monotone cubic: a smooth line that never invents a peak between two points. */
function monotone(pts: Pt[]): string {
  const n = pts.length
  const dx: number[] = []
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1]![0] - pts[i]![0])
    m.push((pts[i + 1]![1] - pts[i]![1]) / (dx[i]! || 1))
  }
  const t: number[] = [m[0]!]
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1]! * m[i]! <= 0 ? 0 : (m[i - 1]! + m[i]!) / 2)
  t.push(m[n - 2]!)
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0
      t[i + 1] = 0
      continue
    }
    const a = t[i]! / m[i]!
    const b = t[i + 1]! / m[i]!
    const s = a * a + b * b
    if (s > 9) {
      const k = 3 / Math.sqrt(s)
      t[i] = k * a * m[i]!
      t[i + 1] = k * b * m[i]!
    }
  }
  let d = `M${p(pts[0]!)}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i]! / 3
    d += `C${p([pts[i]![0] + h, pts[i]![1] + t[i]! * h])} ${p([pts[i + 1]![0] - h, pts[i + 1]![1] - t[i + 1]! * h])} ${p(pts[i + 1]!)}`
  }
  return d
}

export type Curve = 'smooth' | 'straight' | 'step'

/** A line through the points. `join`: continue a path already begun (an area's way back) instead of starting one. */
export function linePath(pts: Pt[], curve: Curve = 'smooth', join = false): string {
  if (!pts.length) return ''
  let d: string
  if (curve === 'step') d = pts.map((q, i) => (i ? `H${r2((pts[i - 1]![0] + q[0]) / 2)}V${r2(q[1])}H${r2(q[0])}` : `M${p(q)}`)).join('')
  else if (curve === 'straight' || pts.length < 3) d = pts.map((q, i) => `${i ? 'L' : 'M'}${p(q)}`).join('')
  else d = monotone(pts)
  return join ? `L${d.slice(1)}` : d
}

/** The area between a line and a flat base (or another line, given right to left as `back`). */
export function areaPath(pts: Pt[], base: number | Pt[], curve: Curve = 'smooth'): string {
  if (!pts.length) return ''
  const top = linePath(pts, curve)
  if (typeof base === 'number') return `${top}L${p([pts[pts.length - 1]![0], base])}L${p([pts[0]![0], base])}Z`
  return `${top}${linePath([...base].reverse(), curve, true)}Z`
}

/** Runs of consecutive values: a null is a gap in the line, never a zero. */
export function runs(values: (number | null | undefined)[], x: (i: number) => number, y: (v: number) => number): { pts: Pt[]; idx: number[] }[] {
  const out: { pts: Pt[]; idx: number[] }[] = []
  let cur: { pts: Pt[]; idx: number[] } | null = null
  values.forEach((v, i) => {
    if (v === null || v === undefined || !Number.isFinite(v)) {
      cur = null
      return
    }
    if (!cur) {
      cur = { pts: [], idx: [] }
      out.push(cur)
    }
    cur.pts.push([x(i), y(v)])
    cur.idx.push(i)
  })
  return out
}

/** A bar with a softly rounded data end and a square base; `dir` is where the data end points. */
export function barPath(x: number, y: number, w: number, h: number, dir: 'up' | 'down' | 'right' | 'left', radius = 2): string {
  if (!(w > 0.1) || !(h > 0.1)) return ''
  const r = Math.max(0, Math.min(radius, w / 2, h / 2))
  ;[x, y, w, h] = [r2(x), r2(y), r2(w), r2(h)]
  switch (dir) {
    case 'up':
      return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
    case 'down':
      return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`
    case 'right':
      return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`
    case 'left':
      return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`
  }
}

/** A ring or pie sector, angles in radians clockwise from 12 o'clock. */
export function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const at = (r: number, a: number) => `${r2(cx + r * Math.sin(a))},${r2(cy - r * Math.cos(a))}`
  if (a1 - a0 >= Math.PI * 2 - 1e-6) {
    const outer = `M${at(r1, 0)}A${r1},${r1} 0 1 1 ${at(r1, Math.PI)}A${r1},${r1} 0 1 1 ${at(r1, 0)}Z`
    return r0 > 0 ? `${outer}M${at(r0, 0)}A${r0},${r0} 0 1 0 ${at(r0, Math.PI)}A${r0},${r0} 0 1 0 ${at(r0, 0)}Z` : outer
  }
  const large = a1 - a0 > Math.PI ? 1 : 0
  if (r0 <= 0) return `M${r2(cx)},${r2(cy)}L${at(r1, a0)}A${r1},${r1} 0 ${large} 1 ${at(r1, a1)}Z`
  return `M${at(r1, a0)}A${r1},${r1} 0 ${large} 1 ${at(r1, a1)}L${at(r0, a1)}A${r0},${r0} 0 ${large} 0 ${at(r0, a0)}Z`
}

/**
 * The same sector as `arcPath`, written only with M L C Z: each stretch of arc of at most a quarter turn is one cubic
 * Bézier (k = 4/3·tan(θ/4), off the true circle by less than 0.03 % of the radius). This is the one a slice is
 * painted with (art/paint-data.ts cannot read an `A`). Angles in radians clockwise from 12 o'clock.
 */
export function sectorPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  if (!(r1 > 0) || !(a1 > a0)) return ''
  const full = a1 - a0 >= Math.PI * 2 - 1e-6
  const at = (r: number, a: number): Pt => [cx + r * Math.sin(a), cy - r * Math.cos(a)]
  /** The curves from `from` to `to` on radius r (either way round), without the starting point. */
  const arc = (r: number, from: number, to: number) => {
    const n = Math.max(1, Math.ceil(Math.abs(to - from) / (Math.PI / 2) - 1e-9))
    const step = (to - from) / n
    const k = (4 / 3) * Math.tan(step / 4)
    let d = ''
    for (let i = 0; i < n; i++) {
      const u = from + step * i
      const v = u + step
      const [x0, y0] = at(r, u)
      const [x3, y3] = at(r, v)
      // The tangent of a point at angle a is (r·cos a, r·sin a) per radian.
      d += `C${p([x0 + k * r * Math.cos(u), y0 + k * r * Math.sin(u)])} ${p([x3 - k * r * Math.cos(v), y3 - k * r * Math.sin(v)])} ${p([x3, y3])}`
    }
    return d
  }
  if (full) {
    const outer = `M${p(at(r1, 0))}${arc(r1, 0, Math.PI * 2)}Z`
    // The hole goes the other way round, so it stays empty under the default fill rule.
    return r0 > 0 ? `${outer}M${p(at(r0, 0))}${arc(r0, Math.PI * 2, 0)}Z` : outer
  }
  if (r0 <= 0) return `M${p([cx, cy])}L${p(at(r1, a0))}${arc(r1, a0, a1)}Z`
  return `M${p(at(r1, a0))}${arc(r1, a0, a1)}L${p(at(r0, a1))}${arc(r0, a1, a0)}Z`
}

/** A cubic Bézier curve from (x0, y0) to (x1, y1) through control points (cx0, cy0) and (cx1, cy1). */
export function cubicPath(x0: number, y0: number, cx0: number, cy0: number, cx1: number, cy1: number, x1: number, y1: number): string {
  return `M${r2(x0)} ${r2(y0)}C${r2(cx0)} ${r2(cy0)} ${r2(cx1)} ${r2(cy1)} ${r2(x1)} ${r2(y1)}`
}

/** A closed rounded rectangle written with M/L/Q/Z so watercolour WashShape can hand-paint it cleanly. */
export function roundedBoxPath(x: number, y: number, w: number, h: number, radius = 8): string {
  const rr = Math.max(0, Math.min(radius, w / 2, h / 2))
  const [x1, y1] = [x + w, y + h]
  return `M${r2(x + rr)} ${r2(y)}L${r2(x1 - rr)} ${r2(y)}Q${r2(x1)} ${r2(y)} ${r2(x1)} ${r2(y + rr)}L${r2(x1)} ${r2(y1 - rr)}Q${r2(x1)} ${r2(y1)} ${r2(x1 - rr)} ${r2(y1)}L${r2(x + rr)} ${r2(y1)}Q${r2(x)} ${r2(y1)} ${r2(x)} ${r2(y1 - rr)}L${r2(x)} ${r2(y + rr)}Q${r2(x)} ${r2(y)} ${r2(x + rr)} ${r2(y)}Z`
}

/** An open ink chevron arrowhead at tip (x, y) pointing along unit direction (ux, uy). */
export function chevronPath(x: number, y: number, ux: number, uy: number, size = 6.5): string {
  const [px, py] = [-uy, ux]
  const [bx, by] = [x - ux * size, y - uy * size]
  const wing = size * 0.48
  return `M${r2(bx + px * wing)} ${r2(by + py * wing)}L${r2(x)} ${r2(y)}L${r2(bx - px * wing)} ${r2(by - py * wing)}`
}

// ── Sums ──

/**
 * Parts of a whole as shares (0–1) that start where the one before ended. Only what can be a part counts: a
 * negative or broken value takes no room (and is not allowed to shrink the others).
 */
export function shares(values: number[]): { from: number; to: number; share: number }[] {
  const parts = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0))
  const total = parts.reduce((n, v) => n + v, 0)
  let run = 0
  return parts.map((v) => {
    const from = total ? run / total : 0
    run += v
    return { from, to: total ? run / total : 0, share: total ? v / total : 0 }
  })
}

/**
 * Stacked values, one [from, to] per series and category: what is above zero piles up, what is below piles down, and
 * a gap (null) adds nothing.
 */
export function stack(series: (number | null | undefined)[][], n: number): [number, number][][] {
  const up = new Array<number>(n).fill(0)
  const down = new Array<number>(n).fill(0)
  return series.map((values) =>
    Array.from({ length: n }, (_, i): [number, number] => {
      const v = values[i]
      if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return [up[i]!, up[i]!]
      if (v > 0) return [up[i]!, (up[i] = up[i]! + v)]
      return [down[i]!, (down[i] = down[i]! + v)]
    }),
  )
}

/** A waterfall: each change hangs from where the one before ended; a total stands on zero at the running sum. */
export function waterfall(steps: { value: number; total?: boolean }[]): { from: number; to: number; total: boolean }[] {
  let run = 0
  return steps.map((s) => {
    if (s.total) return { from: 0, to: run, total: true }
    const from = run
    run += Number.isFinite(s.value) ? s.value : 0
    return { from, to: run, total: false }
  })
}

// ── Text ──

/** A label's width in the chart's sans, close enough to leave it room (no canvas: the same in a test and on screen). */
export function textWidth(s: string, size: number): number {
  let em = 0
  for (const ch of s) em += /[ .,:;'’|il1!()\-·]/.test(ch) ? 0.3 : /[MWmw@%—]/.test(ch) ? 0.86 : /[A-ZÁÉÍÓÚÑ0-9€$£]/.test(ch) ? 0.62 : 0.52
  return em * size
}

/**
 * A text's words and what they measure, with the most even way to split it in two lines at a space. Widths are sums
 * over letters, so the width of any run of words comes from running totals: one pass over the text, however long.
 */
export function twoLines(text: string, size: number) {
  const clean = text.replace(/\s+/g, ' ').trim()
  const words = clean.split(' ')
  const space = textWidth(' ', size)
  /** upTo[k]: the width of the first k words with their spaces. */
  const upTo = [0]
  words.forEach((w, k) => upTo.push(upTo[k]! + (k ? space : 0) + textWidth(w, size)))
  const whole = upTo[words.length]!
  let at = 0
  let width = whole
  for (let k = 1; k < words.length; k++) {
    const wider = Math.max(upTo[k]!, whole - upTo[k]! - space)
    // Two splits as wide as each other (to the last digit the sums hold) are a tie: the first one wins.
    if (wider < width - 1e-9 || at === 0) [at, width] = [k, wider]
  }
  return { clean, words, upTo, whole, /** the first word of the second line (0: one word, no split) */ at, /** the width of the wider line of that split */ width }
}

/**
 * A text in at most two lines of `room` px: split where the two come out most even; only when that is not enough is
 * the second cut, with an ellipsis (or the only line, when it is one long word). The words stay in their order.
 */
export function wrapTwo(text: string, size: number, room: number): string[] {
  const s = twoLines(text, size)
  // A width that is exactly the room fits; sums made in another order differ in the last digits, hence the margin.
  const fits = (width: number) => width <= room + 1e-9
  if (fits(s.whole)) return [s.clean]
  if (!s.at) return [fit(s.clean, size, room)]
  if (fits(s.width)) return [s.words.slice(0, s.at).join(' '), s.words.slice(s.at).join(' ')]
  // Two lines are not enough: the first as full as it goes, the rest cut.
  let k = 1
  while (k < s.words.length - 1 && fits(s.upTo[k + 1]!)) k++
  return [fit(s.words.slice(0, k).join(' '), size, room), fit(s.words.slice(k).join(' '), size, room)]
}

/** Cut to fit `max` px, with an ellipsis. */
export function fit(s: string, size: number, max: number): string {
  if (textWidth(s, size) <= max) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (textWidth(`${s.slice(0, mid)}…`, size) <= max) lo = mid
    else hi = mid - 1
  }
  return lo <= 0 ? '…' : `${s.slice(0, lo).trimEnd()}…`
}
