/*
 * The real store and client (ui/src/api/store.ts, client.ts, drafts, notices…), bundled with esbuild, against a Mac
 * this file holds: an in-memory events socket and a fake `fetch` that answer as server/src/api/http.ts and ws.ts do.
 * The base keeps its own truth (messages, who works and since when, drafts, approvals); a test compares what the
 * screen shows with it after the link drops and comes back. Invented data only.
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { FakeEvent, installDom } from './dom.ts'
import { withWindowAsks } from './window.ts'

const UI = fileURLToPath(new URL('../..', import.meta.url))
const req = createRequire(`${UI}/package.json`)
const { build } = req('esbuild') as typeof import('esbuild')

export type Msg = { id: string; seq: number; conversationId: string; role: 'user' | 'assistant' | 'tool'; content: string; reasoning: string; source: string; hidden: boolean; createdAt: string; requestId?: string; queued?: boolean }

export class Base {
  name: string
  wsUp = true
  httpUp = true
  httpDelay = 1
  /** Per path, how long a GET waits before the base reads it. */
  slow = new Map<string, number>()
  /** Per path, how long a GET's answer travels after the base read it. */
  lagAfter = new Map<string, number>()
  /** Called right after a GET's answer is read on the base (before it travels). */
  onRead?: (path: string) => void
  /** The next answers to her messages are lost on the way back (the message is stored). */
  loseReceipts = 0
  /** …and the whole link goes with that answer, until `restore()`. */
  cutWithReceipt = false
  /** The next N answers on a path fail (503). */
  failNext = new Map<string, number>()
  sockets = new Set<FakeWS>()
  convs = new Map<string, Msg[]>()
  running = new Map<string, { agentId: string; startedAt: string }>()
  drafts = new Map<string, { messageId: string; text: string; reasoning: string; tools: string[] }>()
  approvals = new Map<string, any>()
  byRequest = new Map<string, { messageId: string; conversationId: string }>()
  gets: string[] = []
  seq = 0
  n = 0
  connections = 0
  constructor(name = 'mac') {
    this.name = name
  }

  conv(id: string) {
    let l = this.convs.get(id)
    if (!l) this.convs.set(id, (l = []))
    return l
  }
  /** What the events socket delivers, in order, to every app that signed in. */
  emit(e: any) {
    if (e.type === 'message.created' && this.drafts.get(e.message.conversationId)?.messageId === e.message.id) this.drafts.delete(e.message.conversationId)
    if (e.type === 'run.finished' || e.type === 'run.started') this.drafts.delete(e.conversationId)
    for (const s of this.sockets) if (s.authed) s.deliver(e)
  }
  add(cid: string, m: Partial<Msg> & { role: Msg['role'] }): Msg {
    const msg: Msg = { id: m.id ?? `msg_${this.name}_${++this.n}`, seq: ++this.seq, conversationId: cid, content: '', reasoning: '', source: m.role === 'user' ? 'iphone' : 'agent', hidden: false, createdAt: new Date().toISOString(), ...m } as Msg
    this.conv(cid).push(msg)
    this.emit({ type: 'message.created', message: msg })
    return msg
  }
  update(cid: string, id: string, patch: Partial<Msg>) {
    const l = this.conv(cid)
    const i = l.findIndex((m) => m.id === id)
    l[i] = { ...l[i]!, ...patch }
    this.emit({ type: 'message.updated', message: l[i] })
  }
  startRun(cid: string, startedAt = new Date().toISOString(), agentId = 'agt_faro') {
    this.running.set(cid, { agentId, startedAt })
    this.emit({ type: 'run.started', conversationId: cid, agentId, startedAt })
  }
  finishRun(cid: string) {
    const r = this.running.get(cid)
    this.running.delete(cid)
    this.emit({ type: 'run.finished', conversationId: cid, agentId: r?.agentId ?? 'agt_faro', runId: 'run' })
  }
  createApproval(a: any) {
    this.approvals.set(a.id, a)
    this.emit({ type: 'approval.created', approval: a })
  }
  /** The link drops: no close frame reaches the app until the socket times out on its side. */
  drop(code = 1006) {
    for (const s of [...this.sockets]) s.serverClose(code)
  }

  /** GET /api/state, as server/src/api/http.ts builds it. */
  state() {
    return {
      me: { kind: 'device', id: 'dev_1', name: 'iPhone' },
      agents: [{ id: 'agt_faro', name: 'Faro', role: 'main', glyph: 'faro', color: '', tagline: '', persona: '', provider: 'local', model: 'm', reasoning: 'auto', tools: [], notes: '' }],
      providers: [{ id: 'local', label: 'L', description: '', cacheStrategy: 'none', auth: 'none', experimental: false, enabled: true, configured: true, baseUrl: '', defaultBaseUrl: '' }],
      approvals: [...this.approvals.values()],
      collaborations: [],
      running: [...this.running.keys()],
      taskProgress: {},
      runningAgents: Object.fromEntries([...this.running].map(([c, r]) => [c, r.agentId])),
      runStarts: Object.fromEntries([...this.running].map(([c, r]) => [c, r.startedAt])),
      unread: 0,
      browser: { connected: false, control: {} },
      computer: { held: null },
      handoffs: [],
      codes: {},
      finance: null,
      network: null,
      settings: { onboarding: 'done', lang: 'es', locale: 'es-ES' },
      memory: {},
      toolGroups: [],
      categories: [],
    }
  }

  /** The `ready` event, as server/src/api/ws.ts sends it. */
  ready() {
    return {
      type: 'ready',
      running: [...this.running.keys()],
      runningAgents: Object.fromEntries([...this.running].map(([c, r]) => [c, r.agentId])),
      runStarts: Object.fromEntries([...this.running].map(([c, r]) => [c, r.startedAt])),
      taskProgress: {},
      drafts: Object.fromEntries([...this.drafts].map(([k, d]) => [k, { ...d, tools: [...d.tools] }])),
      browser: false,
    }
  }

  async http(method: string, url: URL, body: any): Promise<{ status: number; json: unknown } | 'lost'> {
    const p = url.pathname
    if (method === 'GET') this.gets.push(p)
    const fails = this.failNext.get(p) ?? 0
    if (fails > 0) {
      this.failNext.set(p, fails - 1)
      return { status: 503, json: { error: 'busy' } }
    }
    if (method === 'GET' && p === '/api/state') return { status: 200, json: this.state() }
    let m = /^\/api\/conversations\/([^/]+)\/messages$/.exec(p)
    if (m && method === 'GET') {
      const cid = decodeURIComponent(m[1]!)
      if (!this.convs.has(cid)) return { status: 404, json: { error: 'No existe' } }
      const limit = Number(url.searchParams.get('limit') ?? 300)
      const rows = this.conv(cid).filter((x) => !x.hidden)
      return { status: 200, json: rows.slice(-limit) }
    }
    if (method === 'POST' && (p === '/api/faro/messages' || (m = /^\/api\/conversations\/([^/]+)\/messages$/.exec(p)))) {
      const cid = p === '/api/faro/messages' ? String(body.currentBranchId) : decodeURIComponent(m![1]!)
      const prior = body.requestId && this.byRequest.get(body.requestId)
      let res: any
      if (prior) res = { ok: true, ...prior, duplicate: true }
      else {
        const stored = this.add(cid, { role: 'user', content: String(body.text ?? ''), requestId: body.requestId })
        if (body.requestId) this.byRequest.set(body.requestId, { messageId: stored.id, conversationId: cid })
        res = { ok: true, messageId: stored.id, conversationId: cid }
      }
      if (this.loseReceipts > 0) {
        this.loseReceipts--
        if (this.cutWithReceipt) {
          this.httpUp = false
          this.wsUp = false
          this.drop()
        }
        return 'lost'
      }
      return { status: 200, json: res }
    }
    if (p.startsWith('/api/asks')) return { status: 200, json: [] }
    if (p === '/api/notifications/summary') return { status: 200, json: { unseen: [], approvals: [], badge: 0 } }
    if (p === '/api/push/delivered') return { status: 200, json: { settled: [], waiting: [] } }
    return { status: 200, json: {} }
  }
  /** The link is back. */
  restore() {
    this.httpUp = true
    this.wsUp = true
  }
}

/** The network between the app and whichever base it reaches. */
export const net = { base: new Base(), latency: 2 }

export class FakeWS {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  authed = false
  url: string
  base: Base
  onopen: null | (() => void) = null
  onmessage: null | ((m: { data: string }) => void) = null
  onclose: null | ((e: { code: number }) => void) = null
  onerror: null | (() => void) = null
  constructor(url: string) {
    this.url = url
    this.base = net.base
    const base = this.base
    setTimeout(() => {
      if (this.readyState !== 0) return
      if (!base.wsUp) {
        this.readyState = 3
        this.onerror?.()
        this.onclose?.({ code: 1006 })
        return
      }
      this.readyState = 1
      base.sockets.add(this)
      base.connections++
      this.onopen?.()
    }, net.latency)
  }
  send(data: string) {
    if (this.readyState !== 1) return
    const m = JSON.parse(data)
    if (m.type === 'auth') {
      this.authed = true
      this.deliver(this.base.ready())
    } else if (m.type === 'ping') this.deliver({ type: 'pong' })
  }
  deliver(e: any) {
    const data = JSON.stringify(e)
    setTimeout(() => {
      if (this.readyState === 1) this.onmessage?.({ data })
    }, net.latency)
  }
  close() {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.base.sockets.delete(this)
    setTimeout(() => this.onclose?.({ code: 1000 }), net.latency)
  }
  serverClose(code: number) {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.base.sockets.delete(this)
    setTimeout(() => this.onclose?.({ code }), net.latency)
  }
}

async function fakeFetch(input: string, init: { method?: string; body?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const base = net.base
  const url = new URL(input)
  const method = init.method ?? 'GET'
  const aborted = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) return reject(aborted())
    init.signal?.addEventListener('abort', () => reject(aborted()), { once: true })
    void (async () => {
      await new Promise((r) => setTimeout(r, base.httpDelay + (method === 'GET' ? (base.slow.get(url.pathname) ?? 0) : 0)))
      if (!base.httpUp) throw new TypeError('Load failed')
      const r = await base.http(method, url, init.body ? JSON.parse(init.body) : undefined)
      if (method === 'GET') base.onRead?.(url.pathname)
      const lag = method === 'GET' ? (base.lagAfter.get(url.pathname) ?? 0) : 0
      if (lag) await new Promise((res) => setTimeout(res, lag))
      if (r === 'lost') throw new TypeError('Load failed')
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } })
    })().then(resolve, reject)
  })
}

export interface App {
  store: any
  FaroClient: any
  showingConversation: (agentId: string, conversationId: string) => () => void
  keepUnsent: (id: string, incognito: boolean, text: string, owner?: string, requestId?: string) => void
  readDraft: (id: string) => string
}

/** The page: the real modules over this file's socket and fetch (`mobile`: as the iPhone runs them). */
export async function loadApp(opts: { mobile: boolean }): Promise<App> {
  const stored = new Map<string, string>()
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
  const dom = installDom()
  withWindowAsks(dom)
  const d = dom.document as any
  d.visibilityState = 'visible'
  d.hidden = false
  d.hasFocus = () => true
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, language: 'es-ES', userAgent: 'iPhone' }, configurable: true, writable: true })
  const location = { search: '', pathname: '/', hash: '', href: 'capacitor://localhost/', origin: 'capacitor://localhost' }
  Object.assign(globalThis, { location, Event: FakeEvent, CustomEvent: FakeEvent, WebSocket: FakeWS, fetch: fakeFetch })
  Object.assign(dom.window, {
    location,
    navigator: (globalThis as any).navigator,
    localStorage: storage,
    setInterval: ((f: any, ms: any) => {
      const t = setInterval(f, ms)
      t.unref()
      return t
    }) as any,
    clearInterval,
  })
  ;(globalThis as any).__native = opts.mobile
  ;(globalThis as any).__capPlugins = {
    FaroSecure: { getItem: async () => ({ value: null }), setItem: async () => {}, removeItem: async () => {}, commitKey: async () => ({ committed: true }), deviceName: async () => ({ name: 'iPhone' }) },
    FaroTailscale: { start: async () => ({ state: 'running' }), connect: async () => ({ localPort: 1, secret: 's' }), status: async () => ({ state: 'running' }), stop: async () => {}, addListener: async () => ({ remove: async () => {} }) },
    FaroNotices: { status: async () => ({ configured: false, pushAvailable: false, environment: 'development', topic: 't' }), addListener: async () => ({ remove: async () => {} }), listening: async () => {}, shown: async () => ({ ids: [] }), handled: async () => {}, clear: async () => {}, registerCategories: async () => {} },
    FaroBadge: { set: async () => {} },
  }
  const out = await build({
    stdin: {
      contents: `
        export * as store from './api/store.ts'
        export { FaroClient } from './api/client.ts'
        export { showingConversation } from './api/notifications.ts'
        export { keepUnsent, readDraft } from './api/drafts.ts'
      `,
      resolveDir: `${UI}/src`,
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
          b.onResolve({ filter: /^@capacitor\/(core|app|status-bar|keyboard|local-notifications|haptics|browser)$/ }, (args) => ({ path: args.path, namespace: 'cap-mock' }))
          b.onLoad({ filter: /.*/, namespace: 'cap-mock' }, (args) => {
            if (args.path === '@capacitor/core') return { loader: 'js', contents: `export const Capacitor = { isNativePlatform: () => !!globalThis.__native, isPluginAvailable: () => false, getPlatform: () => 'ios' }; export const registerPlugin = (name) => globalThis.__capPlugins[name];` }
            if (args.path === '@capacitor/app') return { loader: 'js', contents: `export const App = { addListener: async () => ({ remove: async () => {} }) };` }
            return {
              loader: 'js',
              contents: `
                export const StatusBar = { setStyle: async () => {} }; export const Style = {};
                export const Keyboard = { addListener: async () => ({ remove: async () => {} }) };
                export const LocalNotifications = { checkPermissions: async () => ({ display: 'denied' }), addListener: async () => ({ remove: async () => {} }), getPending: async () => ({ notifications: [] }), removeAllDeliveredNotifications: async () => {} };
                export const Haptics = { impact: async () => {}, notification: async () => {}, selectionStart: async () => {}, selectionChanged: async () => {}, selectionEnd: async () => {} };
                export const ImpactStyle = {}; export const NotificationType = {}; export const Browser = { open: async () => {} };`,
            }
          })
        },
      },
    ],
  })
  const mod = { exports: {} as any }
  new Function('require', 'module', 'exports', out.outputFiles[0]!.text)(req, mod, mod.exports)
  return mod.exports as App
}

/** The client alone (api/client.ts with platform.ts), as the iPhone runs it: for what the socket does by itself. */
export async function loadClient(): Promise<{ FaroClient: any; tailnetEndpoint: (host: string, port: number, reset: boolean) => Promise<unknown> }> {
  const out = await build({
    stdin: {
      contents: `
        export { FaroClient } from './api/client.ts'
        export { tailnetEndpoint } from './api/platform.ts'
      `,
      resolveDir: `${UI}/src`,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' },
    plugins: [
      { name: 'no-css', setup: (b) => void b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })) },
      {
        name: 'cap-mocks',
        setup(b) {
          b.onResolve({ filter: /^@capacitor\// }, (args) => ({ path: args.path, namespace: 'cap-mock' }))
          b.onLoad({ filter: /.*/, namespace: 'cap-mock' }, (args) => {
            if (args.path === '@capacitor/core') return { loader: 'js', contents: `export const Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => false, getPlatform: () => 'ios' }; export const registerPlugin = (name) => globalThis.__capPlugins[name];` }
            return { loader: 'js', contents: `export const App = { addListener: async () => ({ remove: async () => {} }) };` }
          })
        },
      },
    ],
  })
  const mod = { exports: {} as any }
  new Function('require', 'module', 'exports', out.outputFiles[0]!.text)(req, mod, mod.exports)
  return mod.exports
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
export async function until(pred: () => boolean, ms = 8000, what = 'condition') {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await wait(5)
  }
}
