import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { FakeElement, FakeEvent, installDom, settle, type EventInit } from './support/dom.ts'
import { withFields } from './support/fields.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * The deck in a page with react-dom's client (diseno-visuales.md §1.11): the slide index (G, or its button) takes the
 * keys it needs and gives the focus back when it goes; typing in a field of a slide is never a key of the deck; a jump
 * from the index lands on the slide; and seen large, the speaker's notes are there when asked for and never in the
 * conversation. What a hand-written React cannot show: the index is taken out of the page while the focus is in it, and
 * the focus must not end on <body> (the arrows stop working there, and the next Esc closes the whole presentation).
 */

type Comp = (p: Record<string, unknown> & { children?: ReactNode }) => unknown
// The component first, while node has no page (the language stays Spanish); then the page, then react-dom.
const { Deck } = await load<{ Deck: Comp }>('src/chat/Deck.tsx')
const dom = installDom()
withFields(dom)
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

// A node has no scrolling: the strip goes where it is asked (and says so, as a browser does).
const scrolled: number[] = []
Object.assign(FakeElement.prototype, {
  scrollTo(this: FakeElement, o: { left?: number }) {
    scrolled.push(o.left ?? 0)
    this.scrollLeft = o.left ?? 0
    this.dispatchEvent(new FakeEvent('scroll', { bubbles: false, cancelable: false }))
  },
})

const fire = (el: FakeElement, type: string, init: EventInit = {}) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, ...init }))
const press = (el: FakeElement, key: string) => fire(el, 'keydown', { key })
const slide = (title: string, ...inside: ReactNode[]) => createElement('article', { slide: { layout: 'bullets', title, bullets: ['a'] } }, ...inside)
/** A slide of another design: the deck only reads its name and its layout, whatever draws it. */
const designed = (layout: string, title: string, more: object = {}) => createElement('article', { slide: { layout, title, ...more } })

async function mount(t: TestContext, ...slides: ReactNode[]) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Deck as never, { label: 'Demo' }, ...slides)))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  const q = (sel: string) => host.querySelector(sel)
  const deck = q('.deck')!
  const toggle = q('.deck-act-index')!
  const strip = q('.deck-strip')!
  Object.assign(strip, { clientWidth: 300 })
  /** Whether what has the focus is in the deck (the deck itself, or a button of it), and not <body>. */
  const inside = () => {
    const now = dom.document.activeElement
    return now !== dom.document.body && deck.contains(now)
  }
  const openIndex = async () => {
    fire(toggle, 'click')
    await settle()
    return host.querySelectorAll('.deck-index-item')
  }
  return { host, q, deck, toggle, strip, inside, openIndex }
}

/** Which slide the deck says she is on: the dot with the brush (aria-current), the one mark of where she is. */
const here = (root: FakeElement) => root.querySelectorAll('.deck-dots button').findIndex((b) => b.getAttribute('aria-current') === 'step')

test('choosing a slide from the index closes it and the focus stays in the deck, on the button that opened it', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'), slide('Tres'))
  const items = await d.openIndex()
  assert.equal(items.length, 3, 'the index opened with a line for each slide')
  items[2]!.focus()
  assert.ok(dom.document.activeElement === items[2], 'the focus is on the line she reached with the keys')
  fire(items[2]!, 'click')
  await settle()
  assert.equal(d.q('.deck-index'), null, 'the index closed')
  assert.ok(d.inside(), 'the focus did not fall to <body>')
  assert.ok(dom.document.activeElement === d.toggle, 'it went back to the button that opens the index')
  assert.equal(here(d.host), 2, 'the deck is on its last slide: its dot says so')
})

test('Esc on a line of the index closes only the index, and the arrows still move the deck', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'), slide('Tres'))
  const items = await d.openIndex()
  items[1]!.focus()
  const spent = press(items[1]!, 'Escape')
  await settle()
  assert.equal(spent, false, 'the Esc is spent: the presentation seen large does not close with it')
  assert.equal(d.q('.deck-index'), null, 'the index closed')
  assert.ok(d.inside(), 'the focus did not fall to <body>')
  scrolled.length = 0
  press(dom.document.activeElement as FakeElement, 'ArrowRight')
  assert.deepEqual(scrolled, [300], 'a key reaches the deck: the next slide')
})

test('G opens the index on the current row and G on a row closes it', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'))
  press(d.deck, 'g')
  await settle()
  const items = d.host.querySelectorAll('.deck-index-item')
  assert.equal(items.length, 2, 'G opens the index')
  assert.ok(dom.document.activeElement === items[0], 'the next Tab moves within the index')
  press(items[0]!, 'G')
  await settle()
  assert.equal(d.q('.deck-index'), null, 'G closes it')
  assert.ok(d.inside(), 'the focus did not fall to <body>')
})

test('closing the index from the bar leaves the focus where she had it', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'))
  await d.openIndex()
  const next = d.q('.deck-act-next')!
  next.focus()
  press(next, 'Escape')
  await settle()
  assert.equal(d.q('.deck-index'), null)
  assert.ok(dom.document.activeElement === next, 'nothing was taken from the button she was on')
})

test('arrow keys browse the index without moving the slide until a row is chosen', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'), slide('Tres'))
  const rows = await d.openIndex()
  assert.ok(dom.document.activeElement === rows[0])
  press(rows[0]!, 'ArrowRight')
  assert.ok(dom.document.activeElement === rows[1])
  press(rows[1]!, 'End')
  assert.ok(dom.document.activeElement === rows[2])
  assert.equal(here(d.host), 0)
  press(rows[2]!, 'Escape')
  await settle()
  assert.ok(dom.document.activeElement === d.toggle)
  assert.equal(here(d.host), 0)
})

test('typing in a field of a slide is never a key of the deck; Esc there closes the index first', async (t) => {
  const field = createElement('input', { className: 'slide-choice-input', type: 'text' })
  const d = await mount(t, slide('Uno'), slide('¿Cuál eliges?', field))
  const input = d.q('.slide-choice-input')!
  input.focus()
  scrolled.length = 0
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End', 'PageDown', 'PageUp', 'g', 'G', 'n', 'N', 'f', 'F']) {
    assert.equal(press(input, key), true, `«${key}» in the field is left to the field`)
  }
  assert.deepEqual(scrolled, [], 'no slide changed')
  assert.equal(d.q('.deck-index'), null, 'G in the field did not open the index')
  await d.openIndex()
  input.focus()
  assert.equal(press(input, 'Escape'), false, 'Esc in the field closes the index and is spent')
  await settle()
  assert.equal(d.q('.deck-index'), null)
  assert.ok(d.inside())
})

test('the index names every slide and says what each is', async (t) => {
  const d = await mount(t, designed('title', 'Portada del plan'), designed('versus', 'Opciones'), designed('choice', '¿Cuál eliges?'))
  const items = await d.openIndex()
  assert.match(items[0]!.textContent, /01.*Portada del plan.*Portada/)
  assert.match(items[1]!.textContent, /02.*Opciones.*Comparativa/)
  assert.match(items[2]!.textContent, /03.*¿Cuál eliges\?.*Elección/)
  assert.equal(items[0]!.getAttribute('aria-current'), 'step', 'the slide she is on is marked')
  // Where she is is said once, by the brush of its dot: no second bar of progress under the sheet.
  assert.equal(here(d.host), 0)
  assert.equal(d.q('.deck-progress'), null, 'no scrubber under the sheet')
  // The index is ruled lines on the deck's paper, not a tray: nothing but the rows and their hairlines.
  assert.equal(d.q('.deck-index')!.children.length, 1)
})

// ── Seen large ────────────────────────────────────────────────────────────────────────────────────────────────────────

const noted = (title: string, notes?: string) => createElement('article', { slide: { layout: 'bullets', title, bullets: ['a'], ...(notes ? { notes } : {}) } })
const layer = () => dom.document.querySelector('.deck-large')

test('the speaker notes: seen large, under the slide, when asked for; never in the conversation, even asked for', async (t) => {
  const d = await mount(t, noted('Uno', 'Nota 1'), noted('Dos', 'Nota 2'), noted('Tres', 'Nota 3'))
  assert.equal(d.q('.deck-act-notes'), null, 'no notes control in the conversation')
  assert.equal(d.q('.deck-notes'), null)
  fire(d.q('.deck-act-large')!, 'click')
  await settle()
  const large = layer()!
  assert.ok(large, 'seen large, over the page')
  assert.equal(large.querySelector('.deck')!.className, 'deck deck-presenting')
  assert.equal(large.querySelector('.deck-notes'), null, 'not until asked for')
  const control = large.querySelector('.deck-act-notes')!
  assert.deepEqual([control.getAttribute('aria-label'), control.getAttribute('aria-pressed')], ['Notas del orador', 'false'])
  fire(control, 'click')
  await settle()
  const panel = large.querySelector('.deck-notes')!
  assert.equal(panel.tagName, 'SECTION')
  assert.equal(panel.getAttribute('aria-label'), 'Notas del orador')
  assert.equal(panel.textContent, 'Nota 1')
  assert.equal(large.querySelector('.deck-act-notes')!.getAttribute('aria-pressed'), 'true')
  assert.equal(d.q('.deck-notes'), null, 'the conversation still has none')
  // No whole screen where the device has none (Safari on the iPhone); the cross puts the large view away.
  assert.equal(large.querySelector('.deck-act-screen'), null)
  fire(large.querySelector('.deck-act-close')!, 'click')
  await settle()
  assert.equal(layer(), null, 'the cross puts it away')
})

test('a deck with no notes has no notes control, large or not', async (t) => {
  const d = await mount(t, noted('Uno'), noted('Dos'))
  fire(d.q('.deck-act-large')!, 'click')
  await settle()
  assert.ok(layer())
  assert.equal(layer()!.querySelector('.deck-act-notes'), null)
  assert.equal(layer()!.querySelector('.deck-notes'), null)
})

test('seen large, Esc on a line of the index closes only the index, and the next Esc puts the presentation away', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'), slide('Tres'))
  fire(d.q('.deck-act-large')!, 'click')
  await settle()
  const large = layer()!
  fire(large.querySelector('.deck-act-index')!, 'click')
  await settle()
  const item = large.querySelector('.deck-index-item')!
  item.focus()
  assert.equal(press(item, 'Escape'), false, 'the Esc is spent on the index')
  await settle()
  assert.ok(layer(), 'the presentation is still there')
  assert.equal(large.querySelector('.deck-index'), null, 'the index closed')
  const now = dom.document.activeElement
  assert.ok(now !== dom.document.body && large.contains(now), 'the focus stayed in the presentation, not on <body>')
  press(now as FakeElement, 'Escape')
  await settle()
  assert.equal(layer(), null, 'the next Esc reaches the presentation and puts it away')
})

test('Esc puts the large view away, and the small deck is on the slide she left it at', async (t) => {
  const d = await mount(t, slide('Uno'), slide('Dos'), slide('Tres'))
  fire(d.q('.deck-act-large')!, 'click')
  await settle()
  const large = layer()!
  const strip = large.querySelector('.deck-strip')!
  Object.assign(strip, { clientWidth: 300 })
  press(large.querySelector('.deck')!, 'ArrowRight')
  await settle()
  assert.equal(here(large), 1, 'the second of three, seen large')
  const esc = new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  dom.window.dispatchEvent(esc)
  await settle()
  assert.equal(layer(), null, 'Esc closes it')
  assert.equal(here(d.host), 1, 'the small one went to the same slide')
  assert.ok(dom.document.activeElement === d.q('.deck-act-large'), 'activating the opener without prior focus still restores the button')
})
