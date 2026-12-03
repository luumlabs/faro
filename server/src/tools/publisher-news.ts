import { htmlToText } from '../services/html-text.ts'
import { rssItems } from './rss.ts'
import { safeFetch } from './netguard.ts'
import { searchDomainScope, withinDomain } from './search-domains.ts'
import { withinBudget } from './search-budget.ts'
import type { SearchHit } from './web-research.ts'

const feeds = [
  { name: 'WebKit', brand: /\bwebkit\b/i, host: 'webkit.org', url: 'https://webkit.org/feed/' },
  { name: 'Node.js', brand: /\bnode(?:\.js|js)\b/i, host: 'nodejs.org', url: 'https://nodejs.org/en/feed/blog.xml' },
  { name: 'NASA', brand: /\bnasa\b/i, host: 'nasa.gov', url: 'https://www.nasa.gov/feed/' },
  { name: 'W3C', brand: /\bw3c\b/i, host: 'w3.org', url: 'https://www.w3.org/news/feed/' },
  { name: 'PostgreSQL', brand: /\bpostgres(?:ql)?\b/i, host: 'postgresql.org', url: 'https://www.postgresql.org/news.rss' },
]
const noise = new Set('the for from with and latest current official recent news blog changelog note notes last month about release releases noticias ultimos ultimas sobre para con del las los una oficial versiones notas mes reciente novedades'.split(' '))
const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
type NewsFeed = typeof feeds[number]
type ReadFeed = (url: string, signal: AbortSignal) => Promise<string>

function headlines(feed: NewsFeed, xml: string): SearchHit[] {
  const hits: SearchHit[] = []
  for (const item of rssItems(xml, 100)) {
    const title = htmlToText(item.title.slice(0, 1000)).text.trim()
    const published = Date.parse(item.pubDate)
    let url: URL
    try { url = new URL(item.link) } catch { continue }
    if (!title || !Number.isFinite(published) || url.protocol !== 'https:' || url.username || url.password || url.port ||
        (url.hostname !== feed.host && !url.hostname.endsWith('.' + feed.host))) continue
    hits.push({ title: title.slice(0, 220), url: url.href, snippet: htmlToText(item.description.slice(0, 1500)).text.slice(0, 260),
      source: 'publisher-feed', meta: feed.name, weight: 1.3, published: new Date(published).toISOString() })
  }
  return hits
}

const readFeed: ReadFeed = async (url, signal) => {
  const { res, body } = await safeFetch(url, { signal, redirect: 'error', headers: { accept: 'application/rss+xml, application/xml, text/xml' } }, 1_000_000)
  if (!res.ok) throw new Error('Publisher feed unavailable')
  return body
}

// Cache public headlines, never the person's search. Each publisher receives only a GET for its fixed feed.
export class PublisherNews {
  private cache = new Map<string, { until: number; rows: SearchHit[] }>()
  private readonly read: ReadFeed
  constructor(read: ReadFeed = readFeed) { this.read = read }

  async search(query: string, domains: string[], accept: (url: string) => boolean, signal: AbortSignal): Promise<SearchHit[]> {
    signal.throwIfAborted()
    const scope = searchDomainScope(query,domains)
    if (scope.empty) return []
    const selected = feeds.filter(f => scope.accept(f.url) && accept(f.url) &&
      (f.brand.test(scope.topic) || scope.domains.some(d => withinDomain(new URL(f.url).hostname,d)))).slice(0,2)
    const results = await Promise.allSettled(selected.map(async f => {
      const queryWords = [...new Set(words(scope.topic.replace(f.brand, '')))].filter(w => w.length >= 2)
      const terms = queryWords.filter(w => !noise.has(w))
      let entry = this.cache.get(f.url)
      if (!entry || entry.until <= Date.now()) {
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(2200)])
        const xml = await withinBudget(this.read(f.url, bounded), bounded, '')
        if (!xml) return []
        entry = { until: Date.now() + 300_000, rows: headlines(f, xml) }
        this.cache.set(f.url, entry)
      }
      const matches = []
      for (const hit of entry.rows) {
        if (!scope.accept(hit.url) || !accept(hit.url) || Date.parse(hit.published!) > Date.now()) continue
        const title = new Set(words(hit.title))
        const tokens = new Set([...title, ...words(hit.snippet)])
        const coverage = terms.filter(w => tokens.has(w)).length
        if (coverage < Math.ceil(terms.length * 2 / 3)) continue
        matches.push({ hit, score: coverage + queryWords.filter(w => title.has(w)).length })
      }
      return matches.sort((a, b) => b.score - a.score || Date.parse(b.hit.published!) - Date.parse(a.hit.published!)).slice(0, 6).map(m => m.hit)
    }))
    signal.throwIfAborted()
    const hits = results.flatMap(r => r.status === 'fulfilled' ? r.value : [])
    const failure = results.find(r => r.status === 'rejected')
    if (!hits.length && failure) throw failure.reason
    return hits
  }
}

export const publisherNews = new PublisherNews()
