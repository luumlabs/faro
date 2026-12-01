import type { App } from '../app.ts'
import type { Principal } from './auth.ts'
import { bus } from '../bus.ts'
import { getModelUsage } from '../services/model-usage.ts'
import { budgetWidens } from '../../../shared/widening.ts'

/*
 * Routes for the spending cap and «Iniciar sesión con ChatGPT», mounted by api/http.ts like
 * protonRoutes. The ChatGPT callback itself (/auth/callback, an HTML page) stays in http.ts.
 */

/** `prove()`: the Mac app passes; a paired phone must have signed this request with Face ID (api/proof.ts). */
type Ctx = { body: any; query: URLSearchParams; who: Principal; prove: () => void }
export interface MoneyRoute {
  method: string
  path: string
  handler: (ctx: Ctx) => unknown
  desktopOnly?: boolean
}

export function moneyRoutes(app: App, port: number): MoneyRoute[] {
  const budget = () => app.providers.budget
  const chatgpt = () => app.providers.chatgpt
  return [
    // The cap: per day and/or month, overall and per agent.
    { method: 'GET', path: '/api/budget', handler: () => budget().status() },
    // Remaining balance, plan usage or cap for the active chat model: read-only, no proof.
    {
      method: 'GET',
      path: '/api/model-usage',
      handler: ({ query }) => getModelUsage(app, { agentId: query.get('agentId') || undefined, refresh: query.get('refresh') === '1' }),
    },
    // «Tus IAs» in Finanzas: what her AIs cost, by day and provider (?from=&to=, AAAA-MM-DD). A read of what is hers
    // that moves no money: no proof.
    { method: 'GET', path: '/api/budget/history', handler: ({ query }) => budget().history(query.get('from'), query.get('to')) },
    // A lower cap, or a cap where there was none, is hers from anywhere. Raising one or taking it away lets Faro
    // spend more: the proof.
    {
      method: 'PUT',
      path: '/api/budget',
      handler: ({ body, prove }) => {
        if (budgetWidens(budget().settings(), { dailyUsd: body.dailyUsd, monthlyUsd: body.monthlyUsd, agents: body.agents && typeof body.agents === 'object' && !Array.isArray(body.agents) ? body.agents : undefined })) prove()
        budget().configure({ dailyUsd: body.dailyUsd, monthlyUsd: body.monthlyUsd, agents: body.agents && typeof body.agents === 'object' && !Array.isArray(body.agents) ? body.agents : undefined })
        bus.publish({ type: 'budget.updated' })
        return budget().status()
      },
    },

    // «Iniciar sesión con ChatGPT».
    { method: 'GET', path: '/api/providers/chatgpt/status', handler: () => chatgpt().status() },
    { method: 'POST', path: '/api/providers/chatgpt/connect', handler: ({ body }) => chatgpt().start(port, { fresh: body.fresh === true }), desktopOnly: true },
    {
      method: 'PATCH',
      path: '/api/providers/chatgpt',
      handler: async ({ body }) => {
        if (typeof body.allowBackground === 'boolean') chatgpt().setAllowBackground(body.allowBackground)
        return chatgpt().status()
      },
    },
  ]
}
