import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/*
 * What she removes on purpose does not live on in the copies of faro.db (fourth audit, C019 / C066 / C087): a bank
 * disconnected, a Cofre item, a connector, a routine, a standing instruction withdrawn, and the two kinds of grant
 * between agents. Each removal owes the copies a refresh, and the refresh leaves no copy that still holds the row.
 * Every database lives in a temp folder; nothing here touches the person's data.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { listBackups } = await import('../src/services/backups.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function fixture(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-borrar-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
  })
  const main = app.agents.create({ template: 'main', name: 'Luz', role: 'main', provider: 'ollama', model: 'm' })
  const other = app.agents.create({ template: 'research', name: 'Estudio', provider: 'ollama', model: 'm' })
  /** One copy that holds the data as it is now; the debt is clear, so only the removal under test can owe it. */
  const copy = async () => {
    const made = await app.backups.backup('antes')
    assert.ok(made, 'a copy was made')
    app.db.run('DELETE FROM settings WHERE key = ?', 'backups.refreshOwed')
    assert.equal(app.backups.owes(), false)
  }
  /** What the newest copy holds, read as a database of its own. */
  const newest = <T>(sql: string, ...params: any[]): T[] => {
    const file = listBackups(dir)[0]!.file
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return db.prepare(sql).all(...params) as T[]
    } finally {
      db.close()
    }
  }
  /** The removal was made: the copies are owed a refresh, and after it none holds what was removed. */
  const refreshed = async () => {
    assert.equal(app.backups.owes(), true, 'the removal owes the copies a refresh')
    await app.backups.refresh()
    assert.equal(app.backups.owes(), false)
    assert.equal(listBackups(dir).length, 1, 'the old copies were replaced by one fresh copy')
  }
  return { app, dir, main, other, copy, newest, refreshed }
}

const sealed = (f: ReturnType<typeof fixture>) => {
  const raw = f.newest<{ value: string }>("SELECT value FROM settings WHERE key = 'banking.sealed'")[0]?.value
  return raw === undefined ? undefined : (JSON.parse(raw) as string)
}

test('disconnecting a bank replaces the copies that held its sealed snapshot', async (t) => {
  const f = fixture(t)
  const feed = { errors: [], accounts: [{ id: 'checking', name: 'Cuenta', org: { domain: 'example.bank' }, currency: 'USD', balance: '10.00', 'balance-date': Math.floor(Date.now() / 1000), transactions: [] }] }
  ;(f.app.banking as any).adapters = new BankAdapters(async (url: URL) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) }))
  await f.app.banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/test-token').toString('base64') })
  const before = f.app.db.setting<string>('banking.sealed', '')
  assert.ok(before)
  await f.copy()
  assert.equal(sealed(f), before)
  await f.app.banking.disconnect('simplefin')
  await f.refreshed()
  const after = f.app.db.setting<string>('banking.sealed', '')
  assert.notEqual(after, before)
  assert.equal(sealed(f), after, 'the copy holds the snapshot without that bank')
})

test('removing a Cofre item replaces the copies that held its label and grants', async (t) => {
  const f = fixture(t)
  const item = await f.app.vault.addLogin({ domain: 'tienda.example', username: 'lupe', password: 'x', agents: [f.main.id] })
  await f.copy()
  assert.equal(f.newest("SELECT id FROM vault_items WHERE id = ?", item.id).length, 1)
  await f.app.vault.remove(item.id)
  await f.refreshed()
  assert.equal(f.newest('SELECT id FROM vault_items WHERE id = ?', item.id).length, 0)
  assert.equal(f.newest('SELECT 1 FROM vault_use WHERE item_id = ?', item.id).length, 0)
})

test('removing a connector replaces the copies that held its row', async (t) => {
  const f = fixture(t)
  f.app.db.insert('mcp_servers', { id: 'mcp_x', name: 'Notion', transport: 'http', args: '[]', env_keys: '["TOKEN"]', url: 'https://x.invalid/mcp', enabled: 0, created_at: new Date().toISOString() })
  await f.copy()
  assert.equal(f.newest("SELECT id FROM mcp_servers WHERE id = 'mcp_x'").length, 1)
  await f.app.mcp.remove('mcp_x')
  await f.refreshed()
  assert.equal(f.newest("SELECT id FROM mcp_servers WHERE id = 'mcp_x'").length, 0)
})

test('deleting a routine replaces the copies that still held it enabled', async (t) => {
  const f = fixture(t)
  const task = f.app.tasks.create({ agentId: f.main.id, title: 'Informe diario', instructions: 'Manda el informe', schedule: { type: 'daily', time: '08:00' } })
  await f.copy()
  assert.equal(f.newest('SELECT id FROM tasks WHERE id = ?', task.id).length, 1)
  f.app.tasks.delete(task.id)
  await f.refreshed()
  assert.equal(f.newest('SELECT id FROM tasks WHERE id = ?', task.id).length, 0)
})

test('withdrawing a standing instruction replaces the copies that held it as in force', async (t) => {
  const f = fixture(t)
  const p = f.app.preferences.add({ kind: 'allow', text: 'A mi mamá sin preguntar', quote: 'a mi mamá sin preguntar' } as any)
  await f.copy()
  assert.equal(f.newest<any>('SELECT removed_at FROM standing_instructions WHERE id = ?', p.id)[0].removed_at, null)
  f.app.preferences.remove(p.id)
  await f.refreshed()
  assert.equal(f.newest('SELECT id FROM standing_instructions WHERE id = ?', p.id).length, 0, 'the withdrawn instruction and its words are absent from the copy')
})

test('revoking an opening between two agents replaces the copies that held it', async (t) => {
  const f = fixture(t)
  const grant = f.app.broker.addGrant({ ownerAgentId: f.main.id, peerAgentId: f.other.id, scope: 'memory', mode: 'read', createdBy: 'user' })
  await f.copy()
  assert.equal(f.newest('SELECT id FROM agent_grants WHERE id = ?', grant.id).length, 1)
  f.app.broker.revokeGrant(grant.id)
  await f.refreshed()
  assert.equal(f.newest('SELECT id FROM agent_grants WHERE id = ?', grant.id).length, 0)
})

test('revoking a collaboration grant replaces the copies that held it alive', async (t) => {
  const f = fixture(t)
  // The row alone (the request and the approval it points at are not what is under test).
  f.app.db.raw.exec('PRAGMA foreign_keys = OFF')
  f.app.db.insert('collaboration_grants', { id: 'cg_1', request_id: 'req_x', requester_id: f.main.id, recipient_id: f.other.id, approval_id: 'apr_x', scope_key: 'k', payload: '{}', created_at: new Date().toISOString() })
  f.app.db.raw.exec('PRAGMA foreign_keys = ON')
  await f.copy()
  assert.equal(f.newest<any>("SELECT revoked_at FROM collaboration_grants WHERE id = 'cg_1'")[0].revoked_at, null)
  f.app.collaboration.revoke('cg_1')
  await f.refreshed()
  assert.ok(f.newest<any>("SELECT revoked_at FROM collaboration_grants WHERE id = 'cg_1'")[0].revoked_at, 'the copy holds it revoked')
})


test('disconnecting Proton Pass replaces backup metadata through the existing vault deletion route', async t => {
  const f = fixture(t)
  const { ProtonSetup } = await import('../src/services/proton-setup.ts')
  const { PASS_BRAND } = await import('../src/services/vault.ts')
  const item = await f.app.vault.addLogin({ domain: 'fixture.example', username: 'fixture', password: 'fake', agents: [f.main.id] })
  f.app.db.update('vault_items', item.id, { brand: PASS_BRAND })
  const setup = new ProtonSetup(f.app, { exec: async () => { throw new Error('no executable may run in this fixture') } } as any)
  ;(setup as any).cli = () => undefined
  await f.copy()
  await setup.disconnect()
  await f.refreshed()
  assert.equal(f.newest('SELECT id FROM vault_items WHERE id = ?', item.id).length, 0)
})
