import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  coversLocalSwift,
  isLocalSwiftUrl,
  localSwiftSource,
  readLocalSwift,
  searchLocalSwift,
} from '../src/tools/swift-local.ts'

const base = 'https://docs.swift.org/6.4/documentation/the-swift-programming-language'
const any = () => true

test('cold offline lookup locates separate published sections of the stable Swift book and reads attributable prose', (t) => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    throw Error('offline')
  })
  for (const q of ['Swift actors isolation documentation', 'Swift aislamiento de actores']) {
    const hits = searchLocalSwift(q, any)
    const actors = hits.find((hit) => hit.url === base + '/concurrency#Actors')
    const isolation = hits.find((hit) => hit.url === base + '/concurrency#Isolation')
    assert.ok(actors && isolation)
    assert.equal(actors.source, localSwiftSource)
    assert.match(actors.meta ?? '', /6\.4.*local/)
    const read = readLocalSwift(actors.url, q, 1400)
    assert.equal(read?.url, actors.url)
    assert.match(read?.title ?? '', /6\.4.*local/)
    assert.match(read?.excerpt ?? '', /only one task to access their mutable state at a time/)
    assert.match(readLocalSwift(isolation.url, q, 2000)?.excerpt ?? '', /data isolation/)
  }
  for (const q of ['Swift protocolos y tipos asociados', 'How do Swift protocols define associated types?']) {
    const [hit] = searchLocalSwift(q, any, 1)
    assert.equal(hit?.url, base + '/generics#Associated-Types')
    assert.match(readLocalSwift(hit!.url, q, 1350)?.excerpt ?? '', /associatedtype/)
  }
  const [arc] = searchLocalSwift('Referencias débiles en Swift', any, 1)
  assert.equal(arc?.url, base + '/automaticreferencecounting#Weak-References')
  assert.ok(readLocalSwift(arc!.url, 'Swift weak references', 360)!.excerpt.length <= 360)
  assert.equal(requests, 0)
})

test('subject, release, exact published URL and caller scope guard every lookup', () => {
  const q = 'Swift 6.4 actors',
    url = base + '/concurrency#Actors'
  assert.ok(isLocalSwiftUrl(url))
  for (const wrong of [
    url.toLowerCase(),
    url + '?tracking=1',
    url.replace('/6.4/', '/latest/'),
    url.replace('docs.swift.org', 'example.org'),
    base + '/concurrency',
    base + '/concurrency#Invented-Heading',
    base + '/fake#Actors',
    url.replace('https:', 'http:'),
  ]) {
    assert.equal(isLocalSwiftUrl(wrong), false)
    assert.equal(readLocalSwift(wrong, q, 1000), undefined)
  }
  assert.deepEqual(
    searchLocalSwift(q, () => false),
    [],
  )
  assert.deepEqual(
    searchLocalSwift(q, (u) => u === url).map((h) => h.url),
    [url],
  )
  for (const text of [
    'Swift 5.9 actors',
    'Swift version 5 actors',
    'Swift actors in v5',
    'Swift 6.4.3 actor isolation',
    'Swift 6.4 beta actors',
    'latest Swift actors',
    'Python actor isolation',
    'Swift parrot habitat',
    'Taylor Swift protocols',
    'SWIFT banking protocol',
    'Swift lentil soup',
    'Swift language documentation',
  ]) {
    assert.deepEqual(searchLocalSwift(text, any), [], text)
  }
  assert.equal(readLocalSwift(url, 'Swift 5.9 actors', 600), undefined)
  assert.equal(readLocalSwift(url, 'Swift 6.4 beta actors', 600), undefined)
  assert.equal(readLocalSwift(url, q, 0), undefined)
  assert.deepEqual(searchLocalSwift(q, any, 0), [])
})

test('auditable UTF-8 snapshot only contains pinned public section metadata and bounded prose', async () => {
  const bytes = await readFile(new URL('../src/tools/data/swift-book-6.4.json', import.meta.url))
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '8c19228176452c2d9f0fa97160440fd892732befae4d07470cc5062fafc29d26',
  )
  const book = JSON.parse(bytes.toString())
  assert.equal(book.revision, '0e8aa8c0fb7651714aaafa2c63a974d25244133e')
  assert.equal(book.base, base)
  assert.deepEqual(Object.keys(book).sort(), ['base', 'chapters', 'edition', 'revision'])
  assert.equal(book.chapters.length, 9)
  const urls = new Set<string>()
  for (const chapter of book.chapters) {
    assert.deepEqual(Object.keys(chapter).sort(), ['sections', 'slug', 'title'])
    for (const section of chapter.sections) {
      assert.deepEqual(Object.keys(section).sort(), ['anchor', 'heading', 'text'])
      const url = base + '/' + chapter.slug + '#' + section.anchor
      assert.ok(isLocalSwiftUrl(url) && !urls.has(url))
      urls.add(url)
      assert.ok(section.text.length >= 100 && section.text.length <= 2300)
      assert.doesNotMatch(
        section.text,
        /https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\/(?:Users|home)\/|-----BEGIN |Authorization:\s|\b\d[\d ()-]{7,}\d\b/i,
      )
    }
  }
  assert.equal(urls.size, 107)
})

test('local completion applies only to the requested concepts covered by these specific sections', () => {
  const q = 'Find the official Swift documentation about actors and isolation.'
  const hits = searchLocalSwift(q, any)
  assert.ok(coversLocalSwift(q, hits))
  assert.ok(coversLocalSwift('site:docs.swift.org Swift actores y aislamiento', hits))
  for (const request of [
    'Swift actor isolation compared to Java',
    'Swift actor isolation and C++',
    'Swift 6.3 actor isolation',
    'Swift actor isolation on Reddit',
    'Current Swift actor isolation documentation',
    'Swift actors and an external benchmark',
    'Swift actors and dragonfruit',
    'site:example.org Swift actor isolation',
    'Swift actor isolation and weak reference cycles',
  ]) {
    assert.equal(coversLocalSwift(request, hits), false, request)
  }
  assert.equal(
    coversLocalSwift(
      q,
      hits.map((hit) => ({ ...hit, source: 'unverified' })),
    ),
    false,
  )
  assert.equal(coversLocalSwift(q, []), false)
})

for (const q of [
  'Swift and Go actor isolation documentation',
  'Swift y Go, documentación de aislamiento de actores',
  'Swift and C++ actor isolation documentation',
  'Documentación de aislamiento de actores de Swift y C#',
  'Swift and C actor isolation documentation',
  'Swift actor isolation and Qt documentation',
  'Swift y R, documentación de aislamiento de actores',
  'Swift actor isolation and CI documentation',
  'Swift actor isolation and H2 documentation',
  'Documentación de Swift sobre actor2 y aislamiento',
  'Swift actor isolation and DB2 documentation',
  'Cross-check Swift actor isolation against two independent sources',
  'Contrasta la documentación de Swift sobre aislamiento de actores con otras fuentes',
]) {
  test('a language reference is partial evidence for ' + q, () => {
    const hits = searchLocalSwift(q, any)
    assert.ok(hits.length, 'there is still a local source for the Swift part')
    assert.equal(coversLocalSwift(q, hits), false, 'the question needs a second source')
  })
}

for (const q of [
  'Swift actor isolation documentation in 2020',
  'Documentación de Swift sobre actores en 2022',
  'Swift 5.9. Actor isolation documentation',
  'Current Swift actor isolation documentation',
  'Documentación vigente de Swift sobre actores',
  'Swift actor isolation documentation on Android',
  'Manual de iPadOS para el aislamiento de actores de Swift',
]) {
  test('the language edition cannot attest a different time or platform for ' + q, () => {
    const url = base + '/concurrency#Actors'
    assert.deepEqual(searchLocalSwift(q, any), [])
    assert.equal(coversLocalSwift(q, searchLocalSwift('Swift actors', any)), false)
    assert.equal(readLocalSwift(url, q, 500), undefined)
  })
}

for (const q of [
  'How does Swift actor isolation work according to the official documentation?',
  '¿Cómo funciona el aislamiento de actores en Swift según la documentación oficial?',
  'Could you explain Swift actors and isolation according to the official documentation?',
  '¿Qué dice la documentación oficial de Swift sobre los protocolos y sus tipos asociados?',
  'What does the official Swift documentation say about protocols and associated types?',
  'Documentación oficial de Swift 6.4 sobre actores y aislamiento',
]) {
  test('offline evidence covers the natural language question ' + q, () => {
    assert.ok(coversLocalSwift(q, searchLocalSwift(q, any)))
  })
}
