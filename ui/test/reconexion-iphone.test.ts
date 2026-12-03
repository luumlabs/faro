import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import WebSocketClient, { WebSocketServer } from 'ws'
import { build } from 'esbuild'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { typeInto, valueOf, withFields } from './support/fields.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * Returning to Faro on the iPhone after using another app, or across a network cut or switch:
 *  - if the socket is still alive on a stable network, it is confirmed in milliseconds with zero reconnect and zero
 *    unnecessary «Faro conectándose…» wait screen, and sending works right away;
 *  - whenever the connection or post-wake chat sync is not confirmed and ready to send (suspended wake, network cut,
 *    interface switch, or a silently dropped upstream), «Faro conectándose…» covers the app at once (`inert`
 *    underneath, never a chat that pretends to respond), never double-reconnects (`away 0 s`), reconnects fast,
 *    returns to the exact same conversation without losing her unsent draft, and never duplicates messages.
 * Only invented fixtures are used.
 */

class FakeCustomEvent extends FakeEvent {
  declare detail: any
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; detail?: unknown } = {}) {
    super(type, { bubbles: init.bubbles, cancelable: init.cancelable })
    this.detail = init.detail
  }
}

class BrowserWebSocket extends (WebSocketClient as unknown as typeof WebSocket) {
  constructor(url: string) {
    super(url)
    ;(this as unknown as { on(ev: string, cb: () => void): void }).on('error', () => {})
  }
}

async function startMacServer() {
  const received: { conversationId: string; text: string; requestId?: string }[] = []
  const lostBranchReplies: string[] = []
  let releaseBranchHistory!: () => void
  const branchHistory = new Promise<void>(resolve => { releaseBranchHistory = resolve })
  const acceptedByRequestId = new Map<string, string>()
  let pingDelay = 0
  let blackholePings = false
  let dropNextPost = false
  let failedSnapshots = 0
  let delayMessagesMs = 0
  let removedChat = false
  const resumedReports: { away: number; ms: number; tries: number }[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && u.pathname === '/api/state') {
        if (failedSnapshots > 0) {
          failedSnapshots--
          res.statusCode = 503
          return res.end('{}')
        }
        return res.end(
          JSON.stringify({
            me: { kind: 'device', deviceId: 'dev_synthetic' },
            agents: [{ id: 'agt_faro', name: 'Faro', role: 'main', glyph: 'faro', color: '', tagline: '', persona: '', provider: 'local', model: 'synthetic', reasoning: 'auto', tools: [], notes: '' }],
            providers: [{ id: 'local', label: 'Local', description: '', cacheStrategy: 'none', auth: 'none', experimental: false, enabled: true, configured: true, baseUrl: '', defaultBaseUrl: '' }],
            approvals: [],
            running: [],
            handoffs: [],
            taskProgress: {},
            browser: { connected: false, control: {} },
            computer: { held: null },
            codes: {},
            network: null,
            settings: { onboarding: 'done', lang: 'es', locale: 'es-ES' },
            memory: {},
            unread: 0,
            toolGroups: [],
            categories: [],
          }),
        )
      }
      if (req.method === 'GET' && u.pathname === '/api/agents/agt_faro/current') {
        if (removedChat) return res.end(JSON.stringify({ id: 'cnv_actual', agentId: 'agt_faro', title: 'Actual', incognito: false }))
        return res.end(JSON.stringify({ id: 'cnv_cuaderno', agentId: 'agt_faro', title: 'Cuaderno', incognito: false, createdAt: '2026-11-24T10:00:00.000Z', updatedAt: '2026-11-24T10:00:00.000Z' }))
      }
      if (removedChat && req.method === 'GET') {
        if (u.pathname === '/api/conversations/cnv_cuaderno' || u.pathname === '/api/conversations/cnv_cuaderno/messages') {
          res.statusCode = 404
          if (u.pathname === '/api/conversations/cnv_cuaderno') return void setTimeout(() => res.end('{}'), 450)
          return res.end('{}')
        }
        if (u.pathname === '/api/conversations/cnv_actual/messages') return res.end('[]')
        if (u.pathname === '/api/conversations/cnv_actual') return res.end(JSON.stringify({ id: 'cnv_actual', agentId: 'agt_faro', title: 'Actual', incognito: false }))
      }
      if (removedChat && req.method === 'POST' && (u.pathname === '/api/faro/messages' || u.pathname === '/api/conversations/cnv_actual/messages')) {
        const { requestId, text, currentBranchId } = JSON.parse(body)
        const routed = u.pathname === '/api/faro/messages'
        const conversationId = routed ? 'cnv_ceramica' : 'cnv_actual'
        if (!received.some(m => m.conversationId === conversationId && m.requestId === requestId)) {
          received.push({ conversationId, requestId, text })
        }
        if (routed) {
          assert.equal(currentBranchId, 'cnv_actual')
          lostBranchReplies.push(requestId)
          if (lostBranchReplies.length <= 2) return req.socket.destroy()
        }
        return res.end(JSON.stringify({ ok: true, messageId: 'msg_clay', conversationId, branch: { id: conversationId, title: 'Cerámica' } }))
      }
      if (req.method === 'GET' && u.pathname === '/api/conversations/cnv_ceramica/messages') {
        return void branchHistory.then(() => res.end(JSON.stringify(received.filter(m => m.conversationId === 'cnv_ceramica').map(m => ({
          id: 'msg_clay', seq: 10, conversationId: m.conversationId, requestId: m.requestId, role: 'user', content: m.text,
          reasoning: '', source: 'iphone', hidden: false, createdAt: '2026-11-24T10:01:00.000Z',
        })))))
      }
      if (req.method === 'GET' && u.pathname === '/api/conversations/cnv_cuaderno') {
        return res.end(JSON.stringify({ id: 'cnv_cuaderno', agentId: 'agt_faro', title: 'Cuaderno', incognito: false, createdAt: '2026-11-24T10:00:00.000Z', updatedAt: '2026-11-24T10:00:00.000Z' }))
      }
      if (req.method === 'GET' && u.pathname === '/api/conversations/cnv_cuaderno/messages') {
        const answer = () =>
          res.end(JSON.stringify([{ id: 'msg_1', seq: 1, conversationId: 'cnv_cuaderno', role: 'assistant', content: 'Lista.', reasoning: '', source: 'agent', hidden: false, createdAt: '2026-11-24T10:00:00.000Z' }]))
        return delayMessagesMs > 0 ? void setTimeout(answer, delayMessagesMs) : answer()
      }
      if (req.method === 'POST' && (u.pathname === '/api/faro/messages' || u.pathname === '/api/conversations/cnv_cuaderno/messages')) {
        const parsed = body ? JSON.parse(body) : {}
        const reqId = typeof parsed.requestId === 'string' ? parsed.requestId : ''
        if (reqId && acceptedByRequestId.has(reqId)) {
          return res.end(JSON.stringify({ ok: true, conversationId: 'cnv_cuaderno', messageId: acceptedByRequestId.get(reqId), duplicate: true }))
        }
        const messageId = `msg_${received.length + 2}`
        if (reqId) acceptedByRequestId.set(reqId, messageId)
        received.push({ conversationId: 'cnv_cuaderno', text: String(parsed.text ?? ''), requestId: reqId || undefined })
        if (dropNextPost) {
          dropNextPost = false
          req.socket.destroy()
          return
        }
        return res.end(JSON.stringify({ ok: true, conversationId: 'cnv_cuaderno', messageId }))
      }
      if (req.method === 'GET' && u.pathname.startsWith('/api/asks')) return res.end('[]')
      if (req.method === 'GET' && u.pathname === '/api/today/coming') return res.end(JSON.stringify({ days: [] }))
      if (req.method === 'GET' && u.pathname === '/api/notifications/summary') return res.end(JSON.stringify({ unseen: [], approvals: [], badge: 0 }))
      if (req.method === 'GET' && u.pathname === '/api/push/delivered') return res.end(JSON.stringify({ settled: [], waiting: [] }))
      if (req.method === 'GET' && u.pathname.startsWith('/api/ledger')) return res.end(JSON.stringify({ items: [] }))
      res.end('{}')
    })
  })
  const wss = new WebSocketServer({ noServer: true })
  let wsConnections = 0
  let stalledHandshakes = 0
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsConnections++
      ws.once('message', (raw) => {
        const m = JSON.parse(String(raw))
        if (m.type !== 'auth') return ws.close(4400)
        if (stalledHandshakes > 0) {
          stalledHandshakes--
          return
        }
        ws.send(JSON.stringify({ type: 'ready', running: [], drafts: {}, taskProgress: {}, browser: false }))
        ws.on('message', (d) => {
          const msg = JSON.parse(String(d))
          if (msg.type === 'ping' && !blackholePings) setTimeout(() => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'pong' }))
          }, pingDelay)
          if (msg.type === 'resumed') resumedReports.push({ away: msg.away, ms: msg.ms, tries: msg.tries })
        })
      })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    received,
    lostBranchReplies,
    releaseBranchHistory,
    resumedReports,
    removeOpenChat() { removedChat = true },
    get wsConnections() {
      return wsConnections
    },
    stallHandshakes(count: number) { stalledHandshakes = count },
    failNextSnapshots(count: number) { failedSnapshots = count },
    setPingDelay(ms: number) { pingDelay = ms },
    setBlackholePings(v: boolean) {
      blackholePings = v
    },
    setDropNextPost(v: boolean) {
      dropNextPost = v
    },
    setDelayMessagesMs(ms: number) {
      delayMessagesMs = ms
    },
    close: () =>
      new Promise<void>((r) => {
        wss.close()
        server.close(() => r())
      }),
  }
}

async function startForwarder(targetPort: number) {
  let mode: 'healthy' | 'stallFirstDial' | 'refuse' = 'healthy'
  const sockets = new Set<net.Socket>()
  const upstreams = new Set<net.Socket>()
  const srv = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})
    if (mode === 'refuse') {
      client.destroy()
      return
    }
    if (mode === 'stallFirstDial') {
      mode = 'healthy'
      return
    }
    const up = net.connect(targetPort, '127.0.0.1')
    upstreams.add(up)
    up.on('close', () => upstreams.delete(up))
    up.on('error', () => client.destroy())
    client.pipe(up)
    up.pipe(client)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as net.AddressInfo).port
  return {
    port,
    setMode(m: typeof mode) {
      mode = m
    },
    severUpstreamsSilently() {
      for (const u of upstreams) {
        u.unpipe()
        u.destroy()
      }
      upstreams.clear()
    },
    closeAll() {
      for (const s of sockets) s.destroy()
      for (const u of upstreams) u.destroy()
    },
    stop: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy()
        for (const u of upstreams) u.destroy()
        srv.close(() => r())
      }),
  }
}

;(globalThis as { WebSocket?: unknown }).WebSocket = BrowserWebSocket

const appStateListeners: ((s: { isActive: boolean }) => void)[] = []
const tailscaleListeners = new Map<string, ((s: any) => void)[]>()
let currentForwarderPort = 0
let onResetForwarder: (() => void) | undefined
let onReplacePort: ((port: number) => Promise<void>) | undefined

const stored = new Map<string, string>()
stored.set('faro.pairing', JSON.stringify({ mode: 'tailscale', host: '100.64.0.1', port: 47820, name: 'Mac' }))
const storage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, String(v)),
  removeItem: (k: string) => void stored.delete(k),
  clear: () => stored.clear(),
  key: (i: number) => [...stored.keys()][i] ?? null,
  get length() {
    return stored.size
  },
}
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', {
  value: { onLine: true, language: 'es-ES', userAgent: 'iPhone' },
  configurable: true,
  writable: true,
})

;(globalThis as Record<string, unknown>).__addAppListener = (cb: (s: { isActive: boolean }) => void) => {
  appStateListeners.push(cb)
  return {
    remove: async () => {
      const i = appStateListeners.indexOf(cb)
      if (i >= 0) appStateListeners.splice(i, 1)
    },
  }
}
const keychain = new Map([['deviceToken', 'tok_synthetic'], ['pairing', stored.get('faro.pairing')!]])
;(globalThis as Record<string, unknown>).__capPlugins = {
  FaroSecure: {
    getItem: async ({ key }: { key: string }) => ({ value: keychain.get(key) ?? null }),
    setItem: async ({ key, value }: { key: string; value: string }) => { keychain.set(key, value) },
    removeItem: async ({ key }: { key: string }) => { keychain.delete(key) },
    commitKey: async () => ({ committed: true }),
    deviceName: async () => ({ name: 'iPhone' }),
  },
  FaroTailscale: {
    start: async () => ({ state: 'running', ips: ['100.64.0.2'] }),
    connect: async (opts?: { reset?: boolean; replacePort?: number }) => {
      if (opts?.reset) onResetForwarder?.()
      if (opts?.replacePort) await onReplacePort?.(opts.replacePort)
      return { localPort: currentForwarderPort, secret: 'sec_synthetic' }
    },
    status: async () => ({ state: 'running', ips: ['100.64.0.2'] }),
    stop: async () => {},
    addListener: async (ev: string, cb: (s: any) => void) => {
      const list = tailscaleListeners.get(ev) ?? []
      list.push(cb)
      tailscaleListeners.set(ev, list)
      return {
        remove: async () => {
          const idx = list.indexOf(cb)
          if (idx >= 0) list.splice(idx, 1)
        },
      }
    },
  },
  FaroNotices: {
    status: async () => ({ configured: false, pushAvailable: false, environment: 'development', topic: 'com.faro.mobile' }),
    addListener: async () => ({ remove: async () => {} }),
    listening: async () => {},
    shown: async () => ({ ids: [] }),
    handled: async () => {},
  },
  FaroBadge: { set: async () => {} },
}

const out = await build({
  stdin: {
    contents: `
      export { App } from './App.tsx'
      export { getState, detachClient } from './api/store.ts'
      export { FaroClient } from './api/client.ts'
      export { readDraft } from './api/drafts.ts'
      export { tailnetEndpoint, resetTailnetPort } from './api/platform.ts'
    `,
    resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
  define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' },
  plugins: [
    { name: 'no-css', setup: (b) => void b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })) },
    {
      name: 'cap-mocks',
      setup(b) {
        b.onResolve({ filter: /^@capacitor\/(core|app|status-bar|keyboard|local-notifications|haptics|browser)$/ }, (args) => ({
          path: args.path,
          namespace: 'cap-mock',
        }))
        b.onLoad({ filter: /.*/, namespace: 'cap-mock' }, (args) => {
          if (args.path === '@capacitor/core') {
            return {
              loader: 'js',
              contents: `
                export const Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => false };
                export const registerPlugin = (name) => globalThis.__capPlugins[name];
              `,
            }
          }
          if (args.path === '@capacitor/app') {
            return { loader: 'js', contents: `export const App = { addListener: async (_ev, cb) => globalThis.__addAppListener(cb) };` }
          }
          return {
            loader: 'js',
            contents: `
              export const StatusBar = { setStyle: async () => {} };
              export const Style = { Dark: 'DARK', Light: 'LIGHT' };
              export const Keyboard = { addListener: async () => ({ remove: async () => {} }) };
              export const LocalNotifications = {
                checkPermissions: async () => ({ display: 'denied' }),
                addListener: async () => ({ remove: async () => {} }),
                getPending: async () => ({ notifications: [] }),
                removeAllDeliveredNotifications: async () => {},
              };
              export const Haptics = { impact: async () => {}, notification: async () => {}, selectionStart: async () => {}, selectionChanged: async () => {}, selectionEnd: async () => {} };
              export const ImpactStyle = {};
              export const NotificationType = {};
              export const Browser = { open: async () => {} };
            `,
          }
        })
      },
    },
  ],
})

Object.assign(globalThis, {
  window: { addEventListener() {}, removeEventListener() {} },
  location: { search: '?mobile', pathname: '/', hash: '', href: 'capacitor://localhost/?mobile', origin: 'capacitor://localhost' },
})

const req = createRequire(fileURLToPath(new URL('../package.json', import.meta.url)))
const mod = { exports: {} as { App: any; FaroClient: typeof import('../src/api/client.ts').FaroClient; getState: () => any; detachClient: () => void; readDraft: (id: string) => string; tailnetEndpoint: typeof import('../src/api/platform.ts').tailnetEndpoint; resetTailnetPort: () => void } }
new Function('require', 'module', 'exports', out.outputFiles[0]!.text)(req, mod, mod.exports)
const { App, getState, detachClient, readDraft } = mod.exports

const dom = installDom()
withFields(dom)
withWindowAsks(dom)
Object.assign(globalThis, {
  Event: FakeEvent,
  CustomEvent: FakeCustomEvent,
  HTMLTextAreaElement: FakeElement,
  location: { search: '?mobile', pathname: '/', hash: '', href: 'capacitor://localhost/?mobile', origin: 'capacitor://localhost' },
})
const unreffedInterval = ((fn: (...args: any[]) => void, ms?: number) => {
  const timer = globalThis.setInterval(fn, ms)
  timer.unref()
  return timer
}) as typeof setInterval
Object.assign(dom.window, {
  Event: FakeEvent,
  CustomEvent: FakeCustomEvent,
  location: (globalThis as { location: unknown }).location,
  navigator: (globalThis as { navigator: unknown }).navigator,
  innerWidth: 393,
  innerHeight: 852,
  localStorage: storage,
  setInterval: unreffedInterval,
  clearInterval: globalThis.clearInterval.bind(globalThis),
  open() {},
})
;(FakeElement.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}

const { createElement } = req('react')
const { createRoot } = req('react-dom/client')
const { flushSync } = req('react-dom')

async function waitUntil(pred: () => boolean, timeoutMs = 8000): Promise<number> {
  const start = performance.now()
  while (!pred()) {
    if (performance.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs} ms`)
    await new Promise((r) => setTimeout(r, 10))
  }
  return performance.now() - start
}

test('iPhone foreground resume: stable link skips unnecessary wait; dead/switched/cut link shows «Faro conectándose…» immediately, never double-reconnects, keeps chat and draft, and never duplicates messages', async (t) => {
  const mac = await startMacServer()
  let fwd = await startForwarder(mac.port)
  const forwarders = [fwd]
  onReplacePort = async port => {
    if (fwd.port !== port) return
    fwd = await startForwarder(mac.port)
    forwarders.push(fwd)
    currentForwarderPort = fwd.port
  }
  currentForwarderPort = fwd.port
  onResetForwarder = () => fwd.closeAll()
  const realNow = Date.now
  let clockOffset = 0
  Date.now = () => realNow() + clockOffset

  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  t.after(async () => {
    Date.now = realNow
    root.unmount()
    host.parentNode?.removeChild(host)
    detachClient()
    mac.releaseBranchHistory()
    onReplacePort = undefined
    onResetForwarder = undefined
    await Promise.all(forwarders.map(f => f.stop()))
    await mac.close()
  })

  flushSync(() => root.render(createElement(App)))
  await waitUntil(() => getState().ready && getState().conn === 'online')
  await settle(60)

  const faroTab = host.querySelectorAll('button.place').find((b) => (b.textContent ?? '').includes('Faro'))!
  faroTab.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }))
  await waitUntil(() => !!host.querySelector('textarea'))
  await settle(40)

  const field = host.querySelector('textarea')!
  typeInto(field, 'Primer mensaje tras volver con red estable')

  // 1. Brief switch to another app on a stable network (process stayed running): keep socket, show no connecting wait, send immediately.
  mac.setPingDelay(360)
  const wsBeforeStable = mac.wsConnections
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden'
  ;(dom.document as unknown as { hidden: boolean }).hidden = true
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  // Leaving flushed the pending draft synchronously even before the 300 ms debounce expired.
  assert.equal(readDraft('trunk:agt_faro'), 'Primer mensaje tras volver con red estable')
  assert.equal(readDraft('cnv_cuaderno'), '', 'the branch keeps an independent draft')

  clockOffset += 5000
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible'
  ;(dom.document as unknown as { hidden: boolean }).hidden = false
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  for (let i = 0; i < 6; i++) {
    await settle(20)
    assert.equal((host.textContent ?? '').includes('Faro conectándose'), false, 'must not show unnecessary connecting screen when link is still active')
  }
  assert.equal(mac.wsConnections, wsBeforeStable, 'live socket must not be needlessly closed')
  assert.equal(valueOf(host.querySelector('textarea')!), 'Primer mensaje tras volver con red estable')

  host.querySelector('form.composer')!.dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }))
  await waitUntil(() => mac.received.length === 1)
  assert.equal(mac.received[0]!.text, 'Primer mensaje tras volver con red estable')
  assert.equal(mac.wsConnections, wsBeforeStable, 'a cellular round trip keeps the authenticated socket')
  mac.setPingDelay(0)

  // Write a new draft that must survive every reconnection below.
  typeInto(host.querySelector('textarea')!, 'Borrador conservado tras reconectar')
  await settle(20)

  // 2. A silent upstream misses the probe. Keep the draft readable until the replacement finishes syncing.
  // Keep several HTTP connections warm, as the WebView does while the chat and its sidebar are visible.
  // Some must still be idle when the replacement socket asks for the state and visible conversation.
  await Promise.all(Array.from({ length: 32 }, async () => {
    const response = await fetch(`http://127.0.0.1:${fwd.port}/api/health`)
    await response.text()
  }))
  fwd.severUpstreamsSilently()
  mac.setBlackholePings(true)
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden'
  ;(dom.document as unknown as { hidden: boolean }).hidden = true
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 2000
  mac.setBlackholePings(false)
  mac.setDelayMessagesMs(120)
  const wsBeforeSilent = mac.wsConnections
  const silentStart = performance.now()
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible'
  ;(dom.document as unknown as { hidden: boolean }).hidden = false
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  await waitUntil(() => (host.textContent ?? '').includes('Faro conectándose…'))
  const cached = host.querySelector('.app')!
  assert.equal(host.querySelector('.stage')?.hasAttribute('inert'), true, 'remote actions wait until confirmed')
  assert.equal(cached.hasAttribute('inert'), false, 'navigation stays available')
  assert.equal(cached.hasAttribute('data-reconnecting'), true, 'the cached screen is marked to stay visible')
  assert.equal(host.querySelector('.view[data-view-state="active"]')?.hasAttribute('inert'), false, 'the active view is not a hidden tab')
  await waitUntil(() => mac.wsConnections > wsBeforeSilent && getState().conn === 'online' && !getState().syncing)
  assert.ok(performance.now() - silentStart < 1600, 'a silent route is replaced promptly, including HTTP sync')
  assert.equal(forwarders.length, 2, 'one short wake moves only the stale HTTP pool to a new port')
  mac.setDelayMessagesMs(0)

  // 3. Staggered native foreground + appStateChange + post-wake HTTP sync: zero `away 0 s` double reconnect, and «Faro conectándose…» stays until chat sync completes.
  await settle(40)
  const wsBeforeStaggered = mac.wsConnections
  const reportsBeforeStaggered = mac.resumedReports.length
  mac.setDelayMessagesMs(750)
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden'
  ;(dom.document as unknown as { hidden: boolean }).hidden = true
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 55_000
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible'
  ;(dom.document as unknown as { hidden: boolean }).hidden = false
  flushSync(() => {
    for (const cb of [...appStateListeners]) cb({ isActive: true })
  })
  assert.equal((host.textContent ?? '').includes('Faro conectándose…'), true, 'shows «Faro conectándose…» synchronously at 0 ms')
  await waitUntil(() => getState().conn === 'online')
  // Even after WS `ready`, while `/messages` sync is still in flight (120 ms), «Faro conectándose…» stays up so the chat is never fake-ready.
  assert.equal(getState().syncing, true)
  assert.equal((host.textContent ?? '').includes('Faro conectándose…'), true, 'keeps «Faro conectándose…» while active thread hydration finishes')
  await settle(410)
  assert.equal(getState().syncing, true, 'a slow chat is still loading beyond the former 350 ms cutoff')
  // Native `foreground` arriving 60 ms after `appStateChange` must NOT tear down the newly connected socket (`away 0 s` bug).
  for (const cb of tailscaleListeners.get('foreground') ?? []) cb({ suspended: true, online: true })
  await waitUntil(() => !getState().syncing)
  mac.setDelayMessagesMs(0)
  await settle(40)
  assert.equal(mac.wsConnections - wsBeforeStaggered, 1, 'exactly 1 reconnect — zero duplicate `away 0 s` teardown')
  assert.equal(mac.resumedReports.length - reportsBeforeStaggered, 1)
  assert.ok(mac.resumedReports.at(-1)!.away >= 55_000, 'preserves true away duration across staggered wake callbacks')

  // 4. Suspended return where first dial stalls: shows «Faro conectándose…» synchronously at 0 ms and retries via FIRST_CONNECT_MS (1.5 s).
  fwd.setMode('stallFirstDial')
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden'
  ;(dom.document as unknown as { hidden: boolean }).hidden = true
  dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 180_000
  const stallStart = performance.now()
  ;(dom.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible'
  ;(dom.document as unknown as { hidden: boolean }).hidden = false
  flushSync(() => {
    dom.window.dispatchEvent(new FakeCustomEvent('faro:scene', { detail: { foreground: true } }))
    dom.document.dispatchEvent(new FakeEvent('visibilitychange'))
    for (const cb of [...appStateListeners]) cb({ isActive: true })
  })
  assert.equal((host.textContent ?? '').includes('Faro conectándose…'), true, 'shows «Faro conectándose…» immediately on suspended wake')
  assert.equal(host.querySelector('.stage')?.hasAttribute('inert'), true)
  assert.equal(host.querySelector('textarea')?.hasAttribute('disabled'), true, 'composer is disabled while unconfirmed')
  await waitUntil(() => getState().conn === 'online' && !getState().syncing)
  assert.ok(performance.now() - stallStart < 2300, 'stalled first dial recovers via 1.5 s FIRST_CONNECT_MS (was > 7.6 s)')

  // Two stranded dials when the phone returns must leave room for a fresh route as the base starts.
  const beforeStalledPair = mac.wsConnections
  mac.stallHandshakes(2)
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 80_000
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  await waitUntil(() => getState().conn !== 'online')
  await waitUntil(() => mac.wsConnections >= beforeStalledPair + 3 && getState().conn === 'online' && !getState().syncing, 6500)

  // 5. Network cut + interface switch recovery + mid-flight POST drop deduplication: same chat & draft preserved, zero duplicate messages.
  fwd.setMode('refuse')
  fwd.closeAll()
  ;(globalThis.navigator as { onLine: boolean }).onLine = false
  dom.window.dispatchEvent(new FakeEvent('offline'))
  await settle(30)
  assert.equal((host.textContent ?? '').includes('Faro conectándose…'), true, 'shows «Faro conectándose…» immediately when network drops')
  assert.equal(host.querySelector('.stage')?.hasAttribute('inert'), true)

  fwd.setMode('healthy')
  const recoverStart = performance.now()
  for (const cb of tailscaleListeners.get('networkChanged') ?? []) cb({ online: true, changed: true })
  await waitUntil(() => getState().conn === 'online' && !getState().syncing)
  // WebKit still reports offline, but the native path is already usable.
  assert.equal(globalThis.navigator.onLine, false)
  ;(globalThis.navigator as { onLine: boolean }).onLine = true
  dom.window.dispatchEvent(new FakeEvent('online'))
  assert.ok(performance.now() - recoverStart < 400, 'recovers immediately on network return without waiting for backoff')

  await settle(30)
  assert.equal((host.textContent ?? '').includes('Faro conectándose'), false)
  assert.equal((host.querySelector('.who')?.textContent ?? '').includes('Cuaderno'), true, 'returns to the exact same conversation')
  assert.equal(valueOf(host.querySelector('textarea')!), 'Borrador conservado tras reconectar', 'preserves the unsent draft intact')

  // Drop the HTTP response after the Mac accepted POST #1: client retries automatically under the same `requestId`,
  // and server deduplicates so the message arrives cleanly with zero duplicates.
  mac.setDropNextPost(true)
  host.querySelector('form.composer')!.dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }))
  await waitUntil(() => mac.received.length === 2 && Boolean(getState().messages.cnv_cuaderno?.some((m: any) => m.storedId === 'msg_3' && !m.failed)))
  await settle(40)
  assert.equal(mac.received.length, 2, 'retry under same requestId must never create a duplicate message on the Mac')
  assert.equal(mac.received[1]!.text, 'Borrador conservado tras reconectar', 'sends cleanly after network cut and switch')
  // WebKit delivered no visibility or inactive event during this entire suspension. Native duration
  // remains authoritative, and repeated hydration failures must recover on the same healthy socket.
  clockOffset += 78_000
  mac.failNextSnapshots(3)
  const beforeNativeOnly = mac.wsConnections
  for (const cb of tailscaleListeners.get('foreground') ?? []) cb({ suspended: true, online: true, awayMs: 76_000, returnedAt: Date.now() })
  await waitUntil(() => mac.wsConnections > beforeNativeOnly && getState().syncing)
  await waitUntil(() => !getState().syncing, 15_000)
  assert.equal(mac.resumedReports.at(-1)!.away, 76_000)
  assert.equal(mac.wsConnections, beforeNativeOnly + 1)

  // A second departure where the late inactive callback used to overwrite the first 74 s.
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 74_000
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  await waitUntil(() => mac.wsConnections === beforeNativeOnly + 2 && !getState().syncing)
  assert.ok(mac.resumedReports.at(-1)!.away >= 74_000)

  // The DOM may return before UIKit reports that the route came back during suspension.
  const beforeOfflineWake = mac.wsConnections
  for (const cb of tailscaleListeners.get('networkChanged') ?? []) cb({ online: false, changed: true })
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  clockOffset += 75_000
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  assert.equal(getState().conn, 'offline')
  for (const cb of tailscaleListeners.get('foreground') ?? []) cb({ suspended: true, online: true, awayMs: 75_000, returnedAt: Date.now() })
  await waitUntil(() => getState().conn === 'online' && !getState().syncing, 2300)
  assert.equal(mac.wsConnections, beforeOfflineWake + 1, 'the usable native route starts one connection')

  // The PC deletes the open chat while the phone is away. Its 404 must let the new conversation become usable.
  for (const cb of [...appStateListeners]) cb({ isActive: false })
  fwd.setMode('refuse')
  fwd.closeAll()
  await waitUntil(() => getState().conn !== 'online')
  mac.removeOpenChat()
  clockOffset += 90_000
  fwd.setMode('healthy')
  for (const cb of [...appStateListeners]) cb({ isActive: true })
  await waitUntil(() => (host.querySelector('.who')?.textContent ?? '').includes('Actual'))
  await waitUntil(() => getState().conn === 'online' && !getState().syncing && !host.querySelector('.stage')?.hasAttribute('inert') && host.querySelector('textarea')?.hasAttribute('disabled') === false, 2500)
  assert.equal(host.querySelector('textarea')?.hasAttribute('disabled'), false)
  assert.equal(getState().messages.cnv_cuaderno, undefined, 'a chat deleted on the PC leaves the phone cache after reconnecting')

  // Both the first response and the transport retry disappear after the base has routed and stored the message.
  const words = 'La taza de cerámica ya está lista para el horno.'
  typeInto(host.querySelector('textarea')!, words)
  host.querySelector('form.composer')!.dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }))
  await waitUntil(() => getState().messages.cnv_actual?.some((m: any) => m.failed))
  assert.equal(mac.lostBranchReplies.length, 2)
  const retryButton = () => host.querySelectorAll('.hers-note button').find(b => b.textContent?.trim() === 'Reintentar')
  await waitUntil(() => !!retryButton())
  const retry = retryButton()!
  retry.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }))
  await waitUntil(() => mac.lostBranchReplies.length === 3 || mac.received.filter(m => m.text === words).length > 1)
  assert.deepEqual(mac.received.filter(m => m.text === words).map(m => m.conversationId), ['cnv_ceramica'])
  assert.equal(new Set(mac.lostBranchReplies).size, 1, 'manual and automatic retries share the original request ID')
  await waitUntil(() => host.querySelector('.who')?.textContent?.includes('Cerámica') === true)
  assert.equal(getState().messages.cnv_actual.some((m: any) => m.content === words), false)
  assert.equal(getState().messages.cnv_ceramica.filter((m: any) => m.content === words).length, 1, 'an accepted bubble remains readable while the history response is pending')
  mac.releaseBranchHistory()
  await waitUntil(() => getState().messages.cnv_ceramica.some((m: any) => m.id === 'msg_clay'))
  assert.equal(getState().messages.cnv_ceramica.length, 1)
})

test('closing a pairing while resolving its local forwarder cancels the write before HTTP', async t => {
  const { FaroClient } = mod.exports
  let resolve!: (v: { baseUrl: string }) => void
  let lookups = 0
  const endpoint = new Promise<{ baseUrl: string }>(done => { resolve = done })
  const c = new FaroClient({ baseUrl: '', token: 'fixture', endpoint: () => { lookups++; return endpoint } })
  const http = t.mock.method(globalThis, 'fetch', async () => new Response('{}'))
  const write = c.post('/api/faro/messages', { text: 'fixture' })
  assert.equal(lookups, 1)
  c.close()
  resolve({ baseUrl: 'http://127.0.0.1:8000' })
  await assert.rejects(write)
  await assert.rejects(c.post('/api/faro/messages', { text: 'fixture' }))
  assert.equal(http.mock.callCount(), 0)
  assert.equal(lookups, 1)
})

test('a late native reply cannot restore the old port or evict the in-flight replacement', async t => {
  const { tailnetEndpoint, resetTailnetPort } = mod.exports
  const plugin = (globalThis as any).__capPlugins.FaroTailscale
  const pending: ((v: { localPort: number; secret: string }) => void)[] = []
  t.mock.method(plugin, 'connect', () => new Promise(resolve => pending.push(resolve)))
  resetTailnetPort()
  const old = tailnetEndpoint('fixture', 80)
  const fresh = tailnetEndpoint('fixture', 80, false, false, 8500)
  assert.equal(tailnetEndpoint('fixture', 80, false, false, 8500), fresh, 'concurrent short-wake reports share the rotation')
  assert.equal(tailnetEndpoint('fixture', 80), fresh, 'ordinary HTTP also waits for the new origin')
  pending[0]!({ localPort: 8500, secret: 'old' })
  await assert.rejects(old)
  assert.equal(tailnetEndpoint('fixture', 80), fresh)
  pending[1]!({ localPort: 8501, secret: 'new' })
  assert.deepEqual(await fresh, { baseUrl: 'http://127.0.0.1:8501', tunnel: 'new' })
  assert.deepEqual(await tailnetEndpoint('fixture', 80), await fresh)
  assert.deepEqual(await tailnetEndpoint('fixture', 80, false, false, 8500), await fresh, 'a late wake leaves the newer port alone')
  assert.equal(pending.length, 2)
  resetTailnetPort()
})

test('the client verifies a silent tunnel once after a long wake, leaving short returns and the first attempts alone', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const away of [10_000, 300_000]) {
    const checks: boolean[] = []
    const c = new mod.exports.FaroClient({
      baseUrl: '', token: 'synthetic',
      endpoint: opts => { checks.push(opts?.checkTunnel === true); return new Promise(() => {}) },
    })
    try {
      c.wake(true, away, true)
      c.connect()
      assert.deepEqual(checks, [false, false])
      now += 5_000
      c.connect()
      c.connect()
      assert.deepEqual(checks, [false, false, away === 300_000, false])
    } finally {
      c.close()
    }
  }
})

test('a network notification arriving first keeps the long suspension for the socket that is already connecting', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const checks: boolean[] = []
  const c = new mod.exports.FaroClient({
    baseUrl: '', token: 'synthetic',
    endpoint: opts => { checks.push(opts?.checkTunnel === true); return new Promise(() => {}) },
  })
  try {
    c.noteNetworkChanged(true)
    c.wake(true, 300_000, true)
    assert.deepEqual(checks, [false], 'foreground coalesces with the network-change dial')
    now += 5_000
    c.connect()
    c.connect()
    assert.deepEqual(checks, [false, false, true])
  } finally {
    c.close()
  }
})

test('a long wake recorded with the path offline is retained when the native network returns', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const checks: boolean[] = []
  const c = new mod.exports.FaroClient({
    baseUrl: '', token: 'synthetic',
    endpoint: opts => { checks.push(opts?.checkTunnel === true); return new Promise(() => {}) },
  })
  try {
    c.noteNativePath(false)
    c.wake(true, 300_000, true)
    assert.deepEqual(checks, [])
    now += 5_000
    c.noteNativePath(true)
    c.noteNetworkChanged(true)
    c.connect()
    c.connect()
    assert.deepEqual(checks, [false, false, true])
  } finally {
    c.close()
  }
})
