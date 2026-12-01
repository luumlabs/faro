import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vaultHost } from '../../shared/vault-hosts.ts'
import { passRefusal } from '../src/gate/background.ts'
import { Policy, type Action, type RuleConditions } from '../src/gate/policy.ts'
import { Approvals, ruleDeleteMessage, verifyDeviceSignature } from '../src/gate/approvals.ts'
import { Db } from '../src/db.ts'

// Independent vendor/region expectations: do not derive these from the regular expression under test.
const managers = ['pass.proton.me', '1password.com', '1password.eu', '1password.ca', 'bitwarden.com', 'bitwarden.eu',
  'lastpass.com', 'lastpass.eu', 'dashlane.com', 'keepersecurity.com', 'keepersecurity.eu', 'keepersecurity.com.au',
  'keepersecurity.ca', 'keepersecurity.jp', 'keepersecurity.us', 'nordpass.com', 'passwords.google.com', 'roboform.com',
  'enpass.io', 'icloud.com', 'icloud.com.cn', 'vault.zoho.com', 'vault.zoho.eu', 'vault.zoho.in', 'vault.zoho.com.au',
  'vault.zoho.jp', 'vault.zohocloud.ca', 'cloud.passbolt.com', 'passwords.avira.com']

test('C055: every web-vault vendor and region is hidden; host lookalikes and malformed URLs are not vaults', () => {
  for (const host of managers) {
    assert.equal(vaultHost(`https://${host}/vault/entry`), true, host)
    assert.equal(vaultHost(`https://account.${host.toUpperCase()}/vault`), true, `subdomain ${host}`)
    assert.equal(vaultHost(`https://evil${host}/`), false, `prefix ${host}`)
    assert.equal(vaultHost(`https://${host}.attacker.example/`), false, `suffix ${host}`)
    assert.equal(vaultHost(`https://${host}@attacker.example/`), false, `user-info ${host}`)
  }
  for (const value of [undefined, null, '', 'not a URL', 'https://', 'https://1password.com:invalid/', 'https://ordinary.example/']) assert.equal(vaultHost(value), false, String(value))
})

const allow = { effect: 'allow' as const, reason: 'test' }
const action = (extra: Partial<Action> = {}): Action => ({ tool: 'mac_click', category: 'mac', tier: 2, title: 'test', details: {}, ...extra })

test('C074: the background Mac/browser matrix checks declared effects and their existing tier bounds', () => {
  for (const category of ['mac', 'mac_sensitive'] as const) {
    for (const tier of [1, 2, 3] as const) for (const efecto of ['navegar', 'buscar', 'entrar', 'escribir', 'enviar', 'borrar', 'organizar', 'pagar']) {
      const result = passRefusal({ name: 'mac_click', group: 'mac' }, { efecto }, action({ category, tier }), allow)
      assert.equal(result === null, tier <= 2 && ['navegar', 'buscar', 'entrar'].includes(efecto), `${category}/${tier}/${efecto}`)
    }
  }
  for (const tier of [1, 2, 3] as const) {
    assert.equal(passRefusal({ name: 'browser_click', group: 'browser' }, { efecto: 'navegar' }, action({ category: 'browser', tier }), allow) === null, tier === 1)
  }
})

test('C074: cancelling a follow-up requires the same agent, agent creation and a one-off schedule', () => {
  let row: any = { agent_id: 'a', created_by: 'agent', schedule: '{"type":"once"}' }
  const ctx = { agent: { id: 'a' }, app: { db: { get: () => row } } } as any
  const call = (id: unknown = 'task') => passRefusal({ name: 'task_cancel', group: 'tasks' }, { id }, action({ tool: 'task_cancel', category: 'tasks', tier: 1 }), allow, ctx)
  assert.equal(call(), null)
  for (const changed of [null, { ...row, agent_id: 'other' }, { ...row, created_by: 'user' }, { ...row, schedule: '{"type":"daily"}' }, { ...row, schedule: '{"type":"cron"}' }]) {
    row = changed
    assert.notEqual(call(), null, JSON.stringify(changed))
  }
  row = { agent_id: 'a', created_by: 'agent', schedule: '{"type":"once"}' }
  assert.notEqual(call(7), null)
})

test('C074: a saved login needs both its vault item and domain; finance bookkeeping needs its own review', () => {
  for (const vaultItem of [undefined, 'vault:item']) for (const domain of [undefined, 'example.com']) {
    const result = passRefusal({ name: 'browser_fill_login', group: 'browser' }, {}, action({ tool: 'browser_fill_login', category: 'credentials', tier: 3, vaultItem, domain }), allow)
    assert.equal(result === null, !!vaultItem && !!domain)
  }
  for (const tool of ['finance_categorize', 'finance_confirm_categories', 'finance_sync']) for (const category of ['finance', 'apps'] as const) for (const tier of [1, 2] as const) for (const canBookkeep of [true, false]) {
    const ctx = { app: { financeReview: { canBookkeep: () => canBookkeep } } } as any
    const result = passRefusal({ name: tool, group: 'finance' }, {}, action({ tool, category, tier }), allow, ctx)
    assert.equal(result === null, tool !== 'finance_sync' && category === 'finance' && tier === 1 && canBookkeep, `${tool}/${category}/${tier}/${canBookkeep}`)
  }
})

function world() {
  const folder = mkdtempSync(join(tmpdir(), 'faro-rule-coverage-'))
  const db = new Db(folder), policy = new Policy(db), approvals = new Approvals(db, policy)
  return { db, policy, approvals, close: () => { db.close(); rmSync(folder, { recursive: true, force: true }) } }
}
const send: Action = { tool: 'browser_click', category: 'browser_submit', tier: 2, title: 'send', details: {}, domain: 'mail.example.com' }
const strong = { by: 'desktop', strong: true }

test('C075: ask beats an allow with identical reach in either insertion order', () => {
  for (const order of [['ask', 'allow'], ['allow', 'ask']] as const) {
    const w = world()
    try {
      for (const [index, effect] of order.entries()) {
        const rule = w.policy.addRule({ agentId: 'a', category: 'browser_submit', tool: 'browser_click', conditions: { domain: send.domain }, effect, note: '' })
        w.db.run('UPDATE rules SET created_at = ? WHERE id = ?', new Date(1_700_000_000_000 + index * 1000).toISOString(), rule.id)
      }
      assert.equal(w.policy.evaluate('a', send, false).effect, 'ask', order.join(' then '))
    } finally { w.close() }
  }
})

test('C075: payment trust accepts exact hosts and rejects localhost, merchant and app clauses', () => {
  const w = world()
  try {
    const trust = { version: 1 as const, source: 'settings' as const, instruction: 'Trust this store for my payments.' }
    const add = (conditions: Partial<RuleConditions>) => w.policy.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', effect: 'allow', note: '', conditions: { domain: 'shop.example.com', paymentTrust: trust, ...conditions } })
    assert.ok(add({}))
    for (const bad of [{ domain: 'localhost' }, { merchant: 'shop' }, { app: 'Mail' }]) assert.throws(() => add(bad))
  } finally { w.close() }
})

test('C075: Always is unavailable when her rule asks, and agentWide false creates an all-agent rule', async () => {
  const w = world()
  try {
    w.policy.addRule({ agentId: 'a', category: 'browser_submit', tool: 'browser_click', conditions: { domain: send.domain }, effect: 'ask', note: '' })
    const pending = w.approvals.ask({ agentId: 'a', conversationId: null, action: send, tainted: false })
    assert.equal(w.approvals.alwaysScope(pending.approval).offered, false)
    w.approvals.decide(pending.approval.id, 'deny', strong); await pending.decided
  } finally { w.close() }
  const other = world()
  try {
    const pending = other.approvals.ask({ agentId: 'a', conversationId: null, action: send, tainted: false })
    other.approvals.decide(pending.approval.id, 'always', strong, { agentWide: false }); await pending.decided
    const rule = other.policy.rules()[0]!
    assert.equal(rule.agentId, null)
    assert.equal(other.policy.evaluate('another-agent', send, false).effect, 'allow')
  } finally { other.close() }
})

test('C075: a late system settlement never overwrites a decision, and expired ask/deny rules do not widen on deletion', async () => {
  const w = world()
  try {
    for (const decision of ['approve', 'deny'] as const) {
      const pending = w.approvals.ask({ agentId: 'a', conversationId: null, action: send, tainted: false })
      w.approvals.decide(pending.approval.id, decision, strong); await pending.decided
      const before = w.approvals.get(pending.approval.id)
      ;(w.approvals as any).settle(pending.approval.id, 'expired', 'system')
      assert.deepEqual(w.approvals.get(pending.approval.id), before)
    }
    for (const effect of ['ask', 'deny'] as const) {
      const rule = w.policy.addRule({ agentId: null, category: 'browser_submit', tool: '*', conditions: {}, effect, note: '' })
      assert.equal(w.policy.removingWidens(rule), true)
      assert.equal(w.policy.removingWidens({ ...rule, expiresAt: new Date(Date.now() - 60_000).toISOString() }), false)
    }
  } finally { w.close() }
})

test('C075: the rule-delete signature covers the identities even when both sets have the same size', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const message = ruleDeleteMessage('nonce', ['a', 'b'])
  const signature = sign('sha256', Buffer.from(message), privateKey).toString('base64')
  assert.ok(verifyDeviceSignature(spki, message, signature))
  assert.notEqual(message, ruleDeleteMessage('nonce', ['c', 'd']))
  assert.equal(verifyDeviceSignature(spki, ruleDeleteMessage('nonce', ['c', 'd']), signature), false)
})
