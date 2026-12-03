import { extractArticle, type ArticleDoc, type ArticleFacts, type Block } from './article.ts'
import type { Run } from '../../../shared/articles.ts'

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

function codePoint(ref: string): string | undefined {
  const n = /^x[0-9a-f]+$/i.test(ref) ? parseInt(ref.slice(1), 16) : /^\d+$/.test(ref) ? Number(ref) : NaN
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : undefined
}

/** `&amp;`, `&#233;`, `&#xe9;` as the characters they stand for; an unknown one stays as written. */
export const decodeEntities = (s: string) => s.replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (e.startsWith('#') ? codePoint(e.slice(1)) ?? m : m))

/*
 * Reading a page is one walk over its HTML. The page is whatever a site chose to send (up to 3 MB), and a pattern
 * that looks for «<nav … </nav>» or «<a … >» starts over at every «<nav» or «<» that never closes: 400 KB of them
 * held the whole server for 15 s (no timer interrupts a regex). So nothing here retries from each opening: every
 * step moves forward through the text once, and a closing that does not exist is looked for once, not per opening.
 */

/** ASCII letters lowered, every index where it was (toLowerCase() can change the length of a string). */
export const lowerAscii = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** Drops each `<name … </name>` block (the nearest closing), for the names given; an opening never closed stays. */
function dropBlocks(html: string, names: string[]): string {
  const lower = lowerAscii(html)
  // Where each name closes for the last time: an opening after it has no closing, and is not looked for.
  const last = new Map(names.map((n) => [n, lower.lastIndexOf(`</${n}>`)]))
  if (![...last.values()].some(end => end >= 0)) return html
  const out: string[] = []
  let kept = 0
  let from = 0
  for (let lt = lower.indexOf('<', from); lt !== -1; lt = lower.indexOf('<', from)) {
    const name = names.find((n) => lower.startsWith(n, lt + 1))
    if (!name || last.get(name)! <= lt) {
      from = lt + 1
      continue
    }
    const end = lower.indexOf(`</${name}>`, lt + 1 + name.length) + name.length + 3
    out.push(html.slice(kept, lt), ' ')
    from = kept = end
  }
  out.push(html.slice(kept))
  return out.join('')
}

function dropComments(html: string): string {
  const last = html.lastIndexOf('-->')
  const out: string[] = []
  let kept = 0
  let from = 0
  for (let lt = html.indexOf('<!--', from); lt !== -1 && last >= lt + 4; lt = html.indexOf('<!--', from)) {
    const end = html.indexOf('-->', lt + 4) + 3
    out.push(html.slice(kept, lt), ' ')
    from = kept = end
  }
  out.push(html.slice(kept))
  return out.join('')
}

/**
 * Walks the tags of `html` once: the text between them is kept, and `tag` says what stands for each one (and, for a
 * tag that takes more than itself, where to go on from). A tag is «<» followed by a letter, «/», «!» or «?», up to
 * the next «>»; a «<» in running text («3 < 5») is text. After the last «>» nothing is a tag.
 */
function walkTags(html: string, tag: (lt: number, gt: number) => { text: string; next?: number }): string {
  const out: string[] = []
  let at = 0
  // The next «>», looked for again only once the walk has passed it: a run of «<» never searches the same stretch twice.
  let gt = -2
  let from = 0
  for (let lt = html.indexOf('<', from); lt !== -1; lt = html.indexOf('<', from)) {
    if (gt !== -1 && gt < lt) gt = html.indexOf('>', lt + 1)
    if (gt === -1) break
    if (!/[a-zA-Z/!?]/.test(html[lt + 1] ?? '')) {
      from = lt + 1
      continue
    }
    const r = tag(lt, gt)
    out.push(html.slice(at, lt), r.text)
    from = at = r.next ?? gt + 1
  }
  out.push(html.slice(at))
  return out.join('')
}

/** Readable text from HTML: drops scripts/styles/nav chrome, keeps headings, list items and link targets. */
export function htmlToText(html: string, base?: string, onLink?: (label: string, url: string) => void, navigation: 'skip'|'include' = 'skip', markLinks = false): { title: string; text: string } {
  const lowerAll = lowerAscii(html)
  const titleAt = lowerAll.indexOf('<title')
  const titleOpen = titleAt === -1 ? -1 : lowerAll.indexOf('>', titleAt + 6)
  const titleClose = titleOpen === -1 ? -1 : lowerAll.indexOf('</title>', titleOpen + 1)
  const title = (titleClose === -1 ? '' : html.slice(titleOpen + 1, titleClose)).replace(/\s+/g, ' ').trim()
  const bodyAt = lowerAll.indexOf('<body')
  const bodyEnd = lowerAll.lastIndexOf('</body>')
  let body = bodyAt !== -1 && bodyEnd >= bodyAt + 5 ? html.slice(bodyAt, bodyEnd + 7) : html
  body = dropBlocks(dropComments(dropBlocks(body, ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'head'])), navigation === 'include' ? ['footer'] : ['nav', 'footer', 'aside'])
  const lower = lowerAscii(body)
  const lastLinkEnd = lower.lastIndexOf('</a>')
  body = walkTags(body, (lt, gt) => {
    const tag = lower.slice(lt + 1, gt)
    // A link with an address and words: «words (address)». Its opening tag holds the address; the last one wins.
    if (tag[0] === 'a' && /\s/.test(tag[1] ?? '') && lastLinkEnd > gt) {
      let href: string | undefined
      const attrs = body.slice(lt + 2, gt)
      for (const m of attrs.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
        if (m[1]!.toLowerCase() === 'href') href = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
      }
      if (href?.startsWith('#')) href = undefined
      if (href) {
        const end = lower.indexOf('</a>', gt + 1)
        const label = walkTags(body.slice(gt + 1, end), () => ({ text: '' })).trim()
        let url = href
        try {
          url = new URL(href, base).toString()
        } catch {}
        if (label && onLink && url.startsWith('http')) onLink(decodeEntities(label), url)
        return { text: !label ? ' ' : url.startsWith('http') ? (markLinks ? `[${label}](${url})` : `${label} (${url})`) : label, next: end + 4 }
      }
    }
    if (/^h[1-6]/.test(tag)) return { text: `\n\n${'#'.repeat(Number(tag[1]))} ` }
    if (/^\/h[1-6]$/.test(tag)) return { text: '\n' }
    if (tag.startsWith('li')) return { text: '\n- ' }
    if (/^(br|\/p|\/div|\/tr|\/section|\/article|\/li)/.test(tag)) return { text: '\n' }
    return { text: ' ' }
  })
  const text = decodeEntities(body)
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((l, i, arr) => l || (arr[i - 1] ?? '') !== '')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}

function renderRuns(runs: readonly Run[], markLinks: boolean): string {
  return runs
    .map((r) => {
      let t = r.s
      if (r.b) t = `**${t}**`
      if (r.i) t = `*${t}*`
      if (r.href) return markLinks ? `[${t}](${r.href})` : `${t} (${r.href})`
      return t
    })
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function renderBlock(b: Block, markLinks: boolean): string {
  switch (b.t) {
    case 'h':
      return `${'#'.repeat(b.level)} ${renderRuns(b.runs, markLinks)}`
    case 'p':
      return renderRuns(b.runs, markLinks)
    case 'quote':
      return `> ${renderRuns(b.runs, markLinks)}`
    case 'li':
      return `${'  '.repeat(b.depth)}${b.ordered ? '1.' : '-'} ${renderRuns(b.runs, markLinks)}`
    case 'pre':
      return `\`\`\`\n${b.s}\n\`\`\``
    case 'figure':
      return b.caption ? `[Imagen: ${b.caption}]` : ''
    case 'hr':
      return '---'
  }
}

export interface ExtractedPage {
  title: string
  text: string
  article: boolean
  restricted?: true
  edition?: { published?: string; lang?: string }
  facts?: ArticleFacts
}

/**
 * Clean Markdown extraction for research: tries Faro's linear-time `extractArticle` first so articles lose menus,
 * sidebars and cookie boilerplate while preserving author, date, headings, quotes, lists and code blocks; falls back
 * to `htmlToText` for non-article pages (directories, catalogs, dashboards, short pages).
 */
export function extractPageMarkdown(html: string, base: string, mode: 'article' | 'full' | 'news' = 'article', includeEdition = false, markLinks = false): ExtractedPage {
  let edition: ExtractedPage['edition']
  let restricted: true | undefined
  let fallbackFacts: ArticleFacts | undefined
  if (mode !== 'full' && html.length <= 2_000_000) {
    try {
      const result = extractArticle(html, base, Date.now(), mode === 'news')
      const { facts, doc } = result
      if (mode === 'news') fallbackFacts = facts
      restricted = result.restricted
      if (includeEdition) edition = { published: result.publicationDate, lang: facts.lang }
      // Short news dispatches still carry an author, block quotations and photo captions.
      const shortNews = mode === 'news' && doc?.blocks.some(block => block.t === 'p' || block.t === 'quote')
      if (doc && (shortNews || (facts.readable && doc.blocks.length >= 2))) {
        const meta: string[] = []
        if (facts.byline) meta.push(`Autor: ${facts.byline}`)
        if (facts.published) meta.push(`Publicación: ${facts.published.slice(0, 10)}`)
        if (facts.modified) meta.push(`Actualización: ${facts.modified.slice(0, 10)}`)
        if (facts.minutes) meta.push(`${facts.minutes} min de lectura`)
        const body = doc.blocks.map(block => renderBlock(block, markLinks)).filter(Boolean).join('\n\n')
        const header = meta.length ? `${meta.join(' · ')}\n\n` : ''
        if (body.length >= 240 || shortNews) {
          return { title: doc.title, text: `${header}${body}`.trim(), article: facts.readable, facts, ...(restricted ? { restricted } : {}), ...(edition ? { edition } : {}) }
        }
      }
    } catch {}
  }
  const plain = htmlToText(html, base, undefined, 'skip', markLinks)
  return { title: plain.title, text: plain.text, article: false, ...(fallbackFacts ? { facts: fallbackFacts } : {}), ...(restricted ? { restricted } : {}), ...(edition ? { edition } : {}) }
}

export type { ArticleDoc, ArticleFacts }
