/*
 * The folders Faro opened from, checked right before main launches a helper from them (macctl, the Faro Validation
 * app, the lock installer copied out of Resources). The watch in main.ts looks every few seconds, and a bundle
 * swapped by renames between two looks would otherwise start someone else's helper with Faro's permissions: so each
 * launch asks first, and a swap is refused the way the watch refuses it (files.changedNow). The server does the same
 * before the helpers it launches (shared/app-place.ts); the tailnet node and Touch ID helper already ask (main.ts).
 *
 * No Electron here: main.ts wires it, the desktop tests drive it.
 */

let same: () => boolean = () => true
let swapped: () => void = () => undefined

/** main.ts: `isSame` is the recorded-place check (integrity.ts, recordPlace); `onSwapped` makes the same refusal as the watch. */
export function watchPlaceForLaunches(isSame: () => boolean, onSwapped: () => void) {
  same = isSame
  swapped = onSwapped
}

/** Whether a helper may be launched from the bundle now; when it may not, Faro refuses its files (once, through the watch). */
export function placeIntact(): boolean {
  let ok: boolean
  try {
    ok = same()
  } catch {
    // It could not be looked at: nothing is launched, and no file is refused for it.
    return false
  }
  if (!ok) {
    try {
      swapped()
    } catch {}
  }
  return ok
}
