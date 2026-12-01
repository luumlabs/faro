import { strokesOf } from './brands.ts'
import { draw, k, O, R, ring, rot, seedOf, shift, w, type Spec, type Stroke } from './marks-data.ts'
import type { Travel } from '../components/chat/visual/types.ts'

/*
 * How one goes from one stop of a journey to the next (chat/Route.tsx draws them beside its line): the car, the plane
 * and the train are the ones the house already draws for what a movement of money was spent on (marks-data.ts
 * GLYPHS: the same drawing, the same tremor); the rest are drawn here in their hand, on the canvas of 24: ink with
 * the pulse of a hand over a loose wash. A walk is two footprints; a bus, its side with its windows; a boat, a sail
 * over its hull and a wave; a bike, its two wheels and its frame. Only paths here: nothing she reads.
 */

/** A footprint, toe up, round (12, 12): a sole that narrows at its waist and a round heel. */
const PRINT = 'M12 5.8Q14.9 5.8 14.9 9.4Q14.9 12 13.8 13Q14.2 14 14.2 15.4Q14.2 17.6 12 17.6Q9.8 17.6 9.8 15.4Q9.8 14 10.2 13Q9.1 12 9.1 9.4Q9.1 5.8 12 5.8Z'
/** The footprint turned and set down where it falls. */
const step = (cx: number, cy: number, deg: number) => shift(rot(PRINT, deg), cx - 12, cy - 12)

const LEFT = step(7.4, 13.6, -14)
const RIGHT = step(16.4, 10.4, -14)

/** The bus's body, open where its wheels are. */
const BUS = 'M5.1 17.2L2.6 17.2L2.6 8.6Q2.6 6.4 4.8 6.4L19.2 6.4Q21.4 6.4 21.4 8.6L21.4 17.2L18.9 17.2M9.3 17.2L14.7 17.2'

const DRAWN: Record<Exclude<Travel, 'car' | 'plane' | 'train'>, readonly Spec[]> = {
  walk: [w('sand', LEFT, 0.72), w('sand', RIGHT, 0.72), k(LEFT, 1.1), k(RIGHT, 1.1)],
  bus: [
    w('light', R(3, 6.8, 18, 10, 2), 0.55),
    w('sea', 'M4.4 8.4L19.6 8.4L19.6 11.8L4.4 11.8Z', 0.5),
    k(BUS),
    k('M2.8 12.6L21.2 12.6M8.6 8.4L8.6 12.4M14.2 8.4L14.2 12.4', 1.1, 0.6),
    k(ring(7.2, 17.4, 2)),
    k(ring(16.8, 17.4, 2)),
  ],
  boat: [
    w('sand', 'M3.8 14.8L20.2 14.8Q18.8 18.2 16.2 18.2L7.8 18.2Q5.2 18.2 3.8 14.8Z', 0.75),
    w('sea', 'M12.8 4.2L12.8 13.2L19.2 13.2Z', 0.5),
    k('M3.4 14.6L20.6 14.6Q19 18.6 16.2 18.6L7.8 18.6Q5 18.6 3.4 14.6Z'),
    k('M12.2 3.4L12.2 14.4'),
    k('M12.8 4.2L19.2 13.2L12.8 13.2', 1.1, 0.8),
    k('M11.4 5.8L6.4 13.2L11.4 13.2', 1.1, 0.6),
    k('M2.6 20.8Q4.6 19.6 6.6 20.8Q8.6 22 10.6 20.8Q12.6 19.6 14.6 20.8Q16.6 22 18.6 20.8Q20 20 21.4 20.6', 1.1, 0.6),
  ],
  bike: [
    w('sea', O(6.6, 15.4, 3.4), 0.36),
    w('sea', O(17.4, 15.4, 3.4), 0.36),
    k(ring(6.6, 15.4, 3.8)),
    k(ring(17.4, 15.4, 3.8)),
    k('M6.6 15.4L10.2 9.6L15.8 9.6L17.4 15.4M10.2 9.6L12.4 15.4L6.6 15.4M12.4 15.4L15.8 9.6'),
    k('M9 7.8L11.8 7.8M10.2 7.9L10.2 9.6M15.8 9.6L15.2 7.2L17.4 7', 1.1, 0.8),
  ],
}

const drawn = new Map<Travel, Stroke[]>()

/** A way of going through the hand: the house's own drawing for the car, the plane and the train; drawn once and kept. */
export function wayStrokes(by: Travel): Stroke[] {
  if (by === 'car' || by === 'plane' || by === 'train') return strokesOf({ kind: 'glyph', id: by })
  let strokes = drawn.get(by)
  if (!strokes) {
    strokes = draw(DRAWN[by] ?? DRAWN.walk, seedOf(`way:${by}`))
    drawn.set(by, strokes)
  }
  return strokes
}
