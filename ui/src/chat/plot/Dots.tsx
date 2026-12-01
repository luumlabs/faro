import { formatValue } from '../../components/chat/visual/format.ts'
import { fit, sectorPath, textWidth } from '../../components/chat/visual/geometry.ts'
import { FS, layoutDots, type DotsLayout } from '../../components/chat/visual/layout.ts'
import type { ScatterChart } from '../../components/chat/visual/types.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { paintsAll, shapeSeed, WashShape } from './Paint.tsx'
import { tone } from './tone.ts'

/**
 * Two numbers each: dots (and, in a bubble chart, a third one as their size). A dot is a dab of ink, big enough to
 * see; a bubble a painted wash with its water edge and, exactly at its two numbers, a speck of ink. Each point that
 * has a label says it where it touches nothing (components/chat/visual/dot-words.ts). Explored, the light is a round
 * glow on the point with its hairs to both axes (explore/Light.tsx, `free`); DotsAxes writes its two numbers on the
 * axes. `seed`: the chart's own tremor.
 */
export function DotsPlot({ c, W, locale, label, seed = 0 }: { c: ScatterChart; W: number; locale: string; label: string; seed?: number }) {
  const { H, f, series, x, y, fx, fy, r, tones, words } = layoutDots(c, W, locale)
  const bubble = c.type === 'bubble'
  const r1 = (v: number) => Math.round(v * 10) / 10
  // The points, with where they are on the paper; the bubbles biggest first, so a small one is never under a large one.
  const dots = series.flatMap((points, j) => points.map((q, k) => ({ j, k, cx: x(q.x), cy: y(q.y), r: r(q.size) })))
  const order = bubble ? [...dots].sort((a, b) => b.r - a.r || a.j - b.j || a.k - b.k) : dots
  // A curve takes about twice the bytes of a straight edge for each px of outline (paints() was measured on bars), so a
  // circle's outline is counted twice.
  const paint = bubble && paintsAll(dots.map((d) => ({ w: 2 * d.r, perimeter: 4 * Math.PI * d.r })))
  // A bubble that holds its words has them where its speck of ink would be: they mark its middle themselves.
  const holds = new Set(words.filter((w) => w.inside).map((w) => `${w.s}:${w.i}`))
  return (
    <svg className="plot" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {c.yLabel && (
        <text x={0} y={FS} className="axis-name">
          {fit(c.yLabel, FS, W)}
        </text>
      )}
      {y.ticks.map((v) => (
        <g key={`y${v}`}>
          <line x1={f.l} x2={W - f.r} y1={y(v)} y2={y(v)} className={v === 0 ? 'base' : 'grid'} />
          <text x={f.l - 8} y={y(v) + 3.5} textAnchor="end">
            {fy(v)}
          </text>
        </g>
      ))}
      {x.ticks.map((v) => (
        <text key={`x${v}`} x={x(v)} y={H - f.b + 15} textAnchor="middle">
          {fx(v)}
        </text>
      ))}
      {order.map((d) =>
        bubble ? (
          <g key={`${d.j}:${d.k}`}>
            <WashShape d={sectorPath(r1(d.cx), r1(d.cy), 0, d.r, 0, Math.PI * 2)} seed={shapeSeed(seed, d.j * 997 + d.k)} n={tones[d.j]!} paint={paint} className="pp-shape" />
            {!holds.has(`${d.j}:${d.k}`) && <circle className="pp-core" cx={r1(d.cx)} cy={r1(d.cy)} r={1.4} />}
          </g>
        ) : (
          <circle key={`${d.j}:${d.k}`} cx={r1(d.cx)} cy={r1(d.cy)} r={d.r} className={`fill dot ${tone(tones[d.j]!)}`} />
        ),
      )}
      {words.map((w) => (
        <text key={`${w.s}:${w.i}`} x={r1(w.x)} y={r1(w.y)} textAnchor={w.anchor} className={`value pp-dot-words${w.inside ? ' in' : ''}`}>
          {w.text}
        </text>
      ))}
      {c.xLabel && (
        <text x={f.l + (W - f.l - f.r) / 2} y={H - 2} textAnchor="middle" className="axis-name">
          {fit(c.xLabel, FS, W - f.l - f.r)}
        </text>
      )}
    </svg>
  )
}

/**
 * The two numbers of the point under the light (or the one picked), written where its hairs meet the axes, on a slip
 * of paper over the axis's own figures (diseno-visuales.md §1.6). Text nodes; nothing else moves.
 */
export function DotsAxes({ L, W, c, locale, seen }: { L: DotsLayout; W: number; c: ScatterChart; locale: string; seen: Exploring }) {
  const spot = seen.lit?.spot ?? seen.picked.at(-1)
  const q = spot?.k === 'dot' ? L.series[spot.s]?.[spot.i] : undefined
  if (!q) return null
  const px = L.x(q.x)
  const py = L.y(q.y)
  const xs = formatValue(q.x, c.xFormat ?? {}, locale)
  const ys = formatValue(q.y, c, locale)
  const [wx, wy] = [textWidth(xs, FS) + 8, textWidth(ys, FS) + 8]
  const bx = Math.min(W - wx, Math.max(0, px - wx / 2))
  const base = L.H - L.f.b
  return (
    <svg className="pl-axes" width={W} height={L.H} viewBox={`0 0 ${W} ${L.H}`} aria-hidden="true" focusable="false">
      <rect className="pl-axis-slip" x={Math.round(bx)} y={base + 3} width={Math.round(wx)} height={FS + 5} rx={3} />
      <text className="pl-axis-v" x={Math.round(bx + wx / 2)} y={base + 15} textAnchor="middle">
        {xs}
      </text>
      <rect className="pl-axis-slip" x={Math.max(0, Math.round(L.f.l - 4 - wy))} y={Math.round(py - 8)} width={Math.round(wy)} height={FS + 5} rx={3} />
      <text className="pl-axis-v" x={Math.max(wy - 4, L.f.l - 8)} y={Math.round(py + 3.5)} textAnchor="end">
        {ys}
      </text>
    </svg>
  )
}
