import { appleGuidePage } from './official-docs.ts'
import { matchedPassageTerms, searchPassage } from './search-passage.ts'
import type { SearchHit } from './web-research.ts'

type Release = { product: string; version: string }
type Relevance = 'match' | 'other' | 'unknown' | 'mixed'

// Only bind numbers directly attached to a named software product. Counts of devices and calendar years
// in a search result are common, and carry no information about its software release.
const releasePattern = /\b(iPad\s?OS|iOS|macOS|watchOS|tvOS|visionOS|Safari|Android|Windows|Python|Node(?:\.js)?|PostgreSQL|Ubuntu|Debian|Firefox|Chrome)\s*(?:(?:version|versión|release|edition|edición)\s*)?v?(\d{1,3}(?:\.\d{1,3}){0,2})(?!\w|\.\d)/giu

function releases(text: string): Release[] {
  return Array.from(text.matchAll(releasePattern), m => ({ product: m[1]!.toLowerCase().replace(/\s|\.js/g, ''), version: m[2]! }))
}

export function requestedRelease(query: string): Release | undefined {
  const found = releases(query)
  const first = found[0]
  if (!first || /\d\s*(?:vs\.?|versus|to|a|and|y|or|o|[–—-])\s*v?\d/i.test(query)) return
  return found.every(r => r.product === first.product && r.version === first.version) ? first : undefined
}

function relevance(items: Release[], target: Release): Relevance {
  let yes = false
  let other = false
  for (const observed of items) {
    if (observed.product !== target.product) continue
    if (observed.version === target.version || observed.version.startsWith(target.version + '.')) yes = true
    else other = true
  }
  return yes ? (other ? 'mixed' : 'match') : other ? 'other' : 'unknown'
}
function urlReleases(address: string): Release[] {
  const guide = appleGuidePage(address)
  if (guide?.platform) {
    return guide.guide === 'ipad' ? [{ product: 'ipados', version: guide.platform }] :
      [{ product: 'safari', version: guide.application! }, { product: 'macos', version: guide.platform }]
  }
  try { return releases(decodeURIComponent(new URL(address).pathname).replace(/[_/-]+/g, ' ')) }
  catch { return [] }
}

export function indexRelease(hit: Pick<SearchHit, 'title' | 'url'>, target: Release): Relevance {
  return relevance([...urlReleases(hit.url), ...releases(hit.title)], target)
}

/** A multi-release page can support the requested edition through one specific section. Keep that text contiguous. */
export function releasePassage(target: Release, topic: string, title: string, url: string, body: string, limit: number): string | undefined {
  const detail = topic.replace(releasePattern, '').trim()
  const source = indexRelease({ title, url }, target)
  const text = body.slice(0, 120_000)
  const scoped: string[][] = []
  let section: string[] | undefined
  const newSection = () => { section = []; scoped.push(section) }
  if (source === 'match') newSection()
  // A version in a link target or a menu of editions is insufficient evidence for the surrounding instructions.
  const prose = text.replace(/\[([^\]\n]{1,500})\]\([^\s)]{1,2000}\)/g, '$1')
  for (const line of prose.split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\d])/u)) {
    const words = line.trim()
    if (!words) continue
    const version = relevance(releases(words), target)
    if (version === 'mixed' || version === 'other') { section = undefined; continue }
    if (version === 'match' && !section) newSection()
    if (section) section.push(words)
  }
  // The page itself can supersede even an exact index title. A heading echoed from the index cannot
  // outweigh the body of a page that now describes a different edition.
  let best: { text: string; score: number } | undefined
  for (const block of scoped) {
    const content = block.filter(line => line.replace(/^#+\s*/, '').trim().toLowerCase() !== title.trim().toLowerCase()).join('\n')
    if (content.replace(releasePattern, '').trim().length < 40) continue
    const matches = matchedPassageTerms(detail, content).size
    const wanted = matchedPassageTerms(detail, detail).size
    if (matches < Math.min(2, wanted)) continue
    const excerpt = searchPassage(content, topic, limit)
    if (!best || matches > best.score) best = { text: excerpt, score: matches }
  }
  return best?.text
}

export const releaseKey = (r: Release) => r.product + ':' + r.version
export const validReleaseKey = (value: unknown) => typeof value === 'string' &&
  /^(?:ipados|ios|macos|watchos|tvos|visionos|safari|android|windows|python|node|postgresql|ubuntu|debian|firefox|chrome):\d{1,3}(?:\.\d{1,3}){0,2}$/.test(value)
const names: Record<string, string> = { ipados: 'iPadOS', ios: 'iOS', macos: 'macOS', watchos: 'watchOS', tvos: 'tvOS', visionos: 'visionOS', postgresql: 'PostgreSQL', node: 'Node.js' }
export const releaseName = (r: Release) => (names[r.product] ?? (r.product[0]!.toUpperCase() + r.product.slice(1))) + ' ' + r.version
export const releaseMiss = 'lectura sin pasaje · edición de software sin confirmar'

interface EditionReading { url: string; requestedUrl?: string; title: string; excerpt: string; verifiedRelease?: string }

/** Keep discovery leads separate from an edition actually checked against the body of the fetched page. */
export function releaseCards(hits: SearchHit[], readings: EditionReading[], release: Release, missed: ReadonlyMap<string, string>) {
  const selected = new Map<string, SearchHit>()
  const confirmed = readings.filter(r => r.verifiedRelease === releaseKey(release))
  for (const hit of hits) {
    const page = confirmed.find(r => r.url === hit.url || r.requestedUrl === hit.url)
    const status = page ? 'pasaje comprobado' : 'edición sin confirmar'
    const tag = releaseName(release) + ' · ' + status
    if (!page && (indexRelease(hit, release) === 'other' || missed.get(hit.url) === releaseMiss)) continue
    const url = page?.url ?? hit.url
    const meta = [tag, hit.meta?.replace(tag, '').replace(/^ · /, '')].filter(Boolean).join(' · ').slice(0, 320)
    selected.set(url, { ...hit, url, title: page?.title || hit.title, snippet: page ? page.excerpt.slice(0, 420) : '', meta })
  }
  return [...selected.values()]
}
