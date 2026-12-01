/*
 * What she is looking at in a chart, and how it changes (diseno-visuales.md §2.8, critica.md §3.3): the light (what
 * the pointer, the finger or the keys are on), at most two picked, a stretch, the series she isolated, the zoom.
 * Pure: the same events give the same state, on every device. It lives in memory only: nothing she explores is
 * ever stored, so no figure of her bank leaves memory by being looked at.
 *
 * Also here, pure as well: what a gesture (gesture.ts) and what a key mean for that state, so the component that
 * listens (explore/Explore.tsx) only translates the page's events and draws.
 */

import type { GestureOut } from './gesture.ts'
import { sameSpot, type Hits, type Spot } from './hits.ts'
import { fitRange, panBy, zoomAround, type Window } from './window.ts'

export type By = 'mouse' | 'pen' | 'touch' | 'key'

export interface Exploring {
  lit?: { spot: Spot; by: By }
  /** At most two (one where the caller says so), oldest first. */
  picked: Spot[]
  /** Category indices, from ≤ to. */
  range?: { from: number; to: number }
  /** The series isolated from the legend. */
  solo?: number
  /** Zoomed categories, in category indices. */
  window?: { from: number; to: number }
}

export type ExploreEvent =
  | { t: 'light'; spot: Spot | undefined; by: By }
  /** Tap, click, Enter: toggles; past the most that can be picked, the oldest goes. */
  | { t: 'pick'; spot: Spot }
  | { t: 'range'; from: number; to: number; done: boolean }
  | { t: 'solo'; series: number | undefined }
  /** What falls out of the new window is let go: a category picked or lit there, a stretch wholly outside it. */
  | { t: 'zoom'; window: Exploring['window'] }
  /** The stretch, then what is picked, then the light: one at a time. */
  | { t: 'escape' }
  /** Lets go of the light, the picks and the stretch (the series and the zoom are how she is looking: they stay). */
  | { t: 'clear' }

export const EMPTY: Exploring = { picked: [] }

/** What the ficha (or Money's own figure) says, and the sentence the live region speaks. */
export interface Readout {
  /** «AGOSTO», «JUL → SEP», «JUN – SEP» */
  kicker: string
  /** The headline figure, formatted in the visual's locale. */
  value: string
  /** `shape`: its series is a wash (a bar, a web), so in ink or faint ink its drop is the ink diluted, as in the legend. */
  rows: { tone: number; name: string; value: string; strong?: boolean; shape?: boolean }[]
  /** A chart does not know what is good: never ok/warn here. */
  delta?: { text: string; tone: 'soft' }
  /** A mark's words, or «Acumulado: …». */
  note?: string
  spoken: string
}

/** The next state. Nothing changed: the same object, so nothing draws again. */
export function explore(s: Exploring, e: ExploreEvent, o: { maxPicked?: 1 | 2 } = {}): Exploring {
  const max = o.maxPicked ?? 2
  switch (e.t) {
    case 'light': {
      if (!e.spot) return s.lit ? { ...s, lit: undefined } : s
      if (s.lit && s.lit.by === e.by && sameSpot(s.lit.spot, e.spot)) return s
      return { ...s, lit: { spot: e.spot, by: e.by } }
    }
    case 'pick': {
      const kept = s.picked.filter((p) => !sameSpot(p, e.spot))
      if (kept.length < s.picked.length) return { ...s, picked: kept }
      return { ...s, picked: [...s.picked, e.spot].slice(-max) }
    }
    case 'range': {
      const from = Math.min(e.from, e.to)
      const to = Math.max(e.from, e.to)
      if (s.range && s.range.from === from && s.range.to === to) return s
      return { ...s, range: { from, to } }
    }
    case 'solo':
      return s.solo === e.series ? s : { ...s, solo: e.series }
    case 'zoom': {
      const w = e.window
      if (!w) return s.window ? { ...s, window: undefined } : s
      if (s.window && s.window.from === w.from && s.window.to === w.to) return s
      const from = Math.min(w.from, w.to)
      const to = Math.max(w.from, w.to)
      // Nothing she cannot see stays held: the light, the ink and the ficha would stand off the chart.
      const shows = (p: Spot) => p.k !== 'cat' || (p.i >= from && p.i <= to)
      return {
        ...s,
        window: { from, to },
        lit: s.lit && shows(s.lit.spot) ? s.lit : undefined,
        picked: s.picked.every(shows) ? s.picked : s.picked.filter(shows),
        range: s.range && s.range.to >= from && s.range.from <= to ? s.range : undefined,
      }
    }
    case 'escape':
      if (s.range) return { ...s, range: undefined }
      if (s.picked.length) return { ...s, picked: [] }
      if (s.lit) return { ...s, lit: undefined }
      return s
    case 'clear':
      return s.lit || s.picked.length || s.range ? { ...s, lit: undefined, picked: [], range: undefined } : s
  }
}

/** Something to let go of with Esc (otherwise Esc is not the chart's: it closes what holds it). */
export const holding = (s: Exploring) => !!(s.range || s.picked.length || s.lit)

// ── Zoom ──

/** Never closer than this many categories (or the whole, if there are fewer). */
export const MIN_SPAN = 6

/** The window as a chart draws it: whole categories, inside the chart; the whole chart is no window at all. */
export function snapWindow(w: Window | undefined, count: number): Exploring['window'] {
  if (!w || count < 2) return undefined
  const last = count - 1
  let from = Math.max(0, Math.round(w.from))
  let to = Math.min(last, Math.round(w.to))
  const min = Math.min(MIN_SPAN, last)
  if (to - from < min) {
    if (from + min <= last) to = from + min
    else from = to - min
  }
  return from <= 0 && to >= last ? undefined : { from, to }
}

const whole = (count: number): Window => ({ from: 0, to: Math.max(0, count - 1) })

/** Zooming by `factor` around a category index: the event, or nothing when it would not change. */
export function zoomBy(s: Exploring, count: number, at: number, factor: number): ExploreEvent | null {
  const bounds = whole(count)
  const next = snapWindow(zoomAround(s.window ?? bounds, at, factor, bounds, Math.min(MIN_SPAN, bounds.to)), count)
  return sameWindow(next, s.window) ? null : { t: 'zoom', window: next }
}

/** Moving a zoomed chart sideways by `delta` categories. */
export function panWindow(s: Exploring, count: number, delta: number): ExploreEvent | null {
  if (!s.window) return null
  const next = snapWindow(panBy(s.window, delta, whole(count)), count)
  return sameWindow(next, s.window) ? null : { t: 'zoom', window: next }
}

const sameWindow = (a: Exploring['window'], b: Exploring['window']) => (!a || !b ? a === b : a.from === b.from && a.to === b.to)

// ── What a gesture means ──

/** Is x (plot pixels) inside the stretch? */
function inRange(s: Exploring, hits: Hits, x: number): boolean {
  if (!s.range || !hits.span) return false
  return x >= hits.span.edges(s.range.from)[0] && x <= hits.span.edges(s.range.to)[1]
}

/**
 * What one gesture does: the events to apply, in order. `zoom` says whether the chart can be zoomed (a double tap
 * on the stretch zooms to it; on nothing, shows it all); without zoom, a double tap is two taps.
 */
export function onGesture(s: Exploring, out: GestureOut, hits: Hits, o: { by: By; zoom: boolean }): ExploreEvent[] {
  switch (out.kind) {
    case 'read':
      return [{ t: 'light', spot: hits.at(out.x, out.y), by: o.by }]
    case 'leave':
    case 'scroll':
      return s.lit ? [{ t: 'light', spot: undefined, by: o.by }] : []
    case 'pick': {
      // A click on the stretch keeps it (the second click of a double one zooms to it).
      if (inRange(s, hits, out.x)) return []
      const spot = hits.at(out.x, out.y)
      return spot ? [{ t: 'pick', spot }] : [{ t: 'clear' }]
    }
    case 'double': {
      if (!o.zoom) return onGesture(s, { kind: 'pick', x: out.x, y: out.y }, hits, o)
      const count = hits.span?.count ?? 0
      if (s.range && inRange(s, hits, out.x) && count > 1) {
        const w = snapWindow(fitRange(s.range.from, s.range.to, whole(count), Math.min(MIN_SPAN, count - 1)), count)
        return [{ t: 'zoom', window: w }, { t: 'escape' }]
      }
      if (!hits.at(out.x, out.y)) return s.window ? [{ t: 'zoom', window: undefined }] : []
      return []
    }
    case 'range': {
      if (!hits.span) return []
      const a = hits.span.index(Math.min(out.x0, out.x1))
      const b = hits.span.index(Math.max(out.x0, out.x1))
      return [{ t: 'range', from: a, to: b, done: out.done }]
    }
  }
}

// ── What a key means ──

export interface Key {
  key: string
  shift?: boolean
  /** ⌘ or ctrl: the app's and the system's, never the chart's. */
  mod?: boolean
}

/** A slider (one series along time) walks a page at a time with Page Up / Page Down. */
const PAGE = 7

/**
 * What a key does to the chart: the events to apply, or null when the key is not the chart's (it passes on: the
 * page scrolls, Esc closes the view that holds the chart). `slider`: one series along time, read as a slider.
 */
export function onKey(s: Exploring, k: Key, hits: Hits, o: { slider: boolean; zoom: boolean }): ExploreEvent[] | null {
  if (k.mod) return null
  const lit = s.lit?.spot
  // From nothing lit, a slider starts where it stands (its last datum); a group from its ends.
  const base = lit ?? (o.slider ? hits.step(undefined, 'last') : undefined)
  const go = (to: 'next' | 'prev' | 'up' | 'down' | 'first' | 'last', times = 1): ExploreEvent[] | null => {
    if (!lit && (to === 'next' || to === 'prev') && !o.slider) return light(hits.step(undefined, to))
    let at = base
    let moved = false
    for (let i = 0; i < times; i++) {
      const next = hits.step(at, to)
      if (!next) break
      at = next
      moved = true
    }
    if (!at) return null
    // At an end the key is still the chart's (the page does not jump sideways); ↑ ↓ with one series are the page's.
    if (!moved && lit) {
      if (!o.slider && (to === 'up' || to === 'down')) return null
      // Lit by a cursor, the keys take it over where it is (and it wears their ring).
      return s.lit!.by === 'key' ? [] : light(at)
    }
    return light(at)
  }
  const light = (spot: Spot | undefined): ExploreEvent[] | null => (spot ? [{ t: 'light', spot, by: 'key' }] : null)
  const stretch = (to: 'next' | 'prev'): ExploreEvent[] | null => {
    if (!hits.span) return null
    const from = base ?? hits.step(undefined, to)
    if (!from || from.k !== 'cat') return null
    const next = hits.step(from, to)
    if (!next || next.k !== 'cat') return null
    // The stretch grows from where it began: the end that is not under the light stays.
    const stay = s.range && from.i === s.range.to ? s.range.from : s.range && from.i === s.range.from ? s.range.to : from.i
    return [
      { t: 'light', spot: next, by: 'key' },
      { t: 'range', from: Math.min(stay, next.i), to: Math.max(stay, next.i), done: true },
    ]
  }
  const zoomAt = () => {
    const count = hits.span?.count ?? 0
    const at = lit && lit.k === 'cat' ? lit.i : s.window ? (s.window.from + s.window.to) / 2 : (count - 1) / 2
    return { count, at }
  }
  switch (k.key) {
    case 'ArrowRight':
      return k.shift ? stretch('next') : go('next')
    case 'ArrowLeft':
      return k.shift ? stretch('prev') : go('prev')
    case 'ArrowUp':
      return o.slider ? go('next') : lit ? go('up') : null
    case 'ArrowDown':
      return o.slider ? go('prev') : lit ? go('down') : null
    case 'PageUp':
      return o.slider ? go('next', PAGE) : null
    case 'PageDown':
      return o.slider ? go('prev', PAGE) : null
    case 'Home':
      return go('first')
    case 'End':
      return go('last')
    case 'Enter':
    case ' ':
      return lit ? [{ t: 'pick', spot: lit }] : null
    case 'Escape':
      return holding(s) ? [{ t: 'escape' }] : null
    case '+':
    case '=':
    case '-':
    case '_': {
      if (!o.zoom || !hits.span) return null
      const { count, at } = zoomAt()
      const e = zoomBy(s, count, at, k.key === '+' || k.key === '=' ? 1.6 : 1 / 1.6)
      return e ? [e] : []
    }
    case '0':
      if (!o.zoom) return null
      return s.window ? [{ t: 'zoom', window: undefined }] : []
  }
  return null
}

/** Whether `wheel` should be the chart's: ⌘/ctrl + wheel (and the trackpad's pinch, which arrives as one) zooms. */
export function wheelZoom(s: Exploring, hits: Hits, x: number, deltaY: number): ExploreEvent | null {
  const span = hits.span
  if (!span || span.count < 2) return null
  const i = span.index(x)
  const [a, b] = span.edges(i)
  const at = i + (b > a ? (x - a) / (b - a) - 0.5 : 0)
  return zoomBy(s, span.count, at, Math.exp(-deltaY * 0.01))
}

/** Sideways wheel on a zoomed chart moves it (`deltaX` pixels over `plotWidth` pixels of window). */
export function wheelPan(s: Exploring, hits: Hits, deltaX: number, plotWidth: number): ExploreEvent | null {
  if (!s.window || !hits.span || !(plotWidth > 0)) return null
  return panWindow(s, hits.span.count, (deltaX * (s.window.to - s.window.from + 1)) / plotWidth)
}
