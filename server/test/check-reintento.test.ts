import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* Un fallo pasajero de la pasada de una comprobación (la red que aún no volvió, un proveedor caído) no la cierra para siempre. */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const V = await import('../src/services/vigia.ts')
const R = await import('../src/services/rhythm.ts')

test('una pasada fallida deja la comprobación en espera de otro intento y solo la da por fallida tras CHECK_TRIES', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-reintento-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm' } as any)
  const other = app.agents.create({ template: 'custom', name: 'Finanzas', provider: 'deepseek', model: 'm' } as any)
  const t0 = Date.now()
  const at = new Date(t0)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db, at).quiet, at))
  app.db.setSetting('vigia.lastRunAt', new Date(t0 - 3600_000).toISOString())
  const queued: any[] = []
  app.providers.config = async () => ({}) as any
  app.runtime.enqueue = (_c: string, item: any) => {
    queued.push(item)
    return { runId: '', queued: true }
  }
  const planned = V.planCheck(app, { agentId: other.id, conversationId: null, when: new Date(t0 - 60_000).toISOString(), reason: 'Entrega prevista', what: 'Si Correos entregó el paquete', at: new Date(t0 - 86_400_000) })
  const row = () => app.db.get<{ status: string; attempts: number }>('SELECT status, attempts FROM checks WHERE id = ?', planned.check.id)!
  const settle = () => new Promise((r) => setTimeout(r, 20))
  assert.equal(V.runDueChecks(app, at), 1)
  await settle()
  queued.at(-1).fail(new Error('fetch failed'))
  await settle()
  assert.equal(row().status, 'pending', 'no la cierra a la primera')
  // Con su espera aún sin cumplir, no se vuelve a lanzar en cada latido.
  assert.equal(V.runDueChecks(app, new Date(t0 + 60_000)), 0)
  for (let n = 2; n <= V.CHECK_TRIES; n++) {
    assert.equal(V.runDueChecks(app, new Date(t0 + n * 3_600_000)), 1, `intento ${n}`)
    await settle()
    queued.at(-1).fail(new Error('fetch failed'))
    await settle()
  }
  assert.equal(row().attempts, V.CHECK_TRIES)
  assert.equal(row().status, 'failed')
  await app.stop().catch(() => undefined)
})

/* B029: a check that follows a source is started early by its change; a pass that then fails, is paused or is cut by a restart is due again soon, not at its far-off planned time. */
async function sourceCheck() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-reintento-fuente-'))
  const app = new App({ dataDir: dir, realMac: false })
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm' } as any)
  const t0 = Date.now()
  const at = new Date(t0)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db, at).quiet, at))
  // The vigía just looked: it does not take the check's pass itself.
  app.db.setSetting('vigia.lastRunAt', new Date(t0 - 60_000).toISOString())
  const queued: any[] = []
  app.providers.config = async () => ({}) as any
  app.runtime.enqueue = (_c: string, item: any) => {
    queued.push(item)
    return { runId: '', queued: true }
  }
  const planned = V.planCheck(app, { agentId: main.id, conversationId: null, inMinutes: 3 * 24 * 60, reason: 'Por si cambia la cita', what: 'Si la cita cambió de hora', source: { tipo: 'calendar', id: 'faro:evt1' }, revision: 1, at })
  const row = () => app.db.get<{ status: string; due_at: string; retry_at: string | null; attempts: number }>('SELECT status, due_at, retry_at, attempts FROM checks WHERE id = ?', planned.check.id)!
  const settle = () => new Promise((r) => setTimeout(r, 20))
  return { app, dir, queued, row, settle, t0, at, id: planned.check.id }
}

test('B029: a source check whose early pass fails is due again at its retry time, and runs then', async () => {
  const { app, queued, row, settle, t0, at } = await sourceCheck()
  const planned = row().due_at
  assert.equal(V.runChecksForSource(app, 'calendar', 'faro:evt1', 2, at), 1)
  await settle()
  queued.at(-1).fail(new Error('fetch failed'))
  await settle()
  assert.equal(row().status, 'pending')
  assert.ok(row().retry_at)
  assert.ok(Date.parse(row().due_at) < Date.parse(planned), 'no longer waits for its planned time, days away')
  assert.equal(V.runDueChecks(app, new Date(t0 + 60_000)), 0, 'its wait has not passed')
  assert.equal(V.runDueChecks(app, new Date(t0 + 10 * 60_000)), 1, 'after its wait it looks again')
  await app.stop().catch(() => undefined)
})

test('B029: a source check whose pass a pause kept from starting, or a restart cut, is due again at once', async () => {
  const { app, queued, row, settle, t0, at } = await sourceCheck()
  const planned = row().due_at
  assert.equal(V.runChecksForSource(app, 'calendar', 'faro:evt1', 2, at), 1)
  await settle()
  // Paused before its turn: it ends as skipped.
  queued.at(-1).skip()
  await settle()
  assert.equal(row().status, 'pending')
  assert.ok(Date.parse(row().due_at) < Date.parse(planned))
  assert.equal(V.runDueChecks(app, new Date(t0 + 1000)), 1)
  await settle()
  // A restart cuts the running pass.
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', planned, app.db.get<{ id: string }>('SELECT id FROM checks')!.id)
  assert.equal(row().status, 'running')
  V.initProactive(app, new Date(t0 + 2000))
  assert.equal(row().status, 'pending')
  assert.ok(Date.parse(row().due_at) <= t0 + 2000, 'due again right away, not at its planned time')
  await app.stop().catch(() => undefined)
})
