/*
 * Pop-ups in the agents' browser, the part that needs no Electron (agent-browser.ts uses it; test/agent-popup.test.ts
 * proves it): what happens when a page asks for another window.
 *
 * «Sign in with Google / Apple / PayPal…» opens the provider in a pop-up and waits for it through `window.opener`
 * (a message, the opener watching `popup.closed`, the provider sending the opener on). Loading that address in the
 * conversation's own window instead destroys the page that was waiting, so the sign-in can never finish. Such a
 * window is therefore a real one, as hidden as the first: while it is open it is what the conversation shows and
 * what input goes to, and when it closes the page that opened it is in front again.
 */

/**
 * How many windows Chromium may be let make for one conversation's pages in a minute: a person's retries fit, a
 * script's loop does not. Every window counts, also one that turns out to have no opener and is thrown away at once.
 */
export const POPUPS_A_MINUTE = 8

/**
 * How many times a minute a page may send its own window elsewhere by asking for a new tab (a link with
 * target="_blank", `noopener`): more than anyone clicks, far fewer than a loop asks for.
 */
export const NEW_TABS_A_MINUTE = 30

/**
 * 'popup': a window of its own, in front of the page that asked. 'same': the address loads in the window that asked,
 * replacing its page, and no window is made. 'deny': nothing opens.
 */
export type Opening = 'popup' | 'same' | 'deny'

export interface OpeningRequest {
  /** The address asked for; an empty pop-up (to be sent somewhere by its opener) is `about:blank`. */
  url: string
  /** `window.open`'s third argument as the page wrote it; empty for a link. */
  features: string
  /** How a browser would open it, as Chromium says: 'foreground-tab' (a link, `window.open(url)`), 'new-window' (with features), 'background-tab' (a ⌘-click)… */
  disposition: string
  /** The window is asked for by name (`window.open(url, 'login')`, target="login"); `_blank` is no name. */
  named: boolean
  /** The window that asks is itself the pop-up in front. */
  fromPopup: boolean
  /** She is solving a human verification in this window: its geometry and document are held for her. */
  frozen: boolean
  /** A collaboration's lease lets the agent go there (always true without one, or while she drives). */
  allowed: boolean
  /** Windows Chromium was let make for this conversation in the last minute. */
  recent: number
  /** Times in the last minute a page of this conversation sent its own window elsewhere this way ('same'). */
  tabs: number
}

/**
 * The request says itself that the new page gets no `window.opener`: `noopener` or `noreferrer` among the features
 * (read as the HTML standard reads a boolean feature: alone, `yes`, `true` or a number other than 0), or a ⌘-click,
 * which no script can ask for. A plain `<a target="_blank">` keeps none either, but looks exactly like
 * `window.open(url)` here; that one is known only once its window exists (agent-browser.ts adopt).
 */
export function noOpener(r: Pick<OpeningRequest, 'features' | 'disposition'>): boolean {
  if (r.disposition === 'background-tab') return true
  for (const feature of r.features.toLowerCase().replace(/\s*=\s*/g, '=').split(/[,\s]+/)) {
    const [name, value = ''] = feature.split('=')
    if ((name === 'noopener' || name === 'noreferrer') && (value === '' || value === 'yes' || value === 'true' || (Number.parseInt(value, 10) || 0) !== 0)) return true
  }
  return false
}

export function opening(r: OpeningRequest): Opening {
  const web = /^https?:\/\//i.test(r.url)
  // Only web pages, or the empty window a page opens first and then sends to one.
  if (!web && r.url !== 'about:blank') return 'deny'
  if (!r.allowed) return 'deny'
  // The window that asked goes there itself, as it did before pop-ups existed: to a web page only, and not without end.
  const same: Opening = web && r.tabs < NEW_TABS_A_MINUTE ? 'same' : 'deny'
  // During a verification nothing new comes in front, and the window is not sent elsewhere either (the widget's
  // «Privacy» link would replace the challenge she is solving): a pop-up holding the challenge included.
  if (r.frozen) return 'deny'
  // One pop-up deep: what a pop-up opens replaces its own page.
  if (r.fromPopup) return same
  // No opener to keep: a tab of its own in a browser, which here is the window that asked. No window is made for it.
  if (noOpener(r)) return same
  // Past the allowance no window is made. What has the shape of a plain link (no name, no features) still goes
  // where it points: links that open a new tab must keep working for an agent that follows many of them.
  if (r.recent >= POPUPS_A_MINUTE) return r.disposition === 'foreground-tab' && !r.named && !r.features.trim() ? same : 'deny'
  return 'popup'
}
