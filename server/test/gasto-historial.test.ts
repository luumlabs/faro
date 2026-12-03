import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * docs/visual/diseno-finanzas.md §4.7, phase 4: GET /api/budget/history, what her AIs cost for «Tus IAs».
 *  - By day and provider, by model and by agent, from the ledger every call is written in; nothing estimated.
 *  - A call whose cost is not known counts as a call and never as 0; what is set aside for it is held, not spent.
 *  - What Faro did on its own is apart; calls on her plan and on her Mac say so, so their 0 is never read as money.
 *  - Badly written dates, a start after the end or more than 400 days: 400 with her sentence. No Face ID: it is a read.
 *  - The sums are the cap's: today and this month agree with GET /api/budget.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { moneyRoutes } = await import('../src/api/money.ts')
const { localDay, localMonth, HISTORY_DAYS } = await import('../src/services/budget.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { UserError } = await import('../src/util.ts')
import type { App as AppT } from '../src/app.ts'
import type { SpendHistory } from '../../shared/spend-history.ts'

const ADMIN = 'a'.repeat(32)
const cleanup: (() => void)[] = []
after(() => cleanup.reverse().forEach((f) => f()))

function scene() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-gasto-'))
  const app = new App({ dataDir: dir })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return app
}

let n = 0
/** One row of the ledger as Budget writes it (reserve, then settle, keep or record). */
function spend(app: AppT, row: { day: string; provider: string; model?: string; agent?: string | null; cost?: number | null; reserved?: number; unknown?: boolean; alone?: boolean; state?: 'reserved' | 'settled' | 'kept'; source?: string | null }) {
  app.db.insert('model_spend', {
    id: `spd_t${++n}`,
    created_at: `${row.day}T10:00:00.000Z`,
    day: row.day,
    month: row.day.slice(0, 7),
    agent_id: row.agent === undefined ? 'agt_a' : row.agent,
    provider: row.provider,
    model: row.model ?? 'm1',
    purpose: 'chat',
    alone: row.alone ? 1 : 0,
    state: row.state ?? 'settled',
    reserved_usd: row.reserved ?? 0,
    cost_usd: row.cost === undefined ? 0.1 : row.cost,
    unknown: row.unknown ? 1 : 0,
    price_source: row.source === undefined ? 'catalog' : row.source,
  })
}

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} ≠ ${b}`)

test('by day and provider: known costs are spent, unknown ones are calls and held, Faro on its own apart, a plan and a Mac named', () => {
  const app = scene()
  const budget = app.providers.budget
  const [d1, d2, before, afterEnd] = ['2026-10-03', '2026-10-04', '2026-10-02', '2026-10-05']
  spend(app, { day: d1, provider: 'anthropic', cost: 0.1 })
  spend(app, { day: d1, provider: 'anthropic', cost: 0.25, model: 'm2' })
  spend(app, { day: d1, provider: 'anthropic', cost: 0.05, alone: true })
  // No price: settled without a cost, its reservation still counts.
  spend(app, { day: d1, provider: 'anthropic', cost: null, unknown: true, reserved: 0.3, source: null })
  // Failed after it was sent: kept at what was set aside.
  spend(app, { day: d1, provider: 'openai', cost: null, state: 'kept', reserved: 0.2 })
  spend(app, { day: d2, provider: 'chatgpt', cost: 0, source: 'subscription' })
  spend(app, { day: d2, provider: 'chatgpt', cost: 0, source: 'subscription', alone: true })
  spend(app, { day: d2, provider: 'ollama', cost: 0, source: 'free', agent: null })
  spend(app, { day: before, provider: 'anthropic', cost: 9 })
  spend(app, { day: afterEnd, provider: 'anthropic', cost: 9 })

  const h = budget.history(d1, d2)
  assert.equal(h.from, d1)
  assert.equal(h.to, d2)
  assert.deepEqual(h.cells.map((c) => `${c.day} ${c.provider}`), [`${d1} anthropic`, `${d1} openai`, `${d2} chatgpt`, `${d2} ollama`])
  const [a, o, plan, local] = h.cells
  near(a!.spentUsd, 0.4, 'anthropic spent')
  near(a!.heldUsd, 0.3, 'anthropic held')
  assert.equal(a!.calls, 4)
  assert.equal(a!.unknownCalls, 1)
  near(a!.aloneUsd, 0.05, 'on its own')
  assert.equal(a!.aloneCalls, 1)
  assert.deepEqual([o!.spentUsd, o!.heldUsd, o!.calls, o!.unknownCalls], [0, 0.2, 1, 0])
  assert.deepEqual([plan!.spentUsd, plan!.calls, plan!.planCalls, plan!.localCalls, plan!.aloneCalls], [0, 2, 2, 0, 1])
  assert.deepEqual([local!.calls, local!.planCalls, local!.localCalls], [1, 0, 1])
  // Models and agents: the same sums, the most spent and set aside first (what the cap counts), then the most calls.
  assert.deepEqual(h.models.map((m) => `${m.provider}/${m.model}`), ['anthropic/m1', 'anthropic/m2', 'openai/m1', 'chatgpt/m1', 'ollama/m1'])
  near(h.models[0]!.spentUsd, 0.15, 'anthropic/m1 spent')
  near(h.models[0]!.heldUsd, 0.3, 'anthropic/m1 held')
  assert.equal(h.models[0]!.unknownCalls, 1)
  assert.deepEqual(h.agents.map((g) => [g.agentId, g.name, g.calls]), [['agt_a', null, 7], [null, null, 1]])
  assert.deepEqual(h.caps, { dailyUsd: null, monthlyUsd: null, aloneDailyUsd: 2 })
})

test('agents are named as she named them; a day with no calls is not invented; caps are hers', () => {
  const app = scene()
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { name: 'Lupe' })
  spend(app, { day: '2026-09-01', provider: 'anthropic', agent: agent.id, cost: 1.5 })
  spend(app, { day: '2026-09-03', provider: 'anthropic', agent: 'agt_borrado', cost: 0.5 })
  app.providers.budget.configure({ dailyUsd: 3, monthlyUsd: 40 })
  app.db.setSetting('proactivity.dailyUsd', 0)
  const h = app.providers.budget.history('2026-09-01', '2026-09-30')
  assert.deepEqual(h.cells.map((c) => c.day), ['2026-09-01', '2026-09-03'])
  assert.deepEqual(h.agents.map((g) => [g.agentId, g.name]), [[agent.id, app.agents.get(agent.id).name], ['agt_borrado', null]])
  assert.deepEqual(h.caps, { dailyUsd: 3, monthlyUsd: 40, aloneDailyUsd: null })
  const empty = app.providers.budget.history('2025-01-01', '2025-01-31')
  assert.deepEqual([empty.cells, empty.models, empty.agents], [[], [], []])
})

test('dates: written as AAAA-MM-DD and real, the start first, 400 days at most; by default this month up to today', () => {
  const app = scene()
  const budget = app.providers.budget
  const fails = (from: string | null, to: string | null, re: RegExp) =>
    assert.throws(
      () => budget.history(from, to),
      (e: unknown) => e instanceof UserError && e.status === 400 && re.test(e.message),
      `${from} → ${to}`,
    )
  for (const bad of ['2026-1-01', '2026-02-30', 'hoy', '2026-11-01T00:00', '26-11-01', '2026-13-01', '0050-01-01']) fails(bad, '2026-11-02', /AAAA-MM-DD/)
  fails('2026-11-01', '2026-11-31', /AAAA-MM-DD/)
  fails('2026-11-02', '2026-11-01', /antes que la del final/)
  fails('2025-01-01', '2026-02-05', /Como mucho 400 días/)
  assert.equal(HISTORY_DAYS, 400)
  // 400 days, both ends included, is allowed.
  assert.ok(budget.history('2025-01-01', '2026-02-04'))
  const byDefault = budget.history()
  assert.deepEqual([byDefault.from, byDefault.to], [`${localMonth()}-01`, localDay()])
  assert.deepEqual([budget.history(null, '').from, budget.history('', null).to], [`${localMonth()}-01`, localDay()])
  setLanguage('en')
  try {
    fails('ayer', null, /^Dates go as YYYY-MM-DD/)
  } finally {
    setLanguage('es')
  }
})

test('the sums are the cap’s: today and this month agree with what GET /api/budget says', () => {
  const app = scene()
  const budget = app.providers.budget
  const today = localDay()
  const first = `${localMonth()}-01`
  // Through the cap itself: a priced call settled, one in flight, one without a price.
  const priced = budget.reserve({ provider: 'anthropic', providerLabel: 'Anthropic', model: 'm', agentId: 'agt_a', purpose: 'chat', price: { input: 1, output: 20, source: 'catalog' }, estimateUsd: 0.04 })
  budget.settle(priced, { input: 100, output: 1000, cachedInput: 0 }, { input: 1, output: 20, source: 'catalog' })
  budget.reserve({ provider: 'openai', providerLabel: 'OpenAI', model: 'm', agentId: 'agt_a', purpose: 'chat', price: { input: 1, output: 20, source: 'catalog' }, estimateUsd: 0.07 })
  const blind = budget.reserve({ provider: 'mistral', providerLabel: 'Mistral', model: 'x', purpose: 'chat', price: undefined, estimateUsd: 0 })
  budget.settle(blind, { input: 0, output: 0, cachedInput: 0 }, undefined)
  budget.record({ provider: 'openai', model: 'image', purpose: 'image', costUsd: 0.04 })
  // Earlier this month, and a year before (outside).
  if (first !== today) spend(app, { day: first, provider: 'anthropic', cost: 1.25 })
  spend(app, { day: `${String(Number(today.slice(0, 4)) - 1)}${today.slice(4, 7)}-01`, provider: 'anthropic', cost: 50 })
  const status = budget.status()
  const sum = (h: SpendHistory) => h.cells.reduce((s, c) => ({ spent: s.spent + c.spentUsd, held: s.held + c.heldUsd, calls: s.calls + c.calls, unknown: s.unknown + c.unknownCalls }), { spent: 0, held: 0, calls: 0, unknown: 0 })
  const day = sum(budget.history(today, today))
  near(day.spent, status.today.spentUsd, 'today spent')
  near(day.held, status.today.heldUsd, 'today held')
  assert.deepEqual([day.calls, day.unknown], [status.today.calls, status.today.unknownCalls])
  assert.deepEqual([day.calls, day.unknown], [4, 1])
  const month = sum(budget.history(first, today))
  near(month.spent, status.thisMonth.spentUsd, 'month spent')
  near(month.held, status.thisMonth.heldUsd, 'month held')
  assert.deepEqual([month.calls, month.unknown], [status.thisMonth.calls, status.thisMonth.unknownCalls])
})

test('the route: JSON for her, 400 with her sentence, and never a Face ID proof (it moves no money)', async () => {
  const app = scene()
  spend(app, { day: '2026-10-03', provider: 'anthropic', cost: 0.5 })
  app.db.run("UPDATE model_spend SET input=400, cached=100, cache_read_reported=1 WHERE provider='anthropic'")
  const route = moneyRoutes(app, 0).find((r) => r.method === 'GET' && r.path === '/api/budget/history')!
  assert.ok(route && !route.desktopOnly, 'her phone reads it too')
  const read = route.handler({ body: {}, query: new URLSearchParams('from=2026-10-01&to=2026-10-31'), who: {} as any, prove: () => assert.fail('a read of hers asks for no proof') }) as SpendHistory
  assert.equal(read.cells.length, 1)

  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const get = async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } })
    return { status: r.status, json: (await r.json()) as any }
  }
  const ok = await get('/api/budget/history?from=2026-10-01&to=2026-10-31')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.promptCache, [{ provider: 'anthropic', model: 'm1', purpose: 'chat', callsWithInput: 1,
    totalInputTokens: 400, measuredCalls: 1, measuredInputTokens: 400, cachedInputTokens: 100, hitRate: 0.25 }])
  assert.equal(ok.json.cells[0].provider, 'anthropic')
  assert.equal(ok.json.cells[0].spentUsd, 0.5)
  const bad = await get('/api/budget/history?from=2026-10-31&to=2026-10-01')
  assert.equal(bad.status, 400)
  assert.match(bad.json.error, /La fecha de inicio va antes que la del final/)
  // The cap's own route is as it was.
  assert.equal((await get('/api/budget')).status, 200)
})

test('upgrading an earlier ledger preserves unknown historical zeros and a previously recorded positive cache read', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { Db, MIGRATIONS } = await import('../src/db.ts')
  const { Budget } = await import('../src/services/budget.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-cache-read-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prior = new DatabaseSync(join(dir, 'faro.db'))
  const at = MIGRATIONS.findIndex(sql => sql.includes('ALTER TABLE model_spend ADD COLUMN cache_read_reported'))
  assert.ok(at > 0)
  prior.exec('CREATE TABLE schema_version(version INTEGER NOT NULL)')
  prior.prepare('INSERT INTO schema_version VALUES (?)').run(at)
  for (const migration of MIGRATIONS.slice(0, at)) prior.exec(migration)
  const insert = prior.prepare(`INSERT INTO model_spend(id,created_at,day,month,provider,model,state,input,cached,cost_usd)
    VALUES(?, '2026-01-01T08:00:00Z','2026-01-01','2026-01','fixture','historic','settled',?,?,1)`)
  insert.run('zero', 800, 0)
  insert.run('hit', 200, 50)
  prior.close()
  const upgraded = new Db(dir)
  try {
    const row = new Budget(upgraded).history('2026-01-01','2026-01-01').promptCache![0]!
    assert.deepEqual(row, { provider: 'fixture', model: 'historic', purpose: 'chat', callsWithInput: 2,
      totalInputTokens: 1000, measuredCalls: 1, measuredInputTokens: 200, cachedInputTokens: 50, hitRate: 0.25 })
    assert.equal(upgraded.get('SELECT SUM(cost_usd) AS usd FROM model_spend')?.usd, 2)
  } finally { upgraded.close() }
})
