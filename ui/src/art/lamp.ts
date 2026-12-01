import { draw, k, seedOf, w, type Spec, type Stroke } from './marks-data.ts'

/*
 * The lamp of the model she is talking to (art/LampArt.tsx draws it): a small lantern by hand, ink over a loose wash,
 * no filter, whose light stands as high as what is left. Only paths here: nothing she reads.
 */

export type LampState = 'lit' | 'level' | 'low' | 'out'

const r = (v: number) => Math.round(v * 100) / 100

/*
 * A lantern on the canvas of 24: a glass that swells a little in the middle, its cap with the ring it is carried by,
 * and its foot. The glass's side is a curve from (9, 8) to (9, 17.8) that goes out to x = 7.8 at its middle.
 */
const TOP = 8
const BOTTOM = 17.8
/** How far in from the middle the glass's side is at a height (0 at the top, 1 at the bottom). */
const side = (t: number) => 9 - 4.8 * t * (1 - t)

/** The light inside the glass up to `level` (0…1): its top is the surface of a liquid, a little uneven. */
function light(level: number): string {
  const from = 1 - Math.max(0.1, Math.min(1, level))
  const inset = 0.75
  const steps = 5
  // Down the glass's two sides, from the surface to the bottom.
  const left: string[] = []
  const right: string[] = []
  for (let i = 1; i <= steps; i++) {
    const t = from + ((1 - from) * i) / steps
    const y = r(Math.min(BOTTOM - inset, TOP + inset * (1 - t) + (BOTTOM - TOP) * t))
    const x = side(t) + inset
    left.push(`${r(x)} ${y}`)
    right.push(`${r(24 - x)} ${y}`)
  }
  const y0 = TOP + inset * (1 - from) + (BOTTOM - TOP) * from
  const x0 = side(from) + inset
  const span = 24 - 2 * x0
  // The surface: a small wave from one side of the glass to the other.
  const surface = `Q${r(x0 + span * 0.3)} ${r(y0 - 0.5)} 12 ${r(y0)}Q${r(24 - x0 - span * 0.3)} ${r(y0 + 0.5)} ${r(24 - x0)} ${r(y0)}`
  return `M${r(x0)} ${r(y0)}${surface}L${right.join('L')}L${left.reverse().join('L')}Z`
}

/** The lantern in ink: glass, cap, the ring above it, and the foot it stands on. */
const BODY: readonly Spec[] = [
  k('M9 8Q6.6 12.9 9 17.8L15 17.8Q17.4 12.9 15 8Z', 0.95, 0.86),
  k('M8.7 7.9L9.9 5.8L14.1 5.8L15.3 7.9', 0.95, 0.86),
  k('M10.5 5.6Q10.2 2.7 12 2.6Q13.8 2.7 13.5 5.6', 0.85, 0.72),
  k('M7.7 19.9Q12 19.5 16.3 19.9', 1.05, 0.86),
  k('M9.6 18L9.2 19.7M14.4 18L14.8 19.7', 0.85, 0.7),
]
/** Lit: short strokes of light on each side, as the icon's beam is drawn. */
const RAYS: readonly Spec[] = [k('M5.6 10.2L3.6 9.3', 0.8, 0.5), k('M5.2 13.2L3 13.3', 0.8, 0.5), k('M18.4 10.2L20.4 9.3', 0.8, 0.5), k('M18.8 13.2L21 13.3', 0.8, 0.5)]

export function lampSpecs(state: LampState, level = 1): readonly Spec[] {
  // Out: the glass empty, and the wick that no longer burns.
  if (state === 'out') return [...BODY, k('M12 14.4L12 17', 0.9, 0.5)]
  if (state === 'lit') return [w('light', light(1), 0.85), ...BODY, ...RAYS]
  return [w(state === 'low' ? 'rose' : 'light', light(level), state === 'low' ? 0.92 : 0.85), ...BODY]
}

const drawn = new Map<string, Stroke[]>()

/** A lamp through the hand: drawn once per state and level (to the twentieth) and kept. */
export function lampStrokes(state: LampState, level = 1): Stroke[] {
  const step = state === 'level' || state === 'low' ? Math.round(Math.max(0, Math.min(1, level)) * 20) : 20
  const key = `${state}:${step}`
  let strokes = drawn.get(key)
  if (!strokes) {
    // One tremor for every level: the glass does not shake as the light goes down.
    strokes = draw(lampSpecs(state, step / 20), seedOf('lamp'))
    drawn.set(key, strokes)
  }
  return strokes
}
