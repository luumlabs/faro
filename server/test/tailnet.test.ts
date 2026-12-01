import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

// A server a failed assertion leaves listening keeps the whole run alive: every one is closed when the file ends.
const servers: Server[] = []
after(() => servers.forEach((s) => { s.close(); s.closeAllConnections() }))

/*
 * Tailscale: the server believes the X-Faro-Tailnet-* identity headers only
 * on requests that carry faro-tsnet's per-launch proxy key, refuses tailnet headers without it, and never accepts
 * the desktop's tokens from the tailnet. The paired iPhone, which arrives through faro-tsnet with the key, keeps
 * working.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth, TAILNET_HEADERS } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY }

/** Exactly what faro-tsnet adds to a request from the person's iPhone. */
const viaTsnet = (addr = '100.64.0.7', key = KEY) => ({
  'x-faro-proxy-key': key,
  'x-faro-tailnet-user': 'lupe@example.com',
  'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net',
  'x-faro-tailnet-addr': addr,
  'x-faro-via': 'tailscale',
})

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

async function setup(authTokens: typeof tokens | Omit<typeof tokens, 'proxy'> = tokens) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tailnet-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, authTokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  servers.push(server)
  const port = await listen(server)
  const call = async (method: string, path: string, opts: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  return { app, auth, call, cleanup: () => (server.close(), app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const fakeReq = (headers: Record<string, string>, remoteAddress = '127.0.0.1') => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage

test('tailnet: identity headers count only next to the right proxy key', async () => {
  const { auth, cleanup } = await setup()
  assert.deepEqual(auth.via(fakeReq({ authorization: 'Bearer x' })), { kind: 'local' })
  assert.deepEqual(auth.via(fakeReq(viaTsnet())), { kind: 'tailnet', peer: { user: 'lupe@example.com', node: 'faro-iphone.tail1234.ts.net', addr: '100.64.0.7' } })
  // A local process that knows the header names but not the key.
  const { 'x-faro-proxy-key': _key, ...withoutKey } = viaTsnet()
  const forgeries: Record<string, string>[] = [withoutKey, viaTsnet('100.64.0.7', 'guessed'), viaTsnet('100.64.0.7', KEY + 'x'), { 'x-faro-tailnet-addr': '100.64.0.9' }, { 'x-faro-via': 'tailscale' }, { 'x-faro-proxy-key': 'nope' }, { ...viaTsnet(), x_faro_tailnet_user: 'mallory@evil.com' }, { x_faro_proxy_key: KEY }]
  for (const headers of forgeries)
    assert.equal(auth.via(fakeReq(headers)).kind, 'forged', JSON.stringify(headers))
  // The limiter key is the real peer only when faro-tsnet vouches for it.
  assert.equal(auth.pairingPeer(fakeReq(viaTsnet('100.64.0.9'))), 'tailnet:100.64.0.9')
  assert.equal(auth.pairingPeer(fakeReq({}, '127.0.0.1')), 'local:127.0.0.1')
  cleanup()
})

test('tailnet: the paired iPhone pairs and works through faro-tsnet; forgeries and the admin token from the tailnet do not', async () => {
  const { call, cleanup } = await setup()
  // Pairing, as the iPhone does it: the code comes from the Mac, the phone completes it over the tailnet.
  const start = await call('POST', '/api/pair/start', { token: ADMIN })
  assert.equal(start.status, 200)
  const paired = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' } })
  assert.equal(paired.status, 200, JSON.stringify(paired.json))
  const phone = paired.json.token as string

  // The phone through faro-tsnet: its requests pass.
  let r = await call('GET', '/api/state', { token: phone, headers: viaTsnet() })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(r.json.me.kind, 'device')
  assert.equal((await call('GET', '/api/health', { headers: viaTsnet() })).status, 200)
  // …and Mac-only routes stay Mac-only.
  assert.equal((await call('POST', '/api/pair/start', { token: phone, headers: viaTsnet() })).status, 403)

  // The desktop's admin token works on 127.0.0.1, never from the tailnet.
  assert.equal((await call('GET', '/api/state', { token: ADMIN })).status, 200)
  assert.equal((await call('GET', '/api/state', { token: ADMIN, headers: viaTsnet() })).status, 401)

  // Tailnet headers without the key are refused on every route, open ones included.
  const { 'x-faro-proxy-key': _k, ...noKey } = viaTsnet()
  for (const headers of [noKey, viaTsnet('100.64.0.7', 'guessed')]) {
    for (const [method, path, token] of [['GET', '/api/state', ADMIN], ['GET', '/api/state', phone], ['GET', '/api/health', undefined], ['POST', '/api/pair/complete', undefined]] as const) {
      r = await call(method, path, { token, headers, body: method === 'POST' ? { secret: 'x' } : undefined })
      assert.equal(r.status, 403, `${method} ${path} ${JSON.stringify(headers)}`)
      assert.match(r.json.error, /red privada/)
    }
  }
  cleanup()
})

test('tailnet: pairing is throttled per real peer, and a local process cannot invent peers', async () => {
  const { call, cleanup } = await setup()
  const attempt = (headers: Record<string, string>, i: number) => call('POST', '/api/pair/complete', { headers, body: { secret: `nope${i}` } }).then((r) => r.status)
  let last = 0
  for (let i = 0; i < 9; i++) last = await attempt(viaTsnet('100.64.0.9'), i)
  assert.equal(last, 429)
  assert.equal(await attempt(viaTsnet('100.64.0.10'), 0), 401) // another device is not locked out by it
  assert.equal(await attempt({}, 0), 401) // nor is the Mac itself
  // Before, X-Faro-Tailnet-Addr alone opened a fresh bucket per value; now it is a forgery.
  assert.equal(await attempt({ 'x-faro-tailnet-addr': '100.64.0.11' }, 0), 403)
  cleanup()
})

test('tailnet: a server without a proxy key (standalone) trusts no tailnet header', async () => {
  const { admin, strong, bridge } = tokens
  const { call, auth, cleanup } = await setup({ admin, strong, bridge })
  assert.equal(auth.via(fakeReq(viaTsnet())).kind, 'forged')
  assert.equal((await call('GET', '/api/state', { token: ADMIN, headers: viaTsnet() })).status, 403)
  assert.equal((await call('GET', '/api/state', { token: ADMIN })).status, 200)
  cleanup()
  // A short key is no key.
  const short = await setup({ admin, strong, bridge, proxy: 'short' } as any)
  assert.equal(short.auth.via(fakeReq(viaTsnet('100.64.0.7', 'short'))).kind, 'forged')
  short.cleanup()
})

test('tailnet: sockets follow the same rule (events for paired devices, bridge only on the Mac)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tailnet-ws-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const server = createServer()
  servers.push(server)
  const attached: unknown[] = []
  attachSockets(server, { runtime: { running: () => [] }, bridge: { connected: false, watch() {}, attach: (ws: unknown) => attached.push(ws) } } as any, auth)
  const port = await listen(server)
  const { secret } = auth.startPairing()
  const phone = auth.completePairing({ secret, name: 'iPhone', platform: 'ios' }, 'test').token

  /** 'ready', a close code, or 'refused' when the upgrade itself is turned down. */
  const open = (path: string, token: string, headers: Record<string, string> = {}) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })))
      ws.on('message', (m) => {
        if (JSON.parse(String(m)).type === 'ready') {
          resolve('ready')
          ws.close()
        }
      })
      ws.on('close', (code) => resolve(String(code)))
      ws.on('error', () => resolve('refused'))
    })

  assert.equal(await open('/api/events', phone, viaTsnet()), 'ready')
  assert.equal(await open('/api/events', ADMIN), 'ready')
  assert.equal(await open('/api/events', ADMIN, viaTsnet()), '4401')
  assert.equal(await open('/api/events', phone, { 'x-faro-tailnet-user': 'mallory@evil.com' }), 'refused')
  assert.equal(await open('/api/bridge', tokens.bridge, viaTsnet()), 'refused')
  assert.equal(await open('/api/bridge', tokens.bridge), 'ready')
  assert.equal(attached.length, 1)
  server.close()
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('the agents\' browser bridge only takes its own token: the admin token, a wrong one, a non-string or none close it with 4401 and replace nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-bridge-ws-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const server = createServer()
  servers.push(server)
  const attached: unknown[] = []
  attachSockets(server, { runtime: { running: () => [] }, bridge: { connected: false, watch() {}, attach: (ws: unknown) => attached.push(ws) } } as any, auth)
  const port = await listen(server)
  /** What the bridge answers to a first message: 'ready', or the close code. */
  const first = (message: unknown) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/bridge`)
      ws.on('open', () => ws.send(JSON.stringify(message)))
      ws.on('message', (m) => {
        if (JSON.parse(String(m)).type === 'ready') {
          resolve('ready')
          ws.close()
        }
      })
      ws.on('close', (code) => resolve(String(code)))
      ws.on('error', () => resolve('error'))
    })
  const wrong: [string, unknown][] = [
    ['the admin token', { type: 'auth', token: ADMIN }],
    ['the strong token', { type: 'auth', token: tokens.strong }],
    ['a wrong 32-character token', { type: 'auth', token: 'c'.repeat(32) }],
    ['the right token with one more character', { type: 'auth', token: tokens.bridge + 'x' }],
    ['a number', { type: 'auth', token: 7 }],
    ['a list holding the right token', { type: 'auth', token: [tokens.bridge] }],
    ['no token', { type: 'auth' }],
    ['the right token under another type', { type: 'hello', token: tokens.bridge }],
  ]
  for (const [what, message] of wrong) assert.equal(await first(message), '4401', what)
  assert.equal(attached.length, 0, 'none of them took the bridge')
  assert.equal(await first({ type: 'auth', token: tokens.bridge }), 'ready')
  assert.equal(attached.length, 1)
  server.close()
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('tailnet: the server and faro-tsnet agree on the header names', () => {
  const go = readFileSync(new URL('../../native/tsnet/proxy.go', import.meta.url), 'utf8')
  const names = [...go.matchAll(/Header\w+\s*=\s*"(X-Faro-[\w-]+)"/g)].map((m) => m[1]!.toLowerCase())
  assert.deepEqual(names.sort(), [...TAILNET_HEADERS].sort())
})
