import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { setLanguage } from '../src/i18n/index.ts'

/*
 * Fourth audit, Cofre leftovers: a card or a Pass login whose row could not be written leaves no secret behind (C088),
 * a login used from an incognito chat does not record which site or account (C124), and the card authorization is
 * only valid for its own site, conversation and agent, for the 20 minutes it lasts (C031).
 */

setLanguage('es')

function vault() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-cofre-restos-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  for (const a of ['agt_1', 'agt_2']) {
    db.insert('agents', { id: a, name: a, glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  }
  const store = new Map<string, string>()
  const secrets: any = {
    set: async (k: string, v: string) => void store.set(k, v),
    get: async (k: string) => store.get(k) ?? null,
    delete: async (k: string) => void store.delete(k),
  }
  return { v: new Vault(db, secrets), store, db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const CARD = { number: '4242424242424242', expMonth: '12', expYear: '2031', cvc: '123', name: 'Ana Pérez' }

test('a card whose row cannot be written leaves nothing in the secret store (C088)', async () => {
  const { v, db, store, cleanup } = vault()
  try {
    // The row fails to write (full disk, I/O error): a trigger makes the insert throw the same way.
    db.run("CREATE TRIGGER no_cards BEFORE INSERT ON vault_items BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    await assert.rejects(v.addCard(CARD), /disk full/)
    assert.deepEqual([...store.keys()], [], 'the number and the CVC were not left under an id nobody knows')
    await assert.rejects(v.addPassLogin({ domain: 'bank.example', username: 'ana', shareId: 'abcDEF123_-xyz', itemId: 'ghiJKL456_-xyz' }), /disk full/)
    assert.deepEqual([...store.keys()], [], 'nor the reference to the Pass login')
    db.run('DROP TRIGGER no_cards')
    const card = await v.addCard(CARD)
    assert.deepEqual([...store.keys()], [`vault:${card.id}`], 'a card that is saved keeps its secret')
  } finally {
    cleanup()
  }
})

test('a login used from an incognito chat does not record which site or account (C124)', async () => {
  const { v, db, cleanup } = vault()
  try {
    const item = await v.addLogin({ domain: 'clinica.example', username: 'ana@example.com', password: 'secreto', agents: ['agt_1'] })
    await v.secret(item.id, 'Iniciar sesión en clinica.example con ana@example.com', 'agt_1', { incognito: true })
    await v.secret(item.id, 'Iniciar sesión en clinica.example con ana@example.com', 'agt_1')
    const rows = db.all<{ reason: string | null; result: string; agent_id: string | null }>('SELECT reason, result, agent_id FROM vault_use ORDER BY rowid')
    assert.equal(rows.length, 2, 'the read is audited both times')
    assert.deepEqual({ ...rows[0] }, { reason: null, result: 'ok', agent_id: null }, 'incognito: item, result and time stay; the agent and title do not')
    assert.match(rows[1]!.reason ?? '', /clinica\.example/, 'a normal chat keeps what she approved')
  } finally {
    cleanup()
  }
})

test('a card authorization is only good on its own site, in its conversation, for its agent and for its 20 minutes (C031)', async () => {
  const { v, db, cleanup } = vault()
  try {
    const entry = v.authorize({ agentId: 'agt_1', conversationId: 'cnv_a', approvalId: null, ruleId: null, merchant: 'Tienda', domain: 'tienda.example', amountCents: 1500, currency: 'eur', description: 'Zapatos', vaultItem: null })
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'tienda.example')?.id, entry.id)
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'www.tienda.example')?.id, entry.id, 'the same site written another way')
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'otra.example'), undefined, 'another site')
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'evil.tienda.example'), undefined, 'a subdomain is another site')
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', undefined), undefined, 'a page with no site')
    assert.equal(v.activeAuthorization('agt_1', 'cnv_b', 'tienda.example'), undefined, 'another conversation')
    assert.equal(v.activeAuthorization('agt_2', 'cnv_a', 'tienda.example'), undefined, 'another agent')
    v.mark(entry.id, 'filled')
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'tienda.example')?.id, entry.id, 'filled still holds for the pay button')
    for (const status of ['void', 'submitted'] as const) {
      v.mark(entry.id, status)
      assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'tienda.example'), undefined, status)
    }
    v.mark(entry.id, 'authorized')
    db.run('UPDATE ledger SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), entry.id)
    assert.equal(v.activeAuthorization('agt_1', 'cnv_a', 'tienda.example'), undefined, 'after its 20 minutes')
  } finally {
    cleanup()
  }
})

test('card fill uses the real ledger guard before any secret or browser fill (C031)', async () => {
  const { browserTools } = await import('../src/tools/browser.ts')
  const fill = browserTools.find(t => t.name === 'browser_fill_card') as import('../src/tools/types.ts').Tool<{ authorization: string; number_ref: string }>
  const { v, db, cleanup } = vault()
  try {
    const card = await v.addCard({ ...CARD, agents: ['agt_1'] })
    for (const failure of ['none', 'domain', 'conversation', 'agent', 'expired', 'void', 'submitted']) {
      const entry = v.authorize({ agentId: 'agt_1', conversationId: 'cnv_a', approvalId: null, ruleId: null, merchant: 'Tienda', domain: 'tienda.example', amountCents: 1500, currency: 'eur', description: 'Zapatos', vaultItem: card.id })
      if (failure === 'expired') db.run('UPDATE ledger SET expires_at = ? WHERE id = ?', '2000-01-01T00:00:00.000Z', entry.id)
      if (failure === 'void' || failure === 'submitted') v.mark(entry.id, failure)
      const calls: string[] = []
      const ctx: any = { app: { vault: v, bridge: { call: async (method: string) => { calls.push(method); return method === 'location' ? { url: `https://${failure === 'domain' ? 'other.example' : 'tienda.example'}/pay` } : { sensitive: true } } } }, agent: { id: failure === 'agent' ? 'agt_2' : 'agt_1' }, conversationId: failure === 'conversation' ? 'cnv_b' : 'cnv_a', signal: new AbortController().signal }
      const promise = fill.run({ authorization: entry.id, number_ref: 'e1' }, ctx)
      if (failure === 'none') { await promise; assert.ok(calls.includes('fill')) }
      else { await assert.rejects(promise, /autorización no es válida/); assert.deepEqual(calls, ['location']) }
      v.mark(entry.id, 'void')
    }
  } finally { cleanup() }
})
