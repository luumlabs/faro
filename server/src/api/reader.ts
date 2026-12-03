import { articleDates, type ArticleDates } from '../../../shared/article-dates.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { domainToUnicode } from 'node:url'
import type { App } from '../app.ts'
import type { Message } from '../agents/conversations.ts'
import type { OutsideArticle, ReaderBlock, ReaderView, Run } from '../../../shared/articles.ts'
import { sameArticleAddress, siteName } from '../services/link-preview.ts'
import { ARTICLE, locate, plainOf, type ArticleDoc, type ArticleFacts } from '../services/article.ts'
import { linkByRef, webAddress, type LinkCard } from '../tools/visual-schema.ts'
import { VISUAL_MAX_PIXELS } from '../tools/visual-media.ts'
import { say } from '../i18n/index.ts'
import { sha256, UserError } from '../util.ts'
import { redditCommentIdentity } from '../../../shared/reddit-comment.ts'
import { commentCitations } from '../tools/reddit-citations.ts'
import { redditWithdrawn } from '../services/reddit-withdrawals.ts'
import { localSwiftCitations, localSwiftReaderPage } from '../tools/swift-local.ts'

/*
 * Faro's reader: the body of an article she opens from a card, as plain blocks the app draws as text.
 *
 * It opens only what is already a card Faro showed in one of her conversations, named by the visual's message and the
 * card's number (tools/visual-media.ts numberLinks): never an address the app sends, so it is no proxy, and an address
 * the model made up and the tool refused never became a card. Her token, no Face ID: reading is neither money nor a
 * secret.
 *
 * The article comes from what the Mac kept of the page (services/link-preview.ts article(), a week; an incognito
 * chat keeps nothing). Its pictures are fetched when she opens it, at most READER.figures of them, through the same
 * guard and the same rebuilding as every picture from the web, and kept with the conversation's own: noted on the
 * visual's message (agents/conversations.ts noteReaderFigures), so the next reading shows the same ones and they go
 * with the conversation. No address of a picture ever travels to the app.
 *
 * The sources under an answer (docs/visual/diseno-articulos.md §1.8, §2.5) open the same way, named by the message of
 * the step that read or found them (a web_fetch, a page of Faro's browser, a web_search) and the address she touched:
 *  - GET /api/reader/source/:messageId?u=… the page in the reader, with no quote to light;
 *  - GET /api/reader/peek/:messageId?u=… what the slip on the Mac says of it: its title, its line, its site and date,
 *    and whether it reads here. Never a picture, and nothing kept in the conversation's media.
 * The address is one that step's own words hold: as it is, or the same page with less (the app shows her an address
 * without its tracking, its tokens and usually its fragment: steps.ts cleanUrl). Verified local manual sections
 * keep their exact fragment and open from the edition on the base. All addresses must come from that step.
 */

export const READER = {
  /** Pictures of an article's body, at most. */
  figures: 6,
  /** What one article may weigh as JSON. */
  viewBytes: 400_000,
  /** Headings to jump to. */
  toc: 30,
  /** A picture of the body is at least this big: smaller ones are icons. */
  figureMin: { width: 200, height: 120 },
} as const

type Ctx = { req: IncomingMessage; res?: ServerResponse; params: Record<string, string>; query?: URLSearchParams }

export type ReaderAnswer = ReaderView | OutsideArticle

/** Pictures being brought for a card now: two openings at once bring them once. */
const bringing = new Map<string, Promise<string[]>>()

/** What the slip over a source says (GET /api/reader/peek/…): words only, never a picture. */
export interface SourcePeek extends ArticleDates {
  commentUnavailable?: 'withdrawn' | 'missing'
  movedToSite?: string
  v: 1
  url: string
  site: string
  title?: string
  description?: string
  minutes?: number
  readable: boolean
}

/** Runs `read` with a signal that stops when she leaves (the reader closed, the pointer went) before it is done. */
async function whileAsked<T>(req: IncomingMessage, res: ServerResponse | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const left = new AbortController()
  const leave = () => left.abort()
  req.once('aborted', leave)
  res?.once('close', leave)
  try {
    if (req.destroyed) leave()
    return await read(left.signal)
  } finally {
    req.off('aborted', leave)
    res?.off('close', leave)
  }
}

export function readerRoutes(app: App) {
  // The sources go first: «/api/reader/source/…» would otherwise read as a card numbered by a message called «source».
  return [
    {
      method: 'GET',
      path: '/api/reader/source/:messageId',
      handler: ({ req, res, params, query }: Ctx) => whileAsked(req, res, (signal) => readSource(app, params.messageId!, query?.get('u') ?? '', signal)),
    },
    {
      method: 'GET',
      path: '/api/reader/peek/:messageId',
      handler: ({ req, res, params, query }: Ctx) => whileAsked(req, res, (signal) => peekSource(app, params.messageId!, query?.get('u') ?? '', signal)),
    },
    {
      method: 'GET',
      path: '/api/reader/:messageId/:ref',
      // She closed the reader before it arrived: what was being fetched for it stops.
      handler: ({ req, res, params }: Ctx) => whileAsked(req, res, (signal) => readArticle(app, params.messageId!, params.ref!, signal)),
    },
  ]
}

function movedArticle(original: string, final: string | undefined): OutsideArticle | undefined {
  if (!final || sameArticleAddress(original, final)) return
  return { v: 1, readable: false, url: original, movedToSite: siteName(final) }
}

/** The article of card `ref` of the visual on message `messageId`, for her reader; a UserError when it is not there. */
export async function readArticle(app: App, messageId: string, rawRef: string, signal?: AbortSignal): Promise<ReaderAnswer> {
  const m = app.conversations.message(messageId)
  const ref = /^\d{1,2}$/.test(rawRef) ? Number(rawRef) : -1
  let card = m && m.role === 'tool' && !m.hidden ? linkByRef(m.meta?.visual, ref) : undefined
  let incognito = false
  try {
    if (m) incognito = !!app.conversations.get(m.conversationId).incognito
  } catch {
    card = undefined
  }
  if (!m || !card) throw new UserError(say('http.articuloYaNoEsta'), 404)
  const closed = { v: 1 as const, readable: false as const, url: card.url }
  // What the card already says opens outside (a product, a page without a body) is not fetched again.
  if (card.readable === false) return closed
  const keep = !incognito
  const read = await app.previews.article(card.url, { signal, keep })
  if (!read) throw new UserError(say('http.noPudeElArticulo'), 502)
  const moved = movedArticle(card.url, read.finalUrl)
  if (moved) return moved
  if (!read.facts.readable || !read.doc) return closed
  // Repair this card after opening its own publisher page. A concurrently edited or deleted
  // message must not be replaced with the metadata that was present before the network read.
  if (keep && !signal?.aborted && read.facts.datesVerified && read.finalUrl) {
    app.db.tx(() => {
      const current = app.conversations.message(messageId)
      const stored = current?.role === 'tool' && !current.hidden ? linkByRef(current.meta?.visual, ref) : undefined
      if (!current || !stored || stored.url !== card.url || app.conversations.get(current.conversationId).incognito) return
      const dates = articleDates(read.facts)
      if (stored.datesVerified && stored.published === dates.published && stored.modified === dates.modified) return
      delete stored.published
      delete stored.modified
      Object.assign(stored, dates)
      app.conversations.updateMessage(messageId, { meta: current.meta })
    })
  }
  const figures = await figuresOf(app, m, ref, read.doc, keep, signal)
  return viewOf(card, read.facts, read.doc, figures)
}

// ── The sources under an answer ──

/** The steps whose result names the pages an answer stands on (ui/src/components/chat/steps.ts turnSources). */
const SOURCE_STEPS = /^(web_fetch|web_search|web_reddit|browser_)/
/** How much of a step's words are searched for the address, and how many addresses in them at most. */
const SOURCE_SCAN = { chars: 400_000, addresses: 2_000 }

/** The site as she reads it under the answer: «bbc.com», «elpais.com». */
function siteOf(url: string): string {
  const host = new URL(url).hostname.toLowerCase().replace(/^(www|m|amp)\./, '')
  return domainToUnicode(host) || host
}

/**
 * Whether `url` is an address the step's words hold, or that same page with less: the same origin and path (a final
 * «/» aside), no parameter the step's address does not carry with the same value, and its fragment or none. What
 * the app takes away to show it (tracking, tokens, the fragment) is all it may differ by.
 */
export function cleanedIn(content: string, url: string): boolean {
  let want: URL
  try {
    want = new URL(url)
  } catch {
    return false
  }
  if (want.username || want.password) return false
  const path = (p: string) => p.replace(/\/+$/, '') || '/'
  let n = 0
  for (const m of content.slice(0, SOURCE_SCAN.chars).matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    if (++n > SOURCE_SCAN.addresses) break
    let had: URL
    try {
      had = new URL(m[0].replace(/[).,;:!?\]»”’]+$/, ''))
    } catch {
      continue
    }
    if (had.protocol !== want.protocol || had.host !== want.host || path(had.pathname) !== path(want.pathname)) continue
    if (want.hash && want.hash !== had.hash) continue
    if ([...want.searchParams].every(([k, v]) => had.searchParams.getAll(k).includes(v))) return true
  }
  return false
}

/** The source `written` under an answer, as the step on message `messageId` read or found it; a UserError when not. */
function sourceOf(app: App, messageId: string, written: string) {
  const gone = () => new UserError(say('http.articuloYaNoEsta'), 404)
  const m = app.conversations.message(messageId)
  const url = written.length <= 2000 ? webAddress(written) : undefined
  if (!m || m.hidden || m.role !== 'tool' || !SOURCE_STEPS.test(m.toolName ?? '') || !url) throw gone()
  if (!cleanedIn(m.content, url)) throw gone()
  let incognito: boolean
  try {
    incognito = !!app.conversations.get(m.conversationId).incognito
  } catch {
    throw gone()
  }
  const section = localSwiftCitations(m).some(s => s.url === url) ? localSwiftReaderPage(url) : undefined
  const identity = redditCommentIdentity(url)
  if (identity && (m.toolName === 'web_search' || m.toolName === 'web_reddit')) {
    const citation = commentCitations(m).find(c => c.url === url)
    if (!citation) throw gone()
    const unavailable = redditWithdrawn(app.db, m.conversationId, identity)
      ? 'withdrawn' as const : !citation.passage ? 'missing' as const : undefined
    return { m, url, keep: !incognito, comment: { ...citation, unavailable, community: identity.community } }
  }
  return { m, url, keep: !incognito, section }
}

/**
 * Where a source's pictures are noted on its step's message (meta.reader, beside a visual's cards): a number of its
 * own for each address, past the cards' (two digits at most), so the next opening shows the same ones.
 */
export const sourceKey = (url: string) => 100 + (Number.parseInt(sha256(`fuente:${url}`).slice(0, 8), 16) % 1_000_000_000)

/** A source under an answer, for her reader: the page as plain blocks, with no quote to light. */
export async function readSource(app: App, messageId: string, written: string, signal?: AbortSignal): Promise<ReaderAnswer> {
  const { m, url, keep, section, comment } = sourceOf(app, messageId, written)
  if (comment) {
    if (comment.unavailable || !comment.passage) return { v: 1, readable: false, url, commentUnavailable: comment.unavailable ?? 'missing' }
    const { published, author, body } = comment.passage
    return { v: 1, readable: true, url, site: siteOf(url), title: say('http.comentarioDeReddit') + (comment.community ? ' · r/' + comment.community : ''),
      archive: 'arctic-shift', ...(author ? { byline: 'u/' + author } : {}), datesVerified: true, ...(published ? { published } : {}),
      blocks: body.split(/\n\s*\n/).map(s => ({ t: 'p', runs: Array.from(s.matchAll(/[\s\S]{1,1800}/gu), part => ({ s: part[0] })) })), toc: [] }
  }
  if (section) return {
    v: 1, readable: true, url, site: siteOf(url), title: section.title, byline: section.edition, lang: 'en',
    blocks: section.text.split('\n\n').map(s => ({ t: 'p', runs: [{ s }] })), toc: [],
  }
  const read = await app.previews.article(url, { signal, keep })
  if (!read) throw new UserError(say('http.noPudeElArticulo'), 502)
  const moved = movedArticle(url, read.finalUrl)
  if (moved) return moved
  if (!read.facts.readable || !read.doc) return { v: 1, readable: false, url }
  const figures = await figuresOf(app, m, sourceKey(url), read.doc, keep, signal)
  const card: LinkCard = { url, site: siteOf(url), title: read.doc.title || siteOf(url) }
  return viewOf(card, read.facts, read.doc, figures)
}

/** What the slip over a source says: its words, its site and date, and whether it reads here; never a picture. */
export async function peekSource(app: App, messageId: string, written: string, signal?: AbortSignal): Promise<SourcePeek> {
  const { url, keep, section, comment } = sourceOf(app, messageId, written)
  if (comment) {
    const base = { v: 1 as const, url, site: siteOf(url), title: say('http.comentarioDeReddit') }
    if (comment.unavailable || !comment.passage) return { ...base, readable: false, commentUnavailable: comment.unavailable ?? 'missing' }
    const { published, body, author } = comment.passage
    return { ...base, title: author ? 'u/' + author : base.title, description: body.slice(0, 400), readable: true, datesVerified: true, ...(published ? { published } : {}) }
  }
  if (section) return { v: 1, url, site: siteOf(url), title: section.title, description: section.edition, readable: true }
  const page = await app.previews.page(url, { signal, keep })
  if (!page.ok) throw new UserError(say('http.noPudeElArticulo'), 502)
  const moved = movedArticle(url, page.final)
  if (moved) return { ...moved, site: siteOf(url) }
  const out: SourcePeek = { v: 1, url, site: siteOf(url), readable: !!page.facts?.readable }
  const title = page.title?.trim() || page.doc?.title?.trim()
  if (title) out.title = title.slice(0, 300)
  const description = page.description?.trim()
  if (description) out.description = description.slice(0, 400)
  if (page.facts) Object.assign(out, articleDates(page.facts))
  if (page.facts?.readable && page.facts.minutes) out.minutes = page.facts.minutes
  return out
}

/** The ids of the pictures of the card's body, in the order of its figures: those noted before, or brought now. */
async function figuresOf(app: App, m: Message, ref: number, doc: ArticleDoc, keep: boolean, signal?: AbortSignal): Promise<string[]> {
  const noted = (m.meta?.reader as Record<string, unknown> | undefined)?.[String(ref)]
  if (Array.isArray(noted) && noted.every((x) => typeof x === 'string' && (x === '' || /^img_[a-z0-9]+$/.test(x)))) return noted as string[]
  const key = `${m.id}:${ref}`
  let flight = bringing.get(key)
  if (!flight) {
    flight = bring(app, m.id, ref, doc, keep, signal).finally(() => bringing.delete(key))
    bringing.set(key, flight)
  }
  return flight
}

async function bring(app: App, messageId: string, ref: number, doc: ArticleDoc, keep: boolean, signal?: AbortSignal): Promise<string[]> {
  const sources = doc.blocks.flatMap((b) => (b.t === 'figure' ? [b.src] : [])).slice(0, READER.figures)
  const pictures = await Promise.all(sources.map((src) => (webAddress(src) ? app.previews.picture(src, { signal, keep }).catch(() => undefined) : undefined)))
  // She left before they came: nothing is kept, and the next opening brings them.
  if (signal?.aborted) return sources.map(() => '')
  let pixels = 0
  const ids = pictures.map((image) => {
    if (!image || image.width < READER.figureMin.width || image.height < READER.figureMin.height) return ''
    if (pixels + image.width * image.height > VISUAL_MAX_PIXELS) return ''
    pixels += image.width * image.height
    return app.conversations.saveImage(image.data, image.mime).id
  })
  // The conversation went while they came: they go too.
  if (!app.conversations.noteReaderFigures(messageId, ref, ids)) {
    app.conversations.discardMedia(ids.filter(Boolean))
    return sources.map(() => '')
  }
  return ids
}

/** A run as the app draws it: words, bold, italics, and a link only to a whole http(s) address. */
function runsOf(raw: unknown): Run[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((r): Run[] => {
    if (!r || typeof r !== 'object' || typeof r.s !== 'string' || !r.s) return []
    const run: Run = { s: r.s.slice(0, ARTICLE.runChars) }
    if (r.b === true) run.b = true
    if (r.i === true) run.i = true
    const href = typeof r.href === 'string' ? webAddress(r.href) : undefined
    if (href) run.href = href
    return [run]
  })
}

/** The blocks of the body as the app gets them: a figure is a picture of the conversation, or it is not there. */
function blocksOf(doc: ArticleDoc, figures: string[]): ReaderBlock[] {
  const out: ReaderBlock[] = []
  let figure = 0
  for (const b of doc.blocks as unknown[] as Record<string, unknown>[]) {
    if (!b || typeof b !== 'object') continue
    if (b.t === 'figure') {
      const image = figures[figure++]
      const caption = typeof b.caption === 'string' ? b.caption.slice(0, ARTICLE.captionChars) : ''
      if (image) out.push({ t: 'figure', image, ...(caption ? { caption } : {}) })
      continue
    }
    if (b.t === 'hr') {
      out.push({ t: 'hr' })
      continue
    }
    if (b.t === 'pre') {
      if (typeof b.s === 'string' && b.s) out.push({ t: 'pre', s: b.s.slice(0, ARTICLE.preChars) })
      continue
    }
    const runs = runsOf(b.runs)
    if (!runs.length) continue
    if (b.t === 'h') out.push({ t: 'h', level: b.level === 3 ? 3 : 2, runs })
    else if (b.t === 'li') out.push({ t: 'li', ordered: b.ordered === true, depth: b.depth === 1 ? 1 : 0, runs })
    else if (b.t === 'p' || b.t === 'quote') out.push({ t: b.t, runs })
  }
  return out
}

function viewOf(card: LinkCard, facts: ArticleFacts, doc: ArticleDoc, figures: string[]): ReaderView {
  const blocks = blocksOf(doc, figures)
  const view: ReaderView = { v: 1, readable: true, url: card.url, site: card.site, title: card.title || doc.title, blocks, toc: [] }
  const byline = card.byline ?? facts.byline
  if (byline) view.byline = byline
  Object.assign(view, articleDates(facts.datesVerified ? facts : card.published || card.modified ? card : facts))
  const minutes = card.minutes ?? facts.minutes ?? card.readMinutes
  if (minutes) view.minutes = minutes
  if (card.readMinutes) view.readMinutes = card.readMinutes
  const lang = card.lang ?? facts.lang
  if (lang) view.lang = lang
  const dir = card.dir ?? facts.dir
  if (dir) view.dir = dir
  if (typeof card.image === 'string' && /^img_[a-z0-9]+$/.test(card.image)) view.lead = card.image
  if (card.note) view.note = card.note
  if (Array.isArray(card.highlights) && card.highlights.length) {
    const highlights = card.highlights.filter((h): h is string => typeof h === 'string' && !!h.trim()).map((h) => h.trim().slice(0, 140)).slice(0, 4)
    if (highlights.length) view.highlights = highlights
  }
  // The first block that holds the quote: the same one in fewer blocks, or none once that block is left out.
  const lit = card.quote ? locate(blocks, card.quote) : undefined
  /** Its headings and the quote's place, for the blocks it keeps. */
  const finish = () => {
    view.toc = blocks.flatMap((b, i) => (b.t === 'h' ? [{ block: i, text: plainOf(b).slice(0, 200) }] : [])).slice(0, READER.toc)
    if (lit && lit.block < blocks.length) view.lit = lit
    else delete view.lit
  }
  finish()
  // Within its weight in bytes, all of it: a body longer than that ends earlier, never cut inside a block.
  while (blocks.length && Buffer.byteLength(JSON.stringify(view)) > READER.viewBytes) {
    blocks.length = Math.floor(blocks.length * 0.9)
    finish()
  }
  return view
}
