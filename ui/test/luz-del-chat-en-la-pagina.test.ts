import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, useState, type ReactNode } from 'react'
import { bandHits, type Anchor } from '../src/components/explore/hits.ts'
import type { Chart } from '../src/components/chat/visual/types.ts'
import type { Exploring, Readout } from '../src/components/explore/state.ts'
import { FakeElement, FakeEvent, installDom, settle, type EventInit } from './support/dom.ts'
import { load } from './support/render.ts'

/*
 * The chat's charts running in a page, with react-dom's client (diseno-visuales.md §1.5–§1.8): what a static render
 * cannot show. Seen large, Esc lets go of what the chart holds before it closes the view; what has just arrived draws
 * itself in once, not again when she zooms back out; touching the legend keeps what she picked; and a double click
 * that zooms says what is now in view. Invented figures only.
 */

type Props = Record<string, unknown> & { children?: ReactNode }
type Comp = (p: Props) => unknown
// The components first, while node has no page (their language stays Spanish); then the page, then react-dom.
const { Plot, Large, PlotContext, IN_CHAT, Explore } = await load<{ Plot: Comp; Large: Comp; PlotContext: Comp; IN_CHAT: object; Explore: Comp }>('test/support/chat-plot.ts')
const dom = installDom()
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const fire = (el: FakeElement, type: string, init: EventInit = {}) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, ...init }))
const key = (el: FakeElement, k: string, shift = false) => fire(el, 'keydown', { key: k, shiftKey: shift })

/** Something in the page, taken out again when the test ends (whether or not it passed). */
async function mount(t: TestContext, node: ReactNode) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(node))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host
}
/** The chart's surface in the page, laid out 1:1 (a pixel of the screen is a pixel of the chart). */
function surfaceOf(where: { querySelector(s: string): FakeElement | null }) {
  const surface = where.querySelector('.ex-surface')!
  const svg = where.querySelector('.ex')!
  const [w, h] = [Number(/width:(\d+)/.exec(svg.getAttribute('style') ?? '')?.[1] ?? 0), Number(/height:(\d+)/.exec(svg.getAttribute('style') ?? '')?.[1] ?? 0)]
  surface.box = { left: 0, top: 0, width: w, height: h }
  return surface
}

const months = ['jun', 'jul', 'ago', 'sep', 'oct', 'nov']
const both: Chart = { type: 'bar', title: 'Gasto e ingresos', format: 'currency', currency: 'EUR', labels: months, series: [{ name: 'Gasto', values: [1100, 1320, 980, 1210, 1240, 840] }, { name: 'Ingresos', values: [2100, 2100, 2350, 2100, 2100, 2100] }] }
const weeks = Array.from({ length: 60 }, (_, i) => `S${i + 1}`)
const weekly: Chart = { type: 'bar', title: 'Gasto por semana', format: 'currency', currency: 'EUR', labels: weeks, series: [{ name: 'Gasto', values: weeks.map((_, i) => 200 + ((i * 37) % 180)) }] }

test('seen large, Esc lets go of the stretch, then what is picked, then the light, and only then closes the view', async (t) => {
  let closed = 0
  const size = { W: 320, H: 200 }
  const bands = bandHits(6, 40, 280 / 6, (i): Anchor => ({ x: 40 + (280 / 6) * (i + 0.5), y: 60, box: { x0: 40 + (280 / 6) * i, y0: 10, x1: 40 + (280 / 6) * (i + 1), y1: 170 } }))
  const read = (s: Exploring): Readout | undefined => {
    const spot = s.lit?.spot ?? s.picked.at(-1)
    return spot && spot.k === 'cat' ? { kicker: months[spot.i]!, value: '1 €', rows: [], spoken: `${months[spot.i]}.` } : undefined
  }
  function Host() {
    const [open, setOpen] = useState(true)
    return open
      ? createElement(Large as never, { label: 'Gasto e ingresos', className: 'pl-large', focus: '.ex-surface', onClose: () => (closed++, setOpen(false)) }, createElement(Explore as never, { hits: bands, size, plot: { l: 40, t: 10, r: 0, b: 30 }, kind: 'categorical', where: 'large', read }, createElement('svg', { className: 'plot' })))
      : null
  }
  await mount(t, createElement(Host))
  const layer = dom.document.querySelector('.pl-large')!
  assert.ok(!!layer, 'the view is open, over the page')
  const surface = surfaceOf(layer)
  // (Elements are compared, never printed: one is too large for an assertion that fails.)
  assert.ok(dom.document.activeElement === surface, 'the chart has the keys')
  key(surface, 'ArrowRight')
  key(surface, 'Enter')
  key(surface, 'ArrowRight')
  key(surface, 'ArrowRight', true)
  await settle()
  const has = (sel: string) => dom.document.body.contains(layer) && !!layer.querySelector(sel)
  assert.ok(has('.ex-tools'), 'a stretch, a pick and the light')
  assert.equal(key(surface, 'Escape'), false, 'the stretch goes, and the Esc is spent')
  await settle()
  assert.equal(closed, 0, 'the view stays')
  assert.ok(!has('.ex-tools'))
  assert.ok(has('.ex-picked'))
  key(surface, 'Escape')
  await settle()
  assert.equal(closed, 0)
  assert.ok(!has('.ex-picked'), 'then what is picked')
  assert.equal(layer.querySelector('.ex-light')?.getAttribute('data-on'), '', 'the light is still on')
  key(surface, 'Escape')
  await settle()
  assert.equal(layer.querySelector('.ex-light')?.getAttribute('data-on'), null, 'then the light')
  assert.equal(closed, 0)
  key(surface, 'Escape')
  await settle()
  assert.equal(closed, 1, 'holding nothing, Esc closes the view')
  assert.ok(!dom.document.querySelector('.pl-large'))
})

test('what has just arrived draws itself in once: zoomed in and back out, it is already drawn', async (t) => {
  const host = await mount(t, createElement(PlotContext as never, { value: { ...IN_CHAT, fresh: true } }, createElement(Plot as never, { chart: weekly, locale: 'es', width: 640 })))
  const fresh = () => host.querySelector('svg.plot')!.getAttribute('data-fresh')
  assert.equal(fresh(), '', 'it has just arrived: it draws itself in')
  const surface = surfaceOf(host)
  surface.focus()
  key(surface, '+')
  await settle(60)
  assert.ok(!!host.querySelector('.ex-tools-end'), 'zoomed in')
  assert.equal(fresh(), null)
  key(surface, '0')
  await settle(60)
  assert.ok(!host.querySelector('.ex-tools-end'), 'the whole of it again')
  assert.equal(fresh(), null, 'not drawn in a second time')
})

test('touching the legend to leave one series alone keeps what she picked; a tap anywhere else lets it go', async (t) => {
  const host = await mount(t, createElement(Plot as never, { chart: both, locale: 'es', width: 640 }))
  const surface = surfaceOf(host)
  surface.focus()
  key(surface, 'ArrowRight')
  key(surface, 'Enter')
  for (let i = 0; i < 3; i++) key(surface, 'ArrowRight')
  key(surface, 'Enter')
  await settle()
  const picked = () => host.querySelectorAll('.ex-picked').length
  assert.equal(picked(), 2, 'jun and sep')
  const ingresos = host.querySelectorAll('.pl-key')[1]!
  const tap = (el: FakeElement) => {
    const at = { pointerId: 4, pointerType: 'mouse', clientX: 300, clientY: 260, button: 0 }
    fire(el, 'pointerdown', { ...at, buttons: 1 })
    fire(el, 'pointerup', { ...at, buttons: 0 })
    fire(el, 'click', { detail: 1 })
  }
  tap(ingresos)
  await settle()
  assert.equal(ingresos.getAttribute('aria-pressed'), 'true', 'Ingresos alone')
  assert.equal(picked(), 2, 'the two picks stay, and their difference with them')
  const elsewhere = dom.document.body.appendChild(dom.document.createElement('p'))
  tap(elsewhere)
  await settle()
  assert.equal(picked(), 0, 'a tap somewhere else lets them go')
  dom.document.body.removeChild(elsewhere)
})

test('a double click that zooms to a stretch says what is now in view, never «Nada elegido»', async (t) => {
  const size = { W: 320, H: 200 }
  const n = 24
  const step = 280 / n
  const hits = bandHits(n, 40, step, (i): Anchor => ({ x: 40 + step * (i + 0.5), y: 60, box: { x0: 40 + step * i, y0: 10, x1: 40 + step * (i + 1), y1: 170 } }))
  const read = (s: Exploring): Readout | undefined => {
    if (s.range) return { kicker: '', value: '', rows: [], spoken: `De ${s.range.from} a ${s.range.to}.` }
    const spot = s.lit?.spot ?? s.picked.at(-1)
    return spot && spot.k === 'cat' ? { kicker: `${spot.i}`, value: '', rows: [], spoken: `${spot.i}.` } : undefined
  }
  const host = await mount(t, createElement(Explore as never, { hits, size, plot: { l: 40, t: 10, r: 0, b: 30 }, kind: 'categorical', where: 'chat', zoom: true, read }, createElement('svg', { className: 'plot' })))
  const surface = surfaceOf(host)
  const said = () => host.querySelector('[aria-live]')!.textContent
  const mouse = (type: string, x: number, at: number, buttons: number) => fire(surface, type, { pointerId: 1, pointerType: 'mouse', button: 0, buttons, clientX: x, clientY: 100, timeStamp: at })
  // Dragged from the second week to the seventh: a stretch.
  mouse('pointerdown', 60, 1000, 1)
  mouse('pointermove', 90, 1040, 1)
  mouse('pointermove', 120, 1080, 1)
  mouse('pointerup', 120, 1100, 0)
  await settle(220)
  assert.match(said(), /^De 1 a 6\.$/)
  // A double click on it zooms to it.
  mouse('pointerdown', 90, 2000, 1)
  mouse('pointerup', 90, 2040, 0)
  mouse('pointerdown', 90, 2120, 1)
  mouse('pointerup', 90, 2160, 0)
  await settle(220)
  assert.ok(!!host.querySelector('.ex-tools-end'), 'zoomed in')
  assert.notEqual(said(), 'Nada elegido')
  assert.match(said(), /^De \d+ a \d+\.$/, 'what is in view')
})
