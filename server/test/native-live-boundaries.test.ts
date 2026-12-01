import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { NativeLive } from '../src/services/native-live.ts'
import { nativeViewState } from '../src/services/native-view-state.ts'
import { MacEngine, setMacEngine, computerTools } from '../src/tools/computer.ts'
import { bus } from '../src/bus.ts'
import type { Principal } from '../src/api/auth.ts'
import type { Tool } from '../src/tools/types.ts'

// Entirely in memory: no helper process, native app, screenshot or production database is opened.
const mac: Principal = { kind: 'desktop', strong: false }
const APP = 'org.example.native-live-fixture'
let next = 0
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext) {
  const conversation = `native_boundary_${++next}`
  const settings = new Map<string, unknown>()
  const app: any = {
    db: { setting: (key: string, fallback: unknown) => settings.get(key) ?? fallback, setSetting: (key: string, value: unknown) => settings.set(key, value), get: () => ({ kind: 'chat', tainted: 0, incognito: 0 }) },
    conversations: { get: (key: string) => { assert.equal(key, conversation); return { kind: 'chat' } } },
    runtime: { isRunning: () => false, stop() {}, enqueue() {} },
    activity: { add() {} },
    notifications: { send() {} },
  }
  class Helper extends MacEngine {
    calls: { cmd: string; args: any }[] = []
    holder = 'agent'
    text = ''
    windowId = 456
    n = 0
    captureWork?: (args: any) => Promise<any>
    stateWork?: () => Promise<any>
    takeWork?: () => Promise<any>
    returnWork?: () => Promise<any>
    follow() {}
    async configure() {}
    state() { return { app: { name: 'Fixture', bundleId: APP, pid: 123 }, window: 'Fixture', windowId: this.windowId, frame: { x: 10, y: 20, w: 800, h: 600 }, text: `[1] textfield "Code" value="${this.text}"` } }
    frame() { return { frameId: `frame_${++this.n}`, data: 'ZmFrZQ==', width: 800, height: 600, holder: this.holder, app: 'Fixture', pid: 123, windowId: this.windowId } }
    async call<T = any>(cmd: string, args: any = {}): Promise<T> {
      this.calls.push({ cmd, args })
      let result: any = { ok: true }
      if (cmd === 'live_take') { if (this.takeWork) await this.takeWork(); this.holder = 'person' }
      if (cmd === 'live_return') { if (this.returnWork) await this.returnWork(); this.holder = 'agent'; this.emit('event', { event: 'handback', handoffId: args.handoffId }) }
      if (cmd === 'live_input') this.text = args.events.find((e: any) => e.t === 'text')?.text ?? this.text
      if (cmd === 'state') result = this.stateWork ? await this.stateWork() : this.state()
      if (cmd === 'live_capture') {
        if (this.captureWork) result = await this.captureWork(args)
        else {
          if (args.windowId !== undefined && args.windowId !== this.windowId) throw new Error('The original fixture window closed')
          result = this.frame()
        }
      }
      return result as T
    }
  }
  const helper = new Helper()
  setMacEngine(helper)
  const live = new NativeLive(app, () => helper)
  nativeViewState(app).targets.set(conversation, { app: APP, frame: { x: 10, y: 20, w: 800, h: 600 } })
  const ctx: any = { app, agent: { id: 'fixture', name: 'Fixture' }, conversationId: conversation, runId: conversation, signal: new AbortController().signal }
  const run = (name: string, args: any = { app: APP }) => (computerTools.find((tool) => tool.name === name)! as Tool<any>).run(args, ctx)
  const frame = () => new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => { off(); live.watch(conversation, false); reject(new Error('No fixture frame arrived')) }, 2000)
    const off = bus.subscribe((event) => {
      if (event.type !== 'computer.frame' || event.sessionKey !== conversation) return
      clearTimeout(timeout); off(); live.watch(conversation, false)
      if (event.error) reject(new Error(String(event.error))); else resolve(String(event.frameId))
    })
    live.watch(conversation, true)
  })
  t.after(() => { live.close(); setMacEngine(undefined) })
  return { app, conversation, helper, live, frame, run }
}

test('human control blocks agent reads and discards a read spanning take and return', async (t) => {
  const e = fixture(t)
  await e.live.take(e.conversation, mac)
  await e.live.input(e.conversation, mac, { frameId: await e.frame(), requestId: 'private_fixture_123', events: [{ t: 'text', text: 'FakeOnly123!' }] })
  assert.equal(e.helper.text, 'FakeOnly123!')
  for (const tool of ['mac_ui', 'mac_screenshot']) await assert.rejects(e.run(tool), /control/i)
  assert.equal(e.helper.calls.filter((call) => ['state', 'screenshot'].includes(call.cmd)).length, 0)
  await e.live.giveBack(e.conversation, mac)

  const started = deferred<void>()
  const pending = deferred<any>()
  e.helper.stateWork = () => { started.resolve(); return pending.promise }
  const reading = e.run('mac_ui').then((result) => ({ result }), (error: Error) => ({ error }))
  await started.promise
  await e.live.take(e.conversation, mac)
  await e.live.giveBack(e.conversation, mac)
  assert.equal(nativeViewState(e.app).held, undefined)
  pending.resolve(e.helper.state())
  const outcome = await reading
  assert.ok('error' in outcome, 'a read that crossed human control must not return model content')
  assert.match(outcome.error.message, /control/i)
  assert.ok(!outcome.error.message.includes('FakeOnly123!'))
})

test('take interrupts a pending capture immediately, waits for its own acknowledgement and drops the old frame', async (t) => {
  const e = fixture(t)
  const captureStarted = deferred<void>()
  const capture = deferred<any>()
  const acknowledgement = deferred<void>()
  e.helper.captureWork = () => { captureStarted.resolve(); return capture.promise }
  e.helper.takeWork = () => acknowledgement.promise
  const published: unknown[] = []
  const off = bus.subscribe((event) => { if (event.type === 'computer.frame' && event.sessionKey === e.conversation) published.push(event) })
  t.after(() => { off(); capture.resolve(e.helper.frame()); acknowledgement.resolve() })
  e.live.watch(e.conversation, true)
  await captureStarted.promise
  const taking = e.live.take(e.conversation, mac)
  assert.equal(nativeViewState(e.app).held, e.conversation)
  assert.deepEqual(e.helper.calls.map((call) => call.cmd), ['live_capture', 'live_take'])
  assert.equal(e.live.status(e.conversation, mac).canInput, false)
  const input = e.live.input(e.conversation, mac, { frameId: 'old_frame', requestId: 'waiting_ack_123', events: [{ t: 'key', key: 'Enter' }] }).then(() => undefined, (error: Error) => error)
  assert.equal(e.helper.calls.some((call) => call.cmd === 'live_input'), false)
  acknowledgement.resolve()
  await taking // The capture still has not returned: it cannot delay the handoff acknowledgement either.
  assert.equal(e.live.status(e.conversation, mac).canInput, true)
  assert.match((await input)!.message, /imagen/i)
  capture.resolve(e.helper.frame())
  await setImmediate()
  assert.deepEqual(published, [], 'a capture begun before taking control must not authorize later input')
  e.live.watch(e.conversation, false)
})

test('captures retain native window identity and an explicit agent reading can select a different window', async (t) => {
  const e = fixture(t)
  await e.frame()
  assert.equal(nativeViewState(e.app).targets.get(e.conversation)?.windowId, 456)
  assert.equal(nativeViewState(e.app).targets.get(e.conversation)?.pid, 123)
  await e.frame()
  assert.equal(e.helper.calls.filter((call) => call.cmd === 'live_capture').at(-1)!.args.windowId, 456)

  // Another window of the same app and geometry must not silently replace the original one.
  e.helper.windowId = 999
  await assert.rejects(e.frame())
  assert.equal(nativeViewState(e.app).targets.get(e.conversation)?.windowId, 456)
  await e.run('mac_ui')
  assert.equal(nativeViewState(e.app).targets.get(e.conversation)?.windowId, 999)
  await e.frame()
  const args = e.helper.calls.filter((call) => call.cmd === 'live_capture').at(-1)!.args
  assert.equal(args.windowId, 999)
  assert.equal(args.pid, 123)
})

test('another device cannot take control while return is queued or awaiting its native acknowledgement', async (t) => {
  const e = fixture(t)
  const phone: Principal = { kind: 'device', deviceId: 'fixture-phone', name: 'Phone', publicKey: null }
  await e.live.take(e.conversation, mac)
  const returnStarted = deferred<void>()
  const acknowledgement = deferred<void>()
  e.helper.returnWork = () => { returnStarted.resolve(); return acknowledgement.promise }
  t.after(() => acknowledgement.resolve())
  const returning = e.live.giveBack(e.conversation, mac)

  // The guard must be installed synchronously, before the queued return callback has started.
  await assert.rejects(e.live.take(e.conversation, phone), (error: any) => error.status === 409)
  await returnStarted.promise
  await assert.rejects(e.live.take(e.conversation, phone), (error: any) => error.status === 409)
  assert.equal(e.helper.calls.filter((call) => call.cmd === 'live_take').length, 1)
  assert.equal(nativeViewState(e.app).held, e.conversation)

  acknowledgement.resolve()
  await returning
  assert.equal(e.helper.holder, 'agent')
  assert.equal(nativeViewState(e.app).held, undefined)
  assert.equal(e.live.status(e.conversation, phone).holder, 'agent')
  e.helper.returnWork = undefined
  await e.live.take(e.conversation, phone)
  assert.equal(e.helper.holder, 'person')
  assert.equal(e.live.status(e.conversation, phone).canInput, true)
  assert.equal(e.live.status(e.conversation, mac).canInput, false)
  await assert.rejects(e.live.giveBack(e.conversation, mac), /control/i)
  await e.live.giveBack(e.conversation, phone)
  assert.equal(nativeViewState(e.app).held, undefined, 'a rejected foreign return must not leave the transition guard stuck')
})

test('a delayed local handback cannot revoke a newer explicit take from another device', async (t) => {
  const e = fixture(t)
  const phone: Principal = { kind: 'device', deviceId: 'fixture-phone', name: 'Phone', publicKey: null }
  await e.live.take(e.conversation, mac)
  const previousLease = e.helper.calls.find((call) => call.cmd === 'live_take')!.args.handoffId
  // The native overlay returned the Mac, but its stdout event has not reached the server yet.
  e.helper.holder = 'agent'
  const acknowledgement = deferred<void>()
  e.helper.takeWork = () => acknowledgement.promise
  t.after(() => acknowledgement.resolve())
  const taking = e.live.take(e.conversation, phone)
  e.helper.emit('event', { event: 'handback', handoffId: previousLease })
  acknowledgement.resolve()
  await taking
  assert.equal(e.helper.holder, 'person')
  assert.equal(nativeViewState(e.app).held, e.conversation)
  assert.equal(e.live.status(e.conversation, phone).canInput, true)
  await e.live.giveBack(e.conversation, phone)
  assert.equal(nativeViewState(e.app).held, undefined)
})

test('take claims cannot overtake one another in the native priority queue', async (t) => {
  const e = fixture(t)
  const phone: Principal = { kind: 'device', deviceId: 'fixture-phone', name: 'Phone', publicKey: null }
  const acknowledgement = deferred<void>()
  e.helper.takeWork = () => acknowledgement.promise
  t.after(() => acknowledgement.resolve())
  const taking = e.live.take(e.conversation, mac)

  // Serve puts live_take ahead of queued captures. Sending two while it is busy could reverse their leases.
  await assert.rejects(e.live.take(e.conversation, phone), (error: any) => error.status === 409)
  assert.equal(e.helper.calls.filter((call) => call.cmd === 'live_take').length, 1)
  assert.equal(e.live.status(e.conversation, phone).canInput, false)
  acknowledgement.resolve()
  await taking
  assert.equal(e.live.status(e.conversation, mac).canInput, true)

  e.helper.takeWork = undefined
  await e.live.take(e.conversation, phone)
  const leases = e.helper.calls.filter((call) => call.cmd === 'live_take').map((call) => call.args)
  assert.notEqual(leases[0]!.handoffId, leases[1]!.handoffId)
  assert.equal(leases[1]!.previousHandoffId, leases[0]!.handoffId)
  assert.equal(e.live.status(e.conversation, phone).canInput, true)
  assert.equal(e.live.status(e.conversation, mac).canInput, false)

  // A failed acknowledgement also frees the transition guard for an explicit recovery.
  e.helper.takeWork = async () => { throw new Error('fixture acknowledgement lost') }
  await assert.rejects(e.live.take(e.conversation, mac), (error: any) => error.status === 409)
  assert.equal(e.live.status(e.conversation, mac).canInput, false)
  e.helper.takeWork = undefined
  await e.live.take(e.conversation, phone)
  assert.equal(e.live.status(e.conversation, phone).canInput, true)
  await e.live.giveBack(e.conversation, phone)
})

test('a waiting mac_handoff follows the new lease and ignores the previous overlay handback', async (t) => {
  const e = fixture(t)
  let returned = false
  const waiting = e.run('mac_handoff', { reason: 'Fixture code', motivo: 'codigo' }).then(result => { returned = true; return result })
  await setImmediate()
  const old = e.helper.calls.find(call => call.cmd === 'handoff')!.args.handoffId
  await e.live.take(e.conversation, mac)
  const current = e.helper.calls.find(call => call.cmd === 'live_take')!.args.handoffId
  assert.notEqual(current, old)

  e.helper.emit('event', { event: 'handback', handoffId: old })
  await setImmediate()
  assert.equal(returned, false, 'an old overlay event must neither resume the agent nor release its newer live hold')
  assert.equal(e.live.status(e.conversation, mac).canInput, true)
  await e.live.giveBack(e.conversation, mac)
  assert.match(String((await waiting).content), /devolvi[oó]/i)
  assert.equal(returned, true)
})
