/** Older cards kept an unqualified page date in published. Only a fresh extraction can confirm its meaning. */
export interface ArticleDates {
  published?: string
  modified?: string
  datesVerified?: true
}

export function calendarDate(value: string): boolean {
  const day = value.slice(0, 10)
  const time = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day
}

/** Dates on the wire have already been normalized by the reader on the base. */
export function articleDates(raw: { published?: unknown; modified?: unknown; datesVerified?: unknown }, now = Date.now()): ArticleDates {
  const valid = (value: unknown): value is string => {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:?\d\d)?)?$/.test(value) || !calendarDate(value)) return false
    const time = Date.parse(value)
    return time >= Date.UTC(1990, 0, 1) && time <= now + 2 * 86_400_000
  }
  const dates: ArticleDates = raw.datesVerified === true ? { datesVerified: true } : {}
  if (valid(raw.published)) dates.published = raw.published
  if (valid(raw.modified)) {
    const pub = dates.published, updated = raw.modified
    const samePrecision = pub && (pub.length === 10 || updated.length === 10)
    if (!pub || (samePrecision ? updated.slice(0, 10) >= pub.slice(0, 10) : Date.parse(updated) >= Date.parse(pub))) dates.modified = updated
  }
  return dates
}
