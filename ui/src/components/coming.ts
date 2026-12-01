import type { AgendaItem } from '../api/today.ts'

/*
 * «Lo que viene» in the Bitácora: the days after today, each with a few lines. It must stay light: a day shows at
 * most `DAY_LINES` things and says how many more there are, and only the days that have something are there.
 */
export const DAY_LINES = 4

/** A day's lines: the first few, and how many were left out. */
export function dayLines(items: AgendaItem[]): { shown: AgendaItem[]; more: number } {
  return items.length <= DAY_LINES ? { shown: items, more: 0 } : { shown: items.slice(0, DAY_LINES - 1), more: items.length - (DAY_LINES - 1) }
}

/** Is `date` (YYYY-MM-DD, the Mac's day) the day after `now`? */
export function isTomorrow(date: string, now: Date): boolean {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const pad = (n: number) => String(n).padStart(2, '0')
  return date === `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`
}

/** The local noon of a YYYY-MM-DD day: a date to format that no time zone can push into the day before. */
export function dayDate(date: string): Date {
  const [y = 1970, m = 1, d = 1] = date.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}
