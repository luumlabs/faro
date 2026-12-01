import { c, draw, f, k, O, R, ring, rot, seedOf, w, type Spec, type Stroke } from './marks-data.ts'

/*
 * The small drawn controls of the charts, the slides and the articles (critica.md §3.1): one family for the three,
 * drawn with the hand of `Mark` (marks-data.ts) on a canvas of 24, and never with a filter (there can be tens on
 * screen: the tremor is already in the path). Ink over a loose wash, like the answer's own drawings (AnswerArt): the
 * ink at 0.95 of the canvas, about 0.8 px at 20 pt, so they weigh what their neighbours weigh. There is one «close»
 * and one «see all» for the whole app. No word and no number is drawn: the word is the button's name (and its
 * tooltip on the Mac); the drawing is silent.
 */

/** A line of ink, at the controls' weight. */
const ink = (d: string, o = 0.86) => k(d, 0.95, o)
/** A quieter line: rows of writing, a small wave. */
const soft = (d: string, o = 0.6) => k(d, 0.8, o)

const r = (v: number) => Math.round(v * 100) / 100
/** The same path seen in a mirror (x → 24 − x): a drawing for the other way. Only for the paths written here. */
const mirror = (d: string) => d.replace(/(-?\d*\.?\d+)[ ,](-?\d*\.?\d+)/g, (_, x: string, y: string) => `${r(24 - Number(x))} ${y}`)
/** Upside down (y → 24 − y). */
const flip = (d: string) => d.replace(/(-?\d*\.?\d+)[ ,](-?\d*\.?\d+)/g, (_, x: string, y: string) => `${x} ${r(24 - Number(y))}`)

/**
 * A brush stroke that starts and ends in a point: a thin filled shape along the line from (x1, y1) to (x2, y2),
 * `width` thick in the middle and bent a little to one side (`bend`), as a brush lifts at both ends.
 */
function brush(x1: number, y1: number, x2: number, y2: number, width: number, bend = 0): string {
  const len = Math.hypot(x2 - x1, y2 - y1) || 1
  const nx = -(y2 - y1) / len
  const ny = (x2 - x1) / len
  const mx = (x1 + x2) / 2
  const my = (y1 + y2) / 2
  // A quadratic's middle is half way to its control: offsets of bend ± width make it `width` thick there.
  const a = [r(mx + nx * (bend + width)), r(my + ny * (bend + width))]
  const b = [r(mx + nx * (bend - width)), r(my + ny * (bend - width))]
  return `M${r(x1)} ${r(y1)}Q${a[0]} ${a[1]} ${r(x2)} ${r(y2)}Q${b[0]} ${b[1]} ${r(x1)} ${r(y1)}Z`
}

/** A stroke that is full at its start and ends in a point: the arrow's shaft, the handle's line. */
const shaft = (x1: number, y1: number, x2: number, y2: number, width: number) => {
  const h = width / 2
  return `M${r(x1)} ${r(y1 - h)}Q${r((x1 + x2) / 2)} ${r(y1 - h * 1.1)} ${r(x2)} ${r(y2)}Q${r((x1 + x2) / 2)} ${r(y1 + h * 1.3)} ${r(x1)} ${r(y1 + h)}Q${r(x1 - h * 1.2)} ${r(y1)} ${r(x1)} ${r(y1 - h)}Z`
}

const NEXT: readonly Spec[] = [
  w('light', 'M3.8 10.4Q12 9.2 19.6 11.2L19.2 14.6Q11.4 15.2 4.2 14.2Z', 0.4),
  f('ink', shaft(4, 12.4, 20, 12.1, 2.1), 0.86),
  k('M14.2 7.4Q17.4 9.6 20 12.1', 1.15, 0.86),
]
const QUOTE_OPEN: readonly Spec[] = [
  c('light', 'M11.8 7.6L7 12.6L11.6 17.2', 2.6, 0.7),
  c('light', 'M17.8 7.6L13 12.6L17.6 17.2', 2.6, 0.7),
  ink('M11.2 7.6L6.8 12L11.2 16.4'),
  ink('M17.2 7.6L12.8 12L17.2 16.4'),
]
const SORT_UP: readonly Spec[] = [f('ink', 'M12 7.4Q12.7 7.6 17 15.2Q16.6 16 12 16Q7.4 16 7 15.2Q11.3 7.6 12 7.4Z', 0.82)]

const spec = (s: readonly Spec[], at: (d: string) => string): readonly Spec[] => s.map(([kind, tone, d, o, width]) => [kind, tone, at(d), o, width] as const)

export const CONTROLS = {
  /** Close, let go, stop looking: two crossed brush strokes over a sand blot. The only one in the app. */
  close: [
    w('sand', 'M6 7.4Q12 4.6 18.2 7.2Q19.8 12.4 17.6 17.4Q11.8 19.6 6.4 16.8Q4.4 12 6 7.4Z', 0.55),
    f('ink', brush(6.4, 6.6, 17.6, 17.4, 0.75, 0.4), 0.86),
    f('ink', brush(17.4, 6.4, 6.6, 17.6, 0.75, -0.3), 0.86),
  ],
  /** See it all: the whole horizon, open at both ends, with a wave under it. The only one in the app. */
  all: [
    w('sea', 'M3.4 13.4Q12 11.8 20.6 13.2L20.2 18Q12 19.2 3.8 17.8Z', 0.45),
    ink('M3.6 13Q8 12 12 12.8Q16 13.6 20.4 12.6'),
    ink('M6.4 9.8L3.6 13L6.4 16.2'),
    ink('M17.6 9.4L20.4 12.6L17.6 15.8'),
    soft('M8.6 16.6Q10.3 15.6 12 16.5Q13.7 17.4 15.4 16.4'),
  ],
  /** Zoom into this stretch: a lens with a wave inside, and its handle. */
  closer: [w('sea', O(10.2, 10, 5.2), 0.5), ink(ring(10.2, 10, 5.8)), k('M14.4 14.4L19.6 19.6', 1.5, 0.86), soft('M7.4 10.6Q8.8 9.4 10.2 10.6Q11.6 11.8 13 10.6', 0.7)],
  /** The numbers: a ledger sheet, a rule across and one down, two rows written. */
  numbers: [
    w('sand', R(5.6, 4.6, 13.2, 15.2, 1.4), 0.6),
    ink(R(5, 4, 14, 16.4, 1.6)),
    ink('M5.2 8.8L18.8 8.8'),
    ink('M10.4 4.2L10.4 20.2'),
    soft('M12.6 12.4L16.8 12.4M12.6 15.8L15.6 15.8M6.8 12.4L8.6 12.4M6.8 15.8L8.6 15.8'),
  ],
  /** See it large: a window with its two leaves opened outwards. */
  large: [w('sea', R(8.8, 6.2, 6.6, 11.8, 0.8), 0.5), ink(R(8.4, 5.8, 7.2, 12.6, 1)), ink('M8.4 6L3.8 8L3.8 16.4L8.4 18.2'), ink('M15.6 6L20.2 8L20.2 16.4L15.6 18.2')],
  /** The next slide: a stroke that thins to its point, with a short hook. */
  next: NEXT,
  /** Down to the end of the conversation: a stroke of the brush going down to a point, its two barbs, on a wash of sea. */
  down: [
    w('sea', 'M8.4 4.6Q12.2 3.4 15.8 4.8L16.4 15.6Q12.4 19.8 7.8 15.8Z', 0.5),
    f('ink', brush(12, 4.4, 12.1, 18.4, 0.75, 0.25), 0.86),
    k('M7.4 13.8Q9.9 15.9 12.1 18.6', 1.15, 0.86),
    k('M16.8 13.6Q14.4 15.9 12.1 18.6', 1.15, 0.86),
  ],
  /** The slide before: the same, the other way. */
  prev: spec(NEXT, mirror),
  /** Speaker notes: a folded card with its rows. */
  notes: [w('sand', 'M5.4 5.6L15.4 5.4L18.6 8.8L18.6 18.6L5.4 18.6Z', 0.6), ink('M5 5L15.6 5L19 8.4L19 19L5 19Z'), ink('M15.6 5.2L15.6 8.6L18.8 8.6'), soft('M7.6 11.2L16.4 11.2M7.6 14L16.4 14M7.6 16.8L13 16.8')],
  /** Full screen: four corners, by brush, round a little light. */
  screen: [
    w('light', O(12, 12, 6.2, 5.2), 0.45),
    ink('M4.4 9.2L4.4 5.4Q4.4 4.4 5.4 4.4L9.2 4.4'),
    ink('M14.8 4.4L18.6 4.4Q19.6 4.4 19.6 5.4L19.6 9.2'),
    ink('M19.6 14.8L19.6 18.6Q19.6 19.6 18.6 19.6L14.8 19.6'),
    ink('M9.2 19.6L5.4 19.6Q4.4 19.6 4.4 18.6L4.4 14.8'),
  ],
  /** A column sorted going up, and going down: a small wedge of ink (shown at 12 px). */
  sortUp: SORT_UP,
  sortDown: spec(SORT_UP, flip),
  /** The ring to pick a card: a circle by hand that does not close where it began. */
  ring: [ink(ring(12, 12, 7.6))],
  /** Picked: the ring over a sea wash, and a tick that writes itself (the last stroke). */
  picked: [w('sea', O(12, 12, 7.2), 0.6), ink(ring(12, 12, 7.6)), k('M8.4 12.4Q9.9 13.7 11 15.6Q13.2 11.4 16.4 8.6', 1.2, 0.9)],
  /** The quote's own marks: two pairs of brush strokes in light under the ink. */
  quoteOpen: QUOTE_OPEN,
  quoteClose: spec(QUOTE_OPEN, mirror),
  /** Ask: a small tower with its beam open to the right. */
  ask: [
    w('light', 'M8.8 8.4L21 4.6L21 13.4Z', 0.7),
    w('rose', 'M5.6 10.6L8.8 10.6L9.6 19.4L4.8 19.4Z', 0.5),
    ink('M5.6 10.4L4.7 19.8M8.8 10.4L9.7 19.8'),
    ink('M4.8 10.2L9.6 10.2'),
    ink('M5.9 10L5.9 7.8Q7.2 6 8.5 7.8L8.5 10'),
    soft('M10.6 8L20.4 5.2M10.6 9.8L20.4 12.6', 0.5),
    soft('M2.4 20.2Q7 19.6 12.4 20.2', 0.7),
  ],
  /** Compare: a balance, its beam and its two pans (sea and sand). */
  compare: [
    w('sea', 'M2.2 13.2Q4.7 17 7.4 13.2Z', 0.6),
    w('sand', 'M16.6 13.2Q19.1 17 21.8 13.2Z', 0.75),
    ink('M12 5.4L12 18.8'),
    ink('M8.6 19.2L15.4 19.2'),
    ink('M4.6 7.4Q12 6.4 19.4 7.4'),
    soft('M4.6 7.6L2.6 13M4.6 7.6L6.8 13M19.4 7.6L17.2 13M19.4 7.6L21.4 13', 0.7),
    ink('M2.2 13Q4.7 15.8 7.2 13'),
    ink('M16.8 13Q19.3 15.8 21.8 13'),
    f('ink', O(12, 5.2, 0.9), 0.86),
  ],
  /** Sum up: a sheet whose rows fold into two shorter ones. */
  sum: [w('sand', R(5.4, 3.8, 13.2, 16.8, 1.4), 0.55), ink(R(5, 3.4, 14, 17.4, 1.6)), soft('M7.6 7.4L16.4 7.4M7.6 10L16.4 10M7.6 12.6L16.4 12.6'), ink('M7.6 15.8L13.6 15.8'), ink('M7.6 18L11.2 18')],
  /** The letter's size: rows of writing and a lens over them. */
  size: [w('sea', O(13.6, 9.2, 4.2), 0.5), soft('M3.6 12.4L8 12.4M3.6 15.6L12.6 15.6M3.6 18.8L16.4 18.8', 0.62), ink(ring(13.6, 9.2, 4.8)), k('M17 12.6L20.4 16', 1.3, 0.86)],
  /** Larger letter: two wide rows, written large. */
  bigger: [w('light', 'M3.6 8.6Q12 7.4 20.4 8.6L20 17.4Q12 18.6 4 17.2Z', 0.35), k('M4.6 10.6L19.4 10.6', 1.7, 0.86), k('M4.6 15.4L14.6 15.4', 1.7, 0.86)],
  /** Smaller letter: three short rows, written small. */
  smaller: [soft('M6.6 9.6L17.4 9.6', 0.8), soft('M6.6 12.4L17.4 12.4', 0.8), soft('M6.6 15.2L13.2 15.2', 0.8)],
  /** Open it on the web: a spyglass drawn out, looking away. */
  web: [
    w('sand', rot(R(6.2, 10.4, 12.4, 4.8, 1), -24), 0.6),
    w('sea', rot(O(19.4, 12.4, 1.4, 3), -24), 0.65),
    ink(rot(R(2.6, 11.2, 3.6, 2.6, 0.6), -24)),
    ink(rot(R(6.2, 10.4, 6, 4.2, 0.8), -24)),
    ink(rot(R(12.2, 9.6, 7, 5.8, 0.8), -24)),
    ink(rot('M19.2 9.6Q20.6 12.5 19.2 15.4', -24)),
  ],
  /** A sheet's handle: one short brush stroke, quiet. */
  handle: [f('ink', brush(5, 12, 19, 12, 0.7, 0.2), 0.45)],
} as const satisfies Record<string, readonly Spec[]>

export type ControlName = keyof typeof CONTROLS

/** Drawings whose last stroke writes itself in (the tick of a picked card). */
export const WRITTEN: ReadonlySet<ControlName> = new Set<ControlName>(['picked'])

const drawn = new Map<ControlName, Stroke[]>()

/** A control, through the hand: drawn once and kept (its own tremor, the same every time). */
export function controlStrokes(name: ControlName): Stroke[] {
  let strokes = drawn.get(name)
  if (!strokes) {
    strokes = draw(CONTROLS[name], seedOf(`control:${name}`))
    drawn.set(name, strokes)
  }
  return strokes
}
