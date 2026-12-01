import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { cameraJpegOfSize } from './fixtures/camera-jpeg.ts'
import { textBesideKeys, maskProviderKeys } from '../../shared/provider-key.ts'
import { linkLabels, jsonObjectIn } from '../src/util.ts'
import { anthropic } from '../src/providers/anthropic.ts'
import { chatgpt, chatgptError } from '../src/providers/chatgpt.ts'
import { postWithRetry, connectFailed } from '../src/providers/http.ts'
import { ProviderError, type ChatRequest, type StreamEvent } from '../src/providers/types.ts'
import { MODEL_IMAGE_MAX_BYTES } from '../src/services/model-images.ts'
import { fitPicture, PICTURE_MAX_BYTES } from '../src/services/picture-fit.ts'
import { Media } from '../src/services/media.ts'
import { setLanguage } from '../src/i18n/index.ts'
import { friendlyProviderError, OVERSIZED_RESULT_CHARS } from '../src/agents/runtime.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Db } = await import('../src/db.ts')
const { createSecretStore } = await import('../src/secrets.ts')
const { ProviderService } = await import('../src/providers/service.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const req = (): ChatRequest => ({ model: 'm', system: 'fixture', messages: [{ role: 'user', content: 'hola' }], tools: [], reasoning: 'off', cacheKey: 'test', userId: 'test', maxTokens: 1000 })
const cfg = { apiKey: 'fake-key', baseUrl: 'https://fixture.invalid', extra: {} }
async function collect(stream: AsyncGenerator<StreamEvent>) { const all: StreamEvent[] = []; for await (const e of stream) all.push(e); return all }
const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })

for (const char of ['"', '*', '_', '[']) test(`C002: a pasted key beside 100k ${char} characters does not stall`, () => {
  const start = performance.now()
  const rest = textBesideKeys(`gsk_${'K'.repeat(40)} ${char.repeat(100_000)} fin`)
  assert.doesNotMatch(rest, /gsk_/)
  assert.match(rest, /fin$/)
  assert.ok(performance.now() - start < 1500)
})

test('C002: ordinary key labels and decorations still disappear', () => {
  assert.equal(textBesideKeys(`mi api key de groq es "gsk_${'K'.repeat(40)}"`), 'mi ')
})

test('C034: malformed Markdown is scanned once; speech still cleans before its existing length limit', async t => {
  const input = '['.repeat(1_000_000)
  const start = performance.now()
  assert.equal(linkLabels(input), input)
  assert.ok(performance.now() - start < 1500)
  assert.equal(linkLabels('antes [uno](https://a) [dos](x) final'), 'antes uno dos final')
  const sent: any[] = []
  t.mock.method(globalThis, 'fetch', async (_url: any, init: any) => { sent.push(JSON.parse(init.body)); return new Response('fake audio', { headers: { 'content-type': 'audio/mpeg' } }) })
  const media = new Media({ setting: (key: string, fallback: unknown) => key === 'voice' ? { tts: { engine: 'openai' }, stt: { engine: 'auto' } } : fallback } as any, { list: () => [{ id: 'openai', configured: true, enabled: true }], config: async () => cfg } as any)
  await media.speak(`\`\`\`${'x'.repeat(110_000)}\`\`\` Lee [esto](https://fixture.invalid).`)
  assert.equal(sent[0].input, 'Lee esto.')
  await media.speak(input)
  assert.equal(sent[1].input, '['.repeat(3500))
})

test('C010: fenced/prefaced objects parse, while malformed and non-object replies fail', () => {
  assert.deepEqual(jsonObjectIn('Here it is:\n```json\n{"decision":"none"}\n```'), { decision: 'none' })
  assert.deepEqual(jsonObjectIn('{"value":"braces } in strings"}'), { value: 'braces } in strings' })
  assert.throws(() => jsonObjectIn('not JSON'))
  assert.throws(() => jsonObjectIn('{"unfinished":'))
})

test('C067: full-window text and complete calls survive, unfinished tool JSON is not executed or replayed', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'La primera parte' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'complete', name: 'task_list' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'unfinished', name: 'task_list' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'not-stopped', name: 'task_list' } },
    { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } },
  ]))
  const result = (await collect(anthropic.chat(req(), cfg))).at(-1) as Extract<StreamEvent, { type: 'done' }>
  assert.equal(result.finishReason, 'model_context_window_exceeded')
  assert.equal(result.message.content, 'La primera parte')
  assert.deepEqual(result.message.toolCalls?.map(c => c.id), ['complete'])
  assert.doesNotMatch(JSON.stringify(result.message.meta), /unfinished|not-stopped/)
})

test('C067: runtime compacts before continuing a full window below its configured estimate; stored results remain whole', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-a4-window-'))
  const requests: ChatRequest[] = []
  const fake = { id: 'fake-a4-window', label: 'Fixture', auth: 'none' as const, defaultBaseUrl: 'https://fixture.invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'm', tools: true }], async *chat(r: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(r)
    yield { type: 'done', finishReason: requests.length === 1 ? 'model_context_window_exceeded' : 'stop', usage: { input: 10, output: 3, cachedInput: 0 }, message: { role: 'assistant', content: requests.length === 1 ? 'Primera ' : 'y segunda.' } }
  } }
  PROVIDERS.push(fake)
  const app = new App({ dataDir: dir })
  t.after(async () => { await app.stop(); PROVIDERS.splice(PROVIDERS.indexOf(fake), 1); rmSync(dir, { recursive: true, force: true }) })
  let compactions = 0
  t.mock.method(app.reflection, 'compact', async () => { compactions++ })
  t.mock.method(app.reflection, 'compactSoon', () => {})
  app.db.setSetting('context.budgetTokens', 1_000_000)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: fake.id, model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(agent.id), big = 'documento '.repeat(20_000)
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'doc', name: 'task_list', arguments: '{}' }] })
  app.conversations.add(c.id, { role: 'tool', content: big, toolCallId: 'doc', toolName: 'task_list' })
  app.runtime.send(c.id, { text: 'Resume', source: 'mac' })
  const deadline = Date.now() + 5000
  while (app.runtime.isRunning(c.id) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
  assert.equal(app.runtime.isRunning(c.id), false)
  assert.equal(compactions, 1)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].messages.find(m => m.role === 'tool')?.content, big)
  assert.ok(requests[1].messages.find(m => m.role === 'tool')!.content.length < OVERSIZED_RESULT_CHARS + 300)
  assert.equal(app.conversations.messages(c.id).find(m => m.role === 'tool')?.content, big)
  assert.equal(app.conversations.messages(c.id).at(-1)?.content, 'y segunda.')
})

test('C025: known connect failures release a metered call; ambiguous resets, midstream failures and aborts retain it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-a4-spend-')), db = new Db(dir), providers = new ProviderService(db, createSecretStore(dir))
  let code = 'ENOTFOUND', started = false, abort: AbortController | undefined
  const fake = { id: 'fake-a4-spend', label: 'Fixture', auth: 'none' as const, defaultBaseUrl: cfg.baseUrl, description: '', cacheStrategy: '', models: async () => [{ id: 'm', pricing: { input: 1, output: 10 } }], async *chat(r: ChatRequest): AsyncGenerator<StreamEvent> {
    if (started) { yield { type: 'text', delta: 'partial' }; throw new ProviderError('cut', undefined, true, 'stream_cut') }
    await postWithRetry(cfg.baseUrl, { headers: {}, body: '{}', signal: r.signal }, undefined, 1)
  } }
  PROVIDERS.push(fake)
  t.after(() => { PROVIDERS.splice(PROVIDERS.indexOf(fake), 1); db.close(); rmSync(dir, { recursive: true, force: true }) })
  t.mock.method(globalThis, 'fetch', async () => { abort?.abort(); throw new TypeError('fetch failed', { cause: Object.assign(new Error('synthetic'), { code }) }) })
  for (const c of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) {
    code = c
    await assert.rejects(collect(providers.get(fake.id).chat(req(), cfg)), (e: any) => e.code === 'no_connection')
    assert.equal(db.all('SELECT * FROM model_spend').length, 0)
  }
  code = 'ECONNRESET'
  await assert.rejects(collect(providers.get(fake.id).chat(req(), cfg)))
  started = true
  await assert.rejects(collect(providers.get(fake.id).chat(req(), cfg)))
  started = false; code = 'ENOTFOUND'; abort = new AbortController()
  await assert.rejects(collect(providers.get(fake.id).chat({ ...req(), signal: abort.signal }, cfg)))
  assert.deepEqual(db.all('SELECT state FROM model_spend').map(r => r.state), ['kept', 'kept', 'kept'])
  assert.ok(connectFailed(new AggregateError([Object.assign(new Error(), { code: 'ECONNREFUSED' }), Object.assign(new Error(), { code: 'ENETUNREACH' })])))
  assert.equal(connectFailed(new AggregateError([Object.assign(new Error(), { code: 'ECONNREFUSED' }), Object.assign(new Error(), { code: 'ECONNRESET' })])), false)
})

test('C025: a later HTTP refusal does not clear uncertainty about a previous attempt', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { if (++calls === 1) throw Object.assign(new Error('sent then reset'), { code: 'ECONNRESET' }); return new Response('bad', { status: 400 }) })
  await assert.rejects(postWithRetry(cfg.baseUrl, { headers: {}, body: '{}' }, undefined, 2), (e: any) => e.status === 400 && e.possiblyBilled === true)
})

test('C129: API-key Responses errors name OpenAI in both UI languages; quota is not retried and plan errors retain their wording', async t => {
  for (const language of ['es', 'en']) {
    setLanguage(language)
    const error = chatgptError(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key' } }, true)
    assert.equal(error.friendly, undefined)
    const words = friendlyProviderError(error, 'OpenAI', 'gpt-5')
    assert.match(words, /OpenAI/); assert.doesNotMatch(words, /ChatGPT|sesión/)
    if (language === 'en') assert.match(words, /key/)
  }
  setLanguage('es'); t.after(() => setLanguage('auto'))
  assert.match(chatgptError(401, { error: { message: 'bad' } }).friendly!, /sesión/)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'No credit' } }), { status: 429 }) })
  await assert.rejects(collect(chatgpt.chat(req(), { ...cfg, baseUrl: 'https://api.openai.com/v1', extra: { faroApiKey: true } })), (e: any) => e.code === 'insufficient_quota' && !e.retryable && !e.friendly)
  assert.equal(calls, 1)
  assert.equal(chatgptError(429, { error: { code: 'rate_limit_exceeded' } }, true).retryable, true)
})

test('C091: a 4.4 MB photo is resized before base64; the unchanged boundary itself fits 5 MiB', async () => {
  assert.equal(PICTURE_MAX_BYTES, MODEL_IMAGE_MAX_BYTES)
  assert.ok(Buffer.alloc(MODEL_IMAGE_MAX_BYTES).toString('base64').length <= 5_242_880)
  assert.ok(Buffer.alloc(MODEL_IMAGE_MAX_BYTES + 1).toString('base64').length > 5_242_880)
  let conversions = 0
  const jpeg = cameraJpegOfSize(3_000_000)
  const result = await fitPicture({ data: Buffer.alloc(4_400_000), mime: 'image/png' }, async (_input, output) => {
    conversions++
    writeFileSync(output, jpeg)
  })
  assert.equal(conversions, 1)
  assert.equal(result.mime, 'image/jpeg')
  assert.deepEqual(result.data, jpeg)
  assert.ok(result.data.toString('base64').length <= 5_242_880)
})


test('C025: the Responses adapter marks an offline API-key request as never connected after its retries', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) }) })
  await assert.rejects(collect(chatgpt.chat(req(), { ...cfg, baseUrl: 'https://api.openai.com/v1', extra: { faroApiKey: true } })), (e: any) => e.code === 'no_connection' && !e.friendly)
  assert.equal(calls, 4)
})

test('C129: a quota failure inside a Responses stream also keeps the API-key diagnosis', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse([{ type: 'response.failed', response: { error: { code: 'insufficient_quota', message: 'No credit' } } }]))
  await assert.rejects(collect(chatgpt.chat(req(), { ...cfg, baseUrl: 'https://api.openai.com/v1', extra: { faroApiKey: true } })), (e: any) => e.code === 'insufficient_quota' && !e.retryable && !e.friendly)
})

test('C002: unlimited spacing, label length and decorations keep their original key-only classification', async () => {
  const { keyHasCredentialBeside } = await import('../src/services/provider-key.ts')
  const key = `gsk_${'K'.repeat(40)}`
  const original = (text: string) => maskProviderKeys(text, () => '\u0000').replace(/(?:\b(?:api[ _-]?key|llave|clave|token|key)(?:\s+de\s+[\p{L}\p{N}._-]+)?["'`*_]*\s*(?:\bes\b|\bis\b|:|=)?\s*)?["'`«“*_]*\u0000["'`»”*_]*/giu, '')
  for (const text of [`mi api key es          ${key}`, `mi api key de ${'a'.repeat(65)} es ${key}`, `mi api key es ${'"'.repeat(9)}${key}${'"'.repeat(9)}`]) {
    assert.equal(textBesideKeys(text), original(text))
    assert.equal(keyHasCredentialBeside(text), false)
  }
  for (const label of ['key', 'api key', 'clave', 'token']) for (const provider of ['', ' de ____', ' de '+ 'p'.repeat(80)]) for (const quote of ['', "'", '*'.repeat(12)]) for (const space of ['', ' ', '\t'.repeat(20)]) for (const verb of ['', 'es', 'is', ':']) {
    const text = `mi ${label}${provider}${quote}${space}${verb}${space}${quote}${key}${quote} fin`
    assert.equal(textBesideKeys(text), original(text), JSON.stringify(text))
  }
  const start = performance.now()
  textBesideKeys(`key${' '.repeat(100_000)}wrong ${key}`)
  assert.ok(performance.now() - start < 1500, 'a failing label does not backtrack over whitespace')
})
