import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'
import type { BankProvider } from '../../shared/banking.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview } = await import('../src/services/finance-review.ts')
const { getAsk, answerAsk } = await import('../src/services/attention.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const settle = async () => { for (let n = 0; n < 12; n++) await new Promise(r => setImmediate(r)) }
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }

// Dated from the real clock: the sync drops rows older than 180 days, so a literal date would turn this red some day.
const yesterday = new Date(Date.now() - 86_400_000).toISOString()

async function fixture(t: any, options: { rows?: number; secondBank?: boolean; principal?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-finance-refresh-')), app = new App({ dataDir: dir, realMac: false })
  app.financeReview.stop()
  app.db.setSetting('memory.reflectDelayMs', 3_600_000); app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('proactivity', 'auto'); app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  const failing = new Set<BankProvider>(), reads: BankProvider[] = []
  const adapter = new BankAdapters()
  adapter.read = async provider => {
    reads.push(provider)
    if (failing.has(provider)) throw new Error('Synthetic failed bank read')
    return { warnings: [], accounts: [{ id: `${provider}-account`, provider, name: 'Fixture', institution: 'Fixture', currency: 'USD', balance: 10, balanceAt: yesterday }], transactions: Array.from({ length: options.rows ?? 1 }, (_, i) => ({ id: `${provider}-row-${i}`, accountId: `${provider}-account`, amount: -5, date: yesterday, description: `SYNTHETIC_UNKNOWN_${i}`, pending: false })) }
  }
  const banking = new Banking(app.db, app.secrets, adapter)
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })
  const finance = app.agents.create({ template: 'finance', provider: 'local', model: 'fixture', tools: ['finance', 'web', 'notify'] })
  app.db.setSetting('banking.agent', finance.id); banking.setAccess(finance.id, 'transactions')
  if (options.principal) {
    const main = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
    banking.setAccess(main.id, 'balances')
  }
  const queued: { conversationId: string; item: QueueItem }[] = [], active = new Set<string>()
  t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }))
  t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => { queued.push({ conversationId, item }); active.add(conversationId); return { runId: `fixture-${queued.length}`, queued: false } })
  t.mock.method(app.runtime, 'isRunning', (id: string) => active.has(id))
  t.mock.method(app.runtime, 'resume', () => true)
  t.mock.method(app.runtime, 'stop', (id: string) => active.delete(id))
  await banking.connect('akahu', { appToken: 'fixture', userToken: 'fixture' })
  if (options.secondBank) await banking.connect('pluggy', { clientId: 'fixture', clientSecret: 'fixture', itemId: 'fixture' })
  await app.financeReview.configure(true)
  const row = () => app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', app.db.setting('banking.review.current', ''))!
  const ctx = (): ToolContext => ({ app, agent: app.agents.get(finance.id), conversationId: row().conversation_id, runId: queued.at(-1)?.conversationId ?? 'fixture', signal: new AbortController().signal, depth: 0, background: true, pass: true, tainted: true })
  const finish = async (failed = true) => { const run = queued.at(-1)!; active.delete(run.conversationId); failed ? run.item.fail?.(new Error('Synthetic run failed')) : run.item.done?.('Synthetic run ended'); await settle() }
  const cool = async (attempts = 4) => {
    if (active.size) await finish()
    const retry = new Date(Date.now() + 86_400_000).toISOString()
    app.db.update('banking_reviews', row().id, { state: 'error', reason: 'retry', attempts, retry_at: retry, token: null, lease_until: null })
    return retry
  }
  const allowRead = () => { const config = app.db.setting<any>('banking.config', {}); config.connections.forEach((c: any) => { c.attemptedAt = null }); app.db.setSetting('banking.config', config) }
  const admin = 'f'.repeat(32), handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const post = (body: any = {}, authenticated = true) => fetch(`http://127.0.0.1:${address.port}/api/banking/sync`, { method: 'POST', headers: { ...(authenticated ? { authorization: `Bearer ${admin}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) })
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); active.clear(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, banking, finance, queued, active, reads, failing, row, ctx, finish, cool, allowRead, post }
}

test('authenticated UI refresh retries tomorrow once, preserves attempt budget and normal scheduler cooldown', async t => {
  const f = await fixture(t), retry = await f.cool(), before = f.queued.length, reads = f.reads.length
  f.allowRead()
  assert.equal((await f.post({}, false)).status, 401)
  assert.equal(f.reads.length, reads); assert.equal(f.row().retry_at, retry)
  const response = await f.post(); assert.equal(response.status, 200)
  assert.ok(Array.isArray((await response.json() as any).transactions))
  assert.equal(f.reads.length, reads + 1); assert.equal(f.queued.length, before + 1)
  assert.equal(f.row().attempts, 5); assert.equal(f.row().state, 'reviewing')
  assert.equal(f.app.db.get<any>('SELECT count(*) AS n FROM banking_reviews WHERE token IS NOT NULL').n, 1)
  await f.finish(); const cooldown = f.row().retry_at
  await f.app.financeReview.request(false); f.app.financeReview.tick(); await settle()
  assert.equal(f.queued.length, before + 1); assert.equal(f.row().attempts, 5); assert.equal(f.row().retry_at, cooldown)
})

test('skipped, absent and totally failed reads do not request a manual retry; a partial success does', async t => {
  const f = await fixture(t, { secondBank: true }), retry = await f.cool(), before = f.queued.length
  const method = t.mock.method(f.app.financeReview, 'requestAfterRefresh', f.app.financeReview.requestAfterRefresh.bind(f.app.financeReview))
  assert.equal((await f.post()).status, 200); assert.equal(method.mock.callCount(), 0)
  assert.equal((await f.post({ provider: 'gocardless' })).status, 200); assert.equal(method.mock.callCount(), 0)
  f.failing.add('akahu'); f.failing.add('pluggy'); f.allowRead()
  assert.equal((await f.post()).status, 200); assert.equal(method.mock.callCount(), 0)
  assert.equal(f.row().retry_at, retry); assert.equal(f.queued.length, before)
  f.allowRead(); assert.equal((await f.post({ provider: 'akahu' })).status, 502)
  assert.equal(method.mock.callCount(), 0); assert.equal(f.row().attempts, 4)
  f.failing.delete('akahu'); f.allowRead()
  const events: unknown[] = []; f.banking.onSnapshotReady(event => { events.push(event) })
  assert.equal((await f.post()).status, 200)
  assert.deepEqual(events, [{ reason: 'sync', automatic: false, downloaded: 1, failed: 1, skipped: 0 }])
  assert.equal(method.mock.callCount(), 1); assert.equal(f.queued.length, before + 1); assert.equal(f.row().attempts, 5)
})

test('agent/service sync and automatic sync retain backoff; a review failure cannot undo a successful bank refresh', async t => {
  const f = await fixture(t), retry = await f.cool(), before = f.queued.length
  f.allowRead(); await f.banking.sync(); await settle()
  f.allowRead(); await f.banking.sync(undefined, true); await settle()
  const chat = f.app.conversations.create(f.finance.id)
  f.allowRead(); await financeTools.find(tool => tool.name === 'finance_sync')!.run({}, { ...f.ctx(), conversationId: chat.id, pass: false, background: false }); await settle()
  assert.equal(f.queued.length, before); assert.equal(f.row().retry_at, retry)
  t.mock.method(f.app.financeReview, 'requestAfterRefresh', async () => { throw new Error('Synthetic coordinator failed') })
  f.allowRead(); assert.equal((await f.post()).status, 200)
  assert.equal(f.queued.length, before)
})

test('refresh respects disabled review, grants, tools, pause, quiet hours and subscription background policy', async t => {
  for (const barrier of ['disabled', 'grant', 'tools', 'off', 'paused', 'quiet', 'background'] as const) await t.test(barrier, async t => {
    const f = await fixture(t), retry = await f.cool(), before = f.queued.length
    if (barrier === 'disabled') f.app.db.setSetting('banking.review.config', { enabled: false })
    if (barrier === 'grant') f.banking.setAccess(f.finance.id, 'balances')
    if (barrier === 'tools') f.app.db.setSetting('capabilities.disabled', ['web'])
    if (barrier === 'off') f.app.db.setSetting('proactivity', 'off')
    if (barrier === 'paused') t.mock.method(f.app.runtime, 'isPaused', () => true)
    if (barrier === 'quiet') { const hour = new Date().getHours(); f.app.db.setSetting('rhythm.quiet', { start: `${String(hour).padStart(2, '0')}:00`, end: `${String((hour + 1) % 24).padStart(2, '0')}:00` }) }
    if (barrier === 'background') { f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' }); f.app.providers.chatgpt.setAllowBackground(false) }
    f.allowRead(); assert.equal((await f.post()).status, 200)
    assert.equal(f.queued.length, before); assert.equal(f.row().attempts, 4); assert.equal(f.row().token, null)
    if (barrier === 'background') { assert.equal(f.row().reason, 'subscriptionBackground'); assert.equal(f.app.providers.chatgpt.allowBackground(), false) }
    else assert.equal(f.row().retry_at, retry)
    if (barrier === 'grant') assert.equal(f.banking.access(f.finance.id), 'balances')
  })
})

test('manual refresh is retained behind an automatic reconciliation and coalesces concurrent manual requests', async t => {
  const f = await fixture(t); await f.cool(); const before = f.queued.length
  const entered = deferred(), release = deferred(), refreshEntered = deferred(), real = f.banking.reviewSummary.bind(f.banking)
  let held = false
  t.mock.method(f.banking, 'reviewSummary', async (...args: Parameters<typeof real>) => { if (!held) { held = true; entered.resolve(); await release.promise }; return real(...args) })
  const automatic = f.app.financeReview.request(false); await entered.promise
  const refresh = f.app.financeReview.requestAfterRefresh.bind(f.app.financeReview)
  t.mock.method(f.app.financeReview, 'requestAfterRefresh', () => { refreshEntered.resolve(); return refresh() })
  f.allowRead(); const response = f.post(); await refreshEntered.promise
  const duplicate = f.app.financeReview.requestAfterRefresh(); release.resolve()
  await automatic; assert.equal((await response).status, 200); await duplicate
  assert.equal(f.queued.length, before + 1); assert.equal(f.row().attempts, 5)
  assert.equal(f.app.db.get<any>('SELECT count(*) AS n FROM banking_reviews WHERE token IS NOT NULL').n, 1)
})

test('a concurrently accepted review satisfies refresh even if its lease clears before the waiting request resumes', async t => {
  const f = await fixture(t); await f.cool(1); f.app.db.update('banking_reviews', f.row().id, { retry_at: null })
  const before = f.queued.length, entered = deferred(), release = deferred(), refreshEntered = deferred()
  const summary = f.banking.reviewSummary.bind(f.banking); let held = false
  t.mock.method(f.banking, 'reviewSummary', async (...args: Parameters<typeof summary>) => { if (!held) { held = true; entered.resolve(); await release.promise }; return summary(...args) })
  const enqueue = f.app.runtime.enqueue.bind(f.app.runtime)
  t.mock.method(f.app.runtime, 'enqueue', (...args: Parameters<typeof enqueue>) => {
    const receipt = enqueue(...args)
    f.active.clear(); f.app.db.update('banking_reviews', f.row().id, { token: null, lease_until: null, state: 'error', reason: 'retry', retry_at: new Date(Date.now() + 86_400_000).toISOString() })
    return receipt
  })
  const automatic = f.app.financeReview.request(false); await entered.promise
  const refresh = f.app.financeReview.requestAfterRefresh.bind(f.app.financeReview)
  t.mock.method(f.app.financeReview, 'requestAfterRefresh', () => { refreshEntered.resolve(); return refresh() })
  f.allowRead(); const response = f.post(); await refreshEntered.promise; release.resolve()
  await automatic; assert.equal((await response).status, 200)
  assert.equal(f.queued.length, before + 1); assert.equal(f.row().attempts, 2)
})

test('refresh preserves a human card and retries only independent movements', async t => {
  for (const count of [1, 2]) await t.test(`${count} movements`, async t => {
    const f = await fixture(t, { rows: count }), page = await f.app.financeReview.candidates(f.ctx(), {})
    const first = page.transactions[0]!
    const question = await f.app.financeReview.ask(f.ctx(), { transactions: [{ transactionId: first.id, expectedFingerprint: first.fingerprint }], question: '¿Qué propósito tuvo esta compra?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] })
    await f.finish(false); await f.cool()
    const before = f.queued.length, card = getAsk(f.app.db, question.askId), questions = f.row().questions
    f.allowRead(); assert.equal((await f.post()).status, 200)
    assert.equal(f.queued.length, before + (count === 2 ? 1 : 0))
    assert.equal(f.row().ask_id, question.askId); assert.equal(f.row().questions, questions)
    assert.deepEqual(getAsk(f.app.db, question.askId), card)
    assert.equal(f.app.db.get<any>('SELECT count(*) AS n FROM asks').n, 1)
  })
})

test('refresh preserves an unresolved principal consultation and never bypasses its permission card', async t => {
  const f = await fixture(t, { principal: true })
  // The card is what she gets in «Preguntar»; automatic mode has no card for a consultation.
  f.app.db.setSetting('autonomy', 'ask')
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const first = page.transactions[0]!, consultation = await f.app.financeReview.consult(f.ctx(), { transactions: [{ transactionId: first.id, expectedFingerprint: first.fingerprint }], question: '¿Conoces el propósito de esta compra?' })
  assert.equal(consultation.collaboration.state, 'pending_permission')
  await f.finish(false); await f.cool(); const before = f.queued.length
  const bindings = f.app.db.setting('banking.review.consultations', []), grants = f.banking.grants()
  f.allowRead(); assert.equal((await f.post()).status, 200)
  assert.equal(f.queued.length, before); assert.equal(f.row().reason, 'collaboration')
  assert.deepEqual(f.app.db.setting('banking.review.consultations', []), bindings)
  assert.deepEqual(f.banking.grants(), grants)
  assert.equal(f.app.db.get<any>('SELECT count(*) AS n FROM collaboration_requests').n, 1)
})

test('a failed model configuration consumes no extra attempt or permission on manual refresh', async t => {
  const f = await fixture(t); await f.cool(); const before = f.queued.length
  const config = t.mock.method(f.app.providers, 'config', async () => { throw new Error('Synthetic provider is not configured') })
  f.allowRead(); assert.equal((await f.post()).status, 200)
  assert.equal(config.mock.callCount(), 1); assert.equal(f.queued.length, before); assert.equal(f.row().attempts, 4)
  assert.equal(f.row().reason, 'model'); assert.equal(f.row().token, null)
})

test('refresh with no eligible pending movements never spends a model attempt', async t => {
  const f = await fixture(t, { rows: 0 })
  f.allowRead(); assert.equal((await f.post()).status, 200)
  assert.equal(f.queued.length, 0); assert.equal(f.row().attempts, 0); assert.equal(f.row().state, 'idle')
})

test('refresh does not bypass the separate retry budget of an authenticated category answer', async t => {
  const f = await fixture(t), page = await f.app.financeReview.candidates(f.ctx(), {})
  const first = page.transactions[0]!
  const question = await f.app.financeReview.ask(f.ctx(), { transactions: [{ transactionId: first.id, expectedFingerprint: first.fingerprint }], question: '¿Era un curso?', options: [{ label: 'Sí, un curso', category: 'education' }, { label: 'Te explico' }] })
  await f.finish(false); const before = f.queued.length
  answerAsk(f.app, question.askId, { option: 'o1' }, undefined, { kind: 'desktop', strong: false })
  const retry = new Date(Date.now() + 86_400_000).toISOString()
  f.app.db.update('banking_reviews', f.row().id, { answer_attempts: 3, answer_retry_at: retry })
  const confirm = t.mock.method(f.banking, 'confirmCategories', async () => { throw new Error('Answer cooldown must hold') })
  f.allowRead(); assert.equal((await f.post()).status, 200)
  assert.equal(confirm.mock.callCount(), 0); assert.equal(f.queued.length, before)
  assert.equal(f.row().answer_attempts, 3); assert.equal(f.row().answer_retry_at, retry); assert.equal(f.row().ask_id, question.askId)
  assert.equal(getAsk(f.app.db, question.askId).status, 'answered')
})
