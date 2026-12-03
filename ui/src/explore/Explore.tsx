import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { haptic } from '../api/platform.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { GESTURE, gesture, hapticGate, IDLE, type GestureOut, type GestureState, type Pointer, type Where } from '../components/explore/gesture.ts'
import { spotKey, type Hits } from '../components/explore/hits.ts'
import { EMPTY, explore, onGesture, onKey, wheelPan, wheelZoom, type By, type ExploreEvent, type Exploring, type Readout } from '../components/explore/state.ts'
import { t } from '../i18n/index.ts'
import { Ficha } from './Ficha.tsx'
import { Light, type Kind, type Plot } from './Light.tsx'
import '../styles/explore.css'

export type { Kind, Plot }

/*
 * The one layer that makes a chart explorable, for every chart of the chat (critica.md §3.3): it listens to the
 * mouse, the pen, the fingers and the keys, turns them into what she is looking at (components/explore: gesture.ts →
 * state.ts), and draws the light over the chart (Light.tsx) and the ficha (Ficha.tsx). The chart underneath is
 * `children`, drawn once by its owner and never again while she explores: only the few nodes of the light and the
 * ficha change.
 *
 * To a screen reader a chart is one tab stop: a slider when it is one series along time (VoiceOver on the iPhone
 * moves it with a swipe up or down), a group with its own description otherwise, and a polite live region that
 * speaks only with the keys, when something is picked and when a stretch is marked. Nothing here is stored.
 *
 * What a host can count on:
 *   - `onChange` is called when what she looks at changes, or what it reads (new data under the same light); not
 *     because `read` is a new function. An owner may write `read` inline and keep the readout in its own state.
 *   - Esc lets go in order (the stretch, what is picked, the light) and, while it lets go of something, the chart
 *     calls preventDefault on it. A host that closes on Esc (a large view, a sheet) listens in the bubble phase, not
 *     the capture phase, and leaves alone an Esc that is `defaultPrevented`: the chart's comes first, the host's when
 *     the chart holds nothing.
 *   - A drawn control that goes away when used (stop looking, closer, all) gives the focus back to the chart.
 *   - A tap or a click elsewhere lets go of what is picked, but not one inside the nearest `[data-ex-scope]` round the
 *     chart: what an owner lays beside it (a legend, a ruler) is the chart's own.
 *   - A zoom says what is now in view, the way a stretch is said (`read` given the window as a stretch).
 */

export interface ExploreProps {
  hits: Hits
  size: { W: number; H: number }
  /** The plot's margins inside `size`: the data are between them. */
  plot: Plot
  read: (s: Exploring) => Readout | undefined
  kind: Kind
  where: Where
  /** float: the paper slip; center: a ring writes it in its middle; none: the caller shows it (a calendar, say). */
  ficha?: 'float' | 'center' | 'none'
  zoom?: boolean
  maxPicked?: 1 | 2
  onChange?: (s: Exploring, r: Readout | undefined) => void
  /** The chart's name for a screen reader (the slider and the group carry it). */
  label?: string
  /** The static plot, never drawn again by exploring. */
  children: ReactNode
}

const pointerOf = (e: ReactPointerEvent): Pointer => (e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse')
/** Who lit it: a pen on the glass is a finger; above it, a cursor. */
const byOf = (p: Pointer, contact: boolean): By => (p === 'mouse' ? 'mouse' : p === 'pen' && !contact ? 'pen' : 'touch')
/** Came by the keyboard (a click focuses it too, and wears no ring). */
function focusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible')
  } catch {
    return true
  }
}
/** The height the stretch's drawings take above it (the ficha goes under them). */
const TOOLS_H = 34
/** The live region waits this long, so a quick walk with the keys says only where it stopped. */
const SPEAK_MS = 160

export function Explore(p: ExploreProps) {
  const { hits, size, plot, read, kind, where, zoom = false, maxPicked = 2, label, children } = p
  const ficha = p.ficha ?? 'float'
  const { W, H } = size
  const uid = useId()
  const root = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const [s, setS] = useState<Exploring>(EMPTY)
  const now = useRef(s)
  const g = useRef<GestureState>(IDLE)
  const [drag, setDrag] = useState<{ x0: number; x1: number }>()
  const [finger, setFinger] = useState<{ x: number; y: number }>()
  const [keyed, setKeyed] = useState(false)
  const [said, setSaid] = useState('')
  const gate = useRef(hapticGate())
  const cursor = useRef<{ x: number; y: number }>(undefined)
  const tick = useRef<ReturnType<typeof setTimeout>>(undefined)
  const speak = useRef<ReturnType<typeof setTimeout>>(undefined)
  const props = useRef(p)
  props.current = p

  // One series along time is a slider; anything with more than one way to walk is a group.
  const sliderRange = useMemo(() => {
    if (kind !== 'continuous') return undefined
    const first = hits.step(undefined, 'first')
    const last = hits.step(undefined, 'last')
    if (first?.k === 'cat' && last?.k === 'cat' && !hits.step(first, 'up') && !hits.step(first, 'down')) return { first, last }
    return undefined
  }, [hits, kind])
  const slider = !!sliderRange

  const sliding = useRef(slider)
  sliding.current = slider

  // The live region: with the keys, and when something is picked or a stretch is marked; never for a cursor.
  // Picking and marking say what is held (not what the cursor happens to be on); the keys, what is lit; a zoom, what
  // is now in view, as a stretch is said.
  const announce = useCallback((st: Exploring, why: 'key' | 'pick' | 'range' | 'view') => {
    if (why === 'key' && sliding.current) return // the slider's own value says it
    const count = props.current.hits.span?.count ?? 0
    const view = st.window ?? (count > 1 ? { from: 0, to: count - 1 } : undefined)
    const held = why === 'view' ? (view ? props.current.read({ picked: [], range: view, solo: st.solo, window: st.window }) : undefined) : why === 'key' ? props.current.read(st) : props.current.read({ ...st, lit: undefined })
    const words = why === 'pick' && !st.picked.length && !st.range ? t('explorar.nadaElegido') : (held?.spoken ?? '')
    clearTimeout(speak.current)
    speak.current = setTimeout(() => setSaid(words), SPEAK_MS)
  }, [])

  const apply = useCallback(
    (events: ExploreEvent[], why?: 'key' | 'pick' | 'range') => {
      const before = now.current
      let next = before
      for (const e of events) next = explore(next, e, { maxPicked })
      const changed = next !== before
      if (changed) {
        now.current = next
        setS(next)
      }
      // A stretch that settles where the drag already had it changes nothing, and is still worth saying. What zooms
      // (a double tap on a stretch, + − 0) says what is in view instead.
      const zoomed = changed && next.window !== before.window
      if (why && (changed || why === 'range')) announce(next, zoomed ? 'view' : why)
      return changed
    },
    [maxPicked, announce],
  )

  // What it reads, kept while the words are the same: an owner that writes `read` inline gives a new function at
  // every render of its own, and a readout it keeps in its state must not come back as news (it would draw again,
  // and tell it again, without end).
  const fresh = useMemo(() => read(s), [read, s])
  const words = JSON.stringify(fresh ?? null)
  const readout = useMemo(() => fresh, [words])

  useEffect(() => {
    props.current.onChange?.(s, readout)
  }, [s, readout])

  useEffect(
    () => () => {
      clearTimeout(speak.current)
      clearTimeout(tick.current)
    },
    [],
  )

  // Exploring is in pixels of the chart, whatever CSS does to it (a deck scales its slides).
  const local = (e: { clientX: number; clientY: number }) => {
    const { W: w, H: h } = props.current.size
    const box = surface.current!.getBoundingClientRect()
    return { x: ((e.clientX - box.left) * w) / (box.width || w), y: ((e.clientY - box.top) * h) / (box.height || h) }
  }

  const handle = (out: GestureOut | null, by: By, at: { x: number; y: number }, armed: boolean) => {
    if (!out) return
    const cur = now.current
    if (out.kind === 'range') setDrag(out.done ? undefined : { x0: out.x0, x1: out.x1 })
    if (by === 'touch') setFinger(out.kind === 'read' ? at : undefined)
    const events = onGesture(cur, out, hits, { by, zoom })
    const changed = apply(events, out.kind === 'pick' || out.kind === 'double' ? 'pick' : out.kind === 'range' && out.done ? 'range' : undefined)
    if (by !== 'touch') return
    const spot = now.current.lit?.spot
    if (armed) {
      // A deck strip stops under a held finger: a light tap, which also counts as feeling the datum under it.
      void haptic('light')
      if (spot) gate.current(spotKey(spot), performance.now())
    } else if (out.kind === 'read') {
      if (spot && gate.current(spotKey(spot), performance.now())) void haptic('selection')
    } else if ((out.kind === 'pick' || out.kind === 'double') && changed) void haptic('light')
  }

  const feed = (type: 'down' | 'move' | 'up' | 'cancel' | 'leave', e: ReactPointerEvent) => {
    const pointer = pointerOf(e)
    // The browser moves a resting cursor by itself when what is under it changes: with the keys in charge, a cursor
    // that has not really moved does not take the light back.
    const last = cursor.current
    if (pointer === 'mouse') cursor.current = { x: e.clientX, y: e.clientY }
    if (type === 'move' && pointer === 'mouse' && now.current.lit?.by === 'key' && last && Math.abs(last.x - e.clientX) < 1 && Math.abs(last.y - e.clientY) < 1) return
    const at = local(e)
    const before = g.current.mode
    const step = gesture(g.current, { type, id: e.pointerId, x: at.x, y: at.y, t: e.timeStamp, pointer, buttons: e.buttons }, where)
    g.current = step.state
    const contact = pointer !== 'mouse' && (type === 'down' || e.buttons > 0 || step.state.mode !== 'hover')
    handle(step.out, byOf(pointer, contact), at, before === 'down' && step.state.mode === 'read' && where === 'deck')
    if (pointer !== 'mouse' && type === 'down' && step.state.mode === 'down') {
      // Held still long enough, the light comes on under the finger (and a deck strip stops moving).
      clearTimeout(tick.current)
      const id = e.pointerId
      const t0 = e.timeStamp
      tick.current = setTimeout(() => {
        const held = g.current.touches[id]
        if (!held || g.current.mode !== 'down') return
        const out = gesture(g.current, { type: 'tick', id, x: held.x, y: held.y, t: t0 + GESTURE.armMs, pointer, buttons: 1 }, where)
        g.current = out.state
        handle(out.out, 'touch', held, out.state.mode === 'read' && props.current.where === 'deck')
      }, GESTURE.armMs + 10)
    }
    if (type === 'up' || type === 'cancel') clearTimeout(tick.current)
  }

  // What React cannot do passively: stop the page zooming on ⌘ + wheel (and the trackpad's pinch), move a zoomed
  // chart with the sideways wheel, keep a deck strip still while a held finger reads, and keep iOS from zooming the
  // page under two fingers. A listener that may hold a scroll back makes the browser wait for it, so the wheel's is
  // there only on a chart that zooms and the finger's only in a deck strip: anywhere else the page scrolls at once.
  useEffect(() => {
    const el = surface.current
    if (!el) return
    // A trackpad sends many small steps; the window moves by whole categories. The steps add up until they move it
    // (else a slow pinch would round back to where it was, step after step), and a pause starts the sum again.
    let sum = { zoom: 0, pan: 0, at: 0 }
    const wheel = (e: WheelEvent) => {
      const at = local(e)
      if (e.timeStamp - sum.at > 400) sum = { zoom: 0, pan: 0, at: e.timeStamp }
      sum.at = e.timeStamp
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        sum.zoom += e.deltaY
        const ev = wheelZoom(now.current, props.current.hits, at.x, sum.zoom)
        if (ev) {
          sum.zoom = 0
          apply([ev])
        }
        return
      }
      if (now.current.window && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault()
        const { plot: m, size: z } = props.current
        sum.pan += e.deltaX
        const ev = wheelPan(now.current, props.current.hits, sum.pan, z.W - m.l - m.r)
        if (ev) {
          sum.pan = 0
          apply([ev])
        }
      }
    }
    const touchmove = (e: TouchEvent) => {
      if (g.current.mode === 'read' || g.current.mode === 'two') e.preventDefault()
    }
    const gesturestart = (e: Event) => e.preventDefault()
    if (zoom) el.addEventListener('wheel', wheel, { passive: false })
    if (where === 'deck') el.addEventListener('touchmove', touchmove, { passive: false })
    el.addEventListener('gesturestart', gesturestart)
    return () => {
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('touchmove', touchmove)
      el.removeEventListener('gesturestart', gesturestart)
    }
  }, [apply, zoom, where])

  // A tap or a click anywhere else lets go of what is picked; scrolling the page to read on does not (the browser
  // cancels a pointer it scrolls with, and a tap does not move).
  const holding = s.picked.length > 0 || !!s.range
  useEffect(() => {
    if (!holding) return
    let down: { id: number; x: number; y: number } | undefined
    const start = (e: PointerEvent) => {
      const own = root.current?.closest('[data-ex-scope]') ?? root.current
      down = own && e.target instanceof Node && !own.contains(e.target) ? { id: e.pointerId, x: e.clientX, y: e.clientY } : undefined
    }
    const end = (e: PointerEvent) => {
      if (down && e.pointerId === down.id && Math.hypot(e.clientX - down.x, e.clientY - down.y) <= GESTURE.slop * 2) apply([{ t: 'clear' }])
      down = undefined
    }
    const cancel = () => (down = undefined)
    document.addEventListener('pointerdown', start, true)
    document.addEventListener('pointerup', end, true)
    document.addEventListener('pointercancel', cancel, true)
    return () => {
      document.removeEventListener('pointerdown', start, true)
      document.removeEventListener('pointerup', end, true)
      document.removeEventListener('pointercancel', cancel, true)
    }
  }, [holding, apply])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    const events = onKey(now.current, { key: e.key, shift: e.shiftKey, mod: e.metaKey || e.ctrlKey || e.altKey }, hits, { slider, zoom })
    if (!events) return
    e.preventDefault()
    setKeyed(true)
    setFinger(undefined)
    const why = events.some((x) => x.t === 'pick') ? 'pick' : events.some((x) => x.t === 'range') ? 'range' : 'key'
    apply(events, why)
  }

  const lit = s.lit?.spot
  const shown = lit ?? s.picked.at(-1)
  const area = { x0: plot.l, y0: plot.t, x1: W - plot.r, y1: H - plot.b }
  const band = !drag && s.range && hits.span ? { x0: hits.span.edges(s.range.from)[0], x1: hits.span.edges(s.range.to)[1] } : undefined
  const span = drag ? { x0: Math.min(drag.x0, drag.x1), x1: Math.max(drag.x0, drag.x1) } : band
  // A stretch's ficha stands by the stretch, under its two drawings; anything else, by what is lit or picked.
  const anchor = span ? { x: (Math.max(area.x0, span.x0) + Math.min(area.x1, span.x1)) / 2, y: area.y0, box: { x0: span.x0, y0: area.y0, x1: span.x1, y1: area.y1 } } : shown ? hits.anchor(shown) : undefined
  const count = hits.span?.count ?? 0
  const standing = sliderRange && (lit?.k !== 'cat' || lit.i > sliderRange.last.i ? sliderRange.last : lit.i < sliderRange.first.i ? sliderRange.first : undefined)
  const value = standing?.i ?? (slider && lit?.k === 'cat' ? lit.i : undefined)
  const valuetext = slider ? (standing ? read({ ...s, lit: { spot: standing, by: 'key' } })?.spoken : readout?.spoken) : undefined
  const how = zoom ? `${t('explorar.comoRecorrer')} ${t('explorar.comoAcercar')}` : t('explorar.comoRecorrer')
  const bare = (e: ReactPointerEvent) => e.stopPropagation()
  // A drawn control goes once used (its stretch or its window goes with it). If the focus was on it, it goes back to
  // the chart instead of falling to the page; a click that left the focus somewhere else (Safari's) leaves it there.
  const tool = (events: () => ExploreEvent[]) => (e: ReactMouseEvent<HTMLButtonElement>) => {
    const had = e.currentTarget === document.activeElement
    apply(events())
    if (!had) return
    surface.current?.focus({ preventScroll: true })
    // Pressed with a key (or VoiceOver): the keys are in charge, and the ring says so.
    if (e.detail === 0) setKeyed(true)
  }

  return (
    <div ref={root} className="ex" style={{ width: W, height: H }}>
      <div
        ref={surface}
        className="ex-surface"
        data-where={where}
        data-dragging={drag ? '' : undefined}
        data-ring={keyed && s.lit?.by === 'key' ? '' : undefined}
        style={{ width: W, height: H, touchAction: where === 'deck' ? 'pan-x pan-y' : 'pan-y' }}
        tabIndex={0}
        role={slider ? 'slider' : 'group'}
        aria-roledescription={slider ? undefined : t('explorar.grafica')}
        aria-label={label}
        aria-describedby={`${uid}how`}
        aria-valuemin={sliderRange?.first.i}
        aria-valuemax={sliderRange?.last.i}
        aria-valuenow={value}
        aria-valuetext={valuetext}
        onPointerDown={(e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return
          if (e.pointerType === 'mouse') e.currentTarget.setPointerCapture?.(e.pointerId)
          feed('down', e)
        }}
        onPointerMove={(e) => feed('move', e)}
        onPointerUp={(e) => feed('up', e)}
        onPointerCancel={(e) => feed('cancel', e)}
        onPointerLeave={(e) => feed('leave', e)}
        onKeyDown={onKeyDown}
        onFocus={(e) => setKeyed(focusVisible(e.currentTarget))}
        onBlur={() => {
          setKeyed(false)
          if (now.current.lit?.by === 'key') apply([{ t: 'light', spot: undefined, by: 'key' }])
        }}
      >
        {children}
        <Light state={s} hits={hits} size={size} plot={plot} kind={kind} drag={drag} focus={keyed} />
      </div>
      {ficha !== 'none' && <Ficha readout={readout} mode={ficha} anchor={anchor} size={size} plot={plot} finger={s.lit?.by === 'touch' && !span ? finger : undefined} below={band ? TOOLS_H : 0} />}
      {band && (
        <div className="ex-tools" style={{ transform: `translate(${Math.round((Math.max(area.x0, band.x0) + Math.min(area.x1, band.x1)) / 2)}px, ${Math.round(area.y0 + 6)}px)` }} onPointerDown={bare}>
          {zoom && count > 1 && (
            <button type="button" className="ex-btn" aria-label={t('explorar.acercar')} title={t('explorar.acercar')} onClick={tool(() => onGesture(now.current, { kind: 'double', x: (band.x0 + band.x1) / 2, y: area.y0 + 1 }, hits, { by: 'mouse', zoom }))}>
              <ControlArt name="closer" />
            </button>
          )}
          <button type="button" className="ex-btn" aria-label={t('explorar.dejarDeMirar', { what: readout?.kicker ?? '' })} title={t('explorar.dejarDeMirar', { what: readout?.kicker ?? '' })} onClick={tool(() => [{ t: 'escape' }])}>
            <ControlArt name="close" />
          </button>
        </div>
      )}
      {zoom && s.window && (
        <div className="ex-tools ex-tools-end" style={{ transform: `translate(${Math.round(area.x1)}px, ${Math.round(area.y0 - 2)}px)` }} onPointerDown={bare}>
          <button type="button" className="ex-btn" aria-label={t('explorar.verTodo')} title={t('explorar.verTodo')} onClick={tool(() => [{ t: 'zoom', window: undefined }])}>
            <ControlArt name="all" />
          </button>
        </div>
      )}
      <p id={`${uid}how`} className="sr">
        {how}
      </p>
      <p className="sr" aria-live="polite">
        {said}
      </p>
    </div>
  )
}
