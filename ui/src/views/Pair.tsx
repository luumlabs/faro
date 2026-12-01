import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FaroSecure, haptic, openExternal, platform } from '../api/platform.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { Wash } from '../art/Wash.tsx'
import { device, t, type Key } from '../i18n/index.ts'
import { decodePairingCode, looksLikeFaroCode, PairingCodeError, type CodeProblem, type PairingCode } from '../pairing/code.ts'
import { PairError, pairWithMac, type PairFailure, type Stage } from '../pairing/flow.ts'
import '../styles/welcome.css'

/*
 * El iPhone sin unir: una sola pantalla. El faro, qué hay que hacer y dónde está el código, y dos maneras de darlo:
 * la cámara o pegarlo. Después, cada etapa en una frase tranquila bajo el faro; cada fallo, una frase y «Reintentar».
 */

type Step = 'start' | 'scan' | 'paste' | 'working' | 'failed'

const PROBLEM: Record<CodeProblem, Key> = {
  unreadable: 'bienvenida.codigoMalo',
  secret: 'bienvenida.codigoSinClave',
  host: 'bienvenida.codigoSinMac',
  address: 'bienvenida.codigoSinMac',
  insecure: 'bienvenida.codigoInseguro',
}
const FAILURE: Record<Exclude<PairFailure, 'cancelled' | 'refused'>, Key> = {
  timeout: 'bienvenida.falloTiempo',
  network: 'bienvenida.falloRed',
  simulator: 'bienvenida.codigoSimulador',
  key: 'bienvenida.falloLlave',
  unreachable: 'bienvenida.falloMac',
  save: 'bienvenida.fallo',
}
const STAGE: Record<Stage, Key> = {
  network: 'bienvenida.etapaRed',
  login: 'bienvenida.etapaSesion',
  approve: 'bienvenida.etapaAprobar',
  key: 'bienvenida.etapaLlave',
  mac: 'bienvenida.etapaMac',
}

export function Pair({ onPaired, footer }: { onPaired: () => void; footer?: ReactNode }) {
  const [step, setStep] = useState<Step>('start')
  const [stage, setStage] = useState<Stage>('network')
  const [authURL, setAuthURL] = useState<string>()
  const [failure, setFailure] = useState('')
  const [note, setNote] = useState('')
  const [typed, setTyped] = useState('')
  const [ask, setAsk] = useState<{ host: string; answer: (ok: boolean) => void } | null>(null)
  const setup = useRef<HTMLDialogElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  /** El intento en curso: dejarlo lo marca a él, no al siguiente. */
  const attempt = useRef<{ cancelled: boolean } | null>(null)
  const last = useRef<PairingCode | null>(null)
  const deviceName = useRef<string>(device)

  // El nombre del propio aparato («iPad de Ana») es mejor que uno genérico.
  useEffect(() => {
    if (platform !== 'mobile') return
    void FaroSecure.deviceName()
      .then(({ name }) => {
        if (name.trim()) deviceName.current = name
      })
      .catch(() => undefined)
  }, [])

  const pair = async (code: PairingCode) => {
    last.current = code
    const mine = { cancelled: false }
    attempt.current = mine
    setFailure('')
    setAuthURL(undefined)
    setStage(code.mode === 'tailscale' ? 'network' : 'key')
    setStep('working')
    try {
      await pairWithMac(code, {
        deviceName: deviceName.current,
        cancelled: () => mine.cancelled,
        stage: (s, info) => {
          if (attempt.current !== mine) return
          setStage(s)
          if (info?.authURL) setAuthURL(info.authURL)
        },
        confirmDirect: (host) =>
          new Promise<boolean>((resolve) =>
            setAsk({
              host,
              answer: (ok) => {
                setAsk(null)
                resolve(ok)
              },
            }),
          ),
      })
      void haptic('success')
      onPaired()
    } catch (e) {
      // Un intento que ella dejó ya no decide qué se ve.
      if (attempt.current !== mine) return
      if (e instanceof PairError && e.kind === 'cancelled') return setStep('start')
      void haptic('error')
      setFailure(e instanceof PairError ? (e.kind === 'refused' ? e.said || t('bienvenida.fallo') : t(FAILURE[e.kind as keyof typeof FAILURE])) : t('bienvenida.fallo'))
      setStep('failed')
    }
  }

  /** Un código leído o pegado: si no vale, se dice por qué sin salir de donde está. */
  const take = (raw: string): boolean => {
    try {
      void pair(decodePairingCode(raw))
      return true
    } catch (e) {
      setNote(t(e instanceof PairingCodeError ? PROBLEM[e.problem] : 'bienvenida.codigoMalo'))
      void haptic('warning')
      return false
    }
  }

  // La cámara, solo mientras se escanea. El lector de QR se carga en ese momento.
  useEffect(() => {
    if (step !== 'scan') return
    let stream: MediaStream | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let alive = true
    const stop = () => stream?.getTracks().forEach((track) => track.stop())
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const reader = import('jsqr').then((m) => m.default)
    const media = navigator.mediaDevices
    if (!media?.getUserMedia || !ctx) {
      setNote(t('bienvenida.sinCamara'))
      setStep('paste')
      return
    }
    media
      .getUserMedia({ video: { facingMode: 'environment' } })
      .then(async (s) => {
        stream = s
        if (!alive) return stop()
        const v = video.current
        if (!v) return stop()
        v.srcObject = s
        void v.play().catch(() => undefined)
        const jsQR = await reader
        const tick = () => {
          if (!alive) return
          if (v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth) {
            const scale = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight))
            const width = Math.round(v.videoWidth * scale)
            const height = Math.round(v.videoHeight * scale)
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width
              canvas.height = height
            }
            ctx.drawImage(v, 0, 0, width, height)
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
            const found = jsQR(img.data, img.width, img.height)
            if (found?.data && looksLikeFaroCode(found.data)) {
              v.pause()
              stop()
              void haptic('success')
              // Un QR de Faro que no vale lleva a pegarlo, con su frase.
              if (!take(found.data)) setStep('paste')
              return
            }
          }
          timer = setTimeout(tick, 120)
        }
        tick()
      })
      .catch(() => {
        if (!alive) return
        setNote(t('bienvenida.sinCamara'))
        setStep('paste')
      })
    return () => {
      alive = false
      clearTimeout(timer)
      stop()
    }
  }, [step])

  const fromClipboard = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim()
      if (text) {
        setTyped(text)
        setNote('')
      }
    } catch {
      setNote(t('bienvenida.sinPortapapeles'))
    }
  }
  const leave = () => {
    if (attempt.current) attempt.current.cancelled = true
    attempt.current = null
    setAsk(null)
    setStep('start')
  }
  const go = (next: Step) => {
    setNote('')
    setStep(next)
  }

  return (
    <div className={`wl wl-pair${step === 'paste' ? ' typing' : ''}`}>
      <div className="wl-column">
        <Wash scene="still" seed={9} />
        {step === 'scan' || step === 'paste' ? null : <Lighthouse className="wl-light" size={132} lit={step !== 'failed'} working={step === 'working'} />}
        <div key={step} className="wl-step">
          {step === 'start' ? (
            <>
              <h1 className="wl-title small">{t('bienvenida.conecta')}</h1>
              <p className="wl-say">{t('bienvenida.dondeCodigo')}</p>
              <div className="wl-buttons">
                <button type="button" className="btn primary wl-go" onClick={() => go('scan')}>
                  {t('bienvenida.escanear')}
                </button>
                <button type="button" className="btn wl-go" onClick={() => go('paste')}>
                  {t('bienvenida.pegar')}
                </button>
              </div>
              <button type="button" className="link" aria-haspopup="dialog" onClick={() => setup.current?.showModal()}>
                {t('bienvenida.prepararBase')}
              </button>
              <dialog ref={setup} className="wl-setup" aria-labelledby="pair-setup-title">
                <h2 id="pair-setup-title" className="wl-title small">{t('bienvenida.prepararBase')}</h2>
                <ol className="wl-base-steps">
                  <li>{t('bienvenida.instalarBase')}</li>
                  <li>{t('bienvenida.activarRed')}</li>
                  <li>{t('bienvenida.obtenerCodigo')}</li>
                </ol>
                <button type="button" className="btn primary wl-go" onClick={() => setup.current?.close()}>
                  {t('bienvenida.tengoCodigo')}
                </button>
              </dialog>
              {footer}
            </>
          ) : step === 'scan' ? (
            <>
              <div className="wl-frame" aria-label={t('bienvenida.visor')}>
                <video ref={video} playsInline muted />
              </div>
              <p className="wl-say">{t('bienvenida.apunta')}</p>
              <button type="button" className="btn wl-go" onClick={() => go('start')}>
                {t('bienvenida.cancelar')}
              </button>
            </>
          ) : step === 'paste' ? (
            <form
              className="wl-form"
              onSubmit={(e) => {
                e.preventDefault()
                if (typed.trim()) take(typed)
              }}
            >
              <h1 className="wl-title small">{t('bienvenida.pegaAqui')}</h1>
              <textarea className="wl-code" value={typed} onChange={(e) => (setTyped(e.target.value), setNote(''))} placeholder="faro://pair?d=…" aria-label={t('bienvenida.codigoDeTuMac')} aria-invalid={!!note} autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} rows={3} />
              {note ? (
                <p className="wl-fail" role="alert">
                  {note}
                </p>
              ) : !typed ? (
                <button type="button" className="link" onClick={() => void fromClipboard()}>
                  {t('bienvenida.pegarCopiado')}
                </button>
              ) : null}
              <div className="wl-buttons">
                <button type="submit" className="btn primary wl-go" disabled={!typed.trim()}>
                  {t('bienvenida.conectar')}
                </button>
                <button type="button" className="btn quiet" onClick={() => go('start')}>
                  {t('bienvenida.volver')}
                </button>
              </div>
            </form>
          ) : step === 'working' ? (
            ask ? (
              <>
                <p className="wl-say">{t('bienvenida.directoPregunta', { host: ask.host })}</p>
                <div className="wl-buttons">
                  <button type="button" className="btn primary wl-go" onClick={() => ask.answer(true)}>
                    {t('bienvenida.siSeguir')}
                  </button>
                  <button type="button" className="btn quiet" onClick={() => ask.answer(false)}>
                    {t('bienvenida.no')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="wl-say" aria-live="polite">
                  {t(STAGE[stage])}
                </p>
                {stage === 'login' && authURL ? (
                  <button type="button" className="btn primary wl-go" onClick={() => openExternal(authURL)}>
                    {t('bienvenida.iniciarSesion')}
                  </button>
                ) : null}
                {stage === 'network' || stage === 'login' || stage === 'approve' ? (
                  <button type="button" className="btn quiet" onClick={leave}>
                    {t('bienvenida.cancelar')}
                  </button>
                ) : null}
              </>
            )
          ) : (
            <>
              <p className="wl-say" role="alert">
                {failure}
              </p>
              <div className="wl-buttons">
                <button type="button" className="btn primary wl-go" onClick={() => (last.current ? void pair(last.current) : go('start'))}>
                  {t('bienvenida.reintentar')}
                </button>
                <button type="button" className="btn quiet" onClick={() => go('start')}>
                  {t('bienvenida.otroCodigo')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
