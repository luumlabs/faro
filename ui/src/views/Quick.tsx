import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { setPaused } from '../ajustes/acts.ts'
import { protectsConversation } from '../api/ask-policy.ts'
import { loadAsks, pendingNow } from '../api/asks.ts'
import { FaroClient } from '../api/client.ts'
import { resolveConnection } from '../api/platform.ts'
import { api, attachClient, dropLocal, getState, hasClient, loadMessages, needsLoad, sendRoutedMessage, setState, useStore } from '../api/store.ts'
import { QueueSteering } from '../chat/QueueSteering.tsx'
import { useDictationButton } from '../components/useDictationButton.ts'
import { Recorder, transcribe } from '../api/voice.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { useFollowEnd } from '../chat/follow.ts'
import { useConnectorNames, useNow, useSteady } from '../chat/hooks.ts'
import { Prose } from '../chat/Prose.tsx'
import { pendingHandoff } from '../components/chat/steps.ts'
import { withDictation, type ChatMessage, type VoicePhase } from '../components/chat/turn.ts'
import type { LineNow } from '../components/chat/work.ts'
import { dictate, KeptTake, type Take } from '../components/take.ts'
import { asksInTurn, guardOf, quickHeight, quickNote, quickStale, quickTurn, quickTranscribe, type Guard, type QuickTurn, type Say, whyOf, type Why } from '../components/quick.ts'
import { followServerLanguage, t, type Key } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { Safe } from '../ui/Safe.tsx'
import '../styles/quick.css'

/*
 * El panel de ⌥Espacio (desktop/src/main.ts lo abre con `#quick`, en su propia ventana sin marco): el faro, una
 * línea para preguntarle desde cualquier parte de la Mac y, debajo, lo que responde. Nada más.
 *
 *  - La pregunta va al tema al que pertenece, por el mismo camino que lo que escribe en el tronco (`sendRoutedMessage`:
 *    la Mac decide la rama, no la que otra pantalla dejó abierta); la respuesta se lee con las reglas del chat (components/quick.ts → chat/thread.ts, turn.ts, work.ts) y se
 *    escribe con su misma letra (chat/Prose.tsx). «Abrir en Faro» (o ⌘↩) la sigue en la ventana.
 *  - Aquí no hay tarjetas. Si Faro necesita su permiso, una respuesta con botones o le ha dejado el control, lo
 *    dice en una frase junto a «Abrir en Faro»: las tarjetas viven en la app.
 *  - Una contraseña, una clave, una tarjeta o un código de un solo uso no salen de aquí ni se guardan (guardOf).
 *  - Lo que escribe no se guarda en ninguna parte: el campo no pasa por el estado de React, y se vacía al enviar,
 *    al esconderse el panel y al perder el foco. No hay borradores. Si no llegó a salir, vuelve a la línea solo
 *    mientras ella sigue aquí; si ya se fue, al volver una frase dice que no se envió.
 *  - Esc lo esconde; al perder el foco lo esconde la app. El micrófono (mantener pulsado, o tocar y volver a tocar)
 *    deja lo dictado en la línea: ↩ lo envía.
 *  - La ventana crece con la respuesta, hasta el máximo de la app (`quickResize`); una respuesta terminada hace
 *    más de cinco minutos se retira al volver a abrir.
 *
 * Esta página es otra ventana sobre el mismo servidor: se conecta sola, como api/boot.ts, y no arranca el armazón
 * (ni su presencia, ni sus avisos, ni el menú de la Mac son de este panel).
 */

interface Turn {
  requestId: string
  agentId: string
  conversationId: string
  /** El último mensaje antes de su pregunta: la respuesta es lo que viene después. */
  after: number
  /** Cuándo la envió (ms): lo que Faro le pregunte desde entonces es de este turno. */
  at: number
}

const bridge = () => window.faroDesktop
const NO_LINE: LineNow = { key: '', text: '', state: 'note' }

const SAYS: Record<Exclude<Say, 'voiceFailed'> | 'paused', Key> = {
  code: 'chat.codigoPrivado',
  secret: 'quick.secreto',
  waking: 'quick.despertando',
  offline: 'quick.sinConexion',
  unsent: 'quick.noSeEnvio',
  lost: 'quick.noSeEnvioYNoQueda',
  locked: 'quick.bloqueada',
  noResume: 'quick.noPudeReanudar',
  micReady: 'chat.microfonoListo',
  noMic: 'chat.sinMicrofono',
  unheard: 'chat.noTeOi',
  noWords: 'chat.noTeEntendi',
  paused: 'quick.enPausa',
}
/** Por qué no salió algo suyo: una frase fija por lo que el servidor respondió, nunca su texto. */
const WHY: Record<Why, Key> = { denied: 'quick.porPermiso', changed: 'quick.porCambio', tooMuch: 'quick.porDemasiado', inside: 'quick.porFallo' }
const NEEDS: Record<NonNullable<QuickTurn['needs']>, Key> = { permission: 'quick.necesitoPermiso', question: 'quick.necesitoRespuesta', handoff: 'quick.teToca' }

/** Lo que mide un elemento en pantalla (px), mientras está; `on` cambia cuando el elemento puede ser otro. */
function useHeightOf(ref: RefObject<HTMLElement | null>, on: unknown): number {
  const [height, setHeight] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return setHeight(0)
    setHeight(el.offsetHeight)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, on])
  return height
}

/** «Abrir en Faro»: una palabra. Con la luz del faro cuando es lo único que falta (Faro la necesita allí). */
function OpenWord({ lamp = false, onOpen }: { lamp?: boolean; onOpen: () => void }) {
  return (
    <button type="button" className="quick-word" data-lamp={lamp ? '' : undefined} title={t('quick.abrirEnFaroComo')} aria-keyshortcuts="Meta+Enter" onClick={onOpen}>
      {t('quick.abrirEnFaro')}
    </button>
  )
}

export function Quick() {
  const [offline, setOffline] = useState(false)
  const ready = useStore((s) => s.ready)
  const conn = useStore((s) => s.conn)
  const main = useStore((s) => s.agents.find((a) => a.role === 'main') ?? s.agents[0])
  const paused = useStore((s) => s.settings?.paused === true)
  const lang = useStore((s) => s.settings?.lang)
  const locale = useStore((s) => s.settings?.locale)

  const [turn, setTurn] = useState<Turn | null>(null)
  // De lo que escribe solo se sabe si hay algo y si es de lo que no sale de aquí: las palabras viven en el campo.
  const [filled, setFilled] = useState(false)
  const [guard, setGuard] = useState<Guard | null>(null)
  // Lo que el panel tiene que decirle. `unseen`: pasó con el panel ya escondido, y espera a que vuelva a abrirlo.
  const [said, setSaid] = useState<{ say: Say; why?: Why; unseen?: boolean } | null>(null)
  const [voice, setVoice] = useState<VoicePhase>('idle')

  const field = useRef<HTMLInputElement>(null)
  const meter = useRef<HTMLSpanElement>(null)
  const noteEl = useRef<HTMLParagraphElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const recorder = useRef<Recorder | null>(null)
  /** El audio de un dictado que no se pudo escribir, solo en memoria, mientras la línea que ofrece reintentarlo siga ahí. */
  const kept = useRef(new KeptTake())
  /** Cada dictado tiene su número: lo que llega de uno que ya se dejó no toca la línea. */
  const take = useRef(0)
  const busy = useRef(false)
  /** Cuándo dejó Faro de trabajar en lo que hay en pantalla. */
  const quiet = useRef(Date.now())
  /** Lo más alta que ha estado la ventana con esta respuesta. */
  const grown = useRef({ key: '', height: 0 })

  // ── Lo que responde (lo dibuja <Answer>; aquí solo lo que el faro y la ventana necesitan saber) ──

  const cid = turn?.conversationId
  const sentAt = turn?.at ?? 0
  const running = useStore((s) => (cid ? cid in s.running : false))
  const approvals = useStore((s) => (cid ? s.approvals.filter((a) => a.conversationId === cid).map((a) => a.tool) : []))
  const asks = useStore((s) => (cid ? asksInTurn(s.asks.filter(pendingNow), cid, sentAt) : 0))
  const handoff = useStore((s) => (cid ? !!pendingHandoff(s, cid) : false))
  const waitsOnHer = approvals.length > 0 || asks > 0 || handoff
  const key = turn ? `${turn.conversationId}:${turn.after}` : ''
  const note = quickNote({ guard, said: said?.say ?? null, paused })

  /** Lo que acaba de pasar, en la línea de debajo; si ella ya no está, espera a que vuelva. */
  const tell = (say: Say, why?: Why) => setSaid({ say, why, unseen: !document.hasFocus() })

  // ── La ventana ──

  /** Su propia conexión: esta página es una segunda ventana sobre el mismo servidor. */
  const connect = () => {
    setOffline(false)
    resolveConnection()
      .then((c) => (c ? attachClient(new FaroClient(c)) : setOffline(true)))
      .catch(() => setOffline(true))
  }

  useLayoutEffect(() => {
    // El grano del papel va por encima de la hoja del panel (styles/quick.css).
    document.documentElement.dataset.quick = ''
    document.title = t('quick.titulo')
  }, [])
  useEffect(() => {
    connect()
    // Un archivo soltado aquí no sustituye al panel por ese archivo.
    const stay = (e: Event) => e.preventDefault()
    window.addEventListener('dragover', stay)
    window.addEventListener('drop', stay)
    return () => {
      window.removeEventListener('dragover', stay)
      window.removeEventListener('drop', stay)
    }
  }, [])
  useEffect(() => {
    if (ready) setSaid((s) => (s?.say === 'waking' ? null : s))
  }, [ready])
  useEffect(() => followServerLanguage({ lang, locale }), [lang, locale])

  useEffect(() => {
    if (!running) quiet.current = Date.now()
  }, [running])

  const noteHeight = useHeightOf(noteEl, !!note)
  const turnHeight = useHeightOf(content, key)
  const height = quickHeight({ note: noteHeight, turn: turn ? turnHeight : null, floor: grown.current.key === key ? grown.current.height : 0 })
  useEffect(() => {
    grown.current = { key, height: key ? height : 0 }
    bridge()?.quickResize?.(height)
  }, [height, key])

  /** El campo vacío, y nada de lo que tenía en ninguna otra parte. */
  const wipe = () => {
    if (field.current) field.current.value = ''
    setFilled(false)
    setGuard(null)
  }

  const cancelVoice = () => {
    take.current++
    recorder.current?.cancel()
    recorder.current = null
    setVoice('idle')
  }

  const cancelFromControl = () => {
    // The panel keeps the same field mounted, hidden until the cancellation is committed.
    flushSync(cancelVoice)
    field.current?.focus({ preventScroll: true })
  }

  const hide = () => {
    cancelVoice()
    wipe()
    setSaid(null)
    bridge()?.quickHide?.()
  }

  const openInFaro = () => {
    cancelVoice()
    wipe()
    setSaid(null)
    bridge()?.openMain?.({ agentId: turn?.agentId ?? main?.id, conversationId: turn?.conversationId })
  }

  // Lo último de cada cosa, para lo que escucha desde fuera del dibujo (la app, el teclado, el foco).
  const latest = useRef({ turn, running, waitsOnHer, offline, hide, voice, cancelVoice, cancelFromControl, wipe, openInFaro, connect })
  latest.current = { turn, running, waitsOnHer, offline, hide, voice, cancelVoice, cancelFromControl, wipe, openInFaro, connect }
  const onOpen = useCallback(() => latest.current.openInFaro(), [])

  useEffect(
    () =>
      bridge()?.onQuickShown?.(() => {
        const now = latest.current
        // Una respuesta terminada hace rato se retira; nunca una en la que Faro trabaja o la espera a ella.
        if (now.turn && quickStale(quiet.current, now.running || now.waitsOnHer, Date.now())) setTurn(null)
        // Lo que pasó mientras no miraba (algo suyo que no llegó a salir) se dice ahora; lo demás ya lo vio.
        setSaid((s) => (s?.unseen ? { ...s, unseen: false } : null))
        // Si al arrancar no encontró a Faro, lo busca otra vez cada vez que ella abre el panel.
        if (now.offline && !hasClient()) now.connect()
        field.current?.focus()
      }),
    [],
  )

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing) return
      // Lo que se teclea va siempre a la línea, aunque el foco esté en la respuesta (⌘C sigue copiando de ella).
      // Sobre una palabra o el micrófono, el espacio es suyo: los pulsa.
      const on = document.activeElement
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && !recorder.current && on !== field.current && !(on instanceof HTMLButtonElement)) field.current?.focus()
      if (e.key !== 'Escape') return
      // Esc esconde el panel desde cualquier parte de él; mientras dicta, solo deja de escuchar.
      e.preventDefault()
      if (latest.current.voice !== 'idle') latest.current.cancelFromControl()
      else latest.current.hide()
    }
    // Sin el foco, la app lo esconde: el micrófono se apaga y lo que estaba a medio escribir no se queda.
    const onBlur = () => {
      latest.current.cancelVoice()
      latest.current.wipe()
      setSaid(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // ── Lo que sale ──

  /** Reanuda a Faro por la app (su menú y su bandeja lo saben al momento) o, sin ella, por el servidor. */
  const resume = async () => {
    const app = bridge()
    if (app?.setPaused) {
      const still = await app.setPaused(false)
      setState((s) => ({ settings: { ...s.settings, paused: !!still } }))
    } else await setPaused(false)
    if (getState().settings?.paused) throw new Error('paused')
  }

  const resumeOnly = () => {
    setSaid(null)
    void resume().catch(() => tell('noResume'))
  }

  const send = async () => {
    const el = field.current
    if (!el || busy.current) return
    const words = el.value.trim()
    if (!words) return
    // Lo que parece un secreto no se envía ni se queda: el campo se vacía y una frase dice dónde va.
    const secret = guardOf(words)
    if (secret) {
      wipe()
      return tell(secret)
    }
    if (!ready || !main) return tell(offline || conn === 'offline' ? 'offline' : 'waking')
    // Desde ↩ sus palabras ya no están en el campo: van de camino, y solo vuelven a él si no llegan a salir.
    busy.current = true
    wipe()
    setSaid(null)
    const before = turn
    const back = (say: 'unsent' | 'noResume', why?: Why) => {
      setTurn(before)
      // Vuelven a la línea solo si ella sigue aquí y no ha empezado a escribir otra cosa; si no, no se guardan.
      const here = document.hasFocus() && !el.value
      if (here) {
        el.value = words
        setFilled(true)
      }
      tell(say === 'unsent' && !here ? 'lost' : say, why)
    }
    try {
      // En pausa, ↩ es «Reanudar y enviar» (lo dice la línea de debajo): ella lo pidió.
      if (paused) {
        try {
          await resume()
        } catch {
          return back('noResume')
        }
      }
      const c = await api().get<{ id: string }>(`/api/agents/${main.id}/current`)
      // Cargada antes de enviar: lo que responda cae en el almacén según llega.
      if (needsLoad(c.id)) await loadMessages(c.id)
      // Una pregunta de Faro que solo admite sus botones está abierta ahí: nada escrito entra hasta responderla.
      if (getState().asks.some((a) => protectsConversation(a, c.id))) return tell('locked')
      const list = getState().messages[c.id] ?? []
      quiet.current = Date.now()
      const after = list[list.length - 1]?.seq ?? 0
      const requestId = crypto.randomUUID()
      setTurn({ requestId, agentId: main.id, conversationId: c.id, after, at: Date.now() })
      // Routed as words written in the trunk are: to the topic they belong to, not to whatever branch was last open
      // on another screen. The panel follows the answer there (seq is one count for every conversation).
      const routed = await sendRoutedMessage(c.id, { text: words, images: [], requestId }, { trunk: true })
      if (routed.ok) {
        if (routed.conversationId !== c.id) {
          if (needsLoad(routed.conversationId)) await loadMessages(routed.conversationId).catch(() => undefined)
          setTurn({ requestId, agentId: main.id, conversationId: routed.conversationId, after, at: Date.now() })
        }
        return
      }
      // No llegó. Aquí no hay burbuja con «Reintentar»: la suya se retira del almacén de esta ventana.
      const failed = getState().messages[c.id]?.findLast((m) => m.failed && m.id.startsWith('local:') && m.content === words)
      if (failed) dropLocal(c.id, failed.id)
      if (!failed?.refused) return back('unsent')
      // La Mac rechazó estas palabras: hay una pregunta que solo admite sus botones, y este panel aún no lo sabía.
      setTurn(before)
      tell('locked')
      void loadAsks()
    } catch (e) {
      // El porqué sale del código del servidor, nunca de su texto (puede repetir lo que ella escribió).
      back('unsent', whyOf(e))
    } finally {
      busy.current = false
    }
  }

  const onInput = () => {
    const value = field.current?.value ?? ''
    setFilled(!!value.trim())
    setGuard(guardOf(value))
    setSaid(null)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    if (e.metaKey) openInFaro()
    else void send()
  }

  // ── La voz ──

  const startVoice = async () => {
    if (recorder.current) return
    if (!ready) return tell(offline || conn === 'offline' ? 'offline' : 'waking')
    setSaid(null)
    const r = new Recorder()
    recorder.current = r
    setVoice('opening')
    try {
      const result = await r.start(
        (level) => meter.current?.style.setProperty('--level', String(Math.min(1, level * 6))),
        // The longest take: it ends and is written out as if she had stopped it (a tap leaves it listening until the next).
        () => recorder.current === r && void finishVoice(),
        () => { if (recorder.current === r) cancelVoice() },
      )
      if (result === 'permission-granted' && recorder.current === r) {
        recorder.current = null
        setVoice('idle')
        tell('micReady')
      } else if (recorder.current === r) setVoice('recording')
    } catch {
      r.cancel()
      // Si ya lo había dejado (Esc, el panel escondido), no hay nada que decir.
      if (recorder.current !== r) return
      recorder.current = null
      setVoice('idle')
      tell('noMic')
    }
  }

  const finishVoice = async () => {
    const r = recorder.current
    if (!r) return
    recorder.current = null
    const mine = ++take.current
    const heard = r.stop()
    if (!heard) {
      setVoice('idle')
      return tell('unheard')
    }
    await writeDown(heard, mine)
  }

  /** Escribe un dictado: la primera vez o tras un fallo (lo que no se pudo escribir guarda su audio para reintentarlo). */
  const writeDown = async (heard: Take, mine: number) => {
    setVoice('transcribing')
    try {
      const write = (audio: string) => quickTranscribe(audio, cid, main?.id, (id) => api().get<{ id: string }>(`/api/agents/${id}/current`), transcribe, () => mine === take.current)
      const done = await dictate(kept.current, heard, cid, write, () => mine === take.current)
      // Se fue mientras se escribía (Esc, el panel escondido): lo dictado no espera en ninguna parte.
      if ('gone' in done) return
      if ('failed' in done) return tell('voiceFailed', whyOf(done.failed))
      const el = field.current
      // Lo dictado espera en la línea, detrás de lo que ya había: ↩ lo envía, nunca la voz por sí sola.
      const next = withDictation(el?.value ?? '', done.said)
      const secret = next === null ? null : guardOf(done.said) || guardOf(next)
      if (next === null) tell('noWords')
      else if (secret) {
        // No introducir lo dictado ni borrar el borrador previo que se pueda conservar.
        if (guardOf(el?.value ?? '')) wipe()
        tell(secret)
      } else if (el) {
        el.value = next
        setFilled(true)
      }
    } catch (e) {
      if (mine === take.current) tell('voiceFailed', whyOf(e))
    } finally {
      if (mine === take.current) setVoice('idle')
    }
  }

  const retryVoice = () => {
    if (voice !== 'idle') return
    const again = kept.current.takeOut(cid)
    setSaid(null)
    if (again) void writeDown(again, ++take.current)
  }

  const discardVoice = () => {
    kept.current.drop()
    setSaid(null)
  }

  // El audio espera solo mientras la línea que ofrece reintentarlo siga a la vista: otra frase, esconder el panel o
  // abrir en Faro lo sueltan.
  useEffect(() => {
    if (said?.say !== 'voiceFailed') kept.current.drop()
  }, [said])
  // Y tampoco sobrevive a otra conversación (una respuesta vieja que se retira, otra pregunta): el reintento solo
  // devuelve el audio desde donde se dijo, así que no se ofrece desde otra parte.
  useEffect(() => {
    if (!kept.current.heldIn(cid)) kept.current.drop()
    return () => {
      take.current++
      recorder.current?.cancel()
      recorder.current = null
      setVoice('idle')
    }
  }, [cid])

  // Al volver de la voz, el cursor está otra vez en la línea, al final de lo que hay.
  useEffect(() => {
    const el = field.current
    if (voice !== 'idle' || !el || !document.hasFocus()) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [voice])

  const mic = useDictationButton(voice, startVoice, finishVoice, cancelVoice, () => recorder.current?.awaitingPermission === true)

  // ── Lo que se ve ──

  // La luz dice la verdad: encendida si Faro está despierto y al alcance; gira más viva mientras responde, no
  // mientras la espera a ella.
  const lit = ready && !paused && !offline && conn !== 'offline'
  const atWork = lit && ((running && !waitsOnHer) || voice === 'transcribing')

  return (
    <main className="quick-panel" data-open={turn ? '' : undefined} aria-label={t('quick.titulo')}>
      <div className="quick-bar">
        <Lighthouse size={60} lit={lit} working={atWork} />
        <div className="quick-ask">
          {/* Sin `value`: lo que escribe no pasa por el estado. Sigue montado mientras dicta, para no perderlo. */}
          <input
            ref={field}
            className="quick-field"
            type="text"
            hidden={voice !== 'idle'}
            placeholder={t('quick.pregunta')}
            aria-label={t('quick.campo')}
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={100_000}
            enterKeyHint="send"
            onInput={onInput}
            onKeyDown={onKeyDown}
          />
          {voice !== 'idle' && (
            <p className="quick-voice" role="status">
              <span ref={meter} className="quick-meter" data-recording={voice === 'recording' || undefined} aria-hidden="true" />
              {voice === 'opening' ? t('chat.abriendoMicrofono') : voice === 'recording' ? t('chat.teEscucho') : t('chat.escribiendoLoQueDijiste')}
            </p>
          )}
        </div>
        {voice !== 'idle' && <button type="button" className="quick-mic quick-cancel" onClick={cancelFromControl} aria-label={t('chat.cancelar')} title={t('chat.cancelar')}>
          <Icon name="close" size={18} />
        </button>}
        <button
          type="button"
          className="quick-mic"
          aria-label={voice === 'recording' ? t('quick.terminarDictado') : t('quick.dictar')}
          title={voice === 'recording' ? t('quick.terminarDictado') : t('quick.dictarComo')}
          aria-pressed={voice === 'recording'}
          disabled={voice === 'transcribing'}
          {...mic}
          onContextMenu={(e) => e.preventDefault()}
        >
          {voice === 'recording' ? t('chat.finDictado') : <Icon name="mic" size={18} />}
        </button>
      </div>

      <div className="quick-live" role="status" aria-live="polite">
        {note && (
          <p ref={noteEl} className="quick-note">
            {note.say === 'voiceFailed' ? t('chat.noPudeEscribirLoQueDijiste') : t(SAYS[note.say])}
            {(note.say === 'unsent' || note.say === 'lost' || note.say === 'voiceFailed') && said?.why && <span className="quick-why"> · {t(WHY[said.why])}</span>}
            {note.say === 'voiceFailed' && voice === 'idle' && kept.current.heldIn(cid) && (
              <>
                <button type="button" className="quick-word" onClick={retryVoice}>
                  {t('chat.reintentarDictado')}
                </button>
                <button type="button" className="quick-word" onClick={discardVoice}>
                  {t('chat.descartarDictado')}
                </button>
              </>
            )}
            {note.say === 'paused' && (
              <button type="button" className="quick-word" onClick={filled ? () => void send() : resumeOnly}>
                {filled ? t('quick.reanudarYEnviar') : t('quick.reanudar')}
              </button>
            )}
            {/* Con una respuesta en pantalla, «Abrir en Faro» ya está al pie. */}
            {note.open && !turn && <OpenWord onOpen={onOpen} />}
          </p>
        )}
      </div>

      {/* An answer that breaks while it is drawn leaves the panel, and the way to it in Faro, in place (ui/Safe.tsx). */}
      {turn && (
        <Safe key={key} fallback={<section className="quick-answer"><div className="quick-foot"><OpenWord onOpen={onOpen} /></div></section>}>
          <Answer turn={turn} running={running} approvals={approvals} asks={asks} handoff={handoff} content={content} onOpen={onOpen} />
        </Safe>
      )}
    </main>
  )
}

/**
 * Lo que responde a una pregunta: lo que ella preguntó, la línea de lo que Faro hace o hizo, su respuesta y, al
 * pie, «Abrir en Faro» (con la frase de que la necesita allí, si es el caso). Solo este trozo se vuelve a dibujar
 * mientras Faro escribe.
 */
const Answer = memo(function Answer({
  turn,
  running,
  approvals,
  asks,
  handoff,
  content,
  onOpen,
}: {
  turn: Turn
  running: boolean
  /** Las herramientas de los permisos que esperan en esta conversación. */
  approvals: string[]
  /** Cuántas preguntas con botones de este turno esperan. */
  asks: number
  handoff: boolean
  /** Lo que mide la respuesta lo lee el panel, para pedir el alto de la ventana. */
  content: RefObject<HTMLDivElement | null>
  onOpen: () => void
}) {
  const cid = turn.conversationId
  const messages = useStore((s) => s.messages[cid])
  const draft = useStore((s) => (cid in s.running ? s.drafts[cid] : undefined))
  const since = useStore((s) => s.runStarts[cid])
  const error = useStore((s) => s.errors[cid] || '')
  const sent = useStore((s) => s.sent)
  const names = useConnectorNames()
  const now = useNow(running, 5000)
  const lastAt = Math.max(draft?.at ?? 0, since ?? 0)
  const long = running && lastAt > 0 && now - lastAt > 20_000

  const view = useMemo(
    () => quickTurn({ conversationId: cid, messages: (messages ?? []) as ChatMessage[], after: turn.after, requestId: turn.requestId, running, draft, error, approvals, asks, handoff, long, midTurn: (m) => !!sent[m.id]?.midTurn, names }),
    [cid, messages, turn.after, turn.requestId, running, draft, error, approvals, asks, handoff, long, sent, names],
  )
  const sentHere = messages?.find(m => m.requestId === turn.requestId)
  const line = useSteady(view.line ?? NO_LINE, view.working ? 700 : 0)

  const scroller = useRef<HTMLDivElement>(null)
  const tail = useRef<HTMLDivElement>(null)
  const { onScroll, herInput } = useFollowEnd({ scroller, content, tail, hold: running, resetKey: cid })

  return (
    <section className="quick-answer" aria-label={t('quick.respuesta')}>
      <div
        ref={scroller}
        className="quick-turn"
        tabIndex={-1}
        onScroll={onScroll}
        onWheel={herInput}
        onPointerDown={(e) => e.target === e.currentTarget && herInput()}
        onKeyDown={(e) => ['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) && herInput()}
      >
        <div ref={content} className="quick-turn-in" aria-live="polite" aria-busy={running}>
          {view.question && <p className="quick-asked">{view.question}</p>}
          {view.queued && <p className="quick-line">{t(sentHere?.pending ? 'chat.enviando' : 'quick.enCola')}</p>}
          {sentHere?.steering && (sentHere.queued || sentHere.steering === 'incorporated') && <p className="quick-line"><QueueSteering key={sentHere.id} message={sentHere} /></p>}
          {line.text && (
            <p key={line.key} className="quick-line">
              {line.text}
              {line.note && <span className="quick-why"> · {line.note}</span>}
            </p>
          )}
          {view.answers.map((answer, i) => (
            <Prose key={i} text={answer} writing={view.writing && i === view.answers.length - 1} className="quick-prose" />
          ))}
          {view.more && <p className="quick-line">{t('quick.hayMas')}</p>}
          {view.failed && (
            <p className="quick-failed selectable" role="alert">
              {view.failed}
            </p>
          )}
        </div>
        <div ref={tail} className="quick-tail" aria-hidden="true" />
      </div>
      <div className="quick-foot">
        {view.needs && (
          <p className="quick-needs" role="status">
            {t(NEEDS[view.needs])}
          </p>
        )}
        <OpenWord lamp={!!view.needs} onOpen={onOpen} />
      </div>
    </section>
  )
})
