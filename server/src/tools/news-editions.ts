import { DomUtils, parseDocument } from 'htmlparser2'
import { safeFetch } from './netguard.ts'
import { searchDomainScope, withinDomain } from './search-domains.ts'
import { withinBudget } from './search-budget.ts'
import type { SearchHit } from './web-research.ts'

const months = ['january|enero', 'february|febrero', 'march|marzo', 'april|abril', 'may|mayo', 'june|junio',
  'july|julio', 'august|agosto', 'september|septiembre|setiembre', 'october|octubre', 'november|noviembre', 'december|diciembre']
const monthNames = months.join('|')
const dayFirst = new RegExp('\\b(\\d{1,2})(?: de)? (' + monthNames + ')(?: de)? (\\d{4})\\b', 'g')
const monthFirst = new RegExp('\\b(' + monthNames + ') (\\d{1,2})(?:st|nd|rd|th)?[,]? (\\d{4})\\b', 'g')

const monthAndYear = new RegExp('\\b(' + monthNames + ')(?: de)? (\\d{4})\\b', 'gi')
export function monthMentions(query: string) {
  return Array.from(query.matchAll(monthAndYear), match => {
    const index = months.findIndex(pair => pair.split('|').includes(match[1].toLowerCase())) + 1
    return { start: match.index!, end: match.index! + match[0].length, month: match[2] + '-' + String(index).padStart(2, '0') }
  })
}

/** A date mentioned in a question is a ranking hint. An event may be reported on other days. */
export function mentionedNewsDays(query: string): Set<string> {
  const dates = new Set<string>()
  const add = (year: string, month: number, day: string) => {
    const date = year + '-' + String(month).padStart(2, '0') + '-' + day.padStart(2, '0')
    const instant = Date.parse(date + 'T00:00:00Z')
    if (Number.isFinite(instant) && new Date(instant).toISOString().startsWith(date)) dates.add(date)
  }
  const text = query.toLowerCase().replace(/\s+/g, ' ')
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(m[1], Number(m[2]), m[3])
  const month = (word: string) => months.findIndex(pair => pair.split('|').includes(word)) + 1
  for (const m of text.matchAll(dayFirst)) add(m[3], month(m[2]), m[1])
  for (const m of text.matchAll(monthFirst)) add(m[3], month(m[1]), m[2])
  return dates
}

export function explicitNewsDay(query: string): string | undefined {
  const dates = mentionedNewsDays(query)
  return dates.size === 1 ? [...dates][0] : undefined
}

const ignoreTopic = new Set(('the of for and with about date dates news on when what which where ' +
  'los del las una fecha fechas noticia noticias el con que por para sobre cuando como ' + months.join('|').replaceAll('|', ' ')).split(' '))
const topicWords = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}]{3,}/gu) ?? []

/** A later story naming both the event and day can be a better source than an unrelated story published that day. */
export function newsEditionRank(query: string, day: string) {
  const terms = new Set(topicWords(query).filter(w => !ignoreTopic.has(w)))
  return (title: string, snippet: string, published?: string) => {
    const text = (title + ' ' + snippet).slice(0, 900)
    const matches = new Set(topicWords(text).filter(w => terms.has(w))).size
    if (!matches) return 0
    const mentionsDay = mentionedNewsDays(text).has(day)
    const stamped = published && Number.isFinite(Date.parse(published)) && new Date(published).toISOString().startsWith(day)
    return Math.min(matches, 3) + (mentionsDay ? 1.5 : stamped ? 1 : 0)
  }
}

/** When an exact primary edition is available, prefer secondary readings tied to the same event.
 * Unstamped stories, nearby coverage and retrospective or advance reports still get a reading slot. */
export function relatedNewsEdition(hit: SearchHit, day: string): boolean {
  if (!hit.published) return true
  const published = Date.parse(hit.published)
  if (!Number.isFinite(published) || Math.abs(published - Date.parse(day)) <= 7 * 86_400_000) return true
  const text = hit.title + ' ' + hit.snippet
  if (mentionedNewsDays(text).has(day) || monthMentions(text).some(m => m.month === day.slice(0, 7))) return true
  // A retrospective may name the day without repeating its year.
  const names = months[Number(day.slice(5, 7)) - 1]!
  const n = Number(day.slice(8))
  const shortDay = new RegExp('\\b(?:' + n + '(?: de)? (?:' + names + ')|(?:' + names + ') ' + n + '(?:st|nd|rd|th)?)\\b', 'i')
  // Remove explicit dates before the yearless check, so January 30, 2026 cannot stand for January 30, 2025.
  const undatedText = text.toLowerCase().replace(dayFirst, ' ').replace(monthFirst, ' ')
  if (shortDay.test(undatedText)) return true
  return /\b(?:retrospectiv[aeo]s?|anniversary|aniversario|recuerda|recordando|ahead of|revisits?|one year (?:on|later)|un a[ñn]o (?:despu[eé]s|antes)|looking back|flashback|repercusiones)\b/i.test(text)
}

/** Preserve a report written later when its evidence connects it to the event. */
export function newsCardsForDay(hits: SearchHit[], readings: {url: string; requestedUrl?: string}[], day?: string) {
  if (!day) return hits
  const read = new Set(readings.flatMap(p => [p.url, p.requestedUrl]))
  const archive = hits.some(hit => hit.source === 'publisher-archive' && hit.published === day && read.has(hit.url))
  const note = 'relación con la fecha solicitada sin confirmar'
  return hits.flatMap(hit => {
    if (hit.published?.startsWith(day) || read.has(hit.url) || mentionedNewsDays(hit.title + ' ' + hit.snippet).has(day)) return [hit]
    if (archive) return []
    if (hit.meta?.includes(note)) return [hit]
    return [{ ...hit, meta: [hit.meta, note].filter(Boolean).join(' · ') }]
  })
}

const ecbHost = 'www.ecb.europa.eu'
const ecb = /\b(?:ECB|BCE|European Central Bank|Banco Central Europeo)\b/i
const rates = /\b(?:monetary policy|policy rates?|interest rates?|deposit facility|pol[ií]tica monetaria|tipos? de inter[eé]s|tasas? de inter[eé]s|facilidad de dep[oó]sito)\b/i
export const requestedEcb = (query: string) => ecb.test(query) && rates.test(query)

const getArchive = async (url: string, signal: AbortSignal) => {
  const { res, body } = await safeFetch(url, { signal, redirect: 'error', headers: { accept: 'text/html' } }, 650_000)
  return res.ok && res.headers.get('content-type')?.includes('html') ? body : ''
}

/** A fixed yearly publication archive lists the decision and its translations together under the date. */
export async function searchEcbDecisions(query: string, lang: 'es' | 'en', domains: string[], accept: (url: string) => boolean,
  signal: AbortSignal, read = getArchive): Promise<SearchHit[]> {
  const day = explicitNewsDay(query)
  if (!day || day > new Date().toISOString().slice(0, 10) || !rates.test(query)) return []
  const scope = searchDomainScope(query, domains)
  if (!ecb.test(scope.topic) && !scope.domains.some(d => withinDomain(ecbHost, d))) return []
  const year = day.slice(0, 4)
  if (year < '1999') return []
  const origin = 'https://' + ecbHost
  const archive = origin + '/press/govcdec/mopo/' + year + '/html/index_include.en.html'
  if (!scope.accept(archive) || !accept(archive)) return []
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(2400)])
  const html = await withinBudget(read(archive, bounded), bounded, '')
  if (!html || bounded.aborted) return []
  const dates = DomUtils.findAll(el => el.name === 'dt' && el.attribs.isodate === day, parseDocument(html).children)
  const hits: SearchHit[] = []
  for (const dt of dates) {
    const row = DomUtils.nextElementSibling(dt)
    if (row?.name !== 'dd') continue
    const heading = DomUtils.findOne(el => el.attribs.class?.split(/\s+/).includes('title') ?? false, row.children)
    const anchor = heading && DomUtils.findOne(el => el.name === 'a', heading.children)
    if (!anchor || DomUtils.textContent(anchor).trim().toLowerCase() !== 'monetary policy decisions') continue
    const editorial = (href?: string) => {
      if (!href || !URL.canParse(href, archive)) return
      const url = new URL(href, archive)
      if (url.origin === origin && !url.username && !url.password && !url.search && !url.hash &&
          url.pathname.startsWith('/press/pr/date/' + year + '/html/') && url.pathname.endsWith('.html') &&
          scope.accept(url.href) && accept(url.href)) return url
    }
    const en = editorial(anchor.attribs.href)
    if (!en || !en.pathname.endsWith('.en.html')) continue
    const alt = lang === 'es' && DomUtils.findOne(el => el.name === 'a' && el.attribs.lang === 'es', row.children)
    const translation = alt ? editorial(alt.attribs.href) : undefined
    const spanish = translation && translation.pathname === en.pathname.replace(/\.en\.html$/, '.es.html')
    hits.push({ title: spanish ? 'Decisiones de política monetaria' : 'Monetary policy decisions', url: spanish ? translation.href : en.href,
      snippet: '', source: 'publisher-archive', meta: 'BCE · archivo de decisiones', published: day, weight: 1.4 })
  }
  return hits
}
