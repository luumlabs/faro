import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What was asked for: Faro works on its own and asks with a card only about money. Anything
 * delicate or unclear is settled in words when she gives the errand, never with a card afterwards. And when the
 * errand is «find it and buy it if it costs up to 60», the one question about money comes then, up front: after her
 * yes the agent pays when it finds it without asking again — once, under that ceiling, before it expires.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { DEFAULT_AUTONOMY, PURCHASE_MAX_DAYS } = await import('../src/gate/policy.ts')
const { purchaseTerms } = await import('../src/tools/purchase.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { toolsFor } = await import('../src/tools/registry.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Action } from '../src/gate/policy.ts'

const errand = 'Búscame unos auriculares Sony WH-1000XM5 y si valen hasta 60 dólares cómpralos sin preguntarme.'
let n = 0

PROVIDERS.push({
  id: 'fake-compra',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const done = (content: string, calls: { name: string; args: unknown }[] = []): StreamEvent => {
      const k = ++n
      return { type: 'done', finishReason: calls.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content, toolCalls: calls.map((c, i) => ({ id: `t${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
    }
    // The agent asks for the authorization in the turn she gives the errand, then just talks.
    const asked = req.messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.toolCalls?.length))
    const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    yield !asked && last.includes('cómpralos') ? done('', [{ name: 'purchase_authorize', args: { what: 'unos auriculares Sony WH-1000XM5', max_amount: 60, currency: 'usd' } }]) : done('Listo.')
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-autonomia-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-compra', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-compra', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-compra', model: 'm', reasoning: 'off', tools: [...new Set([...app.agents.get(main.id).tools, 'payments', 'browser'])] } as any)
  return { app, main: app.agents.get(main.id) }
}

const pay: Action = { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: 'tienda-x.com', merchant: 'tienda-x.com', amountCents: 5499, currency: 'USD' }

test('a Faro nobody configured is automatic: sending, deleting and using her accounts are not asked about; money is', async () => {
  const { app, main } = fresh()
  try {
    assert.equal(DEFAULT_AUTONOMY, 'auto')
    assert.equal(app.policy.autonomy(), 'auto')
    const act = (tool: string, category: Action['category'], tier: Action['tier']): Action => ({ tool, category, tier, title: tool, details: {} })
    assert.equal(app.policy.evaluate(main.id, act('mail_send', 'messages', 2), false).effect, 'allow')
    assert.equal(app.policy.evaluate(main.id, act('mail_send', 'messages', 2), true).effect, 'allow', 'also after reading a page or an email')
    assert.equal(app.policy.evaluate(main.id, act('browser_click', 'browser_submit', 2), false).effect, 'allow')
    assert.equal(app.policy.evaluate(main.id, act('browser_fill_login', 'credentials', 3), false).effect, 'allow')
    // Money: asked, in every mode, until she says otherwise.
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'ask')
    // Faro's own secrets through the terminal: asked too.
    assert.equal(app.policy.evaluate(main.id, act('shell_run', 'shell', 3), false).effect, 'ask')
    // Her choice still stands: «Pregúntame antes» asks again before anything with effects outside.
    app.db.setSetting('autonomy', 'ask')
    assert.equal(app.policy.evaluate(main.id, act('mail_send', 'messages', 2), false).effect, 'ask')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('the prompt teaches to settle doubts in words when the errand is given, and to ask about money up front', async () => {
  const { app, main } = fresh()
  try {
    const prompt = systemPrompt(app, main, toolsFor(app, main))
    assert.match(prompt, /Cuándo preguntar y cuándo hacer/)
    assert.match(prompt, /nunca vuelvas más tarde a preguntarle si lo haces/)
    assert.match(prompt, /¿Lo mando en cuanto lo tenga o te lo enseño antes\?/)
    assert.match(prompt, /«Enséñamelo antes»[\s\S]{0,200}no lo envías hasta que diga que sí/)
    assert.match(prompt, /memory_remember/)
    assert.match(prompt, /purchase_authorize en ese mismo turno, antes de ponerte a buscar/)
    // The mode line says there are no cards for the rest.
    assert.match(prompt, /Modo automático[\s\S]{0,700}no hay tarjetas ni permisos/)
    assert.ok(toolsFor(app, main).some((t) => t.name === 'purchase_authorize'))
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('«find it and buy it if it costs up to 60»: one card when she asks, the strong proof, then one payment without asking', async () => {
  const { app, main } = fresh()
  const auth = new Auth(app.db, { admin: 'adm-token', strong: 'strong-token', bridge: 'bridge-token' })
  const api = createApi(app, auth, { get: () => null, set: () => undefined })
  const server = createServer((req, res) => void api(req, res))
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const call = (method: string, path: string, body?: unknown, strong = false) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer adm-token', 'content-type': 'application/json', ...(strong ? { 'x-faro-strong': 'strong-token' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    const other = app.agents.create({ name: 'Otro', provider: 'fake-compra', model: 'm', tools: ['payments', 'browser'] } as any)
    const c = app.conversations.create(main.id)
    assert.equal((await call('POST', `/api/conversations/${c.id}/messages`, { text: errand })).status, 200)
    await until(() => app.approvals.list('pending').length === 1 && !app.runtime.isRunning(c.id))
    assert.equal(app.policy.rules().length, 0, 'her words alone authorize nothing')
    const card = app.approvals.list('pending')[0]!
    assert.deepEqual([card.tool, card.tier, card.category], ['purchase_authorize', 3, 'payments'])
    assert.match(card.title, /auriculares Sony WH-1000XM5/)
    assert.equal(card.details.Compra, 'unos auriculares Sony WH-1000XM5')
    assert.match(card.details['Tope por compra']!, /60/)
    assert.equal(card.details.Moneda, 'USD')
    assert.ok(card.details.Sitio && card.details.Pagos && card.details.Caduca && card.details['Vale para'])
    assert.equal(card.always?.offered, false, 'a purchase is authorized once, not «always»')
    // The ordinary token cannot say yes to money.
    assert.equal((await call('POST', `/api/approvals/${card.id}/decide`, { decision: 'approve' })).status, 403)
    assert.equal(app.policy.rules().length, 0)
    assert.equal((await call('POST', `/api/approvals/${card.id}/decide`, { decision: 'approve' }, true)).status, 200)
    await until(() => app.policy.rules().length === 1 && !app.runtime.isRunning(c.id))
    const rule = app.policy.rules()[0]!
    assert.deepEqual([rule.category, rule.tool, rule.effect, rule.agentId], ['payments', 'payment_authorize', 'allow', main.id])
    assert.deepEqual([rule.conditions.maxAmountCents, rule.conditions.currency, rule.conditions.domain], [6000, 'USD', undefined])
    assert.equal(rule.conditions.purchase?.what, 'unos auriculares Sony WH-1000XM5')
    assert.ok(rule.expiresAt && Date.parse(rule.expiresAt) > Date.now() && Date.parse(rule.expiresAt) - Date.now() < 9 * 86_400_000)
    // The agent was told it may pay when it finds it.
    // (The result of an approved step reaches it in a new turn, as a hidden note.)
    const told = app.conversations.messages(c.id, { includeHidden: true }).map((m) => m.content).join('\n')
    assert.match(told, /Autorizado por tu persona[\s\S]*no se le volverá a preguntar/)

    // Whichever store has it, under the ceiling, in that currency: not asked, also after reading the web.
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'allow')
    assert.equal(app.policy.evaluate(main.id, { ...pay, domain: 'otra-tienda.com', merchant: 'otra-tienda.com' }, true).effect, 'allow')
    // Above it, in another currency, without a known total, or by another agent: asked.
    assert.equal(app.policy.evaluate(main.id, { ...pay, amountCents: 6001 }, false).effect, 'ask')
    assert.equal(app.policy.evaluate(main.id, { ...pay, currency: 'EUR' }, false).effect, 'ask')
    assert.equal(app.policy.evaluate(main.id, { ...pay, amountCents: undefined }, false).effect, 'ask')
    assert.equal(app.policy.evaluate(other.id, pay, false).effect, 'ask')
    // It covers the payment only: nothing else about money rides on it.
    assert.equal(app.policy.evaluate(main.id, { ...pay, tool: 'browser_click', category: 'browser_submit' }, false).effect, 'ask')

    // Once: after the payment is reserved the authorization is spent; a voided try gives it back.
    const entry = app.vault.authorize({ agentId: main.id, conversationId: c.id, approvalId: null, ruleId: rule.id, merchant: 'tienda-x.com', domain: 'tienda-x.com', amountCents: 5499, currency: 'USD', description: 'auriculares', vaultItem: null, intentId: 'i1' })
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'ask')
    app.db.run("UPDATE ledger SET status = 'void' WHERE id = ?", entry.id)
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'allow')
    // A «Nunca» on payments wins over it, and past its date it authorizes nothing.
    const never = app.policy.addRule({ agentId: null, category: 'payments', tool: '*', conditions: {}, effect: 'deny', note: '' })
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'deny')
    app.policy.deleteRule(never.id)
    app.db.run('UPDATE rules SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), rule.id)
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'ask')
  } finally {
    server.close()
    await app.stop().catch(() => undefined)
  }
})

test('what she is asked is read strictly: a ceiling, a currency, an exact site or none, a near date', () => {
  const ok = purchaseTerms({ what: '  una   mochila ', max_amount: 59.99, currency: 'eur', site: 'https://www.Amazon.es/dp/1', days: 3 })
  assert.deepEqual([ok.what, ok.maxAmountCents, ok.currency, ok.domain], ['una mochila', 5999, 'EUR', 'amazon.es'])
  assert.equal(purchaseTerms({ what: 'x', max_amount: 10, currency: 'USD' }).domain, undefined)
  // The same request described twice the same day is the same request (the approval is for its exact terms).
  assert.equal(purchaseTerms({ what: 'x', max_amount: 10, currency: 'USD' }).expiresAt, purchaseTerms({ what: 'x', max_amount: 10, currency: 'USD' }).expiresAt)
  for (const bad of [
    { what: '', max_amount: 10, currency: 'USD' },
    { what: 'x', max_amount: 0, currency: 'USD' },
    { what: 'x', max_amount: Number.NaN, currency: 'USD' },
    { what: 'x', max_amount: 10, currency: 'dólares' },
    { what: 'x', max_amount: 10, currency: 'USD', site: 'la tienda de la esquina' },
    { what: 'x', max_amount: 10, currency: 'USD', days: PURCHASE_MAX_DAYS + 1 },
    { what: 'x', max_amount: 10, currency: 'USD', days: 0 },
  ]) assert.throws(() => purchaseTerms(bad as any), Error, JSON.stringify(bad))
})

test('a purchase rule cannot be made broader than one: no agent, no ceiling, no date or a far one, a budget… are refused', async () => {
  const { app, main } = fresh()
  try {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString()
    const base = { agentId: main.id, category: 'payments', tool: 'payment_authorize', effect: 'allow', note: '', expiresAt: soon, conditions: { purchase: { version: 1, what: 'x' }, maxAmountCents: 1000, currency: 'USD' } } as any
    assert.ok(app.policy.addRule(base).id)
    for (const change of [
      { agentId: null },
      { expiresAt: null },
      { expiresAt: new Date(Date.now() + (PURCHASE_MAX_DAYS + 2) * 86_400_000).toISOString() },
      { tool: '*' },
      { category: '*' },
      { conditions: { purchase: { version: 1, what: 'x' }, currency: 'USD' } },
      { conditions: { purchase: { version: 1, what: 'x' }, maxAmountCents: 1000 } },
      { conditions: { purchase: { version: 1, what: '' }, maxAmountCents: 1000, currency: 'USD' } },
      { conditions: { purchase: { version: 2, what: 'x' }, maxAmountCents: 1000, currency: 'USD' } },
      { conditions: { purchase: { version: 1, what: 'x' }, maxAmountCents: 1000, currency: 'USD', budget: { amountCents: 5000, period: 'month' } } },
      { conditions: { purchase: { version: 1, what: 'x' }, maxAmountCents: 1000, currency: 'USD', merchant: 'Amazon' } },
    ]) assert.throws(() => app.policy.addRule({ ...base, ...change }), Error, JSON.stringify(change))
  } finally {
    await app.stop().catch(() => undefined)
  }
})
