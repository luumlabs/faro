import { createContext } from 'react'

/**
 * Impulso de cielo al cambiar entre los tres lugares de Faro (`bitacora` ↔ `faro` ↔ `finanzas`):
 * las nubes y las palomas sienten una ráfaga rápida en la dirección del viaje y desaceleran
 * suavemente en doble paralaje hasta acoplarse en el nuevo apartado.
 */
export interface SkyTravel {
  seq: number
  /** `1` al viajar hacia la derecha (Bitácora → Faro → Finanzas); `-1` hacia la izquierda. */
  dir: -1 | 1
  /** Cuántos lugares saltó (`1` contiguo, `2` de extremo a extremo). */
  span: 1 | 2
  /** Lugar destino cuya aguada entra con el impulso. */
  target: string
}

export const SkyMotionContext = createContext<SkyTravel | null>(null)
export const ViewPlaceContext = createContext<string | null>(null)
/** Whether the enclosing view is currently visible and interactive (offscreen views pause SVG SMIL loops). */
export const ViewActiveContext = createContext<boolean>(true)
