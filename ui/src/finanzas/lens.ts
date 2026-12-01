/*
 * Finanzas, la lente: una moneda, un tiempo y, si ella la elige, una categoría. Todo lo que toca en la página cambia la
 * lente, y la página entera responde: las líneas, los meses, los días y los movimientos (diseño de Finanzas §4.4).
 *
 * Lo que garantiza: con una categoría (o «Otros», o «Sin ordenar») la lista son **exactamente** los movimientos que
 * suman esa cifra en el gráfico y en su línea; con solo tiempo, todos los movimientos de esos días en esa moneda. Las
 * cuentas son las de finanzas/facts.ts, así que la suma de la lista y la del gráfico son la misma cifra
 * (ui/test/finanzas-lens.test.ts lo prueba con datos inventados).
 *
 * La lente vive en memoria (`useReducer`) y se pierde al salir: nunca se guarda en el dispositivo.
 */
import type { BankCategory, BankTransaction } from '../../../shared/banking.ts'
import { addDays, addMonths, firstDay, isDayKey, isMonthKey, lastDay, monthOf, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import { largestFirst, type CategoryTotal } from '../views/finance-data.ts'
import { between, tallyOf, tallyOfDated, type Dated, type Facts, type Tally } from './facts.ts'
import { foldLines, latestFirst, type SpendPeriod } from './model.ts'

export type Span =
  /** Un mes (`from === to`) o un tramo de meses. */
  | { kind: 'month'; from: MonthKey; to: MonthKey }
  /** Un día (`from === to`) o un tramo de días. */
  | { kind: 'days'; from: DayKey; to: DayKey }
/** Una categoría; `other` es «Otros» (lo que se doblaba en esa línea cuando ella la tocó); `loose`, lo que nadie ha ordenado. */
export type Focus = BankCategory | 'loose' | 'other'

export interface Lens {
  currency: string
  /** null: nada elegido. Las líneas enseñan este mes y la lista no se filtra. */
  span: Span | null
  focus: Focus | null
  /**
   * Solo con «Otros»: lo que llevaba dentro su línea cuando ella la tocó (y la categoría `other`, que siempre va ahí).
   * Se queda así aunque cambie el tiempo: un día suelto no dobla nada, y un mes dobla otras; así cada mes, cada día,
   * su línea y la lista hablan de las mismas categorías.
   */
  folded?: readonly BankCategory[]
}

export type LensAction =
  /** Otra moneda: conserva el tiempo y la categoría. */
  | { type: 'currency'; currency: string }
  /** Un tiempo; el mismo otra vez lo suelta. Un tramo dibujado al revés se endereza. */
  | { type: 'span'; span: Span }
  /** Una categoría; la misma otra vez la suelta. «Otros» lleva lo que su línea tiene dentro. */
  | { type: 'focus'; focus: Exclude<Focus, 'other'> }
  | { type: 'focus'; focus: 'other'; folded: readonly BankCategory[] }
  /** Quita solo una faceta (su aspa). */
  | { type: 'clear'; facet: 'span' | 'focus' }
  /** La moneda de la lente ya no está en los datos: de vuelta a lo de siempre, en otra. */
  | { type: 'reset'; currency: string }

/** La lente de siempre: nada elegido. */
export const plainLens = (currency: string): Lens => ({ currency, span: null, focus: null })

export const isFiltering = (lens: Lens) => lens.span !== null || lens.focus !== null

/** El tramo con sus extremos en orden, o null si no nombra días o meses que existan. */
function straight(span: Span): Span | null {
  const valid = span.kind === 'month' ? isMonthKey(span.from) && isMonthKey(span.to) : isDayKey(span.from) && isDayKey(span.to)
  if (!valid) return null
  return span.from <= span.to ? span : { ...span, from: span.to, to: span.from }
}

const sameSpan = (a: Span | null, b: Span | null) => a === b || (!!a && !!b && a.kind === b.kind && a.from === b.from && a.to === b.to)

/** La lente con otra categoría (o ninguna): lo de «Otros» se va con ella. */
function focusOn(lens: Lens, focus: Focus | null, folded?: readonly BankCategory[]): Lens {
  const { folded: _gone, ...rest } = lens
  return folded ? { ...rest, focus, folded } : { ...rest, focus }
}

/** Devuelve la misma lente cuando nada cambia (React no vuelve a pintar). */
export function lensReducer(lens: Lens, action: LensAction): Lens {
  switch (action.type) {
    case 'currency':
      return action.currency === lens.currency ? lens : { ...lens, currency: action.currency }
    case 'span': {
      const span = straight(action.span)
      if (!span) return lens
      return { ...lens, span: sameSpan(lens.span, span) ? null : span }
    }
    case 'focus':
      if (lens.focus === action.focus) return focusOn(lens, null)
      // «Otros» lleva siempre la categoría `other`, aunque en ese tiempo no tuviera gasto.
      return action.focus === 'other' ? focusOn(lens, action.focus, [...new Set<BankCategory>([...action.folded, action.focus])]) : focusOn(lens, action.focus)
    case 'clear':
      if (lens[action.facet] === null) return lens
      return action.facet === 'span' ? { ...lens, span: null } : focusOn(lens, null)
    case 'reset':
      return lens.currency === action.currency && !isFiltering(lens) ? lens : plainLens(action.currency)
  }
}

/**
 * Los días que abarca un tiempo, hasta hoy como mucho; `null` (o una categoría sin tiempo) es este mes hasta hoy.
 * Un tiempo que aún no ha llegado da un tramo vacío (`from > to`).
 */
export function spanDays(span: Span | null, today: DayKey): { from: DayKey; to: DayKey } {
  if (!span) return { from: firstDay(monthOf(today)), to: today }
  const from = span.kind === 'month' ? firstDay(span.from) : span.from
  const end = span.kind === 'month' ? lastDay(span.to) : span.to
  return { from, to: end < today ? end : today }
}

/** Las tres palabras de hoy («Este mes · El anterior · 90 días») dichas como lente: los mismos días que `periodBounds`. */
export function periodSpan(period: SpendPeriod, today: DayKey): Span | null {
  if (period === 'month') return null
  if (period === 'previous') {
    const month = addMonths(monthOf(today), -1)
    return { kind: 'month', from: month, to: month }
  }
  return { kind: 'days', from: addDays(today, -89), to: today }
}

/** Lo que «Otros» doblaría en ese tiempo: la regla de las líneas (`foldLines`) sobre las mismas cuentas. */
export function foldedIn(facts: Facts, span: Span | null): BankCategory[] {
  const { from, to } = spanDays(span, facts.today)
  const { byCategory } = tallyOf(facts, from, to)
  const categories = Object.entries(byCategory).map(([id, amount]): CategoryTotal => ({ id: id as BankCategory, amount: amount!, count: 0 }))
  return foldLines(categories.sort(largestFirst)).folded.map((c) => c.id)
}

/**
 * Lo que «Otros» lleva dentro con esta lente: lo que tenía su línea cuando ella la tocó; una lente escrita sin eso,
 * lo que se dobla en su tiempo.
 */
export function insideOther(facts: Facts, lens: Lens): readonly BankCategory[] {
  return lens.folded ?? foldedIn(facts, lens.span)
}

/** Los movimientos que elige una lente que filtra, ya clasificados y en el orden de la lista. */
function chosen(facts: Facts, lens: Lens): readonly Dated[] {
  const { from, to } = spanDays(lens.span, facts.today)
  const days = between(facts, from, to)
  const focus = lens.focus
  if (focus === null) return days
  if (focus === 'loose') return days.filter((e) => e.is.kind === 'out' && e.is.category === null)
  const inside = new Set<BankCategory>(focus === 'other' ? insideOther(facts, lens) : [focus])
  return days.filter((e) => e.is.kind === 'out' && e.is.category !== null && inside.has(e.is.category))
}

/**
 * Los movimientos de lo que la pantalla enseña con esta lente, en el orden de la lista (`latestFirst`).
 * - Sin filtrar: todos, de todas las monedas, como siempre.
 * - Con categoría: solo las salidas que hacen esa cifra (las mismas reglas que las sumas; `other` = lo doblado).
 * - Con solo tiempo: todos los movimientos de esos días en esa moneda, también entradas, transferencias y pendientes.
 * `facts` es `factsFor` de esa moneda y de hoy: la moneda y el día son los suyos.
 */
export function lensRows(rows: BankTransaction[], facts: Facts, lens: Lens): BankTransaction[] {
  if (!isFiltering(lens)) return latestFirst(rows)
  return chosen(facts, lens).map((e) => e.row)
}

/** Las cuentas de lo que lista `lensRows` (salieron, entraron, cuántos), o null si la lente no filtra. */
export function lensTally(facts: Facts, lens: Lens): Tally | null {
  return isFiltering(lens) ? tallyOfDated(chosen(facts, lens)) : null
}

/**
 * El tiempo que ella eligió cae entero antes de lo guardado (la marea guarda un año de saldos y los movimientos son
 * menos): de esos días no se sabe nada, y nada se dice como 0. Sin tiempo elegido, o sin nada guardado, no.
 */
export function unkept(facts: Facts, span: Span | null): boolean {
  if (!span || !facts.covered) return false
  const { from, to } = spanDays(span, facts.today)
  return from <= to && to < facts.covered.from
}

/**
 * Si el tiempo que ella eligió empieza antes de lo guardado, el primer día que hay («No guardo movimientos de antes
 * del…»): la lista no se queda vacía sin explicarlo. Sin tiempo elegido no hay nada que explicar.
 */
export function beforeCovered(facts: Facts, span: Span | null): DayKey | null {
  if (!span || !facts.covered) return null
  return spanDays(span, facts.today).from < facts.covered.from ? facts.covered.from : null
}
