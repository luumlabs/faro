import { faroPorts } from '../tools/seatbelt.ts'

/*
 * Faro's own services on this Mac that the agents' browser may open, though it never reaches this Mac otherwise:
 * today only the Actual Budget Faro installs and runs (services/actual-install.ts), at exactly the address and port
 * Faro runs it on, http://127.0.0.1:<port>. Read from the installation record (settings 'actual.install'), so a port
 * Faro does not run Actual on, another service on this Mac or Faro's own server are never one of them.
 */

type Settings = { setting?: <T>(key: string, fallback: T) => T } | undefined

/** The origin of the Actual Faro runs, when it is installed: `http://127.0.0.1:<port>`. */
export function actualOrigin(db: Settings): string | undefined {
  let r: { port?: unknown; installed?: unknown } | null = null
  try {
    r = db?.setting?.<{ port?: unknown; installed?: unknown } | null>('actual.install', null) ?? null
  } catch {
    return undefined
  }
  const port = r?.port
  if (!r || r.installed !== true || typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 || faroPorts().includes(port)) return undefined
  return `http://127.0.0.1:${port}`
}

/** Every origin of Faro's own services the agents' browser may open (the desktop allows exactly these). */
export function ownOrigins(db: Settings): string[] {
  const actual = actualOrigin(db)
  return actual ? [actual] : []
}

/** `raw` is a page of one of Faro's own services (same scheme, 127.0.0.1 and port; no credentials in it). */
export function isOwnOrigin(db: Settings, raw: string | undefined): boolean {
  if (!raw) return false
  let u: URL
  try {
    u = new URL(String(raw).trim())
  } catch {
    return false
  }
  if (u.username || u.password) return false
  return ownOrigins(db).includes(u.origin)
}
