import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'
import { eraseData, exportData, NOT_EXPORTED, ERASED_TABLES } from '../src/gate/privacy.ts'
import type { Tool } from '../src/tools/types.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { coreTools } = await import('../src/tools/core.ts')

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-evidence-'))
  let db = new Db(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, get db() { return db }, reopen() { db.close(); db = new Db(directory); return new MemoryService(db) }, memory: new MemoryService(db) }
}
const input = { content: 'Prefiere carpetas violetas', kind: 'preference', origin: 'inferred' as const, confidence: 0.4, evidence: 'Ordenemos carpetas', sourceMessageId: 'fixture-message-1' }

test('one source counts once across retries and restart; a later human assertion is new evidence', t => {
  const f = fixture(t)
  let memory = f.memory
  const first = memory.remember(input)
  const same = memory.remember(input)
  assert.equal(same.id, first.id)
  assert.equal(same.evidenceCount, 1)
  assert.equal(same.confidence, first.confidence)
  memory = f.reopen()
  assert.equal(memory.remember(input).evidenceCount, 1)
  const later = memory.remember({ ...input, sourceMessageId: 'fixture-message-2', origin: 'stated' })
  assert.equal(later.evidenceCount, 2)
  assert.ok(later.confidence > first.confidence)
  assert.equal(memory.remember(input).evidenceCount, 2, 'replaying an older source does not count again')
  assert.equal(memory.remember({ ...input, sourceMessageId: 'fixture-message-2' }).evidenceCount, 2)
  assert.equal(memory.remember({ ...input, sourceMessageId: 'fixture-message-3' }).evidenceCount, 3)
})

test('quote-only callers do not invent confirmations from identical evidence', t => {
  const { memory } = fixture(t)
  const first = memory.remember({ ...input, origin: 'stated', sourceMessageId: undefined })
  assert.equal(memory.remember({ ...input, origin: 'stated', sourceMessageId: undefined }).evidenceCount, 1)
  assert.equal(memory.confirm(first.id, { evidence: input.evidence }).evidenceCount, 1)
  assert.equal(memory.confirm(first.id, { evidence: 'Ahora prefiero carpetas violetas' }).evidenceCount, 2)
})

test('restoring a previous database without receipts uses its original source without rewriting the fact', t => {
  const f = fixture(t)
  const old = f.memory.remember(input)
  f.db.run('DROP TABLE IF EXISTS memory_evidence')
  const memory = f.reopen()
  const replay = memory.remember(input)
  assert.equal(replay.id, old.id)
  assert.equal(replay.evidenceCount, old.evidenceCount)
  assert.equal(replay.confidence, old.confidence)
  assert.deepEqual(f.db.all('PRAGMA foreign_key_check'), [])
})

test('fact and evidence commits roll back together on a receipt write failure', t => {
  const { db, memory } = fixture(t)
  const old = memory.remember(input)
  db.raw.exec("CREATE TRIGGER fixture_fail_evidence BEFORE INSERT ON memory_evidence BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END")
  assert.throws(() => memory.remember({ ...input, sourceMessageId: 'new-source' }), /fixture write failed/)
  assert.equal(memory.get(old.id).evidenceCount, old.evidenceCount)
  assert.equal(memory.get(old.id).confidence, old.confidence)
  assert.throws(() => memory.remember({ ...input, content: 'Prefiere carpetas naranjas', sourceMessageId: 'new-fact' }), /fixture write failed/)
  assert.equal(memory.list({ limit: null }).length, 1)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 1)
})

test('forget and erase remove receipts; their privacy inventory holds no extra quote or message identifier', t => {
  const { db, memory, directory } = fixture(t)
  const fact = memory.remember(input)
  const receipt = JSON.stringify(db.all('SELECT * FROM memory_evidence'))
  assert.doesNotMatch(receipt, /Ordenemos|carpetas|fixture-message-1/)
  assert.ok(NOT_EXPORTED.memory_evidence)
  assert.ok((ERASED_TABLES as readonly string[]).includes('memory_evidence'))
  assert.equal(exportData(db).memories.length, 1)
  memory.forget(fact.id)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 0)
  memory.remember({ ...input, content: 'Prefiere etiquetas naranjas' })
  eraseData(db, directory)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 0)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
})

test('memory tool and reflection of the same human message share one evidence; a later confirm counts once', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-tool-evidence-'))
  const app = new App({ dataDir: directory, realMac: false })
  t.after(() => { app.reflection.erased(); app.skills.stop(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
  const c = app.conversations.create(agent.id)
  const text = 'Prefiero carpetas violetas; recuérdalo.'
  const human = app.conversations.add(c.id, { role: 'user', source: 'mac', content: text })
  const tool: Tool = coreTools.find(tool => tool.name === 'memory_remember')!
  await tool.run({ content: input.content, kind: 'preference', para: 'todos', evidence: text, source_message_id: human.id }, { app, agent, conversationId: c.id, humanMessageId: human.id, runId: 'fixture', signal: new AbortController().signal, depth: 0, tainted: false } as any)
  const fact = app.memory.list()[0]!
  ;(app.reflection as any).complete = async () => JSON.stringify({ facts: [{ op: 'confirm', target: fact.id, evidence: text }], episode: null, agent_notes: [], used_memories: [] })
  await app.reflection.reflect(c.id)
  assert.equal(app.memory.get(fact.id).evidenceCount, 1, 'tool and reflection saw the same assertion')
  const second = app.conversations.add(c.id, { role: 'user', source: 'mac', content: text })
  await app.reflection.reflect(c.id)
  assert.equal(app.memory.get(fact.id).evidenceCount, 2, 'the same words said again in another message count')
  app.conversations.update(c.id, { reflectedUntil: human.seq })
  await app.reflection.reflect(c.id)
  assert.equal(app.memory.get(fact.id).evidenceCount, 2, 'cursor replay after a restart or interruption is idempotent')
  assert.equal(app.conversations.get(c.id).reflectedUntil, second.seq)
})

test('consolidating legacy duplicates unions evidence receipts instead of counting an overlapping source twice', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-merge-evidence-'))
  const app = new App({ dataDir: directory, realMac: false })
  app.memory.embedPending = async () => 0
  t.after(() => { app.reflection.erased(); app.skills.stop(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  app.memory.remember(input)
  const second = app.memory.remember({ ...input, content: 'Prefiere carpetas naranjas' })
  app.db.update('memories', second.id, { content: input.content }) // A duplicate left by an older version.
  const report = await app.reflection.consolidate()
  assert.equal(report.merged.length, 1)
  const kept = app.memory.list()[0]!
  assert.equal(kept.evidenceCount, 1)
  assert.equal(app.memory.remember(input).evidenceCount, 1)
  assert.equal(app.memory.remember({ ...input, sourceMessageId: 'later-human-message' }).evidenceCount, 2)
})
