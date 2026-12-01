import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BLINK_HOLD_MS, flatBitmap, FrameBook, FrameGate, leavesDocument, LOADING_HOLD_MS, pictureFits, YOUNG_MS } from '../src/live-frame.ts'

/*
 * Which pictures of an agent's window are shown (src/live-frame.ts): a blank one of a page that has not drawn yet
 * never replaces a good one; a page that stays blank is shown as it is. Measured in a hidden window like the
 * agents' (blank frames before and after are in the experiment's report).
 */

const pixels = (...rgb: number[][]) => Uint8Array.from(rgb.flatMap(([r, g, b]) => [b!, g!, r!, 255]))
const white = pixels(...Array.from({ length: 64 }, () => [255, 255, 255]))

test('flat: one colour is flat whatever the colour; any mark on it is a picture', () => {
  assert.equal(flatBitmap(white), true)
  assert.equal(flatBitmap(pixels(...Array.from({ length: 64 }, () => [18, 53, 91]))), true, 'a page that is all one dark colour')
  assert.equal(flatBitmap(pixels([255, 255, 255], [254, 255, 253], [255, 254, 255])), true, 'scaling noise is not a picture')
  assert.equal(flatBitmap(pixels(...Array.from({ length: 63 }, () => [255, 255, 255]), [120, 120, 120])), false, 'a line of text leaves a mark')
  assert.equal(flatBitmap(new Uint8Array(0)), true, 'nothing at all')
})

test('a blank picture of a young or loading page is held back; a picture with something in it always goes', () => {
  const gate = new FrameGate()
  const t0 = 1_000_000
  assert.equal(gate.verdict({ flat: false, loading: true, documentAge: 0, now: t0 }), 'send')
  // The page commits and is white while its script runs: held, however often it is looked at.
  for (let ms = 0; ms < LOADING_HOLD_MS; ms += 400) assert.equal(gate.verdict({ flat: true, loading: ms < 800, documentAge: ms, now: t0 + ms }), 'hold', `${ms} ms`)
  // It draws: shown at once, and the next blank starts counting again.
  assert.equal(gate.verdict({ flat: false, loading: false, documentAge: 3000, now: t0 + 3000 }), 'send')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: 3100, now: t0 + 3100 }), 'hold')
})

test('a page that stays blank really is blank: it is shown, and stays shown', () => {
  const gate = new FrameGate()
  const t0 = 2_000_000
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: 0, now: t0 }), 'hold')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: LOADING_HOLD_MS - 1, now: t0 + LOADING_HOLD_MS - 1 }), 'hold')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: LOADING_HOLD_MS, now: t0 + LOADING_HOLD_MS }), 'send')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: 60_000, now: t0 + 60_000 }), 'send')
  // A page that never stops «loading» is not waited for longer than that either.
  const slow = new FrameGate()
  assert.equal(slow.verdict({ flat: true, loading: true, documentAge: 0, now: t0 }), 'hold')
  assert.equal(slow.verdict({ flat: true, loading: true, documentAge: LOADING_HOLD_MS, now: t0 + LOADING_HOLD_MS }), 'send')
})

test('a settled page that blinks blank while it redraws is held for a moment only', () => {
  const gate = new FrameGate()
  const t0 = 3_000_000
  const old = YOUNG_MS + 10_000
  assert.equal(gate.verdict({ flat: false, loading: false, documentAge: old, now: t0 }), 'send')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: old + 100, now: t0 + 100 }), 'hold')
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: old + 100 + BLINK_HOLD_MS, now: t0 + 100 + BLINK_HOLD_MS }), 'send')
  // A new stream starts with nothing remembered.
  gate.reset()
  assert.equal(gate.verdict({ flat: true, loading: false, documentAge: old, now: t0 + 9000 }), 'hold')
})

test('only a navigation that leaves the document ends the view she is typing on', () => {
  // A frame inside the page (a sign-in widget, an ad, analytics) and the page changing its own address stay.
  assert.equal(leavesDocument({ mainFrame: false, sameDocument: false }), false)
  assert.equal(leavesDocument({ mainFrame: true, sameDocument: true }), false)
  // Another page in the window ends it; so does an event that does not say (counted as leaving).
  assert.equal(leavesDocument({ mainFrame: true, sameDocument: false }), true)
  assert.equal(leavesDocument({}), true)
})

test('a picture goes out as a view\'s only when it has that view\'s shape: one still drawn at the size before does not', () => {
  // The page at the phone's size, at one and at two pixels a point; a pixel of rounding is the same shape.
  for (const [width, height] of [[390, 700], [780, 1400], [781, 1400], [780, 1399], [1170, 2100]]) assert.equal(pictureFits({ width: width!, height: height! }, { w: 390, h: 700 }), true, `${width}×${height}`)
  // The window had the Mac's size a moment ago, and Chromium hands over that frame once more.
  assert.equal(pictureFits({ width: 2560, height: 1744 }, { w: 390, h: 700 }), false)
  assert.equal(pictureFits({ width: 1280, height: 872 }, { w: 390, h: 700 }), false)
  // The phone's keyboard came up and the page lost a strip: the taller picture is not the new page's.
  assert.equal(pictureFits({ width: 780, height: 1400 }, { w: 390, h: 660 }), false)
  assert.equal(pictureFits({ width: 780, height: 1400 }, { w: 390, h: 690 }), false)
  for (const empty of [{ width: 0, height: 0 }, { width: 780, height: 0 }]) assert.equal(pictureFits(empty, { w: 390, h: 700 }), false)
  assert.equal(pictureFits({ width: 780, height: 1400 }, { w: 0, h: 0 }), false)
})

test('her tap names the picture she saw: each has its own name, of its own view, and only the last few are remembered', () => {
  const book = new FrameBook(3)
  const a = book.add({ view: 'v1', n: 4, to: 4 })
  const b = book.add({ view: 'v1', n: 5, to: 7 })
  assert.notEqual(a, b)
  assert.deepEqual(book.get(a, 'v1'), { view: 'v1', n: 4, to: 4 })
  assert.deepEqual(book.get(b, 'v1'), { view: 'v1', n: 5, to: 7 }, 'taken while the page scrolled from 5 to 7')
  // A picture of another view (another document, size or hold) is never this view's, whatever its name.
  assert.equal(book.get(a, 'v2'), undefined)
  assert.equal(book.get(a, undefined), undefined)
  for (const unknown of [undefined, null, 7, 'f0', 'f99', { id: a }]) assert.equal(book.get(unknown, 'v1'), undefined, String(unknown))
  // Older than what is kept: forgotten, and its name is never given to another picture.
  const later = [book.add({ view: 'v1', n: 6, to: 6 }), book.add({ view: 'v1', n: 7, to: 7 })]
  assert.equal(book.get(a, 'v1'), undefined)
  assert.equal(book.get(later[1], 'v1')!.n, 7)
  assert.equal(new Set([a, b, ...later]).size, 4)
})
