import { categoryLabels, formatShare, formatValue } from './format.ts'
import { linear, stack, waterfall, type Curve } from './geometry.ts'
import { comboBar, FALL, ONE, seriesTones } from './tones.ts'
import type { BarChart, Chart, ComboChart, FunnelChart, HistogramChart, Kpi, KpiChart, LineChart, ProgressChart, Target, ValueFormat, WaterfallChart } from './types.ts'

/*
 * What a drawn chart may say, before a single mark is placed: which charts are pictures at all, and for each the
 * shapes it is made of (bars from where to where, lines with their gaps, the words beside a bar). Pure, so the sums
 * a picture shows can be proved to be the numbers it was given (ui/test/plot.test.ts); chat/Chart.tsx only places
 * these shapes on the paper.
 */

export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
export const list = <T,>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : [])

/** Which charts are drawn (the rest are tables). */
export function drawn(c: Chart): boolean {
  switch (c.type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'combo':
      return list(c.labels).length > 0 && list(c.series).some((x) => list(x?.values).some(finite))
    case 'pie':
    case 'donut':
      return list(c.slices).some((x) => finite(x?.value) && x.value > 0)
    case 'funnel':
      return list(c.stages).some((x) => finite(x?.value))
    case 'histogram':
      return list(c.bins).length > 0
    case 'waterfall':
      return list(c.steps).length > 0
    case 'flow':
      return list(c.links).some((l) => l && typeof l.from === 'string' && typeof l.to === 'string' && l.from !== l.to && finite(l.value) && l.value > 0)
    case 'progress':
      return list(c.items).length > 0
    case 'gauge':
      return finite(c.value) && finite(c.min) && finite(c.max) && c.max > c.min
    case 'scatter':
    case 'bubble':
      return list(c.series).some((x) => list(x?.points).length > 0)
    case 'heatmap':
      return list(c.x).length > 0 && list(c.y).length > 0
    case 'radar':
      return list(c.axes).length >= 3 && list(c.series).length > 0
    case 'kpi':
      return list(c.items).length > 0
    case 'tree':
      return !!c.root && typeof c.root.label === 'string' && c.root.label.trim().length > 0
    case 'calendar':
      return list(c.events).length > 0 || c.view === 'month' || c.view === 'week'
    case 'quadrant':
      return list(c.points).some((p) => p && typeof p.label === 'string' && finite(p.x) && finite(p.y))
    case 'diagram':
      return list(c.nodes).some((n) => n && typeof n.id === 'string' && typeof n.label === 'string')
    default:
      return false
  }
}

/**
 * A line or an area with values at a single moment (the first day of a month, before the second has come) is no line
 * yet: a lonely dot on an empty grid. It is said as figures instead, one for each series with a value, its moment
 * beside its name, in the chart's own format and under its own title.
 */
export function asFigures(c: Chart, locale: string): KpiChart | undefined {
  if (c.type !== 'line' && c.type !== 'area') return undefined
  const labels = list(c.labels).map(String)
  const series = list(c.series).filter((x) => x && Array.isArray(x.values))
  const at = new Set<number>()
  for (const x of series) x.values.forEach((v, i) => finite(v) && i < labels.length && at.add(i))
  if (at.size !== 1) return undefined
  const [i] = [...at] as [number]
  const moment = categoryLabels(labels, locale)[i]!
  // A bare number («1», the first day) says nothing beside a name without the axis's own word («Día 1»): it is left out.
  const when = c.xLabel ? `${c.xLabel} ${moment}` : /^\s*\d+\s*$/.test(moment) ? undefined : moment
  const format: ValueFormat = {}
  if (c.format !== undefined) format.format = c.format
  if (c.currency !== undefined) format.currency = c.currency
  if (c.unit !== undefined) format.unit = c.unit
  if (c.decimals !== undefined) format.decimals = c.decimals
  const items = series.flatMap((x): Kpi[] => (finite(x.values[i]) ? [{ ...format, label: String(x.name || c.title || ''), value: x.values[i] as number, ...(when ? { note: when } : {}) }] : []))
  const out: KpiChart = { ...format, type: 'kpi', items }
  if (c.title !== undefined) out.title = c.title
  if (c.subtitle !== undefined) out.subtitle = c.subtitle
  if (c.caption !== undefined) out.caption = c.caption
  return out
}

// ── Categories across, values up: bars, lines, areas, both; a histogram; a waterfall ──

export interface Rect {
  i: number
  /** Which of the `slots` bars of its category this is (grouped bars sit side by side). */
  slot: number
  slots: number
  from: number
  to: number
  /** The series it belongs to, as the legend and the keys count them (what the light and the legend's solo ask for). */
  series: number
  /** The tone it is painted in (tones.ts decides it; the series is another thing). */
  tone: number
  dim?: boolean
  square?: boolean
}
export interface Line {
  series: number
  tone: number
  values: (number | null)[]
  dim?: boolean
  /** Filled down to zero (an area). */
  fill?: boolean
}
export interface Upright {
  labels: string[]
  rects: Rect[]
  lines: Line[]
  /** Stacked areas: each between its own sums. */
  layers: { series: number; tone: number; from: number[]; to: number[] }[]
  /** Hairlines joining a waterfall's steps: after category `i`, at `level`. */
  links: { i: number; level: number }[]
  curve: Curve
  zero: boolean
  integer: boolean
  pad: number
  format: ValueFormat
  target?: Target
  xLabel?: string
  yLabel?: string
  /** One series of few bars: each says its value. */
  say: boolean
  /** Milestones on the axis: the category each stands on and what happened (at most 12, one per category). */
  marks?: { i: number; label: string }[]
  /**
   * What is written under the axis when it is not one name per category every so often: a histogram writes the edges of
   * its bins, each at the boundary it names (`at` counts boundaries: 0 is the left edge of the first bin); a waterfall
   * writes every step, cut to its band or alternated on two rows, and never leaves one out (the total is the answer).
   */
  edges?: { at: number; text: string }[]
  every?: boolean
}

export function upright(c: BarChart | LineChart | ComboChart, locale: string): Upright {
  const raw = list(c.labels).map(String)
  const labels = categoryLabels(raw, locale)
  const n = labels.length
  const series = list(c.series).filter((x) => x && Array.isArray(x.values))
  const values = series.map((x) => Array.from({ length: n }, (_, i) => (finite(x.values[i]) ? (x.values[i] as number) : null)))
  const isBar = (j: number) => (c.type === 'bar' ? true : c.type === 'combo' ? comboBar(series[j], j) : false)
  // One decision for the colour of every series (tones.ts), shared with the legend and the ficha.
  const tones = seriesTones(c)
  const barIdx = series.map((_, j) => j).filter(isBar)
  const stacked = (c.type === 'bar' || c.type === 'area') && c.stacked === true && series.length > 1
  const highlight = 'highlight' in c ? c.highlight : undefined
  const out: Upright = { labels, rects: [], lines: [], layers: [], links: [], curve: c.type === 'line' || c.type === 'area' ? (c.curve ?? 'smooth') : 'smooth', zero: barIdx.length > 0 || c.type === 'area', integer: c.format === 'integer', pad: barIdx.length ? 0.3 : 0, format: c, target: c.target && finite(c.target.value) ? c.target : undefined, xLabel: c.xLabel, yLabel: c.yLabel, say: false }
  if (stacked) {
    const sums = stack(values, n)
    if (c.type === 'bar') sums.forEach((col, j) => col.forEach(([from, to], i) => from !== to && out.rects.push({ i, slot: 0, slots: 1, from, to, series: j, tone: tones[j]!, square: true, dim: !!highlight && labels[i] !== highlight && raw[i] !== highlight })))
    else sums.forEach((col, j) => out.layers.push({ series: j, tone: tones[j]!, from: col.map((v) => v[0]), to: col.map((v) => v[1]) }))
    out.marks = marksOf(c, raw, labels)
    return out
  }
  barIdx.forEach((j, slot) =>
    values[j]!.forEach((v, i) => {
      if (v !== null) out.rects.push({ i, slot, slots: barIdx.length, from: 0, to: v, series: j, tone: tones[j]!, dim: c.type === 'bar' && !!highlight && labels[i] !== highlight && raw[i] !== highlight })
    }),
  )
  series.forEach((x, j) => {
    if (!isBar(j)) out.lines.push({ series: j, tone: tones[j]!, values: values[j]!, fill: c.type === 'area', dim: c.type !== 'combo' && !!highlight && x.name !== highlight })
  })
  out.say = barIdx.length === 1 && series.length === 1 && n <= 12
  out.marks = marksOf(c, raw, labels)
  return out
}

/** A chart's milestones on its categories: on the label as written or as the axis shows it; one per category, 12 at most. */
function marksOf(c: BarChart | LineChart | ComboChart, raw: string[], labels: string[]): Upright['marks'] {
  const seen = new Set<number>()
  const out: NonNullable<Upright['marks']> = []
  for (const m of list(c.marks)) {
    if (!m || typeof m.at !== 'string' || typeof m.label !== 'string' || !m.label.trim()) continue
    let i = raw.indexOf(m.at)
    if (i < 0) i = labels.indexOf(m.at)
    if (i < 0 || seen.has(i)) continue
    seen.add(i)
    out.push({ i, label: m.label })
    if (out.length === 12) break
  }
  return out.length ? out : undefined
}

export function histogram(c: HistogramChart, locale: string): Upright {
  const bins = list(c.bins).filter((b) => b && finite(b.count))
  const f = (v: number) => formatValue(v, c, locale, { compact: true })
  // The edges of the bins, each at the boundary it names: the left edge of every bin (for bins that touch, the one
  // number of the boundary they share) and the right edge of a bin that does not meet the next, or is the last. Two
  // numbers for one boundary (a gap between bins) are one: the first.
  const edges: { at: number; text: string }[] = []
  const put = (at: number, text: string) => {
    if (!edges.some((e) => e.at === at)) edges.push({ at, text })
  }
  bins.forEach((b, i) => {
    put(i, f(b.from))
    if (!bins[i + 1] || bins[i + 1]!.from !== b.to) put(i + 1, f(b.to))
  })
  return {
    labels: bins.map((b) => `${f(b.from)}–${f(b.to)}`),
    rects: bins.map((b, i) => ({ i, slot: 0, slots: 1, from: 0, to: b.count, series: 0, tone: ONE, square: true })),
    lines: [],
    layers: [],
    links: [],
    curve: 'straight',
    zero: true,
    integer: true,
    pad: 0.06,
    format: {},
    xLabel: c.xLabel,
    yLabel: c.yLabel,
    say: false,
    edges,
  }
}

export function falls(c: WaterfallChart): Upright {
  const steps = list(c.steps).filter((x) => x && typeof x.label === 'string')
  const sums = waterfall(steps)
  return {
    labels: steps.map((x) => x.label),
    // Up in sea, down in rose, a total in ink (a wash of it, like the rest): three things, three tones.
    rects: sums.map((w, i) => ({ i, slot: 0, slots: 1, from: w.from, to: w.to, series: 0, tone: w.total ? FALL.total : w.to >= w.from ? FALL.up : FALL.down, square: true })),
    lines: [],
    layers: [],
    links: sums.slice(0, -1).map((w, i) => ({ i, level: w.to })),
    curve: 'straight',
    zero: true,
    integer: c.format === 'integer',
    pad: 0.3,
    format: c,
    say: false,
    every: true,
  }
}

// ── Names down, values across: horizontal bars, a funnel, progress ──

/** One piece of a bar: from where to where, the series it is of (for the legend's solo) and the tone it is painted in. */
export interface Seg {
  from: number
  to: number
  series: number
  tone: number
}
export interface Bar {
  segs: Seg[]
  text: string
  /** A tick on the bar (a goal). */
  mark?: number
  dim?: boolean
}
export interface Lying {
  rows: { label: string; note?: string; bars: Bar[] }[]
  domain: [number, number]
  /** Each bar lies on a track of the whole width (progress). */
  track: boolean
}

export function lying(c: BarChart, locale: string): Lying {
  const raw = list(c.labels).map(String)
  const labels = categoryLabels(raw, locale)
  const series = list(c.series).filter((x) => x && Array.isArray(x.values))
  const n = labels.length
  const values = series.map((x) => Array.from({ length: n }, (_, i) => (finite(x.values[i]) ? (x.values[i] as number) : null)))
  const say = (v: number) => formatValue(v, c, locale, { compact: true })
  const dim = (i: number) => !!c.highlight && labels[i] !== c.highlight && raw[i] !== c.highlight
  const tones = seriesTones(c)
  let rows: Lying['rows']
  if (c.stacked && series.length > 1) {
    const sums = stack(values, n)
    rows = labels.map((label, i) => ({ label, bars: [{ segs: sums.map((col, j) => ({ from: col[i]![0], to: col[i]![1], series: j, tone: tones[j]! })).filter((x) => x.from !== x.to), text: say(values.reduce((t, col) => t + (col[i] ?? 0), 0)), dim: dim(i) }] }))
  } else rows = labels.map((label, i) => ({ label, bars: values.flatMap((col, j) => (col[i] === null ? [] : [{ segs: [{ from: 0, to: col[i] as number, series: j, tone: tones[j]! }], text: say(col[i] as number), dim: dim(i) }])) }))
  const all = rows.flatMap((r) => r.bars.flatMap((b) => b.segs.flatMap((x) => [x.from, x.to])))
  const scale = linear([...all, ...(c.target && finite(c.target.value) ? [c.target.value] : [])], [0, 1], { zero: true })
  if (c.target && finite(c.target.value)) for (const r of rows) for (const b of r.bars) b.mark = c.target.value
  return { rows, domain: scale.domain, track: false }
}

export function funnel(c: FunnelChart, locale: string): Lying {
  const stages = list(c.stages).filter((x) => x && finite(x.value))
  const first = stages[0]?.value ?? 0
  return {
    rows: stages.map((x, i) => ({ label: String(x.label), bars: [{ segs: [{ from: 0, to: Math.max(0, x.value), series: 0, tone: ONE }], text: `${formatValue(x.value, c, locale, { compact: true })}${i && first ? ` · ${formatShare(x.value, first, locale)}` : ''}` }] })),
    domain: [0, Math.max(1e-9, ...stages.map((x) => x.value))],
    track: false,
  }
}

export function progress(c: ProgressChart, locale: string): Lying {
  const items = list(c.items).filter((x) => x && finite(x.value) && finite(x.max))
  return {
    rows: items.map((x) => ({ label: String(x.label), note: x.note, bars: [{ segs: [{ from: 0, to: x.max > 0 ? Math.min(1, Math.max(0, x.value / x.max)) : 0, series: 0, tone: ONE }], text: `${formatValue(x.value, c, locale, { compact: true })} / ${formatValue(x.max, c, locale, { compact: true })}` }] })),
    domain: [0, 1],
    track: true,
  }
}
