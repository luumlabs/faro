// The weather and a journey said in English (FARO_LANG=en before anything loads, as i18n-en.test.ts does): the words
// a screen reader hears follow her language; the numbers and the days, the visual's.
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.FARO_LANG = 'en'

test('the weather and a journey, in her words in English', async () => {
  const { weatherDays } = await import('../src/components/chat/visual/weather.ts')
  const { routeStops } = await import('../src/components/chat/visual/route.ts')
  const days = weatherDays({ type: 'weather', days: [{ date: '2026-11-24', sky: 'rain', high: 18.5, low: 12 }, { label: 'Today', sky: 'partly', high: 64 }], unit: 'F' }, 'en')
  assert.equal(days[0]!.name, 'Tuesday')
  assert.equal(days[0]!.said, 'Tuesday: rain, a high of 18.5\u202f°F and a low of 12\u202f°F.')
  assert.equal(days[1]!.said, 'Today: sun and clouds, a high of 64\u202f°F.')
  const stops = routeStops({ type: 'route', stops: [{ title: 'Home', by: 'plane', duration: '2 h 50 min' }, { title: 'Tenerife North' }] })
  assert.equal(stops[0]!.leg!.said, 'By plane, 2 h 50 min, to Tenerife North.')
  // Drawn, the unit once; a weekday has its short name for a narrow column.
  assert.deepEqual(days.map((d) => [d.shown.high, d.shown.low, d.short]), [['18.5 °F', '12°', 'Tue'], ['64°', undefined, undefined]])
})

test('a board of different pieces is said as a board, in English', async () => {
  const { describeStep } = await import('../src/components/chat/steps.ts')
  const args = { title: 'Your trip', charts: [{ type: 'weather', days: [] }, { type: 'route', stops: [] }] }
  assert.equal(describeStep({ id: 'k1', name: 'show_chart', args, pending: false }, new Map(), true).title, 'Put together a board')
  assert.equal(describeStep({ id: 'k1', name: 'show_chart', args, pending: true }, new Map(), false).title, 'Putting together a board')
})
