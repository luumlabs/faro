import { articleDates } from '../../../../shared/article-dates.ts'
import type { OutsideArticle, ReaderBlock, ReaderView, Run } from '../../../../shared/articles.ts'
import { isImageId } from './visual/read.ts'

/*
 * Faro's reader (chat/Reader.tsx; docs/visual/diseno-articulos.md §1.5), the part that is arithmetic: what of the
 * Mac's answer is drawn, where the sentence Faro quoted is lit, the letter's sizes and the pinch, the passage the web
 * opens on, how much is left to read and where the reader stands on each screen. Pure, tested in ui/test/lector.test.ts.
 *
 * Everything in a reader's answer came from a page outside Faro: it is drawn as text (runs become <strong>, <em> and
 * <a> elements, never HTML), a link only to a whole http(s) address, a picture only by its id in the conversation.
 */

/** What GET /api/reader/:messageId/:ref answers: an article to read here, or the address to open outside. */
export type ReaderAnswer = ReaderView | OutsideArticle

/** The most the reader draws of an answer (the Mac's own limits, server/src/services/article.ts ARTICLE). */
const CAP = { blocks: 600, runs: 200, runChars: 4_000, preChars: 8_000, caption: 300, toc: 30, tocText: 200, line: 300, byline: 80 }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const line = (v: unknown, max: number = CAP.line): string | undefined => (typeof v === 'string' && v.trim() ? v.slice(0, max) : undefined)

/** A whole http(s) address, or nothing. */
export function webAddress(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 2000) return undefined
  try {
    const u = new URL(v)
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : undefined
  } catch {
    return undefined
  }
}

function runsOf(raw: unknown): Run[] {
  if (!Array.isArray(raw)) return []
  const out: Run[] = []
  for (const r of raw.slice(0, CAP.runs)) {
    if (!isObject(r) || typeof r.s !== 'string' || !r.s) continue
    const run: Run = { s: r.s.slice(0, CAP.runChars) }
    if (r.b === true) run.b = true
    if (r.i === true) run.i = true
    const href = webAddress(r.href)
    if (href) run.href = href
    out.push(run)
  }
  return out
}

function blockOf(b: unknown): ReaderBlock | undefined {
  if (!isObject(b)) return undefined
  switch (b.t) {
    case 'h': {
      const runs = runsOf(b.runs)
      return runs.length ? { t: 'h', level: b.level === 2 ? 2 : 3, runs } : undefined
    }
    case 'p':
    case 'quote': {
      const runs = runsOf(b.runs)
      return runs.length ? { t: b.t, runs } : undefined
    }
    case 'li': {
      const runs = runsOf(b.runs)
      return runs.length ? { t: 'li', ordered: b.ordered === true, depth: b.depth === 0 || b.depth === undefined ? 0 : 1, runs } : undefined
    }
    case 'pre':
      return typeof b.s === 'string' && b.s ? { t: 'pre', s: b.s.slice(0, CAP.preChars) } : undefined
    case 'figure': {
      if (!isImageId(b.image)) return undefined
      const caption = line(b.caption, CAP.caption)
      return { t: 'figure', image: b.image, ...(caption ? { caption } : {}) }
    }
    case 'hr':
      return { t: 'hr' }
  }
  return undefined
}

/** The plain text of a block: what is searched, lit and counted. A picture and a rule have none. */
export function plainOf(b: ReaderBlock): string {
  if (b.t === 'pre') return b.s
  if (b.t === 'figure' || b.t === 'hr') return ''
  return b.runs.map((r) => r.s).join('')
}

const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/

/**
 * A reader's answer, read with care: blocks of a kind nobody expected are left out (the quote and the headings follow
 * their blocks to where they are drawn, and one that points at nothing is dropped), every string within its limit.
 * Undefined when it is not a reader's answer at all.
 */
export function readerView(raw: unknown): ReaderAnswer | undefined {
  if (!isObject(raw) || raw.v !== 1) return undefined
  const url = webAddress(raw.url)
  if (!url) return undefined
  if (raw.readable === false) {
    if (raw.commentUnavailable === 'withdrawn' || raw.commentUnavailable === 'missing') return { v: 1, readable: false, url, commentUnavailable: raw.commentUnavailable }
    const movedToSite = line(raw.movedToSite, 253)
    return { v: 1, readable: false, url, ...(movedToSite ? { movedToSite } : {}) }
  }
  if (raw.readable !== true) return undefined
  const blocks: ReaderBlock[] = []
  const moved = new Map<number, number>()
  const given = Array.isArray(raw.blocks) ? raw.blocks.slice(0, CAP.blocks) : []
  given.forEach((b, i) => {
    const block = blockOf(b)
    if (!block) return
    moved.set(i, blocks.length)
    blocks.push(block)
  })
  const site = line(raw.site) ?? new URL(url).hostname
  const view: ReaderView = { v: 1, readable: true, url, site, title: line(raw.title, 600) ?? site, blocks, toc: [] }
  if (raw.archive === 'arctic-shift') view.archive = 'arctic-shift'
  const byline = line(raw.byline, CAP.byline)
  if (byline) view.byline = byline
  Object.assign(view, articleDates(raw))
  if (Number.isInteger(raw.minutes) && (raw.minutes as number) >= 1 && (raw.minutes as number) <= 120) view.minutes = raw.minutes as number
  if (Number.isInteger(raw.readMinutes) && (raw.readMinutes as number) >= 1 && (raw.readMinutes as number) <= 120) view.readMinutes = raw.readMinutes as number
  if (typeof raw.lang === 'string' && LANG.test(raw.lang)) view.lang = raw.lang
  if (raw.dir === 'ltr' || raw.dir === 'rtl') view.dir = raw.dir
  if (isImageId(raw.lead)) view.lead = raw.lead
  const note = line(raw.note, 600)
  if (note) view.note = note
  if (Array.isArray(raw.highlights)) {
    const highlights = raw.highlights
      .map((h) => (typeof h === 'string' ? h.replace(/\s+/g, ' ').trim() : ''))
      .filter(Boolean)
      .map((h) => h.slice(0, 140))
      .slice(0, 4)
    if (highlights.length) view.highlights = highlights
  }
  if (Array.isArray(raw.toc))
    view.toc = raw.toc.flatMap((h) => {
      const block = isObject(h) && Number.isInteger(h.block) ? moved.get(h.block as number) : undefined
      const text = isObject(h) ? line(h.text, CAP.tocText) : undefined
      return block !== undefined && text && blocks[block]?.t === 'h' ? [{ block, text }] : []
    }).slice(0, CAP.toc)
  if (isObject(raw.lit) && Number.isInteger(raw.lit.block) && Number.isInteger(raw.lit.from) && Number.isInteger(raw.lit.to)) {
    const block = moved.get(raw.lit.block as number)
    const from = raw.lit.from as number
    const to = raw.lit.to as number
    if (block !== undefined && from >= 0 && to > from && to <= plainOf(blocks[block]!).length) view.lit = { block, from, to }
  }
  return view
}

/** A run with whether it falls inside the lit stretch. */
export type LitRun = Run & { lit: boolean }

/**
 * A block's runs cut at the edges of the stretch [from, to) of its plain text: the pieces inside it are lit (the
 * sentence Faro quoted, a passage she pointed to), bold or a link as they were.
 */
export function litRuns(runs: readonly Run[], from: number, to: number): LitRun[] {
  const out: LitRun[] = []
  let at = 0
  for (const run of runs) {
    const end = at + run.s.length
    if (to <= from || end <= from || at >= to) out.push({ ...run, lit: false })
    else {
      const a = Math.max(from, at) - at
      const b = Math.min(to, end) - at
      if (a > 0) out.push({ ...run, s: run.s.slice(0, a), lit: false })
      out.push({ ...run, s: run.s.slice(a, b), lit: true })
      if (b < run.s.length) out.push({ ...run, s: run.s.slice(b), lit: false })
    }
    at = end
  }
  return out
}

/** The words of a passage, without the marks a quote is shown with («…», «», ""), as plain words. */
const wordsOf = (quote: string) =>
  quote
    .replace(/[«»“”"…]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)

/**
 * Where a passage she selected is in the body (a chip of hers opens the reader on it): the first block that holds
 * its words in order, whatever the spaces and capitals between them. Offsets over that block's plain text.
 */
export function findQuote(blocks: readonly ReaderBlock[], quote: string): { block: number; from: number; to: number } | undefined {
  const words = wordsOf(quote).slice(0, 120)
  if (!words.length) return undefined
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'iu')
  for (let i = 0; i < blocks.length; i++) {
    const m = pattern.exec(plainOf(blocks[i]!))
    if (m) return { block: i, from: m.index, to: m.index + m[0].length }
  }
  return undefined
}

/** The letter's sizes (WCAG 1.4.4 asks for 200 %). */
export const SCALES = [1, 1.15, 1.3, 1.6, 2] as const

/** The size under two fingers: the one they started from, times how far apart they are now; between 1 and 2. */
export const pinchScale = (start: number, ratio: number): number => Math.round(Math.min(2, Math.max(1, start * ratio)) * 100) / 100

/** The step nearest to a size (where a pinch settles). */
export const snapScale = (v: number): number => SCALES.reduce((best, s) => (Math.abs(s - v) < Math.abs(best - v) ? s : best), SCALES[0] as number)

/** One step larger (+1) or smaller (−1) than the nearest. */
export function stepScale(v: number, dir: 1 | -1): number {
  const i = SCALES.indexOf(snapScale(v) as (typeof SCALES)[number])
  return SCALES[Math.min(SCALES.length - 1, Math.max(0, i + dir))]!
}

/** A text fragment's piece: its own commas and dashes encoded too, so they never split it. */
const fragment = (s: string) => encodeURIComponent(s).replace(/-/g, '%2D')

/**
 * The address «Abrir en la web» opens with the quote's passage (a text fragment, `#:~:text=start,end`): its first and
 * last words; a quote of fewer than four words is its own start. Without words, the address as it is (no fragment).
 */
export function textFragment(url: string, quote: string): string {
  const base = url.split('#')[0]!
  const words = wordsOf(quote)
  if (!words.length) return base
  if (words.length < 4) return `${base}#:~:text=${fragment(words.join(' '))}`
  const n = Math.min(3, Math.floor(words.length / 2))
  return `${base}#:~:text=${fragment(words.slice(0, n).join(' '))},${fragment(words.slice(-n).join(' '))}`
}

/** Whole minutes left of `minutes` once `progress` (0…1) of it is read. */
export const remainingMinutes = (progress: number, minutes: number): number => Math.max(0, Math.ceil(minutes * (1 - Math.min(1, Math.max(0, progress))) - 1e-9))

/** The width from which the reader is a panel beside the chat (a Mac at its usual 1240, an iPad lying down). */
export const PANEL_FROM = 1180
/** The phone's width (styles: `max-width: 720px`). */
export const PHONE_TO = 720

/**
 * Where the reader stands: a panel beside the chat on a wide window, a sheet from below on the phone, a sheet in the
 * middle in between (`mid`). Over a layer (something seen large, a picture), always a sheet above it: a panel would be behind.
 */
export function readerForm(width: number, layered: boolean): 'panel' | 'mid' | 'sheet' {
  if (width <= PHONE_TO) return 'sheet'
  return !layered && width >= PANEL_FROM ? 'panel' : 'mid'
}

/** A sheet dragged down this far (px), or flicked this fast (px/ms), goes. */
export const dragCloses = (dy: number, ms: number): boolean => dy > 0 && (dy >= 120 || dy / Math.max(1, ms) >= 0.6)
