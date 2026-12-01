import { arc, draw, k, O, ring, seedOf, w, type Spec, type Stroke } from './marks-data.ts'
import type { Sky } from '../components/chat/visual/types.ts'

/*
 * The weather's eight skies (chat/Weather.tsx draws them): one family, like the lantern of art/lamp.ts, in the hand
 * of the small drawings (marks-data.ts draw(): ink with the pulse of a hand over a loose wash, no filter). One sun and
 * one cloud are drawn once and every sky is made of them: the sun a blot of the light's wash with its ring and rays
 * of ink; the cloud a wash of the sea with its outline; under it, what falls (rain as short slanted strokes, snow as
 * small stars of ink), what flashes (a bolt in the light's wash) or what drifts (fog in long strokes, wind in curls).
 * On the canvas of 24 of every small drawing. Only paths here: nothing she reads.
 */

const RAD = Math.PI / 180
const r = (v: number) => Math.round(v * 100) / 100

/** A path scaled about the canvas's corner and moved: x → x·s + dx. Only for the paths written here. */
const placed = (d: string, s: number, dx: number, dy: number) => d.replace(/(-?\d*\.?\d+)[ ,](-?\d*\.?\d+)/g, (_, x: string, y: string) => `${r(Number(x) * s + dx)} ${r(Number(y) * s + dy)}`)

/** Short rays round a centre, from `r1` to `r2`, at the angles given (0 looks right and grows downwards). */
const rays = (cx: number, cy: number, r1: number, r2: number, angles: readonly number[]) =>
  angles.map((a) => `M${r(cx + r1 * Math.cos(a * RAD))} ${r(cy + r1 * Math.sin(a * RAD))}L${r(cx + r2 * Math.cos(a * RAD))} ${r(cy + r2 * Math.sin(a * RAD))}`).join('')

/** A cloud, flat underneath, with three bumps: on the canvas from x 3 to 21 and y 6.6 to 17.6. */
const CLOUD = 'M6.6 17.6Q3 17.6 3 14.5Q3 11.4 6.3 11.2Q6.9 6.6 11.2 6.6Q14.8 6.6 15.9 9.9Q16.8 9.4 17.8 9.5Q21 9.8 21 13.6Q21 17.6 17.4 17.6Z'

/** The cloud as drawn: its wash of the sea a little off its line, as a brush lays it, and the line. */
function cloud(s = 1, dx = 0, dy = 0, wash = 0.58): Spec[] {
  return [w('sea', placed(CLOUD, s, dx + 0.35 * s, dy + 0.5 * s), wash), k(placed(CLOUD, s, dx, dy), 1.05, 0.86)]
}

const ALL_ROUND = [0, 45, 90, 135, 180, 225, 270, 315] as const

/**
 * The sun: a blot of the light's wash larger than its ring, its ring, and its rays. Behind a cloud, its ring is drawn
 * only from `from` to `to` (degrees) and only the rays given: what the cloud leaves.
 */
function sun(cx: number, cy: number, rr: number, angles: readonly number[] = ALL_ROUND, from?: number, to?: number): Spec[] {
  return [
    w('light', O(cx + 0.3, cy + 0.4, rr * 1.42), 0.85),
    k(from === undefined || to === undefined ? ring(cx, cy, rr) : arc(cx, cy, rr, from, to), 1.05, 0.86),
    k(rays(cx, cy, rr + 1.9, rr + 3.9, angles), 0.95, 0.78),
  ]
}

/** The cloud of the skies that fall, a little up the canvas so what falls has room under it. */
const HIGH = (wash?: number) => cloud(0.86, 1.4, -1.6, wash)

/** A small star of ink: a flake of snow. */
const flake = (cx: number, cy: number, s = 1.35) =>
  [0, 60, 120].map((a) => `M${r(cx - s * Math.cos(a * RAD))} ${r(cy - s * Math.sin(a * RAD))}L${r(cx + s * Math.cos(a * RAD))} ${r(cy + s * Math.sin(a * RAD))}`).join('')

/** The bolt, in the light's wash with its line: a zigzag that leaves the cloud downwards. */
const BOLT = 'M12.8 12.8L9.6 17.6L12 17.6L10.2 22L15.4 15.8L12.8 15.8L14.6 12.8Z'

export const SKIES: Record<Sky, readonly Spec[]> = {
  /** Clear: the sun alone, its light spilling past its ring. */
  sun: sun(12, 12, 4.3),
  /** Sun and clouds: the sun up to the left, its ring stopping where a cloud passes in front of it. */
  partly: [...sun(9.4, 9.4, 3.6, [135, 180, 225, 270, 315], 108, 356), ...cloud(0.72, 6.6, 6.4)],
  /** Cloudy: a second cloud behind, only its top drawn and its wash quieter, and one in front. */
  cloud: [
    w('sea', 'M9.6 11.6Q9.9 7.4 13.6 7.4Q16.4 7.4 17.4 10.1Q18.2 9.6 19.1 9.7Q21.6 10 21.6 13.1L21.4 14.4L10 14.4Z', 0.34),
    k('M10 10Q10.6 7.2 13.6 7.2Q16.3 7.2 17.3 9.8Q18.1 9.4 19.1 9.5Q21.6 9.8 21.7 12.8', 0.95, 0.6),
    ...cloud(0.78, 0.6, 5.6),
  ],
  /** Rain: the cloud, and under it the rain in short slanted strokes, in two rows. */
  rain: [...HIGH(), k('M8.2 16L7 19M12.4 16L11.2 19M16.6 16L15.4 19M10.2 19.8L9.4 21.8M14.4 19.8L13.6 21.8', 1, 0.8)],
  /** Storm: a heavier cloud, the bolt in the light's wash leaving it, and two strokes of rain. */
  storm: [...HIGH(0.8), w('light', BOLT, 0.9), k(BOLT, 0.95, 0.84), k('M7.2 16L6.2 18.8M18 16L17 18.8', 1, 0.7)],
  /** Snow: the cloud, and small stars of ink falling from it. */
  snow: [...HIGH(), k(`${flake(7.8, 17.4)}${flake(12.4, 20.2)}${flake(16.8, 17.4)}`, 0.9, 0.8)],
  /** Fog: long strokes that drift across a soft bank of the sea's wash, none as long as the next. */
  fog: [
    w('sea', 'M4.2 9.6Q5.6 6.8 9.4 7.6Q12.6 6.2 16 7.4Q20.2 7.2 20.8 10.6Q21.4 14.2 19.4 16.4Q15.8 18.4 11.6 17.4Q7.4 18.6 4.8 16.6Q2.6 13.2 4.2 9.6Z', 0.36),
    k('M4 8.6Q8 7.6 12 8.4Q16 9.2 20 8.2', 1.05, 0.86),
    k('M3 12.4Q7 11.4 11 12.2Q15 13 19 12', 1.05, 0.78),
    k('M6 16.2Q10 15.2 14 16Q17.4 16.8 21 15.8', 1.05, 0.7),
    k('M5 20Q8.4 19.2 11.6 19.8', 0.95, 0.5),
  ],
  /** Wind: three lines that curl back at their end, and a streak of the sea's wash along them. */
  wind: [
    w('sea', 'M3.6 11.4Q7.6 9.2 12.6 9.8Q17.4 10.2 19.4 12.2Q20.6 14.6 18.6 16.6Q13.4 18.6 8 17.6Q4 17 3.2 14.6Q2.8 12.6 3.6 11.4Z', 0.32),
    k('M3 10.2L14.6 10.2Q18 10.2 18 7.6Q18 5.4 15.9 5.4Q14.2 5.4 14.3 7.1', 1.05, 0.86),
    k('M3 14.2L18.4 14.2Q21.4 14.2 21.4 16.8Q21.4 19.2 19.2 19.2Q17.4 19.2 17.6 17.4', 1.05, 0.86),
    k('M5.2 18.2L11.6 18.2', 0.95, 0.6),
  ],
}

/**
 * The stretch of a day's degrees on the weather's band (chat/Weather.tsx), on its canvas of 100 × 10: from `x0` to
 * `x1`, 5.6 high, its two ends round as a brush leaves them. The band paints it with the hand of the data.
 */
export function degreesPath(x0: number, x1: number): string {
  const e = (v: number) => Math.round(v * 10) / 10
  return `M${e(x0 + 2.6)} 2.2L${e(x1 - 2.6)} 2.2Q${e(x1)} 2.2 ${e(x1)} 5Q${e(x1)} 7.8 ${e(x1 - 2.6)} 7.8L${e(x0 + 2.6)} 7.8Q${e(x0)} 7.8 ${e(x0)} 5Q${e(x0)} 2.2 ${e(x0 + 2.6)} 2.2Z`
}

const drawn = new Map<Sky, Stroke[]>()

/** A sky through the hand: drawn once and kept (each its own tremor, the same every time). */
export function skyStrokes(sky: Sky): Stroke[] {
  let strokes = drawn.get(sky)
  if (!strokes) {
    strokes = draw(SKIES[sky] ?? SKIES.cloud, seedOf(`sky:${sky}`))
    drawn.set(sky, strokes)
  }
  return strokes
}
