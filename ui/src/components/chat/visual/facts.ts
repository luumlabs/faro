import { isImageId } from './read.ts'
import type { Fact, FactsChart } from './types.ts'

/*
 * A ficha as chat/Facts.tsx draws it (the server read it: server/src/tools/visual-schema.ts readFacts): its name, its
 * picture by its id, its facts and Faro's sentence. Read with care all the same: what is not words is left out, a
 * picture only by the conversation's own id, never an address.
 */

export interface Ficha {
  title: string
  subtitle?: string
  /** One of the conversation's pictures (img_…); without one, its wash is painted in its place. */
  image?: string
  facts: Fact[]
  note?: string
  caption?: string
}

const words = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined)

export function fichaOf(c: FactsChart): Ficha {
  const facts = (Array.isArray(c.facts) ? c.facts : []).flatMap((f): Fact[] => {
    const label = words(f?.label, 48)
    const value = words(f?.value, 160)
    if (!label || !value) return []
    const detail = words(f?.detail, 200)
    return [detail ? { label, value, detail } : { label, value }]
  })
  const out: Ficha = { title: words(c.title, 140) ?? '', facts: facts.slice(0, 12) }
  const subtitle = words(c.subtitle, 240)
  if (subtitle) out.subtitle = subtitle
  if (isImageId(c.image)) out.image = c.image
  const note = words(c.note, 300)
  if (note) out.note = note
  const caption = words(c.caption, 300)
  if (caption) out.caption = caption
  return out
}

/**
 * Whether a ficha says more than a few words a fact (figures with their notes, like a report): then it goes down the
 * page fact by fact, its figures large, and takes a board's whole width (chat/Visual.tsx `spanOf`); at half of it, its
 * values and notes broke into a narrow column of short lines. A few words a fact stay a notebook page in two columns.
 */
export function saysMore(f: Ficha): boolean {
  return f.facts.some((x) => x.value.length > 32 || (x.detail?.length ?? 0) > 48)
}

/** A part of a fact's value: its own words, or the figure that opens it or one of its parts, with its % or currency after it. */
export type ValuePart = string | { figure: string; unit?: string }

/**
 * A figure at the start of a value or of one of its parts (after « · » or «; »): its sign or «≈», its thousands, its
 * decimals and a % or a currency («≈8.400», «62,5 %», «+44», «1 870», «12,50 €»). Never the inside of a version
 * (1.4.0), an hour (12:30), a duration (3:05) or a range (1–28), nor a number in the middle of a sentence.
 */
const FIGURE = /(^|\s·\s|;\s)((?:[≈~]\s?|[+±−-])?[€$£¥]?(?:\d{1,3}(?:[.,   ]\d{3}(?!\d))+|\d+)(?:[.,]\d+)?(?:\s?[%€$£¥])?)(?=\s|$|[,;)]|:\s)/g

/** A value in its parts, its figures apart, every character of it kept in order (copied, it is the same text). */
export function valueParts(value: string): ValuePart[] {
  const parts: ValuePart[] = []
  let at = 0
  for (const m of value.matchAll(FIGURE)) {
    const from = m.index + m[1]!.length
    if (from > at) parts.push(value.slice(at, from))
    const [, figure, unit] = /^(.*?\d)(\s?[%€$£¥])?$/.exec(m[2]!)!
    parts.push(unit ? { figure: figure!, unit } : { figure: figure! })
    at = from + m[2]!.length
  }
  if (at < value.length) parts.push(value.slice(at))
  return parts
}
