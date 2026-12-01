import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What is left for the model she is talking to (GET /api/model-usage), by behaviour:
 *   - OpenRouter is read from /key (what is left of the key's limit); /credits only counts when it answers (it needs a
 *     management key). DeepSeek from /user/balance. Both with her stored key, to the provider's own address, silent
 *     when the provider does not answer.
 *   - A provider's per-minute request windows (x-ratelimit-*) are never her balance nor her plan's quota.
 *   - Calls whose price nobody knows are counted apart, never as zero.
 *   - A read that began before she changed the key does not fill the cache; many taps are one call.
 *   - A stale snapshot says how old its balance is.
 * The providers are fake (a stand-in for fetch, or a local server): no network, invented data.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { localDay } = await import('../src/services/budget.ts')
const { clearModelUsageCache, getModelUsage, noteProviderResponse, noteProviderSuccess, noteProviderUsageError, parseResetAt } = await import('../src/services/model-usage.ts')
const { balanceCache, usageGeneration } = await import('../src/services/model-usage-state.ts')

/** Keys are built here, never written as literals: nothing in this file looks like a credential. */
const keyOf = (name: string) => `sk-${name}-${'k'.repeat(24)}`

const dirs: string[] = []
after(() => {
  mock.timers.reset()
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-model-usage-'))
  dirs.push(dir)
  clearModelUsageCache()
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  return app
}

const mainAgent = (app: InstanceType<typeof App>, provider: string, model: string) => app.agents.create({ template: 'main', role: 'main', provider, model, reasoning: 'off' } as any)

interface Answer {
  status?: number
  body?: unknown
  /** The answer waits for this before it is given. */
  gate?: Promise<void>
}
interface Call {
  path: string
  auth: string | undefined
}

/** The two providers whose balance Faro asks for, in place of the network: what each call asked and with which key. */
async function withFakeProviders<T>(answer: (call: Call) => Answer | Promise<Answer>, run: (calls: Call[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname !== 'openrouter.ai' && url.hostname !== 'api.deepseek.com') return real(input, init)
    const call: Call = { path: url.pathname, auth: new Headers(init?.headers).get('authorization') ?? undefined }
    calls.push(call)
    const a = await answer(call)
    if (a.gate) await a.gate
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = real
  }
}

async function withMockServer(handler: (req: IncomingMessage, res: ServerResponse) => void, fn: (baseUrl: string) => Promise<void>) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function seedSpend(
  app: InstanceType<typeof App>,
  row: { id: string; provider: string; model: string; agentId?: string; day?: string; costUsd?: number | null; unknown?: boolean; input?: number; output?: number; priceSource?: string },
) {
  const day = row.day ?? localDay()
  app.db.insert('model_spend', {
    id: row.id,
    created_at: `${day}T12:00:00.000Z`,
    day,
    month: day.slice(0, 7),
    agent_id: row.agentId ?? null,
    provider: row.provider,
    model: row.model,
    purpose: 'chat',
    alone: 0,
    state: 'settled',
    reserved_usd: 0,
    cost_usd: row.costUsd === undefined ? 0 : row.costUsd,
    unknown: row.unknown ? 1 : 0,
    price_source: row.priceSource ?? 'catalog',
    input: row.input ?? 0,
    cached: 0,
    cache_write: 0,
    output: row.output ?? 0,
    settled_at: `${day}T12:00:01.000Z`,
  })
}

const cents = (usd: number | undefined) => Math.round((usd ?? 0) * 100)

// ── OpenRouter ───────────────────────────────────────────────────────────────────────────────────────────

test('OpenRouter: an ordinary key reads /key with her key, never /credits, and a second look within the cache is no call', async () => {
  const app = makeApp()
  const KEY = keyOf('or')
  let left = 8.42
  await withFakeProviders(
    ({ path }) => (path === '/api/v1/key' ? { body: { data: { limit: 10, limit_remaining: left, usage: 10 - left } } } : { status: 403 }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: KEY, enabled: true })
      const agent = mainAgent(app, 'openrouter', 'anthropic/claude-sonnet-4')

      const first = await getModelUsage(app, { agentId: agent.id })
      assert.equal(first.mode, 'api')
      assert.equal(first.tone, 'calm')
      assert.equal(first.balance?.source, 'provider')
      assert.equal(first.balance?.currency, 'USD')
      assert.equal(cents(first.balance?.remainingUsd), 842)
      assert.equal(first.balance?.totalUsd, 10)
      assert.equal(cents(first.balance?.usedUsd), 158)
      assert.deepEqual(calls, [{ path: '/api/v1/key', auth: `Bearer ${KEY}` }], 'one call, to /key, with her key')

      left = 1
      const again = await getModelUsage(app, { agentId: agent.id })
      assert.equal(cents(again.balance?.remainingUsd), 842, 'within the cache nothing is asked again')
      assert.equal(calls.length, 1)
    },
  )
})

test('OpenRouter: what is left decides calm, low (under a fifth) and exhausted, each read when asked to refresh', async () => {
  const app = makeApp()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 12, 0, 0) })
  let left = 8
  await withFakeProviders(
    () => ({ body: { data: { limit: 10, limit_remaining: left } } }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: keyOf('or'), enabled: true })
      const agent = mainAgent(app, 'openrouter', 'anthropic/claude-sonnet-4')
      assert.equal((await getModelUsage(app, { agentId: agent.id })).tone, 'calm')
      for (const [remaining, tone] of [[1.5, 'low'], [0, 'exhausted']] as const) {
        left = remaining
        mock.timers.tick(10_000)
        const snap = await getModelUsage(app, { agentId: agent.id, refresh: true })
        assert.equal(snap.tone, tone)
        assert.equal(snap.balance?.remainingUsd, remaining)
      }
      assert.equal(calls.length, 3, 'a refresh after the pause is a new look')
    },
  )
  mock.timers.reset()
})

test('OpenRouter: a key without a limit reads /credits, which only a management key may; when it does not answer, nothing is shown', async () => {
  const app = makeApp()
  const KEY = keyOf('or')
  let credits: Answer = { body: { data: { total_credits: 10, total_usage: 1.58 } } }
  await withFakeProviders(
    ({ path }) => (path === '/api/v1/key' ? { body: { data: { limit: null, limit_remaining: null } } } : credits),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: KEY, enabled: true })
      const agent = mainAgent(app, 'openrouter', 'anthropic/claude-sonnet-4')
      const managed = await getModelUsage(app, { agentId: agent.id })
      assert.equal(cents(managed.balance?.remainingUsd), 842)
      assert.equal(managed.balance?.totalUsd, 10)
      assert.deepEqual(calls.map((c) => c.path), ['/api/v1/key', '/api/v1/credits'])

      clearModelUsageCache('openrouter')
      credits = { status: 403, body: { error: { message: 'management key required' } } }
      const ordinary = await getModelUsage(app, { agentId: agent.id })
      assert.equal(ordinary.balance, undefined, 'an ordinary key shows no account balance it was never given')
      assert.equal(ordinary.stale, undefined)
      assert.equal(ordinary.tone, 'calm')
    },
  )
})

test('a read with nothing to say is not asked again at every turn: an ordinary key without a limit, a provider that fails', async () => {
  const app = makeApp()
  await withFakeProviders(
    ({ path }) => (path === '/api/v1/key' ? { body: { data: { limit: null, limit_remaining: null } } } : { status: 403, body: { error: { message: 'management key required' } } }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: keyOf('plain'), enabled: true })
      const agent = mainAgent(app, 'openrouter', 'a/b')
      for (let turn = 0; turn < 5; turn++) assert.equal((await getModelUsage(app, { agentId: agent.id })).balance, undefined)
      assert.deepEqual(calls.map((c) => c.path), ['/api/v1/key', '/api/v1/credits'], 'five plain reads, one look')
      // A key she pastes is another account: it is asked at once.
      await app.providers.configure('openrouter', { apiKey: keyOf('other'), enabled: true })
      await getModelUsage(app, { agentId: agent.id })
      assert.equal(calls.length, 4)
    },
  )
  const down = makeApp()
  await withFakeProviders(
    () => ({ status: 503, body: {} }),
    async (calls) => {
      await down.providers.configure('deepseek', { apiKey: keyOf('ds'), enabled: true })
      const agent = mainAgent(down, 'deepseek', 'deepseek-chat')
      for (let turn = 0; turn < 4; turn++) await getModelUsage(down, { agentId: agent.id })
      assert.equal(calls.length, 1, 'a provider that does not answer is not asked again at every turn')
    },
  )
})

test('OpenRouter: the budget that would stop the key first counts when the key itself has no limit', async () => {
  const app = makeApp()
  await withFakeProviders(
    () => ({ body: { data: { limit: null, limit_remaining: null, effective_budget: { limit_usd: 5, remaining_usd: 0.5 } } } }),
    async () => {
      await app.providers.configure('openrouter', { apiKey: keyOf('or'), enabled: true })
      const agent = mainAgent(app, 'openrouter', 'anthropic/claude-sonnet-4')
      const snap = await getModelUsage(app, { agentId: agent.id })
      assert.equal(snap.balance?.remainingUsd, 0.5)
      assert.equal(snap.balance?.totalUsd, 5)
      assert.equal(snap.tone, 'low')
    },
  )
})

test('OpenRouter :free reports free mode, calm, and asks the provider nothing', async () => {
  const app = makeApp()
  await withFakeProviders(
    () => ({ status: 500 }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: keyOf('or'), enabled: true })
      const agent = mainAgent(app, 'openrouter', 'deepseek/deepseek-chat:free')
      const snap = await getModelUsage(app, { agentId: agent.id })
      assert.equal(snap.mode, 'free')
      assert.equal(snap.tone, 'calm')
      assert.equal(snap.balance, undefined)
      assert.deepEqual(calls, [])
    },
  )
})

// ── DeepSeek ─────────────────────────────────────────────────────────────────────────────────────────────

test('DeepSeek: /user/balance prefers USD, and low and exhausted follow from what is left or from the account being unavailable', async () => {
  const app = makeApp()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 12, 0, 0) })
  let available = true
  let usd = '12.50'
  await withFakeProviders(
    () => ({
      body: {
        is_available: available,
        balance_infos: [
          { currency: 'CNY', total_balance: '5.00' },
          { currency: 'USD', total_balance: usd },
        ],
      },
    }),
    async (calls) => {
      const KEY = keyOf('ds')
      await app.providers.configure('deepseek', { apiKey: KEY, enabled: true })
      const agent = mainAgent(app, 'deepseek', 'deepseek-flash')

      const calm = await getModelUsage(app, { agentId: agent.id })
      assert.equal(calm.mode, 'api')
      assert.equal(calm.tone, 'calm')
      assert.equal(calm.balance?.currency, 'USD')
      assert.equal(calm.balance?.remainingUsd, 12.5)
      assert.deepEqual(calls, [{ path: '/user/balance', auth: `Bearer ${KEY}` }])

      available = false
      usd = '0.05'
      mock.timers.tick(10_000)
      const unavailable = await getModelUsage(app, { agentId: agent.id, refresh: true })
      assert.equal(unavailable.balance?.remainingUsd, 0.05)
      assert.equal(unavailable.tone, 'exhausted', 'the provider says the account cannot be used, whatever is left')

      available = true
      usd = '0.00'
      mock.timers.tick(10_000)
      assert.equal((await getModelUsage(app, { agentId: agent.id, refresh: true })).tone, 'exhausted')
    },
  )
  mock.timers.reset()
})

test('DeepSeek: a balance in another currency is shown in that currency, never taken for dollars', async () => {
  const app = makeApp()
  await withFakeProviders(
    () => ({ body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '40.00' }] } }),
    async () => {
      await app.providers.configure('deepseek', { apiKey: keyOf('ds'), enabled: true })
      const agent = mainAgent(app, 'deepseek', 'deepseek-flash')
      const snap = await getModelUsage(app, { agentId: agent.id })
      assert.equal(snap.balance?.currency, 'CNY')
      assert.equal(snap.balance?.remainingUsd, 40)
    },
  )
})

// ── The key is hers: where it goes, and what never leaves ────────────────────────────────────────────────

test('her key goes only to the provider\'s own address: a redirect to another origin does not carry it', async () => {
  const app = makeApp()
  const KEY = keyOf('or')
  let seenElsewhere: string | undefined = 'never called'
  await withMockServer(
    (req, res) => {
      seenElsewhere = req.headers.authorization as string | undefined
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { limit: 10, limit_remaining: 9 } }))
    },
    async (elsewhere) => {
      await withMockServer(
        (_req, res) => {
          res.writeHead(302, { location: `${elsewhere}/key` })
          res.end()
        },
        async (provider) => {
          await app.providers.configure('openrouter', { apiKey: KEY, baseUrl: `${provider}/api/v1`, enabled: true })
          const agent = mainAgent(app, 'openrouter', 'anthropic/claude-sonnet-4')
          const snap = await getModelUsage(app, { agentId: agent.id })
          assert.equal(seenElsewhere, undefined, 'the other origin never saw an Authorization header')
          assert.equal(JSON.stringify(snap).includes(KEY), false)
        },
      )
    },
  )
})

test('offline and 401 never throw or leak: the last balance is kept as stale, over HTTP with the app\'s token and no Face ID proof', async () => {
  const app = makeApp()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 12, 0, 0) })
  const KEY = keyOf('or')
  let failWith401 = false
  await withFakeProviders(
    () => (failWith401 ? { status: 401, body: { error: { message: `Invalid key ${KEY}` } } } : { body: { data: { limit: 5, limit_remaining: 4 } } }),
    async () => {
      await app.providers.configure('openrouter', { apiKey: KEY, enabled: true })
      const agent = mainAgent(app, 'openrouter', 'deepseek/deepseek-chat')
      const adminToken = 'a'.repeat(32)
      const auth = new Auth(app.db, { admin: adminToken, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
      const handle = createApi(app, auth, { get: () => null, set() {} })
      const apiServer = createServer((req, res) => void handle(req, res))
      await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
      const url = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}/api/model-usage?agentId=${encodeURIComponent(agent.id)}`
      const withToken = { headers: { authorization: `Bearer ${adminToken}` } }
      try {
        assert.equal((await fetch(url)).status, 401, 'without the app\'s token: refused')

        const ok = await fetch(url, withToken)
        assert.equal(ok.status, 200)
        const body: any = await ok.json()
        assert.equal(body.balance?.remainingUsd, 4)
        assert.equal(body.stale, undefined)

        failWith401 = true
        mock.timers.tick(3 * 3_600_000)
        const stale = await fetch(`${url}&refresh=1`, withToken)
        assert.equal(stale.status, 200)
        const text = await stale.text()
        assert.equal(text.includes(KEY), false, 'her key never appears in a response')
        assert.equal(text.includes('Invalid key'), false, 'neither does the provider\'s raw error')
        const staleBody = JSON.parse(text)
        assert.equal(staleBody.stale, true)
        assert.equal(staleBody.balance.remainingUsd, 4)
        const age = Date.parse(staleBody.refreshedAt) - Date.parse(staleBody.balance.updatedAt)
        assert.equal(Math.round(age / 60_000), 180, 'the balance carries its own time: three hours old, not "just now"')

        clearModelUsageCache('openrouter')
        const cold = await fetch(`${url}&refresh=1`, withToken)
        assert.equal(cold.status, 200)
        const coldText = await cold.text()
        assert.equal(coldText.includes(KEY), false)
        assert.equal(JSON.parse(coldText).balance, undefined)
      } finally {
        await new Promise<void>((resolve) => apiServer.close(() => resolve()))
      }
    },
  )
  mock.timers.reset()
})

// ── One read per key, and one at a time ──────────────────────────────────────────────────────────────────

test('a read begun with the old key does not fill the cache after she replaces the key', async () => {
  const app = makeApp()
  const OLD = keyOf('old')
  const NEW = keyOf('new')
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  await withFakeProviders(
    ({ auth }) => (auth === `Bearer ${OLD}` ? { gate, body: { data: { limit: 100, limit_remaining: 99 } } } : { body: { data: { limit: 7, limit_remaining: 6 } } }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: OLD, enabled: true })
      const agent = mainAgent(app, 'openrouter', 'a/b')
      const pending = getModelUsage(app, { agentId: agent.id })
      while (!calls.length) await new Promise((r) => setTimeout(r, 5))
      // She pastes the key of another account while the first answer is still on its way.
      await app.providers.configure('openrouter', { apiKey: NEW, enabled: true })
      release()
      const late = await pending
      assert.equal(late.balance, undefined, 'the late answer of the old account is not shown')
      assert.equal(balanceCache.has('openrouter'), false, 'and it did not fill the cache')
      const after = await getModelUsage(app, { agentId: agent.id })
      assert.equal(after.balance?.remainingUsd, 6, 'the new account is read afresh')
      assert.equal(calls.at(-1)?.auth, `Bearer ${NEW}`)
    },
  )
})

test('twenty taps on refresh are one call to the provider, and a tap right after another reads what it brought', async () => {
  const app = makeApp()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 12, 0, 0) })
  await withFakeProviders(
    () => ({ body: { data: { limit: 10, limit_remaining: 9 } } }),
    async (calls) => {
      await app.providers.configure('openrouter', { apiKey: keyOf('or'), enabled: true })
      const agent = mainAgent(app, 'openrouter', 'a/b')
      const snaps = await Promise.all(Array.from({ length: 20 }, () => getModelUsage(app, { agentId: agent.id, refresh: true })))
      assert.equal(calls.length, 1, 'twenty concurrent reads share one call')
      assert.ok(snaps.every((s) => s.balance?.remainingUsd === 9))

      await getModelUsage(app, { agentId: agent.id, refresh: true })
      assert.equal(calls.length, 1, 'a tap right after reads what the first one brought')

      mock.timers.tick(10_000)
      await getModelUsage(app, { agentId: agent.id, refresh: true })
      assert.equal(calls.length, 2, 'later, a tap looks again')
    },
  )
  mock.timers.reset()
})

// ── What Faro itself spent ───────────────────────────────────────────────────────────────────────────────

test('calls with no known price are counted apart: they are not zero dollars, and a priced call leaves no such count', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'groq', 'openai/gpt-oss-120b')
  seedSpend(app, { id: 'spd_unpriced', provider: 'groq', model: 'openai/gpt-oss-120b', agentId: agent.id, costUsd: null, unknown: true, input: 12_000, output: 900 })
  const snap = await getModelUsage(app, { agentId: agent.id })
  assert.equal(snap.spend.callsToday, 1)
  assert.equal(snap.spend.tokensToday, 12_900)
  assert.equal(snap.spend.todayUsd, 0)
  assert.equal(snap.spend.unknownCalls, 1, 'one call whose cost nobody knows')

  const priced = mainAgent(app, 'openai', 'gpt-5')
  seedSpend(app, { id: 'spd_priced', provider: 'openai', model: 'gpt-5', agentId: priced.id, costUsd: 0.42, input: 4000, output: 1000 })
  const other = await getModelUsage(app, { agentId: priced.id })
  assert.equal(cents(other.spend.todayUsd), 42)
  assert.equal(other.spend.unknownCalls, undefined)
})

test('API with her caps: no cap invents no balance; a cap is what is left, low under a fifth, and a refused credit marks it exhausted until a call goes through', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'openai', 'gpt-5')
  seedSpend(app, { id: 'o1', provider: 'openai', model: 'gpt-5', agentId: agent.id, costUsd: 0.42, input: 4000, output: 1000 })

  const noCap = await getModelUsage(app, { agentId: agent.id })
  assert.equal(noCap.mode, 'api')
  assert.equal(noCap.tone, 'calm')
  assert.equal(noCap.balance, undefined)
  assert.equal(cents(noCap.spend.todayUsd), 42)
  assert.equal(cents(noCap.spend.monthUsd), 42)
  assert.equal(noCap.spend.tokensToday, 5000)

  app.providers.budget.configure({ dailyUsd: 2, monthlyUsd: 20 })
  const capped = await getModelUsage(app, { agentId: agent.id })
  assert.equal(capped.balance?.source, 'budget')
  assert.equal(cents(capped.balance?.remainingUsd), 158)
  assert.equal(capped.spend.capDailyUsd, 2)
  assert.equal(capped.spend.capMonthlyUsd, 20)
  assert.equal(capped.spend.capPeriod, 'day')
  assert.equal(capped.tone, 'calm')

  seedSpend(app, { id: 'o2', provider: 'openai', model: 'gpt-5', agentId: agent.id, costUsd: 1.28, input: 10_000, output: 2000 })
  const low = await getModelUsage(app, { agentId: agent.id })
  assert.equal(cents(low.balance?.remainingUsd), 30)
  assert.equal(low.tone, 'low')

  noteProviderUsageError('openai', { status: 429, message: 'You exceeded your current quota (insufficient_quota)' })
  assert.equal((await getModelUsage(app, { agentId: agent.id })).tone, 'exhausted')
  noteProviderSuccess('openai')
  assert.equal((await getModelUsage(app, { agentId: agent.id })).tone, 'low')

  // The cap spent to the last cent is exhausted by itself.
  seedSpend(app, { id: 'o3', provider: 'openai', model: 'gpt-5', agentId: agent.id, costUsd: 0.3, input: 100, output: 100 })
  const spent = await getModelUsage(app, { agentId: agent.id })
  assert.equal(spent.tone, 'exhausted')
  assert.equal(spent.balance?.remainingUsd, 0)
})

test('a global and a per-agent cap together stay coherent: the one that would stop the next call first is the one shown', async () => {
  const app = makeApp()
  const other = mainAgent(app, 'openai', 'gpt-5')
  const spec = app.agents.create({ template: 'specialist', role: 'specialist', name: 'S', provider: 'openai', model: 'gpt-5', reasoning: 'off' } as any)
  app.providers.budget.configure({ dailyUsd: 10, agents: { [spec.id]: { dailyUsd: 3 } } })
  seedSpend(app, { id: 'g1', provider: 'openai', model: 'gpt-5', agentId: other.id, costUsd: 5 })

  const own = await getModelUsage(app, { agentId: spec.id })
  assert.equal(own.spend.capUsd, 3)
  assert.equal(own.spend.remainingCapUsd, 3, 'its own cap of 3 stops it before the 5 that are left of the global one')

  seedSpend(app, { id: 'g2', provider: 'openai', model: 'gpt-5', agentId: other.id, costUsd: 3.5 })
  const global = await getModelUsage(app, { agentId: spec.id })
  assert.equal(cents(global.spend.remainingCapUsd), 150)
  assert.equal(global.spend.capUsd, 10)
  assert.ok((global.spend.remainingCapUsd ?? 0) <= global.spend.capUsd!)
  assert.equal(global.balance?.totalUsd, 10)
  assert.equal(global.tone, 'low')
})

// ── Plans, free models, and what a provider's headers say ────────────────────────────────────────────────

test('ChatGPT plan: counts its own calls and tokens (today and seven days), marks the limit reached and lifts it on the next call', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'chatgpt', 'gpt-5')
  const day = (back: number) => localDay(new Date(Date.now() - back * 86_400_000))
  seedSpend(app, { id: 'c1', provider: 'chatgpt', model: 'gpt-5', agentId: agent.id, input: 1200, output: 300, priceSource: 'subscription' })
  seedSpend(app, { id: 'c2', provider: 'chatgpt', model: 'gpt-5-mini', agentId: agent.id, input: 800, output: 200, priceSource: 'subscription' })
  seedSpend(app, { id: 'c3', provider: 'chatgpt', model: 'gpt-5', agentId: agent.id, day: day(3), input: 3000, output: 500, priceSource: 'subscription' })
  seedSpend(app, { id: 'c4', provider: 'chatgpt', model: 'gpt-5', agentId: agent.id, day: day(10), input: 9000, output: 1000, priceSource: 'subscription' })

  const calm = await getModelUsage(app, { agentId: agent.id })
  assert.equal(calm.mode, 'subscription')
  assert.equal(calm.tone, 'calm')
  assert.equal(calm.balance, undefined)
  assert.deepEqual(
    { today: calm.subscription?.callsToday, week: calm.subscription?.calls7d, tokens: calm.subscription?.tokensToday, tokensWeek: calm.subscription?.tokens7d, reached: calm.subscription?.limitReached },
    { today: 2, week: 3, tokens: 2500, tokensWeek: 6000, reached: false },
  )
  assert.match(calm.subscription?.manageUrl ?? '', /^https:\/\/chatgpt\.com\//)

  noteProviderUsageError('chatgpt', { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit exceeded' })
  const limited = await getModelUsage(app, { agentId: agent.id })
  assert.equal(limited.tone, 'exhausted')
  assert.equal(limited.subscription?.limitReached, true)

  noteProviderSuccess('chatgpt')
  const back = await getModelUsage(app, { agentId: agent.id })
  assert.equal(back.tone, 'calm')
  assert.equal(back.subscription?.limitReached, false)
})

test('a plan limit with a time to come back lifts itself once that time has passed', async () => {
  const app = makeApp()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 12, 0, 0) })
  const agent = mainAgent(app, 'chatgpt', 'gpt-5')
  noteProviderUsageError('chatgpt', { code: 'subscription_sharing_usage_limit_exceeded', headers: new Headers({ 'retry-after': '600' }) })
  const limited = await getModelUsage(app, { agentId: agent.id })
  assert.equal(limited.tone, 'exhausted')
  assert.equal(Date.parse(limited.subscription!.resetAt!) - Date.now(), 600_000)
  mock.timers.tick(601_000)
  const open = await getModelUsage(app, { agentId: agent.id })
  assert.equal(open.tone, 'calm')
  assert.equal(open.subscription?.limitReached, false)
  mock.timers.reset()
})

test('a provider\'s per-minute request windows are neither her balance nor her plan: they never set the tone or a figure', async () => {
  const app = makeApp()
  const groq = mainAgent(app, 'groq', 'openai/gpt-oss-120b')
  noteProviderResponse('groq', new Headers({ 'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '8s' }), { status: 200 })
  const empty = await getModelUsage(app, { agentId: groq.id })
  assert.equal(empty.tone, 'calm', 'a window that resets in eight seconds is not an empty wallet')
  assert.equal(empty.balance, undefined)
  assert.equal('rateLimit' in empty, false)

  const plan = mainAgent(app, 'chatgpt', 'gpt-5')
  noteProviderResponse('chatgpt', new Headers({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '72', 'x-ratelimit-reset-requests': '30s' }), { status: 200 })
  const chatgpt = await getModelUsage(app, { agentId: plan.id })
  assert.equal(chatgpt.mode, 'subscription')
  assert.equal(chatgpt.tone, 'calm')
  assert.equal(chatgpt.balance, undefined)
  // Its figures, not when it was read: that time may hold «72» by chance (it made this test fail now and then).
  assert.equal(JSON.stringify({ ...chatgpt, refreshedAt: undefined }).includes('72'), false, 'a request window of the API is not the share of her plan that is left')

  const claude = app.agents.create({ template: 'specialist', role: 'specialist', name: 'Claude', provider: 'anthropic', model: 'claude-sonnet-5', reasoning: 'off' } as any)
  noteProviderResponse('anthropic', new Headers({ 'anthropic-ratelimit-tokens-limit': '100000', 'anthropic-ratelimit-tokens-remaining': '10000' }), { status: 200 })
  assert.equal((await getModelUsage(app, { agentId: claude.id })).tone, 'calm')
})

test('a plain "too many requests" (retry-after, no word of credit) leaves her balance and tone alone', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'chatgpt', 'gpt-5')
  noteProviderUsageError('chatgpt', { status: 429, message: 'Too many requests', headers: new Headers({ 'retry-after': '30' }) })
  const snap = await getModelUsage(app, { agentId: agent.id })
  assert.equal(snap.tone, 'calm')
  assert.equal(snap.subscription?.limitReached, false)
})

test('Venice: the balance header on a chat call is her balance (USD first, DIEM when there are no dollars), and 402 marks it exhausted', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'venice', 'qwen-3-8-flash')
  noteProviderResponse('venice', new Headers({ 'x-venice-balance-usd': '6.75', 'x-venice-balance-diem': '1.25', 'x-ratelimit-remaining-requests': '2' }), { status: 200 })
  const usd = await getModelUsage(app, { agentId: agent.id })
  assert.equal(usd.mode, 'api')
  assert.equal(usd.tone, 'calm')
  assert.equal(usd.balance?.source, 'header')
  assert.equal(usd.balance?.currency, 'USD')
  assert.equal(usd.balance?.remainingUsd, 6.75)

  noteProviderResponse('venice', new Headers({ 'x-venice-balance-usd': '0', 'x-venice-balance-diem': '4.5' }), { status: 200 })
  const diem = await getModelUsage(app, { agentId: agent.id })
  assert.equal(diem.balance?.currency, 'DIEM')
  assert.equal(diem.balance?.remainingUsd, 4.5)

  noteProviderUsageError('venice', { status: 402, message: 'insufficient credits' })
  assert.equal((await getModelUsage(app, { agentId: agent.id })).tone, 'exhausted')
})

test('Venice: the answer to a call sent with the key she has since changed does not set the new account\'s balance', async () => {
  const app = makeApp()
  await app.providers.configure('venice', { apiKey: keyOf('v-old'), enabled: true })
  const agent = mainAgent(app, 'venice', 'qwen-3-8-flash')
  const sentWith = usageGeneration('venice')
  // The call is on its way; she pastes the key of another account; its answer arrives after.
  await app.providers.configure('venice', { apiKey: keyOf('v-new'), enabled: true })
  noteProviderResponse('venice', new Headers({ 'x-venice-balance-usd': '99.50' }), { status: 200, generation: sentWith })
  assert.equal((await getModelUsage(app, { agentId: agent.id })).balance, undefined, 'the old account\'s balance is not shown as hers')
  // A call sent with the new key is.
  noteProviderResponse('venice', new Headers({ 'x-venice-balance-usd': '3.25' }), { status: 200, generation: usageGeneration('venice') })
  assert.equal((await getModelUsage(app, { agentId: agent.id })).balance?.remainingUsd, 3.25)
})

test('a local model is free and calm, and its calls and tokens are the real ones', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'local', 'llama3.2')
  seedSpend(app, { id: 'l1', provider: 'local', model: 'llama3.2', agentId: agent.id, input: 500, output: 250, priceSource: 'free' })
  const snap = await getModelUsage(app, { agentId: agent.id })
  assert.equal(snap.mode, 'free')
  assert.equal(snap.tone, 'calm')
  assert.equal(snap.balance, undefined)
  assert.equal(snap.spend.callsToday, 1)
  assert.equal(snap.spend.tokensToday, 750)
})

test('an unknown agent id answers with the main agent instead of failing', async () => {
  const app = makeApp()
  const main = mainAgent(app, 'local', 'llama3.2')
  const snap = await getModelUsage(app, { agentId: 'agt_nobody' })
  assert.equal(snap.providerId, main.provider)
  assert.equal(snap.model, main.model)
  assert.equal(snap.mode, 'free')
})

// ── Passive capture through the real adapters ────────────────────────────────────────────────────────────

test('through the real Venice and Anthropic adapters: Venice\'s balance header is kept, Anthropic\'s request windows change nothing', async () => {
  const app = makeApp()
  await withMockServer(
    (req, res) => {
      if (req.url?.startsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'qwen-3-8-flash', model_spec: { name: 'Qwen 3', capabilities: { supportsFunctionCalling: true }, pricing: { input: { usd: 0.1 }, output: { usd: 0.2 } } } }] }))
        return
      }
      if (req.url?.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-venice-balance-usd': '9.15', 'x-ratelimit-limit-requests': '60', 'x-ratelimit-remaining-requests': '1' })
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hola' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (req.url?.endsWith('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-requests-limit': '100', 'anthropic-ratelimit-requests-remaining': '3' })
        res.end(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50 } } })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n` +
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        )
        return
      }
      res.writeHead(404)
      res.end()
    },
    async (base) => {
      await app.providers.configure('venice', { apiKey: keyOf('vn'), baseUrl: base, enabled: true })
      const venice = mainAgent(app, 'venice', 'qwen-3-8-flash')
      const request = (provider: string, model: string, agentId: string) => ({ model, system: 'sys', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], reasoning: 'off' as const, cacheKey: `agent:${agentId}`, userId: 'u1', agentId })
      for await (const _ of app.providers.get('venice').chat(request('venice', 'qwen-3-8-flash', venice.id), await app.providers.config('venice'))) {
        // consume the stream
      }
      const v = await getModelUsage(app, { agentId: venice.id })
      assert.equal(v.balance?.source, 'header')
      assert.equal(v.balance?.remainingUsd, 9.15)
      assert.equal(v.tone, 'calm', 'one request left in the minute is not a low wallet')
      assert.equal(v.spend.callsToday, 1)

      await app.providers.configure('anthropic', { apiKey: keyOf('an'), baseUrl: base, enabled: true })
      const claude = app.agents.create({ template: 'specialist', role: 'specialist', name: 'A', provider: 'anthropic', model: 'claude-sonnet-5', reasoning: 'off' } as any)
      for await (const _ of app.providers.get('anthropic').chat(request('anthropic', 'claude-sonnet-5', claude.id), await app.providers.config('anthropic'))) {
        // consume the stream
      }
      const a = await getModelUsage(app, { agentId: claude.id })
      assert.equal(a.tone, 'calm')
      assert.equal(a.balance, undefined)
      assert.equal(a.spend.callsToday, 1)
    },
  )
})

// ── Hostile input ────────────────────────────────────────────────────────────────────────────────────────

test('hostile reset and retry-after values never throw and are read in linear time', async () => {
  const app = makeApp()
  const agent = mainAgent(app, 'openai', 'gpt-5')
  const nasty = ['1'.repeat(16_000) + 'x', '1.'.repeat(8_000), '1d'.repeat(8_000), '1h1m'.repeat(4_000), '9'.repeat(16_000), '0.'.repeat(8_000) + 'ms', ' '.repeat(16_000) + '5s', '1m' + 's'.repeat(15_000), '99999999999999999', '9999999999999999d']
  for (const raw of nasty) {
    const t0 = performance.now()
    assert.doesNotThrow(() => parseResetAt(raw))
    assert.ok(performance.now() - t0 < 50, `parseResetAt took ${performance.now() - t0} ms for ${raw.slice(0, 12)}… (${raw.length})`)
  }
  assert.doesNotThrow(() => noteProviderResponse('openai', new Headers({ 'x-venice-balance-usd': '1e308', 'x-venice-balance-diem': '-3', 'retry-after': nasty[0]! }), { status: 200 }))
  assert.doesNotThrow(() => noteProviderUsageError('openai', { status: 429, message: 'insufficient_quota', headers: new Headers({ 'retry-after': '99999999999999999' }) }))
  const snap = await getModelUsage(app, { agentId: agent.id })
  assert.equal(snap.tone, 'exhausted', 'a refused credit still counts')
})
