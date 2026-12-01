import { useMemo, useState } from 'react'
import { BANK_PROVIDERS, type BankProvider, type BankingView } from '../../../shared/banking.ts'
import { api } from '../api/store.ts'
import { Mark } from '../art/Marks.tsx'
import { ago } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { Connect, Fields } from './Connect.tsx'
import { accountMark } from './marks.ts'
import { connectionBlocks, syncOutcome } from './model.ts'
import { money } from './money.ts'
import { Schedule } from './Quiet.tsx'
import { sentence, type FinanceView } from './useBanking.ts'

/*
 * Las cuentas, al final y en voz baja: cada banco con sus cuentas y su saldo, cuándo se leyó por última vez y un
 * «Actualizar» discreto. Lo que casi nunca se toca vive un toque más adentro, tras el nombre del banco: cada cuánto
 * se lee y «Desconectar», que sigue detrás de su confirmación. Si el banco contestó con un error, su frase.
 */

const providerName = (id: BankProvider) => BANK_PROVIDERS.find((p) => p.id === id)?.name ?? id

export function Accounts({ data, apply, reload }: { data: FinanceView; apply: (view: BankingView | undefined) => void; reload: () => void }) {
  const [busy, setBusy] = useState<BankProvider | null>(null)
  const [note, setNote] = useState<{ provider: BankProvider; text: string; bad?: boolean } | null>(null)
  const [confirming, setConfirming] = useState<BankProvider | null>(null)
  const [connecting, setConnecting] = useState(false)
  /** El banco cuyo consentimiento se renueva con claves nuevas, sin desconectarlo (se conserva todo lo suyo). */
  const [renewing, setRenewing] = useState<BankProvider | null>(null)
  /** El banco cuyo nombre se tocó: enseña cada cuánto se lee y «Desconectar». */
  const [opened, setOpened] = useState<BankProvider | null>(null)
  const blocks = useMemo(() => connectionBlocks(data.accounts, data.connections), [data.accounts, data.connections])
  const connected = data.connections.map((c) => c.provider)

  const sync = async (provider: BankProvider) => {
    if (busy) return
    const before = data.connections.find((c) => c.provider === provider)
    setBusy(provider)
    setNote(null)
    try {
      const view = await api().post<BankingView>('/api/banking/sync', { provider })
      // El servidor contesta igual cuando no llegó a preguntar al banco (lo hizo hace menos de cinco minutos).
      if (syncOutcome(before, view.connections.find((c) => c.provider === provider)) === 'cached') setNote({ provider, text: t('dinero.reciente') })
      apply(view)
    } catch (e) {
      setNote({ provider, text: sentence(e), bad: true })
      reload()
    } finally {
      setBusy(null)
    }
  }

  const disconnect = async (provider: BankProvider) => {
    if (busy) return
    setBusy(provider)
    setNote(null)
    try {
      apply(await api().post<BankingView>('/api/banking/disconnect', { provider }))
      setConfirming(null)
    } catch (e) {
      setNote({ provider, text: sentence(e), bad: true })
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="fz-section" aria-labelledby="fz-accounts">
      <h2 id="fz-accounts" className="bt-label">
        {t('dinero.cuentas')}
      </h2>
      {blocks.map(({ provider, connection, banks }) => {
        const reading = busy === provider || data.syncing
        const said = note?.provider === provider && note.text !== connection?.error ? note : null
        // Sin cuentas no hay nombre que tocar: lo de dentro se queda a la vista.
        const open = opened === provider || banks.length === 0
        return (
          <div key={provider} className="fz-conn">
            {banks.length === 0 && <p className="fz-quiet">{t('dinero.sinCuentasAun')}</p>}
            {banks.map((bank) => (
              <div key={bank.key} className="fz-bank">
                <h3 className="fz-bank-name">
                  {connection ? (
                    <button type="button" className="fz-bank-open" aria-expanded={open} onClick={() => setOpened(opened === provider ? null : provider)}>
                      <Mark mark={accountMark(bank.institution)} />
                      {bank.institution.trim() || t('dinero.bancoSinNombre')}
                      <Icon name="down" size={13} />
                    </button>
                  ) : (
                    <>
                      <Mark mark={accountMark(bank.institution)} />
                      {bank.institution.trim() || t('dinero.bancoSinNombre')}
                    </>
                  )}
                </h3>
                <ul className="fz-accounts">
                  {bank.accounts.map((account) => (
                    <li key={account.id}>
                      <span className="fz-account-name">{account.name.trim() || t('dinero.cuenta')}</span>
                      <span className={`fz-num${account.balance < 0 ? ' owed' : ''}`}>{money(account.balance, account.currency)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {connection?.error && (
              <p className="fz-bad selectable" role="status">
                {connection.error}
              </p>
            )}
            {connection?.error &&
              (renewing === provider ? (
                <Fields
                  provider={BANK_PROVIDERS.find((p) => p.id === provider)!}
                  onCancel={() => setRenewing(null)}
                  onFailed={reload}
                  onConnected={(view) => {
                    setRenewing(null)
                    apply(view)
                  }}
                />
              ) : (
                <button type="button" className="fz-word" disabled={busy !== null} onClick={() => setRenewing(provider)}>
                  {t('dinero.renovar')}
                </button>
              ))}
            {connection?.warnings.map((warning, i) => (
              <p key={i} className="fz-faint selectable">
                {warning}
              </p>
            ))}
            {said && (
              <p className={said.bad ? 'fz-bad' : 'fz-faint'} role="status">
                {said.text}
              </p>
            )}
            {connection &&
              (confirming === provider ? (
                <div className="fz-confirm rise">
                  <p>{t('dinero.desconectarPregunta')}</p>
                  <p className="fz-faint">{t('dinero.desconectarNota', { name: providerName(provider) })}</p>
                  <div className="fz-form-actions">
                    <button type="button" className="btn" disabled={busy !== null} onClick={() => void disconnect(provider)}>
                      {t('dinero.siDesconectar')}
                    </button>
                    <button type="button" className="btn quiet" disabled={busy !== null} onClick={() => setConfirming(null)}>
                      {t('dinero.no')}
                    </button>
                  </div>
                </div>
              ) : (
                <p className="fz-conn-foot">
                  <span>{reading ? t('dinero.actualizando') : connection.syncedAt ? t('dinero.actualizado', { when: ago(connection.syncedAt) }) : t('dinero.sinLeer')}</span>
                  <button type="button" className="fz-word" disabled={reading || busy !== null} onClick={() => void sync(provider)}>
                    {t('dinero.actualizar')}
                  </button>
                </p>
              ))}
            {connection && open && confirming !== provider && (
              <div className="fz-conn-more rise">
                <Schedule data={data} apply={apply} />
                <button type="button" className="fz-word faint" disabled={busy !== null} onClick={() => setConfirming(provider)}>
                  {t('dinero.desconectar')}
                </button>
              </div>
            )}
          </div>
        )
      })}
      {connected.length < BANK_PROVIDERS.length &&
        (connecting ? (
          <Connect
            connected={connected}
            onCancel={() => setConnecting(false)}
            onFailed={reload}
            onConnected={(view) => {
              setConnecting(false)
              apply(view)
            }}
          />
        ) : (
          <button type="button" className="fz-word faint fz-another" onClick={() => setConnecting(true)}>
            {t('dinero.conectarOtro')}
          </button>
        ))}
    </section>
  )
}
