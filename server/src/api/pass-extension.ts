import type { App } from '../app.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'
import type { Principal } from './auth.ts'
import { macOnly } from './proof.ts'

type Context = { params: Record<string, string>; body: any; who: Principal }
/**
 * Owner-only HTTP routes, never model tools. Permission is per isolated browser profile.
 *
 * Everything that changes something here is the Mac app's alone: switching the extension on, and opening it (which
 * hands the agent's window to the person and shows her password manager in it). A paired phone's token could
 * otherwise open that window and then drive and read it through the live view (a take is a plain request).
 * A phone may still ask how it stands, close it and take the permission back.
 */
export function passExtensionRoutes(app: App) {
  const tails = new Map<string, Promise<unknown>>()
  const enabled = (id: string) => app.db.setting<boolean>(`browser.pass.enabled:${id}`, false) === true
  const jar = (id: string) => ({ ...app.profiles.jar(app.agents.get(id).id) })
  const status = async (id: string) => {
    const profile = jar(id)
    if (!app.bridge.connected) return { connected: false, available: false, enabled: enabled(id), active: false, tabs: [] }
    const actual = await app.bridge.call('pass_status', profile)
    return { ...actual, connected: true, enabled: enabled(id) }
  }
  const run = (id: string, work: () => Promise<unknown>) => {
    const before = tails.get(id) ?? Promise.resolve()
    const result = before.catch(() => undefined).then(work)
    tails.set(id, result)
    void result.finally(() => { if (tails.get(id) === result) tails.delete(id) }).catch(() => undefined)
    return result
  }
  const path = '/api/agents/:id/browser/pass'
  const mutations = ['enable', 'open', 'close', 'revoke', 'clear', 'tab', 'popup'].map(action => ({
    method: 'POST', path: `${path}/${action}`,
    handler: ({ params, body, who }: Context) => run(params.id!, async () => {
      // Closing it and taking the permission back are free from anywhere.
      if (action !== 'close' && action !== 'revoke') macOnly(who)
      const id = params.id!, profile = jar(id)
      if (action === 'enable') {
        if (body?.enabled !== true) throw new UserError(say('profiles.passExplicit'))
        app.db.setSetting(`browser.pass.enabled:${id}`, true)
        return status(id)
      }
      if (action === 'revoke') app.db.setSetting(`browser.pass.enabled:${id}`, false)
      if (!app.bridge.connected) {
        if (action === 'revoke') return status(id) // Desktop closes extension views immediately on bridge loss.
        throw new UserError(say('profiles.elNavegadorDeLosAgentesVive'), 503)
      }
      if (action === 'open' || action === 'clear') {
        if (action === 'open' && !enabled(id)) throw new UserError(say('profiles.passExplicit'), 409)
        const c = body?.conversationId ? app.conversations.get(String(body.conversationId)) : app.conversations.current(id)
        if (c.agentId !== id || c.kind !== 'chat') throw new UserError(say('profiles.passConversation'), 409)
        // Clearing may need to load the extension to erase chrome.storage.local; keep the same exclusive mode.
        await app.bridge.call('pass_open', { ...profile, sessionKey: c.id, remote: action === 'clear' || body?.remote !== false })
        if (action === 'clear') {
          await app.bridge.call('pass_clear', profile)
          app.db.setSetting(`browser.pass.enabled:${id}`, false)
        }
      } else if (action === 'close' || action === 'revoke') await app.bridge.call('pass_close', profile)
      else if (action === 'tab') await app.bridge.call('pass_tab', { ...profile, tabId: Number(body?.tabId) })
      else if (action === 'popup') await app.bridge.call('pass_popup', profile)
      return status(id)
    }),
  }))
  return [{ method: 'GET', path, handler: ({ params }: Context) => status(params.id!) }, ...mutations]
}
