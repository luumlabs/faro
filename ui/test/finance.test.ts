import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transactionCategory } from '../../shared/banking-categories.ts'
import type { BankTransaction } from '../../shared/banking.ts'
import { financeSummary, flowBuckets, isOrganizedOutflow, periodBounds, periodTransactions } from '../src/views/finance-data.ts'

const row = (description: string, amount = -20, extra: Partial<BankTransaction> = {}): BankTransaction => ({ id: description, accountId: 'usd', description, amount, date: '2026-11-07', pending: false, ...extra })
const now = new Date(2026, 10, 7, 10)

test('categories are conservative local suggestions and a person always wins', () => {
  assert.deepEqual(transactionCategory(row('STARBUCKS STORE 502')), { id: 'dining', source: 'suggestion' })
  assert.deepEqual(transactionCategory(row('Starbucks refund', 12)), { id: 'uncategorized', source: 'unclassified' })
  for (const text of ['Amazon Marketplace', 'Walmart', 'ACH PAYMENT', 'ZELLE PAYMENT', 'VENMO', 'MICHELLE', 'Transferencia de ejemplo', 'Internal transfer fee', 'Comisión por transferencia entre cuentas']) assert.equal(transactionCategory(row(text)).id, 'uncategorized')
  assert.equal(transactionCategory(row('Nómina', 2000)).id, 'income')
  assert.equal(transactionCategory(row('Transferencia entre mis cuentas')).id, 'transfer')
  assert.deepEqual(transactionCategory(row('Starbucks', -12, { category: 'education' })), { id: 'education', source: 'user' })
  assert.deepEqual(transactionCategory(row('Starbucks', -12, { category: 'uncategorized' })), { id: 'uncategorized', source: 'user' })
})

test('monthly ranges use booking days, including month/year boundaries and leap years', () => {
  assert.deepEqual(periodBounds('month', now), { start: '2026-11-01', end: '2026-11-07' })
  assert.deepEqual(periodBounds('previous', new Date(2026, 0, 2)), { start: '2025-12-01', end: '2025-12-31' })
  assert.deepEqual(periodBounds('previous', new Date(2024, 2, 10)), { start: '2024-02-01', end: '2024-02-29' })
  const rows = [row('first', -1, { date: '2026-11-01T00:00:00Z' }), row('prior', -1, { date: '2026-10-31' }), row('future', -1, { date: '2026-11-08' }), row('unknown', -1, { date: null })]
  assert.deepEqual(periodTransactions(rows, 'month', now).map(t => t.id), ['first'])
  assert.deepEqual(periodTransactions(rows, 'all', now).map(t => t.id), ['first', 'prior', 'unknown'])
  assert.deepEqual(periodBounds('90days', now), { start: '2026-08-10', end: '2026-11-07' })
})

test('real spending includes suggestions and unknowns while category charts include saved choices only', () => {
  const rows = [row('salary', 2000), row('Starbucks', -20), row('Unknown merchant', -30), row('internal transfer', -500), row('internal transfer', 500), row('Pending', -100, { pending: true }), row('Refund', 15), row('Bad', NaN)]
  const summary = financeSummary(rows)
  assert.equal(summary.incoming, 2015); assert.equal(summary.outgoing, 50)
  assert.equal(summary.pending, 1); assert.equal(summary.transfers, 2); assert.equal(summary.unclassified, 1)
  assert.deepEqual(summary.categories, [])
  assert.equal(summary.unorganized, 50); assert.equal(summary.toOrganize, 2); assert.equal(summary.organized, 0)
  assert.equal(financeSummary([row('Zelle payment', -100)]).outgoing, 100)
})

test('manual and automatic spending add up without presenting suggestions as completed work', () => {
  const summary = financeSummary([
    row('Library', -35, { category: 'education' }),
    row('Whole Foods', -90, { category: 'groceries', categorySource: 'automatic' }),
    row('Starbucks', -12),
    row('Unknown', -43),
    row('Keep unknown', -20, { category: 'uncategorized', categorySource: 'user' }),
    row('Pending groceries', -200, { pending: true, category: 'groceries', categorySource: 'automatic' }),
    row('Own accounts', -500, { category: 'transfer', categorySource: 'automatic' }),
  ])
  assert.deepEqual(summary.categories, [{ id: 'groceries', amount: 90, count: 1 }, { id: 'education', amount: 35, count: 1 }])
  assert.equal(summary.outgoing, 200)
  assert.equal(summary.organized, 125); assert.equal(summary.unorganized, 75); assert.equal(summary.toOrganize, 3)
  assert.equal(summary.organized + summary.unorganized, summary.outgoing)
  assert.equal(summary.pending, 1); assert.equal(summary.transfers, 1)
  assert.deepEqual(transactionCategory(row('Auto', -20, { category: 'dining', categorySource: 'automatic' })), { id: 'dining', source: 'automatic' })
})

test('empty and all-pending snapshots never invent organized spending', () => {
  for (const rows of [[], [row('Pending', -12, { pending: true })], [row('Own account', -100, { category: 'transfer' })]]) {
    const summary = financeSummary(rows)
    assert.equal(summary.outgoing, 0); assert.equal(summary.organized, 0); assert.equal(summary.unorganized, 0)
    assert.deepEqual(summary.categories, [])
  }
})

test('category drill-through matches chart membership even when the same merchant has a hint and a manual unknown', () => {
  const rows = [
    row('Whole Foods automatic', -90, { category: 'groceries', categorySource: 'automatic' }),
    row('Whole Foods suggestion', -25),
    row('Whole Foods left unknown', -15, { category: 'uncategorized', categorySource: 'user' }),
    row('Whole Foods manual', -30, { category: 'groceries', categorySource: 'user' }),
    row('Whole Foods pending', -50, { category: 'groceries', pending: true }),
    row('Whole Foods refund', 10, { category: 'groceries' }),
    row('Whole Foods transfer', -500, { category: 'transfer' }),
  ]
  const represented = rows.filter(isOrganizedOutflow)
  assert.deepEqual(represented.map(row => row.id), ['Whole Foods automatic', 'Whole Foods manual'])
  assert.deepEqual(financeSummary(rows).categories, [{ id: 'groceries', amount: 120, count: 2 }])
  assert.equal(financeSummary(rows).outgoing, 160)
  assert.equal(financeSummary(rows).unorganized, 40)
})

test('chart buckets preserve real totals, skip undated rows and bound the chosen period', () => {
  const rows = [row('one', -10, { date: '2026-11-01' }), row('two', -20), row('income', 300), row('Pending', -100, { pending: true }), row('Transfer', -100, { category: 'transfer' }), row('Future', 500, { date: '2026-11-08' }), row('Old', -600, { date: '2026-10-31' }), row('Unknown', -25, { date: null })]
  const buckets = flowBuckets(rows, 'month', now)
  assert.equal(buckets.reduce((s, b) => s + b.incoming, 0), 300)
  assert.equal(buckets.reduce((s, b) => s + b.outgoing, 0), 30)
  assert.ok(buckets.length <= 12)
  assert.equal(buckets[0]!.start, '2026-11-01'); assert.equal(buckets.at(-1)!.end, '2026-11-07')
  assert.deepEqual(flowBuckets([], 'all', now), [])
})
