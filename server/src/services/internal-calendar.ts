import { randomUUID } from 'node:crypto'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { UserError, sha256 } from '../util.ts'
import { say } from '../i18n/index.ts'
import { calendarDraft, calendarIdentity, calendarRange, nativeCalendar, type NativeCalendar } from './calendar.ts'
import { FARO_CALENDAR_ID, type CalendarChanges, type CalendarDraft, type CalendarEvent, type CalendarMutation, type CalendarRecord, type CalendarSnapshot } from '../../../shared/calendar.ts'
import { calendarDraftBounds, calendarRangeReach, calendarRecordSpan, localCalendarSnapshot, normalizeCalendarTimeZone, recordEvents } from '../../../shared/calendar-model.ts'

const services = new WeakMap<App, InternalCalendar>()
export function internalCalendar(app: App) {
  let service = services.get(app)
  if (!service) { service = new InternalCalendar(app); services.set(app, service) }
  return service
}
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)
const failure = (code: 'invalid_event' | 'not_found' | 'conflict' | 'read_only') => new UserError(say(`calendar.${code}`), code === 'not_found' ? 404 : code === 'conflict' ? 409 : 400)

/** Faro is authoritative. The native EventKit adapter is only an optional import source here. */
export class InternalCalendar {
  private native: Pick<NativeCalendar, 'snapshot' | 'connect'>
  private app: App
  private imports = new Map<string, { at: number; pending?: Promise<void> }>()
  private warming?: Promise<void>
  private warmingIdentity?: string
  private importQueue: Promise<void> = Promise.resolve()
  constructor(app: App, native: Pick<NativeCalendar, 'snapshot' | 'connect'> = nativeCalendar(app)) {
    this.app = app
    this.native = native
    this.storeId()
    // Migrate the previous explicit opt-in once; internal tools cannot opt the person into Apple later.
    if (app.db.setting('calendar.apple.enabled', null) === null) app.db.setSetting('calendar.apple.enabled', app.db.setting('calendar.consent', false))
    if (app.db.setting('reminders.consent', null) === null) app.db.setSetting('reminders.consent', app.db.setting('calendar.consent', false))
  }
  private meta<T>(key: string, fallback: T): T {
    const row = this.app.db.get<{ value: string }>('SELECT value FROM faro_calendar_meta WHERE key = ?', key)
    if (!row) return fallback
    try { return JSON.parse(row.value) as T } catch { return fallback }
  }
  private setMeta(key: string, value: unknown) { this.app.db.run('INSERT INTO faro_calendar_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value)) }
  private storeId() {
    this.app.db.run("INSERT OR IGNORE INTO faro_calendar_meta(key,value) VALUES ('storeId', ?)", randomUUID())
    return this.app.db.get<{ value: string }>("SELECT value FROM faro_calendar_meta WHERE key='storeId'")!.value
  }
  private sourceIdentity() { return `${this.storeId()}/${this.meta('appleControl', '')}` }
  apple(): NonNullable<CalendarSnapshot['apple']> {
    return { enabled: this.app.db.setting('calendar.apple.enabled', false),
      permission: this.app.realMac ? this.meta('applePermission', 'ask' as const) : 'unavailable', updatedAt: this.meta('appleUpdatedAt', null), failed: this.meta('appleFailed', false) }
  }
  records() { return this.app.db.all<{ payload: string }>('SELECT payload FROM faro_calendar_records ORDER BY revision').map((r) => JSON.parse(r.payload) as CalendarRecord) }
  /**
   * The records whose events can fall between these instants (ms), in the order records() gives them: those whose span
   * (start_ms, end_ms, kept with each record by save and filled for the old ones by the migration) meets the range.
   * A record left out has no event there, so what is made of these is what is made of all of them.
   */
  recordsIn(from: number, to: number): CalendarRecord[] {
    if (!Number.isFinite(from) || !Number.isFinite(to)) return this.records()
    const select = (index: string) => this.app.db.all<{ payload: string }>(`SELECT payload FROM faro_calendar_records ${index} WHERE end_ms > ? AND start_ms < ? ORDER BY revision`, from, to)
    // Told to use the span index: left to itself the planner walks every record by revision to skip the sort.
    let rows: { payload: string }[]
    try { rows = select('INDEXED BY faro_calendar_span') } catch { rows = select('') }
    return rows.map((r) => JSON.parse(r.payload) as CalendarRecord)
  }
  record(id: string): CalendarRecord | undefined {
    const r = this.app.db.get<{ payload: string }>('SELECT payload FROM faro_calendar_records WHERE id = ?', id)
    return r ? JSON.parse(r.payload) : undefined
  }
  private save(record: CalendarRecord): CalendarRecord {
    const revision = Number(this.app.db.get<{ n: number }>('SELECT COALESCE(MAX(revision),0)+1 AS n FROM faro_calendar_records')!.n)
    const next = { ...record, version: sha256(randomUUID()), revision }
    const span = calendarRecordSpan(next)
    this.app.db.run('INSERT INTO faro_calendar_records(id,payload,revision,start_ms,end_ms) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,start_ms=excluded.start_ms,end_ms=excluded.end_ms',
      next.id, JSON.stringify(next), revision, span.start, span.end)
    // A check that follows this source runs on revision changes (services/vigia.ts runChecksForSource); the tick
    // still recovers a change Faro was closed for. Published synchronously, subscribers defer their own work.
    bus.publish({ type: 'calendar.changed', id: next.id, revision })
    return next
  }
  changes(after: unknown = 0): CalendarChanges {
    const storeId = this.storeId()
    const cursor = Number(after)
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw failure('invalid_event')
    const latest = Number(this.app.db.get<{ n: number }>('SELECT COALESCE(MAX(revision),0) AS n FROM faro_calendar_records')!.n)
    const rows = this.app.db.all<{ payload: string }>('SELECT payload FROM faro_calendar_records WHERE revision > ? ORDER BY revision LIMIT 501', cursor)
    const records = rows.slice(0, 500).map((r) => JSON.parse(r.payload) as CalendarRecord)
    return { storeId,
      records, cursor: records.at(-1)?.revision ?? cursor, more: rows.length > 500, apple: this.apple(), erased: this.app.db.setting('calendar.erased', false),
      erasedStoreIds: this.app.db.setting<string[]>('calendar.erasedStores', []), rewound: cursor > latest }
  }
  snapshot(from: unknown, to: unknown): CalendarSnapshot {
    const range = calendarRange(from, to)
    void this.importApple(range.from, range.to).catch(() => undefined)
    const reach = calendarRangeReach(range.from, range.to)
    return { ...localCalendarSnapshot(this.recordsIn(reach.from, reach.to), range.from, range.to), apple: this.apple() }
  }
  get(id: unknown, occurrence: unknown): CalendarEvent {
    if (typeof id !== 'string' || typeof occurrence !== 'string' || !Number.isFinite(Date.parse(occurrence))) throw failure('invalid_event')
    const record = this.record(id)
    if (!record || record.deleted) throw failure('not_found')
    const events = recordEvents(record, new Date(Date.parse(occurrence) - 1).toISOString(), new Date(Date.parse(occurrence) + 1).toISOString())
    const event = events.find((e) => e.occurrence === new Date(occurrence).toISOString())
    if (!event) throw failure('not_found')
    return event
  }
  mutate(raw: unknown): { records: CalendarRecord[] } {
    const m = raw as CalendarMutation
    if (!m || !uuid(m.requestId) || typeof m.id !== 'string' || m.id.length > 1024 || !['create', 'update', 'delete'].includes(m.operation)) throw failure('invalid_event')
    const draft = m.operation === 'delete' ? undefined : calendarDraft(m.draft)
    if (draft && draft.calendarId !== FARO_CALENDAR_ID) throw failure('read_only')
    if (m.operation === 'create' && m.id !== `faro:${m.requestId}`) throw failure('invalid_event')
    if (m.operation !== 'create') calendarIdentity(m)
    const canonical = { requestId: m.requestId, operation: m.operation, id: m.id, ...(m.operation !== 'create' ? { occurrence: m.occurrence, version: m.version } : {}), ...(draft ? { draft } : {}) }
    const hash = sha256(JSON.stringify(canonical))
    return this.app.db.tx(() => {
      const receipt = this.app.db.get<{ hash: string; record_ids: string }>('SELECT hash, record_ids FROM faro_calendar_mutations WHERE id=?', m.requestId)
      if (receipt) {
        if (receipt.hash !== hash) throw failure('conflict')
        const saved = JSON.parse(receipt.record_ids) as { id: string; version: string }[]
        const records = saved.map((r) => this.record(r.id))
        if (records.some((r, i) => !r || r.version !== saved[i].version)) throw failure('conflict')
        return { records: records as CalendarRecord[] }
      }
      const old = this.record(m.id)
      if (m.operation === 'create' ? !!old : !old || old.deleted || old.version !== m.version) throw failure(old ? 'conflict' : 'not_found')
      let changed: CalendarRecord[]
      if (m.operation === 'create') changed = [this.save({ id: m.id, draft: draft!, version: '', revision: 0, deleted: false, exclusions: [], modified: true })]
      else {
        this.get(m.id, m.occurrence)
        if (old!.draft.repeat !== 'none') {
          const occurrence = new Date(m.occurrence!).toISOString()
          changed = [this.save({ ...old!, exclusions: [...old!.exclusions, occurrence], modified: true })]
          if (draft) changed.push(this.save({ id: `faro:${m.requestId}`, draft: { ...draft, repeat: 'none' }, version: '', revision: 0, deleted: false, exclusions: [], modified: true }))
        } else changed = [this.save({ ...old!, ...(draft ? { draft } : { deleted: true, draft: { ...old!.draft, title: '', location: '', notes: '' } }), modified: true })]
      }
      this.app.db.run('INSERT INTO faro_calendar_mutations(id,hash,record_ids) VALUES (?,?,?)', m.requestId, hash, JSON.stringify(changed.map((r) => ({ id: r.id, version: r.version }))))
      return { records: changed }
    })
  }
  create(value: unknown, requestId: unknown) {
    if (!uuid(requestId)) throw failure('invalid_event')
    const draft = calendarDraft(value)
    const { records } = this.mutate({ requestId, operation: 'create', id: `faro:${requestId}`, draft })
    const r = records[0]
    if (r.deleted) throw failure('not_found')
    return this.get(r.id, new Date(r.draft.start).toISOString())
  }
  update(value: unknown) {
    const identity = calendarIdentity(value), draft = calendarDraft(value)
    const { records } = this.mutate({ requestId: randomUUID(), operation: 'update', ...identity, draft })
    const changed = records.at(-1)!
    return this.get(changed.id, new Date(draft.start).toISOString())
  }
  remove(value: unknown) { this.mutate({ requestId: randomUUID(), operation: 'delete', ...calendarIdentity(value) }); return { ok: true } }
  async connect() {
    this.setMeta('appleControl', randomUUID())
    const identity = this.sourceIdentity()
    const result = await this.native.connect()
    // Permission can outlive the user's intent: neither granting a stale prompt nor a late read may undo an erase/disconnect.
    if (this.sourceIdentity() !== identity) return this.apple()
    this.app.db.setSetting('calendar.apple.enabled', true)
    this.setMeta('applePermission', result.permission)
    if (result.permission === 'granted') {
      const from = new Date(); from.setHours(0, 0, 0, 0)
      await this.importApple(from.toISOString(), new Date(+from + 31 * 86400000).toISOString(), true)
      if (this.sourceIdentity() === identity) void this.warmApple().catch(() => undefined)
    }
    return this.apple()
  }
  disconnect() { this.setMeta('appleControl', randomUUID()); this.app.db.setSetting('calendar.apple.enabled', false); return this.apple() }
  async warmApple(force = false) {
    if (!this.apple().enabled || !this.app.realMac) return
    const identity = this.sourceIdentity()
    if (this.warming && this.warmingIdentity === identity) return this.warming
    const work = (async () => {
      const from = new Date(); from.setDate(from.getDate() - 31); from.setHours(0, 0, 0, 0)
      // A persisted year ahead is available to the iPhone without its Mac. Reads never request permission.
      for (let i = 0; i < 5; i++) {
        if (!this.apple().enabled || this.sourceIdentity() !== identity) break
        const to = new Date(+from + 90 * 86400000)
        await this.importApple(from.toISOString(), to.toISOString(), force)
        from.setTime(+to)
      }
    })().finally(() => { if (this.warming === work) this.warming = undefined })
    this.warming = work; this.warmingIdentity = identity
    return work
  }
  async importApple(from: string, to: string, force = false): Promise<void> {
    if (!this.apple().enabled || !this.app.realMac) return
    const identity = this.sourceIdentity(), key = `${identity}/${from}/${to}`, prior = this.imports.get(key)
    if (prior?.pending) return prior.pending
    if (!force && prior && Date.now() - prior.at < 300000) return
    // Native reads are serialized across overlapping ranges. A late, older response cannot overwrite a newer snapshot.
    const pending = this.importQueue.then(async () => {
      if (!this.apple().enabled || this.sourceIdentity() !== identity) return
      try {
        const source = await this.native.snapshot(from, to, true)
        // An import that was in flight when the person disconnected or erased data cannot put it back.
        if (!this.apple().enabled || this.sourceIdentity() !== identity) return
        this.setMeta('applePermission', source.permission)
        if (source.permission !== 'granted') return
        const seen = new Set<string>()
        let changed = false
        this.app.db.tx(() => {
          for (const e of source.events) {
            const sourceKey = `${e.id}@${e.occurrence}`, id = `apple:${sha256(sourceKey)}`
            seen.add(id)
            const old = this.record(id)
            if (old?.modified) continue
            const draft: CalendarDraft = { title: e.title || say('calendar.untitled'), calendarId: FARO_CALENDAR_ID, start: e.start, end: e.end, allDay: e.allDay, timeZone: normalizeCalendarTimeZone(e.timeZone, normalizeCalendarTimeZone(source.timeZone, 'UTC')),
              location: e.location, notes: e.notes, reminderMinutes: e.reminderMinutes, repeat: 'none' }
            // The same Apple version read differently is read again: an all-day copy the helper once gave with its
            // last day as the end (one-day events lost, trips a day short) is put right on the next read.
            if (!old?.deleted && old?.source?.version === e.version && old.draft.start === draft.start && old.draft.end === draft.end && old.draft.allDay === draft.allDay) continue
            this.save({ id, draft, version: '', revision: 0, deleted: false, exclusions: [], modified: false,
              source: { kind: 'apple', calendar: source.calendars.find((c) => c.id === e.calendarId)?.title ?? 'Apple', key: sourceKey, version: e.version } })
            changed = true
          }
          // Only a complete successful read proves an imported occurrence disappeared. User edits stay local.
          // An imported occurrence whose dates lie inside the range it was read for (its bounds are the civil dates of its
          // zone: up to a day off the UTC ones the span keeps).
          if (!source.truncated) for (const old of this.recordsIn(Date.parse(from) - 2 * 86400000, Date.parse(to) + 2 * 86400000)) if (old.source && !old.modified && !old.deleted && !seen.has(old.id)) {
            const bounds = calendarDraftBounds(old.draft)
            if (bounds.start >= Date.parse(from) && bounds.end <= Date.parse(to)) {
              this.save({ ...old, deleted: true, draft: { ...old.draft, title: '', location: '', notes: '' } })
              changed = true
            }
          }
          const previous = this.meta<string | null>('appleUpdatedAt', null)
          if (Number.isFinite(Date.parse(source.updatedAt)) && (!previous || Date.parse(source.updatedAt) >= Date.parse(previous))) this.setMeta('appleUpdatedAt', source.updatedAt)
          this.setMeta('appleFailed', false)
        })
        if (changed) bus.publish({ type: 'calendar.changed' } as any)
      } catch { if (this.apple().enabled && this.sourceIdentity() === identity) this.setMeta('appleFailed', true) }
    }).finally(() => { this.imports.set(key, { at: Date.now() }); if (this.imports.size > 50) this.imports.delete(this.imports.keys().next().value!) })
    this.importQueue = pending.catch(() => undefined)
    this.imports.set(key, { at: Date.now(), pending }); return pending
  }
}
