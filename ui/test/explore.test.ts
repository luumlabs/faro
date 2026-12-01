import { test } from 'node:test'
import assert from 'node:assert/strict'
import { angleHits, bandHits, cellHits, nearest, pointHits, sameSpot, type Anchor, type Spot } from '../src/components/explore/hits.ts'
import { EMPTY, explore, onGesture, onKey, snapWindow, wheelPan, wheelZoom, zoomBy, type ExploreEvent, type Exploring } from '../src/components/explore/state.ts'
import { between, fitRange, panBy, zoomAround } from '../src/components/explore/window.ts'
import { FRESH_MS, firstTime, fresh, stillNow } from '../src/components/explore/motion.ts'
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The kit «la luz» (docs/visual/critica.md §3.3): what light can fall on in a chart, what she is looking at, how a
 * gesture and a key change it, and the zoom. All pure: what a finger does on the iPhone is what is proved here.
 */

const at = (x: number, y = 0): Anchor => ({ x, y, box: { x0: x - 5, y0: 0, x1: x + 5, y1: 100 } })
const cat = (i: number): Spot => ({ k: 'cat', i })
const run = (events: ExploreEvent[], from: Exploring = EMPTY, maxPicked?: 1 | 2) => events.reduce((s, e) => explore(s, e, { maxPicked }), from)

test('bands: the band under the pointer is lit (never the bar itself), and nothing outside them', () => {
  // Six months from x = 40, 50 px each.
  const hits = bandHits(6, 40, 50, (i) => at(65 + i * 50))
  assert.deepEqual(hits.at(40, 10), cat(0))
  assert.deepEqual(hits.at(89.9, 999), cat(0), 'any height in the column')
  assert.deepEqual(hits.at(90, 10), cat(1), 'a band edge belongs to the next')
  assert.deepEqual(hits.at(339.9, 10), cat(5))
  assert.equal(hits.at(39.9, 10), undefined)
  assert.equal(hits.at(340, 10), undefined)
  assert.equal(hits.anchor(cat(2)).x, 165)
  assert.equal(hits.span!.count, 6)
  assert.equal(hits.span!.index(-50), 0, 'a stretch dragged off the chart stops at its end')
  assert.equal(hits.span!.index(1000), 5)
  assert.deepEqual(hits.span!.edges(2), [140, 190])
  // A lying chart's rows go down, and a stretch means nothing there.
  const rows = bandHits(3, 10, 20, (i) => at(0, 20 + i * 20), { axis: 'y' })
  assert.deepEqual(rows.at(999, 35), cat(1))
  assert.equal(rows.span, undefined)
})

test('walking steps over gaps; from nothing the ends; past an end, nothing', () => {
  const gaps = new Set([1, 2, 5])
  const hits = bandHits(6, 0, 10, (i) => at(i * 10 + 5), { skip: (i) => gaps.has(i) })
  assert.deepEqual(hits.step(undefined, 'next'), cat(0))
  assert.deepEqual(hits.step(undefined, 'prev'), cat(4), 'the last one with data')
  assert.deepEqual(hits.step(cat(0), 'next'), cat(3), 'two gaps stepped over')
  assert.deepEqual(hits.step(cat(3), 'prev'), cat(0))
  assert.equal(hits.step(cat(4), 'next'), undefined)
  assert.deepEqual(hits.step(cat(3), 'last'), cat(4))
  assert.equal(hits.step(cat(3), 'up'), undefined, 'one series: nothing above')
  // A gap can still be lit by the pointer: the ficha says there is no datum.
  assert.deepEqual(hits.at(15, 0), cat(1))
})

test('points: the nearest in x, found by binary search; 600 points in well under a millisecond', () => {
  const xs = [0, 10, 20, 35, 60]
  assert.deepEqual([-5, 4, 6, 27.4, 27.6, 48, 99].map((x) => nearest(xs, x)), [0, 0, 1, 2, 3, 4, 4])
  assert.equal(nearest([], 3), -1)
  const hits = pointHits(xs, (i) => at(xs[i]!))
  assert.deepEqual(hits.at(33, 0), cat(3))
  assert.deepEqual(hits.span!.edges(0), [0, 5])
  assert.deepEqual(hits.span!.edges(3), [27.5, 47.5])
  assert.deepEqual(hits.span!.edges(4), [47.5, 60])
  const many = Array.from({ length: 600 }, (_, i) => i * 2)
  const big = pointHits(many, (i) => at(many[i]!))
  const t0 = cpuNow()
  for (let k = 0; k < 600; k++) big.at(k * 2 + 0.7, 0)
  assert.ok((cpuNow() - t0) / 600 < 0.2, 'each lookup is arithmetic')
})

test('cells: a month of days, with the blank ones and the days to come never lit', () => {
  // A week per row; the first two cells are before the 1st and the last row ends on the 20th (today).
  const skip = (c: number, r: number) => r * 7 + c < 2 || r * 7 + c > 21
  const hits = cellHits(7, 4, { x0: 0, y0: 0, x1: 70, y1: 40 }, skip)
  assert.equal(hits.at(5, 5), undefined, 'a blank before the 1st')
  assert.deepEqual(hits.at(25, 5), { k: 'cell', r: 0, c: 2 })
  assert.equal(hits.at(15, 35), undefined, 'a day still to come')
  assert.deepEqual(hits.at(5, 35), { k: 'cell', r: 3, c: 0 }, 'today')
  assert.deepEqual(hits.anchor({ k: 'cell', r: 1, c: 3 }), { x: 35, y: 15, box: { x0: 30, y0: 10, x1: 40, y1: 20 } })
  assert.deepEqual(hits.step({ k: 'cell', r: 0, c: 6 }, 'next'), { k: 'cell', r: 1, c: 0 }, 'after Sunday, Monday')
  assert.deepEqual(hits.step({ k: 'cell', r: 1, c: 0 }, 'prev'), { k: 'cell', r: 0, c: 6 })
  assert.equal(hits.step({ k: 'cell', r: 1, c: 1 }, 'up'), undefined, 'the week before was blank there')
  assert.deepEqual(hits.step({ k: 'cell', r: 1, c: 4 }, 'up'), { k: 'cell', r: 0, c: 4 })
  assert.equal(hits.step({ k: 'cell', r: 2, c: 3 }, 'down'), undefined, 'nothing has come yet below')
  assert.deepEqual(hits.step({ k: 'cell', r: 0, c: 4 }, 'first'), { k: 'cell', r: 0, c: 2 }, 'Home: the first day of that week')
  assert.deepEqual(hits.step({ k: 'cell', r: 3, c: 0 }, 'last'), { k: 'cell', r: 3, c: 0 }, 'End: the last day there is')
  assert.deepEqual(hits.step(undefined, 'next'), { k: 'cell', r: 0, c: 2 })
  assert.deepEqual(hits.step(undefined, 'prev'), { k: 'cell', r: 3, c: 0 })
})

test('slices: by angle, clockwise from 12, the hole of a ring is not a slice, and the box covers the slice', () => {
  const T = Math.PI * 2
  const parts = [
    { from: 0, to: T * 0.5 },
    { from: T * 0.5, to: T * 0.5 },
    { from: T * 0.5, to: T * 0.75 },
    { from: T * 0.75, to: T },
  ]
  const hits = angleHits(parts, 100, 100, 40, 80)
  assert.deepEqual(hits.at(160, 100), { k: 'part', i: 0 }, 'three o\'clock')
  assert.deepEqual(hits.at(100, 160), { k: 'part', i: 2 }, 'six o\'clock: the empty part is never lit')
  assert.deepEqual(hits.at(40, 99), { k: 'part', i: 3 })
  assert.deepEqual(hits.at(99.9, 30), { k: 'part', i: 3 }, 'just left of 12 wraps round')
  assert.equal(hits.at(100, 100), undefined, 'the middle says the total')
  assert.equal(hits.at(100, 200), undefined, 'far outside')
  const a = hits.anchor({ k: 'part', i: 0 })
  assert.ok(Math.abs(a.x - 160) < 1e-9 && Math.abs(a.y - 100) < 1e-9, 'the middle of the slice, halfway through the ring')
  assert.deepEqual(a.box, { x0: 100, y0: 20, x1: 180, y1: 180 })
  assert.deepEqual(a.arc, { cx: 100, cy: 100, r0: 40, r1: 80, from: 0, to: Math.PI })
  assert.deepEqual(hits.step({ k: 'part', i: 0 }, 'next'), { k: 'part', i: 2 }, 'the empty part is stepped over')
})

test('what she looks at: a tap picks, a second tap lets go, a third pick replaces the oldest; Esc goes back one at a time', () => {
  let s = run([{ t: 'pick', spot: cat(1) }, { t: 'pick', spot: cat(3) }])
  assert.deepEqual(s.picked, [cat(1), cat(3)])
  s = explore(s, { t: 'pick', spot: cat(4) })
  assert.deepEqual(s.picked, [cat(3), cat(4)], 'the oldest went')
  s = explore(s, { t: 'pick', spot: cat(3) })
  assert.deepEqual(s.picked, [cat(4)], 'picking it again lets it go')
  assert.deepEqual(run([{ t: 'pick', spot: cat(1) }, { t: 'pick', spot: cat(2) }], EMPTY, 1).picked, [cat(2)], 'one at most where the caller says so')
  s = run([{ t: 'light', spot: cat(2), by: 'key' }, { t: 'pick', spot: cat(2) }, { t: 'range', from: 5, to: 2, done: true }, { t: 'solo', series: 1 }, { t: 'zoom', window: { from: 0, to: 9 } }])
  assert.deepEqual(s.range, { from: 2, to: 5 }, 'a stretch dragged backwards is put in order')
  s = explore(s, { t: 'escape' })
  assert.equal(s.range, undefined)
  assert.equal(s.picked.length, 1)
  s = explore(s, { t: 'escape' })
  assert.deepEqual(s.picked, [])
  assert.ok(s.lit)
  s = explore(s, { t: 'escape' })
  assert.equal(s.lit, undefined)
  assert.equal(explore(s, { t: 'escape' }), s, 'nothing left: the same state (Esc is then not the chart\'s)')
  assert.equal(s.solo, 1, 'how she is looking stays')
  assert.deepEqual(s.window, { from: 0, to: 9 })
  // Nothing changes: the very same object, so nothing draws again under a still finger.
  const lit = explore(EMPTY, { t: 'light', spot: cat(1), by: 'touch' })
  assert.equal(explore(lit, { t: 'light', spot: cat(1), by: 'touch' }), lit)
  assert.equal(explore(EMPTY, { t: 'clear' }), EMPTY)
  assert.deepEqual(explore(run([{ t: 'pick', spot: cat(1) }, { t: 'solo', series: 2 }]), { t: 'clear' }), { picked: [], solo: 2, lit: undefined, range: undefined })
  assert.equal(explore(s, { t: 'solo', series: 1 }), s)
})

test('a gesture becomes what it means: read lights, a click on nothing lets go, a click on the stretch keeps it for the double one', () => {
  const hits = bandHits(10, 0, 10, (i) => at(i * 10 + 5))
  assert.deepEqual(onGesture(EMPTY, { kind: 'read', x: 23, y: 5 }, hits, { by: 'touch', zoom: false }), [{ t: 'light', spot: cat(2), by: 'touch' }])
  assert.deepEqual(onGesture(EMPTY, { kind: 'leave' }, hits, { by: 'mouse', zoom: false }), [], 'nothing lit, nothing to let go')
  assert.deepEqual(onGesture(EMPTY, { kind: 'pick', x: 500, y: 5 }, hits, { by: 'mouse', zoom: false }), [{ t: 'clear' }])
  assert.deepEqual(onGesture(EMPTY, { kind: 'range', x0: 54, x1: 12, done: true }, hits, { by: 'mouse', zoom: true }), [{ t: 'range', from: 1, to: 5, done: true }])
  const stretched = run([{ t: 'range', from: 3, to: 6, done: true }])
  assert.deepEqual(onGesture(stretched, { kind: 'pick', x: 45, y: 5 }, hits, { by: 'mouse', zoom: true }), [])
  // Double: on the stretch it zooms to it (and lets go of the stretch); on nothing it shows it all.
  const zoomed = onGesture(stretched, { kind: 'double', x: 45, y: 5 }, hits, { by: 'mouse', zoom: true })
  assert.deepEqual(zoomed, [{ t: 'zoom', window: { from: 2, to: 8 } }, { t: 'escape' }], 'never narrower than six categories')
  const after = run(zoomed, stretched)
  assert.deepEqual([after.window, after.range], [{ from: 2, to: 8 }, undefined])
  assert.deepEqual(onGesture(after, { kind: 'double', x: 500, y: 5 }, hits, { by: 'mouse', zoom: true }), [{ t: 'zoom', window: undefined }])
  // Without zoom a double tap is two taps: the second one lets go of what the first one picked.
  assert.deepEqual(onGesture(EMPTY, { kind: 'double', x: 23, y: 5 }, hits, { by: 'touch', zoom: false }), [{ t: 'pick', spot: cat(2) }])
  // A ring has no stretch.
  assert.deepEqual(onGesture(EMPTY, { kind: 'range', x0: 0, x1: 50, done: false }, angleHits([{ from: 0, to: 6 }], 50, 50, 0, 40), { by: 'mouse', zoom: false }), [])
})

test('the keys: arrows walk, Home and End, Enter picks, Shift stretches, + − 0 zoom, Esc lets go and then passes', () => {
  const hits = bandHits(30, 0, 10, (i) => at(i * 10 + 5))
  const group = { slider: false, zoom: true }
  const key = (s: Exploring, key: string, shift = false) => onKey(s, { key, shift }, hits, group)
  assert.deepEqual(key(EMPTY, 'ArrowRight'), [{ t: 'light', spot: cat(0), by: 'key' }])
  assert.deepEqual(key(EMPTY, 'ArrowLeft'), [{ t: 'light', spot: cat(29), by: 'key' }])
  let s = run(key(EMPTY, 'ArrowRight')!)
  s = run(key(s, 'ArrowRight')!, s)
  assert.deepEqual(s.lit, { spot: cat(1), by: 'key' })
  assert.equal(key(s, 'ArrowUp'), null, 'one series: ↑ is the page\'s')
  assert.deepEqual(key(s, 'End'), [{ t: 'light', spot: cat(29), by: 'key' }])
  assert.deepEqual(key(run([{ t: 'light', spot: cat(29), by: 'key' }]), 'ArrowRight'), [], 'at the end the key is still the chart\'s: the page does not jump')
  assert.deepEqual(key(run([{ t: 'light', spot: cat(29), by: 'mouse' }]), 'ArrowRight'), [{ t: 'light', spot: cat(29), by: 'key' }], 'lit by the cursor at the end: the keys take it over there')
  assert.deepEqual(key(s, 'Enter'), [{ t: 'pick', spot: cat(1) }])
  assert.deepEqual(key(s, ' '), [{ t: 'pick', spot: cat(1) }])
  s = run(key(s, 'ArrowRight', true)!, s)
  s = run(key(s, 'ArrowRight', true)!, s)
  assert.deepEqual([s.range, s.lit?.spot], [{ from: 1, to: 3 }, cat(3)], 'the stretch grows from where it began')
  s = run(key(s, 'ArrowLeft', true)!, s)
  assert.deepEqual(s.range, { from: 1, to: 2 }, 'and shrinks back')
  s = run(key(s, '+')!, s)
  assert.ok(s.window && s.window.to - s.window.from < 29 && s.window.from <= 2 && s.window.to >= 2, `zoomed round the light: ${JSON.stringify(s.window)}`)
  assert.deepEqual(key(s, '0'), [{ t: 'zoom', window: undefined }])
  assert.deepEqual(key(EMPTY, '0'), [], 'nothing to undo, but still the chart\'s key')
  assert.equal(onKey(s, { key: '+' }, hits, { slider: false, zoom: false }), null, 'no zoom here: + is not ours')
  assert.deepEqual(key(s, 'Escape'), [{ t: 'escape' }])
  assert.equal(key(EMPTY, 'Escape'), null, 'nothing held: Esc closes what holds the chart')
  assert.equal(onKey(s, { key: 'ArrowRight', mod: true }, hits, group), null, '⌘ and ctrl are the app\'s')
  assert.equal(key(EMPTY, 'a'), null)
})

test('a slider (one series along time): it stands on its last day; ↑ and → go on, Page keys go a week', () => {
  const xs = Array.from({ length: 20 }, (_, i) => i * 5)
  const hits = pointHits(xs, (i) => at(xs[i]!))
  const key = (s: Exploring, k: string) => onKey(s, { key: k }, hits, { slider: true, zoom: false })
  assert.deepEqual(key(EMPTY, 'ArrowLeft'), [{ t: 'light', spot: cat(18), by: 'key' }], 'from where it stands, the day before')
  assert.deepEqual(key(EMPTY, 'ArrowRight'), [{ t: 'light', spot: cat(19), by: 'key' }], 'it cannot go past today: it lights today')
  const mid = run([{ t: 'light', spot: cat(10), by: 'key' }])
  assert.deepEqual(key(mid, 'ArrowUp'), [{ t: 'light', spot: cat(11), by: 'key' }], 'VoiceOver\'s swipe up on the iPhone')
  assert.deepEqual(key(mid, 'ArrowDown'), [{ t: 'light', spot: cat(9), by: 'key' }])
  assert.deepEqual(key(mid, 'PageDown'), [{ t: 'light', spot: cat(3), by: 'key' }])
  assert.deepEqual(key(mid, 'PageUp'), [{ t: 'light', spot: cat(17), by: 'key' }])
  assert.deepEqual(key(run([{ t: 'light', spot: cat(16), by: 'key' }]), 'PageUp'), [{ t: 'light', spot: cat(19), by: 'key' }], 'a week stops at the end')
})

test('zoom: ⌘ + wheel and the trackpad\'s pinch zoom round the pointer; the sideways wheel moves a zoomed chart', () => {
  const hits = bandHits(100, 0, 10, (i) => at(i * 10 + 5))
  const closer = wheelZoom(EMPTY, hits, 805, -120)
  assert.ok(closer && closer.t === 'zoom' && closer.window, 'pinching out zooms in')
  const w = closer.t === 'zoom' ? closer.window! : { from: 0, to: 0 }
  assert.ok(w.from <= 80 && w.to >= 80 && w.to - w.from < 99, `the pointer stays inside: ${JSON.stringify(w)}`)
  const s = run([closer])
  assert.equal(wheelZoom(EMPTY, hits, 805, 120), null, 'already all of it: nothing further')
  const moved = wheelPan(s, hits, 200, 1000)
  assert.ok(moved && moved.t === 'zoom' && moved.window!.from > w.from, 'it moved right')
  assert.equal(wheelPan(EMPTY, hits, 200, 1000), null, 'not zoomed: the wheel is the page\'s')
  assert.equal(zoomBy(EMPTY, 1, 0, 2), null, 'one category cannot be zoomed')
  // One small step of a trackpad cannot move a window that is drawn in whole categories: the steps must add up
  // (explore/Explore.tsx sums them until they move it).
  const mid = run([{ t: 'zoom', window: { from: 30, to: 70 } }])
  assert.equal(wheelZoom(mid, hits, 505, -2), null)
  assert.ok(wheelZoom(mid, hits, 505, -2 * 8), 'eight of them do')
})

test('the window: zoom keeps the point under the pointer, never past the ends nor narrower than asked', () => {
  const all = { from: 0, to: 100 }
  assert.deepEqual(zoomAround(all, 50, 2, all, 5), { from: 25, to: 75 })
  assert.deepEqual(zoomAround(all, 0, 2, all, 5), { from: 0, to: 50 })
  assert.deepEqual(zoomAround({ from: 0, to: 50 }, 10, 100, all, 5), { from: 9, to: 14 }, 'never narrower than minSpan')
  assert.deepEqual(zoomAround({ from: 40, to: 60 }, 50, 0.01, all, 5), all, 'never wider than all of it')
  assert.deepEqual(panBy({ from: 10, to: 30 }, -50, all), { from: 0, to: 20 })
  assert.deepEqual(panBy({ from: 10, to: 30 }, 500, all), { from: 80, to: 100 })
  assert.deepEqual(fitRange(40, 42, all, 10), { from: 36, to: 46 })
  assert.deepEqual(fitRange(98, 90, all, 4, 1), { from: 89, to: 99 })
  assert.deepEqual(between({ from: 0, to: 100 }, { from: 20, to: 40 }, 0.5), { from: 10, to: 70 })
  assert.deepEqual(between(all, { from: 20, to: 40 }, 3), { from: 20, to: 40 })
  assert.deepEqual(snapWindow({ from: 2.4, to: 3.1 }, 30), { from: 2, to: 8 }, 'whole categories, at least six')
  assert.equal(snapWindow({ from: -1, to: 40 }, 30), undefined, 'all of it is no window')
})

test('just arrived: drawn in once, if its message is younger than 30 s; the history is still', () => {
  const now = Date.parse('2026-11-16T10:00:00.000Z')
  assert.equal(FRESH_MS, 30_000)
  assert.equal(fresh('v1', '2026-11-16T09:59:45.000Z', now), true)
  assert.equal(fresh('v1', '2026-11-16T09:59:45.000Z', now), false, 'the second time it is already drawn')
  assert.equal(fresh('v2', '2026-11-16T09:59:20.000Z', now), false, 'older than 30 s')
  assert.equal(fresh('v3', 'not a date', now), false)
  assert.equal(firstTime('marea'), true)
  assert.equal(firstTime('marea'), false)
  assert.equal(stillNow(), true, 'without a page there is nothing to animate')
})

test('the same place is the same kind with the same numbers', () => {
  assert.ok(sameSpot(cat(1), { k: 'cat', i: 1 }) && !sameSpot(cat(1), { k: 'cat', i: 1, s: 0 }) && !sameSpot(undefined, cat(1)) && sameSpot(undefined, undefined))
})
