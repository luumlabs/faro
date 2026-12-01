import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import type { App } from '../src/app.ts'
import { InternalCalendar, internalCalendar } from '../src/services/internal-calendar.ts'
import { calendarTools, appleCalendarTools } from '../src/tools/calendar.ts'
import { toolsFor } from '../src/tools/registry.ts'
import { eraseData, exportData } from '../src/gate/privacy.ts'
import { nativeCalendar } from '../src/services/calendar.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'
import { CalendarReplica, type CalendarReplicaData } from './support/calendar-replica.ts'
import type { CalendarDraft, CalendarSnapshot, CalendarMutation } from '../../shared/calendar.ts'
import { internalAgenda } from '../src/services/today.ts'
import { localCalendarSnapshot } from '../../shared/calendar-model.ts'

const from = '2026-11-01T00:00:00Z', to = '2026-12-01T00:00:00Z'
const draft: CalendarDraft = { calendarId: 'faro', title: 'Dinner', start: '2026-11-07T22:00:00.000Z', end: '2026-11-07T23:00:00.000Z', allDay: false, timeZone: 'America/New_York', location: '', notes: 'Bring a book', repeat: 'none', reminderMinutes: 15 }
function fresh(t: any, realMac = false) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-internal-calendar-')), db = new Db(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const calls: string[] = []
  let source: CalendarSnapshot = { permission: 'granted', calendars: [{ id: 'native', title: 'Personal', account: 'Apple', writable: true, color: '#123456' }], events: [], defaultCalendarId: 'native', timeZone: 'America/New_York', updatedAt: new Date().toISOString() }
  const app = { db, realMac } as App
  const calendar = new InternalCalendar(app, { connect: async () => { calls.push('connect'); return { permission: source.permission } },
    snapshot: async (_from, _to, notes) => { calls.push(`snapshot:${notes}`); return source } })
  return { app, db, dir, calendar, calls, source: () => source, setSource: (value: CalendarSnapshot) => { source = value } }
}
function mutation(value = draft): CalendarMutation { const requestId = randomUUID(); return { requestId, id: `faro:${requestId}`, operation: 'create', draft: value } }
function replica(initial?: CalendarReplicaData) {
  let saved = initial && structuredClone(initial), fail = false
  const store = { load: async () => saved && structuredClone(saved), save: async (value: CalendarReplicaData) => { if (fail) throw Error('disk full'); saved = structuredClone(value) } }
  return { client: new CalendarReplica(store), restart: () => new CalendarReplica(store), saved: () => saved!, fail: () => { fail = true } }
}
const remote = (calendar: InternalCalendar) => ({ changes: async (cursor: number) => calendar.changes(cursor), mutate: async (m: CalendarMutation) => calendar.mutate(m) })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }

test('pending Apple permission cannot undo a privacy erase or disconnect', async t => {
  for (const action of ['erase', 'disconnect'] as const) {
    const f = fresh(t, true), permission = deferred<{ permission: 'granted' }>()
    let reads = 0
    const calendar = new InternalCalendar(f.app, { connect: () => permission.promise, snapshot: async () => { reads++; return f.source() } })
    const before = calendar.changes().storeId, connecting = calendar.connect()
    if (action === 'erase') eraseData(f.db, f.dir); else calendar.disconnect()
    permission.resolve({ permission: 'granted' }); await connecting
    assert.equal(calendar.apple().enabled, false, action)
    assert.equal(reads, 0, action); assert.equal(calendar.records().length, 0)
    if (action === 'erase') assert.notEqual(calendar.changes().storeId, before)
  }
})
test('an Apple read in flight cannot put data back after erase or a new consent generation', async t => {
  for (const action of ['erase', 'reconnect'] as const) {
    const f = fresh(t, true), source = deferred<CalendarSnapshot>(), started = deferred<void>()
    const event = { ...f.calendar.create(draft, randomUUID()), id: 'private-native-event' }
    const calendar = new InternalCalendar(f.app, { connect: async () => ({ permission: 'granted' }), snapshot: () => { started.resolve(); return source.promise } })
    f.db.setSetting('calendar.apple.enabled', true)
    const importing = calendar.importApple(from, to, true); await started.promise
    if (action === 'erase') eraseData(f.db, f.dir)
    else { calendar.disconnect(); f.db.setSetting('calendar.apple.enabled', true) }
    source.resolve({ ...f.source(), events: [event] }); await importing
    assert.equal(calendar.records().filter(r => r.source).length, 0, action)
    assert.equal(calendar.apple().updatedAt, null, action)
  }
})
test('complete Apple snapshots remove the first all-day occurrence at the local boundary, never a partial day', async t => {
  for (const [zone, start, end, first, last] of [
    ['America/New_York', '2027-11-01', '2027-11-02', '2027-11-01T04:00:00Z', '2027-11-02T04:00:00Z'],
    ['America/Santiago', '2026-09-06', '2026-09-07', '2026-09-06T04:00:00Z', '2026-09-07T03:00:00Z'],
    ['America/Sao_Paulo', '2018-11-04', '2018-11-05', '2018-11-04T03:00:00Z', '2018-11-05T02:00:00Z'],
  ]) {
    const f = fresh(t, true)
    const allDay = { ...draft, allDay: true, start, end, timeZone: zone }
    const event = { ...f.calendar.create(allDay, randomUUID()), id: 'native-all-day' }
    f.db.setSetting('calendar.apple.enabled', true)
    f.setSource({ ...f.source(), events: [event] })
    await f.calendar.importApple(first, last, true)
    const copy = f.calendar.records().find(r => r.source)!
    f.setSource({ ...f.source(), events: [] })
    await f.calendar.importApple(new Date(Date.parse(first) + 3600000).toISOString(), last, true)
    assert.equal(f.calendar.record(copy.id)?.deleted, false, zone)
    await f.calendar.importApple(first, last, true)
    assert.equal(f.calendar.record(copy.id)?.deleted, true, zone)
  }
})
test('Apple all-day events come with an exclusive end and show on every day they cover; copies read with their last day as end are put right', async t => {
  const f = fresh(t, true)
  f.db.setSetting('calendar.apple.enabled', true)
  const base = { ...f.calendar.create({ ...draft, allDay: true, start: '2026-11-13', end: '2026-11-14', timeZone: 'Europe/Madrid' }, randomUUID()), calendarId: 'native' }
  // What macctl gives today: a day off on the 13th, and a trip from the 20th to the 22nd, both included.
  const dayOff = { ...base, id: 'native-day-off', key: 'native-day-off@x', occurrence: '2026-11-12T23:00:00.000Z', version: 'a'.repeat(64), title: 'Día libre', start: '2026-11-13', end: '2026-11-14' }
  const trip = { ...base, id: 'native-trip', key: 'native-trip@x', occurrence: '2026-11-19T23:00:00.000Z', version: 'b'.repeat(64), title: 'Viaje', start: '2026-11-20', end: '2026-11-23' }
  // What an earlier helper gave for the same versions: the last day as the end.
  f.setSource({ ...f.source(), events: [{ ...dayOff, end: '2026-11-13' }, { ...trip, end: '2026-11-22' }] })
  await f.calendar.importApple(from, to, true)
  f.setSource({ ...f.source(), events: [dayOff, trip] })
  await f.calendar.importApple(from, to, true)
  const shown = f.calendar.snapshot(from, to).events.filter(e => e.source)
  assert.deepEqual(shown.map(e => [e.title, e.start, e.end]), [['Día libre', '2026-11-13', '2026-11-14'], ['Viaje', '2026-11-20', '2026-11-23']])
  // Read again unchanged, nothing is written.
  const revision = f.calendar.changes().cursor
  await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.changes().cursor, revision)
})
test('Foundation fixed-offset events import, render, replicate and edit without changing instants', async t => {
  const f = fresh(t, true), phone = replica()
  const event = { ...f.calendar.create(draft, randomUUID()), id: 'native-fixed-zone', timeZone: 'GMT+0530' }
  f.db.setSetting('calendar.apple.enabled', true)
  f.setSource({ ...f.source(), events: [event] }); await f.calendar.importApple(from, to, true)
  const copy = f.calendar.snapshot(from, to).events.find(e => e.source)!
  assert.equal(copy.timeZone, 'GMT+0530'); assert.equal(copy.start, draft.start)
  await phone.client.sync(remote(f.calendar))
  const offline = phone.client.snapshot(from, to).events.find(e => e.source)!
  await phone.client.edit('update', { ...draft, timeZone: offline.timeZone, title: 'Edited offline' }, offline)
  await phone.client.sync(remote(f.calendar))
  assert.equal(f.calendar.get(copy.id, copy.occurrence).title, 'Edited offline')
  assert.equal(f.calendar.get(copy.id, copy.occurrence).start, draft.start)
})
test('Apple reads are ordered across ranges and last-updated never moves backwards', async t => {
  const f = fresh(t, true), first = deferred<CalendarSnapshot>(), entered = deferred<void>()
  let reads = 0
  const event = { ...f.calendar.create(draft, randomUUID()), id: 'native-event' }
  const calendar = new InternalCalendar(f.app, { connect: async () => ({ permission: 'granted' }), snapshot: async () => {
    reads++; if (reads === 1) { entered.resolve(); return first.promise }
    return { ...f.source(), updatedAt: '2026-11-06T12:00:00Z', events: [{ ...event, title: 'Second read', version: 'b'.repeat(64) }] }
  } })
  f.db.setSetting('calendar.apple.enabled', true)
  const a = calendar.importApple(from, to, true); await entered.promise
  const b = calendar.importApple('2026-11-02T00:00:00Z', to, true)
  await Promise.resolve(); assert.equal(reads, 1)
  first.resolve({ ...f.source(), updatedAt: '2026-11-07T12:00:00Z', events: [event] }); await Promise.all([a, b])
  assert.equal(reads, 2)
  assert.equal(calendar.records().find(r => r.source)!.draft.title, 'Second read')
  assert.equal(calendar.apple().updatedAt, '2026-11-07T12:00:00Z')
})

test('internal CRUD is durable, versioned, idempotent, independent of Apple and visible in Today', t => {
  const { app, calendar, calls } = fresh(t)
  const m = mutation(), result = calendar.mutate(m).records[0]
  assert.deepEqual(calendar.mutate(m).records, [result])
  assert.equal(calendar.snapshot(from, to).events.length, 1)
  assert.equal(internalAgenda(app, new Date(from), new Date(to))[0].title, 'Dinner')
  const event = calendar.get(result.id, draft.start)
  const changed = calendar.update({ ...draft, ...event, title: 'Lunch' })
  assert.equal(changed.title, 'Lunch')
  assert.throws(() => calendar.update({ ...draft, ...event, title: 'Stale' }), { status: 409 })
  assert.throws(() => calendar.mutate(m), { status: 409 }) // old receipt cannot silently acknowledge an intervening edit
  calendar.remove(changed)
  assert.equal(calendar.snapshot(from, to).events.length, 0)
  assert.equal(calendar.record(result.id)?.draft.notes, '')
  assert.deepEqual(calls, [])
  assert.equal(calendar.changes().records.length, 1)
})
test('Apple import only reads, keeps notes, deduplicates, tracks changes, and preserves local edits', async t => {
  const f = fresh(t, true)
  const sourceEvent = { ...f.calendar.create(draft, randomUUID()), id: 'native-event', calendarId: 'native', version: 'a'.repeat(64) }
  f.setSource({ ...f.source(), events: [sourceEvent] })
  await f.calendar.importApple(from, to); assert.equal(f.calls.length, 0)
  f.db.setSetting('calendar.apple.enabled', true)
  await f.calendar.importApple(from, to, true)
  const copy = f.calendar.records().find(r => r.source)!
  assert.equal(copy.draft.notes, draft.notes)
  assert.equal(copy.draft.calendarId, 'faro')
  await f.calendar.importApple(from, to, true); assert.equal(f.calendar.record(copy.id)?.version, copy.version)
  f.setSource({ ...f.source(), events: [{ ...sourceEvent, title: 'Moved in Apple', version: 'b'.repeat(64) }] })
  await f.calendar.importApple(from, to, true); assert.equal(f.calendar.record(copy.id)?.draft.title, 'Moved in Apple')
  f.calendar.update({ ...f.calendar.get(copy.id, draft.start), title: 'My own copy' })
  f.setSource({ ...f.source(), events: [{ ...sourceEvent, title: 'Another external change', version: 'c'.repeat(64) }] })
  await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.record(copy.id)?.draft.title, 'My own copy')
  assert.ok(f.calls.every(c => c === 'snapshot:true'))
})
test('revoked/truncated reads never erase copies; complete deletion does, and restoration is imported', async t => {
  const f = fresh(t, true), event = { ...f.calendar.create(draft, randomUUID()), id: 'apple-event', version: 'a'.repeat(64) }
  f.db.setSetting('calendar.apple.enabled', true)
  f.setSource({ ...f.source(), events: [event] }); await f.calendar.importApple(from, to, true)
  const copy = f.calendar.records().find(r => r.source)!
  f.setSource({ ...f.source(), permission: 'denied', events: [] }); await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.record(copy.id)?.deleted, false)
  f.setSource({ ...f.source(), permission: 'granted', truncated: true }); await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.record(copy.id)?.deleted, false)
  f.setSource({ ...f.source(), truncated: false }); await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.record(copy.id)?.deleted, true)
  f.setSource({ ...f.source(), events: [event] }); await f.calendar.importApple(from, to, true)
  assert.equal(f.calendar.record(copy.id)?.deleted, false)
})
test('offline create/edit/restart/delete syncs once across two devices; persisted drafts survive radio failures', async t => {
  const { calendar } = fresh(t), phone = replica(), mac = replica()
  await phone.client.ready
  const local = await phone.client.edit('create', draft)
  const event = phone.client.snapshot(from, to).events[0]
  await phone.client.edit('update', { ...draft, title: 'Offline edit' }, event)
  const restarted = phone.restart(); await restarted.ready
  assert.equal(restarted.snapshot(from, to).events[0].title, 'Offline edit')
  assert.equal(calendar.records().length, 0)
  await restarted.sync(remote(calendar)); await mac.client.sync(remote(calendar))
  assert.equal(calendar.records().length, 1)
  assert.equal(restarted.state().pending.length, 0)
  assert.equal(mac.client.snapshot(from, to).events[0].title, 'Offline edit')
  assert.equal(mac.client.snapshot(from, to).events[0].id, local.id)
  await restarted.edit('delete', undefined, restarted.snapshot(from, to).events[0])
  assert.equal(restarted.snapshot(from, to).events.length, 0)
  await restarted.sync(remote(calendar)); await mac.client.sync(remote(calendar))
  assert.equal(mac.client.snapshot(from, to).events.length, 0)
})
test('lost acknowledgement and retries do not duplicate; storage failure never claims a save', async t => {
  const { calendar } = fresh(t), phone = replica(), r = remote(calendar)
  await phone.client.edit('create', draft)
  await assert.rejects(phone.client.sync({ ...r, mutate: async m => { calendar.mutate(m); throw Error('radio dropped') } }))
  const restarted = phone.restart(); await restarted.sync(r)
  assert.equal(calendar.records().length, 1); assert.equal(restarted.state().pending.length, 0)
  phone.fail()
  await assert.rejects(phone.client.edit('create', draft), /disk full/)
  assert.equal(phone.client.state().pending.length, 1)
})
test('concurrent edits preserve both versions for explicit review, including edits queued behind a conflict', async t => {
  const { calendar } = fresh(t), phone = replica(), r = remote(calendar)
  const original = calendar.create(draft, randomUUID()); await phone.client.sync(r)
  await phone.client.edit('update', { ...draft, title: 'Phone first' }, original)
  await phone.client.edit('update', { ...draft, title: 'Phone latest' }, phone.client.snapshot(from, to).events[0])
  calendar.update({ ...draft, ...original, title: 'Mac latest' })
  await phone.client.sync(r)
  assert.equal(phone.client.state().pending.length, 2)
  assert.ok(phone.client.state().pending[0].issue)
  assert.equal(calendar.record(original.id)?.draft.title, 'Mac latest')
  await phone.client.resolve(phone.client.state().pending[0].mutation.requestId, true)
  await phone.client.sync(r)
  assert.deepEqual(calendar.snapshot(from, to).events.map(e => e.title).sort(), ['Mac latest', 'Phone latest'])
})
test('edits made while a write is in flight rebase only onto its acknowledged version', async t => {
  const { calendar } = fresh(t), phone = replica(), r = remote(calendar)
  await phone.client.edit('create', draft)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { release = r })
  let first = true
  const syncing = phone.client.sync({ ...r, mutate: async m => { if (first) { first = false; entered(); await gate }; return calendar.mutate(m) } })
  await started
  await phone.client.edit('update', { ...draft, title: 'Edited while syncing' }, phone.client.snapshot(from, to).events[0])
  release(); await syncing
  assert.equal(calendar.snapshot(from, to).events[0].title, 'Edited while syncing')
  assert.equal(phone.client.state().pending.length, 0)
})
test('privacy erase invalidates cached records and outboxes; replacement databases never receive old writes automatically', async t => {
  const f = fresh(t), phone = replica(), r = remote(f.calendar)
  await phone.client.edit('create', draft); await phone.client.sync(r)
  assert.equal((exportData(f.db).calendar as any[]).length, 1)
  await phone.client.edit('create', { ...draft, title: 'Not yet synced' })
  eraseData(f.db, f.dir)
  await phone.client.sync(r)
  assert.equal(phone.client.snapshot(from, to).events.length, 0); assert.equal(phone.client.state().pending.length, 0)
  assert.equal(f.calendar.apple().enabled, false)
  const other = fresh(t)
  eraseData(other.db, other.dir)
  other.calendar.create({ ...draft, title: 'Other calendar' }, randomUUID())
  await phone.client.edit('create', draft)
  await phone.client.sync(remote(other.calendar))
  assert.equal(phone.client.state().serverChanged, true)
  assert.equal(phone.client.state().pending.length, 1)
  assert.equal(other.calendar.records().length, 1)
  assert.equal(phone.client.state().storeId, f.calendar.changes().storeId)
})
test('an offline replica recognizes its exact erase lineage across repeated privacy erases', async t => {
  const f = fresh(t), phone = replica(), r = remote(f.calendar)
  await phone.client.sync(r); const first = phone.client.state().storeId!
  await phone.client.edit('create', draft)
  eraseData(f.db, f.dir); const second = f.calendar.changes().storeId
  eraseData(f.db, f.dir)
  assert.deepEqual(f.calendar.changes().erasedStoreIds, [first, second])
  await phone.client.sync(r)
  assert.equal(phone.client.state().pending.length, 0)
  assert.equal(phone.client.state().serverChanged, false)
})
test('pairing binds an empty offline copy and never transfers unbound pending writes to another store', async t => {
  const f = fresh(t), phone = replica(), other = fresh(t)
  await phone.client.bindPairing(f.calendar.changes().storeId)
  await phone.client.edit('create', draft)
  await phone.client.bindPairing(other.calendar.changes().storeId)
  await phone.client.sync(remote(other.calendar))
  assert.equal(phone.client.state().serverChanged, true)
  assert.equal(phone.client.state().pending.length, 1)
  assert.equal(other.calendar.records().length, 0)
  await phone.client.bindPairing(f.calendar.changes().storeId)
  await phone.client.sync(remote(f.calendar))
  assert.equal(phone.client.state().serverChanged, false)
  assert.equal(phone.client.state().pending.length, 0)
  assert.equal(f.calendar.records().length, 1)
  const unbound = replica()
  await unbound.client.edit('create', draft)
  await unbound.client.bindPairing(other.calendar.changes().storeId)
  await unbound.client.sync(remote(other.calendar))
  assert.equal(unbound.client.state().serverChanged, true)
  assert.equal(unbound.client.state().pending.length, 1)
  assert.equal(other.calendar.records().length, 0)
})
test('disposing waits for a pending cache load and clears in-memory data before unlinking', async () => {
  const loading = deferred<CalendarReplicaData>(), phone = new CalendarReplica({ load: () => loading.promise, save: async () => {} })
  let finished = false
  const closing = phone.dispose().then(() => { finished = true })
  await Promise.resolve(); assert.equal(finished, false)
  loading.resolve({ records: [], pending: [], cursor: 0, storeId: 'retired-store' }); await closing
  assert.equal(phone.state().storeId, undefined); assert.equal(phone.isDisposed(), true)
  await assert.rejects(phone.edit('create', draft), /calendar_closed/)
})
test('internal tools work without a native Mac; Apple writes require exact human approval even in automatic mode', async t => {
  const f = fresh(t), agent = { id: 'a', tools: ['apps'] } as any
  const app = Object.assign(f.app, { plugins: { list: () => [] }, mcp: { servers: () => [], tools: () => [] } }) as any
  const names = toolsFor(app, agent).map(t => t.name)
  for (const tool of calendarTools) assert.ok(names.includes(tool.name))
  assert.ok(!names.includes('apple_calendar_write')); assert.ok(!names.includes('reminder_create'))
  const ctx = { app, agent, depth: 0, background: false, conversationId: 'chat' } as any
  await calendarTools.find(t => t.name === 'calendar_create_event')!.run(draft as any, ctx)
  await calendarTools.find(t => t.name === 'calendar_create_event')!.run(draft as any, ctx)
  assert.equal(internalCalendar(app).snapshot(from, to).events.length, 1)
  const write = appleCalendarTools.find(t => t.name === 'apple_calendar_write')!
  const args = { ...draft, calendarId: 'native', operation: 'create' } as any
  assert.equal((await write.describe(args, ctx)).askAlways, true)
  await assert.rejects(write.run(args, ctx), /apruebe|approval/)
  await assert.rejects(write.run(args, { ...ctx, background: true }), /apruebe|approval/)
  f.db.setSetting('capabilities.disabled', ['apps']); assert.ok(!toolsFor(app, agent).some(t => t.name === 'calendar_events'))
})

test('a snapshot with thousands of imported records builds no zone formatter per record: past single events cost nothing and a zone is checked once', () => {
  const record = (n: number, start: string, end: string, timeZone: string) => ({ id: `apple:${n}`, version: 'v', revision: 1, deleted: false, exclusions: [], modified: false,
    source: { kind: 'apple' as const, calendar: 'c', key: `k${n}`, version: 'v' }, draft: { ...draft, start, end, timeZone, repeat: 'none' as const } })
  // Past occurrences (the import keeps them for ever) in a zone, and a few hundred in range in another one.
  const past = Array.from({ length: 3000 }, (_, i) => record(i, '2026-03-01T09:00:00.000Z', '2026-03-01T10:00:00.000Z', 'Pacific/Apia'))
  const inRange = Array.from({ length: 500 }, (_, i) => record(10_000 + i, '2026-11-07T09:00:00.000Z', '2026-11-07T10:00:00.000Z', 'Pacific/Chatham'))
  const RealFormat = Intl.DateTimeFormat
  let built = 0
  // @ts-expect-error a counting stand-in
  Intl.DateTimeFormat = function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) { built++; return new RealFormat(...args) }
  try {
    const snapshot = localCalendarSnapshot([...past, ...inRange], from, to)
    assert.equal(snapshot.events.length, 500, 'the ones in range are still there')
    assert.ok(built < 20, `${built} formatters built for 3500 records`)
  } finally {
    Intl.DateTimeFormat = RealFormat
  }
})

test('apple_calendar_events reads the selected range only after opt-in and treats native notes as external content', async t => {
  const f = fresh(t, true)
  const snapshot = t.mock.method(nativeCalendar(f.app), 'snapshot', async () => f.source())
  const registered: readonly Tool[] = appleCalendarTools
  const tool = registered.find(tool => tool.name === 'apple_calendar_events')!
  const ctx = { app: f.app } as ToolContext
  await assert.rejects(() => tool.run({ from, to }, ctx))
  assert.equal(snapshot.mock.callCount(), 0)
  f.db.setSetting('calendar.apple.enabled', true)
  const result = await tool.run({ from, to }, ctx)
  assert.deepEqual(snapshot.mock.calls.map(call => call.arguments), [[from, to, true]])
  assert.equal(result.tainted, true)
  assert.deepEqual(JSON.parse(result.content), f.source())
})

test('internal calendar tools preserve event identity and reject a stale deletion after an edit', async t => {
  const { app } = fresh(t)
  const registered: readonly Tool[] = calendarTools
  const ctx = { app, conversationId: 'chat', runId: 'run' } as ToolContext
  const run = (name: string, args: object) => registered.find(tool => tool.name === name)!.run(args, ctx)
  const created = JSON.parse((await run('calendar_create_event', { ...draft, requestId: randomUUID() })).content)
  const snapshot = async () => JSON.parse((await run('calendar_events', { from, to })).content)
  assert.equal((await snapshot()).events[0].id, created.id)
  const edited = JSON.parse((await run('calendar_update_event', { ...created, title: 'Edited dinner' })).content)
  assert.notEqual(edited.version, created.version)
  await assert.rejects(() => run('calendar_delete_event', created))
  assert.equal((await snapshot()).events[0].title, 'Edited dinner')
  await run('calendar_delete_event', edited)
  assert.deepEqual((await snapshot()).events, [])
})
