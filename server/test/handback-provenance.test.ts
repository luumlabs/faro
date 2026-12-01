import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { BrowserBridge } from '../src/services/bridge.ts'
import { browserTools } from '../src/tools/browser.ts'
import { browserRoutes } from '../src/api/browser.ts'
import { wireHandoffs } from '../src/services/handoff.ts'
import type { Tool } from '../src/tools/types.ts'

// Real bridge, tool, resume hook and route; only desktop transport/storage are fixtures.
const KEY = 'cnv_synthetic_handback'
const ID = 'fixture-control-current'
const OLD = 'fixture-control-previous'
const page = { url: 'https://example.test/', documentId: 'fixture:1', title: 'Synthetic page', text: 'Benign fixture', elements: '' }
class Desktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  mode = 'normal'
  control(holder: string, how?: string, controlId: string | undefined = ID, source = 'live') {
    this.emit('message', JSON.stringify({ type: 'control', sessionKey: KEY, holder, how, controlId, source, reason: 'handoff' }))
  }
  send(raw: string) {
    const m = JSON.parse(raw); this.sent.push(m)
    if (!m.id) return
    const reply = (result: unknown) => this.emit('message', JSON.stringify({ id: m.id, result }))
    if (m.op === 'takeover') {
      if (this.mode !== 'nohold') this.control('person')
      reply({ ok: true, holder: 'person', ...(this.mode === 'missing-ack-id' ? {} : { controlId: ID }) })
      // This deliberately fires synchronously between resolving takeover and the await continuation.
      if (this.mode.startsWith('early-') && this.mode !== 'early-disconnected') this.control('agent', this.mode.slice(6))
      if (this.mode === 'early-disconnected') this.emit('close')
      if (this.mode === 'missing-ack-id') setImmediate(() => this.control('agent', 'done'))
      return
    }
    if (m.op === 'handback') {
      if (this.mode !== 'ack-only') this.control('agent', 'done', m.params.controlId, 'live')
      reply({ ok: true, holder: 'agent', controlId: m.params.controlId }); return
    }
    reply(page)
  }
  close() {}
}
function fixture(mode = 'normal', running = true) {
  const bridge = new BrowserBridge(), desktop = new Desktop(); desktop.mode = mode; bridge.attach(desktop as any)
  const settings = new Map<string, unknown>([['autonomy', 'auto']]), resumed: unknown[] = []
  const app: any = {
    bridge, db: { setting: (k: string, f: unknown) => settings.has(k) ? settings.get(k) : f, setSetting: (k: string, v: unknown) => settings.set(k, v), get: () => undefined, all: () => [] },
    notifications: { send() {}, markRead() {} }, conversations: { get: () => ({ incognito: false }) }, vault: { list: () => [] },
    runtime: { isRunning: () => running, resume: (...args: unknown[]) => resumed.push(args) },
  }
  wireHandoffs(app)
  const ctx: any = { app, agent: { id: 'agt_synthetic', name: 'Fixture' }, conversationId: KEY, depth: 0, tainted: false, signal: new AbortController().signal }
  const verify = browserTools.find(t => t.name === 'browser_verification')! as Tool<Record<string, never>>
  return { bridge, desktop, settings, resumed, app, async verify() { const action = await verify.describe({}, ctx); return verify.run({}, { ...ctx, action }) } }
}

test('no hold and an unknown completion never become human Done', async () => {
  const f = fixture('normal', false)
  assert.equal(await f.bridge.waitForHandback(KEY, 20), 'unconfirmed')
  f.desktop.control('agent', 'done')
  assert.equal(await f.bridge.waitForHandback(KEY, 20, undefined, ID), 'unconfirmed')
  assert.equal(f.resumed.length, 0)
})

for (const how of ['closed', 'gone', 'released', undefined, 'unknown']) {
  for (const early of [false, true]) test(`${String(how)} ${early ? 'before' : 'during'} wait is not human Done`, async () => {
    const f = fixture('normal', false); f.desktop.control('person')
    const waiting = early ? undefined : f.bridge.waitForHandback(KEY, 100, undefined, ID)
    f.desktop.control('agent', how)
    assert.equal(await (waiting ?? f.bridge.waitForHandback(KEY, 100, undefined, ID)), how && ['gone', 'released'].includes(how) ? how : 'unconfirmed')
    assert.equal(f.resumed.length, 0)
  })
}

test('Done between takeover acknowledgement and waiter is consumed exactly once', async () => {
  const f = fixture('early-done')
  const ack = await f.bridge.call<{ controlId: string }>('takeover', { sessionKey: KEY })
  assert.equal(await f.bridge.waitForHandback(KEY, 100, undefined, ack.controlId), 'returned')
  assert.equal(await f.bridge.waitForHandback(KEY, 100, undefined, ack.controlId), 'unconfirmed')
  assert.equal(f.resumed.length, 0, 'the running handoff consumes it without a second resume')
})

test('active Done cannot be reused after its waiter consumed it', async () => {
  const f = fixture(); f.desktop.control('person')
  const waiting = f.bridge.waitForHandback(KEY, 100, undefined, ID)
  f.desktop.control('agent', 'done')
  assert.equal(await waiting, 'returned')
  assert.equal(await f.bridge.waitForHandback(KEY, 100, undefined, ID), 'unconfirmed')
})

test('old Done cannot finish a new generation or its waiter', async () => {
  const f = fixture(); f.desktop.control('person', undefined, OLD)
  const oldWait = f.bridge.waitForHandback(KEY, 100, undefined, OLD)
  f.desktop.control('person')
  assert.equal(await oldWait, 'unconfirmed')
  const currentWait = f.bridge.waitForHandback(KEY, 100, undefined, ID)
  f.desktop.control('agent', 'done', OLD)
  assert.equal(f.bridge.control(KEY)?.controlId, ID)
  assert.equal(await f.bridge.waitForHandback(KEY, 100, undefined, OLD), 'unconfirmed')
  f.desktop.control('agent', 'done')
  assert.equal(await currentWait, 'returned')
})

for (const source of ['unknown', 'bar', 'window', 'release', 'destroyed', 'untrusted']) test(`Done from ${source} cannot assert a human gesture`, async () => {
  const f = fixture('normal', false); f.desktop.control('person')
  const waiting = f.bridge.waitForHandback(KEY, 100, undefined, ID)
  f.desktop.control('agent', 'done', ID, source)
  assert.equal(await waiting, 'unconfirmed'); assert.equal(f.resumed.length, 0)
})

test('legacy no-id Done cannot continue an idle handoff', async () => {
  const f = fixture('normal', false)
  for (const holder of ['person', 'agent']) f.desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: KEY, holder, how: 'done', source: 'bar', reason: 'handoff' }))
  assert.equal(f.resumed.length, 0)
  assert.equal(await f.bridge.waitForHandback(KEY, 100), 'unconfirmed')
})

for (const early of [false, true]) test(`disconnect ${early ? 'before' : 'during'} wait preserves its outcome`, async () => {
  const f = fixture('normal', false); f.desktop.control('person')
  const waiting = early ? undefined : f.bridge.waitForHandback(KEY, 100, undefined, ID)
  f.desktop.emit('close')
  assert.equal(await (waiting ?? f.bridge.waitForHandback(KEY, 100, undefined, ID)), 'disconnected')
  assert.equal(f.resumed.length, 0)
})

test('reconnect accepts one matching orphan Done but rejects stale and duplicate events', () => {
  const f = fixture('normal', false); f.desktop.control('person'); f.desktop.emit('close')
  const next = new Desktop(); f.bridge.attach(next as any)
  next.control('agent', 'done', OLD); assert.equal(f.resumed.length, 0)
  next.control('agent', 'done'); assert.equal(f.resumed.length, 1)
  next.control('agent', 'done'); assert.equal(f.resumed.length, 1)
})

test('sync with the same lease restores a hold; empty sync ends an orphan without resume', async () => {
  const f = fixture('normal', false); f.desktop.control('person'); f.desktop.emit('close')
  const next = new Desktop(); f.bridge.attach(next as any)
  next.emit('message', JSON.stringify({ type: 'controls', sessions: [{ sessionKey: KEY, controlId: ID, reason: 'handoff' }] }))
  assert.equal(f.bridge.control(KEY)?.controlId, ID)
  const waiting = f.bridge.waitForHandback(KEY, 100, undefined, ID)
  next.emit('message', JSON.stringify({ type: 'controls', sessions: [] }))
  assert.equal(await waiting, 'gone'); assert.equal(f.resumed.length, 0)
})

for (const mode of ['nohold', 'missing-ack-id', 'early-closed', 'early-gone', 'early-released', 'early-unknown', 'early-disconnected']) test(`verification ${mode} cannot remember trust, read a post-Done page or continue`, async () => {
  const f = fixture(mode); const r = await f.verify()
  assert.equal(r.endTurn, true)
  assert.doesNotMatch(r.content, /pulsó «Listo, sigue»|te devolvió el control/)
  assert.equal(f.settings.has('browser.handoffSites'), false)
  assert.equal(f.desktop.sent.slice(f.desktop.sent.findIndex(m => m.op === 'takeover') + 1).filter(m => m.op === 'snapshot').length, 0, 'no snapshot after an unconfirmed handback')
  assert.equal(f.resumed.length, 0)
})

test('verification with current early Done remembers the actual site and reads the page again', async () => {
  const f = fixture('early-done'); const r = await f.verify()
  assert.match(r.content, /pulsó «Listo, sigue»/)
  assert.deepEqual(f.settings.get('browser.handoffSites'), ['example.test'])
  assert.equal(f.desktop.sent.slice(f.desktop.sent.findIndex(m => m.op === 'takeover') + 1).filter(m => m.op === 'snapshot').length, 1)
  assert.equal(f.resumed.length, 0)
})

test('return API migration: absent/old id fails clearly, exact live Done succeeds', async () => {
  const f = fixture(); f.desktop.control('person')
  const route = browserRoutes(f.app).find(r => r.path.endsWith('/return'))!
  const call = (body: unknown) => route.handler({ params: { key: KEY }, body, query: new URLSearchParams() })
  await assert.rejects(async () => call(undefined), (e: any) => e.status === 409 && /actualiza/i.test(e.message))
  await assert.rejects(async () => call({ controlId: OLD }), (e: any) => e.status === 409)
  assert.equal(f.desktop.sent.filter(m => m.op === 'handback').length, 0)
  assert.deepEqual(await call({ controlId: ID }), { holder: 'agent' })
  await assert.rejects(async () => call({ controlId: ID }), (e: any) => e.status === 409)
})

test('handback RPC acknowledgement without a matching Done is not success', async () => {
  const f = fixture('ack-only'); f.desktop.control('person')
  await assert.rejects(f.bridge.handBack(KEY, ID), /browser_control_changed/)
  assert.equal(f.bridge.isHeld(KEY), true)
})

test('an omitted acquisition id cannot bind to a concurrently acquired hold', async () => {
  const f = fixture(); f.desktop.control('person')
  const wait = f.bridge.waitForHandback(KEY, 100, undefined, undefined)
  f.desktop.control('agent', 'done')
  assert.equal(await wait, 'unconfirmed')
})

const receipt = (over: Record<string, unknown> = {}) => ({ type: 'control', sessionKey: KEY, holder: 'agent', controlId: ID, how: 'done', source: 'live', reason: 'handoff', ...over })
test('a restarted bridge recovers one explicit offline Done from the first authenticated snapshot', () => {
  const f = fixture('normal', false)
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt()] }))
  assert.equal(f.resumed.length, 1)
  assert.equal(f.bridge.isHeld(KEY), false)
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt()] }))
  assert.equal(f.resumed.length, 1, 'same-socket replay')
  f.desktop.emit('close')
  const again = new Desktop(); f.bridge.attach(again as any)
  again.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt()] }))
  assert.equal(f.resumed.length, 1, 'reconnect replay')
})

for (const over of [{ controlId: undefined }, { source: 'unknown' }, { source: 'bar' }, { how: 'closed' }, { how: 'gone' }, { how: 'released' }, { reason: 'person' }]) test(`offline receipt ${JSON.stringify(over)} cannot assert resumable human Done`, () => {
  const f = fixture('normal', false)
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt(over)] }))
  assert.equal(f.resumed.length, 0)
})

test('old offline receipt cannot replace an active or newer known generation', () => {
  const f = fixture('normal', false); f.desktop.control('person')
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [{ sessionKey: KEY, controlId: ID, reason: 'handoff' }], completed: [receipt({ controlId: OLD })] }))
  assert.equal(f.bridge.control(KEY)?.controlId, ID); assert.equal(f.resumed.length, 0)
  f.desktop.control('agent', 'gone')
  f.desktop.emit('close'); const next = new Desktop(); f.bridge.attach(next as any)
  next.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt({ controlId: OLD })] }))
  assert.equal(f.resumed.length, 0)
})

test('completion receipts appearing after the initial snapshot cannot bootstrap a hold', () => {
  const f = fixture('normal', false)
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [] }))
  f.desktop.emit('message', JSON.stringify({ type: 'controls', sessions: [], completed: [receipt()] }))
  assert.equal(f.resumed.length, 0)
})

test('disconnect receipts are bounded too', () => {
  const f = fixture()
  for (let i = 0; i < 220; i++) f.desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: `cnv_synthetic_${i}`, controlId: `fixture-control-${i}`, holder: 'person' }))
  f.desktop.emit('close')
  assert.equal((f.bridge as any).finished.size, 200)
})
