import type { CSSProperties } from 'react'
import { seedOf, shake } from '../../art/marks-data.ts'
import { HAND, paintShape, paints, type Hand, type Toward } from '../../art/paint-data.ts'
import { hue } from '../../components/chat/visual/tones.ts'
import { tone } from './tone.ts'

/*
 * La pintura: the shapes of a chart as washes with the hand in the path (diseno-visuales.md §1.6, arte-de-faro.md
 * §3.3, art/paint-data.ts). A bar of sea, light, rose or sand, an area under a line, a slice, a web's polygon: the
 * water's body with its rim, the pigment that settled inside, and, drawn apart and precise, the edge of ink at the
 * value. Exactness over a soft paint. No filter anywhere: the tremor is in the path, so tens of them cost nothing to
 * draw, and the same chart is painted the same on every device.
 *
 * What is too thin or too many (`paints`) stays precise: never wrong, only plainer. Every tone is a wash when it is a
 * shape, the ink and the faint ink too: diluted, with the darker pool settled in it (styles/plot-paint.css), never a
 * flat slab. Lines and plain dots are the only things drawn as pure ink.
 */

/**
 * One stroke of a brush a few pixels wide (the gauge's value): a gentler hand than a bar's, so a stroke 6 px wide
 * wobbles and does not tear. (The hands of art/paint-data.ts are for shapes; this one is this family's own.)
 */
const BRUSH: Hand = { amount: 0.55, wave: 10, settle: 0.8, drop: [0.2, 0.3], step: 1.4 }
/**
 * A dab of water the size of a cell (24 × 14 px): its edge moves a little less than a bar's, over a shorter wave. Only
 * its water is drawn from this hand: a cell's pool is a blob of its own (components/chat/visual/dab.ts), painted with the
 * same hand, because the settled copy a shape would carry is the cell shrunk, and a smaller box inside a box is a keycap.
 * The points are as far apart as a chart's, so 144 cells stay within budget.
 */
const CELL: Hand = { amount: 0.9, wave: 7, settle: 0.6, drop: [0.3, 0.55], step: 2 }
const HANDS = { chart: HAND.chart, brush: BRUSH, cell: CELL } as const

/** Painted shapes kept by their path and seed (and where their pigment settles): back in a conversation, nothing is painted again. */
const KEPT = 4000
const kept = new Map<string, { body: string; pool: string }>()

export function painted(d: string, seed: number, toward?: Toward, hand: keyof typeof HANDS = 'chart'): { body: string; pool: string } {
  const key = `${hand}|${seed}|${toward ? `${toward.to}${'y' in toward ? toward.y : ''}${'cx' in toward ? `${toward.cx},${toward.cy}` : ''}` : ''}|${d}`
  const hit = kept.get(key)
  if (hit) {
    kept.delete(key)
    kept.set(key, hit)
    return hit
  }
  const out = paintShape(d, seed, HANDS[hand], toward)
  kept.set(key, out)
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
  return out
}

/** A chart's own tremor: the same chart, the same paint; each shape its own. */
export const seedFor = (name: string) => seedOf(`chart:${name}`)
export const shapeSeed = (seed: number, k: number) => (seed + k * 7919) >>> 0

/** Whether a chart's washed shapes are painted: each wide enough, few enough, and all their paths within budget. */
export function paintsAll(shapes: readonly { w: number; perimeter: number }[]): boolean {
  if (!shapes.length) return false
  return paints(Math.min(...shapes.map((s) => s.w)), shapes.length, shapes.reduce((n, s) => n + s.perimeter, 0))
}

/**
 * One shape of data, in tone `n`: painted when `paint`, precise otherwise (the class `fill`: the same wash without the
 * hand in its edge). `className` and `style` go on what is drawn (its way in, when it has just arrived).
 */
export function WashShape({ d, seed, n, paint, toward, className, style, fill }: { d: string; seed: number; n: number; paint: boolean; toward?: Toward; className?: string; style?: CSSProperties; fill?: string }) {
  const cls = `${tone(n)}${className ? ` ${className}` : ''}`
  if (!paint || !d) return <path d={d} className={`fill ${cls}`} style={fill ? { ...style, fill } : style} />
  const p = painted(d, seed, toward)
  return (
    <g className={`pp-wash ${cls}`} style={style}>
      <path className="pp-body" d={p.body} style={fill ? { fill } : undefined} />
      <path className="pp-pool" d={p.pool} />
    </g>
  )
}

/** Each tone's colour by name: a gradient's stops do not inherit the --c of the shape that uses it. */
export const TONE_VAR = ['var(--ink)', 'var(--wash-sea)', 'var(--wash-light)', 'var(--wash-rose)', 'var(--wash-sand)', 'var(--ink-faint)'] as const

/**
 * What an area is washed with, by its tone. A single area fades from its line down to its base, from .72 (as much
 * pigment as a bar has) to .25: a wash that thins out, never one that turns into paper. A band of a stack is even all
 * through (.55): each is a layer of its own between two lines, and a layer that fades would leave the one under it
 * looking like the bottom of the page. The ink and the faint ink, when a shape falls on them, are the same wash much
 * thinner (the ink is the darkest thing there is).
 */
export function AreaFade({ id, n, even }: { id: string; n: number; even?: boolean }) {
  const t = hue(n)
  const ink = t === 0 || t === 5
  const [top, foot] = even ? (ink ? [0.14, 0.14] : [0.55, 0.55]) : ink ? [0.16, 0.08] : [0.72, 0.25]
  return (
    <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stopColor={TONE_VAR[t]} stopOpacity={top} />
      <stop offset="1" stopColor={TONE_VAR[t]} stopOpacity={foot} />
    </linearGradient>
  )
}

/**
 * The drying edge of a wash under its line: where the water dried, the pigment gathered. A band of the tone at about
 * .9 right under the line that thins out into the body over four or five pixels, in three steps too small to read as
 * stripes. It is the line's own path, drawn three times (a wide stroke at a low strength, then narrower and stronger)
 * from one copy of it, each moved down half its width so the band lies under the line and not across it: no filter, no
 * clip, and the bytes of one more line.
 */
export function DryEdge({ id, d, n }: { id: string; d: string; n: number }) {
  if (!d) return null
  return (
    <g className={`pp-dry ${tone(n)}`}>
      <defs>
        <path id={id} d={d} />
      </defs>
      {DRY.map((w, k) => (
        <use key={k} href={`#${id}`} className={`pp-dry-${k}`} transform={`translate(0 ${w / 2})`} />
      ))}
    </g>
  )
}

/** How wide the strokes of a drying edge are, widest first, in px (styles/plot-paint.css `.pp-dry-0`…`.pp-dry-2`). */
const DRY = [11, 6.5, 3] as const

/** The pen strokes of the sand hatch, at 45°, shaken once (a tile of 12 px: two strokes). */
const HATCH = shake('M-3 3L3 -3M-3 15L15 -3M9 15L15 9', seedOf('chart:hatch'), { amount: 0.35, wave: 5, step: 1, digits: 1 })

/**
 * The sand's hatch, so it is not only a colour (with four series or more, sand and rose are close at night): a tile
 * of strokes already shaken by the hand, in ink at .16.
 */
export function Hatch({ id }: { id: string }) {
  return (
    <pattern id={id} width="12" height="12" patternUnits="userSpaceOnUse">
      <path d={HATCH} fill="none" stroke="var(--ink)" strokeOpacity="0.16" strokeWidth="0.8" strokeLinecap="round" />
    </pattern>
  )
}

/** The exact edge of ink at a value: a short stroke across the end of a washed bar. */
export function Edge({ x0, y0, x1, y1, className, style }: { x0: number; y0: number; x1: number; y1: number; className?: string; style?: CSSProperties }) {
  const r = (v: number) => Math.round(v * 10) / 10
  return <path className={`pp-edge${className ? ` ${className}` : ''}`} d={`M${r(x0)} ${r(y0)}L${r(x1)} ${r(y1)}`} style={style} />
}
