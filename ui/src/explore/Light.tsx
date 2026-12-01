import { Fragment, useId } from 'react'
import type { Anchor, Box, Hits, Spot } from '../components/explore/hits.ts'
import type { Exploring } from '../components/explore/state.ts'

/*
 * The three layers over a chart while she explores it (diseno-visuales.md §1.1, critica.md §3.1), each in its own
 * <svg> over the plot, which is never drawn again:
 *
 *   ink    (.ex-ink)    the hairline, the dot with its paper edge, the ink brush under what is picked, the stretch's
 *                       two edges, and the keyboard's ring of --lamp (the only place the lamp appears)
 *   light  (.ex-light)  the lighthouse's beam on the datum and the stretch's band of light; its blend is
 *                       var(--light-blend) on this element alone (multiply by day, screen by night)
 *   veil   (.ex-veil)   paper over what is not being looked at, at 1 − --retire, with a soft hole where the light is;
 *                       only over the data area, never over the axes and their figures
 *
 * The beam is the lighthouse's own (Lighthouse.tsx:30-31): the main cone opens upwards from the datum (34 of 150)
 * and the one behind, narrower (22 of 150) and at .6, downwards; the same radial gradient, .85 → .22 → 0. It moves
 * with a transform, so a cursor slides from datum to datum and a finger is followed 1:1. On a ring the light comes
 * from the centre and falls on the slice: it starts just past the ring's inner edge (a painted rim trembles about
 * it), brightest there, and the hole stays paper.
 *
 * A beam never draws a line across a shape: both its sides are feathered (a gradient across its width, nothing at the
 * edge and all of it by a quarter of the way in), and over a bar it stands on the bar's top and rises from there, so the
 * lit bar shows its own paint at full strength and the light falls on the paper over it (a beam multiplied over a
 * painted bar would cut it in two colours along the cone's edge).
 */

export type Kind = 'categorical' | 'continuous' | 'lying' | 'radial' | 'free'
export type Plot = { l: number; t: number; r: number; b: number }

/** The lighthouse's beam: the front cone 34 wide for 150 long, the one behind 22. */
const FRONT = 34 / 150
const BACK = 22 / 150
/** The soft edge of the veil's hole, in pixels. */
const FEATHER = 10
/** How much a beam over a bar opens as it rises: each side moves out by this much of its length. */
const BEAM_OPENS = 0.2
/** The reach of a feather's mask, in pixels: past any chart. */
const REACH = 4000
/** How far up a beam that stands on a bar fades in from the bar's top, in pixels. */
const FOOT = 10
/** The feather of a beam's two sides, in pixels across: a quarter of its width, never less than 6 nor more than 16. */
const feather = (across: number) => Math.min(16, Math.max(6, across * 0.25))
/** A round glow on a loose point (scatter). */
const GLOW = 26
/** The lantern's own glow round a datum on a line (Finanzas §3.1: a circle of 11, .7 → 0). */
const LANTERN = 11
/** How far past a ring's outer edge its light reaches. */
const RIM = 16
/**
 * How far past a ring's inner edge its light starts: the rim of a slice painted by hand (art/paint-data.ts,
 * `HAND.chart`) moves up to 1.4 × 1.1 px either way, with its 0.9 px edge of water. Inside that the hole is paper.
 */
const HOLE = 2.5

const r1 = (v: number) => Math.round(v * 10) / 10

/**
 * An open arc (radians clockwise from 12), as straight steps of at most 6°, either way round: the brush along a
 * picked slice, and the edges of a slice's light and of its ring.
 */
function arcLine(cx: number, cy: number, r: number, from: number, to: number): string {
  const n = Math.max(2, Math.ceil((Math.abs(to - from) * 180) / Math.PI / 6))
  let d = ''
  for (let i = 0; i <= n; i++) {
    const a = from + ((to - from) * i) / n
    d += `${i ? 'L' : 'M'}${r1(cx + r * Math.sin(a))} ${r1(cy - r * Math.cos(a))}`
  }
  return d
}

/** Where a ring's light starts for its hole of radius `r0` (a pie, 0: from the centre). */
const inner = (r0: number) => (r0 > 0 ? r0 + HOLE : 0)

/**
 * A wedge over a slice out to `r`, as straight steps (no arc command anywhere in the kit): from the centre, or, with
 * `inner`, from that radius (a ring's slice without its share of the hole).
 */
function wedge(cx: number, cy: number, r: number, from: number, to: number, inner = 0): string {
  const outer = arcLine(cx, cy, r, from, to)
  if (!(inner > 0)) return `M${r1(cx)} ${r1(cy)}L${outer.slice(1)}Z`
  // Back along the inner edge: the same steps, joined to the outer ones by a line.
  const back = arcLine(cx, cy, inner, to, from).replace(/^M/, 'L')
  return `${outer}${back}Z`
}

interface Props {
  state: Exploring
  hits: Hits
  size: { W: number; H: number }
  plot: Plot
  kind: Kind
  /** The stretch being dragged, in pixels, 1:1 under the pointer (before it settles on whole categories). */
  drag?: { x0: number; x1: number }
  /** The keyboard is on the chart: the lit datum wears the ring of --lamp. */
  focus?: boolean
}

export function Light({ state, hits, size, plot, kind, drag, focus }: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const { W, H } = size
  const area: Box = { x0: plot.l, y0: plot.t, x1: W - plot.r, y1: H - plot.b }
  const pw = Math.max(0, area.x1 - area.x0)
  const ph = Math.max(0, area.y1 - area.y0)
  const lit = state.lit?.spot
  const picked = state.picked
  const anchor = (s: Spot) => hits.anchor(s)
  // The stretch: 1:1 while dragged; then on whole categories.
  const band = drag ? { x0: Math.min(drag.x0, drag.x1), x1: Math.max(drag.x0, drag.x1), settled: false } : state.range && hits.span ? { x0: hits.span.edges(state.range.from)[0], x1: hits.span.edges(state.range.to)[1], settled: true } : undefined
  const bandIn = band && { x0: Math.max(area.x0, band.x0), x1: Math.min(area.x1, band.x1), settled: band.settled }
  // The beam falls on what is lit; with nothing lit, on the last thing picked, held at .55.
  const beamSpot = lit ?? picked.at(-1)
  const beam = beamSpot ? anchor(beamSpot) : undefined
  const held = !lit && !!beamSpot
  const looking = !!(lit || picked.length || bandIn)
  const veiled = looking && (kind === 'categorical' || kind === 'lying' || kind === 'radial')
  const holes: Anchor[] = bandIn ? [] : [...(lit ? [anchor(lit)] : []), ...picked.filter((p) => !lit || !hits.same(p, lit)).map(anchor)]
  const by = state.lit?.by ?? 'mouse'
  return (
    <>
      {veiled && (
        <svg className="ex-veil" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <defs>
            <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x={0} y={0} width={W} height={H}>
              <rect x={area.x0} y={area.y0} width={pw} height={ph} fill="#fff" />
              {bandIn && <Hole id={`${uid}r`} box={{ x0: bandIn.x0, y0: area.y0, x1: bandIn.x1, y1: area.y1 }} along="x" />}
              {holes.map((a, i) =>
                kind === 'radial' && a.arc ? (
                  <path key={i} d={wedge(a.arc.cx, a.arc.cy, a.arc.r1 + 4, a.arc.from, a.arc.to)} fill="#000" />
                ) : kind === 'lying' ? (
                  <Hole key={i} id={`${uid}h${i}`} box={{ x0: area.x0, y0: a.box.y0, x1: area.x1, y1: a.box.y1 }} along="y" />
                ) : (
                  <Hole key={i} id={`${uid}h${i}`} box={{ x0: a.box.x0, y0: area.y0, x1: a.box.x1, y1: area.y1 }} along="x" />
                ),
              )}
            </mask>
          </defs>
          <rect className="ex-veil-paper" x={area.x0} y={area.y0} width={pw} height={ph} mask={`url(#${uid}m)`} />
        </svg>
      )}
      <svg className="ex-light" data-on={beam || bandIn ? '' : undefined} data-by={by} data-held={held ? '' : undefined} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          <clipPath id={`${uid}c`}>
            <rect x={area.x0} y={area.y0} width={pw} height={ph} />
          </clipPath>
          <Beam id={`${uid}b`} r={kind === 'free' ? GLOW : kind === 'radial' && beam?.arc ? beam.arc.r1 + RIM : kind === 'categorical' ? (beam ? beam.y - area.y0 : ph) : kind === 'lying' ? (beam ? area.x1 - beam.x : pw) : ph} from={kind === 'radial' && beam?.arc ? inner(beam.arc.r0) : 0} />
          <Beam id={`${uid}g`} r={LANTERN} />
          <linearGradient id={`${uid}s`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0" />
            <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g clipPath={kind === 'radial' ? undefined : `url(#${uid}c)`}>
          {bandIn && bandIn.x1 > bandIn.x0 && (
            <rect className="ex-band" data-settled={bandIn.settled ? '' : undefined} x={0} y={area.y0} width={1} height={ph} fill={`url(#${uid}s)`} style={{ transform: `translateX(${r1(bandIn.x0)}px) scaleX(${r1(bandIn.x1 - bandIn.x0)})` }} />
          )}
          {/* A stretch is its own light: while it shows, the beam rests. */}
          {beam && !bandIn && <BeamShape id={`${uid}b`} glow={`${uid}g`} uid={uid} kind={kind} a={beam} area={area} />}
        </g>
      </svg>
      <svg className="ex-ink" data-by={by} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          {picked.map((p, i) => {
            const m = brushOf(kind, anchor(p), area)
            return (
              <linearGradient key={i} id={`${uid}p${i}`} gradientUnits="userSpaceOnUse" x1={m.x0} x2={m.x1} y1={m.y} y2={m.y}>
                <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
                <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
                <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
                <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
              </linearGradient>
            )
          })}
        </defs>
        {band && (
          <g className="ex-edges">
            <line x1={r1(band.x0)} x2={r1(band.x0)} y1={area.y0} y2={area.y1} />
            <line x1={r1(band.x1)} x2={r1(band.x1)} y1={area.y0} y2={area.y1} />
          </g>
        )}
        {picked.map((p, i) => {
          const a = anchor(p)
          return (
            <g key={`p${i}`} className="ex-picked">
              {(kind === 'continuous' || kind === 'free') && <Pin a={a} area={area} kind={kind} />}
              <Brush kind={kind} a={a} area={area} fill={`url(#${uid}p${i})`} />
            </g>
          )
        })}
        {beam && !held && !band && (kind === 'categorical' || kind === 'continuous' || kind === 'free') && <Pin a={beam} area={area} kind={kind} hair />}
        {focus && lit && state.lit?.by === 'key' && <Ring kind={kind} a={anchor(lit)} />}
      </svg>
    </>
  )
}

/**
 * The beam's gradient: the lighthouse's (.85 → .22 → 0), round the vertex, `r` long. With `from` (a ring's inner
 * edge) the same fall-off is laid between `from` and `r`, so it is brightest where the slice begins.
 */
function Beam({ id, r, from = 0 }: { id: string; r: number; from?: number }) {
  const R = Math.max(1, r1(r))
  const o = Math.min(0.9, Math.max(0, from / R))
  const at = (f: number) => String(Math.round((o + (1 - o) * f) * 1000) / 1000)
  return (
    <radialGradient id={id} cx="0" cy="0" r={R} gradientUnits="userSpaceOnUse">
      <stop offset={at(0)} stopColor="var(--wash-light)" stopOpacity="0.85" />
      <stop offset={at(0.55)} stopColor="var(--wash-light)" stopOpacity="0.22" />
      <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
    </radialGradient>
  )
}

function BeamShape({ id, glow, uid, kind, a, area }: { id: string; glow: string; uid: string; kind: Kind; a: Anchor; area: Box }) {
  const fill = `url(#${id})`
  if (kind === 'radial' && a.arc) {
    // From the ring's centre over the slice, from its inner edge out: the gradient sits on the centre (drawn in
    // place) and the hole is left as paper.
    const { cx, cy, r0, r1: R, from, to } = a.arc
    return (
      <g className="ex-beam" style={{ transform: `translate(${r1(cx)}px, ${r1(cy)}px)` }}>
        <path d={wedge(0, 0, R + RIM, from, to, inner(r0))} fill={fill} />
      </g>
    )
  }
  if (kind === 'free') {
    return (
      <g className="ex-beam" style={{ transform: `translate(${r1(a.x)}px, ${r1(a.y)}px)` }}>
        <circle r={GLOW} fill={fill} />
      </g>
    )
  }
  const lying = kind === 'lying'
  const across = lying ? a.box.y1 - a.box.y0 : a.box.x1 - a.box.x0
  if (kind === 'categorical' || lying) {
    // Over a bar the light stands on its top (a lying row: on its end) and rises from there to the plot's far edge, as
    // wide as the datum and opening a little: the paint under it keeps its own colours, and the light is on the paper.
    const len = r1(lying ? area.x1 - a.x : a.y - area.y0)
    if (!(len >= 2)) return null
    const half = r1(across / 2)
    // It opens as it goes, but no more than a datum's own width, or over thin rows (a lying bar) it would flood the ones beside it.
    const wide = r1(half + Math.min(len * BEAM_OPENS, across * 0.8))
    return (
      <g className="ex-beam" style={{ transform: `translate(${r1(a.x)}px, ${r1(a.y)}px)${lying ? ' rotate(90deg)' : ''}` }}>
        <Feather uid={uid} near={half} far={wide} len={len} across={across} foot />
        <g mask={`url(#${uid}fb)`}>
          <g mask={`url(#${uid}fl)`}>
            <path d={`M${-half} 0L${-wide} ${-len}L${wide} ${-len}L${half} 0Z`} fill={fill} mask={`url(#${uid}fr)`} />
          </g>
        </g>
      </g>
    )
  }
  // On a line the lantern is the datum, and both cones show: the one in front opens upwards (the lighthouse's 34 of 150),
  // the one behind, narrower and at .6, downwards. Both come to a point at the datum and are feathered at their sides.
  const L = r1(area.y1 - area.y0)
  const front = r1(Math.max(L * FRONT, (across / 2) * 1.1))
  const back = r1((front * BACK) / FRONT)
  return (
    <g className="ex-beam" style={{ transform: `translate(${r1(a.x)}px, ${r1(a.y)}px)` }}>
      <Feather uid={uid} near={0} far={front} len={L} across={front * 2} />
      <g mask={`url(#${uid}fl)`}>
        <path d={`M0 0L${-front} ${-L}L${front} ${-L}Z`} fill={fill} mask={`url(#${uid}fr)`} />
      </g>
      <Feather uid={`${uid}k`} near={0} far={back} len={L} across={back * 2} down />
      <g mask={`url(#${uid}kfl)`} opacity="0.6">
        <path d={`M0 0L${-back} ${L}L${back} ${L}Z`} fill={fill} mask={`url(#${uid}kfr)`} />
      </g>
      <circle r={LANTERN} fill={`url(#${glow})`} />
    </g>
  )
}

/**
 * The soft edges of a beam: for each side, a mask whose gradient is laid across that side, nothing at the edge and all
 * of it `feather(across)` pixels in (perpendicular to the edge, so it is the same whatever the slope). A beam that
 * is masked by both sides has no hard edge anywhere for the paint under it to be cut along; at a point (a cone that
 * comes to the datum) the two soft sides meet and it fades in. With `foot` (a beam that stands on a bar), a third mask
 * softens the foot too, over the first few pixels, so the light does not begin along a straight line on the paper
 * above a bar that is shorter than the one the beam stands on. In the beam's own coordinates: the apex at the origin,
 * the axis along −y (+y for the cone behind), the edges from (±near, 0) to (±far, ∓len).
 */
function Feather({ uid, near, far, len, across, down, foot }: { uid: string; near: number; far: number; len: number; across: number; down?: boolean; foot?: boolean }) {
  const F = feather(across)
  const dy = down ? len : -len
  return (
    <defs>
      {([-1, 1] as const).map((side) => {
        // The edge's direction, and its normal pointing in to the beam's axis.
        const dx = side * (far - near)
        const norm = Math.hypot(dx, dy) || 1
        let nx = -dy / norm
        let ny = dx / norm
        if (nx * side > 0) {
          nx = -nx
          ny = -ny
        }
        const [x0, y0] = [side * near, 0]
        const name = `${uid}${side < 0 ? 'fl' : 'fr'}`
        return (
          <Fragment key={side}>
            <linearGradient id={`${name}g`} gradientUnits="userSpaceOnUse" x1={r1(x0)} y1={r1(y0)} x2={r1(x0 + F * nx)} y2={r1(y0 + F * ny)}>
              <stop offset="0" stopColor="#fff" stopOpacity="0" />
              <stop offset="1" stopColor="#fff" stopOpacity="1" />
            </linearGradient>
            <mask id={name} maskUnits="userSpaceOnUse" x={-REACH} y={-REACH} width={REACH * 2} height={REACH * 2}>
              <rect x={-REACH} y={-REACH} width={REACH * 2} height={REACH * 2} fill={`url(#${name}g)`} />
            </mask>
          </Fragment>
        )
      })}
      {foot && (
        <>
          <linearGradient id={`${uid}fbg`} gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={0} y2={-Math.min(FOOT, len * 0.4)}>
            <stop offset="0" stopColor="#fff" stopOpacity="0" />
            <stop offset="1" stopColor="#fff" stopOpacity="1" />
          </linearGradient>
          <mask id={`${uid}fb`} maskUnits="userSpaceOnUse" x={-REACH} y={-REACH} width={REACH * 2} height={REACH * 2}>
            <rect x={-REACH} y={-REACH} width={REACH * 2} height={REACH * 2} fill={`url(#${uid}fbg)`} />
          </mask>
        </>
      )}
    </defs>
  )
}

/** The veil's hole: black in the mask, fading out over FEATHER pixels at both ends (it only ever adds hole). */
function Hole({ id, box, along }: { id: string; box: Box; along: 'x' | 'y' }) {
  const x0 = box.x0 - (along === 'x' ? FEATHER : 0)
  const x1 = box.x1 + (along === 'x' ? FEATHER : 0)
  const y0 = box.y0 - (along === 'y' ? FEATHER : 0)
  const y1 = box.y1 + (along === 'y' ? FEATHER : 0)
  const length = along === 'x' ? x1 - x0 : y1 - y0
  const f = length > 0 ? Math.min(0.45, FEATHER / length) : 0
  return (
    <>
      <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={along === 'x' ? x0 : 0} x2={along === 'x' ? x1 : 0} y1={along === 'y' ? y0 : 0} y2={along === 'y' ? y1 : 0}>
        <stop offset="0" stopColor="#000" stopOpacity="0" />
        <stop offset={r1(f * 1000) / 1000} stopColor="#000" stopOpacity="1" />
        <stop offset={r1((1 - f) * 1000) / 1000} stopColor="#000" stopOpacity="1" />
        <stop offset="1" stopColor="#000" stopOpacity="0" />
      </linearGradient>
      <rect x={r1(x0)} y={r1(y0)} width={r1(x1 - x0)} height={r1(y1 - y0)} fill={`url(#${id})`} />
    </>
  )
}

/** Where the ink brush under a picked datum goes: under its label on the axis. */
function brushOf(kind: Kind, a: Anchor, area: Box): { x0: number; x1: number; y: number } {
  if (kind === 'lying') return { x0: Math.max(2, area.x0 - 64), x1: area.x0 - 6, y: r1(a.box.y1 - 1) }
  if (kind === 'radial' || a.box.y1 < area.y1 - 1) {
    // A cell (or a slice's own box): under itself.
    const w = Math.min(44, Math.max(14, (a.box.x1 - a.box.x0) * 0.8))
    return { x0: r1(a.x - w / 2), x1: r1(a.x + w / 2), y: r1(a.box.y1 - 2) }
  }
  const w = Math.min(44, Math.max(14, (a.box.x1 - a.box.x0) * 0.7))
  return { x0: r1(a.x - w / 2), x1: r1(a.x + w / 2), y: r1(area.y1 + 19) }
}

/** Picked: a stroke of ink at .55 that starts and ends in nothing (it paints itself to the right, once). */
function Brush({ kind, a, area, fill }: { kind: Kind; a: Anchor; area: Box; fill: string }) {
  if (kind === 'radial' && a.arc) return <path className="ex-brush ex-brush-arc" d={arcLine(a.arc.cx, a.arc.cy, a.arc.r1 + 5, a.arc.from + 0.04, a.arc.to - 0.04)} />
  const m = brushOf(kind, a, area)
  return <rect className="ex-brush" x={m.x0} y={r1(m.y - 1.25)} width={r1(m.x1 - m.x0)} height={2.5} rx={1.25} fill={fill} />
}

/** The hairline from the datum to the base (and, on a loose point, to the left axis too), and the datum's dot. */
function Pin({ a, area, kind, hair }: { a: Anchor; area: Box; kind: Kind; hair?: boolean }) {
  return (
    <g className="ex-pin" style={{ transform: `translate(${r1(a.x)}px, 0)` }}>
      {(hair || kind !== 'categorical') && <line className="ex-hair" x1={0} x2={0} y1={r1(a.y)} y2={area.y1} />}
      {kind === 'free' && <line className="ex-hair" x1={r1(area.x0 - a.x)} x2={0} y1={r1(a.y)} y2={r1(a.y)} />}
      {kind !== 'categorical' && <circle className="ex-dot" cx={0} cy={r1(a.y)} r={3.5} />}
    </g>
  )
}

/** The keyboard's ring: 2 px of --lamp, 3 px off the datum. */
function Ring({ kind, a }: { kind: Kind; a: Anchor }) {
  if (kind === 'continuous' || kind === 'free') return <circle className="ex-ring" cx={r1(a.x)} cy={r1(a.y)} r={6.5} />
  if (kind === 'radial' && a.arc) {
    const { cx, cy, r0, r1: R, from, to } = a.arc
    const outer = arcLine(cx, cy, R + 3, from, to)
    const inner = arcLine(cx, cy, Math.max(0, r0 - 3), to, from)
    return <path className="ex-ring" d={`${outer}L${inner.slice(1)}Z`} />
  }
  const { x0, y0, x1, y1 } = a.box
  return <rect className="ex-ring" x={r1(x0 - 3)} y={r1(y0 - 3)} width={r1(x1 - x0 + 6)} height={r1(y1 - y0 + 6)} rx={6} />
}
