import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { createServer, request, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { waitFor } from './support/wait.ts'

/*
 * Pairing and device tokens after the security audit (docs/jueces/20-auditoria-seguridad.md):
 *  - a socket that is slow to authenticate is closed with 4408, never with the 4401 that means «refused»;
 *  - a 401 says why ('revoked', 'expired', 'unknown'), so a phone only forgets its pairing when it must;
 *  - Host and Origin: a rebound web page or a sandboxed iframe cannot drive the open routes;
 *  - a 'tailscale' code is redeemed only through faro-tsnet; re-pairing revokes what it replaces;
 *  - phones paired before the update keep working, through the tailnet only, and expire only after long disuse.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth, DEVICE_IDLE_DAYS } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')
const { bus } = await import('../src/bus.ts')
const { MIGRATIONS } = await import('../src/db.ts')

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY }
const sha = (t: string) => createHash('sha256').update(t).digest('hex')

const viaTsnet = (node = 'faro-iphone.tail1234.ts.net', addr = '100.64.0.7') => ({
  'x-faro-proxy-key': KEY,
  'x-faro-tailnet-user': 'lupe@example.com',
  'x-faro-tailnet-node': node,
  'x-faro-tailnet-addr': addr,
  'x-faro-via': 'tailscale',
})

/** Every server and database a test opened; closed at the end even when an assertion failed halfway. */
const open: (() => void)[] = []
after(() => open.forEach((close) => close()))

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

async function setup(dir = mkdtempSync(join(tmpdir(), 'faro-pair-'))) {
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const sockets = attachSockets(server, { ...app, runtime: { running: () => [] }, bridge: { connected: false, watch() {}, attach() {} } } as any, auth, { authWindowMs: 300 })
  const port = await listen(server)
  const call = async (method: string, path: string, opts: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  /** A pairing code from the Mac, then its redemption by a phone (through faro-tsnet unless `headers` says otherwise). */
  const pair = async (mode: 'tailscale' | 'direct' = 'tailscale', headers: Record<string, string> = viaTsnet(), extra: Record<string, unknown> = {}) => {
    const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode } })
    assert.equal(start.status, 200)
    return call('POST', '/api/pair/complete', { headers, body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios', secureEnclave: true, ...extra } })
  }
  /** 'ready', or the close code and reason of an /api/events socket. */
  const socket = (send: ((ws: WebSocket) => void) | null, headers: Record<string, string> = {}, opts: { autoPong?: boolean } = {}) =>
    new Promise<{ result: string; ws: WebSocket }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers, ...opts })
      ws.on('open', () => send?.(ws))
      ws.on('message', (m) => JSON.parse(String(m)).type === 'ready' && resolve({ result: 'ready', ws }))
      ws.on('close', (code, reason) => resolve({ result: `${code}:${reason}`, ws }))
      ws.on('error', () => resolve({ result: 'refused', ws }))
    })
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    sockets.close()
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(cleanup)
  return { app, auth, port, call, pair, socket, sockets, cleanup }
}

/** A raw request, to send a Host header fetch would not let us set. */
function rawGet(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

test('websocket: a slow auth message is a 4408 (try again), a refused token a 4401 with its reason', async () => {
  const { pair, socket, auth, cleanup } = await setup()
  // Nothing sent: the window passes. Not 4401, which the phone used to read as «removed from the Mac».
  assert.equal((await socket(null)).result, '4408:auth timeout')
  assert.equal((await socket((ws) => ws.send('not json'))).result, '4400:bad auth')
  assert.equal((await socket((ws) => ws.send(JSON.stringify({ type: 'auth', token: 'nope' })))).result, '4401:unknown')

  const phone = (await pair()).json
  const auth1 = (ws: WebSocket) => ws.send(JSON.stringify({ type: 'auth', token: phone.token }))
  const live = await socket(auth1, viaTsnet())
  assert.equal(live.result, 'ready')
  const closed = new Promise<string>((r) => live.ws.on('close', (code, reason) => r(`${code}:${reason}`)))
  auth.revoke(phone.device.id)
  assert.equal(await closed, '4401:revoked')
  assert.equal((await socket(auth1, viaTsnet())).result, '4401:revoked')
  cleanup()
})

test('websocket: a peer that stops answering pings is dropped', async () => {
  const { pair, socket, sockets, cleanup } = await setup()
  const phone = (await pair()).json
  const silent = await socket((ws) => ws.send(JSON.stringify({ type: 'auth', token: phone.token })), viaTsnet(), { autoPong: false })
  assert.equal(silent.result, 'ready')
  const closed = new Promise<number>((r) => silent.ws.on('close', (code) => r(code)))
  sockets.sweep() // ping
  await new Promise((r) => setTimeout(r, 50))
  sockets.sweep() // no pong came back: gone
  assert.equal(await closed, 1006)

  // One that answers stays.
  const alive = await socket((ws) => ws.send(JSON.stringify({ type: 'auth', token: phone.token })), viaTsnet())
  sockets.sweep()
  await new Promise((r) => setTimeout(r, 50))
  sockets.sweep()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive.ws.readyState, WebSocket.OPEN)
  alive.ws.close()
  cleanup()
})

test('401s say why: revoked, expired or unknown', async () => {
  const { pair, call, auth, app, cleanup } = await setup()
  const phone = (await pair()).json
  assert.equal((await call('GET', '/api/devices/me', { token: phone.token, headers: viaTsnet() })).json.kind, 'device')
  let r = await call('GET', '/api/state', { token: 'never-issued', headers: viaTsnet() })
  assert.deepEqual([r.status, r.json.code], [401, 'unknown'])

  // Unused for longer than the idle window: expired (and said so), not just «no autorizado».
  const old = new Date(Date.now() - (DEVICE_IDLE_DAYS + 1) * 86_400_000).toISOString()
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', old, phone.device.id)
  r = await call('GET', '/api/state', { token: phone.token, headers: viaTsnet() })
  assert.deepEqual([r.status, r.json.code], [401, 'expired'])
  assert.equal(auth.devices().find((d) => d.id === phone.device.id)!.revokedReason, 'expired')

  // In use: every request renews it.
  const other = (await pair('tailscale', viaTsnet('faro-ipad.tail1234.ts.net', '100.64.0.8'))).json
  const recent = new Date(Date.now() - (DEVICE_IDLE_DAYS - 1) * 86_400_000).toISOString()
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', recent, other.device.id)
  assert.equal((await call('GET', '/api/state', { token: other.token, headers: viaTsnet('faro-ipad.tail1234.ts.net', '100.64.0.8') })).status, 200)
  assert.ok(Date.parse(auth.devices().find((d) => d.id === other.device.id)!.lastSeenAt!) > Date.now() - 60_000)

  auth.revoke(other.device.id)
  r = await call('GET', '/api/state', { token: other.token, headers: viaTsnet('faro-ipad.tail1234.ts.net', '100.64.0.8') })
  assert.deepEqual([r.status, r.json.code], [401, 'revoked'])
  cleanup()
})

test('host and origin: a rebound name or a sandboxed iframe cannot reach the server', async () => {
  const { port, call, socket, auth, cleanup } = await setup()
  assert.equal(await rawGet(port, '/api/health', `127.0.0.1:${port}`), 200)
  assert.equal(await rawGet(port, '/api/health', `localhost:${port}`), 200)
  assert.equal(await rawGet(port, '/api/health', `evil.example:${port}`), 421)
  assert.equal(await rawGet(port, '/api/health', 'faro-mac.tail1234.ts.net'), 421)
  assert.equal((await socket(null, { host: `evil.example:${port}` })).result, 'refused')
  assert.equal((await socket(null, { origin: 'https://evil.example' })).result, 'refused')
  assert.equal((await socket(null, { origin: 'https://faro-mobile.invalid.example' })).result, 'refused')
  assert.equal((await socket(null, { origin: 'https://faro-mobile.invalid' })).result, '4408:auth timeout')

  // A code redeemed from a page in a sandboxed iframe (Origin null) is refused and stays usable.
  const { secret } = auth.startPairing('direct')
  const body = { secret, name: 'iPhone', platform: 'ios' }
  assert.equal((await call('POST', '/api/pair/complete', { headers: { origin: 'null' }, body })).status, 403)
  assert.equal((await call('POST', '/api/pair/complete', { headers: { origin: 'https://evil.example' }, body })).status, 403)
  assert.equal((await call('POST', '/api/pair/complete', { headers: { origin: 'capacitor://localhost' }, body })).status, 200)
  // The desktop's own file:// page (Origin null) still uses the API with its token.
  assert.equal((await call('GET', '/api/state', { token: ADMIN, headers: { origin: 'null' } })).status, 200)
  // And so many failures no longer lock pairing for everyone: only that caller.
  for (let i = 0; i < 9; i++) await call('POST', '/api/pair/complete', { body: { secret: `nope${i}` } })
  assert.equal((await call('POST', '/api/pair/complete', { body: { secret: 'nope' } })).status, 429)
  assert.equal((await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: 'nope' } })).status, 401)
  cleanup()
})

test('health: the server proves it holds the keys, so faro-tsnet and the Mac app can check who listens', async () => {
  const { call, cleanup } = await setup()
  const nonce = 'n0nce-abcdefghijklmnop'
  const r = await call('GET', `/api/health?challenge=${nonce}`)
  const proof = (key: string) => createHmac('sha256', key).update(`faro-health:v1:${nonce}`).digest('base64url')
  assert.equal(r.json.proof.proxy, proof(KEY))
  assert.equal(r.json.proof.desktop, proof(ADMIN))
  assert.equal((await call('GET', '/api/health?challenge=short')).json.proof, undefined)
  assert.equal((await call('GET', '/api/health')).json.name, 'Faro')
  cleanup()
})

test('pairing notices describe both connection routes in the language selected on the Mac', async () => {
  const { app, pair, cleanup } = await setup()
  const { language, setLanguage } = await import('../src/i18n/index.ts')
  const previous = language().choice
  try {
    setLanguage('en')
    for (const mode of ['direct', 'tailscale'] as const) {
      const name = 'Audit ' + mode
      assert.equal((await pair(mode, mode === 'direct' ? {} : viaTsnet(), { name })).status, 200)
      const notice = app.notifications.list(5).find(n => n.title === 'New device: ' + name)
      const source = mode === 'direct' ? 'Paired from this Mac.' : 'Paired from faro-iphone.tail1234.ts.net over your private network.'
      assert.equal(notice?.body, source + ' If it wasn’t you, revoke it in Settings › Mobile devices.')
    }
  } finally { setLanguage(previous); cleanup() }
})

test('pairing: a tailscale code works only through faro-tsnet; the Mac hears about every new device', async () => {
  const { call, app, cleanup } = await setup()
  const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
  const body = { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' }
  // A process on the Mac that read the code from the pasteboard: refused, and the code is not used up.
  const local = await call('POST', '/api/pair/complete', { body })
  assert.equal(local.status, 403)
  assert.match(local.json.error, /iPhone/)
  const phone = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body })
  assert.equal(phone.status, 200, JSON.stringify(phone.json))
  assert.equal(phone.json.device.node, 'faro-iphone.tail1234.ts.net')
  const notice = app.notifications.list(5).find((n) => n.title === 'Nuevo dispositivo: iPhone de Lupe')
  assert.ok(notice, 'a notice on the Mac')
  assert.equal(notice!.kind, 'connector') // its tap opens Ajustes › Conexiones, where «Revocar» is
  assert.match(notice!.body, /faro-iphone\.tail1234\.ts\.net/)

  // A phone paired through the tailnet is useless from the Mac itself.
  assert.equal((await call('GET', '/api/state', { token: phone.json.token, headers: viaTsnet() })).status, 200)
  assert.deepEqual((await call('GET', '/api/state', { token: phone.json.token })).json.code, 'unknown')

  // A direct code (the Simulator) pairs locally; with no mode the Mac's route defaults to tailscale.
  const direct = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'direct' } })
  const sim = await call('POST', '/api/pair/complete', { body: { secret: direct.json.secret, name: 'Simulador', platform: 'ios' } })
  assert.equal(sim.status, 200)
  assert.equal((await call('GET', '/api/state', { token: sim.json.token })).status, 200)
  const legacyUi = await call('POST', '/api/pair/start', { token: ADMIN })
  assert.equal((await call('POST', '/api/pair/complete', { body: { secret: legacyUi.json.secret, name: 'x', platform: 'ios' } })).status, 403)
  cleanup()
})

test('re-pairing revokes the token it replaces (by its hash, and older rows of the same node) once the new one is used', async () => {
  const { pair, call, auth, app, cleanup } = await setup()
  const first = (await pair()).json
  // The same phone pairs again from the same node (it lost its token).
  const second = (await pair()).json
  assert.equal(second.replaced, 1)
  // Until the phone uses its new token, the old one still works: if the answer to the pairing was lost on the way,
  // the phone is not left with nothing.
  assert.equal((await call('GET', '/api/state', { token: first.token, headers: viaTsnet() })).status, 200)
  assert.equal((await call('GET', '/api/state', { token: second.token, headers: viaTsnet() })).status, 200)
  assert.deepEqual((await call('GET', '/api/state', { token: first.token, headers: viaTsnet() })).json.code, 'revoked')
  assert.equal(auth.devices().find((d) => d.id === first.device.id)!.revokedReason, 'replaced')

  // Reinstalled (a new node), the phone still has its token in the Keychain and sends its hash.
  const node2 = viaTsnet('faro-iphone-1.tail1234.ts.net', '100.64.0.9')
  const third = (await pair('tailscale', node2, { previousTokenHash: sha(second.token) })).json
  assert.equal(third.replaced, 1)
  assert.equal((await call('GET', '/api/state', { token: third.token, headers: node2 })).status, 200)
  assert.deepEqual((await call('GET', '/api/state', { token: second.token, headers: viaTsnet() })).json.code, 'revoked')
  // Another person's hash or garbage changes nothing.
  const ipad = viaTsnet('faro-ipad.tail1234.ts.net', '100.64.0.10')
  const other = (await pair('tailscale', ipad, { previousTokenHash: 'x'.repeat(64) })).json
  assert.equal(other.replaced, 0)
  assert.equal((await call('GET', '/api/state', { token: other.token, headers: ipad })).status, 200)
  assert.equal((await call('GET', '/api/state', { token: third.token, headers: node2 })).status, 200)
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM devices WHERE revoked = 0')!.n, 2)
  cleanup()
})

test('migration: a phone paired before the update keeps its token, through the tailnet only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-pair-mig-'))
  // The database as it was before: every migration up to (not including) the devices one.
  const mine = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN tailnet_node'))
  assert.ok(mine > 0)
  const raw = new DatabaseSync(join(dir, 'faro.db'))
  raw.exec('PRAGMA foreign_keys = ON;')
  raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (let i = 0; i < mine; i++) raw.exec(MIGRATIONS[i]!)
  raw.prepare('INSERT INTO schema_version (version) VALUES (?)').run(mine)
  const token = 'phone-token-from-before-the-update'
  const ts = new Date(Date.now() - 3_600_000).toISOString()
  raw.prepare('INSERT INTO devices (id, name, platform, public_key, token_hash, secure_enclave, revoked, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)').run('dev_old', 'iPhone', 'ios', 'PK', sha(token), ts, ts)
  // One paired some other way (a direct link): it keeps working where it comes from.
  const direct = 'direct-token-from-before-the-update'
  raw.prepare('INSERT INTO devices (id, name, platform, public_key, token_hash, secure_enclave, revoked, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)').run('dev_direct', 'iPhone', 'ios', 'PK2', sha(direct), ts, ts)
  raw.close()

  const { call, auth, app, socket, cleanup } = await setup(dir)
  // Same token, no new pairing: the HTTP API and the live socket accept it through faro-tsnet.
  assert.equal((await call('GET', '/api/state', { token, headers: viaTsnet() })).status, 200)
  const ws = await socket((w) => w.send(JSON.stringify({ type: 'auth', token })), viaTsnet())
  assert.equal(ws.result, 'ready')
  ws.ws.close()
  // Its node is learnt on first use, quietly; from a process on the Mac the token is worthless.
  assert.equal(auth.devices().find((d) => d.id === 'dev_old')!.node, 'faro-iphone.tail1234.ts.net')
  assert.equal(app.notifications.list(10).filter((n) => n.title.includes('otro equipo')).length, 0)
  assert.equal((await call('GET', '/api/state', { token })).json.code, 'unknown')
  // Seen from another node later (reinstalled): still works, and the Mac says so.
  assert.equal((await call('GET', '/api/state', { token, headers: viaTsnet('faro-iphone-1.tail1234.ts.net', '100.64.0.9') })).status, 200)
  assert.equal(app.notifications.list(10).filter((n) => n.title.includes('otro equipo')).length, 1)
  assert.equal((await call('GET', '/api/state', { token: direct })).status, 200)
  assert.equal((await call('GET', '/api/state', { token: direct })).status, 200)
  cleanup()
})

test('the sign-in address of a connector reaches the Mac\'s socket, never a phone\'s', async () => {
  const { pair, socket, cleanup } = await setup()
  try {
    const phone = (await pair()).json
    const mac = await socket((w) => w.send(JSON.stringify({ type: 'auth', token: ADMIN })))
    const iphone = await socket((w) => w.send(JSON.stringify({ type: 'auth', token: phone.token })), viaTsnet())
    assert.equal(mac.result, 'ready')
    assert.equal(iphone.result, 'ready')
    const heard = (w: WebSocket) => {
      const list: any[] = []
      w.on('message', (m) => list.push(JSON.parse(String(m))))
      return list
    }
    const onMac = heard(mac.ws), onPhone = heard(iphone.ws)
    const link = 'https://auth.example/authorize?state=uno-solo&code_challenge=x'
    bus.publish({ type: 'mcp.auth', serverId: 'mcp_1', url: link } as any)
    bus.publish({ type: 'proton.setup', component: 'pass', phase: 'sign-in', url: 'https://account.proton.example/login?token=uno-solo' } as any)
    bus.publish({ type: 'proton.setup', component: 'pass', phase: 'signed-in' } as any)
    await waitFor(() => onMac.length >= 3 && onPhone.length >= 3, { what: 'both sockets to hear the three events' })
    // The Mac gets the addresses; the phone hears the same events (its screen refreshes) without them.
    assert.deepEqual(onMac.map((m) => m.url), [link, 'https://account.proton.example/login?token=uno-solo', undefined])
    assert.deepEqual(onPhone.map((m) => [m.type, m.phase ?? null]), [['mcp.auth', null], ['proton.setup', 'sign-in'], ['proton.setup', 'signed-in']])
    assert.equal(JSON.stringify(onPhone).includes('uno-solo'), false)
    assert.equal(onPhone[0].serverId, 'mcp_1')
  } finally {
    cleanup()
  }
})

test('a page cannot make the events socket buffer megabytes before it has authenticated', async () => {
  const { socket, cleanup } = await setup()
  try {
    // Origin «null» (a sandboxed iframe) is allowed through; its first message is far larger than any app's.
    const big = await socket((w) => w.send(JSON.stringify({ type: 'auth', token: 'a'.repeat(2 * 1024 * 1024) })), { origin: 'null' })
    assert.match(big.result, /^1009:|^refused$/)
    // A normal message still authenticates, and one with multi-byte characters up to the app's own limit is read.
    const ok = await socket((w) => w.send(JSON.stringify({ type: 'auth', token: ADMIN })), { origin: 'null' })
    assert.equal(ok.result, 'ready')
    ok.ws.send(JSON.stringify({ type: 'ping', pad: 'ñ'.repeat(10_000) }))
    const pong = await new Promise<string>((resolve) => {
      ok.ws.on('message', (m) => String(m).includes('pong') && resolve('pong'))
      ok.ws.on('close', (c) => resolve(`closed ${c}`))
      setTimeout(() => resolve('silent'), 500)
    })
    assert.equal(pong, 'pong')
  } finally {
    cleanup()
  }
})

test('a pairing code is single-use and expires: a second redemption or one after its time pairs nothing', async () => {
  const { call, app, cleanup } = await setup()
  const devices = () => Number(app.db.get('SELECT COUNT(*) AS n FROM devices')!.n)
  const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
  const body = { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' }
  assert.equal((await call('POST', '/api/pair/complete', { headers: viaTsnet(), body })).status, 200)
  assert.equal(devices(), 1)
  // The same code again, from the same phone or another one: refused, and no second device row.
  assert.equal((await call('POST', '/api/pair/complete', { headers: viaTsnet(), body })).status, 401)
  assert.equal((await call('POST', '/api/pair/complete', { headers: viaTsnet('otro.tail1234.ts.net', '100.64.0.9'), body })).status, 401)
  assert.equal(devices(), 1)
  // A fresh code whose ten minutes have passed.
  const late = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
  app.db.run('UPDATE pairings SET expires_at = ? WHERE secret_hash = ?', new Date(Date.now() - 1000).toISOString(), sha(late.json.secret))
  assert.equal((await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { ...body, secret: late.json.secret } })).status, 401)
  assert.equal(devices(), 1)
  cleanup()
})

test('«Desconectar» on the phone revokes its token: over HTTP it is a 401 revoked, and its open socket is closed with 4401', async () => {
  const { pair, call, socket, auth, cleanup } = await setup()
  const phone = (await pair()).json
  const live = await socket((ws) => ws.send(JSON.stringify({ type: 'auth', token: phone.token })), viaTsnet())
  assert.equal(live.result, 'ready')
  const closed = new Promise<string>((r) => live.ws.on('close', (code, reason) => r(`${code}:${reason}`)))
  assert.equal((await call('POST', '/api/devices/me/forget', { token: phone.token, headers: viaTsnet() })).status, 200)
  assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 2000))]), '4401:revoked')
  live.ws.terminate()
  const after = await call('GET', '/api/state', { token: phone.token, headers: viaTsnet() })
  assert.deepEqual([after.status, after.json.code], [401, 'revoked'])
  assert.equal(auth.devices().find((d) => d.id === phone.device.id)!.revoked, true)
  cleanup()
})

test('the Mac\'s strong proof is the strong token and nothing else: wrong, empty, other lengths or another key give strong:false', async () => {
  const { auth, cleanup } = await setup()
  const strongOf = (header: unknown) => (auth.principalFor(ADMIN, header) as any)?.strong
  assert.equal(strongOf(tokens.strong), true)
  for (const wrong of [undefined, '', 'x', tokens.strong + 'x', tokens.strong.slice(1), 't'.repeat(32), ADMIN, tokens.bridge, KEY, 42, [tokens.strong]]) assert.equal(strongOf(wrong), false, String(wrong))
  // The strong header on its own proves nothing: the caller is the one behind the bearer.
  assert.equal(auth.principalFor('nope', tokens.strong), undefined)
  assert.equal(auth.principalFor(tokens.strong, tokens.strong), undefined)
  cleanup()
})
