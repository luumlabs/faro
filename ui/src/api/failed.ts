import { t, type Key } from '../i18n/index.ts'

/*
 * What she reads when a request did not get through. The server's own sentence (an ApiError) and the app's own
 * (a refused choice, a vault review to repeat) are already in her language and are shown as they are. What the browser
 * says of a request that never arrived («Load failed», «Failed to fetch», «signal is aborted without reason», a
 * TypeError's «Cannot read…») is not a sentence for her: the screen says its own instead.
 */

/** Whether the error was made by the browser or the engine, not written for her. */
export function fromBrowser(e: unknown): boolean {
  if (e instanceof TypeError || (typeof DOMException !== 'undefined' && e instanceof DOMException)) return true
  const name = (e as { name?: unknown } | null)?.name
  return name === 'AbortError' || name === 'TimeoutError' || name === 'NetworkError'
}

/** The error's own words when they are written for her, else the screen's sentence `fallback`. */
export function ownWords(e: unknown, fallback: Key): string {
  return e instanceof Error && e.message && !fromBrowser(e) ? e.message : t(fallback)
}
