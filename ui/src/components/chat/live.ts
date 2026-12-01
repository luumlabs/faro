import { heldWhy, siteOf, type ControlEntry } from '../../api/browser-control.ts'
import { LIVE_FRAME_MAX_AGE, type BrowserStream } from '../../api/live-preview.ts'
import { liveCursor, type LiveCursor } from '../../../../shared/live-cursor.ts'

/*
 * The rules of a live view, without a screen (proved in ui/test/live-input.test.ts, live-frame.test.ts, live-native.test.ts and
 * browser-handback-actions.test.ts). chat/Live.tsx only draws and listens to her hands; whether a tap, a key or
 * «Listo, sigue» may leave this app is decided here.
 *
 *  - Her input goes to the page only while she holds the window, the picture she touched is the page as it is now
 *    (a decoded frame of the current document, viewport and hold, less than eight seconds old), this app is in
 *    front and both the socket and the agents' browser are connected. Anything that breaks one of those cancels
 *    what was waiting: a recovered view never sends an old gesture.
 *  - A press says which picture it was made on (the frame's own name): the page may have scrolled since that picture
 *    was taken, and the Mac puts the press on the content she saw, or refuses it (desktop/src/agent-page.ts tapPoint).
 *  - What she types is never kept: events live in a queue for one microtask and nowhere else.
 *  - The Mac's window is the same idea over HTTP: one request per gesture, tied to the frame she touched, never
 *    retried when its result is unknown.
 */

// ── Words ─────────────────────────────────────────────────────────────────────────────────────────────────

/** «escribe el código que te llegó» → «Escribe el código que te llegó.» */
export function sentence(text: string): string {
  const s = text.trim().replace(/\s+/g, ' ')
  if (!s) return ''
  const up = s.charAt(0).toUpperCase() + s.slice(1)
  return /[.!?…»]$/.test(up) ? up : `${up}.`
}

/**
 * Where she is acting, as the browser itself says it: the host of the address the window is on now. Before any
 * picture has come, the site the server noted when it was handed over. A page that is there and has no host
 * (about:blank, blob:, data:) is `blank` — «página sin dirección» — and never borrows the site noted at the handoff:
 * what she types would not go to that site. Never the page's title or any text the page wrote.
 */
export function liveSite(frameUrl: string | undefined, controlSite: string | undefined): { site?: string; secure: boolean; blank?: true } {
  const now = siteOf(frameUrl)
  if (now) return { site: now, secure: /^https:/i.test(frameUrl!) }
  if (frameUrl) return { secure: false, blank: true }
  const noted = controlSite ? (siteOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(controlSite) ? controlSite : `https://${controlSite}`) ?? undefined) : undefined
  // Without an address there is nothing to say about the connection: it is not called secure.
  return { ...(noted ? { site: noted } : {}), secure: false }
}

/** Where a live page is, as one word to compare: its host; '' for a page with no address; nothing before any picture. */
export function livePlace(frameUrl: string | undefined): string | undefined {
  return frameUrl ? (siteOf(frameUrl) ?? '') : undefined
}

/** The window was on `before` and is now on `now`: what she types next would go to another site than the one she chose. */
export function pageMoved(before: string | undefined, now: string | undefined): boolean {
  return before !== undefined && now !== undefined && before !== now
}

/**
 * The hidden field the keyboard writes into, as it is left whenever her hold ends or the page moves under her: no
 * composition counted as open (an IME left half-way would otherwise hold back, and pile up, all she types next),
 * nothing in it but its one space, and no focus — the keyboard goes down and she taps again to go on.
 */
export function resetKeys(field: { value: string; blur: () => void } | null | undefined, composing: { current: boolean }, sentinel: string): void {
  composing.current = false
  if (!field) return
  field.value = sentinel
  field.blur()
  // Whatever leaving the field committed (the IME's pending letters) goes too.
  field.value = sentinel
}

/** The page size a view of `width` × `height` asks for (the desktop clamps it to 320–1280 × 240–1600). */
export function viewportSize(width: number, height: number): { width: number; height: number } | undefined {
  const w = Math.round(width)
  const h = Math.round(height)
  return Number.isFinite(w) && Number.isFinite(h) && w > 100 && h > 100 ? { width: w, height: h } : undefined
}

// ── The agent's browser: her input ────────────────────────────────────────────────────────────────────────

export type RemoteEvent = Record<string, unknown> & { t: string }

/** Events in one message (the server takes 32). */
export const INPUT_BATCH = 24

export interface GateState {
  conn: string
  browser: { connected: boolean }
  control: Record<string, ControlEntry>
  browserStreams: Record<string, BrowserStream | undefined>
  frames: Record<string, { url?: string } | undefined>
}

export interface InputEnv {
  state: () => GateState
  /** The socket itself (not the store's copy of it). */
  socketOnline: () => boolean
  hidden: () => boolean
  now: () => number
  send: (message: unknown) => void
  /** Runs after the gesture that queued it (a microtask). */
  later: (fn: () => void) => void
}

export interface InputScope {
  sessionKey: string
  /** The view allows input at all (she holds it, the picture is ready, no action is under way). */
  enabled: boolean
  /** When the frame she sees arrived. */
  received?: number
  viewId?: string
  controlId?: string
  /** The decoded picture is this document, viewport and hold (FrameFence). */
  isCurrent: () => boolean
  /** The name of the picture on screen now (FrameFence.shown): what her input is about. */
  shown?: () => string | undefined
}

export class RemoteInput {
  private queue: { seen: string | undefined; events: RemoteEvent[] }[] = []
  private queued = false
  private generation = 0
  private alive = false
  private env: InputEnv
  private scope: InputScope

  constructor(env: InputEnv, scope: InputScope) {
    this.env = env
    this.scope = scope
  }

  /** The view is on screen: from now until dispose() its gestures may be sent. */
  mount() {
    this.alive = true
  }

  /** The newest picture of the view (every render). Another conversation, document or hold, or input switched off, cancels what waited. */
  update(scope: InputScope) {
    const p = this.scope
    if (p.sessionKey !== scope.sessionKey || p.viewId !== scope.viewId || p.controlId !== scope.controlId || (p.enabled && !scope.enabled)) this.cancel()
    this.scope = scope
  }

  /** Everything the socket says. Returns the refusal to tell her about, when it is this view's. */
  onEvent(e: any): 'drag_unavailable' | 'input_unavailable' | undefined {
    if (!e || typeof e !== 'object') return undefined
    if (e.type === 'browser.status' && !e.connected) this.cancel()
    if (e.sessionKey !== this.scope.sessionKey) return undefined
    if (e.type === 'browser.control') this.cancel()
    if (e.type === 'browser.stream' && e.state !== 'ready') this.cancel()
    // A private surface's refusal belongs to a private view; this one never opens them.
    if (e.type === 'browser.input-rejected' && (e.code === 'drag_unavailable' || e.code === 'input_unavailable') && e.private !== true) {
      this.cancel()
      return e.code
    }
    return undefined
  }

  onStatus(status: string) {
    if (status !== 'online') this.cancel()
  }

  onVisibility() {
    if (this.env.hidden()) this.cancel()
  }

  /** The view left the screen: nothing of it can be sent any more, now or when a promise resolves later. */
  dispose() {
    this.alive = false
    this.cancel()
  }

  /** What was waiting is dropped, and whatever was deferred before this moment stays cancelled. */
  cancel() {
    this.generation++
    this.queue = []
    this.queued = false
  }

  allowed(): boolean {
    const c = this.scope
    const s = this.env.state()
    const stream = s.browserStreams[c.sessionKey]
    return (
      this.alive &&
      c.enabled &&
      !!c.viewId &&
      c.isCurrent() &&
      !this.env.hidden() &&
      this.env.socketOnline() &&
      s.conn === 'online' &&
      s.browser.connected &&
      !!heldWhy(s.control, c.sessionKey) &&
      c.received !== undefined &&
      this.env.now() - c.received < LIVE_FRAME_MAX_AGE &&
      (!stream || stream.state === 'ready')
    )
  }

  /** One gesture's events, in one message (a few each), right away — if they may still go when their turn comes. Made on the picture on screen now. */
  send = (...events: RemoteEvent[]) => this.sendSeen(this.scope.shown?.(), ...events)

  /**
   * The same, for a gesture made on the picture named `seen`: the one that was on screen when her finger came down,
   * which a newer one may have replaced by the time the tap is known to be a tap.
   */
  sendSeen = (seen: string | undefined, ...events: RemoteEvent[]) => {
    if (!this.allowed()) return
    // Going back or reloading leaves this document: nothing queued for it follows.
    if (events.some((e) => e.t === 'nav')) this.cancel()
    const last = this.queue.at(-1)
    if (last && last.seen === seen) last.events.push(...events)
    else this.queue.push({ seen, events: [...events] })
    if (this.queued) return
    this.queued = true
    const expected = this.generation
    this.env.later(() => {
      if (expected !== this.generation) return
      this.queued = false
      if (!this.allowed()) return this.cancel()
      const { sessionKey, viewId, controlId } = this.scope
      // In order; a message is about one picture.
      for (const batch of this.queue.splice(0)) while (batch.events.length) this.env.send({ type: 'browser.input', sessionKey, events: batch.events.splice(0, INPUT_BATCH), viewId, ...(controlId ? { controlId } : {}), ...(batch.seen ? { frameId: batch.seen } : {}) })
    })
  }

  /** Clipboard work belongs to the gesture that started it, on the page it started on: never to a later hold. */
  defer(): (...events: RemoteEvent[]) => void {
    const expected = this.generation
    const key = this.scope.sessionKey
    const url = this.env.state().frames[key]?.url
    const was = this.allowed()
    return (...events) => {
      if (was && expected === this.generation && key === this.scope.sessionKey && url === this.env.state().frames[key]?.url && this.allowed()) this.send(...events)
    }
  }
}

// ── The agent's browser: which picture she is touching ────────────────────────────────────────────────────

export interface FenceFrame {
  viewId?: string
  viewportId?: string
  controlId?: string
  /** This picture's own name (the desktop gives each frame one while she holds the window). */
  frameId?: string
  received?: number
  data: string
  mime: string
  imageW?: number
  imageH?: number
}

export interface FenceImage {
  currentSrc: string
  naturalWidth: number
  naturalHeight: number
  complete: boolean
}

const srcOf = (f: FenceFrame) => `data:${f.mime};base64,${f.data}`

/**
 * A decoded image, not a stream heartbeat, is the authority for her gestures. The fence remembers which document the
 * picture on screen really shows; a frame's metadata arriving does not move it, only its pixels decoding does.
 */
export class FrameFence {
  private pendingViewport: string | undefined
  private decoded: { id: string; src: string; received: number; frameId?: string } | undefined
  private newId: () => string
  private now: () => number

  constructor(newId: () => string = () => crypto.randomUUID(), now: () => number = Date.now) {
    this.newId = newId
    this.now = now
  }

  /** Whether `img` shows `frame`'s document, at the size last asked for, under this hold, and recently enough. */
  isCurrent(frame: FenceFrame | undefined, img: FenceImage | null | undefined, controlId: string | undefined): boolean {
    const d = this.decoded
    if (!frame?.viewId || !d || d.id !== frame.viewId || !img || !img.naturalWidth || !img.naturalHeight) return false
    if (this.pendingViewport && frame.viewportId !== this.pendingViewport) return false
    if (controlId && frame.controlId !== controlId) return false
    if (this.now() - d.received >= LIVE_FRAME_MAX_AGE) return false
    // A same-document snapshot can finish loading before its load event is delivered: it must not drop a gesture
    // begun on the last decoded one. A new document still needs confirm() first.
    const known = img.currentSrc === d.src || (img.complete && img.currentSrc === srcOf(frame))
    return known && img.naturalWidth === frame.imageW && img.naturalHeight === frame.imageH
  }

  /** The image finished decoding (its load event, or a new frame with pixels it already holds). True when it counted. */
  confirm(frame: FenceFrame | undefined, img: FenceImage | null | undefined): boolean {
    if (!frame?.viewId || typeof frame.received !== 'number' || !Number.isFinite(frame.received) || !img?.complete) return false
    if (img.currentSrc !== srcOf(frame) || img.naturalWidth !== frame.imageW || img.naturalHeight !== frame.imageH) return false
    this.decoded = { id: frame.viewId, src: img.currentSrc, received: frame.received, frameId: frame.frameId }
    return true
  }

  /**
   * The name of the picture that is on screen: what she is looking at when her finger comes down. The newest frame
   * once its pixels are the ones drawn; until then, the last one that decoded.
   */
  shown(frame: FenceFrame | undefined, img: FenceImage | null | undefined): string | undefined {
    if (!img) return undefined
    if (frame && img.complete && img.currentSrc === srcOf(frame)) return frame.frameId
    return this.decoded && img.currentSrc === this.decoded.src ? this.decoded.frameId : undefined
  }

  /** The view changed size: input is fenced at once, until a decoded frame carries the id this returns. */
  resize(): string {
    const id = this.newId()
    this.pendingViewport = id
    return id
  }
}

// ── Where the picture goes ────────────────────────────────────────────────────────────────────────────────

export type LiveSurface = 'browser' | 'computer'

/**
 * The live picture under a turn's line (chat/WorkLine.tsx): shown by itself while Faro is using its browser or an
 * app of the Mac (`surface`: api/live-preview.ts turnSurface), only for the turn that is running — one picture per
 * conversation — and not while «Te toca» has it (the card under the thread shows the same page then). A window (or
 * the Mac) she took from the picture stays in her hands under that turn, whatever Faro went on to do meanwhile.
 */
export function turnLive(i: { live: boolean; surface: LiveSurface | undefined; handoff: boolean; taken: LiveSurface | undefined }): LiveSurface | undefined {
  if (!i.live || i.handoff) return undefined
  // What she holds comes first: the way to give it back is on its picture.
  return i.taken ?? i.surface
}

/** How long the picture stays after Faro stops using its surface: two steps there in a row, with a look elsewhere between them, do not blink. */
export const LIVE_GRACE_MS = 4000
/** How long it takes to fold away (live.css `.live-fold`), after which it is gone. */
export const LIVE_FOLD_MS = 600

/** The picture on screen: of which surface, and how far it is in leaving. */
export interface LiveShown {
  surface: LiveSurface
  /** When it stopped being wanted (ms); undefined while it is. */
  idleSince?: number
  /** When it began to fold away (ms): the grace was over, or there was none to give. */
  foldSince?: number
}

/**
 * What the picture does next. Wanted (`turnLive`): it is there, whole. No longer wanted: it stays through the grace,
 * then folds slowly and goes; a turn that is over owes no grace, and its picture folds at once. When «Te toca»
 * takes the page (`cut`) it is gone without folding: the card shows it then, never two pictures of one window.
 */
export function liveShown(prev: LiveShown | undefined, i: { wanted: LiveSurface | undefined; live: boolean; cut: boolean; now: number }): LiveShown | undefined {
  if (i.wanted) return { surface: i.wanted }
  if (!prev || i.cut) return undefined
  const idleSince = prev.idleSince ?? i.now
  const foldSince = prev.foldSince ?? (!i.live || i.now - idleSince >= LIVE_GRACE_MS ? i.now : undefined)
  if (foldSince === undefined) return { surface: prev.surface, idleSince }
  return i.now - foldSince >= LIVE_FOLD_MS ? undefined : { surface: prev.surface, idleSince, foldSince }
}

/** How long until `liveShown` has something new to say (ms); undefined when nothing is pending. */
export function liveShownWait(shown: LiveShown | undefined, now: number): number | undefined {
  if (shown?.idleSince === undefined) return undefined
  return Math.max(0, shown.foldSince !== undefined ? shown.foldSince + LIVE_FOLD_MS - now : shown.idleSince + LIVE_GRACE_MS - now)
}

/**
 * A live picture appeared under the running turn while the keyboard is still up from the message she sent: on a
 * touch device it goes down, so the picture is not half covered — never while she is writing something new.
 */
export function lowersKeyboard(i: { touch: boolean; inComposer: boolean; draft: string }): boolean {
  return i.touch && i.inComposer && !i.draft.trim()
}

/**
 * The height a page she drives on the phone is sized to: the thread's own room, measured while the keyboard is down
 * and still. While the keyboard is up or moving the last room stands: a page that changed size under it would be
 * laid out again as she types, and the field that takes her keys is switched off while a picture changes size
 * (which would put the keyboard down again). The thread brings the spot she tapped above the keyboard instead.
 */
export function liveRoom(prev: number | undefined, measured: number, keyboard: { height: number; moving: boolean }): number | undefined {
  const room = Math.round(measured)
  if (!(room > 0)) return prev
  return prev !== undefined && (keyboard.height > 0 || keyboard.moving) ? prev : room
}

/** What she holds in this conversation because she took it from its live picture: Faro's browser, or the Mac. */
export function takenSurface(s: { control: Record<string, ControlEntry>; macHeld: string | null }, conversationId: string): LiveSurface | undefined {
  if (heldWhy(s.control, conversationId) === 'person') return 'browser'
  return s.macHeld === conversationId ? 'computer' : undefined
}

/**
 * The card under the thread (chat/Handoff.tsx): «Te toca», or a window she took and still holds once its turn is
 * over — never both it and the turn's own picture.
 */
export function holdCard(i: { running: boolean; handoff: boolean; taken: boolean }): boolean {
  return i.handoff || (i.taken && !i.running)
}

// ── «Tomar el control», «Devolver el control» ─────────────────────────────────────────────────────────────

type Post = <T = unknown>(path: string, body?: unknown) => Promise<T>

/**
 * Takes the agent's window from the live picture: a plain request (her rule: Face ID is for money and the Cofre).
 * The window stays hidden on the Mac; who holds it comes back on the socket (api/browser-control.ts).
 */
export function takeBrowser(post: Post, sessionKey: string): Promise<unknown> {
  return post(`/api/browser/${encodeURIComponent(sessionKey)}/take`)
}

/**
 * Gives the agent's window back. `controlId` is the hold the button was drawn with — never a newer one read at the
 * moment of the click: she can only confirm what she saw (the server refuses a hold that changed meanwhile).
 */
export function returnBrowser(post: Post, sessionKey: string, controlId: string | undefined): Promise<unknown> {
  return post(`/api/browser/${encodeURIComponent(sessionKey)}/return`, { controlId })
}

// ── The Mac ───────────────────────────────────────────────────────────────────────────────────────────────

export interface ComputerStatus {
  available: boolean
  app?: string
  title?: string
  holder: 'agent' | 'person'
  canInput?: boolean
  canReturn?: boolean
  locked?: boolean
  private?: boolean
  error?: string
}

/**
 * The type of a Mac live frame: what it says, when that is an image type the app shows; a server from before the field sent
 * PNGs. (An app from before this change shows the JPEG frames of a newer helper under a fixed «data:image/png»: WebKit
 * decodes an image by its bytes, not by the type in its address.)
 */
export const computerMime = (mime: unknown): string => (mime === 'image/jpeg' ? 'image/jpeg' : 'image/png')
/** What the picture of a Mac live frame is shown from. */
export const computerSrc = (frame: { mime: string; data: string }) => `data:${frame.mime};base64,${frame.data}`

export interface ComputerFrame extends ComputerStatus {
  frameId: string
  data: string
  /** The picture's type, as the frame says it (a JPEG now). */
  mime: string
  width: number
  height: number
  received: number
  cursor?: LiveCursor
}

export type NativeEvent = { t: 'click'; x: number; y: number; button?: 'left' | 'right' } | { t: 'scroll'; dx: number; dy: number; x?: number; y?: number } | { t: 'key'; key: string } | { t: 'text'; text: string }

/** This app holds the Mac (not merely «a person does»): only then can it give it back or type. */
export const ownsControl = (status: ComputerStatus | null | undefined) => status?.holder === 'person' && (status.canReturn ?? status.canInput) === true

/** A frame older than this is a picture of the past: shown, but not touched. */
export const NATIVE_FRAME_MAX_AGE = 5000
/** How long to wait for the first picture before saying it is taking long. */
export const NATIVE_WAIT = 8000

export interface NativeClient {
  status: string
  get: <T = any>(path: string) => Promise<T>
  post: <T = any>(path: string, body?: unknown) => Promise<T>
  on: (fn: (e: any) => void) => () => void
  onStatus: (fn: (s: any) => void) => () => void
  watchComputer: (sessionKey: string, on: boolean, owner: string) => void
}

/** «Usarla desde aquí»: driving the Mac from the iPhone is hers to prove, one Face ID signature per take, bound to this chat. */
/**
 * A refusal that is said as it came: the server's own sentence (409: another chat holds the Mac, the screen is
 * locked; 403: this take needs her Face ID, or the Mac) or Face ID's (cancelled, locked out). Anything else (a lost
 * connection, a browser's own error text) is not a sentence for her.
 */
export function ownSentence(e: unknown): string | null {
  if (!(e instanceof Error) || !e.message) return null
  const status = (e as { status?: number }).status
  return status === 409 || status === 403 || e.name === 'FaceIdError' ? e.message : null
}

const takeMac = (client: Pick<NativeClient, 'post'>, path: string) => client.post<ComputerStatus>(`${path}/take`)

export interface NativeEnv {
  client: NativeClient
  hidden: () => boolean
  onVisibility: (fn: () => void) => () => void
  now: () => number
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: any) => void
  setInterval: (fn: () => void, ms: number) => unknown
  clearInterval: (id: any) => void
  newId: () => string
  /** Fixed sentences (never the server's raw failure, never her input). */
  words: { failed: string; busy: string; long: string }
}

interface Feed {
  status: ComputerStatus | null
  frame: ComputerFrame | null
  error: string
  privateView: boolean
  started: number
}

export interface NativeView {
  status: ComputerStatus | null
  frame: ComputerFrame | null
  error: string
  /** The window shows something private: its picture is not drawn in a small preview. */
  privateView: boolean
  online: boolean
  /** No picture after NATIVE_WAIT. */
  waiting: boolean
  fresh: boolean
  /** This app holds the Mac. */
  held: boolean
  /** Another of her apps holds it. */
  elsewhere: boolean
  /** Her input may go now. */
  drive: boolean
  busy: boolean
}

const emptyFeed = (started: number): Feed => ({ status: null, frame: null, error: '', privateView: false, started })

/**
 * One window of the Mac, watched (and, once taken, used) from this app. Frames and typed text stay in this object:
 * they never enter the conversation, a draft, storage or the app's store.
 *
 * A lease (`epoch`) changes on reconnect, on hiding and on stop; a `revision` on every update. Neither an old GET
 * nor an old action may bring back a previous lease's picture, holder or error.
 */
export class NativeSession {
  /** Called when what she was doing no longer applies (the picture went, the lock came): the view clears its field. */
  onReset: (() => void) | undefined
  private env: NativeEnv
  private key: string
  private owner: string
  private thumbnail: boolean
  private feed: Feed
  private epoch = 0
  private revision = 0
  private active = false
  private started = false
  private generation = 0
  private queued = 0
  private pending: { frameId: string; events: NativeEvent[]; sent: boolean } | undefined
  private serial: Promise<void> = Promise.resolve()
  private busy = false
  private timers = new Set<unknown>()
  private offs: (() => void)[] = []
  private listeners = new Set<() => void>()
  private snapshot: NativeView
  private cancelTakeIntent?: () => void

  constructor(env: NativeEnv, sessionKey: string, owner: string, opts: { thumbnail?: boolean } = {}) {
    this.env = env
    this.key = sessionKey
    this.owner = owner
    this.thumbnail = opts.thumbnail === true
    this.feed = emptyFeed(env.now())
    this.snapshot = this.compute()
  }

  private get path() {
    return `/api/computer/${encodeURIComponent(this.key)}`
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  view = (): NativeView => this.snapshot

  private compute(): NativeView {
    const online = this.env.client.status === 'online'
    const f = this.started && !this.env.hidden() && online ? this.feed : emptyFeed(this.feed.started)
    const now = this.env.now()
    const held = ownsControl(f.status)
    const fresh = !!f.frame && now - f.frame.received < NATIVE_FRAME_MAX_AGE
    return {
      status: f.status,
      frame: f.frame,
      error: f.error,
      privateView: f.privateView,
      online,
      waiting: !f.frame && !f.error && !f.privateView && f.status?.available !== false && now - f.started >= NATIVE_WAIT,
      fresh,
      held,
      elsewhere: f.status?.holder === 'person' && !held,
      drive: held && f.status?.canInput === true && !f.status.locked && fresh && online && !this.busy && !f.error,
      busy: this.busy,
    }
  }

  private emit() {
    this.snapshot = this.compute()
    for (const fn of [...this.listeners]) fn()
  }

  private stamp() {
    return { epoch: this.epoch, revision: this.revision }
  }

  private valid(token: { epoch: number; revision: number }) {
    return this.active && token.epoch === this.epoch && token.revision === this.revision && !this.env.hidden() && this.env.client.status === 'online'
  }

  private publish(next: Feed) {
    this.feed = next
    this.revision++
    this.emit()
  }

  private dropped() {
    this.generation++
    this.busy = false
    this.onReset?.()
  }

  private acceptStatus(value: ComputerStatus, token: { epoch: number; revision: number }, clearFrame = false) {
    if (!this.valid(token) || !value || typeof value !== 'object') return
    const previous = this.feed
    const privateView = this.thumbnail && (value.private ?? previous.privateView)
    if (clearFrame || !value.available || value.error || privateView || value.locked) this.dropped()
    this.publish({ ...previous, status: value, error: typeof value.error === 'string' ? value.error : '', privateView, frame: clearFrame || !value.available || value.error || privateView ? null : previous.frame })
  }

  private fail(token: { epoch: number; revision: number }, message: string) {
    if (!this.valid(token)) return
    this.dropped()
    this.publish({ ...this.feed, frame: null, error: message })
  }

  private reset() {
    this.cancelTakeIntent?.()
    this.epoch++
    this.active = false
    for (const timer of this.timers) this.env.clearTimeout(timer)
    this.timers.clear()
    this.dropped()
    this.publish(emptyFeed(this.env.now()))
  }

  private askStatus() {
    const { client } = this.env
    if (!this.active || this.env.hidden() || client.status !== 'online') return
    const token = this.stamp()
    const timer = this.env.setTimeout(() => {
      this.timers.delete(timer)
      if (!this.valid(token)) return
      // The question is retired after eight seconds; a later frame is still welcome.
      this.revision++
      this.emit()
    }, NATIVE_WAIT)
    this.timers.add(timer)
    void client
      .get<ComputerStatus>(this.path)
      .then(
        (value) => this.acceptStatus(value, token),
        () => this.fail(token, this.env.words.failed),
      )
      .finally(() => {
        this.env.clearTimeout(timer)
        this.timers.delete(timer)
      })
  }

  /** «Actualizar»: a new finite wait; older answers no longer count. */
  refresh = () => {
    if (!this.active) return
    this.publish({ ...this.feed, error: '', started: this.env.now() })
    this.env.client.watchComputer(this.key, true, this.owner)
    this.askStatus()
  }

  private resume = () => {
    if (!this.started) return
    this.reset()
    this.active = !this.env.hidden() && this.env.client.status === 'online'
    this.env.client.watchComputer(this.key, this.active, this.owner)
    if (this.active) this.askStatus()
  }

  private onEvent = (e: any) => {
    if (!this.active || this.env.hidden() || this.env.client.status !== 'online' || e?.type !== 'computer.frame' || e.sessionKey !== this.key) return
    const previous = this.feed
    const same = !!previous.status && (e.holder === undefined || previous.status.holder === e.holder)
    const next: ComputerStatus = {
      available: e.available !== false,
      holder: e.holder === 'person' ? 'person' : e.holder === 'agent' ? 'agent' : (previous.status?.holder ?? 'agent'),
      app: typeof e.app === 'string' ? e.app : undefined,
      title: typeof e.title === 'string' ? e.title : undefined,
      canReturn: typeof e.canReturn === 'boolean' ? e.canReturn : same ? previous.status!.canReturn : undefined,
      canInput: typeof e.canInput === 'boolean' ? e.canInput : same ? previous.status!.canInput : false,
      locked: typeof e.locked === 'boolean' ? e.locked : previous.status?.locked,
      private: e.private === true,
    }
    if (e.available === false || e.error || (this.thumbnail && e.private === true)) {
      this.dropped()
      this.publish({ ...previous, status: next, frame: null, error: typeof e.error === 'string' ? e.error : '', privateView: this.thumbnail && e.private === true })
      return
    }
    if (typeof e.data !== 'string' || !e.data || typeof e.frameId !== 'string' || !(e.width > 0 && e.height > 0)) {
      // A hold or lock update can come before its next picture: it stops input now, without calling the old picture new.
      if (typeof e.locked === 'boolean' || typeof e.canInput === 'boolean' || typeof e.canReturn === 'boolean' || e.available === true) {
        if (e.locked || e.canInput === false || e.canReturn === false) this.dropped()
        this.publish({ ...previous, status: { ...next, available: e.available ?? previous.status?.available ?? false, app: next.app ?? previous.status?.app, title: next.title ?? previous.status?.title } })
      }
      return
    }
    this.publish({ ...previous, status: next, frame: { ...next, frameId: e.frameId, data: e.data, mime: computerMime(e.mime), width: e.width, height: e.height, cursor: liveCursor(e.cursor), received: this.env.now() }, error: '', privateView: false })
  }

  private clock: unknown

  start() {
    if (this.started) return
    this.started = true
    const { client } = this.env
    this.offs = [client.on(this.onEvent), client.onStatus(this.resume), this.env.onVisibility(this.resume)]
    this.clock = this.env.setInterval(() => this.emit(), 1000)
    this.resume()
  }

  /** One explicit «Usar desde aquí» gesture. Wait for this opening's status, never across a hidden view or reconnect. */
  takeWhenReady() {
    this.cancelTakeIntent?.()
    if (!this.started || !this.active) return
    const cancel = () => {
      this.listeners.delete(ready)
      if (this.cancelTakeIntent === cancel) this.cancelTakeIntent = undefined
    }
    const ready = () => {
      const v = this.view()
      if (!this.active || !v.online || v.waiting || v.error || v.status?.locked || v.status?.available === false) return cancel()
      if (!v.status || v.busy) return
      cancel()
      if (!v.held) void this.action('take')
    }
    this.cancelTakeIntent = cancel
    this.listeners.add(ready)
    ready()
  }

  /** «Listo, sigue» may finish the handoff before its opening status arrives. */
  cancelPendingTake() {
    this.cancelTakeIntent?.()
  }

  /** The view left the screen: the watch is released (never the hold: closing a view does not give the Mac back). */
  stop() {
    if (!this.started) return
    this.reset()
    this.started = false
    this.env.client.watchComputer(this.key, false, this.owner)
    for (const off of this.offs.splice(0)) off()
    this.env.clearInterval(this.clock)
    this.emit()
  }

  /** «Usarla desde aquí», «Listo, sigue», «Detener». True when the Mac did it; a refusal is said in the view. */
  async action(name: 'take' | 'return' | 'stop'): Promise<boolean> {
    this.cancelPendingTake()
    const { client } = this.env
    const s = this.feed.status
    if (this.busy || !this.active || client.status !== 'online' || this.env.hidden() || !s) return false
    if (name === 'return' ? !ownsControl(s) : !s.available) return false
    if (name === 'stop' && s.holder === 'person' && !ownsControl(s)) return false
    if (name === 'take' && s.locked) return false
    this.busy = true
    this.generation++
    this.onReset?.()
    this.emit()
    const token = this.stamp()
    const epoch = this.epoch
    try {
      const value = await (name === 'take' ? takeMac(client, this.path) : client.post<ComputerStatus>(`${this.path}/${name}`))
      if (!this.started) return true
      this.acceptStatus(value, token, true)
      if (epoch === this.epoch) client.watchComputer(this.key, true, this.owner)
      return true
    } catch (e) {
      if (this.started) this.fail(token, ownSentence(e) ?? this.env.words.failed)
      return false
    } finally {
      if (this.started && epoch === this.epoch) {
        this.busy = false
        this.emit()
      }
    }
  }

  private sendable(): boolean {
    const f = this.feed
    return (
      this.started &&
      this.active &&
      !this.busy &&
      !!f.frame &&
      ownsControl(f.status) &&
      f.status!.canInput === true &&
      !f.status!.locked &&
      !f.error &&
      this.env.now() - f.frame.received < NATIVE_FRAME_MAX_AGE &&
      !this.env.hidden() &&
      this.env.client.status === 'online'
    )
  }

  /** Ordered batches, each tied to the picture she actually touched. A refused or old one is never sent again. */
  send = (...events: NativeEvent[]) => {
    if (!events.length || !this.sendable()) return
    if (this.queued >= 8) {
      this.generation++
      this.fail(this.stamp(), this.env.words.busy)
      return
    }
    if (events.some((e) => e.t === 'text' && e.text.length > 4000)) return this.fail(this.stamp(), this.env.words.long)
    const frameId = this.feed.frame!.frameId
    // A scroll or a text that arrives while the batch before it has not gone out yet joins that batch: a trackpad
    // sends sixty wheel events a second, and one request each would fill the queue (and the Mac's receipts).
    const open = this.pending
    if (open && !open.sent && open.frameId === frameId && events.length === 1 && joins(open.events, events[0]!)) return
    const token = this.stamp()
    const requestId = this.env.newId()
    const generation = this.generation
    const batch = { frameId, events: events.slice(0, 24), sent: false }
    this.pending = batch
    this.queued++
    this.serial = this.serial
      .then(async () => {
        batch.sent = true
        if (this.pending === batch) this.pending = undefined
        if (generation !== this.generation || !this.sendable()) return
        try {
          await this.env.client.post(`${this.path}/input`, { requestId, frameId, events: batch.events })
        } catch {
          if (this.started && this.valid(token)) {
            this.generation++
            this.fail(token, this.env.words.failed)
          }
        }
      })
      .finally(() => {
        this.queued--
      })
  }
}

/** Adds `event` to a batch that has not gone out when it is the same kind as the batch's last one (scrolls sum, texts join). */
function joins(batch: NativeEvent[], event: NativeEvent): boolean {
  const last = batch[batch.length - 1]
  if (!last) return false
  // The Mac takes at most 2000 either way in one scroll (services/native-live.ts nativeInput).
  if (last.t === 'scroll' && event.t === 'scroll' && Math.abs(last.dx + event.dx) <= 2000 && Math.abs(last.dy + event.dy) <= 2000) {
    batch[batch.length - 1] = { t: 'scroll', dx: last.dx + event.dx, dy: last.dy + event.dy, ...(event.x !== undefined ? { x: event.x, y: event.y } : {}) }
    return true
  }
  if (last.t === 'text' && event.t === 'text' && last.text.length + event.text.length <= 4000) {
    batch[batch.length - 1] = { t: 'text', text: last.text + event.text }
    return true
  }
  return false
}

/**
 * «Listo, sigue» for the Mac when no live view is open. The agent's `mac_handoff` waits on the Mac's own lease; an
 * app can only end it by holding that lease first, so: give it back if this app already holds it, else take it and
 * give it back. Nothing is claimed that did not happen: any refusal (no window, a locked screen, another chat
 * holding the Mac) comes out as the server's sentence.
 */
export async function returnMac(client: Pick<NativeClient, 'get' | 'post'>, sessionKey: string): Promise<ComputerStatus> {
  const path = `/api/computer/${encodeURIComponent(sessionKey)}`
  const status = await client.get<ComputerStatus>(path)
  if (!ownsControl(status)) {
    const taken = await takeMac(client, path)
    if (!ownsControl(taken)) throw new Error('')
  }
  return client.post<ComputerStatus>(`${path}/return`)
}
