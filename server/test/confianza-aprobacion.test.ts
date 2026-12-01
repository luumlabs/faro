import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Audit of 10 Nov 2026, A1: «confía en esta tienda y paga sin preguntarme» written in the chat used to save an allow
 * rule for payments with nothing but the ordinary token. End to end, through the real runtime, gate and API: her
 * words are read into the exact rule, the rule waits on ONE tier-3 card, only the strong proof (Touch ID's token)
 * approves it, and after that a purchase on that site inside the rule is not asked about again.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { TRUST_SYSTEM } = await import('../src/services/payment-trust.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Action } from '../src/gate/policy.ts'

const order = 'Confía en tienda-x.com y paga allí mis encargos sin volver a preguntarme, hasta 50 USD por compra.'
const interpreted: ChatRequest[] = []
let n = 0

PROVIDERS.push({
  id: 'fake-confianza',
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
    // The interpreter of her order: it sees her message and nothing else.
    if (req.system === TRUST_SYSTEM) {
      interpreted.push(req)
      yield done(JSON.stringify({ decision: 'grant', domain: 'tienda-x.com', quote: order, instruction: order, reply: 'De acuerdo.', wholeSite: true, unlimited: false, currency: 'USD', maxAmountCents: 5000 }))
      return
    }
    // The acting agent: it asks for the trust once, then just talks.
    const asked = req.messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.toolCalls?.length))
    const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    yield !asked && last.includes('tienda-x.com') ? done('', [{ name: 'payment_trust', args: {} }]) : done('Listo.')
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

test('la orden del chat no guarda nada sola: una tarjeta de nivel 3, solo el token fuerte la aprueba, y después no se pregunta cada compra', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-confianza-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-confianza', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-confianza', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-confianza', model: 'm', reasoning: 'off', tools: [...new Set([...app.agents.get(main.id).tools, 'payments', 'browser'])] } as any)
  const auth = new Auth(app.db, { admin: 'adm-token', strong: 'strong-token', bridge: 'bridge-token' })
  const server = createServer((req, res) => void createdApi(req, res))
  const createdApi = createApi(app, auth, { get: () => null, set: () => undefined })
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const call = (method: string, path: string, body?: unknown, strong = false) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer adm-token', 'content-type': 'application/json', ...(strong ? { 'x-faro-strong': 'strong-token' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const pay: Action = { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: 'tienda-x.com', merchant: 'tienda-x.com', amountCents: 2999, currency: 'USD' }
  try {
    const c = app.conversations.create(main.id)
    // What the audit did: the ordinary token and one chat message.
    assert.equal((await call('POST', `/api/conversations/${c.id}/messages`, { text: order })).status, 200)
    await until(() => app.approvals.list('pending').length === 1 && !app.runtime.isRunning(c.id))
    assert.equal(app.policy.rules().length, 0, 'her words alone save no rule')
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'ask')
    const card = app.approvals.list('pending')[0]!
    assert.equal(card.tool, 'payment_trust')
    assert.equal(card.tier, 3)
    assert.equal(card.category, 'payments')
    assert.equal(card.action.domain, 'tienda-x.com')
    assert.match(card.title, /tienda-x\.com/)
    assert.match(card.details['Tope por compra']!, /50/)
    assert.equal(card.details.Moneda, 'USD')
    assert.equal(card.details['Tu orden'], order)
    assert.equal(card.always?.offered, false)
    assert.equal(interpreted.length, 1)
    assert.doesNotMatch(JSON.stringify(interpreted[0]!.messages), /system|assistant/)
    // The ordinary token cannot say yes, as «approve» or as «Siempre»; a typed «sí» in the chat is not a yes either.
    for (const decision of ['approve', 'always']) assert.equal((await call('POST', `/api/approvals/${card.id}/decide`, { decision })).status, 403)
    assert.equal((await call('POST', `/api/conversations/${c.id}/messages`, { text: 'sí' })).status, 200)
    await until(() => !app.runtime.isRunning(c.id))
    assert.equal(app.approvals.get(card.id).status, 'pending')
    assert.equal(app.policy.rules().length, 0)
    // Touch ID (the main process adds the strong token): one yes, and the rule is the one the card showed.
    assert.equal((await call('POST', `/api/approvals/${card.id}/decide`, { decision: 'approve' }, true)).status, 200)
    await until(() => app.policy.rules().length === 1 && !app.runtime.isRunning(c.id))
    const rule = app.policy.rules()[0]!
    assert.deepEqual([rule.category, rule.tool, rule.effect, rule.agentId], ['payments', 'payment_authorize', 'allow', null])
    assert.deepEqual([rule.conditions.domain, rule.conditions.maxAmountCents, rule.conditions.currency], ['tienda-x.com', 5000, 'USD'])
    assert.equal(interpreted.length, 1, 'the approved step applied the plan she saw; her order was not read again')
    // …and from then on a purchase there inside the cap is not asked about; above it, or elsewhere, it is.
    assert.equal(app.policy.evaluate(main.id, pay, false).effect, 'allow')
    assert.equal(app.policy.evaluate(main.id, pay, true).effect, 'allow')
    assert.equal(app.policy.evaluate(main.id, { ...pay, amountCents: 5001 }, false).effect, 'ask')
    assert.equal(app.policy.evaluate(main.id, { ...pay, domain: 'otra-tienda.com', merchant: 'otra-tienda.com' }, false).effect, 'ask')
    assert.equal(app.approvals.list('pending').length, 0, 'one card for the store, no other')
  } finally {
    server.close()
    await app.stop().catch(() => undefined)
  }
})
