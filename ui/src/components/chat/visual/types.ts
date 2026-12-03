import type { ArticleDates } from '../../../../../shared/article-dates.ts'
import type { OfferSnapshot } from '../../../../../shared/product-offer.ts'
/*
 * The normalized visual spec the server validated (server/src/tools/visual-schema.ts, «Normalized shape»).
 * Mirrored by hand: keep both in step. The app only draws what the server accepted.
 */

export const VISUAL_VERSION = 1

export type NumberFormat = 'number' | 'integer' | 'decimal' | 'currency' | 'percent' | 'compact'
export type Tone = 'neutral' | 'good' | 'warning' | 'bad' | 'accent'
export type Cell = string | number | boolean | null

/** How a chart's numbers read: `percent` takes values already in percent (25 → 25 %). */
export interface ValueFormat {
  format?: NumberFormat
  /** ISO 4217 code for `currency`: EUR, USD, MXN… */
  currency?: string
  /** Suffix for plain numbers: "kg", "h", "km". */
  unit?: string
  decimals?: number
}

export interface Series {
  name: string
  values: (number | null)[]
  /** Combo charts only. */
  kind?: 'bar' | 'line'
}

export interface Target {
  value: number
  label?: string
}

interface Base extends ValueFormat {
  title?: string
  subtitle?: string
  /** Source or note under the chart. */
  caption?: string
  /** Width in a dashboard. Defaults by type (pies and gauges take half, the rest the full width). */
  span?: 'full' | 'half'
}

/** A moment on a category axis («rebajas» at «Ago»): drawn as a dashed hairline with its words on top. */
export interface ChartMark {
  /** One of the chart's labels, exactly as written in `labels`. */
  at: string
  /** What happened, in a few words (≤ 60 characters). */
  label: string
}

export interface BarChart extends Base {
  type: 'bar'
  labels: string[]
  series: Series[]
  horizontal?: boolean
  stacked?: boolean
  /** A label to emphasize: the other bars recede. */
  highlight?: string
  target?: Target
  xLabel?: string
  yLabel?: string
  marks?: ChartMark[]
}

export interface LineChart extends Base {
  type: 'line' | 'area'
  labels: string[]
  series: Series[]
  curve?: 'smooth' | 'straight' | 'step'
  /** Area only. */
  stacked?: boolean
  /** A series name to emphasize. */
  highlight?: string
  target?: Target
  xLabel?: string
  yLabel?: string
  marks?: ChartMark[]
}

export interface ComboChart extends Base {
  type: 'combo'
  labels: string[]
  /** Each with `kind`: bars and lines on one shared axis. */
  series: Series[]
  target?: Target
  xLabel?: string
  yLabel?: string
  marks?: ChartMark[]
}

export interface Slice {
  label: string
  value: number
}

export interface PieChart extends Base {
  type: 'pie' | 'donut'
  slices: Slice[]
  /** Donut: what the center says under the total ("Total", "gastado"). */
  centerLabel?: string
}

export interface Point {
  x: number
  y: number
  size?: number
  label?: string
}

export interface ScatterChart extends Base {
  type: 'scatter' | 'bubble'
  series: { name: string; points: Point[] }[]
  xLabel?: string
  yLabel?: string
  xFormat?: ValueFormat
}

export interface SpatialChart extends Base {
  type: 'scatter3d' | 'bar3d' | 'line3d'
  series: { name: string; points: { x: number; y: number; z: number; label?: string }[] }[]
  xLabel?: string
  yLabel?: string
  zLabel?: string
}

export interface Bin {
  from: number
  to: number
  count: number
}

export interface HistogramChart extends Base {
  type: 'histogram'
  bins: Bin[]
  xLabel?: string
  yLabel?: string
}

export interface HeatmapChart extends Base {
  type: 'heatmap'
  x: string[]
  y: string[]
  /** One row per `y`, one value per `x`. */
  values: (number | null)[][]
}

export interface FunnelChart extends Base {
  type: 'funnel'
  stages: Slice[]
}

export interface WaterfallStep {
  label: string
  /** The change (+/-); ignored on a total, which is computed. */
  value: number
  total?: boolean
}

export interface WaterfallChart extends Base {
  type: 'waterfall'
  steps: WaterfallStep[]
}

/** One flow of a sankey: from where, to where, how much. */
export interface FlowLink {
  from: string
  to: string
  /** > 0, in the chart's format. */
  value: number
}

/**
 * Where something comes from and where it goes: a sankey of up to 5 columns, drawn by chat/plot/Flow.tsx (laid out
 * by flow.ts).
 */
export interface FlowChart extends Base {
  type: 'flow'
  /** Duplicated pairs are summed by the reader; no cycles; no self-links. */
  links: FlowLink[]
}

export interface RadarChart extends Base {
  type: 'radar'
  axes: string[]
  series: Series[]
  max?: number
}

export interface GaugeBand {
  to: number
  tone: 'good' | 'warning' | 'bad'
}

export interface GaugeChart extends Base {
  type: 'gauge'
  value: number
  min: number
  max: number
  target?: number
  label?: string
  bands?: GaugeBand[]
}

export interface ProgressItem {
  label: string
  value: number
  max: number
  note?: string
}

export interface ProgressChart extends Base {
  type: 'progress'
  items: ProgressItem[]
}

export interface Kpi extends ValueFormat {
  label: string
  value: number | string
  /** Change vs. a previous period, in the same units, or in percent with `deltaFormat: "percent"`. */
  delta?: number
  deltaFormat?: 'percent' | 'value'
  /** "vs. mes pasado". */
  deltaLabel?: string
  /** Whether up is good (default), bad (spending, latency) or neither. */
  goodWhen?: 'up' | 'down' | 'neutral'
  /** Up to 60 points for the sparkline. */
  trend?: number[]
  note?: string
}

export interface KpiChart extends Base {
  type: 'kpi'
  items: Kpi[]
}

export interface Column extends Omit<ValueFormat, 'format'> {
  label: string
  format?: NumberFormat | 'text' | 'date'
  align?: 'left' | 'right' | 'center'
}

export interface TableChart extends Base {
  type: 'table'
  columns: Column[]
  rows: Cell[][]
  /** Ends in a row with the sum of each column of amounts: the model's own, when it wrote one, or one made by the reader (shared/table-total.ts). */
  total?: boolean
  sortable?: boolean
}

export interface TimelineEvent {
  /** ISO date ("2026-03-14", "2026-03", "2026") or free text ("Semana 1", "T2"). */
  date: string
  title: string
  detail?: string
  tone?: Tone
  done?: boolean
}

export interface TimelineChart extends Base {
  type: 'timeline'
  events: TimelineEvent[]
}

export interface ComparisonOption {
  name: string
  subtitle?: string
  pros: string[]
  cons: string[]
  /** The recommended one. */
  highlight?: boolean
  badge?: string
}

export interface ComparisonChart extends Base {
  type: 'comparison'
  options: ComparisonOption[]
  /** A row per criterion with one value per option (true/false show as ✓/—). */
  criteria: { label: string; values: Cell[] }[]
  verdict?: string
}

export type StepStatus = 'done' | 'doing' | 'todo' | 'blocked'

export interface StepItem {
  title: string
  detail?: string
  status?: StepStatus
  date?: string
}

export interface StepsChart extends Base {
  type: 'steps'
  style: 'numbered' | 'checklist'
  items: StepItem[]
}

export interface CalendarEvent {
  /** YYYY-MM-DD. */
  date: string
  /** HH:MM, 24 h. Without it, all day. */
  time?: string
  end?: string
  title: string
  place?: string
  tone?: Tone
}

export interface CalendarChart extends Base {
  type: 'calendar'
  view: 'agenda' | 'month' | 'week'
  /** Month view: YYYY-MM (defaults to the first event's month). Week view: any YYYY-MM-DD in the week. */
  start?: string
  events: CalendarEvent[]
}

export interface TreeNode {
  label: string
  subtitle?: string
  tone?: Tone
  children: TreeNode[]
}

export interface TreeChart extends Base {
  type: 'tree'
  root: TreeNode
}

export interface QuadrantPoint {
  label: string
  x: number
  y: number
  detail?: string
  tone?: Tone
  size?: number
}

/** A 2×2 strategic matrix: points positioned on two axes with optional named quadrants [tl, tr, bl, br]. */
export interface QuadrantChart extends Base {
  type: 'quadrant'
  xLabel?: string
  yLabel?: string
  quadrants?: [string, string, string, string]
  points: QuadrantPoint[]
}

export type DiagramShape = 'box' | 'pill' | 'diamond' | 'circle'

export interface DiagramNode {
  id: string
  label: string
  subtitle?: string
  group?: string
  tone?: Tone
  shape?: DiagramShape
}

export interface DiagramEdge {
  from: string
  to: string
  label?: string
  dashed?: boolean
}

/** A directed architecture, process or workflow diagram (distinct from a numeric sankey `flow`). */
export interface DiagramChart extends Base {
  type: 'diagram'
  direction?: 'LR' | 'TD'
  nodes: DiagramNode[]
  edges: DiagramEdge[]
}

/** One thing known of a subject: what it is called and what it is («Altura», «54 m»). */
export interface Fact {
  label: string
  value: string
  detail?: string
}

/** A ficha: a subject (its name is the `title`) and what is known of it, drawn by chat/Facts.tsx. */
export interface FactsChart extends Base {
  type: 'facts'
  /** A picture of the conversation (img_…); without one, a small wash is painted in its place. */
  image?: string
  facts: Fact[]
  /** Faro's sentence about it. */
  note?: string
}

export type Sky = 'sun' | 'partly' | 'cloud' | 'rain' | 'storm' | 'snow' | 'fog' | 'wind'

export interface WeatherDay {
  /** As the agent says it («Hoy», «Sábado»). */
  label?: string
  /** YYYY-MM-DD: without a label, the day is said from it. */
  date?: string
  sky: Sky
  high?: number
  low?: number
  note?: string
}

/** The weather of one to seven days in a place, drawn by chat/Weather.tsx. */
export interface WeatherChart extends Base {
  type: 'weather'
  place?: string
  days: WeatherDay[]
  /** Celsius unless it says Fahrenheit. */
  unit?: 'C' | 'F'
}

export type Travel = 'walk' | 'car' | 'bus' | 'train' | 'plane' | 'boat' | 'bike'

export interface RouteStop {
  title: string
  /** When, as written («09:40», «Día 2»). */
  time?: string
  place?: string
  detail?: string
  /** How one goes from this stop to the next. */
  by?: Travel
  /** How long that takes, as written («2 h 30 min»). */
  duration?: string
}

/** A journey in stops, drawn by chat/Route.tsx. */
export interface RouteChart extends Base {
  type: 'route'
  stops: RouteStop[]
}

/** A link as a card: what the agent said of it, and what the Mac read of its page. */
export interface LinkCard extends OfferSnapshot, ArticleDates {
  url: string
  /** The site, said by the server from the address: never by the page. */
  site: string
  title: string
  /** The page's own line about itself: outside content, plain text. */
  description?: string
  /** The agent's line: why it shows this one. */
  note?: string
  price?: string
  /** Its picture, one of the conversation's (img_…): fetched and checked by the Mac. */
  image?: string
  // What the Mac read of the page; all but `quote`, which the agent writes and the Mac checks. A card saved before
  // the Mac read articles has none of them: it is shown as before and opens outside.
  /** Its number in this visual (0…63): how the reader and her references name it. */
  ref?: number
  /** What the page is. */
  kind?: 'article' | 'product' | 'page'
  /** Its author or authors, as one plain line (≤ 80 characters). */
  byline?: string
  /** ISO 8601: a date (YYYY-MM-DD) or a date and time. */
  /** Minutes to read it (1…120), only when `readable`. */
  minutes?: number
  /** Optional reading-time hint (1…120), backward compatible with `minutes`. */
  readMinutes?: number
  /** Faro's reader has a body for it. */
  readable?: boolean
  /** A sentence of the page, word for word, found in its text by the Mac (≤ 280 characters). */
  quote?: string
  /** Up to 4 brief key takeaways for the card and reader. */
  highlights?: string[]
  /** The article's language: /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/. */
  lang?: string
  dir?: 'ltr' | 'rtl'
}

export interface LinksChart extends Base {
  type: 'links'
  items: LinkCard[]
}

export type GalleryMode = 'resource' | 'proof' | 'compare'

export interface GalleryImage {
  /** A picture of the conversation (img_…). */
  image: string
  /** Editorial step or side label (e.g. "Paso 1", "Antes", "Después"). */
  label?: string
  caption?: string
  /** Brief editorial explanation below the caption. */
  detail?: string
  /** A picture from the web: the site it came from. */
  site?: string
}

export interface GalleryChart extends Base {
  type: 'gallery'
  mode?: GalleryMode
  images: GalleryImage[]
}

/** A file Faro hands her: what its card says, and the id its bytes are kept under on the Mac. */
export interface FileCard {
  name: string
  mime: string
  size: number
  /** A document, a video or a sound (fil_…): a document fetched when she saves or shares it, a video or a sound played here. */
  file?: string
  /** A picture: one of the conversation's (img_…). */
  image?: string
  /** A video's picture for its card: one of the conversation's (img_…). */
  poster?: string
  /** How long a video or a sound lasts, in seconds. */
  duration?: number
}

export interface FilesChart extends Base {
  type: 'files'
  items: FileCard[]
}

export type Chart =
  | BarChart
  | LineChart
  | ComboChart
  | PieChart
  | ScatterChart
  | SpatialChart
  | HistogramChart
  | HeatmapChart
  | FunnelChart
  | WaterfallChart
  | FlowChart
  | RadarChart
  | GaugeChart
  | ProgressChart
  | KpiChart
  | TableChart
  | TimelineChart
  | ComparisonChart
  | StepsChart
  | CalendarChart
  | TreeChart
  | QuadrantChart
  | DiagramChart
  | FactsChart
  | WeatherChart
  | RouteChart
  | LinksChart
  | GalleryChart
  | FilesChart

export type ChartType = Chart['type']

export interface Bullet {
  /** Plain text; **bold** is allowed. */
  text: string
  sub?: string[]
}

export interface SlideColumn {
  heading?: string
  text?: string
  bullets: Bullet[]
}

export interface SlideMetric extends ValueFormat {
  value: number | string
  label: string
  delta?: number
  deltaFormat?: 'percent' | 'value'
  goodWhen?: 'up' | 'down' | 'neutral'
  /** Up to 60 points: a small ink line under the figure. */
  trend?: number[]
}

export interface SlideCard {
  title: string
  subtitle?: string
  value?: string | number
  badge?: string
  detail?: string
  tone?: Tone
  bullets?: string[]
}

export type SlideStepsStyle = 'numbered' | 'checklist' | 'track'

export interface VersusSide {
  heading: string
  badge?: string
  metric?: string
  text?: string
  bullets?: Bullet[]
  highlight?: boolean
}

interface SlideBase {
  title?: string
  subtitle?: string
  /** Speaker notes: shown only when the deck is seen large (presenting), never in the conversation. */
  notes?: string
}

export type Slide =
  | (SlideBase & { layout: 'title'; title: string; kicker?: string; byline?: string; image?: string })
  | (SlideBase & { layout: 'section'; title: string; number?: string })
  | (SlideBase & { layout: 'bullets'; title: string; bullets: Bullet[]; image?: string })
  | (SlideBase & { layout: 'columns'; title: string; left: SlideColumn; right: SlideColumn })
  | (SlideBase & { layout: 'image'; image: string; caption?: string; bullets: Bullet[]; fit: 'cover' | 'contain' })
  | (SlideBase & { layout: 'quote'; quote: string; author?: string; role?: string })
  | (SlideBase & { layout: 'metric'; metrics: SlideMetric[]; caption?: string })
  | (SlideBase & { layout: 'chart' | 'table' | 'timeline' | 'comparison'; chart: Chart; takeaway?: string })
  | (SlideBase & { layout: 'agenda'; items: string[]; current?: number })
  | (SlideBase & { layout: 'closing'; title: string; bullets: Bullet[]; contact?: string })
  | (SlideBase & { layout: 'split'; title: string; side?: 'left' | 'right'; chart: Chart; caption?: string; text?: string; bullets?: Bullet[]; metrics?: SlideMetric[]; takeaway?: string })
  | (SlideBase & { layout: 'split'; title: string; side?: 'left' | 'right'; image: string; caption?: string; text?: string; bullets?: Bullet[]; metrics?: SlideMetric[]; takeaway?: string })
  | (SlideBase & { layout: 'cards'; items: SlideCard[]; takeaway?: string })
  | (SlideBase & { layout: 'steps'; style?: SlideStepsStyle; items: StepItem[]; takeaway?: string })
  | (SlideBase & { layout: 'versus'; left: VersusSide; right: VersusSide; verdict?: string })
  | (SlideBase & { layout: 'callout'; kicker?: string; title: string; body?: string; tone?: Tone; metrics?: SlideMetric[]; bullets?: Bullet[]; source?: string })
  | (SlideBase & { layout: 'gallery'; mode?: GalleryMode; images: GalleryImage[]; caption?: string; takeaway?: string })
  | (SlideBase & { layout: 'links'; items: LinkCard[]; caption?: string; takeaway?: string })
  /** A question with 2–4 options to tap (it answers an `ask_person` question when `ask` is its id). */
  | (SlideBase & { layout: 'choice'; title: string; options: { id?: string; label: string; detail?: string; recommended?: boolean }[]; ask?: string })

export type SlideLayout = Slide['layout']

export interface Deck {
  title: string
  subtitle?: string
  slides: Slide[]
}

export type VisualPayload =
  | { v: 1; kind: 'board'; title?: string; locale: string; charts: Chart[] }
  | { v: 1; kind: 'deck'; locale: string; deck: Deck }
