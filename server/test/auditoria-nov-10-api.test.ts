import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Audit of 10 Nov 2026 (docs/auditoria-2026-11-10.md), the «Bajos» at the server's edge:
 *  - a request target that is not a URL («GET //») is answered 400, and on an upgrade its socket is closed: nothing
 *    hangs and nothing reaches unhandledRejection / uncaughtException;
 *  - the narrow push token honours and renews the pairing's 90 days;
 *  - a rule's conditions keep only the keys the gate reads (`__proto__` and typos are dropped, a wrong kind is refused);
 *  - a proxy key too short to be used says so once.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth, DEVICE_IDLE_DAYS } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')
const { pushService } = await import('../src/services/push.ts')
const { Policy, ruleConditions } = await import('../src/gate/policy.ts')
const { Db } = await import('../src/db.ts')

const ADMIN = 'a'.repeat(32)
const STRONG = 's'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: STRONG, bridge: 'b'.repeat(32), proxy: KEY }
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })

const open: (() => void)[] = []
after(() => open.forEach((close) => close()))

const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-borde-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const push = pushService(app, { clearDelayMs: 50 })
  let network: unknown = null
  const handle = createApi(app, auth, { get: () => network, set(v) { network = v } })
  const server = createServer((req, res) => void handle(req, res))
  const sockets = attachSockets(server, app, auth)
  const port = await listen(server)
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const phone = async () => {
    const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
    const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' } })
    assert.equal(done.status, 200)
    const token = done.json.token as string
    return { token, id: done.json.device.id as string, as: (method: string, path: string, body?: unknown) => call(method, path, { token, headers: viaTsnet(), body }) }
  }
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    push.stop()
    sockets.close()
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(cleanup)
  return { app, auth, call, phone, port, cleanup }
}

test('network enrollment belongs to the base owner and the paired phone still sees its connection state', async t => {
  const { call, phone, cleanup } = await setup()
  t.after(cleanup)
  const device = await phone()
  const status = { state: 'needs_login', authURL: 'https://login.tailscale.com/a/example' }
  assert.equal((await call('PUT', '/api/system/network', { token: ADMIN, body: status })).status, 200)
  assert.deepEqual((await call('GET', '/api/system/network', { token: ADMIN })).json, status)
  assert.deepEqual((await device.as('GET', '/api/state')).json.network, { state: 'needs_login' })
  assert.equal((await device.as('GET', '/api/system/network')).status, 403)
})

/** What the server says to raw bytes: its answer, and whether it closed the socket (never «still waiting»). */
function raw(port: number, bytes: string, ms = 3000): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    let text = ''
    let done = false
    const finish = (closed: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ text, closed })
    }
    const timer = setTimeout(() => finish(false), ms)
    socket.on('connect', () => socket.write(bytes))
    socket.on('data', (c) => {
      text += c.toString('utf8')
      // An HTTP answer is complete once its JSON body arrived (the server keeps the connection alive).
      if (/\r\n\r\n\{.*\}$/s.test(text)) finish(false)
    })
    socket.on('close', () => finish(true))
    socket.on('error', () => finish(true))
  })
}

test('a request target that is not a URL is answered 400; on an upgrade its socket is closed; nothing is left unhandled', async () => {
  const { port, call, cleanup } = await setup()
  const loose: unknown[] = []
  const note = (e: unknown) => void loose.push(e)
  process.on('unhandledRejection', note)
  process.on('uncaughtException', note)
  try {
    for (const target of ['//', 'http://[', '//?x=1']) {
      const r = await raw(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
      assert.match(r.text, /^HTTP\/1\.1 400 /, `${target}: answered, not left waiting`)
      assert.match(r.text, /"error":/)
    }
    // Without a valid Host it is still an answer (the target is read first).
    assert.match((await raw(port, 'GET // HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n')).text, /^HTTP\/1\.1 4\d\d /)
    for (const target of ['//', 'http://[']) {
      const r = await raw(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
      assert.equal(r.closed, true, `${target}: the socket is closed, not kept`)
      assert.equal(r.text, '')
    }
    // The server is as it was.
    assert.equal((await call('GET', '/api/health')).status, 200)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(loose, [])
  } finally {
    process.off('unhandledRejection', note)
    process.off('uncaughtException', note)
    cleanup()
  }
})

test('the narrow push token lives as long as the pairing: 90 idle days end it, and each use renews both', async () => {
  const { app, call, phone, cleanup } = await setup()
  const fetchWith = (token: string) => call('POST', '/api/push/fetch', { token, headers: viaTsnet(), body: {} })
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
  const seen = (id: string) => app.db.get<{ last_seen_at: string; revoked: number; revoked_reason: string | null }>('SELECT last_seen_at, revoked, revoked_reason FROM devices WHERE id = ?', id)!

  // A phone used only from its lock screen stays paired: the refresh counts as use.
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', daysAgo(DEVICE_IDLE_DAYS - 1), p.id)
  assert.equal((await fetchWith(reg.json.fetchToken)).status, 200)
  assert.ok(Date.now() - Date.parse(seen(p.id).last_seen_at) < 60_000, 'the refresh renewed the pairing')
  assert.equal((await p.as('GET', '/api/devices/me')).status, 200, 'and its full token still works')
  // Answering from the lock screen renews it too (the answer itself is refused: there is no such question).
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', daysAgo(DEVICE_IDLE_DAYS - 1), p.id)
  assert.notEqual((await call('POST', '/api/push/answer', { token: reg.json.fetchToken, headers: viaTsnet(), body: { askId: 'ask_nope0000000000', option: 'x' } })).status, 401)
  assert.ok(Date.now() - Date.parse(seen(p.id).last_seen_at) < 60_000)

  // Unused for more than 90 days, the narrow token is refused and the pairing is over, for the full token too.
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', daysAgo(DEVICE_IDLE_DAYS + 1), p.id)
  assert.equal((await fetchWith(reg.json.fetchToken)).status, 401)
  assert.deepEqual([seen(p.id).revoked, seen(p.id).revoked_reason], [1, 'expired'])
  const full = await p.as('GET', '/api/devices/me')
  assert.deepEqual([full.status, full.json.code], [401, 'expired'])
  assert.equal((await fetchWith(reg.json.fetchToken)).status, 401, 'and it stays refused')
  cleanup()
})

test('a rule keeps only the conditions the gate reads: unknown keys and __proto__ are dropped, a wrong kind is refused', async () => {
  const { app, port, cleanup } = await setup()
  /** The body exactly as written: JSON.stringify would not send `__proto__` as an own key. */
  const post = async (body: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/rules`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, 'x-faro-strong': STRONG }, body })
    return { status: res.status, json: (await res.json().catch(() => null)) as any }
  }
  const rule = (conditions: string) => post(`{"effect":"ask","category":"browser","conditions":${conditions}}`)
  const stored = (id: string) => app.db.get<{ conditions: string }>('SELECT conditions FROM rules WHERE id = ?', id)!.conditions

  const made = await rule('{"__proto__":{"polluted":true},"constructor":{"x":1},"domain":"Shop.Example.com","dominio":"typo.example","evil":"<script>","maxAmountCents":5000,"currency":"usd","budget":{"amountCents":900,"period":"week","extra":1}}')
  assert.equal(made.status, 200)
  assert.deepEqual(JSON.parse(stored(made.json.id)), { domain: 'shop.example.com', maxAmountCents: 5000, currency: 'usd', budget: { amountCents: 900, period: 'week' } })
  assert.doesNotMatch(stored(made.json.id), /__proto__|constructor|dominio|evil|extra/)
  assert.equal(({} as any).polluted, undefined)

  // Empty conditions are simply absent; a value of the wrong kind is a 400 and nothing is stored.
  const empty = await rule('{"domain":"","merchant":null,"app":"Mail"}')
  assert.deepEqual(JSON.parse(stored(empty.json.id)), { app: 'Mail' })
  const none = await post('{"effect":"ask","category":"shell"}')
  assert.deepEqual(JSON.parse(stored(none.json.id)), {})
  const before = app.policy.rules().length
  for (const bad of ['{"domain":5}', '{"domain":{"a":1}}', '{"maxAmountCents":"5000"}', '{"maxAmountCents":-1}', '{"budget":{"amountCents":100,"period":"year"}}', '{"budget":"mucho"}', '{"currency":"dólares"}', '{"app":["Mail"]}', '["domain"]', '"domain"']) {
    assert.equal((await rule(bad)).status, 400, bad)
  }
  assert.equal(app.policy.rules().length, before)
  cleanup()
})

test('ruleConditions: the schema itself, and a payment trust keeps its own checks', () => {
  assert.deepEqual(ruleConditions(undefined), {})
  assert.deepEqual(ruleConditions(null), {})
  assert.deepEqual(ruleConditions(JSON.parse('{"__proto__":{"a":1},"merchant":" Tienda "}')), { merchant: 'Tienda' })
  assert.deepEqual(Object.keys(ruleConditions({ paymentTrust: { version: 1, source: 'settings', instruction: 'x', hidden: true }, maxPayments: { count: 2, period: 'week', more: 1 } })).sort(), ['maxPayments', 'paymentTrust'])
  assert.deepEqual(ruleConditions({ paymentTrust: { version: 1, source: 'settings', instruction: 'x', hidden: true } }).paymentTrust, { version: 1, source: 'settings', instruction: 'x' })
  assert.throws(() => ruleConditions('domain=x'), /no son válidas/)
  assert.throws(() => ruleConditions({ domain: 'x'.repeat(300) }), /no son válidas/)
  const dir = mkdtempSync(join(tmpdir(), 'faro-reglas-'))
  const db = new Db(dir)
  try {
    const policy = new Policy(db)
    // What makes a trust valid is still decided where it was (addRule), on the cleaned conditions.
    assert.throws(() => policy.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', conditions: { domain: 'shop.example', paymentTrust: { version: 2, source: 'settings', instruction: 'x' } } as any, effect: 'allow', note: '' }), /confianza de pago/)
    assert.throws(() => policy.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', conditions: { domain: 'shop.example', maxPayments: { count: 2, period: 'week' } }, effect: 'allow', note: '' }), /confianza de pago/)
    const ok = policy.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', conditions: { domain: 'Shop.Example', paymentTrust: { version: 1, source: 'settings', instruction: 'x' }, maxPayments: { count: 2, period: 'week' }, junk: 1 } as any, effect: 'allow', note: '' })
    assert.deepEqual(ok.conditions, { domain: 'shop.example', paymentTrust: { version: 1, source: 'settings', instruction: 'x' }, maxPayments: { count: 2, period: 'week' } })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a proxy key too short to be used is said once at startup, never silently ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-proxy-'))
  const db = new Db(dir)
  const warned: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void warned.push(args.join(' '))
  try {
    new Auth(db, { ...tokens, proxy: 'corta' })
    assert.equal(warned.length, 1)
    assert.match(warned[0]!, /FARO_PROXY_KEY/)
    assert.match(warned[0]!, /32/)
    assert.doesNotMatch(warned[0]!, /corta/, 'the key itself is not written to the log')
    new Auth(db, tokens)
    new Auth(db, { admin: ADMIN, strong: STRONG, bridge: 'b'.repeat(32) })
    new Auth(db, { ...tokens, proxy: '' })
    assert.equal(warned.length, 1, 'a good key, or none, says nothing')
  } finally {
    console.warn = original
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OpenRouter «Conectar» reaches its own route (the browser sign-in), not the generic «:id/connect» that wants a key', async () => {
  const { call, phone, cleanup } = await setup()
  try {
    const own = await call('POST', '/api/providers/openrouter/connect', { token: ADMIN, body: {} })
    assert.equal(own.status, 200, JSON.stringify(own.json))
    assert.match(own.json.url, /^https:\/\/openrouter\.ai\/auth\?callback_url=/, 'it answers with the sign-in address, not «Introduce la clave…»')
    // The sign-in is the Mac's: a phone is refused for that, whatever the generic route would have said.
    const p = await phone()
    assert.equal((await p.as('POST', '/api/providers/openrouter/connect', {})).status, 403)
    // Any other provider still goes through «:id/connect» (a key it does not have here).
    const other = await call('POST', '/api/providers/groq/connect', { token: ADMIN, body: {} })
    assert.equal(other.json?.url, undefined)
  } finally {
    cleanup()
  }
})

test('switching a capability, a plugin or a connection back ON is only the Mac\'s; a paired phone may only switch them off', async () => {
  const { app, call, phone, cleanup } = await setup()
  const p = await phone()
  // Off from the phone: hers from anywhere.
  assert.equal((await p.as('PATCH', '/api/capabilities', { group: 'shell', enabled: false })).status, 200)
  assert.ok(app.db.setting<string[]>('capabilities.disabled', []).includes('shell'))
  // Back on from the phone: refused, and nothing changes.
  const back = await p.as('PATCH', '/api/capabilities', { group: 'shell', enabled: true })
  assert.equal(back.status, 403)
  assert.ok(app.db.setting<string[]>('capabilities.disabled', []).includes('shell'))
  assert.equal((await p.as('PATCH', '/api/plugins/anything', { enabled: true })).status, 403)
  assert.equal((await p.as('PATCH', '/api/mcp/anything', { enabled: true })).status, 403)
  // From the Mac app it goes through.
  assert.equal((await call('PATCH', '/api/capabilities', { token: ADMIN, body: { group: 'shell', enabled: true } })).status, 200)
  assert.ok(!app.db.setting<string[]>('capabilities.disabled', []).includes('shell'))
  cleanup()
})

test('removing a phone is owed to the copies of faro.db: a restore does not trust it again (A099)', async () => {
  const { app, call, phone, cleanup } = await setup()
  const p = await phone()
  assert.equal(app.backups.owes(), false)
  assert.equal((await call('DELETE', `/api/devices/${p.id}`, { token: ADMIN })).status, 200)
  assert.equal(app.backups.owes(), true)
  cleanup()
})

test('letting an agent go is owed to the copies of faro.db: a restore does not bring it back (A099)', async () => {
  const { app, call, cleanup } = await setup()
  app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm' } as any)
  const worker = app.agents.create({ template: 'research', provider: 'deepseek', model: 'm' } as any)
  assert.equal(app.backups.owes(), false)
  assert.equal((await call('DELETE', `/api/agents/${worker.id}`, { token: ADMIN })).status, 200)
  assert.equal(app.backups.owes(), true)
  cleanup()
})
