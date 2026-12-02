import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, useState, type ReactNode } from 'react'
import { bandHits, type Anchor } from '../src/components/explore/hits.ts'
import type { Exploring, Readout } from '../src/components/explore/state.ts'
import { FakeElement, FakeEvent, installDom, settle, type EventInit } from './support/dom.ts'
import { load } from './support/render.ts'

/*
 * The kit's layer running in a page, with react-dom's client (docs/visual/critica.md §3.2, §3.3): what a static render
 * cannot show. An owner that keeps the readout settles; a drawn control used from the keys gives the focus back to
 * the chart; only a deck strip may hold a finger's scroll back; a finger feels each datum once; and Esc is the
 * chart's only while it holds something. The device is a stand-in that writes down each haptic.
 */

type Props = Record<string, unknown> & { children?: ReactNode }
type Comp = (p: Props) => unknown
const haptics: string[] = []
;(globalThis as { __haptics?: string[] }).__haptics = haptics
// The component first, while node has no page (its language stays Spanish); then the page, then react-dom.
const { Explore } = await load<{ Explore: Comp }>('src/explore/Explore.tsx', {
  'api/platform.ts': `
    export const platform = 'ios'
    export const haptic = async (kind) => { globalThis.__haptics.push(kind) }
    export const openExternal = async () => {}
    export const copyText = async () => true
  `,
})
const dom = installDom()
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const size = { W: 320, H: 200 }
const plot = { l: 40, t: 10, r: 0, b: 30 }
// n bands across the 280 px from x = 40 (six: 46.67 px each).
const bands = (n: number) => bandHits(n, 40, 280 / n, (i): Anchor => ({ x: 40 + (280 / n) * (i + 0.5), y: 60 + (i % 6) * 10, box: { x0: 40 + (280 / n) * i + 2, y0: 10, x1: 40 + (280 / n) * (i + 1) - 2, y1: 170 } }))
const bands6 = bands(6)
const chart = () => createElement('svg', { className: 'plot', width: 320, height: 200 })
const months = (values: readonly number[]) => (s: Exploring): Readout | undefined => {
  const spot = s.lit?.spot ?? s.picked.at(-1)
  return spot && spot.k === 'cat' ? { kicker: `mes ${spot.i}`, value: `${values[spot.i]} €`, rows: [], spoken: `Mes ${spot.i}: ${values[spot.i]} €.` } : undefined
}
const explore = (p: Props) => createElement(Explore as never, { hits: bands6, size, plot, kind: 'categorical', where: 'chat', read: months([1, 2, 3, 4, 5, 6]), ...p }, chart())

/** A chart in the page, taken out again when the test ends (whether or not it passed). */
async function mount(t: TestContext, node: ReactNode) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  // Drawn now, its effects run with it: a render left to React's scheduler races the timer of settle() on a busy
  // machine, and the chart would be looked at before it has said anything.
  flushSync(() => root.render(node))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  const surface = host.querySelector('.ex-surface')!
  // Laid out 1:1: a pixel of the screen is a pixel of the chart.
  surface.box = { left: 0, top: 0, width: size.W, height: size.H }
  return { host, surface }
}
/**
 * Until what a timer of the chart's own set off is drawn: React draws a change that no event made when its scheduler
 * gets to it, which on a busy machine can be after a test's own timer has fired.
 */
async function until(done: () => boolean, ms = 2000) {
  const end = performance.now() + ms
  while (!done() && performance.now() < end) await settle(5)
}
const fire = (el: FakeElement, type: string, init: EventInit = {}) => el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, ...init }))
const key = (el: FakeElement, k: string, shift = false) => fire(el, 'keydown', { key: k, shiftKey: shift })
/** Where the focus is, in words (an element is too large to be printed by an assertion that fails). */
const focused = () => {
  const el = dom.document.activeElement
  return `${el.tagName.toLowerCase()}${el.className ? `.${el.className.split(' ').join('.')}` : ''}`
}

test('an owner that keeps the readout in its state and writes `read` inline settles: told once per change, and again when its data change', async (t) => {
  let renders = 0
  let told = 0
  let setValues: (v: number[]) => void = () => {}
  function Owner() {
    renders++
    const [values, set] = useState([3, 5, 2, 6, 4, 1])
    const [big, setBig] = useState<Readout | undefined>()
    setValues = set
    // The owner's own figure: the chart says nothing itself, the owner shows what it is told.
    return createElement(
      'div',
      null,
      explore({
        where: 'page',
        ficha: 'none',
        read: (s: Exploring) => months(values)(s),
        onChange: (_s: Exploring, r: Readout | undefined) => {
          told++
          // Without an end to it this would be a page that never stops drawing: past 40, the test has its answer.
          if (told < 40) setBig(r)
        },
      }),
      createElement('p', { className: 'big' }, big?.value ?? '—'),
    )
  }
  const { host, surface } = await mount(t, createElement(Owner))
  const big = host.querySelector('.big')!
  assert.equal(told, 1, 'told once as it is drawn')
  surface.focus()
  key(surface, 'ArrowRight')
  await settle(60)
  assert.equal(big.textContent, '3 €')
  assert.equal(told, 2, 'one change, told once, and the owner drawing again with a new `read` is not news')
  const before = renders
  key(surface, 'ArrowRight')
  await settle(60)
  assert.equal(big.textContent, '5 €')
  assert.equal(told, 3)
  assert.ok(renders - before <= 2, `the owner drew ${renders - before} times for one step`)
  // New data under the same light: that is news, once. (Drawn now too, not when the scheduler gets to it.)
  flushSync(() => setValues([3, 50, 2, 6, 4, 1]))
  await settle(60)
  assert.equal(big.textContent, '50 €')
  assert.equal(told, 4)
})

test('a drawn control used from the keys gives the focus back to the chart when it goes; a click from elsewhere leaves it where it was', async (t) => {
  dom.document.byKeys = true
  // Two years of months: room to zoom in (never closer than six).
  const { host, surface } = await mount(t, explore({ zoom: true, hits: bands(24), read: months(Array.from({ length: 24 }, (_, i) => i)) }))
  const stretch = async () => {
    surface.focus()
    key(surface, 'ArrowRight')
    key(surface, 'ArrowRight', true)
    key(surface, 'ArrowRight', true)
    await settle()
    return host.querySelectorAll('.ex-tools button')
  }
  // «Stop looking at …»: Tab to it, Enter (a click with no pointer has detail 0). The stretch goes, and the drawing.
  let tools = await stretch()
  assert.equal(tools.length, 2, 'closer and stop looking')
  tools[1]!.focus()
  fire(tools[1]!, 'click', { detail: 0 })
  await settle()
  assert.equal(host.querySelectorAll('.ex-tools').length, 0)
  assert.equal(focused(), 'div.ex-surface', 'stop looking: back on the chart')
  assert.equal(surface.getAttribute('data-ring'), null, 'nothing lit by the keys now, so no ring')
  key(surface, 'ArrowRight')
  await settle()
  assert.equal(surface.getAttribute('data-ring'), '', 'the keys carry on from the chart, with the ring')
  // «Closer»: the stretch becomes the window; then «all» puts the whole back.
  tools = await stretch()
  tools[0]!.focus()
  fire(tools[0]!, 'click', { detail: 0 })
  await settle()
  const all = host.querySelector('.ex-tools-end button')
  assert.ok(all, 'zoomed in: «all» is there')
  assert.equal(focused(), 'div.ex-surface', 'closer: back on the chart')
  all.focus()
  fire(all, 'click', { detail: 0 })
  await settle()
  assert.equal(host.querySelector('.ex-tools-end'), null)
  assert.equal(focused(), 'div.ex-surface', 'all: back on the chart')
  // She was typing elsewhere and clicked the cross with a cursor that did not take the focus (Safari): it stays.
  tools = await stretch()
  const field = dom.document.body.appendChild(dom.document.createElement('textarea'))
  field.focus()
  fire(tools[1]!, 'click', { detail: 1 })
  await settle()
  assert.equal(host.querySelectorAll('.ex-tools').length, 0)
  assert.equal(focused(), 'textarea')
  dom.document.body.removeChild(field)
  dom.document.byKeys = false
})

test('only a deck strip holds back a finger\'s scroll, and only while a held finger reads; only a chart that zooms holds the wheel', async (t) => {
  for (const where of ['page', 'chat', 'large']) {
    const { surface } = await mount(t, explore({ where }))
    assert.deepEqual(surface.listening('touchmove'), [], `${where}: the page scrolls without waiting for the chart`)
    assert.deepEqual(surface.listening('wheel'), [], `${where}: nothing to zoom, nothing to wait for`)
  }
  const zooms = await mount(t, explore({ where: 'chat', zoom: true }))
  assert.deepEqual(zooms.surface.listening('wheel'), [{ capture: false, passive: false }])
  assert.deepEqual(zooms.surface.listening('touchmove'), [])
  const { surface } = await mount(t, explore({ where: 'deck' }))
  assert.deepEqual(surface.listening('touchmove'), [{ capture: false, passive: false }])
  const finger = { pointerType: 'touch', pointerId: 7, buttons: 1, clientX: 156, clientY: 100 }
  fire(surface, 'pointerdown', { ...finger, timeStamp: 1000 })
  assert.equal(fire(surface, 'touchmove'), true, 'not armed yet: the strip may move')
  fire(surface, 'pointermove', { ...finger, clientX: 157, timeStamp: 1400 })
  assert.equal(fire(surface, 'touchmove'), false, 'held and reading: the strip stays')
  fire(surface, 'pointerup', { ...finger, buttons: 0, timeStamp: 1500 })
})

test('a finger feels each datum once: arming in a deck strip is a light tap that counts for the datum under it; anywhere else a held finger feels a selection', async (t) => {
  const finger = { pointerType: 'touch', pointerId: 9, buttons: 1, clientY: 100 }
  {
    const { surface } = await mount(t, explore({ where: 'deck' }))
    haptics.length = 0
    fire(surface, 'pointerdown', { ...finger, clientX: 156, timeStamp: 1000 })
    fire(surface, 'pointermove', { ...finger, clientX: 157, timeStamp: 1400 })
    fire(surface, 'pointermove', { ...finger, clientX: 160, timeStamp: 1460 })
    assert.deepEqual(haptics, ['light'], 'armed on the third month: one tap, not a second for the same month')
    // (The taps are at least 40 ms apart, by the clock.)
    await settle(50)
    fire(surface, 'pointermove', { ...finger, clientX: 205, timeStamp: 1520 })
    assert.deepEqual(haptics, ['light', 'selection'], 'the next month is felt')
    fire(surface, 'pointerup', { ...finger, buttons: 0, clientX: 205, timeStamp: 1600 })
  }
  {
    const { surface } = await mount(t, explore({ where: 'chat' }))
    haptics.length = 0
    fire(surface, 'pointerdown', { ...finger, clientX: 156, timeStamp: performance.now() })
    // Held still: the light comes on under the finger after 320 ms, by itself.
    await settle(400)
    await until(() => surface.querySelector('.ex-light')?.getAttribute('data-on') === '')
    assert.equal(surface.querySelector('.ex-light')?.getAttribute('data-on'), '', 'the light is on')
    assert.deepEqual(haptics, ['selection'], 'outside a strip nothing arms: the datum is felt as any other')
    fire(surface, 'pointermove', { ...finger, clientX: 158, timeStamp: performance.now() })
    assert.deepEqual(haptics, ['selection'])
    fire(surface, 'pointerup', { ...finger, buttons: 0, clientX: 158, timeStamp: performance.now() })
  }
})

test('Esc is the chart\'s while it holds something: a host listening in the bubble phase that leaves a prevented Esc alone closes only when the chart has let go of everything', async (t) => {
  let closed = 0
  const large = (e: FakeEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented) closed++
  }
  dom.window.addEventListener('keydown', large as never)
  const { host, surface } = await mount(t, explore({ where: 'large' }))
  surface.focus()
  key(surface, 'ArrowRight')
  key(surface, 'ArrowRight', true)
  key(surface, 'Enter')
  await settle()
  assert.ok(host.querySelector('.ex-tools'), 'a stretch')
  assert.equal(key(surface, 'Escape'), false, 'the stretch goes')
  await settle()
  assert.equal(host.querySelector('.ex-tools'), null)
  assert.equal(closed, 0)
  key(surface, 'Escape')
  key(surface, 'Escape')
  await settle()
  assert.equal(closed, 0, 'then what is picked, then the light')
  assert.equal(key(surface, 'Escape'), true, 'nothing held: Esc is the host\'s')
  assert.equal(closed, 1)
  dom.window.removeEventListener('keydown', large as never)
})
