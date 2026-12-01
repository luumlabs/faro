import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import * as rules from '../src/api/notices/rules.ts'

// Execute the production module with only its native/network/storage boundaries replaced. No app or Keychain.
function fixture(os: 'ios' | 'android' = 'ios', overrides: Record<string, unknown> = {}) {
  const values = new Map<string, string>(), registrations: any[] = [], configurations: any[] = [], categories: any[] = []
  let asks: any[] = [], push: () => Promise<{ token: string }> = () => new Promise(() => {})
  let status: any = { configured: false, pushAvailable: true, environment: 'development', topic: 'test', apnsToken: 'cached' }
  const native = {
    status: async () => status,
    registerPush: () => push(),
    registerCategories: async (o: any) => { categories.push(o) },
    configure: async (o: any) => { configurations.push(o); status = { ...status, configured: true, host: o.host } },
  }
  const boundaries = {
    mobileOS: () => os, registerPlugin: () => native, t: (key: string) => key, lockSafe: (s: string) => s,
    savedPairing: () => ({ mode: 'tailscale', host: 'fake.mac', port: 80 }), storedDeviceToken: async () => 'device', tokenHash: async () => 'hash',
    api: () => ({ post: async (path: string, body: any) => { registrations.push({ path, body }); return { fetchToken: 'fake-fetch', key: 'fake-key' } } }),
    getState: () => ({ asks }), hasClient: () => true,
    local: async () => ({ ln: { registerActionTypes: (options: any) => { assert.equal(os, 'android'); categories.push(options) } } }),
    ...rules,
    ...overrides,
    localStorage: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v) },
  }
  const source = readFileSync(new URL('../src/api/notices/iphone.ts', import.meta.url), 'utf8').replace(/^import .*\n/gm, '')
  const module = { exports: {} as any }
  new Function('module', 'exports', ...Object.keys(boundaries), transformSync(source, { loader: 'ts', format: 'cjs' }).code)(module, module.exports, ...Object.values(boundaries))
  return { phone: module.exports, registrations, configurations, categories, setPush: (p: typeof push) => { push = p }, setAsks: (a: any[]) => { asks = a } }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

test('C102: background configuration completes while APNs is silent, then timeout releases single-flight for a retry', async () => {
  const f = fixture()
  let timeout!: (e: Error) => void
  f.setPush(() => new Promise((_r, reject) => { timeout = reject }))
  const first = f.phone.setupLockScreen()
  assert.equal(f.phone.setupLockScreen(), first)
  await tick()
  assert.equal(f.configurations.length, 1, 'no APNs result is needed to store the fetch token and notice key')
  assert.equal(f.registrations[0].body.apnsToken, 'cached')
  assert.equal(f.configurations[0].fetchToken, 'fake-fetch')
  timeout(new Error('native APNs deadline'))
  await first
  f.setPush(async () => ({ token: 'new-token' }))
  await f.phone.setupLockScreen()
  assert.equal(f.configurations.length, 2)
  assert.equal(f.registrations[1].body.apnsToken, 'new-token')
})

test('C102: a prompt new APNs token updates the initial cached registration without losing background credentials', async () => {
  const f = fixture()
  f.setPush(async () => ({ token: 'fresh' }))
  await f.phone.setupLockScreen()
  assert.deepEqual(f.registrations.map((r) => r.body.apnsToken), ['cached', 'fresh'])
  assert.equal(f.configurations.length, 2)
})

test('C101: open question actions use the native merge path even when this page knows no questions', async () => {
  const f = fixture()
  await f.phone.registerAskTypes()
  assert.equal(f.categories.length, 1)
  assert.equal(f.categories[0].types.length, 0)
  f.setAsks([{ id: 'ask-private', status: 'open', replyPolicy: 'choice_only', options: [{ id: 'yes', label: 'Done' }] }])
  await f.phone.registerAskTypes()
  const type = f.categories[1].types[0]
  assert.equal(type.id, 'faro-ask-ask-private')
  assert.equal(type.actions.length, 1)
  assert.equal(type.actions[0].requiresAuthentication, true)
  assert.equal(type.actions[0].foreground, true)
})

test('Android leaves APNs registration and iOS notification categories alone', async () => {
  const f = fixture('android')
  await f.phone.registerAskTypes()
  await f.phone.setupLockScreen()
  assert.equal(f.registrations.length, 0)
  assert.equal(f.categories.length, 0)
})

test('mobile reconciles edited, moved, legacy and removed reminders, including edits arriving during sync', async () => {
  const at = new Date(Date.now() + 3_600_000).toISOString()
  const target = { kind: 'conversation', agentId: 'agent_1', conversationId: 'chat_1' }
  const first = { key: 'occurrence', kind: 'reminder', at, title: 'Old title', body: 'Reminder', target }
  const id = rules.numericId('sched:occurrence')
  const pending = new Map<number, any>([[id, { id, title: first.title, body: first.body, extra: { faro: { scheduled: 'reminder', target } } }], [9, { id: 9, title: 'Other' }]])
  const writes: number[] = [], cancelled: number[] = []
  let upcoming: any = [first]
  let resume!: () => void
  let hold = new Promise<void>(resolve => { resume = resolve })
  let reads = 0
  const client = { get: async () => { reads++; const snapshot = upcoming; await hold; return { upcoming: snapshot } } }
  const ln = {
    getPending: async () => ({ notifications: [...pending.values()] }),
    schedule: async ({ notifications }: any) => { for (const n of notifications) { writes.push(n.id); pending.set(n.id, n) } },
    cancel: async ({ notifications }: any) => { for (const n of notifications) { cancelled.push(n.id); pending.delete(n.id) } },
    checkExactNotificationSetting: async () => ({ exact_alarm: 'denied' }),
  }
  const { phone } = fixture('android', { api: () => client, local: async () => ({ ln }) })
  const running = phone.syncSchedule()
  upcoming = [{ ...first, title: 'Revised', body: 'Changed', target: { ...target, conversationId: 'chat_2' } }]
  assert.equal(phone.syncSchedule(), running)
  resume()
  await running
  assert.equal(reads, 2)
  assert.deepEqual(writes, [id, id])
  assert.equal(pending.get(id).extra.faro.target.conversationId, 'chat_2')
  assert.equal(pending.get(id).title, 'Revised')
  assert.equal(pending.get(id).body, 'Changed')
  hold = Promise.resolve()
  await phone.syncSchedule()
  assert.equal(writes.length, 2, 'an unchanged reminder stays armed')
  const later = new Date(Date.parse(at) + 3_600_000).toISOString()
  upcoming = [{ ...first, at: later }]
  await phone.syncSchedule()
  assert.equal(pending.get(id).schedule.at.toISOString(), later)
  upcoming = undefined
  await phone.syncSchedule()
  assert.ok(pending.has(id), 'a response without a schedule must not erase the phone schedule')
  upcoming = [{ ...first, at: '2000-01-01T01:00:00.000Z' }]
  await phone.syncSchedule()
  assert.deepEqual(cancelled, [id])
  assert.deepEqual([...pending.keys()], [9])
})
