import type { ReactNode } from 'react'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { SkyBirds } from '../art/SkyBirds.tsx'
import { Wash } from '../art/Wash.tsx'
import { t } from '../i18n/index.ts'

/** Mientras llega al servidor, o cuando no llega: el faro, una frase y, si hace falta, cómo seguir. */
export function Waiting({ line, onRetry, children }: { line: string; onRetry?: () => void; children?: ReactNode }) {
  return (
    <div className="waiting">
      <Wash scene="tide" />
      <SkyBirds variant="header" />
      <div className="waiting-in rise-in">
        <Lighthouse size={132} lit={!onRetry} />
        <p className="waiting-line">{line}</p>
        {onRetry && (
          <button type="button" className="btn" onClick={onRetry}>
            {t('ui.reintentar')}
          </button>
        )}
        {children}
      </div>
    </div>
  )
}
