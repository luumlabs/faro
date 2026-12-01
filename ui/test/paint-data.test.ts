import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { BRAND_ART } from '../src/art/brands.ts'
import { draw, GLYPHS, sealSpecs, seedOf, shake } from '../src/art/marks-data.ts'
import { cpuNow } from '../../server/test/support/wait.ts'
import { HAND, paints, paintShape, PAINTS } from '../src/art/paint-data.ts'
import { arcPath, areaPath, bands, barPath, sectorPath } from '../src/components/chat/visual/geometry.ts'

/*
 * Washes for the shapes of data (docs/visual/critica.md §3.1, §2.1): the hand of the small drawings, at pixel scale
 * and without filters, for bars, slices, the tide and the calendar's blots. Deterministic, so what the iPhone paints
 * is what is proved here; and draw(), which paints every mark of the app today, does not change by a single byte.
 */

/** The points of a path written by the hand (M, L and Q, absolute): every pair of numbers. */
function points(d: string): [number, number][] {
  const nums = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number)
  const out: [number, number][] = []
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([nums[i]!, nums[i + 1]!])
  return out
}

test('draw() is untouched by the kit: every glyph, brand and seal it draws today is the same to the byte', () => {
  // The fingerprint was taken on the base of this work (57bffaac), before shake() was exported.
  const all: unknown[] = []
  for (const [id, specs] of Object.entries(GLYPHS)) all.push(id, draw(specs, seedOf(id)))
  for (const [id, specs] of Object.entries(BRAND_ART)) all.push(id, draw(specs, seedOf(id)))
  // (Two of these tones are not a seal's: the hand draws whatever it is given, and the fingerprint keeps them.)
  for (const tone of ['red', 'sea', 'ink'] as Parameters<typeof sealSpecs>[0][]) for (const s of ['B', 'BB', 'XYZ', '']) all.push(tone, s, draw(sealSpecs(tone, s, seedOf(tone + s)), seedOf(s)))
  assert.equal(all.length, 378)
  assert.equal(createHash('sha256').update(JSON.stringify(all)).digest('hex'), '0cc234e648ec8de829c6cd4ee16b1ad201fccf1899ca30a175cef47704a0841f')
})

test('shake() is the hand of draw(): the same seed trembles the same way, and its pigment settles inside', () => {
  const d = 'M4 4L20 4L20 20L4 20Z'
  const once = shake(d, 7, { amount: 0.8, wave: 5.2, salt: 40 })
  assert.equal(once, shake(d, 7, { amount: 0.8, wave: 5.2, salt: 40 }))
  assert.notEqual(once, shake(d, 8, { amount: 0.8, wave: 5.2, salt: 40 }))
  assert.match(once, /^[MLQZ0-9 .-]+$/)
  // A wash in draw() is its body (salt 40) and its pool (salt 80, settled): shake() writes exactly those.
  const [body, pool] = draw([['w', 'sea', d, 0.6, 0]], 7)
  assert.equal(shake(d, 7, { amount: 0.8, wave: 5.2, salt: 40 }), body!.d)
  assert.equal(shake(d, 7, { amount: 1.2, wave: 5.2, salt: 80, settle: { k: 0.74, dx: 0.3, dy: 0.55 } }), pool!.d)
  // One decimal at pixel scale.
  for (const v of shake(d, 7, { amount: 0.8, wave: 5.2, digits: 1 }).match(/-?\d*\.?\d+/g)!) assert.match(v, /^-?\d+(\.\d)?$/)
})

test('a painted bar trembles at most ±1.6 px off its exact outline; its pigment settles inside; nothing is NaN', () => {
  const [x0, y0, w, h] = [20, 30, 40, 160]
  const d = barPath(x0, y0, w, h, 'up', 2)
  const { body, pool } = paintShape(d, seedOf('bar'))
  assert.deepEqual(paintShape(d, seedOf('bar')), { body, pool }, 'the same everywhere, every time')
  for (const s of [body, pool]) {
    assert.match(s, /^[MLQZ0-9 .-]+$/)
    assert.doesNotMatch(s, /NaN|Infinity/)
  }
  const off = (px: number, py: number) => {
    // Distance from the bar's outline.
    const dx = Math.max(x0 - px, 0, px - (x0 + w))
    const dy = Math.max(y0 - py, 0, py - (y0 + h))
    const outside = Math.hypot(dx, dy)
    const inside = Math.min(px - x0, x0 + w - px, py - y0, y0 + h - py)
    return outside > 0 ? outside : inside
  }
  for (const [px, py] of points(body)) assert.ok(off(px, py) <= 1.6, `${px},${py} is ${off(px, py)} px off`)
  // The pool is the shape shrunk to .88 towards its centre: well inside the top and bottom.
  const ys = points(pool).map(([, y]) => y)
  assert.ok(Math.min(...ys) > y0 + 5 && Math.max(...ys) < y0 + h, 'the settled pigment is inside the body')
})

test('the pigment settles inside its own shape: a ring\'s slice keeps out of the hole, a long area under its line reaches both ends', () => {
  // A ring as the chat and Money draw it (sectorPath: clockwise from 12 o'clock), the pigment settled round its middle.
  const [c, r0, r1] = [110, 60, 96]
  const off = (x: number, y: number, inner: number, to: number) => {
    const r = Math.hypot(x - c, y - c)
    let a = Math.atan2(x - c, -(y - c))
    if (a < -0.5) a += Math.PI * 2
    const across = Math.max(inner - r, r - r1, 0)
    const along = to >= Math.PI * 2 ? 0 : Math.max(-a, a - to, 0) * r
    return Math.hypot(across, along)
  }
  // A pie has no hole: its slices settle to their middle like any shape, within the hand's tremor (a bar's 1.6 px).
  for (const [inner, most] of [[r0, 1], [0, 1.6]] as const) {
    for (const deg of [30, 120, 176, 270, 288, 360]) {
      const to = (deg / 180) * Math.PI
      const { body, pool } = paintShape(sectorPath(c, c, inner, r1, 0, to), 7, HAND.chart, { to: 'ring', cx: c, cy: c })
      assert.ok(body.length > 40 && pool.length > 40)
      const worst = Math.max(...points(pool).map(([x, y]) => off(x, y, inner, to)))
      assert.ok(worst <= most, `a ${deg}° slice from ${inner}: the pigment is ${worst.toFixed(1)} px outside it`)
    }
  }
  // The tide: 90 days, on the iPhone (375) and on a wide Mac (1200), settled towards its base.
  const days = Array.from({ length: 90 }, (_, i) => 2400 + Math.round(900 * Math.sin(i / 9) + 420 * Math.sin(i / 3.3) + i * 6))
  const [lo, hi] = [Math.min(...days), Math.max(...days)]
  for (const W of [375, 1200]) {
    const [x0, x1, base, top] = [44, W - 8, 176, 10]
    const line = days.map((v, i): [number, number] => [x0 + ((x1 - x0) * i) / (days.length - 1), base - ((v - lo) / (hi - lo)) * (base - top) * 0.9])
    const shape: [number, number][] = [...line, [x1, base], [x0, base]]
    const { pool } = paintShape(areaPath(line, base, 'straight'), 11, HAND.tide, { to: 'base', y: base })
    const worst = Math.max(...points(pool).map(([x, y]) => outside(shape, x, y)))
    // No further out than the water's own edge trembles (±3.4 px with this hand), and a hair.
    assert.ok(worst <= HAND.tide.amount * 1.4 * 1.25, `${W}: the pigment is ${worst.toFixed(1)} px outside the tide`)
    const xs = points(pool).map(([x]) => x)
    assert.ok(Math.min(...xs) <= x0 + 2 && Math.max(...xs) >= x1 - 2, `${W}: the pigment spans ${Math.min(...xs)}–${Math.max(...xs)} of ${x0}–${x1}`)
  }
  // A bar keeps settling to its centre: the default is the same as before, to the byte.
  const d = barPath(20, 30, 40, 160, 'up', 2)
  assert.deepEqual(paintShape(d, 5), paintShape(d, 5, HAND.chart, { to: 'middle' }))
  assert.equal(paintShape(d, 5).pool, shake(d, 5, { amount: 1.1 * 1.5, wave: 16, step: 2, digits: 1, salt: 80, settle: { k: 0.88, dx: 0.4, dy: 0.8 } }))
})

/** How far a point is outside a polygon (0 inside it). */
function outside(poly: [number, number][], x: number, y: number): number {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!
    const [xj, yj] = poly[j]!
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  if (inside) return 0
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j]!
    const [bx, by] = poly[i]!
    const [vx, vy] = [bx - ax, by - ay]
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)))
    best = Math.min(best, Math.hypot(x - ax - t * vx, y - ay - t * vy))
  }
  return best
}

test('an arc is refused: a slice is painted from sectorPath, which writes the same sector in cubic Béziers', () => {
  assert.throws(() => paintShape(arcPath(50, 50, 20, 40, 0, 1), 1), RangeError)
  assert.throws(() => paintShape('m0 0l10 0z', 1), RangeError, 'relative commands are not written by the app')
  assert.throws(() => paintShape('M0 0L1e-7 2Z', 1), RangeError)
  assert.deepEqual(paintShape('', 1), { body: '', pool: '' })
  for (const [r0, a0, a1] of [
    [20, 0, Math.PI / 2],
    [0, 0.3, 2.1],
    [30, 1, 5.8],
    [0, 0, Math.PI * 2],
    [25, 0, Math.PI * 2],
  ] as const) {
    const d = sectorPath(100, 100, r0, 80, a0, a1)
    assert.match(d, /^[MLCZ0-9,. -]+$/, d)
    const painted = paintShape(d, 3)
    assert.ok(painted.body.length > 40 && painted.pool.length > 40, 'it paints')
  }
  // The same corners as arcPath, and the curve stays on the circle (k = 4/3·tan(θ/4)).
  const s = sectorPath(50, 50, 20, 40, 0, Math.PI / 2)
  assert.equal(s, 'M50,10C72.09,10 90,27.91 90,50L70,50C70,38.95 61.05,30 50,30Z')
  assert.deepEqual(s.match(/[ML]\d+,\d+/g), arcPath(50, 50, 20, 40, 0, Math.PI / 2).match(/[ML]\d+,\d+/g))
  const [, , c1x, c1y, c2x, c2y, ex, ey] = (s.match(/-?\d*\.?\d+/g) ?? []).map(Number)
  const bez = (t: number) => {
    const u = 1 - t
    return [u * u * u * 50 + 3 * u * u * t * c1x! + 3 * u * t * t * c2x! + t * t * t * ex!, u * u * u * 10 + 3 * u * u * t * c1y! + 3 * u * t * t * c2y! + t * t * t * ey!]
  }
  for (let t = 0; t <= 1; t += 0.05) {
    const [x, y] = bez(t)
    assert.ok(Math.abs(Math.hypot(x! - 50, y! - 50) - 40) < 40 * 0.0005, `t ${t}`)
  }
  // A whole ring: the outer circle and the hole, the other way round (so the hole stays empty).
  const ring = sectorPath(0, 0, 10, 20, 0, Math.PI * 2)
  assert.equal(ring.match(/M/g)?.length, 2)
  assert.equal(ring.match(/C/g)?.length, 8)
  assert.equal(sectorPath(0, 0, 10, 20, 1, 1), '', 'an empty slice draws nothing')
})

test('what stays precise: narrower than 6 px, more than 160 shapes, or paths past a chart\'s 150 KB', () => {
  assert.equal(paints(6, 160), true)
  assert.equal(paints(5.9, 10), false)
  assert.equal(paints(30, 161), false)
  assert.equal(PAINTS.maxBytes, 150_000)
  // The estimate holds: 24 bars in the chat's column, painted, are under it, and so is what paints() lets through.
  const b = bands(24, 40, 596, 0.2)
  let bytes = 0
  let perimeter = 0
  for (let i = 0; i < 24; i++) {
    const h = 60 + ((i * 37) % 11) * 15
    const { body, pool } = paintShape(barPath(b.start(i), 238 - h, b.width, h, 'up', 2), i)
    bytes += body.length + pool.length
    perimeter += 2 * (b.width + h)
  }
  assert.equal(paints(b.width, 24, perimeter), true)
  assert.ok(bytes <= (perimeter * PAINTS.bytesPerPx) / HAND.chart.step, `the estimate is not short: ${bytes} bytes`)
  assert.ok(bytes < 150_000, `${bytes} bytes`)
  // 160 tall bars in a large chart would be far too much: they stay precise.
  assert.equal(paints(6, 160, 160 * 2 * (6 + 400)), false)
})

test('the largest chart that is painted (160 shapes, up to its 150 KB) is painted in well under the 12 ms of a first drawing', () => {
  // More than 160 shapes (480 bars, say) are never painted: paints() leaves them precise. This is the most it lets
  // through: 160 bars 6 px wide, as tall as the byte budget allows.
  const n = 160
  const h = PAINTS.maxBytes / (PAINTS.bytesPerPx / HAND.chart.step) / n / 2 - 6
  assert.equal(paints(6, n, n * 2 * (6 + h)), true)
  const bar = (i: number) => barPath(10 + i * 7.5, 300 - h, 6, h, 'up', 2)
  for (let i = 0; i < 80; i++) paintShape(bar(i), i)
  // Measure CPU used by the rendering thread, as in the complete chart benchmarks.
  let best = Infinity
  let bytes = 0
  for (let k = 0; k < 3; k++) {
    const t0 = cpuNow()
    bytes = 0
    for (let i = 0; i < n; i++) {
      const { body, pool } = paintShape(bar(i), i)
      bytes += body.length + pool.length
    }
    best = Math.min(best, cpuNow() - t0)
  }
  assert.ok(best < 12, `${best.toFixed(1)} ms`)
  assert.ok(bytes <= PAINTS.maxBytes, `${bytes} bytes`)
})

test('the tide and the blots have their own hands; the hands are named once', () => {
  assert.deepEqual(Object.keys(HAND).sort(), ['blot', 'chart', 'tide'])
  const tide = paintShape('M0,80C200,60 400,90 1200,70L1200,120L0,120Z', 4, HAND.tide)
  assert.ok(tide.body.length > 100 && tide.body.length < 40_000, `${tide.body.length}`)
  const blot = paintShape(sectorPath(12, 12, 0, 6, 0, Math.PI * 2), seedOf('2026-11-12'), HAND.blot)
  for (const [x, y] of points(blot.body)) assert.ok(Math.hypot(x - 12, y - 12) < 6 + 1.5, 'a small blot stays a blot')
})
