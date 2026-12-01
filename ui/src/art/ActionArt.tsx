import { useId } from 'react'
import type { ActionKind } from '../components/chat/action-art.ts'
import { Beacon } from './Lighthouse.tsx'
import { MARK_BOX } from '../../../shared/faro-mark.ts'
import './art.css'

/*
 * What Faro is doing, painted small beside the line that says it: the lighthouse sweeping while it thinks, a boat
 * crossing while it browses, a page turning while it reads… Each is a few ink lines over a wash, in the hand of
 * Faro's icon, and moves in slow motion and in few frames (art.css: steps), like something painted frame by frame.
 * They stop when Faro is not in front (the same `data-away` as the lighthouse) and when she asked for less motion.
 */

const WASH: Record<Exclude<ActionKind, 'think'>, React.ReactNode> = {
  sail: (
    <>
      <ellipse cx="60" cy="68" rx="52" ry="11" fill="var(--wash-sea)" opacity="0.5" />
      <g className="aa-boat">
        <path d="M46 52 L74 52 L68 62 L52 62 Z" fill="var(--wash-rose)" opacity="0.75" />
        <path d="M60 52 L60 26 L76 48 Z" fill="var(--wash-sand)" opacity="0.9" />
      </g>
    </>
  ),
  read: (
    <>
      <path d="M20 28 Q40 22 60 30 L60 74 Q40 66 20 72 Z" fill="var(--wash-sand)" opacity="0.9" />
      <path d="M100 28 Q80 22 60 30 L60 74 Q80 66 100 72 Z" fill="var(--wash-sand)" opacity="0.7" />
    </>
  ),
  write: <path d="M24 14 L96 14 L96 78 L24 78 Z" fill="var(--wash-sand)" opacity="0.85" />,
  look: (
    <g className="aa-glass">
      <circle cx="56" cy="42" r="17" fill="var(--wash-light)" opacity="0.5" />
    </g>
  ),
  mail: (
    <>
      <g className="aa-letter">
        <path d="M38 28 L82 28 L82 62 L38 62 Z" fill="var(--wash-sand)" opacity="0.95" />
      </g>
      <path d="M26 40 L94 40 L94 78 L26 78 Z" fill="var(--wash-rose)" opacity="0.6" />
    </>
  ),
  mac: (
    <>
      <path d="M14 16 L106 16 L106 74 L14 74 Z" fill="var(--wash-sea)" opacity="0.4" />
      <g className="aa-point">
        <circle cx="50" cy="26" r="15" fill="var(--wash-light)" opacity="0.9" />
      </g>
    </>
  ),
  time: (
    <>
      <g className="aa-sun">
        <circle cx="26" cy="62" r="12" fill="var(--wash-light)" opacity="0.9" />
      </g>
      <path d="M8 66 L112 66 L112 82 L8 82 Z" fill="var(--wash-sea)" opacity="0.55" />
    </>
  ),
  coin: (
    <>
      <ellipse cx="46" cy="66" rx="26" ry="16" fill="var(--wash-light)" opacity="0.7" />
      <g className="aa-coin">
        <circle cx="86" cy="38" r="17" fill="var(--wash-sand)" opacity="0.95" />
      </g>
    </>
  ),
  memory: <circle cx="60" cy="46" r="30" fill="var(--wash-rose)" opacity="0.4" />,
}

const INK: Record<Exclude<ActionKind, 'think'>, React.ReactNode> = {
  sail: (
    <>
      <g className="aa-boat">
        <path d="M46 52 L74 52 L68 62 L52 62 Z" />
        <path d="M60 52 L60 26 L76 48 L60 48" />
      </g>
      <path className="aa-sea" d="M8 70 Q23 64 38 70 T68 70 T112 70" />
    </>
  ),
  read: (
    <>
      <path d="M20 28 Q40 22 60 30 L60 74 Q40 66 20 72 Z" />
      <path d="M100 28 Q80 22 60 30 M60 74 Q80 66 100 72 L100 28" />
      <path d="M30 40 Q40 37 51 41 M30 52 Q40 49 51 53" opacity="0.6" />
      <path className="aa-page" d="M60 30 Q78 24 95 29 L95 69 Q78 64 60 72" />
    </>
  ),
  write: (
    <>
      <path d="M24 14 L96 14 L96 78 L24 78 Z" opacity="0.7" />
      <path className="aa-w aa-w1" pathLength={100} d="M34 30 Q46 25 58 30 T86 29" />
      <path className="aa-w aa-w2" pathLength={100} d="M34 46 Q46 41 58 46 T86 45" />
      <path className="aa-w aa-w3" pathLength={100} d="M34 62 Q46 57 58 62 T74 61" />
    </>
  ),
  look: (
    <>
      <path d="M18 26 L102 26 M18 42 L92 42 M18 58 L102 58 M18 74 L70 74" opacity="0.4" />
      <g className="aa-glass">
        <circle cx="56" cy="42" r="17" />
        <path d="M68 55 L82 69" />
      </g>
    </>
  ),
  mail: (
    <>
      <g className="aa-letter">
        <path d="M38 28 L82 28 L82 62 L38 62 Z" />
        <path d="M46 38 L74 38" opacity="0.6" />
      </g>
      <path d="M26 40 L94 40 L94 78 L26 78 Z" />
      <path d="M26 78 L52 59 M94 78 L68 59" />
      <path className="aa-flap" d="M26 40 L60 63 L94 40" />
    </>
  ),
  // Faro's own pointer, alone and large (a screen with a tiny arrow inside was a smudge at this size): it glides
  // across the window it is working in, and dips where it presses.
  mac: (
    <>
      <path d="M16 79 Q60 76 104 79" opacity="0.55" />
      <g className="aa-point">
        <path d="M50 22 L50 64 L60.5 54.5 L68 72 L77 68 L69.5 51 L84 51 Z" fill="var(--paper-raised)" />
      </g>
    </>
  ),
  time: (
    <>
      <g className="aa-sun">
        <circle cx="26" cy="62" r="12" />
      </g>
      <path d="M8 66 Q34 63 60 66 T112 66" />
      <path d="M22 76 Q40 73 58 76 M70 77 Q84 74 98 77" opacity="0.5" />
    </>
  ),
  coin: (
    <>
      <ellipse cx="46" cy="56" rx="24" ry="8" />
      <path d="M22 56 L22 68 Q46 82 70 68 L70 56" />
      <g className="aa-coin">
        <circle cx="86" cy="38" r="17" />
        <path d="M86 30 L86 46" opacity="0.7" />
      </g>
    </>
  ),
  memory: <path className="aa-w aa-spiral" pathLength={100} d="M60 46 Q66 40 70 48 Q72 60 58 62 Q40 60 42 42 Q48 22 70 26 Q94 34 88 60 Q80 80 54 78" />,
}

export function ActionArt({ kind }: { kind: ActionKind }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  if (kind === 'think') return (
    <svg className="action-art action-art-faro" viewBox={MARK_BOX} aria-hidden="true"><Beacon animated /></svg>
  )
  return (
    <svg className="action-art" viewBox="0 0 120 90" aria-hidden="true">
      <defs>
        <filter id={`${uid}i`} x="-10%" y="-10%" width="120%" height="120%">
          <feTurbulence type="fractalNoise" baseFrequency="0.04" numOctaves="2" seed="9" result="n" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="3" xChannelSelector="R" yChannelSelector="G" />
        </filter>
        <filter id={`${uid}w`} x="-30%" y="-30%" width="160%" height="160%">
          <feTurbulence type="fractalNoise" baseFrequency="0.05 0.09" numOctaves="2" seed="3" result="n" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="9" xChannelSelector="R" yChannelSelector="G" result="d" />
          <feGaussianBlur in="d" stdDeviation="1.6" />
        </filter>
      </defs>
      <g filter={`url(#${uid}w)`}>{WASH[kind]}</g>
      <g filter={`url(#${uid}i)`} fill="none" stroke="var(--ink)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" opacity="0.85">
        {INK[kind]}
      </g>
    </svg>
  )
}
