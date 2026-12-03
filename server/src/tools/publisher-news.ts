import { DomUtils, parseDocument } from 'htmlparser2'
import { htmlToText } from '../services/html-text.ts'
import { rssItems } from './rss.ts'
import { safeFetch } from './netguard.ts'
import { searchDomainScope, withinDomain } from './search-domains.ts'
import { withinBudget } from './search-budget.ts'
import { requestedEcb } from './news-editions.ts'
import { isPublisherHit } from './news-original.ts'
import type { SearchHit } from './web-research.ts'

const feeds = [
  { name: 'WebKit', brand: /\bwebkit\b/i, host: 'webkit.org', url: 'https://webkit.org/feed/' },
  { name: 'Node.js', brand: /\bnode(?:\.js|js)\b/i, host: 'nodejs.org', url: 'https://nodejs.org/en/feed/blog.xml' },
  { name: 'NASA', brand: /\bnasa\b/i, host: 'nasa.gov', url: 'https://www.nasa.gov/feed/', directory: 'https://www.nasa.gov/rss-feeds/' },
  { name: 'ESA Orion', brand: /\b(?:ESA|European Space Agency|Agencia Espacial Europea)\b/, host: 'blogs.esa.int', url: 'https://blogs.esa.int/orion/feed/', subject: /\b(?:orion|artemis)\b/i },
  { name: 'W3C', brand: /\bw3c\b/i, host: 'w3.org', url: 'https://www.w3.org/news/feed/' },
  { name: 'PostgreSQL', brand: /\bpostgres(?:ql)?\b/i, host: 'postgresql.org', url: 'https://www.postgresql.org/news.rss' },
]
const noise = new Set('the for from with and latest current official recent news blog changelog note notes last month about release releases noticias ultimos ultimas sobre para con del las los una oficial versiones notas mes reciente novedades'.split(' '))
const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const equivalents: Record<string, string> = { mision: 'mission', misiones: 'mission', missions: 'mission', espacial: 'space', espaciales: 'space' }
const tokens = (s: string) => words(s).map(w => equivalents[w] ?? w)
type NewsFeed = typeof feeds[number]
type ReadFeed = (url: string, signal: AbortSignal) => Promise<string>

/** Only an explicitly named publisher may take the first reading slot away from another news outlet. */
export function requestedPublisher(hit: SearchHit, query: string): boolean {
  if (!isPublisherHit(hit) || !URL.canParse(hit.url)) return false
  const scope = searchDomainScope(query)
  const host = new URL(hit.url).hostname
  if (hit.source === 'publisher-archive' && host === 'www.ecb.europa.eu') return requestedEcb(query) || scope.domains.some(d => withinDomain(host, d))
  return feeds.some(feed => withinDomain(host, feed.host) &&
    (feed.brand.test(scope.topic) || scope.domains.some(d => withinDomain(host, d))))
}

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
  const { res, body } = await safeFetch(url, { signal, redirect: 'error', headers: { accept: 'application/rss+xml, application/xml, text/xml, text/html' } }, 1_000_000)
  if (!res.ok) throw new Error('Publisher feed unavailable')
  return body
}

// Both caches contain public publisher metadata. No search or chat text is sent to a feed.
export class PublisherNews {
  private cache = new Map<string, { until: number; rows: SearchHit[] }>()
  private directories = new Map<string, { until: number; links: Map<string, string> }>()
  private readonly read: ReadFeed
  constructor(read: ReadFeed = readFeed) { this.read = read }

  private async topicUrl(directory: string, topic: string, signal: AbortSignal) {
    let entry = this.directories.get(directory)
    if (!entry || entry.until <= Date.now()) {
      const html = await withinBudget(this.read(directory, signal), signal, '')
      if (!html || signal.aborted) return
      const links = new Map<string, string>()
      const origin = new URL(directory).origin
      for (const anchor of DomUtils.findAll(el => el.name === 'a', parseDocument(html).children)) {
        const label = words(anchor.attribs['aria-label'] || DomUtils.textContent(anchor)).join(' ')
        const href = anchor.attribs.href
        if (!href || label.length < 3 || label.length > 80 || !URL.canParse(href, directory)) continue
        const url = new URL(href, directory)
        if (url.origin === origin && !url.username && !url.password && !url.search && !url.hash && /\/feed\/?$/.test(url.pathname)) links.set(label, url.href)
        if (links.size >= 100) break
      }
      entry = { until: Date.now() + 3_600_000, links }
      if (links.size) this.directories.set(directory, entry)
    }
    const phrase = ' ' + words(topic).join(' ') + ' '
    return [...entry.links].filter(([label]) => !noise.has(label) && phrase.includes(' ' + label + ' '))
      .sort(([a], [b]) => b.length - a.length)[0]?.[1]
  }

  private async fetchRows(f: NewsFeed, url: string, signal: AbortSignal): Promise<SearchHit[]> {
    const cached = this.cache.get(url)
    if (cached && cached.until > Date.now()) return cached.rows
    const xml = await withinBudget(this.read(url, signal), signal, '')
    if (!xml || signal.aborted) return []
    const rows = headlines(f, xml)
    for (const [key, v] of this.cache) if (v.until <= Date.now()) this.cache.delete(key)
    this.cache.set(url, { until: Date.now() + 300_000, rows })
    return rows
  }

  async search(query: string, domains: string[], accept: (url: string) => boolean, signal: AbortSignal): Promise<SearchHit[]> {
    signal.throwIfAborted()
    const scope = searchDomainScope(query,domains)
    if (scope.empty) return []
    const selected = feeds.filter(f => scope.accept(f.url) && accept(f.url) &&
      ((f.brand.test(scope.topic) && (!f.subject || f.subject.test(scope.topic))) || scope.domains.some(d => withinDomain(new URL(f.url).hostname,d)))).slice(0,2)
    const topic = feeds.reduce((topic, f) => topic.replace(f.brand, ' '), scope.topic)
    const queryWords = [...new Set(tokens(topic))].filter(w => w.length >= 2 || /^\d$/.test(w))
    const terms = queryWords.filter(w => !noise.has(w))
    const results = await Promise.allSettled(selected.map(async f => {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(2200)])
      const general = this.fetchRows(f, f.url, bounded)
      const directory = f.directory
      const thematic = directory && terms.length && scope.accept(directory) && accept(directory) ?
        this.topicUrl(directory, topic, bounded).then(url => url && url !== f.url && accept(url) && scope.accept(url) ? this.fetchRows(f, url, bounded) : []) : []
      const sources = await Promise.allSettled([general, thematic])
      const rows = new Map<string, SearchHit>()
      for (const source of sources) if (source.status === 'fulfilled') for (const hit of source.value) rows.set(hit.url, hit)
      if (!rows.size && sources[0].status === 'rejected') throw sources[0].reason
      const matches = []
      for (const hit of rows.values()) {
        if (!scope.accept(hit.url) || !accept(hit.url) || Date.parse(hit.published!) > Date.now()) continue
        const title = new Set(tokens(hit.title))
        const content = new Set([...title, ...tokens(hit.snippet)])
        const coverage = terms.filter(w => content.has(w)).length
        if (terms.some(w => /^(?:\d+|i{1,3}|iv|vi{0,3}|ix|x)$/.test(w) && !content.has(w))) continue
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
