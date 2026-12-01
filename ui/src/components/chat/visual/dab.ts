import type { Pt } from './geometry.ts'

/*
 * A dab of pigment: the small pool where the colour settled inside a cell of water (diseno-visuales.md §1.6). It is
 * not the cell shrunk: a shrunk cell is a smaller rectangle in the middle of a bigger one, and that is a keycap. It is
 * an uneven round blob, a little off the middle and different in every cell, as a wet brush leaves it. Pure and from a
 * seed, so the same cell is the same dab on every device; written in cubic Béziers (art/paint-data.ts paints no other
 * curve), which the hand then trembles like any other shape.
 */

/** A small deterministic generator (mulberry32): the same seed, the same run of numbers. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const r1 = (v: number) => Math.round(v * 10) / 10

/**
 * The pool in the box (x, y, w, h): `size` (0 to 1) of its width and height, its middle moved off the box's by up to a
 * tenth of each side (and the small drop of a settled pigment), its outline ten points on a soft rounded rectangle (a
 * superellipse: water that has run to the corners of its cell, not a seed) that wander by a tenth of their radius,
 * joined smoothly.
 */
export function dab(x: number, y: number, w: number, h: number, size: number, seed: number): string {
  if (!(w > 0) || !(h > 0) || !(size > 0)) return ''
  const next = rng(seed)
  const n = 10
  const cx = x + w / 2 + (next() - 0.5) * w * 0.2 + 0.3
  const cy = y + h / 2 + (next() - 0.5) * h * 0.2 + 0.55
  const [rx, ry] = [(w / 2) * size, (h / 2) * size]
  const pts: Pt[] = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2 + (next() - 0.5) * 0.2
    const [c, s] = [Math.cos(a), Math.sin(a)]
    // The superellipse's radius along this angle (exponent 2.5: between an ellipse and a rounded box), and its wander.
    const e = 1 / (Math.abs(c) ** 2.5 + Math.abs(s) ** 2.5) ** (1 / 2.5)
    const k = e * (0.92 + next() * 0.16)
    return [cx + c * rx * k, cy + s * ry * k]
  })
  // A closed Catmull-Rom through the points, as cubic Béziers: each segment leans on the two points round it.
  let d = `M${r1(pts[0]![0])} ${r1(pts[0]![1])}`
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [pts[(i + n - 1) % n]!, pts[i]!, pts[(i + 1) % n]!, pts[(i + 2) % n]!]
    const c1: Pt = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2: Pt = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    d += `C${r1(c1[0])} ${r1(c1[1])} ${r1(c2[0])} ${r1(c2[1])} ${r1(p2[0])} ${r1(p2[1])}`
  }
  return `${d}Z`
}
