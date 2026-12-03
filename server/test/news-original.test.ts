import assert from 'node:assert/strict'
import { test } from 'node:test'
import { editorialLookup, resolveNewsOriginal } from '../src/tools/news-original.ts'
import { rssItems } from '../src/tools/rss.ts'
import { fuseAndRank, googleNewsSearch, type SearchHit } from '../src/tools/web-research.ts'

const allow = () => true
const name = 'NASA (.gov)'
const press = editorialLookup('https://www.nasa.gov', allow)!
const title = 'Two orbiters complete their first joint test'
const original = 'https://www.nasa.gov/releases/joint-test/'
const indexed: SearchHit = { title: title + ' - ' + name, url: 'https://news.google.com/rss/articles/one',
  snippet: 'Fuente: ' + name, source: 'google-news', published: '2025-02-28T11:00:00Z' }
function record(url = original, headline = title, date = '2025-02-28T05:00:00') {
  return { title: headline, url, subtype: 'press-release', _embedded: { self: [{ link: url, date, title: {rendered: headline},
    excerpt: {rendered: '<p>Telemetry confirmed both instruments worked.</p>', protected: false} }] } }
}
const resolve = (rows: unknown[], accept = allow) => resolveNewsOriginal(indexed, name, press, accept, undefined, async () => rows)

test('RSS attribution accepts a source URL only from the direct source, checks its site and the requested scope', () => {
  const item = rssItems('<rss><channel><item><extra><source url="https://fake.example">NASA</source></extra>' +
    '<source url="https://www.nasa.gov">NASA (.gov)</source><source url="https://fake.example">Impostor</source></item></channel></rss>', 1)[0]
  assert.equal(item.source, name)
  assert.equal(item.sourceUrl, 'https://www.nasa.gov')
  for (const source of ['https://fake.example', 'https://www.nasa.gov.example', 'https://x@www.nasa.gov',
    'https://www.nasa.gov/untrusted', 'https://www.nasa.gov/?x=1', 'http://www.nasa.gov', 'not an address']) {
    assert.equal(editorialLookup(source, allow), undefined)
  }
  assert.equal(editorialLookup(item.sourceUrl, () => false), undefined)
})

test('resolves by full headline, origin and edition; sends only the public title and returns the publisher’s own excerpt', async () => {
  const result = await resolveNewsOriginal(indexed, name, press, allow, undefined, async url => {
    assert.equal(new URL(url).searchParams.get('search'), title)
    return [record(original + 'update', title + ' update'), record()]
  })
  assert.equal(result.url, original)
  assert.equal(result.title, title)
  assert.equal(result.published, indexed.published)
  assert.equal(result.snippet, 'Telemetry confirmed both instruments worked.')
  assert.equal(result.source, 'publisher-index')
  for (const rows of [[record(original, title, '2025-03-01T05:00:00')], [record('https://other.example/x')], [record(), record(original + 'another')],
    [record(original, title.toLowerCase() + ' update')], [record(), record(), record(), record(), record()], [{...record(), _embedded: undefined}]]) {
    assert.deepEqual(await resolve(rows), indexed)
  }
  assert.deepEqual(await resolve([record()], () => false), indexed)
  assert.deepEqual(await resolveNewsOriginal(indexed, name, press, allow, undefined, async () => { throw new Error('HTTP 403') }), indexed)
})

test('the explicitly requested editor gets one slot even when indexes repeat another outlet', () => {
  const verified = { ...indexed, source: 'publisher-index', url: original }
  const story = { ...indexed, source: 'bing-news', url: 'https://wire.example/story' }
  const lists = [[story], [{...story, source: 'another-index'}], [verified]]
  const top = (query: string) => fuseAndRank(lists, {query, maxResults: 1, preferNewsPublisher: true})[0].url
  assert.equal(top('NASA two orbiters'), original)
  assert.equal(top('two orbiters'), story.url)
})

test('editor identity, UTC dates at midnight, and ownership of a canonical row survive fusion', async () => {
  const row = record(original, title, '2025-02-27T20:30:00')
  Object.assign(row._embedded.self[0], {date_gmt: '2025-02-28T01:30:00'})
  const result = await resolve([row])
  assert.equal(result.published, '2025-02-28T01:30:00.000Z')
  const unrelated = { ...indexed, source: 'duckduckgo', url: original, title: 'Another headline', snippet: 'secondary '.repeat(40) }
  for (const lists of [[[unrelated], [result]], [[result], [unrelated]]]) {
    assert.deepEqual(fuseAndRank(lists, {query: 'two orbiters', maxResults: 3}), [result])
  }
  const wrongName = 'Another publication'
  const wrongLabel = { ...indexed, title: title + ' - ' + wrongName }
  assert.equal(await resolveNewsOriginal(wrongLabel, wrongName, press, allow, undefined, async () => [row]), wrongLabel)
})

test('the index returns both available headlines while the optional publisher lookup is pending', async t => {
  const second = 'https://news.google.com/rss/articles/second'
  const item = (url: string, label: string, source: string, root: string) =>
    '<item><title>' + label + '</title><link>' + url + '</link><source url="' + root + '">' + source +
    '</source><pubDate>Fri, 28 Feb 2025 11:00:00 GMT</pubDate></item>'
  const xml = '<rss version="2.0"><channel>' + item(indexed.url, indexed.title, name, 'https://www.nasa.gov') +
    item(second, 'Local telescope completes its first test', 'Local Desk', 'https://local.example') + '</channel></rss>'
  t.mock.method(globalThis, 'fetch', async () => new Response(xml, { headers: { 'content-type': 'application/rss+xml' } }))
  const waiting = Promise.withResolvers<void>()
  const requested: string[] = []
  try {
    const hits = await googleNewsSearch('orbiter', 'any', 'en', 6, undefined, allow, [], async hit => {
      requested.push(hit.url)
      await waiting.promise
    })
    assert.deepEqual(requested, [indexed.url])
    assert.deepEqual(hits.map(hit => [hit.url, hit.source]), [[indexed.url, 'google-news'], [second, 'google-news']])
  } finally {
    waiting.resolve()
  }
})
