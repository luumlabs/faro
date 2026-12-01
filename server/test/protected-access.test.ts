import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { inProtectedScope, releaseProtectedScope } from '../src/services/protected-access.ts'
import { health } from '../src/services/health.ts'

function fixture() {
  const controller = new AbortController(), calls: any[] = []
  const endpoint = { path: `/tmp/faro-pa-${process.getuid!()}-ABC123/socket`, challenge: randomUUID(), pid: process.pid }
  let delay: Promise<void> | undefined
  // What the health board needs of a database: it starts empty and keeps nothing.
  const db = { setting: (_key: string, fallback: unknown) => fallback, setSetting() {}, run() {}, raw: { isOpen: true } }
  const ctx = { conversationId: randomUUID(), runId: randomUUID(), signal: controller.signal,
    app: { db, bridge: { async call(op: string, params: any) { calls.push({ op, params }); if (op === 'protected_scope') await delay; return { ok: true } } } } } as any
  const engine = { info: { protectedAccess: { installed: true, endpoint } }, async call(cmd: string, args: any) { calls.push({ cmd, args }); return {} as any }, cancel(reason: string) { calls.push({ cancel: reason }) } }
  return { ctx, engine, calls, controller, setDelay(promise: Promise<void>) { delay = promise }, end() { releaseProtectedScope(ctx) } }
}

test('native scope is bound to actual runtime IDs and revoked when that run ends', async () => {
  const f = fixture()
  try {
    const metadata = await inProtectedScope(f.ctx, f.engine, async metadata => metadata)
    assert.deepEqual(metadata, { _protected: { runId: f.ctx.runId, conversationId: f.ctx.conversationId } })
    assert.equal(f.calls[0].op, 'protected_scope')
    releaseProtectedScope({ runId: 'another', conversationId: f.ctx.conversationId })
    assert.equal(f.calls.length, 1)
    f.end()
    assert.equal(f.calls[1].op, 'protected_revoke')
    assert.equal(f.calls[2].cmd, 'protected_end')
  } finally { f.end() }
})

test('abort during desktop authorization never dispatches the native action', async () => {
  const f = fixture(); let release!: () => void
  f.setDelay(new Promise<void>(resolve => { release = resolve }))
  let executed = false
  try {
    const result = inProtectedScope(f.ctx, f.engine, async () => { executed = true })
    const rejected = assert.rejects(result)
    await new Promise(resolve => setImmediate(resolve))
    f.controller.abort(); release(); await rejected
    assert.equal(executed, false)
    assert.equal(f.calls.filter(c => c.op === 'protected_revoke').length, 1)
  } finally { release(); f.end() }
})

test('grant and operation remain serialized across concurrent reads', async () => {
  const f = fixture(); let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve }); const order: string[] = []
  try {
    const first = inProtectedScope(f.ctx, f.engine, async () => { order.push('first'); await held; order.push('end') })
    const second = inProtectedScope(f.ctx, f.engine, async () => { order.push('second') })
    await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(order, ['first'])
    release(); await Promise.all([first, second]); assert.deepEqual(order, ['first', 'end', 'second'])
  } finally { release(); f.end() }
})

test('an uninstalled component leaves ordinary unlocked computer use available', async () => {
  const f = fixture(); f.engine.info.protectedAccess.installed = false
  assert.deepEqual(await inProtectedScope(f.ctx, f.engine, async metadata => metadata), {})
  assert.equal(f.calls.length, 0)
})

test('an aborted later tool revokes the existing turn lease', async () => {
  const f = fixture()
  const later = new AbortController()
  try {
    await inProtectedScope(f.ctx, f.engine, async () => undefined)
    await inProtectedScope({ ...f.ctx, signal: later.signal }, f.engine, async () => { later.abort() })
    assert.equal(f.calls.filter(c => c.op === 'protected_revoke').length, 1)
    assert.equal(f.calls.filter(c => c.cmd === 'protected_end').length, 1)
  } finally { f.end() }
})

test('a step the installed protection refused is on the health board until one goes through, and leaves with the protection', async () => {
  const f = fixture()
  const refusal = (reason: string) => Object.assign(new Error('Protected access could not authorize this task'), { code: 'protected_unavailable', info: { reason } })
  try {
    const board = health(f.ctx.app.db)
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal('service') }))
    assert.equal(board.state('mac-protection'), 'degraded')
    const part = board.failing('es').find(p => p.id === 'mac-protection')!
    assert.match(part.detail, /Faro no puede usar las apps de la Mac/)
    assert.match(part.fix, /Ajustes › Esta Mac/)
    // Another protected task holding the Mac is no fault of the protection.
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal('busy') }))
    assert.equal(board.failing('es').find(p => p.id === 'mac-protection')!.failures, 1)
    // Any other failure says nothing of the protection; a step done says it works.
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw Object.assign(new Error('no such app'), { code: 'app_not_found' }) }))
    assert.equal(board.state('mac-protection'), 'degraded')
    await inProtectedScope(f.ctx, f.engine, async () => undefined)
    assert.equal(board.state('mac-protection'), 'ok')
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal('service') }))
    assert.equal(board.state('mac-protection'), 'degraded')
    f.engine.info.protectedAccess.installed = false
    await inProtectedScope(f.ctx, f.engine, async () => undefined)
    assert.equal(board.state('mac-protection'), undefined)
  } finally { f.end() }
})

/*
 * A step whose grant from the Faro app was missing or had lapsed, or a refusal that does not say why, is no sign that
 * the service is broken: reinstalling the protection (the board's fix, with her administrator password) would not
 * change it, and the model is told something else for it.
 */
test('only a refusal of the service itself puts the protection on the health board', async () => {
  const f = fixture()
  const refusal = (info?: Record<string, unknown>) => Object.assign(new Error('Protected access could not authorize this task'), { code: 'protected_unavailable', ...(info ? { info } : {}) })
  try {
    const board = health(f.ctx.app.db)
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal({ reason: 'grant' }) }))
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal() }))
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal({ reason: 'busy' }) }))
    assert.equal(board.state('mac-protection'), undefined)
    // Nor does any of them take a broken service off it.
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal({ reason: 'service' }) }))
    await assert.rejects(inProtectedScope(f.ctx, f.engine, async () => { throw refusal({ reason: 'grant' }) }))
    assert.equal(board.state('mac-protection'), 'degraded')
  } finally { f.end() }
})
