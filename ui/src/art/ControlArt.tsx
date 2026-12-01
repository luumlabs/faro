import { controlStrokes, WRITTEN, type ControlName } from './controls.ts'
import { PAINT } from './marks-data.ts'
import '../styles/explore.css'

/*
 * A drawn control (art/controls.ts): ink with the pulse of a hand over a loose wash, as plain paths with no filter.
 * Silent: it is `aria-hidden`, inside a button that carries the word as its name (and its tooltip on the Mac).
 * 20 pt by default; `ex-24` in a bar of slides, `ex-12` for the small wedges of a sorted column.
 */
export function ControlArt({ name, className }: { name: ControlName; className?: string }) {
  const strokes = controlStrokes(name)
  const written = WRITTEN.has(name) ? strokes.length - 1 : -1
  return (
    <span className={className ? `ex-glyph ${className}` : 'ex-glyph'} aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        {strokes.map((s, i) => (
          <path
            key={i}
            d={s.d}
            fill={s.fill ? PAINT[s.fill] : 'none'}
            fillOpacity={s.fill ? s.fillOpacity : undefined}
            stroke={s.stroke ? PAINT[s.stroke] : undefined}
            strokeOpacity={s.stroke ? s.strokeOpacity : undefined}
            strokeWidth={s.stroke ? s.width : undefined}
            pathLength={i === written ? 100 : undefined}
            className={i === written ? 'ex-write' : undefined}
          />
        ))}
      </svg>
    </span>
  )
}
