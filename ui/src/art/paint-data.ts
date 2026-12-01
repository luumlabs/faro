import { prepareShake, type Toward } from './marks-data.ts'

export type { Toward }

/*
 * Washes for the shapes of data (bars, areas, slices, the tide, the calendar's blots), with the hand in the path:
 * the same technique as the small drawings (arte-de-faro.md §3.3), at pixel scale and without any filter. Each shape
 * becomes two flat layers: the water (body, with its rim) and the pigment that settled inside it (pool), shrunk
 * towards the shape's own middle and dropped a little. The exact ink edge of each value is drawn apart, precise:
 * exactness over a soft paint is Faro's signature.
 *
 * Where the pigment settles is the shape's: a bar or a blot towards its centre (the default); a slice of a ring
 * round the ring's middle, `{ to: 'ring', cx, cy }`, so none falls into the hole; an area under a line towards its
 * base, `{ to: 'base', y }`, so none rises above the line and it reaches both ends.
 *
 * Only paths written by the app's own geometry (components/chat/visual/geometry.ts) come here: M L H V Q C Z,
 * absolute. An arc (`A`) is refused: the parser cannot read it, so a slice is written with `sectorPath`, in cubic
 * Béziers. Nothing written by the model is ever a path.
 */

export interface Hand {
  /** How far the water's edge moves, in pixels. */
  amount: number
  /** Over how many pixels it goes back and forth. */
  wave: number
  /** The pigment that settled: the shape shrunk to this towards its centre… */
  settle: number
  /** …and dropped this much (x, y), in pixels. */
  drop: readonly [number, number]
  /** Points sampled this many times further apart than in a small drawing (where a line is cut every 2.6). */
  step: number
}

/** The hands of the data: a chart's shapes, the tide's long water and the calendar's small blots. */
export const HAND = {
  /** The water's edge moves about 1 px over a 16 px wave. */
  chart: { amount: 1.1, wave: 16, settle: 0.88, drop: [0.4, 0.8], step: 2 },
  /** The tide is wide and low: a slower, larger tremor, and pigment that hardly shrinks along it. */
  tide: { amount: 2.4, wave: 15, settle: 0.94, drop: [0.6, 1.2], step: 2 },
  /** A blot of 3–18 px: the hand of a small drawing (marks-data.ts) at about 1.2 its scale. */
  blot: { amount: 1, wave: 6.2, settle: 0.74, drop: [0.36, 0.66], step: 0.7 },
} as const satisfies Record<string, Hand>

/** What a shape may be: absolute M L H V Q C Z with numbers. Anything else (an arc, a relative command) is refused. */
const PLAIN = /^[MLHVQCZ0-9.,\s-]*$/

/**
 * A shape, painted: `body` (fill with the tone at about .72, its rim at .9 px) and `pool` (the settled pigment, at
 * about .34), settled `toward` the shape's middle (see above). Same path and seed, same strings, on every device.
 */
export function paintShape(d: string, seed: number, hand: Hand = HAND.chart, toward: Toward = { to: 'middle' }): { body: string; pool: string } {
  if (!PLAIN.test(d)) throw new RangeError('paintShape paints only absolute M L H V Q C Z paths (an arc is written with sectorPath)')
  if (!/\d/.test(d)) return { body: '', pool: '' }
  const layer = prepareShake(d, seed, hand.step)
  const at = { amount: hand.amount, wave: hand.wave, digits: 1 }
  return {
    body: layer({ ...at, salt: 40 }),
    pool: layer({ ...at, amount: hand.amount * 1.5, salt: 80, settle: { k: hand.settle, dx: hand.drop[0], dy: hand.drop[1], toward } }),
  }
}

/**
 * Shapes narrower than this, or more than this many in one chart, stay precise: paint would only blur them. And a
 * chart's painted paths stay under `maxBytes` (diseno-visuales.md §4.3): about `bytesPerPx / step` bytes for each
 * pixel of outline, body and pool together.
 */
export const PAINTS = { minWidth: 6, maxShapes: 160, maxBytes: 150_000, bytesPerPx: 20 } as const

/**
 * Whether a chart's shapes are painted: each at least 6 px wide and at most 160 of them; and, given the outline of
 * all of them together (`perimeterPx`), only if their paths stay within the chart's 150 KB. What is not painted stays
 * precise, with its exact edge of ink: never wrong, only plainer.
 */
export function paints(widthPx: number, shapes: number, perimeterPx = 0, hand: Hand = HAND.chart): boolean {
  return widthPx >= PAINTS.minWidth && shapes <= PAINTS.maxShapes && (perimeterPx * PAINTS.bytesPerPx) / hand.step <= PAINTS.maxBytes
}
