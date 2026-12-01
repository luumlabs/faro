import type { BankCategory, BankTransaction } from '../../../shared/banking.ts'
import { transactionCategory } from '../../../shared/banking-categories.ts'
import { classifier, classify, Exact, transactionDay } from '../../../shared/finance-sums.ts'

// What counts and how it adds up lives in shared/finance-sums.ts; the day of a movement too, re-exported for the screen.
export { transactionDay }
export type FinancePeriod = 'month' | 'previous' | '90days' | 'all'
const dayMs = 86_400_000
export const dateKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
export function periodBounds(period: FinancePeriod, now = new Date()) {
  const end = dateKey(now)
  if (period === 'all') return { start: null, end }
  if (period === 'previous') return { start: dateKey(new Date(now.getFullYear(), now.getMonth() - 1, 1)), end: dateKey(new Date(now.getFullYear(), now.getMonth(), 0)) }
  if (period === 'month') return { start: dateKey(new Date(now.getFullYear(), now.getMonth(), 1)), end }
  const start = new Date(now); start.setDate(start.getDate() - 89)
  return { start: dateKey(start), end }
}
export function periodTransactions(rows: BankTransaction[], period: FinancePeriod, now = new Date()) {
  const { start, end } = periodBounds(period, now)
  return rows.filter(row => { const day = transactionDay(row.date); return day ? (!start || day >= start) && day <= end : period === 'all' })
}
export interface CategoryTotal { id: BankCategory; amount: number; count: number }
/** The order of the category lines: the largest first; a tie, by name of the category. */
export const largestFirst = (a: CategoryTotal, b: CategoryTotal) => b.amount - a.amount || a.id.localeCompare(b.id)
/** The exact movement set represented by a saved spending category and its drill-through. */
export function isOrganizedOutflow(row: BankTransaction) {
  const is = classify(row)
  return is.kind === 'out' && is.category !== null
}
export function financeSummary(rows: BankTransaction[]) {
  const categories = new Map<BankCategory, { sum: Exact; count: number }>()
  const incoming = new Exact(), outgoing = new Exact(), unorganized = new Exact(), organized = new Exact()
  let pending = 0, transfers = 0, unclassified = 0, toOrganize = 0
  const kindOf = classifier()
  for (const row of rows) {
    const is = kindOf(row)
    if (is.kind === 'skip') {
      if (is.why === 'pending') pending++
      else if (is.why === 'transfer') transfers++
      continue
    }
    if (is.kind === 'in') { incoming.add(is.amount); continue }
    outgoing.add(is.amount)
    // A local hint is useful in the movement list, but is not a saved categorization.
    if (is.category === null) {
      if (is.hint === null) unclassified++
      toOrganize++; unorganized.add(is.amount); continue
    }
    organized.add(is.amount)
    const total = categories.get(is.category) ?? { sum: new Exact(), count: 0 }
    total.sum.add(is.amount); total.count++
    categories.set(is.category, total)
  }
  return {
    incoming: incoming.value, outgoing: outgoing.value, pending, transfers, unclassified, toOrganize, unorganized: unorganized.value, organized: organized.value,
    categories: [...categories].map(([id, { sum, count }]): CategoryTotal => ({ id, amount: sum.value, count })).sort(largestFirst),
  }
}
export function flowBuckets(rows: BankTransaction[], period: FinancePeriod, now = new Date()) {
  const bounds = periodBounds(period, now)
  const dated = rows.map(row => ({ row, day: transactionDay(row.date) })).filter(item => item.day && !item.row.pending && transactionCategory(item.row).id !== 'transfer')
  const start = bounds.start ?? dated.map(item => item.day!).sort()[0]
  if (!start) return []
  const first = Date.parse(`${start}T00:00:00Z`), last = Date.parse(`${bounds.end}T00:00:00Z`)
  const days = Math.max(1, Math.round((last - first) / dayMs) + 1), step = Math.max(1, Math.ceil(days / 12))
  const buckets = Array.from({ length: Math.ceil(days / step) }, (_, i) => ({ start: new Date(first + i * step * dayMs).toISOString().slice(0, 10), end: new Date(Math.min(last, first + ((i + 1) * step - 1) * dayMs)).toISOString().slice(0, 10), incoming: 0, outgoing: 0 }))
  for (const { row, day } of dated) {
    if (!Number.isFinite(row.amount) || day! < start || day! > bounds.end) continue
    const index = Math.floor((Date.parse(`${day}T00:00:00Z`) - first) / (step * dayMs))
    const bucket = buckets[index]
    if (!bucket) continue
    if (row.amount > 0) bucket.incoming += row.amount
    else bucket.outgoing -= row.amount
  }
  return buckets
}
