import { ipcMain, WebContentsView, type Session, type WebContents, type WebFrameMain } from 'electron'
import { siteOf } from './agent-profile'

/** Quota by origin only covers first-party storage keys. A cross-site ancestor may partition IDB. */
function partitioned(frame: WebFrameMain | null): boolean {
  const site = (origin: string) => { try { const u = new URL(origin); return `${u.protocol}//${siteOf(u.hostname)}` } catch { return '' } }
  if (!frame) return true
  const own = site(frame.origin)
  for (let parent = frame.parent; parent; parent = parent.parent) if (site(parent.origin) !== own) return true
  return false
}

/** Read storage presence in an empty target, never in the page's JavaScript world. */
export class BrowserStorage {
  private pages = new Map<number, { partition: string; chat?: string }>()
  private probes = new Map<string, { view: WebContentsView; contents: WebContents; ready: Promise<void> }>()
  private pending = new Map<string, Promise<boolean | null>>()
  private baseline: {
    checked(partition: string, origin: string): boolean
    normal(partition: string, origin: string): void
    private(chat: string, partition: string, origin: string, inherited: boolean | null): void
  }
  constructor(baseline: BrowserStorage['baseline']) {
    this.baseline = baseline
    ipcMain.on('faro:storage-baseline', (event, present: unknown) => {
      const page = this.pages.get(event.sender.id)
      const origin = event.senderFrame?.origin ?? ''
      if (!page || !/^https?:\/\//.test(origin)) { event.returnValue = null; return }
      if (!page.chat) { this.baseline.normal(page.partition, origin); event.returnValue = null; return }
      // A zero first-party quota says nothing about partitioned IDB. Keep the localStorage
      // evidence when it is positive; otherwise preserve this origin without calling it inherited.
      if (partitioned(event.senderFrame)) {
        this.baseline.private(page.chat, page.partition, origin, present === true ? true : null)
        event.returnValue = null
        return
      }
      if (this.baseline.checked(page.partition, origin)) { this.baseline.private(page.chat, page.partition, origin, false); event.returnValue = null; return }
      const key = `${page.partition}\n${origin}`
      let task = this.pending.get(key)
      if (!task) {
        task = (async () => {
          let inherited: boolean | null = typeof present === 'boolean' ? present : null
          try {
            const probe = this.probes.get(page.partition)!
            let timer: ReturnType<typeof setTimeout> | undefined
            const quota = await Promise.race([
              probe.ready.then(() => probe.contents.debugger.sendCommand('Storage.getUsageAndQuota', { origin })),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Storage observation timed out')), 5000) }),
            ]).finally(() => clearTimeout(timer))
            if (typeof quota.usage !== 'number') throw new Error('Storage quota unavailable')
            if (quota.usage > 0) inherited = true
          } catch {
            // A failed observation cannot justify deleting a possibly lent login. Do not stop browsing.
            inherited = null
            console.warn('Could not establish browser storage baseline; existing storage is preserved')
          }
          return inherited
        })().finally(() => this.pending.delete(key))
        this.pending.set(key, task)
      }
      const reply = () => { try { event.returnValue = null } catch {} }
      void task.then(inherited => {
        if (this.pages.get(event.sender.id) === page) this.baseline.private(page.chat!, page.partition, origin, inherited)
      }).then(reply, reply)
    })
  }

  prepare(partition: string, session: Session) {
    if (this.probes.has(partition)) return
    // A separate target matters: querying the renderer blocked in sendSync would deadlock.
    const view = new WebContentsView({ webPreferences: { session, sandbox: true, contextIsolation: true, nodeIntegration: false } })
    const contents = view.webContents
    const ready = contents.loadURL('about:blank').then(() => { contents.debugger.attach('1.3') })
    void ready.catch(() => undefined)
    this.probes.set(partition, { view, contents, ready })
  }

  tracked(id: number): boolean { return this.pages.has(id) }

  track(contents: WebContents, partition: string, chat?: string) {
    const tracked = this.pages.has(contents.id)
    this.pages.set(contents.id, { partition, chat })
    if (!tracked) contents.once('destroyed', () => this.pages.delete(contents.id))
  }
}
