import { test } from 'node:test'
import assert from 'node:assert/strict'
import { paintShape } from '../src/art/paint-data.ts'
import { chevronPath } from '../src/components/chat/visual/geometry.ts'
import { blotted, brushPath, diamondOutline, glazePath, GLAZES, headPath, keptLines, looseShape, ovalPath, patchPath, pen, pooled, seedFor, shapePath, underline } from '../src/components/chat/visual/scheme.ts'

/*
 * The hand of the schemes (components/chat/visual/scheme.ts): what the tree, the diagram and the quadrant draw in ink.
 *   - the same path and seed are the same line on every device, and a line drawn once is kept (the light finds it again);
 *   - every outline is written in M L Q C Z only (a wash cannot read an arc) and closed, so it can be washed as it is;
 *   - the tremor is small (about a pixel), the wash is a little off its line, and an arrow's head is never a machine's.
 */

/** Every pair of numbers of a path written in M L Q C Z, as points. */
function points(d: string): [number, number][] {
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
  const out: [number, number][] = []
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([nums[i]!, nums[i + 1]!])
  return out
}
const SHAPES = ['box', 'pill', 'diamond', 'circle', 'blot'] as const

test('a line of the pen is the same for the same seed, another for another, and is kept once drawn', () => {
  const d = 'M10 10L200 12'
  const once = pen(d, 42)
  assert.equal(pen(d, 42), once)
  assert.notEqual(pen(d, 43), once)
  assert.notEqual(pen(d, 42, { amount: 1.6 }), once, 'a looser hand is another line')
  assert.match(once, /^[MQLZ0-9 .-]+$/)
  const before = keptLines()
  pen(d, 42)
  pen(d, 42, { amount: 1.6 })
  assert.equal(keptLines(), before, 'drawn again, nothing new is kept')
  assert.equal(pen('', 1), '', 'nothing to draw')
  // Where two lines of one hand share a stretch they are one line: the same seed puts the same tremor on the same place.
  const a = points(pen('M20 0L20 100', 7)).filter(([, y]) => y > 30 && y < 70)
  const b = points(pen('M20 30L20 70', 7)).filter(([, y]) => y > 35 && y < 65)
  const dev = (p: [number, number][]) => p.map(([x]) => x - 20)
  assert.ok(Math.max(...dev(a).map(Math.abs)) < 1.6 && Math.max(...dev(b).map(Math.abs)) < 1.6, 'a pen trembles about a pixel')
})

test('a stroke of the pen trembles about a pixel off the line it follows, and never more than two', () => {
  const [x0, x1, y] = [10, 310, 50]
  const line = points(pen(`M${x0} ${y}L${x1} ${y}`, seedFor(9, 'rule', 3)))
  for (const [, py] of line) assert.ok(Math.abs(py - y) <= 2, `${py} is far from ${y}`)
  assert.ok(Math.max(...line.map(([, py]) => Math.abs(py - y))) > 0.05, 'and it does tremble')
  assert.notEqual(seedFor(9, 'rule', 3), seedFor(9, 'rule', 4))
  assert.notEqual(seedFor(9, 'rule', 3), seedFor(9, 'edge', 3))
  assert.equal(seedFor(9, 'rule', 3), seedFor(9, 'rule', 3))
})

test('every outline is closed and written in M L Q C Z, so a wash can read it; the diamond has its corners softened', () => {
  for (const shape of SHAPES) {
    for (const [w, h] of [[120, 36], [60, 60], [200, 48]] as const) {
      const d = shapePath(shape, 10, 20, w, h)
      assert.match(d, /^[MLQCZ0-9 .-]+$/, `${shape}: no arc, no relative command`)
      assert.ok(d.endsWith('Z') && d.startsWith('M'), shape)
      assert.doesNotThrow(() => paintShape(d, 5), `${shape} ${w}×${h} can be washed`)
      const pts = points(d)
      for (const [x, y] of pts) assert.ok(x >= 10 - 0.1 && x <= 10 + w + 0.1 && y >= 20 - 0.1 && y <= 20 + h + 0.1, `${shape}: ${x},${y} is outside its box`)
      assert.doesNotMatch(d, /NaN|Infinity/)
    }
  }
  // The oval touches the middle of each of its four sides.
  const o = points(ovalPath(0, 0, 100, 40))
  assert.deepEqual([o[0], o[3], o[6], o[9]], [[50, 0], [100, 20], [50, 40], [0, 20]])
  // A diamond's corners are cut by curves: no point of its path is on the corner itself, except as a control point.
  assert.match(diamondOutline(0, 0, 100, 50), /Q/)
})

test('the wash of a node is a little off its outline, and a little low, as a brush leaves it', () => {
  for (const shape of SHAPES) {
    const [line, wash] = [points(shapePath(shape, 10, 20, 100, 40)), points(looseShape(shape, 10, 20, 100, 40))]
    const box = (p: [number, number][]) => [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]
    const [a, b] = [box(line), box(wash)]
    assert.ok(b[0]! < a[0]! && b[1]! < a[1]! && b[2]! > a[2]! && b[3]! > a[3]!, `${shape}: the wash is a touch larger than the line`)
    assert.ok(b[3]! - a[3]! > a[1]! - b[1]!, `${shape}: and drops more below than it rises above`)
  }
})

test('the head of an arrow is two strokes from its tip, tilted and sized by its seed: not a machine\'s', () => {
  const chevron = chevronPath(100, 50, 1, 0)
  const head = (seed: number) => points(headPath(chevron, seed))
  const [a, tip, b] = head(1)
  assert.deepEqual(tip, [100, 50], 'its tip is where the arrow ends')
  assert.deepEqual(head(1), head(1))
  assert.notDeepEqual(head(1), head(2))
  // Over the seeds the two wings are never quite the same length nor turned the same way, and both stay a few pixels long.
  let uneven = 0
  for (let seed = 0; seed < 40; seed++) {
    const [wa, t, wb] = head(seed)
    const [la, lb] = [Math.hypot(wa![0] - t![0], wa![1] - t![1]), Math.hypot(wb![0] - t![0], wb![1] - t![1])]
    assert.ok(la > 4 && la < 10 && lb > 4 && lb < 10, `wings of ${la} and ${lb}`)
    // The arrow points along +x: a machine's wings are mirror images, a hand's are not.
    const turned = Math.abs(Math.atan2(wa![1] - t![1], t![0] - wa![0]) + Math.atan2(wb![1] - t![1], t![0] - wb![0]))
    if (Math.abs(la - lb) > 0.3 || turned > 0.03) uneven++
    assert.ok(wa![0] < t![0] && wb![0] < t![0], 'both wings are behind the tip')
  }
  assert.ok(uneven >= 36, `${uneven} of 40 are uneven`)
  assert.ok(a![1] !== b![1])
  assert.equal(headPath('M1 2', 1), '', 'no arrow, no head')
})

test('a leaf\'s line, the brush under a toned name and the patch under an arrow\'s words are made of the same few strokes', () => {
  const rule = points(underline(10, 110, 40))
  assert.deepEqual([rule[0], rule.at(-1)], [[10, 40], [110, 39.8]])
  const brush = brushPath(10, 30, 100, 12)
  assert.match(brush, /^M[\d. ]+(C[\d. -]+)+Z$/)
  assert.doesNotThrow(() => paintShape(brush, 3))
  for (const [x, y] of points(brush)) assert.ok(x >= 10 - 0.5 && x <= 110.5 && y >= 30 - 0.1 && y <= 42.1, `${x},${y} is outside its box`)
  const patch = patchPath(5, 5, 60, 15)
  assert.match(patch, /^[MLQZ0-9 .-]+$/)
  assert.doesNotThrow(() => paintShape(patch, 3))
})

test('a small blot is painted by the calendar\'s hand, the same each time, and kept', () => {
  const d = ovalPath(40, 40, 16, 16)
  const once = blotted(d, 5)
  assert.deepEqual(blotted(d, 5), once)
  assert.notDeepEqual(blotted(d, 6), once)
  assert.match(once.body, /^[MQLZ0-9 .-]+$/)
  assert.ok(once.pool.length > 0 && once.pool !== once.body)
  // It trembles about a pixel, so a blot of 8 px keeps its roundness.
  const centre = [48, 48]
  for (const [x, y] of points(once.body)) assert.ok(Math.abs(Math.hypot(x - centre[0]!, y - centre[1]!) - 8) < 3, `${x},${y}`)
})

test('a glaze of a field starts at the crossing, reaches into its own field only, and no two glazes have the same edge', () => {
  const [cx, cy, w, h] = [200, 150, 160, 120]
  for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
    const edges = GLAZES.map((g, k) => glazePath(cx, cy, w, h, sx, sy, g, 40 + k))
    for (const d of edges) {
      assert.match(d, /^[MLQCZ0-9 .-]+$/, 'a wash can read it')
      assert.doesNotThrow(() => paintShape(d, 3))
      for (const [x, y] of points(d)) {
        // The tremor is a few pixels: never more than 6 over the axis into the next field, and never past the field's far sides.
        assert.ok(sx * (x - cx) >= -6 && sx * (x - cx) <= w * 1.1 + 6, `x ${x} is outside the field at (${sx},${sy})`)
        assert.ok(sy * (y - cy) >= -6 && sy * (y - cy) <= h * 1.1 + 6, `y ${y} is outside the field at (${sx},${sy})`)
      }
    }
    assert.equal(new Set(edges).size, 3)
    // They reach less and less far: the outer sides of the widest are bare paper, and the pigment is deepest at the crossing.
    const reach = edges.map((d) => Math.max(...points(d).map(([x]) => Math.abs(x - cx))))
    assert.ok(reach[0]! > reach[1]! && reach[1]! > reach[2]!, `${reach}`)
    assert.ok(reach[0]! < w * 1.02 + 6, 'the widest stops short of the outer side')
  }
  // The same field, the same glaze.
  assert.equal(glazePath(cx, cy, w, h, 1, 1, GLAZES[0], 7), glazePath(cx, cy, w, h, 1, 1, GLAZES[0], 7))
})

test('the wash of a node pools: the pigment is the shape shrunk to about three quarters, fallen to the lower right, never a flat fill', () => {
  for (const shape of SHAPES) {
    const d = shapePath(shape, 10, 20, 120, 40)
    const { body, pool } = pooled(d, 9)
    assert.deepEqual(pooled(d, 9), { body, pool }, 'kept, and the same each time')
    assert.notEqual(pooled(d, 10).body, body)
    assert.match(body, /^[MLQCZ0-9 .-]+$/)
    assert.match(pool, /^[MLQCZ0-9 .-]+$/)
    const box = (s: string) => {
      const p = points(s)
      return [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))] as const
    }
    const [b, p] = [box(body), box(pool)]
    // Inside the water, and a good deal smaller (about 74 % across, with its own tremor), and nearer the lower right than the upper left.
    assert.ok(p[0] > b[0] + 6 && p[2] < b[2] - 4 && p[1] > b[1] && p[3] < b[3] + 1, `${shape}: ${b} ${p}`)
    const [wb, wp] = [b[2] - b[0], p[2] - p[0]]
    assert.ok(wp / wb > 0.66 && wp / wb < 0.82, `${shape}: the pool is ${Math.round((wp / wb) * 100)} % of the water`)
    assert.ok(p[0] - b[0] > b[2] - p[2] - 1.5 && p[1] - b[1] > b[3] - p[3] - 0.5, `${shape}: it has fallen to the lower right`)
  }
})
