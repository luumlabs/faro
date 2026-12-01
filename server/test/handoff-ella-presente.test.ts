import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The Mac she holds (mac_handoff, or the live view) is never taken back while she may be using it. Her own keyboard and
 * mouse at the Mac never touch the hold's last activity (only a tap from the live view does), so how long the hold has
 * gone untouched says nothing about her: the sweep gives the Mac back only when the helper says she has been away for
 * a minute, never when it cannot say (no helper, a slow answer). A waiting mac_handoff hears «inactividad» only then;
 * when she gives the Mac back from the app without saying she finished, it hears that. Invented data only.
 */

import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Notifications } from '../src/services/basics.ts'
import { BrowserBridge } from '../src/services/bridge.ts'
import { NativeLive } from '../src/services/native-live.ts'
import { nativeViewState } from '../src/services/native-view-state.ts'
import { wireHandoffs, sweepStaleHandoffs } from '../src/services/handoff.ts'
import { MacEngine, setMacEngine, computerTools, expireStaleMacHandoffs, returnMacHandoff } from '../src/tools/computer.ts'
import type { Tool } from '../src/tools/types.ts'
import { HANDOFF_EXPIRE_MS, HANDOFF_IDLE_EXPIRE_MS, HANDOFF_USER_AWAY_SECONDS } from '../../shared/handoffs.ts'

class FakeMacHelper extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  holder = 'agent'
  idleSeconds: number | null = 0
  runningFlag = true
  override get running() {
    return this.runningFlag
  }
  override refreshProtectedInstallation() {
    return true
  }
  override follow() {}
  override async configure() {}
  override herIdleSeconds() {
    return Promise.resolve(this.idleSeconds)
  }
  override async call<T = any>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    if (cmd === 'handoff' || cmd === 'live_take') this.holder = 'person'
    else if (cmd === 'handoff_end' || cmd === 'live_return') this.holder = 'agent'
    else if (cmd === 'state' || cmd === 'act') {
      if (this.holder === 'person') {
        const err: any = new Error('The person has control')
        err.code = 'person_control'
        throw err
      }
      return { app: { name: 'Banco Inventado', bundleId: 'com.example.banco', pid: 11 }, window: 'Transferencia', text: '[1] Window "Transferencia"', steps: [] } as T
    }
    return { ok: true } as T
  }
}

function world(t: TestContext, timeoutMs = 20) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ella-presente-'))
  const db = new Db(dir)
  const at = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Rumbo', glyph: 'x', color: '#000', provider: 'p', model: 'm', created_at: at, updated_at: at })
  const conversations = new ConversationService(db, dir)
  const chat = conversations.create('agt_1')
  const routine = conversations.create('agt_1', 'task', 'Rutina inventada')
  const helper = new FakeMacHelper()
  setMacEngine(helper)
  const resumed: unknown[] = []
  const app: any = {
    db,
    conversations,
    bridge: new BrowserBridge(),
    runtime: { isRunning: () => false, stop() {}, resume: (...a: unknown[]) => resumed.push(a), enqueue: (...a: unknown[]) => resumed.push(a) },
    activity: { add() {} },
    notifications: new Notifications(db),
    options: { dataDir: dir },
  }
  wireHandoffs(app)
  const live = new NativeLive(app, () => helper)
  const setting = db.setting.bind(db)
  db.setting = ((k: string, f: unknown) => (k === 'tools.timeoutMs' ? timeoutMs : setting(k, f))) as any
  t.after(() => {
    live.close()
    setMacEngine(undefined)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (conversationId: string) => ({ app, agent: { id: 'agt_1', name: 'Rumbo' }, conversationId, runId: `run_${conversationId}`, depth: 0, signal: new AbortController().signal, tainted: false }) as any
  const tool = (name: string) => computerTools.find((x) => x.name === name) as Tool<any>
  const ended = () => helper.calls.filter((c: any) => c.cmd === 'handoff_end' || c.cmd === 'live_return').length
  return { app, helper, live, chat, routine, ctx, tool, ended, resumed }
}

const waiting = async (w: ReturnType<typeof world>) => {
  for (let i = 0; i < 100 && !nativeViewState(w.app).control?.waiting; i++) await new Promise((r) => setTimeout(r, 5))
  return nativeViewState(w.app).control!
}

test('while she types at the Mac, the hold of a mac_handoff is kept past 15 and 30 minutes, and a routine stays out', async (t) => {
  const w = world(t)
  await w.tool('mac_handoff').run({ reason: 'Escribe tu contraseña del banco y confirma', motivo: 'persona' }, w.ctx(w.chat.id))
  const ctrl = nativeViewState(w.app).control!
  w.helper.idleSeconds = 0
  for (const after of [HANDOFF_IDLE_EXPIRE_MS + 1000, HANDOFF_EXPIRE_MS + 1000, 6 * HANDOFF_EXPIRE_MS]) {
    const r = await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + after })
    assert.equal(r.mac.expired, false, `+${after} ms`)
    assert.equal(nativeViewState(w.app).held, w.chat.id)
  }
  assert.equal(w.ended(), 0, 'her panel stays and the helper keeps refusing agents')
  await assert.rejects(w.tool('mac_ui').run({ app: 'Banco Inventado' }, w.ctx(w.routine.id)), /control/)
})

test('when the helper cannot say how long she has been idle, she counts as present', async (t) => {
  const w = world(t)
  await w.tool('mac_handoff').run({ reason: 'Confirma el pago en la app', motivo: 'persona' }, w.ctx(w.chat.id))
  const ctrl = nativeViewState(w.app).control!
  w.helper.idleSeconds = null
  for (const after of [HANDOFF_IDLE_EXPIRE_MS + 1000, HANDOFF_EXPIRE_MS + 1000]) {
    const r = await expireStaleMacHandoffs(w.app, { now: ctrl.lastActivityAt + after })
    assert.equal(r.expired, false)
    assert.equal(nativeViewState(w.app).held, w.chat.id)
  }
  // Nor when the helper is not running at all.
  w.helper.idleSeconds = HANDOFF_USER_AWAY_SECONDS * 10
  w.helper.runningFlag = false
  assert.equal((await expireStaleMacHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 })).expired, false)
  assert.equal(nativeViewState(w.app).held, w.chat.id)
})

test('a live-view hold she took is kept while she works at the Mac, however long ago her last tap was', async (t) => {
  const w = world(t)
  nativeViewState(w.app).targets.set(w.chat.id, { app: 'TextEdit', pid: 11 })
  await w.live.take(w.chat.id, { kind: 'desktop', strong: false })
  w.helper.idleSeconds = 3
  const ctrl = nativeViewState(w.app).control!
  const r = await sweepStaleHandoffs(w.app, { now: ctrl.lastActivityAt + 2 * HANDOFF_EXPIRE_MS })
  assert.equal(r.mac.expired, false)
  assert.equal(nativeViewState(w.app).held, w.chat.id)
  assert.equal(w.ended(), 0)
})

test('after a restart, a live-view hold saved long ago is hers again until the helper says she is away', async (t) => {
  const w = world(t)
  nativeViewState(w.app).targets.set(w.chat.id, { app: 'TextEdit', pid: 11 })
  await w.live.take(w.chat.id, { kind: 'desktop', strong: false })
  w.live.close()
  // Her last tap in the live view was two hours ago; since then she has worked at the Mac with her own hands.
  const saved = w.app.db.setting('computer.live.hold', null)
  const old = Date.now() - 2 * 60 * 60_000
  w.app.db.setSetting('computer.live.hold', { ...saved, since: old, lastActivityAt: old })
  // A fresh process reads both views of the hold from the setting again.
  assert.equal(nativeViewState({ ...w.app }).held, w.chat.id)
  const app = { ...w.app }
  const restored = new NativeLive(app, () => w.helper)
  t.after(() => restored.close())
  assert.equal(nativeViewState(app).held, w.chat.id)
  w.helper.idleSeconds = 0
  assert.equal((await expireStaleMacHandoffs(app)).expired, false)
  w.helper.idleSeconds = null
  assert.equal((await expireStaleMacHandoffs(app)).expired, false)
  assert.equal(nativeViewState(app).held, w.chat.id)
  w.helper.idleSeconds = HANDOFF_USER_AWAY_SECONDS + 5
  assert.equal((await expireStaleMacHandoffs(app)).expired, true)
  assert.equal(nativeViewState(app).held, undefined)
  assert.equal(app.db.setting('computer.live.hold', null), null)
})

test('a waiting mac_handoff is told «inactividad» only once she has been away, and never resumes as done', async (t) => {
  const w = world(t, 60 * 60_000)
  w.helper.idleSeconds = 0
  const run = w.tool('mac_handoff').run({ reason: 'Paga en la app del banco', motivo: 'persona' }, w.ctx(w.chat.id))
  const ctrl = await waiting(w)
  assert.equal((await expireStaleMacHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_EXPIRE_MS + 1000 })).expired, false)
  assert.equal(nativeViewState(w.app).control?.waiting, true)
  // She went away from the Mac a while ago.
  w.helper.idleSeconds = HANDOFF_USER_AWAY_SECONDS + 5
  assert.equal((await expireStaleMacHandoffs(w.app, { now: ctrl.lastActivityAt + HANDOFF_IDLE_EXPIRE_MS + 1000 })).expired, true)
  const out = await run
  assert.match(out.content, /inactividad/)
  assert.equal(nativeViewState(w.app).held, undefined)
  assert.equal(w.resumed.length, 0)
})

test('a waiting mac_handoff she gives back from the app without saying she finished is told so, not «inactividad»', async (t) => {
  const w = world(t, 60 * 60_000)
  const run = w.tool('mac_handoff').run({ reason: 'Revisa la transferencia', motivo: 'persona' }, w.ctx(w.chat.id))
  await waiting(w)
  assert.equal((await returnMacHandoff(w.app, w.chat.id, { mode: 'release' })).returned, true)
  const out = await run
  assert.doesNotMatch(out.content, /inactividad/)
  assert.match(out.content, /sin decir que terminó/)
  assert.equal(nativeViewState(w.app).held, undefined)
})
