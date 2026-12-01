import ICAL from 'ical.js'

/*
 * Proton Calendar has no public API. Each calendar can be shared "with anyone with the link" (read-only ICS),
 * which is what this reads: events are expanded (recurrences included) for a time window. Links are kept in
 * the Keychain by Faro and passed in PROTON_CALENDAR_ICS (one per line, optionally "Name|https://…").
 */

export interface CalendarLink {
  name: string
  url: string
}

export function calendarLinks(env = process.env): CalendarLink[] {
  return (env.PROTON_CALENDAR_ICS ?? '')
    .split(/[\n,]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      const [a, b] = l.includes('|') ? l.split('|') : ['', l]
      return { name: (a ?? '').trim() || `Calendario ${i + 1}`, url: (b ?? '').trim() }
    })
    .filter((c) => /^https:\/\/calendar\.proton\.me\//.test(c.url))
}

export interface CalendarEvent {
  calendar: string
  title: string
  start: string
  end: string | null
  allDay: boolean
  location: string
  description: string
}

const cache = new Map<string, { at: number; text: string }>()

async function fetchIcs(url: string): Promise<string> {
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.text
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' })
  if (!res.ok) throw new Error(`Proton Calendar respondió ${res.status}; revisa que el enlace siga compartido`)
  const text = await res.text()
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('El enlace no devolvió un calendario')
  cache.set(url, { at: Date.now(), text })
  return text
}

/** Occurrences of one series walked, and kept, in one read. */
const MAX_WALK = 200_000
const MAX_PER_SERIES = 2000

export function expand(ics: string, calendar: string, from: Date, to: Date): CalendarEvent[] {
  const root = new ICAL.Component(ICAL.parse(ics))
  const out: CalendarEvent[] = []
  const rangeStart = ICAL.Time.fromJSDate(from, true)
  const rangeEnd = ICAL.Time.fromJSDate(to, true)
  const exceptions = new Map<string, ICAL.Event[]>()
  const vevents = root.getAllSubcomponents('vevent').map((v) => new ICAL.Event(v))
  for (const e of vevents) if (e.isRecurrenceException()) exceptions.set(e.uid, [...(exceptions.get(e.uid) ?? []), e])
  for (const e of vevents) {
    if (e.isRecurrenceException()) continue
    for (const x of exceptions.get(e.uid) ?? []) e.relateException(x)
    const push = (start: ICAL.Time, end: ICAL.Time | null, item: ICAL.Event) =>
      out.push({
        calendar,
        title: item.summary || '(sin título)',
        start: start.isDate ? start.toString() : start.toJSDate().toISOString(),
        end: end ? (end.isDate ? end.toString() : end.toJSDate().toISOString()) : null,
        allDay: start.isDate,
        location: item.location ?? '',
        description: (item.description ?? '').slice(0, 500),
      })
    if (e.isRecurring()) {
      const it = e.iterator()
      let next: ICAL.Time | null
      // What came before the range is walked past cheaply and is not counted against what is kept: a daily event of
      // years ago still reaches today. Each has its own bound, so a runaway rule cannot hold the tool.
      const moved = exceptions.has(e.uid)
      const slack = (e.duration?.toSeconds() ?? 0) + 2 * 86_400
      const rangeFrom = rangeStart.toUnixTime()
      let walked = 0
      let kept = 0
      while ((next = it.next()) && walked++ < MAX_WALK && kept < MAX_PER_SERIES) {
        if (next.compare(rangeEnd) > 0) break
        // An exception may move an occurrence into the range from outside it: those are looked at in full.
        if (!moved && next.toUnixTime() + slack < rangeFrom) continue
        const d = e.getOccurrenceDetails(next)
        if (d.endDate.compare(rangeStart) < 0) continue
        push(d.startDate, d.endDate, d.item)
        kept++
      }
    } else if (e.startDate && e.startDate.compare(rangeEnd) <= 0 && (e.endDate ?? e.startDate).compare(rangeStart) >= 0) {
      push(e.startDate, e.endDate ?? null, e)
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start))
}

export async function events(links: CalendarLink[], q: { from?: string; to?: string; query?: string }): Promise<CalendarEvent[]> {
  const from = q.from ? new Date(q.from) : new Date()
  const to = q.to ? new Date(q.to) : new Date(from.getTime() + 14 * 86_400_000)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error('Fechas inválidas; usa ISO 8601')
  const all: CalendarEvent[] = []
  for (const link of links) all.push(...expand(await fetchIcs(link.url), link.name, from, to))
  const needle = q.query?.toLowerCase()
  return (needle ? all.filter((e) => `${e.title} ${e.location} ${e.description}`.toLowerCase().includes(needle)) : all).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 200)
}
