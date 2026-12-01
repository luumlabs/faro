/*
 * Finanzas, los meses y los días (diseño de Finanzas §2.4, §2.6, §4.5; crítica §4.3, §4.8): una columna por mes con
 * lo que salió y una raya a la altura de lo que entró (la pleamar), y el calendario de un mes con una mancha por día.
 * Puro: números y trazados, sin DOM, sin React y sin palabras; la vista (Months.tsx, Days.tsx) pone el arte y las
 * frases.
 *
 * Lo que suman es lo de finanzas/facts.ts: las mismas cuentas que las líneas de «En qué se fue» y que la lista de
 * Movimientos. Con una categoría elegida (o «Otros», o «Sin ordenar»), lo que se elige es exactamente lo que elige la
 * lente (finanzas/lens.ts): una columna y un día suman lo mismo que la lista con esa lente.
 */
import type { BankCategory } from '../../../shared/banking.ts'
import { BANK_CATEGORIES } from '../../../shared/banking-categories.ts'
import { daysIn, Exact, firstDay, lastDay, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import { barPath, sectorPath } from '../components/chat/visual/geometry.ts'
import { between, type Facts, type MonthTally, type Tally } from './facts.ts'
import type { Focus } from './lens.ts'

// ── Lo que mira la lente ─────────────────────────────────────────────────────────────────────────────────

/** Lo que toma una categoría elegida: ella, lo doblado en «Otros», o lo que nadie ordenó. */
export type Taken = ReadonlySet<BankCategory | 'loose'>

/** Lo que toma la categoría de la lente; `folded` es lo que «Otros» lleva dentro (lens.ts `insideOther`). */
export function takenBy(focus: Focus | null, folded: readonly BankCategory[]): Taken | null {
  if (!focus) return null
  if (focus === 'loose') return new Set(['loose'])
  if (focus === 'other') return new Set(folded)
  return new Set([focus])
}

/** Lo que unas cuentas tienen de lo elegido: sus categorías, y «Sin ordenar» si entra. Exacto. */
export function takenOf(tally: Pick<Tally, 'byCategory' | 'loose'>, taken: Taken): number {
  const sum = new Exact()
  for (const key of taken) sum.add(key === 'loose' ? tally.loose : (tally.byCategory[key] ?? 0))
  return sum.value
}

// ── Los meses ────────────────────────────────────────────────────────────────────────────────────────────

export interface MonthColumn extends Pick<MonthTally, 'month' | 'from' | 'to' | 'partial' | 'out' | 'in' | 'loose'> {
  /** Lo que salió y está ordenado: out − loose. */
  sorted: number
  /** Con algo elegido, su parte de este mes; sin nada, 0. */
  chosen: number
  /** Con algo elegido: dónde está su parte en la columna de siempre (dinero desde la base). Baja de ahí a la base. */
  restAt: number
}

export interface MonthsModel {
  columns: MonthColumn[]
  /** Las categorías ordenadas como se apilan en todos los meses: la que más suma en todos, primero. */
  order: BankCategory[]
  /** El techo de y: el mayor gasto × 1,12 (lo que entró, si no salió nada). */
  top: number
  /** Por columna: lo que entró pasa del techo (su raya se dibuja arriba, con su ángulo). */
  clamped: boolean[]
  /** Hay algo elegido: su parte va a la base de cada columna. `loose`: lo elegido es «Sin ordenar». */
  focused: false | 'sorted' | 'loose'
}

/** El aire sobre la columna más alta. */
const HEADROOM = 1.12
const SLOT = Object.fromEntries(BANK_CATEGORIES.map((id, i) => [id, i])) as Record<BankCategory, number>

/**
 * Los meses de una moneda (los de `facts.months`, como mucho 7). `focus` es la categoría de la lente y `folded` lo
 * que «Otros» lleva dentro (lens.ts `insideOther`): las mismas categorías en todos los meses.
 */
export function monthsModel(facts: Facts, focus: Focus | null, folded: readonly BankCategory[]): MonthsModel {
  const taken = takenBy(focus, folded)
  const totals = new Map<BankCategory, Exact>()
  for (const m of facts.months) {
    for (const [id, amount] of Object.entries(m.byCategory) as [BankCategory, number][]) {
      let sum = totals.get(id)
      if (!sum) totals.set(id, (sum = new Exact()))
      sum.add(amount)
    }
  }
  const order = [...totals].sort((a, b) => b[1].value - a[1].value || SLOT[a[0]] - SLOT[b[0]]).map(([id]) => id)
  const columns = facts.months.map((m): MonthColumn => {
    const sorted = new Exact()
    for (const id of order) sorted.add(m.byCategory[id] ?? 0)
    const chosen = taken ? takenOf(m, taken) : 0
    let restAt = 0
    if (taken) {
      if (taken.size === 1 && taken.has('loose')) restAt = sorted.value
      else {
        const below = new Exact()
        for (const id of order) {
          if (taken.has(id)) break
          below.add(m.byCategory[id] ?? 0)
        }
        restAt = below.value
      }
    }
    return { month: m.month, from: m.from, to: m.to, partial: m.partial, out: m.out, in: m.in, loose: m.loose, sorted: sorted.value, chosen, restAt }
  })
  const most = Math.max(0, ...columns.map((c) => c.out))
  const came = Math.max(0, ...columns.map((c) => c.in))
  const top = (most > 0 ? most : came > 0 ? came : 1) * HEADROOM
  const focused = !taken ? false : taken.size === 1 && taken.has('loose') ? 'loose' : 'sorted'
  return { columns, order, top, clamped: columns.map((c) => c.in > top), focused }
}

/** Lo que suman las columnas de `a` a `b` (las dos incluidas): salió, entró y lo elegido. Exacto. */
export function monthsSum(m: MonthsModel, a: number, b: number): { out: number; in: number; chosen: number } {
  const out = new Exact()
  const came = new Exact()
  const chosen = new Exact()
  for (let i = Math.max(0, Math.min(a, b)); i <= Math.min(m.columns.length - 1, Math.max(a, b)); i++) {
    const c = m.columns[i]!
    out.add(c.out)
    came.add(c.in)
    chosen.add(c.chosen)
  }
  return { out: out.value, in: came.value, chosen: chosen.value }
}

/**
 * La media de lo elegido en los meses enteros anteriores a la columna `i` («La media de los meses anteriores»): solo
 * meses completos (ni el que empieza a medias ni el de hoy). null si no hay ninguno.
 */
export function meanBefore(m: MonthsModel, i: number): number | null {
  const whole = m.columns.slice(0, Math.max(0, i)).filter((c) => c.partial === null)
  if (!whole.length) return null
  const sum = new Exact()
  for (const c of whole) sum.add(c.chosen)
  return Math.round((sum.value / whole.length) * 100) / 100
}

export interface Frame {
  W: number
  H: number
  plot: { l: number; t: number; r: number; b: number }
}

export interface MonthShape {
  /** El centro de la banda, el borde izquierdo de la columna y su ancho. */
  cx: number
  x0: number
  w: number
  /** El alto del total (su filo exacto). */
  yOut: number
  /** Lo elegido, en tinta maciza desde la base (con algo elegido). */
  ink: string
  /** Lo que sube desde ahí sin ser lo elegido: lo ordenado en aguada de tinta (en reposo) o en arena (con algo elegido). */
  wash: string
  /** «Sin ordenar», en aguada de mar, encima. */
  sea: string
  /** El filo exacto de tinta a la altura del total. */
  edge: string
  /**
   * La pleamar: una raya de 1,5 px, 8 px más ancha que la columna, a la altura de lo que entró (su centro); null si no
   * entró nada. Es un rectángulo y no una línea: así su pincelada (un degradado) tiene caja y se pinta.
   */
  tide: { x: number; y: number; w: number } | null
  /** Si lo que entró pasa del techo, el ángulo de tinta sobre la raya. */
  angle: string
  /** De dónde baja lo elegido: cuántos píxeles sube en reposo. */
  rise: number
  /** La línea de base de la cifra de encima. */
  figY: number
}

const r1 = (v: number) => Math.round(v * 10) / 10
/** Trazados rectos, a mano: una raya de x0 a x1 a la altura y, y un ángulo hacia arriba sobre (x, y). */
const across = (x0: number, x1: number, y: number) => ['M', r1(x0), ' ', r1(y), 'H', r1(x1)].join('')
const peak = (x: number, y: number) => ['M', r1(x - 3), ' ', r1(y + 3), 'L', r1(x), ' ', r1(y), 'L', r1(x + 3), ' ', r1(y + 3)].join('')

/** Las columnas en píxeles: bandas iguales con relleno de .5 (columnas esbeltas, como mucho 32 px). */
export function monthsDrawing(m: MonthsModel, frame: Frame): { step: number; base: number; shapes: MonthShape[] } {
  const { W, H, plot } = frame
  const x0 = plot.l
  const x1 = W - plot.r
  const y0 = plot.t
  const base = H - plot.b
  const n = Math.max(1, m.columns.length)
  const step = (x1 - x0) / n
  const w = r1(Math.max(6, Math.min(32, step * 0.5)))
  const y = (v: number) => r1(base - (Math.max(0, v) / m.top) * (base - y0))
  const bar = (x: number, from: number, to: number) => (to > from ? barPath(x, y(to), w, y(from) - y(to), 'up', 2) : '')
  const shapes = m.columns.map((c, i): MonthShape => {
    const cx = r1(x0 + step * (i + 0.5))
    const left = r1(cx - w / 2)
    const looseFocus = m.focused === 'loose'
    const inkTo = m.focused ? c.chosen : 0
    // Lo que no es lo elegido: lo ordenado (o, si lo elegido es «Sin ordenar», todo lo demás) y, encima, lo suelto.
    const washTo = looseFocus ? c.out : c.sorted
    const seaFrom = looseFocus ? c.out : Math.max(inkTo, c.sorted)
    const yOut = y(c.out)
    const yIn = c.in > 0 ? (m.clamped[i] ? y0 : y(c.in)) : null
    let figY = yOut - 5
    if (yIn !== null && yIn >= figY - 11 && yIn <= yOut + 2) figY = yIn - 5
    return {
      cx,
      x0: left,
      w,
      yOut,
      ink: inkTo > 0 ? bar(left, 0, inkTo) : '',
      wash: bar(left, inkTo, Math.max(inkTo, washTo)),
      sea: c.out > seaFrom ? bar(left, seaFrom, c.out) : '',
      edge: c.out > 0 ? across(left, left + w, yOut) : '',
      tide: yIn !== null ? { x: r1(cx - w / 2 - 4), y: yIn, w: r1(w + 8) } : null,
      angle: m.clamped[i] ? peak(cx, y0 - 5) : '',
      rise: m.focused ? r1(base - y(c.restAt)) : 0,
      figY: r1(Math.max(y0 - 4, figY)),
    }
  })
  return { step, base, shapes }
}

// ── Los días ─────────────────────────────────────────────────────────────────────────────────────────────

export interface CalendarDay {
  day: DayKey
  /** El número del día (1…31). */
  n: number
  /** Lo que salió ese día (con algo elegido, solo lo elegido). */
  out: number
  /** Los movimientos que hacen `out`. */
  count: number
  /** past: ya pasó; today: hoy; future: aún no ha llegado (no se elige); uncovered: antes de lo guardado. */
  state: 'past' | 'today' | 'future' | 'uncovered'
}

export interface CalendarModel {
  month: MonthKey
  /** Celdas vacías antes del día 1. */
  lead: number
  /** Las filas (semanas) que ocupa. */
  rows: number
  days: CalendarDay[]
  /** El mayor gasto de un día: la mancha más grande. */
  max: number
  /** Lo que salió en el mes y en cuántos días. */
  total: number
  spentDays: number
  /** 1: la semana empieza el lunes; 7: el domingo. */
  weekStart: 1 | 7
}

/**
 * El calendario de un mes: lo que salió cada día (con algo elegido, solo eso: lo que lista la lente), de los
 * movimientos de `facts`, con las mismas reglas y sumas exactas. `today` es el día de aquí.
 */
export function calendarModel(facts: Facts, month: MonthKey, start: 1 | 7, today: DayKey, taken: Taken | null = null): CalendarModel {
  const first = firstDay(month)
  const length = daysIn(month)
  const sums = new Map<DayKey, { out: Exact; count: number }>()
  for (const entry of between(facts, first, lastDay(month))) {
    const is = entry.is
    if (is.kind !== 'out') continue
    if (taken && !taken.has(is.category ?? 'loose')) continue
    let s = sums.get(entry.day)
    if (!s) sums.set(entry.day, (s = { out: new Exact(), count: 0 }))
    s.out.add(is.amount)
    s.count++
  }
  const from = facts.covered?.from
  const days: CalendarDay[] = []
  const total = new Exact()
  let spentDays = 0
  let max = 0
  for (let n = 1; n <= length; n++) {
    const day = `${month}-${String(n).padStart(2, '0')}`
    const s = sums.get(day)
    const out = s?.out.value ?? 0
    const state: CalendarDay['state'] = day > today ? 'future' : !from || day < from ? 'uncovered' : day === today ? 'today' : 'past'
    days.push({ day, n, out, count: s?.count ?? 0, state })
    if (out > 0) {
      total.add(out)
      spentDays++
      if (out > max) max = out
    }
  }
  // getUTCDay: 0 domingo … 6 sábado.
  const dow = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 1, 1)).getUTCDay()
  const lead = start === 1 ? (dow + 6) % 7 : dow
  return { month, lead, rows: Math.ceil((lead + length) / 7), days, max, total: total.value, spentDays, weekStart: start }
}

/** Donde la semana empieza el domingo cuando el sistema no lo dice (diseño de Finanzas §2.6). */
const SUNDAY_FIRST = new Set(['US', 'CA', 'BR', 'JP', 'IL', 'PH', 'MX', 'SA'])

/** El primer día de la semana de una región: el lunes o el domingo, como lo dice Intl, o por su región. */
export function weekStart(locale: string): 1 | 7 {
  try {
    const at = new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => { firstDay?: number }; weekInfo?: { firstDay?: number } }
    const info = typeof at.getWeekInfo === 'function' ? at.getWeekInfo() : at.weekInfo
    if (info?.firstDay === 1) return 1
    if (info?.firstDay === 7) return 7
    const region = at.region ?? at.maximize().region
    if (region) return SUNDAY_FIRST.has(region) ? 7 : 1
  } catch {
    // Un locale que Intl no entiende: por lo que diga su región, si la lleva.
  }
  const region = locale.split(/[-_]/)[1]?.toUpperCase()
  return region && SUNDAY_FIRST.has(region) ? 7 : 1
}

/** El radio de la mancha de un día, por área (r ∝ √gasto): 0 si no salió nada; de 3 a `most` (18) si salió algo. */
export function blotRadius(out: number, max: number, most = 18): number {
  if (!(out > 0) || !(max > 0)) return 0
  return Math.round(Math.max(3, Math.min(most, most * Math.sqrt(out / max))) * 10) / 10
}

/** La mancha de un día: un círculo escrito con curvas (paint-data.ts no lee arcos), para pintarlo a mano. */
export function blotPath(cx: number, cy: number, r: number): string {
  return r > 0 ? sectorPath(cx, cy, 0, r, 0, Math.PI * 2) : ''
}

/** Las mayores de un día (lo suelto incluido), para la lectura de la Mac: como mucho `n`, la mayor primero. */
export function topOfDay(tally: Tally | undefined, n = 3): { id: BankCategory | 'loose'; amount: number }[] {
  if (!tally) return []
  const parts: { id: BankCategory | 'loose'; amount: number }[] = (Object.entries(tally.byCategory) as [BankCategory, number][]).map(([id, amount]) => ({ id, amount }))
  if (tally.loose > 0) parts.push({ id: 'loose', amount: tally.loose })
  return parts.filter((p) => p.amount > 0).sort((a, b) => b.amount - a.amount).slice(0, n)
}
