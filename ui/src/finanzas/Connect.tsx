import { useRef, useState, type FormEvent } from 'react'
import { BANK_PROVIDERS, type BankProvider, type BankingView } from '../../../shared/banking.ts'
import { openExternal } from '../api/platform.ts'
import { signed } from '../ajustes/acts.ts'
import { t } from '../i18n/index.ts'
import { sentence } from './useBanking.ts'

/*
 * Conectar un banco, en un solo paso: los servicios que saben leer bancos, cada uno con una línea (dónde sirve y
 * de dónde salen sus claves); al elegir uno se abren debajo sus campos.
 *
 * Los campos son un formulario privado. Lo que se escribe en ellos vive solo en el propio campo: no pasa por el
 * estado de React, ni por un borrador, ni por un aviso, ni por la consola. Sale una vez, derecho a
 * `POST /api/banking/connect`, y el formulario se vacía en cuanto el servidor contesta que sí. Desde el iPhone la
 * petición va firmada con Face ID (ajustes/acts.ts `signed`): la firma cubre una huella de lo escrito, no lo escrito.
 */

type Field = (typeof BANK_PROVIDERS)[number]['fields'][number]

/** Las claves y los códigos se escriben tapados; los identificadores, a la vista, para poder comprobar lo pegado. */
const SECRET: ReadonlySet<Field> = new Set<Field>(['setupToken', 'privateKey', 'secretId', 'secretKey', 'clientSecret', 'appToken', 'userToken'])
/** Una clave privada tiene varias líneas: un campo de una sola línea se las comería. */
const MULTILINE: ReadonlySet<Field> = new Set<Field>(['privateKey'])

export function Fields({ provider, onConnected, onFailed, onCancel }: { provider: (typeof BANK_PROVIDERS)[number]; onConnected: (view: BankingView) => void; onFailed?: () => void; onCancel: () => void }) {
  const form = useRef<HTMLFormElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !form.current) return
    const typed = new FormData(form.current)
    const credentials: Record<string, string> = {}
    for (const field of provider.fields) credentials[field] = String(typed.get(field) ?? '').trim()
    if (provider.fields.some((field) => !credentials[field])) return
    setBusy(true)
    setError('')
    try {
      const view = await signed<BankingView>('POST', '/api/banking/connect', { provider: provider.id, credentials }, t('ajustes.motivoConectarBanco'))
      form.current?.reset()
      onConnected(view)
    } catch (err) {
      // La frase del servidor, tal cual. Lo escrito se queda en sus campos para corregirlo; no se copia a ningún sitio.
      setError(sentence(err))
      setBusy(false)
      // Un código de un solo uso puede haber quedado guardado aunque la primera lectura fallara: la página lo sabrá.
      onFailed?.()
    }
  }

  return (
    <form ref={form} className="fz-form rise" onSubmit={(e) => void submit(e)} autoComplete="off">
      <button type="button" className="fz-word" onClick={() => openExternal(provider.url)}>
        {t('dinero.abrir', { name: provider.name })}
      </button>
      {provider.fields.map((field) => (
        <label key={field} className="fz-field">
          <span>{t(`dinero.campo_${field}`)}</span>
          {MULTILINE.has(field) ? (
            <textarea name={field} className="fz-secret" rows={3} required disabled={busy} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} />
          ) : (
            <input name={field} type={SECRET.has(field) ? 'password' : 'text'} required disabled={busy} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} />
          )}
        </label>
      ))}
      <p className="fz-faint">{t('dinero.guardadoCifrado')}</p>
      {error && (
        <p className="fz-bad" role="alert">
          {error}
        </p>
      )}
      <div className="fz-form-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? t('dinero.conectando') : t('dinero.conectar')}
        </button>
        <button type="button" className="btn quiet" disabled={busy} onClick={onCancel}>
          {t('dinero.ahoraNo')}
        </button>
      </div>
    </form>
  )
}

export function Connect({ connected, onConnected, onFailed, onCancel }: { connected: readonly BankProvider[]; onConnected: (view: BankingView) => void; onFailed?: () => void; onCancel: () => void }) {
  const [chosen, setChosen] = useState<BankProvider | null>(null)
  return (
    <div className="fz-connect rise">
      <p className="fz-connect-lead">{t('dinero.conQueFrase')}</p>
      <ul className="fz-providers">
        {BANK_PROVIDERS.map((provider) => {
          const taken = connected.includes(provider.id)
          const open = chosen === provider.id
          return (
            <li key={provider.id} className={open ? 'open' : undefined}>
              <button type="button" className="fz-provider" aria-expanded={open} disabled={taken} onClick={() => setChosen(open ? null : provider.id)}>
                <span className="fz-provider-name">
                  {provider.name}
                  {taken && <small> · {t('dinero.yaConectado')}</small>}
                </span>
                <span className="fz-provider-line">{t(`dinero.prov_${provider.id}`)}</span>
              </button>
              {open && <Fields provider={provider} onConnected={onConnected} onFailed={onFailed} onCancel={onCancel} />}
            </li>
          )
        })}
      </ul>
      {!chosen && (
        <button type="button" className="btn quiet fz-connect-close" onClick={onCancel}>
          {t('dinero.ahoraNo')}
        </button>
      )}
    </div>
  )
}
