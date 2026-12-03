import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { createElement } from 'react'
import { chapterWord, COVER_SCENES, coverScene, deckOwnsKey, largeScale, mountedSlides, presenterKey, quoteSize, rulerAt, shiftOf, skyClass, slideNotes, slideSeed, slideTitle, trendArea, trendLine, type KeyHop } from '../src/components/chat/visual/deck.ts'
import * as deckMath from '../src/components/chat/visual/deck.ts'
import { t } from '../src/i18n/index.ts'
import { html, load } from './support/render.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The slides (docs/visual/diseno-visuales.md §1.11; critica.md §5, §11.3 V3): only the slide on screen and its
 * neighbours are mounted, so forty open at once; the wash lags behind the ink; every cover has its own watercolour;
 * the keys are the deck's from anywhere in it but a field or something that scrolls by itself (a drawn arrow of its
 * bar included); the speaker notes are seen only large; and each design has its art (what each hands to its parts here;
 * what the parts draw, in ui/test/laminas-arte.test.ts).
 */

type El = { type: unknown; props: Record<string, any> }
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(n, out)
  else if (node && typeof node === 'object' && 'type' in node) {
    out.push(node as El)
    all((node as El).props?.children, out)
  }
  return out
}
const textOf = (node: unknown): string => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' && 'props' in node ? textOf((node as El).props.children) : '')

/** A TSX module as it is, with React's drawing replaced: an element is { type, props }; `open` turns every false state true. */
function vmLoad(file: string, deps: Record<string, unknown>, o: { open?: boolean; globals?: Record<string, unknown> } = {}) {
  const react = {
    Children: { toArray: (x: unknown) => [x].flat().filter((c) => c !== null && c !== undefined && c !== false) },
    memo: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : o.open && v === false ? true : v, () => {}],
    useRef: (current: unknown) => ({ current }),
    useContext: () => undefined,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useImperativeHandle: () => {},
    useId: () => 'id',
  }
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const require = (name: string) => (name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (deps[name] ?? {}))
  runInNewContext(code, { module, exports: module.exports, require, ...o.globals })
  return module.exports
}

// ── The arithmetic: components/chat/visual/deck.ts ──────────────────────────────────────────────────────────────────

test('only the slide on screen and its neighbours are mounted', () => {
  assert.deepEqual(mountedSlides(0, 40), { from: 0, to: 1 })
  assert.deepEqual(mountedSlides(5, 40), { from: 4, to: 6 })
  assert.deepEqual(mountedSlides(39, 40), { from: 38, to: 39 })
  assert.deepEqual(mountedSlides(70, 40), { from: 38, to: 39 })
  assert.deepEqual(mountedSlides(Number.NaN, 40), { from: 0, to: 1 })
  assert.deepEqual(mountedSlides(0, 1), { from: 0, to: 0 })
  assert.deepEqual(mountedSlides(0, 0), { from: 0, to: -1 }, 'no slide, none mounted')
})

test('while she slides, a slide is as far from the middle as it is: one to each side at most', () => {
  assert.equal(shiftOf(0, 300, 0), 0)
  assert.equal(shiftOf(0, 300, 1), 1)
  assert.equal(shiftOf(150, 300, 1), 0.5)
  assert.equal(shiftOf(150, 300, 0), -0.5)
  assert.equal(shiftOf(900, 300, 0), -1)
  assert.equal(shiftOf(0, 300, 7), 1)
  assert.equal(shiftOf(10, 0, 3), 0, 'a strip with no width yet')
})

test('every cover has its own watercolour, always the same one, from its title', () => {
  const a = coverScene('Ventas de otoño')
  assert.deepEqual(coverScene('Ventas de otoño'), a)
  assert.deepEqual(coverScene('  ventas de OTOÑO '), a, 'the same title, however it is written')
  const titles = ['El faro que vuelve', 'Ventas de otoño', 'Plan de viaje', 'Presupuesto 2027', 'La torre', 'Notas del puerto', 'Fareros', 'Mareas']
  const seen = titles.map(coverScene)
  for (const c of seen) {
    assert.ok(COVER_SCENES.includes(c.scene))
    assert.ok(Number.isInteger(c.seed) && c.seed >= 0 && c.seed < 997)
  }
  assert.ok(new Set(seen.map((c) => c.scene)).size >= 3, 'not one scene for all')
  assert.ok(new Set(seen.map((c) => c.seed)).size === titles.length, 'each its own seed')
})

test('what a slide says aloud, and its notes: text only, cut at 600, nothing when there is none', () => {
  assert.equal(slideNotes({ notes: '  Empieza por octubre.  ' }), 'Empieza por octubre.')
  assert.equal(slideNotes({ notes: 'x'.repeat(900) })!.length, 600)
  for (const s of [{}, { notes: 7 }, { notes: '   ' }, null, 'notes']) assert.equal(slideNotes(s), undefined)
  assert.equal(slideTitle({ layout: 'bullets', title: 'Lo **que** cambió' }), 'Lo que cambió')
  assert.equal(slideTitle({ layout: 'quote', quote: 'La luz no se apaga' }), 'La luz no se apaga')
  assert.equal(slideTitle({ layout: 'metric', metrics: [{ label: 'Gasto', value: 3 }] }), 'Gasto')
  assert.equal(slideTitle({ layout: 'image', image: 'img_a' }), '')
  assert.equal(slideTitle(undefined), '')
})

test('a figure\'s small line of ink: straight segments across its box, its dot where it ends; nothing to draw, none', () => {
  const line = trendLine([1, 3, 2, 5], 70, 16)!
  assert.match(line.d, /^M[\d. ]+(L[\d. ]+){3}$/, 'only M and L')
  assert.deepEqual(line.end, { x: 68, y: 2 }, 'the highest at the end, at the top right inside the box')
  assert.equal(trendLine([4, 4, 4], 70, 16)!.end.y, 8, 'a flat line in the middle')
  assert.equal(trendLine([1, Number.NaN, 'x', 3], 70, 16)!.d.split('L').length, 2, 'what is not a number is left out')
  for (const bad of [[1], [], 'x', Array.from({ length: 61 }, (_, i) => i), null]) assert.equal(trendLine(bad, 70, 16), undefined)
})

test('the area under a figure\'s line: the same line, closed down to the base of its box, ready to be painted', () => {
  const area = trendArea([1, 3, 2, 5], 70, 16)!
  assert.equal(area.d, trendLine([1, 3, 2, 5], 70, 16)!.d, 'the line of ink is the same')
  assert.deepEqual([area.from, area.to, area.base], [1, 5, 14], 'where it begins, where it ends and the base it stands on')
  assert.match(area.area, /^M[\d. ]+(L[\d. ]+){3}L68 14L2 14Z$/, 'down from the end to the base, back along it to the start')
  assert.match(area.area, /^[ML\d. Z]+$/, 'only the commands the paint can read')
  assert.equal(trendArea([1, Number.NaN, 4], 70, 16)!.from, 1, 'what is not a number is left out here as well')
  for (const bad of [[1], [], 'x', Array.from({ length: 61 }, (_, i) => i), null]) assert.equal(trendArea(bad, 70, 16), undefined)
})

test('a quote is set large for a phrase and smaller for a paragraph; the drawings of a slide have the seed of their words', () => {
  assert.deepEqual([quoteSize('Quien no ha subido al Teide no ha visto Canarias.'), quoteSize('x'.repeat(101)), quoteSize('x'.repeat(221)), quoteSize(undefined), quoteSize(7)], [undefined, 'l', 'xl', undefined, undefined])
  assert.equal(quoteSize(`  ${'x'.repeat(100)}  `), undefined, 'its spaces are not words')
  assert.equal(slideSeed('Puerto de la Cruz'), slideSeed('  puerto de la CRUZ '), 'the same words, however they are written')
  assert.ok(Number.isInteger(slideSeed('Costa Adeje')) && slideSeed('Costa Adeje') >= 0 && slideSeed('Costa Adeje') < 997)
  assert.notEqual(slideSeed('Norte'), slideSeed('Sur'))
})

test('a chapter\'s number is a numeral up to three characters and a word of its own from the fourth: «Parte II» is not a huge «Parte…»', () => {
  for (const numeral of ['7', '12', 'II', 'XII', '2.3', ' 4 ']) assert.equal(chapterWord(numeral), false, numeral)
  for (const word of ['Parte II', 'Capítulo 3', 'Acto primero', 'XIII']) assert.equal(chapterWord(word), true, word)
  for (const nothing of [undefined, null, 7, '', '   ', {}]) assert.equal(chapterWord(nothing), false)
  assert.equal(chapterWord('éééé'), true, 'by characters, not by bytes')
})

test('the scenes that lay the sea under the light are the ones a sheet keeps apart (dawn and dusk); the others have nothing to keep apart', () => {
  assert.deepEqual(COVER_SCENES.map((scene) => skyClass(scene, 'slide-cover-wash')), COVER_SCENES.map((scene) => (scene === 'dawn' || scene === 'dusk' ? 'slide-cover-wash slide-apart' : 'slide-cover-wash')))
  assert.equal(skyClass('night', 'x'), 'x', 'a scene a sheet never uses is left alone')
})

test('the deck\'s keys: from anywhere in it, a drawn arrow of its bar included; never a field\'s, never what scrolls by itself', () => {
  const plain: KeyHop = { field: false, scrollsX: false, scrollsY: false }
  const wide: KeyHop = { field: false, scrollsX: true, scrollsY: false }
  const tall: KeyHop = { field: false, scrollsX: false, scrollsY: true }
  const field: KeyHop = { field: true, scrollsX: false, scrollsY: false }
  for (const key of ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']) {
    assert.equal(deckOwnsKey(key, []), true, `the deck itself: ${key}`)
    assert.equal(deckOwnsKey(key, [plain, plain]), true, `a button of its bar: ${key}`)
    assert.equal(deckOwnsKey(key, [plain], true), false, `a key a chart used: ${key}`)
    assert.equal(deckOwnsKey(key, [field]), false, `a field: ${key}`)
  }
  assert.equal(deckOwnsKey('ArrowRight', [plain, wide]), false, 'a wide table scrolls across')
  assert.equal(deckOwnsKey('PageDown', [plain, wide]), true)
  assert.equal(deckOwnsKey('PageDown', [tall]), false, 'a long slide scrolls down')
  assert.equal(deckOwnsKey('ArrowRight', [tall]), true)
  assert.equal(deckOwnsKey('Home', [wide]), false)
  assert.equal(deckOwnsKey('Home', [tall]), false)
  for (const key of ['ArrowUp', 'Enter', ' ', 'a']) assert.equal(deckOwnsKey(key, []), false, key)
  assert.deepEqual(['f', 'F', 'n', 'N', 'x'].map(presenterKey), ['screen', 'screen', 'notes', 'notes', undefined])
})

test('seen large, a chart grows with the slide; a pointer on the ruler stands for a slide', () => {
  assert.deepEqual([largeScale(360), largeScale(720), largeScale(1080), largeScale(2400), largeScale(Number.NaN)], [1, 1, 1.5, 1.6, 1])
  assert.deepEqual([rulerAt(0, 200, 24), rulerAt(200, 200, 24), rulerAt(100, 200, 24), rulerAt(-10, 200, 24), rulerAt(500, 200, 24), rulerAt(50, 0, 24), rulerAt(5, 200, 1)], [0, 23, 12, 0, 23, 0, 0])
})

// ── The deck as it is drawn: chat/Deck.tsx ──────────────────────────────────────────────────────────────────────────

const sheet = ({ slide }: { slide: { title: string } }) => createElement('article', { className: 'slide' }, slide.title)
const slides = (n: number, notes = false) => Array.from({ length: n }, (_, i) => createElement(sheet as never, { key: i, slide: { layout: 'bullets', title: `Lámina ${i + 1}`, ...(notes ? { notes: `Nota ${i + 1}` } : {}) } }))

test('forty slides open at once: three sheets at most are drawn, the rest are empty sheets of the same width', async () => {
  const { Deck } = await load<{ Deck: (p: unknown) => unknown }>('src/chat/Deck.tsx')
  html(createElement(Deck as never, { label: 'Calentar' }, slides(3)))
  const started = cpuNow()
  const out = html(createElement(Deck as never, { label: 'Cuarenta' }, slides(40, true)))
  const took = cpuNow() - started
  assert.ok(took <= 100, `${took.toFixed(1)} ms`)
  assert.equal((out.match(/class="slide"/g) ?? []).length, 2, 'the first and its neighbour')
  assert.equal((out.match(/class="deck-page"/g) ?? []).length, 40)
  assert.equal((out.match(/<li class="deck-page"[^>]*inert=""[^>]*aria-hidden="true"/g) ?? []).length, 39, 'only the visible slide can take focus, including when a neighbour is mounted')
  // Beyond ten, the ruler (with its words for a screen reader) instead of a button per slide; drawn controls, no Icon.
  assert.match(out, /role="slider"[^>]*aria-valuetext="Diapositiva 1 de 40: Lámina 1"/)
  assert.doesNotMatch(out, /deck-dots/)
  assert.match(out, /aria-label="Siguiente"/)
  assert.doesNotMatch(out, /class="icon/)
  // Its notes are never drawn in the conversation, nor their control.
  assert.doesNotMatch(out, /Nota \d|deck-notes|Notas del orador/)
  // A few slides: a button for each, the one on screen marked as where she is.
  const few = html(createElement(Deck as never, { label: 'Pocas' }, slides(4)))
  assert.deepEqual([...few.matchAll(/aria-label="(Ir a la diapositiva \d)"/g)].map((m) => m[1]), ['Ir a la diapositiva 1', 'Ir a la diapositiva 2', 'Ir a la diapositiva 3', 'Ir a la diapositiva 4'])
  assert.equal((few.match(/aria-current="step"/g) ?? []).length, 1)
})

// ── The art of each design: chat/Slides.tsx ─────────────────────────────────────────────────────────────────────────

/** Slides.tsx as it is, with the parts it hands things to as plain names: what it asks of each is read off its tree. */
function slidesLoad() {
  const parts = Object.fromEntries(['Agenda', 'Bullets', 'Cards', 'Column', 'Figures', 'Kicker', 'Line', 'VersusPanel'].map((n) => [n, n]))
  return vmLoad('chat/Slides.tsx', {
    '../ui/Safe.tsx': { Safe: 'Safe' },
    '../art/Wash.tsx': { Wash: 'Wash' },
    '../art/ControlArt.tsx': { ControlArt: 'ControlArt' },
    './SlideArt.tsx': { Horizon: 'Horizon', SlideMark: 'SlideMark' },
    './SlideParts.tsx': parts,
    './Outline.tsx': { Track: 'Track' },
    '../components/chat/visual/deck.ts': deckMath,
    '../components/chat/visual/read.ts': { isImageId: (v: unknown) => typeof v === 'string' && v.startsWith('img_'), choiceState: () => undefined },
    '../i18n/index.ts': { t },
  })
}

test('each design has its art: a cover\'s own watercolour, a chapter\'s sky, a closing\'s horizon, the figures and the agenda\'s place', () => {
  const { SlideBlock } = slidesLoad()
  const draw = (slide: unknown) => all(SlideBlock({ slide, locale: 'es', piece: () => null }))
  const cover = draw({ layout: 'title', title: 'El faro que vuelve' }).find((e) => e.type === 'Wash')!
  assert.deepEqual([cover.props.scene, cover.props.seed, cover.props.className], [coverScene('El faro que vuelve').scene, coverScene('El faro que vuelve').seed, skyClass(coverScene('El faro que vuelve').scene, 'slide-cover-wash')])
  assert.notDeepEqual(draw({ layout: 'title', title: 'Presupuesto 2027' }).find((e) => e.type === 'Wash')!.props, cover.props, 'another deck, another watercolour')
  assert.ok(!draw({ layout: 'title', title: 'Con foto', image: 'img_abc' }).some((e) => e.type === 'Wash'), 'a cover with its picture has the picture')
  // A chapter's number: a numeral for «1» and a word (set above the title) for «Parte II».
  const numberOf = (number: string) => draw({ layout: 'section', title: 'El plan', number }).find((e) => e.type === 'p' && String(e.props.className).startsWith('slide-number'))!
  assert.deepEqual([numberOf('1').props.className, numberOf('Parte II').props.className], ['slide-number', 'slide-number word'])
  assert.equal(textOf(numberOf('Parte II')), 'Parte II', 'whole')
  // A chapter has its own sky, from its own title, softly behind; a closing, the wash from below and the horizon over it.
  const chapter = draw({ layout: 'section', title: 'El plan', number: '1' }).find((e) => e.type === 'Wash')!
  assert.deepEqual([chapter.props.scene, chapter.props.seed, chapter.props.className], [coverScene('El plan').scene, coverScene('El plan').seed, skyClass(coverScene('El plan').scene, 'slide-chapter-wash')])
  const end = draw({ layout: 'closing', title: 'Gracias', bullets: [] })
  const closing = end.find((e) => e.type === 'Wash')!
  assert.deepEqual([closing.props.scene, closing.props.className], ['still', 'slide-low'])
  assert.equal(end.find((e) => e.type === 'Horizon')!.props.seed, coverScene('Gracias').seed, 'its horizon is its own, and always the same')
  // The figures and the agenda are handed what they draw; the trend\'s own drawing is proved where it is drawn.
  const metrics = [{ label: 'Gasto', value: 980, trend: [3, 5, 4, 8] }, { label: 'Ahorro', value: 120 }]
  const figures = draw({ layout: 'metric', metrics }).find((e) => e.type === 'Figures')!
  assert.deepEqual([figures.props.metrics, figures.props.locale, figures.props.compact], [metrics, 'es', undefined])
  const agenda = draw({ layout: 'agenda', items: ['Antes', 'Ahora', 'Después'], current: 1 }).find((e) => e.type === 'Agenda')!
  assert.deepEqual([agenda.props.items, agenda.props.current], [['Antes', 'Ahora', 'Después'], 1])
  // A plan is the board's: numbered as it says, a checklist, or a track that runs across when it fits.
  const plan = (style?: string) => draw({ layout: 'steps', title: 'Plan', style, items: [{ title: 'Uno', status: 'done' }, { title: 'Dos' }] }).find((e) => e.type === 'Track')!.props
  assert.deepEqual([plan().chart.style, plan('numbered').chart.style, plan('checklist').chart.style, plan('track').chart.style], ['numbered', 'numbered', 'checklist', 'checklist'])
  assert.deepEqual([plan('track').across, plan('checklist').across], [true, false])
  assert.deepEqual(plan().chart.items.map((it: { title: string }) => it.title), ['Uno', 'Dos'])
  // The notes are never on the slide itself.
  assert.ok(!draw({ layout: 'bullets', title: 'x', bullets: ['a'], notes: 'Nota secreta' }).some((e) => textOf(e).includes('Nota secreta')))
})

test('a quote is between its own drawn marks, the words in between, and set smaller when it is long', () => {
  const { SlideBlock } = slidesLoad()
  const quote = (text: string) => all(SlideBlock({ slide: { layout: 'quote', quote: text, author: 'Dicho de la isla', role: 'Refrán' }, locale: 'es', piece: () => null })).find((e) => e.type === 'blockquote')!
  const short = quote('Quien no ha subido al Teide no ha visto Canarias.')
  const inside = [short.props.children].flat()
  assert.deepEqual([inside[0].props.name, inside[1], inside[2].props.name], ['quoteOpen', 'Quien no ha subido al Teide no ha visto Canarias.', 'quoteClose'], 'the open mark, her words, the close mark')
  assert.equal(short.props['data-size'], undefined)
  assert.equal(quote('Una frase mucho más larga. '.repeat(6)).props['data-size'], 'l')
  assert.equal(quote('Un párrafo entero. '.repeat(20)).props['data-size'], 'xl')
  const by = all(SlideBlock({ slide: { layout: 'quote', quote: 'x', author: 'Ana', role: 'Faro' }, locale: 'es', piece: () => null })).filter((e) => e.type === 'span')
  assert.deepEqual(by.map((e) => e.props.children), ['Ana', 'Faro'], 'who said it, and what she is')
})
