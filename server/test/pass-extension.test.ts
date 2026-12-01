import { test } from 'node:test'
import assert from 'node:assert/strict'
import { passExtensionRoutes } from '../src/api/pass-extension.ts'

function fixture() {
  const settings = new Map<string, unknown>(), calls: {op: string; params: any}[] = []
  let active = false
  const app: any = {
    db: { setting: (k: string, d: unknown) => settings.get(k) ?? d, setSetting: (k: string, v: unknown) => settings.set(k, v) },
    agents: { get: (id: string) => ({id}) }, profiles: { jar: (id: string) => ({agentId:id,legacy:false}) },
    conversations: { current: (id: string) => ({id:`chat_${id}`,agentId:id,kind:'chat'}), get: (id: string) => ({id,agentId:'another',kind:'chat'}) },
    bridge: { connected: true, work: undefined as undefined | (() => Promise<void>), call: async (op: string, params: any) => {
      calls.push({op,params})
      if (op === 'pass_open') { await app.bridge.work?.(); active = true }
      if (op === 'pass_close' || op === 'pass_clear') active = false
      return {available:true,active,version:'fixture',tabs:[],conversationId:active?'chat_a':undefined}
    } },
  }
  const routes = passExtensionRoutes(app)
  /** `who`: the Mac app unless a test says a paired phone. */
  const invoke = (action: string, body: any = {}, id = 'a', who: any = { kind: 'desktop', strong: false }) => {
    const route = routes.find(r => r.path === `/api/agents/:id/browser/pass${action ? '/'+action : ''}`)!
    return (route.handler as any)({params:{id},body,who})
  }
  return {app,calls,invoke}
}
test('viewing extension status does not activate it; activation is explicit and isolated to the chosen profile', async () => {
  const f = fixture()
  assert.equal((await f.invoke('')).enabled, false)
  assert.ok(f.calls.every(c => c.op === 'pass_status'))
  await assert.rejects(f.invoke('open'), /Activa/)
  await assert.rejects(f.invoke('enable', {enabled:'true'}), /Activa/)
  await f.invoke('enable', {enabled:true})
  assert.equal((await f.invoke('', {}, 'b')).enabled, false)
  assert.equal((await f.invoke('open')).active, true)
  assert.equal(f.calls.find(c => c.op === 'pass_open')?.params.agentId, 'a')
  await assert.rejects(f.invoke('open', {conversationId:'foreign'}), /chat/)
})
test('revoke behind an opening finishes unloaded and cannot silently reopen', async () => {
  const f = fixture(); await f.invoke('enable', {enabled:true})
  let finish!: () => void, entered!: () => void
  const ready = new Promise<void>(r => entered=r)
  f.app.bridge.work = () => { entered(); return new Promise<void>(r => finish=r) }
  const opening = f.invoke('open'); await ready
  const revoke = f.invoke('revoke'); finish()
  await opening
  const final = await revoke
  assert.equal(final.enabled, false); assert.equal(final.active, false)
  assert.ok(f.calls.findIndex(c => c.op === 'pass_close') > f.calls.findIndex(c => c.op === 'pass_open'))
  await assert.rejects(f.invoke('open'), /Activa/)
})
test('clear uses exclusive host erasure and only reports revoked after the host succeeds', async () => {
  const f = fixture(); await f.invoke('enable', {enabled:true})
  const result = await f.invoke('clear')
  assert.equal(result.enabled, false); assert.equal(result.active, false)
  assert.deepEqual(f.calls.filter(c => c.op !== 'pass_status').map(c => c.op), ['pass_open','pass_clear'])
  await f.invoke('enable', {enabled:true}); f.app.bridge.connected = false
  await assert.rejects(f.invoke('clear'), /Mac/)
  assert.equal((await f.invoke('')).enabled, true)
  assert.equal((await f.invoke('revoke')).enabled, false)
})
test('from a paired phone: only looking, closing and taking the permission back; nothing that opens her password manager', async () => {
  const f = fixture(), phone = { kind: 'device', deviceId: 'dev_1', name: 'iPhone' }
  // The token alone cannot switch it on, open it (the window would then be hers to drive and read remotely), pick a
  // tab, show its popup or run the erasure that loads it.
  for (const action of ['enable', 'open', 'tab', 'popup', 'clear']) await assert.rejects(f.invoke(action, { enabled: true }, 'a', phone), (e: any) => e.status === 403, action)
  assert.equal((await f.invoke('', {}, 'a', phone)).enabled, false)
  assert.ok(f.calls.every(c => c.op === 'pass_status'), 'nothing reached the Mac')
  // Switched on and opened at the Mac, the phone still cannot open it again; it can close it and take it back.
  await f.invoke('enable', { enabled: true }); await f.invoke('open')
  await assert.rejects(f.invoke('open', {}, 'a', phone), (e: any) => e.status === 403)
  assert.equal((await f.invoke('close', {}, 'a', phone)).active, false)
  assert.equal((await f.invoke('revoke', {}, 'a', phone)).enabled, false)
})
