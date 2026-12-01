import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS, providerById } = await import('../src/providers/catalog.ts')
const { clearCommandCodeCache, commandCodeProtocol } = await import('../src/providers/commandcode.ts')
const { resolvePrice, seedPrice } = await import('../src/providers/prices.ts')
const { cacheTtlMs } = await import('../src/memory/snapshot.ts')
const { cacheMode, supportedEfforts } = await import('../../shared/model-policy.ts')
const { openProviderKey, saveProviderKey } = await import('../src/services/provider-key.ts')
const { providerConnect } = await import('../src/tools/provider-connect.ts')

const VALID_KEY = 'cmd_test_valid_secret_key_0123456789abcdef'
const BAD_KEY = 'cmd_test_wrong_secret_key_0000000000000000'

const SAMPLE_MODELS = {
  object: 'list',
  data: [
    { id: 'claude-sonnet-5-5', object: 'model', owned_by: 'command-code', name: 'Claude Sonnet 5.5', context_length: 1_000_000, supported_endpoints: ['/messages'] },
    { id: 'deepseek/deepseek-v4.1-flash', object: 'model', owned_by: 'command-code', name: 'DeepSeek V4.1 Flash', context_length: 1_000_000, supported_endpoints: ['/chat/completions', '/responses', '/messages'] },
    { id: 'gpt-6.2-sol', object: 'model', owned_by: 'command-code', name: 'GPT-6.2 Sol', context_length: 1_050_000, supported_endpoints: ['/chat/completions', '/responses'] },
    { id: 'recursive/flint-v1.0:free', object: 'model', owned_by: 'command-code', name: 'Flint', context_length: 262_144, supported_endpoints: ['/chat/completions', '/responses'] },
    { id: 'typesafe/jev', object: 'model', owned_by: 'command-code', name: 'Jev Decision Model', context_length: 32_768, supported_endpoints: ['/systemone'] },
  ],
}

interface RecordedReq {
  method: string
  path: string
  headers: Record<string, string | string[] | undefined>
  body: any
}

async function startFakeCommandCode() {
  const seen: RecordedReq[] = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: any
    try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    seen.push({ method: req.method ?? 'GET', path, headers: req.headers, body })

    // Matches real Command Code behavior: GET /provider/v1/models is publicly readable (returns 200 even on bad key!)
    if (req.method === 'GET' && path === '/provider/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(SAMPLE_MODELS))
      return
    }

    // Auth middleware runs BEFORE schema validation on POST inference routes
    const auth = req.headers.authorization
    if (auth !== `Bearer ${VALID_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: "Invalid 'Authorization' header or token.", type: 'authentication_error', code: 'UNAUTHORIZED' } }))
      return
    }

    if (req.method === 'POST' && path === '/provider/v1/chat/completions') {
      if (!body?.model || !Array.isArray(body?.messages)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Missing required fields: model, messages', type: 'invalid_request_error' } }))
        return
      }
      if (/^claude-/i.test(body.model)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Claude models must use /messages' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...', content: 'Hola desde ' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Command Code', tool_calls: [{ index: 0, id: 'call_cc_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"faro"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1200, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 800 } } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (req.method === 'POST' && path === '/provider/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 200, cache_read_input_tokens: 900, cache_creation_input_tokens: 100 } } })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'razonando...' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_123' } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hola Claude en Command Code' } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 32 } })}\n\n`)
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      res.end()
      return
    }

    res.writeHead(404).end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}/provider/v1`
  return {
    baseUrl,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const dirs: string[] = []
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  clearCommandCodeCache()
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-commandcode-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  app.seed()
  return app
}

test('Command Code catalog metadata, model policy, cache mode, TTL, and pricing', () => {
  const p = providerById('commandcode')
  assert.ok(p, 'commandcode provider registered in catalog')
  assert.ok(PROVIDERS.some((x) => x.id === 'commandcode'))
  assert.equal(p.label, 'Command Code')
  assert.equal(p.auth, 'api-key')
  assert.equal(p.defaultBaseUrl, 'https://api.commandcode.ai/provider/v1')
  assert.equal(p.keyUrl, 'https://commandcode.ai/settings/keys')

  assert.equal(commandCodeProtocol('claude-sonnet-5-5', ['/messages']), 'messages')
  assert.equal(commandCodeProtocol('claude-sonnet-4-6'), 'messages')
  assert.equal(commandCodeProtocol('deepseek/deepseek-v4.1-flash', ['/chat/completions', '/responses', '/messages']), 'chat_completions')
  assert.equal(commandCodeProtocol('gpt-6.2-sol', ['/chat/completions', '/responses']), 'chat_completions')

  assert.equal(cacheMode('commandcode', 'claude-sonnet-5-5'), 'explicit')
  assert.equal(cacheMode('commandcode', 'deepseek/deepseek-v4.1-flash'), 'dependent')
  assert.equal(cacheTtlMs('commandcode'), 5 * 60_000)

  assert.deepEqual(supportedEfforts('commandcode', 'claude-sonnet-5-5'), ['low', 'medium', 'high'])
  assert.deepEqual(supportedEfforts('commandcode', 'claude-fable-5-2'), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(supportedEfforts('commandcode', 'gpt-6.2-sol'), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(supportedEfforts('commandcode', 'deepseek/deepseek-v4.1-flash'), ['off', 'low', 'high', 'max'])
  assert.deepEqual(supportedEfforts('commandcode', 'google/gemini-4-carbon'), ['low', 'medium', 'high'])
  assert.deepEqual(supportedEfforts('commandcode', 'xai/grok-4.7'), ['low', 'medium', 'high', 'xhigh'])

  // Free models resolve to $0 via catalogPrice; flagship models have verified seed prices
  assert.deepEqual(resolvePrice('commandcode', 'recursive/flint-v1.0:free'), { input: 0, output: 0, cachedInput: 0, source: 'catalog' })
  assert.deepEqual(resolvePrice('commandcode', 'stealth/glyph-cluster:free'), { input: 0, output: 0, cachedInput: 0, source: 'catalog' })
  assert.equal(seedPrice('commandcode', 'claude-sonnet-5-5')?.input, 2)
  assert.equal(seedPrice('commandcode', 'deepseek/deepseek-v4.1-flash')?.output, 1.2)
  assert.equal(seedPrice('commandcode', 'gpt-6.2-sol')?.long?.above, 272_000)
})

test('Command Code probe rejects invalid API keys even when GET /models is public, and stores valid keys only in SecretStore', async () => {
  clearCommandCodeCache()
  const fake = await startFakeCommandCode()
  const app = makeApp()
  try {
    // 1. Invalid key must fail connect() even though GET /models returns HTTP 200!
    await assert.rejects(
      app.providers.connect('commandcode', { apiKey: BAD_KEY, baseUrl: fake.baseUrl }),
      (e: any) => e.status === 412,
    )
    assert.equal(await app.secrets.get('provider:commandcode'), undefined, 'rejected key must never be stored')
    assert.equal(app.providers.status(providerById('commandcode')!).configured, false)

    // 2. Non-loopback plaintext HTTP is rejected before sending the key
    await assert.rejects(
      app.providers.connect('commandcode', { apiKey: VALID_KEY, baseUrl: 'http://api.commandcode.ai/provider/v1' }),
      (e: any) => e.status === 400,
    )

    // 3. Valid key succeeds via zero-token auth probe (400 schema error on empty body after auth passes)
    const status = await app.providers.connect('commandcode', { apiKey: VALID_KEY, baseUrl: fake.baseUrl })
    assert.equal(status.configured, true)
    assert.equal(status.enabled, true)
    assert.equal(await app.secrets.get('provider:commandcode'), VALID_KEY, 'key stored securely in SecretStore')

    // SQLite providers row and public status never contain the raw key
    const row = app.db.get<Record<string, unknown>>('SELECT * FROM providers WHERE id = ?', 'commandcode')
    assert.equal(row?.has_key, 1)
    assert.ok(!JSON.stringify(row).includes(VALID_KEY), 'API key must never touch SQLite')
    assert.ok(!JSON.stringify(app.providers.list()).includes(VALID_KEY), 'API key must never appear in provider status')

    // 4. Changing server origin without providing a new key is refused (prevents exfiltration)
    await assert.rejects(
      app.providers.configure('commandcode', { baseUrl: 'https://other.example/provider/v1' }),
      /cambiaste|servidor/i,
    )

    // 5. Model discovery filters out non-chat /systemone models (typesafe/jev)
    const models = await app.providers.models('commandcode', true)
    const ids = models.map((m) => m.id)
    assert.ok(ids.includes('claude-sonnet-5-5'))
    assert.ok(ids.includes('deepseek/deepseek-v4.1-flash'))
    assert.ok(ids.includes('gpt-6.2-sol'))
    assert.ok(ids.includes('recursive/flint-v1.0:free'))
    assert.ok(!ids.includes('typesafe/jev'), 'decision-only /systemone model must be excluded from chat models')
    assert.equal(models.find((m) => m.id === 'claude-sonnet-5-5')?.context, 1_000_000)

    // 6. Disconnecting removes the key from SecretStore and clears base_url
    await app.providers.configure('commandcode', { apiKey: null })
    assert.equal(await app.secrets.get('provider:commandcode'), undefined)
    assert.equal(app.providers.status(providerById('commandcode')!).configured, false)
    assert.equal(app.providers.status(providerById('commandcode')!).baseUrl, 'https://api.commandcode.ai/provider/v1')
  } finally {
    await app.stop().catch(() => undefined)
    await fake.close()
  }
})

test('Command Code dual-protocol routing: Claude -> Anthropic /messages with cache_control, OpenAI/open -> /chat/completions', async () => {
  clearCommandCodeCache()
  const fake = await startFakeCommandCode()
  const app = makeApp()
  try {
    await app.providers.connect('commandcode', { apiKey: VALID_KEY, baseUrl: fake.baseUrl })
    const provider = app.providers.get('commandcode')
    const cfg = await app.providers.config('commandcode')

    // A. Claude model routes to /messages with Bearer auth, anthropic-version, cache_control, and thinking signature preservation
    fake.seen.length = 0
    const claudeEvents: any[] = []
    for await (const ev of provider.chat(
      {
        model: 'claude-sonnet-5-5',
        system: 'Eres Faro.',
        messages: [{ role: 'user', content: 'Hola Claude' }],
        tools: [{ name: 'web_search', description: 'Search', parameters: { type: 'object', properties: {} } }],
        reasoning: 'medium',
        cacheKey: 'agent:main',
        userId: 'user-1',
      },
      cfg,
    )) {
      claudeEvents.push(ev)
    }

    const claudeReq = fake.seen.find((r) => r.path === '/provider/v1/messages')
    assert.ok(claudeReq, 'Claude model must route to /provider/v1/messages')
    assert.equal(claudeReq.headers.authorization, `Bearer ${VALID_KEY}`)
    assert.equal(claudeReq.headers['anthropic-version'], '2023-06-01')
    assert.deepEqual(claudeReq.body.system?.[0]?.cache_control, { type: 'ephemeral' })
    assert.deepEqual(claudeReq.body.tools?.[0]?.cache_control, { type: 'ephemeral' })
    assert.deepEqual(claudeReq.body.thinking, { type: 'adaptive' })

    const claudeDone = claudeEvents.find((e) => e.type === 'done')
    assert.ok(claudeDone)
    assert.equal(claudeDone.message.content, 'Hola Claude en Command Code')
    assert.equal(claudeDone.message.reasoning, 'razonando...')
    assert.equal(claudeDone.usage.input, 1200)
    assert.equal(claudeDone.usage.cachedInput, 900)
    assert.equal(claudeDone.usage.cacheWrite, 100)
    assert.equal(claudeDone.usage.output, 32)
    assert.ok(Array.isArray(claudeDone.message.meta?.anthropic_content))

    // B. DeepSeek / OpenAI models route to /chat/completions with Bearer auth, prompt_cache_key, reasoning echo, and tool calls
    fake.seen.length = 0
    const dsEvents: any[] = []
    for await (const ev of provider.chat(
      {
        model: 'deepseek/deepseek-v4.1-flash',
        system: 'Eres Faro.',
        messages: [
          { role: 'user', content: 'Primero' },
          { role: 'assistant', content: 'Listo', reasoning: 'paso previo' },
          { role: 'user', content: 'Busca faro' },
        ],
        tools: [{ name: 'web_search', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } } } }],
        reasoning: 'high',
        cacheKey: 'agent:main',
        userId: 'user-1',
      },
      cfg,
    )) {
      dsEvents.push(ev)
    }

    const dsReq = fake.seen.find((r) => r.path === '/provider/v1/chat/completions')
    assert.ok(dsReq, 'DeepSeek model must route to /provider/v1/chat/completions')
    assert.equal(dsReq.headers.authorization, `Bearer ${VALID_KEY}`)
    assert.equal(dsReq.body.prompt_cache_key, 'agent:main')
    assert.equal(dsReq.body.reasoning_effort, 'high')
    assert.equal(dsReq.body.messages.find((m: any) => m.role === 'assistant')?.reasoning_content, 'paso previo')

    const dsDone = dsEvents.find((e) => e.type === 'done')
    assert.ok(dsDone)
    assert.equal(dsDone.message.content, 'Hola desde Command Code')
    assert.equal(dsDone.message.reasoning, 'thinking...')
    assert.equal(dsDone.message.toolCalls?.[0]?.name, 'web_search')
    assert.equal(dsDone.usage.input, 1200)
    assert.equal(dsDone.usage.cachedInput, 800)
    assert.equal(dsDone.usage.output, 45)
  } finally {
    await app.stop().catch(() => undefined)
    await fake.close()
  }
})

test('Command Code works with COMMAND_CODE_API_KEY env import and chat provider_connect private form', async () => {
  const prev = process.env.COMMAND_CODE_API_KEY
  process.env.COMMAND_CODE_API_KEY = VALID_KEY
  const app = makeApp()
  try {
    await app.importKeysFromEnv()
    assert.equal(await app.secrets.get('provider:commandcode'), VALID_KEY)
    assert.equal(app.providers.status(providerById('commandcode')!).configured, true)

    // Chat provider_connect recognizes 'commandcode' and opens the private form pointing to official Studio keys URL
    const main = app.agents.main()!
    const conv = app.conversations.create(main.id)
    const msg = app.conversations.add(conv.id, { role: 'user', source: 'mac', content: 'Conecta Command Code por favor' })
    const r = await providerConnect.run(
      { proveedor: 'commandcode' },
      { app, agent: main, conversationId: conv.id, runId: 'r1', depth: 0, humanMessageId: msg.id, tainted: false, signal: new AbortController().signal },
    )
    assert.match(r.content, /Command Code/)
    assert.match(r.content, /https:\/\/commandcode\.ai\/settings\/keys/)

    // Verify private form save refuses bad keys and keeps secrets off disk via probe
    const fake = await startFakeCommandCode()
    const origProbe = app.providers.probe.bind(app.providers)
    app.providers.probe = (id, key, _base) => origProbe(id, key, fake.baseUrl)
    try {
      const req = openProviderKey(app, { conversationId: conv.id, humanMessageId: msg.id, provider: providerById('commandcode')! })
      assert.deepEqual(await saveProviderKey(app, req.id, { token: req.token, apiKey: BAD_KEY }), { saved: false, problem: 'rejected' })
      const saved = await saveProviderKey(app, req.id, { token: req.token, apiKey: VALID_KEY })
      assert.equal(saved.saved, true)
      assert.equal(await app.secrets.get('provider:commandcode'), VALID_KEY)
    } finally {
      await fake.close()
    }
  } finally {
    if (prev === undefined) delete process.env.COMMAND_CODE_API_KEY
    else process.env.COMMAND_CODE_API_KEY = prev
    await app.stop().catch(() => undefined)
  }
})
