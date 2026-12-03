import { appleGuidePage } from './official-docs.ts'
import { matchedPassageTerms, searchPassage } from './search-passage.ts'
import type { SearchHit } from './web-research.ts'

export type Release = { product: string; version: string }
type Relevance = 'match' | 'other' | 'unknown' | 'mixed'

// Only bind numbers directly attached to a named software product. Counts of devices and calendar years
// in a search result are common, and carry no information about its software release.
const products = String.raw`iPad\s?OS|iOS|macOS|watchOS|tvOS|visionOS|Safari|Android|Windows|Python|Node(?:\.js)?|PostgreSQL|Ubuntu|Debian|Firefox|Chrome`
const productPattern = new RegExp(String.raw`\b(${products})\b`, 'giu')
const releasePattern = new RegExp(String.raw`\b(${products})\s*(?:(?:version|versión|release|edition|edición)\s*)?v?(\d{1,3}(?:\.\d{1,3}){0,2})(?!\w|\.\d)`, 'giu')
const productKey = (s: string) => s.toLowerCase().replace(/\s|\.js/g, '')

function releases(text: string): Release[] {
  return Array.from(text.matchAll(releasePattern), m => ({ product: productKey(m[1]!), version: m[2]! }))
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
  let editionHeading = 0
  let nearestHeading = 0
  const newSection = () => { section = []; scoped.push(section) }
  if (source === 'match') newSection()
  // A version in a link target or a menu of editions is insufficient evidence for the surrounding instructions.
  const link = /\[([^\]\n]{1,500})\]\([^\s)]{1,2000}\)/g
  for (const line of text.split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\d])/u)) {
    const words = line.trim()
    if (!words) continue
    const level = /^(#{1,6})\s/.exec(words)?.[1]?.length ?? 0
    if (level) {
      nearestHeading = level
      if (editionHeading && level <= editionHeading) {
        section = undefined
        editionHeading = 0
      }
    }
    const observed = releases(words.replace(link, ' '))
    const version = relevance(observed, target)
    if (version === 'mixed' || version === 'other' || (observed.length && version === 'unknown')) {
      section = undefined
      editionHeading = 0
      continue
    }
    if (version === 'match') {
      if (!section) newSection()
      if (!editionHeading) editionHeading = nearestHeading
    }
    if (section) section.push(words)
  }
  const wanted = matchedPassageTerms(detail, detail).size
  let best: { text: string; score: number } | undefined
  for (const block of scoped) {
    const lines = block.filter(line => line.replace(/^#+\s*/, '').trim().toLowerCase() !== title.trim().toLowerCase())
    const prose = lines.filter(line => !/^#{1,6}\s/.test(line)).join('\n').replace(link, ' ')
    if (prose.replace(releasePattern, '').trim().length < 40) continue
    const matches = matchedPassageTerms(detail, prose).size
    if (matches < Math.min(2, wanted)) continue
    const excerpt = searchPassage(lines.join('\n').replace(link, '$1'), topic, limit)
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

const labels = ['pasaje comprobado', 'edición sin confirmar', 'pasaje de archivo']

function editionMeta(hit: SearchHit, release: Release, status: string): string {
  const name = releaseName(release)
  const parts = hit.meta?.split(' · ') ?? []
  if (parts[0] === name && labels.includes(parts[1] ?? '')) parts.splice(0, 2)
  return [name, status, ...parts].join(' · ').slice(0, 320)
}

const applePlatforms = new Map([
  ['iphone', 'ios'], ['ipad', 'ipados'], ['mac', 'macos'], ['macbook', 'macos'], ['imac', 'macos'],
  ['apple watch', 'watchos'], ['apple tv', 'tvos'], ['apple vision pro', 'visionos'],
])
const platformProducts = new Set(applePlatforms.values())

function relevantLead(hit: SearchHit, release: Release, topic: string): boolean {
  const edition = indexRelease(hit, release)
  if (edition !== 'unknown') return edition !== 'other'
  const named = Array.from(hit.title.matchAll(productPattern), m => productKey(m[1]!))
  if (named.length && !named.includes(release.product)) return false
  if (platformProducts.has(release.product)) {
    const devices = hit.title.toLowerCase().match(/\b(?:iphone|ipad|macbook|imac|mac|apple watch|apple tv|apple vision pro)\b/g) ?? []
    // An unversioned comparison involving another device can still qualify through its actual text.
    if (devices.some(device => applePlatforms.get(device) !== release.product)) return false
  }
  const detail = topic.replace(releasePattern, '').trim()
  const words = matchedPassageTerms(detail, detail)
  if (!words.size) return false
  return matchedPassageTerms(detail, hit.title).size >= Math.min(2, words.size)
}

/** A thread title also appears on each comment card. Only the archived speaker's own text establishes its edition. */
function archivedPassage(hit: SearchHit, release: Release, topic: string) {
  if (hit.redditEvidence !== 'archive') return
  return releasePassage(release, topic, '', '', hit.snippet, 420)
}

/** Keep discovery leads separate from an edition actually checked against a page or an archived account. */
export function releaseCards(hits: SearchHit[], readings: EditionReading[], release: Release, missed: ReadonlyMap<string, string>, topic: string) {
  const selected = new Map<string, SearchHit>()
  const confirmed = new Map<string, EditionReading>()
  for (const reading of readings) {
    if (reading.verifiedRelease !== releaseKey(release)) continue
    confirmed.set(reading.url, reading)
    if (reading.requestedUrl) confirmed.set(reading.requestedUrl, reading)
  }
  for (const hit of hits) {
    const page = confirmed.get(hit.url)
    const archive = archivedPassage(hit, release, topic)
    if (!page && !archive && (missed.get(hit.url) === releaseMiss || !relevantLead(hit, release, topic))) continue
    const url = page?.url ?? hit.url
    const status = page ? 'pasaje comprobado' : archive ? 'pasaje de archivo' : 'edición sin confirmar'
    selected.set(url, { ...hit, url, title: page?.title || hit.title, snippet: page?.excerpt.slice(0, 420) ?? archive ?? '', meta: editionMeta(hit, release, status) })
  }
  return [...selected.values()]
}
