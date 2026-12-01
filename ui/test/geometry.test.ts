/*
 * The geometry of a drawn chart (components/chat/visual/geometry.ts): what a scale, a path or a sum may say about
 * numbers that came from outside. A chart that lies about its numbers is worse than a table, so the sums are pinned.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arcPath, areaPath, bands, barPath, fit, labelStride, linear, linePath, niceTicks, runs, shares, stack, textWidth, waterfall } from '../src/components/chat/visual/geometry.ts'

test('ticks are round, cover the data, and stay whole for counts', () => {
  assert.deepEqual(niceTicks(0, 100), [0, 20, 40, 60, 80, 100])
  assert.deepEqual(niceTicks(0, 7, 5, 1), [0, 2, 4, 6, 8])
  assert.deepEqual(niceTicks(0, 3, 5, 1), [0, 1, 2, 3])
  const t = niceTicks(-37, 212)
  assert.ok(t[0]! <= -37 && t[t.length - 1]! >= 212 && t.includes(0))
  // Nothing to scale is still a scale; a broken number never makes an endless loop.
  assert.deepEqual(niceTicks(0, 0), [0, 1])
  assert.deepEqual(niceTicks(NaN, 4), [0, 1])
  assert.deepEqual(niceTicks(5, 5), [0, 2, 4, 6, 8])
  assert.ok(niceTicks(0, 1e12).length <= 50)
  assert.deepEqual(niceTicks(100, 0), niceTicks(0, 100), 'the order of the ends does not matter')
})

test('a linear scale maps its domain onto its range, keeps zero for bars and ignores what is not a number', () => {
  const y = linear([12, 48, NaN, Infinity], [200, 0], { zero: true })
  assert.deepEqual(y.domain, [0, 50])
  assert.equal(y(0), 200)
  assert.equal(y(50), 0)
  assert.equal(y(25), 100)
  const free = linear([1010, 1040], [0, 100])
  assert.ok(free.domain[0] > 0, 'a line may leave zero out')
  const neg = linear([-20, 30], [100, 0], { zero: true })
  assert.ok(neg.domain[0] <= -20 && neg.domain[1] >= 30 && neg.ticks.includes(0))
  const fixed = linear([3], [0, 10], { min: 0, max: 5 })
  assert.deepEqual(fixed.domain, [0, 5])
  assert.equal(fixed(5), 10)
  // No data at all: still a finite answer for every question.
  const none = linear([], [0, 10])
  assert.ok(Number.isFinite(none(0)) && Number.isFinite(none(1)))
  const flat = linear([0, 0], [0, 10], { min: 0, max: 0 })
  assert.equal(flat(0), 0)
})

test('bands share the room evenly and say how many labels fit', () => {
  const b = bands(4, 10, 100, 0.2)
  assert.equal(b.step, 25)
  assert.equal(b.width, 20)
  assert.equal(b.start(0), 12.5)
  assert.equal(b.center(3), 97.5)
  assert.equal(bands(0, 0, 100).step, 100, 'no categories: no division by zero')
  assert.equal(labelStride(30, 40), 1)
  assert.equal(labelStride(30, 20), 2)
  assert.equal(labelStride(90, 10), 10)
  assert.equal(labelStride(30, 0), 1)
})

test('a line goes through its points and never through a gap', () => {
  assert.equal(linePath([]), '')
  assert.equal(linePath([[0, 0], [10, 5]]), 'M0,0L10,5')
  assert.equal(linePath([[0, 0], [10, 5], [20, 0]], 'straight'), 'M0,0L10,5L20,0')
  assert.equal(linePath([[0, 0], [10, 5]], 'step'), 'M0,0H5V5H10')
  const smooth = linePath([[0, 10], [10, 0], [20, 10], [30, 4]])
  assert.match(smooth, /^M0,10C/)
  assert.ok(smooth.endsWith('30,4'))
  // A smooth line never leaves the band of its own values (no invented peak).
  const ys = [...smooth.matchAll(/,(-?[\d.]+)/g)].map((m) => Number(m[1]))
  assert.ok(ys.every((v) => v >= -0.001 && v <= 10.001), smooth)
  const r = runs([1, null, 3, 4, undefined, NaN, 7], (i) => i * 10, (v) => v)
  assert.deepEqual(r.map((x) => x.idx), [[0], [2, 3], [6]])
  assert.deepEqual(r[1]!.pts, [[20, 3], [30, 4]])
  assert.equal(areaPath([[0, 5], [10, 2]], 20), 'M0,5L10,2L10,20L0,20Z')
  assert.equal(areaPath([[0, 5], [10, 2]], [[0, 8], [10, 9]], 'straight'), 'M0,5L10,2L10,9L0,8Z')
  assert.equal(areaPath([], 0), '')
})

test('bars and arcs are closed shapes with finite numbers only', () => {
  assert.equal(barPath(0, 0, 0, 10, 'up'), '')
  assert.equal(barPath(0, 0, 10, NaN, 'up'), '')
  for (const dir of ['up', 'down', 'left', 'right'] as const) {
    const d = barPath(4, 6, 10, 20, dir)
    assert.ok(d.startsWith('M') && d.endsWith('Z') && !/NaN|Infinity/.test(d), d)
  }
  assert.equal(barPath(0, 0, 10, 20, 'up', 0), 'M0,20V0Q0,0 0,0H10Q10,0 10,0V20Z')
  const ring = arcPath(50, 50, 20, 40, 0, Math.PI / 2)
  assert.ok(ring.startsWith('M50,10A40,40 0 0 1 90,50L70,50A20,20 0 0 0 50,30Z'), ring)
  const whole = arcPath(50, 50, 20, 40, 0, Math.PI * 2)
  assert.equal((whole.match(/Z/g) ?? []).length, 2, 'a whole ring is two circles, not a zero-length arc')
  assert.ok(arcPath(50, 50, 0, 40, 0, 1).startsWith('M50,50L'))
})

test('parts of a whole add up to the whole, and what cannot be a part takes no room', () => {
  const p = shares([50, 30, 20])
  assert.deepEqual(p.map((x) => x.share), [0.5, 0.3, 0.2])
  assert.equal(p[0]!.from, 0)
  assert.equal(p[2]!.to, 1)
  assert.equal(p[1]!.from, p[0]!.to)
  const odd = shares([10, -5, NaN, 10])
  assert.deepEqual(odd.map((x) => x.share), [0.5, 0, 0, 0.5])
  assert.equal(odd[3]!.to, 1)
  assert.deepEqual(shares([0, 0]).map((x) => x.share), [0, 0])
  assert.deepEqual(shares([]), [])
})

test('a stack piles up what is above zero and down what is below; a gap adds nothing', () => {
  const s = stack([[1, 2, null], [3, -1, 4], [2, -2, undefined]], 3)
  assert.deepEqual(s[0], [[0, 1], [0, 2], [0, 0]])
  assert.deepEqual(s[1], [[1, 4], [0, -1], [0, 4]])
  assert.deepEqual(s[2], [[4, 6], [-1, -3], [4, 4]])
  // The top of the pile is the sum of the positives: a stacked chart never shows more than there is.
  assert.equal(Math.max(...s.flatMap((col) => col.map((v) => v[1]))), 6)
})

test('a waterfall carries its running sum; a total stands on zero and changes nothing', () => {
  const w = waterfall([{ value: 100 }, { value: -30 }, { value: 999, total: true }, { value: 20 }, { value: NaN }])
  assert.deepEqual(w, [
    { from: 0, to: 100, total: false },
    { from: 100, to: 70, total: false },
    { from: 0, to: 70, total: true },
    { from: 70, to: 90, total: false },
    { from: 90, to: 90, total: false },
  ])
})

test('a label is given room or cut with an ellipsis, never dropped silently', () => {
  assert.ok(textWidth('MMMM', 11) > textWidth('iiii', 11))
  assert.equal(fit('Enero', 11, 200), 'Enero')
  const cut = fit('Una etiqueta muy larga para su sitio', 11, 60)
  assert.ok(cut.endsWith('…') && cut.length < 20 && textWidth(cut, 11) <= 60)
  assert.equal(fit('Largo', 11, 1), '…')
})
