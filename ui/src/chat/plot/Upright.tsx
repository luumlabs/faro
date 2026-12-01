import { useId, type CSSProperties } from 'react'
import { formatValue } from '../../components/chat/visual/format.ts'
import { areaPath, barPath, fit, linePath, runs, textWidth, type Pt } from '../../components/chat/visual/geometry.ts'
import { endLabels, namesAtEnd, runUnder } from '../../components/chat/visual/labels.ts'
import { FS, layoutUpright, markY, NAME_ROW } from '../../components/chat/visual/layout.ts'
import { finite, type Upright } from '../../components/chat/visual/plot.ts'
import { hatched, hue } from '../../components/chat/visual/tones.ts'
import { AreaFade, DryEdge, Edge, Hatch, painted, paintsAll, shapeSeed, WashShape } from './Paint.tsx'
import { tone } from './tone.ts'

/** The order a bar comes in when the chart has just arrived (one every 40 ms, at most 450: styles/plot-paint.css). */
const order = (i: number): CSSProperties => ({ '--i': i }) as CSSProperties

/**
 * Categories across, values up: bars, lines, areas, both; a histogram; a waterfall. `focus`: the series in front
 * (chosen or previewed from the legend); the others retire. `names`: each series' name, for the end of its line.
 * `seed`: the chart's own tremor. `fresh`: it has just arrived and draws itself in. `window`: the categories she
 * zoomed to (only they are drawn, the lines reaching on to the edges of the plot), and `left` the room its values axis
 * keeps at that zoom.
 *
 * Bars are painted washes (sea first, tones.ts) with their exact edge of ink at the value. A single area is a painted
 * wash that thins towards its base under its line, with the pigment gathered along that line where the water dried; each
 * band of a stack is an even wash of its own (a band that faded would leave the one under it looking like paper). A line
 * is ink. A milestone is a dashed hairline of ink at its category, top to bottom, with its words in serif over the plot.
 * The names under the axis are the layout's (layout.ts `axisNames`): every so often, the edges of a histogram's bins, or
 * every step of a waterfall.
 */
export function UprightPlot({ m, W, locale, label, focus, names, seed = 0, fresh, window, left, tall }: { m: Upright; W: number; locale: string; label: string; focus?: number; names?: string[]; seed?: number; fresh?: boolean; window?: { from: number; to: number }; left?: number; tall?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const L = layoutUpright(m, W, locale, { window, left, tall })
  const { H, f, y, fmt, band, x, base, say, from, to, names: axis } = L
  const zoomed = from > 0 || to < m.labels.length - 1
  const seen = (i: number) => i >= from && i <= to
  // A line reaches on to the point just past each edge of what is in view (the plot cuts it there).
  const near = <T,>(values: T[]): (T | null)[] => (zoomed ? values.map((v, i) => (i >= from - 1 && i <= to + 1 ? v : null)) : values)
  // The series in front (the legend's) is a place among the series, not a tone: a bar is behind when it is another's.
  const back = (series: number) => focus !== undefined && series !== focus
  // The bars, placed; whether their washes are painted is decided for the chart as a whole.
  const bars = m.rects.filter((r) => seen(r.i)).map((r) => {
    const w = Math.max(1, band.width / r.slots - (r.slots > 1 ? 1 : 0))
    const x0 = band.start(r.i) + (band.width / r.slots) * r.slot
    const [a, b] = [y(r.from), y(r.to)]
    const up = r.to >= r.from
    return { r, w, x0, top: Math.min(a, b), h: Math.abs(a - b), up, d: barPath(x0, Math.min(a, b), w, Math.abs(a - b), up ? 'up' : 'down', r.square ? 0 : 2) }
  })
  const paintBars = paintsAll(bars.filter((b) => b.d).map((b) => ({ w: b.w, perimeter: 2 * (b.w + b.h) })))
  // What the model highlighted is said as what she picks is: a brush of ink under its name, its name and its figure in
  // ink. The bar itself stays as it is; the others step back.
  const lit = new Set(m.rects.some((r) => r.dim) ? m.rects.filter((r) => !r.dim).map((r) => r.i) : [])
  // The pen hatch: on the sand once there are four colours to tell apart, and on every tone of a later lap (the seventh
  // series is the first one's colour again, and not quietly).
  const sandHatch = new Set(m.rects.map((r) => hue(r.tone))).size >= 4
  const hatch = (n: number) => hatched(n) || (hue(n) === 4 && sandHatch)
  const pen = bars.some((b) => b.d && hatch(b.r.tone)) || m.layers.some((l) => hatched(l.tone)) || m.lines.some((l) => l.fill && hatched(l.tone))
  // Areas: under a line filled to its base (one wash that thins towards it), or a layer of a stack between its own sums
  // (an even wash). `dry` is the line the water dried along; `line` is the edge of ink a band draws for itself (a single
  // area's edge is its line, drawn with its dot further on).
  const keep = (i: number) => !zoomed || (i >= from - 1 && i <= to + 1)
  const areas = [
    ...m.layers.map((l, j) => {
      const pts = l.to.flatMap((v, i): Pt[] => (keep(i) ? [[x(i), y(v)]] : []))
      const lower = l.from.flatMap((v, i): Pt[] => (keep(i) ? [[x(i), y(v)]] : []))
      const line = linePath(pts, m.curve)
      return { key: `a${j}`, n: l.tone, series: l.series, d: areaPath(pts, lower, m.curve), toward: undefined, line, dry: line, band: true }
    }),
    ...m.lines.flatMap((l, j) =>
      l.fill
        ? runs(near(l.values), x, y)
            .filter((run) => run.pts.length > 1)
            .map((run, k) => ({ key: `f${j}:${k}`, n: l.tone, series: l.series, d: areaPath(run.pts, base, m.curve), toward: { to: 'base' as const, y: base }, line: '', dry: linePath(run.pts, m.curve), band: false }))
        : [],
    ),
  ]
  const paintAreas = paintsAll(areas.map((a) => ({ w: W - f.l - f.r, perimeter: 2 * (W - f.l - f.r) + 2 * (H - f.t - f.b) })))
  const fades = [...new Map(areas.map((a) => [`${a.n}${a.band ? 'b' : ''}`, a] as const)).values()]
  const clip = `url(#${uid}c)`
  // Zoomed, nothing of the data leaves the plot: the lines and areas reach its edges and stop there.
  const frame = zoomed ? `url(#${uid}z)` : undefined
  // Each line's name where it ends, when there are a few lines and room for them: over or under its own last
  // stretch, never on it.
  const lineEnds = [...m.lines.map((l) => ({ n: l.series, at: l.values })), ...m.layers.map((l) => ({ n: l.series, at: l.to as (number | null)[] }))]
  const nameRoom = Math.min(160, (W - f.l - f.r) / 2)
  const ends =
    names && namesAtEnd(lineEnds.length, W)
      ? endLabels(
          lineEnds.flatMap((l, li) => {
            const i = l.at.findLastIndex((v, k) => finite(v) && seen(k))
            if (i < 0) return []
            const name = names[l.n] ?? ''
            // As wide as the letters really are: the count of geometry.ts falls short with the system's font.
            const x0 = x(i) - 6 - textWidth(fit(name, FS, nameRoom), FS) * 1.25
            // Its last stretch, back from its end as far as its name reaches (and one point past it).
            const run: Pt[] = []
            for (let k = i; k >= 0 && seen(k) && finite(l.at[k]); k--) {
              run.unshift([x(k), y(l.at[k]!)])
              if (x(k) < x0) break
            }
            // And the other lines there: the name is never written over any of them either.
            const others = lineEnds.flatMap((o, oi) => {
              if (oi === li) return []
              const there = runUnder(o.at.flatMap((v, k): Pt[] => (finite(v) && seen(k) ? [[x(k), y(v)]] : [])), x0, x(i))
              return there ? [there] : []
            })
            // (An end's `tone` is only what tells it from the others: here, the series.)
            return [{ x: x(i), y: y(l.at[i]!), name, tone: l.n, under: runUnder(run, x0, x(i)), others }]
          }),
          { top: f.t + FS, bottom: H - f.b - 4 },
        )
      : []
  return (
    <svg className="plot" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {(fades.length > 0 || pen || paintBars || zoomed) && (
        <defs>
          {zoomed && (
            <clipPath id={`${uid}z`}>
              <rect x={f.l} y={0} width={Math.max(0, W - f.l - f.r)} height={H - f.b + 1} />
            </clipPath>
          )}
          {fades.map((a) => (
            <AreaFade key={`${a.n}${a.band ? 'b' : ''}`} id={`${uid}f${a.n}${a.band ? 'b' : ''}`} n={a.n} even={a.band} />
          ))}
          {pen && <Hatch id={`${uid}h`} />}
          {/* The paint trembles; the plot's edges do not: no wash crosses the axis or leaves the plot. */}
          {(paintBars || paintAreas) && (
            <clipPath id={`${uid}c`}>
              <rect x={f.l - 3} y={0} width={W - f.l - f.r + 6} height={H - f.b} />
            </clipPath>
          )}
        </defs>
      )}
      {m.yLabel && (
        <text x={0} y={FS} className="axis-name">
          {fit(m.yLabel, FS, W)}
        </text>
      )}
      {y.ticks.map((v) => (
        <g key={v}>
          <line x1={f.l} x2={W - f.r} y1={y(v)} y2={y(v)} className={v === 0 ? 'base' : 'grid'} />
          <text x={f.l - 8} y={y(v) + 3.5} textAnchor="end">
            {fmt(v)}
          </text>
        </g>
      ))}
      {(m.marks?.length ?? 0) > 0 && <Marks L={L} H={H} />}
      <g clipPath={frame}>
      {areas.map((a, k) => {
        // Painted, its edge trembles; a wash (never the ink) keeps the pigment that settled along the bottom of an area
        // that reaches its base. A stack's band is the same wash all through; a single area thins towards its base.
        const p = paintAreas && a.d ? painted(a.d, shapeSeed(seed, 500 + k), a.toward) : undefined
        return (
          <g key={a.key} className={back(a.series) ? 'dim' : undefined}>
            <g className={`pp-area ${tone(a.n)}${fresh ? ' pp-reveal' : ''}`} clipPath={p ? `url(#${uid}c)` : undefined}>
              <path d={p ? p.body : a.d} fill={`url(#${uid}f${a.n}${a.band ? 'b' : ''})`} />
              {p && a.toward && <path d={p.pool} className="pp-pool" />}
              <DryEdge id={`${uid}e${k}`} d={a.dry} n={a.n} />
              {hatched(a.n) && a.d && <path d={a.d} className="pp-hatch" fill={`url(#${uid}h)`} />}
            </g>
            {a.line && <path d={a.line} className={`line brim ${tone(a.n)}`} pathLength={fresh ? 100 : undefined} />}
          </g>
        )
      })}
      {bars.map((b, k) => {
        const n = b.r.tone
        // Behind (the legend's solo) is dimmer than the rest of a chart with one bar highlighted.
        const cls = `${back(b.r.series) ? 'dim' : b.r.dim ? 'rest' : ''}${fresh ? ` ${b.up ? 'pp-rise' : 'pp-fall'}` : ''}`.trim() || undefined
        const edge = b.up ? b.top : b.top + b.h
        return (
          <g key={`r${k}`} className={cls} style={fresh ? order(b.r.i) : undefined}>
            <g clipPath={paintBars ? clip : undefined}>
              <WashShape d={b.d} seed={shapeSeed(seed, k)} n={n} paint={paintBars} className="pp-shape" />
            </g>
            {b.d && hatch(n) && <path d={b.d} className="pp-hatch" fill={`url(#${uid}h)`} />}
            {b.h >= 1 && <Edge x0={b.x0} y0={edge} x1={b.x0 + b.w} y1={edge} />}
          </g>
        )
      })}
      {m.links.filter((l) => seen(l.i) && seen(l.i + 1)).map((l) => (
        <line key={`k${l.i}`} x1={band.start(l.i) + band.width} x2={band.start(l.i + 1)} y1={y(l.level)} y2={y(l.level)} className="grid" />
      ))}
      {say &&
        m.rects.map((r, k) => (
          <text key={`v${k}`} x={x(r.i)} y={r.to >= 0 ? y(r.to) - 5 : y(r.to) + FS + 3} textAnchor="middle" className={`value${r.dim ? ' back' : lit.has(r.i) ? ' hi' : ''}${fresh ? ' pp-late' : ''}`}>
            {formatValue(r.to, m.format, locale, { compact: true })}
          </text>
        ))}
      {m.lines.map((l, j) =>
        runs(near(l.values), x, y).map((run, k) => (
          <g key={`l${j}:${k}`} className={back(l.series) || l.dim ? 'dim' : undefined}>
            {run.pts.length > 1 ? <path d={linePath(run.pts, m.curve)} className={`line${l.fill ? ' brim' : ''} ${tone(l.tone)}`} pathLength={fresh ? 100 : undefined} /> : null}
            {/* Where the line ends (or a value that stands alone): a small full dot; after a value that is missing, also
                where it starts again, so a gap reads as two shores and not as a line cut short. */}
            {k > 0 && run.pts.length > 1 && <circle cx={run.pts[0]![0]} cy={run.pts[0]![1]} r={2.5} className={`fill bare${l.fill ? ' brim' : ''} ${tone(l.tone)}${fresh ? ' pp-late' : ''}`} />}
            <circle cx={run.pts[run.pts.length - 1]![0]} cy={run.pts[run.pts.length - 1]![1]} r={2.5} className={`fill bare${l.fill ? ' brim' : ''} ${tone(l.tone)}${fresh ? ' pp-late' : ''}`} />
          </g>
        )),
      )}
      </g>
      {m.target && L.target && (
        <g>
          <line x1={f.l} x2={W - f.r} y1={y(m.target.value)} y2={y(m.target.value)} className="target" />
          {/* Over the plot, its words take a dash of the line before them: they say which line they name. */}
          {L.target.key && <line x1={L.target.x - textWidth(L.target.words, FS) - 22} x2={L.target.x - textWidth(L.target.words, FS) - 6} y1={L.target.y - 3.5} y2={L.target.y - 3.5} className="target" />}
          <text x={L.target.x} y={L.target.y} textAnchor={L.target.anchor} className="value pp-target">
            {L.target.words}
          </text>
        </g>
      )}
      {ends.map((e) => (
        <text key={`n${e.tone}`} x={e.x - 6} y={e.at} textAnchor="end" className={`value pp-name${back(e.tone) ? ' dim' : ''}`}>
          {fit(e.name, FS, nameRoom)}
        </text>
      ))}
      {axis.some((n) => lit.has(n.key)) && (
        <defs>
          <HighlightBrush id={`${uid}b`} />
        </defs>
      )}
      {axis.map((n) => {
        const at = H - f.b + 15 + n.row * NAME_ROW
        // As wide as the letters really are: the count of geometry.ts falls short with the system's font.
        const w = textWidth(n.text, FS) * 1.2 + 6
        const x0 = n.anchor === 'start' ? n.x - 3 : n.anchor === 'end' ? n.x - w + 3 : n.x - w / 2
        return (
          <g key={`x${n.key}`}>
            {lit.has(n.key) && <rect className="pp-hi-brush" x={r1(x0)} y={at + 3} width={r1(w)} height={2.5} rx={1.25} fill={`url(#${uid}b)`} />}
            <text x={n.x} y={at} textAnchor={n.anchor} className={lit.has(n.key) ? 'hi' : undefined}>
              {n.text}
            </text>
          </g>
        )
      })}
      {m.xLabel && (
        <text x={f.l + (W - f.l - f.r) / 2} y={H - 2} textAnchor="middle" className="axis-name">
          {fit(m.xLabel, FS, W - f.l - f.r)}
        </text>
      )}
    </svg>
  )
}

/**
 * The milestones: a dashed hairline of ink at .5 down each one's category, and its words in serif over the plot,
 * with a paper edge (layout.ts `placeMarks`: one line, or two when they would touch). Text nodes, never markup.
 */
function Marks({ L, H }: { L: ReturnType<typeof layoutUpright>; H: number }) {
  const top = L.f.t
  return (
    <g className="pp-marks">
      {L.marks.map((k) => {
        const ty = markY(top, L.marks, k)
        return (
          <g key={k.i}>
            <line className="pp-mark-line" x1={Math.round(k.x) + 0.5} x2={Math.round(k.x) + 0.5} y1={ty + 4} y2={H - L.f.b} />
            {k.text && (
              <text className="pp-mark" x={k.tx} y={ty} textAnchor={k.anchor}>
                {k.text}
              </text>
            )}
          </g>
        )
      })}
    </g>
  )
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** The house's brush, in ink: a stroke that begins and ends in nothing (tokens.css `--brush`), as what she picks has. */
export function HighlightBrush({ id }: { id: string }) {
  return (
    <linearGradient id={id} x1="0" x2="1" y1="0" y2="0">
      <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
      <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
      <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
      <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
    </linearGradient>
  )
}
