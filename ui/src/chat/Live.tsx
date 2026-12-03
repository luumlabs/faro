import { listenSeen, unlistenSeen, unseen } from '../api/front.ts'
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent, type RefObject } from 'react'
import { fieldFor, heldWhy, onTextField, pointOn, SENTINEL, typedDiff } from '../api/browser-control.ts'
import { keyboardHeight, onKeyboard, revealFocused } from '../api/keyboard.ts'
import { browserPreview, closedByPage, refusedPage } from '../api/live-preview.ts'
import { haptic, mobileLayout } from '../api/platform.ts'
import { api, getState, useStore } from '../api/store.ts'
import { visible } from '../components/approval-words.ts'
import { computerSrc, FrameFence, livePlace, liveRoom, liveSite, lowersKeyboard, NativeSession, ownSentence, pageMoved, RemoteInput, resetKeys, returnBrowser, takeBrowser, viewportSize, type FenceFrame, type InputScope, type LiveSurface, type NativeEvent, type NativeView, type RemoteEvent } from '../components/chat/live.ts'
import { holdInertOutside, topModal } from '../components/inert.ts'
import { siteLabel, siteParts } from '../components/site.ts'
import { t } from '../i18n/index.ts'
import { FollowContext } from './follow.ts'
import { useNow } from './hooks.ts'
import '../styles/live.css'

/*
 * What Faro is doing in its browser or on the Mac, seen from the conversation — and the same picture as something
 * she can touch. Faro's browser window is never on the Mac's screen: this is where she sees it and where she drives
 * it, on the Mac exactly as on the iPhone.
 *
 *  - Under the line of the turn that is running (`LiveView`): the picture shows by itself from the first step in
 *    which Faro uses its browser or an app, as wide as the column, with «Tomar el control» under it. Taking it turns
 *    that picture, in place, into a stage; «Devolver el control» lets Faro go on from where she left the page.
 *  - Inside «Te toca» (chat/Handoff.tsx): the same stage, when Faro asked for her hand.
 *  - A stage (`BrowserStage`, `MacStage`): while she holds the window, her taps, typing and scrolling go to it over
 *    the live channel, within the rules of components/chat/live.ts (who holds it, which picture she touched). While
 *    she does not, it only shows. Frames are asked for only while the picture is on screen and this app is in front.
 *
 * Nothing she types here is kept: the field the keyboard writes into is hidden, holds one space, and is emptied
 * before what she typed is sent — it is never React state, a draft, a log line or a bubble. The site named over
 * a picture is the host of the window's own address, never the page's title or words: it is written on the top edge,
 * outside the image (a page cannot paint over it), its own domain in strong ink and never cut on the right.
 */

// ── Seeing ────────────────────────────────────────────────────────────────────────────────────────────────

/** The element is in view and the app in front: the only time a live picture is worth asking for. */
function useOnScreen(ref: RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(false)
  const [front, setFront] = useState(() => !unseen())
  useEffect(() => {
    const el = ref.current
    const io = el && typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver((entries) => setSeen(entries.some((e) => e.isIntersecting))) : undefined
    if (el && io) io.observe(el)
    else setSeen(true)
    const onVisibility = () => setFront(!unseen())
    listenSeen(onVisibility)
    return () => {
      io?.disconnect()
      unlistenSeen(onVisibility)
    }
  }, [ref])
  return seen && front
}

/**
 * This view's own subscription to the window's frames (one owner: api/live-watch.ts adds them up, so closing one
 * view never stops another's). `drive` changes it in place — never an «off» in between, which would restart the
 * capture and lose the page's size.
 */
function tryApi() {
  try {
    return api()
  } catch {
    return undefined
  }
}

function useBrowserWatch(sessionKey: string, on: boolean, drive: boolean): () => void {
  const clientEpoch = useStore((s) => s.clientEpoch)
  const owner = useRef('')
  if (!owner.current) owner.current = crypto.randomUUID()
  const latest = useRef({ on, drive })
  latest.current = { on, drive }
  const say = useCallback(() => {
    tryApi()?.watch(sessionKey, latest.current.on && !unseen(), latest.current.drive, false, owner.current)
  }, [sessionKey, clientEpoch])
  useEffect(() => {
    const client = tryApi()
    if (!client) return
    const id = owner.current
    return () => client.watch(sessionKey, false, false, false, id)
  }, [sessionKey, clientEpoch])
  useEffect(say, [say, on, drive])
  return say
}

const PREVIEW = {
  opening: 'chat.vivoAbriendo',
  loading: 'chat.vivoCargando',
  withheld: 'chat.vivoTarjeta',
  offline: 'chat.vivoSinConexion',
  unavailable: 'chat.vivoNoDisponible',
  error: 'chat.vivoError',
  private: 'chat.vivoPrivada',
  delayed: 'chat.vivoTarda',
} as const

/** Where the picture stands: a wait that always ends in words, even if the Mac never sends a frame. `on`: it is being asked for (the wait counts from then). */
function usePreview(sessionKey: string, received: number | undefined, on: boolean) {
  const online = useStore((s) => s.conn === 'online')
  const connected = useStore((s) => s.browser.connected)
  const stream = useStore((s) => s.browserStreams[sessionKey])
  const [started, setStarted] = useState(() => Date.now())
  const now = useNow(true)
  const restart = useCallback(() => setStarted(Date.now()), [])
  useEffect(() => {
    restart()
    listenSeen(restart)
    return () => unlistenSeen(restart)
  }, [sessionKey, online, connected, on, restart])
  const state = browserPreview({ online, connected, received, stream, started, now: Math.max(now, started) })
  const words = state === 'ready' ? '' : t(state === 'error' && stream?.code === 'input_unavailable' ? 'chat.vivoSinEntrada' : state === 'withheld' && refusedPage(stream) ? 'chat.vivoPaginaPrivada' : state === 'unavailable' && closedByPage(stream) ? 'chat.vivoPaginaCerrada' : PREVIEW[state])
  return { state, ready: state === 'ready', words, online, restart }
}

/**
 * Where Faro's own pointer is, drawn over the picture (never part of the page): an arrow in Faro's light, its tip on
 * the point, with a ring that opens where it presses. The same pointer the Mac's screen shows (native/macctl Overlay).
 */
function Hand({ at }: { at: { x: number; y: number; pressed: boolean } | undefined }) {
  if (!at) return null
  return (
    <span className={`live-hand${at.pressed ? ' down' : ''}`} aria-hidden="true" style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }}>
      <svg viewBox="0 0 18 23" width="18" height="23">
        <path d="M2 1.5 L2 18.5 L6.3 14.7 L9.4 21.6 L12.5 20.2 L9.4 13.4 L15 13.4 Z" />
      </svg>
    </span>
  )
}

/**
 * Whose page this is: the host of the window's address, cut on the left when it is long so the part that decides
 * (the registrable domain, in strong ink) is always there. A page with no address says so.
 */
function SiteName({ at }: { at: { site?: string; blank?: true } }) {
  if (at.blank) return <strong>{t('chat.paginaSinDireccion')}</strong>
  if (!at.site) return <>{t('chat.enElNavegador')}</>
  const { lead, own } = siteParts(at.site)
  return (
    <>
      {lead && <span>{visible(lead)}</span>}
      <strong>{visible(own)}</strong>
    </>
  )
}

function nativeEnv() {
  return {
    client: api(),
    hidden: () => unseen(),
    onVisibility: (fn: () => void) => {
      listenSeen(fn)
      return () => unlistenSeen(fn)
    },
    now: () => Date.now(),
    setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
    clearTimeout: (id: number) => window.clearTimeout(id),
    setInterval: (fn: () => void, ms: number) => window.setInterval(fn, ms),
    clearInterval: (id: number) => window.clearInterval(id),
    newId: () => crypto.randomUUID(),
    words: { failed: t('chat.macNoPude'), busy: t('chat.macDespacio'), long: t('chat.vivoMuyLargo') },
  }
}

/**
 * One window of the Mac while `on`: its frames live in this hook's session, nowhere else. `quiet`: the view shows by
 * itself (under a turn), so a window marked private is not drawn in it. `takeOnOpen` is only for a view the person
 * explicitly opened to take control; ordinary previews never request it.
 */
export function useMacSession(sessionKey: string, on: boolean, quiet: boolean, takeOnOpen = false): { session: NativeSession; view: NativeView } {
  const clientEpoch = useStore((s) => s.clientEpoch)
  const session = useMemo(() => new NativeSession(nativeEnv(), sessionKey, crypto.randomUUID(), { thumbnail: quiet }), [sessionKey, quiet, clientEpoch])
  useEffect(() => {
    if (!on) return
    session.start()
    if (takeOnOpen) session.takeWhenReady()
    return () => session.stop()
  }, [session, on, takeOnOpen])
  const view = useSyncExternalStore(session.subscribe, session.view)
  return { session, view }
}

/** What to say instead of (or beside) the Mac's picture. */
function macWords(v: NativeView): { warning: string; empty: string } {
  const warning = !v.online ? t('chat.vivoSinConexion') : v.error || (v.status?.locked ? t('chat.macBloqueada') : v.frame && !v.fresh ? t('chat.vivoTarda') : v.waiting ? t('chat.vivoTarda') : '')
  return { warning, empty: warning || (v.privateView ? t('chat.vivoPrivada') : v.status?.available === false ? t('chat.macSinVentana') : t('chat.vivoAbriendo')) }
}

// ── Her hands on the page ─────────────────────────────────────────────────────────────────────────────────

/** Which document the picture on screen really shows (components/chat/live.ts, FrameFence). */
function useFence(frame: FenceFrame | undefined, img: RefObject<HTMLImageElement | null>, controlId: string | undefined) {
  const made = useRef<FrameFence | null>(null)
  if (!made.current) made.current = new FrameFence()
  const fence = made.current
  const [, redraw] = useState(0)
  const isCurrent = () => fence.isCurrent(frame, img.current, controlId)
  const confirm = () => {
    const was = isCurrent()
    if (fence.confirm(frame, img.current) && !was) redraw((n) => n + 1)
  }
  // A new generation may have the very same pixels: a cached <img> gets no second load event.
  useLayoutEffect(confirm, [frame?.viewId, frame?.viewportId, controlId, frame?.received, frame?.data, frame?.mime])
  return { isCurrent, ready: isCurrent(), onLoad: confirm, resize: () => fence.resize(), shown: () => fence.shown(frame, img.current), context: `${frame?.viewId ?? ''}:${controlId ?? ''}` }
}

function useRemoteInput(scope: InputScope, onRefused: (code: 'drag_unavailable' | 'input_unavailable') => void): RemoteInput {
  const clientEpoch = useStore((s) => s.clientEpoch)
  const made = useRef<RemoteInput | null>(null)
  if (!made.current) {
    made.current = new RemoteInput(
      {
        state: getState,
        socketOnline: () => tryApi()?.status === 'online',
        hidden: () => unseen(),
        now: () => Date.now(),
        send: (m) => {
          tryApi()?.send(m)
        },
        later: (fn) => queueMicrotask(fn),
      },
      scope,
    )
  }
  const input = made.current
  input.update(scope)
  const refused = useRef(onRefused)
  refused.current = onRefused
  useEffect(() => {
    const client = tryApi()
    if (!client) return
    input.mount()
    const off = client.on((e) => {
      const code = input.onEvent(e)
      if (code) refused.current(code)
    })
    const offStatus = client.onStatus((s) => input.onStatus(s))
    const onVisibility = () => input.onVisibility()
    listenSeen(onVisibility)
    return () => {
      input.dispose()
      off()
      offStatus()
      unlistenSeen(onVisibility)
    }
  }, [input, clientEpoch])
  return input
}

const PAGE_KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'])
/** A paste longer than this is not a password or a code: it is not sent. */
const PASTE_MAX = 8000

/**
 * The keyboard: a hidden field that holds one space. What she types, pastes or lets her phone fill in (a password
 * from her Passwords app, the code iOS offers) goes to the page and the field holds its space again — emptied first,
 * sent after, so the words exist nowhere in this app once they have left.
 */
function useKeys(send: (...e: RemoteEvent[]) => void, onTooLong: () => void) {
  const ref = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const flush = () => {
    const el = ref.current
    if (!el || composing.current) return
    // Only what she types with the field in her hands leaves: what a field that was let go commits afterwards
    // (an IME's pending letters) is dropped with it.
    if (document.activeElement !== el) {
      el.value = SENTINEL
      return
    }
    const { text, back } = typedDiff(el.value)
    el.value = SENTINEL
    try {
      el.setSelectionRange(1, 1)
    } catch {}
    const clean = text.replace(/\n/g, '')
    if (clean.length > PASTE_MAX) return onTooLong()
    for (let i = 0; i < clean.length; i += 2000) send({ t: 'text', text: clean.slice(i, i + 2000) })
    for (let i = 0; i < Math.min(back, 23); i++) send({ t: 'key', key: 'Backspace' })
  }
  const onKeyDown = (e: RKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Unidentified') return
    // Backspace is read from the field itself (the space it deletes), so it is never sent twice.
    if (!PAGE_KEYS.has(e.key) || (e.metaKey && e.key !== 'Enter') || e.ctrlKey || e.altKey) return
    e.preventDefault()
    send({ t: 'key', key: e.key, ...(e.shiftKey ? { shift: true } : {}), ...(e.metaKey ? { meta: true } : {}) })
  }
  const props = {
    ref,
    defaultValue: SENTINEL,
    className: 'live-keys',
    'aria-label': t('chat.vivoEscribeAqui'),
    autoCapitalize: 'none',
    autoCorrect: 'off',
    spellCheck: false,
    enterKeyHint: 'go' as const,
    'data-1p-ignore': '',
    'data-lpignore': 'true',
    tabIndex: -1,
    onInput: flush,
    onKeyDown,
    onCompositionStart: () => {
      composing.current = true
    },
    onCompositionEnd: () => {
      composing.current = false
      flush()
    },
  }
  const focus = () => {
    const el = ref.current
    if (!el) return
    el.focus({ preventScroll: true })
    try {
      el.setSelectionRange(1, 1)
    } catch {}
  }
  /** Her hold ended, or the page moved under her: no composition left open, the field empty, the keyboard down. */
  const release = () => resetKeys(ref.current, composing, SENTINEL)
  return { ref, props, focus, release }
}

interface Gesture {
  id: number
  /** The picture that was on screen when her finger came down: what this gesture is about. */
  seen: string | undefined
  x0: number
  y0: number
  lastX: number
  lastY: number
  mode: 'none' | 'pan' | 'hold' | 'drag'
  timer: number
  pending: { dx: number; dy: number }
  flushAt: number
  samples: { t: number; x: number; y: number }[]
}

/**
 * Her gestures on the picture → input on the page, as fractions of its viewport. On the phone a tap taps, a pan
 * scrolls (and keeps going a moment after a flick), a long press opens the page's menu or, if she then moves, drags.
 * On the Mac a click clicks, a moved press drags, the trackpad scrolls. A press (a tap, the start of a drag, a long
 * press) is sent as made on the picture she was looking at when her finger came down (`shown`, `sendSeen`).
 */
function useGestures(o: { context: string; send: (...e: RemoteEvent[]) => void; sendSeen: (seen: string | undefined, ...e: RemoteEvent[]) => void; shown: () => string | undefined; enabled: boolean; phone: boolean; img: () => HTMLImageElement | null; edit: () => number[][] | undefined; onTextTap: (p: { x: number; y: number }) => void; onTouch: () => void }) {
  const g = useRef<Gesture | null>(null)
  const lastTap = useRef({ t: 0, x: 0, y: 0 })
  const momentum = useRef(0)
  const context = useRef(o.context)
  const opts = useRef(o)
  opts.current = o
  const cancel = () => {
    window.clearTimeout(g.current?.timer)
    cancelAnimationFrame(momentum.current)
    momentum.current = 0
    g.current = null
    lastTap.current = { t: 0, x: 0, y: 0 }
  }
  // Another document, another hold, or input switched off: a gesture begun before does not finish on what came after.
  if (context.current !== o.context || !o.enabled) {
    if (g.current || momentum.current) cancel()
    context.current = o.context
  }
  useEffect(() => cancel, [])

  const at = (clientX: number, clientY: number) => {
    const el = opts.current.img()
    if (!el || !el.naturalWidth) return undefined
    const r = el.getBoundingClientRect()
    return pointOn({ left: r.left, top: r.top, width: r.width, height: r.height }, { width: el.naturalWidth, height: el.naturalHeight }, clientX, clientY)
  }
  /** Screen pixels → the page's own CSS pixels (the picture is drawn smaller or larger than the page). */
  const scale = () => {
    const el = opts.current.img()
    const r = el?.getBoundingClientRect()
    if (!el || !r || !el.naturalWidth) return 1
    const drawn = Math.min(r.width / el.naturalWidth, r.height / el.naturalHeight) * el.naturalWidth
    const pageW = Number(el.dataset.pagew) || el.naturalWidth
    return drawn ? pageW / drawn : 1
  }
  const flushPan = (force = false, s = g.current) => {
    if (!s || (!s.pending.dx && !s.pending.dy)) return
    if (!force && performance.now() - s.flushAt < 33) return
    const p = at(s.lastX, s.lastY) ?? { x: 0.5, y: 0.5 }
    const k = scale()
    opts.current.send({ t: 'wheel', x: p.x, y: p.y, dx: Math.round(s.pending.dx * k), dy: Math.round(s.pending.dy * k) })
    s.pending = { dx: 0, dy: 0 }
    s.flushAt = performance.now()
  }

  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    const { enabled, phone, send, shown, onTouch } = opts.current
    onTouch()
    // Her touch ends a flick that was still coasting, whatever comes of the touch: no wheel goes out after it.
    cancelAnimationFrame(momentum.current)
    momentum.current = 0
    if (!enabled) return
    // Keeps the keyboard up (the hidden field keeps the focus) and the picture from being selected or dragged.
    e.preventDefault()
    if (!phone && e.button === 2) {
      const p = at(e.clientX, e.clientY)
      if (p) send({ t: 'context', ...p })
      return
    }
    if (e.button !== 0) return
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {}
    const s: Gesture = { id: e.pointerId, seen: shown(), x0: e.clientX, y0: e.clientY, lastX: e.clientX, lastY: e.clientY, mode: 'none', timer: 0, pending: { dx: 0, dy: 0 }, flushAt: 0, samples: [{ t: performance.now(), x: e.clientX, y: e.clientY }] }
    g.current = s
    if (phone)
      s.timer = window.setTimeout(() => {
        if (g.current === s && s.mode === 'none') {
          s.mode = 'hold'
          void haptic('selection')
        }
      }, 450)
  }
  const onPointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    const s = g.current
    if (!s || s.id !== e.pointerId) return
    const { phone, send, sendSeen } = opts.current
    const moved = Math.hypot(e.clientX - s.x0, e.clientY - s.y0)
    if (s.mode === 'none' && moved > (phone ? 8 : 4)) {
      window.clearTimeout(s.timer)
      if (phone) s.mode = 'pan'
      else {
        s.mode = 'drag'
        const p = at(s.x0, s.y0)
        if (p) sendSeen(s.seen, { t: 'down', ...p })
      }
    } else if (s.mode === 'hold' && moved > 8) {
      s.mode = 'drag'
      const p = at(s.x0, s.y0)
      if (p) sendSeen(s.seen, { t: 'down', ...p })
    }
    if (s.mode === 'pan') {
      s.pending.dx += e.clientX - s.lastX
      s.pending.dy += e.clientY - s.lastY
      s.samples.push({ t: performance.now(), x: e.clientX, y: e.clientY })
      if (s.samples.length > 8) s.samples.shift()
      flushPan()
    } else if (s.mode === 'drag') {
      const p = at(e.clientX, e.clientY)
      if (p) send({ t: 'move', ...p })
    }
    s.lastX = e.clientX
    s.lastY = e.clientY
  }
  const end = (e: RPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const s = g.current
    if (!s || s.id !== e.pointerId) return
    const { send, sendSeen, edit, onTextTap } = opts.current
    window.clearTimeout(s.timer)
    g.current = null
    const p = at(e.clientX, e.clientY)
    if (cancelled) {
      if (s.mode === 'drag') send({ t: 'cancel' })
      return
    }
    if (s.mode === 'drag') return send({ t: 'up', ...(p ?? at(s.lastX, s.lastY) ?? { x: 0.5, y: 0.5 }) })
    if (s.mode === 'pan') {
      // What was left of the pan goes first (the gesture itself is already over).
      flushPan(true, s)
      // A flick keeps scrolling a moment, slowing down, as on the phone itself.
      const recent = s.samples.filter((x) => performance.now() - x.t < 90)
      if (recent.length < 2) return
      const a = recent[0]!
      const b = recent[recent.length - 1]!
      const dt = Math.max(16, b.t - a.t)
      let vx = (b.x - a.x) / dt
      let vy = (b.y - a.y) / dt
      if (Math.hypot(vx, vy) <= 0.35) return
      const anchor = at(s.lastX, s.lastY) ?? { x: 0.5, y: 0.5 }
      const k = scale()
      const began = context.current
      let last = performance.now()
      let sent = 0
      const step = () => {
        if (context.current !== began || !opts.current.enabled) return
        const now = performance.now()
        if (now - last >= 33) {
          const dt2 = now - last
          last = now
          opts.current.send({ t: 'wheel', ...anchor, dx: Math.round(vx * dt2 * k), dy: Math.round(vy * dt2 * k) })
          vx *= 0.86
          vy *= 0.86
          sent++
        }
        if (Math.hypot(vx, vy) > 0.05 && sent < 24) momentum.current = requestAnimationFrame(step)
      }
      momentum.current = requestAnimationFrame(step)
      return
    }
    if (!p) return
    if (s.mode === 'hold') return sendSeen(s.seen, { t: 'context', ...p })
    // A tap; two quick ones in one place are a double tap (a word selected, a map zoomed).
    const now = performance.now()
    const double = now - lastTap.current.t < 320 && Math.hypot(e.clientX - lastTap.current.x, e.clientY - lastTap.current.y) < 24
    lastTap.current = double ? { t: 0, x: 0, y: 0 } : { t: now, x: e.clientX, y: e.clientY }
    sendSeen(s.seen, double ? { t: 'tap', ...p, n: 2 } : { t: 'tap', ...p })
    // On a text field the keyboard comes up at once (iOS raises it only inside the tap itself).
    if (onTextField(edit(), p)) onTextTap(p)
  }
  /** The trackpad or the wheel (the Mac): the page scrolls the way it says. */
  const wheel = (e: WheelEvent) => {
    const p = at(e.clientX, e.clientY)
    if (!p) return
    const k = scale() * (e.deltaMode === 1 ? 16 : 1)
    opts.current.send({ t: 'wheel', ...p, dx: Math.round(-e.deltaX * k), dy: Math.round(-e.deltaY * k) })
  }
  return {
    wheel,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (e: RPointerEvent<HTMLDivElement>) => end(e, false),
      onPointerCancel: (e: RPointerEvent<HTMLDivElement>) => end(e, true),
      onContextMenu: (e: { preventDefault: () => void }) => e.preventDefault(),
    },
  }
}

/** Her wheel over a picture she drives belongs to that page, not to the conversation behind it. */
function useWheel(el: RefObject<HTMLElement | null>, on: boolean, act: (e: WheelEvent) => void) {
  const latest = useRef(act)
  latest.current = act
  useEffect(() => {
    const node = el.current
    if (!node || !on) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      latest.current(e)
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [el, on])
}

/**
 * While she types into a live picture on the phone, the conversation does not chase its own end: the keyboard takes
 * the foot of the thread, and following the end would carry the page she is typing in out of sight above. The thread
 * stays where the picture is (the keyboard module brings the spot she tapped into the room that is left) and goes
 * back to its end when the keyboard goes down.
 */
function useTypingHolds(typing: boolean) {
  const follow = useContext(FollowContext)
  useEffect(() => {
    if (!typing || !mobileLayout || !follow) return
    follow.letGo()
    return () => follow.toEnd(true)
  }, [typing, follow])
}

/**
 * The thread's room for a page she drives on the phone, as the style that sizes it (styles/live.css `.fill`):
 * measured on the thread itself, and left alone while the keyboard is up or on its way (components/chat/live.ts
 * liveRoom). Measured from the start, on the phone (there is one thread on screen), so the page is told one size
 * when she takes it, not two.
 */
export function useLiveRoom(box: RefObject<HTMLElement | null>, on: boolean): CSSProperties | undefined {
  const [room, setRoom] = useState(() => (mobileLayout ? liveRoom(undefined, document.querySelector('.thread-wrap')?.clientHeight ?? 0, { height: keyboardHeight(), moving: false }) : undefined))
  useLayoutEffect(() => {
    const wrap = mobileLayout ? box.current?.closest('.thread-wrap') : null
    if (!wrap) return
    let until = 0
    let timer = 0
    const measure = () => setRoom((prev) => liveRoom(prev, wrap.clientHeight, { height: keyboardHeight(), moving: Date.now() < until }))
    const off = onKeyboard(({ ms }) => {
      until = Date.now() + ms + 60
      window.clearTimeout(timer)
      timer = window.setTimeout(measure, ms + 80)
    })
    const ro = new ResizeObserver(measure)
    ro.observe(wrap)
    measure()
    return () => {
      off()
      ro.disconnect()
      window.clearTimeout(timer)
    }
  }, [box])
  return !on || room === undefined ? undefined : ({ '--live-room': `${room}px` } as CSSProperties)
}

/** Promote the existing handoff, including its site and return button, without replacing the input surface. */
function useExpandedBrowser(box: RefObject<HTMLDivElement | null>, available: boolean, controlId: string | undefined, conversationId: string) {
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!expanded) return
    const panel = box.current?.closest<HTMLElement>('.live-turn, .ask.handoff')
    if (!available || !panel?.showPopover) {
      setExpanded(false)
      return
    }
    const role = panel.getAttribute('role')
    panel.setAttribute('popover', 'manual')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')
    panel.setAttribute('data-modal', '')
    const opener = trigger.current
    panel.showPopover()
    const release = holdInertOutside(panel)
    // Tapping a button in iOS WebKit need not focus it. Place VoiceOver and hardware keys inside the dialog.
    opener?.focus({ preventScroll: true })
    const close = () => setExpanded(false)
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && topModal(panel)) {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    }
    const left = () => { if (unseen()) close() }
    window.addEventListener('keydown', key, true)
    listenSeen(left)
    return () => {
      unlistenSeen(left)
      window.removeEventListener('keydown', key, true)
      release()
      if (panel.isConnected && panel.matches(':popover-open')) panel.hidePopover()
      panel.removeAttribute('popover')
      panel.removeAttribute('data-modal')
      panel.removeAttribute('aria-modal')
      if (role) panel.setAttribute('role', role)
      else panel.removeAttribute('role')
      // WebKit temporarily hides the panel while removing it from the top layer.
      // Let the inline layout return before focusing the control that opened it.
      requestAnimationFrame(() => {
        if (!unseen() && opener?.isConnected && !opener.closest('[inert]') && !panel.matches(':popover-open')) {
          opener.focus({ preventScroll: true })
        }
      })
    }
  }, [box, expanded, available])
  useEffect(() => () => setExpanded(false), [controlId, conversationId])
  return { expanded, trigger, toggle: () => setExpanded(value => !value) }
}

export interface StageHandle {
  /** Drops whatever of hers was still on its way (before the window is given back). */
  cancel: () => void
}

/**
 * The agent's page in the conversation: only seen while Faro drives it (with Faro's pointer over it), hers to use
 * while she holds its window. `controlId` is the hold the view was drawn with; `busy` while the window is being taken
 * or given back.
 */
export function BrowserStage({ conversationId, controlId, busy, handle }: { conversationId: string; controlId: string | undefined; busy: boolean; handle: RefObject<StageHandle | null> }) {
  const phone = mobileLayout
  const box = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const seen = useOnScreen(box)
  const held = useStore((s) => !!heldWhy(s.control, conversationId))
  const online = useStore((s) => s.conn === 'online')
  const canExpand = phone && held && online && typeof HTMLElement.prototype.showPopover === 'function'
  const space = useExpandedBrowser(box, canExpand, controlId, conversationId)
  const focus = useStore((s) => s.focus[conversationId])
  const rewatch = useBrowserWatch(conversationId, seen, held)
  const incoming = useStore((s) => s.frames[conversationId])
  const preview = usePreview(conversationId, incoming?.received, seen)
  // A page that has not drawn yet keeps the last good picture, with words; so does a picture that is late while she
  // only watches. One she drives is never left on screen once it is old.
  const frame = preview.ready || preview.state === 'loading' || (preview.state === 'delayed' && !held) ? incoming : undefined
  const fence = useFence(frame, img, controlId)
  const [note, setNote] = useState<'' | 'drag_unavailable' | 'input_unavailable' | 'long' | 'paste' | 'moved'>('')
  const [typing, setTyping] = useState(false)
  useTypingHolds(typing)
  const enabled = held && preview.ready && !busy && seen
  const input = useRemoteInput({ sessionKey: conversationId, enabled, received: frame?.received, viewId: frame?.viewId, controlId, isCurrent: fence.isCurrent, shown: fence.shown }, setNote)
  handle.current = input
  const keys = useKeys(input.send, () => setNote('long'))
  const ready = enabled && fence.ready
  const gestures = useGestures({
    context: fence.context,
    send: input.send,
    sendSeen: input.sendSeen,
    shown: fence.shown,
    enabled: ready,
    phone,
    img: () => img.current,
    edit: () => frame?.edit,
    onTextTap: (p) => {
      // The hidden field sits where she tapped, so the conversation scrolls that spot clear of the keyboard (also
      // when the keyboard was already up and only the spot changed).
      if (keys.ref.current) keys.ref.current.style.top = `${Math.round(p.y * 100)}%`
      keys.focus()
      revealFocused()
    },
    onTouch: () => setNote(''),
  })
  useWheel(stage, ready && !phone, gestures.wheel)

  // On the phone the page lays out at this picture's own size while she drives it (said again when the size changes,
  // after a reconnect, and when the picture comes back on screen). The server gives the window its size back when
  // this view stops driving.
  const resize = useRef(fence.resize)
  resize.current = fence.resize
  useEffect(() => {
    if (!phone || !held || !online || !seen) return
    const el = stage.current
    if (!el) return
    let timer = 0
    let last = ''
    const declare = (now = false) => {
      const r = el.getBoundingClientRect()
      const size = viewportSize(r.width, r.height)
      if (!size || `${size.width}:${size.height}` === last) return
      last = `${size.width}:${size.height}`
      // Fenced before anything else: what she touched at the old size is not sent to the new one.
      input.cancel()
      const viewportId = resize.current()
      window.clearTimeout(timer)
      const say = () => api().send({ type: 'browser.viewport', sessionKey: conversationId, width: size.width, height: size.height, viewportId, ...(controlId ? { controlId } : {}) })
      if (now) say()
      else timer = window.setTimeout(say, 250)
    }
    declare(true)
    const ro = new ResizeObserver(() => declare())
    ro.observe(el)
    return () => {
      ro.disconnect()
      window.clearTimeout(timer)
    }
  }, [phone, held, online, seen, conversationId, controlId, input])

  // Given back (from here or from another of her devices): the keyboard goes down and the field is empty, with no
  // composition left open.
  const release = useRef(keys.release)
  release.current = keys.release
  useEffect(() => {
    if (!held) release.current()
  }, [held])

  // The window went to another site while she was typing: what she types next was meant for the one she saw. The
  // keyboard goes down, nothing of hers still on its way is sent, and a line says where the page is now; she taps
  // the page again to go on.
  const at = liveSite(frame?.url, undefined)
  const place = livePlace(frame?.url)
  const was = useRef(place)
  // As of this render: a field that the new page's first picture just switched off may already have lost the focus.
  const wasTyping = useRef(typing)
  wasTyping.current = typing
  useEffect(() => {
    const before = was.current
    if (place !== undefined) was.current = place
    if (!pageMoved(before, place) || !(wasTyping.current || document.activeElement === keys.ref.current)) return
    input.cancel()
    release.current()
    setNote('moved')
    void haptic('warning')
  }, [place, input, keys.ref])

  const field = fieldFor(focus?.editable ? focus.kind : undefined)
  const again = () => {
    preview.restart()
    rewatch()
  }
  const paste = () => {
    const deliver = input.defer()
    const read = navigator.clipboard?.readText()
    if (!read) return setNote('paste')
    void read.then(
      (text) => {
        const clean = text.replace(/\n/g, '')
        if (clean.length > PASTE_MAX) return setNote('long')
        if (clean) deliver(...Array.from({ length: Math.ceil(clean.length / 2000) }, (_, i): RemoteEvent => ({ t: 'text', text: clean.slice(i * 2000, i * 2000 + 2000) })))
      },
      () => setNote('paste'),
    )
  }
  // The window pictured is a pop-up of the page she was on (said beside its site, where it never covers the page),
  // or that page asked for one Faro did not open (one line, until the next thing she or Faro does there).
  const popupOf = frame?.popup && 'opener' in frame.popup ? frame.popup.opener : undefined
  const popupRefused = !!frame?.popup && 'refused' in frame.popup ? t('chat.vivoEmergenteNoAbierta') : ''
  const status = !frame
    ? ''
    : preview.state === 'loading' || preview.state === 'delayed'
      ? preview.words
      : !held
        ? popupRefused
        : note === 'moved'
      ? at.site
        ? t('chat.vivoPaginaCambio', { site: visible(siteLabel(at.site)) })
        : t('chat.vivoPaginaCambioSinDireccion')
      : !ready && enabled
        ? t('chat.vivoAjustando')
        : note === 'drag_unavailable'
        ? t('chat.vivoSinArrastre')
        : note === 'input_unavailable'
          ? t('chat.vivoNoLlego')
          : note === 'long'
            ? t('chat.vivoMuyLargo')
            : note === 'paste'
              ? t('chat.vivoNoPudePegar')
              : popupRefused
                ? popupRefused
                : typing && !phone
                  ? t('chat.vivoEscribiendo')
                  : ''
  const keep = (e: { preventDefault: () => void }) => e.preventDefault()
  return (
    // `fill`: on the phone, while she drives it, the stage takes the room the thread has (styles/live.css).
    <div ref={box} className={`live${phone && held ? ' fill' : ''}`}>
      {/* Above the page, like a browser's own bar: whose page it is and, while she drives it, the few things she can
          do to it. It stays in view while the thread moves under the keyboard, so «Ocultar teclado» is always there. */}
      <div className={`live-head${held ? ' stuck' : ''}`}>
        <p className="live-site" role="note" aria-label={t('chat.vivoSitio')}>
          <SiteName at={at} />
          {popupOf !== undefined && <span className="live-popup">{popupOf ? t('chat.vivoEmergente', { site: visible(siteLabel(popupOf)) }) : t('chat.vivoEmergenteSinSitio')}</span>}
        </p>
        {held && (
          <div className="live-tools" role="group" aria-label={t('chat.vivoHerramientas')}>
            {canExpand && <button ref={space.trigger} type="button" className="link" aria-pressed={space.expanded} onClick={space.toggle}>
              {space.expanded ? t('chat.vivoVolverAlChat') : t('visual.pantallaCompleta')}
            </button>}
            <button type="button" className="link" disabled={!ready} onPointerDown={keep} onClick={() => input.send({ t: 'nav', action: 'back' })}>
              {t('chat.vivoAtras')}
            </button>
            <button type="button" className="link" disabled={!ready} onPointerDown={keep} onClick={() => input.send({ t: 'nav', action: 'reload' })}>
              {t('chat.vivoRecargar')}
            </button>
            {phone && (
              <>
                <button type="button" className="link" disabled={!ready} onPointerDown={keep} onClick={paste}>
                  {t('chat.vivoPegar')}
                </button>
                <button type="button" className="link" disabled={!ready} aria-pressed={typing} onPointerDown={keep} onClick={() => (typing ? keys.ref.current?.blur() : keys.focus())}>
                  {typing ? t('chat.vivoOcultarTeclado') : t('chat.vivoTeclado')}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <div
        ref={stage}
        // On the phone the page takes this box's own size once she drives it; until then the picture keeps its shape.
        className={`live-stage${phone && held ? ' phone' : ''}${ready ? ' driving' : ''}${typing ? ' typing' : ''}`}
        {...gestures.handlers}
        onPointerDown={(e) => {
          gestures.handlers.onPointerDown(e)
          // On the Mac, typing goes to the page while the picture has the focus.
          if (ready && !phone) keys.focus()
        }}
      >
        {frame ? (
          <span className="live-pic">
            <img ref={img} src={`data:${frame.mime};base64,${frame.data}`} alt={t('chat.vivoPagina')} data-pagew={frame.w ?? ''} onLoad={fence.onLoad} draggable={false} />
            {!held && <Hand at={frame.cursor} />}
          </span>
        ) : (
          <p className="live-stage-wait" role="status">
            {preview.words}
          </p>
        )}
        {/* Hers for as long as she holds the page: switching it off whenever a picture was on its way (every time
            the page drew something new) took the keyboard down in the middle of a word. What she types while a
            picture is on its way is not sent (RemoteInput), as before. */}
        <input {...keys.props} disabled={!held} type={field.type} inputMode={field.inputMode} autoComplete={field.autoComplete} onFocus={() => setTyping(true)} onBlur={() => setTyping(false)} />
      </div>
      {/* A page withheld for her card has its one line where the picture would be: nothing to retry. */}
      {(status || (!frame && preview.state !== 'opening' && preview.state !== 'withheld')) && (
        <p className="live-note" role="status">
          {status}
          {(!frame || (!ready && enabled) || preview.state === 'delayed') && (
            <button type="button" className="link" disabled={!preview.online} onClick={again}>
              {t('chat.vivoActualizar')}
            </button>
          )}
        </p>
      )}
    </div>
  )
}

// ── Her hands on the Mac ──────────────────────────────────────────────────────────────────────────────────

const MAC_KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

/**
 * One window of the Mac in the conversation: seen at once (with Faro's pointer while it works); hers to use once she
 * takes it. A tap clicks, a long press is the other button, a drag scrolls, the keyboard types.
 */
export function MacStage({ session, view }: { session: NativeSession; view: NativeView }) {
  const stage = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const keys = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const gesture = useRef<{ id: number; x: number; y: number; at: number } | null>(null)
  const [typing, setTyping] = useState(false)
  useTypingHolds(typing)
  const { status, frame, held, elsewhere, drive, busy, online } = view
  const { warning, empty } = macWords(view)

  // The picture went, the screen locked, the hold changed: what she was typing is not sent later.
  useEffect(() => {
    session.onReset = () => {
      composing.current = false
      if (keys.current) keys.current.value = SENTINEL
      gesture.current = null
    }
    return () => {
      session.onReset = undefined
    }
  }, [session])

  const at = (x: number, y: number) => {
    const el = img.current
    if (!el) return undefined
    const r = el.getBoundingClientRect()
    return pointOn({ left: r.left, top: r.top, width: r.width, height: r.height }, { width: el.naturalWidth, height: el.naturalHeight }, x, y)
  }
  const type = () => {
    const el = keys.current
    if (!el || composing.current) return
    const { text, back } = typedDiff(el.value)
    el.value = SENTINEL
    try {
      el.setSelectionRange(1, 1)
    } catch {}
    const events: NativeEvent[] = []
    if (text) events.push({ t: 'text', text })
    for (let i = 0; i < Math.min(back, 23); i++) events.push({ t: 'key', key: 'Backspace' })
    if (events.length) session.send(...events)
  }
  const onKeyDown = (e: RKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Unidentified' || ['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return
    if (!MAC_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey) return
    // Clipboard shortcuts stay here: a paste reaches the Mac as the text it puts in the hidden field.
    if ((e.metaKey || e.ctrlKey) && ['v', 'c', 'x'].includes(e.key.toLowerCase())) return
    e.preventDefault()
    session.send({ t: 'key', key: [e.metaKey && 'Meta', e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.key].filter(Boolean).join('+') })
  }
  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (!drive || !at(e.clientX, e.clientY)) return
    e.preventDefault()
    gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now() }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {}
  }
  const onPointerUp = (e: RPointerEvent<HTMLDivElement>) => {
    const first = gesture.current
    gesture.current = null
    if (!first || first.id !== e.pointerId || !drive) return
    if (Math.hypot(e.clientX - first.x, e.clientY - first.y) > 12) {
      if (e.pointerType === 'touch') session.send({ t: 'scroll', dx: first.x - e.clientX, dy: first.y - e.clientY, ...at(first.x, first.y) })
      return
    }
    const point = at(e.clientX, e.clientY)
    if (point) session.send({ t: 'click', ...point, button: e.button === 2 || Date.now() - first.at > 650 ? 'right' : 'left' })
    if (e.pointerType !== 'touch') keys.current?.focus({ preventScroll: true })
  }
  useWheel(stage, drive, (e) => session.send({ t: 'scroll', dx: e.deltaX * (e.deltaMode === 1 ? 16 : 1), dy: e.deltaY * (e.deltaMode === 1 ? 16 : 1), ...at(e.clientX, e.clientY) }))
  const keep = (e: { preventDefault: () => void }) => e.preventDefault()
  const says = warning || (elsewhere ? t('chat.macEnOtro') : '')
  // The app's name is the Mac's own; a window's title can be a page's words, so it is not shown.
  const app = frame?.app ?? status?.app
  return (
    <div className="live">
      <div className={`live-head${held ? ' stuck' : ''}`}>
        <p className="live-site" role="note">
          {app ? <strong>{visible(app)}</strong> : t('chat.enTuMac')}
        </p>
        <div className="live-tools" role="group" aria-label={t('chat.vivoHerramientas')}>
          <button type="button" className="link" disabled={!drive} onPointerDown={keep} onClick={() => session.send({ t: 'key', key: 'Enter' })}>
            {t('chat.macIntro')}
          </button>
          <button type="button" className="link" disabled={!drive} onPointerDown={keep} onClick={() => session.send({ t: 'key', key: 'Tab' })}>
            {t('chat.macSiguiente')}
          </button>
          <button type="button" className="link" disabled={!drive} aria-pressed={typing} onPointerDown={keep} onClick={() => (typing ? keys.current?.blur() : keys.current?.focus({ preventScroll: true }))}>
            {typing ? t('chat.vivoOcultarTeclado') : t('chat.vivoTeclado')}
          </button>
        </div>
      </div>
      <p className="live-note" role="status">
        {drive ? t('chat.macTecladoListo') : held ? t('chat.macTecladoEspera') : t('chat.macTecladoControl')}
      </p>
      <div
        ref={stage}
        className={`live-stage mac${drive ? ' driving' : ''}${typing ? ' typing' : ''}`}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          gesture.current = null
        }}
        onContextMenu={keep}
      >
        {frame ? (
          <span className="live-pic">
            <img ref={img} src={computerSrc(frame)} alt={t('chat.vivoVentana')} draggable={false} />
            {view.fresh && frame.holder !== 'person' && <Hand at={frame.cursor} />}
          </span>
        ) : (
          <p className="live-stage-wait" role="status">
            {empty}
          </p>
        )}
        <input
          ref={keys}
          className="live-keys"
          defaultValue={SENTINEL}
          aria-label={t('chat.vivoEscribeAqui')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          tabIndex={-1}
          disabled={!drive}
          onInput={type}
          onKeyDown={onKeyDown}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={() => {
            composing.current = false
            type()
          }}
          onFocus={() => setTyping(true)}
          onBlur={() => {
            setTyping(false)
            composing.current = false
            if (keys.current) keys.current.value = SENTINEL
          }}
        />
      </div>
      {((says && frame) || (!frame && warning)) && (
        <p className="live-note" role="status">
          {frame ? says : ''}
          {warning && (
            <button type="button" className="link" disabled={!online || busy} onClick={session.refresh}>
              {t('chat.vivoActualizar')}
            </button>
          )}
        </p>
      )}
    </div>
  )
}

/** The Mac may be taken from this view now: it is there, unlocked, and nothing else is under way. */
export const canTakeMac = (v: NativeView) => v.online && !v.busy && !!v.status?.available && !v.status.locked

// ── Under the turn that is running ────────────────────────────────────────────────────────────────────────

/**
 * The one control under the live picture: «Tomar el control» while Faro works, «Devolver el control» while she holds
 * it (with the words that say Faro is waiting).
 */
function LiveActs({ held, busy, canTake, onTake, onReturn, error }: { held: boolean; busy: boolean; canTake: boolean; onTake: () => void; onReturn: () => void; error?: string }) {
  return (
    <>
      <div className="live-acts">
        {held ? (
          <>
            <button type="button" className="btn primary" disabled={busy} onClick={onReturn}>
              {t('chat.devolverElControl')}
            </button>
            <span className="live-acts-say" role="status">
              {t('chat.tienesElControl')}
            </span>
          </>
        ) : (
          <button type="button" className="btn" disabled={busy || !canTake} onClick={onTake}>
            {t('chat.tomarElControl')}
          </button>
        )}
      </div>
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

function BrowserLive({ conversationId }: { conversationId: string }) {
  // The hold as this view shows it: «Devolver el control» answers for this one, never for a newer one.
  const controlId = useStore((s) => s.control[conversationId]?.controlId)
  const held = useStore((s) => !!heldWhy(s.control, conversationId))
  const reachable = useStore((s) => s.conn === 'online' && s.browser.connected)
  // A page Faro itself refused is not hers to take either: her hands could not open it in this window.
  const refused = useStore((s) => refusedPage(s.browserStreams[conversationId]))
  const stage = useRef<StageHandle | null>(null)
  const turn = useRef<HTMLElement>(null)
  const fill = mobileLayout && held
  const room = useLiveRoom(turn, fill)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (work: () => Promise<unknown>, failed: string) => {
    if (busy) return
    // Nothing of hers still on its way reaches the page after she says she is done.
    stage.current?.cancel()
    setBusy(true)
    setError('')
    try {
      await work()
      void haptic('success')
    } catch (e) {
      void haptic('warning')
      setError(ownSentence(e) ?? failed)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section ref={turn} className={`live-turn${fill ? ' fill' : ''}`} style={room} aria-label={t('chat.vivoEnVivo')} aria-busy={busy}>
      <BrowserStage conversationId={conversationId} controlId={controlId} busy={busy} handle={stage} />
      {(held || !refused) && (
        <LiveActs
          held={held}
          busy={busy}
          canTake={reachable}
          onTake={() => void act(() => takeBrowser(api().post, conversationId), t('chat.noPudeTomarla'))}
          onReturn={() => void act(() => returnBrowser(api().post, conversationId, controlId), t('chat.noPudeDevolverla'))}
          error={error}
        />
      )}
    </section>
  )
}

function MacLive({ conversationId }: { conversationId: string }) {
  const box = useRef<HTMLElement>(null)
  const seen = useOnScreen(box)
  const { session, view } = useMacSession(conversationId, seen, true)
  // A refusal is said beside the picture, in the Mac's own sentence (NativeSession.action).
  const act = (name: 'take' | 'return') => void session.action(name).then((ok) => void haptic(ok ? 'success' : 'warning'))
  return (
    <section ref={box} className="live-turn" aria-label={t('chat.vivoEnVivo')} aria-busy={view.busy}>
      <MacStage session={session} view={view} />
      <LiveActs held={view.held} busy={view.busy} canTake={canTakeMac(view)} onTake={() => act('take')} onReturn={() => act('return')} />
    </section>
  )
}

/**
 * What Faro is doing in its browser or in an app of the Mac, under the line of the turn that is running (WorkLine
 * decides when: components/chat/live.ts turnLive). Memoised: the answer being written redraws the line sixty times
 * a second, never this.
 */
export const LiveView = memo(function LiveView({ conversationId, surface }: { conversationId: string; surface: LiveSurface }) {
  // The picture just appeared: the phone's keyboard, still up from the message she sent, would cover half of it.
  useEffect(() => {
    const field = document.activeElement
    if (field instanceof HTMLTextAreaElement && lowersKeyboard({ touch: mobileLayout, inComposer: !!field.closest('.composer'), draft: field.value })) field.blur()
  }, [])
  return surface === 'computer' ? <MacLive conversationId={conversationId} /> : <BrowserLive conversationId={conversationId} />
})
