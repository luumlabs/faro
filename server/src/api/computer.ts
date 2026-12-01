import type { App } from '../app.ts'
import type { Principal } from './auth.ts'
import { nativeLive } from '../services/native-live.ts'

type Context = { params: Record<string, string>; body: unknown; who: Principal }
export function computerRoutes(app: App) {
  const live = nativeLive(app)
  return [
    { method: 'GET', path: '/api/computer/:key', handler: ({ params, who }: Context) => live.status(params.key!, who) },
    // Her rule: Face ID is for money and for the Cofre, not for working with Faro. Using the Mac from her phone is
    // part of working with it, so a take is a plain request, like giving it back, stopping and watching.
    { method: 'POST', path: '/api/computer/:key/take', handler: ({ params, who }: Context) => live.take(params.key!, who) },
    { method: 'POST', path: '/api/computer/:key/return', handler: ({ params, body, who }: Context) => live.giveBack(params.key!, who, false, { controlId: (body as any)?.controlId, requireActive: true }) },
    { method: 'POST', path: '/api/computer/:key/stop', handler: ({ params, body, who }: Context) => live.giveBack(params.key!, who, true, { controlId: (body as any)?.controlId, requireActive: true }) },
    { method: 'POST', path: '/api/computer/:key/input', handler: ({ params, who, body }: Context) => live.input(params.key!, who, body) },
  ]
}
