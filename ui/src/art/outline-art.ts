import { CONTROLS, controlStrokes } from './controls.ts'
import { draw, f, k, O, ring, seedOf, w, type Spec, type Stroke } from './marks-data.ts'

/*
 * The small marks of a plan, a line of time and a comparison (chat/Outline.tsx), drawn with the hand of the controls
 * (controls.ts): ink with the pulse of a pen over a loose wash, as plain paths with no filter, because a long plan
 * has tens of them on screen at once. What is done is the house's own tick (the one that marks a card picked); what is
 * still to do is that ring, empty; what is being done has the lamp's light inside its ring; what is stuck has a stroke
 * across it, in rose; and a plus and a minus, by pen, stand for what speaks for an option and what speaks against it.
 * No word and no number is ever drawn: the word is in the text beside the mark.
 */

/** A pen line at the weight these marks need: they are small, so a little firmer than a control's. */
const pen = (d: string, o = 0.9) => k(d, 1.7, o)

/** A thin brush shape along a line that starts and ends in a point (the stroke across a blocked step). */
function stroke(x1: number, y1: number, x2: number, y2: number, width: number): string {
  const len = Math.hypot(x2 - x1, y2 - y1) || 1
  const nx = -(y2 - y1) / len
  const ny = (x2 - x1) / len
  const r = (v: number) => Math.round(v * 100) / 100
  const mx = (x1 + x2) / 2
  const my = (y1 + y2) / 2
  return `M${r(x1)} ${r(y1)}Q${r(mx + nx * width * 2)} ${r(my + ny * width * 2)} ${r(x2)} ${r(y2)}Q${r(mx - nx * width * 2)} ${r(my - ny * width * 2)} ${r(x1)} ${r(y1)}Z`
}

export const OUTLINE = {
  /** Done: the ring over a sea wash with its tick, the same drawing as a card picked. */
  done: CONTROLS.picked,
  /** Still to do: the house's ring, empty. */
  todo: CONTROLS.ring,
  /** Being done: the ring with a wash of light in it, spilling a little past it, and the lamp lit at its centre (the last stroke takes the lamp). */
  doing: [w('light', O(12, 12, 10.6), 0.34), w('light', O(12, 12, 7.6), 0.8), k(ring(12, 12, 7.6), 0.95, 0.86), f('light', O(12, 12, 3.2), 0.95)],
  /** Stuck: the ring over a pale rose wash, and a stroke across it: a brush of rose with the pen's line along it, so it still reads at night. */
  blocked: [w('rose', O(12, 12, 7.4), 0.5), k(ring(12, 12, 7.6), 0.95, 0.86), f('rose', stroke(6.6, 6.6, 17.4, 17.4, 1.4), 1), k('M8 8Q12 11.8 16 16', 1.3, 0.85)],
  /** An event that is only that, on a line of time with nothing done or to do: a small blot of ink on a sand wash. */
  plain: [w('sand', O(12, 12, 5.4), 0.8), f('ink', O(12, 12, 2.3), 0.78)],
  /** What speaks for an option: a plus by pen over a wash of sea. */
  plus: [w('sea', O(12, 12, 7.8, 7.3), 0.85), pen('M6.6 12.3Q12 11.6 17.4 12'), pen('M12.1 6.6Q11.5 12 12 17.4')],
  /** What speaks against it: a minus by pen over a wash of rose. */
  minus: [w('rose', O(12, 12, 7.8, 7.3), 0.9), pen('M6.6 12.3Q12 11.6 17.4 12')],
} as const satisfies Record<string, readonly Spec[]>

export type OutlineName = keyof typeof OUTLINE

/** The drawings whose last stroke is the lamp (the piece paints it with `--lamp`), and whose last stroke writes itself (the tick). */
export const LAMP: ReadonlySet<OutlineName> = new Set<OutlineName>(['doing'])
export const WRITTEN: ReadonlySet<OutlineName> = new Set<OutlineName>(['done'])

const drawn = new Map<OutlineName, Stroke[]>()

/** A mark, through the hand: drawn once and kept (its own tremor, the same every time). */
export function outlineStrokes(name: OutlineName): Stroke[] {
  let strokes = drawn.get(name)
  if (!strokes) {
    // The tick and the ring are the controls' own: the very same strokes they have everywhere else.
    strokes = name === 'done' ? controlStrokes('picked') : name === 'todo' ? controlStrokes('ring') : draw(OUTLINE[name], seedOf(`outline:${name}`))
    drawn.set(name, strokes)
  }
  return strokes
}
