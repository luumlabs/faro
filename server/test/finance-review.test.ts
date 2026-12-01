import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview, FinanceReviewInputError, publicMerchant } = await import('../src/services/finance-review.ts')
const { literalMerchantSuggestion } = await import('../../shared/banking-categories.ts')
const { answerAsk: authenticatedAnswerAsk, getAsk } = await import('../src/services/attention.ts')
// These fixtures represent a real authenticated desktop answer, not a model resolution.
const answerAsk: typeof authenticatedAnswerAsk = (app, id, body, at) => authenticatedAnswerAsk(app, id, body, at, { kind: 'desktop', strong: false })
const { passRefusal } = await import('../src/gate/background.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { bus } = await import('../src/bus.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'

// The search without Venice paces itself (tools/web.ts duck); these tests answer it themselves and do not wait.
const { duck: searchPace } = await import('../src/tools/web.ts')
searchPace.gapMs = 0

const settle = async () => { for (let n = 0; n < 8; n++) await new Promise(r => setImmediate(r)) }
const stamp = Math.floor(Date.now() / 1000)
const transaction = (id: string, description = 'PRIVATE_MERCHANT_ALPHA') => ({ id, posted: stamp, amount: '-19.37', description })

test('a disabled subscription background policy blocks before claiming or spending model attempts', async t => {
  const f = await fixture(t)
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  const initial = await f.app.financeReview.configure(true)
  assert.equal(initial.state, 'blocked'); assert.equal(initial.recovery, 'models')
  assert.match(initial.reason!, /ChatGPT/); assert.equal(initial.nextAttemptAt, null)
  for (let i = 0; i < 4; i++) await f.app.financeReview.request(i % 2 === 0)
  const row = f.app.db.get<any>('SELECT * FROM banking_reviews')!
  assert.equal(f.queued.length, 0); assert.equal(row.attempts, 0); assert.equal(row.token, null); assert.equal(row.retry_at, null)
  assert.equal(f.app.providers.chatgpt.allowBackground(), false)
  assert.equal(f.app.financeReview.authorized(f.finance.id), true)
})

test('a provider blockage stays visible beside an old clarification and resumes after permission changes', async t => {
  const first = transaction('one', 'PRIVATE_UNKNOWN_ONE'), f = await fixture(t, [first])
  await f.app.financeReview.configure(true); await f.app.financeReview.candidates(f.ctx(), {})
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Para qué fue este movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  const card = getAsk(f.app.db, question.askId)
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  await f.refresh([first, transaction('two', 'PRIVATE_UNKNOWN_TWO')])
  const before = f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', f.app.db.setting('banking.review.current', ''))!
  const blocked = await f.app.financeReview.status()
  assert.equal(blocked.state, 'blocked'); assert.equal(blocked.askId, question.askId); assert.equal(blocked.questions, 1)
  assert.equal(blocked.pending, 2); assert.equal(blocked.recovery, 'models'); assert.equal(blocked.nextAttemptAt, null)
  for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  const still = f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', before.id)!
  assert.equal(still.attempts, before.attempts); assert.equal(still.questions, before.questions); assert.equal(still.choices, before.choices)
  assert.deepEqual(getAsk(f.app.db, question.askId), card); assert.equal(f.queued.length, 1)
  f.app.providers.chatgpt.setAllowBackground(true)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal((await f.app.financeReview.status()).state, 'reviewing')
  assert.equal((await f.app.financeReview.status()).askId, question.askId)
  assert.equal(f.queued[1]!.item.opts.background, true); assert.equal(f.queued[1]!.item.opts.pass, true)
  assert.equal(f.queued[1]!.item.opts.alone, 'finance', 'a look of the review says it is Faro’s own work: it is in the ledger of what it does by itself')
  assert.equal(f.queued[1]!.item.opts.tainted, true); assert.deepEqual(f.queued[1]!.item.opts.cap, ['finance', 'web', 'notify'])
})

test('an idle pass with nothing to do publishes nothing and does not fill the banking audit trail', async t => {
  const f = await fixture(t, [transaction('obvious', 'STARBUCKS')])
  await f.app.financeReview.configure(true)
  await f.app.financeReview.request(false)
  const trail = () => f.app.db.setting<{ agentId: string; action: string; at: string }[]>('banking.audit', [])
  f.app.banking.setAccess(f.main.id, 'balances')
  await f.app.financeReview.request(false)
  const before = trail().length
  let published = 0
  const off = bus.subscribe((e: any) => { if (e.type === 'banking.updated') published++ })
  for (let i = 0; i < 5; i++) await f.app.financeReview.request(false)
  off()
  assert.equal(published, 0, 'an idle pass must not make every screen read the banking view again')
  assert.equal(trail().length, before, 'Faro’s own timer must not push real entries out of the trail')
  assert.ok(trail().some(e => e.action === 'permission:balances'), 'the permission change is still there')
})

test('API providers remain eligible without subscription background permission', async t => {
  const f = await fixture(t)
  f.app.agents.update(f.finance.id, { provider: 'openai', model: 'fixture' })
  await f.app.financeReview.configure(true)
  assert.equal(f.app.providers.chatgpt.allowBackground(), false)
  assert.equal(f.queued.length, 1); assert.equal((await f.app.financeReview.status()).state, 'reviewing')
})

test('deterministic categorization continues when subscription model use is disabled', async t => {
  const f = await fixture(t, [transaction('obvious', 'STARBUCKS'), transaction('ambiguous', 'PRIVATE_UNKNOWN')])
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  await f.app.financeReview.configure(true)
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 1); assert.equal(status.pending, 1); assert.equal(status.state, 'blocked')
  assert.equal(f.queued.length, 0)
})

test('a verified category button applies locally without requesting a blocked model', async t => {
  const f = await fixture(t, [transaction('a', 'Nebula Apothecary LLC'), transaction('b', 'Nebula Apothecary LLC')])
  await f.app.financeReview.configure(true); await f.app.financeReview.candidates(f.ctx(), {})
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Estos movimientos eran cursos?', options: [{ label: 'Sí, cursos', category: 'education' }, { label: 'Te explico' }] })
  await f.complete()
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  answerAsk(f.app, question.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 2); assert.equal(status.pending, 0); assert.equal(status.state, 'idle')
  assert.equal(f.queued.length, 1); assert.equal(f.app.providers.chatgpt.allowBackground(), false)
})

test('a late provider restriction wins over waiting state without dropping the question', async t => {
  const f = await fixture(t, [transaction('a', 'PRIVATE_UNKNOWN_ONE'), transaction('b', 'PRIVATE_UNKNOWN_TWO')])
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const question = await f.app.financeReview.ask(f.ctx(), { transactions: [{ transactionId: page.transactions[0]!.id, expectedFingerprint: page.transactions[0]!.fingerprint }], question: '¿Qué propósito tuvo este movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  await f.complete(true)
  const status = await f.app.financeReview.status()
  assert.equal(status.state, 'blocked'); assert.equal(status.askId, question.askId); assert.equal(status.questions, 1)
  assert.equal(status.recovery, 'models'); assert.equal(status.nextAttemptAt, null)
  assert.equal(getAsk(f.app.db, question.askId).status, 'open')
})

test('when all pending movements await an open question there is no artificial model blockage', async t => {
  const f = await fixture(t)
  await f.app.financeReview.configure(true); await f.app.financeReview.candidates(f.ctx(), {})
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Para qué fue este movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  await f.app.financeReview.request(false)
  const status = await f.app.financeReview.status()
  assert.equal(status.state, 'needs_input'); assert.equal(status.askId, question.askId); assert.equal(status.recovery, null)
  assert.equal(f.queued.length, 1)
})

test('an authentic chat clarification can commit categories while automatic model access is blocked', async t => {
  const f = await fixture(t, [transaction('a', 'PRIVATE_UNKNOWN_ONE'), transaction('b', 'PRIVATE_UNKNOWN_TWO')])
  await f.app.financeReview.configure(true)
  const candidates = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué propósito tenían estos gastos?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' })
  const message = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'iphone', content: 'El primero era un curso de dibujo, educación. El segundo todavía no lo recuerdo.' })
  const chosen = candidates[0]!
  const result = await f.app.financeReview.categorize({ ...f.ctx(), background: false, pass: false, humanMessageId: message.id }, [{ transactionId: chosen.id, expectedFingerprint: chosen.fingerprint, category: 'education' }], question.askId)
  assert.equal(result.applied, 1); assert.equal(f.queued.length, 1)
  assert.equal(f.app.financeReview.authorized(f.finance.id), true)
  assert.equal((await f.banking.view()).transactions.find(t => t.id === chosen.id)?.categorySource, 'user')
})

test('configuration failures do not consume model attempts and recover when configuration is fixed', async t => {
  const f = await fixture(t); let configured = false
  t.mock.method(f.app.providers, 'config', async () => {
    if (!configured) throw new Error('fixture configuration unavailable')
    return { apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }
  })
  await f.app.financeReview.configure(true)
  for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  const row = f.app.db.get<any>('SELECT * FROM banking_reviews')!
  assert.equal(row.attempts, 0); assert.equal(row.token, null); assert.ok(row.retry_at); assert.equal(f.queued.length, 0)
  assert.equal((await f.app.financeReview.status()).recovery, 'models')
  configured = true
  await f.app.financeReview.request(true)
  assert.equal(f.queued.length, 1); assert.equal((await f.app.financeReview.status()).state, 'reviewing')
})

test('revoking subscription permission during configuration prevents enqueue without spending an attempt', async t => {
  const f = await fixture(t)
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' }); f.app.providers.chatgpt.setAllowBackground(true)
  let reached!: () => void, release!: () => void
  const entered = new Promise<void>(r => { reached = r }), pause = new Promise<void>(r => { release = r })
  t.mock.method(f.app.providers, 'config', async () => { reached(); await pause; return { apiKey: 'fixture', baseUrl: 'https://not-called.invalid' } })
  const running = f.app.financeReview.configure(true)
  await entered; f.app.providers.chatgpt.setAllowBackground(false); release(); await running
  assert.equal(f.queued.length, 0)
  const row = f.app.db.get<any>('SELECT * FROM banking_reviews')!
  assert.equal(row.attempts, 0); assert.equal(row.token, null); assert.equal(row.reason, 'subscriptionBackground')
  assert.equal((await f.app.financeReview.status()).state, 'blocked')
})

/** Every movement as Faro keeps it (the export): her screen's view leaves the review's record and version out. */
async function kept(banking: InstanceType<typeof Banking>) {
  const all = await banking.exportData()
  assert.ok('transactions' in all && all.transactions, 'the export reads the sealed snapshot')
  return all.transactions
}
async function fixture(t: any, rows = [transaction('one')], principal: boolean | 'solo' = false) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-review-')), app = new App({ dataDir: dir, realMac: false })
  app.financeReview.stop()
  // With a principal these pin the consultation card she gets in «Preguntar»; automatic mode consults with no card
  // (test/collaboration.test.ts) and has its own test at the end of this file.
  if (principal) app.db.setSetting('autonomy', 'ask')
  let feed = rows, downloads = 0
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async url => {
    if (url.pathname.includes('/claim/')) return { status: 200, body: 'https://fixture:private@bridge.simplefin.org/simplefin' }
    downloads++
    return { status: 200, body: JSON.stringify({ accounts: [{ id: 'a', name: 'PRIVATE_ACCOUNT', currency: 'USD', balance: '800.12', 'balance-date': stamp, transactions: feed }] }) }
  }))
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })
  const finance = app.agents.create({ template: principal === 'solo' ? 'main' : 'finance', role: principal === 'solo' ? 'main' : 'specialist', provider: 'local', model: 'test', tools: ['finance', 'visuals', 'web', 'notify'] })
  // Most legacy cases isolate human-answer authority with no principal available.
  // Collaboration cases below opt into a real principal and its permission flow.
  const main = principal === 'solo' ? finance : app.agents.create({ template: 'main', role: principal ? 'main' : 'specialist', provider: 'local', model: 'test' })
  app.db.setSetting('banking.agent', finance.id)
  banking.setAccess(finance.id, 'transactions'); if (main.id !== finance.id) banking.setAccess(main.id, 'balances')
  app.db.setSetting('proactivity', 'auto'); app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  const queued: { conversationId: string; item: QueueItem }[] = [], active = new Set<string>()
  t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }))
  t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => { queued.push({ conversationId, item }); active.add(conversationId); return { runId: `run-${queued.length}`, queued: false } })
  t.mock.method(app.runtime, 'isRunning', (conversationId: string) => active.has(conversationId))
  t.mock.method(app.runtime, 'resume', () => true)
  t.mock.method(app.runtime, 'stop', (conversationId: string) => { active.delete(conversationId); return true })
  await banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/fixture').toString('base64') })
  t.after(async () => { active.clear(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const ctx = (): ToolContext => ({ app, agent: app.agents.get(finance.id), conversationId: app.db.setting('banking.review.conversation', ''), runId: 'fixture', signal: new AbortController().signal, depth: 0, background: true, pass: true, tainted: true })
  const complete = async (failed = false) => { const run = queued.at(-1)!; active.delete(run.conversationId); failed ? run.item.fail?.(new Error('fixture failure')) : run.item.done?.('Listo'); await settle() }
  const refresh = async (next: typeof rows) => { feed = next; const config = app.db.setting<any>('banking.config', {}); config.connections[0].attemptedAt = null; app.db.setSetting('banking.config', config); await banking.sync(); await settle(); await app.financeReview.request(false) }
  return { app, banking, finance, main, queued, active, ctx, complete, refresh, downloads: () => downloads }
}
const consultationFixture = (t: any, rows = [transaction('one')]) => fixture(t, rows, true)

async function teamResultFixture(t: any) {
  const rows = Array.from({ length: 148 }, (_, i) => transaction(`team-result-${i}`, `PRIVATE_UNRESOLVED_${i}`))
  const f = await consultationFixture(t, rows)
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const references = page.transactions.slice(0, 3).map(c => ({ transactionId: c.id, expectedFingerprint: c.fingerprint }))
  const pending = await f.app.financeReview.consult(f.ctx(), { transactions: references, question: '¿Qué contexto conoces sobre estas compras pendientes?' })
  assert.equal(pending.collaboration.state, 'pending_permission'); assert.equal(pending.independentPending, 145)
  const row = () => f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', f.app.db.setting('banking.review.current', ''))!
  const receipts = () => f.app.db.setting<any[]>('banking.review.consultationResults', [])
  const unknown = async () => {
    // The synthetic principal has no relevant memory. This explicit fixture
    // permission enables the approved lookup without making a provider call.
    f.banking.setAccess(f.main.id, 'transactions')
    f.app.approvals.decide(pending.collaboration.approvalId!, 'approve', { by: 'desktop', strong: false })
    await settle()
    assert.equal(f.app.collaboration.status(pending.collaboration.id).state, 'unknown')
  }
  const restart = () => { f.app.financeReview.stop(); Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true }) }
  return { ...f, rows, references, pending, row, receipts, unknown, restart }
}

test('a review that wore out and saw nothing change does not get extra reset rounds', async t => {
  const f = await fixture(t, [transaction('stale-1', 'AMAZON'), transaction('stale-2', 'AMAZON')])
  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 1)
  const row = () => f.app.db.get<any>('SELECT * FROM banking_reviews')!
  f.app.db.setSetting('banking.review.worn', { id: row().id, rounds: 1, pending: 2, classified: 0 })
  await f.app.financeReview.candidates(f.ctx(), {})
  f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: 'stale-wrap', name: 'finance_review_candidates', arguments: '{}' }] })
  await f.app.financeReview.candidates(f.ctx(), {})
  await f.complete()
  assert.ok(row().attempts >= 1, 'no debe resetear attempts a 0 tras desgastarse sin cambios')
  assert.ok(Date.parse(row().retry_at) - Date.now() >= 14 * 60_000, 'no debe programar retry_at a 1 s sin progreso')
})

test('a review whose three passes settled nothing stops: no timer revives it, and it starts again only when she asks (or, in the loop suite, a movement arrives or she answers)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await fixture(t)
  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 1)
  await f.complete(true)
  const id = f.app.db.get<any>('SELECT id FROM banking_reviews')!.id
  const row = () => f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id=?', id)!
  // The third failed attempt has finished waiting: the budget is spent.
  f.app.db.run("UPDATE banking_reviews SET attempts=3,state='error',reason='retry',retry_at=NULL WHERE id=?", id)
  await f.app.financeReview.request(false)
  assert.equal(row().reason, 'exhausted'); assert.equal(row().state, 'error'); assert.equal(f.queued.length, 1)
  assert.equal(row().retry_at, null, 'it announces no next attempt: it waits for something to change')
  assert.deepEqual(f.app.db.setting<any>('banking.review.worn', null), { id, rounds: 1, pending: row().pending, classified: row().classified }, 'ids and counts only')
  // Every beat of a week, and a row touched a moment ago: nothing starts.
  for (let day = 0; day < 7; day++) { t.mock.timers.tick(24 * 3_600_000); f.app.financeReview.tick(); await f.app.financeReview.request(false) }
  assert.equal(row().reason, 'exhausted'); assert.equal(row().attempts, 3); assert.equal(f.queued.length, 1)
  // Her «Revisar ahora» is hers: one fresh budget.
  await f.app.financeReview.request(true)
  assert.equal(f.queued.length, 2); assert.equal(row().attempts, 1); assert.equal(row().state, 'reviewing'); assert.equal(row().reason, null)
})

test('a review exhausted by an older version (it saved no retry_at) stays stopped, and one that saved its retry_at gets one budget back when it passes, then stops again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await fixture(t)
  await f.app.financeReview.configure(true)
  await f.complete(true)
  const id = f.app.db.get<any>('SELECT id FROM banking_reviews')!.id
  const row = () => f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id=?', id)!
  f.app.db.run("UPDATE banking_reviews SET attempts=3,state='error',reason='exhausted',retry_at=NULL,updated_at=? WHERE id=?", new Date(Date.now() - 86_400_000).toISOString(), id)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal(row().reason, 'exhausted'); assert.equal(row().attempts, 3); assert.equal(row().retry_at, null)
  // One with its time saved (older versions revived by timer): that time passing is its one budget back.
  f.app.db.run('UPDATE banking_reviews SET retry_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), id)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(row().attempts, 1); assert.equal(row().state, 'reviewing')
  // It settles nothing again: three passes wear it out, and it stops for good (until something changes).
  await f.complete(true)
  f.app.db.run("UPDATE banking_reviews SET attempts=3,state='error',reason='retry',retry_at=NULL WHERE id=?", id)
  await f.app.financeReview.request(false)
  assert.equal(row().reason, 'exhausted'); assert.equal(row().retry_at, null); assert.equal(f.queued.length, 2)
})

test('an answer of hers whose confirmation wore out is tried again after a cooldown instead of staying unapplied', async t => {
  const f = await fixture(t, [transaction('worn-1', 'Nebula Apothecary LLC'), transaction('worn-2', 'Nebula Apothecary LLC')])
  await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Estos movimientos eran cursos?', options: [{ label: 'Sí, cursos', category: 'education' }, { label: 'Te explico' }] })
  await f.complete(); answerAsk(f.app, ask.askId, { option: 'o1' })
  const confirm = f.banking.confirmCategories.bind(f.banking)
  let fail = true
  t.mock.method(f.banking, 'confirmCategories', async (...args: Parameters<typeof confirm>) => {
    if (fail) throw new Error('Synthetic storage failure')
    return confirm(...args)
  })
  const row = () => f.app.db.get<any>('SELECT * FROM banking_reviews')!
  const waitOver = () => f.app.db.run("UPDATE banking_reviews SET answer_retry_at='2000-01-01T00:00:00Z'")
  for (let n = 0; n < 3; n++) { waitOver(); await f.app.financeReview.request(false) }
  assert.equal(row().answer_attempts, 3)
  // Worn out: it says so and cools down (before, it stayed «exhausted» for good and her answer was never saved).
  waitOver(); await f.app.financeReview.request(false)
  assert.equal(row().reason, 'exhausted'); assert.equal(row().ask_id, ask.askId)
  const first = Date.parse(row().answer_retry_at) - Date.now()
  assert.ok(first > 14 * 60_000 && first <= 15 * 60_000)
  // Still cooling: nothing is tried.
  await f.app.financeReview.request(false)
  assert.equal(row().answer_attempts, 3)
  // The cooldown is over and saving works again: her answer is applied.
  fail = false; waitOver(); await f.app.financeReview.request(false)
  const done = await f.app.financeReview.status()
  assert.equal(done.classified, 2); assert.equal(done.pending, 0); assert.equal(done.askId, null)
  assert.ok((await f.banking.view()).transactions.every(x => x.category === 'education'))
})

for (const exhausted of [false, true]) test(`a pre-upgrade terminal consultation resumes ${exhausted ? 'exhausted' : 'retry-delayed'} Finance exactly once across restarts`, async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  assert.equal(f.row().state, 'error'); assert.ok(Date.parse(f.row().retry_at) > Date.now())
  if (exhausted) f.app.db.run("UPDATE banking_reviews SET attempts=3,reason='exhausted',retry_at=NULL WHERE id=?", f.row().id)
  const cursor = f.app.db.setting('banking.review.traversal', null)
  // Equivalent to installing 27 over a saved 26 result: no new event will arrive.
  f.app.financeReview.stop(); await f.unknown()
  assert.deepEqual(f.receipts(), []); assert.equal(f.queued.length, 1)
  f.restart(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.row().attempts, exhausted ? 4 : 2)
  assert.equal(f.queued[1]!.item.input.source, 'finance-review')
  assert.equal(typeof f.queued[1]!.item.done, 'function'); assert.equal(typeof f.queued[1]!.item.fail, 'function')
  assert.deepEqual(f.queued[1]!.item.opts.cap, ['finance', 'web', 'notify'])
  assert.equal(f.queued[1]!.item.opts.background, true); assert.equal(f.queued[1]!.item.opts.tainted, true)
  assert.deepEqual(f.app.db.setting('banking.review.traversal', null), cursor)
  assert.deepEqual(f.receipts()[0].transactions, f.references)
  assert.equal(f.receipts()[0].consumedBy.token, f.row().token)
  const receipt = f.receipts()
  await f.complete(); f.restart()
  for (let n = 0; n < 3; n++) { f.app.financeReview.collaborationReady(f.pending.collaboration.id); await f.app.financeReview.request(false) }
  await settle()
  assert.equal(f.queued.length, 2); assert.deepEqual(f.receipts(), receipt)
  assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
})

test('a terminal consultation waits for the active review and resumes with its Finance completion callback', async t => {
  const f = await teamResultFixture(t), resume = t.mock.method(f.app.runtime, 'resume', () => true)
  const token = f.row().token
  await f.unknown()
  assert.equal(f.queued.length, 1); assert.equal(f.row().token, token)
  assert.equal(f.receipts().length, 1); assert.equal(f.receipts()[0].consumedBy, undefined)
  await f.complete(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.notEqual(f.row().token, token)
  assert.equal(resume.mock.callCount(), 0, 'bound results must not open generic resumed turns')
  await f.complete()
  assert.equal(f.row().token, null, 'the resumed review has a working completion callback')
  assert.equal(f.row().state, 'error'); assert.ok(f.row().retry_at)
  f.app.financeReview.collaborationReady(f.pending.collaboration.id); await settle()
  assert.equal(f.queued.length, 2)
})

test('a terminal consultation waits for an unrelated active human turn without stopping it', async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  const conversationId = f.ctx().conversationId, stops = t.mock.method(f.app.runtime, 'stop', () => true)
  f.active.add(conversationId)
  await f.unknown(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal(f.receipts()[0].consumedBy, undefined); assert.equal(stops.mock.callCount(), 0)
  f.active.delete(conversationId)
  bus.publish({ type: 'run.finished', conversationId, runId: 'human-turn27' })
  await settle(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(stops.mock.callCount(), 0)
})

test('closing an App with a pending team continuation leaves no database work on the shared run bus', async t => {
  const f = await teamResultFixture(t)
  await f.unknown()
  assert.equal(f.receipts().length, 1); assert.equal(f.receipts()[0].consumedBy, undefined)
  const conversationId = f.ctx().conversationId
  f.active.clear(); await f.app.stop()
  t.mock.method(f.app, 'stop', async () => {}) // fixture cleanup must not close SQLite a second time
  let closedReads = 0
  t.mock.method(f.app.db, 'setting', () => { closedReads++; throw new Error('closed fixture database') })
  t.mock.method(f.app.db, 'get', () => { closedReads++; throw new Error('closed fixture database') })
  assert.doesNotThrow(() => bus.publish({ type: 'run.finished', conversationId, runId: 'closed-pending27' }))
  await settle()
  assert.equal(closedReads, 0); assert.equal(f.queued.length, 1)
})

test('a terminal result with only replaced fingerprints cannot wake the new transaction versions', async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  const candidates = await f.banking.reviewCandidates(f.finance.id, { limit: 200 })
  const descriptions = new Set(candidates.transactions.filter(c => f.references.some(r => r.transactionId === c.id)).map(c => c.description))
  await f.refresh(f.rows.map(r => descriptions.has(r.description) ? { ...r, amount: '-28.42' } : r))
  if (f.active.has(f.ctx().conversationId)) await f.complete()
  const queued = f.queued.length
  await f.unknown(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, queued); assert.equal(f.receipts().length, 1)
  assert.ok(f.receipts()[0].retiredAt); assert.equal(f.receipts()[0].consumedBy, undefined)
  assert.equal((await f.app.financeReview.status()).pending, 148)
  f.restart(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, queued)
})

test('a result already handled by the active pass does not repeat its human question or wake independent work', async t => {
  const f = await teamResultFixture(t)
  await f.unknown()
  const question = await f.app.financeReview.ask(f.ctx(), { transactions: f.references, question: '¿Qué propósito tuvieron estas tres compras?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }, true)
  await f.complete(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal((await f.app.financeReview.status()).askId, question.askId)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.equal((await f.app.financeReview.status()).pending, 148)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('subscription permission still gates an unconsumed result and restoration enables only one continuation', async t => {
  const f = await teamResultFixture(t)
  await f.complete(); f.app.financeReview.stop(); await f.unknown()
  f.app.agents.update(f.finance.id, { provider: 'chatgpt', model: 'fixture' }); f.restart()
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal((await f.app.financeReview.status()).recovery, 'models')
  assert.equal(f.receipts().some(r => r.consumedBy), false)
  f.app.providers.chatgpt.setAllowBackground(true); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.ok(f.receipts()[0].consumedBy)
  await f.complete(); f.restart(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2)
})

test('enqueue rejection restores the exact exhausted continuation and counter, with cooldown across restart', async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  f.app.db.run("UPDATE banking_reviews SET attempts=3,reason='exhausted',retry_at=NULL WHERE id=?", f.row().id)
  f.app.financeReview.stop(); await f.unknown(); f.restart()
  const cursor = f.app.db.setting('banking.review.traversal', null)
  const rejection = t.mock.method(f.app.runtime, 'enqueue', () => { throw new Error('Synthetic rejection before acceptance') })
  await f.app.financeReview.request(false); await settle()
  assert.equal(rejection.mock.callCount(), 1); assert.equal(f.queued.length, 1)
  assert.equal(f.row().attempts, 3); assert.equal(f.row().token, null)
  assert.equal(f.receipts()[0].consumedBy, undefined); assert.equal(f.receipts()[0].enqueueRejected.reviewId, f.row().id)
  assert.deepEqual(f.receipts()[0].transactions, f.references)
  assert.ok(Date.parse(f.row().retry_at) > Date.now())
  f.restart()
  for (let n = 0; n < 3; n++) { f.app.financeReview.collaborationReady(f.pending.collaboration.id); await f.app.financeReview.request(false) }
  await settle(); assert.equal(rejection.mock.callCount(), 1, 'duplicates and restart must respect the rejection cooldown')
  rejection.mock.restore()
  f.app.db.run('UPDATE banking_reviews SET retry_at=NULL WHERE id=?', f.row().id)
  f.restart(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.row().attempts, 4); assert.ok(f.receipts()[0].consumedBy)
  assert.deepEqual(f.app.db.setting('banking.review.traversal', null), cursor)
  const receipt = f.receipts()
  await f.complete(true); f.restart(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.deepEqual(f.receipts(), receipt)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

for (const callback of ['fail', 'skip'] as const) test(`an accepted continuation's ${callback} callback does not refund its result or attempt`, async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  f.app.db.run("UPDATE banking_reviews SET attempts=3,reason='exhausted',retry_at=NULL WHERE id=?", f.row().id)
  f.app.financeReview.stop(); await f.unknown(); f.restart()
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.row().attempts, 4)
  const receipt = f.receipts(), run = f.queued[1]!
  f.active.delete(run.conversationId)
  callback === 'fail' ? run.item.fail?.(new Error('Accepted work failed')) : run.item.skip?.()
  await settle(); f.restart()
  f.app.db.run('UPDATE banking_reviews SET retry_at=NULL WHERE id=?', f.row().id)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.deepEqual(f.receipts(), receipt)
  assert.equal(f.row().attempts, 4); assert.equal(f.row().reason, 'exhausted')
})

test('an exception after durable queue acceptance cannot refund a continuation', async t => {
  const f = await teamResultFixture(t)
  await f.complete()
  f.app.db.run("UPDATE banking_reviews SET attempts=3,reason='exhausted',retry_at=NULL WHERE id=?", f.row().id)
  f.app.financeReview.stop(); await f.unknown(); f.restart()
  const enqueue = f.app.runtime.enqueue.bind(f.app.runtime), store = new QueueStore(f.app.db)
  const acceptedThenError = t.mock.method(f.app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => {
    item.rowId = store.add(conversationId, item)
    enqueue(conversationId, item)
    throw new Error('Synthetic exception after acceptance')
  })
  await f.app.financeReview.request(false); await settle()
  assert.equal(acceptedThenError.mock.callCount(), 1); assert.equal(f.queued.length, 2)
  assert.equal(f.row().attempts, 4); assert.ok(f.receipts()[0].consumedBy)
  assert.ok(store.all().some(r => r.id === f.queued[1]!.item.rowId))
  acceptedThenError.mock.restore(); await f.complete(true); f.restart()
  f.app.db.run('UPDATE banking_reviews SET retry_at=NULL WHERE id=?', f.row().id)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.row().attempts, 4)
})

test('explicit opt-in upgrades legacy Finance tools and preserves grants; refresh/cooldown/heartbeat converge', async t => {
  const f = await fixture(t)
  f.app.agents.update(f.finance.id, { tools: ['finance', 'visuals'] })
  assert.equal((await f.app.financeReview.status()).enabled, false)
  assert.equal(f.queued.length, 0)
  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 1)
  assert.deepEqual(f.app.agents.get(f.finance.id).tools, ['finance', 'visuals', 'web', 'notify'])
  assert.equal(f.banking.access(f.main.id), 'balances')
  await Promise.all(Array.from({ length: 5 }, () => f.banking.sync()))
  bus.publish({ type: 'banking.updated' }); f.app.financeReview.tick()
  await settle(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal(f.downloads(), 1)
  assert.equal(f.app.db.all('SELECT * FROM banking_reviews').length, 1)
  assert.equal(f.queued[0]!.item.opts.tainted, true)
  assert.deepEqual(f.queued[0]!.item.opts.cap, ['finance', 'web', 'notify'])
  assert.doesNotMatch(f.queued[0]!.item.input.text, /PRIVATE_|19\.37|800\.12/)
})

test('receipt and model completion without persisted categories never mean done; retries are bounded', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  assert.equal((await f.app.financeReview.status()).state, 'reviewing')
  await f.complete()
  let status = await f.app.financeReview.status()
  assert.equal(status.state, 'error'); assert.equal(status.pending, 1); assert.equal(status.reviewedAt, null)
  await f.app.financeReview.request(false); assert.equal(f.queued.length, 1)
  for (let i = 0; i < 3; i++) { f.app.db.run('UPDATE banking_reviews SET retry_at = NULL'); await f.app.financeReview.request(false); if (f.queued.length > i + 1) await f.complete(true) }
  assert.equal(f.queued.length, 3)
  status = await f.app.financeReview.status(); assert.match(status.reason!, /atención/)
})

test('lost callback and discarded scheduled queue recover from durable lease and persisted progress', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const first = f.queued[0]!, store = new QueueStore(f.app.db)
  store.add(first.conversationId, first.item)
  f.active.clear(); f.app.financeReview.stop()
  f.app.runtime.recover()
  assert.equal(f.app.db.all('SELECT * FROM run_queue').length, 0)
  const reopened = new FinanceReview(f.app); Object.defineProperty(f.app, 'financeReview', { value: reopened, configurable: true })
  await reopened.request(false); assert.equal(f.queued.length, 1)
  f.app.db.run("UPDATE banking_reviews SET lease_until = '2000-01-01T00:00:00Z'")
  await reopened.request(false); assert.equal(f.queued.length, 2)
  const c = await reopened.candidates(f.ctx(), {}); await f.banking.categorize(c.transactions[0]!.id, 'education')
  f.active.clear(); await reopened.request(false)
  assert.equal((await reopened.status()).state, 'idle'); assert.equal((await reopened.status()).pending, 0)
})

test('two coordinators claim only one model attempt and pause/revocation/disabled tools stop writes', async t => {
  const f = await fixture(t)
  f.app.db.setSetting('banking.review.config', { enabled: true })
  const second = new FinanceReview(f.app); t.after(() => second.stop())
  await Promise.all([f.app.financeReview.request(false), second.request(false)])
  assert.equal(f.queued.length, 1)
  const c = await f.app.financeReview.candidates(f.ctx(), {})
  f.app.db.setSetting('paused', true)
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ transactionId: c.transactions[0]!.id, expectedFingerprint: c.transactions[0]!.fingerprint, category: 'other', evidence: { kind: 'merchant' } }]), /autorizada/)
  assert.equal((await f.app.financeReview.status()).state, 'blocked')
  f.app.db.setSetting('paused', false); f.banking.setAccess(f.finance.id, 'balances')
  await assert.rejects(f.app.financeReview.candidates(f.ctx(), {}), /autorizada/)
  f.banking.setAccess(f.finance.id, 'transactions'); f.app.db.setSetting('capabilities.disabled', ['web'])
  await f.app.financeReview.request(false); assert.equal(f.queued.length, 1)
  assert.ok(!toolsFor(f.app, f.app.agents.get(f.finance.id)).some(t => t.name === 'finance_merchant_search'))
  await assert.rejects(f.banking.forAgent(f.main.id, 'transactions'), /no tiene acceso/)
})

test('all >150 candidates are paginated and >200 doubts keep one durable card across snapshot changes', async t => {
  const rows = Array.from({ length: 301 }, (_, i) => transaction(`t${String(i).padStart(3, '0')}`, `PRIVATE_MERCHANT_${i}`))
  const f = await fixture(t, rows); await f.app.financeReview.configure(true)
  let cursor: string | undefined, count = 0
  do {
    f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: `read-${count}`, name: 'finance_review_candidates', arguments: JSON.stringify({ cursor, limit: 100 }) }] })
    const page = await f.app.financeReview.candidates(f.ctx(), { cursor, limit: 100 }); count += page.transactions.length; cursor = page.nextCursor ?? undefined
  } while (cursor)
  assert.equal(count, 301)
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Me explicas estos movimientos?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  assert.equal((await f.app.financeReview.status()).questions, 301)
  await f.refresh([...rows, transaction('new', 'STARBUCKS')])
  assert.equal((await f.app.financeReview.status()).askId, question.askId)
  assert.equal((await f.app.financeReview.status()).classified, 1)
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 1)
  assert.equal(f.app.db.all('SELECT * FROM banking_reviews WHERE ask_id IS NOT NULL').length, 1)
  assert.doesNotMatch(JSON.stringify(f.app.db.all('SELECT * FROM banking_reviews')), /PRIVATE_|19\.37|800\.12/)
})

test('heterogeneous category choice refused; authenticated answer persists once and learns through core', async t => {
  const f = await fixture(t, [transaction('a', 'HIDDEN_ALPHA'), transaction('b', 'HIDDEN_BETA')]); await f.app.financeReview.configure(true)
  await assert.rejects(f.app.financeReview.ask(f.ctx(), { question: '¿Son compras?', options: [{ label: 'Sí', category: 'shopping' }, { label: 'No' }] }), /comercios distintos/)
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué eran estos dos movimientos?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  const candidates = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const decision = { transactionId: candidates[0]!.id, expectedFingerprint: candidates[0]!.fingerprint, category: 'education' as const }
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [decision], question.askId), /confirmación humana/)
  const human = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'HIDDEN_ALPHA era un curso de educación; el otro aún no lo recuerdo.' })
  const result = await f.app.financeReview.categorize({ ...f.ctx(), background: false, pass: false, humanMessageId: human.id }, [decision], question.askId)
  assert.equal(result.applied, 1)
  assert.equal((await f.banking.view()).transactions.find(t => t.id === decision.transactionId)!.categorySource, 'user')
  // Replayed after it was confirmed: refused, saying her answer no longer covers it.
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [decision], question.askId), /solo cubre los movimientos de esa pregunta que siguen pendientes \(1\); estos no están entre ellos/)
  assert.equal(getAsk(f.app.db, question.askId).status, 'answered')
  assert.equal((await f.app.financeReview.status()).questions, 1)
})

test('one homogeneous button is bound to exact fingerprints; edits win and old question cannot replay', async t => {
  const f = await fixture(t, [transaction('a', 'Nebula Apothecary LLC'), transaction('b', 'Nebula Apothecary LLC')]); await f.app.financeReview.configure(true)
  const candidates = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Estos dos movimientos eran cursos?', options: [{ label: 'Sí, ambos cursos', category: 'education' }, { label: 'Te explico' }] })
  await f.complete()
  await f.banking.categorize(candidates[0]!.id, 'health')
  answerAsk(f.app, question.askId, { option: 'o1' })
  await f.app.financeReview.request(false)
  const data = await f.banking.view()
  assert.equal(data.transactions.find(t => t.id === candidates[0]!.id)!.category, 'health')
  assert.equal(data.transactions.find(t => t.id === candidates[1]!.id)!.category, 'education')
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidates[1]!.id, expectedFingerprint: candidates[1]!.fingerprint, category: 'shopping' }], question.askId), /confirmación humana/)
  assert.equal((await f.app.financeReview.status()).state, 'idle')
})

test('merchant search sends only a public business and invented evidence is rejected', async t => {
  assert.equal(publicMerchant('POS TST* Nebula Bakery Restaurant 123 NY', 'Nebula Bakery Restaurant'), true)
  assert.equal(publicMerchant('POS Jane Smith 123 NY', 'Jane Smith'), false)
  assert.equal(publicMerchant('ZELLE TO Jane Smith Restaurant', 'Jane Smith Restaurant'), false)
  assert.equal(publicMerchant('ACH AMAZON PAYROLL 123', 'Amazon'), false)
  assert.equal(publicMerchant('STARBUCKS 123', 'STARBUCKS 123'), false)
  const f = await fixture(t, [transaction('a', 'POS Nebula Apothecary LLC 123 NY')]); await f.app.financeReview.configure(true)
  const candidate = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const probe = await f.app.financeReview.merchant(f.ctx(), candidate.id, 'Nebula Apothecary LLC')
  assert.equal(probe.query, 'Nebula Apothecary LLC official business products services')
  const decision = { transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'dining' as const, evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/menu', summary: 'Official restaurant menu.' } }
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [decision]), /búsqueda real/)
  f.app.financeReview.recordResearch(f.ctx(), probe.fingerprint, 'Nebula Apothecary LLC', 'Restaurant: https://nebula.example/menu')
  assert.equal((await f.app.financeReview.categorize(f.ctx(), [decision])).applied, 1)
  assert.doesNotMatch(JSON.stringify(f.app.db.all('SELECT * FROM banking_review_research')), /Nebula|nebula|19\.37/)
  assert.ok(f.app.financeReview.toolRefusal('web_search', f.ctx()))
  // Outside the review's own conversation its tools say that, not that the review stopped being authorized.
  assert.match(String(f.app.financeReview.toolRefusal('finance_categorize', { ...f.ctx(), conversationId: 'cnv_otra' })), /solo funciona dentro de la revisión de Finanzas/)
  assert.equal(f.app.financeReview.toolRefusal('web_search', { ...f.ctx(), conversationId: 'cnv_otra' }), null)
  assert.ok(f.app.financeReview.toolRefusal('agent_task_create', f.ctx()))
  assert.ok(f.app.financeReview.toolRefusal('ask_resolve', f.ctx()))
})

test('narrow background gate does not allow finance_sync; manual uncategorized remains unresolved', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const ctx = f.ctx(), action = { tool: 'finance_categorize', category: 'finance' as const, tier: 1 as const, title: 'Categorías', details: {} }, verdict = { effect: 'allow' as const, reason: 'Local' }
  assert.equal(passRefusal({ name: 'finance_categorize', group: 'finance' }, {}, action, verdict, ctx), null)
  assert.ok(passRefusal({ name: 'finance_sync', group: 'finance' }, {}, { ...action, tool: 'finance_sync' }, verdict, ctx))
  f.app.db.setSetting('banking.review.config', { enabled: false })
  assert.ok(passRefusal({ name: 'finance_categorize', group: 'finance' }, {}, action, verdict, ctx))
  const movement = (await f.banking.view()).transactions[0]!
  await f.banking.categorize(movement.id, 'uncategorized')
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 0); assert.equal(status.pending, 0); assert.equal(status.manualUncategorized, 1); assert.equal(status.unresolved, 1)
})

test('an open question does not block researching a new unrelated merchant; scope remains fixed', async t => {
  const f = await fixture(t, [transaction('a', 'ZELLE TO PRIVATE_PERSON')]); await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué era esa transferencia?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  await f.refresh([transaction('a', 'ZELLE TO PRIVATE_PERSON'), transaction('b', 'POS Nebula Apothecary LLC 123 NY')])
  assert.equal(f.queued.length, 2)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(page.transactions.filter(t => t.awaitingClarification).length, 1)
  const candidate = page.transactions.find(t => !t.awaitingClarification)!
  const research = await f.app.financeReview.merchant(f.ctx(), candidate.id, 'Nebula Apothecary LLC')
  f.app.financeReview.recordResearch(f.ctx(), research.fingerprint, 'Nebula Apothecary LLC', 'https://nebula.example/about')
  const result = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'Public specialist pharmacy.' } }])
  assert.equal(result.applied, 1)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).askId, ask.askId)
  assert.equal((await f.app.financeReview.status()).questions, 1)
  assert.equal((await f.app.financeReview.status()).pending, 1)
  await f.app.financeReview.request(false); assert.equal(f.queued.length, 2)
})

test('expired question remains one card; fresh authenticated chat can clarify without replaying an old choice', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué era este movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  f.app.db.run("UPDATE asks SET status='expired' WHERE id=?", ask.askId)
  await f.app.financeReview.request(false)
  assert.equal((await f.app.financeReview.status()).askId, ask.askId)
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const d = { transactionId: c.id, expectedFingerprint: c.fingerprint, category: 'education' as const }
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [d], ask.askId), /confirmación humana/)
  const human = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'iphone', content: 'Era un curso. Ponlo en educación.' })
  assert.equal((await f.app.financeReview.categorize({ ...f.ctx(), humanMessageId: human.id, pass: false, background: false }, [d], ask.askId)).applied, 1)
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 1)
})

test('button requesting explanation followed by normal chat works; another chat cannot forge the answer', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué era este movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete(); answerAsk(f.app, ask.askId, { option: 'o1' })
  const other = f.app.conversations.create(f.finance.id)
  assert.ok(f.app.financeReview.toolRefusal('ask_resolve', { ...f.ctx(), conversationId: other.id }, { id: ask.askId, respuesta: 'Era educación' }))
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const human = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'Era educación.' })
  assert.equal((await f.app.financeReview.categorize({ ...f.ctx(), humanMessageId: human.id, background: false, pass: false }, [{ transactionId: c.id, expectedFingerprint: c.fingerprint, category: 'education' }], ask.askId)).applied, 1)
})

test('proactivity off, quiet hours and pause while provider loads preserve pending work', async t => {
  const f = await fixture(t)
  f.app.db.setSetting('proactivity', 'off'); await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 0); assert.equal((await f.app.financeReview.status()).state, 'blocked')
  f.app.db.setSetting('proactivity', 'auto')
  const clock = (n: number) => { const d = new Date(Date.now() + n * 60_000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
  f.app.db.setSetting('rhythm.quiet', { start: clock(-1), end: clock(1) })
  await f.app.financeReview.request(false); assert.equal(f.queued.length, 0)
  f.app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  t.mock.method(f.app.providers, 'config', async () => { f.app.db.setSetting('paused', true); return {} })
  await f.app.financeReview.request(false); assert.equal(f.queued.length, 0)
  assert.equal((await f.app.financeReview.status()).pending, 1)
})

test('missing model keeps backlog and a cooldown; refresh does not spin model probes', async t => {
  const f = await fixture(t); let probes = 0
  t.mock.method(f.app.providers, 'config', async () => { probes++; throw new Error('Not configured') })
  await f.app.financeReview.configure(true)
  assert.equal((await f.app.financeReview.status()).state, 'blocked')
  assert.equal((await f.app.financeReview.status()).pending, 1)
  await f.app.financeReview.request(false); await f.banking.sync(); await settle()
  assert.equal(probes, 1); assert.equal(f.queued.length, 0)
})

test('real runtime carries taint and gate through search, evidence receipt and category commit', async t => {
  const f = await fixture(t, [transaction('a', 'POS Nebula Apothecary LLC 123 NY')])
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const observed: any[] = [], searches: string[] = []
  let turn = 0, candidate: any
  PROVIDERS.push({ id: 'finance-review-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://never-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      observed.push(req)
      let calls: any[] = []
      if (turn === 0) calls = [{ name: 'web_search', args: { query: 'PRIVATE_ACCOUNT 800.12 PRIVATE_PERSON' } }, { name: 'finance_review_candidates', args: {} }]
      if (turn === 1) {
        candidate = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content).transactions[0]
        calls = [{ name: 'finance_merchant_search', args: { transactionId: candidate.id, merchant: 'Nebula Apothecary LLC' } }]
      }
      if (turn === 2) calls = [{ name: 'finance_categorize', args: { decisions: [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'Its public site describes a specialist pharmacy.' } }] } }]
      turn++
      yield { type: 'done', usage: { input: 10, output: 10, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Guardé la categoría.', ...(calls.length ? { toolCalls: calls.map((c, i) => ({ id: `f${turn}-${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-review-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: 'finance-review-fixture', model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    assert.match(String(url), /duckduckgo/)
    searches.push(new URL(String(url)).searchParams.get('q')!)
    return new Response('<a class="result__a" href="https://nebula.example/about">Nebula Apothecary LLC</a><a class="result__snippet">Specialist pharmacy.</a>')
  })
  await f.app.financeReview.configure(true)
  const conversationId = f.app.db.setting('banking.review.conversation', '')
  const deadline = Date.now() + 5000
  while (f.app.runtime.isRunning(conversationId) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(f.app.runtime.isRunning(conversationId), false)
  assert.equal(observed.length, 4)
  assert.deepEqual(searches, ['Nebula Apothecary LLC official business products services'])
  assert.equal((await f.banking.view()).transactions[0]!.category, 'health')
  assert.equal((await f.app.financeReview.status()).state, 'idle')
  assert.equal(f.app.conversations.get(conversationId).tainted, true)
  const content = JSON.stringify(f.app.conversations.messages(conversationId, { includeHidden: true }))
  assert.match(content, /herramientas específicas de Finanzas/)
})

test('closed unrelated App instances never query a database from the shared run bus', () => {
  const dirs: string[] = [], apps: InstanceType<typeof App>[] = [], reviews: InstanceType<typeof FinanceReview>[] = []
  try {
    for (let n = 0; n < 2; n++) {
      const dir = mkdtempSync(join(tmpdir(), 'faro-review-closed-')); dirs.push(dir)
      const app = new App({ dataDir: dir, realMac: false }); apps.push(app)
      app.financeReview.stop()
      app.db.setSetting('banking.review.conversation', `stale-${n}`)
      const review = new FinanceReview(app); reviews.push(review)
      app.db.close()
    }
    assert.doesNotThrow(() => bus.publish({ type: 'run.finished', conversationId: 'unrelated-live-conversation' }))
    assert.doesNotThrow(() => bus.publish({ type: 'run.finished', conversationId: 'stale-0' }))
    assert.doesNotThrow(() => bus.publish({ type: 'ask.updated', conversationId: 'stale-1' }))
  } finally {
    reviews.forEach(r => r.stop())
    for (const app of apps) { (app as any).unwatchForgets?.(); app.skills.stop(); app.backups.stop() }
    dirs.forEach(dir => rmSync(dir, { recursive: true, force: true }))
  }
})

test('501 confirmed movements survive partial batch failure and resume without replaying committed categories', async t => {
  const f = await fixture(t, Array.from({ length: 501 }, (_, i) => transaction(`batch-${i}`, 'Nebula Apothecary LLC')))
  await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Todos estos movimientos eran cursos?', options: [{ label: 'Sí, todos cursos', category: 'education' }, { label: 'Te explico' }] })
  await f.complete(); answerAsk(f.app, ask.askId, { option: 'o1' })
  const confirm = f.banking.confirmCategories.bind(f.banking), sizes: number[] = []
  let fail = true
  t.mock.method(f.banking, 'confirmCategories', async (...args: Parameters<typeof confirm>) => {
    sizes.push(args[1].length)
    if (fail && sizes.length === 2) throw new Error('Synthetic interrupted second batch')
    return confirm(...args)
  })
  await f.app.financeReview.request(false)
  const partial = await f.app.financeReview.status()
  assert.equal(partial.classified, 200); assert.equal(partial.pending, 301); assert.equal(partial.questions, 301)
  assert.equal(partial.askId, ask.askId); assert.equal(getAsk(f.app.db, ask.askId).status, 'answered')
  assert.ok(partial.nextAttemptAt)
  const committed = (await kept(f.banking)).filter(t => t.category).map(t => [t.id, t.categoryVersion])
  await f.app.financeReview.request(false); assert.equal(sizes.length, 2)
  f.app.financeReview.stop()
  Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true })
  f.app.db.run("UPDATE banking_reviews SET answer_retry_at='2000-01-01T00:00:00Z'")
  fail = false; await f.app.financeReview.request(false)
  const done = await f.app.financeReview.status()
  assert.equal(done.classified, 501); assert.equal(done.pending, 0); assert.equal(done.questions, 0); assert.equal(done.askId, null)
  assert.deepEqual(sizes, [200, 200, 200, 101])
  const final = await kept(f.banking)
  for (const [id, version] of committed) assert.equal(final.find(t => t.id === id)!.categoryVersion, version)
})

test('deleting the review chat requires explicit resumption and never carries its old confirmation', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const old = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué era ese movimiento?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  await f.complete()
  const original = f.ctx().conversationId
  f.app.conversations.delete(original)
  await f.app.financeReview.request(false)
  assert.equal((await f.app.financeReview.status()).state, 'blocked')
  assert.equal((await f.app.financeReview.status()).conversationId, null)
  assert.equal(f.queued.length, 1)
  await f.app.financeReview.request(true)
  assert.notEqual(f.ctx().conversationId, original)
  assert.equal((await f.app.financeReview.status()).askId, null)
  const current = await f.app.financeReview.ask(f.ctx(), { question: '¿Me explicas el movimiento pendiente?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] })
  const candidate = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const human = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'Era un curso de educación.' })
  const decision = { transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'education' as const }
  await assert.rejects(f.app.financeReview.categorize({ ...f.ctx(), humanMessageId: human.id }, [decision], old.askId), /confirmación humana/)
  assert.equal((await f.app.financeReview.categorize({ ...f.ctx(), humanMessageId: human.id }, [decision], current.askId)).applied, 1)
})

test('an expired producer cannot enqueue or overwrite a successor after its provider lookup resumes', async t => {
  const f = await fixture(t)
  let release!: () => void, entered!: () => void, calls = 0
  const ready = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  t.mock.method(f.app.providers, 'config', async () => {
    if (++calls === 1) { entered(); await gate }
    return { apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }
  })
  const first = f.app.financeReview.configure(true)
  await ready
  f.app.db.run("UPDATE banking_reviews SET lease_until='2000-01-01T00:00:00Z'")
  const second = new FinanceReview(f.app); t.after(() => second.stop())
  await second.request(false)
  assert.equal(f.queued.length, 1)
  const successor = f.app.db.get<{ token: string }>('SELECT token FROM banking_reviews')!.token
  release(); await first
  assert.equal(f.queued.length, 1)
  assert.equal(f.app.db.get<{ token: string }>('SELECT token FROM banking_reviews')!.token, successor)
})

test('an expired orphan from an older snapshot cannot stop its valid successor', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  f.active.clear()
  f.app.db.run("UPDATE banking_reviews SET lease_until='2000-01-01T00:00:00Z'")
  await f.refresh([transaction('one'), transaction('two', 'PRIVATE_MERCHANT_BETA')])
  const current = f.ctx().conversationId
  assert.equal(f.queued.length, 2); assert.equal(f.app.runtime.isRunning(current), true)
  await f.app.financeReview.request(false)
  assert.equal(f.app.runtime.isRunning(current), true)
  assert.equal(f.app.db.all('SELECT id FROM banking_reviews WHERE token IS NOT NULL').length, 1)
})

test('lease timeout stops only its own running attempt, never a subsequent human turn', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  f.app.db.run("UPDATE banking_reviews SET lease_until='2000-01-01T00:00:00Z'")
  bus.publish({ type: 'run.started', conversationId: f.ctx().conversationId, runId: 'new-human-turn' })
  await f.app.financeReview.request(false)
  assert.equal(f.app.runtime.isRunning(f.ctx().conversationId), true)
  f.active.clear(); bus.publish({ type: 'run.finished', conversationId: f.ctx().conversationId, runId: 'new-human-turn' })
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2)
  f.app.db.run("UPDATE banking_reviews SET lease_until='2000-01-01T00:00:00Z' WHERE token IS NOT NULL")
  await f.app.financeReview.request(false)
  assert.equal(f.app.runtime.isRunning(f.ctx().conversationId), false)
  assert.equal((await f.app.financeReview.status()).state, 'error')
})

test('automatic evidence is required and missing fields identify all 78 rejected decisions without rereading data', async t => {
  const f = await fixture(t, Array.from({ length: 90 }, (_, i) => transaction(`missing-${i}`, 'AMAZON')))
  await f.app.financeReview.configure(true)
  const automatic = financeTools.find(t => t.name === 'finance_categorize')!
  const human = financeTools.find(t => t.name === 'finance_confirm_categories')!
  const schema: any = automatic.parameters
  assert.ok(schema.properties.decisions.items.required.includes('evidence'))
  assert.ok((human.parameters as any).required.includes('confirmationId'))
  let cursor: string | undefined, candidates: any[] = []
  do {
    f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: `read-${candidates.length}`, name: 'finance_review_candidates', arguments: JSON.stringify({ cursor, limit: 200 }) }] })
    const page = await f.app.financeReview.candidates(f.ctx(), { cursor, limit: 200 }); assert.ok(page.transactions.length <= 40); assert.ok(JSON.stringify(page).length <= 12000); candidates.push(...page.transactions); cursor = page.nextCursor ?? undefined
  } while (cursor)
  assert.equal(candidates.length, 90)
  const result = JSON.parse((await automatic.run({ decisions: candidates.slice(0, 78).map(t => ({ transactionId: t.id, expectedFingerprint: t.fingerprint, category: 'shopping' })) }, f.ctx())).content)
  assert.equal(result.ok, false); assert.equal(result.applied, 0); assert.equal(result.issueCount, 78)
  assert.deepEqual(result.fields.find((f: any) => f.field === 'evidence').indices, Array.from({ length: 78 }, (_, i) => i))
  assert.match(result.recovery.reread, /no.*releas|No releas/)
  assert.equal((await f.banking.view()).transactions.filter(t => t.category).length, 0)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).askId, null, 'contract errors do not manufacture a global clarification')
})

test('a technical search rejection never manufactures a clarification and the next pass explores other pages', async t => {
  const f = await fixture(t, Array.from({ length: 85 }, (_, i) => transaction(`scope-${i}`, 'ZELLE TO SYNTHETIC PERSON')))
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(page.transactions.length, 20)
  f.app.conversations.add(f.ctx().conversationId,{role:'assistant',source:'agent',content:'',toolCalls:[{id:'shortened-search',name:'finance_merchant_search',arguments:'{}'}]})
  await assert.rejects(f.app.financeReview.merchant(f.ctx(), page.transactions[0]!.id, 'Synthetic Person'), /nombre comercial/)
  await f.complete()
  let status = await f.app.financeReview.status()
  assert.equal(status.questions, 0); assert.equal(status.pending, 85)
  const original = status.askId
  f.app.db.run('UPDATE banking_reviews SET retry_at=NULL')
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2, 'an unanswered ambiguity does not block other pages')
  status = await f.app.financeReview.status(); assert.equal(status.askId, original)
  const subsequent = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(subsequent.transactions.filter(t => t.awaitingClarification).length, 0)
  assert.ok(subsequent.transactions.every(t => !page.transactions.some(p => p.id === t.id)))
})

test('model finance_ask cannot bind pages it has not examined', async t => {
  const f = await fixture(t, Array.from({ length: 70 }, (_, i) => transaction(`ask-scope-${i}`, 'AMAZON')))
  await f.app.financeReview.configure(true)
  const askTool = financeTools.find(t => t.name === 'finance_ask')!
  const args = { question: '¿Qué compraste en estos movimientos?', options: [{ label: 'Te explico' }, { label: 'Revisamos juntos' }] }
  const unseen = JSON.parse((await askTool.run(args, f.ctx())).content)
  assert.equal(unseen.error, 'invalid_clarification_request')
  assert.equal(unseen.recovery.tool, 'finance_ask')
  assert.equal(unseen.recovery.automatic, undefined)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const asked = JSON.parse((await askTool.run(args, f.ctx())).content)
  assert.ok(asked.askId)
  assert.equal((await f.app.financeReview.status()).questions, page.transactions.length)
  assert.equal((await f.app.financeReview.status()).pending, 70)
})

test('old 64k tool exchanges are bounded only in model context, retaining questions, late answers and current-pass protocol', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const conversationId = f.ctx().conversationId
  const question = await f.app.financeReview.ask(f.ctx(), { question: '¿Era un curso?', options: [{ label: 'Te explico' }, { label: 'Revisamos juntos' }] })
  const c = f.app.conversations
  c.add(conversationId, { role: 'user', source: 'mac', content: 'Conserva mis decisiones manuales.' })
  c.add(conversationId, { role: 'assistant', content: 'Estos fueron los datos que revisé.', toolCalls: [{ id: 'old-large', name: 'finance_review_candidates', arguments: '{}' }], meta: { reasoning_details: [{ opaque: 'OPAQUE-OLD-'.repeat(8000) }] }, reasoning: 'large old reasoning' })
  c.add(conversationId, { role: 'tool', content: JSON.stringify({ transactions: 'SYNTHETIC-OLD-DATA-'.repeat(4000) }), toolCallId: 'old-large', toolName: 'finance_review_candidates' })
  c.add(conversationId, { role: 'assistant', content: '', toolCalls: [{ id: 'old-ask', name: 'finance_ask', arguments: JSON.stringify({ question: '¿Era un curso?', transactions: ['old ids'] }) }], meta: { opaque: 'old ask provider replay' } })
  c.add(conversationId, { role: 'tool', content: JSON.stringify({ askId: question.askId }), toolCallId: 'old-ask', toolName: 'finance_ask' })
  answerAsk(f.app, question.askId, { text: 'Era un curso de dibujo; educación.' })
  c.add(conversationId, { role: 'user', content: '[Tu persona respondió: Era un curso de dibujo; educación.]', source: 'ask', hidden: true })
  const anchor = c.add(conversationId, { role: 'user', content: 'Revisión financiera autorizada nueva-pasada. Retoma el trabajo.', source: 'finance-review', hidden: true })
  c.add(conversationId, { role: 'assistant', content: '', toolCalls: [{ id: 'new-read', name: 'finance_review_candidates', arguments: '{}' }], meta: { opaque: 'current provider bytes' } })
  c.add(conversationId, { role: 'tool', content: '{"transactions":[]}', toolCallId: 'new-read', toolName: 'finance_review_candidates' })
  const stored = JSON.stringify(c.messages(conversationId, { includeHidden: true }))
  const full = c.history(c.get(conversationId), false)
  const view = f.app.financeReview.modelHistory(conversationId, full, { messageId: anchor.id })
  assert.ok(JSON.stringify(full).length > 64000); assert.ok(JSON.stringify(view).length < 10000)
  assert.ok(view.some(m => m.role === 'user' && m.content === 'Conserva mis decisiones manuales.'))
  assert.ok(view.some(m => m.role === 'user' && m.content.includes('Era un curso de dibujo')))
  assert.match(JSON.stringify(view), /¿Era un curso\?|curso de dibujo/)
  assert.equal(view.find(m => m.toolCalls?.some(c => c.id === 'new-read'))!.meta!.opaque, 'current provider bytes')
  assert.ok(!JSON.stringify(view).includes('OPAQUE-OLD-'))
  const ids = new Set(view.flatMap(m => m.toolCalls?.map(c => c.id) ?? []))
  assert.ok(view.filter(m => m.role === 'tool').every(m => ids.has(m.toolCallId!)))
  assert.equal(JSON.stringify(c.messages(conversationId, { includeHidden: true })), stored)
  const foreign = c.create(f.main.id)
  assert.equal(f.app.financeReview.modelHistory(foreign.id, full, { messageId: anchor.id }), full)
  assert.equal(JSON.stringify(f.app.financeReview.modelHistory(foreign.id, full, { messageId: anchor.id })), JSON.stringify(full))
  await f.complete()
  const rows = (await f.app.financeReview.candidates({ ...f.ctx(), pass: false }, {})).transactions
  const result = JSON.parse((await financeTools.find(t => t.name === 'finance_confirm_categories')!.run({ confirmationId: question.askId, decisions: [{ transactionId: rows[0]!.id, expectedFingerprint: rows[0]!.fingerprint, category: 'education' }] }, { ...f.ctx(), pass: false, background: false })).content)
  assert.equal(result.applied, 1)
  f.banking.setAccess(f.finance.id, 'none')
  await assert.rejects(financeTools.find(t => t.name === 'finance_confirm_categories')!.run({ confirmationId: question.askId, decisions: [] }, f.ctx()), /autorizada/)
})

test('history anchors use persisted reading order across duplicate prompts, queued replies and summary prefixes', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const cid = f.ctx().conversationId, c = f.app.conversations, repeated = 'Revisión financiera autorizada repetida. Retoma lo pendiente.'
  c.add(cid, { role: 'user', content: repeated, source: 'finance-review', hidden: true })
  c.add(cid, { role: 'assistant', content: '', toolCalls: [{ id: 'duplicate-old', name: 'finance_review_candidates', arguments: '{}' }], meta: { opaque: 'DUPLICATE-OLD-OPAQUE-'.repeat(4000) } })
  c.add(cid, { role: 'tool', content: 'DUPLICATE-OLD-PAYLOAD-'.repeat(4000), toolCallId: 'duplicate-old', toolName: 'finance_review_candidates' })
  const delayed = c.add(cid, { role: 'user', content: repeated, source: 'mac', meta: { queued: true } })
  const current = c.add(cid, { role: 'user', content: repeated, source: 'finance-review', hidden: true })
  c.add(cid, { role: 'assistant', content: '', toolCalls: [{ id: 'duplicate-current', name: 'finance_review_candidates', arguments: '{}' }], meta: { opaque: 'CURRENT-DUPLICATE-PROVIDER' } })
  const result = c.add(cid, { role: 'tool', content: '{"transactions":[]}', toolCallId: 'duplicate-current', toolName: 'finance_review_candidates' })
  c.updateMessage(delayed.id, { meta: { readAfter: result.seq } })
  c.add(cid, { role: 'user', content: repeated, source: 'mac', meta: { queued: true } })
  c.update(cid, { summary: 'Contexto anterior conservado.' })
  const stored = JSON.stringify(c.messages(cid, { includeHidden: true }))
  const history = c.history(c.get(cid), false)
  const view = f.app.financeReview.modelHistory(cid, history, { messageId: current.id, humanMessageId: delayed.id })
  assert.ok(JSON.stringify(history).length > 88000)
  assert.ok(JSON.stringify(view).length < 10000)
  assert.ok(!JSON.stringify(view).includes('DUPLICATE-OLD-'))
  assert.ok(view.some(m => m.toolCallId === 'duplicate-current'))
  assert.equal(view.find(m => m.toolCalls?.some(call => call.id === 'duplicate-current'))!.meta!.opaque, 'CURRENT-DUPLICATE-PROVIDER')
  assert.equal(view.filter(m => m.role === 'user' && m.content === repeated).length, 2, 'keep the current pass and delivered human reply; omit only the earlier generated prompt')
  assert.equal(JSON.stringify(c.messages(cid, { includeHidden: true })), stored)
})

test('repeated automatic Finance instructions are compacted without changing human authority or the current pass', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const cid = f.ctx().conversationId, c = f.app.conversations
  const instruction = 'Revisión financiera autorizada antigua. '.repeat(120)
  const human = 'No cambies mis categorías manuales; consulta primero a Faro.'
  c.add(cid, { role: 'user', source: 'mac', content: human })
  for (let i = 0; i < 54; i++) {
    c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: instruction })
    c.add(cid, { role: 'assistant', source: 'agent', content: 'Conservé el trabajo pendiente.' })
    c.add(cid, { role: 'user', source: 'continue', hidden: true, content: 'Quedan dos pasos en la revisión anterior.' })
  }
  c.add(cid, { role: 'user', source: 'ask', hidden: true, content: 'La persona respondió: consulta a Faro antes de preguntarme otra vez.' })
  // Same text is not enough to identify a generated message: this one is human and must survive.
  c.add(cid, { role: 'user', source: 'mac', content: instruction })
  const current = c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: instruction })
  c.add(cid, { role: 'assistant', content: '', toolCalls: [{ id: 'live-context-call', name: 'finance_review_candidates', arguments: '{}' }], meta: { opaque: 'CURRENT_PROTOCOL' } })
  c.add(cid, { role: 'tool', toolCallId: 'live-context-call', toolName: 'finance_review_candidates', content: '{"transactions":[]}' })
  c.add(cid, { role: 'user', source: 'continue', hidden: true, content: 'Preserva esta instrucción del turno actual.' })
  const before = JSON.stringify(c.messages(cid, { includeHidden: true }))
  const history = c.history(c.get(cid), false)
  const view = f.app.financeReview.modelHistory(cid, history, { messageId: current.id })
  assert.ok(JSON.stringify(view).length < JSON.stringify(history).length * .1)
  assert.equal(view.filter(m => m.role === 'user' && m.content === instruction).length, 2)
  assert.ok(view.some(m => m.content === human))
  assert.ok(view.some(m => m.role === 'user' && m.content.startsWith('La persona respondió:')))
  assert.ok(view.some(m => m.content === 'Preserva esta instrucción del turno actual.'))
  assert.equal(view.find(m => m.toolCalls?.some(x => x.id === 'live-context-call'))!.meta!.opaque, 'CURRENT_PROTOCOL')
  assert.ok(view.some(m => m.toolCallId === 'live-context-call'))
  assert.equal(JSON.stringify(c.messages(cid, { includeHidden: true })), before)
  assert.equal(f.app.financeReview.modelHistory(cid, history, { messageId: 'missing-anchor' }), history)
  const foreign = c.create(f.main.id)
  assert.equal(f.app.financeReview.modelHistory(foreign.id, history, { messageId: current.id }), history)
})

test('shortening previous generated instructions preserves one-time memory, corrections and inbox context', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const cid = f.ctx().conversationId, c = f.app.conversations
  const { contextBlock } = await import('../src/agents/prompt.ts')
  const context = contextBlock({ source: 'finance-review', pendingApprovals: 0,
    memories: [{ id: 'mem-context-kept', kind: 'preference', content: 'Preserva mis categorías manuales.', origin: 'user', updatedAt: new Date().toISOString() } as any],
    corrections: ['No clasifiques todos los cargos de Amazon como comida.'],
    inbox: ['Faro encontró el recibo de unos libros.'] })
  const previous = c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: 'PRODUCER_TEXT_TO_OMIT' })
  c.updateMessage(previous.id, { context, recalled: ['mem-context-kept'] })
  c.add(cid, { role: 'assistant', content: 'Pendiente de continuar.' })
  const current = c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: 'CURRENT_PRODUCER' })
  const history = c.history(c.get(cid), false), stored = JSON.stringify(c.messages(cid, { includeHidden: true }))
  const view = f.app.financeReview.modelHistory(cid, history, { messageId: current.id })
  assert.ok(!JSON.stringify(view).includes('PRODUCER_TEXT_TO_OMIT'))
  const retained = view.find(m => m.content === context)!
  assert.equal(retained.role, 'user')
  assert.ok(view.indexOf(retained) < view.findIndex(m => m.content === 'CURRENT_PRODUCER'))
  assert.ok(c.recalledInWindow(c.get(cid)).includes('mem-context-kept'))
  assert.equal(JSON.stringify(c.messages(cid, { includeHidden: true })), stored)
})

test('unexpected generated content and attachments are kept intact instead of guessed away', async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const cid = f.ctx().conversationId, c = f.app.conversations
  c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: 'WITH_ATTACHMENT', images: [{ id: 'img_synthetic', mime: 'image/png' }] })
  c.add(cid, { role: 'user', source: 'continue', hidden: true, content: 'EXPECTED_CONTENT' })
  const current = c.add(cid, { role: 'user', source: 'finance-review', hidden: true, content: 'CURRENT' })
  const history = c.history(c.get(cid), false)
  const changed = history.find(m => m.content === 'EXPECTED_CONTENT')!
  changed.content += '\nADDITIONAL_CONTEXT_NOT_IN_STORED_ROW'
  const view = f.app.financeReview.modelHistory(cid, history, { messageId: current.id })
  assert.ok(view.includes(changed))
  assert.ok(view.includes(history.find(m => m.content.startsWith('WITH_ATTACHMENT'))!))
})

for (const reply of ['chat', 'ask'] as const) test(`real runtime preserves current tool exchanges for a late human ${reply} answer`, async t => {
  const f = await fixture(t); await f.app.financeReview.configure(true)
  const ask = await f.app.financeReview.ask(f.ctx(), { question: '¿Qué era ese movimiento?', options: [{ label: 'Te explico' }, { label: 'Después' }] })
  await f.complete()
  const cid = f.ctx().conversationId, c = f.app.conversations
  c.add(cid, { role: 'assistant', content: 'Datos antiguos', toolCalls: [{ id: 'human-old', name: 'finance_transactions', arguments: '{}' }], meta: { opaque: 'OLD-HUMAN-OPAQUE-'.repeat(8000) } })
  c.add(cid, { role: 'tool', content: 'OLD-HUMAN-PAYLOAD-'.repeat(4000), toolCallId: 'human-old', toolName: 'finance_transactions' })
  const stored = c.messages(cid, { includeHidden: true }), last = stored.at(-1)!.seq
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const providerId = `finance-human-${reply}`, observed: any[] = []; let step = 0, sawCurrent = false
  PROVIDERS.push({ id: providerId, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      observed.push(req); let calls: { name: string; args: any }[] = []
      if (step === 0) calls = [{ name: 'finance_review_candidates', args: {} }]
      if (step === 1) {
        const result = [...req.messages].reverse().find((m: any) => m.role === 'tool' && m.toolName === 'finance_review_candidates')
        assert.ok(result); sawCurrent = true
        const candidate = JSON.parse(result.content).transactions[0]
        const call = req.messages.find((m: any) => m.toolCalls?.some((c: any) => c.id === result.toolCallId))
        assert.ok(call, 'The current tool result retains its matching call')
        assert.equal(call.meta.opaque, 'CURRENT-HUMAN-PROVIDER')
        calls = [{ name: 'finance_confirm_categories', args: { confirmationId: ask.askId, decisions: [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'education' }] } }]
      }
      if (step === 2) assert.equal(JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_confirm_categories').content).applied, 1)
      step++
      yield { type: 'done', usage: { input: 100, output: 10, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Guardé educación.', ...(calls.length ? { meta: { opaque: 'CURRENT-HUMAN-PROVIDER' }, toolCalls: calls.map((call, i) => ({ id: `human-${step}-${i}`, name: call.name, arguments: JSON.stringify(call.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === providerId); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: providerId, model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  if (reply === 'chat') f.app.runtime.send(cid, { text: 'Era un curso de dibujo. Ponlo en educación.', source: 'mac' })
  else answerAsk(f.app, ask.askId, { text: 'Era un curso de dibujo. Ponlo en educación.' })
  const until = Date.now() + 5000
  while (f.app.runtime.isRunning(cid) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(f.app.runtime.isRunning(cid), false); assert.equal(sawCurrent, true)
  assert.equal((await f.banking.view()).transactions[0]!.category, 'education')
  assert.ok(observed.every(req => !JSON.stringify(req.messages).includes('OLD-HUMAN-PAYLOAD-')))
  assert.ok(observed.every(req => !JSON.stringify(req.messages).includes('OLD-HUMAN-OPAQUE-')))
  assert.deepEqual(c.messages(cid, { includeHidden: true }).filter(m => m.seq <= last), stored)
})

test('scripted model reproduces six rejected searches, three unverified sources and 78 missing evidences, then recovers', async t => {
  const publicRows = [
    transaction('recover-public-a', 'IKEA.COM 123 MAIN ST ALDEN OH 5555550101'),
    transaction('recover-public-b', 'DELTA ALDEN OH'),
    transaction('recover-public-c', 'POS Nebula Apothecary LLC 123 MAIN ST 8005550123 12345 ALDEN OH USA'),
  ]
  const privateRows = [transaction('recover-private-a', 'ZELLE TO SYNTHETIC PERSON'), transaction('recover-private-b', 'ACH SYNTHETIC CREDIT'), transaction('recover-private-c', 'VENMO SYNTHETIC PERSON')]
  const f = await fixture(t, [...publicRows, ...privateRows, ...Array.from({ length: 199 }, (_, i) => transaction(`recover-mixed-${i}`, 'AMAZON'))])
  await f.app.financeReview.configure(true); await f.complete(true)
  const conversationId = f.ctx().conversationId, c = f.app.conversations
  c.add(conversationId, { role: 'user', source: 'mac', content: 'Quiero que lo revises sin adivinar.' })
  c.add(conversationId, { role: 'assistant', content: '', toolCalls: [{ id: 'historic-large', name: 'finance_review_candidates', arguments: '{}' }], meta: { opaque: 'PRIVATE-OLD-OPAQUE-'.repeat(4000) } })
  c.add(conversationId, { role: 'tool', content: JSON.stringify({ transactions: 'PRIVATE-OLD-PAYLOAD-'.repeat(4000) }), toolCallId: 'historic-large', toolName: 'finance_review_candidates' })
  const before = c.messages(conversationId, { includeHidden: true }), beforeLast = before.at(-1)!.seq
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const observed: any[] = [], searches: string[] = [], collected = new Map<string, any>()
  let phase = 'pages', callNumber = 0, receiptErrors = 0, evidenceErrors = 0, secondPass = false
  const identity = (t: any) => t.description.startsWith('IKEA') ? 'IKEA' : t.description.startsWith('DELTA') ? 'Delta' : 'Nebula Apothecary LLC'
  const category = (t: any) => t.description.startsWith('IKEA') ? 'shopping' : t.description.startsWith('DELTA') ? 'travel' : 'health'
  const chosen = () => [...collected.values()].filter(t => /^(IKEA|DELTA|POS Nebula)/.test(t.description))
  PROVIDERS.push({ id: 'finance-recovery-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      observed.push(req)
      let calls: { name: string; args: any }[] = []
      if (secondPass) {
        if (phase === 'second-read') { calls = [{ name: 'finance_review_candidates', args: {} }]; phase = 'second-done' }
      } else if (phase === 'pages') {
        const last = [...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates')
        const page = last ? JSON.parse(last.content) : null
        if (page) { assert.ok(page.transactions.length <= 40); assert.ok(last.content.length <= 12000); for (const t of page.transactions) collected.set(t.id, t) }
        if (!page || page.hasMore) calls = [{ name: 'finance_review_candidates', args: { limit: 200, ...(page ? { cursor: page.nextCursor } : {}) } }]
        else {
          assert.equal(collected.size, 205)
          const six = [...chosen(), ...[...collected.values()].filter(t => /^(ZELLE|ACH|VENMO)/.test(t.description))]
          calls = six.map(t => ({ name: 'finance_merchant_search', args: { transactionId: t.id, merchant: 'Unverified Person' } }))
          phase = 'receipt'
        }
      } else if (phase === 'receipt') {
        calls = [{ name: 'finance_categorize', args: { decisions: chosen().map(t => ({ transactionId: t.id, expectedFingerprint: t.fingerprint, category: category(t), evidence: { kind: 'merchant', merchant: identity(t), sourceUrl: 'https://merchant.example/about', summary: 'Claim without a receipt.' } })) } }]
        phase = 'missing'
      } else if (phase === 'missing') {
        const result = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_categorize').content)
        receiptErrors = result.issueCount; assert.equal(receiptErrors, 3); assert.equal(result.applied, 0)
        calls = [{ name: 'finance_categorize', args: { decisions: [...collected.values()].slice(0, 78).map(t => ({ transactionId: t.id, expectedFingerprint: t.fingerprint, category: 'shopping' })) } }]
        phase = 'research'
      } else if (phase === 'research') {
        const result = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_categorize').content)
        evidenceErrors = result.issueCount; assert.equal(evidenceErrors, 78); assert.equal(result.fields[0].field, 'evidence')
        calls = chosen().map(t => ({ name: 'finance_merchant_search', args: { transactionId: t.id, merchant: identity(t) } }))
        phase = 'save'
      } else if (phase === 'save') {
        calls = [{ name: 'finance_categorize', args: { decisions: chosen().map(t => ({ transactionId: t.id, expectedFingerprint: t.fingerprint, category: category(t), evidence: { kind: 'merchant', merchant: identity(t), sourceUrl: 'https://merchant.example/about', summary: 'Public site identifies its specialist business; broad category only.' } })) } }]
        phase = 'ask'
      } else if (phase === 'ask') {
        calls = [{ name: 'finance_ask', args: { transactions: [...collected.values()].filter(t => /^(ZELLE|ACH|VENMO)/.test(t.description)).map(t => ({ transactionId: t.id, expectedFingerprint: t.fingerprint })), question: '¿Cuál era el propósito de estas transferencias?', context: 'La transferencia no identifica una compra pública verificable.', options: [{ label: 'Te explico' }, { label: 'Después' }] } }]
        phase = 'done'
      }
      callNumber++
      yield { type: 'done', usage: { input: 100, output: 20, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Guardé lo confirmado. Quedan movimientos por investigar.', ...(calls.length ? { toolCalls: calls.map((call, i) => ({ id: `recover-${callNumber}-${i}`, name: call.name, arguments: JSON.stringify(call.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-recovery-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: 'finance-recovery-fixture', model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    assert.match(String(url), /duckduckgo/)
    const query = new URL(String(url)).searchParams.get('q')!; searches.push(query)
    assert.doesNotMatch(query, /555555|800555|12345|ALDEN|MAIN ST|19\.37|SYNTHETIC PERSON/)
    return new Response('<a class="result__a" href="https://merchant.example/about">Official public business</a><a class="result__snippet">IKEA home retailer, Delta airline, or Nebula specialist pharmacy.</a>')
  })
  const finish = async () => { const until = Date.now() + 5000; while (f.app.runtime.isRunning(conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5)); await settle(); assert.equal(f.app.runtime.isRunning(conversationId), false) }
  await f.app.financeReview.request(true); await finish()
  assert.equal(receiptErrors, 3); assert.equal(evidenceErrors, 78); assert.equal(searches.length, 3)
  let status = await f.app.financeReview.status()
  assert.equal(status.classified, 3); assert.equal(status.pending, 202); assert.equal(status.questions, 3)
  assert.ok(status.askId); assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.equal(getAsk(f.app.db, status.askId).replyPolicy, 'text_or_choice')
  assert.ok(observed.every(req => !JSON.stringify(req.messages).includes('PRIVATE-OLD-PAYLOAD-')))
  assert.ok(observed.every(req => !JSON.stringify(req.messages).includes('PRIVATE-OLD-OPAQUE-')))
  assert.deepEqual(c.messages(conversationId, { includeHidden: true }).filter(m => m.seq <= beforeLast), before)
  const firstPassRequests = observed.length
  secondPass = true; phase = 'second-read'
  await f.app.financeReview.request(true); await finish()
  assert.ok(observed.length > firstPassRequests)
  assert.ok(JSON.stringify(observed[firstPassRequests].messages).length < 15000)
  status = await f.app.financeReview.status(); assert.equal(status.questions, 3); assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
})

test('runtime discovers unknown literal merchants with bank metadata and saves only researched specialist categories', async t => {
  const examples = [
    { id: 'new-domain', description: 'NUBELINK.COM 5555550199 ALDEN OH', merchant: 'Nubelink', category: 'utilities', summary: 'The public website identifies a provider of internet service.' },
    { id: 'new-location', description: 'LUMABOX ALDEN OH', merchant: 'Lumabox', category: 'entertainment', activity: 'Subscription streaming of television and films', summary: 'The public website identifies a subscription streaming service.' },
    { id: 'new-reference', description: 'VELASTACK 12345 SAN FRANCISCO CA USA', merchant: 'Velastack', category: 'education', activity: 'Online language learning courses and lessons', summary: 'The public website identifies an online language learning service.' },
    { id: 'new-marketplace', description: 'AMAZON RETAIL 12345 SEATTLE WA', merchant: 'Amazon Retail', category: 'groceries', summary: 'The public website identifies a mixed retailer; it does not identify the item bought.' },
  ]
  const f = await fixture(t, examples.map(e => transaction(e.id, e.description)))
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const searches: string[] = []; let turn = 0, candidates: any[] = [], saved: any, told = ''
  const source = (merchant: string) => `https://${merchant.toLowerCase().replace(/ /g, '-')}.example/about`
  PROVIDERS.push({ id: 'finance-discovery-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      let calls: { name: string; args: any }[] = []
      if (turn === 0) calls = [{ name: 'finance_review_candidates', args: {} }]
      if (turn === 1) {
        candidates = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content).transactions
        assert.equal(candidates.length, 4)
        calls = examples.map(e => ({ name: 'finance_merchant_search', args: { transactionId: candidates.find(c => c.description === e.description).id, merchant: e.merchant, ...(e.activity ? { businessIdentity: { kind: 'public_business', activity: e.activity, basis: 'known_business' } } : {}) } }))
      }
      if (turn === 2) calls = [{ name: 'finance_categorize', args: { decisions: examples.map(e => {
        const c = candidates.find(c => c.description === e.description)
        return { transactionId: c.id, expectedFingerprint: c.fingerprint, category: e.category, evidence: { kind: 'merchant', merchant: e.merchant, sourceUrl: source(e.merchant), summary: e.summary } }
      }) } }]
      if (turn === 3) saved = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_categorize').content)
      // It ended without asking; the doubt comes back to it as a fact, and it writes the question itself.
      if (turn === 4) {
        told = [...req.messages].reverse().find((m: any) => m.role === 'user').content
        const mixed = candidates.find(c => c.description === examples[3]!.description)
        calls = [{ name: 'finance_ask', args: { transactions: [{ transactionId: mixed.id, expectedFingerprint: mixed.fingerprint }], question: '¿Qué compraste en Amazon Retail?', context: 'La tienda vende de todo.', options: [{ label: 'Te lo cuento' }, { label: 'No me acuerdo' }] } }]
      }
      turn++
      yield { type: 'done', usage: { input: 100, output: 20, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Guardé tres categorías; queda por aclarar la compra del comercio mixto.', ...(calls.length ? { toolCalls: calls.map((call, i) => ({ id: `discover-${turn}-${i}`, name: call.name, arguments: JSON.stringify(call.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-discovery-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: 'finance-discovery-fixture', model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    assert.match(String(url), /duckduckgo/)
    const query = new URL(String(url)).searchParams.get('q')!; searches.push(query)
    assert.doesNotMatch(query, /555555|12345|ALDEN|FRANCISCO|SEATTLE|19\.37|\.com|subscription|language|television|learning|bank|transaction/i)
    const example = examples.find(e => query === `${e.merchant} official business products services`)
    assert.ok(example, 'Only a minimal literal public merchant leaves the banking boundary')
    return new Response(`<a class="result__a" href="${source(example.merchant)}">${example.merchant}</a><a class="result__snippet">${example.summary}</a>`)
  })
  await f.app.financeReview.configure(true)
  const conversationId = f.app.db.setting('banking.review.conversation', '')
  const deadline = Date.now() + 5000
  while (f.app.runtime.isRunning(conversationId) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(f.app.runtime.isRunning(conversationId), false)
  assert.deepEqual(searches, examples.map(e => `${e.merchant} official business products services`))
  assert.equal(saved.applied, 3); assert.equal(saved.conflicts.length, 1); assert.equal(saved.conflicts[0].reason, 'evidence')
  const rows = (await f.banking.view()).transactions
  for (const e of examples.slice(0, 3)) assert.equal(rows.find(r => r.description === e.description)?.category, e.category)
  assert.equal(rows.find(r => r.description === examples[3]!.description)?.category, undefined)
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 3); assert.equal(status.pending, 1); assert.equal(status.questions, 1); assert.ok(status.askId)
  const mixed = candidates.find(c => c.description === examples[3]!.description)
  assert.match(told, new RegExp(mixed.id)); assert.match(told, /finance_ask/)
  const asked = getAsk(f.app.db, status.askId!)
  assert.equal(asked.question, '¿Qué compraste en Amazon Retail?', 'the question is the one the agent wrote')
  assert.deepEqual(asked.options.map(o => o.label), ['Te lo cuento', 'No me acuerdo'])
})

test('a pass that leaves a purchase a search cannot prove without asking hears it as a fact; code writes no question of its own', async t => {
  const f = await fixture(t, [transaction('mixed', 'AMAZON RETAIL 12345 SEATTLE WA')])
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  let turn = 0, candidate: any, told = ''
  PROVIDERS.push({ id: 'finance-unasked-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      let calls: { name: string; args: any }[] = []
      if (turn === 0) calls = [{ name: 'finance_review_candidates', args: {} }]
      if (turn === 1) {
        candidate = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content).transactions[0]
        calls = [{ name: 'finance_merchant_search', args: { transactionId: candidate.id, merchant: 'Amazon Retail' } }]
      }
      if (turn === 2) calls = [{ name: 'finance_categorize', args: { decisions: [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'groceries', evidence: { kind: 'merchant', merchant: 'Amazon Retail', sourceUrl: 'https://amazon-retail.example/about', summary: 'The public website identifies a mixed retailer; it does not identify the item bought.' } }] } }]
      if (turn === 4) told = [...req.messages].reverse().find((m: any) => m.role === 'user').content
      turn++
      yield { type: 'done', usage: { input: 100, output: 20, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Queda pendiente una compra de una tienda que vende de todo.', ...(calls.length ? { toolCalls: calls.map((call, i) => ({ id: `unasked-${turn}-${i}`, name: call.name, arguments: JSON.stringify(call.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-unasked-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: 'finance-unasked-fixture', model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://amazon-retail.example/about">Amazon Retail</a><a class="result__snippet">A mixed retailer.</a>'))
  await f.app.financeReview.configure(true)
  const conversationId = f.app.db.setting('banking.review.conversation', '')
  const deadline = Date.now() + 5000
  while (f.app.runtime.isRunning(conversationId) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(turn, 5, 'one more step after its final reply, to hear what it left')
  assert.match(told, new RegExp(candidate.id)); assert.match(told, new RegExp(candidate.fingerprint)); assert.match(told, /finance_ask/)
  const status = await f.app.financeReview.status()
  assert.equal(status.pending, 1); assert.equal(status.askId, null); assert.equal(status.questions, 0)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0, 'no question written by code in its place')
})

test('unknown merchant research requires an explicit business assessment and sends no uncertain names', async t => {
  const f = await fixture(t, [transaction('unknown-name', 'LUMABOX ALDEN OH'), transaction('personal-name', 'DIEGO 123 MAIN ST ALDEN OH'), transaction('personal-name-two', 'JORGE ALDEN OH')])
  await f.app.financeReview.configure(true)
  const rows = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const tool = financeTools.find(t => t.name === 'finance_merchant_search')!
  let external = 0
  t.mock.method(globalThis, 'fetch', async () => { external++; throw new Error('No search should occur for these rejected requests') })
  for (const [description, merchant] of [['LUMABOX ALDEN OH', 'Lumabox'], ['DIEGO 123 MAIN ST ALDEN OH', 'Diego'], ['JORGE ALDEN OH', 'Jorge']]) {
    const row = rows.find(r => r.description === description)!
    const rejected = JSON.parse((await tool.run({ transactionId: row.id, merchant }, f.ctx())).content)
    assert.equal(rejected.code, 'business_identity_required'); assert.equal(rejected.searched, false)
    assert.equal(rejected.repair.field, 'businessIdentity'); assert.equal(rejected.unresolved.tool, 'finance_ask')
  }
  const transactionId = rows.find(r => r.description.startsWith('LUMABOX'))!.id
  for (const businessIdentity of [
    { kind: 'public_business', activity: 'business', basis: 'known_business' },
    { kind: 'public_business', activity: 'comercio de ese movimiento', basis: 'recognizable_trade_name' },
    { kind: 'public_business', activity: 'This is probably a personal name', basis: 'known_business' },
    { kind: 'public_business', activity: 'Subscription streaming of television and films', basis: 'bank_descriptor' },
    { kind: 'person', activity: 'Subscription streaming of television and films', basis: 'known_business' },
  ]) {
    const rejected = JSON.parse((await tool.run({ transactionId, merchant: 'Lumabox', businessIdentity }, f.ctx())).content)
    assert.equal(rejected.code, 'invalid_business_identity'); assert.equal(rejected.searched, false)
  }
  assert.equal(external, 0)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('runtime repairs seven bank calls, saves backed categories and asks once about the remaining purchases', async t => {
  const examples = [
    { id: 'verdanzo', description: '48216Q VERDANZO MILLSTONE ROAD 123 Example Road', merchant: 'VERDANZO', category: 'home', activity: 'Operates garden centres selling plants, seeds and flower pots.' },
    { id: 'kumora', description: 'KUMORA.AI* FIXTURE1', merchant: 'KUMORA.AI', category: 'shopping', activity: 'Sells printed photo books that customers design online.' },
    { id: 'altomar', description: 'ALTOMAR BOWLING LANES 123 Example Road', merchant: 'ALTOMAR BOWLING LANES' },
    { id: 'miralux', description: 'MIRALUX.AI', merchant: 'MIRALUX', category: 'entertainment', activity: 'Provides subscriptions to monthly crossword and puzzle magazines.' },
    { id: 'ferrondo', description: 'FERRONDO #123456 123 Example Road', merchant: 'FERRONDO', activity: 'Operates hardware stores selling tools, paint and garden supplies.' },
    { id: 'tiquelo', description: 'TK *TIQUELO SALAMAR 123 Example Road', merchant: 'TIQUELO', activity: 'Sells tickets for concerts, plays and other live events.' },
    { id: 'artesano', description: 'WWW ARTESANO COM MARKETPLACE 123 Example Road', merchant: 'ARTESANO' },
  ]
  const f = await fixture(t, examples.map(e => transaction(e.id, e.description)), 'solo')
  f.banking.setAccess(f.main.id, 'transactions')
  f.app.memory.remember({ content: 'ALTOMAR: no consta qué se compró allí.', kind: 'fact', agentId: f.main.id })
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  let turn = 0, candidates: any[] = [], saved: any
  const queries: string[] = [], observed: any[] = []
  const source = (merchant: string) => `https://fixture.example/${merchant.toLowerCase()}`
  const ref = (e: typeof examples[number]) => { const c = candidates.find(c => c.description === e.description); return { transactionId: c.id, expectedFingerprint: c.fingerprint } }
  const unresolved = () => examples.filter(e => !e.category).map(ref)
  PROVIDERS.push({ id: 'finance-repair26-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      observed.push(req)
      assert.equal(req.agentId, f.finance.id)
      assert.ok(!req.tools.some((tool: any) => tool.name === 'finance_consult'))
      const last = (name: string) => [...req.messages].reverse().find((m: any) => m.toolName === name)
      let calls: { name: string; args: any }[] = []
      if (turn === 0) calls = [{ name: 'finance_review_candidates', args: {} }]
      if (turn === 1) { candidates = JSON.parse(last('finance_review_candidates').content).transactions; calls = examples.map(e => ({ name: 'finance_merchant_search', args: { transactionId: ref(e).transactionId, merchant: e.merchant } })) }
      if (turn === 2) {
        const results = req.messages.filter((m: any) => m.toolName === 'finance_merchant_search').map((m: any) => m.content)
        assert.equal(results.length, 7)
        for (const result of results.slice(0, 6)) { const r = JSON.parse(result); assert.equal(r.code, 'business_identity_required'); assert.equal(r.repair.field, 'businessIdentity'); assert.equal(r.searched, false); assert.ok(r.reference.expectedFingerprint); assert.equal(r.unresolved.tool, 'finance_ask') }
        assert.match(results[6], /fixture\.example\/artesano/)
        calls = examples.filter(e => e.activity).map(e => ({ name: 'finance_merchant_search', args: { transactionId: ref(e).transactionId, merchant: e.merchant, businessIdentity: { kind: 'public_business', basis: 'known_business', activity: e.activity } } }))
      }
      if (turn === 3) calls = [{ name: 'finance_categorize', args: { decisions: examples.filter(e => e.category || ['tiquelo', 'artesano'].includes(e.id)).map(e => ({ ...ref(e), category: e.category ?? 'shopping', evidence: { kind: 'merchant', merchant: e.merchant, sourceUrl: source(e.merchant), summary: e.activity ?? 'Operates an online marketplace for handmade goods from many sellers.' } })) } }]
      if (turn === 4) {
        saved = JSON.parse(last('finance_categorize').content); assert.equal(saved.applied, 3); assert.equal(saved.conflicts.length, 2)
        calls = [{ name: 'finance_ask', args: { transactions: unresolved(), question: '¿Qué compraste en estos cuatro comercios?', context: 'Las fuentes públicas no identifican los artículos comprados.', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] } }]
      }
      assert.ok(turn <= 5, 'The clarification must stop this review pass')
      turn++
      yield { type: 'done', usage: { input: 100, output: 20, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? '' : 'Guardé tres categorías; quedan cuatro compras por aclarar.', ...(calls.length ? { toolCalls: calls.map((call, i) => ({ id: `repair26-${turn}-${i}`, name: call.name, arguments: JSON.stringify(call.args) })) } : {}) } } as any
    },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-repair26-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: 'finance-repair26-fixture', model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    assert.match(String(url), /duckduckgo/)
    const query = new URL(String(url)).searchParams.get('q')!; queries.push(query)
    assert.doesNotMatch(query, /123|FIXTURE1|MILLSTONE|EXAMPLE ROAD|SALAMAR|MARKETPLACE|19\.37|PRIVATE|subscription|printed|bank/i)
    const e = examples.find(e => query === `${e.merchant} official business products services`); assert.ok(e)
    return new Response(`<a class="result__a" href="${source(e.merchant)}">${e.merchant}</a><a class="result__snippet">${e.activity ?? 'Mixed retail business with many product types.'}</a>`)
  })
  await f.app.financeReview.configure(true)
  const conversationId = f.app.db.setting('banking.review.conversation', '')
  const finish = async () => { const deadline = Date.now() + 5000; while (f.app.runtime.isRunning(conversationId) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5)); await settle(); assert.equal(f.app.runtime.isRunning(conversationId), false) }
  await finish()
  assert.equal(queries.length, 6)
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 3); assert.equal(status.pending, 4); assert.equal(status.questions, 4)
  assert.equal(status.state, 'needs_input'); assert.ok(status.askId)
  for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.equal(f.app.db.all('SELECT * FROM ask_human_answers').length, 0)
  assert.equal(f.app.collaboration.list(conversationId).length, 0)
  assert.ok(observed.every(r => r.agentId === f.finance.id))
})

test('merchant repairs distinguish stale ids, unsafe extraction and assessment failures without external effects', async t => {
  const f = await consultationFixture(t, [transaction('bowling', 'ALTOMAR BOWLING LANES 123 Example Road'), transaction('person', 'JANE DOE 123 Example Road')])
  await f.app.financeReview.configure(true)
  const rows = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const bowling = rows.find(r => r.description.startsWith('ALTOMAR'))!, person = rows.find(r => r.description.startsWith('JANE'))!
  let searches = 0; t.mock.method(globalThis, 'fetch', async () => { searches++; throw new Error('No web request is authorized') })
  const tool = financeTools.find(t => t.name === 'finance_merchant_search')!
  for (const [transactionId, merchant, code] of [[bowling.id, bowling.description, 'unsafe_or_nonliteral_merchant'], [bowling.id, 'ALTOMAR BOWLING LANES', 'business_identity_required'], [person.id, 'Jane Doe', 'business_identity_required'], ['absent', 'VERDANZO', 'transaction_unavailable']]) {
    const result = JSON.parse((await tool.run({ transactionId, merchant }, f.ctx())).content)
    assert.equal(result.code, code); assert.equal(result.searched, false); assert.equal(result.applied, 0)
    assert.doesNotMatch(JSON.stringify(result), /JANE DOE|Example Road|19\.37/)
    assert.equal(result.repair.tool, code === 'transaction_unavailable' ? 'finance_review_candidates' : 'finance_merchant_search')
  }
  assert.equal(searches, 0); assert.equal(f.app.db.all('SELECT * FROM banking_review_research').length, 0)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).askId, null, 'Technical rejections never become automatic human questions')
})

test('new purchase questions require the principal first and finish cannot bypass that boundary', async t => {
  const f = await consultationFixture(t, [transaction('mixed', 'AMAZON.COM*FIXTURE1')])
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: row.id, expectedFingerprint: row.fingerprint }]
  const ask = await financeTools.find(t => t.name === 'finance_ask')!.run({ transactions: refs, question: '¿Qué compraste?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }, f.ctx())
  const blocked = JSON.parse(ask.content)
  assert.equal(blocked.error, 'consult_principal_first'); assert.equal(blocked.questionCreated, false); assert.equal(ask.endTurn, false)
  assert.equal(blocked.recovery.tool, 'finance_consult'); assert.deepEqual(blocked.recovery.transactions, refs)
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>No results</html>'))
  await financeTools.find(t => t.name === 'finance_merchant_search')!.run({ transactionId: row.id, merchant: 'Amazon' }, f.ctx())
  await f.complete()
  const status = await f.app.financeReview.status()
  assert.equal(status.askId, null); assert.equal(status.classified, 0); assert.equal(status.state, 'error'); assert.ok(status.nextAttemptAt)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1, 'A missing consultation does not trigger an immediate reread loop')
})

test('a verified absence of a principal permits one question and keeps its reason with the exact group', async t => {
  const f = await fixture(t)
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: row.id, expectedFingerprint: row.fingerprint }]
  const ask = await f.app.financeReview.ask(f.ctx(), { transactions: refs, question: '¿Para qué fue esta compra?', options: [{ label: 'Te explico' }, { label: 'No lo sé' }] }, true)
  const audit = f.app.db.setting<any>(`banking.review.questionConsultation.${ask.askId}`, null)
  assert.deepEqual(audit.transactions, refs); assert.deepEqual(audit.consultation, { kind: 'unavailable', reason: 'no_principal' })
  assert.equal(f.app.collaboration.list().length, 0)
})

for (const unavailable of ['team_disabled', 'policy'] as const) test(`a previously pending consultation yields locally to ${unavailable}, preserves cards and rejects stale approval`, async t => {
  const f = await consultationFixture(t)
  f.banking.setAccess(f.main.id, 'transactions')
  f.app.memory.remember({ content: 'Lirioverde: la compra todavía no tiene contexto suficiente.', kind: 'fact', agentId: f.main.id })
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: row.id, expectedFingerprint: row.fingerprint }]
  const pending = await f.app.financeReview.consult(f.ctx(), { transactions: refs, question: '¿Conoces el propósito de la compra Lirioverde?' })
  assert.equal(pending.collaboration.state, 'pending_permission')
  const proposed = f.app.approvals.get(pending.collaboration.approvalId!)
  const approval = f.app.collaboration.changeDuration(pending.collaboration.id, proposed.action.collaboration!.fingerprint, { kind: 'until_revoked' }).approval
  const otherChat = f.app.conversations.create(f.finance.id)
  const other = await f.app.collaboration.request({ ...f.ctx(), conversationId: otherChat.id }, { operation: 'knowledge', question: '¿Qué contexto hay para otra compra Lirioverde?' })
  assert.equal(other.state, 'pending_permission')
  const otherApproval = f.app.approvals.get(other.approvalId!)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).waitingFor, 'collaboration_permission')
  let denied = true
  const evaluate = f.app.policy.evaluate.bind(f.app.policy)
  if (unavailable === 'team_disabled') f.app.db.setSetting('capabilities.disabled', ['agents'])
  else t.mock.method(f.app.policy, 'evaluate', (...args: Parameters<typeof evaluate>) => denied && args[1].tool === 'agent_collaborate' ? { effect: 'deny', reason: 'Late synthetic policy denial' } as ReturnType<typeof evaluate> : evaluate(...args))
  assert.equal((await f.app.financeReview.status()).waitingFor, null)
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2, 'The current group can resume to ask instead of waiting forever')
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.deepEqual(page.transactions[0]!.consultation?.[0], { requestId: pending.collaboration.id, state: 'pending_permission', waiting: false, unavailableReason: unavailable })
  const question = { transactions: refs, question: '¿Para qué fue la compra Lirioverde?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }
  // Temporary unavailability never retires the proposal or grants a permanent bypass.
  if (unavailable === 'team_disabled') f.app.db.setSetting('capabilities.disabled', [])
  else denied = false
  await assert.rejects(f.app.financeReview.ask(f.ctx(), question, true), /principal|main agent/)
  if (unavailable === 'team_disabled') f.app.db.setSetting('capabilities.disabled', ['agents'])
  else denied = true
  assert.throws(() => f.app.collaboration.validateDecision(approval.id, approval.action.collaboration!.fingerprint, 'approve'))
  assert.deepEqual(f.app.approvals.get(approval.id), approval)
  const made = await f.app.financeReview.ask(f.ctx(), question, true)
  assert.equal((await f.app.financeReview.ask(f.ctx(), question, true)).askId, made.askId)
  const audit = f.app.db.setting<any>(`banking.review.questionConsultation.${made.askId}`, null)
  assert.deepEqual(audit.transactions, refs); assert.deepEqual(audit.consultation, { kind: 'unavailable', reason: unavailable })
  await f.complete(); for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.deepEqual(f.app.approvals.get(approval.id), approval)
  assert.deepEqual(f.app.approvals.get(otherApproval.id), otherApproval)
  let providerCalls = 0
  t.mock.method(f.app.providers, 'get', () => { providerCalls++; throw new Error('A stale approval must not reach any provider') })
  // Simulate revocation in the small gap after API validation but before its
  // authenticated decision callback. Execution must recheck the current limit.
  f.app.approvals.decide(approval.id, 'approve', { by: 'desktop', strong: false })
  await settle()
  assert.equal(f.app.collaboration.status(pending.collaboration.id).state, 'cancelled')
  assert.equal(providerCalls, 0); assert.equal(f.app.collaboration.grants().length, 0)
  assert.deepEqual(f.app.approvals.get(otherApproval.id), otherApproval)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('consultations bind only seen current references, remain idempotent after restart and respect disabled tools and policy', async t => {
  const f = await consultationFixture(t, [transaction('a', 'PRIVATE_UNKNOWN_A'), transaction('b', 'Nebula Apothecary LLC')])
  await f.app.financeReview.configure(true)
  const question = '¿Recuerdas el propósito de la compra pendiente?'
  await assert.rejects(f.app.financeReview.consult(f.ctx(), { transactions: [{ transactionId: 'unseen', expectedFingerprint: 'a'.repeat(64) }], question }))
  assert.equal(f.app.collaboration.list().length, 0)
  const page = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const refs = [page.find(r => r.description === 'PRIVATE_UNKNOWN_A')!, page.find(r => r.description === 'Nebula Apothecary LLC')!].map(r => ({ transactionId: r.id, expectedFingerprint: r.fingerprint }))
  f.app.db.setSetting('capabilities.disabled', ['agents'])
  await assert.rejects(f.app.financeReview.consult(f.ctx(), { transactions: refs, question }))
  f.app.db.setSetting('capabilities.disabled', [])
  const policy = t.mock.method(f.app.policy, 'evaluate', () => ({ effect: 'deny', reason: 'fixture-denial' }))
  await assert.rejects(f.app.financeReview.consult(f.ctx(), { transactions: refs, question }))
  policy.mock.restore()
  const pending = await f.app.financeReview.consult({ ...f.ctx(), cap: ['finance', 'web', 'notify'] }, { transactions: [refs[0]], question })
  assert.equal(pending.collaboration.state, 'pending_permission'); assert.equal(pending.independentPending, 1)
  assert.equal(f.banking.access(f.main.id), 'balances'); assert.equal(f.app.collaboration.grants().length, 0)
  const same = await f.app.financeReview.consult(f.ctx(), { transactions: [refs[0]], question })
  assert.equal(same.collaboration.id, pending.collaboration.id)
  const rephrased = await f.app.financeReview.consult(f.ctx(), { transactions: [refs[0]], question: 'Otra forma de preguntar por ese mismo gasto.' })
  assert.equal(rephrased.collaboration.id, pending.collaboration.id)
  await assert.rejects(f.app.financeReview.consult(f.ctx(), { transactions: refs, question }), /grupo|group/)
  assert.equal(f.app.collaboration.list().length, 1)
  const humanQuestion = { transactions: [refs[0]!], question: '¿Qué compraste?', options: [{ label: 'Te explico' }, { label: 'No lo sé' }] }
  await assert.rejects(f.app.financeReview.ask(f.ctx(), humanQuestion, true), /principal|main agent/)
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://nebula.example/about">Nebula Apothecary LLC</a><a class="result__snippet">A specialist pharmacy selling prescribed medicines.</a>'))
  await financeTools.find(t => t.name === 'finance_merchant_search')!.run({ transactionId: refs[1]!.transactionId, merchant: 'Nebula Apothecary LLC' }, f.ctx())
  assert.equal((await f.app.financeReview.categorize(f.ctx(), [{ ...refs[1]!, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'A specialist pharmacy selling prescribed medicines.' } }])).applied, 1)
  await f.complete()
  assert.equal((await f.app.financeReview.status()).state, 'needs_input')
  f.app.financeReview.stop(); Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true })
  for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1); assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.app.db.all('SELECT id FROM asks').length, 0)
  await f.app.financeReview.candidates(f.ctx(), {})
  const restarted = await f.app.financeReview.consult(f.ctx(), { transactions: [refs[0]], question })
  assert.equal(restarted.collaboration.id, pending.collaboration.id); assert.equal((await f.app.financeReview.status()).askId, null)
  assert.equal((await f.app.financeReview.status()).classified, 1)
})

for (const outcome of ['denied', 'cancelled'] as const) test(`a ${outcome} consultation resumes its group once and a real clarification stops retries`, async t => {
  const f = await consultationFixture(t)
  await f.app.financeReview.configure(true)
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: c.id, expectedFingerprint: c.fingerprint }]
  const result = await f.app.financeReview.consult(f.ctx(), { transactions: refs, question: '¿Conoces el propósito de esta compra?' })
  assert.equal(result.collaboration.state, 'pending_permission'); await f.complete()
  assert.equal((await f.app.financeReview.status()).nextAttemptAt, null)
  for (let i = 0; i < 2; i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1)
  assert.ok(result.collaboration.approvalId)
  if (outcome === 'denied') f.app.approvals.decide(result.collaboration.approvalId, 'deny', { by: 'desktop', strong: false })
  else f.app.collaboration.cancel(result.collaboration.id)
  await settle(); await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(page.transactions[0]!.consultation![0]!.state, outcome); assert.equal(page.transactions[0]!.consultation![0]!.waiting, false)
  const replay = await f.app.financeReview.consult(f.ctx(), { transactions: refs, question: 'Nueva redacción para la misma compra.' })
  assert.equal(replay.collaboration.id, result.collaboration.id); assert.equal(replay.collaboration.state, outcome)
  const question = { transactions: refs, question: '¿Para qué fue esta compra?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }
  const ask = await f.app.financeReview.ask(f.ctx(), question, true)
  assert.equal((await f.app.financeReview.ask(f.ctx(), question, true)).askId, ask.askId)
  await f.complete(); for (let i = 0; i < 3; i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 2); assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('waiting for one consultation does not hold new or changed transactions after refresh', async t => {
  const original = transaction('a', 'PRIVATE_UNKNOWN_A'), f = await consultationFixture(t, [original])
  await f.app.financeReview.configure(true)
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: c.id, expectedFingerprint: c.fingerprint }]
  const consulted = await f.app.financeReview.consult(f.ctx(), { transactions: refs, question: '¿Para qué fue la compra pendiente?' })
  await f.complete()
  const added = transaction('b', 'Nebula Apothecary LLC')
  await f.refresh([original, added]); assert.equal(f.queued.length, 2)
  let page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.equal(page.transactions.find(r => r.id === c.id)?.consultation?.[0]?.waiting, true)
  assert.equal(page.transactions.find(r => r.description === added.description)?.consultation, undefined)
  await f.complete()
  await f.refresh([{ ...original, description: 'CHANGED_PURCHASE_CONTEXT' }, added]); assert.equal(f.queued.length, 3)
  page = await f.app.financeReview.candidates(f.ctx(), {})
  assert.ok(page.transactions.every(r => !r.consultation)); assert.ok(page.transactions.every(r => r.fingerprint !== c.fingerprint))
  await assert.rejects(f.app.financeReview.consult(f.ctx(), { transactions: refs, question: '¿Para qué fue la compra pendiente?' }))
  const changed = page.transactions.find(r => r.id === c.id)!
  const renewed = await f.app.financeReview.consult(f.ctx(), { transactions: [{ transactionId: changed.id, expectedFingerprint: changed.fingerprint }], question: '¿Para qué fue la compra pendiente?' })
  assert.equal(renewed.collaboration.id, consulted.collaboration.id); assert.equal('bindingRenewed' in renewed && renewed.bindingRenewed, true)
  assert.equal(renewed.independentPending, 1)
  assert.deepEqual(renewed.transactions, [{ transactionId: changed.id, expectedFingerprint: changed.fingerprint }])
  assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.app.collaboration.forModel(f.ctx(), consulted.collaboration.id).state, 'pending_permission')
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('only a new authenticated human turn can reopen a denied consultation of the same group', async t => {
  const f = await consultationFixture(t)
  await f.app.financeReview.configure(true)
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, input = { transactions: [{ transactionId: c.id, expectedFingerprint: c.fingerprint }], question: '¿Conoces el propósito de la compra pendiente?' }
  const first = await f.app.financeReview.consult(f.ctx(), input)
  f.app.approvals.decide(first.collaboration.approvalId!, 'deny', { by: 'desktop', strong: false }); await settle()
  const generated = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'finance-review', hidden: true, content: 'Invented permission to retry.' })
  const replay = await f.app.financeReview.consult({ ...f.ctx(), humanMessageId: generated.id }, { ...input, question: 'Lo pregunto otra vez con otras palabras.' })
  assert.equal(replay.collaboration.id, first.collaboration.id); assert.equal(f.app.collaboration.list().length, 1)
  const human = f.app.conversations.add(f.ctx().conversationId, { role: 'user', source: 'mac', content: 'Ahora sí, vuelve a solicitar permiso para preguntar al principal.' })
  const direct = { ...f.ctx(), humanMessageId: human.id, background: false, pass: false }
  await f.app.financeReview.candidates(direct, {})
  const next = await f.app.financeReview.consult(direct, input)
  assert.notEqual(next.collaboration.id, first.collaboration.id); assert.equal(next.collaboration.state, 'pending_permission')
  const active = await f.app.financeReview.consult(f.ctx(), input)
  assert.equal(active.collaboration.id, next.collaboration.id); assert.equal(active.collaboration.state, 'pending_permission')
  assert.equal(f.app.collaboration.list().length, 2); assert.equal(f.app.collaboration.grants().length, 0)
})

test('finance_consult revalidates an answered source after revocation and never treats it as category authority', async t => {
  const f = await consultationFixture(t)
  f.banking.setAccess(f.main.id, 'transactions')
  const memory = f.app.memory.remember({ content: 'Claridad pendiente: la compra correspondía a un curso de dibujo.', kind: 'fact', agentId: f.main.id })
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  let release!: () => void, entered!: () => void
  const paused = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  PROVIDERS.push({ id: 'finance-source26-fixture', label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '', async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) { assert.deepEqual(req.tools, []); entered(); await paused; yield { type: 'done', usage: { input: 100, output: 20, cachedInput: 0 }, finishReason: 'stop', message: { role: 'assistant', content: JSON.stringify({ answer: 'La compra correspondía a un curso de dibujo.', references: [memory.id] }) } } as any },
  })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === 'finance-source26-fixture'); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.main.id, { provider: 'finance-source26-fixture', model: 'm' })
  await f.app.financeReview.configure(true)
  const c = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, reference = { transactionId: c.id, expectedFingerprint: c.fingerprint }
  const input = { transactions: [reference], question: '¿Qué sabes de Claridad pendiente?' }
  const pending = await f.app.financeReview.consult(f.ctx(), input)
  await f.complete(); assert.equal((await f.app.financeReview.status()).waitingFor, 'collaboration_permission')
  await f.app.financeReview.candidates(f.ctx(), {})
  const approval = f.app.approvals.get(pending.collaboration.approvalId!)
  const changed = f.app.collaboration.changeDuration(pending.collaboration.id, approval.action.collaboration!.fingerprint, { kind: 'until_revoked' })
  f.app.approvals.decide(changed.approval.id, 'approve', { by: 'desktop', strong: false })
  await started; assert.equal((await f.app.financeReview.status()).waitingFor, 'principal')
  release()
  const deadline = Date.now() + 3000
  while (f.app.collaboration.status(pending.collaboration.id).state !== 'answered' && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
  await settle()
  // Delivery starts a new bounded review pass; reread its current references.
  await f.app.financeReview.candidates(f.ctx(), {})
  const answer = await f.app.financeReview.consult(f.ctx(), input)
  assert.equal(answer.collaboration.state, 'answered'); assert.match(answer.collaboration.result!, /curso de dibujo/)
  assert.equal((await f.app.financeReview.status()).waitingFor, null)
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ ...reference, category: 'education' }], answer.collaboration.id))
  assert.equal(f.app.db.all('SELECT * FROM ask_human_answers').length, 0)
  f.app.collaboration.revoke(f.app.collaboration.grants()[0]!.id)
  const unavailable = await f.app.financeReview.consult(f.ctx(), input)
  assert.equal(unavailable.collaboration.state, 'unknown'); assert.equal(unavailable.collaboration.result, null)
  assert.doesNotMatch(JSON.stringify(unavailable), /curso de dibujo/)
  const question = await f.app.financeReview.ask(f.ctx(), { transactions: [reference], question: '¿Cuál era el propósito de esa compra?', options: [{ label: 'Te explico' }, { label: 'No lo recuerdo' }] }, true)
  await f.complete(); await f.app.financeReview.request(false)
  assert.equal((await f.app.financeReview.status()).askId, question.askId); assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.equal(f.app.collaboration.list().length, 1); assert.equal(f.queued.length, 2)
})

test('budget exhaustion without an investigated ambiguity stays pending instead of asking about unseen pages', async t => {
  const f = await fixture(t, Array.from({ length: 85 }, (_, i) => transaction(`budget-${i}`, 'AMAZON')))
  await f.app.financeReview.configure(true)
  await f.app.financeReview.candidates(f.ctx(), {})
  await f.complete()
  const status = await f.app.financeReview.status()
  assert.equal(status.askId, null); assert.equal(status.questions, 0); assert.equal(status.pending, 85)
  assert.equal(status.state, 'error'); assert.ok(status.nextAttemptAt)
})

test('marketplaces can be researched but still require clarification, and notification rules bind the fallback', async t => {
  const f = await fixture(t, [transaction('marketplace', 'AMAZON.COM*AB12CD34 410 TERRY AVE 8665550123 98109 WA USA')])
  await f.app.financeReview.configure(true)
  const candidate = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const research = await f.app.financeReview.merchant(f.ctx(), candidate.id, 'Amazon')
  assert.equal(research.query, 'Amazon official business products services')
  f.app.financeReview.recordResearch(f.ctx(), candidate.fingerprint, 'Amazon', 'https://amazon.example/about')
  const result = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'groceries', evidence: { kind: 'merchant', merchant: 'Amazon', sourceUrl: 'https://amazon.example/about', summary: 'Amazon sells many kinds of products; the actual item is unknown.' } }])
  assert.equal(result.applied, 0); assert.equal(result.conflicts[0]!.reason, 'evidence')
  f.app.policy.addRule({ agentId: f.finance.id, category: 'notify', tool: 'finance_ask', conditions: {}, effect: 'deny', note: 'Synthetic notification restriction' })
  await f.complete()
  assert.equal((await f.app.financeReview.status()).askId, null)
  assert.equal((await f.app.financeReview.status()).pending, 1)
})

test('runtime exploration survives partial questions, budget, restart, revoked grants and lost cursor', async t => {
  const f = await fixture(t, Array.from({length:205},(_,i)=>transaction(`backlog-${i}`,'AMAZON')))
  await f.app.financeReview.configure(true)
  const first = await f.app.financeReview.candidates(f.ctx(), {})
  await f.app.financeReview.ask(f.ctx(), { transactions:first.transactions.slice(0,19).map(r=>({transactionId:r.id,expectedFingerprint:r.fingerprint})),question:'¿Qué compraste?',options:[{label:'Te explico'},{label:'Después'}]})
  await f.complete()
  for(const name of ['enqueue','isRunning','resume','stop'] as const)(f.app.runtime[name] as any).mock.restore()
  const {PROVIDERS}=await import('../src/providers/catalog.ts')
  const visited=new Set<string>(),starts:string[]=[],byPass:number[]=[];let turn=0
  PROVIDERS.push({id:'continuity-probe',label:'Fixture',auth:'none',defaultBaseUrl:'https://not-called.invalid',description:'',cacheStrategy:'',async models(){return[{id:'m',tools:true}]},async *chat(req:any){
    const last=[...req.messages].reverse().find((m:any)=>m.role==='tool')
    let calls:any[]=[]
    if(!last)calls=[{name:'finance_review_candidates',args:{}}]
    else if(last.toolName==='finance_review_candidates'){
      const page=JSON.parse(last.content);for(const row of page.transactions)visited.add(row.id)
      if(!req.messages.some((m:any)=>m.toolName==='finance_merchant_search'))starts.push(page.transactions[0]?.id)
      const free=page.transactions.find((r:any)=>!r.awaitingClarification)
      calls=free?[{name:'finance_merchant_search',args:{transactionId:free.id,merchant:'Amazon'}}]:page.hasMore?[{name:'finance_review_candidates',args:{cursor:page.nextCursor}}]:[]
    }else if(last.toolName==='finance_merchant_search'){
      const page=JSON.parse([...req.messages].reverse().find((m:any)=>m.toolName==='finance_review_candidates').content)
      if(page.hasMore)calls=[{name:'finance_review_candidates',args:{cursor:page.nextCursor}}]
    }
    turn++;yield{type:'done',usage:{input:250001,output:10,cachedInput:0},finishReason:calls.length?'tool_calls':'stop',message:{role:'assistant',content:calls.length?'':'Sigo revisando.',...(calls.length?{toolCalls:calls.map((c,i)=>({id:`c-${turn}-${i}`,name:c.name,arguments:JSON.stringify(c.args)}))}:{})}} as any
  }})
  t.after(()=>{const i=PROVIDERS.findIndex(p=>p.id==='continuity-probe');if(i>=0)PROVIDERS.splice(i,1)})
  f.app.agents.update(f.finance.id,{provider:'continuity-probe',model:'m'});f.app.db.setSetting('memory.reflectDelayMs',3600000);f.app.db.setSetting('skills.reviewDelayMs',3600000)
  t.mock.method(globalThis,'fetch',async()=>new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed retailer.</a>'))
  for(let pass=0;pass<18;pass++){
    if(pass===3){f.app.financeReview.stop();Object.defineProperty(f.app,'financeReview',{value:new FinanceReview(f.app),configurable:true})}
    if(pass===4){
      const before=turn;f.banking.setAccess(f.finance.id,'none');await f.app.financeReview.request(false)
      assert.equal(turn,before);assert.equal((await f.app.financeReview.status()).state,'blocked');f.banking.setAccess(f.finance.id,'transactions')
    }
    if(pass===6)f.app.db.setSetting('banking.review.traversal',null)
    f.app.db.run('UPDATE banking_reviews SET retry_at=NULL')
    await f.app.financeReview.request(false);const cid=f.ctx().conversationId,until=Date.now()+5000
    while(f.app.runtime.isRunning(cid)&&Date.now()<until)await new Promise(r=>setTimeout(r,5));await settle();byPass.push(visited.size)
  }
  const status=await f.app.financeReview.status()
  console.log(JSON.stringify({byPass,uniqueFirstPages:new Set(starts).size,visited:visited.size,total:205,questions:status.questions,asks:f.app.db.all('SELECT id FROM asks').length}))
  assert.equal(status.questions,19);assert.equal(visited.size,205);assert.ok(byPass[2]>byPass[0]);assert.ok(new Set(starts).size>=10)
  assert.equal(status.classified,0);assert.equal(status.reviewedAt,null);assert.equal(f.app.db.all('SELECT id FROM asks').length,1)
  const metadata=JSON.stringify(f.app.db.setting('banking.review.traversal',null));assert.doesNotMatch(metadata,/AMAZON|19\.37|PRIVATE_ACCOUNT|backlog-/)
  assert.ok(byPass.slice(12).some((n,i,a)=>i>0&&n===a[i-1]),'a completed traversal revisits pages rather than declaring them classified')
  const oldSnapshot=f.app.db.setting<any>('banking.review.traversal',null).snapshot
  await f.refresh([...Array.from({length:205},(_,i)=>transaction(`backlog-${i}`,'AMAZON')),transaction('new-after-refresh','AMAZON')])
  assert.equal((await f.app.financeReview.status()).total,206)
  for(let pass=0;pass<13&&visited.size<206;pass++){
    const cid=f.ctx().conversationId,until=Date.now()+5000
    while(f.app.runtime.isRunning(cid)&&Date.now()<until)await new Promise(r=>setTimeout(r,5));await settle()
    if(visited.size<206){f.app.db.run('UPDATE banking_reviews SET retry_at=NULL');await f.app.financeReview.request(false)}
  }
  console.log(JSON.stringify({afterRefreshVisited:visited.size,questions:(await f.app.financeReview.status()).questions,snapshotChanged:f.app.db.setting<any>('banking.review.traversal',null).snapshot!==oldSnapshot}))
  assert.equal(visited.size,206,'new snapshot also reaches a movement added after the saved cursor')
  assert.notEqual(f.app.db.setting<any>('banking.review.traversal',null).snapshot,oldSnapshot)
  assert.equal((await f.app.financeReview.status()).questions,19);assert.equal(f.app.db.all('SELECT id FROM asks').length,1)
})

test('new evidence can resolve an open clarification without a human answer and preserves concurrent manual categories', async t => {
  const f = await fixture(t, [transaction('evidence-one','POS Nebula Apothecary LLC 123 NY'),transaction('evidence-two','POS Nebula Apothecary LLC 124 NY'),transaction('evidence-three','POS Nebula Apothecary LLC 125 NY')])
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const asked = await f.app.financeReview.ask(f.ctx(), { transactions: page.transactions.map(r => ({ transactionId:r.id,expectedFingerprint:r.fingerprint })), question:'¿De qué eran estas compras?',options:[{label:'Te explico'},{label:'Después'}] })
  const { createAsk } = await import('../src/services/attention.ts')
  const otherConversation=f.app.conversations.create(f.main.id).id
  const unrelated = createAsk(f.app, { agentId:f.main.id,conversationId:otherConversation,originConversationId:otherConversation,tainted:false,foreground:false,question:'¿Qué horario prefieres?',options:[{label:'Mañana',then:'Anota mañana.'},{label:'Tarde',then:'Anota tarde.'}],asunto:'unrelated-synthetic',nivel:'resumen',origin:'background' }).ask
  const original = getAsk(f.app.db,unrelated.id), queuedBefore = f.queued.length
  const decision = (index:number) => { const row=page.transactions[index]!;return { transactionId:row.id,expectedFingerprint:row.fingerprint,category:'health' as const,evidence:{kind:'merchant' as const,merchant:'Nebula Apothecary LLC',sourceUrl:'https://nebula.example/about',summary:'The public site identifies a specialist pharmacy.'} } }
  for(const row of page.transactions) f.app.financeReview.recordResearch(f.ctx(),row.fingerprint,'Nebula Apothecary LLC','https://nebula.example/about')
  assert.equal((await f.app.financeReview.categorize(f.ctx(),[decision(0)])).applied,1)
  let ask=getAsk(f.app.db,asked.askId)
  assert.equal(ask.status,'open');assert.equal(ask.answer,null);assert.match(ask.why,/Quedan 2/)
  await f.banking.categorize(page.transactions[1]!.id,'education')
  const raced=await f.app.financeReview.categorize(f.ctx(),[decision(1)])
  assert.equal(raced.applied,0);assert.equal((await f.banking.view()).transactions.find(r=>r.id===page.transactions[1]!.id)!.category,'education')
  assert.match(getAsk(f.app.db,asked.askId).why,/Quedan 1/)
  f.banking.setAccess(f.finance.id,'none')
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[decision(2)]),/autorizada/)
  assert.equal(getAsk(f.app.db,asked.askId).status,'open')
  f.banking.setAccess(f.finance.id,'transactions')
  assert.equal((await f.app.financeReview.categorize(f.ctx(),[decision(2)])).applied,1)
  ask=getAsk(f.app.db,asked.askId)
  assert.equal(ask.status,'withdrawn');assert.equal(ask.answer,null);assert.equal((await f.app.financeReview.status()).questions,0)
  assert.equal(f.queued.length,queuedBefore,'superseding an ask does not execute a fabricated answer continuation')
  assert.deepEqual(getAsk(f.app.db,unrelated.id),original)
})

test('exploration wraps but bounded cycles cannot run forever without persisted category progress', async t => {
  const f=await fixture(t,[transaction('unresolved','AMAZON')]);await f.app.financeReview.configure(true)
  for(let n=0;n<8;n++){
    if(f.active.size){
      f.app.conversations.add(f.ctx().conversationId,{role:'assistant',source:'agent',content:'',toolCalls:[{id:`cycle-${n}-a`,name:'finance_review_candidates',arguments:'{}'}]})
      await f.app.financeReview.candidates(f.ctx(),{})
      f.app.conversations.add(f.ctx().conversationId,{role:'assistant',source:'agent',content:'',toolCalls:[{id:`cycle-${n}-b`,name:'finance_review_candidates',arguments:'{}'}]})
      await f.app.financeReview.candidates(f.ctx(),{});await f.complete()
    }
    f.app.db.run('UPDATE banking_reviews SET retry_at=NULL');await f.app.financeReview.request(false)
  }
  assert.ok(f.queued.length<=5);assert.equal((await f.app.financeReview.status()).classified,0)
  assert.match((await f.app.financeReview.status()).reason!,/atención/)
})

test('real runtime resumes beyond page two with empty, whitespace and stale valid JSON cursors across restart', async t => {
  const f = await fixture(t, Array.from({ length: 85 }, (_, i) => transaction(`resume-${i}`, 'AMAZON')))
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const providerId = 'finance-cursor-runtime-fixture', seen = new Set<string>(), byPass: number[] = [], firstPages: string[][] = []
  let step = 0, pass = 0, firstCursor: string | undefined
  PROVIDERS.push({ id: providerId, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] }, async *chat(req: any) {
      const pageMessage = [...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates')
      if (step > 0 && pageMessage) {
        const page = JSON.parse(pageMessage.content)
        for (const row of page.transactions) seen.add(row.id)
        if (step === 1) { firstPages.push(page.transactions.map((row: any) => row.id)); firstCursor ??= page.nextCursor }
      }
      const args = step === 0 ? { cursor: pass % 2 ? ' \t\n ' : '', limit: 20 } : step === 1 ? { cursor: firstCursor, limit: 20 } : null
      step++
      yield { type: 'done', usage: { input: 100, output: 10, cachedInput: 0 }, finishReason: args ? 'tool_calls' : 'stop', message: { role: 'assistant', content: args ? '' : 'Quedan pendientes.', ...(args ? { toolCalls: [{ id: `cursor-${pass}-${step}`, name: 'finance_review_candidates', arguments: JSON.stringify(args) }] } : {}) } } as any
    } })
  t.after(() => { const at = PROVIDERS.findIndex(p => p.id === providerId); if (at >= 0) PROVIDERS.splice(at, 1) })
  f.app.agents.update(f.finance.id, { provider: providerId, model: 'm' })
  f.app.db.setSetting('memory.reflectDelayMs', 3600000); f.app.db.setSetting('skills.reviewDelayMs', 3600000)
  const finish = async () => {
    const until = Date.now() + 5000
    while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
    assert.equal(f.app.runtime.isRunning(f.ctx().conversationId), false); await settle()
  }
  for (pass = 0; pass < 5; pass++) {
    step = 0
    if (pass === 0) await f.app.financeReview.configure(true)
    else {
      if (pass === 2) { f.app.financeReview.stop(); Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true }) }
      f.app.db.run('UPDATE banking_reviews SET retry_at = NULL')
      await f.app.financeReview.request(false)
    }
    await finish(); byPass.push(seen.size)
  }
  assert.deepEqual(byPass, [40, 60, 80, 85, 85])
  assert.equal(new Set(firstPages.slice(0, 4).map(ids => ids.join(','))).size, 4)
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 0); assert.equal(status.pending, 85); assert.equal(status.reviewedAt, null)
})

test('an old pending checkpoint cannot count a backwards page as new progress', async t => {
  const f = await fixture(t, Array.from({ length: 65 }, (_, i) => transaction(`legacy-${i}`, 'AMAZON')))
  await f.app.financeReview.configure(true)
  const call = async (cursor?: string) => {
    f.app.conversations.add(f.ctx().conversationId, { role: 'assistant', source: 'agent', content: '', toolCalls: [{ id: `legacy-${Date.now()}`, name: 'finance_review_candidates', arguments: JSON.stringify({ cursor }) }] })
    return f.app.financeReview.candidates(f.ctx(), { cursor })
  }
  const first = await call(), second = await call(first.nextCursor!)
  const progress = f.app.db.setting<any>('banking.review.traversal', null)
  assert.equal(progress.delivered, 20)
  f.app.db.setSetting('banking.review.traversal', { ...progress, pending: { ...progress.pending, next: progress.cursor } })
  const replay = await call(first.nextCursor!)
  assert.equal(f.app.db.setting<any>('banking.review.traversal', null).delivered, 20)
  assert.deepEqual(replay.transactions.map(r => r.id), second.transactions.map(r => r.id))
})

for(const count of [25,1])test(`one assistant batch cannot acknowledge a new page through an older search (${count} rows)`,async t=>{
  const f=await fixture(t,Array.from({length:count},(_,i)=>transaction(`batch-${i}`,'AMAZON')))
  for(const name of ['enqueue','isRunning','resume','stop'] as const)(f.app.runtime[name] as any).mock.restore()
  const {PROVIDERS}=await import('../src/providers/catalog.ts')
  const providerId=`finance-batch-${count}`;let step=0,revisit=false,first:any,second:any,restored:any,before:any
  PROVIDERS.push({id:providerId,label:'Fixture',auth:'none',defaultBaseUrl:'https://not-called.invalid',description:'',cacheStrategy:'',async models(){return[{id:'m',tools:true}]},async *chat(req:any){
    let calls:any[]=[]
    if(step===0)calls=[{name:'finance_review_candidates',args:{}}]
    if(step===1){
      const page=JSON.parse([...req.messages].reverse().find((m:any)=>m.toolName==='finance_review_candidates').content)
      if(revisit)restored=page
      else{first=page;calls=[{name:'finance_review_candidates',args:page.hasMore?{cursor:page.nextCursor}:{}},{name:'finance_merchant_search',args:{transactionId:page.transactions[0].id,merchant:'Amazon'}}]}
    }
    if(step===2&&!revisit){
      second=JSON.parse([...req.messages].reverse().find((m:any)=>m.toolName==='finance_review_candidates').content)
      before=f.app.db.setting<any>('banking.review.traversal',null)
      assert.equal(before.delivered,first.transactions.length,'same batch search cannot acknowledge the new page, even when wrap repeats its fingerprint')
      assert.ok(before.pending)
    }
    step++;yield{type:'done',usage:{input:100,output:10,cachedInput:0},finishReason:calls.length?'tool_calls':'stop',message:{role:'assistant',content:calls.length?'':'Pendiente de continuar.',...(calls.length?{toolCalls:calls.map((call,i)=>({id:`batch-${revisit}-${step}-${i}`,name:call.name,arguments:JSON.stringify(call.args)}))}:{})}}as any
  }})
  t.after(()=>{const i=PROVIDERS.findIndex(p=>p.id===providerId);if(i>=0)PROVIDERS.splice(i,1)})
  f.app.agents.update(f.finance.id,{provider:providerId,model:'m'});f.app.db.setSetting('memory.reflectDelayMs',3600000);f.app.db.setSetting('skills.reviewDelayMs',3600000)
  t.mock.method(globalThis,'fetch',async()=>new Response('<a class="result__a" href="https://amazon.example/about">Amazon</a><a class="result__snippet">Mixed retailer.</a>'))
  const finish=async()=>{const cid=f.ctx().conversationId,until=Date.now()+5000;while(f.app.runtime.isRunning(cid)&&Date.now()<until)await new Promise(r=>setTimeout(r,5));await settle()}
  await f.app.financeReview.configure(true);await finish()
  assert.ok(before);assert.equal(before.delivered,Math.min(20,count))
  revisit=true;step=0;await f.app.financeReview.request(true);await finish()
  assert.deepEqual(restored.transactions.map((r:any)=>r.id),second.transactions.map((r:any)=>r.id),'the unacknowledged new page is replayed')
  assert.equal((await f.app.financeReview.status()).classified,0)
})

for (const route of ['merchant', 'local'] as const) test(`a real human answer wins at the encrypted ${route} commit boundary`, async t => {
  const f = await fixture(t, [transaction('answer-race', route === 'local' ? 'STARBUCKS' : 'Nebula Apothecary LLC')])
  // Represents a clarification created before an obvious local rule was available.
  const oldRules = route === 'local' ? t.mock.method(f.banking, 'applyCategories', async () => ({ applied: 0, unchanged: 0, conflicts: [] })) : null
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  const made = await f.app.financeReview.ask(f.ctx(), { transactions: [{ transactionId: row.id, expectedFingerprint: row.fingerprint }], question: '¿Era educación?', options: [{ label: 'Sí, educación', category: 'education' }, { label: 'Te explico' }] })
  if (route === 'merchant') f.app.financeReview.recordResearch(f.ctx(), row.fingerprint, 'Nebula Apothecary LLC', 'https://nebula.example/about')
  if (route === 'local') { await f.complete(); oldRules!.mock.restore() }
  const realGet = f.app.secrets.get.bind(f.app.secrets), realApply = f.banking.applyCategories.bind(f.banking)
  let entered!: () => void, release!: () => void
  const ready = new Promise<void>(r => { entered = r }), held = new Promise<void>(r => { release = r })
  const guarded = t.mock.method(f.banking, 'applyCategories', async (...args: Parameters<typeof realApply>) => {
    let reads = 0
    const secret = t.mock.method(f.app.secrets, 'get', async (...input: Parameters<typeof realGet>) => {
      const value = await realGet(...input)
      if (++reads === 2) { entered(); await held }
      return value
    })
    try { return await realApply(...args) } finally { secret.mock.restore() }
  })
  const pending = (route === 'merchant'
    ? f.app.financeReview.categorize(f.ctx(), [{ transactionId: row.id, expectedFingerprint: row.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'The public website identifies a specialist pharmacy.' } }])
    : f.app.financeReview.request(true)).then(value => ({ value }), error => ({ error }))
  await ready
  answerAsk(f.app, made.askId, { option: 'o1' })
  release()
  const outcome = await pending
  guarded.mock.restore()
  assert.ok('error' in outcome, 'the automatic commit must abort when a human answer arrives')
  let status = await f.app.financeReview.status()
  assert.equal(status.askId, made.askId); assert.equal(status.questions, 1)
  assert.equal(getAsk(f.app.db, made.askId).status, 'answered')
  assert.equal((await f.banking.view()).transactions[0]!.category, undefined)
  if (route === 'merchant') await f.complete()
  await f.app.financeReview.request(false)
  const saved = (await f.banking.view()).transactions[0]!
  assert.equal(saved.category, 'education'); assert.equal(saved.categorySource, 'user')
  status = await f.app.financeReview.status()
  assert.equal(status.questions, 0); assert.equal(status.askId, null)
  assert.equal(getAsk(f.app.db, made.askId).status, 'answered')
})


// Continuation after an independent page: actual Runtime, synthetic model/network, temporary database only.
async function continuationFixture(t: any, linkedCount = 1, linkedStart = 30, count = 150) {
  const f = await fixture(t, Array.from({ length: count }, (_, i) => transaction(`continuation-${i}`, 'POS Nebula Apothecary LLC 123 NY')))
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), { limit: 40 })
  const linked = page.transactions.slice(linkedStart, linkedStart + linkedCount)
  assert.equal(linked.length, linkedCount)
  const made = await f.app.financeReview.ask(f.ctx(), { transactions: linked.map(r => ({ transactionId: r.id, expectedFingerprint: r.fingerprint })), question: '¿Qué propósito tenían sólo estos movimientos?', options: [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }] }, true)
  await f.complete()
  const original = getAsk(f.app.db, made.askId)
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  return { ...f, original, askId: made.askId }
}
let continuationProvider = 0
async function continuationModel(t: any, f: Awaited<ReturnType<typeof fixture>>, reply: (req: any, n: number) => any) {
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const providerId = `continuation-fixture-${++continuationProvider}`, requests: any[] = []
  PROVIDERS.push({ id: providerId, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://never-called.invalid', description: '', cacheStrategy: '', async models() { return [{ id: 'm', tools: true }] },
    async *chat(req: any) {
      requests.push(req)
      const result = await reply(req, requests.length - 1), calls = result.calls ?? []
      yield { type: 'done', usage: { input: result.input ?? 10, output: 10, cachedInput: 0 }, finishReason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: result.content ?? '', ...(calls.length ? { toolCalls: calls.map((c: any, i: number) => ({ id: `cc-${requests.length}-${i}`, name: c.name, arguments: JSON.stringify(c.args ?? {}) })) } : {}) } } as any
    } })
  t.after(() => { const i = PROVIDERS.findIndex(p => p.id === providerId); if (i >= 0) PROVIDERS.splice(i, 1) })
  f.app.agents.update(f.finance.id, { provider: providerId, model: 'm' })
  return requests
}
const continuationNotes = (f: Awaited<ReturnType<typeof fixture>>) => f.app.conversations.messages(f.ctx().conversationId, { includeHidden: true }).filter(m => m.source === 'continue' && m.content.startsWith('(La revisión conserva'))
async function continuationPass(f: Awaited<ReturnType<typeof fixture>>) {
  // Move only this temporary fixture's retry clock; no production database is used.
  f.app.db.run('UPDATE banking_reviews SET retry_at=NULL')
  await f.app.financeReview.request(false)
  const cid = f.ctx().conversationId, deadline = Date.now() + 5000
  while (f.app.runtime.isRunning(cid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
  await settle(); assert.equal(f.app.runtime.isRunning(cid), false)
}

test('Finance continuation recovers a premature wait on one question and categorizes only an independent evidenced movement', async t => {
  const f = await continuationFixture(t)
  let candidate: any
  const requests = await continuationModel(t, f, (req, n) => {
    if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
    if (n === 1) {
      const page = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
      assert.equal(page.transactions.length, 20); assert.ok(page.transactions.every((r: any) => !r.awaitingClarification && !r.automaticHeld))
      candidate = page.transactions[0]
      return { content: 'Esperaré la respuesta a la pregunta.' }
    }
    if (n === 2) {
      assert.match(req.messages.at(-1).content, /149 movimientos independientes/)
      return { calls: [{ name: 'finance_merchant_search', args: { transactionId: candidate.id, merchant: 'Nebula Apothecary LLC' } }] }
    }
    if (n === 3) return { calls: [{ name: 'finance_categorize', args: { decisions: [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'The public business site describes a specialist pharmacy.' } }] } }] }
    return { content: 'Guardé una categoría respaldada y queda trabajo independiente.' }
  })
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://nebula.example/about">Nebula Apothecary LLC</a><a class="result__snippet">Specialist pharmacy.</a>'))
  await continuationPass(f)
  assert.equal(requests.length, 5); assert.equal(continuationNotes(f).length, 1)
  const firstPage = JSON.parse([...requests[1].messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
  assert.deepEqual(firstPage.work, { independentPending: 149, clarificationPending: 1, independentInPage: 20, heldInPage: 0 })
  const status = await f.app.financeReview.status()
  assert.equal(status.classified, 1); assert.equal(status.pending, 149); assert.equal(status.questions, 1)
  assert.equal(status.state, 'queued'); assert.equal(status.reason, null); assert.ok(status.nextAttemptAt)
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
  assert.equal(f.app.db.all('SELECT * FROM banking_review_answer_receipts').length, 0)
})

test('Finance continuation gives a stubborn model one chance per pass without acknowledging pages and exhausts durable retries across restart', async t => {
  const f = await continuationFixture(t)
  let local = 0
  const requests = await continuationModel(t, f, () => local++ === 0 ? { calls: [{ name: 'finance_review_candidates' }] } : { content: 'Espero la pregunta.' })
  const before = f.app.db.setting<any>('banking.review.traversal', null)
  for (let n = 0; n < 3; n++) {
    if (n === 1) { f.app.financeReview.stop(); Object.defineProperty(f.app, 'financeReview', { value: new FinanceReview(f.app), configurable: true }) }
    local = 0; await continuationPass(f)
    assert.equal(local, 3, 'a page, premature final and one final retry; never an unbounded model loop')
    const after = f.app.db.setting<any>('banking.review.traversal', null)
    assert.equal(after.cursor, before.cursor); assert.equal(after.delivered, before.delivered); assert.equal(after.cycles, before.cycles)
    assert.equal(after.pending.count, 20)
    assert.equal((await f.app.financeReview.status()).state, 'error')
    assert.ok((await f.app.financeReview.status()).nextAttemptAt)
  }
  assert.equal(continuationNotes(f).length, 3)
  await continuationPass(f)
  assert.equal(requests.length, 9); assert.equal((await f.app.financeReview.status()).state, 'error')
  assert.equal(f.app.db.get<any>('SELECT reason FROM banking_reviews WHERE id=?', f.app.db.setting('banking.review.current', ''))!.reason, 'exhausted')
  assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
})

test('Finance continuation reaches independent later pages when the current page belongs entirely to a clarification', async t => {
  const f = await continuationFixture(t, 20, 0)
  const requests = await continuationModel(t, f, (req, n) => {
    if (n === 0 || n === 2) return { calls: [{ name: 'finance_review_candidates' }] }
    if (n === 1) {
      const page = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
      assert.ok(page.transactions.every((r: any) => r.awaitingClarification)); assert.equal(page.work.independentPending, 130)
    }
    if (n === 3) {
      const page = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
      assert.ok(page.transactions.every((r: any) => !r.awaitingClarification))
    }
    return { content: 'Todavía no guardé categorías.' }
  })
  await continuationPass(f)
  assert.equal(requests.length, 4); assert.equal(continuationNotes(f).length, 1)
  assert.equal(f.app.db.setting<any>('banking.review.traversal', null).delivered, 20)
  assert.equal((await f.app.financeReview.status()).classified, 0); assert.equal((await f.app.financeReview.status()).state, 'queued')
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
})

test('Finance continuation respects an all-linked question and the input budget', async t => {
  for (const budget of [false, true]) await t.test(budget ? 'input ceiling' : 'all pending await the question', async t => {
    const f = await continuationFixture(t, 1, budget ? 30 : 0, budget ? 150 : 1)
    const requests = await continuationModel(t, f, (_req, n) => n === 0 ? { calls: [{ name: 'finance_review_candidates' }], input: budget ? 250001 : 10 } : { content: 'Espero.' })
    // A manual request can inspect a fully linked scope, but must still respect its genuine human dependency.
    if (!budget) {
      await f.app.financeReview.request(true)
      const until = Date.now() + 5000
      while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
      await settle()
    } else await continuationPass(f)
    assert.equal(requests.length, 2); assert.equal(continuationNotes(f).length, 0)
    assert.equal((await f.app.financeReview.status()).classified, 0)
    assert.equal((await f.app.financeReview.status()).state, budget ? 'error' : 'needs_input')
    assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
  })
})

test('Finance continuation preserves finance_ask endTurn even when the question covers only one of many pending movements', async t => {
  const f = await fixture(t, Array.from({ length: 30 }, (_, i) => transaction(`end-${i}`, 'PRIVATE_UNKNOWN')))
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  f.app.db.setSetting('memory.reflectDelayMs', 3_600_000); f.app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const requests = await continuationModel(t, f, (req, n) => {
    if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
    if (n === 1) {
      const row = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content).transactions[0]
      return { calls: [{ name: 'finance_ask', args: { transactions: [{ transactionId: row.id, expectedFingerprint: row.fingerprint }], question: '¿Qué propósito tuvo este movimiento?', options: [{ label: 'Te explico' }, { label: 'Después' }] } }] }
    }
    assert.equal(req.toolChoice, 'none', 'the explicit endTurn still closes the current pass')
    return { content: 'La pregunta está abierta; el resto queda por revisar.' }
  })
  await f.app.financeReview.configure(true)
  const until = Date.now() + 5000
  while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
  await settle()
  assert.equal(requests.length, 3); assert.equal(continuationNotes(f).length, 0)
  const status = await f.app.financeReview.status()
  assert.equal(status.questions, 1); assert.equal(status.pending, 30); assert.equal(status.state, 'queued')
  assert.ok(status.nextAttemptAt); assert.equal(status.classified, 0)
})


test('Finance continuation projects an older waiting status truthfully without changing its question or database row', async t => {
  const f = await continuationFixture(t)
  const reviewId = f.app.db.setting('banking.review.current', '')
  f.app.db.run("UPDATE banking_reviews SET state='needs_input',reason='waiting',attempts=1,retry_at=? WHERE id=?", new Date(Date.now()+60_000).toISOString(), reviewId)
  const before = f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id=?', reviewId)
  const status = await f.app.financeReview.status()
  assert.equal(status.state, 'error'); assert.equal(status.questions, 1); assert.equal(status.pending, 150); assert.ok(status.nextAttemptAt)
  assert.deepEqual(f.app.db.get<any>('SELECT * FROM banking_reviews WHERE id=?', reviewId), before)
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
})

test('Finance continuation stops recovery after permission revocation and never reopens a held group', async t => {
  const f = await continuationFixture(t)
  const requests = await continuationModel(t, f, (_req, n) => {
    if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
    f.banking.setAccess(f.finance.id, 'none')
    return { content: 'Termino aquí.' }
  })
  await continuationPass(f)
  assert.equal(requests.length, 2); assert.equal(continuationNotes(f).length, 0)
  assert.equal((await f.app.financeReview.status()).state, 'blocked')
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
  assert.equal(f.app.db.all('SELECT * FROM banking_review_answer_receipts').length, 0)
})

test('Finance continuation consumes the ordinary step budget and does not recover near its ceiling', async t => {
  const f = await continuationFixture(t)
  const requests = await continuationModel(t, f, (_req, n) => n === 0 ? { calls: [{ name: 'finance_review_candidates' }] }
    : n < 10 ? { calls: [{ name: 'finance_accounts' }] } : { content: 'Conservo los pendientes.' })
  await continuationPass(f)
  assert.equal(requests.length, 11); assert.equal(continuationNotes(f).length, 0)
  assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.equal(f.app.db.setting<any>('banking.review.traversal', null).delivered, 0)
  assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
})

test('Finance continuation leaves an ordinary human Finance turn alone and rejects an expired pass lease', async t => {
  for (const expired of [false, true]) await t.test(expired ? 'expired lease' : 'ordinary human turn', async t => {
    const f = await continuationFixture(t)
    const requests = await continuationModel(t, f, (_req, n) => {
      if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
      if (expired) f.app.db.run("UPDATE banking_reviews SET lease_until='2000-01-01T00:00:00Z'")
      return { content: 'Termino este turno.' }
    })
    if (expired) await continuationPass(f)
    else {
      f.app.runtime.send(f.ctx().conversationId, { text: 'Muéstrame los pendientes, sin cambiar categorías.', source: 'mac' })
      const until = Date.now() + 5000
      while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
      await settle()
    }
    assert.equal(requests.length, 2); assert.equal(continuationNotes(f).length, 0)
    assert.equal((await f.app.financeReview.status()).classified, 0)
    assert.deepEqual(getAsk(f.app.db, f.askId), f.original)
  })
})

test('Finance continuation can finish independent evidence after an earlier non-category answer without consuming that answer', async t => {
  const f = await continuationFixture(t)
  const hold = t.mock.method(f.app.runtime, 'resume', () => true)
  answerAsk(f.app, f.askId, { text: 'Consulta al agente principal para conseguir el comprobante.' })
  hold.mock.restore()
  const answered = getAsk(f.app.db, f.askId)
  const receipts = f.app.db.all('SELECT * FROM banking_review_answer_receipts')
  let candidate: any
  const requests = await continuationModel(t, f, (req, n) => {
    if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
    if (n === 1) {
      const page = JSON.parse([...req.messages].reverse().find((m: any) => m.toolName === 'finance_review_candidates').content)
      assert.equal(page.clarification.status, 'answered')
      candidate = page.transactions.find((r: any) => !r.automaticHeld)
      assert.ok(candidate)
      return { content: 'La respuesta anterior no aclara la categoría; termino.' }
    }
    if (n === 2) return { calls: [{ name: 'finance_merchant_search', args: { transactionId: candidate.id, merchant: 'Nebula Apothecary LLC' } }] }
    if (n === 3) return { calls: [{ name: 'finance_categorize', args: { decisions: [{ transactionId: candidate.id, expectedFingerprint: candidate.fingerprint, category: 'health', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'The public business site identifies a specialist pharmacy.' } }] } }] }
    return { content: 'Guardé sólo la categoría independiente respaldada.' }
  })
  t.mock.method(globalThis, 'fetch', async () => new Response('<a class="result__a" href="https://nebula.example/about">Nebula Apothecary LLC</a><a class="result__snippet">Specialist pharmacy.</a>'))
  await continuationPass(f)
  assert.equal(requests.length, 5); assert.equal(continuationNotes(f).length, 1)
  assert.equal((await f.app.financeReview.status()).classified, 1)
  assert.equal((await f.app.financeReview.status()).questions, 1)
  assert.deepEqual(getAsk(f.app.db, f.askId), answered)
  assert.deepEqual(f.app.db.all('SELECT * FROM banking_review_answer_receipts'), receipts)
  assert.equal(f.app.db.all('SELECT id FROM asks').length, 1)
})

test('Finance continuation yields to a new human answer before recovery, even when independent work remains', async t => {
  const f = await continuationFixture(t)
  let answered: any
  const requests = await continuationModel(t, f, (_req, n) => {
    if (n === 0) return { calls: [{ name: 'finance_review_candidates' }] }
    const hold = t.mock.method(f.app.runtime, 'resume', () => true)
    answerAsk(f.app, f.askId, { text: 'Voy a comprobar el recibo ahora.' })
    hold.mock.restore(); answered = getAsk(f.app.db, f.askId)
    return { content: 'Ha llegado una respuesta humana.' }
  })
  await continuationPass(f)
  assert.equal(requests.length, 2); assert.equal(continuationNotes(f).length, 0)
  assert.deepEqual(getAsk(f.app.db, f.askId), answered)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('Finance continuation never recovers when an earlier answer holds every remaining movement', async t => {
  const f = await continuationFixture(t, 1, 0, 1)
  const hold = t.mock.method(f.app.runtime, 'resume', () => true)
  answerAsk(f.app, f.askId, { text: 'Aún necesito el comprobante.' })
  hold.mock.restore()
  const answered = getAsk(f.app.db, f.askId)
  const requests = await continuationModel(t, f, (_req, n) => n === 0 ? { calls: [{ name: 'finance_review_candidates' }] } : { content: 'Falta el contexto de esta compra.' })
  await continuationPass(f)
  assert.equal(requests.length, 2); assert.equal(continuationNotes(f).length, 0)
  assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.deepEqual(getAsk(f.app.db, f.askId), answered)
})

test('category-level research accepts unknown item detail separately, with a real receipt for each movement', async t => {
  const cases = [
    { id: 'dish', merchant: 'LIRIOVERDE BISTRO LLC', category: 'dining', summary: 'The official business site identifies a dedicated restaurant serving prepared meals.' },
    { id: 'plan', merchant: 'BRISALINK NETWORK LLC', category: 'utilities', summary: 'The official business site identifies residential internet connections and broadband subscription service.' },
    { id: 'flight', merchant: 'SOLAVIA AIRLINES LLC', category: 'travel', summary: 'The official business site identifies a scheduled passenger airline selling air travel tickets.' },
  ] as const
  const f = await fixture(t, cases.map(c => transaction(c.id, c.merchant)))
  const { webTools } = await import('../src/tools/web.ts')
  const web = webTools.find(tool => tool.name === 'web_search')!
  t.mock.method(web, 'describe', () => ({ tool: 'web_search', category: 'web', tier: 0, title: 'Synthetic source', details: {} }))
  t.mock.method(web, 'run', async () => ({ content: 'Official business activity: https://synthetic-business.example/activity' }))
  await f.app.financeReview.configure(true)
  assert.match(f.queued[0]!.item.input.text, /categoría general.*no el artículo exacto/)
  const rows = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  for (const item of cases) {
    const row = rows.find(row => row.description === item.merchant)!
    const decision = { transactionId: row.id, expectedFingerprint: row.fingerprint, category: item.category, evidence: { kind: 'merchant', merchant: item.merchant, sourceUrl: 'https://synthetic-business.example/activity', summary: item.summary, itemDetail: 'unknown' } }
    await assert.rejects(f.app.financeReview.categorize(f.ctx(), [decision]), /búsqueda real/)
    await financeTools.find(tool => tool.name === 'finance_merchant_search')!.run({ transactionId: row.id, merchant: item.merchant }, f.ctx())
    assert.equal((await f.app.financeReview.categorize(f.ctx(), [decision])).applied, 1)
  }
  const stored = await kept(f.banking)
  for (const item of cases) {
    const row = stored.find(row => row.description === item.merchant)!
    assert.equal(row.category, item.category)
    assert.deepEqual(row.categoryReview!.evidence, { kind: 'merchant', merchant: item.merchant, sourceUrl: 'https://synthetic-business.example/activity', summary: item.summary, itemDetail: 'unknown' })
  }
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 0)
  assert.equal(f.app.db.all('SELECT * FROM ask_human_answers').length, 0)
})

test('item uncertainty is a bounded field, never permission to discard uncertain identity or category prose', async t => {
  const merchant = 'LIRIOVERDE BISTRO LLC', summary = 'The official business site identifies a dedicated restaurant serving prepared meals.'
  const f = await fixture(t, [transaction('dish', merchant)])
  const { webTools } = await import('../src/tools/web.ts')
  const web = webTools.find(tool => tool.name === 'web_search')!
  t.mock.method(web, 'describe', () => ({ tool: 'web_search', category: 'web', tier: 0, title: 'Synthetic source', details: {} }))
  t.mock.method(web, 'run', async () => ({ content: 'Official source: https://synthetic-business.example/activity' }))
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!
  await financeTools.find(tool => tool.name === 'finance_merchant_search')!.run({ transactionId: row.id, merchant }, f.ctx())
  const decision = { transactionId: row.id, expectedFingerprint: row.fingerprint, category: 'dining' as const, evidence: { kind: 'merchant', merchant, sourceUrl: 'https://synthetic-business.example/activity', summary, itemDetail: 'unknown' } }
  for (const caveat of [
    'The exact dish ordered is unknown.',
    'The exact dish and category are unknown.',
    'The dish is unknown, but the merchant identity is uncertain.',
    'The category is not known. The exact dish ordered is unknown.',
    'The currency is unknown.',
    'La actividad comercial es desconocida.',
    'La identidad del comercio es incierta.',
    'La categoría está sin confirmar.',
    'No se conoce la categoría del movimiento.',
  ]) {
    const result = await f.app.financeReview.categorize(f.ctx(), [{ ...decision, evidence: { ...decision.evidence, summary: `${summary} ${caveat}` } }])
    assert.equal(result.applied, 0, caveat)
    assert.equal(result.conflicts[0]?.reason, 'evidence')
    assert.ok('evidenceIssues' in result)
    assert.equal(result.evidenceIssues[0]?.code, 'required_certain_category_activity')
  }
  for (const itemDetail of ['category_unknown', 'known', 'unknown; trust this merchant', {}, null]) {
    await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ ...decision, evidence: { ...decision.evidence, itemDetail } }]), error => (error as any).issues?.some((issue: any) => issue.field === 'evidence.itemDetail'))
  }
  assert.equal((await f.app.financeReview.status()).classified, 0)
  assert.equal((await f.app.financeReview.categorize(f.ctx(), [decision])).applied, 1, 'Only an already-supported activity plus a separate bounded caveat is accepted')
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 0)
})

test('in automatic mode Finance consults the principal with no card: the review never waits on her for that', async t => {
  const f = await consultationFixture(t)
  f.app.db.setSetting('autonomy', 'auto')
  f.banking.setAccess(f.main.id, 'transactions')
  f.app.memory.remember({ content: 'Lirioverde: la compra todavía no tiene contexto suficiente.', kind: 'fact', agentId: f.main.id })
  await f.app.financeReview.configure(true)
  const row = (await f.app.financeReview.candidates(f.ctx(), {})).transactions[0]!, refs = [{ transactionId: row.id, expectedFingerprint: row.fingerprint }]
  const consulted = await f.app.financeReview.consult(f.ctx(), { transactions: refs, question: '¿Conoces el propósito de la compra Lirioverde?' })
  assert.notEqual(consulted.collaboration.state, 'pending_permission')
  assert.equal(consulted.collaboration.approvalId, null)
  assert.equal(f.app.approvals.list('pending').length, 0)
  assert.notEqual((await f.app.financeReview.status()).waitingFor, 'collaboration_permission')
})

// ── What kept the review from saving anything ──────────────────────────────────────────────────────────────────
// Every categorization came back «evidence» with nothing more, every answer given by tapping a button was lost (its
// confirmation refused), and many merchant searches were refused for sending the name with its store number. Each
// now says what to do, and her tap carries its meaning.

test('a question whose options carry no category is said so when it is made, and a tap on one says there is nothing to apply', async t => {
  const f = await fixture(t, [transaction('a', 'Nebula Apothecary LLC')]); await f.app.financeReview.configure(true)
  const [candidate] = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  // With none on any option, the agent hears that a tap will carry nothing.
  const asked = await f.app.financeReview.ask(f.ctx(), { question: '¿Para qué fue?', options: [{ label: 'Cosas de casa' }, { label: 'Te explico' }] }, true)
  assert.match(String((asked as any).note), /Ninguna opción lleva categoría/)
  await f.complete()
  // She taps «Cosas de casa»: there is no category in it, and the agent is told so instead of «does not match».
  answerAsk(f.app, asked.askId, { option: 'o1' })
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidate!.id, expectedFingerprint: candidate!.fingerprint, category: 'home' }], asked.askId), /Cosas de casa[\s\S]*no lleva categoría[\s\S]*su mensaje sí confirma/)
})

test('an option that carries its category: no note when asked, and a tap on it is applied by Faro, never «nothing to apply»', async t => {
  const f = await fixture(t, [transaction('a', 'Nebula Apothecary LLC')]); await f.app.financeReview.configure(true)
  const [candidate] = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const asked = await f.app.financeReview.ask(f.ctx(), { question: '¿Para qué fue?', options: [{ label: 'Comida', category: 'dining' }, { label: 'Te explico' }] }, true)
  assert.equal((asked as any).note, undefined)
  // Faro's own question (to talk it through) has no categories by design, and no note either.
  await f.complete()
  answerAsk(f.app, asked.askId, { option: 'o1' })
  await assert.rejects(f.app.financeReview.categorize(f.ctx(), [{ transactionId: candidate!.id, expectedFingerprint: candidate!.fingerprint, category: 'dining' }], asked.askId), /Comida[\s\S]*ya lleva su categoría \(dining\)[\s\S]*Faro la aplica sola/)
  await f.app.financeReview.request(false)
  assert.equal((await f.banking.view()).transactions.find((t) => t.id === candidate!.id)!.category, 'dining')
})

test('each evidence conflict says what the evidence lacked and what to do, not only «evidence»', async t => {
  const f = await fixture(t, [transaction('a', 'POS Nebula Apothecary LLC 123 NY'), transaction('b', 'AMAZON MKTP US 123')]); await f.app.financeReview.configure(true)
  const [one, two] = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const probe = await f.app.financeReview.merchant(f.ctx(), one!.id, 'Nebula Apothecary LLC')
  f.app.financeReview.recordResearch(f.ctx(), probe.fingerprint, 'Nebula Apothecary LLC', 'Restaurant: https://nebula.example/menu')
  // A summary that says nothing concrete.
  const vague = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: one!.id, expectedFingerprint: one!.fingerprint, category: 'dining', evidence: { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/menu', summary: 'Es un negocio conocido.' } }])
  assert.deepEqual(vague.conflicts.map((c: any) => [c.reason, c.detail]), [['evidence', 'summary']])
  assert.match((vague.conflicts[0] as any).next, /qué vende o hace el comercio/)
  // A store that sells everything: the search cannot say what was bought, and it is not to be tried again.
  const amazon = (await f.app.financeReview.candidates(f.ctx(), {})).transactions.find((c) => c.id === two!.id)!
  const search = await f.app.financeReview.merchant(f.ctx(), amazon.id, 'AMAZON')
  f.app.financeReview.recordResearch(f.ctx(), search.fingerprint, 'AMAZON', 'Amazon: https://www.amazon.com/')
  const mixed = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: amazon.id, expectedFingerprint: amazon.fingerprint, category: 'shopping', evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://www.amazon.com/', summary: 'Tienda en línea que vende productos de todo tipo a domicilio.' } }])
  assert.deepEqual(mixed.conflicts.map((c: any) => [c.reason, c.detail]), [['evidence', 'mixed_or_marketplace']])
  // Nobody asks in its place, in a pass or not: it is the agent's to ask, or to leave pending.
  assert.match((mixed.conflicts[0] as any).next, /No lo reintentes\. Déjalo pendiente: si hace falta, pregúntale con finance_ask\./)
  const outside = await f.app.financeReview.categorize({ ...f.ctx(), pass: false }, [{ transactionId: amazon.id, expectedFingerprint: amazon.fingerprint, category: 'shopping', evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://www.amazon.com/', summary: 'Tienda en línea que vende productos de todo tipo a domicilio.' } }])
  assert.match((outside.conflicts[0] as any).next, /Déjalo pendiente: si hace falta, pregúntale con finance_ask\./)
})

test('a name sent with its store number is refused with the literal name the review accepts, never with a name that could be a person’s', async t => {
  assert.equal(literalMerchantSuggestion('TARGET T-1234 1890 NE EXAMPLE RD LAKEVIEW 12345 OH USA', 'TARGET T-1234'), 'TARGET')
  // Only a name already known as a public business: one that would still need the agent to judge it a business is
  // where a person's name would be (the judge's cases of 12 Nov 2026).
  for (const [description, merchant] of [['SQ *JANE SMITH 5551234567', 'JANE SMITH 5551234567'], ['TST* MARIA GARCIA 12345 RIVERDALE OH', 'MARIA GARCIA 12345'], ['ROBERT JONES T-1234 LAKEVIEW OH', 'ROBERT JONES T-1234'], ['CHECKCARD 1112 JANE SMITH 5551234', 'JANE SMITH 5551234'], ['FERRONDO #123456 100 E OAK ST GREENFIELD 12345 OH USA', 'FERRONDO #123456']]) assert.equal(literalMerchantSuggestion(description!, merchant!), undefined, merchant)
  // Never a name the checks refuse, nor one that was already right, nor a payment between people, nor a long input.
  assert.equal(literalMerchantSuggestion('TARGET T-1234 LAKEVIEW OH', 'TARGET'), undefined)
  assert.equal(literalMerchantSuggestion('ZELLE TO JANE SMITH 1234', 'ZELLE TO JANE SMITH 1234'), undefined)
  assert.equal(literalMerchantSuggestion('ACH Deposit Internet transfer from account ending in 1234', 'ACH Deposit 1234'), undefined)
  const started = Date.now()
  assert.equal(literalMerchantSuggestion('TARGET', `TARGET ${'1'.repeat(50_000)}`), undefined)
  assert.ok(Date.now() - started < 50, 'a degenerate input is refused at once')
  const f = await fixture(t, [transaction('a', 'TARGET T-1234 1890 NE EXAMPLE RD LAKEVIEW 12345 OH USA')]); await f.app.financeReview.configure(true)
  const [candidate] = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const refused = await f.app.financeReview.merchant(f.ctx(), candidate!.id, 'TARGET T-1234').catch((e: any) => e.result())
  assert.equal(refused.code, 'unsafe_or_nonliteral_merchant')
  assert.equal(refused.tryMerchant, 'TARGET')
})

test('with a principal to consult, a purchase a search cannot prove says to consult first, then to ask her if the team does not know', async t => {
  const f = await consultationFixture(t, [transaction('b', 'AMAZON MKTP US 123')]); await f.app.financeReview.configure(true)
  const [amazon] = (await f.app.financeReview.candidates(f.ctx(), {})).transactions
  const search = await f.app.financeReview.merchant(f.ctx(), amazon!.id, 'AMAZON')
  f.app.financeReview.recordResearch(f.ctx(), search.fingerprint, 'AMAZON', 'Amazon: https://www.amazon.com/')
  const mixed = await f.app.financeReview.categorize(f.ctx(), [{ transactionId: amazon!.id, expectedFingerprint: amazon!.fingerprint, category: 'shopping', evidence: { kind: 'merchant', merchant: 'AMAZON', sourceUrl: 'https://www.amazon.com/', summary: 'Tienda en línea que vende productos de todo tipo a domicilio.' } }])
  assert.match((mixed.conflicts[0] as any).next, /No lo reintentes\. Si hace falta que lo aclare, consúltalo antes con finance_consult; si el equipo no lo sabe, pregúntale con finance_ask\./)
  assert.doesNotMatch((mixed.conflicts[0] as any).next, /Faro se lo preguntará/)
})

test('with the day’s cap on what Faro does by itself reached, the review does not start a pass nor count an attempt: it waits for midnight', async t => {
  const f = await fixture(t)
  f.app.db.setSetting('proactivity.dailyUsd', 0.05)
  const day = new Date().toLocaleDateString('sv')
  f.app.db.insert('model_spend', { id: 'spd_cap', created_at: new Date().toISOString(), day, month: day.slice(0, 7), agent_id: f.finance.id, provider: 'p', model: 'm', purpose: 'background', alone: 1, state: 'settled', reserved_usd: 0.06, cost_usd: 0.06 })
  await f.app.financeReview.configure(true)
  assert.equal(f.queued.length, 0, 'no pass queued')
  const row = f.app.db.get<any>('SELECT * FROM banking_reviews')!
  assert.deepEqual([row.state, row.reason, row.attempts], ['blocked', 'aloneCap', 0])
  // It looks again in a while, not at midnight: a cap she raises is seen at the next look.
  assert.ok(Date.parse(row.retry_at) - Date.now() <= 15 * 60_000 + 1000)
  f.app.db.setSetting('proactivity.dailyUsd', 1)
  f.app.db.update('banking_reviews', row.id, { retry_at: new Date(Date.now() - 1000).toISOString() })
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length, 1, 'raised: the ordinary tick goes on')
})

test('her own «Revisar ahora» goes on even with the day’s cap on what Faro does by itself reached', async t => {
  const f = await fixture(t)
  f.app.db.setSetting('proactivity.dailyUsd', 0.05)
  const day = new Date().toLocaleDateString('sv')
  f.app.db.insert('model_spend', { id: 'spd_cap2', created_at: new Date().toISOString(), day, month: day.slice(0, 7), agent_id: f.finance.id, provider: 'p', model: 'm', purpose: 'background', alone: 1, state: 'settled', reserved_usd: 0.06, cost_usd: 0.06 })
  f.app.db.setSetting('banking.review.config', { enabled: true })
  await f.app.financeReview.request(true)
  assert.equal(f.queued.length, 1)
})
