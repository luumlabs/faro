import { useState } from 'react'
import type { BankAccess, BankingView } from '../../../shared/banking.ts'
import { api } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { setFaroAccess, shownAccess } from './access.ts'
import { sentence, type FinanceView } from './useBanking.ts'

/*
 * Lo que casi nunca se toca, en voz baja: qué puede ver Faro de su dinero (al pie de la página) y cada cuánto lee el
 * banco (detrás del nombre del banco, junto a «Desconectar»: finanzas/Accounts.tsx). Cada una es una frase; la parte
 * que se puede cambiar es una palabra que, al tocarla, enseña sus opciones también en palabras.
 */

const ACCESS: readonly BankAccess[] = ['none', 'balances', 'transactions']
const HOURS = [0, 6, 12, 24] as const
type Hours = (typeof HOURS)[number]
const isHours = (n: number): n is Hours => (HOURS as readonly number[]).includes(n)

/** Un cambio que el servidor guarda y contesta con la página entera; si no lo guarda, su frase. */
function useChange(apply: (view: BankingView | undefined) => void) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (call: () => Promise<BankingView>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      apply(await call())
      setOpen(false)
    } catch (e) {
      setError(sentence(e))
    } finally {
      setBusy(false)
    }
  }
  return { open, setOpen, busy, error, act }
}

/** «Leo tu banco: cada 12 horas». */
export function Schedule({ data, apply }: { data: FinanceView; apply: (view: BankingView | undefined) => void }) {
  const { open, setOpen, busy, error, act } = useChange(apply)
  const hours: Hours = isHours(data.syncHours) ? data.syncHours : 12
  const setHours = (next: Hours) => void act(() => api().put<BankingView>('/api/banking/schedule', { hours: next }))
  return (
    <>
      <p>
        {t('dinero.leeTusBancos')}{' '}
        <button type="button" className="fz-word" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(`dinero.cada_${hours}`)}
        </button>
      </p>
      {open && (
        <div className="fz-options rise">
          <div className="fz-words" role="group" aria-label={t('dinero.leeTusBancos')}>
            {HOURS.map((h) => (
              <button key={h} type="button" className="fz-cat" aria-pressed={h === hours} disabled={busy} onClick={() => (h === hours ? setOpen(false) : setHours(h))}>
                {t(`dinero.cada_${h}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && (
        <p className="fz-bad" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/** «Puedo ver: nada». */
export function Quiet({ data, apply }: { data: FinanceView; apply: (view: BankingView | undefined) => void }) {
  const { open, setOpen, busy, error, act } = useChange(apply)
  // Lo que ve Faro entero: lo más que ve cualquiera de sus agentes (finanzas/access.ts).
  const access: BankAccess = shownAccess(data.grants)
  const setAccess = (next: BankAccess) => void act(async () => (await setFaroAccess(data, next)) ?? api().get<BankingView>('/api/banking'))

  return (
    <footer className="fz-quiet-foot">
      <p>
        {t('dinero.puedeVer')}{' '}
        <button type="button" className="fz-word" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(`dinero.acc_${access}`)}
        </button>
      </p>
      {open && (
        <div className="fz-options rise">
          <div className="fz-words" role="group" aria-label={t('dinero.puedeVer')}>
            {ACCESS.map((a) => (
              <button key={a} type="button" className="fz-cat" aria-pressed={a === access} disabled={busy} onClick={() => (a === access ? setOpen(false) : setAccess(a))}>
                {t(`dinero.acc_${a}`)}
              </button>
            ))}
          </div>
          <p className="fz-faint">{t('dinero.accesoNota')}</p>
        </div>
      )}
      {error && (
        <p className="fz-bad" role="alert">
          {error}
        </p>
      )}
    </footer>
  )
}
