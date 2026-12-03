import { offerDeadline, stockState, type OfferSnapshot } from '../../../shared/product-offer.ts'
import { articleDates, calendarDate, type ArticleDates } from '../../../shared/article-dates.ts'
import type { Run } from '../../../shared/articles.ts'

/*
 * An article, read out of a page's HTML by Faro's own walk, without any library: what the page is (an article, a
 * product, a page), who wrote it and when, its language, and its body as plain blocks of text, never HTML. It runs
 * in a thread of its own with a time and memory ceiling (services/article-reader.ts), only for the cards of a visual
 * and for the reader she opens on one of them.
 *
 * The page is whatever a site chose to send. So:
 *  - one walk forward over its text: a tag is read once, and a closing that does not exist is looked for once, not
 *    from every opening (the lesson of tools/web.ts: a pattern that starts over at every «<» held the server 15 s);
 *  - a ceiling on everything: the HTML read, the tags, how deep they nest, the blocks, the text, the runs, the
 *    figures, the structured data;
 *  - what comes out is text and addresses: an address is an absolute http(s) one or it is left out, a picture is an
 *    address for the Mac to fetch later (never data:, never an SVG), and the words lose their control, direction and
 *    invisible characters. Nothing of the page is ever drawn as markup.
 *
 * The body is the first of these with at least 3 paragraphs and 600 characters of paragraph text: the articleBody of
 * its JSON-LD; the element marked itemprop=articleBody; the <article> with the most text; <main>; the container
 * whose own paragraphs weigh most. What is navigation, chrome, comments, hidden or drawn (nav, aside, footer,
 * header, svg, a class that says so) is never read as text.
 */

interface ProductFacts extends OfferSnapshot {
  title?: string
  image?: string
  price?: string
}

export interface ArticleFacts extends ArticleDates {
  product?: ProductFacts
  productListing?: true
  kind: 'article' | 'product' | 'page'
  /** Its author or authors, as one plain line. */
  byline?: string
  lang?: string
  dir?: 'ltr' | 'rtl'
  /** Faro's reader has a body for it. */
  readable: boolean
  /** Minutes to read it (1…120), only when readable. */
  minutes?: number
}

/** A block of an article as the Mac keeps it. A figure is an address the Mac fetches when she opens the reader. */
export type Block =
  | { t: 'h'; level: 2 | 3; runs: Run[] }
  | { t: 'p'; runs: Run[] }
  | { t: 'quote'; runs: Run[] }
  | { t: 'li'; ordered: boolean; depth: 0 | 1; runs: Run[] }
  | { t: 'pre'; s: string }
  | { t: 'figure'; src: string; caption?: string }
  | { t: 'hr' }

export interface ArticleDoc {
  v: 1
  title: string
  blocks: Block[]
  words: number
}

export const ARTICLE = {
  /** How much of a page is walked. */
  htmlChars: 2_000_000,
  blocks: 600,
  /** The words of the body, all its blocks together. */
  textChars: 120_000,
  runChars: 4_000,
  runsPerBlock: 200,
  /** Runs in the whole body: past them, the words go on without their bold, italics or link. */
  runs: 6_000,
  /** The addresses of its links, all together. */
  hrefChars: 60_000,
  preChars: 8_000,
  captionChars: 300,
  figures: 12,
  ldJsonChars: 65_536,
  ldJsonBlocks: 4,
  stackDepth: 256,
  tags: 60_000,
  wordsPerMinute: 220,
  titleChars: 300,
  bylineChars: 80,
} as const

// ── Words ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Control characters, the marks that change the direction of text and the invisible ones: none of them is a word. */
export const NOT_WORDS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g
/** What is dropped from running text without leaving a space: a soft hyphen, the invisible and direction marks. */
const INVISIBLE = /[­​-‏‪-‮⁠-⁩﻿]/g
/** What becomes a space: control characters. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  shy: '­', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', lsaquo: '‹', rsaquo: '›', middot: '·', bull: '•', copy: '©', reg: '®',
  trade: '™', deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', times: '×', divide: '÷',
  iexcl: '¡', iquest: '¿', ordf: 'ª', ordm: 'º', frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²',
  sup3: '³', micro: 'µ', prime: '′', Prime: '″', minus: '−', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø',
  szlig: 'ß', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ', oelig: 'œ', OElig: 'Œ', dagger: '†', larr: '←', rarr: '→',
  zwj: '', zwnj: '', lrm: '', rlm: '',
}
const MARKS: Record<string, string> = { acute: '́', grave: '̀', circ: '̂', uml: '̈', tilde: '̃', cedil: '̧', ring: '̊' }

function codePoint(ref: string): string | undefined {
  const n = /^x[0-9a-f]{1,6}$/i.test(ref) ? parseInt(ref.slice(1), 16) : /^\d{1,7}$/.test(ref) ? Number(ref) : NaN
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : undefined
}

/** `&amp;`, `&eacute;`, `&#233;`, `&#xe9;` as the characters they stand for; an unknown one stays as written. */
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&(#?[A-Za-z0-9]{1,10});/g, (m, e: string) => {
    if (e.startsWith('#')) return codePoint(e.slice(1)) ?? m
    const named = ENTITIES[e]
    if (named !== undefined) return named
    const accented = /^([A-Za-z])(acute|grave|circ|uml|tilde|cedil|ring)$/.exec(e)
    return accented ? (accented[1]! + MARKS[accented[2]!]!).normalize('NFC') : m
  })
}

/** A page's words as one plain line: entities read, no control, direction or invisible characters, spaces joined. */
export function plainText(raw: string, max: number): string {
  const s = decodeEntities(raw.slice(0, max * 8)).replace(CONTROL, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().normalize('NFC')
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

/** ASCII letters lowered, every index where it was (toLowerCase() can change the length of a string). */
const lowerAscii = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

// ── Quotes: found in the text however it is spaced, quoted, hyphenated or cased ───────────────────────────

const FOLD_QUOTE: Record<string, string> = { '“': '"', '”': '"', '„': '"', '‟': '"', '«': '"', '»': '"', '″': '"', '＂': '"', '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", '‹': "'", '›': "'", '`': "'", '´': "'" }
const DASHES = /[‐-―−﹘﹣－]/

interface Folded {
  text: string
  /** Where each character of `text` starts in the original, and where it ends. */
  from: number[]
  to: number[]
}

/** The marks that go on the letter before them (an accent written apart, «e» + U+0301), read where they start. */
const MARKS_AFTER = /\p{M}+/uy

/**
 * A text as quotes are compared: NFKC and lowercase, without soft hyphens or invisible and direction marks, every
 * kind of quote and dash as one, and runs of spaces as one space; with where each character came from. A letter and
 * the marks written after it are one character, so an accent composed or written apart is the same accent.
 */
function fold(s: string): Folded {
  const out: string[] = []
  const from: number[] = []
  const to: number[] = []
  let space = -1
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!
    let w = cp > 0xffff ? 2 : 1
    // The marks that follow it go with it (none is below U+0300).
    if (s.charCodeAt(i + w) >= 0x300) {
      MARKS_AFTER.lastIndex = i + w
      if (MARKS_AFTER.test(s)) w = MARKS_AFTER.lastIndex - i
    }
    const ch = w === 1 ? s[i]! : s.slice(i, i + w)
    if (cp === 0xad || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x2069) || cp === 0xfeff) {
      i += w
      continue
    }
    if (/\s/.test(ch) || (cp < 0x20) || (cp >= 0x7f && cp <= 0x9f)) {
      if (out.length && space < 0) space = i
      i += w
      continue
    }
    const t = FOLD_QUOTE[ch] ?? (DASHES.test(ch) ? '-' : w === 1 && cp < 0x80 ? ch.toLowerCase() : ch.normalize('NFKC').toLowerCase())
    for (let k = 0; k < t.length; k++) {
      const c = t[k]!
      if (/\s/.test(c)) {
        if (out.length && space < 0) space = i
        continue
      }
      if (space >= 0) {
        out.push(' ')
        from.push(space)
        to.push(space + 1)
        space = -1
      }
      out.push(FOLD_QUOTE[c] ?? c)
      from.push(i)
      to.push(i + w)
    }
    i += w
  }
  return { text: out.join(''), from, to }
}

/** A quote as the agent may write it: without the quotation marks or the ellipsis around it. */
export const bareQuote = (quote: string) => quote.replace(/^[\s"'«»“”‘’„‚‹›…]+|[\s"'«»“”‘’„‚‹›…]+$/g, '')

/** Whether `quote` is in `text`, word for word, whatever its spaces, quotation marks, dashes, soft hyphens or case. */
export function quoteIn(text: string, quote: string): boolean {
  const q = fold(bareQuote(quote)).text
  return q.length > 0 && fold(text).text.includes(q)
}

/** A block's plain text: what a quote is looked for in, and what its words are counted from. */
export function plainOf(b: { t: string; runs?: { s: string }[]; s?: string; caption?: string }): string {
  if (b.runs) return b.runs.map((r) => r.s).join('')
  if (b.t === 'pre') return b.s ?? ''
  if (b.t === 'figure') return b.caption ?? ''
  return ''
}

/** Where the quote is: a block, and the offsets in its plain text that hold it. Within one block only. */
export function locate(blocks: readonly { t: string; runs?: { s: string }[]; s?: string; caption?: string }[], quote: string): { block: number; from: number; to: number } | undefined {
  const q = fold(bareQuote(quote)).text
  if (!q) return undefined
  for (const [i, b] of blocks.entries()) {
    const f = fold(plainOf(b))
    const k = f.text.indexOf(q)
    if (k >= 0) return { block: i, from: f.from[k]!, to: f.to[k + q.length - 1]! }
  }
  return undefined
}

/** A body's text, block after block: what a card's quote is checked in. */
export const docText = (doc: Pick<ArticleDoc, 'blocks'>) => doc.blocks.map(plainOf).join('\n')

// ── Addresses ──────────────────────────────────────────────────────────────────────────────────────────────

const URL_MAX = 2000

/** An address made absolute against the page's, http(s) only; undefined for anything else. */
function absolute(raw: string | undefined, base: string): string | undefined {
  if (!raw) return undefined
  const s = decodeEntities(raw).replace(NOT_WORDS, '').trim()
  if (!s || s.length > URL_MAX || /^(javascript|data|vbscript|blob|file):/i.test(s)) return undefined
  try {
    const u = new URL(s, base)
    return /^https?:$/.test(u.protocol) && u.href.length <= URL_MAX ? u.href : undefined
  } catch {
    return undefined
  }
}

/** Names in an address or a tag that say «this is not the picture of the article»: icons, sprites, trackers, ads. */
const NOT_THE_PICTURE = /sprite|logo|icon|avatar|pixel|spacer|blank|badge|emoji|button|banner|tracking|placeholder|\bads?\b|1x1/i

/** The widest picture of a srcset (at least 400w), or its densest; one walk over it, whatever its length. */
function widest(srcset: string, base: string): string | undefined {
  let best: { url: string; w: number } | undefined
  let i = 0
  const n = Math.min(srcset.length, 200_000)
  while (i < n) {
    while (i < n && (srcset.charCodeAt(i) === 44 || isSpace(srcset.charCodeAt(i)))) i++
    const start = i
    while (i < n && !isSpace(srcset.charCodeAt(i))) i++
    let url = srcset.slice(start, i)
    let described = ''
    if (url.endsWith(',')) url = url.replace(/,+$/, '')
    else {
      const d = i
      while (i < n && srcset[i] !== ',') i++
      described = srcset.slice(d, i).trim()
    }
    if (!url) continue
    const w = /^(\d+)w$/.exec(described)
    const x = /^(\d+(?:\.\d+)?)x$/.exec(described)
    const size = w ? Number(w[1]) : x ? Number(x[1]) * 1000 : 1
    if (w && size < 400) continue
    if (!best || size > best.w) best = { url, w: size }
  }
  return best ? absolute(best.url, base) : undefined
}

function pictureOf(a: Record<string, string>, base: string, fallbackSet?: string): string | undefined {
  const small = (v: string | undefined, min: number) => v !== undefined && /^\d+$/.test(v) && Number(v) < min
  if (small(a.width, 200) || small(a.height, 120)) return undefined
  const named = `${a.class ?? ''} ${a.id ?? ''}`
  if (NOT_THE_PICTURE.test(named)) return undefined
  const usable = (url: string | undefined) => {
    if (!url) return undefined
    const path = new URL(url).pathname
    return /\.svgz?$/i.test(path) || NOT_THE_PICTURE.test(path) ? undefined : url
  }
  for (const raw of [a.srcset, a['data-srcset'], fallbackSet]) {
    const url = raw ? usable(widest(raw, base)) : undefined
    if (url) return url
  }
  for (const raw of [a.src, a['data-src'], a['data-original'], a['data-lazy-src'], a['data-url']]) {
    const url = usable(absolute(raw, base))
    if (url) return url
  }
  return undefined
}

// ── The walk ───────────────────────────────────────────────────────────────────────────────────────────────

/** Elements that never hold anything. */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen'])
/** Elements whose content is not markup: read to their closing as it is. */
const RAW = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'])
/**
 * What is never the article: chrome, navigation, drawings, controls. (Not <form>: some sites wrap the whole page in
 * one, and a sign-up form inside an article is a few words.)
 */
const DROP = new Set(['nav', 'aside', 'footer', 'header', 'svg', 'math', 'button', 'select', 'option', 'dialog', 'menu', 'canvas', 'video', 'audio', 'object', 'map'])
const DROP_ROLES = new Set(['navigation', 'complementary', 'contentinfo', 'banner', 'dialog', 'alertdialog', 'menu', 'menubar', 'search', 'toolbar'])
/** Words in a class or id that say an element is not the article… */
const NOISE = new Set(['comment', 'comments', 'footer', 'sidebar', 'related', 'share', 'sharing', 'social', 'promo', 'newsletter', 'cookie', 'cookies', 'subscribe', 'subscription', 'nav', 'navbar', 'navigation', 'menu', 'ad', 'ads', 'advert', 'advertisement', 'banner', 'breadcrumb', 'breadcrumbs', 'popup', 'modal', 'outbrain', 'taboola', 'disqus', 'reference', 'references', 'reflist', 'editsection', 'navbox', 'infobox', 'hatnote', 'toc', 'masthead', 'sponsored', 'byline', 'dateline'])
/** …unless they also say it is. */
const KEEP = new Set(['article', 'body', 'content', 'main', 'story', 'entry', 'text'])
/** Elements that are part of a line of text; anything else ends the block before it. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr', 'br', 'font', 'del', 'ins', 'label', 'big', 'tt', 'strike', 'img', 'amp-img', 'picture', 'source', 'input', 'td', 'th'])
/** Containers that may hold an article: scored for it. */
const CONTAINERS = new Set(['div', 'section', 'article', 'main', 'body', 'td'])
const RTL = new Set(['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd', 'ckb', 'dv', 'ug', 'iw'])

const isSpace = (c: number) => c === 32 || c === 10 || c === 9 || c === 13 || c === 12

/** A tag's attributes, the first of each name winning. One walk over its text. */
function attributes(tag: string): Record<string, string> {
  // Without a prototype: an attribute named «constructor» is an attribute, nothing else.
  const out: Record<string, string> = Object.create(null)
  let i = 0
  const n = tag.length
  while (i < n) {
    while (i < n && (isSpace(tag.charCodeAt(i)) || tag[i] === '/')) i++
    const start = i
    while (i < n && !isSpace(tag.charCodeAt(i)) && tag[i] !== '=' && tag[i] !== '/') i++
    const name = tag.slice(start, i).toLowerCase()
    while (i < n && isSpace(tag.charCodeAt(i))) i++
    if (tag[i] !== '=') {
      if (name && !(name in out)) out[name] = ''
      if (i === start) i++
      continue
    }
    i++
    while (i < n && isSpace(tag.charCodeAt(i))) i++
    let value: string
    const quote = tag[i]
    if (quote === '"' || quote === "'") {
      const close = tag.indexOf(quote, i + 1)
      const end = close === -1 ? n : close
      value = tag.slice(i + 1, end)
      i = end + 1
    } else {
      const from = i
      while (i < n && !isSpace(tag.charCodeAt(i))) i++
      value = tag.slice(from, i)
    }
    if (name && !(name in out)) out[name] = value
  }
  return out
}

/** Whether a class or an id says «not the article». */
function noisy(a: Record<string, string>, news: boolean): boolean {
  const words = `${a.class ?? ''} ${a.id ?? ''}`.toLowerCase().split(/[\s_-]+/)
  return words.some((w) => NOISE.has(w) && !(news && (w === 'byline' || w === 'dateline'))) && !words.some((w) => KEEP.has(w))
}

const hidden = (a: Record<string, string>) => 'hidden' in a || a['aria-hidden'] === 'true' || /(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(a.style ?? '')

interface El {
  name: string
  /** The container it opened (an index of `containers`), or -1. */
  box: number
  bold?: true
  italic?: true
  href?: string | null
  list?: 'ul' | 'ol'
  foreignDates?: true
}

interface Box {
  name: string
  start: number
  end: number
  parent: number
  itemBody: boolean
  main: boolean
  /** Its own paragraphs' weight (text less half of what is in links), and half of its children's. */
  score: number
}

interface Kept {
  b: Block
  /** The container it was written in. */
  box: number
  /** Characters of its text inside links. */
  linked: number
  /** A row of a table: words, not a paragraph. */
  row?: true
}

interface Walked {
  metas: Map<string, string>
  title?: string
  lang?: string
  dir?: string
  ld: string[]
  blocks: Kept[]
  boxes: Box[]
  h1?: string
}

/** The quotation-aware end of the tag opened at `lt` (its «>» outside an attribute's quotes) within `limit`; -1 when it does not end there. */
function tagEnd(html: string, lt: number, limit: number): number {
  const end = Math.min(html.length, lt + limit)
  let i = lt + 1
  while (i < end) {
    const c = html.charCodeAt(i)
    if (c === 62) return i
    if (c === 61) {
      let j = i + 1
      while (j < end && isSpace(html.charCodeAt(j))) j++
      const q = html.charCodeAt(j)
      if (q === 34 || q === 39) {
        let k = j + 1
        while (k < end && html.charCodeAt(k) !== q) k++
        if (k >= end) return -1
        i = k + 1
        continue
      }
      i = j
      continue
    }
    i++
  }
  return -1
}

const TAG_LIMIT = 65_536

function walk(html: string, pageBase: string, news: boolean): Walked {
  let base = pageBase
  const lower = lowerAscii(html)
  const n = html.length
  const metas = new Map<string, string>()
  const ld: string[] = []
  const blocks: Kept[] = []
  const boxes: Box[] = [{ name: 'root', start: 0, end: 0, parent: -1, itemBody: false, main: false, score: 0 }]
  const stack: El[] = []
  const out: Walked = { metas, ld, blocks, boxes }

  let drop = -1 // the index in `stack` of the outermost element whose content is not read, or -1
  let bold = 0
  let italic = 0
  const hrefs: (string | null)[] = []
  let heading = 0
  let quoteDepth = 0
  let pre = 0
  const lists: ('ul' | 'ol')[] = []
  let li = 0
  let figure: { src?: string; caption: string[]; inCaption: number } | undefined
  let picture: string | undefined
  let textLeft: number = ARTICLE.textChars
  let runsLeft: number = ARTICLE.runs
  let hrefLeft: number = ARTICLE.hrefChars
  let figuresLeft = ARTICLE.figures * 4
  let inArticle = 0
  let foreignDates = 0
  let captionLeft = 4 * ARTICLE.captionChars

  let cur: { kind: 'p' | 'h' | 'quote' | 'li' | 'pre'; level: 2 | 3; ordered: boolean; depth: 0 | 1; runs: Run[]; pre: string; linked: number; row?: true } | undefined

  const boxNow = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k]!.box >= 0) return stack[k]!.box
    return 0
  }
  const flush = () => {
    const c = cur
    cur = undefined
    if (!c || blocks.length >= ARTICLE.blocks) return
    let b: Block | undefined
    if (c.kind === 'pre') {
      const s = c.pre.replace(/^\n+|\s+$/g, '')
      if (s) b = { t: 'pre', s: s.length > ARTICLE.preChars ? `${s.slice(0, ARTICLE.preChars - 1)}…` : s }
    } else {
      const runs = c.runs
      if (runs.length) runs[runs.length - 1]!.s = runs[runs.length - 1]!.s.trimEnd()
      while (runs.length && !runs[runs.length - 1]!.s) runs.pop()
      if (!runs.length) return
      b = c.kind === 'h' ? { t: 'h', level: c.level, runs } : c.kind === 'li' ? { t: 'li', ordered: c.ordered, depth: c.depth, runs } : { t: c.kind, runs }
    }
    if (!b) return
    if (b.t === 'h' && heading === 1 && !out.h1) out.h1 = plainOf(b)
    blocks.push({ b, box: boxNow(), linked: c.linked, ...(c.row && b.t === 'p' ? { row: true as const } : {}) })
  }
  const open = (): NonNullable<typeof cur> => {
    if (cur) return cur
    const kind = pre ? 'pre' : heading ? 'h' : li ? 'li' : quoteDepth ? 'quote' : 'p'
    cur = { kind, level: heading <= 2 ? 2 : 3, ordered: lists.at(-1) === 'ol', depth: lists.length > 1 ? 1 : 0, runs: [], pre: '', linked: 0 }
    return cur
  }
  const text = (raw: string) => {
    if (drop >= 0 || textLeft <= 0 || !raw) return
    if (figure?.inCaption) {
      if (captionLeft > 0) figure.caption.push(raw.slice(0, captionLeft))
      captionLeft -= raw.length
      return
    }
    if (pre) {
      const s = decodeEntities(raw).replace(INVISIBLE, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ').replace(/\r\n?/g, '\n')
      const c = open()
      const room = Math.min(textLeft, ARTICLE.preChars + 1 - c.pre.length)
      if (room <= 0) return
      c.pre += s.slice(0, room)
      textLeft -= Math.min(s.length, room)
      return
    }
    let s = decodeEntities(raw).replace(CONTROL, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ')
    if (!s.trim() && !cur) return
    const c = open()
    const last = c.runs.at(-1)
    if (!last || /\s$/.test(last.s)) s = s.trimStart()
    if (!s) return
    s = s.normalize('NFC')
    if (s.length > textLeft) s = s.slice(0, textLeft)
    textLeft -= s.length
    const href = hrefs.at(-1) ?? undefined
    if (href) c.linked += s.length
    const same = last && !!last.b === (bold > 0) && !!last.i === (italic > 0) && last.href === href
    if (last && (same || c.runs.length >= ARTICLE.runsPerBlock || runsLeft <= 0)) {
      last.s = (last.s + s).slice(0, ARTICLE.runChars)
      return
    }
    const run: Run = { s: s.slice(0, ARTICLE.runChars) }
    if (bold > 0) run.b = true
    if (italic > 0) run.i = true
    if (href) run.href = href
    c.runs.push(run)
    runsLeft--
  }
  const pop = (to: number) => {
    // Everything above and including `to` leaves the stack.
    while (stack.length > to) {
      const el = stack.pop()!
      if (news && el.name === 'q') text('”')
      if (!INLINE.has(el.name)) flush()
      if (el.bold) bold--
      if (el.italic) italic--
      if (el.href !== undefined) hrefs.pop()
      if (el.list) lists.pop()
      if (el.name === 'li') li--
      if (el.name === 'blockquote') quoteDepth--
      if (el.name === 'pre') pre--
      if (/^h[1-6]$/.test(el.name)) heading = 0
      if (el.name === 'article') inArticle--
      if (el.foreignDates) foreignDates--
      if (el.name === 'figcaption' && figure) figure.inCaption--
      if (el.name === 'figure' && figure) {
        const f = figure
        figure = undefined
        if (drop < 0 && f.src && figuresLeft > 0 && blocks.length < ARTICLE.blocks) {
          figuresLeft--
          const caption = plainText(f.caption.join(' '), ARTICLE.captionChars)
          blocks.push({ b: { t: 'figure', src: f.src, ...(caption ? { caption } : {}) }, box: boxNow(), linked: 0 })
        }
      }
      if (el.name === 'picture') picture = undefined
      if (el.box >= 0) boxes[el.box]!.end = blocks.length
      if (drop >= 0 && stack.length <= drop) drop = -1
    }
  }

  const image = (name: string, a: Record<string, string>) => {
    if (drop >= 0) return
    if (name === 'source') {
      if (picture === undefined && (a.srcset || a['data-srcset'])) picture = a.srcset || a['data-srcset']
      return
    }
    const src = pictureOf(a, base, picture)
    if (!src) return
    if (figure) {
      figure.src ??= src
      return
    }
    if (figuresLeft <= 0 || blocks.length >= ARTICLE.blocks) return
    flush()
    figuresLeft--
    blocks.push({ b: { t: 'figure', src }, box: boxNow(), linked: 0 })
  }

  let tags = 0
  let rawGt = -2
  let at = 0 // where the text not yet read starts
  let i = 0
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt === -1 || lt + 1 >= n) break
    const c1 = html.charCodeAt(lt + 1)
    if (html.startsWith('<!--', lt)) {
      text(html.slice(at, lt))
      const end = html.indexOf('-->', lt + 4)
      if (end === -1) {
        at = i = n
        break
      }
      at = i = end + 3
      continue
    }
    const closing = c1 === 47
    const letter = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90)
    const bogus = c1 === 33 || c1 === 63
    if (!bogus && !letter(closing ? html.charCodeAt(lt + 2) : c1)) {
      i = lt + 1
      continue
    }
    if (++tags > ARTICLE.tags) break
    let gt = tagEnd(html, lt, TAG_LIMIT)
    if (gt === -1) {
      if (rawGt !== -1 && rawGt <= lt) rawGt = html.indexOf('>', lt + 1)
      gt = rawGt
      if (gt === -1) break
    }
    text(html.slice(at, lt))
    at = i = gt + 1
    if (bogus) continue
    let k = lt + (closing ? 2 : 1)
    const nameStart = k
    while (k < gt && k - nameStart < 64) {
      const c = lower.charCodeAt(k)
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 58) k++
      else break
    }
    const name = lower.slice(nameStart, k)
    if (closing) {
      if (name === 'br') {
        text(' ')
        continue
      }
      if (name === 'p' && !stack.some((e) => e.name === 'p')) {
        flush()
        continue
      }
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.name !== name) continue
        pop(s)
        break
      }
      continue
    }
    const a = attributes(html.slice(k, html[gt - 1] === '/' ? gt - 1 : gt))

    if (RAW.has(name)) {
      const close = lower.indexOf(`</${name}`, gt + 1)
      const body = html.slice(gt + 1, close === -1 ? n : close)
      if (name === 'title' && drop < 0) out.title ??= body
      if (name === 'script' && !foreignDates && inArticle <= 1 && /ld\+json/i.test(a.type ?? '') && ld.length < ARTICLE.ldJsonBlocks && body.length <= ARTICLE.ldJsonChars) ld.push(body)
      if (close === -1) {
        at = i = n
        break
      }
      const end = html.indexOf('>', close)
      at = i = end === -1 ? n : end + 1
      continue
    }

    switch (name) {
      case 'meta': {
        if (foreignDates || inArticle > 1 || 'itemscope' in a) continue
        const key = (a.property || a.name || a.itemprop || a['http-equiv'] || '').toLowerCase()
        if (key && a.content && !metas.has(key) && metas.size < 300) metas.set(key, a.content.slice(0, 4000))
        const prop = a.itemprop?.toLowerCase()
        if ((prop === 'datepublished' || prop === 'datemodified') && a.content && !metas.has(prop) && metas.size < 300) metas.set(prop, a.content.slice(0, 64))
        continue
      }
      case 'base': {
        const href = absolute(a.href, pageBase)
        if (href) base = href
        continue
      }
      case 'html':
        out.lang ??= a.lang || a['xml:lang']
        out.dir ??= a.dir
        continue
      case 'body':
        if (a.dir) out.dir ??= a.dir
        break
      case 'br':
        text(' ')
        continue
      case 'hr':
        if (drop < 0 && !figure) {
          flush()
          if (blocks.length < ARTICLE.blocks) blocks.push({ b: { t: 'hr' }, box: boxNow(), linked: 0 })
        }
        continue
      case 'img':
      case 'amp-img':
      case 'source':
        image(name, a)
        if (name !== 'amp-img') continue
        break
      case 'time': {
        const prop = 'pubdate' in a ? 'datepublished' : a.itemprop?.toLowerCase()
        if (!foreignDates && inArticle <= 1 && !('itemscope' in a) && a.datetime && (prop === 'datepublished' || prop === 'datemodified') && !metas.has(prop) && metas.size < 300) metas.set(prop, a.datetime.slice(0, 64))
        break
      }
      case 'td':
      case 'th':
        // A table's row is one line of words, its cells apart: never counted as a paragraph of the article.
        if (cur?.runs.length && drop < 0) {
          text(' · ')
          cur.row = true
        }
        break
    }
    if (VOID.has(name)) continue

    // What an opening closes on its way (HTML's own rules, the ones pages lean on): a block closes an open <p>; an
    // item closes the item before it in the same list; a row, the row before it.
    if (!INLINE.has(name)) {
      flush()
      if (stack.at(-1)?.name === 'p') pop(stack.length - 1)
      if (name === 'li' || name === 'tr') {
        const stop = name === 'tr' ? /^(table|tbody|thead|tfoot)$/ : /^(ul|ol)$/
        for (let s = stack.length - 1; s >= 0; s--) {
          const there = stack[s]!.name
          if (stop.test(there)) break
          if (there === name) {
            pop(s)
            break
          }
        }
      }
    }
    if (stack.length >= ARTICLE.stackDepth) continue

    const el: El = { name, box: -1 }
    // Editorial headers can carry the byline and its date. Dates in a sidebar, testimonial
    // or related content belong to a different subject, even on a page with a single article.
    let otherSubject = name === 'aside' || name === 'nav' || name === 'footer' || name === 'blockquote' || hidden(a) || noisy(a, true)
    if ('itemscope' in a) {
      const types = (a.itemtype ?? '').toLowerCase().split(/\s+/).map(t => t.replace(/^https?:\/\/schema\.org\//, ''))
      if (!types.some(t => t === 'webpage' || ARTICLE_TYPES.has(t) || t === 'review' || t === 'criticreview') ||
          (a.itemid && pageIdentity(a.itemid, pageBase) !== pageIdentity(pageBase, pageBase))) {
        otherSubject = true
      }
    }
    if (otherSubject) {
      el.foreignDates = true
      foreignDates++
    }
    const role = (a.role ?? '').toLowerCase()
    if (drop < 0 && name !== 'body' && name !== 'html' && name !== 'main' && name !== 'article' && (DROP.has(name) || DROP_ROLES.has(role) || hidden(a) || noisy(a, news))) drop = stack.length
    if (drop < 0 && (CONTAINERS.has(name) || role === 'main' || /articlebody/i.test(a.itemprop ?? ''))) {
      el.box = boxes.length
      boxes.push({ name: role === 'main' ? 'main' : name, start: blocks.length, end: blocks.length, parent: boxNow(), itemBody: /articlebody/i.test(a.itemprop ?? ''), main: name === 'main' || role === 'main', score: 0 })
    }
    if (name === 'b' || name === 'strong') {
      el.bold = true
      bold++
    } else if (name === 'i' || name === 'em' || name === 'cite') {
      el.italic = true
      italic++
    } else if (name === 'a') {
      let href = absolute(a.href, base) ?? null
      if (href && href.length > hrefLeft) href = null
      if (href) hrefLeft -= href.length
      el.href = href
      hrefs.push(href)
    } else if (name === 'ul' || name === 'ol') {
      el.list = name
      lists.push(name)
    } else if (name === 'li') li++
    else if (name === 'blockquote') quoteDepth++
    else if (name === 'pre') pre++
    else if (/^h[1-6]$/.test(name)) heading = Number(name[1])
    else if (name === 'article') inArticle++
    else if (name === 'figure') {
      figure = { caption: [], inCaption: 0 }
      captionLeft = 4 * ARTICLE.captionChars
    }
    else if (name === 'figcaption' && figure) figure.inCaption++
    else if (name === 'picture') picture = undefined
    if (news && name === 'q') text('“')
    stack.push(el)
  }
  if (tags <= ARTICLE.tags) text(html.slice(at))
  pop(0)
  boxes[0]!.end = blocks.length
  return out
}

// ── What the page says of itself ───────────────────────────────────────────────────────────────────────────

const ARTICLE_TYPES = new Set(['article', 'newsarticle', 'blogposting', 'report', 'techarticle', 'scholarlyarticle', 'analysisnewsarticle', 'opinionnewsarticle', 'reportagenewsarticle', 'reviewnewsarticle', 'backgroundnewsarticle', 'liveblogposting'])
const LD_TYPES = new Set([...ARTICLE_TYPES, 'product', 'review', 'criticreview'])

interface Described {
  type: 'article' | 'product'
  headline?: string
  published?: string
  modified?: string
  author?: string
  body?: string
  free?: boolean
  lang?: string
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

function priced(amount: unknown, currency: unknown): string | undefined {
  const value = typeof amount === 'number' ? String(amount) : str(amount)?.trim()
  const code = str(currency)?.trim().toUpperCase()
  return value && /^\d{1,14}(?:\.\d{1,8})?$/.test(value) && code && /^[A-Z]{3}$/.test(code) ? value + ' ' + code : undefined
}

type LdNode = Record<string, unknown>
const record = (v: unknown): v is LdNode => !!v && typeof v === 'object' && !Array.isArray(v)
const entries = (value: unknown): unknown[] => Array.isArray(value) ? value.slice(0, 200) : value == null ? [] : [value]
const hasType = (node: LdNode, kind: string) => entries(node['@type']).some(t => typeof t === 'string' && t.replace(/^https?:\/\/schema\.org\//i, '').toLowerCase() === kind)

function structuredNodes(scripts: string[]): LdNode[] {
  const nodes: LdNode[] = []
  for (const raw of scripts) {
    try {
      for (const node of entries(JSON.parse(raw)).filter(record)) {
        nodes.push(node, ...entries(node['@graph']).filter(record))
        if (nodes.length >= 800) return nodes.slice(0, 800)
      }
    } catch { /* A malformed block does not invalidate its neighbours. */ }
  }
  return nodes
}

function pageIdentity(value: unknown, base: string): string | undefined {
  const address = absolute(str(value), base)
  if (!address) return
  const url = new URL(address)
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key)
  return url.href.replace(/\/$/, '')
}

/** Prefer the entity identified by this page over other articles, reviews or products included in its graph. */
function described(nodes: LdNode[], base: string, titles: (string | undefined)[]): Described | undefined {
  const here = pageIdentity(base, base)
  const subjects = nodes.filter(n => hasType(n, 'webpage') && (!n.url || pageIdentity(n.url, base) === here) &&
    (!n['@id'] || pageIdentity(n['@id'], base) === here)).flatMap(n => entries(n.mainEntity))
  const mainIds = new Set(subjects.map(n => absolute(str(record(n) ? n['@id'] : n), base)).filter(Boolean))
  const primary = [...subjects.filter(record), ...nodes.filter(n => mainIds.has(absolute(str(n['@id']), base)))]
  const productPage = nodes.some(n => hasType(n, 'product') || hasType(n, 'productgroup'))
  const headings = titles.filter((title): title is string => !!title).map(title => fold(title).text)
  const choices = [...new Set([...primary, ...nodes])].flatMap(o => {
    const type = entries(o['@type']).flatMap(t => typeof t === 'string' ? [t.replace(/^https?:\/\/schema\.org\//i, '').toLowerCase()] : []).find(t => LD_TYPES.has(t))
    if (!type) return []
    const review = type === 'review' || type === 'criticreview'
    const owner = record(o.mainEntityOfPage) ? o.mainEntityOfPage['@id'] ?? o.mainEntityOfPage.url : o.mainEntityOfPage
    const address = pageIdentity(o.url ?? owner ?? o['@id'], base)
    const label = fold(str(o.headline) ?? str(o.name) ?? '').text
    const sameTitle = !!label && headings.some(h => h === label || (label.length >= 18 && h.startsWith(label + ' ')))
    const main = primary.includes(o)
    if (review && productPage && !main && !sameTitle && pageIdentity(o.url ?? owner, base) !== here) return []
    // Syndicated articles sometimes keep the original URL. Their own headline must identify the copy.
    if (!main && address && address !== here && !sameTitle) return []
    const score = main ? 4 : address === here ? 3 : sameTitle ? 2 : 1
    return [{ o, type, review, score }]
  }).sort((left, right) => right.score - left.score)
  const best = choices[0]
  if (best && best.score !== choices[1]?.score) {
    const { o, type, review } = best
    const people = (Array.isArray(o.author) ? o.author : [o.author]).slice(0, 4).flatMap((p) => {
      const name = typeof p === 'string' ? p : p && typeof p === 'object' ? str((p as Record<string, unknown>).name) : undefined
      return name && name.trim() ? [name.trim()] : []
    })
    const free = o.isAccessibleForFree
    return {
      type: type === 'product' ? 'product' : 'article',
      headline: str(o.headline) ?? str(o.name),
      published: str(o.datePublished),
      modified: str(o.dateModified),
      author: people.length ? people.slice(0, 3).join(', ') : undefined,
      body: str(o.articleBody) ?? (review ? str(o.reviewBody) : undefined),
      free: free === false || (typeof free === 'string' && free.toLowerCase() === 'false') ? false : undefined,
      lang: str(o.inLanguage),
    }
  }
  return undefined
}

/** Select the entity and its offer independently. A product family or a marketplace may list both siblings and other shops. */
function productFacts(nodes: LdNode[], base: string): ProductFacts | 'listing' | undefined {
  const ids = new Map<string, LdNode>()
  for (const node of nodes) {
    const id = absolute(str(node['@id']), base)
    if (id) ids.set(id, node)
  }
  function resolve(value: unknown): LdNode | undefined {
    if (!record(value)) return undefined
    const id = absolute(str(value['@id']), base)
    return !value['@type'] && id ? ids.get(id) ?? value : value
  }
  if (nodes.some(n => hasType(n, 'collectionpage') || hasType(n, 'searchresultspage'))) return 'listing'
  const groups = nodes.filter(n => hasType(n, 'productgroup'))
  const products = new Set(nodes.filter(n => hasType(n, 'product')))
  for (const group of groups) {
    for (const entry of entries(group.hasVariant)) {
      const variant = resolve(entry)
      if (variant && hasType(variant, 'product')) products.add(variant)
    }
  }

  function pageAddress(raw: unknown) {
    const url = absolute(str(raw), base)
    if (!url) return undefined
    const u = new URL(url)
    u.searchParams.sort()
    return u.href
  }
  const here = pageAddress(base)
  const familyAddress = here?.split(/[?#]/)[0]
  const mainProducts = new Set<LdNode>()
  for (const page of nodes.filter(n => hasType(n, 'webpage'))) {
    const pageURL = page.url ? pageAddress(page.url) : pageAddress(page['@id'])?.split('#')[0]
    if (pageURL && pageURL !== here && pageURL !== familyAddress) continue
    for (const entry of entries(page.mainEntity)) {
      const main = resolve(entry)
      if (main && hasType(main, 'product')) { mainProducts.add(main); products.add(main) }
    }
  }
  const offers = (node: LdNode) => entries(node.offers).map(resolve).filter((n): n is LdNode => !!n && hasType(n, 'offer'))
  const viaOffer = [...products].filter(n =>
    (!n.url || pageAddress(n.url) === here || pageAddress(n.url) === familyAddress) && offers(n).some(o => pageAddress(o.url) === here))
  const exact = viaOffer.length ? viaOffer : [...products].filter(n => n.url && pageAddress(n.url) === here)
  if (!products.size && !groups.length) return undefined
  const main = mainProducts.size === 1 ? [...mainProducts][0] : undefined
  const sole = products.size === 1 ? [...products][0] : undefined
  let variant = exact.length === 1 ? exact[0] : undefined
  if (!exact.length) {
    if (main && (!main.url || pageAddress(main.url) === here)) variant = main
    else if (!groups.length && sole && !sole.url) variant = sole
  }
  if (!variant && !groups.length) return 'listing'
  const name = str(variant?.name) ?? str(groups.length === 1 ? groups[0]?.name : undefined)
  const result: ProductFacts = name ? { title: plainText(name, ARTICLE.titleChars) } : {}
  if (!variant) return result
  // Shops often give every capacity the same name and publish the distinction as a variant property.
  if (result.title) {
    const attributes = [variant.size, variant.color, variant.material, variant.pattern].flatMap(v =>
      entries(v).map(x => str(x) ?? (record(x) ? str(x.name) : undefined)).filter((x): x is string => !!x))
    for (const p of entries(variant.additionalProperty).filter(record)) {
      if (hasType(p, 'propertyvalue') && /^(?:capacity|storage|memory|capacidad|almacenamiento|memoria)$/i.test(str(p.name) ?? '')) {
        const size = str(p.value) ?? (typeof p.value === 'number' ? String(p.value) : '')
        if (size) attributes.push([size, str(p.unitText)].filter(Boolean).join(' '))
      }
    }
    const sku = str(variant.sku)
    if (!attributes.length && sku && (groups.length || variant.isVariantOf || products.size > 1)) attributes.push(sku)
    const title = result.title.toLowerCase()
    const parts = new Set(attributes.slice(0, 8).map(v => plainText(v, 48)).filter(v => v && !title.includes(v.toLowerCase())))
    if (parts.size) {
      const suffix = plainText([...parts].join(' · '), 120)
      result.title = plainText(result.title, ARTICLE.titleChars - suffix.length - 3) + ' · ' + suffix
    }
  }
  for (const value of entries(variant.image)) {
    const address = absolute(str(value) ?? (record(value) ? str(value.contentUrl) ?? str(value.url) : undefined), base)
    if (address) { result.image = address; break }
  }
  const all = offers(variant)
  const linked = all.filter(o => pageAddress(o.url) === here)
  const offer = linked.length === 1 ? linked[0] : all.length === 1 && !all[0]!.url ? all[0] : undefined
  if (!offer) return result
  const seller = resolve(offer.seller)
  const sellerName = str(seller?.name) ?? str(offer.seller)
  if (sellerName) result.seller = plainText(sellerName, 100)
  const availability = stockState(str(offer.availability)?.replace(/^https?:\/\/schema\.org\//i, ''))
  if (availability) result.availability = availability
  const end = offer.priceValidUntil
  if (end !== undefined && offerDeadline(end) === undefined) return result
  if (typeof end === 'string') result.priceValidUntil = end
  const price = priced(offer.price, offer.priceCurrency)
  if (price) result.price = price
  return result
}

const YEAR_1990 = Date.UTC(1990, 0, 1)

/** A date as ISO 8601 (YYYY-MM-DD as it is, a time as UTC), between 1990 and two days from `now`; undefined otherwise. */
export function dateOf(raw: string | undefined, now: number): string | undefined {
  const s = raw?.trim()
  if (!s || s.length > 64) return undefined
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s)
  const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)
  if ((dateOnly || iso) && !calendarDate(s)) return undefined
  if (!dateOnly && !iso && !/^[A-Za-z]{3}, \d{1,2} [A-Za-z]{3} \d{4}/.test(s)) return undefined
  // «2026-11-14 09:30» is ISO with a space for its T; an RFC 2822 date («Sat, 14 Nov 2026 09:30:00 GMT») is read as it is.
  const t = Date.parse(dateOnly ? `${s}T00:00:00Z` : iso ? s.replace(' ', 'T') : s)
  if (!Number.isFinite(t) || t < YEAR_1990 || t > now + 2 * 86_400_000) return undefined
  return dateOnly ? s : new Date(t).toISOString()
}

/** «es_ES» → «es-ES», «EN» → «en»; undefined for what is not a language tag. */
function langOf(raw: string | undefined): string | undefined {
  const m = /^\s*([A-Za-z]{2,3})(?:[-_]([A-Za-z0-9]{2,8}))?(?:[-_][A-Za-z0-9]{1,8})*\s*$/.exec(raw ?? '')
  if (!m) return undefined
  const tag = `${m[1]!.toLowerCase()}${m[2] ? `-${m[2]}` : ''}`
  return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(tag) ? tag : undefined
}

/** One plain line of who wrote it: never an address. */
function bylineOf(...raws: (string | undefined)[]): string | undefined {
  for (const raw of raws) {
    if (!raw) continue
    const s = plainText(raw, ARTICLE.bylineChars)
    if (s && !/^(https?:|www\.)/i.test(s) && !/^\S+\.\S+\/\S*$/.test(s)) return s
  }
  return undefined
}

// ── The body ───────────────────────────────────────────────────────────────────────────────────────────────

/** A paragraph that counts as one: its own block of prose, long enough to be more than a line of chrome. */
const PARAGRAPH_MIN = 40

function weigh(kept: Kept[]): { paragraphs: number; chars: number } {
  let paragraphs = 0
  let chars = 0
  for (const k of kept) {
    if ((k.b.t !== 'p' && k.b.t !== 'quote') || k.row) continue
    const len = plainOf(k.b).length
    if (len < PARAGRAPH_MIN) continue
    paragraphs++
    chars += len
  }
  return { paragraphs, chars }
}

const enough = (w: { paragraphs: number; chars: number }) => w.paragraphs >= 3 && w.chars >= 600

/** The articleBody of the JSON-LD as paragraphs; undefined when it is markup rather than text. */
function bodyFromLd(body: string): Kept[] | undefined {
  if (/<\/?(p|br|div|span|a|strong|em|b|i|h[1-6]|ul|ol|li|img|figure)\b/i.test(body.slice(0, 20_000))) return undefined
  const parts = (/\n\s*\n/.test(body) ? body.split(/\n\s*\n/) : body.split(/\n/)).slice(0, ARTICLE.blocks)
  let left: number = ARTICLE.textChars
  const out: Kept[] = []
  for (const part of parts) {
    if (left <= 0) break
    const s = plainText(part, Math.min(ARTICLE.runChars, left))
    if (!s) continue
    left -= s.length
    out.push({ b: { t: 'p', runs: [{ s }] }, box: -1, linked: 0 })
  }
  return out
}

/** The container whose own paragraphs weigh most (and half of its children's): where the text of a page lives. */
function densest(w: Walked): Box | undefined {
  for (const box of w.boxes) box.score = 0
  for (const k of w.blocks) {
    if ((k.b.t !== 'p' && k.b.t !== 'quote') || k.row || k.box < 0) continue
    const len = plainOf(k.b).length
    if (len < PARAGRAPH_MIN / 2) continue
    const weight = len - k.linked / 2
    const own = w.boxes[k.box]!
    own.score += weight
    if (own.parent >= 0) w.boxes[own.parent]!.score += weight / 2
  }
  let best: Box | undefined
  for (const box of w.boxes) if (box.score > (best?.score ?? 0)) best = box
  return best
}

/**
 * What a page is and, when it has one, its body. `now` bounds the dates a page may claim. Never throws on what a
 * page sends; the caller runs it in a thread of its own with a time and memory ceiling.
 */
export function extractArticle(html: string, base: string, now = Date.now(), news = false): { facts: ArticleFacts; doc?: ArticleDoc; restricted?: true; publicationDate?: string } {
  const w = walk(html.length > ARTICLE.htmlChars ? html.slice(0, ARTICLE.htmlChars) : html, base, news)
  const nodes = structuredNodes(w.ld)
  const ld = described(nodes, base, [w.h1, w.metas.get('og:title'), w.title])
  const meta = (...keys: string[]) => keys.map((k) => w.metas.get(k)).find((v) => v && v.trim())
  const ogType = (meta('og:type') ?? '').toLowerCase()
  const typedArticle = ld?.type === 'article' || ogType === 'article' || ogType.startsWith('article:')

  const selected = typedArticle ? undefined : productFacts(nodes, base)
  const product = !typedArticle && selected !== 'listing' && (!!selected || /^(og:)?product\b/.test(ogType) || !!meta('product:price:amount'))
  const title = plainText(ld?.headline || meta('og:title', 'twitter:title') || w.title || w.h1 || '', ARTICLE.titleChars)
  // «Torre de Hércules - Wikipedia, la enciclopedia libre»: a title often carries its site after a dash or a bar.
  const titles = [title, plainText(w.title ?? '', ARTICLE.titleChars), plainText(meta('og:title') ?? '', ARTICLE.titleChars)].flatMap((t) => [t, /^(.*\S)\s+[-|–—·]\s+\S.*$/.exec(t)?.[1] ?? ''])
  const sameTitle = (s: string) => {
    const a = fold(s).text
    return !!a && titles.some((t) => {
      const b = fold(t).text
      return !!b && (a === b || (a.length >= 20 && b.startsWith(a)))
    })
  }

  // The body: the first candidate with enough prose.
  const range = (box: Box | undefined) => (box ? w.blocks.slice(box.start, box.end) : undefined)
  const articles = w.boxes.filter((b) => b.name === 'article')
  const biggest = articles.map((b) => ({ b, chars: weigh(w.blocks.slice(b.start, b.end)).chars })).sort((x, y) => y.chars - x.chars)[0]?.b
  const candidates: (Kept[] | undefined)[] = [
    ld?.body ? bodyFromLd(ld.body) : undefined,
    range(w.boxes.find((b) => b.itemBody)),
    range(biggest),
    range(w.boxes.find((b) => b.main)),
    range(densest(w)),
  ]
  let chosen: Kept[] | undefined
  let weight = { paragraphs: 0, chars: 0 }
  for (const c of candidates) {
    if (!c?.length) continue
    const cw = weigh(c)
    if (enough(cw)) {
      chosen = c
      weight = cw
      break
    }
  }
  const paywalled = ld?.free === false
  const readable = !!chosen && selected !== 'listing' && !product && !(paywalled && weight.chars < 1500)
  // Not readable: the page's words all the same (a quote is still looked for in them), never shown as an article.
  const kept = chosen ?? w.blocks

  const blocks: Block[] = []
  let figures = 0
  let droppedTitle = false
  for (const k of kept) {
    const b = k.b
    if (b.t === 'figure' && figures++ >= ARTICLE.figures) continue
    if (b.t === 'h' && !droppedTitle && !blocks.some((x) => x.t !== 'figure') && sameTitle(plainOf(b))) {
      droppedTitle = true
      continue
    }
    blocks.push(b)
  }
  // A heading whose section was all chrome («Referencias», «Comentarios») ends nothing.
  while (blocks.at(-1)?.t === 'h') blocks.pop()
  const words = blocks.reduce((sum, b) => sum + (plainOf(b).match(/\S+/g)?.length ?? 0), 0)

  const lang = langOf(w.lang) ?? langOf((meta('og:locale') ?? '').replace('_', '-')) ?? langOf(ld?.lang) ?? langOf(meta('content-language', 'language'))
  const declared = (w.dir ?? '').toLowerCase()
  const dir = declared === 'rtl' || declared === 'ltr' ? declared : lang && RTL.has(lang.split('-')[0]!) ? 'rtl' : undefined
  const named = (...keys: string[]) => keys.map((k) => w.metas.get(k))
  const publicationDate = [meta('article:published_time'), ld?.published, ...named('datepublished', 'og:published_time', 'publish-date', 'pubdate', 'dc.date.issued', 'dcterms.issued', 'sailthru.date', 'parsely-pub-date')].map(d => dateOf(d, now)).find(Boolean)
  const modified = [meta('article:modified_time'), ld?.modified, ...named('datemodified', 'og:updated_time', 'dcterms.modified')].map(d => dateOf(d, now)).find(Boolean)
  const byline = bylineOf(ld?.author, meta('author'), meta('article:author'), meta('dc.creator', 'sailthru.author', 'parsely-author', 'byl'))

  const facts: ArticleFacts = { kind: product ? 'product' : typedArticle || readable ? 'article' : 'page', readable }
  if (selected === 'listing') facts.productListing = true
  if (product) {
    const offer = selected ?? {}
    if (!selected) {
      offer.price = priced(meta('product:price:amount'), meta('product:price:currency'))
      offer.title = title || undefined
      offer.image = absolute(meta('og:image:secure_url', 'og:image', 'twitter:image'), base)
    }
    facts.product = { ...offer, offerReadAt: new Date(now).toISOString() }
  }
  if (byline) facts.byline = byline
  if (facts.kind === 'article' || publicationDate || modified) Object.assign(facts, articleDates({ published: publicationDate, modified, datesVerified: true }, now))
  if (lang) facts.lang = lang
  if (dir) facts.dir = dir
  if (readable) facts.minutes = Math.min(120, Math.max(1, Math.ceil(words / ARTICLE.wordsPerMinute)))
  return { facts, ...(publicationDate ? { publicationDate } : {}), ...(blocks.length ? { doc: { v: 1 as const, title, blocks, words } } : {}), ...(paywalled ? { restricted: true as const } : {}) }
}

/** What a thread or a file says are the facts of a page, checked again as they are read; undefined when they are not. */
export function factsOf(raw: unknown): ArticleFacts | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  if (o.kind !== 'article' && o.kind !== 'product' && o.kind !== 'page') return undefined
  const facts: ArticleFacts = { kind: o.kind, readable: o.readable === true }
  if (o.kind === 'page' && o.productListing === true) facts.productListing = true
  if (o.kind === 'product' && record(o.product)) {
    const p = o.product
    const product: ProductFacts = {}
    if (typeof p.title === 'string') product.title = plainText(p.title, ARTICLE.titleChars)
    if (typeof p.image === 'string' && /^https?:\/\//i.test(p.image)) product.image = absolute(p.image, p.image)
    if (typeof p.price === 'string' && /^\d{1,14}(?:\.\d{1,8})? [A-Z]{3}$/.test(p.price)) product.price = p.price
    if (typeof p.seller === 'string') product.seller = plainText(p.seller, 100)
    const availability = stockState(p.availability)
    if (availability) product.availability = availability
    if (typeof p.priceValidUntil === 'string' && offerDeadline(p.priceValidUntil)) product.priceValidUntil = p.priceValidUntil
    if (typeof p.offerReadAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(p.offerReadAt) && Number.isFinite(Date.parse(p.offerReadAt))) product.offerReadAt = p.offerReadAt
    facts.product = product
  }
  if (typeof o.byline === 'string' && o.byline) facts.byline = plainText(o.byline, ARTICLE.bylineChars)
  Object.assign(facts, articleDates(o))
  if (typeof o.lang === 'string' && langOf(o.lang) === o.lang) facts.lang = o.lang
  if (o.dir === 'rtl' || o.dir === 'ltr') facts.dir = o.dir
  if (facts.readable && Number.isInteger(o.minutes) && (o.minutes as number) >= 1 && (o.minutes as number) <= 120) facts.minutes = o.minutes as number
  return facts
}
