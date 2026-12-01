import { useEffect, useRef, useState, type FormEvent } from 'react'
import { platform } from '../api/platform.ts'
import { api, useStore } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { readSessions, saveSetting, signed, useAct, useLoad } from './acts.ts'
import { Retry, SureWords, useSure } from './extra.tsx'
import { browserProfilesToClear, expiryNote, lastUseWords, openSessions, parseExpiry, sentence, vaultBadges, vaultFilter, vaultWords, whereWords, whoWords, type BrowserProfile, type LedgerEntry, type VaultItem, type VaultKindFilter, type VaultUse } from './logic.ts'
import { Fail, Faint, Line, Remove, Section, Switch } from './parts.tsx'

/*
 * Contraseñas y tarjetas: lo que hay guardado (su nombre, dónde sirve, los cuatro últimos números; nunca el secreto),
 * con un toque más adentro para cada cosa (dónde sirve, cuándo la usé por última vez y para qué, y quitarla); dos
 * formularios privados para añadir; y los sitios donde mi navegador tiene la sesión iniciada, para cerrarla.
 *
 * Los campos no pasan por el estado de React: se leen del formulario al enviarlo, van derechos a su ruta y el
 * formulario se vacía, haya ido bien o mal. Nada se repite en pantalla, ni en un aviso, ni en un registro.
 *
 * Guardar algo que Faro podrá usar es darle más mano: desde el iPhone lo firma ella con Face ID (acts.ts `signed`).
 * La firma cubre una huella del cuerpo, no el secreto, que sigue yendo una sola vez y derecho a su ruta.
 *
 * Y los códigos de verificación que le llegan: si Faro puede buscarlos en sus Mensajes y su correo de la Mac y ponerlos
 * donde se piden (apagado mientras no diga lo contrario; se enciende aquí, en la Mac o en el iPhone, o diciéndoselo
 * en un chat). Ninguno se guarda.
 */

type Adding = 'card' | 'login' | null

function PrivateForm({ children, send, onDone, onCancel, action }: { children: React.ReactNode; send: (fields: Record<string, string>) => Promise<unknown>; onDone: () => void; onCancel?: () => void; action: string }) {
  const { busy, failed, run } = useAct()
  const formRef = useRef<HTMLFormElement>(null)
  const clearSecrets = () => {
    const form = formRef.current
    if (!form) return
    for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.dataset.secret !== undefined) el.value = ''
  }
  useEffect(() => () => clearSecrets(), [])
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    const fields = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    // Lo secreto se borra del DOM al instante, incluso mientras firma Face ID o viaja la petición.
    clearSecrets()
    void run(() => send(fields))
      .then((ok) => {
        if (ok) {
          form.reset()
          onDone()
        }
      })
      .finally(clearSecrets)
  }
  return (
    <form ref={formRef} className="aj-form" autoComplete="off" noValidate onSubmit={submit}>
      <fieldset disabled={busy}>{children}</fieldset>
      <div className="aj-form-do">
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? t('ajustes.guardando') : action}
        </button>
        <button
          type="button"
          className="btn quiet"
          onClick={() => {
            clearSecrets()
            ;(onCancel ?? onDone)()
          }}
        >
          {t('ajustes.cancelar')}
        </button>
      </div>
      <Fail>{failed}</Fail>
    </form>
  )
}

/** Un campo privado: sin autocompletar, sin corrector, sin mayúsculas automáticas. */
function Field({ name, label, secret, hidden, numeric, wide, defaultValue, placeholder }: { name: string; label: string; secret?: boolean; hidden?: boolean; numeric?: boolean; wide?: boolean; defaultValue?: string; placeholder?: string }) {
  return (
    <label className={`aj-field${wide ? ' wide' : ''}`}>
      <span>{label}</span>
      <input
        name={name}
        type={hidden ? 'password' : 'text'}
        defaultValue={secret ? undefined : defaultValue}
        placeholder={placeholder}
        inputMode={numeric ? 'numeric' : undefined}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-secret={secret ? '' : undefined}
        data-1p-ignore=""
        data-lpignore="true"
      />
    </label>
  )
}

function CardForm({ onDone }: { onDone: () => void }) {
  return (
    <PrivateForm
      action={t('ajustes.guardarTarjeta')}
      onDone={onDone}
      send={async (f) => {
        const expiry = parseExpiry(f.expiry ?? '')
        if (!expiry) throw new Error(t('ajustes.fechaNoValida'))
        if (!(f.name ?? '').trim()) throw new Error(t('ajustes.faltaNombre'))
        await signed('POST', '/api/vault/cards', { number: f.number ?? '', ...expiry, cvc: (f.cvc ?? '').trim(), name: (f.name ?? '').trim() }, t('ajustes.motivoGuardarTarjeta'))
      }}
    >
      <Field name="number" label={t('ajustes.numeroTarjeta')} secret numeric wide />
      <Field name="expiry" label={t('ajustes.caduca')} secret numeric />
      <Field name="cvc" label={t('ajustes.cvc')} secret hidden numeric />
      <Field name="name" label={t('ajustes.nombreTarjeta')} wide />
    </PrivateForm>
  )
}

/**
 * A saved account is her user and its password, or her email alone for the sites that let her in with a code sent to
 * it (the same two ways the form in the chat offers: chat/Private.tsx). With the email alone there is no secret to
 * keep: Faro writes the email and she types the code on the page each time.
 */
function LoginForm({ onDone }: { onDone: () => void }) {
  const [method, setMethod] = useState<'password' | 'email_code'>('password')
  return (
    <PrivateForm
      action={method === 'email_code' ? t('chat.cuentaGuardar') : t('ajustes.guardarContrasena')}
      onDone={onDone}
      // With the email alone no password travels at all (an undefined field is left out of what is sent and signed).
      send={(f) => signed('POST', '/api/vault/logins', { domain: (f.domain ?? '').trim(), username: (f.username ?? '').trim(), authMethod: method, password: method === 'password' ? (f.password ?? '') : undefined }, t('ajustes.motivoGuardarContrasena'))}
    >
      <Field name="domain" label={t('ajustes.sitio')} wide />
      <Field name="username" label={method === 'email_code' ? t('chat.cuentaCorreo') : t('ajustes.usuario')} wide />
      {/* Leaving the password way takes its field out of the page, and what it held with it. */}
      {method === 'password' && <Field name="password" label={t('ajustes.contrasena')} secret hidden wide />}
      <div className="private-how" role="radiogroup" aria-label={t('chat.cuentaComoSeEntra')}>
        {(['password', 'email_code'] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={method === m} className="private-word" onClick={() => method !== m && setMethod(m)}>
            {m === 'password' ? t('chat.cuentaConContrasena') : t('chat.cuentaConCodigo')}
          </button>
        ))}
      </div>
      {method === 'email_code' && <Faint>{t('chat.cuentaCodigoLuego')}</Faint>}
    </PrivateForm>
  )
}

/**
 * Edición segura de una cuenta guardada: nombre, sitios, usuario, método, quién puede usarla y rotación opcional de
 * contraseña (campo no controlado `data-secret`, vacío conserva la actual). Firmado con Face ID en iPhone.
 */
function EditLoginForm({ item, onSaved, onCancel }: { item: VaultItem; onSaved: () => void; onCancel: () => void }) {
  const agents = useStore((s) => s.agents)
  const canEditAgents = platform !== 'mobile' && agents.length > 0
  const isPass = item.brand === 'Proton Pass'
  const prevMethod: 'password' | 'email_code' = item.authMethod === 'email_code' ? 'email_code' : 'password'
  const [method, setMethod] = useState<'password' | 'email_code'>(prevMethod)
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() => item.agents ?? [])
  const toggleAgent = (agentId: string) =>
    setSelectedAgents((cur) => (cur.includes(agentId) ? cur.filter((id) => id !== agentId) : [...cur, agentId]))
  return (
    <PrivateForm
      action={t('ajustes.guardarCambios')}
      onDone={onSaved}
      onCancel={onCancel}
      send={async (f) => {
        const rotated = method === 'password' && !isPass ? (f.password ?? '') : ''
        await signed(
          'PATCH',
          `/api/vault/${encodeURIComponent(item.id)}`,
          {
            label: (f.label ?? '').trim(),
            domain: (f.domain ?? '').trim(),
            username: (f.username ?? '').trim(),
            authMethod: isPass ? undefined : method,
            agents: canEditAgents ? selectedAgents : undefined,
            password: rotated || undefined,
          },
          t('ajustes.motivoEditarCofre'),
        )
      }}
    >
      <Field name="label" label={t('ajustes.nombreCuenta')} defaultValue={item.label} wide />
      <Field name="domain" label={t('ajustes.sitiosCuenta')} defaultValue={item.domains.join(', ')} wide />
      <Field name="username" label={method === 'email_code' ? t('chat.cuentaCorreo') : t('ajustes.usuario')} defaultValue={item.username ?? ''} wide />
      {!isPass && method === 'password' && (
        <Field
          name="password"
          label={t('ajustes.contrasenaOpcional')}
          placeholder={prevMethod === 'email_code' ? t('ajustes.contrasenaNueva') : t('ajustes.contrasenaDejarVacia')}
          secret
          hidden
          wide
        />
      )}
      {!isPass ? (
        <div className="private-how" role="radiogroup" aria-label={t('chat.cuentaComoSeEntra')}>
          {(['password', 'email_code'] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={method === m} className="private-word" onClick={() => method !== m && setMethod(m)}>
              {m === 'password' ? t('chat.cuentaConContrasena') : t('chat.cuentaConCodigo')}
            </button>
          ))}
        </div>
      ) : (
        <Faint>{t('ajustes.protonPassNotaEditar')}</Faint>
      )}
      {!isPass && method === 'email_code' && <Faint>{t('chat.cuentaCodigoLuego')}</Faint>}
      {canEditAgents && (
        <div className="aj-field wide">
          <span>{t('ajustes.quienLaUsa')}</span>
          <div className="aj-agents-pick" role="group" aria-label={t('ajustes.quienLaUsa')}>
            {agents.map((ag) => {
              const on = selectedAgents.includes(ag.id)
              return (
                <button key={ag.id} type="button" className="aj-agent-chip" aria-pressed={on} onClick={() => toggleAgent(ag.id)}>
                  {ag.name}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </PrivateForm>
  )
}

/**
 * Una cosa guardada, un toque más adentro: dónde sirve, cuándo la usé por última vez y para qué, «Editar» (en
 * cuentas) y «Quitar». Solo nombres, sitios y el rastro de usos: el secreto no se pide nunca para enseñarlo.
 */
function ItemDetail({ item, ledger, ledgerFailed, onChanged }: { item: VaultItem; ledger: LedgerEntry[] | undefined; ledgerFailed: boolean; onChanged: () => void }) {
  const agents = useStore((s) => s.agents)
  const uses = useLoad<VaultUse[]>(`/api/vault/uses?item=${encodeURIComponent(item.id)}&limit=20`)
  const remove = useAct()
  const [editing, setEditing] = useState(false)
  // Lo que la pantalla no debe callar: si está guardada para otro agente o para nadie, o si caducó.
  const notes = [whoWords(item, agents), expiryNote(item)].filter(Boolean)
  // De una tarjeta habla el libro de pagos; si no se pudo leer, queda su rastro de usos (cuándo, sin el importe).
  const waiting = !uses.data || (item.kind === 'card' && !ledger && !ledgerFailed)
  if (editing && item.kind === 'login') {
    return (
      <EditLoginForm
        item={item}
        onSaved={() => {
          setEditing(false)
          onChanged()
        }}
        onCancel={() => setEditing(false)}
      />
    )
  }
  return (
    <>
      <p className="aj-say">{whereWords(item)}</p>
      {notes.map((note) => (
        <p key={note} className="aj-say">
          {note}
        </p>
      ))}
      {!uses.data && uses.failed ? <Retry onRetry={uses.reload}>{uses.failed}</Retry> : waiting ? <Faint>{t('ajustes.leyendo')}</Faint> : <p className="aj-say">{lastUseWords(item, uses.data ?? [], ledger ?? [])}</p>}
      <div className="aj-acts">
        {item.kind === 'login' ? (
          <button type="button" className="aj-do" onClick={() => setEditing(true)}>
            {t('ajustes.editarCuenta')}
          </button>
        ) : (
          <span />
        )}
        {/* Solo deja de verse cuando el servidor la ha quitado. */}
        <Remove busy={remove.busy} onRemove={() => void remove.run(() => signed('DELETE', `/api/vault/${encodeURIComponent(item.id)}`, undefined, t('ajustes.motivoBorrarCofre'))).then((ok) => ok && onChanged())} />
      </div>
      <Fail>{remove.failed}</Fail>
    </>
  )
}

/**
 * Sesiones abiertas: los sitios donde mi navegador (el de la app de la Mac) tiene la sesión iniciada. Cada una se
 * puede cerrar, y todas de una vez (eso vacía el navegador entero: se dice al preguntar).
 */
function Sessions() {
  const agents = useStore((s) => s.agents)
  const epoch = useStore((s) => s.connectionEpoch)
  // El navegador va y viene con la app de la Mac: se vuelve a leer cuando aparece.
  const live = useStore((s) => s.browser.connected)
  const ids = agents.map((a) => a.id).join(' ')
  const [profiles, setProfiles] = useState<{ agentId: string; profile: BrowserProfile }[]>()
  const [failed, setFailed] = useState('')
  const [turn, setTurn] = useState(0)
  const act = useAct()
  const all = useSure()
  useEffect(() => {
    if (!ids) return
    let alive = true
    readSessions(ids.split(' '))
      .then((p) => alive && (setProfiles(p), setFailed('')))
      .catch((e) => alive && setFailed(sentence(e)))
    return () => {
      alive = false
    }
  }, [ids, epoch, live, turn])
  const reload = () => setTurn((n) => n + 1)
  const sessions = profiles ? openSessions(profiles, agents) : undefined
  return (
    <Section label={t('ajustes.sesiones')}>
      {!sessions ? (
        failed ? (
          <Retry onRetry={reload}>{failed}</Retry>
        ) : (
          <Faint>{t('ajustes.leyendo')}</Faint>
        )
      ) : !sessions.connected ? (
        <Faint>{t('ajustes.sesionesSinMac')}</Faint>
      ) : (
        <>
          {!sessions.list.length && <Faint>{t('ajustes.sesionesNinguna')}</Faint>}
          <Faint>{t('ajustes.sesionesCobertura')}</Faint>
          {sessions.list.map((s) => (
            <Line key={s.key} label={s.label} detail={s.who ? t('ajustes.sesionDe', { name: s.who }) : undefined}>
              <Remove label={t('ajustes.cerrarSesion')} yes={t('ajustes.siCerrar')} busy={act.busy} onRemove={() => void act.run(() => api().post(`/api/agents/${s.agentId}/browser/sign-out`, { site: s.site })).then(reload)} />
            </Line>
          ))}
          <div className="aj-acts">
            {all.asking ? <span className="aj-acts-say">{t('ajustes.cerrarTodasQue')}</span> : <span />}
            <SureWords
              sure={all}
              label={t('ajustes.cerrarTodas')}
              yes={t('ajustes.siCerrarTodas')}
              busy={act.busy}
              onYes={() =>
                void act
                  .run(async () => {
                    for (const agentId of browserProfilesToClear(profiles ?? [])) await api().del(`/api/agents/${agentId}/browser`)
                  })
                  .then(reload)
              }
            />
          </div>
        </>
      )}
      <Fail>{act.failed}</Fail>
    </Section>
  )
}

/** ¿Puede Faro usar los códigos de verificación que le lleguen? Su interruptor (services/codes.ts del servidor). */
function Codigos() {
  const settings = useStore((s) => s.settings ?? {})
  const { busy, failed, run } = useAct()
  const auto = settings.autonomy !== 'ask'
  return (
    <Section label={t('ajustes.codigosDeVerificacion')}>
      <Line label={t('ajustes.usarCodigos')} detail={auto ? `${t('ajustes.usarCodigosQue')} ${t('ajustes.usarCodigosEnAuto')}` : t('ajustes.usarCodigosQue')}>
        <Switch label={t('ajustes.usarCodigos')} on={settings.useCodes === true} disabled={busy} onChange={(on) => void run(() => saveSetting({ useCodes: on }))} />
      </Line>
      <Fail>{failed}</Fail>
    </Section>
  )
}

export function Cofre() {
  const { data, failed, reload } = useLoad<VaultItem[]>('/api/vault', ['vault.updated'])
  const hasCard = !!data?.some((i) => i.kind === 'card')
  const ledger = useLoad<LedgerEntry[]>(hasCard ? '/api/ledger' : null, ['ledger.updated'])
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState<Adding>(null)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<VaultKindFilter>('all')
  const done = () => {
    setAdding(null)
    reload()
  }
  const showFilter = (data?.length ?? 0) >= 2
  const kindsPresent = data ? new Set(data.map((i) => (i.kind === 'card' ? 'card' : i.authMethod === 'email_code' ? 'email_code' : 'password'))) : new Set<string>()
  // A kind with nothing left is no filter: its chip is gone, and so would be the way to let go of it.
  const shownKind = kind === 'all' || kindsPresent.has(kind) ? kind : 'all'
  // And it is let go of for good: kept, it would come back by itself with the next item of that kind and hide the rest.
  const gone = !!data && kind !== shownKind
  useEffect(() => {
    if (gone) setKind('all')
  }, [gone])
  const visibleItems = data ? (showFilter ? vaultFilter(data, query, shownKind) : data) : undefined
  const kindChoices: { id: VaultKindFilter; label: string }[] = [
    { id: 'all', label: t('ajustes.filtroTodas') },
    { id: 'password', label: t('ajustes.etiquetaContrasena') },
    { id: 'email_code', label: t('ajustes.etiquetaCodigo') },
    { id: 'card', label: t('ajustes.etiquetaTarjeta') },
  ]
  return (
    <>
      <p className="aj-lead">{t('ajustes.cofreLead')}</p>
      <Section label={t('ajustes.guardado')}>
        {showFilter && (
          <div className="aj-cofre-tools">
            <input
              type="search"
              className="aj-filter"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('ajustes.buscarCofre')}
              aria-label={t('ajustes.buscarCofre')}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            {kindsPresent.size >= 2 && (
              <div className="aj-cofre-kinds" role="group" aria-label={t('ajustes.buscarCofre')}>
                {kindChoices
                  .filter((c) => c.id === 'all' || kindsPresent.has(c.id))
                  .map((c) => (
                    <button key={c.id} type="button" aria-pressed={shownKind === c.id} className="aj-word" onClick={() => setKind(c.id)}>
                      {c.label}
                    </button>
                  ))}
              </div>
            )}
          </div>
        )}
        {visibleItems?.length ? (
          visibleItems.map((item) => {
            const w = vaultWords(item)
            const badges = vaultBadges(item)
            const on = open === item.id
            return (
              <div key={item.id} className={`aj-provider${on ? ' open' : ''}`}>
                <button type="button" className="aj-line aj-go" aria-expanded={on} onClick={() => setOpen(on ? null : item.id)}>
                  <span className="aj-line-what">
                    <span>{w.name}</span>
                    {w.detail ? <small>{w.detail}</small> : null}
                    <span className="aj-tags">
                      {badges.map((b) => (
                        <span key={b.text} className={`aj-tag${b.tone !== 'neutral' ? ` ${b.tone}` : ''}`}>
                          {b.text}
                        </span>
                      ))}
                    </span>
                  </span>
                </button>
                {on ? (
                  <div className="aj-inside rise">
                    <ItemDetail item={item} ledger={ledger.data} ledgerFailed={!!ledger.failed} onChanged={reload} />
                  </div>
                ) : null}
              </div>
            )
          })
        ) : data?.length ? (
          <Faint>{t('ajustes.cofreSinResultados')}</Faint>
        ) : data ? (
          <Faint>{t('ajustes.cofreVacio')}</Faint>
        ) : failed ? (
          <Retry onRetry={reload}>{failed}</Retry>
        ) : (
          <Faint>{t('ajustes.leyendo')}</Faint>
        )}
      </Section>
      <Section label={t('ajustes.anadir')}>
        {adding === 'card' ? (
          <CardForm onDone={done} />
        ) : adding === 'login' ? (
          <LoginForm onDone={done} />
        ) : (
          <div className="aj-form-do">
            <button type="button" className="btn" onClick={() => setAdding('card')}>
              {t('ajustes.anadirTarjeta')}
            </button>
            <button type="button" className="btn" onClick={() => setAdding('login')}>
              {t('ajustes.anadirContrasena')}
            </button>
          </div>
        )}
      </Section>
      <Codigos />
      <Sessions />
    </>
  )
}
