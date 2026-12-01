import { normalizeDomain } from '../gate/policy.ts'

/*
 * The «Sitio» of a login in the Cofre. What she writes there is one or more web addresses (amazon.es) or the name of
 * a Mac app (Telegram, for mac_set_text with cofre), separated by commas. A login is filled only on the exact site
 * saved for it, never on a sibling subdomain that someone else could control.
 *
 * Some services sign in on hosts of their own: Proton signs in on account.proton.me and unlocks Pass on
 * pass.proton.me with the same password. Their families list the company's own hosts (and the names she may write,
 * which are also their Mac apps), so a login saved as «Proton Mail» or proton.me is offered on those hosts and in
 * those apps, and nowhere else.
 */

/**
 * Multi-tenant hosting suffixes under which anyone can own a subdomain (e.g. alice.github.io vs bob.github.io):
 * each tenant subdomain is its own boundary, and the bare suffix never covers any tenant.
 */
export const SHARED_HOSTING = new Set(
  'github.io gitlab.io atlassian.net myshopify.com wordpress.com blogspot.com notion.site vercel.app netlify.app pages.dev workers.dev web.app firebaseapp.com appspot.com herokuapp.com azurewebsites.net cloudfront.net amazonaws.com zendesk.com wixsite.com webflow.io glitch.me replit.app fly.dev onrender.com railway.app deno.dev surge.sh trycloudflare.com r2.dev substack.com tumblr.com sharepoint.com'.split(' '),
)

/** Common two-label public suffixes (ccTLDs) so eTLD+1 never collapses foo.co.uk and bar.co.uk into co.uk. */
const MULTI_PART_TLD = new Set(
  'co.uk org.uk ac.uk gov.uk me.uk com.au net.au org.au co.jp ne.jp or.jp com.br net.br org.br com.mx org.mx com.ar com.co com.pe com.es nom.es org.es co.nz net.nz co.in net.in org.in com.sg com.hk com.tw com.tr co.za co.kr com.cn'.split(' '),
)

interface Family {
  /** How she may write it: also the names of its Mac apps. Lowercase. */
  names: string[]
  /** Its own hosts where its sign-in or unlock pages live, the main site first. */
  hosts: string[]
}

const FAMILIES: Family[] = [
  {
    names: ['proton', 'proton mail', 'protonmail', 'proton pass', 'proton drive', 'proton calendar', 'proton account'],
    hosts: ['proton.me', 'account.proton.me', 'mail.proton.me', 'pass.proton.me', 'calendar.proton.me', 'drive.proton.me', 'docs.proton.me', 'protonmail.com', 'account.protonmail.com'],
  },
  {
    names: ['google', 'gmail', 'google account', 'cuenta de google'],
    hosts: ['google.com', 'accounts.google.com', 'mail.google.com', 'myaccount.google.com', 'gmail.com'],
  },
  {
    names: ['apple', 'apple id', 'apple account', 'icloud', 'cuenta de apple'],
    hosts: ['apple.com', 'account.apple.com', 'appleid.apple.com', 'idmsa.apple.com', 'icloud.com'],
  },
  {
    names: ['microsoft', 'microsoft account', 'outlook', 'hotmail', 'cuenta de microsoft'],
    hosts: ['microsoft.com', 'account.microsoft.com', 'login.live.com', 'login.microsoftonline.com', 'outlook.live.com', 'outlook.com', 'live.com', 'hotmail.com'],
  },
  {
    names: ['spotify'],
    hosts: ['spotify.com', 'accounts.spotify.com', 'open.spotify.com'],
  },
  {
    names: ['x', 'twitter'],
    hosts: ['x.com', 'twitter.com'],
  },
  {
    names: ['notion'],
    hosts: ['notion.so', 'notion.com'],
  },
  {
    names: ['dropbox'],
    hosts: ['dropbox.com', 'accounts.dropbox.com'],
  },
  {
    names: ['linkedin'],
    hosts: ['linkedin.com', 'auth.linkedin.com'],
  },
  {
    names: ['ebay'],
    hosts: ['ebay.com', 'signin.ebay.com', 'auth.ebay.com'],
  },
  {
    names: ['yahoo', 'yahoo mail'],
    hosts: ['yahoo.com', 'login.yahoo.com', 'mail.yahoo.com'],
  },
  {
    names: ['adobe', 'adobe account'],
    hosts: ['adobe.com', 'auth.services.adobe.com', 'account.adobe.com'],
  },
  {
    names: ['discord'],
    hosts: ['discord.com', 'discordapp.com'],
  },
  {
    names: ['facebook'],
    hosts: ['facebook.com', 'm.facebook.com', 'mbasic.facebook.com'],
  },
]

const nameKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

/** Complete human-written host tokens, never a suffix of another hostname. */
export function writtenHosts(texts: string[]): Set<string> {
  const hosts = new Set<string>()
  for (const text of texts) {
    for (const m of text.matchAll(/(?<![\p{L}\p{N}_.@-])(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63})(?![\p{L}\p{N}_.-])/giu)) {
      const parsed = parseSites(m[1])
      if (!parsed.bad.length && parsed.sites.length === 1) hosts.add(parsed.sites[0]!)
    }
  }
  return hosts
}

/** A web address as Faro keeps it (domainOf's form): no scheme, path, port or www. */
export function hostOf(s: string): string | undefined {
  return normalizeDomain(s)?.replace(/:\d+$/, '').replace(/\.$/, '') || undefined
}

const IP_OR_LOCAL = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/

/** Shared multi-tenant AWS service/region labels under amazonaws.com so a.s3.amazonaws.com never groups with b.s3.amazonaws.com. */
const AWS_SHARED_SUB = /^(?:s3(?:-[a-z0-9-]+)?|compute-\d+|elb|execute-api|lambda-url|rds|es|aoss|(?:us|eu|ap|ca|sa|me|af|il|cn)-(?:gov-)?(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d+)$/

/**
 * Registrable domain boundary (eTLD+1), respecting multi-part ccTLDs and treating each subdomain under
 * SHARED_HOSTING as its own isolated tenant boundary (bare shared suffixes return undefined).
 */
export function registrableDomain(host: string): string | undefined {
  const h = hostOf(host)
  if (!h || IP_OR_LOCAL.test(h)) return undefined
  const parts = h.split('.')
  if (parts.length < 2) return undefined
  const tail2 = parts.slice(-2).join('.')
  if (tail2 === 'amazonaws.com') {
    let i = parts.length - 3
    while (i >= 0 && AWS_SHARED_SUB.test(parts[i]!)) i--
    return i >= 0 ? parts.slice(i).join('.') : undefined
  }
  if (SHARED_HOSTING.has(tail2)) {
    // Bare shared host (github.io, vercel.app, appspot.com) has no tenant owner; <tenant>.<shared> is its own boundary.
    return parts.length >= 3 ? parts.slice(-3).join('.') : undefined
  }
  if (MULTI_PART_TLD.has(tail2)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : undefined
  }
  return tail2
}

const LABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?'
const HOST_RE = new RegExp(`^(?:localhost|\\d{1,3}(?:\\.\\d{1,3}){3}|(?:${LABEL}\\.)+(?:\\p{L}{2,63}|xn--[a-z0-9-]{1,59}))$`, 'u')

/** True when what she wrote is meant as a web address: a URL, or one word with a dot. */
function looksLikeAddress(s: string): boolean {
  const t = s.trim()
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || (!/\s/.test(t) && t.includes('.')) || /^localhost(:\d+)?$/i.test(t)
}

function familyOf(saved: string): Family | undefined {
  const key = nameKey(saved)
  const host = looksLikeAddress(saved) ? hostOf(saved) : undefined
  return FAMILIES.find((f) => f.names.includes(key) || (!!host && f.hosts.includes(host)))
}

/**
 * Reads the «Sitio» field: each entry (commas, semicolons or lines between them) is a web address or an app name.
 * `bad` holds what looks like an address but isn't one («gmail..com»), for the form to say so.
 */
export function parseSites(input: unknown): { sites: string[]; bad: string[] } {
  const sites: string[] = []
  const bad: string[] = []
  for (const raw of String(input ?? '').split(/[,;\n]+/)) {
    const entry = raw.trim().replace(/\s+/g, ' ')
    if (!entry) continue
    let site: string | undefined
    if (looksLikeAddress(entry)) {
      const host = hostOf(entry)
      if (host && HOST_RE.test(host)) site = host
      else bad.push(entry)
    } else if (entry.length <= 80 && !/[\p{Cc}<>"`]/u.test(entry)) site = entry
    else bad.push(entry.slice(0, 80))
    if (site && !sites.some((s) => nameKey(s) === nameKey(site))) sites.push(site)
  }
  return { sites: sites.slice(0, 20), bad }
}

/** The web hosts a saved site stands for: its family's, or the address itself (an app name stands for none). */
export function webHosts(saved: string): string[] {
  const family = familyOf(saved)
  if (family) return family.hosts
  if (!looksLikeAddress(saved)) return []
  const host = hostOf(saved)
  return host ? [host] : []
}

/** A login saved for `saved` may be filled on `domain`: exactly that site, or one of its service's own hosts. */
export function siteCovers(saved: string, domain: string | undefined): boolean {
  const host = domain ? hostOf(domain) : undefined
  return !!host && webHosts(saved).includes(host)
}

/**
 * Saved for a parent of `domain` (amazon.es for shop.amazon.es): for the «add it» note and related suggestions.
 * Never a sibling: acme-soporte.auth0.com is not near acme.auth0.com, as two tenants of one provider can be two
 * strangers, and no list of such providers is ever complete. Nor a parent that is no one's own domain: a public suffix
 * or a shared hosting one saved bare (co.uk, github.io, s3.amazonaws.com; registrableDomain), whose subdomains are
 * other people's sites.
 */
export function siteNear(saved: string, domain: string | undefined): boolean {
  const host = domain ? hostOf(domain) : undefined
  if (!host) return false
  return webHosts(saved).some((h) => (host === h || host.endsWith(`.${h}`)) && !!registrableDomain(h))
}

/**
 * Saved for the service `domain` is a host of: the page is one of the hosts of the service Faro knows the saved site to
 * be (its family: google.com, accounts.google.com, mail.google.com…), or under one of them (ads.google.com). Only for a
 * service whose hosts Faro knows: under any other site a subdomain may be someone else's, another tenant of the
 * provider she has her account with (otro.neocities.org under neocities.org), which nothing here can tell apart from a
 * host of her own. What tells her to add a host to her login (tools/browser.ts) goes by this.
 */
export function sameService(saved: string, domain: string | undefined): boolean {
  const host = domain ? hostOf(domain) : undefined
  const family = familyOf(saved)
  return !!host && !!family && family.hosts.some((h) => (host === h || host.endsWith(`.${h}`)) && !!registrableDomain(h))
}

/** A login saved for `saved` belongs to this Mac app (its name or bundle id, or its service's names). */
export function appCovers(saved: string, app: { name?: string; bundleId?: string | null }): boolean {
  const names = [app.bundleId, app.name].filter((x): x is string => !!x).map(nameKey)
  if (names.includes(nameKey(saved))) return true
  const family = familyOf(saved)
  return !!family && names.some((n) => family.names.includes(n))
}

/** Neither a web address nor a known service: an app name (or a typo), which no web page will ever match. */
export function isAppName(saved: string): boolean {
  return webHosts(saved).length === 0
}
