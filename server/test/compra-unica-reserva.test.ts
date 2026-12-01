import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «Una sola compra» (purchase_authorize) and her trust budgets count a payment reservation for as long as a press may
 * have used it. A reservation stays 'authorized' when the press that paid was not recognized as the pay step (a saved
 * card on the site and a button the model called «navegar», or her own press while she held the window), so its 20
 * minutes running out says nothing about the money: it keeps counting. Only a voided one stops (replaced by the
 * conversation's next authorization, or its rule deleted), and is never counted twice. Invented shop only.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-compra-unica-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir }) as any
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'p', model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(agent.id)
  return { app, agent, c }
}

const past = () => new Date(Date.now() - 60_000).toISOString()
/** Her trust in a site (payment_trust): up to 50 € a payment, three payments a month. */
const TRUST = { domain: 'tienda.example', currency: 'EUR', maxAmountCents: 5000, paymentTrust: { version: 1, source: 'settings', instruction: 'Recargas en tienda.example' }, maxPayments: { count: 3, period: 'month' } }

test('a single purchase stays spent once its reservation runs out unmarked, and a second one is refused', () => {
  const { app, agent, c } = setup()
  const rule = app.policy.addRule({
    agentId: agent.id, category: 'payments', tool: 'payment_authorize', effect: 'allow',
    conditions: { purchase: { version: 1, what: 'Esterilla inventada', conversationId: c.id, approvalId: 'apr_unica' }, maxAmountCents: 6000, currency: 'EUR', domain: 'tienda.example' },
    expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), note: 'una compra',
  })
  const input = { agentId: agent.id, conversationId: c.id, approvalId: null, ruleId: rule.id, merchant: 'tienda.example', domain: 'tienda.example', amountCents: 3490, currency: 'EUR', description: 'Esterilla', vaultItem: null }
  const first = app.vault.authorize(input)
  assert.equal(first.status, 'authorized')
  // The press that paid went through without being recognized as the pay step; 21 minutes later:
  app.db.run('UPDATE ledger SET expires_at = ? WHERE id = ?', past(), first.id)
  assert.equal(app.policy.purchaseSpent(rule.id), true)
  assert.notEqual(app.policy.evaluate(agent.id, { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: 'tienda.example', merchant: 'tienda.example', amountCents: 3490, currency: 'EUR' }, true).effect, 'allow')
  assert.throws(() => app.vault.authorize({ ...input, description: 'Esterilla (otra vez)' }))
  assert.equal(app.vault.ledger().filter((l: any) => l.status !== 'void').length, 1)
  app.db.close()
})

test('a trust rule counts a reservation that ran out in its monthly payments and amount', () => {
  const { app, agent, c } = setup()
  const rule = app.policy.addRule({
    agentId: agent.id, category: 'payments', tool: 'payment_authorize', effect: 'allow',
    conditions: TRUST,
    note: 'tienda de confianza',
  })
  const r = app.vault.authorize({ agentId: agent.id, conversationId: c.id, approvalId: null, ruleId: rule.id, merchant: 'tienda.example', domain: 'tienda.example', amountCents: 2000, currency: 'EUR', description: 'Recarga', vaultItem: null })
  app.db.run('UPDATE ledger SET expires_at = ? WHERE id = ?', past(), r.id)
  assert.equal(app.policy.paymentCount(rule.id, 'month'), 1)
  assert.equal(app.policy.spentCents(rule.id, 'month'), 2000)
  app.db.close()
})

test('a reservation replaced while it is live, or whose rule she deleted, stops counting', () => {
  const { app, agent, c } = setup()
  const rule = app.policy.addRule({
    agentId: agent.id, category: 'payments', tool: 'payment_authorize', effect: 'allow',
    conditions: TRUST,
    note: 'tienda de confianza',
  })
  const input = { agentId: agent.id, conversationId: c.id, approvalId: null, ruleId: rule.id, merchant: 'tienda.example', domain: 'tienda.example', amountCents: 2000, currency: 'EUR', description: 'Recarga', vaultItem: null }
  const first = app.vault.authorize(input)
  const second = app.vault.authorize({ ...input, amountCents: 2500, description: 'Recarga con envío' })
  assert.equal(app.vault.entry(first.id).status, 'void')
  assert.equal(app.policy.paymentCount(rule.id, 'month'), 1)
  assert.equal(app.policy.spentCents(rule.id, 'month'), 2500)
  app.policy.deleteRule(rule.id)
  assert.equal(app.vault.entry(second.id).status, 'void')
  app.db.close()
})
