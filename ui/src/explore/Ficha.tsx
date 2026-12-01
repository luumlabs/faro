import { useId, useLayoutEffect, useRef, type CSSProperties } from 'react'
import { DROP, PEN } from '../art/drop.ts'
import { hatched } from '../components/chat/visual/tones.ts'
import type { Anchor } from '../components/explore/hits.ts'
import type { Readout } from '../components/explore/state.ts'
import type { Plot } from './Light.tsx'

/*
 * The ficha: what other apps call a tooltip, here a slip of raised paper with its long soft shadow and no arrow
 * (arte-de-faro.md §11.1). The label in capitals, the figure in serif (a small headline), a row per series with its
 * painted drop, and the difference in a soft ink (a chart does not know what is good). Every word in it is a text
 * node.
 *
 *   float   next to the hairline with a cursor (to its right on the left half, to its left on the right half); over
 *           the finger with a finger, its lower edge 52 px above where it touches, never under it: at the chart's top
 *           edge while that still leaves the finger clear, above the chart (over its title) only past that, and back
 *           down only once the whole lift fits again (`overFinger`), so a finger that wobbles while it reads sideways
 *           does not throw it up and down
 *   center  inside a ring: its middle says the slice instead of the total
 */

const LIFT = 52
const GAP = 12
/** Over a finger, the least room left between the ficha and where it touches before it goes above the chart. */
const CLEAR = 24

/**
 * Where a floating ficha `w` × `h` goes over a finger in a chart `W` wide, in chart pixels, and whether it is above
 * the chart; `above`: where it was a moment ago (the same finger still on the glass). `below`: room kept under the
 * stretch's drawings.
 */
export function overFinger(finger: { x: number; y: number }, box: { w: number; h: number; W: number; below?: number }, above: boolean): { left: number; top: number; above: boolean } {
  const { w, h, W, below = 0 } = box
  const left = Math.min(W - w, Math.max(0, finger.x - w / 2))
  const lifted = finger.y - LIFT - h - below
  // Above the chart it stays until the whole lift fits; inside it, until even the chart's top edge is too close.
  const up = above ? lifted < 0 : finger.y - CLEAR - h - below < 0
  return { left, top: up ? -h - 8 : Math.max(0, lifted), above: up }
}

/**
 * A series' drop of paint, coloured by the row's tone (art/drop.ts): under the pen hatch when its colour has come round
 * again; the ink diluted when its series is a wash (`shape`: a fifth bar), as the legend's drop is.
 */
function Swatch({ tone, shape = false }: { tone: number; shape?: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <svg className={`ex-sw ex-tone-${((tone % 6) + 6) % 6}${shape ? ' ex-shape' : ''}`} viewBox="0 0 24 24" focusable="false">
      <path d={DROP} />
      {hatched(tone) && (
        <>
          <clipPath id={id}>
            <path d={DROP} />
          </clipPath>
          <path className="ex-sw-pen" d={PEN} clipPath={`url(#${id})`} />
        </>
      )}
    </svg>
  )
}

export function Ficha({ readout, mode, anchor, size, plot, finger, below = 0 }: { readout: Readout | undefined; mode: 'float' | 'center'; anchor: Anchor | undefined; size: { W: number; H: number }; plot: Plot; finger?: { x: number; y: number }; below?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  // Over the finger, where it was a moment ago: above the chart or in it.
  const raised = useRef(false)
  const { W, H } = size
  useLayoutEffect(() => {
    const el = ref.current
    if (!finger) raised.current = false
    if (!el || !anchor) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    let left: number
    let top: number
    if (mode === 'center') {
      const cx = anchor.arc?.cx ?? (plot.l + W - plot.r) / 2
      const cy = anchor.arc?.cy ?? (plot.t + H - plot.b) / 2
      left = cx - w / 2
      top = cy - h / 2
    } else if (finger) {
      const at = overFinger(finger, { w, h, W, below }, raised.current)
      raised.current = at.above
      left = at.left
      top = at.top
    } else {
      left = anchor.x < W / 2 ? anchor.x + GAP : anchor.x - GAP - w
      left = Math.min(W - w, Math.max(0, left))
      // Under the stretch's own drawings when they are there.
      top = Math.max(0, plot.t + 2 + below)
    }
    el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  })
  if (!readout || !anchor) return null
  if (mode === 'center') {
    // A pie has no hole: its slip takes the one a ring of its size would have (.62 of its radius), so the pie stays.
    const r0 = anchor.arc ? (anchor.arc.r0 > 0 ? anchor.arc.r0 : anchor.arc.r1 * 0.62) : 0
    return (
      // As wide as the hole lets it, and its letters as big as the hole: in a small ring the slip still fits inside.
      <div ref={ref} className="ex-ficha ex-ficha-center" style={r0 > 0 ? ({ width: Math.round(r0 * 1.7), '--hole': `${Math.round(r0 * 2)}px` } as CSSProperties) : undefined} aria-hidden="true">
        <span className="ex-kicker">{readout.kicker}</span>
        <span className="ex-value">{readout.value}</span>
        {readout.delta && <span className="ex-delta">{readout.delta.text}</span>}
        {!readout.delta && readout.note && <span className="ex-note">{readout.note}</span>}
      </div>
    )
  }
  return (
    <div ref={ref} className="ex-ficha" data-finger={finger ? '' : undefined} aria-hidden="true">
      <span className="ex-kicker">{readout.kicker}</span>
      <span className="ex-value">{readout.value}</span>
      {readout.delta && <span className="ex-delta">{readout.delta.text}</span>}
      {readout.rows.length > 0 && (
        <span className="ex-rows">
          {readout.rows.map((row, i) => (
            <span key={i} className={`ex-row${row.strong ? ' ex-strong' : ''}`}>
              <Swatch tone={row.tone} shape={row.shape} />
              <span className="ex-name">{row.name}</span>
              <span className="ex-num">{row.value}</span>
            </span>
          ))}
        </span>
      )}
      {readout.note && <span className="ex-note">{readout.note}</span>}
    </div>
  )
}
