import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { haptic, platform } from '../api/platform.ts'
import { api, bump, useStore } from '../api/store.ts'
import { setThemePref, THEME_OPTIONS, useThemePref } from '../api/theme.ts'
import { healthHeading, reconcileHealthOverrides, splitHealthNotices, type HealthPart } from '../api/today.ts'
import { exportEverything, eraseEverything, shareExport, type ExportFile, removeRule, saveSetting, setAutonomy, setPaused, useAct, useLoad } from '../ajustes/acts.ts'
import { Cofre } from '../ajustes/Cofre.tsx'
import { Concedido, useGranted, type Granted } from '../ajustes/Concedido.tsx'
import { Dossier } from '../ajustes/Dossier.tsx'
import { Dictado, useLocalDictation, type Dictation } from '../ajustes/Dictado.tsx'
import { aloneTodayLine, preferenceKind, readAloneToday } from '../ajustes/concedido.ts'
import { Iniciativa, MacAcceso, useMacAfar } from '../ajustes/Mac.tsx'
import { Conexiones, useConexionesLine } from '../ajustes/Conexiones.tsx'
import { Devices, PairCode, ThisConnection } from '../ajustes/Iphone.tsx'
import { clip, erasePhraseTyped, isLive, macEntryWords, modelLine, ruleSentence, updateWords, type Rule, type VaultItem } from '../ajustes/logic.ts'
import { Modelo } from '../ajustes/Modelo.tsx'
import { Entry, Fail, Faint, Line, Remove, Section, Switch, TextLine, Word, Words } from '../ajustes/parts.tsx'
import { useMacUpdate } from '../api/updates.ts'
import { SettingArt } from '../art/SettingArt.tsx'
import { holdInertOutside } from '../components/inert.ts'
import { list } from '../fmt.ts'
import { followServerLanguage, LANG_NAME, t } from '../i18n/index.ts'
import { tr } from '../i18n/rich.ts'
import { Icon } from '../ui/Icon.tsx'
import { Trouble } from '../ui/Trouble.tsx'
import '../styles/ajustes.css'

/*
 * Ajustes: a short first page and one page for each thing. The first page is a list she can read at a glance:
 * each entry has its small drawing, a plain name and how it stands right now («Marta · Madrid», «Por mi cuenta»,
 * «2 contraseñas»); a tap opens that one thing alone. What is not working is said on top, with the button that
 * fixes it. Nothing is edited on the first page, so there is no long sheet to scroll looking for a switch.
 *
 * It is small on purpose: what has a good default or Faro can decide is not here, and almost everything else can be
 * asked for by talking.
 */

export type Level = 'root' | 'tu' | 'trabajo' | 'reglas' | 'modelo' | 'conexiones' | 'iphone' | 'emparejar' | 'cofre' | 'mac' | 'datos'
/** Where «back» goes from each page: the first page, except from pairing a phone, which lives inside «Tu iPhone o iPad». */
const PARENT: Partial<Record<Level, Level>> = { emparejar: 'iphone' }

// ── 1. Tú ──

function Tu() {
  const settings = useStore((s) => s.settings ?? {})
  const theme = useThemePref()
  const { busy, failed, run } = useAct()
  const language = settings.language === 'es' || settings.language === 'en' ? (settings.language as 'es' | 'en') : 'auto'
  return (
    <Section label={t('ajustes.tu')} bare>
      <TextLine label={t('ajustes.nombre')} value={String(settings.userName ?? '')} maxLength={60} placeholder={t('ajustes.comoTeLlamo')} onSave={(v) => void run(() => saveSetting({ userName: v }))} />
      <TextLine label={t('ajustes.ciudad')} value={String(settings.userCity ?? '')} maxLength={80} placeholder={t('ajustes.dondeVives')} onSave={(v) => void run(() => saveSetting({ userCity: v }))} />
      <Line label={t('ajustes.idioma')}>
        <Words
          label={t('ajustes.idioma')}
          value={language}
          disabled={busy}
          options={[
            { value: 'auto', label: t('ajustes.automatico') },
            { value: 'es', label: LANG_NAME.es },
            { value: 'en', label: LANG_NAME.en },
          ]}
          // Si el idioma que resulta no es el de la pantalla, la página se recarga en él (i18n/index.ts).
          onChange={(v) => void run(async () => followServerLanguage(await saveSetting({ language: v })))}
        />
      </Line>
      <Line label={t('ajustes.apariencia')}>
        <Words label={t('ajustes.apariencia')} value={theme} options={THEME_OPTIONS} onChange={setThemePref} />
      </Line>
      <Fail>{failed}</Fail>
      <Dossier />
    </Section>
  )
}

// ── 2. Cómo trabaja Faro ──

function Trabajo({ dictation, older }: { dictation: Dictation; older: Dictation }) {
  const settings = useStore((s) => s.settings ?? {})
  const mode: 'auto' | 'ask' = settings.autonomy === 'ask' ? 'ask' : 'auto'
  const level = ['pocos', 'normal', 'muchos'].includes(settings.notificationsLevel) ? (settings.notificationsLevel as 'pocos' | 'normal' | 'muchos') : 'normal'
  const { busy, failed, run } = useAct()
  const modes: { value: 'auto' | 'ask'; label: string }[] = [
    { value: 'auto', label: t('ajustes.modoAuto') },
    { value: 'ask', label: t('ajustes.modoPregunta') },
  ]
  return (
    <Section label={t('ajustes.comoTrabaja')} bare>
      <div className="aj-modes" role="radiogroup" aria-label={t('ajustes.comoTrabaja')}>
        {modes.map((m) => (
          <button key={m.value} type="button" role="radio" aria-checked={mode === m.value} className="aj-mode" disabled={busy} onClick={() => mode !== m.value && void run(() => setAutonomy(m.value))}>
            <span className="aj-dot" />
            <span>{m.label}</span>
          </button>
        ))}
      </div>
      <Line label={t('ajustes.enPausa')} detail={settings.paused ? t('ajustes.enPausaAhora') : undefined}>
        <Switch label={t('ajustes.enPausa')} on={!!settings.paused} disabled={busy} onChange={(on) => void run(() => setPaused(on))} />
      </Line>
      <Line label={t('ajustes.contestarHablando')} detail={t('ajustes.contestarHablandoQue')}>
        <Switch label={t('ajustes.contestarHablando')} on={settings.voiceAutoSpeak === true} disabled={busy} onChange={(on) => void run(() => saveSetting({ voiceAutoSpeak: on }))} />
      </Line>
      <Dictado dictation={dictation} model="parakeet" />
      <Dictado dictation={older} model="sensevoice" />
      <Line label={t('ajustes.idiomaDictado')} detail={t('ajustes.idiomaDictadoQue')}>
        <Words
          label={t('ajustes.idiomaDictado')}
          value={settings.dictationLanguage === 'es' || settings.dictationLanguage === 'en' ? settings.dictationLanguage : 'auto'}
          disabled={busy}
          options={[
            { value: 'auto', label: t('ajustes.automatico') },
            { value: 'es', label: LANG_NAME.es },
            { value: 'en', label: LANG_NAME.en },
          ]}
          onChange={(v) => void run(() => saveSetting({ dictationLanguage: v }))}
        />
      </Line>
      <Line label={t('ajustes.avisos')}>
        <Words
          label={t('ajustes.avisos')}
          value={level}
          disabled={busy}
          options={[
            { value: 'pocos', label: t('ajustes.pocos') },
            { value: 'normal', label: t('ajustes.normal') },
            { value: 'muchos', label: t('ajustes.muchos') },
          ]}
          onChange={(v) => void run(() => saveSetting({ notificationsLevel: v }))}
        />
      </Line>
      <Iniciativa />
      <Fail>{failed}</Fail>
    </Section>
  )
}

// ── 3. Cómo lo quieres ──

interface Preference {
  id: string
  text: string
  /** `show_first` (enseñárselo antes), `no_ask` (sin preguntarle) o una nota de cómo lo quiere. */
  kind?: string
}

/** What she asked of Faro for good: read once for the first page's line and for its own page. */
function useWishes() {
  const prefs = useLoad<Preference[]>('/api/preferences')
  const rules = useLoad<Rule[]>('/api/rules', ['rule.updated'])
  // Lo demás que concedió y puede quitar: permisos entre agentes, lo que hago con horario, sus otros agentes.
  const granted = useGranted()
  const live = (rules.data ?? []).filter((r) => isLive(r))
  return { prefs, rules, granted, live, count: (prefs.data?.length ?? 0) + live.length + granted.rows.length, failed: prefs.failed || rules.failed }
}
type Wishes = ReturnType<typeof useWishes> & { granted: Granted }

function ComoLoQuieres({ wishes }: { wishes: Wishes }) {
  const { prefs, rules, granted, live } = wishes
  const agents = useStore((s) => s.agents)
  const { busy, failed, run } = useAct()
  const trouble = failed || wishes.failed
  // What it did by itself today and what it cost, read again when what it does by itself changes.
  const rhythm = useLoad<unknown>('/api/rhythm', ['task.updated', 'check.updated', 'notification'])
  const today = aloneTodayLine(readAloneToday(rhythm.data))
  return (
    <Section label={t('ajustes.reglasYRutinas')} bare>
      <p className="aj-lead">{t('ajustes.reglasQueSon')}</p>
      {today ? <Line label={today.line} detail={today.detail} /> : null}
      {!wishes.count && !trouble ? <Faint>{t('ajustes.reglasNada')}</Faint> : null}
      {(prefs.data ?? []).map((p) => (
        <Line key={p.id} label={<span className="selectable">{p.text}</span>} detail={preferenceKind(p) || undefined}>
          <Remove busy={busy} onRemove={() => void run(() => api().del(`/api/preferences/${p.id}`)).then(prefs.reload)} />
        </Line>
      ))}
      {live.map((r) => (
        <Line key={r.id} label={ruleSentence(r, agents)}>
          <Remove busy={busy} onRemove={() => void run(() => removeRule(r)).then(rules.reload)} />
        </Line>
      ))}
      <Concedido granted={granted} />
      <Fail>{trouble}</Fail>
    </Section>
  )
}

// ── 6. Contraseñas y tarjetas (la línea de fuera) ──

function cofreLine(items: VaultItem[] | undefined): string {
  if (!items) return t('ajustes.cofreVer')
  const logins = items.filter((i) => i.kind === 'login').length
  const cards = items.filter((i) => i.kind === 'card').length
  const parts = [logins ? t('ajustes.nContrasenas', { n: logins }) : '', cards ? t('ajustes.nTarjetas', { n: cards }) : ''].filter(Boolean)
  return parts.length ? list(parts) : t('ajustes.cofreNada')
}

// ── 7. Esta Mac ──

function MacState() {
  const bridge = window.faroDesktop
  const updates = bridge?.updates
  const [login, setLogin] = useState<boolean | null>(null)
  const update = useMacUpdate(true)
  const { busy, failed, run } = useAct()

  // El acceso a la Mac (lo que falta y lo que lo arregla) y la pantalla bloqueada están en ajustes/Mac.tsx.
  useEffect(() => {
    let alive = true
    void bridge
      ?.getLoginItem?.()
      .then((on) => alive && setLogin(!!on))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  const u = updateWords(update)
  const notes = update?.status === 'available' && update.available?.notes ? clip(update.available.notes, 180) : ''
  const canRollback = !!update?.previous && !!updates?.rollback && update.status !== 'downloading' && update.status !== 'verifying' && update.status !== 'restarting'
  return (
    <>
      {login !== null && bridge?.setLoginItem ? (
        <Line label={t('ajustes.abrirAlEncender')}>
          <Switch label={t('ajustes.abrirAlEncender')} on={login} disabled={busy} onChange={(on) => void run(async () => setLogin(!!(await bridge.setLoginItem(on))))} />
        </Line>
      ) : null}
      {update && u.line ? (
        <Line label={<span aria-live="polite">{u.line}</span>} detail={notes || undefined}>
          {u.action === 'install' ? (
            <Word disabled={busy} onClick={() => void run(() => updates!.install())}>
              {t('ajustes.actualizar')}
            </Word>
          ) : u.action === 'check' ? (
            <Word disabled={busy} onClick={() => void run(() => updates!.check())}>
              {update.status === 'error' ? t('ajustes.reintentar') : t('ajustes.buscar')}
            </Word>
          ) : null}
        </Line>
      ) : null}
      {canRollback ? (
        <Line label={t('ajustes.versionAnterior', { version: update!.previous!.version })}>
          <Remove label={t('ajustes.volverAnterior')} yes={t('ajustes.siVolver')} busy={busy} onRemove={() => void run(() => updates!.rollback!())} />
        </Line>
      ) : null}
      <Fail>{failed}</Fail>
    </>
  )
}

/** This Mac's page: what Faro may do on it, opening at login, updates. Away from the Mac, how the Mac stands. */
function EstaMac({ afar }: { afar: string }) {
  return (
    <Section label={t(platform === 'desktop' ? 'ajustes.estaMac' : 'ajustes.tuMac')} bare>
      {platform === 'desktop' ? (
        <>
          <MacAcceso>
            <MacState />
          </MacAcceso>
        </>
      ) : (
        <Faint>{afar || t('ajustes.todoFunciona')}</Faint>
      )}
    </Section>
  )
}

// ── 8. Tus datos ──

function Datos() {
  const [erasing, setErasing] = useState(false)
  const [typed, setTyped] = useState('')
  const exporting = useAct()
  // On the iPhone the copy waits here for her tap on «Compartir» (the share sheet opens only right after a tap).
  const [copy, setCopy] = useState<ExportFile>()
  const erase = useAct()
  const phrase = t('ajustes.fraseBorrar')
  return (
    <Section label={t('ajustes.tusDatos')} bare>
      <Line label={t('ajustes.exportarQue')}>
        {copy ? (
          <Word disabled={exporting.busy} onClick={() => void exporting.run(() => shareExport(copy))}>
            {t('ajustes.compartirCopia')}
          </Word>
        ) : (
          <Word disabled={exporting.busy} onClick={() => void exporting.run(async () => setCopy(await exportEverything()))}>
            {t('ajustes.exportar')}
          </Word>
        )}
      </Line>
      {copy && !exporting.failed && <Faint>{t('ajustes.copiaLista')}</Faint>}
      <Fail>{exporting.failed}</Fail>
      {erasing ? (
        <form
          className="aj-erase rise"
          onSubmit={(e) => {
            e.preventDefault()
            if (!erasePhraseTyped(typed)) return
            // Tras borrar no queda nada de lo que hay en pantalla: se empieza de nuevo.
            void erase.run(() => eraseEverything(typed.trim())).then((ok) => ok && location.reload())
          }}
        >
          <p>{t('ajustes.borrarQue')}</p>
          <label>
            <span>{tr('ajustes.escribeFrase', { frase: phrase }, { b: (s) => <b>{s}</b> })}</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label={t('ajustes.fraseLabel')} />
          </label>
          <div className="aj-form-do">
            <button type="submit" className="btn warn" disabled={!erasePhraseTyped(typed) || erase.busy}>
              {t('ajustes.borrarTodo')}
            </button>
            <button
              type="button"
              className="btn quiet"
              onClick={() => {
                setErasing(false)
                setTyped('')
                erase.clear()
              }}
            >
              {t('ajustes.cancelar')}
            </button>
          </div>
          <Fail>{erase.failed}</Fail>
        </form>
      ) : (
        <Line label={t('ajustes.borrarTodo')}>
          <Word onClick={() => setErasing(true)}>{t('ajustes.borrar')}</Word>
        </Line>
      )}
    </Section>
  )
}

// ── La hoja ──

/** `start`: the level it opens on, when something outside sent her to one place of it («Con qué pienso», «Conexiones», «Esta Mac»). */
export function Ajustes({ onClose, start = 'root', jump = 0 }: { onClose: () => void; start?: Level; jump?: number }) {
  const [level, setLevel] = useState<Level>(start)
  const lastJump = useRef(jump)
  useEffect(() => {
    if (lastJump.current === jump) return
    lastJump.current = jump
    setLevel(start)
  }, [jump, start])
  const layer = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const rootScroll = useRef(0)
  /** Las secciones llegan una tras otra solo al abrir la hoja; al volver de un nivel, de una vez. */
  const [returned, setReturned] = useState(false)
  const main = useStore((s) => s.agents.find((a) => a.role === 'main'))
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings ?? {})
  const vault = useLoad<VaultItem[]>('/api/vault', ['vault.updated'])
  const devices = useLoad<{ name: string; revoked?: boolean }[]>(platform === 'desktop' || platform === 'linux' ? '/api/devices' : null, ['devices.updated'])
  const health = useLoad<{ failing?: HealthPart[] }>('/api/health/parts')
  const [asideOverrides, setAsideOverrides] = useState<Record<string, boolean>>({})
  const [showHidden, setShowHidden] = useState(false)
  const inFlightIds = useRef<Record<string, number>>({})
  const latestTokens = useRef<Record<string, number>>({})
  const tokenSeq = useRef(0)
  useEffect(() => {
    const parts = health.data?.failing ?? []
    setAsideOverrides((prev) => reconcileHealthOverrides(prev, parts, inFlightIds.current))
  }, [health.data])
  const failing = health.data?.failing ?? []
  const { visible: visibleFailing, hidden: hiddenFailing } = splitHealthNotices(failing, asideOverrides)
  const setAside = (id: string, aside: boolean) => {
    const token = ++tokenSeq.current
    latestTokens.current[id] = token
    inFlightIds.current[id] = (inFlightIds.current[id] ?? 0) + 1
    setAsideOverrides((prev) => ({ ...prev, [id]: aside }))
    void haptic('light')
    void api()
      .post<{ ok?: boolean }>('/api/health/aside', aside ? { id } : { id, aside: false })
      .then((res) => {
        inFlightIds.current[id] = Math.max(0, (inFlightIds.current[id] ?? 1) - 1)
        if (res?.ok === false && latestTokens.current[id] === token) {
          setAsideOverrides((prev) => {
            const next = { ...prev }
            delete next[id]
            return next
          })
          return
        }
        bump('health')
        health.reload()
      })
      .catch(() => {
        inFlightIds.current[id] = Math.max(0, (inFlightIds.current[id] ?? 1) - 1)
        if (latestTokens.current[id] === token) {
          setAsideOverrides((prev) => {
            const next = { ...prev }
            delete next[id]
            return next
          })
        }
      })
  }
  const putAside = (id: string) => setAside(id, true)
  const restoreAside = (id: string) => setAside(id, false)
  // Fuera de la Mac: cómo está la Mac, en una línea (lo que el tablero de estado ya dice del acceso no se repite).
  const afar = useMacAfar(failing.some((p) => p.id === 'mac'))
  const macUpdate = useMacUpdate()
  const wishes = useWishes()
  // Read here, with the first page: by the time «Cómo trabajo» is drawn its line is whole, and no line moves.
  const dictation = useLocalDictation('parakeet')
  const older = useLocalDictation('sensevoice')
  const connections = useConexionesLine()
  const phones = (devices.data ?? []).filter((d) => !d.revoked)

  // Mientras está abierta, lo de fuera no se toca ni se alcanza con el tabulador; al cerrarla, el foco vuelve a donde estaba.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const release = holdInertOutside(layer.current!)
    sheet.current?.focus({ preventScroll: true })
    return () => {
      release()
      before?.focus?.({ preventScroll: true })
    }
  }, [])

  const go = (next: Level) => {
    if (level === 'root') rootScroll.current = scroller.current?.scrollTop ?? 0
    else setReturned(true)
    setLevel(next)
  }
  // Al volver al primer nivel, la hoja queda donde ella la dejó; al entrar a otro, arriba.
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = level === 'root' ? rootScroll.current : 0
    sheet.current?.focus({ preventScroll: true })
  }, [level])

  // Esc: de un segundo nivel se vuelve; del primero, se cierra.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      if (level === 'root') onClose()
      else go(PARENT[level] ?? 'root')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [level, onClose])

  const titles: Record<Level, string> = {
    root: t('ajustes.titulo'),
    tu: t('ajustes.tu'),
    trabajo: t('ajustes.comoTrabaja'),
    reglas: t('ajustes.reglasYRutinas'),
    modelo: t('ajustes.conQuePiensa'),
    conexiones: t('conexiones.titulo'),
    iphone: t(platform === 'mobile' ? 'ajustes.estaConexion' : 'ajustes.tuIphone'),
    emparejar: t('ajustes.conectarIphone'),
    cofre: t('ajustes.contrasenasYTarjetas'),
    mac: t(platform === 'desktop' ? 'ajustes.estaMac' : 'ajustes.tuMac'),
    datos: t('ajustes.tusDatos'),
  }
  const title = titles[level]
  const me = [String(settings.userName ?? '').trim(), String(settings.userCity ?? '').trim()].filter(Boolean)
  const macFails = failing.some((p) => p.id === 'mac')
  return (
    <div ref={layer} className="aj-layer" data-modal="" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={sheet} className="aj-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <header className="aj-head">
          {level === 'root' ? (
            <span className="aj-head-side" />
          ) : (
            <button type="button" className="corner" aria-label={t('ajustes.volver')} onClick={() => go(PARENT[level] ?? 'root')}>
              <Icon name="back" size={18} />
            </button>
          )}
          <h1 className="aj-title">{title}</h1>
          <button type="button" className="corner" aria-label={t('ajustes.cerrar')} onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </header>
        <div ref={scroller} className="aj-scroll">
          <div key={level} className={`aj-column ${level === 'root' && !returned ? 'rise-in' : 'aj-deeper'}`}>
            {level === 'root' ? (
              <>
                {(visibleFailing.length > 0 || hiddenFailing.length > 0) ? (
                  <section className="aj-section" aria-label={t('ajustes.estado')}>
                    {visibleFailing.length > 0 && (
                      <>
                        <h2 className="aj-label">{t(healthHeading(visibleFailing))}</h2>
                        <ul className="health">
                          {visibleFailing.map((p) => (
                            <Trouble key={p.id} part={p} onAside={() => putAside(p.id)} asideLabel={t('ajustes.quitar')} />
                          ))}
                        </ul>
                      </>
                    )}
                    {hiddenFailing.length > 0 && (
                      <div className={`aj-hidden-wrap${showHidden ? ' open' : ''}`}>
                        <button type="button" className="aj-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
                          <span>{showHidden ? t('ajustes.ocultarAvisos') : t('ajustes.avisosOcultos', { n: hiddenFailing.length })}</span>
                          <Icon name="chevron" size={12} className="chev" />
                        </button>
                        {showHidden && (
                          <ul className="health aj-health-hidden">
                            {hiddenFailing.map((p) => (
                              <Trouble key={p.id} part={p} onAside={() => restoreAside(p.id)} asideLabel={t('ajustes.mostrarDeNuevo')} />
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </section>
                ) : null}
                <nav className="aj-entries" aria-label={t('ajustes.titulo')}>
                  <Entry art={<SettingArt name="tu" />} title={t('ajustes.tu')} state={me.length ? me.join(' · ') : t('ajustes.tuQue')} onClick={() => go('tu')} />
                  <Entry
                    art={<SettingArt name="trabajo" />}
                    title={t('ajustes.comoTrabaja')}
                    state={settings.paused ? t('ajustes.enPausa') : t(settings.autonomy === 'ask' ? 'ajustes.resumenPregunta' : 'ajustes.resumenAuto')}
                    onClick={() => go('trabajo')}
                  />
                  <Entry art={<SettingArt name="reglas" />} title={t('ajustes.reglasYRutinas')} state={wishes.count ? t('ajustes.nReglas', { n: wishes.count }) : t('ajustes.reglasNinguna')} onClick={() => go('reglas')} />
                  <Entry art={<SettingArt name="modelo" />} title={t('ajustes.conQuePiensa')} state={modelLine(main, providers)} onClick={() => go('modelo')} />
                  <Entry art={<SettingArt name="conexiones" />} title={t('conexiones.titulo')} state={connections} onClick={() => go('conexiones')} />
                  <Entry
                    art={<SettingArt name="iphone" />}
                    title={titles.iphone}
                    state={platform === 'mobile' ? t('ajustes.estaConexionQue') : phones.length ? list(phones.map((d) => d.name)) : t('ajustes.ningunIphone')}
                    onClick={() => go('iphone')}
                  />
                  <Entry art={<SettingArt name="cofre" />} title={t('ajustes.contrasenasYTarjetas')} state={cofreLine(vault.data)} onClick={() => go('cofre')} />
                  {platform === 'desktop' || afar ? (
                    <Entry art={<SettingArt name="mac" />} title={titles.mac} state={platform === 'desktop' ? macEntryWords(macFails, macUpdate) : afar} onClick={() => go('mac')} />
                  ) : null}
                  <Entry art={<SettingArt name="datos" />} title={t('ajustes.tusDatos')} state={t('ajustes.datosQue')} onClick={() => go('datos')} />
                </nav>
              </>
            ) : level === 'tu' ? (
              <Tu />
            ) : level === 'trabajo' ? (
              <Trabajo dictation={dictation} older={older} />
            ) : level === 'reglas' ? (
              <ComoLoQuieres wishes={wishes} />
            ) : level === 'modelo' ? (
              <Modelo />
            ) : level === 'conexiones' ? (
              <Conexiones />
            ) : level === 'iphone' ? (
              platform === 'mobile' ? (
                <Section label={titles.iphone} bare>
                  <ThisConnection />
                </Section>
              ) : (
                <Section label={titles.iphone} bare>
                  <Devices onPair={() => go('emparejar')} />
                </Section>
              )
            ) : level === 'emparejar' ? (
              <PairCode onPaired={() => go('iphone')} />
            ) : level === 'cofre' ? (
              <Cofre />
            ) : level === 'mac' ? (
              <EstaMac afar={afar} />
            ) : (
              <Datos />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
