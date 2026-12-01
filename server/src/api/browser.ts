import type { App } from '../app.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * The live view of an agent's browser (ui/src/chat/Live.tsx), on the iPhone and the Mac, mounted
 * by api/http.ts. Any of the person's own apps may call these (the Mac's window or a paired device: the token says
 * which). Her taps and keys do not come here: they travel on the events socket (api/ws.ts), only while she holds
 * the window.
 *
 *   POST /api/browser/:key/take     «Tomar el control» on the live picture: she holds the window, the agent waits
 *   POST /api/browser/:key/return   «Devolver el control» / «Listo, sigue»: it goes back and the agent continues from there
 *   POST /api/browser/:key/release  Yields a held browser window back to the agent without claiming human completion
 */

import type { Principal } from './auth.ts'

type Ctx = { body: any; query: URLSearchParams; params: Record<string, string>; /** Always present through the authenticated HTTP path; direct unit calls may omit it. */ who?: Principal }
export interface BrowserRoute {
  method: string
  path: string
  handler: (ctx: Ctx) => unknown
}

const KEY_RE = /^[A-Za-z0-9_-]{1,120}$/

/** Validates and returns the session key parameter from a browser or handoff route. */
export function validateSessionKey(rawKey: string | undefined): string {
  const k = rawKey ?? ''
  if (!KEY_RE.test(k)) throw new UserError(say('browserApi.conversacionInvalida'))
  return k
}

function key(params: Record<string, string>): string {
  return validateSessionKey(params.key)
}

/** The desktop's refusal in her words (no window: «Usa browser_open…» is for the agent, not for her). */
function desktopError(e: any): never {
  const msg = String(e?.message ?? e)
  if (msg === 'browser_control_changed') throw new UserError(say('browserApi.controlChanged'), 409)
  if (/No hay una página abierta/.test(msg)) throw new UserError(say('browserApi.suNavegadorNoTieneNinguna'), 409)
  if (/no está disponible/.test(msg)) throw new UserError(say('browserApi.elNavegadorDeFaroNoEsta'), 503)
  throw new UserError(msg, 502)
}

/** Confirms human completion on a held browser window using its capability-bound `controlId`. */
export async function confirmBrowserReturn(
  app: App,
  k: string,
  controlId: unknown,
  who?: Principal,
): Promise<{ holder: 'agent' }> {
  if (typeof controlId !== 'string' || !/^[A-Za-z0-9_-]{12,160}$/.test(controlId)) {
    throw new UserError(say('browserApi.controlUpdated'), 409)
  }
  if (app.bridge.control(k)?.controlId !== controlId) {
    throw new UserError(say('browserApi.controlChanged'), 409)
  }
  // The phone presents the live challenge lease's capability (the desktop-minted controlId it received through
  // the control state): the first authenticated device claims it, and only that device can redeem it. A lease
  // whose capability does not match is refused before any control returns (shared/challenge-session.ts).
  const deviceId = !who || who.kind === 'desktop' ? 'desktop' : who.deviceId
  // Older embeddings and tests wire the route without the challenge service; the ordinary return keeps working.
  const challenge = (app as Partial<Pick<App, 'challenge'>>).challenge
  if (challenge?.isLive(k)) {
    try { challenge.claim(k, { controlId, deviceId }) }
    catch (e: any) {
      if (/challenge_(control_changed|wrong_device|device_unknown)/.test(String(e?.message ?? e))) throw new UserError(say('browserApi.controlChanged'), 409)
      throw e
    }
  }
  try { await app.bridge.handBack(k, controlId) }
  catch (e) {
    // The control did not come back: the lease fails closed (its geometry hold is released, no verdict).
    await challenge?.cancel(k, 'control_changed')
    desktopError(e)
  }
  return { holder: 'agent' }
}

/** Releases a held browser window back to the agent without asserting human confirmation (`how: 'released'`). */
export async function releaseBrowserControl(
  app: App,
  k: string,
  expectedControlId?: unknown,
): Promise<{ holder: 'agent'; how: 'released' }> {
  const current = app.bridge.control(k)
  if (!current) {
    throw new UserError(say('browserApi.controlChanged'), 409)
  }
  if (expectedControlId !== undefined && expectedControlId !== null) {
    if (typeof expectedControlId !== 'string' || !expectedControlId || current.controlId !== expectedControlId) {
      throw new UserError(say('browserApi.controlChanged'), 409)
    }
  }
  await app.bridge.release(k)
  return { holder: 'agent', how: 'released' }
}

export function browserRoutes(app: App): BrowserRoute[] {
  return [
    {
      method: 'POST',
      path: '/api/browser/:key/take',
      // A plain request from any of her apps (her rule: Face ID is for money and the Cofre, not for working with
      // Faro). The window stays hidden on the Mac: she drives it from the conversation. One she already holds is
      // just answered.
      handler: async ({ params }) => {
        const k = key(params)
        if (app.bridge.isHeld(k)) return app.bridge.control(k)
        return (await app.bridge.take(k).catch(desktopError)) ?? { holder: 'person' }
      },
    },
    {
      method: 'POST',
      path: '/api/browser/:key/return',
      handler: ({ params, body, who }) => confirmBrowserReturn(app, key(params), body?.controlId, who),
    },
    {
      method: 'POST',
      path: '/api/browser/:key/release',
      handler: ({ params, body }) => releaseBrowserControl(app, key(params), body?.controlId),
    },
  ]
}
