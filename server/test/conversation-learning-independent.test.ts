import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { createAsk, answerAsk } = await import('../src/services/attention.ts')
const { closeAskWithHumanMessage, verifiedAskDecision } = await import('../src/services/ask-decisions.ts')
const { recallDecisions } = await import('../src/memory/decisions.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-independent-learning-'))
  const app = new App({ dataDir: directory, realMac: false })
  app.memory.embedPending = async () => 0
  app.db.setSetting('skills.enabled', false)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' } as any)
  const chat = app.conversations.create(agent.id)
  t.after(async () => { app.skills.stop(); app.reflection.erased(); app.backups.stop(); await app.skills.idle(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  const ctx: any = { app, agent, conversationId: chat.id, runId: 'fixture', signal: new AbortController().signal, depth: 0, tainted: false }
  return { app, agent, chat, ctx }
}

test('independent: a sealed chat answer remains historical knowledge after a later human message without retaining authorization', async t => {
  const { app, agent, chat } = fixture(t)
  const ask = createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, question: '¿Envío la propuesta violeta?', options: [{ label: 'No enviar', then: 'MODEL_ONLY' }, { label: 'Enviar', then: 'Envía.' }], tainted: false, origin: 'chat', foreground: true }).ask
  const human = app.conversations.add(chat.id, { role: 'user', source: 'mac', content: 'No envíes la propuesta violeta.' })
  closeAskWithHumanMessage(app, ask.id, human.id)
  assert.equal(recallDecisions(app, { agentId: agent.id, conversationId: chat.id, query: 'propuesta violeta', clean: true })[0]?.answer, human.content)
  app.conversations.add(chat.id, { role: 'user', source: 'mac', content: '¿Qué hora es?' })
  assert.equal(verifiedAskDecision(app.db, ask.id), null, 'the action authorization verifier must still require freshness')
  const later = recallDecisions(app, { agentId: agent.id, conversationId: chat.id, query: 'propuesta violeta', clean: true })
  assert.equal(later[0]?.answer, human.content, 'an unrelated later message does not erase the historical sealed answer')
})

test('independent: deleting a source chat scrubs standalone decision context copied by the real runtime', async t => {
  const { app } = fixture(t)
  const provider = 'test-independent-conversation-learning'
  const requests: any[] = []
  PROVIDERS.push({ id: provider, label: 'Fixture', auth: 'none', defaultBaseUrl: 'http://invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'fixture', tools: true }], async *chat(request: any) { requests.push(request); yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'Fixture response.' } } } } as any)
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === provider); if (i >= 0) PROVIDERS.splice(i, 1) })
  const agent = app.agents.create({ template: 'research', provider, model: 'fixture' } as any)
  const source = app.conversations.create(agent.id)
  const task = app.conversations.create(agent.id, 'task', 'Propuesta violeta')
  const resume = app.runtime.resume
  app.runtime.resume = () => true
  const ask = createAsk(app, { agentId: agent.id, conversationId: source.id, originConversationId: source.id, question: '¿Envío la propuesta violeta?', options: [{ label: 'No enviar PROTECTED_FIXTURE_DECISION', then: 'FORBIDDEN_MODEL_CONTINUATION' }, { label: 'Sí', then: 'Envía.' }], tainted: false, origin: 'chat', foreground: true }).ask
  answerAsk(app, ask.id, { option: ask.options[0]!.id }, new Date(), { kind: 'desktop', strong: false })
  app.runtime.resume = resume
  await app.runtime.turn(task.id, { text: 'propuesta violeta', source: 'heartbeat' }, { depth: 0, background: true })
  assert.match(JSON.stringify(requests[0]?.messages), /PROTECTED_FIXTURE_DECISION/, 'real runtime receives the sealed decision')
  const context = app.db.all<{ context: string }>('SELECT context FROM messages WHERE conversation_id=?', task.id).map(m => m.context).join('\n')
  assert.match(context, /Decisiones humanas verificadas/)
  assert.doesNotMatch(context, /Continuidad entre tus chats/, 'test exercises the standalone block')
  app.conversations.update(task.id, { summary: 'Derived summary PROTECTED_FIXTURE_DECISION' })
  app.conversations.delete(source.id)
  const after = app.db.all<{ context: string }>('SELECT context FROM messages WHERE conversation_id=?', task.id).map(m => m.context).join('\n')
  assert.deepEqual({ decisionCopied: after.includes('PROTECTED_FIXTURE_DECISION'), summary: app.conversations.get(task.id).summary }, { decisionCopied: false, summary: '' }, 'deleting the source removes copied decision context and invalidates its derived summary')
})

test('independent: rereading the same external observation is not additional corroboration', async t => {
  const { app, chat, ctx } = fixture(t)
  const remember: import('../src/tools/types.ts').Tool = coreTools.find(tool => tool.name === 'memory_remember')!
  const content = 'La solicitud de prueba está recibida.'
  for (let i = 0; i < 3; i++) {
    const read = app.conversations.add(chat.id, { role: 'tool', source: 'tool', toolName: 'browser_read', content: 'Fuente https://example.test/solicitud\n' + content })
    await remember.run({ content, evidence: content, source_message_id: read.id }, ctx)
  }
  const m = app.memory.list()[0]!
  assert.equal(m.origin, 'observed')
  assert.deepEqual({ evidenceCount: m.evidenceCount, confidence: m.confidence }, { evidenceCount: 1, confidence: .6 }, 'the same page and observation read three times is one piece of evidence')
  const human = app.conversations.add(chat.id, { role: 'user', source: 'mac', content })
  await remember.run({ content, evidence: content, source_message_id: human.id }, ctx)
  assert.equal(app.memory.get(m.id).origin, 'stated')
  assert.equal(app.memory.get(m.id).evidenceCount, 2, 'a human assertion is new evidence')
})

test('independent: paged external source read taints a real simulated runtime turn and retains unverified outcome', async t => {
  const { app } = fixture(t)
  const provider = 'test-independent-source-runtime'
  let sourceId = '', messageId = '', calls = 0
  const requests: any[] = []
  PROVIDERS.push({ id: provider, label: 'Fixture', auth: 'none', defaultBaseUrl: 'http://invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'fixture', tools: true }], async *chat(request: any) {
    requests.push(request)
    const message = calls++ === 0 ? { role: 'assistant', content: '', toolCalls: [{ id: 'call_fixture_source', name: 'conversation_recall', arguments: JSON.stringify({ results: true, conversation_id: sourceId, message_id: messageId }) }] } : { role: 'assistant', content: 'The result remains unverified.' }
    yield { type: 'done', finishReason: calls === 1 ? 'tool_calls' : 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message }
  } } as any)
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === provider); if (i >= 0) PROVIDERS.splice(i, 1) })
  const agent = app.agents.create({ template: 'main', role: 'main', provider, model: 'fixture' } as any)
  const source = app.conversations.create(agent.id)
  const here = app.conversations.create(agent.id)
  sourceId = source.id
  const observed = app.conversations.add(source.id, { role: 'tool', source: 'tool', toolName: 'browser_read', content: 'UNCERTAIN_SOURCE_FIXTURE', meta: { outcome: 'unverified', effect: 'unknown', next: 'observe' } })
  messageId = observed.id
  await app.runtime.turn(here.id, { text: 'Recover the fixture result.', source: 'mac' }, { depth: 0 })
  assert.equal(requests.length, 2)
  assert.equal(app.conversations.get(here.id).tainted, true)
  const returned = app.conversations.messages(here.id).find(m => m.role === 'tool' && m.toolName === 'conversation_recall')!
  assert.match(returned.content, /UNCERTAIN_SOURCE_FIXTURE/)
  assert.match(returned.content, /"outcome":"unverified"/)
  assert.match(returned.content, /"effect":"unknown"/)
})

test('independent: compaction bounds do not expose a secret body and all permitted oversized source pages remain recoverable', async t => {
  const { app, agent, chat } = fixture(t)
  const { compactionTranscript, recallResults } = await import('../src/memory/results.ts')
  const secret = app.conversations.add(chat.id, { role: 'tool', source: 'tool', toolName: 'browser_read', content: 'contraseña: FixtureOnlySecret123!' })
  const source = app.conversations.add(chat.id, { role: 'tool', source: 'tool', toolName: 'browser_read', content: 'Synthetic prefix '.repeat(9000) + 'MIDDLE_VERIFICATION_FIXTURE' + ' synthetic suffix'.repeat(9000), meta: { outcome: 'unverified', effect: 'unknown' } })
  const transcript = compactionTranscript([secret, source], m => m.role)
  assert.ok(transcript.length <= 120_000)
  assert.doesNotMatch(transcript, /FixtureOnlySecret123/)
  const here = app.conversations.create(agent.id)
  const opts = { agentId: agent.id, currentId: here.id, conversationId: chat.id, clean: true }
  assert.doesNotMatch(recallResults(app, { ...opts, messageId: secret.id }).content, /FixtureOnlySecret123/)
  const found = JSON.parse(recallResults(app, { ...opts, query: 'MIDDLE_VERIFICATION_FIXTURE' }).content)
  assert.equal(found.sources[0]?.messageId, source.id)
  assert.match(recallResults(app, { ...opts, messageId: source.id, offset: found.sources[0].suggestedOffset }).content, /MIDDLE_VERIFICATION_FIXTURE/)
  const other = app.agents.create({ template: 'research', provider: 'local', model: 'fixture' } as any)
  assert.doesNotMatch(recallResults(app, { ...opts, agentId: other.id, messageId: source.id }).content, /MIDDLE_VERIFICATION_FIXTURE/)
  app.conversations.update(chat.id, { incognito: true })
  assert.doesNotMatch(recallResults(app, { ...opts, messageId: source.id }).content, /MIDDLE_VERIFICATION_FIXTURE/)
})
