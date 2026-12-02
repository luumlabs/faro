import { useId } from 'react'
import './art.css'

/*
 * Small controls drawn instead of written. What can be done with an answer: two sheets for copying, a bottle with a
 * message on the water for sharing, a horn with its sound for listening (and a square to stop it, a tick once copied).
 * And what she does where she writes to Faro (chat/Composer.tsx): a cross of ink to add something, a microphone to
 * speak, an arrow rising into the light to send. The hand is the one of the phone's dock (art/PlaceArt.tsx): ink with a
 * tremor over a wash that bleeds, few and thick lines so they hold at 20 points. The word stays as the button's name
 * (and its tooltip on the Mac).
 */
export type AnswerAct = 'copy' | 'copied' | 'share' | 'listen' | 'stop' | 'saved' | 'chosen' | 'returned' | 'attach' | 'speak' | 'send'

const CONFIRM_ACTS = new Set<AnswerAct>(['copied', 'saved', 'chosen', 'returned'])

const WASH: Record<AnswerAct, React.ReactNode> = {
  // The colour is laid loosely, a little off the lines, as a brush does.
  copy: (
    <>
      <path d="M46 14 L100 20 L96 82 L42 78 Z" fill="var(--wash-sea)" opacity="0.45" />
      <path d="M20 40 L80 34 L84 100 L26 106 Z" fill="var(--wash-sand)" opacity="0.85" />
    </>
  ),
  copied: <ellipse cx="56" cy="66" rx="34" ry="27" fill="var(--wash-sea)" opacity="0.55" transform="rotate(-12 56 66)" />,
  saved: <ellipse cx="60" cy="62" rx="36" ry="28" fill="var(--wash-light)" opacity="0.55" transform="rotate(-8 60 62)" />,
  chosen: <ellipse cx="58" cy="62" rx="34" ry="25" fill="var(--wash-light)" opacity="0.6" transform="rotate(10 58 62)" />,
  returned: (
    <>
      <ellipse cx="60" cy="62" rx="35" ry="26" fill="var(--wash-light)" opacity="0.52" transform="rotate(-14 60 62)" />
      <ellipse cx="46" cy="68" rx="20" ry="16" fill="var(--wash-sea)" opacity="0.35" />
    </>
  ),
  share: (
    <>
      <path d="M28 44 L72 44 Q86 44 88 52 L100 52 L100 60 L88 60 Q86 68 72 68 L28 68 Q22 68 22 56 Q22 44 28 44 Z" fill="var(--wash-sea)" opacity="0.55" transform="rotate(-18 60 56)" />
      <path d="M14 86 Q60 78 106 86 L106 100 L14 100 Z" fill="var(--wash-sea)" opacity="0.45" />
      <path d="M36 50 L66 50 L66 62 L36 62 Z" fill="var(--wash-sand)" opacity="0.95" transform="rotate(-18 60 56)" />
    </>
  ),
  listen: (
    <>
      <path d="M18 46 L42 44 L66 24 L64 96 L40 76 L20 74 Z" fill="var(--wash-sand)" opacity="0.85" />
      <ellipse cx="88" cy="60" rx="20" ry="34" fill="var(--wash-sea)" opacity="0.45" transform="rotate(6 88 60)" />
    </>
  ),
  stop: <path d="M32 34 L88 32 L86 88 L34 86 Z" fill="var(--wash-rose)" opacity="0.7" />,
  attach: <ellipse cx="58" cy="62" rx="31" ry="27" fill="var(--wash-sand)" opacity="0.8" transform="rotate(-10 58 62)" />,
  speak: (
    <>
      <path d="M44 22 L76 20 L78 70 L42 72 Z" fill="var(--wash-sea)" opacity="0.5" />
      <ellipse cx="60" cy="100" rx="22" ry="6" fill="var(--wash-sand)" opacity="0.7" />
    </>
  ),
  send: <ellipse cx="60" cy="56" rx="28" ry="36" fill="var(--wash-light)" opacity="0.6" transform="rotate(6 60 56)" />,
}

const INK: Record<AnswerAct, React.ReactNode> = {
  // A sheet with a few written lines over another one, a little behind and above it.
  copy: (
    <>
      <path d="M45 37 L46 19 L97 21 L95 79 L80 79" />
      <path d="M25 39 L78 38 Q79 70 79 101 L25 102 Q24 70 25 39" />
      <path d="M34 56 Q50 53 68 57 M34 70 Q48 67 66 71 M34 84 Q42 82 54 85" opacity="0.6" />
    </>
  ),
  copied: <path className="answer-tick" d="M30 60 Q40 70 50 84 Q66 56 94 32" />,
  saved: <path className="answer-tick" d="M28 62 Q40 73 50 84 Q68 54 92 34" />,
  chosen: <path className="answer-tick" d="M30 61 Q41 72 50 83 Q67 56 92 35" />,
  returned: (
    <>
      <path className="answer-tick" d="M30 62 Q40 72 49 82 Q66 56 91 35" />
      <path d="M22 44 Q28 24 52 24" opacity="0.55" />
    </>
  ),
  // A message in a bottle, drifting off on the water.
  share: (
    <>
      <g transform="rotate(-18 60 56)">
        <path d="M28 44 L72 44 Q86 44 88 52 L100 52 L100 60 L88 60 Q86 68 72 68 L28 68 Q22 68 22 56 Q22 44 28 44 Z" />
        <path d="M38 52 L64 52 M38 60 L58 60" opacity="0.65" />
      </g>
      <path d="M14 92 Q30 86 46 92 T78 92 T110 92" opacity="0.7" />
    </>
  ),
  // A horn and the sound it makes, in two waves.
  listen: (
    <>
      <path d="M22 49 L40 48 L62 29 Q63 60 62 91 L40 72 L22 71 Q21 60 22 49" />
      <path d="M76 47 Q85 60 76 73" />
      <path d="M88 35 Q103 60 88 85" opacity="0.75" />
    </>
  ),
  stop: <path d="M37 37 L83 36 Q84 60 83 84 L37 84 Q36 60 37 37" />,
  // A cross of ink, a little uneven: something to add.
  attach: <path d="M60 30 Q61 60 60 90 M30 61 Q60 59 90 60" />,
  // A microphone in its cradle, on its foot.
  speak: (
    <>
      <path d="M49 34 Q49 22 60 22 Q71 22 71 34 L71 56 Q71 68 60 68 Q49 68 49 56 Q48 45 49 34" />
      <path d="M38 52 Q38 80 60 80 Q82 80 82 52" />
      <path d="M60 80 L60 96 M46 98 Q60 96 74 98" />
    </>
  ),
  // An arrow rising into the light: going to Faro.
  send: <path d="M60 94 Q59 62 60 28 M37 51 Q49 40 60 27 Q71 40 83 51" />,
}

export function AnswerArt({ act, size = 20 }: { act: AnswerAct; size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const confirm = CONFIRM_ACTS.has(act)
  return (
    <svg className={`answer-art${confirm ? ' is-confirm' : ''}`} viewBox="8 8 104 104" width={size} height={size} aria-hidden="true">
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
      <g className={confirm ? 'answer-wash-bloom' : undefined} filter={`url(#${uid}w)`}>{WASH[act]}</g>
      <g filter={`url(#${uid}i)`} fill="none" stroke="var(--ink)" strokeWidth="3.8" strokeLinecap="round" strokeLinejoin="round" opacity="0.85">
        {INK[act]}
      </g>
    </svg>
  )
}

/** Delicate inline ink-and-watercolour confirmation whisper for save / choose / return actions. */
export function InkConfirm({ act, label, className }: { act: 'copied' | 'saved' | 'chosen' | 'returned'; label: string; className?: string }) {
  return (
    <span className={`ink-confirm${className ? ` ${className}` : ''}`} role="status" aria-live="polite">
      <AnswerArt act={act} size={17} />
      <span>{label}</span>
    </span>
  )
}
