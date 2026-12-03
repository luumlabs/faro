import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PublisherNews } from '../src/tools/publisher-news.ts'

const feed = (rows: string[]) => '<rss version="2.0"><channel>' + rows.join('') + '</channel></rss>'
const item = (title: string, url: string, date = '2025-11-24T12:00:00Z') => '<item><title>' + title + '</title><link>' + url +
  '</link><description><![CDATA[<p>Release notes and checks</p>]]></description><pubDate>' + date + '</pubDate></item>'
const all = () => true
const signal = () => AbortSignal.timeout(2000)

test('publisher search uses only its fixed feed, cross-checks links, topic and dates, and reuses public metadata', async () => {
  const calls: string[] = []
  const news = new PublisherNews(async url => {
    calls.push(url)
    return feed([
      item('LTS &amp; maintenance', 'https://nodejs.org/news/good'),
      item('LTS next', 'https://nodejs.org/release/future', '2300-01-01T00:00:00Z'),
      item('LTS advert', 'https://unrelated.example/news'),
      item('LTS author', 'https://private@nodejs.org/x'),
      item('Community meetup', 'https://nodejs.org/events/meetup'),
    ])
  })
  assert.deepEqual((await news.search('Node.js LTS release', [], all, signal())).map(h => [h.url, h.title]), [['https://nodejs.org/news/good', 'LTS & maintenance']])
  assert.deepEqual(await news.search('Node.js underwater habitat', [], all, signal()), [])
  assert.deepEqual(await news.search('unrelated news', [], all, signal()), [])
  assert.deepEqual(await news.search('WebKit news', [], () => false, signal()), [])
  assert.deepEqual(calls, ['https://nodejs.org/en/feed/blog.xml'])
})

test('a stalled publisher cannot hold up other results or install an invalid cache entry', async () => {
  let attempts = 0
  const news = new PublisherNews(async () => {
    if (++attempts === 1) return new Promise<string>(() => {})
    if (attempts === 2) return '<html>temporarily unavailable</html>'
    return feed([item('Accessibility guidelines', 'https://www.w3.org/news/guidelines')])
  })
  await assert.rejects(news.search('W3C guidelines', [], all, AbortSignal.timeout(15)), { name: 'TimeoutError' })
  await assert.rejects(news.search('W3C guidelines', [], all, signal()), /RSS/)
  assert.equal((await news.search('W3C guidelines', [], all, signal())).length, 1)
})

test('CDATA, comments and nested fields in a description cannot supply a headline, link or date', async () => {
  const counterfeit = '<title>LTS release</title><link>https://nodejs.org/misleading</link><pubDate>2026-01-01</pubDate>'
  const xml = feed(['<item><description><![CDATA[' + counterfeit + ']]></description><!--' + counterfeit +
    '--><extra>' + counterfeit + '</extra><title>Workshop meetup</title><link>https://nodejs.org/meetup</link><pubDate>1970-01-01</pubDate></item>'])
  const news = new PublisherNews(async () => xml)
  const rows = await news.search('Node.js', [], all, signal())
  assert.deepEqual(rows.map(h => [h.title, h.url, h.published]), [['Workshop meetup', 'https://nodejs.org/meetup', '1970-01-01T00:00:00.000Z']])
})
