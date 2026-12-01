import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'
import { organizedProfile } from '../src/memory/organization.ts'
import { memoryText } from '../src/memory/view.ts'

const originalAt = '2026-01-01T00:00:00.000Z'
const createdAt = '2026-01-01T00:00:01.000Z'
const laterAt = '2026-01-02T00:00:00.000Z'
const input = { content: 'Prefers violet folders', kind: 'preference', source: 'reflection:cnv_fixture', evidence: 'I prefer violet folders', origin: 'stated' as const }

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-independent-revalidation-'))
  const db = new Db(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  db.insert('agents', { id: 'agt_fixture', name: 'Fixture', glyph: 'F', color: 'blue', provider: 'local', model: 'fixture', created_at: originalAt, updated_at: originalAt })
  for (const id of ['cnv_fixture', 'cnv_other']) db.insert('conversations', { id, agent_id: 'agt_fixture', created_at: originalAt, updated_at: originalAt })
  const memory = new MemoryService(db)
  const original = memory.remember(input)
  db.update('memories', original.id, { created_at: createdAt, updated_at: createdAt })
  const message = (patch: Record<string, unknown> = {}) => db.insert('messages', { id: 'msg_fixture_original', conversation_id: 'cnv_fixture', role: 'user', source: 'mac', content: input.evidence, created_at: originalAt, ...patch } as any)
  return { db, memory, original, message }
}

for (const history of ['hidden', 'assistant', 'automation', 'approval', 'other-conversation', 'future', 'ambiguous', 'missing'] as const) {
  test(`revalidation: legacy provenance refuses unsupported source history (${history})`, t => {
    const { db, memory, original, message } = fixture(t)
    if (history === 'hidden') message({ hidden: 1 })
    if (history === 'assistant') message({ role: 'assistant' })
    if (history === 'automation') message({ source: 'automation' })
    if (history === 'approval') message({ source: 'approval' })
    if (history === 'other-conversation') message({ conversation_id: 'cnv_other' })
    if (history === 'future') message({ created_at: laterAt })
    if (history === 'ambiguous') { message(); message({ id: 'msg_fixture_another' }) }
    const replay = memory.confirm(original.id, input)
    assert.equal(db.get('SELECT source_message_id FROM memories WHERE id = ?', original.id)?.source_message_id, null)
    assert.equal(replay.evidenceCount, original.evidenceCount, 'same fallback quote is still one receipt')
    assert.equal(replay.confidence, original.confidence)
    message({ id: 'msg_fixture_new_human', created_at: '2026-01-03T00:00:00.000Z' })
    const fresh = memory.confirm(original.id, { ...input, sourceMessageId: 'msg_fixture_new_human', saidAt: '2026-01-03T00:00:00.000Z' })
    assert.equal(fresh.evidenceCount, original.evidenceCount + 1, 'a new identified human assertion remains valid')
    assert.ok(fresh.confidence > original.confidence)
  })
}

test('revalidation: canonicalization and alias removal roll back if canonical receipt cannot be inserted', t => {
  const { db, memory, original, message } = fixture(t)
  message()
  const beforeRow = db.get('SELECT * FROM memories WHERE id = ?', original.id)
  const beforeReceipts = db.all('SELECT * FROM memory_evidence')
  db.raw.exec("CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON memory_evidence BEGIN SELECT RAISE(ABORT, 'fixture canonical receipt failure'); END")
  assert.throws(() => memory.confirm(original.id, { ...input, sourceMessageId: 'msg_fixture_original' }), /fixture canonical receipt failure/)
  assert.deepEqual(db.get('SELECT * FROM memories WHERE id = ?', original.id), beforeRow)
  assert.deepEqual(db.all('SELECT * FROM memory_evidence'), beforeReceipts)
  db.raw.exec('DROP TRIGGER fixture_receipt_failure')
  assert.equal(memory.confirm(original.id, { ...input, sourceMessageId: 'msg_fixture_original' }).evidenceCount, original.evidenceCount)
  assert.equal(db.get('SELECT source_message_id FROM memories WHERE id = ?', original.id)?.source_message_id, 'msg_fixture_original')
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 1)
})

test('revalidation: a later timestamp-only human assertion stays distinct after canonicalizing the original', t => {
  const { db, memory, original, message } = fixture(t)
  message()
  memory.confirm(original.id, { ...input, sourceMessageId: 'msg_fixture_original' })
  message({ id: 'msg_fixture_later', created_at: laterAt })
  const extra = { ...input, saidAt: laterAt }
  assert.equal(memory.confirm(original.id, extra).evidenceCount, 2)
  assert.equal(memory.confirm(original.id, extra).evidenceCount, 2)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_evidence')?.n, 2)
})

for (const method of ['update', 'expire'] as const) {
  test(`revalidation: ${method} isolates a subject projection while preserving a personal collision and human section`, t => {
    const { db, memory } = fixture(t)
    const personal = memory.remember({ content: 'Uses violet folders', origin: 'stated' })
    const project = memory.remember({ content: personal.content, origin: 'stated', subject: { name: 'Lattice', kind: 'thing' } })
    memory.setProfile(organizedProfile(memory.list({ owner: null, limit: null }), memory.entities(), memoryText, 'en') + '\n\n## Human note\n- Lattice: Uses violet folders')
    db.setSetting('memory.profileLocked', ['Human note'])
    if (method === 'update') memory.update(project.id, { content: 'Uses orange folders' })
    else memory.expire(project.id)
    const [generated, human] = memory.profile().content.split('## Human note')
    assert.match(generated!, /^- Uses violet folders$/m)
    assert.doesNotMatch(generated!, /Lattice: Uses violet folders/)
    if (method === 'update') assert.match(generated!, /Lattice: Uses orange folders/)
    assert.equal(human?.trim(), '- Lattice: Uses violet folders', 'human-authored section keeps its exact words')
  })
}
