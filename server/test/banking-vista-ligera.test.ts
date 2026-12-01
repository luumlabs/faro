import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Db } from '../src/db.ts'
import { Banking } from '../src/services/banking.ts'
import { BankAdapters } from '../src/services/banking-providers.ts'
import type { SecretStore } from '../src/secrets.ts'
import type { BankAccount, BankCategory, BankTransaction } from '../../shared/banking.ts'

/*
 * docs/visual/diseno-finanzas.md §4.7, phase 3: GET /api/banking is what her phone reads on every banking.updated.
 * Each movement goes without the review's record (its evidence, often a page's summary) and its version, which her
 * screen never reads (ui/src types it so: BankViewTransaction). The export keeps all of it, and so do the agents'
 * reads and the review. With 2.000 reviewed movements the view stays under 0,8 MB.
 */

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-vista-ligera-')), db = new Db(dir), values = new Map<string, string>()
  const secrets: SecretStore = { get: async (k) => values.get(k), set: async (k, v) => { values.set(k, v) }, delete: async (k) => { values.delete(k) } }
  const banking = new Banking(db, secrets, new BankAdapters(async () => ({ status: 500, body: '' })))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { db, banking }
}

const CATEGORIES: BankCategory[] = ['groceries', 'dining', 'transport', 'home', 'utilities', 'health', 'shopping', 'entertainment']
const MERCHANTS = ['MERCADONA', 'CAFETERIA LA PLAZA', 'RENFE VIAJEROS', 'IKEA', 'IBERDROLA CLIENTES', 'FARMACIA CENTRAL', 'EL CORTE INGLES', 'CINES YELMO']

/** A year of her movements, as an Enable Banking connection leaves them after the review: two thousand, each with its evidence. */
function seed(n = 2000) {
  const accounts: BankAccount[] = [
    { id: randomUUID(), provider: 'enablebanking', name: 'Cuenta corriente', institution: 'Banco de ejemplo', currency: 'EUR', balance: 3200.5, available: 3150, balanceAt: '2026-11-16T08:00:00.000Z' },
    { id: randomUUID(), provider: 'enablebanking', name: 'Tarjeta', institution: 'Banco de ejemplo', currency: 'EUR', balance: -420.1, balanceAt: '2026-11-16T08:00:00.000Z' },
  ]
  const transactions: BankTransaction[] = Array.from({ length: n }, (_, i) => {
    const merchant = MERCHANTS[i % MERCHANTS.length]!
    const day = new Date(Date.UTC(2026, 10, 16) - Math.floor(i / 11) * 86_400_000).toISOString()
    return {
      id: createHash('sha256').update(`tx-${i}`).digest('hex'),
      accountId: accounts[i % 2]!.id,
      date: day,
      amount: -Math.round(((i * 37) % 9000) + 120) / 100,
      description: `COMPRA TARJ. 5402 ${merchant} ${String(i % 97).padStart(2, '0')} VALENCIA ES`,
      pending: i < 4,
      category: CATEGORIES[i % CATEGORIES.length],
      categorySource: i % 5 ? 'automatic' : 'user',
      categoryVersion: randomUUID(),
      categoryReview: {
        agentId: 'agt_finanzas',
        at: '2026-11-16T08:00:00.000Z',
        operationId: `op:${randomUUID()}`,
        inputFingerprint: createHash('sha256').update(`fp-${i}`).digest('hex'),
        evidence: {
          kind: 'merchant',
          merchant,
          sourceUrl: `https://www.${merchant.toLowerCase().replace(/\s+/g, '')}.example/empresa/quienes-somos`,
          summary: `${merchant} es una empresa española que vende al público en tiendas físicas y en línea; su actividad principal, según su propia página, es la que corresponde a esta categoría, sin indicios de otros servicios.`,
          itemDetail: 'unknown',
        },
      },
    }
  })
  const history = Array.from({ length: 366 }, (_, i) => ({ date: new Date(Date.UTC(2025, 10, 16) + i * 86_400_000).toISOString().slice(0, 10), totals: { EUR: 2780.4 + i } }))
  return { accounts, transactions, history, categoryRules: [] }
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

test('the view leaves out each movement’s review record and version, and keeps everything else as it is', async (t) => {
  const { banking } = fixture(t)
  const data = seed(40)
  await (banking as any).write(data)
  const view = await banking.view()
  assert.equal(view.transactions.length, 40)
  for (const row of view.transactions) {
    assert.equal('categoryReview' in row, false)
    assert.equal('categoryVersion' in row, false)
  }
  const { categoryReview: _r, categoryVersion: _v, ...first } = data.transactions[0]!
  assert.deepEqual(view.transactions[0], first)
  assert.equal(view.transactions[1]!.categorySource, 'automatic', 'where a category came from stays: her screen marks the automatic ones')
  assert.deepEqual(view.accounts, data.accounts)
  assert.deepEqual(view.history, data.history)
})

test('what Faro keeps does not change: the export, the agents’ reads and the review still have the record', async (t) => {
  const { banking, db } = fixture(t)
  const data = seed(40)
  await (banking as any).write(data)
  const sealed = db.setting('banking.sealed', '')
  await banking.view()
  assert.equal(db.setting('banking.sealed', ''), sealed, 'reading the view never writes')
  const all = await banking.exportData()
  assert.ok('transactions' in all && all.transactions)
  assert.deepEqual(all.transactions.map((r) => [r.categoryReview, r.categoryVersion]), data.transactions.map((r) => [r.categoryReview, r.categoryVersion]))
  banking.setAccess('finance', 'transactions')
  const read = await banking.forAgent('finance', 'transactions')
  assert.deepEqual(read.transactions.map((r) => r.categoryReview), data.transactions.map((r) => r.categoryReview))
})

test('two thousand reviewed movements: the view is under 0,8 MB, where the full record weighs well over', async (t) => {
  const { banking } = fixture(t)
  const data = seed(2000)
  await (banking as any).write(data)
  const view = await banking.view()
  const size = bytes(view)
  assert.ok(size < 800_000, `the view is ${size} bytes`)
  const full = bytes({ ...view, transactions: data.transactions })
  assert.ok(full > 1_500_000, `the same movements with their record weigh ${full} bytes: the measure means something`)
})
