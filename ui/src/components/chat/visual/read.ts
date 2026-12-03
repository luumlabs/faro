import { offerDeadline, stockState } from '../../../../../shared/product-offer.ts'
import { readHour } from '../../../../../shared/hours.ts'
import { clockText } from '../../../fmt.ts'
import { formatDateLabel, parseIso } from './format.ts'
import type { Bullet, Chart, Deck, FileCard, GalleryImage, GalleryMode, LinkCard, Slide, StepsChart, TimelineChart, VisualPayload } from './types.ts'

/*
 * What a message's `visual` is, read with care (ui/test/visual.test.ts): the server validates what a tool shows,
 * but a client draws only what it recognises, so an unknown version or a broken shape is simply nothing to draw,
 * never an exception in the middle of a conversation.
 */

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function readVisual(raw: unknown): VisualPayload | undefined {
  if (!isObject(raw) || raw.v !== 1) return undefined
  const locale = typeof raw.locale === 'string' && raw.locale ? raw.locale : 'es'
  if (raw.kind === 'board' && Array.isArray(raw.charts)) {
    const charts = raw.charts.filter((c): c is Chart => isObject(c) && typeof c.type === 'string')
    return charts.length ? { v: 1, kind: 'board', title: typeof raw.title === 'string' ? raw.title : undefined, locale, charts } : undefined
  }
  if (raw.kind === 'deck' && isObject(raw.deck) && Array.isArray(raw.deck.slides)) {
    const slides = raw.deck.slides.filter((s): s is Slide => isObject(s) && typeof s.layout === 'string')
    return slides.length ? { v: 1, kind: 'deck', locale, deck: { ...(raw.deck as unknown as Deck), slides } } : undefined
  }
  return undefined
}

/** A question slide's state, as the server adds it when the messages are listed (contract §4.2). */
export interface ChoiceState {
  status: 'open' | 'answered' | 'expired' | 'withdrawn'
  later: boolean
  option?: string
  label?: string
  text?: string
}

export function choiceState(slide: unknown): ChoiceState | undefined {
  const s = isObject(slide) && isObject(slide.state) ? slide.state : undefined
  if (!s || typeof s.status !== 'string' || !['open', 'answered', 'expired', 'withdrawn'].includes(s.status)) return undefined
  return {
    status: s.status as ChoiceState['status'],
    later: s.later === true,
    ...(typeof s.option === 'string' ? { option: s.option } : {}),
    ...(typeof s.label === 'string' ? { label: s.label } : {}),
    ...(typeof s.text === 'string' ? { text: s.text } : {}),
  }
}

/** The questions (`ask_person` ids) a visual carries as slides: their cards are not shown a second time. */
export function visualAsks(raw: unknown): string[] {
  const v = readVisual(raw)
  if (v?.kind !== 'deck') return []
  return v.deck.slides.flatMap((s) => (s.layout === 'choice' && typeof s.ask === 'string' && s.ask ? [s.ask] : []))
}

/** A bullet list as lines of text, nested ones indented by their depth. */
export function bulletLines(bullets: unknown): { text: string; depth: 0 | 1 }[] {
  if (!Array.isArray(bullets)) return []
  return (bullets as (Bullet | string)[]).flatMap((b) => {
    if (typeof b === 'string') return b.trim() ? [{ text: b, depth: 0 as const }] : []
    if (!isObject(b) || typeof b.text !== 'string') return []
    const sub = Array.isArray(b.sub) ? b.sub.filter((s): s is string => typeof s === 'string' && !!s.trim()) : []
    return [{ text: b.text, depth: 0 as const }, ...sub.map((text) => ({ text, depth: 1 as const }))]
  })
}

/** A picture of the conversation, by its id: the only kind of picture a visual may show (never an address). */
export const isImageId = (v: unknown): v is string => typeof v === 'string' && /^img_[a-z0-9]+$/.test(v)

const words = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

/**
 * A links chart's cards, each with an http(s) address to open and a title. What a card says came from outside
 * (the agent, a page): only words are kept, and a picture only by its id.
 */
export function linkCards(items: unknown): LinkCard[] {
  if (!Array.isArray(items)) return []
  return items.flatMap((raw): LinkCard[] => {
    if (!isObject(raw) || typeof raw.url !== 'string') return []
    let url: URL
    try {
      url = new URL(raw.url)
    } catch {
      return []
    }
    if (!/^https?:$/.test(url.protocol)) return []
    const site = words(raw.site) ?? url.hostname.replace(/^www\./, '')
    const card: LinkCard = { url: url.href, site, title: words(raw.title) ?? site }
    const description = words(raw.description)
    if (description) card.description = description
    const note = words(raw.note)
    if (note) card.note = note
    const price = words(raw.price)
    if (price) card.price = price
    if (raw.kind === 'product') {
      const availability = stockState(raw.availability)
      if (availability) card.availability = availability
      if (typeof raw.priceValidUntil === 'string' && offerDeadline(raw.priceValidUntil)) card.priceValidUntil = raw.priceValidUntil
      if (typeof raw.offerReadAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(raw.offerReadAt) && Number.isFinite(Date.parse(raw.offerReadAt))) card.offerReadAt = raw.offerReadAt
      if (words(raw.seller)) card.seller = (raw.seller as string).slice(0, 100)
    }
    if (isImageId(raw.image)) card.image = raw.image
    readArticle(raw, card)
    return [card]
  })
}

const KINDS = new Set(['article', 'product', 'page'])
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/
/** The earliest date a page can say it was published, and how far ahead of this clock (two days: time zones). */
const FIRST_DAY = Date.UTC(1990, 0, 1)
const AHEAD_MS = 2 * 86_400_000

/**
 * What the Mac read of a card's page (diseno-articulos.md §2.2), each in its exact shape: a number in the visual from
 * 0 to 63, a date between 1990 and two days from now, whole minutes from 1 to 120, a language tag, a direction, lines
 * within their limits. Whatever does not fit is left out: the card is then shown as one saved before.
 */
function readArticle(raw: Record<string, unknown>, card: LinkCard) {
  if (Number.isInteger(raw.ref) && (raw.ref as number) >= 0 && (raw.ref as number) <= 63) card.ref = raw.ref as number
  if (typeof raw.kind === 'string' && KINDS.has(raw.kind)) card.kind = raw.kind as LinkCard['kind']
  const byline = words(raw.byline)
  if (byline) card.byline = byline.slice(0, 80)
  if (typeof raw.published === 'string' && DATE.test(raw.published)) {
    const at = Date.parse(raw.published)
    if (Number.isFinite(at) && at >= FIRST_DAY && at <= Date.now() + AHEAD_MS) card.published = raw.published
  }
  if (Number.isInteger(raw.minutes) && (raw.minutes as number) >= 1 && (raw.minutes as number) <= 120) card.minutes = raw.minutes as number
  if (Number.isInteger(raw.readMinutes) && (raw.readMinutes as number) >= 1 && (raw.readMinutes as number) <= 120) card.readMinutes = raw.readMinutes as number
  if (typeof raw.readable === 'boolean') card.readable = raw.readable
  const quote = words(raw.quote)
  if (quote) card.quote = quote.slice(0, 280)
  if (Array.isArray(raw.highlights)) {
    const highlights = raw.highlights
      .map((h) => (typeof h === 'string' ? h.replace(/\s+/g, ' ').trim() : ''))
      .filter(Boolean)
      .map((h) => h.slice(0, 140))
      .slice(0, 4)
    if (highlights.length) card.highlights = highlights
  }
  if (typeof raw.lang === 'string' && LANG.test(raw.lang)) card.lang = raw.lang
  if (raw.dir === 'ltr' || raw.dir === 'rtl') card.dir = raw.dir
}

const GALLERY_MODES = new Set<GalleryMode>(['resource', 'proof', 'compare'])

/** Editorial mode of a gallery (`resource`, `proof`, `compare`); undefined when absent or unrecognised. */
export function galleryMode(raw: unknown): GalleryMode | undefined {
  return typeof raw === 'string' && GALLERY_MODES.has(raw as GalleryMode) ? (raw as GalleryMode) : undefined
}

/** A gallery's pictures: the ones that are pictures of the conversation. */
export function galleryImages(images: unknown): GalleryImage[] {
  if (!Array.isArray(images)) return []
  return images.flatMap((raw): GalleryImage[] => {
    if (!isObject(raw) || !isImageId(raw.image)) return []
    const picture: GalleryImage = { image: raw.image }
    const label = words(raw.label)
    if (label) picture.label = label.slice(0, 48)
    const caption = words(raw.caption)
    if (caption) picture.caption = caption.slice(0, 160)
    const detail = words(raw.detail)
    if (detail) picture.detail = detail.slice(0, 280)
    const site = words(raw.site)
    if (site) picture.site = site
    return [picture]
  })
}

/** A type her system may be told a saved or shared file is: a plain one, never a page's or a drawing's that runs. */
const FILE_TYPE = /^(?:application\/(?:pdf|json|rtf|msword|xml|yaml|vnd\.[a-z0-9.-]+)|text\/(?:plain|csv|markdown|tab-separated-values|calendar|vcard)|image\/(?:png|jpeg|gif|webp)|video\/(?:mp4|quicktime|webm)|audio\/(?:mp4|mpeg|wav|aac))$/

/**
 * A files chart's cards: the ones the Mac keeps, by their id — a document, a video or a sound (fil_…) or a picture of
 * the conversation (img_…) — each under a name. A type nobody expected is saved as plain bytes; a video's picture is
 * one of the conversation's, and its length a number of seconds that makes sense.
 */
export function fileCards(items: unknown): FileCard[] {
  if (!Array.isArray(items)) return []
  return items.flatMap((raw): FileCard[] => {
    const name = isObject(raw) ? words(raw.name) : undefined
    if (!isObject(raw) || !name) return []
    const kept = isImageId(raw.image) ? { image: raw.image } : typeof raw.file === 'string' && /^fil_[a-z0-9]+$/.test(raw.file) ? { file: raw.file } : undefined
    if (!kept) return []
    const card: FileCard = { name, mime: typeof raw.mime === 'string' && FILE_TYPE.test(raw.mime) ? raw.mime : 'application/octet-stream', size: Number(raw.size) > 0 ? Number(raw.size) : 0, ...kept }
    if ('file' in kept && isImageId(raw.poster)) card.poster = raw.poster
    if ('file' in kept && typeof raw.duration === 'number' && raw.duration > 0 && raw.duration < 1e7) card.duration = raw.duration
    return [card]
  })
}

/**
 * The pictures a visual shows in its own place (a gallery's, a slide's): the same ones are not shown again loose
 * under the turn that made them.
 */
export function visualImages(raw: unknown): string[] {
  const v = readVisual(raw)
  if (!v) return []
  // A ficha's picture is shown in its print (chat/Facts.tsx): it is not shown again loose either.
  const ofChart = (c: Chart) => (c.type === 'gallery' ? galleryImages(c.images).map((g) => g.image) : c.type === 'facts' && isImageId(c.image) ? [c.image] : [])
  if (v.kind === 'board') return v.charts.flatMap(ofChart)
  return v.deck.slides.flatMap((s) => [
    ...('image' in s && isImageId(s.image) ? [s.image] : []),
    ...(s.layout === 'gallery' ? galleryImages(s.images).map((g) => g.image) : []),
    ...('chart' in s && isObject(s.chart) ? ofChart(s.chart) : []),
  ])
}

/** A line with its **bold** runs marked, as parts of plain text (never HTML). A mark left open, or with nothing in it, is text. */
export function boldParts(text: string): { text: string; bold: boolean }[] {
  const parts: { text: string; bold: boolean }[] = []
  let at = 0
  let from = 0
  while (from < text.length) {
    const open = text.indexOf('**', from)
    const close = open === -1 ? -1 : text.indexOf('**', open + 2)
    if (close === -1) break
    from = close + 2
    if (close === open + 2) continue
    if (open > at) parts.push({ text: text.slice(at, open), bold: false })
    parts.push({ text: text.slice(open + 2, close), bold: true })
    at = from
  }
  if (at < text.length) parts.push({ text: text.slice(at), bold: false })
  return parts
}

/** One stop of a plan or of a line of time, as chat/Outline.tsx draws it. */
export interface TrackItem {
  /** What hangs in the margin of a numbered plan: its number. Nothing in a checklist or a timeline. */
  mark: string
  /** When, short, as she reads dates in a margin: «20 nov», with the year only when it is not this one. */
  when?: string
  /** `when` was made from a date, so it is short and stays on one line; otherwise it is the model's own words, which may wrap. */
  dated?: true
  /** The date is today: the piece says «hoy» in its place, in its own language. */
  today?: true
  /** Where she is now on the line: today, or the month it is (a line of months never says «hoy», but it can say where she is). */
  current?: true
  title: string
  detail?: string
  state?: 'done' | 'doing' | 'todo' | 'blocked'
}

const STATES = ['done', 'doing', 'todo', 'blocked'] as const

/**
 * A date as the margin of a plan says it: «20 nov» for a day of this year, «15 ene 2027» for another year; a month or a
 * year always with its year (a bare «mar» is nothing); anything that is not an ISO date as it was written. `today` is
 * the day itself. `current` is also true for the month it is: that is as near as a date given by months can say «now»
 * (a year is too wide a thing to say where she is in).
 */
export function marginDate(date: string, locale: string, now: Date): { when: string; today: boolean; current: boolean; dated: boolean } {
  const p = parseIso(date)
  // An hour of the day («14:30», «2:30 p. m.») is written as her clock writes hours, and kept whole on its line, as a date.
  if (!p && readHour(date)) return { when: clockText(date), today: false, current: false, dated: true }
  if (!p) return { when: date, today: false, current: false, dated: false }
  const thisYear = p.date.getFullYear() === now.getFullYear()
  const thisMonth = thisYear && p.date.getMonth() === now.getMonth()
  const today = p.precision === 'day' && thisMonth && p.date.getDate() === now.getDate()
  const current = today || (p.precision === 'month' && thisMonth)
  return { when: formatDateLabel(date, locale, 'short', !(p.precision === 'day' && thisYear)), today, current, dated: true }
}

/** The steps of a plan, or the events of a timeline, as one track of stops. `now` is the day «today» is (her clock by default). */
export function trackItems(chart: StepsChart | TimelineChart, locale: string, now: Date = new Date()): TrackItem[] {
  const raw: unknown[] = chart.type === 'steps' ? chart.items : chart.events
  if (!Array.isArray(raw)) return []
  const items: TrackItem[] = []
  for (const x of raw) {
    if (!isObject(x) || typeof x.title !== 'string' || !x.title.trim()) continue
    // Numbered as they are shown: a step with nothing to say does not take a number from the one after it.
    const item: TrackItem = { mark: chart.type === 'steps' && chart.style !== 'checklist' ? String(items.length + 1) : '', title: x.title }
    const date = words(x.date)
    if (date) {
      const d = marginDate(date, locale, now)
      item.when = d.when
      if (d.dated) item.dated = true
      if (d.today) item.today = true
      if (d.current) item.current = true
    }
    const detail = words(x.detail)
    if (detail) item.detail = detail
    const state = chart.type === 'steps' ? STATES.find((s) => s === x.status) : x.done === true ? 'done' : undefined
    if (state) item.state = state
    items.push(item)
  }
  return items
}
