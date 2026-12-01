/*
 * The row that adds up a table, when the model asks for one (`total: true` on a table piece or on show_table). The
 * chat writes a table's last row bold under a rule, as its sum (ui/src/chat/plot/Numbers.tsx): that row has to be one.
 * The model is told that `total` adds a row with the sum of each column of numbers, so it often sends `total` with
 * its rows alone, and «Sábado 96 €» would then read as what five nights cost.
 *
 * So the row is made here, once, by the same rule for the server, which keeps it in the visual it sends
 * (server/src/tools/visual-schema.ts), and for the chat, which reads tables kept from before this rule
 * (ui/src/components/chat/visual/data.ts). A row the model wrote is already the total when it says so («Total»,
 * «Totales», «Suma», «Sum») or when each of its amounts is what the rows above it add up to; then nothing is added.
 */

export type TotalCell = string | number | boolean | null

/** What a column says of itself: only its format matters here. */
export interface TotalColumn {
  format?: string
}

/** The words that head a row of totals, in Spanish and in English. */
const SAYS_TOTAL = /^\s*(?:total(?:es)?|suma|sum|subtotal|en total|grand total|total general)\b/i

/** The word the made row is headed with: the same in Spanish and in English (the chat passes its own catalog's). */
export const TOTAL_WORD = 'Total'

/** A sum without the noise of adding binary fractions (0.1 + 0.2), to the cent and a little more. */
const clean = (n: number) => Math.round(n * 1e6) / 1e6

const filled = (v: TotalCell | undefined) => v !== null && v !== undefined && v !== ''

/**
 * Whether a column adds up: one whose cells are numbers, and whose numbers are amounts or counts. A share or a rate
 * (`percent`) does not add up to anything she could read, and a date or a word is no amount: they are left blank.
 */
export function addsUp(columns: readonly TotalColumn[], rows: readonly (readonly TotalCell[])[], j: number): boolean {
  const format = columns[j]?.format
  if (format === 'percent' || format === 'date' || format === 'text') return false
  const cells = rows.map((r) => r[j]).filter(filled)
  return cells.length > 0 && cells.every((v) => typeof v === 'number' && Number.isFinite(v))
}

/** Whether the last of `rows` is already a row of totals: it says so, or each of its amounts is the sum of the rows above it. */
export function endsInTotal(columns: readonly TotalColumn[], rows: readonly (readonly TotalCell[])[]): boolean {
  const last = rows.at(-1)
  if (!last) return false
  if (last.some((v) => typeof v === 'string' && SAYS_TOTAL.test(v))) return true
  const above = rows.slice(0, -1)
  // With one row above, any row that repeats it would pass for its sum: a sum needs at least two to add.
  if (above.length < 2) return false
  const sums = columns.map((_, j) => j).filter((j) => typeof last[j] === 'number' && addsUp(columns, above, j))
  if (!sums.length) return false
  return sums.every((j) => {
    const sum = above.reduce((s, r) => s + (typeof r[j] === 'number' ? (r[j] as number) : 0), 0)
    return Math.abs(sum - (last[j] as number)) <= Math.max(0.005, Math.abs(sum) * 1e-9)
  })
}

/**
 * `rows` with their row of totals: as they are when the last one already is one; otherwise with a row more, headed
 * «Total» in its first column of words, with the sum of each column that adds up and nothing in the rest.
 */
export function withTotal<C extends TotalCell>(columns: readonly TotalColumn[], rows: readonly (readonly C[])[], word = TOTAL_WORD): (C | string | number | null)[][] {
  const out = rows.map((r) => [...r])
  if (!rows.length || endsInTotal(columns, rows)) return out
  const adds = columns.map((_, j) => addsUp(columns, rows, j))
  if (!adds.some(Boolean)) return out
  // The words go in the first column that is not a sum (a table of numbers alone has no name for its row).
  const named = adds.findIndex((a) => !a)
  const total = columns.map((_, j): C | string | number | null => {
    if (adds[j]) return clean(rows.reduce((s, r) => s + (typeof r[j] === 'number' ? (r[j] as number) : 0), 0))
    return j === named ? word : null
  })
  return [...out, total]
}
