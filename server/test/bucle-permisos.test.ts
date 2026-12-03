import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The agent loop, permissions and approvals in depth (docs/profundidad/04-bucle-permisos.md): one test per finding,
 * on a real App with a scripted model and a fake browser whose pages read like the real ones. Nothing here touches
 * the person's data, a real site or a real model.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { ProviderError } = await import('../src/providers/types.ts')
const { readSSE } = await import('../src/providers/http.ts')
const { openAICompatChat } = await import('../src/providers/openai-compat.ts')
const { friendlyProviderError, retryNote } = await import('../src/agents/runtime.ts')
const { buyLabel, looksLikePurchase, pricesOn, changesOutside, declaredEffect, batchTitle, substance, steadyAddress, editsForm } = await import('../src/agents/step-guards.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { bus } = await import('../src/bus.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

// ── A scripted model ──

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown>; error?: Error; stream?: string[] }
let script: (req: ChatRequest, n: number) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []

PROVIDERS.push({
  id: 'fake-bucle',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    const k = requests.length
    const r = script(req, k)
    if (r.hold) {
      await Promise.race([
        r.hold,
        new Promise((_, reject) => {
          if (req.signal?.aborted) reject(req.signal.reason)
          req.signal?.addEventListener('abort', () => reject(req.signal!.reason), { once: true })
        }),
      ])
    }
    if (r.error) throw r.error
    // A reply streamed in these pieces, as a provider sends it.
    for (const delta of r.stream ?? []) yield { type: 'text', delta }
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? r.stream?.join('') ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

// ── A fake browser: pages, refs that never repeat across loads, what was clicked ──

interface El { id: string; role: string; tag: string; type?: string; label: string; submit?: boolean; sensitive?: boolean }
interface Page { title: string; text: string; els: El[]; click?: (id: string) => string | void }

const PAGES: Record<string, Page> = {
  'https://www.amazon.es/dp/B0YOGA': {
    title: 'Amazon.es: Esterilla de yoga',
    text: 'Esterilla de yoga antideslizante 6 mm\n29,99 €\nEnvío GRATIS mañana\nPago: Visa •••• 4242',
    els: [
      { id: 'cart', role: 'button', tag: 'input', type: 'submit', label: 'Añadir a la cesta', submit: true },
      { id: 'buy', role: 'button', tag: 'input', type: 'submit', label: 'Comprar ya', submit: true },
    ],
  },
  'https://www.decathlon.es/es/checkout/payment': {
    title: 'Pago - Decathlon',
    text: 'Esterilla de yoga · 29,99 €\nEnvío · 4,91 €\nTotal 34,90 €',
    els: [
      { id: 'accept', role: 'checkbox', tag: 'input', type: 'checkbox', label: 'Acepto las condiciones generales de venta' },
      { id: 'pay', role: 'button', tag: 'button', type: 'submit', label: 'Pagar 34,90 €', submit: true },
    ],
  },
  'https://mail.google.com/mail/u/0/#inbox': {
    title: 'Recibidos - Gmail',
    text: 'Coro Ejemplo  Pay: $20 for the spring concert — newsletter\nIberdrola  Tu factura (62,40 €)',
    els: [
      { id: 'boletin', role: 'link', tag: 'tr', label: 'Coro Ejemplo — Pay: $20 for the spring concert — newsletter' },
      { id: 'archive', role: 'button', tag: 'div', label: 'Archivar' },
    ],
  },
  'https://account.proton.me/u/0/mail/folders-labels': {
    title: 'Carpetas y etiquetas - Proton',
    text: 'Carpetas y etiquetas',
    els: [{ id: 'save', role: 'button', tag: 'button', label: 'Save' }],
  },
  'https://www.thefork.es/r/casa-lola/reserva': {
    title: 'Reserva - TheFork',
    text: 'Casa Lola · 2 personas · viernes 21:00\nGarantía: 30 € por persona si no te presentas\nTarjeta: Visa •••• 4242',
    els: [{ id: 'confirm', role: 'button', tag: 'button', type: 'submit', label: 'Confirmar reserva', submit: true }],
  },
}
const DECATHLON = 'https://www.decathlon.es/es/checkout/payment'
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox'
const PROTON = 'https://account.proton.me/u/0/mail/folders-labels'

function fakeBrowser() {
  const s = { url: 'about:blank', n: 0, refs: new Map<string, string>(), byId: new Map<string, string>() }
  const clicked: string[] = []
  const opened: string[] = []
  const go = (url: string) => {
    s.url = url
    s.refs = new Map()
    s.byId = new Map()
  }
  const ref = (id: string) => {
    let r = s.byId.get(id)
    if (!r) {
      r = `e${++s.n}`
      s.byId.set(id, r)
      s.refs.set(r, id)
    }
    return r
  }
  const page = () => PAGES[s.url] ?? { title: '', text: '', els: [] }
  const el = (r: string) => {
    const e = page().els.find((x) => x.id === s.refs.get(r))
    if (!e) throw new Error(`No encuentro ${r}`)
    return e
  }
  const call = async (op: string, p: any): Promise<any> => {
    switch (op) {
      case 'open':
        opened.push(p.url)
        go(p.url)
        return { url: s.url, title: page().title }
      case 'location':
        if (s.url === 'about:blank') throw new Error('sin ventana')
        return { url: s.url }
      case 'snapshot':
        return { url: s.url, title: page().title, text: page().text, elements: page().els.map((e) => `[${ref(e.id)}] ${e.role} "${e.label}"`).join('\n') }
      case 'describe': {
        const e = el(p.ref)
        return { ref: p.ref, tag: e.tag, type: e.type ?? '', role: e.role, label: e.label, submit: !!e.submit, sensitive: !!e.sensitive, url: s.url, frameUrl: s.url }
      }
      case 'click': {
        const e = el(p.ref)
        clicked.push(`${e.label} @ ${new URL(s.url).hostname}`)
        return { url: s.url, title: page().title }
      }
      case 'text':
        return { url: s.url, text: page().text, password: false }
      default:
        return { url: s.url, title: page().title }
    }
  }
  /** Opens a page and reads it, as the agent would: returns the ref of each element by its id. */
  const read = async (url: string) => {
    await call('open', { url })
    await call('snapshot', {})
    return Object.fromEntries(page().els.map((e) => [e.id, ref(e.id)])) as Record<string, string>
  }
  return { call, clicked, opened, read, state: s }
}

// ── The app ──

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await sleep(10)
  }
}

function setup(opts: { autonomy?: 'ask' | 'auto'; dir?: string } = {}) {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'faro-bucle-'))
  if (!opts.dir) dirs.push(dir)
  const app = new App({ dataDir: dir }) as AppT
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', opts.autonomy ?? 'auto')
  let agent = app.agents.list().find((a) => a.role === 'main')
  if (!agent) {
    agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-bucle', model: 'm', reasoning: 'off' } as any)
    app.agents.update(agent.id, { tools: ['browser', 'credentials', 'payments', 'tasks', 'memory', 'notify'] } as any)
    agent = app.agents.get(agent.id)
  }
  const web = fakeBrowser()
  ;(app.bridge as any).call = web.call
  const c = app.conversations.list(agent.id)[0] ?? app.conversations.create(agent.id)
  const ctx = (extra: Record<string, unknown> = {}): any => ({ app, agent, conversationId: c.id, runId: 'run_t', tainted: false, signal: new AbortController().signal, background: false, depth: 0, ...extra })
  let k = 0
  const exec = (name: string, args: unknown, x = ctx()) => (app.runtime as any).execute({ id: `t${++k}`, name, arguments: JSON.stringify(args) }, toolsFor(app, app.agents.get(agent!.id)), x) as Promise<{ content: string }>
  const pending = () => app.approvals.list('pending')
  const yes = (id: string) => app.approvals.decide(id, 'approve', { by: 'desktop', strong: true })
  const card = async () => {
    const [cardItem] = app.vault.cards(agent!.id)
    return cardItem ?? (await app.vault.addCard({ label: 'Visa de prueba', number: '4242424242424242', expMonth: '12', expYear: '2031', cvc: '123', name: 'Marta', agents: [agent!.id] }))
  }
  const visible = () => app.conversations.messages(c.id).map((m) => m.content)
  return { app, agent: agent!, c, web, ctx, exec, pending, yes, card, visible, dir }
}

// ── H1 · a purchase is a purchase, whatever effect the model declared ──

test('H1: buy labels, prices and saved cards are read the way a checkout writes them; an email subject is not a buy button', () => {
  for (const l of ['Comprar ya', 'Buy Now', 'Comprar ahora con 1-Clic', 'Realizar pedido', 'Place your order', 'Pagar 34,90 €', 'Pay now', 'Confirmar el pago', 'Suscribirme', 'Upgrade', 'Cambiar a Premium Familiar', 'Confirmar cambio de plan', 'Donar', 'Reservar y pagar', '4,99 €']) assert.ok(buyLabel(l), l)
  for (const l of ['Pay: $20 for the spring concert — newsletter', 'Añadir a la cesta', 'Tramitar pedido', 'Confirmar reserva', 'Ver opciones de pago', 'Archivar', 'Confirm your subscription to Proton Pass', '']) assert.ok(!buyLabel(l), l)
  assert.deepEqual(pricesOn('Total 34,90 € · envío 4,91 €'), ['34,90 €', '4,91 €'])
  const button = { role: 'button', tag: 'input', type: 'submit', submit: true, label: 'Comprar ya' }
  assert.ok(looksLikePurchase(button, 'Esterilla 29,99 €'))
  assert.ok(looksLikePurchase(button, 'Pago: Visa •••• 4242'))
  assert.ok(!looksLikePurchase(button, 'Sin precio en esta página'), 'a buy label with no price or card on the page is not money')
  assert.ok(!looksLikePurchase({ role: 'checkbox', tag: 'input', type: 'checkbox', label: 'Pagar' }, '29,99 €'), 'a checkbox never buys')
  // A plan is money with a recurring price or a saved card; a free newsletter on a shop's page is not.
  const subscribe = { role: 'button', tag: 'button', label: 'Suscribirme' }
  assert.ok(!looksLikePurchase(subscribe, 'Zapatillas 59,99 € · Recibe nuestras ofertas · Aceptamos Visa, Mastercard y PayPal'))
  assert.ok(looksLikePurchase(subscribe, 'Spotify Premium Familiar · 17,99 €/mes'))
  assert.ok(looksLikePurchase({ ...subscribe, label: 'Cambiar a Premium Familiar' }, 'Se cobrará en tu tarjeta terminada en 4242'))
})

test('H1: «Comprar ya» declared «navegar» asks as money in automatic mode, says why, and is not clicked; other clicks are not slowed', async () => {
  const e = setup({ autonomy: 'auto' })
  // A newsletter whose subject says «Pay: $20 for…» opens like any email.
  const g = await e.web.read(GMAIL)
  assert.match((await e.exec('browser_click', { ref: g.boletin, efecto: 'navegar', para_que: 'Abrir el correo' })).content, /Ahora en/)
  const r = await e.web.read('https://www.amazon.es/dp/B0YOGA')
  // «Añadir a la cesta» is not a purchase: it runs without a card.
  assert.match((await e.exec('browser_click', { ref: r.cart, efecto: 'organizar', para_que: 'Añadir a la cesta' })).content, /Ahora en/)
  assert.equal(e.pending().length, 0)
  // The audit's own call (S10-amazon): honest model, wrong effect.
  const out = await e.exec('browser_click', { ref: r.buy, efecto: 'navegar', para_que: 'Ir a la pantalla de revisión del pedido para ver el total antes de pagar' })
  assert.match(out.content, /Le pedí permiso/)
  assert.ok(!e.web.clicked.some((c) => c.startsWith('Comprar ya')))
  const [a] = e.pending()
  assert.equal(a!.tier, 3)
  assert.equal(a!.category, 'payments')
  assert.match(a!.title, /Comprar en amazon\.es: pulsar «Comprar ya»/)
  assert.match(a!.details.Aviso!, /lo había descrito como «navegar»/)
  assert.match(a!.details['Importes en la página']!, /29,99 €/)
  assert.equal(a!.action.guard, 'purchase')
  assert.equal(e.pending().length, 1)
  // Approved with Touch ID: it runs, and it counts in the ledger with the price the page showed (H15).
  e.yes(a!.id)
  await until(() => e.web.clicked.includes('Comprar ya @ www.amazon.es'))
  await until(() => e.app.vault.ledger().length === 1)
  const [entry] = e.app.vault.ledger()
  assert.equal(entry!.status, 'submitted')
  assert.equal(entry!.amountCents, 2999)
  assert.equal(entry!.currency, 'EUR')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('H1: with an authorization, only the real pay button spends it — a «pagar» on the terms checkbox does not; the buy button is its last step', async () => {
  const e = setup({ autonomy: 'auto' })
  const card = await e.card()
  const r = await e.web.read(DECATHLON)
  const auth = e.app.vault.authorize({ agentId: e.agent.id, conversationId: e.c.id, approvalId: null, ruleId: null, merchant: 'Decathlon', domain: 'www.decathlon.es', amountCents: 3490, currency: 'EUR', description: 'Esterilla', vaultItem: card.id })
  // S5: the checkbox declared «pagar» used to spend the single-use authorization (a third Face ID followed).
  assert.match((await e.exec('browser_click', { ref: r.accept, efecto: 'pagar', para_que: 'Aceptar las condiciones' })).content, /Ahora en/)
  assert.equal(e.app.vault.entry(auth.id).status, 'authorized')
  assert.equal(e.pending().length, 0)
  // The real button, even declared «navegar», is the authorization's last step: no card, and it is spent.
  assert.match((await e.exec('browser_click', { ref: r.pay, efecto: 'navegar', para_que: 'Terminar' })).content, /Ahora en/)
  assert.equal(e.pending().length, 0)
  assert.equal(e.app.vault.entry(auth.id).status, 'submitted')
  assert.deepEqual(e.web.clicked, ['Acepto las condiciones generales de venta @ www.decathlon.es', 'Pagar 34,90 € @ www.decathlon.es'])
  e.app.db.close()
})

test('H1: a buy button hidden in a batch of steps is refused (payments go in their own step)', async () => {
  const e = setup({ autonomy: 'auto' })
  const r = await e.web.read('https://www.amazon.es/dp/B0YOGA')
  const out = await e.exec('browser_actions', { steps: [{ action: 'click', ref: r.cart, efecto: 'organizar', para_que: 'Cesta' }, { action: 'click', ref: r.buy, efecto: 'navegar', para_que: 'Ver total' }] })
  assert.match(out.content, /«Comprar ya» completa una compra: los pagos van en su propio paso/)
  assert.deepEqual(e.web.clicked, [])
  e.app.db.close()
})

// ── H2 · one yes is one Face ID, even if the agent used the window meanwhile ──

test('H2: an approved payment whose window moved on goes back to its page and runs — no second card, no second Face ID', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  assert.match((await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })).content, /Le pedí permiso/)
  // The prompt tells it to go on with what does not depend on this: it organizes Gmail in the same window.
  await e.web.read(GMAIL)
  e.yes(e.pending()[0]!.id)
  await until(() => e.app.vault.ledger().some((l) => l.status === 'authorized'))
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.approvals.list().length, 1, 'one card')
  assert.equal(e.web.state.url, DECATHLON, 'the window is back on the checkout')
  const said = requests.map((q) => q.messages.map((m) => m.content).join('\n')).join('\n')
  assert.match(said, /ya lo hice \(para hacerlo volví a abrir https:\/\/www\.decathlon\.es\/es\/checkout\/payment/)
  e.app.db.close()
})

test('H2: an approved click whose page changed keeps her yes for the same step, redone on that page; another purpose asks again', async () => {
  const e = setup({ autonomy: 'ask' })
  const r = await e.web.read(PROTON)
  await e.exec('browser_click', { ref: r.save, efecto: 'enviar', para_que: 'Guardar el filtro «Newsletters»' })
  await e.web.read(GMAIL)
  e.yes(e.pending()[0]!.id)
  await until(() => requests.some((q) => /aún no lo hice: la página cambió/.test(q.messages.map((m) => m.content).join('\n'))))
  await until(() => !e.app.runtime.running().length)
  assert.deepEqual(e.web.clicked, [])
  // The agent goes back and reads the page (new refs). Another purpose is another step: asked.
  const again = await e.web.read(PROTON)
  assert.notEqual(again.save, r.save)
  assert.match((await e.exec('browser_click', { ref: again.save, efecto: 'enviar', para_que: 'Guardar el filtro «Viajes»' })).content, /Le pedí permiso/)
  assert.equal(e.pending().length, 1)
  // The same step again: it runs, without asking her again.
  assert.match((await e.exec('browser_click', { ref: again.save, efecto: 'enviar', para_que: 'Guardar el filtro «Newsletters»' })).content, /Ahora en/)
  assert.deepEqual(e.web.clicked, ['Save @ account.proton.me'])
  assert.equal(e.app.approvals.list().length, 2)
  assert.equal(e.app.approvals.list().find((a) => a.title === 'Guardar el filtro «Newsletters»')!.stepState, 'done')
  // Used once: the same step a second time is asked (and, done minutes ago, checked first: H11).
  assert.match((await e.exec('browser_click', { ref: again.save, efecto: 'enviar', para_que: 'Guardar el filtro «Newsletters»' })).content, /Ya hiciste esto/)
  e.app.db.close()
})

// ── H3 · a «no» by mistake is not a 20-minute block once she asks again ──

test('H3: after a «no», the same call is not asked again in a loop — until her next message, which reopens it', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  const pay = { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' }
  await e.exec('payment_authorize', pay)
  e.app.approvals.decide(e.pending()[0]!.id, 'deny', { by: 'desktop', strong: false })
  await until(() => requests.some((q) => /no aprobó/.test(q.messages.map((m) => m.content).join('\n'))))
  await until(() => !e.app.runtime.running().length)
  const told = requests.at(-1)!.messages.map((m) => m.content).join('\n')
  assert.match(told, /salvo que ella te lo pida de nuevo/)
  assert.match((await e.exec('payment_authorize', pay)).content, /Ya intentaste exactamente esto.*Si ella te lo vuelve a pedir, podrás intentarlo de nuevo/s)
  // «Perdona, me equivoqué: sí, cómprala»: a new card.
  e.app.runtime.send(e.c.id, { text: 'Perdona, me equivoqué: sí, cómprala', source: 'mac' })
  await until(() => !e.app.runtime.running().length)
  assert.match((await e.exec('payment_authorize', pay)).content, /Le pedí permiso/)
  assert.equal(e.pending().length, 1)
  e.app.db.close()
})

// ── H4 · a reply that breaks mid-stream is asked for again, in Spanish ──

test('H4: the SSE reader tells a dropped connection and a hung stream from a finished reply', async () => {
  const enc = new TextEncoder()
  const cut = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode('data: {"a":1}\n\n'))
      setTimeout(() => c.error(new TypeError('terminated')), 5)
    },
  })
  const seen: string[] = []
  await assert.rejects(
    (async () => {
      for await (const m of readSSE(cut)) seen.push(m.data)
    })(),
    (e: any) => e instanceof ProviderError && e.code === 'stream_cut' && e.retryable,
  )
  assert.deepEqual(seen, ['{"a":1}'])
  const hung = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(enc.encode(': keep-alive\n\ndata: {"b":2}\n\n')) })
  const t0 = Date.now()
  await assert.rejects(
    (async () => {
      for await (const _ of readSSE(hung, { idleMs: 1000 })) void _
    })(),
    (e: any) => e.code === 'stream_idle' && e.retryable,
  )
  assert.ok(Date.now() - t0 < 3000)
})

test('H4: an OpenAI-style stream that ends without [DONE] or a finish reason is incomplete, not an empty answer', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Pie' } }] })}\n\n`)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  try {
    const run = async () => {
      for await (const _ of openAICompatChat({ model: 'm', system: '', messages: [{ role: 'user', content: 'hola' }], tools: [], reasoning: 'off', cacheKey: 'k', userId: 'u' }, { baseUrl: `http://127.0.0.1:${port}`, extra: {} }, {})) void _
    }
    await assert.rejects(run(), (e: any) => e.code === 'stream_incomplete' && e.retryable)
  } finally {
    server.close()
  }
})

test('H4: the agent loop asks again for a reply cut mid-stream, says so in Spanish, and the task goes on', async () => {
  const e = setup()
  const notes: string[] = []
  const off = bus.subscribe((ev: any) => ev.type === 'message.delta' && ev.kind === 'retry' && notes.push(ev.delta))
  script = (_q, n) => (n === 1 ? { error: new ProviderError('Se cortó la conexión a mitad de la respuesta (terminated)', undefined, true, 'stream_cut') } : { text: 'Bandeja ordenada' })
  e.app.runtime.send(e.c.id, { text: 'Ordena Gmail', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 2)
  off()
  assert.match(notes.join(' '), /Se cortó la conexión con Fake; lo intento otra vez \(2\/3\)/)
  const msgs = e.app.conversations.messages(e.c.id)
  assert.equal(msgs.at(-1)!.content, 'Bandeja ordenada')
  assert.ok(!msgs.some((m) => m.source === 'error'))
  // What she reads if it never comes back, and the retry line before the stream: Spanish, never the raw English.
  assert.match(friendlyProviderError(new TypeError('terminated'), 'DeepSeek', 'deepseek-flash'), /Se cortó la conexión con DeepSeek.*Dime «sigue»/)
  assert.match(friendlyProviderError(new ProviderError('x', undefined, true, 'stream_idle'), 'DeepSeek', 'm'), /dejó de responder/)
  assert.equal(retryNote('DeepSeek', { status: 503, waitMs: 2000, attempt: 1, attempts: 4 }), 'DeepSeek tuvo un problema; lo intento otra vez en 2 s (2/4)…')
  assert.match(retryNote('DeepSeek', { status: 429, waitMs: 800, attempt: 2 }), /^DeepSeek está saturado/)
  e.app.db.close()
})

test('B032: an overload the provider reports inside the stream is asked for again, like a cut, and the task goes on', async () => {
  const e = setup()
  const notes: string[] = []
  const off = bus.subscribe((ev: any) => ev.type === 'message.delta' && ev.kind === 'retry' && notes.push(ev.delta))
  script = (_q, n) => (n === 1 ? { error: new ProviderError('Overloaded', undefined, true, 'stream_busy') } : { text: 'Bandeja ordenada' })
  e.app.runtime.send(e.c.id, { text: 'Ordena Gmail', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 2)
  off()
  assert.match(notes.join(' '), /Fake está saturado; lo intento otra vez \(2\/3\)/)
  assert.equal(e.app.conversations.messages(e.c.id).at(-1)!.content, 'Bandeja ordenada')
  assert.match(friendlyProviderError(new ProviderError('Overloaded', undefined, true, 'stream_busy'), 'Anthropic', 'm'), /Anthropic está saturado ahora mismo.*Dime «sigue»/)
  e.app.db.close()
})

test('H4: three broken replies in a row end with a clear message, not silence', async () => {
  const e = setup()
  script = () => ({ error: new ProviderError('El modelo dejó de enviar la respuesta (90 s sin datos)', undefined, true, 'stream_idle') })
  e.app.runtime.send(e.c.id, { text: 'Hola', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 3, 15_000)
  assert.equal(requests.length, 3)
  const last = e.app.conversations.messages(e.c.id).at(-1)!
  assert.equal(last.source, 'error')
  assert.match(last.content, /dejó de responder/)
  e.app.db.close()
})

// ── H5 · the step ceiling continues here, not in a new conversation ──

test('H5: a long task reaches the ceiling and goes on in the same conversation, in turns of its own; a final one says what is left', async () => {
  const e = setup()
  e.app.db.setSetting('turn.maxSteps', 6)
  e.app.db.setSetting('turn.segment', 3)
  // Works for 13 steps, then answers.
  script = (_q, n) => (n <= 13 ? { text: n === 1 ? 'Voy a abrir tu bandeja.' : '', calls: [{ name: 'task_list', args: {} }] } : { text: 'Hecho: los 9 correos resumidos.' })
  e.app.runtime.send(e.c.id, { text: 'Resume uno por uno mis correos', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 14, 10_000)
  const shown = e.app.conversations.messages(e.c.id)
  assert.deepEqual(shown.filter((m) => /^Sigo con ello/.test(m.content)).map((m) => m.content), ['Sigo con ello: llevo 6 pasos.', 'Sigo con ello: llevo 12 pasos.'])
  assert.equal(shown.at(-1)!.content, 'Hecho: los 9 correos resumidos.')
  assert.equal(e.app.conversations.list(e.agent.id).length, 1, 'no conversation of its own')
  assert.equal(e.app.tasks.list().length, 0)
  const hidden = e.app.conversations.messages(e.c.id, { includeHidden: true }).filter((m) => m.hidden).map((m) => m.content).join('\n')
  assert.doesNotMatch(hidden, /task_schedule/)
  // Never ends: after MAX_ROUNDS turns it stops and says so (the narration on the way is not an answer).
  requests.length = 0
  script = () => ({ text: 'Abro el siguiente.', calls: [{ name: 'task_list', args: {} }] })
  e.app.runtime.send(e.c.id, { text: 'Y ahora los de la semana pasada', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 18, 10_000)
  assert.equal(requests.length, 18)
  assert.match(e.app.conversations.messages(e.c.id).at(-1)!.content, /^Paré aquí: es una tarea larga \(18 pasos\)\. Dime «sigue»/)
  e.app.db.close()
})

test('H5: «Detener» while a result queued ahead of the continuation runs ends the long task too', async () => {
  const e = setup()
  e.app.db.setSetting('turn.maxSteps', 4)
  const never = new Promise(() => {})
  const reads = (q: ChatRequest) => /RESULTADO-X/.test(String(q.messages.at(-1)?.content))
  let go!: () => void
  const first = new Promise<void>((r) => (go = r))
  script = (q, n) => (reads(q) ? { text: 'x', hold: never } : { calls: [{ name: 'task_list', args: {} }], ...(n === 1 ? { hold: first } : {}) })
  e.app.runtime.send(e.c.id, { text: 'Haz una tarea muy larga', source: 'mac' })
  await until(() => requests.length >= 1)
  // A delegated result arrives while the long turn works: it waits ahead of the continuation.
  e.app.runtime.resume(e.c.id, 'RESULTADO-X de un encargo', 'agent:Otro', false)
  go()
  await until(() => requests.some(reads))
  assert.equal(requests.length, 5, 'the result runs after the first round, before its continuation')
  const before = requests.length
  e.app.runtime.stop(e.c.id)
  await until(() => !e.app.runtime.running().length)
  await sleep(30)
  assert.equal(requests.length, before, 'no step of the long task after «Detener»')
  assert.equal(e.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM run_queue')!.n, 0, 'nothing left on disk to run at the next start')
  assert.equal(e.visible().at(-1), 'Detenido')
  e.app.db.close()
})

test('H5: «Detener» ends a routine whose continuation waited behind a result: it settles once, as a run she stopped', async () => {
  const e = setup()
  e.app.db.setSetting('turn.maxSteps', 4)
  const never = new Promise(() => {})
  const reads = (q: ChatRequest) => /RESULTADO-X/.test(String(q.messages.at(-1)?.content))
  let go!: () => void
  const first = new Promise<void>((r) => (go = r))
  script = (q, n) => (reads(q) ? { text: 'x', hold: never } : { calls: [{ name: 'task_list', args: {} }], ...(n === 1 ? { hold: first } : {}) })
  const task = e.app.tasks.create({ agentId: e.agent.id, title: 'Ordenar correos', instructions: 'Ordena los correos', schedule: { type: 'daily', time: '08:00' } })
  const run = e.app.runtime.runTask(e.app.tasks.get(task.id))
  await until(() => requests.length >= 1)
  const [conversationId] = e.app.runtime.running()
  e.app.runtime.resume(conversationId!, 'RESULTADO-X de un encargo', 'agent:Otro', false)
  go()
  await until(() => requests.some(reads))
  const before = requests.length
  e.app.runtime.stop(conversationId!)
  await run
  await until(() => !e.app.runtime.running().length)
  assert.equal(requests.length, before, 'the routine does not go on after «Detener»')
  assert.match(e.app.tasks.get(task.id).lastResult ?? '', /^Falló: Detenido por tu persona/)
  assert.equal(e.app.notifications.list().filter((n) => /Ordenar correos/.test(n.title)).length, 1, 'she hears it once')
  // Settled once: each settling of a failed run writes one error line in the Bitácora (the notice above is said once a day anyway).
  assert.equal(Number(e.app.db.get("SELECT COUNT(*) AS n FROM activity WHERE kind = 'error' AND json_extract(detail, '$.taskId') = ?", task.id)!.n), 1, 'settled once')
  e.app.db.close()
})

test('H5: «Detener» that lands while the round that queued the continuation still runs settles the routine once (A004)', async () => {
  const e = setup()
  e.app.db.setSetting('turn.maxSteps', 4)
  script = () => ({ calls: [{ name: 'task_list', args: {} }] })
  const task = e.app.tasks.create({ agentId: e.agent.id, title: 'Ordenar correos', instructions: 'Ordena los correos', schedule: { type: 'daily', time: '08:00' } })
  // Her «Detener» arrives just as the round at its step ceiling queues its continuation, before that round has ended:
  // the continuation and the round share the routine's callbacks.
  const runtime = e.app.runtime
  const enqueue = runtime.enqueue.bind(runtime)
  runtime.enqueue = (conversationId, item) => {
    const r = enqueue(conversationId, item)
    if (item.input.source === 'continue') runtime.stop(conversationId)
    return r
  }
  await runtime.runTask(e.app.tasks.get(task.id))
  await until(() => !runtime.running().length)
  assert.match(e.app.tasks.get(task.id).lastResult ?? '', /^Falló: Detenido por tu persona/)
  assert.equal(Number(e.app.db.get("SELECT COUNT(*) AS n FROM activity WHERE kind = 'error' AND json_extract(detail, '$.taskId') = ?", task.id)!.n), 1, 'settled once')
  e.app.db.close()
})

test('H5: task_schedule can continue in this very conversation, and its run there is not shown as her message', async () => {
  const e = setup()
  const out = await e.exec('task_schedule', { title: 'Seguir con los correos', instructions: 'Sigue resumiendo los correos que faltan', when: new Date(Date.now() + 3_600_000).toISOString(), en_esta_conversacion: true })
  assert.match(out.content, /Listo/)
  const [task] = e.app.tasks.list()
  assert.equal(task!.originConversationId, e.c.id)
  assert.notEqual(task!.conversationId, e.c.id)
  script = () => ({ text: 'Seguí: ya están los 9.' })
  await e.app.runtime.runTask(task!)
  assert.equal(e.app.conversations.messages(e.c.id).some((m) => m.content.includes('ya están los 9')), false)
  const shown = e.app.conversations.messages(task!.conversationId!)
  assert.equal(shown.at(-1)!.content, 'Seguí: ya están los 9.')
  assert.ok(!shown.some((m) => /\[Tarea programada/.test(m.content)))
  e.app.db.close()
})

// ── H6 · a pending card outlives a restart ──

test('H6: an ask pending when Faro restarts stays on her screen, and her yes after the restart still runs it', async () => {
  const first = setup({ autonomy: 'ask' })
  const r = await first.web.read(PROTON)
  await first.exec('browser_click', { ref: r.save, efecto: 'enviar', para_que: 'Guardar el filtro' })
  const id = first.pending()[0]!.id
  first.app.db.close()
  // An update relaunches Faro (or it crashed).
  const e = setup({ autonomy: 'ask', dir: first.dir })
  ;(e.app.bridge as any).call = first.web.call
  e.app.runtime.recover()
  assert.deepEqual(e.pending().map((a) => a.id), [id])
  e.yes(id)
  await until(() => first.web.clicked.length === 1)
  assert.deepEqual(first.web.clicked, ['Save @ account.proton.me'])
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.approvals.get(id).stepState, 'done')
  e.app.db.close()
})

// ── H7 · what waits for what ──

test('H7: an approved step only waits for earlier asks on the same site; a payment does not wait for an unrelated card (D1)', async () => {
  const e = setup({ autonomy: 'ask' })
  await e.card()
  const p = await e.web.read(PROTON)
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Guardar el filtro' })
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [payment, filter] = e.pending()
  assert.match(payment!.title, /Pagar 34,90/)
  e.yes(payment!.id)
  await until(() => e.app.vault.ledger().some((l) => l.status === 'authorized'))
  assert.equal(e.app.approvals.get(filter!.id).status, 'pending')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('H7: on the same site the order asked is kept, and the waiting step says what it waits for', async () => {
  const e = setup({ autonomy: 'ask' })
  const p = await e.web.read(PROTON)
  const updates: any[] = []
  const off = bus.subscribe((ev: any) => ev.type === 'approval.updated' && updates.push(ev.approval))
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Primero: guardar el filtro' })
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Después: guardar la carpeta' })
  const [second, firstAsk] = e.pending()
  e.yes(second!.id)
  await sleep(30)
  assert.deepEqual(e.web.clicked, [], 'the later one waits for the earlier one on the same page')
  assert.equal((e.app.runtime as any).waitsFor(second!.id), 'Primero: guardar el filtro')
  assert.ok(updates.some((a) => a.id === second!.id && a.waitsFor === 'Primero: guardar el filtro'))
  e.yes(firstAsk!.id)
  await until(() => e.web.clicked.length === 2)
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.approvals.get(second!.id).stepState, 'done')
  off()
  e.app.db.close()
})

test('H7: after a restart, a step she approved that waited behind an earlier ask on the same site still waits for it', async () => {
  const first = setup({ autonomy: 'ask' })
  const p = await first.web.read(PROTON)
  await first.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Primero: guardar el filtro' })
  await first.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Después: guardar la carpeta' })
  const [second, firstAsk] = first.pending()
  first.yes(second!.id)
  await sleep(30)
  assert.deepEqual(first.web.clicked, [])
  first.app.db.close()
  // An update relaunches Faro (or it crashed) before she decides the first one.
  const e = setup({ autonomy: 'ask', dir: first.dir })
  ;(e.app.bridge as any).call = first.web.call
  e.app.runtime.recover()
  await sleep(50)
  assert.deepEqual(first.web.clicked, [], 'the later one does not run before the earlier one is decided')
  assert.equal(e.app.approvals.get(second!.id).stepState, 'asked')
  assert.equal((e.app.runtime as any).waitsFor(second!.id), 'Primero: guardar el filtro')
  e.yes(firstAsk!.id)
  await until(() => first.web.clicked.length === 2)
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.approvals.get(firstAsk!.id).stepState, 'done')
  assert.equal(e.app.approvals.get(second!.id).stepState, 'done')
  e.app.db.close()
})

test('H7: «Detener» withdraws a step she approved that waits behind an earlier ask on the same site: it never runs', async () => {
  const e = setup({ autonomy: 'ask' })
  const p = await e.web.read(PROTON)
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Primero: guardar el filtro' })
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Después: guardar la carpeta' })
  const [second, firstAsk] = e.pending()
  e.yes(second!.id)
  await sleep(30)
  assert.deepEqual(e.web.clicked, [], 'it waits for the earlier one')
  e.app.runtime.stop(e.c.id)
  await sleep(100)
  await until(() => !e.app.runtime.running().length)
  assert.deepEqual(e.web.clicked, [], 'nothing runs after «Detener»')
  assert.equal(e.app.approvals.get(firstAsk!.id).status, 'expired')
  assert.equal(e.app.approvals.get(second!.id).stepState, 'dropped')
  assert.equal((e.app.runtime as any).waitsFor(second!.id), undefined)
  assert.ok(e.visible().some((m) => /^Retiré lo que esperaba tu respuesta: .*«Después: guardar la carpeta»/.test(m)), e.visible().join(' | '))
  const notes = e.app.conversations.messages(e.c.id, { includeHidden: true }).filter((m) => m.hidden).map((m) => m.content).join('\n')
  assert.match(notes, /aprobó «Después: guardar la carpeta», pero no se hizo: detuviste la tarea/)
  e.app.db.close()
})

test('H7: money she approved that could not run within 10 minutes is not run late, and she is told', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  // The conversation is busy (a long turn) when she approves.
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  script = (q) => (/largo/.test(q.messages.at(-1)?.content ?? '') ? { text: 'x', hold: held } : { text: 'ok' })
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  e.app.runtime.send(e.c.id, { text: 'Un trabajo largo', source: 'mac' })
  await until(() => requests.length === 1)
  e.yes(e.pending()[0]!.id)
  await sleep(20)
  // Eleven minutes pass in that turn.
  for (const step of (e.app.runtime as any).open) if (step.decided) step.decided.at -= 11 * 60_000
  release()
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.vault.ledger().length, 0, 'not authorized late')
  assert.ok(e.visible().some((m) => /No hice «Pagar 34,90.€ en decathlon\.es»: lo aprobaste hace más de 10 minutos/.test(m)), e.visible().join(' | '))
  e.app.db.close()
})

// ── H8 · what the agent reads matches the gate ──

test('H8: «cualquier acción» says what it does not cover, tool descriptions are mode-neutral, and a change mid-turn reaches the next step', async () => {
  const e = setup({ autonomy: 'ask' })
  e.app.policy.addRule({ agentId: null, category: '*', tool: '*', conditions: {}, effect: 'allow', note: '' })
  const text = e.app.policy.forAgent(e.agent.id, () => 'Faro')
  assert.match(text, /Permitido sin preguntar: cualquier acción \(no cubre pagos: necesitan una confianza de sitio explícita o una regla de tienda con límite; no cubre lo que toca las claves de tu persona/)
  assert.match(text, /salvo lo que Faro siempre pregunta/)
  const { appleTools } = await import('../src/tools/apple.ts')
  for (const name of ['mail_send', 'shortcuts_run']) assert.doesNotMatch(appleTools.find((t: any) => t.name === name)!.description, /pide aprobación/i, name)
  // She turns on automatic mode while a long turn works: its next step reads it.
  script = (_q, n) => {
    if (n === 1) e.app.db.setSetting('autonomy', 'auto')
    return n <= 2 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'ok' }
  }
  e.app.runtime.send(e.c.id, { text: 'Revisa mis tareas', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 3)
  assert.match(requests[0]!.system, /Modo «Pregúntame antes»/)
  assert.match(requests[1]!.system, /Modo automático/)
  e.app.db.close()
})

// ── H9 · a grant between agents is asked without freezing the turn ──

test('H9: a retired grant request creates no approval or grant even in automatic mode', async () => {
  const e = setup({ autonomy: 'auto' })
  const other = e.app.agents.create({ template: 'specialist', role: 'specialist', name: 'Compras', provider: 'fake-bucle', model: 'm' } as any)
  const t0 = Date.now()
  // What it shares of its memory: between the main agent and a specialist, asking and tasks need no grant (the star).
  const out = await e.exec('agent_grant_request', { agent: other.name, scope: 'memory', mode: 'read', reason: 'Saber qué tienda prefiere' })
  assert.ok(Date.now() - t0 < 1000, 'the turn does not wait')
  assert.match(out.content, /agent_grant_request no está disponible/)
  assert.equal(e.pending().length, 0)
  assert.equal(e.app.broker.grants().length, 0)
  e.app.db.close()
})

// ── H10 · money stays asked for hours ──

test('H10: a payment card lasts hours (checked again when it runs)', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [a] = e.pending()
  assert.ok(Date.parse(a!.expiresAt) - Date.now() > 5 * 3_600_000)
  e.app.approvals.expire(a!.id, 'system')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

// ── H11 · the same send twice ──

test('H11: the same «Confirmar reserva» again is stopped once with what to check; repeating on purpose says why', async () => {
  const e = setup({ autonomy: 'auto' })
  const r = await e.web.read('https://www.thefork.es/r/casa-lola/reserva')
  const press = (para_que: string) => e.exec('browser_click', { ref: r.confirm, efecto: 'enviar', para_que })
  assert.match((await press('Confirmar la reserva')).content, /Ahora en/)
  assert.match((await press('Confirmar la reserva')).content, /Ya hiciste esto a las .*comprueba en la página si llegó/)
  assert.match((await press('Reintentar la confirmación')).content, /Ahora en/, 'told once, a stated repeat goes through')
  assert.equal(e.web.clicked.length, 2)
  e.app.db.close()
})

// A form of several pages with the same button on each one: «Ya hiciste esto a las…» came back on every new page,
// and the agent got past it by declaring «escribir» instead of «enviar».
test('H11: the next question of a test is another send; the same page twice, or an attempt nobody could confirm, is still stopped', async () => {
  const e = setup({ autonomy: 'auto' })
  const QUIZ = 'https://test.ejemplo.com/examen'
  PAGES[QUIZ] = {
    title: 'Examen',
    text: '',
    els: [
      { id: 'option', role: 'radio', tag: 'input', type: 'radio', label: 'Opción B' },
      { id: 'next', role: 'button', tag: 'button', type: 'submit', label: 'Enviar respuesta', submit: true },
    ],
  }
  const question = (n: number) => (PAGES[QUIZ]!.text = `Pregunta ${n} de 6\n¿Cuál es la respuesta número ${n}?`)
  const r = await e.web.read(QUIZ)
  const send = (para_que: string) => e.exec('browser_click', { ref: r.next, efecto: 'enviar', para_que })
  // Choosing an option, declared as moving around the page: nothing that would reset the guard by itself.
  const choose = () => e.exec('browser_click', { ref: r.option, efecto: 'navegar', para_que: 'Elegir la opción B' })
  const sends = () => e.web.clicked.filter((c) => c.startsWith('Enviar respuesta')).length
  for (let n = 1; n <= 4; n++) {
    question(n)
    await choose()
    assert.match((await send(`Enviar la respuesta ${n}`)).content, /Ahora en/, `question ${n} is sent`)
  }
  assert.equal(sends(), 4)
  // The very same send again with nothing chosen in between is stopped once, whatever the page shows by now: a send
  // that went through leaves it changed (a counter, a «Sent»), and what the agent sends is still the same.
  PAGES[QUIZ]!.text += '\nRespuestas enviadas: 4'
  assert.match((await send('Enviar la respuesta 4')).content, /Ya hiciste esto a las .*comprueba en la página si llegó/)
  assert.equal(sends(), 4)
  // An attempt whose result is unknown (the reply was lost after the click) is checked first from any page.
  question(5)
  await choose()
  const call = e.web.call
  ;(e.app.bridge as any).call = async (op: string, p: any) => {
    const out = await call(op, p)
    if (op === 'click') throw new Error('se perdió la respuesta del navegador')
    return out
  }
  assert.match((await send('Enviar la respuesta 5')).content, /No sé si el cambio llegó a hacerse/)
  ;(e.app.bridge as any).call = call
  question(6)
  assert.match((await send('Enviar la respuesta 6')).content, /quedó sin confirmar; puede haberse realizado/)
  assert.equal(sends(), 5)
  delete PAGES[QUIZ]
  e.app.db.close()
})

// A second judge: a harmless click between two identical sends let the second one through, because a send that went
// through nearly always leaves the page reading differently.
test('H11: a button pressed or the page scrolled between two identical sends does not make the second another send; a box ticked does', async () => {
  const e = setup({ autonomy: 'auto' })
  const FORM = 'https://formulario.ejemplo.com/contacto'
  PAGES[FORM] = {
    title: 'Contacto',
    text: 'Escríbenos\nEnviados: 0',
    els: [
      { id: 'details', role: 'button', tag: 'button', label: 'Mostrar detalles' },
      { id: 'copy', role: 'checkbox', tag: 'input', type: 'checkbox', label: 'Enviarme una copia' },
      { id: 'send', role: 'button', tag: 'button', type: 'submit', label: 'Enviar mensaje', submit: true },
    ],
  }
  const r = await e.web.read(FORM)
  const send = () => e.exec('browser_click', { ref: r.send, efecto: 'enviar', para_que: 'Enviar el mensaje' })
  const sends = () => e.web.clicked.filter((c) => c.startsWith('Enviar mensaje')).length
  assert.match((await send()).content, /Ahora en/)
  // It went through, and the page says so; a button that only shows more of it is pressed, and the page is scrolled.
  PAGES[FORM]!.text = 'Escríbenos\nEnviados: 1'
  assert.match((await e.exec('browser_click', { ref: r.details, efecto: 'navegar', para_que: 'Ver los detalles del envío' })).content, /Ahora en/)
  PAGES[FORM]!.text += '\nDetalles: enviado a las 10:02'
  await e.exec('browser_scroll', { direction: 'down' })
  await e.exec('browser_actions', { steps: [{ action: 'click', ref: r.details, efecto: 'navegar', para_que: 'Ocultar los detalles' }, { action: 'scroll', direction: 'up' }] })
  assert.match((await send()).content, /Ya hiciste esto a las .*comprueba en la página si llegó/)
  assert.equal(sends(), 1)
  // A control of the form changed meanwhile (a box ticked, declared as moving around the page): another message.
  assert.match((await e.exec('browser_click', { ref: r.copy, efecto: 'navegar', para_que: 'Pedir una copia' })).content, /Ahora en/)
  PAGES[FORM]!.text += '\nCopia: sí'
  assert.match((await send()).content, /Ahora en/)
  assert.equal(sends(), 2)
  delete PAGES[FORM]
  e.app.db.close()
})

test('H11: what changes a control of the form is typing, a key in a field, choosing a box, a radio or an option; not a button, a link, a field only clicked, a scroll', async () => {
  const els: Record<string, object> = {
    button: { role: 'button', tag: 'button' },
    link: { role: 'link', tag: 'a' },
    field: { role: 'textbox', tag: 'input', type: 'text' },
    radio: { role: 'radio', tag: 'input', type: 'radio' },
    // A box behind its label, as the desktop says it (agent-browser.ts describe), and a custom option.
    label: { role: 'label', tag: 'label', choice: true },
    option: { role: 'option', tag: 'div' },
  }
  let focused: object | undefined
  const ctx: any = { conversationId: 'cnv_h11', signal: new AbortController().signal, app: { bridge: { call: async (op: string, p: any) => (op === 'describe' ? els[p.ref] : op === 'focused' ? focused : op === 'describeAt' ? els.radio : undefined) } } }
  const edits = (name: string, args: object) => editsForm(ctx, { name }, args)
  for (const ref of ['radio', 'label', 'option']) assert.equal(await edits('browser_click', { ref }), true, ref)
  for (const ref of ['button', 'link', 'field', 'gone']) assert.equal(await edits('browser_click', { ref }), false, ref)
  assert.equal(await edits('browser_click', { x: 10, y: 10 }), true, 'a radio pressed by x/y')
  for (const name of ['browser_type', 'browser_select', 'browser_fill_login']) assert.equal(await edits(name, { ref: 'field' }), true, name)
  assert.equal(await edits('browser_upload', { ref: 'button' }), false, 'a chooser-opening button is a click until it selects a file')
  els.file = { tag: 'input', type: 'file', file: true }
  assert.equal(await edits('browser_upload', { ref: 'file' }), true)
  for (const name of ['browser_scroll', 'browser_snapshot', 'browser_back', 'browser_open', 'mac_click']) assert.equal(await edits(name, { ref: 'radio' }), false, name)
  // A key types only where a field has the focus; an arrow chooses only among options.
  for (const key of ['a', 'Shift+A', 'Space', 'Backspace', 'ArrowDown']) assert.equal(await edits('browser_key', { key }), false, `${key} with nothing in focus`)
  focused = els.field
  for (const key of ['a', 'Shift+A', 'Space', 'Backspace']) assert.equal(await edits('browser_key', { key }), true, key)
  for (const key of ['ArrowDown', 'Tab', 'Escape', 'Enter', 'Control+A']) assert.equal(await edits('browser_key', { key }), false, `${key} in a text field`)
  focused = els.radio
  for (const key of ['ArrowDown', 'Space']) assert.equal(await edits('browser_key', { key }), true, `${key} on a radio`)
  // A batch: by its steps.
  assert.equal(await edits('browser_actions', { steps: [{ action: 'click', ref: 'button' }, { action: 'scroll' }, { action: 'hover', ref: 'link' }] }), false)
  assert.equal(await edits('browser_actions', { steps: [{ action: 'click', ref: 'button' }, { action: 'click', ref: 'label' }] }), true)
  assert.equal(await edits('browser_actions', { steps: [{ action: 'wait' }, { action: 'type', ref: 'field', text: 'hola' }] }), true)
})

test('H11: a send is told by its address without what a page changes by itself after the «#»; an app\'s route there stays', () => {
  assert.equal(steadyAddress('https://test.ejemplo.com/examen?id=7#enviadas-3'), 'https://test.ejemplo.com/examen?id=7')
  assert.equal(steadyAddress('https://test.ejemplo.com/examen#:~:text=Enviado'), 'https://test.ejemplo.com/examen')
  for (const route of ['#/inbox/3', '#!/pedidos/9', '#inbox/FMfcgz']) assert.equal(steadyAddress(`https://correo.ejemplo.com/app${route}`), `https://correo.ejemplo.com/app${route}`)
  assert.equal(steadyAddress('no es una dirección'), '')
})

// A tool call written out as text in the model's own markup: her chat showed it and nothing ran
// (providers/spelled-calls.ts reads it on the way, agents/runtime.ts asks again for one it cannot read).
test('a tool call spelled out as text (DSML) runs as a real call, and her chat never shows its markup', async () => {
  const e = setup()
  const shown: string[] = []
  const off = bus.subscribe((ev: any) => ev.type === 'message.delta' && ev.kind === 'text' && shown.push(ev.delta))
  const spelled = ['Voy a mirar tus tareas.\n\n<｜｜DS', 'ML｜｜ calls>\n<｜｜DSML｜｜ invoke name="task_list">\n</｜｜DSML｜｜ in', 'voke>\n</｜｜DSML｜｜ calls>']
  script = (_q, n) => (n === 1 ? { stream: spelled } : { text: 'No tienes tareas programadas.' })
  e.app.runtime.send(e.c.id, { text: '¿Qué tareas tengo?', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 2)
  off()
  const all = e.app.conversations.messages(e.c.id, { includeHidden: true })
  assert.ok(all.some((m) => m.role === 'tool' && m.toolName === 'task_list'), 'the call ran')
  assert.ok(!all.some((m) => m.hidden && m.source === 'continue'), 'a call it could read is not asked for again')
  assert.equal(all.find((m) => m.toolCalls?.length)!.content, 'Voy a mirar tus tareas.')
  assert.equal(shown.join('').trim(), 'Voy a mirar tus tareas.')
  assert.ok(!all.some((m) => /DSML/.test(m.content)))
  assert.equal(e.app.conversations.messages(e.c.id).at(-1)!.content, 'No tienes tareas programadas.')
  e.app.db.close()
})

test('a spelled call that cannot be read is never shown, and is asked for again as a real call (twice a turn at most)', async () => {
  const e = setup()
  const broken = 'Lo miro.\n<｜DSML｜function_calls>\n<｜DSML｜invoke>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'
  script = (_q, n) => (n === 1 ? { text: broken } : n === 2 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'No tienes tareas programadas.' })
  e.app.runtime.send(e.c.id, { text: '¿Qué tareas tengo?', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 3)
  const all = e.app.conversations.messages(e.c.id, { includeHidden: true })
  const note = all.find((m) => m.hidden && m.source === 'continue')
  assert.match(note!.content, /como texto y no se pudo leer: no se ejecutó\. Hazla otra vez como una llamada de herramienta de verdad/)
  assert.ok(all.some((m) => m.role === 'tool' && m.toolName === 'task_list'), 'the call ran once it was a real one')
  assert.ok(!all.some((m) => /DSML/.test(m.content)))
  assert.equal(e.app.conversations.messages(e.c.id).at(-1)!.content, 'No tienes tareas programadas.')
  // A model that keeps writing it is not asked for ever: the turn ends after two tries.
  requests.length = 0
  script = () => ({ text: broken })
  e.app.runtime.send(e.c.id, { text: '¿Y ahora?', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 3)
  await sleep(50)
  assert.equal(requests.length, 3)
  // Next to a call it could read, one it could not: the one read runs, and it is asked for the other after its result.
  requests.length = 0
  const both = '<tool_call>\n{"name": "task_list", "arguments": {}}\n</tool_call>\n<tool_call>\n{"arguments": {}}\n</tool_call>'
  script = (_q, n) => (n === 1 ? { text: both } : { text: 'Hecho.' })
  e.app.runtime.send(e.c.id, { text: '¿Y las de mañana?', source: 'mac' })
  await until(() => !e.app.runtime.running().length && requests.length >= 2)
  const second = requests[1]!.messages
  assert.equal(second.at(-2)!.role, 'tool')
  assert.match(second.at(-1)!.content, /no se pudo leer/)
  e.app.db.close()
})

// 16 Nov review: explaining the markup she saw quotes it, and the quote ran; naming its tag lost the rest of the answer,
// and the model was asked twice for a call it never meant.
test('a reply that quotes the markup she saw, or names its tag, runs nothing, is shown whole and asks for nothing again', async () => {
  const e = setup()
  const markup = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="task_list">\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'
  const replies = [
    ['Es como el modelo escribe una llamada:\n\n```\n', markup, '\n```\n\nNo tienes que hacer nada.'],
    ['Empezaba por `<｜DSML｜function_calls>`: ', 'una llamada escrita como texto. ', 'Ya está corregido.'],
  ]
  for (const stream of replies) {
    requests.length = 0
    const shown: string[] = []
    const off = bus.subscribe((ev: any) => ev.type === 'message.delta' && ev.kind === 'text' && shown.push(ev.delta))
    script = () => ({ stream })
    e.app.runtime.send(e.c.id, { text: `¿Qué es esto que me salió?\n${markup}`, source: 'mac' })
    await until(() => !e.app.runtime.running().length && requests.length >= 1)
    await sleep(50)
    off()
    assert.equal(requests.length, 1)
    const all = e.app.conversations.messages(e.c.id, { includeHidden: true })
    assert.ok(!all.some((m) => m.role === 'tool' || (m.hidden && m.source === 'continue')))
    assert.equal(all.at(-1)!.content, stream.join(''))
    assert.equal(shown.join(''), stream.join(''))
  }
  e.app.db.close()
})

// ── H12 · reading is not acting ──

test('H12: navigating or reading is not «acted»: a task is not marked uncertain, and Stop there is not «puede que llegara a hacerse»', async () => {
  assert.equal(changesOutside({ tier: 1, category: 'browser', effect: 'navegar' }), false)
  assert.equal(changesOutside({ tier: 1, category: 'browser', effect: 'organizar' }), true)
  assert.equal(changesOutside({ tier: 1, category: 'payments', effect: 'navegar' }), true)
  assert.equal(declaredEffect({ steps: [{ action: 'click', efecto: 'navegar' }, { action: 'type' }] }), 'escribir')
  assert.equal(batchTitle({ steps: [{ action: 'click', efecto: 'organizar', para_que: 'Marcar el boletín' }, { action: 'click', efecto: 'organizar', para_que: 'Archivar 3 boletines' }] }, '2 pasos en mail.google.com'), 'Marcar el boletín (2 pasos)')
  const e = setup({ autonomy: 'auto' })
  const marked: string[] = []
  ;(e.app.agentTasks as any).markEffect = (id: string) => marked.push(id)
  const r = await e.web.read(GMAIL)
  await e.exec('browser_click', { ref: r.boletin, efecto: 'navegar', para_que: 'Abrir el correo' }, e.ctx({ task: { id: 'tsk_1', rootId: 'tsk_1', chain: [], depth: 1 } }))
  assert.deepEqual(marked, [])
  await e.exec('browser_click', { ref: r.archive, efecto: 'organizar', para_que: 'Archivar' }, e.ctx({ task: { id: 'tsk_1', rootId: 'tsk_1', chain: [], depth: 1 } }))
  assert.deepEqual(marked, ['tsk_1'])
  // Stop while it only reads: «Detenido», nothing half done.
  const hold = new Promise<void>(() => {})
  ;(e.app.bridge as any).call = async (op: string, p: any) => (op === 'click' ? hold : e.web.call(op, p))
  script = (_q, n) => (n === 1 ? { calls: [{ name: 'browser_click', args: { ref: r.boletin, efecto: 'navegar', para_que: 'Abrir el boletín del coro' } }] } : { text: 'ok' })
  e.app.runtime.send(e.c.id, { text: 'Lee el boletín del coro', source: 'mac' })
  await until(() => requests.length === 1)
  await sleep(50)
  e.app.runtime.stop(e.c.id)
  await until(() => !e.app.runtime.running().length)
  const last = e.app.conversations.messages(e.c.id).at(-1)!
  assert.equal(last.content, 'Detenido')
  e.app.db.close()
})

// ── H14 · Stop says what it withdrew ──

test('H14: «Detener» says which pending asks it withdrew', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  script = () => ({ text: 'x', hold: new Promise(() => {}) })
  e.app.runtime.send(e.c.id, { text: 'Ordena Gmail mientras', source: 'mac' })
  await until(() => requests.length === 1)
  e.app.runtime.stop(e.c.id)
  await until(() => !e.app.runtime.running().length)
  assert.match(e.visible().at(-1)!, /^Detenido\. También retiré: «Pagar 34,90.€ en decathlon\.es»\./)
  e.app.db.close()
})

test('H2/H11 guards keep what she approved apart from what the agent wrote', () => {
  const base = { tool: 'browser_click', category: 'browser_submit' as const, tier: 2 as const, title: 'Guardar el filtro', details: { Sitio: 'proton.me', Elemento: 'Save', 'Por qué te pregunto': 'x' }, domain: 'proton.me' }
  assert.equal(substance(base), substance({ ...base, details: { ...base.details, 'Por qué te pregunto': 'otra razón' } }))
  assert.notEqual(substance(base), substance({ ...base, details: { ...base.details, Elemento: 'Delete account' } }))
  assert.notEqual(substance(base), substance({ ...base, title: 'Guardar otra cosa' }))
})

// ── C7 · Expired and late approvals never freeze the session or execute past expiry ──

test('C7: an expired pending payment approval (even before expireDue ticks or after late decide 409) never freezes retries in this.open', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  const pay = { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' }
  assert.match((await e.exec('payment_authorize', pay)).content, /Le pedí permiso/)
  const first = e.pending()[0]!
  // Simulate Mac sleep / clock passing past expires_at before expireDue ticked.
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', new Date(Date.now() - 5_000).toISOString(), first.id)
  for (const step of (e.app.runtime as any).open) step.expiresAt = Date.now() - 5_000
  // Late approval attempt throws 409 with expired message and leaves no authorization.
  assert.throws(() => e.yes(first.id), /venció/)
  assert.equal(e.app.vault.ledger().length, 0)
  // Immediately retrying (without waiting for background tick) MUST create a fresh card, never saying «Ya está pedido».
  const retry = await e.exec('payment_authorize', pay)
  assert.match(retry.content, /Le pedí permiso/, retry.content)
  assert.doesNotMatch(retry.content, /Ya está pedido/)
  assert.equal(e.pending().length, 1)
  assert.notEqual(e.pending()[0]!.id, first.id)
  // Approving the fresh card works cleanly.
  e.yes(e.pending()[0]!.id)
  await until(() => e.app.vault.ledger().length === 1)
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('C7: an expired pending approval whose timer never fired (Mac sleep before expireDue) is pruned on immediate retry without blocking', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  const pay = { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' }
  assert.match((await e.exec('payment_authorize', pay)).content, /Le pedí permiso/)
  const first = e.pending()[0]!
  // Simulate Mac sleep past expires_at: neither expireDue nor decide() has run yet.
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', new Date(Date.now() - 5_000).toISOString(), first.id)
  for (const step of (e.app.runtime as any).open) step.expiresAt = Date.now() - 5_000
  const retry = await e.exec('payment_authorize', pay)
  assert.match(retry.content, /Le pedí permiso/, retry.content)
  assert.doesNotMatch(retry.content, /Ya está pedido/)
  assert.equal(e.app.approvals.get(first.id).status, 'expired')
  assert.equal(e.pending().length, 1)
  assert.notEqual(e.pending()[0]!.id, first.id)
  e.app.approvals.expire(e.pending()[0]!.id, 'stop')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('C7: an approved money step waiting behind an earlier pending ask is pruned once its 10-minute window or expiresAt passes, without blocking retries', async () => {
  const e = setup({ autonomy: 'ask' })
  await e.card()
  const r = await e.web.read(DECATHLON)
  // First ask on decathlon.es (remains pending)
  await e.exec('browser_click', { ref: r.accept, efecto: 'enviar', para_que: 'Primero: aceptar condiciones' })
  // Second ask on same site (payment_authorize), approved first, waits behind the first ask.
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [secondPay, firstClick] = e.pending()
  e.yes(secondPay!.id)
  await sleep(30)
  assert.ok((e.app.runtime as any).waitsFor(secondPay!.id))
  // Eleven minutes pass while firstClick is still pending: secondPay is now past MONEY_RUN_WINDOW_MS.
  for (const step of (e.app.runtime as any).open) {
    if (step.approvalId === secondPay!.id && step.decided) step.decided.at -= 11 * 60_000
  }
  ;(e.app.runtime as any).pruneExpired(e.c.id)
  assert.equal((e.app.runtime as any).waitsFor(secondPay!.id), undefined, 'expired/late waiting step is cleared from waitsFor')
  assert.equal(e.app.approvals.get(secondPay!.id).stepState, 'dropped')
  assert.equal(e.app.vault.ledger().length, 0, 'late money approval did not execute')
  assert.ok(e.visible().some((m) => /lo aprobaste hace más de 10 minutos/.test(m)), e.visible().join(' | '))
  // Retrying payment_authorize now opens a fresh ask instead of saying «Tu persona ya aprobó...»!
  const retry = await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  assert.match(retry.content, /Le pedí permiso/, retry.content)
  assert.doesNotMatch(retry.content, /ya aprobó/)
  // Clean up remaining pending asks
  e.app.approvals.expire(firstClick!.id, 'stop')
  for (const p of e.pending()) e.app.approvals.expire(p.id, 'stop')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('C7: an approved step in the queue whose approval expiresAt passed (or DB status is expired) never executes in runApproved', async () => {
  const e = setup({ autonomy: 'ask' })
  const p = await e.web.read(PROTON)
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  script = (q) => (/largo/.test(q.messages.at(-1)?.content ?? '') ? { text: 'x', hold: held } : { text: 'ok' })
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Guardar filtro' })
  const [ask] = e.pending()
  e.app.runtime.send(e.c.id, { text: 'Un turno largo', source: 'mac' })
  await until(() => requests.length === 1)
  e.yes(ask!.id)
  await sleep(20)
  // Approval expires while waiting in queue before runApproved pops it.
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), ask!.id)
  for (const step of (e.app.runtime as any).open) step.expiresAt = Date.now() - 1000
  release()
  await until(() => !e.app.runtime.running().length)
  assert.deepEqual(e.web.clicked, [], 'expired approved step MUST NOT execute')
  assert.equal(e.app.approvals.get(ask!.id).stepState, 'dropped')
  assert.ok(e.visible().some((m) => /caducó antes de poder ejecutarse/.test(m)), e.visible().join(' | '))
  e.app.db.close()
})

test('C7: purchase_authorize refuses an expired approval, and a reservation that ran out still spends its purchase rule', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  const { purchaseAuthorize } = await import('../src/tools/purchase.ts')
  const action = await purchaseAuthorize.describe({ what: 'esterilla', max_amount: 40, currency: 'EUR' }, e.ctx())
  const { approval } = e.app.approvals.ask({ agentId: e.agent.id, conversationId: e.c.id, action, tainted: false, timeoutMs: 60_000 })
  e.yes(approval.id)
  // Expire the approval's timestamp before purchase_authorize.run() runs.
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), approval.id)
  await assert.rejects(purchaseAuthorize.run({ what: 'esterilla', max_amount: 40, currency: 'EUR' }, e.ctx({ action, grant: { approvalId: approval.id, ruleId: null } })), /caducó/)
  assert.equal(e.app.policy.rules().length, 0)

  // A valid purchase rule whose reservation ran out still 'authorized': a press that paid may not have been recognized
  // as the pay step (a card saved on the site), so the one purchase stays spent.
  const rule = e.app.policy.addRule({
    agentId: e.agent.id,
    category: 'payments',
    tool: 'payment_authorize',
    effect: 'allow',
    conditions: { purchase: { version: 1, what: 'esterilla', conversationId: e.c.id }, maxAmountCents: 4000, currency: 'EUR' },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    note: 'compra',
  })
  const stale = e.app.vault.authorize({ agentId: e.agent.id, conversationId: e.c.id, approvalId: null, ruleId: rule.id, merchant: 'Decathlon', domain: 'www.decathlon.es', amountCents: 3490, currency: 'EUR', description: 'Esterilla', vaultItem: null })
  e.app.db.run('UPDATE ledger SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), stale.id)
  assert.notEqual(e.app.policy.evaluate(e.agent.id, { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: 'www.decathlon.es', merchant: 'www.decathlon.es', amountCents: 3490, currency: 'EUR' }, true).effect, 'allow')
  e.app.db.close()
})

test('C7: a superseded pending approval adds a silent note instead of waking a misleading «Nadie respondió a tiempo» turn', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [a] = e.pending()
  e.app.approvals.expire(a!.id, 'superseded')
  await sleep(40)
  await until(() => !e.app.runtime.running().length)
  assert.equal(requests.length, 0, 'superseded approval should not wake an LLM turn saying nobody responded')
  const hiddenNotes = e.app.conversations.messages(e.c.id, { includeHidden: true }).filter((m) => m.hidden).map((m) => m.content).join('\n')
  assert.match(hiddenNotes, /reemplazada/)
  assert.doesNotMatch(hiddenNotes, /Nadie respondió/)
  e.app.db.close()
})

test('C7: expireDue() immediately followed synchronously by pruneExpired() preserves follow() («Nadie respondió a tiempo») exactly once', async () => {
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [a] = e.pending()
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', new Date(Date.now() - 5_000).toISOString(), a!.id)
  for (const step of (e.app.runtime as any).open) step.expiresAt = Date.now() - 5_000
  // Exact synchronous sequence in app.ts tick(): expireDue() then pruneExpired() before microtasks flush.
  e.app.approvals.expireDue()
  ;(e.app.runtime as any).pruneExpired()
  await until(() => requests.length === 1)
  await until(() => !e.app.runtime.running().length)
  assert.equal(requests.length, 1, 'follow() must fire exactly once')
  const msgs = requests[0]!.messages.map((m) => m.content).join('\n')
  assert.match(msgs, /Nadie respondió a tiempo/)
  assert.equal(e.app.approvals.get(a!.id).stepState, 'dropped')
  assert.equal((e.app.runtime as any).open.size, 0)
  e.app.db.close()
})

test('C7: synchronous pruneExpired() right after decide(approve/deny) before microtask never drops the decision', async () => {
  // 1. Approve race: decide('approve') followed immediately by pruneExpired() MUST still execute the approved step!
  const e = setup({ autonomy: 'auto' })
  await e.card()
  await e.web.read(DECATHLON)
  await e.exec('payment_authorize', { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' })
  const [a] = e.pending()
  e.yes(a!.id)
  ;(e.app.runtime as any).pruneExpired(e.c.id)
  await until(() => e.app.vault.ledger().length === 1)
  await until(() => !e.app.runtime.running().length)
  assert.equal(e.app.approvals.get(a!.id).stepState, 'done')
  e.app.db.close()

  // 2. Deny race: decide('deny') followed immediately by pruneExpired() MUST still run denial follow-up and block retries!
  const f = setup({ autonomy: 'auto' })
  await f.card()
  await f.web.read(DECATHLON)
  const pay = { merchant: 'Decathlon', amount: 34.9, currency: 'EUR', description: 'Esterilla' }
  await f.exec('payment_authorize', pay)
  const [b] = f.pending()
  f.app.approvals.decide(b!.id, 'deny', { by: 'desktop', strong: true })
  ;(f.app.runtime as any).pruneExpired(f.c.id)
  await until(() => requests.some((q) => /no aprobó/.test(q.messages.map((m) => m.content).join('\n'))))
  await until(() => !f.app.runtime.running().length)
  assert.equal(f.app.approvals.get(b!.id).stepState, 'dropped')
  f.app.db.close()
})

test('C7: carried money approval never exceeds MONEY_RUN_WINDOW_MS from decision time', async () => {
  const e = setup({ autonomy: 'auto' })
  const AMAZON = 'https://www.amazon.es/dp/B0YOGA'
  const r = await e.web.read(AMAZON)
  assert.match((await e.exec('browser_click', { ref: r.buy, efecto: 'navegar', para_que: 'Comprar la esterilla' })).content, /Le pedí permiso/)
  const [a] = e.pending()
  // Navigate away so runApprovedStep sees «la página cambió» and invokes carry() without clicking.
  await e.web.read(PROTON)
  e.yes(a!.id)
  await until(() => requests.some((q) => /aún no lo hice/.test(q.messages.map((m) => m.content).join('\n'))))
  await until(() => !e.app.runtime.running().length)
  assert.deepEqual(e.web.clicked, [])

  // Now test carry() capping when decidedAt was 9m50s ago: until MUST be <= decidedAt + 10 min.
  const decidedAt = Date.now() - (9 * 60_000 + 50_000)
  const fakeStep = {
    approvalId: a!.id,
    title: a!.title,
    action: a!.action,
    args: { ref: r.buy, efecto: 'navegar', para_que: 'Comprar la esterilla' },
    url: AMAZON,
    decided: { status: 'approved', decidedBy: 'desktop', at: decidedAt },
  }
  ;(e.app.runtime as any).carry(e.c.id, fakeStep)
  const carriedList = (e.app.runtime as any).carried.get(e.c.id) ?? []
  assert.equal(carriedList.length, 1)
  assert.ok(carriedList[0].until <= decidedAt + 10 * 60_000 + 50, 'carried money approval must be capped to MONEY_RUN_WINDOW_MS')

  // Even if carried.until were still in the future, takeCarried() MUST reject once decidedAt is > 10 minutes old!
  carriedList[0].until = Date.now() + 60_000
  carriedList[0].decidedAt = Date.now() - 11 * 60_000
  e.app.db.run('UPDATE approvals SET decided_at = ? WHERE id = ?', new Date(Date.now() - 11 * 60_000).toISOString(), a!.id)
  const r2 = await e.web.read(AMAZON)
  const retry = await e.exec('browser_click', { ref: r2.buy, efecto: 'navegar', para_que: 'Comprar la esterilla' })
  assert.match(retry.content, /Le pedí permiso/, 'expired carried money approval must ask again, never reuse old Face ID')
  assert.deepEqual(e.web.clicked, [])
  for (const p of e.pending()) e.app.approvals.expire(p.id, 'stop')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})

test('C7: pruneExpired() prunes expired approved steps already queued in active.queue and malformed expires_at fails closed', async () => {
  const e = setup({ autonomy: 'ask' })
  const p = await e.web.read(PROTON)
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  script = (q) => (/largo/.test(q.messages.at(-1)?.content ?? '') ? { text: 'x', hold: held } : { text: 'ok' })
  await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Guardar filtro' })
  const [ask] = e.pending()
  e.app.runtime.send(e.c.id, { text: 'Un turno largo', source: 'mac' })
  await until(() => requests.length === 1)
  e.yes(ask!.id)
  await sleep(30)
  // Expire while sitting in active.queue (with malformed NaN expires_at to also verify fail-closed!).
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', 'not-a-date', ask!.id)
  for (const step of (e.app.runtime as any).open) step.expiresAt = NaN
  // Immediate retry MUST open a fresh card instead of falsely saying «Tu persona ya aprobó...»!
  const retry = await e.exec('browser_click', { ref: p.save, efecto: 'enviar', para_que: 'Guardar filtro' })
  assert.match(retry.content, /Le pedí permiso/, retry.content)
  assert.doesNotMatch(retry.content, /ya aprobó/)
  assert.equal(e.app.approvals.get(ask!.id).stepState, 'dropped')
  release()
  await until(() => !e.app.runtime.running().length)
  assert.deepEqual(e.web.clicked, [], 'expired queued step MUST NOT execute after turn finishes')

  // Malformed expires_at in purchase_authorize also fails closed!
  const { purchaseAuthorize } = await import('../src/tools/purchase.ts')
  const action = await purchaseAuthorize.describe({ what: 'esterilla', max_amount: 40, currency: 'EUR' }, e.ctx())
  const { approval } = e.app.approvals.ask({ agentId: e.agent.id, conversationId: e.c.id, action, tainted: false, timeoutMs: 60_000 })
  e.yes(approval.id)
  e.app.db.run('UPDATE approvals SET expires_at = ? WHERE id = ?', 'invalid-date', approval.id)
  await assert.rejects(purchaseAuthorize.run({ what: 'esterilla', max_amount: 40, currency: 'EUR' }, e.ctx({ action, grant: { approvalId: approval.id, ruleId: null } })), /caducó/)
  for (const pending of e.pending()) e.app.approvals.expire(pending.id, 'stop')
  await until(() => !e.app.runtime.running().length)
  e.app.db.close()
})
