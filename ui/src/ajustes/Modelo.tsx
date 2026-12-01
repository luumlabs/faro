import { useEffect, useRef, useState, type ReactNode } from 'react'
import { openExternal, platform } from '../api/platform.ts'
import { Named } from '../art/Marks.tsx'
import { providerMark } from '../finanzas/marks.ts'
import { api, getState, useStore, type Provider } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { connectKey, connectLocal, disconnectProvider, setEffort, signed, startGoogleSignIn, startSignIn, thinkWith, untilConnected, useAct, useLoad, type LocalServer } from './acts.ts'
import { capRaised } from '../../../shared/widening.ts'
import { Retry, SureWords, useSure } from './extra.tsx'
import {
  capText,
  chatgptWords,
  cloudProviders,
  disconnectWords,
  effortChoices,
  isOn,
  modelChoices,
  otherCaps,
  parseCap,
  PREFERRED,
  providerState,
  sentence,
  signInKind,
  spendWords,
  thinkingTrouble,
  type BudgetStatus,
  type ChatgptStatus,
  type ModelInfo,
} from './logic.ts'
import { Fail, Faint, Line, Remove, Section, Switch, TextLine, Word, Words } from './parts.tsx'
import { Significado } from './Significado.tsx'

/*
 * Con qué pienso, un nivel más adentro: los proveedores como una lista de palabras. Uno sin conectar pide su llave en
 * un campo privado, o se entra con una cuenta en el navegador (el plan de ChatGPT, OpenRouter); uno conectado enseña
 * sus modelos, se elige el que usa el agente principal y se puede desconectar. Conectar no cambia nada por sí solo: el
 * modelo se elige después. Luego, la búsqueda por significado en la Mac (ajustes/Significado.tsx) y, debajo, lo que
 * lleva gastado este mes y el tope.
 */

/** Entrar con una cuenta se empieza en la app de la Mac (el servidor no le da esa dirección a nadie más). */
const canSignIn = platform !== 'mobile'

/** La llave se escribe aquí y va derecha a su ruta: no pasa por el estado, no se repite en pantalla y no se guarda. */
export function KeyForm({ provider, onDone, action = t('ajustes.conectar') }: { provider: Provider; onDone: () => void; action?: string }) {
  const field = useRef<HTMLInputElement>(null)
  const [typed, setTyped] = useState(false)
  const { busy, failed, run } = useAct()
  return (
    <form
      className="aj-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        const key = field.current?.value.trim() ?? ''
        if (!key) return
        void run(() => connectKey(provider.id, key)).then((ok) => {
          if (field.current) field.current.value = ''
          setTyped(false)
          if (ok) onDone()
        })
      }}
    >
      <input ref={field} type="password" name="faro-key" aria-label={t('ajustes.llaveDe', { name: provider.label })} placeholder={t('ajustes.pegaLaLlave')} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} onChange={(e) => setTyped(!!e.target.value.trim())} />
      <div className="aj-form-do">
        <button type="submit" className="btn primary" disabled={!typed || busy}>
          {busy ? t('ajustes.comprobando') : action}
        </button>
        {provider.keyUrl ? (
          <button type="button" className="link" onClick={() => openExternal(provider.keyUrl!)}>
            {t('ajustes.dondeLaLlave')}
          </button>
        ) : null}
      </div>
      <Fail>{failed}</Fail>
    </form>
  )
}

/**
 * Entrar con una cuenta: se abre fuera, en el navegador, y aquí se espera a que el servidor diga que ya está. La
 * página no ve nada de lo que pasa allí. «Abrir otra vez» empieza de nuevo (un intento a medias ya no sirve).
 * `onConnected` se llama aunque esta pieza ya no esté en pantalla: quien la puso sigue teniendo algo que hacer.
 */
export function SignIn({ provider, label, otherAccount, onConnected, onKey }: { provider: Provider; label: string; otherAccount?: boolean; onConnected?: () => void; onKey?: () => void }) {
  const kind = signInKind(provider)
  const [waiting, setWaiting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  const wait = useRef<AbortController | null>(null)
  useEffect(() => () => wait.current?.abort(), [])
  if (!kind) return null

  const begin = async (fresh = false) => {
    wait.current?.abort()
    const mine = (wait.current = new AbortController())
    setBusy(true)
    setFailed('')
    try {
      await startSignIn(kind, fresh)
    } catch (e) {
      if (mine.signal.aborted) return
      setFailed(sentence(e))
      setBusy(false)
      setWaiting(false)
      return
    }
    if (mine.signal.aborted) return
    setBusy(false)
    setWaiting(true)
    if (await untilConnected(provider.id, mine.signal)) {
      setWaiting(false)
      onConnected?.()
    }
  }

  return (
    <div className="aj-signin">
      {waiting ? (
        <>
          <p className="aj-say" aria-live="polite">
            {t('ajustes.terminaFuera')}
          </p>
          <div className="aj-form-do">
            <Word disabled={busy} onClick={() => void begin()}>
              {t('ajustes.abrirOtraVez')}
            </Word>
            <Word
              onClick={() => {
                wait.current?.abort()
                setWaiting(false)
              }}
            >
              {t('ajustes.cancelar')}
            </Word>
          </div>
        </>
      ) : (
        <div className="aj-form-do">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void begin()}>
            {label}
          </button>
          {otherAccount ? (
            <button type="button" className="link" disabled={busy} onClick={() => void begin(true)}>
              {t('ajustes.otraCuenta')}
            </button>
          ) : null}
          {onKey ? (
            <button type="button" className="link" onClick={onKey}>
              {t('ajustes.prefieroLlave')}
            </button>
          ) : null}
        </div>
      )}
      <Fail>{failed}</Fail>
    </div>
  )
}

/**
 * Gemini entrando con Google, por la vía oficial: con el cliente que ella creó en su propio proyecto de Google Cloud.
 * Dos campos privados (no pasan por el estado, no se repiten, se vacían al enviar) y se termina fuera, en Google.
 */
function GoogleSignIn({ provider, onBack }: { provider: Provider; onBack: () => void }) {
  const id = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const [typed, setTyped] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const { busy, failed, run } = useAct()
  const wait = useRef<AbortController | null>(null)
  useEffect(() => () => wait.current?.abort(), [])
  const filled = () => setTyped(!!id.current?.value.trim() && !!secret.current?.value.trim())
  if (waiting)
    return (
      <div className="aj-signin">
        <p className="aj-say" aria-live="polite">
          {t('ajustes.terminaFuera')}
        </p>
        <div className="aj-form-do">
          <Word
            onClick={() => {
              wait.current?.abort()
              setWaiting(false)
            }}
          >
            {t('ajustes.cancelar')}
          </Word>
        </div>
      </div>
    )
  return (
    <form
      className="aj-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        const clientId = id.current?.value.trim() ?? ''
        const clientSecret = secret.current?.value.trim() ?? ''
        if (!clientId || !clientSecret) return
        void run(() => startGoogleSignIn(clientId, clientSecret)).then((ok) => {
          if (secret.current) secret.current.value = ''
          setTyped(false)
          if (!ok) return
          const mine = (wait.current = new AbortController())
          setWaiting(true)
          void untilConnected(provider.id, mine.signal).then(() => setWaiting(false))
        })
      }}
    >
      <p className="aj-say">{t('ajustes.googleQue')}</p>
      <input ref={id} type="text" name="faro-google-client" aria-label={t('ajustes.googleCliente')} placeholder={t('ajustes.googleCliente')} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} onChange={filled} />
      <input ref={secret} type="password" name="faro-google-secret" aria-label={t('ajustes.googleSecreto')} placeholder={t('ajustes.googleSecreto')} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} onChange={filled} />
      <div className="aj-form-do">
        <button type="submit" className="btn primary" disabled={!typed || busy}>
          {busy ? t('ajustes.comprobando') : t('ajustes.entrarConGoogle')}
        </button>
        <button type="button" className="link" onClick={() => openExternal('https://ai.google.dev/gemini-api/docs/oauth')}>
          {t('ajustes.googleComo')}
        </button>
        <button type="button" className="link" onClick={onBack}>
          {t('ajustes.prefieroLlave')}
        </button>
      </div>
      <Fail>{failed}</Fail>
    </form>
  )
}

/** Con qué cuenta de Google piensa, cuando entró con ella en vez de con una llave. */
function GoogleAccount() {
  const { data } = useLoad<{ signedIn: boolean; email?: string }>('/api/providers/google/session', ['providers.updated'])
  if (!data?.signedIn) return null
  return <p className="aj-say">{data.email ? t('ajustes.googleCuenta', { email: data.email }) : t('ajustes.googleCuentaSin')}</p>
}

function Models({ provider, list, current }: { provider: string; list: ModelInfo[]; current: string | undefined }) {
  const [filter, setFilter] = useState('')
  const { busy, failed, run } = useAct()
  const shown = modelChoices(provider, list, current, filter)
  return (
    <div className="aj-models">
      {list.length > 12 ? <input className="aj-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('ajustes.buscarModelo')} aria-label={t('ajustes.buscarModelo')} spellCheck={false} autoComplete="off" /> : null}
      <div className="aj-model-list" role="radiogroup" aria-label={t('ajustes.modelos')}>
        {shown.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={m.id === current} className="aj-model" disabled={busy} onClick={() => m.id !== current && void run(() => thinkWith(provider, m.id))}>
            <span className="aj-dot" />
            <span>{m.label && m.label !== m.id ? m.label : m.id}</span>
            {m.id === PREFERRED[provider] && m.id !== current ? <small>{t('ajustes.recomendado')}</small> : null}
          </button>
        ))}
        {!shown.length ? <Faint>{t('ajustes.ningunModelo')}</Faint> : null}
      </div>
      <Fail>{failed}</Fail>
    </div>
  )
}

function ProviderModels({ provider, current }: { provider: Provider; current: string | undefined }) {
  const { data, failed, reload } = useLoad<ModelInfo[]>(`/api/providers/${provider.id}/models`)
  if (!data) return failed ? <Retry onRetry={reload}>{failed}</Retry> : <Faint>{t('ajustes.leyendoModelos')}</Faint>
  return (
    <>
      <Models provider={provider.id} list={data} current={current} />
      {current ? <Effort provider={provider.id} model={current} info={data.find((m) => m.id === current)} /> : null}
    </>
  )
}

/**
 * Cuánto piensa antes de contestar, con los niveles que admite el modelo en uso (cada proveedor tiene los suyos).
 * Solo bajo el modelo con el que piensa ahora; si ese modelo no deja elegir, no hay nada que enseñar.
 */
function Effort({ provider, model, info }: { provider: string; model: string; info?: ModelInfo }) {
  const wanted = useStore((s) => s.agents.find((a) => a.role === 'main')?.reasoning)
  const { busy, failed, run } = useAct()
  const { options, chosen } = effortChoices(provider, model, wanted, info)
  if (!options.length) return null
  return (
    <>
      <Line label={t('ajustes.esfuerzo')} detail={t('ajustes.esfuerzoQue')}>
        <Words label={t('ajustes.esfuerzo')} value={chosen} options={options} disabled={busy} onChange={(v) => void run(() => setEffort(v))} />
      </Line>
      <Fail>{failed}</Fail>
    </>
  )
}

/**
 * «Desconectar»: pregunta una vez y, mientras pregunta, dice qué pasa (se borra la llave o se cierra la sesión; y si
 * es con el que piensa, que Faro se queda sin modelo hasta que ella elija otro). Solo desaparece de la lista cuando el
 * servidor lo ha hecho.
 */
function Leave({ provider, mainProvider, onGone, children }: { provider: Provider; mainProvider: string | undefined; onGone: () => void; children?: ReactNode }) {
  const providers = useStore((s) => s.providers)
  const sure = useSure()
  const { busy, failed, run } = useAct()
  return (
    <>
      <div className="aj-acts">
        {sure.asking ? <span className="aj-acts-say">{disconnectWords(provider, mainProvider, providers)}</span> : <span>{children}</span>}
        <SureWords sure={sure} label={t('ajustes.desconectarlo')} yes={t('ajustes.siDesconectar')} busy={busy} onYes={() => void run(() => disconnectProvider(provider.id)).then((ok) => ok && onGone())} />
      </div>
      <Fail>{failed}</Fail>
    </>
  )
}

/** El plan de ChatGPT: se entra con su cuenta. Conectado, además de sus modelos, si las tareas programadas pueden usarlo. */
function Chatgpt({ provider, main, onGone }: { provider: Provider; main: { provider: string; model: string } | undefined; onGone: () => void }) {
  const status = useLoad<ChatgptStatus>('/api/providers/chatgpt/status', ['providers.updated'])
  const background = useAct()
  if (!status.data) return status.failed ? <Retry onRetry={status.reload}>{status.failed}</Retry> : <Faint>{t('ajustes.leyendo')}</Faint>
  const s = status.data
  const on = isOn(provider)
  const w = chatgptWords(s, canSignIn)
  return (
    <>
      {on ? <ProviderModels provider={provider} current={main?.provider === provider.id ? main.model : undefined} /> : null}
      {w.line ? <p className="aj-say">{w.line}</p> : null}
      {w.action ? (
        <SignIn key={w.action} provider={provider} label={w.action === 'allow' ? t('ajustes.permitirPlan') : s.previousAccount ? t('ajustes.volverAEntrar') : t('ajustes.entrarConChatgpt')} otherAccount={w.action === 'enter' && !!s.previousAccount} />
      ) : null}
      {on ? (
        <Line label={t('ajustes.chatgptTareas')}>
          <Switch label={t('ajustes.chatgptTareas')} on={!!s.allowBackground} disabled={background.busy} onChange={(v) => void background.run(() => api().patch('/api/providers/chatgpt', { allowBackground: v })).then(status.reload)} />
        </Line>
      ) : null}
      <Fail>{background.failed}</Fail>
      {s.signedIn ? <Leave provider={provider} mainProvider={main?.provider} onGone={onGone} /> : null}
    </>
  )
}

function ClaudeSubscription() {
  const [fallback, setFallback] = useState(false)
  const desktopLogin = window.faroDesktop?.claudeLogin
  return (
    <div className="aj-signin">
      <p className="aj-say">{t('ajustes.claudeSubscription')}</p>
      {platform === 'mobile' ? (
        <>
          <p className="aj-say">{t('ajustes.claudeRemote')}</p>
          <Word onClick={() => openExternal('https://claude.ai/code')}>{t('ajustes.claudeSessions')}</Word>
        </>
      ) : platform === 'linux' && window.faroLinux?.claudeLogin ? (
        <a className="link" href="faro-action:claude-login">{t('ajustes.claudeLogin')}</a>
      ) : desktopLogin && !fallback ? (
        <Word onClick={() => void desktopLogin().then(ok => setFallback(!ok)).catch(() => setFallback(true))}>{t('ajustes.claudeLogin')}</Word>
      ) : <p className="aj-say">{t('ajustes.claudeTerminal')} <code>faro-server claude login</code></p>}
      <Word onClick={() => openExternal('https://code.claude.com/docs/en/setup')}>{t('ajustes.claudeInstall')}</Word>
    </div>
  )
}

function CloudProvider({ provider: p, main, open, onToggle, onGone }: { provider: Provider; main: { provider: string; model: string } | undefined; open: boolean; onToggle: () => void; onGone: () => void }) {
  /** Con llave conectada: cambiarla. OpenRouter sin conectar: pegar una llave en vez de entrar con la cuenta. */
  const [byKey, setByKey] = useState(false)
  /** Gemini: entrar con Google en vez de pegar una llave (solo desde la Mac). */
  const [byGoogle, setByGoogle] = useState(false)
  useEffect(() => {
    setByKey(false)
    setByGoogle(false)
  }, [open])
  const state = providerState(p, main?.provider)
  const kind = signInKind(p)
  return (
    <div className={`aj-provider${open ? ' open' : ''}`}>
      <button type="button" className="aj-line aj-go" aria-expanded={open} onClick={onToggle}>
        <span className="aj-line-what">
          <span>
            <Named mark={providerMark(p.id, p.label)}>{p.label}</Named>
          </span>
        </span>
        <small className={state.inUse && state.on ? 'aj-state on' : 'aj-state'}>{state.word}</small>
      </button>
      {open ? (
        <div className="aj-inside rise">
          {kind === 'chatgpt' ? (
            <Chatgpt provider={p} main={main} onGone={onGone} />
          ) : state.on && !byKey ? (
            <>
              {p.id === 'google' ? <GoogleAccount /> : null}
              <ProviderModels provider={p} current={main?.provider === p.id ? main.model : undefined} />
              <Leave provider={p} mainProvider={main?.provider} onGone={onGone}>
                <Word onClick={() => setByKey(true)}>{t('ajustes.cambiarLlave')}</Word>
              </Leave>
            </>
          ) : kind === 'openrouter' && canSignIn && !state.on && !byKey ? (
            <SignIn provider={p} label={t('ajustes.conectarOpenrouter')} onKey={() => setByKey(true)} />
          ) : p.id === 'google' && byGoogle ? (
            <GoogleSignIn provider={p} onBack={() => setByGoogle(false)} />
          ) : (
            <>
              <KeyForm provider={p} onDone={() => setByKey(false)} />
              {p.id === 'google' && canSignIn ? (
                <div className="aj-form-do">
                  <button type="button" className="link" onClick={() => setByGoogle(true)}>
                    {t('ajustes.entrarConGoogle')}
                  </button>
                </div>
              ) : null}
            </>
          )}
          {p.id === 'anthropic' ? <ClaudeSubscription /> : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Lo que gasto: lo que lleva este mes y el tope al mes, que se escribe en su línea (vacío: sin tope). Cuando el tope
 * se alcanza Faro deja de contestar, y este es el sitio donde se sube o se quita. Sin gráficos ni tablas de precios.
 */
function Gasto() {
  const budget = useLoad<BudgetStatus>('/api/budget')
  const { busy, failed, run } = useAct()
  const [wrong, setWrong] = useState(false)
  /** Tras guardar, la línea vuelve a enseñar lo que dice el servidor, no lo que ella tecleó. */
  const [shown, setShown] = useState(0)
  if (!budget.data) return <Section label={t('ajustes.gasto')}>{budget.failed ? <Retry onRetry={budget.reload}>{budget.failed}</Retry> : <Faint>{t('ajustes.leyendo')}</Faint>}</Section>
  const b = budget.data
  const words = spendWords(b)
  const others = otherCaps(b)
  const save = (typed: string) => {
    const cap = parseCap(typed)
    setWrong(!cap.ok)
    // Lo que no es una cantidad no se envía: ni un NaN (que quitaría el tope) ni un número adivinado.
    if (!cap.ok) return
    if (cap.usd === b.monthlyUsd) return setShown((n) => n + 1)
    // Bajarlo no pide nada; subirlo o quitarlo, desde el iPhone, Face ID.
    void run(() => signed('PUT', '/api/budget', { monthlyUsd: cap.usd }, t('ajustes.motivoTope'), capRaised(b.monthlyUsd, cap.usd))).then((ok) => {
      budget.reload()
      if (ok) setShown((n) => n + 1)
    })
  }
  return (
    <Section label={t('ajustes.gasto')}>
      <Line label={words.line} detail={words.detail || undefined} />
      {/* Al volver al campo, la frase de «eso no es una cantidad» se retira: lo que se ve es lo guardado o lo que teclea. */}
      <div onFocus={() => setWrong(false)}>
        <TextLine key={shown} label={t('ajustes.topeAlMes')} value={capText(b.monthlyUsd)} placeholder={t('ajustes.sinTope')} maxLength={16} onSave={save} />
      </div>
      {wrong ? <Fail>{t('ajustes.topeNoValido')}</Fail> : null}
      {others.map((c) => (
        <Line key={c.key} label={<span className="aj-quiet">{c.words}</span>}>
          <Remove busy={busy} onRemove={() => void run(() => signed('PUT', '/api/budget', c.clear, t('ajustes.motivoTope'))).then(budget.reload)} />
        </Line>
      ))}
      {b.monthlyUsd !== null || others.length ? <Faint>{t('ajustes.topeSinPrecio')}</Faint> : null}
      <Fail>{failed}</Fail>
    </Section>
  )
}

export function Modelo() {
  const providers = useStore((s) => s.providers)
  const main = useStore((s) => s.agents.find((a) => a.role === 'main'))
  const [open, setOpen] = useState<string | null>(main?.provider ?? null)
  // Lo que ya está corriendo en esta Mac (Ollama, LM Studio): solo la Mac puede mirarlo.
  const local = useLoad<LocalServer[]>(platform === 'mobile' ? null : '/api/onboarding/local')
  const localAct = useAct()

  const cloud = cloudProviders(providers)
  const localProvider = providers.find((p) => p.id === 'local')
  const trouble = thinkingTrouble(main, providers)
  /** Tras desconectar con el que pensaba, el siguiente paso a la vista: se abre otro que siga conectado, para elegir modelo. */
  const afterLeaving = (id: string) => {
    if (main?.provider !== id) return
    const next = getState().providers.find((p) => p.id !== id && isOn(p))
    if (next) setOpen(next.id === 'local' ? `local:${next.baseUrl}` : next.id)
  }

  return (
    <>
      <div>
        <p className="aj-lead">{t('ajustes.piensaLead')}</p>
        <Fail>{trouble}</Fail>
      </div>
      <Section label={t('ajustes.proveedores')}>
        {cloud.map((p) => (
          <CloudProvider key={p.id} provider={p} main={main} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} onGone={() => afterLeaving(p.id)} />
        ))}
      </Section>

      {platform !== 'mobile' && localProvider ? (
        <Section label={t('ajustes.enEstaMac')}>
          {local.data?.length ? (
            local.data.map((s) => (
              <div key={s.baseUrl} className={`aj-provider${open === `local:${s.baseUrl}` ? ' open' : ''}`}>
                <button type="button" className="aj-line aj-go" aria-expanded={open === `local:${s.baseUrl}`} onClick={() => setOpen(open === `local:${s.baseUrl}` ? null : `local:${s.baseUrl}`)}>
                  <span className="aj-line-what">
                    <span>
                      <Named mark={providerMark('local', s.label)}>{s.label}</Named>
                    </span>
                    <small>{t('ajustes.nadaSale')}</small>
                  </span>
                  <small className={main?.provider === 'local' ? 'aj-state on' : 'aj-state'}>{main?.provider === 'local' && localProvider.baseUrl === s.baseUrl ? t('ajustes.enUso') : ''}</small>
                </button>
                {open === `local:${s.baseUrl}` ? (
                  <div className="aj-inside rise">
                    <div className="aj-model-list" role="radiogroup" aria-label={t('ajustes.modelos')}>
                      {s.models.map((m) => {
                        const current = main?.provider === 'local' && localProvider.baseUrl === s.baseUrl && main.model === m
                        return (
                          <button
                            key={m}
                            type="button"
                            role="radio"
                            aria-checked={current}
                            className="aj-model"
                            disabled={localAct.busy}
                            onClick={() =>
                              !current &&
                              void localAct.run(async () => {
                                await connectLocal(s)
                                await thinkWith('local', m)
                              })
                            }
                          >
                            <span className="aj-dot" />
                            <span>{m}</span>
                          </button>
                        )
                      })}
                    </div>
                    <Fail>{localAct.failed}</Fail>
                  </div>
                ) : null}
              </div>
            ))
          ) : (
            <Faint>{local.data ? t('ajustes.sinLocal') : local.failed || t('ajustes.buscandoLocal')}</Faint>
          )}
        </Section>
      ) : null}

      <Significado />

      <Gasto />
    </>
  )
}
