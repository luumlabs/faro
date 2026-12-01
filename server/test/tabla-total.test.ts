import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readBoard, readDeck, type TableChart } from '../src/tools/visual-schema.ts'
import { cleanupVisualApps, visualApp } from './support/visual-app.ts'

/*
 * A table that asks for its total ends in a row that adds up. The chat writes a table's last row bold under a rule, as
 * its sum: when the model sent `total` with its rows alone, «Sábado 96 €» read as what five nights cost. The reader
 * now makes the row (shared/table-total.ts) unless the model wrote it, by its word or by its sums. Invented data only.
 */

after(cleanupVisualApps)

const tableOf = (piece: Record<string, unknown>) => {
  const r = readBoard({ charts: [{ type: 'table', ...piece }] })
  assert.ok(r.value, JSON.stringify(r.issues))
  const t = r.value.charts[0] as TableChart
  assert.equal(t.type, 'table')
  return t
}

/** «Las noches» of the house board the critic saw: five nights at 96 €, `total` and no row of totals. */
const NIGHTS = { title: 'Las noches', columns: ['Noche', { label: 'Precio', format: 'currency', currency: 'EUR' }], rows: [['Martes', 96], ['Miércoles', 96], ['Jueves', 96], ['Viernes', 96], ['Sábado', 96]], total: true }

test('five nights at 96 € with a total end in «Total 480 €», not in Saturday', () => {
  const t = tableOf(NIGHTS)
  assert.equal(t.rows.length, 6)
  assert.deepEqual(t.rows.at(-1), ['Total', 480])
  assert.deepEqual(t.rows[4], ['Sábado', 96], 'Saturday stays a night like the others')
})

test('a total the model wrote is kept as it is: by its word, or by its sums under another name', () => {
  const said = tableOf({ ...NIGHTS, rows: [...NIGHTS.rows, ['Total', 480]] })
  assert.equal(said.rows.length, 6, 'no second total under «Total»')
  const plural = tableOf({ ...NIGHTS, rows: [...NIGHTS.rows, ['Totales', 480]] })
  assert.equal(plural.rows.length, 6)
  const named = tableOf({ ...NIGHTS, rows: [...NIGHTS.rows, ['Las cinco noches', 480]] })
  assert.deepEqual(named.rows.at(-1), ['Las cinco noches', 480], 'a row that is the sum of those above is the total, whatever it is called')
  // Without `total`, nothing is added: a table is the rows it was given.
  const plain = tableOf({ ...NIGHTS, total: undefined })
  assert.equal(plain.rows.length, 5)
  assert.ok(!plain.total)
})

test('the made row adds amounts and counts, and leaves dates, words and shares blank', () => {
  // «Reservas», the slide the critic saw: «Teleférico 41,00 €» read as the cost of the whole trip.
  const t = tableOf({
    columns: ['Qué', 'Cuándo', { label: 'Precio', format: 'currency', currency: 'EUR' }, { label: 'Plazas', format: 'integer' }, { label: 'Del total', format: 'percent' }],
    rows: [
      ['Vuelo ida', '2026-11-24', 120, 2, 25],
      ['Hotel Mirador', '2026-11-24', 223.4, 2, 47],
      ['Coche', '2026-11-24', 95, 1, 20],
      ['Teleférico', '2026-11-26', 41, 2, 8],
    ],
    total: true,
  })
  assert.deepEqual(t.rows.at(-1), ['Total', null, 479.4, 7, null])
  assert.equal(t.columns[1]!.format, 'date', 'the dates are still dates')
})

test('a table of numbers alone gets its sums with no word; one with nothing to add gets no row', () => {
  const numbers = tableOf({ columns: ['Enero', 'Febrero'], rows: [[10, 20], [5, 2.5]], total: true })
  assert.deepEqual(numbers.rows.at(-1), [15, 22.5])
  const words = tableOf({ columns: ['Quién', 'Qué'], rows: [['Marta', 'pan'], ['Leo', 'fruta']], total: true })
  assert.equal(words.rows.length, 2)
})

test('a slide that is a table, and show_table, end in the same total', async () => {
  const deck = readDeck({
    title: 'Tenerife',
    slides: [{ layout: 'table', title: 'Reservas', columns: ['Qué', { label: 'Precio', format: 'currency', currency: 'EUR' }], rows: [['Vuelo ida', 120], ['Hotel Mirador', 223.4], ['Coche', 95], ['Teleférico', 41]], total: true }],
  })
  const slide = deck.value!.deck.slides[0]!
  assert.ok('chart' in slide && slide.chart.type === 'table')
  assert.deepEqual((slide.chart as TableChart).rows.at(-1), ['Total', 479.4])

  const kit = visualApp()
  const r = await kit.tool('show_table').run({ ...NIGHTS }, kit.ctx)
  const v = r.visual as { kind: 'board'; charts: TableChart[] }
  assert.deepEqual(v.charts[0]!.rows.at(-1), ['Total', 480])
  assert.match(r.content, /6 filas/)
})
