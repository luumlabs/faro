import type { Db } from '../db.ts'
import type { BrowserBridge } from './bridge.ts'
import { bus } from '../bus.ts'
import { id, log, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * Each agent's own browser (desktop/src/agent-browser.ts, agent-profile.ts): its cookies, storage, cache and
 * permissions live in a Chromium profile no other agent opens. The agent that was main when profiles were split per
 * agent keeps the old shared profile ("persist:faro-agent") as its own, so the person's sign-ins survive: that
 * binding is stored once (browser.legacyJarAgent) and never moves to another agent. When that agent leaves the
 * team, its profile is wiped and the binding is retired for good.
 *
 * Deleting an agent wipes its profile. If the Mac app is not connected at that moment, the wipe waits in
 * browser.pendingWipes and runs as soon as it connects: a deleted agent's sign-ins never stay behind.
 */

export const LEGACY_JAR = 'browser.legacyJarAgent'
const RETIRED = '-'
const PENDING = 'browser.pendingWipes'
const PRIVATE_PENDING = 'browser.privatePending'
type PrivatePending = Record<string, Jar & { token: string }>
const SITE_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Which profile an agent browses in, as the desktop's partitionFor() reads it. */
export interface Jar {
  agentId: string
  legacy: boolean
}

export interface ProfileSite {
  site: string
  /** Its cookies look like a sign-in (a hint from their names; the desktop never sends values). */
  signedIn: boolean
  cookies: number
}

/** The agent's profile; the first time anyone asks, the old shared profile is bound to the main agent. */
export function jarFor(db: Db, agentId: string, mainId: string | undefined): Jar {
  let legacy = db.setting<string | null>(LEGACY_JAR, null)
  if (!legacy) {
    legacy = mainId ?? agentId
    db.setSetting(LEGACY_JAR, legacy)
  }
  return { agentId, legacy: legacy === agentId }
}

export class BrowserProfiles {
  private db: Db
  private bridge: BrowserBridge
  private flushing?: Promise<void>
  private again = false
  private incompleteCleanup: () => void
  private privatePendingNotice: () => void
  private unsubBus?: () => void

  constructor(db: Db, bridge: BrowserBridge, incompleteCleanup: () => void = () => {}, privatePendingNotice: () => void = () => {}) {
    this.incompleteCleanup = incompleteCleanup
    this.privatePendingNotice = privatePendingNotice
    this.db = db
    this.bridge = bridge
    // The agent that is main when this version first runs owns the old profile and the sign-ins in it.
    const main = this.mainId()
    if (main) jarFor(db, main, main)
    bridge.onConnect(() => {
      void this.flush()
      void this.forgetIncognito()
    })
    this.unsubBus = bus.subscribe((e) => {
      if (e.type === 'agent.deleted' && typeof e.id === 'string') this.retire(e.id)
    })
  }

  stop() {
    this.unsubBus?.()
    this.unsubBus = undefined
  }

  private mainId(): string | undefined {
    return this.db.get<{ id: string }>("SELECT id FROM agents WHERE role = 'main' AND archived = 0 ORDER BY created_at LIMIT 1")?.id
  }

  jar(agentId: string): Jar {
    return jarFor(this.db, agentId, this.mainId())
  }

  /** «Su navegador»: the sites its profile keeps cookies for. Without the Mac app there is nothing to read. */
  async sites(agentId: string): Promise<{ connected: boolean; legacy: boolean; sites: ProfileSite[]; storageCoverage?: 'known-origins' }> {
    const jar = this.jar(agentId)
    if (!this.bridge.connected) return { connected: false, legacy: jar.legacy, sites: [] }
    const r = await this.bridge.call<{ sites?: unknown; storageCoverage?: unknown }>('profile', { ...jar })
    const sites = (Array.isArray(r?.sites) ? r.sites : [])
      .filter((s: any) => s && typeof s.site === 'string' && SITE_RE.test(s.site))
      .map((s: any) => ({ site: s.site as string, signedIn: !!s.signedIn, cookies: Math.max(0, Number(s.cookies) || 0) }))
    return { connected: true, legacy: jar.legacy, sites, storageCoverage: 'known-origins' as const }
  }

  /** «Cerrar sesión en este sitio»: its cookies and that site's storage, in this agent's profile only. */
  async signOut(agentId: string, site: unknown) {
    const s = String(site ?? '').trim().toLowerCase()
    if (!SITE_RE.test(s)) throw new UserError(say('profiles.sitioInvalido'))
    this.needDesktop()
    const result = await this.bridge.call<{ ok: boolean; cookies: number }>('signout', { ...this.jar(agentId), site: s })
    return { ...result, storageCoverage: 'known-origins' as const }
  }

  /** «Borrar todo su navegador»: every sign-in, cookie, stored page data and cache of this agent's profile. */
  async wipe(agentId: string) {
    this.needDesktop()
    await this.bridge.call('forget', { ...this.jar(agentId) })
    return { ok: true }
  }

  private needDesktop() {
    if (!this.bridge.connected) throw new UserError(say('profiles.elNavegadorDeLosAgentesVive'), 503)
  }

  /**
   * What the pages of incognito chats left in the agents' profiles (cache, and the cookies and storage of sites the
   * profile did not know) goes once the chat is gone: the desktop is told which incognito chats are still there and clears
   * the traces of every other (desktop/src/incognito-traces.ts). Asked when a chat ends and whenever the desktop connects
   * (a chat that ended, or Faro quitting, while it was away); with no desktop there is nothing to clear yet.
   */
  async privateChanged(conversationId: string): Promise<'confirmed' | 'pending'> {
    const conversation = this.db.get<{ agent_id: string; incognito: number }>('SELECT agent_id, incognito FROM conversations WHERE id = ?', conversationId)
    const pending = this.db.setting<PrivatePending>(PRIVATE_PENDING, {})
    const fresh = !!conversation?.incognito && !pending[conversationId] && this.bridge.connected
    if (conversation?.incognito && !pending[conversationId]) this.db.setSetting(PRIVATE_PENDING, { ...pending, [conversationId]: { ...this.jar(conversation.agent_id), token: id('sync') } })
    await this.forgetIncognito(fresh ? conversationId : undefined)
    return this.db.setting<PrivatePending>(PRIVATE_PENDING, {})[conversationId] ? 'pending' : 'confirmed'
  }

  private pendingNotice() {
    if (!Object.keys(this.db.setting<PrivatePending>(PRIVATE_PENDING, {})).length || this.db.setting('browser.privatePendingNotified', false)) return
    this.db.setSetting('browser.privatePendingNotified', true)
    this.privatePendingNotice()
  }

  async forgetIncognito(fresh?: string): Promise<void> {
    if (!this.bridge.connected) { this.pendingNotice(); return }
    try {
      const keep = this.db.all<{ id: string }>('SELECT id FROM conversations WHERE incognito = 1').map((c) => c.id)
      const pending = this.db.setting<PrivatePending>(PRIVATE_PENDING, {})
      const uncertain = Object.entries(pending).filter(([key]) => key !== fresh).map(([sessionKey, { agentId, legacy }]) => ({ sessionKey, agentId, legacy }))
      const result = await this.bridge.call<{ storagePreserved?: boolean; superseded?: boolean; privateSynced?: string[] }>('forgetIncognito', { keep, uncertain })
      if (result.superseded) return
      const remaining = this.db.setting<PrivatePending>(PRIVATE_PENDING, {})
      for (const key of result.privateSynced ?? []) if (pending[key] && remaining[key]?.token === pending[key].token) delete remaining[key]
      this.db.setSetting(PRIVATE_PENDING, remaining)
      if (!Object.keys(remaining).length) this.db.setSetting('browser.privatePendingNotified', false)
      else this.pendingNotice()
      if (result.storagePreserved === true) this.incompleteCleanup()
    } catch (e: any) {
      log.warn(`no pude borrar lo que dejó el navegador de un chat de incógnito: ${e?.message ?? e}`)
      this.pendingNotice()
    }
  }

  /** The agent left the team: its profile is wiped now, or as soon as the Mac app connects. */
  retire(agentId: string) {
    try {
      // The bus is shared by every Faro in this process (tests): only this database's agents.
      if (!this.db.get('SELECT 1 FROM agents WHERE id = ?', agentId)) return
      const legacy = this.db.setting<string | null>(LEGACY_JAR, null) === agentId
      // The old shared profile goes with its owner and is never handed to anyone else.
      if (legacy) this.db.setSetting(LEGACY_JAR, RETIRED)
      this.db.setSetting(PENDING, [...this.pending().filter((j) => j.agentId !== agentId), { agentId, legacy }])
    } catch {
      return // this Faro's database is already closed
    }
    void this.flush()
  }

  /**
   * «Borrar todo»: every agent's profile (the old shared one with its owner) is wiped — sign-ins, cookies, stored
   * page data and cache — now if the Mac app is connected, else as soon as it connects. The bindings stay: each agent
   * keeps browsing in its own, now empty, profile.
   */
  wipeAll(): number {
    const legacyOwner = this.db.setting<string | null>(LEGACY_JAR, null)
    const jars = this.db.all<{ id: string }>('SELECT id FROM agents').map((a) => ({ agentId: a.id, legacy: legacyOwner === a.id }))
    const owed = this.pending().filter((j) => !jars.some((x) => x.agentId === j.agentId && x.legacy === j.legacy))
    this.db.setSetting(PENDING, [...owed, ...jars])
    void this.flush()
    return jars.length
  }

  /** Wipes still owed to the desktop. */
  pending(): Jar[] {
    const v = this.db.setting<unknown>(PENDING, [])
    return Array.isArray(v) ? v.filter((j): j is Jar => !!j && typeof j.agentId === 'string' && typeof j.legacy === 'boolean') : []
  }

  /**
   * Runs the owed wipes, one at a time, while the desktop is there; what fails waits for the next connection. A wipe
   * asked for while another run is ending gets its own run.
   */
  flush(): Promise<void> {
    this.again = true
    if (this.flushing) return this.flushing
    const run = async () => {
      try {
        while (this.again && this.bridge.connected) {
          this.again = false
          for (const next of this.pending()) {
            await this.bridge.call('forget', { agentId: next.agentId, legacy: next.legacy })
            this.db.setSetting(PENDING, this.pending().filter((j) => !(j.agentId === next.agentId && j.legacy === next.legacy)))
          }
        }
      } catch (e: any) {
        this.again = false
        log.warn(`no pude borrar el navegador de un agente borrado: ${e?.message ?? e}`)
      }
    }
    this.flushing = run().finally(() => {
      this.flushing = undefined
      if (this.again && this.bridge.connected) void this.flush()
    })
    return this.flushing
  }
}
