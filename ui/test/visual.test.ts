import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { bulletLines, choiceState, readVisual, visualAsks } from '../src/components/chat/visual/read.ts'
import type { Chart } from '../src/components/chat/visual/types.ts'

/* What a tool showed, read with care and turned into tables (src/components/chat/visual). */

test('an unknown or broken visual is nothing to draw, never an exception', () => {
  for (const raw of [undefined, null, 'x', 3, [], {}, { v: 2, kind: 'board', charts: [] }, { v: 1, kind: 'board', charts: 'no' }, { v: 1, kind: 'board', charts: [] }, { v: 1, kind: 'deck' }, { v: 1, kind: 'deck', deck: { slides: [] } }, { v: 1, kind: 'other' }]) assert.equal(readVisual(raw), undefined)
  const board = readVisual({ v: 1, kind: 'board', title: 'Gasto', locale: 'es-ES', charts: [{ type: 'table', columns: [], rows: [] }, null, 'x'] })
  assert.equal(board?.kind === 'board' && board.charts.length, 1)
  const deck = readVisual({ v: 1, kind: 'deck', locale: 'es-ES', deck: { title: 'Plan', theme: 'faro', slides: [{ layout: 'title', title: 'Plan' }, 7] } })
  assert.equal(deck?.kind === 'deck' && deck.deck.slides.length, 1)
})

test('a table chart is that table; any other chart is its numbers as a table', () => {
  const table: Chart = { type: 'table', columns: [{ label: 'Tienda' }, { label: 'Precio', format: 'currency', currency: 'EUR' }], rows: [['Uno', 54.99], ['Dos', 329]] }
  const t = chartTable(table, 'es-ES')
  assert.deepEqual(t.columns, ['Tienda', 'Precio'])
  assert.deepEqual(t.raw, [['Uno', 54.99], ['Dos', 329]])
  assert.match(t.rows[0]![1]!, /54,99/)
  const bars: Chart = { type: 'bar', labels: ['Ene', 'Feb'], series: [{ name: 'Gasto', values: [120, null] }], format: 'currency', currency: 'EUR' }
  const b = chartTable(bars, 'es-ES')
  assert.deepEqual(b.columns, ['', 'Gasto'])
  assert.deepEqual(b.raw, [['Ene', 120], ['Feb', null]])
  assert.equal(b.rows[1]![1], '—')
  const pie = chartTable({ type: 'pie', slices: [{ label: 'Casa', value: 75 }, { label: 'Ocio', value: 25 }] }, 'es-ES')
  assert.equal(pie.rows.length, 2)
  assert.match(pie.rows[0]![2]!, /75/)
})

test('the questions a deck carries as slides, and the state the server lists them with', () => {
  const deck = { v: 1, kind: 'deck', locale: 'es', deck: { title: 't', theme: 'faro', slides: [{ layout: 'title', title: 't' }, { layout: 'choice', title: '¿Cuál?', ask: 'ask_1', options: [{ id: 'o1', label: 'A' }], state: { status: 'answered', later: false, option: 'o1', label: 'A' } }, { layout: 'choice', title: 'sin pregunta', options: [] }] } }
  assert.deepEqual(visualAsks(deck), ['ask_1'])
  assert.deepEqual(visualAsks({ v: 1, kind: 'board', charts: [{ type: 'kpi', items: [] }] }), [])
  assert.deepEqual(choiceState(deck.deck.slides[1]), { status: 'answered', later: false, option: 'o1', label: 'A' })
  assert.equal(choiceState(deck.deck.slides[2]), undefined)
  assert.equal(choiceState({ state: { status: 'verified' } }), undefined)
})

test('bullets as lines, nested ones one level in', () => {
  assert.deepEqual(bulletLines([{ text: 'Uno', sub: ['a', '', 'b'] }, 'Dos', { nope: 1 }, { text: 'Tres' }]), [
    { text: 'Uno', depth: 0 },
    { text: 'a', depth: 1 },
    { text: 'b', depth: 1 },
    { text: 'Dos', depth: 0 },
    { text: 'Tres', depth: 0 },
  ])
  assert.deepEqual(bulletLines(undefined), [])
})
