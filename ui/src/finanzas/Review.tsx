import { useEffect, useState } from 'react'
import type { BankingReviewStatus } from '../../../shared/banking-review.ts'
import { readAsk, type Ask } from '../api/asks.ts'
import { api, useStore } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { AskCard } from '../ui/AskCard.tsx'
import { setFaroAccess } from './access.ts'
import { reviewLine } from './model.ts'
import { sentence } from './useBanking.ts'

/*
 * Lo que Faro pregunta sobre su dinero. Solo existe si hay algo: la pregunta abierta de la revisión (una pregunta
 * como cualquier otra, con sus botones) y, como mucho, una línea: que está ordenando, que no puede seguir y por
 * qué, o cuántos movimientos no supo ordenar, con una sola acción.
 */

/** La pregunta de la revisión: la que ya tiene la aplicación o, si no está entre las abiertas, la del servidor. */
function useReviewAsk(askId: string | null | undefined): Ask | undefined {
  const known = useStore((s) => (askId ? s.asks.find((a) => a.id === askId) : undefined))
  const moved = useStore((s) => s.versions.ask ?? 0)
  const [fetched, setFetched] = useState<Ask>()
  useEffect(() => {
    if (!askId || known) return
    let alive = true
    api()
      .get(`/api/asks/${encodeURIComponent(askId)}`)
      .then((raw) => {
        if (alive) setFetched(readAsk(raw) ?? undefined)
      })
      .catch(() => {
        if (alive) setFetched(undefined)
      })
    return () => {
      alive = false
    }
  }, [askId, known, moved])
  const ask = known ?? (fetched?.id === askId ? fetched : undefined)
  return ask?.status === 'open' ? ask : undefined
}

export function Review({ review, agentId, grants, canSee, onChanged }: { review: BankingReviewStatus | undefined; agentId: string | null; grants: Record<string, unknown>; canSee: boolean; onChanged: () => void }) {
  const ask = useReviewAsk(review?.askId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const line = reviewLine(review, { asking: !!ask, canSee })
  if (!ask && line.kind === 'none') return null

  const act = async (call: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await call()
      onChanged()
    } catch (e) {
      setError(sentence(e))
    } finally {
      setBusy(false)
    }
  }
  const again = () => void act(() => api().post('/api/banking/review'))
  /** Su «sí» es el permiso: Faro (su agente de finanzas, que se crea si no existe, y el principal) pasa a ver los movimientos y la revisión se enciende. */
  const turnOn = (grant: boolean) =>
    void act(async () => {
      if (grant) {
        await setFaroAccess({ agentId, grants }, 'transactions')
      }
      if (review?.enabled) await api().post('/api/banking/review')
      else await api().put('/api/banking/review', { enabled: true })
    })

  return (
    <section className="fz-section" aria-labelledby="fz-ask">
      <h2 id="fz-ask" className="bt-label">
        {t('dinero.tePregunto')}
      </h2>
      {ask && <AskCard ask={ask} />}
      {line.kind === 'working' && (
        <p className="fz-working">
          <span className="fz-dot" />
          {t('dinero.ordenando')}
        </p>
      )}
      {line.kind === 'blocked' && (
        <div className="fz-say">
          <p className="selectable">{line.reason || t('dinero.noPuedoOrdenar')}</p>
          <button type="button" className="fz-word" disabled={busy} onClick={again}>
            {busy ? t('dinero.revisando') : t('dinero.revisarAhora')}
          </button>
        </div>
      )}
      {line.kind === 'loose' && (
        <div className="fz-say">
          <p>{t('dinero.sinOrdenar', { n: line.n })}</p>
          <button type="button" className="fz-word" disabled={busy} onClick={again}>
            {busy ? t('dinero.revisando') : t('dinero.revisarAhora')}
          </button>
        </div>
      )}
      {line.kind === 'offer' && (
        <div className="fz-say">
          <p>{t(line.access ? 'dinero.ofrezcoVer' : 'dinero.ofrezco', { n: line.n })}</p>
          <button type="button" className="fz-word" disabled={busy} onClick={() => turnOn(line.access)}>
            {busy ? t('dinero.revisando') : t('dinero.siOrdenalos')}
          </button>
        </div>
      )}
      {error && (
        <p className="fz-bad" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
