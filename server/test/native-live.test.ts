import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { NativeLive, nativeInput } from '../src/services/native-live.ts'
import { nativeViewState } from '../src/services/native-view-state.ts'
import { bus } from '../src/bus.ts'
import { EngineError } from '../src/tools/computer.ts'
import type { Principal } from '../src/api/auth.ts'

const mac: Principal = { kind: 'desktop', strong: false }
const phone: Principal = { kind: 'device', deviceId: 'phone', name: 'Phone', publicKey: null }
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-native-live-'))
  const db = new Db(dir)
  const at = new Date().toISOString()
  db.insert('agents', { id: 'a', name: 'Faro', glyph: 'x', color: '#000', provider: 'test', model: 'm', created_at: at, updated_at: at })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('a')
  const other = conversations.create('a')
  const resumed: any[] = []
  const app: any = { db, conversations, runtime: { isRunning: () => false, enqueue: (...args: any[]) => resumed.push(args), stop() {} } }
  class Helper extends EventEmitter {
    calls: { cmd: string; args: any }[] = []
    fail = ''; holder = 'agent'; lease = ''; n = 0; locked = false; mime: string | undefined
    async call<T = any>(cmd: string, args: any): Promise<T> {
      this.calls.push({ cmd, args })
      if (cmd === this.fail) throw new Error('FakeOnlySecretMustNotEscape')
      if (cmd === 'live_take') { this.holder = 'person'; this.lease = args.handoffId }
      if (cmd === 'live_return') { this.holder = 'agent'; this.emit('event', { event: 'handback', handoffId: args.handoffId }) }
      return (cmd === 'live_capture' ? { frameId: `frame_${++this.n}`, data: 'ZmFrZQ==', ...(this.mime ? { mime: this.mime } : {}), width: 800, height: 600, holder: this.holder, locked: this.locked, app: 'Fixture', pid: 123, windowId: 456 } : { ok: true }) as T
    }
  }
  const helper = new Helper()
  const live = new NativeLive(app, () => helper)
  nativeViewState(app).targets.set(c.id, { app: 'Fixture', pid: 123, paymentIntentId: 'original_order' })
  nativeViewState(app).targets.set(other.id, { app: 'Fixture', pid: 123 })
  t.after(() => { live.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  const frame = () => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('frame timeout')) }, 2000)
    const unsubscribe = bus.subscribe((event) => {
      if (event.type !== 'computer.frame' || event.sessionKey !== c.id) return
      clearTimeout(timer); unsubscribe(); live.watch(c.id, false)
      if (event.error) reject(new Error(String(event.error))); else resolve(String(event.frameId))
    })
    live.watch(c.id, true)
  })
  const input = (frameId: string, requestId = 'request_123', who = mac, events: any[] = [{ t: 'click', x: 0.5, y: 0.5 }]) => live.input(c.id, who, { frameId, requestId, events })
  return { app, db, c, other, live, helper, frame, input, resumed }
}

test('native input validates the entire batch, finite points, limits and key names before dispatch', () => {
  for (const events of [[{ t: 'click', x: NaN, y: 0 }], [{ t: 'click', x: 2, y: 0 }], [{ t: 'eval', code: 'oops' }], [{ t: 'text', text: 'x'.repeat(4001) }], Array.from({ length: 25 }, () => ({ t: 'key', key: 'Enter' }))]) assert.throws(() => nativeInput(events))
  assert.deepEqual(nativeInput([{ t: 'key', key: 'Meta+ArrowLeft' }, { t: 'scroll', dx: 1.2, dy: 80 }]), [{ t: 'key', key: 'cmd+Left' }, { t: 'scroll', dx: 1, dy: 80 }])
  // A scroll may say where on the picture it happened (0…1, like a click); a point off the picture is dropped, not sent.
  assert.deepEqual(nativeInput([{ t: 'scroll', dx: 0, dy: 120, x: 0.25, y: 0.5 }]), [{ t: 'scroll', dx: 0, dy: 120, x: 0.25, y: 0.5 }])
  assert.deepEqual(nativeInput([{ t: 'scroll', dx: 0, dy: 120, x: 1.5, y: 0.5 }]), [{ t: 'scroll', dx: 0, dy: 120 }])
  assert.deepEqual(nativeInput([{ t: 'scroll', dx: 0, dy: 120, x: -0.1, y: 0.5 }]), [{ t: 'scroll', dx: 0, dy: 120 }])
})

test('live view names a structured session lock without exposing native error text or inventing missing permissions', async (t) => {
  const e = fixture(t)
  const call = e.helper.call.bind(e.helper)
  e.helper.call = async (cmd, args) => {
    if (cmd === 'live_capture') throw new EngineError('FakeOnlySecretMustNotEscape', 'screen_locked')
    return call(cmd, args)
  }
  await assert.rejects(e.frame(), (error: Error) => {
    assert.match(error.message, /Mac está bloqueada/)
    assert.ok(!error.message.includes('FakeOnlySecretMustNotEscape'))
    assert.ok(!error.message.includes('Grabación de pantalla'))
    return true
  })
  // A free-form string containing the same words is not trusted as a native status code.
  e.helper.call = async (cmd, args) => {
    if (cmd === 'live_capture') throw new Error('screen_locked FakeOnlySecretMustNotEscape')
    return call(cmd, args)
  }
  await assert.rejects(e.frame(), /No se puede mostrar esta ventana/)
})

test('live view tells a refusal of the protection on an unlocked Mac from a lock', async (t) => {
  const e = fixture(t)
  const call = e.helper.call.bind(e.helper)
  e.helper.call = async (cmd, args) => {
    if (cmd === 'live_capture') throw new EngineError('FakeOnlySecretMustNotEscape', 'protected_unavailable', undefined, undefined, { reason: 'service' })
    return call(cmd, args)
  }
  await assert.rejects(e.frame(), (error: Error) => {
    assert.doesNotMatch(error.message, /Mac está bloqueada/)
    assert.match(error.message, /protección/)
    assert.ok(!error.message.includes('FakeOnlySecretMustNotEscape'))
    return true
  })
})

test('live view says the protection is still releasing an unlocked Mac, not that another task is using it', async (t) => {
  const e = fixture(t)
  const call = e.helper.call.bind(e.helper)
  e.helper.call = async (cmd, args) => {
    if (cmd === 'live_capture') throw new EngineError('FakeOnlySecretMustNotEscape', 'protected_unavailable', undefined, undefined, { reason: 'busy' })
    return call(cmd, args)
  }
  await assert.rejects(e.frame(), (error: Error) => {
    assert.match(error.message, /liberando la Mac/)
    assert.doesNotMatch(error.message, /Otra tarea/)
    assert.doesNotMatch(error.message, /Mac está bloqueada/)
    assert.ok(!error.message.includes('FakeOnlySecretMustNotEscape'))
    return true
  })
})

test('only the controlling device can act on a fresh frame from its own chat', async (t) => {
  const e = fixture(t)
  const before = await e.frame()
  await assert.rejects(e.input(before), /control/)
  await e.live.take(e.c.id, mac)
  await assert.rejects(e.input(before), /imagen/i)
  const frame = await e.frame()
  await assert.rejects(e.input(frame, 'foreign_123', phone), /control/)
  await assert.rejects(e.live.take(e.other.id, phone), /otro chat/)
  await e.input(frame)
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 1)
  assert.equal(e.live.status(e.c.id, phone).canInput, false)
  assert.equal(e.live.status(e.c.id, phone).canReturn, false)
  assert.equal(e.live.status(e.c.id, mac).canReturn, true)
  await e.live.take(e.c.id, phone)
  assert.equal(e.live.status(e.c.id, mac).canInput, false)
  assert.equal(e.live.status(e.c.id, mac).canReturn, false)
  assert.equal(e.live.status(e.c.id, phone).canReturn, true)
  await assert.rejects(e.input(frame, 'again_123'), /control/)
})

test('input retries do not repeat effects, including uncertain native failures', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  const frame = await e.frame()
  await e.input(frame)
  await e.input(frame)
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 1)
  await assert.rejects(e.input(frame, 'request_123', mac, [{ t: 'key', key: 'Enter' }]), /confirmar/)
  e.helper.fail = 'live_input'
  for (let i = 0; i < 2; i++) await assert.rejects(e.input(frame, 'unknown_123'), (error: any) => !error.message.includes('FakeOnlySecret'))
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 2)
  assert.deepEqual(e.app.conversations.messages(e.c.id), [])
})

test('closing a view or restarting the service never silently gives the Mac back', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  e.live.close()
  assert.equal(e.helper.calls.some(c => c.cmd === 'live_return'), false)
  const restored = new NativeLive(e.app, () => e.helper)
  t.after(() => restored.close())
  assert.equal(restored.status(e.c.id, mac).holder, 'person')
  assert.equal(restored.status(e.c.id, mac).canInput, false)
  assert.equal(restored.status(e.c.id, mac).canReturn, true)
  assert.equal(nativeViewState(e.app).held, e.c.id)
  await restored.giveBack(e.c.id, mac)
  assert.equal(nativeViewState(e.app).held, undefined)
  assert.equal(e.db.setting('computer.live.hold', null), null)
})

test('uncertain takeover remains paused and can be explicitly recovered', async (t) => {
  const e = fixture(t)
  e.helper.fail = 'live_take'
  await assert.rejects(e.live.take(e.c.id, mac), /pausa/)
  assert.equal(nativeViewState(e.app).held, e.c.id)
  assert.equal(e.live.status(e.c.id, mac).canInput, false)
  e.helper.fail = ''
  await e.live.take(e.c.id, mac)
  assert.equal(e.live.status(e.c.id, mac).canInput, true)
  await e.live.giveBack(e.c.id, mac)
  assert.equal(nativeViewState(e.app).held, undefined)
})

test('a deleted chat can still return its held Mac, and a local handback resumes the same payment intent', async (t) => {
  const e = fixture(t)
  e.app.runtime.isRunning = () => true
  await e.live.take(e.c.id, mac)
  e.app.runtime.isRunning = () => false
  e.helper.emit('event', { event: 'handback', handoffId: e.helper.lease })
  assert.equal(e.resumed.length, 1)
  assert.equal(e.resumed[0][1].opts.paymentIntentId, 'original_order')
  await e.live.take(e.c.id, mac)
  e.app.conversations.delete(e.c.id)
  await e.live.giveBack(e.c.id, mac)
  assert.equal(nativeViewState(e.app).held, undefined)
  assert.equal(e.resumed.length, 1)
})

test('a locked observation is viewable but never authorizes input or taking control; returning still works', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  const old = await e.frame()
  e.helper.locked = true
  const observed: any[] = []
  const off = bus.subscribe(event => { if (event.type === 'computer.frame' && event.sessionKey === e.c.id) observed.push(event) })
  t.after(off)
  const lockedFrame = await e.frame()
  assert.equal(observed.at(-1).data, 'ZmFrZQ==')
  assert.equal(observed.at(-1).locked, true)
  assert.equal(observed.at(-1).available, true)
  assert.equal(e.live.status(e.c.id, mac).canInput, false)
  assert.equal(e.live.status(e.c.id, mac).holder, 'person')
  assert.equal(e.live.status(e.c.id, mac).canReturn, true)
  await assert.rejects(e.input(old), /bloqueada/)
  await assert.rejects(e.input(lockedFrame), /bloqueada/)
  await assert.rejects(e.live.take(e.c.id, mac), /bloqueada/)
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 0)
  await e.live.giveBack(e.c.id, mac)
  e.helper.locked = false
  await e.frame()
  await e.live.take(e.c.id, mac)
  await assert.rejects(e.input(lockedFrame), /imagen/)
  await e.input(await e.frame())
  assert.equal(e.app.conversations.messages(e.c.id).length, 0)
})

test('losing the target emits an explicit empty state and invalidates the earlier frame', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  const old = await e.frame()
  const target = nativeViewState(e.app).targets.get(e.c.id)!
  nativeViewState(e.app).targets.delete(e.c.id)
  const observed: any[] = []
  const off = bus.subscribe(event => { if (event.type === 'computer.frame' && event.sessionKey === e.c.id) observed.push(event) })
  t.after(off)
  await e.frame()
  assert.equal(observed.at(-1).available, false)
  assert.equal(observed.at(-1).code, 'no_window')
  assert.equal(observed.at(-1).data, undefined)
  nativeViewState(e.app).targets.set(e.c.id, target)
  await assert.rejects(e.input(old), /imagen/)
})

test('typed capture failures clear input leases and report only the relevant permission', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  const old = await e.frame()
  e.helper.call = async () => { throw new EngineError('PrivateFixtureDoNotRelay', 'no_screen_recording') }
  await assert.rejects(e.frame(), /Grabación de pantalla/)
  const status = e.live.status(e.c.id, mac)
  assert.equal(status.code, 'no_screen_recording')
  assert.equal(status.canInput, false)
  assert.ok(!JSON.stringify(status).includes('PrivateFixture'))
  assert.ok(!status.error!.includes('Accesibilidad'))
  await assert.rejects(e.input(old), /imagen/)
})

test('an old capture failure cannot overwrite a closed or reopened live view', async (t) => {
  const e = fixture(t)
  let fail!: (error: Error) => void
  e.helper.call = () => new Promise((_, reject) => { fail = reject })
  const published: any[] = []
  const off = bus.subscribe(event => { if (event.type === 'computer.frame' && event.sessionKey === e.c.id) published.push(event) })
  t.after(off)
  e.live.watch(e.c.id, true)
  e.live.watch(e.c.id, false)
  e.live.watch(e.c.id, true)
  fail(new Error('LateFailure'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(published, [])
  e.live.watch(e.c.id, false)
})

test('an unavailable Cua observer yields a finite state and preserves the native lock boundary', async (t) => {
  const e = fixture(t)
  e.helper.call = async () => { throw new EngineError('PrivateDriverDetails', 'cua_unavailable') }
  // Only the capture of a locked Mac goes through Cua: she is told about the lock, not about a driver to open.
  await assert.rejects(e.frame(), (err: Error) => /bloqueada y ahora no se puede mostrar esta ventana/.test(err.message) && !/Cua/i.test(err.message))
  assert.equal(e.live.status(e.c.id, mac).code, 'cua_unavailable')
  assert.equal(e.live.status(e.c.id, mac).locked, true)
  assert.equal(e.live.status(e.c.id, mac).canInput, false)
  await assert.rejects(e.live.take(e.c.id, mac), /bloqueada/)
  assert.ok(!JSON.stringify(e.live.status(e.c.id, mac)).includes('PrivateDriverDetails'))
})

test('holding chat A does not offer Return or input in the live view of chat B', async (t) => {
  const e = fixture(t)
  await e.live.take(e.other.id, mac)
  const call = e.helper.call.bind(e.helper)
  e.helper.call = async (cmd, args) => {
    const result: any = await call(cmd, args)
    return cmd === 'live_capture' ? { ...result, holder: 'agent' } : result
  }
  const published: any[] = []
  const off = bus.subscribe(event => { if (event.type === 'computer.frame' && event.sessionKey === e.c.id) published.push(event) })
  t.after(off)
  await e.frame()
  assert.equal(e.live.status(e.other.id, mac).holder, 'person')
  assert.equal(e.live.status(e.other.id, mac).canInput, true)
  assert.equal(e.live.status(e.c.id, mac).holder, 'agent')
  assert.equal(e.live.status(e.c.id, mac).canInput, false)
  assert.equal(published.at(-1).holder, 'agent', 'the helper global hold must not be attributed to this chat')
  assert.equal(published.at(-1).cursor, undefined)
  await assert.rejects(e.live.giveBack(e.c.id, mac), /control/)
  await e.live.giveBack(e.other.id, mac)
})

test('a capture crossing lock or helper restart cannot undo the new state or restore input', async (t) => {
  for (const event of [{ event: 'locked' }, { event: 'ready', locked: false }]) {
    const e = fixture(t)
    await e.live.take(e.c.id, mac)
    let finish!: (frame: any) => void
    e.helper.call = () => new Promise(resolve => { finish = resolve })
    const published: any[] = []
    const off = bus.subscribe(value => { if (value.type === 'computer.frame' && value.sessionKey === e.c.id) published.push(value) })
    t.after(off)
    e.live.watch(e.c.id, true)
    e.helper.emit('event', event)
    finish({ frameId: 'old_frame', data: 'ZmFrZQ==', width: 800, height: 600, locked: false, holder: 'person' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(published, [])
    assert.equal(e.live.status(e.c.id, mac).locked, event.event === 'locked')
    assert.equal(e.live.status(e.c.id, mac).canInput, false)
    await assert.rejects(e.input('old_frame'))
    assert.equal(e.helper.calls.filter(call => call.cmd === 'live_input').length, 0)
    e.live.watch(e.c.id, false)
  }
})

test('who holds the Mac is said to her apps as it changes, so the conversation always has a way to give it back', async (t) => {
  const f = fixture(t)
  const said: any[] = []
  const off = bus.subscribe((event) => { if (event.type === 'computer.control') said.push([event.sessionKey, event.holder]) })
  t.after(off)
  assert.equal(nativeViewState(f.app).held, undefined)
  await f.live.take(f.c.id, phone)
  assert.deepEqual(said, [[f.c.id, 'person']])
  assert.equal(nativeViewState(f.app).held, f.c.id, 'what /api/state tells an app that connects later')
  // Taking it again (another of her devices) is not news: it is still hers, in the same conversation.
  await f.live.take(f.c.id, mac)
  assert.equal(said.length, 1)
  await f.live.giveBack(f.c.id, mac)
  assert.deepEqual(said.at(-1), [f.c.id, 'agent'])
  assert.equal(said.length, 2, 'the helper\'s own handback and the route say it once between them')
  assert.equal(nativeViewState(f.app).held, undefined)
})

test('a chat deleted while she holds the Mac in it gives the Mac back, so other chats and agents can use it again', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, phone)
  const lease = e.helper.lease
  e.app.conversations.delete(e.c.id)
  // A «Devolver» sent from her phone at that moment is not an error: it waits behind the release and finds nothing held.
  assert.equal((await e.live.giveBack(e.c.id, phone)).holder, 'agent')
  assert.ok(e.helper.calls.some((c) => c.cmd === 'live_return' && c.args.handoffId === lease), 'the helper hears that lease is over')
  assert.equal(nativeViewState(e.app).held, undefined)
  await e.live.take(e.other.id, mac) // before, «otro chat» for ever
  assert.equal(nativeViewState(e.app).held, e.other.id)
  await e.live.giveBack(e.other.id, mac)
  assert.equal(nativeViewState(e.app).held, undefined)
  assert.equal(e.db.setting('computer.live.hold', 'unset'), null)
  assert.equal(nativeViewState(e.app).targets.has(e.c.id), false)
})

test('a hold whose chat is gone is replaced by a take from another chat, naming the old lease to the helper', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, phone)
  const lease = e.helper.lease
  // Gone without the usual notice (an older Faro, or rows erased in bulk): the next take still is not refused.
  e.db.run('DELETE FROM conversations WHERE id = ?', e.c.id)
  await e.live.take(e.other.id, mac)
  const take = e.helper.calls.filter((c) => c.cmd === 'live_take').at(-1)!
  assert.equal(take.args.previousHandoffId, lease)
  assert.equal(nativeViewState(e.app).held, e.other.id)
  assert.equal(e.live.status(e.other.id, mac).canInput, true)
})

test('after a restart, a hold saved for a chat that no longer exists is dropped instead of blocking the Mac', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, phone)
  e.live.close()
  e.db.run('DELETE FROM conversations WHERE id = ?', e.c.id) // e.g. incognito, ended while Faro was closed
  const app = { ...e.app } // a fresh process: its view state is read again from the setting
  const restored = new NativeLive(app, () => e.helper)
  t.after(() => restored.close())
  nativeViewState(app).targets.set(e.other.id, { app: 'Fixture', pid: 123 })
  assert.equal(nativeViewState(app).held, undefined)
  assert.equal(e.db.setting('computer.live.hold', 'unset'), null)
  await restored.take(e.other.id, mac)
  assert.equal(nativeViewState(app).held, e.other.id)
})

test('an incognito chat ended after the hold was restored at start gives the Mac back too', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, phone)
  e.live.close()
  const app = { ...e.app }
  const restored = new NativeLive(app, () => Object.assign(e.helper, { running: false }))
  t.after(() => restored.close())
  nativeViewState(app).targets.set(e.other.id, { app: 'Fixture', pid: 123 })
  assert.equal(nativeViewState(app).held, e.c.id)
  const before = e.helper.calls.length
  e.app.conversations.delete(e.c.id) // what endIncognito({ all: true }) does right after start
  await restored.take(e.other.id, mac)
  assert.equal(nativeViewState(app).held, e.other.id)
  // The helper of the new run never held it: it is not started only to be told.
  assert.equal(e.helper.calls.slice(before).some((c) => c.cmd === 'live_return'), false)
})

test('a window that did not change is not sent again until the heartbeat; a change, a new watcher or an error is', async (t) => {
  const e = fixture(t)
  const frames: any[] = []
  const stop = bus.subscribe((event) => { if (event.type === 'computer.frame' && event.sessionKey === e.c.id) frames.push(event) })
  t.after(stop)
  const poll = () => (e.live as any).poll()
  const idle = () => new Promise((r) => setTimeout(r, 30))
  e.live.watch(e.c.id, true)
  await idle()
  assert.equal(frames.length, 1, 'the first picture is sent')
  for (let i = 0; i < 4; i++) await poll()
  assert.equal(frames.length, 1, 'four identical pictures later, nothing more was sent')
  // The heartbeat: after two seconds it goes again, with the helper\'s newest frame id.
  ;(e.live as any).sent.get(e.c.id).at -= 2500
  await poll()
  assert.equal(frames.length, 2)
  assert.equal(frames[1].frameId, `frame_${e.helper.n}`)
  // Something changed (the screen locks), then a second device starts watching: both are sent at once.
  e.helper.locked = true
  await poll()
  assert.equal(frames.length, 3)
  e.helper.locked = false
  await poll()
  assert.equal(frames.length, 4)
  e.live.watch(e.c.id, true)
  await poll()
  assert.equal(frames.length, 5, 'a new watcher gets a picture at the next poll, not at the next heartbeat')
  // After an error the next good picture is sent even if it equals the last one.
  e.helper.fail = 'live_capture'
  await poll()
  e.helper.fail = ''
  const before = frames.length
  await poll()
  assert.equal(frames.length, before + 1)
  e.live.watch(e.c.id, false)
})

test('the live frame carries the picture\'s type: a JPEG from the helper is published as one, a helper that says none sent a PNG, any other type is no picture', async (t) => {
  const e = fixture(t)
  const published = () => new Promise<any>((resolve) => {
    const unsubscribe = bus.subscribe((event) => {
      if (event.type !== 'computer.frame' || event.sessionKey !== e.c.id) return
      unsubscribe(); e.live.watch(e.c.id, false); resolve(event)
    })
    e.live.watch(e.c.id, true)
  })
  e.helper.mime = 'image/jpeg'
  assert.equal((await published()).mime, 'image/jpeg')
  e.helper.mime = undefined
  assert.equal((await published()).mime, 'image/png')
  e.helper.mime = 'text/html'
  const refused = await published()
  assert.equal(refused.mime, undefined)
  assert.equal(refused.data, undefined)
  assert.ok(refused.error)
})

test('a long hold keeps working past 2000 inputs: receipts are a bounded ring, oldest first', async (t) => {
  const e = fixture(t)
  await e.live.take(e.c.id, mac)
  const frame = await e.frame()
  for (let i = 0; i < 2100; i++) await e.input(frame, `request_${String(i).padStart(5, '0')}`, mac, [{ t: 'scroll', dx: 0, dy: 10 }])
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 2100)
  // A retry of a recent request is still recognised and not sent again.
  await e.input(frame, 'request_02099', mac, [{ t: 'scroll', dx: 0, dy: 10 }])
  assert.equal(e.helper.calls.filter(c => c.cmd === 'live_input').length, 2100)
})
