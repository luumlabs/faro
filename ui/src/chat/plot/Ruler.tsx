import { useEffect, useId, useMemo, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { haptic } from '../../api/platform.ts'
import { hapticGate } from '../../components/explore/gesture.ts'
import { finite, type Upright } from '../../components/chat/visual/plot.ts'
import { t } from '../../i18n/index.ts'

/*
 * La regla (diseno-visuales.md §1.6, «Acercar»; critica.md §3.2): under a zoomed chart, a strip of 18 px with the
 * whole series in faint ink and the part in view as a stroke of light, its two ends in ink. Dragged, it moves what is
 * in view; touched beside the light, it goes there; with the keys it moves one category, a whole view (Page Up,
 * Page Down) or to an end (Home, End). On the iPhone it is, with the double tap, how a finger moves a zoomed chart.
 *
 * The window itself is the kit's (explore/Explore.tsx keeps it, with the zoom of ⌘ + wheel, the pinch, the keys and
 * the double tap): the ruler moves it the way a trackpad does, with a sideways wheel on the chart, a whole number of
 * categories at a time, so there is never a second copy of what is in view. It shows only while the chart is zoomed.
 */

/** How tall the strip is, and how far its line keeps from its edges. */
const RULER_H = 18
const r1 = (v: number) => Math.round(v * 10) / 10

/** The highest thing drawn at each category (a bar's top, a line's value, a stack's sum): the series in faint ink. */
export function rulerLevels(m: Upright): (number | null)[] {
  const n = m.labels.length
  const top: (number | null)[] = new Array(n).fill(null)
  const add = (i: number, v: number | null | undefined) => {
    if (!finite(v) || i < 0 || i >= n) return
    top[i] = top[i] === null ? v : Math.max(top[i]!, v)
  }
  for (const r of m.rects) add(r.i, Math.max(r.from, r.to))
  for (const l of m.lines) l.values.forEach((v, i) => add(i, v))
  for (const l of m.layers) l.to.forEach((v, i) => add(i, v))
  return top
}

/** The whole series as a line of `width` px across the strip (gaps stay gaps). */
export function rulerPath(levels: readonly (number | null)[], width: number): string {
  const vals = levels.filter(finite)
  if (!vals.length) return ''
  const [lo, hi] = [Math.min(...vals), Math.max(...vals)]
  const n = levels.length
  const x = (i: number) => ((i + 0.5) / n) * width
  const y = (v: number) => RULER_H - 3 - (hi > lo ? ((v - lo) / (hi - lo)) * (RULER_H - 7) : (RULER_H - 7) / 2)
  let d = ''
  let open = false
  levels.forEach((v, i) => {
    if (!finite(v)) {
      open = false
      return
    }
    d += `${open ? 'L' : 'M'}${r1(x(i))} ${r1(y(v))}`
    open = true
  })
  return d
}

export interface RulerProps {
  m: Upright
  /** The categories in view now (the kit's window), from ≤ to. */
  window: { from: number; to: number }
  /** The words of each category, as the axis writes them (for what a screen reader hears). */
  labels: string[]
  /** Where the plot is in the chart: its left edge and its width, in px; the ruler stands right under it. */
  left: number
  width: number
  /** The chart's surface: where the kit listens for the wheel. */
  surface: () => HTMLElement | null
}

export function Ruler({ m, window: win, labels, left, width, surface }: RulerProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const n = m.labels.length
  const levels = useMemo(() => rulerLevels(m), [m])
  const line = useMemo(() => rulerPath(levels, width), [levels, width])
  // What is in view as the ruler last asked for it: a drag asks again before the chart has drawn the last answer.
  const now = useRef(win)
  const drag = useRef<{ id: number; grab: number } | undefined>(undefined)
  const gate = useRef(hapticGate())
  useEffect(() => {
    if (!drag.current) now.current = win
  }, [win])
  const size = win.to - win.from
  const x0 = (win.from / n) * width
  const x1 = ((win.to + 1) / n) * width

  /** Moves what is in view so it starts at category `from` (inside the chart), as a sideways wheel on the chart. */
  const slide = (from: number, by?: 'touch') => {
    const cur = now.current
    const span = cur.to - cur.from
    const want = Math.max(0, Math.min(n - 1 - span, Math.round(from)))
    const step = want - cur.from
    const el = surface()
    if (!step || !el) return
    // The kit moves `deltaX × (categories in view) / plot width` categories: this many pixels move exactly `step`.
    el.dispatchEvent(new WheelEvent('wheel', { deltaX: (step * width) / (span + 1), deltaY: 0, bubbles: true, cancelable: true }))
    now.current = { from: want, to: want + span }
    if (by === 'touch' && gate.current(want, performance.now())) void haptic('selection')
  }

  const along = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return ((e.clientX - box.left) * width) / (box.width || width)
  }
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const x = along(e)
    const cur = now.current
    const [a, b] = [(cur.from / n) * width, ((cur.to + 1) / n) * width]
    // On the light it is held where it was taken; beside it, it goes there first, its middle under the pointer.
    const grab = x >= a - 4 && x <= b + 4 ? x - a : (b - a) / 2
    if (!(x >= a - 4 && x <= b + 4)) slide((x - grab) / (width / n), e.pointerType === 'touch' ? 'touch' : undefined)
    drag.current = { id: e.pointerId, grab }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.id !== e.pointerId) return
    slide((along(e) - drag.current.grab) / (width / n), e.pointerType === 'touch' ? 'touch' : undefined)
  }
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = undefined
    now.current = win
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = now.current.from
    const page = size + 1
    const to: Record<string, number> = { ArrowLeft: from - 1, ArrowDown: from - 1, ArrowRight: from + 1, ArrowUp: from + 1, PageDown: from - page, PageUp: from + page, Home: 0, End: n }
    if (e.metaKey || e.ctrlKey || e.altKey || !(e.key in to)) return
    e.preventDefault()
    slide(to[e.key]!)
  }
  const said = t('explorar.tramo', { from: labels[win.from] ?? '', to: labels[win.to] ?? '' })
  return (
    <div
      className="pl-ruler"
      style={{ marginLeft: left, width }}
      role="slider"
      tabIndex={0}
      aria-label={t('visual.regla')}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, n - 1 - size)}
      aria-valuenow={win.from}
      aria-valuetext={said}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    >
      <svg className="pl-ruler-ink" width={width} height={RULER_H} viewBox={`0 0 ${width} ${RULER_H}`} aria-hidden="true" focusable="false">
        <line className="pl-ruler-base" x1={0} x2={width} y1={RULER_H - 0.5} y2={RULER_H - 0.5} />
        {line && <path className="pl-ruler-line" d={line} />}
        <path className="pl-ruler-end" d={`M${r1(x0)} 1L${r1(x0)} ${RULER_H - 1}M${r1(x1)} 1L${r1(x1)} ${RULER_H - 1}`} />
      </svg>
      {/* The light over the part in view: a stroke of --wash-light whose ends fade, in the light's own blend. */}
      <svg className="pl-ruler-light" width={width} height={RULER_H} viewBox={`0 0 ${width} ${RULER_H}`} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={`${uid}w`} gradientUnits="userSpaceOnUse" x1={r1(x0)} x2={r1(Math.max(x0 + 1, x1))} y1={0} y2={0}>
            <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0.15" />
            <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.6" />
            <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.6" />
            <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0.15" />
          </linearGradient>
        </defs>
        <rect className="pl-ruler-window" x={r1(x0)} y={1} width={r1(Math.max(2, x1 - x0))} height={RULER_H - 2} rx={3} fill={`url(#${uid}w)`} />
      </svg>
    </div>
  )
}
