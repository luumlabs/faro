import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Notifications } from '../src/services/basics.ts'
import { BrowserBridge } from '../src/services/bridge.ts'
import { NativeLive, nativeLive } from '../src/services/native-live.ts'
import { nativeViewState, touchNativeControl } from '../src/services/native-view-state.ts'
import {
  listActiveHandoffs,
  sweepStaleHandoffs,
  wireHandoffs,
} from '../src/services/handoff.ts'
import {
  MacEngine,
  setMacEngine,
  computerTools,
  nativeHandoffOwner,
  expireStaleMacHandoffs,
} from '../src/tools/computer.ts'
import { browserRoutes } from '../src/api/browser.ts'
import { computerRoutes } from '../src/api/computer.ts'
import { handoffRoutes } from '../src/api/handoffs.ts'
import { bus } from '../src/bus.ts'
import type { Principal } from '../src/api/auth.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'
import { HANDOFF_EXPIRE_MS, HANDOFF_IDLE_EXPIRE_MS, HANDOFF_STALE_MS } from '../../shared/handoffs.ts'

const mac: Principal = { kind: 'desktop', strong: false }
const phone: Principal = { kind: 'device', deviceId: 'iphone-1', name: 'iPhone', publicKey: null }

class FakeMacHelper extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  holder = 'agent'
  idleSeconds: number | null = 3600
  runningFlag = true
  override get running() { return this.runningFlag }
  override refreshProtectedInstallation() { return true }
  override follow() {}
  override async configure() {}
  override herIdleSeconds() { return Promise.resolve(this.idleSeconds) }
  override async call<T = any>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    if (cmd === 'handoff') {
      this.holder = 'person'
    } else if (cmd === 'handoff_end' || cmd === 'live_return') {
      this.holder = 'agent'
      if (args.handoffId) this.emit('event', { event: 'handback', handoffId: args.handoffId })
    } else if (cmd === 'live_take') {
      this.holder = 'person'
    } else if (cmd === 'state' || cmd === 'act') {
      if (this.holder === 'person') {
        const err: any = new Error('The person has control')
        err.code = 'person_control'
        throw err
      }
      return { app: { name: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 11 }, window: 'Nota', text: '[1] Window "Nota"', steps: [] } as T
    }
    return { ok: true } as T
  }
}

class FakeDesktopBrowser extends EventEmitter {
  readyState = 1
  sent: any[] = []
  controlId = 'ctrl_fixture_123456'
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    if (msg.op === 'takeover') {
      this.emit('message', JSON.stringify({ type: 'control', sessionKey: msg.params.sessionKey, holder: 'person', controlId: this.controlId, reason: 'handoff' }))
      this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'person', controlId: this.controlId } }))
    } else if (msg.op === 'release') {
      this.emit('message', JSON.stringify({ type: 'control', sessionKey: msg.params.sessionKey, holder: 'agent', controlId: msg.params.controlId ?? this.controlId, how: 'released', source: 'release' }))
      this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'agent' } }))
    } else if (msg.op === 'handback') {
      this.emit('message', JSON.stringify({ type: 'control', sessionKey: msg.params.sessionKey, holder: 'agent', controlId: msg.params.controlId, how: 'done', source: 'live' }))
      this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'agent', controlId: msg.params.controlId } }))
    } else if (msg.id) {
      this.emit('message', JSON.stringify({ id: msg.id, result: { url: 'https://example.test', title: 'Page', documentId: 'doc_1', ok: true } }))
    }
  }
  close() {}
}

function setupWorld(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-handoff-resilience-'))
  const db = new Db(dir)
  const at = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Rumbo', glyph: 'x', color: '#000', provider: 'p', model: 'm', created_at: at, updated_at: at })
  const conversations = new ConversationService(db, dir)
  const chatA = conversations.create('agt_1')
  const chatB = conversations.create('agt_1')
  const routineConv = conversations.create('agt_1', 'task', 'Rutina diaria')
  const notifications = new Notifications(db)
  const notices: any[] = []
  const origSend = notifications.send.bind(notifications)
  notifications.send = ((n: any) => {
    const sent = origSend(n)
    notices.push(sent)
    return sent
  }) as any
  const resumed: any[] = []
  const bridge = new BrowserBridge()
  const desktop = new FakeDesktopBrowser()
  bridge.attach(desktop as any)
  const helper = new FakeMacHelper()
  setMacEngine(helper)
  const app: any = {
    db,
    conversations,
    bridge,
    runtime: {
      isRunning: () => false,
      stop() {},
      resume: (...args: any[]) => resumed.push(['resume', ...args]),
      enqueue: (...args: any[]) => resumed.push(['enqueue', ...args]),
    },
    activity: { add() {} },
    notifications,
    options: { dataDir: dir },
  }
  wireHandoffs(app)
  const live = new NativeLive(app, () => helper)
  t.after(() => {
    live.close()
    setMacEngine(undefined)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const makeCtx = (conversationId: string, runId = `run_${conversationId}`): ToolContext => ({
    app,
    agent: { id: 'agt_1', name: 'Rumbo' } as any,
    conversationId,
    runId,
    depth: 0,
    signal: new AbortController().signal,
    tainted: false,
  })
  return { dir, db, app, conversations, bridge, desktop, helper, live, chatA, chatB, routineConv, notices, resumed, makeCtx }
}

const macTool = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>

test('mac_handoff exposes state in /api/state & listActiveHandoffs, returns cleanly via API even without NativeTarget, and never hangs forever after timeout', async (t) => {
  const w = setupWorld(t)
  // Force short timeout by patching db.setting
  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any

  const res = await macTool('mac_handoff').run({ reason: 'Introduce el código 2FA', motivo: 'codigo' }, w.makeCtx(w.chatA.id))
  assert.match(res.content, /todavía tiene el control/)
  assert.equal(nativeViewState(w.app).held, w.chatA.id)

  // State exposes who holds control, waiting=false, and canReturn=true even without a NativeTarget window
  const list = listActiveHandoffs(w.app)
  assert.equal(list.length, 1)
  assert.equal(list[0]!.surface, 'mac')
  assert.equal(list[0]!.conversationId, w.chatA.id)
  assert.equal(list[0]!.reason, 'handoff')
  assert.equal(list[0]!.waiting, false)
  assert.equal(list[0]!.why, 'Introduce el código 2FA')
  assert.equal(w.live.status(w.chatA.id, phone).holder, 'person')
  assert.equal(w.live.status(w.chatA.id, phone).canReturn, true)
  const unreadBefore = w.db.all('SELECT id FROM notifications WHERE thread = ? AND read = 0', `computer:${w.chatA.id}`)
  assert.equal(unreadBefore.length, 1)

  // Returning via /api/computer/:key/return succeeds even when no NativeTarget exists!
  const ret = computerRoutes(w.app).find((r) => r.path.endsWith('/return'))!
  await ret.handler({ params: { key: w.chatA.id }, body: {}, who: phone })
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(nativeHandoffOwner(w.chatA.id), undefined)
  assert.equal(listActiveHandoffs(w.app).length, 0)
  // Notification was marked read
  const unread = w.db.all('SELECT id FROM notifications WHERE thread = ? AND read = 0', `computer:${w.chatA.id}`)
  assert.equal(unread.length, 0)
  // Explicitly returning via UI resumes the chat once
  assert.equal(w.resumed.length, 1)
})

test('stale Mac handoff expires cleanly without disturbing an actively typing user and unblocks unrelated routines', async (t) => {
  const w = setupWorld(t)
  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any

  await macTool('mac_handoff').run({ reason: 'Escribe el código', motivo: 'codigo' }, w.makeCtx(w.chatA.id))
  const ctrl = nativeViewState(w.app).control!
  assert.ok(ctrl)

  // 1. User is actively typing on the Mac (idle = 2s) and handoff is only 5 min old -> MUST NOT expire!
  w.helper.idleSeconds = 2
  let now = ctrl.lastActivityAt + 5 * 60_000
  await expireStaleMacHandoffs(w.app, { now })
  assert.equal(nativeViewState(w.app).held, w.chatA.id, 'must respect active user during recent handoff')
  await assert.rejects(macTool('mac_ui').run({ app: 'TextEdit' }, w.makeCtx(w.routineConv.id)), /control/)

  // 2. Past stale threshold (e.g. 12 min) -> marked stale=true in state while still held if user is active
  now = ctrl.lastActivityAt + HANDOFF_STALE_MS + 1000
  await expireStaleMacHandoffs(w.app, { now })
  assert.equal(listActiveHandoffs(w.app)[0]?.stale, true)
  assert.equal(nativeViewState(w.app).held, w.chatA.id)

  // 3. User walked away (idle = 120s >= 60s) past idle-expire threshold -> expires cleanly without claiming Done!
  w.helper.idleSeconds = 120
  now = ctrl.lastActivityAt + HANDOFF_IDLE_EXPIRE_MS + 1000
  await expireStaleMacHandoffs(w.app, { now })
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(w.helper.holder, 'agent')
  assert.equal(w.resumed.length, 0, 'expired handoff must NEVER resume as human-confirmed')

  // Unrelated routine works cleanly now!
  const uiRes = await macTool('mac_ui').run({ app: 'TextEdit' }, w.makeCtx(w.routineConv.id))
  assert.match(uiRes.content, /TextEdit/)
})

test('a Mac hold nobody touched is kept while she works at the Mac, and given back cleanly once she is away', async (t) => {
  const w = setupWorld(t)
  nativeViewState(w.app).targets.set(w.chatA.id, { app: 'TextEdit', pid: 11 })
  await w.live.take(w.chatA.id, mac)
  w.helper.idleSeconds = 3 // She is typing at the Mac: her keys never touch the hold, only the live view does.

  const ctrl = nativeViewState(w.app).control!
  // However old the hold is, she may be using it: it stays hers.
  await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 })
  assert.equal(nativeViewState(w.app).held, w.chatA.id)
  await assert.rejects(macTool('mac_ui').run({ app: 'TextEdit' }, w.makeCtx(w.routineConv.id)), /control/)
  // She went away: given back in the background, without stealing the focus or resuming as done.
  w.helper.idleSeconds = 120
  await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 })
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(w.db.setting('computer.live.hold', null), null)
  assert.equal(w.resumed.length, 0)
  // Unrelated routine works!
  const uiRes = await macTool('mac_ui').run({ app: 'TextEdit' }, w.makeCtx(w.routineConv.id))
  assert.match(uiRes.content, /TextEdit/)
})

test('browser handoff detects stale holds, auto-releases expired holds without false Done resume, and unblocks routines', async (t) => {
  const w = setupWorld(t)
  await w.bridge.call('takeover', { sessionKey: w.routineConv.id })
  w.bridge.handoff(w.routineConv.id, { why: 'Resuelve el captcha', site: 'example.test' })
  assert.equal(w.bridge.isHeld(w.routineConv.id), true)

  // Another unrelated conversation is never blocked by routineConv's browser handoff
  await w.bridge.call('open', { sessionKey: w.chatB.id, url: 'https://example.test' })

  const ctrl = w.bridge.control(w.routineConv.id)!
  // Past stale threshold -> marked stale in controls() and listActiveHandoffs()
  await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_STALE_MS + 1000 })
  assert.equal(w.bridge.control(w.routineConv.id)?.stale, true)
  assert.equal(listActiveHandoffs(w.app).find((h) => h.conversationId === w.routineConv.id)?.stale, true)

  // Past expire threshold -> released (how: 'released', NOT 'done'!) so no false resume occurs
  await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 })
  assert.equal(w.bridge.isHeld(w.routineConv.id), false)
  assert.equal(w.resumed.length, 0, 'auto-expired browser handoff must release without claiming Done')
  assert.ok(w.desktop.sent.some((m) => m.op === 'release' && m.params.sessionKey === w.routineConv.id))
})

test('unified /api/handoffs routes list active handoffs and allow returning/releasing both surfaces cleanly', async (t) => {
  const w = setupWorld(t)
  // Start both a browser handoff (chatB) and a Mac handoff (chatA)
  await w.bridge.call('takeover', { sessionKey: w.chatB.id })
  w.bridge.handoff(w.chatB.id, { why: 'Inicia sesión', site: 'example.test' })
  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any
  await macTool('mac_handoff').run({ reason: 'Autoriza', motivo: 'persona' }, w.makeCtx(w.chatA.id))

  const routes = handoffRoutes(w.app)
  const listRoute = routes.find((r) => r.method === 'GET' && r.path === '/api/handoffs')!
  const returnRoute = routes.find((r) => r.method === 'POST' && r.path === '/api/handoffs/:surface/:key/return')!

  const listed: any = listRoute.handler({ params: {}, body: {}, query: new URLSearchParams(), who: phone } as any)
  assert.equal(listed.handoffs.length, 2)

  // Release browser handoff safely with mode='release' (does not resume)
  const browserRet: any = await returnRoute.handler({ params: { surface: 'browser', key: w.chatB.id }, body: { mode: 'release' }, query: new URLSearchParams(), who: phone } as any)
  assert.equal(browserRet.holder, 'agent')
  assert.equal(browserRet.how, 'released')
  assert.equal(w.bridge.isHeld(w.chatB.id), false)
  assert.equal(w.resumed.length, 0)

  // Return mac handoff with mode='done' from phone (even though it started on Mac without NativeTarget)
  const macRet: any = await returnRoute.handler({ params: { surface: 'mac', key: w.chatA.id }, body: { mode: 'done' }, query: new URLSearchParams(), who: phone } as any)
  assert.equal(macRet.holder, 'agent')
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(w.resumed.length, 1)

  // Browser release endpoint also works directly
  await w.bridge.call('takeover', { sessionKey: w.chatB.id })
  const bRel = browserRoutes(w.app).find((r) => r.path.endsWith('/release'))!
  const bRelRes: any = await bRel.handler({ params: { key: w.chatB.id }, body: {}, query: new URLSearchParams(), who: mac })
  assert.equal(bRelRes.holder, 'agent')
  assert.equal(w.bridge.isHeld(w.chatB.id), false)
})

test('C2-AUTH-RACE-01: Mac handoffs expose controlId and return/release endpoints reject inactive holds or mismatched controlIds with 409', async (t) => {
  const w = setupWorld(t)
  const hRoutes = handoffRoutes(w.app)
  const hReturn = hRoutes.find((r) => r.method === 'POST' && r.path === '/api/handoffs/:surface/:key/return')!
  const cReturn = computerRoutes(w.app).find((r) => r.path.endsWith('/return'))!
  const bRel = browserRoutes(w.app).find((r) => r.path.endsWith('/release'))!

  // Returning or releasing when nothing is held must fail 409, never 200
  await assert.rejects(async () => await hReturn.handler({ params: { surface: 'mac', key: w.chatA.id }, body: { mode: 'done' }, query: new URLSearchParams(), who: phone } as any), (e: any) => e.status === 409)
  await assert.rejects(async () => await cReturn.handler({ params: { key: w.chatA.id }, body: {}, who: phone }), (e: any) => e.status === 409)
  await assert.rejects(async () => await bRel.handler({ params: { key: w.chatB.id }, body: {}, query: new URLSearchParams(), who: mac }), (e: any) => e.status === 409)

  // Live Mac take on desktop exposes controlId and blocks stale controlId / unauthenticated device takeover without matching controlId
  nativeViewState(w.app).targets.set(w.chatA.id, { app: 'TextEdit', pid: 11 })
  await nativeLive(w.app).take(w.chatA.id, mac)
  const list = listActiveHandoffs(w.app)
  const macHold = list.find((h) => h.surface === 'mac' && h.conversationId === w.chatA.id)
  assert.ok(macHold?.controlId, 'Mac handoff must expose controlId for safe capability binding')

  // Stale/mismatched controlId from another tab/phone returns 409 and does NOT steal the newer hold
  await assert.rejects(
    async () => await hReturn.handler({ params: { surface: 'mac', key: w.chatA.id }, body: { mode: 'done', controlId: 'stale_old_lease_123' }, query: new URLSearchParams(), who: phone } as any),
    (e: any) => e.status === 409,
  )
  assert.equal(nativeViewState(w.app).held, w.chatA.id)

  // Phone without controlId cannot hijack desktop's live hold on /api/handoffs
  await assert.rejects(
    async () => await hReturn.handler({ params: { surface: 'mac', key: w.chatA.id }, body: { mode: 'done' }, query: new URLSearchParams(), who: phone } as any),
    (e: any) => e.status === 409,
  )
  assert.equal(nativeViewState(w.app).held, w.chatA.id)

  // Phone WITH valid matching controlId succeeds cleanly across devices
  const okRet: any = await hReturn.handler({ params: { surface: 'mac', key: w.chatA.id }, body: { mode: 'done', controlId: macHold!.controlId }, query: new URLSearchParams(), who: phone } as any)
  assert.equal(okRet.holder, 'agent')
  assert.equal(nativeViewState(w.app).held, undefined)

  // Stale browser controlId on /release also fails 409 and preserves newer browser hold
  await w.bridge.call('takeover', { sessionKey: w.chatB.id })
  await assert.rejects(
    async () => await bRel.handler({ params: { key: w.chatB.id }, body: { controlId: 'ctrl_wrong_old_999' }, query: new URLSearchParams(), who: mac }),
    (e: any) => e.status === 409,
  )
  assert.equal(w.bridge.isHeld(w.chatB.id), true)
})

test('C2-RACE-02: touch or replacement during async herIdleSeconds check prevents expireStaleMacHandoffs from killing active hold', async (t) => {
  const w = setupWorld(t)
  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any
  await macTool('mac_handoff').run({ reason: 'Escribe el código', motivo: 'codigo' }, w.makeCtx(w.chatA.id))
  const staleCtrl = nativeViewState(w.app).control!
  const touchedAt = staleCtrl.lastActivityAt + HANDOFF_IDLE_EXPIRE_MS + 1000

  let releaseIdle!: (secs: number | null) => void
  const origIdle = w.helper.herIdleSeconds.bind(w.helper)
  w.helper.herIdleSeconds = () => new Promise((resolve) => { releaseIdle = resolve })

  const sweeping = expireStaleMacHandoffs(w.app, { now: touchedAt })
  // Wait microtask until herIdleSeconds was called
  await new Promise((r) => setImmediate(r))
  // User sends activity on that hold right before herIdleSeconds resolves!
  touchNativeControl(w.app, w.chatA.id, touchedAt)
  releaseIdle(3600)

  const res = await sweeping
  assert.equal(res.expired, false, 'hold touched during async idle check must NOT be expired')
  assert.equal(nativeViewState(w.app).held, w.chatA.id)
  const unread = w.db.all('SELECT id FROM notifications WHERE thread = ? AND read = 0', `computer:${w.chatA.id}`)
  assert.equal(unread.length, 1, 'touched hold notifications must NOT be wiped')
  w.helper.herIdleSeconds = origIdle
})

test('C2-HANG-03: expiring an active mac_handoff wakes waiters cleanly without hanging and NativeLive.take preserves prior resumable flag', async (t) => {
  const w = setupWorld(t)
  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 10 * 60_000 : origSetting(key, fallback))) as any

  // Case 1: Active mac_handoff waiter wakes immediately when expired past HANDOFF_EXPIRE_MS
  const controller = new AbortController()
  const ctx = { ...w.makeCtx(w.chatA.id), signal: controller.signal }
  const handoffPromise = macTool('mac_handoff').run({ reason: 'Confirma', motivo: 'codigo' }, ctx)
  // Wait for handoff RPC + nativeViewState setup
  for (let i = 0; i < 40 && !nativeViewState(w.app).control?.waiting; i++) await new Promise((r) => setTimeout(r, 5))
  const ctrl = nativeViewState(w.app).control!
  assert.equal(ctrl.waiting, true)

  const race = await Promise.race([
    expireStaleMacHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 }).then(() => handoffPromise),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('mac_handoff hung waiting after expiration')), 1000)),
  ])
  assert.match(race.content, /expir/i)
  assert.doesNotMatch(race.content, /todavía tiene el control/)
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(w.resumed.length, 0)

  // Case 2: mac_handoff times out (waiting=false, resumable=true), then NativeLive.take migrates and giveBack STILL resumes
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any
  await macTool('mac_handoff').run({ reason: 'Escribe OTP', motivo: 'codigo' }, w.makeCtx(w.chatA.id))
  assert.equal(nativeViewState(w.app).control?.resumable, true)
  nativeViewState(w.app).targets.set(w.chatA.id, { app: 'TextEdit', pid: 11 })
  await w.live.take(w.chatA.id, phone)
  assert.equal(nativeViewState(w.app).control?.resumable, true, 'NativeLive.take must preserve resumable from prior mac_handoff')
  await w.live.giveBack(w.chatA.id, phone)
  assert.equal(w.resumed.length, 1, 'returning migrated live hold must resume conversation')
})

test('C2-WS-C6-04: handoffs.updated bus events always emit canonical { type, handoffs } across both browser and Mac transitions', async (t) => {
  const w = setupWorld(t)
  const events: any[] = []
  const off = bus.subscribe((e) => { if (e.type === 'handoffs.updated') events.push(e) })
  t.after(off)

  await w.bridge.call('takeover', { sessionKey: w.chatB.id })
  w.bridge.handoff(w.chatB.id, { why: 'Captcha', site: 'example.test' })
  await w.bridge.release(w.chatB.id)

  const origSetting = w.db.setting.bind(w.db)
  w.db.setting = ((key: string, fallback: unknown) => (key === 'tools.timeoutMs' ? 20 : origSetting(key, fallback))) as any
  await macTool('mac_handoff').run({ reason: 'Código', motivo: 'codigo' }, w.makeCtx(w.chatA.id))
  await nativeLive(w.app).returnControl(w.chatA.id, phone, 'release')

  assert.ok(events.length >= 5, `expected >= 5 handoffs.updated events across browser + mac lifecycle, got ${events.length}`)
  for (const ev of events) {
    assert.equal(ev.type, 'handoffs.updated')
    assert.ok(Array.isArray(ev.handoffs), `handoffs.updated must always carry handoffs[], got ${JSON.stringify(ev)}`)
  }
  assert.equal(events.at(-1)!.handoffs.length, 0)
})
