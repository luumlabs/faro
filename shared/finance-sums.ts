/*
 * What counts in her money, in one place: the screen (ui/src/views/finance-data.ts, ui/src/finanzas/facts.ts), the
 * charts and, later, the finance agent add up with this same code, so what one shows always matches the others.
 *
 * Three rules that never break: currencies are never added together (the callers keep one currency per sum);
 * pending movements and transfers are neither spending nor income; and only a category she or Faro saved counts as
 * organized (a local hint is shown, never summed as organized work).
 *
 * Sums are exact: `Exact` keeps whole units and millionths as integers, so the same movements give the same figure
 * in any order. A month added day by day, the same month added movement by movement and the list under it can never
 * round to different cents, nor to different whole units at a half (`roundMoney`).
 */
import type { BankCategory, BankTransaction } from './banking.ts'
import { isBankCategory, transactionCategory, type CategoryChoice } from './banking-categories.ts'

/** 'YYYY-MM-DD' as the bank dated it (the first ten characters of its ISO date). */
export type DayKey = string
/** 'YYYY-MM' */
export type MonthKey = string

/**
 * What one movement is for the sums. `amount` is always positive: what went out, or what came in.
 * - `skip`: it does not count. `broken`: the bank sent no usable amount; `zero`: nothing moved.
 * - `out` with `category` null: an outflow nobody organized («Sin ordenar»). `hint` is the local suggestion the list
 *   shows («me parece…»), or null when there is none: a hint is not an organization and is never summed as one.
 */
export type Movement =
  | { kind: 'skip'; why: 'broken' | 'pending' | 'transfer' | 'zero' }
  | { kind: 'in'; amount: number }
  | { kind: 'out'; amount: number; category: BankCategory | null; hint: BankCategory | null }

const BROKEN: Movement = Object.freeze({ kind: 'skip', why: 'broken' })
const PENDING: Movement = Object.freeze({ kind: 'skip', why: 'pending' })
const TRANSFER: Movement = Object.freeze({ kind: 'skip', why: 'transfer' })
const ZERO: Movement = Object.freeze({ kind: 'skip', why: 'zero' })

/** The rules of the sums, in their order: a broken amount, then pending, then a transfer, then the direction. */
function sortOut(row: BankTransaction, choose: (row: BankTransaction) => CategoryChoice): Movement {
  if (!Number.isFinite(row.amount)) return BROKEN
  if (row.pending) return PENDING
  const choice = choose(row)
  if (choice.id === 'transfer') return TRANSFER
  if (row.amount > 0) return { kind: 'in', amount: row.amount }
  if (row.amount === 0) return ZERO
  const organized = choice.id !== 'uncategorized' && (choice.source === 'user' || choice.source === 'automatic')
  return { kind: 'out', amount: -row.amount, category: organized ? choice.id : null, hint: !organized && choice.source === 'suggestion' ? choice.id : null }
}

export function classify(row: BankTransaction): Movement {
  return sortOut(row, transactionCategory)
}

/**
 * `classify` for one pass over many movements: a movement nobody categorized gets its hint from its description and
 * its direction alone, so the same description going the same way is looked at once. A fresh one for each pass.
 */
export function classifier(): (row: BankTransaction) => Movement {
  const hints = new Map<string, CategoryChoice>()
  const choose = (row: BankTransaction): CategoryChoice => {
    if (isBankCategory(row.category)) return transactionCategory(row)
    const key = `${row.amount > 0 ? '+' : row.amount < 0 ? '-' : '0'}${row.description}`
    let choice = hints.get(key)
    if (!choice) hints.set(key, (choice = transactionCategory(row)))
    return choice
  }
  return (row) => sortOut(row, choose)
}

/** The day of a movement: the first ten characters of its ISO date, or null when it has none that makes sense. */
export const transactionDay = (value: string | null): DayKey | null => (value && /^\d{4}-\d{2}-\d{2}/.test(value) && Number.isFinite(Date.parse(value)) ? value.slice(0, 10) : null)

export const monthOf = (day: DayKey): MonthKey => day.slice(0, 7)

/** Day arithmetic on the key itself, in UTC: never crosses a DST change by an hour, whatever the device's zone. */
export function addDays(day: DayKey, n: number): DayKey {
  return keyOf(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + n))
}
/** Days from `a` to `b` (negative when `b` comes first). */
export function daysBetween(a: DayKey, b: DayKey): number {
  return Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86_400_000)
}
/** How many days the month has (28 to 31). */
export function daysIn(month: MonthKey): number {
  return new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate()
}
export function addMonths(month: MonthKey, n: number): MonthKey {
  return keyOf(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 1 + n, 1)).slice(0, 7)
}
/** The first and the last day of a month. */
export const firstDay = (month: MonthKey): DayKey => `${month}-01`
export const lastDay = (month: MonthKey): DayKey => `${month}-${String(daysIn(month)).padStart(2, '0')}`

/** A day key that names a real day ('2026-02-30' does not). */
export const isDayKey = (value: unknown): value is DayKey => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && addDays(value, 0) === value
export const isMonthKey = (value: unknown): value is MonthKey => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)

function keyOf(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

const PARTS = 1_000_000

/**
 * A running sum that does not depend on the order of its terms. Each amount is split into whole units and millionths,
 * both added as integers, so the same terms give the same figure in any order or grouping (exact while the whole part
 * stays under 2^53 units; an amount with more than six decimals is taken to its nearest millionth, always the same way).
 * A figure it gave can be added again without losing a millionth while it stays under 2^31 units: adding the totals of
 * some categories gives the very figure that adding all their movements gives.
 */
export class Exact {
  private units = 0
  private parts = 0
  add(amount: number): this {
    const whole = Math.trunc(amount)
    this.units += whole
    this.parts += Math.round((amount - whole) * PARTS)
    return this
  }
  get value(): number {
    const carry = Math.trunc(this.parts / PARTS)
    return this.units + carry + (this.parts - carry * PARTS) / PARTS
  }
}
