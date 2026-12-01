import { dab } from '../../components/chat/visual/dab.ts'
import { fit, roundedBoxPath } from '../../components/chat/visual/geometry.ts'
import { FS, layoutGrid, type GridLayout } from '../../components/chat/visual/layout.ts'
import { LIGHT, ONE } from '../../components/chat/visual/tones.ts'
import type { HeatmapChart } from '../../components/chat/visual/types.ts'
import type { Exploring } from '../../components/explore/state.ts'
import { painted, paintsAll, shapeSeed } from './Paint.tsx'
import { tone } from './tone.ts'

/** The corner of a cell, in px: a hand does not cut square. */
const CORNER = 2.5

/** An opacity that goes from `from` (the lightest cell) up by `by` (to the deepest), to two decimals. */
const shade = (k: number, from: number, by: number) => Math.round((from + by * Math.min(1, Math.max(0, k))) * 100) / 100

/** The box a cell is drawn in: its room, less the paper that is left between cells. */
export const cellBox = (L: Pick<GridLayout, 'names' | 'cw' | 'ch' | 'gap'>, r: number, c: number) => ({ x: L.names + c * L.cw + L.gap / 2, y: r * L.ch + L.gap / 2, w: Math.max(0, L.cw - L.gap), h: Math.max(0, L.ch - L.gap) })

/** How much of a cell is body, rim and pool for how deep it is (0 the least, 1 the most): written out, no arithmetic in the CSS. */
const water = (k: number) => shade(k, 0.1, 0.68)
const rim = (k: number) => shade(k, 0.3, 0.6)
/** The glaze: nothing for the lightest cells, and over half the pool's strength by the middle. */
const glaze = (k: number) => shade((k - 0.1) / 0.9, 0, 0.92)
/** From how deep a cell is one of the most: it has the drying edge and the pool; under it, a glaze alone. */
const TOP = 0.6

/**
 * A grid of numbers: the more, the deeper the wash. One tone (sea), a cell for each number with paper between them.
 * Most cells are a plain glaze, its depth the amount, with no edge: a grid of edged tiles reads as a keyboard. Only the
 * most (from `TOP`) are a dab of water with the hand in its edge: the drying edge outside in the sea's own rim, and a
 * small uneven pool off the middle where the pigment settled (components/chat/visual/dab.ts: a blob of its own, never
 * the cell shrunk; it grows with the depth). Depth is sea glazed over sea: the pool is the sea's colour laid over itself
 * (`--glaze` in styles/plot-paint.css), deeper and bluer as a second coat is, never ink mixed in, which turns it to
 * slate. And the highest takes the light (its pigment the one that gives light at night: tokens.css `--glow-light`), so
 * when she spends most, say, is one lit spot. A value that is missing is an empty cell, a hairline. Each cell is told
 * by the light (its hairs to its row and its column, and the ficha), never by a tooltip of its own: 1.600 of them would
 * weigh on a long conversation. Past what paints() allows the cells stay precise, in the same washes. `seed`: the
 * chart's own tremor.
 */
export function GridPlot({ c, W, label, seed = 0 }: { c: HeatmapChart; W: number; locale?: string; label: string; seed?: number }) {
  const L = layoutGrid(c, W)
  const { H, xs, ys, cell, lo, hi, names, cw, ch, stride } = L
  const cells = ys.flatMap((_, i) =>
    xs.map((__, j) => {
      const v = cell(i, j)
      const b = cellBox(L, i, j)
      return { i, j, v, k: v === null ? 0 : (v - lo) / (hi - lo || 1), ...b, d: b.w > 0 && b.h > 0 ? roundedBoxPath(b.x, b.y, b.w, b.h, CORNER) : '' }
    }),
  )
  const paint = paintsAll(cells.filter((q) => q.v !== null && q.d).map((q) => ({ w: Math.min(q.w, q.h), perimeter: 2 * (q.w + q.h) })))
  // The highest takes the light, while there is a highest: a grid of one value has none.
  const values = cells.flatMap((q) => (q.v === null ? [] : [q.v]))
  const [least, most] = [Math.min(...values), Math.max(...values)]
  const lit = (v: number | null) => v !== null && most > least && v === most
  return (
    <svg className="plot" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {ys.map((name, i) => (
        <text key={`n${i}`} x={0} y={i * ch + ch / 2 + 3.5}>
          {fit(name, FS, names - 8)}
        </text>
      ))}
      {cells.map((q) => {
        if (q.v === null) return <path key={`${q.i}:${q.j}`} d={q.d} className="pp-cell-none" />
        const top = q.k >= TOP
        const light = lit(q.v)
        const kind = `pp-cell ${tone(light ? LIGHT : ONE)}${top ? '' : ' pp-plain'}${light ? ' pp-lit' : ''}`
        if (!paint) return <path key={`${q.i}:${q.j}`} d={q.d} className={`${kind} pp-flat${top ? ' deep' : ''}`} style={{ fillOpacity: top ? shade((q.k - 0.4) / 0.6, 0.5, 0.45) : water(q.k), strokeOpacity: top ? rim(q.k) : undefined }} />
        const at = shapeSeed(seed, q.i * xs.length + q.j)
        const p = painted(q.d, at, undefined, 'cell')
        // The pool is a blob of its own, painted with the same hand (its water, not the settled copy a shape would carry).
        const deep = glaze(q.k)
        const pool = top && deep >= 0.04 ? painted(dab(q.x, q.y, q.w, q.h, 0.4 + 0.3 * q.k, at), at + 1, undefined, 'cell').body : ''
        return (
          <g key={`${q.i}:${q.j}`} className={kind}>
            <path className="pp-body" d={p.body} style={{ fillOpacity: water(q.k), strokeOpacity: top ? rim(q.k) : undefined }} />
            {pool && <path className="pp-pool" d={pool} style={{ fillOpacity: deep }} />}
          </g>
        )
      })}
      {xs.map((name, j) =>
        j % stride === 0 ? (
          <text key={`x${j}`} x={names + j * cw + cw / 2} y={ys.length * ch + 14} textAnchor="middle">
            {fit(name, FS, cw * stride - 4)}
          </text>
        ) : null,
      )}
    </svg>
  )
}

/** The cell under the light, and each picked one, edged in ink of 1.25 (diseno-visuales.md §1.6). */
export function GridEdges({ L, W, seen }: { L: GridLayout; W: number; seen: Exploring }) {
  const cells = [seen.lit?.spot, ...seen.picked].filter((s, k, all): s is { k: 'cell'; r: number; c: number } => !!s && s.k === 'cell' && all.findIndex((o) => o?.k === 'cell' && o.r === s.r && o.c === s.c) === k)
  if (!cells.length) return null
  return (
    <svg className="pl-cells" width={W} height={L.H} viewBox={`0 0 ${W} ${L.H}`} aria-hidden="true" focusable="false">
      {cells.map((s) => {
        const b = cellBox(L, s.r, s.c)
        return <rect key={`${s.r}:${s.c}`} className="pl-cell-edge" x={b.x} y={b.y} width={b.w} height={b.h} rx={CORNER} />
      })}
    </svg>
  )
}
