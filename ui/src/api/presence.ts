import { ENDPOINTS } from './asks'
import { api, hasClient } from './store'
import { mobileLayout, platform } from './platform'

/*
 * Presence (docs/proactividad-v2.md §1): a heartbeat each time the person brings Faro to the front, and at most
 * every 5 minutes while she uses it. From these the server learns when she wakes and sleeps, and knows when to
 * hand her what waited overnight. Nothing about what she does: only that this device is in use now.
 */

const EVERY_MS = 5 * 60_000
const device = platform === 'desktop' ? 'mac' : platform === 'mobile' ? 'iphone' : mobileLayout ? 'iphone-web' : 'web'

let last = 0
let sending = false

/**
 * Sends one heartbeat unless one went less than `min` ago. `foreground`: Faro just came to the front; `active`: she
 * is using it. (The server also ignores beats under 4 min apart from the same device.)
 */
export function beat(reason: 'foreground' | 'active', min = EVERY_MS) {
  if (!hasClient() || sending || Date.now() - last < min) return
  sending = true
  const at = new Date().toISOString()
  // → { ok, quiet, wake }. `wake`: this beat was her waking up; what waited all night arrives as its own notice.
  void api()
    .post<{ ok: boolean; quiet: boolean; wake: boolean }>(ENDPOINTS.presence, { device, at, reason })
    .then(() => {
      last = Date.now()
    })
    // An older server has no presence: try again only after the usual wait.
    .catch(() => {
      last = Date.now()
    })
    .finally(() => {
      sending = false
    })
}

const visible = () => typeof document !== 'undefined' && document.visibilityState === 'visible'

/**
 * Starts listening; returns the stop. Coming to the front always beats (a short guard against double events);
 * using the app (a tap, a key, a scroll) beats once the 5 minutes have passed.
 */
export function startPresence(): () => void {
  const front = () => visible() && beat('foreground', 10_000)
  const use = () => visible() && beat('active')
  const onVisible = () => document.visibilityState === 'visible' && front()
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', front)
  window.addEventListener('pointerdown', use, { passive: true, capture: true })
  window.addEventListener('keydown', use, { capture: true })
  window.addEventListener('wheel', use, { passive: true, capture: true })
  const cleanups: (() => void)[] = [
    () => document.removeEventListener('visibilitychange', onVisible),
    () => window.removeEventListener('focus', front),
    () => window.removeEventListener('pointerdown', use, { capture: true }),
    () => window.removeEventListener('keydown', use, { capture: true }),
    () => window.removeEventListener('wheel', use, { capture: true }),
  ]
  if (platform === 'mobile') {
    // iOS: the web view's visibility is not always told; the app's state is.
    let alive = true
    void import('@capacitor/app')
      .then(async ({ App }) => {
        const h = await App.addListener('appStateChange', ({ isActive }) => isActive && beat('foreground', 10_000))
        if (alive) cleanups.push(() => void h.remove())
        else void h.remove()
      })
      .catch(() => undefined)
    cleanups.push(() => {
      alive = false
    })
  }
  // The socket connects a moment after launch: the first beat waits for it.
  const first = window.setTimeout(front, 2500)
  cleanups.push(() => clearTimeout(first))
  return () => cleanups.forEach((c) => c())
}

/** The socket (re)connected while the app is in front: that is coming back too. */
export function onPresenceReady() {
  if (visible()) beat('foreground', 10_000)
}
