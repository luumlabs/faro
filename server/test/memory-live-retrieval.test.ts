import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'

const content = 'Project Lattice uses violet folders'

for (const method of ['recall', 'find'] as const) {
  for (const mutation of ['forget', 'correct', 'audience', 'expire'] as const) {
    test(`${method}: reads current facts and scope after the embedder returns (${mutation})`, async (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'faro-memory-live-'))
      const db = new Db(directory)
      t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const memory = new MemoryService(db, async () => ({
        model: 'fixture/vector',
        async embed() { started.resolve(); await release.promise; return [new Float32Array([1, 0])] },
      }))
      const fact = memory.remember({ content, kind: 'fact', origin: 'stated' })
      const other = memory.remember({ content: 'Project Lattice uses violet labels', kind: 'fact', origin: 'stated' })
      const pending = method === 'recall' ? memory.recall('Lattice violet', 'reader') : memory.find('Lattice violet', 'reader')
      await started.promise
      if (mutation === 'forget') memory.forget(fact.id)
      if (mutation === 'correct') memory.update(fact.id, { content: 'Project Lattice uses violet envelopes' })
      if (mutation === 'audience') db.run('UPDATE memories SET audience = ? WHERE id = ?', JSON.stringify(['another-reader']), fact.id)
      if (mutation === 'expire') memory.expire(fact.id)
      release.resolve()
      const found = await pending
      assert.ok(!found.some(m => m.id === fact.id && m.content === content), 'never deliver the old copy captured before the await')
      if (mutation === 'correct') assert.equal(found.find(m => m.id === fact.id)?.content, 'Project Lattice uses violet envelopes')
      else assert.ok(!found.some(m => m.id === fact.id), 'deleted, expired and newly restricted rows are excluded')
      assert.ok(found.some(m => m.id === other.id), 'a valid alternative remains available')
    })
  }
}

test('recall: cancellation while embedding does not return the earlier lexical candidates', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-cancel-'))
  const db = new Db(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const memory = new MemoryService(db, async () => ({ model: 'fixture/vector', async embed() { started.resolve(); await release.promise; return [] } }))
  memory.remember({ content })
  const controller = new AbortController()
  const pending = memory.recall('Lattice violet', 'reader', { signal: controller.signal })
  await started.promise
  controller.abort()
  release.resolve()
  assert.deepEqual(await pending, [])
})
