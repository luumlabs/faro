import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The boundary that every widening route relies on, pinned from the other side (B069, B084, B123): «Siempre» and a new
 * allow rule in each strong category need Face ID / Touch ID; a wrong signature, a raw 64-byte one over another
 * message, random bytes or an unreadable stored key never prove anything; and a request that asks for its proof twice
 * spends its one-use nonce once (and a replay of it is refused).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { STRONG_RULE_CATEGORIES, verifyDeviceSignature } = await import('../src/gate/approvals.ts')
const { proverFor } = await import('../src/api/proof.ts')
const proof = await import('../../shared/proof.ts')

const ADMIN = 'a'.repeat(32)
const STRONG = 's'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: STRONG, bridge: 'b'.repeat(32), proxy: KEY }
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })
const open: (() => void)[] = []
after(() => open.forEach((close) => close()))
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-firma-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const phone = async () => {
    const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
    const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios', publicKey, secureEnclave: true } })
    assert.equal(done.status, 200)
    const token = done.json.token as string
    const as = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => call(method, path, { token, headers: { ...viaTsnet(), ...headers }, body })
    const nonce = async () => String((await as('POST', '/api/rules/nonce', {})).json.nonce)
    return { keys, publicKey, as, nonce }
  }
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(cleanup)
  const main = app.agents.create({ template: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  return { app, call, phone, main, cleanup }
}

const STRONG_CATEGORIES = ['*', 'browser', 'browser_submit', 'credentials', 'mac_sensitive', 'mcp', 'messages', 'payments', 'plugins', 'shell']

test('B069: the strong categories are exactly these ten', () => {
  assert.deepEqual([...STRONG_RULE_CATEGORIES].sort(), STRONG_CATEGORIES)
})

test('B069: «Siempre» and a new allow rule in every strong category need the Mac\'s Touch ID or the phone\'s Face ID', async () => {
  const { app, call, main, cleanup } = await setup()
  const rules = () => app.policy.rules().length
  for (const category of STRONG_CATEGORIES) {
    const before = rules()
    // A new allow rule: the admin token without the strong one, and a paired phone without a proof, are refused.
    const made = await call('POST', '/api/rules', { token: ADMIN, body: { effect: 'allow', category, tool: '*', conditions: category === 'payments' ? { domain: 'shop.example', maxAmountCents: 100 } : {} } })
    assert.equal(made.status, 403, `rule ${category}`)
    assert.equal(rules(), before, `rule ${category}`)
    if (category === '*') continue
    // «Siempre» on an approval of that category.
    const approval = app.approvals.ask({ agentId: main.id, conversationId: null, tainted: false, timeoutMs: 60_000, action: { tool: 'x', category, tier: 2, title: 'Algo', details: {} } } as any).approval
    const decided = await call('POST', `/api/approvals/${approval.id}/decide`, { token: ADMIN, body: { decision: 'always' } })
    assert.equal(decided.status, 403, `always ${category}`)
    assert.equal(app.approvals.get(approval.id).status, 'pending', `always ${category}`)
    assert.equal(rules(), before, `always ${category}`)
    // With the Mac's strong token it is hers to make.
    const strong = await call('POST', `/api/approvals/${approval.id}/decide`, { token: ADMIN, headers: { 'x-faro-strong': STRONG }, body: { decision: 'always' } })
    assert.notEqual(strong.status, 403, `always strong ${category}`)
  }
  cleanup()
})

function pair() {
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { keys, publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }
}

test('B084: a raw 64-byte signature must be Face ID over this message, and a key that cannot be read proves nothing', () => {
  const { keys, publicKey } = pair()
  const message = 'faro-rule:v2:n:{}'
  const raw = (m: string) => sign('sha256', Buffer.from(m), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' })
  const der = (m: string) => sign('sha256', Buffer.from(m), keys.privateKey)
  assert.equal(verifyDeviceSignature(publicKey, message, raw(message).toString('base64')), true, 'raw, this message')
  assert.equal(verifyDeviceSignature(publicKey, message, der(message).toString('base64')), true, 'DER, this message')
  assert.equal(verifyDeviceSignature(publicKey, message, raw('another message').toString('base64')), false, 'raw, another message')
  assert.equal(verifyDeviceSignature(publicKey, message, der('another message').toString('base64')), false, 'DER, another message')
  assert.equal(verifyDeviceSignature(publicKey, message, randomBytes(64).toString('base64')), false, '64 random bytes')
  assert.equal(verifyDeviceSignature(publicKey, message, Buffer.alloc(64).toString('base64')), false, '64 zero bytes')
  assert.equal(verifyDeviceSignature(publicKey, message, ''), false, 'empty')
  const stranger = sign('sha256', Buffer.from(message), { key: pair().keys.privateKey, dsaEncoding: 'ieee-p1363' })
  assert.equal(verifyDeviceSignature(publicKey, message, stranger.toString('base64')), false, 'another key')
  for (const garbage of ['', 'not a key', 'AAAA', randomBytes(91).toString('base64')]) {
    assert.equal(verifyDeviceSignature(garbage, message, raw(message).toString('base64')), false, `stored key ${JSON.stringify(garbage)}`)
    assert.equal(verifyDeviceSignature(garbage, message, randomBytes(64).toString('base64')), false, `stored key ${JSON.stringify(garbage)} and random bytes`)
  }
})

test('B084: from the phone, a raw signature over another body is refused by the proof, and the same one over this body passes', async () => {
  const { phone, cleanup } = await setup()
  const p = await phone()
  const path = '/api/rules'
  const body = { effect: 'allow', category: 'payments', tool: '*', conditions: { domain: 'shop.example', maxAmountCents: 100 } }
  const sendRaw = async (signedBody: unknown) => {
    const nonce = await p.nonce()
    const signature = sign('sha256', Buffer.from(proof.proofMessage('POST', path, nonce, signedBody)), { key: p.keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64')
    const sent = proof.proofRequest('POST', body, { nonce, signature })
    return p.as('POST', path, sent.body, sent.headers)
  }
  assert.equal((await sendRaw({ ...body, category: 'shell' })).status, 403)
  const ok = await sendRaw(body)
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  cleanup()
})

test('B123: a request that asks for its proof twice spends the nonce once; a replay of it is refused', async () => {
  const { app, phone, cleanup } = await setup()
  const p = await phone()
  const request = async () => {
    const nonce = await p.nonce()
    const body = { text: 'hola' }
    const signature = sign('sha256', Buffer.from(proof.proofMessage('POST', '/api/x', nonce, body)), p.keys.privateKey).toString('base64')
    const sent = proof.proofRequest('POST', body, { nonce, signature })
    return { method: 'POST', path: '/api/x', body: sent.body, headers: sent.headers }
  }
  const who = { kind: 'device' as const, deviceId: 'dev_1', name: 'iPhone', publicKey: p.publicKey }
  const req = await request()
  const prove = proverFor(app.db, who, req)
  prove()
  assert.doesNotThrow(prove, 'the second ask of the same request is the same proof')
  assert.throws(() => proverFor(app.db, who, req)(), (e: any) => e.status === 403 && /Face ID/.test(e.message), 'the replayed nonce is spent')
  cleanup()
})

test('B123: a phone message with a provider key and a password beside it is accepted once with one proof', async () => {
  const { app, phone, main, cleanup } = await setup()
  const p = await phone()
  const chat = app.conversations.create(main.id)
  const path = `/api/conversations/${chat.id}/messages`
  const text = 'la llave de groq es gsk_FAKEfakeFAKEfake0123456789abcdefABCDEFz37Q\nsitio: console.groq.com\nusuario: lupe@ejemplo.com\ncontraseña: Fake.0000!'
  const body = { text }
  const nonce = await p.nonce()
  const signature = sign('sha256', Buffer.from(proof.proofMessage('POST', path, nonce, body)), p.keys.privateKey).toString('base64')
  const sent = proof.proofRequest('POST', body, { nonce, signature })
  const r = await p.as('POST', path, sent.body, sent.headers)
  assert.notEqual(r.status, 403, JSON.stringify(r.json))
  assert.ok(r.status < 500, JSON.stringify(r.json))
  cleanup()
})
