import { PAINT, type Stroke } from './marks-data.ts'

/*
 * A small drawing of the new pieces (a sky, a way of going, a ficha's wash): its strokes, already through the hand
 * (art/skies.ts, art/ways.ts, art/blot.ts), as plain paths on the canvas of 24, with no filter. Its ink keeps the
 * weight a line has on screen at whatever size it is shown (`--pn-ink`, px for each unit of a stroke's width): a sky
 * drawn large is not drawn with a heavier pen. Silent: `aria-hidden`, beside the words that say what it is.
 */
export function Sketch({ strokes, className }: { strokes: Stroke[]; className?: string }) {
  return (
    <span className={className ? `pn-sk ${className}` : 'pn-sk'} aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        {strokes.map((s, i) => (
          <path
            key={i}
            d={s.d}
            fill={s.fill ? PAINT[s.fill] : 'none'}
            fillOpacity={s.fill ? s.fillOpacity : undefined}
            stroke={s.stroke ? PAINT[s.stroke] : undefined}
            strokeOpacity={s.stroke ? s.strokeOpacity : undefined}
            vectorEffect={s.stroke ? 'non-scaling-stroke' : undefined}
            style={s.stroke ? { strokeWidth: `calc(var(--pn-ink, 1px) * ${s.width})` } : undefined}
          />
        ))}
      </svg>
    </span>
  )
}
