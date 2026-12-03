import { redditCommentIdentity } from '../../../shared/reddit-comment.ts'
import { articleDates } from '../../../shared/article-dates.ts'
import { useArticleMeta } from './article-meta.ts'
import { createContext, Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { openExternal } from '../api/platform.ts'
import { api } from '../api/store.ts'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { ControlArt } from '../art/ControlArt.tsx'
import { Mark } from '../art/Marks.tsx'
import { Wash } from '../art/Wash.tsx'
import { cardSeed, publisherName, readMinutesOf, splitEditorialNote } from '../components/chat/articles.ts'
import { dragCloses, findQuote, litRuns, pinchScale, readerForm, readerView, remainingMinutes, snapScale, stepScale, textFragment, type LitRun, type ReaderAnswer } from '../components/chat/reader.ts'
import { refsFrom } from '../components/chat/refs.ts'
import type { LinkCard } from '../components/chat/visual/types.ts'
import { stillNow } from '../components/explore/motion.ts'
import { holdInertOutside, topModal } from '../components/inert.ts'
import { linkText, safeHref } from '../components/markdown.ts'
import { canShare, copyText, shareText } from '../components/take.ts'
import { brandOfAddress } from '../art/marks.ts'
import { t } from '../i18n/index.ts'
import type { ReaderBlock, ReaderView, Run } from '../../../shared/articles.ts'
import { useMedia } from './hooks.ts'
import { PictureViewer, type PictureRef } from './Media.tsx'
import { TrayContext } from './Tray.tsx'
import '../styles/articulos.css'

/*
 * Faro's reader (docs/visual/diseno-articulos.md §1.5): an article she opens from a card, read here, in Faro's letter.
 *
 *  - Where it stands: a panel beside the chat on a wide window (from 1180 px: the Mac at its usual 1240, an iPad
 *    lying down), where she can read and write at once; a sheet from below on the phone; a centred sheet in between.
 *    Over a layer (a deck seen large, a picture), always a sheet above it (critica.md §2.4): a panel would be behind.
 *  - What it draws comes from the Mac (GET /api/reader/:messageId/:ref: only a card Faro showed in this conversation;
 *    or …/source/:messageId?u=…: only a page a step of the turn read or found, by that step), read with care
 *    (components/chat/reader.ts) and drawn as text: <strong>, <em>, and <a> only to a whole http(s) address; its
 *    pictures are the conversation's own, by their id.
 *  - The sentence Faro quoted (or a passage of hers) is found by the light: the reader opens on it and a brush of
 *    light grows under it, once. A thread of ink says how far she has read; the letter grows in five steps (and with
 *    two fingers on a touch screen) and is remembered on this device.
 *
 * Nothing waits with a false skeleton: the sheet opens with the card's own picture and title, and only after 400 ms
 * does a line say the article is on its way.
 */

/**
 * What opens the reader: a card of a visual (its message and number) and what the card already says; or a source
 * under an answer (`source`: its address; `message`: the step that read or found it; `ref` is -1).
 */
export interface ReaderRequest {
  message: string
  ref: number
  /** A source under an answer, by its address: no card, no quote of Faro's, nothing to point to in it. */
  source?: string
  card: Pick<LinkCard, 'url' | 'site' | 'title'> & Partial<Pick<LinkCard, 'image' | 'published' | 'modified' | 'datesVerified' | 'minutes' | 'readMinutes' | 'readable' | 'note' | 'quote' | 'highlights' | 'lang' | 'dir'>>
  /** A passage she pointed to: lit instead of the card's quote. */
  find?: string
  /** Where the focus goes back when it closes (the card's title). */
  from?: HTMLElement | null
}

type Form = 'panel' | 'mid' | 'sheet'

interface ReaderApi {
  /** A source preview may finish after the user selects a different card or changes chats. */
  reserve: () => AbortSignal
  open: (r: ReaderRequest) => void
  close: () => void
}

const ReaderContext = createContext<ReaderApi | undefined>(undefined)

/** The reader of the conversation on screen; undefined outside one (a card then opens in the browser). */
export const useReader = (): ReaderApi | undefined => useContext(ReaderContext)

/** The reader that is open, and how: a sheet takes the screen (the chat's own tray waits under it). */
export const ReaderShown = createContext<{ form: Form; message: string; ref: number } | undefined>(undefined)

/** A layer of someone else's (a deck seen large, a picture) is open: the reader goes over it, as a sheet. */
const layered = () => [...document.querySelectorAll('[data-modal]')].some((el) => !el.classList.contains('rd'))

const keyOf = (r: Pick<ReaderRequest, 'message' | 'ref' | 'source'>) => (r.source ? `${r.message}:${r.source}` : `${r.message}:${r.ref}`)
/** Where the Mac has what the reader opens: a card by its number, a source by its address. */
const pathOf = (r: ReaderRequest) => (r.source ? `/api/reader/source/${encodeURIComponent(r.message)}?u=${encodeURIComponent(r.source)}` : `/api/reader/${encodeURIComponent(r.message)}/${r.ref}`)

/** The last articles read, kept in memory while the app is open: opening one again is instant (never stored). */
const kept = new Map<string, ReaderAnswer>()
function keep(key: string, answer: ReaderAnswer) {
  kept.delete(key)
  kept.set(key, answer)
  while (kept.size > 6) kept.delete(kept.keys().next().value!)
}

const SCALE_KEY = 'faro.lector.letra'
function readScale(): number {
  try {
    const v = Number(localStorage.getItem(SCALE_KEY))
    return Number.isFinite(v) && v >= 1 && v <= 2 ? snapScale(v) : 1
  } catch {
    return 1
  }
}
function writeScale(v: number) {
  try {
    localStorage.setItem(SCALE_KEY, String(v))
  } catch {}
}

/**
 * Around the chat: opens and closes the reader, and lays the panel inside `scope` (the chat, which then moves its
 * column aside with `data-reading`). `reset`: what the chat shows changed (another conversation): the reader closes.
 * `foot`: what a sheet carries at its foot (the tray of selected words: the chat's field is behind the sheet).
 */
export function ReaderHost({ scope, reset, foot, children }: { scope: RefObject<HTMLElement | null>; reset?: unknown; foot?: ReactNode; children: ReactNode }) {
  const [opened, setOpened] = useState<{ req: ReaderRequest; form: Form; key: number; at?: number } | null>(null)
  const keys = useRef(0)
  const selection = useRef<AbortController | null>(null)
  const reserve = useCallback(() => {
    selection.current?.abort()
    selection.current = new AbortController()
    return selection.current.signal
  }, [])
  const back = useRef<HTMLElement | null>(null)
  /** How far down she had read (0…1), to keep her place when the reader changes form. */
  const place = useRef(0)
  const close = useCallback(() => {
    const closing = reserve()
    setOpened(null)
    const to = back.current
    back.current = null
    requestAnimationFrame(() => {
      if (!closing.aborted && to && document.contains(to)) to.focus({ preventScroll: true })
    })
  }, [reserve])
  const open = useCallback((req: ReaderRequest) => {
    selection.current?.abort()
    back.current = req.from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    place.current = 0
    setOpened({ req, form: readerForm(window.innerWidth, layered()), key: ++keys.current })
  }, [])
  const value = useMemo(() => ({ open, close, reserve }), [open, close, reserve])

  // Another conversation: the reader of this one closes.
  const first = useRef(true)
  useLayoutEffect(() => {
    if (first.current) first.current = false
    else setOpened(null)
    return () => {
      selection.current?.abort()
      back.current = null
    }
  }, [reset])

  // The panel moves the chat's column aside (a transform: nothing of the thread is laid out again).
  useLayoutEffect(() => {
    const el = scope.current
    if (!el) return
    if (opened?.form === 'panel') el.setAttribute('data-reading', '')
    else el.removeAttribute('data-reading')
    return () => el.removeAttribute('data-reading')
  }, [opened?.form, scope])

  // The window crosses the panel's width while she reads: the same article in the other form, where she was.
  useEffect(() => {
    if (!opened) return
    const onResize = () => {
      const form = readerForm(window.innerWidth, layered())
      if (form !== opened.form) setOpened({ ...opened, form, key: ++keys.current, at: place.current })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [opened])

  const shown = useMemo(() => (opened ? { form: opened.form, message: opened.req.message, ref: opened.req.ref } : undefined), [opened])
  const reading = opened && <Reading key={opened.key} req={opened.req} form={opened.form} at={opened.at} place={place} foot={foot} onClose={close} />
  return (
    <ReaderContext.Provider value={value}>
      <ReaderShown.Provider value={shown}>
        {children}
        {reading && (opened.form === 'panel' ? scope.current && createPortal(reading, scope.current) : createPortal(reading, document.body))}
      </ReaderShown.Provider>
    </ReaderContext.Provider>
  )
}

const isField = (el: Element | null) => !!el && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement || (el as HTMLElement).isContentEditable)

function Reading({ req, form, at, place, foot, onClose }: { req: ReaderRequest; form: Form; at?: number; place: { current: number }; foot?: ReactNode; onClose: () => void }) {
  const modal = form !== 'panel'
  const layer = useRef<HTMLElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [answer, setAnswer] = useState<ReaderAnswer | 'failed' | undefined>(() => kept.get(keyOf(req)))
  const [slow, setSlow] = useState(false)
  const [scale, setScale] = useState(readScale)
  const [sizing, setSizing] = useState(false)
  const [said, setSaid] = useState('')
  const [left, setLeft] = useState<number | undefined>()
  const [copied, setCopied] = useState<boolean | null>(null)
  const [viewing, setViewing] = useState<number | null>(null)
  const done = useRef(onClose)
  done.current = onClose
  const view: ReaderView | undefined = answer && answer !== 'failed' && answer.readable ? answer : undefined

  // The article: kept from a moment ago, or asked of the Mac. Something that is not read here opens outside.
  useEffect(() => {
    if (answer === 'failed') return
    if (answer) {
      if (!answer.readable && !answer.movedToSite && !answer.commentUnavailable) {
        openExternal(answer.url)
        done.current()
      }
      return
    }
    const stop = new AbortController()
    const late = window.setTimeout(() => setSlow(true), 400)
    api()
      .get<unknown>(pathOf(req), stop.signal)
      .then((raw) => {
        if (stop.signal.aborted) return
        const read = readerView(raw)
        if (!read) throw new TypeError()
        if (!redditCommentIdentity(req.source) && (read.readable || !read.movedToSite)) keep(keyOf(req), read)
        setAnswer(read)
      })
      .catch(() => {
        if (!stop.signal.aborted) setAnswer('failed')
      })
      .finally(() => clearTimeout(late))
    return () => {
      stop.abort()
      clearTimeout(late)
    }
  }, [answer, req])

  // A sheet takes the screen: what is behind is out of reach while it is open. The focus goes to the title.
  useEffect(() => {
    const el = layer.current
    const release = modal && el ? holdInertOutside(el) : undefined
    el?.querySelector<HTMLElement>('.rd-title')?.focus({ preventScroll: true })
    // In the bubble phase, and never an Esc already used (explore/Explore.tsx): a chart that lets go of what she looks
    // at takes it first, and the reader closes with the next one. On the document, not the window: the Esc the reader
    // spends is spent before a request waiting for her sees it there (ui/PermissionCard.tsx, where Esc is «No»).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // A sheet closes only when it is the foremost layer; the panel, when no layer is open and she is not writing.
      if (modal ? !topModal(el) : document.querySelector('[data-modal]') || isField(document.activeElement)) return
      e.preventDefault()
      done.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      release?.()
    }
  }, [modal])

  // The tick of «copied» lasts a moment.
  useEffect(() => {
    if (copied === null) return
    const back = window.setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(back)
  }, [copied])

  // How far she has read: one CSS variable per frame for the thread of ink, and the minutes left when they change.
  const minutes = view?.minutes ?? view?.readMinutes ?? readMinutesOf(req.card)
  const frame = useRef(0)
  const leftNow = useRef<number | undefined>(undefined)
  const measure = useCallback(() => {
    frame.current = 0
    const s = scroller.current
    if (!s) return
    const room = s.scrollHeight - s.clientHeight
    const p = room > 4 ? Math.min(1, Math.max(0, s.scrollTop / room)) : 0
    place.current = p
    layer.current?.style.setProperty('--rd-p', p.toFixed(4))
    const m = minutes ? remainingMinutes(p, minutes) : undefined
    if (m !== leftNow.current) {
      leftNow.current = m
      setLeft(m)
    }
  }, [minutes, place])
  const onScroll = () => {
    if (!frame.current) frame.current = requestAnimationFrame(measure)
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  // Where the light falls: the passage she pointed to, else the sentence Faro quoted.
  const lit = useMemo(() => (view ? (req.find ? findQuote(view.blocks, req.find) : view.lit) : undefined), [view, req.find])
  /** The lit sentence, brought to the middle of the reader (only the reader scrolls: never the chat behind it). */
  const toLit = (smooth = !stillNow()) => {
    const s = scroller.current
    const mark = s?.querySelector<HTMLElement>('.rd-lit')
    if (!s || !mark) return
    s.scrollTo({ top: s.scrollTop + mark.getBoundingClientRect().top - s.getBoundingClientRect().top - (s.clientHeight - mark.getBoundingClientRect().height) / 2, behavior: smooth ? 'smooth' : 'auto' })
  }
  // Once the body is here: back where she was (another form); to the passage she pointed to, when she came for it. An
  // article opened from its card starts where articles start, at its title: the sentence Faro quoted is lit in its
  // place and one touch away (its line under what Faro says), never where the reading is dropped into.
  useLayoutEffect(() => {
    const s = scroller.current
    if (!view || !s) return
    const mark = s.querySelector<HTMLElement>('.rd-lit')
    if (at !== undefined) s.scrollTop = at * (s.scrollHeight - s.clientHeight)
    else if (mark && req.find) toLit()
    if (mark) requestAnimationFrame(() => s.querySelectorAll('.rd-lit').forEach((m) => m.setAttribute('data-found', '')))
    measure()
  }, [view])

  const size = (next: number) => {
    setScale(next)
    writeScale(next)
    setSaid(t('articulos.letraAl', { n: Math.round(next * 100) }))
  }

  // Two fingers on the body: the letter grows or shrinks with them, the paragraph under them stays under them, and on
  // letting go it settles on the nearest step.
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = body.current
    const s = scroller.current
    if (!el || !s) return
    let start: { d: number; scale: number } | null = null
    let now = scale
    const apart = (e: TouchEvent) => Math.hypot(e.touches[0]!.clientX - e.touches[1]!.clientX, e.touches[0]!.clientY - e.touches[1]!.clientY)
    const down = (e: TouchEvent) => {
      if (e.touches.length === 2) start = { d: apart(e) || 1, scale: now }
    }
    const move = (e: TouchEvent) => {
      if (!start || e.touches.length !== 2) return
      e.preventDefault()
      const next = pinchScale(start.scale, apart(e) / start.d)
      const mid = (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2 - s.getBoundingClientRect().top
      s.scrollTop = (s.scrollTop + mid) * (next / now) - mid
      now = next
      layer.current?.style.setProperty('--rd-scale', String(next))
    }
    const up = (e: TouchEvent) => {
      if (!start || e.touches.length >= 2) return
      start = null
      const settled = snapScale(now)
      now = settled
      layer.current?.style.removeProperty('--rd-scale')
      size(settled)
    }
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', up)
    el.addEventListener('touchcancel', up)
    return () => {
      el.removeEventListener('touchstart', down)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', up)
      el.removeEventListener('touchcancel', up)
    }
  }, [view, scale])

  // The phone's sheet goes when dragged down from its top (or from its handle).
  const drag = useRef<{ y: number; at: number; dy: number } | null>(null)
  useEffect(() => {
    const el = layer.current
    const s = scroller.current
    if (form !== 'sheet' || !el || !s) return
    const down = (e: TouchEvent) => {
      const head = (e.target as Element).closest('.rd-head')
      drag.current = e.touches.length === 1 && (head || s.scrollTop <= 0) ? { y: e.touches[0]!.clientY, at: performance.now(), dy: 0 } : null
    }
    const move = (e: TouchEvent) => {
      const d = drag.current
      if (!d || e.touches.length !== 1) return
      d.dy = e.touches[0]!.clientY - d.y
      if (d.dy <= 0) {
        el.style.translate = ''
        return
      }
      e.preventDefault()
      // `translate`, not `transform`: the sheet's entrance holds its transform for good.
      el.style.transition = 'none'
      el.style.translate = `0 ${d.dy}px`
    }
    const up = () => {
      const d = drag.current
      drag.current = null
      if (!d) return
      el.style.transition = ''
      if (dragCloses(d.dy, performance.now() - d.at)) done.current()
      else el.style.translate = ''
    }
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', up)
    el.addEventListener('touchcancel', up)
    return () => {
      el.removeEventListener('touchstart', down)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', up)
      el.removeEventListener('touchcancel', up)
    }
  }, [form])

  const tray = useContext(TrayContext)
  const unavailable = answer && answer !== 'failed' && !answer.readable ? answer.commentUnavailable : undefined
  const movedToSite = answer && answer !== 'failed' && !answer.readable ? answer.movedToSite : undefined
  const url = view?.url ?? req.card.url
  const quote = req.find ?? req.card.quote
  const figures = useMemo<PictureRef[]>(() => (view ? view.blocks.flatMap((b) => (b.t === 'figure' ? [{ id: b.image, mime: 'image/jpeg', ...(b.caption ? { caption: b.caption } : {}) }] : [])) : []), [view])
  const card: LinkCard = { ...req.card, ...(view ? { title: view.title, site: view.site, published: view.datesVerified ? view.published : view.published ?? req.card.published, modified: view.datesVerified ? view.modified : req.card.modified, datesVerified: view.datesVerified ?? req.card.datesVerified, minutes: view.minutes ?? view.readMinutes, readable: true } : {}) }
  const brand = brandOfAddress(url)
  // An article that opens with a picture: that one is its leading plate (in its own size, with its caption), not the
  // card's copy of it again above the same picture.
  const opening = view?.blocks[0]?.t === 'figure' ? view.blocks[0] : undefined
  const lead = opening?.image ?? view?.lead ?? req.card.image
  const byline = view?.byline
  const articleMeta = useArticleMeta(card)
  const note = view?.note ?? req.card.note
  // What Faro called it («Crónica», «Opinión») goes with the masthead, as on its card; the rest is what it says of it.
  const split = splitEditorialNote(note)
  const rubric = split?.rubric
  const noteBody = split?.body ?? note
  const highlights = (view?.highlights?.length ? view.highlights : req.card.highlights)?.slice(0, 4)
  const lang = view?.lang ?? req.card.lang
  const dir = view?.dir ?? req.card.dir
  const canAsk = !!tray && (!!req.source || req.ref >= 0)
  const openOut = () => openExternal(quote ? textFragment(url, quote) : url)
  const retry = () => {
    layer.current?.querySelector<HTMLElement>('.rd-title')?.focus({ preventScroll: true })
    setSlow(false)
    setAnswer(undefined)
  }
  const copyUrl = () => void copyText(url).then(setCopied)
  const askArticle = () => {
    if (!canAsk) return
    const pointed = req.source
      ? [{ out: { kind: 'source' as const, message: req.message, url }, shown: { kind: 'source' as const, message: req.message, url, site: card.site, title: card.title } }]
      : refsFrom([{ message: req.message, ref: req.ref, url, site: card.site, title: card.title, ...articleDates(card) }])
    if (!pointed.length) return
    if (modal) onClose()
    tray!.ask(pointed)
  }

  const jump = (block: number) => {
    const s = scroller.current
    const el = s?.querySelector<HTMLElement>(`[data-block="${block}"]`)
    if (!s || !el) return
    s.scrollTo({ top: s.scrollTop + el.getBoundingClientRect().top - s.getBoundingClientRect().top - 12, behavior: stillNow() ? 'auto' : 'smooth' })
    el.focus({ preventScroll: true })
  }

  const inner = (
    <>
      <div className="rd-head">
        {form === 'sheet' && (
          <span className="rd-handle" aria-hidden="true">
            <ControlArt name="handle" className="ex-24" />
          </span>
        )}
        <div className="rd-bar">
          <button type="button" className="rd-act" aria-label={t('articulos.cerrarLector')} title={t('articulos.cerrarLector')} onClick={onClose}>
            <ControlArt name="close" className="ex-24" />
          </button>
          {/* The minutes left, on one line: where the bar is too narrow for the phrase (320 px), only «4 MIN» is drawn,
              and a screen reader still hears the whole of it. */}
          <span className="rd-left">
            {left ? (
              <>
                <span className="rd-left-long">{t('articulos.quedan', { n: left })}</span>
                <span className="rd-left-short" aria-hidden="true">
                  {t('articulos.min', { n: left })}
                </span>
              </>
            ) : null}
          </span>
          <div className="rd-size-wrap">
            <button type="button" className="rd-act" aria-label={t('articulos.letra')} title={t('articulos.letra')} aria-expanded={sizing} onClick={() => setSizing(!sizing)}>
              <ControlArt name="size" />
            </button>
            {sizing && (
              <div className="rd-size" role="group" aria-label={t('articulos.letra')}>
                <button type="button" className="rd-act" aria-label={t('articulos.letraMenor')} title={t('articulos.letraMenor')} disabled={scale <= 1} onClick={() => size(stepScale(scale, -1))}>
                  <ControlArt name="smaller" />
                </button>
                <span className="rd-size-n">{Math.round(scale * 100)} %</span>
                <button type="button" className="rd-act" aria-label={t('articulos.letraMayor')} title={t('articulos.letraMayor')} disabled={scale >= 2} onClick={() => size(stepScale(scale, 1))}>
                  <ControlArt name="bigger" />
                </button>
              </div>
            )}
          </div>
          {canAsk && (
            <button type="button" className="rd-act" aria-label={t('articulos.preguntarSobreEste')} title={t('articulos.preguntarSobreEste')} onClick={askArticle}>
              <ControlArt name="ask" />
            </button>
          )}
          <button type="button" className="rd-act" aria-label={copied ? t('chat.copiado') : t('articulos.copiarEnlace')} title={t('articulos.copiarEnlace')} onClick={copyUrl}>
            <AnswerArt act={copied ? 'copied' : 'copy'} />
          </button>
          {canShare() && (
            <button type="button" className="rd-act" aria-label={t('chat.compartir')} title={t('chat.compartir')} onClick={() => void shareText(url)}>
              <AnswerArt act="share" />
            </button>
          )}
          <button type="button" className="rd-act" aria-label={t('articulos.abrirEnLaWeb')} title={t('articulos.abrirEnLaWeb')} onClick={openOut}>
            <ControlArt name="web" />
          </button>
        </div>
        <span className="rd-progress" aria-hidden="true" />
        <span className="sr" role="status">
          {said || (copied ? t('chat.copiado') : '')}
        </span>
      </div>
      <div ref={scroller} className="rd-scroll" onScroll={onScroll}>
        <article className="rd-article" lang={lang} dir={dir} aria-labelledby={titleId}>
          <div className="rd-lead">
            <Lead image={lead} url={url} onOpen={opening ? () => setViewing(0) : undefined} />
            {opening?.caption && <p className="rd-caption">{opening.caption}</p>}
          </div>
          <p className="rd-meta">
            {rubric && <span className="ac-rubric">{rubric}</span>}
            {brand && <Mark mark={{ kind: 'brand', id: brand }} className="ac-brand" />}
            <span>{[publisherName(card.site), ...articleMeta.slice(1)].join(' · ')}</span>
          </p>
          <h1 className="rd-title" id={titleId} tabIndex={-1}>
            {unavailable ? t('articulos.comentarioReddit') : card.title}
          </h1>
          {view?.archive && <p className="rd-byline">{t('articulos.archivoReddit')}</p>}
          {byline && <p className="rd-byline">{t('articulos.por', { name: byline })}</p>}
          {(note || (highlights && highlights.length > 0) || (!!lit && !req.find && !!req.card.quote)) && (
            <aside className="rd-context" aria-label={t('articulos.loQueDiceFaro')}>
              <p className="rd-context-label" aria-hidden="true">
                {t('articulos.loQueDiceFaro')}
              </p>
              {note && <p className="rd-note">{noteBody}</p>}
              {/* The sentence Faro quoted, as it is in the page: a touch goes to it, lit in its place. */}
              {lit && !req.find && req.card.quote && (
                <button type="button" className="rd-quote" aria-label={`${t('articulos.citaDeFaro')}: ${req.card.quote}`} onClick={() => toLit()}>
                  <span aria-hidden="true">{t('chat.quoteClip', { clip: req.card.quote.replace(/^[\s"'«»“”‘’]+|[\s"'«»“”‘’]+$/g, '') })}</span>
                  <span className="rd-quote-go" aria-hidden="true">
                    <ControlArt name="down" />
                    {t('articulos.verlaEnElTexto')}
                  </span>
                </button>
              )}
              {highlights && highlights.length > 0 && (
                <ul className="rd-highlights" aria-label={t('articulos.puntosClave')}>
                  {highlights.map((pt, idx) => (
                    <li key={idx} className="rd-hl-item">
                      {pt}
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          )}
          {view && view.toc.length >= 3 && (
            <details className="rd-toc">
              <summary>
                {t('articulos.enEstaPagina')} ({view.toc.length})
              </summary>
              <ol>
                {view.toc.map((h) => (
                  <li key={h.block}>
                    <button type="button" className="link" onClick={() => jump(h.block)}>
                      {h.text}
                    </button>
                  </li>
                ))}
              </ol>
            </details>
          )}
          {/* Words selected here point to this card (chat/Tray.tsx): its message and number, and its name for the chip. A
              source's words point to nothing (it has no number): they are selected and copied as on any page. */}
          <div ref={body} className="rd-body selectable" data-message={req.message} data-ref={req.source ? undefined : req.ref} data-url={url} data-site={card.site} data-title={card.title} style={{ '--rd-step': scale } as CSSProperties}>
            {view ? (
              <Blocks blocks={view.blocks} from={opening ? 1 : 0} lit={lit} litWords={req.find ? t('articulos.senalado') : t('articulos.citaDeFaro')} onFigure={(image) => setViewing(Math.max(0, figures.findIndex((f) => f.id === image)))} />
            ) : answer === 'failed' || movedToSite || unavailable ? (
              <div className="rd-wait">
                <p role="alert">{unavailable ? t(unavailable === 'withdrawn' ? 'articulos.comentarioRetirado' : 'articulos.sinCopiaComentario') : movedToSite ? t('articulos.fuenteTrasladada', { site: movedToSite }) : t('articulos.noPudeTraerlo')}</p>
                {answer === 'failed' && (
                  <button type="button" className="rd-act rd-out" onClick={retry}>{t('ui.reintentar')}</button>
                )}
                <button type="button" className="rd-act rd-out" onClick={() => openExternal(url)}>
                  <ControlArt name="web" />
                  <span>{t('articulos.abrirEnLaWeb')}</span>
                </button>
              </div>
            ) : (
              slow && <p className="rd-wait">{t('articulos.trayendo')}</p>
            )}
          </div>
        </article>
      </div>
      {modal && foot && <div className="rd-foot">{foot}</div>}
      {viewing !== null && figures.length > 0 && <PictureViewer images={figures} start={viewing} onClose={() => setViewing(null)} />}
    </>
  )
  return form === 'panel' ? (
    <aside ref={layer as RefObject<HTMLElement>} className="rd rd-panel" aria-labelledby={titleId}>
      {inner}
    </aside>
  ) : (
    <div className={`rd-layer rd-layer-${form}`}>
      <div className="rd-veil" aria-hidden="true" onClick={onClose} />
      <div ref={layer as RefObject<HTMLDivElement>} className={`rd rd-${form}`} role="dialog" aria-modal="true" aria-labelledby={titleId} data-modal>
        {inner}
      </div>
    </div>
  )
}

/**
 * The article's picture, as a mounted plate (a touch shows it large when it is one of the body's); without one, the
 * card's own watercolour (the same one, from its address).
 */
function Lead({ image, url, onOpen }: { image?: string; url: string; onOpen?: () => void }) {
  const picture = useMedia(image)
  if (!image || picture.failed)
    return (
      <span className="rd-plate painted">
        <Wash scene="still" seed={cardSeed(url)} size="card" />
      </span>
    )
  return onOpen ? (
    <button type="button" className="rd-plate" aria-label={t('chat.verImagen')} disabled={!picture.url} onClick={onOpen}>
      {picture.url && <img src={picture.url} alt="" draggable={false} />}
    </button>
  ) : (
    <span className="rd-plate">{picture.url && <img src={picture.url} alt="" draggable={false} />}</span>
  )
}

/** A picture of the body, mounted; a touch shows it large. */
function Figure({ image, caption, onOpen }: { image: string; caption?: string; onOpen: () => void }) {
  const picture = useMedia(image)
  if (picture.failed) return null
  return (
    <figure className="rd-figure">
      <button type="button" className="rd-plate" aria-label={caption || t('chat.verImagen')} onClick={onOpen} disabled={!picture.url}>
        {picture.url && <img src={picture.url} alt="" draggable={false} />}
      </button>
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  )
}

/** A link of the article: only to a whole http(s) address (else its words alone), its words never misleading where it goes. */
const safe = (href: string) => (safeHref(href) ? href : undefined)

function Runs({ runs, litWords }: { runs: readonly (Run | LitRun)[]; litWords?: string }) {
  let told = false
  return (
    <>
      {runs.map((r, i) => {
        let node: ReactNode = r.href ? (
          <a href={safe(r.href)} target="_blank" rel="noopener noreferrer">
            {linkText(r.s, r.href)}
          </a>
        ) : (
          r.s
        )
        if (r.i) node = <em>{node}</em>
        if (r.b) node = <strong>{node}</strong>
        if ('lit' in r && r.lit) {
          // Its name for a screen reader is drawn by the stylesheet (`data-said`, articulos.css), never written in the
          // body: words of the app would go into what she selects, copies and points to as if they were the page's.
          const first = !told
          told = true
          node = (
            <mark className="rd-lit" data-said={(first && litWords) || undefined}>
              {node}
            </mark>
          )
        }
        return <Fragment key={i}>{node}</Fragment>
      })}
    </>
  )
}

/** The body: headings, paragraphs, quotes, lists, code, pictures and rules, each a block she can be taken to. */
function Blocks({ blocks, from, lit, litWords, onFigure }: { blocks: ReaderBlock[]; from: number; lit?: { block: number; from: number; to: number }; litWords: string; onFigure: (image: string) => void }) {
  const out: ReactNode[] = []
  const runsOf = (i: number, runs: Run[]) => (lit && lit.block === i ? <Runs runs={litRuns(runs, lit.from, lit.to)} litWords={litWords} /> : <Runs runs={runs} />)
  for (let i = from; i < blocks.length; i++) {
    const b = blocks[i]!
    switch (b.t) {
      case 'h': {
        const H = b.level === 2 ? 'h2' : 'h3'
        out.push(
          <H key={i} data-block={i} tabIndex={-1}>
            {runsOf(i, b.runs)}
          </H>,
        )
        break
      }
      case 'p':
        out.push(
          <p key={i} data-block={i}>
            {runsOf(i, b.runs)}
          </p>,
        )
        break
      case 'quote':
        out.push(
          <blockquote key={i} data-block={i}>
            {runsOf(i, b.runs)}
          </blockquote>,
        )
        break
      case 'li': {
        // Consecutive items are one list; a second level is indented within it.
        const from = i
        const ordered = b.ordered
        const items: ReactNode[] = []
        while (i < blocks.length && blocks[i]!.t === 'li' && (blocks[i] as { ordered: boolean }).ordered === ordered) {
          const li = blocks[i] as Extract<ReaderBlock, { t: 'li' }>
          items.push(
            <li key={i} data-block={i} className={li.depth ? 'rd-li-1' : undefined}>
              {runsOf(i, li.runs)}
            </li>,
          )
          i++
        }
        i--
        out.push(ordered ? <ol key={`l${from}`}>{items}</ol> : <ul key={`l${from}`}>{items}</ul>)
        break
      }
      case 'pre':
        out.push(
          <pre key={i} data-block={i} tabIndex={0}>
            {b.s}
          </pre>,
        )
        break
      case 'figure':
        out.push(<Figure key={i} image={b.image} caption={b.caption} onOpen={() => onFigure(b.image)} />)
        break
      case 'hr':
        out.push(<hr key={i} />)
        break
    }
  }
  return <>{out}</>
}
