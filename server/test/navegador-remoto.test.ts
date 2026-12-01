import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { Tool } from '../src/tools/types.ts'

/*
 * «Te toca» from the iPhone (the browser handoff, end to end on the server):
 *  - who holds an agent's window has one source of truth, the server, mirrored from the desktop and sent again to
 *    every app that connects (/api/state), so a handback a phone missed never leaves «necesita tu acceso» showing;
 *  - every way a handoff ends clears it: «Listo, sigue», Stop, the wait running out, Faro restarting, a second
 *    handoff, the window closing, the desktop's socket dropping;
 *  - «Listo, sigue» with nobody waiting any more (timed out, restarted) still lets the agent continue;
 *  - the person's taps and keys reach the desktop only while she holds that window, within limits, and never the bus.
 * The desktop is a fake socket that answers like desktop/src/agent-browser.ts.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')
const { BrowserBridge } = await import('../src/services/bridge.ts')
const { browserTools } = await import('../src/tools/browser.ts')
const { bus } = await import('../src/bus.ts')

const ADMIN = 'a'.repeat(32)
const BRIDGE = 'b'.repeat(32)
const tokens = { admin: ADMIN, strong: 's'.repeat(32), bridge: BRIDGE }

const open: (() => void)[] = []
after(() => open.forEach((close) => close()))

/** The desktop app's side of the bridge: holds windows, answers ops, and can drop and come back. */
class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  /** Windows the person holds, with why. */
  held = new Map<string, string>()
  ids = new Map<string, string>()
  lease(key: string) { if (!this.ids.has(key)) this.ids.set(key, randomUUID()); return this.ids.get(key)! }
  page = { url: 'https://web.telegram.org/k/', title: 'Telegram Web', documentId: 'telegram-document' }
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    const reply = (result: unknown) => this.emit('message', JSON.stringify({ id: msg.id, result }))
    const k = msg.params?.sessionKey
    switch (msg.op) {
      case 'takeover':
      case 'take':
        if (!this.held.has(k)) {
          const reason = msg.op === 'takeover' ? 'handoff' : 'person'
          this.held.set(k, reason)
          this.ids.set(k, randomUUID())
          this.emit('message', JSON.stringify({ type: 'control', sessionKey: k, controlId: this.lease(k), holder: 'person', reason }))
        }
        return reply({ ok: true, holder: 'person', controlId: this.lease(k) })
      case 'handback':
      case 'release':
        if (this.held.has(k)) this.handBack(k, msg.op === 'handback' ? 'done' : 'released')
        return reply({ ok: true, holder: 'agent', controlId: msg.params.controlId })
      case 'location':
        return reply(this.page)
      case 'snapshot':
        return reply({ ...this.page, text: 'Chats\nSaved Messages', elements: '[e1] searchbox "Search"' })
      default:
        if (msg.id) reply({ ok: true })
    }
  }
  close() {}
  /** She gives it back from the conversation, or the window goes. */
  handBack(sessionKey: string, how: 'done' | 'released' | 'gone' = 'done') {
    const reason = this.held.get(sessionKey)
    this.held.delete(sessionKey)
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, controlId: this.lease(sessionKey), holder: 'agent', how, source: how === 'done' ? 'live' : how === 'released' ? 'release' : 'destroyed', reason }))
  }
  /** She took it herself from the live picture (the desktop's side of a take). */
  touch(sessionKey: string) {
    this.held.set(sessionKey, 'person')
    this.ids.set(sessionKey, randomUUID())
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, controlId: this.lease(sessionKey), holder: 'person', reason: 'person' }))
  }
  /** What a desktop says as soon as it is connected (again): the windows still held. */
  sync() {
    this.emit('message', JSON.stringify({ type: 'controls', sessions: [...this.held].map(([sessionKey, reason]) => ({ sessionKey, controlId: this.lease(sessionKey), reason })) }))
  }
  ops(op: string) {
    return this.sent.filter((m) => m.op === op)
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-remoto-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const sockets = attachSockets(server, app, auth, { authWindowMs: 2000 })
  const port = await listen(server)
  const desktop = new FakeDesktop()
  app.bridge.attach(desktop as any)
  const agent = app.agents.main() ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-remoto', model: 'm', reasoning: 'off' } as any)
  const conv = app.conversations.create(agent.id).id
  const resumed: { conversationId: string; text: string }[] = []
  app.runtime.resume = ((conversationId: string, text: string) => void resumed.push({ conversationId, text })) as any
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const close = () => {
    sockets.close()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(close)
  return { app, desktop, conv, agent, call, port, resumed }
}

const handoff = browserTools.find((t) => t.name === 'browser_handoff') as unknown as Tool<{ reason: string }>

function toolCtx(app: any, conversationId: string, signal = new AbortController().signal) {
  // «Pregúntame antes»: there the agent hands the window over for any reason (in «Automático» only for a code, a
  // CAPTCHA, her fingerprint or her own request: whole-mac.ts checkHandoff). These tests are about how a handoff ends.
  app.db.setSetting('autonomy', 'ask')
  return {
    app,
    agent: { id: app.agents.main()!.id, name: 'Faro' },
    conversationId,
    signal,
    action: { domain: 'web.telegram.org', details: {} },
    tainted: false,
  } as any
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

/** What a phone that connects now is told about this window (the same list /api/state carries). */
async function shown(call: Awaited<ReturnType<typeof setup>>['call'], conv: string) {
  const state = await call('GET', '/api/state')
  return (state.json.browser.control as any[]).find((c) => c.sessionKey === conv)
}

// ── The stuck cases ──

test('stuck: a handback the phone missed while it was away is not shown as still pending', async () => {
  const { app, desktop, conv, call } = await setup()
  const run = handoff.run({ reason: 'Escanea el código QR con Telegram' }, toolCtx(app, conv))
  await tick()
  const during = await shown(call, conv)
  assert.ok(during, 'a phone connecting during the handoff sees it')
  assert.equal(during.waiting, true)
  assert.equal(during.reason, 'handoff')
  assert.equal(during.why, 'Escanea el código QR con Telegram')
  assert.equal(during.site, 'web.telegram.org')
  // The phone is away (no socket) when she gives it back on the Mac…
  desktop.handBack(conv, 'done')
  await run
  // …and when it connects again, it is told nothing is pending.
  assert.equal(await shown(call, conv), undefined)
})

test('stuck: Stop ends the handoff (the window goes back), never leaving «te toca»', async () => {
  const { app, desktop, conv, call } = await setup()
  const stop = new AbortController()
  const run = handoff.run({ reason: 'Inicia sesión' }, toolCtx(app, conv, stop.signal)).catch((e) => e)
  await tick()
  assert.equal((await shown(call, conv))?.waiting, true)
  // «Detener» in the chat (the runtime aborts the call; the route ends the handoff).
  stop.abort(new Error('Detenido por tu persona'))
  await call('POST', `/api/conversations/${conv}/stop`)
  await run
  assert.equal(desktop.ops('release').length, 1, 'the desktop is told to take the window back')
  assert.equal(app.bridge.isHeld(conv), false)
  assert.equal(await shown(call, conv), undefined)
})

test('stuck: the wait running out leaves her the window, not «te toca», and «Listo, sigue» later continues the agent', async () => {
  const { app, desktop, conv, call, resumed } = await setup()
  app.db.setSetting('tools.timeoutMs', 15_000) // the shortest wait: 30 s floor is too long for a test
  const short = { ...toolCtx(app, conv) }
  // A wait that runs out at once.
  const realWait = app.bridge.waitForHandback.bind(app.bridge)
  app.bridge.waitForHandback = (k: string, _ms: number, s?: AbortSignal, controlId?: string) => realWait(k, 20, s, controlId)
  const r = await handoff.run({ reason: 'Escribe el código' }, short)
  assert.match(r.content, /todavía lo tiene[\s\S]*Termina tu turno/)
  assert.equal(r.endTurn, true, 'the turn ends: her «Listo, sigue» continues it later')
  const after = await shown(call, conv)
  assert.ok(after, 'she still holds the window')
  assert.equal(after.waiting, false, 'nobody waits any more: no «te toca»')
  // She finishes and presses «Listo, sigue» from the phone.
  const back = await call('POST', `/api/browser/${conv}/return`, { controlId: app.bridge.control(conv)?.controlId })
  assert.equal(back.status, 200)
  assert.equal(desktop.ops('handback').length, 1)
  await tick()
  assert.equal(await shown(call, conv), undefined)
  assert.equal(resumed.length, 1, 'the agent continues from where she left it')
  assert.equal(resumed[0]!.conversationId, conv)
  assert.match(resumed[0]!.text, /Listo, sigue|devolvió/)
})

test('stuck: Faro restarting during a handoff — the new server learns the window is still hers, and her «Listo, sigue» continues', async () => {
  const { app, conv, call, resumed } = await setup()
  // The previous server process handed the window over; this one starts knowing nothing.
  const desktop = new FakeDesktop()
  desktop.held.set(conv, 'handoff')
  app.bridge.attach(desktop as any)
  desktop.sync()
  await tick()
  assert.equal(app.bridge.isHeld(conv), true, 'the agent may not drive a window she holds')
  const seen = await shown(call, conv)
  assert.equal(seen?.reason, 'handoff')
  assert.equal(seen?.waiting, false, 'nobody waits in this process')
  // She presses «Listo, sigue» in the conversation.
  desktop.handBack(conv, 'done')
  await tick()
  assert.equal(await shown(call, conv), undefined)
  assert.equal(resumed.length, 1)
})

test('stuck: a handback made while the desktop was disconnected arrives when it reconnects', async () => {
  const { app, conv, call, resumed } = await setup()
  const desktop = new FakeDesktop()
  app.bridge.attach(desktop as any)
  // She took the window and kept it until a step of the run gave up waiting: giving it back continues the agent.
  app.bridge.holdWaitMs = 20
  desktop.touch(conv)
  await tick()
  assert.equal((await shown(call, conv))?.reason, 'person')
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), /sigue con él/)
  // The socket drops (a blip, the server restarting): the server cannot tell who holds what any more…
  desktop.emit('close')
  // …she gives it back meanwhile; the desktop keeps that and says it first when it is connected again.
  const again = new FakeDesktop()
  app.bridge.attach(again as any)
  again.emit('message', JSON.stringify({ type: 'control', sessionKey: conv, controlId: desktop.lease(conv), holder: 'agent', how: 'done', source: 'live', reason: 'person' }))
  again.sync()
  await tick()
  assert.equal(await shown(call, conv), undefined)
  assert.equal(resumed.length, 1, 'a step of the run had been turned away: it continues')
})

test('stuck: the desktop socket dropping does not lose a window she still holds', async () => {
  const { app, conv, call } = await setup()
  const desktop = new FakeDesktop()
  app.bridge.attach(desktop as any)
  desktop.touch(conv)
  await tick()
  desktop.emit('close')
  assert.equal(await shown(call, conv), undefined, 'no desktop, nothing to give back')
  const again = new FakeDesktop()
  again.held.set(conv, 'person')
  app.bridge.attach(again as any)
  again.sync()
  await tick()
  assert.equal((await shown(call, conv))?.reason, 'person', 'back as soon as the desktop is')
  assert.equal(app.bridge.isHeld(conv), true)
})

test('stuck: a second handoff on a window she already holds becomes the agent waiting on her, with one notice', async () => {
  const { app, desktop, conv, call } = await setup()
  desktop.touch(conv)
  await tick()
  const first = handoff.run({ reason: 'Inicia sesión en Telegram' }, toolCtx(app, conv))
  await tick()
  const seen = await shown(call, conv)
  assert.equal(seen?.reason, 'handoff')
  assert.equal(seen?.waiting, true)
  assert.equal(seen?.why, 'Inicia sesión en Telegram')
  desktop.handBack(conv)
  await first
  // Again, on the same window.
  const second = handoff.run({ reason: 'Escribe el código que te llegó' }, toolCtx(app, conv))
  await tick()
  assert.equal((await shown(call, conv))?.why, 'Escribe el código que te llegó')
  const unread = app.db.all<{ id: string }>("SELECT id FROM notifications WHERE thread = ? AND read = 0", `browser:${conv}`)
  assert.equal(unread.length, 1, 'only the live notice stays on her phone')
  desktop.handBack(conv)
  await second
  assert.equal(app.db.all("SELECT id FROM notifications WHERE thread = ? AND read = 0", `browser:${conv}`).length, 0, 'gone once she gave it back')
})

test('stuck: the window closing while she holds it ends the handoff', async () => {
  const { app, desktop, conv, call } = await setup()
  const run = handoff.run({ reason: 'Inicia sesión' }, toolCtx(app, conv))
  await tick()
  desktop.handBack(conv, 'gone')
  const r = await run
  assert.match(r.content, /ventana.*cerr/i)
  assert.equal(await shown(call, conv), undefined)
})

// ── «Listo, sigue» ──

test('«Listo, sigue» from the phone: the waiting agent gets the page as she left it', async () => {
  const { app, desktop, conv, call, resumed } = await setup()
  const run = handoff.run({ reason: 'Escanea el código QR' }, toolCtx(app, conv))
  await tick()
  const notice = app.db.get<{ title: string; body: string; thread: string }>('SELECT title, body, thread FROM notifications ORDER BY created_at DESC LIMIT 1')!
  assert.match(notice.title, /web\.telegram\.org/, 'which site')
  assert.match(notice.body, /Escanea el código QR/, 'and why')
  assert.equal(notice.thread, `browser:${conv}`, 'the phone opens the live view from it')
  const back = await call('POST', `/api/browser/${conv}/return`, { controlId: app.bridge.control(conv)?.controlId })
  assert.equal(back.status, 200)
  const r = await run
  assert.match(r.content, /te devolvió el control/)
  assert.match(r.content, /Saved Messages/, 'a fresh reading of the page')
  assert.equal(r.tainted, true)
  assert.equal(resumed.length, 0, 'it was waiting: it simply continues')
  const acquisitionAt = desktop.sent.findIndex(m => m.op === 'takeover')
  assert.equal(desktop.sent.slice(acquisitionAt + 1).filter(m => m.op === 'snapshot').length, 1, 'one fresh page read after the explicit Done')
})

// ── «Tomar el control» on the live picture, and Faro waiting for her ──

test('«Tomar el control»: a plain request; the desktop is asked only to hand the hold over, never to show a window', async () => {
  const { desktop, conv, call } = await setup()
  const took = await call('POST', `/api/browser/${conv}/take`)
  assert.equal(took.status, 200, 'no Face ID, no proof: working with Faro is not money')
  assert.deepEqual(desktop.ops('take').map((m) => m.params), [{ sessionKey: conv }], 'nothing in it can bring the window forward')
  assert.equal(desktop.ops('show').length + desktop.ops('visibility').length, 0)
  assert.equal((await shown(call, conv))?.reason, 'person')
  assert.equal((await shown(call, conv))?.waiting, false, 'hers, not «te toca»')
  // Taking what she already holds answers with the same hold and asks the desktop nothing more.
  const again = await call('POST', `/api/browser/${conv}/take`)
  assert.equal(again.json.controlId, took.json.controlId)
  assert.equal(desktop.ops('take').length, 1)
})

test('while she holds a window she took, Faro\'s step waits for her; given back, it must read the page again before it acts', async () => {
  const { app, desktop, conv, call } = await setup()
  await call('POST', `/api/browser/${conv}/take`)
  const controlId = (await shown(call, conv))!.controlId
  // The agent's next step on the page: held here, not sent to the window she is using.
  let settled: string | undefined
  const click = app.bridge.call('click', { sessionKey: conv, ref: 'e1' }).then(() => (settled = 'done'), (e: Error) => (settled = e.message))
  await tick(60)
  assert.equal(settled, undefined, 'it waits')
  assert.equal(desktop.ops('click').length, 0)
  // «Devolver el control».
  assert.equal((await call('POST', `/api/browser/${conv}/return`, { controlId })).status, 200)
  await click
  assert.match(settled!, /ya lo devolvió[^]*browser_snapshot antes de actuar/, 'the step is not run on a page she changed')
  assert.equal(desktop.ops('click').length, 0)
  // Any other step that acts is refused the same way until the page is read…
  await assert.rejects(app.bridge.call('type', { sessionKey: conv, ref: 'e1', text: 'x' }), /browser_snapshot antes de actuar/)
  // …the reading goes through, and after it Faro goes on from where she left the page.
  await app.bridge.call('snapshot', { sessionKey: conv })
  await app.bridge.call('click', { sessionKey: conv, ref: 'e1' })
  assert.equal(desktop.ops('snapshot').length, 1)
  assert.equal(desktop.ops('click').length, 1)
})

test('she keeps the window longer than a step can wait: the step ends saying so, and giving it back later continues the agent', async () => {
  const { app, conv, call, resumed } = await setup()
  app.bridge.holdWaitMs = 40
  await call('POST', `/api/browser/${conv}/take`)
  await assert.rejects(app.bridge.call('snapshot', { sessionKey: conv }), /sigue con él[^]*termina tu turno/)
  // The turn ended on that; her «Devolver el control» starts it again, told to read the page first.
  const controlId = (await shown(call, conv))!.controlId
  await call('POST', `/api/browser/${conv}/return`, { controlId })
  await tick()
  assert.equal(resumed.length, 1)
  assert.match(resumed[0]!.text, /lee la página con browser_snapshot antes de actuar/)
})

test('Stop while Faro waits for a window she took ends the wait; the window stays hers', async () => {
  const { app, conv, call } = await setup()
  await call('POST', `/api/browser/${conv}/take`)
  const waiting = app.bridge.call('scroll', { sessionKey: conv, direction: 'down' })
  await tick(30)
  app.bridge.stopHandoff(conv)
  await assert.rejects(waiting, /Detenido/)
  assert.equal(app.bridge.isHeld(conv), true, 'one she took is not taken back by Stop')
})

test('a window the agent handed over is not waited on here: browser_handoff does its own waiting', async () => {
  const { app, desktop, conv } = await setup()
  await app.bridge.call('takeover', { sessionKey: conv })
  await tick()
  assert.equal(app.bridge.control(conv)?.reason, 'handoff')
  // The handoff's own reading while she holds it goes straight to the desktop.
  await app.bridge.call('snapshot', { sessionKey: conv, noReopen: true })
  await app.bridge.call('snapshot', { sessionKey: conv })
  assert.equal(desktop.ops('snapshot').length, 2)
})

// ── Input from the phone ──

async function phoneSocket(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`)
  const events: any[] = []
  await new Promise<void>((done, fail) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: ADMIN })))
    ws.on('message', (raw) => {
      const e = JSON.parse(String(raw))
      events.push(e)
      if (e.type === 'ready') done()
    })
    ws.on('error', fail)
  })
  open.push(() => ws.terminate())
  return { ws, events, send: (m: unknown) => ws.send(JSON.stringify(m)) }
}

test('input reaches the desktop only while she holds that window, sanitized and limited, and never the bus', async () => {
  const { desktop, conv, port, call } = await setup()
  const phone = await phoneSocket(port)
  const onBus: any[] = []
  const off = bus.subscribe((e) => onBus.push(e))
  open.push(off)
  const inputs = () => desktop.sent.filter((m) => m.type === 'input')
  // The agent drives: nothing goes through.
  phone.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', events: [{ t: 'tap', x: 0.5, y: 0.5 }] })
  await tick(60)
  assert.equal(inputs().length, 0)
  desktop.touch(conv); await tick(20)
  phone.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', events: [{ t: 'tap', x: 0.25, y: 2, n: 9 }, { t: 'text', text: 'mi contraseña' }, { t: 'key', key: 'Enter' }, { t: 'eval', code: 'alert(1)' }, { t: 'key', key: 'F13' }] })
  await tick(60)
  assert.equal(inputs().length, 1)
  assert.equal(inputs()[0].viewId, 'fixture-view')
  phone.send({ type: 'browser.input', sessionKey: conv, events: [{ t: 'key', key: 'Enter' }] })
  phone.send({ type: 'browser.input', sessionKey: conv, viewId: '', events: [{ t: 'key', key: 'Enter' }] })
  phone.send({ type: 'browser.input', sessionKey: conv, viewId: 'x'.repeat(81), events: [{ t: 'key', key: 'Enter' }] })
  await tick(60)
  assert.equal(inputs().length, 1, 'missing or malformed frame authority must not reach the desktop')
  assert.deepEqual(inputs()[0].events, [{ t: 'tap', x: 0.25, y: 1, n: 2 }, { t: 'text', text: 'mi contraseña' }, { t: 'key', key: 'Enter' }], 'clamped, and unknown kinds dropped')
  assert.ok(!JSON.stringify(onBus).includes('mi contraseña'), 'what she types is never published')
  // A flood is cut.
  for (let i = 0; i < 400; i++) phone.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', events: [{ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 10 }] })
  await tick(150)
  const delivered = inputs().length
  assert.ok(delivered < 200, `rate-limited (${delivered})`)
  // Too big: dropped whole.
  phone.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', events: [{ t: 'text', text: 'x'.repeat(20_000) }] })
  await tick(60)
  assert.ok(!inputs().some((m) => m.events.some((e: any) => e.t === 'text' && e.text.length > 4000)))
})

test('the phone drives: faster frames, its viewport while it drives, restored when it leaves', async () => {
  const { desktop, conv, port, call } = await setup()
  desktop.touch(conv); await tick(20)
  const phone = await phoneSocket(port)
  phone.send({ type: 'watch', sessionKey: conv, on: true, drive: true })
  phone.send({ type: 'browser.viewport', sessionKey: conv, width: 390, height: 700, viewportId: 'phone-view' })
  await tick(60)
  const watch = desktop.sent.filter((m) => m.type === 'watch').at(-1)
  assert.deepEqual({ on: watch.on, drive: watch.drive }, { on: true, drive: true })
  assert.deepEqual(desktop.sent.filter((m) => m.type === 'viewport').at(-1), { type: 'viewport', sessionKey: conv, width: 390, height: 700, viewportId: 'phone-view' })
  // A frame reaches the phone (only watchers get them), focus too.
  desktop.emit('message', JSON.stringify({ type: 'frame', sessionKey: conv, url: 'https://web.telegram.org/k/', title: 'Telegram', mime: 'image/jpeg', data: 'AAAA', w: 390, h: 700 }))
  desktop.emit('message', JSON.stringify({ type: 'focus', sessionKey: conv, editable: true, kind: 'otp' }))
  await tick(60)
  const frame = phone.events.find((e) => e.type === 'browser.frame')
  assert.equal(frame?.w, 390)
  assert.equal(phone.events.find((e) => e.type === 'browser.focus')?.kind, 'otp')
  phone.ws.terminate()
  await tick(80)
  assert.deepEqual(desktop.sent.filter((m) => m.type === 'viewport').at(-1), { type: 'viewport', sessionKey: conv, width: 0, height: 0 }, 'the window gets its size back')
})

test('bridge: a fresh bridge with no desktop holds nothing and waits for nothing', async () => {
  const bridge = new BrowserBridge()
  assert.deepEqual(bridge.controls(), [])
  assert.equal(await bridge.waitForHandback('cnv_x', 5000), 'unconfirmed')
  assert.equal(bridge.input('cnv_x', [{ t: 'tap', x: 0.5, y: 0.5 }]), false)
})

test('a legacy read-only viewer cannot overwrite the current phone viewport', async () => {
  const { desktop, conv, port, call } = await setup()
  desktop.touch(conv); await tick(20)
  const current = await phoneSocket(port), legacy = await phoneSocket(port)
  for (const phone of [current, legacy]) phone.send({ type: 'watch', sessionKey: conv, on: true, drive: true })
  current.send({ type: 'browser.viewport', sessionKey: conv, width: 390, height: 700, viewportId: 'current-phone' })
  await tick(60)
  const before = desktop.sent.filter(m => m.type === 'viewport').length
  legacy.send({ type: 'browser.viewport', sessionKey: conv, width: 900, height: 1000 })
  legacy.send({ type: 'browser.viewport', sessionKey: conv, width: 900, height: 1000, viewportId: '' })
  await tick(60)
  assert.equal(desktop.sent.filter(m => m.type === 'viewport').length, before)
  assert.equal(desktop.sent.filter(m => m.type === 'viewport').at(-1).viewportId, 'current-phone')
})

test('watchers survive desktop disconnection, and viewers that leave offline are never replayed', () => {
  const bridge = new BrowserBridge()
  bridge.watch('cnv_watching', true, true)
  bridge.watch('cnv_left', true)
  bridge.watch('cnv_left', false)
  const first = new FakeDesktop()
  bridge.attach(first as any)
  assert.deepEqual(first.sent.filter(m => m.type === 'watch'), [{ type: 'watch', sessionKey: 'cnv_watching', on: true, drive: true }])
  first.emit('close')
  bridge.watch('cnv_watching', true, false)
  bridge.watch('cnv_gone', true)
  bridge.watch('cnv_gone', false)
  const next = new FakeDesktop()
  bridge.attach(next as any)
  assert.deepEqual(next.sent.filter(m => m.type === 'watch'), [{ type: 'watch', sessionKey: 'cnv_watching', on: true, drive: false }])
})

test('stream status reaches only watchers, strips raw details, and can announce a private view without pixels', async () => {
  const { desktop, conv, port } = await setup()
  const watching = await phoneSocket(port), other = await phoneSocket(port)
  watching.send({ type: 'watch', sessionKey: conv, on: true })
  await tick(60)
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'error', error: 'PrivateFixture', url: 'https://private.test', title: 'PrivateFixture', code: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'private', private: true, data: 'PrivateFixture', surfaceId: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'error', private: true, error: 'PrivateFixture', surfaceId: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'unknown' }))
  await tick(60)
  const statuses = watching.events.filter(e => e.type === 'browser.stream')
  assert.equal(statuses.length, 3)
  assert.equal(statuses[0].code, 'capture_failed')
  assert.equal(statuses[1].state, 'private')
  assert.equal(statuses[1].private, true)
  assert.equal(statuses[1].code, 'private_surface')
  assert.equal(statuses[2].state, 'error')
  assert.equal(statuses[2].private, true)
  assert.equal(statuses[2].code, 'capture_failed')
  assert.ok(!JSON.stringify(statuses).includes('PrivateFixture'))
  assert.equal(other.events.filter(e => e.type === 'browser.stream').length, 0)
  watching.send({ type: 'watch', sessionKey: conv, on: false })
  await tick(60)
  desktop.emit('message', JSON.stringify({ type: 'stream', sessionKey: conv, state: 'ready' }))
  await tick(60)
  assert.equal(watching.events.filter(e => e.type === 'browser.stream').length, 3)
})

test('rejected input diagnostics are fixed metadata and private to the matching live viewer', async () => {
  const { desktop, conv, port } = await setup()
  const ordinary = await phoneSocket(port), personal = await phoneSocket(port), other = await phoneSocket(port)
  ordinary.send({ type: 'watch', sessionKey: conv, on: true })
  personal.send({ type: 'watch', sessionKey: conv, on: true, private: true })
  await tick(60)
  desktop.emit('message', JSON.stringify({ type: 'input-rejected', sessionKey: conv, code: 'drag_unavailable', private: true, title: 'PrivateFixture', error: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'input-rejected', sessionKey: conv, code: 'input_unavailable', private: true, title: 'PrivateFixture', error: 'PrivateFixture', text: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'input-rejected', sessionKey: conv, code: 'PrivateFixture' }))
  await tick(60)
  assert.deepEqual(personal.events.filter(e => e.type === 'browser.input-rejected'), ['drag_unavailable', 'input_unavailable'].map(code => ({ type: 'browser.input-rejected', sessionKey: conv, code, private: true })))
  assert.equal(ordinary.events.filter(e => e.type === 'browser.input-rejected').length, 0)
  assert.equal(other.events.filter(e => e.type === 'browser.input-rejected').length, 0)
  desktop.emit('message', JSON.stringify({ type: 'input-rejected', sessionKey: conv, code: 'drag_unavailable', url: 'PrivateFixture' }))
  desktop.emit('message', JSON.stringify({ type: 'input-rejected', sessionKey: conv, code: 'input_unavailable', url: 'PrivateFixture', text: 'PrivateFixture' }))
  await tick(60)
  assert.deepEqual(ordinary.events.filter(e => e.type === 'browser.input-rejected'), ['drag_unavailable', 'input_unavailable'].map(code => ({ type: 'browser.input-rejected', sessionKey: conv, code })))
})

test('Pass frames are private to an explicit private viewer and input retains its surface binding', async () => {
  const { desktop, conv, port, call } = await setup()
  desktop.touch(conv); await tick(20)
  const ordinary = await phoneSocket(port), personal = await phoneSocket(port)
  ordinary.send({ type: 'watch', sessionKey: conv, on: true, drive: true })
  personal.send({ type: 'watch', sessionKey: conv, on: true, drive: true, private: true })
  await tick(60)
  desktop.emit('message', JSON.stringify({ type: 'frame', sessionKey: conv, private: true, surfaceId: 'pass:1:2:3', mime: 'image/jpeg', data: 'PRIVATE_FIXTURE', w: 390, h: 700 }))
  await tick(60)
  assert.ok(!ordinary.events.some(e => e.type === 'browser.frame'))
  const frame = personal.events.find(e => e.type === 'browser.frame')
  assert.equal(frame?.private, true); assert.equal(frame?.surfaceId, 'pass:1:2:3')
  ordinary.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', private: true, surfaceId: 'pass:1:2:3', events: [{ t: 'text', text: 'unwatched' }] })
  personal.send({ type: 'browser.input', sessionKey: conv, viewId: 'fixture-view', private: true, surfaceId: 'pass:1:2:3', events: [{ t: 'text', text: 'fixture only' }] })
  await tick(60)
  const delivered = desktop.sent.filter(m => m.type === 'input')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].private, true); assert.equal(delivered[0].surfaceId, 'pass:1:2:3')
  personal.send({ type: 'watch', sessionKey: conv, on: false })
  await tick(60)
  desktop.emit('message', JSON.stringify({ type: 'frame', sessionKey: conv, private: true, surfaceId: 'pass:1:2:4', data: 'LATER_PRIVATE_FIXTURE' }))
  await tick(60)
  assert.equal(personal.events.filter(e => e.type === 'browser.frame').length, 1)
})


test('explicit gesture cancel is relayed with current view authority and no private payload', async () => {
 const {desktop,conv,port,call}=await setup();desktop.touch(conv);await tick(20);const phone=await phoneSocket(port);
 phone.send({type:'browser.input',sessionKey:conv,events:[{t:'cancel'}]});await tick(40);const before=desktop.sent.filter(m=>m.type==='input').length;assert.equal(before,0);
 phone.send({type:'browser.input',sessionKey:conv,viewId:'current-view',events:[{t:'cancel',x:0.5,y:0.5,text:'private-fixture'}]});await tick(40);
 const event=desktop.sent.filter(m=>m.type==='input').at(-1);assert.deepEqual(event,{type:'input',sessionKey:conv,viewId:'current-view',events:[{t:'cancel'}]});
});

test('a 362 by 370 phone stage keeps its height through the authenticated websocket and desktop bridge', async () => {
  const { desktop, conv, port } = await setup()
  desktop.touch(conv); await tick(20)
  const phone = await phoneSocket(port)
  phone.send({ type: 'watch', sessionKey: conv, on: true, drive: true })
  phone.send({ type: 'browser.viewport', sessionKey: conv, width: 362, height: 370, viewportId: 'short-stage' })
  await tick(60)
  assert.deepEqual(desktop.sent.filter(m => m.type === 'viewport').at(-1), { type: 'viewport', sessionKey: conv, width: 362, height: 370, viewportId: 'short-stage' })
})
