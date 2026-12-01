import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Regressions found in the round-2 integration review (docs/jueces/08-ronda2-calidad.md): seams between the
 * trust, memory, Hoy and chat work.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { eraseData, exportData } = await import('../src/gate/privacy.ts')
const { coreTools } = await import('../src/tools/core.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import { waitFor } from './support/wait.ts'

const requests: ChatRequest[] = []
PROVIDERS.push({
  id: 'fake-qa',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '{"facts":[]}' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function setup(provider = 'fake-qa') {
  requests.length = 0
  const dir = mkdtempSync(join(tmpdir(), 'faro-qa-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-qa', model: 'm' })
  const agent = app.agents.create({ template: 'main', role: 'main', provider, model: 'm', reasoning: 'off' })
  return { app, agent, dir, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('erase: people cards, episodes, forgotten-fact hashes and briefs go too; export carries them first', () => {
  const { app, agent, dir, cleanup } = setup()
  const c = app.conversations.create(agent.id)
  const m = app.conversations.add(c.id, { role: 'user', content: 'Mi hermana Ana vive en Lima' })
  const ts = new Date().toISOString()
  app.db.insert('entities', { id: 'ent_1', kind: 'person', name: 'Ana', relation: 'hermana', card: 'Vive en Lima', created_at: ts, updated_at: ts })
  app.memory.addEpisode({ conversationId: c.id, agentId: agent.id, title: 'Regalo de Ana', summary: 'Decidimos un libro', fromSeq: m.seq, toSeq: m.seq, startedAt: ts, endedAt: ts })
  app.db.insert('memory_tombstones', { hash: 'abc', created_at: ts })
  app.db.insert('briefs', { id: 'brf_1', agent_id: agent.id, date: ts.slice(0, 10), headline: 'Cumpleaños de Ana', data: '{"agenda":[]}', created_at: ts })

  const out = exportData(app.db) as any
  assert.equal(out.people[0]?.name, 'Ana')
  assert.equal(out.episodes[0]?.title, 'Regalo de Ana')
  assert.equal(out.briefs[0]?.headline, 'Cumpleaños de Ana')

  eraseData(app.db, dir)
  for (const table of ['entities', 'episodes', 'memory_tombstones', 'briefs']) assert.equal(Number(app.db.get(`SELECT COUNT(*) AS n FROM ${table}`)!.n), 0, table)
  assert.equal(Number(app.db.get("SELECT COUNT(*) AS n FROM episodes_fts WHERE episodes_fts MATCH 'Ana'")!.n), 0)
  cleanup()
})

test('brief_publish: the model cannot clear the untrusted flag or publish as another agent', async () => {
  const { app, agent, cleanup } = setup()
  const tool = coreTools.find((t) => t.name === 'brief_publish')!
  await tool.run({ headline: 'Tu día', tainted: false, agentId: 'agt_otro', conversationId: 'cnv_otra' } as any, { app, agent, conversationId: 'cnv_x', tainted: true } as any)
  const row = app.db.get('SELECT agent_id, data FROM briefs')!
  assert.equal(row.agent_id, agent.id)
  assert.equal(JSON.parse(row.data).tainted, true)
  assert.equal(JSON.parse(row.data).conversationId, 'cnv_x')
  cleanup()
})

test('loop: a provider without a key keeps the message and answers what to do', async () => {
  const { app, agent, cleanup } = setup('deepseek')
  const c = app.conversations.create(agent.id)
  await assert.rejects(app.runtime.turn(c.id, { text: 'Hola, ¿me oyes?', source: 'mac' }, { depth: 0 }))
  const msgs = app.conversations.messages(c.id)
  assert.deepEqual(msgs.map((x) => [x.role, x.source]), [['user', 'mac'], ['assistant', 'error']])
  assert.equal(msgs[0]!.content, 'Hola, ¿me oyes?')
  assert.match(msgs[1]!.content, /DeepSeek/)
  cleanup()
})

test('titles: a long first message and a delegation get a clean title, without the note meant for models', async () => {
  const { app, agent, cleanup } = setup()
  const c = app.conversations.create(agent.id)
  await app.runtime.turn(c.id, { text: 'Escribe un poema largo, de unas cuarenta líneas, sobre los faros del Cantábrico', source: 'mac' }, { depth: 0 })
  const title = app.conversations.get(c.id).title
  assert.ok(title.endsWith('…') && title.length <= 61, title)
  assert.doesNotMatch(title, /caracteres más/)
  const other = app.agents.create({ name: 'Otro', provider: 'fake-qa', model: 'm', reasoning: 'off' } as any)
  // delegate() is gone: delegated work is a durable task, run on its own queue in the pair's thread.
  const { task } = app.dispatch.submit({ requester: agent, worker: other, title: 'Averigua cuál es la capital de Australia y su población aproximada, con fuentes', instructions: 'Con fuentes y en una línea.', originConversationId: c.id, originRunId: null, tainted: false, cap: agent.tools })
  assert.equal((await app.dispatch.wait(task.id, 5000))?.state, 'completed')
  const delegation = app.db.get("SELECT title FROM conversations WHERE kind = 'delegation'")!.title as string
  assert.doesNotMatch(delegation, /caracteres más/)
  assert.doesNotMatch(app.activity.list(10).map((a) => a.title).join('\n'), /caracteres más/)
  cleanup()
})

PROVIDERS.push({
  id: 'fake-qa-hang',
  label: 'Lento',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal!.reason)))
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

test('pause: a routine stopped by «Pausar Faro» is not a failure and stays due', async () => {
  const { app, agent, cleanup } = setup('fake-qa-hang')
  const task = app.tasks.create({ agentId: agent.id, title: 'Resumen', instructions: 'Haz el resumen', schedule: { type: 'daily', time: '08:00' } })
  const running = app.runtime.runTask(task)
  await new Promise((r) => setTimeout(r, 30))
  // What POST /api/pause does.
  app.db.setSetting('paused', true)
  for (const c of app.runtime.running()) app.runtime.stop(c)
  await running
  assert.equal(app.notifications.list().length, 0, 'no «No pude hacer» notice')
  assert.equal(app.tasks.get(task.id).lastRunAt ?? null, null, 'not marked as run')
  cleanup()
})

PROVIDERS.push({
  id: 'fake-qa-acts',
  label: 'Actúa',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    // First a step (an email sent, below), then a reply that never comes until the turn is stopped.
    if (!req.messages.some((m) => m.role === 'tool')) {
      yield { type: 'done', finishReason: 'tool_calls', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '', toolCalls: [{ id: 'send1', name: 'task_list', arguments: '{}' }] } }
      return
    }
    await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal!.reason)))
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

/** What POST /api/pause does. */
function pause(app: InstanceType<typeof App>) {
  app.db.setSetting('paused', true)
  for (const c of app.runtime.running()) app.runtime.stop(c)
}

test('pause: a routine that had already acted outside Faro goes on where it was after resuming, never run again from the start (R4-PAUSE)', async () => {
  const { app, agent, cleanup } = setup('fake-qa-acts')
  const task = app.tasks.create({ agentId: agent.id, title: 'Responder correos', instructions: 'Responde a los correos nuevos', schedule: { type: 'daily', time: '08:00' } })
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - 60_000).toISOString(), task.id)
  const rt = app.runtime as any
  let sent = 0
  // What runGranted does for a step outside Faro (an email sent).
  rt.execute = async (_call: unknown, _tools: unknown, ctx: { conversationId: string }) => {
    rt.active.get(ctx.conversationId).currentItem.acted = true
    sent++
    return { content: 'Enviado' }
  }
  const running = app.runtime.runTask(app.tasks.get(task.id))
  while (!sent) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 20))
  pause(app)
  await running
  assert.equal(sent, 1)
  assert.ok(app.db.get("SELECT 1 FROM run_queue WHERE kind = 'scheduled' AND routine_id = ?", task.id), 'its next round waits for her to resume Faro')
  assert.ok(!app.activity.list(20).some((a) => a.kind === 'uncertain'), 'its conversation is still there: nothing uncertain to report')
  requests.length = 0
  // What POST /api/pause does when she resumes.
  app.db.setSetting('paused', false)
  app.runtime.resumeHeld()
  const goingOn = () => requests.some((r) => /Sigue exactamente donde lo dejaste/.test(String(r.messages.filter((m) => m.role === 'user').at(-1)?.content)))
  for (let i = 0; i < 400 && !goingOn(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(goingOn(), 'its next turn starts from where it was')
  assert.equal(sent, 1, 'resuming does not send it twice')
  assert.ok(app.runningSince(task.id) !== undefined || app.runtime.running().length > 0, 'it is under way, not due to start over')
  for (const c of app.runtime.running()) app.runtime.stop(c)
  for (let i = 0; i < 400 && app.runtime.running().length; i++) await new Promise((r) => setTimeout(r, 5))
  cleanup()
})

test('pause: a routine going on after its earlier rounds acted, paused before its turn began, waits to go on too (R4-PAUSE)', async () => {
  const { app, agent, cleanup } = setup('fake-qa-hang')
  const task = app.tasks.create({ agentId: agent.id, title: 'Ordenar correos', instructions: 'Ordena los correos', schedule: { type: 'daily', time: '08:00' } })
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - 60_000).toISOString(), task.id)
  const c = app.conversations.create(agent.id, 'task', task.title)
  // Its conversation is busy when it is to go on (a turn ahead of it in the queue).
  app.runtime.send(c.id, { text: 'Algo antes', source: 'mac' })
  const going = app.runtime.runTask(app.tasks.get(task.id), undefined, { conversationId: c.id, input: { text: 'Sigue donde lo dejaste', source: 'continue', hidden: true }, opts: { depth: 0, round: 1, actedBefore: true } })
  await new Promise((r) => setTimeout(r, 30))
  pause(app)
  await going
  const held = app.db.get<{ opts: string }>("SELECT opts FROM run_queue WHERE kind = 'scheduled' AND routine_id = ?", task.id)
  assert.ok(held, 'kept to go on once resumed, not started over')
  assert.equal(JSON.parse(held!.opts).round, 2)
  assert.ok(!app.activity.list(20).some((a) => a.kind === 'uncertain'))
  cleanup()
})

PROVIDERS.push({
  id: 'fake-qa-broke',
  label: 'Sin crédito',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(): AsyncGenerator<StreamEvent> {
    if (brokeAnswers) {
      yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'Hecho.' } }
      return
    }
    throw Object.assign(new Error('Insufficient credit'), { status: 402 })
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})
let brokeAnswers = false

test('a routine that keeps failing tells her once a day, not on every run; a run that works ends the streak', async (t) => {
  const { app, agent, cleanup } = setup('fake-qa-broke')
  t.after(() => { brokeAnswers = false; cleanup() })
  brokeAnswers = false
  const task = app.tasks.create({ agentId: agent.id, title: 'Resumen', instructions: 'Haz el resumen', schedule: { type: 'interval', minutes: 15 } })
  const told = () => app.notifications.list().filter((n) => /No pude hacer/.test(n.title)).length
  for (let i = 0; i < 4; i++) await app.runtime.runTask(app.tasks.get(task.id))
  assert.match(app.tasks.get(task.id).lastResult ?? '', /^Falló:/)
  assert.equal(told(), 1, 'one notice for four failed runs')
  brokeAnswers = true
  await app.runtime.runTask(app.tasks.get(task.id))
  assert.doesNotMatch(app.tasks.get(task.id).lastResult ?? '', /^Falló:/)
  brokeAnswers = false
  await app.runtime.runTask(app.tasks.get(task.id))
  assert.equal(told(), 2, 'a new streak is told again')
  // A streak that goes on into another day is told again that day.
  app.db.run('UPDATE tasks SET last_run_at = ? WHERE id = ?', new Date(Date.now() - 2 * 86_400_000).toISOString(), task.id)
  await app.runtime.runTask(app.tasks.get(task.id))
  assert.equal(told(), 3)
  // A run she stopped today is not a failure of it: the real one after it is told (A131).
  app.tasks.ran(task.id, 'Falló: Detenido por tu persona', app.tasks.get(task.id).conversationId ?? '')
  await app.runtime.runTask(app.tasks.get(task.id))
  assert.equal(told(), 4)
})

PROVIDERS.push({
  id: 'fake-qa-reminder',
  label: 'Recordatorio',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const told = req.messages.some((m) => m.role === 'tool')
    const calls = told ? undefined : [{ id: 'n1', name: 'notify_user', arguments: JSON.stringify({ title: 'Llama al banco', body: 'Lo pediste para ahora.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }) }]
    yield { type: 'done', finishReason: calls ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: calls ? '' : 'Hecho.', toolCalls: calls } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

test('the notice a reminder\'s run sends names the stand-in the iPhone keeps for it', async (t) => {
  const { app, agent, cleanup } = setup('fake-qa-reminder')
  t.after(cleanup)
  const { reminderStandIn } = await import('../src/services/notices.ts')
  const task = app.tasks.create({ agentId: agent.id, title: 'Llamar al banco', instructions: 'Recuérdale llamar al banco', reminder: true, schedule: { type: 'once', at: new Date(Date.now() + 60_000).toISOString() } })
  const standIn = reminderStandIn(app, task.id)
  assert.ok(standIn)
  await app.runtime.runTask(app.tasks.get(task.id))
  const sent = app.notifications.list().find((n) => n.title === 'Llama al banco')
  assert.equal(sent?.standIn, standIn)
  // A notice from her chat names none.
  const chat = app.conversations.create(agent.id)
  await app.runtime.turn(chat.id, { text: 'Avísame', source: 'mac' }, { depth: 0 })
  assert.equal(app.notifications.list().filter((n) => n.title === 'Llama al banco' && !n.standIn).length, 1)
})

test('pause: a reflection scheduled before pausing makes no model call', async () => {
  const { app, agent, cleanup } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'Mi hermana Ana vive en Lima y su cumpleaños es el 14 de marzo, acuérdate' })
  app.db.setSetting('paused', true)
  app.reflection.schedule(c.id, 5)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(requests.length, 0, 'paused: no call')
  app.db.setSetting('paused', false)
  app.reflection.schedule(c.id, 5)
  await waitFor(() => requests.length >= 1, { what: 'the resumed reflection to call the model' })
  assert.ok(requests.length >= 1, 'resumed: it reflects')
  cleanup()
})
