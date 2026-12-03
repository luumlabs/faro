import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Tasks } from '../src/services/basics.ts'
import { Agenda, comingReminders, comingView, COMING_DAYS, localDate, type AgendaRead } from '../src/services/today.ts'
import { calendarTools } from '../src/tools/calendar.ts'
import type { App } from '../src/app.ts'

/*
 * «Lo que viene» in the Bitácora (GET /api/today/coming): the days after today that have something, with her
 * appointments, her reminders and what Faro set itself to do for her on a day; never today, never routines.
 */

function fresh(t: any, realMac = false) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-coming-'))
  const db = new Db(dir)
  t.after(() => (db.close(), rmSync(dir, { recursive: true, force: true })))
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_main', name: 'Faro', role: 'main', glyph: 'sun', color: '#000', provider: 'x', model: 'y', created_at: ts, updated_at: ts })
  const tasks = new Tasks(db)
  const app = { db, tasks, realMac } as unknown as App
  return { db, app, tasks }
}

/** `days` days after `now`, at `hour` local time. */
const at = (now: Date, days: number, hour = 10) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour)
const now = new Date(2026, 10, 11, 9, 30)

test('coming: appointments, one-off things Faro set itself and weekly ones, by day; never today, routines or housekeeping', async (t) => {
  const { app, tasks } = fresh(t)
  const create = calendarTools.find((x) => x.name === 'calendar_create_event')!
  const ctx = { app, agent: { id: 'agt_main', tools: ['apps'] }, depth: 0, background: false, conversationId: 'chat' } as any
  const event = (title: string, days: number, hour: number) =>
    create.run({ calendarId: 'faro', title, start: at(now, days, hour).toISOString(), end: at(now, days, hour + 1).toISOString(), allDay: false, timeZone: 'America/New_York' } as any, ctx)
  await event('Hoy mismo', 0, 18)
  await event('Dentista', 1, 16)
  await event('Cena con Ana', 3, 21)
  await event('Demasiado lejos', COMING_DAYS + 2, 12)
  const requested = tasks.create({ agentId: 'agt_main', title: 'Recordarte renovar el pasaporte', instructions: 'x', schedule: { type: 'once', at: at(now, 1, 9).toISOString() } })
  tasks.create({ agentId: 'agt_main', title: 'Resumen de la mañana', instructions: 'x', schedule: { type: 'daily', time: '08:00' } })
  tasks.create({ agentId: 'agt_main', title: 'Vigilar el precio', instructions: 'x', schedule: { type: 'interval', minutes: 60 } })
  tasks.create({ agentId: 'agt_main', title: 'Limpiar la caché del disco', instructions: 'x', schedule: { type: 'once', at: at(now, 2, 9).toISOString() } })

  tasks.create({ agentId: 'agt_main', title: 'Ensayo privado', instructions: 'x', incognito: true, schedule: { type: 'once', at: at(now, 1, 11).toISOString() } })
  const view = await comingView(app, { now })
  assert.deepEqual(view.days[0]?.items[0]?.target, { kind: 'conversation', agentId: requested.agentId, conversationId: requested.conversationId })
  assert.equal(view.pending, false)
  assert.deepEqual(view.days.map((d) => d.date), [localDate(at(now, 1)), localDate(at(now, 3))])
  assert.deepEqual(view.days[0]!.items.map((i) => [i.kind, i.title]), [['task', 'Recordarte renovar el pasaporte'], ['event', 'Dentista']])
  assert.deepEqual(view.days[1]!.items.map((i) => i.title), ['Cena con Ana'])
})

test('coming: her reminders of those days, each on its day; today\'s and overdue ones are the day\'s own', async (t) => {
  const { app, db } = fresh(t, true)
  db.setSetting('reminders.consent', true)
  const iso = (d: Date) => `${localDate(d)}T${String(d.getHours()).padStart(2, '0')}:00:00`
  const text = [`${iso(at(now, -2))} | Vencido`, `${iso(at(now, 0, 20))} | De hoy`, `${iso(at(now, 2, 0))} | Pagar el alquiler`, `${iso(at(now, 2, 17))} | Llamar a mamá`].join('\n')
  assert.deepEqual(comingReminders(text, now).map((r) => [r.title, !!r.allDay]), [['Pagar el alquiler', true], ['Llamar a mamá', false]])
  const reminders = new Agenda(async (): Promise<AgendaRead> => ({ items: comingReminders(text, now), permission: 'granted' }))
  const view = await comingView(app, { now, reminders })
  assert.deepEqual(view.days.map((d) => [d.date, d.items.map((i) => i.title)]), [[localDate(at(now, 2)), ['Pagar el alquiler', 'Llamar a mamá']]])
})

test('coming: without her yes to reminders, or on a Mac that is not hers, Reminders is not read', async (t) => {
  const { app } = fresh(t, true)
  let read = 0
  const reminders = new Agenda(async (): Promise<AgendaRead> => (read++, { items: [], permission: 'granted' }))
  assert.deepEqual(await comingView(app, { now, reminders }), { days: [], pending: false })
  assert.equal(read, 0)
})
