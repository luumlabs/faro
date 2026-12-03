import { DomUtils, parseDocument } from 'htmlparser2'
import { searchDomainScope, withinDomain } from './search-domains.ts'
import { withinBudget } from './search-budget.ts'
import { articleHeaders, safeFetch } from './netguard.ts'
import { monthMentions } from './news-editions.ts'
import type { SearchHit } from './web-research.ts'

const preliminary = /\b(?:preliminary|provisional|preliminar(?:es)?)\b/i
const final = /\b(?:final(?:es)?|definitiv[oa]s?)\b/i
const qualifier = /^(?:(?:the|in|of|for|from|del?|la|el|en|estimates?|figures|revision|revisi[oó]n|estimaci[oó]n|datos|results|resultados)\s*){0,3}$/i
type Stage = 'preliminary' | 'final'
export interface RevisionEdition { stage: Stage; month: string; search: string }
export interface RevisionComparison { editions: RevisionEdition[]; references: string[] }

export function revisionComparison(query: string): RevisionComparison | undefined {
  if (/\b(?:before|after|when):/i.test(query)) return
  const months = monthMentions(query)
  if (months.length < 2) return
  let topic = query
  for (const m of months.toReversed()) topic = topic.slice(0, m.start) + ' ' + topic.slice(m.end)
  topic = topic.replace(preliminary, ' ').replace(final, ' ').replace(/\b(?:versus|vs\.?|compared (?:with|to)|frente a|comparad[oa] con)\b/gi, ' ')
  topic = [...new Set(topic.trim().split(/\s+/))].join(' ')
  const editions: RevisionEdition[] = []
  for (const [stage, pattern] of [['preliminary', preliminary], ['final', final]] as const) {
    const label = Array.from(query.matchAll(new RegExp(pattern.source, 'gi')))
    if (label.length !== 1) return
    const start = label[0].index!, end = start + label[0][0].length
    const choices = months.flatMap(m => {
      const between = m.end <= start ? query.slice(m.end, start) : query.slice(end, m.start)
      return qualifier.test(between.trim()) ? [{ ...m, distance: between.length }] : []
    }).sort((a, b) => a.distance - b.distance)
    if (!choices.length || (choices.length > 1 && choices[0].distance === choices[1].distance)) return
    const period = choices[0].month
    const first = new Date(period + '-01T00:00:00Z')
    const after = new Date(first.getTime() - 86_400_000).toISOString().slice(0, 10)
    const before = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
    editions.push({stage, month: period, search: topic + ' ' + label[0][0] + ' after:' + after + ' before:' + before})
  }
  if (editions[0].month >= editions[1].month) return
  const references = months.filter(m => !editions.some(e => e.month === m.month))
  // These dates identify what was measured and must remain in both period-specific searches.
  const measured = [...new Set(references.map(m => query.slice(m.start, m.end)))].join(' ')
  if (measured) for (const e of editions) e.search = measured + ' ' + e.search
  return { editions, references: [...new Set(references.map(m => m.month))] }
}

export function revisionCoverage(months: string[], hits: SearchHit[], readings: {verifiedForDay?: string}[]): string[] {
  return months.map((month, index) => {
    const read = readings.some(p => p.verifiedForDay?.startsWith(month))
    const indexed = hits.some(hit => hit.published?.startsWith(month))
    const evidence = read ? 'pasaje recuperado' : indexed ? 'sólo ficha' : 'sin evidencia'
    return (index === 0 ? 'Estimación preliminar' : 'Revisión definitiva') + ' · ' + month + ' · ' + evidence
  })
}

export function newsCardsForMonths(hits: SearchHit[], readings: {url: string; requestedUrl?: string; verifiedForDay?: string}[], periods?: string[]) {
  if (!periods?.length) return hits
  const covered = new Set(readings.flatMap(r => r.verifiedForDay ? [r.verifiedForDay.slice(0, 7)] : []))
  const complete = periods.every(month => covered.has(month))
  const note = 'edición solicitada sin confirmar'
  return hits.flatMap(hit => {
    if (periods.includes(hit.published?.slice(0, 7) ?? '') || readings.some(r => r.url === hit.url || r.requestedUrl === hit.url)) return [hit]
    if (complete) return []
    return [hit.meta?.includes(note) ? hit : { ...hit, meta: [hit.meta, note].filter(Boolean).join(' · ') }]
  })
}

const bls = /\b(?:BLS|Bureau of Labor Statistics|Oficina de Estad[ií]sticas Laborales)\b/i
export function comparesPayroll(query: string) {
  return /\b(?:payroll|employment|nonfarm|n[oó]minas?|empleo)\b/i.test(query) && /\b(?:benchmark|revis(?:ion|iones|i[oó]n))\b/i.test(query)
}
export const namesBls = (query: string) => bls.test(query) && comparesPayroll(query)
/** A dated mention elsewhere on a page cannot turn another period's figure into the requested revision. */
export function verifiedRevisionDay(comparison: RevisionComparison, query: string, hit: SearchHit, publication: string | undefined, excerpt: string): string | undefined {
  const day = publication?.slice(0, 10)
  const edition = day && comparison.editions.find(e => day.startsWith(e.month + '-'))
  if (!edition || (hit.published && !hit.published.startsWith(edition.month + '-')) ||
      (hit.source === 'publisher-archive' && day !== hit.published)) return
  const sentences = excerpt.split(/(?<=[.!?])\s+|\n+/u)
  const references = comparison.references
  const supports = (line: string, reference?: string) => {
    if (reference && !monthMentions(line).some(m => m.month === reference)) return false
    if (/\b(?:is expected to be published|will be (?:issued|published|released)|due next month|not (?:yet )?(?:available|published|released)|not (?:yet )?been (?:issued|published|released)|pendiente de publicaci[oó]n|se publicar[aá])\b/i.test(line)) return false
    if (edition.stage === 'final' && preliminary.test(line) && !final.test(line)) return false
    if (!comparesPayroll(query)) return (edition.stage === 'preliminary' ? preliminary : final).test(line)
    const withoutDates = monthMentions(line).toReversed().reduce((text, m) => text.slice(0, m.start) + ' ' + text.slice(m.end), line)
    const value = /(?:[−+\-]\s*\d|\b\d{1,3}(?:[,.]\d{3})+|\b\d+(?:[.,]\d+)?\s*(?:%|percent|thousand|million|mil(?:lones)?|jobs|empleos)|\b(?:unchanged|sin cambios)\b)/i
    return value.test(withoutDates) && /\b(?:adjustment|revis(?:ion|ed)|reduc(?:es|ed)|increas(?:es|ed)|grew|rose|fell|decreas(?:es|ed)|lower|higher|revisi[oó]n|revisad[oa]|redujo|aument[oó]|baj[oó]|subi[oó])\b/i.test(line)
  }
  const covers = references.length ? references.every(ref => sentences.some(line => supports(line, ref))) : sentences.some(line => supports(line))
  return covers ? day : undefined
}

const archive = 'https://www.bls.gov/ces/notices/'
const fetchNotices = async (url: string, signal: AbortSignal) => {
  const { res, body } = await safeFetch(url, { signal, redirect: 'error', headers: articleHeaders }, 500_000)
  return res.ok && res.headers.get('content-type')?.includes('html') ? body : ''
}

/** The CES archive dates each notice. A scheduled release or explanatory video is a distinct item. */
export async function searchPayrollNotices(query: string, comparison: RevisionComparison, domains: string[],
  accept: (url: string) => boolean, signal: AbortSignal, read = fetchNotices): Promise<SearchHit[]> {
  const scope = searchDomainScope(query, domains)
  if (!scope.accept(archive) || !accept(archive) || !comparesPayroll(scope.topic) ||
      (!bls.test(scope.topic) && !scope.domains.some(d => withinDomain('www.bls.gov', d)))) return []
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(2400)])
  const html = await withinBudget(read(archive, bounded), bounded, '')
  if (!html || bounded.aborted) return []
  const hits = []
  for (const li of DomUtils.findAll(el => el.name === 'li', parseDocument(html).children)) {
    const date = /\((\d{2})\/(\d{2})\/(\d{4})\)\s*$/.exec(DomUtils.textContent(li))
    if (!date) continue
    const published = date[3] + '-' + date[1] + '-' + date[2]
    const edition = comparison.editions.find(e => published.startsWith(e.month + '-'))
    if (!edition) continue
    const a = li.children.find(el => 'name' in el && el.name === 'a')
    if (!a || !('attribs' in a) || !a.attribs.href || !URL.canParse(a.attribs.href, archive)) continue
    const url = new URL(a.attribs.href, archive)
    if (url.origin !== new URL(archive).origin || url.username || url.password || url.search || url.hash ||
        !/^\/ces\/notices\/\d{4}\/[^/]+\.htm$/.test(url.pathname) || !scope.accept(url.href) || !accept(url.href)) continue
    const title = DomUtils.textContent(a).replace(/\s+/g, ' ').trim()
    if (!/\bbenchmark\b/i.test(title) || /\b(?:will be|to be released|release date|date of release|schedule(?:d)?|upcoming|video)\b/i.test(title)) continue
    const stage = preliminary.test(title) ? 'preliminary' : /\b(?:revisions?|final)\b/i.test(title) ? 'final' : undefined
    if (stage === edition.stage) hits.push({ title, url: url.href, snippet: '', published, source: 'publisher-archive',
      meta: 'BLS · archivo de avisos de empleo', weight: 1.5 })
  }
  return hits
}
