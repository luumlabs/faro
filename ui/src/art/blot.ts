import { draw, seedOf, w, type Spec, type Stroke, type Tone } from './marks-data.ts'

/*
 * The wash a ficha paints where its picture would go (chat/Facts.tsx): two blots of watercolour, one over the other,
 * with their water's edge and the pigment that settled, in the hand of the small drawings (marks-data.ts draw(): no
 * filter, the tremor is in the path). Its name decides its shape and its two washes, so the same subject has the same
 * wash wherever it is shown, and two subjects side by side are seldom alike. The same water, smaller, is what a
 * journey's two ends sit on (chat/Route.tsx). Only paths here: nothing she reads.
 */

/** The washes that sit well together, the first under the second. */
const PAIRS: readonly (readonly [Tone, Tone])[] = [
  ['sand', 'light'],
  ['sea', 'sand'],
  ['rose', 'sand'],
  ['sea', 'light'],
  ['light', 'rose'],
  ['sand', 'sea'],
]

/** Numbers from a name, always the same ones (mulberry32). */
function numbers(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const r = (v: number) => Math.round(v * 100) / 100

/**
 * A blot round (cx, cy): an ellipse whose edge comes and goes, turned a little. Its edge goes through the middle of
 * each two of its nine points and bends at the points themselves, so it has no corner anywhere: water has none.
 */
function blob(cx: number, cy: number, rx: number, ry: number, turn: number, next: () => number): string {
  const points = Array.from({ length: 9 }, (_, i) => {
    const a = (i / 9) * Math.PI * 2
    const swell = 0.86 + next() * 0.26
    const x = Math.cos(a) * rx * swell
    const y = Math.sin(a) * ry * swell
    return [cx + x * Math.cos(turn) - y * Math.sin(turn), cy + x * Math.sin(turn) + y * Math.cos(turn)] as const
  })
  const mid = (i: number) => {
    const [ax, ay] = points[i % 9]!
    const [bx, by] = points[(i + 1) % 9]!
    return `${r((ax + bx) / 2)} ${r((ay + by) / 2)}`
  }
  let d = `M${mid(8)}`
  for (let i = 0; i < 9; i++) d += `Q${r(points[i]![0])} ${r(points[i]![1])} ${mid(i)}`
  return `${d}Z`
}

/** The ficha's wash for its name: the larger blot low and to the left, the smaller one up and to the right, over it. */
export function blotSpecs(name: string): Spec[] {
  const seed = seedOf(`ficha:${name}`)
  const next = numbers(seed)
  const [under, over] = PAIRS[seed % PAIRS.length]!
  const big = blob(11 + next() * 1.4, 13 + next() * 1.2, 8.2 + next(), 6.6 + next() * 0.8, (next() - 0.5) * 0.5, next)
  const small = blob(14.4 + next() * 1.6, 9.4 + next() * 1.2, 4.6 + next() * 0.8, 3.8 + next() * 0.6, (next() - 0.5) * 0.8, next)
  return [w(under, big, 0.62), w(over, small, 0.7)]
}

const drawn = new Map<string, Stroke[]>()

/** Through the hand once, and kept for the names seen lately. */
function kept(key: string, specs: () => Spec[], seed: number): Stroke[] {
  let strokes = drawn.get(key)
  if (!strokes) {
    strokes = draw(specs(), seed)
    if (drawn.size > 200) drawn.delete(drawn.keys().next().value!)
    drawn.set(key, strokes)
  }
  return strokes
}

/** The ficha's wash through the hand. */
export function blotStrokes(name: string): Stroke[] {
  return kept(`ficha:${name}`, () => blotSpecs(name), seedOf(`ficha:${name}`))
}

/**
 * The small wash a journey's first and last stops sit on (chat/Route.tsx): one blot, a little off its dot as a brush
 * lays it, of the sea where the journey leaves and of the light where it arrives. Its place's name decides its shape.
 */
export function stopSpecs(tone: 'sea' | 'light', place: string): Spec[] {
  const next = numbers(seedOf(`stop:${tone}:${place}`))
  return [w(tone, blob(13 + next() * 0.9, 13.2 + next() * 0.8, 8.4 + next() * 0.9, 7.2 + next() * 0.8, (next() - 0.5) * 0.9, next), 0.82)]
}

export function stopStrokes(tone: 'sea' | 'light', place: string): Stroke[] {
  return kept(`stop:${tone}:${place}`, () => stopSpecs(tone, place), seedOf(`stop:${tone}:${place}`))
}
