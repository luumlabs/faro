import { Children, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from 'react'
import { ControlArt } from '../art/ControlArt.tsx'
import type { ControlName } from '../art/controls.ts'
import { DOTS_MAX, pageAt, pageForKey } from '../components/chat/carousel.ts'
import { deckOwnsKey, largeScale, mountedSlides, overviewKey, presenterKey, rulerAt, shiftOf, slideLayoutKey, slideNotes, slideTitle, type KeyHop } from '../components/chat/visual/deck.ts'
import { fresh, stillNow } from '../components/explore/motion.ts'
import { t } from '../i18n/index.ts'
import '../styles/deck.css'
import { VisualContext } from './context.ts'
import { FollowContext } from './follow.ts'
import { IN_DECK, PlotContext, type PlotEnv } from './plot/context.ts'
import { Large, openFromButton } from './plot/Large.tsx'
import { SlideMark } from './SlideArt.tsx'

/*
 * A presentation in the conversation (docs/visual/diseno-visuales.md §1.11; critica.md §5, §11.3 V3): one slide at a
 * time, on a sheet of paper. A finger slides to the next one (the browser's own scrolling: its inertia, its snap, one
 * slide at a time); on the Mac, the drawn arrows of the bar or the keyboard's, wherever the focus is in the deck.
 * Under it, where she is: a button for each slide while they are few, and beyond ten the ruler (a hair with a brush
 * of ink where she is, and her number beside it). A polite voice says which slide she has come to.
 *
 * Only the slide on screen and its neighbours are mounted (deck.ts mountedSlides): forty slides are three sheets
 * drawn, the rest empty sheets of the same width. While she slides, each wash goes at 70 % of the ink. The first slide
 * of a deck that has just arrived rises; the history is already drawn.
 *
 * Seen large (chat/plot/Large.tsx) it is the presenter's: each slide a 16:9 sheet whose letter grows with it (deck.css,
 * container units), its points arriving one by one the first time she comes to it, the speaker notes under it (N or
 * the folded card; never in the conversation) and the whole screen where there is one (F or the four corners). On the
 * iPhone, standing, the same 16:9 sheet across the width; turning it is a native matter, decided apart (critica §5.11).
 *
 * It knows nothing of what a slide holds (chat/Slides.tsx draws them): only what each says aloud and to the presenter.
 */

/** What the deck asks of its small strip when the large one is put away: to be on the slide she left it at. */
interface StripHandle {
  jump(i: number): void
}

/** The slide a child of the deck draws (chat/Slides.tsx SlideBlock's `slide`), for its name and its notes. */
const slideOf = (child: unknown): unknown => (child && typeof child === 'object' && 'props' in child ? (child as { props?: { slide?: unknown } }).props?.slide : undefined)

const scrolls = (overflow: string | undefined) => overflow === 'auto' || overflow === 'scroll'

/** The elements between the one a key came from and the deck (the strip itself aside): what each does with keys. */
function hopsOf(target: EventTarget | null, deck: unknown): KeyHop[] {
  const hops: KeyHop[] = []
  const style = (globalThis as { getComputedStyle?: (el: Element) => CSSStyleDeclaration }).getComputedStyle
  for (let el = target as HTMLElement | null; el && el !== deck; el = el.parentElement) {
    if (el.classList?.contains('deck-strip') || el.classList?.contains('deck-page')) continue
    const s = style?.(el)
    const tag = typeof el.tagName === 'string' ? el.tagName : ''
    hops.push({
      field: tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true,
      scrollsX: scrolls(s?.overflowX) && el.scrollWidth > el.clientWidth + 1,
      scrollsY: scrolls(s?.overflowY) && el.scrollHeight > el.clientHeight + 1,
    })
  }
  return hops
}

/** The dot of a row of dots nearest a point across (its centre's distance), as the slide it stands for. */
function nearestDot(row: HTMLElement, x: number): number {
  let best = 0
  let gap = Infinity
  row.querySelectorAll('button').forEach((b, i) => {
    const r = b.getBoundingClientRect()
    const d = Math.abs(r.left + r.width / 2 - x)
    if (d < gap) [best, gap] = [i, d]
  })
  return best
}

/** Beyond ten slides: a hair across, a brush of ink where she is, and her number. A pointer on it takes her there. */
function Ruler({ index, count, title, onGo }: { index: number; count: number; title: string; onGo: (i: number, smooth: boolean) => void }) {
  const at = count > 1 ? index / (count - 1) : 0
  const to = (e: ReactPointerEvent<HTMLDivElement>, smooth: boolean) => {
    const r = e.currentTarget.getBoundingClientRect()
    onGo(rulerAt(e.clientX - r.left, r.width, count), smooth)
  }
  return (
    <span className="deck-where">
      <div
        className="deck-ruler"
        role="slider"
        tabIndex={-1}
        aria-label={t('chat.diapositivaDe', { n: index + 1, total: count })}
        aria-valuemin={1}
        aria-valuemax={count}
        aria-valuenow={index + 1}
        aria-valuetext={t('visual.diapositivaActual', { n: index + 1, total: count, title })}
        style={{ '--at': at } as CSSProperties}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId)
          to(e, true)
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) to(e, false)
        }}
      >
        <i className="deck-hair" />
        <i className="deck-here" />
      </div>
      <span className="deck-count" aria-hidden="true">
        {index + 1} / {count}
      </span>
    </span>
  )
}

function Strip({ slides, label, start, large, fresh: isFresh = false, onIndex, onLarge, handle }: { slides: ReactNode[]; label: string; start: number; large: boolean; fresh?: boolean; onIndex: (i: number) => void; onLarge: () => void; handle?: Ref<StripHandle> }) {
  const strip = useRef<HTMLOListElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const indexId = useId()
  const follow = useContext(FollowContext)
  const [index, setIndex] = useState(start)
  const shown = useRef(index)
  shown.current = index
  const count = slides.length
  const data = useMemo(() => slides.map(slideOf), [slides])
  const notesOf = useMemo(() => data.map(slideNotes), [data])
  const anyNotes = notesOf.some(Boolean)
  const mounted = mountedSlides(index, count)

  /** The strip takes the height of the slide on screen (seen large, every slide has the whole stage). */
  const fit = () => {
    const el = strip.current
    const page = el?.children[shown.current] as HTMLElement | undefined
    if (el && page && !large) el.style.height = `${page.offsetHeight}px`
  }
  useLayoutEffect(fit, [index])
  // A slide changes its own height too: a picture arrives, a chart's numbers are opened, the window is resized.
  useEffect(() => {
    const el = strip.current
    if (!el || large || typeof ResizeObserver !== 'function') return
    const seen = new ResizeObserver(fit)
    for (const page of el.children) seen.observe(page)
    return () => seen.disconnect()
  }, [count])
  const go = (i: number, smooth = true) => {
    const el = strip.current
    if (el) el.scrollTo({ left: i * el.clientWidth, behavior: !smooth || stillNow() ? 'auto' : 'smooth' })
  }
  useImperativeHandle(handle, () => ({ jump: (i) => go(i, false) }), [])
  // Opened at the slide she was on, before it is painted.
  useLayoutEffect(() => {
    const el = strip.current
    if (el && start) el.scrollLeft = start * el.clientWidth
  }, [])

  // While she slides, each wash lags behind its ink (at 70 %): one frame at a time, never with reduced motion.
  const frame = useRef(0)
  const drift = () => {
    frame.current = 0
    const el = strip.current
    if (!el) return
    const w = el.clientWidth
    for (let i = 0; i < el.children.length; i++) {
      const page = el.children[i] as HTMLElement
      if (page.childElementCount) page.style.setProperty('--shift', String(shiftOf(el.scrollLeft, w, i)))
    }
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const at = (i: number) => {
    if (i === index) return
    // A slide of another height must not drag the page she is reading.
    follow?.letGo()
    if (strip.current?.children[index]?.contains(document.activeElement)) root.current?.focus({ preventScroll: true })
    setIndex(i)
    onIndex(i)
  }
  const onScroll = (el: HTMLOListElement) => {
    at(pageAt(el.scrollLeft, el.clientWidth, count))
    if (!stillNow() && !frame.current) frame.current = requestAnimationFrame(drift)
  }

  // Where she has come to, said aloud once she stops (not on opening: the deck's own name says it).
  const [said, setSaid] = useState('')
  const opened = useRef(true)
  useEffect(() => {
    if (opened.current) {
      opened.current = false
      return
    }
    const later = window.setTimeout(() => setSaid(t('visual.diapositivaActual', { n: index + 1, total: count, title: slideTitle(data[index]) })), 300)
    return () => clearTimeout(later)
  }, [index])

  // Seen large: the first time she comes to a slide, its points arrive one by one.
  const visited = useRef(new Set<number>())
  const [arrived, setArrived] = useState(-1)
  useEffect(() => {
    if (!large || visited.current.has(index)) return
    visited.current.add(index)
    setArrived(index)
  }, [large, index])

  // The presenter's: the speaker notes, the slide overview index, and the whole screen (never Safari on the iPhone).
  const [notes, setNotes] = useState(false)
  const [overview, setOverview] = useState(false)
  const indexOpener = useRef<HTMLElement | null>(null)
  const openIndex = (from: HTMLElement) => {
    indexOpener.current = from
    setOverview(true)
  }
  const [full, setFull] = useState(false)
  const canFull = large && typeof document !== 'undefined' && !!document.fullscreenEnabled
  useEffect(() => {
    if (!canFull) return
    const changed = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [canFull])
  const screen = () => {
    if (!canFull) return
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void root.current?.closest<HTMLElement>('[data-modal]')?.requestFullscreen().catch(() => undefined)
  }

  // A chart on a slide seen large is drawn larger with it (its letter and its ink: diseno-visuales.md §1.7).
  const [wide, setWide] = useState(0)
  useLayoutEffect(() => {
    const el = strip.current
    if (!large || !el || typeof ResizeObserver !== 'function') return
    const measure = () => setWide(Math.min(el.clientWidth, (el.clientHeight * 16) / 9))
    measure()
    const seen = new ResizeObserver(measure)
    seen.observe(el)
    return () => seen.disconnect()
  }, [large])
  const env = useMemo<PlotEnv>(() => (large ? { ...IN_DECK, scale: largeScale(wide) } : IN_DECK), [large, wide])

  // Any key nobody used, from anywhere in the deck but a field or something that scrolls that way by itself: from a
  // drawn arrow of the bar too (it never moved before: diseno-visuales.md §1.11).
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
    const hops = hopsOf(e.target, e.currentTarget)
    const inField = hops.some((h) => h.field)
    if (e.key === 'Escape' && overview) {
      e.preventDefault()
      e.stopPropagation?.()
      return closeIndex()
    }
    if (!inField && count > 1 && overviewKey(e.key)) {
      e.preventDefault()
      return overview ? closeIndex() : openIndex(e.target as HTMLElement)
    }
    const nav = indexRef.current
    if (overview && nav?.contains(e.target as Node)) {
      const rows = [...nav.querySelectorAll<HTMLButtonElement>('.deck-index-item')]
      const here = rows.indexOf(e.target as HTMLButtonElement)
      const key = e.key === 'ArrowDown' ? 'ArrowRight' : e.key === 'ArrowUp' ? 'ArrowLeft' : e.key
      const to = pageForKey(key, here, rows.length)
      if (here >= 0 && to !== undefined) {
        e.preventDefault()
        const row = rows[to]!
        row.focus({ preventScroll: true })
        const item = row.getBoundingClientRect()
        const view = nav.getBoundingClientRect()
        if (item.top < view.top) nav.scrollTop += item.top - view.top
        else if (item.bottom > view.bottom) nav.scrollTop += item.bottom - view.bottom
      }
      return
    }
    const presenter = large ? presenterKey(e.key) : undefined
    if (presenter && !inField) {
      if (presenter === 'notes' && !anyNotes) return
      if (presenter === 'screen' && !canFull) return
      e.preventDefault()
      return presenter === 'notes' ? setNotes(!notes) : screen()
    }
    const to = pageForKey(e.key, index, count)
    if (to === undefined || !deckOwnsKey(e.key, hops)) return
    e.preventDefault()
    go(to)
  }

  /** The index leaves the page; if the keys were in it (or nowhere), they go back to the button that opens it, not to <body>. */
  const closeIndex = (picked = false) => {
    setOverview(false)
    const here = document.activeElement
    const list = root.current?.querySelector('.deck-index')
    if (!here || here === document.body || list?.contains(here)) {
      const back = indexOpener.current
      if (!picked && back?.isConnected) back.focus({ preventScroll: true })
      if (picked || !back || document.activeElement !== back) root.current?.querySelector<HTMLElement>('.deck-act-index')?.focus({ preventScroll: true })
    }
    indexOpener.current = null
  }
  const jumpFromIndex = (i: number) => {
    if (!strip.current || !strip.current.clientWidth) at(i)
    go(i)
    closeIndex(true)
  }
  // The index opens on her row: it scrolls itself (never the conversation) until the brush that says where she is is in
  // view. Where there are more rows than it shows, the paper fades over them, as at the foot of a sheet.
  const indexRef = useRef<HTMLElement>(null)
  const edges = (nav: HTMLElement) => {
    const mark = (name: string, on: boolean) => (on ? nav.setAttribute(name, '') : nav.removeAttribute(name))
    mark('data-above', nav.scrollTop > 2)
    mark('data-below', nav.scrollTop + nav.clientHeight < nav.scrollHeight - 2)
  }
  useLayoutEffect(() => {
    const nav = indexRef.current
    if (!overview || !nav) return
    const selected = nav.querySelector<HTMLElement>('[aria-current="step"]')
    const row = selected?.closest('li')
    if (row && nav.scrollHeight > nav.clientHeight) nav.scrollTop = Math.max(0, Math.min(nav.scrollHeight - nav.clientHeight, row.offsetTop - (nav.clientHeight - row.offsetHeight) / 2))
    selected?.focus({ preventScroll: true })
    edges(nav)
  }, [overview])

  const title = slideTitle(data[index])
  const act = (name: ControlName, words: string, onClick: (event: MouseEvent<HTMLButtonElement>) => void, extra: Record<string, unknown> = {}) => (
    <button type="button" className={`deck-act deck-act-${name}`} aria-label={words} title={words} onClick={onClick} {...extra}>
      <ControlArt name={name} className="ex-24" />
    </button>
  )
  return (
    <div ref={root} className={large ? 'deck deck-presenting' : 'deck'} role="group" aria-label={label} aria-description={t('visual.laminas', { n: count })} tabIndex={0} onKeyDown={onKey}>
      <ol ref={strip} className="deck-strip" onScroll={(e) => onScroll(e.currentTarget)}>
        {slides.map((slide, i) => {
          const on = i >= mounted.from && i <= mounted.to
          return (
            <li key={i} className="deck-page" aria-label={t('chat.diapositivaDe', { n: i + 1, total: count })} inert={i !== index} aria-hidden={i !== index || undefined} data-fresh={isFresh && i === 0 ? '' : undefined} data-arrive={large && i === arrived ? '' : undefined}>
              {on && <PlotContext value={env}>{slide}</PlotContext>}
            </li>
          )
        })}
      </ol>
      {count > 1 && overview && (
        <nav ref={indexRef} id={indexId} className="deck-index" aria-label={t('visual.indiceLaminas')} onScroll={(e) => edges(e.currentTarget)}>
          <ol className="deck-index-list">
            {data.map((s, i) => {
              const name = slideTitle(s) || t('visual.sinTitulo', { n: i + 1 })
              return (
                <li key={i}>
                  <button type="button" className="deck-index-item" aria-current={i === index ? 'step' : undefined} onClick={() => jumpFromIndex(i)}>
                    <span className="deck-index-num">{String(i + 1).padStart(2, '0')}</span>
                    <span className="deck-index-meta">
                      <span className="deck-index-title">{name}</span>
                      <span className="deck-index-kind">{t(slideLayoutKey(s))}</span>
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        </nav>
      )}
      {large && anyNotes && notes && (
        <section className="deck-notes" aria-label={t('visual.notas')}>
          <p>{notesOf[index] ?? ''}</p>
        </section>
      )}
      <div className="deck-bar">
        {count > 1 && act('prev', t('chat.anterior'), () => go(index - 1), { disabled: index === 0 })}
        {count > 1 &&
          (count <= DOTS_MAX ? (
            // A finger on the row of dots is a finger on the ruler: it takes her to the dot nearest it, and along the row
            // as it moves. Each dot is no wider than its share of the row, so the row is what she presses (44 pt tall).
            <ol
              className="deck-dots"
              onPointerDown={(e) => {
                if (e.pointerType === 'mouse') return
                // (A pointer the page no longer has cannot be held: the dot is still the one under it.)
                try {
                  e.currentTarget.setPointerCapture?.(e.pointerId)
                } catch {}
                go(nearestDot(e.currentTarget, e.clientX), true)
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture?.(e.pointerId)) go(nearestDot(e.currentTarget, e.clientX), false)
              }}
            >
              {slides.map((_, i) => (
                <li key={i}>
                  <button type="button" aria-label={t('visual.irADiapositiva', { n: i + 1 })} aria-current={i === index ? 'step' : undefined} onClick={() => go(i)}>
                    <i />
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <Ruler index={index} count={count} title={title} onGo={(i, smooth) => go(i, smooth)} />
          ))}
        {count > 1 && act('next', t('chat.siguiente'), () => go(index + 1), { disabled: index === count - 1 })}
        <span className="deck-tools">
          {count > 1 && (
            <button
              type="button"
              className="deck-act deck-act-index"
              aria-label={t('visual.indiceLaminas')}
              title={t('visual.indiceLaminas')}
              aria-expanded={overview}
              aria-controls={overview ? indexId : undefined}
              aria-description={t('chat.diapositivaDe', { n: index + 1, total: count })}
              onClick={(e) => overview ? closeIndex() : openIndex(e.currentTarget)}
            >
              <SlideMark name="index" />
              <span className="deck-index-count" aria-hidden="true">{index + 1} / {count}</span>
            </button>
          )}
          {large && anyNotes && act('notes', t('visual.notas'), () => setNotes(!notes), { 'aria-pressed': notes })}
          {canFull && act('screen', t('visual.pantallaCompleta'), screen, { 'aria-pressed': full })}
          {large ? act('close', t('chat.cerrar'), onLarge) : act('large', t('chat.verGrande'), openFromButton(onLarge), { 'aria-haspopup': 'dialog' })}
        </span>
      </div>
      <span className="sr" aria-live="polite">
        {said}
      </span>
    </div>
  )
}

/**
 * A deck: its strip in the conversation and, when she asks for it, the same slides seen large (chat/plot/Large.tsx).
 * Esc or the cross puts the large one away; the conversation behind it is out of reach meanwhile.
 */
export function Deck({ label, children }: { label: string; children: ReactNode }) {
  const slides = Children.toArray(children)
  const [large, setLarge] = useState(false)
  // Its first slide rises only when the deck has just arrived (never again in this session).
  const message = useContext(VisualContext)
  const [arriving] = useState(() => !!message && fresh(`${message.id}:deck`, message.createdAt))
  // Where she is, in whichever of the two is on screen; closing the large one leaves the small one on the same slide.
  const index = useRef(0)
  const small = useRef<StripHandle>(null)
  const close = () => {
    setLarge(false)
    small.current?.jump(index.current)
  }
  return (
    <>
      <Strip slides={slides} label={label} start={0} large={false} fresh={arriving} onIndex={(i) => (index.current = i)} onLarge={() => setLarge(true)} handle={small} />
      {large && (
        <Large label={label} className="deck-large" focus=".deck" onClose={close}>
          <Strip slides={slides} label={label} start={index.current} large onIndex={(i) => (index.current = i)} onLarge={close} />
        </Large>
      )}
    </>
  )
}
