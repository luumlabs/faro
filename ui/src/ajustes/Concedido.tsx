import { useEffect, useMemo, useState } from 'react'
import { api, toast, useStore } from '../api/store.ts'
import { Named } from '../art/Marks.tsx'
import { t } from '../i18n/index.ts'
import { useAct, useLoad } from './acts.ts'
import { grantedRows, removal, type Check, type Routine, type Row } from './concedido.ts'
import { Fail, Line, Remove, Word } from './parts.tsx'

/*
 * Lo que ella concedió y sigue en pie, como más líneas de «Cómo lo quieres»: quién puede consultar a quién entre sus
 * agentes, lo que está en marcha, lo que Faro hace con horario, lo que se apuntó para volver a mirar y sus otros
 * agentes. Cada línea es una frase con su «Quitar»; se va de la lista cuando el servidor dice que ya no está.
 * Qué se enseña y con qué palabras se decide en concedido.ts.
 */

export interface Granted {
  rows: Row[]
  /** Alguna lista no se pudo leer. */
  failed: boolean
  /** Nada que enseñar (ni un fallo que decir): con el resto de la sección vacío, la sección no aparece. */
  empty: boolean
  reload: () => void
}

/** Lee lo concedido. Se llama desde la sección, que necesita saber si hay algo antes de dibujarse. */
export function useGranted(): Granted {
  const agents = useStore((s) => s.agents)
  // Solo Faro: solo se muestran rutinas programadas y chequeos pendientes (sin equipo ni colaboraciones inter-agente).
  const routines = useLoad<Routine[]>('/api/tasks', ['task.updated'])
  const checks = useLoad<Check[]>('/api/checks', ['check.updated'])
  const rows = useMemo(
    () => grantedRows({ agents: agents.filter((a) => a.role === 'main'), open: [], suggestions: [], collab: [], between: [], routines: routines.data, checks: checks.data }),
    [agents, routines.data, checks.data],
  )
  const failed = !!(routines.failed || checks.failed)
  const reload = () => {
    routines.reload()
    checks.reload()
  }
  return { rows, failed, empty: !rows.length && !failed, reload }
}

/** La frase de una línea, con el emblema de su agente al lado cuando lo tiene. */
function RowLine({ row }: { row: Row }) {
  const line = <span className="selectable">{row.line}</span>
  return row.mark ? <Named mark={row.mark}>{line}</Named> : line
}

/** «Quitar» a un agente dice antes qué se va con él; se arrepiente solo si ella no contesta. */
function RemoveAgent({ row, busy, onRemove }: { row: Row; busy: boolean; onRemove: () => void }) {
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    if (!asking) return
    const back = setTimeout(() => setAsking(false), 12_000)
    return () => clearTimeout(back)
  }, [asking])
  return (
    <Line label={<RowLine row={row} />} detail={asking ? <span role="status">{t('concedido.quitarAgente')}</span> : row.detail}>
      {asking ? (
        <span className="aj-sure">
          <Word
            warn
            disabled={busy}
            onClick={() => {
              setAsking(false)
              onRemove()
            }}
          >
            {t('ajustes.siQuitar')}
          </Word>
          <Word onClick={() => setAsking(false)}>{t('ajustes.no')}</Word>
        </span>
      ) : (
        <Word disabled={busy} onClick={() => setAsking(true)}>
          {t('ajustes.quitar')}
        </Word>
      )}
    </Line>
  )
}

export function Concedido({ granted }: { granted: Granted }) {
  const { busy, failed, run } = useAct()
  const remove = (row: Row) => {
    const { method, path, body } = removal(row)
    // Se relee después: la línea se va cuando el servidor ya no la devuelve (un agente, cuando llega su aviso). El «No,
    // gracias» a un agente propuesto es para siempre en su tema: Faro se lo dice, como en su tarjeta.
    void run(() => (method === 'post' ? api().post(path, body) : api().del(path))).then((ok) => {
      if (ok && row.kind === 'suggestion') toast(t('choiceCard.agentNoMore'))
      granted.reload()
    })
  }
  return (
    <>
      {granted.rows.map((row) =>
        row.kind === 'agent' ? (
          <RemoveAgent key={`${row.kind}:${row.id}`} row={row} busy={busy} onRemove={() => remove(row)} />
        ) : row.kind === 'suggestion' ? (
          <Line key={`${row.kind}:${row.id}`} label={<RowLine row={row} />} detail={row.detail}>
            <Word disabled={busy} onClick={() => remove(row)}>
              {t('concedido.noGracias')}
            </Word>
          </Line>
        ) : (
          <Line key={`${row.kind}:${row.id}`} label={<span className="selectable">{row.line}</span>} detail={row.detail}>
            {row.kind === 'open' ? <Remove busy={busy} label={t('concedido.cancelar')} yes={t('concedido.siCancelar')} onRemove={() => remove(row)} /> : <Remove busy={busy} onRemove={() => remove(row)} />}
          </Line>
        ),
      )}
      {granted.failed ? (
        <Line label={<span className="aj-state">{t('concedido.noPudeLeer')}</span>}>
          <Word onClick={granted.reload}>{t('concedido.reintentar')}</Word>
        </Line>
      ) : null}
      <Fail>{failed}</Fail>
    </>
  )
}
