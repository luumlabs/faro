import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

/*
 * The iPhone opens Faro with no network (audit of 1 Dec 2026, «red» 1.4): the private network's start gives up after
 * a minute and the screen says it could not reach the Mac, while the node keeps trying. When the node comes to run,
 * Faro boots by itself; before, it waited for her to leave the app and come back. A node that already ran when the
 * boot failed (for another reason) is not booted again and again, and nothing boots once she left for another Mac.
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
  asked: [] as Later<unknown>[],
  attached: [] as unknown[],
  listeners: [] as Listener[],
  snapshot: async (): Promise<{ state: string }> => ({ state: 'starting' }),
  resolveConnection() {
    const l = later<unknown>()
    fake.asked.push(l)
    return l.promise
  },
  async addListener(name: string, cb: (s: any) => void) {
    const l: Listener = { name, cb, removed: false }
    fake.listeners.push(l)
    return { remove: async () => void (l.removed = true) }
  },
}
;(globalThis as any).__bootFake = fake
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
export const savedPairing = () => ({ host: 'faro-mac', port: 1 })
export const forgetRefusedPairing = async () => true
export const keychainClosed = () => false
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

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}
const phase = () => fake.states.find((s) => s.initial === 'boot')?.value
const status = () => fake.listeners.filter((l) => l.name === 'status' && !l.removed)
const mac = { baseUrl: 'http://127.0.0.1:1', token: 'tok' }
/** The private network's start gave up waiting (TIMEOUT after 60 s): the node goes on trying. */
const gaveUp = Object.assign(new Error('Tailscale no respondió'), { code: 'TIMEOUT' })

async function openWithoutNetwork(snapshot: string) {
  Object.assign(fake, { states: [], asked: [], attached: [], listeners: [], snapshot: async () => ({ state: snapshot }) })
  const hook = useBoot()
  await settle()
  assert.equal(fake.asked.length, 1)
  fake.asked[0]!.reject(gaveUp)
  await settle()
  assert.equal(phase(), 'failed')
  return hook
}

test('opened with no network: when the private network comes to run, Faro boots by itself', async () => {
  await openWithoutNetwork('starting')
  assert.equal(status().length, 1, 'it listens to the node while it says it could not reach the Mac')
  status()[0]!.cb({ state: 'running' })
  await settle()
  assert.equal(fake.asked.length, 2)
  fake.asked[1]!.resolve(mac)
  await settle()
  assert.equal(phase(), 'ready')
  assert.deepEqual(fake.attached, [mac])
})

test('a node that already ran when the boot failed is not booted again by its own news', async () => {
  await openWithoutNetwork('running')
  status()[0]!.cb({ state: 'running' })
  await settle()
  assert.equal(fake.asked.length, 1, 'no loop of boots over something the network does not explain')
  // It went away and came back: that is news.
  status()[0]!.cb({ state: 'starting' })
  status()[0]!.cb({ state: 'running' })
  await settle()
  assert.equal(fake.asked.length, 2)
})

test('she leaves for another Mac from that screen: the node coming to run boots nothing', async () => {
  const { leave } = await openWithoutNetwork('starting')
  const listener = status()[0]!
  leave()
  await settle()
  assert.equal(listener.removed, true)
  listener.cb({ state: 'running' })
  await settle()
  assert.equal(phase(), 'unpaired')
  assert.equal(fake.asked.length, 1)
})
