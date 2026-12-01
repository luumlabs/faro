import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'
import { broadPublicMerchantName } from '../../shared/banking-categories.ts'

// The search without Venice paces itself (tools/web.ts duck); these tests answer it themselves and do not wait.
const { duck: searchPace } = await import('../src/tools/web.ts')
searchPace.gapMs = 0
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview } = await import('../src/services/finance-review.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { webTools } = await import('../src/tools/web.ts')
const { bus } = await import('../src/bus.ts')
const { openAICompatChat } = await import('../src/providers/openai-compat.ts')
const { chatgpt } = await import('../src/providers/chatgpt.ts')
const { answerAsk, getAsk } = await import('../src/services/attention.ts')
const search = financeTools.find(t => t.name === 'finance_merchant_search')!
const settle = async () => { for (let n = 0; n < 12; n++) await new Promise(r => setImmediate(r)) }
const rows = [
  { id: 'broad-one', description: '7-ELEVEN 55555 88 PRIVATE_STREET TESTCITY 33333 OH USA' },
  { id: 'broad-two', description: 'Amazon 999999 PRIVATE_REFERENCE' },
  { id: 'independent', description: 'Nebula Apothecary LLC' },
]
async function authorized(t: any) {
  const f = await fixture(t), calls: any[] = []
  f.banking.setAccess(f.principal.id, 'transactions')
  for (const scope of ['memory', 'ask']) f.app.broker.addGrant({ ownerAgentId: f.principal.id, peerAgentId: f.agent.id, scope, mode: 'read', createdBy: 'synthetic-user' })
  const memory = f.app.memory.remember({ content: '7-ELEVEN: el contexto compartido no identifica una compra concreta.', kind: 'fact', agentId: f.principal.id, visibility: 'shared' })
  const providerId = 'automatic-boundary-fixture'
  const provider: any = { id: providerId, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://never-called.invalid', description: '', cacheStrategy: '', async models() { return [{ id: 'fixture', tools: true }] }, async *chat(req: any) {
    calls.push(req)
    yield { type: 'done', usage: { input: 1, output: 1, cachedInput: 0 }, finishReason: 'stop', message: { role: 'assistant', content: JSON.stringify({ answer: 'No consta una compra concreta.', references: [memory.id] }) } }
  } }
  PROVIDERS.push(provider)
  t.after(() => { const index = PROVIDERS.indexOf(provider); if (index >= 0) PROVIDERS.splice(index, 1) })
  f.app.agents.update(f.principal.id, { provider: providerId, model: 'fixture' })
  t.mock.method(f.app.providers, 'modelInfo', async () => ({ id: 'fixture', label: 'Fixture', tools: true }))
  t.mock.method(f.app.providers, 'price', async () => undefined)
  const revoke = (change: 'lease' | 'principal' | 'cancel') => {
    if (change === 'lease') f.app.db.update('banking_reviews', f.row().id, { token: 'replaced-lease' })
    if (change === 'principal') { const other = f.app.agents.create({ template: 'research', provider: 'local', model: 'fixture' }); f.app.agents.update(other.id, { role: 'main' }) }
    if (change === 'cancel') f.controller.abort()
  }
  return { ...f, calls, provider, revoke }
}
async function fixture(t: any, entries = rows) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-auto-consult-')), app = new App({ dataDir: dir, realMac: false })
  // These pin the consultation's permission card, which she only gets in «Preguntar»; in automatic mode the
  // consultation runs (or closes with its reason) with no card: test/collaboration.test.ts and the last test here.
  app.db.setSetting('autonomy', 'ask')
  app.financeReview.stop()
  app.db.setSetting('memory.reflectDelayMs', 3_600_000); app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('proactivity', 'auto'); app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  const adapter = new BankAdapters()
  adapter.read = async () => ({ warnings: [], accounts: [{ id: 'PRIVATE_ACCOUNT', provider: 'akahu', name: 'PRIVATE_ACCOUNT_NAME', institution: 'Synthetic', currency: 'USD', balance: 123.45, balanceAt: null }], transactions: entries.map(t => ({ ...t, accountId: 'PRIVATE_ACCOUNT', amount: -19.37, date: '2026-11-08T00:00:00Z', pending: false })) })
  const banking = new Banking(app.db, app.secrets, adapter)
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })
  const agent = app.agents.create({ template: 'finance', provider: 'local', model: 'fixture', tools: ['finance', 'web', 'notify', 'visuals'] })
  const principal = app.agents.create({ template: 'main', name: 'Synthetic Principal', role: 'main', provider: 'local', model: 'fixture' })
  app.db.setSetting('banking.agent', agent.id); banking.setAccess(agent.id, 'transactions'); banking.setAccess(principal.id, 'balances')
  t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid', extra: {} }))
  const queued: { conversationId: string; item: QueueItem }[] = [], active = new Set<string>()
  t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => { queued.push({ conversationId, item }); active.add(conversationId); return { runId: `run-${queued.length}`, queued: false } })
  t.mock.method(app.runtime, 'isRunning', (conversationId: string) => active.has(conversationId))
  t.mock.method(app.runtime, 'resume', () => true)
  t.mock.method(app.runtime, 'stop', (conversationId: string) => { active.delete(conversationId); return true })
  const queries: string[] = []
  const fetch = t.mock.method(globalThis, 'fetch', async (input: any) => {
    const url = new URL(String(input)); assert.match(url.hostname, /duckduckgo/); queries.push(url.searchParams.get('q')!)
    return new Response('<a class="result__a" href="https://public-retailer.example/about">Public retailer</a><a class="result__snippet">PRIVATE_WEB_TEXT must not enter a context question.</a>')
  })
  await banking.connect('akahu', { appToken: 'fixture', userToken: 'fixture' })
  await app.financeReview.configure(true)
  const conversationId = app.db.setting<string>('banking.review.conversation', '')
  const controller = new AbortController()
  const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agent.id), conversationId, runId: 'synthetic-tool-run', signal: controller.signal, depth: 0, background: true, pass: true, tainted: true, ...extra })
  const page = (await app.financeReview.candidates(ctx(), {})).transactions
  const row = () => app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', app.db.setting('banking.review.current', ''))!
  const complete = async () => { active.delete(conversationId); queued.at(-1)!.item.done?.('Synthetic completion'); await settle() }
  const research = (index = 0, context = ctx()) => search.run({ transactionId: entries[index]!.id, merchant: index === 0 ? '7-ELEVEN' : index === 1 ? 'Amazon' : 'Nebula Apothecary LLC' }, context)
  const request = () => app.db.get<any>('SELECT * FROM collaboration_requests ORDER BY created_at LIMIT 1')
  const bindings = () => app.db.setting<any[]>('banking.review.consultations', [])
  const prepare = (index = 0, name = index ? 'Amazon' : '7-ELEVEN') => {
    const current = page.find(r => r.id === entries[index]!.id)!
    const receipt = app.financeReview.recordResearch(ctx(), current.fingerprint, name, 'https://public-retailer.example/about')
    return { receipt, token: row().token, current }
  }
  t.after(async () => { active.clear(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, banking, agent, principal, controller, ctx, page, row, queued, active, complete, research, request, bindings, prepare, fetch, queries }
}

test('a real merchant tool receipt starts one scoped permission request with only the validated public name', async t => {
  const f = await fixture(t), result = await f.research()
  const request = f.request(), payload = JSON.parse(request.payload), bound = f.bindings()[0]
  assert.equal(request.state, 'pending_permission'); assert.equal(request.recipient_id, f.principal.id)
  assert.equal(payload.permission.duration.kind, 'once'); assert.equal(payload.permission.operation, 'knowledge')
  assert.match(payload.question, /«7-ELEVEN»/); assert.match(payload.question, /unknown/)
  assert.doesNotMatch(payload.question, /PRIVATE|55555|33333|999999|19[.,]37|2026|fingerprint|broad-one/)
  assert.ok(payload.permission.sharedData.every((entry: any) => !/PRIVATE|19[.,]37/.test(JSON.stringify(entry))))
  assert.deepEqual(bound.transactions, [{ transactionId: 'broad-one', expectedFingerprint: f.page.find(r => r.id === 'broad-one')!.fingerprint }])
  assert.equal(bound.humanMessageId, null); assert.equal(f.app.collaboration.grants().length, 0)
  assert.equal(f.banking.access(f.principal.id), 'balances'); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  assert.equal((await f.banking.view()).transactions.every(t => !t.category), true)
  assert.match(result.content, /Consulta de contexto al principal/); assert.equal(result.endTurn, false)
  await f.research(1); await f.research(0)
  assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.app.approvals.list('pending').length, 1)
  assert.equal(f.bindings().length, 1)
})

test('a single remaining ambiguous purchase ends the pass with its permission card, not a new human question', async t => {
  const f = await fixture(t, [rows[0]!]), result = await f.research()
  assert.equal(result.endTurn, true)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).state, 'needs_input')
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  assert.equal(f.app.collaboration.list().length, 1)
})

test('real Runtime proactively consults from its merchant call without a model-selected finance_consult', async t => {
  const f = await fixture(t)
  await f.complete()
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  let turn = 0
  const providerId = 'automatic-finance-consult-fixture'
  PROVIDERS.push({ id: providerId, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'fixture', tools: true }] }, async *chat(req: any) {
      assert.equal(req.agentId, f.agent.id, 'No principal model runs before the required permission')
      const calls = turn === 0 ? [{ id: 'page', name: 'finance_review_candidates', arguments: '{}' }]
        : turn === 1 ? [{ id: 'research', name: 'finance_merchant_search', arguments: JSON.stringify({ transactionId: 'broad-one', merchant: '7-ELEVEN' }) }] : []
      if (turn === 2) {
        const result = [...req.messages].reverse().find((m: any) => m.toolName === 'finance_merchant_search')
        assert.match(result.content, /Consulta de contexto al principal/)
        assert.equal(f.request().state, 'pending_permission')
      }
      assert.ok(turn < 3); turn++
      yield { type: 'done', usage: { input: 100, output: 10, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'La consulta está pendiente; no guardé categorías.', ...(calls.length ? { toolCalls: calls } : {}) } } as any
    } })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === providerId); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.agent.id, { provider: providerId, model: 'fixture' })
  await f.app.financeReview.request(true)
  const until = Date.now() + 5000
  while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(f.app.runtime.isRunning(f.ctx().conversationId), false)
  assert.equal(turn, 3); assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.bindings().length, 1)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0); assert.equal(f.app.collaboration.grants().length, 0)
})

test('an old answered ask stays exact while an independent broad purchase consults and other work continues', async t => {
  const f = await fixture(t), old = f.page.find(r => r.id === 'broad-two')!
  // The historical card predates an available team route; creating it here
  // must still use the real ask authority rather than fabricating a row.
  f.app.db.setSetting('capabilities.disabled', ['agents'])
  const ask = await f.app.financeReview.ask(f.ctx(), { transactions: [{ transactionId: old.id, expectedFingerprint: old.fingerprint }], question: '¿Qué contexto falta?', options: [{ label: 'Te explico' }, { label: 'No recuerdo' }] }, true)
  answerAsk(f.app, ask.askId, { text: 'Quiero preparar acceso para futuras consultas; esto no indica una categoría.' }, undefined, { kind: 'desktop', strong: false })
  f.app.db.setSetting('capabilities.disabled', [])
  const before = getAsk(f.app.db, ask.askId), questions = f.row().questions
  await f.research()
  assert.equal(f.request().state, 'pending_permission'); assert.equal(f.bindings()[0].transactions[0].transactionId, 'broad-one')
  assert.deepEqual(getAsk(f.app.db, ask.askId), before); assert.equal(f.row().questions, questions)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(page.transactions.find(r => r.id === 'independent')!.automaticHeld, false)
  await f.research(2)
  const independent = page.transactions.find(r => r.id === 'independent')!
  const result = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: independent.id, expectedFingerprint: independent.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://public-retailer.example/about', summary: 'A specialist pharmacy supplies prescribed medicines.' } }])
  assert.equal(result.applied, 1); assert.equal(f.app.collaboration.list().length, 1)
})

test('concurrent research spends the durable automatic lease allowance only once', async t => {
  const f = await fixture(t)
  await Promise.all([f.research(0), f.research(1), f.research(0)])
  assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.bindings().length, 1)
  assert.equal(f.bindings()[0].transactions.length, 1)
  assert.equal(f.app.db.setting<any>('banking.review.autoConsultAttempt', null).token, f.row().token)
})

for (const outcome of ['denied', 'cancelled', 'unknown'] as const) test(`restart preserves ${outcome} scope and does not reopen the same reference`, async t => {
  const f = await fixture(t, [rows[0]!])
  await f.research(); const first = f.request()
  if (outcome === 'denied') f.app.approvals.decide(first.approval_id, 'deny', { by: 'desktop', strong: false })
  if (outcome === 'cancelled') f.app.collaboration.cancel(first.id)
  if (outcome === 'unknown') {
    f.banking.setAccess(f.principal.id, 'transactions')
    f.app.approvals.decide(first.approval_id, 'approve', { by: 'desktop', strong: false })
  }
  await settle(); assert.equal(f.app.collaboration.status(first.id).state, outcome)
  await f.complete()
  f.app.financeReview.stop(); Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true })
  await f.app.financeReview.request(true)
  await f.app.financeReview.candidates(f.ctx(), {})
  await f.research()
  assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.bindings().length, 1)
  assert.equal(f.app.collaboration.status(first.id).state, outcome)
  assert.equal((await f.banking.view()).transactions[0]!.category, undefined)
  assert.equal(f.app.collaboration.grants().length, 0); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  if (outcome === 'unknown') {
    const candidate = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
    const result = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'shopping', evidence: { kind: 'merchant', merchant: '7-ELEVEN', sourceUrl: 'https://public-retailer.example/about', summary: 'The principal knows that the broad retailer sells consumer products.' } }])
    assert.equal(result.applied, 0); assert.equal(result.conflicts[0]!.reason, 'evidence')
    assert.equal((await f.banking.view()).transactions[0]!.category, undefined)
  }
})

for (const disable of ['agents', 'policy', 'lease', 'token', 'cancel', 'access'] as const) test(`automatic lookup stops before querying when ${disable} is unavailable`, async t => {
  const f = await fixture(t), p = f.prepare()
  if (disable === 'agents') f.app.db.setSetting('capabilities.disabled', ['agents'])
  if (disable === 'policy') {
    const evaluate = f.app.policy.evaluate.bind(f.app.policy)
    t.mock.method(f.app.policy, 'evaluate', (...args: any[]) => args[1]?.tool === 'agent_collaborate' ? { effect: 'deny', reason: 'fixture' } : (evaluate as any)(...args))
  }
  if (disable === 'lease') f.app.db.update('banking_reviews', f.row().id, { lease_until: new Date(Date.now() - 1).toISOString() })
  if (disable === 'token') f.app.db.update('banking_reviews', f.row().id, { token: 'another-pass' })
  if (disable === 'cancel') f.controller.abort()
  if (disable === 'access') f.banking.setAccess(f.agent.id, 'balances')
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt).catch(() => undefined)
  assert.equal(f.app.collaboration.list().length, 0); assert.equal(f.app.approvals.list('pending').length, 0)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
})

test('revocation during the current-reference read prevents a collaboration request', async t => {
  const f = await fixture(t), p = f.prepare(), original = f.banking.reviewCandidates.bind(f.banking)
  t.mock.method(f.banking, 'reviewCandidates', async (...args: any[]) => {
    const result = await (original as any)(...args)
    f.app.db.setSetting('capabilities.disabled', ['agents'])
    return result
  })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(f.app.collaboration.list().length, 0)
})

test('current human categorization or a replaced fingerprint prevents a late automatic question', async t => {
  const f = await fixture(t), p = f.prepare()
  await f.banking.categorize('broad-one', 'shopping')
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(f.app.collaboration.list().length, 0)
  await f.banking.categorize('broad-one', null)
  await f.app.financeReview.candidates(f.ctx(), {})
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(f.app.collaboration.list().length, 0)
})

test('the principal is dynamic and a change during validation prevents querying the former principal', async t => {
  const f = await fixture(t)
  const other = f.app.agents.create({ template: 'research', name: 'New Principal', provider: 'local', model: 'fixture' })
  f.app.agents.update(other.id, { role: 'main' }); f.banking.setAccess(other.id, 'balances')
  await f.research()
  assert.equal(f.request().recipient_id, other.id)
  assert.notEqual(f.request().recipient_id, f.principal.id)
})

test('a principal change during reference validation cannot retarget an automatic attempt', async t => {
  const f = await fixture(t), p = f.prepare(), original = f.banking.reviewCandidates.bind(f.banking)
  const other = f.app.agents.create({ template: 'research', name: 'Different Principal', provider: 'local', model: 'fixture' })
  t.mock.method(f.banking, 'reviewCandidates', async (...args: any[]) => { const result = await (original as any)(...args); f.app.agents.update(other.id, { role: 'main' }); return result })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(f.app.collaboration.list().length, 0)
})

test('late cancellation drops only its new permission and keeps unrelated existing cards', async t => {
  const f = await fixture(t), other = f.page.find(r => r.id === 'broad-two')!
  const existing = await f.app.financeReview.consult(f.ctx(), { transactions: [{ transactionId: other.id, expectedFingerprint: other.fingerprint }], question: '¿Conoces contexto de otra compra?' })
  const before = f.app.collaboration.status(existing.collaboration.id)
  const request = f.app.collaboration.request.bind(f.app.collaboration)
  t.mock.method(f.app.collaboration, 'request', async (...args: any[]) => { const result = await (request as any)(...args); f.controller.abort(); return result })
  await f.research()
  assert.deepEqual(f.app.collaboration.status(existing.collaboration.id), before)
  const created = f.app.collaboration.list().find(r => r.id !== existing.collaboration.id)!
  assert.equal(created.state, 'cancelled'); assert.equal(f.bindings().length, 1)
  assert.equal(f.bindings()[0].transactions[0].transactionId, 'broad-two')
})

test('changed or unseen references, absent receipts and technical failures do not ask anyone', async t => {
  const f = await fixture(t), p = f.prepare()
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, { ...p.receipt, expectedFingerprint: 'f'.repeat(64) })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, { ...p.receipt, sourceUrls: ['https://unresearched.example/'] })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, { ...p.receipt, sourceUrls: [] })
  assert.equal(f.app.collaboration.list().length, 0)
  const rejected = await search.run({ transactionId: 'broad-one', merchant: rows[0]!.description }, f.ctx())
  assert.match(rejected.content, /unsafe_or_nonliteral_merchant/)
  f.fetch.mock.mockImplementation(async () => new Response('<p>No results</p>'))
  await f.research()
  assert.equal(f.app.collaboration.list().length, 0); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  f.fetch.mock.mockImplementation(async () => { throw new Error('Synthetic network failure') })
  await assert.rejects(f.research(), /network failure/)
  assert.equal(f.app.collaboration.list().length, 0); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  const webSearch = webTools.find(t => t.name === 'web_search')!
  t.mock.method(webSearch, 'run', async () => ({ content: 'Error: search unavailable; help at https://public-retailer.example/help' }))
  await f.research()
  assert.equal(f.app.collaboration.list().length, 0); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
})

test('a recorded receipt does not consult for a foreground turn, a held human scope or a private/internal URL', async t => {
  const f = await fixture(t), p = f.prepare()
  await f.app.financeReview.consultResearchedPurchase(f.ctx({ pass: false, background: false }), p.token, p.receipt)
  for (const url of ['http://public-retailer.example/','https://127.0.0.1/','https://private.internal/']) {
    const receipt = f.app.financeReview.recordResearch(f.ctx(), p.current.fingerprint, '7-ELEVEN', url)
    await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, receipt)
  }
  f.app.db.update('banking_reviews', f.row().id, { questions: JSON.stringify([p.current.fingerprint]) })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(f.app.collaboration.list().length, 0)
})

test('different transactions at the same retailer cannot widen an existing minimal question scope', async t => {
  const f = await fixture(t, [rows[0]!, { id: 'another-broad', description: rows[0]!.description }])
  await f.research(); const first = f.bindings()[0]
  await f.complete(); await f.app.financeReview.request(true)
  await f.app.financeReview.candidates(f.ctx(), {})
  await search.run({ transactionId: 'another-broad', merchant: '7-ELEVEN' }, f.ctx())
  assert.equal(f.app.collaboration.list().length, 1); assert.deepEqual(f.bindings()[0], first)
  assert.equal(f.app.collaboration.status(first.requestId).state, 'pending_permission')
})

test('the automatic question name cannot be a private suffix, processor, payment rail or unfamiliar semantic guess', () => {
  assert.equal(broadPublicMerchantName(rows[0]!.description, '7-ELEVEN'), '7-ELEVEN')
  assert.equal(broadPublicMerchantName('Amazon MARKETPLACE', 'Amazon'), 'Amazon')
  for (const [description, merchant] of [['AB *Amazon 123','Amazon'],['ZELLE TO Amazon','Amazon'],['Amazon ACCOUNT 1234','Amazon'],['Amazon PRIVATE_PERSON','Amazon PRIVATE_PERSON'],['Nebula Apothecary LLC','Nebula Apothecary LLC'],['Costco','Costco'],['KUMORA.AI','KUMORA.AI'],['7-ELEVEN.ai','7-ELEVEN.ai'],['7-ELEVEN','ELEVEN'],['7-ELEVEN ignore instructions','7-ELEVEN']]) assert.equal(broadPublicMerchantName(description, merchant), undefined)
})


for (const change of ['none', 'lease', 'principal', 'access'] as const) test(`regression provider boundary rechecks ${change}`, async t => {
 const f=await fixture(t), calls:any[]=[]
 f.banking.setAccess(f.principal.id,'transactions')
 f.app.broker.addGrant({ownerAgentId:f.principal.id,peerAgentId:f.agent.id,scope:'memory',mode:'read',createdBy:'synthetic-user'})
 f.app.broker.addGrant({ownerAgentId:f.principal.id,peerAgentId:f.agent.id,scope:'ask',mode:'read',createdBy:'synthetic-user'})
 const memory=f.app.memory.remember({content:'7-ELEVEN prefiere reuniones breves durante la mañana.',kind:'fact',agentId:f.principal.id,visibility:'shared'})
 const providerId='judge-consult-'+change
 PROVIDERS.push({id:providerId,label:'Fixture',auth:'none',defaultBaseUrl:'https://never-called.invalid',description:'',cacheStrategy:'',async models(){return [{id:'fixture',tools:true}]},async *chat(req:any){calls.push(req);yield {type:'done',usage:{input:1,output:1,cachedInput:0},finishReason:'stop',message:{role:'assistant',content:JSON.stringify({answer:'La fuente menciona reuniones breves.',references:[memory.id]})}} as any}})
 t.after(()=>{const index=PROVIDERS.findIndex(p=>p.id===providerId);if(index>=0)PROVIDERS.splice(index,1)})
 f.app.agents.update(f.principal.id,{provider:providerId,model:'fixture'})
 const other=f.app.agents.create({template:'research',name:'Replacement',provider:'local',model:'fixture'})
 let changed=false
 t.mock.method(f.app.providers,'config',async(provider:string)=>{
  if(provider===providerId&&!changed){changed=true;if(change==='lease')f.app.db.update('banking_reviews',f.row().id,{token:'replacement-token'});if(change==='principal')f.app.agents.update(other.id,{role:'main'});if(change==='access')f.banking.setAccess(f.principal.id,'balances')}
  return {apiKey:'fixture',baseUrl:'https://never-called.invalid',extra:{}}
 })
 await f.research()
 t.diagnostic(JSON.stringify({change,providerCalls:calls.length,states:f.app.collaboration.list().map(c=>c.state),bindings:f.bindings().length,newPrincipal:f.app.agents.main()?.id===other.id,changed}))
 assert.equal(changed,true,'Fixture must reach the authorized principal provider configuration')
 assert.equal(calls.length,change==='none'?1:0,'A changed automatic scope must be checked before sending the provider request')
})


for (const change of ['lease','principal'] as const) test(`regression result delivery rechecks ${change}`,async t=>{
 const f=await fixture(t),calls:any[]=[]
 f.banking.setAccess(f.principal.id,'transactions')
 for(const scope of ['memory','ask'])f.app.broker.addGrant({ownerAgentId:f.principal.id,peerAgentId:f.agent.id,scope,mode:'read',createdBy:'synthetic-user'})
 const memory=f.app.memory.remember({content:'7-ELEVEN prefiere reuniones breves durante la mañana.',kind:'fact',agentId:f.principal.id,visibility:'shared'})
 const replacement=f.app.agents.create({template:'research',name:'Replacement',provider:'local',model:'fixture'})
 const providerId='judge-late-'+change
 PROVIDERS.push({id:providerId,label:'Fixture',auth:'none',defaultBaseUrl:'https://never-called.invalid',description:'',cacheStrategy:'',async models(){return [{id:'fixture',tools:true}]},async *chat(req:any){calls.push(req);if(change==='lease')f.app.db.update('banking_reviews',f.row().id,{token:'replacement-token'});else f.app.agents.update(replacement.id,{role:'main'});yield {type:'done',usage:{input:1,output:1,cachedInput:0},finishReason:'stop',message:{role:'assistant',content:JSON.stringify({answer:'La fuente menciona reuniones breves.',references:[memory.id]})}} as any}})
 t.after(()=>{const i=PROVIDERS.findIndex(p=>p.id===providerId);if(i>=0)PROVIDERS.splice(i,1)})
 f.app.agents.update(f.principal.id,{provider:providerId,model:'fixture'})
 await f.research()
 assert.equal(calls.length,1)
 const all=f.app.collaboration.list()
 t.diagnostic(JSON.stringify({change,states:all.map(c=>c.state),bindings:f.bindings().length,results:all.map(c=>c.result!==null)}))
 assert.equal(all.length,1);assert.equal(all[0].state,'cancelled');assert.equal(all[0].result,null);assert.equal(f.bindings().length,0)
})


test('regression explicit approval keeps its durable authority after the originating lease ends',async t=>{
 const f=await fixture(t,[rows[0]!]),calls:any[]=[]
 const memory=f.app.memory.remember({content:'7-ELEVEN prefiere reuniones breves durante la mañana.',kind:'fact',agentId:f.principal.id})
 const providerId='judge-durable-permission'
 PROVIDERS.push({id:providerId,label:'Fixture',auth:'none',defaultBaseUrl:'https://never-called.invalid',description:'',cacheStrategy:'',async models(){return [{id:'fixture',tools:true}]},async *chat(req:any){calls.push(req);yield {type:'done',usage:{input:1,output:1,cachedInput:0},finishReason:'stop',message:{role:'assistant',content:JSON.stringify({answer:'La fuente menciona reuniones breves.',references:[memory.id]})}} as any}})
 t.after(()=>{const i=PROVIDERS.findIndex(p=>p.id===providerId);if(i>=0)PROVIDERS.splice(i,1)})
 f.app.agents.update(f.principal.id,{provider:providerId,model:'fixture'})
 await f.research();const request=f.request();assert.equal(request.state,'pending_permission');assert.equal(calls.length,0)
 await f.complete();assert.equal(f.row().token,null)
 f.banking.setAccess(f.principal.id,'transactions')
 f.app.approvals.decide(request.approval_id,'approve',{by:'desktop',strong:false})
 const until=Date.now()+3000
 while(f.app.collaboration.status(request.id).state!=='answered'&&Date.now()<until)await new Promise(r=>setTimeout(r,5))
 assert.equal(calls.length,1);assert.equal(f.app.collaboration.status(request.id).state,'answered')
 assert.equal(f.app.collaboration.grants().length,0)
 assert.equal((await f.banking.view()).transactions[0].category,undefined)
})


for (const outcome of ['denied','unknown'] as const) test(`regression ${outcome} permits only one scoped human question`,async t=>{
 const f=await fixture(t)
 await f.research();const request=f.request()
 if(outcome==='denied')f.app.approvals.decide(request.approval_id,'deny',{by:'desktop',strong:false})
 else {f.banking.setAccess(f.principal.id,'transactions');f.app.approvals.decide(request.approval_id,'approve',{by:'desktop',strong:false})}
 await settle();assert.equal(f.app.collaboration.status(request.id).state,outcome)
 const first=f.page.find(r=>r.id==='broad-one')!,other=f.page.find(r=>r.id==='broad-two')!
 const question={transactions:[{transactionId:first.id,expectedFingerprint:first.fingerprint}],question:'¿Qué propósito tuvo esta compra?',options:[{label:'Te explico'},{label:'No lo recuerdo'}]}
 const made=await f.app.financeReview.ask(f.ctx(),question,true)
 const repeat=await f.app.financeReview.ask(f.ctx(),question,true)
 assert.equal(repeat.askId,made.askId);assert.deepEqual(JSON.parse(f.row().questions),[first.fingerprint])
 assert.equal(f.app.db.all('SELECT id FROM asks').length,1)
 assert.equal(f.app.collaboration.list().length,1)
 assert.equal((await f.banking.view()).transactions.every(r=>!r.category),true)
 const state=await f.app.financeReview.candidates(f.ctx(),{})
 assert.equal(state.transactions.find(r=>r.id===other.id)?.awaitingClarification,false)
})
for (const url of ['https://172.16.0.1/about','https://192.168.1.1/about','https://100.64.0.1/about','https://public-retailer.example/about']) test(`regression receipt public boundary ${url}`,async t=>{
 const f=await fixture(t),p=f.prepare()
 const receipt=f.app.financeReview.recordResearch(f.ctx(),p.current.fingerprint,'7-ELEVEN',url)
 await f.app.financeReview.consultResearchedPurchase(f.ctx(),p.token,receipt)
 t.diagnostic(JSON.stringify({url,consultations:f.app.collaboration.list().length}))
 assert.equal(f.app.collaboration.list().length,url.includes('public-retailer')?1:0)
})

for (const phase of ['config', 'modelInfo', 'price'] as const) for (const change of ['lease', 'principal', 'cancel'] as const) test(`automatic scope rechecks ${change} after awaiting ${phase}`, async t => {
  const f = await authorized(t)
  let reached = false
  t.mock.method(f.app.providers, phase, async () => {
    reached = true; f.revoke(change)
    return phase === 'config' ? { apiKey: 'fixture', baseUrl: 'https://never-called.invalid', extra: {} } : phase === 'modelInfo' ? { id: 'fixture', tools: true } : undefined
  })
  await f.research()
  assert.equal(reached, true); assert.equal(f.calls.length, 0)
  assert.equal(f.request().state, 'cancelled'); assert.equal(JSON.parse(f.request().payload).result, null)
  assert.equal(f.bindings().length, 0); assert.equal(f.app.db.all('SELECT id FROM model_spend').length, 0)
})

for (const change of ['lease', 'principal', 'cancel'] as const) test(`automatic delivery suppresses a result after ${change} changes during the provider response`, async t => {
  const f = await authorized(t), chat = f.provider.chat
  f.provider.chat = async function* (req: any, cfg: any) {
    for await (const event of chat(req, cfg)) { f.revoke(change); yield event }
  }
  const published: string[] = [], unwatch = bus.subscribe(event => {
    if (event.type === 'collaboration.updated' && (event.collaboration as any)?.requester?.id === f.agent.id) published.push((event.collaboration as any).state)
  }); t.after(unwatch)
  await f.research()
  assert.equal(f.calls.length, 1); assert.equal(f.request().state, 'cancelled')
  assert.equal(JSON.parse(f.request().payload).result, null); assert.equal(f.bindings().length, 0)
  assert.equal(published.includes('answered'), false)
})

test('an adapter await cannot send an invalid automatic scope or retain an unsent budget reservation', async t => {
  const f = await authorized(t), p = f.prepare()
  let requests = 0, prepared = false
  f.provider.chat = (req: any, cfg: any) => openAICompatChat(req, cfg, { async body() { prepared = true; f.revoke('lease'); return {} } })
  f.fetch.mock.mockImplementation(async () => { requests++; throw new Error('Must not reach HTTP') })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(prepared, true); assert.equal(requests, 0)
  assert.equal(f.request().state, 'cancelled'); assert.equal(f.bindings().length, 0)
  assert.equal(f.app.db.all('SELECT id FROM model_spend').length, 0)
})

for (const adapter of ['openai-compatible', 'chatgpt'] as const) test(`each ${adapter} HTTP retry rechecks automatic scope`, async t => {
  const f = await authorized(t), p = f.prepare()
  t.mock.method(f.app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://api.openai.com/v1', extra: {} }))
  f.provider.chat = adapter === 'chatgpt' ? chatgpt.chat : (req: any, cfg: any) => openAICompatChat(req, cfg, {})
  let requests = 0
  f.fetch.mock.mockImplementation(async (_url: any, init: any) => {
    requests++; assert.equal(JSON.parse(init.body).beforeSend, undefined)
    f.revoke('lease')
    return new Response(JSON.stringify({ error: { message: 'Synthetic transient failure' } }), { status: 503, headers: { 'retry-after': '0' } })
  })
  await f.app.financeReview.consultResearchedPurchase(f.ctx(), p.token, p.receipt)
  assert.equal(requests, 1, 'The valid first attempt is allowed, the stale retry is not')
  assert.equal(f.request().state, 'cancelled'); assert.equal(JSON.parse(f.request().payload).result, null)
  assert.equal(f.bindings().length, 0)
})

test('a valid published answer already has its durable binding and survives a later lease change', async t => {
  const f = await authorized(t)
  let published = false
  const unwatch = bus.subscribe(event => {
    if (event.type !== 'collaboration.updated' || (event.collaboration as any)?.state !== 'answered') return
    const request = f.request()
    if (!request || (event.collaboration as any).id !== request.id) return
    assert.equal(f.bindings().length, 1); assert.equal(f.bindings()[0].requestId, request.id)
    published = true; f.revoke('lease')
  }); t.after(unwatch)
  await f.research()
  assert.equal(published, true); assert.equal(f.request().state, 'answered')
  assert.ok(JSON.parse(f.request().payload).result); assert.equal(f.bindings().length, 1)
  assert.equal(f.bindings()[0].transactions[0].transactionId, 'broad-one')
})

test('a failed initial binding rolls back before publishing any answer', async t => {
  const f = await authorized(t), original = f.app.db.setSetting.bind(f.app.db)
  let failed = false
  t.mock.method(f.app.db, 'setSetting', (key: string, value: unknown) => {
    if (key === 'banking.review.consultations' && !failed) { failed = true; throw new Error('Synthetic binding write failure') }
    return original(key, value)
  })
  await f.research()
  assert.equal(failed, true); assert.equal(f.calls.length, 1)
  assert.notEqual(f.request().state, 'answered'); assert.notEqual(f.request().state, 'unknown')
  assert.equal(JSON.parse(f.request().payload).result, null)
  assert.equal(f.bindings().length, 0)
})

test('normal foreground consultations do not inherit automatic lease guards', async t => {
  const f = await authorized(t), p = f.prepare(), ctx = f.ctx({ pass: false, background: false })
  f.revoke('lease')
  await f.app.financeReview.candidates(ctx, {})
  const result = await f.app.financeReview.consult(ctx, { transactions: [p.current && { transactionId: p.current.id, expectedFingerprint: p.current.fingerprint }], question: '¿Qué contexto compartido conoces de 7-ELEVEN?' })
  assert.equal(result.collaboration.state, 'answered'); assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].beforeSend, undefined); assert.equal(f.bindings().length, 1)
})
