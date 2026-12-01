import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

/*
 * «Unir con otra Mac» while «Encendiendo el faro…» still waits for the private network (review of 13 Nov 2026). The
 * boot already on its way landed after she left, and took the pairing screen from her: the old Mac's «Conectando»
 * when the node came up, «No llego a tu Mac» when it gave up after a minute, or the private network's screen with a
 * listener that booted the old pairing again. A boot she left behind, or that a newer one replaced, now changes nothing.
 *
 * The hook runs for real; React, the iPhone's plugins, the store and the client are fakes this file drives.
 */

interface Later<T> {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
}
const later = <T,>(): Later<T> => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)))
  return { promise, resolve, reject }
}

interface Listener {
  name: string
  cb: (s: any) => void
  removed: boolean
}
const fake = {
  states: [] as { initial: unknown; value: unknown }[],
  /** One per resolveConnection: the test answers each when it wants. */
  asked: [] as Later<unknown>[],
  attached: [] as unknown[],
  listeners: [] as Listener[],
  /** While set, the private network's «status» listener is registered only once it resolves. */
  statusGate: null as Later<void> | null,
  snapshot: async (): Promise<{ state: string }> => ({ state: 'needsLogin' }),
  saved: true,
  resolveConnection() {
    const l = later<unknown>()
    fake.asked.push(l)
    return l.promise
  },
  async addListener(name: string, cb: (s: any) => void) {
    const l: Listener = { name, cb, removed: false }
    fake.listeners.push(l)
    if (name === 'status' && fake.statusGate) await fake.statusGate.promise
    return { remove: async () => void (l.removed = true) }
  },
}
;(globalThis as any).__bootFake = fake
// The hook also listens for the app coming back (a page with no document of its own here).
;(globalThis as any).document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }

const FAKES: Record<string, string> = {
  react: `const f = globalThis.__bootFake
export const useState = (initial) => { const s = { initial, value: initial }; f.states.push(s); return [initial, (v) => void (s.value = v)] }
export const useRef = (current) => ({ current })
export const useEffect = (effect) => void effect()`,
  platform: `const f = globalThis.__bootFake
export const platform = 'mobile'
export const FaroTailscale = { addListener: (name, cb) => f.addListener(name, cb), status: () => f.snapshot() }
export const resolveConnection = () => f.resolveConnection()
export const savedPairing = () => (f.saved ? { host: 'mac-vieja', port: 1 } : null)
export const forgetRefusedPairing = async () => true
export const keychainClosed = (e) => !!(e && e.keychain)
export const resetTailnetPort = () => {}`,
  store: `const f = globalThis.__bootFake
export const hasClient = () => false
export const api = () => undefined
export const attachClient = (c) => void f.attached.push(c.conn)
export const detachClient = () => {}`,
  client: `export class FaroClient { constructor(conn) { this.conn = conn } }`,
}
registerHooks({
  resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/ui/src/api/boot.ts')) return next(specifier, context)
    const name = specifier === 'react' ? 'react' : /^\.\/(platform|store|client)\.ts$/.exec(specifier)?.[1]
    return name ? { url: `faro-fake:${name}`, shortCircuit: true } : next(specifier, context)
  },
  load(url, context, next) {
    return url.startsWith('faro-fake:') ? { format: 'module', source: FAKES[url.slice('faro-fake:'.length)], shortCircuit: true } : next(url, context)
  },
})
const { useBoot } = await import('../src/api/boot.ts')

const settle = () => new Promise((r) => setImmediate(r))
const phase = () => fake.states.find((s) => s.initial === 'boot')?.value
const status = () => fake.listeners.filter((l) => l.name === 'status')
/** The iPhone opens Faro: the hook mounts and its first boot waits for the Mac. */
async function open() {
  Object.assign(fake, { states: [], asked: [], attached: [], listeners: [], statusGate: null, saved: true, snapshot: async () => ({ state: 'needsLogin' }) })
  const hook = useBoot()
  await settle()
  assert.equal(phase(), 'boot')
  assert.equal(fake.asked.length, 1)
  return hook
}
const old = { baseUrl: 'http://127.0.0.1:1', token: 'vieja' }
const needsLogin = Object.assign(new Error('tailnet'), { tailnet: { state: 'NeedsLogin', authURL: 'https://login.tailscale.com/a/x' } })

test('a node that becomes ready before its listener is registered reconnects without another event', async () => {
  await open()
  fake.statusGate = later()
  fake.asked[0].reject(needsLogin)
  await settle()
  fake.snapshot = async () => ({ state: 'running' })
  fake.statusGate.resolve()
  await settle()
  assert.equal(fake.asked.length, 2)
  fake.asked[1].resolve(old)
  await settle()
  assert.equal(phase(), 'ready')
  assert.deepEqual(fake.attached, [old])
})

test('a late snapshot cannot undo a newer event asking for device approval', async () => {
  await open()
  const snapshot = later<{ state: string }>()
  fake.snapshot = () => snapshot.promise
  fake.asked[0].reject(needsLogin)
  await settle()
  status()[0].cb({ state: 'needsMachineAuth' })
  snapshot.resolve({ state: 'running' })
  await settle()
  assert.equal(fake.asked.length, 1)
  assert.equal(phase(), 'tailnet')
  assert.deepEqual(fake.states.find(s => s.initial === null)?.value, { state: 'needsMachineAuth' })
})

test('she leaves while the node comes up: the old Mac reached afterwards is not connected over the pairing screen', async () => {
  const { leave } = await open()
  leave()
  assert.equal(phase(), 'unpaired')
  fake.asked[0].resolve(old)
  await settle()
  assert.equal(phase(), 'unpaired')
  assert.deepEqual(fake.attached, [])
})

test('she leaves, and the private network gives up a minute later: no «No llego a tu Mac» over the pairing screen', async () => {
  const { leave } = await open()
  leave()
  fake.asked[0].reject(new Error('timeout'))
  await settle()
  assert.equal(phase(), 'unpaired')
})

test('she leaves, and the node asks for a sign-in: no private-network screen, and nothing listens to boot the old pairing', async () => {
  const { leave } = await open()
  leave()
  fake.asked[0].reject(needsLogin)
  await settle()
  assert.equal(phase(), 'unpaired')
  assert.deepEqual(status(), [])
})

test('she leaves while the node\'s listener is being registered: it goes as soon as it exists', async () => {
  const { leave } = await open()
  fake.statusGate = later()
  fake.asked[0].reject(needsLogin)
  await settle()
  assert.equal(phase(), 'tailnet')
  leave()
  fake.statusGate.resolve()
  await settle()
  assert.equal(status().length, 1)
  assert.equal(status()[0].removed, true)
  // Even if the plugin still told it the node runs, no boot of the old pairing follows.
  status()[0].cb({ state: 'running' })
  await settle()
  assert.equal(phase(), 'unpaired')
  assert.equal(fake.asked.length, 1)
})

test('pairing (or «Reintentar») after leaving boots as before', async () => {
  const { leave, retry } = await open()
  leave()
  retry()
  await settle()
  assert.equal(fake.asked.length, 2)
  fake.asked[1].resolve(old)
  await settle()
  assert.equal(phase(), 'ready')
  assert.deepEqual(fake.attached, [old])
  // The boot she left behind answering last does not attach a second client.
  fake.asked[0].resolve({ ...old, token: 'otra' })
  await settle()
  assert.deepEqual(fake.attached, [old])
})

test('a boot that a newer one replaced (the forwarder closed meanwhile) attaches nothing when it lands last', async () => {
  await open()
  fake.listeners.find((l) => l.name === 'forwarderClosed')!.cb(undefined)
  await settle()
  assert.equal(fake.asked.length, 2)
  const fresh = { ...old, token: 'nueva' }
  fake.asked[1].resolve(fresh)
  await settle()
  fake.asked[0].reject(new Error('timeout'))
  await settle()
  assert.equal(phase(), 'ready')
  assert.deepEqual(fake.attached, [fresh])
})

test('the phone is locked and the Keychain does not answer: the retry shows, never the pairing screen', async () => {
  // Even with no pairing in the page's storage (the Keychain holds the copy), a closed Keychain is not «not paired».
  const { retry } = await open()
  fake.saved = false
  fake.asked[0].reject(Object.assign(new Error('Llavero cerrado'), { keychain: true }))
  await settle()
  assert.equal(phase(), 'failed')
  // Something else failing with nothing saved still goes to pairing.
  retry()
  await settle()
  fake.asked[1].reject(new Error('timeout'))
  await settle()
  assert.equal(phase(), 'unpaired')
})
