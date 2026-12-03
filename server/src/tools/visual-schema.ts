import type { OfferSnapshot } from '../../../shared/product-offer.ts'
/*
 * Visuals: the JSON an agent fills to show a chart, a small dashboard, a table, links as cards, a gallery of
 * pictures or a slide deck in the chat.
 *
 * Read leniently, checked strictly: the model may write `data`, `values`
 * or `labels` + `series`, Spanish or English type names, numbers as "1.234,5 €"; all of it is normalized to one
 * shape. Then every problem is reported with its path and a sentence that says how to fix it. Errors stop the
 * visual (the tool result lists them so the model calls again); warnings let it through and teach.
 *
 * The normalized shape (types below, down to `VisualPayload`) is mirrored in ui/src/components/chat/visual/types.ts.
 * Keep both in step.
 */

import { language } from '../i18n/index.ts'
import { bareQuote, NOT_WORDS } from '../services/article.ts'
import { hhmm, readHour } from '../../../shared/hours.ts'
import { withTotal } from '../../../shared/table-total.ts'
import { chartTypeAlias } from '../../../shared/visual-types.ts'

// ══ Normalized shape (mirrored in the UI) ═══════════════════════════════════════════════════════════════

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
 * Where something comes from and where it goes: a sankey of up to `LIMITS.flowColumns` columns, its names in columns
 * and its flows as water between them. It joined `Chart` with the app that draws it (chat/plot/Flow.tsx): an app
 * older than that shows nothing for it.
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

/** One thing known of a subject: what it is called and what it is («Altura», «54 m»), with a line more if it needs one. */
export interface Fact {
  label: string
  value: string
  detail?: string
}

/**
 * A ficha: a subject (a place, a person, a product, a book, a trip…) and what is known of it, drawn as a page of a
 * field notebook. Its name is the chart's `title`.
 */
export interface FactsChart extends Base {
  type: 'facts'
  /**
   * A picture of the conversation (img_…); before the tool has it, what a gallery's picture may be (an address,
   * «last», «screen», a local path). Without one, the app paints a small wash in its place.
   */
  image?: string
  facts: Fact[]
  /** Faro's sentence about it. */
  note?: string
}

export type Sky = 'sun' | 'partly' | 'cloud' | 'rain' | 'storm' | 'snow' | 'fog' | 'wind'

/** A day of weather: its name or its date, its sky, and its highest and lowest temperature. */
export interface WeatherDay {
  /** As the agent says it («Hoy», «Sábado»). */
  label?: string
  /** YYYY-MM-DD: without a label, the app says the day from it. */
  date?: string
  sky: Sky
  high?: number
  low?: number
  note?: string
}

/** The weather of one to seven days in a place: a row of small skies drawn by hand. */
export interface WeatherChart extends Base {
  type: 'weather'
  place?: string
  days: WeatherDay[]
  /** Celsius unless it says Fahrenheit. */
  unit?: 'C' | 'F'
}

export type Travel = 'walk' | 'car' | 'bus' | 'train' | 'plane' | 'boat' | 'bike'

/** A stop of a journey, and how one goes on from it to the next. */
export interface RouteStop {
  title: string
  /** When, as written («09:40», «Día 2»). */
  time?: string
  place?: string
  detail?: string
  /** How one goes from this stop to the next (the last stop has none). */
  by?: Travel
  /** How long that takes, as written («2 h 30 min»). */
  duration?: string
}

/** A journey in stops: a line of ink down the page with a dot at each one. */
export interface RouteChart extends Base {
  type: 'route'
  stops: RouteStop[]
}

/** A link as a card: what the agent said of it, and what the Mac read of its page (services/link-preview.ts). */
export interface LinkCard extends OfferSnapshot {
  url: string
  /** The site, said by the server from the address the page answered at: never by the page. */
  site: string
  title: string
  /** The page's own line about itself: outside content, shown as plain text. */
  description?: string
  /** The agent's line: why it shows this one. */
  note?: string
  price?: string
  /** Its picture, kept with the conversation's (img_…). Until the tool has fetched it, nothing. */
  image?: string
  // What the Mac read of the page (tools/visual-media.ts); all but `quote`, which the agent writes and the Mac checks.
  /** Its number in this visual (0…63), given once the media is filled: how the reader and her references name it. */
  ref?: number
  /** What the page is: its og:type and JSON-LD say; else a product if it has a price, an article if it reads. */
  kind?: 'article' | 'product' | 'page'
  /** Its author or authors, as one plain line (≤ 80 characters). */
  byline?: string
  /** ISO 8601: a date (YYYY-MM-DD) or a date and time, between 1990 and two days from now. */
  published?: string
  /** Minutes to read it (1…120), only when `readable`. */
  minutes?: number
  /** Estimated reading time in minutes (1…120), optional backward-compatible hint. */
  readMinutes?: number
  /** Faro's reader has a body for it. */
  readable?: boolean
  /** A sentence of the page, word for word, found in its text by the Mac (≤ `LIMITS.quoteChars`). */
  quote?: string
  /** Up to 4 brief key points from the article. */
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
  /**
   * A picture of the conversation (img_…); before the tool has it, the http(s) address it comes from, SCREEN /
   * SCREEN_BROWSER / SCREEN_MAC, or a server-side local path prefix (`local:…`, never sent to the app).
   */
  image: string
  /** Step or side badge (e.g. "Paso 1", "Antes", "Después"): ≤ 48 characters. */
  label?: string
  caption?: string
  /** Brief editorial explanation under the caption: ≤ 280 characters. */
  detail?: string
  /** A picture from the web: the site it came from. */
  site?: string
}

export interface GalleryChart extends Base {
  type: 'gallery'
  mode?: GalleryMode
  images: GalleryImage[]
}

/** A file of the agent's handed to her: what its card says, and where its bytes are kept. */
export interface FileCard {
  name: string
  /** Its type, decided from its bytes (services/attachments.ts sharedDocumentMime, services/shared-media.ts). */
  mime: string
  size: number
  /** Kept with the conversation's media once the tool has read it: a document, a video or a sound (fil_…), or a picture (img_…). */
  file?: string
  image?: string
  /** A video's picture for its card (img_…), when the Mac could make one. */
  poster?: string
  /** How long a video or a sound lasts, in seconds, when its headers say it. */
  duration?: number
  /** Server-side only, never sent to the app: where the agent says the file is. */
  path?: string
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
  /** Up to `LIMITS.trend` points: a small ink line under the figure. */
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

/*
 * A slide's `image` is a picture of the conversation (img_…). The model may also give an http(s) address: the tool
 * fetches it through the link preview's guard and puts its id here before anything is shown (tools/visual-media.ts).
 */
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
  /**
   * A question with 2–4 options. With `ask` (the id of an open `ask_person` question, or the one show_slides made
   * from the options' `then`), tapping one answers it: the options are then exactly the question's (ids, labels,
   * recommended), so the tap and the card can never disagree. Without `ask` the options are only shown (a vote
   * in a presentation): nothing reaches the agent.
   */
  | (SlideBase & { layout: 'choice'; title: string; options: ChoiceOption[]; ask?: string; asunto?: string; state?: ChoiceState })

/**
 * Where the slide's question stands, added when a conversation's messages are served (tools/visuals.ts
 * withChoiceState), never stored: «answered» with what she chose, «expired», «withdrawn», or still «open».
 */
export interface ChoiceState {
  status: 'open' | 'answered' | 'expired' | 'withdrawn'
  /** «Más tarde»: still open, waiting for her next digest. */
  later?: boolean
  /** The question's option id she tapped (null: she answered in her own words). */
  option?: string | null
  label?: string
  text?: string | null
  at?: string
}

export interface ChoiceOption {
  /** The question's option id ('o1'…) once linked to it. */
  id?: string
  label: string
  detail?: string
  recommended?: boolean
  /** Server-side only, never sent to the app: what the agent will do if she picks it (it becomes the question's `entonces`). */
  then?: string
}

export type SlideLayout = Slide['layout']

export interface Deck {
  title: string
  subtitle?: string
  slides: Slide[]
}

export type VisualPayload =
  | { v: 1; kind: 'board'; title?: string; locale: string; charts: Chart[] }
  | { v: 1; kind: 'deck'; locale: string; deck: Deck }

// ══ Limits ══════════════════════════════════════════════════════════════════════════════════════════════

export const LIMITS = {
  charts: 6,
  series: 8,
  categories: 60,
  points: 400,
  slices: 8,
  scatterPoints: 600,
  heatmapSide: 40,
  tableColumns: 12,
  tableRows: 500,
  kpis: 8,
  trend: 60,
  events: 60,
  calendarEvents: 200,
  steps: 30,
  options: 4,
  criteria: 24,
  treeNodes: 120,
  treeDepth: 6,
  funnel: 10,
  waterfall: 30,
  radarAxes: 12,
  radarSeries: 4,
  progress: 12,
  bins: 60,
  rawValues: 10_000,
  links: 8,
  /** A link's `quote`: cut at this many characters; shorter than `quoteMin`, it is not shown. */
  quoteChars: 280,
  quoteMin: 12,
  linkHighlights: 4,
  linkHighlightChars: 140,
  gallery: 12,
  galleryLabelChars: 48,
  galleryDetailChars: 280,
  files: 5,
  slides: 40,
  bullets: 8,
  metrics: 4,
  agenda: 10,
  /** A slide's speaker notes. */
  notes: 600,
  /** `marks` on one category axis. */
  marks: 12,
  flowLinks: 40,
  flowNodes: 24,
  /** The longest path of a flow, from one end to the other, plus one. */
  flowColumns: 5,
  quadrantPoints: 40,
  diagramNodes: 32,
  diagramEdges: 60,
  /** A ficha's facts, a forecast's days and a journey's stops. */
  facts: 12,
  weatherDays: 7,
  routeStops: 12,
  slideCards: 6,
  text: 600,
  bytes: 250_000,
} as const

export const CHART_TYPE_NAMES: Record<ChartType, string> = {
  bar: 'barras',
  line: 'líneas',
  area: 'áreas',
  combo: 'barras y línea',
  pie: 'circular',
  donut: 'anillo',
  scatter3d: 'dispersión 3D',
  bar3d: 'barras 3D',
  line3d: 'trayectoria 3D',
  scatter: 'dispersión',
  bubble: 'burbujas',
  histogram: 'histograma',
  heatmap: 'mapa de calor',
  funnel: 'embudo',
  waterfall: 'cascada',
  flow: 'flujo',
  radar: 'radar',
  gauge: 'indicador',
  progress: 'progreso',
  kpi: 'tarjetas de indicadores',
  table: 'tabla',
  timeline: 'línea de tiempo',
  comparison: 'comparación',
  steps: 'pasos',
  calendar: 'agenda',
  tree: 'organigrama',
  quadrant: 'cuadrante',
  diagram: 'diagrama',
  facts: 'ficha',
  weather: 'tiempo',
  route: 'trayecto',
  links: 'enlaces',
  gallery: 'galería',
  files: 'archivos',
}

// ══ Reading leniently, with issues ══════════════════════════════════════════════════════════════════════

/**
 * error: nothing is shown until it is fixed. warning: shown anyway, worth fixing. fixed: shown, and the server
 * already corrected it (the model is told what it changed, so it can say so or check it).
 */
export type Severity = 'error' | 'warning' | 'fixed'
export interface Issue {
  severity: Severity
  path: string
  message: string
}

type Obj = Record<string, unknown>

class Checker {
  issues: Issue[] = []
  /** The visual's locale: how a lone «.» or «,» reads when nothing else says (see readNumberToken). */
  locale = 'es'
  /** The writing style the current chart's own numbers prove («1.234,5» → es), or both when they disagree. */
  proof: { es?: string; en?: string } = {}
  /** The other numbers of the current series or column: their size decides an ambiguous one. */
  peers: number[] | undefined
  /** The pictures the conversation has, when the caller knows them: an id or «last» is checked against them. */
  images: ImageCheck | undefined
  error(path: string, message: string) {
    this.issues.push({ severity: 'error', path, message })
  }
  warn(path: string, message: string) {
    this.issues.push({ severity: 'warning', path, message })
  }
  fixed(path: string, message: string) {
    this.issues.push({ severity: 'fixed', path, message })
  }
  get failed() {
    return this.issues.some((i) => i.severity === 'error')
  }
  /** Reads `fn` with `raws` as the group whose sizes decide ambiguous numbers (a series, a column, the slices). */
  group<T>(raws: unknown[], fn: () => T): T {
    const before = this.peers
    this.peers = raws.flatMap((v) => {
      const t = readNumberToken(isObj(v) ? pick(v, 'value', 'valor', 'y', 'count', 'amount') : v)
      return t?.value !== undefined && t.value !== 0 ? [t.value] : []
    })
    try {
      return fn()
    } finally {
      this.peers = before
    }
  }
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const key = (path: string, k: string | number) => (typeof k === 'number' ? `${path}[${k}]` : path ? `${path}.${k}` : k)
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[\s_-]+/g, '')

/** The first of `names` present on `o`. */
function pick(o: Obj, ...names: string[]): unknown {
  for (const n of names) if (o[n] !== undefined && o[n] !== null) return o[n]
  return undefined
}

function text(v: unknown, max: number = LIMITS.text): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v !== 'string') return undefined
  const s = v.replace(/\s+/g, ' ').trim()
  if (!s) return undefined
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

/**
 * A short label read whole: when it is too long it is cut at a word, with no «…» and no punctuation left hanging at the
 * end (a chapter's «Parte II» or «Capítulo 3» is a label, not a sentence: an ellipsis in it reads as broken).
 */
function label(v: unknown, max: number): string | undefined {
  const s = text(v, 400)
  if (!s || s.length <= max) return s
  const cut = s.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return (space > 0 ? cut.slice(0, space) : cut).replace(/[\s:;,.\-–—]+$/, '')
}

/** Multi-line text (details): keeps line breaks. */
function longText(v: unknown, max = 2000): string | undefined {
  if (typeof v !== 'string') return text(v, max)
  const s = v.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  if (!s) return undefined
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

// ── Numbers as people and models write them (docs/profundidad/05 · V2) ──
//
// «1.234,5 €», «$1,200.75», «−950 €», «(1.084,20)», «84,35-», «8.432 pasos», «1.2k», «2,5 millones», «12 %». The
// hard part is a lone separator followed by three digits: «8.432» is eight thousand in Spain and eight point four
// in the US; «1,250» the other way round. It is never guessed from the string alone: the chart's own numbers prove
// how its writer separates («1.234,5» or «12,5» → Spanish; «1,234.5» or «0.25» → English), else the sizes of the
// other numbers of its series or column decide (8432 next to 5120 and 11050), else the locale's convention, but
// only in the direction that is near certain there (in Spanish a dot followed by three digits groups thousands;
// a comma with exactly three decimals is too rare to assume). What is still ambiguous is an error that tells the
// model to write the plain number, never a silent wrong figure.

/** How a writer separates: 'es' = 1.234,5 (Spain, most of Europe and South America); 'en' = 1,234.5. */
export type NumberStyle = 'es' | 'en'

/** Locales that write 1,234.5 (English, Mexico and the US, much of Asia). */
const DOT_DECIMAL = /^(en|zh|ja|ko|he|th|hi|ms|fil)(-|$)|^es-(MX|US|419|PR|DO|GT|HN|NI|PA|SV|CU)$/
export const styleOf = (locale = 'es'): NumberStyle => (DOT_DECIMAL.test(locale) ? 'en' : 'es')

/** A number as written, before its chart decides what an ambiguous separator means. */
export interface NumberToken {
  /** The value, when the writing leaves no doubt. */
  value?: number
  /** «8.432» or «1,250»: the value read the Spanish way and the English way. */
  es?: number
  en?: number
  /** Which separator is the ambiguous one. */
  sep?: '.' | ','
  /** The style its own writing proves. */
  proves?: NumberStyle
}

const MINUS_SIGNS = /[−‒–—﹣－]/g
const SCALES: [RegExp, number][] = [
  [/^mil\s+millones(?![\p{L}])/iu, 1e9],
  [/^(?:billones|billón|billon)(?![\p{L}])/iu, 1e12],
  [/^(?:millones|millón|millon|mill\.|mill|mln)(?![\p{L}])/iu, 1e6],
  // Uppercase only: a lowercase m is metres or minutes; M² and MB are not millions.
  [/^(?:MM|M|Mn)(?![\p{L}\d²³])/u, 1e6],
  [/^(?:bn|B)(?![\p{L}])/u, 1e9],
  [/^mil(?![\p{L}])/iu, 1e3],
  [/^[kK](?![\p{L}])/u, 1e3],
]
/** Before the digits only a sign, a currency or «≈»: «-$300», «US$ 1.200», «EUR 50», «~40». */
const PREFIX = /^[\s+\-~≈]*(?:[A-Za-z]{1,3}\s?)?[$€£¥₹₩₽¢]?[\s+\-~≈]*$/

/** Reads one written number. undefined: it is not a number (text, a date, a range, a fraction). */
export function readNumberToken(v: unknown): NumberToken | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? { value: v } : undefined
  if (typeof v !== 'string') return undefined
  let s = v.replace(MINUS_SIGNS, '-').replace(/[    ]/g, ' ').trim()
  if (!s) return undefined
  let negative = false
  // Accounting: (1.234,56) is negative.
  const paren = /^\((.+)\)$/.exec(s)
  if (paren) {
    negative = true
    s = paren[1]!.trim()
  }
  // Bank exports: «84,35-».
  if (/\d\s*-$/.test(s)) {
    negative = !negative
    s = s.replace(/\s*-$/, '')
  }
  const start = s.search(/\d|[.,]\d/)
  if (start < 0) return undefined
  const prefix = s.slice(0, start)
  if (!PREFIX.test(prefix)) return undefined
  if (prefix.includes('-')) negative = !negative
  // The digits and their separators; a space groups thousands only before exactly three digits («3 450»).
  let i = start
  let core = ''
  while (i < s.length) {
    const ch = s[i]!
    if (/[\d.,'’]/.test(ch)) core += ch
    else if (ch === ' ' && /\d$/.test(core) && /^ \d{3}(?!\d)/.test(s.slice(i))) core += ch
    else break
    i++
  }
  core = core.replace(/[.,'’ ]+$/, '')
  let rest = s.slice(i).trim()
  let factor = 1
  for (const [re, f] of SCALES) {
    const m = re.exec(rest)
    if (m) {
      factor = f
      rest = rest.slice(m[0].length).trim()
      break
    }
  }
  // After it, a unit, a currency or «%»; never another number («1.250 € / 3 meses», «2026-10-03», «3/4»).
  if (/\d/.test(rest.replace(/^\p{L}{1,3}[23](?!\d)/u, ''))) return undefined
  const euro = /€|\bEUR\b/i.test(v)
  const signed = (n: number) => (negative ? -n : n) * factor
  let t: NumberToken
  if (/[ '’]/.test(core)) {
    // «3 450», «1 234,5», «1'234.50»: spaces and apostrophes group thousands; after the last group, the decimals.
    const parts = core.split(/[ '’]/)
    const last = /^(\d{3})(?:[.,](\d+))?$/.exec(parts.at(-1)!)
    if (!/^\d{1,3}$/.test(parts[0]!) || parts.slice(1, -1).some((p) => !/^\d{3}$/.test(p)) || !last) return undefined
    t = { value: Number(`${parts.slice(0, -1).join('')}${last[1]}${last[2] ? `.${last[2]}` : ''}`) }
  } else {
    const dots = core.split('.').length - 1
    const commas = core.split(',').length - 1
    if (dots && commas) {
      const dec = core.lastIndexOf(',') > core.lastIndexOf('.') ? ',' : '.'
      const grp = dec === ',' ? '.' : ','
      const at = core.lastIndexOf(dec)
      const int = core.slice(0, at)
      const frac = core.slice(at + 1)
      if (!new RegExp(`^\\d{1,3}(\\${grp}\\d{3})*$`).test(int) || !/^\d+$/.test(frac)) return undefined
      t = { value: Number(`${int.split(grp).join('')}.${frac}`), proves: dec === ',' ? 'es' : 'en' }
    } else if (dots || commas) {
      const sep = dots ? '.' : ','
      const parts = core.split(sep)
      if (parts.length > 2) {
        // 1.234.567 / 1,234,567: only thousands.
        if (!/^\d{1,3}$/.test(parts[0]!) || parts.slice(1).some((p) => !/^\d{3}$/.test(p))) return undefined
        t = { value: Number(parts.join('')), proves: sep === '.' ? 'es' : 'en' }
      } else {
        const [a, b] = parts as [string, string]
        if (!/^\d*$/.test(a) || !/^\d+$/.test(b)) return undefined
        if (b.length !== 3 || a === '' || a === '0' || a.length > 3 || /^0\d/.test(a)) t = { value: Number(`${a || '0'}.${b}`), proves: sep === '.' ? 'en' : 'es' }
        // Euros are written the Spanish way: «1.234 €» is a thousand and more, never one and a bit.
        else if (sep === '.' && euro) t = { value: Number(a + b) }
        else {
          const thousands = Number(a + b)
          const decimal = Number(`${a}.${b}`)
          t = sep === '.' ? { es: thousands, en: decimal, sep } : { es: decimal, en: thousands, sep }
        }
      }
    } else {
      if (!/^\d+$/.test(core)) return undefined
      t = { value: Number(core) }
    }
  }
  if (t.value !== undefined) return Number.isFinite(t.value) ? { ...t, value: signed(t.value) } : undefined
  return { ...t, es: signed(t.es!), en: signed(t.en!) }
}

/** The style a chart's own numbers prove: the first written each way (both, when they disagree). */
function proofOf(raw: unknown): { es?: string; en?: string } {
  const proof: { es?: string; en?: string } = {}
  let seen = 0
  const walk = (v: unknown, depth: number) => {
    if (seen > 5000 || depth > 8) return
    seen++
    if (typeof v === 'string') {
      const t = readNumberToken(v)
      if (t?.proves) proof[t.proves] ??= v.trim().slice(0, 24)
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (isObj(v)) for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(raw, 0)
  return proof
}

/** What an ambiguous number is in this chart, or why it cannot be told. */
function resolveAmbiguous(c: Checker, t: NumberToken): { value: number } | { why: string } {
  const both = c.proof.es && c.proof.en
  if (!both && c.proof.es) return { value: t.es! }
  if (!both && c.proof.en) return { value: t.en! }
  // The other numbers of its series or column: the reading of their order of magnitude (8432 next to 5120).
  const peers = (c.peers ?? []).filter((n) => n !== 0)
  if (peers.length) {
    const logs = peers.map((n) => Math.log10(Math.abs(n))).sort((a, b) => a - b)
    const mid = logs[Math.floor(logs.length / 2)]!
    const d = (n: number) => (n === 0 ? Infinity : Math.abs(Math.log10(Math.abs(n)) - mid))
    if (d(t.es!) + 1.5 <= d(t.en!)) return { value: t.es! }
    if (d(t.en!) + 1.5 <= d(t.es!)) return { value: t.en! }
  }
  if (both) return { why: `mezclas «${c.proof.es}» (coma decimal) y «${c.proof.en}» (punto decimal)` }
  // The locale's convention, only where it is near certain: the separator that groups thousands there.
  const style = styleOf(c.locale)
  if ((style === 'es' && t.sep === '.') || (style === 'en' && t.sep === ',')) return { value: style === 'es' ? t.es! : t.en! }
  return { why: `puede ser ${plain(t.es!)} o ${plain(t.en!)}` }
}

const plain = (n: number) => String(Number(n.toPrecision(12)))

/** A number outside a chart's context (a setting, a test): the locale's convention for what is ambiguous. */
export function toNumber(v: unknown, locale = 'es'): number | undefined {
  const t = readNumberToken(v)
  if (!t) return undefined
  if (t.value !== undefined) return t.value
  return styleOf(locale) === 'es' ? t.es : t.en
}

/** The number a value means in its chart: written as a number, or a string read with the chart's context. */
function chartNumber(c: Checker, v: unknown): { value?: number; why?: string } {
  const t = readNumberToken(v)
  if (!t) return {}
  if (t.value !== undefined) return { value: t.value }
  const r = resolveAmbiguous(c, t)
  return 'value' in r ? { value: r.value } : { why: r.why }
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v
  if (v === 'true' || v === 'sí' || v === 'si' || v === 'yes') return true
  if (v === 'false' || v === 'no') return false
  return undefined
}

/** Some models send a nested list or object as a JSON string ("[{...}]"): read it as what it says. */
function unstring(v: unknown): unknown {
  if (typeof v !== 'string') return v
  const s = v.trim()
  if (!/^[[{]/.test(s)) return v
  try {
    return JSON.parse(s)
  } catch {
    return v
  }
}

function list(c: Checker, v: unknown, path: string, what: string): unknown[] {
  v = unstring(v)
  if (Array.isArray(v)) return v
  if (v === undefined) return []
  c.error(path, `${what} debe ser una lista ([...]).`)
  return []
}

function strings(c: Checker, v: unknown, path: string, what: string, max: number = LIMITS.text): string[] {
  return list(c, v, path, what).flatMap((x, i) => {
    const s = text(isObj(x) ? pick(x, 'text', 'label', 'title', 'name') : x, max)
    if (s === undefined) c.warn(key(path, i), `Elemento vacío o que no es texto: se omite.`)
    return s === undefined ? [] : [s]
  })
}

function number(c: Checker, v: unknown, path: string, what = 'El valor'): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const r = chartNumber(c, v)
  const shown = String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 40)
  if (r.why) c.error(path, `${what} «${shown}» es ambiguo: ${r.why}. Escribe los números como números JSON, sin separador de miles y con punto decimal (8432, 1250.4, -950).`)
  else if (r.value === undefined) c.error(path, `${what} «${shown}» no es un número. Escribe solo la cifra (1234.5), sin unidades; la unidad va en \`format\`/\`unit\`.`)
  return r.value
}

function oneOf<T extends string>(c: Checker, v: unknown, path: string, options: readonly T[], aliases: Record<string, T> = {}, fallback?: T): T | undefined {
  if (v === undefined || v === null || v === '') return fallback
  const k = typeof v === 'string' ? fold(v) : ''
  const hit = options.find((o) => fold(o) === k) ?? aliases[k]
  if (hit) return hit
  if (fallback !== undefined) c.warn(path, `«${String(v)}» no es válido (usa ${options.join(', ')}); uso «${fallback}».`)
  else c.error(path, `«${String(v)}» no es válido: usa ${options.join(', ')}.`)
  return fallback
}

const TONES = ['neutral', 'good', 'warning', 'bad', 'accent'] as const
const TONE_ALIASES: Record<string, Tone> = { ok: 'good', success: 'good', bien: 'good', positive: 'good', verde: 'good', warn: 'warning', aviso: 'warning', alerta: 'warning', error: 'bad', danger: 'bad', critical: 'bad', mal: 'bad', negative: 'bad', rojo: 'bad', info: 'accent', primary: 'accent', highlight: 'accent', destacado: 'accent' }
const tone = (c: Checker, v: unknown, path: string) => oneOf(c, v, `${path}`, TONES, TONE_ALIASES, 'neutral')

const FORMATS = ['number', 'integer', 'decimal', 'currency', 'percent', 'compact'] as const
const FORMAT_ALIASES: Record<string, NumberFormat> = {
  money: 'currency', moneda: 'currency', dinero: 'currency', eur: 'currency', usd: 'currency', euros: 'currency', dolares: 'currency', precio: 'currency',
  pct: 'percent', porcentaje: 'percent', '%': 'percent', percentage: 'percent', numero: 'number', entero: 'integer', int: 'integer', float: 'decimal', compacto: 'compact', short: 'compact',
}
const CURRENCY_SYMBOLS: Record<string, string> = { '€': 'EUR', $: 'USD', '£': 'GBP', '¥': 'JPY', euro: 'EUR', euros: 'EUR', dolar: 'USD', dolares: 'USD', pesos: 'MXN', peso: 'MXN' }

function readFormat(c: Checker, o: Obj, path: string, into: ValueFormat) {
  const rawFormat = pick(o, 'format', 'numberFormat', 'valueFormat')
  let format = oneOf(c, rawFormat, key(path, 'format'), FORMATS, FORMAT_ALIASES, rawFormat === undefined ? undefined : 'number')
  let currency = text(pick(o, 'currency', 'moneda'), 8)
  if (currency) {
    const code = CURRENCY_SYMBOLS[fold(currency)] ?? CURRENCY_SYMBOLS[currency] ?? currency.toUpperCase()
    if (/^[A-Z]{3}$/.test(code)) currency = code
    else {
      c.warn(key(path, 'currency'), `«${currency}» no es un código de moneda ISO (EUR, USD, MXN…); se ignora.`)
      currency = undefined
    }
  }
  if (typeof rawFormat === 'string' && /^(eur|usd|euros?|dolares)$/.test(fold(rawFormat)) && !currency) currency = fold(rawFormat).startsWith('usd') || fold(rawFormat).startsWith('dol') ? 'USD' : 'EUR'
  if (currency && !format) format = 'currency'
  if (format === 'currency' && !currency) {
    c.warn(key(path, 'currency'), 'Con format "currency" indica `currency` (EUR, USD, MXN…). Uso EUR.')
    currency = 'EUR'
  }
  if (format) into.format = format
  if (currency) into.currency = currency
  const unit = text(pick(o, 'unit', 'unidad', 'suffix'), 12)
  if (unit) into.unit = unit
  const decimals = toNumber(pick(o, 'decimals', 'decimales'))
  if (decimals !== undefined) into.decimals = Math.max(0, Math.min(4, Math.round(decimals)))
}

function readBase(c: Checker, o: Obj, path: string, into: Base) {
  const title = text(pick(o, 'title', 'titulo', 'título', 'name'), 140)
  if (title) into.title = title
  const subtitle = text(pick(o, 'subtitle', 'subtitulo', 'description'), 240)
  if (subtitle) into.subtitle = subtitle
  const caption = text(pick(o, 'caption', 'source', 'fuente', 'note', 'nota', 'footnote'), 300)
  if (caption) into.caption = caption
  const span = pick(o, 'span', 'width', 'size')
  if (span !== undefined) {
    const s = oneOf(c, span, key(path, 'span'), ['full', 'half'] as const, { wide: 'full', completo: 'full', ancho: 'full', '2': 'full', small: 'half', medio: 'half', mitad: 'half', '1': 'half' }, 'full')
    if (s) into.span = s
  }
  readFormat(c, o, path, into)
}

// ── Category data: labels + series, from whichever shape the model used ──

/** How models write "no data" in a list of numbers. */
const MISSING = /^(n\/?a|n\/?d|s\/?d|null|none|nan|sin datos|-|—|–|\?)$/i

function readSeriesValues(c: Checker, v: unknown, path: string): (number | null)[] {
  let gaps = 0
  const raws = list(c, v, path, 'Los valores')
  const out = c.group(raws, () => raws.map((x, i) => {
    if (x === null || x === undefined || x === '') return null
    if (typeof x === 'string' && MISSING.test(x.trim())) {
      gaps++
      return null
    }
    const n = number(c, isObj(x) ? pick(x, 'value', 'y', 'valor') : x, key(path, i))
    return n === undefined ? null : n
  }))
  if (gaps) c.warn(path, `${gaps === 1 ? 'Un valor sin dato' : `${gaps} valores sin dato`} («n/a», «-»…) se dibuja${gaps === 1 ? '' : 'n'} como hueco; la próxima vez usa null.`)
  return out
}

/** Shares of a whole written as fractions: two or more values in 0–1 that add up to 1 (0.62 + 0.38). */
function sharesAsFractions(values: number[]): boolean {
  if (values.length < 2 || values.some((v) => v < 0 || v > 1)) return false
  return Math.abs(values.reduce((a, b) => a + b, 0) - 1) < 0.02
}

/**
 * Percent takes values already in percent: shares written as fractions (0.62 + 0.38 = 1) would draw as «0,62 %».
 * When they add up to 1 there is no doubt what was meant: they are multiplied by 100 and the model is told
 * (docs/profundidad/05 · V4). Returns the factor applied (1 or 100).
 */
function percentAsFraction(c: Checker, values: number[], f: ValueFormat, path: string): number {
  if (f.format !== 'percent' || !sharesAsFractions(values)) return 1
  c.fixed(path, `Con "format": "percent" los valores van ya en %: estos sumaban 1 (${values.slice(0, 2).join(', ')}…), así que los mostré ×100 (${values.slice(0, 2).map((v) => round(v * 100)).join(' %, ')} %…). La próxima vez escribe 62, no 0.62.`)
  return 100
}

interface CategoryData {
  labels: string[]
  series: Series[]
}

function readCategoryData(c: Checker, o: Obj, path: string, opts: { allowKind?: boolean; maxLabels?: number; what?: string } = {}): CategoryData {
  const allowKind = opts.allowKind ?? false
  const maxLabels = opts.maxLabels ?? LIMITS.categories
  // Labels keep their positions: an empty one stays (as "") so values never shift.
  let labels = list(c, pick(o, 'labels', 'categories', 'categorias', 'x', 'xLabels', 'etiquetas'), key(path, 'labels'), 'labels').map((x) => text(isObj(x) ? pick(x, 'label', 'name', 'text') : x, 80) ?? '')
  let series: Series[] = []
  const rawSeries = pick(o, 'series', 'datasets')
  const data = pick(o, 'data', 'datos', 'rows', 'points')
  if (rawSeries !== undefined) {
    series = list(c, rawSeries, key(path, 'series'), 'series').map((s, i) => {
      const p = key(key(path, 'series'), i)
      if (!isObj(s)) {
        // A bare list of numbers as the only series.
        if (Array.isArray(s)) return { name: `Serie ${i + 1}`, values: readSeriesValues(c, s, p) }
        c.error(p, 'Cada serie es un objeto { "name": "...", "values": [números] }.')
        return { name: '', values: [] }
      }
      const name = text(pick(s, 'name', 'label', 'title', 'nombre'), 60) ?? `Serie ${i + 1}`
      const rawValues = pick(s, 'values', 'data', 'valores', 'y')
      if (rawValues === undefined) c.error(key(p, 'values'), `La serie «${name}» no tiene \`values\`.`)
      const out: Series = { name, values: readSeriesValues(c, rawValues, key(p, 'values')) }
      if (allowKind) {
        const kind = oneOf(c, pick(s, 'kind', 'type', 'as'), key(p, 'kind'), ['bar', 'line'] as const, { column: 'bar', columns: 'bar', bars: 'bar', barras: 'bar', lines: 'line', linea: 'line', area: 'line' }, i === 0 ? 'bar' : 'line')
        if (kind) out.kind = kind
      }
      return out
    })
  } else if (Array.isArray(data) && data.length && isObj(data[0])) {
    // [{ label: "Ene", value: 3 }] or [{ label: "Ene", Ventas: 3, Gastos: 2 }]
    const rows = data as Obj[]
    const labelKey = ['label', 'name', 'category', 'x', 'mes', 'month', 'date', 'fecha', 'etiqueta'].find((k) => rows[0]![k] !== undefined) ?? Object.keys(rows[0]!).find((k) => typeof rows[0]![k] === 'string')
    const valueKeys = Object.keys(rows[0]!).filter((k) => k !== labelKey && readNumberToken(rows[0]![k]) !== undefined)
    if (!labelKey || !valueKeys.length) c.error(key(path, 'data'), 'No encuentro etiquetas y números en `data`. Usa { "labels": [...], "series": [{ "name": "...", "values": [...] }] }.')
    else {
      labels = rows.map((r, i) => text(r[labelKey], 80) ?? `#${i + 1}`)
      series = valueKeys.map((k) => ({ name: k === 'value' || k === 'valor' || k === 'y' ? (text(o.title, 60) ?? 'Valor') : k, values: c.group(rows.map((r) => r[k]), () => rows.map((r, i) => (r[k] === null || r[k] === undefined ? null : (number(c, r[k], key(key(key(path, 'data'), i), k)) ?? null)))) }))
    }
  } else {
    const values = pick(o, 'values', 'valores', 'data', 'y')
    if (values !== undefined) series = [{ name: text(pick(o, 'seriesName', 'name'), 60) ?? text(o.title, 60) ?? 'Valor', values: readSeriesValues(c, values, key(path, 'values')) }]
  }
  if (!series.length) c.error(path, 'Faltan los datos: usa "labels": ["Ene", "Feb"] y "series": [{ "name": "Ventas", "values": [10, 12] }].')
  if (!labels.length && series.length) {
    const n = Math.max(...series.map((s) => s.values.length))
    if (n) {
      c.error(key(path, 'labels'), `Faltan las etiquetas (\`labels\`): una por valor (${n}).`)
    }
  }
  if (labels.length > maxLabels) c.error(key(path, 'labels'), `Hay ${labels.length} ${opts.what ?? 'categorías'}; el máximo es ${maxLabels}. Agrupa (por semana o mes) o muestra las principales y «Otros».`)
  if (series.length > LIMITS.series) c.error(key(path, 'series'), `Hay ${series.length} series; el máximo es ${LIMITS.series} (una por color). Junta las menores en «Otros» o divide en varias gráficas.`)
  series.forEach((s, i) => {
    if (labels.length && s.values.length !== labels.length) c.error(key(key(key(path, 'series'), i), 'values'), `La serie «${s.name}» tiene ${s.values.length} valores pero hay ${labels.length} etiquetas: tiene que haber uno por etiqueta (usa null para un hueco).`)
  })
  const names = new Set<string>()
  series.forEach((s, i) => {
    if (names.has(s.name)) c.warn(key(key(key(path, 'series'), i), 'name'), `Dos series se llaman «${s.name}»: la leyenda no las distinguirá.`)
    names.add(s.name)
  })
  if (labels.some((l) => l.length > 32)) c.warn(key(path, 'labels'), 'Hay etiquetas de más de 32 caracteres: se recortan en el eje. Abrévialas.')
  return { labels, series }
}

function readTarget(c: Checker, v: unknown, path: string): Target | undefined {
  if (v === undefined || v === null) return undefined
  if (!isObj(v)) {
    const n = number(c, v, path, 'La meta')
    return n === undefined ? undefined : { value: n }
  }
  const value = number(c, pick(v, 'value', 'valor', 'y'), key(path, 'value'), 'La meta')
  if (value === undefined) return undefined
  const label = text(pick(v, 'label', 'name', 'title'), 40)
  return label ? { value, label } : { value }
}

function allValues(series: Series[]): number[] {
  return series.flatMap((s) => s.values.filter((v): v is number => v !== null))
}

// ── Chart readers ──

/**
 * The piece a name stands for (shared/visual-types.ts: the chat's line of work reads the same list). Its type says
 * that every name in that list stands for a piece this file can read.
 */
const typeAlias = (name: unknown): { type: ChartType; patch?: Obj } | undefined => chartTypeAlias(name)

const TYPE_LIST = 'bar, line, area, combo, pie, donut, scatter, bubble, scatter3d, bar3d, line3d, histogram, heatmap, funnel, waterfall, radar, flow, gauge, progress, kpi, table, timeline, comparison, steps, calendar, tree, quadrant, diagram, facts, weather, route, links, gallery, files'

function readChart(c: Checker, raw: unknown, path: string): Chart | undefined {
  raw = unstring(raw)
  // Chart.js habits: { "type": "bar", "data": { "labels": [...], "datasets": [{ "label", "data" }] }, "options": {...} }.
  if (isObj(raw) && isObj(raw.data) && (raw.data.labels !== undefined || raw.data.datasets !== undefined)) {
    const { data, options: _o, ...rest } = raw
    raw = { ...rest, ...(data as Obj) }
  }
  if (!isObj(raw)) {
    c.error(path, 'Cada gráfica es un objeto con `type` ({ "type": "bar", ... }).')
    return undefined
  }
  const t = pick(raw, 'type', 'kind', 'chart', 'tipo')
  if (typeof t === 'string' && /^(map|mapa|geo|choropleth)$/.test(fold(t))) {
    c.error(key(path, 'type'), 'Los mapas no están disponibles (todo se dibuja sin conexión). Usa una tabla o barras por región.')
    return undefined
  }
  const alias = typeAlias(t)
  if (!alias) {
    c.error(key(path, 'type'), t === undefined ? `Falta \`type\`: ${TYPE_LIST}.` : `Tipo «${String(t)}» desconocido: usa ${TYPE_LIST}.`)
    return undefined
  }
  // The alias's implied options (e.g. "hbar" → horizontal) unless the chart says otherwise.
  const o: Obj = { ...alias.patch, ...raw }
  const before = c.issues.length
  const outer = c.proof
  c.proof = proofOf(o)
  let chart: Chart | undefined
  try {
    chart = READERS[alias.type](c, o, path, alias.type)
  } finally {
    c.proof = outer
  }
  if (!chart) return undefined
  // Anything after the type-specific reading that every chart shares.
  if (c.issues.length - before > 40) c.issues.splice(before + 40, Infinity, { severity: 'error', path, message: 'Demasiados problemas en esta gráfica; revisa su forma con el ejemplo de la descripción.' })
  return chart
}

type Reader = (c: Checker, o: Obj, path: string, type: ChartType) => Chart | undefined

function readBar(c: Checker, o: Obj, path: string): BarChart {
  const out: BarChart = { type: 'bar', labels: [], series: [] }
  readBase(c, o, path, out)
  Object.assign(out, readCategoryData(c, o, path))
  const horizontal = bool(pick(o, 'horizontal')) ?? (typeof o.orientation === 'string' && /^h/i.test(o.orientation) ? true : undefined)
  if (horizontal) out.horizontal = true
  const stacked = bool(pick(o, 'stacked', 'apilado', 'apiladas'))
  if (stacked) out.stacked = true
  const highlight = text(pick(o, 'highlight', 'destacar', 'emphasis'), 80)
  if (highlight) {
    if (out.labels.includes(highlight)) out.highlight = highlight
    else c.warn(key(path, 'highlight'), `«${highlight}» no es ninguna etiqueta; no se destaca nada.`)
  }
  const target = c.group(allValues(out.series), () => readTarget(c, pick(o, 'target', 'goal', 'meta', 'reference'), key(path, 'target')))
  if (target) out.target = target
  readAxes(o, out)
  if (out.stacked && out.series.length < 2) {
    delete out.stacked
  }
  if (out.stacked && allValues(out.series).some((v) => v < 0)) c.warn(key(path, 'stacked'), 'Apilar valores negativos confunde; usa barras agrupadas.')
  if (!out.horizontal && out.labels.length > 12 && out.labels.some((l) => l.length > 10)) c.warn(path, 'Muchas etiquetas largas: usa "horizontal": true para que se lean.')
  if (out.series.length === 1 && percentAsFraction(c, allValues(out.series), out, key(path, 'series')) === 100) out.series[0]!.values = out.series[0]!.values.map((v) => (v === null ? null : round(v * 100)))
  readMarks(c, o, path, out)
  return out
}

function readAxes(o: Obj, out: { xLabel?: string; yLabel?: string }) {
  const x = text(pick(o, 'xLabel', 'xAxis', 'xTitle', 'ejeX'), 60)
  if (x) out.xLabel = x
  const y = text(pick(o, 'yLabel', 'yAxis', 'yTitle', 'ejeY'), 60)
  if (y) out.yLabel = y
}

const CURVES = ['smooth', 'straight', 'step'] as const
const CURVE_ALIASES: Record<string, 'smooth' | 'straight' | 'step'> = { linear: 'straight', recta: 'straight', suave: 'smooth', monotone: 'smooth', curved: 'smooth', steps: 'step', escalon: 'step', stepped: 'step' }

function readLine(c: Checker, o: Obj, path: string, type: ChartType): LineChart {
  const out: LineChart = { type: type === 'area' ? 'area' : 'line', labels: [], series: [] }
  readBase(c, o, path, out)
  Object.assign(out, readCategoryData(c, o, path, { maxLabels: LIMITS.points, what: 'puntos' }))
  const curve = oneOf(c, o.smooth === false ? 'straight' : (pick(o, 'curve', 'interpolation') ?? (o.smooth === true ? 'smooth' : undefined)), key(path, 'curve'), CURVES, CURVE_ALIASES, 'smooth')
  if (curve && curve !== 'smooth') out.curve = curve
  if (out.type === 'area' && bool(pick(o, 'stacked', 'apilado'))) out.stacked = true
  const highlight = text(pick(o, 'highlight', 'destacar'), 80)
  if (highlight) {
    if (out.series.some((s) => s.name === highlight)) out.highlight = highlight
    else c.warn(key(path, 'highlight'), `«${highlight}» no es el nombre de ninguna serie; no se destaca nada.`)
  }
  const target = c.group(allValues(out.series), () => readTarget(c, pick(o, 'target', 'goal', 'meta', 'reference'), key(path, 'target')))
  if (target) out.target = target
  readAxes(o, out)
  if (out.labels.length === 1) c.warn(key(path, 'labels'), 'Una línea con un solo punto no muestra tendencia: usa una tarjeta (`kpi`) o barras.')
  if (out.stacked && allValues(out.series).some((v) => v < 0)) c.warn(key(path, 'stacked'), 'Apilar áreas con valores negativos confunde; quita `stacked`.')
  readMarks(c, o, path, out)
  return out
}

function readCombo(c: Checker, o: Obj, path: string): ComboChart {
  const out: ComboChart = { type: 'combo', labels: [], series: [] }
  readBase(c, o, path, out)
  Object.assign(out, readCategoryData(c, o, path, { allowKind: true }))
  const target = c.group(allValues(out.series), () => readTarget(c, pick(o, 'target', 'goal', 'meta'), key(path, 'target')))
  if (target) out.target = target
  readAxes(o, out)
  const bars = out.series.filter((s) => s.kind === 'bar'), lines = out.series.filter((s) => s.kind === 'line')
  if (out.series.length && (!bars.length || !lines.length)) c.warn(key(path, 'series'), 'Un combo mezcla barras y líneas: marca cada serie con "kind": "bar" o "line".')
  const peak = (ss: Series[]) => Math.max(0, ...allValues(ss).map(Math.abs))
  const pb = peak(bars), pl = peak(lines)
  if (pb && pl && (pb / pl > 25 || pl / pb > 25)) {
    c.warn(key(path, 'series'), 'Barras y línea tienen escalas muy distintas y comparten un solo eje (nunca hay dos ejes): una de ellas se verá plana. Muéstralas en dos gráficas o como índice (base 100).')
  }
  readMarks(c, o, path, out)
  return out
}

/**
 * Milestones on a category axis (`marks`: «rebajas» at «Ago»), read at the end of bars, lines and combos. A milestone
 * written wrong never stops the chart: it is left out with a warning, and the chart is shown.
 */
function readMarks(c: Checker, o: Obj, path: string, out: BarChart | LineChart | ComboChart) {
  let raw = unstring(pick(o, 'marks', 'annotations', 'anotaciones', 'hitos', 'events', 'eventos'))
  if (raw === undefined) return
  const at = key(path, 'marks')
  if (isObj(raw)) raw = [raw]
  if (!Array.isArray(raw)) {
    c.warn(at, 'Los hitos van en una lista: "marks": [{ "at": una de las etiquetas, "label": "qué pasó" }]; los dejo fuera.')
    return
  }
  const marks: ChartMark[] = []
  const seen = new Set<string>()
  raw.forEach((m, i) => {
    const p = key(at, i)
    if (!isObj(m)) {
      c.warn(p, 'Cada hito es { "at": una de las etiquetas, "label": "qué pasó" }; lo dejo fuera.')
      return
    }
    const where = text(pick(m, 'at', 'x', 'category', 'categoria', 'date', 'fecha', 'en'), 80)
    const label = text(pick(m, 'label', 'text', 'title', 'texto', 'nota'), 60)
    if (!where || !label) {
      c.warn(p, 'Un hito necesita "at" (una de las etiquetas) y "label"; lo dejo fuera.')
      return
    }
    // The label as the axis writes it; the same words with other capitals or accents are the same label.
    const label0 = out.labels.includes(where) ? where : out.labels.find((l) => fold(l) === fold(where))
    if (label0 === undefined) {
      c.warn(key(p, 'at'), `«${where}» no es ninguna etiqueta del eje; ese hito no se dibuja.`)
      return
    }
    if (seen.has(label0)) {
      c.warn(p, `Ya hay un hito en «${label0}»; dejo el primero.`)
      return
    }
    seen.add(label0)
    marks.push({ at: label0, label })
  })
  if (marks.length > LIMITS.marks) c.warn(at, `${marks.length} hitos son muchos; dibujo los ${LIMITS.marks} primeros.`)
  if (marks.length) out.marks = marks.slice(0, LIMITS.marks)
}

function readSlices(c: Checker, o: Obj, path: string, names: string[], what: string): Slice[] {
  const raw = pick(o, ...names)
  let slices: Slice[] = []
  if (Array.isArray(raw) && raw.length && isObj(raw[0])) {
    slices = c.group(raw as unknown[], () => (raw as unknown[]).flatMap((s, i) => {
      const p = key(key(path, names[0]!), i)
      if (!isObj(s)) {
        c.error(p, `Cada elemento es { "label": "...", "value": número }.`)
        return []
      }
      const label = text(pick(s, 'label', 'name', 'title', 'stage', 'etapa', 'category'), 60)
      const value = number(c, pick(s, 'value', 'valor', 'count', 'y', 'amount'), key(p, 'value'))
      if (!label) c.error(key(p, 'label'), 'Falta `label`.')
      return label && value !== undefined ? [{ label, value }] : []
    }))
  } else {
    const data = readCategoryData(new Checker(), o, path)
    if (data.series[0] && data.labels.length) {
      if (data.series.length > 1) c.warn(path, `${what} muestra una sola serie: uso «${data.series[0].name}».`)
      slices = data.labels.map((label, i) => ({ label, value: data.series[0]!.values[i] ?? 0 }))
    } else c.error(path, `Faltan los datos: "${names[0]}": [{ "label": "Vivienda", "value": 900 }, ...].`)
  }
  return slices
}

function readPie(c: Checker, o: Obj, path: string, type: ChartType): PieChart {
  const out: PieChart = { type: type === 'donut' ? 'donut' : 'pie', slices: [] }
  readBase(c, o, path, out)
  out.slices = readSlices(c, o, path, ['slices', 'data', 'segments', 'items', 'datos'], 'Un gráfico circular')
  const center = text(pick(o, 'centerLabel', 'center', 'centro'), 30)
  if (center && out.type === 'donut') out.centerLabel = center
  out.slices.forEach((s, i) => {
    if (s.value < 0) c.error(key(key(path, 'slices'), i), `«${s.label}» es negativo: un gráfico circular solo muestra partes de un todo. Usa barras.`)
  })
  if (out.slices.length > LIMITS.slices) c.error(key(path, 'slices'), `Hay ${out.slices.length} porciones; el máximo es ${LIMITS.slices}. Junta las pequeñas en «Otros» o usa barras horizontales.`)
  else if (out.slices.length > 6) c.warn(key(path, 'slices'), `${out.slices.length} porciones se leen mal: considera barras horizontales o agrupar en «Otros».`)
  if (out.slices.length === 1) c.warn(key(path, 'slices'), 'Una sola porción no compara nada: usa un indicador (`gauge`) o una tarjeta.')
  if (out.slices.length && out.slices.every((s) => s.value === 0)) c.error(key(path, 'slices'), 'Todas las porciones valen 0.')
  if (percentAsFraction(c, out.slices.map((s) => s.value), out, key(path, 'slices')) === 100) out.slices = out.slices.map((s) => ({ ...s, value: round(s.value * 100) }))
  return out
}

function readScatter(c: Checker, o: Obj, path: string, type: ChartType): ScatterChart {
  const out: ScatterChart = { type: type === 'bubble' ? 'bubble' : 'scatter', series: [] }
  readBase(c, o, path, out)
  readAxes(o, out)
  const xf: ValueFormat = {}
  const rawXf = pick(o, 'xFormat')
  if (isObj(rawXf)) readFormat(c, rawXf, key(path, 'xFormat'), xf)
  else if (typeof rawXf === 'string') readFormat(c, { format: rawXf }, key(path, 'xFormat'), xf)
  if (Object.keys(xf).length) out.xFormat = xf
  const readPoints = (v: unknown, p: string): Point[] =>
    list(c, v, p, 'points').flatMap((pt, i) => {
      const pp = key(p, i)
      let x: number | undefined, y: number | undefined, size: number | undefined, label: string | undefined
      if (Array.isArray(pt)) [x, y, size] = [number(c, pt[0], key(pp, 0)), number(c, pt[1], key(pp, 1)), pt[2] === undefined ? undefined : number(c, pt[2], key(pp, 2))]
      else if (isObj(pt)) {
        x = number(c, pick(pt, 'x'), key(pp, 'x'))
        y = number(c, pick(pt, 'y'), key(pp, 'y'))
        size = pick(pt, 'size', 'r', 'z', 'tamaño') === undefined ? undefined : number(c, pick(pt, 'size', 'r', 'z', 'tamaño'), key(pp, 'size'))
        label = text(pick(pt, 'label', 'name', 'title'), 60)
      } else c.error(pp, 'Cada punto es { "x": n, "y": n } (y "size" en burbujas).')
      if (x === undefined || y === undefined) {
        if (isObj(pt) || Array.isArray(pt)) c.error(pp, 'Cada punto necesita `x` e `y` numéricos.')
        return []
      }
      const point: Point = { x, y }
      if (size !== undefined) point.size = size
      if (label) point.label = label
      return [point]
    })
  const rawSeries = pick(o, 'series', 'datasets')
  if (rawSeries !== undefined) {
    out.series = list(c, rawSeries, key(path, 'series'), 'series').map((s, i) => {
      const p = key(key(path, 'series'), i)
      if (!isObj(s)) {
        c.error(p, 'Cada serie es { "name": "...", "points": [{ "x": n, "y": n }] }.')
        return { name: '', points: [] }
      }
      return { name: text(pick(s, 'name', 'label'), 60) ?? `Serie ${i + 1}`, points: readPoints(pick(s, 'points', 'data', 'values'), key(p, 'points')) }
    })
  } else {
    const pts = pick(o, 'points', 'data')
    if (pts !== undefined) out.series = [{ name: text(o.title, 60) ?? 'Puntos', points: readPoints(pts, key(path, 'points')) }]
  }
  if (!out.series.length) c.error(path, 'Faltan los puntos: "series": [{ "name": "...", "points": [{ "x": 1, "y": 2 }] }].')
  if (out.series.length > LIMITS.series) c.error(key(path, 'series'), `Hay ${out.series.length} series; el máximo es ${LIMITS.series}.`)
  else if (out.series.length > 4) c.warn(key(path, 'series'), 'Más de 4 grupos de puntos se confunden: usa varias gráficas.')
  const total = out.series.reduce((n, s) => n + s.points.length, 0)
  if (total > LIMITS.scatterPoints) c.error(key(path, 'series'), `Hay ${total} puntos; el máximo es ${LIMITS.scatterPoints}. Muestra una muestra o agrega los datos.`)
  if (out.type === 'bubble') {
    out.series.forEach((s, i) => s.points.forEach((p, j) => {
      if (p.size === undefined) c.warn(key(key(key(key(path, 'series'), i), 'points'), j), 'En burbujas cada punto lleva `size`; sin él se dibuja pequeño.')
      else if (p.size < 0) c.error(key(key(key(key(key(path, 'series'), i), 'points'), j), 'size'), 'El tamaño no puede ser negativo.')
    }))
  }
  return out
}

function readHistogram(c: Checker, o: Obj, path: string): HistogramChart {
  const out: HistogramChart = { type: 'histogram', bins: [] }
  readBase(c, o, path, out)
  readAxes(o, out)
  const bins = pick(o, 'bins', 'buckets')
  if (Array.isArray(bins) && bins.length && isObj(bins[0])) {
    out.bins = bins.flatMap((b, i) => {
      const p = key(key(path, 'bins'), i)
      if (!isObj(b)) return []
      const from = number(c, pick(b, 'from', 'min', 'start', 'desde'), key(p, 'from'))
      const to = number(c, pick(b, 'to', 'max', 'end', 'hasta'), key(p, 'to'))
      const count = number(c, pick(b, 'count', 'value', 'n', 'frequency'), key(p, 'count'))
      if (from === undefined || to === undefined || count === undefined) {
        c.error(p, 'Cada intervalo es { "from": n, "to": n, "count": n }.')
        return []
      }
      if (to <= from) c.error(p, `El intervalo ${from}–${to} termina antes de empezar.`)
      if (count < 0) c.error(key(p, 'count'), 'Una frecuencia no puede ser negativa.')
      return [{ from, to, count }]
    })
    for (let i = 1; i < out.bins.length; i++) if (out.bins[i]!.from < out.bins[i - 1]!.to - 1e-9) c.error(key(key(path, 'bins'), i), 'Los intervalos se solapan o no están en orden.')
  } else {
    const raw = list(c, pick(o, 'values', 'data', 'valores'), key(path, 'values'), 'values')
    const values = raw.flatMap((v, i) => {
      const n = number(c, v, key(key(path, 'values'), i))
      return n === undefined ? [] : [n]
    })
    if (!values.length) c.error(path, 'Faltan los datos: "values": [números sueltos] (se agrupan solos) o "bins": [{ "from", "to", "count" }].')
    else if (values.length > LIMITS.rawValues) c.error(key(path, 'values'), `Hay ${values.length} valores; el máximo es ${LIMITS.rawValues}. Agrúpalos tú en "bins".`)
    else {
      const wanted = toNumber(pick(o, 'binCount', 'bucketCount', 'intervals'))
      out.bins = binValues(values, wanted)
    }
  }
  if (out.bins.length > LIMITS.bins) c.error(key(path, 'bins'), `Hay ${out.bins.length} intervalos; el máximo es ${LIMITS.bins}.`)
  return out
}

/** Equal-width bins with round edges (Sturges by default). */
export function binValues(values: number[], wanted?: number): Bin[] {
  const min = Math.min(...values), max = Math.max(...values)
  if (min === max) return [{ from: min - 0.5, to: max + 0.5, count: values.length }]
  const k = Math.max(3, Math.min(LIMITS.bins, Math.round(wanted ?? Math.ceil(Math.log2(values.length) + 1))))
  const raw = (max - min) / k
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const start = Math.floor(min / step) * step
  const n = Math.max(1, Math.ceil((max - start) / step + 1e-9))
  const bins: Bin[] = Array.from({ length: n }, (_, i) => ({ from: round(start + i * step), to: round(start + (i + 1) * step), count: 0 }))
  for (const v of values) bins[Math.min(n - 1, Math.floor((v - start) / step + 1e-9))]!.count++
  return bins
}

const round = (n: number) => Number(n.toPrecision(12))

function readHeatmap(c: Checker, o: Obj, path: string): HeatmapChart {
  const out: HeatmapChart = { type: 'heatmap', x: [], y: [], values: [] }
  readBase(c, o, path, out)
  out.x = strings(c, pick(o, 'x', 'columns', 'xLabels', 'cols'), key(path, 'x'), 'x', 40)
  out.y = strings(c, pick(o, 'y', 'rows', 'yLabels'), key(path, 'y'), 'y', 40)
  const raw = pick(o, 'values', 'data', 'matrix', 'z')
  out.values = list(c, raw, key(path, 'values'), 'values').map((row, i) => readSeriesValues(c, row, key(key(path, 'values'), i)))
  if (!out.x.length || !out.y.length || !out.values.length) c.error(path, 'Un mapa de calor necesita "x": [columnas], "y": [filas] y "values": [[una fila de números por cada y]].')
  if (out.x.length > LIMITS.heatmapSide || out.y.length > LIMITS.heatmapSide) c.error(path, `Máximo ${LIMITS.heatmapSide}×${LIMITS.heatmapSide} celdas por lado; agrupa.`)
  if (out.values.length !== out.y.length && out.y.length) c.error(key(path, 'values'), `Hay ${out.values.length} filas de valores pero ${out.y.length} etiquetas en \`y\`.`)
  out.values.forEach((row, i) => {
    if (out.x.length && row.length !== out.x.length) c.error(key(key(path, 'values'), i), `La fila ${i + 1} tiene ${row.length} valores pero hay ${out.x.length} columnas en \`x\`.`)
  })
  return out
}

function readFunnel(c: Checker, o: Obj, path: string): FunnelChart {
  const out: FunnelChart = { type: 'funnel', stages: [] }
  readBase(c, o, path, out)
  out.stages = readSlices(c, o, path, ['stages', 'steps', 'data', 'etapas', 'items'], 'Un embudo')
  if (out.stages.length < 2) c.error(key(path, 'stages'), 'Un embudo necesita al menos 2 etapas.')
  if (out.stages.length > LIMITS.funnel) c.error(key(path, 'stages'), `Máximo ${LIMITS.funnel} etapas.`)
  out.stages.forEach((s, i) => {
    if (s.value < 0) c.error(key(key(path, 'stages'), i), 'Una etapa no puede ser negativa.')
    if (i && s.value > out.stages[i - 1]!.value) c.warn(key(key(path, 'stages'), i), `«${s.label}» es mayor que la etapa anterior: en un embudo cada etapa suele ser menor.`)
  })
  return out
}

function readWaterfall(c: Checker, o: Obj, path: string): WaterfallChart {
  const out: WaterfallChart = { type: 'waterfall', steps: [] }
  readBase(c, o, path, out)
  const raw = list(c, pick(o, 'steps', 'items', 'data', 'pasos'), key(path, 'steps'), 'steps')
  out.steps = c.group(raw, () => raw.flatMap((s, i) => {
    const p = key(key(path, 'steps'), i)
    if (!isObj(s)) {
      c.error(p, 'Cada paso es { "label": "...", "value": cambio } o { "label": "Total", "total": true }.')
      return []
    }
    const label = text(pick(s, 'label', 'name', 'title'), 60)
    const total = bool(pick(s, 'total', 'subtotal', 'isTotal')) ?? false
    const value = number(c, pick(s, 'value', 'valor', 'amount', 'delta'), key(p, 'value'))
    if (!label) c.error(key(p, 'label'), 'Falta `label`.')
    if (value === undefined && !total) c.error(key(p, 'value'), 'Falta `value` (el cambio, positivo o negativo).')
    const step: WaterfallStep = { label: label ?? '', value: value ?? 0 }
    if (total) step.total = true
    return label ? [step] : []
  }))
  if (out.steps.length < 2) c.error(key(path, 'steps'), 'Una cascada necesita al menos 2 pasos (un inicio y sus cambios).')
  if (out.steps.length > LIMITS.waterfall) c.error(key(path, 'steps'), `Máximo ${LIMITS.waterfall} pasos.`)
  return out
}

/**
 * A flow (sankey): `links` from where to where, how much. Pairs written twice are summed; a flow of nothing is left
 * out; a flow to itself, a circle or more than `LIMITS.flowColumns` columns cannot be drawn. The names may also come
 * as d3 writes them: `nodes` and links whose ends are their positions.
 */
function readFlow(c: Checker, o: Obj, path: string): FlowChart {
  const out: FlowChart = { type: 'flow', links: [] }
  readBase(c, o, path, out)
  const at = key(path, 'links')
  const raw = list(c, pick(o, 'links', 'flows', 'flujos', 'enlaces', 'data'), at, 'links')
  const nodes = unstring(pick(o, 'nodes', 'nodos'))
  const named = Array.isArray(nodes) ? nodes.map((n) => text(isObj(n) ? pick(n, 'name', 'label', 'id', 'nombre') : n, 60)) : []
  const end = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && named[v] !== undefined ? named[v] : text(isObj(v) ? pick(v, 'name', 'label', 'id') : v, 60))
  const sums = new Map<string, { from: string; to: string; value: number; n: number }>()
  const before = c.issues.length
  c.group(
    raw.map((l) => (isObj(l) ? pick(l, 'value', 'valor', 'amount', 'cantidad') : undefined)),
    () =>
      raw.forEach((l, i) => {
        const p = key(at, i)
        if (!isObj(l)) {
          c.error(p, 'Cada flujo es { "from": "Nómina", "to": "Alquiler", "value": 850 }.')
          return
        }
        const from = end(pick(l, 'from', 'source', 'de', 'origen'))
        const to = end(pick(l, 'to', 'target', 'a', 'destino'))
        if (!from) c.error(key(p, 'from'), 'Falta "from" (de dónde sale).')
        if (!to) c.error(key(p, 'to'), 'Falta "to" (adónde va).')
        if (!from || !to) return
        if (from === to) {
          c.error(p, `«${from}» va a sí mismo: un flujo va de un sitio a otro.`)
          return
        }
        const v = pick(l, 'value', 'valor', 'amount', 'cantidad')
        const value = number(c, v, key(p, 'value'))
        if (v === undefined || v === null || v === '') c.error(key(p, 'value'), `Falta "value" (cuánto va de «${from}» a «${to}»).`)
        if (value === undefined) return
        if (!(value > 0)) {
          c.warn(key(p, 'value'), 'Un flujo de 0 o negativo no se dibuja; lo dejo fuera.')
          return
        }
        const pair = `${from}\u0000${to}`
        const was = sums.get(pair)
        if (was) {
          was.value = round(was.value + value)
          was.n++
        } else sums.set(pair, { from, to, value, n: 1 })
      }),
  )
  for (const s of sums.values()) if (s.n > 1) c.fixed(at, `Había ${s.n} flujos de «${s.from}» a «${s.to}»; los sumé en uno.`)
  out.links = [...sums.values()].map(({ from, to, value }) => ({ from, to, value }))
  if (!out.links.length) {
    if (!c.issues.slice(before).some((i) => i.severity === 'error')) c.error(at, 'Faltan los flujos: "links": [{ "from": "Nómina", "to": "Alquiler", "value": 850 }].')
    return out
  }
  if (out.links.length > LIMITS.flowLinks) c.error(at, `Hay ${out.links.length} flujos; el máximo es ${LIMITS.flowLinks}. Junta los pequeños en «Otros».`)
  const names = [...new Set(out.links.flatMap((l) => [l.from, l.to]))]
  if (names.length > LIMITS.flowNodes) c.error(at, `Hay ${names.length} nombres; el máximo es ${LIMITS.flowNodes}. Junta los pequeños en «Otros».`)
  const shape = flowShape(out.links)
  if (shape.cycle) c.error(at, `Los flujos forman un círculo (${[...shape.cycle, shape.cycle[0]].join(' → ')}); un flujo va en una dirección.`)
  else if (shape.columns > LIMITS.flowColumns) c.error(at, `Hay ${shape.columns} pasos de un extremo a otro; el máximo es ${LIMITS.flowColumns}.`)
  else
    for (const n of names) {
      const into = out.links.filter((l) => l.to === n).reduce((s, l) => s + l.value, 0)
      const away = out.links.filter((l) => l.from === n).reduce((s, l) => s + l.value, 0)
      if (into > 0 && away > 0 && Math.abs(into - away) > Math.max(into, away) * 0.01) c.warn(at, `«${n}» reparte ${round(away)} y recibe ${round(into)}: se dibuja con la mayor de las dos.`)
    }
  return out
}

/**
 * How a flow is laid out from one end to the other: its columns (the longest path, plus one) by Kahn's order, or the
 * first circle it makes, named in the order it goes round.
 */
export function flowShape(links: readonly FlowLink[]): { columns: number; cycle?: string[] } {
  const names = [...new Set(links.flatMap((l) => [l.from, l.to]))]
  const into = new Map(names.map((n) => [n, 0]))
  const next = new Map<string, string[]>(names.map((n) => [n, []]))
  for (const l of links) {
    into.set(l.to, into.get(l.to)! + 1)
    next.get(l.from)!.push(l.to)
  }
  const col = new Map(names.map((n) => [n, 0]))
  const ready = names.filter((n) => into.get(n) === 0)
  let done = 0
  while (ready.length) {
    const n = ready.shift()!
    done++
    for (const m of next.get(n)!) {
      col.set(m, Math.max(col.get(m)!, col.get(n)! + 1))
      into.set(m, into.get(m)! - 1)
      if (into.get(m) === 0) ready.push(m)
    }
  }
  if (done < names.length) {
    // What Kahn could not order is in a circle or after one, and each of it still waits for one of it: walking back
    // from any of it, a name comes back, and that is the circle (named forwards, from its first name).
    const left = new Set(names.filter((n) => into.get(n)! > 0))
    const prev = new Map<string, string[]>(names.map((n) => [n, []]))
    for (const l of links) prev.get(l.to)!.push(l.from)
    let at = names.find((n) => left.has(n))!
    const back: string[] = []
    while (!back.includes(at)) {
      back.push(at)
      at = prev.get(at)!.find((m) => left.has(m))!
    }
    const ring = back.slice(back.indexOf(at)).reverse()
    const first = ring.reduce((k, n, i) => (names.indexOf(n) < names.indexOf(ring[k]!) ? i : k), 0)
    return { columns: 0, cycle: [...ring.slice(first), ...ring.slice(0, first)] }
  }
  return { columns: Math.max(0, ...col.values()) + 1 }
}

function readRadar(c: Checker, o: Obj, path: string): RadarChart {
  const out: RadarChart = { type: 'radar', axes: [], series: [] }
  readBase(c, o, path, out)
  const axes = pick(o, 'axes', 'labels', 'dimensions', 'ejes', 'criteria')
  const data = readCategoryData(c, { ...o, labels: axes }, path)
  out.axes = data.labels
  out.series = data.series
  const max = toNumber(pick(o, 'max', 'maximum', 'scale'))
  if (max !== undefined) out.max = max
  if (out.axes.length < 3) c.error(key(path, 'axes'), 'Un radar necesita al menos 3 ejes; con menos usa barras.')
  if (out.axes.length > LIMITS.radarAxes) c.error(key(path, 'axes'), `Máximo ${LIMITS.radarAxes} ejes en un radar.`)
  if (out.series.length > LIMITS.radarSeries) c.error(key(path, 'series'), `Máximo ${LIMITS.radarSeries} series en un radar (se tapan entre sí).`)
  if (allValues(out.series).some((v) => v < 0)) c.error(key(path, 'series'), 'Un radar no muestra valores negativos.')
  if (max !== undefined && allValues(out.series).some((v) => v > max)) c.warn(key(path, 'max'), `Hay valores por encima de \`max\` (${max}): se recortan al borde.`)
  return out
}

function readGauge(c: Checker, o: Obj, path: string): GaugeChart {
  const out: GaugeChart = { type: 'gauge', value: 0, min: 0, max: 100 }
  readBase(c, o, path, out)
  const scale = [pick(o, 'value', 'valor', 'current', 'actual'), pick(o, 'min', 'minimum'), pick(o, 'max', 'maximum', 'total', 'goal'), pick(o, 'target', 'meta')]
  const [value, min, max, target] = c.group(scale, () => scale.map((v, i) => number(c, v, key(path, ['value', 'min', 'max', 'target'][i]!))))
  if (value === undefined) c.error(key(path, 'value'), 'Falta `value`.')
  out.value = value ?? 0
  out.min = min ?? 0
  out.max = max ?? (out.format === 'percent' || out.value <= 100 ? 100 : out.value)
  if (max === undefined && out.value > 100) c.warn(key(path, 'max'), 'Sin `max` el indicador no tiene escala: indica el máximo.')
  if (max === undefined && out.format === 'percent' && out.value > 0 && out.value < 1) c.warn(key(path, 'value'), `Con "format": "percent" el valor va ya en %: ${out.value} se lee como ${out.value} %. Si es una fracción, multiplícala por 100.`)
  if (out.max <= out.min) c.error(key(path, 'max'), '`max` tiene que ser mayor que `min`.')
  if (target !== undefined) out.target = target
  const label = text(pick(o, 'label', 'etiqueta'), 40)
  if (label) out.label = label
  const bands = pick(o, 'bands', 'zones', 'thresholds', 'zonas')
  if (bands !== undefined) {
    out.bands = list(c, bands, key(path, 'bands'), 'bands').flatMap((b, i) => {
      const p = key(key(path, 'bands'), i)
      if (!isObj(b)) return []
      const to = number(c, pick(b, 'to', 'max', 'until', 'hasta'), key(p, 'to'))
      const t = oneOf(c, pick(b, 'tone', 'color', 'status'), key(p, 'tone'), ['good', 'warning', 'bad'] as const, { ok: 'good', green: 'good', verde: 'good', bien: 'good', yellow: 'warning', amarillo: 'warning', aviso: 'warning', red: 'bad', rojo: 'bad', mal: 'bad', danger: 'bad', critical: 'bad' })
      return to !== undefined && t ? [{ to, tone: t }] : []
    })
    for (let i = 1; i < out.bands.length; i++) if (out.bands[i]!.to <= out.bands[i - 1]!.to) c.error(key(key(path, 'bands'), i), 'Las zonas van en orden creciente de `to`.')
  }
  if (value !== undefined && (value < out.min || value > out.max)) c.warn(key(path, 'value'), `El valor ${value} está fuera de la escala ${out.min}–${out.max}: la aguja se queda en el borde.`)
  return out
}

function readProgress(c: Checker, o: Obj, path: string): ProgressChart {
  const out: ProgressChart = { type: 'progress', items: [] }
  readBase(c, o, path, out)
  const rawItems = list(c, pick(o, 'items', 'goals', 'data', 'bars', 'metas'), key(path, 'items'), 'items')
  const peers = [pick(o, 'max', 'total'), ...rawItems.flatMap((it) => (isObj(it) ? [pick(it, 'value', 'current', 'valor', 'progress'), pick(it, 'max', 'goal', 'target', 'total', 'meta')] : []))]
  const defaultMax = c.group(peers, () => number(c, pick(o, 'max', 'total'), key(path, 'max')))
  out.items = c.group(peers, () => rawItems.flatMap((it, i) => {
    const p = key(key(path, 'items'), i)
    if (!isObj(it)) {
      c.error(p, 'Cada elemento es { "label": "...", "value": n, "max": n }.')
      return []
    }
    const label = text(pick(it, 'label', 'name', 'title'), 60)
    const value = number(c, pick(it, 'value', 'current', 'valor', 'progress'), key(p, 'value'))
    const max = number(c, pick(it, 'max', 'goal', 'target', 'total', 'meta'), key(p, 'max')) ?? defaultMax ?? 100
    if (!label || value === undefined) {
      c.error(p, 'Cada barra necesita `label` y `value`.')
      return []
    }
    if (max <= 0) c.error(key(p, 'max'), '`max` tiene que ser mayor que 0.')
    const item: ProgressItem = { label, value, max }
    const note = text(pick(it, 'note', 'detail', 'nota'), 80)
    if (note) item.note = note
    return [item]
  }))
  if (!out.items.length) c.error(key(path, 'items'), 'Faltan las barras: "items": [{ "label": "Ahorro", "value": 1200, "max": 3000 }].')
  if (out.items.length > LIMITS.progress) c.error(key(path, 'items'), `Máximo ${LIMITS.progress} barras de progreso.`)
  return out
}

const GOOD_WHEN = ['up', 'down', 'neutral'] as const
const GOOD_ALIASES: Record<string, 'up' | 'down' | 'neutral'> = { higher: 'up', increase: 'up', subir: 'up', arriba: 'up', mas: 'up', lower: 'down', decrease: 'down', bajar: 'down', abajo: 'down', menos: 'down', none: 'neutral', ninguno: 'neutral' }

function readDelta(c: Checker, o: Obj, path: string, into: { delta?: number; deltaFormat?: 'percent' | 'value'; goodWhen?: 'up' | 'down' | 'neutral' }) {
  const raw = pick(o, 'delta', 'change', 'cambio', 'variation', 'diff')
  if (raw === undefined) return
  const n = number(c, raw, key(path, 'delta'), 'El cambio')
  if (n === undefined) return
  into.delta = n
  const df = oneOf(c, pick(o, 'deltaFormat', 'changeFormat'), key(path, 'deltaFormat'), ['percent', 'value'] as const, { pct: 'percent', '%': 'percent', porcentaje: 'percent', abs: 'value', absolute: 'value', valor: 'value' })
  if (df) into.deltaFormat = df
  else if (typeof raw === 'string' && raw.includes('%')) into.deltaFormat = 'percent'
  const good = oneOf(c, pick(o, 'goodWhen', 'good', 'better'), key(path, 'goodWhen'), GOOD_WHEN, GOOD_ALIASES, 'up')
  if (good && good !== 'up') into.goodWhen = good
}

function readKpiValue(c: Checker, v: unknown, path: string): number | string | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  const s = text(v, 24)
  if (s === undefined) {
    c.error(path, 'Falta `value`.')
    return undefined
  }
  // "1.234 €" → a number formatted by the chart; "3/5" or "A+" stay text.
  const r = /^[+\-\u2212(]?[\s\d.,]+\)?$/.test(s) ? chartNumber(c, s) : {}
  if (r.why) c.error(path, `«${s}» es ambiguo: ${r.why}. Escribe el número como número JSON, sin separador de miles y con punto decimal.`)
  return r.value ?? s
}

/** A figure's small line (a KPI card's, a metric slide's): 2 to `LIMITS.trend` points. */
function readTrend(c: Checker, o: Obj, path: string): number[] | undefined {
  const raw = pick(o, 'trend', 'sparkline', 'history', 'tendencia', 'serie')
  if (raw === undefined) return undefined
  const values = readSeriesValues(c, raw, key(path, 'trend')).filter((v): v is number => v !== null)
  if (values.length > LIMITS.trend) c.error(key(path, 'trend'), `La tendencia tiene ${values.length} puntos; el máximo es ${LIMITS.trend}.`)
  else if (values.length >= 2) return values
  else c.warn(key(path, 'trend'), 'Una tendencia necesita al menos 2 puntos.')
  return undefined
}

function readKpi(c: Checker, o: Obj, path: string): KpiChart {
  const out: KpiChart = { type: 'kpi', items: [] }
  readBase(c, o, path, out)
  const raw = pick(o, 'items', 'cards', 'kpis', 'metrics', 'stats', 'data')
  const items = raw === undefined && pick(o, 'value') !== undefined ? [o] : list(c, raw, key(path, 'items'), 'items')
  out.items = c.group(items, () => items.flatMap((k, i) => {
    const p = raw === undefined ? path : key(key(path, 'items'), i)
    if (!isObj(k)) {
      c.error(p, 'Cada tarjeta es { "label": "...", "value": n, "delta": n, "trend": [números] }.')
      return []
    }
    const label = text(pick(k, 'label', 'name', 'title', 'metric'), 60)
    const value = readKpiValue(c, pick(k, 'value', 'valor', 'current'), key(p, 'value'))
    if (!label) c.error(key(p, 'label'), 'Falta `label`.')
    if (!label || value === undefined) return []
    const kpi: Kpi = { label, value }
    readFormat(c, k, p, kpi)
    if (!kpi.format && out.format) Object.assign(kpi, { format: out.format, currency: out.currency, unit: out.unit, decimals: out.decimals })
    if (typeof value === 'string' && typeof pick(k, 'value', 'valor', 'current') === 'string') {
      const raw = String(pick(k, 'value', 'valor', 'current'))
      const n = chartNumber(c, raw).value
      if (!kpi.format && /[€$]/.test(raw) && n !== undefined) {
        kpi.value = n
        kpi.format = 'currency'
        kpi.currency = raw.includes('$') ? 'USD' : 'EUR'
      } else if (!kpi.format && /%\s*$/.test(raw) && n !== undefined) {
        kpi.value = n
        kpi.format = 'percent'
      }
    }
    readDelta(c, k, p, kpi)
    const deltaLabel = text(pick(k, 'deltaLabel', 'changeLabel', 'period', 'vs', 'comparedTo'), 40)
    if (deltaLabel) kpi.deltaLabel = deltaLabel
    const trend = readTrend(c, k, p)
    if (trend) kpi.trend = trend
    const note = text(pick(k, 'note', 'detail', 'caption', 'nota'), 80)
    if (note) kpi.note = note
    return [kpi]
  }))
  if (!out.items.length) c.error(key(path, 'items'), 'Faltan las tarjetas: "items": [{ "label": "Ingresos", "value": 12400, "format": "currency", "currency": "EUR", "delta": 8.2, "deltaFormat": "percent" }].')
  if (out.items.length > LIMITS.kpis) c.error(key(path, 'items'), `Máximo ${LIMITS.kpis} tarjetas; elige las que importan.`)
  return out
}

const COLUMN_FORMATS = ['text', 'number', 'integer', 'decimal', 'currency', 'percent', 'compact', 'date'] as const

function readTable(c: Checker, o: Obj, path: string): TableChart {
  const out: TableChart = { type: 'table', columns: [], rows: [] }
  readBase(c, o, path, out)
  const rawCols = pick(o, 'columns', 'headers', 'header', 'columnas', 'cols')
  const rawRows = pick(o, 'rows', 'data', 'filas')
  let keys: string[] | undefined
  out.columns = list(c, rawCols, key(path, 'columns'), 'columns').flatMap((col, i) => {
    const p = key(key(path, 'columns'), i)
    if (typeof col === 'string' || typeof col === 'number') return [{ label: String(col) }]
    if (!isObj(col)) {
      c.error(p, 'Cada columna es un texto o { "label": "...", "format": "currency" }.')
      return []
    }
    const label = text(pick(col, 'label', 'name', 'title', 'header', 'key'), 60) ?? ''
    const column: Column = { label }
    const f = oneOf(c, pick(col, 'format', 'type'), key(p, 'format'), COLUMN_FORMATS, { ...FORMAT_ALIASES, string: 'text', texto: 'text', fecha: 'date', datetime: 'date', time: 'date' }, undefined)
    if (f) column.format = f
    const sub: ValueFormat = {}
    readFormat(new Checker(), { currency: col.currency, unit: col.unit, decimals: col.decimals }, p, sub)
    if (sub.currency) column.currency = sub.currency
    if (sub.unit) column.unit = sub.unit
    if (sub.decimals !== undefined) column.decimals = sub.decimals
    if (column.currency && !column.format) column.format = 'currency'
    if (column.format === 'currency' && !column.currency) column.currency = out.currency ?? 'EUR'
    const align = oneOf(c, pick(col, 'align'), key(p, 'align'), ['left', 'right', 'center'] as const, { izquierda: 'left', derecha: 'right', centro: 'center' })
    if (align) column.align = align
    return [column]
  })
  const rows = list(c, rawRows, key(path, 'rows'), 'rows')
  if (!out.columns.length && rows.length && isObj(rows[0])) {
    keys = Object.keys(rows[0] as Obj)
    out.columns = keys.map((k) => ({ label: k }))
  } else if (out.columns.length && rows.length && isObj(rows[0])) {
    // Rows as objects keyed by the column labels (or by `key`).
    const rawKeys = list(new Checker(), rawCols, '', '').map((col, i) => (isObj(col) ? text(pick(col, 'key', 'field', 'id', 'label', 'name'), 60) : text(col, 60)) ?? `${i}`)
    keys = rawKeys
  }
  const rowCells = rows.flatMap((r, i) => {
    const p = key(key(path, 'rows'), i)
    let cells: unknown[]
    if (Array.isArray(r)) cells = r
    else if (isObj(r) && keys) cells = keys.map((k) => r[k])
    else {
      c.error(p, 'Cada fila es una lista de celdas, en el orden de `columns`.')
      return []
    }
    if (out.columns.length && cells.length !== out.columns.length) c.error(p, `La fila ${i + 1} tiene ${cells.length} celdas pero hay ${out.columns.length} columnas.`)
    return [{ cells, p }]
  })
  // Each column's numbers are one group: «1.250» next to «1.250,40» and «980» is one thousand two hundred and fifty.
  const columnRaws = (j: number) => rowCells.map((r) => r.cells[j])
  out.rows = rowCells.map(({ cells, p }) =>
    cells.map((v, j): Cell => {
      if (v === undefined || v === null || v === '') return null
      if (typeof v === 'boolean' || typeof v === 'number') return Number.isFinite(v as number) || typeof v === 'boolean' ? v : null
      const col = out.columns[j]
      const s = text(v, 300) ?? null
      if (s !== null && col?.format && col.format !== 'text' && col.format !== 'date') {
        const r = c.group(columnRaws(j), () => chartNumber(c, s))
        if (r.value !== undefined) return r.value
        if (r.why) c.error(key(p, j), `«${s}» en la columna «${col.label}» es ambiguo: ${r.why}. Escribe los números como números JSON, sin separador de miles y con punto decimal (8432, 1250.4).`)
        else if (!/^[—–-]$/.test(s)) c.warn(key(p, j), `«${s}» no es un número en la columna «${col.label}» (${col.format}); se muestra como texto.`)
      }
      return s
    }),
  )
  // Shares written as fractions in a percent column (0.56, 0.24, 0.2): they are percentages ×100.
  out.columns.forEach((col, j) => {
    if (col.format !== 'percent') return
    const nums = out.rows.map((r) => r[j]).filter((v): v is number => typeof v === 'number')
    if (sharesAsFractions(nums)) {
      for (const r of out.rows) if (typeof r[j] === 'number') r[j] = round((r[j] as number) * 100)
      c.fixed(key(path, `columns[${j}]`), `La columna «${col.label}» (percent) tenía fracciones que suman 1 (${nums.slice(0, 2).join(', ')}…): las mostré ×100 (${nums.slice(0, 2).map((n) => round(n * 100)).join(' %, ')} %…). La próxima vez escribe los porcentajes ya en % (56, no 0.56).`)
    }
  })
  if (!out.columns.length) c.error(key(path, 'columns'), 'Faltan las columnas: "columns": ["Producto", { "label": "Precio", "format": "currency", "currency": "EUR" }].')
  if (out.columns.length > LIMITS.tableColumns) c.error(key(path, 'columns'), `Hay ${out.columns.length} columnas; el máximo es ${LIMITS.tableColumns}.`)
  if (!out.rows.length) c.error(key(path, 'rows'), 'La tabla no tiene filas. Si no hay datos, díselo a tu persona en una frase en vez de mostrar una tabla vacía.')
  if (out.rows.length > LIMITS.tableRows) c.error(key(path, 'rows'), `Hay ${out.rows.length} filas; el máximo es ${LIMITS.tableRows}. Resume o muestra las principales.`)
  // Columns with numbers and no format read as numbers (right-aligned, sortable as numbers).
  out.columns.forEach((col, j) => {
    if (col.format) return
    const vals = out.rows.map((r) => r[j]).filter((v) => v !== null && v !== undefined && v !== '')
    if (vals.length && vals.every((v) => typeof v === 'number')) col.format = 'number'
    else if (vals.length && vals.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))) col.format = 'date'
    else if (vals.length && vals.every((v) => typeof v === 'string')) inferWrittenColumn(c, out, j, path)
  })
  // A total is a row that adds up: when the model asked for one and wrote only its rows, it is made here (shared/table-total.ts).
  const total = bool(pick(o, 'total', 'totals', 'sum', 'totales'))
  if (total) {
    out.total = true
    out.rows = withTotal(out.columns, out.rows)
  }
  const sortable = bool(pick(o, 'sortable', 'sort'))
  if (sortable === false) out.sortable = false
  return out
}

/**
 * A column of amounts or dates written as text, the way a bank statement is pasted («-1.084,20», «+2.150,00 €»,
 * «01/10/2026»): read as what they are, so they sort as amounts and dates and add up, instead of sorting as text
 * («-1.084,20» before «-102,80»). Only forms that cannot be something else: amounts with two decimals or a currency
 * sign (never a postcode, a year or a phone number), and day/month/year dates where the locale writes them so.
 */
function inferWrittenColumn(c: Checker, out: TableChart, j: number, path: string) {
  const cells = out.rows.map((r) => r[j]).filter((v): v is string => typeof v === 'string' && v !== '')
  const MONEY = /^[+\-\u2212]?\s?(?:[$€£]\s?)?\d{1,3}(?:[.,\s ]\d{3})*(?:[.,]\d{2})?\s?(?:€|EUR|\$|USD)?$/
  const money = cells.every((v) => MONEY.test(v.trim()) && (/[.,]\d{2}\s?(€|EUR|\$|USD)?$/.test(v.trim()) || /[$€£]|EUR|USD/.test(v)))
  if (money) {
    const values = c.group(cells, () => cells.map((v) => chartNumber(c, v).value))
    if (values.every((v) => v !== undefined)) {
      let k = 0
      for (const r of out.rows) if (typeof r[j] === 'string' && r[j] !== '') r[j] = values[k++]!
      const sym = cells.find((v) => /[$€£]|EUR|USD/.test(v))
      const col = out.columns[j]!
      if (sym) Object.assign(col, { format: 'currency', currency: /\$|USD/.test(sym) ? 'USD' : /£/.test(sym) ? 'GBP' : 'EUR' })
      else Object.assign(col, { format: 'number', decimals: 2 })
      c.fixed(key(path, `columns[${j}]`), `La columna «${col.label}» traía importes escritos como texto («${cells[0]}»): los leí como números para que se ordenen y sumen bien. La próxima vez escríbelos como números (${values[0]}) con "format".`)
    }
    return
  }
  const DMY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/
  if (styleOf(c.locale) === 'es' && cells.every((v) => DMY.test(v.trim()))) {
    const iso = cells.map((v) => {
      const [, d, m, y] = DMY.exec(v.trim())!
      const s = `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`
      return validDate(s) ? s : undefined
    })
    if (iso.every((v) => v !== undefined)) {
      let k = 0
      for (const r of out.rows) if (typeof r[j] === 'string' && r[j] !== '') r[j] = iso[k++]!
      out.columns[j]!.format = 'date'
    }
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_LOOSE = /^\d{4}(-\d{2}(-\d{2})?)?$/

function validDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

function readTimeline(c: Checker, o: Obj, path: string): TimelineChart {
  const out: TimelineChart = { type: 'timeline', events: [] }
  readBase(c, o, path, out)
  out.events = list(c, pick(o, 'events', 'items', 'milestones', 'eventos', 'hitos', 'data'), key(path, 'events'), 'events').flatMap((e, i) => {
    const p = key(key(path, 'events'), i)
    if (!isObj(e)) {
      c.error(p, 'Cada evento es { "date": "2026-03-14", "title": "..." }.')
      return []
    }
    const date = text(pick(e, 'date', 'when', 'fecha', 'time', 'period', 'year'), 40)
    const title = text(pick(e, 'title', 'label', 'name', 'event', 'titulo'), 120)
    if (!title) c.error(key(p, 'title'), 'Falta `title`.')
    if (!date) c.error(key(p, 'date'), 'Falta `date` (fecha ISO o un texto corto como «Semana 1»).')
    if (!title || !date) return []
    if (ISO_LOOSE.test(date) && date.length === 10 && !validDate(date)) c.error(key(p, 'date'), `«${date}» no es una fecha que exista.`)
    const ev: TimelineEvent = { date, title }
    const detail = longText(pick(e, 'detail', 'description', 'text', 'detalle'), 300)
    if (detail) ev.detail = detail
    const t = pick(e, 'tone', 'status', 'color')
    if (t !== undefined) {
      const tn = tone(c, t, key(p, 'tone'))
      if (tn && tn !== 'neutral') ev.tone = tn
    }
    const done = bool(pick(e, 'done', 'completed', 'hecho'))
    if (done !== undefined) ev.done = done
    return [ev]
  })
  if (!out.events.length) c.error(key(path, 'events'), 'La línea de tiempo no tiene eventos.')
  if (out.events.length > LIMITS.events) c.error(key(path, 'events'), `Máximo ${LIMITS.events} eventos.`)
  const iso = out.events.filter((e) => ISO_LOOSE.test(e.date))
  if (iso.length === out.events.length) {
    for (let i = 1; i < iso.length; i++) if (iso[i]!.date < iso[i - 1]!.date) {
      c.warn(key(path, 'events'), 'Los eventos no están en orden cronológico; los ordeno.')
      out.events.sort((a, b) => a.date.localeCompare(b.date))
      break
    }
  }
  return out
}

function readOptionList(c: Checker, v: unknown, path: string, what: string): string[] {
  return strings(c, v, path, what, 200)
}

function readComparison(c: Checker, o: Obj, path: string): ComparisonChart {
  const out: ComparisonChart = { type: 'comparison', options: [], criteria: [] }
  readBase(c, o, path, out)
  let rawOptions = pick(o, 'options', 'items', 'choices', 'opciones', 'alternatives')
  // Plain pros/cons on the chart itself: one option.
  if (rawOptions === undefined && (o.pros !== undefined || o.cons !== undefined || o.ventajas !== undefined)) rawOptions = [{ name: o.title ?? 'Opción', pros: o.pros ?? o.ventajas, cons: o.cons ?? o.desventajas }]
  // "a" vs "b".
  if (rawOptions === undefined && isObj(o.a) && isObj(o.b)) rawOptions = [o.a, o.b]
  out.options = list(c, rawOptions, key(path, 'options'), 'options').flatMap((op, i) => {
    const p = key(key(path, 'options'), i)
    if (typeof op === 'string') return [{ name: op, pros: [], cons: [] }]
    if (!isObj(op)) {
      c.error(p, 'Cada opción es { "name": "...", "pros": [...], "cons": [...] }.')
      return []
    }
    const name = text(pick(op, 'name', 'label', 'title', 'nombre'), 60)
    if (!name) {
      c.error(key(p, 'name'), 'Falta `name`.')
      return []
    }
    const option: ComparisonOption = {
      name,
      pros: readOptionList(c, pick(op, 'pros', 'ventajas', 'advantages', 'plus'), key(p, 'pros'), 'pros'),
      cons: readOptionList(c, pick(op, 'cons', 'contras', 'desventajas', 'disadvantages', 'minus'), key(p, 'cons'), 'cons'),
    }
    const subtitle = text(pick(op, 'subtitle', 'price', 'precio', 'description'), 80)
    if (subtitle) option.subtitle = subtitle
    if (bool(pick(op, 'highlight', 'recommended', 'recomendada', 'best', 'winner'))) option.highlight = true
    const badge = text(pick(op, 'badge', 'tag', 'etiqueta'), 24)
    if (badge) option.badge = badge
    if (option.pros.length > 8 || option.cons.length > 8) c.warn(p, 'Más de 8 ventajas o desventajas por opción se leen mal: quédate con las que deciden.')
    return [option]
  })
  out.criteria = list(c, pick(o, 'criteria', 'rows', 'criterios', 'features'), key(path, 'criteria'), 'criteria').flatMap((cr, i) => {
    const p = key(key(path, 'criteria'), i)
    if (!isObj(cr)) {
      c.error(p, 'Cada criterio es { "label": "Precio", "values": ["899 €", "1.099 €"] } (un valor por opción).')
      return []
    }
    const label = text(pick(cr, 'label', 'name', 'criterion', 'criterio'), 60)
    const values = list(c, pick(cr, 'values', 'valores', 'data'), key(p, 'values'), 'values').map((v): Cell => (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ? v : (text(v, 80) ?? null)))
    if (!label) {
      c.error(key(p, 'label'), 'Falta `label`.')
      return []
    }
    if (out.options.length && values.length !== out.options.length) c.error(key(p, 'values'), `El criterio «${label}» tiene ${values.length} valores pero hay ${out.options.length} opciones.`)
    return [{ label, values }]
  })
  const verdict = text(pick(o, 'verdict', 'recommendation', 'conclusion', 'veredicto', 'recomendacion'), 300)
  if (verdict) out.verdict = verdict
  if (!out.options.length) c.error(key(path, 'options'), 'Faltan las opciones: "options": [{ "name": "A", "pros": [...], "cons": [...] }, { "name": "B", ... }].')
  if (out.options.length > LIMITS.options) c.error(key(path, 'options'), `Máximo ${LIMITS.options} opciones lado a lado.`)
  if (out.criteria.length > LIMITS.criteria) c.error(key(path, 'criteria'), `Máximo ${LIMITS.criteria} criterios.`)
  if (out.options.filter((x) => x.highlight).length > 1) c.warn(key(path, 'options'), 'Más de una opción destacada: destaca solo la recomendada.')
  if (out.options.length && out.options.every((x) => !x.pros.length && !x.cons.length) && !out.criteria.length) c.error(path, 'La comparación está vacía: añade `pros`/`cons` a cada opción o `criteria`.')
  return out
}

const STATUSES = ['done', 'doing', 'todo', 'blocked'] as const
const STATUS_ALIASES: Record<string, StepStatus> = { complete: 'done', completed: 'done', hecho: 'done', hecha: 'done', listo: 'done', ok: 'done', true: 'done', inprogress: 'doing', current: 'doing', active: 'doing', progress: 'doing', encurso: 'doing', haciendo: 'doing', pending: 'todo', pendiente: 'todo', open: 'todo', false: 'todo', porhacer: 'todo', blocked: 'blocked', bloqueado: 'blocked', waiting: 'blocked', esperando: 'blocked' }

function readSteps(c: Checker, o: Obj, path: string): StepsChart {
  const out: StepsChart = { type: 'steps', style: 'numbered', items: [] }
  readBase(c, o, path, out)
  out.style = oneOf(c, pick(o, 'style', 'mode', 'variant'), key(path, 'style'), ['numbered', 'checklist'] as const, { steps: 'numbered', ordered: 'numbered', pasos: 'numbered', check: 'checklist', checkbox: 'checklist', todo: 'checklist', lista: 'checklist' }, 'numbered') ?? 'numbered'
  out.items = list(c, pick(o, 'items', 'steps', 'tasks', 'pasos', 'tareas'), key(path, 'items'), 'items').flatMap((s, i) => {
    const p = key(key(path, 'items'), i)
    if (typeof s === 'string') return [{ title: text(s, 160)! }].filter((x) => x.title)
    if (!isObj(s)) {
      c.error(p, 'Cada paso es un texto o { "title": "...", "detail": "...", "status": "done" }.')
      return []
    }
    const title = text(pick(s, 'title', 'label', 'name', 'text', 'task'), 160)
    if (!title) {
      c.error(key(p, 'title'), 'Falta `title`.')
      return []
    }
    const item: StepItem = { title }
    const detail = longText(pick(s, 'detail', 'description', 'detalle', 'note'), 300)
    if (detail) item.detail = detail
    const rawStatus = pick(s, 'status', 'state', 'estado', 'done', 'checked')
    if (rawStatus !== undefined) {
      const st = oneOf(c, typeof rawStatus === 'boolean' ? String(rawStatus) : rawStatus, key(p, 'status'), STATUSES, STATUS_ALIASES, 'todo')
      if (st) item.status = st
    }
    const date = text(pick(s, 'date', 'due', 'fecha', 'when'), 30)
    if (date) item.date = date
    return [item]
  })
  if (!out.items.length) c.error(key(path, 'items'), 'No hay pasos.')
  if (out.items.length > LIMITS.steps) c.error(key(path, 'items'), `Máximo ${LIMITS.steps} pasos; divide en fases.`)
  if (out.style === 'checklist' || out.items.some((s) => s.status)) for (const s of out.items) s.status ??= 'todo'
  return out
}

const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/

const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/

function readCalendar(c: Checker, o: Obj, path: string): CalendarChart {
  const out: CalendarChart = { type: 'calendar', view: 'agenda', events: [] }
  readBase(c, o, path, out)
  out.view = oneOf(c, pick(o, 'view', 'mode', 'vista'), key(path, 'view'), ['agenda', 'month', 'week'] as const, { list: 'agenda', lista: 'agenda', mes: 'month', mensual: 'month', calendar: 'month', semana: 'week', semanal: 'week' }, 'agenda') ?? 'agenda'
  out.events = list(c, pick(o, 'events', 'items', 'eventos', 'data'), key(path, 'events'), 'events').flatMap((e, i) => {
    const p = key(key(path, 'events'), i)
    if (!isObj(e)) {
      c.error(p, 'Cada evento es { "date": "2026-11-05", "time": "09:30", "title": "..." }.')
      return []
    }
    let date = text(pick(e, 'date', 'day', 'fecha', 'dia'), 30)
    let time = text(pick(e, 'time', 'start', 'hora', 'from'), 20)
    // "2026-11-05T09:30" in one field.
    const m = date?.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2})/)
    if (m) [date, time] = [m[1], time ?? m[2]]
    // An hour as a clock of twelve or of twenty-four writes it («2:00 p. m.», «14h», «9.30») is kept as HH:MM.
    const asHour = (v: string | undefined) => {
      const h = readHour(v)
      return h ? hhmm(h) : v
    }
    time = asHour(time)
    const title = text(pick(e, 'title', 'name', 'label', 'event', 'titulo'), 120)
    if (!title) c.error(key(p, 'title'), 'Falta `title`.')
    if (!date || !validDate(date)) c.error(key(p, 'date'), date ? `«${date}» no es una fecha válida: usa AAAA-MM-DD.` : 'Falta `date` (AAAA-MM-DD).')
    if (time && !TIME.test(time)) {
      c.error(key(p, 'time'), `«${time}» no es una hora: usa HH:MM (24 h).`)
      time = undefined
    }
    const end = asHour(text(pick(e, 'end', 'until', 'to', 'fin', 'hasta'), 20))
    if (!title || !date || !validDate(date)) return []
    const ev: CalendarEvent = { date, title }
    if (time) ev.time = time.padStart(5, '0')
    if (end) {
      if (!TIME.test(end)) c.warn(key(p, 'end'), `«${end}» no es una hora HH:MM; se ignora.`)
      else {
        const endPad = end.padStart(5, '0')
        if (ev.time && endPad < ev.time) c.warn(key(p, 'end'), `La hora de fin («${endPad}») es anterior al inicio («${ev.time}»); se ignora.`)
        else ev.end = endPad
      }
    }
    const place = text(pick(e, 'place', 'location', 'lugar', 'where'), 80)
    if (place) ev.place = place
    const t = pick(e, 'tone', 'color', 'status')
    if (t !== undefined) {
      const tn = tone(c, t, key(p, 'tone'))
      if (tn && tn !== 'neutral') ev.tone = tn
    }
    return [ev]
  })
  const start = text(pick(o, 'start', 'month', 'week', 'mes', 'date'), 12)
  if (start) {
    if (ISO_MONTH.test(start) || validDate(start)) out.start = start
    else c.warn(key(path, 'start'), `«${start}» no es un mes AAAA-MM ni una fecha AAAA-MM-DD válida; empiezo por el primer evento.`)
  }
  if (!out.events.length && out.view === 'agenda') c.error(key(path, 'events'), 'La agenda no tiene eventos.')
  out.events.sort((a, b) => (a.date + (a.time ?? '')).localeCompare(b.date + (b.time ?? '')))
  if (out.events.length > LIMITS.calendarEvents) {
    c.fixed(key(path, 'events'), `Hay ${out.events.length} eventos; enseño los ${LIMITS.calendarEvents} primeros por fecha.`)
    out.events.length = LIMITS.calendarEvents
  }
  if (out.view === 'week' && out.events.length) {
    const first = Date.parse(`${out.start && validDate(out.start) ? out.start : out.events[0]!.date}T00:00:00Z`)
    if (out.events.some((e) => Math.abs(Date.parse(`${e.date}T00:00:00Z`) - first) > 13 * 86_400_000)) c.warn(key(path, 'view'), 'Los eventos abarcan más de una semana: la vista semanal muestra solo la primera; usa "view": "agenda" o "month".')
  }
  return out
}

function readTree(c: Checker, o: Obj, path: string): TreeChart {
  let count = 0
  let deep = false
  /** The tree, cut by levels to what fits: every node of a level is kept before any of the next. */
  const trim = (root: TreeNode) => {
    let room = LIMITS.treeNodes - 1
    for (let level = [root]; level.length; ) {
      const next: TreeNode[] = []
      for (const node of level) {
        node.children.length = Math.min(node.children.length, Math.max(0, room))
        room -= node.children.length
        next.push(...node.children)
      }
      level = next
    }
  }
  const readNode = (n: unknown, p: string, depth: number): TreeNode | undefined => {
    if (typeof n === 'string') n = { label: n }
    if (!isObj(n)) {
      c.error(p, 'Cada nodo es { "label": "...", "children": [...] }.')
      return undefined
    }
    const label = text(pick(n, 'label', 'name', 'title', 'nombre'), 60)
    if (!label) {
      c.error(key(p, 'label'), 'Falta `label`.')
      return undefined
    }
    if (depth > LIMITS.treeDepth) {
      deep = true
      return undefined
    }
    count++
    const node: TreeNode = { label, children: [] }
    const subtitle = text(pick(n, 'subtitle', 'role', 'title2', 'cargo', 'detail'), 60)
    if (subtitle) node.subtitle = subtitle
    const t = pick(n, 'tone', 'color')
    if (t !== undefined) {
      const tn = tone(c, t, key(p, 'tone'))
      if (tn && tn !== 'neutral') node.tone = tn
    }
    node.children = list(c, pick(n, 'children', 'hijos', 'reports', 'items'), key(p, 'children'), 'children').flatMap((ch, i) => {
      const child = readNode(ch, key(key(p, 'children'), i), depth + 1)
      return child ? [child] : []
    })
    return node
  }
  let rawRoot = pick(o, 'root', 'tree', 'data', 'raiz')
  // A flat list: [{ id, label, parent }].
  const flat = pick(o, 'nodes', 'nodos')
  if (rawRoot === undefined && Array.isArray(flat)) {
    const rows = flat.filter(isObj)
    const byId = new Map<string, Obj & { children: Obj[] }>()
    for (const r of rows) {
      const id = text(pick(r, 'id', 'label', 'name'), 80)
      if (id) byId.set(id, { ...r, children: [] })
    }
    const roots: Obj[] = []
    for (const r of byId.values()) {
      const parent = text(pick(r, 'parent', 'parentId', 'padre', 'reportsTo'), 80)
      if (parent && byId.has(parent) && byId.get(parent) !== r) byId.get(parent)!.children.push(r)
      else {
        if (parent) c.warn(key(path, 'nodes'), `El padre «${parent}» no existe; «${String(r.label ?? r.name)}» queda como raíz.`)
        roots.push(r)
      }
    }
    if (!roots.length && byId.size) c.error(key(path, 'nodes'), 'Los nodos forman un ciclo (nadie queda sin padre): un nodo tiene que ser la raíz.')
    else if (roots.length) {
      const reachable = new Set<Obj>()
      const stack: Obj[] = [...roots]
      while (stack.length) {
        const cur = stack.pop()!
        if (reachable.has(cur)) continue
        reachable.add(cur)
        for (const ch of (cur as Obj & { children?: Obj[] }).children ?? []) stack.push(ch)
      }
      if (reachable.size < byId.size) {
        const stuck = [...byId.values()].filter((n) => !reachable.has(n)).map((n) => String(n.label ?? n.name ?? n.id ?? '?'))
        c.warn(key(path, 'nodes'), `${stuck.length === 1 ? 'El nodo' : 'Los nodos'} ${stuck.slice(0, 4).map((s) => `«${s}»`).join(', ')} forman un ciclo desconectado de la raíz y se omiten.`)
      }
    }
    rawRoot = roots.length === 1 ? roots[0] : roots.length ? { label: text(o.title, 60) ?? 'Inicio', children: roots } : undefined
  }
  const root = rawRoot === undefined ? undefined : readNode(Array.isArray(rawRoot) ? { label: text(o.title, 60) ?? 'Inicio', children: rawRoot } : rawRoot, key(path, 'root'), 1)
  const out: TreeChart = { type: 'tree', root: root ?? { label: '', children: [] } }
  readBase(c, o, path, out)
  if (!root) c.error(key(path, 'root'), 'Falta el árbol: "root": { "label": "Dirección", "children": [{ "label": "Ventas" }] } (o "nodes" con id y parent).')
  if (deep) c.fixed(key(path, 'root'), `El árbol tiene más de ${LIMITS.treeDepth} niveles: enseño los ${LIMITS.treeDepth} primeros.`)
  if (root && count > LIMITS.treeNodes) {
    c.fixed(key(path, 'root'), `El árbol tiene ${count} nodos; enseño los ${LIMITS.treeNodes} primeros, nivel a nivel.`)
    trim(root)
  }
  return out
}

function readQuadrant(c: Checker, o: Obj, path: string): QuadrantChart {
  const out: QuadrantChart = { type: 'quadrant', points: [] }
  readBase(c, o, path, out)
  readAxes(o, out)
  const rawQuads = unstring(pick(o, 'quadrants', 'cuadrantes', 'zones', 'zonas', 'corners', 'esquinas'))
  if (Array.isArray(rawQuads)) {
    const q = rawQuads.slice(0, 4).map((v) => text(v, 48) ?? '')
    if (q.length === 4 && q.some(Boolean)) out.quadrants = [q[0]!, q[1]!, q[2]!, q[3]!]
    else if (rawQuads.length) c.warn(key(path, 'quadrants'), 'Los cuadrantes son 4 nombres [arriba-izq, arriba-der, abajo-izq, abajo-der].')
  } else if (isObj(rawQuads)) {
    const tl = text(pick(rawQuads, 'tl', 'topLeft', 'arribaIzquierda', 'q1'), 48) ?? ''
    const tr = text(pick(rawQuads, 'tr', 'topRight', 'arribaDerecha', 'q2'), 48) ?? ''
    const bl = text(pick(rawQuads, 'bl', 'bottomLeft', 'abajoIzquierda', 'q3'), 48) ?? ''
    const br = text(pick(rawQuads, 'br', 'bottomRight', 'abajoDerecha', 'q4'), 48) ?? ''
    if (tl || tr || bl || br) out.quadrants = [tl, tr, bl, br]
  }
  const at = key(path, 'points')
  const rawPts = list(c, pick(o, 'points', 'items', 'puntos', 'data', 'nodes'), at, 'points')
  out.points = rawPts.flatMap((pt, i) => {
    const p = key(at, i)
    if (!isObj(pt)) {
      c.error(p, 'Cada punto es { "label": "...", "x": 0–100, "y": 0–100 }.')
      return []
    }
    const label = text(pick(pt, 'label', 'name', 'title', 'nombre'), 60)
    const x = number(c, pick(pt, 'x', 'horizontal'), key(p, 'x'))
    const y = number(c, pick(pt, 'y', 'vertical'), key(p, 'y'))
    if (!label) c.error(key(p, 'label'), 'Falta `label`.')
    if (x === undefined || y === undefined) {
      c.error(p, 'Cada punto necesita `x` e `y` numéricos.')
      return []
    }
    if (Math.abs(x) > 1e12 || Math.abs(y) > 1e12) {
      c.error(p, 'Las coordenadas deben estar entre -1e12 y 1e12.')
      return []
    }
    if (!label) return []
    const point: QuadrantPoint = { label, x, y }
    const detail = text(pick(pt, 'detail', 'description', 'note', 'detalle'), 160)
    if (detail) point.detail = detail
    const rawTone = pick(pt, 'tone', 'color', 'status')
    if (rawTone !== undefined) {
      const tn = tone(c, rawTone, key(p, 'tone'))
      if (tn && tn !== 'neutral') point.tone = tn
    }
    const rawSize = pick(pt, 'size', 'r', 'weight', 'tamaño')
    if (rawSize !== undefined) {
      const sz = number(c, rawSize, key(p, 'size'))
      if (sz !== undefined) {
        if (sz < 0) c.error(key(p, 'size'), 'El tamaño no puede ser negativo.')
        else if (sz > 1e12) c.error(key(p, 'size'), 'El tamaño debe ser menor o igual a 1e12.')
        else point.size = sz
      }
    }
    return [point]
  })
  if (!out.points.length) c.error(at, 'Faltan los puntos: "points": [{ "label": "Idea A", "x": 75, "y": 80 }].')
  if (out.points.length > LIMITS.quadrantPoints) {
    c.fixed(at, `Hay ${out.points.length} puntos; enseño los ${LIMITS.quadrantPoints} primeros.`)
    out.points.length = LIMITS.quadrantPoints
  }
  return out
}

const DIAGRAM_SHAPES = ['box', 'pill', 'diamond', 'circle'] as const
const DIAGRAM_SHAPE_ALIASES: Record<string, DiagramShape> = {
  rect: 'box', rectangle: 'box', caja: 'box', cuadrado: 'box', process: 'box',
  rounded: 'pill', stadium: 'pill', capsula: 'pill', pildora: 'pill', start: 'pill', end: 'pill', terminal: 'pill',
  rhombus: 'diamond', rombo: 'diamond', decision: 'diamond', if: 'diamond',
  round: 'circle', circulo: 'circle', dot: 'circle', oval: 'circle',
}

function readDiagram(c: Checker, o: Obj, path: string): DiagramChart {
  const out: DiagramChart = { type: 'diagram', nodes: [], edges: [] }
  readBase(c, o, path, out)
  const rawDir = pick(o, 'direction', 'dir', 'orientation', 'direccion')
  if (rawDir !== undefined) {
    const dir = oneOf(c, rawDir, key(path, 'direction'), ['LR', 'TD'] as const, {
      horizontal: 'LR', lefttoright: 'LR', rl: 'LR',
      vertical: 'TD', topdown: 'TD', tb: 'TD', toptobottom: 'TD',
    }, 'LR')
    if (dir) out.direction = dir
  }
  const nodesPath = key(path, 'nodes')
  const edgesPath = key(path, 'edges')
  const rawNodes = pick(o, 'nodes', 'nodos', 'boxes', 'items')
  const rawEdges = list(c, pick(o, 'edges', 'links', 'connections', 'arrows', 'aristas', 'flechas', 'conexiones'), edgesPath, 'edges')
  const byId = new Map<string, DiagramNode>()
  const byLabel = new Map<string, string>()

  if (rawNodes !== undefined) {
    list(c, rawNodes, nodesPath, 'nodes').forEach((n, i) => {
      const p = key(nodesPath, i)
      if (typeof n === 'string') {
        const s = text(n, 60)
        if (!s || byId.has(s)) return
        const node: DiagramNode = { id: s, label: s }
        byId.set(s, node)
        byLabel.set(fold(s), s)
        out.nodes.push(node)
        return
      }
      if (!isObj(n)) {
        c.error(p, 'Cada nodo es { "id": "a", "label": "..." }.')
        return
      }
      const label = text(pick(n, 'label', 'name', 'title', 'nombre', 'text'), 60)
      const id = text(pick(n, 'id', 'key'), 48) ?? label
      if (!id || !label) {
        c.error(p, 'Cada nodo necesita `id` y `label`.')
        return
      }
      if (byId.has(id)) {
        c.warn(p, `El nodo «${id}» está repetido; se conserva el primero.`)
        return
      }
      const node: DiagramNode = { id, label }
      const subtitle = text(pick(n, 'subtitle', 'detail', 'role', 'subtitulo', 'detalle'), 80)
      if (subtitle) node.subtitle = subtitle
      const group = text(pick(n, 'group', 'cluster', 'layer', 'grupo', 'capa'), 48)
      if (group) node.group = group
      const rawTone = pick(n, 'tone', 'color', 'status')
      if (rawTone !== undefined) {
        const tn = tone(c, rawTone, key(p, 'tone'))
        if (tn && tn !== 'neutral') node.tone = tn
      }
      const rawShape = pick(n, 'shape', 'forma', 'kind')
      if (rawShape !== undefined) {
        const sh = oneOf(c, rawShape, key(p, 'shape'), DIAGRAM_SHAPES, DIAGRAM_SHAPE_ALIASES, 'box')
        if (sh && sh !== 'box') node.shape = sh
      }
      byId.set(id, node)
      byLabel.set(fold(label), id)
      out.nodes.push(node)
    })
  }

  // Synthesize nodes from edges if `nodes` was omitted completely.
  const ensureNode = (ref: string): string | undefined => {
    if (byId.has(ref)) return ref
    const viaLabel = byLabel.get(fold(ref))
    if (viaLabel) return viaLabel
    if (rawNodes === undefined) {
      const node: DiagramNode = { id: ref, label: ref }
      byId.set(ref, node)
      byLabel.set(fold(ref), ref)
      out.nodes.push(node)
      return ref
    }
    return undefined
  }

  rawEdges.forEach((e, i) => {
    const p = key(edgesPath, i)
    if (!isObj(e)) {
      c.error(p, 'Cada conexión es { "from": "a", "to": "b", "label"?: "..." }.')
      return
    }
    const rawFrom = text(pick(e, 'from', 'source', 'de', 'origen'), 60)
    const rawTo = text(pick(e, 'to', 'target', 'a', 'destino'), 60)
    if (!rawFrom) c.error(key(p, 'from'), 'Falta `from`.')
    if (!rawTo) c.error(key(p, 'to'), 'Falta `to`.')
    if (!rawFrom || !rawTo) return
    const from = ensureNode(rawFrom)
    const to = ensureNode(rawTo)
    if (!from) {
      c.error(key(p, 'from'), `El nodo «${rawFrom}» no existe en \`nodes\`.`)
      return
    }
    if (!to) {
      c.error(key(p, 'to'), `El nodo «${rawTo}» no existe en \`nodes\`.`)
      return
    }
    if (from === to) {
      c.warn(p, `«${from}» apunta a sí mismo; esa flecha se omite.`)
      return
    }
    const edge: DiagramEdge = { from, to }
    const label = text(pick(e, 'label', 'text', 'etiqueta', 'note'), 48)
    if (label) edge.label = label
    if (bool(pick(e, 'dashed', 'dotted', 'discontinua', 'optional'))) edge.dashed = true
    out.edges.push(edge)
  })

  if (!out.nodes.length) c.error(nodesPath, 'Faltan los nodos: "nodes": [{ "id": "a", "label": "Inicio" }], "edges": [{ "from": "a", "to": "b" }].')
  if (out.nodes.length > LIMITS.diagramNodes) {
    c.fixed(nodesPath, `Hay ${out.nodes.length} nodos; enseño los ${LIMITS.diagramNodes} primeros y las conexiones entre ellos.`)
    out.nodes.length = LIMITS.diagramNodes
    const drawn = new Set(out.nodes.map((n) => n.id))
    out.edges = out.edges.filter((e) => drawn.has(e.from) && drawn.has(e.to))
  }
  if (out.edges.length > LIMITS.diagramEdges) {
    c.fixed(edgesPath, `Hay ${out.edges.length} conexiones; enseño las ${LIMITS.diagramEdges} primeras.`)
    out.edges.length = LIMITS.diagramEdges
  }
  return out
}

// ── A ficha, the weather and a journey: three kinds of information drawn instead of told (23 Nov 2026) ──

/** Whether an error was said since `before` (an issue's index). */
const erred = (c: Checker, before: number) => c.issues.slice(before).some((i) => i.severity === 'error')

/**
 * A picture a piece can do without: one that is not there is a warning and the piece is shown without it (a ficha
 * paints its wash in its place), never a reason to show nothing.
 */
function readOptionalImage(c: Checker, v: unknown, path: string): string | undefined {
  const ref = text(v, 2000)
  if (!ref) return undefined
  const aside = new Checker()
  aside.images = c.images
  const image = readImage(aside, ref, path, true)
  if (!image) c.warn(path, `No hay ninguna imagen «${ref.slice(0, 40)}» en esta conversación (usa img_…, "last", "screen", una dirección https://… o una ruta local): va sin foto.`)
  return image
}

function readFacts(c: Checker, o: Obj, path: string): FactsChart {
  const out: FactsChart = { type: 'facts', facts: [] }
  // Its `note` is the ficha's own sentence, not a caption under it.
  readBase(c, { ...o, note: undefined, nota: undefined }, path, out)
  if (!out.title) c.error(key(path, 'title'), 'Falta `title`: el nombre de lo que describe la ficha.')
  const image = readOptionalImage(c, pick(o, 'image', 'imagen', 'img', 'photo', 'foto', 'picture', 'path', 'ruta'), key(path, 'image'))
  if (image) out.image = image
  const at = key(path, 'facts')
  let raw = unstring(pick(o, 'facts', 'datos', 'items', 'fields', 'campos', 'rows', 'data', 'properties'))
  // { "Altura": "54 m", "Encendido": 1867 }: each label with its value.
  if (isObj(raw)) raw = Object.entries(raw).map(([label, value]) => ({ label, value }))
  const before = c.issues.length
  const all = list(c, raw, at, 'facts').flatMap((f, i): Fact[] => {
    const p = key(at, i)
    // «Altura: 54 m», or ["Altura", "54 m"].
    const colon = typeof f === 'string' ? /^([^:]{1,60}):\s*(.+)$/.exec(f.trim()) : null
    const item = colon ? { label: colon[1], value: colon[2] } : Array.isArray(f) && f.length >= 2 ? { label: f[0], value: f[1], detail: f[2] } : f
    if (!isObj(item)) {
      c.error(p, 'Cada dato es { "label": "Altura", "value": "54 m", "detail"?: "…" }.')
      return []
    }
    const label = text(pick(item, 'label', 'name', 'key', 'title', 'etiqueta', 'nombre'), 48)
    const value = text(pick(item, 'value', 'valor', 'text', 'texto', 'v'), 160)
    if (!label || !value) {
      c.error(p, label ? `Falta \`value\` en «${label}».` : 'Falta `label`.')
      return []
    }
    const fact: Fact = { label, value }
    const detail = text(pick(item, 'detail', 'detalle', 'note', 'nota', 'description'), 200)
    if (detail) fact.detail = detail
    return [fact]
  })
  // How many there are is said only when what was written held no other mistake (that one is enough to fix).
  if (!erred(c, before)) {
    if (!all.length) c.error(at, 'Faltan los datos: "facts": [{ "label": "Altura", "value": "54 m" }, { "label": "Encendido", "value": "1867" }].')
    else if (all.length < 2) c.error(at, 'Una ficha lleva al menos 2 datos; con uno, dilo en una frase.')
  }
  if (all.length > LIMITS.facts) c.fixed(at, `Hay ${all.length} datos; enseño los ${LIMITS.facts} primeros.`)
  out.facts = all.slice(0, LIMITS.facts)
  const note = text(pick(o, 'note', 'nota', 'summary', 'resumen'), 300)
  if (note) out.note = note
  return out
}

const SKIES = ['sun', 'partly', 'cloud', 'rain', 'storm', 'snow', 'fog', 'wind'] as const
const SKY_ALIASES: Record<string, Sky> = {
  sunny: 'sun', clear: 'sun', clearsky: 'sun', soleado: 'sun', sol: 'sun', despejado: 'sun', despejada: 'sun',
  partlycloudy: 'partly', partlysunny: 'partly', mostlysunny: 'partly', solynubes: 'partly', nubesysol: 'partly', nubesyclaros: 'partly', intervalos: 'partly', intervalosnubosos: 'partly', parcialmentenublado: 'partly', poconuboso: 'partly', nubosidadvariable: 'partly',
  cloudy: 'cloud', clouds: 'cloud', overcast: 'cloud', mostlycloudy: 'cloud', nublado: 'cloud', nublada: 'cloud', nuboso: 'cloud', muynuboso: 'cloud', cubierto: 'cloud', nubes: 'cloud',
  rainy: 'rain', showers: 'rain', shower: 'rain', drizzle: 'rain', lluvia: 'rain', lluvias: 'rain', lluvioso: 'rain', llovizna: 'rain', chubascos: 'rain', chubasco: 'rain', aguacero: 'rain',
  storms: 'storm', stormy: 'storm', thunder: 'storm', thunderstorm: 'storm', thunderstorms: 'storm', tormenta: 'storm', tormentas: 'storm', tormentoso: 'storm', tormentaelectrica: 'storm',
  snowy: 'snow', sleet: 'snow', hail: 'snow', blizzard: 'snow', nieve: 'snow', nevada: 'snow', nevadas: 'snow', aguanieve: 'snow', granizo: 'snow', ventisca: 'snow',
  foggy: 'fog', mist: 'fog', misty: 'fog', haze: 'fog', hazy: 'fog', niebla: 'fog', neblina: 'fog', bruma: 'fog', calima: 'fog',
  windy: 'wind', breezy: 'wind', gale: 'wind', viento: 'wind', ventoso: 'wind', vendaval: 'wind', rachas: 'wind',
}

/** A temperature as written («18», «18°», «-3 °C»), within what the weather of this world can be in either unit. */
function temperature(c: Checker, v: unknown, path: string): number | undefined {
  const n = number(c, v, path, 'La temperatura')
  if (n === undefined) return undefined
  if (n < -130 || n > 140) {
    c.error(path, `${n}° no es una temperatura del tiempo: escribe los grados (18, -3).`)
    return undefined
  }
  return Math.round(n * 10) / 10
}

function readWeather(c: Checker, o: Obj, path: string): WeatherChart {
  const out: WeatherChart = { type: 'weather', days: [] }
  readBase(c, o, path, out)
  // The unit is the degrees', not a suffix for the numbers.
  delete out.unit
  const rawUnit = pick(o, 'unit', 'unidad', 'units', 'scale', 'escala')
  if (rawUnit !== undefined) {
    const unit = oneOf(c, typeof rawUnit === 'string' ? rawUnit.replace(/[°º]/g, '') : rawUnit, key(path, 'unit'), ['C', 'F'] as const, { celsius: 'C', centigrados: 'C', metric: 'C', fahrenheit: 'F', imperial: 'F' }, 'C')
    if (unit) out.unit = unit
  }
  const place = text(pick(o, 'place', 'lugar', 'location', 'city', 'ciudad', 'where', 'sitio'), 80)
  if (place) out.place = place
  const at = key(path, 'days')
  const before = c.issues.length
  const all = list(c, pick(o, 'days', 'dias', 'días', 'forecast', 'prevision', 'previsión', 'items', 'data'), at, 'days').flatMap((d, i): WeatherDay[] => {
    const p = key(at, i)
    if (!isObj(d)) {
      c.error(p, 'Cada día es { "label": "Lunes", "sky": "rain", "high": 18, "low": 12 }.')
      return []
    }
    let label = text(pick(d, 'label', 'day', 'dia', 'día', 'name', 'title', 'nombre'), 24)
    let date = text(pick(d, 'date', 'fecha'), 30)
    // { "day": "2026-11-24" }: the date written where the name goes.
    if (!date && label && ISO_DATE.test(label)) [date, label] = [label, undefined]
    if (date && !validDate(date)) {
      c.error(key(p, 'date'), `«${date}» no es una fecha que exista: usa AAAA-MM-DD.`)
      date = undefined
    }
    if (!label && !date) {
      c.error(p, 'Cada día lleva `label` («Hoy», «Lunes») o `date` (AAAA-MM-DD).')
      return []
    }
    const rawSky = pick(d, 'sky', 'cielo', 'weather', 'tiempo', 'condition', 'conditions', 'estado', 'icon')
    if (rawSky === undefined) {
      c.error(key(p, 'sky'), `Falta \`sky\`: ${SKIES.join(', ')}.`)
      return []
    }
    const sky = oneOf(c, rawSky, key(p, 'sky'), SKIES, SKY_ALIASES)
    if (!sky) return []
    const day: WeatherDay = { sky }
    if (label) day.label = label
    if (date) day.date = date
    let high = temperature(c, pick(d, 'high', 'max', 'máx', 'maxima', 'máxima', 'hi', 'tmax', 'temp', 'temperature', 'temperatura'), key(p, 'high'))
    let low = temperature(c, pick(d, 'low', 'min', 'mín', 'minima', 'mínima', 'lo', 'tmin'), key(p, 'low'))
    if (high !== undefined && low !== undefined && low > high) {
      c.fixed(key(p, 'low'), `La mínima (${low}) era mayor que la máxima (${high}): las enseño al revés.`)
      ;[high, low] = [low, high]
    }
    if (high !== undefined) day.high = high
    if (low !== undefined) day.low = low
    const note = text(pick(d, 'note', 'nota', 'detail', 'detalle', 'description', 'descripcion'), 80)
    if (note) day.note = note
    return [day]
  })
  if (!all.length && !erred(c, before)) c.error(at, 'Faltan los días: "days": [{ "label": "Hoy", "sky": "sun", "high": 22, "low": 14 }].')
  if (all.length > LIMITS.weatherDays) c.fixed(at, `Hay ${all.length} días; enseño los ${LIMITS.weatherDays} primeros.`)
  out.days = all.slice(0, LIMITS.weatherDays)
  return out
}

const TRAVEL = ['walk', 'car', 'bus', 'train', 'plane', 'boat', 'bike'] as const
const TRAVEL_ALIASES: Record<string, Travel> = {
  foot: 'walk', onfoot: 'walk', walking: 'walk', hike: 'walk', apie: 'walk', pie: 'walk', andando: 'walk', caminando: 'walk', caminar: 'walk', senderismo: 'walk',
  drive: 'car', driving: 'car', taxi: 'car', cab: 'car', uber: 'car', coche: 'car', auto: 'car', automovil: 'car', carro: 'car',
  coach: 'bus', shuttle: 'bus', autobus: 'bus', guagua: 'bus', lanzadera: 'bus', micro: 'bus',
  rail: 'train', metro: 'train', subway: 'train', tram: 'train', tren: 'train', ave: 'train', cercanias: 'train', tranvia: 'train',
  flight: 'plane', fly: 'plane', air: 'plane', airplane: 'plane', avion: 'plane', vuelo: 'plane',
  ferry: 'boat', ship: 'boat', cruise: 'boat', barco: 'boat', barca: 'boat', ferri: 'boat', crucero: 'boat', lancha: 'boat', velero: 'boat',
  bicycle: 'bike', cycling: 'bike', cycle: 'bike', bici: 'bike', bicicleta: 'bike',
}

function readRoute(c: Checker, o: Obj, path: string): RouteChart {
  const out: RouteChart = { type: 'route', stops: [] }
  readBase(c, o, path, out)
  const at = key(path, 'stops')
  const before = c.issues.length
  const all = list(c, pick(o, 'stops', 'paradas', 'legs', 'etapas', 'steps', 'items', 'points', 'puntos'), at, 'stops').flatMap((s, i): RouteStop[] => {
    const p = key(at, i)
    if (typeof s === 'string') {
      const title = text(s, 80)
      return title ? [{ title }] : []
    }
    if (!isObj(s)) {
      c.error(p, 'Cada parada es { "title": "Madrid", "time"?: "09:40", "by"?: "train", "duration"?: "2 h 30 min" }.')
      return []
    }
    const title = text(pick(s, 'title', 'name', 'label', 'stop', 'parada', 'titulo'), 80)
    if (!title) {
      c.error(key(p, 'title'), 'Falta `title`: el nombre de la parada.')
      return []
    }
    const stop: RouteStop = { title }
    const time = text(pick(s, 'time', 'hora', 'at', 'when', 'cuando', 'salida', 'departure'), 20)
    if (time) stop.time = TIME.test(time) ? time.padStart(5, '0') : time
    const place = text(pick(s, 'place', 'lugar', 'where', 'location', 'address', 'direccion', 'station', 'estacion'), 80)
    if (place) stop.place = place
    const detail = text(pick(s, 'detail', 'detalle', 'note', 'nota', 'description'), 160)
    if (detail) stop.detail = detail
    const rawBy = pick(s, 'by', 'mode', 'via', 'transport', 'transporte', 'medio', 'travel')
    if (rawBy !== undefined) {
      const k = typeof rawBy === 'string' ? fold(rawBy) : ''
      const by = TRAVEL.find((x) => x === k) ?? TRAVEL_ALIASES[k]
      if (by) stop.by = by
      else c.warn(key(p, 'by'), `«${String(rawBy).slice(0, 30)}» no es una forma de ir (${TRAVEL.join(', ')}): ese tramo va sin dibujo.`)
    }
    const rawTakes = pick(s, 'duration', 'duracion', 'duración', 'takes', 'dura')
    // A bare number is minutes.
    const takes = typeof rawTakes === 'number' && Number.isFinite(rawTakes) && rawTakes > 0 ? `${Math.round(rawTakes)} min` : text(rawTakes, 24)
    if (takes) stop.duration = takes
    return [stop]
  })
  if (!erred(c, before)) {
    if (!all.length) c.error(at, 'Faltan las paradas: "stops": [{ "title": "Madrid", "by": "plane", "duration": "2 h 50 min" }, { "title": "Tenerife" }].')
    else if (all.length < 2) c.error(at, 'Un trayecto lleva al menos 2 paradas: de dónde sale y adónde llega.')
  }
  if (all.length > LIMITS.routeStops) c.fixed(at, `Hay ${all.length} paradas; enseño las ${LIMITS.routeStops} primeras.`)
  out.stops = all.slice(0, LIMITS.routeStops)
  const last = out.stops.at(-1)
  if (out.stops.length >= 2 && last && (last.by || last.duration)) {
    c.warn(key(key(at, out.stops.length - 1), 'by'), 'La última parada no va a ninguna otra: su `by` y su `duration` no se dibujan (van en la parada de la que se sale).')
    delete last.by
    delete last.duration
  }
  return out
}

function readSpatial(c: Checker, o: Obj, path: string, type: ChartType): SpatialChart {
  const out: SpatialChart = { type: type as SpatialChart['type'], series: [] }
  readBase(c, o, path, out)
  for (const axis of ['xLabel', 'yLabel', 'zLabel'] as const) {
    const label = text(o[axis], 80)
    if (label) out[axis] = label
  }
  const series = list(c, o.series, key(path, 'series'), 'series')
  if (!series.length || series.length > 8) c.error(key(path, 'series'), 'Incluye entre 1 y 8 series.')
  let count = 0
  out.series = series.slice(0, 9).flatMap((s, i) => {
    const sp = key(key(path, 'series'), i)
    if (!isObj(s)) { c.error(sp, 'Cada serie necesita name y points.'); return [] }
    const raw = list(c, s.points, key(sp, 'points'), 'points')
    if (!raw.length) c.error(sp, 'La serie necesita al menos un punto.')
    count += raw.length
    const points = raw.slice(0, 601).flatMap((p, j) => {
      const pp = key(key(sp, 'points'), j)
      if (!isObj(p)) { c.error(pp, 'Cada punto es {x, y, z, label?}.'); return [] }
      const x = number(c, p.x, key(pp, 'x')), y = number(c, p.y, key(pp, 'y')), z = number(c, p.z, key(pp, 'z'))
      if (x === undefined || y === undefined || z === undefined) { c.error(pp, 'Cada punto necesita x, y y z numéricos y finitos.'); return [] }
      if ([x, y, z].some(n => Math.abs(n) > 1e12)) { c.error(pp, 'Las coordenadas deben estar entre -1e12 y 1e12.'); return [] }
      const label = text(p.label, 80)
      return [{ x, y, z, ...(label ? { label } : {}) }]
    })
    return [{ name: text(s.name, 60) ?? `Serie ${i + 1}`, points }]
  })
  if (count > 600) c.error(path, 'El máximo es 600 puntos en total. Agrega o reduce los datos.')
  if (type === 'bar3d' && count > 120) c.error(path, 'Usa como máximo 120 barras 3D para mantenerlas legibles.')
  if (type === 'line3d' && out.series.some(s => s.points.length < 2)) c.error(path, 'Cada trayectoria necesita al menos dos puntos ordenados.')
  return out
}

// ── Links and pictures ──
//
// Read here only for their shape: which address, which picture, what the agent says of each. The page's title and
// picture, and a picture given by its address, are fetched by the tool afterwards (tools/visual-media.ts).

/** A whole http(s) address, as the URL parser writes it; undefined for anything else. */
export function webAddress(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 2000) return undefined
  try {
    const u = new URL(v.trim())
    return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : undefined
  } catch {
    return undefined
  }
}

const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, '')

/** «What I have in front of me now»: the page of the agent's browser, or the window of the app it is using on the Mac. */
export const SCREEN = 'screen'
export const SCREEN_BROWSER = 'screen:browser'
export const SCREEN_MAC = 'screen:mac'
/** Server-side marker for a local macOS image path: resolved, sanitized and replaced by `img_…` in visual-media.ts. */
export const LOCAL_IMAGE_PREFIX = 'local:'

/** Whether a string looks like a local filesystem path candidate (never a URI scheme, img_ id or control chars). */
function isLocalImageCandidate(ref: string): boolean {
  if (!ref || ref.length > 1000 || /[\u0000-\u001f\u007f]/.test(ref)) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return false
  if (/^img_[a-z0-9]+$/i.test(ref)) return false
  if (ref.split(/[\\/]/).some((seg) => seg === '..')) return false
  return ref.startsWith('/') || ref.startsWith('~/') || ref.startsWith('./') || ref.includes('/') || /\.[a-z0-9]{1,8}$/i.test(ref)
}

/**
 * A picture a visual names: one the conversation has (its id, or «last»), an http(s) address for the tool to fetch,
 * SCREEN / SCREEN_BROWSER / SCREEN_MAC for the tool to picture, or (when `allowLocal`) a safe local path.
 */
function readImage(c: Checker, v: unknown, path: string, allowLocal = false): string | undefined {
  const ref = text(v, 2000)
  if (!ref) return undefined
  const url = webAddress(ref)
  if (url) return url
  if (/^(screen|screenshot|pantalla|captura)$/i.test(ref)) return SCREEN
  if (/^(screen[:_-]?browser|browser|navegador|pantalla[:_-]?navegador|captura[:_-]?navegador)$/i.test(ref)) return SCREEN_BROWSER
  if (/^(screen[:_-]?mac|mac|ventana|pantalla[:_-]?mac|captura[:_-]?mac)$/i.test(ref)) return SCREEN_MAC
  const id = c.images ? c.images.resolve(ref) : /^img_[a-z0-9]+$/.test(ref) ? ref : undefined
  if (id) return id
  if (allowLocal && isLocalImageCandidate(ref)) return `${LOCAL_IMAGE_PREFIX}${ref}`
  c.error(path, `No hay ninguna imagen «${ref.slice(0, 40)}» en esta conversación: usa el id de una de image_generate (img_…), "last", "screen" (lo que tienes delante ahora) o una dirección https://… completa.`)
  return undefined
}

/** Optional reading minutes hint (1…120 integer) on a link card. */
function readMinutesValue(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.round(v)
    return n >= 1 && n <= 120 ? n : undefined
  }
  if (typeof v === 'string') {
    const m = /^\s*(\d{1,3})\s*(?:min(?:utos?|s)?)?\s*$/i.exec(v)
    if (!m) return undefined
    const n = Number(m[1])
    return Number.isInteger(n) && n >= 1 && n <= 120 ? n : undefined
  }
  return undefined
}

/** Up to `LIMITS.linkHighlights` short, deduplicated key points for an article card. */
function readHighlights(c: Checker, v: unknown, path: string): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const seen = new Set<string>()
  const clean: string[] = []
  for (const raw of v) {
    const line = text(raw, LIMITS.linkHighlightChars)
    if (!line) continue
    const k = line.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    clean.push(line)
  }
  if (!clean.length) return undefined
  if (clean.length > LIMITS.linkHighlights) {
    c.fixed(path, `Hay ${clean.length} puntos clave; enseño los ${LIMITS.linkHighlights} primeros.`)
    return clean.slice(0, LIMITS.linkHighlights)
  }
  return clean
}

function readLinks(c: Checker, o: Obj, path: string): LinksChart {
  const out: LinksChart = { type: 'links', items: [] }
  readBase(c, o, path, out)
  const at = key(path, 'items')
  const all = list(c, pick(o, 'items', 'links', 'enlaces', 'urls', 'cards'), at, 'items')
  const raw = all.slice(0, LIMITS.links)
  raw.forEach((x, i) => {
    const item = typeof x === 'string' ? { url: x } : x
    const written = isObj(item) ? pick(item, 'url', 'link', 'href', 'enlace') : undefined
    // «elpais.com/cultura/…» is the address without its scheme.
    const url = webAddress(typeof written === 'string' && /^[\w-]+(\.[\w-]+)+(\/|$)/.test(written.trim()) ? `https://${written.trim()}` : written)
    if (!isObj(item) || !url) return c.error(key(at, i), 'Cada enlace es { "url": "https://…" } con la dirección completa.')
    const card: LinkCard = { url, site: hostOf(url), title: text(pick(item, 'title', 'titulo', 'name'), 140) ?? '' }
    const note = text(pick(item, 'note', 'nota', 'why', 'reason', 'motivo'), 220)
    const detail = text(pick(item, 'detail', 'detalle'), 220)
    const desc = text(pick(item, 'description', 'descripcion', 'descripción', 'summary', 'resumen'), 280)
    if (note) card.note = note
    else if (detail) card.note = detail
    if (desc) card.description = desc
    const price = text(pick(item, 'price', 'precio'), 24)
    if (price) card.price = price
    const rawImg = text(pick(item, 'image', 'imagen', 'photo', 'foto', 'thumbnail'), 2000)
    if (rawImg) {
      const imgUrl = webAddress(rawImg)
      const imgId = imgUrl ? undefined : c.images ? c.images.resolve(rawImg) : /^img_[a-z0-9]+$/.test(rawImg) ? rawImg : undefined
      if (imgUrl) card.image = imgUrl
      else if (imgId) card.image = imgId
      else c.warn(key(key(at, i), 'image'), `Ignoré la imagen «${rawImg.slice(0, 40)}» (usa una URL https://… o un img_… válido); usaré la de la página.`)
    }
    const quote = readQuote(c, pick(item, 'quote', 'cita', 'pasaje', 'excerpt'), key(key(at, i), 'quote'))
    if (quote) card.quote = quote
    const highlights = readHighlights(c, pick(item, 'highlights', 'puntos', 'puntos_clave', 'keyPoints', 'key_points', 'bullets'), key(key(at, i), 'highlights'))
    if (highlights) card.highlights = highlights
    const readMinutes = readMinutesValue(pick(item, 'readMinutes', 'read_minutes', 'minutes', 'minutos'))
    if (readMinutes !== undefined) card.readMinutes = readMinutes
    out.items.push(card)
  })
  if (!raw.length) c.error(at, 'Faltan los enlaces: "items": [{ "url": "https://…" }].')
  if (all.length > LIMITS.links) c.fixed(at, `Hay ${all.length} enlaces; enseño los ${LIMITS.links} primeros.`)
  return out
}

/**
 * A sentence of the page as the agent quotes it, to be checked in the page by the tool (tools/visual-media.ts): one
 * plain line without the quotation marks or the ellipsis around it, cut by a word at `LIMITS.quoteChars`. A shorter
 * one than `LIMITS.quoteMin` is not shown.
 */
function readQuote(c: Checker, v: unknown, path: string): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = bareQuote(v.slice(0, LIMITS.quoteChars * 4).normalize('NFC').replace(NOT_WORDS, ' ').replace(/\s+/g, ' ').trim())
  if (!s) return undefined
  if (s.length < LIMITS.quoteMin) {
    c.warn(path, `Una cita de menos de ${LIMITS.quoteMin} caracteres no se enseña.`)
    return undefined
  }
  if (s.length <= LIMITS.quoteChars) return s
  const cut = s.slice(0, LIMITS.quoteChars)
  const space = cut.lastIndexOf(' ')
  const kept = (space > LIMITS.quoteChars / 2 ? cut.slice(0, space) : cut).trimEnd()
  c.fixed(path, `La cita pasaba de ${LIMITS.quoteChars} caracteres: enseño sus primeros ${kept.length}.`)
  return kept
}

/**
 * The link cards of a visual as it is kept (a tool message's meta.visual, whatever it holds), in the order the tool
 * numbers them (tools/visual-media.ts numberLinks): each links piece of a board, or of a deck's slides.
 */
export function linkCardsOf(visual: unknown): LinkCard[] {
  if (!isObj(visual)) return []
  const deck = isObj(visual.deck) ? visual.deck : undefined
  if (visual.kind === 'board' && Array.isArray(visual.charts)) {
    return visual.charts.flatMap((p) => (isObj(p) && p.type === 'links' && Array.isArray(p.items) ? (p.items.filter((i) => isObj(i) && typeof i.url === 'string') as unknown as LinkCard[]) : []))
  }
  if (visual.kind === 'deck' && Array.isArray(deck?.slides)) {
    return deck.slides.flatMap((s) => {
      if (!isObj(s)) return []
      const items = s.layout === 'links' && Array.isArray(s.items) ? s.items : isObj(s.chart) && s.chart.type === 'links' && Array.isArray(s.chart.items) ? s.chart.items : []
      return items.filter((i) => isObj(i) && typeof i.url === 'string') as unknown as LinkCard[]
    })
  }
  return []
}

/** The highest number a card may have in its visual. */
export const LINK_REF_MAX = 63

/**
 * The card a visual numbered `ref` (her reader and her references name a card so), with an address that is still a
 * whole http(s) one; undefined when there is none.
 */
export function linkByRef(visual: unknown, ref: number): LinkCard | undefined {
  if (!Number.isInteger(ref) || ref < 0 || ref > LINK_REF_MAX) return undefined
  return linkCardsOf(visual).find((card) => card.ref === ref && webAddress(card.url) === card.url && typeof card.site === 'string' && typeof card.title === 'string')
}

/**
 * A visual as it is kept, without the pictures `gone` names (their files left media/): a gallery loses them, a card or a
 * slide goes without its picture, and what has nothing left to show goes too (a gallery with no picture, a slide that
 * was only one). Undefined when nothing of the visual is left. The visual passed is not changed.
 */
export function withoutPictures(visual: VisualPayload, gone: ReadonlySet<string>): VisualPayload | undefined {
  const bare = <T extends { image?: string }>(o: T): T => {
    if (o.image === undefined || !gone.has(o.image)) return o
    const { image: _, ...rest } = o
    return rest as T
  }
  const chartWithout = (chart: Chart): Chart | undefined => {
    if (chart.type === 'gallery') {
      const images = chart.images.filter((g) => !gone.has(g.image))
      return images.length ? { ...chart, images } : undefined
    }
    if (chart.type === 'links') return { ...chart, items: chart.items.map(bare) }
    if (chart.type === 'facts') return bare(chart)
    if (chart.type === 'files') return { ...chart, items: chart.items.map((f) => (f.poster !== undefined && gone.has(f.poster) ? (({ poster: _, ...rest }) => rest)(bare(f)) : bare(f))) }
    return chart
  }
  const slideWithout = (slide: Slide): Slide | undefined => {
    switch (slide.layout) {
      case 'gallery': {
        const images = slide.images.filter((g) => !gone.has(g.image))
        return images.length ? { ...slide, images } : undefined
      }
      case 'links':
        return { ...slide, items: slide.items.map(bare) }
      case 'image':
        return gone.has(slide.image) ? undefined : slide
      case 'title':
      case 'bullets':
        return bare(slide)
      case 'chart':
      case 'table':
      case 'timeline':
      case 'comparison': {
        const chart = chartWithout(slide.chart)
        return chart ? { ...slide, chart } : undefined
      }
      case 'split': {
        if ('image' in slide) return gone.has(slide.image) ? { ...slide, image: '' } : slide
        const chart = chartWithout(slide.chart)
        return chart ? { ...slide, chart } : undefined
      }
      default:
        return slide
    }
  }
  if (visual.kind === 'board') {
    const charts = visual.charts.flatMap((c) => chartWithout(c) ?? [])
    return charts.length ? { ...visual, charts } : undefined
  }
  const slides = visual.deck.slides.flatMap((s) => slideWithout(s) ?? [])
  return slides.length ? { ...visual, deck: { ...visual.deck, slides } } : undefined
}

const GALLERY_MODES: Record<string, GalleryMode> = {
  resource: 'resource',
  recurso: 'resource',
  default: 'resource',
  image: 'resource',
  imagen: 'resource',
  proof: 'proof',
  prueba: 'proof',
  pasos: 'proof',
  steps: 'proof',
  evidencia: 'proof',
  proceso: 'proof',
  walkthrough: 'proof',
  compare: 'compare',
  comparar: 'compare',
  comparativa: 'compare',
  antesdespues: 'compare',
  beforeafter: 'compare',
  diff: 'compare',
}

function readGalleryMode(c: Checker, v: unknown, path: string): GalleryMode | undefined {
  const raw = text(v, 40)
  if (!raw) return undefined
  const mode = GALLERY_MODES[fold(raw)]
  if (!mode) {
    c.warn(path, `El modo «${raw}» no existe; uso "resource". Los modos válidos son resource, proof y compare.`)
    return 'resource'
  }
  return mode
}

function readGallery(c: Checker, o: Obj, path: string, opts: { defaultMode?: GalleryMode } = {}): GalleryChart {
  const out: GalleryChart = { type: 'gallery', images: [] }
  readBase(c, o, path, out)
  const mode = readGalleryMode(c, pick(o, 'mode', 'modo'), key(path, 'mode')) ?? opts.defaultMode
  if (mode) out.mode = mode
  const at = key(path, 'images')
  const all = list(c, pick(o, 'images', 'imagenes', 'items', 'photos', 'fotos'), at, 'images')
  const raw = all.slice(0, LIMITS.gallery)
  raw.forEach((x, i) => {
    const item = typeof x === 'string' ? { image: x } : x
    const rawPath = isObj(item) ? text(pick(item, 'path', 'ruta', 'file', 'archivo'), 1000) : undefined
    const ref = isObj(item) ? text(pick(item, 'image', 'img', 'id', 'url', 'src'), 2000) : undefined
    if (!isObj(item) || (!ref && !rawPath)) {
      return c.error(key(at, i), 'Cada imagen es { "image": "img_…" | "last" | "screen" | "screen:browser" | "screen:mac" | "https://…" | ruta local, "label"?: "…", "caption"?: "…", "detail"?: "…" }.')
    }
    let image: string | undefined
    if (ref) {
      image = readImage(c, ref, key(key(at, i), 'image'), true)
    } else if (rawPath) {
      if (isLocalImageCandidate(rawPath)) image = `${LOCAL_IMAGE_PREFIX}${rawPath}`
      else c.error(key(key(at, i), 'path'), `La ruta «${rawPath.slice(0, 40)}» no es una ruta local válida.`)
    }
    if (!image) return
    const picture: GalleryImage = { image }
    const label = text(pick(item, 'label', 'etiqueta', 'step', 'paso', 'tag', 'badge'), LIMITS.galleryLabelChars)
    if (label) picture.label = label
    const caption = text(pick(item, 'caption', 'pie', 'title', 'titulo'), 160)
    if (caption) picture.caption = caption
    const detail = text(pick(item, 'detail', 'detalle', 'explanation', 'explicacion', 'note', 'nota', 'description'), LIMITS.galleryDetailChars)
    if (detail) picture.detail = detail
    out.images.push(picture)
  })
  if (!raw.length) c.error(at, 'Faltan las imágenes: "images": [{ "image": "img_…" }].')
  if (all.length > LIMITS.gallery) c.fixed(at, `Hay ${all.length} imágenes; enseño las ${LIMITS.gallery} primeras.`)
  if (out.mode === 'compare') {
    if (raw.length < 2) c.error(at, 'El modo "compare" necesita 2 imágenes (antes y después).')
    else if (out.images.length > 2) {
      c.fixed(at, 'El modo "compare" muestra 2 imágenes lado a lado: enseño las 2 primeras.')
      out.images = out.images.slice(0, 2)
    }
  }
  return out
}

/** Read only for their shape: where each file is and the name it goes under. The tool reads and keeps them afterwards. */
function readFiles(c: Checker, o: Obj, path: string): FilesChart {
  const out: FilesChart = { type: 'files', items: [] }
  readBase(c, o, path, out)
  const at = key(path, 'items')
  const all = list(c, pick(o, 'items', 'files', 'archivos', 'paths'), at, 'items')
  const raw = all.slice(0, LIMITS.files)
  raw.forEach((x, i) => {
    const item = typeof x === 'string' ? { path: x } : x
    const where = isObj(item) ? text(pick(item, 'path', 'ruta', 'file', 'archivo'), 1000) : undefined
    if (!isObj(item) || !where) return c.error(key(at, i), 'Cada archivo es { "path": "ruta del archivo", "name"?: "nombre con el que se lo enseñas" }.')
    out.items.push({ path: where, name: text(pick(item, 'name', 'nombre', 'title'), 120) ?? '', mime: '', size: 0 })
  })
  if (!raw.length) c.error(at, 'Faltan los archivos: "items": [{ "path": "…" }].')
  if (all.length > LIMITS.files) c.fixed(at, `Hay ${all.length} archivos; enseño los ${LIMITS.files} primeros.`)
  return out
}

const READERS: Record<ChartType, Reader> = {
  bar: readBar,
  line: readLine,
  area: readLine,
  combo: readCombo,
  pie: readPie,
  donut: readPie,
  scatter3d: readSpatial,
  bar3d: readSpatial,
  line3d: readSpatial,
  scatter: readScatter,
  bubble: readScatter,
  histogram: readHistogram,
  heatmap: readHeatmap,
  funnel: readFunnel,
  waterfall: readWaterfall,
  flow: readFlow,
  radar: readRadar,
  gauge: readGauge,
  progress: readProgress,
  kpi: readKpi,
  table: readTable,
  timeline: readTimeline,
  comparison: readComparison,
  steps: readSteps,
  calendar: readCalendar,
  tree: readTree,
  quadrant: readQuadrant,
  diagram: readDiagram,
  facts: readFacts,
  weather: readWeather,
  route: readRoute,
  links: readLinks,
  gallery: (c, o, path) => readGallery(c, o, path),
  files: readFiles,
}

// ── Slides ──

const LAYOUTS: SlideLayout[] = ['title', 'section', 'bullets', 'columns', 'image', 'quote', 'metric', 'chart', 'table', 'timeline', 'comparison', 'agenda', 'closing', 'choice', 'split', 'cards', 'steps', 'versus', 'callout', 'gallery', 'links']
const LAYOUT_ALIASES: Record<string, SlideLayout> = {
  pregunta: 'choice', question: 'choice', opciones: 'choice', options: 'choice', quiz: 'choice', elegir: 'choice', decision: 'choice',
  cover: 'title', portada: 'title', titulo: 'title', titleslide: 'title', intro: 'title',
  divider: 'section', seccion: 'section', separator: 'section', chapter: 'section', capitulo: 'section',
  content: 'bullets', list: 'bullets', lista: 'bullets', puntos: 'bullets', text: 'bullets', texto: 'bullets', vinetas: 'bullets',
  twocolumns: 'columns', twocolumn: 'columns', twocol: 'columns', doscolumnas: 'columns', columnas: 'columns',
  dividida: 'split', doslados: 'split', panel: 'split', revista: 'split', magazine: 'split',
  tarjetas: 'cards', fichas: 'cards', grid: 'cards', rejilla: 'cards',
  pasos: 'steps', checklist: 'steps', tareas: 'steps', proceso: 'steps', track: 'steps',
  vs: 'versus', beforeafter: 'versus', antesdespues: 'versus', ab: 'versus',
  tesis: 'callout', thesis: 'callout', summary: 'callout', resumen: 'callout', alerta: 'callout', alert: 'callout', insight: 'callout', destacado: 'callout', clave: 'callout',
  galeria: 'gallery', photos: 'gallery', fotos: 'gallery', images: 'gallery', imagenes: 'gallery',
  enlaces: 'links', sources: 'links', fuentes: 'links', articles: 'links', articulos: 'links', recursos: 'links',
  picture: 'image', photo: 'image', imagen: 'image', foto: 'image',
  cita: 'quote', testimonial: 'quote',
  bignumber: 'metric', number: 'metric', numero: 'metric', metrics: 'metric', kpi: 'metric', kpis: 'metric', stat: 'metric', stats: 'metric', cifra: 'metric', cifras: 'metric',
  graph: 'chart', grafica: 'chart', grafico: 'chart', tabla: 'table', lineadetiempo: 'timeline', roadmap: 'timeline', cronologia: 'timeline',
  compare: 'comparison', comparacion: 'comparison', proscons: 'comparison',
  toc: 'agenda', indice: 'agenda', contents: 'agenda', contenido: 'agenda', orden: 'agenda',
  end: 'closing', thanks: 'closing', gracias: 'closing', cierre: 'closing', conclusion: 'closing', final: 'closing', outro: 'closing', nextsteps: 'closing',
}

function readBullets(c: Checker, v: unknown, path: string, max: number = LIMITS.bullets): Bullet[] {
  const out = list(c, v, path, 'bullets').flatMap((b, i) => {
    const p = key(path, i)
    if (typeof b === 'string' || typeof b === 'number') {
      const t = text(b, 240)
      return t ? [{ text: t }] : []
    }
    if (!isObj(b)) {
      c.error(p, 'Cada punto es un texto o { "text": "...", "sub": ["..."] }.')
      return []
    }
    const t = text(pick(b, 'text', 'title', 'label', 'point'), 240)
    if (!t) return []
    const bullet: Bullet = { text: t }
    const detail = text(pick(b, 'detail', 'description'), 200)
    const sub = strings(c, pick(b, 'sub', 'children', 'subpoints', 'items'), key(p, 'sub'), 'sub', 200)
    if (detail) sub.unshift(detail)
    if (sub.length) bullet.sub = sub.slice(0, 4)
    return [bullet]
  })
  if (out.length > max + 4) c.error(path, `Hay ${out.length} puntos; el máximo por diapositiva es ${max}. Divide en dos diapositivas.`)
  else if (out.length > max) c.warn(path, `${out.length} puntos en una diapositiva son muchos (se recomiendan ${max} o menos).`)
  return out
}

function readColumn(c: Checker, v: unknown, path: string): SlideColumn {
  if (Array.isArray(v)) return { bullets: readBullets(c, v, path) }
  if (typeof v === 'string') return { text: longText(v, 500), bullets: [] }
  if (!isObj(v)) {
    c.error(path, 'Cada columna es { "heading": "...", "bullets": [...] } o { "heading": "...", "text": "..." }.')
    return { bullets: [] }
  }
  const col: SlideColumn = { bullets: readBullets(c, pick(v, 'bullets', 'points', 'items', 'list'), key(path, 'bullets')) }
  const heading = text(pick(v, 'heading', 'title', 'label', 'name'), 80)
  if (heading) col.heading = heading
  const t = longText(pick(v, 'text', 'body', 'content'), 500)
  if (t) col.text = t
  if (!col.text && !col.bullets.length) c.error(path, 'La columna está vacía: pon `text` o `bullets`.')
  return col
}

export interface ImageCheck {
  /** Resolves "last" / an id to an image the conversation has, or undefined. */
  resolve(ref: string): string | undefined
}

const NOTE_KEYS = ['notes', 'notas', 'speakerNotes', 'speaker_notes'] as const

/** The speaker's notes: what is said over the slide, seen only when the deck is presented; a list reads as lines. */
function readNotes(c: Checker, o: Obj, path: string, into: SlideBase) {
  let raw = pick(o, ...NOTE_KEYS)
  if (Array.isArray(raw)) raw = raw.filter((x) => typeof x === 'string' || typeof x === 'number').join('\n')
  const whole = longText(raw, Infinity)
  if (!whole) return
  into.notes = longText(whole, LIMITS.notes)
  if (whole.length > LIMITS.notes) c.warn(key(path, 'notes'), `Las notas pasan de ${LIMITS.notes} caracteres; las corté.`)
}

function readSlideMetrics(c: Checker, rawMetrics: unknown, path: string, owner: Obj, max: number = LIMITS.metrics): SlideMetric[] {
  const outer = c.proof
  c.proof = proofOf(rawMetrics)
  const rawList = list(c, rawMetrics, path, 'metrics')
  const metrics = c.group(rawList, () =>
    rawList.flatMap((m, i) => {
      const p = key(path, i)
      if (!isObj(m)) {
        c.error(p, 'Cada cifra es { "value": 42, "label": "..." }.')
        return []
      }
      const value = readKpiValue(c, pick(m, 'value', 'number', 'valor'), key(p, 'value'))
      const label = text(pick(m, 'label', 'caption', 'name', 'description'), 80)
      if (value === undefined) return []
      const metric: SlideMetric = { value, label: label ?? '' }
      if (!label) c.warn(key(p, 'label'), 'Una cifra sin `label` no dice qué mide.')
      readFormat(c, m === owner ? { format: owner.format, currency: owner.currency, unit: owner.unit, decimals: owner.decimals } : m, p, metric)
      readDelta(c, m, p, metric)
      const trend = readTrend(c, m, p)
      if (trend) metric.trend = trend
      return [metric]
    }),
  )
  c.proof = outer
  if (metrics.length > max) c.error(path, `Máximo ${max} cifras por diapositiva.`)
  return metrics
}

function readVersusSide(c: Checker, v: unknown, path: string): VersusSide {
  if (typeof v === 'string') {
    const heading = text(v, 80) ?? ''
    if (!heading) c.error(path, 'Cada lado necesita `heading` y `text`, `bullets` o `metric`.')
    return { heading }
  }
  if (!isObj(v)) {
    c.error(path, 'Cada lado es { "heading": "...", "bullets": [...] } o { "heading": "...", "text": "..." }.')
    return { heading: '' }
  }
  const heading = text(pick(v, 'heading', 'title', 'name', 'label', 'titulo'), 80)
  if (!heading) c.error(key(path, 'heading'), 'Falta `heading`.')
  const side: VersusSide = { heading: heading ?? '' }
  const badge = text(pick(v, 'badge', 'tag', 'etiqueta'), 28)
  if (badge) side.badge = badge
  const rawMetric = pick(v, 'metric', 'value', 'figure', 'cifra')
  const metric = rawMetric !== undefined ? text(rawMetric, 36) : undefined
  if (metric) side.metric = metric
  const body = longText(pick(v, 'text', 'body', 'description', 'content', 'texto'), 400)
  if (body) side.text = body
  const rawBullets = pick(v, 'bullets', 'points', 'items', 'list', 'puntos')
  if (rawBullets !== undefined) {
    const bullets = readBullets(c, rawBullets, key(path, 'bullets'), 6)
    if (bullets.length) side.bullets = bullets
  }
  if (bool(pick(v, 'highlight', 'recommended', 'winner', 'destacado', 'recomendado'))) side.highlight = true
  if (!side.text && !side.bullets?.length && !side.metric) c.error(path, 'Cada lado necesita `text`, `bullets` o `metric`.')
  return side
}

function readSlide(c: Checker, raw: unknown, path: string, index: number): Slide | undefined {
  raw = unstring(raw)
  if (!isObj(raw)) {
    c.error(path, 'Cada diapositiva es un objeto con `layout`.')
    return undefined
  }
  const o = raw
  let layoutRaw = pick(o, 'layout', 'type', 'kind', 'diseño', 'diseno')
  // Infer a missing (or empty) layout from the content.
  if (layoutRaw === undefined || layoutRaw === '') {
    layoutRaw = o.chart ? 'chart' : o.quote ? 'quote' : o.image ? 'image' : o.metrics || o.value !== undefined ? 'metric' : o.left || o.right ? 'columns' : o.bullets || o.points ? 'bullets' : index === 0 ? 'title' : 'bullets'
  }
  // A chart type as the layout ({ "layout": "steps", "items": [...] }) is a chart slide of that type. What belongs to
  // the slide (its title, its takeaway, the speaker's notes) stays on the slide.
  const asChart = typeof layoutRaw === 'string' && !LAYOUTS.some((l) => fold(l) === fold(layoutRaw as string)) && !LAYOUT_ALIASES[fold(layoutRaw)] ? typeAlias(layoutRaw) : undefined
  if (asChart && !isObj(o.chart)) {
    const { layout: _l, title: _t, subtitle: _s, takeaway: _k, ...inline } = o
    for (const k of NOTE_KEYS) delete inline[k]
    return readSlide(c, { layout: 'chart', title: o.title, subtitle: o.subtitle, takeaway: o.takeaway, notes: pick(o, ...NOTE_KEYS), chart: { ...inline, type: layoutRaw } }, path, index)
  }
  const layout = oneOf(c, asChart ? 'chart' : layoutRaw, key(path, 'layout'), LAYOUTS, LAYOUT_ALIASES, undefined)
  if (!layout) return undefined
  const title = text(pick(o, 'title', 'titulo', 'heading'), 160)
  const subtitle = text(pick(o, 'subtitle', 'subtitulo', 'subheading'), 240)
  const base: SlideBase = {}
  if (title) base.title = title
  if (subtitle) base.subtitle = subtitle
  readNotes(c, o, path, base)
  if (title && title.length > 90) c.warn(key(path, 'title'), 'Título largo: en una diapositiva funciona mejor en menos de 60 caracteres.')
  const needTitle = (): string => {
    if (!title) c.error(key(path, 'title'), `El diseño \`${layout}\` necesita \`title\`.`)
    return title ?? ''
  }
  /** The slide's own picture, on the layouts that take one. */
  const pictureRef = pick(o, 'image', 'img', 'imageId', 'src', 'imagen', 'foto', 'path', 'ruta')
  const picture = () => readImage(c, pictureRef, key(path, 'image'), true)
  switch (layout) {
    case 'title': {
      const s = { ...base, layout, title: needTitle() } as Extract<Slide, { layout: 'title' }>
      const kicker = text(pick(o, 'kicker', 'eyebrow', 'overline', 'tag'), 60)
      if (kicker) s.kicker = kicker
      const byline = text(pick(o, 'byline', 'author', 'date', 'autor', 'fecha'), 80)
      if (byline) s.byline = byline
      const image = picture()
      if (image) s.image = image
      return s
    }
    case 'section': {
      const s = { ...base, layout, title: needTitle() } as Extract<Slide, { layout: 'section' }>
      const number = label(pick(o, 'number', 'numero', 'index'), 14)
      if (number) s.number = number
      return s
    }
    case 'bullets': {
      const s = { ...base, layout, title: needTitle(), bullets: readBullets(c, pick(o, 'bullets', 'points', 'items', 'content', 'puntos'), key(path, 'bullets')) } as Extract<Slide, { layout: 'bullets' }>
      if (!s.bullets.length) c.error(key(path, 'bullets'), 'Faltan los puntos (`bullets`).')
      const image = picture()
      if (image) s.image = image
      const words = s.bullets.map((b) => `${b.text} ${(b.sub ?? []).join(' ')}`).join(' ').split(/\s+/).length
      if (words > 90) c.warn(path, `Diapositiva con ${words} palabras: deja las ideas clave o divídela en dos.`)
      return s
    }
    case 'columns': {
      const left = pick(o, 'left', 'izquierda', 'a', 'column1')
      const right = pick(o, 'right', 'derecha', 'b', 'column2')
      if (left === undefined || right === undefined) c.error(path, 'El diseño `columns` necesita `left` y `right`.')
      return { ...base, layout, title: needTitle(), left: readColumn(c, left ?? [], key(path, 'left')), right: readColumn(c, right ?? [], key(path, 'right')) }
    }
    case 'choice': {
      const raw = unstring(pick(o, 'options', 'opciones', 'choices'))
      const list = Array.isArray(raw) ? raw : []
      const options = list
        .map((x): ChoiceOption => {
          if (typeof x === 'string') return { label: text(x, 80) ?? '' }
          if (!isObj(x)) return { label: '' }
          const opt: ChoiceOption = { label: text(pick(x, 'label', 'etiqueta', 'text', 'title'), 80) ?? '' }
          const detail = text(pick(x, 'detail', 'detalle', 'subtitle'), 120)
          if (detail) opt.detail = detail
          if (bool(pick(x, 'recommended', 'recomendada', 'recomendado'))) opt.recommended = true
          const then = longText(pick(x, 'entonces', 'then', 'action', 'accion'), 1000)
          if (then) opt.then = then
          return opt
        })
        .filter((x) => x.label)
      if (options.length < 2 || options.length > 4) c.error(key(path, 'options'), 'Una diapositiva `choice` necesita de 2 a 4 opciones (texto o {label, detail?, recommended?, entonces?}).')
      if (options.filter((x) => x.recommended).length > 1) c.warn(key(path, 'options'), 'Más de una opción recomendada: marca solo una.')
      const withThen = options.filter((x) => x.then).length
      if (withThen && withThen < options.length) c.error(key(path, 'options'), `Solo ${withThen} de ${options.length} opciones tienen \`entonces\`: para que tocar una te responda, cada opción dice qué harás si la elige.`)
      const s = { ...base, layout, title: needTitle(), options: options.slice(0, 4) } as Extract<Slide, { layout: 'choice' }>
      const ask = text(pick(o, 'ask', 'askId', 'pregunta_id', 'ask_id'), 40)
      if (ask) s.ask = ask
      if (ask && withThen) c.warn(key(path, 'ask'), 'Con `ask` las opciones son las de esa pregunta: sobra el `entonces` de cada opción (se ignora).')
      const asunto = text(pick(o, 'asunto', 'subject'), 60)
      if (asunto) s.asunto = asunto
      return s
    }
    case 'image': {
      const image = picture()
      if (pictureRef === undefined) c.error(key(path, 'image'), 'Falta `image`: el id de una imagen de esta conversación (img_…), "last" o una dirección https://…')
      const s = { ...base, layout, image: image ?? '', bullets: readBullets(c, pick(o, 'bullets', 'points'), key(path, 'bullets'), 5), fit: oneOf(c, pick(o, 'fit'), key(path, 'fit'), ['cover', 'contain'] as const, { fill: 'cover', full: 'cover', fit: 'contain' }, 'cover') ?? 'cover' } as Extract<Slide, { layout: 'image' }>
      const caption = text(pick(o, 'caption', 'pie', 'credit'), 160)
      if (caption) s.caption = caption
      return s
    }
    case 'quote': {
      const quote = text(pick(o, 'quote', 'text', 'cita'), 400)
      if (!quote) c.error(key(path, 'quote'), 'Falta `quote`.')
      const s = { ...base, layout, quote: quote ?? '' } as Extract<Slide, { layout: 'quote' }>
      const author = text(pick(o, 'author', 'autor', 'by', 'source'), 80)
      if (author) s.author = author
      const role = text(pick(o, 'role', 'cargo', 'context'), 80)
      if (role) s.role = role
      if (quote && quote.length > 220) c.warn(key(path, 'quote'), 'Cita larga: en una diapositiva funciona mejor por debajo de 200 caracteres.')
      return s
    }
    case 'metric': {
      let rawMetrics = pick(o, 'metrics', 'items', 'numbers', 'stats', 'kpis')
      if (rawMetrics === undefined && pick(o, 'value') !== undefined) rawMetrics = [o]
      const metrics = readSlideMetrics(c, rawMetrics, key(path, 'metrics'), o, LIMITS.metrics)
      if (!metrics.length) c.error(key(path, 'metrics'), 'Faltan las cifras: "metrics": [{ "value": 1250000, "label": "usuarios", "format": "compact" }].')
      const s = { ...base, layout, metrics } as Extract<Slide, { layout: 'metric' }>
      const caption = text(pick(o, 'caption', 'source', 'note'), 200)
      if (caption) s.caption = caption
      return s
    }
    case 'chart':
    case 'table':
    case 'timeline':
    case 'comparison': {
      let rawChart = unstring(pick(o, 'chart', 'grafica', layout === 'chart' ? 'graph' : layout))
      if (!isObj(rawChart) && layout !== 'chart') {
        // The content inline on the slide: { "layout": "timeline", "title": "...", "events": [...] }.
        const { layout: _l, title: _t, subtitle: _s, takeaway: _k, ...inline } = o
        for (const k of NOTE_KEYS) delete inline[k]
        rawChart = { ...inline, type: layout }
      } else if (isObj(rawChart) && layout !== 'chart' && rawChart.type === undefined) rawChart = { ...rawChart, type: layout }
      if (!isObj(rawChart)) {
        c.error(key(path, 'chart'), 'Falta `chart`: { "type": "bar", "labels": [...], "series": [...] } (cualquier gráfica de show_chart).')
        return undefined
      }
      const chart = readChart(c, rawChart, key(path, 'chart'))
      if (!chart) return undefined
      if (layout !== 'chart' && chart.type !== layout) c.warn(key(path, 'chart'), `El diseño \`${layout}\` lleva una gráfica de tipo ${layout}; muestro «${chart.type}» igualmente.`)
      if (chart.type === 'kpi' && chart.items.length > 4) c.warn(key(path, 'chart'), 'Más de 4 tarjetas en una diapositiva quedan pequeñas.')
      const s = { ...base, layout, chart } as Extract<Slide, { chart: Chart }>
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion', 'message', 'mensaje'), 200)
      if (takeaway) s.takeaway = takeaway
      return s
    }
    case 'agenda': {
      const items = strings(c, pick(o, 'items', 'bullets', 'sections', 'puntos'), key(path, 'items'), 'items', 100)
      if (!items.length) c.error(key(path, 'items'), 'Faltan los puntos de la agenda (`items`).')
      if (items.length > LIMITS.agenda) c.error(key(path, 'items'), `Máximo ${LIMITS.agenda} puntos en una agenda.`)
      const s = { ...base, layout, items } as Extract<Slide, { layout: 'agenda' }>
      const current = toNumber(pick(o, 'current', 'active', 'actual'))
      if (current !== undefined) s.current = Math.max(0, Math.min(items.length - 1, Math.round(current)))
      return s
    }
    case 'closing': {
      const s = { ...base, layout, title: title ?? 'Gracias', bullets: readBullets(c, pick(o, 'bullets', 'nextSteps', 'points', 'items'), key(path, 'bullets'), 5) } as Extract<Slide, { layout: 'closing' }>
      const contact = text(pick(o, 'contact', 'contacto', 'cta', 'link'), 120)
      if (contact) s.contact = contact
      return s
    }
    case 'split': {
      // Backwards compatibility: old `split` with left/right columns and no visual maps cleanly to `columns`.
      if (o.chart === undefined && pictureRef === undefined && (o.left !== undefined || o.right !== undefined)) {
        return readSlide(c, { ...o, layout: 'columns' }, path, index)
      }
      const title0 = needTitle()
      const rawSide = pick(o, 'side', 'mediaSide', 'lado', 'position')
      const side = rawSide !== undefined ? oneOf(c, rawSide, key(path, 'side'), ['left', 'right'] as const, { izquierda: 'left', izq: 'left', derecha: 'right', der: 'right' }, 'right') : undefined
      const rawChart = unstring(pick(o, 'chart', 'grafica', 'graph'))
      let chart: Chart | undefined
      let image: string | undefined
      if (isObj(rawChart)) chart = readChart(c, rawChart, key(path, 'chart'))
      else if (pictureRef !== undefined) image = picture()
      if (!chart && !image && rawChart === undefined && pictureRef === undefined) {
        c.error(path, 'El diseño `split` necesita `chart` (una gráfica) o `image` (una foto).')
      }
      const bodyText = longText(pick(o, 'text', 'body', 'content', 'texto'), 600)
      const rawBullets = pick(o, 'bullets', 'points', 'puntos')
      const bullets = rawBullets !== undefined ? readBullets(c, rawBullets, key(path, 'bullets'), 6) : []
      const rawMetrics = pick(o, 'metrics', 'kpis', 'stats')
      const metrics = rawMetrics !== undefined ? readSlideMetrics(c, rawMetrics, key(path, 'metrics'), o, 4) : []
      const caption = text(pick(o, 'caption', 'pie', 'credit'), 160)
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion', 'message', 'mensaje'), 200)
      const extra = {
        ...(side ? { side } : {}),
        ...(bodyText ? { text: bodyText } : {}),
        ...(bullets.length ? { bullets } : {}),
        ...(metrics.length ? { metrics } : {}),
        ...(caption ? { caption } : {}),
        ...(takeaway ? { takeaway } : {}),
      }
      if (chart) return { ...base, layout, title: title0, chart, ...extra }
      return { ...base, layout, title: title0, image: image ?? '', ...extra }
    }
    case 'cards': {
      const at = key(path, 'items')
      const rawItems = list(c, pick(o, 'items', 'cards', 'tarjetas', 'fichas', 'data'), at, 'items')
      const items: SlideCard[] = rawItems.flatMap((it, i) => {
        const p = key(at, i)
        if (typeof it === 'string') {
          const t0 = text(it, 80)
          return t0 ? [{ title: t0 }] : []
        }
        if (!isObj(it)) {
          c.error(p, 'Cada tarjeta es { "title": "...", "detail"?: "...", "value"?: "..." }.')
          return []
        }
        const cardTitle = text(pick(it, 'title', 'label', 'name', 'heading', 'titulo'), 80)
        if (!cardTitle) {
          c.error(key(p, 'title'), 'Falta `title`.')
          return []
        }
        const card: SlideCard = { title: cardTitle }
        const cardSub = text(pick(it, 'subtitle', 'subtitulo'), 100)
        if (cardSub) card.subtitle = cardSub
        const rawVal = pick(it, 'value', 'valor', 'metric', 'cifra')
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) card.value = rawVal
        else if (rawVal !== undefined) {
          const sv = text(rawVal, 32)
          if (sv) card.value = sv
        }
        const badge = text(pick(it, 'badge', 'tag', 'etiqueta', 'kicker'), 28)
        if (badge) card.badge = badge
        const detail = longText(pick(it, 'detail', 'description', 'text', 'body', 'detalle'), 220)
        if (detail) card.detail = detail
        const rawTone = pick(it, 'tone', 'color', 'status')
        if (rawTone !== undefined) {
          const tn = tone(c, rawTone, key(p, 'tone'))
          if (tn && tn !== 'neutral') card.tone = tn
        }
        const rawBullets = pick(it, 'bullets', 'points', 'puntos')
        if (rawBullets !== undefined) {
          const b = strings(c, rawBullets, key(p, 'bullets'), 'bullets', 120).slice(0, 4)
          if (b.length) card.bullets = b
        }
        return [card]
      })
      if (items.length < 2) c.error(at, 'Una diapositiva `cards` necesita entre 2 y 6 tarjetas (`items`).')
      if (items.length > LIMITS.slideCards) c.fixed(at, `Hay ${items.length} tarjetas; enseño las ${LIMITS.slideCards} primeras (el máximo por diapositiva).`)
      const s = { ...base, layout, items: items.slice(0, LIMITS.slideCards) } as Extract<Slide, { layout: 'cards' }>
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion'), 200)
      if (takeaway) s.takeaway = takeaway
      return s
    }
    case 'steps': {
      const style = oneOf(c, pick(o, 'style', 'mode', 'variant'), key(path, 'style'), ['numbered', 'checklist', 'track'] as const, {
        steps: 'numbered', ordered: 'numbered', pasos: 'numbered',
        check: 'checklist', checkbox: 'checklist', todo: 'checklist', lista: 'checklist',
        milestones: 'track', hitos: 'track', ruta: 'track', camino: 'track', horizontal: 'track',
      }, 'numbered') ?? 'numbered'
      const at = key(path, 'items')
      const items: StepItem[] = list(c, pick(o, 'items', 'steps', 'tasks', 'pasos', 'tareas'), at, 'items').flatMap((st, i) => {
        const p = key(at, i)
        if (typeof st === 'string') {
          const t0 = text(st, 160)
          return t0 ? [{ title: t0 }] : []
        }
        if (!isObj(st)) {
          c.error(p, 'Cada paso es un texto o { "title": "...", "detail"?: "...", "status"?: "done" }.')
          return []
        }
        const stTitle = text(pick(st, 'title', 'label', 'name', 'text', 'task'), 160)
        if (!stTitle) {
          c.error(key(p, 'title'), 'Falta `title`.')
          return []
        }
        const item: StepItem = { title: stTitle }
        const detail = longText(pick(st, 'detail', 'description', 'detalle', 'note'), 300)
        if (detail) item.detail = detail
        const rawStatus = pick(st, 'status', 'state', 'estado', 'done', 'checked')
        if (rawStatus !== undefined) {
          const resolved = oneOf(c, typeof rawStatus === 'boolean' ? String(rawStatus) : rawStatus, key(p, 'status'), STATUSES, STATUS_ALIASES, 'todo')
          if (resolved) item.status = resolved
        }
        const date = text(pick(st, 'date', 'due', 'fecha', 'when'), 30)
        if (date) item.date = date
        return [item]
      })
      if (!items.length) c.error(at, 'Faltan los pasos (`items`).')
      if (items.length > LIMITS.steps) c.error(at, `Máximo ${LIMITS.steps} pasos; divide en fases.`)
      else if (items.length > 8) c.warn(at, `${items.length} pasos en una diapositiva quedan apretados; conviene 8 o menos.`)
      if (style === 'checklist' || items.some((x) => x.status)) for (const x of items) x.status ??= 'todo'
      const s = { ...base, layout, style, items } as Extract<Slide, { layout: 'steps' }>
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion'), 200)
      if (takeaway) s.takeaway = takeaway
      return s
    }
    case 'versus': {
      // Backwards compatibility: `versus` written with `options` maps cleanly to `comparison`.
      if (o.options !== undefined && o.left === undefined && o.right === undefined && o.before === undefined && o.after === undefined && o.antes === undefined && o.despues === undefined && o.a === undefined && o.b === undefined) {
        return readSlide(c, { ...o, layout: 'comparison' }, path, index)
      }
      const rawLeft = pick(o, 'left', 'before', 'antes', 'a', 'izquierda')
      const rawRight = pick(o, 'right', 'after', 'despues', 'b', 'derecha')
      if (rawLeft === undefined || rawRight === undefined) c.error(path, 'El diseño `versus` necesita `left` y `right` (o `before` y `after`).')
      const left = readVersusSide(c, rawLeft ?? {}, key(path, 'left'))
      const right = readVersusSide(c, rawRight ?? {}, key(path, 'right'))
      const s = { ...base, layout, left, right } as Extract<Slide, { layout: 'versus' }>
      const verdict = text(pick(o, 'verdict', 'conclusion', 'takeaway', 'recomendacion', 'veredicto'), 240)
      if (verdict) s.verdict = verdict
      return s
    }
    case 'callout': {
      const s = { ...base, layout, title: needTitle() } as Extract<Slide, { layout: 'callout' }>
      const kicker = text(pick(o, 'kicker', 'eyebrow', 'overline', 'tag', 'label'), 48)
      if (kicker) s.kicker = kicker
      const body = longText(pick(o, 'body', 'text', 'content', 'message', 'mensaje'), 500)
      if (body) s.body = body
      const rawTone = pick(o, 'tone', 'color', 'status')
      if (rawTone !== undefined) {
        const tn = tone(c, rawTone, key(path, 'tone'))
        if (tn) s.tone = tn
      }
      const rawMetrics = pick(o, 'metrics', 'kpis', 'stats')
      if (rawMetrics !== undefined) {
        const metrics = readSlideMetrics(c, rawMetrics, key(path, 'metrics'), o, 3)
        if (metrics.length) s.metrics = metrics
      }
      const rawBullets = pick(o, 'bullets', 'points', 'puntos')
      if (rawBullets !== undefined) {
        const bullets = readBullets(c, rawBullets, key(path, 'bullets'), 5)
        if (bullets.length) s.bullets = bullets
      }
      const source = text(pick(o, 'source', 'fuente', 'caption', 'byline', 'author'), 120)
      if (source) s.source = source
      return s
    }
    case 'gallery': {
      const g = readGallery(c, o, path)
      const s = { ...base, layout, ...(g.mode ? { mode: g.mode } : {}), images: g.images } as Extract<Slide, { layout: 'gallery' }>
      const caption = text(pick(o, 'caption', 'pie', 'source'), 200)
      if (caption) s.caption = caption
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion'), 200)
      if (takeaway) s.takeaway = takeaway
      return s
    }
    case 'links': {
      const l = readLinks(c, o, path)
      const s = { ...base, layout, items: l.items } as Extract<Slide, { layout: 'links' }>
      const caption = text(pick(o, 'caption', 'note', 'source'), 200)
      if (caption) s.caption = caption
      const takeaway = text(pick(o, 'takeaway', 'insight', 'conclusion'), 200)
      if (takeaway) s.takeaway = takeaway
      return s
    }
  }
}

// ══ Entry points ════════════════════════════════════════════════════════════════════════════════════════

export interface Result<T> {
  value?: T
  issues: Issue[]
  /** A deck shown without some of its slides: where they were in what the model wrote (0-based). */
  leftOut?: number[]
}

/** Without a locale from the model, hers (Ajustes › Tú › Idioma): an English chart reads 1,234.5, not 1.234,5. */
const herLocale = () => (language().lang === 'es' ? 'es' : language().locale)

function readLocale(c: Checker, v: unknown): string {
  const s = text(v, 10)
  if (!s) return herLocale()
  if (/^[a-z]{2}(-[A-Z]{2})?$/.test(s)) return s
  c.warn('locale', `«${s}» no es un idioma válido (es, es-MX, en-US…); uso «${herLocale()}».`)
  return herLocale()
}

function sized(c: Checker, raw: unknown) {
  let size = 0
  try {
    size = JSON.stringify(raw)?.length ?? 0
  } catch {
    c.error('', 'Los datos no se pueden leer como JSON.')
  }
  if (size > LIMITS.bytes) c.error('', `La visualización ocupa ${Math.round(size / 1000)} KB; el máximo es ${LIMITS.bytes / 1000} KB. Resume los datos.`)
}

/** One chart or a small dashboard: `{ title?, charts: [...] }`, or a single chart object. */
export function readBoard(raw: unknown, images?: ImageCheck): Result<Extract<VisualPayload, { kind: 'board' }>> {
  const c = new Checker()
  c.images = images
  sized(c, raw)
  if (!isObj(raw)) {
    c.error('', 'Se esperaba un objeto { "charts": [...] }.')
    return { issues: c.issues }
  }
  let rawCharts = unstring(pick(raw, 'charts', 'graficas', 'items', 'dashboard'))
  if (rawCharts === undefined && isObj(unstring(raw.chart))) rawCharts = [unstring(raw.chart)]
  if (rawCharts === undefined && raw.type !== undefined) rawCharts = [raw]
  if (isObj(rawCharts)) rawCharts = [rawCharts]
  c.locale = readLocale(c, raw.locale)
  const items = list(c, rawCharts, 'charts', 'charts')
  if (!items.length) c.error('charts', 'Falta `charts`: una lista con al menos una gráfica ({ "type": "bar", ... }).')
  if (items.length > LIMITS.charts) c.fixed('charts', `Hay ${items.length} gráficas; enseño las ${LIMITS.charts} primeras (el máximo por tablero). Muestra las importantes o usa show_slides.`)
  const charts = items.slice(0, LIMITS.charts).flatMap((x, i) => {
    const chart = readChart(c, x, `charts[${i}]`)
    return chart ? [chart] : []
  })
  const out: Extract<VisualPayload, { kind: 'board' }> = { v: VISUAL_VERSION, kind: 'board', locale: c.locale, charts }
  const title = text(pick(raw, 'title', 'titulo'), 140)
  if (title && (charts.length > 1 || title !== charts[0]?.title)) out.title = title
  return c.failed ? { issues: c.issues } : { value: out, issues: c.issues }
}

/** Dedicated `show_image` input: single shorthand `{ image|path, label?, caption?, detail? }` or `{ images: [...] }`. */
export function readShowImage(raw: unknown, images?: ImageCheck): Result<Extract<VisualPayload, { kind: 'board' }>> {
  const c = new Checker()
  c.images = images
  sized(c, raw)
  if (!isObj(raw)) {
    c.error('', 'Se esperaba un objeto con "image" o "images".')
    return { issues: c.issues }
  }
  c.locale = readLocale(c, raw.locale)
  const hasList = pick(raw, 'images', 'imagenes', 'items', 'photos', 'fotos') !== undefined
  let normalized: Obj = raw
  if (!hasList) {
    const singleRef = pick(raw, 'image', 'img', 'id', 'url', 'src')
    const singlePath = pick(raw, 'path', 'ruta', 'file', 'archivo')
    if (singleRef !== undefined || singlePath !== undefined) {
      const item: Obj = {}
      if (singleRef !== undefined) item.image = singleRef
      if (singlePath !== undefined) item.path = singlePath
      const label = pick(raw, 'label', 'etiqueta', 'step', 'paso', 'tag', 'badge')
      if (label !== undefined) item.label = label
      const caption = pick(raw, 'caption', 'pie')
      if (caption !== undefined) item.caption = caption
      const detail = pick(raw, 'detail', 'detalle', 'explanation', 'explicacion', 'note', 'nota', 'description')
      if (detail !== undefined) item.detail = detail
      normalized = {
        ...(raw.title !== undefined ? { title: raw.title } : raw.titulo !== undefined ? { title: raw.titulo } : {}),
        ...(raw.subtitle !== undefined ? { subtitle: raw.subtitle } : raw.subtitulo !== undefined ? { subtitle: raw.subtitulo } : {}),
        ...(raw.mode !== undefined ? { mode: raw.mode } : raw.modo !== undefined ? { mode: raw.modo } : {}),
        images: [item],
      }
    }
  }
  const chart = readGallery(c, normalized, '', { defaultMode: 'resource' })
  if (c.failed) return { issues: c.issues }
  return { value: { v: VISUAL_VERSION, kind: 'board', locale: c.locale, charts: [chart] }, issues: c.issues }
}

export function readDeck(raw: unknown, images?: ImageCheck): Result<Extract<VisualPayload, { kind: 'deck' }>> {
  const c = new Checker()
  c.images = images
  sized(c, raw)
  if (!isObj(raw)) {
    c.error('', 'Se esperaba un objeto { "title": "...", "slides": [...] }.')
    return { issues: c.issues }
  }
  const title = text(pick(raw, 'title', 'titulo', 'name'), 140)
  if (!title) c.error('title', 'Falta `title` (el nombre de la presentación).')
  c.locale = readLocale(c, raw.locale)
  const items = list(c, pick(raw, 'slides', 'diapositivas', 'pages'), 'slides', 'slides')
  if (!items.length) c.error('slides', 'Falta `slides`: una lista de diapositivas ({ "layout": "title", "title": "..." }, ...).')
  if (items.length > LIMITS.slides) c.fixed('slides', `Hay ${items.length} diapositivas; enseño las ${LIMITS.slides} primeras (el máximo).`)
  // Each slide is read with its own stretch of issues, so that one that cannot be shown can be left out alone.
  const read = items.slice(0, LIMITS.slides).map((s, i) => {
    const from = c.issues.length
    const slide = readSlide(c, s, `slides[${i}]`, i)
    const to = c.issues.length
    return { slide, i, from, to, broken: !slide || c.issues.slice(from, to).some((x) => x.severity === 'error') }
  })
  const leftOut = sparedOf(c, read)
  const slides = read.flatMap((r) => (r.slide && !r.broken ? [r.slide] : []))
  const deck: Deck = { title: title ?? '', slides }
  const subtitle = text(pick(raw, 'subtitle', 'subtitulo'), 240)
  if (subtitle) deck.subtitle = subtitle
  if (slides.length && slides[0]!.layout !== 'title' && slides[0]!.layout !== 'choice') c.warn('slides[0]', 'Una presentación suele empezar con una portada (`layout: "title"`).')
  if (slides.length === 1 && slides[0]!.layout !== 'choice') c.warn('slides', 'Una sola diapositiva: para eso usa show_chart.')
  if (c.failed) return { issues: c.issues }
  return { value: { v: VISUAL_VERSION, kind: 'deck', locale: c.locale, deck }, issues: c.issues, ...(leftOut.length ? { leftOut } : {}) }
}

/**
 * A deck with a few slides that cannot be shown is shown without them, rather than refused whole: at most one in
 * four (one, in a short deck), with at least two left, and only when the deck itself is fine (its title, its size,
 * its list of slides). Each one left out turns its errors into one warning that says why, first among the warnings.
 * Otherwise nothing changes: every error is listed and nothing is shown. Returns where the slides left out were.
 */
function sparedOf(c: Checker, read: { i: number; from: number; to: number; broken: boolean }[]): number[] {
  const broken = read.filter((r) => r.broken)
  if (!broken.length) return []
  const inSlide = (n: number) => read.some((r) => n >= r.from && n < r.to)
  const deckWide = c.issues.some((x, n) => x.severity === 'error' && !inSlide(n))
  if (deckWide || broken.length > Math.max(1, Math.floor(read.length / 4)) || read.length - broken.length < 2) return []
  const why = broken.map((r): Issue => {
    const path = `slides[${r.i}]`
    const first = c.issues.slice(r.from, r.to).find((x) => x.severity === 'error')
    const where = first && first.path !== path && first.path.startsWith(path) ? `${first.path.slice(path.length).replace(/^\./, '')}: ` : ''
    return { severity: 'warning', path, message: `No se mostró esta diapositiva: ${first ? `${where}${first.message}` : 'cada diapositiva es un objeto con `layout`.'}` }
  })
  c.issues = [...why, ...c.issues.filter((_, n) => !broken.some((r) => n >= r.from && n < r.to))]
  return broken.map((r) => r.i)
}

/** The issues as a list the model can act on. */
export function issueText(issues: Issue[], severity: Severity): string {
  return issues
    .filter((i) => i.severity === severity)
    .slice(0, 25)
    .map((i) => `- ${i.path ? `${i.path}: ` : ''}${i.message}`)
    .join('\n')
}

/** "«Ventas por mes» (barras · 12 × 2 series)". */
export function describeChart(ch: Chart): string {
  const name = CHART_TYPE_NAMES[ch.type]
  const size = (() => {
    switch (ch.type) {
      case 'bar':
      case 'line':
      case 'area':
      case 'combo':
        return `${ch.labels.length} × ${ch.series.length} ${ch.series.length === 1 ? 'serie' : 'series'}`
      case 'pie':
      case 'donut':
        return `${ch.slices.length} porciones`
      case 'scatter3d':
      case 'bar3d':
      case 'line3d':
      case 'scatter':
      case 'bubble':
        return `${ch.series.reduce((n, s) => n + s.points.length, 0)} puntos`
      case 'table':
        return `${ch.rows.length} filas × ${ch.columns.length} columnas`
      case 'kpi':
        return `${ch.items.length} tarjetas`
      case 'timeline':
      case 'calendar':
        return `${ch.events.length} eventos`
      case 'steps':
        return `${ch.items.length} pasos`
      case 'comparison':
        return `${ch.options.length} opciones`
      case 'histogram':
        return `${ch.bins.length} intervalos`
      case 'heatmap':
        return `${ch.y.length} × ${ch.x.length}`
      case 'flow':
        return `${ch.links.length} flujos`
      case 'quadrant':
        return `${ch.points.length} puntos`
      case 'diagram':
        return `${ch.nodes.length} nodos · ${ch.edges.length} conexiones`
      case 'facts':
        return `${ch.facts.length} datos${ch.image ? ', con foto' : ''}`
      case 'weather':
        return `${ch.days.length} ${ch.days.length === 1 ? 'día' : 'días'}${ch.place ? ` en ${ch.place}` : ''}`
      case 'route':
        return `${ch.stops.length} paradas`
      default:
        return ''
    }
  })()
  return `${ch.title ? `«${ch.title}» ` : ''}(${name}${size ? ` · ${size}` : ''})`
}
