import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { EventEmitter } from 'node:events'
import { availabilityPhase } from '../../shared/availability.ts'
import { KeepAwakeController } from '../../desktop/src/keep-awake.mts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')
const { reportAvailability, forgetAvailability, availabilityStatus } = await import('../src/services/availability.ts')
const admin = 'a'.repeat(32)
const report = { type: 'power.report', mode: 'always', holding: true, suspended: false, onBattery: false, error: false }

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-availability-')), app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res)), sockets = attachSockets(server, app, auth)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as any).port}`
  t.after(() => { sockets.close(); server.closeAllConnections(); server.close(); app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  const call = async (method: string, path: string, body?: unknown, token = admin) => {
    const response = await fetch(url + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, body: await response.json() as any }
  }
  const socket = async (token = admin) => {
    const ws = new WebSocket(url.replace('http', 'ws') + '/api/events'), messages: any[] = []
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject); ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })))
      ws.on('message', raw => { const message = JSON.parse(String(raw)); messages.push(message); if (message.type === 'ready') resolve() })
    })
    const sync = () => new Promise<void>(resolve => {
      const listener = (raw: unknown) => { if (JSON.parse(String(raw)).type === 'pong') { ws.off('message', listener); resolve() } }
      ws.on('message', listener); ws.send(JSON.stringify({ type: 'ping' }))
    })
    return { ws, messages, sync }
  }
  return { app, call, socket, url }
}

test('settings keep one durable preference; initial state requires an actual desktop report', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('GET', '/api/settings')).body.keepAwake, 'working')
  assert.equal(availabilityPhase(availabilityStatus(f.app)), 'unavailable')
  const desktop = await f.socket(); assert.equal(desktop.messages[0].keepAwake, 'working')
  assert.equal((await f.call('PATCH', '/api/settings', { keepAwake: 'always' })).body.keepAwake, 'always')
  await desktop.sync(); assert.ok(desktop.messages.some(v => v.type === 'power.config' && v.keepAwake === 'always'))
  assert.equal(f.app.db.setting('power.keepAwake', ''), 'always')
  assert.equal((await f.call('PATCH', '/api/settings', { keepAwake: 'unlock' })).body.keepAwake, 'always')
  desktop.ws.send(JSON.stringify(report)); await desktop.sync()
  const state = availabilityStatus(f.app)
  assert.equal(availabilityPhase(state), 'always'); assert.equal(availabilityPhase(state, 30_000), 'unavailable')
  assert.equal(availabilityPhase(state, 0, false), 'unavailable')
  await f.call('PATCH', '/api/settings', { keepAwake: 'working' })
  assert.equal(availabilityPhase(availabilityStatus(f.app)), 'applying')
  await new Promise<void>(resolve => { desktop.ws.once('close', () => resolve()); desktop.ws.close() })
  // The server forgets the report when its own end of the socket closes, a moment after the client's.
  for (let i = 0; i < 400 && availabilityStatus(f.app).observation; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(availabilityPhase(availabilityStatus(f.app)), 'unavailable')
})

test('paired phone can change the preference but cannot forge the desktop acknowledgement', async t => {
  const f = await fixture(t)
  const start = await f.call('POST', '/api/pair/start', { mode: 'direct' })
  assert.equal(start.status, 200)
  const paired = await f.call('POST', '/api/pair/complete', { secret: start.body.secret, name: 'Test phone', platform: 'ios', secureEnclave: true }, '')
  assert.equal(paired.status, 200)
  const phone = await f.socket(paired.body.token)
  assert.equal((await f.call('PATCH', '/api/settings', { keepAwake: 'always' }, paired.body.token)).status, 200)
  phone.ws.send(JSON.stringify(report)); await phone.sync()
  assert.equal(availabilityStatus(f.app).observation, null)
  const desktop = await f.socket(); assert.equal(desktop.messages[0].keepAwake, 'always')
  desktop.ws.send(JSON.stringify(report)); await desktop.sync()
  assert.equal(availabilityPhase(availabilityStatus(f.app)), 'always')
  // A screen that never sleeps is switched on at the Mac, never with a phone's token.
  assert.equal((await f.call('PATCH', '/api/settings', { keepDisplayAwake: true }, paired.body.token)).status, 403)
  assert.equal((await f.call('PATCH', '/api/settings', { keepDisplayAwake: true })).body.keepDisplayAwake, true)
  phone.ws.send(JSON.stringify({ ...report, keepDisplayAwake: true, displayHolding: true, locked: false })); await phone.sync()
  assert.equal(availabilityPhase(availabilityStatus(f.app)), 'applying', 'a phone cannot confirm the display assertion')
})

test('display availability is additive for old clients and off cannot re-enable it on a later old-client request', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('GET', '/api/settings')).body.keepDisplayAwake, false)
  assert.equal((await f.call('PATCH', '/api/settings', { keepDisplayAwake: true })).body.keepDisplayAwake, false, 'requires always-awake')
  await f.call('PATCH', '/api/settings', { keepAwake: 'always', keepDisplayAwake: true })
  const desktop = await f.socket()
  assert.equal(desktop.messages[0].keepAwake, 'always'); assert.equal(desktop.messages[0].keepDisplayAwake, true)
  assert.equal((await f.call('PATCH', '/api/settings', { userName: 'Test' })).body.keepDisplayAwake, true)
  assert.equal((await f.call('PATCH', '/api/settings', { keepDisplayAwake: 'false' })).body.keepDisplayAwake, true)
  const disabled = (await f.call('PATCH', '/api/settings', { keepAwake: 'working' })).body
  assert.equal(disabled.keepAwake, 'working'); assert.equal(disabled.keepDisplayAwake, false)
  const old = (await f.call('PATCH', '/api/settings', { keepAwake: 'always' })).body
  assert.equal(old.keepAwake, 'always'); assert.equal(old.keepDisplayAwake, false)
  desktop.ws.close()
})

test('old socket reports cannot revive state, and client timestamps never extend freshness', async t => {
  const f = await fixture(t), old = {}, fresh = {}
  await f.call('PATCH', '/api/settings', { keepAwake: 'always' })
  assert.equal(reportAvailability(f.app, old, 1, report, 1000), true)
  assert.equal(reportAvailability(f.app, fresh, 2, { ...report, observedAt: '2999-01-01', ageMs: -1 }, 2000), true)
  forgetAvailability(f.app, old); assert.equal(availabilityPhase(availabilityStatus(f.app, 3000)), 'always')
  assert.equal(availabilityPhase(availabilityStatus(f.app, 32_000)), 'unavailable')
  forgetAvailability(f.app, fresh)
  assert.equal(reportAvailability(f.app, fresh, 2, report, 33_000), false)
  assert.equal(reportAvailability(f.app, old, 1, report, 33_000), false)
  assert.equal(availabilityStatus(f.app, 33_000).observation, null)
})

test('invalid observations cannot erase the last valid report; suspend and failure are explicit', async t => {
  const f = await fixture(t), owner = {}
  await f.call('PATCH', '/api/settings', { keepAwake: 'always' })
  reportAvailability(f.app, owner, 1, report, 1000)
  for (const value of [null, {}, { ...report, holding: 'true' }, { ...report, onBattery: undefined }]) assert.equal(reportAvailability(f.app, owner, 1, value, 2000), false)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 2000)), 'always')
  reportAvailability(f.app, owner, 1, { ...report, suspended: true }, 2000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 2001)), 'suspended')
  reportAvailability(f.app, owner, 1, { ...report, holding: false, error: true }, 2000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 2001)), 'error')
})

test('interactive is saved explicitly and only a fresh display and lock observation can confirm availability', async t => {
  const f = await fixture(t), owner = {}
  assert.equal((await f.call('GET', '/api/settings')).body.keepAwake, 'working')
  const desktop = await f.socket()
  const saved = (await f.call('PATCH', '/api/settings', { keepAwake: 'always', keepDisplayAwake: true })).body
  assert.equal(saved.keepAwake, 'always'); assert.equal(saved.keepDisplayAwake, true)
  await desktop.sync()
  assert.ok(desktop.messages.some(v => v.type === 'power.config' && v.keepAwake === 'always' && v.keepDisplayAwake))
  assert.equal(f.app.db.setting('power.keepAwake', ''), 'always')
  reportAvailability(f.app, owner, 100, report, 1000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 1001)), 'applying', 'old desktop report cannot prove the new preference')
  const interactive = { ...report, keepDisplayAwake: true, displayHolding: true, locked: false }
  reportAvailability(f.app, owner, 100, interactive, 1000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 1001)), 'interactive')
  assert.equal(availabilityPhase(availabilityStatus(f.app, 31000)), 'unavailable')
  for (const locked of [null, undefined]) {
    reportAvailability(f.app, owner, 100, { ...interactive, locked }, 1000)
    assert.equal(availabilityPhase(availabilityStatus(f.app, 1001)), 'unavailable')
  }
  reportAvailability(f.app, owner, 100, { ...interactive, displayHolding: false }, 1000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 1001)), 'error')
  reportAvailability(f.app, owner, 100, { ...interactive, displayHolding: false, locked: true }, 1000)
  assert.equal(availabilityPhase(availabilityStatus(f.app, 1001)), 'locked')
  for (const invalid of [{ displayHolding: 'true' }, { locked: 'false' }]) {
    assert.equal(reportAvailability(f.app, owner, 100, { ...interactive, ...invalid }, 1001), false)
  }
  assert.equal(availabilityPhase(availabilityStatus(f.app, 1002)), 'locked')
  desktop.ws.close()
})

test('real HTTP and WebSocket connect settings to the desktop controller, including restart', async t => {
  const f = await fixture(t), active = new Set<number>(), monitor = Object.assign(new EventEmitter(), { isOnBatteryPower: () => false, getSystemIdleState: () => 'active' })
  let id = 0
  const make = () => new KeepAwakeController({ token: () => admin, ready: () => true,
    dial: async path => new WebSocket(f.url.replace('http', 'ws') + path), monitor,
    blocker: { start() { active.add(++id); return id }, stop(n) { active.delete(n) }, isStarted: n => active.has(n) } })
  const first = make(); first.start(); t.after(() => first.stop())
  const phase = async (expected: string) => {
    const until = Date.now() + 2000
    let actual: string = ''
    while (Date.now() < until) {
      actual = availabilityPhase(availabilityStatus(f.app))
      if (actual === expected) return
      await new Promise(r => setTimeout(r, 5))
    }
    assert.equal(actual, expected)
  }
  await phase('idle'); assert.equal(active.size, 0)
  await f.call('PATCH', '/api/settings', { keepAwake: 'always' }); await phase('always'); assert.equal(active.size, 1)
  first.stop(); await phase('unavailable'); assert.equal(active.size, 0)
  const restarted = make(); restarted.start(); t.after(() => restarted.stop())
  await phase('always'); assert.equal(active.size, 1)
  await f.call('PATCH', '/api/settings', { keepAwake: 'always', keepDisplayAwake: true }); await phase('interactive'); assert.equal(active.size, 2)
  monitor.emit('lock-screen'); await phase('locked'); assert.equal(active.size, 1)
  monitor.emit('unlock-screen'); await phase('interactive'); assert.equal(active.size, 2)
  await f.call('PATCH', '/api/settings', { keepAwake: 'working' }); await phase('idle'); assert.equal(active.size, 0)
})
