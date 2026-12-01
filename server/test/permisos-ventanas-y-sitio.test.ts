import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy, domainMatches, type Action } from '../src/gate/policy.ts'
import { Budget } from '../src/services/budget.ts'
import { finalTotalMatches } from '../src/gate/payment-total.ts'

/*
 * Edges of the gate that no other test pins: where a weekly and a monthly payment window start (B070), that a rule
 * bound to a site never covers an action with no site (B085), the budget's exact edge, the half of each model cap kept
 * for her own work, and a checkout total line that names two amounts.
 */

process.env.FARO_SECRETS = 'file'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ventanas-'))
  const db = new Db(dir)
  return { db, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

/** Runs `body` with the clock at a local time in a zone, and puts both back. */
function inZone(tz: string, t: any, now: Date, body: () => void) {
  const zone = process.env.TZ
  process.env.TZ = tz
  try {
    t.mock.timers.enable({ apis: ['Date'], now })
    body()
  } finally {
    t.mock.timers.reset()
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
}

function ledgerRow(db: Db, ruleId: string, at: Date, cents: number, n: number) {
  db.insert('ledger', { id: `led_${n}`, agent_id: 'agt_1', rule_id: ruleId, merchant: 'shop.example', domain: 'shop.example', amount_cents: cents, currency: 'EUR', status: 'submitted', created_at: at.toISOString() })
}

test('B070: a weekly window starts last Monday 00:00 and a monthly one on the 1st, in her own zone, also across a DST change', (t) => {
  for (const tz of ['Europe/Madrid', 'America/New_York', 'Pacific/Auckland']) {
    const { db, cleanup } = fresh()
    try {
      const p = new Policy(db)
      const rule = p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { domain: 'shop.example', maxAmountCents: 9000, budget: { amountCents: 90000, period: 'week' } }, effect: 'allow', note: '' })
      const zone = process.env.TZ
      process.env.TZ = tz
      try {
        // Wednesday 18 Nov 2026, 15:30 local: the week began Monday the 16th, the month on the 1st.
        const rows: [Date, number][] = [
          [new Date(2026, 9, 31, 23, 59, 59), 1], // the month before: outside every window
          [new Date(2026, 10, 1, 0, 0, 0), 10], // the 1st at midnight: inside the month only
          [new Date(2026, 10, 15, 23, 59, 59), 100], // Sunday night: inside the month, outside the week
          [new Date(2026, 10, 16, 0, 0, 0), 1000], // Monday at midnight: inside the week
          [new Date(2026, 10, 17, 12, 0, 0), 10000], // Tuesday: inside the week
          [new Date(2026, 10, 18, 9, 0, 0), 100000], // today, before now: inside the day
        ]
        rows.forEach(([at, cents], i) => ledgerRow(db, rule.id, at, cents, i))
        inZone(tz, t, new Date(2026, 10, 18, 15, 30), () => {
          assert.equal(p.spentCents(rule.id, 'day'), 100000, `${tz} day`)
          assert.equal(p.spentCents(rule.id, 'week'), 111000, `${tz} week`)
          assert.equal(p.spentCents(rule.id, 'month'), 111110, `${tz} month`)
          assert.equal(p.paymentCount(rule.id, 'day'), 1, `${tz} day count`)
          assert.equal(p.paymentCount(rule.id, 'week'), 3, `${tz} week count`)
          assert.equal(p.paymentCount(rule.id, 'month'), 5, `${tz} month count`)
        })
      } finally {
        if (zone === undefined) delete process.env.TZ
        else process.env.TZ = zone
      }
    } finally {
      cleanup()
    }
  }
})

test('B070: the week that starts on a Monday 26 Oct holds Sunday 1 Nov noon and not Sunday 25 Oct night (a DST week)', (t) => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const rule = p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { domain: 'shop.example', maxAmountCents: 9000, budget: { amountCents: 90000, period: 'week' } }, effect: 'allow', note: '' })
  const zone = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    ledgerRow(db, rule.id, new Date(2026, 9, 25, 23, 59, 59), 1, 1)
    ledgerRow(db, rule.id, new Date(2026, 9, 26, 0, 0, 0), 10, 2)
    ledgerRow(db, rule.id, new Date(2026, 10, 1, 12, 0, 0), 100, 3)
    inZone('America/New_York', t, new Date(2026, 10, 1, 20, 0), () => {
      assert.equal(p.spentCents(rule.id, 'week'), 110)
    })
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
    cleanup()
  }
})

test('B070: the budget edge is inclusive (spending exactly the budget is allowed, one cent more asks)', () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask')
  const p = new Policy(db)
  const rule = p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { domain: 'shop.example', maxAmountCents: 9000, budget: { amountCents: 5000, period: 'week' } }, effect: 'allow', note: '' })
  ledgerRow(db, rule.id, new Date(), 2000, 1)
  const pay = (cents: number): Action => ({ tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain: 'shop.example', merchant: 'shop.example', amountCents: cents, currency: 'EUR' })
  assert.equal(p.evaluate('agt_1', pay(3000), false).effect, 'allow')
  assert.equal(p.evaluate('agt_1', pay(3001), false).effect, 'ask')
  cleanup()
})

test('B070: roomFor keeps half of every model cap for her own work', () => {
  const { db, cleanup } = fresh()
  const budget = new Budget(db)
  budget.configure({ dailyUsd: 10 })
  const price = { input: 1, output: 1, source: 'catalog' as const }
  budget.record({ provider: 'p', model: 'm', purpose: 'test', costUsd: 4.99 })
  assert.equal(budget.roomFor({ price, estimateUsd: 0 }), true, 'under half of the cap')
  budget.record({ provider: 'p', model: 'm', purpose: 'test', costUsd: 0.02 })
  assert.equal(budget.roomFor({ price, estimateUsd: 0 }), false, '5.01 of 10 is past half')
  assert.equal(budget.roomFor({ price: undefined, estimateUsd: 0 }), false, 'caps and no price: never')
  cleanup()
})

test('B070: a total line that names two amounts is not a total', () => {
  assert.equal(finalTotalMatches('Total 10,00 € 12,00 €', 1000, 'EUR'), false)
  assert.equal(finalTotalMatches('Total 10,00 €', 1000, 'EUR'), true)
})

test('B085: a rule bound to a site never covers an action that has no site', () => {
  assert.equal(domainMatches(undefined, 'shop.example'), false)
  assert.equal(domainMatches('', 'shop.example'), false)
  assert.equal(domainMatches('shop.example', ''), false)
  assert.equal(domainMatches('www.shop.example', 'shop.example'), true)
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask')
  const p = new Policy(db)
  p.addRule({ agentId: null, category: 'payments', tool: 'payment_authorize', conditions: { domain: 'shop.example', maxAmountCents: 5000, currency: 'EUR' }, effect: 'allow', note: '' })
  p.addRule({ agentId: null, category: 'browser_submit', tool: '*', conditions: { domain: 'bank.example' }, effect: 'allow', note: '' })
  const noSite: Action = { tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, amountCents: 1000, currency: 'EUR' }
  assert.equal(p.evaluate('agt_1', noSite, false).effect, 'ask')
  assert.equal(p.evaluate('agt_1', { ...noSite, domain: 'shop.example', merchant: 'shop.example' }, false).effect, 'allow', 'the same payment on its site is what the rule allows')
  const click: Action = { tool: 'browser_click', category: 'browser_submit', tier: 2, title: 'Enviar', details: {} }
  assert.equal(p.evaluate('agt_1', click, false).effect, 'ask')
  assert.equal(p.evaluate('agt_1', { ...click, domain: 'bank.example' }, false).effect, 'allow')
  cleanup()
})
