import type { Chart } from './types.ts'

/*
 * The tone every series of a chart is drawn in, decided here and nowhere else: the plot (plot.ts), the legend
 * (chat/Chart.tsx), the ficha (readout.ts) and the dots of a light all ask `seriesTones`, so a series is the same
 * colour on the paper, in the legend and in its row of the ficha. A tone is a number, 0 to 5, the class `s0`…`s5` of
 * styles/plot.css: ink, sea, light, rose, sand and the faint ink.
 *
 * What a series is drawn as decides its order. A SHAPE (a bar, a stacked part, a slice, a bubble, a web's polygon, the
 * area under a line) is a wash, so the pigments come first and the ink after them, diluted, never as a slab. A LINE (and
 * a plain dot) is ink: ink first, then the pigments, as a pen would. In a combo the bars take the shapes' order and the
 * lines the ink first, and a line never takes a tone a bar has.
 *
 * Past the sixth the colours start over, and then not quietly: the seventh series is the first one's tone with the number
 * of its lap added (6 for the second lap), which the class ignores and the drawing reads as the pen hatch the sand
 * already wears. A reader never has two parts of one whole in the same dress.
 */

export const INK = 0
export const SEA = 1
export const LIGHT = 2
export const ROSE = 3
export const SAND = 4
export const FAINT = 5

/** How many tones there are: a seventh series starts over, hatched (`lap`). */
export const TONES = 6

/** The order of a shape's tones: sea, light, rose, sand, then the ink, then the faint ink. */
export const SHAPE_ORDER: readonly number[] = [SEA, LIGHT, ROSE, SAND, INK, FAINT]
/** The order of a line's tones (and of a plain dot's): ink first. */
export const LINE_ORDER: readonly number[] = [INK, SEA, LIGHT, ROSE, SAND, FAINT]

/** The `k`-th tone of an order, with the number of its lap added: the colours start over, but never as they were. */
const nth = (order: readonly number[], k: number): number => {
  const n = Math.max(0, Math.floor(k))
  return order[n % order.length]! + TONES * Math.floor(n / order.length)
}

/** Which time round the colours a tone is on: 0 for the first six, 1 for the next, and so on. */
export const lap = (n: number): number => Math.floor(Math.max(0, n) / TONES)

/** The colour a tone number stands for, without its lap: 0 to 5, the class `s0`…`s5` of styles/plot.css. */
export const hue = (n: number): number => ((Math.floor(n) % TONES) + TONES) % TONES

/** Whether a tone is a repeat (a later lap) and so wears the pen hatch, in the drawing and in its legend's drop. */
export const hatched = (n: number): boolean => lap(n) > 0

/** The tone of the `k`-th shape of a chart (0 is the first). */
export const shapeTone = (k: number): number => nth(SHAPE_ORDER, k)
/** The tone of the `k`-th line of a chart (0 is the first). */
export const lineTone = (k: number): number => nth(LINE_ORDER, k)

/** A waterfall says three things: what goes up (sea), what goes down (rose) and a total (the ink, as a wash). */
export const FALL = { up: SEA, down: ROSE, total: INK } as const

/** What a chart of one measure (a histogram, a funnel, progress, a grid of numbers) is painted in: sea. */
export const ONE = SEA

/** The series a bar, line, area, combo or web draws: the ones with values, in the order every reader counts them. */
const withValues = (series: unknown): { kind?: string }[] => (Array.isArray(series) ? series.filter((x): x is { kind?: string } => !!x && typeof x === 'object' && Array.isArray((x as { values?: unknown }).values)) : [])

/** The series of dots (scatter, bubble): every one given, each with its own points. */
const ofDots = (series: unknown): unknown[] => (Array.isArray(series) ? series : [])

/** The parts a pie or a donut draws: a finite value over zero (layout.ts `layoutParts`). */
const parts = (slices: unknown): unknown[] => (Array.isArray(slices) ? slices.filter((x) => !!x && typeof x === 'object' && Number.isFinite((x as { value?: unknown }).value) && (x as { value: number }).value > 0) : [])

/** Whether series `j` of a combo is drawn as bars: it says so, and without a word the first is bars and the rest lines. */
export const comboBar = (x: { kind?: string } | undefined, j: number): boolean => (x?.kind ?? (j === 0 ? 'bar' : 'line')) === 'bar'

/** How a series is painted: the tone, and whether it is a shape (a wash) or a line or a plain dot (ink). */
export interface SeriesStyle {
  tone: number
  shape: boolean
}

/**
 * The tone of each series of a chart, in the order the chart draws them (what has no values is not a series, as in
 * plot.ts); for a pie or a donut, of each part. Charts whose parts are not series (a histogram, a funnel, progress, a
 * grid of numbers) have one: the tone the whole is painted in. A waterfall, which says three things, has none: its
 * tones are `FALL`. `shape` tells an ink wash (a bar of the fifth series) from the ink of a line.
 */
export function seriesStyles(c: Chart): SeriesStyle[] {
  const shapes = (n: number) => Array.from({ length: n }, (_, j): SeriesStyle => ({ tone: shapeTone(j), shape: true }))
  const lines = (n: number) => Array.from({ length: n }, (_, j): SeriesStyle => ({ tone: lineTone(j), shape: false }))
  switch (c.type) {
    case 'bar':
    case 'area':
    case 'radar':
      return shapes(withValues(c.series).length)
    case 'bubble':
      return shapes(ofDots(c.series).length)
    case 'line':
      return lines(withValues(c.series).length)
    case 'scatter':
      return lines(ofDots(c.series).length)
    case 'combo': {
      const series = withValues(c.series)
      let bars = 0
      const bar = series.map((x, j) => (comboBar(x, j) ? shapeTone(bars++) : undefined))
      // The lines: ink first, and never a tone a bar has (unless there are more series than tones).
      const taken = new Set(bar.filter((t): t is number => t !== undefined))
      const free = LINE_ORDER.filter((t) => !taken.has(t))
      const pool = free.length ? free : LINE_ORDER
      let line = 0
      return series.map((_, j): SeriesStyle => (bar[j] !== undefined ? { tone: bar[j]!, shape: true } : { tone: nth(pool, line++), shape: false }))
    }
    case 'pie':
    case 'donut':
      return shapes(parts(c.slices).length)
    case 'histogram':
    case 'funnel':
    case 'progress':
    case 'heatmap':
      return [{ tone: ONE, shape: true }]
    default:
      return []
  }
}

/** The tone of each series of a chart (`seriesStyles`, without whether it is a shape). */
export const seriesTones = (c: Chart): number[] => seriesStyles(c).map((x) => x.tone)
