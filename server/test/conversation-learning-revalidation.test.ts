import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { createAsk, answerAsk } = await import('../src/services/attention.ts')
const { recallDecisions, decisionsBlock } = await import('../src/memory/decisions.ts')

function fixture(t: TestContext, provider = 'local') {
  const directory = mkdtempSync(join(tmpdir(), 'faro-independent-learning-revalidation-'))
  const app = new App({ dataDir: directory, realMac: false })
  app.memory.embedPending = async () => 0
  app.db.setSetting('skills.enabled', false)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider, model: 'fixture' } as any)
  const source = app.conversations.create(agent.id)
  const task = app.conversations.create(agent.id, 'task', 'Propuesta violeta')
  const resume = app.runtime.resume
  app.runtime.resume = () => true
  const ask = createAsk(app, { agentId: agent.id, conversationId: source.id, originConversationId: source.id, question: '¿Envío la propuesta violeta?', options: [{ label: 'No enviar INFLIGHT_PRIVATE_FIXTURE', then: 'MODEL_ONLY' }, { label: 'Enviar', then: 'Envía.' }], tainted: false, origin: 'chat', foreground: true }).ask
  answerAsk(app, ask.id, { option: ask.options[0]!.id }, new Date(), { kind: 'desktop', strong: false })
  app.runtime.resume = resume
  t.after(async () => { app.skills.stop(); app.reflection.erased(); app.backups.stop(); await app.skills.idle(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { app, agent, source, task }
}

test('revalidation: source deletion during active runtime removes the standalone decision from the next model request', async t => {
  const provider = 'test-independent-active-decision'
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  PROVIDERS.push({ id: provider, label: 'Fixture', auth: 'none', defaultBaseUrl: 'http://invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'fixture', tools: true }], async *chat(request: any) {
    requests.push(JSON.stringify(request.messages))
    if (requests.length === 1) {
      started.resolve()
      await release.promise
      yield { type: 'done', finishReason: 'tool_calls', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '', toolCalls: [{ id: 'call_fixture', name: 'memory_search', arguments: '{"query":"unrelated orange folders"}' }] } }
    } else yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'Fixture complete.' } }
  } } as any)
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === provider); if (i >= 0) PROVIDERS.splice(i, 1) })
  const { app, source, task } = fixture(t, provider)
  const work = app.runtime.turn(task.id, { text: 'propuesta violeta', source: 'heartbeat' }, { depth: 0, background: true })
  await started.promise
  try {
    assert.match(requests[0]!, /INFLIGHT_PRIVATE_FIXTURE/)
    app.conversations.update(task.id, { summary: 'Derived INFLIGHT_PRIVATE_FIXTURE' })
    app.db.update('conversations', task.id, { memory_snapshot: '{"text":"Derived INFLIGHT_PRIVATE_FIXTURE","ids":[]}' })
    assert.match(app.db.get('SELECT memory_snapshot FROM conversations WHERE id=?', task.id)?.memory_snapshot, /INFLIGHT_PRIVATE_FIXTURE/)
    app.conversations.delete(source.id)
    assert.equal(app.conversations.get(task.id).summary, '')
    assert.equal(app.db.get('SELECT memory_snapshot FROM conversations WHERE id=?', task.id)?.memory_snapshot, '')
  } finally { release.resolve() }
  await work
  assert.equal(requests.length, 2)
  assert.doesNotMatch(requests[1]!, /INFLIGHT_PRIVATE_FIXTURE/)
  assert.doesNotMatch(JSON.stringify(app.db.all('SELECT context FROM messages WHERE conversation_id=?', task.id)), /INFLIGHT_PRIVATE_FIXTURE/)
})

test('revalidation: late compaction cannot restore a standalone decision after deleting its origin', async t => {
  const { app, agent, source, task } = fixture(t)
  const block = decisionsBlock(recallDecisions(app, { agentId: agent.id, conversationId: task.id, query: 'propuesta violeta', clean: true }))!
  assert.match(block, /INFLIGHT_PRIVATE_FIXTURE/)
  app.conversations.add(task.id, { role: 'user', source: 'mac', content: 'Continuar', context: block })
  for (let i = 0; i < 24; i++) app.conversations.add(task.id, { role: i % 2 ? 'assistant' : 'user', source: i % 2 ? 'agent' : 'mac', content: `Unrelated fixture ${i}` })
  const unrelated = app.conversations.create(agent.id)
  app.conversations.update(unrelated.id, { summary: 'Independent fixture summary' })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  ;(app.reflection as any).complete = async () => { started.resolve(); return release.promise }
  const work = app.reflection.compact(task.id, agent)
  await started.promise
  app.conversations.delete(source.id)
  release.resolve('Stale summary INFLIGHT_PRIVATE_FIXTURE')
  await work
  assert.equal(app.conversations.get(task.id).summary, '')
  assert.equal(app.conversations.get(task.id).summaryUntil, 0)
  assert.doesNotMatch(JSON.stringify(app.db.all('SELECT context FROM messages WHERE conversation_id=?', task.id)), /INFLIGHT_PRIVATE_FIXTURE/)
  assert.equal(app.conversations.get(unrelated.id).summary, 'Independent fixture summary')
})
