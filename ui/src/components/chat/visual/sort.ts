/*
 * The numbers of a chart as a table she can order and copy (diseno-visuales.md §1.10): what `show_table` promises the
 * model, kept. Pure: the order of the rows for a column, and the table as tab-separated text with its numbers raw.
 */

export type SortDir = 'ascending' | 'descending'
export type ColumnKind = 'number' | 'text' | 'date'

type Raw = string | number | null

const ISO_DAY = /^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

const empty = (v: Raw | undefined) => v === null || v === undefined || (typeof v === 'string' && !v.trim())

/** What a column holds: numbers when every value that is there is a number, dates when every one is an ISO date. */
export function columnKind(raw: readonly (readonly Raw[])[], col: number): ColumnKind {
  const there = raw.map((r) => r[col]).filter((v) => !empty(v))
  if (!there.length) return 'text'
  if (there.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'number'
  if (there.every((v) => typeof v === 'string' && ISO_DAY.test(v.trim()))) return 'date'
  return 'text'
}

const collators = new Map<string, Intl.Collator>()
function collator(locale: string): Intl.Collator {
  let c = collators.get(locale)
  if (!c) {
    try {
      c = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
    } catch {
      c = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    }
    collators.set(locale, c)
  }
  return c
}

/**
 * The order of the rows for column `col`: numbers by value, dates by time, words as she reads them («2» before
 * «10»). What is empty goes last whichever the direction, and rows that compare equal keep their order.
 */
export function sortOrder(raw: readonly (readonly Raw[])[], col: number, dir: SortDir, kind: ColumnKind, locale: string): number[] {
  const sign = dir === 'ascending' ? 1 : -1
  const words = collator(locale)
  const key = (v: Raw | undefined): number | string | undefined => {
    if (empty(v)) return undefined
    if (kind === 'number') return typeof v === 'number' && Number.isFinite(v) ? v : undefined
    if (kind === 'date') {
      const at = Date.parse(String(v).trim())
      return Number.isFinite(at) ? at : undefined
    }
    return String(v)
  }
  const keys = raw.map((r) => key(r[col]))
  return keys
    .map((_, i) => i)
    .sort((a, b) => {
      const x = keys[a]
      const y = keys[b]
      if (x === undefined || y === undefined) return x === y ? a - b : x === undefined ? 1 : -1
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : words.compare(String(x), String(y))
      return c ? c * sign : a - b
    })
}

/** One cell as plain text: a tab or a line break inside it would split the table, so they become spaces. */
const cell = (v: Raw | undefined) => (v === null || v === undefined ? '' : String(v).replace(/[\t\r\n]+/g, ' '))

/**
 * The table as tab-separated text (a spreadsheet takes it as is): the header when it has any name, then the rows in
 * `order`, numbers raw.
 */
export function tsv(columns: readonly string[], raw: readonly (readonly Raw[])[], order: readonly number[]): string {
  const lines = columns.some((c) => c.trim()) ? [columns.map(cell).join('\t')] : []
  for (const i of order) if (raw[i]) lines.push(raw[i]!.map(cell).join('\t'))
  return lines.join('\n')
}
