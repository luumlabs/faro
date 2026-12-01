import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'
import type { Tool } from '../src/tools/types.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { endIncognito, exportData } = await import('../src/gate/privacy.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { localEmbeddings } = await import('../src/services/local-embeddings.ts')
let respond: (req: any) => any = () => ({ content: 'Synthetic answer' })
const requests: any[] = []
PROVIDERS.push({ id: 'review-encargos', label: 'Synthetic', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) { requests.push(req); const message = await respond(req); yield { type: 'done', usage: { input: 1, output: 1, cachedInput: 0 }, finishReason: message.toolCalls?.length ? 'tool_calls' : 'stop', message: { role: 'assistant', ...message } } as any },
  async models() { return [{ id: 'fake', tools: true, vision: false }] },
})
function fixture(t: any) {
  requests.length = 0; respond = () => ({ content: 'Synthetic answer' }); setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-review-encargos-'))
  let app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000); app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'review-encargos', model: 'fake' })
  const worker = app.agents.create({ template: 'research', provider: 'review-encargos', model: 'fake' })
  const chat = app.conversations.create(agent.id)
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); setLanguage('es') })
  const ctx: any = { app, agent, conversationId: chat.id, runId: 'synthetic-run', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  return { get app() { return app }, agent, worker, chat, ctx, async reopen() { await app.stop(); app = new App({ dataDir: dir, realMac: false }); return app } }
}
const tool = (name: string): Tool => agentTools.find(t => t.name === name)!

for (const close of ['expire', 'delete']) test(`review C005: ${close} of a private handoff destination removes its message even when its origin is kept`, async t => {
  const { app, agent, worker, chat, ctx } = fixture(t)
  await tool('agent_handoff').run({ to: worker.id, summary: 'Public synthetic work', reason: 'Public work' }, ctx)
  const ordinary = app.db.get("SELECT id FROM agent_messages WHERE type = 'handoff'")!.id
  ctx.incognito = true // Runtime carries private inbox/board content through a turn in an otherwise kept chat.
  await tool('agent_handoff').run({ to: worker.id, summary: 'PRIVATE_SYNTHETIC_HANDOFF', reason: 'Private work' }, ctx)
  const privateMessage = app.db.get("SELECT id FROM agent_messages WHERE type = 'handoff' AND incognito = 1")!.id
  assert.equal(JSON.stringify(exportData(app.db)).includes('PRIVATE_SYNTHETIC_HANDOFF'), false)
  if (close === 'expire') assert.equal(endIncognito(app, { agentId: worker.id }), 1)
  else app.conversations.delete(app.db.get('SELECT id FROM conversations WHERE incognito = 1')!.id)
  assert.equal(app.db.get('SELECT 1 FROM agent_messages WHERE id = ?', privateMessage), undefined)
  assert.ok(app.db.get('SELECT 1 FROM agent_messages WHERE id = ?', ordinary))
  assert.equal(app.conversations.get(chat.id).agentId, agent.id)
})

test('review C003: agent_ask keeps a scope-private question off embeddings while public requests retain semantic search', async t => {
  const { app, worker, ctx } = fixture(t)
  const sent: string[] = []
  ;(app as any).embedder = { at: Date.now(), main: app.agents.main()?.provider, setup: app.providers.setup(app.agents.main()?.provider ?? ''), mac: localEmbeddings(app).key(), value: { model: 'synthetic', embed: async (texts: string[]) => { sent.push(...texts); return texts.map(() => Float32Array.from([1, 0, 0])) } } }
  app.memory.remember({ content: 'Synthetic astronomy interest' })
  await tool('agent_ask').run({ agent: worker.id, question: 'Synthetic astronomy PRIVATE question' }, { ...ctx, incognito: true })
  assert.equal(sent.length, 0)
  assert.equal(requests.length, 1, 'the requested consultation still ran')
  await tool('agent_ask').run({ agent: worker.id, question: 'Synthetic astronomy PUBLIC question' }, ctx)
  assert.ok(sent.length > 0)
  assert.ok(sent.every(s => !s.includes('PRIVATE')))
})

for (const outcome of ['error', 'uncertain'] as const) test(`review C006/C007: normalized collaboration ${outcome} retains its prior-effect warning`, t => {
  const { app, agent, worker, chat } = fixture(t)
  app.db.setSetting('paused', true)
  const task = app.dispatch.submit({ requester: agent, worker, title: 'Synthetic connection', instructions: 'Synthetic', originConversationId: chat.id, originRunId: 'synthetic', tainted: false, cap: worker.tools, waitSeconds: 0 }).task
  app.agentTasks.markEffect(task.id)
  const ts = new Date().toISOString()
  app.db.insert('collaboration_requests', { id: 'col_review', requester_id: agent.id, recipient_id: worker.id, conversation_id: chat.id, task_id: task.id, state: 'failed', payload: '{}', created_at: ts, updated_at: ts })
  const finished = app.dispatch.finish(task.id, 'failed', { outcome, error: 'Model words must not cross the clean connection channel' })
  assert.equal(finished.outcome, outcome)
  assert.doesNotMatch(finished.error!, /Model words/)
  assert.match(finished.error!, /Ya había actuado fuera de Faro/)
  assert.match(app.agentTasks.messages(task.id).at(-1)!.body, /Ya había actuado fuera de Faro/)
  assert.match(app.dispatch.resultText(finished), /Ya había actuado fuera de Faro/)
})

test('review C007: a locked routine with prior effects resumes once from its durable continuation after restart', async t => {
  const f = fixture(t)
  const task = f.app.tasks.create({ agentId: f.agent.id, title: 'Synthetic routine', instructions: 'Synthetic work', schedule: { type: 'once', at: new Date().toISOString() } })
  let effects = 0
  const rt = f.app.runtime as any
  rt.execute = async (_call: unknown, _tools: unknown, ctx: { conversationId: string }) => {
    rt.active.get(ctx.conversationId).currentItem.acted = true
    effects++
    return { content: 'Synthetic side effect completed' }
  }
  respond = (req: any) => !req.messages.some((m: any) => m.role === 'tool')
    ? { content: '', toolCalls: [{ id: 'synthetic-effect', name: 'task_list', arguments: '{}' }] }
    : new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => reject(new Error('Synthetic provider lost lock metadata')), { once: true }))
  const pending = f.app.runtime.runTask(task)
  await until(() => effects === 1 && requests.length === 2)
  const room = f.app.runtime.scheduledIn(task.id)!.conversationId
  f.app.runtime.stop(room, 'lock'); await pending
  await until(() => !f.app.runtime.isRunning(room))
  const app = await f.reopen()
  requests.length = 0
  respond = () => ({ content: 'Synthetic remainder completed' })
  assert.equal(app.runtime.resumeHeld(), 1)
  assert.equal(app.runtime.resumeHeld(), 0, 'a second tick cannot enqueue the same continuation')
  await until(() => app.tasks.get(task.id).lastResult === 'Synthetic remainder completed' && !app.runtime.isRunning(room))
  assert.equal(effects, 1)
  assert.equal(requests.length, 1)
  assert.ok(requests[0].messages.some((m: any) => m.role === 'tool' && m.content.includes('Synthetic side effect completed')))
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM run_queue')!.n, 0)
})
