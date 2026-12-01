import { LAMP, outlineStrokes, WRITTEN, type OutlineName } from './outline-art.ts'
import { PAINT } from './marks-data.ts'

/*
 * A mark of a plan, a line of time or a comparison (art/outline-art.ts): plain paths, no filter, silent. It is
 * `aria-hidden`: the word that says what it is (done, blocked, for, against) is in the text beside it. Its size is the
 * piece's (styles/outline.css), in `em`, so it grows with the letter. The tick of what is done is written once,
 * and only where the piece has just arrived (`write`).
 */
export function OutlineArt({ name, className, write = false }: { name: OutlineName; className?: string; write?: boolean }) {
  const strokes = outlineStrokes(name)
  const last = strokes.length - 1
  return (
    <svg className={className ? `ol-mark ${className}` : 'ol-mark'} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-mark={name}>
      {strokes.map((s, i) => {
        const lamp = LAMP.has(name) && i === last
        const written = write && WRITTEN.has(name) && i === last
        return (
          <path
            key={i}
            d={s.d}
            fill={s.fill ? PAINT[s.fill] : 'none'}
            fillOpacity={s.fill ? s.fillOpacity : undefined}
            stroke={s.stroke ? PAINT[s.stroke] : undefined}
            strokeOpacity={s.stroke ? s.strokeOpacity : undefined}
            strokeWidth={s.stroke ? s.width : undefined}
            pathLength={written ? 100 : undefined}
            className={lamp ? 'ol-lamp' : written ? 'ol-write' : undefined}
          />
        )
      })}
    </svg>
  )
}
