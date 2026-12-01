/*
 * The iPhone's keyboard as one value the page rides (docs/equipo-interfaz/plan.md §3, «La pluma viaja con el teclado»).
 *
 * The web view no longer shrinks when the keyboard comes up (Keyboard.resize = 'none', mobile/capacitor.config.ts):
 * shrinking it happened in one frame, 0.2 s after the keyboard had landed, and moved the whole page twice per send.
 * Instead the native shell (FaroBridgeViewController, AppDelegate.swift) tells the page how much of it the keyboard
 * will cover, and on which curve, the moment iOS decides it:
 *
 *   window.dispatchEvent(new CustomEvent('faro:keyboard', { detail: { h, d, curve } }))
 *
 * and this module keeps three values on :root for the stylesheets — `--kb` (px covered), `--kb-dur` (ms) and
 * `--kb-ease` (the keyboard's own curve) — plus `html.keyboard-open`.
 *
 * The chat rides the keyboard without being laid out while it moves (`rideChats`): the thread's content and the
 * composer slide with `translate` on the keyboard's curve — the compositor's work, every frame of it — and the room
 * is given to the keyboard by layout once, when it has landed (`--kb-pad`, `html.kb-landed`), with the thread's
 * scroll moved by the same amount so nothing is seen to jump. (Animating the chat's padding instead laid the whole
 * conversation out sixty times a second: it rose in jerks.)
 * Capacitor's own keyboard events are only the fallback, for a shell that never sent the native one.
 *
 * Kept free of static imports (and of the DOM at load) so the pure math below is testable in Node.
 */

/** UIKit's keyboard curve (UIView.AnimationCurve raw 7), as CSS. Tuned on the device. */
export const KEYBOARD_EASE = 'cubic-bezier(.38,.7,.125,1)'
/** The duration iOS gives its keyboard when nothing says otherwise. */
export const KEYBOARD_MS = 250
export interface KeyboardMove {
  /** Points of the page the keyboard covers now (0: down). */
  h: number
  /** What it covered before this move. */
  prev: number
  /** How long the keyboard takes to get there. */
  ms: number
}

/** A UIView.AnimationCurve raw value → the CSS timing function that draws it. */
export function easeFor(curve: number | undefined): string {
  switch (curve) {
    case 0:
      return 'ease-in-out'
    case 1:
      return 'ease-in'
    case 2:
      return 'ease-out'
    case 3:
      // Linear, as a curve.
      return 'cubic-bezier(0, 0, 1, 1)'
    default:
      // 7, the keyboard's private spring, and anything unknown.
      return KEYBOARD_EASE
  }
}

/**
 * How far a pane must scroll (px; positive brings what is below up) so a focused field at `top`…`bottom` sits in
 * the room left between `roof` and `floor`: 0 when it is already there. One under the floor comes up just enough
 * (never past the roof with its own top: a tall field shows its first lines). One above the roof — the spot she
 * tapped on a live page, when the conversation had moved on — comes down to the middle of the room.
 */
export function revealBy(box: { top: number; bottom: number }, roof: number, floor: number): number {
  if (box.bottom > floor) return Math.min(box.bottom - floor, Math.max(0, box.top - roof))
  if (box.top < roof) return Math.min(0, box.top - (roof + floor) / 2)
  return 0
}

/** The composer's padding under itself once the keyboard is up (styles/chat.css `html.kb-landed .composer-wrap`). */
export const COMPOSER_OPEN_PAD = 8

/**
 * How far the chat (its thread's content and its composer) stands above its resting place for a keyboard covering
 * `kb`: the keyboard's height less the room the composer gives back under itself (`rest`: its resting padding, the
 * home indicator's room included).
 */
export function chatLift(kb: number, rest: number): number {
  return kb > 0 ? Math.max(0, kb - Math.max(0, rest - COMPOSER_OPEN_PAD)) : 0
}

/**
 * One keyboard move for the chat, from what layout already gives (`laid`) to where it must stand (`want`), both as
 * lifts. Rising: slide by the difference, lay out when it lands. Falling: lay out first, slid up by the difference so
 * nothing moves, then slide down. `scroll` is what the thread's scrollTop gains at the moment layout changes.
 */
export function ridePlan(laid: number, want: number): { first: 'slide' | 'layout'; slide: number; scroll: number } {
  return want >= laid ? { first: 'slide', slide: want - laid, scroll: want - laid } : { first: 'layout', slide: laid - want, scroll: want - laid }
}

/** The native event's detail, read defensively (a number of points, a duration in seconds, a UIKit curve). */
export function readDetail(detail: unknown): { h: number; ms: number; ease: string } | null {
  if (!detail || typeof detail !== 'object') return null
  const d = detail as { h?: unknown; d?: unknown; curve?: unknown }
  const h = Number(d.h)
  if (!Number.isFinite(h)) return null
  const seconds = Number(d.d)
  return { h: Math.max(0, Math.round(h)), ms: Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : KEYBOARD_MS, ease: easeFor(typeof d.curve === 'number' ? d.curve : Number(d.curve)) }
}

// ── The live value ────────────────────────────────────────────────────────────────────────────────────────────

let height = 0
let started = false
/** Once the native shell has spoken, Capacitor's late events are ignored. */
let native = false
const listeners = new Set<(k: KeyboardMove) => void>()

/** Points of the screen the keyboard covers right now (0 when it is down, and on the Mac). */
export function keyboardHeight(): number {
  return height
}

/**
 * Called on every keyboard move, in the same task that sets `--kb` (so a scroller can add the keyboard's delta to its
 * scrollTop in the same frame the lift starts). Returns the unsubscribe.
 */
export function onKeyboard(cb: (k: KeyboardMove) => void): () => void {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}

let revealTimer = 0

function move(h: number, ms: number, ease: string) {
  if (h === height) return
  const prev = height
  height = h
  const root = document.documentElement
  // Duration and curve first: a transition takes the timing of the style it lands in.
  root.style.setProperty('--kb-dur', `${ms}ms`)
  root.style.setProperty('--kb-ease', ease)
  root.style.setProperty('--kb', `${h}px`)
  root.classList.toggle('keyboard-open', h > 0)
  rideChats(h, ms)
  for (const cb of [...listeners]) {
    try {
      cb({ h, prev, ms })
    } catch (e) {
      console.error(e)
    }
  }
  // A field the keyboard now covers (in a sheet, Ajustes, the pairing code) comes into view once it has landed.
  window.clearTimeout(revealTimer)
  if (h > prev) revealTimer = window.setTimeout(() => reveal(document.activeElement), ms + 16)
}

// ── The chat rides the keyboard ──

/** The lift the chat's layout gives right now (0 until the keyboard has landed; back to 0 before it falls). */
let laid = 0
/** The composer's resting padding, read while the keyboard is down. */
let rest = NaN
let landing = 0

/** Layout takes over: the room is the keyboard's, nothing is slid, and the threads keep what they were showing. */
function settle(h: number, lift: number, slide: number, scroll: number) {
  const root = document.documentElement
  root.style.setProperty('--kb-shift-dur', '0ms')
  root.style.setProperty('--kb-shift', `${slide}px`)
  root.style.setProperty('--kb-pad', `${h}px`)
  root.classList.toggle('kb-landed', h > 0)
  laid = lift
  if (scroll) for (const thread of document.querySelectorAll<HTMLElement>('.chat .thread')) thread.scrollTop += scroll
}

function rideChats(h: number, ms: number) {
  const root = document.documentElement
  window.clearTimeout(landing)
  if (!root.classList.contains('kb-landed')) {
    const wrap = document.querySelector<HTMLElement>('.chat .composer-wrap')
    const pad = wrap ? parseFloat(getComputedStyle(wrap).paddingBottom) : NaN
    if (Number.isFinite(pad)) rest = pad
  }
  const want = chatLift(h, Number.isFinite(rest) ? rest : COMPOSER_OPEN_PAD)
  const plan = ridePlan(laid, want)
  if (plan.first === 'slide') {
    root.style.setProperty('--kb-shift-dur', `${ms}ms`)
    root.style.setProperty('--kb-shift', `${plan.slide}px`)
    landing = window.setTimeout(() => settle(h, want, 0, plan.scroll), ms + 34)
  } else {
    settle(h, want, plan.slide, plan.scroll)
    // The slid place must be the one the transition starts from: styles are computed before the timing is set.
    void root.offsetHeight
    root.style.setProperty('--kb-shift-dur', `${ms}ms`)
    root.style.setProperty('--kb-shift', '0px')
  }
}

/** The nearest ancestor that scrolls vertically. */
function scroller(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY
    if ((y === 'auto' || y === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

/**
 * Brings a focused field into the room the keyboard leaves by scrolling its own pane (never the document, which
 * never scrolls). The composer is left alone: it rides the keyboard by itself.
 */
function reveal(el: Element | null) {
  if (!height || !(el instanceof HTMLElement) || !el.matches('input, textarea, select, [contenteditable="true"]')) return
  if (el.closest('.composer')) return
  const pane = scroller(el)
  if (!pane) return
  const box = el.getBoundingClientRect()
  const frame = pane.getBoundingClientRect()
  // The room ends at the keyboard, or sooner where something rides it over the pane's foot (the chat's composer:
  // the thread ends above it).
  const floor = Math.min(window.innerHeight - height, frame.bottom) - 16
  // …and begins under the pane's bar, or under what a live page keeps stuck over itself (its site and tools).
  const head = el.closest('.live')?.querySelector('.live-head.stuck')?.getBoundingClientRect()
  const by = revealBy(box, Math.max(frame.top + 60, head ? head.bottom + 12 : 0), floor)
  if (by) pane.scrollBy({ top: by, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
}

/**
 * The field that has the focus moved (chat/Live.tsx: the hidden field of a live page goes where she taps): with the
 * keyboard already up no focus event says so, so the view asks.
 */
export function revealFocused() {
  if (height) window.setTimeout(() => reveal(document.activeElement), 0)
}

/**
 * Starts listening (main.tsx, on the iPhone and in `?mobile`). `simulate`: the development keyboard (`?mobile&kb`), so
 * the lift can be checked frame by frame in a browser.
 */
export function startKeyboard(o: { native: boolean; simulate?: boolean }) {
  if (started) return
  started = true
  window.addEventListener('faro:keyboard', (e) => {
    native = true
    const k = readDetail((e as CustomEvent).detail)
    if (k) move(k.h, k.ms, k.ease)
  })
  // Another field while the keyboard is already up (Tab to the next one, a tap in another field of the sheet).
  document.addEventListener('focusin', (e) => {
    if (height) window.setTimeout(() => reveal(e.target as Element), 0)
  })
  if (o.native) {
    void import('@capacitor/keyboard')
      .then(({ Keyboard }) => {
        void Keyboard.addListener('keyboardWillShow', (info) => !native && move(Math.max(0, Math.round(info.keyboardHeight)), KEYBOARD_MS, KEYBOARD_EASE))
        void Keyboard.addListener('keyboardWillHide', () => !native && move(0, KEYBOARD_MS, KEYBOARD_EASE))
      })
      .catch(() => undefined)
  }
  if (o.simulate) simulateKeyboard()
}

/**
 * Development only (`?mobile&kb`): focusing a field sends the event an iPhone 15/16 would (336 pt at 390 wide, 346 at
 * 430, 0.25 s on the keyboard's curve), blurring it sends 0, and a translucent block rises on the same curve where the
 * keyboard would be.
 */
function simulateKeyboard() {
  const typing = (el: EventTarget | null) =>
    el instanceof HTMLElement && (el.matches('textarea, select, [contenteditable="true"]') || (el instanceof HTMLInputElement && !/^(checkbox|radio|button|submit|reset|range|color|file|image|hidden)$/.test(el.type))) && !(el as HTMLInputElement).readOnly
  const send = (h: number) => window.dispatchEvent(new CustomEvent('faro:keyboard', { detail: { h, d: KEYBOARD_MS / 1000, curve: 7 } }))
  const block = document.createElement('div')
  block.className = 'dev-keyboard'
  block.setAttribute('aria-hidden', 'true')
  Object.assign(block.style, {
    position: 'fixed',
    left: '0',
    right: '0',
    bottom: '0',
    zIndex: '9998',
    height: '0px',
    pointerEvents: 'none',
    background: 'color-mix(in srgb, #8a8f99 42%, transparent)',
    backdropFilter: 'blur(18px) saturate(160%)',
    webkitBackdropFilter: 'blur(18px) saturate(160%)',
    borderTop: '0.5px solid rgb(0 0 0 / .18)',
    transform: 'translateY(100%)',
    transition: `transform ${KEYBOARD_MS}ms ${KEYBOARD_EASE}`,
  } as Partial<CSSStyleDeclaration>)
  document.body.appendChild(block)
  onKeyboard(({ h }) => {
    if (h) block.style.height = `${h}px`
    block.style.transform = h ? 'translateY(0)' : 'translateY(100%)'
  })
  document.addEventListener('focusin', (e) => {
    if (typing(e.target)) send(window.innerWidth >= 420 ? 346 : 336)
  })
  document.addEventListener('focusout', (e) => {
    // Moving to another field keeps it up, as on the phone.
    if (typing(e.target) && !typing(e.relatedTarget)) window.setTimeout(() => !typing(document.activeElement) && send(0), 0)
  })
}
