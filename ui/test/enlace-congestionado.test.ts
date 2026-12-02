import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient } from './support/fake-base.ts'

/*
 * The iPhone's socket to the Mac on a link that is slow, not dead, and after a native «offline» that went stale
 * (api/client.ts with platform.ts; the plugin and the socket are fakes this file drives). Audit of 1 Dec 2026, «red»:
 *  1.1 a pong slower than the keep-alive's two seconds, or the return's 850 ms probe, ended in the plugin's
 *      connect({ reset: true }), which closes every connection of the forwarder: the download, the upload or the voice
 *      note that made the link slow was cut, and again on the next tick. A socket is replaced; the forwarder is reset
 *      only for a wake from a suspension (where its port may be gone), as before.
 *  1.2 a native «offline» that WebKit does not share, said a while ago, is tried again by the keep-alive and by a send:
 *      the path may have come back without a word from the native side (a change that reached it between its look and
 *      the foreground's), and the page stayed on «Faro conectándose…» until she left the app.
 * Invented data only.
 */

const store = new Map<string, string>()
const plugin: { calls: { reset: boolean }[] } = { calls: [] }
Object.assign(globalThis, {
  window: { addEventListener() {}, removeEventListener() {} },
  location: { search: '?mobile', pathname: '/', hash: '', href: 'capacitor://localhost/', origin: 'capacitor://localhost' },
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  __capPlugins: {
    FaroSecure: {},
    FaroTailscale: {
      connect: async (o: { reset?: boolean }) => {
        plugin.calls.push({ reset: o.reset === true })
        return { localPort: 50000, secret: 'sec' }
      },
    },
  },
})
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, language: 'es-ES', userAgent: 'iPhone' }, configurable: true, writable: true })
// The page's own clock (performance.now), moved forward by the tests that need time to pass for it.
const realPerformance = performance
let shift = 0
Object.defineProperty(globalThis, 'performance', { value: { now: () => realPerformance.now() + shift }, configurable: true, writable: true })

/** How long the Mac's answers take on this link: the first socket's «ready», a later one's, and every pong. */
const link = { firstReadyMs: 5, readyMs: 5, pongMs: 5 }
const sockets: FakeWS[] = []
class FakeWS {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((m: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  url: string
  constructor(url: string) {
    this.url = url
    sockets.push(this)
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.()
    }, 5)
  }
  send(raw: string) {
    const m = JSON.parse(raw)
    const later = (ms: number, e: unknown) => setTimeout(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(e) }), ms)
    if (m.type === 'auth') later(sockets.length === 1 ? link.firstReadyMs : link.readyMs, { type: 'ready', running: [] })
    if (m.type === 'ping') later(link.pongMs, { type: 'pong' })
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
}
Object.assign(globalThis, { WebSocket: FakeWS })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const { FaroClient, tailnetEndpoint } = await loadClient()

/** A client online through the tunnel, as resolveConnection builds it on the iPhone (platform.ts). */
async function online(speeds: Partial<typeof link>) {
  Object.assign(link, { firstReadyMs: 5, readyMs: 5, pongMs: 5 }, speeds)
  sockets.length = 0
  const endpoint = (o?: { reset?: boolean }) => tailnetEndpoint('faro-mac.tail0000.ts.net', 80, o?.reset === true)
  const c = new FaroClient({ baseUrl: 'http://127.0.0.1:50000', token: 'tok', endpoint })
  c.connect()
  await sleep(100)
  assert.equal(c.status, 'online')
  plugin.calls.length = 0
  return c
}

test('a keep-alive tick on a congested link replaces the socket without resetting the forwarder', async () => {
  // The pong and a new socket's handshake queue behind a download's bytes: 2.4 s and 1.8 s.
  const c = await online({ pongMs: 2400, readyMs: 1800 })
  c.wake()
  await sleep(6000)
  assert.equal(c.status, 'online')
  assert.deepEqual(plugin.calls.filter((x) => x.reset), [], 'no connect({ reset: true }): the download goes on')
  c.close()
})

test('back from another app (not suspended), a pong slower than the 850 ms probe does not reset the forwarder', async () => {
  const c = await online({ pongMs: 2400, readyMs: 1800 })
  c.wake(false, 5000, true)
  await sleep(5000)
  assert.equal(c.status, 'online')
  assert.deepEqual(plugin.calls.filter((x) => x.reset), [])
  c.close()
})

test('a wake from a suspension whose first handshake stalls still gets a fresh forwarder', async () => {
  const c = await online({ readyMs: 1800 })
  c.wake(true, 60_000)
  await sleep(4000)
  assert.equal(c.status, 'online')
  assert.ok(plugin.calls.some((x) => x.reset), 'its port may be gone after a suspension')
  c.close()
})

test('a native «offline» that went stale is tried again by the keep-alive, by a send, and when the forwarder closed', async () => {
  const c = await online({})
  // The plugin's «foreground» said online:false, from a look taken before the path came back.
  c.noteNativePath(false)
  c.noteOffline()
  assert.equal(c.status, 'offline')
  const opened = sockets.length
  // Fresh, it is believed: the native side sees a new path before WebKit does.
  c.wake()
  await sleep(100)
  assert.equal(c.status, 'offline')
  assert.equal(sockets.length, opened, 'no socket tried on a fresh native «offline»')
  // A while later, nothing has said otherwise: the keep-alive tries once.
  shift += 6000
  c.wake()
  await sleep(200)
  assert.equal(c.status, 'online', 'the keep-alive found the path back')

  // A send right after a stale «offline» waits for its one try instead of failing at once.
  c.noteNativePath(false)
  c.noteOffline()
  shift += 6000
  assert.equal(await c.waitForReady(2000), true)

  // The forwarder closed (boot.ts): it reconnects through a fresh one, whatever the last native word was.
  c.noteNativePath(false)
  c.noteOffline()
  c.noteNetworkChanged(true)
  await sleep(200)
  assert.equal(c.status, 'online')
  c.close()
})

test('a native «offline» that is true stays offline: one try per while, never a loop', async () => {
  const c = await online({})
  c.noteNativePath(false)
  c.noteOffline()
  // Nothing answers any more: every socket opens and is never ready.
  link.readyMs = 60_000
  const opened = sockets.length
  shift += 6000
  c.wake()
  await sleep(4000)
  assert.notEqual(c.status, 'online')
  assert.equal(sockets.length - opened, 1, 'one try, then it waits for the next keep-alive or a native word')
  c.close()
})


test('a phone in front recovers from a missed path update without touching the app or waiting for keep-alive', async (t) => {
  const c = await online({})
  t.after(() => c.close())
  const opened = sockets.length
  c.noteNativePath(false)
  c.noteOffline()
  await sleep(200)
  assert.equal(sockets.length, opened, 'the native path gets priority during the transition')
  await sleep(5100)
  assert.equal(c.status, 'online')
  assert.equal(sockets.length, opened + 1)
})
