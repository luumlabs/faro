import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { BrowserBridge } from '../src/services/bridge.ts'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * «Tomar el control», server side: browser_handoff hands the window to
 * the person and the agent waits until the desktop reports it back; deleting an agent wipes its cookie jar.
 * The desktop is a fake socket that answers like desktop/src/agent-browser.ts.
 */

class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  controlId = 'fixture-control-current'
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    if (msg.op === 'takeover') {
      this.emit('message', JSON.stringify({ type: 'control', sessionKey: msg.params.sessionKey, holder: 'person', controlId: this.controlId }))
      this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'person', controlId: this.controlId } }))
    } else if (['location', 'snapshot'].includes(msg.op)) {
      this.emit('message', JSON.stringify({ id: msg.id, result: { url: 'https://example.test/page', title: 'Page', documentId: 'control-document' } }))
    } else if (msg.id) this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true } }))
  }
  close() {}
  handBack(sessionKey: string) {
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, holder: 'agent', controlId: this.controlId, how: 'done', source: 'live' }))
  }
}

function connected() {
  const bridge = new BrowserBridge()
  const desktop = new FakeDesktop()
  bridge.attach(desktop as any)
  return { bridge, desktop }
}

const handoff = browserTools.find((t) => t.name === 'browser_handoff') as Tool<{ reason: string }>

function ctx(bridge: BrowserBridge, signal = new AbortController().signal) {
  const notices: any[] = []
  return {
    notices,
    ctx: {
      // «Pregúntame antes»: there the agent hands the window over for any reason (whole-mac.ts checkHandoff).
      app: { bridge, notifications: { send: (n: any) => notices.push(n) }, db: { setting: (k: string, fallback: unknown) => (k === 'autonomy' ? 'ask' : fallback) } },
      agent: { id: 'agt_uno', name: 'Uno' },
      conversationId: 'cnv_1',
      signal,
    } as any,
  }
}

test('browser_handoff pauses the agent until the person hands the browser back', async () => {
  const { bridge, desktop } = connected()
  const { ctx: c, notices } = ctx(bridge)
  let finished = false
  const run = handoff.run({ reason: 'Escribe el código que te llegó por SMS' }, c).then((r) => ((finished = true), r))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(desktop.sent.filter(m => m.op === 'takeover').length, 1)
  assert.equal(bridge.isHeld('cnv_1'), true)
  assert.equal(finished, false, 'the agent waits while the person holds the browser')
  // Short, with the site and why (the site comes from the browser; «su navegador» when it cannot tell).
  assert.match(notices[0].title, /^Te toca en /)
  assert.match(notices[0].body, /Escribe el código que te llegó por SMS\./)
  assert.equal(notices[0].thread, 'browser:cnv_1', 'the phone opens the live view from it')
  desktop.handBack('cnv_1')
  const r = await run
  assert.match(r.content, /te devolvió el control/)
  assert.equal(bridge.isHeld('cnv_1'), false)
})

test('waiting ends on time, on stop or when the desktop goes away, never with the window taken back', async () => {
  const { bridge, desktop } = connected()
  desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: 'cnv_2', holder: 'person', controlId: desktop.controlId }))
  assert.equal(await bridge.waitForHandback('cnv_2', 20, undefined, desktop.controlId), 'timeout')
  assert.equal(bridge.isHeld('cnv_2'), true, 'the person keeps the window when the wait runs out')
  const stop = new AbortController()
  const waiting = bridge.waitForHandback('cnv_2', 5000, stop.signal, desktop.controlId)
  stop.abort()
  assert.equal(await waiting, 'aborted')
  const gone = bridge.waitForHandback('cnv_2', 5000, undefined, desktop.controlId)
  desktop.emit('close')
  assert.equal(await gone, 'disconnected')
  // Nothing held: no wait at all.
  assert.equal(await bridge.waitForHandback('cnv_3', 5000), 'unconfirmed')
})

// Deleting an agent wipes its browser profile — now services/profiles.ts, even when the desktop is away at that
// moment: test/independencia.test.ts.

// Stop ends the run, but the body of a tool goes on after its run was cut: what it still has to send (the rest of a
// batch of steps) must not reach her signed-in browser. An operation already sent is not recalled.
test('after Stop nothing more is sent to the desktop, whether or not she holds the window', async () => {
  const { bridge, desktop } = connected()
  const stop = new AbortController()
  assert.deepEqual(await bridge.call('click', { sessionKey: 'cnv_stop', ref: 'e1' }, { signal: stop.signal }), { ok: true })
  assert.equal(desktop.sent.filter((m) => m.op === 'click').length, 1)
  stop.abort()
  await assert.rejects(bridge.call('click', { sessionKey: 'cnv_stop', ref: 'e2' }, { signal: stop.signal }), (e: any) => e?.name === 'AbortError')
  await assert.rejects(bridge.call('describe', { sessionKey: 'cnv_stop', ref: 'e3' }, { signal: stop.signal }))
  const why = new AbortController()
  why.abort(new Error('Detenido por ella'))
  await assert.rejects(bridge.call('type', { sessionKey: 'cnv_stop', ref: 'e4', text: 'x' }, { signal: why.signal }), /Detenido por ella/)
  assert.deepEqual(desktop.sent.map((m) => `${m.op}:${m.params.ref}`), ['click:e1'], 'nothing after the first click was sent')
  // The window in her hands: the same.
  desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: 'cnv_stop2', holder: 'person', controlId: desktop.controlId }))
  await assert.rejects(bridge.call('click', { sessionKey: 'cnv_stop2', ref: 'e5' }, { signal: stop.signal }))
  assert.equal(desktop.sent.some((m) => m.params?.ref === 'e5'), false)
  // Without a signal, or with one that is still alive, everything goes as before (a release after Stop carries none).
  assert.deepEqual(await bridge.call('release', { sessionKey: 'cnv_stop', controlId: 'x' }), { ok: true })
  assert.deepEqual(await bridge.call('click', { sessionKey: 'cnv_stop', ref: 'e6' }, { signal: new AbortController().signal }), { ok: true })
})
