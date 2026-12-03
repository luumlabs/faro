import { Parser } from 'htmlparser2'
import { htmlToText } from '../services/html-text.ts'
import { safeFetch } from './netguard.ts'
import { searchDomainScope, withinDomain } from './search-domains.ts'
import { SearchHttpError, withinBudget } from './search-budget.ts'
import { swiftBookIndex, swiftChapters, swiftSubjects, swiftHomonym, swiftHeadings, swiftRenderUrl, swiftKeywords } from './swift-docc.ts'
import { pythonInventory, mdnInventory, pythonSymbols, mdnSymbols, symbolHits, symbolHomonym } from './official-symbols.ts'
import type { SearchHit } from './web-research.ts'

type AppleGuide = 'ipad' | 'safari'

export interface AppleGuideEdition {
  guide: AppleGuide
  application?: string
  platform?: string
  ambiguous?: boolean
}

const ipadMention = /\b(?:ipad(?:\s*os)?|apple pencil)(?=\b|\d)/i
const macMention = /\b(?:mac(?:\s*os|book)?|imac)(?=\b|\d)/i

/** Unqualified Safari is available on both platforms. A named device selects one guide. */
export function appleGuidePlatform(query: string): AppleGuide | undefined {
  const ipad = ipadMention.test(query)
  const mac = macMention.test(query)
  if (ipad === mac) return
  return ipad ? 'ipad' : 'safari'
}

/** An edition explicitly requested by the reader. Unknown or conflicting versions must not fall back to the current guide. */
export function appleGuideEdition(query: string): AppleGuideEdition | undefined {
  const text = query.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b(ipad|mac)\s+os(?=\b|\d)/g, '$1os')
  const ipad = ipadMention.test(text)
  const safari = /\bsafari(?=\b|\d)/.test(text)
  if (!ipad && !safari) return
  const edition: AppleGuideEdition = { guide: ipad ? 'ipad' : 'safari' }
  if (ipad && macMention.test(text)) edition.ambiguous = true
  const named = /\bmacos\s+(?:big sur|monterey|ventura|sonoma|sequoia|tahoe|golden gate|catalina|mojave|high sierra|sierra)\b/.test(text)
  const versions = /\b(ipados|ipad|safari|macos|ios|version|release|edition|edicion)\s*(?:(?:version|release|edition|edicion)\s*)?[:=(#-]?\s*v?(\d+(?:\.\d+){0,2})(?![\w.])/g
  let found = false
  for (const match of text.matchAll(versions)) {
    found = true
    const [, product, value] = match
    // Safari is also an app on the iPad. Only the iPadOS edition is evidenced by an iPad guide.
    if (product === 'ios' || product === 'ipad' || (ipad && safari && product !== 'ipados')) edition.ambiguous = true
    const axis = product === 'macos' || ipad ? 'platform' : 'application'
    if (edition[axis] && edition[axis] !== value) edition.ambiguous = true
    edition[axis] = value
  }
  if (!found && !named && !/\bv?\d+\.\d+(?:\.\d+)?\b|\b(?:19|20)\d{2}\b/.test(text)) return
  if (!found || named || /\d\s*(?:a|to|and|y|o|or|versus|vs\.?|[-–—])\s*v?\d/i.test(text)) edition.ambiguous = true
  return edition
}

export function appleGuidePage(raw: string) {
  let url: URL
  try { url = new URL(raw) } catch { return }
  if (url.origin !== 'https://support.apple.com' || url.username || url.password) return
  if ([...url.searchParams.keys()].some(name => !/^utm_[a-z0-9_]+$/i.test(name))) return
  const path = /^\/(?:(es-[a-z]{2}|en-(?:[a-z]{2}|afri|asia|euro|mide))\/)?guide\/(ipad|safari)\/([a-z0-9-]+)\/(?:(\d+(?:\.\d+){0,2})\/)?(mac|ipados)(?:\/(\d+(?:\.\d+){0,2}))?\/?$/.exec(url.pathname)
  if (!path || !!path[4] !== !!path[6] || (path[2] === 'ipad') !== (path[5] === 'ipados')) return
  return { lang: path[1]?.startsWith('es-') ? 'es' : 'en', locale: path[1] ?? 'en-us', guide: path[2], article: path[3], application: path[4], platform: path[6] }
}

// The historical manual negotiates its content even when the chapter URL already names the edition.
export function appleGuideHeaders(url: string): Record<string, string> {
  const guide = appleGuidePage(url)
  if (!guide) return {}
  const { locale, lang } = guide
  const region = /^[a-z]{2}-([a-z]{2})$/.exec(locale)?.[1]
  return { 'accept-language': region ? lang + '-' + region.toUpperCase() + ',' + lang + ';q=0.9' : lang }
}

function editionMatches(wanted: string | undefined, observed: string): boolean {
  if (!wanted) return true
  const parts = observed.split('.')
  return wanted.split('.').every((part, i) => Number(part) === Number(parts[i] ?? '0'))
}

export function matchesAppleGuideEdition(url: string, edition: AppleGuideEdition): boolean {
  const page = appleGuidePage(url)
  return !edition.ambiguous && !!page?.application && !!page.platform && page.guide === edition.guide &&
    editionMatches(edition.application, page.application) && editionMatches(edition.platform, page.platform)
}

interface Catalog { name: string; apple?: AppleGuide; editionSelector?: string; brand: RegExp; index: string; page?: RegExp; lang?: 'es'|'en'; bytes?: number; wcagEdition?: '2.1'|'2.2'; navigation?: 'include'; format?: 'swift-book'|'sphinx'|'mdn'; chapter?: string }
const catalogs: Catalog[] = [
  { name: 'Swift', brand: /\bswift\b/i, index: swiftBookIndex, format: 'swift-book', bytes: 64_000, page: /^\/documentation\/the-swift-programming-language\/[^/]+$/ },
  { name: 'SQLite', brand: /\bsqlite(?:3)?\b/i, index: 'https://www.sqlite.org/keyword_index.html', page: /^\/(?:[a-z\d_]+\/)*[a-z\d_-]+\.html$/i },
  { name: 'Python', brand: /\bpython(?:3)?\b/i, index: pythonInventory, format: 'sphinx', bytes: 350_000, page: /^\/3\/library\/(?!index\.html$)[\w.-]+\.html$/ },
  { name: 'MDN', brand: /\b(?:javascript|ecmascript|mdn|web apis?|dom api|js)\b/i, index: mdnInventory, format: 'mdn', bytes: 2_000_000, page: /^\/en-US\/docs\/Web\// },
  { name: 'Git', brand: /\bgit\b/i, index: 'https://git-scm.com/docs', page: /^\/docs\/git[\w-]+$/ },
  { name: 'PostgreSQL', brand: /\bpostgres(?:ql)?\b/i, index: 'https://www.postgresql.org/docs/current/bookindex.html', page: /^\/docs\/current\/[\w-]+\.html$/ },
  { name: 'Docker Compose', brand: /\bdocker\s+compose\b/i, index: 'https://docs.docker.com/compose/', navigation: 'include', page: /^\/compose\/(?:how-tos|intro|features)\/[\w/-]+\/$/ },
  ...(['2.2', '2.1'] as const).map(wcagEdition => ({
    name: 'W3C WCAG ' + wcagEdition, brand: /\bwcag(?=\b|\d)/i, wcagEdition,
    index: 'https://www.w3.org/WAI/WCAG' + wcagEdition.replace('.', '') + '/Understanding/',
    page: new RegExp('^/WAI/WCAG' + wcagEdition.replace('.', '') + '/Understanding/[a-z0-9-]+(?:\\.html)?$'),
  })),
  ...(['es','en'] as const).flatMap(lang => {
    const base = 'https://support.apple.com' + (lang === 'es' ? '/es-es' : '') + '/guide/'
    return [
      { name:'Apple iPad', apple:'ipad' as const, navigation:'include' as const, brand:/\b(?:ipad(?:os)?|apple pencil)\b/i, index:base+'ipad/toc/ipados', editionSelector:base+'ipad/welcome/ipados', lang, bytes:1_100_000 },
      { name:'Apple Safari', apple:'safari' as const, navigation:'include' as const, brand:/\bsafari\b/i, index:base+'safari/toc/mac', editionSelector:base+'safari/welcome/mac', lang },
    ]
  }),
]

const maximumBytes = 800_000
const hour = 3_600_000
const stop = new Set(('a an about and are as at can code command current difference different do doc docs documentation example examples explain find for from guide how i in is it language latest library list manual me most new of official on or page please program programming reference release releases search show software support syntax technical the their this to tutorial use using version what when which with without ' +
  'como cual cuales comando con cual de del desde diferencia documentacion el en entre es esta este explicar guia hacer hay la lenguaje las libreria lista los manual mas me mi oficial o para por que referencia sin sobre su una uno usar uso ultima versiones y ' +
  'html https sqlite sqlite3 python python3 git postgresql postgres apple safari ipad ipados site www com org index current bookindex docker compose wcag w3c javascript ecmascript mdn js').split(/\s+/))
const equivalent: Record<string,string> = { perfil:'profile', perfiles:'profile', servicio:'service', enfoque:'focus', foco:'focus', apariencia:'appearance', compatibilidad:'compatibility', compatible:'compatibility', supported:'compatibility', modelo:'model', atajo:'shortcut', teclado:'keyboard', gesto:'gesture', rama:'branch', indice:'index', bloqueo:'lock', concurrencia:'concurrency', transaccion:'transaction', ruta:'path', modulo:'module', archivo:'file', copia:'copy', respaldo:'backup', tabla:'table', funcion:'function', directorio:'directory', registro:'log', ventana:'window' }

function terms(text: string): string[] {
  // Match the terminology of both editions of the iPad manual. Picture-in-picture and
  // switching between apps are different tasks from using two apps together.
  const windowing = /\b(?:multitarea|multitasking)\b/i.test(text) && /\b(?:dos|varias|two|multiple) (?:apps|aplicaciones|windows|ventanas)\b/i.test(text)
    || /\b(?:varias ventanas (?:al mismo tiempo|a la vez)|multiple windows (?:at once|at the same time))\b/i.test(text)
  const tokens = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z][a-z\d]*/g) ?? []
  const kept = new Set<string>(windowing ? ['window', 'multitasking'] : [])
  for (let word of tokens) {
    if (word.length < 2 || stop.has(word)) continue
    word = equivalent[word] ?? word
    if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0,-1)
    if (!stop.has(word)) kept.add(equivalent[word] ?? word)
  }
  return [...kept]
}

interface Entry { title: string; url: string; label: string[]; slug: string[]; edition?: string; editionIndex?: boolean; safariSection?: boolean; symbols?: string[] }
function entries(html: string, catalog: Catalog): Entry[] {
  const index = new URL(catalog.index)
  const unique = new Map<string,Entry>()
  const catalogLocale = catalog.lang === 'es' ? 'es-es' : 'en-us'
  htmlToText(html,index.href,(raw, target) => {
    if (unique.size >= 12_000 || raw.length > 300 || target.length > 1200) return
    let url: URL
    try { url = new URL(target) } catch { return }
    if (url.origin !== index.origin || url.username || url.password || url.pathname === index.pathname) return
    if (catalog.apple) {
      const page = appleGuidePage(url.href)
      if (!page || page.guide !== catalog.apple || page.locale !== catalogLocale) return
      url.search = '' // appleGuidePage already allowed only campaign parameters. Never fetch or cite those.
      if (page.article === 'welcome' || page.article === 'toc') return
    } else if (url.search || !catalog.page?.test(url.pathname)) return
    const title = raw.replace(/\s+/g,' ').trim()
    const key = url.href + '\n' + title
    if (title && !unique.has(key)) unique.set(key, { title, url:url.href, label:terms(title), slug:terms(url.pathname.split('/').filter(Boolean).at(-1) ?? '') })
  }, catalog.navigation)
  if (catalog.apple === 'ipad' || (catalog.apple && index.href === catalog.editionSelector)) {
    // In the iPad index chapters inherit the app named by the section button controlling their list.
    // The welcome page also contains the edition selector. Only the actual anchor/option targets count.
    const safariLists = new Set<string>()
    const safariLinks = new Set<string>()
    const selectorPage = index.href === catalog.editionSelector
    let depth = 0, ignored = 0, selector = 0, label = 0, list = 0
    let controls = '', name = ''
    const parser = new Parser({
      onopentag(tag, attrs) {
        depth++
        if (ignored) return
        if (['template','noscript','script','style'].includes(tag)) { ignored = depth; return }
        if (catalog.apple === 'ipad') {
          if (tag === 'button' && attrs['aria-controls'] && attrs['aria-controls'].length < 160) {
            label = depth
            controls = attrs['aria-controls']
            name = ''
          }
          if (!list && tag === 'ul' && safariLists.has(attrs.id ?? '')) list = depth
          if (list && tag === 'a' && attrs.href && attrs.href.length <= 1200 && safariLinks.size < 12000) {
            try {
              const href = new URL(attrs.href, index)
              if (appleGuidePage(href.href)?.locale === catalogLocale) { href.search = ''; safariLinks.add(href.href) }
            } catch { /* malformed index entry */ }
          }
        }
        if (!selectorPage) return
        if (tag === 'select' && attrs.id === 'version-dropdown') selector = depth
        if (tag !== 'option' || !selector || depth !== selector + 1 || 'disabled' in attrs) return
        const raw = attrs['data-direct-url']
        if (!raw || raw.length > 1200 || unique.size >= 12_000) return
        let url: URL
        try { url = new URL(raw,index) } catch { return }
        const page = appleGuidePage(url.href)
        if (!page?.application || !page.platform || page.article !== 'welcome' || page.guide !== catalog.apple ||
          page.locale !== catalogLocale || url.hash) return
        url.search = ''
        unique.set(url.href,{title:'',url:url.href,label:[],slug:[],editionIndex:true})
      },
      ontext(text) {
        if (!ignored && label && name.length <= 80) name += text.slice(0,81)
      },
      onclosetag() {
        if (depth === label) {
          if (name.trim().toLowerCase() === 'safari' && safariLists.size < 24) safariLists.add(controls)
          label = 0
        }
        if (depth === list) list = 0
        if (depth === selector) selector = 0
        if (depth === ignored) ignored = 0
        depth--
      },
    })
    parser.end(html)
    for (const row of unique.values()) {
      if (safariLinks.has(row.url) || /\bsafari\b/i.test(row.title)) row.safariSection = true
    }
  }
  if (!unique.size) throw new SyntaxError('El índice oficial no contenía entradas de documentación reconocibles.')
  return [...unique.values()]
}

const indexContentType = {
  'swift-book': 'application/json',
  mdn: 'application/json',
  sphinx: 'application/octet-stream',
} as const

function parseCatalog(catalog: Catalog, body: string, bytes: Buffer): Entry[] {
  if (catalog.format === 'sphinx' || catalog.format === 'mdn') {
    const rows = catalog.format === 'sphinx' ? pythonSymbols(bytes) : mdnSymbols(body)
    return rows.map(row => ({...row, label: [], slug: []}))
  }
  if (catalog.format === 'swift-book') {
    const rows = catalog.chapter ? swiftHeadings(body, catalog.chapter) : swiftChapters(body)
    return rows.map(ch => ({...ch, label: terms(ch.title), slug: terms(new URL(ch.url).pathname.split('/').pop() ?? '')}))
  }
  return entries(body, catalog)
}

function ranked(query: string[], catalog: Catalog, rows: Entry[], criterion?: string, limit = 3): SearchHit[] {
  const pages = new Map<string,{score:number; row:Entry}>()
  for (const row of rows) {
    if (criterion && row.title.match(/^\s*(\d+\.\d+\.\d+)\b/)?.[1] !== criterion) continue
    const labels = query.filter(t => row.label.includes(t))
    const slugs = query.filter(t => row.slug.includes(t))
    if (query.includes('safari') && !labels.some(t => t !== 'safari') && !slugs.some(t => t !== 'safari')) continue
    const matched = new Set([...labels,...slugs])
    // One precise command, module or indexed term is sufficient. A shared descriptive word alone is weak.
    if (query.includes('compatibility')) {
      // A page about pairing a stylus cannot establish which models support it.
      const subjects = query.filter(t => !['compatibility','model','pro'].includes(t))
      if (!row.label.includes('compatibility') || (subjects.length && !subjects.some(t => labels.includes(t)))) continue
    }
    const exact = (row.label.length === 1 && labels.length === 1) || (row.slug.length === 1 && slugs.length === 1)
    if (!criterion && (!matched.size || (matched.size < 2 && !exact))) continue
    const score = (criterion ? 3 : 0) + 3*matched.size + labels.length/Math.max(1,row.label.length) + slugs.length/Math.max(1,row.slug.length)
    const page = row.url.split('#')[0]!
    if (score > (pages.get(page)?.score ?? 0)) pages.set(page,{score,row})
  }
  return [...pages.values()].sort((a,b) => b.score-a.score || a.row.title.localeCompare(b.row.title)).slice(0,limit).map(({row}) => ({
    title: catalog.name + ' · ' + row.title, url:row.url, snippet:row.edition ? row.title + ' · Swift ' + row.edition : row.title, source:'official-docs:' + catalog.name.split(' ')[0]!.toLowerCase(), weight:1.48,
  }))
}

interface Flight { work: Promise<Entry[] | undefined>; stop: AbortController; readers: number }
/** Fixed public indexes. Cache only their entries, never searches, user IDs or retrieved answers. */
export class OfficialDocs {
  private readonly cache = new Map<string,{until:number; rows:Entry[]}>()
  private readonly inflight = new Map<string,Flight>()
  private readonly fetchIndex: typeof safeFetch
  private readonly clock: () => number
  constructor(fetchIndex = safeFetch, clock = Date.now) { this.fetchIndex = fetchIndex; this.clock = clock }

  private async rows(catalog: Catalog, signal: AbortSignal): Promise<Entry[]> {
    signal.throwIfAborted()
    const key = catalog.index
    const saved = this.cache.get(key)
    if (saved && saved.until > this.clock()) return saved.rows
    this.cache.delete(key)
    let flight = this.inflight.get(key)
    if (!flight || flight.stop.signal.aborted) {
      const stop = new AbortController()
      const budget = AbortSignal.any([stop.signal,AbortSignal.timeout(2_500)])
      const byteLimit = catalog.bytes ?? maximumBytes
      const format = catalog.format ? indexContentType[catalog.format] : 'text/html'
      const headers = { accept: format, 'user-agent': 'FaroResearch/1.0 (+https://luumlabs.com)',
        ...(catalog.apple ? appleGuideHeaders(key) : {}) }
      const request = this.fetchIndex(key,{ signal:budget, redirect:'error', headers },byteLimit).then(({res,body,bytes,url}) => {
        budget.throwIfAborted()
        if (!res.ok) throw new SearchHttpError('El índice documental', res.status)
        if (url !== key || res.headers.get('content-type')?.toLowerCase().split(';')[0]?.trim() !== format || bytes.length >= byteLimit) {
          throw new SyntaxError('El índice documental cambió de formato, dirección o tamaño.')
        }
        const rows = parseCatalog(catalog, body, bytes)
        if (!rows.length && !catalog.chapter) throw new SyntaxError('El índice documental no contiene capítulos reconocibles.')
        budget.throwIfAborted()
        this.cache.set(key,{rows,until:this.clock()+hour})
        return rows
      })
      const work = withinBudget<Entry[]|undefined>(request,budget,undefined)
      flight = {stop,work,readers:0}
      this.inflight.set(key,flight)
      const finished = () => { if (this.inflight.get(key)?.work === work) this.inflight.delete(key) }
      void work.then(finished,finished)
    }
    flight.readers++
    try {
      const rows = await withinBudget(flight.work,signal,undefined)
      signal.throwIfAborted()
      if (!rows) throw new DOMException('Expiró el plazo del índice documental.','TimeoutError')
      return rows
    } finally {
      if (--flight.readers === 0) flight.stop.abort()
    }
  }

  /** Enrich a compound topic from actual DocC headings. Three chapters bound the lookup; only their public
   * headings enter the index cache. The final read uses the same scoped URL and matches its document identity. */
  private async swiftHits(topic: string, catalog: Catalog, rows: Entry[], signal: AbortSignal, accept: (s: string) => boolean): Promise<SearchHit[]> {
    const keywords = swiftKeywords(topic)
    const subjects = terms(swiftSubjects(topic).join(' ')).filter(w => w !== 'swift')
    const chapters = ranked(subjects,catalog,rows,undefined,6).filter(h => accept(h.url))
    if (chapters.length <= 1 || keywords.length < 2) return chapters.slice(0,3)
    const allChapters = new Set(rows.flatMap(r => r.label))
    // Exact subject chapters get a place alongside the lexically strongest chapter. A long page title containing
    // several broad terms can otherwise hide the chapter that actually explains the specific concept.
    const direct = chapters.filter(h => rows.some(r => r.url === h.url && r.label.length === 1 && subjects.includes(r.label[0]!)))
    const candidates = [...new Map([...direct,...chapters].map(h => [h.url,h])).values()].slice(0,3)
    const findings = await Promise.all(candidates.map(async hit => {
      const index = swiftRenderUrl(hit.url)
      if (!index || !accept(index)) return
      const headings = await this.rows({...catalog,index,chapter:hit.url,bytes:1_000_000},signal)
      let best: {heading:Entry;score:number} | undefined
      for (const heading of headings) {
        const tokens = swiftKeywords(heading.title)
        const matches = keywords.filter(w => tokens.includes(w))
        const precise = matches.filter(w => !allChapters.has(w))
        if (!matches.length || (keywords.some(w => !allChapters.has(w)) && !precise.length)) continue
        const score = 2*matches.length + 4*precise.length + 4*matches.length/Math.max(1,tokens.length) - 0.3*(tokens.length-matches.length)
        if (!best || score > best.score) best = {heading,score}
      }
      return best && {score:best.score,hit:{...hit,title:hit.title+' · '+best.heading.title,url:best.heading.url,snippet:hit.snippet+' · '+best.heading.title}}
    }).map(p => p.catch(() => undefined)))
    signal.throwIfAborted()
    const verified = findings.filter(f => f !== undefined).sort((a,b) => b.score-a.score).map(f => f.hit)
    return verified.length ? verified : chapters.slice(0,3)
  }

  async search(query: string, acceptUrl: (url: string) => boolean, domains: string[], signal: AbortSignal, lang: 'en'|'es' = 'en'): Promise<SearchHit[]> {
    const queryText = query.slice(0,1800)
    if (/(?:^|\s)(?:\/?r\/)[a-z0-9_]+\b/i.test(queryText)) return []
    const scope = searchDomainScope(queryText,domains)
    if (scope.empty) return []
    const topic = scope.topic
    const words = terms(topic)
    const appleEdition = appleGuideEdition(topic)
    const platform = appleGuidePlatform(topic)
    // These catalogs describe today's manuals. A question naming an older release needs a versioned source.
    const versioned = /\b(?:sqlite|python|git|swift|javascript|ecmascript|mdn|postgres(?:ql)?|docker(?:\s+compose)?|ipados|ipad|ios|macos|safari|version|versi[oó]n|release|edition|edici[oó]n)\s*[:=-]?\s*v?\d+\b|\bv?\d+\.\d+(?:\.\d+)?\b|\b(?:19|20)\d{2}\b/i
    const wcagRelease = /\bwcag\s*(2\.[12])(?![\w.])/i.exec(topic)
    // A WCAG success criterion is stable within its edition (e.g. WCAG 2.2 SC 2.4.13).
    const criterion = /\bwcag(?=\b|\d)/i.test(topic) ? /\b(?:success criterion|criterion|criterio(?: de (?:éxito|exito|conformidad))?|sc)\s*[:#]?\s*(\d+\.\d+\.\d+)(?![\w.])/i.exec(topic) : null
    const editionOnly = criterion ? topic.replace(criterion[0], '') : topic
    const unversionedTopic = wcagRelease ? editionOnly.replace(wcagRelease[0], 'WCAG') : editionOnly
    if ((!words.length && !criterion) || (!appleEdition && versioned.test(unversionedTopic)) || appleEdition?.ambiguous || /\bwcag\s*\d+/i.test(unversionedTopic)) return []
    const selected = catalogs.filter(catalog => {
      const host = new URL(catalog.index).hostname
      if (catalog.format === 'swift-book' && swiftHomonym(topic)) return false
      if (catalog.format === 'mdn' && /\bES(?:[3-9]|20\d{2})\b/i.test(topic)) return false
      if ((catalog.format === 'sphinx' || catalog.format === 'mdn') && symbolHomonym(topic)) return false
      if (appleEdition && catalog.apple !== appleEdition.guide) return false
      if (platform && catalog.apple && catalog.apple !== platform) return false
      if (criterion && !catalog.wcagEdition) return false
      if (wcagRelease && catalog.wcagEdition !== wcagRelease[1]) return false
      if (catalog.wcagEdition && catalog.wcagEdition !== (wcagRelease?.[1] ?? '2.2')) return false
      return (!catalog.lang || catalog.lang === lang) && scope.accept(catalog.index) && acceptUrl(catalog.index) &&
        (!!appleEdition || catalog.brand.test(topic) || scope.domains.some(d => withinDomain(host,d)))
    }).slice(0,2)
    const answers = await Promise.allSettled(selected.map(async catalog => {
      const accept = (url: string) => scope.accept(url) && acceptUrl(url)
      if (catalog.format === 'sphinx' || catalog.format === 'mdn') {
        // For Python keep the previous library index as a bounded fallback for prose-only subjects.
        const fallback = 'https://docs.python.org/3/library/index.html'
        try {
          const rows = await this.rows(catalog, signal)
          const indexed = rows.filter((row): row is Entry & {symbols: string[]} => !!row.symbols)
          const hits = symbolHits(topic, words, indexed, catalog.name, accept)
          if (hits.length || catalog.format !== 'sphinx' || !accept(fallback)) return hits
        } catch (error) {
          signal.throwIfAborted()
          if (catalog.format !== 'sphinx' || !accept(fallback)) throw error
        }
        const rows = await this.rows({...catalog, index: fallback, format: undefined, bytes: maximumBytes}, signal)
        return ranked(words, catalog, rows).filter(hit => accept(hit.url))
      }
      if (catalog.apple) {
        // The versioned welcome page also contains its edition's index; two bounded requests suffice.
        const budget = AbortSignal.any([signal, AbortSignal.timeout(2_500)])
        const index = appleEdition ? catalog.editionSelector! : catalog.index
        if (!accept(index)) return []
        const rows = await this.rows({...catalog,index}, budget)
        const withinSafari = catalog.apple === 'ipad' && /\bsafari(?=\b|\d)/i.test(topic)
        const pages = (rows: Entry[]) => {
          const eligible = rows.filter(row => !row.editionIndex && accept(row.url) && (!appleEdition || matchesAppleGuideEdition(row.url, appleEdition)))
          if (!withinSafari) return ranked(words, catalog, eligible)
          // Titles in this edition may name only the action and browser data. A chapter about
          // hiding distractions while browsing cannot answer a request to clear that data.
          const action = /^(?:clear|erase|delete|remove|borrar|borra|eliminar|elimina)$/
          const clearing = words.some(word => action.test(word))
          const normalized = (w: string) => action.test(w) ? 'clear' : w
          const safariRows = eligible.filter(row => row.safariSection && (!clearing || row.label.some(word => action.test(word))))
            .map(row => ({...row,label:[...row.label.map(normalized),'safari']}))
          return ranked([...words.map(normalized),'safari'], catalog, safariRows)
        }
        const hits = pages(rows)
        if (!appleEdition || hits.length) return hits
        const alternate = rows.find(row => row.editionIndex && accept(row.url) && matchesAppleGuideEdition(row.url, appleEdition))
        return alternate ? pages(await this.rows({...catalog, index: alternate.url}, budget)) : []
      }
      const rows = await this.rows(catalog,signal)
      const swift = catalog.format === 'swift-book'
      const stable = swift && /\b(?:stable|estable)\b/i.test(topic)
      const eligible = stable ? rows.filter(r => r.edition && !/beta|alpha|preview|nightly|snapshot|rc/i.test(r.edition)) : rows
      if (swift) return this.swiftHits(topic,catalog,eligible,signal,accept)
      return ranked(words,catalog,eligible,criterion?.[1]).filter(h => accept(h.url))
    }))
    const hits = answers.flatMap(a => a.status === 'fulfilled' ? a.value : [])
    if (!hits.length && answers.some(a => a.status === 'rejected')) throw answers.find(a => a.status === 'rejected')!.reason
    return hits
  }
}
export const officialDocs = new OfficialDocs()
