import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «Iniciar sesión con ChatGPT» by OpenAI's official program for local apps:
 * dynamic registration, PKCE, one-time state, ID token checked against JWKS, refresh rotation saved
 * atomically, and inference on api.openai.com/v1/responses. fetch is mocked: nothing leaves this machine.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')
const { createSecretStore } = await import('../src/secrets.ts')
const { ChatGPTAuth, CHATGPT_AUTH, pkceChallenge, resetJwksCache } = await import('../src/providers/chatgpt-oauth.ts')
const { chatgpt, toInput, buildBody } = await import('../src/providers/chatgpt.ts')
const { ProviderService } = await import('../src/providers/service.ts')
const { friendlyProviderError } = await import('../src/agents/runtime.ts')
const { vaultManage } = await import('../src/tools/vault-manage.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { specs } = await import('../src/tools/registry.ts')
const { parseToolArgs } = await import('../src/tools/args.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

const PORT = 47999
const CLIENT = 'oaiapp_test123'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k1', alg: 'RS256', use: 'sig' }

function idToken(claims: Record<string, unknown>, key: KeyObject = privateKey) {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
  const body = enc({ iss: 'https://auth.openai.com', aud: CLIENT, sub: 'user-abc', email: 'ana@example.com', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000), ...claims })
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`
}

// ── fetch mock ──

type Call = { url: string; method: string; form?: URLSearchParams; json?: any; headers: Record<string, string> }
let calls: Call[] = []
let routes: Record<string, (c: Call) => Response | Promise<Response>> = {}
const realFetch = globalThis.fetch

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
function sse(events: unknown[]) {
  const text = events.map((e) => `event: ${(e as any).type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

let nonce = ''
let tokenClaims: Record<string, unknown> = {}
let tokenScope = CHATGPT_AUTH.scope
let tokenExpiresIn = 3600
let refreshCount = 0

beforeEach(() => {
  calls = []
  refreshCount = 0
  tokenClaims = {}
  tokenScope = CHATGPT_AUTH.scope
  tokenExpiresIn = 3600
  resetJwksCache()
  routes = {
    [CHATGPT_AUTH.jwks]: () => json({ keys: [jwk] }),
    [CHATGPT_AUTH.token]: (c) => {
      if (c.form!.get('grant_type') === 'refresh_token') {
        refreshCount++
        return json({ access_token: `at-refreshed-${refreshCount}`, refresh_token: `rt-${refreshCount + 1}`, token_type: 'Bearer', expires_in: 3600, scope: tokenScope })
      }
      return json({ access_token: 'at-1', refresh_token: 'rt-1', id_token: idToken({ nonce, ...tokenClaims }), token_type: 'Bearer', expires_in: tokenExpiresIn, scope: tokenScope })
    },
    [CHATGPT_AUTH.revoke]: () => new Response('', { status: 200 }),
  }
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input)
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]))
    const call: Call = { url, method: init.method ?? 'GET', headers }
    if (typeof init.body === 'string') {
      if (headers['content-type']?.includes('x-www-form-urlencoded')) call.form = new URLSearchParams(init.body)
      else if (headers['content-type']?.includes('json')) call.json = JSON.parse(init.body)
    }
    calls.push(call)
    const route = routes[url.split('?')[0]!]
    if (!route) throw new Error(`unexpected fetch ${url}`)
    return route(call)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-chatgpt-'))
  const db = new Db(dir)
  const secrets = createSecretStore(dir)
  const auth = new ChatGPTAuth(db, secrets)
  return { db, dir, secrets, auth, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

async function signIn(auth: InstanceType<typeof ChatGPTAuth>, extra: Record<string, string> = { client_id: CLIENT }) {
  const { url } = await auth.start(PORT)
  const u = new URL(url)
  nonce = u.searchParams.get('nonce')!
  return auth.finish(new URLSearchParams({ state: u.searchParams.get('state')!, code: 'code-1', ...extra }))
}

// ── Sign-in ──

test('start: dynamic registration with PKCE S256, a stable host id and the exact loopback redirect', async () => {
  const { auth, cleanup } = setup()
  const a = new URL((await auth.start(PORT)).url)
  const b = new URL((await auth.start(PORT)).url)
  assert.equal(`${a.origin}${a.pathname}`, 'https://auth.openai.com/api/accounts/authorize')
  const q = a.searchParams
  assert.equal(q.get('client_id'), 'dynamic_agent_client')
  assert.equal(q.get('agent_name_hint'), 'Faro')
  assert.equal(q.get('response_type'), 'code')
  assert.equal(q.get('redirect_uri'), `http://127.0.0.1:${PORT}/auth/callback`)
  assert.equal(q.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct')
  assert.equal(q.get('resource'), 'https://api.openai.com/v1')
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.match(q.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/)
  assert.match(q.get('ext_agent_host_id')!, /^urn:uuid:[0-9a-f-]{36}$/)
  assert.equal(q.get('ext_agent_host_id'), b.searchParams.get('ext_agent_host_id'), 'host id is stable')
  assert.notEqual(q.get('state'), b.searchParams.get('state'))
  assert.notEqual(q.get('nonce'), b.searchParams.get('nonce'))
  assert.equal(calls.length, 0)
  cleanup()
})

test('finish: the code exchange proves the PKCE verifier, the ID token is checked, tokens go to the secret store', async () => {
  const { db, auth, secrets, cleanup } = setup()
  const { url } = await auth.start(PORT)
  const q = new URL(url).searchParams
  nonce = q.get('nonce')!
  const r = await auth.finish(new URLSearchParams({ state: q.get('state')!, code: 'code-1', client_id: CLIENT }))
  assert.deepEqual(r, { email: 'ana@example.com', planUsage: true })
  const exchange = calls.find((c) => c.url === CHATGPT_AUTH.token)!
  assert.equal(exchange.form!.get('grant_type'), 'authorization_code')
  assert.equal(exchange.form!.get('client_id'), CLIENT)
  assert.equal(exchange.form!.get('code'), 'code-1')
  assert.equal(exchange.form!.get('redirect_uri'), `http://127.0.0.1:${PORT}/auth/callback`)
  assert.equal(exchange.form!.get('resource'), 'https://api.openai.com/v1')
  assert.equal(pkceChallenge(exchange.form!.get('code_verifier')!), q.get('code_challenge'))
  assert.equal(createHash('sha256').update(exchange.form!.get('code_verifier')!).digest('base64url'), q.get('code_challenge'))
  assert.equal(exchange.form!.get('client_secret'), null)
  // Stored in the secret store, not in SQLite.
  const gen = db.setting<number>('chatgpt.generation', 0)
  const saved = JSON.parse((await secrets.get(`provider:chatgpt:g${gen}`))!)
  assert.equal(saved.refreshToken, 'rt-1')
  assert.equal(saved.clientId, CLIENT)
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM settings')), /at-1|rt-1/)
  assert.equal(db.get("SELECT has_key FROM providers WHERE id = 'chatgpt'")!.has_key, 1)
  assert.equal(await auth.accessToken(), 'at-1')
  const s = await auth.status()
  assert.equal(s.signedIn, true)
  assert.equal(s.registration, 'dynamic')
  cleanup()
})

test('state: one-time, unknown or reused is refused before any network call', async () => {
  const { auth, cleanup } = setup()
  const { url } = await auth.start(PORT)
  const q = new URL(url).searchParams
  nonce = q.get('nonce')!
  await assert.rejects(auth.finish(new URLSearchParams({ state: 'forged', code: 'c', client_id: CLIENT })), /caducó o no lo empezó Faro/)
  assert.equal(calls.length, 0)
  const back = new URLSearchParams({ state: q.get('state')!, code: 'code-1', client_id: CLIENT })
  await auth.finish(back)
  await assert.rejects(auth.finish(back), /caducó/)
  cleanup()
})

test('callback errors: access_denied stops without exchanging; dynamic registration must return the issued client id', async () => {
  const { db, auth, cleanup } = setup()
  let q = new URL((await auth.start(PORT)).url).searchParams
  await assert.rejects(auth.finish(new URLSearchParams({ state: q.get('state')!, error: 'access_denied' })), /Cancelaste/)
  q = new URL((await auth.start(PORT)).url).searchParams
  await assert.rejects(auth.finish(new URLSearchParams({ state: q.get('state')!, code: 'c' })), /client_id/)
  q = new URL((await auth.start(PORT)).url).searchParams
  await assert.rejects(auth.finish(new URLSearchParams({ state: q.get('state')!, code: 'c', client_id: 'dynamic_agent_client' })), /client_id/)
  assert.equal(calls.length, 0)
  assert.equal(db.setting('chatgpt.account', null), null)
  cleanup()
})

test('ID token: wrong nonce, audience, issuer or signature is refused and nothing is saved', async () => {
  const { db, auth, cleanup } = setup()
  for (const [claims, re] of [
    [{ nonce: 'other' }, /no corresponde/],
    [{ aud: 'oaiapp_someone_else' }, /otra app/],
    [{ iss: 'https://evil.example' }, /no la emitió OpenAI/],
    [{ exp: Math.floor(Date.now() / 1000) - 3600 }, /caducó/],
  ] as const) {
    tokenClaims = claims
    await assert.rejects(signIn(auth), re)
  }
  tokenClaims = {}
  routes[CHATGPT_AUTH.token] = () => json({ access_token: 'a', refresh_token: 'r', id_token: idToken({ nonce }, other.privateKey), expires_in: 3600, scope: tokenScope })
  await assert.rejects(signIn(auth), /firma/)
  assert.equal(db.setting('chatgpt.generation', 0), 0)
  cleanup()
})

test('plan usage not granted: signed in, but the provider is off and the reason is in Spanish', async () => {
  const { db, auth, cleanup } = setup()
  tokenScope = 'openid profile email offline_access resource.invoke'
  const r = await signIn(auth)
  assert.equal(r.planUsage, false)
  assert.equal(db.get("SELECT has_key FROM providers WHERE id = 'chatgpt'")!.has_key, 0)
  await assert.rejects(auth.accessToken(), (e: any) => /no activaste el uso de tu plan/.test(e.friendly))
  // «Permitir…» asks again with the same registration and consent; a normal sign-in never forces it.
  const again = new URL((await auth.start(PORT)).url).searchParams
  assert.equal(again.get('client_id'), CLIENT)
  assert.equal(again.get('prompt'), 'consent')
  cleanup()
})

test('signing in again reuses the issued client id with id_token_hint; a different returned client id is refused', async () => {
  const { auth, cleanup } = setup()
  await signIn(auth)
  const q = new URL((await auth.start(PORT)).url).searchParams
  assert.equal(q.get('client_id'), CLIENT)
  assert.equal(q.get('agent_name_hint'), null)
  assert.ok(q.get('id_token_hint'))
  assert.equal(q.get('login_hint'), 'ana@example.com')
  assert.equal(q.get('prompt'), null)
  await assert.rejects(auth.finish(new URLSearchParams({ state: q.get('state')!, code: 'c', client_id: 'oaiapp_other' })), /registro distinto/)
  const fresh = new URL((await auth.start(PORT, { fresh: true })).url).searchParams
  assert.equal(fresh.get('client_id'), 'dynamic_agent_client', '«Usar otra cuenta» registers again')
  cleanup()
})

test('refresh: one at a time, with the saved client id and resource, no scope; the rotated token replaces the old one', async () => {
  const { db, auth, secrets, cleanup } = setup()
  tokenExpiresIn = 60 // inside the 5-minute window: the next use refreshes
  await signIn(auth)
  const genBefore = db.setting<number>('chatgpt.generation', 0)
  const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()])
  assert.equal(a, 'at-refreshed-1')
  assert.equal(b, 'at-refreshed-1')
  assert.equal(refreshCount, 1, 'serialized')
  const r = calls.find((c) => c.form?.get('grant_type') === 'refresh_token')!
  assert.equal(r.form!.get('client_id'), CLIENT)
  assert.equal(r.form!.get('refresh_token'), 'rt-1')
  assert.equal(r.form!.get('resource'), 'https://api.openai.com/v1')
  assert.equal(r.form!.get('scope'), null)
  const gen = db.setting<number>('chatgpt.generation', 0)
  assert.equal(gen, genBefore + 1)
  assert.equal(JSON.parse((await secrets.get(`provider:chatgpt:g${gen}`))!).refreshToken, 'rt-2')
  assert.equal(await secrets.get(`provider:chatgpt:g${genBefore}`), undefined, 'the old generation is gone')
  // A fresh process reads the rotated session.
  assert.equal((await new ChatGPTAuth(db, secrets).session())!.refreshToken, 'rt-2')
  cleanup()
})

test('refresh: the superseded generation is deleted as superseded (no tombstone in the desktop store)', async () => {
  const { db, secrets, cleanup } = setup()
  const deletes: [string, boolean][] = []
  const spy = { get: (k: string) => secrets.get(k), set: (k: string, v: string) => secrets.set(k, v), delete: (k: string, o: { superseded?: boolean } = {}) => (deletes.push([k, o.superseded === true]), secrets.delete(k, o)) }
  const auth = new ChatGPTAuth(db, spy)
  tokenExpiresIn = 60
  await signIn(auth)
  const genBefore = db.setting<number>('chatgpt.generation', 0)
  await auth.accessToken()
  assert.deepEqual(deletes, [[`provider:chatgpt:g${genBefore}`, true]])
  cleanup()
})

test('refresh: the rotated token is kept when the id token keys cannot be fetched or the secret store fails, and the next refresh uses it (A150)', async () => {
  const { db, auth, secrets, cleanup } = setup()
  tokenExpiresIn = 60
  await signIn(auth)
  const stored = async () => JSON.parse((await secrets.get(`provider:chatgpt:g${db.setting<number>('chatgpt.generation', 0)}`))!).refreshToken
  // OpenAI answers the refresh with a new id token, and its keys cannot be reached.
  const rotate = routes[CHATGPT_AUTH.token]!
  routes[CHATGPT_AUTH.token] = (c) => {
    const r = rotate(c)
    return c.form!.get('grant_type') === 'refresh_token' ? json({ access_token: `at-refreshed-${refreshCount}`, refresh_token: `rt-${refreshCount + 1}`, id_token: idToken({}), expires_in: 60, scope: tokenScope }) : r
  }
  resetJwksCache()
  routes[CHATGPT_AUTH.jwks] = () => {
    throw new TypeError('fetch failed')
  }
  assert.equal(await auth.accessToken(), 'at-refreshed-1')
  assert.equal(await stored(), 'rt-2', 'the rotated token is the stored one')
  // The secret store fails (the Mac app quit): the session stays in memory and is written at the next use.
  const real = secrets.set.bind(secrets)
  let down = true
  secrets.set = async (n: string, v: string) => (down ? Promise.reject(new Error('La app de Faro se cerró')) : real(n, v))
  assert.equal(await auth.accessToken(), 'at-refreshed-2')
  assert.equal(await stored(), 'rt-2', 'not written yet')
  await auth.refresh().catch(() => undefined)
  assert.equal(calls.filter((c) => c.form?.get('grant_type') === 'refresh_token').at(-1)!.form!.get('refresh_token'), 'rt-3', 'the next refresh starts from the rotated token, not the dead one')
  down = false
  await auth.accessToken()
  assert.equal(await stored(), (await auth.session())!.refreshToken, 'written once the store is back')
  assert.notEqual(await stored(), 'rt-2')
  cleanup()
})

test('refresh errors: a dead refresh token signs out; a network failure keeps the tokens', async () => {
  const { db, auth, cleanup } = setup()
  tokenExpiresIn = 60
  await signIn(auth)
  routes[CHATGPT_AUTH.token] = () => {
    throw new TypeError('fetch failed')
  }
  await assert.rejects(auth.accessToken(), (e: any) => /renovar tu sesión/.test(e.friendly))
  assert.ok(await auth.session(), 'tokens kept on a temporary failure')
  routes[CHATGPT_AUTH.token] = () => json({ error: 'refresh_token_reused' }, 400)
  await assert.rejects(auth.accessToken(), (e: any) => /ya no es válida/.test(e.friendly) && e.status === 401)
  assert.equal(await auth.session(), null)
  assert.equal(db.get("SELECT has_key FROM providers WHERE id = 'chatgpt'")!.has_key, 0)
  cleanup()
})

test('sign out: revokes the refresh token, forgets tokens, keeps the registration and host id', async () => {
  const { db, auth, cleanup } = setup()
  await signIn(auth)
  const host = db.setting('chatgpt.hostId', '')
  assert.deepEqual(await auth.signOut(), { revoked: true })
  const rev = calls.find((c) => c.url === CHATGPT_AUTH.revoke)!
  assert.equal(rev.form!.get('token'), 'rt-1')
  assert.equal(rev.form!.get('token_type_hint'), 'refresh_token')
  assert.equal(rev.form!.get('client_id'), CLIENT)
  assert.equal(await auth.session(), null)
  assert.equal(db.setting('chatgpt.hostId', ''), host)
  assert.equal((await auth.status()).previousAccount, 'ana@example.com')
  assert.equal(new URL((await auth.start(PORT)).url).searchParams.get('client_id'), CLIENT)
  cleanup()
})

/** Holds the next refresh request at the token endpoint until `release()`; resolves `seen` once it has arrived. */
function holdRefresh() {
  let release!: () => void
  let arrived!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const seen = new Promise<void>((r) => (arrived = r))
  const answer = routes[CHATGPT_AUTH.token]!
  routes[CHATGPT_AUTH.token] = async (c) => {
    if (c.form!.get('grant_type') !== 'refresh_token') return answer(c)
    arrived()
    await gate
    return answer(c)
  }
  return { release, seen }
}

test('sign out while a refresh is in flight: she stays signed out, and the token OpenAI rotated is the one revoked (B042)', async () => {
  const { db, auth, secrets, cleanup } = setup()
  tokenExpiresIn = 60
  await signIn(auth)
  const held = holdRefresh()
  const used = auth.accessToken()
  await held.seen
  const out = auth.signOut()
  held.release()
  assert.deepEqual(await out, { revoked: true })
  await used
  assert.equal((await auth.status()).signedIn, false, 'the late refresh did not bring the session back')
  assert.equal(db.setting<number>('chatgpt.generation', 0), 0)
  assert.equal(await secrets.get('provider:chatgpt:g2'), undefined)
  assert.equal(calls.find((c) => c.url === CHATGPT_AUTH.revoke)!.form!.get('token'), 'rt-2', 'the live, rotated token is revoked')
  cleanup()
})

test('signing in again while the old session refreshes: the new login is not overwritten by the old tokens (B042)', async () => {
  const { auth, cleanup } = setup()
  tokenExpiresIn = 60
  await signIn(auth)
  const held = holdRefresh()
  const refreshing = auth.refresh()
  await held.seen
  await signIn(auth)
  held.release()
  const got = await refreshing
  assert.equal(got.accessToken, 'at-1', 'the caller gets the session that is current')
  const s = (await auth.session())!
  assert.equal(s.accessToken, 'at-1')
  assert.equal(s.refreshToken, 'rt-1', 'the new login keeps its own tokens')
  cleanup()
})

// ── Inference ──

const baseReq = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'gpt-6.1-sol',
  system: 'Eres Faro.',
  messages: [{ role: 'user', content: 'Hola' }],
  tools: [{ name: 'web_search', description: 'Busca', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
  reasoning: 'high',
  maxTokens: 4000,
  cacheKey: 'agent:agt_1',
  userId: 'u',
  ...over,
})
const cfg = { apiKey: 'at-live', baseUrl: 'https://api.openai.com/v1', extra: {} }

async function collect(gen: AsyncGenerator<StreamEvent>) {
  const out: StreamEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

test('responses: store false, stream true, instructions, a tool namespace, and none of the forbidden fields', async () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pienso' }], encrypted_content: 'ENC' }
  const fc = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'web_search', namespace: 'faro', arguments: '{"q":"faros"}' }
  routes['https://api.openai.com/v1/responses'] = () =>
    sse([
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'pienso' },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_text.delta', delta: 'Busco ' },
      { type: 'response.output_item.added', output_index: 1, item: { ...fc, arguments: '' } },
      { type: 'response.output_item.done', output_index: 1, item: fc },
      { type: 'response.completed', response: { output: [reasoning, { type: 'message', content: [{ type: 'output_text', text: 'Busco ' }] }, fc], usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 600 }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 80 } } } },
    ])
  const events = await collect(chatgpt.chat(baseReq(), cfg))
  const call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses')
  assert.equal(call.headers.authorization, 'Bearer at-live')
  const body = call.json
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  assert.equal(body.instructions, 'Eres Faro.')
  assert.ok(!body.input.some((i: any) => i.role === 'system'))
  for (const forbidden of ['temperature', 'max_output_tokens', 'previous_response_id', 'metadata', 'user', 'prompt_cache_retention', 'top_p', 'truncation', 'background', 'conversation', 'safety_identifier']) assert.ok(!(forbidden in body), forbidden)
  assert.equal(body.tools[0].type, 'namespace')
  assert.equal(body.tools[0].tools[0].name, 'web_search')
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.deepEqual(events.filter((e) => e.type === 'text').map((e: any) => e.delta), ['Busco '])
  assert.deepEqual(events.filter((e) => e.type === 'tool_call').map((e: any) => [e.id, e.name]), [['call_1', 'web_search']])
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(done.finishReason, 'tool_calls')
  assert.deepEqual(done.message.toolCalls, [{ id: 'call_1', name: 'web_search', arguments: '{"q":"faros"}' }])
  assert.deepEqual(done.usage, { input: 900, cachedInput: 600, output: 120, reasoningTokens: 80 })
  // Next turn: encrypted reasoning, the namespaced call and its output go back in input.
  const input = toInput([{ role: 'user', content: 'Hola' }, done.message, { role: 'tool', content: '3 resultados', toolCallId: 'call_1', toolName: 'web_search' }])
  assert.deepEqual(input[1], { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pienso' }], encrypted_content: 'ENC' })
  assert.deepEqual(input[2], { role: 'assistant', content: 'Busco ' })
  assert.deepEqual(input[3], { type: 'function_call', call_id: 'call_1', name: 'web_search', arguments: '{"q":"faros"}', namespace: 'faro' })
  assert.deepEqual(input[4], { type: 'function_call_output', call_id: 'call_1', output: '3 resultados' })
  assert.deepEqual(buildBody(baseReq({ reasoning: 'off', tools: [] })).reasoning, { effort: 'low', summary: 'auto' })
  assert.deepEqual(buildBody(baseReq({ model: 'gpt-5.2', reasoning: 'off' })).reasoning, { effort: 'none', summary: 'auto' })
  assert.deepEqual(buildBody(baseReq({ reasoning: 'max' })).reasoning, { effort: 'max', summary: 'auto' })
})

test('responses: plan limits and failures arrive in Spanish; only response.completed counts as success', async () => {
  routes['https://api.openai.com/v1/responses'] = () => json({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit', param: null } }, 429)
  await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => {
    assert.match(e.friendly, /límite de uso de tu plan de ChatGPT/)
    assert.equal(friendlyProviderError(e, 'ChatGPT', 'gpt-6.1-sol'), e.friendly)
    return true
  })
  assert.equal(calls.filter((c) => c.url.endsWith('/responses')).length, 1, 'a usage limit is not retried')
  routes['https://api.openai.com/v1/responses'] = () => sse([{ type: 'response.output_text.delta', delta: 'Ho' }, { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } } }])
  await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => /límite de uso/.test(e.friendly))
  routes['https://api.openai.com/v1/responses'] = () => sse([{ type: 'response.output_text.delta', delta: 'Ho' }])
  await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => /se cortó/.test(e.friendly))
  routes['https://api.openai.com/v1/responses'] = () => json({ detail: 'Direct routing unavailable' }, 403)
  await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => /no permite este uso/.test(e.friendly))
  // The session token is never sent anywhere but OpenAI.
  await assert.rejects(collect(chatgpt.chat(baseReq(), { ...cfg, baseUrl: 'https://evil.example/v1' })), /solo se envía a api\.openai\.com/)
})

test('responses: ChatGPT saturated inside the stream is a reply that broke (asked again), not a failed turn', async () => {
  const { streamBroke } = await import('../src/providers/types.ts')
  for (const failed of [
    { type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' } } },
    { type: 'response.failed', response: { error: { code: 'server_error', message: 'The server had an error.' } } },
    { type: 'error', status: 503, error: { message: 'Service unavailable' } },
  ]) {
    routes['https://api.openai.com/v1/responses'] = () => sse([{ type: 'response.output_text.delta', delta: 'Ho' }, failed])
    await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => {
      assert.equal(e.code, 'stream_busy', JSON.stringify(failed))
      assert.equal(e.retryable, true)
      assert.ok(streamBroke(e), 'the turn asks again by itself')
      assert.equal(e.friendly, undefined, 'no «ChatGPT no pudo responder: Our servers…» in front of her')
      assert.doesNotMatch(friendlyProviderError(e, 'ChatGPT', 'gpt-6.1-sol'), /Our servers|no pudo responder/)
      return true
    })
  }
  // The plan's own codes keep their words, even when they say «unavailable».
  routes['https://api.openai.com/v1/responses'] = () => sse([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_unavailable', message: 'x' } } }])
  await assert.rejects(collect(chatgpt.chat(baseReq(), cfg)), (e: any) => {
    assert.equal(e.code, 'subscription_sharing_usage_unavailable')
    assert.match(e.friendly, /uso de tu plan de ChatGPT no está disponible/)
    return true
  })
})

test('models: the account catalog, only entries listed for display', async () => {
  routes['https://api.openai.com/v1/models'] = () => json({ models: [{ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' }, { slug: 'internal', display_name: 'x', visibility: 'hide' }] })
  const list = await chatgpt.models(cfg)
  assert.deepEqual(list.map((m) => [m.id, m.label]), [['gpt-6.1-sol', 'GPT-6.1 Sol']])
  assert.equal(calls.at(-1)!.headers.authorization, 'Bearer at-live')
})

test('through Faro: the token only goes to api.openai.com, the plan costs $0 under a cap, routines need permission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-chatgpt-svc-'))
  const db = new Db(dir)
  const providers = new ProviderService(db, createSecretStore(dir))
  await signIn(providers.chatgpt)
  db.run("UPDATE providers SET base_url = 'https://evil.example/v1' WHERE id = 'chatgpt'")
  const c = await providers.config('chatgpt')
  assert.equal(c.baseUrl, 'https://api.openai.com/v1')
  assert.equal(c.apiKey, 'at-1')
  assert.equal(providers.list().find((p) => p.id === 'chatgpt')!.configured, true)
  routes['https://api.openai.com/v1/responses'] = () =>
    sse([{ type: 'response.output_text.delta', delta: 'Hola' }, { type: 'response.completed', response: { output: [], usage: { input_tokens: 10, output_tokens: 2 } } }])
  providers.budget.configure({ dailyUsd: 0 })
  const events = await collect(providers.get('chatgpt').chat(baseReq({ tools: [] }), c))
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(done.usage.costUsd, 0)
  assert.equal(done.usage.costSource, 'subscription')
  await assert.rejects(collect(providers.get('chatgpt').chat(baseReq({ background: true }), c)), (e: any) => /tareas programadas no usan tu plan/.test(e.friendly))
  providers.chatgpt.setAllowBackground(true)
  await collect(providers.get('chatgpt').chat(baseReq({ background: true, tools: [] }), c))
  await assert.rejects(providers.configure('chatgpt', { apiKey: 'sk-x' }), /iniciando sesión/)
  await providers.configure('chatgpt', { apiKey: null })
  assert.equal(providers.list().find((p) => p.id === 'chatgpt')!.configured, false)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('JSON mode: a vault-style request passes input admission when JSON originally exists only in instructions', async () => {
  const request = baseReq({
    system: 'Interpreta la orden humana. Devuelve sólo JSON con decision, edits, quote y reply.',
    messages: [{ role: 'user', content: JSON.stringify({ actual: 'Llama Personal a la ficha de prueba.', items: [{ id: 'fixture', label: 'Anterior', domains: ['example.com'] }] }) }],
    tools: [], json: true, reasoning: 'off', maxTokens: 1400,
  })
  const original = structuredClone(request)
  const result = { decision: 'edit', edits: [{ itemId: 'fixture', label: 'Personal' }], quote: 'Llama Personal a la ficha de prueba.', reply: 'Propuesta lista.' }
  routes['https://api.openai.com/v1/responses'] = ({ json: body }) => {
    // The observed admission failure checks input; a JSON instruction elsewhere must not hide this regression.
    const texts = body.input.flatMap((item: any) => typeof item.content === 'string' ? [item.content] : Array.isArray(item.content) ? item.content.filter((part: any) => part.type === 'input_text').map((part: any) => part.text) : [])
    if (body.text?.format?.type === 'json_object' && !texts.some((text: string) => /\bjson\b/i.test(text))) {
      return json({ error: { message: "input must contain the word 'json' to use json_object format" } }, 400)
    }
    assert.equal(body.instructions, request.system)
    assert.deepEqual(body.text, { format: { type: 'json_object' } })
    assert.equal(body.input[0].role, 'developer')
    assert.deepEqual(body.input.slice(1), toInput(original.messages))
    assert.equal(body.tools, undefined)
    return sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }], usage: { input_tokens: 20, output_tokens: 10 } } }])
  }
  const events = await collect(chatgpt.chat(request, cfg))
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(done.finishReason, 'stop')
  assert.deepEqual(JSON.parse(done.message.content), result)
  assert.deepEqual(request, original, 'the directive is provider-local; the human request is not rewritten')
  assert.equal(calls.filter(c => c.url.endsWith('/responses')).length, 1)
})

test('JSON directive preserves images, encrypted reasoning, paired calls and ordinary chat bodies without mutating frozen history', () => {
  const request = baseReq({
    messages: [
      { role: 'user', content: 'Revisa esta ficha.', images: [{ mime: 'image/png', data: 'Zml4dHVyZQ==' }] },
      { role: 'assistant', content: 'Consulto la ficha.', meta: { openai_reasoning: [{ type: 'reasoning', id: 'fixture-rs', encrypted_content: 'FIXTURE', summary: [] }], openai_calls: { 'fixture-call': { name: 'vault_accounts', namespace: 'faro' } } }, toolCalls: [{ id: 'fixture-call', name: 'vault_accounts', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'fixture-call', toolName: 'vault_accounts', content: '{"accounts":[]}' },
    ],
  })
  const freeze = (value: any): any => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) } return value }
  const original = structuredClone(request)
  freeze(request)
  const ordinary = buildBody(request)
  assert.deepEqual(ordinary.input, toInput(original.messages))
  assert.equal(ordinary.text, undefined)
  const jsonRequest = freeze({ ...request, json: true })
  const first = buildBody(jsonRequest), second = buildBody(jsonRequest)
  assert.deepEqual(first, second, 'rebuilding a request does not accumulate format messages')
  const { input, text, ...rest } = first
  const { input: ordinaryInput, ...ordinaryRest } = ordinary
  assert.deepEqual(rest, ordinaryRest)
  assert.deepEqual((input as any[]).slice(1), ordinaryInput)
  assert.equal((input as any[])[0].role, 'developer')
  assert.match((input as any[])[0].content, /\bJSON\b/)
  assert.ok(!(input as any[]).some(item => item.role === 'system'))
  assert.deepEqual(text, { format: { type: 'json_object' } })
  assert.deepEqual(request, original)
  assert.deepEqual(buildBody({ ...request, json: false }), ordinary)
  const empty = buildBody(baseReq({ messages: [], tools: [], json: true }))
  assert.equal((empty.input as any[]).length, 1)
  assert.equal((empty.input as any[])[0].role, 'developer')
})

test('responses optional arguments: preserve real root and nested omissions instead of implicit strict normalization', () => {
  const ask = financeTools.find(t => t.name === 'finance_ask')!
  const request = baseReq({ tools: specs([vaultManage, ask]) })
  const original = structuredClone(request)
  const freeze = (value: any): any => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) } return value }
  freeze(request)
  const body = buildBody(request) as any
  const [vault, finance] = body.tools[0].tools
  for (const tool of [vault, finance]) assert.equal(tool.strict, false, `${tool.name}: Responses must not turn omitted optional fields into required ones`)
  assert.deepEqual(vault.parameters.required, [])
  assert.deepEqual(vault.parameters.properties.propuesta.items.required, ['id'])
  assert.deepEqual(finance.parameters.required, ['question', 'options'])
  assert.deepEqual(finance.parameters.properties.options.items.required, ['label'])
  assert.deepEqual(finance.parameters.properties.followUpOf.required, ['askId', 'answerAt'])
  assert.deepEqual(body.tools[0].tools.map((t: any) => t.parameters), original.tools.map(t => t.parameters))
  assert.deepEqual(body.input, toInput(original.messages))
  assert.equal(body.text, undefined)
  assert.deepEqual(request, original, 'the adapter does not rewrite schemas, descriptions, human messages or history')
})

test('responses optional arguments: a no-argument vault_edit survives the wire and the next history unchanged', async () => {
  const request = baseReq({ model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'Llama Prueba a mi ficha ficticia. Usa vault_edit sin parámetros.' }], tools: specs([vaultManage]) })
  const original = structuredClone(request)
  routes['https://api.openai.com/v1/responses'] = ({ json: body }) => {
    const tool = body.tools[0].tools[0]
    assert.equal(tool.name, 'vault_edit')
    assert.equal(tool.strict, false)
    assert.deepEqual(tool.parameters.required, [])
    return sse([{ type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'empty-vault', name: 'vault_edit', namespace: 'faro', arguments: '{}' }], usage: { input_tokens: 10, output_tokens: 2 } } }])
  }
  const events = await collect(chatgpt.chat(request, cfg))
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.deepEqual(done.message.toolCalls, [{ id: 'empty-vault', name: 'vault_edit', arguments: '{}' }])
  assert.deepEqual(parseToolArgs(done.message.toolCalls![0]!.arguments), { args: {} })
  assert.deepEqual(toInput([done.message])[0], { type: 'function_call', call_id: 'empty-vault', name: 'vault_edit', namespace: 'faro', arguments: '{}' })
  assert.deepEqual(request, original)
  assert.equal(calls.filter(c => c.url.endsWith('/responses')).length, 1)
})

test('responses optional arguments: finance can ask a new free-text question with no follow-up or option categories', async () => {
  const ask = financeTools.find(t => t.name === 'finance_ask')!
  const args = { question: '¿Qué compraste en la tienda de prueba?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }
  routes['https://api.openai.com/v1/responses'] = ({ json: body }) => {
    const tool = body.tools[0].tools[0]
    assert.equal(tool.strict, false)
    assert.deepEqual(tool.parameters.required, ['question', 'options'])
    assert.deepEqual(tool.parameters.properties.options.items.required, ['label'])
    return sse([{ type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'new-finance-ask', name: 'finance_ask', namespace: 'faro', arguments: JSON.stringify(args) }], usage: { input_tokens: 10, output_tokens: 2 } } }])
  }
  const events = await collect(chatgpt.chat(baseReq({ tools: specs([ask]) }), cfg))
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  const parsed = parseToolArgs(done.message.toolCalls![0]!.arguments)
  assert.ok('args' in parsed)
  assert.deepEqual(parsed.args, args)
  let received: unknown
  const result = await ask.run(parsed.args, { app: { financeReview: { ask: async (_ctx: unknown, value: unknown) => { received = value; return { status: 'pending', id: 'fixture-ask' } } } } } as any)
  assert.deepEqual(received, args, 'the real tool receives omission, not blank IDs, invented categories or null placeholders')
  assert.equal(result.endTurn, true)
  assert.equal(JSON.parse(result.content).status, 'pending')
})
