import { useId } from 'react'
import { O, rot } from '../../art/marks-data.ts'
import { paints } from '../../art/paint-data.ts'
import { chevronPath, textWidth } from '../../components/chat/visual/geometry.ts'
import { QUAD, type QuadrantLayout, type QuadrantName } from '../../components/chat/visual/quadrant.ts'
import { blotted, brushUnder, glazePath, GLAZES, haloRings, headPath, ovalPath, pen, seedFor } from '../../components/chat/visual/scheme.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { TONE_VAR } from './Paint.tsx'
import { tone } from './tone.ts'

/*
 * A 2×2 matrix, drawn (components/chat/visual/quadrant.ts): two axes of ink that cross, each with an arrow by hand and
 * the name of its measure at its end; four fields that are not boxes but glazes of faint wash, laid from the crossing
 * outward, so the colour pools where the axes meet and runs out to bare paper at the outer sides, with their names in
 * serif italics in their corners; and the points. A wash means a tone she gave and nothing else: a point with none is a dot
 * of ink (a hollow ring of ink round it when it has a size), and one with a tone is a drop of wash at full pigment, a
 * little longer one way and turned, as a drop of water is, with its own water edge (no ring of the pen: a ring with the
 * light in it is what says «now» in a line of time, a plan and a calendar) and the dot of ink at the exact place of its
 * value. Each point's name stands beside it, in its
 * own field, and a short line of ink joins them when it had to stand off. No box, no caption under it: a hairline, a wash
 * and air. `QuadrantLight` draws, in the same ink, how far the point is from each axis.
 */

const r1 = (v: number) => Math.round(v * 10) / 10

/** A name written on the sheet. */
function Name({ n, className }: { n?: QuadrantName; className: string }) {
  if (!n) return null
  return (
    <text className={className} x={n.x} y={n.y} textAnchor={n.anchor}>
      {n.text}
    </text>
  )
}

export function QuadrantPlot({ L, label, seed = 0, fresh }: { L: QuadrantLayout; label: string; seed?: number; fresh?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const { W, H, fields, axes, points, mx, my } = L
  // Blots stay painted while they are few and small enough for their paths to stay in budget; else plain washes.
  const paint = points.length === 0 || paints(Math.min(...points.map((p) => 2 * p.r)), points.length, points.reduce((s, p) => s + 6 * p.r, 0))
  const hand = { amount: 0.5, wave: 30 }
  const xAxis = pen(`M${r1(axes.x.x0)} ${r1(axes.x.y)}L${r1(axes.x.x1)} ${r1(axes.x.y)}`, seedFor(seed, 'axis', 0), hand)
  const yAxis = pen(`M${r1(axes.y.x)} ${r1(axes.y.y1)}L${r1(axes.y.x)} ${r1(axes.y.y0)}`, seedFor(seed, 'axis', 1), hand)
  const xHead = headPath(chevronPath(axes.x.x1, axes.x.y, 1, 0, 7), seedFor(seed, 'head', 0))
  const yHead = headPath(chevronPath(axes.y.x, axes.y.y0, 0, -1, 7), seedFor(seed, 'head', 1))

  return (
    <svg className="plot pq" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {/* Four fields of faint wash, from the crossing outward: sea (top left), light (top right), rose (bottom left), sand (bottom right). */}
      <defs>
        {fields.map((q, k) => (
          // The colour is deepest at the crossing and runs out to nothing: the pigment pools where the axes meet.
          <radialGradient key={k} id={`${uid}f${k}`} cx={mx} cy={my} r={r1(Math.hypot(q.w, q.h) * 0.74)} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={TONE_VAR[q.tone]} stopOpacity="1" />
            <stop offset="0.55" stopColor={TONE_VAR[q.tone]} stopOpacity="0.7" />
            <stop offset="1" stopColor={TONE_VAR[q.tone]} stopOpacity="0.16" />
          </radialGradient>
        ))}
      </defs>
      {fields.map((q, k) => (
        <g key={`f${k}`} className={`pq-field ${tone(q.tone)}`}>
          {GLAZES.map((g, j) => (
            <path key={j} className="pq-glaze" fill={`url(#${uid}f${k})`} d={glazePath(mx, my, q.w, q.h, k % 2 === 0 ? -1 : 1, k < 2 ? -1 : 1, g, seedFor(seed, 'glaze', k * 4 + j))} />
          ))}
        </g>
      ))}

      {/* The axes, in ink, each ending in its arrow and the name of its measure. */}
      <g className={`pq-axes${fresh ? ' pp-reveal' : ''}`}>
        <path className="pq-axis" d={xAxis} />
        <path className="pq-axis" d={yAxis} />
        <path className="pq-head" d={xHead} />
        <path className="pq-head" d={yHead} />
      </g>
      <Name n={axes.x.name} className="pq-axis-name" />
      <Name n={axes.y.name} className="pq-axis-name" />

      {/* The name of each field, in its corner. */}
      {fields.map((q, k) => (
        <Name key={`n${k}`} n={q.name} className="pq-field-name" />
      ))}

      {/* The points: a leader when its name stands off, the drop (her tone) or the ring (its size), the dot, and the name. */}
      {points.map((p) => {
        const key = seedFor(seed, 'point', p.i)
        const dotR = p.blot ? 1.6 : p.ring ? 1.9 : p.r
        const round = ovalPath(p.px - p.r, p.py - p.r, 2 * p.r, 2 * p.r)
        // A drop: as wide as its size across, a little shorter the other way, and turned by its own hand.
        const drop = p.blot ? rot(O(p.px, p.py, p.r, r1(p.r * (0.84 + (key % 5) * 0.03))), (key * 37) % 180, p.px, p.py) : ''
        const wash = p.blot && paint ? blotted(drop, key) : undefined
        return (
          <g key={p.i} className={fresh ? 'pp-late' : undefined}>
            {p.leader && <path className="pq-leader" d={pen(`M${p.leader[0]} ${p.leader[1]}L${p.leader[2]} ${p.leader[3]}`, key, { amount: 0.3, wave: 8 })} />}
            {p.blot &&
              (wash ? (
                <g className={`pp-wash pq-blot ${tone(p.tone)} pq-told`}>
                  <path className="pp-body" d={wash.body} />
                  <path className="pp-pool" d={wash.pool} />
                </g>
              ) : (
                <path className={`fill pq-blot ${tone(p.tone)} pq-told`} d={drop} />
              ))}
            {p.ring && <path className="pq-size" d={pen(round, seedFor(seed, 'rim', p.i), { amount: 0.45, wave: 7, step: 0.8 })} />}
            <path className="pq-pin" d={pen(ovalPath(p.px - dotR, p.py - dotR, 2 * dotR, 2 * dotR), key, { amount: 0.35, wave: 5, step: 0.5 })} />
            {p.lines.map((line, k) => (
              <text key={k} className="pq-name" x={p.lx} y={r1(p.ly + k * 13)} textAnchor={p.anchor}>
                {line}
              </text>
            ))}
          </g>
        )
      })}
    </svg>
  )
}

/**
 * How far the point is from each axis, in the same ink (a hairline to the one and to the other), a ring round it and, outside
 * its blot or its ring, a halo of light (never over the colour it wears); and, for what is picked, a brush of ink under its name.
 */
export function QuadrantLight({ L, seen, seed = 0 }: { L: QuadrantLayout; seen: Exploring; seed?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const spot = seen.lit?.spot ?? seen.picked.at(-1)
  const picked = seen.picked.map((p) => (p.k === 'dot' ? L.points[p.i] : undefined)).filter((p): p is QuadrantLayout['points'][number] => !!p && p.lines.length > 0)
  const pt = spot && spot.k === 'dot' ? L.points[spot.i] : undefined
  if (!pt && !picked.length) return null
  const ring = pt ? pt.r + 4 : 0
  return (
    <svg className="pl-axes pq-light" width={L.W} height={L.H} viewBox={`0 0 ${L.W} ${L.H}`} aria-hidden="true" focusable="false">
      <defs>
        {/* The house's brush: ink that begins and ends in nothing. */}
        <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
          <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
          <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {pt && (
        <>
          <g className="pq-halo">
            {haloRings('circle', pt.px - ring, pt.py - ring, 2 * ring, 2 * ring).map((r, k) => (
              <path key={k} d={r.d} fillRule="evenodd" opacity={r.o} />
            ))}
          </g>
          <line className="pq-guide" x1={pt.px} x2={L.mx} y1={pt.py} y2={pt.py} />
          <line className="pq-guide" x1={pt.px} x2={pt.px} y1={pt.py} y2={L.my} />
          <path className="pq-ring" d={pen(ovalPath(r1(pt.px - ring), r1(pt.py - ring), r1(2 * ring), r1(2 * ring)), seedFor(seed, 'ring', pt.i), { amount: 0.4, wave: 9, step: 0.6 })} />
        </>
      )}
      {picked.map((p) => {
        // Under the last line of its name, as wide as the name is written.
        const w = Math.max(...p.lines.map((l) => textWidth(l, QUAD.label * 1.04)))
        const cx = p.anchor === 'start' ? p.lx + w / 2 : p.anchor === 'end' ? p.lx - w / 2 : p.lx
        return <path key={`pk${p.i}`} className="ex-brush pq-pick" d={brushUnder(r1(cx), r1(p.ly + 13 * (p.lines.length - 1) + 5), Math.max(16, w), seedFor(seed, 'pick', p.i))} stroke={`url(#${uid}b)`} />
      })}
    </svg>
  )
}
