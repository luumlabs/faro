/*
 * Finanzas, los hechos de una moneda: lo que entró y salió cada día y cada mes, de una sola pasada por sus movimientos.
 * De aquí beben los gráficos (la marea no: esa sale del historial de saldos) y la lente (finanzas/lens.ts), así que lo
 * que enseña un gráfico y lo que lista Movimientos debajo salen de las mismas cuentas.
 *
 * Las reglas son las de siempre (shared/finance-sums.ts `classify`): nunca se mezclan monedas, lo pendiente y las
 * transferencias no son gasto ni entrada, y por categoría solo cuenta lo ordenado. Las sumas son exactas (`Exact`):
 * un mes sumado día a día y movimiento a movimiento da la misma cifra, hasta el último céntimo.
 *
 * Solo cuenta lo que ya ha pasado: un movimiento fechado después de `today` (el día de aquí) no entra en ningún día ni
 * en ningún mes, igual que en las palabras de siempre («Este mes» acaba hoy). Nada de esto se guarda: vive en memoria.
 */
import type { BankAccount, BankCategory, BankTransaction } from '../../../shared/banking.ts'
import { BANK_CATEGORIES } from '../../../shared/banking-categories.ts'
import { addMonths, classifier, Exact, firstDay, lastDay, monthOf, transactionDay, type DayKey, type MonthKey, type Movement } from '../../../shared/finance-sums.ts'
import { rowsInCurrency } from './model.ts'

export interface Tally {
  /** Todo lo que salió y cuenta: lo ordenado y lo que nadie ha ordenado. */
  out: number
  in: number
  /** La parte de `out` que nadie ha ordenado («Sin ordenar»). */
  loose: number
  /** Los movimientos que cuentan: los que salieron y los que entraron (nunca pendientes, transferencias, ceros ni rotos). */
  count: number
  /** Los que salieron: los que hacen `out`. */
  outCount: number
  /** Lo ordenado, por categoría; Σ byCategory + loose = out. Solo las categorías con algo. */
  byCategory: Partial<Record<BankCategory, number>>
}

export interface MonthTally extends Tally {
  month: MonthKey
  /** El tramo del mes del que hay datos: del primer día (o del primer movimiento guardado) al último (o a hoy). */
  from: DayKey
  to: DayKey
  /**
   * `start`: los datos empiezan pasado el día 1 (no se compara como un mes entero). `today`: el mes en curso.
   * Si el mes en curso también empieza a medias, gana `start`; `to` sigue diciendo que llega hasta hoy.
   */
  partial: 'start' | 'today' | null
}

/** Un movimiento de esta moneda con fecha hasta hoy, con lo que es para las sumas: se clasifica una sola vez. */
export interface Dated {
  row: BankTransaction
  day: DayKey
  is: Movement
}

export interface Facts {
  currency: string
  today: DayKey
  /** El primer y el último día con algún movimiento de esta moneda (hasta hoy): de lo que la pantalla puede hablar. */
  covered: { from: DayKey; to: DayKey } | null
  /** Los días con algo que cuenta, del más antiguo al más reciente. Un día que no está no tiene nada: `tallyOf` da ceros. */
  days: ReadonlyMap<DayKey, Tally>
  /** Del mes del primer movimiento guardado al de hoy, como mucho los `MAX_MONTHS` últimos, en orden. */
  months: readonly MonthTally[]
  /** Todos sus movimientos con fecha hasta hoy (también pendientes y transferencias): lo último primero y, dentro de un día, en el orden del servidor. */
  dated: readonly Dated[]
}

/** Los meses que se dibujan como mucho. */
export const MAX_MONTHS = 7

/** Dónde va cada categoría en las cuentas de un tramo (el orden de siempre, `BANK_CATEGORIES`). */
const SLOT = Object.fromEntries(BANK_CATEGORIES.map((id, i) => [id, i])) as Record<BankCategory, number>

/** Las cuentas de un tramo, exactas mientras se suman. */
class Counter {
  private spent = new Exact()
  private came = new Exact()
  private unsorted = new Exact()
  private kinds: (Exact | undefined)[] = []
  private counted = 0
  private outs = 0
  add(is: Movement) {
    if (is.kind === 'skip') return
    this.counted++
    if (is.kind === 'in') {
      this.came.add(is.amount)
      return
    }
    this.outs++
    this.spent.add(is.amount)
    if (is.category === null) {
      this.unsorted.add(is.amount)
      return
    }
    const slot = SLOT[is.category]
    ;(this.kinds[slot] ??= new Exact()).add(is.amount)
  }
  tally(): Tally {
    const byCategory: Partial<Record<BankCategory, number>> = {}
    this.kinds.forEach((sum, slot) => {
      if (sum) byCategory[BANK_CATEGORIES[slot]!] = sum.value
    })
    return { out: this.spent.value, in: this.came.value, loose: this.unsorted.value, count: this.counted, outCount: this.outs, byCategory }
  }
}

/** Las cuentas de unos movimientos ya clasificados (los de `between`, o los que elige la lente). */
export function tallyOfDated(entries: Iterable<Dated>): Tally {
  const counter = new Counter()
  for (const entry of entries) counter.add(entry.is)
  return counter.tally()
}

/** Las cuentas de cualquier lista de movimientos de una moneda, con las mismas reglas y las mismas sumas exactas. */
export function tallyRows(rows: Iterable<BankTransaction>): Tally {
  const counter = new Counter()
  const classify = classifier()
  for (const row of rows) counter.add(classify(row))
  return counter.tally()
}

/**
 * Los hechos de una moneda. `today` es el día de aquí (`dateKey(new Date())`); los días de los movimientos son los de
 * `transactionDay`, los mismos que enseña la lista. Una pasada para clasificar y otra para sumar. El servidor ya los
 * manda de lo último a lo primero: solo si no, se ordenan (sin mover los de un mismo día, como `latestFirst`).
 */
export function factsFor(rows: BankTransaction[], accounts: BankAccount[], currency: string, today: DayKey): Facts {
  const dated: Dated[] = []
  const classify = classifier()
  let inOrder = true
  // Los movimientos de un día suelen llegar seguidos y con la misma fecha: se lee una vez.
  let seen: string | null = null
  let seenDay: DayKey | null = null
  for (const row of rowsInCurrency(rows, accounts, currency)) {
    if (seen === null || row.date !== seen) seenDay = transactionDay((seen = row.date))
    const day = seenDay
    if (!day || day > today) continue
    if (inOrder && dated.length && dated[dated.length - 1]!.day < day) inOrder = false
    dated.push({ row, day, is: classify(row) })
  }
  // Array.prototype.sort es estable: dentro de un día queda el orden del servidor.
  if (!inOrder) dated.sort((a, b) => (a.day === b.day ? 0 : a.day < b.day ? 1 : -1))
  if (!dated.length) return { currency, today, covered: null, days: new Map(), months: [], dated }

  const covered = { from: dated[dated.length - 1]!.day, to: dated[0]!.day }
  const now = monthOf(today)
  const startMonth = monthOf(covered.from)
  const earliest = addMonths(now, -(MAX_MONTHS - 1))
  const firstMonth = startMonth > earliest ? startMonth : earliest
  const byMonth = new Map<MonthKey, Counter>()
  for (let m = firstMonth; m <= now; m = addMonths(m, 1)) byMonth.set(m, new Counter())
  // Ya en orden, cada día y cada mes vienen seguidos: se cuentan sin buscarlos. Lo último primero, así que los días
  // se apuntan al revés y se les da la vuelta al final.
  const byDay: [DayKey, Counter][] = []
  let dayCount: Counter | undefined
  let dayKey = ''
  let monthCount: Counter | undefined
  let monthKey = ''
  for (const entry of dated) {
    if (entry.is.kind === 'skip') continue
    if (entry.day !== dayKey) {
      dayKey = entry.day
      byDay.push([dayKey, (dayCount = new Counter())])
      // Un mes fuera de los que se dibujan no tiene cuenta: sus días sí.
      if (!monthKey || !dayKey.startsWith(monthKey)) monthCount = byMonth.get((monthKey = monthOf(dayKey)))
    }
    dayCount!.add(entry.is)
    monthCount?.add(entry.is)
  }
  const days = new Map<DayKey, Tally>()
  for (let i = byDay.length - 1; i >= 0; i--) days.set(byDay[i]![0], byDay[i]![1].tally())
  const months: MonthTally[] = [...byMonth].map(([month, counter]) => {
    const start = firstDay(month)
    const from = covered.from > start ? covered.from : start
    const end = lastDay(month)
    const to = today < end ? today : end
    return { month, from, to, partial: from > start ? 'start' : month === now ? 'today' : null, ...counter.tally() }
  })
  return { currency, today, covered, days, months, dated }
}

/** Los movimientos de los días de `from` a `to` (los dos incluidos), lo último primero. Busca por la mitad: no recorre los demás. */
export function between(facts: Facts, from: DayKey, to: DayKey): readonly Dated[] {
  if (from > to) return []
  const { dated } = facts
  // `dated` va de lo último a lo primero: el primero con día ≤ to y el primero con día < from.
  const first = (bound: (day: DayKey) => boolean) => {
    let lo = 0
    let hi = dated.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (bound(dated[mid]!.day)) hi = mid
      else lo = mid + 1
    }
    return lo
  }
  return dated.slice(
    first((day) => day <= to),
    first((day) => day < from),
  )
}

/** Las cuentas de los días de `from` a `to`, los dos incluidos. */
export function tallyOf(facts: Facts, from: DayKey, to: DayKey): Tally {
  return tallyOfDated(between(facts, from, to))
}
