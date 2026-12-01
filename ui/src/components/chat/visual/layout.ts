import { axisFormat, formatValue } from './format.ts'
import { bands, fit, labelStride, linear, shares, textWidth, type Linear, type Pt } from './geometry.ts'
import { placeWords, type Words } from './dot-words.ts'
import { placeWebNames, type WebWord } from './web-words.ts'
import { targetSpot, type Box } from './labels.ts'
import { finite, list, type Lying, type Upright } from './plot.ts'
import { seriesTones } from './tones.ts'
import type { HeatmapChart, PieChart, Point, RadarChart, ScatterChart, Slice } from './types.ts'

/*
 * Where everything of a drawn chart goes, for the width it has, before a single mark is placed: the room around the
 * plot, its scales, its bands, its height. Pure (no DOM, no React): the plots of chat/plot/ draw from it, and what
 * will explore a chart (the light, the ficha, the keys) finds a category, a part or a point from these same numbers
 * instead of asking the page where things are. What each chart may say is plot.ts; how a path is made, geometry.ts.
 */

/** The letter inside a chart, in px: every word in its svg is set at this size (styles/plot.css). */
export const FS = 11

/** The room around the plot, in px: left, right, top and bottom. */
export interface Frame {
  l: number
  r: number
  t: number
  b: number
}

/** Evenly spaced bands, one per category (geometry.ts `bands`). */
export type Bands = ReturnType<typeof bands>

/**
 * How tall a plot is for its width: in the conversation's column, a band; on a wide sheet (a deck seen large) it
 * gets the height its width asks for instead of lying flat.
 */
export const plotHeight = (W: number, share: number, min: number, max: number) => Math.round(Math.min(W > 720 ? max * 1.7 : max, Math.max(min, W * share)))

// ── Categories across, values up: bars, lines, areas, both; a histogram; a waterfall ──────────────────────

export interface UprightLayout {
  H: number
  f: Frame
  /** Values to pixels, bottom to top. */
  y: Linear
  /** How the value axis writes its ticks. */
  fmt: (v: number) => string
  band: Bands
  /** The middle of category `i`: where its point, its value and its name go. */
  x: (i: number) => number
  /** Every how many categories a name is written under the axis (1: all of them). */
  stride: number
  /** The names under the axis, placed: where each hangs from and on which row (a second row only when a waterfall needs it). */
  names: AxisName[]
  /** Where an area that is filled down to zero stops: zero, or the edge of the scale nearest to it. */
  base: number
  /** Each bar says its value over it: only when it was asked for and every value fits in its band. */
  say: boolean
  /** The categories in view, from ≤ to: all of them, or the window she zoomed to. */
  from: number
  to: number
  /** The milestones in view, their words placed over the plot: on the first line, or the second when they would touch. */
  marks: MarkPlace[]
  /**
   * The words of the target line and where they go: along it where no bar, value, line or other words stand (labels.ts
   * `targetSpot`), or, when there is no such place, on a line of their own over the plot with a dash of the target
   * before them (`key`): the top one, over the values and the milestones. Zoomed, the chart keeps the whole one's
   * choice of that line, so it never grows or shrinks under her finger.
   */
  target?: { words: string; x: number; y: number; anchor: 'start' | 'end'; key: boolean }
}

/** A milestone's words over the plot: where they stand, which line, and as much of them as fits. */
export interface MarkPlace {
  i: number
  /** The hairline's x. */
  x: number
  /** The words: anchored at `tx` by its start, middle or end. */
  text: string
  tx: number
  anchor: 'start' | 'middle' | 'end'
  /** 0: the first line over the plot; 1: the one under it. */
  row: 0 | 1
}

/** The letter of a milestone's words (serif, styles/plot-paint.css .pp-mark), and the room between two on one line. */
export const MARK = { size: 12, gap: 8, line: 15, min: 3, drift: 24 } as const

/** The baseline of a milestone's words over a plot whose top is `top`: just over it, or on the line above for row 0 of two. */
export const markY = (top: number, marks: readonly MarkPlace[], k: MarkPlace) => top - 6 - (marks.some((o) => o.row === 1) ? (1 - k.row) * MARK.line : 0)

/**
 * Where each milestone's words go over a plot from `l` to `r`: centred on its hairline (kept inside the plot); on the
 * first line, or on the second if they would touch the words before; when both lines are taken, just after the words
 * on the freer one, cut to the room left (and left unwritten under three letters, or too far from their hairline: the
 * hairline and the ficha still say it).
 */
export function placeMarks(marks: readonly { i: number; label: string }[], x: (i: number) => number, l: number, r: number): MarkPlace[] {
  const ends: [number, number] = [-Infinity, -Infinity]
  const out: MarkPlace[] = []
  for (const m of [...marks].sort((a, b) => a.i - b.i)) {
    const at = x(m.i)
    const put = (row: 0 | 1, text: string) => {
      const w = textWidth(text, MARK.size)
      let x0 = at - w / 2
      x0 = Math.max(l, Math.min(r - w, x0))
      const anchor = x0 <= l ? 'start' : x0 >= r - w ? 'end' : 'middle'
      out.push({ i: m.i, x: at, text, tx: anchor === 'start' ? l : anchor === 'end' ? r : at, anchor, row })
      ends[row] = x0 + w
    }
    const w = textWidth(m.label, MARK.size)
    const left = Math.max(l, Math.min(r - w, at - w / 2))
    if (left >= ends[0] + MARK.gap) put(0, m.label)
    else if (left >= ends[1] + MARK.gap) put(1, m.label)
    else {
      // Both lines are taken there: on the freer one, just after the words before, as much as fits; unless that is
      // too far from its hairline to belong to it.
      const row: 0 | 1 = ends[1] < ends[0] ? 1 : 0
      const x0 = Math.max(l, ends[row] + MARK.gap)
      const text = x0 - at <= MARK.drift ? fit(m.label, MARK.size, Math.max(0, r - x0)) : ''
      if (text.replace('…', '').length >= MARK.min) {
        out.push({ i: m.i, x: at, text, tx: x0, anchor: 'start', row })
        ends[row] = x0 + textWidth(text, MARK.size)
      } else out.push({ i: m.i, x: at, text: '', tx: at, anchor: 'middle', row })
    }
  }
  return out
}

/** A name under the plot: the category (or, for the edges of a histogram, the boundary) it names, where it hangs from, and its row. */
export interface AxisName {
  key: number
  x: number
  text: string
  anchor: 'start' | 'middle' | 'end'
  row: 0 | 1
}

/** The extra room a second row of names takes under the axis, in px. */
export const NAME_ROW = 13

/** The system's font writes wider than geometry.ts counts: every word is made room for at this much more. */
const WIDER = 1.1

/** Where a name `w` px wide (already counted wide) centred on `at` is written inside 0…W: centred, or hung from the edge it would pass. */
function hung(at: number, w: number, W: number): { x: number; anchor: AxisName['anchor']; left: number } {
  if (at + w / 2 > W) return { x: W, anchor: 'end', left: W - w }
  if (at - w / 2 < 0) return { x: 0, anchor: 'start', left: 0 }
  return { x: at, anchor: 'middle', left: at - w / 2 }
}

/**
 * Where the names under an upright chart go. Normally one every `stride` categories, centred on theirs; one that would
 * leave the chart is written up to its edge, or left out if it would then touch the one before. A histogram writes the
 * edges of its bins, each at the boundary it names. A waterfall never leaves a step out: each name is cut to its band
 * (with an ellipsis), or, when that would leave too little of it, alternated on two rows with twice the room each; only a
 * waterfall of so many steps that not even that keeps four letters falls back to every other name. The words are counted
 * a tenth wider than they measure, as the system draws them.
 */
export function axisNames(m: Upright, o: { band: Bands; x: (i: number) => number; from: number; to: number; stride: number; W: number }): { names: AxisName[]; rows: 1 | 2 } {
  const { band, x, from, to, stride, W } = o
  const out: AxisName[] = []
  const wide = (text: string) => textWidth(text, FS) * WIDER
  if (m.edges?.length) {
    // Boundary k is the middle of the gap between bin k − 1 and bin k (the edge of the first and of the last included).
    const gap = band.step - band.width
    const seen = m.edges
      .filter((e) => e.at >= from && e.at <= to + 1)
      .map((e) => {
        const w = wide(e.text)
        return { e, w, ...hung(band.start(e.at) - gap / 2, w, W) }
      })
    const every = Math.max(1, Math.ceil((Math.max(0, ...seen.map((q) => q.w)) + 8) / band.step))
    // Every `every`-th edge of what is in view, from its first; the last is always written (it says where the bins end),
    // and the one before it makes way if they would touch.
    const chosen = seen.filter((_, k) => k % every === 0 || k === seen.length - 1)
    const last = chosen[chosen.length - 1]
    while (chosen.length > 1 && last && chosen[chosen.length - 2]!.left + chosen[chosen.length - 2]!.w > last.left - 4) chosen.splice(chosen.length - 2, 1)
    for (const q of chosen) out.push({ key: q.e.at, x: q.x, text: q.e.text, anchor: q.anchor, row: 0 })
    return { names: out, rows: 1 }
  }
  const shown = m.labels.map((text, i) => ({ text, i })).filter((q) => q.i >= from && q.i <= to)
  if (m.every && shown.length > 1) {
    // The fewest rows in which every name keeps (nearly) all its letters in the room of its own bands: one if the names
    // lose at most a fifth of theirs, two (twice the room each) if they keep three fifths and four letters at least.
    const room = (bands: number) => (band.step * bands - 3) / WIDER
    const kept = (bands: number, share: number) => shown.every((q) => {
      const letters = fit(q.text, FS, room(bands)).replace('…', '').length
      return letters >= Math.min(q.text.length, 4) && letters >= q.text.length * share
    })
    const rows: 1 | 2 | 0 = kept(1, 0.8) ? 1 : kept(2, 0.6) ? 2 : 0
    if (rows) {
      for (const q of shown) {
        const text = fit(q.text, FS, room(rows))
        const name = hung(x(q.i), wide(text), W)
        out.push({ key: q.i, x: name.x, text, anchor: name.anchor, row: rows === 2 ? ((q.i - from) % 2 === 0 ? 0 : 1) : 0 })
      }
      return { names: out, rows }
    }
  }
  let reached = -Infinity
  for (const q of shown) {
    if ((q.i - from) % stride !== 0) continue
    const text = fit(q.text, FS, band.step * stride - 4)
    const w = wide(text)
    const name = hung(x(q.i), w, W)
    if (name.left < reached + 2) continue
    out.push({ key: q.i, x: name.x, text, anchor: name.anchor, row: 0 })
    reached = name.left + w
  }
  return { names: out, rows: 1 }
}

/** A window of categories, in whole categories inside 0…n−1; none (all of them) when it is not one. */
export function inView(n: number, w: { from: number; to: number } | undefined): { from: number; to: number } {
  if (!w || n < 2 || !Number.isFinite(w.from) || !Number.isFinite(w.to)) return { from: 0, to: Math.max(0, n - 1) }
  const from = Math.max(0, Math.min(n - 1, Math.round(Math.min(w.from, w.to))))
  const to = Math.max(from, Math.min(n - 1, Math.round(Math.max(w.from, w.to))))
  return { from, to }
}

/** The room on the left for a values axis: its widest figure and a little air. */
const axisLeft = (ticks: readonly number[], fmt: (v: number) => string) => Math.ceil(Math.max(...ticks.map((v) => textWidth(fmt(v), FS)))) + 10

/**
 * `window`: the categories she zoomed to (diseno-visuales.md §1.6, «Acercar»). The bands then take only those; the
 * value axis fits what is in view (and, for a line, the point just past each edge, which it reaches towards). The
 * plot itself stays where the whole chart has it, so nothing moves under the cursor or the finger as she zooms and
 * drags the ruler: as tall, as high (the milestones keep the lines the whole chart gives them) and starting at least
 * as far in. `left`: the room the values axis keeps while she moves along at this zoom (`axisRoom`).
 */
export function layoutUpright(m: Upright, W: number, locale: string, o: { window?: { from: number; to: number }; left?: number; tall?: number } = {}): UprightLayout {
  const n = m.labels.length
  const { from, to } = inView(n, o.window)
  const whole = from === 0 && to === Math.max(0, n - 1)
  const full = whole ? undefined : layoutUpright(m, W, locale, { tall: o.tall })
  const near = (i: number) => whole || (i >= from - 1 && i <= to + 1)
  const seen = (i: number) => whole || (i >= from && i <= to)
  const all = [
    ...m.rects.flatMap((r) => (seen(r.i) ? [r.from, r.to] : [])),
    ...m.lines.flatMap((l) => l.values.filter((v, i) => finite(v) && near(i)) as number[]),
    ...m.layers.flatMap((l) => [...l.from.filter((_, i) => near(i)), ...l.to.filter((_, i) => near(i))]),
    ...(m.target ? [m.target.value] : []),
  ]
  // Seen large (`tall`: the height the window leaves it, in its own px), as tall as that allows, never taller than wide.
  let H = plotHeight(W, 0.46, 168, 260)
  if (o.tall) H = Math.max(H, Math.round(Math.min(o.tall, W * 0.72)))
  const probe = linear(all, [0, 1], { zero: m.zero, integer: m.integer })
  const fmt = axisFormat(probe.ticks, m.format, locale)
  // Over the plot: the values axis' name, then a line for the target's words when they have one, the values over the
  // bars and the milestones' lines, nearest the plot.
  const head = m.yLabel ? FS + 8 : 8
  const top = head + (m.say ? FS + 2 : 0)
  // A histogram writes the edge of its last bin under the plot's right edge: it keeps the room for it to stand centred there.
  const f = { l: Math.max(o.left ?? 0, full?.f.l ?? 0, axisLeft(probe.ticks, fmt)), r: m.edges?.length ? 18 : 4, t: top, b: 22 + (m.xLabel ? FS + 6 : 0) }
  const inner = bands(to - from + 1, f.l, W - f.l - f.r, m.pad)
  // Category `i` (of all of them) in the bands of what is in view.
  const band: Bands = { ...inner, start: (i) => inner.start(i - from), center: (i) => inner.center(i - from) }
  const x = (i: number) => band.center(i)
  const stride = labelStride(Math.min(84, Math.max(0, ...(whole ? m.labels : m.labels.slice(from, to + 1)).map((l) => textWidth(l, FS)))), band.step, 6)
  // The names under the axis decide how much room the bottom keeps: a second row, when they are alternated.
  const under = axisNames(m, { band, x, from, to, stride, W })
  if (under.rows === 2) {
    f.b += NAME_ROW
    H += NAME_ROW
  }
  const marks = placeMarks((m.marks ?? []).filter((k) => k.i >= from && k.i <= to), x, f.l, W - f.r)
  // The milestones' words take one line over the plot, or two when they would touch; the plot keeps its height. A
  // chart with milestones keeps the lines the whole of it takes while zoomed where there are fewer, so it does not jump.
  const lines = (at: readonly MarkPlace[]) => (at.some((k) => k.row === 1) ? 2 : 1)
  if (m.marks?.length) {
    const room = Math.max(lines(marks), full ? lines(full.marks) : 0) * MARK.line
    f.t += room
    H += room
  }
  const say = m.say && m.rects.every((r) => textWidth(formatValue(r.to, m.format, locale, { compact: true }), FS) <= band.step - 2)
  let y = linear(all, [H - f.b, f.t], { zero: m.zero, integer: m.integer })
  let target: UprightLayout['target']
  if (m.target) {
    const words = fit(`${m.target.label ? `${m.target.label} ` : ''}${formatValue(m.target.value, m.format, locale, { compact: true })}`, FS, W - f.l - f.r)
    const width = textWidth(words, FS)
    // Words already written over the plot: the values axis' name and the milestones'.
    const written: Box[] = marks.flatMap((k) => {
      if (!k.text) return []
      const w = textWidth(k.text, MARK.size)
      const x0 = k.anchor === 'start' ? k.tx : k.anchor === 'end' ? k.tx - w : k.tx - w / 2
      const at = markY(f.t, marks, k)
      return [{ x0, x1: x0 + w, y0: at - 9, y1: at + 3 }]
    })
    if (m.yLabel) written.push({ x0: 0, x1: textWidth(fit(m.yLabel, FS, W), FS) * 1.25, y0: 0, y1: FS + 3 })
    // Zoomed, the chart keeps the whole one's height: a line of their own only when it gives them one, and otherwise
    // a place all along theirs.
    const spot = full?.target?.key ? undefined : targetSpot({ y: y(m.target.value), width, left: f.l, right: W - f.r, size: FS, top: 0, bottom: H - f.b, fixed: !!full }, [...uprightTaken(m, { band, x, y, say, seen, near, locale }), ...written])
    if (spot) target = { words, ...spot, key: false }
    else {
      // Nowhere along the line: a line of their own over the plot, the top one, which keeps its height (as the
      // milestones do).
      const room = FS + 8
      f.t += room
      H += room
      y = linear(all, [H - f.b, f.t], { zero: m.zero, integer: m.integer })
      target = { words, x: W - f.r, y: head + FS, anchor: 'end', key: true }
    }
  }
  const base = y(Math.min(Math.max(0, y.domain[0]), y.domain[1]))
  return { H, f, y, fmt, band, x, stride, names: under.names, base, say, from, to, marks, target }
}

/** What stands in an upright chart, in plot pixels: its bars, the values written over them and its lines, step by step. */
function uprightTaken(m: Upright, o: { band: Bands; x: (i: number) => number; y: Linear; say: boolean; seen: (i: number) => boolean; near: (i: number) => boolean; locale: string }): Box[] {
  const { band, x, y } = o
  const out: Box[] = []
  for (const r of m.rects) {
    if (!o.seen(r.i)) continue
    const x0 = band.start(r.i) + (band.width / r.slots) * r.slot
    const w = Math.max(1, band.width / r.slots - (r.slots > 1 ? 1 : 0))
    out.push({ x0, x1: x0 + w, y0: Math.min(y(r.from), y(r.to)), y1: Math.max(y(r.from), y(r.to)) })
    if (o.say) {
      const tw = textWidth(formatValue(r.to, m.format, o.locale, { compact: true }), FS)
      const at = r.to >= 0 ? y(r.to) - 5 : y(r.to) + FS + 3
      out.push({ x0: x(r.i) - tw / 2, x1: x(r.i) + tw / 2, y0: at - 8, y1: at + 3 })
    }
  }
  for (const values of [...m.lines.map((l) => l.values), ...m.layers.map((l) => l.to as (number | null)[])]) {
    values.forEach((v, k) => {
      if (!finite(v) || !o.near(k)) return
      const next = values[k + 1]
      const steps = finite(next) && o.near(k + 1) ? 6 : 1
      for (let j = 0; j < steps; j++) {
        const px = steps > 1 ? x(k) + ((x(k + 1) - x(k)) * j) / steps : x(k)
        const py = steps > 1 ? y(v) + ((y(next as number) - y(v)) * j) / steps : y(v)
        out.push({ x0: px - 1.5, x1: px + 1.5, y0: py - 1.5, y1: py + 1.5 })
      }
    })
  }
  return out
}

/**
 * The room the values axis of a zoomed chart keeps while she moves along it: the widest any window of `span`
 * categories needs (one stretch is written «7000», another «10,5 mil»), and never less than the whole chart's. A drag
 * of the ruler or a sideways wheel keeps the span, so the plot does not move sideways under her as the figures change.
 * Every window is looked at once; windows with the same figures are measured once.
 */
export function axisRoom(m: Upright, W: number, locale: string, span: number): number {
  const n = m.labels.length
  const whole = layoutUpright(m, W, locale).f.l
  if (!(span >= 2) || span >= n) return whole
  // At each category, the lowest and highest a window holds there: a bar's own; a line's or an area's also just past
  // each edge of the window (layoutUpright's `seen` and `near`).
  const own = { lo: new Array<number>(n).fill(Infinity), hi: new Array<number>(n).fill(-Infinity) }
  const near = { lo: new Array<number>(n).fill(Infinity), hi: new Array<number>(n).fill(-Infinity) }
  const add = (to: typeof own, i: number, v: number | null | undefined) => {
    if (!finite(v) || i < 0 || i >= n) return
    to.lo[i] = Math.min(to.lo[i]!, v)
    to.hi[i] = Math.max(to.hi[i]!, v)
  }
  for (const r of m.rects) {
    add(own, r.i, r.from)
    add(own, r.i, r.to)
  }
  for (const l of m.lines) l.values.forEach((v, i) => add(near, i, v))
  for (const l of m.layers) {
    l.from.forEach((v, i) => add(near, i, v))
    l.to.forEach((v, i) => add(near, i, v))
  }
  let room = whole
  const measured = new Set<string>()
  for (let from = 0; from + span <= n; from++) {
    const to = from + span - 1
    let lo = m.target ? m.target.value : Infinity
    let hi = m.target ? m.target.value : -Infinity
    for (let i = from; i <= to; i++) [lo, hi] = [Math.min(lo, own.lo[i]!), Math.max(hi, own.hi[i]!)]
    for (let i = Math.max(0, from - 1); i <= Math.min(n - 1, to + 1); i++) [lo, hi] = [Math.min(lo, near.lo[i]!), Math.max(hi, near.hi[i]!)]
    const ticks = linear(lo <= hi ? [lo, hi] : [], [0, 1], { zero: m.zero, integer: m.integer }).ticks
    const key = ticks.join(' ')
    if (measured.has(key)) continue
    measured.add(key)
    room = Math.max(room, axisLeft(ticks, axisFormat(ticks, m.format, locale)))
  }
  return room
}

// ── Names down, values across: horizontal bars, a funnel, progress, a gauge ───────────────────────────────

export interface LyingLayout {
  H: number
  /** The column of names on the left, in px (0: there are none). */
  names: number
  /** Where the bars start and the room kept at their right for the words each one says. */
  l: number
  r: number
  /** How thick a bar is, for the bars its row has. */
  thick: (bars: number) => number
  /** Values to pixels, left to right. */
  x: (v: number) => number
  /** The pixel of zero (or of the edge of the domain nearest to it). */
  zero: number
  /** Each row, where it starts and how tall its bars are. */
  rows: { row: Lying['rows'][number]; at: number; h: number }[]
}

export function layoutLying(m: Lying, W: number): LyingLayout {
  const names = Math.ceil(Math.min(W * 0.36, Math.max(0, ...m.rows.map((r) => textWidth(r.label, 12)))))
  const texts = Math.ceil(Math.max(0, ...m.rows.flatMap((r) => r.bars.map((b) => textWidth(b.text, FS)))))
  const l = names ? names + 10 : 0
  const r = texts + 8
  const thick = (bars: number) => (bars > 1 ? 9 : 12)
  const x = (v: number) => l + ((v - m.domain[0]) / (m.domain[1] - m.domain[0] || 1)) * Math.max(10, W - l - r)
  const zero = x(Math.min(Math.max(0, m.domain[0]), m.domain[1]))
  let top = 2
  const rows = m.rows.map((row) => {
    const h = Math.max(1, row.bars.length) * (thick(row.bars.length) + 3) + 3
    const at = top
    top += h + 9 + (row.note ? FS + 2 : 0)
    return { row, at, h }
  })
  const H = Math.max(18, top - 6)
  return { H, names, l, r, thick, x, zero, rows }
}

// ── Parts of a whole: a ring when they are few, one bar when they are many ───────────────────────────────

export interface PartsLayout {
  /** The parts that are drawn: a finite value over zero. */
  slices: Slice[]
  /** Each part's share of the whole, 0…1, one after the other. */
  parts: { from: number; to: number; share: number }[]
  total: number
  /** More than five parts: one bar split in its parts, as wide as the chart and `bar` px tall, instead of a ring. */
  split: boolean
  bar: number
  /** The ring: the side of its square, its outer and inner radius, and the angles of each part (radians, from the top, clockwise), a hair apart. */
  D: number
  R: number
  r0: number
  arcs: { from: number; to: number }[]
}

export function layoutParts(c: PieChart, W: number): PartsLayout {
  const slices = list(c.slices).filter((x) => x && finite(x.value) && x.value > 0)
  const parts = shares(slices.map((x) => x.value))
  const total = slices.reduce((n, x) => n + x.value, 0)
  const D = Math.round(Math.min(168, Math.max(96, W * 0.4)))
  const R = D / 2 - 1
  const gap = slices.length > 1 ? 0.012 : 0
  const arcs = parts.map((part) => ({ from: part.from * Math.PI * 2 + gap, to: Math.max(part.from * Math.PI * 2 + gap, part.to * Math.PI * 2 - gap) }))
  return { slices, parts, total, split: slices.length > 5, bar: 14, D, R, r0: R * 0.66, arcs }
}

// ── Two numbers each: dots ───────────────────────────────────────────────────────────────────────────────

export interface DotsLayout {
  H: number
  f: Frame
  /** Each series' points that can be drawn (both numbers finite). */
  series: Point[][]
  /** Values to pixels: across and up, and how each axis writes its ticks. */
  x: Linear
  y: Linear
  fx: (v: number) => string
  fy: (v: number) => string
  /** A dot's radius: 4.5 px, or by the root of its size in a bubble chart (from 5 px up to `rMax`). */
  r: (size: number | undefined) => number
  /** The tone each series is painted in (tones.ts): ink for dots, the washes for bubbles. */
  tones: number[]
  /** The words of the points that have a label and a place that touches nothing (dot-words.ts). */
  words: Words[]
}

/** A plain dot's radius, in px: big enough to see on a phone. */
export const DOT = 4.5

/** Each series' points that can be drawn: both numbers finite. A dot's place (s, i) is in these lists. */
export const dotSeries = (c: ScatterChart): Point[][] => list(c.series).map((x) => list(x?.points).filter((q) => q && finite(q.x) && finite(q.y)))

export function layoutDots(c: ScatterChart, W: number, locale: string): DotsLayout {
  const series = dotSeries(c)
  const pts = series.flat()
  const H = plotHeight(W, 0.56, 180, 280)
  const py = linear(pts.map((q) => q.y), [0, 1])
  const fy = axisFormat(py.ticks, c, locale)
  const f = { l: Math.ceil(Math.max(...py.ticks.map((v) => textWidth(fy(v), FS)))) + 10, r: 10, t: c.yLabel ? FS + 10 : 10, b: 22 + (c.xLabel ? FS + 6 : 0) }
  const sizes = pts.map((q) => q.size).filter(finite)
  const big = Math.max(1e-9, ...sizes)
  // A bubble is as big as a tenth of the plot's height at most (22 px on a phone), and never smaller than 5 px.
  const rMax = Math.max(10, Math.min(22, H / 9))
  const r = (size: number | undefined) => (c.type !== 'bubble' ? DOT : finite(size) ? 5 + (rMax - 5) * Math.sqrt(Math.max(0, size) / big) : 5)
  // A bubble is drawn whole inside the plot: the scales keep the biggest one's room on every side (a dot stays on the
  // axes' ends, where its numbers are).
  const room = c.type === 'bubble' && sizes.length ? Math.ceil(r(big)) + 1 : 0
  const y = linear(pts.map((q) => q.y), [H - f.b - room, f.t + room])
  const x: Linear = linear(pts.map((q) => q.x), [f.l + room, W - f.r - room], { count: Math.max(2, Math.min(6, Math.floor((W - f.l) / 70))) })
  const fx = axisFormat(x.ticks, c.xFormat ?? {}, locale)
  const spots = series.flatMap((points, s) => points.map((q, i) => ({ s, i, x: x(q.x), y: y(q.y), r: r(q.size), label: q.label })))
  const words = placeWords(spots, { x0: f.l, x1: W - 2, y0: f.t - 2, y1: H - f.b })
  return { H, f, series, x, y, fx, fy, r, tones: seriesTones(c), words }
}

// ── A grid of numbers: the darker the ink, the more ──────────────────────────────────────────────────────

export interface GridLayout {
  H: number
  /** The names across (columns) and down (rows). */
  xs: string[]
  ys: string[]
  /** The value of row `i`, column `j`, or null where there is none. */
  cell: (i: number, j: number) => number | null
  /** The least and the most of every value (the least is never over 0). */
  lo: number
  hi: number
  /** The column of row names, and each cell's width and height. */
  names: number
  cw: number
  ch: number
  /** The paper left between two cells (each cell is drawn that much smaller than the room it has). */
  gap: number
  /** Every how many columns a name is written under the grid. */
  stride: number
}

export function layoutGrid(c: HeatmapChart, W: number): GridLayout {
  const xs = list(c.x).map(String)
  const ys = list(c.y).map(String)
  const cell = (i: number, j: number) => (finite(c.values?.[i]?.[j]) ? (c.values[i]![j] as number) : null)
  const all = ys.flatMap((_, i) => xs.map((_, j) => cell(i, j))).filter(finite)
  const [lo, hi] = [Math.min(...all, 0), Math.max(...all, 1e-9)]
  const names = Math.ceil(Math.min(W * 0.3, Math.max(0, ...ys.map((l) => textWidth(l, FS))))) + 8
  const cw = (W - names) / Math.max(1, xs.length)
  const ch = Math.max(14, Math.min(26, cw * 0.7))
  const stride = labelStride(Math.min(64, Math.max(0, ...xs.map((l) => textWidth(l, FS)))), cw, 6)
  const H = Math.ceil(ys.length * ch + 20)
  return { H, xs, ys, cell, lo, hi, names, cw, ch, gap: Math.max(2, Math.min(4, cw * 0.07)), stride }
}

// ── Several measures of the same things: a web ───────────────────────────────────────────────────────────

export interface WebLayout {
  /** The web is small: it takes at most 440 px, and its names get the room left on each side. */
  W: number
  H: number
  axes: string[]
  series: RadarChart['series']
  /** The tone each series is painted in (tones.ts). */
  tones: number[]
  /** The centre and the radius of the outer ring. */
  cx: number
  cy: number
  R: number
  /** The point `k` (0…1) of the way from the centre along spoke `i`. */
  at: (i: number, k: number) => Pt
  /** How far along its spoke a value reaches, 0…1 (what is missing reaches nothing). */
  reach: (v: number | null | undefined) => number
  /** The name of each spoke, written just past the outer ring: where, and which side it hangs from. */
  labels: { i: number; text: string; x: number; y: number; anchor: 'start' | 'middle' | 'end' }[]
  /** The name of each series, at its own outermost vertex (web-words.ts): the colours are not the only key. */
  words: WebWord[]
}

/**
 * `room`: seen large, the height of the window left for the chart. The web then takes it (its radius is what the room
 * leaves, less the 52 px its names take over and under it and the 40 its legend takes, halved), as wide as its names
 * allow; in a column it stays as small as it was.
 */
export function layoutWeb(c: RadarChart, W: number, room?: number): WebLayout {
  const axes = list(c.axes).map(String)
  const n = axes.length
  const series = list(c.series).filter((x) => x && Array.isArray(x.values))
  const top = finite(c.max) && c.max > 0 ? c.max : Math.max(1e-9, ...series.flatMap((x) => x.values.filter(finite)))
  const small = Math.round(Math.min(440, W))
  const R = Math.max(40, Math.min(110, small / 2 - 66), room === undefined ? 0 : Math.min(W / 2 - 66, (room - 92) / 2))
  const Wd = room === undefined ? small : Math.round(Math.min(W, Math.max(small, 2 * (R + 66))))
  const H = Math.round(R * 2 + 52)
  const [cx, cy] = [Wd / 2, H / 2]
  const at = (i: number, k: number): Pt => [cx + R * k * Math.sin((i / n) * Math.PI * 2), cy - R * k * Math.cos((i / n) * Math.PI * 2)]
  const reach = (v: number | null | undefined) => Math.min(1, Math.max(0, (finite(v) ? v : 0) / top))
  // Each spoke's name, past the outer ring: beside it, or over or under it where the spoke is vertical; cut to the room left.
  const labels = axes.map((name, i) => {
    const [x, y] = at(i, 1.1)
    const anchor = Math.abs(x - cx) < 6 ? 'middle' : x > cx ? 'start' : 'end'
    return { i, text: fit(name, FS, anchor === 'middle' ? Wd * 0.6 : anchor === 'start' ? Wd - x : x), x, y: y + (y < cy - R * 0.9 ? -2 : y > cy + R * 0.9 ? 10 : 3.5), anchor } as const
  })
  const taken = labels.map((l) => {
    const w = textWidth(l.text, FS) * 1.2
    const x0 = l.anchor === 'start' ? l.x : l.anchor === 'end' ? l.x - w : l.x - w / 2
    return { x0, x1: x0 + w, y0: l.y - 8, y1: l.y + 3 }
  })
  const words = placeWebNames({ W: Wd, H, cx, cy, at, series: series.map((x) => ({ name: String(x.name ?? ''), reach: axes.map((_, i) => (finite(x.values[i]) ? reach(x.values[i]) : 0)) })), taken })
  return { W: Wd, H, axes, series, tones: seriesTones(c), cx, cy, R, at, reach, labels: [...labels], words }
}
