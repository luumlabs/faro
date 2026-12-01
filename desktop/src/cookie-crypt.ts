/*
 * The agents' browser profiles keep their sign-ins across the switch to encrypted cookies.
 *
 * The packaged app turns on Electron's EnableCookieEncryption fuse (assemble-mac.sh): Chromium then encrypts cookie
 * values with the same Faro-only Keychain key as the secrets (secret-vault.ts). Cookies already on disk in plain
 * text still load, but stay plain text until a site happens to rewrite them. So, once per profile, every cookie is
 * read and set again unchanged: Chromium writes each one back encrypted. Nothing is deleted on the way (a cookie
 * that cannot be set again simply stays as it was), so no sign-in is lost.
 *
 * No Electron import here: main.ts passes the profile's cookie API, the tests a fake one.
 */

export interface StoredCookie {
  name: string
  value: string
  domain?: string
  hostOnly?: boolean
  path?: string
  secure?: boolean
  httpOnly?: boolean
  session?: boolean
  expirationDate?: number
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict'
}

export interface CookieSet {
  url: string
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict'
}

export interface CookieJar {
  get(): Promise<StoredCookie[]>
  set(details: CookieSet): Promise<void>
  flush(): Promise<void>
}

/** Where Faro's agents browse: their own profiles ("agent-<id>") and the one they shared before ("faro-agent"). */
export function agentPartitionDirs(entries: readonly string[]): string[] {
  return entries.filter((e) => e === 'faro-agent' || /^agent-[A-Za-z0-9_-]{1,64}$/.test(e))
}

/** The same cookie, as Electron's cookies.set() takes it; null when it cannot be set again as it is. */
export function setDetailsFor(c: StoredCookie, nowSeconds = Date.now() / 1000): CookieSet | null {
  const host = String(c.domain ?? '').replace(/^\./, '')
  if (!c.name && !c.value) return null
  if (!host || /[/\s]/.test(host)) return null
  if (!c.session && typeof c.expirationDate === 'number' && c.expirationDate <= nowSeconds) return null
  const path = c.path && c.path.startsWith('/') ? c.path : '/'
  return {
    // https: the agents browse the public web over https; a plain-http origin would mark the cookie as such.
    url: `https://${host}${path}`,
    name: c.name,
    value: c.value,
    // Host-only cookies (no Domain attribute) must stay host-only: passing a domain would widen them to subdomains.
    ...(c.hostOnly ? {} : { domain: c.domain }),
    path,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    ...(c.session || typeof c.expirationDate !== 'number' ? {} : { expirationDate: c.expirationDate }),
    ...(c.sameSite ? { sameSite: c.sameSite } : {}),
  }
}

/** Sets every cookie of a profile again (so Chromium writes it encrypted), then flushes the store to disk. */
export async function reencryptCookies(jar: CookieJar, nowSeconds = Date.now() / 1000): Promise<{ rewritten: number; skipped: number; failed: number }> {
  const cookies = await jar.get()
  // Two cookies with the same name, domain and path (one of them partitioned, which this API cannot tell apart)
  // would overwrite each other: those stay as they are.
  const key = (c: StoredCookie) => `${c.name}\u0000${String(c.domain ?? '').toLowerCase()}\u0000${c.path ?? '/'}`
  const seen = new Map<string, number>()
  for (const c of cookies) seen.set(key(c), (seen.get(key(c)) ?? 0) + 1)
  let rewritten = 0
  let skipped = 0
  let failed = 0
  for (const c of cookies) {
    const d = seen.get(key(c))! > 1 ? null : setDetailsFor(c, nowSeconds)
    if (!d) {
      skipped++
      continue
    }
    try {
      await jar.set(d)
      rewritten++
    } catch {
      failed++
    }
  }
  await jar.flush()
  return { rewritten, skipped, failed }
}
