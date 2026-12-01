import { useId } from 'react'
import { Beacon } from './Lighthouse.tsx'
import { MARK_BOX } from '../../../shared/faro-mark.ts'
import './art.css'

/*
 * The small drawings beside the entries of Ajustes, so the list can be read at a glance: who you are, how Faro
 * works, what you asked of it, what it thinks with, what it is connected to, your iPhone, your passwords, this Mac
 * and your data. Ink over a wash, in the hand of Faro's icon, still, drawn for 30 points.
 */
export type SettingName = 'tu' | 'trabajo' | 'reglas' | 'modelo' | 'conexiones' | 'iphone' | 'cofre' | 'mac' | 'datos'

const WASH: Record<Exclude<SettingName, 'trabajo'>, React.ReactNode> = {
  tu: <path d="M60 22 A17 17 0 1 0 60 56 A17 17 0 1 0 60 22 M26 100 Q28 66 60 66 Q92 66 94 100 Z" fill="var(--wash-rose)" opacity="0.7" />,
  reglas: <path d="M24 20 L96 20 L96 100 L24 100 Z" fill="var(--wash-sand)" opacity="0.85" />,
  modelo: <circle cx="60" cy="60" r="30" fill="var(--wash-light)" opacity="0.75" />,
  conexiones: (
    <>
      <circle cx="44" cy="60" r="22" fill="var(--wash-sea)" opacity="0.55" />
      <circle cx="76" cy="60" r="22" fill="var(--wash-rose)" opacity="0.5" />
    </>
  ),
  iphone: <path d="M40 16 L80 16 L80 104 L40 104 Z" fill="var(--wash-sea)" opacity="0.5" />,
  cofre: <circle cx="42" cy="46" r="20" fill="var(--wash-light)" opacity="0.8" />,
  mac: <path d="M18 26 L102 26 L102 80 L18 80 Z" fill="var(--wash-sea)" opacity="0.5" />,
  datos: <path d="M22 42 L98 42 L92 100 L28 100 Z" fill="var(--wash-sand)" opacity="0.85" />,
}

const INK: Record<Exclude<SettingName, 'trabajo'>, React.ReactNode> = {
  tu: (
    <>
      <circle cx="60" cy="39" r="17" />
      <path d="M26 100 Q28 66 60 66 Q92 66 94 100" />
    </>
  ),
  reglas: (
    <>
      <path d="M24 20 L96 20 L96 100 L24 100 Z" opacity="0.75" />
      <path d="M34 40 L40 46 L50 34 M34 62 L40 68 L50 56 M34 84 L40 90 L50 78" />
      <path d="M60 42 L86 42 M60 64 L86 64 M60 86 L78 86" opacity="0.6" />
    </>
  ),
  // A four-pointed spark: what it thinks with.
  modelo: <path d="M60 22 Q64 52 98 60 Q64 68 60 98 Q56 68 22 60 Q56 52 60 22 Z" />,
  conexiones: (
    <>
      <circle cx="44" cy="60" r="22" />
      <circle cx="76" cy="60" r="22" />
    </>
  ),
  iphone: (
    <>
      <path d="M46 16 L74 16 Q80 16 80 22 L80 98 Q80 104 74 104 L46 104 Q40 104 40 98 L40 22 Q40 16 46 16 Z" />
      <path d="M54 26 L66 26" opacity="0.7" />
    </>
  ),
  cofre: (
    <>
      <circle cx="42" cy="46" r="20" />
      <path d="M56 60 L98 100 M84 86 L94 76 M72 74 L80 66" />
    </>
  ),
  mac: (
    <>
      <path d="M18 26 L102 26 L102 80 L18 80 Z" />
      <path d="M44 98 L76 98 M60 80 L60 98" />
    </>
  ),
  datos: (
    <>
      <path d="M22 42 L98 42 L92 100 L28 100 Z" />
      <path d="M30 42 L36 26 L84 26 L90 42" />
      <path d="M50 62 L70 62" opacity="0.7" />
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
        <filter id={`${uid}w`} x="-30%" y="-30%" width="160%" height="160%">
          <feTurbulence type="fractalNoise" baseFrequency="0.05 0.09" numOctaves="2" seed="3" result="n" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="9" xChannelSelector="R" yChannelSelector="G" result="d" />
          <feGaussianBlur in="d" stdDeviation="1.6" />
        </filter>
      </defs>
      <g filter={`url(#${uid}w)`} opacity="0.55">{WASH[name]}</g>
      <g fill="none" stroke="var(--ink)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" opacity="0.88">
        {INK[name]}
      </g>
    </svg>
  )
}
