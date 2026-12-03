import { articleDates, type ArticleDates } from '../../../../shared/article-dates.ts'
import { REFS, type RefOut, type StoredRef } from '../../../../shared/articles.ts'

/*
 * What she points to (docs/visual/diseno-articulos.md §1.4–§1.7): cards she picked, words she selected in an answer
 * of Faro's or in the reader. The part that is arithmetic, pure and tested in ui/test/senalado-app.test.ts.
 *
 * What leaves with her message is only ids and her own selection (`out`, shared/articles.ts RefOut): the Mac resolves
 * every reference from what the conversation keeps and never believes a title or an address from here. What her
 * chips show meanwhile (`shown`) is what this screen already had; once stored, the Mac's own reading replaces it.
 */

/** One thing she points to: what is sent, and what its chip shows. */
export interface Pointed {
  out: RefOut
  shown: StoredRef
}

/** Marks that reorder text, invisible ones and control characters (as the Mac's NOT_WORDS): read as a space. */
const NOT_WORDS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

/** Words she selected, as one plain line cut by a word at REFS.quoteChars with «…»; undefined when nothing is left. */
export function quoteOf(text: string): string | undefined {
  const s = text.slice(0, REFS.quoteChars * 4).replace(NOT_WORDS, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return undefined
  if (s.length <= REFS.quoteChars) return s
  const cut = s.slice(0, REFS.quoteChars - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > REFS.quoteChars / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** A place words can be pointed to from: an answer of Faro's, or the body of the reader (by its card). */
export interface Zone {
  /** The element itself: both ends of a selection must be in the same one. */
  node: unknown
  kind: 'answer' | 'page'
  /** `data-message`: the answer's message, or the visual's. */
  message?: string
  /** `data-ref`: the card's number in its visual (the reader). */
  ref?: string
}

export type Target = { kind: 'answer'; message: string } | { kind: 'page'; message: string; ref: number }

/**
 * What a selection points to: only when both of its ends are in the same pointable place (an answer still being
 * written has no message yet, and words across two answers are not one passage). Undefined otherwise.
 */
export function selectionTarget(start: Zone | null, end: Zone | null): Target | undefined {
  if (!start || !end || start.node !== end.node || !start.message) return undefined
  if (start.kind === 'answer') return { kind: 'answer', message: start.message }
  const ref = /^\d{1,2}$/.test(start.ref ?? '') ? Number(start.ref) : -1
  return ref >= 0 && ref <= 63 ? { kind: 'page', message: start.message, ref } : undefined
}

/** A selection as a reference: the words she selected, where they are, and (in the reader) the article's own name. */
export function pointedFrom(target: Target, quote: string, card?: { url: string; site: string; title: string }): Pointed {
  if (target.kind === 'answer') return { out: { kind: 'answer', message: target.message, quote }, shown: { kind: 'answer', message: target.message, quote } }
  return { out: { kind: 'page', message: target.message, ref: target.ref, quote }, shown: { kind: 'page', message: target.message, ref: target.ref, quote, ...(card ? { url: card.url, site: card.site, title: card.title } : {}) } }
}

/** A card she picked, as this screen knows it. */
export interface PickedCard extends ArticleDates {
  message: string
  ref: number
  url: string
  site: string
  title: string
}

const keyOf = (r: RefOut) => JSON.stringify([r.kind, r.message, 'ref' in r ? r.ref : null, 'url' in r ? r.url : null, 'quote' in r ? r.quote : null])

/** What she pointed to and what she points to now, without repeats, at most REFS.max. */
export function addPointed(before: readonly Pointed[], more: readonly Pointed[]): Pointed[] {
  const seen = new Set<string>()
  const out: Pointed[] = []
  for (const p of [...before, ...more]) {
    const k = keyOf(p.out)
    if (seen.has(k) || out.length >= REFS.max) continue
    seen.add(k)
    out.push(p)
  }
  return out
}

/** Picked cards as references (only their visual's message and their number go to the Mac). */
export function refsFrom(picks: readonly PickedCard[]): Pointed[] {
  return addPointed(
    [],
    picks.map((p) => ({
      out: { kind: 'card', message: p.message, ref: p.ref },
      shown: { kind: 'card', message: p.message, ref: p.ref, url: p.url, site: p.site, title: p.title, ...articleDates(p) },
    })),
  )
}

/** At most this many characters of words on a chip. */
const CHIP_CHARS = 60

/** What a chip says: a card by its title (else its site), words she selected by themselves, between «». */
export function chipWords(ref: StoredRef): string {
  if (ref.kind === 'card' || ref.kind === 'source') return ref.title || ref.site || ''
  const q = (ref.quote ?? '').replace(/…$/, '')
  return `«${q.length > CHIP_CHARS ? `${q.slice(0, CHIP_CHARS - 1).trimEnd()}…` : q}»`
}
