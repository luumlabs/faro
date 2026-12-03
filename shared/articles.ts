import type { ArticleDates } from './article-dates.ts'
/*
 * Articles in the chat, between the Mac and the app: what Faro's reader sends for a card she opens, and what she
 * points to (a card, a passage, words of Faro's answer, a source) when she asks about it.
 *
 * Plain data only, never HTML: every string here came from a page outside Faro and is drawn as text. The server never
 * trusts what the app says a reference is: it resolves each one from what is already kept in the conversation.
 */

/*
 * What a link is shown as. The code decides it from what the Mac found the page to be, never the model and never the
 * fact that it is a link. One rule for both sides: the app draws by it (ui chat/Links.tsx) and the Mac tells the
 * model, in the tool's result, what its links were shown as (server tools/visuals.ts).
 *   an article — there is something to read: the Mac has its body for Faro's reader, or the page says it is an
 *     article and there is enough of it to show (a picture, or a line about it);
 *   a product  — a thing with its price;
 *   a link     — everything else: a home page, a tool, a page whose preview could not be read. It is said as what it
 *     is, a line that opens outside, and never dressed up as a story.
 */
export type LinkRole = 'article' | 'product' | 'link'

/** What the rule reads of a card: what the page is, and what there is of it to show. */
export interface LinkFacts {
  kind?: 'article' | 'product' | 'page'
  price?: string
  readable?: boolean
  image?: string
  description?: string
  note?: string
}

/** A product: the Mac says so, or (a card read before the Mac knew what a page is) it has a price. */
export const isProduct = (c: Pick<LinkFacts, 'kind' | 'price'>) => c.kind === 'product' || (c.kind === undefined && !!c.price)

export function linkRole(c: LinkFacts): LinkRole {
  if (isProduct(c)) return 'product'
  if (c.readable === true) return 'article'
  // An article the reader has no body for (behind a wall, or its reading failed): still a story if it can be shown.
  if (c.kind === 'article') return c.image || c.description || c.note ? 'article' : 'link'
  // A card kept before the Mac knew what a page is: a story when it has its picture, as it was drawn then.
  if (c.kind === undefined) return c.image ? 'article' : 'link'
  return 'link'
}

/** A section that the base matched to a public manual and a stored search result. */
export interface SourceSection {
  url: string
  heading: string
  read: boolean
}

/** A run of text with its shape. */
export interface Run {
  s: string
  b?: true
  i?: true
  /** An absolute http(s) address; anything else is left as plain text by the Mac. */
  href?: string
}

/** A block of an article as the reader draws it. A figure is one of the conversation's pictures, never an address. */
export type ReaderBlock =
  | { t: 'h'; level: 2 | 3; runs: Run[] }
  | { t: 'p' | 'quote'; runs: Run[] }
  | { t: 'li'; ordered: boolean; depth: 0 | 1; runs: Run[] }
  | { t: 'pre'; s: string }
  | { t: 'figure'; image: string /* img_… */; caption?: string }
  | { t: 'hr' }

/** A card that opens on the web. When its publisher sends it elsewhere, the reader explains the move first. */
export interface OutsideArticle {
  v: 1
  readable: false
  url: string
  commentUnavailable?: 'missing' | 'withdrawn'
  movedToSite?: string
}

/** An article she can read in Faro (GET /api/reader/:messageId/:ref): what the card is, and its body. */
export interface ReaderView extends ArticleDates {
  archive?: 'arctic-shift'
  v: 1
  readable: true
  url: string
  site: string
  title: string
  byline?: string
  minutes?: number
  readMinutes?: number
  lang?: string
  dir?: 'ltr' | 'rtl'
  /** The card's picture (img_…). */
  lead?: string
  /** What Faro said of it. */
  note?: string
  /** Up to 4 brief key takeaways from the card. */
  highlights?: string[]
  blocks: ReaderBlock[]
  /** Where the card's quote is: a block, and the offsets in that block's plain text. */
  lit?: { block: number; from: number; to: number }
  /** Its headings (at most 30), to jump to. */
  toc: { block: number; text: string }[]
}

/** What she points to, as the app sends it with her message: only ids and her selection, never an address or a title. */
export type RefOut =
  /** A card she picked. */
  | { kind: 'card'; message: string; ref: number }
  /** Words she selected in the reader. */
  | { kind: 'page'; message: string; ref: number; quote: string }
  /** Words she selected in an answer of Faro's. */
  | { kind: 'answer'; message: string; quote: string }
  /** A source under an answer. */
  | { kind: 'source'; message: string; url: string }

export type RefKind = RefOut['kind']

/** At most this many references in one message; a quote is cut at this many characters. */
export const REFS = { max: 10, quoteChars: 600 } as const

/** A reference as kept with her message, resolved by the Mac from what the conversation already holds. */
export interface StoredRef extends ArticleDates {
  kind: RefKind
  message: string
  ref?: number
  url?: string
  site?: string
  title?: string
  quote?: string
}
