import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'
import { organizedProfile } from '../src/memory/organization.ts'
import { memoryText } from '../src/memory/view.ts'
import { snapshotSync } from '../src/services/backups.ts'
import { createHash } from 'node:crypto'
import { toBlob } from '../src/memory/embeddings.ts'

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-independent-memory-'))
  let db = new Db(directory)
  t.after(() => { if (db.raw.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, get db() { return db }, memory: new MemoryService(db), reopen() { if (db.raw.isOpen) db.close(); db = new Db(directory); return new MemoryService(db) } }
}
function generated(memory: MemoryService) {
  memory.setProfile(organizedProfile(memory.list({ owner: null, limit: null }), memory.entities(), memoryText, 'en'))
}

test('review: legacy reflection evidence does not become a new assertion when its message ID is first propagated', t => {
  const f = fixture(t)
  const oldInput = { content: 'Prefers violet folders', kind: 'preference', source: 'reflection:cnv_fixture', evidence: 'I prefer violet folders', origin: 'stated' as const, saidAt: '2026-01-01T00:00:00.000Z' }
  f.db.insert('agents', { id: 'agt_fixture', name: 'Fixture', glyph: 'F', color: 'blue', provider: 'local', model: 'fixture', created_at: oldInput.saidAt, updated_at: oldInput.saidAt })
  f.db.insert('conversations', { id: 'cnv_fixture', agent_id: 'agt_fixture', created_at: oldInput.saidAt, updated_at: oldInput.saidAt })
  f.db.insert('messages', { id: 'msg_fixture_original', conversation_id: 'cnv_fixture', role: 'user', source: 'mac', content: oldInput.evidence, created_at: oldInput.saidAt })
  // Before this patch reflection did not pass sourceMessageId, even though it knew the message.
  const old = f.memory.remember(oldInput)
  f.db.update('memories', old.id, { created_at: '2026-01-01T00:00:01.000Z', updated_at: '2026-01-01T00:00:01.000Z' })
  assert.equal(f.db.get('SELECT source_message_id FROM memories WHERE id = ?', old.id)?.source_message_id, null)
  f.db.run('DROP TABLE memory_evidence')
  const memory = f.reopen()
  const replay = memory.remember({ ...oldInput, sourceMessageId: 'msg_fixture_original' })
  assert.equal(replay.evidenceCount, old.evidenceCount, 'reprocessing the original reflection source is not fresh evidence')
  assert.equal(replay.confidence, old.confidence)
  f.db.insert('messages', { id: 'msg_fixture_later', conversation_id: 'cnv_fixture', role: 'user', source: 'mac', content: oldInput.evidence, created_at: '2026-01-02T00:00:00.000Z' })
  const later = memory.remember({ ...oldInput, sourceMessageId: 'msg_fixture_later', saidAt: '2026-01-02T00:00:00.000Z' })
  assert.equal(later.evidenceCount, old.evidenceCount + 1, 'the same assertion made by the human later is fresh')
})

for (const shape of ['quote', 'at'] as const) test(`review: legacy ${shape} receipt becomes one canonical source, including consolidation`, t => {
  const { db, memory } = fixture(t)
  const at = '2026-01-01T00:00:00.000Z'
  const evidence = 'I use violet folders and violet labels'
  db.insert('agents', { id: 'agt_fixture', name: 'Fixture', glyph: 'F', color: 'blue', provider: 'local', model: 'fixture', created_at: at, updated_at: at })
  db.insert('conversations', { id: 'cnv_fixture', agent_id: 'agt_fixture', created_at: at, updated_at: at })
  db.insert('messages', { id: 'msg_fixture_original', conversation_id: 'cnv_fixture', role: 'user', source: 'mac', content: evidence, created_at: at })
  const input = { content: 'Uses violet folders', kind: 'preference', origin: 'stated' as const, source: 'reflection:cnv_fixture', evidence, ...(shape === 'at' ? { saidAt: at } : {}) }
  const first = memory.remember(input)
  const other = memory.remember({ ...input, content: 'Uses violet labels' })
  const legacyKey = createHash('sha256').update(JSON.stringify(['faro-memory-evidence-v1', shape, 'cnv_fixture', shape === 'at' ? at : evidence])).digest('hex')
  for (const row of [first, other]) {
    db.update('memories', row.id, { source_message_id: null, created_at: '2026-01-01T00:00:01.000Z' })
    db.run('DELETE FROM memory_evidence WHERE memory_id = ?', row.id)
    db.insert('memory_evidence', { memory_id: row.id, source_hash: legacyKey })
  }
  assert.equal(memory.remember({ ...input, sourceMessageId: 'msg_fixture_original' }).evidenceCount, first.evidenceCount)
  assert.equal(memory.remember(input).evidenceCount, first.evidenceCount, 'older quote/date caller reuses the canonical receipt')
  assert.equal(db.get('SELECT source_message_id FROM memories WHERE id = ?', first.id)?.source_message_id, 'msg_fixture_original')
  assert.equal(memory.mergeEvidence(first.id, other.id), 1, 'one human assertion is one overlap, not two aliases')
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence WHERE memory_id = ?', first.id)?.n, 1)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence WHERE memory_id = ?', other.id)?.n, 1)
})

test('review: a subject correction retires its own generated line when an unrelated personal claim has the same raw words', t => {
  const { memory } = fixture(t)
  const personal = memory.remember({ content: 'Uses violet folders', origin: 'stated' })
  const project = memory.remember({ content: personal.content, origin: 'stated', subject: { name: 'Lattice', kind: 'thing' } })
  generated(memory)
  assert.match(memory.profile().content, /Lattice: Uses violet folders/)
  const corrected = memory.supersede(project.id, { content: 'Uses orange folders', origin: 'stated' })
  assert.equal(memory.get(project.id).supersededBy, corrected.id)
  assert.match(memory.profile().content, /^- Uses violet folders$/m, 'unrelated personal fact stays')
  assert.doesNotMatch(memory.profile().content, /Lattice: Uses violet folders/, 'superseded subject fact leaves')
  assert.match(memory.profile().content, /Lattice: Uses orange folders/)
})

for (const method of ['update', 'supersede', 'expire'] as const) test(`review: ${method} rolls the source and profile back together on a profile write failure`, t => {
  const { db, memory } = fixture(t)
  const original = memory.remember({ content: 'Prefers violet folders', kind: 'preference', origin: 'stated', sourceMessageId: 'msg_fixture_original' })
  generated(memory)
  const profile = memory.profile()
  db.raw.exec("CREATE TRIGGER fixture_profile_failure BEFORE UPDATE ON profile BEGIN SELECT RAISE(ABORT, 'fixture profile failure'); END")
  assert.throws(() => {
    if (method === 'update') memory.update(original.id, { content: 'Prefers orange folders' })
    if (method === 'supersede') memory.supersede(original.id, { content: 'Prefers orange folders', origin: 'stated', sourceMessageId: 'msg_fixture_next' })
    if (method === 'expire') memory.expire(original.id)
  }, /fixture profile failure/)
  assert.deepEqual(memory.get(original.id), original)
  assert.deepEqual(memory.profile(), profile)
  assert.equal(memory.list({ limit: null }).length, 1)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 1)
})

test('review: persisted receipts survive an actual backup and lost-file restoration', t => {
  const f = fixture(t)
  const input = { content: 'Prefers violet folders', origin: 'stated' as const, sourceMessageId: 'msg_fixture_original' }
  const original = f.memory.remember(input)
  snapshotSync(f.db.raw, f.directory, 'review')
  f.db.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(f.directory, `faro.db${suffix}`), { force: true })
  const restored = f.reopen()
  assert.ok(f.db.recovered?.restoredFrom)
  assert.equal(restored.remember(input).evidenceCount, original.evidenceCount)
  assert.equal(restored.remember({ ...input, sourceMessageId: 'msg_fixture_later' }).evidenceCount, 2)
  assert.deepEqual(f.db.all('PRAGMA foreign_key_check'), [])
})

for (const method of ['recall', 'find'] as const) {
  for (const mutation of ['forget', 'correct-away', 'audience', 'expire', 'reader-access', 'financial-access'] as const) {
    test(`review: ${method} excludes semantic-only candidates withdrawn during the embedder await (${mutation})`, async t => {
      const { db } = fixture(t)
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const memory = new MemoryService(db, async () => ({ model: 'fixture/vector', async embed() { started.resolve(); await release.promise; return [new Float32Array([1, 0])] } }))
      const ts = new Date().toISOString()
      db.insert('agents', { id: 'reader', name: 'Fixture', role: 'specialist', glyph: 'F', color: 'blue', provider: 'local', model: 'fixture', created_at: ts, updated_at: ts })
      const fact = memory.remember({ content: 'Uses violet folders', origin: 'stated', learnedBy: 'learner' })
      const alternative = memory.remember({ content: 'Uses orange envelopes', origin: 'stated', agentId: 'reader' })
      for (const item of [fact, alternative]) db.update('memories', item.id, { embedding: toBlob(new Float32Array([1, 0])), embedding_model: 'fixture/vector' })
      assert.deepEqual(memory.search('document organization', { agentId: 'reader' }), [], 'the result must come from the semantic path')
      const pending = method === 'recall' ? memory.recall('document organization', 'reader') : memory.find('document organization', 'reader')
      await started.promise
      if (mutation === 'forget') memory.forget(fact.id)
      if (mutation === 'correct-away') memory.update(fact.id, { content: 'Keeps canvas shoes' })
      if (mutation === 'audience') db.update('memories', fact.id, { audience: '["another-reader"]' })
      if (mutation === 'expire') memory.expire(fact.id)
      if (mutation === 'reader-access') db.update('agents', 'reader', { memory_access: 'own' })
      if (mutation === 'financial-access') db.update('memories', fact.id, { bank: 1 })
      release.resolve()
      const rows = await pending
      assert.ok(!rows.some(m => m.id === fact.id), 'the withdrawn semantic candidate must not be returned')
      assert.ok(rows.some(m => m.id === alternative.id), 'a live permitted alternative remains')
    })
  }
}

test('review: independent database handles cannot count the same source twice', t => {
  const f = fixture(t)
  const input = { content: 'Prefers violet folders', sourceMessageId: 'msg_fixture_shared', origin: 'inferred' as const }
  const secondDb = new Db(f.directory)
  t.after(() => secondDb.close())
  const secondMemory = new MemoryService(secondDb)
  const original = f.memory.remember(input)
  for (let i = 0; i < 6; i++) {
    const a = f.memory.remember(input)
    const b = secondMemory.remember(input)
    assert.equal(a.id, original.id)
    assert.equal(b.id, original.id)
    assert.equal(a.evidenceCount, 1)
    assert.equal(b.confidence, original.confidence)
  }
  assert.equal(secondMemory.remember({ ...input, sourceMessageId: 'msg_fixture_next', origin: 'stated' }).evidenceCount, 2)
  assert.equal(f.memory.get(original.id).evidenceCount, 2)
})
