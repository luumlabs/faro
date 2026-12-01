import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * docs/profundidad/05-visuales-actualizaciones.md, the visuals' findings:
 *   V1 a tap on a choice slide answers exactly the option it shows · V2 numbers written the Spanish way ·
 *   V3 slides that do not fit are refused with what to move · V4 percent shares written as fractions ·
 *   V5 a choice slide without a question says so · V6 what she chose stays on the slide · V7 the prompt teaches it.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { publicMessage } = await import('../src/agents/conversations.ts')
const { readBoard, readDeck, readNumberToken } = await import('../src/tools/visual-schema.ts')
const { withChoiceState } = await import('../src/tools/visuals.ts')
const A = await import('../src/services/attention.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Chart, Issue, Slide } from '../src/tools/visual-schema.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const chartOf = (chart: unknown, locale?: string): Chart => {
  const r = readBoard({ charts: [chart], locale })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  return r.value!.charts[0]!
}
const valuesOf = (ch: Chart) => (ch.type === 'bar' || ch.type === 'line' ? ch.series[0]!.values : [])

// ── V2 · numbers ──────────────────────────────────────────────────────────────────────────────────────────

test('V2: a lone dot with three digits is a thousands separator in Spanish (steps, the audit’s chart)', () => {
  const ch = chartOf({ type: 'bar', title: 'Pasos por día', labels: ['L', 'M', 'X', 'J', 'V', 'S', 'D'], series: [{ name: 'Pasos', values: ['8.432', '5.120', '11.050', '7.300', '9.876', '12.000 pasos', '7.174'] }], target: { value: '10.000', label: 'Objetivo' } })
  assert.deepEqual(valuesOf(ch), [8432, 5120, 11050, 7300, 9876, 12000, 7174])
  assert.equal(ch.type === 'bar' && ch.target?.value, 10000)
})

test('V2: Spanish bank statements: signs, accounting brackets, trailing minus and the typographic minus', () => {
  const wf = chartOf({ type: 'waterfall', title: 'Del sueldo al ahorro', format: 'currency', currency: 'EUR', steps: [{ label: 'Sueldo', value: '2.150,00 €' }, { label: 'Alquiler', value: '−950 €' }, { label: 'Compra', value: '–412,50 €' }, { label: 'Facturas', value: '(191,10)' }, { label: 'Ocio', value: '−0 €' }, { label: 'Ahorro', total: true }] })
  assert.deepEqual(wf.type === 'waterfall' && wf.steps.map((s) => s.value), [2150, -950, -412.5, -191.1, -0, 0])
  // The sum the audit saw as 3.694,20 € is 596,40 €.
  assert.equal(wf.type === 'waterfall' && Math.round(wf.steps.filter((s) => !s.total).reduce((a, s) => a + s.value, 0) * 100) / 100, 596.4)
  for (const [raw, n] of [['84,35-', -84.35], ['-1.249,99', -1249.99], ['+2.150,00', 2150], ['(1.084,20 €)', -1084.2], ['€ -300', -300], ['-$300', -300]] as const) assert.equal(readNumberToken(raw)?.value, n, raw)
})

test('V2: one table column is one writer: «1.250» next to «1.250,40» is one thousand two hundred and fifty', () => {
  const t = chartOf({ type: 'table', columns: ['Cargo', { label: 'Importe', format: 'currency', currency: 'EUR' }], rows: [['Seguro hogar', '1.084,20'], ['Taller', '1.250'], ['Dentista', '380'], ['Colegio', '1.674,20']], total: true })
  // (It asked for its total: the row that adds them up comes last.)
  assert.deepEqual(t.type === 'table' && t.rows.map((r) => r[1]), [1084.2, 1250, 380, 1674.2, 4388.4])
  // Without a decimal comma anywhere, the other numbers' size decides.
  const t2 = chartOf({ type: 'table', columns: ['Cargo', { label: 'Importe', format: 'currency' }], rows: [['a', 1084], ['b', '1.250'], ['c', 980]] })
  assert.deepEqual(t2.type === 'table' && t2.rows.map((r) => r[1]), [1084, 1250, 980])
})

test('V2: a statement pasted as text (her model writes «-1.084,20» and «01/10/2026» as strings) sorts and adds up', () => {
  const r = readBoard({ charts: [{ type: 'table', columns: ['Fecha', 'Concepto', 'Importe', 'Categoría'], rows: [['01/10/2026', 'NÓMINA EMPRESA SL', '+2.150,00', 'Ingreso'], ['04/10/2026', 'MERCADONA', '-84,35', 'Súper'], ['09/10/2026', 'MERCADONA', '-102,80', 'Súper'], ['30/10/2026', 'SEGURO COCHE', '-1.084,20', 'Seguros']] }] })
  const t = r.value!.charts[0]!
  assert.ok(t.type === 'table')
  assert.deepEqual(t.rows.map((x) => [x[0], x[2]]), [['2026-10-01', 2150], ['2026-10-04', -84.35], ['2026-10-09', -102.8], ['2026-10-30', -1084.2]])
  assert.deepEqual([t.columns[0]!.format, t.columns[2]!.format, t.columns[2]!.decimals], ['date', 'number', 2])
  assert.ok(r.issues.some((i) => i.severity === 'fixed' && /«Importe» traía importes escritos como texto/.test(i.message)))
  // Postcodes, years and phone numbers are never taken for amounts.
  const ids = readBoard({ charts: [{ type: 'table', columns: ['Ciudad', 'CP', 'Año', 'Teléfono'], rows: [['Madrid', '28001', '2026', '600 000 000'], ['Barcelona', '08001', '2025', '611 222 333']] }] }).value!.charts[0]!
  assert.deepEqual(ids.type === 'table' && ids.rows[1], ['Barcelona', '08001', '2025', '611 222 333'])
})

test('V2: scale words and units', () => {
  for (const [raw, n] of [['1.2k', 1200], ['5 mil', 5000], ['1.5M', 1_500_000], ['2,5 millones', 2_500_000], ['3 450', 3450], ['1 234,5', 1234.5], ['12 %', 12], ['85 m2', 85], ['120 m²', 120], ['10 MB', 10], ['12 kg', 12], ['5 MXN', 5]] as const) {
    const t = readNumberToken(raw)
    assert.equal(t?.value ?? t?.es, n, raw)
  }
  for (const raw of ['2026-10-03', '3/4', 'Semana 1', '1.250 € / 3 meses', 'mucho']) assert.equal(readNumberToken(raw), undefined, raw)
})

test('V2: what stays ambiguous is refused with how to write it, never drawn wrong', () => {
  const r = readBoard({ charts: [{ type: 'bar', labels: ['a', 'b'], series: [{ name: 'x', values: ['1,250', '2,300'] }] }] })
  assert.equal(r.value, undefined)
  const e = errors(r.issues)[0]!
  assert.equal(e.path, 'charts[0].series[0].values[0]')
  assert.match(e.message, /ambiguo: puede ser 1\.25 o 1250\. Escribe los números como números JSON/)
  // In English the comma groups thousands: no doubt there.
  assert.deepEqual(valuesOf(chartOf({ type: 'bar', labels: ['a', 'b'], series: [{ name: 'x', values: ['1,250', '2,300'] }] }, 'en-US')), [1250, 2300])
  // The chart's own numbers prove the style: a decimal comma elsewhere makes «1,250» one point two five.
  assert.deepEqual(valuesOf(chartOf({ type: 'bar', labels: ['a', 'b'], series: [{ name: 'l', values: ['1,659', '1,589'] }, { name: 'm', values: ['1,6', '1,55'] }] })), [1.659, 1.589])
  // English decimals («0.125») prove the dot is decimal for the whole chart.
  assert.deepEqual(valuesOf(chartOf({ type: 'bar', labels: ['a', 'b'], series: [{ name: 'kg', values: ['0.125', '2.250'] }] })), [0.125, 2.25])
})

// ── V4 · percent shares written as fractions ─────────────────────────────────────────────────────────────

test('V4: shares that add up to 1 are drawn as percentages, and the model is told', () => {
  const r = readBoard({ charts: [{ type: 'donut', format: 'percent', slices: [{ label: 'Fijos', value: 0.6 }, { label: 'Variables', value: 0.3 }, { label: 'Ahorro', value: 0.1 }] }, { type: 'bar', format: 'percent', labels: ['a', 'b'], series: [{ name: 's', values: [0.25, 0.75] }] }, { type: 'table', columns: ['Partida', { label: 'Peso', format: 'percent' }], rows: [['a', 0.56], ['b', 0.44]] }] })
  const [donut, bar, table] = r.value!.charts
  assert.deepEqual(donut!.type === 'donut' && donut.slices.map((s) => s.value), [60, 30, 10])
  assert.deepEqual(bar!.type === 'bar' && bar.series[0]!.values, [25, 75])
  assert.deepEqual(table!.type === 'table' && table.rows.map((x) => x[1]), [56, 44])
  assert.equal(r.issues.filter((i) => i.severity === 'fixed').length, 3)
  // Real small percentages are left alone.
  assert.deepEqual(valuesOf(chartOf({ type: 'bar', format: 'percent', labels: ['a', 'b'], series: [{ name: 's', values: [0.3, 0.5] }] })), [0.3, 0.5])
})

// ── V1, V5, V6 · choice slides and their questions ───────────────────────────────────────────────────────

type Reply = { content?: string; toolCalls?: { id: string; name: string; arguments: string }[] }
const script: Reply[] = []
PROVIDERS.push({
  id: 'fake-choice',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(_req: ChatRequest): AsyncGenerator<StreamEvent> {
    const r = script.shift() ?? { content: 'De acuerdo.' }
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.content ?? '', toolCalls: r.toolCalls } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-choice-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-choice', model: 'm' })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-choice', model: 'm', reasoning: 'off' })
  const c = app.conversations.create(agent.id)
  const tool = toolsFor(app, agent).find((t) => t.name === 'show_slides')!
  const ctx = { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  /** Waits for the hidden turn an answer resumes, so nothing runs after the database closes. */
  const idle = async () => {
    for (let i = 0; i < 200 && app.runtime.running().length; i++) await new Promise((r) => setTimeout(r, 10))
  }
  return {
    app,
    agent,
    c,
    tool,
    ctx,
    idle,
    cleanup: async () => {
      await idle()
      app.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** What the agent heard when she answered (the hidden turn the answer resumes). */
async function heard(app: InstanceType<typeof App>, conversationId: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const m = app.conversations.messages(conversationId, { includeHidden: true }).filter((x) => x.role === 'user' && x.hidden).at(-1)
    if (m) return m.content
    await new Promise((r) => setTimeout(r, 10))
  }
  return ''
}

/** What the app does on a tap (ui/src/chat/Visual.tsx): recommended tile first, then sends the tile's own id. */
function tap(slide: Extract<Slide, { layout: 'choice' }>, label: string): string {
  const tiles = [...slide.options.filter((o) => o.recommended), ...slide.options.filter((o) => !o.recommended)]
  return tiles.find((o) => o.label === label)!.id!
}

const choiceOf = (visual: unknown) => (visual as { deck: { slides: Slide[] } }).deck.slides.find((s) => s.layout === 'choice') as Extract<Slide, { layout: 'choice' }>
const trip = (over: Record<string, unknown> = {}) => ({ title: 'Mayo', slides: [{ layout: 'title', title: 'Mayo: tres ciudades' }, { layout: 'choice', title: '¿Adónde vamos?', ...over }] })
const cities = ['Lisboa', 'Sevilla', 'Oporto'].map((label) => ({ etiqueta: label, entonces: `Busco vuelo y hotel en ${label.toUpperCase()}` }))

test('V1: with a question whose recommended option is not first, a tap on «Sevilla» answers «Sevilla»', async () => {
  const { app, agent, c, tool, ctx, cleanup } = setup()
  // The audit's case: recommended 2 → the question stores o1=Sevilla, o2=Lisboa; the slide was written in the original order.
  const ask = A.createAsk(app, { agentId: agent.id, originConversationId: c.id, conversationId: c.id, question: '¿Adónde vamos en mayo?', options: cities, recommended: 2, tainted: false, origin: 'chat', foreground: true }).ask
  const r = await tool.run(trip({ ask: ask.id, options: [{ label: 'Lisboa', detail: 'Vuelo directo' }, { label: 'Sevilla', detail: 'AVE barato', recommended: true }, { label: 'Oporto' }] }), ctx)
  const slide = choiceOf(r.visual)
  assert.deepEqual(slide.options.map((o) => [o.id, o.label, !!o.recommended, o.detail]), [['o1', 'Sevilla', true, 'AVE barato'], ['o2', 'Lisboa', false, 'Vuelo directo'], ['o3', 'Oporto', false, undefined]])
  const answered = A.answerAsk(app, ask.id, { option: tap(slide, 'Sevilla') })
  assert.equal(answered.answer?.label, 'Sevilla')
  assert.match(await heard(app, c.id), /\[Tu persona eligió: «Sevilla»\] Busco vuelo y hotel en SEVILLA/)
  await cleanup()
})

test('V1: paraphrased or extra options on the slide become the question’s own, and the model is told', async () => {
  const { app, agent, c, tool, ctx, cleanup } = setup()
  const ask = A.createAsk(app, { agentId: agent.id, originConversationId: c.id, conversationId: c.id, question: '¿Adónde vamos en mayo?', options: cities, tainted: false, origin: 'chat', foreground: true }).ask
  const r = await tool.run(trip({ ask: ask.id, options: ['Ir a Lisboa', 'Sevilla', 'Oporto', 'Ninguna'] }), ctx)
  assert.deepEqual(choiceOf(r.visual).options.map((o) => `${o.id}=${o.label}`), ['o1=Lisboa', 'o2=Sevilla', 'o3=Oporto'])
  assert.match(r.content, /La diapositiva 2 muestra las opciones de tu pregunta tal como son \(«Lisboa», «Sevilla», «Oporto»\)/)
  await cleanup()
})

test('V1: one call: «entonces» on each option makes the question; the plan never reaches the app; the tap answers it', async () => {
  const { app, c, tool, ctx, cleanup } = setup()
  const r = await tool.run(trip({ subtitle: '4 días, 900 € para dos', options: [{ label: 'Lisboa', detail: 'Vuelo directo', entonces: 'Busco vuelo directo y hotel en Lisboa' }, { label: 'Sevilla', recommended: true, entonces: 'Busco AVE y hotel en Sevilla' }, { label: 'Oporto', entonces: 'Busco vuelo y hotel en Oporto' }] }), ctx)
  const slide = choiceOf(r.visual)
  assert.ok(slide.ask)
  assert.match(r.content, new RegExp(`La diapositiva 2 es tu pregunta ${slide.ask} \\(en su pantalla|guardada`))
  assert.match(r.content, /termina tu turno/)
  assert.doesNotMatch(JSON.stringify(r.visual), /Busco/, 'the agent’s plan stays on the server')
  const ask = A.getAsk(app.db, slide.ask!)
  assert.equal(ask.question, '¿Adónde vamos?')
  assert.equal(ask.why, '4 días, 900 € para dos')
  assert.deepEqual(ask.options.map((o) => [o.id, o.label, o.recommended]), [['o1', 'Sevilla', true], ['o2', 'Lisboa', false], ['o3', 'Oporto', false]])
  assert.equal(A.answerAsk(app, ask.id, { option: tap(slide, 'Lisboa') }).answer?.label, 'Lisboa')
  assert.match(await heard(app, c.id), /«Lisboa»\] Busco vuelo directo y hotel en Lisboa/)
  await cleanup()
})

test('V1: a question of another agent, a closed one, a half-written slide or a long label refuse the deck and make nothing', async () => {
  const { app, agent, c, tool, ctx, cleanup } = setup()
  const other = app.agents.create({ template: 'mac', provider: 'fake-choice', model: 'm' })
  const theirs = A.createAsk(app, { agentId: other.id, originConversationId: c.id, conversationId: c.id, question: '¿Ordeno el escritorio?', options: [{ etiqueta: 'Sí', entonces: 'Ordeno' }, { etiqueta: 'No', entonces: 'Nada' }], tainted: false, origin: 'chat', foreground: true }).ask
  const before = A.listAsks(app.db, 'all').length
  const no1 = await tool.run(trip({ ask: theirs.id, options: ['Sí', 'No'] }), ctx)
  assert.equal(no1.visual, undefined)
  assert.match(no1.content, /no tienes ninguna pregunta/)
  const mine = A.createAsk(app, { agentId: agent.id, originConversationId: c.id, conversationId: c.id, question: '¿Adónde vamos en mayo?', options: cities, tainted: false, origin: 'chat', foreground: true }).ask
  A.answerAsk(app, mine.id, { option: 'o2' })
  const no2 = await tool.run(trip({ ask: mine.id, options: ['Lisboa', 'Sevilla', 'Oporto'] }), ctx)
  assert.match(no2.content, /ya te respondió «Sevilla»/)
  const no3 = await tool.run(trip({ options: [{ label: 'Lisboa', entonces: 'x' }, { label: 'Sevilla' }] }), ctx)
  assert.match(no3.content, /Solo 1 de 2 opciones tienen `entonces`/)
  const no4 = await tool.run(trip({ options: [{ label: 'Lisboa, la ciudad de las siete colinas y el fado', entonces: 'x' }, { label: 'Sevilla', entonces: 'y' }] }), ctx)
  assert.match(no4.content, /largo para un botón/)
  assert.equal(A.listAsks(app.db, 'all').length, before + 1, 'only the question made by hand above exists')
  await cleanup()
})

test('V5: options without a question are only shown, and the model hears that a tap will not reach it', async () => {
  const { app, tool, ctx, cleanup } = setup()
  const r = await tool.run(trip({ title: 'Votación: ¿cómo pagamos el ascensor?', options: ['A · Derrama', 'B · Cuotas', 'C · Préstamo'] }), ctx)
  const slide = choiceOf(r.visual)
  assert.equal(slide.ask, undefined)
  assert.match(r.content, /La diapositiva 2 solo muestra opciones \(para mirar o votar\): tocarlas no te llega/)
  assert.equal(A.listAsks(app.db, 'all').length, 0)
  await cleanup()
})

test('V6: a deck served again carries what she chose, after the question left the live list', async () => {
  const { app, c, tool, ctx, cleanup } = setup()
  const r = await tool.run(trip({ options: cities.map((o) => ({ label: o.etiqueta, entonces: o.entonces })) }), ctx)
  app.conversations.add(c.id, { role: 'tool', content: r.content, toolCallId: 't', toolName: 'show_slides', source: 'tool', meta: { visual: r.visual } })
  const served = () => app.conversations.messages(c.id).map((m) => withChoiceState(app.db, publicMessage(m))).find((m) => 'visual' in m)!
  assert.equal(choiceOf((served() as { visual: unknown }).visual).state?.status, 'open')
  const slide = choiceOf(r.visual)
  A.answerAsk(app, slide.ask!, { option: tap(slide, 'Oporto') })
  const state = choiceOf((served() as { visual: unknown }).visual).state!
  assert.deepEqual([state.status, state.label, state.option], ['answered', 'Oporto', slide.options.find((o) => o.label === 'Oporto')!.id])
  // Never stored: the message itself still has only the question's id.
  assert.equal(choiceOf(app.conversations.messages(c.id).find((m) => m.meta?.visual)!.meta!.visual).state, undefined)
  await cleanup()
})

test('V7: the tool itself teaches when a deck ends in her decision, and when it is only a vote (the prompt does not repeat it)', async () => {
  const { app, agent, cleanup } = setup()
  const desc = toolsFor(app, agent).find((t) => t.name === 'show_slides')!.description
  assert.match(desc, /choice: una decisión suya, para tocar ahí mismo/)
  assert.match(desc, /Con entonces, Faro crea la pregunta \(no llames también a ask_person\)/)
  assert.match(desc, /Sin entonces, las opciones solo se muestran/)
  assert.doesNotMatch(systemPrompt(app, agent, toolsFor(app, agent), ''), /choice (con|sin) "entonces"/)
  // What the model is told after showing a deck never promises a PDF (there is no PDF button on the iPhone: V10).
  const c = app.conversations.create(agent.id)
  const r = await toolsFor(app, agent).find((t) => t.name === 'show_slides')!.run({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: 'bullets', title: 'y', bullets: ['z'] }] }, { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false })
  assert.doesNotMatch(r.content, /PDF/)
  await cleanup()
})

// ── V8 · a slip in long JSON ─────────────────────────────────────────────────────────────────────────────

test('V8: a trailing comma is forgiven; arithmetic in the JSON comes back with where and what to write', async () => {
  const { parseToolArgs } = await import('../src/tools/args.ts')
  // The live model's slip on a 5-slide deck: «], }».
  const ok = parseToolArgs('{"title":"Mayo","slides":[{"layout":"comparison","options":[{"name":"Sevilla","cons":["Calor", "Escala"], }, ], }]}')
  assert.ok('args' in ok && (ok.args.slides as unknown[]).length === 1)
  // A comma inside a string is never touched.
  const str = parseToolArgs('{"a":"x, }",}')
  assert.deepEqual('args' in str && str.args, { a: 'x, }' })
  const math = parseToolArgs('{"steps":[{"label":"Ahorro","value":470 - 180}]}')
  assert.ok('error' in math && /cerca del carácter \d+ .*hay una operación donde va un número: escribe el resultado/.test(math.error), JSON.stringify(math))
  assert.ok('error' in parseToolArgs('[1, 2]'))
  assert.deepEqual(parseToolArgs(''), { args: {} })
})
