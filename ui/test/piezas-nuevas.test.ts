import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import type { Message } from '../src/api/store.ts'
import { blotSpecs, blotStrokes, stopStrokes } from '../src/art/blot.ts'
import { strokesOf } from '../src/art/brands.ts'
import { SKIES, skyStrokes } from '../src/art/skies.ts'
import { wayStrokes } from '../src/art/ways.ts'
import { describeStep } from '../src/components/chat/steps.ts'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { fichaOf } from '../src/components/chat/visual/facts.ts'
import { visualImages } from '../src/components/chat/visual/read.ts'
import { ACROSS_MAX, routeStops, runsAcross, TRAVELS } from '../src/components/chat/visual/route.ts'
import type { FactsChart, RouteChart, Sky, WeatherChart } from '../src/components/chat/visual/types.ts'
import { degrees, SKIES as SKY_NAMES, weatherDays } from '../src/components/chat/visual/weather.ts'
import { workSummary } from '../src/components/chat/work.ts'
import { html, load } from './support/render.ts'

/*
 * The three pieces she asked for (23 Nov 2026), by what they draw: a ficha (chat/Facts.tsx), the weather
 * (chat/Weather.tsx) and a journey (chat/Route.tsx), with their small drawings by hand (art/skies.ts, art/ways.ts,
 * art/blot.ts). What is washed and what is ink, what each says to her eyes and to a screen reader, and that nothing
 * from outside is ever more than a text node. Invented data only.
 */

const STANDS = {
  'api/store.ts': `
    const S = { conn: 'online', connectionEpoch: 0, asks: [], messages: {}, agents: [], versions: {}, settings: {}, approvals: [], running: {}, taskProgress: {}, handoffs: [], control: {}, codes: {}, frames: {}, focus: {} }
    export const useStore = (pick) => (pick ? pick(S) : S)
    export const getState = () => S
    export const setState = () => {}
    export const api = () => ({ holdMedia: () => new Promise(() => {}), releaseMedia: () => {}, get: async () => null, post: async () => ({}), on: () => () => {} })
    export const store = { get: () => S, set: () => {}, subscribe: () => () => {} }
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

// The pieces themselves, bundled as the app has them (support/render.ts), before any test is registered. What they
// reach of the device (api/platform.ts, by paths the stand-ins do not catch) finds a bare window.
const g = globalThis as Record<string, unknown>
g.window ??= { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
g.location ??= { search: '', hash: '', href: 'http://localhost/' }
const { Facts } = await load<{ Facts: (p: unknown) => unknown }>('src/chat/Facts.tsx', STANDS)
const { Weather } = await load<{ Weather: (p: unknown) => unknown }>('src/chat/Weather.tsx', STANDS)
const { Route } = await load<{ Route: (p: unknown) => unknown }>('src/chat/Route.tsx', STANDS)
const { Visual } = await load<{ Visual: (p: { visual: unknown }) => unknown }>('src/chat/Visual.tsx', STANDS)

const LIGHTHOUSE: FactsChart = {
  type: 'facts',
  title: 'Faro de Punta Cumplida',
  subtitle: 'Barlovento, La Palma',
  image: 'img_abc123',
  facts: [
    { label: 'Encendido', value: '1867' },
    { label: 'Altura de la luz', value: '63 m', detail: 'sobre el nivel del mar' },
    { label: 'Alcance', value: '24 millas' },
  ],
  note: 'Sigue encendido desde el siglo XIX.',
}

const LAGUNA: WeatherChart = {
  type: 'weather',
  title: 'El tiempo en La Laguna',
  place: 'Tenerife',
  days: [
    { label: 'Hoy', date: '2026-11-23', sky: 'partly', high: 21, low: 15, note: 'Alisios suaves' },
    { date: '2026-11-24', sky: 'rain', high: 18, low: 12 },
    { date: '2026-11-25', sky: 'snow', high: 4.5, low: -2 },
    { label: 'Jueves', sky: 'sun', high: 23 },
    { label: 'Viernes', sky: 'fog' },
  ],
}

const TRIP: RouteChart = {
  type: 'route',
  title: 'De casa a La Laguna',
  stops: [
    { title: 'Casa', place: 'Madrid', time: '07:15', by: 'car', duration: '35 min' },
    { title: 'Barajas', time: '07:50', by: 'plane', duration: '2 h 50 min' },
    { title: 'Tenerife Norte', time: '10:40', duration: '15 min' },
    { title: 'Intercambiador', by: 'walk' },
    { title: 'Hotel Aguere', place: 'La Laguna', time: '11:15' },
  ],
}

/** What a screen reader hears of some HTML: its words, without what is inside an element that is `aria-hidden`. */
function heard(markup: string): string {
  const words: string[] = []
  const hidden: boolean[] = []
  for (const m of markup.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*?)(\/?)>|([^<]+)/gi)) {
    if (m[5] !== undefined) {
      if (!hidden.includes(true)) words.push(m[5])
    } else if (m[1]) hidden.pop()
    else if (!m[4] && !/^(img|br|hr|input|source|wbr)$/i.test(m[2]!)) hidden.push(/aria-hidden="true"/.test(m[3]!))
  }
  return words.join(' ')
}

// ── The drawings ─────────────────────────────────────────────────────────────────────────────────────────

const washes = (s: ReturnType<typeof skyStrokes>) => s.filter((x) => x.fill && x.stroke).map((x) => x.fill)
const inks = (s: ReturnType<typeof skyStrokes>) => s.filter((x) => !x.fill && x.stroke === 'ink')

test('the eight skies are one family: each a wash under its ink, the sun in the light\'s wash and every cloud in the sea\'s', () => {
  assert.deepEqual(Object.keys(SKIES).sort(), [...SKY_NAMES].sort())
  for (const sky of SKY_NAMES) {
    const s = skyStrokes(sky)
    assert.ok(washes(s).length > 0, `${sky} has a wash`)
    assert.ok(inks(s).length > 0, `${sky} has its ink`)
    // The ink is drawn over the wash it belongs to: the first layer is water, never a line.
    assert.ok(s[0]!.fill, `${sky} starts with its water`)
    assert.ok(s.every((x) => !x.stroke || x.width <= 1.2), `${sky}: a fine pen, as the small drawings`)
  }
  assert.deepEqual(washes(skyStrokes('sun')), ['light'])
  for (const sky of ['cloud', 'rain', 'snow'] as Sky[]) assert.ok(washes(skyStrokes(sky)).every((w) => w === 'sea'), sky)
  assert.deepEqual([...new Set(washes(skyStrokes('partly')))].sort(), ['light', 'sea'], 'the sun behind its cloud')
  assert.ok(washes(skyStrokes('storm')).includes('light'), 'the bolt is in the light\'s wash')
  // Eight different drawings, and the same one every time it is drawn.
  assert.equal(new Set(SKY_NAMES.map((s) => skyStrokes(s).map((x) => x.d).join(''))).size, 8)
  assert.equal(skyStrokes('rain'), skyStrokes('rain'), 'drawn once and kept')
})

test('a way of going is the house\'s own drawing for the car, the plane and the train, and the rest in the same hand', () => {
  for (const by of ['car', 'plane', 'train'] as const) assert.deepEqual(wayStrokes(by), strokesOf({ kind: 'glyph', id: by }), by)
  for (const by of ['walk', 'bus', 'boat', 'bike'] as const) {
    const s = wayStrokes(by)
    assert.ok(s.some((x) => x.fill && x.stroke), `${by} has its wash`)
    assert.ok(s.some((x) => !x.fill && x.stroke === 'ink'), `${by} has its ink`)
  }
  assert.equal(new Set(TRAVELS.map((t) => wayStrokes(t).map((x) => x.d).join(''))).size, TRAVELS.length)
})

test('a ficha without a picture paints a wash from its name: two blots of water, no line, the same for the same name', () => {
  const a = blotStrokes('El mapa de las mareas')
  assert.ok(a.length >= 2 && a.every((x) => x.fill && ['sea', 'light', 'sand', 'rose'].includes(x.fill)), 'only washes of the house')
  assert.ok(a.every((x) => x.stroke === null || x.stroke === x.fill), 'its edge is its own water, never ink')
  assert.deepEqual(blotStrokes('El mapa de las mareas'), a)
  assert.notDeepEqual(blotSpecs('Hotel Aguere'), blotSpecs('El mapa de las mareas'))
  // Its edge has no corner: the blot is written in curves only.
  for (const [, , d] of blotSpecs('Faro de Punta Cumplida')) assert.match(d, /^M[\d. ]+(Q[\d. ]+)+Z$/)
})

// ── What each piece says ─────────────────────────────────────────────────────────────────────────────────

test('the weather: a day is named by its word or by its weekday, its degrees as she reads them, and said whole in words', () => {
  const days = weatherDays(LAGUNA, 'es')
  assert.deepEqual(days.map((d) => d.name), ['Hoy', 'Martes', 'Miércoles', 'Jueves', 'Viernes'])
  assert.deepEqual(days.map((d) => d.when), ['23 nov', '24 nov', '25 nov', undefined, undefined])
  assert.equal(days[2]!.high, '4,5°')
  assert.equal(days[2]!.low, '−2°', 'a true minus, as degrees are printed')
  assert.equal(days[0]!.said, 'Hoy: sol y nubes, 21° de máxima y 15° de mínima. Alisios suaves')
  assert.equal(days[1]!.said, 'Martes: lluvia, 18° de máxima y 12° de mínima.')
  assert.equal(days[3]!.said, 'Jueves: sol, 23° de máxima.')
  assert.equal(days[4]!.said, 'Viernes: niebla.')
  assert.equal(degrees(68, 'es', 'F'), '68\u202f°F', 'Fahrenheit says so, its sign held to the number')
  // Where each day's stretch of degrees stands between the coldest and the warmest of all.
  assert.deepEqual(days[1]!.band, { from: 14 / 25, to: 20 / 25 })
  assert.equal(days[2]!.band!.from, 0)
  assert.equal(days[3]!.band, undefined, 'a day with one number has no stretch')
  // A sky nobody can draw is left out, not guessed.
  assert.equal(weatherDays({ ...LAGUNA, days: [{ label: 'Hoy', sky: 'aurora' as Sky }] }, 'es').length, 0)
})

test('a journey: its two ends, the way on from each stop said in words, and nothing after the last', () => {
  const stops = routeStops(TRIP)
  assert.deepEqual(stops.map((s) => s.end), [true, false, false, false, true])
  assert.equal(stops[0]!.leg!.said, 'En coche, 35 min, hasta Barajas.')
  assert.equal(stops[1]!.leg!.said, 'En avión, 2 h 50 min, hasta Tenerife Norte.')
  assert.equal(stops[2]!.leg!.said, '15 min hasta Intercambiador.')
  assert.equal(stops[3]!.leg!.said, 'A pie hasta Hotel Aguere.')
  assert.equal(stops[4]!.leg, undefined)
  assert.equal(ACROSS_MAX, 5)
})

test('a ficha keeps only words, and a picture only by the conversation\'s own id', () => {
  const f = fichaOf({ ...LIGHTHOUSE, facts: [...LIGHTHOUSE.facts, { label: '', value: 'x' }, { label: 'Año', value: 1867 as unknown as string }] })
  assert.deepEqual(f.facts.map((x) => x.label), ['Encendido', 'Altura de la luz', 'Alcance', 'Año'])
  assert.equal(f.image, 'img_abc123')
  assert.equal(fichaOf({ ...LIGHTHOUSE, image: 'https://otro.example/a.jpg' }).image, undefined)
  // Its picture is the ficha's: it is not shown again loose under the turn.
  assert.deepEqual(visualImages({ v: 1, kind: 'board', locale: 'es', charts: [LIGHTHOUSE] }), ['img_abc123'])
})

test('as a table («Ver los números» and a slide\'s table): what each piece says, row by row', () => {
  assert.deepEqual(chartTable(LIGHTHOUSE, 'es').rows[1], ['Altura de la luz', '63 m', 'sobre el nivel del mar'])
  const weather = chartTable(LAGUNA, 'es')
  assert.deepEqual(weather.columns, ['Día', 'Cielo', 'Máxima', 'Mínima', 'Detalle'])
  assert.deepEqual(weather.rows[2], ['Miércoles', 'nieve', '4,5°', '−2°', ''])
  const trip = chartTable(TRIP, 'es')
  assert.deepEqual(trip.rows[1], ['07:50', 'Barajas', '', 'En avión', '2 h 50 min'])
  assert.deepEqual(trip.rows[4], ['11:15', 'Hotel Aguere', 'La Laguna', '', ''])
})

// ── Mounted ──────────────────────────────────────────────────────────────────────────────────────────────


test('the ficha: its name as the figure\'s caption, the facts as terms and descriptions, its print or its wash', () => {
  const page = html(createElement(Facts as never, { chart: LIGHTHOUSE }))
  assert.match(page, /<figure[^>]*data-pictured=""[^>]*><figcaption[^>]*><span class="pn-facts-title">Faro de Punta Cumplida<\/span><span class="pn-facts-sub">Barlovento, La Palma<\/span><\/figcaption>/)
  assert.match(page, /<dl class="pn-facts-list">/)
  // The figure that opens a value is in Faro's letter (its own span); the words stay as they were written.
  assert.match(page, /<dt>Altura de la luz<\/dt><dd><span class="pn-fig">63<\/span> m<small>sobre el nivel del mar<\/small><\/dd>/)
  assert.match(page, /<p class="pn-facts-note">Sigue encendido desde el siglo XIX\.<\/p>/)
  // The print is a button that says what it opens (44 pt with the finger: the whole picture is it).
  assert.match(page, /<div class="pn-print"><button[^>]*aria-label="Ver la foto de Faro de Punta Cumplida"/)
  assert.doesNotMatch(page, /pn-blot/)
  const bare = html(createElement(Facts as never, { chart: { ...LIGHTHOUSE, image: undefined } }))
  assert.doesNotMatch(bare, /data-pictured|pn-print|<img/)
  // In its place, the wash of its name: silent, and only water.
  const blot = /<span class="pn-sk pn-blot" aria-hidden="true"><svg[^>]*>(.*?)<\/svg>/.exec(bare)?.[1] ?? ''
  assert.ok(blot.includes('fill="var(--wash-'), 'washed')
  assert.ok(!blot.includes('stroke="var(--ink)"'), 'no ink in a wash')
})

test('the weather: each day said in words for a screen reader, its drawing and its numbers silent beside it', () => {
  const sheet = html(createElement(Weather as never, { chart: LAGUNA, locale: 'es' }))
  assert.match(sheet, /<figcaption><span class="vis-chart-title">El tiempo en La Laguna<\/span><span class="vis-sub">Tenerife<\/span><\/figcaption>/)
  assert.match(sheet, /<ol class="pn-days" data-n="5">/)
  const days = [...sheet.matchAll(/<li class="pn-day"([^>]*)>(.*?)<\/li>/g)]
  assert.equal(days.length, 5)
  assert.match(days[0]![1]!, /data-lead=""/, 'the first day is the larger')
  assert.ok(days.slice(1).every((d) => !/data-lead/.test(d[1]!)))
  assert.match(days[1]![2]!, /^<span class="sr">Martes: lluvia, 18° de máxima y 12° de mínima\.<\/span>/)
  // What is seen is silent (the name, the sky, the degrees and the stretch): a screen reader hears its sentence alone.
  for (const [i, d] of days.entries()) assert.equal(heard(d[2]!), weatherDays(LAGUNA, 'es')[i]!.said)
  // The sky is drawn by hand for its sky; the high is serif ink, the low faint (styles/piezas-nuevas.css).
  assert.match(days[1]![2]!, /<span class="pn-high">18°<\/span><span class="pn-low">12°<\/span>/)
  // A weekday has its short name beside its whole one, for a narrow column; «Hoy» has none.
  assert.match(days[2]![2]!, /<span class="pn-day-word">Miércoles<\/span><span class="pn-day-short">Mié<\/span>/)
  assert.doesNotMatch(days[0]![2]!, /pn-day-short/)
  // The stretch of degrees: a painted wash on its hairline, only for a day with both numbers.
  assert.equal([...sheet.matchAll(/<svg class="pn-band"/g)].length, 3)
  assert.match(sheet, /<path class="pn-band-body" d="M[\d. MLQCZ]+" fill="url\(#pn-b[^"]+\)"/)
})

test('in Fahrenheit the drawing writes the unit once, on the first figure, and every sentence says it whole', () => {
  const boston: WeatherChart = {
    type: 'weather',
    place: 'Boston',
    unit: 'F',
    days: [
      { label: 'Today', sky: 'snow', high: 34, low: 21.5 },
      { label: 'Tuesday', sky: 'wind', high: 38, low: 25 },
      { label: 'Wednesday', sky: 'partly', high: 41.5, low: 29 },
    ],
  }
  const days = weatherDays(boston, 'es')
  assert.deepEqual(
    days.map((d) => [d.shown.high, d.shown.low]),
    [
      ['34 °F', '21,5°'],
      ['38°', '25°'],
      ['41,5°', '29°'],
    ],
  )
  // Read aloud or in the table, each figure keeps its unit.
  assert.equal(days[2]!.said, 'Wednesday: sol y nubes, 41,5 °F de máxima y 29 °F de mínima.')
  assert.deepEqual(chartTable(boston, 'es').rows[1], ['Tuesday', 'viento', '38 °F', '25 °F', ''])
  // A weekday the agent wrote in English is a weekday too: its short name is the English one.
  assert.deepEqual(days.map((d) => d.short), [undefined, 'Tue', 'Wed'])
  const sheet = html(createElement(Weather as never, { chart: boston, locale: 'es' }))
  assert.match(sheet, /<span class="pn-high">34 °F<\/span><span class="pn-low">21,5°<\/span>/)
  assert.match(sheet, /<span class="pn-high">38°<\/span><span class="pn-low">25°<\/span>/)
  // A day with no high takes the unit when it is the first figure there is.
  assert.equal(weatherDays({ ...boston, days: [{ label: 'Today', sky: 'fog', low: 20 }, { label: 'Tuesday', sky: 'sun', high: 30 }] }, 'es')[0]!.shown.low, '20 °F')
})

test('a journey: a dot at each stop, its two ends stronger, and the way on drawn beside the line with its words', () => {
  const line = html(createElement(Route as never, { chart: TRIP }))
  // Its margin of times is as wide as its widest time («07:15»), measured.
  assert.match(line, /<ol class="pn-stops" data-n="5" data-across="" data-timed="" data-ways="" data-takes="" style="--pn-time-need:\d+px">/)
  const stops = [...line.matchAll(/<li class="pn-stop"([^>]*)>(.*?)<\/li>/g)]
  assert.equal(stops.length, 5)
  assert.deepEqual(stops.map((s) => /data-end=""/.test(s[1]!)), [true, false, false, false, true])
  assert.deepEqual(stops.map((s) => /data-by="(\w+)"/.exec(s[1]!)?.[1]), ['car', 'plane', undefined, 'walk', undefined])
  assert.match(stops[0]![2]!, /<span class="pn-stop-time">07:15<\/span><span class="pn-sk pn-stop-wash" aria-hidden="true"><svg[^>]*>.*?<\/svg><\/span><span class="pn-stop-dot" aria-hidden="true"><\/span><span class="pn-stop-words"><span class="pn-stop-title">Casa<\/span><span class="pn-stop-place">Madrid<\/span><\/span>/)
  assert.match(stops[1]![2]!, /<span class="pn-leg"><span class="sr">En avión, 2 h 50 min, hasta Tenerife Norte\.<\/span><span class="pn-sk pn-way" aria-hidden="true">/)
  assert.match(stops[1]![2]!, /<span class="pn-leg-time" aria-hidden="true">2 h 50 min<\/span>/)
  // A screen reader hears the stop and the way on in words; the dot, the wash and the drawing are silent.
  assert.equal(heard(stops[1]![2]!), '07:50 Barajas En avión, 2 h 50 min, hasta Tenerife Norte.')
  assert.doesNotMatch(stops[4]![2]!, /pn-leg/, 'the last stop goes nowhere')
  // More than five stops never run across the page; without any time there is no margin for them.
  const long = html(createElement(Route as never, { chart: { ...TRIP, stops: [...TRIP.stops, { title: 'Playa' }].map(({ time: _, ...s }) => s) } }))
  assert.match(long, /<ol class="pn-stops" data-n="6" data-ways="" data-takes="">/)
  assert.doesNotMatch(long, /pn-stop-time/)
})

test('the two ends of a journey are a dot of ink on a small wash: of the sea where it leaves, of the light where it arrives', () => {
  const line = html(createElement(Route as never, { chart: TRIP }))
  const stops = [...line.matchAll(/<li class="pn-stop"([^>]*)>(.*?)<\/li>/g)].map((s) => s[2]!)
  const wash = (stop: string) => /<span class="pn-sk pn-stop-wash" aria-hidden="true"><svg[^>]*>(.*?)<\/svg>/.exec(stop)?.[1]
  // Only the ends sit on one; the stops between are rings of paper.
  assert.deepEqual(stops.map((s) => !!wash(s)), [true, false, false, false, true])
  const fills = (stop: string) => [...new Set([...wash(stop)!.matchAll(/fill="var\(--wash-(\w+)\)"/g)].map((m) => m[1]))]
  assert.deepEqual(fills(stops[0]!), ['sea'])
  assert.deepEqual(fills(stops[4]!), ['light'])
  // A wash is water only: its own edge, never a line of ink.
  for (const s of [stops[0]!, stops[4]!]) assert.doesNotMatch(wash(s)!, /stroke="var\(--ink\)"/)
  // Painted once in the hand of the small drawings, its body and its settled pigment, the same for the same place.
  const casa = stopStrokes('sea', 'Casa')
  assert.equal(casa.length, 2)
  assert.deepEqual(stopStrokes('sea', 'Casa'), casa)
  assert.notDeepEqual(stopStrokes('sea', 'Hotel Aguere'), casa)
})

test('a journey runs across a wide page only with few stops that say no more than their name and place', () => {
  assert.equal(runsAcross(routeStops(TRIP)), true)
  // A stop with something more to say («Embarca a las 9:10») goes down the page, where it has room under its name.
  const told = { ...TRIP, stops: TRIP.stops.map((s, i) => (i === 1 ? { ...s, detail: 'Embarca a las 9:10' } : s)) }
  assert.equal(runsAcross(routeStops(told)), false)
  assert.match(html(createElement(Route as never, { chart: told })), /<ol class="pn-stops" data-n="5" data-timed="" data-ways="" data-takes="" style="--pn-time-need:\d+px">/)
  assert.equal(runsAcross(routeStops({ ...TRIP, stops: [...TRIP.stops, { title: 'Playa' }] })), false, 'six stops go down the page')
})

test('on a board and on a slide, each is drawn as itself, never as a table, beside the pieces it came with', () => {
  const board = html(createElement(Visual as never, { visual: { v: 1, kind: 'board', title: 'Tu viaje', locale: 'es', charts: [LAGUNA, TRIP, LIGHTHOUSE] } }))
  const pieces = [...board.matchAll(/<div class="pp-piece" data-span="(\w+)" data-type="(\w+)">/g)].map((m) => `${m[2]}:${m[1]}`)
  assert.deepEqual(pieces, ['weather:full', 'route:full', 'facts:full'])
  assert.match(board, /class="vis-chart pn-weather"/)
  assert.match(board, /class="vis-chart pn-route"/)
  assert.match(board, /class="vis-chart pn-facts"/)
  // None of them is turned into its numbers: their words are what they say.
  assert.doesNotMatch(board, /<table/)
  const deck = html(createElement(Visual as never, { visual: { v: 1, kind: 'deck', locale: 'es', deck: { title: 'El viaje', slides: [{ layout: 'chart', title: 'Cómo llegamos', chart: TRIP }, { layout: 'split', title: 'El faro', chart: LIGHTHOUSE, text: 'Lo veremos el martes.' }] } } }))
  assert.match(deck, /class="vis-chart pn-route"/)
  assert.match(deck, /class="vis-chart pn-facts"/)
})

test('the line over a board says what it showed: the piece when every piece is one kind, a board when they differ', () => {
  const at = '2026-11-23T10:00:00.000Z'
  const showed = (args: object): Message[] => [
    { id: 'a1', seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: at, toolCalls: [{ id: 'k1', name: 'show_chart', arguments: JSON.stringify(args) }] } as Message,
    { id: 'r1', seq: 2, conversationId: 'c', role: 'tool', content: 'Mostrado.', toolCallId: 'k1', toolName: 'show_chart', source: 'tool', hidden: false, createdAt: at } as Message,
  ]
  const step = (args: object) => describeStep({ id: 'k1', name: 'show_chart', args, pending: false }, new Map(), true)
  // The weather, a journey and a hotel's ficha are not «the weather»: a board, with its title.
  const trip = { title: 'Tu viaje a Tenerife', charts: [LAGUNA, TRIP, LIGHTHOUSE] }
  assert.equal(workSummary(showed(trip)).text, 'Te preparé un tablero')
  assert.deepEqual([step(trip).title, step(trip).detail], ['Te preparé un tablero', '«Tu viaje a Tenerife»'])
  // A piece beside a chart is a board too.
  assert.equal(step({ title: 'El viaje', charts: [LAGUNA, { type: 'bar', labels: ['a'], series: [{ name: 's', values: [1] }] }] }).title, 'Te preparé un tablero')
  // Every piece of one kind says that kind; charts alone keep their own words.
  assert.equal(workSummary(showed({ charts: [LAGUNA, { ...LAGUNA, place: 'Lisboa' }] })).text, 'Te mostré el tiempo')
  assert.equal(workSummary(showed({ charts: [TRIP] })).text, 'Te mostré el trayecto')
  assert.equal(step({ charts: [{ type: 'bar', labels: ['a'], series: [{ name: 's', values: [1] }] }, { type: 'line', labels: ['a'], series: [{ name: 's', values: [1] }] }] }).title, 'Preparé un tablero de gráficas')
})

test('nothing in the three pieces is more than a text node: no HTML sink, no address, no picture but by its id', () => {
  const files = ['../src/chat/Facts.tsx', '../src/chat/Weather.tsx', '../src/chat/Route.tsx', '../src/art/Sketch.tsx', '../src/art/skies.ts', '../src/art/ways.ts', '../src/art/blot.ts', '../src/components/chat/visual/facts.ts', '../src/components/chat/visual/weather.ts', '../src/components/chat/visual/route.ts']
  for (const file of files) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(!/dangerouslySetInnerHTML|innerHTML|<a\s|href=|<foreignObject|<image\b|xlink|<script|url\((?!#)|\bfilter=|<canvas/.test(src), file)
  }
})
