import { DomHandler, DomUtils, Parser } from 'htmlparser2'
import { matchedPassageTerms, searchPassage } from './search-passage.ts'

type HtmlNode = DomHandler['root']['children'][number]
type Element = Extract<HtmlNode, { attribs: Record<string, string> }>
const limitReached = Symbol('document limit')
const excluded = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe', 'nav', 'aside', 'footer', 'svg', 'form', 'dialog'])
const sectionBoundary = new Set(['section', 'article', 'dl'])
const blocks = new Set(['section', 'article', 'div', 'p', 'blockquote', 'br', 'pre', 'dt', 'dd', 'li', 'tr', 'figcaption'])

class BoundedDocument extends DomHandler {
  private nodes = 0
  protected override addNode(node: HtmlNode): void {
    if (++this.nodes > 60_000 || this.tagStack.length > 128) throw limitReached
    super.addNode(node)
  }
}

function fragmentOf(requestedUrl: string, finalUrl: string): string | undefined {
  if (requestedUrl.length > 16_384 || finalUrl.length > 16_384) return
  try {
    const source = new URL(requestedUrl)
    const final = new URL(finalUrl)
    const id = decodeURIComponent(source.hash.slice(1))
    if (!/^https?:$/.test(source.protocol) || source.username || source.password || !id || id.length > 512 || id.includes(':~:')) return
    if (final.hash && decodeURIComponent(final.hash.slice(1)) !== id) return
    source.hash = final.hash = ''
    if (source.href === final.href) return id
  } catch { /* malformed URL or fragment */ }
}

function invisible(el: Element): boolean {
  const attrs = el.attribs
  return excluded.has(el.name) || 'hidden' in attrs || attrs['aria-hidden']?.toLowerCase() === 'true' ||
    attrs.role === 'navigation' || /(?:^|\s)headerlink(?:\s|$)/.test(attrs.class ?? '') ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attrs.style ?? '')
}

const heading = (el: Element) => /^h[1-6]$/.test(el.name) ? Number(el.name[1]) : 0

type Section = { nodes: HtmlNode[]; headingLevel?: number; definition?: Element; adjacent?: boolean }

/** Headings own their following siblings up to the next equal/higher heading. A definition owns its dd entries. */
function sectionOf(anchor: Element): Section | undefined {
  let target = anchor
  for (let el: Element | undefined = anchor; el; el = el.parent && 'attribs' in el.parent ? el.parent : undefined) {
    if (invisible(el)) return
    if (target === anchor && (heading(el) || el.name === 'dt')) target = el
  }
  // A legacy named anchor may stand immediately before the heading instead of inside it.
  if ((target.name === 'a' || target.name === 'span') && !DomUtils.textContent(target).trim()) {
    let next = target.next
    while (next?.type === 'comment' || (next?.type === 'text' && !next.data.trim())) next = next.next
    if (!next || !('attribs' in next) || !(heading(next) || next.name === 'dt') || invisible(next)) return
    target = next
  }

  const level = heading(target)
  if (!level && target.name !== 'dt') {
    return ['section', 'article', 'div', 'p', 'dd', 'li', 'pre'].includes(target.name) ? { nodes: [target] } : undefined
  }
  const nodes: HtmlNode[] = [target]
  let hasDefinition = false
  for (let next = target.next; next; next = next.next) {
    if ('attribs' in next) {
      if (target.name === 'dt') {
        if (next.name === 'dt' && !hasDefinition) continue // Consecutive terms can share a definition.
        if (next.name !== 'dd') break
        hasDefinition = true
      }
      if (level && heading(next) && heading(next) <= level) break
    } else if (target.name === 'dt' && next.type === 'text' && next.data.trim()) break
    nodes.push(next)
  }
  return { nodes, headingLevel: level, definition: target.name === 'dt' ? target : undefined }
}

function readableText({ nodes, headingLevel, adjacent }: Section, skipLinks = false): string | undefined {
  const parts: string[] = []
  let hasBody = false
  let chars = 0
  let end = false
  function visit(node: HtmlNode, inTitle: boolean): void {
    if (node.type === 'text') {
      chars += node.data.length
      if (chars > 120_000) {
        end = true
        return
      }
      if (!inTitle && !hasBody) hasBody = /[\p{L}\p{N}]/u.test(node.data)
      parts.push(node.data.replace(/\s+/gu, ' '))
      return
    }
    if (!('attribs' in node) || invisible(node) || (skipLinks && node.name === 'a' && node.attribs.href)) return
    const level = heading(node)
    if ((headingLevel && level && level <= headingLevel && node !== nodes[0]) || (adjacent && (level || sectionBoundary.has(node.name)))) {
      end = true
      return
    }
    const title = Boolean(level) || node.name === 'dt'
    const block = title || blocks.has(node.name)
    if (block) parts.push('\n')
    for (const child of node.children) {
      visit(child, inTitle || title)
      if (end) break
    }
    if (block) parts.push('\n')
  }
  for (const node of nodes) {
    visit(node, false)
    if (end) break
  }
  if (!hasBody || chars > 120_000) return
  return parts.join('').replace(/[^\S\n]+/gu, ' ').replace(/ *\n[ \n]*/g, '\n').trim()
}

/** Manuals may follow a definition list with paragraphs on its behavior. Only look beside that list,
 * within its own named section. Another definition or subsection bounds the adjacent explanation. */
function adjacentExplanations(term: Element): { id: string; runs: HtmlNode[][] } | undefined {
  const list = term.parent
  if (!list || !('attribs' in list) || list.name !== 'dl') return
  const owner = list.parent
  if (!owner || !('attribs' in owner) || !(owner.name === 'section' || (owner.name === 'div' && owner.attribs.class?.split(/\s+/).includes('section')))) return
  const title = owner.children.find((n): n is Element => 'attribs' in n && Boolean(heading(n)))
  const id = owner.attribs.id || (title && !invisible(title) && title.attribs.id)
  if (!id || id.length > 512 || id.includes(':~:')) return
  function boundary(node: HtmlNode): boolean {
    return 'attribs' in node && (Boolean(heading(node)) || sectionBoundary.has(node.name))
  }
  const before: HtmlNode[] = []
  const after: HtmlNode[] = []
  for (let n = list.prev; n && !boundary(n); n = n.prev) before.push(n)
  for (let n = list.next; n && !boundary(n); n = n.next) after.push(n)
  return { id, runs: [before.reverse(), after] }
}

export interface HtmlFragmentReading { url: string; excerpt: string }

/** Read a published HTML fragment only when the response is the same document and the section contains visible prose. */
export function htmlFragmentPassage(html: string, requestedUrl: string, finalUrl: string, query: string, limit: number, skipLinks = false): HtmlFragmentReading | undefined {
  if (html.length > 1_500_000 || !Number.isSafeInteger(limit) || limit < 8) return
  const id = fragmentOf(requestedUrl, finalUrl)
  if (!id) return
  const document = new BoundedDocument()
  try {
    new Parser(document).end(html)
    const anchors = (fragment: string) => DomUtils.findAll(el => el.attribs.id === fragment || (el.name === 'a' && el.attribs.name === fragment), document.dom)
    const matches = anchors(id)
    if (matches.length !== 1) return
    const section = sectionOf(matches[0]!)
    if (!section) return
    const text = readableText(section, skipLinks)
    if (!text) return
    const exact = { url: requestedUrl, excerpt: searchPassage(text, query, limit) }
    const context = section.definition && adjacentExplanations(section.definition)
    if (!context || anchors(context.id).length !== 1) return exact
    const explicit = matchedPassageTerms(query, text)
    let best = exact
    // One incidental extra word in neighboring prose is insufficient.
    let bestGain = 1
    for (const nodes of context.runs) {
      const adjacent = readableText({ nodes, adjacent: true }, skipLinks)
      if (!adjacent) continue
      const excerpt = searchPassage(adjacent, query, limit)
      const terms = matchedPassageTerms(query, excerpt)
      const gain = [...terms].filter(term => !explicit.has(term)).length
      if (gain <= bestGain || terms.size < explicit.size) continue
      const cited = new URL(requestedUrl)
      cited.hash = encodeURIComponent(context.id)
      best = { url: cited.href, excerpt }
      bestGain = gain
    }
    return best
  } catch (error) {
    if (error !== limitReached) throw error
  }
}
