import { useEffect, useRef, useState, type FormEvent } from 'react'
import { heldWhy } from '../api/browser-control.ts'
import { ownWords } from '../api/failed.ts'
import { defaultReturnMode, returnActiveHandoff } from '../api/handoffs.ts'
import { openTarget } from '../api/notifications.ts'
import { haptic, mobileLayout, platform } from '../api/platform.ts'
import { api, sendCode, sendMessage, setHandoffs, useStore, type ActiveHandoff } from '../api/store.ts'
import { codePlace, type CodeWait } from '../api/codes.ts'
import { codeGiven } from '../../../shared/code-given.ts'
import type { HandoffReturnMode } from '../../../shared/handoffs.ts'
import { InkConfirm } from '../art/AnswerArt.tsx'
import { visible } from '../components/approval-words.ts'
import { holdCard, liveSite, ownSentence, returnBrowser, returnMac, sentence } from '../components/chat/live.ts'
import { pendingHandoff } from '../components/chat/steps.ts'
import { siteLabel } from '../components/site.ts'
import { t } from '../i18n/index.ts'
import { BrowserStage, canTakeMac, MacStage, useLiveRoom, useMacSession, type StageHandle } from './Live.tsx'

/*
 * «Te toca»: Faro handed her its browser window (or the Mac) and waits to get it back. It comes only from the
 * server's picture of who holds what (api/browser-control.ts), never from old messages, so a handback this app
 * missed cannot leave it showing.
 *
 *  - The page is here, on the Mac exactly as on the iPhone: Faro's browser window is never on the Mac's screen. Her
 *    taps and typing in the picture go to the real window.
 *  - «Listo, sigue» gives it back and the run goes on. It returns the very hold this card was drawn with.
 *  - Or she says it in her own words («no me llega el código», «ya entré, pero pide otra cosa»): the line under the
 *    button sends them to Faro and gives the control back with them (`Say`). «Listo» alone told Faro nothing.
 *  - The same card, as «Tienes el control», stays under the thread for a window she took herself from the live
 *    picture and still holds once that turn is over (components/chat/live.ts holdCard): there is always a way to
 *    give it back.
 *  - When it asks for a verification code, a one-line box for it (`CodeBox`): what she types goes straight into that
 *    page's or app's code field, never to Faro's words, and the control goes back with it. A step that waits for a
 *    code with no «Te toca» (browser_code, mac_code) has a card of its own with the same box (`CodeTurn`).
 *
 * The site named on the card is the server's (the window's own address, or — before the page is seen — the site
 * noted when it was handed over): never anything the page wrote. Over the page itself it is written again, on the
 * picture's top edge (chat/Live.tsx), where it stays while she types.
 */
export function Handoff({ conversationId }: { conversationId: string }) {
  const handoff = useStore((s) => pendingHandoff(s, conversationId))
  // She may also hold the window without a handoff (she took it from the live picture): Faro waits just the same.
  const taken = useStore((s) => heldWhy(s.control, conversationId) === 'person')
  const macTaken = useStore((s) => s.macHeld === conversationId)
  const running = useStore((s) => conversationId in s.running)
  const code = useStore((s) => s.codes?.[conversationId])
  if (handoff?.where === 'mac') return <MacTurn key={conversationId} conversationId={conversationId} reason={handoff.reason} code={code?.surface === 'mac' ? code : undefined} />
  if (holdCard({ running, handoff: !!handoff, taken })) return <BrowserTurn key={conversationId} conversationId={conversationId} reason={handoff?.reason} turn={!!handoff} code={code?.surface === 'browser' ? code : undefined} />
  if (code?.kind === 'field') return <CodeTurn key={code.id} conversationId={conversationId} wait={code} />
  if (holdCard({ running, handoff: false, taken: macTaken })) return <MacHeld key={conversationId} conversationId={conversationId} />
  return null
}

/**
 * A one-line box for the code a page or an app waits for. What she types goes straight there (never to Faro's words;
 * the thread shows her bubble masked), and then `then` runs (under «Te toca», the control goes back). On her iPhone
 * the keyboard offers the code that just arrived by SMS.
 */
function CodeBox({ conversationId, wait, then }: { conversationId: string; wait: CodeWait; then?: () => Promise<void> }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const put = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy || !code.trim()) return
    const value = codeGiven(code)
    if (!value) return setError(t('chat.codigoNoParece'))
    setBusy(true)
    setError('')
    try {
      await sendCode(conversationId, value, wait.id)
      setCode('')
      void haptic('success')
      await then?.()
    } catch (err) {
      void haptic('warning')
      setError(ownWords(err, 'chat.codigoNoLlego'))
    } finally {
      setBusy(false)
    }
  }
  const place = visible(codePlace(wait))
  return (
    <>
      <form className="ask-say ask-code" onSubmit={(e) => void put(e)}>
        <input
          type="text"
          value={code}
          onChange={(e) => {
            setCode(e.target.value)
            setError('')
          }}
          placeholder={t('chat.codigoAqui')}
          aria-label={t('chat.codigoAquiPara', { place })}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="send"
          maxLength={24}
          disabled={busy}
          data-1p-ignore=""
          data-lpignore="true"
        />
        <button type="submit" className="link" disabled={busy || !code.trim()}>
          {t('chat.ponerCodigo')}
        </button>
      </form>
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/** A step waits for a code with no «Te toca» (browser_code, mac_code): where, what Faro does meanwhile, and the box. */
function CodeTurn({ conversationId, wait }: { conversationId: string; wait: CodeWait }) {
  const place = visible(codePlace(wait))
  return (
    <article className="ask handoff" aria-label={t('chat.teToca')}>
      <p className="ask-who">{t('chat.teToca')}</p>
      <p className="ask-what selectable">{t(wait.web ? 'chat.codigoParaSite' : 'chat.codigoParaApp', { place })}</p>
      <p className="ask-why">{t(wait.looking ? 'chat.codigoLoBusco' : 'chat.codigoEscribelo')}</p>
      <CodeBox conversationId={conversationId} wait={wait} />
    </article>
  )
}

/**
 * Her words with the control: what she writes goes to Faro as her message, then the control goes back. The message
 * goes first, so it is waiting in the turn's queue and is the first thing Faro reads when it takes over again; sent
 * after, Faro could already be acting without having read it. If the message does not go, the control stays hers.
 */
function Say({ conversationId, busy, giveBack }: { conversationId: string; busy: boolean; giveBack: () => Promise<void> }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const say = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const words = text.trim()
    if (!words || sending || busy) return
    setSending(true)
    try {
      if (!(await sendMessage(conversationId, { text: words, images: [] }))) return
      setText('')
      await giveBack()
    } finally {
      setSending(false)
    }
  }
  return (
    <form className="ask-say" onSubmit={(e) => void say(e)}>
      <input
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t('chat.teTocaDileAlgo')}
        aria-label={t('chat.teTocaDileAlgo')}
        enterKeyHint="send"
        autoComplete="off"
        disabled={busy || sending}
      />
      <button type="submit" className="link" disabled={busy || sending || !text.trim()}>
        {t('chat.teTocaEnviar')}
      </button>
    </form>
  )
}

/** The Mac she took from the live picture and still holds once that turn is over: its window, and the way back. */
function MacHeld({ conversationId }: { conversationId: string }) {
  const { session, view } = useMacSession(conversationId, true, false)
  const app = view.frame?.app ?? view.status?.app
  // Held from here: this view's hold goes back (a refusal is said beside the picture). Held from another of her
  // devices: taken here first, which is what the Mac asks before it gives itself back.
  const giveBack = () => void (view.held ? session.action('return') : session.action('take')).then((ok) => void haptic(ok ? 'success' : 'warning'))
  return (
    <article className="ask handoff" aria-label={t('chat.tienesElControlCorto')} aria-busy={view.busy}>
      <p className="ask-who">{t('chat.tienesElControlCorto')}</p>
      <p className="ask-what selectable">{t('chat.tienesMiMac')}</p>
      <p className="ask-why">{app ? t('chat.enTuMacApp', { app: visible(app) }) : t('chat.enTuMac')}</p>
      <MacStage session={session} view={view} />
      <div className="ask-answers">
        <button type="button" className="btn primary" disabled={view.busy || !view.online || (!view.held && !canTakeMac(view))} onClick={giveBack}>
          {view.held || !view.elsewhere ? t('chat.devolverElControl') : t('chat.tomarElControl')}
        </button>
      </div>
    </article>
  )
}

function BrowserTurn({ conversationId, reason, turn, code }: { conversationId: string; reason?: string; turn: boolean; code?: CodeWait }) {
  const control = useStore((s) => s.control[conversationId])
  // The page is shown at once: what she is asked to do is there, not behind a button.
  const [here, setHere] = useState(true)
  const url = useStore((s) => (here ? s.frames[conversationId]?.url : undefined))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const stage = useRef<StageHandle | null>(null)
  const card = useRef<HTMLElement>(null)
  // On the phone the page she drives takes the room the thread has (styles/live.css `.fill`).
  const fill = mobileLayout && here
  const room = useLiveRoom(card, fill)
  // The hold as this card shows it: «Listo, sigue» answers for this one, never for a newer one she has not seen.
  const controlId = control?.controlId
  const { site, secure, blank } = liveSite(url, control?.site)

  const giveBack = async () => {
    if (busy) return
    // Nothing of hers still on its way reaches the page after she says she is done.
    stage.current?.cancel()
    setBusy(true)
    setError('')
    try {
      await returnBrowser(api().post, conversationId, controlId)
      void haptic('success')
    } catch (e) {
      void haptic('warning')
      setError(ownWords(e, 'chat.noPudeDevolverla'))
    } finally {
      setBusy(false)
    }
  }
  const label = turn ? t('chat.teToca') : t('chat.tienesElControlCorto')
  return (
    <article ref={card} className={`ask handoff${fill ? ' fill' : ''}`} style={room} aria-label={label} aria-busy={busy}>
      <p className="ask-who">{label}</p>
      <p className="ask-what selectable">{turn ? (reason ? visible(sentence(reason)) : t('chat.teTocaNavegador')) : t('chat.tienesMiVentana')}</p>
      <p className="ask-why">
        {/* A page with no address is said to be that: never the site noted when the window was handed over. */}
        {blank ? t('chat.enPaginaSinDireccion') : site ? t('chat.enElNavegadorSite', { site: visible(siteLabel(site, 60)) }) : t('chat.enElNavegador')}
        {url && site && !secure ? ` · ${t('chat.sinCifrar')}` : ''}
      </p>
      {/* A site Faro does not know, reached after reading something from outside: said before she types anything. */}
      {control?.newSite && (
        <p className="ask-note" role="note">
          {t('chat.sitioNuevo')}
        </p>
      )}
      {here && <BrowserStage conversationId={conversationId} controlId={controlId} busy={busy} handle={stage} />}
      <div className="ask-answers">
        <button type="button" className="btn primary" disabled={busy} onClick={() => void giveBack()}>
          {turn ? t('chat.listoSigue') : t('chat.devolverElControl')}
        </button>
        <button type="button" className="link live-switch" aria-expanded={here} onClick={() => setHere(!here)}>
          {here ? t('chat.cerrarLaVista') : t('chat.verLaPagina')}
        </button>
      </div>
      {code?.kind === 'handoff' && <CodeBox conversationId={conversationId} wait={code} then={giveBack} />}
      {turn && <Say conversationId={conversationId} busy={busy} giveBack={giveBack} />}
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </article>
  )
}

function MacTurn({ conversationId, reason, code }: { conversationId: string; reason?: string; code?: CodeWait }) {
  // On the Mac itself the app's own window is in front of her; from another device she can see it here and use it.
  const away = platform !== 'desktop'
  const [here, setHere] = useState(false)
  const { session, view } = useMacSession(conversationId, here, false, true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const app = here ? (view.frame?.app ?? view.status?.app) : undefined

  const giveBack = async () => {
    if (busy) return
    session.cancelPendingTake()
    setBusy(true)
    setError('')
    try {
      // Held from this card's picture: that hold goes back (its refusal is said beside the picture). Otherwise the
      // Mac's own hold is taken and given back, which is what lets Faro go on.
      if (here && view.held) {
        if (await session.action('return')) void haptic('success')
      } else {
        await returnMac(api(), conversationId)
        void haptic('success')
      }
    } catch (e) {
      void haptic('warning')
      setError(ownSentence(e) ?? t('chat.macNoPudeDevolverla'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="ask handoff" aria-label={t('chat.teToca')} aria-busy={busy}>
      <p className="ask-who">{t('chat.teToca')}</p>
      <p className="ask-what selectable">{reason ? visible(sentence(reason)) : t('chat.teTocaMac')}</p>
      <p className="ask-why">{app ? t('chat.enTuMacApp', { app: visible(app) }) : t('chat.enTuMac')}</p>
      {away && !here && <p className="ask-why">{t('chat.macPausaRemota')}</p>}
      {here && <MacStage session={session} view={view} />}
      <div className="ask-answers">
        {away && !here && (
          <button type="button" className="btn primary" onClick={() => setHere(true)}>
            {t('chat.usarMacDesdeAqui')}
          </button>
        )}
        <button type="button" className={`btn${here || !away ? ' primary' : ''}`} disabled={busy || view.busy} onClick={() => void giveBack()}>
          {t('chat.listoSigue')}
        </button>
        {here && !view.held && (
          <button type="button" className="btn" disabled={!canTakeMac(view)} onClick={() => void session.action('take')}>
            {t('chat.tomarElControl')}
          </button>
        )}
        {here && (
          <button type="button" className="link live-switch" aria-expanded={true} onClick={() => setHere(false)}>
            {t('chat.cerrarLaVista')}
          </button>
        )}
      </div>
      {code?.kind === 'handoff' && <CodeBox conversationId={conversationId} wait={code} then={giveBack} />}
      <Say conversationId={conversationId} busy={busy || view.busy} giveBack={giveBack} />
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </article>
  )
}

/** Human-readable description of an active Browser or Mac hold (C2). */
export function handoffLabel(h: ActiveHandoff): string {
  if (h.surface === 'browser') {
    const site = h.site ? visible(siteLabel(h.site, 44)) : ''
    if (site) return t(h.stale ? 'chat.controlNavegadorLargoSitio' : 'chat.controlNavegadorSitio', { site })
    return t(h.stale ? 'chat.controlNavegadorLargo' : 'chat.controlNavegador')
  }
  const app = h.app ? visible(h.app) : ''
  if (app) return t(h.stale ? 'chat.controlMacLargoApp' : 'chat.controlMacApp', { app })
  return t(h.stale ? 'chat.controlMacLargo' : 'chat.controlMac')
}

/**
 * Discreet actionable strip shown when Browser or Mac control is still held (C2).
 * Renders nothing when no control is held (except a brief ink-and-watercolour confirmation right after returning).
 * Always submits the `controlId` bound to the rendered `ActiveHandoff` so server-side fencing guards against races (409).
 */
export function HeldControlBar({
  currentConversationId,
  inBitacora = false,
  onConfirming,
}: {
  currentConversationId?: string
  inBitacora?: boolean
  /** Keeps a parent wrapper mounted while the brief «Control devuelto» InkConfirm finishes. */
  onConfirming?: (showing: boolean) => void
}) {
  const handoffs = useStore((s) => s.handoffs ?? [])
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const [returned, setReturned] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const onConfirmingRef = useRef(onConfirming)
  onConfirmingRef.current = onConfirming
  const handoffsKey = handoffs.map((h) => `${h.surface}:${h.conversationId}:${h.controlId ?? ''}`).join('|')

  useEffect(() => () => {
    clearTimeout(timer.current)
    onConfirmingRef.current?.(false)
  }, [])

  // Clear stale error whenever the active handoffs change or clear so an old alert never lingers on a future hold.
  useEffect(() => {
    setError('')
  }, [handoffsKey])

  const giveBack = async (h: ActiveHandoff, mode: HandoffReturnMode) => {
    const key = `${h.surface}:${h.conversationId}:${h.controlId ?? ''}`
    if (busyRef.current) return
    busyRef.current = true
    setBusyKey(key)
    setError('')
    try {
      const res = await returnActiveHandoff(api().post, { surface: h.surface, conversationId: h.conversationId, controlId: h.controlId }, mode)
      onConfirmingRef.current?.(true)
      setReturned(t('chat.controlDevuelto'))
      clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        setReturned('')
        onConfirmingRef.current?.(false)
      }, 1800)
      if (Array.isArray(res?.handoffs)) setHandoffs(res.handoffs)
      void haptic('success')
    } catch (e) {
      void haptic('warning')
      clearTimeout(timer.current)
      setReturned('')
      onConfirmingRef.current?.(false)
      setError(ownSentence(e) ?? ownWords(e, h.surface === 'mac' ? 'chat.macNoPudeDevolverla' : 'chat.noPudeDevolverla'))
      // A 409 means the hold changed or was released elsewhere: await resync BEFORE releasing busy.
      try {
        const fresh = await api().get<{ handoffs?: ActiveHandoff[] }>('/api/handoffs')
        if (Array.isArray(fresh?.handoffs)) setHandoffs(fresh.handoffs)
      } catch {}
    } finally {
      busyRef.current = false
      setBusyKey(null)
    }
  }

  if (!handoffs.length) {
    if (!returned) return null
    return (
      <div className={`handoff-bar handoff-bar-done${inBitacora ? ' in-bt' : ''}`}>
        <InkConfirm act="returned" label={returned} />
      </div>
    )
  }

  return (
    <section id={inBitacora ? 'bt-handoff' : undefined} className={`handoff-bar${inBitacora ? ' in-bt' : ''}`} aria-label={t('chat.controlRetenido')}>
      <ul className="handoff-bar-list">
        {handoffs.map((h) => {
          const key = `${h.surface}:${h.conversationId}:${h.controlId ?? ''}`
          const busy = busyKey === key
          const showOpen = !!h.agentId && h.conversationId !== currentConversationId
          const mode = defaultReturnMode(h)
          return (
            <li key={key} className={`handoff-bar-item${h.stale ? ' is-stale' : ''}`}>
              <span className="handoff-bar-dot" aria-hidden="true" />
              <div className="handoff-bar-copy">
                <p className="handoff-bar-title">{handoffLabel(h)}</p>
                {h.why && <p className="handoff-bar-why">{visible(sentence(h.why))}</p>}
              </div>
              <div className="handoff-bar-acts">
                {showOpen && (
                  <button
                    type="button"
                    className="link handoff-open"
                    onClick={() => openTarget({ kind: 'conversation', agentId: h.agentId!, conversationId: h.conversationId, live: h.surface === 'browser' })}
                  >
                    {t('chat.verConversacion')}
                  </button>
                )}
                {h.reason === 'handoff' && h.canReturn && h.canRelease && (
                  <button type="button" className="link handoff-release" disabled={busy || !!busyKey} onClick={() => void giveBack(h, 'release')}>
                    {t('chat.soltarControl')}
                  </button>
                )}
                <button type="button" className="btn primary handoff-return" disabled={busy || !!busyKey} onClick={() => void giveBack(h, mode)}>
                  {t('chat.devolverControlCorto')}
                </button>
              </div>
            </li>
          )
        })}
      </ul>
      {returned && <InkConfirm act="returned" label={returned} className="handoff-bar-confirm" />}
      {error && (
        <p className="ask-error handoff-bar-err" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
