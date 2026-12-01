import { belongsTo, cookieUrl, siteOf, type CookieLike } from './agent-profile.ts'

/*
 * What an incognito chat leaves in an agent's browser profile. The chat itself is never kept (server/src/gate/privacy.ts
 * endIncognito), but the pages it opened went through the agent's own Chromium partition like any other: its HTTP cache,
 * and the cookies, local storage, IndexedDB and service workers the sites it visited set there. The agent's sign-ins
 * she lent stay (that is the point of a profile); what appeared because of the chat goes when it ends:
 *
 *  - where an incognito chat first opens a page, the sites the profile already used outside incognito or had cookies for are noted (names of
 *    sites only, never a value), and from then on the origins its windows and frames go to. A site the agent's other
 *    chats visit while it is open (a sign-in she lends there meanwhile) is noted as known too: it is not the
 *    incognito chat's to clear;
 *  - when the chat ends, for every origin it visited: the HTTP cache goes (it only makes the next load slower);
 *    for a site the profile did not know before, also its cookies, local storage, IndexedDB, service workers and the
 *    rest of its storage. A site the profile already knew keeps its cookies and storage: they are hers, and the sign-in
 *    that was lent is not undone.
 *
 * Before a new private frame runs scripts, a presence-only baseline distinguishes older storage from what it
 * is about to create. Unobservable storage (partitioned frames, old traces, failed probes) is preserved and the
 * cleanup reports that fact. Overlapping chats keep shared traces until the last owner ends.
 *
 * The notes are kept on disk only until the chat's traces are gone (a quit between the two must not leave them for good),
 * and a chat that is not in the list the server says is still there is a chat that ended.
 */

/** The kinds of data Electron's `clearData` is asked for here. */
type DataType = 'cache'
type StorageType = 'localstorage' | 'indexdb' | 'serviceworkers' | 'filesystem' | 'cachestorage'

/** What the profile's cookie store can do (Electron's session, or a test's stand-in). */
export interface TraceSession {
  cookies: { get(filter: object): Promise<CookieLike[]>; remove(url: string, name: string): Promise<void>; flushStore(): Promise<void> }
  clearData(options: { dataTypes?: DataType[]; origins?: string[]; originMatchingMode?: 'origin-in-all-contexts' }): Promise<void>
  clearStorageData(options: { origin: string; storages: StorageType[] }): Promise<void>
}

/** Where the notes live between runs (a JSON file in the app's data folder; tests keep them in memory). */
export interface TraceStore {
  load(): unknown
  save(all: Record<string, Trace>): void
}

/** One chat's traces in one profile. */
export interface Trace {
  key: string
  partition: string
  /** The sites the profile used or had cookies for before the chat first opened a page. */
  known: string[]
  /** The origins (scheme and host) its pages and frames went to. */
  origins: string[]
  /** Origins whose storage was observed before their first private page script. */
  checked?: string[]
  /** A failed baseline: preserved conservatively, without claiming it was inherited. */
  uncertain?: string[]
  /** Cookie observation was interrupted or the desktop could not acknowledge the private transition. */
  cookiesPending?: boolean
  unconfirmed?: boolean
  cookieUncertain?: string[]
}

/** Storage of a site the profile did not know (cache included); a known site only loses its cache. */
const SITE_STORAGE: StorageType[] = ['localstorage', 'indexdb', 'serviceworkers', 'filesystem', 'cachestorage']

const idOf = (key: string, partition: string) => `${partition}\n${key}`

export class IncognitoTraces {
  private traces: Record<string, Trace> | undefined
  private busy = Promise.resolve()
  private beginning = new Map<string, Promise<void>>()
  cleanupIncomplete = false

  private store: TraceStore
  private open: (partition: string) => TraceSession

  private knownSites: (partition: string) => string[]
  constructor(store: TraceStore, open: (partition: string) => TraceSession, knownSites: (partition: string) => string[] = () => []) {
    this.knownSites = knownSites
    this.store = store
    this.open = open
  }

  private all(): Record<string, Trace> {
    if (this.traces) return this.traces
    const out: Record<string, Trace> = {}
    try {
      const raw = this.store.load()
      if (raw && typeof raw === 'object') {
        for (const t of Object.values(raw as Record<string, Partial<Trace>>)) {
          if (t && typeof t.key === 'string' && typeof t.partition === 'string' && Array.isArray(t.known) && Array.isArray(t.origins)) {
            // Older traces have no pre-script baseline. They must neither promote private data
            // to inherited nor authorize deleting an older cookieless sign-in.
            out[idOf(t.key, t.partition)] = {
              key: t.key, partition: t.partition,
              known: t.known.filter((s) => typeof s === 'string'),
              origins: t.origins.filter((o) => typeof o === 'string'),
              checked: (Array.isArray(t.checked) ? t.checked : t.origins).filter((o) => typeof o === 'string'),
              uncertain: Array.isArray(t.uncertain) ? t.uncertain.filter(o => typeof o === 'string') : Array.isArray(t.checked) ? [] : t.origins.filter(o => typeof o === 'string'),
              unconfirmed: t.unconfirmed === true || t.cookiesPending === true,
              cookieUncertain: Array.isArray(t.cookieUncertain) ? t.cookieUncertain.filter(s => typeof s === 'string') : [],
            }
          }
        }
      }
    } catch {}
    return (this.traces = out)
  }

  private save() {
    try {
      this.store.save(this.all())
    } catch {}
  }

  /** This conversation's pages in this profile are being traced. */
  has(key: string): boolean {
    return Object.values(this.all()).some((t) => t.key === key)
  }

  /** The chat opens a page in this profile: what the profile knows now is what it is not held to forget. Once per chat and profile. */
  async begin(key: string, partition: string): Promise<void> {
    const id = idOf(key, partition)
    if (this.all()[id]) return this.beginning.get(id)
    const t: Trace = { key, partition, known: [...this.knownSites(partition)], origins: [], checked: [], cookiesPending: true }
    this.all()[id] = t
    this.save()
    const pending = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const cookies = await Promise.race([
          Promise.resolve().then(() => this.open(partition).cookies.get({})),
          new Promise<never>((_, reject) => { timer = setTimeout(reject, 5000); timer.unref() }),
        ])
        if (this.all()[id] !== t || !t.cookiesPending) return
        for (const c of cookies) {
          const site = siteOf(c.domain ?? '')
          if (!site || t.known.includes(site)) continue
          const owners = Object.values(this.all()).filter(other => other !== t && other.partition === partition && !other.known.includes(site) && other.origins.some(o => siteOf(new URL(o).hostname) === site))
          if (owners.some(other => other.cookiesPending || other.unconfirmed || other.cookieUncertain?.includes(site))) { (t.cookieUncertain ??= []).push(site); continue }
          if (owners.length) continue
          // A response after navigation cannot date this cookie: it may be lent or just created privately.
          if (t.origins.some(o => siteOf(new URL(o).hostname) === site)) (t.cookieUncertain ??= []).push(site)
          else t.known.push(site)
        }
      } catch {
        if (this.all()[id] === t && t.cookiesPending) t.unconfirmed = true
      } finally {
        clearTimeout(timer)
        if (this.all()[id] === t && t.cookiesPending) { t.cookiesPending = false; this.save() }
        this.beginning.delete(id)
      }
    })()
    this.beginning.set(id, pending)
    return pending
  }

  /** No retrospective claim about a window that could browse before the private change was acknowledged. */
  unconfirmed(key: string, partition: string) {
    const t = this.all()[idOf(key, partition)]
    if (t) { t.unconfirmed = true; this.save() }
  }

  /** A window or a frame of this conversation went to `url`. */
  visited(key: string, url: string): void {
    let origin: string
    try {
      const u = new URL(url)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return
      origin = u.origin
    } catch {
      return
    }
    let added = false
    for (const t of Object.values(this.all())) {
      if (t.key !== key || t.origins.includes(origin)) continue
      t.origins.push(origin)
      if (this.checked(t.partition, origin)) (t.checked ??= []).push(origin)
      if (Object.values(this.all()).some(other => other.partition === t.partition && other.uncertain?.includes(origin))) (t.uncertain ??= []).push(origin)
      added = true
    }
    if (added) this.save()
  }

  /**
   * A page of no incognito chat, in profile `partition`, went to `url`: its site is one the profile knows for every
   * chat traced there now, so what it sets (her sign-in in another chat, say) stays when that chat ends.
   */
  seen(partition: string, url: string): void {
    const open = Object.values(this.all()).filter((t) => t.partition === partition)
    if (!open.length) return
    let site: string
    try {
      const u = new URL(url)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return
      site = siteOf(u.hostname)
    } catch {
      return
    }
    if (!site) return
    let added = false
    for (const t of open) {
      if (t.known.includes(site)) continue
      t.known.push(site)
      added = true
    }
    if (added) this.save()
  }

  /** A baseline is shared across overlapping private chats, and survives a restart. */
  checked(partition: string, origin: string): boolean {
    return Object.values(this.all()).some(t => t.partition === partition && t.checked?.includes(origin))
  }

  /** Called by the isolated frame preload before page scripts. Only presence, never stored values. */
  storage(key: string, partition: string, origin: string, inherited: boolean | null): boolean {
    try { const url = new URL(origin); if (!/^https?:$/.test(url.protocol)) return false; origin = url.origin } catch { return false }
    this.visited(key, origin)
    const site = siteOf(new URL(origin).hostname)
    if (Object.values(this.all()).some(t => t.partition === partition && (t.unconfirmed || t.cookieUncertain?.includes(site)))) inherited = null
    if (this.checked(partition, origin) && inherited !== null) return false
    let observed = false
    for (const t of Object.values(this.all())) {
      if (t.partition === partition && t.origins.includes(origin)) {
        observed = true
        if (!t.checked?.includes(origin)) (t.checked ??= []).push(origin)
        if (inherited === null && !t.uncertain?.includes(origin)) (t.uncertain ??= []).push(origin)
      }
    }
    if (observed && inherited) this.seen(partition, origin)
    this.save()
    return observed && inherited === true
  }

  /** All origins in the profile still held by incognito chats, for an explicit sign-out. */
  origins(partition: string): string[] {
    return [...new Set(Object.values(this.all()).filter(t => t.partition === partition).flatMap(t => t.origins))]
  }

  /** An explicit profile wipe removes the old baselines too; open chats start from an empty profile. */
  wiped(partition: string): void {
    for (const t of Object.values(this.all())) if (t.partition === partition) {
      t.known = []; t.origins = []; t.checked = []; t.uncertain = []
      t.cookiesPending = false; t.unconfirmed = false; t.cookieUncertain = []
    }
    this.save()
  }

  /** The conversations whose traces are held. */
  keys(): string[] {
    return [...new Set(Object.values(this.all()).map((t) => t.key))]
  }

  /**
   * Clears the traces of every conversation that is not in `keep`. One that fails stays noted, for the next time;
   * the others go on. Resolves with the keys that were cleared.
   */
  forget(keep: Iterable<string>, current: () => boolean = () => true): Promise<string[]> {
    const staying = new Set(keep)
    const run = async () => {
      this.cleanupIncomplete = false
      const cleared: string[] = []
      for (const [id, t] of Object.entries(this.all())) {
        if (!current()) return cleared
        if (staying.has(t.key)) continue
        if (this.beginning.has(id)) { this.cleanupIncomplete = true; continue }
        try {
          // The shared profile still belongs to the other open private chat. Transfer cleanup
          // ownership before deleting this trace, including other origins of the same cookie site.
          const deferred = new Set<string>()
          for (const other of Object.values(this.all())) {
            if (other.partition !== t.partition || !staying.has(other.key)) continue
            const sites = new Set(other.origins.map(o => siteOf(new URL(o).hostname)))
            for (const origin of t.origins) if (sites.has(siteOf(new URL(origin).hostname))) {
              deferred.add(origin)
              if (!other.origins.includes(origin)) other.origins.push(origin)
              if (t.checked?.includes(origin) && !other.checked?.includes(origin)) (other.checked ??= []).push(origin)
              if (t.uncertain?.includes(origin) && !other.uncertain?.includes(origin)) (other.uncertain ??= []).push(origin)
            }
            for (const site of t.known) if (!other.known.includes(site)) other.known.push(site)
            for (const site of t.cookieUncertain ?? []) if (!other.cookieUncertain?.includes(site)) (other.cookieUncertain ??= []).push(site)
            if (t.unconfirmed) other.unconfirmed = true
          }
          this.save()
          await this.clear({ ...t, origins: t.origins.filter(o => !deferred.has(o)) })
          delete this.all()[id]
          this.save()
          if (!this.has(t.key)) cleared.push(t.key)
        } catch {
          // A rejected deletion is still pending, just like storage whose ownership is uncertain.
          this.cleanupIncomplete = true
        }
      }
      return cleared
    }
    // One run at a time: two asks for the same chat never clear it twice at once.
    const next = this.busy.then(run, run)
    this.busy = next.then(() => undefined, () => undefined)
    return next
  }

  private async clear(t: Trace): Promise<void> {
    const ses = this.open(t.partition)
    const known = new Set(t.known)
    const sites = new Set(t.origins.map((o) => siteOf(new URL(o).hostname)))
    const fresh = [...sites].filter((s) => !known.has(s) && !t.unconfirmed && !t.cookieUncertain?.includes(s))
    // Cookies of the sites the profile did not know, wherever the chat's pages set them (a site's frames included).
    for (const c of fresh.length ? await ses.cookies.get({}) : []) {
      if (fresh.some((s) => belongsTo(c.domain ?? '', s))) await ses.cookies.remove(cookieUrl(c), c.name)
    }
    const isFresh = (o: string) => fresh.includes(siteOf(new URL(o).hostname))
    // An image/script request alone cannot create local storage or IDB at its own origin.
    // Without a frame baseline its storage may be an older lent login, so only clear its cache.
    const own = t.origins.filter(o => isFresh(o) && t.checked?.includes(o) && !t.uncertain?.includes(o))
    if (t.unconfirmed || t.cookieUncertain?.length || t.origins.some(o => t.uncertain?.includes(o))) this.cleanupIncomplete = true
    // Match the first-party storage key actually observed by the quota probe. clearData's
    // default also erases other origins partitioned under this top-level site: they may be lent.
    for (const origin of own) await ses.clearStorageData({ origin, storages: SITE_STORAGE })
    if (t.origins.length) await ses.clearData({ origins: t.origins, dataTypes: ['cache'], originMatchingMode: 'origin-in-all-contexts' })
    await ses.cookies.flushStore()
  }
}
