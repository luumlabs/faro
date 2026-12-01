import { createContext, useContext, useEffect, useRef, useState, type PointerEvent } from 'react'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { ControlArt } from '../art/ControlArt.tsx'
import { Wash } from '../art/Wash.tsx'
import { cardSeed } from '../components/chat/articles.ts'
import { pointedFrom, quoteOf, refsFrom, selectionTarget, type Pointed, type Target, type Zone } from '../components/chat/refs.ts'
import { copyText } from '../components/take.ts'
import { t } from '../i18n/index.ts'
import { useMedia } from './hooks.ts'
import { clearPicks, PICK_MAX, usePicks, type Pick } from './picks.ts'
import { ReaderShown, useReader } from './Reader.tsx'
import '../styles/senalado.css'

/*
 * The tray (docs/visual/diseno-articulos.md §1.4): a strip of raised paper just over the field, as wide as it, with two
 * faces of the same piece:
 *
 *  - what she picked (cards): Preguntar · Comparar · Resumir, and the cross that lets them go;
 *  - what she selected (words of an answer of Faro's, or of the reader): Preguntar · Copiar, and the cross.
 *
 * «Preguntar» puts what she points to in the field as chips and leaves the question to her; «Comparar» and
 * «Resumir» are sent at once as her message, in her language, with the references. The main action is the only one
 * with light behind its drawing: it is what asks for her hand. The drawings are silent; the words are their names.
 *
 * It lives far from the selection on purpose: no bar floats over the words, where iOS puts its own edit menu. In the
 * reader's sheet (which covers the field) the same tray sits at the sheet's foot, with only the face of the words.
 */

/** What the tray does with what she points to: the chat on screen gives it (views/Faro.tsx). */
export interface TrayActions {
  /** Into the field, as chips, with the caret after them. */
  ask: (pointed: Pointed[]) => void
  /** Sent at once as her message. */
  send: (text: string, pointed: Pointed[]) => void
}
export const TrayContext = createContext<TrayActions | undefined>(undefined)

type MenuItem = { id: string; label: string } | { separator: true }
/** The Mac's own context menu, drawn by the system (desktop/src/main.ts `faro:menu`); none elsewhere. */
export function desktopMenu(): ((items: MenuItem[]) => Promise<string | null>) | undefined {
  const bridge = (window as unknown as { faroDesktop?: { menu?: (items: MenuItem[]) => Promise<string | null> } }).faroDesktop
  return typeof bridge?.menu === 'function' ? bridge.menu : undefined
}

/** Where words can be pointed to from: an answer of Faro's, or the reader's body. */
const POINTABLE = '.prose.his[data-message], .rd-body[data-message][data-ref]'

interface Selected {
  target: Target
  quote: string
  /** In the reader: the article's own name, for the chip. */
  card?: { url: string; site: string; title: string }
  zone: Element
}

/** The words she has selected, when both ends are in one pointable place inside `scope`. */
function readSelection(scope: Element | null): Selected | undefined {
  const s = typeof getSelection === 'function' ? getSelection() : null
  if (!scope || !s || s.isCollapsed || !s.rangeCount) return undefined
  const zoneOf = (n: Node | null): Zone | null => {
    const el = (n instanceof Element ? n : n?.parentElement)?.closest(POINTABLE)
    if (!el || !scope.contains(el)) return null
    return { node: el, kind: el.classList.contains('rd-body') ? 'page' : 'answer', message: el.getAttribute('data-message') ?? undefined, ref: el.getAttribute('data-ref') ?? undefined }
  }
  const start = zoneOf(s.anchorNode)
  const target = selectionTarget(start, zoneOf(s.focusNode))
  const quote = target ? quoteOf(s.toString()) : undefined
  if (!target || !quote || !start) return undefined
  const zone = start.node as HTMLElement
  const url = zone.dataset.url
  return { target, quote, zone, ...(target.kind === 'page' && url ? { card: { url, site: zone.dataset.site ?? '', title: zone.dataset.title ?? '' } } : {}) }
}

const isField = (el: Element | null) => !!el && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement || (el as HTMLElement).isContentEditable)

/** A picked card in the hand: its picture (or its watercolour), mounted, a little turned. */
function Thumb({ p, i }: { p: Pick; i: number }) {
  const picture = useMedia(p.image)
  return (
    <span className="tr-thumb" style={{ rotate: `${[-3, 2, -1][i % 3]}deg` }}>
      {p.image && !picture.failed ? picture.url && <img src={picture.url} alt="" draggable={false} /> : <Wash scene="still" seed={cardSeed(p.url)} size="card" />}
    </span>
  )
}

/** Over the chat's field; `inReader`, at the foot of the reader's sheet (only words there: there are no cards). */
export function Tray({ inReader = false }: { inReader?: boolean }) {
  const actions = useContext(TrayContext)
  const reader = useReader()
  const shown = useContext(ReaderShown)
  const picks = usePicks()
  const [selected, setSelected] = useState<Selected | undefined>()
  const [copied, setCopied] = useState<boolean | null>(null)
  const [full, setFull] = useState(false)
  /** Always in the page: where the tray is says where its words can be selected (the chat, or the reader's sheet). */
  const anchor = useRef<HTMLSpanElement>(null)
  /** A press on the tray is under way: the selection it may collapse is still what she points to. */
  const pressing = useRef(false)

  // Her selection, read a moment after it settles (so nothing blinks while she drags), and kept when it is lost by a
  // press on the tray itself.
  useEffect(() => {
    let frame = 0
    let wait = 0
    const read = () => {
      const scope = anchor.current?.closest(inReader ? '.rd' : '.chat') ?? null
      const found = readSelection(scope)
      if (found) setSelected(found)
      else if (!pressing.current) setSelected(undefined)
    }
    const changed = () => {
      cancelAnimationFrame(frame)
      clearTimeout(wait)
      frame = requestAnimationFrame(() => {
        wait = window.setTimeout(read, 120)
      })
    }
    document.addEventListener('selectionchange', changed)
    return () => {
      document.removeEventListener('selectionchange', changed)
      cancelAnimationFrame(frame)
      clearTimeout(wait)
    }
  }, [inReader])

  // A ninth card: one calm sentence, for a moment.
  const refused = useRef(picks.refused)
  useEffect(() => {
    if (picks.refused === refused.current) return
    refused.current = picks.refused
    setFull(true)
    const back = window.setTimeout(() => setFull(false), 3200)
    return () => clearTimeout(back)
  }, [picks.refused])

  useEffect(() => {
    if (copied === null) return
    const back = window.setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(back)
  }, [copied])

  const cards = inReader ? [] : picks.list
  // Esc lets go of what she picked, after the reader (which closes first) and never while she writes; an Esc a chart
  // already used to let go of what it lit is not this one. On the document, as the reader: spent before a request
  // waiting for her, on the window, would take it as its «No».
  useEffect(() => {
    if (!cards.length) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.rd, [data-modal]') || isField(document.activeElement)) return
      e.preventDefault()
      clearPicks()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [cards.length])

  const letGoOfWords = () => {
    getSelection()?.removeAllRanges()
    setSelected(undefined)
  }
  const askWords = (s: Selected) => {
    letGoOfWords()
    // The field is behind the reader's sheet: the sheet goes first (so the caret lands in the field, not back on the
    // card), and the question is hers to write.
    if (inReader) reader?.close()
    actions?.ask([pointedFrom(s.target, s.quote, s.card)])
  }

  // The Mac's menu on words she selected: Copiar · Preguntar sobre esto (only where a tray answers for them).
  useEffect(() => {
    const menu = desktopMenu()
    if (!menu) return
    const onMenu = (e: MouseEvent) => {
      const scope = anchor.current?.closest(inReader ? '.rd' : '.chat') ?? null
      const s = readSelection(scope)
      if (!s || !(e.target instanceof Node) || !s.zone.contains(e.target)) return
      e.preventDefault()
      void menu([
        { id: 'm-copy', label: t('chat.copiar') },
        { id: 'm-ask', label: t('articulos.preguntarSobreEsto') },
      ]).then((id) => {
        if (id === 'm-copy') void copyText(s.quote)
        else if (id === 'm-ask') askWords(s)
      })
    }
    document.addEventListener('contextmenu', onMenu)
    return () => document.removeEventListener('contextmenu', onMenu)
  })

  // A press here must not take her selection away before the button acts.
  const hold = (e: PointerEvent) => {
    pressing.current = true
    if (e.pointerType === 'mouse') e.preventDefault()
    window.setTimeout(() => (pressing.current = false), 600)
  }
  const n = cards.length
  const refs = () => refsFrom(cards)
  const done = (f: () => void) => () => {
    f()
    clearPicks()
  }
  // Over the reader's sheet the chat's tray waits: the sheet has its own.
  const hidden = !inReader && !!shown && shown.form !== 'panel'
  const words = hidden ? undefined : selected
  let face = null
  if (words)
    face = (
      <div className="tr" role="toolbar" aria-label={t('articulos.loSeleccionado')} onPointerDown={hold} onMouseDown={(e) => e.preventDefault()}>
        <p className="tr-quote">{`«${words.quote}»`}</p>
        <button type="button" className="tr-act tr-main" aria-label={t('articulos.preguntar')} title={t('articulos.preguntar')} onClick={() => askWords(words)}>
          <ControlArt name="ask" />
        </button>
        <button type="button" className="tr-act" aria-label={copied ? t('chat.copiado') : t('chat.copiar')} title={t('chat.copiar')} onClick={() => void copyText(words.quote).then(setCopied)}>
          <AnswerArt act={copied ? 'copied' : 'copy'} />
        </button>
        <button type="button" className="tr-act" aria-label={t('chat.cerrar')} title={t('chat.cerrar')} onClick={letGoOfWords}>
          <ControlArt name="close" />
        </button>
      </div>
    )
  else if (!hidden && (n > 0 || full))
    face = (
      <div className="tr" role="toolbar" aria-label={t('articulos.loElegido')} onPointerDown={hold} onMouseDown={(e) => e.preventDefault()}>
        {n > 0 && (
          <span className="tr-hand" aria-hidden="true">
            {cards.slice(-3).map((p, i) => (
              <Thumb key={`${p.message}:${p.ref}`} p={p} i={i} />
            ))}
          </span>
        )}
        <span className="tr-count">{full ? t('articulos.hastaN', { n: PICK_MAX }) : t('articulos.elegidos', { n })}</span>
        {n > 0 && (
          <span className="tr-acts">
            <button type="button" className={`tr-act${n === 1 ? ' tr-main' : ''}`} aria-label={t('articulos.preguntar')} title={t('articulos.preguntar')} onClick={done(() => actions?.ask(refs()))}>
              <ControlArt name="ask" />
            </button>
            {n >= 2 && (
              <button type="button" className="tr-act tr-main" aria-label={t('articulos.comparar')} title={t('articulos.comparar')} onClick={done(() => actions?.send(t('articulos.comparaEstos'), refs()))}>
                <ControlArt name="compare" />
              </button>
            )}
            <button type="button" className="tr-act" aria-label={t('articulos.resumir')} title={t('articulos.resumir')} onClick={done(() => actions?.send(n === 1 ? t('articulos.resumeEste') : t('articulos.resumeEstos'), refs()))}>
              <ControlArt name="sum" />
            </button>
            <button type="button" className="tr-act" aria-label={t('articulos.dejarDeElegir')} title={t('articulos.dejarDeElegir')} onClick={clearPicks}>
              <ControlArt name="close" />
            </button>
          </span>
        )}
      </div>
    )
  return (
    <>
      {face}
      {/* Always in the page, so what changes in it is heard: how many she has picked, or that it was copied. */}
      <span ref={anchor} className="sr" role="status" aria-live="polite">
        {copied ? t('chat.copiado') : n ? t('articulos.elegidosVivo', { n }) : ''}
      </span>
    </>
  )
}
