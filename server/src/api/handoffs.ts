import type { App } from '../app.ts'
import type { Principal } from './auth.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'
import { listActiveHandoffs, publishHandoffsUpdated } from '../services/native-view-state.ts'
import { nativeLive } from '../services/native-live.ts'
import { confirmBrowserReturn, releaseBrowserControl, validateSessionKey } from './browser.ts'
import type { HandoffReturnMode, HandoffSurface } from '../../../shared/handoffs.ts'

type Ctx = { body: any; query: URLSearchParams; params: Record<string, string>; who?: Principal }

export interface HandoffRoute {
  method: string
  path: string
  handler: (ctx: Ctx) => unknown
}

function parseSurface(raw: string | undefined): HandoffSurface {
  if (raw === 'browser' || raw === 'mac') return raw
  throw new UserError(say('browserApi.superficieInvalida'))
}

function parseMode(raw: unknown): HandoffReturnMode {
  if (raw === undefined || raw === null) return 'done'
  if (raw === 'done' || raw === 'release') return raw
  throw new UserError(say('browserApi.modoDevolucionInvalido'))
}

/** Unified endpoints for inspecting and returning/releasing active Browser & Mac handoffs (UI C6). */
export function handoffRoutes(app: App): HandoffRoute[] {
  return [
    {
      method: 'GET',
      path: '/api/handoffs',
      handler: () => ({ handoffs: listActiveHandoffs(app) }),
    },
    {
      method: 'POST',
      path: '/api/handoffs/:surface/:key/return',
      handler: async ({ params, body, who }) => {
        const surface = parseSurface(params.surface)
        const k = validateSessionKey(params.key)
        const mode = parseMode(body?.mode)
        const how = mode === 'release' ? 'released' : 'done'

        if (surface === 'browser') {
          if (mode === 'release') await releaseBrowserControl(app, k, body?.controlId)
          else await confirmBrowserReturn(app, k, body?.controlId, who)
        } else {
          const caller: Principal = who ?? { kind: 'desktop', strong: false }
          await nativeLive(app).returnControl(k, caller, mode, body?.controlId)
        }

        const handoffs = publishHandoffsUpdated(app)
        return { surface, conversationId: k, holder: 'agent', how, handoffs }
      },
    },
  ]
}
