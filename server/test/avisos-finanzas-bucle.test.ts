import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The finance review and the passes it starts when it cannot settle anything (audit of 22–23 Nov, area «avisos»). 108
 * movements nobody can classify stayed pending for 72 simulated hours at one tick every few minutes, as app.tick()
 * drives it, and two kinds of pass were simulated:
 *   fail — the provider refuses (no balance, rate limit): the runtime calls item.fail()
 *   read — the model reads a page of candidates and ends its turn without settling anything: item.done()
 * Before the fix both gave the same 27 passes (every 15–75 minutes, for ever). Invented data only.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview } = await import('../src/services/finance-review.ts')
const { say } = await import('../src/i18n/index.ts')

const settle = async () => { for (let n = 0; n < 12; n++) await new Promise((r) => setImmediate(r)) }
const tx = (id: string, description: string) => ({ id, posted: Math.floor(Date.now() / 1000), amount: '-24.50', description })
const HOUR = 3_600_000

async function fixture(t: any, count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-fin-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.financeReview.stop()
  app.db.setSetting('memory.reflectDelayMs', HOUR)
  app.db.setSetting('skills.reviewDelayMs', HOUR)
  app.db.setSetting('proactivity', 'auto')
  app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  let feed = Array.from({ length: count }, (_, i) => tx(`aud-${i}`, `INVENTED_STORE_${i} X${i * 7}`))
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url: URL) => {
    // The invented access address, put together here: written whole it has the shape of an address with a key in it.
    if (url.pathname.includes('/claim/')) return { status: 200, body: ['https://fixture', 'private@bridge.simplefin.org/simplefin'].join(':') }
    return { status: 200, body: JSON.stringify({ accounts: [{ id: 'acc-1', name: 'INVENTED_ACCOUNT', currency: 'USD', balance: '500.00', 'balance-date': Math.floor(Date.now() / 1000), transactions: feed }] }) }
  }))
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })
  const finance = app.agents.create({ template: 'finance', provider: 'local', model: 'fixture', tools: ['finance', 'web', 'notify'] })
  app.db.setSetting('banking.agent', finance.id)
  banking.setAccess(finance.id, 'transactions')
  const queued: { at: number; conversationId: string; item: any }[] = []
  const active = new Set<string>()
  const ended = { count: 0 }
  t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }))
  t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: any) => {
    queued.push({ at: Date.now(), conversationId, item })
    active.add(conversationId)
    return { runId: `run-${queued.length}`, queued: false }
  })
  t.mock.method(app.runtime, 'isRunning', (id: string) => active.has(id))
  t.mock.method(app.runtime, 'resume', () => true)
  t.mock.method(app.runtime, 'stop', (id: string) => active.delete(id))
  await banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/fixture').toString('base64') })
  t.after(async () => { t.mock.timers.reset(); active.clear(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  /** A bank sync that brings these movements (what a real refresh does), and the review's look at it. */
  const refresh = async (extra: ReturnType<typeof tx>[]) => {
    feed = [...feed, ...extra]
    const config = app.db.setting<any>('banking.config', {})
    config.connections[0].attemptedAt = null
    app.db.setSetting('banking.config', config)
    await banking.sync()
    await settle()
    await app.financeReview.request(false)
  }
  return { app, banking, finance, queued, active, ended, refresh, row: () => app.db.get<any>('SELECT * FROM banking_reviews WHERE id = ?', app.db.setting('banking.review.current', ''))! }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** The oldest pass that has not ended, ended the way the mode says. */
async function finishNext(f: Fixture, mode: 'fail' | 'read') {
  const run = f.queued[f.ended.count++]!
  // 'read': the model reads the first page of candidates, as any real pass does, and ends its turn without settling anything.
  if (mode === 'read') {
    const ctx = { app: f.app, agent: f.app.agents.get(f.finance.id), conversationId: f.app.db.setting('banking.review.conversation', ''), runId: 'sim', signal: new AbortController().signal, depth: 0, background: true, pass: true, tainted: true } as any
    await f.app.financeReview.candidates(ctx, {})
  }
  f.active.delete(run.conversationId)
  mode === 'fail' ? run.item.fail?.(new Error('Insufficient balance')) : run.item.done?.('No pude clasificarlos.')
  await settle()
}

/** Time goes by in `stepMinutes`, the beat (tick) and the review's own look at each; a pass that started ends at once. */
async function elapse(t: any, f: Fixture, mode: 'fail' | 'read', hours: number, stepMinutes = 15) {
  const t0 = Date.now()
  const starts: number[] = []
  const endStarted = async () => {
    while (f.queued.length > f.ended.count) {
      starts.push((f.queued[f.ended.count]!.at - t0) / HOUR)
      await finishNext(f, mode)
    }
  }
  for (let minute = 0; minute <= hours * 60; minute += stepMinutes) {
    await endStarted()
    t.mock.timers.tick(stepMinutes * 60_000)
    f.app.financeReview.tick()
    await settle()
    await f.app.financeReview.request(false)
  }
  await endStarted()
  return starts
}

for (const mode of ['fail', 'read'] as const) {
  test(`108 pending and every pass ends without settling anything (${mode}): three passes with a growing wait, then nothing for days`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = await fixture(t, 108)
    await f.app.financeReview.configure(true)
    const starts = await elapse(t, f, mode, 72)
    assert.ok(starts.length >= 2 && starts.length <= 3, `${starts.length} passes in 72 h with the same 108 pending: ${starts.map((h) => h.toFixed(2)).join(', ')}`)
    // They back off: each wait is longer than the last (15 and 30 minutes), and all of it fits the first two hours.
    assert.ok(starts.at(-1)! < 2, `the last pass came at hour ${starts.at(-1)!.toFixed(2)}`)
    const status = await f.app.financeReview.status()
    assert.equal(status.pending, 108)
    assert.equal(status.state, 'error')
    assert.equal(status.reason, say('financeReview.exhausted'), 'she is told it needs her, in her words')
    assert.equal(status.nextAttemptAt, null, 'no next attempt is announced: it waits for something to change')
  })
}

test('after it stopped, a new movement, her «Revisar ahora» and nothing else start a pass', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = await fixture(t, 30)
  await f.app.financeReview.configure(true)
  const first = await elapse(t, f, 'fail', 4)
  assert.ok(first.length <= 3)
  const stopped = f.queued.length
  // A day, a request by the beat, a bank refresh that brings nothing new: nothing starts.
  await elapse(t, f, 'fail', 24)
  await f.refresh([])
  assert.equal(f.queued.length, stopped, 'nothing changed: no pass')
  // A movement arrives: it looks again, and runs out its three passes if it still settles nothing.
  await f.refresh([tx('aud-new', 'INVENTED_STORE_NEW X1')])
  assert.equal(f.queued.length, stopped + 1, 'a new movement starts a pass')
  const again = await elapse(t, f, 'fail', 4)
  assert.ok(again.length <= 3, `${again.length} more passes for one new movement`)
  const afterNew = f.queued.length
  await elapse(t, f, 'fail', 48)
  assert.equal(f.queued.length, afterNew, 'stopped again, with that movement among the rest')
  // Her «Revisar ahora» is hers: it runs.
  await f.app.financeReview.request(true)
  assert.equal(f.queued.length, afterNew + 1, '«Revisar ahora» starts a pass')
})
