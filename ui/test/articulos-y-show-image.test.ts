import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import {
  cleanPageDescription,
  metaParts,
  publisherName,
  readMinutesOf,
  splitEditorialNote,
} from '../src/components/chat/articles.ts'
import { readerView } from '../src/components/chat/reader.ts'
import { describeStep, words } from '../src/components/chat/steps.ts'
import { readStretch } from '../src/components/chat/thread.ts'
import { galleryImages, galleryMode, linkCards, visualImages } from '../src/components/chat/visual/read.ts'
import { workSummary } from '../src/components/chat/work.ts'
import type { Message } from '../src/api/store.ts'
import esArticulos from '../src/i18n/es/articulos.ts'
import enArticulos from '../src/i18n/en/articulos.ts'
import esChat from '../src/i18n/es/chat.ts'
import enChat from '../src/i18n/en/chat.ts'
import esVisual from '../src/i18n/es/visual.ts'
import enVisual from '../src/i18n/en/visual.ts'
import { t, tIn } from '../src/i18n/index.ts'

/*
 * C14 TDD suite (UI):
 *  - Enriched article cards (note + description together, quote, highlights ≤ 4, readMinutes, visible one-tap actions
 *    with zero timer leaks and zero layout shift).
 *  - Reader context (note + highlights + direct Ask/Open outside/Copy actions).
 *  - Editorial Gallery (`resource`, `proof`, `compare`), PictureViewer metadata, dedup in readStretch, and work.ts labels.
 * How the cards and the reader look in a page is in recortes.test.ts (the real components, rendered).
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

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && 'props' in node) return textOf((node as El).props?.children)
  return ''
}

function loadTsx(
  file: string,
  dependencies: Record<string, unknown>,
  opts: { contexts?: Map<unknown, unknown>; globals?: Record<string, unknown> } = {},
) {
  const effects: (() => void | (() => void))[] = []
  const states: unknown[] = []
  const refs: { current: unknown }[] = []
  let sIdx = 0
  let rIdx = 0
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const react = {
    Fragment: 'Fragment',
    memo: (f: unknown) => f,
    createContext: (def: unknown) => ({ __def: def }),
    useMemo: (f: () => unknown) => f(),
    useCallback: <T,>(f: T) => f,
    useState: (init: unknown) => {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => unknown)() : init
      return [states[i], (next: unknown) => (states[i] = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[i]) : next)]
    },
    useRef: (init: unknown) => {
      const i = rIdx++
      if (!refs[i]) refs[i] = { current: init }
      return refs[i]
    },
    useContext: (ctx: unknown) => (opts.contexts?.has(ctx) ? opts.contexts.get(ctx) : (ctx as { __def?: unknown })?.__def),
    useEffect: (f: () => void | (() => void)) => void effects.push(f),
    useLayoutEffect: (f: () => void | (() => void)) => void effects.push(f),
    useId: () => 'id_c14',
  }
  const dom = { createPortal: (children: unknown, target: unknown) => ({ type: 'portal', props: { children, target } }) }
  const module = { exports: {} as Record<string, any> }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const require = (name: string) => {
    if (name === 'react') return react
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' }
    if (name === 'react-dom') return dom
    if (name.endsWith('.css')) return {}
    return dependencies[name] ?? {}
  }
  runInNewContext(code, { module, exports: module.exports, require, ...opts.globals })
  return {
    exports: module.exports,
    effects,
    reset(clear = false) {
      sIdx = 0
      rIdx = 0
      effects.length = 0
      if (clear) {
        states.length = 0
        refs.length = 0
      }
    },
  }
}

// ── 1. Pure model & reader parsing ──────────────────────────────────────────────────────────────────────

test('read.ts & reader.ts & articles.ts parse highlights (max 4), readMinutes, and gallery editorial fields safely', () => {
  const [card] = linkCards([
    {
      url: 'https://diario.example/faro',
      site: 'diario.example',
      title: 'El faro vuelve',
      note: 'Motivo de Faro',
      description: 'Descripción real del artículo',
      quote: 'La linterna se apagó en 1981',
      highlights: ['Punto 1', 'Punto 2', 'Punto 3', 'Punto 4', 'Punto 5 sobrante'],
      readMinutes: 7,
      readable: true,
      ref: 0,
    },
  ])
  assert.equal(card!.note, 'Motivo de Faro')
  assert.equal(card!.description, 'Descripción real del artículo')
  assert.deepEqual(card!.highlights, ['Punto 1', 'Punto 2', 'Punto 3', 'Punto 4'])
  assert.equal(card!.readMinutes, 7)
  assert.equal(readMinutesOf(card!), 7)
  assert.deepEqual(metaParts(card!), ['diario.example', '7 min'])

  // Invalid highlights / readMinutes are dropped cleanly
  const [bad] = linkCards([{ url: 'https://diario.example/b', title: 'B', highlights: [123, '   '], readMinutes: 0 }])
  assert.equal(bad!.highlights, undefined)
  assert.equal(bad!.readMinutes, undefined)

  // ReaderView preserves highlights and readMinutes
  const rv = readerView({
    v: 1,
    readable: true,
    url: 'https://diario.example/faro',
    site: 'diario.example',
    title: 'El faro',
    note: 'Nota editorial',
    highlights: ['Clave A', 'Clave B', 'Clave C', 'Clave D', 'Clave E'],
    readMinutes: 5,
    blocks: [{ t: 'p', runs: [{ s: 'Texto.' }] }],
    toc: [],
  })
  assert.ok(rv && rv.readable)
  assert.deepEqual(rv.highlights, ['Clave A', 'Clave B', 'Clave C', 'Clave D'])
  assert.equal(rv.readMinutes, 5)

  // Gallery editorial fields & mode
  assert.equal(galleryMode('proof'), 'proof')
  assert.equal(galleryMode('compare'), 'compare')
  assert.equal(galleryMode('resource'), 'resource')
  assert.equal(galleryMode('desconocido'), undefined)
  const imgs = galleryImages([
    { image: 'img_step1', label: 'Paso 1', caption: 'Abrí el panel', detail: 'Antes del cambio', site: 'ejemplo.org' },
    { image: '/Users/me/secret.png', label: 'No debe pasar' },
    { image: 'https://mal.example/a.png' },
  ])
  assert.deepEqual(imgs, [{ image: 'img_step1', label: 'Paso 1', caption: 'Abrí el panel', detail: 'Antes del cambio', site: 'ejemplo.org' }])
})

// ── 2. Editorial Links.tsx & Reader.tsx: mastheads, rubrics, single voice (never note + raw SEO soup), zero pill-button slop ──

test('mastheads, the rubric Faro gives a story, and the own line of a page cleaned', () => {
  assert.equal(publisherName('www.theguardian.com'), 'The Guardian')
  assert.equal(publisherName('washingtonexaminer.com'), 'Washington Examiner')
  assert.equal(publisherName('amazon.com'), 'Amazon')
  assert.equal(publisherName('diario.example'), 'diario.example')
  assert.deepEqual(splitEditorialNote('Noticia · La victoria eleva el recuento.'), { rubric: 'Noticia', body: 'La victoria eleva el recuento.' })
  assert.deepEqual(splitEditorialNote('Mejor oferta verificada por US$39.90.'), { body: 'Mejor oferta verificada por US$39.90.' })
  assert.equal(cleanPageDescription('Amazon.com: Hervidor Ejemplo 2 : Hogar', 'Hervidor Ejemplo 2'), 'Hervidor Ejemplo 2 : Hogar')
})


test('Media.tsx Gallery renders proof, compare, and resource modes with labels, details, natural aspect, and PictureViewer', () => {
  const vm = loadTsx(
    'chat/Media.tsx',
    {
      '../api/platform.ts': { platform: 'desktop' },
      '../api/store.ts': { api: () => ({}), getState: () => ({ conn: 'online' }), useStore: () => 0 },
      '../api/keep-file.ts': { keepNatively: () => Promise.resolve(), nativeKeep: () => false },
      '../components/chat/attach.ts': { clock: () => '', docKind: () => 'doc', keptName: (n: string) => n, shortName: (n: string) => n, sizeParts: () => ({ n: 1, unit: 'kb' }) },
      '../components/chat/carousel.ts': { pageAt: () => 0, pageForKey: () => undefined },
      '../components/chat/zoom.ts': { atRest: () => true, bound: (v: unknown) => v, pinched: (v: unknown) => v, REST: { scale: 1, x: 0, y: 0 }, zoomAt: (v: unknown) => v, ZOOM_TAP: 2 },
      '../components/inert.ts': { holdInertOutside: () => () => {}, topModal: () => true },
      '../fmt.ts': { num: (n: number) => String(n) },
      '../i18n/index.ts': { t },
      '../ui/Icon.tsx': { Icon: 'Icon' },
      './hooks.ts': { useMedia: () => ({ url: 'blob:img', failed: false }) },
    },
    {
      globals: {
        document: { body: {}, documentElement: { dataset: {} } },
        navigator: {},
      },
    },
  )

  const renderGallery = (props: Record<string, unknown>) => {
    vm.reset()
    const tree = vm.exports.Gallery(props) as El
    const expand = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(expand)
      if (!node || typeof node !== 'object' || !('type' in node)) return node
      const el = node as El
      if (typeof el.type === 'function') return expand((el.type as (p: unknown) => unknown)(el.props))
      return { ...el, props: { ...el.props, children: expand(el.props?.children) } }
    }
    return all(expand(tree))
  }

  // Proof mode
  const proofEls = renderGallery({
    mode: 'proof',
    label: 'Cómo lo hice',
    images: [
      { image: 'img_p1', label: 'Paso 1', caption: 'Abrí el menú', detail: 'Confirmé el estado previo.' },
      { image: 'img_p2', caption: 'Guardé los cambios' },
    ],
  })
  const proofList = proofEls.find((e) => e.type === 'ul' && String(e.props?.className).includes('gallery'))!
  assert.equal(proofList.props['data-mode'], 'proof')
  assert.ok(proofEls.some((e) => e.props?.className === 'gal-label' && textOf(e) === 'Paso 1'))
  assert.ok(proofEls.some((e) => e.props?.className === 'gal-label' && textOf(e) === 'Paso 2'), 'proof mode provides step fallback badge')
  assert.ok(proofEls.some((e) => e.props?.className === 'gal-detail' && textOf(e).includes('estado previo')))

  // Compare mode
  const cmpEls = renderGallery({
    mode: 'compare',
    label: 'Antes y después',
    images: [
      { image: 'img_a', label: 'Antes', caption: 'Original', detail: 'Sin ajustar márgenes' },
      { image: 'img_b', label: 'Después', caption: 'Editorial', detail: 'Con rejilla equilibrada' },
    ],
  })
  const cmpList = cmpEls.find((e) => e.type === 'ul' && String(e.props?.className).includes('gallery'))!
  assert.equal(cmpList.props['data-mode'], 'compare')
  assert.ok(cmpEls.some((e) => e.props?.className === 'gal-label' && textOf(e) === 'Antes'))
  assert.ok(cmpEls.some((e) => e.props?.className === 'gal-label' && textOf(e) === 'Después'))

  // PictureViewer renders label, caption, detail, navigation controls, and save button
  vm.reset(true)
  const pvTree = vm.exports.PictureViewer({
    images: [
      { id: 'img_a', mime: 'image/png', label: 'Antes', caption: 'Original', detail: 'Sin ajustar márgenes' },
      { id: 'img_b', mime: 'image/png', label: 'Después', caption: 'Editorial', detail: 'Con rejilla equilibrada' },
    ],
    start: 0,
    onClose: () => {},
  }) as El
  const pvEls = all(pvTree)
  assert.ok(pvEls.some((e) => e.props?.className === 'pv-label' && textOf(e) === 'Antes'))
  assert.ok(pvEls.some((e) => e.props?.className === 'pv-caption' && textOf(e) === 'Original'))
  assert.ok(pvEls.some((e) => e.props?.className === 'pv-detail' && textOf(e) === 'Sin ajustar márgenes'))
  assert.ok(pvEls.some((e) => String(e.props?.className ?? '').includes('pv-next')))
  assert.ok(pvEls.some((e) => String(e.props?.className ?? '').includes('pv-send')))

  // Dedup: show_image visual prevents loose image duplication in readStretch
  const msg = (m: Partial<Message>): Message => ({ id: 'm', seq: 1, conversationId: 'c', role: 'tool', content: '', source: 'tool', hidden: false, createdAt: '', ...m }) as Message
  const generated = msg({ id: 't1', seq: 1, toolName: 'image_generate', images: [{ id: 'img_only1', mime: 'image/png' }] })
  const shown = msg({
    id: 't2',
    seq: 2,
    toolName: 'show_image',
    visual: { v: 1, kind: 'board', locale: 'es', charts: [{ type: 'gallery', mode: 'resource', images: [{ image: 'img_only1', caption: 'Vista' }] }] },
  })
  assert.deepEqual(visualImages(shown.visual), ['img_only1'])
  assert.deepEqual(readStretch({ messages: [generated, shown] }, 'c').pictures, [])
})

// ── 4. work.ts / steps.ts labels for show_image (ES & EN) + i18n parity ─────────────────────────────────

test('steps.ts and work.ts label show_image cleanly in ES and EN, and all new i18n keys match', () => {
  assert.deepEqual(Object.keys(esArticulos).sort(), Object.keys(enArticulos).sort(), 'articulos ES/EN parity')
  assert.deepEqual(Object.keys(esChat).sort(), Object.keys(enChat).sort(), 'chat ES/EN parity')
  assert.deepEqual(Object.keys(esVisual).sort(), Object.keys(enVisual).sort(), 'visual ES/EN parity')

  assert.equal(words('show_image')[0], 'showimage')
  assert.equal(describeStep({ id: '1', name: 'show_image', args: { image: 'last', title: 'Mapa' }, pending: false }, new Map(), true).title, 'Te mostré una imagen')
  assert.equal(describeStep({ id: '2', name: 'show_image', args: { mode: 'compare', images: [{ image: 'a' }, { image: 'b' }] }, pending: false }, new Map(), true).title, 'Te mostré una comparativa')
  assert.equal(describeStep({ id: '3', name: 'show_image', args: { mode: 'proof', images: [{ image: 'a' }] }, pending: false }, new Map(), true).title, 'Te mostré el paso a paso')

  const turn = [
    { id: 'a', seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: '', toolCalls: [{ id: 'k1', name: 'show_image', arguments: JSON.stringify({ image: 'last' }) }] },
    { id: 'r', seq: 2, conversationId: 'c', role: 'tool', content: 'Mostré a tu persona una imagen.', toolCallId: 'k1', toolName: 'show_image', source: 'tool', hidden: false, createdAt: '' },
  ] as Message[]
  assert.equal(workSummary(turn).text, 'Te mostré una imagen')

  // English labels via tIn('en', ...)
  assert.equal(tIn('en', 'chat.mostroUnaImagen'), 'Showed you an image')
  assert.equal(tIn('en', 'chat.mostroUnaComparativa'), 'Showed you a comparison')
  assert.equal(tIn('en', 'chat.mostroUnPasoAPaso'), 'Showed you step by step')
  assert.equal(tIn('en', 'articulos.leerAqui'), 'Read here')
  assert.equal(tIn('en', 'articulos.leerAquiMin', { n: 5 }), 'Read here · 5 min')
  assert.equal(tIn('en', 'articulos.abrirFuera'), 'Open outside')
  assert.equal(tIn('en', 'visual.pasoN', { n: 2 }), 'Step 2')
})

// ── 5. CSS invariants: WCAG AA contrast, 320px compare stacking, coarse touch targets, motion guards ────
