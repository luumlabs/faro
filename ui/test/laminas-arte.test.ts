import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { seedOf } from '../src/art/marks-data.ts'
import { areaPaths, BLOT_SHAPES, blotPaths, HORIZON, horizonPaths, SLIDE_MARKS, slideMarkStrokes, toneWash } from '../src/art/slide-art.ts'
import { deltaTone, kpiValue } from '../src/components/chat/visual/data.ts'
import { COVER_SCENES, coverScene, skyClass, slideSeed, trendArea } from '../src/components/chat/visual/deck.ts'
import type { Slide, StepItem } from '../src/components/chat/visual/types.ts'
import { t as text } from '../src/i18n/index.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { withFields } from './support/fields.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * The art of the slides (art/slide-art.ts, chat/SlideArt.tsx, chat/SlideParts.tsx), by what is drawn of it: a plan is
 * the board's own (chat/Outline.tsx: its marks by hand, its state said in words, as in the conversation); a tone is a
 * wash under a word and the word stays ink; a
 * figure has its trend painted under its line of ink; the agenda is a thread with the place she is at lit; a closing has
 * its horizon. The hand is pure (the same slide, drawn the same on every device), has no filter, and every drawing is
 * silent: the words beside it already say what it says. Invented slides only.
 */

/** What the device and the Mac are, here: nothing is asked of either (no slide of these has a question to answer). */
const STANDS = {
  'api/store.ts': `
    export const useStore = (pick) => pick({ asks: [], messages: {} })
    export const sendMessage = async () => true
    export const getState = () => ({ asks: [], messages: {} })
    export const setState = () => {}
    export const api = () => ({ get: async () => null, post: async () => ({}), on: () => () => {}, holdMedia: () => (globalThis.__pictures ? Promise.resolve('blob:picture') : new Promise(() => {})), releaseMedia: () => {} })
    export const bump = () => {}
    export const toast = () => {}
  `,
  'api/asks.ts': `
    export class LooksSecret extends Error {}
    export const pendingNow = () => false
    export const answerAsk = async () => undefined
  `,
}

// api/platform.ts is reached by paths the stand-ins do not catch and reads the window when it is loaded: a bare one first.
Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {} }, location: { search: '', hash: '', href: 'http://localhost/' } })

// The slides first, while node has no page (the language stays Spanish); then the page, then react-dom.
const { SlideBlock } = await load<{ SlideBlock: (p: object) => unknown }>('test/support/chat-slides.ts', STANDS)
const dom = installDom()
withFields(dom)
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

/** One slide as the conversation draws it, in a page. */
async function draw(t: TestContext, slide: object): Promise<FakeElement> {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(SlideBlock as never, { slide, locale: 'es', piece: () => null }) as ReactNode))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
const words = (el: FakeElement) => flat(el.textContent ?? '')
const attr = (el: FakeElement, name: string) => el.getAttribute(name)

/** What a drawing is washed with, and what is ink in it, read off its paths: washes are filled with a wash, ink is stroked. */
function made(mark: FakeElement) {
  const paths = mark.querySelectorAll('path')
  const washes = paths.filter((p) => (attr(p, 'fill') ?? '').startsWith('var(--wash-')).map((p) => attr(p, 'fill')!.slice('var(--wash-'.length, -1))
  const inked = paths.filter((p) => attr(p, 'stroke') === 'var(--ink)' && attr(p, 'fill') === 'none')
  const dots = paths.filter((p) => attr(p, 'fill') === 'var(--ink)')
  return { washes, ink: inked.length, dots: dots.length, paths: paths.length }
}

/** Plain paths only: the commands the app's own geometry writes, no arc, no relative command, nothing from outside. */
const PLAIN = /^[MLQCZ0-9.,\s-]+$/

// ── The hand: pure, the same on every device, no filter ─────────────────────────────────────────────────────────────

test('a tone is a wash: good the sea, warning and accent the light, bad the rose; neutral has none, so a wash always means something', () => {
  assert.deepEqual((['good', 'warning', 'accent', 'bad', 'neutral', undefined] as const).map(toneWash), ['sea', 'light', 'light', 'rose', undefined, undefined])
})

test('every mark is drawn once, through the hand, the same every time: water and pigment for a wash, ink for a line', () => {
  for (const name of Object.keys(SLIDE_MARKS) as (keyof typeof SLIDE_MARKS)[]) {
    const strokes = slideMarkStrokes(name)
    assert.equal(slideMarkStrokes(name), strokes, `${name}: kept, not drawn again`)
    assert.ok(strokes.length >= 1 && strokes.every((s) => PLAIN.test(s.d)), `${name}: plain paths`)
    const specs = SLIDE_MARKS[name]
    // A wash is two layers (its water with the rim, and the pigment that settled); a line, one.
    assert.equal(strokes.length, specs.reduce((n, [kind]) => n + (kind === 'w' ? 2 : 1), 0), name)
  }
  // The seed is the mark's own name: its tremor is its own and does not move with anything else.
  assert.deepEqual(slideMarkStrokes('stepDone').map((s) => s.d).slice(2), slideMarkStrokes('stepDone').slice(2).map((s) => s.d))
  assert.notEqual(slideMarkStrokes('here')[0]!.d, slideMarkStrokes('stepDone')[0]!.d, 'another mark, another hand')
  assert.ok(seedOf('slide-mark:stepDone') !== seedOf('slide-mark:here'))
})

test('a blot is the same for the same words and one of a few shapes; its water and its pigment are plain paths', () => {
  const a = blotPaths(slideSeed('Cerca'))
  assert.deepEqual(blotPaths(slideSeed('  cerca ')), a, 'the same word, however it is written')
  assert.deepEqual(blotPaths(slideSeed('Cerca') + BLOT_SHAPES), a, 'one of a few shapes: the seed goes round')
  for (const p of [a.body, a.pool]) assert.ok(PLAIN.test(p) && p.endsWith('Z'), 'closed and plain')
  assert.notEqual(a.body, a.pool, 'the pigment is a shape of its own, inside the water')
  const seen = new Set(Array.from({ length: BLOT_SHAPES }, (_, i) => blotPaths(i).body))
  assert.equal(seen.size, BLOT_SHAPES, 'each shape is its own')
})

test('the horizon: a line of ink and, under it, the sea; a closing\'s own, and always the same', () => {
  const h = horizonPaths(slideSeed('Buen viaje'))
  assert.deepEqual(horizonPaths(slideSeed('Buen viaje')), h)
  assert.ok(PLAIN.test(h.line) && !h.line.endsWith('Z'), 'the line is open')
  for (const sea of [h.sea, h.pool]) assert.ok(PLAIN.test(sea) && sea.endsWith('Z'), 'the water and its pigment are closed')
  const at = h.line.match(/-?\d*\.?\d+/g)!.map(Number)
  assert.ok(Math.abs(at[0]!) < 3 && Math.abs(at.at(-2)! - HORIZON.w) < 3, 'it crosses the whole sheet, give or take the tremor of its ends')
  assert.notEqual(horizonPaths(1).line, horizonPaths(2).line, 'another closing, another tremor')
})

test('the area under a figure\'s line is painted only when it is wide enough, and kept', () => {
  const area = trendArea([700, 690, 655, 640, 612], 96, 30)!
  const painted = areaPaths(area.area, 7, area.base, 96)!
  assert.ok(painted && PLAIN.test(painted.body) && PLAIN.test(painted.pool))
  assert.equal(areaPaths(area.area, 7, area.base, 96), painted, 'kept: the same one again')
  assert.equal(areaPaths(area.area, 7, area.base, 4), null, 'too thin to paint: the line of ink alone says it')
})

// ── What is drawn: steps and the agenda ─────────────────────────────────────────────────────────────────────────────

const PLAN: StepItem[] = [
  { title: 'Pedir el permiso', status: 'done' },
  { title: 'Teleférico a las 9:00', status: 'doing', detail: 'Reserva hecha' },
  { title: 'Sendero Telesforo Bravo', status: 'blocked' },
  { title: 'Cargar el móvil', status: 'todo', date: '24 nov' },
]

test('a plan on a slide is the plan of a board: the same marks by hand, its figures in the margin, its state said in words', async (t) => {
  const host = await draw(t, { layout: 'steps', title: 'Subir al Teide', style: 'numbered', items: PLAN } as Slide)
  const steps = host.querySelectorAll('.slide-steps-box .track li[data-state]')
  // The board's marks (art/outline-art.ts), silent: done, the light of what is under way, stuck, still to do.
  const marks = steps.map((li) => li.querySelector('.ol-mark')!)
  assert.deepEqual(marks.map((m) => attr(m, 'data-mark')), ['done', 'doing', 'blocked', 'todo'])
  assert.ok(marks.every((m) => attr(m, 'aria-hidden') === 'true'), 'a mark is silent')
  assert.deepEqual(steps.map((li) => li.getAttribute('data-state')), ['done', 'doing', 'blocked', 'todo'])
  // Numbered: its figures in the margin, every one of them; its date under it, with what it says.
  assert.deepEqual(steps.map((li) => words(li.querySelector('.track-side')!)), ['1', '2', '3', '4'])
  assert.match(words(steps[3]!.querySelector('.track-sub')!), /24 nov/)
  // Its state in words: done for a screen reader only; under way, a quiet «ahora» and the words for the ear; stuck, said.
  assert.equal(steps[0]!.querySelector('.sr')!.textContent?.trim(), text('chat.vHecho'))
  assert.equal(words(steps[1]!.querySelector('.track-now')!), text('fmt.ahora'))
  assert.equal(words(steps[2]!.querySelector('.track-why')!), text('chat.vBloqueado'))
  // No pill and no capitals: the slide's old tags are gone.
  assert.equal(host.querySelectorAll('.slide-tag').length, 0)
})

test('a checklist and a track have the same marks and no figures; a track knows how many stops it has, to run across when they fit', async (t) => {
  const list = await draw(t, { layout: 'steps', title: 'Lista', style: 'checklist', items: PLAN } as Slide)
  assert.deepEqual(list.querySelectorAll('.track .ol-mark').map((m) => attr(m, 'data-mark')), ['done', 'doing', 'blocked', 'todo'])
  assert.equal(list.querySelector('.track')!.getAttribute('data-across'), null, 'a checklist goes down the page')
  // A checklist's only margin is a date: «24 nov» for the last one, nothing for the others.
  assert.deepEqual(list.querySelectorAll('.track-side').map(words), ['', '', '', '24 nov'])
  const track = await draw(t, { layout: 'steps', title: 'Pista', style: 'track', items: PLAN } as Slide)
  const ol = track.querySelector('.track')!
  assert.deepEqual(track.querySelectorAll('.track .ol-mark').map((m) => attr(m, 'data-mark')), ['done', 'doing', 'blocked', 'todo'])
  assert.deepEqual([ol.getAttribute('data-across'), ol.getAttribute('data-n')], ['', '4'])
  assert.equal(attr(ol.parentNode as FakeElement, 'class'), 'slide-steps-box', 'the room it is drawn in is its own box')
})

test('however many stops a track has, each is a stop with its mark, in order: too many for a line is the same list, one under another', async (t) => {
  const long = await draw(t, { layout: 'steps', title: 'Larga', style: 'track', items: Array.from({ length: 7 }, (_, i) => ({ title: `Paso ${i + 1}`, status: i < 3 ? 'done' : 'todo' })) } as Slide)
  assert.equal(long.querySelector('.track')!.getAttribute('data-n'), '7')
  const titles = long.querySelectorAll('.track-title').map((el) => words(el).replace(text('chat.vHecho'), '').trim())
  assert.deepEqual(titles, Array.from({ length: 7 }, (_, i) => `Paso ${i + 1}`), 'in order (a done step also says so, for a screen reader)')
  assert.deepEqual(long.querySelectorAll('.track li[data-state]').map((li) => li.getAttribute('data-state')), ['done', 'done', 'done', 'todo', 'todo', 'todo', 'todo'])
})

test('the agenda is a thread of dots: a lit one where she is, quiet ones behind her and open ones ahead; only her place is current', async (t) => {
  const items = ['La obra', 'El dinero', 'Los vecinos', 'El encendido']
  const host = await draw(t, { layout: 'agenda', title: 'Recorrido', items, current: 1 } as Slide)
  const lines = host.querySelectorAll('.slide-agenda li')
  assert.deepEqual(lines.map((li) => attr(li.querySelector('.slide-mark')!, 'data-mark')), ['past', 'here', 'next', 'next'])
  assert.deepEqual(lines.map((li) => attr(li, 'aria-current')), [null, 'step', null, null])
  assert.deepEqual(lines.map((li) => li.getAttribute('data-where')), ['past', 'here', 'next', 'next'])
  assert.deepEqual(lines.map((li) => words(li.querySelector('.slide-agenda-text')!)), items)
  const here = made(host.querySelector('[data-mark="here"]')!)
  assert.deepEqual([here.washes.join(), here.dots], ['light,light', 1], 'the light, with a dot of ink on it')
  assert.equal(made(host.querySelector('[data-mark="next"]')!).washes.length, 0, 'what is ahead is an open outline')
  // No place at all: a plain list of quiet dots, none of them current.
  const plain = await draw(t, { layout: 'agenda', title: 'Para hoy', items: items.slice(0, 3) } as Slide)
  assert.deepEqual(plain.querySelectorAll('.slide-agenda li').map((li) => [attr(li.querySelector('.slide-mark')!, 'data-mark'), attr(li, 'aria-current')]), Array(3).fill(['past', null]))
})

// ── What is drawn: tones, badges and sides ──────────────────────────────────────────────────────────────────────────

test('a badge is a word in italics on the wash of its tone; without a badge the tone is a brush under the name; neutral has no wash', async (t) => {
  const host = await draw(t, {
    layout: 'cards',
    title: 'Tres sitios',
    items: [
      { title: 'La Lonja', badge: 'Cerca', tone: 'good', value: '28 €', subtitle: 'Pescado' },
      { title: 'El Mirador', badge: 'Ojo', tone: 'accent' },
      { title: 'Casa Rosa', badge: 'Caro', tone: 'bad' },
      { title: 'La Sombra', badge: 'Normal' },
      { title: 'El Faro', tone: 'warning' },
      { title: 'La Cala' },
    ],
  } as Slide)
  const cards = host.querySelectorAll('.slide-card')
  assert.equal(cards.length, 6)
  const blotOf = (c: FakeElement) => c.querySelector('.slide-card-badge .slide-blot')?.getAttribute('data-wash') ?? null
  assert.deepEqual(cards.slice(0, 4).map(blotOf), ['sea', 'light', 'rose', null], 'the badge is blotted by its tone')
  assert.deepEqual(cards.slice(0, 4).map((c) => words(c.querySelector('.slide-card-badge')!)), ['Cerca', 'Ojo', 'Caro', 'Normal'], 'its word is text, always')
  assert.deepEqual(cards.map((c) => c.querySelector('.slide-card-title')!.getAttribute('data-wash')), [null, null, null, null, 'light', null], 'a tone without a badge is the brush under the name')
  assert.equal(cards[5]!.querySelector('.slide-card-badge'), null, 'no badge, none drawn')
  assert.equal(words(cards[0]!.querySelector('.slide-card-val')!), flat(kpiValue({ value: '28 €' }, 'es')))
  // Nothing a pill, a chip or a capital: the badge has no class that makes it one.
  const badge = cards[0]!.querySelector('.slide-card-badge .slide-tag')!
  assert.equal(badge.getAttribute('class'), 'slide-tag')
  assert.equal(badge.querySelector('.slide-tag-word')!.getAttribute('class'), 'slide-tag-word')
})

test('a comparison: the side that is recommended has its wash of light and its badge stays plain; the other is only ink', async (t) => {
  const host = await draw(t, { layout: 'versus', title: 'Norte o sur', left: { heading: 'Puerto de la Cruz', badge: 'Norte', metric: '62 €', highlight: true, bullets: [{ text: 'Más verde' }] }, right: { heading: 'Costa Adeje', badge: 'Sur', metric: '88 €' }, verdict: 'El norte.' } as Slide)
  const sides = host.querySelectorAll('.slide-versus-side')
  assert.equal(sides.length, 2)
  assert.deepEqual(sides.map((s) => s.querySelectorAll('.slide-versus-wash').length), [1, 0], 'a wash behind the recommended one')
  assert.deepEqual(sides.map((s) => s.getAttribute('class')), ['slide-versus-side highlight', 'slide-versus-side'])
  assert.equal(host.querySelectorAll('.slide-versus-badge .slide-blot').length, 0, 'the badges are italics, with no wash of their own')
  assert.deepEqual(sides.map((s) => words(s.querySelector('.slide-versus-badge')!)), ['Norte', 'Sur'])
  const mid = host.querySelector('.slide-versus-mid')!
  assert.deepEqual([attr(mid, 'aria-hidden'), words(mid)], ['true', text('visual.vs')], 'the «vs» on its hairline says nothing the two names do not')
  assert.equal(words(host.querySelector('.slide-versus-verdict')!), 'El norte.')
})

test('a callout\'s kicker is on the wash of its tone, or on sand when it has none; without one, no word and no wash', async (t) => {
  const washes: Record<string, string | null> = {}
  for (const tone of ['good', 'warning', 'bad', 'accent', 'neutral'] as const) {
    const host = await draw(t, { layout: 'callout', kicker: 'Ojo', title: 'El permiso se agota', tone } as Slide)
    assert.equal(words(host.querySelector('.slide-kicker .slide-tag-word')!), 'Ojo')
    washes[tone] = host.querySelector('.slide-kicker .slide-blot')?.getAttribute('data-wash') ?? null
  }
  assert.deepEqual(washes, { good: 'sea', warning: 'light', bad: 'rose', accent: 'light', neutral: 'sand' })
  const plain = await draw(t, { layout: 'callout', title: 'Una idea', body: 'Sin más.', tone: 'bad' } as Slide)
  assert.equal(plain.querySelector('.slide-kicker'), null)
  assert.equal(plain.querySelector('.slide-callout-frame')!.getAttribute('data-tone'), 'bad')
})

// ── What is drawn: figures ──────────────────────────────────────────────────────────────────────────────────────────

/** The box a hand-written path covers, from its numbers (pairs of x y after every command M L Q C). */
function box(d: string) {
  const n = d.match(/-?\d*\.?\d+/g)!.map(Number)
  const xs = n.filter((_, i) => i % 2 === 0)
  const ys = n.filter((_, i) => i % 2 === 1)
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
}

test('a figure is its number in serif, its label, its change as text, and, with a trend, the line painted under it and named for a screen reader', async (t) => {
  const spend = { value: 612, label: 'Coste total', format: 'currency', currency: 'EUR', delta: -8, deltaFormat: 'percent', goodWhen: 'down', trend: [700, 690, 655, 640, 612] } as const
  const host = await draw(t, { layout: 'metric', title: 'En cifras', metrics: [spend, { value: 5, label: 'Días' }, { value: 3555, label: 'Metros', format: 'integer', delta: 2 }] } as Slide)
  const figures = host.querySelectorAll('.slide-figure')
  assert.equal(host.querySelector('.slide-figures')!.getAttribute('data-n'), '3')
  assert.deepEqual(figures.map((f) => words(f.querySelector('dt')!)), ['Coste total', 'Días', 'Metros'])
  assert.equal(words(figures[0]!.querySelector('.slide-figure-value')!), flat(kpiValue(spend, 'es')))
  // Its change is text, in the tone it deserves (down is good here), and never a colour without its words.
  const change = figures[0]!.querySelector('small')!
  assert.equal(change.getAttribute('class'), deltaTone(spend))
  assert.equal(deltaTone(spend), 'good')
  assert.match(words(change), /8/)
  assert.equal(figures[1]!.querySelector('small'), null, 'no change, none written')
  // Every figure is the same four things in the same order (label, number, change, trend), the ones it has: the page gives each
  // of them its own row, so a change that one has and another does not is room, never a label pushed down.
  const parts = (f: FakeElement) => f.children.map((c) => (c.tagName === 'svg' ? 'trend' : (attr(c, 'class') ?? c.tagName)))
  assert.deepEqual(figures.map(parts), [['DT', 'slide-figure-v', 'slide-figure-change', 'trend'], ['DT', 'slide-figure-v'], ['DT', 'slide-figure-v', 'slide-figure-change']], 'label, number, change, trend')
  // Only the figure with a trend has its line: water and pigment under it, the line and its end in ink.
  assert.deepEqual(figures.map((f) => f.querySelectorAll('.slide-trend').length), [1, 0, 0])
  const trend = figures[0]!.querySelector('.slide-trend')!
  const line = trendArea(spend.trend, 96, 30)!
  assert.equal(attr(trend, 'role'), 'img')
  assert.equal(attr(trend, 'aria-label'), text('visual.tendencia', { first: kpiValue({ ...spend, value: 700 }, 'es'), last: kpiValue(spend, 'es') }), 'where it began and where it is')
  assert.equal(attr(trend.querySelector('.t-line')!, 'd'), line.d, 'the ink is the exact line')
  const end = trend.querySelector('.t-end')!
  assert.deepEqual([Number(attr(end, 'cx')), Number(attr(end, 'cy'))], [line.end.x, line.end.y], 'its dot where it ends')
  assert.ok(PLAIN.test(attr(trend.querySelector('.t-body')!, 'd')!) && PLAIN.test(attr(trend.querySelector('.t-pool')!, 'd')!), 'the area is water and pigment, painted')
  assert.equal(trend.querySelectorAll('filter').length, 0, 'no filter anywhere')
})

test('the water under a figure\'s line thins out at its ends, so it has no hard edge, and its pigment has settled low and small; the ink stays exact', async (t) => {
  const host = await draw(t, { layout: 'metric', title: 'En cifras', metrics: [{ value: 612, label: 'Coste', trend: [700, 690, 655, 640, 612] }] } as Slide)
  const trend = host.querySelector('.slide-trend')!
  // The ends fade as a brush does (a gradient inside the drawing, in a mask: a CSS mask on an SVG element is not reliable in WebKit).
  const mask = trend.querySelector('mask')!
  const water = trend.querySelector('.t-wash')!
  assert.equal(attr(water, 'mask'), `url(#${attr(mask, 'id')})`, 'the water, and only the water, is masked')
  assert.equal(attr(trend.querySelector('.t-line')!, 'mask'), null, 'the ink is not')
  const stops = trend.querySelectorAll('stop').map((st) => ({ at: Number(attr(st, 'offset')), opacity: Number(attr(st, 'stop-opacity') ?? 1) }))
  assert.deepEqual([stops[0]!.at, stops[0]!.opacity], [0, 0], 'it begins as nothing')
  assert.ok(stops.at(-1)!.at === 1 && stops.at(-1)!.opacity < 1, 'and ends lighter than it is')
  assert.ok(stops.slice(1, -1).every((st) => st.opacity === 1) && stops.length >= 4, 'with the whole of it in between')
  // Water, and inside it the pigment that settled: a smaller shape, lower, towards the base so that none rises above the line,
  // and as wide as the water (it reaches both ends).
  const body = box(attr(water.querySelector('.t-body')!, 'd')!)
  const pool = box(attr(water.querySelector('.t-pool')!, 'd')!)
  assert.ok(pool.y1 - pool.y0 < body.y1 - body.y0 && pool.y0 > body.y0, 'the pigment is a smaller shape, lower than the water')
  assert.ok(pool.y1 <= body.y1 + 1.5 && pool.x0 >= body.x0 - 2 && pool.x1 <= body.x1 + 2, 'and within it, give or take the tremor')
  assert.equal(trend.querySelectorAll('filter').length, 0)
})

test('up to four figures stand side by side; the compact ones, beside a chart or under a statement, are marked so', async (t) => {
  const many = await draw(t, { layout: 'metric', title: 'Cinco', metrics: Array.from({ length: 5 }, (_, i) => ({ value: i, label: `Cifra ${i}` })) } as Slide)
  assert.equal(many.querySelector('.slide-figures')!.getAttribute('data-n'), '4', 'the grid is of four at most; the fifth goes below')
  assert.equal(many.querySelectorAll('.slide-figure').length, 5, 'and none is left out')
  const split = await draw(t, { layout: 'split', title: 'Ventas', text: 'Sube.', metrics: [{ value: 4200, label: 'Ingresos' }], image: 'img_a' } as Slide)
  assert.equal(split.querySelector('.slide-figures')!.getAttribute('class'), 'slide-figures compact')
  const callout = await draw(t, { layout: 'callout', title: 'Quedan', metrics: [{ value: 3, label: 'Plazas' }] } as Slide)
  assert.equal(callout.querySelector('.slide-figures')!.getAttribute('class'), 'slide-figures compact')
  const none = await draw(t, { layout: 'metric', title: 'Sin cifras', metrics: [] } as unknown as Slide)
  assert.equal(none.querySelector('.slide-figures'), null, 'nothing to show, nothing drawn')
})

// ── What is drawn: quotes, pictures and the closing ─────────────────────────────────────────────────────────────────

test('a quote is between two marks drawn by hand, washed in light under the ink; the author is signed and what she is, in italics', async (t) => {
  const host = await draw(t, { layout: 'quote', quote: 'Quien no ha subido al Teide no ha visto Canarias.', author: 'Dicho de la isla', role: 'Refrán' } as Slide)
  const quote = host.querySelector('blockquote')!
  const marks = quote.querySelectorAll('.slide-qmark')
  assert.equal(marks.length, 2)
  assert.deepEqual(marks.map((m) => [attr(m, 'aria-hidden'), m.querySelectorAll('path').length > 0]), [['true', true], ['true', true]])
  assert.ok(marks[0]!.querySelectorAll('path').some((p) => attr(p, 'stroke') === 'var(--wash-light)'), 'brush strokes of light under the ink')
  assert.ok(marks[0]!.querySelectorAll('path').some((p) => attr(p, 'stroke') === 'var(--ink)'), 'and the ink over them')
  assert.deepEqual(marks.map((m) => m.getAttribute('class')), ['ex-glyph slide-qmark slide-qopen', 'ex-glyph slide-qmark slide-qclose'])
  assert.equal(words(quote), 'Quien no ha subido al Teide no ha visto Canarias.', 'the marks say nothing: the words are the quote')
  assert.deepEqual(host.querySelectorAll('.slide-author span').map(words), ['Dicho de la isla', 'Refrán'])
  assert.equal(host.querySelector('.slide-role')!.textContent, 'Refrán')
  // The two marks are two drawings: the second is the first seen in a mirror, not a copy of it.
  assert.notEqual(attr(marks[0]!.querySelector('path')!, 'd'), attr(marks[1]!.querySelector('path')!, 'd'))
})

test('a picture is a print on the sheet, its caption under it; a cover with its picture has it for the whole sheet', async (t) => {
  const image = await draw(t, { layout: 'image', title: 'El camino', image: 'img_foto4', caption: 'El sendero', fit: 'cover', bullets: [] } as Slide)
  const print = image.querySelector('.slide-photo')!
  assert.ok(print.querySelector('button.pic'), 'the picture, which opens large with a tap')
  assert.equal(words(image.querySelector('.slide-by')!), 'El sendero')
  assert.equal(print.querySelector('.slide-by'), null, 'its caption is under the print, not on it')
  const cover = await draw(t, { layout: 'title', title: 'El faro', image: 'img_foto8', kicker: 'Reportaje' } as Slide)
  const sheet = cover.querySelector('.slide')!
  assert.ok((sheet.getAttribute('class') ?? '').includes('pictured'))
  assert.ok(cover.querySelector('.slide-photo'), 'the sheet\'s own picture')
  assert.equal(cover.querySelector('.wash'), null, 'with a picture, no wash of its own')
  assert.equal(words(cover.querySelector('.slide-kicker')!), 'Reportaje')
})

test('a closing ends on the horizon: its line of ink and the sea under it, both silent and drawn without a filter', async (t) => {
  const host = await draw(t, { layout: 'closing', title: 'Buen viaje', bullets: [{ text: 'Sal a las 7:30' }], contact: 'Te aviso si cambia el vuelo' } as Slide)
  const horizon = host.querySelector('.slide-horizon')!
  assert.equal(attr(horizon, 'aria-hidden'), 'true')
  const h = horizonPaths(slideSeed('Buen viaje'))
  assert.deepEqual(['.h-line', '.h-sea', '.h-pool'].map((c) => attr(horizon.querySelector(c)!, 'd')), [h.line, h.sea, h.pool], 'the horizon of this title')
  assert.equal(horizon.querySelectorAll('filter').length, 0)
  assert.equal(words(host.querySelector('.slide-contact')!), 'Te aviso si cambia el vuelo', 'what she is told is text, not drawn')
  assert.equal(words(host.querySelector('.slide-title')!), 'Buen viaje')
})

test('a chapter is its number in serif and its title, with its own sky behind; a drawing is never the only thing that says something', async (t) => {
  const host = await draw(t, { layout: 'section', title: 'El plan', number: '1' } as Slide)
  assert.equal(words(host.querySelector('.slide-number')!), '1')
  assert.equal(words(host.querySelector('.slide-title')!), 'El plan')
  assert.ok(host.querySelector('.slide-chapter-wash'), 'its sky')
  // Every drawing of every design is silent, and none is a filter, an image or a word.
  const deck: Slide[] = [
    { layout: 'steps', title: 'a', items: PLAN } as Slide,
    { layout: 'agenda', title: 'b', items: ['x', 'y'], current: 0 } as Slide,
    { layout: 'cards', title: 'c', items: [{ title: 'x', badge: 'y', tone: 'good' }] } as Slide,
    { layout: 'metric', title: 'd', metrics: [{ value: 1, label: 'x', trend: [1, 2, 3] }] } as Slide,
    { layout: 'closing', title: 'e', bullets: [] } as Slide,
    { layout: 'callout', title: 'f', kicker: 'g', tone: 'bad' } as Slide,
  ]
  for (const slide of deck) {
    const drawing = await draw(t, slide)
    for (const mark of drawing.querySelectorAll('.slide-mark, .slide-blot, .slide-horizon')) {
      assert.equal(attr(mark, 'aria-hidden'), 'true', `${slide.layout}: a drawing is silent`)
      assert.equal(mark.querySelectorAll('filter, image, foreignObject, text').length, 0, `${slide.layout}: nothing but paths`)
    }
  }
})

test('a chapter\'s number that is a word is set whole above its title as a name, never as a numeral cut to «Parte…»; a numeral stays one', async (t) => {
  for (const number of ['Parte II', 'Capítulo 3', 'Acto primero']) {
    const word = await draw(t, { layout: 'section', title: 'Lo que costó', number } as Slide)
    assert.equal(words(word.querySelector('.slide-number')!), number, 'whole')
    assert.equal(attr(word.querySelector('.slide-number')!, 'class'), 'slide-number word')
  }
  for (const number of ['7', 'II', '2.3', '12', 'XII']) {
    const numeral = await draw(t, { layout: 'section', title: 'Obra', number } as Slide)
    assert.equal(attr(numeral.querySelector('.slide-number')!, 'class'), 'slide-number', `${number} is a numeral`)
    assert.equal(words(numeral.querySelector('.slide-number')!), number)
  }
  assert.equal((await draw(t, { layout: 'section', title: 'Sin número' } as Slide)).querySelector('.slide-number'), null, 'no number, none drawn')
})

test('a wash that would lay the sea under the light or the rose is kept apart on every sheet that has one: dawn and dusk say so, still and tide are left as they are', async (t) => {
  const classes = (host: FakeElement, own: string) => (attr(host.querySelector(`.${own}`)!, 'class') ?? '').split(/\s+/)
  const apart = (scene: string) => scene === 'dawn' || scene === 'dusk'
  // Covers and chapters: the scene their title picks (the four of them are among these).
  const titles = ['Ventas de otoño', 'Ruta del Teide', 'Mareas', 'Plan de viaje']
  assert.deepEqual(new Set(titles.map((title) => coverScene(title).scene)), new Set(COVER_SCENES), 'one title for each scene')
  for (const title of titles) {
    const scene = coverScene(title).scene
    const cover = await draw(t, { layout: 'title', title } as Slide)
    assert.equal(classes(cover, 'slide-cover-wash').includes('slide-apart'), apart(scene), `the cover of ${scene}`)
    assert.equal(attr(cover.querySelector('.slide-cover-wash')!, 'class'), `wash ${skyClass(scene, 'slide-cover-wash')}`)
    const chapter = await draw(t, { layout: 'section', title, number: '1' } as Slide)
    assert.equal(classes(chapter, 'slide-chapter-wash').includes('slide-apart'), apart(scene), `the chapter of ${scene}`)
  }
  // A callout's sky is its tone's: a warning's and a bad thing's are dawn and dusk, a good thing's the tide, neutral the still.
  const kept = new Map<string, boolean>()
  for (const tone of ['warning', 'accent', 'bad', 'good', 'neutral'] as const) kept.set(tone, classes(await draw(t, { layout: 'callout', title: 'Ojo', body: 'Algo.', tone } as Slide), 'slide-callout-wash').includes('slide-apart'))
  assert.deepEqual([...kept], [['warning', true], ['accent', true], ['bad', true], ['good', false], ['neutral', false]])
  // A question's sky is always the dawn.
  const choice = await draw(t, { layout: 'choice', title: '¿Seguimos?', options: [{ label: 'Sí' }, { label: 'No' }] } as Slide)
  assert.ok(classes(choice, 'slide-choice-wash').includes('slide-apart'))
  // The closing's (still) and a side's (still) are warm only, and keep to themselves.
  const closing = await draw(t, { layout: 'closing', title: 'Gracias', bullets: [] } as Slide)
  assert.ok(!classes(closing, 'slide-low').includes('slide-apart'))
  assert.deepEqual(['dawn', 'dusk', 'still', 'tide'].map((scene) => skyClass(scene, 'x')), ['x slide-apart', 'x slide-apart', 'x', 'x'])
  assert.equal(skyClass('noon', 'x'), 'x', 'a scene nobody asked about is left alone')
})

test('a picture shown whole is a print of its own shape: none before it is loaded, then the picture\'s own ratio; one that fills its print never asks for it', async (t) => {
  Object.assign(globalThis, { __pictures: true })
  t.after(() => void Object.assign(globalThis, { __pictures: false }))
  const loaded = async (host: FakeElement, w: number, h: number) => {
    await settle()
    const img = host.querySelector('.slide-photo img')!
    Object.assign(img, { naturalWidth: w, naturalHeight: h })
    img.dispatchEvent(new FakeEvent('load'))
    await settle()
    return host.querySelector('.slide-photo')!.style.getPropertyValue('--shape')
  }
  const whole = await draw(t, { layout: 'image', title: 'La lente', image: 'img_lente', fit: 'contain' } as Slide)
  await settle()
  assert.equal(whole.querySelector('.slide-photo')!.style.getPropertyValue('--shape'), '', 'before it is loaded the print has no shape of its own')
  assert.equal(await loaded(whole, 1600, 1000), '1.6', 'then the picture\'s own')
  // The longest panorama and the tallest portrait keep to the limits of the gallery's prints (0.5 to 2.4): never a hair of a print.
  assert.equal(await loaded(await draw(t, { layout: 'image', title: 'Panorama', image: 'img_pano', fit: 'contain' } as Slide), 6000, 1000), '2.4')
  assert.equal(await loaded(await draw(t, { layout: 'image', title: 'Retrato', image: 'img_retrato', fit: 'contain' } as Slide), 1000, 4000), '0.5')
  // A picture that fills its print (the default) is cut to it: it has no use for its own shape.
  assert.equal(await loaded(await draw(t, { layout: 'image', title: 'El camino', image: 'img_foto4', fit: 'cover' } as Slide), 1600, 1000), '')
  assert.equal(await loaded(await draw(t, { layout: 'image', title: 'El camino', image: 'img_foto4' } as Slide), 1600, 1000), '')
})

test('a shape nobody expected leaves a sheet, never a broken deck: what cannot be drawn is left out and the rest is', async (t) => {
  // React reports what an error boundary catches; here that is the point, not news.
  const report = console.error
  console.error = () => {}
  t.after(() => {
    console.error = report
  })
  const odd = async (slide: object) => (await draw(t, slide)).querySelector('.slide')
  assert.ok(await odd({ layout: 'steps', title: 'Pasos', items: [null, 'x', { title: 7 }, { title: 'Uno', status: 'constructor' }, { title: 'Dos', status: 'done' }] }))
  assert.ok(await odd({ layout: 'cards', title: 'Tarjetas', items: [null, { title: 'A', badge: 5, tone: 'rojo', value: {} }, { title: 'B', value: 3 }] }))
  assert.ok(await odd({ layout: 'metric', title: 'Cifras', metrics: [null, { label: 'x', value: {} }, { label: 'y', value: 2, trend: 'no' }] }))
  assert.ok(await odd({ layout: 'agenda', title: 'Agenda', items: [1, null, 'Tres'], current: 'uno' }))
  assert.ok(await odd({ layout: 'versus', title: 'Dos', left: { heading: 4, highlight: true }, right: null }))
  assert.ok(await odd({ layout: 'quote', quote: 42 }))
  assert.ok(await odd({ layout: 'closing', title: 7, bullets: 'no' }))
  // The ones that can be read, are: a step with a state nobody knows is a step still to do.
  const steps = await draw(t, { layout: 'steps', title: 'Pasos', items: [{ title: 'Uno', status: 'constructor' }, { title: 'Dos', status: 'done' }] })
  assert.deepEqual(steps.querySelectorAll('.track li[data-state]').map((li) => li.getAttribute('data-state')), ['todo', 'done'])
  const cards = await draw(t, { layout: 'cards', title: 'Tarjetas', items: [{ title: 'A', value: {} }, { title: 'B', value: 3 }] })
  assert.deepEqual(cards.querySelectorAll('.slide-card').map((c) => c.querySelectorAll('.slide-card-val').length), [0, 1], 'a figure that is neither a number nor words is not written')
})
