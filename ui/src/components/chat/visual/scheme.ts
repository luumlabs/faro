import { seedOf, shake, type Shake } from '../../../art/marks-data.ts'
import { HAND, paintShape, type Hand } from '../../../art/paint-data.ts'
import { roundedBoxPath } from './geometry.ts'
import type { DiagramShape } from './types.ts'

/*
 * The hand of the schemes (the tree, the diagram and the quadrant: chat/plot/{Tree,Diagram,Quadrant}.tsx): what they
 * draw that is not a wash of data. Ink on paper, by a hand that is not a ruler: a connector, the outline of a node, the
 * head of an arrow, the line a leaf's name stands on. Pure and deterministic, like the rest of the art: the tremor is in
 * the path (art/marks-data.ts shake), so there is no filter anywhere and the same scheme is drawn the same on every
 * device. Every path written here is made of M L Q C Z, which is also what the washes (art/paint-data.ts) can read.
 */

const r1 = (v: number) => Math.round(v * 10) / 10

/** A pen on paper: about ±1 px over a 24 px wave, points every 8 px (a line is smooth between them). */
export const PEN = { amount: 0.7, wave: 24, step: 3, digits: 1 } as const

/** What is drawn once is kept: a scheme drawn again at the same width is not shaken again, and its light finds the same lines. */
const KEPT = 4000
const kept = new Map<string, string>()

/** How many hand-drawn lines are kept now (for a test). */
export const keptLines = () => kept.size

/**
 * A line, an outline or a stroke of ink, written by the pen: the same path and seed, the same string. `o` is for what
 * wants a steadier hand (an arrow's shaft) or a looser one (the outline of a big blot).
 */
export function pen(d: string, seed: number, o: Partial<Pick<Shake, 'amount' | 'wave' | 'step'>> = {}): string {
  if (!d) return ''
  const key = `${seed}|${o.amount ?? ''}|${o.wave ?? ''}|${o.step ?? ''}|${d}`
  const hit = kept.get(key)
  if (hit !== undefined) {
    kept.delete(key)
    kept.set(key, hit)
    return hit
  }
  const out = shake(d, seed, { ...PEN, ...o })
  kept.set(key, out)
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
  return out
}

/** A seed for each thing drawn: a chart's own, and the thing's place in it. Never the same two ways. */
export const seedFor = (seed: number, kind: string, k: number) => seedOf(`${seed}:${kind}:${k}`)

// ── Shapes: the outlines of a node ──

/** An ellipse written in four cubic Béziers (a wash cannot read an arc: art/paint-data.ts). */
export function ovalPath(x: number, y: number, w: number, h: number): string {
  const [rx, ry] = [w / 2, h / 2]
  const [cx, cy] = [x + rx, y + ry]
  const k = 0.5523
  const p = (a: number, b: number) => `${r1(a)} ${r1(b)}`
  return `M${p(cx, y)}C${p(cx + k * rx, y)} ${p(x + w, cy - k * ry)} ${p(x + w, cy)}C${p(x + w, cy + k * ry)} ${p(cx + k * rx, y + h)} ${p(cx, y + h)}C${p(cx - k * rx, y + h)} ${p(x, cy + k * ry)} ${p(x, cy)}C${p(x, cy - k * ry)} ${p(cx - k * rx, y)} ${p(cx, y)}Z`
}

/** A closed polygon with every corner cut by a small curve: a diamond a hand draws, not a lozenge cut by a machine. */
function softPolygon(poly: [number, number][], rho: number): string {
  const n = poly.length
  let d = ''
  for (let i = 0; i < n; i++) {
    const p = poly[i]!
    const a = poly[(i + n - 1) % n]!
    const b = poly[(i + 1) % n]!
    const toward = (q: [number, number]): [number, number] => {
      const [dx, dy] = [q[0] - p[0], q[1] - p[1]]
      const len = Math.hypot(dx, dy) || 1
      const k = Math.min(rho, len / 2) / len
      return [p[0] + dx * k, p[1] + dy * k]
    }
    const [s, e] = [toward(a), toward(b)]
    d += `${i ? 'L' : 'M'}${r1(s[0])} ${r1(s[1])}Q${r1(p[0])} ${r1(p[1])} ${r1(e[0])} ${r1(e[1])}`
  }
  return `${d}Z`
}

export function diamondOutline(x: number, y: number, w: number, h: number): string {
  const [cx, cy] = [x + w / 2, y + h / 2]
  return softPolygon(
    [
      [cx, y],
      [x + w, cy],
      [cx, y + h],
      [x, cy],
    ],
    6,
  )
}

/** The outline of a node in its shape, in the box it is given. A blot (a branch of a tree) is a soft box. */
export function shapePath(shape: DiagramShape | 'blot', x: number, y: number, w: number, h: number): string {
  switch (shape) {
    case 'pill':
      return roundedBoxPath(x, y, w, h, h / 2)
    case 'circle':
      return ovalPath(x, y, w, h)
    case 'diamond':
      return diamondOutline(x, y, w, h)
    case 'blot':
      return roundedBoxPath(x, y, w, h, Math.min(11, h / 2))
    default:
      return roundedBoxPath(x, y, w, h, Math.min(10, h / 2))
  }
}

/**
 * Where the water goes: a little past the line and a little low, as a brush leaves it. The same shape, a touch larger and
 * dropped, so the ink and the wash of a node do not coincide to the pixel.
 */
export function looseShape(shape: DiagramShape | 'blot', x: number, y: number, w: number, h: number): string {
  return shapePath(shape, x - 1, y - 0.6, w + 2.4, h + 2.6)
}

// ── The light on a node ──

/**
 * The light round a lit node: rings outside its outline, each fainter than the one inside it (from the outline out to 10 px),
 * so it falls off softly like the lighthouse's beam and never lies behind the words. Each ring is the node's shape grown by
 * two offsets, written as one path to be filled with the even-odd rule (the hole is the shape of the node, left clean).
 */
const HALO = [
  [0, 3.4, 0.5],
  [3.4, 7, 0.3],
  [7, 11, 0.14],
] as const
export function haloRings(shape: DiagramShape | 'blot', x: number, y: number, w: number, h: number): { d: string; o: number }[] {
  // A flat diamond's sides are slanted: its rings are grown further across than down, so they stay as thick there as on a box.
  const slant = shape === 'diamond' ? 1.9 : 1
  const grown = (k: number) => shapePath(shape, x - k * slant, y - k, w + 2 * k * slant, h + 2 * k)
  return HALO.map(([a, b, o]) => ({ d: `${grown(b)}${grown(a)}`, o }))
}

/**
 * The brush of what is picked: a stroke of ink 2–3 px thick that begins and ends in nothing, `w` long and centred on `cx`,
 * written by the pen (its ends fade in the drawing: the same gradient as the house's `--brush`, styles/tokens.css).
 */
export function brushUnder(cx: number, y: number, w: number, seed: number): string {
  return pen(`M${r1(cx - w / 2)} ${r1(y)}Q${r1(cx)} ${r1(y + 0.7)} ${r1(cx + w / 2)} ${r1(y - 0.3)}`, seed, { amount: 0.35, wave: 14 })
}

// ── Arrows ──

/**
 * The head of an arrow in the hand: two short strokes from its tip, not quite the same length nor the same turn, a hair
 * larger than a rule's. `arrow` is the chevron the layout wrote (`M wing L tip L wing`); the tilt is the seed's.
 */
export function headPath(arrow: string, seed: number): string {
  const n = (arrow.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
  if (n.length < 6) return ''
  const [ax, ay, tx, ty, bx, by] = n as [number, number, number, number, number, number]
  const h = seedOf(`head:${seed}`)
  const unit = (shift: number) => (((h >>> shift) & 1023) / 1023) * 2 - 1
  // The whole head leans a little (about 5°), the two strokes open a little more or less than a rule's (about 7°), and
  // one is longer than the other.
  const [lean, open, size] = [0.08 * unit(0), 0.06 * unit(10), 0.07 * unit(20)]
  const wing = (dx: number, dy: number, turn: number, k: number): [number, number] => {
    const [c, s] = [Math.cos(turn), Math.sin(turn)]
    return [tx + (dx * c - dy * s) * k, ty + (dx * s + dy * c) * k]
  }
  const a = wing(ax - tx, ay - ty, lean + open, 1.14 + size)
  const b = wing(bx - tx, by - ty, lean - open, 1.04 - size)
  return `M${r1(a[0])} ${r1(a[1])}L${r1(tx)} ${r1(ty)}L${r1(b[0])} ${r1(b[1])}`
}

// ── What a name stands on ──

/** The line under a name: not quite level, a hair longer than the name. */
export function underline(x0: number, x1: number, y: number): string {
  return `M${r1(x0)} ${r1(y)}Q${r1((x0 + x1) / 2)} ${r1(y + 0.7)} ${r1(x1)} ${r1(y - 0.2)}`
}

/**
 * A stroke of wash under a name: the brush of a title (styles/bitacora.css .bt-label), drawn in a box. It is the shape that
 * stroke has, so what Faro paints under a title it paints under a leaf.
 */
const BRUSH = [1.5, 5.6, 14, 3.2, 38, 2.4, 62, 2.6, 78, 2.7, 92, 3.4, 98.6, 4.6, 99.6, 5.4, 98.8, 6.6, 97, 6.9, 84, 7.6, 70, 7.4, 56, 8, 38, 8.8, 18, 9.2, 3.4, 8.6, 0.8, 8.2, 0.2, 6.6, 1.5, 5.6] as const
export function brushPath(x: number, y: number, w: number, h: number): string {
  const at = (i: number) => `${r1(x + (BRUSH[i]! / 100) * w)} ${r1(y + (BRUSH[i + 1]! / 10) * h)}`
  let d = `M${at(0)}`
  for (let i = 2; i < BRUSH.length; i += 6) d += `C${at(i)} ${at(i + 2)} ${at(i + 4)}`
  return `${d}Z`
}

/** The box a label's paper patch needs: the words and a little air, where an arrow would run through them. */
export function patchPath(x: number, y: number, w: number, h: number): string {
  return roundedBoxPath(r1(x), r1(y), r1(w), r1(h), Math.min(6, h / 2))
}

// ── Washes that pool (a node, a branch) ──

/**
 * The hand of the wash of a node (a box, a pill, a diamond, a branch: 30–60 px tall, up to 200 wide): the water is the shape
 * itself, loose, and the pigment that settled is the same shape shrunk to about three quarters, fallen to the lower right
 * and trembling more, so the inside is uneven (a darker patch, and an edge that is not a pale band round a flat fill) as a
 * brush leaves it. It is the hand of the small drawings (art/marks-data.ts draw()) at the scale of a node.
 */
export const POOL = { amount: 1, wave: 13, settle: 0.74, drop: [1.6, 2.4], step: 1.6 } as const satisfies Hand

const pools = new Map<string, { body: string; pool: string }>()

/** The wash of a node painted by that hand, kept by its path and seed: drawn again at the same width, nothing is painted again. */
export function pooled(d: string, seed: number): { body: string; pool: string } {
  const key = `${seed}|${d}`
  const hit = pools.get(key)
  if (hit) {
    pools.delete(key)
    pools.set(key, hit)
    return hit
  }
  const out = paintShape(d, seed, POOL)
  pools.set(key, out)
  if (pools.size > 3000) pools.delete(pools.keys().next().value!)
  return out
}

// ── The field of a group of a diagram ──

const fields = new Map<string, { body: string; pool: string }>()

/**
 * The wash of a group's field: the water over every sheet of it (written as one path, so where two overlap the colour is not
 * laid twice), and the pigment that settled, a little under each member, fallen toward the lower right. A sheet that is only a
 * bridge between two members has none.
 */
export function fieldWash(parts: readonly { x: number; y: number; w: number; h: number; member: boolean }[], seed: number): { body: string; pool: string } {
  const key = `${seed}|${parts.map((p) => `${p.x},${p.y},${p.w},${p.h},${p.member ? 1 : 0}`).join(';')}`
  const hit = fields.get(key)
  if (hit) return hit
  const sheet = (p: { x: number; y: number; w: number; h: number; member: boolean }) => roundedBoxPath(p.x, p.y, p.w, p.h, p.member ? 18 : 6)
  const body = shake(parts.map(sheet).join(''), seed, { amount: 2.5, wave: 26, step: 2, digits: 1, salt: 40 })
  const pool = parts
    .filter((p) => p.member)
    .map((p, k) => shake(sheet(p), seed + 31 * (k + 1), { amount: 3, wave: 26, step: 2, digits: 1, salt: 80, settle: { k: 0.8, dx: 2, dy: 3.4 } }))
    .join('')
  const out = { body, pool }
  fields.set(key, out)
  if (fields.size > 400) fields.delete(fields.keys().next().value!)
  return out
}

// ── The fields of a quadrant: glazes that pool where the axes cross ──

/**
 * The glazes of a field, widest first: how far from the crossing each reaches (a share of the field), how much it spreads
 * along each side, and how square it is (`p`: 2 is a quarter of an ellipse, more is a rounder box). They differ on purpose,
 * so no glaze is the one before it made smaller: the edges of two never run parallel.
 */
export const GLAZES = [
  { share: 0.96, wide: 1, high: 0.9, p: 2.5 },
  { share: 0.62, wide: 0.84, high: 1.08, p: 2.2 },
  { share: 0.36, wide: 1.06, high: 0.86, p: 2.8 },
] as const

/**
 * One glaze of a field: a quarter of a loose blot of wash that starts at the crossing of the axes (it is cut straight along
 * them, where it meets the other fields) and reaches out into the field. The colour that is laid in it (a gradient, in the
 * drawing) is deepest at the crossing and runs out to bare paper before the outer sides: no edge of a box anywhere, and the
 * pigment pools where the axes cross. `sx` and `sy` point from the crossing into the field (−1 left or up, 1 right or down).
 */
export function glazePath(cx: number, cy: number, w: number, h: number, sx: number, sy: number, g: (typeof GLAZES)[number], seed: number): string {
  const [rw, rh] = [w * g.wide, h * g.high]
  let d = `M${r1(cx - sx * 1.2)} ${r1(cy - sy * 1.2)}`
  const N = 22
  for (let i = 0; i <= N; i++) {
    const th = (i / N) * (Math.PI / 2)
    const [c, s] = [Math.cos(th) / rw, Math.sin(th) / rh]
    const rho = g.share * Math.pow(Math.pow(Math.abs(c), g.p) + Math.pow(Math.abs(s), g.p), -1 / g.p)
    d += `L${r1(cx + sx * rho * Math.cos(th))} ${r1(cy + sy * rho * Math.sin(th))}`
  }
  return pen(`${d}Z`, seed, { amount: 3.2, wave: 34, step: 2 })
}

// ── Small blots of wash (a point of a quadrant) ──

const blots = new Map<string, { body: string; pool: string }>()

/** A blot of 3–18 px painted: the hand of the calendar's blots (art/paint-data.ts HAND.blot), kept by its path and seed. */
export function blotted(d: string, seed: number): { body: string; pool: string } {
  const key = `${seed}|${d}`
  const hit = blots.get(key)
  if (hit) {
    blots.delete(key)
    blots.set(key, hit)
    return hit
  }
  const out = paintShape(d, seed, HAND.blot)
  blots.set(key, out)
  if (blots.size > 2000) blots.delete(blots.keys().next().value!)
  return out
}
