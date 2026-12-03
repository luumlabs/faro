import { test, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

/*
 * «Mañana mira si encuentras la maleta de cabina por menos de 60 € y cómprala», end to end on a real App with a
 * scripted model and a fake shop. In the turn she gives the errand the agent asks her about the money once
 * (purchase_authorize) and schedules the look for tomorrow at 9 in this chat (task_schedule); she says yes with the
 * strong proof. The next day the follow-up runs on its own: within what she authorized it pays with her Vault card and
 * no new card is put in front of her; above it, her yes does not cover it and nothing is paid without her.
 * Everything here is invented: the shop, the card (a published test number) and the person.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { agendaTick } = await import('../src/services/agenda.ts')
const { doneForYou, SAID_TOOLS } = await import('../src/services/today.ts')
const { setLanguage } = await import('../src/i18n/index.ts')

import type { ChatMessage, ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

const ERRAND = 'Mañana mira si encuentras la maleta de cabina por menos de 60 € y cómprala.'
const FOLLOW_UP = 'Buscar la maleta de cabina'
const SHOP = 'almacenesdelsur.example'
const CHECKOUT = `https://${SHOP}/checkout`
const CARD_NUMBER = '4242424242424242'

/** Tomorrow at 9:00 on this Mac's clock: when she asked for the look (read once, so a run near midnight agrees). */
const TOMORROW_9 = (() => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
})()

// ── A scripted model: her errand, then the follow-up's steps at the shop ──

let n = 0
const turns: { order: string; tools: string[] }[] = []
type Call = { name: string; args: unknown }

function reply(req: ChatRequest): { text?: string; calls?: Call[] } {
  const m = req.messages
  let i = m.length - 1
  while (i >= 0 && m[i]!.role !== 'user') i--
  // What the message says, not its <contexto>: the follow-up of her yes carries the open task's goal there, and that
  // goal is her errand's own words.
  const order = String(m[i]?.content ?? '').split('\n\n<contexto>')[0]!
  const since: ChatMessage[] = m.slice(i + 1)
  const results = since.filter((x) => x.role === 'tool').map((x) => String(x.content))
  if (order.includes(ERRAND)) {
    if (since.some((x) => x.role === 'assistant' && x.toolCalls?.length)) return { text: 'Dame la autorización desde ahora: mañana a las 9 la busco y, si está por menos de 60 €, la compro.' }
    return {
      calls: [
        { name: 'purchase_authorize', args: { what: 'la maleta de cabina', max_amount: 60, currency: 'EUR' } },
        { name: 'task_schedule', args: { title: FOLLOW_UP, instructions: `Busca la maleta de cabina en ${SHOP} y, si el total es de 60 € o menos, cómprala con la autorización que te dio tu persona.`, when: new Date(TOMORROW_9).toISOString() } },
      ],
    }
  }
  if (order.includes(`[Tarea programada «${FOLLOW_UP}»]`)) {
    // The page it found: the total it reads there is what it asks to pay.
    if (!results.length) return { calls: [{ name: 'payment_authorize', args: { merchant: 'Almacenes del Sur', amount: shop.total / 100, currency: 'EUR', description: 'Maleta de cabina', card: '4242' } }] }
    const pay = /\(id (pay_\w+)\)/.exec(results[0]!)?.[1]
    if (!pay) return { text: `No la compré: ${results[0]!.slice(0, 120)}` }
    if (results.length === 1) return { calls: [{ name: 'browser_fill_card', args: { authorization: pay, number_ref: 'e1', cvc_ref: 'e2' } }] }
    if (results.length === 2) return { calls: [{ name: 'browser_click', args: { ref: 'e3', efecto: 'pagar', para_que: 'Pagar la maleta de cabina' } }] }
    return { text: 'Hecho: compré la maleta de cabina en Almacenes del Sur.' }
  }
  return { text: 'Listo.' }
}

PROVIDERS.push({
  id: 'fake-encargo',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const r = reply(req)
    const k = ++n
    const last = [...req.messages].reverse().find((x) => x.role === 'user')
    turns.push({ order: String(last?.content ?? '').slice(0, 200), tools: (r.calls ?? []).map((c) => c.name) })
    yield { type: 'done', finishReason: r.calls?.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, j) => ({ id: `c${k}_${j}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

// ── A fake shop in the agents' browser: its checkout, what was filled and what was clicked ──

const shop = { total: 5490, filled: [] as { ref: string; value: string; kind: string }[], clicked: [] as string[] }
const euros = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`
const ELEMENTS: Record<string, { role: string; tag: string; type?: string; label: string; submit?: boolean; sensitive?: boolean }> = {
  e1: { role: 'textbox', tag: 'input', type: 'text', label: 'Número de tarjeta', sensitive: true },
  e2: { role: 'textbox', tag: 'input', type: 'text', label: 'CVC', sensitive: true },
  e3: { role: 'button', tag: 'button', type: 'submit', label: 'Pagar', submit: true },
}
const pageText = () => `Almacenes del Sur · Tu pedido\nMaleta de cabina 55 × 40 × 20 cm · ${euros(shop.total)}\nEnvío · gratis\nTotal ${euros(shop.total)}`

async function bridge(op: string, p: any): Promise<any> {
  switch (op) {
    case 'location':
      return { url: CHECKOUT }
    case 'text':
      return { url: CHECKOUT, text: pageText(), password: false }
    case 'describe': {
      const e = ELEMENTS[p.ref]
      if (!e) throw new Error(`No encuentro ${p.ref}`)
      return { ref: p.ref, tag: e.tag, type: e.type ?? '', role: e.role, label: e.label, submit: !!e.submit, sensitive: !!e.sensitive, url: CHECKOUT, frameUrl: CHECKOUT }
    }
    case 'fill':
      shop.filled.push({ ref: p.ref, value: String(p.value), kind: String(p.kind) })
      return { url: CHECKOUT }
    case 'click':
      shop.clicked.push(ELEMENTS[p.ref]?.label ?? p.ref)
      return { url: `https://${SHOP}/pedido/confirmado`, title: 'Pedido confirmado' }
    case 'snapshot':
      return { url: CHECKOUT, title: 'Tu pedido', text: pageText(), elements: Object.entries(ELEMENTS).map(([r, e]) => `[${r}] ${e.role} "${e.label}"`).join('\n') }
    default:
      return { url: CHECKOUT, title: 'Tu pedido' }
  }
}

// ── The app ──

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** Waits on the real clock: the tests below move Date to the next morning. */
async function until(cond: () => boolean, ms = 10_000) {
  const start = performance.now()
  while (!cond()) {
    if (performance.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function setup() {
  n = 0
  turns.length = 0
  shop.filled = []
  shop.clicked = []
  const dir = mkdtempSync(join(tmpdir(), 'faro-encargo-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir }) as AppT
  app.db.setSetting('memory.model', { provider: 'fake-encargo', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const existing = app.agents.list().find((a) => a.role === 'main')
  const main = existing ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-encargo', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-encargo', model: 'm', reasoning: 'off', tools: [...new Set([...app.agents.get(main.id).tools, 'payments', 'browser', 'tasks'])] } as any)
  ;(app.bridge as any).call = bridge
  const card = await app.vault.addCard({ label: 'Visa de prueba', number: CARD_NUMBER, expMonth: '12', expYear: '2031', cvc: '123', name: 'Persona de Prueba', agents: [main.id] })
  const auth = new Auth(app.db, { admin: 'adm-token', strong: 'strong-token', bridge: 'bridge-token' })
  const api = createApi(app, auth, { get: () => null, set: () => undefined })
  const server = createServer((req, res) => void api(req, res))
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const call = (method: string, path: string, body?: unknown, strong = false) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer adm-token', 'content-type': 'application/json', ...(strong ? { 'x-faro-strong': 'strong-token' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const close = async () => {
    server.close()
    await app.stop().catch(() => undefined)
  }
  return { app, main: app.agents.get(main.id), card, call, close }
}

/** Today: her errand, its one card, her yes with the strong proof. Returns her chat, the follow-up and the rule. */
async function errandAndYes(e: Awaited<ReturnType<typeof setup>>) {
  const { app, main, call } = e
  const c = app.conversations.create(main.id)
  assert.equal((await call('POST', `/api/conversations/${c.id}/messages`, { text: ERRAND })).status, 200)
  await until(() => app.approvals.list('pending').length === 1 && !app.runtime.isRunning(c.id))
  // The look is scheduled for tomorrow at 9, in this chat, as hers.
  const [task] = app.tasks.list(main.id).filter((t) => t.title === FOLLOW_UP)
  assert.ok(task, 'the follow-up is scheduled in the same turn')
  assert.equal(task.schedule.type, 'once')
  assert.equal(Date.parse(task.nextRunAt!), TOMORROW_9)
  assert.equal(task.originConversationId, c.id)
  assert.equal(app.conversations.get(task.conversationId!).kind, 'task')
  assert.equal(task.createdBy, 'user')
  // The one card: the purchase, with its terms; her words alone authorize nothing.
  const [card] = app.approvals.list('pending')
  assert.deepEqual([card!.tool, card!.tier, card!.category], ['purchase_authorize', 3, 'payments'])
  assert.match(card!.details['Tope por compra']!, /60/)
  assert.equal(card!.details.Moneda, 'EUR')
  assert.equal(app.policy.rules().length, 0)
  assert.equal((await call('POST', `/api/approvals/${card!.id}/decide`, { decision: 'approve' }, true)).status, 200)
  await until(() => app.policy.rules().length === 1 && !app.runtime.isRunning(c.id))
  const rule = app.policy.rules()[0]!
  assert.deepEqual([rule.tool, rule.conditions.maxAmountCents, rule.conditions.currency, rule.agentId], ['payment_authorize', 6000, 'EUR', main.id])
  // Her yes outlives tonight: it is still good tomorrow at 9.
  assert.ok(Date.parse(rule.expiresAt!) > TOMORROW_9)
  // Tonight the agenda leaves it alone: it is not due yet, and nothing was paid.
  agendaTick(app)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(app.tasks.list().find((x) => x.id === task.id)?.lastRunAt, null)
  assert.ok(!turns.some((x) => x.order.includes('[Tarea programada')))
  assert.equal(app.vault.ledger().length, 0)
  return { c, task, rule }
}

/** The next morning: the clock moves to 9:01 tomorrow, the agenda finds the follow-up due and runs it. */
async function nextMorning(t: TestContext, e: Awaited<ReturnType<typeof setup>>, taskId: string, chat: string) {
  t.mock.timers.enable({ apis: ['Date'], now: TOMORROW_9 + 60_000 })
  agendaTick(e.app)
  await until(() => !!e.app.tasks.list().find((x) => x.id === taskId)?.lastRunAt && !e.app.runtime.isRunning(chat))
}

test('«cómprala mañana si está por menos de 60 €»: the next day the follow-up pays under her yes, with her Vault card and no new card', async (t) => {
  const e = await setup()
  try {
    const { c, task, rule } = await errandAndYes(e)
    const asked = e.app.approvals.list().length
    shop.total = 5490
    await nextMorning(t, e, task.id, task.conversationId!)

    // It ran as the follow-up, the next morning, in her chat: payment, card, the pay button.
    assert.deepEqual(turns.filter((x) => x.order.includes('[Tarea programada')).flatMap((x) => x.tools), ['payment_authorize', 'browser_fill_card', 'browser_click'])
    // No new card: nothing pending, nothing asked since her yes.
    assert.equal(e.app.approvals.list('pending').length, 0)
    assert.equal(e.app.approvals.list().length, asked)
    // Paid once, under her yes, at that shop, for what the page charged, with her Vault card.
    const ledger = e.app.vault.ledger()
    assert.equal(ledger.length, 1)
    const [paid] = ledger
    assert.deepEqual([paid!.ruleId, paid!.approvalId, paid!.domain, paid!.amountCents, paid!.currency, paid!.vaultItem, paid!.status], [rule.id, null, SHOP, 5490, 'EUR', e.card.id, 'submitted'])
    assert.deepEqual(shop.filled.map((f) => [f.ref, f.kind]), [['e1', 'card'], ['e2', 'card']])
    assert.equal(shop.filled[0]!.value, CARD_NUMBER)
    assert.deepEqual(shop.clicked, ['Pagar'])
    // The number reached the shop's field, never the chat.
    const said = [...e.app.conversations.messages(c.id, { includeHidden: true }), ...e.app.conversations.messages(task.conversationId!, { includeHidden: true })].map((m) => m.content).join('\n')
    assert.ok(!said.includes(CARD_NUMBER))
    assert.match(e.app.conversations.messages(task.conversationId!).at(-1)!.content, /compré la maleta de cabina/)
    // Spent: a second purchase the same morning, even under the cap, goes back to her.
    assert.equal(e.app.policy.evaluate(e.main.id, { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: SHOP, merchant: SHOP, amountCents: 1000, currency: 'EUR' }, true).effect, 'ask')
    // «He hecho» says it in the Bitácora, in the language she reads: one line for the one payment, at the site that
    // was paid, opening her chat. The reservation before it is not a payment and says nothing.
    const paidLines = () => doneForYou(e.app.activity.said(SAID_TOOLS), 20).filter((d) => d.kind === 'payment').map((d) => [d.text.replace(/\u00a0/g, ' '), d.conversationId])
    for (const [lang, line] of [['es', `Pagué 54,90 € en ${SHOP}`], ['en', `I paid €54.90 at ${SHOP}`]] as const) {
      setLanguage(lang)
      assert.deepEqual(paidLines(), [[line, task.conversationId]], `read in ${lang}`)
    }
  } finally {
    setLanguage('auto')
    t.mock.timers.reset()
    await e.close()
  }
})

test('above what she authorized, the next morning nothing is paid: her yes does not cover it and the payment waits on her', async (t) => {
  const e = await setup()
  try {
    const { c, task, rule } = await errandAndYes(e)
    shop.total = 6490
    await nextMorning(t, e, task.id, task.conversationId!)

    assert.deepEqual(turns.filter((x) => x.order.includes('[Tarea programada')).flatMap((x) => x.tools), ['payment_authorize'])
    // Not reserved, not filled, not clicked.
    assert.equal(e.app.vault.ledger().length, 0)
    assert.deepEqual(shop.filled, [])
    assert.deepEqual(shop.clicked, [])
    // Paying 64,90 € would take her own yes, with the strong proof, on a card that says why it asks.
    const pending = e.app.approvals.list('pending')
    assert.equal(pending.length, 1)
    assert.deepEqual([pending[0]!.tool, pending[0]!.tier, pending[0]!.action.amountCents, pending[0]!.action.currency], ['payment_authorize', 3, 6490, 'EUR'])
    assert.ok(pending[0]!.details['Por qué te pregunto'], 'the card says why it asks')
    // Her yes for up to 60 € is still there, unspent: a total within it would still be paid.
    assert.equal(e.app.policy.evaluate(e.main.id, { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: SHOP, merchant: SHOP, amountCents: 5490, currency: 'EUR' }, true).rule?.id, rule.id)
  } finally {
    t.mock.timers.reset()
    await e.close()
  }
})
