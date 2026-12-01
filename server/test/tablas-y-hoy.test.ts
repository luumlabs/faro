import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Third audit, front «tablas-y-hoy»: the reads Hoy and the deletion of an incognito chat make go through indexes
 * (B112, B122), finished one-off tasks stay out of Hoy and a task is found by id (B066), and a watch or an interval is
 * not an appointment in her day (B088).
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { todayView } = await import('../src/services/today.ts')

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tablas-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'openai', model: 'm', reasoning: 'off' } as any)
  t.after(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent }
}

const plan = (app: any, sql: string, ...args: unknown[]) => app.db.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r: any) => String(r.detail)).join(' | ')

test('B112/B122 · the newest notices, one chat\'s notices and its activity are read through an index, not by scanning the table', (t) => {
  const { app } = setup(t)
  assert.match(plan(app, 'SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?', 60), /USING (COVERING )?INDEX notifications_created/)
  assert.doesNotMatch(plan(app, 'SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?', 60), /TEMP B-TREE/)
  assert.match(plan(app, 'SELECT id FROM notifications WHERE conversation_id = ?', 'c'), /INDEX notifications_conversation/)
  // The exact statement the end of an incognito chat runs (gate/privacy.ts endConversation).
  assert.match(plan(app, "DELETE FROM activity WHERE json_valid(detail) AND json_extract(detail, '$.conversationId') = ?", 'c'), /INDEX activity_conversation/)
  assert.match(plan(app, 'SELECT * FROM tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?', 'x'), /INDEX tasks_due/)
})

test('B112 · ending an incognito chat still removes exactly its own activity through the index', (t) => {
  const { app, agent } = setup(t)
  app.db.run("INSERT INTO activity (id, agent_id, kind, title, detail, created_at) VALUES ('a1', ?, 'action', 'x', ?, 'now'), ('a2', ?, 'action', 'y', ?, 'now'), ('a3', ?, 'action', 'z', 'not json', 'now')", agent.id, JSON.stringify({ conversationId: 'one' }), agent.id, JSON.stringify({ conversationId: 'two' }), agent.id)
  app.db.run("DELETE FROM activity WHERE json_valid(detail) AND json_extract(detail, '$.conversationId') = ?", 'one')
  assert.deepEqual(app.db.all('SELECT id FROM activity ORDER BY id').map((r: any) => r.id), ['a2', 'a3'])
})

test('B066 · a finished one-off is not in Hoy; find() reads one task by id and returns none for a missing one', async (t) => {
  const { app, agent } = setup(t)
  const soon = new Date(Date.now() + 3_600_000).toISOString()
  const done = app.tasks.create({ agentId: agent.id, title: 'Llamar al banco', instructions: 'x', schedule: { type: 'once', at: soon } })
  app.tasks.ran(done.id, 'hecho', 'conv')
  const kept = app.tasks.create({ agentId: agent.id, title: 'Comprar pan', instructions: 'x', schedule: { type: 'once', at: soon } })
  assert.deepEqual(app.tasks.live().map((x: any) => x.id), [kept.id], 'the one that already ran is not live')
  assert.equal(app.tasks.list().length, 2, 'the agent\'s own task_list still has both')
  assert.equal(app.tasks.find(kept.id)?.title, 'Comprar pan')
  assert.equal(app.tasks.find('tsk_missing'), undefined)
  const today = await todayView(app)
  assert.ok(!JSON.stringify(today).includes('Llamar al banco'))
})

test('B088 · a watch and an interval are not appointments in Hoy; a reminder is, whatever its words', async (t) => {
  const { app, agent } = setup(t)
  const soon = new Date(Date.now() + 60_000)
  app.tasks.create({ agentId: agent.id, title: 'Correo de Juan', instructions: 'x', schedule: { type: 'watch', minutes: 10, command: 'echo hi' } as any, watch: { lines: [], failures: 0 } as any })
  app.tasks.create({ agentId: agent.id, title: 'Mirar el tiempo', instructions: 'x', schedule: { type: 'interval', minutes: 30 } })
  app.tasks.create({ agentId: agent.id, title: 'Recordatorio con hora', instructions: 'x', schedule: { type: 'once', at: soon.toISOString() } })
  // Her reminders are hers whatever their words: the words Faro's own proposals are judged by do not hide them.
  for (const title of ['Mantenimiento de la caldera', 'Cita del diagnóstico con el médico', 'Actualizar el software del router de mi madre'])
    app.tasks.create({ agentId: agent.id, title, instructions: 'x', schedule: { type: 'once', at: soon.toISOString() } })
  const today = await todayView(app)
  const titles = today.agenda.map((i: any) => i.title)
  assert.ok(titles.includes('Recordatorio con hora'), titles.join())
  for (const title of ['Mantenimiento de la caldera', 'Cita del diagnóstico con el médico', 'Actualizar el software del router de mi madre']) assert.ok(titles.includes(title), `${title}: ${titles.join()}`)
  assert.ok(!titles.includes('Correo de Juan'))
  assert.ok(!titles.includes('Mirar el tiempo'))
})
