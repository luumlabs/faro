import { useEffect, useState } from 'react'
import { platform } from '../api/platform.ts'
import { api, useStore } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { saveSetting, useAct } from './acts.ts'
import { meaningAbout, meaningLabel, meaningLine, meaningPatch, type LocalMeaning } from './significado.ts'
import { Fail, Faint, Line, Remove, Section, Switch, Word } from './parts.tsx'

/*
 * «Buscar por significado en esta Mac» in Ajustes › Modelo de IA: one line with the one thing there is to do now (turn
 * it on, cancel while it comes down, try again, turn it off, remove the model) and, under it, the sentence that says
 * what it is, what it takes and when it is used. On the iPhone or iPad the same line speaks of «tu Mac». What is shown
 * in each case is decided in significado.ts.
 */

/**
 * How it stands. Read when the page opens, and kept by what the server announces: `embeddings.local` carries it whole
 * (the percentage moves without asking again); a change of settings is read again (on, off, which embedder is in use).
 */
function useLocalMeaning() {
  const epoch = useStore((s) => s.connectionEpoch)
  const settings = useStore((s) => s.settings)
  const [status, set] = useState<LocalMeaning | null>()
  useEffect(() => {
    let alive = true
    api()
      .get<LocalMeaning>('/api/embeddings/local')
      .then((s) => alive && set(s))
      .catch(() => alive && set(null))
    const off = api().on((e: { type?: string; status?: LocalMeaning }) => {
      if (e?.type === 'embeddings.local' && e.status) set(e.status)
    })
    return () => {
      alive = false
      off()
    }
  }, [epoch, settings])
  return { status, set }
}

export function Significado() {
  const { status, set } = useLocalMeaning()
  const { busy, failed, run } = useAct()
  const line = meaningLine(status)
  if (!line) return null
  const label = meaningLabel(platform === 'desktop')
  const choose = (on: boolean) => void run(() => saveSetting(meaningPatch(on)))
  return (
    <Section label={t('ajustes.memoria')}>
      <Line label={label}>
        {line.state === 'unsupported' ? (
          <span className="aj-state">{t('ajustes.significadoNoDisponible')}</span>
        ) : line.state === 'downloading' ? (
          <>
            <span className="aj-state">{line.progress}</span>
            <Word disabled={busy} onClick={() => choose(false)}>
              {t('ajustes.cancelar')}
            </Word>
          </>
        ) : line.state === 'checking' ? (
          <span className="aj-state">{t('ajustes.comprobando')}</span>
        ) : line.state === 'failed' ? (
          <>
            <Word disabled={busy} onClick={() => choose(true)}>
              {t('ajustes.reintentar')}
            </Word>
            <Switch label={label} on disabled={busy} onChange={choose} />
          </>
        ) : line.state === 'ready' ? (
          <>
            {line.inUse ? <span className="aj-state on">{t('ajustes.enUso')}</span> : null}
            <Switch label={label} on disabled={busy} onChange={choose} />
          </>
        ) : line.state === 'off' ? (
          <>
            {line.installed ? <Remove busy={busy} onRemove={() => void run(async () => set(await api().del<LocalMeaning>('/api/embeddings/local')))} /> : null}
            <Switch label={label} on={false} disabled={busy} onChange={choose} />
          </>
        ) : null}
      </Line>
      {status ? <Faint>{line.state === 'unsupported' ? t('ajustes.significadoNoAqui') : meaningAbout(status.bytes)}</Faint> : null}
      <Fail>{failed || (line.state === 'failed' ? status?.error : undefined)}</Fail>
    </Section>
  )
}
