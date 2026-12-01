import { dial } from '../../components/chat/visual/dial.ts'
import { formatValue } from '../../components/chat/visual/format.ts'
import { fit } from '../../components/chat/visual/geometry.ts'
import { FS } from '../../components/chat/visual/layout.ts'
import { LIGHT, ROSE, SEA } from '../../components/chat/visual/tones.ts'
import type { GaugeChart } from '../../components/chat/visual/types.ts'
import { t } from '../../i18n/index.ts'
import { Edge, painted, shapeSeed, WashShape } from './Paint.tsx'

/*
 * A gauge, as a dial of 240° (diseno-visuales.md §1.6): its zones washed outside the arc (good in sea, warning in
 * light, bad in rose), the hairline of the whole dial, the value laid on it as one stroke of a brush (soft where it
 * touches down, cut exactly where the value is, with its edge of ink), the goal as a tick of ink in a notch of paper that
 * crosses the stroke, the track and the zones, with its words at its outer end, and the figure in serif in the middle
 * with its own words under it. One figure: it is read, not explored. Small on purpose: on a phone it takes the room of
 * its figure, not of a screen; seen large it takes the window's. The geometry is components/chat/visual/dial.ts.
 */

const TONE = { good: SEA, warning: LIGHT, bad: ROSE } as const

/**
 * The dial's outer radius for the room it has: the goal's words stand beside it, so it leaves them 64 px a side. On a
 * phone it is 84 at most (small on purpose); on a wide column it grows with the room, a fifth of it. Seen large, `room`
 * is the height of the window left under its title (in the chart's own pixels), and the dial takes it: its radius is
 * half of that (the whole piece, with its figure and its ends, comes to about three quarters of it), as wide as its
 * words allow.
 */
export const radius = (W: number, room?: number) => {
  const wide = W / 2 - 64
  const natural = Math.round(Math.max(48, Math.min(wide, Math.max(84, W * 0.2))))
  return room === undefined ? natural : Math.round(Math.max(natural, Math.min(wide, room / 2)))
}

export function DialPlot({ c, W, locale, label, seed = 0, fresh, room }: { c: GaugeChart; W: number; locale: string; label: string; seed?: number; fresh?: boolean; room?: number }) {
  const R = radius(W, room)
  const cx = W / 2
  // A line over the dial for the goal's words when they stand above it; the dial opens at the bottom (cos 60° of its
  // radius under the centre), where its two ends are written.
  const cy = R + 20
  const H = Math.round(cy + R * 0.5 + 24)
  const s = dial(c, cx, cy, R)
  const fmt = (v: number) => formatValue(v, c, locale, { compact: true })
  const r1 = (v: number) => Math.round(v * 10) / 10
  // The figure grows with a dial that grows (26 px on a phone, up to 44 seen large).
  const figure = Math.round(Math.min(44, Math.max(26, R * 0.26)))
  // The goal's tick and its notch of paper grow, a little, with a dial that does (1 on a phone, 2.1 at R 370).
  const bold = Math.max(1, Math.sqrt(R / 84))
  const brush = s.brush ? painted(s.brush, shapeSeed(seed, 9), undefined, 'brush').body : ''
  return (
    <svg className="plot pp-dial" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-fresh={fresh ? '' : undefined}>
      {s.bands.map((b, i) => (
        <WashShape key={i} d={b.d} seed={shapeSeed(seed, i)} n={TONE[b.tone]} paint toward={{ to: 'ring', cx, cy }} className={fresh ? 'pp-part' : undefined} />
      ))}
      <path d={s.track} className="pp-track" />
      {brush && <path d={brush} className={`pp-brush${fresh ? ' pp-reveal' : ''}`} />}
      {s.edge && <Edge x0={s.edge[0][0]} y0={s.edge[0][1]} x1={s.edge[1][0]} y1={s.edge[1][1]} />}
      {s.target && (
        <>
          {/* A notch of paper under the tick, so the goal shows where it crosses the stroke, the track and the zones. */}
          <line className="pp-goal-cut" x1={r1(s.target[0][0])} y1={r1(s.target[0][1])} x2={r1(s.target[1][0])} y2={r1(s.target[1][1])} style={bold > 1 ? { strokeWidth: r1(3.5 * bold) } : undefined} />
          <line className="pp-goal" x1={r1(s.target[0][0])} y1={r1(s.target[0][1])} x2={r1(s.target[1][0])} y2={r1(s.target[1][1])} style={bold > 1 ? { strokeWidth: r1(1.5 * bold) } : undefined} />
        </>
      )}
      {s.words && c.target !== undefined && (
        <text x={r1(s.words.at[0])} y={r1(s.words.at[1] + (s.words.anchor === 'middle' ? 0 : 4))} textAnchor={s.words.anchor} className="value pp-goal-words">
          {`${t('chat.vMeta')} ${fmt(c.target)}`}
        </text>
      )}
      <text x={r1(cx)} y={r1(cy + 9 + (figure - 26) * 0.3)} textAnchor="middle" className="total pp-figure" style={figure > 26 ? { fontSize: figure } : undefined}>
        {formatValue(c.value, c, locale)}
      </text>
      {c.label && (
        <text x={r1(cx)} y={r1(cy + 9 + (figure - 26) * 0.3 + FS + 7)} textAnchor="middle">
          {fit(c.label, FS, R * 1.3)}
        </text>
      )}
      <text x={r1(s.ends[0][0])} y={r1(s.ends[0][1] + 17)} textAnchor="middle">
        {fmt(c.min)}
      </text>
      <text x={r1(s.ends[1][0])} y={r1(s.ends[1][1] + 17)} textAnchor="middle">
        {fmt(c.max)}
      </text>
    </svg>
  )
}
