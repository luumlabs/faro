import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { endIncognito, exportData } = await import('../src/gate/privacy.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { localEmbeddings } = await import('../src/services/local-embeddings.ts')
let respond: (req: any) => Promise<any> | any
const requests: any[] = []
PROVIDERS.push({ id: 'audit4-tasks', label: 'Synthetic', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) { requests.push(req); const message = await respond(req); yield { type: 'done', usage: { input: 1, output: 1, cachedInput: 0 }, finishReason: 'stop', message: { role: 'assistant', ...message } } as any },
  async models() { return [{ id: 'fake', tools: true, vision: false }] },
})
function fixture(t: any) {
  requests.length = 0; respond = () => ({ content: 'Done' }); setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-audit4-tasks-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000); app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'audit4-tasks', model: 'fake' })
  const worker = app.agents.create({ template: 'research', provider: 'audit4-tasks', model: 'fake' })
  const chat = app.conversations.create(agent.id)
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); setLanguage('es') })
  const ctx: any = { app, agent, conversationId: chat.id, runId: 'fake-run', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  const submit = () => app.dispatch.submit({ requester: agent, worker, title: 'Synthetic task', instructions: 'Fake action', originConversationId: chat.id, originRunId: 'fake-run', tainted: false, cap: worker.tools, waitSeconds: 0 }).task
  return { app, agent, worker, chat, ctx, submit, rt: app.runtime as any }
}
const tool = (name: string): any => [...coreTools, ...agentTools].find(t => t.name === name)!

for (const remote of [false, true]) test(`C003: consult honors remote=${remote} for every direct memory recall`, async t => {
  const { app, agent, worker } = fixture(t); const sent: string[] = []
  ;(app as any).embedder = { at: Date.now(), main: app.agents.main()?.provider, setup: app.providers.setup(app.agents.main()?.provider ?? ''), mac: localEmbeddings(app).key(), value: { model: 'venice/text-embedding-bge-m3', embed: async (texts: string[]) => { sent.push(...texts); return texts.map(() => Float32Array.from([1, 0, 0])) } } }
  app.memory.remember({ content: 'Synthetic astronomy interest' })
  await app.dispatch.consult({ from: agent, to: worker, question: 'Private astronomy question', chain: [], depth: 0, tainted: false, remote, signal: new AbortController().signal } as any)
  assert.equal(sent.length > 0, remote)
})

for (const privateRun of ['chat', 'scope']) test(`C005: a handoff from private ${privateRun} stays private and is excluded from export`, async t => {
  const { app, ctx, agent, worker, chat } = fixture(t)
  if (privateRun === 'chat') app.db.run('UPDATE conversations SET incognito = 1 WHERE id = ?', chat.id)
  else ctx.incognito = true
  app.conversations.add(chat.id, { role: 'user', content: 'Synthetic surprise for Ana', source: 'mac' })
  await tool('agent_handoff').run({ to: worker.id, summary: 'Synthetic surprise for Ana', reason: 'A private gift' }, ctx)
  const target = app.db.get('SELECT * FROM conversations WHERE handoff_from = ?', chat.id)!
  assert.equal(target.incognito, 1)
  assert.match(target.summary, /Synthetic surprise/)
  const message = app.db.get("SELECT * FROM agent_messages WHERE type = 'handoff'")!
  assert.equal(message.incognito, 1)
  assert.ok(!exportData(app.db).conversations.some((c: any) => c.id === target.id))
  assert.ok(!JSON.stringify(exportData(app.db).agentMessages).includes('Synthetic surprise'))
  endIncognito(app, { all: true })
  assert.equal(app.db.get('SELECT 1 FROM conversations WHERE id = ?', target.id), undefined)
  // A scope-private handoff from a kept chat is still marked private and never exported.
  if (privateRun === 'chat') assert.equal(app.db.get('SELECT 1 FROM agent_messages WHERE id = ?', message.id), undefined)
})

for (const outcome of ['error', 'budget', 'stalled']) for (const acted of [true, false]) test(`C006: ${outcome} failure reports prior effects only when acted=${acted}`, t => {
  const { app, submit } = fixture(t); app.db.setSetting('paused', true)
  const task = submit(); if (acted) app.agentTasks.markEffect(task.id)
  app.dispatch.finish(task.id, 'failed', { outcome: outcome as any, error: 'Synthetic failure' })
  const updated = app.agentTasks.get(task.id)
  assert.equal(updated.outcome, outcome)
  assert.equal(app.dispatch.resultText(updated).includes('Ya había actuado fuera de Faro'), acted)
  assert.equal(app.agentTasks.messages(task.id).at(-1)!.body.includes('Ya había actuado fuera de Faro'), acted)
})

for (const acted of [true, false]) test(`C007: a locked delegated task is released as paused, acted=${acted}`, async t => {
  const { app, submit, rt } = fixture(t)
  // Stop pumping after the first run so its resubmitted state can be inspected before the next scheduler tick.
  ;(app.dispatch as any).kick = () => {}
  const task = submit()
  respond = async (req: any) => new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => reject(new Error('Synthetic transport abort without lock metadata')), { once: true }))
  app.dispatch.pump(); await until(() => requests.length === 1)
  if (acted) app.agentTasks.markEffect(task.id)
  const conversationId = app.db.get('SELECT conversation_id FROM agent_threads WHERE id = ?', task.threadId)!.conversation_id
  app.runtime.stop(conversationId, 'lock')
  await until(() => !app.runtime.isRunning(conversationId))
  const updated = app.agentTasks.get(task.id)
  assert.equal(updated.state, acted ? 'failed' : 'submitted')
  assert.equal(updated.outcome, acted ? 'uncertain' : null)
  if (acted) assert.match(updated.error!, /bloqueó.*Revisa/)
})

for (const acted of [true, false]) test(`C007: a locked routine stays due or resumes in place, acted=${acted}`, async t => {
  const { app, agent, rt } = fixture(t); const task = app.tasks.create({ agentId: agent.id, title: 'Synthetic routine', instructions: 'Fake', schedule: { type: 'once', at: new Date().toISOString() } })
  let runs = 0
  respond = async (req: any) => { runs++; if (runs > 1) return { content: 'Continued' }; return new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => reject(new Error('Synthetic transport abort')), { once: true })) }
  const pending = app.runtime.runTask(task)
  await until(() => requests.length === 1)
  const where = app.runtime.scheduledIn(task.id)!
  if (acted) rt.active.get(where.conversationId).currentItem.acted = true
  app.runtime.stop(where.conversationId, 'lock'); await pending
  await until(() => !app.runtime.isRunning(where.conversationId))
  const untouched = app.tasks.get(task.id)
  assert.equal(untouched.enabled, true); assert.equal(untouched.lastRunAt, null)
  const held = new QueueStore(app.db).all().filter(r => r.routineId === task.id)
  assert.equal(held.length, acted ? 1 : 0)
  if (acted) {
    assert.equal(held[0]!.opts.actedBefore, true); assert.match(held[0]!.input.text, /bloqueó.*sin repetir/)
    assert.equal(app.runtime.resumeHeld(), 1); await until(() => !app.runtime.isRunning(where.conversationId))
    assert.equal(app.tasks.get(task.id).lastResult, 'Continued')
  }
})

test('B066: task_list reads live tasks by default and retains every completed task for hechas', async t => {
  const { app, agent, ctx } = fixture(t)
  const make = (title: string, extra: any = {}) => app.tasks.create({ agentId: agent.id, title, instructions: 'Synthetic', schedule: { type: 'once', at: new Date().toISOString() }, ...extra })
  const complete = make('Finished synthetic')
  app.tasks.ran(complete.id, 'Synthetic result', ctx.conversationId)
  const live = make('Live synthetic')
  const suggestion = make('Suggested synthetic', { createdBy: 'suggested' })
  const recurring = make('Disabled recurring synthetic', { enabled: false, schedule: { type: 'interval', minutes: 60 } })
  const list = app.tasks.list.bind(app.tasks)
  app.tasks.list = () => { throw new Error('Default task_list must not read completed rows') }
  const active = await tool('task_list').run({}, ctx)
  assert.ok(!active.content.includes(complete.id))
  for (const task of [live, suggestion, recurring]) assert.ok(active.content.includes(task.id))
  app.tasks.list = list
  const all = await tool('task_list').run({ hechas: true }, ctx)
  assert.ok(all.content.includes(complete.id)); assert.match(all.content, /Synthetic result/)
  assert.equal(app.tasks.list().length, 4)
  assert.ok(app.conversations.get(ctx.conversationId))
})
