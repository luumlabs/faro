import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { calendarAlarms, fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')
const { calendarCivilTime } = await import('../../shared/calendar-model.ts')
const { upcomingNotices } = await import('../src/services/notices.ts')
const { PushService } = await import('../src/services/push.ts')
const { exportData } = await import('../src/gate/privacy.ts')

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-review-'))
  let app = new App({ dataDir: dir, realMac: false })
  t.after(async () => { if (app.db.raw.isOpen) await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { get app() { return app }, async reopen() { await app.stop(); app = new App({ dataDir: dir, realMac: false }); return app } }
}
const draft = (day: string, zone: string) => ({ title: 'Synthetic appointment', start: day, end: new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10), timeZone: zone, allDay: true, calendarId: 'faro', location: '', notes: '', repeat: 'none', reminderMinutes: 0 })

test('review: DST missing and repeated waking clocks resolve once, in the event zone', t => {
  const { app } = fixture(t)
  assert.equal(calendarCivilTime('2030-03-10', '02:30', 'America/New_York'), Date.parse('2030-03-10T07:00:00Z'))
  assert.equal(calendarCivilTime('2030-11-03', '01:30', 'America/New_York'), Date.parse('2030-11-03T05:30:00Z'))
  app.db.setSetting('rhythm.quiet', { start: '22:00', end: '01:30' })
  internalCalendar(app).create(draft('2030-11-03', 'America/New_York'), randomUUID())
  assert.equal(fireCalendarAlarms(app, Date.parse('2030-11-03T05:30:01Z')), 1)
  assert.equal(fireCalendarAlarms(app, Date.parse('2030-11-03T06:30:01Z')), 0)
})

test('review: a late wake west of UTC remains upcoming after the UTC date ended', t => {
  const { app } = fixture(t)
  app.db.setSetting('rhythm.quiet', { start: '05:00', end: '16:00' })
  internalCalendar(app).create(draft('2030-06-01', 'Pacific/Honolulu'), randomUUID())
  const from = Date.parse('2030-06-02T01:00:00Z') // June 1 at 15:00 in Honolulu
  const alarms = calendarAlarms(app, from, from + 7200000)
  assert.equal(alarms.length, 1)
  assert.equal(alarms[0]!.at, Date.parse('2030-06-02T02:00:00Z'))
  assert.equal(upcomingNotices(app, new Date(from)).filter(n => n.key === alarms[0]!.key).length, 1)
  assert.equal(calendarAlarms(app, alarms[0]!.at + 1, alarms[0]!.at + 3600000).length, 0, 'a broader read does not reoffer an elapsed alarm')
})

test('review: the longest early reminder east of UTC is read before its indexed date', t => {
  const { app } = fixture(t)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  internalCalendar(app).create({ ...draft('2030-06-09', 'Pacific/Kiritimati'), reminderMinutes: 10080 }, randomUUID())
  const at = Date.parse('2030-06-01T17:30:00Z')
  const alarms = calendarAlarms(app, at - 1000, at + 1000)
  assert.equal(alarms.length, 1)
  assert.equal(alarms[0]!.at, at)
  assert.equal(calendarAlarms(app, at + 1, at + 60000).length, 0)
})

test('review: a durable calendar receipt survives restart and cosmetic edits; moving its alarm is distinct', async t => {
  const f = fixture(t)
  const start = Date.now() + 3600000
  const d = { ...draft('2030-01-01', 'UTC'), allDay: false, start: new Date(start).toISOString(), end: new Date(start + 3600000).toISOString(), reminderMinutes: 30 }
  const event = internalCalendar(f.app).create(d, randomUUID())
  const at = start - 1800000
  assert.equal(fireCalendarAlarms(f.app, at + 1000), 1)
  const app = await f.reopen()
  const edited = internalCalendar(app).update({ ...event, ...d, notes: 'Revised synthetic notes', location: 'Different room' })
  assert.equal(fireCalendarAlarms(app, at + 61000), 0)
  internalCalendar(app).update({ ...edited, ...d, reminderMinutes: 20 })
  assert.equal(fireCalendarAlarms(app, start - 1200000 + 1000), 1)
})

test('review: explicit intent survives reopen and can be withdrawn without changing task execution', async t => {
  const f = fixture(t)
  const agent = f.app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'fake' })
  const at = new Date(Date.now() + 3600000).toISOString()
  const task = f.app.tasks.create({ agentId: agent.id, title: 'Synthetic reminder', instructions: 'Notify only if changed', reminder: true, schedule: { type: 'once', at } })
  const app = await f.reopen()
  assert.equal(exportData(app.db).tasks.find(x => x.id === task.id)!.reminder, true)
  app.tasks.update(task.id, { reminder: false })
  assert.equal(upcomingNotices(app).filter(x => x.key.startsWith(`task:${task.id}:`)).length, 0)
  assert.equal(app.tasks.due(new Date(Date.parse(at) + 1)).some(x => x.id === task.id), true)
  assert.equal(exportData(app.db).tasks.find(x => x.id === task.id)!.reminder, false)
})

test('review: summary replacement follows the civil day per phone and survives restart without muting a later digest', async t => {
  const savedTZ = process.env.TZ
  process.env.TZ = 'Pacific/Honolulu'
  t.after(() => { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ })
  const f = fixture(t)
  let clock = Date.parse('2030-06-02T09:30:00Z') // June 1, 23:30; all three entries share a UTC date.
  let push = new PushService(f.app, { clock: () => clock })
  t.after(() => push.stop())
  push.sync('synthetic-one', { claim: false })
  push.sync('synthetic-two', { claim: false })
  const today = 'brief:2030-06-02T07:00:00.000Z', tomorrow = 'digest:2030-06-02T18:00:00.000Z', other = 'task:synthetic:2030-06-02T08:00:00.000Z'
  const handed = { [today]: '2030-06-02T07:00:00.000Z', [tomorrow]: '2030-06-02T18:00:00.000Z', [other]: '2030-06-02T08:00:00.000Z' }
  f.app.db.setSetting('push.standIns', { 'synthetic-one': handed, 'synthetic-two': handed })
  const n = f.app.notifications.send({ agentId: null, title: 'Synthetic wake', body: 'Summary', kind: 'digest', standIn: 'summary:2030-06-01' })
  f.app.db.update('notifications', n.id, { created_at: new Date(clock).toISOString() })
  const first = push.sync('synthetic-one')
  assert.deepEqual(first.clear, [`sched:${today}`])
  assert.equal(first.notices.find(x => x.id === n.id)!.level, 'passive', 'this stand-in already rang')
  assert.equal(f.app.db.setting<any>('push.standInsCleared', {})['synthetic-two'], undefined)
  push.stop()
  const app = await f.reopen()
  push = new PushService(app, { clock: () => clock })
  assert.deepEqual(push.sync('synthetic-one', { claim: false }).clear, [`sched:${today}`], 'a lost background cancellation is still returned')
  assert.deepEqual(push.sync('synthetic-two').clear, [`sched:${today}`], 'each phone obtains its own replacement')
  clock += 1000
  const later = app.notifications.send({ agentId: null, title: 'Synthetic later digest', body: 'Independent work', kind: 'digest' })
  app.db.update('notifications', later.id, { created_at: new Date(clock).toISOString() })
  const after = push.sync('synthetic-one')
  assert.equal(after.notices.find(x => x.id === later.id)!.level, 'active')
  assert.deepEqual(after.clear, [`sched:${today}`], 'neither tomorrow nor an unrelated reminder was cancelled')
})
