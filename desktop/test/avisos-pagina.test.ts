import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The app is bundled; Node tests resolve its extensionless local imports without loading Electron.
registerHooks({ resolve(spec, ctx, next) { try { return next(spec, ctx) } catch (error) { if (spec.startsWith('.') && !/\.[cm]?[jt]s$/.test(spec)) return next(`${spec}.ts`, ctx); throw error } } })
const { MacNotices } = await import('../src/notifications.ts')

test('renderer notification buttons retain their original IDs through the native callback and disk record', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-notice-page-'))
  class Notification extends EventEmitter {
    static shown: Notification[] = []
    static isSupported = () => true
    options: any
    constructor(options: any) { super(); this.options = options }
    show() { Notification.shown.push(this) }
    close() {}
  }
  const calls: any[] = []
  const ask = { id: 'ask_fixture', status: 'open', replyPolicy: 'choice_only', options: [{ id: 'private-v1-ready', label: 'Ya la desbloqueé' }, { id: 'private-v1-wait', label: 'Ahora no puedo' }] }
  const mac = new MacNotices({ electron: { Notification, powerMonitor: { on() {}, getSystemIdleTime: () => 0 } }, async dial() { throw new Error('No network') }, async call(method: string, path: string, body: unknown) { calls.push({ method, path, body }); return method === 'GET' ? ask : {} }, ready: () => true, token: () => '', window: () => undefined, pageReady: () => false, reveal() {}, command() {}, proof: () => '', dataDir: dir, log() {} } as any)
  t.after(() => { mac.stop(); rmSync(dir, { recursive: true, force: true }) })
  const show = (ids: string[]) => mac.show('Synthetic fixture', 'Fixture only', { id: `ntf_${Notification.shown.length}`, tap: { askId: ask.id, askOptionIds: ids, replyPolicy: 'choice_only', target: { kind: 'today' } }, actions: ask.options.map(o => o.label), reply: 'Must not be offered' })
  show(ask.options.map(o => o.id))
  assert.equal(Notification.shown[0]!.options.hasReply, undefined)
  Notification.shown[0]!.emit('action', { actionIndex: 1 })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.body), [{ option: 'private-v1-wait' }])
  const stored = JSON.parse(readFileSync(join(dir, 'notices-shown.json'), 'utf8'))
  assert.deepEqual(stored[0].actionIds, ask.options.map(o => o.id))
  calls.length = 0
  show(['o1', 'o2'])
  Notification.shown.at(-1)!.emit('action', { actionIndex: 0 })
  await new Promise(r => setImmediate(r))
  assert.equal(calls.some(c => c.method === 'POST'), false, 'old label/index cannot select a new option')
})
