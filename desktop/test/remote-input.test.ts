import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Bucket, clampViewport, focusProbe, keyEvents, LOOSE_TEXT_MAX, looseKeys, pointerEvents, sanitizeInput, TAKES_TEXT, takesText, toPoint } from '../src/remote-input.ts'

/*
 * Her taps and keys from a live view (src/remote-input.ts): only known shapes pass, coordinates (fractions of the
 * page) land inside the window at its current size, a long press is the page's context menu, a press-and-drag keeps
 * its button down, and a pan scrolls the page with the finger.
 */

const phone = { width: 390, height: 780 }

test('only known shapes pass, clamped', () => {
  assert.deepEqual(
    sanitizeInput([
      { t: 'tap', x: 0.5, y: 1.7, n: 2 },
      { t: 'tap', x: 'a', y: 0.1 },
      { t: 'text', text: 'hola\u0000' },
      { t: 'text', text: 'x'.repeat(5000) },
      { t: 'key', key: 'Enter', shift: true },
      { t: 'key', key: 'F5' },
      { t: 'nav', action: 'reload' },
      { t: 'nav', action: 'javascript:alert(1)' },
      { t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 1e9 },
      { t: 'exec', code: '1' },
    ]),
    [
      { t: 'tap', x: 0.5, y: 1, n: 2 },
      { t: 'text', text: 'hola' },
      { t: 'key', key: 'Enter', shift: true },
      { t: 'nav', action: 'reload' },
      { t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 4000 },
    ],
  )
  assert.deepEqual(sanitizeInput('nope'), [])
  assert.equal(sanitizeInput(Array.from({ length: 100 }, () => ({ t: 'tap', x: 0, y: 0 }))).length, 32)
})

test('a tap lands where she tapped, at the window size of now', () => {
  assert.deepEqual(toPoint(0.5, 0.25, phone), { x: 195, y: 195 })
  assert.deepEqual(toPoint(1, 1, phone), { x: 389, y: 779 }, 'inside the window, never on its edge')
  const desk = pointerEvents({ t: 'tap', x: 0.5, y: 0.5 }, { width: 1280, height: 900 }, { on: false })!
  assert.deepEqual(desk, [
    { type: 'mouseMove', x: 640, y: 450 },
    { type: 'mouseDown', x: 640, y: 450, button: 'left', clickCount: 1 },
    { type: 'mouseUp', x: 640, y: 450, button: 'left', clickCount: 1 },
  ])
  const double = pointerEvents({ t: 'tap', x: 0.1, y: 0.1, n: 2 }, phone, { on: false })!
  assert.deepEqual(
    double.filter((e) => e.type === 'mouseDown').map((e: any) => e.clickCount),
    [1, 2],
  )
})

test('a long press opens the page context menu; a press-and-drag keeps the button down', () => {
  const ctx = pointerEvents({ t: 'context', x: 0.5, y: 0.5 }, phone, { on: false })!
  assert.ok(ctx.some((e: any) => e.type === 'mouseDown' && e.button === 'right'))
  const drag = { on: false }
  pointerEvents({ t: 'down', x: 0.1, y: 0.5 }, phone, drag)
  assert.equal(drag.on, true)
  const move = pointerEvents({ t: 'move', x: 0.6, y: 0.5 }, phone, drag)!
  assert.deepEqual(move, [{ type: 'mouseMove', x: 234, y: 390, button: 'left', modifiers: ['leftButtonDown'] }])
  assert.deepEqual(pointerEvents({ t: 'up', x: 0.6, y: 0.5 }, phone, drag), [{ type: 'mouseUp', x: 234, y: 390, button: 'left', clickCount: 1 }])
  assert.equal(drag.on, false)
  assert.deepEqual(pointerEvents({ t: 'up', x: 0.6, y: 0.5 }, phone, drag), [], 'an up with no down does nothing')
})

test('a pan scrolls with the finger; text and keys are not pointer input', () => {
  assert.deepEqual(pointerEvents({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: -120 }, phone, { on: false }), [{ type: 'mouseWheel', x: 195, y: 390, deltaX: 0, deltaY: -120, canScroll: true, hasPreciseScrollingDeltas: true }])
  assert.deepEqual(pointerEvents({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 0 }, phone, { on: false }), [])
  assert.equal(pointerEvents({ t: 'text', text: 'a' }, phone, { on: false }), null)
})

test('keys: Enter types its character (a form submits); arrows use Electron names; Tab with Shift goes back', () => {
  assert.deepEqual(keyEvents('Enter'), [{ type: 'keyDown', keyCode: 'Enter' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Enter' }])
  assert.deepEqual(keyEvents('Backspace'), [{ type: 'keyDown', keyCode: 'Backspace' }, { type: 'keyUp', keyCode: 'Backspace' }])
  const up = keyEvents('ArrowUp')[0]!
  assert.ok('keyCode' in up)
  assert.equal(up.keyCode, 'Up')
  assert.deepEqual(keyEvents('Tab', true)[0], { type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] })
})

test('the phone viewport stays within sane bounds; a flood is cut', () => {
  assert.deepEqual(clampViewport(390, 700), { width: 390, height: 700 })
  // The room a phone really has while its keyboard is down: kept as it is, not raised to a taller page.
  assert.deepEqual(clampViewport(362, 370), { width: 362, height: 370 })
  assert.deepEqual(clampViewport(10, 100_000), { width: 320, height: 1600 })
  assert.equal(clampViewport(0, 0), null)
  const b = new Bucket(10, 20)
  let ok = 0
  for (let i = 0; i < 100; i++) if (b.take()) ok++
  assert.equal(ok, 20)
})

test('cancellation retains no coordinates or payload and never maps to a native up', () => {
 assert.deepEqual(sanitizeInput([{t:'cancel',x:0.5,y:0.5,text:'discard'}]),[{t:'cancel'}]);
 const drag={on:true};assert.equal(pointerEvents({t:'cancel'},phone,drag),null);assert.equal(drag.on,true);
});

test('what she types with no field in focus goes as keys, one at a time: never as inserted text', () => {
  assert.deepEqual(looseKeys(' a'), [
    { type: 'keyDown', keyCode: ' ' }, { type: 'char', keyCode: ' ' }, { type: 'keyUp', keyCode: ' ' },
    { type: 'keyDown', keyCode: 'a' }, { type: 'char', keyCode: 'a' }, { type: 'keyUp', keyCode: 'a' },
  ])
  // A paste with nowhere to go is not typed out key by key for ever, and a line break is not a key here.
  assert.equal(looseKeys('x'.repeat(500)).length, LOOSE_TEXT_MAX * 3)
  assert.deepEqual(looseKeys('\n'), [])
  // The page is asked whether its focus takes text (through shadow roots; not a checkbox, not a read-only field).
  assert.match(TAKES_TEXT, /shadowRoot\.activeElement/)
  assert.match(TAKES_TEXT, /isContentEditable/)
  assert.match(TAKES_TEXT, /readOnly/)
  // Her text is inserted only after that answer: inserting with nothing to write into crashed the page's renderer.
  const src = readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /void wc\.insertText\(/)
  assert.match(src, /if \(takes\) \{\s*await wc\.insertText\(ev\.text\)\.catch\(\(\) => undefined\)/)
  // A page whose renderer died comes back by itself, once.
  assert.match(src, /wc\.on\('render-process-gone'/)
})

test('her text marks the field it reaches as hers, not the one the focus is on a moment later', () => {
  const field = (extra: object = {}) => {
    const marks: Record<string, string> = {}
    return { tagName: 'INPUT', disabled: false, readOnly: false, isContentEditable: false, getAttribute: () => 'text', setAttribute: (k: string, v: string) => { marks[k] = v }, removeAttribute: (k: string) => { delete marks[k] }, marks, ...extra }
  }
  const run = (script: string, doc: object) => runInNewContext(script, { document: doc })
  const dni = field()
  const letter = field()
  const doc: any = { activeElement: dni }
  assert.equal(run(takesText(true), doc), true)
  assert.deepEqual(dni.marks, { 'data-faro-person': '1' })
  // The focus moves on by itself once the box is full: the next field is not marked for what went into this one.
  doc.activeElement = letter
  assert.deepEqual(letter.marks, {})
  // Asking only whether it takes text marks nothing; a read-only field takes none and is not marked.
  assert.equal(run(TAKES_TEXT, { activeElement: letter }), true)
  assert.deepEqual(letter.marks, {})
  const locked = field({ readOnly: true })
  assert.equal(run(takesText(true), { activeElement: locked }), false)
  assert.deepEqual(locked.marks, {})
  assert.equal(run(takesText(true), { activeElement: field({ tagName: 'DIV' }) }), false)
  // A field whose words she gave with «Listo, sigue» is hers again once she types in it in a later hold.
  const given = field()
  given.marks['data-faro-person'] = '1'
  given.marks['data-faro-given'] = '1'
  assert.equal(run(takesText(true), { activeElement: given }), true)
  assert.deepEqual(given.marks, { 'data-faro-person': '1' })
  const focused = field()
  focused.marks['data-faro-given'] = '1'
  assert.equal(run(focusProbe(true), { activeElement: focused, body: {}, documentElement: {} }).editable, true)
  assert.deepEqual(focused.marks, { 'data-faro-person': '1' })
  // The live view asks with the mark when her text goes in.
  assert.match(readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8'), /executeJavaScript\(takesText\(true\)\)/)
})
