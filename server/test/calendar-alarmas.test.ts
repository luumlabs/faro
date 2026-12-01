import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/* El aviso que se pide en una cita del calendario de Faro (reminderMinutes) suena de verdad: en la Mac y en la lista del iPhone. */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')
const { upcomingNotices } = await import('../src/services/notices.ts')

const draft = (start: Date, minutes: number | null) => ({ title: 'Dentista', calendarId: 'faro', start: start.toISOString(), end: new Date(+start + 3_600_000).toISOString(), allDay: false, timeZone: 'Europe/Madrid', location: '', notes: '', reminderMinutes: minutes, repeat: 'none' as const })

test('una cita de Faro con aviso suena una vez a su hora, y el iPhone la tiene programada', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-alarma-'))
  const app = new App({ dataDir: dir, realMac: false })
  try {
    const t0 = Date.now()
    const start = new Date(Math.ceil((t0 + 3 * 3_600_000) / 60_000) * 60_000)
    const cal = internalCalendar(app)
    cal.create(draft(start, 30), randomUUID())
    cal.create({ ...draft(start, null), title: 'Sin aviso' }, randomUUID())
    // El iPhone la tiene programada con Faro cerrado, a su hora.
    const planned = upcomingNotices(app, new Date(t0)).filter((u) => u.title === 'Dentista')
    assert.equal(planned.length, 1)
    assert.equal(Date.parse(planned[0]!.at), +start - 30 * 60_000 + 60_000)
    assert.equal(upcomingNotices(app, new Date(t0)).some((u) => u.title === 'Sin aviso'), false)
    // Antes de su hora no suena; a su hora, una vez; con el pulso repetido, no se repite.
    assert.equal(fireCalendarAlarms(app, t0), 0)
    const ring = +start - 30 * 60_000 + 1000
    assert.equal(fireCalendarAlarms(app, ring), 1)
    assert.equal(app.notifications.list().filter((n) => n.title === 'Dentista').length, 1)
    fireCalendarAlarms(app, ring + 60_000)
    assert.equal(app.notifications.list().filter((n) => n.title === 'Dentista').length, 1)
    const n = app.notifications.list().find((x) => x.title === 'Dentista')!
    assert.equal(n.alert, true)
    // Pasada la hora de la cita, ya no suena.
    assert.equal(fireCalendarAlarms(app, +start + 3_600_000), 0)
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
