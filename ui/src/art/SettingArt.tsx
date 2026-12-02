import { useId } from 'react'
import { Beacon } from './Lighthouse.tsx'
import { MARK_BOX } from '../../../shared/faro-mark.ts'
import './art.css'

/*
 * The small drawings beside the entries of Ajustes, so the list can be read at a glance: who you are, how Faro
 * works, what you asked of it, what it thinks with, what it is connected to, your iPhone, your passwords, this Mac
 * and your data. In the hand of the controls where she writes (art/AnswerArt.tsx): ink with a tremor, its loops closed
 * the way a hand closes them, over a wash laid loosely beside the lines; never a compass circle or a ruled box. By
 * night the wash takes the pigments that give light (styles/ajustes.css), so the colour is still there in the dark.
 */
export type SettingName = 'tu' | 'trabajo' | 'reglas' | 'modelo' | 'conexiones' | 'iphone' | 'cofre' | 'mac' | 'datos'

const WASH: Record<Exclude<SettingName, 'trabajo'>, React.ReactNode> = {
  tu: (
    <>
      <ellipse cx="63" cy="40" rx="21" ry="19" fill="var(--wash-rose)" opacity="0.75" transform="rotate(-12 63 40)" />
      <path d="M28 104 Q32 70 62 68 Q92 68 96 102 Z" fill="var(--wash-rose)" opacity="0.55" />
    </>
  ),
  reglas: <path d="M30 24 L98 26 L94 104 L28 100 Z" fill="var(--wash-sand)" opacity="0.9" transform="rotate(3 62 62)" />,
  modelo: (
    <>
      <ellipse cx="62" cy="62" rx="33" ry="29" fill="var(--wash-light)" opacity="0.8" transform="rotate(-18 62 62)" />
      <circle cx="90" cy="30" r="11" fill="var(--wash-light)" opacity="0.6" />
    </>
  ),
  conexiones: (
    <>
      <ellipse cx="45" cy="63" rx="24" ry="22" fill="var(--wash-sea)" opacity="0.65" />
      <ellipse cx="78" cy="58" rx="23" ry="22" fill="var(--wash-rose)" opacity="0.6" />
    </>
  ),
  iphone: <path d="M45 20 L86 22 L83 108 L42 104 Z" fill="var(--wash-sea)" opacity="0.6" />,
  cofre: (
    <>
      <ellipse cx="45" cy="48" rx="23" ry="21" fill="var(--wash-light)" opacity="0.85" transform="rotate(-20 45 48)" />
      <path d="M58 66 L100 104 L92 110 L52 74 Z" fill="var(--wash-sand)" opacity="0.7" />
    </>
  ),
  mac: <path d="M20 30 L104 28 L102 86 L22 84 Z" fill="var(--wash-sea)" opacity="0.6" transform="rotate(-2 62 58)" />,
  datos: (
    <>
      <path d="M26 46 L100 46 L94 106 L30 104 Z" fill="var(--wash-sand)" opacity="0.9" />
      <ellipse cx="60" cy="32" rx="30" ry="9" fill="var(--wash-light)" opacity="0.45" />
    </>
  ),
}

const INK: Record<Exclude<SettingName, 'trabajo'>, React.ReactNode> = {
  // A head and its shoulders, the head's loop closed a little past where it began.
  tu: (
    <>
      <path d="M58 22 Q76 21 77 38 Q77 55 60 56 Q43 56 43 39 Q43 25 56 21" />
      <path d="M25 100 Q27 69 59 67 Q91 66 95 99" />
    </>
  ),
  // A page of the logbook with three ticks and what each one is.
  reglas: (
    <>
      <path d="M27 21 Q60 19 94 22 Q96 60 93 99 Q60 101 26 98 Q24 60 27 21" opacity="0.8" />
      <path d="M35 41 Q39 45 42 49 Q46 41 52 33 M35 63 Q39 67 42 71 Q46 63 52 55 M35 85 Q39 89 42 93 Q46 85 52 77" />
      <path d="M61 43 Q74 41 86 43 M61 65 Q74 63 86 65 M61 87 Q70 85 79 87" opacity="0.6" />
    </>
  ),
  // A spark and a smaller one: what it thinks with.
  modelo: (
    <>
      <path d="M60 20 Q63 51 97 58 Q64 66 60 99 Q56 66 23 59 Q57 52 60 20 Z" />
      <path d="M90 20 Q91 29 99 31 Q91 33 90 41 Q89 33 81 31 Q89 29 90 20 Z" opacity="0.7" />
    </>
  ),
  // Two rings through each other, each closed by hand.
  conexiones: (
    <>
      <path d="M42 38 Q65 37 66 60 Q66 83 44 83 Q22 83 22 61 Q22 40 40 38" />
      <path d="M78 37 Q99 38 98 60 Q98 82 76 82 Q54 82 54 60 Q55 39 75 37" />
    </>
  ),
  iphone: (
    <>
      <path d="M47 17 Q60 16 74 17 Q80 17 80 24 Q81 60 80 97 Q80 103 73 103 Q60 104 47 103 Q40 103 40 96 Q39 60 40 24 Q40 17 47 17" />
      <path d="M54 27 Q60 26 66 27" opacity="0.7" />
      <path d="M54 95 Q60 94 66 95" opacity="0.5" />
    </>
  ),
  // A key: its bow with the hole, its shaft and two teeth.
  cofre: (
    <>
      <path d="M40 27 Q61 26 61 46 Q61 66 42 66 Q23 66 23 47 Q23 29 38 27" />
      <path d="M38 41 Q45 40 45 47 Q45 53 39 53 Q33 52 33 47 Q33 41 37 41" opacity="0.7" />
      <path d="M55 60 Q76 80 98 101 M84 87 Q89 82 94 77 M72 75 Q76 71 80 67" />
    </>
  ),
  // A Mac's screen on its foot.
  mac: (
    <>
      <path d="M19 27 Q60 25 101 27 Q102 53 100 79 Q60 81 20 79 Q18 53 19 27" />
      <path d="M60 80 Q59 89 60 97 M44 98 Q60 96 76 98" />
    </>
  ),
  // A box of papers with its lid: what is yours, to take away or to clear.
  datos: (
    <>
      <path d="M23 44 Q60 42 97 44 Q95 72 91 100 Q60 102 29 100 Q25 72 23 44" />
      <path d="M31 43 Q34 34 37 26 Q60 24 83 26 Q86 34 89 43" />
      <path d="M50 63 Q60 62 70 63" opacity="0.7" />
    </>
  ),
}

export function SettingArt({ name, size = 30 }: { name: SettingName; size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  if (name === 'trabajo') return (
    <svg className="setting-art" viewBox={MARK_BOX} width={size} height={size} aria-hidden="true"><Beacon /></svg>
  )
  return (
    <svg className="setting-art" viewBox="8 8 104 104" width={size} height={size} aria-hidden="true">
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
      <g className="setting-wash" filter={`url(#${uid}w)`}>{WASH[name]}</g>
      <g filter={`url(#${uid}i)`} fill="none" stroke="var(--ink)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" opacity="0.88">
        {INK[name]}
      </g>
    </svg>
  )
}
