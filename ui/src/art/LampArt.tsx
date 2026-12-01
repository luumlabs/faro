import { GALLERY, LIGHT, ROOF } from '../../../shared/faro-mark.ts'
import type { LampState } from './lamp.ts'
export type { LampState }

export function LampArt({ state, level = 1, className = '' }: { state: LampState; level?: number; className?: string }) {
  const fraction = state === 'out' ? 0 : state === 'lit' ? 1 : Math.max(0.22, Math.min(1, level))
  return (
    <span className={`lamp-art ${className}`} aria-hidden="true">
      <svg viewBox="4 -1 16 16" focusable="false">
        <path d={ROOF} fill="currentColor" />
        <path d={GALLERY} fill="currentColor" />
        <path d={LIGHT} fill={state === 'low' ? 'var(--warn)' : 'var(--beam)'} opacity={fraction || 0.25}
          transform={`translate(0 9.6) scale(1 ${0.35 + fraction * 0.65}) translate(0 -9.6)`} />

      </svg>
    </span>
  )
}
