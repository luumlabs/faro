/*
 * Finanzas, la lente dicha en palabras: lo que mira (una categoría, «Otros», «Sin ordenar») y cuándo (un mes, un
 * tramo de meses, un día, un tramo de días), para la línea de la lente encima de Movimientos y para lo que oye el
 * lector de pantalla. Todo por t() y con su idioma (fmt.ts); los nombres de mes y de día los da Intl, nunca a mano.
 */
import { monthOf, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import { currentLocale, dayShort } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import type { Facts, Tally } from './facts.ts'
import { spanDays, unkept, type Focus, type Lens, type Span } from './lens.ts'
import { money } from './money.ts'

const months = new Map<string, Intl.DateTimeFormat>()
function monthFormat(year: boolean): Intl.DateTimeFormat {
  const key = year ? 'y' : 'm'
  let f = months.get(key)
  if (!f) months.set(key, (f = new Intl.DateTimeFormat(currentLocale(), year ? { month: 'long', year: 'numeric' } : { month: 'long' })))
  return f
}

/** «noviembre» · «November»; de otro año, con su año («noviembre de 2025»). */
export function monthName(month: MonthKey, today: DayKey): string {
  const at = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 15, 12)
  return monthFormat(month.slice(0, 4) !== today.slice(0, 4)).format(at)
}

/** «nov» · «Nov»: el nombre corto de un mes, para las fechas bajo una gráfica. */
export function monthShortName(month: MonthKey): string {
  let f = months.get('s')
  if (!f) months.set('s', (f = new Intl.DateTimeFormat(currentLocale(), { month: 'short' })))
  return f.format(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 15, 12)).replace('.', '')
}

/** «3 nov» · «Nov 3» (con el año si no es este). */
export const dayName = (day: DayKey) => dayShort(new Date(`${day}T12:00:00`))

/** El nombre de lo que mira: la categoría, «Otros» o «Sin ordenar». */
export const focusName = (focus: Focus) => (focus === 'loose' ? t('dinero.loose') : t(`dinero.cat_${focus}`))

/** Un tiempo en palabras: «noviembre», «junio – septiembre», «3 nov», «3 nov – 17 nov». */
export function spanName(span: Span, today: DayKey): string {
  if (span.kind === 'month') return span.from === span.to ? monthName(span.from, today) : `${monthName(span.from, today)} – ${monthName(span.to, today)}`
  return span.from === span.to ? dayName(span.from) : `${dayName(span.from)} – ${dayName(span.to)}`
}

/** El tiempo que miran las líneas cuando no hay ninguno elegido: este mes. */
export const thisMonth = (today: DayKey): Span => ({ kind: 'month', from: monthOf(today), to: monthOf(today) })

/** Lo que mira, entero: «Restaurantes en noviembre», «noviembre», «Restaurantes en 3 nov». */
export function lensWhat(lens: Lens, today: DayKey): string {
  const when = spanName(lens.span ?? thisMonth(today), today)
  if (!lens.focus) return when
  return t('dinero.lenteEn', { what: focusName(lens.focus), when })
}

/**
 * Cuántos y cuánto: «12 movimientos · 210 €»; con solo tiempo (la lista lleva también lo que entró),
 * «31 movimientos · salieron 840 € · entraron 2.100 €». `n` es lo que lista Movimientos. De un tiempo entero antes de
 * lo guardado no se sabe nada: «no guardo esos días», nunca «0,00 €».
 */
export function lensCount(lens: Lens, tally: Tally, n: number, facts: Facts): string {
  if (unkept(facts, lens.span)) {
    const { from, to } = spanDays(lens.span, facts.today)
    return t('dinero.lenteNoGuardo', { n: from === to ? 1 : 2 })
  }
  const amount = lens.focus ? money(tally.out, lens.currency) : t('dinero.lenteSalenEntran', { out: money(tally.out, lens.currency), in: money(tally.in, lens.currency) })
  return t('dinero.lenteFiltro', { n, amount })
}
