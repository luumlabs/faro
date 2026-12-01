import { Beacon } from './Lighthouse.tsx'
import { MARK_BOX } from '../../../shared/faro-mark.ts'
import './art.css'

/** Ink illustrations for the three destinations in the app. */
export type PlaceName = 'bitacora' | 'faro' | 'finanzas'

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
  // Monedas en trazos caligráficos sueltos + un destello dorado en la moneda alta.
  finanzas: (
    <>
      <path d="M22,64C34,57,62,57,74,64C62,71,34,71,22,64Z" />
      <path d="M23,77C37,86,59,86,73,77" />
      <path d="M25,90C39,98,57,98,71,90" />
      <path d="M84,28C94,28,100,36,99,45C98,54,90,59,81,58C72,57,67,49,68,40C69,32,76,28,84,28" />
      <path d="M83,38C83.5,42,83.5,46,84,49" stroke="var(--beam)" strokeWidth="6" />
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
