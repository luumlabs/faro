import { useId } from 'react'
import { deltaTone, deltaWords, kpiValue } from '../../components/chat/visual/data.ts'
import { areaPath, linear, linePath, type Pt } from '../../components/chat/visual/geometry.ts'
import { finite, list } from '../../components/chat/visual/plot.ts'
import { ONE } from '../../components/chat/visual/tones.ts'
import type { KpiChart } from '../../components/chat/visual/types.ts'
import { AreaFade, painted, shapeSeed } from './Paint.tsx'
import { tone } from './tone.ts'

/** How a number has been coming, in px. */
const SPARK = { W: 68, H: 26 } as const

/**
 * How a number has been coming: a small area of sea under a line of ink, the last value a dot of ink. The wash fades
 * towards its base and is painted with the hand in its edge, like the area of a chart; the line is exact.
 */
function Spark({ trend, seed }: { trend: number[]; seed: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  const pts = trend.filter(finite)
  if (pts.length < 2) return null
  const { W, H } = SPARK
  const base = H - 2
  const y = linear(pts, [base - 3, 4])
  const line = pts.map((v, i): Pt => [2 + (i / (pts.length - 1)) * (W - 5), y(v)])
  const p = painted(areaPath(line, base, 'smooth'), seed, { to: 'base', y: base })
  const end = line[line.length - 1]!
  return (
    <svg className="plot spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <defs>
        <AreaFade id={id} n={ONE} />
      </defs>
      <g className={`pp-area ${tone(ONE)}`}>
        <path d={p.body} fill={`url(#${id})`} />
        <path d={p.pool} className="pp-pool" />
      </g>
      <path d={linePath(line, 'smooth')} className="line s0" />
      <circle cx={end[0]} cy={end[1]} r={2} className="fill bare s0" />
    </svg>
  )
}

/**
 * A few numbers that matter, each quietly: its figure in serif, its words, how it changed told in words (never a
 * badge: «6,2 % menos», in the colour of text) and, when it has one, how it has been coming.
 */
export function Kpis({ c, locale, seed = 0 }: { c: KpiChart; locale: string; seed?: number }) {
  return (
    <dl className="vis-metrics plot-kpis">
      {list(c.items)
        .filter((k) => k && typeof k === 'object')
        .map((k, i) => (
          <div key={i}>
            <dd>{kpiValue(k, locale)}</dd>
            <dt>
              {k.label}
              {k.note ? ` · ${k.note}` : ''}
              {k.delta !== undefined && (
                <small className={`plot-delta ${deltaTone(k)}`}>
                  {deltaWords(k, locale)}
                  {k.deltaLabel ? ` ${k.deltaLabel}` : ''}
                </small>
              )}
            </dt>
            {Array.isArray(k.trend) && <Spark trend={k.trend} seed={shapeSeed(seed, i)} />}
          </div>
        ))}
    </dl>
  )
}
