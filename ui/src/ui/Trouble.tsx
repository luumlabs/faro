import { platform } from '../api/platform.ts'
import type { HealthPart } from '../api/today.ts'
import { useAct } from '../ajustes/acts.ts'
import { MacGuide } from '../ajustes/Mac.tsx'
import { healthAct } from '../components/health.ts'
import { t } from '../i18n/index.ts'

/**
 * Una cosa que no funciona, con lo que la arregla al lado y hecho por Faro hasta donde puede: los permisos de la Mac
 * se abren en su lista exacta (ajustes/Mac.tsx `MacGuide`), la red privada inicia su sesión, y lo demás lleva al
 * sitio de Ajustes donde se arregla. Las frases son las del servidor; aquí solo se añade la mano.
 * En la Bitácora y arriba en Ajustes lleva además «Ahora no» / «Quitar» (`onAside`): lo vio y puede esperar, así que
 * deja de estar ahí mientras siga siendo ese mismo fallo.
 */
export function Trouble({ part: p, onAside, asideLabel }: { part: HealthPart; onAside?: () => void; asideLabel?: string }) {
  const act = healthAct(p.id, platform === 'desktop', !!window.faroDesktop?.tailnetLogin)
  const { busy, failed, run } = useAct()
  const inSettings = asideLabel !== undefined
  const rawDoes = act && act.kind !== 'mac' ? act : null
  const does = rawDoes && !(inSettings && rawDoes.kind === 'settings' && !rawDoes.level) ? rawDoes : null
  const plain = (
    <li>
      {/* With a button that does it, the sentence that told her where to go is not said. */}
      <b>{p.label}.</b> {p.detail} {act ? null : <span>{p.fix}</span>}
      {(does || onAside) && (
        <div className="health-acts">
          {does && (
            <button
              type="button"
              className="btn primary health-do"
              disabled={busy}
              onClick={() => (does.kind === 'tailnet' ? void run(() => window.faroDesktop!.tailnetLogin!()) : window.dispatchEvent(new CustomEvent('faro:open-settings', { detail: { level: does.level } })))}
            >
              {t(does.kind === 'tailnet' ? 'ajustes.iniciarSesion' : inSettings ? 'ui.revisarAqui' : 'ui.abrirAjustes')}
            </button>
          )}
          {onAside && (
            <button type="button" className="link health-aside" onClick={onAside}>
              {asideLabel ?? t('ui.ahoraNo')}
            </button>
          )}
        </div>
      )}
      {failed ? <span role="alert"> {failed}</span> : null}
    </li>
  )
  return act?.kind === 'mac' ? <MacGuide label={p.label} fallback={plain} onAside={onAside} asideLabel={asideLabel} /> : plain
}
