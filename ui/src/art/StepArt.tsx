import { memo } from 'react'
import { PAINT } from './marks-data.ts'
import type { StepKind } from '../components/chat/step-kind.ts'
import { stepStrokes } from './step-art.ts'

/*
 * A step's small drawing (art/step-art.ts): plain paths, no filter, silent (`aria-hidden`): the words beside it say
 * what the step is.
 */
export const StepArt = memo(function StepArt({ kind, className }: { kind: StepKind; className?: string }) {
  return (
    <span className={className ? `step-art ${className}` : 'step-art'} aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        {stepStrokes(kind).map((s, i) => (
          <path
            key={i}
            d={s.d}
            fill={s.fill ? PAINT[s.fill] : 'none'}
            fillOpacity={s.fill ? s.fillOpacity : undefined}
            stroke={s.stroke ? PAINT[s.stroke] : undefined}
            strokeOpacity={s.stroke ? s.strokeOpacity : undefined}
            strokeWidth={s.stroke ? s.width : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </svg>
    </span>
  )
})
