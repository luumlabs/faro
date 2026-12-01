import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import type { BankAccount, BankTransaction } from '../../shared/banking.ts'
import type { SpendCell, SpendHistory } from '../../shared/spend-history.ts'
import { aiBrands, aiDrawing, aiModel, bankAiCharges, isHistory, sumCounts } from '../src/finanzas/charts-ai.ts'
import { html, load } from './support/render.ts'

/*
 * «Tus IAs» (src/finanzas/charts-ai.ts, Ais.tsx; diseno-finanzas.md §5.1; critica.md §11.4 F4): what the models cost
 * this month, day by day and by provider, from the spending ledger. Nothing paints a 0 where it is not known: a call
 * with no price counts as a call and gets an open ring; her plan and her Mac say «en tu plan» and «servidor propio». What
 * the bank charged AI providers goes beside it, in its own currency, never added in. Invented data only.
 */

type Comp = (p: Record<string, unknown>) => ReactNode
const TODAY = '2026-11-16'
const STANDS = { 'api/store.ts': `export const useStore = (pick) => (pick ? pick({ conn: 'offline', providers: [] }) : {}); export const api = () => ({ get: async () => ({}) })` }
const es = (await load<{ AisView: Comp }>('src/finanzas/Ais.tsx', STANDS)).AisView
process.env.FARO_LANG = 'en'
const en = (await load<{ AisView: Comp }>('src/finanzas/Ais.tsx', STANDS)).AisView
delete process.env.FARO_LANG

const cell = (day: string, provider: string, o: Partial<SpendCell> = {}): SpendCell => ({ day, provider, spentUsd: 0, heldUsd: 0, calls: 1, unknownCalls: 0, planCalls: 0, localCalls: 0, aloneUsd: 0, aloneCalls: 0, ...o })
const history: SpendHistory = {
  from: '2026-11-01',
  to: TODAY,
  cells: [
    cell('2026-11-02', 'anthropic', { spentUsd: 0.4, calls: 20, aloneUsd: 0.1, aloneCalls: 4 }),
    cell('2026-11-02', 'openai', { spentUsd: 0.1, calls: 3 }),
    cell('2026-11-03', 'deepseek', { spentUsd: 0, calls: 2, unknownCalls: 2, heldUsd: 0.04 }),
    cell('2026-11-04', 'anthropic', { spentUsd: 3.3, calls: 60 }),
    cell('2026-11-04', 'chatgpt', { calls: 9, planCalls: 9 }),
    cell('2026-11-05', 'local', { calls: 4, localCalls: 4, aloneCalls: 4 }),
    cell('2026-11-05', 'anthropic', { spentUsd: 0.2, calls: 7 }),
    // Last month and a day still to come never enter this month.
    cell('2026-10-30', 'anthropic', { spentUsd: 9, calls: 90 }),
    cell('2026-11-20', 'anthropic', { spentUsd: 9, calls: 90 }),
  ],
  models: [],
  agents: [],
  caps: { dailyUsd: 3, monthlyUsd: 60, aloneDailyUsd: 2 },
}
const names = { anthropic: 'Anthropic', openai: 'OpenAI', deepseek: 'DeepSeek', chatgpt: 'ChatGPT', local: 'Modelo local' }

test('the month in the ledger: each day of the month, each provider, the most spent first; nothing unknown is a 0', () => {
  const m = aiModel(history, TODAY)
  assert.equal(m.month, '2026-11')
  assert.equal(m.days.length, 30)
  assert.ok(m.days.filter((d) => d.day > TODAY).every((d) => d.future && d.calls === 0))
  assert.deepEqual(m.lines.map((l) => l.provider), ['anthropic', 'openai', 'chatgpt', 'local', 'deepseek'], 'by money, then by calls')
  const anthropic = m.lines[0]!
  assert.equal(anthropic.provider, 'anthropic')
  assert.equal(Math.round(anthropic.spent * 100), 390, 'only this month, to today')
  assert.equal(anthropic.bar, 1)
  const deepseek = m.lines.find((l) => l.provider === 'deepseek')!
  assert.equal(deepseek.spent, 0)
  assert.equal(deepseek.unknown, 2, 'two calls without a price: counted, never as money')
  assert.equal(deepseek.bar, 0, 'and no stroke of ink for them')
  assert.equal(m.lines.find((l) => l.provider === 'chatgpt')!.plan, 9)
  assert.equal(m.lines.find((l) => l.provider === 'local')!.local, 4)
  assert.equal(Math.round(m.total.spent * 100), 400)
  assert.equal(Math.round(m.total.alone * 100), 10)
  assert.equal(m.total.calls, 105)
  assert.equal(m.cap, 3)
  assert.equal(Math.round(m.top * 1000), Math.round(3.3 * 1.12 * 1000))
  // Exact: the same money added in another order is the same figure.
  assert.equal(sumCounts([m.days[1]!, m.days[3]!]).spent, sumCounts([m.days[3]!, m.days[1]!]).spent)
  assert.equal(isHistory(history), true)
  assert.equal(isHistory({}), false)
  assert.equal(isHistory(null), false)
})

test('the bars: one a day, an open ring over a day with calls of unknown price, a provider chosen keeps its part in ink and the rest goes to sand', () => {
  const m = aiModel(history, TODAY)
  const frame = { W: 600, H: 120, plot: { l: 0, t: 14, r: 0, b: 18 } }
  const all = aiDrawing(m, frame, null)
  assert.equal(all.bars.length, 30)
  assert.ok(all.bars[3]!.ink && !all.bars[3]!.sand)
  assert.ok(all.bars[2]!.ring, 'the 3rd: calls without a price')
  assert.equal(all.bars[2]!.ink, '', 'and no bar: never a painted zero')
  assert.equal(all.bars[1]!.ring, null)
  assert.ok(all.cap && !all.cap.pinned, 'the daily cap is under the top: drawn at its height')
  for (const b of all.bars) assert.doesNotMatch(b.ink + b.sand, /[Aa]/)
  const openai = aiDrawing(m, frame, 'openai')
  assert.ok(openai.bars[1]!.ink && openai.bars[1]!.sand, 'its part in ink, the rest of the day in sand')
  assert.equal(openai.bars[3]!.ink, '')
  assert.ok(openai.bars[3]!.sand)
  // A cap far above the days: at the top, with its angle.
  const low = aiModel({ ...history, caps: { ...history.caps, dailyUsd: 50 } }, TODAY)
  assert.equal(aiDrawing(low, frame, null).cap!.pinned, true)
})

test('what the bank charged AI providers this month: by the brand of who charged, in its own currency, pending and other months left out', () => {
  const accounts: BankAccount[] = [
    { id: 'eur', provider: 'enablebanking', institution: 'Caja Brisa', name: 'Tarjeta', currency: 'EUR', balance: -10, balanceAt: null },
    { id: 'usd', provider: 'simplefin', institution: 'Harborlight Bank', name: 'Checking', currency: 'USD', balance: 100, balanceAt: null },
  ]
  const row = (id: string, accountId: string, date: string, amount: number, description: string, extra: Partial<BankTransaction> = {}): BankTransaction => ({ id, accountId, date, amount, description, pending: false, category: 'other', categorySource: 'user', ...extra })
  const rows = [
    row('1', 'eur', '2026-11-04', -21.78, 'ANTHROPIC* CLAUDE PRO'),
    row('2', 'usd', '2026-11-02T14:00:00Z', -20, 'OPENAI *CHATGPT SUBSCR'),
    row('3', 'usd', '2026-11-10', -5.5, 'OPENAI API'),
    row('4', 'eur', '2026-10-04', -21.78, 'ANTHROPIC* CLAUDE PRO'),
    row('5', 'eur', '2026-11-12', -21.78, 'ANTHROPIC* CLAUDE PRO', { pending: true }),
    row('6', 'eur', '2026-11-12', -40, 'MERCADONA'),
    row('7', 'usd', '2026-11-13', 20, 'OPENAI REFUND'),
  ]
  const brands = aiBrands([
    { id: 'anthropic', label: 'Anthropic' },
    { id: 'openai', label: 'OpenAI' },
    { id: 'chatgpt', label: 'ChatGPT' },
    { id: 'local', label: 'Modelo local' },
  ])
  assert.equal(brands.get('anthropic'), 'anthropic')
  assert.equal(brands.has('ollama'), false, 'a model on her Mac is not a company the bank pays')
  const out = bankAiCharges(rows, accounts, TODAY, brands)
  assert.deepEqual(out, [
    { currency: 'EUR', amount: 21.78, providers: ['anthropic'] },
    { currency: 'USD', amount: 25.5, providers: ['chatgpt', 'openai'] },
  ])
  assert.deepEqual(bankAiCharges(rows, accounts, TODAY, new Map()), [], 'with no providers known, nothing is claimed')
})

const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|\bhref=/
const bank = [{ currency: 'EUR', amount: 21.78, providers: ['anthropic'] }]

test('«Tus IAs», rendered: a line per provider, «en tu plan» and «servidor propio» instead of 0, the calls without a price said, the bank beside it', () => {
  const out = html(createElement(es as never, { history, bank, names, today: TODAY, width: 592 }))
  assert.match(out, /<h2 id="fz-ais" class="bt-label">Tus IAs<\/h2>/)
  assert.equal(out.match(/<button type="button" class="fz-line" aria-pressed="false">/g)?.length, 5)
  assert.match(out, /Anthropic<\/span><span class="fz-num">3,90\sUS\$<small><span class="fz-ai-sep"> · <\/span>0,10\sUS\$ por su cuenta<\/small>/)
  assert.match(out, /ChatGPT<\/span><span class="fz-num">en tu plan</)
  assert.match(out, /Modelo local<\/span><span class="fz-num">servidor propio</)
  assert.match(out, /DeepSeek<\/span><span class="fz-num">2 sin precio</)
  assert.doesNotMatch(out, /0,00\s(US)?\$/, 'never a zero for what is not money or not known')
  assert.match(out, /El banco: 21,78\s€ a Anthropic este mes\./)
  assert.match(out, /role="group"[^>]*aria-label="Tus IAs"/)
  assert.equal(out.match(/class="fz-ai-ring"/g)?.length, 1)
  assert.match(out, /3,00\sUS\$ al día/, 'the daily cap, with its figure')
  assert.match(out, /class="fz-reading-label">noviembre, hasta hoy</)
  assert.doesNotMatch(out, /\bfilter=|<filter/)
  assert.doesNotMatch(out, SAFE)
  // Nothing in the ledger and nothing from the bank: no section at all.
  assert.equal(html(createElement(es as never, { history: { ...history, cells: [] }, bank: [], names, today: TODAY, width: 592 })), '')
  // Only the bank: its sentence, without a chart.
  const only = html(createElement(es as never, { history: { ...history, cells: [] }, bank, names, today: TODAY, width: 592 }))
  assert.match(only, /El banco/)
  assert.doesNotMatch(only, /fz-ai-days/)
})

test('a call still under way, or cut off after it was sent, has no cost yet: never a 0, «coste por saber» and its ring', () => {
  // The ledger sets money aside for it (heldUsd) and knows no cost and no «unknown» yet: it may have been charged.
  const held: SpendHistory = {
    ...history,
    cells: [
      cell('2026-11-10', 'anthropic', { spentUsd: 0.42, calls: 12 }),
      cell('2026-11-12', 'openrouter', { calls: 2, heldUsd: 0.03 }),
      cell('2026-11-13', 'anthropic', { spentUsd: 0.2, calls: 3, heldUsd: 0.05 }),
    ],
  }
  const m = aiModel(held, TODAY)
  assert.equal(m.lines.find((l) => l.provider === 'openrouter')!.held, 0.03)
  assert.equal(Math.round(m.total.held * 100), 8)
  const bars = aiDrawing(m, { W: 600, H: 120, plot: { l: 0, t: 14, r: 0, b: 18 } }, null).bars
  assert.ok(bars[11]!.ring && bars[12]!.ring, 'an open ring over each day with a cost not known yet')
  assert.equal(bars[11]!.ink, '', 'and no bar: never a painted zero')
  assert.equal(bars[9]!.ring, null)
  const out = html(createElement(es as never, { history: held, bank: [], names: { ...names, openrouter: 'OpenRouter' }, today: TODAY, width: 592 }))
  assert.match(out, /OpenRouter<\/span><span class="fz-num">coste por saber</)
  assert.match(out, /Anthropic<\/span><span class="fz-num">0,62\sUS\$<small><span class="fz-ai-sep"> · <\/span>coste por saber<\/small>/)
  assert.doesNotMatch(out, /[>\s]0(,00)?\s(US)?\$/, 'no «0 $» anywhere')
  assert.match(out, /class="fz-reading-num">0<small>,62<\/small>\sUS\$<\/span><span class="fz-reading-more">coste por saber</)
  assert.equal(out.match(/class="fz-ai-ring"/g)?.length, 2)
  const english = html(createElement(en as never, { history: held, bank: [], names: { ...names, openrouter: 'OpenRouter' }, today: TODAY, width: 592 }))
  assert.match(english, /OpenRouter<\/span><span class="fz-num">cost not known yet</)
  assert.doesNotMatch(english, /\$0(\.00)?(?=<\/|\s|·)/, 'no «$0» anywhere')
})

test('dollars are written one way in «Tus IAs»: the ledger, the cap and the bank as the rest of Finanzas writes them', () => {
  const usd = [{ currency: 'USD', amount: 20, providers: ['chatgpt'] }]
  const out = html(createElement(es as never, { history, bank: usd, names, today: TODAY, width: 592 }))
  assert.match(out, /El banco: 20,00\sUS\$ a ChatGPT este mes\./)
  const written = [...out.matchAll(/[\d.,]+\s(US)?\$/g)].map((m) => m[0])
  assert.ok(written.length >= 4, written.join(' | '))
  assert.deepEqual(written.filter((w) => !/US\$$/.test(w)), [], 'never «$» beside «US$»')
  const english = html(createElement(en as never, { history, bank: usd, names, today: TODAY, width: 592 }))
  assert.match(english, /The bank: \$20\.00 to ChatGPT this month\./)
  assert.match(english, /\$3\.90/)
})

test('«Tus IAs» in English: on your plan, self-hosted, without a price, and not a word of Spanish', () => {
  const out = html(createElement(en as never, { history, bank, names: { ...names, local: 'Local model' }, today: TODAY, width: 592 }))
  assert.match(out, />Your AIs</)
  assert.match(out, /on your plan/)
  assert.match(out, /self-hosted/)
  assert.match(out, /2 without a price/)
  assert.match(out, /on its own/)
  assert.match(out, /The bank: €21\.78 to Anthropic this month\./)
  const words = [...out.matchAll(/>([^<>]+)</g), ...out.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]!).join(' ')
  for (const spanish of [/\bsin precio\b/, /\btu plan\b/, /\bbanco\b/, /\bhasta hoy\b/, /\bal día\b/, /\bpor su cuenta\b/]) assert.doesNotMatch(words, spanish)
})
