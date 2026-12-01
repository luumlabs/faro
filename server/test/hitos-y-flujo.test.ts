import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * docs/visual/diseno-visuales.md §2.1–2.2 and §5.1 (V4 of critica.md §11.4), what the server reads of milestones and
 * flows:
 *   - `marks` on bars, lines and combos: a milestone written wrong never stops a chart, it is left out with a warning;
 *   - the `flow` chart (a sankey): pairs written twice are summed, a flow of nothing is left out, and a flow to
 *     itself, a circle, too many names, flows or columns cannot be drawn and say how to fix it.
 * Invented figures only.
 */

process.env.FARO_SECRETS = 'file'

const { readBoard, readDeck, describeChart, flowShape, CHART_TYPE_NAMES, LIMITS } = await import('../src/tools/visual-schema.ts')

import type { BarChart, Chart, ComboChart, FlowChart, Issue, LineChart } from '../src/tools/visual-schema.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const warnings = (issues: Issue[]) => issues.filter((i) => i.severity === 'warning')
const months = ['Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov']
const series = [{ name: 'Gasto', values: [1100, 1320, 980, 1210, 1240, 840] }]
const one = (chart: Record<string, unknown>) => {
  const r = readBoard({ charts: [chart] })
  return { chart: r.value?.charts[0] as Chart | undefined, issues: r.issues }
}

// ── Milestones ──

test('marks: bars, lines and combos keep their milestones, on the label as the axis writes it', () => {
  const marks = [{ at: 'Ago', label: 'rebajas' }, { at: 'Oct', label: 'subida del alquiler' }]
  const bar = one({ type: 'bar', labels: months, series, marks })
  assert.deepEqual((bar.chart as BarChart).marks, marks)
  assert.deepEqual(bar.issues, [])
  const line = one({ type: 'line', labels: months, series, marks })
  assert.deepEqual((line.chart as LineChart).marks, marks)
  const area = one({ type: 'area', labels: months, series, marks })
  assert.deepEqual((area.chart as LineChart).marks, marks)
  const combo = one({ type: 'combo', labels: months, series: [{ ...series[0], kind: 'bar' }, { name: 'Media', values: [1000, 1100, 1050, 1080, 1150, 1000], kind: 'line' }], marks })
  assert.deepEqual((combo.chart as ComboChart).marks, marks)
  // Other capitals or accents are the same label, written as the axis writes it.
  assert.deepEqual((one({ type: 'bar', labels: months, series, marks: [{ at: 'ago', label: 'rebajas' }] }).chart as BarChart).marks, [{ at: 'Ago', label: 'rebajas' }])
  // A chart without milestones has none.
  assert.equal('marks' in one({ type: 'bar', labels: months, series }).chart!, false)
})

test('marks: under any of their names, with their own names for where and what', () => {
  for (const field of ['marks', 'annotations', 'anotaciones', 'hitos', 'events', 'eventos']) {
    const r = one({ type: 'bar', labels: months, series, [field]: [{ at: 'Ago', label: 'rebajas' }] })
    assert.deepEqual((r.chart as BarChart).marks, [{ at: 'Ago', label: 'rebajas' }], field)
  }
  const ats = ['at', 'x', 'category', 'categoria', 'date', 'fecha', 'en']
  const labels = ['label', 'text', 'title', 'texto', 'nota']
  ats.forEach((a, i) => {
    const l = labels[i % labels.length]!
    const r = one({ type: 'line', labels: months, series, marks: [{ [a]: 'Sep', [l]: 'vacaciones' }] })
    assert.deepEqual((r.chart as LineChart).marks, [{ at: 'Sep', label: 'vacaciones' }], `${a} + ${l}`)
  })
  // Sent as a JSON string, or as a single object, they are read as what they say.
  assert.deepEqual((one({ type: 'bar', labels: months, series, marks: JSON.stringify([{ at: 'Jul', label: 'x' }]) }).chart as BarChart).marks, [{ at: 'Jul', label: 'x' }])
  assert.deepEqual((one({ type: 'bar', labels: months, series, marks: { at: 'Jul', label: 'x' } }).chart as BarChart).marks, [{ at: 'Jul', label: 'x' }])
})

test('marks written wrong are warnings, and the chart is shown: no such label, twice on one, a broken one, more than 12', () => {
  const r = one({
    type: 'bar',
    labels: months,
    series,
    marks: [{ at: 'Ago', label: 'rebajas' }, { at: 'Dic', label: 'navidad' }, { at: 'Ago', label: 'otra vez' }, 'suelto', { at: 'Sep' }, { label: 'sin sitio' }],
  })
  assert.ok(r.chart, 'the chart is shown')
  assert.equal(errors(r.issues).length, 0)
  assert.deepEqual((r.chart as BarChart).marks, [{ at: 'Ago', label: 'rebajas' }])
  const said = warnings(r.issues).map((i) => `${i.path}: ${i.message}`)
  assert.deepEqual(said, [
    'charts[0].marks[1].at: «Dic» no es ninguna etiqueta del eje; ese hito no se dibuja.',
    'charts[0].marks[2]: Ya hay un hito en «Ago»; dejo el primero.',
    'charts[0].marks[3]: Cada hito es { "at": una de las etiquetas, "label": "qué pasó" }; lo dejo fuera.',
    'charts[0].marks[4]: Un hito necesita "at" (una de las etiquetas) y "label"; lo dejo fuera.',
    'charts[0].marks[5]: Un hito necesita "at" (una de las etiquetas) y "label"; lo dejo fuera.',
  ])
  // More than twelve: the first twelve.
  const labels = Array.from({ length: 20 }, (_, i) => `D${i + 1}`)
  const many = one({ type: 'line', labels, series: [{ name: 'x', values: labels.map((_, i) => i) }], marks: labels.slice(0, 15).map((at) => ({ at, label: `hito ${at}` })) })
  assert.equal((many.chart as LineChart).marks!.length, LIMITS.marks)
  assert.deepEqual((many.chart as LineChart).marks!.at(-1), { at: 'D12', label: 'hito D12' })
  assert.ok(warnings(many.issues).some((i) => i.path === 'charts[0].marks' && i.message === '15 hitos son muchos; dibujo los 12 primeros.'))
  // Not a list at all: one warning, the chart as it is.
  const odd = one({ type: 'bar', labels: months, series, marks: 'rebajas en agosto' })
  assert.ok(odd.chart && !('marks' in odd.chart))
  assert.equal(warnings(odd.issues).length, 1)
  assert.equal(errors(odd.issues).length, 0)
})

test('a milestone\'s words are cut at 60 characters', () => {
  const long = 'Empezaron las rebajas de verano y se fue medio sueldo en ropa y zapatos'
  const r = one({ type: 'bar', labels: months, series, marks: [{ at: 'Jul', label: long }] })
  const label = (r.chart as BarChart).marks![0]!.label
  assert.ok(label.length <= 60, label)
  assert.ok(long.startsWith(label.replace(/…$/, '')), label)
})

// ── Flows ──

const salary = [
  { from: 'Nómina', to: 'Casa', value: 1200 },
  { from: 'Nómina', to: 'Ahorro', value: 500 },
  { from: 'Extras', to: 'Ahorro', value: 300 },
  { from: 'Casa', to: 'Alquiler', value: 850 },
  { from: 'Casa', to: 'Comida', value: 350 },
]

test('a flow is a chart: its name, its aliases, its own reader; d3\'s way of writing it too', () => {
  assert.equal(CHART_TYPE_NAMES.flow, 'flujo')
  const r = one({ type: 'flow', title: 'A dónde va el sueldo', format: 'currency', currency: 'EUR', links: salary })
  assert.deepEqual(r.issues, [])
  const f = r.chart as FlowChart
  assert.equal(f.type, 'flow')
  assert.deepEqual(f.links, salary)
  assert.equal(f.format, 'currency')
  assert.equal(describeChart(f), '«A dónde va el sueldo» (flujo · 5 flujos)')
  for (const type of ['flow', 'flows', 'sankey', 'Sankey', 'flujo', 'flujos', 'alluvial', 'aluvial']) assert.equal(one({ type, links: salary }).chart?.type, 'flow', type)
  // Its ends and its value under their other names; numbers written as people write them.
  const named = one({ type: 'sankey', flujos: [{ source: 'Nómina', target: 'Casa', valor: '1.234,5 €' }, { de: 'Casa', a: 'Comida', amount: 300 }, { origen: 'Casa', destino: 'Luz', cantidad: '45' }] })
  assert.deepEqual(errors(named.issues), [])
  assert.deepEqual((named.chart as FlowChart).links, [
    { from: 'Nómina', to: 'Casa', value: 1234.5 },
    { from: 'Casa', to: 'Comida', value: 300 },
    { from: 'Casa', to: 'Luz', value: 45 },
  ])
  // d3-sankey's habit: nodes, and links whose ends are their positions.
  const d3 = one({ type: 'sankey', nodes: [{ name: 'Nómina' }, { name: 'Casa' }, { name: 'Ahorro' }], links: [{ source: 0, target: 1, value: 1200 }, { source: 0, target: 2, value: 500 }] })
  assert.deepEqual((d3.chart as FlowChart).links, [
    { from: 'Nómina', to: 'Casa', value: 1200 },
    { from: 'Nómina', to: 'Ahorro', value: 500 },
  ])
  // In a deck, as a slide's layout.
  const deck = readDeck({ title: 'Mes', slides: [{ layout: 'title', title: 'Mes' }, { layout: 'sankey', title: 'El sueldo', links: salary }] })
  const slide = deck.value!.deck.slides[1]!
  assert.equal(slide.layout, 'chart')
  assert.equal('chart' in slide && slide.chart.type, 'flow')
})

test('a pair written twice is one flow with both summed, and the model is told', () => {
  const r = one({ type: 'flow', links: [...salary, { from: 'Casa', to: 'Alquiler', value: 50 }, { from: 'Casa', to: 'Alquiler', value: 25.5 }] })
  const f = r.chart as FlowChart
  assert.equal(f.links.length, 5)
  assert.equal(f.links.find((l) => l.from === 'Casa' && l.to === 'Alquiler')!.value, 925.5)
  assert.deepEqual(
    r.issues.filter((i) => i.severity === 'fixed').map((i) => i.message),
    ['Había 3 flujos de «Casa» a «Alquiler»; los sumé en uno.'],
  )
})

test('a flow of nothing or less is left out with a warning; with none left, the flows are missing', () => {
  const r = one({ type: 'flow', links: [...salary, { from: 'Casa', to: 'Gimnasio', value: 0 }, { from: 'Casa', to: 'Deudas', value: -40 }] })
  assert.equal((r.chart as FlowChart).links.length, 5)
  assert.equal(warnings(r.issues).filter((i) => i.message === 'Un flujo de 0 o negativo no se dibuja; lo dejo fuera.').length, 2)
  assert.equal(errors(r.issues).length, 0)
  const none = one({ type: 'flow', links: [{ from: 'a', to: 'b', value: 0 }] })
  assert.equal(none.chart, undefined)
  assert.deepEqual(errors(none.issues).map((i) => i.message), ['Faltan los flujos: "links": [{ "from": "Nómina", "to": "Alquiler", "value": 850 }].'])
  assert.ok(errors(one({ type: 'flow' }).issues).some((i) => /Faltan los flujos/.test(i.message)))
})

test('what cannot be drawn is an error that says how to fix it', () => {
  const said = (links: unknown) => errors(one({ type: 'flow', links }).issues).map((i) => i.message)
  assert.deepEqual(said([...salary, { from: 'Casa', to: 'Casa', value: 5 }]), ['«Casa» va a sí mismo: un flujo va de un sitio a otro.'])
  assert.deepEqual(said([...salary, 'suelto']), ['Cada flujo es { "from": "Nómina", "to": "Alquiler", "value": 850 }.'])
  assert.deepEqual(said([{ to: 'Casa', value: 1 }, { from: 'Casa', value: 1 }]), ['Falta "from" (de dónde sale).', 'Falta "to" (adónde va).'])
  assert.deepEqual(said([{ from: 'Casa', to: 'Luz' }]), ['Falta "value" (cuánto va de «Casa» a «Luz»).'])
  // A circle, named in the order it goes round, from its first name.
  assert.deepEqual(said([{ from: 'Nómina', to: 'Casa', value: 1 }, { from: 'Casa', to: 'Comida', value: 1 }, { from: 'Comida', to: 'Nómina', value: 1 }, { from: 'Comida', to: 'Mercado', value: 1 }]), ['Los flujos forman un círculo (Nómina → Casa → Comida → Nómina); un flujo va en una dirección.'])
  assert.deepEqual(said([{ from: 'a', to: 'b', value: 1 }, { from: 'b', to: 'a', value: 1 }]), ['Los flujos forman un círculo (a → b → a); un flujo va en una dirección.'])
  // Twenty-five names.
  const wide = Array.from({ length: 24 }, (_, i) => ({ from: 'Sueldo', to: `Gasto ${i + 1}`, value: i + 1 }))
  assert.deepEqual(said(wide), ['Hay 25 nombres; el máximo es 24. Junta los pequeños en «Otros».'])
  assert.deepEqual(said(wide.slice(0, 23)), [], 'twenty-four are drawn')
  // Six columns from one end to the other.
  const chain = (n: number) => Array.from({ length: n - 1 }, (_, i) => ({ from: `P${i}`, to: `P${i + 1}`, value: 10 }))
  assert.deepEqual(said(chain(6)), ['Hay 6 pasos de un extremo a otro; el máximo es 5.'])
  assert.deepEqual(said(chain(5)), [])
  // Forty-one flows, every pair a different one (7 and 17 share nothing), between twenty-four names.
  const lots = Array.from({ length: 41 }, (_, i) => ({ from: `A${i % 7}`, to: `B${i % 17}`, value: 1 + i }))
  assert.deepEqual(said(lots), ['Hay 41 flujos; el máximo es 40. Junta los pequeños en «Otros».'])
  assert.deepEqual(said(lots.slice(0, 40)), [])
})

test('a name in between that gives more or less than it gets is drawn with the larger, and the model is told', () => {
  const r = one({ type: 'flow', links: [{ from: 'Nómina', to: 'Casa', value: 1000 }, { from: 'Casa', to: 'Alquiler', value: 850 }, { from: 'Casa', to: 'Comida', value: 250 }] })
  assert.ok(r.chart)
  assert.deepEqual(warnings(r.issues).map((i) => i.message), ['«Casa» reparte 1100 y recibe 1000: se dibuja con la mayor de las dos.'])
  // Within 1 %, nothing to say.
  assert.deepEqual(warnings(one({ type: 'flow', links: [{ from: 'Nómina', to: 'Casa', value: 1000 }, { from: 'Casa', to: 'Alquiler', value: 1005 }] }).issues), [])
})

test('the shape of a flow: its columns are its longest path plus one', () => {
  assert.deepEqual(flowShape(salary), { columns: 3 })
  assert.deepEqual(flowShape([{ from: 'a', to: 'b', value: 1 }]), { columns: 2 })
  // Across a shortcut, the longest path decides.
  assert.deepEqual(flowShape([{ from: 'a', to: 'b', value: 1 }, { from: 'b', to: 'c', value: 1 }, { from: 'a', to: 'c', value: 1 }]), { columns: 3 })
})
