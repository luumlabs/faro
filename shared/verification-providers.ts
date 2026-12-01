/*
 * The human-verification providers, in one place for both sides:
 *  - the server uses it to recognise a barrier (services/browser-verification.ts, challenge-verdict.ts);
 *  - the desktop uses it to know what Faro never touches (desktop/src/agent-browser.ts): no script, no attribute, no
 *    observer and no cursor inside a provider's frame or inside a document its own site marked as a challenge.
 *
 * Only hosts and one response header: never page text, never a value read from the page.
 */

const PROVIDER_HOST = /(^|\.)(recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|captcha-delivery\.com)$/
const GOOGLE = /(^|\.)google\.com$/

/** The provider's host when `raw` is one of its challenge frames; undefined for anything else (and for a bad URL). */
export function verificationProviderHost(raw: string | undefined | null): string | undefined {
  try {
    const u = new URL(String(raw ?? ''))
    const host = u.hostname.toLowerCase()
    if (PROVIDER_HOST.test(host) || (GOOGLE.test(host) && u.pathname.startsWith('/recaptcha'))) return host
  } catch {}
  return undefined
}

/** The distinct provider hosts among some frame URLs (a page's own frames are never challenge frames). */
export function verificationProviderHosts(frameUrls: readonly (string | undefined | null)[] | undefined): string[] {
  const hosts: string[] = []
  for (const raw of frameUrls ?? []) {
    const host = verificationProviderHost(raw)
    if (host) hosts.push(host)
  }
  return [...new Set(hosts)]
}

/** Who says a document is a challenge. Today only Cloudflare documents a header for it. */
export type ChallengeMark = 'cloudflare'

/**
 * Cloudflare answers with its own challenge page instead of the site's and says so, in any language:
 * `cf-mitigated: challenge` («challenge is the only valid value», developers.cloudflare.com → Detect a Challenge Page
 * response). Header names are matched without case; a list value counts when any of its items is exactly `challenge`.
 */
export function challengeMark(headers: Record<string, string | string[] | undefined> | undefined | null): ChallengeMark | undefined {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() !== 'cf-mitigated') continue
    const values = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v ?? '').split(','))
    if (values.some((v) => v.trim().toLowerCase() === 'challenge')) return 'cloudflare'
  }
  return undefined
}

/** Only a mark this module can have produced is believed from a transport message. */
export function knownChallengeMark(raw: unknown): ChallengeMark | undefined {
  return raw === 'cloudflare' ? 'cloudflare' : undefined
}
