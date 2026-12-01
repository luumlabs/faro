import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The wash is painted once to an image and that image is what is shown: on the iPhone the browser recomputed its
// filter every time the Bitácora or Finanzas came to the front, and it felt like a page loading.

test('a wash layer is a drawing of its own, with its colours written in, ready to be painted once', async () => {
  const { layerSvg } = await import('../src/art/wash-paint.ts')
  const svg = layerSvg([{ cx: 250, cy: 150, rx: 300, ry: 92, tone: 'sea', strength: 0.5, rotate: -4 }], 4, 1, { sea: '#9fb7bd', light: '#e9b872', sand: '#dcc6a6', rose: '#d9a590' })
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1750" height="650" viewBox="-300 -140 1400 520">/)
  // A standalone image cannot read the page's variables: the colours are literal.
  assert.doesNotMatch(svg, /var\(/)
  assert.equal(svg.match(/#9fb7bd/g)?.length, 2)
  // The same filter as the live drawing, with the layer's own seeds.
  assert.match(svg, /<feTurbulence type="fractalNoise" baseFrequency="0\.011 0\.019" numOctaves="3" seed="15"/)
  assert.match(svg, /<feDisplacementMap in="SourceGraphic" in2="warp" scale="58"/)
  assert.match(svg, /seed="12" result="grain"/)
})

test('what is on screen is the painted image; the filter is only the fallback', () => {
  const src = readFileSync(new URL('../src/art/Wash.tsx', import.meta.url), 'utf8')
  const shown = src.slice(src.indexOf('export function Wash('))
  assert.match(shown, /\{urls\[i\] \? \(\s*<svg[^>]*>\s*<image href=\{urls\[i\]!\}/)
  assert.match(shown, /\) : urls\[i\] === null \? \(/)
  // Painted once per scene, seed, layer, palette and size; at most 24 kept off screen, each freed when let go.
  assert.match(src, /const painted = new PaintedCache\(24, \(url\) => URL\.revokeObjectURL\(url\)\)/)
  assert.match(src, /const keys = layers\.map\(\(_, i\) => `\$\{scene\}\|\$\{seed\}\|\$\{i\}\|\$\{palette\}\|\$\{size\}`\)/)
  // What a wash shows is held while it is on screen; painting goes one at a time, when the page has a moment.
  assert.match(shown, /const release = keys\.map\(\(k\) => painted\.hold\(k\)\)/)
  assert.match(shown, /for \(const letGo of release\) letGo\(\)/)
  assert.match(src, /const queue = paintQueue\(idle\)/)
  assert.match(src, /requestIdleCallback\(\(\) => run\(\), \{ timeout: 600 \}\)/)
  // A card's wash: half the scale, and its seed in 12 pictures per scene (the same URL keeps its watercolour).
  assert.match(shown, /const seed = card \? \(\(asked % 12\) \+ 12\) % 12 : asked/)
  assert.match(shown, /const scale = card \? CARD_SCALE : size === 'large' \? LARGE_SCALE : SCALE/)
})

test('a wash seen across the whole window is painted at more pixels and with a finer grain, so its tooth stays the paper\'s', async () => {
  const { layerSvg, LARGE_SCALE, LARGE_GRAIN } = await import('../src/art/wash-paint.ts')
  const blot = [{ cx: 400, cy: 120, rx: 250, ry: 84, tone: 'sand' as const, strength: 0.5 }]
  const colors = { sea: '#1', light: '#2', sand: '#3', rose: '#4' }
  const large = layerSvg(blot, 7, 0, colors, LARGE_SCALE, LARGE_GRAIN)
  assert.match(large, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="2800" height="1040" viewBox="-300 -140 1400 520">/)
  assert.match(large, /baseFrequency="1\.36" numOctaves="2" seed="10" result="grain"/)
  // A scene's own, as it has always been.
  assert.match(layerSvg(blot, 7, 0, colors), /baseFrequency="0\.62" numOctaves="2" seed="10" result="grain"/)
  assert.match(layerSvg(blot, 7, 0, colors), /0 0 0 -1\.25 1\.32" result="pigment"/, 'the grain eats the pigment as it always has')
  // A wash that gives light at night is eaten less: every bare speck would read as sand on the light.
  const { BITE } = await import('../src/art/wash-paint.ts')
  assert.match(layerSvg(blot, 7, 0, colors, LARGE_SCALE, LARGE_GRAIN, BITE.glow), /0 0 0 -0\.7 1\.16" result="pigment"/)
})

test('a card\'s wash is painted at half the scale: a quarter of the pixels', async () => {
  const { layerSvg, CARD_SCALE } = await import('../src/art/wash-paint.ts')
  assert.equal(CARD_SCALE, 0.625)
  const svg = layerSvg([{ cx: 400, cy: 120, rx: 250, ry: 84, tone: 'sand', strength: 0.5 }], 7, 0, { sea: '#1', light: '#2', sand: '#3', rose: '#4' }, CARD_SCALE)
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="875" height="325" viewBox="-300 -140 1400 520">/)
})

test('at most 24 painted washes are kept off screen: the one unseen the longest is let go and its image freed', async () => {
  const { PaintedCache } = await import('../src/art/wash-cache.ts')
  const freed: string[] = []
  const cache = new PaintedCache(24, (url) => freed.push(url))
  for (let i = 0; i < 24; i++) cache.put(`k${i}`, `blob:${i}`)
  assert.equal(cache.size, 24)
  assert.equal(freed.length, 0)
  assert.equal(cache.get('k0'), 'blob:0', 'seeing one makes it the most recent')
  cache.put('k24', 'blob:24')
  assert.deepEqual(freed, ['blob:1'], 'the oldest unseen went, not the one just seen')
  assert.equal(cache.has('k1'), false)
  // On screen, never let go, however many there are; let go once nothing shows it.
  const holds = Array.from({ length: 30 }, (_, i) => cache.hold(`on${i}`))
  for (let i = 0; i < 30; i++) cache.put(`on${i}`, `blob:on${i}`)
  assert.ok(Array.from({ length: 30 }, (_, i) => cache.has(`on${i}`)).every(Boolean), 'all 30 on screen are kept')
  assert.equal(cache.size, 30, 'everything off screen made room for them')
  assert.equal(freed.length, 25)
  holds[0]!()
  holds[0]!()
  assert.equal(cache.has('on0'), false, 'let go (once) and over the limit: freed')
  assert.ok(freed.includes('blob:on0'))
  // Two holders: kept until the second lets go.
  const a = cache.hold('on5')
  holds[5]!()
  assert.equal(cache.has('on5'), true)
  a()
  assert.equal(cache.has('on5'), false)
  // Painted again under the same name: the old image is freed at once.
  const small = new PaintedCache(2, (url) => freed.push(url))
  small.put('x', 'blob:old')
  small.put('x', 'blob:new')
  assert.equal(freed.at(-1), 'blob:old')
  assert.equal(small.get('x'), 'blob:new')
})

test('painting goes one at a time, in order, each when the page has a moment; a failure does not stop the rest', async () => {
  const { paintQueue } = await import('../src/art/wash-cache.ts')
  const moments: (() => void)[] = []
  const queue = paintQueue((run) => moments.push(run))
  let running = 0
  let most = 0
  const done: string[] = []
  const job = (name: string, fail = false) => async () => {
    running++
    most = Math.max(most, running)
    await new Promise((r) => setTimeout(r, 5))
    running--
    if (fail) throw new Error(name)
    done.push(name)
    return name
  }
  const all = [queue(job('a')), queue(job('b', true)).catch((e: Error) => `failed ${e.message}`), queue(job('c'))]
  // Nothing is painted until the page has a moment, and then only one.
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(done.length, 0)
  assert.equal(moments.length, 1)
  for (let i = 0; i < 3; i++) {
    while (!moments.length) await new Promise((r) => setTimeout(r, 1))
    moments.shift()!()
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.deepEqual(await Promise.all(all), ['a', 'failed b', 'c'])
  assert.deepEqual(done, ['a', 'c'])
  assert.equal(most, 1, 'never two at once')
})
