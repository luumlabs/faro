import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { haptic } from '../api/platform.ts'
import { api, loadMessages, useStore } from '../api/store.ts'
import { visible } from '../components/approval-words.ts'
import { accountComplete, accountFields, accountHeading, accountSites, cancelledVaultReceipt, mergeVaultRequests, requestPending, savedChatLogin, savedVaultReceipt, saveProblem, type LoginPrefill } from '../components/chat/vault-create.ts'
import { KEY_SENTENCE, keyComplete, keyFailure, keyFields, keyOutcome, keyPending, mergeKeyRequest, type KeyOutcome } from '../components/chat/proton-key.ts'
import { PROVIDER_KEY_SENTENCE, PROVIDER_OFFER_SENTENCE, mergeProviderKeyRequest, providerKeyComplete, providerKeyFailure, providerKeyField, providerKeyOutcome, providerKeyPending, providerOfferLines, type ProviderKeyOutcome } from '../components/chat/provider-key.ts'
import { t } from '../i18n/index.ts'
import type { ProtonKeyRequest } from '../../../shared/proton-key.ts'
import type { ProviderKeyRequest } from '../../../shared/provider-key.ts'
import type { VaultCreateRequest, VaultSiteNotes } from '../../../shared/vault-create.ts'
import '../styles/live.css'

/*
 * The private forms of a conversation: an account Faro prepared for her to review (`vault_prepare_account`), a
 * login she started to give while talking, a model provider's key (`provider_connect`), and the password Proton Mail
 * Bridge shows her, which Faro asks for while connecting her Proton mail (`proton_connect`).
 *
 * They are the same kind of small form inside the thread. Its fields never pass through React state: they are read from the
 * form when she sends it, go straight to their route, and the password's field is emptied the moment the request
 * ends, whether it went well or not. What the server answers is said as a fixed sentence chosen by its status —
 * never the server's text, which could repeat what she typed. Nothing is put in a bubble, a draft or a notice.
 *
 * An account Faro prepared is named by its SITE, never by the name the model gave it, and every site it would be
 * usable on is a line of its own, whole: she can take one away, or change them in her own field, filled with them. A
 * site she did not write in the chat is said to be Faro's proposal, and one new to her or named like another she knows,
 * prominently. The model's name is neither shown nor saved.
 */

type Method = 'password' | 'email_code'
type Fields = ReturnType<typeof accountFields>

const PROBLEM = { missing: 'chat.cuentaFaltanDatos', changed: 'chat.cuentaYaNo', failed: 'chat.cuentaNoPude', unproven: 'chat.cuentaSinFaceId' } as const

/** Minimal padlock emblem shown in the header of private Cofre / key cards. */
function VaultBadge() {
  return (
    <span className="private-badge" aria-hidden="true">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
        <rect x="3" y="7.2" width="10" height="7" rx="2.2" stroke="currentColor" strokeWidth="1.6" />
        <path d="M5.25 7.2V5.1a2.75 2.75 0 0 1 5.5 0v2.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </span>
  )
}

/** One private field. `known` is what is already known of it (a site, an address): a secret's field starts empty, always. */
function Field({ name, label, known, secret, email }: { name: string; label: string; known?: string; secret?: boolean; email?: boolean }) {
  const [revealed, setRevealed] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = inputRef.current
    return () => {
      if (secret && el) el.value = ''
    }
  }, [secret])
  return (
    <label className="private-field">
      <span>{label}</span>
      <span className={`private-input-wrap${secret ? ' has-eye' : ''}`}>
        <input
          ref={inputRef}
          name={name}
          type={secret && !revealed ? 'password' : 'text'}
          defaultValue={secret ? undefined : known}
          inputMode={email ? 'email' : undefined}
          autoComplete={secret ? 'new-password' : 'off'}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={secret ? 10000 : 1000}
          data-secret={secret ? '' : undefined}
          data-1p-ignore=""
          data-lpignore="true"
        />
        {secret && (
          <button
            type="button"
            className="private-eye"
            aria-label={revealed ? t('chat.ocultarContrasena') : t('chat.mostrarContrasena')}
            aria-pressed={revealed}
            onClick={() => setRevealed((v) => !v)}
          >
            {revealed ? (
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="M3.2 3.2 16.8 16.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                <path d="M8.4 5.2A7.7 7.7 0 0 1 10 5c4.2 0 7.2 3.3 8 5-.4.8-1.2 2-2.5 3.1M6.3 6.5C4.4 7.6 3.2 9.1 2 10c.8 1.7 3.8 5 8 5 1.1 0 2.1-.2 3-.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="M2 10c.9-2 3.8-5 8-5s7.1 3 8 5c-.9 2-3.8 5-8 5s-7.1-3-8-5Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                <circle cx="10" cy="10" r="2.4" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            )}
          </button>
        )}
      </span>
    </label>
  )
}

/**
 * What Faro proposed of the sites, said before she saves; one new to her or a look-alike, prominently. Only of the
 * lines still there (`shown`): one she took away is not hers to check. Each names its site, so it still says the
 * truth while she changes them in her own field.
 */
function SiteNotes({ notes, shown }: { notes: VaultSiteNotes; shown: string[] }) {
  const left = (list: string[]) => list.filter((s) => shown.includes(s))
  const proposed = left(notes.proposed)
  if (!proposed.length) return null
  return (
    <div className="private-notes">
      <p className="ask-why">{t('chat.cuentaSitioPropuesto', { n: proposed.length })}</p>
      {left(notes.unfamiliar).map((site) => (
        <p key={`new:${site}`} className="ask-note" role="note">
          {t('chat.cuentaSitioNuevo', { site: visible(site) })}
        </p>
      ))}
      {left(notes.lookalike).map((site) => (
        <p key={`like:${site}`} className="ask-note" role="note">
          {t('chat.cuentaSitioParecido', { site: visible(site) })}
        </p>
      ))}
    </div>
  )
}

function AccountForm({
  initial,
  prepared,
  notes,
  saveWord,
  cancelWord,
  save,
  cancel,
  asWritten,
}: {
  initial: { domain?: string; username?: string; authMethod?: Method }
  /** The sites of an account Faro prepared: lines instead of a field, until she chooses to change them. */
  prepared?: string[]
  /** Which of them Faro proposed without her writing them (server/src/services/vault-create.ts). */
  notes?: VaultSiteNotes
  saveWord: string
  cancelWord: string
  /** Sends what the form holds; throws (with the server's status) when it was not saved. */
  save: (fields: Fields) => Promise<void>
  /** «No» for this form; throws when the server did not take it. */
  cancel: () => Promise<void> | void
  /** «Enviar tal cual»: only on the form her own message opened; the form leaves and her words go as she wrote them. */
  asWritten?: () => void
}) {
  const online = useStore((s) => s.conn === 'online')
  const [method, setMethod] = useState<Method>(initial.authMethod === 'email_code' ? 'email_code' : 'password')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  // Sites are no secret: the ones Faro proposed are kept here so she can take one away.
  const [sites, setSites] = useState(prepared ?? [])
  // «Cambiar»: they become her own field, filled with them.
  const [editing, setEditing] = useState(false)
  const fixed = sites.length > 0 && !editing
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const run = async (work: () => Promise<void> | void, form?: HTMLFormElement) => {
    setBusy(true)
    setProblem('')
    try {
      await work()
    } catch (e) {
      void haptic('warning')
      if (alive.current) setProblem(t(PROBLEM[saveProblem((e as { status?: number } | null)?.status, (e as { name?: string } | null)?.name)]))
    } finally {
      // The secret does not stay in its field a moment longer than the request.
      if (form) for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.type === 'password') el.value = ''
      if (alive.current) setBusy(false)
    }
  }
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    const values = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.dataset.secret !== undefined) el.type = 'password'
    const fields = accountFields({ ...values, ...(fixed ? { domain: sites.join(', ') } : {}), authMethod: method })
    if (!accountComplete(fields)) return setProblem(t('chat.cuentaFaltanDatos'))
    void run(async () => {
      await save(fields)
      void haptic('success')
    }, form)
  }
  return (
    <form className="private" autoComplete="off" noValidate onSubmit={submit} aria-busy={busy}>
      <fieldset disabled={busy}>
        {fixed ? (
          <div className="private-field">
            <span>{t('chat.cuentaSitios', { n: sites.length })}</span>
            <ul className="private-sites">
              {sites.map((site) => (
                <li key={site}>
                  <span className="selectable">{visible(site)}</span>
                  {sites.length > 1 && (
                    <button type="button" className="link" aria-label={t('chat.cuentaQuitarSitioDe', { site: visible(site) })} onClick={() => setSites((list) => (list.length > 1 ? list.filter((s) => s !== site) : list))}>
                      {t('chat.cuentaQuitarSitio')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <span>{t('chat.cuentaSoloAqui', { n: sites.length })}</span>
            <button type="button" className="link private-change" onClick={() => setEditing(true)}>
              {t('chat.cuentaCambiarSitio', { n: sites.length })}
            </button>
          </div>
        ) : editing ? (
          <Field name="domain" label={t('chat.cuentaSitio')} known={sites.join(', ')} />
        ) : (
          <Field name="domain" label={t('chat.cuentaSitio')} known={initial.domain} />
        )}
        {notes && <SiteNotes notes={notes} shown={sites} />}
        <Field name="username" label={method === 'email_code' ? t('chat.cuentaCorreo') : t('chat.cuentaUsuario')} known={initial.username} email={method === 'email_code'} />
        {/* Leaving the password method takes its field out of the page, and what it held with it. */}
        {method === 'password' && <Field name="password" label={t('chat.cuentaContrasena')} secret />}
        <div className="private-how" role="radiogroup" aria-label={t('chat.cuentaComoSeEntra')}>
          {(['password', 'email_code'] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={method === m} className="private-word" onClick={() => method !== m && setMethod(m)}>
              {m === 'password' ? t('chat.cuentaConContrasena') : t('chat.cuentaConCodigo')}
            </button>
          ))}
        </div>
      </fieldset>
      {method === 'email_code' && <p className="ask-why">{t('chat.cuentaCodigoLuego')}</p>}
      <div className="ask-answers">
        <button type="submit" className="btn primary" disabled={busy || !online}>
          {busy ? t('chat.cuentaGuardando') : saveWord}
        </button>
        <button type="button" className="btn quiet" disabled={busy} onClick={() => void run(cancel)}>
          {cancelWord}
        </button>
        {asWritten && (
          <button type="button" className="btn quiet" disabled={busy} onClick={asWritten}>
            {t('chat.enviarTalCual')}
          </button>
        )}
      </div>
      {(problem || !online) && (
        <p className="ask-error" role="alert">
          {problem || t('chat.vivoSinConexion')}
        </p>
      )}
    </form>
  )
}

/**
 * A login she began to give while talking: her words looked like a password, so they made no bubble and no draft;
 * what was missing is asked here, privately. `prefill` carries only a site and an email address, never the secret.
 * `onAsWritten`: they were no password, and «Enviar tal cual» sends them as she wrote them (the view holds them).
 */
export function ChatLogin({ conversationId, prefill, requestId: first, onClose, onAsWritten }: { conversationId: string; prefill: LoginPrefill; requestId?: string; onClose: () => void; onAsWritten?: () => void }) {
  // One id for this form: sending it twice (a slow answer, a second tap) saves one account.
  const requestId = useRef('')
  if (!requestId.current) requestId.current = first ?? crypto.randomUUID()
  return (
    <article className="ask private-card" aria-label={t('chat.cuentaParaTuCofre')}>
      <p className="ask-who">
        <VaultBadge />
        {t('chat.cuentaParaTuCofre')}
      </p>
      <p className="ask-what">{t('chat.cuentaEscribelaAqui')}</p>
      <p className="ask-why">{t('chat.cuentaLoDeAntesNo')}</p>
      <AccountForm
        initial={prefill}
        saveWord={t('chat.cuentaGuardar')}
        cancelWord={t('chat.cuentaAhoraNo')}
        cancel={onClose}
        save={async (fields) => {
          const answer = await api().signed('POST', `/api/conversations/${encodeURIComponent(conversationId)}/credentials`, { ...fields, requestId: requestId.current }, t('ajustes.motivoGuardarContrasena'))
          if (!savedChatLogin(answer)) throw new Error('')
          // Its receipts are ordinary messages: «guardada» is said by the conversation, not by this form.
          void loadMessages(conversationId).catch(() => undefined)
          onClose()
        }}
        asWritten={onAsWritten}
      />
    </article>
  )
}

/**
 * A whole login she wrote went straight to the Cofre, and its receipts above say so. If it was a message for Faro
 * after all, one quiet word sends it as she wrote it; the account stays in the Cofre, where she can delete it.
 */
export function TakenWhole({ onAsWritten }: { onAsWritten: () => void }) {
  return (
    <p className="row mark private-line">
      <span>{t('chat.talCualEraParaMi')}</span>
      <button type="button" className="link" onClick={onAsWritten}>
        {t('chat.enviarTalCual')}
      </button>
    </p>
  )
}

/** How long «Guardada en tu Cofre» stays under the conversation after she saves an account. */
export const SAVED_SHOWN_MS = 6000

/**
 * The accounts Faro prepared in this conversation and still waits for her to review. The list is the server's
 * (asked on opening, on every reconnect and after each new message of hers, kept current by `vault.create.updated`);
 * one that expired, was cancelled or was saved elsewhere simply leaves.
 */
export function AccountRequests({ conversationId, agentId }: { conversationId: string; agentId: string }) {
  const [requests, setRequests] = useState<VaultCreateRequest[]>([])
  const [failed, setFailed] = useState(false)
  const [saved, setSaved] = useState<string[]>([])
  const [, tick] = useState(0)
  const online = useStore((s) => s.conn === 'online')
  // A new message of hers closes what was prepared for the one before: the list is read again.
  const asked = useStore((s) => (s.messages[conversationId] ?? []).findLast((m) => m.role === 'user' && !m.hidden && !m.pending && !m.failed)?.id ?? '')
  const scope = useRef('')
  scope.current = `${conversationId}:${agentId}`

  // «Guardada en tu Cofre» is said for a moment, where the card was: it leaves by itself, and at once when the
  // conversation goes on (her next message), so it never stays under everything that is said afterwards.
  useEffect(() => {
    if (!saved.length) return
    const id = window.setTimeout(() => setSaved([]), SAVED_SHOWN_MS)
    return () => window.clearTimeout(id)
  }, [saved])
  useEffect(() => setSaved([]), [asked, conversationId, agentId])

  const merge = useCallback((incoming: unknown[]) => setRequests((now) => mergeVaultRequests(now, incoming, conversationId, agentId)), [conversationId, agentId])

  const [again, setAgain] = useState(0)
  const clientEpoch = useStore((s) => s.clientEpoch)
  useEffect(() => {
    if (!agentId) return
    let client: ReturnType<typeof api>
    try {
      client = api()
    } catch {
      return
    }
    let alive = true
    let revision = 0
    const load = () => {
      const mine = ++revision
      client.get<unknown>(`/api/vault/create-requests?conversation=${encodeURIComponent(conversationId)}`).then(
        (list) => {
          if (!alive || mine !== revision) return
          if (!Array.isArray(list)) return setFailed(true)
          setFailed(false)
          merge(list)
        },
        () => alive && mine === revision && setFailed(true),
      )
    }
    const off = client.on((e) => {
      if (e.type === 'ready') load()
      else if (e.type === 'vault.create.updated') merge([e.request])
    })
    load()
    return () => {
      alive = false
      off()
    }
  }, [conversationId, agentId, asked, again, merge, clientEpoch])

  // One that runs out of time while on screen leaves at that moment, not at the next event.
  const pending = requests.filter((r) => requestPending(r))
  const next = pending.length ? Math.min(...pending.map((r) => Date.parse(r.expiresAt))) : 0
  useEffect(() => {
    if (!next) return
    const id = window.setTimeout(() => tick((n) => n + 1), Math.min(Math.max(0, next - Date.now()) + 50, 2_147_000_000))
    return () => window.clearTimeout(id)
  }, [next])

  const settle = (request: VaultCreateRequest) => {
    if (scope.current !== `${request.conversationId}:${request.agentId}`) return
    merge([request])
    void loadMessages(conversationId).catch(() => undefined)
  }
  if (!pending.length && !saved.length && !failed) return null
  return (
    <>
      {failed && (
        <p className="row mark private-line">
          {t('chat.cuentaNoPudeLeer')}{' '}
          <button type="button" className="link" disabled={!online} onClick={() => setAgain((n) => n + 1)}>
            {t('ui.reintentar')}
          </button>
        </p>
      )}
      {saved.map((name, i) => (
        <p key={i} className="row mark private-line" role="status">
          <AnswerArt act="saved" size={16} />
          <span>{t('chat.cuentaGuardada', { name: visible(name) })}</span>
        </p>
      ))}
      {pending.map((r) => {
        // The card is called by its site: the model's own name for it is free text and is not shown.
        const sites = accountSites(r.fields.domain)
        const name = accountHeading(sites) ?? ''
        return (
          <article key={r.id} className="ask private-card" aria-label={t('chat.cuentaNueva')}>
            <p className="ask-who">
              <VaultBadge />
              {t('chat.cuentaNueva')}
            </p>
            <p className="ask-what">{name ? t('chat.cuentaPreparadaPara', { name: visible(name) }) : t('chat.cuentaPreparada')}</p>
            <p className="ask-why">{t('chat.cuentaNuncaLaVeo')}</p>
            <AccountForm
              initial={{ username: r.fields.username, authMethod: r.fields.authMethod }}
              prepared={sites}
              notes={r.siteNotes}
              saveWord={t('chat.cuentaGuardar')}
              cancelWord={t('chat.cuentaNoLaGuardes')}
              save={async (fields) => {
                const answer = await api().signed('POST', `/api/vault/create-requests/${encodeURIComponent(r.id)}/save`, { token: r.token, fields }, t('ajustes.motivoGuardarContrasena'))
                const receipt = savedVaultReceipt(answer, r)
                if (!receipt) throw new Error('')
                setSaved((list) => [...list, accountSites(receipt.fields.domain).join(', ') || name])
                settle(receipt)
              }}
              cancel={async () => {
                const receipt = cancelledVaultReceipt(await api().post(`/api/vault/create-requests/${encodeURIComponent(r.id)}/cancel`, { token: r.token }), r)
                if (!receipt) throw new Error('')
                settle(receipt)
              }}
            />
          </article>
        )
      })}
    </>
  )
}

/**
 * A model provider's key, asked for while Faro connects that provider by talking. The request is the server's (read
 * on opening and on every reconnect, kept current by `provider.key.updated`); what she pastes goes from the form's
 * own field to its route and is gone from it when the request ends. From the iPhone or the iPad the save carries her
 * Face ID, as connecting a key in Ajustes does. «Conectado» is said for a moment where the form was, and leaves by
 * itself or with her next message, like «Guardada en tu Cofre».
 *
 * A key Faro fetched itself (`request.offer`) has no field: the card says which key, where Faro's browser read it and
 * what her yes changes, in fixed words, and has two buttons. «Conectar» goes by the same signed route with the
 * request's token alone; nothing she writes in the chat, and nothing the agent says, presses it.
 */
export function ProviderKey({ conversationId }: { conversationId: string }) {
  const [request, setRequest] = useState<ProviderKeyRequest>()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Exclude<ProviderKeyOutcome, 'saved'> | ''>('')
  /** The provider just connected from this form, by its name. */
  const [connected, setConnected] = useState('')
  const online = useStore((s) => s.conn === 'online')
  const asked = useStore((s) => (s.messages[conversationId] ?? []).findLast((m) => m.role === 'user' && !m.hidden && !m.pending && !m.failed)?.id ?? '')
  const [, tick] = useState(0)
  const alive = useRef(true)

  const clientEpoch = useStore((s) => s.clientEpoch)
  useEffect(() => {
    let client: ReturnType<typeof api>
    try {
      client = api()
    } catch {
      return
    }
    alive.current = true
    let revision = 0
    const load = () => {
      const mine = ++revision
      client.get<{ request?: unknown }>(`/api/provider-key?conversation=${encodeURIComponent(conversationId)}`).then(
        (answer) => alive.current && mine === revision && setRequest((now) => mergeProviderKeyRequest(now, answer?.request, conversationId)),
        () => undefined,
      )
    }
    const off = client.on((e) => {
      if (e.type === 'ready') load()
      else if (e.type === 'provider.key.updated') setRequest((now) => mergeProviderKeyRequest(now, e.request, conversationId))
    })
    load()
    return () => {
      alive.current = false
      off()
    }
  }, [conversationId, clientEpoch])

  useEffect(() => {
    if (!connected) return
    const id = window.setTimeout(() => setConnected(''), SAVED_SHOWN_MS)
    return () => window.clearTimeout(id)
  }, [connected])
  useEffect(() => setConnected(''), [asked, conversationId])

  // One that runs out of time while on screen leaves at that moment, not at the next event.
  const pending = providerKeyPending(request, conversationId)
  const until = pending && request ? Date.parse(request.expiresAt) : 0
  useEffect(() => {
    if (!until) return
    const id = window.setTimeout(() => tick((n) => n + 1), Math.min(Math.max(0, until - Date.now()) + 50, 2_147_000_000))
    return () => window.clearTimeout(id)
  }, [until])

  if (connected)
    return (
      <p className="row mark private-line" role="status">
        <AnswerArt act="saved" size={16} />
        <span>{t('chat.llaveGuardada', { name: connected })}</span>
      </p>
    )
  if (!pending || !request) return null

  const run = async (work: () => Promise<ProviderKeyOutcome | ''>, form?: HTMLFormElement) => {
    setBusy(true)
    setOutcome('')
    let ended: ProviderKeyOutcome | '' = ''
    try {
      ended = await work()
    } catch (e) {
      ended = providerKeyFailure((e as { status?: number } | null)?.status, (e as { name?: string } | null)?.name)
    } finally {
      // The key does not stay in its field a moment longer than the request.
      if (form) for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.type === 'password') el.value = ''
    }
    void haptic(ended === 'saved' || ended === '' ? 'success' : 'warning')
    if (alive.current) {
      if (ended === 'saved') setConnected(request.label)
      else setOutcome(ended)
      setBusy(false)
    }
  }
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    const values = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.dataset.secret !== undefined) el.type = 'password'
    if (!providerKeyComplete(values)) return setOutcome('missing')
    void run(async () => {
      const ended = providerKeyOutcome(await api().signed('POST', `/api/provider-key/${encodeURIComponent(request.id)}/save`, { token: request.token, ...providerKeyField(values) }, t('ajustes.motivoLlave')), request)
      // What Faro says next is an ordinary message of the conversation.
      if (ended === 'saved') void loadMessages(conversationId).catch(() => undefined)
      return ended
    }, form)
  }
  const cancel = () =>
    void run(async () => {
      setRequest(mergeProviderKeyRequest(request, await api().post(`/api/provider-key/${encodeURIComponent(request.id)}/cancel`, { token: request.token }), conversationId))
      return ''
    })
  const offer = request.offer
  if (offer) {
    const accept = () =>
      void run(async () => {
        const ended = providerKeyOutcome(await api().signed('POST', `/api/provider-key/${encodeURIComponent(request.id)}/save`, { token: request.token }, t('ajustes.motivoLlave')), request)
        if (ended === 'saved') void loadMessages(conversationId).catch(() => undefined)
        return ended
      })
    return (
      <article className="ask private-card" aria-label={t('chat.llaveTitulo', { name: request.label })} aria-busy={busy}>
        <p className="ask-who">
          <VaultBadge />
          {t('chat.llaveTitulo', { name: request.label })}
        </p>
        <p className="ask-what">{t('chat.llaveOfertaQue', { name: request.label, fin: visible(offer.fin) })}</p>
        <p className="ask-why">
          {providerOfferLines(offer)
            .map((line) => t(line.key, { name: request.label, site: visible(line.site ?? '') }))
            .join(' ')}
        </p>
        <div className="ask-answers">
          <button type="button" className="btn primary" disabled={busy || !online} onClick={accept}>
            {busy ? t('chat.protonClaveComprobando') : t('chat.llaveOfertaConectar', { name: request.label })}
          </button>
          <button type="button" className="btn quiet" disabled={busy} onClick={cancel}>
            {t('chat.llaveOfertaNo')}
          </button>
        </div>
        {(outcome || !online) && (
          <p className="ask-error" role="alert">
            {outcome ? t(PROVIDER_OFFER_SENTENCE[outcome], { name: request.label }) : t('chat.vivoSinConexion')}
          </p>
        )}
      </article>
    )
  }
  return (
    <article className="ask private-card" aria-label={t('chat.llaveTitulo', { name: request.label })}>
      <p className="ask-who"><VaultBadge />{t('chat.llaveTitulo', { name: request.label })}</p>
      <p className="ask-what">{t('chat.llaveQue', { name: request.label })}</p>
      <p className="ask-why">{t('chat.llavePorque', { name: request.label })}</p>
      <form className="private" autoComplete="off" noValidate onSubmit={submit} aria-busy={busy}>
        <fieldset disabled={busy}>
          <Field name="apiKey" label={t('chat.llaveCampo', { name: request.label })} secret />
        </fieldset>
        <div className="ask-answers">
          <button type="submit" className="btn primary" disabled={busy || !online}>
            {busy ? t('chat.protonClaveComprobando') : t('chat.llaveConectar')}
          </button>
          <button type="button" className="btn quiet" disabled={busy} onClick={cancel}>
            {t('chat.cuentaAhoraNo')}
          </button>
        </div>
        {(outcome || !online) && (
          <p className="ask-error" role="alert">
            {outcome ? t(PROVIDER_KEY_SENTENCE[outcome], { name: request.label }) : t('chat.vivoSinConexion')}
          </p>
        )}
      </form>
    </article>
  )
}

/**
 * The password Proton Mail Bridge shows for mail apps, asked for while Faro connects her Proton mail. The request
 * is the server's (read on opening and on every reconnect, kept current by `proton.key.updated`); what she types
 * goes from the form's own fields to its route and is gone from them when the request ends. From the iPhone the save
 * carries her Face ID, like every password Faro can then use.
 */
export function ProtonKey({ conversationId }: { conversationId: string }) {
  const [request, setRequest] = useState<ProtonKeyRequest>()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<KeyOutcome | ''>('')
  const online = useStore((s) => s.conn === 'online')
  const [, tick] = useState(0)
  const alive = useRef(true)

  const clientEpoch = useStore((s) => s.clientEpoch)
  useEffect(() => {
    let client: ReturnType<typeof api>
    try {
      client = api()
    } catch {
      return
    }
    alive.current = true
    let revision = 0
    const load = () => {
      const mine = ++revision
      client.get<{ request?: unknown }>(`/api/connectors/proton/key-request?conversation=${encodeURIComponent(conversationId)}`).then(
        (answer) => alive.current && mine === revision && setRequest((now) => mergeKeyRequest(now, answer?.request, conversationId)),
        () => undefined,
      )
    }
    const off = client.on((e) => {
      if (e.type === 'ready') load()
      else if (e.type === 'proton.key.updated') setRequest((now) => mergeKeyRequest(now, e.request, conversationId))
    })
    load()
    return () => {
      alive.current = false
      off()
    }
  }, [conversationId, clientEpoch])

  // One that runs out of time while on screen leaves at that moment, not at the next event.
  const pending = keyPending(request, conversationId)
  const until = pending && request ? Date.parse(request.expiresAt) : 0
  useEffect(() => {
    if (!until) return
    const id = window.setTimeout(() => tick((n) => n + 1), Math.min(Math.max(0, until - Date.now()) + 50, 2_147_000_000))
    return () => window.clearTimeout(id)
  }, [until])

  if (outcome === 'saved')
    return (
      <p className="row mark private-line" role="status">
        <AnswerArt act="saved" size={16} />
        <span>{t('chat.protonClaveGuardada')}</span>
      </p>
    )
  if (!pending || !request) return null

  const run = async (work: () => Promise<KeyOutcome | ''>, form?: HTMLFormElement) => {
    setBusy(true)
    setOutcome('')
    let ended: KeyOutcome | '' = ''
    try {
      ended = await work()
    } catch (e) {
      ended = keyFailure((e as { status?: number } | null)?.status, (e as { name?: string } | null)?.name)
    } finally {
      // The secret does not stay in its field a moment longer than the request.
      if (form) for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.type === 'password') el.value = ''
    }
    void haptic(ended === 'saved' || ended === '' ? 'success' : 'warning')
    if (alive.current) {
      setOutcome(ended)
      setBusy(false)
    }
  }
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    const values = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.dataset.secret !== undefined) el.type = 'password'
    if (!keyComplete(values)) return setOutcome('missing')
    void run(async () => {
      const ended = keyOutcome(await api().signed('POST', `/api/connectors/proton/key-request/${encodeURIComponent(request.id)}/save`, { token: request.token, ...keyFields(values) }, t('ajustes.motivoGuardarContrasena')), request)
      // What Faro says next is an ordinary message of the conversation.
      if (ended === 'saved') void loadMessages(conversationId).catch(() => undefined)
      return ended
    }, form)
  }
  const cancel = () =>
    void run(async () => {
      setRequest(mergeKeyRequest(request, await api().post(`/api/connectors/proton/key-request/${encodeURIComponent(request.id)}/cancel`, { token: request.token }), conversationId))
      return ''
    })
  return (
    <article className="ask private-card" aria-label={t('chat.protonClaveTitulo')}>
      <p className="ask-who">
        <VaultBadge />
        {t('chat.protonClaveTitulo')}
      </p>
      <p className="ask-what">{t('chat.protonClaveQue')}</p>
      <p className="ask-why">{t('chat.protonClavePorque')}</p>
      <form className="private" autoComplete="off" noValidate onSubmit={submit} aria-busy={busy}>
        <fieldset disabled={busy}>
          <Field name="email" label={t('chat.protonClaveCorreo')} known={request.email} email />
          <Field name="password" label={t('chat.protonClaveContrasena')} secret />
        </fieldset>
        <div className="ask-answers">
          <button type="submit" className="btn primary" disabled={busy || !online}>
            {busy ? t('chat.protonClaveComprobando') : t('chat.protonClaveGuardar')}
          </button>
          <button type="button" className="btn quiet" disabled={busy} onClick={cancel}>
            {t('chat.cuentaAhoraNo')}
          </button>
        </div>
        {(outcome || !online) && (
          <p className="ask-error" role="alert">
            {outcome ? t(KEY_SENTENCE[outcome]) : t('chat.vivoSinConexion')}
          </p>
        )}
      </form>
    </article>
  )
}
