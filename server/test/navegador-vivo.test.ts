import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

/*
 * «Tomar el control» / «Devolver el control» on the live picture, where it touches the agent's run:
 *  - giving the window back starts the agent again only when a step of its run was turned away because she still
 *    held it, and never after she pressed Stop, after another turn began, or after Faro restarted;
 *  - what the agent owes after her hands were on the page is a reading it really gets: a successful snapshot (or
 *    opening a page). A refused capture, Faro's own check of the total and a reading that failed clear nothing;
 *  - a step waiting for her window ends with its run, however that run ends, and is never sent afterwards;
 *  - she is told once per hold that Faro waits; a step whose reading was turned away says she holds the browser.
 *  - a page the desktop withholds because Faro filled her card into it reaches her apps as that state, not a picture.
 * The desktop is a fake socket that answers like desktop/src/agent-browser.ts; the model is a scripted provider.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { browserTools } = await import('../src/tools/browser.ts')
const { bus } = await import('../src/bus.ts')

const ADMIN = 'a'.repeat(32)
const tokens = { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
let replies = 0

PROVIDERS.push({
  id: 'fake-vivo',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const r = script(req)
    const k = ++replies
    if (r.hold) await r.hold
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `v${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const open: (() => void)[] = []
after(() => open.forEach((close) => close()))

class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  held = new Map<string, string>()
  ids = new Map<string, string>()
  page = { url: 'https://www.tienda.example/checkout', title: 'Pago', documentId: 'checkout-document' }
  text = 'Total EUR 12,00'
  /** What the real desktop answers to a capture of a page that holds Cofre data. */
  refuseScreenshot = false
  failSnapshot = false
  /** She takes the window as soon as this operation has been sent. */
  takeAfter?: string
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    const reply = (result: unknown) => this.emit('message', JSON.stringify({ id: msg.id, result }))
    const fail = (error: string) => this.emit('message', JSON.stringify({ id: msg.id, error }))
    const k = msg.params?.sessionKey
    if (msg.op && msg.op === this.takeAfter) {
      this.takeAfter = undefined
      this.take(k)
    }
    switch (msg.op) {
      case 'take':
        if (!this.held.has(k)) this.take(k)
        return reply({ ok: true, holder: 'person', controlId: this.ids.get(k) })
      case 'handback':
        if (this.held.has(k)) this.handBack(k)
        return reply({ ok: true, holder: 'agent', controlId: msg.params.controlId })
      case 'location':
        return reply(this.page)
      case 'text':
        return reply({ text: this.text })
      case 'describe':
        return reply({ ref: msg.params.ref, role: 'button', tag: 'button', label: 'Pagar', submit: true, sensitive: false, url: this.page.url })
      case 'snapshot':
        return this.failSnapshot ? fail('La página no respondió') : reply({ ...this.page, text: this.text, elements: '[e1] button "Pagar"' })
      case 'screenshot':
        return this.refuseScreenshot ? fail('No hago capturas de una página con datos del cofre; usa browser_snapshot') : reply({ mime: 'image/jpeg', data: 'AAAA', url: this.page.url })
      default:
        if (msg.id) reply({ ok: true, ...this.page })
    }
  }
  close() {}
  take(sessionKey: string) {
    this.held.set(sessionKey, 'person')
    this.ids.set(sessionKey, randomUUID())
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, controlId: this.ids.get(sessionKey), holder: 'person', reason: 'person' }))
  }
  handBack(sessionKey: string) {
    this.held.delete(sessionKey)
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, controlId: this.ids.get(sessionKey), holder: 'agent', how: 'done', source: 'live', reason: 'person' }))
  }
  sync() {
    this.emit('message', JSON.stringify({ type: 'controls', sessions: [...this.held].map(([sessionKey, reason]) => ({ sessionKey, controlId: this.ids.get(sessionKey), reason })) }))
  }
  ops(op: string) {
    return this.sent.filter((m) => m.op === op)
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

async function boot(dir: string, desktop = new FakeDesktop()) {
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-vivo', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const auth = new Auth(app.db, tokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  app.bridge.attach(desktop as any)
  const main = app.agents.main() ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-vivo', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-vivo', model: 'm', reasoning: 'off' } as any)
  const agent = app.agents.get(main.id)
  // The continuation a give-back starts, as the runtime would be asked for it (its own turn is not run here).
  const resumed: { conversationId: string; text: string }[] = []
  app.runtime.resume = ((conversationId: string, text: string) => void resumed.push({ conversationId, text })) as any
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: body !== undefined ? JSON.stringify(body) : undefined })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const giveBack = async (conv: string) => {
    const r = await call('POST', `/api/browser/${conv}/return`, { controlId: app.bridge.control(conv)?.controlId })
    assert.equal(r.status, 200)
    await tick()
  }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    server.close()
    app.db.close()
  }
  open.push(close)
  return { app, agent, desktop, call, giveBack, resumed, close }
}

async function setup() {
  script = () => ({ text: 'ok' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-vivo-'))
  open.push(() => rmSync(dir, { recursive: true, force: true }))
  const booted = await boot(dir)
  return { ...booted, dir, conv: booted.app.conversations.create(booted.agent.id).id }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await tick(5)
  }
}

/** A turn under way (the model is thinking) until `finish` lets it answer. */
async function thinkingRun(app: Awaited<ReturnType<typeof setup>>['app'], conv: string) {
  let finish!: () => void
  const hold = new Promise<void>((r) => (finish = r))
  script = () => ({ text: 'Listo.', hold })
  app.runtime.send(conv, { text: 'Compra el libro', source: 'mac' })
  await until(() => app.runtime.isRunning(conv))
  return finish
}

const STILL_HERS = /sigue con él[^]*termina tu turno/
const READ_AGAIN = /ya lo devolvió[^]*browser_snapshot antes de actuar/
const tool = (name: string) => browserTools.find((t) => t.name === name)! as any

// ── When giving it back starts the agent again ──

test('Stop while she holds a window she took: giving it back afterwards continues nothing', async () => {
  const { app, conv, call, giveBack, resumed } = await setup()
  // The run is under way when she takes it.
  const finish = await thinkingRun(app, conv)
  await call('POST', `/api/browser/${conv}/take`)
  assert.deepEqual((await call('POST', `/api/conversations/${conv}/stop`)).json, { stopped: true })
  finish()
  await until(() => !app.runtime.isRunning(conv))
  assert.equal(app.bridge.isHeld(conv), true, 'the window stays hers')
  await giveBack(conv)
  assert.equal(resumed.length, 0)
})

test('she takes it mid-run and the turn ends by itself, no step turned away: giving it back continues nothing', async () => {
  const { app, conv, call, giveBack, resumed } = await setup()
  const finish = await thinkingRun(app, conv)
  await call('POST', `/api/browser/${conv}/take`)
  finish()
  await until(() => !app.runtime.isRunning(conv))
  await giveBack(conv)
  assert.equal(resumed.length, 0)
})

test('a step that waited too long for her window is turned away: giving it back continues the agent, once', async () => {
  const { app, desktop, conv, call, giveBack, resumed } = await setup()
  app.bridge.holdWaitMs = 40
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  // The same turn tries again: it hears it at once instead of waiting a second time.
  app.bridge.holdWaitMs = 60_000
  const before = Date.now()
  await assert.rejects(app.bridge.call('click', { sessionKey: conv, ref: 'e1' }), STILL_HERS)
  assert.ok(Date.now() - before < 1000, 'no second wait in the same turn')
  assert.equal(desktop.ops('snapshot').length + desktop.ops('click').length, 0)
  await giveBack(conv)
  assert.equal(resumed.length, 1)
  assert.match(resumed[0]!.text, /lee la página con browser_snapshot antes de actuar/)
})

test('a step was turned away and then she pressed Stop: giving it back continues nothing', async () => {
  const { app, conv, call, giveBack, resumed } = await setup()
  app.bridge.holdWaitMs = 40
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  await call('POST', `/api/conversations/${conv}/stop`)
  await giveBack(conv)
  assert.equal(resumed.length, 0)
})

test('a step was turned away and then another turn began: the earlier one is not continued behind it', async () => {
  const { app, conv, call, giveBack, resumed } = await setup()
  app.bridge.holdWaitMs = 40
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  // She writes something else while she still holds the window: a turn of its own, which never touches the browser.
  app.runtime.send(conv, { text: 'Otra cosa: ¿qué hora es?', source: 'mac' })
  await until(() => !app.runtime.isRunning(conv))
  await giveBack(conv)
  assert.equal(resumed.length, 0)
})

test('Faro restarted while she held the window: giving it back continues nothing', async () => {
  const { app, desktop, conv, call, dir, close } = await setup()
  app.bridge.holdWaitMs = 40
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  close()
  // A new server over the same data; the desktop says which windows are still held.
  const again = new FakeDesktop()
  again.held.set(conv, 'person')
  again.ids.set(conv, desktop.ids.get(conv)!)
  const next = await boot(dir, again)
  again.sync()
  await tick()
  assert.equal(next.app.bridge.isHeld(conv), true)
  await next.giveBack(conv)
  assert.equal(next.resumed.length, 0)
})

// ── The reading owed after her hands were on the page ──

test('only a reading the agent really gets clears «read the page again»', async () => {
  const { app, desktop, conv, call, giveBack } = await setup()
  await call('POST', `/api/browser/${conv}/take`)
  await giveBack(conv)
  const click = () => app.bridge.call('click', { sessionKey: conv, ref: 'e1' })
  await assert.rejects(click(), READ_AGAIN)
  // A capture is not that reading (and the desktop refuses it on a page with Cofre data): it is not even sent.
  desktop.refuseScreenshot = true
  await assert.rejects(app.bridge.call('screenshot', { sessionKey: conv }), READ_AGAIN)
  await assert.rejects(app.bridge.call('find', { sessionKey: conv, text: 'Total' }), READ_AGAIN)
  assert.equal(desktop.ops('screenshot').length + desktop.ops('find').length, 0)
  await assert.rejects(click(), READ_AGAIN)
  // Faro's own check of the page (the total before a payment) goes through, and is not that reading either.
  assert.equal((await app.bridge.call('text', { sessionKey: conv })).text, 'Total EUR 12,00')
  await assert.rejects(click(), READ_AGAIN)
  // An approved step's page opened again is seen by no model: refused like any other step, clearing nothing.
  await assert.rejects(app.bridge.call('open', { sessionKey: conv, url: 'https://www.tienda.example/' }, { unseen: true }), READ_AGAIN)
  assert.equal(desktop.ops('open').length, 0)
  // A reading that failed leaves the page as unknown as it was.
  desktop.failSnapshot = true
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), /no respondió/)
  await assert.rejects(click(), READ_AGAIN)
  assert.equal(desktop.ops('click').length, 0)
  // The reading that arrives is the one that counts.
  desktop.failSnapshot = false
  await app.bridge.call('snapshot', { sessionKey: conv })
  await click()
  assert.equal(desktop.ops('click').length, 1)
})

test('after she drove a checkout, a payment authorized under her rule cannot be followed by a click on what the agent knew from before', async () => {
  const { app, agent, desktop, conv, call, giveBack } = await setup()
  await app.vault.addCard({ number: '4242424242424242', expMonth: '12', expYear: '2031', cvc: '123', name: 'Lupe', agents: [agent.id] })
  const rule = app.policy.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', conditions: { domain: 'tienda.example', paymentTrust: { version: 1, source: 'settings', instruction: 'Confío en tienda.example para mis compras.' } }, effect: 'allow', note: '' })
  const ctx: any = { app, agent, conversationId: conv, runId: 'run_vivo', signal: new AbortController().signal, depth: 0, tainted: false }
  await call('POST', `/api/browser/${conv}/take`)
  await giveBack(conv)
  // The authorization is reserved on a page whose total line says that amount: Faro's own check, read from the page as it is.
  const args = { merchant: 'Tienda', amount: 12, currency: 'EUR', description: 'Libro' }
  const action = await tool('payment_authorize').describe(args, ctx)
  const authorized = await tool('payment_authorize').run(args, { ...ctx, action, grant: { approvalId: null, ruleId: rule.id } })
  assert.match(authorized.content, /Autorizado/)
  // Read twice: for the card (the page's own total next to the agent's amount) and to check it before reserving.
  assert.equal(desktop.ops('text').length, 2, 'the total was checked on the page')
  // «Pagar» by the reference from before she took the window: refused until the agent has read the page.
  const pay = { ref: 'e1', efecto: 'pagar', para_que: 'Pagar el pedido' }
  await assert.rejects(tool('browser_click').describe(pay, ctx), READ_AGAIN)
  assert.equal(desktop.ops('describe').length + desktop.ops('click').length, 0)
  await tool('browser_snapshot').run({}, ctx)
  const click = await tool('browser_click').describe(pay, ctx)
  assert.equal(click.paymentAuthorization, app.vault.activeAuthorization(agent.id, conv, 'tienda.example')!.id)
})

// ── A step waiting for her window ends with its run ──

/** A turn whose first step reads the page, started while she holds the window: the step waits for her. */
async function waitingRun(env: Awaited<ReturnType<typeof setup>>) {
  const { app, conv, call } = env
  script = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'Hecho.' } : { calls: [{ name: 'browser_snapshot', args: {} }] })
  await call('POST', `/api/browser/${conv}/take`)
  app.runtime.send(conv, { text: 'Lee la página', source: 'mac' })
  await until(() => replies > 0 && app.runtime.isRunning(conv))
  await tick(60)
  assert.equal(env.desktop.ops('snapshot').length, 0, 'the step waits for her')
}

/** She gives it back after the run ended: the step that waited is not sent, and the page is still unread. */
async function nothingSentAfter(env: Awaited<ReturnType<typeof setup>>) {
  const { app, desktop, conv } = env
  desktop.handBack(conv)
  await tick(60)
  assert.equal(desktop.ops('snapshot').length, 0, 'a run that ended sends nothing to the window')
  await assert.rejects(app.bridge.call('click', { sessionKey: conv, ref: 'e1' }), READ_AGAIN)
}

test('a run stopped from anywhere while its step waits for her window: the step is never sent', async () => {
  const env = await setup()
  replies = 0
  await waitingRun(env)
  // What the privacy gate, a finance review or a dropped routine call: not the Stop route.
  env.app.runtime.stop(env.conv)
  await until(() => !env.app.runtime.isRunning(env.conv))
  await nothingSentAfter(env)
  assert.equal(env.resumed.length, 0)
})

test('pausing Faro while a step waits for her window: the step is never sent', async () => {
  const env = await setup()
  replies = 0
  await waitingRun(env)
  assert.equal((await env.call('POST', '/api/pause', { paused: true })).status, 200)
  await until(() => !env.app.runtime.isRunning(env.conv))
  await nothingSentAfter(env)
})

test('deleting the conversation while a step waits for her window: the step is never sent', async () => {
  const env = await setup()
  replies = 0
  await waitingRun(env)
  assert.equal((await env.call('DELETE', `/api/conversations/${env.conv}`)).status, 200)
  await until(() => !env.app.runtime.isRunning(env.conv))
  await nothingSentAfter(env)
  assert.equal(env.resumed.length, 0)
})

test('a step that reaches its time limit while it waits for her window is never sent', async () => {
  const env = await setup()
  replies = 0
  env.app.db.setSetting('tools.timeoutMs', 80)
  await waitingRun(env)
  await until(() => !env.app.runtime.isRunning(env.conv))
  await nothingSentAfter(env)
})

// ── What she and the agent are told ──

test('she is told once per hold that Faro waits for the browser, and the notice leaves when she gives it back', async () => {
  const { app, conv, call, giveBack } = await setup()
  const notices = () => app.db.all<{ title: string; body: string; read: number }>('SELECT title, body, read FROM notifications WHERE thread = ? ORDER BY created_at', `browser:${conv}`)
  app.bridge.holdWaitMs = 30
  await call('POST', `/api/browser/${conv}/take`)
  assert.equal(notices().length, 0, 'taking it tells her nothing')
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  await assert.rejects(app.bridge.call('click', { sessionKey: conv, ref: 'e1' }), STILL_HERS)
  // Another turn, whose step waits and is turned away again: still the same hold.
  app.bridge.turnStarted(conv)
  await assert.rejects(app.bridge.call('scroll', { sessionKey: conv, direction: 'down' }), STILL_HERS)
  assert.deepEqual(notices().map((n) => [n.title, n.body, n.read]), [['Tienes el control del navegador', 'Faro espera a que se lo devuelvas para seguir.', 0]])
  await giveBack(conv)
  assert.deepEqual(notices().map((n) => n.read), [1])
  // A new hold is told again.
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), STILL_HERS)
  assert.equal(notices().length, 2)
})

test('she takes the window right after a step was sent: the step ends saying she holds the browser, and the next one hears it at once', async () => {
  const { app, agent, desktop, conv } = await setup()
  app.bridge.holdWaitMs = 40
  const ctx: any = { app, agent, conversationId: conv, runId: 'run_vivo', signal: new AbortController().signal, depth: 0, tainted: false }
  desktop.takeAfter = 'back'
  await assert.rejects(tool('browser_back').run({}, ctx), STILL_HERS)
  assert.equal(desktop.ops('back').length, 1)
  app.bridge.holdWaitMs = 60_000
  const before = Date.now()
  await assert.rejects(tool('browser_scroll').run({ direction: 'down' }, ctx), STILL_HERS)
  assert.ok(Date.now() - before < 1000)
  assert.equal(desktop.ops('scroll').length, 0)
})

test('a page withheld for her card reaches the apps watching it as that state and its one code', async () => {
  const { app, desktop, conv } = await setup()
  const streams: any[] = []
  const off = bus.subscribe((e: any) => e.type === 'browser.stream' && e.sessionKey === conv && streams.push(e))
  open.push(off)
  const say = (state: string, code?: string) => desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state, code }))
  // Nobody watches: nothing is published.
  say('withheld', 'card_data')
  assert.equal(streams.length, 0)
  app.bridge.watch(conv, true)
  say('withheld', 'something else the desktop said')
  say('made-up')
  assert.deepEqual(streams.map((e) => [e.state, e.code]), [['withheld', 'card_data']])
})

test('a window its own page closed reaches the apps watching it as «unavailable» with that code; any other reason stays «no_session»', async () => {
  const { app, desktop, conv } = await setup()
  const streams: any[] = []
  const off = bus.subscribe((e: any) => e.type === 'browser.stream' && e.sessionKey === conv && streams.push(e))
  open.push(off)
  app.bridge.watch(conv, true)
  const say = (code?: string) => desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'unavailable', code, url: 'https://shop.example/checkout' }))
  say('page_closed')
  say('no_session')
  say('something else the desktop said')
  say()
  assert.deepEqual(streams.map((e) => [e.state, e.code]), [['unavailable', 'page_closed'], ['unavailable', 'no_session'], ['unavailable', 'no_session'], ['unavailable', 'no_session']])
  assert.ok(!JSON.stringify(streams).includes('shop.example'), 'no address travels in a status')
})

test('a picture of a pop-up says whose pop-up it is, and a page whose pop-up Faro refused says that; nothing else the desktop said about it travels', async () => {
  const { desktop, conv } = await setup()
  const frames: any[] = []
  const off = bus.subscribe((e: any) => e.type === 'browser.frame' && e.sessionKey === conv && frames.push(e))
  open.push(off)
  const frame = (extra: Record<string, unknown>) => desktop.emit('message', JSON.stringify({ type: 'frame', sessionKey: conv, url: 'https://accounts.example/login', title: 'Sign in', mime: 'image/jpeg', data: 'AAAA', ...extra }))
  frame({ popup: { opener: 'Shop.Example', address: 'https://accounts.example/login?secret=1' } })
  frame({ popup: { refused: true, why: 'http://192.168.1.1/' } })
  frame({})
  // Not a host, not an object, a refusal that is not exactly `true`: no note at all.
  for (const popup of [{ opener: 'shop.example/<b>' }, { opener: 7 }, 'shop.example', { refused: 'yes' }, null]) frame({ popup })
  // A private surface (Proton Pass) is nobody's pop-up.
  frame({ private: true, surfaceId: 'pass-1', popup: { opener: 'shop.example' } })
  assert.deepEqual(frames.map((f) => f.popup), [{ opener: 'shop.example' }, { refused: true }, undefined, undefined, undefined, undefined, undefined, undefined, undefined])
  assert.ok(!JSON.stringify(frames.map((f) => f.popup)).includes('secret') && !JSON.stringify(frames.map((f) => f.popup)).includes('192.168'))
})

test('a page Faro refused reaches the apps watching it as «withheld» with its own code, and nothing else the desktop said', async () => {
  const { app, desktop, conv } = await setup()
  const streams: any[] = []
  const off = bus.subscribe((e: any) => e.type === 'browser.stream' && e.sessionKey === conv && streams.push(e))
  open.push(off)
  app.bridge.watch(conv, true)
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'withheld', code: 'private_page', url: 'http://192.168.1.1/admin' }))
  assert.deepEqual(streams.map((e) => [e.state, e.code]), [['withheld', 'private_page']])
  assert.ok(!JSON.stringify(streams).includes('192.168'), 'no address travels in a status')
})
