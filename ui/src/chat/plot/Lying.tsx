import { useId, type CSSProperties } from 'react'
import { barPath, fit } from '../../components/chat/visual/geometry.ts'
import { FS, layoutLying } from '../../components/chat/visual/layout.ts'
import { finite, type Lying } from '../../components/chat/visual/plot.ts'
import { hatched } from '../../components/chat/visual/tones.ts'
import { textWidth } from '../../components/chat/visual/geometry.ts'
import { Edge, Hatch, paintsAll, shapeSeed, WashShape } from './Paint.tsx'
import { HighlightBrush } from './Upright.tsx'

/**
 * Names down, values across: horizontal bars, a funnel, progress. `focus`: the series in front. `seed`: the chart's
 * own tremor; `fresh`: it has just arrived and its bars grow from their names. Every bar is a painted wash (sea first,
 * tones.ts) with its exact edge of ink where its value ends.
 */
export function LyingPlot({ m, W, label, focus, seed = 0, fresh }: { m: Lying; W: number; label: string; focus?: number; seed?: number; fresh?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const { H, names, l, r, thick, x, zero, rows } = layoutLying(m, W)
  // Every piece of every bar, placed; whether their washes are painted is decided for the chart as a whole.
  const pieces = rows.flatMap(({ row, at }, i) =>
    row.bars.flatMap((b, k) => {
      const t0 = thick(row.bars.length)
      const yb = at + k * (t0 + 3)
      return b.segs.map((seg, q) => {
        const [a, c] = [x(seg.from), x(seg.to)]
        const right = seg.to >= seg.from
        return { i, k, q, seg, yb, t0, x0: Math.min(a, c), w: Math.abs(c - a), right, end: right ? Math.max(a, c) : Math.min(a, c), d: barPath(Math.min(a, c), yb, Math.abs(c - a), t0, right ? 'right' : 'left', q === b.segs.length - 1 ? 2 : 0) }
      })
    }),
  )
  const paint = paintsAll(pieces.filter((p) => p.d).map((p) => ({ w: p.t0, perimeter: 2 * (p.w + p.t0) })))
  // A seventh series is the first one's colour again, under the pen hatch (tones.ts).
  const pen = pieces.some((p) => p.d && hatched(p.seg.tone))
  // What the model highlighted is said as what she picks is: a brush of ink under its name, its name and its figure in
  // ink. The bar itself stays as it is; the others step back.
  const some = rows.some(({ row }) => row.bars.some((b) => b.dim))
  const lit = (bars: { dim?: boolean }[]) => some && bars.some((b) => !b.dim)
  return (
    <svg className="plot" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {(pen || some) && (
        <defs>
          {pen && <Hatch id={`${uid}h`} />}
          {some && <HighlightBrush id={`${uid}b`} />}
        </defs>
      )}
      {!m.track && m.domain[0] < 0 && <line x1={zero} x2={zero} y1={0} y2={H} className="base" />}
      {rows.map(({ row, at, h }, i) => (
        <g key={i}>
          {names > 0 && lit(row.bars) && <rect className="pp-hi-brush" x={-1} y={at + h / 2 + 5.5} width={Math.round(Math.min(names, textWidth(fit(row.label, 12, names), 12) * 1.2) + 5)} height={2.5} rx={1.25} fill={`url(#${uid}b)`} />}
          {names > 0 && (
            <text x={0} y={at + h / 2 + 2} className={lit(row.bars) ? 'name hi' : 'name'}>
              {fit(row.label, 12, names)}
            </text>
          )}
          {row.bars.map((b, k) => {
            const t0 = thick(row.bars.length)
            const yb = at + k * (t0 + 3)
            const grow = fresh ? ({ '--i': i } as CSSProperties) : undefined
            // The track of a measure with an end (progress): a hairline the paint lies on, with a tick where it ends.
            const rule = Math.round(yb + t0) + 0.5
            return (
              <g key={k}>
                {m.track && <path className="pp-rule" d={`M${l} ${rule}H${W - r}M${W - r} ${rule - 5}V${rule}`} />}
                {/* What steps back (the rest, when one is highlighted) is the paint alone: its numbers stay readable. */}
                <g className={b.dim ? 'rest' : undefined}>
                  {pieces
                    .filter((p) => p.i === i && p.k === k)
                    .map((p) => {
                      // In front or behind by the series (the legend's), never by the tone it is painted in.
                      const back = focus !== undefined && p.seg.series !== focus ? ' dim' : ''
                      const cls = `${back}${fresh ? ' pp-grow' : ''}`
                      return (
                        <g key={p.q} className={cls.trim() || undefined} style={grow}>
                          <WashShape d={p.d} seed={shapeSeed(seed, i * 16 + k * 4 + p.q)} n={p.seg.tone} paint={paint} className="pp-shape" />
                          {p.d && hatched(p.seg.tone) && <path d={p.d} className="pp-hatch" fill={`url(#${uid}h)`} />}
                          {p.w >= 1 && <Edge x0={p.end} y0={p.yb} x1={p.end} y1={p.yb + p.t0} />}
                        </g>
                      )
                    })}
                </g>
                {finite(b.mark) && b.mark >= m.domain[0] && b.mark <= m.domain[1] && <line x1={x(b.mark)} x2={x(b.mark)} y1={yb - 3} y2={yb + t0 + 3} className="tick" />}
                <text x={W} y={yb + t0 - 1.5} textAnchor="end" className={`value${b.dim ? ' back' : some ? ' hi' : ''}${fresh ? ' pp-late' : ''}`}>
                  {b.text}
                </text>
              </g>
            )
          })}
          {row.note && (
            <text x={l} y={at + h + FS - 1}>
              {fit(row.note, FS, W - l)}
            </text>
          )}
        </g>
      ))}
    </svg>
  )
}
