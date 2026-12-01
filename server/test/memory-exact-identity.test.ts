import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'

test('exact memory identity is independent of FTS rank, tokenization and Unicode composition', t => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-identity-'))
  const db = new Db(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const memory = new MemoryService(db)
  const content = 'Project Lattice uses violet folders'
  const kinds = ['fact', 'preference', 'goal', 'routine', 'instruction', 'event']
  const original = kinds.map(kind => memory.remember({ content, kind }))
  assert.equal(memory.remember({ content, kind: 'event' }).id, original.at(-1)!.id)
  assert.equal(memory.list({ limit: null }).length, kinds.length)

  const tokenless = memory.remember({ content: 'OK' })
  assert.equal(memory.remember({ content: 'OK' }).id, tokenless.id)
  const accented = memory.remember({ content: 'Prefiere café'.normalize('NFD') })
  assert.equal(memory.remember({ content: 'Prefiere café' }).id, accented.id)
  assert.notEqual(memory.remember({ content: 'Prefiere cafe' }).id, accented.id, 'accents are part of claim identity')
  assert.notEqual(memory.remember({ content: 'prefiere café' }).id, accented.id, 'case remains significant')
})

test('exact lookup keeps distinct owners, audiences, subjects and validity intervals', t => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-scope-'))
  const db = new Db(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const memory = new MemoryService(db)
  const content = 'Keeps violet folders'
  const rows = [
    memory.remember({ content }),
    memory.remember({ content, agentId: 'owner-a' }),
    memory.remember({ content, audience: ['reader-a'] }),
    memory.remember({ content, audience: ['reader-b'] }),
    memory.remember({ content, subject: { name: 'Lattice', kind: 'thing' } }),
    memory.remember({ content, subject: { name: 'Harbor', kind: 'thing' } }),
    memory.remember({ content, validTo: '2099-01-01T00:00:00Z' }),
  ]
  assert.equal(new Set(rows.map(m => m.id)).size, rows.length)
  assert.equal(memory.remember({ content, audience: ['reader-b'] }).id, rows[3]!.id)
  assert.equal(memory.remember({ content, subject: { name: 'Harbor', kind: 'thing' } }).id, rows[5]!.id)
})
