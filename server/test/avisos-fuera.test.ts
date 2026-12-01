import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createServer as createH2Server, type Http2Server, type ServerHttp2Stream } from 'node:http2'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Notices outside the app (services/push.ts): one source of truth for every device.
 *  - only what attention.ts let ring reaches a lock screen; at the Mac, the iPhone stays quiet;
 *  - each device gets a notice once, whichever path claims it first (the app behind, the background refresh, a push);
 *  - what was read, seen, answered or decided elsewhere leaves the other lock screens;
 *  - the background refresh's narrow token works only for that phone, from the network it paired through;
 *  - APNs: Faro talks to Apple directly with the .p8 key; Apple only sees «Faro · Nuevo aviso» and ciphertext.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { pushService, seal, unseal, parseP8, approvalLockText, stopPushService } = await import('../src/services/push.ts')
const { createAsk, getAsk, repairCredentialAsks } = await import('../src/services/attention.ts')
const { verifiedAskDecision } = await import('../src/services/ask-decisions.ts')
const { reminderStandIn } = await import('../src/services/notices.ts')
const { proposeVaultEdit } = await import('../src/services/vault-edit-proposals.ts')

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY }
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })

const open: (() => void)[] = []
after(() => open.forEach((close) => close()))

const listen = (server: Server | Http2Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

/** A fake APNs (HTTP/2 without TLS): records each request, answers with what `reply` says. */
async function fakeApns() {
  const seen: { headers: Record<string, any>; body: any }[] = []
  let reply: (n: number) => { status: number; reason?: string } = () => ({ status: 200 })
  /** The answer waits for this (a slow Apple), when set. */
  let held: Promise<void> | undefined
  const server = createH2Server()
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    let text = ''
    stream.setEncoding('utf8')
    stream.on('data', (c: string) => (text += c))
    stream.on('end', async () => {
      seen.push({ headers: { ...headers }, body: JSON.parse(text) })
      const r = reply(seen.length)
      await held
      if (stream.destroyed || stream.closed) return
      stream.respond({ ':status': r.status, 'apns-id': `id-${seen.length}` })
      stream.end(r.reason ? JSON.stringify({ reason: r.reason }) : '')
    })
  })
  const port = await listen(server)
  open.push(() => server.close())
  return { origin: `http://127.0.0.1:${port}`, seen, answer: (f: typeof reply) => (reply = f), hold: (p: Promise<void> | undefined) => (held = p) }
}

async function setup(opts: { apnsOrigin?: string | ((env: 'development' | 'production') => string); clock?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-push-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
  const auth = new Auth(app.db, tokens)
  // The service with test hooks, before createApi asks for it.
  const push = pushService(app, { apnsOrigin: typeof opts.apnsOrigin === 'function' ? opts.apnsOrigin : opts.apnsOrigin ? () => opts.apnsOrigin as string : undefined, clearDelayMs: 50, ...(opts.clock ? { clock: opts.clock } : {}) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  /** A phone paired through the tailnet: its device token and id. */
  const phone = async () => {
    const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
    const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' } })
    assert.equal(done.status, 200)
    // «Nuevo dispositivo» is the Mac's to show; read, so it stays out of what follows.
    app.notifications.markRead('all')
    const token = done.json.token as string
    return { token, id: done.json.device.id as string, as: (method: string, path: string, body?: unknown) => call(method, path, { token, headers: viaTsnet(), body }) }
  }
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    push.stop()
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(cleanup)
  return { app, auth, push, agent, call, phone, cleanup }
}

const notice = (app: any, agentId: string, extra: Record<string, unknown> = {}) => app.notifications.send({ agentId, conversationId: null, title: 'Tu vuelo sale a las 17:30', body: 'Puerta B12. Tu código es 482913.', urgency: 'normal', ...extra })

test('sealed for the iPhone: AES-256-GCM that CryptoKit opens; a changed byte or another key fails', () => {
  const key = Buffer.alloc(32, 7)
  const sealed = seal(key, { v: 1, item: { title: 'Hola' } })
  assert.deepEqual(unseal(key, sealed), { v: 1, item: { title: 'Hola' } })
  const raw = Buffer.from(sealed, 'base64')
  assert.equal(raw.length, 12 + JSON.stringify({ v: 1, item: { title: 'Hola' } }).length + 16, 'nonce ‖ ciphertext ‖ tag')
  raw[14] = raw[14]! ^ 1
  assert.throws(() => unseal(key, raw.toString('base64')))
  assert.throws(() => unseal(Buffer.alloc(32, 8), sealed))
})

test('background refresh: a notice once, lock-screen text only; then cleared once read elsewhere', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  assert.equal(reg.status, 200)
  assert.equal(typeof reg.json.fetchToken, 'string')
  assert.equal(Buffer.from(reg.json.key, 'base64').length, 32)
  const fetch = (body: unknown = {}, headers = viaTsnet(), token = reg.json.fetchToken) => call('POST', '/api/push/fetch', { token, headers, body })

  const n = notice(app, agent.id)
  app.notifications.send({ agentId: agent.id, title: 'Para el resumen', body: 'b', urgency: 'low' })
  const first = await fetch()
  assert.equal(first.status, 200)
  assert.deepEqual(first.json.notices.map((x: any) => x.id), [n.id], 'what did not ring (resumen) never reaches the lock screen')
  const item = first.json.notices[0]
  assert.equal(item.body.includes('482913'), false, 'no codes on the lock screen')
  assert.deepEqual(item.tap, { noticeId: n.id, target: { kind: 'conversation', agentId: agent.id, conversationId: null } })
  assert.deepEqual((await fetch()).json.notices, [], 'never twice')
  // The app behind (its few seconds) cannot post it again either, and when it opens it knows the lock screen had it.
  assert.deepEqual((await p.as('POST', '/api/push/claim', { ids: [n.id] })).json.ids, [])
  assert.deepEqual((await p.as('GET', '/api/push/delivered')).json.ids, [n.id])

  // Read on the Mac: the next refresh removes it from this lock screen.
  app.notifications.markRead([n.id])
  assert.deepEqual((await fetch()).json.clear, [n.id])
  cleanup()
})

test('native push keeps the private policy and rejects text attached to current or stale buttons', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  try {
    const p = await phone()
    const reg = await p.as('POST', '/api/push/register', {})
    const chat = app.conversations.create(agent.id)
    const ask = createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, question: '¿Puedes revisar la pantalla?', options: [{ label: 'Listo', then: 'Continúa' }, { label: 'Esperar', then: 'Espera' }], origin: 'chat', tainted: false, foreground: true }).ask
    app.db.run('UPDATE asks SET question = ? WHERE id = ?', '¿Me pasas la clave para desbloquear la Mac?', ask.id)
    repairCredentialAsks(app)
    const current = getAsk(app.db, ask.id)
    const n = notice(app, agent.id, { kind: 'ask', title: current.question, body: current.why, conversationId: chat.id, ask: { id: current.id, replyPolicy: current.replyPolicy, options: current.options } })
    const transport = (path: string, body: unknown) => call('POST', path, { token: reg.json.fetchToken, headers: viaTsnet(), body })
    const fetched = await transport('/api/push/fetch', {})
    const item = fetched.json.notices.find((x: any) => x.id === n.id)
    assert.equal(item.ask.replyPolicy, 'choice_only')
    assert.equal(item.tap.replyPolicy, 'choice_only')
    const tables = () => JSON.stringify(['asks', 'messages', 'run_queue', 'activity'].map(table => app.db.all(`SELECT * FROM ${table}`)))
    const before = tables()
    for (const extra of [{ text: 'fictional long secret phrase' }, { option: 'private-v1-ready', text: 'fictional secret' }, { later: true, text: 'fictional secret' }, { option: 'o1' }, { option: 'o2' }]) {
      const reply = await transport('/api/push/answer', { askId: ask.id, ...extra })
      assert.ok(reply.status >= 400)
      assert.equal(tables(), before)
    }
    let resumed = 0
    app.runtime.resume = (() => { resumed++; return true }) as any
    assert.equal((await transport('/api/push/answer', { askId: ask.id, option: 'private-v1-wait' })).status, 200)
    assert.equal(resumed, 1)
  } finally { cleanup() }
})

test('the app behind claims first: the background refresh skips it; the Mac claims for itself', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const n = notice(app, agent.id)
  assert.deepEqual((await p.as('POST', '/api/push/claim', { ids: [n.id, 'ntf_nope'] })).json.ids, [n.id])
  assert.deepEqual((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json.notices, [])
  // The Mac's own record (its Notification Center), independent of the phone's.
  assert.deepEqual((await call('POST', '/api/push/claim', { token: ADMIN, body: { ids: [n.id] } })).json.ids, [n.id])
  assert.deepEqual((await call('POST', '/api/push/claim', { token: ADMIN, body: { ids: [n.id] } })).json.ids, [], 'the Mac does not show it twice either (after a restart)')
  cleanup()
})

test('at the Mac the iPhone stays quiet; the test notice still goes everywhere; an iPhone in front gets its banner only', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const fetch = () => call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })
  assert.equal((await p.as('PUT', '/api/push/mac', { active: true })).status, 403, 'only the Mac says whether she is at the Mac')
  await call('PUT', '/api/push/mac', { token: ADMIN, body: { active: true } })
  const atMac = notice(app, agent.id)
  const test = app.notifications.send({ agentId: null, kind: 'test', urgency: 'normal', title: 'Aviso de prueba', body: 'b' })
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [test.id])
  assert.deepEqual((await p.as('POST', '/api/push/claim', { ids: [atMac.id] })).json.ids, [], 'went to the Mac')
  // Faro's Mac notices are off: then she is not «reachable at the Mac».
  app.db.setSetting('notifications.devices', { mac: { permission: 'denied' } })
  const offMac = notice(app, agent.id, { title: 'Otro' })
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [offMac.id])
  // Away from the Mac, phone in front: its own banner; nothing is claimed for the lock screen meanwhile.
  await call('PUT', '/api/push/mac', { token: ADMIN, body: { active: false } })
  await p.as('PUT', '/api/push/state', { active: true })
  const front = notice(app, agent.id, { title: 'Tercero' })
  assert.deepEqual((await p.as('POST', '/api/push/claim', { ids: [front.id] })).json.ids, [front.id], 'still claimable when it goes behind')
  cleanup()
})

test('approvals: what and how much on the lock screen, never the request text; gone once decided', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const { approval } = app.approvals.ask({ agentId: agent.id, conversationId: null, tainted: false, timeoutMs: 60_000, action: { tool: 'pay', category: 'payments', tier: 3, title: 'Pagar 40 € con el código 123456', details: {}, merchant: 'tienda.es', amountCents: 4000, currency: 'EUR' } } as any)
  const got = (await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json.notices
  assert.equal(got.length, 1)
  assert.equal(got[0].id, `apr:${approval.id}`)
  assert.equal(got[0].title, `${agent.name} necesita tu permiso`)
  assert.match(got[0].body, /^Pagar 40,00\s€ en tienda\.es · con Face ID$/)
  assert.equal(JSON.stringify(got).includes('123456'), false)
  assert.deepEqual(approvalLockText({ category: 'shell', tier: 2, action: { tool: 'x', category: 'shell', tier: 2, title: 'rm -rf', details: {} } } as any, 'Faro'), { title: 'Faro necesita tu permiso', body: 'Ejecutar un comando en tu Mac' })
  app.approvals.decide(approval.id, 'deny', 'desktop' as any)
  assert.deepEqual((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json.clear, [`apr:${approval.id}`])
  cleanup()
})

test('the narrow token: only that phone, only through the tailnet it paired on, never after it is removed', async () => {
  const { call, phone, auth, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  assert.equal((await call('POST', '/api/push/fetch', { token: 'nope', headers: viaTsnet(), body: {} })).status, 401)
  assert.equal((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, body: {} })).status, 401, 'not from a local process')
  assert.equal((await call('GET', '/api/state', { token: reg.json.fetchToken, headers: viaTsnet() })).status, 401, 'it opens nothing else')
  assert.equal((await call('POST', '/api/push/register', { token: ADMIN, body: {} })).status, 403, 'only a phone registers')
  // Registering again replaces it.
  const again = await p.as('POST', '/api/push/register', {})
  assert.equal((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).status, 401)
  assert.equal((await call('POST', '/api/push/fetch', { token: again.json.fetchToken, headers: viaTsnet(), body: {} })).status, 200)
  auth.revoke(p.id)
  assert.equal((await call('POST', '/api/push/fetch', { token: again.json.fetchToken, headers: viaTsnet(), body: {} })).status, 401)
  cleanup()
})

test('push answers record the authenticated phone; the body cannot choose its actor', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  try {
    app.runtime.resume = () => true
    const p = await phone(), reg = await p.as('POST', '/api/push/register', {})
    const chat = app.conversations.create(agent.id)
    const ask = createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, question: '¿El gasto fue un curso de dibujo?', options: [{ label: 'Sí', then: 'Usa la aclaración.' }, { label: 'No lo sé', then: 'Déjalo pendiente.' }], origin: 'chat', tainted: false, foreground: true }).ask
    const answer = await call('POST', '/api/push/answer', { token: reg.json.fetchToken, headers: viaTsnet(), body: { askId: ask.id, option: 'o1', actor: 'desktop', who: { kind: 'desktop' }, deviceId: 'another-phone' } })
    assert.equal(answer.status, 200)
    assert.equal(verifiedAskDecision(app.db, ask.id)?.actor, `device:${p.id}`)
    assert.equal(verifiedAskDecision(app.db, ask.id)?.answer.option, 'o1')
  } finally { cleanup() }
})

test('a lock-screen action cannot confirm a vault proposal without its full card review', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  try {
    app.runtime.resume = () => true
    const p = await phone(), reg = await p.as('POST', '/api/push/register', {})
    const chat = app.conversations.create(agent.id)
    const human = app.conversations.add(chat.id, { role: 'user', source: 'iphone', content: 'Comprueba mi factura con la cuenta guardada.' })
    const item = await app.vault.addLogin({ domain: 'old.example', username: 'fixture@example.test', password: 'FAKE-PRIVATE-42', agents: [agent.id] })
    const made = proposeVaultEdit({ app, agent, conversationId: chat.id, runId: 'fixture', humanMessageId: human.id, depth: 0, tainted: false, signal: new AbortController().signal }, [{ id: item.id, sitios: ['utility.example'] }])
    const ask = getAsk(app.db, JSON.parse(made.content).askId)
    for (const body of [{ option: 'vault-apply' }, { option: 'vault-apply', vaultEditToken: ask.vaultEdit!.token }, { later: true }]) {
      const response = await call('POST', '/api/push/answer', { token: reg.json.fetchToken, headers: viaTsnet(), body: { askId: ask.id, ...body } })
      assert.equal(response.status, 422)
      assert.equal(getAsk(app.db, ask.id).status, 'open')
      assert.deepEqual(app.vault.get(item.id).domains, ['old.example'])
      assert.equal(verifiedAskDecision(app.db, ask.id), null)
    }
  } finally { cleanup() }
})

test('«Más tarde» from a lock-screen button, with the narrow token', async () => {
  const { app, agent, call, phone, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const { createAsk } = await import('../src/services/attention.ts')
  const conv = app.conversations.current(agent.id)
  const { ask } = createAsk(app, { agentId: agent.id, originConversationId: conv.id, conversationId: conv.id, question: '¿Cancelo la suscripción a la revista?', options: [{ etiqueta: 'Sí', entonces: 'cancélala' }, { etiqueta: 'No', entonces: 'déjala' }], nivel: 'ahora', porQueAhora: 'dinero', tainted: false, origin: 'chat', foreground: false })
  const r = await call('POST', '/api/push/answer', { token: reg.json.fetchToken, headers: viaTsnet(), body: { askId: ask.id, later: true } })
  assert.equal(r.status, 200)
  assert.equal(app.db.get('SELECT later_at FROM asks WHERE id = ?', ask.id)?.later_at !== null, true)
  assert.equal((await call('POST', '/api/push/answer', { token: 'nope', headers: viaTsnet(), body: { askId: ask.id, later: true } })).status, 401)
  cleanup()
})

test('APNs: «Borrar todo» sends the silent clear for what was pushed, though it empties the delivery records', async () => {
  const apns = await fakeApns()
  const { app, agent, call, phone, cleanup } = await setup({ apnsOrigin: apns.origin })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', { apnsToken: '12'.repeat(32), environment: 'development', topic: 'com.faro.mobile.lupe' })
  const key = Buffer.from(reg.json.key, 'base64')
  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  const { eraseAll } = await import('../src/gate/privacy.ts')
  await eraseAll(app, {})
  await waitFor(() => apns.seen.length === 2)
  assert.equal(apns.seen[1]!.headers['apns-push-type'], 'background')
  assert.deepEqual(unseal<any>(key, apns.seen[1]!.body.f).clear, [n.id])
  cleanup()
})

test('APNs: a token that Apple says is for the other environment is tried there once, and the environment that took it is kept', async () => {
  const production = await fakeApns(), sandbox = await fakeApns()
  // The token is a production one; the phone said «development» (an App Store build with the default Info.plist value).
  sandbox.answer(() => ({ status: 400, reason: 'BadDeviceToken' }))
  const { app, agent, call, phone, push, cleanup } = await setup({ apnsOrigin: (env) => (env === 'production' ? production.origin : sandbox.origin) })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  await p.as('POST', '/api/push/register', { apnsToken: 'ef'.repeat(32), environment: 'development', topic: 'com.faro.mobile.lupe' })
  notice(app, agent.id)
  await waitFor(() => production.seen.length === 1)
  assert.equal(sandbox.seen.length, 1, 'the sandbox was asked first and refused')
  await waitFor(() => push.status({ kind: 'desktop', strong: false }).devices[0]!.push.env === 'production')
  const device = push.status({ kind: 'desktop', strong: false }).devices[0]!.push
  assert.equal(device.registered, true, 'the token is not forgotten')
  assert.equal(device.error, null)
  // The next one goes straight to production.
  notice(app, agent.id, { title: 'Segundo' })
  await waitFor(() => production.seen.length === 2)
  assert.equal(sandbox.seen.length, 1)
  cleanup()
})

test('a refresh whose answer never reached the phone gives its notices back; one that arrived keeps them', async () => {
  const { app, agent, call, phone, push, cleanup } = await setup()
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const n = notice(app, agent.id)
  const asked = () => push.sync(p.id, { background: true })
  const fake = (over: { writableFinished?: boolean; destroyed?: boolean } = {}) => Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false, ...over }) as any

  // The connection ends before the answer was written (the phone gave up after its 8 s, or iOS took its time back).
  const first = asked()
  assert.deepEqual(first.notices.map((x) => x.id), [n.id])
  const lost = fake()
  push.releaseIfLost(p.id, first.notices, lost)
  lost.emit('close')
  // Offered again.
  const second = asked()
  assert.deepEqual(second.notices.map((x) => x.id), [n.id])
  // Already gone when the handler ran: the same.
  push.releaseIfLost(p.id, second.notices, fake({ destroyed: true }))
  const third = asked()
  assert.deepEqual(third.notices.map((x) => x.id), [n.id])
  // The answer was written in full: the phone has it, and it is never offered twice.
  const done = fake({ writableFinished: true })
  push.releaseIfLost(p.id, third.notices, done)
  done.emit('close')
  assert.deepEqual(asked().notices, [])
  cleanup()
})

test('APNs: straight to Apple with the .p8; Apple sees only ciphertext; a dead token is forgotten; read → a silent clear', async () => {
  const apns = await fakeApns()
  const { app, agent, call, phone, push, cleanup } = await setup({ apnsOrigin: apns.origin })
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  assert.throws(() => parseP8('hola'))
  assert.equal((await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: 'no' } })).status, 400)
  const conf = await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'abcde12345', keyId: 'KEY1234567', p8 } })
  assert.equal(conf.status, 200)
  assert.deepEqual([conf.json.enabled, conf.json.teamId], [true, 'ABCDE12345'])
  assert.equal(JSON.stringify((await call('GET', '/api/push/status', { token: ADMIN })).json).includes('PRIVATE KEY'), false, 'the key never comes back')

  const p = await phone()
  const apnsToken = 'ab'.repeat(32)
  const reg = await p.as('POST', '/api/push/register', { apnsToken, environment: 'development', topic: 'com.faro.mobile.lupe' })
  assert.equal(reg.json.push, true)
  const key = Buffer.from(reg.json.key, 'base64')

  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  const sent = apns.seen[0]!
  assert.equal(sent.headers[':path'], `/3/device/${apnsToken}`)
  assert.equal(sent.headers['apns-topic'], 'com.faro.mobile.lupe')
  assert.equal(sent.headers['apns-push-type'], 'alert')
  assert.equal(sent.headers['apns-priority'], '10')
  // The provider token: ES256 by this team's key.
  const [h, c, s] = String(sent.headers.authorization).replace(/^bearer /, '').split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'ES256', kid: 'KEY1234567' })
  assert.equal(JSON.parse(Buffer.from(c!, 'base64url').toString()).iss, 'ABCDE12345')
  assert.equal(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url')), true)
  // What Apple carries: a generic line and ciphertext.
  assert.deepEqual(sent.body.aps.alert, { title: 'Faro', body: 'Nuevo aviso' })
  assert.equal(sent.body.aps['mutable-content'], 1)
  assert.equal(JSON.stringify(sent.body).includes('vuelo'), false)
  const opened = unseal<any>(key, sent.body.f)
  assert.equal(opened.item.id, n.id)
  assert.equal(opened.item.title, 'Tu vuelo sale a las 17:30')
  // Pushed: the background refresh does not post it again.
  assert.deepEqual((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json.notices, [])

  // Read on the Mac: one silent push takes it off the lock screen.
  app.notifications.markRead([n.id])
  await waitFor(() => apns.seen.length === 2)
  assert.equal(apns.seen[1]!.headers['apns-push-type'], 'background')
  assert.deepEqual(apns.seen[1]!.body.aps, { 'content-available': 1 })
  assert.deepEqual(unseal<any>(key, apns.seen[1]!.body.f).clear, [n.id])

  // Apple says the provider token expired: a fresh one, once, and it goes through.
  apns.answer((k) => (k === 3 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200 }))
  notice(app, agent.id, { title: 'Segundo' })
  await waitFor(() => apns.seen.length === 4)
  assert.equal(push.status({ kind: 'desktop', strong: false }).devices[0]!.push.error, null)

  // The app was deleted: Apple says 410, the token is forgotten, and the notice is left for the background refresh.
  apns.answer(() => ({ status: 410, reason: 'Unregistered' }))
  const third = notice(app, agent.id, { title: 'Tercero' })
  await waitFor(() => apns.seen.length === 5)
  await waitFor(() => push.status({ kind: 'desktop', strong: false }).devices[0]!.push.registered === false)
  assert.deepEqual((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json.notices.map((x: any) => x.id), [third.id])
  cleanup()
})

/**
 * Her day, whatever hour it is where this runs: her quiet hours start 5 hours from now, past the hours these tests move
 * their clock through (after 21:00 a reminder they made fell in the default 23:00–07:30 and rang silently).
 */
function awake(app: { db: { setSetting(key: string, value: unknown): void } }) {
  const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const fromNow = (hours: number) => hhmm(new Date(Date.now() + hours * 3_600_000))
  app.db.setSetting('rhythm.quiet', { start: fromNow(5), end: fromNow(7) })
}

test('a reminder rings once on the iPhone: its real notice takes the place of the stand-in the phone scheduled', async () => {
  let now = Date.now()
  const { app, agent, call, phone, cleanup } = await setup({ clock: () => now })
  awake(app)
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  const fetch = () => call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })
  const at = (h: number) => new Date(now + h * 3_600_000)
  const bank = app.tasks.create({ agentId: agent.id, title: 'Llamar al banco', reminder: true, instructions: 'Recuérdale llamar al banco', schedule: { type: 'once', at: at(1).toISOString() } })
  const pill = app.tasks.create({ agentId: agent.id, title: 'La pastilla', reminder: true, instructions: 'Recuérdale tomar la pastilla', schedule: { type: 'once', at: at(2).toISOString() } })
  const handed = (await fetch()).json.upcoming.filter((u: any) => u.kind === 'reminder').map((u: any) => u.key)
  const [bankKey, pillKey] = [reminderStandIn(app, bank.id)!, reminderStandIn(app, pill.id)!]
  assert.deepEqual(handed, [bankKey, pillKey], 'the run of each knows the stand-in the phone has')
  const real = (title: string, standIn: string) => app.notifications.send({ agentId: agent.id, conversationId: null, title, body: 'Lo pediste para ahora.', urgency: 'normal', standIn })

  // The run's notice comes before the stand-in's minute: it rings, and the stand-in leaves the schedule.
  now = Date.parse(bank.nextRunAt!) + 20_000
  const early = real('Llama al banco', bankKey)
  const a = (await fetch()).json
  assert.deepEqual(a.notices.map((x: any) => [x.id, x.level]), [[early.id, 'active']])
  assert.ok(a.clear.includes(`sched:${bankKey}`))

  // The run's notice reaches the phone after its stand-in rang: it takes its place on the lock screen, silently.
  now = Date.parse(pill.nextRunAt!) + 5 * 60_000
  const late = real('Tómate la pastilla', pillKey)
  const b = (await fetch()).json
  assert.deepEqual(b.notices.map((x: any) => [x.id, x.level]), [[late.id, 'passive']])
  assert.ok(b.clear.includes(`sched:${pillKey}`))

  // A reminder the phone never had the stand-in of (made and run between two of its refreshes) rings for the real one.
  const quick = app.tasks.create({ agentId: agent.id, title: 'Sacar la ropa', reminder: true, instructions: 'Recuérdale sacar la ropa', schedule: { type: 'once', at: new Date(now + 60_000).toISOString() } })
  const quickKey = reminderStandIn(app, quick.id)!
  now += 10 * 60_000
  const unheard = real('Saca la ropa', quickKey)
  const c = (await fetch()).json
  assert.deepEqual(c.notices.map((x: any) => [x.id, x.level]), [[unheard.id, 'active']])
  assert.equal(c.clear.includes(`sched:${quickKey}`), false)
  cleanup()
})

test('with push: the stand-in of a reminder whose real notice was pushed, or went to the Mac, leaves the iPhone by a silent push', async () => {
  const apns = await fakeApns()
  let now = Date.now()
  const { app, agent, call, phone, cleanup } = await setup({ apnsOrigin: apns.origin, clock: () => now })
  awake(app)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', { apnsToken: 'cd'.repeat(32), environment: 'development', topic: 'com.faro.mobile.lupe' })
  const key = Buffer.from(reg.json.key, 'base64')
  const task = app.tasks.create({ agentId: agent.id, title: 'Llamar al banco', reminder: true, instructions: 'Recuérdale llamar al banco', schedule: { type: 'once', at: new Date(now + 3_600_000).toISOString() } })
  await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })
  const standIn = reminderStandIn(app, task.id)!
  now = Date.parse(task.nextRunAt!) + 20_000
  app.notifications.send({ agentId: agent.id, conversationId: null, title: 'Llama al banco', body: 'Ahora.', urgency: 'normal', standIn })
  await waitFor(() => apns.seen.length === 2)
  const alert = apns.seen.find((r) => r.headers['apns-push-type'] === 'alert')!
  assert.equal(unseal<any>(key, alert.body.f).item.level, 'active')
  const silent = apns.seen.find((r) => r.headers['apns-push-type'] === 'background')!
  assert.deepEqual(unseal<any>(key, silent.body.f).clear, [`sched:${standIn}`])

  // At the Mac: the iPhone stays quiet, and its stand-in does not ring it either.
  const later = app.tasks.create({ agentId: agent.id, title: 'La pastilla', reminder: true, instructions: 'Recuérdale tomar la pastilla', schedule: { type: 'once', at: new Date(now + 3_600_000).toISOString() } })
  await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })
  await call('PUT', '/api/push/mac', { token: ADMIN, body: { active: true } })
  now = Date.parse(later.nextRunAt!) + 20_000
  await call('PUT', '/api/push/mac', { token: ADMIN, body: { active: true } })
  app.notifications.send({ agentId: agent.id, conversationId: null, title: 'Tómate la pastilla', body: 'Ahora.', urgency: 'normal', standIn: reminderStandIn(app, later.id)! })
  await waitFor(() => apns.seen.length === 3)
  assert.equal(apns.seen[2]!.headers['apns-push-type'], 'background')
  assert.deepEqual(unseal<any>(key, apns.seen[2]!.body.f).clear, [`sched:${reminderStandIn(app, later.id)}`])
  cleanup()
})

/**
 * A phone with push on, a clock the test moves, and the fake APNs that took what it was sent (A114). Its app confirms
 * what it shows (it said so once, with nothing to confirm yet, as an app does when it first comes back), unless
 * `confirms` is false: an app from before confirmations.
 */
async function pushed({ confirms = true } = {}) {
  const apns = await fakeApns()
  let now = Date.now()
  const s = await setup({ apnsOrigin: apns.origin, clock: () => now })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await s.call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await s.phone()
  const reg = await p.as('POST', '/api/push/register', { apnsToken: 'ab'.repeat(32), environment: 'development', topic: 'com.faro.mobile.lupe' })
  if (confirms) assert.deepEqual((await p.as('POST', '/api/push/confirm', { ids: [] })).json, { confirmed: 0 })
  const fetch = (body: unknown = {}) => s.call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body })
  const delivered = async () => (await p.as('GET', '/api/push/delivered')).json as { ids: string[]; provisional: string[] }
  const advance = (ms: number) => (now += ms)
  return { ...s, apns, p, reg, fetch, delivered, advance }
}
const ELEVEN_MIN = 11 * 60_000

test('A114: a push Apple took is provisional; one the phone never confirmed is offered again once, after a while', async () => {
  const { app, agent, apns, fetch, delivered, advance, cleanup } = await pushed()
  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  // Just pushed: it counts as shown for now (the app does not announce it, the refresh does not repeat it), provisionally.
  assert.deepEqual(await delivered(), { ids: [n.id], provisional: [n.id] })
  assert.deepEqual((await fetch()).json.notices, [])
  // Apple said 200 but the phone was offline and APNs coalesced it away: still unconfirmed a while later.
  advance(ELEVEN_MIN)
  assert.deepEqual(await delivered(), { ids: [], provisional: [] }, 'no longer counted as shown: the app says it itself')
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [n.id], 'the background refresh offers it again')
  assert.deepEqual((await fetch()).json.notices, [], 'once')
  assert.deepEqual((await delivered()).ids, [n.id], 'and now the refresh has shown it')
  cleanup()
})

test('A114: a push the phone confirmed showing is never offered again, however old', async () => {
  const { app, agent, apns, p, fetch, delivered, advance, cleanup } = await pushed()
  const shownOne = notice(app, agent.id, { title: 'Uno' })
  const lostOne = notice(app, agent.id, { title: 'Dos' })
  await waitFor(() => apns.seen.length === 2)
  // The app confirms from its next catch up: the extension's record says it showed the first (she may have dismissed it).
  assert.deepEqual((await p.as('POST', '/api/push/confirm', { ids: [shownOne.id, 'ntf_nunca', 7] })).json, { confirmed: 1 })
  const now = await delivered()
  assert.deepEqual([[...now.ids].sort(), now.provisional], [[lostOne.id, shownOne.id].sort(), [lostOne.id]], 'only the lost one is still provisional')
  advance(ELEVEN_MIN)
  assert.deepEqual((await delivered()).ids, [shownOne.id], 'the confirmed one stays shown for good')
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [lostOne.id], 'only the lost one is offered')
  cleanup()
})

test('A114: the background refresh confirms in its own request, before it is offered anything', async () => {
  const { app, agent, apns, fetch, advance, cleanup } = await pushed()
  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  advance(ELEVEN_MIN)
  // The same call that confirms is the one that would have offered it again.
  assert.deepEqual((await fetch({ confirm: [n.id] })).json.notices, [])
  assert.deepEqual((await fetch()).json.notices, [])
  cleanup()
})

test('A114: a confirmation only touches this phone\'s own pushes; a seen notice is not offered again either', async () => {
  const { app, agent, apns, p, call, fetch, advance, cleanup } = await pushed()
  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  // Another device's provisional row for the same notice (a second phone's).
  app.db.run("INSERT INTO notice_deliveries (device, notice, via, at) VALUES ('dev_other', ?, 'apns', ?)", n.id, new Date().toISOString())
  assert.deepEqual((await p.as('POST', '/api/push/confirm', { ids: [n.id] })).json, { confirmed: 1 })
  assert.deepEqual((await p.as('POST', '/api/push/confirm', { ids: [n.id] })).json, { confirmed: 0 }, 'a second time changes nothing')
  assert.equal(app.db.get<{ via: string }>("SELECT via FROM notice_deliveries WHERE device = 'dev_other' AND notice = ?", n.id)?.via, 'apns', 'the other device\'s row is its own')
  assert.equal((await call('POST', '/api/push/confirm', { token: ADMIN, body: { ids: [n.id] } })).status, 403, 'only a phone confirms')
  // A notice seen on the Mac before the delay ran out has nothing left to offer.
  const seen = notice(app, agent.id, { title: 'Visto' })
  await waitFor(() => apns.seen.length === 2)
  advance(ELEVEN_MIN)
  app.notifications.markSeen([seen.id])
  assert.deepEqual((await fetch()).json.notices, [])
  cleanup()
})

test('A114: a decision pending past the delay without confirmation is offered again as well', async () => {
  const { app, agent, apns, fetch, advance, cleanup } = await pushed()
  const { approval } = app.approvals.ask({ agentId: agent.id, conversationId: null, tainted: false, timeoutMs: 3_600_000, action: { tool: 'x', category: 'shell', tier: 2, title: 'ls', details: {} } } as any)
  await waitFor(() => apns.seen.length === 1)
  assert.deepEqual((await fetch()).json.notices, [])
  advance(ELEVEN_MIN)
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [`apr:${approval.id}`])
  cleanup()
})

test('A114: an iPhone app from before confirmations keeps what it had: Apple\'s 200 counts as shown, and nothing is offered again', async () => {
  const { app, agent, apns, p, fetch, delivered, advance, cleanup } = await pushed({ confirms: false })
  const n = notice(app, agent.id)
  await waitFor(() => apns.seen.length === 1)
  advance(ELEVEN_MIN)
  // It never confirms (its refresh sends no «confirm»): the push stays shown, so its app does not announce it again
  // and its refresh does not post a second copy next to the push.
  assert.deepEqual(await delivered(), { ids: [n.id], provisional: [] })
  assert.deepEqual((await fetch()).json.notices, [])
  // The app is updated: once it confirms anything, even an empty list, its next pushes are provisional.
  assert.deepEqual((await fetch({ confirm: [] })).json.notices, [])
  const next = notice(app, agent.id, { title: 'Otro' })
  await waitFor(() => apns.seen.length === 2)
  assert.deepEqual((await delivered()).provisional, [next.id])
  advance(ELEVEN_MIN)
  assert.deepEqual((await fetch()).json.notices.map((x: any) => x.id), [next.id], 'offered again, as for any app that confirms')
  void p
  cleanup()
})

test('push stays off until configured, and the Mac at hand still keeps the iPhone quiet', async () => {
  const apns = await fakeApns()
  const { app, agent, call, phone, cleanup } = await setup({ apnsOrigin: apns.origin })
  const p = await phone()
  await p.as('POST', '/api/push/register', { apnsToken: 'cd'.repeat(32), topic: 'com.faro.mobile.lupe' })
  notice(app, agent.id)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(apns.seen.length, 0)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  await call('PUT', '/api/push/mac', { token: ADMIN, body: { active: true } })
  notice(app, agent.id, { title: 'En la Mac' })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(apns.seen.length, 0)
  cleanup()
})

test('a phone that has not reached the Mac for 90 days is expired: Apple gets nothing for it and the list says so', async () => {
  const apns = await fakeApns()
  const { app, agent, call, phone, cleanup } = await setup({ apnsOrigin: apns.origin })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  await p.as('POST', '/api/push/register', { apnsToken: 'ef'.repeat(32), topic: 'com.faro.mobile.lupe' })
  notice(app, agent.id, { title: 'Primero' })
  await waitFor(() => apns.seen.length === 1)
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', new Date(Date.now() - 120 * 86_400_000).toISOString(), p.id)
  notice(app, agent.id, { title: 'Segundo' })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(apns.seen.length, 1, 'an idle phone gets no new alert')
  const listed = (await call('GET', '/api/devices', { token: ADMIN })).json.find((d: any) => d.id === p.id)
  assert.deepEqual([listed.revoked, listed.revokedReason], [true, 'expired'])
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM push_devices WHERE device_id = ?', p.id)?.n, 0, 'and its push row is forgotten')
  cleanup()
})

async function waitFor(ok: () => boolean, ms = 3000) {
  const end = performance.now() + ms
  while (!ok()) {
    if (performance.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('a phone idle for DEVICE_IDLE_DAYS, that left without this Mac hearing, gets no more APNs alerts (A216)', async () => {
  const apns = await fakeApns()
  const { app, agent, call, phone, cleanup } = await setup({ apnsOrigin: apns.origin })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  assert.equal((await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8 } })).status, 200)
  const p = await phone()
  assert.equal((await p.as('POST', '/api/push/register', { apnsToken: 'ab'.repeat(32), environment: 'development', topic: 'com.faro.mobile.lupe' })).status, 200)
  // In use, it gets its alert.
  notice(app, agent.id, { title: 'uno' })
  await waitFor(() => apns.seen.length === 1)
  // It left 200 days ago and never came back: nothing is pushed to it, and the status does not list it.
  app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', new Date(Date.now() - 200 * 86_400_000).toISOString(), p.id)
  notice(app, agent.id, { title: 'dos' })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(apns.seen.length, 1)
  assert.deepEqual((await call('GET', '/api/push/status', { token: ADMIN })).json.devices, [])
  cleanup()
})

/** The shape of a JSON value: object keys, array element shape (the first), scalar types. */
function shapeOf(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : []
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, shapeOf(x)]))
  return v === null ? 'null' : typeof v
}

test('the answer of a background refresh has the shape the iPhone decodes: the fixture its Swift tests read (A217)', async () => {
  const { app, agent, phone, push, cleanup } = await setup()
  try {
    const p = await phone()
    await p.as('POST', '/api/push/register', {})
    const chat = app.conversations.create(agent.id)
    const { ask } = createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, question: '¿Cancelo la suscripción?', options: [{ label: 'Sí', then: 'Cancélala' }, { label: 'No', then: 'Déjala' }], origin: 'chat', tainted: false, foreground: true })
    const current = getAsk(app.db, ask.id)
    notice(app, agent.id, { kind: 'ask', title: current.question, body: current.why, conversationId: chat.id, ask: { id: current.id, replyPolicy: current.replyPolicy, options: current.options } })
    notice(app, agent.id)
    app.approvals.ask({ agentId: agent.id, conversationId: null, tainted: false, timeoutMs: 60_000, action: { tool: 'pay', category: 'payments', tier: 3, title: 'Pagar 40 €', details: {}, merchant: 'tienda.es', amountCents: 4000, currency: 'EUR' } } as any)
    const answer = JSON.parse(JSON.stringify(push.sync(p.id, { background: true })))
    // The fixture has one of each: a plain notice, a question with its words, an approval, a stand-in for the morning.
    const fixture = JSON.parse(readFileSync(new URL('../../mobile/ios/App/Shared/Tests/FaroNoticeSharedTests/fetch-answer.json', import.meta.url), 'utf8'))
    assert.deepEqual(Object.keys(answer).sort(), Object.keys(fixture).sort())
    for (const key of ['badge', 'at']) assert.deepEqual(shapeOf(answer[key]), shapeOf(fixture[key]), key)
    // Nothing to clear here: the fixture holds the ids it is a list of.
    assert.deepEqual(shapeOf(fixture.clear), ['string'])
    const kinds = (l: any[]) => new Set(l.map((n) => (n.ask ? 'ask' : n.tap.approvalId ? 'approval' : 'notice')))
    assert.deepEqual(kinds(answer.notices), kinds(fixture.notices))
    for (const kind of ['ask', 'approval', 'notice']) {
      const a = answer.notices.find((n: any) => (n.ask ? 'ask' : n.tap.approvalId ? 'approval' : 'notice') === kind)
      const f = fixture.notices.find((n: any) => (n.ask ? 'ask' : n.tap.approvalId ? 'approval' : 'notice') === kind)
      assert.deepEqual(shapeOf(a), shapeOf(f), kind)
    }
    assert.equal(fixture.upcoming.length > 0, true)
    if (answer.upcoming.length) assert.deepEqual(shapeOf(answer.upcoming[0]), shapeOf(fixture.upcoming[0]))
    // Its question carries the words of its buttons in Faro's language.
    assert.deepEqual(Object.keys(answer.notices.find((n: any) => n.ask).ask.words).sort(), ['hidden', 'later', 'placeholder', 'send', 'write'])
  } finally { cleanup() }
})

test('B105: the reminders\' stand-ins a phone was handed are forgotten with the phone when it is revoked', async () => {
  const { app, agent, auth, call, phone, cleanup } = await setup()
  awake(app)
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', {})
  app.tasks.create({ agentId: agent.id, title: 'La pastilla', reminder: true, instructions: 'Recuérdale tomar la pastilla', schedule: { type: 'once', at: new Date(Date.now() + 2 * 3_600_000).toISOString() } })
  assert.equal((await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).status, 200)
  const handed = () => Object.keys(app.db.setting<Record<string, unknown>>('push.standIns', {}))
  assert.deepEqual(handed(), [p.id], 'the sync wrote what it handed to the phone')
  auth.revoke(p.id)
  assert.deepEqual(handed(), [], 'revoked: nothing of it stays in the settings')
  cleanup()
})

test('X1: Faro closing while a push waits for Apple ends that work first: nothing touches the closed database', async () => {
  const { app, agent, apns, cleanup } = await pushed()
  const failures: unknown[] = []
  const onFailure = (e: unknown) => failures.push(e)
  process.on('unhandledRejection', onFailure)
  try {
    let release!: () => void
    apns.hold(new Promise<void>((resolve) => (release = resolve)))
    notice(app, agent.id)
    await waitFor(() => apns.seen.length === 1)
    // Apple has the request and has not answered: the app closes (App.stop), which stops the push service before the database.
    await stopPushService(app)
    cleanup()
    // Whatever Apple says now finds nothing waiting for it.
    release()
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(failures, [])
  } finally {
    process.off('unhandledRejection', onFailure)
    cleanup()
  }
})

test('C125/C071: APNs itself is silent for passive notifications even if the extension cannot decrypt', async t => {
  const apns = await fakeApns()
  const { app, call, phone, push, cleanup } = await setup({ apnsOrigin: apns.origin })
  t.after(cleanup)
  const { setLanguage } = await import('../src/i18n/index.ts')
  setLanguage('en'); t.after(() => setLanguage('es'))
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  await p.as('POST', '/api/push/register', { apnsToken: 'ab'.repeat(32), environment: 'development', topic: 'com.faro.mobile.fake' })
  for (const level of ['passive', 'active', 'timeSensitive'] as const) {
    assert.equal(await push.sendAlert(p.id, { id: `test-${level}`, kind: 'notice', title: 'Private words', body: 'Private content', level, thread: 'faro', tap: { target: { kind: 'today' } }, at: new Date().toISOString() }), true)
    const aps = apns.seen.at(-1)!.body.aps
    assert.equal(aps.alert.body, 'New notification')
    assert.equal(aps['interruption-level'], level === 'timeSensitive' ? 'time-sensitive' : level)
    assert.equal(aps.sound, level === 'passive' ? undefined : 'default')
    assert.doesNotMatch(JSON.stringify(aps), /Private/)
  }
  await push.settled()
})

for (const atMac of [false, true]) test(`C126: a real brief at ${atMac ? 'the Mac' : 'APNs'} clears only today's scheduled summary`, async t => {
  // The app and push share one morning. A wake-mode brief and quiet hours based on the wall clock could hand
  // tomorrow's stand-in here, so this test would ask today's brief to clear a different day's summary.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2030, 0, 15, 6).getTime() })
  const apns = await fakeApns()
  const { app, agent, call, phone, push, cleanup } = await setup({ apnsOrigin: apns.origin, clock: () => Date.now() })
  t.after(cleanup)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '06:00' })
  app.setMorningBrief(true, '08:00', 'fixed')
  app.tasks.create({ agentId: agent.id, title: 'Call mom', instructions: 'Reminder', reminder: true, schedule: { type: 'daily', time: '09:00' } })
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', { apnsToken: 'ab'.repeat(32), environment: 'development', topic: 'com.faro.mobile.fake' })
  const key = Buffer.from(reg.json.key, 'base64')
  const sync = () => call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })
  const handed = (await sync()).json.upcoming
  const first = handed.find((n: any) => n.kind === 'brief')
  assert.ok(first)
  assert.equal(first.at, new Date(2030, 0, 15, 8, 2).toISOString())
  const future = handed.filter((n: any) => n.kind === 'brief' && n.key !== first.key).map((n: any) => n.key)
  assert.ok(future.length > 0)
  t.mock.timers.tick(75 * 60000)
  await push.setMac(atMac)
  const { sendDigest } = await import('../src/services/attention.ts')
  assert.equal(sendDigest(app, { at: new Date() }), null, 'no real summary: its stand-in remains')
  const unsent = (await sync()).json
  assert.deepEqual(unsent.clear, [])
  assert.ok(unsent.upcoming.some((n: any) => n.key === first.key))
  sendDigest(app, { at: new Date(), brief: { title: 'Your day', body: 'A light morning' } })
  await waitFor(() => apns.seen.some(r => r.headers['apns-push-type'] === 'background'))
  const clear = apns.seen.filter(r => r.headers['apns-push-type'] === 'background').flatMap(r => unseal<any>(key, r.body.f).clear)
  assert.deepEqual(clear, [`sched:${first.key}`])
  const alert = apns.seen.find(r => r.headers['apns-push-type'] === 'alert')
  assert.equal(!!alert, !atMac)
  if (alert) assert.deepEqual(unseal<any>(key, alert.body.f).clear, [`sched:${first.key}`], 'the extension can cancel the stand-in without a separate background refresh')
  const after = (await sync()).json
  assert.ok(after.clear.includes(`sched:${first.key}`), 'clear survives a missed background push')
  assert.ok(future.every((key: string) => after.upcoming.some((n: any) => n.key === key)), 'all future summaries stay scheduled')
  assert.ok(after.upcoming.some((n: any) => n.kind === 'reminder'), 'unrelated reminders stay scheduled')
  await push.settled()
  t.mock.timers.setTime(Date.parse(first.at) + 3600000)
  await push.setMac(false)
  const later = app.notifications.send({ agentId: agent.id, title: 'A separate afternoon summary', body: 'New work', kind: 'digest' })
  await waitFor(() => apns.seen.some(r => r.headers['apns-push-type'] === 'alert' && unseal<any>(key, r.body.f).item.id === later.id))
  const late = apns.seen.find(r => r.headers['apns-push-type'] === 'alert' && unseal<any>(key, r.body.f).item.id === later.id)!
  assert.equal(unseal<any>(key, late.body.f).item.level, 'active', 'a separate digest is not muted by the morning stand-in')
  assert.deepEqual(unseal<any>(key, late.body.f).clear, [])
  await push.settled()
})

test('C024: English explicit reminders reach native schedules, conditional checks produce neither local nor APNs alerts', async t => {
  const apns = await fakeApns()
  const { app, agent, call, phone, push, cleanup } = await setup({ apnsOrigin: apns.origin })
  t.after(cleanup)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  await call('PUT', '/api/push/apns', { token: ADMIN, body: { teamId: 'ABCDE12345', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } })
  const p = await phone()
  const reg = await p.as('POST', '/api/push/register', { apnsToken: 'ab'.repeat(32), environment: 'development', topic: 'com.faro.mobile.fake' })
  const at = new Date(Date.now() + 3600000).toISOString()
  const review = app.tasks.create({ agentId: agent.id, title: 'Notify me only if the backup fails', instructions: 'Check the backup', schedule: { type: 'once', at } })
  const reminder = app.tasks.create({ agentId: agent.id, title: 'Call mom', instructions: 'Remind me to call mom', reminder: true, schedule: { type: 'once', at } })
  const result = (await call('POST', '/api/push/fetch', { token: reg.json.fetchToken, headers: viaTsnet(), body: {} })).json
  assert.ok(result.upcoming.some((n: any) => n.key.startsWith(`task:${reminder.id}:`)))
  assert.ok(!result.upcoming.some((n: any) => n.key.startsWith(`task:${review.id}:`)))
  assert.deepEqual(result.notices, [])
  await push.settled(); assert.equal(apns.seen.length, 0)
})

test('C086: a calendar stand-in handed by the previous build is replaced at the same instant', async t => {
  let clock = Date.now()
  const { app, agent, phone, push, cleanup } = await setup({ clock: () => clock })
  t.after(cleanup); awake(app)
  const p = await phone(); await p.as('POST', '/api/push/register', {})
  const at = clock + 60000, oldKey = 'calendar:faro:fake:2030-01-01:old-version', key = `calendar:faro:fake:2030-01-01:${at}`
  app.db.setSetting('push.standIns', { [p.id]: { [oldKey]: new Date(at + 60000).toISOString() } })
  clock = at
  const real = app.notifications.send({ agentId: agent.id, title: 'Appointment', body: 'Soon', standIn: key })
  const result = push.sync(p.id)
  assert.ok(result.clear.includes(`sched:${oldKey}`))
  assert.equal(result.notices.find(n => n.id === real.id)!.level, 'active')
})
