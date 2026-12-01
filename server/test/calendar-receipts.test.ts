import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeCalendar } from '../src/services/calendar.ts'
import { EngineError } from '../src/tools/computer.ts'
import { CalendarReceipts } from '../src/services/calendar-receipts.ts'
import type { CalendarEvent } from '../../shared/calendar.ts'
const draft = { title: 'PRIVATE_TITLE_SENTINEL', calendarId: 'calendar', start: '2026-11-07T14:00:00.000Z', end: '2026-11-07T15:00:00.000Z', allDay: false, timeZone: 'America/New_York', location: 'PRIVATE_LOCATION_SENTINEL', notes: 'PRIVATE_NOTES_SENTINEL', reminderMinutes: 15, repeat: 'none' as const }
const requestId = 'f524180d-0be5-4011-a06d-22bba5656466'
const result = { id: 'native-id', occurrence: draft.start } as CalendarEvent
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-calendar-receipt-')), file = join(dir, 'receipts.sqlite')
  const connections: DatabaseSync[] = []
  const open = () => { const db = new DatabaseSync(file); db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'); connections.push(db); return db }
  t.after(() => { for (const db of connections) { try { db.close() } catch {} } rmSync(dir, { recursive: true, force: true }) })
  const service = (db: DatabaseSync, call: (payload: any) => Promise<any>) => new NativeCalendar({ realMac: true }, () => ({ call: async <T>(_command: string, args: Record<string, unknown>) => await call(JSON.parse(args.payload as string)) as T }), new CalendarReceipts(db))
  return { open, service }
}

test('the pending tombstone is committed and readable by another connection before invoking native save', async t => {
  const f = fixture(t), db = f.open(), observer = f.open()
  const service = f.service(db, async () => {
    const row = observer.prepare('SELECT state, event_id FROM calendar_event_receipts WHERE request_id = ?').get(requestId)
    assert.equal(row?.state, 'pending'); assert.equal(row?.event_id, null); assert.equal(db.isTransaction, false)
    return result
  })
  await service.create(draft, requestId)
  const saved = db.prepare('SELECT * FROM calendar_event_receipts').get()!
  assert.equal(saved.state, 'saved'); assert.equal(saved.event_id, result.id)
  assert.ok(!JSON.stringify(saved).includes('PRIVATE_'))
})
test('save with lost response stays uncertain across actual SQLite close/reopen and never creates twice', async t => {
  const f = fixture(t), db = f.open(); let creates = 0
  await assert.rejects(f.service(db, async () => { creates++; throw Error('native save committed; response lost') }).create(draft, requestId), { status: 503 })
  db.close()
  const restarted = f.service(f.open(), async () => { creates++; return result })
  await assert.rejects(restarted.create(draft, requestId), { status: 409 })
  assert.equal(creates, 1)
  assert.throws(() => restarted.create({ ...draft, notes: 'Changed after timeout' }, requestId), { status: 409 })
})
test('a process stopped while awaiting native save leaves a tombstone that a new instance cannot replay', async t => {
  const f = fixture(t), db = f.open(); let creates = 0
  void f.service(db, async () => { creates++; return new Promise(() => {}) }).create(draft, requestId)
  assert.equal(creates, 1); db.close()
  await assert.rejects(f.service(f.open(), async () => { creates++; return result }).create(draft, requestId), { status: 409 })
  assert.equal(creates, 1)
})
test('successful receipt survives restart and reloads minimal native identity without creating again', async t => {
  const f = fixture(t), db = f.open(), ops: string[] = []
  await f.service(db, async payload => { ops.push(payload.op); return result }).create(draft, requestId)
  db.close()
  const restarted = f.service(f.open(), async payload => { ops.push(payload.op); assert.equal(payload.id, result.id); assert.equal(payload.occurrence, result.occurrence); return result })
  assert.deepEqual(await restarted.create(draft, requestId), result)
  assert.deepEqual(ops, ['create', 'get'])
})
test('two service instances cannot claim the same request concurrently', async t => {
  const f = fixture(t); let creates = 0, finish!: (event: CalendarEvent) => void
  const first = f.service(f.open(), async () => { creates++; return new Promise(resolve => { finish = resolve }) })
  const second = f.service(f.open(), async () => { creates++; return result })
  const pending = first.create(draft, requestId)
  await assert.rejects(second.create(draft, requestId), { status: 409 }); assert.equal(creates, 1)
  finish(result); await pending
})
test('failed receipt persistence and outer transactions fail closed before native save', async t => {
  const f = fixture(t), db = f.open(); let creates = 0
  const service = f.service(db, async () => { creates++; return result })
  db.exec('BEGIN')
  await assert.rejects(service.create(draft, requestId), { status: 503 }); assert.equal(creates, 0)
  db.exec('ROLLBACK'); db.close()
  await assert.rejects(service.create(draft, requestId), { status: 503 }); assert.equal(creates, 0)
})
test('failure recording success retains the pre-save tombstone after restart', async t => {
  const f = fixture(t), db = f.open(); let creates = 0
  await assert.rejects(f.service(db, async () => { creates++; db.close(); return result }).create(draft, requestId), { status: 503 })
  await assert.rejects(f.service(f.open(), async () => { creates++; return result }).create(draft, requestId), { status: 409 })
  assert.equal(creates, 1)
})
test('known native rejection releases a receipt, including after restart, so corrected input can be submitted', async t => {
  const f = fixture(t), db = f.open(); let calls = 0
  await assert.rejects(f.service(db, async () => { calls++; throw new EngineError('precondition rejected', 'calendar_permission') }).create(draft, requestId), { status: 400 })
  db.close()
  await f.service(f.open(), async () => { calls++; return result }).create({ ...draft, notes: 'Corrected after a known rejection' }, requestId)
  assert.equal(calls, 2)
})

test('an internal diagnostic mentioning a calendar guard never releases the durable tombstone', async t => {
  const f = fixture(t), db = f.open(); let creates = 0
  await assert.rejects(f.service(db, async () => { creates++; throw new EngineError('native outcome unknown; diagnostic mentions calendar_permission', 'internal_error') }).create(draft, requestId), { status: 503 })
  assert.equal(db.prepare('SELECT state FROM calendar_event_receipts WHERE request_id = ?').get(requestId)?.state, 'pending')
  db.close()
  await assert.rejects(f.service(f.open(), async () => { creates++; return result }).create(draft, requestId), { status: 409 })
  assert.equal(creates, 1)
})
test('untyped, partial and foreign errors containing precondition words remain uncertain across restart', async t => {
  for (const failure of [Error('calendar_permission'), new EngineError('calendar_permission', 'calendar_permission_extra'), new EngineError('calendar_invalid_event', 'timeout')]) {
    await t.test(failure.constructor.name + ': ' + ('code' in failure ? failure.code : 'untyped'), async sub => {
      const f = fixture(sub), db = f.open(); let creates = 0
      await assert.rejects(f.service(db, async () => { creates++; throw failure }).create(draft, requestId), { status: 503 })
      db.close()
      await assert.rejects(f.service(f.open(), async () => { creates++; return result }).create(draft, requestId), { status: 409 })
      assert.equal(creates, 1)
    })
  }
})
