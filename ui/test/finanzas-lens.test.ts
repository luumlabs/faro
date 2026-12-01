// Finanzas, the lens (src/finanzas/lens.ts): one currency, one time and one category for the whole page. Touching
// again lets go, a currency keeps the rest, each cross takes away only its facet; and above all, what the list shows
// under a chart always adds up to the very figure the chart and its line show.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BankCategory, BankTransaction } from '../../shared/banking.ts'
import { addDays, addMonths, Exact, monthOf, transactionDay } from '../../shared/finance-sums.ts'
import { factsFor, tallyOf, tallyRows, type Facts } from '../src/finanzas/facts.ts'
import { beforeCovered, foldedIn, isFiltering, lensReducer, lensRows, lensTally, periodSpan, plainLens, spanDays, type Focus, type Lens, type Span } from '../src/finanzas/lens.ts'
import { latestFirst, rowsInCurrency, spendLines, type SpendPeriod } from '../src/finanzas/model.ts'
import { money, roundMoney } from '../src/finanzas/money.ts'
import { dateKey, periodBounds, periodTransactions } from '../src/views/finance-data.ts'
import { ACCOUNTS, inventedBank, seeded } from './support/finanzas-datos.ts'

const TODAY = '2026-11-16'

test('the lens: touching the same thing again lets go, a currency keeps the rest, a cross takes away only its facet', () => {
  const nov: Span = { kind: 'month', from: '2026-11', to: '2026-11' }
  let lens = plainLens('EUR')
  assert.deepEqual(lens, { currency: 'EUR', span: null, focus: null })
  assert.ok(!isFiltering(lens))
  lens = lensReducer(lens, { type: 'span', span: nov })
  assert.deepEqual(lens.span, nov)
  assert.ok(isFiltering(lens))
  lens = lensReducer(lens, { type: 'focus', focus: 'dining' })
  assert.deepEqual([lens.span, lens.focus], [nov, 'dining'])
  // Another currency: the time and the category stay.
  lens = lensReducer(lens, { type: 'currency', currency: 'USD' })
  assert.deepEqual(lens, { currency: 'USD', span: nov, focus: 'dining' })
  // The same again lets go of that facet only.
  assert.deepEqual(lensReducer(lens, { type: 'span', span: { ...nov } }), { currency: 'USD', span: null, focus: 'dining' })
  assert.deepEqual(lensReducer(lens, { type: 'focus', focus: 'dining' }), { currency: 'USD', span: nov, focus: null })
  assert.deepEqual(lensReducer(lens, { type: 'focus', focus: 'loose' }).focus, 'loose')
  assert.deepEqual(lensReducer(lens, { type: 'clear', facet: 'span' }), { currency: 'USD', span: null, focus: 'dining' })
  assert.deepEqual(lensReducer(lens, { type: 'clear', facet: 'focus' }), { currency: 'USD', span: nov, focus: null })
  // A stretch drawn right to left is straightened, and then the same stretch either way lets go.
  const drawn = lensReducer(plainLens('EUR'), { type: 'span', span: { kind: 'days', from: '2026-11-17', to: '2026-11-03' } })
  assert.deepEqual(drawn.span, { kind: 'days', from: '2026-11-03', to: '2026-11-17' })
  assert.equal(lensReducer(drawn, { type: 'span', span: { kind: 'days', from: '2026-11-03', to: '2026-11-17' } }).span, null)
  // A month and the days of that month are different things: one replaces the other.
  assert.deepEqual(lensReducer(lensReducer(plainLens('EUR'), { type: 'span', span: nov }), { type: 'span', span: { kind: 'days', from: '2026-11-01', to: '2026-11-30' } }).span, { kind: 'days', from: '2026-11-01', to: '2026-11-30' })
  // The currency vanished from the data: back to the usual, in another.
  assert.deepEqual(lensReducer(lens, { type: 'reset', currency: 'EUR' }), plainLens('EUR'))
  // Nothing changes: the very same lens, so the page is not drawn again.
  const same = lensReducer(plainLens('EUR'), { type: 'span', span: nov })
  for (const action of [{ type: 'currency', currency: 'EUR' }, { type: 'clear', facet: 'focus' }, { type: 'span', span: { kind: 'days', from: '2026-02-30', to: '2026-03-02' } }, { type: 'span', span: { kind: 'month', from: '2026-13', to: '2026-13' } }] as const) assert.equal(lensReducer(same, action), same, JSON.stringify(action))
  const plain = plainLens('EUR')
  assert.equal(lensReducer(plain, { type: 'reset', currency: 'EUR' }), plain)
})

test('the days of a time: up to today, this month when nothing is chosen, and the three words of today exactly', () => {
  assert.deepEqual(spanDays(null, TODAY), { from: '2026-11-01', to: TODAY })
  assert.deepEqual(spanDays({ kind: 'month', from: '2026-09', to: '2026-10' }, TODAY), { from: '2026-09-01', to: '2026-10-31' })
  assert.deepEqual(spanDays({ kind: 'month', from: '2026-11', to: '2026-11' }, TODAY), { from: '2026-11-01', to: TODAY })
  assert.deepEqual(spanDays({ kind: 'month', from: '2024-02', to: '2024-02' }, TODAY), { from: '2024-02-01', to: '2024-02-29' })
  assert.deepEqual(spanDays({ kind: 'days', from: '2026-11-03', to: '2026-11-30' }, TODAY), { from: '2026-11-03', to: TODAY })
  const later = spanDays({ kind: 'month', from: '2026-12', to: '2026-12' }, TODAY)
  assert.ok(later.from > later.to, 'a time that has not come yet is empty')
  // «Este mes · El anterior · 90 días» said as a lens are the very days periodBounds gives, on any day of the year.
  for (let i = 0; i < 800; i += 3) {
    const now = new Date(2023, 11, 20 + i, 10)
    const today = dateKey(now)
    for (const period of ['month', 'previous', '90days'] as const satisfies readonly SpendPeriod[]) {
      const { start, end } = periodBounds(period, now)
      assert.deepEqual(spanDays(periodSpan(period, today), today), { from: start, to: end }, `${period} on ${today}`)
    }
  }
})

/** Σ of what went out in a list, with the rules of the sums: what the list under the chart would say. */
const outOf = (rows: BankTransaction[]) => tallyRows(rows).out

/** The lines of «En qué se fue» for these days in this currency, as Spending works them out today. */
const linesFor = (rows: BankTransaction[], currency: string, from: string, to: string) =>
  spendLines(rowsInCurrency(rows, ACCOUNTS, currency).filter((r) => { const d = transactionDay(r.date); return d !== null && d >= from && d <= to }))

/** For one time: every line, chosen as a focus, lists exactly the movements that make its figure. */
function agree(rows: BankTransaction[], facts: Facts, span: Span | null, what: string) {
  const { from, to } = spanDays(span, facts.today)
  const lines = linesFor(rows, facts.currency, from, to)
  const tally = tallyOf(facts, from, to)
  // Everything that went out: the lines' total, the chart's tally and the list with only time.
  const timeOnly: Lens = { currency: facts.currency, span: span ?? { kind: 'days', from, to }, focus: null }
  assert.equal(lines.total, tally.out, `${what}: total`)
  assert.equal(outOf(lensRows(rows, facts, timeOnly)), tally.out, `${what}: list with only time`)
  assert.deepEqual(lensTally(facts, timeOnly), tally, `${what}: lensTally`)
  for (const line of lines.lines) {
    const lens: Lens = { currency: facts.currency, span, focus: line.id }
    const list = lensRows(rows, facts, lens)
    const sum = outOf(list)
    const said = `${what} · ${line.id}`
    // The very same figure, to the last bit: the line, the list under it, the lens total and the chart's tally.
    assert.equal(sum, line.amount, `${said}: list = line`)
    assert.equal(lensTally(facts, lens)!.out, line.amount, `${said}: lens total = line`)
    assert.equal(list.length, line.count, `${said}: as many movements as the line counts`)
    assert.ok(list.every((r) => tallyRows([r]).outCount === 1), `${said}: only what went out`)
    const chart = line.id === 'loose' ? tally.loose : line.id === 'other' ? line.folded!.reduce((s, c) => s.add(tally.byCategory[c]!), new Exact()).value : tally.byCategory[line.id]!
    assert.equal(chart, line.amount, `${said}: chart = line`)
    assert.equal(roundMoney(sum, facts.currency), roundMoney(line.amount, facts.currency), said)
    assert.equal(money(sum, facts.currency), money(line.amount, facts.currency), said)
    if (line.id === 'other') assert.deepEqual(foldedIn(facts, span), line.folded, `${said}: «Otros» holds the same categories`)
    // In the order of the list.
    assert.deepEqual(list, latestFirst(list), said)
  }
  if (!lines.lines.some((l) => l.id === 'other')) assert.deepEqual(foldedIn(facts, span), [], `${what}: nothing folded`)
}

test('the list and the chart always add up: every month, stretch, category, «Otros» and «Sin ordenar»', () => {
  for (const seed of [1, 2, 3]) {
    const { rows } = inventedBank(seed, TODAY, 230, 6)
    for (const currency of ['EUR', 'USD']) {
      const facts = factsFor(rows, ACCOUNTS, currency, TODAY)
      let folded = 0
      // Every month of the chart, alone; the month's own tally is the chart's column.
      for (const m of facts.months) {
        const span: Span = { kind: 'month', from: m.month, to: m.month }
        agree(rows, facts, span, `${seed} ${currency} ${m.month}`)
        const { month: _m, from, to, partial: _p, ...column } = m
        assert.ok(from >= `${m.month}-01`)
        assert.deepEqual(spanDays(span, TODAY), { from: `${m.month}-01`, to })
        assert.deepEqual(tallyOf(facts, from, to), column, `${seed} ${currency} ${m.month}: the column is the month's tally`)
        if (linesFor(rows, currency, m.from, m.to).lines.some((l) => l.id === 'other')) folded++
      }
      assert.ok(folded > 0, `${seed} ${currency}: some month folds into «Otros»`)
      // Stretches of months, stretches of days, single days, and nothing chosen (this month).
      agree(rows, facts, { kind: 'month', from: facts.months[1]!.month, to: facts.months[4]!.month }, `${seed} ${currency} months`)
      agree(rows, facts, null, `${seed} ${currency} this month`)
      const r = seeded(seed * 31)
      for (let i = 0; i < 25; i++) {
        const from = addDays(TODAY, -r.int(0, 240))
        const to = addDays(from, r.int(0, 45))
        agree(rows, facts, { kind: 'days', from, to }, `${seed} ${currency} ${from}…${to}`)
      }
    }
  }
})

test('a half stays a half: the line, the chart and the list never round to different whole units', () => {
  // In this order a float sum gives 146.49999999999997 («146 €») though the movements make 146,50 («147 €»).
  const days = ['2026-11-03', '2026-11-02', '2026-11-05', '2026-11-04']
  const rows = [52.78, 5.64, 81.85, 6.23].map((a, i): BankTransaction => ({ id: `r${i}`, accountId: 'eur-main', description: 'Comida', amount: -a, date: days[i]!, pending: false, category: 'dining', categorySource: 'user' }))
  const facts = factsFor(rows, ACCOUNTS, 'EUR', TODAY)
  const lines = spendLines(periodTransactions(rows, 'month', new Date(2026, 10, 16, 12)))
  const lens: Lens = { currency: 'EUR', span: { kind: 'month', from: '2026-11', to: '2026-11' }, focus: 'dining' }
  const said = [lines.lines[0]!.amount, lines.total, facts.months.at(-1)!.byCategory.dining!, facts.months.at(-1)!.out, lensTally(facts, lens)!.out, outOf(lensRows(rows, facts, lens))]
  assert.deepEqual(said, Array(6).fill(146.5))
  assert.deepEqual(new Set(said.map((v) => roundMoney(v, 'EUR'))).size, 1)

  // «Otros» made of category totals, added in the order of the lines: a float sum would give 120.49999999999999.
  const big: BankCategory[] = ['groceries', 'dining', 'transport', 'home', 'utilities', 'health']
  const small: [BankCategory, number][] = [['shopping', 75.36], ['education', 43.9], ['other', 1.24]]
  const many = [...big.map((c, i): [BankCategory, number] => [c, 500 - i * 10]), ...small].map(([c, a], i): BankTransaction => ({ id: `o${i}`, accountId: 'eur-main', description: c, amount: -a, date: '2026-11-04', pending: false, category: c, categorySource: 'automatic' }))
  const otros = spendLines(many).lines.find((l) => l.id === 'other')!
  assert.deepEqual(otros.folded, ['shopping', 'education', 'other'])
  const otherLens: Lens = { currency: 'EUR', span: null, focus: 'other' }
  const manyFacts = factsFor(many, ACCOUNTS, 'EUR', TODAY)
  assert.deepEqual([otros.amount, lensTally(manyFacts, otherLens)!.out, outOf(lensRows(many, manyFacts, otherLens))], [120.5, 120.5, 120.5])
  assert.equal(roundMoney(otros.amount, 'EUR'), roundMoney(120.5, 'EUR'))
})

test('the list with the lens: all of it by default, this month for a category alone, those days for a time alone', () => {
  const { rows } = inventedBank(4, TODAY, 120, 5)
  const facts = factsFor(rows, ACCOUNTS, 'EUR', TODAY)
  // Nothing chosen: the list of always — every movement, of every currency, undated and later ones too.
  const all = lensRows(rows, facts, plainLens('EUR'))
  assert.deepEqual(all, latestFirst(rows))
  assert.ok(all.some((r) => r.accountId === 'usd-main') && all.some((r) => r.date === null) && all.some((r) => (transactionDay(r.date) ?? '') > TODAY))
  assert.equal(lensTally(facts, plainLens('EUR')), null)
  // A category and no time: this month's.
  const dining = lensRows(rows, facts, { currency: 'EUR', span: null, focus: 'dining' })
  assert.ok(dining.length > 0 && dining.every((r) => monthOf(transactionDay(r.date)!) === '2026-11' && transactionDay(r.date)! <= TODAY))
  // Only time: every movement of those days in that currency — income, transfers and pending too, never another currency.
  const from = '2026-10-01', to = '2026-10-31'
  const days = lensRows(rows, facts, { currency: 'EUR', span: { kind: 'days', from, to }, focus: null })
  const expected = latestFirst(rowsInCurrency(rows, ACCOUNTS, 'EUR').filter((r) => { const d = transactionDay(r.date); return d !== null && d >= from && d <= to }))
  assert.deepEqual(days, expected)
  assert.ok(days.some((r) => r.pending) && days.some((r) => r.amount > 0) && days.some((r) => r.description === 'Transferencia entre mis cuentas'))
  // The same lens in dollars lists dollars only, with the dollar figures.
  const usd = factsFor(rows, ACCOUNTS, 'USD', TODAY)
  const inUsd = lensRows(rows, usd, { currency: 'USD', span: { kind: 'days', from, to }, focus: null })
  assert.ok(inUsd.length > 0 && inUsd.every((r) => r.accountId === 'usd-main'))
  // Before what is kept: said, never an empty list without a word.
  assert.equal(beforeCovered(facts, { kind: 'days', from: addDays(facts.covered!.from, -3), to: facts.covered!.from }), facts.covered!.from)
  assert.equal(beforeCovered(facts, { kind: 'month', from: addMonths('2026-11', -1), to: '2026-11' }), null)
  assert.equal(beforeCovered(facts, null), null, 'nothing chosen: nothing to explain')
  assert.equal(beforeCovered(factsFor([], ACCOUNTS, 'EUR', TODAY), { kind: 'month', from: '2026-11', to: '2026-11' }), null)
  // A focus that has nothing in that time lists nothing, and says nothing went out.
  const nothing: Lens = { currency: 'EUR', span: { kind: 'days', from: '2026-11-20', to: '2026-11-25' }, focus: 'travel' as Focus }
  assert.deepEqual(lensRows(rows, facts, nothing), [])
  assert.deepEqual(lensTally(facts, nothing), { out: 0, in: 0, loose: 0, count: 0, outCount: 0, byCategory: {} })
})
