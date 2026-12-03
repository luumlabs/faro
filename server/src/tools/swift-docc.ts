import { safeFetch } from './netguard.ts'
import { SearchHttpError } from './search-budget.ts'
import { searchPassage } from './search-passage.ts'

const book = 'https://docs.swift.org/swift-book'
const modulePath = '/documentation/the-swift-programming-language'
export const swiftBookIndex = book + '/index/index.json'
const chapterPath = /^\/documentation\/the-swift-programming-language\/[a-z0-9]+(?:-[a-z0-9]+)*$/

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function words(value: string): string[] {
  return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[a-z]+/g) ?? []
}

// The compact DocC navigator lists chapters, not their headings. Translate subject vocabulary locally;
// a chapter is returned only if its title is present in the published index. No search terms leave Faro.
const vocabulary: Record<string, string> = {
  actors: 'actor', actores: 'actor', aislado: 'isolation', aislados: 'isolation', aislamiento: 'isolation',
  isolated: 'isolation', nonisolated: 'isolation', concurrencia: 'concurrency',
  asincrono: 'async', asincrona: 'async', asincronas: 'async', asincronos: 'async', asynchronous: 'async',
  protocolo: 'protocol', protocolos: 'protocol', protocols: 'protocol',
  generics: 'generic', generico: 'generic', generica: 'generic', genericas: 'generic', genericos: 'generic',
  tipos: 'type', tipo: 'type', types: 'type', asociados: 'associated', asociadas: 'associated', asociado: 'associated', asociada: 'associated',
  associatedtype: 'associated', extensiones: 'extension', extensions: 'extension',
  closures: 'closure', clausura: 'closure', clausuras: 'closure', funciones: 'function', funcion: 'function',
}
const concurrency = new Set(['actor','isolation','async','await','taskgroup','sendable','mainactor'])
export function swiftSubjects(topic: string): string[] {
  const normalized = words(topic).map(w => vocabulary[w] ?? w)
  return [...new Set([...normalized, ...(normalized.some(w => concurrency.has(w)) ? ['concurrency'] : []), ...(normalized.includes('associated') ? ['generic'] : [])])]
}

// General web engines remain available for these homonyms; do not even fetch the documentation index.
export function swiftHomonym(topic: string): boolean {
  if (/\b(?:taylor|jonathan|musician|music|m[uú]sica|singer|cantante|song|canci[oó]n|album|[áa]lbum|pel[ií]cula|box office|banking|bancario|iban|bic)\b/i.test(topic)) return true
  // The species name is not a mention of the language. An independent mention still counts,
  // e.g. “model a swift parrot with protocols in Swift”.
  const outsideSpeciesName = topic.replace(/\b(?:swift\s+parrots?|loros?\s+swift)\b/gi, ' ')
  return outsideSpeciesName !== topic && !/\bswift\b/i.test(outsideSpeciesName)
}

export function swiftChapters(body: string): {title: string; url: string; edition: string}[] {
  const data = record(JSON.parse(body))
  if (!Array.isArray(data.includedArchiveIdentifiers) || !data.includedArchiveIdentifiers.includes('org.swift.tspl')) return []
  const roots = record(data.interfaceLanguages).swift
  if (!Array.isArray(roots)) return []
  const root = roots.map(record).find(n => n.type === 'module' && n.path === modulePath)
  if (!root || !Array.isArray(root.children)) return []
  const edition = typeof root.title === 'string' ? root.title.match(/\(([0-9][0-9A-Za-z .-]{0,36})\)\s*$/)?.[1] ?? '' : ''
  const entries = new Map<string, { title: string; url: string; edition: string }>()
  for (const child of root.children) {
    const { path, title, type } = record(child)
    if (type !== 'article' || typeof path !== 'string' || !chapterPath.test(path) || typeof title !== 'string' || !title.trim() || title.length > 200) continue
    entries.set(path, { title: title.trim(), url: book + path, edition })
  }
  return [...entries.values()]
}

/** The book also publishes identical DocC routes under /latest. Never resolve caller-supplied paths or hosts. */
function location(page: string) {
  const match = /^https:\/\/docs\.swift\.org\/(swift-book|latest)(\/documentation\/the-swift-programming-language\/[a-z0-9]+(?:-[a-z0-9]+)*)\/?(?:#([a-zA-Z0-9][a-zA-Z0-9_-]{0,159}))?$/.exec(page)
  if (!match) return
  const base = 'https://docs.swift.org/' + match[1]
  return { chapter: match[2]!, page: base + match[2], data: base + '/data' + match[2] + '.json', anchor: match[3] }
}

export function swiftRenderUrl(page: string): string | undefined {
  return location(page)?.data
}

const ignored = new Set('the and for how does documentation docs language languages programming swift what with using use que como para con del los las documentacion oficial official about code'.split(' '))
export function swiftKeywords(topic: string): string[] {
  return [...new Set(words(topic).map(w => vocabulary[w] ?? w).filter(w => w.length >= 3 && !ignored.has(w)))]
}

function documentNode(body: string, page: string) {
  const route = location(page)
  if (!route) return
  const doc = record(JSON.parse(body))
  const identity = record(doc.identifier)
  const title = record(doc.metadata).title
  if (identity.interfaceLanguage !== 'swift' || typeof identity.url !== 'string' || typeof title !== 'string' || !title.trim() || title.length > 200 ||
      identity.url.toLowerCase() !== 'doc://org.swift.tspl' + route.chapter || !Array.isArray(doc.primaryContentSections)) return
  const blocks = doc.primaryContentSections.map(record).filter(s => s.kind === 'content' && Array.isArray(s.content)).flatMap(s => s.content as unknown[])
  return {title,blocks,refs:record(doc.references)}
}

const validAnchor = (anchor: unknown): anchor is string => typeof anchor === 'string' && /^[a-z\d_-]{1,160}$/i.test(anchor)

/** Public headings only: the index can retain those; a reading must fetch the chapter's actual prose. */
export function swiftHeadings(body: string, page: string) {
  return documentNode(body, page)?.blocks.map(record).flatMap(b => b.type === 'heading' && typeof b.text === 'string' && b.text.length <= 200 && validAnchor(b.anchor)
    ? [{title:b.text,url:page+'#'+b.anchor}] : []) ?? []
}

function inline(raw: unknown, refs: Record<string, unknown>, depth = 0): string {
  if (!Array.isArray(raw) || depth > 7) return ''
  return raw.map(node => {
    const n = record(node)
    if (n.type === 'text' && typeof n.text === 'string') return n.text
    if (n.type === 'codeVoice' && typeof n.code === 'string') return n.code
    if (n.type === 'reference' && typeof n.identifier === 'string') {
      const label = record(refs[n.identifier]).title
      return typeof label === 'string' ? label : ''
    }
    return inline(n.inlineContent, refs, depth + 1)
  }).join('')
}

export async function readSwiftChapter(page: string, query: string, limit: number, accept: (url: string) => boolean, signal: AbortSignal, fetchPage = safeFetch) {
  signal.throwIfAborted()
  const route = location(page)
  if (!route || !accept(page) || !accept(route.data)) return
  const target = route.data
  const max = 1_000_000
  const {res,body,bytes,url} = await fetchPage(target, { signal, redirect:'error', headers:{accept:'application/json'} }, max, next => next === target && accept(next))
  signal.throwIfAborted()
  if (url !== target) return
  if (!res.ok) throw new SearchHttpError('El capítulo de Swift', res.status)
  if (bytes.length >= max || !/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) return
  const doc = documentNode(body, page)
  if (!doc) return
  const {title,refs} = doc
  const sections = [{ heading: '', anchor: '', parts: [] as string[] }]
  const append = (blocks: unknown, depth: number) => {
    if (!Array.isArray(blocks) || depth > 6) return
    for (const raw of blocks) {
      const b = record(raw)
      if (b.type === 'heading' && typeof b.text === 'string') {
        sections.push({ heading:b.text.slice(0,200), anchor:validAnchor(b.anchor) ? b.anchor : '', parts:[] })
      } else if (b.type === 'paragraph') {
        const text = inline(b.inlineContent, refs).replace(/\s+/g,' ').trim()
        if (text) sections[sections.length-1]!.parts.push(text)
      } else if (b.type === 'aside') append(b.content, depth+1)
      else if ((b.type === 'orderedList' || b.type === 'unorderedList') && Array.isArray(b.items))
        for (const item of b.items) append(record(item).content, depth+1)
    }
  }
  append(doc.blocks, 0)
  // Headings locate a passage; only prose from the chapter counts as having read it.
  const queryWords = new Set(swiftKeywords(query))
  let best: { heading: string; anchor: string; text: string; score: number } | undefined
  for (const {heading,anchor,parts} of sections) {
    if (route.anchor && anchor !== route.anchor) continue
    const text = parts.join('\n\n')
    if (text.length < 100) continue
    const matches = (s: string) => new Set(words(s).map(w => vocabulary[w] ?? w).filter(w => queryWords.has(w))).size
    const score = 3 * matches(heading) + matches(text)
    if (!best || score > best.score) best = {heading,anchor,text,score}
  }
  if (!best) return
  const chapterWords = new Set(swiftKeywords(title))
  const distinguishing = [...queryWords].filter(w => !chapterWords.has(w))
  const passageWords = new Set(swiftKeywords(best.heading + ' ' + best.text))
  // A broad chapter title cannot establish a more specific claim that appears nowhere in the selected section.
  if (distinguishing.length ? !distinguishing.some(w => passageWords.has(w)) : ![...queryWords].some(w => chapterWords.has(w))) return
  return {url: route.page + (best.anchor ? '#' + best.anchor : ''), title: title + (best.heading ? ' · ' + best.heading : ''), excerpt: searchPassage(best.text, [...queryWords].join(' '), limit)}
}
