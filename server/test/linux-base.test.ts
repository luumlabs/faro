import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HeadlessBase } from '../src/headless/base.ts'
import './support/base-storage-cases.ts'

test('two base processes cannot own the same data, including before their sockets listen', t => {
  const root = mkdtempSync(join(tmpdir(), 'faro-base-lock-'))
  const old = process.env.FARO_SERVER_KEY_FILE
  const key = join(root, 'key')
  writeFileSync(key, randomBytes(32), { mode: 0o600 })
  process.env.FARO_SERVER_KEY_FILE = key
  t.after(() => { if (old === undefined) delete process.env.FARO_SERVER_KEY_FILE; else process.env.FARO_SERVER_KEY_FILE = old; rmSync(root, { recursive: true, force: true }) })
  const first = new HeadlessBase(join(root, 'data'))
  try { assert.throws(() => new HeadlessBase(join(root, 'data')), /already owns/) } finally { first.close() }
  const second = new HeadlessBase(join(root, 'data'))
  second.close()
})
