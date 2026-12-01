/*
 * Lo que el servidor sabe de su dinero (`GET /api/banking`), al día: se vuelve a pedir cuando el servidor avisa
 * (`banking.updated` → `versions.banking`) y cuando vuelve la conexión. Los avisos llegan a ráfagas mientras Faro
 * ordena movimientos, y la respuesta puede ser grande: nunca hay dos lecturas a la vez; si llega un aviso durante
 * una, se lee una vez más al terminar.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BankingView } from '../../../shared/banking.ts'
import type { BankingReviewStatus } from '../../../shared/banking-review.ts'
import { api, useStore } from '../api/store.ts'
import { ownWords } from '../api/failed.ts'

export interface FinanceView extends BankingView {
  review?: BankingReviewStatus
}

export const sentence = (e: unknown): string => ownWords(e, 'dinero.algoFallo')

export function useBanking() {
  const [data, setData] = useState<FinanceView>()
  const [error, setError] = useState('')
  const version = useStore((s) => s.versions.banking ?? 0)
  const online = useStore((s) => s.conn === 'online')
  const epoch = useStore((s) => s.connectionEpoch)
  const flight = useRef<{ running: boolean; again: boolean }>({ running: false, again: false })
  const alive = useRef(true)

  const load = useCallback(async () => {
    const f = flight.current
    if (f.running) {
      f.again = true
      return
    }
    f.running = true
    try {
      do {
        f.again = false
        try {
          const view = await api().get<FinanceView>('/api/banking')
          if (!alive.current) return
          setData(view)
          setError('')
        } catch (e) {
          if (!alive.current) return
          setError(sentence(e))
        }
      } while (f.again)
    } finally {
      f.running = false
    }
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (online) void load()
  }, [version, online, epoch, load])

  /**
   * Lo que devuelve una acción (conectar, actualizar, cambiar una categoría) es ya la vista nueva, sin la revisión:
   * se pone al momento y se vuelve a leer para traer lo demás.
   */
  const apply = useCallback(
    (view: BankingView | undefined) => {
      if (view && Array.isArray(view.accounts) && alive.current) setData((d) => ({ ...d, ...view }))
      void load()
    },
    [load],
  )

  return { data, error, online, load, apply, setData }
}
