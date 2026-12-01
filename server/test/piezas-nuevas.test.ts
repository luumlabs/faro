import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/*
 * Three pieces she asked for (23 Nov 2026), so Faro can draw what it would otherwise tell in a paragraph: a ficha
 * (`facts`: a subject and what is known of it), the weather of some days (`weather`) and a journey in stops (`route`).
 * What the server reads of them, as with any piece: what the model writes in its own ways is read into one shape,
 * what cannot be drawn comes back as a short list of what to fix, and too much is cut and said. Invented data only.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { readBoard, readDeck, describeChart, withoutPictures, CHART_TYPE_NAMES, LIMITS } = await import('../src/tools/visual-schema.ts')
const { LinkPreviews } = await import('../src/services/link-preview.ts')

import type { Chart, FactsChart, Issue, RouteChart, WeatherChart } from '../src/tools/visual-schema.ts'
import type { Fetcher } from '../src/services/link-preview.ts'

const errors = (issues: Issue[]) => issues.filter((i) => i.severity === 'error')
const warnings = (issues: Issue[]) => issues.filter((i) => i.severity === 'warning')
const fixed = (issues: Issue[]) => issues.filter((i) => i.severity === 'fixed')
const one = <T extends Chart>(raw: object) => {
  const r = readBoard({ charts: [raw] })
  return { r, chart: r.value?.charts[0] as T | undefined }
}

// ── The ficha ────────────────────────────────────────────────────────────────────────────────────────────

const LIGHTHOUSE = {
  type: 'facts',
  title: 'Faro de Punta Cumplida',
  subtitle: 'La Palma',
  image: 'img_abc123',
  facts: [
    { label: 'Encendido', value: '1867' },
    { label: 'Altura', value: '34 m', detail: 'sobre el nivel del mar, 63 m' },
    { label: 'Alcance', value: '24 millas' },
  ],
  note: 'Uno de los faros más antiguos de Canarias que siguen encendidos.',
}

test('a ficha keeps its name, its picture, its facts and Faro\'s sentence, which is never taken for a caption', () => {
  const { r, chart } = one<FactsChart>(LIGHTHOUSE)
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.equal(chart!.type, 'facts')
  assert.equal(chart!.title, 'Faro de Punta Cumplida')
  assert.equal(chart!.subtitle, 'La Palma')
  assert.equal(chart!.image, 'img_abc123')
  assert.deepEqual(chart!.facts, [
    { label: 'Encendido', value: '1867' },
    { label: 'Altura', value: '34 m', detail: 'sobre el nivel del mar, 63 m' },
    { label: 'Alcance', value: '24 millas' },
  ])
  assert.equal(chart!.note, 'Uno de los faros más antiguos de Canarias que siguen encendidos.')
  assert.equal(chart!.caption, undefined, 'the note is the ficha\'s own line, not a caption under it')
  // A caption still is one when it is written as such.
  assert.equal(one<FactsChart>({ ...LIGHTHOUSE, caption: 'Fuente: Puertos del Estado' }).chart!.caption, 'Fuente: Puertos del Estado')
})

test('a ficha\'s facts are read in the shapes a model writes them: a map, «label: value» lines, pairs, numbers', () => {
  const map = one<FactsChart>({ type: 'ficha', title: 'Maleta de cabina', facts: { Medidas: '55 × 40 × 20 cm', Peso: 2.4, Ruedas: 4 } })
  assert.deepEqual(errors(map.r.issues), [])
  assert.deepEqual(map.chart!.facts, [{ label: 'Medidas', value: '55 × 40 × 20 cm' }, { label: 'Peso', value: '2.4' }, { label: 'Ruedas', value: '4' }])
  const lines = one<FactsChart>({ type: 'facts', name: 'El libro', datos: ['Autora: Lucía Marín', 'Páginas: 312', ['Año', 2024, 'primera edición']] })
  assert.deepEqual(errors(lines.r.issues), [])
  assert.equal(lines.chart!.title, 'El libro')
  assert.deepEqual(lines.chart!.facts, [{ label: 'Autora', value: 'Lucía Marín' }, { label: 'Páginas', value: '312' }, { label: 'Año', value: '2024', detail: 'primera edición' }])
})

test('a ficha without a name, or with fewer than two facts, comes back with what to fix; past twelve, the first twelve', () => {
  const nameless = one({ type: 'facts', facts: LIGHTHOUSE.facts })
  assert.equal(nameless.r.value, undefined)
  assert.ok(errors(nameless.r.issues).some((i) => i.path === 'charts[0].title'))
  const thin = one({ type: 'facts', title: 'Algo', facts: [{ label: 'Sólo', value: 'uno' }] })
  assert.equal(thin.r.value, undefined)
  assert.ok(errors(thin.r.issues).some((i) => i.path === 'charts[0].facts' && /al menos 2/.test(i.message)))
  const half = one({ type: 'facts', title: 'Algo', facts: [{ label: 'Altura' }, { value: '3' }, { label: 'Peso', value: '2 kg' }] })
  assert.deepEqual(errors(half.r.issues).map((i) => i.path), ['charts[0].facts[0]', 'charts[0].facts[1]'])
  const many = one<FactsChart>({ type: 'facts', title: 'Muchos', facts: Array.from({ length: LIMITS.facts + 3 }, (_, i) => ({ label: `Dato ${i + 1}`, value: String(i) })) })
  assert.equal(many.chart!.facts.length, LIMITS.facts)
  assert.equal(many.chart!.facts.at(-1)!.label, `Dato ${LIMITS.facts}`)
  assert.ok(fixed(many.r.issues).some((i) => new RegExp(`${LIMITS.facts + 3} datos`).test(i.message)))
})

test('a ficha whose picture is not in the conversation is shown without it (its wash stands in), and the model is told', () => {
  const r = readBoard({ charts: [{ ...LIGHTHOUSE, image: 'img_nadie' }] }, { resolve: () => undefined })
  assert.deepEqual(errors(r.issues), [])
  assert.equal((r.value!.charts[0] as FactsChart).image, undefined)
  assert.ok(warnings(r.issues).some((i) => i.path === 'charts[0].image' && /va sin foto/.test(i.message)))
  // An address, «last» and a path are what a gallery's picture may be: the tool brings them before anything is shown.
  assert.equal(one<FactsChart>({ ...LIGHTHOUSE, image: 'https://gaceta.example/faro.jpg' }).chart!.image, 'https://gaceta.example/faro.jpg')
  const last = readBoard({ charts: [{ ...LIGHTHOUSE, image: 'last' }] }, { resolve: (ref) => (ref === 'last' ? 'img_ultima' : undefined) })
  assert.equal((last.value!.charts[0] as FactsChart).image, 'img_ultima')
})

test('a ficha whose picture left the conversation goes on without it', () => {
  const { chart } = one<FactsChart>(LIGHTHOUSE)
  const kept = withoutPictures({ v: 1, kind: 'board', locale: 'es', charts: [chart!] }, new Set(['img_abc123']))
  assert.ok(kept && kept.kind === 'board')
  const left = kept.charts[0] as FactsChart
  assert.equal(left.image, undefined)
  assert.equal(left.facts.length, 3, 'the ficha stays, with its facts')
})

// ── The weather ──────────────────────────────────────────────────────────────────────────────────────────

test('the weather reads each day\'s name or date, its sky in Spanish or English, and its degrees as written', () => {
  const { r, chart } = one<WeatherChart>({
    type: 'tiempo',
    title: 'El tiempo en La Laguna',
    place: 'La Laguna',
    days: [
      { label: 'Hoy', sky: 'Soleado', high: '22°', low: '14 °C', note: 'Viento flojo' },
      { day: '2026-11-24', cielo: 'chubascos', max: 18, min: 12 },
      { label: 'Miércoles', sky: 'partly cloudy', high: 19 },
      { date: '2026-11-26', sky: 'niebla', low: '−3' },
    ],
  })
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.equal(chart!.place, 'La Laguna')
  assert.equal(chart!.unit, undefined, 'Celsius unless it says otherwise')
  assert.deepEqual(chart!.days, [
    { label: 'Hoy', sky: 'sun', high: 22, low: 14, note: 'Viento flojo' },
    { date: '2026-11-24', sky: 'rain', high: 18, low: 12 },
    { label: 'Miércoles', sky: 'partly', high: 19 },
    { date: '2026-11-26', sky: 'fog', low: -3 },
  ])
})

test('the weather: a sky it cannot draw, a day without name or date, or a date that does not exist come back to be fixed', () => {
  const r = readBoard({ charts: [{ type: 'weather', days: [{ label: 'Hoy', sky: 'arcoíris' }, { sky: 'sun' }, { date: '2026-02-30', sky: 'rain' }, { label: 'Lunes' }] }] })
  assert.equal(r.value, undefined)
  const said = errors(r.issues).map((i) => i.path)
  assert.deepEqual(said, ['charts[0].days[0].sky', 'charts[0].days[1]', 'charts[0].days[2].date', 'charts[0].days[2]', 'charts[0].days[3].sky'])
  assert.match(errors(r.issues)[0]!.message, /sun, partly, cloud, rain, storm, snow, fog, wind/)
})

test('the weather: a low above its high is swapped and said; Fahrenheit is read; past seven days, the first seven', () => {
  const { r, chart } = one<WeatherChart>({ type: 'weather', unit: '°F', days: [{ label: 'Hoy', sky: 'sun', high: 50, low: 68 }] })
  assert.equal(chart!.unit, 'F')
  assert.deepEqual(chart!.days[0], { label: 'Hoy', sky: 'sun', high: 68, low: 50 })
  assert.ok(fixed(r.issues).some((i) => i.path === 'charts[0].days[0].low'))
  const week = one<WeatherChart>({ type: 'forecast', days: Array.from({ length: 9 }, (_, i) => ({ label: `Día ${i + 1}`, sky: 'cloud', high: 15 })) })
  assert.equal(week.chart!.days.length, LIMITS.weatherDays)
  assert.ok(fixed(week.r.issues).some((i) => /9 días/.test(i.message)))
  const odd = one({ type: 'weather', days: [{ label: 'Hoy', sky: 'sun', high: 300 }] })
  assert.ok(errors(odd.r.issues).some((i) => i.path === 'charts[0].days[0].high'))
})

// ── The journey ──────────────────────────────────────────────────────────────────────────────────────────

const TRIP = {
  type: 'route',
  title: 'De casa a La Laguna',
  stops: [
    { title: 'Casa', place: 'Madrid', time: '7:15', by: 'taxi', duration: 35 },
    { title: 'Aeropuerto de Barajas', place: 'Terminal 4', time: '07:50', by: 'avión', duration: '2 h 50 min' },
    { title: 'Tenerife Norte', time: '10:40', by: 'guagua', duration: '15 min' },
    { title: 'Hotel Aguere', place: 'La Laguna', time: '11:00' },
  ],
}

test('a journey reads its stops, how one goes on from each (in her words too) and how long it takes', () => {
  const { r, chart } = one<RouteChart>(TRIP)
  assert.deepEqual(errors(r.issues), [], JSON.stringify(r.issues))
  assert.deepEqual(chart!.stops, [
    { title: 'Casa', place: 'Madrid', time: '07:15', by: 'car', duration: '35 min' },
    { title: 'Aeropuerto de Barajas', place: 'Terminal 4', time: '07:50', by: 'plane', duration: '2 h 50 min' },
    { title: 'Tenerife Norte', time: '10:40', by: 'bus', duration: '15 min' },
    { title: 'Hotel Aguere', place: 'La Laguna', time: '11:00' },
  ])
  const words = one<RouteChart>({ type: 'trayecto', paradas: ['Sol', { name: 'Retiro', mode: 'a pie' }, { title: 'Atocha', via: 'tren' }, 'Toledo'] })
  assert.deepEqual(words.chart!.stops.map((s) => s.by), [undefined, 'walk', 'train', undefined])
})

test('a journey: a way of going it cannot draw is a warning; the last stop goes nowhere; one stop is not a journey', () => {
  const r = one<RouteChart>({ type: 'route', stops: [{ title: 'A', by: 'teletransporte' }, { title: 'B', by: 'bike', duration: '20 min' }] })
  assert.deepEqual(errors(r.r.issues), [])
  assert.equal(r.chart!.stops[0]!.by, undefined)
  assert.equal(r.chart!.stops[1]!.by, undefined, 'the last stop has no next one')
  assert.equal(r.chart!.stops[1]!.duration, undefined)
  assert.deepEqual(warnings(r.r.issues).map((i) => i.path), ['charts[0].stops[0].by', 'charts[0].stops[1].by'])
  const alone = one({ type: 'route', stops: [{ title: 'Solo' }] })
  assert.equal(alone.r.value, undefined)
  assert.ok(errors(alone.r.issues).some((i) => /al menos 2 paradas/.test(i.message)))
  const long = one<RouteChart>({ type: 'route', stops: Array.from({ length: LIMITS.routeStops + 2 }, (_, i) => ({ title: `Parada ${i + 1}` })) })
  assert.equal(long.chart!.stops.length, LIMITS.routeStops)
  assert.ok(fixed(long.r.issues).some((i) => new RegExp(`${LIMITS.routeStops + 2} paradas`).test(i.message)))
})

// ── Wherever a piece goes ────────────────────────────────────────────────────────────────────────────────

test('the three are named and described to the model, and sit on a chart slide or beside a split one', () => {
  assert.deepEqual([CHART_TYPE_NAMES.facts, CHART_TYPE_NAMES.weather, CHART_TYPE_NAMES.route], ['ficha', 'tiempo', 'trayecto'])
  assert.equal(describeChart(one<FactsChart>(LIGHTHOUSE).chart!), '«Faro de Punta Cumplida» (ficha · 3 datos, con foto)')
  assert.equal(describeChart(one<RouteChart>(TRIP).chart!), '«De casa a La Laguna» (trayecto · 4 paradas)')
  assert.equal(describeChart(one<WeatherChart>({ type: 'weather', place: 'La Laguna', days: [{ label: 'Hoy', sky: 'sun' }] }).chart!), '(tiempo · 1 día en La Laguna)')
  const deck = readDeck({
    title: 'El viaje',
    slides: [
      { layout: 'title', title: 'El viaje' },
      { layout: 'chart', title: 'Cómo llegamos', chart: TRIP },
      { layout: 'weather', title: 'Qué tiempo hará', days: [{ label: 'Hoy', sky: 'rain', high: 18, low: 12 }] },
      { layout: 'split', title: 'El faro', chart: LIGHTHOUSE, text: 'Lo veremos el martes.' },
    ],
  })
  assert.deepEqual(errors(deck.issues), [], JSON.stringify(deck.issues))
  const kinds = deck.value!.deck.slides.flatMap((s) => ('chart' in s ? [s.chart.type] : []))
  assert.deepEqual(kinds, ['route', 'weather', 'facts'])
})

// ── Through show_chart: the ficha's picture is brought like a gallery's ───────────────────────────────────

const cleanup: (() => void)[] = []
after(() => cleanup.forEach((f) => f()))

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(named))
    return Buffer.concat([len, named, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 2
  const rows = Buffer.alloc(height * (1 + width * 3), 0x80)
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

function scene() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-piezas-'))
  const app = new App({ dataDir: join(dir, 'datos') })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const photo = png(60, 40)
  const fetch: Fetcher = async (url, _init, maxBytes) => {
    if (url !== 'https://gaceta.example/img/faro.png') throw new Error(`ENOTFOUND ${url}`)
    return { res: new Response(null, { status: 200, headers: { 'content-type': 'image/png' } }), bytes: photo.subarray(0, maxBytes), url }
  }
  ;(app as any).previews = new LinkPreviews(join(dir, 'datos', 'previews'), { fetch })
  const c = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: c.id, runId: 'run_piezas', signal: new AbortController().signal, depth: 0, tainted: false }
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, ctx, show: toolsFor(app, agent).find((t) => t.name === 'show_chart')! }
}

test('show_chart brings a ficha\'s picture by its address, keeps it with the conversation\'s, and says what it showed', async () => {
  const { app, ctx, show } = scene()
  const r = await show.run({ charts: [{ ...LIGHTHOUSE, image: 'https://gaceta.example/img/faro.png' }] }, ctx)
  assert.ok(r.visual && r.visual.kind === 'board')
  const ficha = r.visual.charts[0] as FactsChart
  assert.match(ficha.image ?? '', /^img_[a-z0-9]+$/)
  assert.ok(app.conversations.readImage(ficha.image!), 'kept with the conversation\'s pictures')
  assert.ok(!JSON.stringify(r.visual).includes('gaceta.example'), 'her phone asks no other site for anything')
  assert.match(r.content, /^Mostré a tu persona la ficha «Faro de Punta Cumplida» \(ficha · 3 datos, con foto\)/)
  // One that cannot be had: the ficha is shown without it, and the model reads why.
  const gone = await show.run({ charts: [{ ...LIGHTHOUSE, image: 'https://nadie.example/faro.png' }] }, ctx)
  assert.ok(gone.visual && gone.visual.kind === 'board')
  assert.equal((gone.visual.charts[0] as FactsChart).image, undefined)
  assert.match(gone.content, /la ficha «Faro de Punta Cumplida» \(ficha · 3 datos\)/)
  assert.match(gone.content, /No pude traer la imagen de nadie\.example/)
  // The weather and a journey, together on a board.
  const both = await show.run({ title: 'El viaje', charts: [TRIP, { type: 'weather', place: 'La Laguna', days: [{ label: 'Hoy', sky: 'sun', high: 22 }] }] }, ctx)
  assert.match(both.content, /un tablero «El viaje» con «De casa a La Laguna» \(trayecto · 4 paradas\), \(tiempo · 1 día en La Laguna\)/)
})
