import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { MemoryService } = await import('../src/memory/memory.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { createAsk } = await import('../src/services/attention.ts')
const { closeAskWithHumanMessage, verifiedAskDecision, historicalAskDecision } = await import('../src/services/ask-decisions.ts')
const { recallDecisions } = await import('../src/memory/decisions.ts')
const remember: import('../src/tools/types.ts').Tool = coreTools.find(t => t.name === 'memory_remember')!

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-learning-corrector-'))
  let app = new App({ dataDir: directory, realMac: false })
  const setup = () => { app.memory.embedPending = async () => 0; app.db.setSetting('skills.enabled', false); app.db.setSetting('memory.reflectDelayMs', 3_600_000) }
  setup()
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' } as any)
  const chat = app.conversations.create(agent.id)
  const ctx: any = { app, agent, conversationId: chat.id, runId: 'fixture', signal: new AbortController().signal, depth: 0, tainted: false }
  const close = async () => { app.skills.stop(); app.reflection.erased(); app.backups.stop(); await app.skills.idle(); app.db.close() }
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }) })
  return { get app() { return app }, agent, chat, ctx, async restart() { await close(); app = new App({ dataDir: directory, realMac: false }); setup(); ctx.app = app; return app } }
}
const legacyKey = (id: string) => createHash('sha256').update(JSON.stringify(['faro-memory-evidence-v1', 'message', id])).digest('hex')
const content = 'La solicitud sintética está recibida.'
const body = (url = 'https://example.test/solicitud') => `Ahora en: Solicitud — ${url}\n\n## Texto\n${content}`
const read = (f: ReturnType<typeof fixture>, text = body()) => f.app.conversations.add(f.ctx.conversationId, { role: 'tool', source: 'tool', toolName: 'browser_read', content: text })
const learn = (f: ReturnType<typeof fixture>, id: string) => remember.run({ content, evidence: content, source_message_id: id }, f.ctx)
const receipts = (app: InstanceType<typeof App>, id: string) => app.db.all<{ source_hash: string }>('SELECT source_hash FROM memory_evidence WHERE memory_id=? ORDER BY source_hash', id)

function sealed(f: ReturnType<typeof fixture>, expired = false) {
  const ask = createAsk(f.app, { agentId: f.agent.id, conversationId: f.chat.id, originConversationId: f.chat.id, question: '¿Envío la propuesta violeta?', options: [{ label: 'No enviar', then: 'MODEL_ONLY' }, { label: 'Sí', then: 'Envía.' }], tainted: false, origin: 'chat', foreground: true }).ask
  if (expired) f.app.db.run("UPDATE asks SET status='expired', expires_at='2020-01-01T00:00:00.000Z' WHERE id=?", ask.id)
  const human = f.app.conversations.add(f.chat.id, { role: 'user', source: 'mac', content: 'No envíes la propuesta violeta.' })
  closeAskWithHumanMessage(f.app, ask.id, human.id)
  return { ask, human }
}

for (const mutation of ['edit', 'hide', 'delete', 'supersede'] as const) test(`CLIR02: historical decisions verify the original seal after later input; ${mutation} does not revive earlier authority`, t => {
  const f = fixture(t), { ask, human } = sealed(f)
  const current = f.app.conversations.add(f.chat.id, { role: 'user', source: 'iphone', content: 'Ahora sí: envía la propuesta violeta.' })
  assert.equal(verifiedAskDecision(f.app.db, ask.id), null)
  const history = historicalAskDecision(f.app.db, ask.id)!
  assert.equal(history.answer.text, human.content)
  assert.equal('actor' in history, false)
  if (mutation === 'supersede') {
    closeAskWithHumanMessage(f.app, ask.id, current.id)
    assert.equal(historicalAskDecision(f.app.db, ask.id)?.answer.text, current.content)
    f.app.db.run('DELETE FROM messages WHERE id=?', current.id)
  } else if (mutation === 'delete') f.app.db.run('DELETE FROM messages WHERE id=?', human.id)
  else f.app.db.run(`UPDATE messages SET ${mutation === 'edit' ? "content='Modified fixture'" : 'hidden=1'} WHERE id=?`, human.id)
  assert.equal(historicalAskDecision(f.app.db, ask.id), null)
  assert.equal(verifiedAskDecision(f.app.db, ask.id), null)
})

test('CLIR02: a genuine chat reply to an expired card remains scoped history after an unrelated message and restart', async t => {
  const f = fixture(t), { ask, human } = sealed(f, true)
  f.app.conversations.add(f.chat.id, { role: 'user', source: 'mac', content: '¿Qué hora es?' })
  await f.restart()
  assert.equal(verifiedAskDecision(f.app.db, ask.id), null)
  const rows = recallDecisions(f.app, { agentId: f.agent.id, conversationId: f.chat.id, query: 'propuesta violeta', clean: true })
  assert.equal(rows[0]?.answer, human.content)
  assert.doesNotMatch(JSON.stringify(rows), /MODEL_ONLY/)
})

test('CLIR03: observation identity survives a different chat and restart; a new source and human assertion remain distinct', async t => {
  const f = fixture(t)
  const original = read(f)
  await learn(f, original.id)
  const m = f.app.memory.list()[0]!
  f.ctx.conversationId = f.app.conversations.create(f.agent.id).id
  await learn(f, read(f).id)
  await f.restart()
  await learn(f, read(f, body().replace(/\n/g, '\r\n')).id)
  assert.deepEqual([f.app.memory.get(m.id).evidenceCount, f.app.memory.get(m.id).confidence], [1, .6])
  assert.equal(f.app.db.get('SELECT source_message_id FROM memories WHERE id=?', m.id)?.source_message_id, original.id)
  assert.equal(receipts(f.app, m.id).length, 1)
  assert.doesNotMatch(JSON.stringify(receipts(f.app, m.id)), /example\.test|solicitud|msg_|cnv_/)
  const distinct = read(f, body('https://independent.test/confirmation'))
  await learn(f, distinct.id)
  assert.equal(f.app.memory.get(m.id).evidenceCount, 2)
  const human = f.app.conversations.add(f.ctx.conversationId, { role: 'user', source: 'mac', content })
  await learn(f, human.id)
  assert.equal(f.app.memory.get(m.id).origin, 'stated')
  assert.equal(f.app.memory.get(m.id).evidenceCount, 3)
  assert.equal(f.app.db.get('SELECT source_message_id FROM memories WHERE id=?', m.id)?.source_message_id, human.id)
  await learn(f, distinct.id)
  assert.equal(f.app.memory.get(m.id).evidenceCount, 3)
})

async function legacy(f: ReturnType<typeof fixture>) {
  // A database written by the legacy build has no completed migration marker.
  f.app.db.run("DELETE FROM settings WHERE key = 'memory.observationsCanonicalized'")
  const reads = [read(f), read(f), read(f)]
  await learn(f, reads[0]!.id)
  const m = f.app.memory.list()[0]!
  f.app.db.run('DELETE FROM memory_evidence WHERE memory_id=?', m.id)
  for (const r of reads) f.app.db.insert('memory_evidence', { memory_id: m.id, source_hash: legacyKey(r.id) })
  f.app.db.update('memories', m.id, { evidence_count: 3, confidence: .804 })
  return { reads, m }
}

test('CLIR03: migration collapses proved legacy aliases once and retains the actual source ID', async t => {
  const f = fixture(t), { m, reads } = await legacy(f)
  for (let i = 0; i < 2; i++) {
    await f.restart()
    assert.equal(f.app.memory.get(m.id).evidenceCount, 1)
    assert.ok(Math.abs(f.app.memory.get(m.id).confidence - .6) < 1e-12)
    assert.equal(receipts(f.app, m.id).length, 1)
    assert.equal(f.app.db.get('SELECT source_message_id FROM memories WHERE id=?', m.id)?.source_message_id, reads[0]!.id)
    await learn(f, read(f).id)
    assert.equal(f.app.memory.get(m.id).evidenceCount, 1)
  }
  // Losing an old message must not seed a second, message-shaped alias beside its durable observation receipt.
  f.app.db.run('DELETE FROM messages WHERE id=?', reads[0]!.id)
  await f.restart()
  await learn(f, read(f).id)
  assert.equal(receipts(f.app, m.id).length, 1)
})

test('CLIR03: canonicalization rolls receipt and confidence changes back together on a write failure', async t => {
  const f = fixture(t), { m } = await legacy(f)
  const before = receipts(f.app, m.id)
  f.app.db.raw.exec("CREATE TRIGGER fixture_receipt_failure BEFORE DELETE ON memory_evidence WHEN (SELECT COUNT(*) FROM memory_evidence WHERE source_hash LIKE 'observation:%') > 0 BEGIN SELECT RAISE(ABORT, 'fixture migration failure'); END")
  assert.throws(() => new MemoryService(f.app.db), /fixture migration failure/)
  assert.deepEqual(receipts(f.app, m.id), before)
  assert.equal(f.app.memory.get(m.id).evidenceCount, 3)
  assert.equal(f.app.memory.get(m.id).confidence, .804)
  f.app.db.raw.exec('DROP TRIGGER fixture_receipt_failure')
  await f.restart()
  assert.equal(f.app.memory.get(m.id).evidenceCount, 1)
})

test('CLIR03: consolidation unions canonical observations and does not revive legacy duplicate reinforcement', async t => {
  const f = fixture(t), { m, reads } = await legacy(f)
  const other = f.app.memory.remember({ content: 'Otra afirmación sintética', origin: 'observed', source: f.chat.id, sourceMessageId: reads[1]!.id })
  f.app.db.update('memories', other.id, { content, evidence_count: 3, confidence: .804 })
  f.app.db.run('DELETE FROM memory_evidence WHERE memory_id=?', other.id)
  for (const r of reads) f.app.db.insert('memory_evidence', { memory_id: other.id, source_hash: legacyKey(r.id) })
  const report = await f.app.reflection.consolidate()
  assert.equal(report.merged.length, 1)
  const kept = f.app.memory.list()[0]!
  assert.ok([m.id, other.id].includes(kept.id))
  assert.equal(kept.evidenceCount, 1)
  assert.ok(Math.abs(kept.confidence - .6) < 1e-12)
  assert.equal(receipts(f.app, kept.id).length, 1)
  await f.restart()
  await learn(f, read(f).id)
  assert.equal(f.app.memory.get(kept.id).evidenceCount, 1)
})


test('CLIR03: an uncounted legacy alias cannot subtract a genuine human assertion or downgrade a UI correction', async t => {
  const f = fixture(t)
  f.app.db.run("DELETE FROM settings WHERE key = 'memory.observationsCanonicalized'")
  const original = read(f)
  await learn(f, original.id)
  const m = f.app.memory.list()[0]!
  const human = f.app.conversations.add(f.chat.id, { role: 'user', source: 'mac', content })
  await learn(f, human.id)
  const before = f.app.memory.get(m.id)
  f.app.db.insert('memory_evidence', { memory_id: m.id, source_hash: legacyKey(original.id) })
  await f.restart()
  assert.equal(f.app.memory.get(m.id).evidenceCount, 2)
  assert.equal(f.app.memory.get(m.id).confidence, before.confidence)
  assert.equal(f.app.db.get('SELECT source_message_id FROM memories WHERE id=?', m.id)?.source_message_id, human.id)
  assert.equal(receipts(f.app, m.id).length, 2)
  f.app.memory.update(m.id, { content: 'La solicitud sintética está recibida y revisada.' })
  await f.restart()
  assert.equal(f.app.memory.get(m.id).origin, 'user_ui')
  assert.equal(f.app.memory.get(m.id).confidence, 1)
  assert.equal(f.app.memory.get(m.id).evidenceCount, 1)
})
