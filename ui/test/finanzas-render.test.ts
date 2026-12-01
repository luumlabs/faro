import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { addDays } from '../../shared/finance-sums.ts'
import { pulseModel, tideModel } from '../src/finanzas/charts-time.ts'
import { factsFor } from '../src/finanzas/facts.ts'
import { inventedBank } from './support/finanzas-datos.ts'
import { html, load } from './support/render.ts'

/*
 * The tide and the pulse, rendered for real (diseno-finanzas.md §6, §9, §10.1; critica.md §11.3 F2a): each is a
 * figure; the tide carries its summary for a screen reader, and both are one slider (VoiceOver moves it with a swipe)
 * whose value is the same sentence the page shows. Exact ink over a painted wash, with no SVG filter, no image, no
 * foreign object and no url( that is not one of its own gradients. What the lens holds and the light does not is
 * drawn with its own mark. In English, not a Spanish word. Invented data only.
 */

type Comp = (p: Record<string, unknown>) => ReactNode
const TODAY = '2026-11-16'
const { accounts, rows } = inventedBank(11, TODAY, 90, 4)
const history = Array.from({ length: 120 }, (_, i) => ({ date: addDays(TODAY, i - 119), totals: { EUR: Math.round((9000 + Math.sin(i / 6) * 900 + i * 12) * 100) / 100 } })).filter((_, i) => i < 60 || i > 66)
const tide = tideModel(history, 'EUR')!
const pulse = pulseModel(factsFor(rows, accounts, 'EUR', TODAY), TODAY)!
const SAFE = /<foreignObject|<image\b|dangerouslySetInnerHTML|<script|url\((?!#)|\bhref=/
const base = { currency: 'EUR', width: 640, wide: true, lensSpan: null, dispatch: () => {}, today: TODAY, onRead: () => {} }

const es = {
  Tide: (await load<{ Tide: Comp }>('src/finanzas/Tide.tsx')).Tide,
  Pulse: (await load<{ Pulse: Comp }>('src/finanzas/Pulse.tsx')).Pulse,
}
// The same components bundled again with the interface in English (the language is read when the bundle starts).
process.env.FARO_LANG = 'en'
const en = {
  Tide: (await load<{ Tide: Comp }>('src/finanzas/Tide.tsx')).Tide,
  Pulse: (await load<{ Pulse: Comp }>('src/finanzas/Pulse.tsx')).Pulse,
}
delete process.env.FARO_LANG
const draw = (c: Comp, p: Record<string, unknown>) => html(createElement(c as never, p))

test('the tide: a figure with its summary, one slider that says the day it stands on, ink over a painted sea, nothing unsafe', () => {
  const out = draw(es.Tide, { ...base, model: tide })
  assert.match(out, /^<figure class="fz-tide" style="height:116px">/)
  assert.match(out, /<figcaption class="sr">Neto en EUR desde el \d+ de \w+: empezó en [^<]+; hoy, [^<]+\. Lo más alto, [^<]+ el \d+ de \w+; lo más bajo, [^<]+ el \d+ de \w+\.<\/figcaption>/)
  assert.match(out, /role="slider"/)
  assert.match(out, /aria-label="Tu neto, día a día"/)
  const last = tide.points.length - 1
  assert.match(out, new RegExp(`aria-valuemin="0" aria-valuemax="${last}" aria-valuenow="${last}" aria-valuetext="Neto · \\d+ \\w+, [^"]+\\s€"`), 'it stands on the last day read')
  assert.match(out, /touch-action:pan-y/, 'the page still scrolls under a finger')
  // A line for each run (the hole of seven days cuts it), a painted sea under each, and the word «neto» at its end.
  assert.equal(out.match(/class="fz-tide-line"/g)?.length, tide.runs.length)
  assert.equal(out.match(/class="fz-sea-body"/g)?.length, tide.runs.length)
  assert.equal(out.match(/class="fz-sea-pool"/g)?.length, tide.runs.length)
  assert.match(out, />neto<\/text>/)
  assert.match(out, />desde el \d+ \w+<\/text>/, 'the axis says where it starts')
  assert.doesNotMatch(out, /\bfilter=|<filter/, 'no SVG filter in a chart of Finanzas')
  assert.doesNotMatch(out, SAFE)
  assert.ok((out.match(/<svg[^>]*>/g) ?? []).every((s) => s.includes('aria-hidden="true"')), 'the drawing is silent: the summary and the slider speak')
  assert.equal(out.match(/<svg/g)?.length, 4, 'the sea and the ink; over them, the light and its ink (no veil: in a line along time nothing steps back)')
  // Not measured yet: only its place, so nothing jumps when it is.
  assert.equal(draw(es.Tide, { ...base, model: tide, width: 0 }).includes('ex-surface'), false)
  // On the phone, 72 high.
  assert.match(draw(es.Tide, { ...base, model: tide, width: 343, wide: false }), /style="height:92px"/)
})

test('what the lens holds and the light does not: a day with its mark, a stretch with its band of light', () => {
  const day = tide.points[tide.points.length - 10]!.day
  const one = draw(es.Tide, { ...base, model: tide, lensSpan: { kind: 'days', from: day, to: day } })
  assert.match(one, /class="fz-held"/)
  assert.match(one, /class="fz-held-beam"/)
  const stretch = draw(es.Tide, { ...base, model: tide, lensSpan: { kind: 'days', from: addDays(TODAY, -30), to: addDays(TODAY, -10) } })
  assert.match(stretch, /class="fz-held-band"/)
  assert.doesNotMatch(stretch, /class="fz-held"/)
  // A month («El anterior») is a band too; nothing chosen, nothing drawn.
  assert.match(draw(es.Tide, { ...base, model: tide, lensSpan: { kind: 'month', from: '2026-10', to: '2026-10' } }), /class="fz-held-band"/)
  assert.doesNotMatch(draw(es.Tide, { ...base, model: tide }), /fz-held/)
})

test('the pulse: one slider over the month, the two lines with their names at the end, the rose gap only where this month goes above', () => {
  const out = draw(es.Pulse, { ...base, model: pulse })
  assert.match(out, /^<figure class="fz-pulse" style="height:106px">/)
  assert.match(out, /role="slider"/)
  assert.match(out, /aria-label="Lo gastado este mes, día a día, frente al anterior"/)
  assert.match(out, /aria-valuetext="El día \d+ (llevabas|del mes pasado llevabas) [^"]+\."/)
  assert.match(out, /class="fz-pulse-now"/)
  assert.match(out, /class="fz-pulse-before"/)
  assert.equal(out.match(/class="fz-rose-body"/g)?.length ?? 0, pulse.above.length)
  assert.match(out, />oct · [^<]+\s€<\/text>/, 'last month says its name at the end of its line')
  for (const n of [1, 8, 15, 22, 29]) assert.match(out, new RegExp(`>${n}</text>`))
  assert.doesNotMatch(out, /\bfilter=|<filter/)
  assert.doesNotMatch(out, SAFE)
})

test('in English, not a word of Spanish: the summary, the names, the axis and what the sliders say', () => {
  const tideEn = draw(en.Tide, { ...base, model: tide })
  const pulseEn = draw(en.Pulse, { ...base, model: pulse })
  assert.match(tideEn, /aria-label="Your net balance, day by day"/)
  assert.match(tideEn, /<figcaption class="sr">Net in EUR since /)
  assert.match(tideEn, />net<\/text>/)
  assert.match(tideEn, />since \w+ \d+<\/text>/)
  assert.match(tideEn, /aria-valuetext="Net · \w+ \d+, /)
  assert.match(pulseEn, /aria-label="This month’s spending, day by day, against last month"/)
  assert.match(pulseEn, /aria-valuetext="By day \d+ /)
  const words = (s: string) => [...s.matchAll(/>([^<>]+)</g), ...s.matchAll(/aria-(?:label|valuetext)="([^"]+)"/g)].map((m) => m[1]!).join(' ')
  for (const spanish of [/\bneto\b/i, /\bdesde\b/, /\bllevabas\b/, /\bgastado\b/, /\bmes\b/, /\bdía\b/, /\bmás\b/, /\bmil\b/]) {
    assert.doesNotMatch(words(tideEn), spanish)
    assert.doesNotMatch(words(pulseEn), spanish)
  }
})
