import { seedOf } from '../../art/marks-data.ts'
import { publisherName } from '../../art/marks.ts'
import { ago, daysAgo, dayShort } from '../../fmt.ts'
import { t } from '../../i18n/index.ts'
import type { LinkCard } from './visual/types.ts'

export { publisherName }
// What a link is shown as (an article to read, a product, or a plain link): one rule for the Mac and the app.
export { isProduct, linkRole, type LinkRole } from '../../../../shared/articles.ts'
import { linkRole } from '../../../../shared/articles.ts'

/*
 * Articles in the chat as stories (chat/Links.tsx), the part that is arithmetic: how the code lays them out (the
 * model has no say in it), masthead names, the rubric Faro gives a story, the line of facts under it, keyboard
 * navigation, and which story opens in Faro's reader. Pure, tested in ui/test/articulos.test.ts.
 */

/**
 * Where a story's picture goes. A story is told open on the page, one after another: its headline, what Faro says of
 * it, and its picture wide under the words. Up to three stories each show theirs that way; in a longer list only the
 * first does and the rest keep a small one beside their words, so the list still fits a look, on a phone too.
 */
export type StoryPhoto = 'wide' | 'thumb'

export function storyPhoto(index: number, count: number): StoryPhoto {
  return index === 0 || count <= 3 ? 'wide' : 'thumb'
}

export interface Placed {
  item: LinkCard
  /** Its place in the visual as the model wrote it: its key, and the order it comes in. */
  index: number
}

/** A visual's links, parted into what each is: the stories first, then the things, then the plain links. */
export function shelve(items: readonly LinkCard[]): { articles: Placed[]; products: Placed[]; links: Placed[] } {
  const out = { articles: [] as Placed[], products: [] as Placed[], links: [] as Placed[] }
  items.forEach((item, index) => {
    const role = linkRole(item)
    out[role === 'article' ? 'articles' : role === 'product' ? 'products' : 'links'].push({ item, index })
  })
  return out
}

/**
 * Where an arrow key takes the focus among the `n` things of an answer, in the order they are read: down and right
 * to the next, up and left to the one before, Home and End. Undefined when the key is not one of those or would leave
 * them (the page scrolls as it always does).
 */
export function nextInShelf(key: string, i: number, n: number): number | undefined {
  if (n <= 0) return undefined
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return i + 1 < n ? i + 1 : undefined
    case 'ArrowLeft':
    case 'ArrowUp':
      return i > 0 ? i - 1 : undefined
    case 'Home':
      return 0
    case 'End':
      return n - 1
  }
  return undefined
}

/**
 * Splits an editorial note of the form `"Crónica y vídeo · PSOE: Sánchez apela…"` into `{ rubric, body }` when the
 * leading segment looks like a short editorial genre/tag (2–30 letters, no digits or currency signs).
 */
export function splitEditorialNote(raw: string | undefined): { rubric?: string; body: string } | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const sep = trimmed.indexOf(' · ')
  if (sep > 1 && sep <= 30) {
    const head = trimmed.slice(0, sep).trim()
    const rest = trimmed.slice(sep + 3).trim()
    if (rest && /^\p{L}[\p{L}\s/–—-]*$/u.test(head) && !/[$€£%\d]/.test(head)) {
      return { rubric: head, body: rest }
    }
  }
  return { body: trimmed }
}

/** Cleans noisy SEO prefix echoes (e.g. `"Amazon.com: Product Name : Category"`) when falling back to page description. */
export function cleanPageDescription(raw: string | undefined, title: string): string | undefined {
  let s = raw?.trim()
  if (!s) return undefined
  s = s.replace(/^amazon\.[a-z.]+\s*:\s*/i, '').trim()
  if (!s || s.toLowerCase() === title.trim().toLowerCase()) return undefined
  return s
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * When a page was published, in her words: a date alone is «hoy», «ayer» or the date; with its hour, how long ago.
 * Ahead of this device's clock it is the date, never «hace…». Undefined when there is no date to say.
 */
function articleDateLabel(value: string | undefined, now: Date): { when: string; absolute: boolean } | undefined {
  if (!value) return
  const day = DATE_ONLY.exec(value)
  const at = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value)
  if (!Number.isFinite(at.getTime())) return
  const days = daysAgo(at, now)
  if (day && (days === 0 || days === 1)) return { when: t(days === 0 ? 'fmt.hoy' : 'fmt.ayer'), absolute: false }
  if (day || at > now || days >= 7) return { when: dayShort(at, now), absolute: true }
  return { when: ago(at, now), absolute: false }
}

export function whenWords(published: string | undefined, now = new Date()): string | undefined {
  return articleDateLabel(published, now)?.when
}

/** Estimated reading time in minutes for a card (`readMinutes` or server-measured `minutes`). */
export function readMinutesOf(card: Pick<LinkCard, 'minutes' | 'readMinutes'>): number | undefined {
  const n = card.readMinutes ?? card.minutes
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 120 ? n : undefined
}

/**
 * The small line over a title: the site, when, and «6 min» only on a card that is read here (the minutes say «se lee
 * aquí»; one that opens in the browser says nothing of time).
 */
export function metaParts(card: LinkCard, now = new Date()): string[] {
  const parts = [card.site]
  const published = articleDateLabel(card.published, now)
  if (published) parts.push(card.datesVerified ? t(published.absolute ? 'articulos.publicadoEl' : 'articulos.publicadoFecha', { when: published.when }) : published.when)
  const updated = card.modified !== card.published && articleDateLabel(card.modified, now)
  if (updated) parts.push(t(updated.absolute ? 'articulos.actualizadoEl' : 'articulos.actualizadoFecha', { when: updated.when }))
  const mins = readMinutesOf(card)
  if (card.readable && mins) parts.push(t('articulos.min', { n: mins }))
  return parts
}

/**
 * The watercolour of a card without a picture: from its address, never from its place, so the same article has the
 * same wash everywhere in the app; one of twelve per scene, so the painted ones are few and shared (art/Wash.tsx).
 */
export const cardSeed = (url: string): number => seedOf(url) % 12

/** Whether a card opens in Faro's reader: the Mac has a body for it and it can be named (its visual's message, its number). */
export const opensHere = (card: Pick<LinkCard, 'readable' | 'ref'>, message: string | undefined): boolean => card.readable === true && card.ref !== undefined && !!message
