import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { html, load } from './support/render.ts'

/*
 * The pieces a slide carries, as the board draws them (chat/Slides.tsx hands them to chat/Visual.tsx). On a phone,
 * nothing she reads on a slide is smaller than 13 px: a chart there, whose smallest letter is 11 px in the
 * conversation, is laid out narrower and drawn 13/11 larger, as a chart seen large is. Invented figures only.
 */

type Comp = (p: Record<string, unknown>) => unknown
const { Plot, PlotContext, IN_CHAT, IN_DECK } = await load<{ Plot: Comp; PlotContext: Comp; IN_CHAT: object; IN_DECK: object }>('test/support/chat-plot.ts')

const week = { type: 'line', title: 'El tiempo que hará', labels: ['Mar', 'Mié', 'Jue', 'Vie', 'Sáb'], series: [{ name: 'Máxima', values: [23, 24, 22, 21, 24] }] }

/** The chart drawn in a place, in a phone's window (narrow, and touched with a finger) or not (`matchMedia`). */
function drawn(place: object, phone: boolean, finger = phone): string {
  const g = globalThis as Record<string, unknown>
  const before = g.window
  const matches = (q: string) => q.split(' and ').every((part) => (part === '(max-width: 720px)' ? phone : part === '(pointer: coarse)' ? finger : false))
  g.window = { matchMedia: (q: string) => ({ matches: matches(q), addEventListener() {}, removeEventListener() {} }) }
  try {
    return html(createElement(PlotContext as never, { value: place }, createElement(Plot as never, { chart: week, locale: 'es', width: 312 })))
  } finally {
    g.window = before
  }
}

test('on a phone a chart is drawn 13/11 larger, on a slide and in the conversation alike, laid out in the width that leaves it; on the Mac as it is', () => {
  for (const place of [IN_DECK, IN_CHAT]) {
    const here = drawn(place, true)
    assert.match(here, /class="plot-box" data-scale=""/)
    const k = Number(here.match(/transform:scale\(([\d.]+)\)/)?.[1])
    assert.ok(Math.abs(k - 13 / 11) < 1e-6, `drawn ${k} times larger`)
    assert.match(here, new RegExp(`class="pp-scaled-in" style="width:${Math.floor(312 / (13 / 11))}px`), 'laid out in the width it has, less what it grows')
  }
  // A piece is one size wherever it sits: the same chart in the conversation and on a slide of a phone.
  assert.equal(drawn(IN_CHAT, true).match(/transform:scale\([\d.]+\)/)?.[0], drawn(IN_DECK, true).match(/transform:scale\([\d.]+\)/)?.[0])
  // On the Mac (wide, or narrow with a pointer) it is drawn at the art's own size.
  for (const [place, phone, finger] of [[IN_DECK, false, false], [IN_CHAT, false, false], [IN_CHAT, true, false], [IN_DECK, true, false]] as const) assert.doesNotMatch(drawn(place, phone, finger), /data-scale|pp-scaled/)
})
