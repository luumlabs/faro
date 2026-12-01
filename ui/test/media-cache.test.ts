/*
 * The Mac's images as object URLs (audit of 10 Nov 2026). The invariants, for any interface that shows them:
 *
 *  1. Every object URL made is revoked: after the last one showing the image lets go, or when the connection closes.
 *  2. An image on screen is never revoked under whoever still shows it.
 *  3. One download per image, however many show it; a failed one is tried again, and fails alone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MediaCache } from '../src/api/media-cache.ts'

function world(graceMs = 5) {
  const made: string[] = []
  const revoked: string[] = []
  const loads: string[] = []
  const failing = new Set<string>()
  const cache = new MediaCache(
    async (id) => {
      loads.push(id)
      if (failing.has(id)) throw new Error('Error 404')
      return new Blob([id])
    },
    { graceMs, create: () => (made.push(`blob:${made.length}`), `blob:${made.length - 1}`), revoke: (u) => void revoked.push(u) },
  )
  const wait = (ms = graceMs * 4) => new Promise((r) => setTimeout(r, ms))
  return { cache, made, revoked, loads, failing, wait }
}

test('held by two, fetched once; released only after the last one lets go', async () => {
  const w = world()
  const a = await w.cache.hold('img1')
  const b = await w.cache.hold('img1')
  assert.equal(a, b)
  assert.deepEqual(w.loads, ['img1'])
  w.cache.release('img1')
  await w.wait()
  assert.deepEqual(w.revoked, [], 'someone still shows it')
  w.cache.release('img1')
  await w.wait()
  assert.deepEqual(w.revoked, [a])
})

test('taken back within the grace (a turn drawn again): the same URL, no second download, not revoked', async () => {
  const w = world(30)
  const a = await w.cache.hold('img1')
  w.cache.release('img1')
  const again = await w.cache.hold('img1')
  await w.wait(90)
  assert.equal(again, a)
  assert.deepEqual(w.loads, ['img1'])
  assert.deepEqual(w.revoked, [])
  w.cache.release('img1')
  await w.wait(90)
  assert.deepEqual(w.revoked, [a])
  // Shown again later: a fresh download and a fresh URL, which is revoked in its turn.
  const later = await w.cache.hold('img1')
  assert.notEqual(later, a)
  w.cache.release('img1')
  await w.wait(90)
  assert.deepEqual([...w.revoked].sort(), [...w.made].sort())
})

test('closing the connection revokes everything, also what is still being fetched', async () => {
  const w = world(10_000)
  const a = await w.cache.hold('img1')
  const pending = w.cache.hold('img2')
  w.cache.clear()
  const b = await pending
  await w.wait(5)
  assert.deepEqual([...w.revoked].sort(), [a, b].sort())
  assert.deepEqual([...w.revoked].sort(), [...w.made].sort())
})

test('an image that cannot be loaded fails alone and is tried again next time', async () => {
  const w = world()
  w.failing.add('gone')
  const [ok, bad] = await Promise.all([w.cache.hold('img1'), w.cache.hold('gone').catch(() => '')])
  assert.ok(ok)
  assert.equal(bad, '')
  w.cache.release('gone') // letting go of what never arrived is harmless
  w.failing.delete('gone')
  assert.ok(await w.cache.hold('gone'))
  assert.deepEqual(w.loads, ['img1', 'gone', 'gone'])
})

test('more releases than holds never revoke what someone else holds', async () => {
  const w = world()
  await w.cache.hold('img1')
  w.cache.release('img1')
  w.cache.release('img1')
  const a = await w.cache.hold('img1')
  await w.wait()
  assert.deepEqual(w.revoked, [])
  w.cache.release('img1')
  await w.wait()
  assert.deepEqual(w.revoked, [a])
})

test('the bytes behind an address are there while it lives, and go with it: keeping a picture never fetches its own address', async () => {
  const w = world()
  const a = await w.cache.hold('img1')
  const bytes = w.cache.blob(a)
  assert.ok(bytes instanceof Blob)
  assert.equal(await bytes.text(), 'img1')
  assert.equal(w.cache.blob('blob:otra'), undefined, 'an address it did not make has none')
  w.cache.release('img1')
  await w.wait()
  assert.deepEqual(w.revoked, [a])
  assert.equal(w.cache.blob(a), undefined, 'revoked, its bytes are let go too')
  const b = await w.cache.hold('img2')
  w.cache.clear()
  await w.wait(5)
  assert.equal(w.cache.blob(b), undefined)
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  assert.match(read('../src/api/client.ts'), /mediaBlob\(url: string\): Blob \| undefined \{\s*return this\.media\.blob\(url\)/)
})

// ── This interface's wiring ──────────────────────────────────────────────────────────────────────────────────

test('pictures are released when the connection closes', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  assert.match(read('../src/api/client.ts'), /close\(\) \{[\s\S]*this\.media\.clear\(\)/)
})

test('pictures are fetched past the disk cache, so a deleted one leaves no copy', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  assert.match(read('../src/api/client.ts'), /\/api\/media\/[\s\S]{0,200}fetch\(url, \{ headers: [^\n]*, cache: 'no-store' \}\)/)
  // What older versions left in the iPhone web view's disk cache goes when the app starts.
  assert.match(read('../../mobile/ios/App/App/AppDelegate.swift'), /didFinishLaunchingWithOptions[\s\S]*WKWebsiteDataStore\.default\(\)\.removeData\(ofTypes: \[WKWebsiteDataTypeDiskCache\]/)
})

test('a picture that failed is held again once the connection comes back, once per change', async () => {
  const { retryMedia } = await import('../src/api/media-cache.ts')
  assert.equal(retryMedia(3, 3, true), false, 'still the same connection that failed')
  assert.equal(retryMedia(3, 4, false), false, 'a change to offline is no reason to retry')
  assert.equal(retryMedia(3, 5, true), true, 'online again after the failure: hold it again')
  assert.equal(retryMedia(undefined, 5, true), false, 'a picture that did not fail is left alone')
})
