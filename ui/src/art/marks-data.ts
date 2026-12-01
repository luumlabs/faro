import { GALLERY, SHORE, LIGHT, ROOF, TOWER } from '../../../shared/faro-mark.ts'
import type { GlyphId, SealTone } from '../finanzas/marks.ts'
import type { AgentGlyph } from '../../../shared/agent-glyphs.ts'

/*
 * Los dibujos pequeños de Faro —los objetos de cada gasto, el sello de un banco sin dibujo propio y la mano con la
 * que se dibuja todo—, de la misma mano que el faro (Lighthouse.tsx): unas pocas líneas de tinta con el pulso de
 * una mano y, debajo, una aguada pequeña de borde irregular. Las marcas de cada empresa están en brands.ts.
 *
 * El faro tiembla con un filtro SVG (ruido que desplaza el trazo). Aquí hay veinte o treinta dibujos a la vez en
 * pantalla, y un filtro por dibujo se recalcula cada vez que se pinta; así que el temblor se calcula una sola vez,
 * en el propio trazado: el mismo ruido suave, aplicado a los puntos de la línea. A la pantalla llegan `<path>`
 * llanos, sin filtro ninguno. Cada dibujo se escribe en un lienzo de 24 × 24 con geometría sencilla.
 */

export type Tone =
  /* La tinta y el papel de la interfaz (cambian con el día y la noche), y un blanco y un negro que no cambian. */
  | 'ink'
  | 'paper'
  | 'white'
  | 'dark'
  /* Las cuatro aguadas de Faro. */
  | 'sea'
  | 'light'
  | 'sand'
  | 'rose'
  /* La caja de acuarelas para las marcas: el color de cada casa, rebajado con agua. */
  | 'red'
  | 'coral'
  | 'orange'
  | 'amber'
  | 'lime'
  | 'green'
  | 'pine'
  | 'teal'
  | 'sky'
  | 'blue'
  | 'navy'
  | 'violet'
  | 'pink'
  | 'grey'

/** De dónde sale cada color: la tinta, el papel y las aguadas de tokens.css; la caja de acuarelas, de marks.css. */
export const PAINT: Record<Tone, string> = {
  ink: 'var(--ink)',
  paper: 'var(--paper)',
  white: 'var(--mk-white)',
  dark: 'var(--mk-dark)',
  sea: 'var(--wash-sea)',
  light: 'var(--wash-light)',
  sand: 'var(--wash-sand)',
  rose: 'var(--wash-rose)',
  red: 'var(--mk-red)',
  coral: 'var(--mk-coral)',
  orange: 'var(--mk-orange)',
  amber: 'var(--mk-amber)',
  lime: 'var(--mk-lime)',
  green: 'var(--mk-green)',
  pine: 'var(--mk-pine)',
  teal: 'var(--mk-teal)',
  sky: 'var(--mk-sky)',
  blue: 'var(--mk-blue)',
  navy: 'var(--mk-navy)',
  violet: 'var(--mk-violet)',
  pink: 'var(--mk-pink)',
  grey: 'var(--mk-grey)',
}

/** Una capa tal como se escribe: aguada (`w`), línea (`k`) o mancha pequeña y llena (`f`). */
export type Spec = readonly [kind: 'w' | 'k' | 'f', tone: Tone, d: string, opacity: number, width: number]

/** Una aguada: color con agua, de borde irregular y con más pigmento donde se secó. */
export const w = (tone: Tone, d: string, o = 0.6): Spec => ['w', tone, d, o, 0]
/** Una línea de tinta. */
export const k = (d: string, sw = 1.3, o = 0.86): Spec => ['k', 'ink', d, o, sw]
/** Una pincelada de color. */
export const c = (tone: Tone, d: string, sw = 2, o = 0.9): Spec => ['k', tone, d, o, sw]
/** Una mancha llena y pequeña (un punto, una letra calada). */
export const f = (tone: Tone, d: string, o = 0.92): Spec => ['f', tone, d, o, 0]

// ── Geometría para escribir los dibujos ──

const n = (v: number) => String(Math.round(v * 100) / 100)
const round2 = n
const RAD = Math.PI / 180

/** Un arco, en grados: 0 mira a la derecha y crece hacia abajo, como la pantalla. */
export function arc(cx: number, cy: number, r: number, from: number, to: number, ry = r): string {
  const steps = Math.max(2, Math.ceil(Math.abs(to - from) / 18))
  let d = ''
  for (let i = 0; i <= steps; i++) {
    const a = (from + ((to - from) * i) / steps) * RAD
    d += `${i ? 'L' : 'M'}${n(cx + r * Math.cos(a))} ${n(cy + ry * Math.sin(a))}`
  }
  return d
}
/** Un círculo cerrado (para una aguada). */
export const O = (cx: number, cy: number, r: number, ry = r) => `${arc(cx, cy, r, 0, 342, ry)}Z`
/** Un círculo a pluma: no cierra del todo donde empezó, como los que se hacen a mano. */
export function ring(cx: number, cy: number, r: number, ry = r, from = -70): string {
  let d = ''
  for (let i = 0; i <= 21; i++) {
    const a = (from + 18 * i) * RAD
    const grow = 0.965 + (0.07 * i) / 21
    d += `${i ? 'L' : 'M'}${n(cx + r * grow * Math.cos(a))} ${n(cy + ry * grow * Math.sin(a))}`
  }
  return d
}
/** Un rectángulo de esquinas redondas. */
export function R(x: number, y: number, wd: number, h: number, r = 2): string {
  const x2 = x + wd
  const y2 = y + h
  return `M${n(x + r)} ${n(y)}L${n(x2 - r)} ${n(y)}Q${n(x2)} ${n(y)} ${n(x2)} ${n(y + r)}L${n(x2)} ${n(y2 - r)}Q${n(x2)} ${n(y2)} ${n(x2 - r)} ${n(y2)}L${n(x + r)} ${n(y2)}Q${n(x)} ${n(y2)} ${n(x)} ${n(y2 - r)}L${n(x)} ${n(y + r)}Q${n(x)} ${n(y)} ${n(x + r)} ${n(y)}Z`
}
/** Un polígono cerrado: x, y, x, y… */
export function poly(points: readonly number[]): string {
  let d = ''
  for (let i = 0; i + 1 < points.length; i += 2) d += `${i ? 'L' : 'M'}${n(points[i]!)} ${n(points[i + 1]!)}`
  return `${d}Z`
}
/** Una estrella de `tips` puntas. */
export function star(cx: number, cy: number, outer: number, inner: number, tips = 5, turn = -90): string {
  const points: number[] = []
  for (let i = 0; i < tips * 2; i++) {
    const a = (turn + (180 * i) / tips) * RAD
    const r = i % 2 ? inner : outer
    points.push(cx + r * Math.cos(a), cy + r * Math.sin(a))
  }
  return poly(points)
}

type Seg = { c: 'M' | 'L' | 'Q' | 'C' | 'Z'; p: number[] }

/** Lee un trazado escrito aquí (solo M L H V Q C Z, absolutos): nunca texto de fuera. */
function parse(d: string): Seg[] {
  const out: Seg[] = []
  let x = 0
  let y = 0
  for (const m of d.matchAll(/([MLHVQCZ])([^MLHVQCZ]*)/g)) {
    const cmd = m[1] as 'M' | 'L' | 'H' | 'V' | 'Q' | 'C' | 'Z'
    if (cmd === 'Z') {
      out.push({ c: 'Z', p: [] })
      continue
    }
    const v = (m[2]!.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    const size = cmd === 'Q' ? 4 : cmd === 'C' ? 6 : cmd === 'H' || cmd === 'V' ? 1 : 2
    for (let i = 0; i + size <= v.length; i += size) {
      const p = cmd === 'H' ? [v[i]!, y] : cmd === 'V' ? [x, v[i]!] : v.slice(i, i + size)
      out.push({ c: cmd === 'H' || cmd === 'V' || (cmd === 'M' && i > 0) ? 'L' : cmd, p })
      x = p[p.length - 2]!
      y = p[p.length - 1]!
    }
  }
  return out
}

/** El mismo trazado con cada punto movido. */
function mapped(d: string, at: (x: number, y: number) => [number, number]): string {
  let out = ''
  for (const s of parse(d)) {
    out += s.c
    for (let i = 0; i + 1 < s.p.length; i += 2) {
      const [x, y] = at(s.p[i]!, s.p[i + 1]!)
      out += `${i ? ' ' : ''}${n(x)} ${n(y)}`
    }
  }
  return out
}
/** Girado `deg` grados alrededor de un punto (por defecto, el centro del lienzo). */
export function rot(d: string, deg: number, cx = 12, cy = 12): string {
  const cos = Math.cos(deg * RAD)
  const sin = Math.sin(deg * RAD)
  return mapped(d, (x, y) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos])
}
/** Movido. */
export const shift = (d: string, dx: number, dy: number) => mapped(d, (x, y) => [x + dx, y + dy])

/*
 * Las letras, escritas a mano: un alfabeto de palo propio (ninguna fuente de nadie), en una caja de 6 de alto. Con
 * él se escriben las iniciales de un sello y las letras de una marca.
 */
const LETTERS: Record<string, readonly [width: number, d: string]> = {
  A: [4, 'M0 6L2 0L4 6M0.8 4L3.2 4'],
  B: [4, 'M0 0L0 6M0 0L2 0Q3.6 0 3.6 1.5Q3.6 3 2 3L0 3M2 3Q4 3 4 4.5Q4 6 2 6L0 6'],
  C: [4, 'M3.8 1.2Q3 0 2 0Q0 0 0 3Q0 6 2 6Q3 6 3.8 4.8'],
  D: [4, 'M0 0L0 6M0 0L1.5 0Q4 0 4 3Q4 6 1.5 6L0 6'],
  E: [3.5, 'M3.5 0L0 0L0 6L3.5 6M0 3L2.8 3'],
  F: [3.5, 'M3.5 0L0 0L0 6M0 3L2.8 3'],
  G: [4, 'M3.8 1.2Q3 0 2 0Q0 0 0 3Q0 6 2 6Q3.8 6 3.8 3.4L2.2 3.4'],
  H: [4, 'M0 0L0 6M4 0L4 6M0 3L4 3'],
  I: [1, 'M0.5 0L0.5 6'],
  J: [3, 'M2.6 0L2.6 4.4Q2.6 6 1.3 6Q0.3 6 0 5'],
  K: [3.8, 'M0 0L0 6M3.6 0L0 3.4M1.3 2.4L3.8 6'],
  L: [3.2, 'M0 0L0 6L3.2 6'],
  M: [4.8, 'M0 6L0 0L2.4 3.6L4.8 0L4.8 6'],
  N: [4, 'M0 6L0 0L4 6L4 0'],
  O: [4, 'M2 0Q0 0 0 3Q0 6 2 6Q4 6 4 3Q4 0 2 0'],
  P: [4, 'M0 6L0 0L2 0Q4 0 4 1.7Q4 3.4 2 3.4L0 3.4'],
  Q: [4, 'M2 0Q0 0 0 3Q0 6 2 6Q4 6 4 3Q4 0 2 0M2.6 4.4L4.2 6.4'],
  R: [4, 'M0 6L0 0L2 0Q4 0 4 1.7Q4 3.4 2 3.4L0 3.4M2 3.4L4 6'],
  S: [3.8, 'M3.6 1Q3 0 1.9 0Q0.2 0 0.2 1.5Q0.2 2.7 1.9 3Q3.8 3.3 3.8 4.6Q3.8 6 1.9 6Q0.6 6 0 4.9'],
  T: [4, 'M0 0L4 0M2 0L2 6'],
  U: [4, 'M0 0L0 4Q0 6 2 6Q4 6 4 4L4 0'],
  V: [4, 'M0 0L2 6L4 0'],
  W: [5.2, 'M0 0L1.3 6L2.6 1.5L3.9 6L5.2 0'],
  X: [4, 'M0 0L4 6M4 0L0 6'],
  Y: [4, 'M0 0L2 3L4 0M2 3L2 6'],
  Z: [4, 'M0 0L4 0L0 6L4 6'],
  Λ: [4, 'M0 6L2 0L4 6'],
  a: [3.8, 'M3.4 2.4L3.4 6M3.4 3.4Q2.8 2.3 1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.8 6Q2.8 6 3.4 5'],
  b: [3.8, 'M0.2 0L0.2 6M0.2 3.4Q0.8 2.3 1.9 2.3Q3.5 2.3 3.5 4.2Q3.5 6 1.9 6Q0.8 6 0.2 5'],
  c: [3.4, 'M3.2 3Q2.6 2.3 1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.8 6Q2.6 6 3.2 5.3'],
  d: [3.8, 'M3.4 0L3.4 6M3.4 3.4Q2.8 2.3 1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.8 6Q2.8 6 3.4 5'],
  e: [3.6, 'M0.3 4.1L3.4 4.1Q3.4 2.3 1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.9 6Q2.8 6 3.3 5.3'],
  f: [2.6, 'M2.6 0.4Q2.2 0 1.7 0Q0.9 0 0.9 1.2L0.9 6M0 2.5L2.2 2.5'],
  g: [3.8, 'M3.4 2.4L3.4 6.4Q3.4 7.8 1.8 7.8Q0.9 7.8 0.4 7.2M3.4 3.4Q2.8 2.3 1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.8 6Q2.8 6 3.4 5'],
  h: [3.6, 'M0.2 0L0.2 6M0.2 3.5Q0.9 2.3 1.9 2.3Q3.2 2.3 3.2 3.8L3.2 6'],
  i: [1.2, 'M0.5 2.4L0.5 6M0.5 0.6L0.5 0.9'],
  l: [1.2, 'M0.5 0L0.5 6'],
  m: [5.4, 'M0.2 2.4L0.2 6M0.2 3.4Q0.8 2.3 1.6 2.3Q2.6 2.3 2.6 3.6L2.6 6M2.6 3.4Q3.2 2.3 4 2.3Q5 2.3 5 3.6L5 6'],
  n: [3.6, 'M0.2 2.4L0.2 6M0.2 3.5Q0.9 2.3 1.9 2.3Q3.2 2.3 3.2 3.8L3.2 6'],
  o: [3.6, 'M1.8 2.3Q0.2 2.3 0.2 4.2Q0.2 6 1.8 6Q3.4 6 3.4 4.2Q3.4 2.3 1.8 2.3'],
  r: [2.4, 'M0.2 2.4L0.2 6M0.2 3.6Q0.8 2.3 2.2 2.4'],
  s: [3, 'M2.8 2.9Q2.3 2.3 1.5 2.3Q0.3 2.3 0.3 3.2Q0.3 4 1.5 4.2Q2.9 4.4 2.9 5.2Q2.9 6 1.5 6Q0.6 6 0.1 5.3'],
  t: [2.8, 'M1 0.6L1 5Q1 6 2 6Q2.3 6 2.6 5.8M0 2.5L2.4 2.5'],
  u: [3.6, 'M0.2 2.4L0.2 4.6Q0.2 6 1.6 6Q2.6 6 3.2 5M3.2 2.4L3.2 6'],
  v: [3.2, 'M0 2.4L1.6 6L3.2 2.4'],
  x: [3, 'M0 2.4L3 6M3 2.4L0 6'],
  y: [3.2, 'M0 2.4L1.6 5.6M3.2 2.4L1.6 5.6Q1 7.4 0 7.4'],
  z: [3.1, 'M0.1 2.4L3 2.4L0.1 6L3 6'],
  '0': [4, 'M2 0Q0.2 0 0.2 3Q0.2 6 2 6Q3.8 6 3.8 3Q3.8 0 2 0'],
  '1': [2.8, 'M0.5 1.5L2 0L2 6'],
  '2': [4, 'M0.2 1.4Q0.6 0 2 0Q3.7 0 3.7 1.6Q3.7 2.8 0.2 6L3.9 6'],
  '3': [4, 'M0.3 1Q1 0 2 0Q3.6 0 3.6 1.5Q3.6 3 1.6 3Q3.8 3 3.8 4.5Q3.8 6 2 6Q0.8 6 0.1 5'],
  '4': [4, 'M3 6L3 0L0 4.2L4 4.2'],
  '5': [4, 'M3.6 0L0.6 0L0.4 2.7Q1.2 2.2 2 2.2Q3.8 2.2 3.8 4.1Q3.8 6 2 6Q0.8 6 0.1 5'],
  '6': [4, 'M3.4 0.6Q2.8 0 2.1 0Q0.2 0 0.2 3.6Q0.2 6 2 6Q3.8 6 3.8 4.2Q3.8 2.5 2 2.5Q0.6 2.5 0.2 3.8'],
  '7': [4, 'M0.1 0L3.9 0L1.4 6'],
  '8': [4, 'M2 0Q0.5 0 0.5 1.5Q0.5 3 2 3Q3.5 3 3.5 1.5Q3.5 0 2 0M2 3Q0.2 3 0.2 4.5Q0.2 6 2 6Q3.8 6 3.8 4.5Q3.8 3 2 3'],
  '9': [4, 'M0.6 5.4Q1.2 6 1.9 6Q3.8 6 3.8 2.4Q3.8 0 2 0Q0.2 0 0.2 1.8Q0.2 3.5 2 3.5Q3.4 3.5 3.8 2.2'],
  '&': [4, 'M3.9 6L1 2Q0.4 0.9 1.4 0.3Q2.5 -0.1 2.9 1Q3.2 2 1.2 3.4Q-0.2 4.4 0.6 5.4Q1.8 6.6 3.9 3.6'],
  '+': [3.4, 'M0.2 3.4L3.2 3.4M1.7 1.9L1.7 4.9'],
}
const LETTER_GAP = 0.9

/**
 * Unas letras a mano. `x` es el borde izquierdo (o el centro, con `center`), `y` el alto de las mayúsculas y `h` su
 * altura. `slant` las inclina; `squeeze` las estrecha; `gap` cambia el aire entre ellas.
 */
export function T(text: string, x: number, y: number, h: number, opt: { center?: boolean; slant?: number; squeeze?: number; gap?: number } = {}): string {
  const s = h / 6
  const sx = s * (opt.squeeze ?? 1)
  const gap = opt.gap ?? LETTER_GAP
  const letters = [...text].map((ch) => LETTERS[ch]).filter((l) => l !== undefined)
  const total = letters.reduce((sum, l) => sum + l[0], 0) + gap * Math.max(0, letters.length - 1)
  let left = opt.center ? x - (total * sx) / 2 : x
  let d = ''
  for (const [width, path] of letters) {
    const at = left
    d += mapped(path, (px, py) => [at + px * sx + (opt.slant ?? 0) * (6 - py) * s, y + py * s])
    left += (width + gap) * sx
  }
  return d
}

// ── La mano: cómo tiembla un trazo ──

type Point = { x: number; y: number; joint: boolean }
type Run = { points: Point[]; closed: boolean }

/**
 * Un trazado, en puntos seguidos: las curvas, muestreadas; las rectas, partidas para que puedan combarse. `step`
 * multiplica la distancia entre puntos (1 en los dibujos de 24; más en una forma de datos a escala de píxel).
 */
function flatten(d: string, step = 1): Run[] {
  const runs: Run[] = []
  let run: Run | null = null
  const last = () => run!.points[run!.points.length - 1]!
  for (const s of parse(d)) {
    if (s.c === 'M') {
      run = { points: [{ x: s.p[0]!, y: s.p[1]!, joint: true }], closed: false }
      runs.push(run)
      continue
    }
    if (!run) continue
    if (s.c === 'Z') {
      const first = run.points[0]!
      const end = last()
      if (Math.hypot(end.x - first.x, end.y - first.y) > 0.05) line(run, first.x, first.y)
      run.points.pop()
      run.closed = true
      run = null
      continue
    }
    const from = last()
    if (s.c === 'L') line(run, s.p[0]!, s.p[1]!, step)
    else {
      const p = s.c === 'Q' ? [from.x + (2 / 3) * (s.p[0]! - from.x), from.y + (2 / 3) * (s.p[1]! - from.y), s.p[2]! + (2 / 3) * (s.p[0]! - s.p[2]!), s.p[3]! + (2 / 3) * (s.p[1]! - s.p[3]!), s.p[2]!, s.p[3]!] : s.p
      const length = Math.hypot(p[0]! - from.x, p[1]! - from.y) + Math.hypot(p[2]! - p[0]!, p[3]! - p[1]!) + Math.hypot(p[4]! - p[2]!, p[5]! - p[3]!)
      const steps = Math.max(2, Math.ceil(length / (1.5 * step)))
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const u = 1 - t
        run.points.push({
          x: u * u * u * from.x + 3 * u * u * t * p[0]! + 3 * u * t * t * p[2]! + t * t * t * p[4]!,
          y: u * u * u * from.y + 3 * u * u * t * p[1]! + 3 * u * t * t * p[3]! + t * t * t * p[5]!,
          joint: i === steps,
        })
      }
    }
  }
  return runs
}
function line(run: Run, x: number, y: number, step = 1) {
  const from = run.points[run.points.length - 1]!
  const steps = Math.max(1, Math.round(Math.hypot(x - from.x, y - from.y) / (2.6 * step)))
  for (let i = 1; i <= steps; i++) run.points.push({ x: from.x + ((x - from.x) * i) / steps, y: from.y + ((y - from.y) * i) / steps, joint: i === steps })
}

/** Ruido suave y repetible (el mismo dibujo tiembla siempre igual): dos octavas de ruido de valores. */
function pulse(seed: number) {
  const hash = (ix: number, iy: number, salt: number) => {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed + salt, 1274126177)
    h = Math.imul(h ^ (h >>> 13), 1103515245)
    return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1
  }
  const smooth = (x: number, y: number, salt: number) => {
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const fx = x - ix
    const fy = y - iy
    const sx = fx * fx * (3 - 2 * fx)
    const sy = fy * fy * (3 - 2 * fy)
    const left = hash(ix, iy, salt)
    const lowerLeft = hash(ix, iy + 1, salt)
    const top = left + (hash(ix + 1, iy, salt) - left) * sx
    const bottom = lowerLeft + (hash(ix + 1, iy + 1, salt) - lowerLeft) * sx
    return top + (bottom - top) * sy
  }
  return (x: number, y: number, amount: number, wave: number, salt: number): [number, number] => [
    x + amount * (smooth(x / wave, y / wave, salt) + 0.4 * smooth((x * 2.3) / wave, (y * 2.3) / wave, salt + 2)),
    y + amount * (smooth(x / wave, y / wave, salt + 1) + 0.4 * smooth((x * 2.3) / wave, (y * 2.3) / wave, salt + 3)),
  ]
}

/** Dos tramos que se encuentran con más de este giro forman una esquina; con menos, la línea sigue de largo. */
const CORNER = Math.cos(32 * RAD)

function corner(a: Point, b: Point, after: Point): boolean {
  const ux = b.x - a.x
  const uy = b.y - a.y
  const vx = after.x - b.x
  const vy = after.y - b.y
  const lengths = Math.hypot(ux, uy) * Math.hypot(vx, vy)
  return lengths < 1e-6 || (ux * vx + uy * vy) / lengths < CORNER
}

/** Los puntos, otra vez trazado: recto entre esquinas cercanas, en curva suave por todo lo demás. */
function trace(run: Run, n: (v: number) => string = round2): string {
  let pts = run.points
  const count = pts.length
  if (count < 2) return ''
  const hard = pts.map((p, i) => {
    if (!run.closed && (i === 0 || i === count - 1)) return true
    return p.joint && corner(pts[(i - 1 + count) % count]!, p, pts[(i + 1) % count]!)
  })
  let d = ''
  if (run.closed) {
    const start = hard.indexOf(true)
    if (start < 0) {
      // Sin esquinas (un círculo): una sola curva que pasa por los puntos medios.
      const mid = (i: number) => [(pts[i]!.x + pts[(i + 1) % count]!.x) / 2, (pts[i]!.y + pts[(i + 1) % count]!.y) / 2] as const
      const [mx, my] = mid(count - 1)
      d = `M${n(mx)} ${n(my)}`
      for (let i = 0; i < count; i++) {
        const [x, y] = mid(i)
        d += `Q${n(pts[i]!.x)} ${n(pts[i]!.y)} ${n(x)} ${n(y)}`
      }
      return `${d}Z`
    }
    // Empieza en una esquina y vuelve a ella.
    pts = [...pts.slice(start), ...pts.slice(0, start), pts[start]!]
    const turned = [...hard.slice(start), ...hard.slice(0, start), true]
    return `${pieces(pts, turned, n)}Z`
  }
  return pieces(pts, hard, n)
}
function pieces(pts: Point[], hard: boolean[], n: (v: number) => string): string {
  let d = `M${n(pts[0]!.x)} ${n(pts[0]!.y)}`
  let from = 0
  for (let i = 1; i < pts.length; i++) {
    if (!hard[i]) continue
    if (i - from === 1) d += `L${n(pts[i]!.x)} ${n(pts[i]!.y)}`
    else {
      for (let j = from + 1; j < i - 1; j++) d += `Q${n(pts[j]!.x)} ${n(pts[j]!.y)} ${n((pts[j]!.x + pts[j + 1]!.x) / 2)} ${n((pts[j]!.y + pts[j + 1]!.y) / 2)}`
      d += `Q${n(pts[i - 1]!.x)} ${n(pts[i - 1]!.y)} ${n(pts[i]!.x)} ${n(pts[i]!.y)}`
    }
    from = i
  }
  return d
}

/** Una capa ya dibujada: lo que se pone en un `<path>`. */
export interface Stroke {
  d: string
  fill: Tone | null
  fillOpacity: number
  stroke: Tone | null
  strokeOpacity: number
  width: number
}

/** Cuánto tiembla la tinta y cuánto se corre el agua, en unidades del lienzo de 24. */
const INK = { amount: 0.42, wave: 7.5 }
const WATER = { amount: 0.8, wave: 5.2, body: 0.72, pool: 0.34, rim: 0.42 }

/** Pasa un dibujo por la mano. `seed` decide su temblor: el mismo dibujo sale siempre igual. */
export function draw(specs: readonly Spec[], seed: number): Stroke[] {
  const move = pulse(seed)
  const out: Stroke[] = []
  for (const [kind, tone, d, opacity, width] of specs) {
    const runs = flatten(d)
    const hand = kind === 'w' ? WATER : INK
    const shaken = (salt: number, amount: number, through: (p: Point) => Point = (p) => p) =>
      runs.map((run) => trace({ closed: run.closed, points: run.points.map(through).map((p) => ({ ...p, ...at(move(p.x, p.y, amount, hand.wave, salt)) })) })).join('')
    if (kind === 'k') out.push({ d: shaken(0, hand.amount), fill: null, fillOpacity: 0, stroke: tone, strokeOpacity: opacity, width })
    else if (kind === 'f') out.push({ d: shaken(0, hand.amount), fill: tone, fillOpacity: opacity, stroke: null, strokeOpacity: 0, width: 0 })
    else {
      // La aguada: el agua, con su borde (donde se secó queda más pigmento), y dentro el pigmento que se posó, más
      // denso y un poco caído. Dos capas llanas hacen lo que en el faro hace un filtro.
      out.push({ d: shaken(40, hand.amount), fill: tone, fillOpacity: opacity * WATER.body, stroke: tone, strokeOpacity: opacity * WATER.rim, width: 0.9 })
      const all = runs.flatMap((run) => run.points)
      const cx = all.reduce((sum, p) => sum + p.x, 0) / all.length
      const cy = all.reduce((sum, p) => sum + p.y, 0) / all.length
      out.push({ d: shaken(80, hand.amount * 1.5, (p) => ({ ...p, x: cx + (p.x - cx) * 0.74 + 0.3, y: cy + (p.y - cy) * 0.74 + 0.55 })), fill: tone, fillOpacity: opacity * WATER.pool, stroke: null, strokeOpacity: 0, width: 0 })
    }
  }
  return out
}
const at = ([x, y]: [number, number]) => ({ x, y })

/** Cómo tiembla una línea en la mano: `amount` y `wave` en las unidades del trazado. */
export interface Shake {
  amount: number
  wave: number
  /** Otro temblor de la misma semilla (la aguada usa 40 para el agua y 80 para el pigmento, como `draw()`). */
  salt?: number
  /** La distancia entre los puntos, por la de los dibujos (2,6 en una recta y 1,5 en una curva). */
  step?: number
  /** Encogida hacia su centro y caída antes de temblar: el pigmento que se posó dentro de una aguada. */
  settle?: { k: number; dx: number; dy: number; toward?: Toward }
  /** Decimales que se guardan: 2 en un dibujo de 24, 1 a escala de píxel. */
  digits?: number
}

/**
 * Hacia dónde se posa el pigmento de una forma, para que quede dentro de ella: a su centro (`middle`: una barra, una
 * mancha, lo que no tiene hueco); al medio de un anillo, alrededor de su centro (`ring`: una porción, que encoge a lo
 * ancho y a lo largo sin caer en el hueco; la de una tarta, sin hueco, va a su centro como cualquier otra); o hacia
 * su base (`base`: un área bajo una línea, que baja sin acortarse).
 */
export type Toward = { to: 'middle' } | { to: 'ring'; cx: number; cy: number } | { to: 'base'; y: number }

/**
 * La mano de `draw()`, para una forma suelta: el mismo ruido suave aplicado a los puntos de un trazado (solo
 * M L H V Q C Z, escrito por la app), que sale siempre igual con la misma semilla. `draw()` no la usa: así lo que
 * ya dibuja no cambia en nada.
 */
export function shake(d: string, seed: number, o: Shake): string {
  return prepareShake(d, seed, o.step)(o)
}

/** Body and pigment share the samples of the same outline. Each keeps its own noise and settling. */
export function prepareShake(d: string, seed: number, step = 1) {
  const runs = flatten(d, step)
  const move = pulse(seed)
  return (o: Omit<Shake, 'step'>): string => {
    const digits = o.digits ?? 2
    const scale = 10 ** digits
    const round = digits === 2 ? round2 : (v: number) => String(Math.round(v * scale) / scale)
    const placed = o.settle ? settled(runs, o.settle) : runs
    const salt = o.salt ?? 0
    return placed.map((run) => {
      const points = run.points.map((p) => {
        const [x, y] = move(p.x, p.y, o.amount, o.wave, salt)
        return { x, y, joint: p.joint }
      })
      return trace({ points, closed: run.closed }, round)
    }).join('')
  }
}

const TURN = Math.PI * 2

/** Los puntos de una forma, ya posados: encogidos a `k` hacia donde dice `toward` y caídos (dx, dy). */
function settled(runs: Run[], { k, dx, dy, toward = { to: 'middle' } }: NonNullable<Shake['settle']>): Run[] {
  const each = (f: (p: Point, run: number, i: number) => { x: number; y: number }) => runs.map((run, r) => ({ closed: run.closed, points: run.points.map((p, i) => ({ ...p, ...f(p, r, i) })) }))
  if (toward.to === 'base') {
    // Hacia la base y sin moverse a lo largo: la cresta baja a k de su altura y los extremos siguen donde estaban. Esa
    // bajada es su caída: nada se le añade hacia abajo, para que no pase por debajo de la base.
    const { y } = toward
    return each((p) => ({ x: p.x + dx, y: y + (p.y - y) * k }))
  }
  const ring = toward.to === 'ring' ? polar(runs, toward.cx, toward.cy) : undefined
  // Sin hueco (una porción de tarta, un disco) no hay nada en que caer: al centro, como cualquier forma.
  if (toward.to === 'ring' && ring && ring.r0 > 0.5 && !(ring.whole && runs.length === 1)) {
    // En polares alrededor del centro del anillo: el radio, hacia el medio entre el borde de dentro y el de fuera;
    // el ángulo, hacia el medio de la porción (un anillo entero no se acorta).
    const { cx, cy } = toward
    const { r0, r1, a0, a1, whole, at } = ring
    const rm = (r0 + r1) / 2
    const am = (a0 + a1) / 2
    return each((_p, run, i) => {
      const q = at[run]![i]!
      const r = rm + (q.r - rm) * k
      const a = q.a === undefined ? am : whole ? q.a : am + (q.a - am) * k
      return { x: cx + r * Math.cos(a) + dx, y: cy + r * Math.sin(a) + dy }
    })
  }
  let xSum = 0
  let ySum = 0
  let count = 0
  for (const run of runs) {
    for (const point of run.points) {
      xSum += point.x
      ySum += point.y
    }
    count += run.points.length
  }
  const cx = xSum / Math.max(1, count)
  const cy = ySum / Math.max(1, count)
  return each((p) => ({ x: cx + (p.x - cx) * k + dx, y: cy + (p.y - cy) * k + dy }))
}

/**
 * Los puntos de una forma en polares alrededor de (cx, cy), y lo que abarcan: los radios de dentro y de fuera, los
 * ángulos y si da la vuelta entera. Los ángulos siguen el trazado sin saltar de −π a π, así una porción que pasa por
 * las nueve sigue siendo una.
 */
function polar(runs: Run[], cx: number, cy: number) {
  let prev: number | undefined
  const at = runs.map((run) =>
    run.points.map((p) => {
      const r = Math.hypot(p.x - cx, p.y - cy)
      if (r < 1e-6) return { r: 0, a: undefined }
      let a = Math.atan2(p.y - cy, p.x - cx)
      if (prev !== undefined) a = prev + (a - prev - TURN * Math.round((a - prev) / TURN))
      prev = a
      return { r, a }
    }),
  )
  let r0 = Infinity
  let r1 = 0
  let a0 = Infinity
  let a1 = -Infinity
  let whole = false
  for (const run of at) {
    let lo = Infinity
    let hi = -Infinity
    for (const q of run) {
      r0 = Math.min(r0, q.r)
      r1 = Math.max(r1, q.r)
      if (q.a === undefined) continue
      lo = Math.min(lo, q.a)
      hi = Math.max(hi, q.a)
    }
    if (hi - lo >= TURN - 0.05) whole = true
    a0 = Math.min(a0, lo)
    a1 = Math.max(a1, hi)
  }
  return { at, r0, r1, a0, a1, whole }
}

/** De un nombre, un número: el temblor de cada dibujo es suyo y no cambia. */
export function seedOf(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  return h >>> 0
}

// ── Los objetos: en qué se va el dinero ──

export const GLYPHS: Record<GlyphId, readonly Spec[]> = {
  car: [
    w('sea', 'M3 15.6L3.2 12.4L7 11L9.6 7.6L15.4 7.6L18.2 11L21 12.2L21 15.6Z', 0.6),
    k('M2.8 15.6L2.8 13.2Q2.9 11.9 4.2 11.6L7.2 11.1L9.4 8.2Q9.9 7.6 10.8 7.6L14.4 7.6Q15.3 7.6 15.9 8.3L18 11.2L20 11.7Q21.2 12 21.2 13.2L21.2 15.6'),
    k('M9.8 15.9L14.2 15.9'),
    k(ring(7.4, 16.2, 2)),
    k(ring(16.6, 16.2, 2)),
    k('M12.4 7.9L12.4 11.3', 1.1, 0.6),
  ],
  basket: [
    w('sand', 'M4.4 10.6L19.6 10.6L17.8 19.4L6.2 19.4Z', 0.75),
    k('M4.6 10.6L6.3 18.6Q6.5 19.5 7.4 19.5L16.6 19.5Q17.5 19.5 17.7 18.6L19.4 10.6'),
    k('M3 10.5L21 10.5'),
    k('M7.6 10.2Q8.2 4.6 12 4.6Q15.8 4.6 16.4 10.2'),
    k('M9.8 13.2L10.2 16.8M14.2 13.2L13.8 16.8', 1.1, 0.6),
  ],
  cup: [
    w('light', 'M5.6 10.4L16.4 10.4L15.6 17.4Q15 19.2 12.6 19.2L9.4 19.2Q7 19.2 6.4 17.4Z', 0.7),
    k('M5.4 10L6.2 16.8Q6.5 19.2 9 19.2L13 19.2Q15.5 19.2 15.8 16.8L16.6 10Z'),
    k('M16.3 11.6Q19.7 11.3 19.5 13.9Q19.3 16.3 15.9 16.1'),
    k('M9 7.4Q8 6 9 4.4M12.8 7.4Q11.8 6 12.8 4.4', 1.1, 0.6),
  ],
  fork: [
    w('rose', O(14.6, 12.4, 5.6), 0.55),
    k(ring(14.6, 12.4, 6.6)),
    k(arc(14.6, 12.4, 3.4, 150, 400), 1.1, 0.55),
    k('M4.6 4.4L4.6 19.6'),
    k('M2.8 4.4L2.8 8Q2.8 9.8 4.6 9.8Q6.4 9.8 6.4 8L6.4 4.4'),
  ],
  box: [
    w('sand', 'M4.6 9L12 12L19.4 9L19.4 16.6L12 19.8L4.6 16.6Z', 0.75),
    k('M4.5 9L12 12.1L19.5 9L12 5.8Z'),
    k('M4.5 9L4.5 16.6L12 19.9L19.5 16.6L19.5 9'),
    k('M12 12.1L12 19.9'),
    k('M8.2 7.4L15.8 10.6', 1.1, 0.55),
  ],
  note: [
    w('rose', O(6.8, 17.4, 2.5, 2), 0.8),
    w('rose', O(15.8, 15.6, 2.5, 2), 0.8),
    k('M9 17.2L9 6.6L18 4.8L18 15.4'),
    k('M9 9.6L18 7.8', 1.1, 0.6),
    k(ring(6.8, 17.4, 2.3, 1.8)),
    k(ring(15.8, 15.6, 2.3, 1.8)),
  ],
  screen: [
    w('sea', R(4, 6, 16, 10.6, 1.2), 0.6),
    k(R(3.4, 5.4, 17.2, 11.6, 1.6)),
    k('M12 17L12 19.6M8.2 19.8L15.8 19.8'),
    k('M10.6 9L14.4 11.2L10.6 13.4Z', 1.1, 0.7),
  ],
  plane: [
    w('sea', rot('M9.6 11.4L12.6 4.6L14.4 4.6L13.4 11.2L13.4 13.8L14.4 20.4L12.6 20.4L9.6 13.6Z', -32), 0.6),
    k(rot('M2.6 12.6Q2.8 11.2 4.8 11.2L17.4 11.2Q20.8 11.3 21.6 12.6Q20.8 13.9 17.4 14L4.8 14Q2.8 14 2.6 12.6', -32)),
    k(rot('M9.6 11.2L12.6 4.6L14.4 4.6L13.4 11.2M9.6 14L12.6 20.4L14.4 20.4L13.4 14', -32)),
    k(rot('M4.6 11.2L3.6 8.2L5.2 8.2L6.8 11.2', -32)),
  ],
  train: [
    w('rose', R(6.2, 9.6, 11.6, 7.6, 2), 0.6),
    w('sea', R(8, 6, 8, 4.6, 0.8), 0.6),
    k(R(6, 3.8, 12, 13.6, 3)),
    k(R(8, 6.2, 8, 4.6, 1), 1.1, 0.7),
    k('M9.2 14.4L9.4 14.4M14.6 14.4L14.8 14.4', 1.6),
    k('M8.4 17.6L6.2 20.6M15.6 17.6L17.8 20.6'),
  ],
  ticket: [
    w('light', rot('M3.6 8L20.4 8L20.4 16.6L3.6 16.6Z', -14), 0.65),
    k(rot('M3.4 8L20.6 8L20.6 10.6Q19.2 11 19.2 12.3Q19.2 13.6 20.6 14L20.6 16.6L3.4 16.6L3.4 14Q4.8 13.6 4.8 12.3Q4.8 11 3.4 10.6Z', -14)),
    k(rot('M14.6 9.6L14.6 10.6M14.6 12L14.6 13M14.6 14.2L14.6 15.2', -14), 1.1, 0.6),
  ],
  pump: [
    w('light', R(5.2, 5.2, 8.4, 14.4, 1), 0.65),
    k(R(5, 5, 8.6, 14.8, 1.2)),
    k(R(6.8, 7, 5, 3.6, 0.6), 1.1, 0.7),
    k('M13.6 9.8L16 9.8Q17.6 9.8 17.6 11.4L17.6 16Q17.6 17.6 18.9 17.6Q20.2 17.6 20.2 16L20.2 9.4L18.2 6.8'),
    k('M3.6 19.8L15 19.8'),
  ],
  bed: [
    w('sea', 'M10.4 11.2L19.6 11.2Q21 11.4 21 13L21 15.4L10.4 15.4Z', 0.6),
    k('M3 19L3 7.4'),
    k('M3 15.4L21 15.4L21 19'),
    k('M21 15.4L21 12.6Q21 11 19.4 11L10.4 11L10.4 15.2'),
    k(R(4.6, 11.4, 4.2, 2.8, 1.2), 1.1, 0.7),
  ],
  house: [
    w('rose', 'M4 11.4L12 4.8L20 11.4Z', 0.6),
    w('sand', 'M5.6 11.6L18.4 11.6L18.4 19.4L5.6 19.4Z', 0.7),
    k('M3.2 11.6L12 4.4L20.8 11.6'),
    k('M5.4 10.2L5.4 19.6L18.6 19.6L18.6 10.2'),
    k('M10.4 19.6L10.4 15Q12 13.2 13.6 15L13.6 19.6'),
  ],
  bulb: [
    w('light', O(12, 9.6, 7.6), 0.75),
    k('M8.8 14.6Q5.8 12.4 5.8 9.4Q5.8 4.4 12 4.4Q18.2 4.4 18.2 9.4Q18.2 12.4 15.2 14.6L15 16.8L9 16.8Z'),
    k('M9.8 18.8L14.2 18.8M10.8 20.8L13.2 20.8'),
    k('M10.4 10.4L12 12.6L13.6 10.4', 1.1, 0.6),
  ],
  drop: [
    w('sea', 'M12 4.6Q6.4 11.2 6.4 14.6Q6.4 19.6 12 19.6Q17.6 19.6 17.6 14.6Q17.6 11.2 12 4.6Z', 0.7),
    k('M12 3.8Q6 11 6 14.6Q6 20 12 20Q18 20 18 14.6Q18 11 12 3.8'),
    k('M8.8 14.8Q9 17 11 17.6', 1.1, 0.6),
  ],
  phone: [
    w('sea', R(7.6, 6.4, 8.8, 11, 0.6), 0.6),
    k(R(7, 3.2, 10, 17.6, 2.2)),
    k('M10.6 5.2L13.4 5.2M11.2 18.6L12.8 18.6', 1.1, 0.7),
  ],
  cross: [
    w('rose', 'M9.8 5L14.2 5L14.2 9.8L19 9.8L19 14.2L14.2 14.2L14.2 19L9.8 19L9.8 14.2L5 14.2L5 9.8L9.8 9.8Z', 0.7),
    k('M9.6 4.6L14.4 4.6L14.4 9.6L19.4 9.6L19.4 14.4L14.4 14.4L14.4 19.4L9.6 19.4L9.6 14.4L4.6 14.4L4.6 9.6L9.6 9.6Z'),
  ],
  heart: [
    w('rose', 'M12 19Q4.4 13.6 4.6 9Q4.8 5.6 7.8 5.6Q10.6 5.6 12 8.2Q13.4 5.6 16.2 5.6Q19.2 5.6 19.4 9Q19.6 13.6 12 19Z', 0.75),
    k('M12 19.6Q3.6 13.6 4 8.8Q4.4 5 7.8 5Q10.6 5 12 7.8Q13.4 5 16.2 5Q19.6 5 20 8.8Q20.4 13.6 12 19.6'),
  ],
  hanger: [
    w('rose', 'M12 9.4L4.4 15.4L4.6 16.8L19.4 16.8L19.6 15.4Z', 0.6),
    k('M12 8.6L12 7.4Q14.2 6.6 13.8 4.9Q13.4 3.6 12 3.6Q10.6 3.6 10.3 4.9'),
    k('M12 8.6L3.4 15.2Q2.6 16.9 4.4 16.9L19.6 16.9Q21.4 16.9 20.6 15.2Z'),
  ],
  book: [
    w('sand', 'M12 7.4Q8.6 5.4 4 6L4 17.4Q8.6 16.8 12 18.6Z', 0.75),
    w('sea', 'M12 7.4Q15.4 5.4 20 6L20 17.4Q15.4 16.8 12 18.6Z', 0.5),
    k('M12 7Q8.6 5 3.6 5.6L3.6 17.6Q8.6 17 12 19Q15.4 17 20.4 17.6L20.4 5.6Q15.4 5 12 7L12 19'),
  ],
  dumbbell: [
    w('sea', rot(R(4.8, 7.6, 2.8, 8.8, 1), -24), 0.7),
    w('sea', rot(R(16.4, 7.6, 2.8, 8.8, 1), -24), 0.7),
    k(rot('M7.6 12L16.4 12', -24)),
    k(rot(R(4.8, 7.6, 2.8, 8.8, 1), -24)),
    k(rot(R(16.4, 7.6, 2.8, 8.8, 1), -24)),
    k(rot('M2.8 10L2.8 14M21.2 10L21.2 14', -24)),
  ],
  paw: [
    w('sand', 'M12 12.6Q8 12.6 7.4 16.2Q7.2 19 9.8 18.6Q12 18 14.2 18.6Q16.8 19 16.6 16.2Q16 12.6 12 12.6Z', 0.8),
    k('M12 12.6Q8 12.6 7.4 16.2Q7.2 19 9.8 18.6Q12 18 14.2 18.6Q16.8 19 16.6 16.2Q16 12.6 12 12.6'),
    k(ring(6.2, 10.6, 1.4, 1.8)),
    k(ring(10, 6.8, 1.4, 1.9)),
    k(ring(14, 6.8, 1.4, 1.9)),
    k(ring(17.8, 10.6, 1.4, 1.8)),
  ],
  gift: [
    w('rose', R(4.8, 10.6, 14.4, 9, 0.8), 0.65),
    k(R(4.6, 10.4, 14.8, 9.4, 1)),
    k('M3.6 7.4L20.4 7.4L20.4 10.4L3.6 10.4Z'),
    k('M12 7.4L12 19.8', 1.1, 0.7),
    k('M12 7.2Q8.6 2.8 7.2 5Q6.2 6.8 12 7.2Q17.8 6.8 16.8 5Q15.4 2.8 12 7.2'),
  ],
  wrench: [
    w('sea', 'M12.6 9.8L14.4 11.6L6.6 19.4L4.8 17.6Z', 0.6),
    k('M19.6 6.4L17 9L15 7L17.6 4.4Q14.6 3.6 12.9 5.6Q11.4 7.6 12.4 9.6L4.6 17.4Q3.6 18.6 4.7 19.5Q5.6 20.4 6.6 19.4L14.4 11.6Q16.6 12.6 18.6 10.9Q20.4 9.2 19.6 6.4'),
  ],
  umbrella: [
    w('sea', 'M3.4 12Q4 5 12 5Q20 5 20.6 12Z', 0.65),
    k('M3 12.4Q3.6 4.4 12 4.4Q20.4 4.4 21 12.4Q19.4 10.8 18 12.4Q16.4 10.8 15 12.4Q13.4 10.8 12 12.4Q10.4 10.8 9 12.4Q7.6 10.8 6 12.4Q4.4 10.8 3 12.4'),
    k('M12 12.4L12 18.4Q12 20.4 10.2 20.4Q8.8 20.4 8.6 19'),
    k('M12 4.4L12 3'),
  ],
  coins: [
    w('light', O(10, 14.4, 6), 0.75),
    k(ring(10, 14.4, 5.8)),
    k(arc(10, 14.4, 3, 200, 330), 1.1, 0.55),
    k('M20.6 3.6L15.6 8.6'),
    k('M15.4 5L15.4 8.8L19.2 8.8'),
  ],
  arrows: [
    w('sea', O(12, 12.2, 7.6, 5.4), 0.4),
    k('M4 9L19 9M15.6 5.6L19.2 9L15.6 12.4'),
    k('M20 15.4L5 15.4M8.4 12L4.8 15.4L8.4 18.8'),
  ],
  card: [
    w('sea', R(3.2, 6.4, 17.6, 11.6, 1.6), 0.5),
    w('sand', 'M3 9L21 9L21 11.4L3 11.4Z', 0.8),
    k(R(2.8, 6, 18.4, 12.4, 2)),
    k('M2.8 10.2L21.2 10.2'),
    k('M5.6 14.8L9.6 14.8', 1.1, 0.7),
  ],
  cash: [
    w('sea', R(3.2, 7.4, 17.6, 9.6, 1), 0.6),
    k(R(2.8, 7, 18.4, 10.4, 1.4)),
    k(ring(12, 12.2, 2.5)),
    k('M5.6 9.8L5.8 9.8M18.2 14.6L18.4 14.6', 1.5),
  ],
  percent: [
    w('light', O(12, 12, 8, 7), 0.45),
    k('M17.6 5.4L6.4 18.6'),
    k(ring(7.4, 7.6, 2.5)),
    k(ring(16.6, 16.4, 2.5)),
  ],
  receipt: [
    w('sand', 'M6.4 4.2L17.6 4.2L17.6 19.4L6.4 19.4Z', 0.7),
    k('M6 3.8L6 20.2L8 18.8L10 20.2L12 18.8L14 20.2L16 18.8L18 20.2L18 3.8Z'),
    k('M8.8 8L15.2 8M8.8 11.2L15.2 11.2M8.8 14.4L12.6 14.4', 1.1, 0.6),
  ],
  bag: [
    w('rose', 'M5.8 9L18.2 9L19 19.4L5 19.4Z', 0.65),
    k('M5.6 8.6L4.6 19.6L19.4 19.6L18.4 8.6Z'),
    k('M9 11L9 7Q9 3.8 12 3.8Q15 3.8 15 7L15 11'),
  ],
  tag: [
    w('light', 'M4.4 13L11.6 5.2L19.4 5.2L19.4 13L12 20.4Z', 0.65),
    k('M3.8 12.6L11.4 4.6L19 4.6Q20.2 4.6 20.2 5.8L20.2 13.2L12.6 20.8Q11.6 21.6 10.8 20.8L3.8 13.8Q3.2 13.2 3.8 12.6'),
    k(ring(16.2, 8.6, 1.3)),
  ],
  bank: [
    w('sand', 'M4 9L12 4.6L20 9L20 19L4 19Z', 0.6),
    k('M3.4 9.2L12 4.2L20.6 9.2Z'),
    k('M6.4 11.6L6.4 16.8M10.2 11.6L10.2 16.8M13.8 11.6L13.8 16.8M17.6 11.6L17.6 16.8'),
    k('M3.6 19.4L20.4 19.4'),
  ],
  plug: [
    w('light', 'M6.6 8.2L17.4 8.2L17.4 12Q17 15.8 12 15.8Q7 15.8 6.6 12Z', 0.7),
    k('M9 3.6L9 8M15 3.6L15 8'),
    k('M6.4 8L17.6 8L17.6 11.6Q17.6 16 12 16Q6.4 16 6.4 11.6Z'),
    k('M12 16L12 20.6'),
  ],
}

// ── Los emblemas del equipo: el dibujo de cada agente al lado de su nombre ──

/** Rayos cortos alrededor de un centro, de `r1` a `r2`. */
function rays(cx: number, cy: number, r1: number, r2: number, count: number, turn = 0): string {
  let d = ''
  for (let i = 0; i < count; i++) {
    const a = (turn + (360 * i) / count) * RAD
    d += `M${n(cx + r1 * Math.cos(a))} ${n(cy + r1 * Math.sin(a))}L${n(cx + r2 * Math.cos(a))} ${n(cy + r2 * Math.sin(a))}`
  }
  return d
}

/** Una espiral a pluma, de dentro afuera. */
function spiral(cx: number, cy: number, r0: number, r1: number, turns: number): string {
  const steps = Math.ceil(turns * 20)
  let d = ''
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const a = (-90 + 360 * turns * t) * RAD
    const r = r0 + (r1 - r0) * t
    d += `${i ? 'L' : 'M'}${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`
  }
  return d
}

const LEAF = 'M5.2 18.8Q4.6 9.6 12.2 5.6Q17.2 3.4 19.6 4.4Q20.4 6.8 18.4 11.8Q14.8 19.2 5.2 18.8Z'
const FEATHER = 'M6.2 17.8Q5.6 10.2 11.4 6.2Q16.4 3.2 19.4 4.6Q19.6 9.6 15.2 13.6Q11 17.2 6.2 17.8Z'
const MOON = 'M15.6 4.4Q8.4 4 6 10.4Q4.4 16.6 9.6 19.6Q14.8 21.6 19 17.6Q12.6 17.8 11 12.4Q9.8 7.8 15.6 4.4Z'
const BOLT = poly([14.4, 3, 6.4, 13.2, 11.6, 13.2, 9.6, 21, 17.8, 10.4, 12.6, 10.4])
const CLOUD = 'M6.4 17.6Q3 17.6 3 14.6Q3 11.6 6.2 11.4Q6.8 7 11 7Q14.6 7 15.8 10.2Q16.6 9.8 17.6 9.8Q21 10 21 13.8Q21 17.6 17.4 17.6Z'
const HAND =
  'M8.4 20Q5.4 17 4.4 13.4Q4 11.8 5.4 11.6Q6.6 11.6 7.6 13.8L7.6 6.4Q7.6 5.2 8.8 5.2Q10 5.2 10 6.4L10 11L10 4.8Q10 3.6 11.2 3.6Q12.4 3.6 12.4 4.8L12.4 11L12.4 5.6Q12.4 4.4 13.6 4.4Q14.8 4.4 14.8 5.6L14.8 11.4L14.8 7.6Q14.8 6.4 16 6.4Q17.2 6.4 17.2 7.6L17.2 14.4Q17.2 18.4 14.4 20Z'
const SPROUT = 'M12 13Q6.4 13.6 5 8.6Q10.4 7.8 12 13ZM12 10.6Q13.4 5 19 5Q18.6 10.6 12 10.6Z'
const PETAL_AT = [0, 72, 144, 216, 288].map((a) => [12 + 3.6 * Math.cos((a - 90) * RAD), 9.4 + 3.6 * Math.sin((a - 90) * RAD)] as const)
const PETALS = PETAL_AT.map(([x, y]) => O(x, y, 2.7)).join('')
const PETAL_LINES = PETAL_AT.map(([x, y], i) => ring(x, y, 2.8, 2.8, -70 + i * 72)).join('')
/** Una moneda vista un poco de lado: su cara arriba y su canto debajo. */
const COIN_EDGE = `M4.2 10.4L4.2 13.2${arc(12, 13.2, 7.8, 180, 0, 5.4).replace(/^M/, 'L')}L19.8 10.4`
const COIN = `${COIN_EDGE}${arc(12, 10.4, 7.8, 0, -180, 5.4).replace(/^M/, 'L')}Z`

/**
 * Lo que dice cada emblema de un agente (shared/agent-glyphs.ts), dibujado: la misma mano que los objetos de un gasto,
 * unas pocas líneas sobre su aguada. Cuatro ya estaban dibujados (la cesta, el libro, el corazón, la casa). La moneda
 * es suya: la de los movimientos lleva la flecha del dinero que entra.
 */
export const AGENT_ART: Record<AgentGlyph, readonly Spec[]> = {
  lighthouse: [f('ink', ROOF), f('ink', TOWER), f('ink', GALLERY), f('ink', SHORE), f('coral', LIGHT)],
  compass: [
    w('sea', O(12, 12, 7.6), 0.55),
    k(ring(12, 12, 8.4)),
    f('rose', 'M12 5.8L13.7 12L10.3 12Z', 0.85),
    k('M10.3 12L12 18.2L13.7 12', 1.1, 0.75),
  ],
  book: GLYPHS.book,
  leaf: [w('green', LEAF, 0.5), k(LEAF), k('M5.4 18.6Q11 13 17.4 6.6', 1.1, 0.6), k('M9.2 14.6L8.8 10.8M12.4 11.6L12.6 8.2M10.8 13.2L14.4 12.8', 1, 0.5)],
  coin: [w('light', COIN, 0.75), k(ring(12, 10.4, 7.8, 5.4)), k(COIN_EDGE), k(ring(12, 10.4, 5, 3.3, -120), 1.1, 0.5), k('M6.6 15.8L6.6 17.2M9.2 16.8L9.2 18.2M12 17.2L12 18.6M14.8 16.8L14.8 18.2M17.4 15.8L17.4 17.2', 1, 0.45)],
  basket: GLYPHS.basket,
  heart: GLYPHS.heart,
  house: GLYPHS.house,
  globe: [w('sea', O(12, 12, 7.6), 0.55), k(ring(12, 12, 8.2)), k('M3.9 12L20.1 12', 1.1, 0.6), k(ring(12, 12, 3.6, 8.2), 1.1, 0.6)],
  feather: [w('sand', FEATHER, 0.75), k(FEATHER), k('M4.2 20Q10 13.6 18.6 5.4'), k('M9.6 14.4L8 10.4M12.6 11.6L12.4 7.4M15.4 8.8L16.6 6', 1.1, 0.6)],
  bird: [
    w('sea', 'M4.6 10.4Q8 8.4 11.6 12.6Q15.4 8 19.4 9.8Q15.4 11.8 12.4 15.4Q10.6 15.4 4.6 10.4Z', 0.5),
    k('M3.4 10.6Q7.4 7.2 11.6 12.2Q15.6 6.6 20.6 9.4', 1.4),
    k('M13.8 17.4Q15.4 15.6 17 17.4Q18.6 15.4 20.4 16.4', 1.1, 0.6),
  ],
  sun: [w('light', O(12, 12, 5.4), 0.8), k(ring(12, 12, 4.6)), k(rays(12, 12, 6.8, 9.4, 8, -90))],
  moon: [w('light', MOON, 0.75), k(MOON), f('ink', `${O(18.8, 7.6, 0.7)}${O(20.2, 11.4, 0.5)}`, 0.7)],
  star: [w('light', star(12, 12.4, 8.2, 3.7), 0.8), k(star(12, 12.4, 8.8, 4))],
  eye: [
    w('sea', O(12, 12, 3.8), 0.65),
    k('M2.8 12Q7.4 5.6 12 5.6Q16.6 5.6 21.2 12Q16.6 18.4 12 18.4Q7.4 18.4 2.8 12Z'),
    k(ring(12, 12, 3.6), 1.1, 0.7),
    f('ink', O(12, 12, 1.4), 0.85),
  ],
  bolt: [w('light', BOLT, 0.8), k(BOLT)],
  mountain: [
    w('sea', 'M2.6 19.4L9 8.4L12.6 13.6L15.6 9.4L21.4 19.4Z', 0.55),
    k('M2.4 19.6L9 8.2L12.8 13.8L15.6 9.2L21.6 19.6M1.8 19.8L22.2 19.8'),
    k('M6.8 11.8L8.2 12.8L9.6 11.4L10.9 12.4', 1.1, 0.6),
  ],
  flower: [w('rose', PETALS, 0.6), k(PETAL_LINES, 1.1, 0.75), w('light', O(12, 9.4, 1.9), 0.9), k('M12 13.8Q11.6 17.6 12.4 21M12.2 18Q14.6 15.8 16.8 16.8')],
  wave: [
    w('sea', 'M3 11Q6 7.6 9 11Q12 14.4 15 11Q18 7.6 21 11L21 18Q18 15 15 18Q12 21 9 18Q6 15 3 18Z', 0.5),
    k('M2.8 10.6Q6 7 9 10.6Q12 14.2 15 10.6Q18 7 21.2 10.6'),
    k('M2.8 16.4Q6 12.8 9 16.4Q12 20 15 16.4Q18 12.8 21.2 16.4', 1.1, 0.6),
  ],
  cloud: [w('sea', CLOUD, 0.5), k(CLOUD)],
  key: [w('light', O(7.6, 12, 4.2), 0.75), k(ring(7.6, 12, 3.8)), k('M11.4 12L21 12M17.4 12L17.4 15.4M20.2 12L20.2 14.6'), k(ring(7.6, 12, 1.2), 1.1, 0.6)],
  hand: [w('sand', HAND, 0.7), k(HAND)],
  sprout: [w('green', SPROUT, 0.5), k(SPROUT), k('M12 20.6L12 10.2'), k('M7.4 20.8L16.6 20.8', 1.1, 0.6)],
  spiral: [w('light', O(12, 12, 7.8), 0.55), k(spiral(12, 12, 0.8, 7.6, 2.6))],
}

// ── El sello: una mancha del color de su nombre, con sus iniciales ──

const SEAL_BLOTS = [
  'M12 3Q18.4 2.6 20.6 8.4Q22.4 14.6 17.8 19Q12.6 22.6 7 19.6Q2 16 3.2 9.6Q5 3.6 12 3Z',
  'M11.4 2.8Q17.6 3 20.4 7.6Q22.6 13.6 18.6 18.6Q13.6 22.4 7.6 20Q2.2 16.6 2.8 10.4Q4.4 3.4 11.4 2.8Z',
  'M12.6 3.2Q19 3.6 21 9.4Q21.8 15.6 17 19.6Q11.4 22.4 6.2 19Q1.8 14.6 3.6 8.6Q6.4 3 12.6 3.2Z',
]

/** El sello de un nombre sin dibujo: una o dos iniciales a pluma sobre su mancha. */
export function sealSpecs(tone: SealTone, letters: string, seed: number): Spec[] {
  const text = [...letters].filter((ch) => LETTERS[ch]).slice(0, 3).join('')
  const blot = w(tone, SEAL_BLOTS[seed % SEAL_BLOTS.length]!, 0.74)
  if (!text) return [blot]
  const height = [9.6, 8, 6.4][text.length - 1]!
  return [blot, k(T(text, 12, 12 - height / 2, height, { center: true, gap: 1.1 }), [1.5, 1.4, 1.3][text.length - 1]!, 0.88)]
}
