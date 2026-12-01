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
