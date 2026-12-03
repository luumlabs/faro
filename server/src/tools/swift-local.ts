import book from './data/swift-book-6.4.json' with { type: 'json' }
import { searchPassage } from './search-passage.ts'
import { swiftHomonym, swiftKeywords } from './swift-docc.ts'
import type { SearchHit } from './web-research.ts'
import type { SourceSection } from '../../../shared/articles.ts'

export const localSwiftSource = 'official-docs:swift-local'
const edition = `Swift ${book.edition} · copia local`
const equivalents: Record<string, string> = {
  tarea: 'task',
  tareas: 'task',
  tasks: 'task',
  grupos: 'group',
  grupo: 'group',
  groups: 'group',
  cancelacion: 'cancellation',
  cancelar: 'cancellation',
  error: 'error',
  errores: 'error',
  errors: 'error',
  lanzar: 'throwing',
  throws: 'throwing',
  manejo: 'handling',
  gestionar: 'handling',
  seguridad: 'safety',
  memoria: 'memory',
  referencias: 'reference',
  references: 'reference',
  referencia: 'reference',
  debil: 'weak',
  debiles: 'weak',
  propiedad: 'property',
  propiedades: 'property',
  properties: 'property',
  captura: 'capturing',
  capturar: 'capturing',
  capturas: 'capturing',
  captured: 'capturing',
  opcional: 'optional',
  opcionales: 'optional',
  encadenamiento: 'chaining',
  herencia: 'inheritance',
  valores: 'value',
  values: 'value',
  extensiones: 'extension',
  principal: 'main',
  globales: 'global',
}
const filler = new Set(
  'find search show tell read see explain define defining according segun dice dicen say says could can you puedes puede podrias busco sus busca buscar muestra dime explica definir sobre book language official manual docs stable estable latest current actual última ultima libro explicar como funcionan funciona ejemplos examples ejemplo please swiftlang local edition edicion version'.split(
    ' ',
  ),
)
const broad = new Set(['type', 'code', 'application', 'program', 'method', 'value', 'using', 'keyword', 'chapter'])

function tokens(text: string): string[] {
  return [
    ...new Set(
      swiftKeywords(text)
        .map((word) => equivalents[word] ?? word)
        .filter((word) => !filler.has(word)),
    ),
  ]
}

const changingEdition =
  /\b(?:beta|preview|nightly|snapshot|newest|latest|current|today|upcoming|recent(?:ly)?|up[ -]to[ -]date|as of|actual(?:mente)?|hoy|vigente|reciente(?:mente)?|novedades|[uú]ltim[ao])\b/i

// A portable language excerpt cannot establish what an OS or SDK implements.
const platformManual =
  /\b(?:android|ios|ipados|macos|tvos|watchos|windows|linux|swiftui|swiftdata|swiftpm|xcode|uikit|appkit|foundation)\b/i

function eligibleQuery(text: string): boolean {
  if (!/\bswift(?:lang)?\b/i.test(text) || swiftHomonym(text) || platformManual.test(text)) return false
  if (/\b(?:iban|bank|banco|banking|bankcode|bic|bird|aves?|vencejo|habitat|album|discography)\b/i.test(text)) return false
  if (changingEdition.test(text)) return false
  // A version family can be verified only as precisely as the book's own edition, including point releases.
  return supportedEdition(text)
}

function supportedEdition(text: string) {
  if (/\b(?:19|20)\d{2}\b/.test(text)) return false
  const versions = text.matchAll(
    /\b(?:swift(?:lang)?\s*(?:version|versi[oó]n|edition|edici[oó]n)?|version|versi[oó]n|edition|edici[oó]n)\s*[:=-]?\s*v?(\d+(?:\.\d+){0,3})(?!\w|\.\d)|\b(\d+\.\d+(?:\.\d+){0,2})(?!\w|\.\d)|\bv(\d+(?:\.\d+){0,3})(?!\w|\.\d)/gi,
  )
  return (
    [...versions].every((match) => (match[1] ?? match[2] ?? match[3]) === book.edition) &&
    !/\d\s*(?:versus|vs\.?|to|a|or|and|y|o|[-–—])\s*v?\d/i.test(text)
  )
}

type Section = {
  url: string
  chapter: string
  heading: string
  text: string
  label: Set<string>
  chapterWords: Set<string>
  terms: Set<string>
}
let index: { sections: Section[]; byUrl: Map<string, Section>; frequency: Map<string, number> } | undefined

function catalog() {
  if (index) return index
  const frequency = new Map<string, number>()
  const sections = book.chapters.flatMap((chapter) => {
    const chapterWords = new Set(tokens(chapter.title))
    return chapter.sections.map((item) => {
      const label = new Set(tokens(item.heading))
      const terms = new Set(tokens(item.text))
      for (const word of new Set([...label, ...chapterWords, ...terms])) frequency.set(word, (frequency.get(word) ?? 0) + 1)
      return {
        url: `${book.base}/${chapter.slug}#${item.anchor}`,
        chapter: chapter.title,
        heading: item.heading,
        text: item.text,
        label,
        chapterWords,
        terms,
      }
    })
  })
  index = { sections, byUrl: new Map(sections.map((section) => [section.url, section])), frequency }
  return index
}

/** A fixed collection of public passages; only their word index is memoized. Returns evidence of this edition alone. */
export function searchLocalSwift(query: string, accept: (url: string) => boolean, limit = 3): SearchHit[] {
  const topic = query.slice(0, 1800)
  if (!eligibleQuery(topic) || !Number.isFinite(limit) || limit < 1) return []
  const words = tokens(topic)
  const { sections, frequency } = catalog()
  const matches: { section: Section; score: number }[] = []
  for (const section of sections) {
    if (!accept(section.url)) continue
    let score = 0,
      headMatch = false,
      headingTerms = 0,
      specificBodyMatches = 0
    for (const word of words) {
      const precision = Math.log(1 + sections.length / (frequency.get(word) ?? sections.length))
      if (section.label.has(word)) {
        score += 5 * precision
        headingTerms++
        if (!broad.has(word)) headMatch = true
      }
      if (section.chapterWords.has(word)) score += precision
      if (section.terms.has(word)) {
        score += precision
        if (!broad.has(word) && precision >= 1.7) specificBodyMatches++
      }
    }
    // One heading-sized technical term or two distinctive terms in the actual passage.
    if (headMatch || specificBodyMatches >= 2) {
      score += (8 * headingTerms) / Math.max(1, section.label.size)
      if (headingTerms && headingTerms === section.label.size) score += 5
      matches.push({ section, score })
    }
  }
  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(5, Math.floor(limit)))
    .map(({ section }) => ({
      url: section.url,
      title: section.chapter + ' · ' + section.heading,
      snippet: section.text.split('\n\n')[0]!.slice(0, 230),
      source: localSwiftSource,
      meta: edition,
      weight: 1.48,
    }))
}

// The ranker intentionally folds words across languages. For sufficiency a query cannot lose
// a short technology, decorated symbol, or alphanumeric identifier during that normalization.
const shortGrammar = new Set(
  'a al am an as at be by da de do el en es he if in is it la le lo me mi my ni no of oh on or os si so su te to tu un up us we y ya yo o e u'.split(
    ' ',
  ),
)
function exactRequirements(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\bv?(\d+\.\d+)\b/g, (full, number: string) => (number === book.edition ? ' ' : full))
  return (normalized.match(/[\p{L}\p{N}_]+(?:\+{1,2}|#)?/gu) ?? []).filter(
    (word) => !shortGrammar.has(word) && (word.length < 3 || /[^a-z]/.test(word)),
  )
}

const independentEvidence =
  /\b(?:cross[ -]?(?:check|reference|validate)\w*|corrobor\w*|triangul\w*|contrast(?:a|ar|e|en|alo|ala|ada|ado)\w*|independent (?:sources|evidence)|(?:otra[s]?|diferentes|distintas|independientes|multiple[s]?|several|two|dos) (?:sources|fuentes)|fuentes? (?:externas?|distintas?|independientes?))\b/i

/** Conservative completion check. Other providers still get a turn for comparisons, external
 * evidence, freshness, or any concept these actual passages did not cover. */
export function coversLocalSwift(query: string, hits: readonly SearchHit[]): boolean {
  if (query.length > 1800 || !hits.length || !eligibleQuery(query)) return false
  let foreignSite = false
  const plain = query.replace(/(?:^|\s)(-?)site:([^\s)]+)/gi, (_op, minus: string, host: string) => {
    if (!minus && !['swift.org', 'docs.swift.org'].includes(host.toLowerCase())) foreignSite = true
    return ' '
  })
  const external =
    /https?:\/\/|\b(?:www\.|r\/)|\b(?:vs|versus|compar\w*|diferencias?|contrast\w*|reddit|forums?|foros?|community|comunidad|experiencias?|experiences?|opiniones?|opinions?|reviews?|github|google|stackoverflow|stack overflow|hacker news|benchmark\w*|news|noticias|ecosystem|python|javascript|typescript|rust|kotlin|java|go|golang|ruby|scala|haskell|sql|csharp|objective[ -]c|swiftui|uikit|foundation)\b/i
  if (foreignSite || external.test(plain) || independentEvidence.test(plain.normalize('NFD').replace(/\p{M}/gu, ''))) return false
  const words = tokens(plain)
  const sections = hits.flatMap((hit) => {
    const section = hit.source === localSwiftSource ? catalog().byUrl.get(hit.url) : undefined
    return section ? [section] : []
  })
  const exact = exactRequirements(plain)
  if (exact.length) {
    // A short label in a code example may just be a variable; it cannot establish cross-platform coverage.
    if (exact.some((word) => word.length < 3 || /[+#]/.test(word))) return false
    const evidence = new Set(sections.flatMap((section) => exactRequirements(section.text)))
    if (!exact.every((word) => evidence.has(word))) return false
  }
  return (
    words.some((word) => !broad.has(word) && sections.some((section) => section.label.has(word))) &&
    words.every((word) => sections.some((section) => section.terms.has(word)))
  )
}

/** An exact, edition-pinned, published chapter fragment present in the local book. */
export function isLocalSwiftUrl(url: string): boolean {
  return url.startsWith(book.base + '/') && catalog().byUrl.has(url)
}

/** Resolve only citations emitted by web_search for this edition and retained on its receipt.
 * Older receipts carry the same URL ledger and text. The client receives headings, never search metadata. */
export function localSwiftCitations(message: { role: string; toolName?: string; hidden: boolean; content: string; meta?: Record<string, unknown> }) {
  const urls = message.meta?.searchUrls
  if (message.role !== 'tool' || message.toolName !== 'web_search' || message.hidden || !Array.isArray(urls) ||
    !urls.some(url => typeof url === 'string' && url.startsWith(book.base + '/'))) return []
  const lines = message.content.slice(0, 64_000).split('\n')
  const citations = new Map<string, SourceSection>()
  for (const url of urls.slice(0, 64)) {
    if (typeof url !== 'string' || !isLocalSwiftUrl(url)) continue
    const section = catalog().byUrl.get(url)!
    const title = section.chapter + ' · ' + section.heading + ' (' + edition + ')'
    const read = lines.some((line, i) => {
      const heading = lines[i - 1] ?? ''
      const normal = line === url && /^### \[\d+\] /.test(heading) && heading.endsWith('] ' + title) && lines[i + 1] === ''
      const recovered = line.startsWith('Pasaje · consulta ') && line.endsWith(' · ' + url) && lines[i + 1] === title
      if (!normal && !recovered) return false
      const opening = lines[i + 2]?.replace(/^…\s*|\s*…$/g, '').trim()
      return !!opening && section.text.includes(opening)
    })
    const listed = lines.some(line => (line.startsWith('- ') || line.startsWith('Ficha de ')) && line.endsWith(' — ' + url) &&
      line.includes(edition) && line.includes(localSwiftSource))
    if (read || listed) citations.set(url, { url, heading: section.heading, read })
  }
  return [...citations.values()]
}

/** The source sheet opens the published section whose URL was verified on the search receipt. */
export function localSwiftReaderPage(url: string) {
  if (!isLocalSwiftUrl(url)) return
  const section = catalog().byUrl.get(url)!
  return { url: section.url, title: section.heading, edition, text: section.text }
}

/** Only an exact URL published in this edition can address its stored excerpt. There is no network fallback here. */
export function readLocalSwift(url: string, query: string, limit: number) {
  const topic = query.slice(0, 1800)
  if (
    !url.startsWith(book.base + '/') ||
    !Number.isFinite(limit) ||
    limit < 100 ||
    changingEdition.test(topic) ||
    platformManual.test(topic) ||
    !supportedEdition(topic)
  )
    return
  const section = catalog().byUrl.get(url)
  if (!section) return
  const excerpt = searchPassage(section.text, tokens(topic).join(' '), Math.min(2800, Math.floor(limit)), section.heading)
  return { url: section.url, title: section.chapter + ' · ' + section.heading + ' (' + edition + ')', excerpt }
}
