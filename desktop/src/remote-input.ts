/*
 * The person drives an agent's browser window from the live view in the conversation (iPhone or Mac): her taps
 * and keys arrive from the server (server/src/services/remote-input.ts checked them once; they are checked again
 * here) and become real input on that window (agent-browser.ts, webContents.sendInputEvent / insertText). Pure: no
 * Electron here, so the mapping is tested in plain Node (test/remote-input.test.ts).
 *
 * Coordinates are fractions of the page's viewport (0–1); the window's current content size turns them into the
 * DIPs sendInputEvent wants. A pan arrives as how far the finger moved, in the page's CSS pixels; Chromium's wheel
 * deltas have the same sign (a finger moving up scrolls the page down).
 */

export const KEYS = ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'] as const
export type RemoteKey = (typeof KEYS)[number]

export type RemoteInput =
  | { t: 'tap'; x: number; y: number; n?: 2 }
  | { t: 'context'; x: number; y: number }
  | { t: 'down' | 'move' | 'up'; x: number; y: number }
  | { t: 'cancel' }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: RemoteKey; shift?: true; meta?: true }
  | { t: 'nav'; action: 'back' | 'forward' | 'reload' }

type Modifier = 'shift' | 'meta' | 'leftButtonDown'
/** The shapes of Electron's InputEvent this file produces (structurally what webContents.sendInputEvent takes). */
export type WindowInput =
  | { type: 'mouseMove' | 'mouseDown' | 'mouseUp'; x: number; y: number; button?: 'left' | 'right'; clickCount?: number; modifiers?: Modifier[] }
  | { type: 'mouseWheel'; x: number; y: number; deltaX: number; deltaY: number; canScroll: true; hasPreciseScrollingDeltas: true }
  | { type: 'keyDown' | 'keyUp' | 'char'; keyCode: string; modifiers?: Modifier[] }

export const LIMITS = { events: 32, text: 4000, perSecond: 60, burst: 120 }

const frac = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined)
const delta = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-4000, Math.min(4000, Math.round(v))) : 0)

export function sanitizeInput(raw: unknown): RemoteInput[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteInput[] = []
  for (const e of raw.slice(0, LIMITS.events)) {
    if (!e || typeof e !== 'object') continue
    const o = e as Record<string, unknown>
    const x = frac(o.x)
    const y = frac(o.y)
    const at = x !== undefined && y !== undefined
    if (o.t === 'cancel') out.push({ t: 'cancel' })
    else if (o.t === 'tap' && at) out.push(o.n === 2 ? { t: 'tap', x, y, n: 2 } : { t: 'tap', x, y })
    else if ((o.t === 'context' || o.t === 'down' || o.t === 'move' || o.t === 'up') && at) out.push({ t: o.t, x, y })
    else if (o.t === 'wheel' && at) out.push({ t: 'wheel', x, y, dx: delta(o.dx), dy: delta(o.dy) })
    else if (o.t === 'text' && typeof o.text === 'string') {
      const text = o.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
      if (text && text.length <= LIMITS.text) out.push({ t: 'text', text })
    } else if (o.t === 'key' && (KEYS as readonly string[]).includes(String(o.key))) out.push({ t: 'key', key: o.key as RemoteKey, ...(o.shift === true ? { shift: true as const } : {}), ...(o.meta === true ? { meta: true as const } : {}) })
    else if (o.t === 'nav' && (o.action === 'back' || o.action === 'forward' || o.action === 'reload')) out.push({ t: 'nav', action: o.action })
  }
  return out
}

/** A fraction of the viewport → the window's DIPs (inside it, never on its edge). */
export function toPoint(x: number, y: number, view: { width: number; height: number }) {
  return { x: Math.min(view.width - 1, Math.max(0, Math.round(x * view.width))), y: Math.min(view.height - 1, Math.max(0, Math.round(y * view.height))) }
}

/** Electron's key codes for the keys a phone keyboard has (or the live view's Tab). */
const KEY_CODE: Record<RemoteKey, string> = {
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Tab: 'Tab',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Space: 'Space',
}

export function keyEvents(key: RemoteKey, shift = false, meta = false): WindowInput[] {
  const keyCode = KEY_CODE[key]
  const modifiers: Modifier[] = [...(shift ? (['shift'] as const) : []), ...(meta ? (['meta'] as const) : [])]
  const mods = modifiers.length ? { modifiers } : {}
  const out: WindowInput[] = [{ type: 'keyDown', keyCode, ...mods }]
  // Enter and Space also type their character (a form submits, a button presses), as a real keyboard does.
  if (!meta && key === 'Enter') out.push({ type: 'char', keyCode: '\r', ...mods })
  if (!meta && key === 'Space') out.push({ type: 'char', keyCode: ' ', ...mods })
  out.push({ type: 'keyUp', keyCode, ...mods })
  return out
}

/**
 * One gesture → the window's input. `drag` remembers a press-and-drag in progress (down … up), so its moves carry
 * the pressed button. Text, keys and navigation are not pointer input: `null` (agent-browser.ts handles them).
 */
export function pointerEvents(ev: RemoteInput, view: { width: number; height: number }, drag: { on: boolean }): WindowInput[] | null {
  switch (ev.t) {
    case 'tap': {
      const p = toPoint(ev.x, ev.y, view)
      const out: WindowInput[] = [{ type: 'mouseMove', ...p }]
      for (let i = 1; i <= (ev.n === 2 ? 2 : 1); i++) out.push({ type: 'mouseDown', ...p, button: 'left', clickCount: i }, { type: 'mouseUp', ...p, button: 'left', clickCount: i })
      return out
    }
    case 'context': {
      const p = toPoint(ev.x, ev.y, view)
      return [{ type: 'mouseMove', ...p }, { type: 'mouseDown', ...p, button: 'right', clickCount: 1 }, { type: 'mouseUp', ...p, button: 'right', clickCount: 1 }]
    }
    case 'down': {
      const p = toPoint(ev.x, ev.y, view)
      drag.on = true
      return [{ type: 'mouseMove', ...p }, { type: 'mouseDown', ...p, button: 'left', clickCount: 1 }]
    }
    case 'move': {
      const p = toPoint(ev.x, ev.y, view)
      return [drag.on ? { type: 'mouseMove', ...p, button: 'left', modifiers: ['leftButtonDown'] } : { type: 'mouseMove', ...p }]
    }
    case 'up': {
      const p = toPoint(ev.x, ev.y, view)
      const was = drag.on
      drag.on = false
      return was ? [{ type: 'mouseUp', ...p, button: 'left', clickCount: 1 }] : []
    }
    case 'wheel': {
      const p = toPoint(ev.x, ev.y, view)
      if (!ev.dx && !ev.dy) return []
      return [{ type: 'mouseWheel', ...p, deltaX: ev.dx, deltaY: ev.dy, canScroll: true, hasPreciseScrollingDeltas: true }]
    }
    default:
      return null
  }
}

/**
 * The phone's page size while it drives, within sane bounds; null: the window's own size. The floor is low on
 * purpose: on a phone the stage is whatever is free between the tools row and the composer (about 370 points on an
 * iPhone), and a taller page than that is drawn with bars at its sides.
 */
export function clampViewport(width: unknown, height: unknown): { width: number; height: number } | null {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { width: Math.round(Math.min(1280, Math.max(320, w))), height: Math.round(Math.min(1600, Math.max(240, h))) }
}

export class Bucket {
  private tokens: number
  private at = Date.now()
  private perSecond: number
  private burst: number
  constructor(perSecond = LIMITS.perSecond, burst = LIMITS.burst) {
    this.perSecond = perSecond
    this.burst = burst
    this.tokens = burst
  }
  take(n = 1): boolean {
    const now = Date.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond)
    this.at = now
    if (this.tokens < n) return false
    this.tokens -= n
    return true
  }
}

/*
 * Page scripts for the live view. They run while she holds the window, never for the agent, and return nothing of
 * what she typed: only whether the focused element is a text field and of which kind (so the phone's keyboard
 * offers passwords, the SMS code, an email layout), and where the text fields are.
 */

/** The deepest focused element in a frame, through open shadow roots. */
const ACTIVE = `let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;`
const NOT_TEXT = `['checkbox','radio','button','submit','reset','image','file','range','color','hidden']`

/** Whether the focused element takes text, and what kind; `tag` also marks it as written by her (see OUTLINE). */
export const focusProbe = (tag: boolean) => `(() => { ${ACTIVE}
  if (!el || el === document.body || el === document.documentElement || el.tagName === 'IFRAME') return { editable: false };
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  const editable = el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !${NOT_TEXT}.includes(type));
  if (!editable) return { editable: false };
  if (${tag}) { el.setAttribute('data-faro-person', '1'); el.removeAttribute('data-faro-given'); }
  const hint = ((el.getAttribute('autocomplete') || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
  const im = (el.getAttribute('inputmode') || '').toLowerCase();
  const kind = type === 'password' ? 'password' : /one-time-code|otp|\\bcode\\b|codigo|código/.test(hint) ? 'otp' : type === 'email' || im === 'email' ? 'email' : type === 'tel' || im === 'tel' ? 'tel' : type === 'number' || im === 'numeric' || im === 'decimal' ? 'number' : type === 'url' || im === 'url' ? 'url' : type === 'search' || im === 'search' ? 'search' : 'text';
  return { editable: true, kind } })()`

/** Where the visible text fields are, as fractions of the viewport (the phone raises its keyboard on a tap there). */
export const EDIT_RECTS = `(() => { const W = innerWidth, H = innerHeight, out = [];
  for (const el of document.querySelectorAll('input,textarea,[contenteditable=""],[contenteditable="true"],[role=textbox],[role=searchbox]')) {
    if (el.tagName === 'INPUT' && ${NOT_TEXT}.includes((el.getAttribute('type') || 'text').toLowerCase())) continue;
    const r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0 || r.top >= H || r.left >= W) continue;
    out.push([r.left / W, r.top / H, r.width / W, r.height / H]); if (out.length >= 40) break }
  return out })()`

/**
 * Is the page's focus in something that takes text (a field, a text area, an editable region; through shadow roots)?
 * `insertText` is only for that: with nothing to write into, Chromium's renderer can crash on it (seen on a plain
 * article page: the whole page gone, a dead picture).
 */
export const takesText = (mark: boolean) => `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return false;
  const takes = el.isContentEditable || (el.tagName === 'TEXTAREA' ? !el.disabled && !el.readOnly : el.tagName === 'INPUT' && !el.disabled && !el.readOnly && !${NOT_TEXT}.includes((el.getAttribute('type') || 'text').toLowerCase()));
  // The field her text is about to reach is marked as hers now, not the one the focus is on a moment later (a Tab, a box that moves on when full).
  if (takes && ${mark}) { el.setAttribute('data-faro-person', '1'); el.removeAttribute('data-faro-given'); }
  return !!takes;
})()`
export const TAKES_TEXT = takesText(false)

/** What she types with no field in focus, as a keyboard would send it: one key at a time (a space scrolls, «/» finds). */
export const LOOSE_TEXT_MAX = 64
export function looseKeys(text: string): WindowInput[] {
  const out: WindowInput[] = []
  for (const ch of [...text].slice(0, LOOSE_TEXT_MAX)) {
    if (ch === '\n' || ch === '\r') continue
    out.push({ type: 'keyDown', keyCode: ch }, { type: 'char', keyCode: ch }, { type: 'keyUp', keyCode: ch })
  }
  return out
}

