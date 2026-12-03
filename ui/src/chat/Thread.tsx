import { redditCommentIdentity } from '../../../shared/reddit-comment.ts'
import { articleDates } from '../../../shared/article-dates.ts'
import { useArticleMeta } from './article-meta.ts'
import { memo, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { pendingNow } from '../api/asks.ts'
import { openExternal } from '../api/platform.ts'
import { api, dropLocal, useStore, type Draft, type Message } from '../api/store.ts'
import { onSpeaking, speak, stopSpeaking } from '../api/voice.ts'
import { keyedApproval } from '../components/approval-model.ts'
import type { ToolName } from '../components/chat/steps.ts'
import type { LoginPrefill } from '../components/chat/vault-create.ts'
import { docRefs } from '../components/chat/attach.ts'
import { holdInertOutside, topModal } from '../components/inert.ts'
import { peekOf, readStretch, sourcesOf, threadRows, type Peek, type Row, type Source } from '../components/chat/thread.ts'
import { stretchLabel, type ChatMessage, type Stretch } from '../components/chat/turn.ts'
import { visualAsks } from '../components/chat/visual/read.ts'
import { clock } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { AskCard } from '../ui/AskCard.tsx'
import { SafePermission } from '../ui/SafePermission.tsx'
import { Safe } from '../ui/Safe.tsx'
import { Handoff } from './Handoff.tsx'
import { QueueSteering, queuedActionLabel } from './QueueSteering.tsx'
import { useConnectorNames } from './hooks.ts'
import { Docs, Pictures, type PictureRef } from './Media.tsx'
import { AccountRequests, ChatLogin, ProtonKey, ProviderKey, TakenWhole } from './Private.tsx'
import { VisualContext, type VisualMessage } from './context.ts'
import { Prose } from './Prose.tsx'
import { RefChips } from './RefChips.tsx'
import { canShare, copyText, plainAnswer, shareText } from '../components/take.ts'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { ControlArt } from '../art/ControlArt.tsx'
import { Mark } from '../art/Marks.tsx'
import { brandOfAddress } from '../art/marks.ts'
import { useReader } from './Reader.tsx'
import { Visual } from './Visual.tsx'
import { WorkLine } from './WorkLine.tsx'

/*
 * The conversation: what she says on the right, on sunk paper; what Faro says as text on the paper, with one calm
 * line over it for what it did. Under the last turn, whatever waits for her hand (a permission, a question, the
 * browser handed over, a private form), and then what she has sent that Faro has not taken in yet.
 *
 * What is drawn and in which order is decided in components/chat/thread.ts. Here every row is memoised on the
 * messages it is made of, and only the turn at work reads the reply in flight: while Faro writes, sixty times a
 * second, one row is drawn again and the rest of the conversation is not touched.
 */

const sameList = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i])

// ── Hers ──────────────────────────────────────────────────────────────────────────────────────────────────

type RetryBubble = (conversationId: string, localId: string) => Promise<void>

const HerBubble = memo(function HerBubble({ m, waits, conversationId, onRetry }: { m: ChatMessage; waits?: boolean; conversationId: string; onRetry: RetryBubble }) {
  const [busy, setBusy] = useState(false)
  // The pictures she attached, as she attached them: kept while the stored copies are fetched.
  const previews = useRef<(string | undefined)[]>([])
  const images = ((m.images ?? []) as PictureRef[]).map((img, i) => {
    if (img.preview) previews.current[i] = img.preview
    return img.preview || !previews.current[i] ? img : { ...img, preview: previews.current[i] }
  })
  // «held», not «waiting»: `.waiting` is the full-screen page shown while Faro connects (bitacora.css), and a bubble
  // with that class became a fixed layer over the whole chat — its words on top of everything, off the screen's edge.
  const state = m.failed ? 'failed' : waits ? 'held' : m.pending ? 'sending' : ''
  const remove = async () => {
    if (m.id.startsWith('local:')) return dropLocal(conversationId, m.id)
    setBusy(true)
    // Taken out of the queue, it leaves the thread by itself (`message.updated`, hidden).
    await api()
      .del(`/api/conversations/${conversationId}/queue/${m.id}`)
      .catch(() => undefined)
    setBusy(false)
  }
  return (
    <div className={`row hers${state ? ` ${state}` : ''}`}>
      {/* What waits for Faro is said once, over the first of them (chat.css hides it on the ones that follow). */}
      {waits && !m.failed && (
        <p className="hers-wait">
          <span className="hers-wait-dot" aria-hidden="true" />
          {m.pending ? t('chat.enviando') : t('chat.enEspera')}
        </p>
      )}
      <div className="said hers">
        <Pictures images={images} hers />
        <Docs docs={docRefs(m.files)} />
        {m.content && <span className="selectable">{m.content}</span>}
        {/* What she pointed to with it: the cards, the passages, Faro's words; a touch opens each one again. */}
        {m.refs && m.refs.length > 0 && <RefChips refs={m.refs} />}
      </div>
      {/* A code she gave for a page or an app: masked, and where it went. */}
      {m.codePlace && <p className="hers-note">{t('chat.codigoPuestoEn', { place: m.codePlace })}</p>}
      {m.steering === 'incorporated' && !m.queued && <p className="hers-note"><QueueSteering message={m} /></p>}
      {(m.failed || m.queued) && (
        <p className="hers-note" role={m.failed ? 'alert' : undefined}>
          {m.failed && t('chat.noSeEnvio')}
          {m.failed && (
            <button type="button" className="link" onClick={() => void onRetry(conversationId, m.id)}>
              {t('ui.reintentar')}
            </button>
          )}
          {m.queued && <QueueSteering message={m} disabled={busy} onBusy={setBusy} />}
          {m.steering !== 'incorporated' && <button type="button" className="link queue-action" aria-label={queuedActionLabel(t('chat.quitar'), m)} disabled={busy} onClick={() => void remove()}>
            {t('chat.quitar')}
          </button>}
        </p>
      )}
    </div>
  )
})

// ── Faro's ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Under an answer, three small drawings (art/AnswerArt.tsx) whose names are the words: «Copiar», «Compartir» where
 * the device shares, and «Escuchar» (the answer read aloud by the configured voice; one voice at a time:
 * api/voice.ts). Copied, the sheets become a tick for a moment; while it reads, the horn is a square that stops it.
 */
function Listen({ text, id, conversationId }: { text: string; id: string; conversationId: string }) {
  const [playing, setPlaying] = useState(false)
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  useEffect(() => {
    if (copied === null) return
    const back = window.setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(back)
  }, [copied])
  // Another answer started speaking: this one's request, if it was still on its way, will never play.
  useEffect(() => onSpeaking((key) => (setPlaying(key === id), key && key !== id && setAsking(false))), [id])
  const toggle = async () => {
    setFailed(false)
    if (playing || asking) {
      setAsking(false)
      return stopSpeaking()
    }
    setAsking(true)
    try {
      await speak(text, id, conversationId)
    } catch {
      setFailed(true)
    } finally {
      setAsking(false)
    }
  }
  const copyName = copied ? t('chat.copiado') : t('chat.copiar')
  const listenName = playing || asking ? t('chat.parar') : t('chat.escuchar')
  return (
    <p className={`listen${playing || asking || failed || copied !== null ? ' on' : ''}`}>
      <button type="button" className={`answer-act${copied ? ' confirmed' : ''}`} aria-label={copyName} title={copyName} onClick={() => void copyText(plainAnswer(text)).then(setCopied)}>
        <AnswerArt act={copied ? 'copied' : 'copy'} />
      </button>
      {canShare() && (
        <button type="button" className="answer-act" aria-label={t('chat.compartir')} title={t('chat.compartir')} onClick={() => void shareText(plainAnswer(text))}>
          <AnswerArt act="share" />
        </button>
      )}
      <button type="button" className="answer-act" aria-label={listenName} title={listenName} onClick={() => void toggle()} aria-pressed={playing}>
        <AnswerArt act={playing || asking ? 'stop' : 'listen'} />
      </button>
      {copied && (
        <span className="answer-confirmed" aria-hidden="true">
          {t('chat.copiado')}
        </span>
      )}
      {/* The tick says it to the eye; this says it to VoiceOver. */}
      <span className="sr" role="status">
        {copied ? t('chat.copiado') : ''}
      </span>
      {copied === false && <span role="alert">{t('chat.noPudeCopiar')}</span>}
      {failed && <span role="alert">{t('chat.noPudeLeerlo')}</span>}
    </p>
  )
}

/**
 * A visual a tool showed, and the message it came in (chat/context.ts). One object per message: what reads it is not
 * drawn again while the rest of the turn is written.
 */
const ShownVisual = memo(function ShownVisual({ id, createdAt, visual }: { id: string; createdAt: string; visual: unknown }) {
  const message = useMemo<VisualMessage>(() => ({ id, createdAt }), [id, createdAt])
  return (
    <VisualContext.Provider value={message}>
      <Visual visual={visual} />
    </VisualContext.Provider>
  )
})

const StretchBlock = memo(function StretchBlock({ stretch, conversationId, live, isLast = false, draft, waiting, names, sources }: { stretch: Stretch; conversationId: string; live: boolean; isLast?: boolean; draft?: Draft; waiting: boolean; names: Map<string, ToolName>; sources?: Source[] }) {
  const view = useMemo(() => readStretch(stretch, conversationId, { live, draft }), [stretch, conversationId, live, draft])
  const label = stretchLabel(stretch.mark, stretch.mark?.createdAt ? clock(stretch.mark.createdAt) : '')
  const answer = view.reading.answer
  const said = !!answer.trim()
  return (
    <>
      {label && <p className="mark">{label}</p>}
      <WorkLine conversationId={conversationId} view={view} live={live} isLast={isLast} waiting={waiting} retries={draft?.retries} lastAt={draft?.at} names={names} />
      {view.plain.map((m) => (
        <Prose key={m.id} text={m.content} className="said his" />
      ))}
      {view.visuals.map((m) => (
        <ShownVisual key={m.id} id={m.id} createdAt={m.createdAt} visual={m.visual} />
      ))}
      <Pictures images={view.pictures} />
      {/* The answer names its first stored reply; while it is still being written it names none (it is not kept yet). */}
      {said && <Prose text={answer} writing={view.writing} className="said his" messageId={view.writing ? undefined : view.reading.answerIds[0]} />}
      {said && !live && sources && sources.length > 0 && <Sources sources={sources} />}
      {said && !live && <Listen text={answer} id={view.reading.answerIds[0] ?? stretch.messages[0]?.id ?? ''} conversationId={conversationId} />}
    </>
  )
})

// ── Where the answer came from ────────────────────────────────────────────────────────────────────────────

/** How long the pointer rests on a source before its slip comes (diseno-articulos.md §1.8). */
const SLIP_MS = 350
/** What the Mac said of each source lately, in memory while the app is open (never stored). */
const peeks = new Map<string, Promise<Peek | undefined>>()
const sourceKey = (s: Source) => `${s.from ?? ''} ${s.url}`
function peekFor(s: Source): Promise<Peek | undefined> {
  if (!s.from) return Promise.resolve(undefined)
  const key = sourceKey(s)
  let asked = peeks.get(key)
  if (!asked) {
    asked = api()
      .get<unknown>(`/api/reader/peek/${encodeURIComponent(s.from)}?u=${encodeURIComponent(s.url)}`)
      .then(peekOf, () => undefined)
    // A slip that could not come is asked again next time.
    asked.then((p) => { if ((!p || p.movedToSite || redditCommentIdentity(s.url)) && peeks.get(key) === asked) peeks.delete(key) })
    peeks.set(key, asked)
    while (peeks.size > 40) peeks.delete(peeks.keys().next().value!)
  }
  return asked
}

/** What a slip says: the site's drawn mark and the site, when, how long; the page's title; its own line. */
function SlipWords({ s, peek, titleId }: { s: Source; peek?: Peek; titleId?: string }) {
  const brand = brandOfAddress(s.url)
  const meta = useArticleMeta({ url: s.url, site: s.site, title: '', ...articleDates(peek ?? {}), minutes: peek?.minutes, readable: peek?.readable })
  return (
    <>
      <p className="src-meta" data-dated={!!(peek?.published || peek?.modified) || undefined}>
        {brand && <Mark mark={{ kind: 'brand', id: brand }} className="src-brand" />}
        <span>{meta.join(' · ')}</span>
      </p>
      <p className="src-title" id={titleId}>
        {peek?.commentUnavailable ? t('articulos.comentarioReddit') : peek?.title ?? s.title ?? s.site}
      </p>
      {peek?.commentUnavailable ? <p className="src-line">{t(peek.commentUnavailable === 'withdrawn' ? 'articulos.comentarioRetirado' : 'articulos.sinCopiaComentario')}</p> : peek?.movedToSite ? <p className="src-line">{t('articulos.fuenteTrasladada', { site: peek.movedToSite })}</p> :
        peek?.description && <p className="src-line">{peek.description}</p>}
    </>
  )
}

/** On the phone, a source that does not read in Faro: its slip in a small sheet, with the spyglass that opens it outside. */
function SourceSheet({ s, peek, from, onClose }: { s: Source; peek?: Peek; from: HTMLElement; onClose: () => void }) {
  const layer = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const done = useRef(onClose)
  done.current = onClose
  useEffect(() => {
    const el = layer.current
    const release = el ? holdInertOutside(el) : undefined
    el?.querySelector<HTMLElement>('.src-out')?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !topModal(el)) return
      e.preventDefault()
      done.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      release?.()
      if (document.contains(from)) from.focus({ preventScroll: true })
    }
  }, [from])
  return createPortal(
    <div className="src-layer">
      <div className="src-veil" aria-hidden="true" onClick={onClose} />
      <div ref={layer} className="src-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} data-modal>
        <button type="button" className="src-close" aria-label={t('chat.cerrar')} title={t('chat.cerrar')} onClick={onClose}>
          <ControlArt name="close" />
        </button>
        <SlipWords s={s} peek={peek} titleId={titleId} />
        <button
          type="button"
          className="src-out"
          onClick={() => {
            openExternal(s.url)
            onClose()
          }}
        >
          <ControlArt name="web" />
          <span>{t('articulos.abrirEnLaWeb')}</span>
        </button>
      </div>
    </div>,
    document.body,
  )
}

/**
 * The line under an answer that says where it came from (diseno-articulos.md §1.8; critica.md §6.3): each site with
 * its drawn mark when the house has one, never a number in a circle (the number is in its name: «Fuente 2: bbc.com»).
 *  - On the Mac, the pointer that rests on one for a moment brings its slip (title, site, date, its line); a click
 *    opens it in Faro's reader, beside the chat on a wide window. One that does not read here opens outside.
 *  - On the phone, a touch opens it in the reader's sheet; one that does not read here shows its slip in a small
 *    sheet, with the spyglass that opens it outside.
 * The Mac reads a source only from the step that read or found it (api/reader.ts): `from` and its address.
 */
export function Sources({ sources }: { sources: Source[] }) {
  const reader = useReader()
  const [expanded, setExpanded] = useState(false)
  const slipId = useId()
  const [slip, setSlip] = useState<{ i: number; key: string; peek?: Peek; at: { left: number; top: number; bottom: number } } | null>(null)
  const [sheet, setSheet] = useState<{ s: Source; peek?: Peek; from: HTMLElement } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const wait = useRef(0)
  const by = useRef<string>('mouse')
  useEffect(() => () => clearTimeout(wait.current), [])
  const hide = () => {
    clearTimeout(wait.current)
    setSlip(null)
  }
  // The slip stands where its source was: it goes as soon as the page moves under it.
  useEffect(() => {
    if (!slip) return
    const go = () => setSlip(null)
    window.addEventListener('scroll', go, { capture: true, passive: true })
    window.addEventListener('resize', go)
    return () => {
      window.removeEventListener('scroll', go, { capture: true })
      window.removeEventListener('resize', go)
    }
  }, [slip])
  /** The slip of source `i`, after the pointer (or the keys' focus) has rested on it a moment. */
  const rest = (i: number, el: HTMLElement) => {
    clearTimeout(wait.current)
    const s = sources[i]!
    wait.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect()
      const at = { left: r.left, top: r.top, bottom: r.bottom }
      const key = sourceKey(s)
      setSlip({ i, key, at })
      void peekFor(s).then((peek) => peek && setSlip((now) => (now?.key === key ? { ...now, peek } : now)))
    }, SLIP_MS)
  }
  const open = async (i: number, el: HTMLElement) => {
    const s = sources[i]!
    hide()
    const finger = by.current === 'touch'
    if (!reader) return openExternal(s.url)
    const selected = reader.reserve()
    if (!s.from) return openExternal(s.url)
    // On the phone what does not read here is said first (its slip in a small sheet); on the Mac the reader finds out
    // and opens it outside, as a card's.
    let peek: Peek | undefined
    if (finger) {
      setBusy(sourceKey(s))
      const settled = () => setBusy(null)
      selected.addEventListener('abort', settled, { once: true })
      try {
        peek = await peekFor(s)
      } finally {
        selected.removeEventListener('abort', settled)
      }
      if (selected.aborted) return
      settled()
      if (!document.contains(el)) return
      if (peek && !peek.readable) return setSheet({ s, peek, from: el })
    }
    reader.open({ message: s.from, ref: -1, source: s.url, card: { url: s.url, site: s.site, title: peek?.title ?? s.title ?? s.site, ...articleDates(peek ?? {}), ...(peek?.minutes ? { minutes: peek.minutes } : {}) }, from: el })
  }
  const pointer = (e: ReactPointerEvent) => (by.current = e.pointerType || 'mouse')
  const atPointer = slip ? sources[slip.i] : undefined
  const shown = atPointer && sourceKey(atPointer) === slip?.key ? atPointer : undefined
  // Above the source when there is room, else under it; never past the window's edges.
  const place = slip && {
    left: Math.max(12, Math.min(slip.at.left - 10, window.innerWidth - Math.min(320, window.innerWidth - 24) - 12)),
    ...(slip.at.top > 150 ? { bottom: window.innerHeight - slip.at.top + 8 } : { top: slip.at.bottom + 8 }),
  }
  return (
    <div className="sources src-row">
      <span className="src-label">{t('chat.fuentes')}</span>
      <ul className={sources.some(s => s.section) ? 'src-list src-sections' : 'src-list'}>
        {(expanded ? sources : sources.slice(0, 5)).map((s, i) => {
          const brand = brandOfAddress(s.url)
          const key = sourceKey(s)
          return (
            <li key={key}>
              <button
                type="button"
                className="src"
                aria-label={t('articulos.fuenteN', { n: i + 1, site: s.section ? s.section + ' · ' + s.site : s.site })}
                aria-describedby={slip?.key === key && shown ? slipId : undefined}
                aria-busy={busy === key || undefined}
                onPointerDown={pointer}
                onPointerEnter={(e) => {
                  pointer(e)
                  if (e.pointerType === 'mouse') rest(i, e.currentTarget)
                }}
                onPointerLeave={hide}
                onFocus={(e) => {
                  // The keys' focus brings it too; never a finger's (the focus coming back from the sheet included).
                  if (by.current !== 'touch' && e.currentTarget.matches(':focus-visible')) rest(i, e.currentTarget)
                }}
                onBlur={hide}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && slip) {
                    e.preventDefault()
                    hide()
                  }
                }}
                onClick={(e) => {
                  if (e.detail === 0) by.current = 'keys'
                  void open(i, e.currentTarget)
                }}
              >
                {brand && <Mark mark={{ kind: 'brand', id: brand }} className="src-brand" />}
                <span className="src-site">{s.section ?? s.site}</span>
              </button>
            </li>
          )
        })}
      </ul>
      {sources.length > 5 && <button type="button" className="link" aria-expanded={expanded} onClick={() => { hide(); setExpanded(!expanded) }}>
        {expanded ? t('articulos.menosFuentes') : t('articulos.masFuentes', { n: sources.length - 5 })}
      </button>}
      {shown &&
        place &&
        createPortal(
          <div className="src-slip" id={slipId} role="tooltip" style={place}>
            <SlipWords s={shown} peek={slip.peek} />
          </div>,
          document.body,
        )}
      {sheet && <SourceSheet s={sheet.s} peek={sheet.peek} from={sheet.from} onClose={() => setSheet(null)} />}
    </div>
  )
}

const sameStretches = (a: Stretch[], b: Stretch[]) => a.length === b.length && a.every((s, i) => s.mark === b[i]!.mark && sameList(s.messages, b[i]!.messages))

const AgentTurn = memo(
  function AgentTurn({ stretches, conversationId, live, isLast = false, waiting, names }: { stretches: Stretch[]; conversationId: string; live: boolean; isLast?: boolean; waiting: boolean; names: Map<string, ToolName> }) {
    // Only the turn at work reads the reply in flight: the rest of the conversation never hears a token.
    const draft = useStore((s) => (live ? s.drafts[conversationId] : undefined))
    const last = stretches.length - 1
    // Where the turn's answer came from: what all its stretches read, under its last one (once it is done).
    const reader = useReader()
    const sources = useMemo(() => {
      if (live) return []
      const messages = stretches.flatMap(s => s.messages as Message[])
      return sourcesOf(messages, messages.some(m => m.sourceComments?.length) ? Infinity : 5)
    }, [stretches, live])
    return (
      <div className={`row his${live ? ' live' : ''}`} onClick={event => {
        if (!reader || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
        const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('.prose a[href]') : null
        if (!anchor || !redditCommentIdentity(anchor.href)) return
        const source = sources.find(s => s.url === anchor.href)
        if (!source?.from) return
        event.preventDefault()
        event.stopPropagation()
        reader.open({ message: source.from, ref: -1, source: source.url, card: { url: source.url, site: source.site, title: source.title ?? source.site }, from: anchor })
      }}>
        {stretches.map((s, i) => (
          <StretchBlock key={i} stretch={s} conversationId={conversationId} live={live && i === last} isLast={isLast && i === last} draft={i === last ? draft : undefined} waiting={waiting && i === last} names={names} sources={i === last ? sources : undefined} />
        ))}
      </div>
    )
  },
  (a, b) => a.conversationId === b.conversationId && a.live === b.live && a.isLast === b.isLast && a.waiting === b.waiting && a.names === b.names && sameStretches(a.stretches, b.stretches),
)

/** Something went wrong, said once and calmly, with a way to try again when there is one. */
function Oops({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <div className="row oops" role="alert">
      <p className="selectable">{text}</p>
      {onRetry && (
        <button type="button" className="link" onClick={onRetry}>
          {t('ui.reintentar')}
        </button>
      )}
    </div>
  )
}

/** A row whose drawing broke (ui/Safe.tsx): its words as they are, plain, so the conversation still opens and reads. */
function Plain({ text, his }: { text: string; his: boolean }) {
  if (!text.trim()) return null
  return his ? (
    <div className="row his">
      <div className="prose said his selectable plain">{text}</div>
    </div>
  ) : (
    <div className="row hers">
      <div className="said hers">
        <span className="selectable">{text}</span>
      </div>
    </div>
  )
}

/** What a row says, as plain text (its fallback). */
function rowText(r: Row): string {
  if (r.kind !== 'agent') return r.message.content
  return r.stretches
    .flatMap((s) => s.messages)
    .filter((m) => m.role === 'assistant' && m.content.trim())
    .map((m) => m.content.trim())
    .join('\n\n')
}

/** A line that is neither hers nor an answer: a routine that ran here, a message from another agent. */
function noteWords(m: ChatMessage, agentName: (id: string) => string): string {
  if (m.source.startsWith('agent:')) return t('chat.mensajeDe', { name: agentName(m.source.slice(6)) })
  // What a look found, written for the agent: she reads how much, in her language.
  if (m.source === 'watch') return t('chat.loQueEncontro', { n: m.content.split('\n').filter((l) => l.startsWith('- ')).length || 1 })
  const first = m.content.split('\n')[0] ?? ''
  // The server writes «[Tarea programada «título»]» for the agent, in Spanish; she reads it in her language.
  const task = /^\[Tarea programada «(.+?)»\]$/.exec(first)
  return task ? t('chat.tareaProgramada', { title: task[1]! }) : first.replace(/^\[|\]$/g, '')
}

// ── The thread ────────────────────────────────────────────────────────────────────────────────────────────

export function Thread({
  conversationId,
  agentId,
  login,
  onLoginClose,
  onLoginAsWritten,
  onRetry,
  onRetryBubble,
  snapshot,
  history = false,
}: {
  /** In the trunk: this conversation's rows as the Mac ordered them among the other topics. */
  snapshot?: Message[]
  /**
   * In the trunk a conversation is shown in as many stretches as other topics cut it into. An earlier stretch is
   * only what was said: the turn at work, and whatever waits for her (a permission, a question, a private form), is
   * drawn under the conversation's latest stretch — wherever that stretch is in the trunk, not only at its end.
   */
  history?: boolean
  conversationId: string
  /** Whose conversation this is: an account it prepared for her is shown here. */
  agentId: string
  /**
   * A login she began to give while talking: its private form (never her words), or, once the Cofre took a whole one
   * (`saved`), a line under its receipts. `asWritten`: her words can still go as she wrote them.
   */
  login?: { key: number; prefill: LoginPrefill; requestId?: string; asWritten?: boolean; saved?: boolean } | null
  onLoginClose: () => void
  /** «Enviar tal cual»: the words that opened it go to the conversation as she wrote them. */
  onLoginAsWritten?: () => void
  /** «Reintentar» under a turn that broke, in this conversation. */
  onRetry: (conversationId: string) => void
  onRetryBubble: RetryBubble
}) {
  const cached = useStore((s) => snapshot ? undefined : s.messages[conversationId])
  const messages = snapshot ?? cached
  const running = useStore((s) => !history && conversationId in s.running)
  const sent = useStore((s) => s.sent)
  const error = useStore((s) => s.errors[conversationId] || '')
  const approvals = useStore((s) => s.approvals.filter((a) => a.conversationId === conversationId))
  const asks = useStore((s) => s.asks.filter((a) => a.conversationId === conversationId && pendingNow(a)))
  const keyed = useStore((s) => keyedApproval(s.approvals)?.id)
  const agents = useStore((s) => s.agents)
  const names = useConnectorNames()

  const view = useMemo(
    () =>
      threadRows((messages ?? []) as ChatMessage[], {
        running,
        keyOf: (m) => sent[m.id]?.key ?? m.id,
        midTurn: (m) => !!sent[m.id]?.midTurn,
      }),
    [messages, running, sent],
  )
  // A question a deck already shows as a slide is answered there: its card is not drawn a second time.
  const onSlides = useMemo(() => new Set((messages ?? []).flatMap((m) => (m.visual ? visualAsks(m.visual) : []))), [messages])
  const cards = asks.filter((a) => !onSlides.has(a.id))
  const waiting = approvals.length > 0
  const lastAgentIndex = view.rows.findLastIndex((r) => r.kind === 'agent')
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id
  const draw = (r: Row, index: number) => {
    switch (r.kind) {
      case 'hers':
        return <HerBubble m={r.message} conversationId={conversationId} onRetry={onRetryBubble} />
      case 'agent':
        return <AgentTurn stretches={r.stretches} conversationId={conversationId} live={r.live} isLast={index === lastAgentIndex} waiting={r.live && waiting} names={names} />
      case 'error':
        return <Oops text={r.message.content} onRetry={!history && r.last && !running ? () => onRetry(conversationId) : undefined} />
      case 'note':
        return <p className="row mark">{noteWords(r.message, agentName)}</p>
    }
  }
  // Each row on its own: one that breaks on what a message carries falls back to its words, and the rest is drawn.
  const row = (r: Row, index: number) => (
    <Safe key={r.key} reset={r.kind === 'agent' ? r.stretches : r.message} fallback={<Plain text={rowText(r)} his={r.kind !== 'hers'} />}>
      {draw(r, index)}
    </Safe>
  )
  // One list, so a row keeps its place in the page when it changes role: her bubble that waited at the end and is
  // then taken in by Faro is the same element moving up, never one taken down and another put up.
  if (history) return <>{view.rows.map(row)}</>
  return (
    <>
      {[
        ...view.rows.map(row),
        <Handoff key="handoff" conversationId={conversationId} />,
        // What waits for her: each card is marked so the line over the field can take her to it (chat/Needs.tsx).
        ...approvals.map((a) => (
          <div key={`apr:${a.id}`} className="row needs-card" data-needs={`apr:${a.id}`} tabIndex={-1}>
            <SafePermission approval={a} keys={a.id === keyed} />
          </div>
        )),
        ...cards.map((a) => (
          <div key={`ask:${a.id}`} className="row needs-card" data-needs={`ask:${a.id}`} tabIndex={-1}>
            <AskCard ask={a} />
          </div>
        )),
        <AccountRequests key={`accounts:${conversationId}`} conversationId={conversationId} agentId={agentId} />,
        <ProtonKey key={`proton-key:${conversationId}`} conversationId={conversationId} />,
        <ProviderKey key={`provider-key:${conversationId}`} conversationId={conversationId} />,
        login?.saved ? (
          login.asWritten && onLoginAsWritten ? <TakenWhole key={`login:${conversationId}:${login.key}`} onAsWritten={onLoginAsWritten} /> : null
        ) : login ? (
          <ChatLogin key={`login:${conversationId}:${login.key}`} conversationId={conversationId} prefill={login.prefill} requestId={login.requestId} onClose={onLoginClose} onAsWritten={login.asWritten ? onLoginAsWritten : undefined} />
        ) : null,
        // The run's error, unless a saved line already says it.
        error && !running && !view.savedError ? <Oops key="run-error" text={error} onRetry={() => onRetry(conversationId)} /> : null,
        // Wrapped like the rows, so a bubble that waited keeps its element when Faro takes it in and it moves up.
        ...view.waiting.map((m) => (
          <Safe key={sent[m.id]?.key ?? m.id} reset={m} fallback={<Plain text={m.content} his={false} />}>
            <HerBubble m={m} waits conversationId={conversationId} onRetry={onRetryBubble} />
          </Safe>
        )),
      ]}
    </>
  )
}
