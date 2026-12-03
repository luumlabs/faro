import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The prompt cache, provider by provider (docs/cache-por-proveedor.md): what a hit needs is that the start of a
 * request is byte-identical to the one before it, that each provider gets the parameter that routes or marks its
 * cache, and that the cached tokens it reports are read and charged at its cached rate.
 *
 * A local server stands in for every provider and records what it is sent; nothing leaves this machine and no key
 * is used. A real turn runs through the agent loop with a scripted model, and each request the loop built is then
 * sent through every adapter, so what is compared is the body each provider would receive.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS, providerById } = await import('../src/providers/catalog.ts')
const { usageFrom } = await import('../src/providers/openai-compat.ts')
const { buildBody } = await import('../src/providers/chatgpt.ts')
const { geminiPrice } = await import('../src/providers/gemini.ts')
const { costOf, seedPrice, catalogPrice } = await import('../src/providers/prices.ts')
const { cacheTtlMs } = await import('../src/memory/snapshot.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { cacheMode } = await import('../../shared/model-policy.ts')

import type { ChatRequest, StreamEvent, Usage } from '../src/providers/types.ts'

// ── The stand-in for every provider ──

type Seen = { path: string; headers: Record<string, any>; body: any }
const seen: Seen[] = []
/** What the stand-in reports as usage, by the first segment of the path (the provider id). */
const reports: Record<string, any> = {}
/** What it lists as models, by provider id. */
const lists: Record<string, any> = {
  venice: { data: [{ id: 'claude-opus-4-5', model_spec: { name: 'Claude', capabilities: { supportsFunctionCalling: true }, pricing: { input: { usd: 6 }, output: { usd: 30 }, cache_input: { usd: 0.6 }, cache_write: { usd: 7.5 } } } }] },
  openrouter: { data: [{ id: 'anthropic/claude-sonnet-5', name: 'Claude', pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000002', input_cache_write: '0.0000025' } }] },
}
const sse = (events: unknown[], named = false) => events.map((ev: any) => `${named ? `event: ${ev.type}\n` : ''}data: ${typeof ev === 'string' ? ev : JSON.stringify(ev)}\n\n`).join('')

const server = createServer((req, res) => {
  // Decoded as one text: a request of 150 kB arrives in pieces, and a piece may end in the middle of a letter.
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const path = req.url ?? ''
    const who = path.split('/')[1] ?? ''
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end(JSON.stringify(lists[who] ?? { data: [] }))
    }
    seen.push({ path, headers: req.headers as Record<string, any>, body: JSON.parse(raw) })
    const report = reports[who]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (path.endsWith('/v1/messages')) {
      res.end(sse(Array.isArray(report) ? report : [
        { type: 'message_start', message: { usage: report ?? { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } },
        { type: 'message_stop' },
      ], true))
    } else if (path.includes(':streamGenerateContent')) {
      res.end(sse(Array.isArray(report) ? report : [{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: report ?? { promptTokenCount: 5, candidatesTokenCount: 1 } }]))
    } else {
      // Chat Completions: the usage rides alone in the last chunk before [DONE], as DeepSeek and OpenRouter send it.
      const frames = Array.isArray(report) ? report : [{ choices: [], usage: report ?? { prompt_tokens: 5, completion_tokens: 1 } }]
      res.end(sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, ...frames, '[DONE]']))
    }
  })
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
const origin = `http://127.0.0.1:${(server.address() as any).port}`
after(() => server.close())
const cfgOf = (provider: string) => ({ apiKey: 'test-key', baseUrl: `${origin}/${provider}`, extra: {} })

/** The request as `provider` would receive it for `model`, and the usage its adapter read from the answer. */
async function wire(provider: string, model: string, req: ChatRequest): Promise<Seen & { usage: Usage }> {
  let usage: Usage | undefined
  const { signal: _s, onRetry: _r, beforeSend: _b, ...plain } = req
  for await (const ev of providerById(provider)!.chat({ ...plain, model, reasoning: 'high' }, cfgOf(provider))) if (ev.type === 'done') usage = ev.usage
  return { ...seen.at(-1)!, usage: usage! }
}

// ── A scripted model behind the real agent loop ──

type Reply = { text?: string; reasoning?: string; calls?: { name: string; args: unknown }[] }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let n = 0
PROVIDERS.push({
  id: 'fake-cache',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push({ ...req, messages: [...req.messages] })
    const r = script(req)
    const k = ++n
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', reasoning: r.reasoning, toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-cache-'))
  dirs.push(dir)
  requests.length = 0
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-cache', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-cache', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { provider: 'fake-cache', model: 'm', reasoning: 'off' } as any)
  return { app, agent: app.agents.get(agent.id) }
}

/**
 * One conversation, two turns: a tool loop of two steps whose second step closes the turn (endTurn), the closing
 * reply, and then a new message from her. Four requests, each one the previous one plus what happened since.
 */
async function conversation() {
  const { app, agent } = setup()
  const tool = coreTools.find((t) => t.name === 'task_list')!
  const original = tool.run
  let runs = 0
  ;(tool as any).run = async () => (++runs === 1 ? { content: 'No hay tareas programadas.' } : { content: 'Le pasé el control. Termina con una frase.', endTurn: true })
  try {
    const c = app.conversations.create(agent.id)
    script = (req) => (req.toolChoice === 'none' || requests.length === 4 ? { text: 'Hecho.' } : { text: 'Miro tus tareas.', reasoning: 'Primero la lista.', calls: [{ name: 'task_list', args: {} }] })
    await app.runtime.turn(c.id, { text: 'Revisa mis tareas', source: 'mac' }, { depth: 0 })
    await app.runtime.turn(c.id, { text: '¿Y mañana?', source: 'mac' }, { depth: 0 })
  } finally {
    ;(tool as any).run = original
  }
  assert.equal(requests.length, 4)
  return { app, agent, requests: [...requests] }
}

// ── What each provider is sent ──

type Shape = 'chat' | 'anthropic' | 'gemini' | 'responses'
const WIRES: { name: string; provider: string; model: string; shape: Shape }[] = [
  { name: 'DeepSeek', provider: 'deepseek', model: 'deepseek-flash', shape: 'chat' },
  { name: 'Venice', provider: 'venice', model: 'claude-opus-4-5', shape: 'chat' },
  { name: 'OpenRouter → DeepSeek', provider: 'openrouter', model: 'deepseek/deepseek-chat', shape: 'chat' },
  { name: 'OpenRouter → Claude', provider: 'openrouter', model: 'anthropic/claude-sonnet-5', shape: 'chat' },
  { name: 'OpenRouter → Gemini', provider: 'openrouter', model: 'google/gemini-3.8-flash', shape: 'chat' },
  { name: 'OpenRouter → Qwen', provider: 'openrouter', model: 'qwen/qwen3-max', shape: 'chat' },
  { name: 'OpenCode', provider: 'opencode', model: 'deepseek-v4.1-flash', shape: 'chat' },
  { name: 'OpenAI (Chat Completions)', provider: 'openai', model: 'gpt-4.1', shape: 'chat' },
  { name: 'xAI', provider: 'xai', model: 'grok-4.7', shape: 'chat' },
  { name: 'Groq', provider: 'groq', model: 'openai/gpt-oss-120b', shape: 'chat' },
  { name: 'local', provider: 'local', model: 'llama', shape: 'chat' },
  { name: 'Anthropic', provider: 'anthropic', model: 'claude-sonnet-5', shape: 'anthropic' },
  { name: 'Gemini', provider: 'google', model: 'gemini-3.8-flash', shape: 'gemini' },
]

/**
 * A breakpoint marks where to cache; it is not part of what is cached, and the last one moves with the conversation.
 * In Chat Completions a marked message carries its text as one text part instead of a plain string: the same text.
 */
function unmarked(v: any): any {
  if (Array.isArray(v)) return v.map(unmarked)
  if (!v || typeof v !== 'object') return v
  const out = Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cache_control').map(([k, x]) => [k, unmarked(x)]))
  if (typeof out.role === 'string' && Array.isArray(out.content) && out.content.length === 1 && out.content[0]?.type === 'text' && Object.keys(out.content[0]).length === 2) out.content = out.content[0].text
  return out
}

/**
 * A body as the provider reads it for its cache: `head` is everything before the conversation (tools, system prompt
 * and the request's settings) and `items` the conversation, piece by piece, in order. Whether tools may be called
 * (tool_choice, toolConfig) is left out of the head: it is compared apart, where a turn closes.
 */
function parts(shape: Shape, body: any): { head: string; items: string[] } {
  if (shape === 'anthropic') {
    const { messages, ...head } = body
    return { head: JSON.stringify(head), items: messages.flatMap((m: any) => m.content.map((b: any) => `${m.role} ${JSON.stringify(unmarked(b))}`)) }
  }
  if (shape === 'gemini') {
    const { contents, toolConfig: _t, ...head } = body
    return { head: JSON.stringify(head), items: contents.flatMap((c: any) => c.parts.map((p: any) => `${c.role} ${JSON.stringify(p)}`)) }
  }
  if (shape === 'responses') {
    const { input, tool_choice: _t, ...head } = body
    return { head: JSON.stringify(head), items: input.map((i: any) => JSON.stringify(i)) }
  }
  const { messages, tool_choice: _t, ...head } = body
  return { head: JSON.stringify(head) + JSON.stringify(messages[0]), items: messages.slice(1).map((m: any) => JSON.stringify(unmarked(m))) }
}

const marks = (body: unknown) => JSON.stringify(body).split('"cache_control"').length - 1

test('one conversation: every request is the one before it plus what happened since, in each provider’s own shape', async () => {
  const { app, requests } = await conversation()
  try {
    // As the loop built them: same system prompt, same tools (also when the turn closes), history only appended.
    for (let i = 1; i < requests.length; i++) {
      const [a, b] = [requests[i - 1]!, requests[i]!]
      assert.equal(b.system, a.system, `request ${i + 1}: the system prompt did not change`)
      assert.equal(JSON.stringify(b.tools), JSON.stringify(a.tools), `request ${i + 1}: the tools did not change`)
      assert.equal(b.cacheKey, a.cacheKey)
      assert.ok(b.messages.length > a.messages.length)
      a.messages.forEach((m, k) => assert.equal(JSON.stringify(b.messages[k]), JSON.stringify(m), `request ${i + 1}: message ${k} is the one already sent`))
    }
    assert.ok(requests[0]!.tools.length > 0)
    assert.deepEqual(requests.map((r) => r.toolChoice), [undefined, undefined, 'none', undefined], 'only the closing reply may not call tools')
    assert.match(requests[0]!.messages[0]!.content, /<contexto>\nAhora: /, 'the time of the turn rides in her message, stored with it')
    assert.doesNotMatch(requests[0]!.system, /Ahora: |\d{1,2}:\d{2}/, 'and never in the system prompt')

    // As each provider receives them.
    for (const w of WIRES) {
      const sent = []
      for (const r of requests) sent.push(await wire(w.provider, w.model, r))
      const bodies = sent.map((s) => parts(w.shape, s.body))
      for (let i = 1; i < bodies.length; i++) {
        const [a, b] = [bodies[i - 1]!, bodies[i]!]
        assert.equal(b.head, a.head, `${w.name}, request ${i + 1}: tools, system prompt and settings are byte-identical`)
        assert.ok(b.items.length > a.items.length, `${w.name}, request ${i + 1}: the conversation grew`)
        assert.deepEqual(b.items.slice(0, a.items.length), a.items, `${w.name}, request ${i + 1}: what was sent before is sent again exactly`)
      }
      // The closing reply keeps the tool list; only the permission to call changes, where the provider has one.
      const [, step, closing] = sent
      if (w.shape === 'chat') {
        assert.equal(JSON.stringify(closing!.body.tools), JSON.stringify(step!.body.tools), `${w.name}: the closing reply keeps its tools`)
        assert.equal(step!.body.tool_choice, 'auto')
        assert.equal(closing!.body.tool_choice, 'none')
        assert.ok(closing!.body.messages.some((m: any) => m.role === 'tool'), `${w.name}: past calls stay calls, not prose`)
      } else if (w.shape === 'gemini') {
        assert.equal(step!.body.toolConfig, undefined)
        assert.deepEqual(closing!.body.toolConfig, { functionCallingConfig: { mode: 'NONE' } })
      } else {
        // Anthropic: a different tool_choice would invalidate the cached messages, so it is not sent at all.
        assert.equal(closing!.body.tool_choice, undefined)
        assert.equal(JSON.stringify(closing!.body.tools), JSON.stringify(step!.body.tools))
      }
    }

    // OpenAI and ChatGPT through the Responses API.
    const responses = requests.map((r) => buildBody({ ...r, model: 'gpt-5.5', reasoning: 'high' }))
    const bodies = responses.map((b) => parts('responses', b))
    for (let i = 1; i < bodies.length; i++) {
      assert.equal(bodies[i]!.head, bodies[i - 1]!.head, `Responses, request ${i + 1}: instructions, tools and settings are byte-identical`)
      assert.deepEqual(bodies[i]!.items.slice(0, bodies[i - 1]!.items.length), bodies[i - 1]!.items, `Responses, request ${i + 1}`)
    }
    assert.deepEqual(responses.map((b) => b.tool_choice), ['auto', 'auto', 'none', 'auto'])
  } finally {
    app.db.close()
  }
})

test('each provider gets the cache parameter it documents, and none it does not', async () => {
  const { app, agent, requests } = await conversation()
  try {
    // The second request: mid tool loop, so the newest message is a tool result, not hers.
    const req = requests[1]!
    assert.equal(req.cacheKey, `agent:${agent.id}`, 'one key per agent: its conversations share tools and system prompt')
    const key = req.cacheKey.replace(/[^A-Za-z0-9_-]/g, '_')
    const sent: Record<string, Awaited<ReturnType<typeof wire>>> = {}
    for (const w of WIRES) sent[w.name] = await wire(w.provider, w.model, req)
    const text = (name: string) => JSON.stringify(sent[name]!.body)

    // DeepSeek: automatic, by prefix. `user_id` isolates this install's cache; there is no cache key to send.
    assert.equal(sent.DeepSeek!.body.user_id, req.userId.replace(/[^A-Za-z0-9_-]/g, ''))
    assert.equal(marks(sent.DeepSeek!.body), 0)
    for (const field of ['prompt_cache_key', 'session_id', 'cache_control']) assert.equal(sent.DeepSeek!.body[field], undefined, `DeepSeek gets no ${field}`)
    assert.ok(sent.DeepSeek!.body.messages.some((m: any) => m.role === 'assistant' && m.reasoning_content === 'Primero la lista.'), 'its own reasoning goes back as it came')

    // Venice: the key routes to the warm server; its own system prompt stays out; on Claude it marks the cache itself.
    assert.equal(sent.Venice!.body.prompt_cache_key, req.cacheKey)
    assert.equal(sent.Venice!.body.venice_parameters.include_venice_system_prompt, false)
    assert.equal(marks(sent.Venice!.body), 0)

    // OpenRouter: every request names its session, so the agent stays on the upstream that holds its cache.
    for (const name of ['OpenRouter → DeepSeek', 'OpenRouter → Claude', 'OpenRouter → Gemini', 'OpenRouter → Qwen']) {
      assert.equal(sent[name]!.body.session_id, key, `${name}: session_id`)
      assert.ok(key.length <= 256)
      assert.equal(sent[name]!.body.usage, undefined, `${name}: the deprecated usage flag is gone`)
    }
    // Upstreams that cache by themselves get no breakpoint: on Gemini one would open a paid explicit cache.
    assert.equal(marks(sent['OpenRouter → DeepSeek']!.body), 0)
    assert.equal(marks(sent['OpenRouter → Gemini']!.body), 0)
    // Claude: the system prompt, her newest message, and one top-level mark that OpenRouter moves to the last block
    // of the request (here a tool result, which a mark on her message alone would leave out of the cache).
    const claude = sent['OpenRouter → Claude']!.body
    assert.deepEqual(claude.cache_control, { type: 'ephemeral' })
    assert.deepEqual(claude.messages[0].content.at(-1).cache_control, { type: 'ephemeral' })
    assert.deepEqual(claude.messages.findLast((m: any) => m.role === 'user').content.at(-1).cache_control, { type: 'ephemeral' })
    assert.equal(marks(claude), 3, 'three breakpoints, under the limit of four')
    assert.equal(claude.messages.at(-1).role, 'tool')
    assert.equal(marks(claude.messages.slice(1)), 1, 'no mark is left behind on an older message')
    // Qwen (Alibaba) takes marks on blocks only: the system prompt and her newest message.
    const qwen = sent['OpenRouter → Qwen']!.body
    assert.equal(qwen.cache_control, undefined)
    assert.deepEqual(qwen.messages[0].content.at(-1).cache_control, { type: 'ephemeral' })
    assert.deepEqual(qwen.messages.findLast((m: any) => m.role === 'user').content.at(-1).cache_control, { type: 'ephemeral' })
    assert.equal(marks(qwen), 2)

    // OpenAI-style keys.
    assert.equal(sent.OpenCode!.body.prompt_cache_key, req.cacheKey)
    assert.equal(sent['OpenAI (Chat Completions)']!.body.prompt_cache_key, req.cacheKey)
    const responses = buildBody({ ...req, model: 'gpt-5.5' })
    assert.equal(responses.prompt_cache_key, req.cacheKey)
    assert.equal(responses.store, false)
    assert.equal(responses.prompt_cache_retention, undefined, 'the ChatGPT plan route rejects it')

    // xAI: the cache lives in one server, and the header is what routes a Chat Completions request back to it.
    assert.equal(sent.xAI!.headers['x-grok-conv-id'], key)
    assert.match(sent.xAI!.headers['x-grok-conv-id'], /^[A-Za-z0-9_-]+$/)
    assert.ok(sent.xAI!.body.messages.some((m: any) => m.role === 'assistant' && m.reasoning_content === 'Primero la lista.'), 'reasoning goes back, or the prefix no longer matches')
    for (const name of ['DeepSeek', 'Venice', 'Groq', 'OpenCode', 'local']) assert.equal(sent[name]!.headers['x-grok-conv-id'], undefined)

    // Groq and a local server: nothing to send; the prefix is all there is.
    for (const name of ['Groq', 'local']) {
      assert.doesNotMatch(text(name), /cache_control|prompt_cache_key|session_id|user_id/, `${name} gets no cache parameter`)
    }

    // Anthropic: tools → system → messages, a breakpoint at the end of each, never more than four.
    const anthropic = sent.Anthropic!.body
    assert.deepEqual(anthropic.tools.at(-1).cache_control, { type: 'ephemeral' })
    assert.equal(marks(anthropic.tools), 1)
    assert.deepEqual(anthropic.system.at(-1).cache_control, { type: 'ephemeral' })
    const last = anthropic.messages.at(-1)
    assert.equal(last.content.at(-1).type, 'tool_result', 'in a tool loop the end of the stable history is a tool result')
    assert.deepEqual(last.content.at(-1).cache_control, { type: 'ephemeral' })
    assert.equal(marks(anthropic), 3)
    assert.ok(marks(anthropic) <= 4)

    // Gemini: implicit. System instruction and declarations first, the same every time; nothing else to set.
    const gemini = sent.Gemini!.body
    assert.equal(gemini.systemInstruction.parts[0].text, req.system)
    assert.equal(gemini.tools[0].functionDeclarations.length, req.tools.length)
    assert.equal(gemini.cachedContent, undefined)
    assert.equal(marks(gemini), 0)
  } finally {
    app.db.close()
  }
})

test('a local server closes a turn without the tool list: it may not know tool_choice', async () => {
  const { app, agent } = setup()
  try {
    await app.providers.configure('local', { baseUrl: `${origin}/local`, enabled: true })
    app.agents.update(agent.id, { provider: 'local', model: 'llama', reasoning: 'off' } as any)
    const c = app.conversations.create(agent.id)
    await app.runtime.turn(c.id, { text: 'Cierra aquí', source: 'mac' }, { depth: 0, endTurn: true })
    const sent = seen.at(-1)!
    assert.equal(sent.path, '/local/chat/completions')
    assert.equal(sent.body.tools, undefined)
    assert.equal(sent.body.tool_choice, undefined)
    assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'ok')
  } finally {
    app.db.close()
  }
})

test('cacheMode says who needs breakpoints, and the frozen memory waits as long as each cache lives', () => {
  assert.equal(cacheMode('anthropic', 'claude-sonnet-5'), 'explicit')
  assert.equal(cacheMode('openrouter', 'anthropic/claude-fable-5-2'), 'explicit')
  assert.equal(cacheMode('openrouter', 'qwen/qwen3-max'), 'explicit')
  assert.equal(cacheMode('openrouter', 'deepseek/deepseek-v3.2'), 'explicit')
  assert.equal(cacheMode('openrouter', 'qwen/qwen3.5-plus-02-15'), 'dependent', 'a snapshot endpoint does not take them')
  assert.equal(cacheMode('openrouter', 'google/gemini-3.8-flash'), 'dependent', 'Gemini caches implicitly: no breakpoint')
  assert.equal(cacheMode('openrouter', 'deepseek/deepseek-chat'), 'dependent')
  for (const p of ['deepseek', 'openai', 'chatgpt', 'xai', 'google']) assert.equal(cacheMode(p, 'x'), 'automatic')
  for (const p of ['venice', 'opencode', 'groq']) assert.equal(cacheMode(p, 'x'), 'dependent')
  assert.equal(cacheMode('local', 'llama'), 'local')
  // Minutes of silence after which a provider's cache is gone anyway (memory/snapshot.ts).
  const minutes = (p: string) => cacheTtlMs(p) / 60_000
  assert.equal(minutes('anthropic'), 5)
  assert.equal(minutes('google'), 5)
  assert.ok(minutes('deepseek') >= 180, 'DeepSeek keeps an unused cache for hours')
  assert.equal(minutes('groq'), 120)
  assert.equal(minutes('openai'), minutes('chatgpt'))
})

// ── What each provider reports, and what it costs ──

const near = (a: number | undefined, b: number, what: string) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${what}: ${a} ≠ ${b}`)

test('usage dialects: cache reads and writes are found wherever each provider puts them', () => {
  // DeepSeek, its own fields (and OpenAI's alongside).
  assert.deepEqual(pick(usageFrom({ prompt_tokens: 10_000, completion_tokens: 100, prompt_cache_hit_tokens: 9000, prompt_cache_miss_tokens: 1000, prompt_tokens_details: { cached_tokens: 9000 } })), { input: 10_000, cachedInput: 9000, cacheWrite: undefined, output: 100 })
  // OpenAI, xAI, Groq, OpenCode.
  assert.deepEqual(pick(usageFrom({ prompt_tokens: 4641, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 4608 } })), { input: 4641, cachedInput: 4608, cacheWrite: undefined, output: 10 })
  // OpenRouter: writes apart, and the cost it charged.
  const or = usageFrom({ prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 1500 }, cost: 0.0123 })
  assert.deepEqual(pick(or), { input: 10_000, cachedInput: 8000, cacheWrite: 1500, output: 100 })
  assert.equal(or.costUsd, 0.0123)
  // With her own upstream key there, `cost` is only OpenRouter's fee: the upstream's charge is added.
  near(usageFrom({ prompt_tokens: 10, completion_tokens: 1, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } }).costUsd, 0.021, 'BYOK')
  assert.equal(usageFrom({ prompt_tokens: 10, completion_tokens: 1, cost: 0.001, cost_details: { upstream_inference_cost: 0.02 } }).costUsd, 0.001, 'not BYOK: the cost already includes it')
  // Venice names the write like Anthropic does.
  assert.deepEqual(pick(usageFrom({ prompt_tokens: 5500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 5000, cache_creation_input_tokens: 300 } })), { input: 5500, cachedInput: 5000, cacheWrite: 300, output: 20 })
  // Anthropic's own counting passed through by a gateway: input_tokens leaves the cached ones out.
  assert.deepEqual(pick(usageFrom({ input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 9000, cache_creation_input_tokens: 800 })), { input: 9850, cachedInput: 9000, cacheWrite: 800, output: 100 })
  // No cache at all is zero, not unknown.
  assert.deepEqual(pick(usageFrom({ prompt_tokens: 7, completion_tokens: 3 })), { input: 7, cachedInput: 0, cacheWrite: undefined, output: 3 })
})
const pick = (u: Usage) => ({ input: u.input, cachedInput: u.cachedInput, cacheWrite: u.cacheWrite, output: u.output })

test('streaming: each adapter reads the cached tokens its provider reports, and they are charged at its cached rate', async (t) => {
  const req: ChatRequest = { model: 'x', system: 'Eres Faro.', messages: [{ role: 'user', content: 'Hola' }], tools: [], reasoning: 'off', cacheKey: 'agent:a', userId: 'u' }
  t.after(() => Object.keys(reports).forEach((k) => delete reports[k]))

  // DeepSeek direct: a hit costs a fiftieth of a miss.
  reports.deepseek = { prompt_tokens: 10_000, completion_tokens: 100, prompt_cache_hit_tokens: 9000, prompt_cache_miss_tokens: 1000 }
  const deepseek = (await wire('deepseek', 'deepseek-flash', req)).usage
  assert.equal(deepseek.cachedInput, 9000)
  near(costOf(deepseek, seedPrice('deepseek', 'deepseek-flash')!), (1000 * 0.3 + 9000 * 0.006 + 100 * 1.2) / 1e6, 'DeepSeek')

  // The same family through OpenCode is charged at OpenCode's rate, not DeepSeek's.
  reports.opencode = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 9000 } }
  const opencode = (await wire('opencode', 'deepseek-v4-pro', req)).usage
  assert.equal(opencode.cachedInput, 9000)
  const gateway = seedPrice('opencode', 'deepseek-v4-pro')!
  assert.notEqual(gateway.cachedInput, seedPrice('deepseek', 'deepseek-v4-pro')!.cachedInput)
  near(costOf(opencode, gateway), (1000 * 1.74 + 9000 * 0.145 + 100 * 3.48) / 1e6, 'OpenCode')
  for (const model of ['deepseek-v4.1-flash', 'kimi-k2.6', 'glm-5.3', 'claude-sonnet-5', 'gpt-5.5', 'gemini-3.8-flash']) {
    const p = seedPrice('opencode', model)
    assert.ok(p && p.cachedInput !== undefined && p.cachedInput < p.input, `OpenCode ${model} has a cached price below its input price`)
  }

  // OpenRouter: what it says it charged is the cost; the catalog carries read and write prices for the estimate.
  reports.openrouter = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 1500 }, cost: 0.0042 }
  const openrouter = (await wire('openrouter', 'anthropic/claude-sonnet-5', req)).usage
  assert.deepEqual(pick(openrouter), { input: 10_000, cachedInput: 8000, cacheWrite: 1500, output: 100 })
  assert.equal(openrouter.costUsd, 0.0042)
  const listed = (await providerById('openrouter')!.models(cfgOf('openrouter'))).find((m) => m.id === 'anthropic/claude-sonnet-5')!
  near(listed.pricing!.cachedInput, 0.2, 'OpenRouter cached price')
  near(listed.pricing!.cacheWrite, 2.5, 'OpenRouter cache write price')

  // Venice: the catalog's own cached and cache-write prices (Claude writes cost more than input).
  reports.venice = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 8000, cache_creation_input_tokens: 1500 } }
  const venice = (await wire('venice', 'claude-opus-4-5', req)).usage
  assert.deepEqual(pick(venice), { input: 10_000, cachedInput: 8000, cacheWrite: 1500, output: 100 })
  const spec = (await providerById('venice')!.models(cfgOf('venice'))).find((m) => m.id === 'claude-opus-4-5')!
  const venicePrice = catalogPrice('venice', spec.id, spec.pricing)!
  assert.deepEqual({ cachedInput: venicePrice.cachedInput, cacheWrite: venicePrice.cacheWrite }, { cachedInput: 0.6, cacheWrite: 7.5 })
  near(costOf(venice, venicePrice), (500 * 6 + 8000 * 0.6 + 1500 * 7.5 + 100 * 30) / 1e6, 'Venice')

  // xAI and Groq: OpenAI's field.
  reports.xai = { prompt_tokens: 125, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 98 } }
  const xai = (await wire('xai', 'grok-4.7', req)).usage
  assert.equal(xai.cachedInput, 98)
  near(costOf(xai, seedPrice('xai', 'grok-4.7')!), (27 * 2 + 98 * 0.5 + 10 * 6) / 1e6, 'xAI')
  reports.groq = { prompt_tokens: 4641, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 4608 } }
  assert.equal((await wire('groq', 'openai/gpt-oss-120b', req)).usage.cachedInput, 4608)

  // Anthropic: input_tokens leaves reads and writes out; Faro's `input` counts them all, each at its own rate.
  reports.anthropic = { input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 800 }
  const anthropic = (await wire('anthropic', 'claude-sonnet-5', req)).usage
  assert.deepEqual(pick(anthropic), { input: 9850, cachedInput: 9000, cacheWrite: 800, output: 100 })
  near(costOf(anthropic, seedPrice('anthropic', 'claude-sonnet-5')!), (50 * 2 + 9000 * 0.2 + 800 * 2.5 + 100 * 10) / 1e6, 'Anthropic')
  // The newest models read from cache at 0.025× and 0.05×, not 0.1×.
  near(seedPrice('anthropic', 'claude-fable-5-2')!.cachedInput, 8 * 0.025, 'Fable 5.2')
  near(seedPrice('anthropic', 'claude-opus-5-5')!.cachedInput, 4 * 0.05, 'Opus 5.5')

  // Gemini: promptTokenCount includes the cached part.
  reports.google = { promptTokenCount: 10_000, cachedContentTokenCount: 7000, candidatesTokenCount: 50 }
  const gemini = (await wire('google', 'gemini-3.8-flash', req)).usage
  assert.deepEqual(pick(gemini), { input: 10_000, cachedInput: 7000, cacheWrite: undefined, output: 50 })
  const price = geminiPrice('gemini-3.8-flash', new Date('2027-06-01'))!
  near(costOf(gemini, { input: price.input!, output: price.output!, cachedInput: price.cachedInput }), (3000 * 1.5 + 7000 * 0.15 + 50 * 7.5) / 1e6, 'Gemini')

  // OpenAI through Responses (the only route that is not a local stand-in: fetch itself answers here).
  const completed = { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 9000, cache_write_tokens: 500 }, output_tokens: 100 } } }
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response(sse([completed]), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
  let openai: Usage | undefined
  for await (const ev of providerById('openai')!.chat({ ...req, model: 'gpt-5.6-sol' }, { apiKey: 'test-key', baseUrl: 'https://api.openai.com/v1', extra: {} })) if (ev.type === 'done') openai = ev.usage
  fetched.mock.restore()
  assert.deepEqual(pick(openai!), { input: 10_000, cachedInput: 9000, cacheWrite: 500, output: 100 })
  near(costOf(openai!, seedPrice('openai', 'gpt-5.6-sol')!), (500 * 4 + 9000 * 0.4 + 500 * 5 + 100 * 20) / 1e6, 'OpenAI')
})

test('the budget counts cached tokens at the cached rate, and a gateway’s own cost when it reports one', async (t) => {
  const { app } = setup()
  t.after(() => {
    Object.keys(reports).forEach((k) => delete reports[k])
    app.db.close()
  })
  const req = (model: string): ChatRequest => ({ model, system: 'Eres Faro.', messages: [{ role: 'user', content: 'Hola' }], tools: [], reasoning: 'off', cacheKey: 'agent:a', userId: 'u' })
  const call = async (provider: string, model: string) => {
    let usage: Usage | undefined
    for await (const ev of app.providers.get(provider).chat(req(model), await app.providers.config(provider))) if (ev.type === 'done') usage = ev.usage
    return usage!
  }
  await app.providers.configure('opencode', { apiKey: 'test-key', baseUrl: `${origin}/opencode`, enabled: true })
  await app.providers.configure('openrouter', { apiKey: 'test-key', baseUrl: `${origin}/openrouter`, enabled: true })

  // OpenCode reports tokens only: priced from OpenCode's own table, cached ones at its cached rate.
  reports.opencode = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 9000 } }
  const viaOpencode = await call('opencode', 'deepseek-v4.1-flash')
  assert.equal(viaOpencode.costSource, 'seed')
  near(viaOpencode.costUsd, (1000 * 0.3 + 9000 * 0.006 + 100 * 1.2) / 1e6, 'OpenCode in the budget')
  assert.ok(viaOpencode.costUsd! < (10_000 * 0.3 + 100 * 1.2) / 1e6 / 5, 'a hit is not charged as fresh input')

  // OpenRouter reports what it charged: that is the cost, whatever the table says.
  reports.openrouter = { prompt_tokens: 10_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 1500 }, cost: 0.0042 }
  const viaOpenrouter = await call('openrouter', 'anthropic/claude-sonnet-5')
  assert.equal(viaOpenrouter.costSource, 'provider')
  assert.equal(viaOpenrouter.costUsd, 0.0042)

  const rows = app.db.all<{ provider: string; input: number; cached: number; cache_write: number; cost_usd: number }>("SELECT provider, input, cached, cache_write, cost_usd FROM model_spend WHERE state = 'settled' ORDER BY provider")
  assert.deepEqual(rows.map((r) => [r.provider, r.input, r.cached, r.cache_write]), [['opencode', 10_000, 9000, 0], ['openrouter', 10_000, 8000, 1500]])
  near(rows.reduce((sum, r) => sum + r.cost_usd, 0), viaOpencode.costUsd! + 0.0042, 'what the caps count')
})

test('curator replay: measure reusable wire blocks for a corrected skill and invalidate the old scope', async t => {
  const { app, agent } = setup()
  try {
    const store = app.skills.store
    script = () => ({ text: 'Entendido.' })
    const c = app.conversations.create(agent.id)
    const original = 'Clasifica las muestras del taller por MATIZ ÁMBAR.'
    const revised = 'Clasifica las muestras del taller por MATIZ COBALTO.'
    const skill = store.insert({ agentId: agent.id, name: 'orden-muestrario', category: null, title: 'Muestrario', description: original,
      content: original, origin: 'review', sensitiveCategory: null })
    const capture = async (text: string) => {
      await app.runtime.turn(c.id, { text, source: 'mac' }, { depth: 0 })
      const { body } = await wire('anthropic', 'claude-sonnet-5', requests.at(-1)!)
      // A breakpoint can move. Compare whole effective blocks in Anthropic's tools/system/history order.
      return [body.tools, ...body.system, ...body.messages.flatMap((m: any) => m.content.map((b: any) => ({ role: m.role, block: b })))].map(v => JSON.stringify(unmarked(v))!)
    }
    const stable = await capture('Organicemos el catálogo de tintas del taller.')
    const repeat = await capture('Sigamos con las fichas.')
    store.setContent(skill.id, { title: skill.title, description: revised, content: revised, sensitiveCategory: null })
    const corrected = await capture('Añade una ficha más al catálogo de tintas.')
    assert.ok(corrected.at(-1)!.includes(revised))
    assert.ok(corrected[1]!.includes(original))
    store.carryBank(skill.id, 2)
    const restricted = await capture('Continuemos con una ficha pública.')
    assert.ok(restricted.every(block => !block.includes('MATIZ ÁMBAR') && !block.includes('MATIZ COBALTO')))
    const stats = (from: string[], to: string[]) => {
      let i = 0
      while (i < from.length && from[i] === to[i]) i++
      const size = (values: string[]) => values.reduce((total, b) => total + Buffer.byteLength(b), 0)
      const common = size(from.slice(0, i)), current = size(to)
      return { commonBlocks: i, commonBytes: common, currentBytes: current, percentCurrent: +(100 * common / current).toFixed(2) }
    }
    const steady = stats(stable, repeat), update = stats(repeat, corrected), revoke = stats(corrected, restricted)
    assert.equal(steady.commonBlocks, stable.length)
    assert.equal(update.commonBlocks, repeat.length)
    assert.equal(revoke.commonBlocks, 1, 'only the tool definitions can survive the revoked system block')
    t.diagnostic(JSON.stringify({ unit: 'UTF-8 bytes of matching complete blocks / current normalized input bytes', steady, update, revoke, providerHitRate: null }))
  } finally { app.skills.stop(); await app.skills.idle(); app.db.close() }
})

test('reported cache reads reach SQLite and per-model, per-purpose history as absent, zero or a positive count', async t => {
  const { app } = setup()
  t.after(() => {
    Object.keys(reports).forEach(k => delete reports[k])
    app.db.close()
  })
  const budget = app.providers.budget
  const req: ChatRequest = { model: 'x', system: '', messages: [{ role: 'user', content: 'fixture' }], tools: [], reasoning: 'off', userId: 'fixture', cacheKey: 'fixture' }
  for (const provider of ['deepseek', 'openrouter', 'anthropic', 'google', 'openai']) {
    for (const count of [undefined, 0, 45]) {
      const input = count === undefined ? 700 : count === 0 ? 100 : 200
      let usage: Usage | undefined
      if (provider === 'openai') {
        const report = { input_tokens: input, input_tokens_details: { cached_tokens: count }, output_tokens: 1 }
        const end = { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: report } }
        const mock = t.mock.method(globalThis, 'fetch', async () => new Response(sse([end]), { headers: { 'content-type': 'text/event-stream' } }))
        try {
          for await (const event of providerById(provider)!.chat({ ...req, model: 'gpt-5.6-sol' }, { apiKey: 'test-key', baseUrl: 'https://api.openai.com/v1', extra: {} })) if (event.type === 'done') usage = event.usage
        } finally { mock.mock.restore() }
      } else {
        if (provider === 'google') reports[provider] = { promptTokenCount: input, cachedContentTokenCount: count, candidatesTokenCount: 1 }
        else if (provider === 'anthropic') reports[provider] = { input_tokens: input - (count ?? 0), cache_read_input_tokens: count }
        else if (provider === 'deepseek') reports[provider] = { prompt_tokens: input, prompt_cache_hit_tokens: count, completion_tokens: 1 }
        else reports[provider] = { prompt_tokens: input, prompt_tokens_details: { cached_tokens: count }, completion_tokens: 1 }
        usage = (await wire(provider, 'test-model', req)).usage
      }
      assert.ok(usage)
      assert.equal(usage.cacheReadReported === true, count !== undefined, provider)
      const ticket = budget.reserve({ provider, providerLabel: provider, model: 'fixture', purpose: 'chat', price: undefined, estimateUsd: 0 })
      budget.settle(ticket, usage, undefined)
      assert.equal(app.db.get('SELECT cache_read_reported AS n FROM model_spend WHERE id=?', ticket.id)?.n, count === undefined ? 0 : 1)
    }
    delete reports[provider]
  }
  const report = budget.history().promptCache!
  assert.equal(report.length, 5)
  for (const row of report) assert.deepEqual(row, { provider: row.provider, model: 'fixture', purpose: 'chat', callsWithInput: 3,
    totalInputTokens: 1000, measuredCalls: 2, measuredInputTokens: 300, cachedInputTokens: 45, hitRate: 0.15 })
  // Legacy exports preserve the original numeric value only. A zero cannot establish whether the counter existed.
  const legacy = (purpose: string, cached: number) => {
    const ticket = budget.reserve({ provider: 'deepseek', providerLabel: 'test', model: 'fixture', purpose, price: undefined, estimateUsd: 0 })
    app.db.run("UPDATE model_spend SET state='settled', input=100, cached=? WHERE id=?", cached, ticket.id)
  }
  legacy('memory', 0)
  legacy('skills', 20)
  const rows = budget.history().promptCache!
  const absent = rows.find(r => r.purpose === 'memory')!
  assert.deepEqual([absent.measuredCalls, absent.measuredInputTokens, absent.hitRate], [0, 0, null])
  const positive = rows.find(r => r.purpose === 'skills')!
  assert.deepEqual([positive.measuredCalls, positive.cachedInputTokens, positive.hitRate], [1, 20, 0.2])
})

test('split streaming usage preserves input, cache, output and cost and applies the latest explicit correction', async t => {
  t.after(() => { delete reports.openrouter })
  const req: ChatRequest = { model: 'test', system: '', messages: [{ role: 'user', content: 'fixture' }], tools: [], reasoning: 'off', userId: 'fixture', cacheKey: 'fixture' }
  const read = async (frames: any[]) => {
    reports.openrouter = frames
    return (await wire('openrouter','test',req)).usage
  }
  for (const frames of [
    [{ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } } }, { usage: { completion_tokens: 7 } }],
    [{ usage: { prompt_tokens: 100 } }, { usage: { prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 7 } }],
    [{ usage: { prompt_tokens_details: { cached_tokens: 40 } } }, { usage: { prompt_tokens: 100, completion_tokens: 7 } }],
  ]) {
    const u = await read([...frames, { usage: { prompt_tokens_details: { cache_write_tokens: 3 } } }, { cost: 0.02 }])
    assert.deepEqual([u.input,u.cachedInput,u.cacheReadReported,u.cacheWrite,u.output,u.costUsd], [100,40,true,3,7,0.02])
  }
  const corrected = await read([{ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } } },
    { usage: { prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 3 } }])
  assert.deepEqual([corrected.input,corrected.cachedInput,corrected.cacheReadReported,corrected.output],[100,0,true,3])
})

test('native Anthropic and Gemini streams merge absolute usage in successive frames', async t => {
  t.after(() => { delete reports.google; delete reports.anthropic })
  const req: ChatRequest = { model: 'test', system: '', messages: [{ role: 'user', content: 'fixture' }], tools: [], reasoning: 'off', userId: 'test', cacheKey: 'test' }
  reports.anthropic = [
    { type: 'message_start', message: { usage: { input_tokens: 100 } } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 3 } },
    { type: 'message_stop' },
  ]
  const anthropic = (await wire('anthropic','test',req)).usage
  assert.deepEqual([anthropic.input,anthropic.cachedInput,anthropic.cacheWrite,anthropic.cacheReadReported,anthropic.output],[150,40,10,true,3])
  for (const thoughts of [30, 0]) {
    reports.google = [
      { usageMetadata: { cachedContentTokenCount: 40, candidatesTokenCount: 80, thoughtsTokenCount: 20 } },
      { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: thoughts } },
    ]
    const gemini = (await wire('google','test',req)).usage
    assert.deepEqual([gemini.input,gemini.cachedInput,gemini.cacheReadReported,gemini.output,gemini.reasoningTokens],[100,40,true,80+thoughts,thoughts])
  }
})
