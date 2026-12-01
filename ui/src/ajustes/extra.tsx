import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { Line, Word } from './parts.tsx'

/*
 * Dos piezas que le faltaban a Ajustes, hechas con las de parts.tsx (su sitio natural, si se quieren mover allí):
 *
 *  - «¿Seguro?» para lo que tiene consecuencias que hay que decir: pregunta una vez en la misma línea, como «Quitar»,
 *    pero quien la usa sabe que está preguntando y puede poner al lado la frase de lo que va a pasar.
 *  - Una carga que falló: la frase, tenue, y «Reintentar».
 */

export interface Sure {
  asking: boolean
  ask: () => void
  stop: () => void
}

/** Como «Quitar»: se arrepiente sola si ella no contesta. */
export function useSure(): Sure {
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    if (!asking) return
    const back = setTimeout(() => setAsking(false), 8000)
    return () => clearTimeout(back)
  }, [asking])
  return { asking, ask: useCallback(() => setAsking(true), []), stop: useCallback(() => setAsking(false), []) }
}

/** La palabra que pregunta y, mientras pregunta, el «Sí, …» y el «No». */
export function SureWords({ sure, label, yes, busy, onYes }: { sure: Sure; label: string; yes: string; busy?: boolean; onYes: () => void }) {
  if (!sure.asking)
    return (
      <Word onClick={sure.ask} disabled={busy}>
        {label}
      </Word>
    )
  return (
    <span className="aj-sure">
      <Word
        warn
        disabled={busy}
        onClick={() => {
          sure.stop()
          onYes()
        }}
      >
        {yes}
      </Word>
      <Word onClick={sure.stop}>{t('ajustes.no')}</Word>
    </span>
  )
}

/** Algo que no se pudo leer: se dice sin alarma y se ofrece volver a intentarlo. */
export function Retry({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <Line
      label={
        <span className="aj-quiet" role="status">
          {children}
        </span>
      }
    >
      <Word onClick={onRetry}>{t('ajustes.reintentar')}</Word>
    </Line>
  )
}
