import { siteOf } from './agent-profile.ts'

/** Origin names used outside incognito chats, per profile; never paths, queries or stored values. */
export class ProfileOrigins {
  private known: Record<string, string[]> | undefined
  private store: { load(): unknown; save(origins: Record<string, string[]>): void }
  constructor(store: { load(): unknown; save(origins: Record<string, string[]>): void }) { this.store = store }

  private all() {
    if (this.known) return this.known
    const all: Record<string, string[]> = Object.create(null)
    try {
      const raw = this.store.load()
      if (raw && typeof raw === 'object') for (const [partition, origins] of Object.entries(raw)) {
        if (!Array.isArray(origins)) continue
        all[partition] = [...new Set(origins.map(originOf).filter(Boolean))]
      }
    } catch {}
    return this.known = all
  }

  origins(partition: string): string[] { return [...(this.all()[partition] ?? [])] }
  sites(partition: string): string[] { return [...new Set(this.origins(partition).map(o => siteOf(new URL(o).hostname)))] }
  forget(partition: string) {
    delete this.all()[partition]
    this.store.save(this.all())
  }
  seen(partition: string, url: string) {
    const origin = originOf(url)
    if (!origin) return
    const origins = this.all()[partition] ??= []
    if (origins.includes(origin)) return
    origins.push(origin)
    try { this.store.save(this.all()) } catch {}
  }
}

function originOf(value: unknown): string {
  try {
    const u = new URL(String(value))
    return /^https?:$/.test(u.protocol) ? u.origin : ''
  } catch { return '' }
}
