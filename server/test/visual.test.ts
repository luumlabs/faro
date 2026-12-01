import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Visuals: lenient reading, strict checking (errors the model can act on), and the path from a tool call to
 * the chart the app draws.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { publicMessage } = await import('../src/agents/conversations.ts')
const { readBoard, readDeck, toNumber, binValues, LIMITS } = await import('../src/tools/visual-schema.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Chart, Issue } from '../src/tools/visual-schema.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const warnings = (issues: Issue[]) => issues.filter((i) => i.severity === 'warning')
const one = (chart: unknown): Chart => {
  const r = readBoard({ charts: [chart] })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  return r.value!.charts[0]!
}
const fails = (chart: unknown, path: string, pattern: RegExp) => {
  const r = readBoard({ charts: [chart] })
  assert.equal(r.value, undefined, 'should not be shown')
  const hit = errors(r.issues).find((i) => i.path === path && pattern.test(i.message))
  assert.ok(hit, `expected ${path} ~ ${pattern}, got:\n${r.issues.map((i) => `${i.path}: ${i.message}`).join('\n')}`)
}

test('numbers as models write them', () => {
  assert.equal(toNumber(1234.5), 1234.5)
  assert.equal(toNumber('1.234,5 €'), 1234.5)
  assert.equal(toNumber('$1,200.75'), 1200.75)
  assert.equal(toNumber('12%'), 12)
  assert.equal(toNumber('3 450'), 3450)
  assert.equal(toNumber('-0,25'), -0.25)
  assert.equal(toNumber('1.234.567'), 1234567)
  assert.equal(toNumber('1.234 €'), 1234)
  assert.equal(toNumber('1.25'), 1.25)
  // Outside a chart, a lone comma with three digits reads the Spanish way (in a chart it needs context: see below).
  assert.equal(toNumber('12,345'), 12.345)
  assert.equal(toNumber('12,345', 'en-US'), 12345)
  assert.equal(toNumber('mucho'), undefined)
  assert.equal(toNumber(Number.NaN), undefined)
})

test('bar: labels + series, rows of objects and Spanish aliases all read the same', () => {
  const a = one({ type: 'bar', title: 'Ventas', labels: ['Ene', 'Feb'], series: [{ name: 'A', values: [1, '2,5'] }] })
  assert.deepEqual(a, { type: 'bar', title: 'Ventas', labels: ['Ene', 'Feb'], series: [{ name: 'A', values: [1, 2.5] }] })
  const b = one({ type: 'barras horizontales', data: [{ mes: 'Ene', Ventas: 1, Gastos: 3 }, { mes: 'Feb', Ventas: 2, Gastos: 4 }], formato: 'x', currency: '€' })
  assert.equal(b.type, 'bar')
  assert.ok(b.type === 'bar' && b.horizontal)
  assert.ok(b.type === 'bar' && b.series.length === 2 && b.series[1]!.name === 'Gastos')
  assert.equal(b.type === 'bar' && b.format, 'currency')
  assert.equal(b.type === 'bar' && b.currency, 'EUR')
  const c = one({ type: 'tarta', labels: ['Casa', 'Comida'], values: [900, 300] })
  assert.deepEqual(c.type === 'pie' && c.slices, [{ label: 'Casa', value: 900 }, { label: 'Comida', value: 300 }])
})

test('bad charts come back with the path and how to fix it', () => {
  fails({ type: 'bar', labels: ['a', 'b', 'c'], series: [{ name: 'S', values: [1, 2] }] }, 'charts[0].series[0].values', /2 valores pero hay 3 etiquetas/)
  // A type there is no drawing for (a sankey is one now: a flow, server/test/hitos-y-flujo.test.ts).
  fails({ type: 'treemap', data: [] }, 'charts[0].type', /desconocido: usa bar, line/)
  fails({ type: 'map', data: [] }, 'charts[0].type', /mapas no están disponibles/)
  // A name every object inherits is no type either: the model hears which ones there are (it used to throw).
  for (const type of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) fails({ type, labels: ['a'], series: [{ name: 'S', values: [1] }] }, 'charts[0].type', /desconocido: usa bar, line/)
  fails({ type: 'line', labels: ['a'], series: [{ name: 'S', values: ['mucho'] }] }, 'charts[0].series[0].values[0]', /no es un número/)
  fails({ type: 'bar', labels: ['a'], series: Array.from({ length: 9 }, (_, i) => ({ name: `S${i}`, values: [i] })) }, 'charts[0].series', /máximo es 8.*«Otros»/)
  fails({ type: 'pie', slices: [{ label: 'a', value: 5 }, { label: 'b', value: -1 }] }, 'charts[0].slices[1]', /negativo/)
  fails({ type: 'bar', labels: Array.from({ length: 61 }, (_, i) => `c${i}`), series: [{ name: 'S', values: Array.from({ length: 61 }, () => 1) }] }, 'charts[0].labels', /máximo es 60/)
  fails({ type: 'radar', axes: ['a', 'b'], series: [{ name: 'S', values: [1, 2] }] }, 'charts[0].axes', /al menos 3 ejes/)
  fails({ type: 'gauge', value: 5, min: 10, max: 10 }, 'charts[0].max', /mayor que `min`/)
  fails({ type: 'heatmap', x: ['L', 'M'], y: ['a'], values: [[1, 2, 3]] }, 'charts[0].values[0]', /3 valores pero hay 2 columnas/)
  fails({ type: 'calendar', events: [{ date: '2026-02-30', title: 'x' }] }, 'charts[0].events[0].date', /no es una fecha válida/)
  fails({ type: 'calendar', events: [{ date: '2026-02-03', time: '25:00', title: 'x' }] }, 'charts[0].events[0].time', /HH:MM/)
  fails({ type: 'comparison', options: [{ name: 'A' }, { name: 'B' }], criteria: [{ label: 'Precio', values: ['1'] }] }, 'charts[0].criteria[0].values', /1 valores pero hay 2 opciones/)
  fails({ type: 'table', columns: ['a', 'b'], rows: [['x']] }, 'charts[0].rows[0]', /1 celdas pero hay 2 columnas/)
  fails({ type: 'tree', nodes: [{ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }] }, 'charts[0].nodes', /ciclo/)
  fails({ type: 'funnel', stages: [{ label: 'a', value: 1 }] }, 'charts[0].stages', /al menos 2 etapas/)
  // A chart without a type, or a board without charts.
  const r = readBoard({ title: 'x' })
  assert.match(errors(r.issues)[0]!.message, /Falta `charts`/)
})

test('warnings teach without blocking', () => {
  const r = readBoard({ charts: [{ type: 'pie', slices: Array.from({ length: 7 }, (_, i) => ({ label: `p${i}`, value: i + 1 })) }, { type: 'combo', labels: ['a', 'b'], series: [{ name: 'Ventas', kind: 'bar', values: [100000, 200000] }, { name: 'Margen', kind: 'line', values: [0.2, 0.3] }] }] })
  assert.ok(r.value)
  assert.ok(warnings(r.issues).some((i) => i.path === 'charts[0].slices' && /barras horizontales/.test(i.message)))
  assert.ok(warnings(r.issues).some((i) => i.path === 'charts[1].series' && /un solo eje/.test(i.message)))
})

test('habits of other chart libraries and of tool calling read too', () => {
  // Chart.js: data.labels + data.datasets[{ label, data }], options ignored.
  const cj = one({ type: 'bar', data: { labels: ['Ene', 'Feb'], datasets: [{ label: 'Ventas', data: [3, 4] }] }, options: { responsive: true } })
  assert.deepEqual(cj.type === 'bar' && cj.series, [{ name: 'Ventas', values: [3, 4] }])
  const dn = one({ type: 'doughnut', data: { labels: ['Casa', 'Comida'], datasets: [{ data: [900, 300] }] } })
  assert.deepEqual(dn.type === 'donut' && dn.slices, [{ label: 'Casa', value: 900 }, { label: 'Comida', value: 300 }])
  // Lists sent as JSON strings.
  const s = readBoard({ charts: JSON.stringify([{ type: 'line', labels: ['a', 'b'], series: [{ name: 'S', values: '[1, 2]' }] }]) })
  assert.deepEqual(errors(s.issues), [])
  assert.deepEqual(s.value!.charts[0]!.type === 'line' && s.value!.charts[0]!.series[0]!.values, [1, 2])
  assert.ok(readDeck({ title: 'x', slides: '[{"layout":"title","title":"x"},{"layout":"section","title":"y"}]' }).value)
  // "n/a" and dashes are gaps (with a lesson), not a failed chart.
  const gap = readBoard({ charts: [{ type: 'line', labels: ['a', 'b', 'c'], series: [{ name: 'S', values: [1, 'n/a', '—'] }] }] })
  assert.deepEqual(gap.value!.charts[0]!.type === 'line' && gap.value!.charts[0]!.series[0]!.values, [1, null, null])
  assert.ok(warnings(gap.issues).some((i) => /2 valores sin dato.*null/.test(i.message)))
  // Percent takes percents: shares written as fractions get a warning.
  const frac = readBoard({ charts: [{ type: 'pie', format: 'percent', slices: [{ label: 'a', value: 0.62 }, { label: 'b', value: 0.38 }] }, { type: 'gauge', value: 0.75, format: 'percent' }] })
  // Shares that add up to 1 are fractions beyond doubt: drawn ×100, and the model is told (V4).
  assert.ok(frac.issues.some((i) => i.severity === 'fixed' && i.path === 'charts[0].slices' && /×100/.test(i.message)))
  assert.deepEqual(frac.value!.charts[0]!.type === 'pie' && frac.value!.charts[0]!.slices.map((x) => x.value), [62, 38])
  assert.ok(warnings(frac.issues).some((i) => i.path === 'charts[1].value' && /multiplícala por 100/.test(i.message)))
  assert.equal(warnings(readBoard({ charts: [{ type: 'pie', format: 'percent', slices: [{ label: 'a', value: 62 }, { label: 'b', value: 38 }] }] }).issues).length, 0)
  // An empty table tells the model what to do instead.
  fails({ type: 'table', columns: ['a'], rows: [] }, 'charts[0].rows', /no tiene filas.*díselo a tu persona/)
})

test('every chart type reads from a minimal example', () => {
  const examples: unknown[] = [
    { type: 'line', labels: ['2026-01-01', '2026-02-01'], series: [{ name: 'S', values: [1, null] }], curve: 'step' },
    { type: 'area', labels: ['a', 'b'], series: [{ name: 'S', values: [1, 2] }, { name: 'T', values: [2, 3] }], stacked: true },
    { type: 'combo', labels: ['a', 'b'], series: [{ name: 'Real', kind: 'bar', values: [1, 2] }, { name: 'Meta', kind: 'line', values: [2, 2] }] },
    { type: 'donut', slices: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }], centerLabel: 'Total' },
    { type: 'scatter', series: [{ name: 'S', points: [{ x: 1, y: 2 }, [3, 4]] }] },
    { type: 'bubble', series: [{ name: 'S', points: [{ x: 1, y: 2, size: 3 }] }] },
    { type: 'histogram', values: [1, 2, 2, 3, 3, 3, 4, 9] },
    { type: 'heatmap', x: ['L', 'M'], y: ['9h', '10h'], values: [[1, 2], [3, null]] },
    { type: 'funnel', stages: [{ label: 'Visitas', value: 100 }, { label: 'Compras', value: 10 }] },
    { type: 'waterfall', steps: [{ label: 'Inicio', value: 100 }, { label: 'Gasto', value: -30 }, { label: 'Final', total: true }] },
    { type: 'radar', axes: ['a', 'b', 'c'], series: [{ name: 'S', values: [1, 2, 3] }], max: 5 },
    { type: 'gauge', value: 72, label: 'Ahorro' },
    { type: 'progress', items: [{ label: 'Viaje', value: 800, max: 2000 }] },
    { type: 'kpi', items: [{ label: 'Gasto', value: '1.234 €', delta: '-5%', goodWhen: 'down', trend: [1, 2, 3] }] },
    { type: 'table', columns: ['Producto', { label: 'Precio', format: 'currency', currency: 'USD' }], rows: [['A', '12.5'], ['B', 3]], total: true },
    { type: 'timeline', events: [{ date: '2026-03-01', title: 'b' }, { date: '2026-01-01', title: 'a', done: true }] },
    { type: 'versus', options: [{ name: 'A', pros: ['barato'], cons: ['lento'], highlight: true }, { name: 'B', pros: ['rápido'] }], criteria: [{ label: 'Precio', values: ['1 €', '2 €'] }] },
    { type: 'checklist', items: ['Pasaporte', { title: 'Seguro', status: 'hecho' }] },
    { type: 'agenda', events: [{ date: '2026-11-05T09:30', title: 'Dentista' }, { date: '2026-11-04', title: 'Cumple' }] },
    { type: 'organigrama', nodes: [{ id: 'ceo', label: 'Ana' }, { id: 'cto', label: 'Luis', parent: 'ceo' }] },
  ]
  for (const ex of examples) {
    const r = readBoard({ charts: [ex] })
    assert.deepEqual(errors(r.issues), [], `${JSON.stringify(ex)}\n${JSON.stringify(r.issues)}`)
  }
  const [line, , , , scatter, , hist, , , , , gauge, , kpi, table, timeline, cmp, steps, cal, tree] = examples.map((e) => readBoard({ charts: [e] }).value!.charts[0]!)
  assert.equal(line!.type === 'line' && line.curve, 'step')
  assert.deepEqual(scatter!.type === 'scatter' && scatter.series[0]!.points[1], { x: 3, y: 4 })
  assert.ok(hist!.type === 'histogram' && hist.bins.reduce((n, b) => n + b.count, 0) === 8)
  assert.equal(gauge!.type === 'gauge' && gauge.max, 100)
  assert.ok(kpi!.type === 'kpi' && kpi.items[0]!.value === 1234 && kpi.items[0]!.format === 'currency' && kpi.items[0]!.deltaFormat === 'percent' && kpi.items[0]!.goodWhen === 'down')
  assert.ok(table!.type === 'table' && table.rows[0]![1] === 12.5 && table.columns[1]!.currency === 'USD' && table.total)
  assert.ok(timeline!.type === 'timeline' && timeline.events[0]!.title === 'a')
  assert.ok(cmp!.type === 'comparison' && cmp.options[0]!.highlight && cmp.options[1]!.cons.length === 0)
  assert.ok(steps!.type === 'steps' && steps.style === 'checklist' && steps.items[0]!.status === 'todo' && steps.items[1]!.status === 'done')
  assert.ok(cal!.type === 'calendar' && cal.view === 'agenda' && cal.events[0]!.title === 'Cumple' && cal.events[1]!.time === '09:30')
  assert.ok(tree!.type === 'tree' && tree.root.label === 'Ana' && tree.root.children[0]!.label === 'Luis')
})

test('histogram bins are round and hold every value', () => {
  const bins = binValues([0.3, 1.7, 2.2, 4.9, 5, 7.25, 9.99])
  assert.equal(bins.reduce((n, b) => n + b.count, 0), 7)
  for (const b of bins) assert.ok(Number.isInteger(b.from * 4) && b.to > b.from)
  assert.ok(bins[0]!.from <= 0.3 && bins.at(-1)!.to >= 9.99)
})

test('decks: layouts, inline content, image ids from the conversation, and clear errors', () => {
  const images = { resolve: (ref: string) => (ref === 'last' ? 'img_b' : ['img_a', 'img_b'].includes(ref) ? ref : undefined) }
  const good = readDeck(
    {
      title: 'Plan 2027',
      slides: [
        { layout: 'portada', title: 'Plan 2027', kicker: 'Familia' },
        { layout: 'agenda', items: ['Dónde estamos', 'Qué haremos'] },
        { layout: 'bullets', title: 'Dónde estamos', bullets: ['Uno **clave**', { text: 'Dos', sub: ['a'] }] },
        { layout: 'two-columns', title: 'Antes y después', left: { heading: 'Antes', bullets: ['x'] }, right: 'Texto libre' },
        { layout: 'image', title: 'La casa', image: 'last' },
        { layout: 'quote', quote: 'Menos, pero mejor.', author: 'Dieter Rams' },
        { layout: 'big-number', value: 1250000, label: 'ahorro', format: 'compact' },
        { layout: 'chart', title: 'Gasto', chart: { type: 'bar', labels: ['a'], series: [{ name: 'S', values: [1] }] }, takeaway: 'Baja' },
        { layout: 'timeline', title: 'Hitos', events: [{ date: 'Q1', title: 'Arranque' }] },
        { layout: 'table', title: 'Precios', columns: ['a', 'b'], rows: [['x', 1]] },
        { layout: 'comparison', title: 'A o B', chart: { options: [{ name: 'A', pros: ['x'] }, { name: 'B', cons: ['y'] }] } },
        { layout: 'section', title: 'Parte 2' },
        { layout: 'closing', bullets: ['Llamar al banco'] },
      ],
    },
    images,
  )
  assert.deepEqual(errors(good.issues), [], JSON.stringify(good.issues))
  const deck = good.value!.deck
  assert.deepEqual(deck.slides.map((s) => s.layout), ['title', 'agenda', 'bullets', 'columns', 'image', 'quote', 'metric', 'chart', 'timeline', 'table', 'comparison', 'section', 'closing'])
  const img = deck.slides[4]!
  assert.equal(img.layout === 'image' && img.image, 'img_b')
  const metric = deck.slides[6]!
  assert.ok(metric.layout === 'metric' && metric.metrics[0]!.value === 1250000 && metric.metrics[0]!.format === 'compact')
  const tl = deck.slides[8]!
  assert.ok('chart' in tl && tl.chart.type === 'timeline' && tl.chart.title === undefined)
  const closing = deck.slides[12]!
  assert.equal(closing.title, 'Gracias')

  const bad = readDeck(
    {
      slides: [
        { layout: 'columns', title: 'x', left: ['a'] },
        { layout: 'image', image: 'img_zzz' },
        { layout: 'image', image: 'data:image/png;base64,AAAA' },
        { layout: 'chart', title: 'x' },
        { layout: 'bullets', title: 'Muchos', bullets: Array.from({ length: 13 }, (_, i) => `p${i}`) },
        { layout: 'confetti' },
      ],
    },
    images,
  )
  assert.equal(bad.value, undefined)
  const msgs = errors(bad.issues).map((i) => `${i.path}: ${i.message}`)
  for (const re of [/^title: Falta `title`/, /^slides\[0\]: El diseño `columns` necesita `left` y `right`/, /^slides\[1\]\.image: No hay ninguna imagen «img_zzz»/, /^slides\[2\]\.image: No hay ninguna imagen «data:image/, /^slides\[3\]\.chart: Falta `chart`/, /^slides\[4\]\.bullets: Hay 13 puntos/, /^slides\[5\]\.layout: «confetti» no es válido/]) {
    assert.ok(msgs.some((m) => re.test(m)), `${re}\n${msgs.join('\n')}`)
  }
  // One slide over the limit is not refused: the first 40 are shown, and the model is told how many there were.
  const long = readDeck({ title: 'x', slides: Array.from({ length: LIMITS.slides + 1 }, () => ({ layout: 'section', title: 's' })) })
  assert.equal(long.value?.deck.slides.length, LIMITS.slides)
  assert.ok(long.issues.some((i) => i.severity === 'fixed' && /41 diapositivas.*máximo/.test(i.message)))
  // A picture may also be named by its whole address: it is read as that address, for the tool to fetch (test/enlaces-con-foto.test.ts).
  const web = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: 'image', image: 'https://example.com/a.png' }] }, images)
  assert.deepEqual(errors(web.issues), [])
  assert.equal((web.value!.deck.slides[1] as { image: string }).image, 'https://example.com/a.png')
  // `steps` is a first-class slide layout; a chart-only type used as a layout (e.g. `progress`) still becomes a chart slide.
  const steps = readDeck({ title: 'x', slides: [{ layout: 'title', title: 'x' }, { layout: 'steps', title: 'Medidas', items: ['Uno', 'Dos'] }, { layout: 'progress', title: 'Metas', items: [{ label: 'Ahorro', value: 50, max: 100 }] }] })
  assert.deepEqual(errors(steps.issues), [])
  const st = steps.value!.deck.slides[1]!
  assert.ok(st.layout === 'steps' && st.title === 'Medidas' && st.items.length === 2)
  const pr = steps.value!.deck.slides[2]!
  assert.ok(pr.layout === 'chart' && pr.chart.type === 'progress' && pr.title === 'Metas' && pr.chart.title === undefined)
})

// ── From the tool call to what the app draws ──

type Reply = { content?: string; toolCalls?: { id: string; name: string; arguments: string }[] }
const script: Reply[] = []
const requests: ChatRequest[] = []
PROVIDERS.push({
  id: 'fake-visual',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    const r = script.shift() ?? { content: 'Listo.' }
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.content ?? '', toolCalls: r.toolCalls } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function setup() {
  script.length = 0
  requests.length = 0
  const dir = mkdtempSync(join(tmpdir(), 'faro-visual-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-visual', model: 'm' })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-visual', model: 'm', reasoning: 'off' })
  return { app, agent, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('show_chart: the spec rides on the tool message and reaches the app; errors go back to the model', async () => {
  const { app, agent, cleanup } = setup()
  assert.ok(agent.tools.includes('visuals'))
  const names = toolsFor(app, agent).map((t) => t.name)
  for (const n of ['show_chart', 'show_table', 'show_slides']) assert.ok(names.includes(n), n)
  const c = app.conversations.create(agent.id)
  const chart = { charts: [{ type: 'bar', title: 'Gasto por mes', labels: ['Sep', 'Oct'], series: [{ name: 'Gasto', values: [820, 760] }], format: 'currency', currency: 'EUR' }] }
  script.push(
    { toolCalls: [{ id: 'c1', name: 'show_chart', arguments: JSON.stringify({ charts: [{ type: 'bar', labels: ['a'], series: [{ name: 'S', values: [1, 2] }] }] }) }] },
    { toolCalls: [{ id: 'c2', name: 'show_chart', arguments: JSON.stringify(chart) }] },
    { content: 'Octubre bajó un 7 %.' },
  )
  await app.runtime.turn(c.id, { text: 'Enséñame mi gasto', source: 'mac' }, { depth: 0 })
  const tools = app.conversations.messages(c.id).filter((m) => m.role === 'tool')
  assert.equal(tools.length, 2)
  assert.match(tools[0]!.content, /No se mostró nada.*\n- charts\[0\]\.series\[0\]\.values: La serie «S» tiene 2 valores pero hay 1 etiquetas/)
  assert.equal(tools[0]!.meta, undefined)
  assert.match(tools[1]!.content, /^Mostré a tu persona la gráfica «Gasto por mes» \(barras · 2 × 1 serie\)/)
  const visual = tools[1]!.meta?.visual as any
  assert.equal(visual.kind, 'board')
  assert.equal(visual.locale, 'es')
  assert.deepEqual(visual.charts[0].series[0].values, [820, 760])
  // Clients get the visual (and never the rest of meta).
  const pub = publicMessage(tools[1]!) as any
  assert.deepEqual(pub.visual, visual)
  assert.equal(pub.meta, undefined)
  // The model saw the error list on its next request, not the drawn spec.
  const toolMsgs = requests[1]!.messages.filter((m) => m.role === 'tool')
  assert.match(toolMsgs[0]!.content, /corrige esto/)
  cleanup()
})

test('show_slides: image slides only take this conversation’s images; the prompt teaches visuals only to agents that have them', async () => {
  const { app, agent, cleanup } = setup()
  const c = app.conversations.create(agent.id)
  const img = app.conversations.saveImage(Buffer.from('png'), 'image/png')
  app.conversations.add(c.id, { role: 'tool', content: 'Imagen creada', toolCallId: 'x', toolName: 'image_generate', source: 'tool', images: [img] })
  const tool = toolsFor(app, agent).find((t) => t.name === 'show_slides')!
  const ctx = { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  const ok = await tool.run({ title: 'Casa', slides: [{ layout: 'title', title: 'Casa' }, { layout: 'image', image: img.id, title: 'Fachada' }, { layout: 'image', image: 'last' }] }, ctx)
  assert.equal(ok.visual?.kind, 'deck')
  assert.match(ok.content, /3 diapositivas: portada, imagen/)
  const other = app.conversations.create(agent.id)
  const no = await tool.run({ title: 'Casa', slides: [{ layout: 'title', title: 'Casa' }, { layout: 'image', image: img.id }] }, { ...ctx, conversationId: other.id })
  assert.equal(no.visual, undefined)
  assert.match(no.content, /No hay ninguna imagen/)

  const prompt = systemPrompt(app, agent, toolsFor(app, agent), '')
  // The guide only says when to draw: the shapes live in each tool's description, once.
  const guide = prompt.slice(prompt.indexOf('# Mostrar en vez de enumerar')).split('\n\n')[0]!
  assert.match(guide, /^# Mostrar en vez de enumerar\n/)
  // (23 Nov 2026: from 600 to 900. The guide names the pieces there are, as a fact about her and a list of what
  // exists, without their shapes: 859 characters with the line on her files.)
  assert.ok(guide.length < 900, `the visuals guide is ${guide.length} characters: the shapes belong in the tools`)
  assert.doesNotMatch(guide, /\{"/, 'no example calls in the prompt')
  // The shapes the tool teaches are calls that draw cleanly: no errors, no warnings.
  const shapes = toolsFor(app, agent).find((t) => t.name === 'show_chart')!.description
  for (const json of ['{"type":"bar","labels":["Ene","Feb"],"series":[{"name":"Ventas","values":[10,12]}]}', '{"type":"table","columns":["Producto",{"label":"Precio","format":"currency","currency":"EUR"}],"rows":[["A",12.5]]}']) {
    assert.ok(shapes.includes(json.slice(json.indexOf(',') + 1, -1)), `the description shows ${json}`)
    const r = readBoard({ charts: [JSON.parse(json)] })
    assert.ok(r.value, json)
    assert.deepEqual(r.issues, [], json)
  }
  const plain = app.agents.create({ template: 'mac', provider: 'fake-visual', model: 'm' })
  assert.doesNotMatch(systemPrompt(app, plain, toolsFor(app, plain), ''), /show_chart/)
  cleanup()
})

test('what the visual tools teach draws clean, through a turn: a flow and milestones; a slide with notes and its trend', async () => {
  const { app, agent, cleanup } = setup()
  const tools = toolsFor(app, agent).filter((t) => t.group === 'visuals')
  // What the three tools cost on every turn: raised on purpose only (22 Nov 2026: quadrant, diagram, and 7 editorial
  // slide layouts: split, cards, steps, versus, callout, gallery, links).
  const cost = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))).length
  assert.ok(cost <= 6_500, `the three visual tools are ${cost} characters, over 6 500`)
  const guide = tools.find((t) => t.name === 'show_chart')!.description
  for (const said of ['"marks"?: [{"at": etiqueta,"label": hito}]', 'flow (sankey): {"links":[{"from","to","value"}]}', '"quote"?: frase literal de la página']) assert.ok(guide.includes(said), said)
  // What the chat shows as its numbers and not as a picture says so: only the 3D ones (calendar and tree are drawn now).
  for (const kind of ['scatter3d']) assert.match(guide.split('\n').find((l) => l.startsWith(`- ${kind}`)) ?? '', / \(en tabla\)$/, kind)
  assert.equal(guide.match(/en tabla/g)?.length, 1)
  // Her photos («fotos:…») are named by mac_find_files, which says how to show them: the guide every agent that draws
  // reads does not name them.
  assert.doesNotMatch(guide, /fotos/)
  const slides = tools.find((t) => t.name === 'show_slides')!.description
  for (const said of ['"notes"?: del orador', '"trend"?: [números]']) assert.ok(slides.includes(said), said)
  const c = app.conversations.create(agent.id)
  const flow = { type: 'flow', title: 'Adónde fue la nómina', format: 'currency', currency: 'EUR', links: [{ from: 'Nómina', to: 'Casa', value: 900 }, { from: 'Nómina', to: 'Comida', value: 400 }, { from: 'Casa', to: 'Alquiler', value: 750 }, { from: 'Casa', to: 'Luz', value: 150 }] }
  const bar = { type: 'bar', title: 'Visitas', labels: ['Jul', 'Ago', 'Sep'], series: [{ name: 'Visitas', values: [120, 340, 180] }], marks: [{ at: 'Ago', label: 'Rebajas' }] }
  script.push({ toolCalls: [{ id: 'f1', name: 'show_chart', arguments: JSON.stringify({ title: 'Agosto', charts: [flow, bar] }) }] }, { content: 'Casi todo fue a casa.' })
  await app.runtime.turn(c.id, { text: 'Enséñame adónde fue el dinero', source: 'mac' }, { depth: 0 })
  const shown = app.conversations.messages(c.id).find((m) => m.role === 'tool')!
  assert.match(shown.content, /^Mostré a tu persona un tablero «Agosto» con «Adónde fue la nómina» \(flujo/)
  assert.doesNotMatch(shown.content, /Avisos|corregí/)
  const visual = shown.meta?.visual as any
  assert.equal(visual.charts[0].type, 'flow')
  assert.equal(visual.charts[0].links.length, 4)
  assert.deepEqual(visual.charts[1].marks, [{ at: 'Ago', label: 'Rebajas' }])
  const deck = readDeck({ title: 'Mes', slides: [{ layout: 'title', title: 'Mes' }, { layout: 'metric', title: 'Ahorro', notes: 'Subió tres meses seguidos.', metrics: [{ value: 420, label: 'ahorrado', format: 'currency', currency: 'EUR', trend: [180, 260, 420] }] }] })
  assert.deepEqual(deck.issues, [])
  const metric = deck.value!.deck.slides[1] as any
  assert.equal(metric.notes, 'Subió tres meses seguidos.')
  assert.deepEqual(metric.metrics[0].trend, [180, 260, 420])
  // Her files are named only to an agent that can find them; one that only draws gets the rest of the guide.
  assert.match(systemPrompt(app, agent, toolsFor(app, agent), ''), /mac_find_files\) se ven y suenan en su chat/)
  const research = app.agents.create({ template: 'research', provider: 'fake-visual', model: 'm' })
  const theirs = systemPrompt(app, research, toolsFor(app, research), '')
  assert.match(theirs, /se abre en su lector/)
  assert.doesNotMatch(theirs, /mac_find_files/)
  cleanup()
})

test('upgrade: Solo Faro retires legacy specialists while main keeps visuals', () => {
  const { app, agent, cleanup } = setup()
  const old = (template: string) => app.agents.create({ template, provider: 'fake-visual', model: 'm', tools: ['memory', 'tasks', 'notify'] })
  const shopping = old('shopping')
  const agenda = old('agenda')
  app.db.setSetting('upgrade.groups.v5', false)
  app.seed()
  // Solo Faro archives legacy specialists on seed while preserving main's visuals capability.
  assert.ok(app.agents.get(agent.id).tools.includes('visuals'))
  assert.equal(app.agents.list().length, 1)
  assert.equal(app.db.get<{ archived: number }>('SELECT archived FROM agents WHERE id = ?', shopping.id)?.archived, 1)
  assert.equal(app.db.get<{ archived: number }>('SELECT archived FROM agents WHERE id = ?', agenda.id)?.archived, 1)
  cleanup()
})

test('upgrade: the existing main agent gets visuals once', () => {
  const { app, agent, cleanup } = setup()
  app.agents.update(agent.id, { tools: agent.tools.filter((t) => t !== 'visuals') })
  app.db.setSetting('upgrade.groups.v4', false)
  app.seed()
  assert.ok(app.agents.get(agent.id).tools.includes('visuals'))
  // Once: a person who then turns it off for this agent keeps it off.
  app.agents.update(agent.id, { tools: app.agents.get(agent.id).tools.filter((t) => t !== 'visuals') })
  app.seed()
  assert.ok(!app.agents.get(agent.id).tools.includes('visuals'))
  cleanup()
})

test('a calendar\'s hours are read as a clock of twelve or of twenty-four writes them, and kept as HH:MM', () => {
  const event = (time: string, end?: string) => {
    const r = readBoard({ charts: [{ type: 'calendar', events: [{ date: '2026-11-24', time, ...(end ? { end } : {}), title: 'Cena con Lucía' }] }] })
    assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
    const ev = (r.value!.charts[0] as Extract<Chart, { type: 'calendar' }>).events[0]!
    return [ev.time, ev.end]
  }
  assert.deepEqual(event('2:00 p. m.', '4:30 p. m.'), ['14:00', '16:30'])
  assert.deepEqual(event('9 PM'), ['21:00', undefined])
  assert.deepEqual(event('12:15 a.m.'), ['00:15', undefined])
  assert.deepEqual(event('14h30', '16 h'), ['14:30', '16:00'])
  assert.deepEqual(event('9.05'), ['09:05', undefined])
  assert.deepEqual(event('09:30'), ['09:30', undefined])
  // What is no hour is still said to be none, with the way to write it.
  fails({ type: 'calendar', events: [{ date: '2026-11-24', time: '13:00 p. m.', title: 'x' }] }, 'charts[0].events[0].time', /HH:MM/)
  fails({ type: 'calendar', events: [{ date: '2026-11-24', time: 'al mediodía', title: 'x' }] }, 'charts[0].events[0].time', /HH:MM/)
})

test('the pieces the prompt names in Spanish are read by those names too: «cifras» are figures', () => {
  assert.equal(one({ type: 'cifras', items: [{ label: 'Ahorro', value: 1240 }] }).type, 'kpi')
  assert.equal(one({ type: 'Cifra', items: [{ label: 'Recibos', value: 14 }] }).type, 'kpi')
  // On a slide, a layout of that name is still the slide of figures, not a piece inside a chart slide.
  const r = readDeck({ title: 'x', slides: [{ layout: 'cifras', metrics: [{ value: 3, label: 'Días' }] }] })
  assert.equal(r.value!.deck.slides[0]!.layout, 'metric')
})
