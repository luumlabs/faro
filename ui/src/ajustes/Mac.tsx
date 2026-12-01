import { useEffect, useRef, useState, type ReactNode } from 'react'
import { platform } from '../api/platform.ts'
import { api, useStore } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { saveSetting, useAct, useLoad } from './acts.ts'
import {
  afarWords,
  displayAwakeOf,
  initiativeDetail,
  initiativeOf,
  initiativeOptions,
  lockedWords,
  missingPanes,
  paneLine,
  protectionActWord,
  protectionReady,
  protectionStep,
  whileLockedOf,
  whileLockedPatch,
  type MacAccess,
  type Pane,
  type ProtectionAct,
  type ProtectionSetup,
  type ProtectionStatus,
  type RemoteMacAccess,
} from './mac.ts'
import { Fail, Faint, Line, Remove, Switch, Word, Words } from './parts.tsx'

/*
 * La Mac en «Estado»: lo que le falta a Faro para usarla, cada cosa en una línea con lo único que la arregla; el
 * interruptor de la pantalla bloqueada con lo que pasa de verdad; y la pantalla siempre encendida. Solo en la Mac:
 * en el iPhone, una línea tenue dice cómo está la Mac (`useMacAfar`). Y en «Cómo trabajo», la iniciativa.
 * Las palabras y lo que toca en cada caso se deciden en mac.ts.
 */

/** Listas de Ajustes del Sistema que ella abrió desde aquí mientras la app está abierta (no se guarda en ningún sitio). */
const opened = new Set<Pane>()

/** Los dos permisos, leídos de la app de la Mac: al abrir, al volver a Faro y, recién abierta una lista, cada poco. */
function useAccess() {
  const bridge = window.faroDesktop
  const [access, setAccess] = useState<MacAccess | null>(null)
  const [waiting, setWaiting] = useState<Pane | null>(null)
  const [back, setBack] = useState(false)
  const alive = useRef(true)
  /** `returned`: ella acaba de volver a Faro. Solo cuenta como «volvió y sigue faltando» con la lectura ya hecha. */
  const read = (returned = false) =>
    void bridge
      ?.macAccess?.()
      .then((a) => {
        if (!alive.current) return
        setAccess(a)
        if (returned) setBack(true)
      })
      .catch(() => undefined)
  useEffect(() => {
    alive.current = true
    read()
    const onBack = () => {
      if (document.visibilityState === 'visible') read(true)
    }
    window.addEventListener('focus', onBack)
    document.addEventListener('visibilitychange', onBack)
    return () => {
      alive.current = false
      window.removeEventListener('focus', onBack)
      document.removeEventListener('visibilitychange', onBack)
    }
  }, [])
  // Puede activar el permiso con Faro a la vista, al lado de Ajustes del Sistema: se mira cada poco, dos minutos.
  useEffect(() => {
    if (!waiting) return
    const started = Date.now()
    const timer = setInterval(() => (Date.now() - started > 120_000 ? setWaiting(null) : read()), 2000)
    return () => clearInterval(timer)
  }, [waiting])
  useEffect(() => {
    if (waiting && access && !missingPanes(access).includes(waiting)) setWaiting(null)
  }, [access, waiting])
  const opening = (pane: Pane) => {
    opened.add(pane)
    setBack(false)
    setWaiting(pane)
  }
  return { access, waiting, back, opening }
}

/** La protección para usar la Mac bloqueada: lo que dice la app (instalada, a medias) y lo que dice el servidor (funciona). */
function useProtection() {
  const control = window.faroDesktop?.protectedSetup
  const [setup, setSetup] = useState<ProtectionSetup | null>(null)
  const [status, setStatus] = useState<ProtectionStatus | null>(null)
  /** A test she started ended by itself (it waits three minutes for her: desktop/src/protected-setup.ts). */
  const [expired, setExpired] = useState(false)
  const alive = useRef(true)
  const pending = useRef(false)
  const read = async () => {
    if (!control) return
    const [local, remote] = await Promise.allSettled([control('status'), api().get<ProtectionStatus>('/api/mac/protected-access')])
    if (!alive.current) return
    const next = local.status === 'fulfilled' ? local.value : null
    // It was waiting for her and is no longer there, and nothing she pressed ended it: said, not left to fail on «Confirmar».
    if (pending.current && next && next.test === 'idle') setExpired(true)
    pending.current = !!next && next.test !== 'idle'
    setSetup(next)
    setStatus(remote.status === 'fulfilled' ? remote.value : null)
  }
  useEffect(() => {
    alive.current = true
    void read()
    const onBack = () => document.visibilityState === 'visible' && void read()
    window.addEventListener('focus', onBack)
    return () => {
      alive.current = false
      window.removeEventListener('focus', onBack)
    }
  }, [])
  // While a test waits for her it is read again every few seconds, so the line never offers to confirm one that is gone.
  const waiting = !!setup && setup.test !== 'idle'
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => void read(), 5000)
    return () => clearInterval(timer)
  }, [waiting])
  /** Un paso: lo hace la app de la Mac (macOS pide la contraseña de administrador cuando hace falta) y se vuelve a leer. */
  const perform = async (action: ProtectionAct | 'cancel' | 'remove') => {
    setExpired(false)
    // Whatever this step leaves, she ended the test herself: it did not expire.
    pending.current = false
    try {
      const next = await control!(action)
      if (alive.current) setSetup(next)
      pending.current = !!next && next.test !== 'idle'
    } finally {
      await read()
    }
  }
  return { setup, status, perform, expired }
}

/**
 * En la Mac: lo que falta, con lo que lo arregla. Va dentro de «Estado». `children`: las demás líneas de la página
 * (abrir al encender, actualizaciones), que van antes de la línea de la protección: esa se lee de macOS y llega
 * tarde, y al aparecer entre los interruptores los movía bajo el dedo (un «Instalar» pulsado sin querer).
 */
export function MacAcceso({ children }: { children?: ReactNode }) {
  const bridge = window.faroDesktop
  const settings = useStore((s) => s.settings as Record<string, unknown> | undefined)
  const { access, waiting, back, opening } = useAccess()
  const { setup, status, perform, expired } = useProtection()
  const { busy, failed, run } = useAct()
  /** Lo que la app dijo que hay que hacer a mano cuando no pudo reparar sola. */
  const [byHand, setByHand] = useState('')

  const fix = (pane: Pane, act: 'grant' | 'repair') =>
    void run(async () => {
      setByHand('')
      if (act === 'repair' && bridge?.repairPrivacyPane) {
        const r = await bridge.repairPrivacyPane(pane)
        if (!r.reset && r.fix) setByHand(r.fix)
      } else await bridge?.openPrivacyPane?.(pane)
      opening(pane)
    })

  const locked = whileLockedOf(settings)
  const display = displayAwakeOf(settings)
  const step = protectionStep(setup, status, locked === true)
  return (
    <>
      {access && bridge?.openPrivacyPane
        ? missingPanes(access)
            .map((pane) => paneLine(pane, access, { opened, waiting, back }))
            .map((p) => (
              <Line key={p.pane} label={p.line} detail={p.detail ? <span aria-live="polite">{p.detail}</span> : undefined}>
                <Word disabled={busy} onClick={() => fix(p.pane, p.act)}>
                  {t(p.act === 'repair' ? 'concedido.reparar' : 'concedido.darAcceso')}
                </Word>
              </Line>
            ))
        : null}
      {byHand ? <Faint>{byHand}</Faint> : null}
      {locked !== null ? (
        <Line label={t('concedido.bloqueada')} detail={lockedWords(locked, protectionReady(setup, status))}>
          <Switch label={t('concedido.bloqueada')} on={locked} disabled={busy} onChange={(on) => void run(() => saveSetting(whileLockedPatch(on)))} />
        </Line>
      ) : null}
      {display !== null ? (
        <Line label={t('concedido.pantallaEncendida')} detail={t('concedido.pantallaEncendidaQue')}>
          <Switch label={t('concedido.pantallaEncendida')} on={display} disabled={busy} onChange={(on) => void run(() => saveSetting({ keepDisplayAwake: on }))} />
        </Line>
      ) : null}
      {children}
      {step ? (
        <Line label={<span aria-live="polite">{step.line}</span>}>
          {step.act ? (
            <Word disabled={busy} onClick={() => void run(() => perform(step.act!))}>
              {protectionActWord(step.act)}
            </Word>
          ) : null}
          {step.cancel ? (
            <Word disabled={busy} onClick={() => void run(() => perform('cancel'))}>
              {t('ajustes.cancelar')}
            </Word>
          ) : null}
          {step.remove ? <Remove busy={busy} onRemove={() => void run(() => perform('remove'))} /> : null}
        </Line>
      ) : null}
      {expired && step?.act === 'test' ? <Faint>{t('concedido.proteccionCaduco')}</Faint> : null}
      <Fail>{failed}</Fail>
    </>
  )
}

/**
 * En la Bitácora, donde Faro dice que le falta acceso a la Mac: no instrucciones, la mano. Un botón abre Ajustes
 * del Sistema en la lista exacta, con Faro ya puesto en ella (solo queda activarlo); aquí se ve en cuanto lo hace
 * y, si falta la otra lista, se abre sola a continuación. Lo único que Faro no puede hacer por ella es mover el
 * interruptor: eso macOS solo se lo deja a la persona.
 * `label` es el nombre de la parte tal como lo dice el servidor; `fallback`, lo que se dice donde no se puede guiar.
 */
export function MacGuide({ label, fallback, onAside, asideLabel }: { label: string; fallback: React.ReactNode; onAside?: () => void; asideLabel?: string }) {
  const bridge = window.faroDesktop
  const { access, waiting, back, opening } = useAccess()
  const { busy, failed, run } = useAct()
  const [byHand, setByHand] = useState('')
  /** La lista que estaba esperando en el dibujo anterior: al concederla, se pasa a la siguiente sin que lo pida. */
  const was = useRef<Pane | null>(null)
  const missing = access ? missingPanes(access) : []
  const next = missing[0]

  const fix = (pane: Pane, act: 'grant' | 'repair') =>
    void run(async () => {
      setByHand('')
      if (act === 'repair' && bridge?.repairPrivacyPane) {
        const r = await bridge.repairPrivacyPane(pane)
        if (!r.reset && r.fix) setByHand(r.fix)
      } else await bridge?.openPrivacyPane?.(pane)
      opening(pane)
    })

  useEffect(() => {
    const done = was.current
    was.current = waiting
    if (done && !waiting && access && !missingPanes(access).includes(done) && next) fix(next, 'grant')
  }, [access, waiting])

  if (platform !== 'desktop' || !bridge?.openPrivacyPane || !access) return <>{fallback}</>
  if (!next) return <li><b>{label}.</b> {t('concedido.guiaListo')}</li>
  const total = (access.accessibility ? 0 : 1) + (access.screenRecording ? 0 : 1)
  const p = paneLine(next, access, { opened, waiting, back })
  return (
    <li className="health-guide">
      <b>{label}.</b> {p.line}{' '}
      <span aria-live="polite">
        {waiting === next ? t(next === 'accessibility' ? 'concedido.guiaAbiertoApps' : 'concedido.guiaAbiertoPantalla') : p.detail || (total > 1 ? t('concedido.guiaDosPasos') : t('concedido.guiaUnPaso'))}
      </span>
      <div className="health-acts">
        <button type="button" className="btn primary health-do" disabled={busy} onClick={() => fix(next, p.act)}>
          {t(p.act === 'repair' ? 'concedido.reparar' : waiting === next ? 'concedido.guiaAbrirOtraVez' : 'concedido.darAcceso')}
        </button>
        {onAside && (
          <button type="button" className="link health-aside" onClick={onAside}>
            {asideLabel ?? t('ui.ahoraNo')}
          </button>
        )}
      </div>
      {byHand || failed ? <span role="alert"> {byHand || failed}</span> : null}
    </li>
  )
}

/**
 * En el iPhone (o donde no sea la Mac): cómo está la Mac, en una línea tenue; vacía si no hay nada que decir.
 * `known`: el tablero de estado ya dijo lo del acceso. En la Mac no lee nada.
 */
export function useMacAfar(known = false): string {
  const whileLocked = useStore((s) => (s.settings as Record<string, unknown> | undefined)?.macWhileLocked)
  const access = useLoad<RemoteMacAccess>(platform === 'desktop' ? null : '/api/mac/access', ['mac.access'])
  return platform === 'desktop' ? '' : afarWords(access.data, whileLocked, known)
}

/**
 * «Sin que me lo pidas»: Faro puede bajar su iniciativa en una conversación; subirla a que actúe por su cuenta solo
 * lo decide ella, y este es el sitio. Va dentro de «Cómo trabajo».
 */
export function Iniciativa() {
  const value = initiativeOf(useStore((s) => s.settings as Record<string, unknown> | undefined))
  const { busy, failed, run } = useAct()
  if (!value) return null
  return (
    <>
      <Line label={t('concedido.iniciativa')}>
        <Words label={t('concedido.iniciativa')} value={value} disabled={busy} options={initiativeOptions()} onChange={(v) => void run(() => saveSetting({ proactivity: v }))} />
      </Line>
      {/* Debajo de la línea, a todo el ancho: junto a tres palabras, en el iPhone se quedaba en una columna estrecha. */}
      <Faint>{initiativeDetail(value)}</Faint>
      <Fail>{failed}</Fail>
    </>
  )
}
