import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { before } from 'node:test'
import { setLanguage } from '../src/i18n/index.ts'
import { GuestDesktop } from '../src/headless/desktop.ts'
import { guestDesktopRoutes } from '../src/api/guest-desktop.ts'
import { guestDesktopTools } from '../src/tools/guest-desktop.ts'
import type { ToolContext } from '../src/tools/types.ts'
import type { App } from '../src/app.ts'

before(() => { setLanguage('en') })

const session = 'a'.repeat(32), frame = 'b'.repeat(32)
const sample = { session, revision: 0, holder: 'owner', width: 1280, height: 800 }
test('guest transport validates frames, preserves uncertain input and never retransmits it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-guest-')), path = join(dir, 'control.sock')
  const seen: Record<string, unknown>[] = []
  let respond: (req: any) => unknown = () => ({ ...sample, frame, title: 'Editor', mime: 'image/jpeg', image: '/9j/AA==' })
  const peer = createServer({ allowHalfOpen: true }, socket => {
    let line = ''
    socket.on('data', bytes => { line += bytes })
    socket.on('end', () => {
      const req = JSON.parse(line)
      seen.push(req)
      const value = respond(req)
      if (value === undefined) socket.destroy()
      else socket.end(JSON.stringify({ ok: true, result: value }))
    })
  })
  await new Promise<void>((resolve, reject) => { peer.once('error', reject); peer.listen(path, resolve) })
  t.after(async () => {
    await new Promise<void>(resolve => peer.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })
  const desktop = new GuestDesktop(path)
  assert.equal((await desktop.observe('owner')).frame, frame)
  respond = () => ({ ...sample, platform: 'macos' })
  assert.equal((await desktop.status()).platform, 'macos')
  respond = () => ({ ...sample, platform: 'wayland', canPaste: true })
  assert.deepEqual(await desktop.status(), { ...sample, platform: 'wayland', canPaste: true })
  respond = () => ({ ...sample, platform: 'wayland', canPaste: 'true' })
  assert.equal((await desktop.status()).canPaste, false)
  respond = () => sample
  assert.equal((await desktop.status()).platform, undefined)
  respond = () => ({ ...sample, frame, title: 'Editor', unchanged: true })
  assert.equal('image' in await desktop.observe('owner', undefined, frame), false)
  await assert.rejects(desktop.observe('owner'), /Invalid desktop frame/)
  await assert.rejects(desktop.observe('owner', undefined, session), /Invalid desktop frame/)
  await assert.rejects(desktop.observe('owner', undefined, 'malformed'), /Invalid previous frame/)
  respond = () => undefined
  const action = { session, frame, id: 'one', action: { kind: 'key', key: 'Return' } }
  await assert.rejects(desktop.act('owner', action), /outcome is unknown/i)
  assert.equal(seen.filter(req => req.op === 'act').length, 1)
})

// This test takes control. The integration driver supplies the socket of its own newly-created project.
test('two phones, two chats and agent tools share an actual isolated desktop', {
  skip: process.env.FARO_TEST_ISOLATED_GUEST !== '1',
}, async t => {
  const desktop = new GuestDesktop()
  assert.equal((await desktop.status()).holder, 'owner')
  const chats = new Set(['desk_test', 'other_test'])
  const app = { conversations: { get(key: string) { assert.ok(chats.has(key)); return { id: key } } } } as App
  const routes = guestDesktopRoutes(app, desktop)
  const call = (route: number, device: string, chat = 'desk_test', body: any = {}, search = '') =>
    routes[route]!.handler({ params: { key: chat }, query: new URLSearchParams(search), who: { kind: 'device', deviceId: device, name: device, publicKey: null }, body }) as Promise<any>
  const ctx = (conversationId: string) => ({ conversationId, signal: new AbortController().signal }) as ToolContext
  const observe = guestDesktopTools.find(tool => tool.name === 'guest_desktop_observe')!
  const act = guestDesktopTools.find(tool => tool.name === 'guest_desktop_act')!
  t.after(async () => { await desktop.handoff('owner', await desktop.status()) })
  const initial = await call(0, 'phone')
  assert.equal(initial.mode, 'available')
  const mine = await call(2, 'phone', 'desk_test', { ...initial, change: 'take' })
  assert.equal(mine.mode, 'mine')
  const picture = await call(1, 'phone')
  assert.ok(picture.image.startsWith('/9j/'))
  for (const [device, chat] of [['tablet', 'desk_test'], ['phone', 'other_test']]) {
    const masked = await call(1, device!, chat!, {}, 'poll=1')
    assert.equal(masked.mode, 'busy')
    assert.equal(masked.holder, undefined)
    assert.equal(masked.image, undefined)
    await assert.rejects(call(1, device!, chat!), /not assigned/)
    await assert.rejects(call(2, device!, chat!, { ...mine, change: 'take' }), /control changed/)
    await assert.rejects(call(3, device!, chat!, { session: picture.session, frame: picture.frame, id: 'foreign', action: { kind: 'key', key: 'Tab' } }), /holds this desktop/)
  }
  await assert.rejects(observe.run({}, ctx('desk_test')), /holds this desktop/)
  const assigned = await call(2, 'phone', 'desk_test', { ...mine, change: 'give' })
  assert.equal(assigned.mode, 'chat')
  assert.equal((await call(1, 'tablet')).mode, 'chat')
  await assert.rejects(observe.run({}, ctx('other_test')), /holds this desktop/)
  const view = await observe.run({}, ctx('desk_test'))
  assert.equal(view.tainted, true)
  assert.ok(view.images?.[0]?.data.startsWith('/9j/'))
  const args = { ...JSON.parse(view.content), kind: 'open', app: 'editor', efecto: 'escribir', para_que: 'Open the editor' }
  const plan = await act.describe(args, ctx('desk_test'))
  assert.equal(plan.tier, 2)
  assert.equal((await act.describe({ ...args, efecto: 'pagar' }, ctx('desk_test'))).tier, 3)
  const result = await act.run(args, ctx('desk_test'))
  assert.equal(result.outcome, 'unverified')
  assert.equal(result.next, 'observe')
  await assert.rejects(act.run({ ...args, kind: 'key', key: 'Return' }, ctx('desk_test')), /request ID/)
  let editor = false
  for (let i = 0; i < 40 && !editor; i++) {
    editor = /mousepad/i.test((await call(1, 'tablet')).title)
    if (!editor) await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.ok(editor, 'Editor opened by the agent is visible to the phone')
  assert.equal((await call(2, 'phone', 'desk_test', { ...assigned, change: 'take' })).mode, 'mine')
  await assert.rejects(act.run(args, ctx('desk_test')), /holds this desktop/)
})
