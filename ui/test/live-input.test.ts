/*
 * Her input on the agent's page (the rules live in components/chat/live.ts as RemoteInput and this runs
 * them directly). A deferred clipboard promise and
 * an explicit microtask queue expose the races between a gesture, a changing browser and the eventual send.
 *
 * The invariant: nothing she did reaches a page other than the one she saw, under the hold she saw, while it was hers.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyControl } from '../src/api/browser-control.ts'
import { LIVE_FRAME_MAX_AGE } from '../src/api/live-preview.ts'
import { INPUT_BATCH, RemoteInput, type InputScope, type RemoteEvent } from '../src/components/chat/live.ts'

function mount() {
  let time = 1000
  const microtasks: (() => void)[] = []
  const sent: any[] = []
  const refused: string[] = []
  const state: any = { conn: 'online', browser: { connected: true }, control: { chat: { holder: 'person', reason: 'person', waiting: false, since: time } }, browserStreams: {}, frames: { chat: { url: 'https://synthetic.example/first' } } }
  const socket = { online: true }
  const doc = { hidden: false }
  let scope: InputScope = { sessionKey: 'chat', enabled: true, received: time, viewId: 'view-a', controlId: undefined, isCurrent: () => true }
  const input = new RemoteInput({ state: () => state, socketOnline: () => socket.online, hidden: () => doc.hidden, now: () => time, send: (m) => sent.push(structuredClone(m)), later: (fn) => microtasks.push(fn) }, scope)
  input.mount()
  const render = (next: Partial<InputScope> = {}) => {
    scope = { ...scope, ...next }
    input.update(scope)
    return input
  }
  const emit = (event: any) => {
    if (event.type === 'browser.status') state.browser.connected = event.connected
    if (event.type === 'browser.control') state.control = applyControl(state.control, event)
    if (event.type === 'browser.stream') state.browserStreams[event.sessionKey] = { state: event.state }
    const code = input.onEvent(event)
    if (code) refused.push(code)
  }
  const clipboard = () => {
    const deliver = input.defer()
    let resolve!: (text: string) => void
    const read = new Promise<string>((done) => {
      resolve = done
    })
    const finished = read.then((text) => deliver({ t: 'text', text }))
    return {
      resolve: async (text = 'SYNTHETIC_PASTE') => {
        resolve(text)
        await finished
      },
    }
  }
  return {
    state,
    sent,
    refused,
    input,
    render,
    emit,
    clipboard,
    flush: () => {
      while (microtasks.length) microtasks.shift()!()
    },
    advance: (ms: number) => {
      time += ms
    },
    fresh: () => render({ received: time, enabled: true }),
    hide: (hidden: boolean) => {
      doc.hidden = hidden
      input.onVisibility()
    },
    status: (status: string) => {
      socket.online = status === 'online'
      state.conn = status
      input.onStatus(status)
    },
    socket,
    unmount: () => input.dispose(),
  }
}

test('direct and deferred input reaches the held browser, named by its conversation, document and hold', async () => {
  const ui = mount()
  ui.render({ controlId: 'hold-a' })
  ui.input.send({ t: 'key', key: 'Tab' })
  ui.flush()
  const paste = ui.clipboard()
  await paste.resolve()
  ui.flush()
  assert.deepEqual(ui.sent, [
    { type: 'browser.input', sessionKey: 'chat', events: [{ t: 'key', key: 'Tab' }], viewId: 'view-a', controlId: 'hold-a' },
    { type: 'browser.input', sessionKey: 'chat', events: [{ t: 'text', text: 'SYNTHETIC_PASTE' }], viewId: 'view-a', controlId: 'hold-a' },
  ])
  // This view never opens a private surface: it never claims one.
  for (const m of ui.sent) assert.ok(!('private' in m) && !('surfaceId' in m))
})

test('her input says which picture it was made on: the one on screen, or the one her finger came down on', () => {
  const ui = mount()
  // The page scrolls while pictures keep arriving: the one on screen has its own name each time.
  let onScreen = 'f7'
  ui.render({ shown: () => onScreen })
  ui.input.send({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: -40 })
  ui.flush()
  // Her finger came down on f7; by the time the tap is known to be a tap, f8 is on screen. The tap is about f7.
  const seen = onScreen
  onScreen = 'f8'
  ui.input.sendSeen(seen, { t: 'tap', x: 0.2, y: 0.4 })
  ui.input.send({ t: 'key', key: 'Tab' })
  ui.flush()
  assert.deepEqual(ui.sent, [
    { type: 'browser.input', sessionKey: 'chat', events: [{ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: -40 }], viewId: 'view-a', frameId: 'f7' },
    { type: 'browser.input', sessionKey: 'chat', events: [{ t: 'tap', x: 0.2, y: 0.4 }], viewId: 'view-a', frameId: 'f7' },
    { type: 'browser.input', sessionKey: 'chat', events: [{ t: 'key', key: 'Tab' }], viewId: 'view-a', frameId: 'f8' },
  ])
  // A press and what follows it on the same picture travel together, in order.
  ui.sent.length = 0
  ui.input.sendSeen('f8', { t: 'down', x: 0.1, y: 0.1 })
  ui.input.send({ t: 'move', x: 0.2, y: 0.2 }, { t: 'up', x: 0.2, y: 0.2 })
  ui.flush()
  assert.deepEqual(ui.sent, [{ type: 'browser.input', sessionKey: 'chat', events: [{ t: 'down', x: 0.1, y: 0.1 }, { t: 'move', x: 0.2, y: 0.2 }, { t: 'up', x: 0.2, y: 0.2 }], viewId: 'view-a', frameId: 'f8' }])
  // A picture with no name (the agent's browser of an older Mac): the input goes as before, naming none.
  ui.sent.length = 0
  ui.render({ shown: () => undefined })
  ui.input.send({ t: 'tap', x: 0.3, y: 0.3 })
  ui.flush()
  assert.deepEqual(ui.sent, [{ type: 'browser.input', sessionKey: 'chat', events: [{ t: 'tap', x: 0.3, y: 0.3 }], viewId: 'view-a' }])
  // What was waiting for another picture is dropped with everything else when the view is fenced.
  ui.sent.length = 0
  ui.input.sendSeen('f8', { t: 'tap', x: 0.3, y: 0.3 })
  ui.render({ viewId: 'view-b' })
  ui.flush()
  assert.deepEqual(ui.sent, [])
})

test('one gesture is one message of at most a few events; a long one is split in order, and nothing is left behind', () => {
  const ui = mount()
  const events: RemoteEvent[] = Array.from({ length: INPUT_BATCH * 2 + 3 }, (_, i) => ({ t: 'move', x: i / 100, y: 0 }))
  ui.input.send(...events)
  ui.flush()
  assert.deepEqual(ui.sent.map((m) => m.events.length), [INPUT_BATCH, INPUT_BATCH, 3])
  assert.deepEqual(ui.sent.flatMap((m) => m.events), events)
  assert.ok(INPUT_BATCH <= 32, 'the server takes 32 events a message')
  // What she typed lived one microtask: there is nothing to send a second time.
  ui.flush()
  ui.input.send()
  ui.flush()
  assert.equal(ui.sent.length, 3)
})

test('going back or reloading leaves the document: what was queued for it does not follow', () => {
  const ui = mount()
  ui.input.send({ t: 'text', text: 'QUEUED_SYNTHETIC' })
  ui.input.send({ t: 'nav', action: 'back' })
  ui.flush()
  assert.deepEqual(ui.sent.map((m) => m.events), [[{ t: 'nav', action: 'back' }]])
})

const interruptions: [string, (ui: ReturnType<typeof mount>) => void][] = [
  ['control handback and reacquisition', (ui) => { ui.emit({ type: 'browser.control', sessionKey: 'chat', holder: 'agent' }); ui.emit({ type: 'browser.control', sessionKey: 'chat', holder: 'person', reason: 'person' }) }],
  ['capture failure and recovery', (ui) => { ui.emit({ type: 'browser.stream', sessionKey: 'chat', state: 'error' }); ui.emit({ type: 'browser.stream', sessionKey: 'chat', state: 'ready' }) }],
  ['bridge disconnect and recovery', (ui) => { ui.emit({ type: 'browser.status', connected: false }); ui.emit({ type: 'browser.status', connected: true }) }],
  ['socket disconnect and recovery', (ui) => { ui.status('offline'); ui.status('online') }],
  ['hide and show', (ui) => { ui.hide(true); ui.hide(false) }],
  ['stale image followed by a fresh image', (ui) => { ui.advance(LIVE_FRAME_MAX_AGE + 1); ui.render({ enabled: false }); ui.fresh() }],
]
for (const [name, interrupt] of interruptions)
  test(`a pending paste remains cancelled after ${name}`, async () => {
    const ui = mount()
    const paste = ui.clipboard()
    interrupt(ui)
    await paste.resolve()
    ui.flush()
    assert.equal(ui.sent.length, 0, 'Recovery must not revive an earlier paste gesture')
    const freshPaste = ui.clipboard()
    await freshPaste.resolve('NEW_GESTURE')
    ui.flush()
    assert.equal(ui.sent.length, 1, 'A new gesture after recovery must still work')
    assert.equal(ui.sent[0].events[0].text, 'NEW_GESTURE')
  })

test('a pending paste cannot outlive the view, including when its promise resolves later', async () => {
  const ui = mount()
  const paste = ui.clipboard()
  ui.unmount()
  await paste.resolve()
  ui.flush()
  ui.input.send({ t: 'key', key: 'Enter' })
  ui.flush()
  assert.equal(ui.sent.length, 0)
})

test('a view that is not on screen yet sends nothing', () => {
  const state: any = { conn: 'online', browser: { connected: true }, control: { chat: { holder: 'person', reason: 'person', waiting: false, since: 0 } }, browserStreams: {}, frames: {} }
  const sent: unknown[] = []
  const tasks: (() => void)[] = []
  const input = new RemoteInput({ state: () => state, socketOnline: () => true, hidden: () => false, now: () => 1000, send: (m) => sent.push(m), later: (fn) => tasks.push(fn) }, { sessionKey: 'chat', enabled: true, received: 1000, viewId: 'view-a', isCurrent: () => true })
  input.send({ t: 'key', key: 'Enter' })
  for (const task of tasks) task()
  assert.equal(sent.length, 0)
})

test('a pending paste is tied to the conversation and the address it started on', async () => {
  const changes: [string, (ui: ReturnType<typeof mount>) => void][] = [
    ['session', (ui) => { ui.state.control.other = ui.state.control.chat; ui.state.frames.other = { url: ui.state.frames.chat.url }; ui.render({ sessionKey: 'other' }) }],
    ['URL', (ui) => { ui.state.frames.chat.url = 'https://synthetic.example/second' }],
  ]
  for (const [name, change] of changes) {
    const ui = mount()
    const paste = ui.clipboard()
    change(ui)
    await paste.resolve()
    ui.flush()
    assert.equal(ui.sent.length, 0, name)
    const next = ui.clipboard()
    await next.resolve('NEW_CONTEXT')
    ui.flush()
    assert.equal(ui.sent.length, 1, `New context remains usable: ${name}`)
  }
})

test('a queued microtask rechecks control, stream, visibility, freshness and connection before sending', () => {
  const revocations: [string, (ui: ReturnType<typeof mount>) => void][] = [
    ['control', (ui) => { delete ui.state.control.chat }],
    ['stream', (ui) => { ui.state.browserStreams.chat = { state: 'error' } }],
    ['bridge', (ui) => { ui.state.browser.connected = false }],
    ['connection store', (ui) => { ui.state.conn = 'offline' }],
    ['socket', (ui) => { ui.socket.online = false }],
    ['staleness', (ui) => ui.advance(LIVE_FRAME_MAX_AGE)],
    ['hidden', (ui) => ui.hide(true)],
    ['unmount', (ui) => ui.unmount()],
  ]
  for (const [name, revoke] of revocations) {
    const ui = mount()
    ui.input.send({ t: 'text', text: 'QUEUED_SYNTHETIC' })
    revoke(ui)
    ui.flush()
    assert.equal(ui.sent.length, 0, name)
  }
})

test('«Listo, sigue» drops queued and pending input before the server has answered', async () => {
  const ui = mount()
  const paste = ui.clipboard()
  ui.input.send({ t: 'key', key: 'Enter' })
  // The card cancels on the gesture itself, before awaiting HTTP.
  ui.input.cancel()
  assert.ok(ui.state.control.chat, 'The server has not acknowledged the handback yet')
  await paste.resolve()
  ui.flush()
  assert.equal(ui.sent.length, 0)
  ui.emit({ type: 'browser.control', sessionKey: 'chat', holder: 'agent' })
  ui.flush()
  assert.equal(ui.sent.length, 0)
})

test('a new size and the decoded-image fence cancel queued and deferred input, including A → B → A', async () => {
  const ui = mount()
  const paste = ui.clipboard()
  let decoded = true
  ui.render({ viewId: 'view-a', controlId: 'hold-a', isCurrent: () => decoded })
  ui.input.send({ t: 'tap', x: 0.1, y: 0.1 })
  decoded = false // The resize fences synchronously, before any render.
  ui.flush()
  assert.equal(ui.sent.length, 0)
  ui.render({ viewId: 'view-b' })
  ui.render({ viewId: 'view-a-new-generation' })
  await paste.resolve()
  ui.flush()
  assert.equal(ui.sent.length, 0)
  ui.input.send({ t: 'tap', x: 0.1, y: 0.1 })
  ui.flush()
  assert.equal(ui.sent.length, 0)
  decoded = true
  ui.input.send({ t: 'tap', x: 0.1, y: 0.1 })
  ui.flush()
  assert.equal(ui.sent[0].viewId, 'view-a-new-generation')
  assert.equal(ui.sent[0].controlId, 'hold-a')
})

test('a frame without a document id is for looking only, and a «ready» heartbeat cannot make an old picture fresh', () => {
  const ui = mount()
  ui.render({ viewId: '' })
  ui.input.send({ t: 'key', key: 'Enter' })
  ui.flush()
  assert.equal(ui.sent.length, 0)
  ui.render({ viewId: undefined })
  ui.input.send({ t: 'key', key: 'Enter' })
  ui.flush()
  assert.equal(ui.sent.length, 0)
  ui.render({ viewId: 'view-a' })
  ui.advance(LIVE_FRAME_MAX_AGE + 1)
  ui.emit({ type: 'browser.stream', sessionKey: 'chat', state: 'ready' })
  ui.input.send({ t: 'key', key: 'Enter' })
  ui.flush()
  assert.equal(ui.sent.length, 0)
})

test('a refusal from the page is told once, drops what was queued, and is never replayed', async () => {
  const ui = mount()
  const paste = ui.clipboard()
  ui.input.send({ t: 'tap', x: 0.2, y: 0.2 })
  ui.emit({ type: 'browser.input-rejected', sessionKey: 'another-chat', code: 'input_unavailable' })
  ui.emit({ type: 'browser.input-rejected', sessionKey: 'chat', code: 'arbitrary-page-text' })
  // A private surface's refusal is not this view's to tell.
  ui.emit({ type: 'browser.input-rejected', sessionKey: 'chat', code: 'input_unavailable', private: true })
  assert.deepEqual(ui.refused, [])
  ui.emit({ type: 'browser.input-rejected', sessionKey: 'chat', code: 'input_unavailable' })
  await paste.resolve()
  ui.flush()
  assert.equal(ui.sent.length, 0)
  assert.deepEqual(ui.refused, ['input_unavailable'])
  ui.emit({ type: 'browser.input-rejected', sessionKey: 'chat', code: 'drag_unavailable' })
  assert.deepEqual(ui.refused, ['input_unavailable', 'drag_unavailable'])
  ui.input.send({ t: 'key', key: 'Tab' })
  ui.flush()
  assert.equal(ui.sent.length, 1, 'a separate new gesture remains possible')
})
