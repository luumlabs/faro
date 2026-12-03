import { htmlToText } from '../services/html-text.ts'
import { safeFetch } from './netguard.ts'
import { withinBudget } from './search-budget.ts'
import type { SearchHit } from './web-research.ts'

// Only verified, public publisher APIs. An RSS item cannot supply its own endpoint.
const nasa = { name: 'NASA', label: /^(?:NASA(?: \(\.gov\))?|National Aeronautics and Space Administration)$/i, endpoint: 'https://www.nasa.gov/wp-json/wp/v2/search' }
const publishers = new Map([['https://www.nasa.gov', nasa], ['https://nasa.gov', nasa]])
const clean = (text: string) => htmlToText(text).text.replace(/\s+/g, ' ').trim()
const titleKey = (text: string) => clean(text).normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'")
export const isPublisherHit = (hit: SearchHit) => ['publisher-index', 'publisher-feed', 'publisher-archive'].includes(hit.source)

export function editorialPageMatches(hit: SearchHit, title: string, body: string) {
  const name = hit.meta?.split(' · ')[0] ?? ''
  const page = titleKey(title)
  const expected = titleKey(hit.title)
  const suffix = /^(.*) (?:[-–—|]) (.+)$/u.exec(page)
  if (page !== expected && !(suffix && suffix[1] === expected && suffix[2] === titleKey(name))) return false
  // Some publishers return their subscriber gate with HTTP 200 and keep the article's original title.
  const text = body.slice(0, 1200)
  return !/(?:subscribe|sign in|log in) to (?:continue reading|read (?:the |this |full )?(?:article|story))|(?:suscr[ií]bete|inicia sesi[oó]n) para (?:seguir|continuar) leyendo/i.test(text)
}

const readIndex = async (url: string, signal: AbortSignal) => {
  const { res, body } = await safeFetch(url, { signal, redirect: 'error', headers: { accept: 'application/json' } }, 200_000)
  return res.ok && res.headers.get('content-type')?.includes('json') ? JSON.parse(body) : undefined
}

export function editorialLookup(source: string, accept: (url: string) => boolean) {
  if (!URL.canParse(source)) return
  const url = new URL(source)
  const publisher = publishers.get(url.origin)
  if (!publisher || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !accept(publisher.endpoint)) return
  return publisher
}

// Send the publicly indexed headline. The person's query, chat and credentials never enter this request.
export async function resolveNewsOriginal(hit: SearchHit, sourceName: string, publisher: NonNullable<ReturnType<typeof editorialLookup>>,
  accept: (url: string) => boolean, signal?: AbortSignal, read = readIndex): Promise<SearchHit> {
  const suffix = ' - ' + sourceName
  const title = hit.title.endsWith(suffix) ? hit.title.slice(0, -suffix.length) : hit.title
  if (!hit.published || !publisher.label.test(sourceName) || title.length < 20 || title.split(/\s+/u).length < 4) return hit
  const api = new URL(publisher.endpoint)
  api.search = new URLSearchParams({ search: title, per_page: '5', _embed: 'self', _fields: 'title,url,subtype,_links.self,_embedded.self' }).toString()
  const timeout = AbortSignal.timeout(2200)
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const data: unknown = await withinBudget(read(api.href, bounded), bounded, undefined)
    if (!Array.isArray(data) || data.length >= 5) return hit
    const matches = new Map<string, SearchHit>()
    for (const row of data) {
      const post = row?._embedded?.self?.[0]
      if (typeof row?.title !== 'string' || titleKey(row.title) !== titleKey(title) || typeof row.url !== 'string' ||
          !URL.canParse(row.url) || post?.link !== row.url || typeof post?.title?.rendered !== 'string' ||
          titleKey(post.title.rendered) !== titleKey(title) || row.subtype === 'attachment' || post.excerpt?.protected) continue
      const url = new URL(row.url)
      if (url.origin !== api.origin || url.pathname === '/' || url.username || url.password || !accept(url.href)) continue
      // WordPress sometimes embeds only local time. Use a publisher UTC timestamp when provided.
      const wpTime = typeof post.date_gmt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(post.date_gmt) ? post.date_gmt + 'Z' : undefined
      const metadata = post.parsely?.meta?.datePublished
      const utc = wpTime || (typeof metadata === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(metadata) ? metadata : undefined)
      const instant = utc ? Date.parse(utc) : NaN
      const date = Number.isFinite(instant) ? new Date(instant).toISOString() : undefined
      const day = date?.slice(0, 10) ?? (/^\d{4}-\d{2}-\d{2}T/.test(post.date) ? post.date.slice(0, 10) : undefined)
      if (!day || day !== hit.published.slice(0, 10) || (date && instant > Date.now())) continue
      const snippet = typeof post.excerpt?.rendered === 'string' ? clean(post.excerpt.rendered.slice(0, 3000)).slice(0, 300) : ''
      matches.set(url.href, { title: clean(row.title), url: url.href, snippet, published: date ?? hit.published, source: 'publisher-index',
        weight: 1.6, meta: publisher.name + ' · ficha del editor' + (date ? '' : ' · hora del índice') })
    }
    if (matches.size === 1) return [...matches.values()][0]!
  } catch { /* A publisher can decline the lookup. The original index row still has its attribution. */ }
  return hit
}
