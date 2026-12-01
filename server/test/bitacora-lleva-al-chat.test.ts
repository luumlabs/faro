import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Reported: the Bitácora said the morning summary was done, but not where to read it, with no way to go to its chat.
 * The line was words and nothing else, and the summary itself (what
 * needs her, the weather, what Faro proposes) was written where no screen showed it.
 *   - a line of «He hecho» carries the conversation it happened in, and so does the day's headline: the Bitácora
 *     opens it, and there she reads it whole and answers;
 *   - only while there is something to open: a conversation that is gone, a pass of the vigía or what several
 *     reflections learned lead nowhere, and the line stays as words;
 *   - a morning of clicks and commands does not push the line out of the page;
 *   - the brief's last message is written to her (its instructions say so, once, to the routine she already has).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Briefs, MORNING_BRIEF, SAID_TOOLS, doneForYou, todayView } = await import('../src/services/today.ts')

import type { App as AppT } from '../src/app.ts'

const closers: (() => void)[] = []
after(() => closers.forEach((close) => close()))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-bitacora-chat-'))
  const app = new App({ dataDir: dir }) as AppT
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'openai', model: 'm', reasoning: 'off' } as any)
  closers.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent }
}

test('the line of the morning summary leads to the conversation it was written in, and so does the headline', async () => {
  const { app, agent } = setup()
  const brief = app.conversations.create(agent.id, 'task', 'Resumen de la mañana')
  new Briefs(app.db).publish({ agentId: agent.id, conversationId: brief.id, headline: 'Hoy a las 10:00 tienes el dentista' })
  app.activity.add(agent.id, 'task', 'Hizo «Resumen de la mañana»', { taskId: 'tsk_x', conversationId: brief.id })

  const today = await todayView(app)
  assert.deepEqual(
    today.done.map((d) => [d.text, d.conversationId, d.agentId]),
    [['Te preparé el resumen de la mañana', brief.id, agent.id]],
  )
  assert.equal(today.brief?.conversationId, brief.id)
  assert.equal(today.brief?.agentId, agent.id)
})

test('a morning of clicks and commands does not bury what was done', async () => {
  const { app, agent } = setup()
  const chat = app.conversations.create(agent.id)
  const task = app.conversations.create(agent.id, 'task', 'Publicar el boletín')
  app.activity.add(agent.id, 'task', 'Hizo «Publicar el boletín»', { taskId: 'tsk_y', conversationId: task.id })
  app.activity.add(agent.id, 'action', 'Recordatorio «Comprar pan»', { tool: 'reminder_create', conversationId: chat.id })
  for (let i = 0; i < 150; i++) app.activity.add(agent.id, 'action', 'Ejecutar un comando en la terminal', { tool: 'shell_run', conversationId: chat.id })
  for (let i = 0; i < 20; i++) app.activity.add(agent.id, 'blocked', 'Bloqueado: Enviar un correo', { reason: 'una regla tuya', conversationId: chat.id })

  // The last eighty entries are all steps: read that way, nothing was done.
  assert.deepEqual(doneForYou(app.activity.list(80)), [])
  const today = await todayView(app)
  assert.deepEqual(
    today.done.map((d) => [d.text, d.conversationId]),
    [
      ['Te puse el recordatorio «Comprar pan»', chat.id],
      ['Hice «Publicar el boletín»', task.id],
    ],
  )
  // What `said` leaves out is exactly what has no words: every tool the page can say is in its list.
  for (const tool of SAID_TOOLS) assert.ok(doneForYou([{ id: 'a', agentId: agent.id, kind: 'action', title: 'Algo «x»', detail: { tool }, createdAt: new Date().toISOString() }]).length === 1, tool)
})

test('with nothing to open, the line stays as words', async () => {
  const { app, agent } = setup()
  const gone = app.conversations.create(agent.id, 'task', 'Una vieja')
  const pass = app.conversations.create(agent.id, 'task', 'Vigía')
  app.db.setSetting('vigia.conversations', { [agent.id]: pass.id })
  app.activity.add(agent.id, 'task', 'Hizo «Una vieja»', { conversationId: gone.id })
  app.activity.add(agent.id, 'task', 'Hizo «Mirar el correo»', { conversationId: pass.id })
  app.activity.add(agent.id, 'memory', 'Faro reflexionó: 2 recuerdos', { conversationId: gone.id, learned: 2 })
  app.conversations.delete(gone.id)
  new Briefs(app.db).publish({ agentId: agent.id, conversationId: gone.id, headline: 'Un día tranquilo' })

  const today = await todayView(app)
  assert.deepEqual(today.done.map((d) => d.text), ['Aprendí 2 cosas sobre ti', 'Hice «Mirar el correo»', 'Hice «Una vieja»'])
  for (const d of today.done) assert.equal(d.conversationId, undefined, d.text)
  assert.equal(today.brief?.headline, 'Un día tranquilo')
  assert.equal(today.brief?.conversationId, undefined)
})

test('a task conversation she answered in is among her sessions; her current chat is still a chat', () => {
  const { app, agent } = setup()
  const chat = app.conversations.create(agent.id)
  const brief = app.conversations.create(agent.id, 'task', 'Resumen de la mañana')
  app.conversations.add(brief.id, { role: 'user', content: '[Tarea programada «Resumen de la mañana»]', source: 'heartbeat' } as any)
  app.conversations.add(brief.id, { role: 'assistant', content: 'Buenos días.', source: 'agent' } as any)
  // Nobody wrote in it: it is Faro's own work, not a session of hers.
  assert.deepEqual(app.conversations.list(agent.id).map((c) => c.id), [chat.id])

  app.conversations.add(brief.id, { role: 'user', content: 'Sí, repasemos', source: 'iphone' } as any)
  assert.deepEqual(app.conversations.list(agent.id).map((c) => c.id).sort(), [brief.id, chat.id].sort())
  assert.equal(app.conversations.current(agent.id).id, chat.id)
})

test("the brief's last message is hers to read, and the routine she already has is told once", () => {
  assert.match(MORNING_BRIEF, /\n4\. Tu último mensaje se lo escribes a ella: es el resumen que lee al abrirlo desde su Bitácora, y ahí mismo te contesta\./)
  const { app, agent } = setup()
  const task = app.tasks.create({ agentId: agent.id, title: 'Resumen de la mañana', instructions: 'las de antes', schedule: { type: 'daily', time: '08:00' }, createdBy: 'user' })
  app.db.setSetting('morningBrief.taskId', task.id)
  // What every start does before anything else (app.start): the one-time changes an older install has not had.
  app.seed()
  assert.equal(app.tasks.get(task.id).instructions, MORNING_BRIEF)
  assert.equal(app.db.setting('upgrade.brief.v4', false), true)
  // Once: what she (or a later version) writes there afterwards is not put back.
  app.tasks.update(task.id, { instructions: 'otras' })
  app.seed()
  assert.equal(app.tasks.get(task.id).instructions, 'otras')
})
