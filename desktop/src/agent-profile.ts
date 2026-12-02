import { t } from './i18n/index.ts'
/*
 * Each agent's own browser profile, the parts that need no Electron (agent-browser.ts uses them; the desktop's unit
 * tests check them): which Chromium partition an agent browses in, and what its cookie store says about the sites it
 * is signed in to — domains only, never a cookie's value.
 *
 * Every agent has its own persistent partition ("persist:agent-<id>"): cookies, local storage, IndexedDB, service
 * workers, HTTP cache, HSTS and permissions are all per partition in Chromium. The agent that was main when profiles
 * were split keeps the old one ("persist:faro-agent") as its own, so the person's sign-ins survive; the server stores
 * that binding once (services/profiles.ts) and sends `legacy: true` only for that agent.
 */

export const LEGACY_PARTITION = 'persist:faro-agent'
const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/
/** A site as the server and the UI name it: a bare domain. */
export const SITE_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** The agent's own partition. Ids are validated so a partition name can never be built from page or model text. */
export function partitionFor(agentId: unknown, legacy: unknown): string {
  const idText = typeof agentId === 'string' ? agentId : ''
  // No agent, no browser: a missing id never falls back to another agent's profile.
  if (!AGENT_RE.test(idText)) throw new Error('Agente inválido')
  return legacy === true ? LEGACY_PARTITION : `persist:agent-${idText}`
}

/** Where Electron keeps a persistent partition, relative to userData. */
export function partitionDir(partition: string): string {
  return `Partitions/${partition.replace(/^persist:/, '')}`
}

// Two-level public suffixes worth knowing by name; any `com|net|org|gob|gov|edu|co|ac|nom|mil|or|ne` under a
// two-letter country code is treated the same way (amazon.com.mx, sunat.gob.pe, bbc.co.uk).
const SUFFIX_2 = new Set(['com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.kr', 'co.za', 'co.in', 'co.il', 'com.cn', 'com.hk', 'com.tw', 'com.sg', 'com.tr', 'github.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'blogspot.com'])
const SECOND = new Set(['com', 'net', 'org', 'gob', 'gov', 'edu', 'co', 'ac', 'nom', 'mil', 'or', 'ne'])

/** The site a host belongs to (its registrable domain, roughly eTLD+1): "www.amazon.com.mx" → "amazon.com.mx". */
export function siteOf(host: string): string {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  if (!h || /^[\d.]+$/.test(h) || h.includes(':')) return h
  const labels = h.split('.')
  if (labels.length <= 2) return h
  const last2 = labels.slice(-2).join('.')
  const twoLevel = SUFFIX_2.has(last2) || (labels.at(-1)!.length === 2 && SECOND.has(labels.at(-2)!))
  return labels.slice(twoLevel ? -3 : -2).join('.')
}

/** A cookie's domain (".amazon.es", "www.amazon.es") is the site or one of its subdomains. */
export function belongsTo(cookieDomain: string, site: string): boolean {
  const d = String(cookieDomain ?? '').toLowerCase().replace(/^\./, '')
  return !!d && !!site && (d === site || d.endsWith(`.${site}`))
}

export interface CookieLike {
  name: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  session?: boolean
  expirationDate?: number
}

// Names sites give the cookie that keeps a session (Google's SID/__Secure-1PSID, Amazon's session-id/at-main,
// GitHub's user_session/logged_in, Facebook's c_user/xs, LinkedIn's li_at…). A hint, not a proof: the list says
// «sesión iniciada» only for these, and every other site with cookies is listed apart.
const SESSION_NAME = /sess|sid|auth|token|login|logged|user|account|remember|jwt|ident|li_at|^xs$|^at-|-main$/i
const NOT_SESSION = /^(_ga|_gid|_gcl|_fbp|_uet|_pin|_tt|_scid|__utm|ajs_|amplitude|optanon|euconsent|cookieconsent|usprivacy|_hj|mp_)|csrf|xsrf/i

export interface Site {
  site: string
  /** It keeps what looks like a sign-in. */
  signedIn: boolean
  cookies: number
}

/** The sites in a cookie store, signed-in ones first. Expired cookies do not count. */
export function sitesFrom(cookies: CookieLike[], nowSeconds = Date.now() / 1000): Site[] {
  const by = new Map<string, Site>()
  for (const c of cookies) {
    if (c.expirationDate !== undefined && c.expirationDate < nowSeconds) continue
    const site = siteOf(c.domain ?? '')
    if (!site) continue
    const s = by.get(site) ?? { site, signedIn: false, cookies: 0 }
    s.cookies++
    if (!NOT_SESSION.test(c.name) && SESSION_NAME.test(c.name)) s.signedIn = true
    by.set(site, s)
  }
  return [...by.values()].sort((a, b) => Number(b.signedIn) - Number(a.signedIn) || b.cookies - a.cookies || a.site.localeCompare(b.site)).slice(0, 300)
}

/** The URL Electron's cookies.remove() needs to find a cookie. */
export function cookieUrl(c: CookieLike): string {
  const host = String(c.domain ?? '').replace(/^\./, '')
  return `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`
}

/** The origins whose storage (local storage, IndexedDB, service workers, cache storage) belongs to a site. */
export function originsFor(site: string, cookies: CookieLike[], visited: string[] = []): string[] {
  const hosts = new Set([site, `www.${site}`, ...cookies.map((c) => String(c.domain ?? '').replace(/^\./, '')).filter((d) => belongsTo(d, site))])
  const origins = new Set([...hosts].flatMap((h) => [`https://${h}`, `http://${h}`]))
  for (const raw of visited) {
    try {
      const u = new URL(raw)
      if (/^https?:$/.test(u.protocol) && siteOf(u.hostname) === site) origins.add(u.origin)
    } catch {}
  }
  return [...origins]
}

/** Recheck beside native input, after actionability waits: a payment must stay on its exact approved site. */
export function assertExpectedDomain(url: string, expected: unknown): void {
  if (expected === undefined) return
  let actual = ''
  try { actual = new URL(url).hostname.toLowerCase().replace(/^www\./, '') } catch {}
  if (typeof expected !== 'string' || !expected || actual !== expected.toLowerCase().replace(/^www\./, '')) throw new Error(t('agentProfile.siteChanged'))
}

/** Card fields often live in a payment provider's iframe on the merchant's page. */
export const PAYMENT_FRAMES = ['stripe.com', 'stripecdn.com', 'braintreegateway.com', 'braintree-api.com', 'adyen.com', 'checkout.com', 'paypal.com', 'squareup.com', 'mercadopago.com', 'recurly.com', 'chargebee.com']

/**
 * Which hosts a vault secret may be written into, on the page whose site she approved (`expected`).
 *
 * A login goes only to that exact site (www. aside), page and frame alike: a password saved for example.com is never
 * written into a frame of other.example.com, whose own script would read it (someone else's content on a subdomain,
 * or a subdomain taken over). The Cofre saves logins per exact site for the same reason (server/src/services/sites.ts).
 * A card may also go to the site's own subdomains and to a known payment provider's frame.
 */
export function secretHosts(kind: unknown, expected: unknown): { exact: boolean; allowed: string[] } {
  const site = typeof expected === 'string' ? expected.trim().toLowerCase().replace(/^www\./, '') : ''
  if (!site) return { exact: true, allowed: [] }
  return kind === 'card' ? { exact: false, allowed: [site, ...PAYMENT_FRAMES] } : { exact: true, allowed: [site] }
}

/** `host` (a page's or a frame's, www. aside) is one of those hosts. The same rule runs inside the frame (agent-browser.ts `fill`). */
export function secretHostAllowed(host: string, rule: { exact: boolean; allowed: string[] }): boolean {
  const h = String(host ?? '').toLowerCase().replace(/^www\./, '')
  if (!h) return false
  return rule.exact ? rule.allowed.includes(h) : rule.allowed.some((d) => h === d || h.endsWith(`.${d}`))
}
