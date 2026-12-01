// Finanzas, the screen's own maths (src/finanzas/model.ts): currencies never mix, the month is compared like with
// like, the category list folds into a few lines that still add up, and a refresh is not mistaken for new data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BankAccount, BankConnection, BankTransaction } from '../../shared/banking.ts'
import type { BankingReviewStatus } from '../../shared/banking-review.ts'
import { balancesByCurrency, calmName, connectionBlocks, dropZeroCents, isIsoCurrency, latestFirst, monthPace, movementDate, reviewLine, rowsInCurrency, spendLines, splitCents, syncOutcome, unitName } from '../src/finanzas/model.ts'

const account = (id: string, extra: Partial<BankAccount> = {}): BankAccount => ({ id, provider: 'simplefin', institution: 'Harbor Trust Bank', name: id, currency: 'EUR', balance: 100, balanceAt: null, ...extra })
const row = (id: string, amount = -20, extra: Partial<BankTransaction> = {}): BankTransaction => ({ id, accountId: 'eur', description: id, amount, date: '2026-11-07', pending: false, ...extra })
const spent = (id: string, amount: number, category: BankTransaction['category'], extra: Partial<BankTransaction> = {}) => row(id, -amount, { category, categorySource: 'automatic', ...extra })
const now = new Date(2026, 10, 10, 10)

test('balances: one line per currency, never added together; the main one is where most accounts are', () => {
  const lines = balancesByCurrency([account('usd1', { currency: 'USD', balance: 50 }), account('eur1', { balance: 1000.5 }), account('card', { balance: -420.25 }), account('eur2', { balance: 0 }), account('bad', { balance: NaN })])
  assert.deepEqual(lines, [
    { currency: 'EUR', have: 1000.5, owe: 420.25, accounts: 3 },
    { currency: 'USD', have: 50, owe: 0, accounts: 1 },
  ])
  // A tie goes to a real currency before a provider's unit, then to the one that came first.
  assert.deepEqual(balancesByCurrency([account('miles', { currency: 'https://example.com/miles' }), account('usd', { currency: 'USD' }), account('gbp', { currency: 'GBP' })]).map((l) => l.currency), ['USD', 'GBP', 'https://example.com/miles'])
  assert.deepEqual(balancesByCurrency([]), [])
})

test('a movement belongs to its account’s currency; one without a known account is in no sum', () => {
  const accounts = [account('eur'), account('usd', { currency: 'USD' })]
  const rows = [row('a'), row('b', -5, { accountId: 'usd' }), row('c', -9, { accountId: 'gone' })]
  assert.deepEqual(rowsInCurrency(rows, accounts, 'EUR').map((r) => r.id), ['a'])
  assert.deepEqual(rowsInCurrency(rows, accounts, 'USD').map((r) => r.id), ['b'])
  assert.deepEqual(rowsInCurrency(rows, accounts, 'GBP'), [])
})

test('units that are not currencies get a short name, never a whole address', () => {
  assert.ok(isIsoCurrency('EUR') && isIsoCurrency('usd'))
  assert.ok(!isIsoCurrency('https://example.com/miles') && !isIsoCurrency('EURO') && !isIsoCurrency(''))
  assert.equal(unitName('https://www.example.com/units/flight-miles'), 'flight miles')
  assert.equal(unitName('https://www.example.com/'), 'example.com')
  assert.equal(unitName('POINTS'), 'POINTS')
  assert.equal(unitName('a-very-long-provider-unit-name'), 'a very long pro…')
  assert.equal(unitName('  '), '')
})

test('the month is compared with the previous one up to the same day, and only when there is something to compare', () => {
  const rows = [
    row('now1', -100, { date: '2026-11-03' }),
    row('now2', -50, { date: '2026-11-09' }),
    row('pending', -500, { date: '2026-11-09', pending: true }),
    row('own', -900, { date: '2026-11-05', category: 'transfer' }),
    row('salary', 2000, { date: '2026-11-01' }),
    row('before1', -160, { date: '2026-10-02' }),
    row('before2', -40, { date: '2026-10-10' }),
    row('later', -5000, { date: '2026-10-25' }),
  ]
  assert.deepEqual(monthPace(rows, now), { spent: 150, before: 200, pace: 'less' })
  const pace = (cur: number, prev: number) => monthPace([row('c', -cur, { date: '2026-11-02' }), row('p', -prev, { date: '2026-10-02' })], now).pace
  assert.equal(pace(100, 100), 'same')
  assert.equal(pace(105, 100), 'same')
  assert.equal(pace(60, 100), 'muchLess')
  assert.equal(pace(120, 100), 'more')
  assert.equal(pace(200, 100), 'muchMore')
  // No history that far back, nothing spent then, or nothing spent now: no comparison.
  assert.deepEqual(monthPace([row('c', -80, { date: '2026-11-02' })], now), { spent: 80, before: null, pace: 'none' })
  assert.deepEqual(monthPace([row('c', -80, { date: '2026-11-02' }), row('p', 300, { date: '2026-10-02' })], now), { spent: 80, before: 0, pace: 'none' })
  assert.equal(monthPace([row('p', -80, { date: '2026-10-02' })], now).pace, 'none')
  // The 31st against a 30-day month: the whole previous month, not a day that does not exist.
  assert.equal(monthPace([row('c', -10, { date: '2026-10-31' }), row('p', -10, { date: '2026-09-30' })], new Date(2026, 9, 31)).before, 10)
  assert.equal(monthPace([row('c', -10, { date: '2026-01-05' }), row('p', -30, { date: '2025-12-04' })], new Date(2026, 0, 6)).before, 30)
})

test('spending: at most seven lines, the small ones folded into «Otros» (always last), and the lines add up to the total', () => {
  const few = spendLines([spent('a', 90, 'groceries'), spent('b', 30, 'other'), spent('c', 45, 'dining'), row('hint only', -15), row('pending', -70, { pending: true }), spent('own', 500, 'transfer'), row('in', 800)])
  assert.deepEqual(few.lines.map((l) => [l.id, l.amount, l.count]), [['groceries', 90, 1], ['dining', 45, 1], ['other', 30, 1], ['loose', 15, 1]])
  assert.equal(few.total, 180)
  assert.equal(few.lines[0]!.bar, 1)
  assert.equal(few.lines[1]!.bar, 0.5)

  const cats = ['groceries', 'dining', 'transport', 'home', 'utilities', 'health', 'shopping', 'entertainment', 'education', 'travel'] as const
  const many = spendLines([...cats.map((c, i) => spent(c, 100 - i * 10, c)), spent('misc', 500, 'other')])
  assert.deepEqual(many.lines.map((l) => l.id), ['groceries', 'dining', 'transport', 'home', 'utilities', 'health', 'other'])
  // «Otros» = the category itself (500) + the four folded ones (40 + 30 + 20 + 10).
  assert.deepEqual([many.lines.at(-1)!.amount, many.lines.at(-1)!.count], [600, 5])
  assert.equal(many.lines.reduce((s, l) => s + l.amount, 0), many.total)
  assert.equal(many.lines.at(-1)!.bar, 1)

  const exact = spendLines(cats.slice(0, 7).map((c) => spent(c, 10, c)))
  assert.equal(exact.lines.length, 7)
  assert.ok(!exact.lines.some((l) => l.id === 'other'))
  assert.deepEqual(spendLines([]), { total: 0, lines: [] })
  assert.deepEqual(spendLines([row('p', -10, { pending: true }), spent('t', 5, 'transfer')]), { total: 0, lines: [] })
})

test('movements: newest first, undated last, the server’s order within a day', () => {
  const rows = [row('old', -1, { date: '2026-10-01' }), row('nodate', -1, { date: null }), row('new-a', -1, { date: '2026-11-09T08:00:00Z' }), row('new-b', -1, { date: '2026-11-09' }), row('junk', -1, { date: 'ayer' })]
  assert.deepEqual(latestFirst(rows).map((r) => r.id), ['new-a', 'new-b', 'old', 'nodate', 'junk'])
  assert.equal(rows[0]!.id, 'old', 'the source list is not reordered')
  const d = movementDate('2026-11-09')!
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate()], [2026, 10, 9], 'a date without a time stays on its day in any time zone')
  assert.equal(movementDate(null), null)
  assert.equal(movementDate('pronto'), null)
})

test('accounts hang from their connection; a connection with no accounts is still shown', () => {
  const connection = (provider: BankConnection['provider'], extra: Partial<BankConnection> = {}): BankConnection => ({ provider, connectedAt: '2026-11-01T00:00:00Z', syncedAt: null, attemptedAt: null, error: null, warnings: [], ...extra })
  const blocks = connectionBlocks([account('a'), account('b', { institution: 'HARBOR TRUST BANK' }), account('c', { institution: 'Santander' }), account('orphan', { provider: 'akahu' })], [connection('simplefin'), connection('pluggy', { error: 'El banco no contestó.' })])
  assert.deepEqual(blocks.map((b) => [b.provider, b.banks.map((g) => g.accounts.map((a) => a.id))]), [['simplefin', [['a', 'b'], ['c']]], ['pluggy', []], ['akahu', [['orphan']]]])
  assert.equal(blocks[1]!.connection?.error, 'El banco no contestó.')
  assert.equal(blocks[2]!.connection, null)

  const at = connection('simplefin', { attemptedAt: '2026-11-10T09:00:00Z', syncedAt: '2026-11-10T09:00:01Z' })
  assert.equal(syncOutcome(at, { ...at }), 'cached', 'the server answered without asking the bank')
  assert.equal(syncOutcome(at, { ...at, attemptedAt: '2026-11-10T10:00:00Z', syncedAt: '2026-11-10T10:00:02Z' }), 'fresh')
  assert.equal(syncOutcome(at, { ...at, attemptedAt: '2026-11-10T10:00:00Z', error: 'El banco no contestó.' }), 'failed')
  assert.equal(syncOutcome(connection('simplefin'), connection('simplefin', { attemptedAt: '2026-11-10T10:00:00Z' })), 'fresh')
  assert.equal(syncOutcome(at, undefined), 'failed')
})

test('what Faro says about the review: one line at most, and never «try again» when it cannot see or is switched off', () => {
  const review = (extra: Partial<BankingReviewStatus> = {}): BankingReviewStatus => ({ enabled: true, state: 'idle', total: 100, pending: 0, classified: 100, manualUncategorized: 0, unresolved: 0, questions: 0, updatedAt: null, reviewedAt: null, nextAttemptAt: null, conversationId: null, askId: null, reason: null, ...extra })
  const see = { asking: false, canSee: true }
  assert.deepEqual(reviewLine(undefined, see), { kind: 'none' })
  assert.deepEqual(reviewLine(review(), see), { kind: 'none' })
  assert.deepEqual(reviewLine(review({ pending: 23 }), see), { kind: 'loose', n: 23 })
  assert.deepEqual(reviewLine(review({ state: 'reviewing', pending: 23 }), see), { kind: 'working' })
  assert.deepEqual(reviewLine(review({ state: 'queued', pending: 23 }), { asking: true, canSee: false }), { kind: 'working' })
  assert.deepEqual(reviewLine(review({ state: 'error', pending: 4, reason: 'No terminó.' }), see), { kind: 'blocked', reason: 'No terminó.' })
  assert.deepEqual(reviewLine(review({ state: 'blocked', reason: null }), see), { kind: 'blocked', reason: null })
  // Switched off, or without permission to see the movements: it offers itself, and only if there is work.
  assert.deepEqual(reviewLine(review({ enabled: false, state: 'disabled', pending: 7, reason: 'Desactivada.' }), see), { kind: 'offer', n: 7, access: false })
  assert.deepEqual(reviewLine(review({ enabled: false, state: 'disabled', pending: 0 }), see), { kind: 'none' })
  assert.deepEqual(reviewLine(review({ state: 'blocked', pending: 7, reason: 'Necesita acceso.' }), { asking: false, canSee: false }), { kind: 'offer', n: 7, access: true })
  assert.deepEqual(reviewLine(review({ state: 'blocked', pending: 0, reason: 'Necesita acceso.' }), { asking: false, canSee: false }), { kind: 'none' })
  // A question on screen says it all; without it, the server's sentence (or the count).
  assert.deepEqual(reviewLine(review({ state: 'needs_input', pending: 3, askId: 'q', reason: 'Espera.' }), { asking: true, canSee: true }), { kind: 'none' })
  assert.deepEqual(reviewLine(review({ state: 'needs_input', pending: 3, reason: 'Espera.' }), see), { kind: 'blocked', reason: 'Espera.' })
  assert.deepEqual(reviewLine(review({ state: 'needs_input', pending: 3 }), see), { kind: 'loose', n: 3 })
})

test('figures: the cents can be set apart, and round amounts lose them', () => {
  assert.deepEqual(splitCents('12.340,25 €'), { whole: '12.340', cents: ',25', tail: ' €' })
  assert.deepEqual(splitCents('$12,340.25'), { whole: '$12,340', cents: '.25', tail: '' })
  assert.deepEqual(splitCents('-420,00 €'), { whole: '-420', cents: ',00', tail: ' €' })
  assert.deepEqual(splitCents('¥12,340'), { whole: '¥12,340', cents: '', tail: '' })
  assert.deepEqual(splitCents('1.240 €'), { whole: '1.240 €', cents: '', tail: '' })
  assert.deepEqual(splitCents('1.234,500 KWD'), { whole: '1.234,500 KWD', cents: '', tail: '' })
  assert.equal(dropZeroCents('1.240,00 €'), '1.240 €')
  assert.equal(dropZeroCents('$1,240.00'), '$1,240')
  assert.equal(dropZeroCents('1.240,50 €'), '1.240,50 €')
  assert.equal(dropZeroCents('¥1,240'), '¥1,240')
})

test('a name the bank shouts is said quietly; one that already has its case is left alone', () => {
  assert.equal(calmName('CAFE DEL PUERTO'), 'Cafe del Puerto')
  assert.equal(calmName('NOMINA ESTUDIO NORTE SL'), 'Nomina Estudio Norte SL')
  assert.equal(calmName('ZARA.COM'), 'Zara.com')
  assert.equal(calmName('UBER *TRIP'), 'Uber *Trip')
  assert.equal(calmName('MERCADONA 2231'), 'Mercadona 2231')
  assert.equal(calmName('IBERIA MAD-TFN'), 'Iberia Mad-TFN')
  assert.equal(calmName('PANADERÍA LA ÑORA'), 'Panadería la Ñora')
  assert.equal(calmName('  EL CORTE INGLES  '), 'El Corte Ingles', 'the first word keeps its capital, and the edges are trimmed')
  // Only the case changes: the same letters, digits and symbols, in the same order.
  for (const raw of ['COMPRA TPV 1234*5678 AMAZON.ES', 'TRANSF. A FAVOR DE ANA', 'PAGO BIZUM: LUIS']) assert.equal(calmName(raw).toUpperCase(), raw)
  // Already written by someone: untouched. And nothing with a case to change: untouched.
  for (const own of ['Café del Puerto', 'iCloud 50 GB', 'PayPal *SPOTIFY', '2231', '', '—']) assert.equal(calmName(own), own)
})
