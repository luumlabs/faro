import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { KeepAwakeController } from '../src/keep-awake.mts'

class Socket extends EventEmitter {
  readyState = 0
  sent: any[] = []
  terminated = 0
  send(raw: string, callback?: (error?: Error) => void) { this.sent.push(JSON.parse(raw)); callback?.() }
  terminate() { this.readyState = 3; this.terminated++; this.emit('close') }
  open() { this.readyState = 1; this.emit('open') }
  message(value: unknown) { this.emit('message', JSON.stringify(value)) }
}
const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

function fixture(t: TestContext, extra: Record<string, unknown> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 })
  let next = 0, battery = false, failStart = false, token = 'first-token', ready = true, idleState = 'active'
  const active = new Set<number>(), starts: string[] = [], stops: number[] = [], sockets: Socket[] = []
  const monitor = Object.assign(new EventEmitter(), { isOnBatteryPower: () => battery, getSystemIdleState: () => idleState })
  const controller = new KeepAwakeController({
    token: () => token, ready: () => ready, monitor,
    async dial() { const ws = new Socket(); sockets.push(ws); return ws as any },
    blocker: { start(type) { if (failStart) throw new Error('fixture unavailable'); starts.push(type); active.add(++next); return next }, stop(id) { stops.push(id); active.delete(id) }, isStarted: id => active.has(id) },
    ...extra,
  })
  t.after(() => controller.stop())
  const connect = async (mode = 'working', running: string[] = []) => {
    await settle(); const socket = sockets.at(-1)!; socket.open(); socket.message({ type: 'ready', running, keepAwake: mode === 'interactive' ? 'always' : mode, keepDisplayAwake: mode === 'interactive' }); return socket
  }
  return { controller, active, starts, stops, sockets, monitor, connect,
    setBattery(v: boolean) { battery = v }, setFail(v: boolean) { failStart = v }, setToken(v: string) { token = v }, setReady(v: boolean) { ready = v }, setIdle(v: string) { idleState = v } }
}

test('working follows all runs; always holds one assertion while idle and disabling respects an active task', async t => {
  const f = fixture(t); f.controller.start(); f.controller.start(); const ws = await f.connect()
  assert.equal(f.sockets.length, 1); assert.equal(f.controller.holding, false)
  ws.message({ type: 'run.started', conversationId: 'a' }); ws.message({ type: 'run.started', conversationId: 'b' })
  assert.deepEqual(f.starts, ['prevent-app-suspension']); assert.equal(f.active.size, 1)
  ws.message({ type: 'run.finished', conversationId: 'a' }); assert.equal(f.controller.holding, true)
  ws.message({ type: 'power.config', keepAwake: 'always' }); ws.message({ type: 'run.finished', conversationId: 'b' })
  assert.equal(f.controller.holding, true); assert.equal(f.stops.length, 0)
  ws.message({ type: 'run.started', conversationId: 'a' }); ws.message({ type: 'power.config', keepAwake: 'working' })
  assert.equal(f.controller.holding, true)
  ws.message({ type: 'run.finished', conversationId: 'a' }); assert.equal(f.controller.holding, false); assert.equal(f.stops.length, 1)
})

test('always survives server loss; a late close or event cannot alter the new connection', async t => {
  const f = fixture(t); f.controller.start(); const old = await f.connect('always')
  old.terminate(); assert.equal(f.controller.holding, true); assert.equal(f.stops.length, 0)
  f.setToken('new-token'); t.mock.timers.tick(2000); const fresh = await f.connect('always')
  assert.equal(f.active.size, 1); assert.equal(f.starts.length, 1)
  assert.deepEqual(fresh.sent[0], { type: 'auth', token: 'new-token' })
  old.emit('close'); old.message({ type: 'power.config', keepAwake: 'working' })
  assert.equal(f.controller.holding, true); assert.equal(fresh.terminated, 0)
  fresh.message({ type: 'power.config', keepAwake: 'working' }); assert.equal(f.controller.holding, false)
})

test('working releases on connection loss and replaces the run snapshot on reconnect', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('working', ['old'])
  assert.equal(f.controller.holding, true); ws.terminate(); assert.equal(f.controller.holding, false)
  t.mock.timers.tick(2000); await f.connect('working', [])
  assert.equal(f.controller.holding, false)
})

test('stop clears retry and listeners, releases only its assertion, and ignores late input', async t => {
  const f = fixture(t); f.active.add(999); f.controller.start(); const ws = await f.connect('always')
  ws.terminate(); f.controller.stop(); f.controller.stop(); t.mock.timers.tick(40_000); await settle()
  assert.deepEqual([...f.active], [999]); assert.equal(f.sockets.length, 1); assert.deepEqual(f.stops, [1])
  assert.equal(f.monitor.listenerCount('resume'), 0)
  ws.message({ type: 'ready', keepAwake: 'always', running: [] }); assert.equal(f.controller.holding, false)
})

test('stop during an unfinished dial terminates the late socket without authentication', async t => {
  let resolve!: (ws: any) => void
  const f = fixture(t, { dial: () => new Promise(r => { resolve = r }) })
  f.controller.start(); f.controller.stop(); const ws = new Socket()
  ws.terminate = () => { ws.terminated++; ws.emit('error', new Error('closed before connection established')) }
  resolve(ws); await settle()
  assert.equal(ws.terminated, 1); assert.deepEqual(ws.sent, []); assert.equal(f.starts.length, 0)
})

test('no token is sent before server identity is proved; retries stop when asked', async t => {
  const f = fixture(t); f.setReady(false); f.controller.start(); await settle()
  t.mock.timers.tick(2000); await settle(); assert.equal(f.sockets.length, 0)
  f.setReady(true); t.mock.timers.tick(2000); await f.connect('always'); assert.equal(f.controller.holding, true)
})

test('resume restores a lost assertion and reports suspension, battery and real failures', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('always')
  f.setBattery(true); f.monitor.emit('on-battery'); assert.equal(ws.sent.at(-1).onBattery, true)
  f.monitor.emit('suspend'); assert.equal(ws.sent.at(-1).suspended, true)
  f.active.clear(); f.monitor.emit('resume'); assert.equal(f.controller.holding, true); assert.equal(f.starts.length, 2)
  assert.equal(ws.sent.filter(v => v.type === 'power.report').at(-1).suspended, false)
  f.active.clear(); f.setFail(true); f.monitor.emit('resume')
  const report = ws.sent.filter(v => v.type === 'power.report').at(-1)
  assert.equal(report.holding, false); assert.equal(report.error, true)
  f.setFail(false); f.monitor.emit('resume'); assert.equal(f.controller.holding, true)
})

test('a half-open connection expires; always remains held while reconnecting', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('always')
  t.mock.timers.tick(30_000); assert.equal(ws.terminated, 1); assert.equal(f.controller.holding, true)
  t.mock.timers.tick(2000); const fresh = await f.connect('always'); assert.notEqual(fresh, ws)
})

test('heartbeat acknowledgements keep a quiet server connected without duplicate assertions', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('always')
  for (let i = 0; i < 12; i++) { t.mock.timers.tick(10_000); ws.message({ type: 'pong' }) }
  assert.equal(ws.terminated, 0); assert.equal(f.starts.length, 1); assert.equal(f.sockets.length, 1)
  assert.equal(ws.sent.filter(v => v.type === 'power.report').length, 13)
})

test('interactive owns both assertions; a deliberate lock releases the display and keeps background work awake', async t => {
  const f = fixture(t); f.active.add(999); f.controller.start(); const ws = await f.connect('interactive')
  assert.deepEqual(f.starts, ['prevent-app-suspension', 'prevent-display-sleep'])
  assert.equal(f.controller.displayHolding, true)
  assert.equal(ws.sent.at(-1).locked, false)
  f.setIdle('locked'); f.monitor.emit('lock-screen')
  assert.equal(f.controller.displayHolding, false); assert.equal(f.controller.holding, true)
  assert.equal(ws.sent.at(-1).locked, true)
  t.mock.timers.tick(10_000); ws.message({ type: 'pong' })
  assert.equal(f.starts.length, 2, 'no attempt to wake or unlock a locked session')
  f.setIdle('active'); f.monitor.emit('unlock-screen')
  assert.equal(f.controller.displayHolding, true)
  f.controller.stop(); assert.deepEqual([...f.active], [999])
  assert.equal(f.monitor.listenerCount('lock-screen'), 0)
  assert.equal(f.monitor.listenerCount('unlock-screen'), 0)
})

test('interactive starts locked or unknown without a display assertion and observes later unlocks', async t => {
  const f = fixture(t); f.setIdle('locked'); f.controller.start(); const ws = await f.connect('interactive')
  assert.deepEqual(f.starts, ['prevent-app-suspension'])
  assert.equal(ws.sent.at(-1).locked, true)
  f.setIdle('unknown'); t.mock.timers.tick(10_000); ws.message({ type: 'pong' })
  assert.equal(ws.sent.filter(v => v.type === 'power.report').at(-1).locked, null)
  assert.equal(f.controller.displayHolding, false)
  f.setIdle('idle'); t.mock.timers.tick(10_000); ws.message({ type: 'pong' })
  assert.equal(f.controller.displayHolding, true)
})

test('mode changes, suspension, server loss and restart preserve the explicit choice without duplicate display assertions', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('always')
  assert.equal(f.controller.displayHolding, false)
  ws.message({ type: 'power.config', keepAwake: 'always', keepDisplayAwake: true })
  f.monitor.emit('suspend'); assert.equal(f.controller.displayHolding, false); assert.equal(f.controller.holding, true)
  f.monitor.emit('resume'); assert.equal(f.controller.displayHolding, true)
  ws.terminate(); assert.equal(f.controller.displayHolding, true)
  t.mock.timers.tick(2000); const next = await f.connect('interactive')
  assert.equal(f.active.size, 2)
  next.message({ type: 'power.config', keepAwake: 'always' })
  assert.equal(f.controller.displayHolding, false); assert.equal(f.controller.holding, true)
  next.message({ type: 'power.config', keepAwake: 'working' })
  assert.equal(f.active.size, 0)
})

test('an app assertion failure does not prevent releasing the display on lock', async t => {
  const f = fixture(t); f.controller.start(); const ws = await f.connect('interactive')
  f.active.delete(1); f.setFail(true); f.monitor.emit('lock-screen')
  assert.equal(f.controller.displayHolding, false)
  assert.equal(ws.sent.at(-1).error, true)
  assert.equal(ws.sent.at(-1).holding, false)
})
