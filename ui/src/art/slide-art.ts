import { draw, f, k, O, poly, R, ring, seedOf, shake, w, type Spec, type Stroke } from './marks-data.ts'
import { paintShape, paints, type Hand } from './paint-data.ts'
import type { Tone } from '../components/chat/visual/types.ts'

/*
 * The hand of the slides (docs/visual/arte-de-faro.md §3.3, §11.3): the small marks, the blots and the horizon a
 * slide is drawn with, in place of boxes, badges and stock icons. Pure and filter-free, like the charts' paint
 * (art/paint-data.ts): the tremor is in the path, so a deck with tens of them costs nothing to draw, and the same slide
 * is drawn the same on every device. chat/SlideArt.tsx puts them on the page; ui/test/laminas-arte.test.ts proves them.
 *
 * What a tone says is said as the house says emphasis: a wash under the word (sea, light, rose), never a pill, a
 * chip or a coloured capital. The words stay in ink.
 */

/** The three washes a tone can ask for, and sand for what has none. */
export type WashName = 'sea' | 'light' | 'rose' | 'sand'

/**
 * The wash a tone is drawn on: good is the calm sea, warning and accent the light, bad the rose of the tower's band.
 * Neutral has none (it is only ink), so that a wash always means something.
 */
export function toneWash(tone: Tone | undefined): WashName | undefined {
  switch (tone) {
    case 'good':
      return 'sea'
    case 'warning':
    case 'accent':
      return 'light'
    case 'bad':
      return 'rose'
    default:
      return undefined
  }
}

// ── The small marks: an answer, the index, the agenda ────────────────────────────────────────────────────────────────────────────

/** A slide's marks are a touch heavier than the controls' (art/controls.ts): they are drawn larger and read from further. */
const ink = (d: string, o = 0.9) => k(d, 1.1, o)
const faint = (d: string, o = 0.55) => k(d, 0.9, o)

/** A stroke through points (x, y, x, y…): the hand rounds what is not a corner and leaves the corners as they are. */
const through = (...p: number[]) => p.reduce((d, v, i) => d + (i % 2 ? ` ${v}` : `${i ? 'L' : 'M'}${v}`), '')

/** The loose shape a wash sits on: a blot that is not quite round, and one that is not quite square. */
const ROUND = poly([4.4, 11.6, 5, 7.6, 7.4, 5.2, 12.2, 4.6, 16.8, 5.4, 19.3, 8.6, 19.7, 12.4, 18.6, 16.6, 15.4, 19, 11.6, 19.5, 7.2, 18.6, 4.8, 15.6])
const TICK = through(7.4, 12.6, 10.8, 16.8, 17.6, 7.2)

/**
 * What is marked by hand on a slide: an answered question (the sea with its tick), the deck's index, and the points of
 * the agenda, where the place she is at is the light with a dot of ink. A plan's steps are the board's own marks
 * (art/outline-art.ts), on a slide as in the conversation.
 */
export const SLIDE_MARKS = {
  stepDone: [w('sea', ROUND, 0.9), ink(TICK, 0.92)],
  /** The deck's index, for its bar: four small sheets, the first one lit; at the weight of the bar's other drawings. */
  index: [w('light', R(4.8, 4.8, 7.2, 6.2, 1.6), 0.95), k(R(4.2, 4.2, 7.4, 6.4, 1.6), 0.95, 0.86), k(R(13.2, 4.2, 7.4, 6.4, 1.6), 0.95, 0.86), k(R(4.2, 13.4, 7.4, 6.4, 1.6), 0.95, 0.86), k(R(13.2, 13.4, 7.4, 6.4, 1.6), 0.95, 0.86)],
  here: [w('light', ROUND, 1), f('ink', O(12, 12, 3.4), 0.9)],
  past: [f('ink', O(12, 12, 2.4), 0.5)],
  next: [faint(ring(12, 12, 4.2), 0.6)],
} as const satisfies Record<string, readonly Spec[]>

export type SlideMarkName = keyof typeof SLIDE_MARKS

const drawn = new Map<SlideMarkName, Stroke[]>()

/** A mark through the hand: drawn once and kept (its own tremor, the same every time). */
export function slideMarkStrokes(name: SlideMarkName): Stroke[] {
  let strokes = drawn.get(name)
  if (!strokes) {
    strokes = draw(SLIDE_MARKS[name], seedOf(`slide-mark:${name}`))
    drawn.set(name, strokes)
  }
  return strokes
}

// ── The blot: a wash under a word ───────────────────────────────────────────────────────────────────────────────────

/**
 * The blot under a word (a badge, a kicker, a step's state): a box that CSS stretches to the word it sits under. Its edge
 * moves more than a chart's (the shape is larger in its own units than in pixels) and its pigment settles a little to
 * one side.
 */
export const BLOT = { box: { w: 100, h: 34 }, shape: O(50, 17, 47, 13.5), hand: { amount: 2.4, wave: 12, settle: 0.82, drop: [1.4, 2.2], step: 1.3 } } as const satisfies { box: { w: number; h: number }; shape: string; hand: Hand }

/** A blot is one of a few shapes, by what it sits under: the same word is always blotted the same way. */
export const BLOT_SHAPES = 8

const blots = new Map<number, { body: string; pool: string }>()

/** The water of a blot, with its rim, and the pigment that settled in it (art/paint-data.ts: the same two layers as a chart's shape). */
export function blotPaths(seed: number): { body: string; pool: string } {
  const shape = ((seed % BLOT_SHAPES) + BLOT_SHAPES) % BLOT_SHAPES
  let hit = blots.get(shape)
  if (!hit) {
    hit = paintShape(BLOT.shape, seedOf(`slide-blot:${shape}`), BLOT.hand)
    blots.set(shape, hit)
  }
  return hit
}

// ── The horizon of a closing ─────────────────────────────────────────────────────────────────────────────────────────

/** The box the horizon is drawn in: long and low, stretched across the sheet. */
export const HORIZON = { w: 320, h: 44, at: 14 } as const

const horizons = new Map<number, { line: string; sea: string; pool: string }>()

/**
 * The horizon: one line of ink with the pulse of a hand, and under it the sea, a wash that fades into the paper. `seed`
 * (a closing's own: the same title, the same horizon) decides how it trembles.
 */
export function horizonPaths(seed: number): { line: string; sea: string; pool: string } {
  const bucket = ((seed % 12) + 12) % 12
  let hit = horizons.get(bucket)
  if (!hit) {
    const s = seedOf(`slide-horizon:${bucket}`)
    const { w: W, h: H, at: y } = HORIZON
    const line = shake(through(0, y, W, y), s, { amount: 1.5, wave: 46, step: 3, digits: 1 })
    const water = paintShape(poly([0, y, W, y, W, H, 0, H]), s, { amount: 2.2, wave: 34, settle: 0.9, drop: [0, 2.6], step: 3 }, { to: 'base', y: H })
    hit = { line, sea: water.body, pool: water.pool }
    horizons.set(bucket, hit)
  }
  return hit
}

// ── The area under a figure's line ──────────────────────────────────────────────────────────────────────────────────

/**
 * The hand of a figure's small area: a wash under a line of ink that is 96 units wide, so a little more tremor than a
 * chart's, and pigment that pools low and small (74 % of the water, as `draw()` settles a blot of the marks), towards
 * the base so that none rises above the line.
 */
export const TREND_HAND = { amount: 1, wave: 11, settle: 0.74, drop: [0.4, 0.9], step: 1.4 } as const satisfies Hand

const areas = new Map<string, { body: string; pool: string }>()
/** Areas kept: a deck has a handful of figures, and each path is a few hundred bytes. */
const AREAS_KEPT = 120

/**
 * The area under a metric's line, painted: its water and its pigment, settled towards the base of its box so that none
 * rises above the line (the same as the charts' areas). Null when it is too small or too many to paint (`paints`): the
 * line of ink alone says it, plainer and never wrong.
 */
export function areaPaths(d: string, seed: number, base: number, widthPx: number): { body: string; pool: string } | null {
  if (!paints(widthPx, 1, 2 * (widthPx + base), TREND_HAND)) return null
  const key = `${seed}|${base}|${d}`
  const hit = areas.get(key)
  if (hit) {
    areas.delete(key)
    areas.set(key, hit)
    return hit
  }
  const out = paintShape(d, seed, TREND_HAND, { to: 'base', y: base })
  areas.set(key, out)
  if (areas.size > AREAS_KEPT) areas.delete(areas.keys().next().value!)
  return out
}
