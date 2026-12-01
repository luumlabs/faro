import { FARO_CALENDAR_ID, type CalendarDraft, type CalendarEvent, type CalendarRecord, type CalendarSnapshot } from './calendar.ts'

export class CalendarInputError extends Error {
  code: 'invalid_event' | 'invalid_date' | 'invalid_range'
  constructor(code: 'invalid_event' | 'invalid_date' | 'invalid_range') { super(code); this.code = code }
}
const invalid = () => new CalendarInputError('invalid_event')
function fixedOffset(zone: string): number | null {
  const m = /^(?:GMT|UTC)?([+-])(\d{2}):?(\d{2})$/.exec(zone)
  if (!m || +m[2] > 23 || +m[3] > 59) return null
  return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60000
}
/** Zones already seen valid: building an Intl.DateTimeFormat for each of thousands of imported records took most of a snapshot. */
const knownZones = new Set<string>()
/** Foundation's valid GMT+0530 identifiers are not IANA zones. Support them without relying on Intl offset support. */
export function normalizeCalendarTimeZone(value: unknown, fallback?: string): string {
  const zone = typeof value === 'string' ? value.trim() : ''
  const offset = fixedOffset(zone)
  if (offset !== null) return `GMT${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 3600000)).padStart(2, '0')}${String(Math.abs(offset) / 60000 % 60).padStart(2, '0')}`
  if (zone && zone.length <= 100) {
    if (knownZones.has(zone)) return zone
    try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); if (knownZones.size < 500) knownZones.add(zone); return zone } catch {}
  }
  if (fallback !== undefined) return normalizeCalendarTimeZone(fallback)
  throw invalid()
}
const text = (v: unknown, max: number, required = false): string => {
  if (typeof v !== 'string' || v.length > max || (required && !v.trim())) throw invalid()
  return v
}
export function civil(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw invalid()
  return value
}
export function instant(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid()
  civil(value.slice(0, 10))
  const c = value.slice(11, 19).split(':').map(Number)
  if (c[0] > 23 || c[1] > 59 || (c[2] ?? 0) > 59) throw invalid()
  return new Date(value).toISOString()
}
export function validateCalendarDraft(value: unknown): CalendarDraft {
  const o = value as Partial<CalendarDraft> | null
  if (!o || typeof o !== 'object' || typeof o.allDay !== 'boolean') throw invalid()
  const title = text(o.title, 240, true).trim(), calendarId = text(o.calendarId, 1024, true)
  const start = o.allDay ? civil(o.start) : instant(o.start), end = o.allDay ? civil(o.end) : instant(o.end)
  if (Date.parse(end) <= Date.parse(start) || Date.parse(end) - Date.parse(start) > 367 * 86400000) throw new CalendarInputError('invalid_date')
  const timeZone = normalizeCalendarTimeZone(text(o.timeZone, 100, true))
  const repeat = o.repeat ?? 'none'
  if (!['none', 'daily', 'weekly', 'monthly', 'yearly'].includes(repeat)) throw invalid()
  const reminderMinutes = o.reminderMinutes ?? null
  if (reminderMinutes !== null && (!Number.isInteger(reminderMinutes) || reminderMinutes < 0 || reminderMinutes > 10080)) throw invalid()
  return { title, calendarId, start, end, allDay: o.allDay, timeZone, location: text(o.location ?? '', 1000), notes: text(o.notes ?? '', 8000), repeat, reminderMinutes }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function wall(at: number, zone: string): number {
  const offset = fixedOffset(zone)
  if (offset !== null) return at + offset
  let f = formatters.get(zone)
  if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }); formatters.set(zone, f) }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]))
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second)
}
/** Resolve a local clock without assuming a fixed UTC offset across a daylight-saving transition. */
function inZone(local: number, zone: string): number | null {
  const offsets = new Set([-86400000, 0, 86400000].map((delta) => wall(local + delta, zone) - (local + delta)))
  const candidates = [...offsets].map((offset) => local - offset).filter((at) => wall(at, zone) === local)
  return candidates.length ? Math.min(...candidates) : null
}
function civilDayStart(local: number, zone: string): number | null {
  const midnight = inZone(local, zone)
  if (midnight !== null) return midnight
  // Some DST transitions skip midnight entirely. Find the boundary into that civil day,
  // rather than treating its first missing clock time as a missing day (recurrences still do).
  let low = local / 1000 - 2 * 86400, high = local / 1000 + 2 * 86400
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (wall(mid * 1000, zone) < local) low = mid + 1
    else high = mid
  }
  const start = low * 1000, resolved = wall(start, zone)
  return resolved >= local && resolved < local + 86400000 ? start : null // A whole skipped civil date has no interval.
}
/** A civil date and clock in the event's zone, including daylight-saving transitions. */
export function calendarCivilTime(day: string, hhmm: string, zone: string): number {
  const local = Date.parse(`${day.slice(0, 10)}T${hhmm}:00Z`)
  if (!Number.isFinite(local)) return NaN
  try { return inZone(local, zone) ?? civilDayStart(local, zone) ?? NaN } catch { return NaN }
}
/** The real interval of a source's civil dates, including days that are 23 or 25 hours long. */
export function calendarDraftBounds(draft: CalendarDraft): { start: number; end: number } {
  if (!draft.allDay) return { start: Date.parse(draft.start), end: Date.parse(draft.end) }
  try { return { start: civilDayStart(Date.parse(draft.start), draft.timeZone) ?? NaN, end: civilDayStart(Date.parse(draft.end), draft.timeZone) ?? NaN } }
  catch { return { start: NaN, end: NaN } } // An unresolvable native zone cannot prove disappearance.
}
function advance(base: number, repeat: CalendarDraft['repeat'], n: number): number | null {
  const date = new Date(base)
  if (repeat === 'daily' || repeat === 'weekly') return base + n * (repeat === 'weekly' ? 7 : 1) * 86400000
  if (repeat === 'monthly') { date.setUTCMonth(date.getUTCMonth() + n); if (date.getUTCDate() !== new Date(base).getUTCDate()) return null }
  if (repeat === 'yearly') { date.setUTCFullYear(date.getUTCFullYear() + n); if (date.getUTCMonth() !== new Date(base).getUTCMonth()) return null }
  return +date
}
export function recordEvents(record: CalendarRecord, from: string, to: string): CalendarEvent[] {
  if (record.deleted) return []
  const d = record.draft, fromMs = Date.parse(from), toMs = Date.parse(to), start = Date.parse(d.start), end = Date.parse(d.end)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return []
  // A single event that does not touch the range costs nothing: no zone work for the thousands of past occurrences.
  if (d.repeat === 'none' && !(start + (end - start) > fromMs && start < toMs)) return []
  const zone = normalizeCalendarTimeZone(d.timeZone, 'UTC')
  const local = d.allDay || d.repeat === 'none' ? start : wall(start, zone), duration = end - start
  const first = d.repeat === 'daily' || d.repeat === 'weekly'
    ? Math.max(0, Math.floor((fromMs - duration - start) / (86400000 * (d.repeat === 'weekly' ? 7 : 1))) - 2)
    : d.repeat === 'monthly' ? Math.max(0, (new Date(fromMs).getUTCFullYear() - new Date(start).getUTCFullYear()) * 12 + new Date(fromMs).getUTCMonth() - new Date(start).getUTCMonth() - 14)
    : d.repeat === 'yearly' ? Math.max(0, new Date(fromMs).getUTCFullYear() - new Date(start).getUTCFullYear() - 2) : 0
  const events: CalendarEvent[] = []
  for (let n = first; n < first + 1000; n++) {
    const atLocal = advance(local, d.repeat, n)
    if (atLocal === null) continue
    const at = n === 0 ? start : d.allDay ? atLocal : inZone(atLocal, zone)
    if (at === null) continue // A repeated wall-clock time in the spring gap does not occur that day.
    if (at >= toMs + 86400000) break
    const occurrence = new Date(at).toISOString()
    if (at + duration > fromMs && at < toMs && !record.exclusions.includes(occurrence)) {
      events.push({ id: record.id, key: `${record.id}@${occurrence}`, occurrence, version: record.version, calendarId: FARO_CALENDAR_ID,
        title: d.title, start: d.allDay ? new Date(at).toISOString().slice(0, 10) : occurrence,
        end: d.allDay ? new Date(at + duration).toISOString().slice(0, 10) : new Date(at + duration).toISOString(), allDay: d.allDay,
        timeZone: zone, location: d.location, notes: d.notes, color: record.source ? '#6487A6' : '#BA7752', recurring: d.repeat !== 'none', editable: true,
        reminderMinutes: d.reminderMinutes, ...(record.source ? { source: { kind: 'apple' as const, calendar: record.source.calendar } } : {}) })
    }
    if (d.repeat === 'none') break
  }
  return events
}
/** How a range is read for all-day events: by the civil dates of the viewer's own zone (see localCalendarSnapshot). */
function civilRange(from: string, to: string) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return { timeZone, civilFrom: new Date(wall(Date.parse(from), timeZone)).toISOString(), civilTo: new Date(wall(Date.parse(to), timeZone)).toISOString() }
}
export function localCalendarSnapshot(records: CalendarRecord[], from: string, to: string, title = 'Faro'): CalendarSnapshot {
  const { timeZone, civilFrom, civilTo } = civilRange(from, to)
  return { permission: 'granted', calendars: [{ id: FARO_CALENDAR_ID, title, color: '#BA7752', account: 'Faro', writable: true }],
    events: records.flatMap((r) => recordEvents(r, r.draft.allDay ? civilFrom : from, r.draft.allDay ? civilTo : to)).sort((a, b) => a.start.localeCompare(b.start)), defaultCalendarId: FARO_CALENDAR_ID,
    timeZone, updatedAt: new Date().toISOString() }
}

/*
 * Reading only the records a range can touch. A store keeps, beside each record, the span of instants (ms) its events
 * fall in, and reads the records whose span meets the range instead of every record ever imported. A span is never
 * narrower than what recordEvents can return, so a record left out would have given no event: the events are those of
 * reading them all (test/calendario-rango.test.ts).
 */
/** The span of a record that is not known (rows saved before spans were kept): it is read for every range. */
export const OPEN_SPAN = { start: -Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER }
/** The span of a record with no events at all (deleted, or dates that are not dates): no range meets it. */
export const NO_SPAN = { start: Number.MAX_SAFE_INTEGER, end: -Number.MAX_SAFE_INTEGER }
/**
 * Where a record's events can be, in ms: a single event is its own start and end; a repeating one goes on without end,
 * from two days before its first occurrence (a repeat in a zone that changed its clock can fall earlier than the
 * start's own clock, by an hour or by a day at most, never from the second day on).
 */
export function calendarRecordSpan(record: Pick<CalendarRecord, 'deleted' | 'draft'>): { start: number; end: number } {
  if (record.deleted) return NO_SPAN
  const d = record.draft, start = Date.parse(d?.start), end = Date.parse(d?.end)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return NO_SPAN
  // One that ends before it starts gives no event, but an import that stops seeing it still marks it gone.
  if (d.repeat === 'none' || end <= start) return { start: Math.min(start, end), end: Math.max(start, end) }
  return { start: start - 2 * 86400000, end: OPEN_SPAN.end }
}
/** The instants a range reads records at (ms): its own and, for all-day events, those of its civil dates. NaN when it is not a range. */
export function calendarRangeReach(from: string, to: string): { from: number; to: number } {
  const { civilFrom, civilTo } = civilRange(from, to)
  return { from: Math.min(Date.parse(from), Date.parse(civilFrom)), to: Math.max(Date.parse(to), Date.parse(civilTo)) }
}
