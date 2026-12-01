import { test } from 'node:test'
import assert from 'node:assert/strict'

/*
 * The shapes the interactive charts, the slides and the articles add to a visual, laid down before anyone reads or
 * draws them: every new field is optional (a visual kept today still reads the same); a flow became a chart with V4.
 */

process.env.FARO_SECRETS = 'file'

const { readBoard, LIMITS, CHART_TYPE_NAMES } = await import('../src/tools/visual-schema.ts')
import type { BarChart, ChartType, FlowChart, LinkCard, Slide } from '../src/tools/visual-schema.ts'

test('the limits of what is new: milestones, flows, speaker notes and a card\'s quote', () => {
  const { marks, flowLinks, flowNodes, flowColumns, notes, quoteChars, quoteMin } = LIMITS
  assert.deepEqual({ marks, flowLinks, flowNodes, flowColumns, notes, quoteChars, quoteMin }, { marks: 12, flowLinks: 40, flowNodes: 24, flowColumns: 5, notes: 600, quoteChars: 280, quoteMin: 12 })
  // What was there stays as it was.
  assert.equal(LIMITS.links, 8)
  assert.equal(LIMITS.trend, 60)
  assert.equal(LIMITS.text, 600)
})

test('a flow is a chart now that the app draws it: its type, its name and its reader (server/test/hitos-y-flujo.test.ts)', () => {
  const now: 'flow' extends ChartType ? true : false = true
  assert.equal(now, true)
  assert.equal(CHART_TYPE_NAMES.flow, 'flujo')
  const r = readBoard({ charts: [{ type: 'flow', links: [{ from: 'Nómina', to: 'Alquiler', value: 850 }] }] })
  assert.deepEqual(r.issues, [])
  assert.equal(r.value!.charts[0]!.type, 'flow')
})

test('every new field is optional: what is read today is still the same shape', () => {
  const card: LinkCard = { url: 'https://example.org/faro', site: 'example.org', title: 'El faro', ref: 0, kind: 'article', byline: 'Ana', published: '2026-11-14', minutes: 6, readable: true, quote: 'La linterna se apagó en 1981.', lang: 'es', dir: 'ltr' }
  const bar: BarChart = { type: 'bar', labels: ['Jul', 'Ago'], series: [{ name: 'Gasto', values: [1, 2] }], marks: [{ at: 'Ago', label: 'rebajas' }] }
  const slide: Slide = { layout: 'metric', notes: 'Empieza por octubre.', metrics: [{ value: 3, label: 'x', trend: [1, 2, 3] }] }
  const flow: FlowChart = { type: 'flow', links: [{ from: 'Nómina', to: 'Alquiler', value: 850 }] }
  assert.ok(card && bar && slide && flow)
  // A bar chart without any of it reads exactly as before.
  const r = readBoard({ charts: [{ type: 'bar', labels: ['Jul', 'Ago'], series: [{ name: 'Gasto', values: [1, 2] }] }] })
  assert.equal('marks' in r.value!.charts[0]!, false)
})
