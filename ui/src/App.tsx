import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useBoot } from './api/boot.ts'
import { setConversationBehind } from './api/front.ts'
import { loadAsks, pendingNow } from './api/asks.ts'
import { openExternal, platform, haptic } from './api/platform.ts'
import { setOpener, useNotices } from './api/notifications.ts'
import { useShell } from './api/shell.ts'
import { useStore } from './api/store.ts'
import { Lighthouse } from './art/Lighthouse.tsx'
import { PlaceArt } from './art/PlaceArt.tsx'
import { Waiting } from './ui/Waiting.tsx'
import { SkyMotionContext, ViewActiveContext, ViewPlaceContext, type SkyTravel } from './art/sky-motion.ts'
import { t } from './i18n/index.ts'
import { Icon } from './ui/Icon.tsx'
import { Safe } from './ui/Safe.tsx'
import { Notices } from './ui/Notices.tsx'
import { TopSlotsContext, type TopSlots } from './ui/TopSlots.tsx'
import { Bitacora } from './views/Bitacora.tsx'
import type { Level } from './views/Ajustes.tsx'
import { Faro } from './views/Faro.tsx'

const Ajustes = lazy(() => import('./views/Ajustes.tsx').then((m) => ({ default: m.Ajustes })))
const loadFinanzas = () => import('./views/Finanzas.tsx').then((m) => ({ default: m.Finanzas }))
const Finanzas = lazy(loadFinanzas)
const Pair = lazy(() => import('./views/Pair.tsx').then((m) => ({ default: m.Pair })))
const Welcome = lazy(() => import('./views/Welcome.tsx').then((m) => ({ default: m.Welcome })))

/*
 * Faro tiene tres lugares y un botón pequeño:
 *   Bitácora — lo primero al abrir: lo que te pregunta, lo que hizo, tu día.
 *   Faro     — hablar con él (y, desde ahí, con otro agente o en otra sesión).
 *   Finanzas — tu dinero, sin ruido.
 */
export type Place = 'bitacora' | 'faro' | 'finanzas'
const PLACES: Place[] = ['bitacora', 'faro', 'finanzas']

/**
 * The three places as buttons, by their words; the one you are in carries its small drawing beside it, on the bar of
 * the Mac and the iPad as on the phone's dock (shell.css sizes it for each).
 */
function Places({ place, onGo, waiting, working, dock = false }: { place: Place; onGo: (p: Place) => void; waiting: number; working: boolean; dock?: boolean }) {
  return (
    <>
      {PLACES.map((p) => {
        const active = place === p
        const label = t(`ui.${p}`)
        // What waits for her is counted on the Bitácora; that Faro is at work is a small light on its own place.
        const count = p === 'bitacora' && waiting > 0 && !active ? waiting : 0
        const busy = p === 'faro' && working && !active
        return (
          <button
            key={p}
            type="button"
            className="place"
            aria-current={active ? 'page' : undefined}
            aria-label={dock || count || busy ? [label, count ? t('ui.resumenPendientes', { n: count }) : '', busy ? t('ui.trabajando') : ''].filter(Boolean).join(' · ') : undefined}
            onClick={() => {
              void haptic(active ? 'soft' : 'selection')
              onGo(p)
            }}
          >
            <span className="place-mark">
              <PlaceArt place={p} size={24} active={active} />
              {busy && <span className="place-busy" aria-hidden="true" />}
            </span>
            <span className="place-label">{label}</span>
            {count > 0 && <span className="place-count" aria-hidden="true">{count}</span>}
          </button>
        )
      })}
    </>
  )
}

/** On the iPhone, a way out of a Mac that cannot be reached: the pairing screen, for another Mac (or this one again). */
function OtherMac({ onLeave }: { onLeave: () => void }) {
  return platform === 'mobile' ? (
    <button type="button" className="btn quiet" onClick={onLeave}>
      {t('ui.unirConOtraMac')}
    </button>
  ) : null
}

/**
 * The iPhone's private network needs her (its key expired, the device was removed or awaits approval, Faro was
 * installed again and its pairing came back from the Keychain): what to do, the sign-in Tailscale offers, and another
 * Mac. Retrying alone could only land here again. Once the node runs, the app goes on by itself (api/boot.ts).
 */
function TailnetNeeds({ status, onRetry, onLeave }: { status: { state?: string; authURL?: string } | null; onRetry: () => void; onLeave: () => void }) {
  const authURL = status?.authURL
  if (authURL)
    return (
      <Waiting line={t('bienvenida.etapaSesion')}>
        <button type="button" className="btn primary" onClick={() => openExternal(authURL)}>
          {t('bienvenida.iniciarSesion')}
        </button>
        <OtherMac onLeave={onLeave} />
      </Waiting>
    )
  if (status?.state === 'needsMachineAuth')
    return (
      <Waiting line={t('bienvenida.etapaAprobar')} onRetry={onRetry}>
        <p className="faint">{t('ui.apruebaEnTailscale')}</p>
        <OtherMac onLeave={onLeave} />
      </Waiting>
    )
  return (
    <Waiting line={t('ui.sinConexion')} onRetry={onRetry}>
      <OtherMac onLeave={onLeave} />
    </Waiting>
  )
}

/** How long «Faro conectándose…» / «Encendiendo el faro…» waits on the iPhone before offering a way out. */
const STALL_MS = 15_000
const MOBILE_PLACE_KEY = 'faro.mobile.place'

function readMobilePlace(): Place | null {
  if (platform !== 'mobile' || typeof sessionStorage === 'undefined') return null
  try {
    const v = sessionStorage.getItem(MOBILE_PLACE_KEY)
    return v === 'bitacora' || v === 'faro' || v === 'finanzas' ? v : null
  } catch {
    return null
  }
}

/** Solo al desarrollar en un navegador: a qué servidor de Faro se conecta esta pestaña. */
function DevConnect() {
  const [server, setServer] = useState(localStorage.getItem('faro.dev.server') ?? 'http://127.0.0.1:47821')
  const [token, setToken] = useState('')
  return (
    <Waiting line={t('ui.conectaEstaPestana')}>
      <form
        className="dev-form"
        onSubmit={(e) => {
          e.preventDefault()
          localStorage.setItem('faro.dev.server', server.trim())
          localStorage.setItem('faro.dev.token', token.trim())
          location.reload()
        }}
      >
        <input value={server} onChange={(e) => setServer(e.target.value)} aria-label={t('ui.servidor')} placeholder={t('ui.servidor')} spellCheck={false} />
        <input value={token} onChange={(e) => setToken(e.target.value)} aria-label={t('ui.token')} placeholder={t('ui.token')} type="password" autoComplete="off" />
        <button type="submit" className="btn primary" disabled={!server.trim() || !token.trim()}>
          {t('ui.conectar')}
        </button>
      </form>
    </Waiting>
  )
}

export function App() {
  const { phase, retry, tailnet, leave } = useBoot()
  const ready = useStore((s) => s.ready)
  const conn = useStore((s) => s.conn)
  const syncing = useStore((s) => s.syncing)
  const [resumedPlace] = useState<Place | null>(() => readMobilePlace())
  // On the iPhone, whenever the connection or post-wake chat sync is not confirmed and ready to send,
  // Keep the cached screen visible under the connection notice until fresh state arrives.
  const waitsForBase = platform === 'mobile' || platform === 'linux'
  const reconnecting = waitsForBase && ready && (phase === 'boot' || (phase === 'ready' && (conn !== 'online' || syncing)))
  // Still lighting up after a while on the iPhone: «Reintentar» and another Mac (Ajustes, where it is unpaired, is
  // out of reach until the Mac answers).
  const lighting = waitsForBase && (phase === 'boot' || (phase === 'ready' && (!ready || conn !== 'online' || syncing)))
  const [stalled, setStalled] = useState(false)
  useEffect(() => {
    setStalled(false)
    if (!lighting) return
    const timer = setTimeout(() => setStalled(true), STALL_MS)
    return () => clearTimeout(timer)
  }, [lighting, phase])
  const waiting = useStore((s) => s.approvals.length + s.asks.filter(pendingNow).length)
  const working = useStore((s) => Object.keys(s.running).length > 0)
  // The bar's two sides belong to the place in front (ui/TopSlots.tsx).
  const [contextSlot, setContextSlot] = useState<HTMLElement | null>(null)
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null)
  const slots = useMemo<TopSlots>(() => ({ context: contextSlot, tools: toolsSlot }), [contextSlot, toolsSlot])
  const [place, setPlaceState] = useState<Place>(() => resumedPlace ?? 'bitacora')
  const placeRef = useRef<Place>(place)
  const travelSeq = useRef(0)
  const [skyTravel, setSkyTravel] = useState<SkyTravel | null>(null)
  const [leaving, setLeaving] = useState<{ place: Place; seq: number } | null>(null)
  const leaveTimer = useRef<number | null>(null)
  const setPlace = useCallback((next: Place) => {
    const prev = placeRef.current
    if (next === prev) return
    placeRef.current = next
    const delta = PLACES.indexOf(next) - PLACES.indexOf(prev)
    const dir: -1 | 1 = delta >= 0 ? 1 : -1
    const span: 1 | 2 = Math.abs(delta) >= 2 ? 2 : 1
    const seq = ++travelSeq.current
    setSkyTravel({ seq, dir, span, target: next })
    setLeaving({ place: prev, seq })
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current)
    leaveTimer.current = window.setTimeout(() => {
      setLeaving((cur) => (cur?.seq === seq ? null : cur))
    }, 160)
    setPlaceState(next)
  }, [])
  useEffect(() => () => { if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current) }, [])
  const [settings, setSettings] = useState(false)
  const [settingsStart, setSettingsStart] = useState<Level>('root')
  const [settingsJump, setSettingsJump] = useState(0)
  const [welcomed, setWelcomed] = useState(false)
  const openSettingsAt = (level?: Level) => {
    setSettingsStart(level === 'modelo' || level === 'conexiones' || level === 'iphone' || level === 'cofre' || level === 'mac' ? level : 'root')
    setSettingsJump((n) => n + 1)
    setSettings(true)
  }
  // Lo que sube al deslizar no se cruza con las tres palabras: el velo de papel se cierra en cuanto algo pasa por debajo.
  const [scrolled, setScrolled] = useState(false)
  /**
   * Los tres lugares se quedan montados: cambiar de uno a otro es enseñar el que ya está, con lo que ya tiene y por
   * donde ella lo dejó, no volver a montarlo y a pedirlo todo (en el iPhone cada petición cruza la red privada, y el
   * cambio se notaba como una carga). El primero se monta al abrir; los otros dos, un momento después, ya listos
   * para cuando vaya.
   */
  const [mounted, setMounted] = useState<Place[]>(['bitacora'])
  // «Reintentar» on a place that broke draws it again (ui/Safe.tsx `reset`).
  const [retries, setRetries] = useState<Partial<Record<Place, number>>>({})
  const views = useRef<Partial<Record<Place, HTMLDivElement | null>>>({})
  const needsWelcome = useStore((s) => platform !== 'mobile' && (s.settings?.onboarding === 'started' || !s.providers.some((p) => p.configured && p.enabled)))

  useEffect(() => {
    if (ready) void loadAsks()
  }, [ready])
  useShell(place, setPlace, openSettingsAt)
  // Los avisos: qué está a la vista (para no repetirlo), y lo que llega mientras no mira.
  useNotices(place, settings)
  // Un aviso tocado, o una orden del menú de la Mac, lleva a uno de los tres lugares.
  useEffect(() => {
    // Un aviso tocado con Ajustes abierto: la hoja se cierra, o el cambio de lugar pasaría por debajo de ella.
    setOpener((p) => {
      setSettings(false)
      setPlace(p)
    })
    return () => setOpener(undefined)
  }, [])
  // Una tarjeta de pago sin tarjeta guardada o un aviso de actualización lleva a Ajustes, esté donde esté.
  useEffect(() => {
    const open = (e: Event) => {
      const level = (e as CustomEvent<{ level?: Level }>).detail?.level
      openSettingsAt(level)
    }
    const openPlace = (e: Event) => {
      const next = (e as CustomEvent<{ place?: Place }>).detail?.place
      if (next === 'bitacora' || next === 'faro' || next === 'finanzas') {
        setSettings(false)
        setPlace(next)
      }
    }
    window.addEventListener('faro:open-settings', open)
    window.addEventListener('faro:open-place', openPlace)
    return () => {
      window.removeEventListener('faro:open-settings', open)
      window.removeEventListener('faro:open-place', openPlace)
    }
  }, [])
  useEffect(() => {
    document.title = place === 'faro' ? 'Faro' : `${t(`ui.${place}`)} – Faro`
    setMounted((m) => (m.includes(place) ? m : [...m, place]))
    setScrolled((views.current[place]?.scrollTop ?? 0) > 10)
    if (platform === 'mobile' && typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.setItem(MOBILE_PLACE_KEY, place)
      } catch {}
    }
  }, [place])
  // What runs in the conversation only while she looks at it (the live view) stops when another place is in front.
  useEffect(() => setConversationBehind(place !== 'faro'), [place])
  useEffect(() => {
    if (!ready) return
    // Pre-mount Faro chat so switching from Bitácora is instant; keep Finanzas lazy until she opens it (defers bundle + /api/banking).
    const timer = setTimeout(() => {
      setMounted((m) => (m.includes('faro') ? m : [...m, 'faro']))
      void loadFinanzas().catch(() => undefined)
    }, 1800)
    return () => clearTimeout(timer)
  }, [ready])

  if (phase === 'dev') return <DevConnect />
  if (phase === 'tailnet') return <TailnetNeeds status={tailnet} onRetry={retry} onLeave={leave} />
  if (phase === 'failed')
    return (
      <Waiting line={t('ui.sinConexion')} onRetry={retry}>
        <OtherMac onLeave={leave} />
      </Waiting>
    )
  if (phase === 'unpaired')
    return (
      <Suspense fallback={<Waiting line={t('ui.conectando')} />}>
        <Safe fallback={<Waiting line={t('ui.algoNoFunciona')} onRetry={retry} />}>
          <Pair onPaired={retry} />
        </Safe>
      </Suspense>
    )
  if (!ready && resumedPlace)
    return (
      <Waiting line={t('ui.reconectando')} onRetry={stalled ? retry : undefined}>
        {stalled && <OtherMac onLeave={leave} />}
      </Waiting>
    )
  if (!ready || (phase === 'boot' && platform !== 'mobile'))
    return (
      <Waiting line={t('ui.conectando')} onRetry={stalled ? retry : undefined}>
        {stalled && <OtherMac onLeave={leave} />}
      </Waiting>
    )

  // La primera vez en la Mac: su nombre y con qué piensa Faro. El iPhone nunca pasa por aquí.
  if (needsWelcome && !welcomed)
    return (
      <Suspense fallback={<Waiting line={t('ui.conectando')} />}>
        <Safe fallback={<Waiting line={t('ui.algoNoFunciona')} onRetry={() => setWelcomed(true)} />}>
          <Welcome onDone={() => setWelcomed(true)} />
        </Safe>
      </Suspense>
    )

  return (
    <TopSlotsContext.Provider value={slots}>
      <div className={`app${platform === 'desktop' ? ' in-mac' : ''}`} data-place={place} data-scrolled={scrolled || undefined} data-reconnecting={reconnecting || undefined} inert={(reconnecting && settings) || undefined}>
        {/* One row: the place in front says what it shows at the left and keeps its tools at the right; the three
            places stay in the middle. What is left of the row is where the Mac's window is dragged from. */}
        <header className="top">
          <div className="top-side top-left">
            {platform === 'desktop' && <div className="top-drag top-lights" />}
            <div ref={setContextSlot} className="top-slot" inert={reconnecting || undefined} />
            <div className="top-drag" />
          </div>
          <nav className="places" data-place={place} aria-label={t('ui.lugares')}>
            <Places place={place} onGo={setPlace} waiting={waiting} working={working} />
          </nav>
          <div className="top-side top-right">
            <div className="top-drag" />
            <div ref={setToolsSlot} className="top-slot" inert={reconnecting || undefined} />
            <button type="button" className="corner" disabled={reconnecting} aria-label={t('ui.ajustes')} aria-expanded={settings} onClick={() => {
                void haptic('soft')
                setSettingsStart('root')
                setSettings(!settings)
              }}>
              <Icon name="gear" size={18} />
            </button>
          </div>
        </header>
        <SkyMotionContext.Provider value={skyTravel}>
          <main className="stage" inert={reconnecting || undefined} style={{ '--enter-dir': skyTravel?.dir ?? 1 } as CSSProperties}>
            {PLACES.filter((p) => p === place || mounted.includes(p)).map((p) => {
              const isActive = p === place
              const isLeaving = !isActive && leaving?.place === p
              const viewState = isActive ? 'active' : isLeaving ? 'leaving' : 'hidden'
              return (
                <div
                  key={p}
                  ref={(el) => {
                    views.current[p] = el
                  }}
                  className="view"
                  data-view-state={viewState}
                  inert={p !== place}
                  onScroll={(e) => p === place && setScrolled(e.currentTarget.scrollTop > 10)}
                >
                  <ViewPlaceContext.Provider value={p}>
                    <ViewActiveContext.Provider value={isActive && !reconnecting}>
                      {/* A place that breaks while it is drawn falls back alone: the others and the way to them stay. */}
                      <Safe reset={retries[p] ?? 0} fallback={<Waiting line={t('ui.algoNoFunciona')} onRetry={() => setRetries((r) => ({ ...r, [p]: (r[p] ?? 0) + 1 }))} />}>
                        {p === 'bitacora' && <Bitacora onTalk={() => setPlace('faro')} />}
                        {p === 'faro' && <Faro selected={isActive} reconnecting={reconnecting} />}
                        {p === 'finanzas' && (
                          <Suspense fallback={null}>
                            <Finanzas />
                          </Suspense>
                        )}
                      </Safe>
                    </ViewActiveContext.Provider>
                  </ViewPlaceContext.Provider>
                </div>
              )
            })}
          </main>
        </SkyMotionContext.Provider>
        <nav className="dock places" data-place={place} aria-label={t('ui.lugares')}>
          <Places place={place} onGo={setPlace} waiting={waiting} working={working} dock />
        </nav>
        {settings && (
          <Suspense fallback={null}>
            <Safe reset={settingsJump} fallback={null}>
              <Ajustes start={settingsStart} jump={settingsJump} onClose={() => setSettings(false)} />
            </Safe>
          </Suspense>
        )}
        <Safe fallback={null}>
          <Notices />
        </Safe>
      </div>
      {reconnecting && (
        <div className="reconnect-status">
          <div role="status"><Lighthouse size={28} working /><span>{t('ui.reconectando')}</span></div>
          {stalled && <div className="reconnect-actions">
            <button type="button" className="btn" onClick={retry}>{t('ui.reintentar')}</button>
            <OtherMac onLeave={leave} />
          </div>}
        </div>
      )}
    </TopSlotsContext.Provider>
  )
}
