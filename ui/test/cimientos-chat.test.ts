import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as geometry from '../src/components/chat/visual/geometry.ts'
import * as layout from '../src/components/chat/visual/layout.ts'
import * as labels from '../src/components/chat/visual/labels.ts'
import * as plotModel from '../src/components/chat/visual/plot.ts'
import * as toneModel from '../src/components/chat/visual/tones.ts'
import { DOT, FS, layoutDots, layoutGrid, layoutLying, layoutParts, layoutUpright, layoutWeb, plotHeight } from '../src/components/chat/visual/layout.ts'
import { funnel, lying, upright } from '../src/components/chat/visual/plot.ts'
import type { Chart, HeatmapChart, PieChart, RadarChart, ScatterChart } from '../src/components/chat/visual/types.ts'
import { IN_CHAT, IN_DECK, IN_LARGE } from '../src/chat/plot/context.ts'
import * as deckMath from '../src/components/chat/visual/deck.ts'
import * as tones from '../src/chat/plot/tone.ts'

/*
 * The foundations the interactive charts of the chat stand on (docs/visual/critica.md §11.2, V0): each drawing in its
 * own file of chat/plot/, drawing from a pure layout; the slides apart from the board; the large view apart from the
 * deck; what a chart knows of the place it is in; the width measured in one place; and the three sheets of the
 * visuals, which cascade in the order they were written. None of it may change what she sees.
 */

type El = { type: unknown; props: Record<string, any> }

/**
 * The real TSX module, with React's rendering replaced: an element is { type, props }, hooks compute in place (every
 * useState starts at `state` when given, and its setter is recorded), effects are kept for the test to run, and a
 * portal is an element of its own.
 */
function load(file: string, dependencies: Record<string, unknown>, o: { state?: unknown; globals?: Record<string, unknown> } = {}) {
  const effects: (() => void | (() => void))[] = []
  const sets: unknown[] = []
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const react = {
    memo: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useState: (v: unknown) => ['state' in o ? o.state : v, (x: unknown) => sets.push(x)],
    useRef: (current: unknown) => ({ current }),
    useContext: () => undefined,
    useEffect: (f: () => void | (() => void)) => void effects.push(f),
    useLayoutEffect: (f: () => void | (() => void)) => void effects.push(f),
    useImperativeHandle: () => {},
    useId: () => 'id',
    Children: { toArray: (x: unknown) => [x].flat() },
  }
  const dom = { createPortal: (children: unknown, target: unknown) => ({ type: 'portal', props: { children, target } }) }
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const require = (name: string) => (name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : name === 'react-dom' ? dom : (dependencies[name] ?? {}))
  runInNewContext(code, { module, exports: module.exports, require, ...o.globals })
  return { exports: module.exports, effects, sets }
}

/** Every element of a tree, depth first. */
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(n, out)
  else if (node && typeof node === 'object' && 'type' in node) {
    out.push(node as El)
    all((node as El).props?.children, out)
  }
  return out
}

const bars = (extra: object = {}) => upright({ type: 'bar', labels: ['ene', 'feb', 'mar', 'abr'], series: [{ name: 'Gasto', values: [120, 80, -40, 100] }], ...extra } as Extract<Chart, { type: 'bar' }>, 'es')

// ── Where everything goes: components/chat/visual/layout.ts ─────────────────────────────────────────────────────────

test('a chart across is a band in the column and grows on a wide sheet; its bands fill the plot exactly', () => {
  for (const W of [120, 343, 640, 720]) assert.equal(layoutUpright(bars(), W, 'es').H, Math.round(Math.min(260, Math.max(168, W * 0.46))), `W ${W}`)
  assert.equal(layoutUpright(bars(), 1000, 'es').H, 442, 'past 720 px it takes the height its width asks for (up to 260 × 1.7)')
  const L = layoutUpright(bars(), 640, 'es')
  // The left margin is the widest tick and 10 px; the four bands go from there to the right edge, each one centred.
  assert.equal(L.f.l, Math.ceil(Math.max(...L.y.ticks.map((v) => geometry.textWidth(L.fmt(v), FS)))) + 10)
  assert.equal(L.band.step * 4, 640 - L.f.l - L.f.r)
  assert.equal(L.x(0), L.f.l + L.band.step / 2)
  assert.ok(Math.abs(L.x(3) - (640 - L.f.r - L.band.step / 2)) < 1e-9)
  // Bars stand on zero: the scale holds the lowest and the highest, and zero is inside it.
  assert.ok(L.y(-40) <= L.H - L.f.b && L.y(120) >= L.f.t)
  assert.equal(L.base, L.y(0))
  assert.equal(L.say, true, 'one series of few bars, every value fitting its band: each says its own')
  const money = bars({ format: 'currency', currency: 'EUR', series: [{ name: 'Gasto', values: [123456, 80000, -40000, 100000] }] })
  assert.equal(layoutUpright(money, 640, 'es').say, true)
  assert.equal(layoutUpright(money, 160, 'es').say, false, 'in a narrow chart the values do not fit, and none is written')
  assert.equal(L.stride, 1)
  const many = upright({ type: 'line', labels: Array.from({ length: 40 }, (_, i) => `semana ${i + 1}`), series: [{ name: 'x', values: Array.from({ length: 40 }, (_, i) => i) }] } as Extract<Chart, { type: 'line' }>, 'es')
  assert.ok(layoutUpright(many, 375, 'es').stride > 1, 'forty names do not fit under 375 px: every few is written')
})

test('a chart lying down keeps its names to a third of the width and stacks its rows nine pixels apart', () => {
  const m = lying({ type: 'bar', horizontal: true, labels: ['Supermercado del barrio de siempre', 'Casa'], series: [{ name: 'a', values: [3, 1] }] } as Extract<Chart, { type: 'bar' }>, 'es')
  const L = layoutLying(m, 300)
  assert.equal(L.names, Math.ceil(300 * 0.36), 'a long name is cut, not the bars')
  assert.equal(L.l, L.names + 10)
  assert.equal(L.rows[0]!.at, 2)
  assert.equal(L.rows[1]!.at, 2 + L.rows[0]!.h + 9)
  assert.equal(L.H, L.rows[1]!.at + L.rows[1]!.h + 9 - 6)
  assert.equal(L.x(m.domain[0]), L.l)
  assert.equal(L.x(m.domain[1]), 300 - L.r)
  assert.deepEqual([L.thick(1), L.thick(2)], [12, 9])
  const f = layoutLying(funnel({ type: 'funnel', stages: [{ label: '', value: 1 }] }, 'es'), 300)
  assert.deepEqual([f.names, f.l], [0, 0], 'no names, no column for them')
})

test('parts of a whole: a ring up to five, a split bar beyond; the parts of the ring are a hair apart and never cross', () => {
  const pie = (n: number): PieChart => ({ type: 'donut', slices: Array.from({ length: n }, (_, i) => ({ label: `p${i}`, value: i + 1 })) })
  assert.equal(layoutParts(pie(5), 640).split, false)
  assert.deepEqual([layoutParts(pie(6), 640).split, layoutParts(pie(6), 640).bar], [true, 14])
  for (const W of [120, 375, 640]) {
    const L = layoutParts(pie(4), W)
    assert.equal(L.D, Math.round(Math.min(168, Math.max(96, W * 0.4))), `W ${W}`)
    assert.deepEqual([L.R, L.r0], [L.D / 2 - 1, (L.D / 2 - 1) * 0.66])
    for (let i = 0; i < L.arcs.length; i++) {
      assert.ok(L.arcs[i]!.from <= L.arcs[i]!.to)
      if (i) assert.ok(L.arcs[i]!.from > L.arcs[i - 1]!.to, 'a gap between two parts')
    }
    assert.ok(L.arcs.at(-1)!.to < Math.PI * 2)
  }
  assert.deepEqual(layoutParts(pie(1), 375).arcs, [{ from: 0, to: Math.PI * 2 }], 'a single part is the whole ring, with no gap')
  const odd = layoutParts({ type: 'pie', slices: [{ label: 'a', value: 3 }, { label: 'b', value: 0 }, { label: 'c', value: -1 }, { label: 'd', value: Number.NaN }, { label: 'e', value: 1 }] }, 375)
  assert.deepEqual(odd.slices.map((s) => s.label), ['a', 'e'], 'only the parts over zero are drawn')
  assert.equal(odd.total, 4)
})

test('dots: the axes hold every point, a bubble grows with the root of its size, a gap is not a point', () => {
  const c: ScatterChart = { type: 'bubble', series: [{ name: 's', points: [{ x: 1, y: 10, size: 4 }, { x: 5, y: 30, size: 16 }, { x: Number.NaN, y: 3 }] }] }
  const L = layoutDots(c, 640, 'es')
  assert.equal(L.series[0]!.length, 2)
  assert.equal(L.H, plotHeight(640, 0.56, 180, 280))
  for (const q of L.series[0]!) {
    assert.ok(L.x(q.x) >= L.f.l && L.x(q.x) <= 640 - L.f.r)
    assert.ok(L.y(q.y) <= L.H - L.f.b && L.y(q.y) >= L.f.t)
  }
  // A bubble is from 5 px up to a tenth of the plot's height (22 at most): the biggest one is as big as that, by the root of its size.
  const biggest = Math.max(10, Math.min(22, L.H / 9))
  assert.equal(L.r(16), biggest, 'the biggest bubble')
  assert.equal(L.r(4), 5 + (biggest - 5) * Math.sqrt(4 / 16))
  assert.equal(L.r(undefined), 5, 'a bubble without a size is the smallest')
  assert.equal(layoutDots({ ...c, type: 'scatter' }, 640, 'es').r(16), DOT, 'a scatter has no sizes: its dots are as big as a dab of ink, big enough to see')
  assert.ok(DOT >= 4, 'a dot of 3 px was too small on a phone')
})

test('a grid of numbers: cells between 14 and 26 px tall, a missing value is no cell, the scale starts at zero', () => {
  const c: HeatmapChart = { type: 'heatmap', x: ['a', 'b', 'c'], y: ['uno', 'dos'], values: [[1, null, 3], [4, 5]] }
  const L = layoutGrid(c, 300)
  assert.deepEqual([L.cell(0, 1), L.cell(1, 2), L.cell(1, 0)], [null, null, 4], 'a gap and a short row are no cells')
  assert.deepEqual([L.lo, L.hi], [0, 5])
  assert.equal(L.cw, (300 - L.names) / 3)
  assert.ok(L.ch >= 14 && L.ch <= 26)
  assert.equal(layoutGrid({ ...c, x: Array.from({ length: 40 }, (_, i) => String(i)) }, 300).ch, 14)
  assert.equal(L.H, Math.ceil(2 * L.ch + 20))
})

test('a web: never wider than 440 px, its outer ring on its radius, a value reaches 0…1 of its spoke', () => {
  const c: RadarChart = { type: 'radar', axes: ['a', 'b', 'c', 'd'], series: [{ name: 's', values: [5, 20, null, -3] }], max: 10 }
  const L = layoutWeb(c, 1000)
  assert.deepEqual([L.W, L.R, L.H], [440, 110, 272])
  assert.deepEqual(L.at(0, 1), [L.cx, L.cy - L.R], 'the first spoke points up')
  assert.ok(Math.abs(L.at(1, 1)[0] - (L.cx + L.R)) < 1e-9, 'the second, to the right')
  assert.deepEqual([5, 20, null, -3].map((v) => L.reach(v)), [0.5, 1, 0, 0])
  assert.equal(layoutWeb(c, 120).R, 40, 'never smaller than 40')
})

// ── Each drawing in its file, drawing from its layout: chat/plot/ ───────────────────────────────────────────────────

/** The paint (chat/plot/Paint.tsx, V2) as plain shapes: every shape is a wash, none is painted by hand here. */
const paint = {
  paintsAll: () => false,
  painted: () => undefined,
  shapeSeed: () => 0,
  WashShape: 'WashShape',
  AreaFade: 'AreaFade',
  Edge: 'Edge',
  Hatch: 'Hatch',
}
const plotDeps = (extra: Record<string, unknown> = {}) => ({
  '../../components/chat/visual/format.ts': { formatValue: (v: number) => String(v), formatShare: () => '' },
  '../../components/chat/visual/geometry.ts': { ...geometry, fit: (s: string) => s },
  '../../components/chat/visual/layout.ts': layout,
  '../../components/chat/visual/labels.ts': labels,
  '../../components/chat/visual/plot.ts': plotModel,
  '../../components/chat/visual/tones.ts': toneModel,
  './Paint.tsx': paint,
  './tone.ts': tones,
  ...extra,
})

test('bars are drawn where their layout puts them: as tall, the grid from its margin, each name under its band', () => {
  const { UprightPlot } = load('chat/plot/Upright.tsx', plotDeps()).exports
  const m = bars()
  const L = layoutUpright(m, 640, 'es')
  const svg = UprightPlot({ m, W: 640, locale: 'es', label: 'Gráfica' }) as El
  assert.deepEqual([svg.props.height, svg.props.viewBox, svg.props['aria-label']], [L.H, `0 0 640 ${L.H}`, 'Gráfica'])
  const els = all(svg)
  const grid = els.filter((e) => e.type === 'line' && (e.props.className === 'grid' || e.props.className === 'base'))
  assert.equal(grid.length, L.y.ticks.length)
  for (const g of grid) assert.deepEqual([g.props.x1, g.props.x2], [L.f.l, 640 - L.f.r])
  const names = els.filter((e) => e.type === 'text' && e.props.y === L.H - L.f.b + 15)
  assert.deepEqual(names.map((e) => e.props.x), [0, 1, 2, 3].map(L.x))
  assert.deepEqual(names.map((e) => e.props.children), m.labels)
  // Every bar is a wash (the sea, the first tone of a shape: tones.ts), never a plain slab of ink.
  assert.deepEqual(els.filter((e) => e.type === 'WashShape').map((e) => e.props.n), [1, 1, 1, 1])
})

test('the ring is drawn with its layout\'s arcs, and beyond five parts it is one split bar 14 px tall', () => {
  const arcs: unknown[][] = []
  const deps = plotDeps({ '../../components/chat/visual/geometry.ts': { sectorPath: (...a: unknown[]) => (arcs.push(a), 'M0 0'), fit: (s: string) => s }, './Legend.tsx': { Legend: 'Legend' } })
  const { PartsPlot, PartsSvg, ringInner } = load('chat/plot/Parts.tsx', deps).exports
  const c: PieChart = { type: 'donut', centerLabel: 'gastado', slices: [{ label: 'a', value: 2 }, { label: 'b', value: 1 }, { label: 'c', value: 1 }] }
  const L = layoutParts(c, 375)
  const ring = PartsPlot({ c, W: 375, locale: 'es', label: 'x' }) as El
  assert.equal(ring.props.className, 'plot-ring')
  // The picture (chat/plot/Parts.tsx PartsSvg): each slice on its layout's arc, the ring's hole as the paint has it.
  PartsSvg({ c, W: 375, locale: 'es', label: 'x' })
  assert.deepEqual(arcs, L.arcs.map((a) => [L.D / 2, L.D / 2, ringInner(c, L.R), L.R, a.from, a.to]))
  const many: PieChart = { type: 'pie', slices: Array.from({ length: 7 }, (_, i) => ({ label: `p${i}`, value: 1 })) }
  const split = [...all(PartsPlot({ c: many, W: 375, locale: 'es', label: 'x' })), ...all(PartsSvg({ c: many, W: 375, locale: 'es', label: 'x' }))]
  assert.equal(split.find((e) => e.type === 'svg')!.props.height, 14)
  assert.equal(split.filter((e) => e.type === 'WashShape').length, 7)
  assert.equal(split.filter((e) => e.type === 'Legend').length, 1)
})

test('the web is drawn on its spokes: each series reaches as far as its layout says', () => {
  const { WebPlot } = load('chat/plot/Web.tsx', plotDeps({ '../../components/chat/visual/geometry.ts': { linePath: (pts: unknown) => JSON.stringify(pts), fit: (s: string) => s } })).exports
  const c: RadarChart = { type: 'radar', axes: ['a', 'b', 'c'], series: [{ name: 's', values: [5, 20, null] }], max: 10 }
  const L = layoutWeb(c, 375)
  const svg = WebPlot({ c, W: 375, label: 'x' }) as El
  assert.equal(svg.props.width, L.W)
  // The first series of a web is a shape, so a wash of sea (tones.ts); its line is ink with a hint of it.
  const area = all(svg).find((e) => e.type === 'path' && e.props.className === 'area s1')!
  assert.equal(area.props.d, `${JSON.stringify([L.at(0, 0.5), L.at(1, 1), L.at(2, 0)])}Z`)
})

// ── What a chart knows of where it is: chat/plot/context.ts, chat/Deck.tsx, chat/plot/Large.tsx ──────────────────────

const deckDeps = (Large: unknown, PlotContext: unknown = { name: 'PlotContext' }) => ({
  '../components/chat/carousel.ts': { DOTS_MAX: 10, pageAt: () => 0, pageForKey: () => undefined },
  '../components/chat/visual/deck.ts': deckMath,
  '../components/explore/motion.ts': { fresh: () => false, stillNow: () => true },
  '../i18n/index.ts': { t: (k: string) => k },
  './context.ts': { VisualContext: { name: 'VisualContext' } },
  './plot/context.ts': { PlotContext, IN_DECK },
  './plot/Large.tsx': { Large, openFromButton: (open: () => void) => open },
})

test('a chart knows the place it is drawn in: the conversation by default, a deck on a slide, large over the window', () => {
  assert.deepEqual([IN_CHAT.where, IN_DECK.where, IN_LARGE.where], ['chat', 'deck', 'large'])
  for (const env of [IN_CHAT, IN_DECK, IN_LARGE]) assert.deepEqual([env.fresh, env.scale], [false, 1], 'nothing draws itself in, or larger, yet')
  const PlotContext = { name: 'PlotContext' }
  const { exports } = load('chat/Deck.tsx', deckDeps(function Large() {}, PlotContext))
  const deck = exports.Deck({ label: 'Plan', children: ['uno', 'dos'] }) as El
  const strip = deck.props.children[0] as El
  const pages = all((strip.type as (p: unknown) => unknown)(strip.props)).filter((e) => e.props.className === 'deck-page')
  assert.equal(pages.length, 2)
  for (const [i, page] of pages.entries()) {
    const inner = page.props.children as El
    assert.equal(inner.type, PlotContext, 'every slide is drawn inside the deck\'s place')
    assert.equal(inner.props.value, IN_DECK)
    assert.equal(inner.props.children, ['uno', 'dos'][i])
  }
})

test('a deck seen large is the large view holding the same strip: focus on the deck, its own layout, closed by its cross', () => {
  const Large = function Large() {}
  // Every useState of the module starts true: the deck as it is drawn once she asked to see it large.
  const { exports } = load('chat/Deck.tsx', deckDeps(Large), { state: true })
  const deck = exports.Deck({ label: 'Plan', children: ['uno', 'dos'] }) as El
  const [small, large] = deck.props.children as El[]
  assert.equal(large!.type, Large)
  assert.deepEqual([large!.props.label, large!.props.className, large!.props.focus], ['Plan', 'deck-large', '.deck'])
  const strip = large!.props.children as El
  assert.equal(strip.type, small!.type, 'the same strip as in the conversation')
  assert.deepEqual([strip.props.large, small!.props.large], [true, false])
  assert.equal(strip.props.onLarge, large!.props.onClose, 'its cross is the large view\'s close')
})

test('the large view: behind it out of reach, the focus on what it holds, Esc only when it is foremost, all given back after', () => {
  const calls: string[] = []
  let foremost = false
  const listeners = new Map<string, (e: unknown) => void>()
  const PlotContext = { name: 'PlotContext' }
  const body = { name: 'body' }
  const globals = {
    document: { body, activeElement: { focus: () => calls.push('focus back') } },
    // In the bubble phase (critica.md §3.3, the kit's contract): a chart it holds uses Esc first.
    window: { addEventListener: (type: string, f: (e: unknown) => void, capture?: boolean) => (assert.ok(!capture, 'bubble phase'), listeners.set(type, f)), removeEventListener: (type: string) => listeners.delete(type) },
  }
  const { exports, effects } = load(
    'chat/plot/Large.tsx',
    { '../../components/inert.ts': { holdInertOutside: () => (calls.push('inert'), () => calls.push('released')), topModal: () => foremost }, './context.ts': { PlotContext, IN_LARGE } },
    { globals },
  )
  let closed = 0
  const portal = exports.Large({ label: 'Plan', className: 'deck-large', focus: '.deck', onClose: () => closed++, children: 'strip' }) as El
  assert.equal(portal.type, 'portal')
  assert.equal(portal.props.target, body)
  const layer = portal.props.children as El
  assert.deepEqual([layer.props.className, layer.props.role, layer.props['aria-modal'], layer.props['aria-label'], layer.props['data-modal']], ['deck-large vis selectable', 'dialog', 'true', 'Plan', true])
  assert.deepEqual([(layer.props.children as El).type, (layer.props.children as El).props.value, (layer.props.children as El).props.children], [PlotContext, IN_LARGE, 'strip'], 'what it holds is seen large')
  layer.props.ref.current = { querySelector: (s: string) => (s === '.deck' ? { focus: () => calls.push('focus .deck') } : null) }
  const cleanup = effects[0]!() as () => void
  assert.deepEqual(calls, ['inert', 'focus .deck'])
  const key = (k: string, used = false) => {
    let prevented = used
    let stopped = false
    listeners.get('keydown')!({ key: k, defaultPrevented: used, preventDefault: () => (prevented = true), stopPropagation: () => (stopped = true) })
    return [prevented, stopped]
  }
  assert.deepEqual(key('Escape'), [false, false], 'a layer over it (a picture opened from a slide) takes Esc first')
  assert.equal(closed, 0)
  foremost = true
  assert.deepEqual(key('ArrowRight'), [false, false])
  // A chart it holds let go of what she looked at with this Esc: it stays open; the next Esc closes it.
  key('Escape', true)
  assert.equal(closed, 0)
  assert.deepEqual(key('Escape'), [true, false])
  assert.equal(closed, 1)
  cleanup()
  assert.deepEqual(calls, ['inert', 'focus .deck', 'released', 'focus back'])
  assert.equal(listeners.size, 0)
})

// ── The slides, apart from the board: chat/Slides.tsx and chat/Visual.tsx ──────────────────────────────────────────

test('a slide that carries a chart draws it as a piece of the board; the slides that carry none never ask for one', () => {
  const { exports } = load('chat/Slides.tsx', {
    '../ui/Safe.tsx': { Safe: 'Safe' },
    '../art/Wash.tsx': { Wash: 'Wash' },
    '../components/chat/visual/deck.ts': deckMath,
    '../components/chat/visual/read.ts': { isImageId: () => false, bulletLines: () => [], boldParts: (t: string) => [{ text: t }], choiceState: () => undefined },
    '../i18n/index.ts': { t: (k: string) => k },
  })
  const asked: unknown[] = []
  const piece = (chart: unknown) => (asked.push(chart), { type: 'Piece', props: { chart } })
  for (const layout of ['chart', 'table', 'timeline', 'comparison'] as const) {
    const chart = { type: 'bar', labels: ['a'], series: [{ name: 'x', values: [1] }] }
    const sheet = exports.SlideBlock({ slide: { layout, title: 'Gasto', chart, takeaway: 'Baja.' }, locale: 'es', piece }) as El
    assert.deepEqual([sheet.type, sheet.props.className, sheet.props['data-layout']], ['article', 'slide', layout])
    const els = all(sheet)
    assert.equal(els.filter((e) => e.type === 'Piece' && e.props.chart === chart).length, 1, layout)
    assert.ok(els.some((e) => e.props.className === 'vis-take' && e.props.children === 'Baja.'))
  }
  assert.equal(asked.length, 4)
  exports.SlideBlock({ slide: { layout: 'chart', title: 'Rota', chart: 'no es una gráfica' }, locale: 'es', piece })
  exports.SlideBlock({ slide: { layout: 'title', title: 'Portada' }, locale: 'es', piece })
  exports.SlideBlock({ slide: { layout: 'quote', quote: 'Algo' }, locale: 'es', piece })
  assert.equal(asked.length, 4)
})

test('a deck\'s slides get the board\'s own piece, in the visual\'s language', () => {
  const { exports } = load('chat/Visual.tsx', {
    '../components/chat/visual/read.ts': { readVisual: (v: unknown) => v },
    '../ui/Safe.tsx': { Safe: 'Safe' },
    '../i18n/index.ts': { t: (k: string) => k },
    './Chart.tsx': { drawn: () => true, Plot: 'Plot' },
    './Deck.tsx': { Deck: 'Deck' },
    './Slides.tsx': { SlideBlock: 'SlideBlock', sharesAnswers: () => false },
    './context.ts': { VisualContext: { name: 'VisualContext' }, useVisualMessage: () => undefined },
  })
  const chart = { type: 'bar', labels: ['a'], series: [{ name: 'x', values: [1] }] }
  const tree = exports.Visual({ visual: { kind: 'deck', locale: 'en', deck: { title: 'Plan', slides: [{ layout: 'title', title: 'x' }, { layout: 'chart', chart }] } } })
  const slides = all(tree).filter((e) => e.type === 'SlideBlock')
  assert.equal(slides.length, 2)
  assert.ok(slides.every((s) => s.props.locale === 'en' && typeof s.props.piece === 'function'))
  const piece = slides[1]!.props.piece(chart) as El
  assert.equal(piece.props.chart, chart)
  assert.equal(piece.props.locale, 'en')
  // The piece is the board's: drawn, a chart is its block, with its numbers under it.
  const block = (piece.type as (p: unknown) => El)(piece.props)
  assert.equal((block.type as { name: string }).name, 'ChartBlock')
})

// ── The width, measured in one place: explore/useWidth.ts ───────────────────────────────────────────────────────────

test('the width is measured before the first paint, in whole pixels, again whenever its box changes, and let go after', () => {
  const observed: unknown[] = []
  let resized: (() => void) | undefined
  let disconnected = 0
  class ResizeObserver {
    constructor(f: () => void) {
      resized = f
    }
    observe(el: unknown) {
      observed.push(el)
    }
    disconnect() {
      disconnected++
    }
  }
  const { exports, effects, sets } = load('explore/useWidth.ts', {}, { globals: { ResizeObserver } })
  const [ref, width] = exports.useWidth()
  assert.equal(width, 0, 'nothing is drawn before it is measured')
  let w = 343.8
  const box = { getBoundingClientRect: () => ({ width: w }) }
  ref.current = box
  const cleanup = effects[0]!() as () => void
  assert.deepEqual(sets, [343])
  assert.deepEqual(observed, [box])
  w = 720.2
  resized!()
  w = -3
  resized!()
  assert.deepEqual(sets, [343, 720, 0])
  cleanup()
  assert.equal(disconnected, 1)
  // Without ResizeObserver (an old WebKit), it is measured once.
  const old = load('explore/useWidth.ts', {}, { globals: {} })
  const [ref2] = old.exports.useWidth()
  ref2.current = box
  assert.equal(old.effects[0]!(), undefined)
  assert.deepEqual(old.sets, [0])
})

// ── The three sheets of the visuals, in the order they were written ─────────────────────────────────────────────────

/** The stylesheets in the order the app first imports them, as its modules are evaluated (depth first, in order). */
function sheetsInOrder(entry: string): string[] {
  const src = new URL('../src/', import.meta.url)
  const seen = new Set<string>()
  const sheets: string[] = []
  const visit = (file: string) => {
    const code = readFileSync(new URL(file, src), 'utf8')
    for (const m of code.matchAll(/^(?:import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      if (m[1] || !m[2]!.startsWith('.')) continue
      const path = new URL(m[2]!, new URL(file, src)).href.slice(src.href.length)
      if (seen.has(path)) continue
      seen.add(path)
      if (path.endsWith('.css')) sheets.push(path)
      else if (existsSync(new URL(path, src))) visit(path)
    }
  }
  visit(entry)
  return sheets
}

test('the three sheets of the visuals cascade in the order they were written: the charts\', the board\'s, the deck\'s, together', () => {
  // They were one sheet; split, a rule of one can only win over another as it did if they still come in this order,
  // with no other sheet between them.
  const order = sheetsInOrder('main.tsx')
  const at = order.indexOf('styles/plot.css')
  assert.ok(at > order.indexOf('styles/chat.css'), 'after the chat\'s own sheet')
  assert.deepEqual(order.slice(at, at + 3), ['styles/plot.css', 'styles/visual.css', 'styles/deck.css'])
  assert.ok(order.indexOf('styles/phone.css') > at + 2, 'and the phone\'s still the last')
})

test('a bubble never leaves the plot nor sits on the axes\' figures: the scales keep the biggest one\'s room on every side', () => {
  const c: ScatterChart = { type: 'bubble', series: [{ name: 'Ciudades', points: [{ x: 1, y: 3, size: 30 }, { x: 2, y: 5, size: 80 }, { x: 3, y: 2, size: 15 }, { x: 4, y: 4, size: 50 }] }] }
  for (const W of [300, 375, 640, 1000]) {
    const L = layoutDots(c, W, 'es')
    for (const q of L.series[0]!) {
      const [cx, cy, r] = [L.x(q.x), L.y(q.y), L.r(q.size)]
      assert.ok(cx - r >= L.f.l && cx + r <= W - L.f.r, `${W}: (${q.x}, ${q.y}) across, ${cx - r}…${cx + r}`)
      assert.ok(cy - r >= L.f.t && cy + r <= L.H - L.f.b, `${W}: (${q.x}, ${q.y}) up, ${cy - r}…${cy + r}`)
    }
  }
  // A scatter's dots keep their place on the axes' ends.
  const dots = layoutDots({ ...c, type: 'scatter' }, 640, 'es')
  assert.equal(dots.x(dots.x.domain[0]), dots.f.l)
})
