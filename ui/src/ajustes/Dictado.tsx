import { useEffect, useState } from 'react'
import { platform } from '../api/platform.ts'
import { api, useStore } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { saveSetting, useAct } from './acts.ts'
import { dictationAbout, dictationLabel, dictationLine, dictationPatch, type DictationModel, type LocalDictation } from './dictado.ts'
import { Fail, Faint, Line, Remove, Switch, Word } from './parts.tsx'

/*
 * «Dictado en esta Mac» in Ajustes › Cómo trabajo: one line with the one thing there is to do now (install the
 * model, cancel while it comes down, switch it on or off, remove it) and, under it, the sentence that says what it
 * is and what it does not understand. On the iPhone or iPad the same line speaks of «tu Mac»: the audio is
 * transcribed there. What is shown in each case is decided in dictado.ts.
 */

export interface Dictation {
  /** undefined while it is being read; null when it could not be. */
  status: LocalDictation | null | undefined
  set: (status: LocalDictation) => void
}

/**
 * How dictation on the Mac stands. Read when Ajustes opens, so the line is whole by the time its page is drawn, and
 * kept by what the server announces: `voice.local` carries it whole, and the percentage moves without asking again.
 */
export function useLocalDictation(model: DictationModel): Dictation {
  const epoch = useStore((s) => s.connectionEpoch)
  const [status, set] = useState<LocalDictation | null>()
  useEffect(() => {
    let alive = true
    api()
      .get<LocalDictation>(`/api/voice/local?model=${model}`)
      .then((s) => alive && set(s))
      .catch(() => alive && set(null))
    // (A server from before there were two models says nothing of which: it only had SenseVoice.)
    const off = api().on((e: { type?: string; model?: string; status?: LocalDictation }) => {
      if (e?.type === 'voice.local' && e.status && (e.model ?? 'sensevoice') === model) set(e.status)
    })
    return () => {
      alive = false
      off()
    }
  }, [epoch, model])
  return { status, set }
}

/** The sentence goes under the line, at full width: what is at the line's side changes, and nothing below it moves. */
export function Dictado({ dictation, model }: { dictation: Dictation; model: DictationModel }) {
  const settings = useStore((s) => s.settings as Record<string, unknown> | undefined)
  const { busy, failed, run } = useAct()
  const line = dictationLine(dictation.status, settings, model)
  if (!line) return null
  const label = dictationLabel(platform === 'desktop', model)
  const ask = (request: () => Promise<LocalDictation>) => void run(async () => dictation.set(await request()))
  return (
    <>
      <Line label={label}>
        {line.state === 'absent' ? (
          <Word disabled={busy} onClick={() => ask(() => api().post<LocalDictation>('/api/voice/local/install', { model }))}>
            {t('concedido.instalar')}
          </Word>
        ) : line.state === 'installing' ? (
          <>
            <span className="aj-state">{line.progress}</span>
            <Word disabled={busy} onClick={() => ask(() => api().post<LocalDictation>('/api/voice/local/cancel', { model }))}>
              {t('ajustes.cancelar')}
            </Word>
          </>
        ) : line.state === 'installed' ? (
          <>
            <Switch label={label} on={line.on} disabled={busy} onChange={(on) => void run(() => saveSetting(dictationPatch(on, model)))} />
            <Remove busy={busy} onRemove={() => ask(() => api().del<LocalDictation>(`/api/voice/local?model=${model}`))} />
          </>
        ) : null}
      </Line>
      <Faint>{dictationAbout(model)}</Faint>
      <Fail>{failed || dictation.status?.error}</Fail>
    </>
  )
}
