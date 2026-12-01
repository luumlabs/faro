// Finanzas, what counts and how it adds up (shared/finance-sums.ts, src/finanzas/facts.ts): one rule for every sum,
// exact sums that do not depend on their order, day keys that never slip an hour, and the days and months of one
// currency from one pass, without ever mixing currencies or counting what is pending, a transfer or not here yet.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { transactionCategory } from '../../shared/banking-categories.ts'
import type { BankCategory, BankTransaction } from '../../shared/banking.ts'
import { addDays, addMonths, classifier, classify, daysBetween, daysIn, Exact, firstDay, isDayKey, isMonthKey, lastDay, monthOf, transactionDay, type Movement } from '../../shared/finance-sums.ts'
import { between, factsFor, MAX_MONTHS, tallyOf, tallyRows, type Facts, type Tally } from '../src/finanzas/facts.ts'
import { latestFirst, rowsInCurrency } from '../src/finanzas/model.ts'
import { financeSummary, isOrganizedOutflow, transactionDay as screenDay } from '../src/views/finance-data.ts'
import { ACCOUNTS, inventedBank, seeded } from './support/finanzas-datos.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

const row = (id: string, amount = -20, extra: Partial<BankTransaction> = {}): BankTransaction => ({ id, accountId: 'eur-main', description: id, amount, date: '2026-11-07', pending: false, ...extra })
const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} ≠ ${b}`)

/** financeSummary as it was before shared/finance-sums.ts (57bffaac), word for word: the refactor must not change what it says. */
function summaryBefore(rows: BankTransaction[]) {
  const categories = new Map<BankCategory, { id: BankCategory; amount: number; count: number }>()
  let incoming = 0, outgoing = 0, pending = 0, transfers = 0, unclassified = 0, toOrganize = 0, unorganized = 0
  const organizedBefore = (r: BankTransaction) => {
    const choice = transactionCategory(r)
    return Number.isFinite(r.amount) && r.amount < 0 && !r.pending && choice.id !== 'transfer' && choice.id !== 'uncategorized' && (choice.source === 'user' || choice.source === 'automatic')
  }
  for (const r of rows) {
    if (!Number.isFinite(r.amount)) continue
    if (r.pending) { pending++; continue }
    const category = transactionCategory(r)
    if (category.id === 'transfer') { transfers++; continue }
    if (r.amount > 0) incoming += r.amount
    if (r.amount >= 0) continue
    outgoing -= r.amount
    if (category.id === 'uncategorized') unclassified++
    if (!organizedBefore(r)) { toOrganize++; unorganized -= r.amount; continue }
    const total = categories.get(category.id) ?? { id: category.id, amount: 0, count: 0 }
    total.amount -= r.amount; total.count++
    categories.set(category.id, total)
  }
  return { summary: { incoming, outgoing, pending, transfers, unclassified, toOrganize, unorganized, organized: outgoing - unorganized, categories: [...categories.values()].sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id)) }, organizedBefore }
}

test('classify says what each movement is, in the order of the rules, with the amount always positive', () => {
  const cases: [BankTransaction, Movement][] = [
    [row('nan', Number.NaN), { kind: 'skip', why: 'broken' }],
    [row('inf', Number.POSITIVE_INFINITY), { kind: 'skip', why: 'broken' }],
    [row('broken and pending', Number.NaN, { pending: true }), { kind: 'skip', why: 'broken' }],
    [row('pending', -10, { pending: true, category: 'transfer' }), { kind: 'skip', why: 'pending' }],
    [row('Transferencia entre mis cuentas', -500), { kind: 'skip', why: 'transfer' }],
    [row('saved transfer', 0, { category: 'transfer' }), { kind: 'skip', why: 'transfer' }],
    [row('zero', 0), { kind: 'skip', why: 'zero' }],
    [row('minus zero', -0), { kind: 'skip', why: 'zero' }],
    [row('refund', 15, { category: 'shopping', categorySource: 'automatic' }), { kind: 'in', amount: 15 }],
    [row('Nómina', 2000.5), { kind: 'in', amount: 2000.5 }],
    [row('mine', -12.34, { category: 'dining', categorySource: 'user' }), { kind: 'out', amount: 12.34, category: 'dining', hint: null }],
    [row('Faro', -9, { category: 'groceries', categorySource: 'automatic' }), { kind: 'out', amount: 9, category: 'groceries', hint: null }],
    [row('old choice', -9, { category: 'education' }), { kind: 'out', amount: 9, category: 'education', hint: null }],
    [row('STARBUCKS STORE 502', -4.5), { kind: 'out', amount: 4.5, category: null, hint: 'dining' }],
    [row('Unknown merchant', -30), { kind: 'out', amount: 30, category: null, hint: null }],
    [row('Keep unknown', -20, { category: 'uncategorized', categorySource: 'user' }), { kind: 'out', amount: 20, category: null, hint: null }],
    [row('PAGO TARJETA CREDITO', -300), { kind: 'out', amount: 300, category: null, hint: null }],
  ]
  for (const [r, is] of cases) assert.deepEqual(classify(r), is, r.id)
  // One pass looks at a description once per direction: the same text going in and out still gets its own answer.
  const both = ['STARBUCKS STORE 502', 'NOMINA ESTUDIO NORTE SL', 'Transferencia entre mis cuentas', 'Unknown merchant'].flatMap((d) => [row(d, 4.5), row(d, -4.5), row(d, 0), row(d, -2, { category: 'home' })])
  for (const order of [both, [...both].reverse()]) {
    const pass = classifier()
    for (const r of order) assert.deepEqual(pass(r), classify(r), `${r.description} ${r.amount}`)
  }
  assert.equal(financeSummary([row('STARBUCKS STORE 502', 4.5), row('STARBUCKS STORE 502', -4.5)]).unclassified, 0, 'the outflow keeps its hint after a refund with the same text')
})

test('the summary says exactly what it said before, and «organized» is still exactly what classify calls organized', () => {
  // Every case of finance.test.ts, then thousands of invented ones (whole amounts: the old float sums were exact there).
  const fixed = [row('salary', 2000), row('Starbucks', -20), row('Unknown merchant', -30), row('internal transfer', -500), row('internal transfer', 500), row('Pending', -100, { pending: true }), row('Refund', 15), row('Bad', Number.NaN), row('Library', -35, { category: 'education' }), row('Whole Foods', -90, { category: 'groceries', categorySource: 'automatic' }), row('Keep unknown', -20, { category: 'uncategorized', categorySource: 'user' }), row('Own accounts', -500, { category: 'transfer', categorySource: 'automatic' }), row('Zelle payment', -100), row('Whole Foods refund', 10, { category: 'groceries' })]
  const invented = inventedBank(3, '2026-11-16', 120).rows.map((r) => ({ ...r, amount: Number.isFinite(r.amount) ? Math.round(r.amount) : r.amount }))
  for (const rows of [fixed, invented, invented.slice(0, 7), []]) {
    const { summary, organizedBefore } = summaryBefore(rows)
    assert.deepEqual(financeSummary(rows), summary)
    for (const r of rows) {
      assert.equal(isOrganizedOutflow(r), organizedBefore(r), r.description)
      const is = classify(r)
      assert.equal(is.kind === 'out' && is.category !== null, organizedBefore(r))
    }
  }
  // With cents the same, but exact: never further than float noise from the old figures.
  const cents = inventedBank(4).rows
  const { summary } = summaryBefore(cents)
  const now = financeSummary(cents)
  for (const key of ['incoming', 'outgoing', 'unorganized', 'organized'] as const) close(now[key], summary[key], key)
  assert.deepEqual([now.pending, now.transfers, now.unclassified, now.toOrganize], [summary.pending, summary.transfers, summary.unclassified, summary.toOrganize])
})

test('exact sums: the same amounts give the same figure in any order or grouping, and a half stays a half', () => {
  // In this order a float sum gives 146.49999999999997: a line would say «146 €» and a chart of the same rows «147 €».
  const amounts = [52.78, 5.64, 81.85, 6.23]
  assert.equal(amounts.reduce((s, a) => s + a, 0), 146.49999999999997, 'the trap is real')
  assert.equal(amounts.reduce((s, a) => s.add(a), new Exact()).value, 146.5)
  assert.equal(financeSummary(amounts.map((a, i) => row(`r${i}`, -a, { category: 'dining', categorySource: 'user' }))).outgoing, 146.5)
  const r = seeded(9)
  for (let round = 0; round < 300; round++) {
    const list = Array.from({ length: r.int(1, 60) }, () => (r.chance(0.2) ? 1 : -1) * r.int(1, 2_000_000) / (r.chance(0.1) ? 1000 : 100))
    const all = list.reduce((s, a) => s.add(a), new Exact()).value
    const shuffled = [...list].sort(() => r.next() - 0.5)
    assert.equal(shuffled.reduce((s, a) => s.add(a), new Exact()).value, all)
    // Grouped into totals, the totals added again: the same figure (a total is safe to add again below 2^31 units).
    const cut = r.int(0, list.length)
    const groups = [list.slice(0, cut), list.slice(cut)].map((g) => g.reduce((s, a) => s.add(a), new Exact()).value)
    assert.equal(groups.reduce((s, a) => s.add(a), new Exact()).value, all)
    close(all, list.reduce((s, a) => s + a, 0), 'near the float sum')
  }
  assert.equal(new Exact().value, 0)
  assert.equal(new Exact().add(12.5).add(-0.7).value, 11.8)
  assert.equal(new Exact().add(-0.1).add(-0.2).value, -0.3)
  assert.equal(new Exact().add(0.1234567).value, new Exact().add(0.123457).value, 'more than six decimals: the nearest millionth')
  assert.equal(new Exact().add(1_000_000_000.25).add(2_000_000_000.5).value, 3_000_000_000.75)
})

test('day keys: arithmetic on the key itself, the same in every time zone, across both DST changes', () => {
  const zone = process.env.TZ
  const naive = (day: string, n: number) => {
    const d = new Date(day)
    d.setDate(d.getDate() + n)
    return d.toISOString().slice(0, 10)
  }
  let naiveSlipped = false
  const offsets: Record<string, number> = {}
  try {
    for (const tz of ['UTC', 'Europe/Madrid', 'America/New_York', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Australia/Lord_Howe']) {
      process.env.TZ = tz
      offsets[tz] = new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset()
      // Spring forward and fall back, in Europe (29 Mar, 25 Oct 2026) and in the US (8 Mar, 1 Nov 2026).
      assert.equal(addDays('2026-03-28', 1), '2026-03-29', tz)
      assert.equal(addDays('2026-03-29', 1), '2026-03-30', tz)
      assert.equal(addDays('2026-03-27', 3), '2026-03-30', tz)
      assert.equal(addDays('2026-10-24', 2), '2026-10-26', tz)
      assert.equal(addDays('2026-03-07', 2), '2026-03-09', tz)
      assert.equal(addDays('2026-10-31', 2), '2026-11-02', tz)
      assert.equal(addDays('2026-03-30', -2), '2026-03-28', tz)
      assert.equal(addDays('2026-11-02', -2), '2026-10-31', tz)
      assert.equal(daysBetween('2026-03-01', '2026-04-01'), 31, tz)
      assert.equal(daysBetween('2026-10-01', '2026-11-01'), 31, tz)
      assert.equal(daysBetween('2026-11-01', '2026-10-01'), -31, tz)
      for (let i = -400; i <= 400; i += 7) assert.equal(daysBetween('2026-06-15', addDays('2026-06-15', i)), i, `${tz} ${i}`)
      for (const [day, n] of [['2026-03-28', 1], ['2026-10-24', 2], ['2026-11-01', 1], ['2026-03-07', 2]] as const) if (naive(day, n) !== addDays(day, n)) naiveSlipped = true
    }
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
  assert.deepEqual([offsets.UTC, offsets['Europe/Madrid'], offsets['America/New_York'], offsets['Pacific/Kiritimati']], [0, -60, 300, -840], 'the zone really changed under the test')
  assert.ok(naiveSlipped, 'and a version in local time would slip a day somewhere')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(addDays('2024-02-28', 1), '2024-02-29')
  assert.equal(addDays('2026-02-28', 1), '2026-03-01')
  assert.equal(addDays('2026-11-16', -89), '2026-08-19')
  assert.deepEqual([daysIn('2024-02'), daysIn('2026-02'), daysIn('2100-02'), daysIn('2000-02'), daysIn('2026-04'), daysIn('2026-12')], [29, 28, 28, 29, 30, 31])
  assert.deepEqual([addMonths('2026-01', -1), addMonths('2026-11', 2), addMonths('2026-05', -17), addMonths('2026-11', 0)], ['2025-12', '2027-01', '2024-12', '2026-11'])
  assert.deepEqual([monthOf('2026-11-07'), firstDay('2026-02'), lastDay('2026-02'), lastDay('2024-02'), lastDay('2026-12')], ['2026-11', '2026-02-01', '2026-02-28', '2024-02-29', '2026-12-31'])
  assert.ok(isDayKey('2026-11-07') && isDayKey('2024-02-29'))
  for (const bad of ['2026-02-30', '2026-11-31', '2026-13-01', '2026-11-7', '2026-11-07T00:00:00Z', '', null, 20261107]) assert.ok(!isDayKey(bad), String(bad))
  assert.ok(isMonthKey('2026-11') && !isMonthKey('2026-13') && !isMonthKey('2026-00') && !isMonthKey('2026-1') && !isMonthKey(undefined))
  // The day of a movement is the same code on the screen and in the sums.
  assert.equal(screenDay, transactionDay)
  assert.deepEqual(['2026-11-07T23:30:00-05:00', '2026-11-07', 'ayer', '', null].map((v) => transactionDay(v)), ['2026-11-07', '2026-11-07', null, null, null])
})

/** Σ byCategory + loose = out, and the counts are whole and coherent. */
function adds(t: Tally, what: string) {
  close(Object.values(t.byCategory).reduce((s, a) => s.add(a!), new Exact()).add(t.loose).value, t.out, `${what}: categories and loose make what went out`)
  assert.ok(t.outCount <= t.count && Number.isInteger(t.count) && Number.isInteger(t.outCount), what)
  for (const amount of Object.values(t.byCategory)) assert.ok(amount! > 0, what)
  if (t.outCount === 0) assert.equal(t.out, 0, what)
}

/** What the facts should say, worked out the slow way: every row of the currency, one by one. */
function slow(rows: BankTransaction[], currency: string, today: string, from: string, to: string) {
  const mine = rowsInCurrency(rows, ACCOUNTS, currency).filter((r) => {
    const day = transactionDay(r.date)
    return day !== null && day >= from && day <= to && day <= today
  })
  return tallyRows(mine)
}

test('the facts of a currency: days and months that add up, the same figures as adding the rows one by one', () => {
  const today = '2026-11-16'
  const { rows, accounts } = inventedBank(1, today, 260)
  for (const currency of ['EUR', 'USD']) {
    const facts = factsFor(rows, accounts, currency, today)
    assert.equal(facts.currency, currency)
    // Currencies never mix: every dated row is of an account in this currency, and nothing after today.
    const ids = new Set(accounts.filter((a) => a.currency === currency).map((a) => a.id))
    assert.ok(facts.dated.every((e) => ids.has(e.row.accountId) && e.day <= today))
    assert.ok(!facts.dated.some((e) => e.row.accountId === 'gone'))
    // All of them, pending and transfers too, in the order of the list.
    const expected = latestFirst(rowsInCurrency(rows, accounts, currency).filter((r) => { const d = transactionDay(r.date); return d !== null && d <= today }))
    assert.deepEqual(facts.dated.map((e) => e.row.id), expected.map((r) => r.id))
    assert.ok(facts.dated.some((e) => e.is.kind === 'skip' && e.is.why === 'pending') && facts.dated.some((e) => e.is.kind === 'skip' && e.is.why === 'transfer'))
    assert.deepEqual(facts.covered, { from: expected.at(-1)!.date!.slice(0, 10), to: expected[0]!.date!.slice(0, 10) })
    // The server sends them newest first (nothing to sort); in any order the list is latestFirst's and the sums the same.
    for (const order of [latestFirst(rows), [...latestFirst(rows)].reverse()]) {
      const again = factsFor(order, accounts, currency, today)
      const mine = rowsInCurrency(order, accounts, currency).filter((r) => { const d = transactionDay(r.date); return d !== null && d <= today })
      assert.deepEqual(again.dated.map((e) => e.row.id), latestFirst(mine).map((r) => r.id))
      assert.deepEqual([again.covered, [...again.days], again.months], [facts.covered, [...facts.days], facts.months])
    }

    // Days: ascending, only those with something that counts, each exactly the slow sum.
    const keys = [...facts.days.keys()]
    assert.deepEqual(keys, [...keys].sort())
    for (const [day, tally] of facts.days) {
      assert.ok(tally.count > 0, day)
      assert.deepEqual(tally, slow(rows, currency, today, day, day), day)
      assert.deepEqual(tallyOf(facts, day, day), tally, day)
      adds(tally, day)
    }

    // Months: at most seven, in order, up to this one; the same as the slow sum and as their days added again.
    assert.ok(facts.months.length === MAX_MONTHS, `${currency}: 260 days reach back more than seven months`)
    assert.equal(facts.months.at(-1)!.month, '2026-11')
    assert.deepEqual(facts.months.map((m) => m.month), Array.from({ length: MAX_MONTHS }, (_, i) => addMonths('2026-11', i - MAX_MONTHS + 1)))
    for (const m of facts.months) {
      const { month: _m, from, to, partial: _p, ...tally } = m
      assert.deepEqual(tally, slow(rows, currency, today, from, to), m.month)
      assert.deepEqual(tallyOf(facts, from, to), tally, m.month)
      const days = [...facts.days].filter(([d]) => monthOf(d) === m.month).map(([, t]) => t)
      assert.equal(days.reduce((s, t) => s.add(t.out), new Exact()).value, m.out, `${m.month}: the days add up to the month, to the last bit`)
      assert.equal(days.reduce((s, t) => s + t.count, 0), m.count)
      adds(m, m.month)
    }
    assert.deepEqual(facts.months.map((m) => m.partial), [null, null, null, null, null, null, 'today'])
    assert.deepEqual([facts.months.at(-1)!.from, facts.months.at(-1)!.to], ['2026-11-01', today])
    assert.deepEqual([facts.months[0]!.from, facts.months[0]!.to], ['2026-05-01', '2026-05-31'])
  }
})

test('months start where the data starts and say so; pending, transfers and what is not here yet never count', () => {
  const today = '2026-11-16'
  const rows = [
    row('first', -10, { date: '2026-09-18', category: 'dining', categorySource: 'user' }),
    row('pending', -500, { date: '2026-11-02', pending: true, category: 'dining' }),
    row('transfer', -900, { date: '2026-10-05', category: 'transfer' }),
    row('in', 2100, { date: '2026-10-28' }),
    row('tomorrow', -77, { date: '2026-11-17', category: 'dining', categorySource: 'user' }),
    row('loose', -8.5, { date: '2026-11-03' }),
    row('undated', -40, { date: null, category: 'dining' }),
    row('dollars', -60, { accountId: 'usd-main', date: '2026-11-03', category: 'dining' }),
  ]
  const facts = factsFor(rows, ACCOUNTS, 'EUR', today)
  assert.deepEqual(facts.covered, { from: '2026-09-18', to: '2026-11-03' }, 'pending and transfers are movements she has: they count for what is covered')
  assert.deepEqual(facts.months.map((m) => [m.month, m.from, m.to, m.partial, m.out, m.in, m.loose, m.count]), [
    ['2026-09', '2026-09-18', '2026-09-30', 'start', 10, 0, 0, 1],
    ['2026-10', '2026-10-01', '2026-10-31', null, 0, 2100, 0, 1],
    ['2026-11', '2026-11-01', today, 'today', 8.5, 0, 8.5, 1],
  ])
  assert.deepEqual([...facts.days.keys()], ['2026-09-18', '2026-10-28', '2026-11-03'], 'a day with only a transfer or a pending movement has nothing that counts')
  assert.ok(!facts.dated.some((e) => e.row.id === 'tomorrow' || e.row.id === 'undated' || e.row.id === 'dollars'))
  assert.deepEqual(facts.dated.map((e) => e.row.id), ['loose', 'pending', 'in', 'transfer', 'first'])
  // Connected this month: the month starts at its first movement and still goes up to today.
  const fresh = factsFor([row('a', -5, { date: '2026-11-05', category: 'dining' })], ACCOUNTS, 'EUR', today)
  assert.deepEqual(fresh.months.map((m) => [m.month, m.from, m.to, m.partial]), [['2026-11', '2026-11-05', today, 'start']])
  // Nothing of that currency: nothing to say.
  for (const empty of [factsFor(rows, ACCOUNTS, 'GBP', today), factsFor([], ACCOUNTS, 'EUR', today), factsFor([row('later', -5, { date: '2026-11-20' })], ACCOUNTS, 'EUR', today)]) {
    assert.deepEqual([empty.covered, empty.months, empty.days.size, empty.dated.length], [null, [], 0, 0])
    assert.deepEqual(tallyOf(empty, '2026-01-01', today), { out: 0, in: 0, loose: 0, count: 0, outCount: 0, byCategory: {} })
  }
})

test('between finds a stretch of days by halves and agrees with walking the whole list', () => {
  const today = '2026-11-16'
  const { rows, accounts } = inventedBank(2, today, 200)
  const facts: Facts = factsFor(rows, accounts, 'EUR', today)
  const r = seeded(5)
  for (let i = 0; i < 400; i++) {
    const a = addDays(today, -r.int(-5, 230))
    const b = addDays(a, r.int(-3, 60))
    const walked = facts.dated.filter((e) => e.day >= a && e.day <= b)
    assert.deepEqual(between(facts, a, b), walked, `${a}…${b}`)
  }
  assert.deepEqual(between(facts, today, addDays(today, -1)), [], 'an inverted stretch is empty')
  assert.equal(between(facts, '2000-01-01', '2100-01-01').length, facts.dated.length)
})

test('fast enough: forty thousand movements, the most the server keeps', () => {
  const big = inventedBank(6, '2026-11-16', 180, 160)
  const eur = rowsInCurrency(big.rows, big.accounts, 'EUR').length
  assert.ok(big.rows.length > 35_000 && eur > 25_000, `${big.rows.length} movements, ${eur} in euros`)
  factsFor(big.rows, big.accounts, 'EUR', '2026-11-16') // warm up, as a page that already drew once
  const t0 = cpuNow()
  const facts = factsFor(big.rows, big.accounts, 'EUR', '2026-11-16')
  const took = cpuNow() - t0
  // The budget is 15 ms on a Mac and 50 ms on an iPhone 12 (diseño de Finanzas §8); generous here, so CI never flakes.
  assert.ok(took < 250, `factsFor took ${took.toFixed(1)} ms`)
  const t1 = cpuNow()
  for (let i = 0; i < 100; i++) tallyOf(facts, addDays('2026-11-16', -i), '2026-11-16')
  assert.ok(cpuNow() - t1 < 250)
})

test('nothing of the sums touches the device or writes markup: it lives in memory and in text nodes', () => {
  for (const file of ['../../shared/finance-sums.ts', '../src/finanzas/facts.ts', '../src/finanzas/lens.ts', '../src/views/finance-data.ts', '../src/finanzas/model.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const banned of [/localStorage/, /sessionStorage/, /indexedDB/, /document\.cookie/, /dangerouslySetInnerHTML/, /innerHTML/, /foreignObject/, /<image/, /url\((?!#)/]) assert.doesNotMatch(source, banned, `${file}: ${banned}`)
  }
})
