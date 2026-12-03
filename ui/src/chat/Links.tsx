import { articleDates } from '../../../shared/article-dates.ts'
import { useArticleMeta } from './article-meta.ts'
import { offerDeadline } from '../../../shared/product-offer.ts'
import { Fragment, useContext, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type SyntheticEvent } from 'react'
import { haptic, openExternal } from '../api/platform.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { Mark } from '../art/Marks.tsx'
import { StepArt } from '../art/StepArt.tsx'
import { Wash } from '../art/Wash.tsx'
import { cardSeed, cleanPageDescription, nextInShelf, opensHere, publisherName, readMinutesOf, shelve, splitEditorialNote, storyPhoto, type Placed, type StoryPhoto } from '../components/chat/articles.ts'
import { refsFrom } from '../components/chat/refs.ts'
import type { LinkCard } from '../components/chat/visual/types.ts'
import { shopPriceParts } from '../fmt.ts'
import { GESTURE } from '../components/explore/gesture.ts'
import { fresh } from '../components/explore/motion.ts'
import { copyText } from '../components/take.ts'
import { brandOfAddress } from '../art/marks.ts'
import { locale, t } from '../i18n/index.ts'
import { useVisualMessage } from './context.ts'
import { useMedia } from './hooks.ts'
import { pickedIn, pickRange, picksNow, togglePick, usePicks, type Pick } from './picks.ts'
import { useReader } from './Reader.tsx'
import { desktopMenu, TrayContext } from './Tray.tsx'
import '../styles/articulos.css'

/*
 * What Faro found for her, in the chat. Laid out by the code, never by the model, and
 * each thing shown as what it is (components/chat/articles.ts `linkRole`):
 *   · A story is told open on the page, one after another with a thread between them, never a boxed card: its mark
 *     and its headline, what Faro says of it, its picture wide under the words, and a quiet line with what a touch
 *     does (it reads here, and how long), asking about it, and whose it is. One without a picture is its words alone.
 *   · A thing has its price as a figure, and a white background melts into the paper by day.
 *   · A plain link (a home page, a tool, a page whose preview could not be read) is one line that opens outside:
 *     it is not dressed up as something to read.
 * A story opens in Faro's reader (chat/Reader.tsx); what she picks is marked with a brush stroke of ink under the
 * title, not with a box of colour, and she can ask about one or several.
 */

/**
 * Product photos whose background is white, by their address: they are printed on the paper instead of framed. A
 * ficha's picture (chat/Facts.tsx) is the same picture as here, so it is read once for both.
 */
export const whiteGround = new Map<string, boolean>()

/** Whether a loaded picture has a white (or nearly white) background all round: read once from a tiny copy of it. */
export function hasWhiteGround(img: HTMLImageElement): boolean {
  try {
    const n = 12
    const canvas = document.createElement('canvas')
    canvas.width = n
    canvas.height = n
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return false
    ctx.drawImage(img, 0, 0, n, n)
    const px = ctx.getImageData(0, 0, n, n).data
    let edge = 0
    let white = 0
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (x !== 0 && y !== 0 && x !== n - 1 && y !== n - 1) continue
        const i = (y * n + x) * 4
        edge++
        if (px[i + 3]! < 16 || (px[i]! > 238 && px[i + 1]! > 238 && px[i + 2]! > 238)) white++
      }
    }
    return white / edge > 0.9
  } catch {
    return false
  }
}

/** Whether she has selected words inside this card (on the Mac a card's words can be copied): a click is not a tap then. */
function selectingIn(el: Element): boolean {
  const s = typeof getSelection === 'function' ? getSelection() : null
  return !!s && !s.isCollapsed && !!s.anchorNode && el.contains(s.anchorNode)
}

/** A card as a pick: how the Mac names it, and what the tray's thumbnail and the chip show. */
const asPick = (item: LinkCard, message: string): Pick => ({
  message,
  ref: item.ref!,
  url: item.url,
  site: item.site,
  title: item.title,
  ...articleDates(item),
  ...(item.image ? { image: item.image } : {}),
})

/** A title within a line of the Mac's menu (its labels are at most 60 characters). */
const short = (title: string) => (title.length > 36 ? `${title.slice(0, 35).trimEnd()}…` : title)

/** How a thing is drawn: a story told open on the page, a thing with its price, or a plain link. */
type Form = 'story' | 'product' | 'link'

/** A saved offer keeps its observation date. An open conversation also updates when the shop's deadline passes. */
function ProductOffer({ item, id }: { item: LinkCard; id: string }) {
  const deadline = offerDeadline(item.priceValidUntil)
  const [, setClock] = useState(0)
  useEffect(() => {
    if (!deadline || deadline <= Date.now()) return
    let timer: ReturnType<typeof setTimeout>
    function refresh() {
      const remaining = deadline! - Date.now()
      if (remaining <= 0) setClock(n => n + 1)
      else timer = setTimeout(refresh, Math.min(remaining, 2_147_483_647))
    }
    refresh()
    document.addEventListener('visibilitychange', refreshOnReturn)
    function refreshOnReturn() { clearTimeout(timer); refresh() }
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refreshOnReturn) }
  }, [deadline])
  const expired = deadline !== undefined && Date.now() >= deadline
  const date = item.offerReadAt && new Date(item.offerReadAt).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' })
  return (
    <div className="ac-offer" id={id}>
      <span className="ac-shop">{item.seller && item.seller !== item.site ? item.seller + ' · ' : ''}{item.site}</span>
      {!expired && item.price && (
        <span className="ac-figure">
          {shopPriceParts(item.price, !!item.offerReadAt).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}
        </span>
      )}
      {expired ? <span>{t('articulos.ofertaCaducada')}</span> : item.availability && <span>{t(`articulos.${item.availability}`)}</span>}
      {date && (item.price || item.availability || expired) && <span>{t('articulos.consultado', { date })}</span>}
    </div>
  )
}

function Card({ item, form, photo = 'wide', order, at, of, message, onRange }: { item: LinkCard; form: Form; photo?: StoryPhoto; order: number; at: number; of: number; message: string | undefined; onRange: (item: LinkCard) => void }) {
  const picture = useMedia(item.image)
  const pictured = !!item.image && !picture.failed
  const product = form === 'product'
  const [cut, setCut] = useState<boolean>(() => (item.image ? (whiteGround.get(item.image) ?? false) : false))
  const reader = useReader()
  const here = form !== 'link' && !product && !!reader && opensHere(item, message)
  const button = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const metaId = useId()
  const noteId = useId()
  const aboutId = useId()
  const noteSplit = splitEditorialNote(item.note)
  const fallbackDesc = !noteSplit ? cleanPageDescription(item.description, item.title) : undefined
  const said = noteSplit?.body ?? fallbackDesc
  const brand = brandOfAddress(item.url)
  const masthead = publisherName(item.site)
  const minutes = here ? readMinutesOf(item) : undefined
  // On a story the minutes are said by what a touch does («Leer aquí · 6 min»), not twice.
  const facts = useArticleMeta(item).slice(1, form === 'story' && minutes ? -1 : undefined)
  const tray = useContext(TrayContext)
  const { list } = usePicks()
  const pickable = item.ref !== undefined && !!message
  const picked = pickable && pickedIn(list, message!, item.ref!)
  /** A long press just picked it: the click that ends the press is not a tap. */
  const held = useRef(false)
  const press = useRef<{ x: number; y: number; timer: number } | null>(null)

  useEffect(() => {
    return () => {
      if (press.current) clearTimeout(press.current.timer)
    }
  }, [])

  // A product on a white background is printed on the paper (the white melts into it); any other is a print laid on it.
  const onImgLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    if (!product || !item.image) return
    let white = whiteGround.get(item.image)
    if (white === undefined) {
      white = hasWhiteGround(e.currentTarget)
      whiteGround.set(item.image, white)
    }
    setCut(white)
  }

  const open = () => {
    if (here) reader!.open({ message: message!, ref: item.ref!, card: item, from: button.current })
    else {
      reader?.reserve()
      openExternal(item.url)
    }
  }
  const askCard = (e: MouseEvent) => {
    e.stopPropagation()
    if (pickable) tray?.ask(refsFrom([asPick(item, message!)]))
  }
  const toggle = () => {
    if (pickable && togglePick(asPick(item, message!)) === 1) void haptic('selection')
  }
  /** A click or a tap: ⌘ picks, ⇧ picks the stretch, and once something is picked a touch picks or lets go. */
  const tap = (e: MouseEvent) => {
    if (held.current) {
      held.current = false
      return
    }
    if (pickable && (e.metaKey || e.ctrlKey)) toggle()
    else if (pickable && e.shiftKey) onRange(item)
    // From the keyboard (no pointer: `detail` 0) the title always opens, also while she picks.
    else if (pickable && list.length > 0 && e.detail > 0) toggle()
    else open()
  }
  const onCard = (e: MouseEvent<HTMLElement>) => {
    // Its own buttons answer for themselves; words she is selecting are not a tap.
    if (e.defaultPrevented || (e.target as Element).closest('button, a') || selectingIn(e.currentTarget)) return
    tap(e)
  }
  // The long press of the finger picks it (the mouse has the ring and ⌘).
  const down = (e: PointerEvent) => {
    held.current = false
    if (!pickable || e.pointerType === 'mouse' || !e.isPrimary || (e.target as Element | null)?.closest('button, a')) return
    const timer = window.setTimeout(() => {
      press.current = null
      held.current = true
      toggle()
    }, GESTURE.pressMs)
    press.current = { x: e.clientX, y: e.clientY, timer }
  }
  const moved = (e: PointerEvent) => {
    const p = press.current
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > GESTURE.slop) up()
  }
  const up = () => {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }
  // On the Mac, the system's own menu for the card.
  const menu = (e: MouseEvent) => {
    const show = desktopMenu()
    if (!show) return
    e.preventDefault()
    const title = short(item.title)
    void show([
      ...(here ? [{ id: 'm-read', label: t('articulos.leer') }] : []),
      ...(pickable ? [{ id: 'm-pick', label: picked ? t('articulos.quitarDeLoElegido', { title }) : t('articulos.elegir', { title }) }, { id: 'm-ask', label: t('articulos.preguntarSobreEste') }] : []),
      { separator: true as const },
      { id: 'm-out', label: t('articulos.abrirEnNavegador') },
      { id: 'm-copy', label: t('articulos.copiarEnlace') },
    ]).then((id) => {
      if (id === 'm-read') open()
      else if (id === 'm-pick') toggle()
      else if (id === 'm-ask') tray?.ask(refsFrom([asPick(item, message!)]))
      else if (id === 'm-out') openExternal(item.url)
      else if (id === 'm-copy') void copyText(item.url)
    })
  }
  const ring = picked ? t('articulos.quitarDeLoElegido', { title: item.title }) : t('articulos.elegir', { title: item.title })
  const arrows = (e: KeyboardEvent<HTMLButtonElement>) => {
    const to = nextInShelf(e.key, at, of)
    if (to === undefined || to === at) return
    const next = e.currentTarget.closest('.ac')?.querySelectorAll<HTMLButtonElement>('.ac-open')[to]
    if (!next) return
    e.preventDefault()
    next.focus({ preventScroll: true })
    next.closest('.ac-card')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  const handlers = { onClick: onCard, onPointerDown: down, onPointerMove: moved, onPointerUp: up, onPointerCancel: up, onContextMenu: menu }
  const pick = pickable && (
    <button type="button" className="ac-ring" aria-pressed={picked} aria-label={ring} title={ring} onClick={toggle}>
      <ControlArt name={picked ? 'picked' : 'ring'} />
    </button>
  )
  const ask = pickable && tray && (
    <button type="button" className="ac-ask" aria-label={`${t('articulos.preguntarSobreEste')}: ${item.title}`} title={t('articulos.preguntarSobreEste')} onClick={askCard}>
      <ControlArt name="ask" className="ac-ask-glyph" />
    </button>
  )
  const title = (
    <button
      ref={button}
      type="button"
      className="ac-open"
      data-article-open={here ? '' : undefined}
      id={titleId}
      aria-describedby={[metaId, noteSplit ? noteId : '', fallbackDesc ? aboutId : ''].filter(Boolean).join(' ')}
      aria-description={here ? undefined : t('articulos.seAbreFuera')}
      onClick={tap}
      onKeyDown={arrows}
    >
      {item.title}
    </button>
  )

  // A plain link: one line that opens outside. Its mark (the house's own drawing, or a small globe), its name, where
  // it is, and what Faro says of it; one whose page could not be read says so instead of pretending a preview.
  if (form === 'link') {
    const unread = item.kind === undefined && !item.description && !item.image
    return (
      <li className="ac-item" data-form="link" style={{ '--i': order } as CSSProperties}>
        <article className="ac-card ac-link" data-picked={picked || undefined} aria-labelledby={titleId} lang={item.lang} dir={item.dir} {...handlers}>
          {/* Its small picture when the page gave one; else the house's own drawing, or a small globe. */}
          <span className="ac-link-mark" aria-hidden="true" data-pictured={pictured || undefined}>
            {pictured ? picture.url && <img className="ac-img" src={picture.url} alt="" draggable={false} /> : brand ? <Mark mark={{ kind: 'brand', id: brand }} className="ac-brand" /> : <StepArt kind="web" />}
          </span>
          <div className="ac-words">
            <h3 className="ac-title">{title}</h3>
            <p className="ac-meta" id={metaId}>
              <span className="ac-site">{masthead}</span>
              {unread && <span className="ac-fact">{t('articulos.sinVistaPrevia')}</span>}
              {said && (
                <span className="ac-fact ac-said" id={noteSplit ? noteId : aboutId}>
                  {said}
                </span>
              )}
            </p>
          </div>
          {pick}
          <ControlArt name="web" className="ac-out" />
        </article>
      </li>
    )
  }

  // A story: open on the page. Its mark (the house's own drawing, or Faro's for something to read) and its headline,
  // what Faro says of it, its picture, and a quiet line under it: what a touch does, asking about it, whose it is.
  if (form === 'story') {
    return (
      <li className="ac-item" data-form="story" data-photo={pictured ? photo : undefined} style={{ '--i': order } as CSSProperties}>
        <article className="ac-card ac-story" data-picked={picked || undefined} aria-labelledby={titleId} lang={item.lang} dir={item.dir} {...handlers}>
          <div className="ac-words">
            <h3 className="ac-title">{title}</h3>
            {/* Whose it is, quietly, under the headline: what Faro called it, the house (its own drawing when Faro knows
                it), and when. */}
            <p className="ac-meta" id={metaId}>
              {noteSplit?.rubric && <span className="ac-rubric">{noteSplit.rubric}</span>}
              {brand && <Mark mark={{ kind: 'brand', id: brand }} className="ac-brand" />}
              <span className="ac-site">{masthead}</span>
              {facts.map((part, idx) => (
                <span key={idx} className="ac-fact">
                  {part}
                </span>
              ))}
            </p>
            {noteSplit && (
              <p className="ac-note" id={noteId}>
                {noteSplit.body}
              </p>
            )}
            {fallbackDesc && (
              <p className="ac-about" id={aboutId}>
                {fallbackDesc}
              </p>
            )}
          </div>
          {pictured && <div className="ac-photo">{picture.url && <img className="ac-img" src={picture.url} alt="" draggable={false} />}</div>}
          <div className="ac-foot">
            {/* What a touch does, said (the title's own name says it to a screen reader): it reads here, or opens outside. */}
            <span className={`ac-go${here ? ' here' : ''}`} aria-hidden="true">
              {here ? <StepArt kind="read" /> : <ControlArt name="web" />}
              {here ? (minutes ? t('articulos.leerAquiMin', { n: minutes }) : t('articulos.leerAqui')) : t('articulos.abrirFuera')}
            </span>
            {pickable && tray && (
              <button type="button" className="ac-act" aria-label={`${t('articulos.preguntarSobreEste')}: ${item.title}`} onClick={askCard}>
                <ControlArt name="ask" />
                {t('articulos.preguntar')}
              </button>
            )}
            {/* Picking it: the ring at the end of the line, when the pointer comes near or while she is picking. */}
            {pick}
          </div>
        </article>
      </li>
    )
  }

  return (
    <li className="ac-item" data-form="product" style={{ '--i': order } as CSSProperties}>
      <article className={`ac-card is-product${pictured ? ' pictured' : ''}`} data-picked={picked || undefined} aria-labelledby={titleId} lang={item.lang} dir={item.dir} {...handlers}>
        <div className="ac-photo" data-cut={pictured && cut ? '' : undefined}>
          {pictured ? picture.url && <img className="ac-img" src={picture.url} alt="" draggable={false} onLoad={onImgLoad} /> : <Wash scene="dawn" seed={cardSeed(item.url)} size="card" />}
          {ask}
          {pick}
        </div>
        <div className="ac-words">
          <h3 className="ac-title">{title}</h3>
          <ProductOffer item={item} id={metaId} />
          {noteSplit && (
            <p className="ac-note" id={noteId}>
              {noteSplit.body}
            </p>
          )}
          {fallbackDesc && (
            <p className="ac-about" id={aboutId}>
              {fallbackDesc}
            </p>
          )}
        </div>
      </article>
    </li>
  )
}

export function LinkCards({ items, label }: { items: LinkCard[]; label: string }) {
  const message = useVisualMessage()
  const picking = usePicks().list.length > 0
  // Only what has just arrived comes in one after another; a conversation opened again shows them in their place.
  const [entering] = useState(() => !!message && fresh(`${message.id}:articulos`, message.createdAt))
  const { articles, products, links } = shelve(items)
  /** ⇧-click: from the last thing of this answer she picked (or this one) to this one, all picked. */
  const range = (to: LinkCard) => {
    if (!message) return
    const order = [...articles, ...products, ...links].map((p) => p.item)
    const last = picksNow().list.filter((p) => p.message === message.id).at(-1)
    const end = order.indexOf(to)
    const from = last ? order.findIndex((it) => it.ref === last.ref) : end
    const [a, b] = from < 0 ? [end, end] : from < end ? [from, end] : [end, from]
    pickRange(order.slice(a, b + 1).flatMap((it) => (it.ref === undefined ? [] : [asPick(it, message.id)])))
  }
  const of = items.length
  const draw = (placed: Placed[], offset: number, form: Form) =>
    placed.map((p, i) => <Card key={p.index} item={p.item} form={form} photo={form === 'story' ? storyPhoto(i, placed.length) : undefined} order={p.index} at={offset + i} of={of} message={message?.id} onRange={range} />)
  const mixed = articles.length + products.length > 0
  return (
    <div className="ac" data-fresh={entering || undefined} data-picking={picking || undefined}>
      {articles.length > 0 && (
        <ul className="ac-list ac-articles" data-n={articles.length} aria-label={label}>
          {draw(articles, 0, 'story')}
        </ul>
      )}
      {products.length > 0 && (
        <ul className="ac-list ac-products" data-n={products.length} aria-label={articles.length ? t('articulos.productos') : label}>
          {draw(products, articles.length, 'product')}
        </ul>
      )}
      {links.length > 0 && (
        <>
          {mixed && <p className="ac-more">{t('articulos.masEnlaces')}</p>}
          <ul className="ac-list ac-links" data-n={links.length} aria-label={mixed ? t('articulos.masEnlaces') : label}>
            {draw(links, articles.length + products.length, 'link')}
          </ul>
        </>
      )}
    </div>
  )
}
