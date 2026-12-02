import { Beacon } from './Lighthouse.tsx'
import { MARK_BOX } from '../../../shared/faro-mark.ts'
import './art.css'

/** Ink illustrations for the two destinations in the app. */
export type PlaceName = 'bitacora' | 'faro'

const CALLIGRAPHY: Record<Exclude<PlaceName, 'faro'>, React.ReactNode> = {
  // Cuaderno abierto en 5 trazos caligráficos sueltos + cinta dorada.
  bitacora: (
    <>
      <path d="M18,40C34,32,48,35,58,44" />
      <path d="M102,40C86,32,72,35,62,44" />
      <path d="M20,42C19,60,19,74,21,88C36,81,49,84,58,92" />
      <path d="M100,42C101,60,101,74,99,88C84,81,71,84,62,92" />
      <path d="M60,46C60,62,60,78,60,92" />
      <path d="M58,95C59,102,61,106,65,103" stroke="var(--beam)" strokeWidth="6.2" />
    </>
  ),
}

export function PlaceArt({ place, size = 34, active = false }: { place: PlaceName; size?: number; active?: boolean }) {
  if (place === 'faro') return (
    <svg className="place-art" viewBox={MARK_BOX} width={size} height={size} aria-hidden="true"><Beacon animated={active} /></svg>
  )
  return (
    <svg className="place-art" viewBox="8 8 104 104" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="var(--ink)" strokeWidth="5.4" strokeLinecap="round" strokeLinejoin="round" opacity="0.9">
        {CALLIGRAPHY[place]}
      </g>
    </svg>
  )
}
