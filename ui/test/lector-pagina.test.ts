import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement, useRef, useState, type ReactNode } from 'react'
import { keyAnswer } from '../src/components/approval-model.ts'
import { MODAL_SELECTOR, typingIn } from '../src/components/permission-model.ts'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { load, STAND_INS } from './support/render.ts'

/*
 * The reader and the tray running in a page, with react-dom's client (support/dom.ts): what a static render cannot show.
 *
 * Esc with the reader beside the chat (docs/visual/diseno-articulos.md §1.4 and §1.5, chat/Reader.tsx, chat/Tray.tsx):
 * it closes the reader first, then lets go of the picked cards, and only an Esc neither of them spent reaches a
 * request waiting for her (ui/PermissionCard.tsx, where Esc is «No»). The card's listener is on the window and was
 * there before the reader opened, as in the chat: it is the real rule of the card (keyAnswer, MODAL_SELECTOR,
 * typingIn), so a reader that spends its Esc too late lets the card refuse what Faro asked for.
 *
 * The words of the page are only the page's (§1.4, §1.6): what a screen reader hears before the lit sentence is not
 * text of the body, so it never reaches what she selects there, the quote that goes to Faro, what she copies, or the
 * passage the reader looks for when she opens it again.
 */

type Comp = (p: Record<string, unknown> & { children?: ReactNode }) => unknown
interface Opened {
  open: (r: { message: string; ref: number; card: { url: string; site: string; title: string }; find?: string }) => void
}
const view = {
  v: 1,
  readable: true,
  url: 'https://diario.example/cultura/faro',
  site: 'diario.example',
  title: 'El faro vuelve a encenderse',
  blocks: [{ t: 'p', runs: [{ s: 'La linterna se apagó en 1981 y nadie volvió a encenderla.' }] }],
  toc: [],
}
;(globalThis as { __view?: unknown }).__view = view
// The component first, while node has no page; then the page, then react-dom. The Mac's own bridges (api/platform.ts,
// reached through the picture viewer's file keeping) look for a window as they load: an empty one, only meanwhile.
const g = globalThis as Record<string, unknown>
g.window = {}
g.location = { search: '', hash: '', href: 'http://127.0.0.1/' }
const { ReaderHost, useReader, Tray, Sources, RefChips, togglePick, clearPicks, picksNow } = await load<{
  ReaderHost: Comp
  Sources: Comp
  RefChips: Comp
  useReader: () => Opened | undefined
  Tray: Comp
  togglePick: (p: { message: string; ref: number; url: string; site: string; title: string }) => number
  clearPicks: () => void
  picksNow: () => { list: unknown[] }
}>('test/support/lector-y-bandeja.ts', {
  'api/platform.ts': STAND_INS['api/platform.ts'] + 'export const mobileLayout = () => false, parseMoney = () => undefined',
  'api/asks.ts': STAND_INS['api/asks.ts'] + 'export const answerAsk = () => {}, openCreatedAgent = () => {}, pendingNow = () => false',
  'api/store.ts': `
    const unused = () => { throw new Error('unexpected chat action in a reader test') }
    export { unused as dropLocal, unused as loadMessages, unused as refreshState, unused as sendCode,
      unused as sendMessage, unused as setHandoffs, unused as steerQueuedMessage, unused as toast }
    export const api = () => ({ get: async (path) => globalThis.__readerGet ? globalThis.__readerGet(path) : globalThis.__view, holdMedia: async () => '' })
    export const getState = () => ({ connectionEpoch: 0 })
    export const useStore = (pick) => pick ? pick({ connectionEpoch: 0, conn: 'online', versions: {} }) : {}
    export const store = { get: () => ({}), set: () => {}, subscribe: () => () => {} }
  `,
})
delete g.window
delete g.location
const dom = installDom()
// What the reader and the tray ask of a page that the small one does not have.
g.HTMLTextAreaElement ??= class {}
g.HTMLInputElement ??= class {}
g.requestAnimationFrame ??= (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0)
g.cancelAnimationFrame ??= (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
g.getComputedStyle ??= () => ({ getPropertyValue: () => '' })
g.MutationObserver ??= class {
  observe() {}
  disconnect() {}
}
const still = { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
;(dom.window as unknown as { matchMedia: () => typeof still }).matchMedia = () => still
Object.assign(dom.window, { setTimeout, clearTimeout })
// Nothing is laid out: a scroll to the lit sentence goes nowhere.
;(FakeElement.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}
const page = dom.document as unknown as { querySelector: (s: string) => unknown; querySelectorAll: (s: string) => unknown[] }
page.querySelectorAll = (s) => dom.document.documentElement.querySelectorAll(s)
page.querySelector = (s) => dom.document.documentElement.querySelector(s)
;(dom.window as unknown as { innerWidth: number }).innerWidth = 1280
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

/** A request waiting for her, holding the keys: on the window, before anything else of the chat listens there. */
function approvalCard(t: TestContext) {
  const answers: string[] = []
  const onKey = (e: KeyboardEvent) => {
    if (typingIn(e.target) || document.querySelector(MODAL_SELECTOR)) return
    const answer = keyAnswer(e, 60_000)
    if (!answer) return
    e.preventDefault()
    answers.push(answer)
  }
  window.addEventListener('keydown', onKey)
  t.after(() => window.removeEventListener('keydown', onKey))
  return answers
}

/** The chat with its reader host and its tray; `inside` is drawn in the thread (a chart, say). */
async function mount(t: TestContext, inside?: ReactNode) {
  let reader: Opened | undefined
  const Grab = () => {
    reader = useReader()
    return null
  }
  function Chat() {
    const scope = useRef<HTMLElement | null>(null)
    return createElement('div', { className: 'chat', ref: scope }, createElement(ReaderHost as never, { scope }, createElement(Grab), inside, createElement(Tray as never)))
  }
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Chat)))
  await settle()
  t.after(() => {
    clearPicks()
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  /** The first card of a visual (`message`: another one, for an article not already kept from a moment ago). */
  const open = async (more: { message?: string; find?: string } = {}) => {
    flushSync(() => reader!.open({ message: 'msg_vis', ref: 0, card: { url: view.url, site: view.site, title: view.title }, ...more }))
    await settle()
  }
  return { host, open }
}
const esc = (el: FakeElement) => el.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))

test('Esc closes the reader beside the chat, and a request waiting for her is not refused by it', async (t) => {
  const answers = approvalCard(t)
  const { host, open } = await mount(t)
  await open()
  assert.equal(!!host.querySelector('.rd-panel'), true, 'the reader opens beside the chat')
  assert.equal(dom.document.activeElement.className, 'rd-title', 'with the focus on its title')
  esc(dom.document.activeElement)
  await settle()
  assert.equal(!!host.querySelector('.rd'), false, 'Esc closed the reader')
  assert.deepEqual(answers, [], 'and the request was not answered')
  // With nothing of the reader's or the tray's left to let go, Esc is the card's again.
  esc(dom.document.body)
  assert.deepEqual(answers, ['no'])
})

test('Esc lets go of the picked cards, and a request waiting for her keeps waiting', async (t) => {
  const answers = approvalCard(t)
  await mount(t)
  flushSync(() => void togglePick({ message: 'msg_vis', ref: 1, url: 'https://d.example/1', site: 'd.example', title: 'Uno' }))
  await settle()
  esc(dom.document.body)
  await settle()
  assert.equal(picksNow().list.length, 0, 'Esc let go of the card')
  assert.deepEqual(answers, [], 'and the request was not answered')
})

test('Esc closes the reader first and then lets go of the picked cards, and neither answers a request', async (t) => {
  const answers = approvalCard(t)
  const { host, open } = await mount(t)
  flushSync(() => void togglePick({ message: 'msg_vis', ref: 1, url: 'https://d.example/1', site: 'd.example', title: 'Uno' }))
  await settle()
  await open()
  assert.equal(picksNow().list.length, 1)
  esc(dom.document.activeElement)
  await settle()
  assert.equal(!!host.querySelector('.rd'), false, 'the first Esc closes the reader')
  assert.equal(picksNow().list.length, 1, 'and keeps what she picked')
  esc(dom.document.body)
  await settle()
  assert.equal(picksNow().list.length, 0, 'the second lets go of it')
  assert.deepEqual(answers, [], 'neither answered the request')
})

test('a chart in the thread that lets go of what it holds keeps its Esc: the reader stays open and the request waits', async (t) => {
  const answers = approvalCard(t)
  // A chart holding something spends its Esc in React's own listener (explore/Explore.tsx), as the kit promises.
  const chart = createElement('div', { className: 'ex-surface', tabIndex: 0, onKeyDown: (e: KeyboardEvent) => e.key === 'Escape' && e.preventDefault() })
  const { host, open } = await mount(t, chart)
  await open()
  const surface = host.querySelector('.ex-surface')!
  surface.focus()
  esc(surface)
  await settle()
  assert.equal(!!host.querySelector('.rd-panel'), true, 'the chart took the Esc: the reader is still open')
  assert.deepEqual(answers, [])
})

test('the name of the light is said to a screen reader and is never in the words she selects, copies or points to', async (t) => {
  const sentence = 'La linterna se apagó en 1981 y nadie volvió a encenderla.'
  ;(globalThis as { __view?: unknown }).__view = { ...view, lit: { block: 0, from: 0, to: 28 } }
  t.after(() => void ((globalThis as { __view?: unknown }).__view = view))
  const { host, open } = await mount(t)
  // The sentence Faro quoted, lit as the reader opens.
  await open({ message: 'msg_cita' })
  assert.equal(host.querySelector('.rd-body')?.textContent, sentence, 'the body holds the article’s words and nothing else')
  assert.equal(host.querySelectorAll('.rd-lit').length, 1)
  const quoted = host.querySelector('.rd-lit')!
  assert.equal(quoted.textContent, 'La linterna se apagó en 1981')
  assert.ok(quoted.getAttribute('data-said'), 'the light has its name, for a screen reader')
  esc(dom.document.activeElement)
  await settle()
  // A passage she pointed to, opened again from its chip: found, lit, and again only the page's words.
  await open({ message: 'msg_senalado', find: 'nadie volvió a encenderla' })
  assert.equal(host.querySelector('.rd-body')?.textContent, sentence)
  assert.equal(host.querySelector('.rd-lit')?.textContent, 'nadie volvió a encenderla')
  assert.notEqual(host.querySelector('.rd-lit')?.getAttribute('data-said'), quoted.getAttribute('data-said'), 'it is named as hers, not as Faro’s quote')
  // The name is drawn by the stylesheet, before the light, out of sight: generated text is never selected or copied.
  const css = readFileSync(new URL('../src/styles/articulos.css', import.meta.url), 'utf8')
  assert.match(css, /\.rd-lit\[data-said\]::before\s*\{[^}]*content:\s*attr\(data-said\)[^}]*clip/)
})

test('the minutes left stay on one line: where the buttons leave too little room only «6 MIN» is drawn, and a screen reader hears the whole phrase', async (t) => {
  ;(globalThis as { __view?: unknown }).__view = { ...view, minutes: 6 }
  t.after(() => void ((globalThis as { __view?: unknown }).__view = view))
  const { host, open } = await mount(t)
  await open({ message: 'msg_minutos' })
  const left = host.querySelector('.rd-left')!
  assert.equal(left.querySelector('.rd-left-long')?.textContent, 'Quedan 6 min')
  const short = left.querySelector('.rd-left-short')!
  assert.equal(short.textContent, '6 min')
  assert.equal(short.getAttribute('aria-hidden'), 'true', 'the short one is only drawn')
  // The bar's stylesheet: never two lines. The room is the label's own, what its buttons leave it (six on a phone that
  // shares, at 320 px or at 393): under the longest phrase («QUEDAN 12 MIN») it is out of sight (as .sr) and the short
  // one shows, never a phrase cut in half.
  const css = readFileSync(new URL('../src/styles/articulos.css', import.meta.url), 'utf8')
  assert.match(css, /\.rd-left \{[^}]*white-space: nowrap/)
  assert.match(css, /\.rd-left \{[^}]*container-type: inline-size/)
  const narrow = [...css.matchAll(/@container \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)].find((m) => m[2]!.includes('.rd-left-long'))
  assert.ok(narrow, 'a narrow block of its own')
  assert.ok(Number(narrow[1]) >= 100, 'room enough for the longest phrase, or the short one')
  assert.match(narrow[2]!, /\.rd-left-long \{[^}]*clip: rect\(0 0 0 0\)/)
  assert.match(narrow[2]!, /\.rd-left-short \{[^}]*display: inline/)
})


test('a slow source tap cannot open over the article selected afterwards', async (t) => {
  const source = { url: 'https://slow.example/story', site: 'slow.example', from: 'msg_slow_source' }
  const ref = { kind: 'card', message: 'msg_second_choice', ref: 0, url: view.url, site: view.site, title: view.title }
  let finish: (v: unknown) => void
  const pending = new Promise(resolve => { finish = resolve })
  const requests: string[] = []
  g.__readerGet = (path: string) => {
    requests.push(path)
    return path.includes('/peek/') ? pending : path.includes('/source/') ? { ...view, ...source, title: 'Late source' } : view
  }
  t.after(() => { delete g.__readerGet })
  const { host } = await mount(t, [
    createElement(Sources as never, { key: 'source', sources: [source] }),
    createElement(RefChips as never, { key: 'ref', refs: [ref] }),
  ])
  const first = host.querySelector('.src')!
  first.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))
  first.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 1 }))
  await settle()
  assert.ok(requests.some(path => path.includes('/peek/')), 'the first touch is waiting for its source')
  const second = host.querySelector('.rf-card')!
  second.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 1 }))
  await settle()
  assert.equal(host.querySelector('.rd-title')?.textContent, view.title)
  assert.equal(first.getAttribute('aria-busy'), null, 'the superseded chip stops waiting immediately')
  finish!({ v: 1, ...source, readable: true })
  await settle()
  assert.equal(host.querySelector('.rd-title')?.textContent, view.title)
  assert.ok(!requests.some(path => path.includes('/source/')), 'a superseded selection never starts reading')
  esc(host.querySelector('.rd-title')!)
  await settle()
  assert.equal(dom.document.activeElement, second, 'touch also returns to the exact reference that opened the reader')
})

test('a failed source read retries the same URL without leaving the article', async (t) => {
  let attempts = 0
  const paths: string[] = []
  g.__readerGet = (path: string) => {
    paths.push(path)
    if (++attempts === 1) throw new Error('publisher unavailable')
    return view
  }
  t.after(() => { delete g.__readerGet })
  const { host, open } = await mount(t)
  await open({ message: 'msg_retry_source' })
  assert.ok(host.querySelector('[role="alert"]'))
  const retry = host.querySelectorAll('button').find(b => b.textContent === 'Reintentar')
  assert.ok(retry)
  retry.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 1 }))
  await settle()
  assert.equal(host.querySelector('.rd-title')?.textContent, view.title)
  assert.ok(!host.querySelector('[role="alert"]'))
  assert.equal(dom.document.activeElement, host.querySelector('.rd-title'))
  assert.deepEqual(paths, ['/api/reader/msg_retry_source/0', '/api/reader/msg_retry_source/0'])
})


test('a changed source list does not leave the replacement citation marked as loading', async (t) => {
  const first = { url: 'https://slow.example/replaced', site: 'slow.example', from: 'msg_replaced' }
  const next = { url: 'https://next.example/new', site: 'next.example', from: 'msg_new' }
  let replace: (source: typeof first) => void
  let complete: (v: unknown) => void
  g.__readerGet = () => new Promise(resolve => { complete = resolve })
  t.after(() => { delete g.__readerGet })
  function Row() {
    const [source, setSource] = useState(first)
    replace = setSource
    return createElement(Sources as never, { sources: [source] })
  }
  const { host } = await mount(t, createElement(Row))
  const old = host.querySelector('.src')!
  old.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))
  old.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 1 }))
  await settle()
  assert.equal(old.getAttribute('aria-busy'), 'true')
  flushSync(() => replace(next))
  const replacement = host.querySelector('.src')!
  assert.equal(replacement.getAttribute('aria-busy'), null)
  complete!({ v: 1, ...first, readable: true })
  await settle()
  assert.equal(replacement.getAttribute('aria-busy'), null)
  assert.ok(!host.querySelector('.rd-title'))
})
