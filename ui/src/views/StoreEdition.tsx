import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Waiting } from '../ui/Waiting.tsx'
import { FaroClient } from '../api/client.ts'
import { resolveConnection } from '../api/platform.ts'
import { detachClient } from '../api/store.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { t, type Key } from '../i18n/index.ts'
import { Pair } from './Pair.tsx'

type Access = { state: 'available' | 'community' | 'lifetime' | 'expired' } | { state: 'trial'; expiresAt: number }
type Action = 'trial' | 'lifetime' | 'restore'
const store = registerPlugin<{
  access(): Promise<Access>
  offers(): Promise<{ price: string }>
  purchase(args: { kind: 'trial' | 'lifetime'; price: string }): Promise<{ outcome: 'purchased' | 'pending' | 'cancelled' }>
  restore(): Promise<{ cancelled?: boolean; pending?: boolean }>
  addListener(event: 'accessChanged', listener: () => void): Promise<PluginListenerHandle>
}>('FaroStore')

const permitsUse = (access: Access | null) =>
  access?.state === 'community' || access?.state === 'lifetime' || access?.state === 'trial' && access.expiresAt > Date.now()

export function StoreEdition({ children }: { children: ReactNode }) {
  const [access, setAccess] = useState<Access | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [price, setPrice] = useState('')
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [base, setBase] = useState<'checking' | 'missing' | 'offline' | 'paired'>('checking')
  const [pairing, setPairing] = useState(false)
  const [feedback, setFeedback] = useState<Key | null>(null)
  const [busy, setBusy] = useState(false)
  const acting = useRef(false)
  const generation = useRef(0)
  const last = useRef<Access | null>(null)
  const refresh = useCallback(async () => {
    if (last.current?.state === 'trial' && last.current.expiresAt <= Date.now()) {
      detachClient()
      last.current = { state: 'expired' }
      setAccess(last.current)
    }
    const id = ++generation.current
    try {
      const next = await store.access()
      if (id !== generation.current) return
      if (last.current && ['trial', 'lifetime'].includes(last.current.state) && !permitsUse(next)) detachClient()
      last.current = next
      setAccess(next)
      setReadFailed(false)
      return next
    } catch {
      if (id === generation.current) {
        if (last.current && ['trial', 'lifetime'].includes(last.current.state)) detachClient()
        last.current = null
        setAccess(null)
        setReadFailed(true)
      }
    }
  }, [])
  useEffect(() => {
    void refresh()
    return () => { ++generation.current }
  }, [refresh])
  const community = access?.state === 'community'
  useEffect(() => {
    if (community) return
    const visible = () => { if (!document.hidden) void refresh() }
    const scene = (e: Event) => { if ((e as CustomEvent).detail?.foreground === true) visible() }
    const listener = store.addListener('accessChanged', () => { void refresh() }).catch(() => null)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('faro:scene', scene)
    return () => {
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('faro:scene', scene)
      void listener.then(handle => handle?.remove())
    }
  }, [community, refresh])
  useEffect(() => {
    if (access?.state !== 'trial') return
    const timer = setTimeout(() => { void refresh() }, Math.max(0, access.expiresAt - Date.now()) + 1)
    return () => clearTimeout(timer)
  }, [access, refresh])

  useEffect(() => {
    if (access?.state !== 'available' || pairing) return
    const controller = new AbortController()
    let client: FaroClient | undefined
    setBase('checking')
    void (async () => {
      try {
        const conn = await resolveConnection()
        if (controller.signal.aborted) return
        if (!conn) { setBase('missing'); return }
        client = new FaroClient(conn)
        const me = await client.request<{ kind: string }>('GET', '/api/devices/me', undefined, {}, 'json', controller.signal)
        if (!controller.signal.aborted) setBase(me?.kind === 'device' ? 'paired' : 'offline')
      } catch {
        if (!controller.signal.aborted) setBase('offline')
      }
    })()
    return () => { controller.abort(); client?.close() }
  }, [access?.state, pairing, retry])

  const needsPrice = access?.state === 'expired' || (access?.state === 'available' && base === 'paired')
  useEffect(() => {
    if (!needsPrice) return
    let current = true
    setPrice('')
    setCatalogFailed(false)
    store.offers().then(({ price }) => { if (current) setPrice(price) })
      .catch(() => { if (current) setCatalogFailed(true) })
    return () => { current = false }
  }, [needsPrice, retry])

  const act = async (kind: Action) => {
    if (acting.current) return
    acting.current = true
    setBusy(true)
    setFeedback(null)
    try {
      if (kind === 'restore') {
        const result = await store.restore()
        if (result.pending) {
          setFeedback('bienvenida.compraPendiente')
        } else if (!result.cancelled) {
          const next = await refresh()
          if (next?.state === 'available' || next?.state === 'expired') setFeedback('bienvenida.sinCompra')
        }
      } else {
        const result = await store.purchase({ kind, price })
        if (result.outcome === 'pending') setFeedback('bienvenida.compraPendiente')
        await refresh()
      }
    } catch {
      setFeedback('bienvenida.tiendaError')
      setRetry(n => n + 1)
      await refresh()
    } finally {
      acting.current = false
      setBusy(false)
    }
  }
  if (permitsUse(access)) return <>{children}</>
  const restore = <>
    <button className="link" type="button" disabled={busy} onClick={() => void act('restore')}>{t('bienvenida.restaurarCompra')}</button>
    {feedback && <p className="wl-say" role="status">{t(feedback)}</p>}
  </>
  if (!access) {
    const line = t(readFailed ? 'bienvenida.tiendaError' : 'bienvenida.consultandoAcceso')
    return <Waiting line={line} onRetry={readFailed ? () => void refresh() : undefined}>{readFailed && restore}</Waiting>
  }
  if (pairing || (access.state === 'available' && base === 'missing')) {
    const footer = <>
      {access.state === 'available' && <p className="wl-say">{t('bienvenida.semanaSinEmpezar')}</p>}
      {restore}
      {pairing && <button type="button" className="link" onClick={() => setPairing(false)}>{t('bienvenida.volver')}</button>}
    </>
    return <Pair footer={footer} onPaired={() => { setBase('paired'); setPairing(false) }} />
  }
  if (access.state === 'available' && base === 'checking') {
    return <Waiting line={t('bienvenida.comprobandoBase')}>{restore}</Waiting>
  }
  if (access.state === 'available' && base === 'offline') {
    return <Waiting line={t('bienvenida.baseSinConexion')} onRetry={() => setRetry(n => n + 1)}>
      <button type="button" className="link" onClick={() => setPairing(true)}>{t('bienvenida.otraBase')}</button>
      {restore}
    </Waiting>
  }

  const expired = access.state === 'expired'
  return <main className="wl wl-pair">
    <div className="wl-column">
      <Lighthouse className="wl-light" size={100} lit />
      <div className="wl-step">
        <h1 className="wl-title small">{t(expired ? 'bienvenida.pruebaTerminada' : 'bienvenida.semanaLista')}</h1>
        <p className="wl-say">{t(expired ? 'bienvenida.historialBase' : 'bienvenida.semanaDetalle')}</p>
        {price && <p className="wl-say">{t('bienvenida.precioVitalicio', { price })}</p>}
        {price ? <button type="button" className="btn primary wl-go" disabled={busy}
          onClick={() => void act(expired ? 'lifetime' : 'trial')}>{t(expired ? 'bienvenida.comprarVitalicio' : 'bienvenida.iniciarSemana', { price })}</button>
          : catalogFailed ? <button type="button" className="btn" onClick={() => setRetry(n => n + 1)}>{t('bienvenida.reintentarPrecio')}</button>
          : <p className="wl-say" role="status">{t('bienvenida.consultandoPrecio')}</p>}
        {restore}
        <button type="button" className="link" onClick={() => setPairing(true)}>{t('bienvenida.otraBase')}</button>
      </div>
    </div>
  </main>
}
