import { useEffect, useRef, useState } from 'react'
import { platform } from '../api/platform.ts'
import { api, getState, requestConversation, setState, useStore, type Provider } from '../api/store.ts'
import { connectLocal, saveSetting, thinkWith, thinkWithFirst, thinkWithSignedIn, useLoad, type LocalServer } from '../ajustes/acts.ts'
import { RECOMMENDED, sentence, signInKind } from '../ajustes/logic.ts'
import { KeyForm, SignIn } from '../ajustes/Modelo.tsx'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { Wash } from '../art/Wash.tsx'
import { t } from '../i18n/index.ts'
import '../styles/ajustes.css'
import '../styles/welcome.css'

/*
 * La bienvenida: lo primero que ve de Faro. Tres pasos sin prisa en una sola columna, con el faro y una aguada:
 *   1. «Hola. Soy Faro.»
 *   2. «¿Cómo te llamo?»   — su nombre y su ciudad.
 *   3. «¿Con qué pienso?»  — el camino más corto primero: un modelo que ya esté en esta Mac; si no, el recomendado
 *                            con su llave; lo demás, bajo «Otras opciones».
 *   4. «¿Puedo mirar tu calendario?» — «Sí» o «Ahora no». Con el sí, Faro ve su día y macOS le pide permiso.
 * Al terminar Faro prepara la primera conversación y se abre la Bitácora. Nada falla en seco: cada tropiezo es una
 * frase y una forma de seguir.
 */

type Step = 'hola' | 'nombre' | 'piensa' | 'calendario' | 'despierta' | 'final'

/** Cada paso trae agua nueva: la aguada de antes se va despacio mientras llega la suya. */
const WATER: Record<Step, { scene: 'still' | 'tide' | 'dawn'; seed: number }> = {
  hola: { scene: 'still', seed: 7 },
  nombre: { scene: 'still', seed: 12 },
  piensa: { scene: 'tide', seed: 3 },
  calendario: { scene: 'still', seed: 21 },
  despierta: { scene: 'tide', seed: 9 },
  final: { scene: 'dawn', seed: 4 },
}

const on = (p: Provider) => p.configured && p.enabled

function Hola({ onNext }: { onNext: () => void }) {
  return (
    <>
      <h1 className="wl-title">{t('bienvenida.hola')}</h1>
      <p className="wl-say">{t('bienvenida.holaDice')}</p>
      <button type="button" className="btn primary wl-go" onClick={onNext} autoFocus>
        {t('bienvenida.empezar')}
      </button>
    </>
  )
}

function Nombre({ onNext }: { onNext: () => void }) {
  const saved = getState().settings ?? {}
  const [name, setName] = useState(String(saved.userName ?? ''))
  const [city, setCity] = useState(String(saved.userCity ?? ''))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  const save = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setFailed('')
    try {
      const person = await api().post<{ name: string; city: string }>('/api/onboarding/person', { name: name.trim(), city: city.trim() })
      // Lo que guardó el servidor es lo que la app sabe desde ahora (el saludo de la Bitácora lo lleva).
      setState((s) => ({ settings: { ...s.settings, userName: person.name, userCity: person.city } }))
      onNext()
    } catch (e) {
      setFailed(sentence(e))
      setBusy(false)
    }
  }
  return (
    <form
      className="wl-form"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <h1 className="wl-title">{t('bienvenida.comoTeLlamo')}</h1>
      <input className="wl-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('bienvenida.tuNombre')} aria-label={t('bienvenida.tuNombre')} maxLength={60} autoComplete="off" spellCheck={false} autoFocus />
      <input className="wl-city" value={city} onChange={(e) => setCity(e.target.value)} placeholder={t('bienvenida.tuCiudad')} aria-label={t('bienvenida.tuCiudad')} maxLength={80} autoComplete="off" spellCheck={false} />
      <button type="submit" className="btn primary wl-go" disabled={!name.trim() || busy}>
        {t('bienvenida.seguir')}
      </button>
      {failed ? (
        <p className="wl-fail" role="alert">
          {failed}
        </p>
      ) : null}
    </form>
  )
}

function Piensa({ onReady }: { onReady: () => void }) {
  const providers = useStore((s) => s.providers)
  const main = useStore((s) => s.agents.find((a) => a.role === 'main'))
  // Si ya había con qué pensar al llegar aquí (Faro se cerró a medias), no hay nada que elegir otra vez.
  const already = useRef(providers.find(on)).current
  const local = useLoad<LocalServer[]>('/api/onboarding/local')
  const [others, setOthers] = useState(false)
  const [pick, setPick] = useState<string | null>(null)
  /** Entrar con una cuenta (el plan de ChatGPT, OpenRouter) en vez de pegar una llave. */
  const [enter, setEnter] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  /** Conectado pero todavía sin modelo elegido: lo que queda por reintentar. */
  const [pending, setPending] = useState<(() => Promise<void>) | null>(null)

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true)
    setFailed('')
    try {
      await work()
      setPending(null)
      onReady()
    } catch (e) {
      setFailed(sentence(e))
      setPending(() => work)
      setBusy(false)
    }
  }

  if (busy)
    return (
      <p className="wl-say" aria-live="polite">
        {t('bienvenida.conectando')}
      </p>
    )
  if (pending)
    return (
      <>
        <h1 className="wl-title">{t('bienvenida.conQuePienso')}</h1>
        <p className="wl-fail" role="alert">
          {failed}
        </p>
        <button type="button" className="btn primary wl-go" onClick={() => void attempt(pending)}>
          {t('bienvenida.reintentar')}
        </button>
        <button type="button" className="link" onClick={() => (setPending(null), setFailed(''))}>
          {t('bienvenida.otrasOpciones')}
        </button>
      </>
    )

  if (already && !pick && !others)
    return (
      <>
        <h1 className="wl-title">{t('bienvenida.conQuePienso')}</h1>
        <p className="wl-say">{t('bienvenida.yaPienso', { label: already.label })}</p>
        <button
          type="button"
          className="btn primary wl-go"
          autoFocus
          onClick={() =>
            void attempt(async () => {
              // El agente principal puede seguir apuntando a un proveedor que no está conectado.
              if (!getState().providers.some((p) => p.id === main?.provider && on(p))) await thinkWithFirst(already.id)
            })
          }
        >
          {t('bienvenida.seguir')}
        </button>
        <button type="button" className="link" onClick={() => setOthers(true)}>
          {t('bienvenida.otrasOpciones')}
        </button>
      </>
    )

  const keyed = providers.filter((p) => p.auth === 'api-key' && !p.experimental)
  const recommended = keyed.find((p) => p.id === RECOMMENDED) ?? keyed[0]
  const server = local.data?.[0]
  const waiting = !local.data && !local.failed
  const signIns = providers.filter((p) => signInKind(p) && !p.experimental)
  const entering = enter ? signIns.find((p) => p.id === enter) : undefined
  const chosen = entering ? undefined : pick ? keyed.find((p) => p.id === pick) : !server ? recommended : undefined
  const enterLabel = (p: Provider) => t(signInKind(p) === 'chatgpt' ? 'ajustes.entrarConChatgpt' : 'ajustes.conectarOpenrouter')
  const useServer = (s: LocalServer) =>
    attempt(async () => {
      await connectLocal(s)
      await thinkWith('local', s.models[0]!)
    })

  return (
    <>
      <h1 className="wl-title">{t('bienvenida.conQuePienso')}</h1>
      {waiting ? (
        <p className="wl-say">{t('bienvenida.mirandoMac')}</p>
      ) : entering ? (
        <>
          <p className="wl-say">{t(signInKind(entering) === 'chatgpt' ? 'ajustes.chatgptQue' : 'ajustes.openrouterQue')}</p>
          <div className="wl-key" key={`cuenta:${entering.id}`}>
            <SignIn provider={entering} label={enterLabel(entering)} onConnected={() => void attempt(() => thinkWithSignedIn(entering.id))} onKey={entering.auth === 'api-key' ? () => (setEnter(null), setPick(entering.id)) : undefined} />
          </div>
        </>
      ) : chosen ? (
        <>
          <p className="wl-say">{chosen.id === RECOMMENDED && !pick ? t('bienvenida.propongo', { label: chosen.label }) : t('bienvenida.llaveDe', { label: chosen.label })}</p>
          <div className="wl-key" key={chosen.id}>
            <KeyForm provider={chosen} action={t('bienvenida.conectar')} onDone={() => void attempt(() => thinkWithFirst(chosen.id))} />
          </div>
        </>
      ) : server ? (
        <>
          <p className="wl-say">{t('bienvenida.hayLocal', { label: server.label, model: server.models[0] ?? '' })}</p>
          <button type="button" className="btn primary wl-go" autoFocus onClick={() => void useServer(server)}>
            {t('bienvenida.usarEste')}
          </button>
        </>
      ) : (
        <p className="wl-fail">{t('bienvenida.sinProveedores')}</p>
      )}
      {!waiting &&
        (others ? (
          <div className="wl-others rise" role="group" aria-label={t('bienvenida.otrasOpciones')}>
            {server && (chosen || entering) ? (
              <button type="button" className="wl-other" onClick={() => void useServer(server)}>
                {t('bienvenida.elDeEstaMac', { label: server.label })}
              </button>
            ) : null}
            {signIns
              .filter((p) => p.id !== entering?.id)
              .map((p) => (
                <button key={`cuenta:${p.id}`} type="button" className="wl-other" onClick={() => (setPick(null), setEnter(p.id))}>
                  {enterLabel(p)}
                </button>
              ))}
            {keyed
              .filter((p) => p.id !== chosen?.id && !signInKind(p))
              .map((p) => (
                <button key={p.id} type="button" className="wl-other" onClick={() => (setEnter(null), setPick(p.id))}>
                  {p.label}
                </button>
              ))}
          </div>
        ) : (
          <button type="button" className="link" onClick={() => setOthers(true)}>
            {t('bienvenida.otrasOpciones')}
          </button>
        ))}
    </>
  )
}

/** Una pregunta y dos palabras. Con el «sí», el primer vistazo mira su día: es entonces cuando macOS le pide permiso. */
function Calendario({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  return (
    <>
      <h1 className="wl-title">{t('bienvenida.puedoCalendario')}</h1>
      <p className="wl-say">{t('bienvenida.calendarioDice')}</p>
      <div className="wl-buttons">
        <button type="button" className="btn primary wl-go" onClick={() => onAnswer(true)} autoFocus>
          {t('bienvenida.si')}
        </button>
        <button type="button" className="btn quiet" onClick={() => onAnswer(false)}>
          {t('bienvenida.ahoraNo')}
        </button>
      </div>
    </>
  )
}

/**
 * Otra pregunta y dos palabras: Faro hace sus encargos cuando ella no está, y una Mac dormida o bloqueada no puede.
 * Con el «sí» la Mac se queda despierta y con la pantalla encendida (una pantalla que no se apaga no se bloquea
 * sola); con el «no», solo mientras Faro trabaja. Se cambia después hablando con Faro o en Ajustes.
 */
function Despierta({ onAnswer }: { onAnswer: () => void }) {
  const [busy, setBusy] = useState(false)
  const answer = (yes: boolean) => {
    if (busy) return
    setBusy(true)
    // Un ajuste, no una puerta: si no se guarda, la bienvenida sigue y se puede pedir después.
    void (yes ? saveSetting({ keepAwake: 'always', keepDisplayAwake: true }).catch(() => undefined) : Promise.resolve()).then(onAnswer)
  }
  return (
    <>
      <h1 className="wl-title">{t('bienvenida.dejoDespierta')}</h1>
      <p className="wl-say">{t('bienvenida.despiertaDice')}</p>
      <div className="wl-buttons">
        <button type="button" className="btn primary wl-go" disabled={busy} onClick={() => answer(true)} autoFocus>
          {t('bienvenida.siDespierta')}
        </button>
        <button type="button" className="btn quiet" disabled={busy} onClick={() => answer(false)}>
          {t('bienvenida.soloTrabajando')}
        </button>
      </div>
    </>
  )
}

function Final({ calendar, onDone }: { calendar: boolean; onDone: () => void }) {
  const [failed, setFailed] = useState('')
  const running = useRef(false)
  const finish = async () => {
    if (running.current) return
    running.current = true
    setFailed('')
    // El primer saludo es un detalle, no una puerta: si no sale, se sigue igual. Mira su calendario (y macOS pide
    // permiso) solo si ella dijo que sí en el paso anterior.
    await api()
      .post<{ conversationId?: string }>('/api/onboarding/first-look', { calendar })
      .then((r) => {
        const main = getState().agents.find((a) => a.role === 'main')
        // The greeting belongs in the unified chat. Only a branch the person selected should pin subsequent turns.
        if (main && r?.conversationId) requestConversation(main.id, '')
      })
      .catch(() => undefined)
    try {
      await saveSetting({ onboarding: 'done' })
      onDone()
    } catch (e) {
      setFailed(sentence(e))
      running.current = false
    }
  }
  useEffect(() => {
    void finish()
  }, [])
  return failed ? (
    <>
      <p className="wl-fail" role="alert">
        {failed}
      </p>
      <button type="button" className="btn primary wl-go" onClick={() => void finish()}>
        {t('bienvenida.reintentar')}
      </button>
    </>
  ) : (
    <p className="wl-say" aria-live="polite">
      {t('bienvenida.primerDia')}
    </p>
  )
}

export function Welcome({ onDone }: { onDone: () => void }) {
  // Quien vuelve sin modelo pero ya dijo su nombre (quitó el proveedor) no se presenta otra vez.
  const [step, setStepOnly] = useState<Step>(() => {
    const s = getState().settings ?? {}
    return s.onboarding === 'done' && String(s.userName ?? '').trim() ? 'piensa' : 'hola'
  })
  /** Lo del calendario se pregunta la primera vez: a quien vuelve ya se la saludó, y su respuesta no cambiaría nada. */
  const firstTime = useRef(step === 'hola').current
  const [calendar, setCalendar] = useState(false)
  /** El paso del que viene: su aguada sigue en pantalla, yéndose, mientras llega la nueva. */
  const [before, setBefore] = useState<Step | null>(null)
  const setStep = (next: Step) => {
    setBefore(step)
    setStepOnly(next)
  }
  // Desde el primer paso la bienvenida se queda en pantalla hasta que termina, aunque ya haya un modelo conectado.
  useEffect(() => {
    if (getState().settings?.onboarding !== 'started') void saveSetting({ onboarding: 'started' }).catch(() => undefined)
  }, [])
  return (
    <div className="wl">
      <div className="wl-drag" />
      <div className="wl-column">
        {(before && before !== step ? [before, step] : [step]).map((s) => (
          <Wash key={s} className={s === step ? undefined : 'out'} scene={WATER[s].scene} seed={WATER[s].seed} />
        ))}
        <Lighthouse className="wl-light" size={step === 'hola' ? 176 : 132} working={step === 'final'} />
        <div key={step} className="wl-step">
          {step === 'hola' ? <Hola onNext={() => setStep('nombre')} /> : step === 'nombre' ? <Nombre onNext={() => setStep('piensa')} /> : step === 'piensa' ? <Piensa onReady={() => setStep(firstTime && platform !== 'linux' ? 'calendario' : 'final')} /> : step === 'calendario' ? <Calendario onAnswer={(yes) => (setCalendar(yes), setStep('despierta'))} /> : step === 'despierta' ? <Despierta onAnswer={() => setStep('final')} /> : <Final calendar={calendar} onDone={onDone} />}
        </div>
      </div>
    </div>
  )
}
