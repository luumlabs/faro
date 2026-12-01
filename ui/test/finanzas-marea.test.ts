import { test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createElement, useReducer, type ReactNode } from 'react'
import { addDays } from '../../shared/finance-sums.ts'
import { pulseModel, tideModel } from '../src/finanzas/charts-time.ts'
import { factsFor } from '../src/finanzas/facts.ts'
import { lensReducer, plainLens, type Lens, type Span } from '../src/finanzas/lens.ts'
import { FakeElement, FakeEvent, installDom, settle, type EventInit } from './support/dom.ts'
import { inventedBank } from './support/finanzas-datos.ts'
import { load } from './support/render.ts'

/*
 * The tide and the pulse in a page, with the lens of Finanzas (react-dom's client over the test document;
 * diseno-finanzas.md §2.2, §2.3, §2.9; critica.md §11.3 F2a): reading follows the pointer and the big figure says the
 * day; a click chooses that day for the whole page and a second click lets it go; a stretch dragged with the button
 * down is the lens's time and the sentence says what the net did; zooming to it keeps it chosen; the keys walk the
 * days; touching something else of the page keeps the lens and the chart marks it by itself; and Esc lets it go. The
 * finger feels each day once. Invented data only.
 */

type Comp = (p: Record<string, unknown>) => ReactNode
const haptics: string[] = []
;(globalThis as { __haptics?: string[] }).__haptics = haptics
const platform = {
  'api/platform.ts': `
    export const platform = 'ios'
    export const haptic = async (kind) => { globalThis.__haptics.push(kind) }
    export const openExternal = async () => {}
    export const copyText = async () => true
  `,
}
const { Tide } = await load<{ Tide: Comp }>('src/finanzas/Tide.tsx', platform)
const { Pulse } = await load<{ Pulse: Comp }>('src/finanzas/Pulse.tsx', platform)
const dom = installDom()
// Still: what JavaScript moves (the zoom) jumps to its end, as with «reduce motion».
dom.document.documentElement.setAttribute('data-still', '')
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

const TODAY = '2026-11-16'
const history = Array.from({ length: 150 }, (_, i) => ({ date: addDays(TODAY, i - 149), totals: { EUR: Math.round((9000 + Math.sin(i / 6) * 900 + i * 12) * 100) / 100 } }))
const tide = tideModel(history, 'EUR')!
const { accounts, rows } = inventedBank(4, TODAY, 80, 4)
const pulse = pulseModel(factsFor(rows, accounts, 'EUR', TODAY), TODAY)!
const W = 600
const H = 116

interface Seen {
  lens: Lens
  looks: ({ kicker: string; value: string; sentence?: string } | undefined)[]
}
/** The charts with the lens of a page, and what they told the head (the big figure, the sentence). */
function Host({ seen, chart }: { seen: Seen; chart: 'tide' | 'pulse' }) {
  const [lens, dispatch] = useReducer(lensReducer, plainLens('EUR'))
  seen.lens = lens
  const common = { currency: 'EUR', width: W, wide: true, lensSpan: lens.span, dispatch, today: TODAY, onRead: (l: Seen['looks'][number]) => seen.looks.push(l) }
  return chart === 'tide' ? createElement(Tide as never, { ...common, model: tide }) : createElement(Pulse as never, { ...common, model: pulse })
}

async function mount(t: TestContext, chart: 'tide' | 'pulse') {
  const seen: Seen = { lens: plainLens('EUR'), looks: [] }
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Host, { seen, chart })))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  const surface = () => {
    const s = host.querySelector('.ex-surface')!
    s.box = { left: 0, top: 0, width: W, height: chart === 'tide' ? H : 106 }
    return s
  }
  return { host, seen, surface }
}
const fire = async (el: FakeElement, type: string, init: EventInit = {}) => {
  el.dispatchEvent(new FakeEvent(type, { bubbles: true, cancelable: true, ...init }))
  await settle()
}
/** The lens's time now (read through a function: an assertion before it does not narrow it). */
const spanOf = (seen: Seen): Span | null => seen.lens.span
const mouse = (x: number, y = 60, buttons = 0) => ({ pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, buttons, button: 0 })
const click = async (el: FakeElement, x: number) => {
  await fire(el, 'pointerdown', mouse(x, 60, 1))
  await fire(el, 'pointerup', mouse(x, 60, 0))
}
/** The tide's day under a pixel (its x is from 2 to 592 over the days read). */
const dayAt = (x: number) => {
  const t = ((x - 2) / (W - 10)) * tide.points.at(-1)!.t
  return tide.points.reduce((a, p) => (Math.abs(p.t - t) < Math.abs(a.t - t) ? p : a)).day
}

/**
 * The marks of what the light holds chosen that a stylesheet leaves drawn: a mark under a chart that says the light
 * holds something the lens no longer has (`data-replaced`) is hidden by finanzas-tiempo.css.
 */
const TIEMPO = readFileSync(new URL('../src/styles/finanzas-tiempo.css', import.meta.url), 'utf8')
function drawnPicks(host: FakeElement): number {
  return host.querySelectorAll('figure').reduce((n, f) => {
    const kind = /\bfz-(tide|pulse)\b/.exec(f.className)?.[1]
    const hidden = !!kind && f.hasAttribute('data-replaced') && new RegExp(`\\.fz-${kind}\\[data-replaced\\][^{}]*\\.ex-picked[^{}]*\\{[^}]*display:\\s*none`).test(TIEMPO)
    return n + (hidden ? 0 : f.querySelectorAll('.ex-picked').length)
  }, 0)
}

test('the tide: reading says the day in the big figure; a click chooses it for the page, a second click lets it go', async (t) => {
  const { seen, surface } = await mount(t, 'tide')
  await fire(surface(), 'pointermove', mouse(300))
  const look = seen.looks.at(-1)!
  assert.match(look.kicker, /^Neto · \d+ \w+$/)
  assert.match(look.value, /€$/)
  assert.equal(seen.lens.span, null, 'reading chooses nothing')
  await click(surface(), 450)
  const day = dayAt(450)
  assert.deepEqual(seen.lens.span, { kind: 'days', from: day, to: day })
  // Later than a double click (which on a day is the zoom's, not a second pick).
  await settle(360)
  await click(surface(), 450)
  assert.equal(seen.lens.span, null, 'the same day again lets it go')
})

test('a stretch dragged with the button down is the lens\'s time (over a day chosen before), the sentence says what the net did, and zooming to it keeps it', async (t) => {
  const { host, seen, surface } = await mount(t, 'tide')
  // A day chosen first: the stretch replaces it as the lens's time (the lens has one time), and zooming does not bring it back.
  await click(surface(), 450)
  await settle(360)
  await fire(surface(), 'pointerdown', mouse(100, 60, 1))
  for (let x = 110; x <= 260; x += 25) await fire(surface(), 'pointermove', mouse(x, 60, 1))
  assert.deepEqual(seen.lens.span, { kind: 'days', from: dayAt(450), to: dayAt(450) }, 'nothing reaches the lens while she drags')
  await fire(surface(), 'pointerup', mouse(260, 60, 0))
  assert.equal(spanOf(seen)?.kind, 'days')
  assert.ok(spanOf(seen)!.from < spanOf(seen)!.to)
  const said = seen.looks.at(-1)!
  assert.match(said.kicker, /^Del \d+ \w+ al \d+ \w+ · neto$/)
  assert.match(said.value, /^[+−]?[\d.,]+\s€$/)
  assert.match(said.sentence!, /^(Subió|Bajó) [\d.]+\s€ en \d+ días\.$|^Quedó igual\.$/)
  // The day chosen before is not drawn beside the stretch: the chart shows the one time the lens has.
  assert.equal(drawnPicks(host), 0, 'no mark of the day chosen before')
  const span = seen.lens.span
  // The drawn «zoom in» over the stretch: the axis turns to days, «see all» appears, and the stretch stays chosen.
  const closer = host.querySelectorAll('.ex-tools button').find((b) => b.getAttribute('aria-label') === 'Acercar este tramo')!
  assert.ok(closer)
  await fire(closer, 'click', { detail: 1 })
  assert.ok(host.querySelector('.ex-tools-end button'), '«Ver todo» is there')
  assert.deepEqual(seen.lens.span, span, 'still chosen')
  assert.ok(host.querySelector('.fz-held-band'), 'and the chart marks it itself')
  assert.equal(drawnPicks(host), 0, 'and only it')
  await fire(host.querySelector('.ex-tools-end button')!, 'click', { detail: 1 })
  assert.equal(host.querySelector('.ex-tools-end'), null)
  assert.equal(drawnPicks(host), 0, 'seen whole again, the day chosen before is still not drawn')
})

test('in the pulse too, a stretch marked over a day chosen before leaves no mark of that day', async (t) => {
  const { host, seen, surface } = await mount(t, 'pulse')
  await click(surface(), 120)
  await settle(360)
  assert.equal(spanOf(seen)?.from, spanOf(seen)?.to)
  assert.equal(drawnPicks(host), 1, 'the day chosen, marked')
  await fire(surface(), 'pointerdown', mouse(200, 60, 1))
  for (let x = 210; x <= 330; x += 20) await fire(surface(), 'pointermove', mouse(x, 60, 1))
  await fire(surface(), 'pointerup', mouse(330, 60, 0))
  assert.ok(spanOf(seen)!.from < spanOf(seen)!.to, 'the stretch is the lens\'s time')
  assert.equal(drawnPicks(host), 0)
})

test('the keys walk the days; touching something else keeps the lens and the chart marks it; Esc lets it go', async (t) => {
  const { host, seen, surface } = await mount(t, 'tide')
  const s = surface()
  s.focus()
  const before = s.getAttribute('aria-valuetext')
  await fire(s, 'keydown', { key: 'ArrowLeft' })
  await fire(s, 'keydown', { key: 'ArrowLeft' })
  const walked = s.getAttribute('aria-valuetext')
  assert.notEqual(walked, before)
  assert.equal(s.getAttribute('aria-valuenow'), String(tide.points.length - 3))
  await fire(s, 'keydown', { key: 'Enter' })
  const day = tide.points[tide.points.length - 3]!.day
  assert.deepEqual(seen.lens.span, { kind: 'days', from: day, to: day }, 'Enter chooses the day under the keys')
  // A tap somewhere else of the page: the light lets go, the lens does not, and the chart draws it by itself.
  await fire(dom.document.body, 'pointerdown', mouse(10, 600, 1))
  await fire(dom.document.body, 'pointerup', mouse(10, 600, 0))
  assert.deepEqual(seen.lens.span, { kind: 'days', from: day, to: day })
  assert.ok(host.querySelector('.fz-held'), 'the chart marks the day the lens holds')
  surface().focus()
  await fire(surface(), 'keydown', { key: 'Escape' })
  assert.equal(seen.lens.span, null, 'Esc on the chart lets it go')
  assert.equal(host.querySelector('.fz-held'), null)
})

test('a finger feels each day once; the pulse rewrites the sentence and chooses only days that have come', async (t) => {
  const { seen, surface } = await mount(t, 'pulse')
  haptics.length = 0
  const finger = (x: number, buttons = 1) => ({ pointerType: 'touch', pointerId: 7, clientX: x, clientY: 50, buttons })
  await fire(surface(), 'pointerdown', finger(40))
  for (let x = 46; x <= 160; x += 6) await fire(surface(), 'pointermove', finger(x))
  const read = seen.looks.at(-1)!
  assert.match(read.sentence!, /^El día \d+ llevabas [\d.]+\s€(; el mes pasado, [\d.]+\s€ a esas alturas)?\.$/)
  const selections = haptics.filter((h) => h === 'selection').length
  assert.ok(selections >= 2 && selections <= 6, `one tap per day passed, not per move (${selections})`)
  await fire(surface(), 'pointerup', finger(160, 0))
  assert.equal(seen.lens.span, null, 'reading with a finger chooses nothing')
  // A day still to come is read (last month's), never chosen.
  await fire(surface(), 'pointermove', mouse(560))
  assert.match(seen.looks.at(-1)!.sentence!, /^El día \d+ del mes pasado llevabas [\d.]+\s€\.$/)
  await click(surface(), 560)
  assert.equal(seen.lens.span, null)
  // A day that has come is.
  await settle(360)
  await click(surface(), 120)
  const chosen = spanOf(seen)
  assert.equal(chosen?.kind, 'days')
  assert.ok(chosen!.from === chosen!.to && chosen!.from <= TODAY && chosen!.from.startsWith('2026-11-'))
})
