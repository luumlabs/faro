/** Steps about the Mac that show no window: they neither open its picture nor take Faro away from one. */
const NO_WINDOW = new Set(['mac_apps', 'mac_permissions', 'mac_health'])

/**
 * Where Faro is working right now, if it can be looked at: its browser, or an app of the Mac. It is the surface of
 * the turn's last step, while that step is under way (or waits on her) or nothing has come after it. Once Faro goes
 * on to another tool, or to writing its answer (`answering`), it is using neither: an older surface is never brought
 * back, nor one whose step was cancelled.
 */
export function turnSurface(rows: readonly { step: { name: string }; state: string }[], answering = false): 'browser' | 'computer' | undefined {
  const last = rows.findLast((r) => !NO_WINDOW.has(r.step.name))
  if (!last || last.state === 'stopped' || last.state === 'declined') return undefined
  const surface = last.step.name.startsWith('browser_') ? 'browser' : last.step.name.startsWith('mac_') ? 'computer' : undefined
  // A step still under way after it (listing the apps) is still Faro at that window, not yet at its answer.
  const busy = rows.some((r) => r.state === 'running' || r.state === 'waiting')
  return surface && (busy || !answering) ? surface : undefined
}

/**
 * `loading`: the page has not drawn yet (or one picture could not be made): the last good picture stays.
 * `withheld`: no picture is sent and a line says why: Faro is driving a page it filled her card into (`card_data`),
 * or Faro refused the page and its window has nothing else to show (`private_page`).
 * `unavailable`: there is no window to picture; with `page_closed`, because its own page closed it.
 */
export interface BrowserStream { state: 'opening' | 'ready' | 'loading' | 'withheld' | 'unavailable' | 'error' | 'private'; code?: string }
export const STREAM_STATES: ReadonlySet<string> = new Set(['opening', 'ready', 'loading', 'withheld', 'unavailable', 'error', 'private'])
/** Faro itself refused the page (an address inside her Mac or her network): there is nothing to see, or to take. */
export function refusedPage(stream: BrowserStream | undefined): boolean {
  return stream?.state === 'withheld' && stream.code === 'private_page'
}
/** The page closed its own window: there is nothing to see until Faro opens it again, and that is said as it is. */
export function closedByPage(stream: BrowserStream | undefined): boolean {
  return stream?.state === 'unavailable' && stream.code === 'page_closed'
}
/** The stream states that leave the picture she has where it is. */
export const KEEPS_PICTURE: ReadonlySet<string> = new Set(['opening', 'ready', 'loading'])
export const LIVE_FRAME_MAX_AGE = 8000
export function browserPreview(input: { online: boolean; connected: boolean; received?: number; stream?: BrowserStream; started: number; now: number; privateView?: boolean }) {
  if (!input.online) return 'offline'
  if (!input.connected) return 'unavailable'
  if (input.stream?.state === 'private' && !input.privateView) return 'private'
  if (input.stream?.state === 'error') return 'error'
  if (input.stream?.state === 'unavailable') return 'unavailable'
  // Her card is on the page, or Faro refused it: said in place of the picture, whatever picture this app still had.
  if (input.stream?.state === 'withheld') return 'withheld'
  const fresh = input.received !== undefined && input.now - input.received < LIVE_FRAME_MAX_AGE
  // The window says its page is not drawn yet: said in words, over the last good picture if there is one. Never
  // 'ready': what she would touch is not the page as it is now.
  if (input.stream?.state === 'loading' && (fresh || input.now - input.started < LIVE_FRAME_MAX_AGE)) return 'loading'
  if (fresh) return 'ready'
  if (input.received !== undefined || input.now - input.started >= LIVE_FRAME_MAX_AGE) return 'delayed'
  return 'opening'
}
