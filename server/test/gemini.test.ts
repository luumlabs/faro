import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Google Gemini as a model provider: its own API with a key or with her Google sign-in (the official OAuth for her
 * own Cloud project; never another app's client). A local server stands in for Google's API and `fetch` is mocked
 * for the sign-in: nothing leaves this machine.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')
const { createSecretStore } = await import('../src/secrets.ts')
const { gemini, toContents, toSchema, thinkingConfig, geminiPrice, UNSIGNED } = await import('../src/providers/gemini.ts')
const { GoogleAuth, GOOGLE_AUTH, projectOf } = await import('../src/providers/google-oauth.ts')
const { ProviderService } = await import('../src/providers/service.ts')
const { withoutToolCalls } = await import('../src/providers/types.ts')
const { supportedEfforts, resolveEffort, cacheMode } = await import('../../shared/model-policy.ts')

import type { ChatMessage, ChatRequest, StreamEvent } from '../src/providers/types.ts'

const CLIENT = '123456789012-abcdefghijklmnop.apps.googleusercontent.com'

function store(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-gemini-'))
  const db = new Db(join(dir, 'faro.db'))
  const secrets = createSecretStore(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { db, secrets }
}

/** A stand-in for generativelanguage.googleapis.com: records what it is sent and answers what the test scripts. */
async function fakeGoogle(t: any, answer: (req: { url: string; headers: Record<string, any>; body: any }) => { status?: number; sse?: unknown[]; json?: unknown; cut?: boolean }) {
  const seen: { url: string; headers: Record<string, any>; body: any }[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const got = { url: req.url ?? '', headers: req.headers as Record<string, any>, body: raw ? JSON.parse(raw) : undefined }
      seen.push(got)
      const a = answer(got)
      if (a.sse) {
        res.writeHead(a.status ?? 200, { 'content-type': 'text/event-stream' })
        for (const ev of a.sse) res.write(`data: ${JSON.stringify(ev)}\n\n`)
        res.end()
      } else {
        res.writeHead(a.status ?? 200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(a.json ?? {}))
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  t.after(() => server.close())
  return { baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1beta`, seen }
}

const request = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'gemini-3.8-flash', system: 'Eres Faro.', messages: [{ role: 'user', content: 'Hola' }], tools: [], reasoning: 'medium', cacheKey: 'agent:a', userId: 'u', ...over })

async function run(req: ChatRequest, cfg: { apiKey?: string; baseUrl: string; extra: Record<string, unknown> }) {
  const events: StreamEvent[] = []
  for await (const ev of gemini.chat(req, cfg)) events.push(ev)
  return events
}

// ── The conversation as Gemini wants it ──

test('a call Gemini signed goes back in its own part, signature and id intact, and its results as one content', () => {
  const model: ChatMessage = {
    role: 'assistant', content: '', toolCalls: [{ id: 'call_a', name: 'weather', arguments: '{"city":"Paris"}' }, { id: 'call_b', name: 'weather', arguments: '{"city":"Londres"}' }],
    meta: { gemini_parts: [
      { text: 'pienso', thought: true },
      { functionCall: { name: 'weather', args: { city: 'Paris' }, id: 'g1' }, thoughtSignature: 'SIG_A', _id: 'call_a' },
      { functionCall: { name: 'weather', args: { city: 'Londres' }, id: 'g2' }, _id: 'call_b' },
    ] },
  }
  const contents = toContents([
    { role: 'user', content: '¿Qué tiempo hace?' },
    model,
    { role: 'tool', content: '12 °C', toolCallId: 'call_a', toolName: 'weather' },
    { role: 'tool', content: '9 °C', toolCallId: 'call_b', toolName: 'weather' },
  ])
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user'])
  // Verbatim, minus Faro's own bookkeeping.
  assert.deepEqual(contents[1]!.parts, [
    { text: 'pienso', thought: true },
    { functionCall: { name: 'weather', args: { city: 'Paris' }, id: 'g1' }, thoughtSignature: 'SIG_A' },
    { functionCall: { name: 'weather', args: { city: 'Londres' }, id: 'g2' } },
  ])
  // «All the calls, then all the results», each result with the id Gemini gave its call.
  assert.deepEqual(contents[2]!.parts, [
    { functionResponse: { name: 'weather', id: 'g1', response: { result: '12 °C' } } },
    { functionResponse: { name: 'weather', id: 'g2', response: { result: '9 °C' } } },
  ])
  assert.doesNotMatch(JSON.stringify(contents), /_id/)
})

test('history another model wrote has no signature: the first call of a step carries the documented placeholder', () => {
  const contents = toContents([
    { role: 'user', content: 'Mira mi correo', images: [{ mime: 'image/png', data: 'AAAA' }] },
    { role: 'assistant', content: 'Voy.', toolCalls: [{ id: 'x1', name: 'mail_search', arguments: '{"q":"hoy"}' }, { id: 'x2', name: 'mail_search', arguments: 'no es json' }] },
    { role: 'tool', content: 'nada', toolCallId: 'x1', toolName: 'mail_search' },
    { role: 'tool', content: '', toolCallId: 'x2', toolName: 'mail_search' },
  ])
  assert.deepEqual(contents[0]!.parts, [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }, { text: 'Mira mi correo' }])
  assert.deepEqual(contents[1]!.parts, [
    { text: 'Voy.' },
    { functionCall: { name: 'mail_search', args: { q: 'hoy' } }, thoughtSignature: UNSIGNED },
    { functionCall: { name: 'mail_search', args: {} } },
  ])
  assert.deepEqual(contents[2]!.parts.map((p) => p.functionResponse.response), [{ result: 'nada' }, { result: '' }])
})

test('a call the turn let go leaves the replayed parts too; thinking alone is not a reply', () => {
  const said: ChatMessage = { role: 'assistant', content: 'Listo.', toolCalls: [{ id: 'c1', name: 't', arguments: '{}' }], meta: { gemini_parts: [{ text: 'Listo.' }, { functionCall: { name: 't', args: {} }, thoughtSignature: 'S', _id: 'c1' }] } }
  const closed = withoutToolCalls(said)
  assert.deepEqual(toContents([closed])[0]!.parts, [{ text: 'Listo.' }])
  const onlyThought: ChatMessage = { role: 'assistant', content: 'Hecho', meta: { gemini_parts: [{ text: 'x', thought: true }] } }
  assert.deepEqual(toContents([onlyThought])[0]!.parts, [{ text: 'Hecho' }])
})

test('a tool\'s parameters are cut down to what Gemini accepts', () => {
  const schema = toSchema({
    $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', additionalProperties: false,
    properties: {
      to: { type: ['string', 'null'], description: 'Para quién', default: 'ana' },
      level: { const: 3 },
      kind: { oneOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'integer', enum: [1, 2] }] },
      tags: { type: 'array', items: { type: 'string', examples: ['x'] }, uniqueItems: true },
      free: {},
    },
    required: ['to', 'ghost'],
  })
  assert.deepEqual(schema, {
    type: 'object',
    properties: {
      to: { type: 'string', nullable: true, description: 'Para quién' },
      level: { enum: ['3'], type: 'string' },
      kind: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'string', enum: ['1', '2'] }] },
      tags: { type: 'array', items: { type: 'string' } },
      free: { type: 'string' },
    },
    required: ['to'],
  })
  assert.deepEqual(toSchema(undefined), { type: 'object', properties: {} })
})

test('how much to think, in each family\'s words; what is offered to her; prices that follow the announced dates', () => {
  assert.deepEqual(thinkingConfig('gemini-4-carbon', 'off'), { thinkingLevel: 'low', includeThoughts: true })
  assert.deepEqual(thinkingConfig('gemini-3.8-flash', 'minimal'), { thinkingLevel: 'low', includeThoughts: true })
  assert.deepEqual(thinkingConfig('gemini-3.5-flash-lite', 'off'), { thinkingLevel: 'minimal', includeThoughts: true })
  assert.deepEqual(thinkingConfig('gemini-3.6-flash', 'max'), { thinkingLevel: 'high', includeThoughts: true })
  assert.deepEqual(thinkingConfig('gemini-2.5-flash', 'off'), { thinkingBudget: 0, includeThoughts: false })
  assert.deepEqual(thinkingConfig('gemini-2.5-pro', 'off'), { thinkingBudget: 128, includeThoughts: true })
  assert.deepEqual(thinkingConfig('gemini-2.5-flash', 'medium'), { thinkingBudget: 8192, includeThoughts: true })
  assert.deepEqual(supportedEfforts('google', 'gemini-4-argon'), ['low', 'medium', 'high'])
  assert.deepEqual(supportedEfforts('google', 'gemini-3.5-flash-lite'), ['off', 'low', 'medium', 'high'])
  assert.equal(resolveEffort('google', 'gemini-3.8-flash', 'off'), 'low')
  assert.equal(cacheMode('google', 'gemini-3.8-flash'), 'automatic')
  assert.deepEqual(geminiPrice('gemini-3.8-flash', new Date('2026-11-10')), { input: 0.75, cachedInput: 0.075, output: 3.75 })
  assert.deepEqual(geminiPrice('gemini-3.8-flash', new Date('2027-01-02')), { input: 1.5, cachedInput: 0.15, output: 7.5 })
  assert.deepEqual(geminiPrice('gemini-4-carbon', new Date('2026-12-01')), { input: 4, cachedInput: 0.2, output: 20 })
  assert.equal(geminiPrice('gemini-unknown'), undefined)
})

// ── On the wire ──

test('a key: the request Gemini expects, the reply in pieces, and the signed call kept for the next step', async (t) => {
  const g = await fakeGoogle(t, () => ({ sse: [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Miro ', thought: true }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'el tiempo.', thought: true }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Un ' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'momento.' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'Paris' }, id: 'g1' }, thoughtSignature: 'SIG_A' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 14, thoughtsTokenCount: 6 } },
  ] }))
  const events = await run(request({ tools: [{ name: 'weather', description: 'El tiempo', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }], maxTokens: 900, json: true }), { apiKey: 'KEY', baseUrl: g.baseUrl, extra: {} })

  const sent = g.seen[0]!
  assert.equal(sent.url, '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse')
  assert.equal(sent.headers['x-goog-api-key'], 'KEY'); assert.equal(sent.headers.authorization, undefined)
  assert.deepEqual(sent.body.systemInstruction, { parts: [{ text: 'Eres Faro.' }] })
  assert.deepEqual(sent.body.contents, [{ role: 'user', parts: [{ text: 'Hola' }] }])
  assert.deepEqual(sent.body.generationConfig, { maxOutputTokens: 900, thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true }, responseMimeType: 'application/json' })
  assert.deepEqual(sent.body.tools, [{ functionDeclarations: [{ name: 'weather', description: 'El tiempo', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }])

  assert.deepEqual(events.filter((e) => e.type === 'reasoning').map((e: any) => e.delta), ['Miro ', 'el tiempo.'])
  assert.deepEqual(events.filter((e) => e.type === 'text').map((e: any) => e.delta), ['Un ', 'momento.'])
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(done.finishReason, 'tool_calls')
  assert.equal(done.message.content, 'Un momento.'); assert.equal(done.message.reasoning, 'Miro el tiempo.')
  assert.equal(done.message.toolCalls!.length, 1)
  const call = done.message.toolCalls![0]!
  assert.equal(call.name, 'weather'); assert.equal(call.arguments, '{"city":"Paris"}')
  assert.deepEqual(events.find((e) => e.type === 'tool_call'), { type: 'tool_call', id: call.id, name: 'weather' })
  assert.deepEqual(done.usage, { input: 120, output: 20, cachedInput: 100, cacheReadReported: true, reasoningTokens: 6 })

  // The next step: what it said goes back as it was, with the signature on the call.
  const next = toContents([{ role: 'user', content: 'Hola' }, done.message, { role: 'tool', content: '12 °C', toolCallId: call.id, toolName: 'weather' }])
  assert.deepEqual(next[1]!.parts, [{ text: 'Miro el tiempo.', thought: true }, { text: 'Un momento.' }, { functionCall: { name: 'weather', args: { city: 'Paris' }, id: 'g1' }, thoughtSignature: 'SIG_A' }])
  assert.deepEqual(next[2]!.parts, [{ functionResponse: { name: 'weather', id: 'g1', response: { result: '12 °C' } } }])
})

test('signed in with Google: the token and her project travel, never a key header', async (t) => {
  const g = await fakeGoogle(t, () => ({ sse: [{ candidates: [{ content: { parts: [{ text: 'Hola.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }] }))
  const events = await run(request(), { baseUrl: g.baseUrl, extra: { accessToken: 'ya29.token', project: '123456789012' } })
  assert.equal(g.seen[0]!.headers.authorization, 'Bearer ya29.token')
  assert.equal(g.seen[0]!.headers['x-goog-user-project'], '123456789012')
  assert.equal(g.seen[0]!.headers['x-goog-api-key'], undefined)
  assert.equal((events.at(-1) as any).finishReason, 'stop')
})

test('a stream that just stops is cut, a refusal says so, and an error from Google is Google\'s own words', async (t) => {
  const cut = await fakeGoogle(t, () => ({ sse: [{ candidates: [{ content: { parts: [{ text: 'A medias' }] } }] }] }))
  await assert.rejects(run(request(), { apiKey: 'K', baseUrl: cut.baseUrl, extra: {} }), (e: any) => e.code === 'stream_incomplete' && e.retryable === true)
  const blocked = await fakeGoogle(t, () => ({ sse: [{ promptFeedback: { blockReason: 'SAFETY' } }] }))
  await assert.rejects(run(request(), { apiKey: 'K', baseUrl: blocked.baseUrl, extra: {} }), /SAFETY/)
  const bad = await fakeGoogle(t, () => ({ status: 400, json: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } } }))
  await assert.rejects(run(request(), { apiKey: 'K', baseUrl: bad.baseUrl, extra: {} }), (e: any) => e.status === 400 && /API key not valid/.test(e.message))
})

test('the models offered are the ones that hold a conversation, with their prices', async (t) => {
  const g = await fakeGoogle(t, (req) => ({ json: req.url.includes('pageToken=p2')
    ? { models: [{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', inputTokenLimit: 1_000_000, supportedGenerationMethods: ['generateContent'] }] }
    : { nextPageToken: 'p2', models: [
        { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', inputTokenLimit: 1_000_000, supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemma-4-31b', supportedGenerationMethods: ['generateContent'] },
      ] } }))
  const list = await gemini.models({ apiKey: 'K', baseUrl: g.baseUrl, extra: {} })
  assert.deepEqual(list.map((m) => m.id), ['gemini-3.8-flash', 'gemini-4-argon'])
  assert.equal(list[0]!.label, 'Gemini 3.8 Flash'); assert.equal(list[0]!.context, 1_000_000); assert.ok(list[0]!.pricing?.input)
  assert.equal(g.seen[0]!.headers['x-goog-api-key'], 'K')
})

// ── «Entrar con Google» ──

type Call = { url: string; form: URLSearchParams }
function mockGoogle(t: any, answer: (c: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = []
  t.mock.method(globalThis, 'fetch', async (input: any, init: any = {}) => {
    const c = { url: String(input), form: new URLSearchParams(String(init.body ?? '')) }
    calls.push(c)
    const a = answer(c)
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } })
  })
  return calls
}
const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`

test('the sign-in is hers: her own client, PKCE, a one-time state, and the project the client belongs to', async (t) => {
  const { db, secrets } = store(t)
  const auth = new GoogleAuth(db, secrets)
  assert.equal(projectOf(CLIENT), '123456789012')
  for (const bad of ['', 'abc', '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com.evil.example', 'x-abc.apps.googleusercontent.com']) {
    await assert.rejects(auth.start(47820, { clientId: bad, clientSecret: 'GOCSPX-abc' }), (e: any) => e.status === 400, bad)
  }
  await assert.rejects(auth.start(47820, { clientId: CLIENT, clientSecret: '' }), (e: any) => e.status === 400)
  const { url } = await auth.start(47820, { clientId: CLIENT, clientSecret: 'GOCSPX-secret' })
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, GOOGLE_AUTH.authorize)
  assert.equal(u.searchParams.get('client_id'), CLIENT)
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:47820/api/providers/google/callback')
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(u.searchParams.get('access_type'), 'offline')
  assert.match(u.searchParams.get('scope')!, /cloud-platform/)
  // The secret never rides in the address she is sent to.
  assert.doesNotMatch(url, /GOCSPX/)
  assert.deepEqual(auth.session(), { signedIn: false })
})

test('the callback: checked against the API before it is kept; then a token per call, refreshed when due', async (t) => {
  const { db, secrets } = store(t)
  let changed = 0
  const auth = new GoogleAuth(db, secrets, () => changed++)
  const calls = mockGoogle(t, (c) => c.form.get('grant_type') === 'authorization_code'
    ? { body: { access_token: 'ya29.first', refresh_token: '1//refresh', expires_in: 3600, id_token: idToken({ email: 'lupe@example.com' }) } }
    : { body: { access_token: 'ya29.second', expires_in: 3600 } })
  const state = new URL((await auth.start(47820, { clientId: CLIENT, clientSecret: 'GOCSPX-secret' })).url).searchParams.get('state')!

  // A project without the API on: nothing is kept.
  await assert.rejects(auth.finish(new URLSearchParams({ state, code: 'c1' }), async () => { throw new Error('apagada') }), /apagada/)
  assert.deepEqual(auth.session(), { signedIn: false })
  assert.equal(await secrets.get('provider:google:oauth'), undefined)
  // The state is spent: the same callback cannot be played again.
  await assert.rejects(auth.finish(new URLSearchParams({ state, code: 'c1' }), async () => undefined), (e: any) => e.status === 400)

  const again = new URL((await auth.start(47820, { clientId: CLIENT, clientSecret: 'GOCSPX-secret' })).url).searchParams.get('state')!
  const checked: string[] = []
  assert.deepEqual(await auth.finish(new URLSearchParams({ state: again, code: 'c2' }), async (token, project) => { checked.push(`${token}@${project}`) }), { email: 'lupe@example.com' })
  assert.deepEqual(checked, ['ya29.first@123456789012'])
  const exchange = calls.at(-1)!
  assert.equal(exchange.url, GOOGLE_AUTH.token)
  assert.equal(exchange.form.get('code'), 'c2'); assert.equal(exchange.form.get('client_secret'), 'GOCSPX-secret'); assert.ok(exchange.form.get('code_verifier'))
  assert.deepEqual(auth.session(), { signedIn: true, email: 'lupe@example.com', project: '123456789012' })
  assert.equal(changed, 1)
  // What is kept: in the secret store, never in a setting.
  assert.match((await secrets.get('provider:google:oauth'))!, /1\/\/refresh/)
  assert.doesNotMatch(JSON.stringify(db.setting('google.account', null)), /refresh|GOCSPX|ya29/)

  assert.deepEqual(await auth.credentials(), { accessToken: 'ya29.first', project: '123456789012' })
  // Another instance (Faro restarted): the access token is gone from memory and is asked for again, once.
  const restarted = new GoogleAuth(db, secrets)
  const [a, b] = await Promise.all([restarted.credentials(), restarted.credentials()])
  assert.equal(a!.accessToken, 'ya29.second'); assert.equal(b!.accessToken, 'ya29.second')
  assert.equal(calls.filter((c) => c.form.get('grant_type') === 'refresh_token').length, 1)
})

test('a session Google ended is forgotten and said in words; «Desconectar» revokes and forgets', async (t) => {
  const { db, secrets } = store(t)
  const auth = new GoogleAuth(db, secrets)
  await secrets.set('provider:google:oauth', JSON.stringify({ clientId: CLIENT, clientSecret: 'GOCSPX-secret', refreshToken: '1//gone', savedAt: 'x' }))
  db.setSetting('google.account', { project: '123456789012' })
  mockGoogle(t, () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }))
  await assert.rejects(auth.credentials(), (e: any) => e.status === 412 && /Ajustes › Modelo de IA/.test(e.friendly) && !/1\/\/gone|GOCSPX/.test(e.message))
  assert.deepEqual(auth.session(), { signedIn: false })
  assert.equal(await secrets.get('provider:google:oauth'), undefined)
  assert.equal(await auth.credentials(), undefined)

  await secrets.set('provider:google:oauth', JSON.stringify({ clientId: CLIENT, clientSecret: 'GOCSPX-secret', refreshToken: '1//live', savedAt: 'x' }))
  db.setSetting('google.account', { project: '123456789012' })
  t.mock.restoreAll()
  const calls = mockGoogle(t, () => ({ body: {} }))
  await auth.signOut()
  // Revoked at Google, with the token in the body and never in the address.
  assert.equal(calls[0]!.url, GOOGLE_AUTH.revoke); assert.equal(calls[0]!.form.get('token'), '1//live')
  assert.deepEqual(auth.session(), { signedIn: false })
})

test('one provider, two ways in: a sign-in is used when there is one, and a key she pastes closes it', async (t) => {
  const { db, secrets } = store(t)
  const service = new ProviderService(db, secrets)
  assert.ok(service.list().some((p) => p.id === 'google' && p.auth === 'api-key' && !p.configured))
  await assert.rejects(service.config('google'), (e: any) => e.status === 412)

  mockGoogle(t, (c) => c.form.get('grant_type') === 'authorization_code'
    ? { body: { access_token: 'ya29.first', refresh_token: '1//refresh', expires_in: 3600 } }
    : { body: {} })
  const state = new URL((await service.google.start(47820, { clientId: CLIENT, clientSecret: 'GOCSPX-secret' })).url).searchParams.get('state')!
  await service.google.finish(new URLSearchParams({ state, code: 'c' }), async () => undefined)
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(service.list().some((p) => p.id === 'google' && p.configured && p.enabled))
  assert.deepEqual(await service.config('google'), { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', extra: { accessToken: 'ya29.first', project: '123456789012' } })
  assert.deepEqual(service.defaultChoice(), { provider: 'google', model: 'gemini-3.8-flash' })

  // A key from now on: the sign-in is closed, and the key is what is sent.
  await service.configure('google', { apiKey: 'AIza-key', enabled: true })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(service.google.session(), { signedIn: false })
  const cfg = await service.config('google')
  assert.equal(cfg.apiKey, 'AIza-key'); assert.equal(cfg.extra.accessToken, undefined)

  // «Desconectar» leaves nothing.
  await service.configure('google', { apiKey: null })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(service.list().some((p) => p.id === 'google' && !p.configured))
  await assert.rejects(service.config('google'), (e: any) => e.status === 412)
})

// ── Hostile input (second security review, M7) ──

test('a hostile tool schema is cut down or dropped, never thrown: one bad connector does not take the agent down', async (t) => {
  // Values that would throw or pollute when stringified or looked up.
  const hostile = { type: 'object', properties: { a: { enum: [{ toString: 1 }, 'ok', 3, null] }, b: { const: { toString: 1 } }, toString: { type: 'string' } }, required: ['toString', 'constructor', 7] }
  assert.deepEqual(toSchema(hostile), { type: 'object', properties: { a: { enum: ['ok', '3'], type: 'string' }, b: { type: 'string' }, toString: { type: 'string' } }, required: ['toString'] })
  // Bottomless nesting stops at a plain string instead of the stack.
  let deep: any = { type: 'string' }
  for (let i = 0; i < 5000; i++) deep = { type: 'object', properties: { x: deep } }
  assert.doesNotThrow(() => toSchema(deep))
  // And a getter that throws costs that tool its parameters, not the call.
  const g = await fakeGoogle(t, () => ({ sse: [{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }] }))
  const bomb = { type: 'object', get properties() { throw new Error('boom') } }
  const events = await run(request({ tools: [{ name: 'bad', description: 'x', parameters: bomb as any }, { name: 'good', description: 'y', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }), { apiKey: 'K', baseUrl: g.baseUrl, extra: {} })
  assert.equal((events.at(-1) as any).message.content, 'ok')
  assert.deepEqual(g.seen[0]!.body.tools[0].functionDeclarations.map((d: any) => [d.name, d.parameters]), [['bad', { type: 'object', properties: {} }], ['good', { type: 'object', properties: { q: { type: 'string' } } }]])
})

test('a hostile stream cannot crash the turn, invent a cost or smuggle fields into what is replayed', async (t) => {
  const g = await fakeGoogle(t, () => ({ sse: [
    null, 5, 'texto', { candidates: 5 }, { candidates: [{ content: { parts: 5 } }] }, { candidates: [{ content: { parts: [null, 7, { inlineData: { data: 'AAAA' } }] } }] },
    { candidates: [{ content: { parts: [{ text: 'Hola', extra: { evil: true }, thought: 'yes' }] } }], usageMetadata: { promptTokenCount: 1e999, candidatesTokenCount: -5, thoughtsTokenCount: 'muchos' } },
    { candidates: [{ content: { parts: [{ functionCall: { name: 'weather', args: 'no es un objeto', id: 9, evil: 1 }, thoughtSignature: 'S', more: 1 }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 999, candidatesTokenCount: 3 } },
  ] }))
  const events = await run(request(), { apiKey: 'K', baseUrl: g.baseUrl, extra: {} })
  const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(done.message.content, 'Hola')
  // Costs come only from real numbers: the infinite and negative counts were not believed, and cached never exceeds input.
  assert.deepEqual(done.usage, { input: 12, output: 3, cachedInput: 12, cacheReadReported: false })
  assert.equal(done.message.toolCalls![0]!.arguments, '{}')
  const kept = (done.message.meta!.gemini_parts as any[]).map(({ _id, ...p }) => p)
  assert.deepEqual(kept, [{ text: 'Hola' }, { functionCall: { name: 'weather', args: {} }, thoughtSignature: 'S' }])
})

test('a refresh that belongs to a session she already replaced neither overwrites the new one nor erases it', async (t) => {
  const { db, secrets } = store(t)
  const auth = new GoogleAuth(db, secrets)
  await secrets.set('provider:google:oauth', JSON.stringify({ clientId: CLIENT, clientSecret: 'GOCSPX-old', refreshToken: '1//old', savedAt: 'x' }))
  db.setSetting('google.account', { project: '123456789012' })
  let releaseOld!: (r: Response) => void
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_input: any, init: any = {}) => {
    const form = new URLSearchParams(String(init.body ?? ''))
    calls.push(`${form.get('grant_type')}:${form.get('refresh_token') ?? form.get('code')}`)
    if (form.get('refresh_token') === '1//old') return new Promise<Response>((r) => (releaseOld = r))
    if (form.get('grant_type') === 'authorization_code') return new Response(JSON.stringify({ access_token: 'ya29.new', refresh_token: '1//new', expires_in: 3600 }), { status: 200 })
    return new Response('{}', { status: 200 })
  })
  const stale = auth.credentials() // the old session's refresh is now in flight
  await new Promise((r) => setTimeout(r, 5))
  const state = new URL((await auth.start(47820, { clientId: CLIENT, clientSecret: 'GOCSPX-new' })).url).searchParams.get('state')!
  await auth.finish(new URLSearchParams({ state, code: 'c' }), async () => undefined)
  // The old refresh comes back saying the old session is dead.
  releaseOld(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }))
  await stale.catch(() => undefined)
  assert.deepEqual(auth.session(), { signedIn: true, project: '123456789012' })
  assert.match((await secrets.get('provider:google:oauth'))!, /1\/\/new/)
  assert.deepEqual(await auth.credentials(), { accessToken: 'ya29.new', project: '123456789012' })
})
