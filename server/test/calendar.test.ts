import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { CalendarReceipts } from '../src/services/calendar-receipts.ts'
import { EngineError } from '../src/tools/computer.ts'
import { calendarDraft, calendarIdentity, calendarRange, NativeCalendar } from '../src/services/calendar.ts'
import type { CalendarEvent } from '../../shared/calendar.ts'
const draft = { title: 'Un paseo', calendarId: 'personal', start: '2026-11-07T17:00:00-05:00', end: '2026-11-07T18:00:00-05:00', allDay: false, timeZone: 'America/New_York', location: '', notes: '', reminderMinutes: 15, repeat: 'none' as const }
const result = { id: 'native-event', occurrence: '2026-11-07T22:00:00.000Z' } as CalendarEvent
const requestId = '91beb8aa-3034-4584-9cbf-c8695d160ec5'

test('event validation preserves offsets, civil days and leap dates', () => {
  assert.equal(calendarDraft(draft).start, '2026-11-07T22:00:00.000Z')
  assert.equal(calendarDraft({ ...draft, allDay: true, start: '2028-02-29', end: '2028-03-01' }).start, '2028-02-29')
  assert.equal(calendarDraft({ ...draft, title: '  Paseo  ' }).title, 'Paseo')
})
test('impossible civil dates, unzoned times and reversed or unbounded ranges cannot reach native code', () => {
  for (const start of ['2026-02-30T12:00:00Z', '2026-11-07T24:00:00Z', '2026-11-07T12:00', '2026-13-01T12:00:00Z', 'not-a-date']) assert.throws(() => calendarDraft({ ...draft, start }))
  assert.throws(() => calendarDraft({ ...draft, allDay: true, start: '2026-02-30', end: '2026-03-02' }))
  assert.throws(() => calendarDraft({ ...draft, end: draft.start }))
  assert.throws(() => calendarRange('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'))
  assert.throws(() => calendarRange(draft.end, draft.start))
  assert.doesNotThrow(() => calendarRange('2026-10-26T04:00:00Z', '2026-12-07T05:00:00Z'))
})
test('payload and version constraints reject malformed mutations', () => {
  for (const fields of [{ title: '' }, { title: 'x'.repeat(241) }, { notes: 'x'.repeat(8001) }, { calendarId: '' }, { reminderMinutes: -1 }, { reminderMinutes: 1.5 }, { reminderMinutes: 10081 }, { repeat: 'forever' }, { timeZone: 'Nonexistent/Place' }]) assert.throws(() => calendarDraft({ ...draft, ...fields }))
  assert.throws(() => calendarDraft(null))
  assert.throws(() => calendarIdentity({ id: 'a', occurrence: draft.start, version: 'stale' }))
  assert.throws(() => calendarIdentity({ id: '', occurrence: draft.start, version: 'a'.repeat(64) }))
  assert.equal(calendarIdentity({ id: 'a', occurrence: draft.start, version: 'a'.repeat(64) }).occurrence, '2026-11-07T22:00:00.000Z')
})
test('development reads never invoke native Calendar or request permission', async () => {
  let calls = 0
  const service = new NativeCalendar({ realMac: false }, () => { calls++; throw Error('must not run') })
  assert.equal((await service.snapshot(draft.start, draft.end)).permission, 'unavailable')
  await assert.rejects(service.connect(), { status: 409 })
  await assert.rejects(service.create(draft, requestId), { status: 409 })
  assert.equal(calls, 0)
})
test('a read coalesces identical in-flight queries and never sends a connect command', async () => {
  let calls = 0, finish!: (value: any) => void
  const service = new NativeCalendar({ realMac: true, db: { raw: new DatabaseSync(':memory:') } as any }, () => ({ call: async <T>(_command: string, args: Record<string, unknown>) => { calls++; assert.equal(JSON.parse(args.payload as string).op, 'snapshot'); return new Promise<T>((resolve) => { finish = resolve }) } }))
  const first = service.snapshot(draft.start, draft.end), second = service.snapshot(draft.start, draft.end)
  assert.equal(calls, 1); finish({ permission: 'ask', calendars: [], events: [] })
  assert.deepEqual(await first, await second)
  const third = service.snapshot(draft.start, draft.end); assert.equal(calls, 2); finish({ permission: 'granted' }); await third
})
test('double submit and successful retries share one native create; changed payload with same receipt is rejected', async () => {
  let calls = 0, finish!: (value: CalendarEvent) => void
  const service = new NativeCalendar({ realMac: true, db: { raw: new DatabaseSync(':memory:') } as any }, () => ({ call: async <T>() => { calls++; return new Promise<T>((resolve) => { finish = resolve as any }) } }))
  const first = service.create(draft, requestId), second = service.create(draft, requestId)
  assert.equal(calls, 1); finish(result); assert.deepEqual(await first, await second)
  assert.deepEqual(await service.create(draft, requestId), result); assert.equal(calls, 1)
  assert.throws(() => service.create({ ...draft, title: 'Different' }, requestId), { status: 409 })
  assert.throws(() => service.create(draft, '-'.repeat(36)))
})
test('a known rejected write may retry after granting permission, but an unknown transport outcome cannot duplicate an event', async () => {
  let calls = 0
  const service = new NativeCalendar({ realMac: true, db: { raw: new DatabaseSync(':memory:') } as any }, () => ({ call: async <T>() => { calls++; if (calls === 1) throw new EngineError('precondition rejected', 'calendar_permission'); return result as T } }))
  await assert.rejects(service.create(draft, requestId), { status: 400 })
  assert.deepEqual(await service.create(draft, requestId), result); assert.equal(calls, 2)
  let uncertainCalls = 0
  const uncertain = new NativeCalendar({ realMac: true, db: { raw: new DatabaseSync(':memory:') } as any }, () => ({ call: async () => { uncertainCalls++; throw Error('timeout after save') } }))
  await assert.rejects(uncertain.create(draft, requestId), { status: 503 })
  await assert.rejects(uncertain.create(draft, requestId), { status: 503 })
  assert.equal(uncertainCalls, 1)
})
test('mutations require exact occurrence and current version; native errors retain useful HTTP status', async () => {
  const seen: any[] = []
  const service = new NativeCalendar({ realMac: true, db: { raw: new DatabaseSync(':memory:') } as any }, () => ({ call: async <T>(_command: string, args: Record<string, unknown>) => { const payload = JSON.parse(args.payload as string); seen.push(payload); if (payload.op === 'delete') throw new EngineError('precondition rejected', 'calendar_conflict'); return result as T } }))
  const identity = { id: 'instance', occurrence: draft.start, version: 'a'.repeat(64) }
  await service.update({ ...draft, ...identity })
  assert.equal(seen[0].op, 'update'); assert.equal(seen[0].version, identity.version)
  assert.equal(seen[0].occurrence, '2026-11-07T22:00:00.000Z')
  await assert.rejects(service.remove(identity), { status: 409 })
  assert.throws(() => service.remove({ id: 'instance' }))
})
