import { FARO_CALENDAR_ID, type CalendarChanges, type CalendarDraft, type CalendarMutation, type CalendarRecord, type CalendarSnapshot } from '../../../shared/calendar.ts'
import { localCalendarSnapshot, recordEvents, validateCalendarDraft } from '../../../shared/calendar-model.ts'

export interface CalendarPending {
  mutation: CalendarMutation
  local: CalendarRecord[]
  parent?: string
  attempted?: boolean
  issue?: string
}
export interface CalendarReplicaData {
  records: CalendarRecord[]
  pending: CalendarPending[]
  cursor: number
  storeId?: string
  apple?: CalendarSnapshot['apple']
  lastSync?: string
  serverChanged?: boolean
}
export interface CalendarPersistence {
  load(): Promise<CalendarReplicaData | undefined>
  save(data: CalendarReplicaData): Promise<void>
}
export interface CalendarRemote {
  changes(cursor: number): Promise<CalendarChanges>
  mutate(mutation: CalendarMutation): Promise<{ records: CalendarRecord[] }>
}
const empty = (): CalendarReplicaData => ({ records: [], pending: [], cursor: 0 })
const merge = (before: CalendarRecord[], rows: CalendarRecord[]) => {
  const map = new Map(before.map((r) => [r.id, r]))
  for (const row of rows) { const old = map.get(row.id); if (!old || row.revision >= old.revision) map.set(row.id, row) }
  return [...map.values()]
}

/** Each device owns a durable copy and an idempotent outbox. A conflict never silently replaces either edit. */
export class CalendarReplica {
  private data = empty()
  private persistence: CalendarPersistence
  private uuid: () => string
  private listeners = new Set<() => void>()
  private writing: Promise<unknown> = Promise.resolve()
  private syncing?: Promise<void>
  private disposed = false
  readonly ready: Promise<void>
  constructor(persistence: CalendarPersistence, uuid = () => crypto.randomUUID()) {
    this.persistence = persistence; this.uuid = uuid
    this.ready = persistence.load().then((data) => { if (!this.disposed) { if (data) this.data = data; this.emit() } })
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  state = () => this.data
  private emit() { for (const listener of this.listeners) listener() }
  private async write<T>(change: (data: CalendarReplicaData) => T): Promise<T> {
    await this.ready
    const next = this.writing.then(async () => {
      if (this.disposed) throw Error('calendar_closed')
      const data = structuredClone(this.data), result = change(data)
      await this.persistence.save(data)
      this.data = data; this.emit(); return result
    })
    this.writing = next.catch(() => undefined)
    return next
  }
  async dispose() { this.disposed = true; await this.ready.catch(() => undefined); await this.writing; this.data = empty(); this.emit(); this.listeners.clear() }
  isDisposed() { return this.disposed }
  /** The pairing response proves which store accepted the code, before the first offline edit is possible. */
  async bindPairing(storeId?: string) {
    await this.write((data) => {
      if (data.storeId) {
        // Returning to the original Mac can resume its queue. The next pull still checks erasure and revision rewind.
        if (storeId === data.storeId) data.serverChanged = false
        return
      }
      if (data.records.length || data.pending.length) data.serverChanged = true
      else if (storeId) data.storeId = storeId
    })
  }
  records() {
    const map = new Map(this.data.records.map((r) => [r.id, r]))
    for (const p of this.data.pending) for (const r of p.local) map.set(r.id, r)
    return [...map.values()]
  }
  snapshot(from: string, to: string) {
    const pending = new Set(this.data.pending.flatMap((p) => p.local.map((r) => r.id)))
    const snapshot = localCalendarSnapshot(this.records(), from, to)
    return { ...snapshot, events: snapshot.events.map((e) => ({ ...e, pending: pending.has(e.id) })), apple: this.data.apple }
  }
  event(id: string, occurrence: string) {
    const record = this.records().find((r) => r.id === id)
    return record && recordEvents(record, new Date(Date.parse(occurrence) - 1).toISOString(), new Date(Date.parse(occurrence) + 1).toISOString()).find((e) => e.occurrence === occurrence)
  }
  async edit(operation: CalendarMutation['operation'], draft?: CalendarDraft, identity?: { id: string; occurrence: string; version: string }) {
    if (operation !== 'delete') { draft = validateCalendarDraft(draft); if (draft.calendarId !== FARO_CALENDAR_ID) throw Error('invalid_event') }
    return this.write((data) => {
      const current = new Map(data.records.map((r) => [r.id, r]))
      for (const p of data.pending) for (const r of p.local) current.set(r.id, r)
      const requestId = this.uuid(), id = identity?.id ?? `faro:${requestId}`, old = current.get(id)
      if (operation !== 'create' && (!identity || !old || old.deleted || old.version !== identity.version)) throw Error('conflict')
      const version = (this.uuid() + this.uuid()).replaceAll('-', '')
      const mutation: CalendarMutation = { requestId, operation, id, ...(identity ? { occurrence: identity.occurrence, version: identity.version } : {}), ...(draft ? { draft } : {}) }
      let local: CalendarRecord[]
      if (operation === 'create') local = [{ id, draft: draft!, version, revision: 0, deleted: false, exclusions: [], modified: true }]
      else if (old!.draft.repeat !== 'none') {
        local = [{ ...old!, exclusions: [...old!.exclusions, identity!.occurrence], version, modified: true }]
        if (draft) local.push({ id: `faro:${requestId}`, draft: { ...draft, repeat: 'none' }, version, revision: 0, deleted: false, exclusions: [], modified: true })
      } else local = [{ ...old!, version, modified: true, ...(draft ? { draft } : { deleted: true }) }]
      const parent = data.pending.findLast((p) => p.local.some((r) => r.id === id && r.version === identity?.version))?.mutation.requestId
      data.pending.push({ mutation, local, ...(parent ? { parent } : {}) })
      return local.at(-1)!
    })
  }
  sync(remote: CalendarRemote): Promise<void> {
    if (this.syncing) return this.syncing
    this.syncing = this.performSync(remote).finally(() => { this.syncing = undefined })
    return this.syncing
  }
  private async pull(remote: CalendarRemote) {
    await this.ready
    if (this.data.serverChanged) return
    let more = true
    while (more) {
      const response = await remote.changes(this.data.cursor)
      let reset = false
      await this.write((data) => {
        if (data.storeId && data.storeId !== response.storeId) {
          if (response.erasedStoreIds?.includes(data.storeId)) { Object.assign(data, empty(), { storeId: response.storeId, serverChanged: false, apple: response.apple }); reset = true }
          else data.serverChanged = true
          return
        }
        if (response.rewound) { data.serverChanged = true; return }
        data.storeId = response.storeId; data.apple = response.apple
        data.records = merge(data.records, response.records); data.cursor = response.cursor
      })
      if (this.data.serverChanged) return
      more = reset || response.more
    }
  }
  private async performSync(remote: CalendarRemote) {
    await this.pull(remote)
    if (this.data.serverChanged) return
    // Bound one pass; a foreground edit can keep adding operations while the radio is working.
    for (let i = 0; i < 200; i++) {
      if (this.disposed) return
      const next = this.data.pending.find((p) => !p.issue && (!p.parent || !this.data.pending.some((parent) => parent.mutation.requestId === p.parent)))
      if (!next) break
      const mutation = structuredClone(next.mutation)
      await this.write((data) => { const p = data.pending.find((p) => p.mutation.requestId === mutation.requestId); if (p) p.attempted = true })
      try {
        const result = await remote.mutate(mutation)
        await this.write((data) => {
          data.records = merge(data.records, result.records)
          data.pending = data.pending.filter((p) => p.mutation.requestId !== mutation.requestId)
          for (const child of data.pending) if (child.parent === mutation.requestId) {
            const saved = result.records.find((r) => r.id === child.mutation.id)
            if (saved) child.mutation.version = saved.version
            delete child.parent
          }
        })
      } catch (error) {
        const status = (error as { status?: number }).status
        if (!status || ![400, 404, 409, 410, 422].includes(status)) throw error
        await this.write((data) => { const p = data.pending.find((p) => p.mutation.requestId === mutation.requestId); if (p) p.issue = String((error as Error).message) })
      }
    }
    await this.pull(remote)
    await this.write((data) => { data.lastSync = new Date().toISOString() })
  }
  /** Keep both versions only when the person explicitly asks; a background sync never duplicates a conflict. */
  async resolve(requestId: string, keepAsNew: boolean) {
    let draft: CalendarDraft | undefined
    await this.write((data) => {
      const entry = data.pending.find((p) => p.mutation.requestId === requestId)
      if (!entry?.issue || data.serverChanged) return
      const removed = new Set([requestId])
      for (const p of data.pending) if (p.parent && removed.has(p.parent)) removed.add(p.mutation.requestId)
      for (const p of data.pending) if (removed.has(p.mutation.requestId)) draft = p.local.at(-1)?.deleted ? undefined : p.local.findLast((r) => !r.deleted)?.draft ?? draft
      data.pending = data.pending.filter((p) => !removed.has(p.mutation.requestId))
      if (keepAsNew && draft) {
        const id = this.uuid(), version = (this.uuid() + this.uuid()).replaceAll('-', '')
        const copy = { ...draft, calendarId: FARO_CALENDAR_ID, repeat: 'none' as const }
        data.pending.push({ mutation: { requestId: id, operation: 'create', id: `faro:${id}`, draft: copy }, local: [{ id: `faro:${id}`, draft: copy, version, revision: 0, deleted: false, exclusions: [], modified: true }] })
      }
    })
  }
  /** Only after an explicit UI choice to use a replacement Mac calendar. */
  async useReplacement() { await this.write((data) => { Object.keys(data).forEach((key) => delete (data as any)[key]); Object.assign(data, empty()) }) }
}
