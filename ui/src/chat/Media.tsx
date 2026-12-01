import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { platform } from '../api/platform.ts'
import { api, getState, useStore } from '../api/store.ts'
import { keepNatively, nativeKeep } from '../api/keep-file.ts'
import { clock, docKind, keptName, shortName, sizeParts, type DocRef } from '../components/chat/attach.ts'
import { pageAt, pageForKey } from '../components/chat/carousel.ts'
import type { FileCard, GalleryImage, GalleryMode } from '../components/chat/visual/types.ts'
import { atRest, bound, pinched, REST, zoomAt, ZOOM_TAP, type Pinch, type View } from '../components/chat/zoom.ts'
import { holdInertOutside, topModal } from '../components/inert.ts'
import { num } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { useMedia } from './hooks.ts'

/*
 * A picture in the conversation. The Mac's images need the auth header, so they are never an <img src> to the
 * server: they are fetched and shown as object URLs, held while on screen and released after (api/media-cache.ts).
 * A picture she has just attached is shown from its own data until the server has it.
 *
 * Its box has its height from the start, so a picture that arrives late moves nothing below it.
 *
 * Every picture here is one of the conversation's own, by its id: a picture from the web was fetched, checked and
 * kept by the Mac (server/src/services/link-preview.ts) before it got one. Nothing is ever asked of another site.
 */

export interface PictureRef {
  id: string
  mime: string
  /** Hers, before the server has it: the picture's own data. */
  preview?: string
  /** Editorial step or comparison label ("Paso 1", "Antes", "Después"). */
  label?: string
  /** What is said under it when it is seen large. */
  caption?: string
  /** Brief editorial explanation shown alongside the caption. */
  detail?: string
  /** A picture from the web: the site it came from. */
  site?: string
  /** A photo Faro handed her: the name it leaves with when she keeps it. */
  name?: string
}

/** A picture's address on this device while it is on screen: hers from its own data until the Mac's copy arrives. */
function usePicture(image: PictureRef): { url?: string; failed: boolean } {
  // Hers before the server has it has no id to fetch (`local:…`). Once it has, the picture she attached stays on
  // screen until the Mac's copy arrives: the thumbnail never blinks when her bubble becomes the stored one.
  const media = useMedia(image.id.startsWith('local:') ? undefined : image.id)
  return { url: media.url ?? image.preview, failed: media.failed }
}

export function Picture({ image, hers = false, onOpen, onShape }: { image: PictureRef; hers?: boolean; onOpen?: () => void; onShape?: (ratio: number) => void }) {
  const { url, failed } = usePicture(image)
  const label = [image.label, image.caption].filter(Boolean).join(': ') || t('chat.verImagen')
  return (
    <button type="button" className={`pic${hers ? ' hers' : ''}${url ? ' ready' : ''}`} disabled={!url} onClick={onOpen} aria-label={label}>
      {url ? (
        <img
          src={url}
          alt=""
          draggable={false}
          onLoad={
            onShape
              ? (e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget
                  if (w > 0 && h > 0) onShape(Math.min(2.4, Math.max(0.5, w / h)))
                }
              : undefined
          }
        />
      ) : failed ? (
        <span className="pic-none">{t('chat.imagenNoDisponible')}</span>
      ) : null}
    </button>
  )
}

const distance = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)

/**
 * One picture of the viewer, magnified and moved by her fingers: two fingers pinch it, one drags it while it is
 * magnified, two taps (or two clicks, or the trackpad's pinch) bring it close and put it back. The numbers are
 * components/chat/zoom.ts; here touches become those numbers and those numbers a transform.
 */
function Zoomable({ image, active, onZoom, onUrl }: { image: PictureRef; active: boolean; onZoom: (zoomed: boolean) => void; onUrl: (url: string | undefined) => void }) {
  const { url, failed } = usePicture(image)
  const box = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const view = useRef<View>(REST)
  const zoom = useRef(onZoom)
  zoom.current = onZoom

  const show = (next: View, gently: boolean) => {
    const el = img.current
    const frame = box.current
    if (!el || !frame) return
    const v = bound(next, { w: frame.clientWidth, h: frame.clientHeight }, { w: el.offsetWidth, h: el.offsetHeight })
    const was = view.current.scale > 1
    view.current = v
    el.classList.toggle('gently', gently)
    el.style.transform = v.scale === 1 ? '' : `translate(${v.x}px, ${v.y}px) scale(${v.scale})`
    if (v.scale > 1 !== was) zoom.current(v.scale > 1)
  }
  // The one being looked at says where it is; one she slid away from goes back to rest.
  useEffect(() => {
    if (active) onUrl(url)
    else show(REST, false)
  }, [active, url])

  useEffect(() => {
    const frame = box.current
    if (!frame) return
    /** A point of the screen, measured from the centre of the box. */
    const from = (x: number, y: number) => {
      const r = frame.getBoundingClientRect()
      return { x: x - r.left - r.width / 2, y: y - r.top - r.height / 2 }
    }
    const toggle = (x: number, y: number) => {
      const p = from(x, y)
      show(view.current.scale > 1 ? REST : zoomAt(view.current, ZOOM_TAP, p.x, p.y), true)
    }
    let pinch: Pinch | undefined
    let drag: { x: number; y: number; view: View } | undefined
    let tapped = 0
    let moved = false
    let touched = 0
    const onStart = (e: TouchEvent) => {
      moved = e.touches.length > 1
      if (e.touches.length === 2) {
        const [a, b] = [e.touches[0]!, e.touches[1]!]
        const c = from((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2)
        pinch = { view: view.current, distance: distance(a, b), cx: c.x, cy: c.y }
        drag = undefined
        e.preventDefault()
      } else if (e.touches.length === 1 && view.current.scale > 1) drag = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY, view: view.current }
    }
    const onMove = (e: TouchEvent) => {
      if (pinch && e.touches.length === 2) {
        const [a, b] = [e.touches[0]!, e.touches[1]!]
        const c = from((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2)
        e.preventDefault()
        show(pinched(pinch, distance(a, b), c.x, c.y), false)
      } else if (drag && e.touches.length === 1) {
        const dx = e.touches[0]!.clientX - drag.x
        const dy = e.touches[0]!.clientY - drag.y
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true
        e.preventDefault()
        show({ ...drag.view, x: drag.view.x + dx, y: drag.view.y + dy }, false)
      } else moved = true
    }
    const onEnd = (e: TouchEvent) => {
      touched = e.timeStamp
      pinch = undefined
      // One finger left of two goes on dragging from where it is.
      drag = e.touches.length === 1 && view.current.scale > 1 ? { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY, view: view.current } : undefined
      if (e.touches.length) return
      if (atRest(view.current) && view.current.scale !== 1) show(REST, true)
      if (moved || e.changedTouches.length !== 1) return
      if (e.timeStamp - tapped < 320) {
        tapped = 0
        e.preventDefault()
        toggle(e.changedTouches[0]!.clientX, e.changedTouches[0]!.clientY)
      } else tapped = e.timeStamp
    }
    // A mouse: two clicks bring it close, a drag moves it, the trackpad's pinch (a wheel with ctrl) magnifies it.
    const onDouble = (e: MouseEvent) => {
      if (e.timeStamp - touched > 600) toggle(e.clientX, e.clientY)
    }
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      const p = from(e.clientX, e.clientY)
      show(zoomAt(view.current, view.current.scale * Math.exp(-e.deltaY / 100), p.x, p.y), false)
    }
    let held: { x: number; y: number; view: View } | undefined
    const onDown = (e: MouseEvent) => {
      if (e.button === 0 && view.current.scale > 1) held = { x: e.clientX, y: e.clientY, view: view.current }
    }
    const onDrag = (e: MouseEvent) => {
      if (held) show({ ...held.view, x: held.view.x + e.clientX - held.x, y: held.view.y + e.clientY - held.y }, false)
    }
    const onUp = () => (held = undefined)
    frame.addEventListener('touchstart', onStart, { passive: false })
    frame.addEventListener('touchmove', onMove, { passive: false })
    frame.addEventListener('touchend', onEnd, { passive: false })
    frame.addEventListener('touchcancel', onEnd)
    frame.addEventListener('dblclick', onDouble)
    frame.addEventListener('wheel', onWheel, { passive: false })
    frame.addEventListener('mousedown', onDown)
    window.addEventListener('mousemove', onDrag)
    window.addEventListener('mouseup', onUp)
    return () => {
      frame.removeEventListener('touchstart', onStart)
      frame.removeEventListener('touchmove', onMove)
      frame.removeEventListener('touchend', onEnd)
      frame.removeEventListener('touchcancel', onEnd)
      frame.removeEventListener('dblclick', onDouble)
      frame.removeEventListener('wheel', onWheel)
      frame.removeEventListener('mousedown', onDown)
      window.removeEventListener('mousemove', onDrag)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  return (
    <div ref={box} className="pv-box">
      {url ? <img ref={img} src={url} alt="" draggable={false} onClick={(e) => e.stopPropagation()} /> : failed ? <span className="pic-none">{t('chat.imagenNoDisponible')}</span> : null}
    </div>
  )
}

/** «faro-imagen.jpg»: a name for a picture that leaves the app. */
const fileName = (type: string) => `faro-${t('chat.imagen').toLowerCase()}.${{ 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[type] ?? 'jpg'}`

/**
 * A picture, a document, a video or a sound leaves by her hand: the system's own share sheet where there is one that
 * takes files (the iPhone and the iPad: Save Video, Save to Files…), a saved file on the Mac.
 */
async function sendOut(blob: Blob, name: string) {
  const file = new File([blob], name, { type: blob.type })
  // The sheet opens only within ~5 s of a tap: a slow download before it is refused (NotAllowedError), and the caller
  // keeps the bytes for a second tap. Closing the sheet without choosing is not a failure.
  if (navigator.canShare?.({ files: [file] })) {
    return navigator.share({ files: [file] }).catch((e: unknown) => {
      if ((e as { name?: string })?.name !== 'AbortError') throw e
    })
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  // The save has the bytes by now; the address made for it is let go.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * A picture's bytes from its address on this device: one of the Mac's from where it is held (api/media-cache.ts), hers
 * before the server has it from her own data. Never fetched back: the page's rules refuse it (connect-src), and the
 * share sheet must be asked for within the tap.
 */
function pictureBytes(url: string): Blob | undefined {
  let held: Blob | undefined
  try {
    held = api().mediaBlob(url)
  } catch {}
  if (held) return held
  const data = /^data:([^;,]+);base64,(.*)$/.exec(url)
  return data ? new Blob([Uint8Array.from(atob(data[2]!), (c) => c.charCodeAt(0))], { type: data[1] }) : undefined
}

const sendPicture = (url: string, name?: string) => {
  const blob = pictureBytes(url)
  if (blob) void sendOut(blob, name ? keptName(name, blob.type) : fileName(blob.type)).catch(() => undefined)
}

/** Whether this device has a share sheet that takes files. */
const sharesFiles = () => typeof navigator.canShare === 'function' && typeof File === 'function' && navigator.canShare({ files: [new File([], 'a.png', { type: 'image/png' })] })

/**
 * The pictures, large, over the conversation: one at a time, slid sideways with a finger (the browser's own
 * scrolling, with its inertia) or with the arrows; each can be magnified (Zoomable). Esc, the cross or a tap outside
 * the picture puts it away.
 */
export function PictureViewer({ images, start = 0, onClose }: { images: PictureRef[]; start?: number; onClose: () => void }) {
  const layer = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLOListElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const done = useRef(onClose)
  done.current = onClose
  const [index, setIndex] = useState(Math.min(start, images.length - 1))
  const [zoomed, setZoomed] = useState(false)
  const [url, setUrl] = useState<string>()
  const at = useRef(index)
  at.current = index
  const many = images.length > 1
  const shares = sharesFiles()

  const go = (i: number) => {
    const el = strip.current
    if (el) el.scrollTo({ left: i * el.clientWidth, behavior: 'still' in document.documentElement.dataset ? 'auto' : 'smooth' })
  }
  useLayoutEffect(() => {
    const el = strip.current
    if (el) el.scrollLeft = index * el.clientWidth
  }, [])
  useEffect(() => {
    const release = layer.current ? holdInertOutside(layer.current) : undefined
    const before = document.activeElement as HTMLElement | null
    close.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (!topModal(layer.current)) return
      const to = e.key === 'Escape' ? undefined : pageForKey(e.key, at.current, images.length)
      if (e.key !== 'Escape' && to === undefined) return
      e.preventDefault()
      e.stopPropagation()
      if (to === undefined) done.current()
      else go(to)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      release?.()
      before?.focus?.()
    }
  }, [])

  const shown = images[index]
  const headline = [shown?.caption, shown?.site].filter(Boolean).join(' · ')
  const hasWords = !!(shown?.label || headline || shown?.detail)
  // On <body>: nothing it sits in (a row that rises, a scroller) may clip or move it.
  return createPortal(
    <div ref={layer} className="pic-viewer" role="dialog" aria-modal="true" aria-label={t('chat.imagen')} data-modal>
      <ol
        ref={strip}
        className={`pv-strip${zoomed ? ' locked' : ''}`}
        onScroll={(e) => setIndex(pageAt(e.currentTarget.scrollLeft, e.currentTarget.clientWidth, images.length))}
      >
        {images.map((image, i) => (
          <li key={i} className="pv-page" aria-label={many ? t('chat.imagenDe', { n: i + 1, total: images.length }) : undefined} aria-hidden={i !== index} onClick={zoomed ? undefined : onClose}>
            {/* Only the one on screen and its neighbours hold their picture. */}
            {Math.abs(i - index) <= 1 && <Zoomable image={image} active={i === index} onZoom={setZoomed} onUrl={setUrl} />}
          </li>
        ))}
      </ol>
      <div className="pv-top">
        {many && (
          <span className="pv-count" aria-hidden="true">
            {index + 1} / {images.length}
          </span>
        )}
        {(shares || platform !== 'mobile') && (
          <button type="button" className="btn pv-send" disabled={!url} onClick={() => url && sendPicture(url, shown?.name)}>
            {shares ? t('chat.compartirImagen') : t('chat.guardarImagen')}
          </button>
        )}
        <button ref={close} type="button" className="round pv-close" aria-label={t('chat.cerrar')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      {many && (
        <>
          <button type="button" className="round pv-turn pv-prev" aria-label={t('chat.anterior')} disabled={index === 0} onClick={() => go(index - 1)}>
            <Icon name="back" />
          </button>
          <button type="button" className="round pv-turn pv-next" aria-label={t('chat.siguiente')} disabled={index === images.length - 1} onClick={() => go(index + 1)}>
            <Icon name="chevron" />
          </button>
        </>
      )}
      {hasWords && (
        <div className="pv-words selectable">
          {shown?.label && <span className="pv-label">{shown.label}</span>}
          {headline && <span className="pv-caption">{headline}</span>}
          {shown?.detail && <span className="pv-detail">{shown.detail}</span>}
        </div>
      )}
    </div>,
    document.body,
  )
}

/** The pictures of one message, and the viewer for the one she opens: from there she slides to the others. */
export function Pictures({ images, hers = false }: { images: PictureRef[]; hers?: boolean }) {
  const [open, setOpen] = useState<number>()
  if (!images.length) return null
  return (
    <div className={`pics${hers ? ' hers' : ''}`}>
      {images.map((image, i) => (
        <Picture key={i} image={image} hers={hers} onOpen={() => setOpen(i)} />
      ))}
      {open !== undefined && <PictureViewer images={images} start={open} onClose={() => setOpen(undefined)} />}
    </div>
  )
}

/** One editorial plate inside `Gallery`: natural aspect ratio when framed solo, in `proof`, or in `compare`. */
function GalleryPlate({ item, picture, badge, natural, onOpen }: { item: GalleryImage; picture: PictureRef; badge?: string; natural: boolean; onOpen: () => void }) {
  const [shape, setShape] = useState<number>()
  return (
    <figure className="gal-card" style={natural && shape ? ({ '--shape': String(shape) } as CSSProperties) : undefined}>
      {badge && <span className="gal-label">{badge}</span>}
      <Picture image={picture} onOpen={onOpen} onShape={natural ? setShape : undefined} />
      {/* Where a picture came from is said when it is seen large: the plate shows its label, caption and detail. */}
      {(item.caption || item.detail) && (
        <figcaption className="gal-meta">
          {item.caption && <span className="gal-caption">{item.caption}</span>}
          {item.detail && <span className="gal-detail">{item.detail}</span>}
        </figcaption>
      )}
    </figure>
  )
}

/**
 * Pictures shown together, in editorial modes (`resource` default, `proof` step-by-step, `compare` before/after):
 * natural aspect framing for single/proof/compare, 2-up comparison on desktop stacking cleanly at 320px, and a tap
 * opens the full PictureViewer with zoom, save/share and navigation.
 */
export function Gallery({ images, label, mode = 'resource' }: { images: GalleryImage[]; label: string; mode?: GalleryMode }) {
  const [open, setOpen] = useState<number>()
  const pictures = images.map(
    (g, i): PictureRef => ({
      id: g.image,
      mime: '',
      label: g.label || (mode === 'proof' ? t('visual.pasoN', { n: i + 1 }) : undefined),
      caption: g.caption,
      detail: g.detail,
      site: g.site,
    }),
  )
  const natural = mode !== 'resource' || images.length === 1
  return (
    <>
      {/* Resource mode uses the horizontal rail on narrow screens; proof and compare stack cleanly at 320px. */}
      <ul className={mode === 'resource' ? 'gallery rail' : 'gallery'} data-mode={mode} data-n={Math.min(images.length, 5)} data-rest={images.length % 3} aria-label={label}>
        {images.map((g, i) => (
          <li key={i} style={{ '--i': i } as CSSProperties}>
            <GalleryPlate item={g} picture={pictures[i]!} badge={pictures[i]!.label} natural={natural} onOpen={() => setOpen(i)} />
          </li>
        ))}
      </ul>
      {open !== undefined && <PictureViewer images={pictures} start={open} onClose={() => setOpen(undefined)} />}
    </>
  )
}

/**
 * A document in the conversation: its kind drawn, its name (cut in the middle, whole on hover) and its size. It is
 * a label, not a door: the file stays on the Mac and nothing here opens it.
 */
export function DocChip({ doc }: { doc: DocRef }) {
  return (
    <span className="doc" title={doc.name}>
      <Icon name={doc.kind === 'sheet' ? 'table' : 'doc'} size={18} />
      <span className="doc-name">{shortName(doc.name)}</span>
      {doc.size > 0 && <span className="doc-size">{sizeWords(doc.size)}</span>}
    </span>
  )
}

/** The documents of one of her messages. */
export function Docs({ docs }: { docs: DocRef[] }) {
  if (!docs.length) return null
  return (
    <ul className="docs" aria-label={t('chat.adjuntos')}>
      {docs.map((doc, i) => (
        <li key={doc.id ?? i}>
          <DocChip doc={doc} />
        </li>
      ))}
    </ul>
  )
}

/** «PDF», «DOCX»: a file's kind as its name ends. */
const kindWord = (name: string) => /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toUpperCase() ?? ''

/** «240 KB», «1,2 MB», «1,4 GB». */
const sizeWords = (bytes: number) => {
  const size = sizeParts(bytes)
  return t(size.unit === 'kb' ? 'chat.tamanoKb' : size.unit === 'mb' ? 'chat.tamanoMb' : 'chat.tamanoGb', { n: num(size.n, 1) })
}

type Keeping = 'idle' | 'busy' | 'failed' | 'ready'

/** How keeping a file goes, and the tap that keeps it: what a card and its large view both show. */
interface Keeper {
  state: Keeping
  part?: number
  keep: () => void
}

/** Where a file Faro handed her is on the Mac, fetched with her token: a document, a video or a sound by its file, a photo by its picture. */
const keptPath = (item: FileCard) => (item.file ? `/api/files/${item.file}` : item.image ? `/api/media/${item.image}` : undefined)

/**
 * Keeping a file Faro handed her: fetched from the Mac with her token when she asks for it, with how much has come (a
 * video takes a while over the tunnel), and then hers by her hand. On the iPhone and the iPad the system does it
 * (api/keep-file.ts): straight to a file, never through the page's memory, then its share sheet (Save Video, Save to
 * Files…). Elsewhere it comes into the page and leaves by sendOut: a saved file on the Mac, the page's share sheet
 * where an older app has no native one. A photo on screen (`held`: its address here) is already in the page and
 * leaves from there. It leaves under its name, with the extension of what it is (keptName). Its bytes never become a
 * page here.
 */
function useKeep(item: FileCard, held?: string): Keeper {
  const [state, setState] = useState<Keeping>('idle')
  const [part, setPart] = useState<number>()
  // The file, once downloaded and refused by the share sheet (it took longer than a tap's ~5 s): the next tap shares it at once.
  const kept = useRef<Blob | undefined>(undefined)
  const path = keptPath(item)
  const name = keptName(item.name, item.mime)
  const keep = () => {
    if (!path || state === 'busy') return
    if (nativeKeep()) {
      setState('busy')
      setPart(undefined)
      keepNatively(path, name, (p) => setPart(Math.floor(p * 100))).then(
        () => setState('idle'),
        () => setState('failed'),
      )
      return
    }
    const ready = state === 'ready' ? kept.current : held ? api().mediaBlob(held) : undefined
    setState('busy')
    setPart(undefined)
    // With the bytes already here, the share is called inside this very tap (no awaiting before it).
    const sent = ready
      ? sendOut(ready, name)
      : api()
          .download(path, (p) => setPart(Math.floor(p * 100)))
          .then((bytes) => {
            const blob = new Blob([bytes], { type: item.mime })
            kept.current = blob
            return sendOut(blob, name)
          })
    sent.then(
      () => {
        kept.current = undefined
        setState('idle')
      },
      (e: unknown) => setState(kept.current && (e as { name?: string })?.name === 'NotAllowedError' ? 'ready' : 'failed'),
    )
  }
  return { state, part, keep }
}

/** What a card says under a file's name while it is kept: how much has come, that it is ready, or that it failed. */
function keepingWords(state: Keeping, part: number | undefined, failed: string): string | undefined {
  if (state === 'failed') return failed
  if (state === 'ready') return t('chat.archivoListo')
  if (state === 'busy' && part !== undefined) return t('chat.descargando', { n: part })
  return undefined
}

/**
 * Where a video or a sound of the Mac plays from in `el` (api/client.ts mediaLink: an address of that one file that
 * works for some minutes), and what its element does with it: when the address stops working (its minutes are over,
 * the iPhone's tunnel moved, the Mac started again) a new one is asked for and it goes on from where it was, playing
 * if it was. Three failures in a minute, or no address at all, leave it failed until the connection comes back.
 * `first`: an address already in hand (the card's, for the large view), so the player has it in the very tap.
 */
function usePlayer(el: RefObject<HTMLMediaElement | null>, fileId: string | undefined, first?: string, from?: { at: number; playing: boolean }) {
  const [link, setLink] = useState<{ url?: string; failed: boolean; stale?: boolean }>({ url: first, failed: false })
  const [again, setAgain] = useState(0)
  const tries = useRef<number[]>([])
  const resume = useRef(from)
  const epoch = useStore((s) => s.connectionEpoch)
  const online = useStore((s) => s.conn === 'online')
  const held = useRef(link)
  held.current = link
  useEffect(() => {
    if ((link.failed || link.stale) && online) setAgain((n) => n + 1)
  }, [epoch])
  // On the iPhone the tunnel moves to a fresh port every time the app comes back, and iOS may give the old one to
  // another app: an address made before is never asked again. Going away lets it go, and the player with it (where it
  // was is kept); back in front a new one is asked for, now or as soon as the connection is back.
  useEffect(() => {
    if (platform !== 'mobile') return
    const moved = () => {
      if (document.visibilityState === 'hidden') {
        const media = el.current
        if (media?.getAttribute('src')) {
          resume.current = { at: media.currentTime, playing: false }
          media.removeAttribute('src')
          media.load()
        }
        setLink((l) => (l.url ? { failed: false, stale: true } : l))
      } else if (held.current.stale && getState().conn === 'online') setAgain((n) => n + 1)
    }
    document.addEventListener('visibilitychange', moved)
    return () => document.removeEventListener('visibilitychange', moved)
  }, [])
  useEffect(() => {
    if (!fileId || (first && !again)) return
    let alive = true
    let client: ReturnType<typeof api>
    try {
      client = api()
    } catch {
      setLink((l) => ({ url: l.url, failed: true }))
      return
    }
    client.mediaLink(fileId).then(
      (url) => alive && setLink({ url, failed: false }),
      () => alive && setLink((l) => ({ url: l.url, failed: true })),
    )
    return () => {
      alive = false
    }
  }, [fileId, again])
  const onError = () => {
    const media = el.current
    if (!media?.getAttribute('src')) return
    const now = Date.now()
    tries.current = tries.current.filter((at) => now - at < 60_000)
    if (tries.current.length >= 3) return setLink((l) => ({ ...l, failed: true }))
    tries.current.push(now)
    resume.current = { at: media.currentTime, playing: !media.paused }
    setAgain((n) => n + 1)
  }
  const onLoaded = () => {
    const media = el.current
    const r = resume.current
    resume.current = undefined
    if (!media || !r) return
    if (r.at > 0) media.currentTime = r.at
    if (r.playing) void media.play().catch(() => undefined)
  }
  return { url: link.url, failed: link.failed, onError, onLoaded }
}

/**
 * A video Faro handed her: its picture, and it plays right here, inline (the system's own controls: full screen,
 * AirPlay, picture in picture). Under it one line, as a file's row has it: its name, its length and its size on the
 * left; on the right «Verlo en grande», which opens it over the conversation like a photo, from where it was, and
 * «Guardar» or «Compartir», which keeps it. Its box has its shape from the start (its picture's, else 16:9), so
 * nothing below it moves when it arrives.
 */
function VideoCard({ item, leaves, shares }: { item: FileCard; leaves: boolean; shares: boolean }) {
  const video = useRef<HTMLVideoElement>(null)
  const poster = useMedia(item.poster)
  const player = usePlayer(video, item.file)
  const { state, part, keep } = useKeep(item)
  const [shape, setShape] = useState(16 / 9)
  const [large, setLarge] = useState<{ at: number; playing: boolean }>()
  const fit = (w: number, h: number) => w > 0 && h > 0 && setShape(Math.min(2.4, Math.max(0.5, w / h)))
  // The shape of its picture, as soon as the picture is here: the iPhone loads nothing of a video before it plays.
  useEffect(() => {
    if (!poster.url) return
    const still = new Image()
    still.onload = () => fit(still.naturalWidth, still.naturalHeight)
    still.src = poster.url
  }, [poster.url])
  const about = keepingWords(state, part, t('chat.archivoNoDisponible')) ?? [item.duration ? clock(item.duration) : '', item.size > 0 ? sizeWords(item.size) : ''].filter(Boolean).join(' · ')
  const open = () => {
    const el = video.current
    const from = { at: el?.currentTime ?? 0, playing: !!el && !el.paused }
    el?.pause()
    setLarge(from)
  }
  return (
    <figure className="film">
      <div className="film-frame" style={{ aspectRatio: String(shape) }}>
        <video
          ref={video}
          src={player.url}
          poster={poster.url}
          controls
          playsInline
          preload="metadata"
          aria-label={item.name}
          onError={player.onError}
          onLoadedMetadata={(e) => {
            fit(e.currentTarget.videoWidth, e.currentTarget.videoHeight)
            player.onLoaded()
          }}
        />
        {player.failed && <span className="film-none">{t('chat.videoNoDisponible')}</span>}
      </div>
      <figcaption className="file-foot">
        <span className="file-words">
          <span className="file-name" title={item.name}>
            {shortName(item.name, 44)}
          </span>
          <span className="file-about">{about}</span>
        </span>
        <span className="file-acts">
          <button type="button" className="round file-big" aria-label={t('chat.verEnGrande')} title={t('chat.verEnGrande')} disabled={!player.url} onClick={open}>
            <Icon name="expand" size={18} />
          </button>
          {leaves && (
            <button type="button" className={`file-act${state === 'busy' ? ' busy' : ''}`} onClick={keep}>
              {t(shares ? 'chat.compartirImagen' : 'chat.guardarImagen')}
            </button>
          )}
        </span>
      </figcaption>
      {large && <VideoViewer item={item} url={player.url} from={large} leaves={leaves} shares={shares} keeping={{ state, part, keep }} onClose={() => setLarge(undefined)} />}
    </figure>
  )
}

/**
 * A video large, over the conversation, as a photo is (PictureViewer): from where it was on its card, playing if it
 * was. Its «Guardar» or «Compartir» says how keeping it goes, as the card under it does (how much has come, that a
 * second tap shares it). Esc, the cross or a tap outside it puts it away.
 */
function VideoViewer({ item, url, from, leaves, shares, keeping, onClose }: { item: FileCard; url?: string; from: { at: number; playing: boolean }; leaves: boolean; shares: boolean; keeping: Keeper; onClose: () => void }) {
  const layer = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const done = useRef(onClose)
  done.current = onClose
  // Asked to play in the tap that opened it: the address is the card's, already here.
  const player = usePlayer(video, item.file, url, { at: from.at, playing: true })
  useEffect(() => {
    const release = layer.current ? holdInertOutside(layer.current) : undefined
    const before = document.activeElement as HTMLElement | null
    close.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !topModal(layer.current)) return
      e.preventDefault()
      e.stopPropagation()
      done.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      release?.()
      before?.focus?.()
    }
  }, [])
  return createPortal(
    <div ref={layer} className="pic-viewer film-viewer" role="dialog" aria-modal="true" aria-label={item.name} data-modal onClick={onClose}>
      <div className="pv-page">
        <div className="pv-box">
          <video ref={video} src={player.url} controls playsInline autoPlay preload="metadata" onClick={(e) => e.stopPropagation()} onError={player.onError} onLoadedMetadata={player.onLoaded} />
          {player.failed && <span className="pic-none">{t('chat.videoNoDisponible')}</span>}
        </div>
      </div>
      <div className="pv-top" onClick={(e) => e.stopPropagation()}>
        {leaves && (
          <button type="button" className={`btn pv-send${keeping.state === 'busy' ? ' busy' : ''}`} aria-busy={keeping.state === 'busy'} aria-live="polite" onClick={keeping.keep}>
            {keepingWords(keeping.state, keeping.part, t('chat.archivoNoDisponible')) ?? t(shares ? 'chat.compartirImagen' : 'chat.guardarImagen')}
          </button>
        )}
        <button ref={close} type="button" className="round pv-close" aria-label={t('chat.cerrar')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <p className="pv-words selectable">{item.name}</p>
    </div>,
    document.body,
  )
}

/**
 * A sound Faro handed her, as a row with its own player: a play button drawn like the icons, a thin line of ink for
 * where it goes (slid with a finger or the arrows), the time in tabular figures. «Guardar» or «Compartir» keeps it.
 */
function SoundRow({ item, leaves, shares }: { item: FileCard; leaves: boolean; shares: boolean }) {
  const audio = useRef<HTMLAudioElement>(null)
  const player = usePlayer(audio, item.file)
  const { state, part, keep } = useKeep(item)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [length, setLength] = useState(item.duration ?? 0)
  const toggle = () => {
    const el = audio.current
    if (!el) return
    if (el.paused) void el.play().catch(() => undefined)
    else el.pause()
  }
  const about = keepingWords(state, part, t('chat.archivoNoDisponible')) ?? (player.failed ? t('chat.audioNoDisponible') : [length ? `${clock(time)} / ${clock(length)}` : '', item.size > 0 ? sizeWords(item.size) : ''].filter(Boolean).join(' · '))
  return (
    <div className="file-card sound">
      <button type="button" className="round sound-play" aria-label={playing ? t('chat.pausar') : t('chat.reproducir')} disabled={!player.url} onClick={toggle}>
        <Icon name={playing ? 'pause' : 'play'} size={18} />
      </button>
      <span className="file-words">
        <span className="file-name" title={item.name}>
          {shortName(item.name, 44)}
        </span>
        <input
          type="range"
          className="sound-line"
          min={0}
          max={length || 1}
          step="any"
          value={Math.min(time, length || 1)}
          disabled={!player.url || !length}
          aria-label={t('chat.porDondeVa')}
          aria-valuetext={`${clock(time)} / ${clock(length)}`}
          style={{ '--done': `${length ? (Math.min(time, length) / length) * 100 : 0}%` } as CSSProperties}
          onChange={(e) => {
            const el = audio.current
            if (el) el.currentTime = Number(e.currentTarget.value)
            setTime(Number(e.currentTarget.value))
          }}
        />
        <span className="file-about">{about}</span>
      </span>
      {leaves && (
        <button type="button" className={`file-act${state === 'busy' ? ' busy' : ''}`} onClick={keep}>
          {t(shares ? 'chat.compartirImagen' : 'chat.guardarImagen')}
        </button>
      )}
      <audio
        ref={audio}
        src={player.url}
        preload="metadata"
        onError={player.onError}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) setLength(e.currentTarget.duration)
          player.onLoaded()
        }}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />
    </div>
  )
}

/**
 * A document Faro handed her (a visual's `files`): its kind drawn, its name, its type and size, and the one thing to
 * do with it. It is fetched from the Mac when she asks for it and leaves by her hand (useKeep): the share sheet on the
 * iPhone and the iPad, a saved file on the Mac. Its bytes never become a page here.
 */
function FileRow({ item, leaves, shares }: { item: FileCard; leaves: boolean; shares: boolean }) {
  const { state, part, keep } = useKeep(item)
  const kind = kindWord(item.name)
  return (
    <button type="button" className={`file-card${state === 'busy' ? ' busy' : ''}`} disabled={!leaves} onClick={keep} title={item.name}>
      <Icon name={docKind(item) === 'sheet' ? 'table' : 'doc'} size={22} />
      <span className="file-words">
        <span className="file-name">{shortName(item.name, 44)}</span>
        <span className="file-about">{keepingWords(state, part, t('chat.archivoNoDisponible')) ?? [kind, item.size > 0 ? sizeWords(item.size) : ''].filter(Boolean).join(' · ')}</span>
      </span>
      {leaves && <span className="file-act">{t(shares ? 'chat.compartirImagen' : 'chat.guardarImagen')}</span>}
    </button>
  )
}

/**
 * A photo Faro handed her, shown as the photo itself: a picture of the chat (Picture, whose tap opens the viewer),
 * mounted on paper as a video is, with its name and size under it and «Guardar» or «Compartir» to keep it. Alone it
 * shows whole, at its own shape; among others it takes its place in the gallery.
 */
function PhotoCard({ item, picture, whole, leaves, shares, onOpen }: { item: FileCard; picture: PictureRef; whole: boolean; leaves: boolean; shares: boolean; onOpen: () => void }) {
  // The picture the Picture shows (one download for both, api/media-cache.ts): its bytes leave from here, and its
  // shape is read from it.
  const media = useMedia(item.image)
  const { state, part, keep } = useKeep(item, media.url)
  const [shape, setShape] = useState(4 / 3)
  useEffect(() => {
    if (!whole || !media.url) return
    const still = new Image()
    still.onload = () => still.naturalWidth > 0 && still.naturalHeight > 0 && setShape(Math.min(2.4, Math.max(0.5, still.naturalWidth / still.naturalHeight)))
    still.src = media.url
  }, [whole, media.url])
  const about = keepingWords(state, part, t('chat.archivoNoDisponible')) ?? (item.size > 0 ? sizeWords(item.size) : '')
  return (
    <figure className="photo" style={whole ? ({ '--shape': String(shape) } as CSSProperties) : undefined}>
      <Picture image={picture} onOpen={onOpen} />
      <figcaption className="file-foot">
        <span className="file-words">
          <span className="file-name" title={item.name}>
            {shortName(item.name, whole ? 44 : 24)}
          </span>
          {about && <span className="file-about">{about}</span>}
        </span>
        {leaves && (
          <span className="file-acts">
            <button type="button" className={`file-act${state === 'busy' ? ' busy' : ''}`} onClick={keep}>
              {t(shares ? 'chat.compartirImagen' : 'chat.guardarImagen')}
            </button>
          </span>
        )}
      </figcaption>
    </figure>
  )
}

/**
 * The photos of one visual, laid out as the gallery visual lays out its pictures (visual.css `.rail`): a grid on a wide
 * screen, a row that slides under her finger on a phone; one alone, whole. A tap opens the viewer on that one, and
 * from there she slides to the others.
 */
function Photos({ items, label, leaves, shares }: { items: FileCard[]; label: string; leaves: boolean; shares: boolean }) {
  const [open, setOpen] = useState<number>()
  const pictures = items.map((item): PictureRef => ({ id: item.image!, mime: item.mime, caption: item.name, name: item.name }))
  return (
    <>
      <ul className="photos rail" data-n={Math.min(items.length, 5)} data-rest={items.length % 3} aria-label={label}>
        {items.map((item, i) => (
          <li key={i}>
            <PhotoCard item={item} picture={pictures[i]!} whole={items.length === 1} leaves={leaves} shares={shares} onOpen={() => setOpen(i)} />
          </li>
        ))}
      </ul>
      {open !== undefined && <PictureViewer images={pictures} start={open} onClose={() => setOpen(undefined)} />}
    </>
  )
}

/**
 * The files of one visual: its photos first, as photos (Photos); then, one under another, a video with its player, a
 * sound with its own, and a row for each document.
 */
export function FileCards({ items, label }: { items: FileCard[]; label: string }) {
  const shares = nativeKeep() || sharesFiles()
  const leaves = shares || platform !== 'mobile'
  const photos = items.filter((item) => item.image)
  const rest = items.filter((item) => !item.image)
  return (
    <>
      {photos.length > 0 && <Photos items={photos} label={rest.length ? t('chat.galeria') : label} leaves={leaves} shares={shares} />}
      {rest.length > 0 && (
        <ul className="files" aria-label={label}>
          {rest.map((item, i) => (
            <li key={i}>
              {item.file && item.mime.startsWith('video/') ? (
                <VideoCard item={item} leaves={leaves} shares={shares} />
              ) : item.file && item.mime.startsWith('audio/') ? (
                <SoundRow item={item} leaves={leaves} shares={shares} />
              ) : (
                <FileRow item={item} leaves={leaves} shares={shares} />
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
