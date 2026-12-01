import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { CONTROLS, controlStrokes } from '../src/art/controls.ts'
import { OUTLINE, outlineStrokes, type OutlineName } from '../src/art/outline-art.ts'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { marginDate, trackItems } from '../src/components/chat/visual/read.ts'
import type { Chart, ComparisonChart, StepsChart, TimelineChart } from '../src/components/chat/visual/types.ts'
import es from '../src/i18n/es/index.ts'
import { FakeEvent, installDom, settle, type FakeElement } from './support/dom.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * Plans, lines of time, options side by side and tables (chat/Outline.tsx, art/outline-art.ts), by what is drawn of
 * them: a thread with a hand-drawn mark on it, the figures and the dates in the margin, the one thing under way carrying
 * the lamp, what is stuck saying so and why, a plus and a minus by pen, the verdict as a sentence. Invented content only.
 */

const NOW = new Date(2026, 10, 23)

/** What the device and the server are for a whole board (as in visual-titulos.test.ts): nothing happens. */
const STANDS = {
  'api/store.ts': `
    const S = { asks: [], messages: {}, agents: [], conn: 'online', versions: {}, settings: {}, approvals: [], running: {}, taskProgress: {}, handoffs: [], control: {}, codes: {}, frames: {}, focus: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({ get: async () => null, post: async () => ({}), on: () => () => {} })
    export const sendMessage = async () => true
    export const bump = () => {}
    export const toast = () => {}
  `,
  'api/asks.ts': `
    export class LooksSecret extends Error {}
    export const answerAsk = async () => undefined
    export const pendingNow = () => false
    export const ask = async () => undefined
  `,
}

type Pieces = {
  Track: (p: { chart: StepsChart | TimelineChart; locale: string; now?: Date }) => unknown
  Compare: (p: { chart: ComparisonChart; locale: string }) => unknown
  PlotContext: { Provider: unknown }
  IN_CHAT: object
}
const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }
const { Track, Compare, PlotContext, IN_CHAT } = await load<Pieces>('test/support/chat-outline.ts')
const { Visual } = await load<{ Visual: (p: { visual: unknown }) => unknown }>('src/chat/Visual.tsx', STANDS)
const dom = installDom()
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

async function draw(t: TestContext, element: unknown) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(element as never))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}
const track = (t: TestContext, chart: StepsChart | TimelineChart, now = NOW) => draw(t, createElement(Track as never, { chart, locale: 'es', now }))
const compare = (t: TestContext, chart: ComparisonChart) => draw(t, createElement(Compare as never, { chart, locale: 'es' }))
const text = (el: FakeElement | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
/** The mark of each stop, in order. */
const marks = (host: FakeElement) => host.querySelectorAll('li[data-state]').map((li) => li.querySelector('svg')?.getAttribute('data-mark'))
/** What stands in the margin of each stop. */
const margin = (host: FakeElement) => host.querySelectorAll('li[data-state]').map((li) => text(li.querySelector('.track-side')))
/** Where the model's words are not drawn as capitals: the classes that raise them are never on a piece of this family. */
const noCapitals = (host: FakeElement) => assert.equal(host.querySelectorAll('.source, .vis-kicker, .vis-heading').length, 0)

const PLAN: StepsChart = {
  type: 'steps',
  style: 'numbered',
  items: [
    { title: 'Pedir los días libres', detail: 'Marta ya lo aprobó', status: 'done' },
    { title: 'Comprar los vuelos', status: 'done' },
    { title: 'Pedir el permiso del Teide', detail: 'Tarda dos días', status: 'doing' },
    { title: 'Teleférico a las 9:00', status: 'todo' },
    { title: 'Confirmar la casa en La Laguna', detail: 'Espera la respuesta de Lucía', status: 'blocked' },
    { title: 'Hacer la maleta' },
  ],
}

// ── The margin: when, and in what number ────────────────────────────────────────────────────────────────────

test('a date in a margin is short: «20 nov», the year only when it is not this one, a month or a year with its year', () => {
  const date = (when: string) => ({ when, today: false, current: false, dated: true })
  assert.deepEqual(marginDate('2026-11-20', 'es', NOW), date('20 nov'))
  assert.deepEqual(marginDate('2027-01-15', 'es', NOW), date('15 ene 2027'))
  assert.deepEqual(marginDate('2025-12-03', 'es', NOW), date('3 dic 2025'))
  assert.deepEqual(marginDate('2026-03', 'es', NOW), date('mar 2026'))
  assert.deepEqual(marginDate('2027', 'es', NOW), date('2027'))
  // Anything that is not a date stays as it was written, and is not a date: it may wrap.
  for (const free of ['Semana 1', 'T2', 'Primavera', '']) assert.deepEqual(marginDate(free, 'es', NOW), { when: free, today: false, current: false, dated: false })
  assert.match(marginDate('2026-11-20', 'en-US', NOW).when, /Nov.*20|20.*Nov/)
})

test('today is told by the day itself: not another year\'s, not a month\'s, not the day before', () => {
  assert.equal(marginDate('2026-11-23', 'es', NOW).today, true)
  assert.equal(marginDate('2026-11-22', 'es', NOW).today, false)
  assert.equal(marginDate('2025-11-23', 'es', NOW).today, false)
  assert.equal(marginDate('2026-11', 'es', NOW).today, false, '«hoy» is only for the day')
  // …and at any hour of that day.
  assert.equal(marginDate('2026-11-23', 'es', new Date(2026, 10, 23, 23, 59)).today, true)
  assert.equal(marginDate('2026-11-23', 'es', new Date(2026, 10, 24, 0, 1)).today, false)
})

test('where she is on a line of months: the month it is, with its words; never another year\'s November, never a whole year', () => {
  assert.deepEqual(marginDate('2026-11', 'es', NOW), { when: 'nov 2026', today: false, current: true, dated: true })
  assert.equal(marginDate('2026-10', 'es', NOW).current, false)
  assert.equal(marginDate('2025-11', 'es', NOW).current, false, 'the same month of another year is not this one')
  assert.equal(marginDate('2026', 'es', NOW).current, false, 'a year is too wide a thing to say where she is in')
  // The day itself is where she is, and another day of this month is not.
  assert.equal(marginDate('2026-11-23', 'es', NOW).current, true)
  assert.equal(marginDate('2026-11-24', 'es', NOW).current, false)
  assert.equal(marginDate('Semana 1', 'es', NOW).current, false)
})

test('a step with nothing to say does not take a number from the one after it', () => {
  const items = trackItems({ type: 'steps', style: 'numbered', items: [{ title: 'Uno' }, { title: ' ' }, { title: 'Dos' }, null as never, { title: 'Tres' }] }, 'es', NOW)
  assert.deepEqual(items.map((i) => [i.mark, i.title]), [['1', 'Uno'], ['2', 'Dos'], ['3', 'Tres']])
})

// ── A plan ───────────────────────────────────────────────────────────────────────────────────────────────

test('a numbered plan: its figures hang in the margin, and each step wears the mark of what it is', async (t) => {
  const host = await track(t, PLAN)
  assert.deepEqual(margin(host), ['1', '2', '3', '4', '5', '6'])
  assert.deepEqual(marks(host), ['done', 'done', 'doing', 'todo', 'blocked', 'todo'], 'a step that says nothing, in a plan that says what is done, is still to do')
  assert.equal(host.querySelector('ol')?.getAttribute('data-side'), 'number')
  // Nothing is a stock icon or a badge: every drawing is a mark of this family, silent.
  const drawings = host.querySelectorAll('svg')
  assert.equal(drawings.length, 6)
  for (const svg of drawings) assert.ok(svg.getAttribute('class')?.split(' ').includes('ol-mark') && svg.getAttribute('aria-hidden') === 'true')
  noCapitals(host)
})

test('what is under way carries the lamp, and only that one: a quiet «ahora» in words, the light the only lamp of the piece', async (t) => {
  const host = await track(t, PLAN)
  const lamps = host.querySelectorAll('.ol-lamp')
  assert.equal(lamps.length, 1, 'one lamp in the whole piece')
  const doing = host.querySelector('li[data-state="doing"]')!
  assert.equal(doing.querySelectorAll('.ol-lamp').length, 1, 'and it is on the step under way')
  assert.equal(text(doing.querySelector('.track-now')), es.fmt.ahora, 'a quiet word in sentence case, no capitals')
  assert.equal(doing.querySelector('.track-now')?.getAttribute('aria-hidden'), 'true')
  assert.ok(text(doing).includes(es.chat.vEnCurso), 'the ear hears the status the table of numbers has')
  // Two steps under way: both carry the light.
  const two = await track(t, { ...PLAN, items: [{ title: 'A', status: 'doing' }, { title: 'B', status: 'doing' }, { title: 'C', status: 'todo' }] })
  assert.equal(two.querySelectorAll('.ol-lamp').length, 2)
})

test('what is done is said to the ear as well as drawn; what is stuck says so, and why', async (t) => {
  const host = await track(t, PLAN)
  const [first] = host.querySelectorAll('li[data-state="done"]')
  assert.ok(text(first).includes(es.chat.vHecho))
  assert.equal(first!.querySelector('.sr')?.textContent?.trim(), es.chat.vHecho)
  const stuck = host.querySelector('li[data-state="blocked"]')!
  assert.equal(text(stuck.querySelector('.track-why')), es.chat.vBloqueado)
  assert.equal(text(stuck.querySelector('.track-sub')), `${es.chat.vBloqueado} · Espera la respuesta de Lucía`, 'the word, then the reason it gave')
  // Without a reason it still says it is stuck.
  const bare = await track(t, { ...PLAN, items: [{ title: 'Pagar', status: 'blocked' }] })
  assert.equal(text(bare.querySelector('.track-sub')), es.chat.vBloqueado)
  // A step still to do needs no word.
  const todo = host.querySelector('li[data-state="todo"]')!
  assert.equal(todo.querySelector('.sr'), null)
  assert.equal(todo.querySelector('.track-sub'), null)
})

test('a checklist has no margin: its marks begin where the piece begins', async (t) => {
  const host = await track(t, { type: 'steps', style: 'checklist', items: [{ title: 'Pasaporte', status: 'done' }, { title: 'Cargador', status: 'todo' }] })
  assert.equal(host.querySelector('ol')?.getAttribute('data-side'), 'none')
  assert.equal(host.querySelectorAll('.track-side').length, 0)
  assert.deepEqual(marks(host), ['done', 'todo'])
})

test('a list that says nothing about what is done has plain dots, not rings: a recipe is not a list of boxes to tick', async (t) => {
  const recipe = await track(t, { type: 'steps', style: 'numbered', items: [{ title: 'Mezclar' }, { title: 'Amasar' }, { title: 'Hornear' }] })
  assert.deepEqual(marks(recipe), ['plain', 'plain', 'plain'])
  assert.deepEqual(margin(recipe), ['1', '2', '3'], 'its figures stay')
  assert.equal(recipe.querySelectorAll('.ol-lamp').length, 0, 'and nothing asks for her hand')
  const history = await track(t, { type: 'timeline', events: [{ date: 'Semana 1', title: 'Se tira el tabique' }, { date: 'Semana 2', title: 'Fontanería' }] })
  assert.deepEqual(marks(history), ['plain', 'plain'])
})

test('a step\'s date in a numbered plan goes under the step: the margin is for the figures', async (t) => {
  const host = await track(t, { type: 'steps', style: 'numbered', items: [{ title: 'Mudanza', date: '2026-11-29', detail: 'Con Leo' }, { title: 'Llaves', date: '2026-11-23' }] })
  assert.deepEqual(margin(host), ['1', '2'])
  const subs = host.querySelectorAll('.track-sub').map(text)
  assert.deepEqual(subs, ['29 nov · Con leo'.replace('leo', 'Leo'), es.fmt.hoy])
})

test('the words of a step are text: markup in a title is shown, never drawn', async (t) => {
  const host = await track(t, { type: 'steps', style: 'checklist', items: [{ title: '<b>Pan</b> & <img src=x onerror=alert(1)>', detail: '<script>alert(1)</script>' }] })
  assert.equal(host.querySelectorAll('b, img, script').length, 0)
  assert.ok(text(host.querySelector('.track-title')).includes('<b>Pan</b>'))
})

// ── A line of time ───────────────────────────────────────────────────────────────────────────────────────

test('a line of time: the dates sit in the margin like the hours of a day, today as «hoy», and what is of today asks for her hand', async (t) => {
  const events = [
    { date: '2026-11-20', title: 'Vuelos comprados', done: true },
    { date: '2026-11-22', title: 'Permiso del Teide', done: true },
    { date: '2026-11-23', title: 'Maleta', detail: 'Falta la de cabina' },
    { date: '2026-11-24', title: 'Vuelo' },
    { date: '2027-01-15', title: 'Reclamar el seguro' },
  ]
  const host = await track(t, { type: 'timeline', events })
  assert.deepEqual(margin(host), ['20 nov', '22 nov', es.fmt.hoy, '24 nov', '15 ene 2027'])
  assert.deepEqual(marks(host), ['done', 'done', 'doing', 'todo', 'todo'])
  assert.equal(host.querySelectorAll('.ol-lamp').length, 1)
  assert.equal(host.querySelector('li[data-today]')?.querySelectorAll('.ol-lamp').length, 1)
  assert.equal(host.querySelector('.track-now'), null, 'no «ahora»: the margin already says «hoy»')
  assert.equal(host.querySelector('ol')?.getAttribute('data-side'), 'date')
  // What is of today and already done keeps its tick.
  const done = await track(t, { type: 'timeline', events: [{ date: '2026-11-23', title: 'Hecho hoy', done: true }, { date: '2026-11-24', title: 'Mañana' }] })
  assert.deepEqual(marks(done), ['done', 'todo'])
  assert.deepEqual(margin(done), [es.fmt.hoy, '24 nov'])
  assert.equal(done.querySelectorAll('.ol-lamp').length, 0)
  noCapitals(host)
})

test('events that were never about done or to do are dots on the line, and today\'s still carries the light', async (t) => {
  const host = await track(t, { type: 'timeline', events: [{ date: '2026-11-01', title: 'Empezó' }, { date: '2026-11-23', title: 'Hoy' }, { date: '2027', title: 'Después' }] })
  assert.deepEqual(marks(host), ['plain', 'doing', 'plain'])
  assert.deepEqual(margin(host), ['1 nov', es.fmt.hoy, '2027'])
})

test('a line of months says where she is: the month it is carries the light, and keeps its words in the margin', async (t) => {
  const events = [
    { date: '2026-03', title: 'Primera versión', done: true },
    { date: '2026-06', title: 'Llega el iPhone', done: true },
    { date: '2026-11', title: 'Las respuestas se dibujan', detail: 'Gráficas, pasos y comparaciones' },
    { date: '2027', title: 'Dictado en español' },
  ]
  const host = await track(t, { type: 'timeline', events })
  assert.deepEqual(marks(host), ['done', 'done', 'doing', 'todo'])
  assert.deepEqual(margin(host), ['mar 2026', 'jun 2026', 'nov 2026', '2027'], '«hoy» is for a day: a month keeps its words')
  assert.equal(host.querySelectorAll('.ol-lamp').length, 1, 'one lamp in the piece')
  const now = host.querySelector('li[data-current]')!
  assert.equal(text(now.querySelector('.track-title')), 'Las respuestas se dibujan')
  assert.equal(now.querySelectorAll('.ol-lamp').length, 1, 'on the month it is')
  assert.equal(now.hasAttribute('data-today'), false, 'it is not the day')
  assert.equal(host.querySelectorAll('li[data-current]').length, 1)
  // What is done keeps its tick, even in this month; a month that is not this one is not the light.
  const done = await track(t, { type: 'timeline', events: [{ date: '2026-11', title: 'Hecho', done: true }, { date: '2027-01', title: 'Luego' }] })
  assert.deepEqual(marks(done), ['done', 'todo'])
  assert.equal(done.querySelectorAll('.ol-lamp').length, 0)
  const past = await track(t, { type: 'timeline', events: [{ date: '2026-03', title: 'Antes', done: true }, { date: '2025-11', title: 'Hace un año' }, { date: '2027', title: 'Después' }] })
  assert.equal(past.querySelectorAll('.ol-lamp').length, 0)
  // A line of months with nothing marked done is plain dots, and the month it is still carries the light.
  const history = await track(t, { type: 'timeline', events: [{ date: '2026-03', title: 'Empezó' }, { date: '2026-11', title: 'Ahora' }] })
  assert.deepEqual(marks(history), ['plain', 'doing'])
})

test('a date stays on one line in its margin; only words that are not a date may wrap', async (t) => {
  const host = await track(t, { type: 'timeline', events: [{ date: '2027-01-15', title: 'A' }, { date: '2026-11-23', title: 'B' }, { date: '2026-03', title: 'C' }, { date: 'La primera semana de marzo', title: 'D' }] })
  assert.deepEqual(host.querySelectorAll('.track-side').map((side) => side.hasAttribute('data-dated')), [true, true, true, false])
  // The margin of a numbered plan is its figures: nothing there is a date.
  const plan = await track(t, { type: 'steps', style: 'numbered', items: [{ title: 'Uno', date: '2026-11-29' }, { title: 'Dos' }] })
  assert.equal(plan.querySelectorAll('.track-side[data-dated]').length, 0)
})

test('a long line of time is drawn whole', async (t) => {
  const events = Array.from({ length: 60 }, (_, i) => ({ date: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, title: `Evento ${i}`, done: i < 20 }))
  const host = await track(t, { type: 'timeline', events })
  assert.equal(host.querySelectorAll('li[data-state]').length, 60)
  assert.equal(host.querySelectorAll('li[data-state="done"]').length, 20)
})

// ── What has just arrived ───────────────────────────────────────────────────────────────────────────────────

test('what has just arrived draws itself in once, and the history is already drawn', async (t) => {
  const fresh = await draw(t, createElement(PlotContext.Provider as never, { value: { ...IN_CHAT, fresh: true } }, createElement(Track as never, { chart: PLAN, locale: 'es', now: NOW })))
  assert.ok(fresh.querySelector('ol')?.hasAttribute('data-fresh'))
  assert.equal(fresh.querySelectorAll('.ol-write').length, 2, 'the tick of each step done is written, once')
  const old = await track(t, PLAN)
  assert.ok(!old.querySelector('ol')?.hasAttribute('data-fresh'))
  assert.equal(old.querySelectorAll('.ol-write').length, 0, 'nothing is written again in a conversation she is coming back to')
})

// ── Options side by side ─────────────────────────────────────────────────────────────────────────────────

const OPTIONS: ComparisonChart = {
  type: 'comparison',
  title: 'Dónde dormir',
  options: [
    { name: 'Casa en La Laguna', subtitle: '480 € las cinco noches', pros: ['A 40 minutos del Teide', 'Cocina y lavadora'], cons: ['Sin desayuno'], highlight: true },
    { name: 'Hotel en Puerto de la Cruz', pros: ['Desayuno incluido'], cons: ['Más caro', 'No se cancela'] },
    { name: 'Apartamento en Los Cristianos', pros: [], cons: [] },
  ],
  criteria: [
    { label: 'Precio por noche', values: ['96 €', '122 €', '79 €'] },
    { label: 'Desayuno', values: [false, true, null] },
  ],
  verdict: 'La casa de La Laguna: es la que queda más cerca del Teide.',
}

test('options side by side: a name each, what speaks for and against with a plus and a minus drawn by pen, never typed', async (t) => {
  const host = await compare(t, OPTIONS)
  assert.deepEqual(host.querySelectorAll('.compare-name').map(text), [`Casa en La Laguna (${es.visual.recomendada})`, 'Hotel en Puerto de la Cruz', 'Apartamento en Los Cristianos'])
  const points = host.querySelector('li.chosen')!.querySelectorAll('.compare-points li')
  assert.deepEqual(points.map((li) => li.className), ['pro', 'pro', 'con'], 'what speaks for it first, then what speaks against it')
  assert.deepEqual(points.map((li) => li.querySelector('svg')?.getAttribute('data-mark')), ['plus', 'plus', 'minus'])
  // The words of each point start with its own, with no + or − typed in front of them…
  assert.deepEqual(points.map(text), [`${es.chat.vAFavor}: A 40 minutos del Teide`, `${es.chat.vAFavor}: Cocina y lavadora`, `${es.chat.vEnContra}: Sin desayuno`])
  // …and what the marks stand for is also in words, for the ear alone.
  assert.deepEqual(points.map((li) => li.querySelector('.sr')?.textContent), [`${es.chat.vAFavor}: `, `${es.chat.vAFavor}: `, `${es.chat.vEnContra}: `])
  // An option with nothing for or against has no empty list.
  assert.equal(host.querySelectorAll('.compare-points').length, 2)
  noCapitals(host)
})

test('the option she is advised to take has the brush stroke and is said to the ear; only the first of several', async (t) => {
  const host = await compare(t, OPTIONS)
  assert.equal(host.querySelectorAll('li.chosen').length, 1)
  assert.ok(text(host.querySelector('li.chosen')).includes(`(${es.visual.recomendada})`))
  const many = await compare(t, { ...OPTIONS, options: OPTIONS.options.map((o) => ({ ...o, highlight: true })) })
  assert.equal(many.querySelectorAll('li.chosen').length, 1, 'one is advised, the first')
  const none = await compare(t, { ...OPTIONS, options: OPTIONS.options.map((o) => ({ ...o, highlight: undefined })) })
  assert.equal(none.querySelectorAll('.chosen').length, 0)
  assert.equal(none.querySelector('table')?.hasAttribute('data-advised'), false)
})

test('the criteria are a quiet table: the names head the columns, each criterion is a row with one value under each option; yes and no as words', async (t) => {
  const host = await compare(t, OPTIONS)
  const table = host.querySelector('table')!
  assert.equal(table.getAttribute('data-n'), '3', 'the table knows how many columns share its width')
  assert.deepEqual(table.querySelectorAll('thead th').map(text), ['Casa en La Laguna', 'Hotel en Puerto de la Cruz', 'Apartamento en Los Cristianos'])
  const rows = table.querySelectorAll('tbody tr')
  assert.deepEqual(rows.map((r) => text(r.querySelector('th'))), ['Precio por noche', 'Desayuno'])
  assert.deepEqual(rows[0]!.querySelectorAll('td').map(text), ['96 €', '122 €', '79 €'])
  assert.deepEqual(rows[1]!.querySelectorAll('td').map(text), [es.chat.vNo, es.chat.vSi, '—'])
  for (const r of rows) assert.deepEqual([r.querySelectorAll('th').length, r.querySelectorAll('td').length], [1, 3], 'the label, and a value for each option')
  // Its columns share the width, so nothing slides: no scroller, and no tab stop that would do nothing. The table is named.
  assert.equal(host.querySelector('.vis-scroll'), null)
  assert.equal(table.getAttribute('aria-label'), 'Dónde dormir')
  assert.equal((await compare(t, { ...OPTIONS, title: undefined })).querySelector('table')?.getAttribute('aria-label'), es.chat.tablaDeDatos)
})

test('no value is set in firmer ink: the advised option is said in the heading and by the stroke under its name, never in its column', async (t) => {
  const host = await compare(t, OPTIONS)
  const table = host.querySelector('table')!
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.className), ['chosen', '', ''])
  assert.equal(table.querySelectorAll('tbody .chosen, td.chosen').length, 0, 'a «No» under breakfast is not better for being under the advised option')
  assert.equal(host.querySelectorAll('li.chosen').length, 1, 'and the stroke above is on the one option')
  const none = await compare(t, { ...OPTIONS, options: OPTIONS.options.map((o) => ({ ...o, highlight: undefined })) })
  assert.equal(none.querySelectorAll('.chosen').length, 0)
})

test('its rows are grids, so each part says what it is to a screen reader, and the corner is there for the ear alone', async (t) => {
  const host = await compare(t, OPTIONS)
  const table = host.querySelector('table')!
  assert.equal(table.getAttribute('role'), 'table')
  assert.deepEqual([...new Set(table.querySelectorAll('thead, tbody').map((g) => g.getAttribute('role')))], ['rowgroup'])
  assert.deepEqual([...new Set(table.querySelectorAll('tr').map((r) => r.getAttribute('role')))], ['row'])
  assert.deepEqual([...new Set(table.querySelectorAll('thead th').map((th) => th.getAttribute('role')))], ['columnheader'])
  assert.deepEqual([...new Set(table.querySelectorAll('tbody th').map((th) => th.getAttribute('role')))], ['rowheader'])
  assert.deepEqual([...new Set(table.querySelectorAll('td').map((td) => td.getAttribute('role')))], ['cell'])
  // The heading has a cell for the column of labels, so the columns of values keep their own names.
  const heading = table.querySelector('thead tr')!
  assert.equal(heading.querySelectorAll('th, td').length, 4)
  assert.equal(text(heading.querySelector('td')), '')
  assert.ok(heading.querySelector('td')?.className.split(' ').includes('sr'), 'it is not drawn')
  // Whatever the number of options, each is a column of its own: the table says how many, and each row has a value for each.
  const albergue: ComparisonChart['options'][number] = { name: 'Albergue', pros: [], cons: [] }
  for (const options of [OPTIONS.options.slice(0, 2), [...OPTIONS.options, albergue]]) {
    const n = options.length
    const some = (await compare(t, { ...OPTIONS, options, criteria: [{ label: 'Precio', values: options.map((_, i) => `${i} €`) }] })).querySelector('table')!
    assert.equal(some.getAttribute('data-n'), String(n))
    assert.equal(some.querySelectorAll('tbody td').length, n)
  }
})

test('the verdict is Faro\'s sentence, apart from the rest, not a box; nothing without criteria or verdict is drawn', async (t) => {
  const host = await compare(t, OPTIONS)
  const verdict = host.querySelector('.compare-verdict')!
  assert.equal(text(verdict), 'La casa de La Laguna: es la que queda más cerca del Teide.')
  assert.equal(host.querySelector('.vis-take'), null)
  const bare = await compare(t, { type: 'comparison', options: [{ name: 'Café', pros: ['Despierta'], cons: [] }, { name: 'Té', pros: [], cons: ['Se enfría'] }], criteria: [] })
  assert.equal(bare.querySelector('table'), null)
  assert.equal(bare.querySelector('.compare-verdict'), null)
  assert.equal(bare.querySelectorAll('.compare-name').length, 2)
})

test('options of any shape are drawn or left out, never an exception', async (t) => {
  const odd = { type: 'comparison', options: [null, 'x', { name: 3 }, { name: 'A', pros: 'no', cons: [1, 'ok', ''] }, { name: 'B' }], criteria: [null, { label: 'x' }, { label: 'Precio', values: ['1'] }] } as never
  const host = await compare(t, odd)
  assert.deepEqual(host.querySelectorAll('.compare-name').map(text), ['A', 'B'])
  assert.deepEqual(host.querySelectorAll('.compare-points li').map((li) => text(li)), [`${es.chat.vEnContra}: ok`])
  assert.deepEqual(host.querySelectorAll('tbody tr').map((r) => r.querySelectorAll('td').map(text)), [['1', '—']])
})

test('a plan with nothing to show draws nothing, and a comparison with nothing but its verdict, only that', async (t) => {
  assert.equal((await track(t, { type: 'steps', style: 'numbered', items: [{ title: ' ' }] })).querySelector('ol'), null)
  assert.equal((await track(t, { type: 'timeline', events: 'no' as never })).querySelector('ol'), null)
  const nothing = await compare(t, { type: 'comparison', options: [], criteria: [] })
  assert.equal(nothing.querySelector('.compare'), null)
  const verdict = await compare(t, { type: 'comparison', options: [], criteria: [], verdict: 'Sin más.' })
  assert.equal(text(verdict.querySelector('.compare-verdict')), 'Sin más.')
  assert.equal(verdict.querySelector('.compare-options'), null)
})

// ── The drawings ─────────────────────────────────────────────────────────────────────────────────────────

const NAMES = Object.keys(OUTLINE) as OutlineName[]

test('every mark is plain paths with the hand in them: no filter, no arc, no stock icon, the same every time', () => {
  for (const name of NAMES) {
    const strokes = outlineStrokes(name)
    assert.ok(strokes.length >= 1, `${name} is drawn`)
    for (const s of strokes) assert.ok(!/[Aa]/.test(s.d) && !/NaN/.test(s.d) && s.d.length > 8, `${name}: ${s.d}`)
    assert.deepEqual(outlineStrokes(name), strokes, `${name} comes out the same`)
  }
  // The two the controls already had are those very strokes: one tick, one ring, in the whole app.
  assert.deepEqual(outlineStrokes('done'), controlStrokes('picked'))
  assert.deepEqual(outlineStrokes('todo'), controlStrokes('ring'))
  assert.equal(OUTLINE.done, CONTROLS.picked)
})

test('what is washed and what is ink: done on sea, being done on light with the lamp lit, stuck on rose, a plus on sea and a minus on rose', () => {
  const tones = (name: OutlineName) => ({ washes: [...new Set(outlineStrokes(name).filter((s) => s.fill && s.stroke === s.fill).map((s) => s.fill))], ink: outlineStrokes(name).filter((s) => s.stroke === 'ink').length })
  assert.deepEqual(tones('done').washes, ['sea'])
  assert.deepEqual(tones('doing').washes, ['light'])
  assert.deepEqual(tones('blocked').washes, ['rose'])
  assert.deepEqual(tones('plus').washes, ['sea'])
  assert.deepEqual(tones('minus').washes, ['rose'])
  assert.deepEqual(tones('plain').washes, ['sand'])
  assert.equal(tones('todo').washes.length, 0, 'an empty ring has no wash in it')
  // Each is drawn over its wash in ink: the ring (a stroke), the tick, the slash, the pen's plus and minus.
  for (const name of ['done', 'todo', 'doing', 'blocked', 'plus', 'minus'] as const) assert.ok(tones(name).ink >= 1, `${name} has ink`)
  assert.equal(tones('plus').ink, 2, 'a plus is two strokes of the pen')
  assert.equal(tones('minus').ink, 1, 'a minus is one')
  // The lamp is the last stroke of what is under way: a filled blot, not a line.
  const doing = outlineStrokes('doing')
  assert.ok(doing.at(-1)!.fill && !doing.at(-1)!.stroke)
})
test('a drawn mark is silent and carries no colour of its own: its tones are the paper\'s washes and ink', async (t) => {
  const { OutlineArt } = await load<{ OutlineArt: (p: { name: OutlineName; write?: boolean }) => unknown }>('test/support/chat-outline.ts')
  for (const name of NAMES) {
    const svg = (await draw(t, createElement(OutlineArt as never, { name }))).querySelector('svg')!
    assert.equal(svg.getAttribute('aria-hidden'), 'true')
    assert.equal(svg.getAttribute('focusable'), 'false')
    for (const path of svg.querySelectorAll('path')) {
      for (const colour of [path.getAttribute('fill'), path.getAttribute('stroke')]) assert.ok(!colour || colour === 'none' || /^var\(--(ink|paper|wash-(sea|light|sand|rose))\)$/.test(colour), `${name}: ${colour}`)
    }
  }
})

// ── The table ────────────────────────────────────────────────────────────────────────────────────────────

/** A table's cells, as text she reads: the narrow spaces the number formats use are plain spaces here. */
const table = (columns: unknown[], rows: unknown[][], total = false) => {
  const t = chartTable({ type: 'table', columns, rows, total } as Chart, 'es')
  return { ...t, rows: t.rows.map((r) => r.map((c) => c.replace(/[\u00a0\u202f]/g, ' '))) }
}

test('a column of amounts reads in one number of decimals, so its figures line up on the comma; its copy keeps the numbers as they are', () => {
  const t = table([{ label: 'Concepto' }, { label: 'Precio', format: 'currency', currency: 'EUR' }], [['Vuelos', 186.5], ['Coche', 19], ['Casa', 96], ['Gasolina', 7.2]])
  assert.deepEqual(t.rows.map((r) => r[1]), ['186,50 €', '19,00 €', '96,00 €', '7,20 €'])
  assert.deepEqual(t.raw.map((r) => r[1]), [186.5, 19, 96, 7.2])
  // Money has cents or none: never a tenth of a euro.
  assert.deepEqual(table([{ label: 'x', format: 'currency' }], [[24.9], [3]]).rows.map((r) => r[0]), ['24,90 €', '3,00 €'])
  // Whole amounts stay whole.
  assert.deepEqual(table([{ label: 'x', format: 'currency' }], [[96], [480]]).rows.map((r) => r[0]), ['96 €', '480 €'])
})

test('numbers of other kinds line up too, and what the model said about decimals is respected', () => {
  assert.deepEqual(table([{ label: 'Nota' }], [[9.1], [8], [7.25]]).rows.map((r) => r[0]), ['9,10', '8,00', '7,25'])
  assert.deepEqual(table([{ label: 'Nota', format: 'decimal' }], [[100.25], [12.5]]).rows.map((r) => r[0]), ['100,25', '12,50'], 'a hundred and a quarter is not «100»')
  assert.deepEqual(table([{ label: 'Nota', decimals: 1 }], [[9.14], [8]]).rows.map((r) => r[0]), ['9,1', '8,0'])
  // Columns of whole numbers, percentages, integers and text are left as they were.
  assert.deepEqual(table([{ label: 'Días' }], [[1], [5]]).rows.map((r) => r[0]), ['1', '5'])
  assert.deepEqual(table([{ label: '%', format: 'percent' }], [[5.5], [20]]).rows.map((r) => r[0]), ['5,5 %', '20 %'])
  assert.deepEqual(table([{ label: 'Hotel' }, { label: 'Fecha', format: 'date' }], [['Mar', '2026-11-20']]).rows[0], ['Mar', '20 nov 2026'])
})

test('in a table\'s total row what has no sum is blank, not a dash; in any other row a missing value is the dash it always was', () => {
  const t = table([{ label: 'Concepto' }, { label: 'Días', format: 'integer' }, { label: 'Total', format: 'currency' }], [['Vuelos', null, 186.5], ['Coche', 5, 95], ['Total', null, 281.5]], true)
  assert.deepEqual(t.rows[0], ['Vuelos', '—', '186,50 €'])
  assert.deepEqual(t.rows[2], ['Total', '', '281,50 €'])
  assert.deepEqual(t.raw[2], ['Total', null, 281.5], 'and the copy has the cell empty')
  // Without a total, the last row is a row like the others.
  assert.deepEqual(table([{ label: 'a' }, { label: 'b' }], [['x', 1], ['y', null]]).rows[1], ['y', '—'])
})

test('a table kept from before its total was made ends in the row that adds up: five nights at 96 € are «Total 480 €», not Saturday', async (t) => {
  // As the server kept it before it made the row (shared/table-total.ts): `total` and the nights alone.
  const nights: Chart = { type: 'table', title: 'Las noches', total: true, columns: [{ label: 'Noche' }, { label: 'Precio', format: 'currency', currency: 'EUR' }], rows: [['Martes', 96], ['Miércoles', 96], ['Jueves', 96], ['Viernes', 96], ['Sábado', 96]] }
  const host = await draw(t, createElement(Visual as never, { visual: { v: 1, kind: 'board', locale: 'es', charts: [nights] } }))
  const rows = host.querySelectorAll('tbody tr')
  assert.deepEqual(rows.map((r) => [text(r.querySelector('th')), text(r.querySelector('td')).replace(/[  ]/g, ' '), r.className]), [
    ['Martes', '96 €', ''],
    ['Miércoles', '96 €', ''],
    ['Jueves', '96 €', ''],
    ['Viernes', '96 €', ''],
    ['Sábado', '96 €', ''],
    ['Total', '480 €', 'total'],
  ])
  // One the model (or the server) already ended in its total is left as it is: no second row.
  assert.equal(chartTable({ ...nights, rows: [...nights.rows, ['Total', 480]] } as Chart, 'es').rows.length, 6)
})

// ── In the conversation ──────────────────────────────────────────────────────────────────────────────────

test('in a board a plan, a line of time and options are each a figure that measures its own width; a table keeps its total at the bottom', async (t) => {
  const timeline: TimelineChart = { type: 'timeline', title: 'Antes de salir', events: [{ date: '2026-11-20', title: 'Vuelos', done: true }, { date: 'Semana 2', title: 'Llegada' }] }
  const spending: Chart = { type: 'table', title: 'Gastos', total: true, columns: [{ label: 'Concepto' }, { label: 'Importe', format: 'currency', currency: 'EUR' }], rows: [['Vuelos', 186.5], ['Coche', 95], ['Total', 281.5]] }
  const host = await draw(t, createElement(Visual as never, { visual: { v: 1, kind: 'board', locale: 'es', title: 'El viaje', charts: [PLAN, timeline, OPTIONS, spending] } }))
  const figures = host.querySelectorAll('figure.vis-laid')
  assert.equal(figures.length, 3, 'the three made of words in order; a table is not one of them')
  assert.deepEqual(figures.map((f) => [f.querySelectorAll('ol.track').length, f.querySelectorAll('ul.compare-options').length]), [[1, 0], [1, 0], [0, 1]])
  // Their titles, and a table's, have Faro's lettering (serif, in ink: styles/outline.css), which the figure of each of them asks for.
  assert.equal(host.querySelectorAll('figure.vis-ledger').length, 1)
  assert.deepEqual(host.querySelectorAll('figure.vis-laid .vis-chart-title, figure.vis-ledger .vis-chart-title').map(text), ['Antes de salir', 'Dónde dormir', 'Gastos'])
  // A table: its numbers aligned and tabular, its total last and firm, its headings what orders it.
  const sheet = host.querySelector('tr.total')!.closest('table')!
  const rows = sheet.querySelectorAll('tbody tr')
  assert.equal(rows.filter((r) => r.className === 'total').length, 1)
  assert.equal(text(rows.at(-1)!.querySelector('th')), 'Total')
  assert.deepEqual(rows.map((r) => text(r.querySelector('td')).replace(/[\u00a0\u202f]/g, ' ')), ['186,50 €', '95,00 €', '281,50 €'])
  assert.ok(rows[0]!.querySelector('td')?.className.includes('num'))
  assert.equal(sheet.querySelectorAll('th button.pl-sort').length, 2, 'both headings order the column')
})

test('a table orders by the heading she touches: that column\'s name is the only one with the drawn wedge, the total never moves, a third touch lets go', async (t) => {
  const spending: Chart = { type: 'table', title: 'Gastos', total: true, columns: [{ label: 'Concepto' }, { label: 'Importe', format: 'currency', currency: 'EUR' }], rows: [['Vuelos', 186.5], ['Coche', 95], ['Casa', 480], ['Total', 761.5]] }
  const host = await draw(t, createElement(Visual as never, { visual: { v: 1, kind: 'board', locale: 'es', charts: [spending] } }))
  const order = () => host.querySelectorAll('tbody tr').map((r) => text(r.querySelector('th, td')))
  const sorted = () => host.querySelectorAll('thead th').map((th) => th.getAttribute('aria-sort'))
  /** The wedge each heading draws (the path of its glyph), and nothing for a heading that is not the one ordering. */
  const wedges = () => host.querySelectorAll('thead th').map((th) => th.querySelector('.ex-glyph path')?.getAttribute('d') ?? null)
  const press = async (name: string) => {
    host.querySelectorAll('th button.pl-sort').find((b) => text(b) === name)!.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 1 }))
    await settle()
  }
  assert.deepEqual(order(), ['Vuelos', 'Coche', 'Casa', 'Total'])
  assert.deepEqual(sorted(), [null, null])
  assert.deepEqual(wedges(), [null, null], 'nothing is ordered: no wedge anywhere')
  // Going up: the smallest first, the wedge on that heading alone, the total where it was.
  await press('Importe')
  assert.deepEqual(order(), ['Coche', 'Vuelos', 'Casa', 'Total'])
  assert.deepEqual(sorted(), [null, 'ascending'])
  const [none, up] = wedges()
  assert.equal(none, null)
  assert.ok(up, 'the ordering column has its wedge')
  // Going down: the other way, the wedge turned over.
  await press('Importe')
  assert.deepEqual(order(), ['Casa', 'Vuelos', 'Coche', 'Total'])
  assert.deepEqual(sorted(), [null, 'descending'])
  const down = wedges()[1]
  assert.ok(down && down !== up, 'the wedge is the other way up')
  // A third touch lets it go.
  await press('Importe')
  assert.deepEqual(order(), ['Vuelos', 'Coche', 'Casa', 'Total'])
  assert.deepEqual(wedges(), [null, null])
  // Another column takes over, and only one orders at a time.
  await press('Importe')
  await press('Concepto')
  assert.deepEqual(order(), ['Casa', 'Coche', 'Vuelos', 'Total'])
  assert.deepEqual(sorted(), ['ascending', null])
  assert.equal(wedges().filter(Boolean).length, 1)
})

test('a drawing that breaks on a shape nobody expected leaves out that one piece, not the conversation', async (t) => {
  const host = await draw(t, createElement(Visual as never, { visual: { v: 1, kind: 'board', locale: 'es', charts: [{ type: 'steps', style: 'numbered', items: [{ title: 'Uno', detail: { no: 'es texto' }, status: 'done' }] }, { type: 'timeline', events: [{ date: '2026-11-20', title: 'Hecho', done: true }] }] } }))
  assert.equal(host.querySelectorAll('figure.vis-laid').length >= 1, true, 'the one beside it stays')
})
