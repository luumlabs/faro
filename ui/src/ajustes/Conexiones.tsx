import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { openExternal, platform } from '../api/platform.ts'
import { api } from '../api/store.ts'
import { Named } from '../art/Marks.tsx'
import { siteLabel } from '../components/site.ts'
import { connectionMark, pluginMark } from '../finanzas/marks.ts'
import { t, type Key } from '../i18n/index.ts'
import { useAct, useLoad } from './acts.ts'
import {
  ACTION,
  byAddress,
  CALENDAR_STATE,
  calendarOn,
  calendarWords,
  capabilityName,
  catalogChoices,
  catalogValues,
  connectionsLine,
  entryHow,
  outside,
  pluginWords,
  RECOVERABLE_PLUGINS,
  recoverableWords,
  restorePath,
  serviceAction,
  serviceLine,
  signInPlan,
  signInUrl,
  startsAtOnce,
  type AppleCalendar,
  type Capability,
  type CatalogEntry,
  type How,
  type Plugin,
  type RecoverablePlugin,
  type Service,
  type ServiceAction,
  type SignIn,
} from './conexiones.ts'
import { Fail, Faint, Line, Remove, Section, Switch, Word } from './parts.tsx'
import '../styles/conexiones.css'

/*
 * Conexiones, un nivel más adentro de Ajustes: a qué está conectado Faro y qué puede usar. Cuatro grupos pequeños
 * de líneas, en este orden: las apps y servicios (lo conectado, y conectar algo más), lo que Faro instaló para sí,
 * el calendario de la Mac y lo que puede usar.
 *
 * Tres reglas que valen para todo el archivo:
 *  · Lo que un servicio dice de sí mismo (nombre, descripción, error) es texto de fuera: pasa por `outside()` y se
 *    pinta como texto. Aquí no se enseña ninguna de sus herramientas.
 *  · Una llave se escribe en un campo que no pasa por el estado: se lee del formulario al enviarlo, va derecha a su
 *    ruta y el campo se vacía. Si el servidor dice que no, se enseña una frase fija, nunca la suya.
 *  · Una línea dice lo que el servidor acaba de decir: tras cada cambio se vuelve a leer antes de soltar.
 */

/** Lo que cambia la lista de servicios: su propio aviso, y el de «hace falta que ella entre». */
const SERVICE_EVENTS = ['mcp.updated', 'mcp.auth']

/** Conectar, entrar y quitar solo se pueden hacer en la Mac (el servidor se lo niega al iPhone). */
const onMac = platform !== 'mobile'

/** Una lista del servidor, y una forma de cambiarla que no suelta hasta haberla vuelto a leer. */
function useList<T>(path: string, events?: string[]) {
  const load = useLoad<T>(path, events)
  const [fresh, setFresh] = useState<{ value: T }>()
  // Lo leído después de un cambio vale hasta que llega una lectura más nueva.
  useEffect(() => setFresh(undefined), [load.data])
  const change = useCallback(
    async (work: () => Promise<unknown>) => {
      await work()
      setFresh({ value: await api().get<T>(path) })
    },
    [path],
  )
  return { data: fresh ? fresh.value : load.data, failed: load.failed, reload: load.reload, change }
}

/** Lo que no se pudo leer, dicho en voz baja, con cómo volver a intentarlo. */
function Unread({ failed, onRetry }: { failed: string; onRetry: () => void }) {
  return (
    <Line label={<span className="aj-quiet">{failed}</span>}>
      <Word onClick={onRetry}>{t('conexiones.reintentar')}</Word>
    </Line>
  )
}

// ── Los formularios privados ──

/** Un tropiezo que ocurre aquí, antes de enviar nada: su frase es nuestra y se puede enseñar. */
class Problem extends Error {}

/**
 * Los campos no pasan por el estado de React: se leen al enviar y van derechos a su ruta. Si el servidor dice que
 * no, lo secreto se borra del campo y se enseña una frase fija (la del servidor podría repetir lo escrito).
 */
function PrivateForm({ children, send, onCancel }: { children: ReactNode; send: (fields: Record<string, string>) => Promise<unknown>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    const fields = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))
    const forget = () => {
      for (const el of Array.from(form.elements)) if (el instanceof HTMLInputElement && el.dataset.secret !== undefined) el.value = ''
    }
    setBusy(true)
    setFailed('')
    send(fields).then(
      () => {
        forget()
        if (alive.current) setBusy(false)
      },
      (err: unknown) => {
        const ours = err instanceof Problem
        // Lo que no llegó a salir de aquí se puede corregir sin volver a escribir la llave.
        if (!ours) forget()
        if (!alive.current) return
        setFailed(ours ? err.message : t('conexiones.noSeConecto'))
        setBusy(false)
      },
    )
  }
  return (
    <form className="aj-form" autoComplete="off" noValidate onSubmit={submit}>
      <fieldset disabled={busy}>{children}</fieldset>
      <div className="aj-form-do">
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? t('conexiones.conectando') : t('conexiones.conectar')}
        </button>
        <button type="button" className="btn quiet" onClick={onCancel}>
          {t('conexiones.cancelar')}
        </button>
      </div>
      <Fail>{failed}</Fail>
    </form>
  )
}

/** Un campo privado: sin autocompletar, sin corrector, sin mayúsculas automáticas; el secreto, además, sin verse. */
function Field({ name, label, secret, value, placeholder, focus }: { name: string; label: string; secret?: boolean; value?: string; placeholder?: string; focus?: boolean }) {
  return (
    <label className="aj-field wide">
      <span>{label}</span>
      <input name={name} type={secret ? 'password' : 'text'} defaultValue={secret ? undefined : value} placeholder={placeholder} autoFocus={focus} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} data-secret={secret ? '' : undefined} data-1p-ignore="" data-lpignore="true" />
    </label>
  )
}

// ── 1. Apps y servicios ──

const HOW_WORDS: Record<How, Key> = {
  account: 'conexiones.comoCuenta',
  key: 'conexiones.comoLlave',
  ownApp: 'conexiones.comoAppPropia',
  mac: 'conexiones.comoMac',
  macApp: 'conexiones.comoMac',
  open: 'conexiones.comoSinCuenta',
}

function howSentence(e: CatalogEntry): string {
  switch (entryHow(e)) {
    case 'account':
      return t('conexiones.diceCuenta')
    case 'key':
      return t('conexiones.diceLlave')
    case 'ownApp':
      return t('conexiones.diceAppPropia', { vendor: outside((e.vendor ?? '').replace(/\s*\(.*\)$/, ''), 40) || outside(e.name, 40) })
    case 'mac':
      return t('conexiones.diceMac')
    case 'macApp':
      return t('conexiones.diceAppMac', { name: outside(e.name, 40) })
    default:
      return t('conexiones.diceSinCuenta')
  }
}

/** Una entrada que pide algo escrito (una llave, una carpeta, los datos de su propia app): su formulario privado. */
function EntrySetup({ entry, onStarted, onBack }: { entry: CatalogEntry; onStarted: (s: Service | undefined) => void; onBack: () => void }) {
  // Dónde se consigue lo que pide: una página del catálogo, abierta fuera con la misma regla que la de entrar.
  const help = signInUrl(entry.fields.find((f) => f.helpUrl)?.helpUrl ?? entry.docs)
  return (
    <div className="cx-setup rise">
      <Line label={<Named mark={connectionMark({ catalogId: entry.id, name: entry.name })}>{outside(entry.name, 40)}</Named>} detail={outside(entry.description || entry.summary, 200)} />
      <Faint>{howSentence(entry)}</Faint>
      {entry.oauthCallback ? (
        <Faint>
          {t('conexiones.retorno')} <code className="cx-code selectable">{entry.oauthCallback}</code>
        </Faint>
      ) : null}
      <PrivateForm
        onCancel={onBack}
        send={async (fields) => {
          const filled = catalogValues(entry, fields)
          if ('missing' in filled) throw new Problem(t('conexiones.falta', { label: outside(filled.missing, 90) }))
          onStarted(await api().post<Service>(`/api/mcp/catalog/${encodeURIComponent(entry.id)}`, filled))
        }}
      >
        {entry.fields.map((f, i) => (
          <Field key={f.key} name={f.key} label={f.optional ? t('conexiones.opcional', { label: outside(f.label, 160) }) : outside(f.label, 160)} secret={f.secret} value={f.default} focus={i === 0} />
        ))}
      </PrivateForm>
      {help ? (
        <button type="button" className="link" onClick={() => openExternal(help)}>
          {t('conexiones.dondeSeConsigue')}
        </button>
      ) : null}
    </div>
  )
}

/** Lo que el servidor ofrece conectar, una línea cada cosa. Elegir una que no pide nada escrito ya la conecta. */
function Catalog({ onStarted, onClose }: { onStarted: (s: Service | undefined) => void; onClose: () => void }) {
  const { data, failed, reload } = useLoad<CatalogEntry[]>('/api/mcp/catalog', ['mcp.updated'])
  const [filter, setFilter] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const act = useAct()

  const entry = picked ? data?.find((e) => e.id === picked) : undefined
  if (entry) return <EntrySetup entry={entry} onStarted={onStarted} onBack={() => setPicked(null)} />

  const choose = (e: CatalogEntry) => {
    if (!startsAtOnce(e)) return setPicked(e.id)
    setStarting(e.id)
    void act.run(async () => onStarted(await api().post<Service>(`/api/mcp/catalog/${encodeURIComponent(e.id)}`, { values: {} }))).then(() => setStarting(null))
  }
  const shown = data ? catalogChoices(data, filter) : []
  return (
    <div className="rise">
      {data ? (
        <>
          <input className="aj-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('conexiones.buscar')} aria-label={t('conexiones.buscar')} spellCheck={false} autoComplete="off" autoFocus />
          {shown.length ? (
            <ul className="cx-catalog">
              {shown.map((e) => (
                <li key={e.id}>
                  <button type="button" className="aj-line aj-go" disabled={act.busy} onClick={() => choose(e)}>
                    <span className="aj-line-what">
                      <span>
                        <Named mark={connectionMark({ catalogId: e.id, name: e.name })}>{outside(e.name, 40)}</Named>
                      </span>
                      <small>{outside(e.summary || e.description, 90)}</small>
                    </span>
                    <small className="aj-state" aria-live={starting === e.id ? 'polite' : undefined}>
                      {starting === e.id ? t('conexiones.conectando') : t(HOW_WORDS[entryHow(e)])}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <Faint>{t('conexiones.noEsta')}</Faint>
          )}
        </>
      ) : failed ? (
        <Unread failed={failed} onRetry={reload} />
      ) : (
        <Faint>{t('conexiones.unMomento')}</Faint>
      )}
      <Fail>{act.failed}</Fail>
      <div className="aj-form-do">
        <button type="button" className="btn quiet" onClick={onClose}>
          {t('conexiones.cancelar')}
        </button>
      </div>
    </div>
  )
}

/** Un servicio del que ella tiene la dirección (y su llave, si la pide). */
function ByAddress({ onStarted, onClose }: { onStarted: (s: Service | undefined) => void; onClose: () => void }) {
  return (
    <div className="cx-setup rise">
      <Faint>{t('conexiones.porDireccionDice')}</Faint>
      <PrivateForm
        onCancel={onClose}
        send={async (fields) => {
          const filled = byAddress(fields)
          if ('problem' in filled) throw new Problem(t(filled.problem))
          onStarted(await api().post<Service>('/api/mcp', filled.body))
        }}
      >
        <Field name="url" label={t('conexiones.direccion')} placeholder="https://" focus />
        <Field name="key" label={t('conexiones.llaveSiPide')} secret />
        <Field name="name" label={t('conexiones.nombreSiQuieres')} />
      </PrivateForm>
    </div>
  )
}

function Services() {
  const { data, failed, reload, change } = useList<Service[]>('/api/mcp', SERVICE_EVENTS)
  const act = useAct()
  const [adding, setAdding] = useState<'catalog' | 'address' | null>(null)
  /** A dónde llevaría entrar, dicho antes de abrir nada; y a dónde se le abrió el navegador, y por cuál servicio. */
  const [going, setGoing] = useState<(SignIn & { id: string }) | null>(null)
  const [opened, setOpened] = useState<{ id: string; host: string } | null>(null)
  const [unsafe, setUnsafe] = useState(false)

  /**
   * Lo que responde el servidor al empezar una conexión. Si hace falta que ella entre, trae la página del servicio,
   * y esa dirección la dicta el servicio: aquí no se abre nada. La línea dice primero a qué sitio iría («Se abrirá
   * X», y si no es el de la conexión ni el del catálogo, que no lo es) y es ella quien va, con su palabra. Solo una
   * página cifrada. La lista se pone al día cuando el servidor avisa de que ya está conectado.
   */
  const started = async (s: Service | undefined) => {
    setUnsafe(false)
    setGoing(null)
    setOpened(null)
    if (!s?.authUrl) return
    const known = data?.find((x) => x.id === s.id)
    const catalogId = s.catalogId ?? known?.catalogId
    // El catálogo dice en qué sitio entra cada entrada; si no se puede leer, solo cuenta la dirección de la conexión.
    const entry = catalogId
      ? await api()
          .get<CatalogEntry[]>('/api/mcp/catalog')
          .then(
            (list) => (Array.isArray(list) ? list.find((e) => e.id === catalogId) : undefined),
            () => undefined,
          )
      : undefined
    const plan = signInPlan(s.authUrl, [s.url ?? known?.url, entry?.url, entry?.domain])
    if (!plan) return setUnsafe(true)
    setGoing({ id: s.id, ...plan })
  }
  const go = () => {
    if (!going) return
    openExternal(going.url)
    setOpened({ id: going.id, host: going.host })
    setGoing(null)
  }
  const added = (s: Service | undefined) => {
    setAdding(null)
    void started(s)
    reload()
  }
  const run = (work: () => Promise<unknown>) => void act.run(() => change(work))
  const does = (s: Service, action: ServiceAction) => {
    if (action === 'pause' || action === 'resume') return run(() => api().patch(`/api/mcp/${encodeURIComponent(s.id)}`, { enabled: action === 'resume' }))
    // «Volver a entrar» y «Reintentar» son lo mismo para el servidor: conecta otra vez y, si hace falta entrar, da
    // una página nueva (la de antes caduca).
    run(async () => started(await api().post<Service>(`/api/mcp/${encodeURIComponent(s.id)}/connect`)))
  }

  return (
    <Section label={t('conexiones.apps')}>
      {data?.map((s) => {
        const line = serviceLine(s)
        const action = serviceAction(line.state, onMac)
        const toGo = line.state === 'signin' && going?.id === s.id ? going : null
        const detail = toGo ? (
          <span aria-live="polite">{toGo.foreign ? t('conexiones.seAbriraAjeno', { host: siteLabel(toGo.host), name: line.name }) : t('conexiones.seAbrira', { host: siteLabel(toGo.host) })}</span>
        ) : line.state === 'signin' && opened?.id === s.id ? (
            <span aria-live="polite">{t('conexiones.abierto', { host: siteLabel(opened.host) })}</span>
          ) : line.says ? (
            <>
              {line.words}
              <br />
              {t('conexiones.dice', { text: line.says })}
            </>
          ) : (
            line.words
          )
        return (
          <Line key={s.id} label={<Named mark={connectionMark({ catalogId: s.catalogId, url: s.url, name: s.name })}>{line.name}</Named>} detail={detail}>
            {action || onMac ? (
              <>
                {toGo ? (
                  <Word disabled={act.busy} onClick={go}>
                    {t('conexiones.ir')}
                  </Word>
                ) : action ? (
                  <Word disabled={act.busy} onClick={() => does(s, action)}>
                    {t(ACTION[action])}
                  </Word>
                ) : null}
                {/* Solo deja de verse cuando el servidor lo ha quitado y la lista se ha vuelto a leer. */}
                {onMac ? <Remove busy={act.busy} onRemove={() => run(() => api().del(`/api/mcp/${encodeURIComponent(s.id)}`))} /> : null}
              </>
            ) : undefined}
          </Line>
        )
      })}
      {data && !data.length ? <Faint>{t('conexiones.sinApps')}</Faint> : null}
      {failed ? <Unread failed={failed} onRetry={reload} /> : !data ? <Faint>{t('conexiones.unMomento')}</Faint> : null}
      <Fail>{act.failed || (unsafe ? t('conexiones.paginaInsegura') : '')}</Fail>
      {!onMac ? (
        <Faint>{t('conexiones.desdeLaMac')}</Faint>
      ) : (
        <div
          className="cx-add"
          // Esc cierra primero lo que se abrió aquí; la hoja, después.
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !adding) return
            e.preventDefault()
            e.stopPropagation()
            setAdding(null)
          }}
        >
          {adding === 'catalog' ? (
            <Catalog onStarted={added} onClose={() => setAdding(null)} />
          ) : adding === 'address' ? (
            <ByAddress onStarted={added} onClose={() => setAdding(null)} />
          ) : (
            <div className="aj-form-do">
              <button type="button" className="btn" onClick={() => setAdding('catalog')}>
                {t('conexiones.conectarAlgo')}
              </button>
              <button type="button" className="btn" onClick={() => setAdding('address')}>
                {t('conexiones.anadirPorDireccion')}
              </button>
            </div>
          )}
        </div>
      )}
    </Section>
  )
}

// ── 2. Lo que he instalado ──

function Installed() {
  const { data, failed, reload, change } = useList<Plugin[]>('/api/plugins', ['plugins.updated'])
  // Los que trae Faro y quitó: volver a ponerlos es de la Mac, como quitarlos.
  const gone = useList<RecoverablePlugin[]>(RECOVERABLE_PLUGINS, ['plugins.updated'])
  const act = useAct()
  const run = (work: () => Promise<unknown>) => void act.run(() => change(work).then(gone.reload))
  const back = onMac ? (gone.data ?? []) : []
  // Sin nada instalado no hay nada que decir: el grupo aparece cuando Faro se instala algo.
  if (!data?.length && !back.length && !failed && !act.failed) return null
  return (
    <Section label={t('conexiones.instalado')}>
      {data?.map((p) => {
        const words = pluginWords(p)
        const path = `/api/plugins/${encodeURIComponent(p.slug)}`
        return (
          <Line key={p.slug} label={<Named mark={pluginMark(p.name, p.slug)}>{words.name}</Named>} detail={words.what || undefined}>
            <Word disabled={act.busy} onClick={() => run(() => api().patch(path, { enabled: !p.enabled }))}>
              {t(p.enabled ? 'conexiones.pausar' : 'conexiones.reanudar')}
            </Word>
            {onMac ? <Remove busy={act.busy} onRemove={() => run(() => api().del(path))} /> : null}
          </Line>
        )
      })}
      {back.map((p) => {
        const words = recoverableWords(p)
        return (
          <Line key={`recuperable-${p.slug}`} label={<Named mark={pluginMark(p.name, p.slug)}>{words.name}</Named>} detail={words.what}>
            <Word disabled={act.busy} onClick={() => run(() => api().post(restorePath(p.slug)))}>
              {t('conexiones.recuperar')}
            </Word>
          </Line>
        )
      })}
      {failed ? <Unread failed={failed} onRetry={reload} /> : null}
      <Fail>{act.failed}</Fail>
    </Section>
  )
}

// ── 3. Tu calendario de la Mac ──

function MacCalendar() {
  const { data, failed, reload, change } = useList<{ apple?: AppleCalendar }>(CALENDAR_STATE)
  const act = useAct()
  const [asking, setAsking] = useState(false)
  // Un servidor que no cuenta nada del calendario de la Mac es uno que no tiene ninguno que mirar.
  const apple = data ? (data.apple ?? { enabled: false, permission: 'unavailable' }) : undefined
  const words = apple ? calendarWords(apple, onMac) : undefined
  const say = asking ? t('conexiones.calEsperando') : words?.line
  /** Encenderlo es lo que hace que macOS pregunte; la respuesta puede tardar lo que ella tarde en contestar. */
  const connect = () => {
    setAsking(true)
    void act
      .run(() =>
        change(async () => {
          const now = await api().post<AppleCalendar>('/api/calendar/connect')
          // Su «sí» vale también para cuando no está delante (el resumen de la mañana), una vez que macOS lo permite.
          if (calendarOn(now)) await api().post('/api/today/calendar')
        }),
      )
      .then(() => setAsking(false))
  }
  const disconnect = () => void act.run(() => change(() => api().post('/api/calendar/disconnect')))
  return (
    <Section label={t('conexiones.calendarioMac')}>
      {words ? (
        <Line label={t('conexiones.calLinea')} detail={say ? <span aria-live="polite">{say}</span> : undefined}>
          {words.retry ? (
            <Word disabled={act.busy} onClick={connect}>
              {t('conexiones.reintentar')}
            </Word>
          ) : null}
          <Switch label={t('conexiones.calLinea')} on={words.on} disabled={act.busy || !words.can} onChange={(on) => (on ? connect() : disconnect())} />
        </Line>
      ) : failed ? (
        <Unread failed={failed} onRetry={reload} />
      ) : (
        <Faint>{t('conexiones.unMomento')}</Faint>
      )}
      <Fail>{act.failed}</Fail>
    </Section>
  )
}

// ── 4. Qué puedo usar ──

function Capabilities() {
  const { data, failed, reload, change } = useList<Capability[]>('/api/capabilities')
  const act = useAct()
  return (
    <Section label={t('conexiones.quePuedoUsar')}>
      {data ? (
        data.map((c) => {
          const name = capabilityName(c)
          return (
            <Line key={c.group} label={name}>
              {/* Apagar se puede desde cualquier sitio; volver a encender amplía lo que puedo hacer y el servidor solo se lo acepta a la Mac. */}
              <Switch label={name} on={!!c.enabled} disabled={act.busy || (!onMac && !c.enabled)} onChange={(on) => void act.run(() => change(() => api().patch('/api/capabilities', { group: c.group, enabled: on })))} />
            </Line>
          )
        })
      ) : failed ? (
        <Unread failed={failed} onRetry={reload} />
      ) : (
        <Faint>{t('conexiones.unMomento')}</Faint>
      )}
      {!onMac && data?.some((c) => !c.enabled) ? <Faint>{t('conexiones.encenderEnLaMac')}</Faint> : null}
      <Fail>{act.failed}</Fail>
    </Section>
  )
}

// ── En Ajustes ──

/** La línea de fuera: «Calendario y 2 servicios». */
/** How the connections stand, in one line, for the first page of Ajustes. */
export function useConexionesLine(): string {
  const services = useLoad<Service[]>('/api/mcp', SERVICE_EVENTS)
  const calendar = useLoad<{ apple?: AppleCalendar }>(CALENDAR_STATE)
  return connectionsLine(calendar.data ? calendarOn(calendar.data.apple) : undefined, services.data)
}

/** El nivel: los cuatro grupos, en su orden. */
export function Conexiones() {
  return (
    <>
      <p className="aj-lead">{t('conexiones.lead')}</p>
      <Services />
      <Installed />
      <MacCalendar />
      <Capabilities />
    </>
  )
}
