import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'

const source = readFileSync(new URL('../src/remote-pointer-preload.ts', import.meta.url), 'utf8')
const code = buildSync({ stdin: { contents: source, loader: 'ts', resolveDir: fileURLToPath(new URL('../src/', import.meta.url)) }, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], write: false }).outputFiles[0]!.text
const CHANNEL = 'faro:remote-pointer'

function fixture(fallback = false) {
  const listeners = new Map<string, ((event: any) => void)[]>(), ipc = new Map<string, (event: any, message: any) => void>()
  const timers = new Map<number, () => void>(), messages: any[] = [], trace: string[] = [], received: any[] = []
  let nextTimer = 0, contentReads = 0
  class FakePointerEvent {
    type: string
    isTrusted = false
    stopped = false
    defaultPrevented = false
    constructor(type: string, props: any) { this.type = type; Object.assign(this, props) }
    stopImmediatePropagation() { this.stopped = true }
    preventDefault() { this.defaultPrevented = true }
  }
  const route = (event: any) => {
    for (const listener of listeners.get(event.type) ?? []) { listener(event); if (event.stopped) return event }
    trace.push(`page:${event.type}`)
    received.push({ type: event.type, target: event.target, trusted: event.isTrusted, pointerId: event.pointerId })
    return event
  }
  class FakeNode {
    isConnected = true
    get textContent() { contentReads++; throw new Error('Page text must not be read') }
    get value() { contentReads++; throw new Error('Field values must not be read') }
    dispatchEvent(event: any) { event.target = this; route(event); return true }
  }
  const window = { addEventListener: (type: string, listener: any, capture: boolean) => { assert.equal(capture, true); listeners.set(type, [...(listeners.get(type) ?? []), listener]) } }
  const ipcRenderer = {
    on: (channel: string, listener: any) => { ipc.set(channel, listener) },
    send: (channel: string, message: any) => { assert.equal(channel, CHANNEL); messages.push(structuredClone(message)); trace.push(`ack:${message.op}`) },
  }
  runInNewContext(code, {
    require: (name: string) => { if (name === './remote-pointer-protocol') return { CANCEL_SCREEN_POINT: -1_000_000 }; assert.equal(name, 'electron'); return { ipcRenderer, webFrame: { frameToken: 'frame-a' } } },
    window, Node: FakeNode, PointerEvent: FakePointerEvent,
    crypto: { ...(fallback ? {} : { randomUUID: () => 'document-a' }), getRandomValues: (array: Uint8Array) => { array.fill(7); return array } },
    Uint8Array,
    setTimeout: (fn: () => void, delay: number) => { assert.equal(delay, 0); const id = ++nextTimer; timers.set(id, fn); return id },
    clearTimeout: (id: number) => { timers.delete(id) },
  })
  const send = (message: any) => ipc.get(CHANNEL)!({}, message)
  const target = new FakeNode(), other = new FakeNode()
  const fire = (type: string, props: any = {}) => route(Object.assign(new FakePointerEvent(type, { target, button: 0, pointerId: 1, pointerType: 'mouse', clientX: 90, clientY: 365, screenX: 90, screenY: 365 }), { isTrusted: true }, props))
  const terminal = (type: string, props: any = {}) => fire(type, { screenX: -1_000_000, screenY: -1_000_000, ...props })
  const prepare = (token = 'gesture-a') => { send({ op: 'prepare', token, point: { screenX: 90, screenY: 365 } }); return messages.at(-1)?.documentId as string }
  const flush = () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback() } }
  return { target, other, send, fire, terminal, prepare, flush, messages, trace, received, timers, get contentReads() { return contentReads } }
}

test('prepare captures only the first native left mouse press and sends metadata, never content', () => {
  const f = fixture(), documentId = f.prepare()
  assert.equal(documentId, 'document-a')
  f.fire('pointerdown', { isTrusted: false })
  f.fire('pointerdown', { button: 2 })
  f.fire('pointerdown', { pointerType: 'touch' })
  assert.deepEqual(f.messages.map(m => m.op), ['prepared'])
  f.fire('pointerdown'); f.fire('pointerdown', { target: f.other })
  assert.deepEqual(f.messages, [{ op: 'prepared', token: 'gesture-a', documentId }, { op: 'pressed', token: 'gesture-a', documentId, pressed: true }])
  assert.equal(f.contentReads, 0)
})

test('wrong token cannot arm or finish a gesture; a replaced document returns only stale metadata', () => {
  const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
  f.send({ op: 'cancel', token: 'another', documentId })
  f.send({ op: 'finish', token: 'another', documentId })
  f.send({ op: 'cancel', token: 'gesture-a', documentId: 'older-document' })
  assert.deepEqual(f.messages.at(-1), { op: 'stale', token: 'gesture-a', documentId })
  assert.equal(f.fire('pointerup').stopped, false)
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  assert.equal(f.messages.at(-1).pressed, false, 'A physical normal release must remain released')
})

test('native cancellation suppresses the cancelled terminal only, preserves native up default, then signals the original target', () => {
  const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  assert.equal(f.messages.at(-1).op, 'armed'); assert.equal(f.messages.at(-1).pressed, true)
  const pointerup = f.terminal('pointerup'), mouseup = f.terminal('mouseup'), click = f.terminal('click')
  assert.equal(pointerup.stopped, true); assert.equal(pointerup.defaultPrevented, false)
  assert.equal(mouseup.stopped, true); assert.equal(mouseup.defaultPrevented, false)
  assert.equal(click.stopped, true); assert.equal(click.defaultPrevented, true)
  assert.equal(f.fire('mouseup', { button: 2 }).stopped, false, 'Unrelated buttons are not swallowed')
  assert.equal(f.fire('pointerup', { pointerId: 2 }).stopped, false, 'Another pointer is not this terminal')
  assert.equal(f.fire('click', { isTrusted: false }).stopped, false, 'The guard does not intercept page-created events')
  assert.equal(f.timers.size, 1)
  f.flush()
  const cancel = f.received.find(e => e.type === 'pointercancel')
  assert.equal(cancel?.target, f.target); assert.equal(cancel?.trusted, false); assert.equal(cancel?.pointerId, 1)
  assert.ok(f.trace.indexOf('page:pointercancel') < f.trace.indexOf('ack:released'))
  assert.equal(f.fire('click').stopped, false, 'After terminal completion later interactions stay normal')
  assert.equal(f.contentReads, 0)
})

test('a cancellation with no press does not block native input or schedule cleanup', () => {
  const f = fixture(), documentId = f.prepare()
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  assert.deepEqual(f.messages.at(-1), { op: 'armed', token: 'gesture-a', documentId, pressed: false })
  assert.equal(f.fire('mouseup').stopped, false); assert.equal(f.fire('click').defaultPrevented, false)
  assert.equal(f.timers.size, 0)
})

test('normal gestures pass through, finish clears only its token, and a subsequent gesture works', () => {
  const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
  assert.equal(f.fire('pointerup').stopped, false); assert.equal(f.fire('mouseup').stopped, false); assert.equal(f.fire('click').stopped, false)
  f.send({ op: 'finish', token: 'gesture-a', documentId })
  assert.equal(f.messages.at(-1).op, 'finished')
  f.prepare('gesture-b'); f.fire('pointerdown', { target: f.other })
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  assert.equal(f.fire('pointerup', { target: f.other }).stopped, false)
  assert.equal(f.messages.filter(m => m.op === 'pressed').length, 2)
})

test('another prepare cannot overwrite an unended press; duplicate cancel has one bounded timer', () => {
  const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
  f.prepare('gesture-b')
  assert.equal(f.messages.at(-1).op, 'pressed')
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  f.terminal('mouseup')
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  f.terminal('mouseup')
  assert.equal(f.timers.size, 1)
  f.flush(); assert.equal(f.messages.filter(m => m.op === 'released').length, 1)
})

test('detached targets receive no cancellation; finish and pagehide discard queued work', () => {
  for (const abandon of ['detached', 'finish', 'pagehide']) {
    const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
    f.send({ op: 'cancel', token: 'gesture-a', documentId }); f.terminal('mouseup')
    if (abandon === 'detached') f.target.isConnected = false
    if (abandon === 'finish') f.send({ op: 'finish', token: 'gesture-a', documentId })
    if (abandon === 'pagehide') f.fire('pagehide')
    f.flush()
    assert.equal(f.received.some(e => e.type === 'pointercancel'), false, abandon)
    assert.equal(f.timers.size, 0)
  }
})

test('insecure-origin UUID fallback is opaque and malformed commands do not arm the guard', () => {
  const f = fixture(true), documentId = f.prepare()
  assert.match(documentId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  f.fire('pointerdown')
  for (const message of [null, [], { op: 'cancel', token: 'gesture-a' }, { op: 'cancel', token: 'x'.repeat(81), documentId }, { op: 'eval', token: 'gesture-a', documentId }]) f.send(message)
  assert.equal(f.fire('mouseup').stopped, false)
  assert.equal(f.contentReads, 0)
})


test('a physical release after arming stays normal while the reserved queued terminal remains guarded', () => {
  const f = fixture(), documentId = f.prepare(); f.fire('pointerdown')
  f.send({ op: 'cancel', token: 'gesture-a', documentId })
  for (const type of ['pointerup', 'mouseup', 'click']) assert.equal(f.fire(type).stopped, false)
  assert.equal(f.messages.at(-1).op, 'normal-released')
  for (const type of ['pointerup', 'mouseup', 'click']) assert.equal(f.terminal(type).stopped, true)
  f.flush()
  assert.equal(f.received.some(e => e.type === 'pointercancel'), false, 'A physical release already ended this gesture')
  assert.equal(f.messages.at(-1).op, 'released')
  f.send({ op: 'finish', token: 'gesture-a', documentId }); assert.equal(f.messages.at(-1).op, 'finished')
})


test('a native press at another prepared coordinate cannot claim the remote gesture', () => {
  const f = fixture(); f.prepare()
  f.fire('pointerdown', { screenX: 40, screenY: 40, target: f.other })
  assert.equal(f.messages.filter(m => m.op === 'pressed').length, 0)
  f.fire('pointerdown'); assert.equal(f.messages.at(-1).op, 'pressed')
})

test('a reserved terminal is inert after navigation even without a prepared gesture', () => {
  const f = fixture()
  for (const type of ['pointerup', 'mouseup', 'click']) assert.equal(f.terminal(type).stopped, true)
  assert.equal(f.messages.length, 0)
  assert.equal(f.received.length, 0)
  assert.equal(f.fire('click').stopped, false)
})

test('child cancellation survives descendant offsets, requires trusted delivery and consumes one owner', () => {
  const f = fixture()
  f.send({ op: 'prepare', token: 'child-owner', terminalMode: 'child-session', point: { screenX: 90, screenY: 365 } })
  const documentId = f.messages.at(-1).documentId
  f.fire('pointerdown')
  f.send({ op: 'cancel', token: 'child-owner', documentId })
  const local = { clientX: -1_000_050, clientY: -1_000_072, screenX: -999_950, screenY: -999_928 }
  for (const type of ['pointerup', 'mouseup', 'click']) assert.equal(f.fire(type, { ...local, isTrusted: false }).stopped, false)
  f.flush()
  assert.equal(f.messages.filter(m => m.op === 'released').length, 0, 'page-created numbers cannot acknowledge native cancellation')
  assert.equal(f.timers.size, 0)
  for (const type of ['pointerup', 'mouseup', 'click']) assert.equal(f.fire(type, local).stopped, true)
  f.flush()
  assert.equal(f.messages.filter(m => m.op === 'released').length, 1)
  assert.equal(f.received.filter(e => e.type === 'pointercancel').length, 1)
  for (const type of ['pointerup', 'mouseup', 'click']) f.fire(type, local)
  f.flush()
  assert.equal(f.messages.filter(m => m.op === 'released').length, 1, 'terminal cannot complete the owner twice')
})

test('child terminal region grants no authority without an opted-in live owner and both axes', () => {
  const local = { clientX: -1_000_010, clientY: -1_000_012, screenX: -999_900, screenY: -999_900 }
  const absent = fixture()
  assert.equal(absent.fire('mouseup', local).stopped, false)
  absent.flush(); assert.equal(absent.messages.length, 0)
  const normal = fixture(), documentId = normal.prepare(); normal.fire('pointerdown')
  normal.send({ op: 'cancel', token: 'gesture-a', documentId })
  assert.equal(normal.fire('mouseup', local).stopped, false, 'default28 owner recognizes only its exact global terminal')
  normal.flush(); assert.equal(normal.messages.filter(m => m.op === 'released').length, 0)
  const child = fixture()
  child.send({ op: 'prepare', token: 'child', terminalMode: 'child-session', point: { screenX: 90, screenY: 365 } })
  child.fire('pointerdown'); child.send({ op: 'cancel', token: 'child', documentId: child.messages[0].documentId })
  assert.equal(child.fire('mouseup', { ...local, clientY: 30 }).stopped, false)
  child.flush(); assert.equal(child.messages.filter(m => m.op === 'released').length, 0)
})
