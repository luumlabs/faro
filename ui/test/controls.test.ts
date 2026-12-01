import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { CONTROLS, controlStrokes, WRITTEN, type ControlName } from '../src/art/controls.ts'
import { html, load } from './support/render.ts'

/*
 * The drawn controls of the charts, the slides and the articles (docs/visual/critica.md §3.1): one family, drawn by
 * the hand of the small marks and never with a filter, with one «close» and one «see all» for the whole app. Small
 * marks are drawn by hand, never stamps nor loose words (her rule): the word is the button's name.
 */

/** The new controls the three designs ask for, under the critique's one name each (rotate and «ask about this»
 * on a chart wait: §12). */
const ASKED: ControlName[] = [
  // charts and slides
  'numbers', 'large', 'close', 'prev', 'next', 'all', 'notes', 'screen', 'sortUp', 'sortDown', 'closer',
  // the conversation's way down to its end, which floats over pieces and slides (views/Faro.tsx)
  'down',
  // articles
  'ring', 'picked', 'quoteOpen', 'quoteClose', 'ask', 'compare', 'sum', 'size', 'bigger', 'smaller', 'web', 'handle',
]

test('every control the three designs ask for is drawn, and there is one close and one see-all', () => {
  assert.deepEqual(Object.keys(CONTROLS).sort(), [...ASKED].sort())
  // The four «close» of the designs (clear, close, close and the pill's cross) and «whole» = «all» are one each.
  for (const twin of ['clear', 'whole', 'cross', 'x', 'dismiss']) assert.ok(!(twin in CONTROLS), twin)
})

test('each one is ink over a loose wash, through the hand: plain paths, steady, inside its canvas, at the weight of its neighbours', () => {
  for (const name of Object.keys(CONTROLS) as ControlName[]) {
    const strokes = controlStrokes(name)
    assert.ok(strokes.length >= 1 && strokes.length <= 16, `${name}: ${strokes.length} paths`)
    assert.equal(controlStrokes(name), strokes, 'drawn once and kept')
    assert.ok(strokes.some((s) => s.stroke === 'ink' || s.fill === 'ink'), `${name} has ink`)
    for (const s of strokes) {
      assert.match(s.d, /^[MLQZ0-9 .-]+$/, name)
      // Inside the canvas of 24, with room for the tremor and the wash that spills a little.
      for (const v of s.d.match(/-?\d*\.?\d+/g)!.map(Number)) assert.ok(v > -2 && v < 26, `${name}: ${v}`)
      // Ink at the controls' weight: 0.95 of the canvas is about 0.8 px at 20 pt (heavier only where a stroke is
      // a handle or a rule of writing).
      if (s.stroke === 'ink') assert.ok(s.width >= 0.8 && s.width <= 1.7, `${name}: ink ${s.width}`)
    }
  }
  // The same drawing trembles the same way on every device.
  assert.deepEqual(JSON.parse(JSON.stringify(controlStrokes('close'))), JSON.parse(JSON.stringify(controlStrokes('close'))))
  assert.notDeepEqual(controlStrokes('prev')[1]!.d, controlStrokes('next')[1]!.d, 'prev is next seen in a mirror, not the same')
})

test('no filter, no stamp, no word: the controls are paths, and their words are the buttons\' names', () => {
  for (const file of ['../src/art/controls.ts', '../src/art/ControlArt.tsx']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /<filter|feTurbulence|filter=|<text|T\(/, file)
  }
})

test('ControlArt: a silent drawing, 20 pt by default; the tick of a picked card writes itself', async () => {
  const { ControlArt } = await load<{ ControlArt: (p: { name: ControlName; className?: string }) => unknown }>('src/art/ControlArt.tsx')
  const out = html(createElement(ControlArt as never, { name: 'close' }))
  assert.match(out, /^<span class="ex-glyph" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false">/)
  assert.equal(out.match(/<path /g)?.length, controlStrokes('close').length)
  assert.doesNotMatch(out, /filter|<text|pathLength/)
  const big = html(createElement(ControlArt as never, { name: 'next', className: 'ex-24' }))
  assert.match(big, /^<span class="ex-glyph ex-24"/)
  const picked = html(createElement(ControlArt as never, { name: 'picked' }))
  assert.ok(WRITTEN.has('picked'))
  assert.equal(picked.match(/pathLength="100"/g)?.length, 1)
  assert.match(picked, /<path [^>]*pathLength="100" class="ex-write"><\/path><\/svg>/, 'the last stroke, the tick')
})
