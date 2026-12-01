import type { App } from '../app.ts'
import type { Principal } from './auth.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * Routes for work between agents (docs/jueces/13 §7), mounted by api/http.ts like moneyRoutes: the grants that open
 * or close a route between two agents, for her to see and take back.
 */

type Ctx = { body: any; query: URLSearchParams; params: Record<string, string>; who: Principal }
export interface AgentRoute {
  method: string
  path: string
  handler: (ctx: Ctx) => unknown
}

export function agentRoutes(app: App): AgentRoute[] {
  return [
    // ── Grants: an agent asks her for one with agent_grant_request, which has its card; here she sees them and takes them back ──
    // Taking an opening away narrows what two agents can do and is hers from anywhere. Removing a `none` that keeps a
    // route closed widens it: only from the Mac app, never from a paired phone's token.
    { method: 'GET', path: '/api/grants', handler: ({ query }) => app.broker.grants({ agentId: query.get('agent') ?? undefined }) },
    {
      method: 'DELETE',
      path: '/api/grants/:id',
      handler: ({ params, who }) => {
        if (who.kind !== 'desktop' && app.broker.grants().some((g) => g.id === params.id && g.mode === 'none')) throw new UserError(say('http.soloDesdeLaMac'), 403)
        app.broker.revokeGrant(params.id!)
        return { ok: true }
      },
    },
  ]
}
