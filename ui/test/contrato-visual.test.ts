import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { splitProse } from '../src/components/chat/prose.ts'
import { closeMarkdown } from '../src/components/chat/steps.ts'
import { VisualContext } from '../src/chat/context.ts'
import { REFS, type ReaderView, type RefOut, type StoredRef } from '../../shared/articles.ts'
import type { BarChart, FlowChart, LinkCard, Slide } from '../src/components/chat/visual/types.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * What the interactive charts of the chat, Money's charts and the articles all build on, laid down before any of them:
 * which message a visual came in, which message an answer is, the light's blend by day and by night, and every word
 * they say in both languages. Nothing here is drawn yet: what she sees must not change.
 */

type El = { type: unknown; props: Record<string, any> }

// The real TSX module, with React's rendering replaced: an element is { type, props }, memo keeps the component as it
// is (and remembers it, so a component of the module can be expanded), hooks compute in place.
function load(file: string, dependencies: Record<string, unknown>) {
  const own = new Set<unknown>()
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const react = {
    memo: (f: unknown) => (own.add(f), f),
    useMemo: (f: () => unknown) => f(),
    useState: (v: unknown) => [v, () => {}],
    useRef: (current: unknown) => ({ current }),
    useContext: () => undefined,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useId: () => 'id',
  }
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => (name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : (dependencies[name] ?? {})) })
  return { exports: module.exports, own }
}

/** Every element of a tree, the module's own components drawn out (as React would), the stubs left as they are. */
function elements(node: unknown, own: Set<unknown>, out: { el: El; parent?: El }[] = [], parent?: El): { el: El; parent?: El }[] {
  if (Array.isArray(node)) for (const n of node) elements(n, own, out, parent)
  else if (node && typeof node === 'object' && 'type' in node) {
    const el = node as El
    if (own.has(el.type)) return elements((el.type as (p: unknown) => unknown)(el.props), own, out, parent)
    out.push({ el, parent })
    elements(el.props?.children, own, out, el)
  }
  return out
}

// ── Which message a visual came in, and which message an answer is ───────────────────────────────────────────────

function stretchBlock(view: Record<string, unknown>) {
  const Visual = function Visual() {}
  const Prose = function Prose() {}
  const { own } = load('chat/Thread.tsx', {
    './Visual.tsx': { Visual },
    './Prose.tsx': { Prose },
    './context.ts': { VisualContext },
    '../components/chat/thread.ts': { readStretch: () => view, sourcesOf: () => [] },
    '../components/chat/turn.ts': { stretchLabel: () => '' },
    '../fmt.ts': { clock: () => '' },
    '../i18n/index.ts': { t: (k: string) => k },
  })
  // esbuild renames a function that shares its name with the constant it is assigned to (StretchBlock2).
  const block = [...own].find((f) => /^StretchBlock\d*$/.test((f as { name?: string }).name ?? '')) as (p: unknown) => unknown
  assert.ok(block, 'chat/Thread.tsx draws each stretch of a turn in StretchBlock')
  const tree = elements(block({ stretch: { messages: [] }, conversationId: 'c1', live: false, waiting: false, names: new Map() }), own)
  return { tree, Visual, Prose }
}

const quiet = { saved: [], messages: [], plain: [], pictures: [], stopped: false, writing: false }

test('every visual of the conversation knows the message it came in, and Visual takes no new property for it', () => {
  const visuals = [
    { id: 'msg_a', createdAt: '2026-11-16T09:00:00.000Z', visual: { v: 1, kind: 'board', locale: 'es', charts: [] } },
    { id: 'msg_b', createdAt: '2026-11-16T09:00:05.000Z', visual: { v: 1, kind: 'deck', locale: 'es', deck: { title: 'x', slides: [] } } },
  ]
  const { tree, Visual } = stretchBlock({ ...quiet, reading: { answer: '', answerIds: [], notes: [] }, visuals })
  const drawn = tree.filter((x) => x.el.type === Visual)
  assert.equal(drawn.length, 2)
  drawn.forEach(({ el, parent }, i) => {
    assert.deepEqual(Object.keys(el.props), ['visual'], 'Visual is given only the visual')
    assert.equal(el.props.visual, visuals[i]!.visual)
    assert.ok(parent && parent.type === VisualContext.Provider, 'the message is said around it, by the context')
    // (Copied out of the module's realm: an object made there has that realm's prototype.)
    assert.deepEqual({ ...parent.props.value }, { id: visuals[i]!.id, createdAt: visuals[i]!.createdAt })
  })
})

test('Faro\'s answer says which message it is, so words she selects in it can say where they came from', () => {
  const answer = (writing: boolean) => {
    const { tree, Prose } = stretchBlock({ ...quiet, writing, reading: { answer: 'El faro se encendió en 1791.', answerIds: ['msg_r1', 'msg_r2'], notes: [] }, visuals: [] })
    const prose = tree.filter((x) => x.el.type === Prose)
    assert.equal(prose.length, 1)
    return prose[0]!.el.props
  }
  assert.equal(answer(false).messageId, 'msg_r1', 'the first stored reply the answer is made of')
  // While it is being written its last words are the draft's, not a stored message: it names none.
  assert.equal(answer(true).messageId, undefined)

  const { exports } = load('chat/Prose.tsx', {
    '../components/chat/prose.ts': { splitProse },
    '../components/chat/steps.ts': { closeMarkdown },
    '../components/markdown.ts': { markdownHtml: (s: string) => s },
  })
  const named = exports.Prose({ text: 'Hola.', messageId: 'msg_r1' }) as El
  assert.equal(named.props['data-message'], 'msg_r1')
  assert.match(named.props.className, /\bprose\b/)
  // Without one (a plain line, the ⌥Space panel) there is no attribute at all: React leaves an undefined one out.
  assert.equal((exports.Prose({ text: 'Hola.' }) as El).props['data-message'], undefined)
})

// ── The light's blend, what retires, the reader's width ───────────────────────────────────────────────────────────

/** The declarations of the first rule with exactly this selector (nested in an @media or not). */
function rule(css: string, selector: string): Record<string, string> {
  const at = css.indexOf(`${selector} {`)
  assert.ok(at >= 0, `tokens.css has no «${selector}»`)
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
  return Object.fromEntries([...body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]))
}

test('one blend for the light, which tints by day and lights by night in both dark modes', () => {
  const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8')
  const day = rule(css, ':root')
  assert.equal(day['--light-blend'], 'multiply')
  assert.equal(day['--retire'], '0.38')
  assert.equal(day['--reader-w'], 'clamp(400px, 38vw, 560px)')
  // The system's dark mode, unless she chose day…
  const system = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'))
  assert.equal(rule(system, ":root:not([data-theme='light'])")['--light-blend'], 'screen')
  // …and the night she chose herself.
  assert.equal(rule(css, ":root[data-theme='dark']")['--light-blend'], 'screen')
})

// ── Every word the three designs say, in both languages ──────────────────────────────────────────────────────────

const WORDS: Record<string, string[]> = {
  explorar: ['grafica', 'comoRecorrer', 'comoAcercar', 'elegido', 'nadaElegido', 'tramo', 'acercar', 'verTodo', 'dejarDeMirar'],
  visual: ['suma', 'cambio', 'media', 'total', 'acumulado', 'sinDato', 'hito', 'delTotal', 'deOrigen', 'soloSerie', 'todasLasSeries', 'categorias', 'puntos', 'resumenMaxMin', 'resumenDeA', 'resumenPartes', 'resumenFlujo', 'resumenIndicador', 'ordenarPor', 'copiarTabla', 'tablaCopiada', 'vDe', 'vA', 'vDelOrigen', 'vHito', 'notas', 'pantallaCompleta', 'irADiapositiva', 'diapositivaActual', 'laminas'],
  articulos: ['articulos', 'min', 'por', 'seAbreFuera', 'elegir', 'quitarDeLoElegido', 'leer', 'elegidos', 'elegidosVivo', 'hastaN', 'loElegido', 'loSeleccionado', 'preguntar', 'preguntarSobreEsto', 'preguntarSobreEste', 'comparar', 'resumir', 'dejarDeElegir', 'comparaEstos', 'resumeEste', 'resumeEstos', 'lector', 'cerrarLector', 'abrirEnLaWeb', 'abrirEnNavegador', 'copiarEnlace', 'letra', 'letraMayor', 'letraMenor', 'letraAl', 'enEstaPagina', 'quedan', 'citaDeFaro', 'loQueDiceFaro', 'trayendo', 'noPudeTraerlo', 'senalado', 'quitarSenalado', 'deLaRespuesta', 'fuenteN'],
  dinero: ['lenteFiltro', 'lenteSalenEntran', 'lenteEn', 'ahoraMiras', 'todoDeNuevo', 'fueraDeLoGuardado', 'verEn', 'marea', 'mareaResumen', 'neto', 'netoEl', 'netoTramo', 'netoSubio', 'netoBajo', 'netoIgual', 'desde', 'pulso', 'pulsoDia', 'pulsoDiaSolo', 'pulsoAntes', 'meses', 'mesHastaHoy', 'mesDesde', 'salieron', 'entraron', 'pleamar', 'mediaAntes', 'losDias', 'diaGasto', 'diasConGasto', 'diaSinGasto', 'diaPorLlegar', 'diaSinDatos', 'sinDatosTramo', 'ias', 'sinPrecio', 'enTuPlan', 'enTuMac', 'porSuCuenta', 'elBanco'],
}

test('every word of the three designs is written in Spanish and in English before anyone draws', () => {
  const catalogs = { es, en } as unknown as Record<string, Record<string, Record<string, unknown>>>
  for (const [lang, cat] of Object.entries(catalogs))
    for (const [ns, keys] of Object.entries(WORDS)) for (const k of keys) assert.ok(cat[ns]?.[k], `${lang}.${ns}.${k}`)
  // What the chat and Money share is said once, in explorar.*, not twice in different words.
  for (const k of ['acercar', 'verTodo', 'dejarDeMirar']) {
    assert.equal(k in es.dinero, false, `dinero.${k}`)
    assert.equal(k in es.visual, false, `visual.${k}`)
  }
  assert.equal(en.explorar.verTodo, 'Show everything')
  // The app's English already calls them transactions.
  assert.match(String((en.dinero.lenteFiltro as { other: string }).other), /transactions/)
})

// ── The shapes the Mac and the app agree on ──────────────────────────────────────────────────────────────────────

test('what she points to travels as ids and her own selection, ten at most', () => {
  assert.deepEqual(REFS, { max: 10, quoteChars: 600 })
  // The type-checker holds these to the shapes (npm run typecheck reads the tests too).
  const out: RefOut[] = [
    { kind: 'card', message: 'msg_t', ref: 0 },
    { kind: 'page', message: 'msg_t', ref: 1, quote: 'La linterna se apagó en 1981.' },
    { kind: 'answer', message: 'msg_r', quote: 'el faro de Hércules' },
    { kind: 'source', message: 'msg_w', url: 'https://example.org/faro' },
  ]
  const kept: StoredRef = { kind: 'card', message: 'msg_t', ref: 0, url: 'https://example.org/faro', site: 'example.org', title: 'El faro', published: '2026-11-14' }
  const view: ReaderView = { v: 1, readable: true, url: 'https://example.org/faro', site: 'example.org', title: 'El faro', blocks: [{ t: 'p', runs: [{ s: 'Texto', b: true }] }, { t: 'figure', image: 'img_abc' }, { t: 'hr' }], toc: [], lit: { block: 0, from: 0, to: 5 } }
  assert.deepEqual(out.map((r) => r.kind), ['card', 'page', 'answer', 'source'])
  assert.ok(kept.kind === 'card' && view.blocks.length === 3)
  // A card, a chart, a slide and a flow with every new field: all optional, so what is kept today still reads.
  const card: LinkCard = { url: 'https://example.org/faro', site: 'example.org', title: 'El faro', ref: 0, kind: 'article', byline: 'Ana', published: '2026-11-14', minutes: 6, readable: true, quote: 'La linterna se apagó en 1981.', lang: 'es', dir: 'ltr' }
  const bar: BarChart = { type: 'bar', labels: ['Jul', 'Ago'], series: [{ name: 'Gasto', values: [1, 2] }], marks: [{ at: 'Ago', label: 'rebajas' }] }
  const slide: Slide = { layout: 'metric', notes: 'Empieza por octubre.', metrics: [{ value: 3, label: 'x', trend: [1, 2, 3] }] }
  const flow: FlowChart = { type: 'flow', links: [{ from: 'Nómina', to: 'Alquiler', value: 850 }] }
  assert.ok(card && bar && slide && flow)
})
