import { test, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A full disk and a damaged page (fourth audit, front «copias-y-base»): a refused write never freezes the server's
 * thread (C089), and what the copies do when the running faro.db is damaged stays small (C144) and keeps the payments
 * read back from a damaged file (C112). Every database lives in a temp folder; nothing here touches the person's data.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')
const { isTransientWrite } = await import('../src/services/backups.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-disco-'))
  dirs.push(d)
  return d
}

// ── C089: a write the disk refuses does not sleep on the server's thread ─────────────────────────────────────────

test('a write refused by a full disk never blocks the thread: it is retried once right away and then fails to its caller', () => {
  const db = new Db(tmp())
  let heard = 0
  db.onWriteFailure = () => heard++
  const pages = Number(db.get('PRAGMA page_count')!.page_count)
  db.raw.exec(`PRAGMA max_page_count = ${pages}`)
  const waits = mock.method(Atomics, 'wait')
  try {
    assert.throws(() => {
      for (let i = 0; i < 500; i++) db.run('INSERT INTO settings (key, value) VALUES (?, ?)', `k${i}`, 'x'.repeat(3000))
    }, (e: any) => isTransientWrite(e))
    assert.equal(waits.mock.callCount(), 0, 'no Atomics.wait on the main thread')
  } finally {
    waits.mock.restore()
  }
  assert.ok(heard >= 1, 'the failure is still reported')
  db.raw.exec('PRAGMA max_page_count = 1073741823')
  db.run('INSERT INTO settings (key, value) VALUES (?, ?)', 'despues', '1')
  assert.equal(db.setting('despues', 0), 1)
  db.close()
})

// ── C112: a recovery cut between its two renames still reads the payments back ───────────────────────────────────

test('faro.db missing after a recovery was cut: the payments made after the copy are read back from the damaged file already set aside', async () => {
  const { App } = await import('../src/app.ts')
  const { mkdirSync, renameSync, rmSync: rm } = await import('node:fs')
  const dir = tmp()
  const first = new App({ dataDir: dir, realMac: false })
  assert.ok(await first.backups.backup())
  // After the copy: a payment that went out.
  const input = { agentId: 'agt_pago', conversationId: 'c_pay', approvalId: null, ruleId: null, merchant: 'Tienda', domain: 'tienda.example', amountCents: 9000, currency: 'EUR', description: 'cena', vaultItem: null, intentId: 'orden-1' }
  const entry = first.vault.authorize(input)
  first.db.run("UPDATE ledger SET status = 'submitted', rule_id = 'rule_pay' WHERE id = ?", entry.id)
  first.backups.stop()
  first.db.close()
  // The cut: the damaged file is already in its folder, and the copy has not taken faro.db's place.
  const aside = join(dir, 'backups', 'dañada-2026-01-01T00-00-00-000Z')
  mkdirSync(aside, { recursive: true })
  renameSync(join(dir, 'faro.db'), join(aside, 'faro.db'))
  for (const s of ['-wal', '-shm']) rm(join(dir, `faro.db${s}`), { force: true })

  const app = new App({ dataDir: dir, realMac: false })
  try {
    assert.equal(app.db.recovered?.reason, 'faltaba el archivo de datos')
    assert.ok(app.db.recovered?.restoredFrom, 'restored from the copy')
    assert.equal(app.db.recovered?.rescued?.payments, 1, 'the payment was read back from the earlier folder')
    assert.equal(app.policy.spentCents('rule_pay', 'day'), 9000)
    assert.throws(() => app.vault.authorize(input), /Ya se envió un intento de pago/, 'the same order is not paid twice')
  } finally {
    app.backups.stop()
    app.db.close()
  }
})
