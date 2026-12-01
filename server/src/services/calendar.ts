import type { App } from '../app.ts'
import type { CalendarDraft, CalendarEvent, CalendarIdentity, CalendarSnapshot } from '../../../shared/calendar.ts'
import { EngineError, nativeComputerEngine } from '../tools/computer.ts'
import { UserError, sha256 } from '../util.ts'
import { say } from '../i18n/index.ts'
import { CalendarReceipts } from './calendar-receipts.ts'
import { validateCalendarDraft, CalendarInputError } from '../../../shared/calendar-model.ts'

type Engine = { call<T>(command: string, args: Record<string, unknown>, timeout?: number): Promise<T> }
const instances = new WeakMap<App, NativeCalendar>()
export function nativeCalendar(app: App): NativeCalendar {
  let calendar = instances.get(app)
  if (!calendar) { calendar = new NativeCalendar(app); instances.set(app, calendar) }
  return calendar
}
const invalid = () => new UserError(say('calendar.invalid_event'))
const text = (v: unknown, max: number, required = false) => {
  if (typeof v !== 'string' || v.length > max || (required && !v.trim())) throw invalid()
  return v
}
function instant(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid()
  // Date.parse normalizes impossible civil dates such as February 30. Validate before applying the offset.
  civil(value.slice(0, 10))
  const clock = value.slice(11, 19).split(':').map(Number)
  if (clock[0] > 23 || clock[1] > 59 || (clock[2] ?? 0) > 59) throw invalid()
  return new Date(value).toISOString()
}
function civil(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw invalid()
  return value
}
export function calendarRange(from: unknown, to: unknown) {
  const range = { from: instant(from), to: instant(to) }
  const days = (Date.parse(range.to) - Date.parse(range.from)) / 86400000
  if (days <= 0 || days > 94) throw new UserError(say('calendar.invalid_range'))
  return range
}
export function calendarIdentity(value: unknown): CalendarIdentity {
  const o = value as Partial<CalendarIdentity> | null
  if (!o || typeof o !== 'object') throw invalid()
  const id = text(o.id, 1024, true), occurrence = instant(o.occurrence)
  if (typeof o.version !== 'string' || !/^[a-f0-9]{64}$/.test(o.version)) throw invalid()
  return { id, occurrence, version: o.version }
}
export function calendarDraft(value: unknown): CalendarDraft {
  try { return validateCalendarDraft(value) }
  catch (e) { throw e instanceof CalendarInputError ? new UserError(say(`calendar.${e.code}`)) : e }
}

/** Native Apple adapter: read-only imports and separately approved, explicit external writes. */
export class NativeCalendar {
  private reads = new Map<string, Promise<CalendarSnapshot>>()
  private writes = new Map<string, { hash: string; result: Promise<CalendarEvent>; settled: boolean }>()
  private app: Pick<App, 'realMac'>
  private helper: () => Engine
  private receipts?: CalendarReceipts
  constructor(app: Pick<App, 'realMac'> & Partial<Pick<App, 'db'>>, helper: () => Engine = () => nativeComputerEngine(app as App), receipts?: CalendarReceipts) {
    this.app = app; this.helper = helper
    this.receipts = receipts ?? (app.db ? new CalendarReceipts(app.db.raw) : undefined)
  }
  private async call<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    if (!this.app.realMac) throw new UserError(say('calendar.unavailable'), 409)
    try {
      return await this.helper().call<T>('calendar', { payload: JSON.stringify({ ...fields, op }), timeout: op === 'connect' ? 120 : 30 }, op === 'connect' ? 125000 : 35000)
    } catch (e) {
      // Only exact structured codes emitted by our pre-save guards prove there was no side effect.
      // A transport/internal diagnostic may quote arbitrary event text; its words never classify certainty.
      const safe = ['calendar_permission', 'calendar_invalid_event', 'calendar_invalid_range', 'calendar_invalid_date', 'calendar_not_found', 'calendar_read_only', 'calendar_conflict']
      if (e instanceof EngineError && safe.includes(e.code)) {
        const code = e.code.slice('calendar_'.length)
        throw new UserError(say(`calendar.${code}` as any), code === 'conflict' ? 409 : code === 'not_found' ? 404 : 400)
      }
      throw new UserError(say('calendar.failed'), 503)
    }
  }
  connect() { return this.call<{ permission: CalendarSnapshot['permission'] }>('connect') }
  snapshot(from: unknown, to: unknown, includeNotes = false): Promise<CalendarSnapshot> {
    const range = calendarRange(from, to)
    if (!this.app.realMac) return Promise.resolve({ permission: 'unavailable', calendars: [], events: [], defaultCalendarId: null, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, updatedAt: new Date().toISOString() })
    const key = `${range.from}|${range.to}|${includeNotes}`
    const pending = this.reads.get(key)
    if (pending) return pending
    const result = this.call<CalendarSnapshot>('snapshot', { ...range, ...(includeNotes ? { includeNotes } : {}) }).finally(() => this.reads.delete(key))
    this.reads.set(key, result)
    return result
  }
  get(id: unknown, occurrence: unknown) {
    return this.call<CalendarEvent>('get', { id: text(id, 1024, true), occurrence: instant(occurrence) })
  }
  create(value: unknown, requestId: unknown): Promise<CalendarEvent> {
    const draft = calendarDraft(value)
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) throw invalid()
    const hash = sha256(JSON.stringify(draft)), old = this.writes.get(requestId)
    if (old) {
      if (old.hash !== hash) throw new UserError(say('calendar.conflict'), 409)
      return old.result
    }
    if (!this.app.realMac) return Promise.reject(new UserError(say('calendar.unavailable'), 409))
    if (!this.receipts) return Promise.reject(new UserError(say('calendar.failed'), 503))
    for (const [key, receipt] of this.writes) {
      if (this.writes.size < 512) break
      if (receipt.settled) this.writes.delete(key)
    }
    if ([...this.writes.values()].filter((r) => !r.settled).length >= 32) throw new UserError(say('calendar.busy'), 429)
    let claim: ReturnType<CalendarReceipts['claim']>
    try { claim = this.receipts.claim(requestId, hash) }
    catch { return Promise.reject(new UserError(say('calendar.failed'), 503)) }
    if (!claim.owner && claim.receipt.draft_hash !== hash) throw new UserError(say('calendar.conflict'), 409)
    if (!claim.owner && claim.receipt.state === 'pending') return Promise.reject(new UserError(say('calendar.uncertain'), 409))
    // A restarted server reads the previously saved identity; it never issues another create for this receipt.
    const result = (claim.owner ? this.call<CalendarEvent>('create', { ...draft }).then((event) => {
      try { this.receipts!.saved(requestId, event.id, event.occurrence) }
      catch { throw new UserError(say('calendar.uncertain'), 503) }
      return event
    }).catch((error) => {
      // Only a known rejection before saving may release the tombstone. Uncertain outcomes survive a crash.
      if (error instanceof UserError && error.status < 500) {
        this.receipts!.rejected(requestId)
        this.writes.delete(requestId)
      }
      throw error
    }) : this.get(claim.receipt.event_id, claim.receipt.occurrence)).finally(() => {
      const receipt = this.writes.get(requestId); if (receipt) receipt.settled = true
    })
    this.writes.set(requestId, { hash, result, settled: false })
    return result
  }
  update(value: unknown) {
    const identity = calendarIdentity(value), draft = calendarDraft(value)
    return this.call<CalendarEvent>('update', { ...draft, ...identity })
  }
  remove(value: unknown) { return this.call<{ ok: boolean }>('delete', { ...calendarIdentity(value) }) }
}
