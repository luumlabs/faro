import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import type { ModelUsageSnapshot } from '../../shared/model-usage.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { html, load } from './support/render.ts'

/*
 * What is left for the model she is talking to, in the chat's header (chat/ModelUsage.tsx), by behaviour:
 *   - the words it says per state, in Spanish and in English (usageWords, pure);
 *   - the lamp it lights (lampOf) and how high its light stands (art/lamp.ts, drawn by art/LampArt.tsx);
 *   - the sheet: opens with a click, closes with Escape (focus back), outside, a change of agent or a tap on
 *     «Cambiar de modelo»; refreshes; opens settings and the plan; draws a bar only when a real whole stands behind it;
 *   - the connected component: what it asks of /api/model-usage and when, and that nothing of another agent or of a
 *     late answer stays on screen.
 * No assertion reads a stylesheet or a source file.
 */

type View = (p: { snapshot: ModelUsageSnapshot | null; refreshing?: boolean; resetKey?: string; now?: Date; onRefresh?: () => void; onOpenSettings?: () => void }) => ReactNode
interface Words {
  short: string
  figure: string
  line: string
  notes: string[]
}
interface Lamp {
  state: 'lit' | 'level' | 'low' | 'out'
  level: number
}
interface Module {
  ModelUsageView: View
  ModelUsage: (p: { agentId?: string }) => ReactNode
  usageWords: (s: ModelUsageSnapshot, now?: Date) => Words
  lampOf: (s: ModelUsageSnapshot) => Lamp
  measuredRatio: (s: ModelUsageSnapshot) => number | null
}

const STANDS = {
  'api/platform.ts': `
    export const platform = 'web'
    export const haptic = async () => {}
    export const copyText = async () => true
    export const openExternal = async (url) => { (globalThis.__muOpened ??= []).push(url) }
  `,
  'api/store.ts': `
    export const useStore = (pick) => (pick ? pick({ conn: 'online', agents: [], versions: {}, connectionEpoch: 0 }) : {});
    export const api = () => ({ get: async () => null });
  `,
}

/** The component over a store that says what the test sets in `globalThis.__muStore` (and over the api it names). */
const CONNECTED = {
  ...STANDS,
  'api/store.ts': `
    import { useSyncExternalStore } from 'react';
    export const useStore = (pick) => useSyncExternalStore(globalThis.__muStore.subscribe, () => (pick ? pick(globalThis.__muStore.get()) : globalThis.__muStore.get()));
    export const api = () => ({ get: (path) => globalThis.__muStore.fetch(path) });
  `,
}

// Every module is loaded before the fake page exists: with a page, the interface takes the browser's language.
const es = await load<Module>('src/chat/ModelUsage.tsx', STANDS)
const connected = await load<Module>('src/chat/ModelUsage.tsx', CONNECTED)
process.env.FARO_LANG = 'en'
const en = await load<Module>('src/chat/ModelUsage.tsx', STANDS)
delete process.env.FARO_LANG
// The lamp's drawing (its strokes) lives beside its component, in art/lamp.ts.
const lampArt = await load<{ lampStrokes: (state: Lamp['state'], level?: number) => { d: string; fill: string | null }[] }>('src/art/lamp.ts')

const dom = installDom()
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

/** Local times, so that «today» and «tomorrow» mean the same wherever the test runs. */
const NOW = new Date(2026, 10, 22, 14, 0, 0)
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute, 0).toISOString()
const HOUR = 3_600_000

function snap(over: Partial<ModelUsageSnapshot> = {}): ModelUsageSnapshot {
  return {
    providerId: 'openrouter',
    providerLabel: 'OpenRouter',
    model: 'anthropic/claude-sonnet-4',
    modelLabel: 'Claude Sonnet 4',
    mode: 'api',
    tone: 'calm',
    balance: { remainingUsd: 8.42, totalUsd: 10, usedUsd: 1.58, currency: 'USD', source: 'provider', updatedAt: NOW.toISOString() },
    spend: { todayUsd: 0.42, monthUsd: 1.58, callsToday: 6, tokensToday: 18_400 },
    refreshedAt: NOW.toISOString(),
    ...over,
  }
}

/** The states the indicator tells apart. */
const STATES: Record<string, ModelUsageSnapshot> = {
  provider: snap(),
  low: snap({ tone: 'low', balance: { remainingUsd: 1.5, totalUsd: 10, usedUsd: 8.5, currency: 'USD', source: 'provider', updatedAt: NOW.toISOString() } }),
  empty: snap({ tone: 'exhausted', balance: { remainingUsd: 0, totalUsd: 10, usedUsd: 10, currency: 'USD', source: 'provider', updatedAt: NOW.toISOString() } }),
  noCredit: snap({ tone: 'exhausted', balance: undefined }),
  header: snap({ providerId: 'venice', providerLabel: 'Venice', balance: { remainingUsd: 6.75, currency: 'USD', source: 'header', updatedAt: NOW.toISOString() } }),
  other: snap({ balance: { remainingUsd: 0.4, currency: 'CNY', source: 'provider', updatedAt: NOW.toISOString() } }),
  cap: snap({
    providerId: 'openai',
    providerLabel: 'OpenAI',
    balance: { remainingUsd: 1.5, totalUsd: 10, usedUsd: 8.5, currency: 'USD', source: 'budget', updatedAt: NOW.toISOString() },
    tone: 'low',
    spend: { todayUsd: 8.5, monthUsd: 8.5, callsToday: 24, tokensToday: 120_000, capDailyUsd: 10, capUsd: 10, remainingCapUsd: 1.5, capPeriod: 'day' },
  }),
  capSpent: snap({
    providerId: 'openai',
    providerLabel: 'OpenAI',
    balance: { remainingUsd: 0, totalUsd: 10, usedUsd: 10, currency: 'USD', source: 'budget', updatedAt: NOW.toISOString() },
    tone: 'exhausted',
    spend: { todayUsd: 10, monthUsd: 10, callsToday: 30, tokensToday: 1, capMonthlyUsd: 10, capUsd: 10, remainingCapUsd: 0, capPeriod: 'month' },
  }),
  capAndBalance: snap({ spend: { todayUsd: 0.42, monthUsd: 1.58, callsToday: 6, tokensToday: 1, capDailyUsd: 3, capUsd: 3, remainingCapUsd: 2.58, capPeriod: 'day' } }),
  spendOnly: snap({ providerId: 'openai', providerLabel: 'OpenAI', balance: undefined }),
  unpricedOnly: snap({ providerId: 'groq', providerLabel: 'Groq', balance: undefined, spend: { todayUsd: 0, monthUsd: 0, callsToday: 3, tokensToday: 12_900, unknownCalls: 3 } }),
  unpricedAmongPriced: snap({ balance: undefined, spend: { todayUsd: 0.42, monthUsd: 1.58, callsToday: 6, tokensToday: 1, unknownCalls: 2 } }),
  headerLow: snap({ tone: 'low', providerId: 'venice', providerLabel: 'Venice', balance: { remainingUsd: 0.5, currency: 'USD', source: 'header', updatedAt: NOW.toISOString() } }),
  plan: snap({ providerId: 'chatgpt', providerLabel: 'ChatGPT', mode: 'subscription', balance: undefined, subscription: { callsToday: 18, calls7d: 94, tokensToday: 42_000, tokens7d: 210_000, manageUrl: 'https://chatgpt.com/#settings/Usage' }, spend: { todayUsd: 0, monthUsd: 0, callsToday: 18, tokensToday: 42_000 } }),
  planOut: snap({ providerId: 'chatgpt', providerLabel: 'ChatGPT', mode: 'subscription', tone: 'exhausted', balance: undefined, subscription: { callsToday: 18, calls7d: 94, tokensToday: 1, tokens7d: 1, limitReached: true, resetAt: at(22, 16, 30) } }),
  planOutTomorrow: snap({ providerId: 'chatgpt', providerLabel: 'ChatGPT', mode: 'subscription', tone: 'exhausted', balance: undefined, subscription: { callsToday: 4, calls7d: 4, tokensToday: 1, tokens7d: 1, limitReached: true, resetAt: at(23, 9, 0) } }),
  planOutNoTime: snap({ providerId: 'chatgpt', providerLabel: 'ChatGPT', mode: 'subscription', tone: 'exhausted', balance: undefined, subscription: { callsToday: 4, calls7d: 4, tokensToday: 1, tokens7d: 1, limitReached: true } }),
  local: snap({ providerId: 'local', providerLabel: 'Modelo local', model: 'llama3.2', modelLabel: 'llama3.2', mode: 'free', balance: undefined, spend: { todayUsd: 0, monthUsd: 0, callsToday: 3, tokensToday: 900 } }),
  free: snap({ model: 'deepseek/deepseek-chat:free', modelLabel: 'DeepSeek Free', mode: 'free', balance: undefined, spend: { todayUsd: 0, monthUsd: 0, callsToday: 0, tokensToday: 0 } }),
}

const say = (module: Module, name: string) => module.usageWords(STATES[name]!, NOW)

// ── What it says ─────────────────────────────────────────────────────────────────────────────────────────

test('words, in Spanish: a figure, a sentence that says what it is of, and what Faro has spent', () => {
  const words = (name: string) => say(es, name)

  const provider = words('provider')
  assert.match(provider.short, /^Quedan 8,42/)
  assert.equal(provider.figure, provider.short)
  assert.match(provider.line, /^de 10,00.* en OpenRouter\.$/)
  assert.deepEqual(provider.notes.length, 1)
  assert.match(provider.notes[0]!, /Hoy llevo gastados 0,42.* en 6 llamadas; este mes, 1,58/)

  assert.match(words('low').short, /^Quedan 1,50/)
  assert.match(words('low').line, /^de 10,00.* en OpenRouter\.$/, 'a low balance with a total says what it is of')
  assert.match(words('headerLow').line, /^Queda poco en tu cuenta de Venice: recarga pronto/, 'one with no total says that little is left')

  const empty = words('empty')
  assert.equal(empty.short, 'Sin saldo')
  assert.match(empty.line, /OpenRouter está a cero/)
  assert.match(words('noCredit').line, /OpenRouter está a cero/, 'a refused credit says it too, without inventing a figure')

  assert.match(words('header').line, /en tu cuenta de Venice\.$/, 'a balance with no total says only where it is')
  assert.match(words('other').short, /^Quedan 0,40/)
  assert.doesNotMatch(words('other').short, /\$/, 'another currency is never written as dollars')

  const cap = words('cap')
  assert.match(cap.short, /^Quedan 1,50/)
  assert.match(cap.line, /de los 10,00.* que me pusiste de tope para hoy\.$/)
  const capSpent = words('capSpent')
  assert.equal(capSpent.short, 'Tope alcanzado')
  assert.match(capSpent.line, /este mes ya gasté los 10,00/i)
  assert.match(words('capAndBalance').notes.join(' '), /De tu tope de hoy quedan 2,58.* de 3,00/, 'her cap is said next to the provider\'s balance')

  const spend = words('spendOnly')
  assert.match(spend.short, /^Hoy, 0,42/)
  assert.match(spend.line, /OpenAI no dice cuánto saldo te queda: esto es lo que llevo gastado\./)

  const unpriced = words('unpricedOnly')
  assert.equal(unpriced.figure, 'Precio desconocido', 'calls with no price are not «0,00 $»')
  assert.equal(unpriced.short, 'Hoy, 3 llamadas')
  assert.match(unpriced.line, /No sé lo que cobra Groq/)
  assert.doesNotMatch(unpriced.notes.join(' '), /gastad/)
  assert.match(words('unpricedAmongPriced').notes.join(' '), /2 llamadas de hoy no tienen precio conocido y no están en la cuenta/)


  const plan = words('plan')
  assert.equal(plan.short, 'En tu plan')
  assert.match(plan.line, /Va incluido en tu plan de ChatGPT\. ChatGPT no dice cuánto te queda/)
  assert.deepEqual(plan.notes, ['Hoy, 18 llamadas al modelo; 94 en siete días.'])
  assert.match(words('planOut').short, /^Sin cuota hasta las \d{1,2}:\d{2}$/)
  assert.match(words('planOut').line, /Has llegado al límite de tu plan de ChatGPT\. Vuelve a las \d{1,2}:\d{2}\./)
  assert.equal(words('planOutTomorrow').short, 'Sin cuota', 'a time that is another day is not squeezed into the header')
  assert.match(words('planOutTomorrow').line, /Vuelve el .+ a las \d{1,2}:\d{2}\./)
  assert.match(words('planOutNoTime').line, /ChatGPT no dice cuándo vuelve\./)

  assert.deepEqual({ short: words('local').short, figure: words('local').figure }, { short: 'Modelo local', figure: 'Modelo local' })
  assert.match(words('local').line, /usa el servidor de modelos que has configurado/)
  assert.equal(words('free').short, 'Gratis')
  assert.deepEqual(words('free').notes, [], 'a free model with no calls has nothing to count')
})

test('words, in English: the same states in the same order of ideas', () => {
  const words = (name: string) => say(en, name)
  assert.match(words('provider').short, /^\$8\.42 left$/)
  assert.match(words('provider').line, /^of \$10\.00 at OpenRouter\.$/)
  assert.match(words('provider').notes[0]!, /Today I have spent \$0\.42 on 6 calls; this month, \$1\.58\./)
  assert.equal(words('empty').short, 'No balance')
  assert.match(words('empty').line, /Your OpenRouter account is at zero/)
  assert.match(words('header').line, /in your Venice account\.$/)
  assert.equal(words('capSpent').short, 'Cap reached')
  assert.match(words('cap').line, /of the \$10\.00 cap you set me for today\./)
  assert.match(words('spendOnly').line, /OpenAI does not say how much balance you have left: this is what I have spent\./)
  assert.equal(words('unpricedOnly').figure, 'Unknown price')
  assert.equal(words('unpricedOnly').short, 'Today, 3 calls')
  assert.match(words('unpricedAmongPriced').notes.join(' '), /2 of today's calls have no known price and are not in the count/)
  assert.equal(words('plan').short, 'On your plan')
  assert.deepEqual(words('plan').notes, ['Today, 18 calls to the model; 94 in seven days.'])
  assert.match(words('planOut').short, /^Out of quota until \d{1,2}:\d{2}\s?(AM|PM)?$/i)
  assert.match(words('planOutNoTime').line, /ChatGPT does not say when it is back\./)
  assert.equal(words('local').short, 'Local model')
  assert.equal(words('free').short, 'Free')
})

test('a single call is said in the singular', () => {
  const one = snap({ balance: undefined, spend: { todayUsd: 0.1, monthUsd: 0.1, callsToday: 1, tokensToday: 10 } })
  assert.match(es.usageWords(one, NOW).notes[0]!, /Va 1 llamada;/)
  assert.match(en.usageWords(one, NOW).notes[0]!, /^1 call so far;/)
  assert.equal(es.usageWords(STATES.unpricedOnly!, NOW).short, 'Hoy, 3 llamadas')
  assert.equal(es.usageWords(snap({ balance: undefined, spend: { todayUsd: 0, monthUsd: 0, callsToday: 1, tokensToday: 9, unknownCalls: 1 } }), NOW).short, 'Hoy, 1 llamada')
})

test('a stale reading says how old its balance is, by the balance\'s own time and not by the time of the snapshot', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  const old = (updatedAt: number) => snap({ stale: true, refreshedAt: NOW.toISOString(), balance: { remainingUsd: 8.42, totalUsd: 10, currency: 'USD', source: 'provider', updatedAt: new Date(updatedAt).toISOString() } })
  assert.match(es.usageWords(old(NOW.getTime() - 3 * HOUR), NOW).notes.join(' '), /No pude leerlo ahora: es lo último que vi, hace 3 h\./)
  assert.match(en.usageWords(old(NOW.getTime() - 3 * HOUR), NOW).notes.join(' '), /I could not read it just now: this is the last I saw, 3 h ago\./)
  assert.match(es.usageWords(old(NOW.getTime() - 20 * 60_000), NOW).notes.join(' '), /hace 20 min/)
  assert.doesNotMatch(es.usageWords(snap(), NOW).notes.join(' '), /No pude leerlo/, 'a fresh reading says nothing of the kind')
})

// ── The lamp ─────────────────────────────────────────────────────────────────────────────────────────────

test('the lamp: out when exhausted, low in rose when little is left, at the level of what is left, and simply lit when nothing says how much', () => {
  const lamp = (name: string) => es.lampOf(STATES[name]!)
  assert.deepEqual(lamp('empty'), { state: 'out', level: 0 })
  assert.deepEqual(lamp('noCredit'), { state: 'out', level: 0 })
  assert.deepEqual(lamp('capSpent'), { state: 'out', level: 0 })
  assert.deepEqual(lamp('planOut'), { state: 'out', level: 0 })

  assert.equal(lamp('low').state, 'low')
  assert.equal(lamp('low').level, 0.15)
  assert.equal(lamp('cap').state, 'low')
  assert.equal(es.lampOf(snap({ tone: 'low', balance: undefined })).level, 0.14, 'low with nothing to measure it against still shows a little light')

  assert.equal(lamp('provider').state, 'level')
  assert.ok(Math.abs(lamp('provider').level - 0.842) < 1e-9)

  for (const name of ['header', 'other', 'spendOnly', 'unpricedOnly', 'plan', 'local', 'free']) assert.deepEqual(lamp(name), { state: 'lit', level: 1 }, `${name}: nothing says how much is left, so it is lit, not at a made-up level`)
})

test('the proportion is measured only against a real whole: her balance\'s total or her cap, and never for a plan, a free model or a spend', () => {
  const ratio = (name: string) => es.measuredRatio(STATES[name]!)
  assert.ok(Math.abs(ratio('provider')! - 0.842) < 1e-9)
  assert.equal(ratio('low'), 0.15)
  assert.equal(ratio('empty'), 0)
  assert.equal(ratio('cap'), 0.15)
  for (const name of ['header', 'other', 'spendOnly', 'unpricedOnly', 'noCredit', 'plan', 'planOut', 'local', 'free']) assert.equal(ratio(name), null, name)

  // Without a balance, her cap is the whole.
  const capOnly = snap({ balance: undefined, spend: { todayUsd: 1, monthUsd: 1, callsToday: 1, tokensToday: 1, capMonthlyUsd: 20, capPeriod: 'month', remainingCapUsd: 5 } })
  assert.equal(es.measuredRatio(capOnly), 0.25)
  assert.equal(es.measuredRatio(snap({ balance: { remainingUsd: 30, totalUsd: 10, currency: 'USD', source: 'provider', updatedAt: NOW.toISOString() } })), 1, 'never more than the whole')
})

test('the lamp draws its light as high as what is left, none when it is out, and is silent to a screen reader', () => {
  const surface = (state: Lamp['state'], level: number) => {
    const wash = lampArt.lampStrokes(state, level).find((s) => s.fill === 'light' || s.fill === 'rose')
    return wash ? Number(/^M-?[\d.]+ (-?[\d.]+)/.exec(wash.d)![1]) : undefined
  }
  const high = surface('level', 0.9)!
  const middle = surface('level', 0.5)!
  const little = surface('level', 0.1)!
  assert.ok(high < middle && middle < little, `the light's top goes down as it is spent (${high}, ${middle}, ${little})`)
  assert.ok(surface('lit', 1)! <= high, 'lit is full')
  assert.equal(surface('out', 0), undefined, 'out has no light')
  assert.ok(lampArt.lampStrokes('low', 0.14).some((s) => s.fill === 'rose'), 'low is rose, not the light of the others')
  assert.ok(!lampArt.lampStrokes('level', 0.5).some((s) => s.fill === 'rose'))

  const closed = html(createElement(es.ModelUsageView as never, { snapshot: STATES.provider }))
  assert.match(closed, /class="lamp-art mu-lamp" aria-hidden="true"/)
  assert.match(closed, /<svg[^>]*focusable="false"/)
})

// ── The header and its sheet ─────────────────────────────────────────────────────────────────────────────

async function mount(t: TestContext, node: ReactNode) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(node))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return { host, root }
}

const click = (el: FakeElement) => flushSync(() => void el.dispatchEvent(new FakeEvent('click', { bubbles: true })))
const trigger = (host: FakeElement) => host.querySelector('button[aria-haspopup]') as FakeElement
const sheet = (host: FakeElement) => host.querySelector('[role="dialog"]')

test('the header says the words of its state and names the model for a screen reader; nothing renders without a snapshot', () => {
  const closed = html(createElement(es.ModelUsageView as never, { snapshot: STATES.provider }))
  assert.match(closed, /Quedan 8,42/)
  assert.match(closed, /aria-label="El modelo con el que hablas: Claude Sonnet 4\. Quedan 8,42/)
  assert.match(closed, /aria-expanded="false"/)
  assert.doesNotMatch(closed, /role="dialog"/)
  assert.equal(html(createElement(es.ModelUsageView as never, { snapshot: null })), '')
  assert.equal(html(createElement(es.ModelUsageView as never, { snapshot: { ...STATES.provider!, providerId: '' } })), '')
  assert.match(html(createElement(en.ModelUsageView as never, { snapshot: STATES.planOut, now: NOW })), /Out of quota until/)
})

test('the sheet opens with a click and says the figure, what it is of, the notes and which model; Escape closes it and gives the focus back', async (t) => {
  const { host } = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES.provider, now: NOW }))
  const button = trigger(host)
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  assert.equal(sheet(host), null)

  click(button)
  await settle()
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  const dialog = sheet(host)!
  assert.ok(dialog)
  assert.equal(button.getAttribute('aria-controls'), dialog.id)
  const text = dialog.textContent ?? ''
  assert.match(text, /Quedan 8,42/)
  assert.match(text, /de 10,00.* en OpenRouter\./)
  assert.match(text, /Hoy llevo gastados 0,42/)
  assert.match(text, /Claude Sonnet 4/)
  assert.match(text, /· OpenRouter/)

  flushSync(() => void dom.document.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true })))
  await settle()
  assert.equal(sheet(host), null)
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  assert.equal(dom.document.activeElement, button, 'the focus goes back to where it was')

  // A click elsewhere closes it too; one inside does not.
  click(button)
  assert.ok(sheet(host))
  flushSync(() => void sheet(host)!.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true })))
  assert.ok(sheet(host), 'a press inside the sheet leaves it open')
  flushSync(() => void dom.document.body.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true })))
  await settle()
  assert.equal(sheet(host), null)
})

test('the sheet\'s buttons: «Volver a mirar» asks for a refresh and shows it busy, «Cambiar de modelo» closes and opens the settings', async (t) => {
  let refreshed = 0
  let settings = 0
  const { host, root } = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES.provider, onRefresh: () => refreshed++, onOpenSettings: () => settings++ }))
  click(trigger(host))
  const refresh = host.querySelector('[data-action="refresh"]') as FakeElement
  assert.equal(refresh.textContent, 'Volver a mirar')
  assert.equal(refresh.hasAttribute('disabled'), false)
  click(refresh)
  assert.equal(refreshed, 1)

  flushSync(() => root.render(createElement(es.ModelUsageView as never, { snapshot: STATES.provider, refreshing: true, onRefresh: () => refreshed++, onOpenSettings: () => settings++ })))
  const busy = host.querySelector('[data-action="refresh"]') as FakeElement
  assert.equal(busy.textContent, 'Mirando…')
  assert.equal(busy.hasAttribute('disabled'), true, 'one look at a time')
  assert.equal(busy.getAttribute('aria-busy'), 'true')

  click(host.querySelector('[data-action="settings"]') as FakeElement)
  assert.equal(settings, 1)
  assert.equal(sheet(host), null, 'opening the settings closes the sheet')
})

test('a plan has a link to its own usage page, opened outside; a balance has none', async (t) => {
  ;(globalThis as { __muOpened?: string[] }).__muOpened = []
  const { host } = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES.plan }))
  click(trigger(host))
  const plan = host.querySelector('[data-action="plan"]') as FakeElement
  assert.ok(plan)
  assert.match(plan.textContent ?? '', /Ver tu uso en ChatGPT/)
  click(plan)
  await settle()
  assert.deepEqual((globalThis as { __muOpened?: string[] }).__muOpened, ['https://chatgpt.com/#settings/Usage'])
  assert.equal(sheet(host), null)

  const other = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES.provider }))
  click(trigger(other.host))
  assert.equal(other.host.querySelector('[data-action="plan"]'), null)
})

test('a bar is drawn only when a real whole stands behind it, and it is as full as what is left', async (t) => {
  const barOf = async (name: string) => {
    const { host } = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES[name] }))
    click(trigger(host))
    const left = host.querySelector('.mu-bar-left') as FakeElement | null
    return left ? left.style.width : null
  }
  assert.equal(await barOf('provider'), '84%')
  assert.equal(await barOf('low'), '15%')
  assert.equal(await barOf('cap'), '15%')
  assert.equal(await barOf('empty'), '2%', 'nothing left still leaves a thread of paint, not a missing bar')
  for (const name of ['header', 'other', 'spendOnly', 'unpricedOnly', 'noCredit', 'plan', 'planOut', 'local', 'free']) {
    assert.equal(await barOf(name), null, `${name}: no whole, no bar`)
  }
})

test('a change of agent closes the sheet', async (t) => {
  const { host, root } = await mount(t, createElement(es.ModelUsageView as never, { snapshot: STATES.provider, resetKey: 'agt_a' }))
  click(trigger(host))
  assert.ok(sheet(host))
  flushSync(() => root.render(createElement(es.ModelUsageView as never, { snapshot: STATES.provider, resetKey: 'agt_b' })))
  await settle()
  assert.equal(sheet(host), null)
})

// ── The connected component ──────────────────────────────────────────────────────────────────────────────

test('connected: it asks /api/model-usage for its agent, again with refresh=1 on her tap, and «Cambiar de modelo» opens the model settings', async (t) => {
  const requests: string[] = []
  ;(globalThis as Record<string, unknown>).__muStore = {
    get: () => ({ conn: 'online', agents: [{ id: 'agt_1', role: 'main', provider: 'openrouter', model: 'anthropic/claude-sonnet-4' }], versions: { run: 1, providers: 0, budget: 0 }, connectionEpoch: 0 }),
    subscribe: () => () => {},
    fetch: async (path: string) => (requests.push(path), STATES.provider),
  }
  const dispatched: { type: string; detail: unknown }[] = []
  const win = (globalThis as { window: { dispatchEvent: (e: Event) => boolean } }).window
  const original = win.dispatchEvent.bind(win)
  win.dispatchEvent = (e: Event) => (dispatched.push({ type: e.type, detail: (e as CustomEvent).detail }), true)
  t.after(() => {
    win.dispatchEvent = original
  })

  const { host } = await mount(t, createElement(connected.ModelUsage as never, { agentId: 'agt_1' }))
  await settle()
  assert.deepEqual(requests, ['/api/model-usage?agentId=agt_1'])
  assert.match(trigger(host).textContent ?? '', /Quedan 8,42/)

  click(trigger(host))
  click(host.querySelector('[data-action="refresh"]') as FakeElement)
  await settle()
  assert.deepEqual(requests, ['/api/model-usage?agentId=agt_1', '/api/model-usage?agentId=agt_1&refresh=1'])

  click(host.querySelector('[data-action="settings"]') as FakeElement)
  assert.deepEqual(dispatched, [{ type: 'faro:open-settings', detail: { level: 'modelo' } }])
})

test('connected: another agent clears what was shown at once, and an answer that arrives late (the other agent\'s, or after the Mac went offline) is ignored', async (t) => {
  let answerA!: (v: ModelUsageSnapshot) => void
  let answerB!: (v: ModelUsageSnapshot) => void
  let conn: 'online' | 'offline' = 'online'
  const listeners = new Set<() => void>()
  ;(globalThis as Record<string, unknown>).__muStore = {
    get: () => ({
      conn,
      agents: [
        { id: 'agt_a', role: 'main', provider: 'openrouter', model: 'anthropic/claude-sonnet-4' },
        { id: 'agt_b', role: 'specialist', provider: 'deepseek', model: 'deepseek-flash' },
      ],
      versions: { run: 0, providers: 0, budget: 0 },
      connectionEpoch: 0,
    }),
    subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
    fetch: (path: string) => (path.includes('agt_a') ? new Promise<ModelUsageSnapshot>((r) => (answerA = r)) : new Promise<ModelUsageSnapshot>((r) => (answerB = r))),
  }
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })

  flushSync(() => root.render(createElement(connected.ModelUsage as never, { agentId: 'agt_a' })))
  answerA(STATES.provider!)
  await settle()
  assert.match(trigger(host).textContent ?? '', /8,42/)
  click(trigger(host))
  assert.ok(sheet(host))

  flushSync(() => root.render(createElement(connected.ModelUsage as never, { agentId: 'agt_b' })))
  await settle()
  assert.equal(sheet(host), null, 'the sheet of the other agent closes')
  assert.equal(host.querySelector('button[aria-haspopup]'), null, 'and nothing of its balance stays while the new one loads')

  conn = 'offline'
  flushSync(() => listeners.forEach((fn) => fn()))
  answerB(snap({ providerId: 'deepseek', providerLabel: 'DeepSeek', balance: { remainingUsd: 12.5, currency: 'USD', source: 'provider', updatedAt: NOW.toISOString() } }))
  await settle()
  assert.equal(host.querySelector('button[aria-haspopup]'), null, 'an answer that arrives after the connection went is not shown')
})
