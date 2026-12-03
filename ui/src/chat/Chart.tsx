import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { calendarHits, diagramHits, dotHits, flowHits, gridHits, lyingHits, quadrantHits, ringHits, splitHits, treeHits, uprightHits, webHits, type ChartFrame } from '../components/chat/visual/chart-hits.ts'
import { layoutCalendar } from '../components/chat/visual/calendar.ts'
import { layoutDiagram } from '../components/chat/visual/diagram.ts'
import { temporalCategories } from '../components/chat/visual/format.ts'
import { flowModel, layoutFlow } from '../components/chat/visual/flow.ts'
import { axisRoom, layoutDots, layoutGrid, layoutLying, layoutParts, layoutUpright, layoutWeb } from '../components/chat/visual/layout.ts'
import { drawn, falls, finite, funnel, histogram, list, lying, progress, upright, type Upright } from '../components/chat/visual/plot.ts'
import { layoutQuadrant } from '../components/chat/visual/quadrant.ts'
import { readout } from '../components/chat/visual/readout.ts'
import { summary } from '../components/chat/visual/summary.ts'
import { seriesStyles } from '../components/chat/visual/tones.ts'
import { layoutTree } from '../components/chat/visual/tree.ts'
import type { Chart } from '../components/chat/visual/types.ts'
import { EMPTY, type Exploring } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { useWidth } from '../explore/useWidth.ts'
import { t } from '../i18n/index.ts'
import '../styles/plot.css'
import { CalendarLight, CalendarPlot } from './plot/Calendar.tsx'
import { CategoryBars } from './plot/CategoryBars.tsx'
import { usePlotEnv } from './plot/context.ts'
import { DiagramLight, DiagramPlot } from './plot/Diagram.tsx'
import { DialPlot } from './plot/Dial.tsx'
import { DotsAxes, DotsPlot } from './plot/Dots.tsx'
import { FlowLight, FlowPlot, flowWords, wordsWidth } from './plot/Flow.tsx'
import { GridEdges, GridPlot } from './plot/Grid.tsx'
import { Kpis } from './plot/Kpis.tsx'
import { Legend, type LegendItem } from './plot/Legend.tsx'
import { LyingPlot } from './plot/Lying.tsx'
import { seedFor } from './plot/Paint.tsx'
import { partsLegend, PartsSvg, ringInner } from './plot/Parts.tsx'
import { QuadrantLight, QuadrantPlot } from './plot/Quadrant.tsx'
import { usePhone, useRoom } from './plot/room.ts'
import { Ruler } from './plot/Ruler.tsx'
import { tone } from './plot/tone.ts'
import { TreeLight, TreePlot } from './plot/Tree.tsx'
import { UprightPlot } from './plot/Upright.tsx'
import { WebPlot, WebSpoke } from './plot/Web.tsx'

/*
 * A chart, drawn: ink on paper. A shape of data (a bar, a part, a bubble, a polygon, an area) is a wash, the first
 * of them sea, then light, rose and sand, and last the ink diluted, each painted with the hand in the path and with
 * its exact edge of ink at the value (chat/plot/Paint.tsx); a line is ink, and a plain dot (components/chat/visual/
 * tones.ts decides every series' tone, for the picture, the legend and the ficha alike); a gauge is a dial, its value
 * one stroke of a brush (chat/plot/Dial.tsx). Axes are hairlines, numbers are tabular. Every mark is plain SVG made from
 * the numbers the server validated (what each chart may say: components/chat/visual/plot.ts; where everything goes
 * for the width it has: layout.ts; scales and paths: geometry.ts): no library, no filter, no HTML from outside, and
 * every word in it is a text node. Each kind of drawing is its own file in chat/plot/, and their look is
 * styles/plot.css and styles/plot-paint.css. What has just arrived draws itself in, once.
 *
 * And it can be explored (diseno-visuales.md §1, critica.md §5): the drawing goes inside the kit's `<Explore>`
 * (explore/Explore.tsx), which lights what the cursor, the finger or the keys are on with the lighthouse's beam,
 * retires the rest under a veil of paper, and lays the ficha beside it. Where the light can fall is
 * components/chat/visual/chart-hits.ts and what the ficha says, readout.ts. The drawing underneath is made once for
 * its width and the series in front, never again while she explores: only the light, the ficha and the dots of a
 * line's series change. With several series the legend can be touched: one series alone, the rest retired.
 *
 * Every drawn chart is explored: bars, lines, areas, combos, histograms, waterfalls, horizontal bars, funnels,
 * progress, the parts of a whole, flows (chat/plot/Flow.tsx, with a light of its own on the water), dots (their two
 * numbers written on the axes), grids (the cell edged in ink) and webs (the spoke in ink, its points on it). A series
 * of more than 24 categories can be zoomed (⌘ + wheel, the pinch, a double click or tap on a stretch, + − 0), and
 * zoomed it gets its ruler underneath (chat/plot/Ruler.tsx). What is not a picture stays as its table, and every
 * drawn chart keeps its numbers one touch away (chat/Visual.tsx).
 */

export { drawn }

/** What a chart is drawn as, and how it can be explored, for its width and the series in front. */
interface Plan {
  picture: ReactNode
  frame?: ChartFrame
  ficha: 'float' | 'center' | 'none'
  legend: LegendItem[]
  /** The legend's names are series she can leave alone. */
  solos: boolean
  categoryRows?: boolean
  /** A ring (legend beside it) or one bar split in its parts (legend under it). */
  parts?: 'ring' | 'split'
  /** Each series' point at category `i` on a line of several: the light shows them all. */
  dots?: (i: number) => { x: number; y: number; tone: number }[]
  /** What the light adds over a chart that is not along an axis (a flow's water, a point's numbers, a cell's edge, a spoke). */
  over?: (s: Exploring) => ReactNode
  /** Its kind, for what of the kit's light stands aside (styles/plot-light.css): a flow lights its own water; a web stands in the middle; a calendar sheet lights its own days; a tree, a diagram or a quadrant (nodes) draws its own halo and brush. */
  plot?: 'flow' | 'grid' | 'web' | 'sheet' | 'nodes'
  /** One picked at a time (a flow: a name already shows all its flows). */
  maxPicked?: 1 | 2
  /** More than 24 categories: it can be zoomed, and zoomed it has its ruler. */
  zoom?: { m: Upright; left: number; width: number }
}

/** A series of more than this many categories can be zoomed (diseno-visuales.md §1.6). */
export const ZOOM_FROM = 24

/** The categories of a chart that can be zoomed (more than ZOOM_FROM of them across), as plan() draws them. */
function zoomed(c: Chart, locale: string): Upright | undefined {
  const m = c.type === 'histogram' ? histogram(c, locale) : (c.type === 'bar' && !c.horizontal) || c.type === 'line' || c.type === 'area' || c.type === 'combo' ? upright(c, locale) : undefined
  return m && m.labels.length > ZOOM_FROM ? m : undefined
}

/** The series that are drawn, in plot.ts's order and in the tones tones.ts gives them. */
function seriesOf(c: Extract<Chart, { type: 'bar' | 'line' | 'area' | 'combo' }>): LegendItem[] {
  const styles = seriesStyles(c)
  return list(c.series)
    .filter((x) => x && Array.isArray(x.values))
    .map((x, j) => ({ label: String(x.name ?? ''), tone: styles[j]!.tone, shape: styles[j]!.shape }))
}

/** On a line with several series, each one's point at a category, to stand where the light is. */
function lineDots(m: Upright, L: ReturnType<typeof layoutUpright>): Plan['dots'] {
  const lines = [...m.lines.map((l) => ({ tone: l.tone, at: (i: number) => l.values[i] })), ...m.layers.map((l) => ({ tone: l.tone, at: (i: number) => l.to[i] }))]
  if (lines.length < 2) return undefined
  return (i) => lines.flatMap((l) => {
    const v = l.at(i)
    return finite(v) ? [{ x: L.x(i), y: L.y(v), tone: l.tone }] : []
  })
}

/**
 * How it is drawn besides its width: the series in front, the chart's own tremor, whether it has just arrived, and the
 * zoom, with the room its values axis keeps at that zoom (layout.ts `axisRoom`).
 */
interface Look {
  focus?: number
  seed: number
  fresh: boolean
  window?: { from: number; to: number }
  left?: number
  /** Seen large: the height of the window left for the chart, in its own pixels (a gauge's dial and a web take it). */
  room?: number
}

function plan(c: Chart, locale: string, W: number, label: string, { focus, seed, fresh, window, left, room }: Look): Plan {
  const none: Plan = { picture: null, ficha: 'float', legend: [], solos: false }
  if (c.type === 'kpi') return { ...none, picture: <Kpis c={c} locale={locale} seed={seed} /> }
  if (W < 120) return none
  switch (c.type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'combo': {
      const names = seriesOf(c)
      const legend = names.length > 1 ? names : []
      const shown = focus !== undefined && focus < names.length ? focus : undefined
      if (c.type === 'bar' && c.horizontal) {
        const m = lying(c, locale)
        return { ...none, picture: <LyingPlot m={m} W={W} label={label} focus={shown} seed={seed} fresh={fresh} />, frame: lyingHits(m, layoutLying(m, W), W), legend, solos: legend.length > 0 }
      }
      const m = upright(c, locale)
      const zoom = m.labels.length > ZOOM_FROM
      const win = zoom ? window : undefined
      // Seen large, as tall as the window allows under its title, with room kept for a legend under it.
      const tall = room === undefined ? undefined : room - LEGEND_ROOM
      const L = layoutUpright(m, W, locale, { window: win, left: win && left, tall })
      return {
        ...none,
        categoryRows: c.type === 'bar' && !c.stacked && !c.target && !c.marks?.length && names.length <= 4 && names.length > 0 &&
          m.labels.length >= 4 && m.labels.length <= ZOOM_FROM &&
          (L.names.length < m.labels.length || (!L.say && W / m.labels.length < 80)) && !temporalCategories(c.labels, locale),
        picture: <UprightPlot m={m} W={W} locale={locale} label={label} focus={shown} names={names.map((x) => x.label)} seed={seed} fresh={fresh && !win} window={win} left={win && left} tall={tall} />,
        frame: uprightHits(m, L, W, names.length, shown),
        legend,
        solos: legend.length > 0,
        dots: shown === undefined && !m.rects.length ? lineDots(m, L) : undefined,
        zoom: zoom ? { m, left: L.f.l, width: W - L.f.l - L.f.r } : undefined,
      }
    }
    case 'histogram':
    case 'waterfall': {
      const m = c.type === 'histogram' ? histogram(c, locale) : falls(c)
      const zoom = c.type === 'histogram' && m.labels.length > ZOOM_FROM
      const win = zoom ? window : undefined
      const tall = room === undefined ? undefined : room - LEGEND_ROOM
      const L = layoutUpright(m, W, locale, { window: win, left: win && left, tall })
      return { ...none, picture: <UprightPlot m={m} W={W} locale={locale} label={label} seed={seed} fresh={fresh && !win} window={win} left={win && left} tall={tall} />, frame: uprightHits(m, L, W), zoom: zoom ? { m, left: L.f.l, width: W - L.f.l - L.f.r } : undefined }
    }
    case 'flow': {
      const m = flowModel(c)
      const words = flowWords(c, m, locale)
      const wide = (i: number) => wordsWidth(words[i]!)
      const L = layoutFlow(m, W, wide)
      return { ...none, picture: <FlowPlot L={L} words={words} label={label} seed={seed} fresh={fresh} />, frame: flowHits(L, wide), over: (s) => <FlowLight L={L} words={words} seen={s} />, plot: 'flow', maxPicked: 1 }
    }
    case 'funnel':
    case 'progress': {
      const m = c.type === 'funnel' ? funnel(c, locale) : progress(c, locale)
      return { ...none, picture: <LyingPlot m={m} W={W} label={label} seed={seed} fresh={fresh} />, frame: lyingHits(m, layoutLying(m, W), W) }
    }
    case 'gauge':
      return { ...none, picture: <DialPlot c={c} W={W} locale={locale} label={label} seed={seed} fresh={fresh} room={room} /> }
    case 'pie':
    case 'donut': {
      const L = layoutParts(c, W)
      const picture = <PartsSvg c={c} W={W} locale={locale} label={label} seed={seed} fresh={fresh} />
      const legend = partsLegend(c, locale)
      return L.split ? { ...none, picture, frame: splitHits(L, W), ficha: 'none', legend, parts: 'split' } : { ...none, picture, frame: ringHits(L, ringInner(c, L.R)), ficha: 'center', legend, parts: 'ring' }
    }
    case 'scatter':
    case 'bubble':
    case 'radar': {
      // The series the picture has, in the tones tones.ts gives them: what the legend names is what is drawn.
      const styles = seriesStyles(c)
      if (c.type === 'radar') {
        const L = layoutWeb(c, W, room)
        const legend = L.series.length > 1 ? L.series.map((x, i) => ({ label: String(x?.name ?? ''), tone: styles[i]!.tone, shape: styles[i]!.shape })) : []
        return { ...none, picture: <WebPlot c={c} W={W} label={label} seed={seed} fresh={fresh} room={room} />, legend, frame: webHits(L), over: (s) => <WebSpoke L={L} seen={s} />, plot: 'web' }
      }
      const names = (c.series as { name?: string }[] | undefined) ?? []
      const legend = names.length > 1 ? names.map((x, i) => ({ label: String(x?.name ?? ''), tone: styles[i]!.tone, shape: styles[i]!.shape })) : []
      const L = layoutDots(c, W, locale)
      return { ...none, picture: <DotsPlot c={c} W={W} locale={locale} label={label} seed={seed} />, legend, frame: dotHits(L, W), over: (s) => <DotsAxes L={L} W={W} c={c} locale={locale} seen={s} /> }
    }
    case 'heatmap': {
      const L = layoutGrid(c, W)
      return { ...none, picture: <GridPlot c={c} W={W} label={label} seed={seed} />, frame: gridHits(L, W), over: (s) => <GridEdges L={L} W={W} seen={s} />, plot: 'grid' }
    }
    case 'tree': {
      const L = layoutTree(c, W)
      return { ...none, picture: <TreePlot L={L} label={label} seed={seed} fresh={fresh} />, frame: treeHits(L), over: (s) => <TreeLight L={L} seen={s} seed={seed} />, plot: 'nodes', maxPicked: 1 }
    }
    case 'calendar': {
      const L = layoutCalendar(c, W, locale)
      return { ...none, picture: <CalendarPlot L={L} label={label} fresh={fresh} />, frame: calendarHits(L), ficha: 'none', over: (s) => <CalendarLight L={L} seen={s} />, plot: 'sheet', maxPicked: 1 }
    }
    case 'quadrant': {
      const L = layoutQuadrant(c, W)
      return { ...none, picture: <QuadrantPlot L={L} label={label} seed={seed} fresh={fresh} />, frame: quadrantHits(L), over: (s) => <QuadrantLight L={L} seen={s} seed={seed} />, plot: 'nodes' }
    }
    case 'diagram': {
      const L = layoutDiagram(c, W)
      return { ...none, picture: <DiagramPlot L={L} label={label} seed={seed} fresh={fresh} />, frame: diagramHits(L), over: (s) => <DiagramLight L={L} seen={s} seed={seed} />, plot: 'nodes', maxPicked: 1 }
    }
    default:
      return none
  }
}

/** The points of every series at the category the light is on (a line of several): r 3.5 with a paper edge. */
function SeriesDots({ at, size, by }: { at: { x: number; y: number; tone: number }[]; size: { W: number; H: number }; by: string }) {
  if (!at.length) return null
  return (
    <svg className="pl-dots" data-by={by} width={size.W} height={size.H} viewBox={`0 0 ${size.W} ${size.H}`} aria-hidden="true" focusable="false">
      <g className="pl-dots-at" style={{ transform: `translate(${Math.round(at[0]!.x * 10) / 10}px, 0)` }}>
        {at.map((d, k) => (
          <circle key={k} className={`pl-dot ${tone(d.tone)}`} cx={0} cy={Math.round(d.y * 10) / 10} r={3.5} />
        ))}
      </g>
    </svg>
  )
}

/**
 * The chart as a picture, explorable. `drawn(chart)` says beforehand whether there is one. `width`: drawn at this
 * width instead of the one measured (a test in node, where nothing is laid out).
 */
export interface AxesMode {
  axes: boolean
  setAxes: (axes: boolean) => void
}

export function Plot({ chart: c, locale, width, mode, tableOpen = false }: { chart: Chart; locale: string; width?: number; mode?: AxesMode; tableOpen?: boolean }) {
  const [ref, measured] = useWidth()
  const env = usePlotEnv()
  // Seen large, the chart's letter and ink grow with it (diseno-visuales.md §1.7): it is laid out narrower and drawn
  // larger, so a large chart is not a small one with more room. On a phone the same, in the conversation and on a
  // slide alike, by as much as it takes for its smallest letter (the art's 11 px) to be 13: nothing she reads there is
  // smaller, and a piece is one size wherever it sits. The Mac keeps the art's 11 px.
  const phone = usePhone(env.where !== 'large')
  const k = env.where === 'large' ? largeScale(width ?? measured) : phone ? ON_PHONE : 1
  const W = Math.floor((width ?? measured) / k)
  // Seen large, a gauge or a web takes the window's height (in the chart's own pixels, which are 1/k of the screen's).
  const view = useRoom(env.where === 'large')
  const room = view === undefined ? undefined : Math.round(view / k)
  // The series in front: chosen from the legend, or shown for a moment by a cursor over its name.
  const [solo, setSolo] = useState<number>()
  const [peek, setPeek] = useState<number>()
  const [seen, setSeen] = useState<Exploring>(EMPTY)
  // What has just arrived draws itself in once: zoomed, it is a chart she is looking at, and the whole of it comes
  // back already drawn.
  const [looked, setLooked] = useState(false)
  const [localAxes, setLocalAxes] = useState(false)
  const axes = mode?.axes ?? localAxes
  const setAxes = mode?.setAxes ?? setLocalAxes
  const fresh = env.fresh && !looked
  const focus = peek ?? solo
  const label = useMemo(() => summary(c, locale), [c, locale])
  const seed = useMemo(() => seedFor(`${c.type}|${c.title ?? ''}`), [c.type, c.title])
  // Zoomed (the kit keeps the window): the chart is laid out again for what is in view, and only then. Moved along at
  // the same zoom, its values axis keeps its room, measured once for that zoom.
  const wf = seen.window?.from
  const wt = seen.window?.to
  const span = wf === undefined || wt === undefined ? 0 : wt - wf + 1
  const left = useMemo(() => {
    const m = span ? zoomed(c, locale) : undefined
    return m ? axisRoom(m, W, locale, span) : undefined
  }, [c, locale, W, span])
  const p = useMemo(() => plan(c, locale, W, label, { focus, seed, fresh, window: wf === undefined || wt === undefined ? undefined : { from: wf, to: wt }, left, room }), [c, locale, W, label, focus, seed, fresh, wf, wt, left, room])
  const stage = useRef<HTMLDivElement>(null)
  const read = useCallback((s: Exploring) => readout(c, s, locale, { solo: focus }), [c, locale, focus])
  const onChange = useCallback((s: Exploring) => {
    setSeen(s)
    if (s.window) setLooked(true)
  }, [])
  const frame = p.frame
  const lit = seen.lit?.spot
  const part = lit?.k === 'part' ? lit.i : seen.picked.at(-1)?.k === 'part' ? (seen.picked.at(-1) as { i: number }).i : undefined
  const picture = frame ? (
    <div ref={stage} className="pl-stage" data-plot={p.plot} style={{ width: frame.size.W }}>
      <Explore hits={frame.hits} size={frame.size} plot={frame.plot} read={read} kind={frame.kind} where={env.where} ficha={p.ficha} zoom={!!p.zoom} maxPicked={p.maxPicked} label={c.title || t('chat.grafica')} onChange={onChange}>
        {p.picture}
      </Explore>
      {p.dots && lit?.k === 'cat' && lit.s === undefined && !seen.range && <SeriesDots at={p.dots(lit.i)} size={frame.size} by={seen.lit!.by} />}
      {p.over?.(seen)}
      {p.zoom && seen.window && <Ruler m={p.zoom.m} window={seen.window} labels={p.zoom.m.labels} left={p.zoom.left} width={p.zoom.width} surface={() => stage.current?.querySelector<HTMLElement>('.ex-surface') ?? null} />}
    </div>
  ) : (
    p.picture
  )
  const legend = p.parts ? (
    <Legend items={p.legend} lit={part} />
  ) : (
    <Legend
      items={p.legend}
      solo={p.solos ? solo : undefined}
      onSolo={
        p.solos
          ? (i) => {
              setSolo(i)
              setPeek(undefined)
            }
          : undefined
      }
      onPeek={p.solos ? setPeek : undefined}
    />
  )
  const body =
    p.parts === 'ring' ? (
      <div className="plot-ring">
        {picture}
        {legend}
      </div>
    ) : (
      <>
        {picture}
        {legend}
      </>
    )
  // The legend and the ruler are the chart's own: touching them does not let go of what she picked (explore/Explore.tsx).
  return (
    <div ref={ref} className="plot-box" data-scale={k > 1 ? '' : undefined} data-ex-scope="">
      {p.categoryRows && env.where !== 'deck' && (
        <button type="button" className="pl-category-mode" aria-pressed={axes} onClick={() => setAxes(!axes)}>{t('visual.verEjes')}</button>
      )}
      {p.categoryRows && env.where !== 'deck' && !axes && c.type === 'bar' ? (
        <CategoryBars chart={c} locale={locale} seed={seed} label={label} tableOpen={tableOpen} />
      ) : k > 1 ? (
        <Scaled k={k} width={W}>
          {body}
        </Scaled>
      ) : (
        body
      )}
    </div>
  )
}

/** What a large chart keeps under it for its legend and the ruler, in its own px. */
const LEGEND_ROOM = 40

/** How much larger a chart is drawn on a phone: its 11 px letter at 13. */
const ON_PHONE = 13 / 11

/** How much larger a chart is drawn seen large: as wide as it is over 720, between 1 and 1.6. */
export const largeScale = (W: number) => Math.min(1.6, Math.max(1, W / 720))

/**
 * A chart drawn larger: laid out at `width` and scaled by `k` with a transform (the light maps the pointer through
 * it), in a box as tall as it comes out.
 */
function Scaled({ k, width, children }: { k: number; width: number; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(0)
  useLayoutEffect(() => {
    const el = inner.current
    if (!el) return
    const measure = () => setH(el.offsetHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const seen = new ResizeObserver(measure)
    seen.observe(el)
    return () => seen.disconnect()
  }, [])
  return (
    <div className="pp-scaled" style={{ height: Math.ceil(h * k) }}>
      <div ref={inner} className="pp-scaled-in" style={{ width, transform: `scale(${k})` }}>
        {children}
      </div>
    </div>
  )
}
