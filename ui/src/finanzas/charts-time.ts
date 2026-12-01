/*
 * Finanzas, el tiempo dibujado (diseño de Finanzas §2.2, §2.3, §4.5): la marea (su neto, día a día, del historial de
 * saldos) y el pulso (lo gastado este mes, acumulado, frente al anterior). Puro: números y trazados, sin DOM, sin
 * React y sin palabras; la vista (Tide.tsx, Pulse.tsx) pone el arte y las frases.
 *
 * Nunca se inventa un dato: la marea solo tiene días leídos (un hueco de más de 3 días corta la línea) y el pulso
 * empieza donde empiezan los movimientos guardados. Lo que suma el pulso es lo de finanzas/facts.ts: las mismas
 * cuentas que la lista de debajo.
 */
import { addMonths, daysBetween, daysIn, Exact, monthOf, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import { areaPath, linePath, type Pt } from '../components/chat/visual/geometry.ts'
import type { Facts } from './facts.ts'

// ── La marea ─────────────────────────────────────────────────────────────────────────────────────────────

export interface TidePoint {
  day: DayKey
  /** Días desde el primer punto. */
  t: number
  value: number
}

export interface TideModel {
  /** Solo días leídos, del más antiguo al más reciente. */
  points: TidePoint[]
  /** Tramos de índices que une una línea: un hueco de más de 3 días la corta. */
  runs: [first: number, last: number][]
  /** El dominio de y, con un 18 % de aire arriba y abajo. */
  lo: number
  hi: number
  /** Índices de los extremos (el primero que llega a cada uno). */
  max: number
  min: number
  /** El neto pasa de un lado a otro del cero: se dibuja su pelo. */
  crossesZero: boolean
}

/** Dos días leídos se unen si entre ellos hay como mucho esto. */
export const TIDE_GAP = 3
/** El aire de y, arriba y abajo. */
const AIR = 0.18

/** El dominio de y de unos valores: su mínimo y su máximo con aire (un valor solo, o todos iguales, con un poco). */
export function airy(values: readonly number[]): { lo: number; hi: number } {
  let lo = Infinity
  let hi = -Infinity
  for (const v of values) {
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  if (!Number.isFinite(lo)) return { lo: 0, hi: 1 }
  const range = hi - lo
  const air = range > 0 ? range * AIR : Math.max(1, Math.abs(hi) * 0.05)
  return { lo: lo - air, hi: hi + air }
}

/**
 * La marea de una moneda: un punto por día leído (el último que llegó, si un día viene dos veces). null con menos de
 * 3 días leídos: entonces queda la aguada de la cabecera, sin línea.
 */
export function tideModel(history: readonly { date: string; totals: Record<string, number> }[], currency: string): TideModel | null {
  const byDay = new Map<DayKey, number>()
  for (const point of history) {
    const value = point.totals?.[currency]
    const day = typeof point.date === 'string' ? point.date.slice(0, 10) : ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof value !== 'number' || !Number.isFinite(value)) continue
    byDay.set(day, value)
  }
  const days = [...byDay.keys()].sort()
  if (days.length < 3) return null
  const first = days[0]!
  const points = days.map((day) => ({ day, t: daysBetween(first, day), value: byDay.get(day)! }))
  const runs: [number, number][] = []
  let start = 0
  for (let i = 1; i <= points.length; i++) {
    if (i === points.length || points[i]!.t - points[i - 1]!.t > TIDE_GAP) {
      runs.push([start, i - 1])
      start = i
    }
  }
  let max = 0
  let min = 0
  points.forEach((p, i) => {
    if (p.value > points[max]!.value) max = i
    if (p.value < points[min]!.value) min = i
  })
  const { lo, hi } = airy(points.map((p) => p.value))
  return { points, runs, lo, hi, max, min, crossesZero: points[min]!.value < 0 && points[max]!.value > 0 }
}

/** Lo que cambió el neto entre dos días leídos (en orden o al revés), al céntimo. */
export function tideChange(m: TideModel, a: number, b: number): { from: DayKey; to: DayKey; change: number; days: number } {
  const i = Math.max(0, Math.min(a, b))
  const j = Math.min(m.points.length - 1, Math.max(a, b))
  const from = m.points[i]!
  const to = m.points[j]!
  return { from: from.day, to: to.day, change: Math.round((to.value - from.value) * 100) / 100, days: daysBetween(from.day, to.day) }
}

/** La ventana de índices que se ve, como días (t), con un 4 % de aire si es un tramo; entera, sin aire. */
export function tideDomain(m: TideModel, window?: { from: number; to: number }): { t0: number; t1: number } {
  const last = m.points.length - 1
  if (!window || (window.from <= 0 && window.to >= last)) return { t0: 0, t1: Math.max(1, m.points[last]!.t) }
  const a = m.points[Math.max(0, Math.min(last, Math.round(window.from)))]!.t
  const b = m.points[Math.max(0, Math.min(last, Math.round(window.to)))]!.t
  const pad = Math.max(0.5, (b - a) * 0.04)
  return { t0: a - pad, t1: Math.max(a - pad + 1, b + pad) }
}

export interface Frame {
  W: number
  H: number
  plot: { l: number; t: number; r: number; b: number }
}

export interface TideDrawing {
  /** x de cada punto en píxeles (los de fuera de la ventana caen fuera del área). */
  xs: number[]
  /** y de cada punto. */
  ys: number[]
  /** Lo que se ve: el primer y el último índice dentro de la ventana. */
  first: number
  last: number
  /** La línea de cada tramo visible y su área hasta el fondo (para la aguada). */
  lines: string[]
  areas: string[]
  /** El fondo del área de datos (donde se posa la aguada). */
  base: number
  /** y del cero, si se ve. */
  zero: number | null
  /** Píxeles de un día. */
  perDay: number
  /**
   * Los huecos que se ven (más de 3 días sin leer entre dos tramos): del último día leído antes al primero después.
   * Ahí no se dibuja nada; la vista marca sus dos orillas, para que se lea como lo que es.
   */
  holes: { x0: number; y0: number; x1: number; y1: number }[]
}

const r1 = (v: number) => Math.round(v * 10) / 10

/**
 * La marea en píxeles para un ancho y una ventana de días (`t0`…`t1`): con la ventana acercada, y se ajusta a lo que
 * se ve (con su aire), así un tramo de dos semanas no queda plano.
 */
export function tideDrawing(m: TideModel, frame: Frame, domain: { t0: number; t1: number }): TideDrawing {
  const { W, H, plot } = frame
  const x0 = plot.l
  const x1 = W - plot.r
  const y0 = plot.t
  const y1 = H - plot.b
  const span = Math.max(1e-6, domain.t1 - domain.t0)
  const perDay = (x1 - x0) / span
  const x = (t: number) => x0 + (t - domain.t0) * perDay
  // Lo que se ve, y un punto más a cada lado (la línea sale del área y la recorta el clip).
  let first = m.points.findIndex((p) => p.t >= domain.t0 - 1e-9)
  if (first < 0) first = m.points.length - 1
  let last = m.points.length - 1
  for (let i = m.points.length - 1; i >= 0; i--) {
    if (m.points[i]!.t <= domain.t1 + 1e-9) {
      last = i
      break
    }
  }
  const whole = first === 0 && last === m.points.length - 1
  const seen = m.points.slice(first, last + 1).map((p) => p.value)
  const { lo, hi } = whole ? m : airy(seen)
  // El pelo del cero, solo si lo que se ve pasa de un lado a otro (no porque el aire baje de cero).
  const crosses = whole ? m.crossesZero : Math.min(...seen) < 0 && Math.max(...seen) > 0
  const y = (v: number) => (hi === lo ? (y0 + y1) / 2 : y1 - ((v - lo) / (hi - lo)) * (y1 - y0))
  const xs = m.points.map((p) => r1(x(p.t)))
  const ys = m.points.map((p) => r1(y(p.value)))
  const from = Math.max(0, first - 1)
  const to = Math.min(m.points.length - 1, last + 1)
  const lines: string[] = []
  const areas: string[] = []
  const base = y1
  for (const [a, b] of m.runs) {
    const s = Math.max(a, from)
    const e = Math.min(b, to)
    if (e < s) continue
    const pts: Pt[] = []
    for (let i = s; i <= e; i++) pts.push([xs[i]!, ys[i]!])
    if (pts.length === 1) {
      // Un día suelto entre dos huecos: una raya corta, para que se vea.
      const [px, py] = pts[0]!
      pts.splice(0, 1, [px - 1.5, py], [px + 1.5, py])
    }
    lines.push(linePath(pts, 'smooth'))
    areas.push(areaPath(pts, base, 'smooth'))
  }
  const holes: TideDrawing['holes'] = []
  for (let k = 1; k < m.runs.length; k++) {
    const before = m.runs[k - 1]![1]
    const after = m.runs[k]![0]
    if (before >= from && after <= to) holes.push({ x0: xs[before]!, y0: ys[before]!, x1: xs[after]!, y1: ys[after]! })
  }
  const zero = crosses ? r1(y(0)) : null
  return { xs, ys, first, last, lines, areas, base, zero, perDay, holes }
}

// ── El pulso ─────────────────────────────────────────────────────────────────────────────────────────────

export interface PulseModel {
  month: MonthKey
  previous: MonthKey
  /** Días en el eje: el mayor de los dos meses. */
  length: number
  /** El día de hoy (1…31). */
  today: number
  /** Lo gastado acumulado este mes, día a día hasta hoy (índice 0 = día 1); null antes de lo guardado. */
  now: (number | null)[]
  /** El mes anterior entero, acumulado; null antes de lo guardado. null del todo si no se guarda nada de él. */
  before: (number | null)[] | null
  /** Tramos de índices de día donde este mes va por encima del anterior. */
  above: [from: number, to: number][]
  /** El techo de y (lo más alto de las dos curvas). */
  top: number
}

/** El gasto acumulado de un mes, del día 1 a `upTo` (índice 0 = día 1), desde lo guardado; null antes. */
/**
 * The day the pulse's point i stands for: a day of this month, or, past this month's last day, the same day of the
 * month before (its 31st against a 30-day month), never one that does not exist: WebKit refuses to write «2026-11-31».
 */
export function pulseDay(month: MonthKey, i: number): DayKey {
  const n = i + 1
  if (n <= daysIn(month)) return `${month}-${String(n).padStart(2, '0')}`
  const before = addMonths(month, -1)
  return `${before}-${String(Math.min(n, daysIn(before))).padStart(2, '0')}`
}

function cumulative(facts: Facts, month: MonthKey, upTo: number): (number | null)[] {
  const covered = facts.covered
  const out: (number | null)[] = []
  const sum = new Exact()
  for (let d = 1; d <= upTo; d++) {
    const day = `${month}-${String(d).padStart(2, '0')}`
    if (!covered || day < covered.from) {
      out.push(null)
      continue
    }
    sum.add(facts.days.get(day)?.out ?? 0)
    out.push(sum.value)
  }
  return out
}

/**
 * El pulso de este mes, con las cuentas de `facts` (las de la lista). null si este mes no tiene gasto y del anterior
 * no se guarda nada: no hay nada que dibujar.
 */
export function pulseModel(facts: Facts, today: DayKey): PulseModel | null {
  const month = monthOf(today)
  const previous = addMonths(month, -1)
  const day = Number(today.slice(8, 10))
  const now = cumulative(facts, month, day)
  const lastBefore = `${previous}-${String(daysIn(previous)).padStart(2, '0')}`
  const before = facts.covered && facts.covered.from <= lastBefore ? cumulative(facts, previous, daysIn(previous)) : null
  const spent = now.some((v) => v !== null && v > 0)
  if (!spent && !before) return null
  const above: [number, number][] = []
  let open = -1
  for (let i = 0; i <= now.length; i++) {
    const a = now[i]
    const b = before?.[i]
    const over = i < now.length && a !== null && a !== undefined && b !== null && b !== undefined && a > b
    if (over && open < 0) open = i
    if (!over && open >= 0) {
      above.push([open, i - 1])
      open = -1
    }
  }
  const top = Math.max(0, ...now.map((v) => v ?? 0), ...(before ?? []).map((v) => v ?? 0))
  return { month, previous, length: Math.max(daysIn(month), daysIn(previous)), today: day, now, before, above, top }
}

export interface PulseDrawing {
  /** x de cada día (índice 0 = día 1). */
  xs: number[]
  y: (v: number) => number
  now: string
  before: string
  /** El hueco entre las dos líneas donde este mes va por encima (cada uno, cerrado). */
  gaps: string[]
  base: number
}

/** El pulso en píxeles: y desde 0 (es acumulado: el cero es honesto) hasta lo más alto con un 8 % de aire. */
export function pulseDrawing(m: PulseModel, frame: Frame): PulseDrawing {
  const { W, H, plot } = frame
  const x0 = plot.l
  const x1 = W - plot.r
  const y0 = plot.t
  const y1 = H - plot.b
  const step = (x1 - x0) / Math.max(1, m.length - 1)
  const xs = Array.from({ length: m.length }, (_, i) => r1(x0 + i * step))
  const top = m.top > 0 ? m.top * 1.08 : 1
  const y = (v: number) => r1(y1 - (v / top) * (y1 - y0))
  const pts = (values: readonly (number | null)[]): Pt[] => values.flatMap((v, i) => (v === null ? [] : [[xs[i]!, y(v)] as Pt]))
  const nowPts = pts(m.now)
  const beforePts = m.before ? pts(m.before) : []
  const gaps: string[] = []
  for (const [a, b] of m.above) {
    const top: Pt[] = []
    const bottom: Pt[] = []
    // Donde se cruzan, a cada lado: el hueco empieza y acaba en nada.
    const cross = (i: number, j: number): Pt | null => {
      const na = m.now[i]
      const nb = m.now[j]
      const ba = m.before?.[i]
      const bb = m.before?.[j]
      if (na == null || nb == null || ba == null || bb == null) return null
      const da = na - ba
      const db = nb - bb
      if (da === db) return null
      const k = da / (da - db)
      return [r1(xs[i]! + (xs[j]! - xs[i]!) * k), y(na + (nb - na) * k)]
    }
    const left = a > 0 ? cross(a - 1, a) : null
    const right = cross(b, b + 1)
    if (left) {
      top.push(left)
      bottom.push(left)
    }
    for (let i = a; i <= b; i++) {
      top.push([xs[i]!, y(m.now[i]!)])
      bottom.push([xs[i]!, y(m.before![i]!)])
    }
    if (right) {
      top.push(right)
      bottom.push(right)
    }
    if (top.length >= 2) gaps.push(areaPath(top, bottom, 'smooth'))
  }
  return { xs, y, now: linePath(nowPts, 'smooth'), before: linePath(beforePts, 'smooth'), gaps, base: y1 }
}
