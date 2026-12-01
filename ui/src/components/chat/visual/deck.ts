import { seedOf } from '../../../art/marks-data.ts'

/*
 * A deck's arithmetic (docs/visual/diseno-visuales.md §1.11; critica.md §5, §11.3 V3), pure and tested in
 * ui/test/deck.test.ts: which slides are mounted, how far each one is from the middle while she slides (the wash goes
 * at 70 % of the ink), the watercolour of a cover, what a slide says aloud and to the presenter, the small ink line of
 * a figure, and which keys are the deck's. chat/Deck.tsx and chat/Slides.tsx draw what this says.
 */

/** Slides mounted on each side of the one on screen: a finger never slides onto an empty sheet, and 40 slides are 3. */
export const AROUND = 1

/** The slides mounted around `index` (both ends included): the one on screen and its neighbours. */
export function mountedSlides(index: number, count: number, around: number = AROUND): { from: number; to: number } {
  if (count <= 0) return { from: 0, to: -1 }
  const at = Math.max(0, Math.min(count - 1, Math.round(index) || 0))
  return { from: Math.max(0, at - around), to: Math.min(count - 1, at + around) }
}

/**
 * How far slide `i` is from where the strip stands, in slides: 0 in the middle, −1 one to the left, 1 one to the
 * right (and no further). Its wash moves by this times −30 % of its width: it lags behind the ink, at 70 % of it.
 */
export function shiftOf(scrollLeft: number, pageWidth: number, i: number): number {
  if (!(pageWidth > 0)) return 0
  const d = (i * pageWidth - scrollLeft) / pageWidth
  return Math.max(-1, Math.min(1, Math.round(d * 1000) / 1000))
}

/** The scenes a cover is painted in. */
export const COVER_SCENES = ['still', 'dawn', 'tide', 'dusk'] as const
export type CoverScene = (typeof COVER_SCENES)[number]

/** A cover's watercolour, from its title: every deck has its own, and always the same one. */
export function coverScene(title: string): { scene: CoverScene; seed: number } {
  const seed = seedOf(title.trim().toLowerCase())
  return { scene: COVER_SCENES[seed % COVER_SCENES.length]!, seed: seed % 997 }
}

/**
 * The scenes that lay the sea under the light, the rose or the sand (art/Wash.tsx: dawn and dusk). Two glazes that
 * meet on wet paper go to mud: the sea under the rose is a grey-mauve, the sea under the sand a khaki. A painter keeps
 * the pigments apart, and so does a sheet (deck.css `.slide-apart`): the warm sky above, the sea below, paper between.
 */
const SEA_UNDER_LIGHT: readonly CoverScene[] = ['dawn', 'dusk']

/** The classes of a sheet's wash: its own, and the one that keeps the pigments of its scene apart when they would go to mud. */
export const skyClass = (scene: string, own: string): string => ((SEA_UNDER_LIGHT as readonly string[]).includes(scene) ? `${own} slide-apart` : own)

/**
 * Whether a chapter's number is a word of its own and not a numeral. «7», «II» and «2.3» are numerals, large and in serif;
 * from the fourth character on («Parte II», «Capítulo 3») it would be a huge «Parte…», so it is set above the title, in
 * italics, whole.
 */
export const chapterWord = (number: unknown): boolean => typeof number === 'string' && [...number.trim()].length > 3

const NOTES_MAX = 600

/** A slide's speaker notes, as text (the Mac already cut them at 600): only seen large, never in the conversation. */
export function slideNotes(slide: unknown): string | undefined {
  const notes = slide && typeof slide === 'object' ? (slide as { notes?: unknown }).notes : undefined
  if (typeof notes !== 'string') return undefined
  const s = notes.trim().slice(0, NOTES_MAX)
  return s || undefined
}

/** What a slide is called aloud («Diapositiva 3 de 12: …»): its title, else its quote, chart, figure or items. */
export function slideTitle(slide: unknown): string {
  if (!slide || typeof slide !== 'object') return ''
  const s = slide as Record<string, unknown>
  const firstLabel = (v: unknown) => (Array.isArray(v) && v[0] && typeof v[0] === 'object' ? (v[0] as Record<string, unknown>).label : undefined)
  const firstTitle = (v: unknown) => (Array.isArray(v) && v[0] && typeof v[0] === 'object' ? (v[0] as Record<string, unknown>).title : undefined)
  const chartTitle = s.chart && typeof s.chart === 'object' ? (s.chart as Record<string, unknown>).title : undefined
  const versusTitle =
    s.layout === 'versus' && s.left && s.right && typeof s.left === 'object' && typeof s.right === 'object'
      ? [String((s.left as Record<string, unknown>).heading ?? '').trim(), String((s.right as Record<string, unknown>).heading ?? '').trim()].filter(Boolean).join(' · ')
      : undefined
  const said = [s.title, s.quote, chartTitle, firstLabel(s.metrics), versusTitle, firstTitle(s.items), s.caption, s.body].find((v): v is string => typeof v === 'string' && !!v.trim())
  return (said ?? '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

const LAYOUT_KEYS = {
  title: 'visual.layoutTitle',
  section: 'visual.layoutSection',
  bullets: 'visual.layoutBullets',
  columns: 'visual.layoutColumns',
  image: 'visual.layoutImage',
  quote: 'visual.layoutQuote',
  metric: 'visual.layoutMetric',
  chart: 'visual.layoutChart',
  table: 'visual.layoutTable',
  timeline: 'visual.layoutTimeline',
  comparison: 'visual.layoutComparison',
  agenda: 'visual.layoutAgenda',
  closing: 'visual.layoutClosing',
  choice: 'visual.layoutChoice',
  split: 'visual.layoutSplit',
  cards: 'visual.layoutCards',
  steps: 'visual.layoutSteps',
  versus: 'visual.layoutVersus',
  callout: 'visual.layoutCallout',
  gallery: 'visual.layoutGallery',
  links: 'visual.layoutLinks',
} as const

export type SlideLayoutKey = (typeof LAYOUT_KEYS)[keyof typeof LAYOUT_KEYS]

/** Translation key for a slide's layout kind, shown beside its title in the slide overview index. */
export function slideLayoutKey(slide: unknown): SlideLayoutKey {
  const layout = slide && typeof slide === 'object' ? (slide as { layout?: unknown }).layout : undefined
  if (typeof layout === 'string' && layout in LAYOUT_KEYS) return LAYOUT_KEYS[layout as keyof typeof LAYOUT_KEYS]
  return LAYOUT_KEYS.bullets
}

/**
 * The small ink line under a figure (a metric slide's `trend`): its path in a box `w` × `h` with `pad` inside, and
 * where it ends (its dot). Undefined with fewer than two numbers, or more than sixty.
 */
export function trendLine(values: unknown, w: number, h: number, pad = 2): { d: string; end: { x: number; y: number } } | undefined {
  if (!Array.isArray(values) || values.length > 60) return undefined
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
  if (v.length < 2) return undefined
  const lo = Math.min(...v)
  const hi = Math.max(...v)
  const span = hi - lo || 1
  const x = (i: number) => pad + ((w - 2 * pad) * i) / (v.length - 1)
  const y = (n: number) => (hi === lo ? h / 2 : h - pad - ((h - 2 * pad) * (n - lo)) / span)
  const r = (n: number) => Math.round(n * 100) / 100
  const d = v.map((n, i) => `${i ? 'L' : 'M'}${r(x(i))} ${r(y(n))}`).join('')
  return { d, end: { x: r(x(v.length - 1)), y: r(y(v.at(-1)!)) } }
}

/**
 * The same line with the area under it: from the line down to the base of its box (`h` less `pad`), written in absolute
 * M L Z so that it can be painted (art/paint-data.ts). `base` is where the area stands, for the pigment to settle towards.
 */
export function trendArea(values: unknown, w: number, h: number, pad = 2): { d: string; end: { x: number; y: number }; area: string; base: number; from: number; to: number } | undefined {
  const line = trendLine(values, w, h, pad)
  if (!line) return undefined
  const v = (values as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
  const base = h - pad
  return { ...line, area: `${line.d}L${line.end.x} ${base}L${pad} ${base}Z`, base, from: v[0]!, to: v.at(-1)! }
}

/**
 * How a quote is set: large for a phrase (undefined), `l` for a few lines and `xl` for a paragraph, each smaller than the
 * one before. A long quote at the size of a short one fills the sheet with seven lines and no air.
 */
export function quoteSize(quote: unknown): 'l' | 'xl' | undefined {
  const n = typeof quote === 'string' ? quote.trim().length : 0
  return n > 220 ? 'xl' : n > 100 ? 'l' : undefined
}

/** The seed of a slide's small drawings, from the words they sit under: the same words, the same hand, on every device. */
export const slideSeed = (text: unknown): number => seedOf(String(text ?? '').trim().toLowerCase()) % 997

/** One element between the one a key came from and the deck: whether it takes words, or scrolls by itself. */
export interface KeyHop {
  field: boolean
  scrollsX: boolean
  scrollsY: boolean
}

/**
 * Whether a key that moves the deck is the deck's (diseno-visuales.md §1.11, audit C097): one nobody used before it
 * (a chart's arrows are the chart's), not from a field where she writes, and not from inside something that scrolls
 * that way by itself (a wide table, a long slide). From a drawn control of the bar, it is the deck's.
 */
export function deckOwnsKey(key: string, hops: readonly KeyHop[], used = false): boolean {
  if (used || hops.some((h) => h.field)) return false
  const across = key === 'ArrowLeft' || key === 'ArrowRight'
  const along = key === 'PageUp' || key === 'PageDown'
  const ends = key === 'Home' || key === 'End'
  if (!across && !along && !ends) return false
  return !hops.some((h) => (across && h.scrollsX) || (along && h.scrollsY) || (ends && (h.scrollsX || h.scrollsY)))
}

/** The presenter's keys, seen large: F asks for the whole screen, N opens or closes the speaker notes. */
export function presenterKey(key: string): 'screen' | 'notes' | undefined {
  const k = key.toLowerCase()
  return k === 'f' ? 'screen' : k === 'n' ? 'notes' : undefined
}

/** Toggles the deck's slide overview index (shortcut G). */
export const overviewKey = (key: string): boolean => key.toLowerCase() === 'g'

/** How much larger a chart on a slide seen large is drawn, from the slide's width (diseno-visuales.md §1.7). */
export const largeScale = (width: number): number => (Number.isFinite(width) ? Math.round(Math.min(1.6, Math.max(1, width / 720)) * 100) / 100 : 1)

/** The slide a pointer on the ruler stands for: `x` from its left edge, along its `width`. */
export function rulerAt(x: number, width: number, count: number): number {
  if (count <= 1 || !(width > 0)) return 0
  return Math.max(0, Math.min(count - 1, Math.round((x / width) * (count - 1))))
}
