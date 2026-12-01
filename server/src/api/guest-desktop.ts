import { say } from '../i18n/index.ts'
import { createHash } from 'node:crypto'
import type { App } from '../app.ts'
import type { Principal } from './auth.ts'
import { GuestDesktop, type DesktopState } from '../headless/desktop.ts'
import { UserError } from '../util.ts'

type Request = { params: Record<string, string>; body: any; who: Principal; query: URLSearchParams }
type Mode = 'available' | 'mine' | 'chat' | 'busy'
function mode(state: DesktopState, actor: string, chat: string): Mode {
  if (state.holder === actor) return 'mine'
  if (state.holder === chat) return 'chat'
  return state.holder === 'owner' ? 'available' : 'busy'
}

export function guestDesktopRoutes(app: App, guest = new GuestDesktop()) {
  function participants({ params, who }: Request) {
    const chat = app.conversations.get(params.key!).id
    const principal = who.kind === 'device' ? 'device:' + who.deviceId : 'local-desktop'
    const actor = 'person:' + createHash('sha256').update(principal + '\0' + chat).digest('hex')
    return { actor, chat: 'chat:' + chat }
  }
  const path = '/api/guest-desktop/:key'
  return [
    { method: 'GET', path, handler: async (req: Request) => {
      const { actor, chat } = participants(req)
      const { holder, ...status } = await guest.status()
      return { ...status, mode: mode({ holder, ...status }, actor, chat) }
    } },
    { method: 'GET', path: path + '/frame', handler: async (req: Request) => {
      const { actor, chat } = participants(req)
      const state = await guest.status()
      const role = mode(state, actor, chat)
      if (role !== 'mine' && role !== 'chat') {
        if (req.query.get('poll') !== '1') throw new UserError(say('http.guestNotAssigned'), 409)
        const { holder, ...publicState } = state
        return { ...publicState, mode: role }
      }
      const { holder, ...frame } = await guest.observe(actor, role === 'chat' ? chat : undefined, req.query.get('after') ?? undefined)
      return { ...frame, mode: role }
    } },
    { method: 'POST', path: path + '/control', handler: async (req: Request) => {
      const { actor, chat } = participants(req)
      const state = await guest.status()
      const current = mode(state, actor, chat)
      const change = req.body?.change
      if (!['take', 'give', 'release'].includes(change)) throw new UserError(say('http.guestInvalidHandoff'))
      if (state.session !== req.body.session || state.revision !== req.body.revision || current === 'busy' ||
          (change === 'release' && current !== 'mine') || (change === 'give' && current === 'chat')) {
        throw new UserError(say('http.guestRefresh'), 409)
      }
      const holder = change === 'take' ? actor : change === 'give' ? chat : 'owner'
      const { holder: actual, ...next } = await guest.handoff(holder, state)
      return { ...next, mode: mode({ holder: actual, ...next }, actor, chat) }
    } },
    { method: 'POST', path: path + '/input', handler: async (req: Request) => {
      const { actor } = participants(req)
      return guest.act(actor, req.body ?? {})
    } },
  ]
}
