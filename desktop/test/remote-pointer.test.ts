import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { transformSync } from 'esbuild'

const CHANNEL = 'faro:remote-pointer', CANCEL = -1_000_000
const source = readFileSync(new URL('../src/remote-pointer.ts', import.meta.url), 'utf8')
const code = transformSync(source, { loader: 'ts', format: 'cjs' }).code
const module = { exports: {} as any }
runInNewContext(code, { module, exports: module.exports, require: (name: string) => name === 'node:crypto' ? { randomUUID } : { CANCEL_SCREEN_POINT: CANCEL }, setTimeout, clearTimeout })
const { RemotePointer } = module.exports

function fixture(count = 1) {
  const wc: any = new EventEmitter(), emitted: any[] = [], blocked: any[] = [], messages: any[] = []
  wc.ipc = new EventEmitter(); wc.isDestroyed = () => false
  const frames = Array.from({ length: count }, (_, i) => {
    const f: any = { processId: 1, routingId: i + 1, frameToken: `frame-${i}`, documentId: `document-${i}`, detached: false, prepared: false, pressed: false, drop: new Set<string>() }
    f.reply = (op: string, token = f.token, extra = {}) => { if (!f.drop.has(op)) wc.ipc.emit(CHANNEL, { senderFrame: f }, { op, token, documentId: f.documentId, ...extra }) }
    f.send = (_channel: string, message: any) => {
      messages.push({ frame: i, ...message })
      if (message.op === 'prepare') {
        if (f.prepared && f.token !== message.token) return
        f.prepared = true; f.token = message.token; f.reply('prepared')
      } else if (message.documentId && message.documentId !== f.documentId) f.reply('stale', message.token)
      else if (message.token === f.token) {
        if (message.op === 'cancel') f.reply('armed', undefined, { pressed: f.pressed })
        if (message.op === 'relinquish') { f.pressed = false; f.reply('released') }
        if (message.op === 'finish') { f.prepared = false; f.reply('finished') }
      }
    }
    return f
  })
  wc.mainFrame = { framesInSubtree: frames }
  wc.sendInputEvent = (mouse: any) => {
    let prevented = false
    wc.emit('before-mouse-event', { preventDefault() { prevented = true } }, mouse)
    if (prevented) { blocked.push(mouse); return }
    emitted.push(mouse)
    if (mouse.type === 'mouseDown') { frames[0].pressed = true; frames[0].reply('pressed') }
    if (mouse.type === 'mouseUp') { frames[0].pressed = false; frames[0].reply(mouse.globalX === CANCEL ? 'released' : 'normal-released') }
  }
  const down = { type: 'mouseDown', button: 'left', x: 20, y: 20, globalX: 20, globalY: 20 }
  const up = { ...down, type: 'mouseUp' }
  const prepare = () => RemotePointer.prepare(wc, { screenX: 20, screenY: 20 })
  return { wc, frames, emitted, blocked, messages, down, up, prepare }
}

test('normal gesture waits for renderer release and cleanup; cancellation releases native pressure once', async () => {
  const f = fixture(), p = await f.prepare()
  assert.equal(p.down([f.down]), true); await p.pressed()
  const release = p.released(); f.wc.sendInputEvent(f.up); await release; await p.finish()
  assert.equal(f.frames[0].prepared, false); assert.equal(f.wc.listenerCount('before-mouse-event'), 0)
  const next = await f.prepare(); next.down([f.down]); await next.pressed(); await next.cancel()
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 1)
  assert.equal(f.frames[0].pressed, false); assert.equal(f.frames[0].prepared, false)
})

test('physical down during prepare wins without replacing native press', async () => {
  const f = fixture(), p = await f.prepare()
  f.wc.sendInputEvent({ ...f.down, x: 70, globalX: 70 })
  assert.equal(p.down([f.down]), false); await p.finish()
  assert.equal(f.emitted.length, 1)
})

test('delayed terminal is blocked before Chromium if person releases then starts another press', async () => {
  const f = fixture(), p = await f.prepare(); p.down([f.down]); await p.pressed()
  const send = f.wc.sendInputEvent
  f.wc.sendInputEvent = (event: any) => {
    if (event.globalX === CANCEL) { send(f.up); send({ ...f.down, x: 70, globalX: 70 }) }
    send(event)
  }
  await p.cancel()
  assert.equal(f.blocked.length, 1); assert.equal(f.frames[0].pressed, true, 'new physical pressure remains held')
  assert.equal(f.messages.some(m => m.op === 'relinquish'), false, 'no cancellation notification for a physically released gesture')
})

test('lost pressed ACK recovers from exact original guard state; subsequent gesture works', async () => {
  const f = fixture(), p = await f.prepare(); f.frames[0].drop.add('pressed'); p.down([f.down])
  await p.cancel(); assert.equal(f.frames[0].pressed, false)
  f.frames[0].drop.clear(); const next = await f.prepare(); next.down([f.down]); await next.cancel()
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 2)
})

test('lost arm ACK fails closed, then exact guard retry recovers', async () => {
  const f = fixture(), p = await f.prepare(); p.down([f.down]); await p.pressed(); f.frames[0].drop.add('armed')
  await assert.rejects(p.cancel(), /ack_timeout/)
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 0)
  f.frames[0].drop.clear(); await p.cancel(); assert.equal(f.frames[0].pressed, false)
})

test('failed multi-frame preparation clears every initiated frame including one with lost ACK', async () => {
  const f = fixture(2); f.frames[1].drop.add('prepared')
  await assert.rejects(f.prepare(), /ack_timeout/)
  assert.deepEqual(f.frames.map(f => f.prepared), [false, false])
  f.frames[1].drop.clear(); const next = await f.prepare(); await next.finish()
  assert.equal(f.wc.ipc.listenerCount(CHANNEL), 0)
})

test('document commit before terminal blocks cleanup event before new document', async () => {
  const f = fixture(), p = await f.prepare(); p.down([f.down]); await p.pressed()
  const send = f.wc.sendInputEvent
  f.wc.sendInputEvent = (event: any) => {
    if (event.globalX === CANCEL) { f.frames[0].documentId = 'new-document'; f.wc.emit('did-frame-navigate', {}, '', 200, '', true, 1, 1) }
    send(event)
  }
  await p.cancel(); assert.equal(f.blocked.length, 1)
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 0)
})

test('unrelated frame, token or document ACK cannot authorize a native terminal', async () => {
  const f = fixture(), p = await f.prepare(); p.down([f.down]); await p.pressed(); f.frames[0].drop.add('armed')
  const pending = p.cancel()
  f.wc.ipc.emit(CHANNEL, { senderFrame: {} }, { op: 'armed', token: f.frames[0].token, documentId: f.frames[0].documentId, pressed: true })
  f.wc.ipc.emit(CHANNEL, { senderFrame: f.frames[0] }, { op: 'armed', token: 'wrong', documentId: f.frames[0].documentId, pressed: true })
  f.wc.ipc.emit(CHANNEL, { senderFrame: f.frames[0] }, { op: 'armed', token: f.frames[0].token, documentId: 'wrong-document', pressed: true })
  await assert.rejects(pending, /acknowledged/)
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 0)
  f.frames[0].drop.clear(); await p.cancel()
})

test('one-shot click: physical press preempts an Up exception and cancellation never releases that new press', async () => {
  const f = fixture(), p = await f.prepare(), send = f.wc.sendInputEvent
  f.wc.sendInputEvent = (e: any) => {
    if (e.type === 'mouseUp' && e.globalX !== CANCEL) {
      send({ ...f.down, x: 70, globalX: 70 })
      throw new Error('injected native Up exception')
    }
    send(e)
  }
  assert.throws(() => p.click([f.down, f.up]), /injected/)
  await p.cancel()
  assert.equal(f.emitted.at(-1).type, 'mouseDown', 'no native terminal releases the new physical pressure')
  assert.equal(f.emitted.filter(e => e.globalX === CANCEL).length, 0)
})

test('one-shot click: navigation during a throwing Up prevents native cancellation into the successor', async () => {
  const f = fixture(), p = await f.prepare(), send = f.wc.sendInputEvent
  f.wc.sendInputEvent = (e: any) => {
    if (e.type === 'mouseUp' && e.globalX !== CANCEL) {
      f.wc.emit('did-frame-navigate', {}, 'https://new.example/', 200, 'OK', true, 1, 1)
      f.frames[0].documentId = 'successor-document'; f.frames[0].pressed = false
      throw new Error('injected native Up exception')
    }
    send(e)
  }
  assert.throws(() => p.click([f.down, f.up]), /injected/)
  await p.cancel()
  assert.equal(f.emitted.filter(e => e.type === 'mouseUp').length, 0)
})

test('CDP pair is enqueued without an await and asynchronous acknowledgement never masks a physical press', async () => {
  const f = fixture(), p = await f.prepare(), order: string[] = []
  const pending: (() => void)[] = []
  const result = p.clickCommands([f.down, f.up], (event: any) => {
    order.push(event.type); f.wc.sendInputEvent(event)
    return new Promise(resolve => pending.push(() => resolve(undefined)))
  })
  assert.deepEqual(order, ['mouseDown', 'mouseUp'])
  f.wc.sendInputEvent({ ...f.down, x: 70, globalX: 70 })
  assert.equal(p.preempted(), true)
  for (const resolve of pending) resolve()
  assert.equal(await result, true)
  await p.cancel()
  assert.equal(f.frames[0].pressed, true)
  assert.equal(f.emitted.filter(event => event.globalX === CANCEL).length, 0)
})

test('partial CDP Down throwing after dispatch waits for delayed renderer press before one cancellation', async () => {
  const f = fixture(), send = f.wc.sendInputEvent
  let terminals = 0
  const p = await RemotePointer.prepare(f.wc, { screenX: 20, screenY: 20 }, { frame: f.frames[0], documentId: f.frames[0].documentId }, {
    coordinates: 'client', send: async (event: any) => { terminals++; send(event) },
  })
  assert.equal(f.messages[0].terminalMode, 'child-session')
  const result = p.clickCommands([f.down, f.up], (event: any) => {
    f.wc.emit('before-mouse-event', { preventDefault() {} }, event)
    setTimeout(() => { f.frames[0].pressed = true; f.frames[0].reply('pressed') }, 15)
    throw new Error('injected exception after native Down enqueue')
  })
  await assert.rejects(result, /injected/)
  await p.cancel()
  assert.equal(terminals, 1)
  assert.equal(f.frames[0].pressed, false)
  assert.equal(f.frames[0].prepared, false)
})

test('CDP Up acknowledgement failure retains original owner for exactly one non-activating terminal', async () => {
  const f = fixture(), send = f.wc.sendInputEvent
  let terminals = 0
  const p = await RemotePointer.prepare(f.wc, { screenX: 20, screenY: 20 }, { frame: f.frames[0], documentId: f.frames[0].documentId }, {
    coordinates: 'client', send: async (event: any) => { terminals++; send(event); throw new Error('lost terminal transport reply') },
  })
  await assert.rejects(p.clickCommands([f.down, f.up], (event: any) => {
    if (event.type === 'mouseDown') { send(event); return Promise.resolve() }
    f.wc.emit('before-mouse-event', { preventDefault() {} }, event)
    return Promise.reject(new Error('injected Up transport failure'))
  }), /injected/)
  await p.cancel()
  assert.equal(terminals, 1)
  assert.equal(f.frames[0].pressed, false)
  assert.equal(f.frames[0].prepared, false, 'exact released ACK closes ownership despite lost CDP reply')
})

test('concurrent owner cleanup shares one terminal and cannot finish while native release remains pending', async () => {
  const f = fixture()
  let release!: () => void, terminals = 0, finished = 0, nativePressed = true
  const p = await RemotePointer.prepare(f.wc, { screenX: 20, screenY: 20 }, { frame: f.frames[0], documentId: f.frames[0].documentId }, {
    coordinates: 'client', send: (event: any) => {
      terminals++; f.wc.emit('before-mouse-event', { preventDefault() {} }, event)
      return new Promise<void>(resolve => { release = () => { nativePressed = false; f.frames[0].pressed = false; f.frames[0].reply('released'); resolve() } })
    },
  })
  p.whenFinished(() => finished++)
  p.down([f.down]); await p.pressed()
  const a = p.cancel(), b = p.cancel()
  assert.equal(a, b, 'host invalidation and tool-finally share the same in-flight cleanup')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(terminals, 1); assert.equal(finished, 0); assert.equal(nativePressed, true)
  assert.equal(f.messages.some(message => message.op === 'relinquish'), false)
  release(); await Promise.all([a, b])
  assert.equal(nativePressed, false); assert.equal(finished, 1)
})
