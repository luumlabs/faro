/*
 * The user-agent client hints of the Chromium that is really running, on the requests Electron leaves without them.
 *
 * Measured on Electron 45.2.1 (Chromium 156), hidden window, with and without `session.setUserAgent`: scripts see the
 * true `navigator.userAgentData` and every subresource request carries `sec-ch-ua`, `sec-ch-ua-mobile` and
 * `sec-ch-ua-platform`, but document and frame navigations carry none (Electron navigates with a user-agent override
 * that has no metadata, and Chromium then blanks the hints of that request). An ordinary Chromium sends the same three
 * on its navigations, so a page saw a browser that names itself in its scripts and subresources and says nothing when
 * it asks for the document itself, or for a verification widget's frame.
 *
 * Nothing here is made up: the values are copied from a request this same browser built by itself, and they are only
 * put where it left them out. They say «Chromium» and its real version, never another browser's brand.
 */

export interface ClientHints {
  ua: string
  mobile: string
  platform: string
}

const BRANDS = /^"[^"\\]{1,40}";v="\d{1,4}"(?:, "[^"\\]{1,40}";v="\d{1,4}"){0,3}$/
const CHROMIUM = /(^|, )"Chromium";v="\d{1,4}"/
const MOBILE = /^\?[01]$/
const PLATFORM = /^"[^"\\]{1,40}"$/

const find = (headers: Record<string, string>, name: string) => Object.keys(headers).find((k) => k.toLowerCase() === name)

/** The three hints of a request Chromium filled in by itself; undefined unless all three are there and well formed. */
export function observedClientHints(headers: Record<string, string> | undefined): ClientHints | undefined {
  if (!headers) return undefined
  const ua = headers[find(headers, 'sec-ch-ua') ?? '']
  const mobile = headers[find(headers, 'sec-ch-ua-mobile') ?? '']
  const platform = headers[find(headers, 'sec-ch-ua-platform') ?? '']
  if (typeof ua !== 'string' || typeof mobile !== 'string' || typeof platform !== 'string') return undefined
  // What this browser is: Chromium. A list without it is not this browser's, whatever sent it.
  if (!BRANDS.test(ua) || !CHROMIUM.test(ua) || !MOBILE.test(mobile) || !PLATFORM.test(platform)) return undefined
  return { ua, mobile, platform }
}

/** Chromium sends its hints to secure origins only (https, and this machine in development). */
function secure(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
  } catch {
    return false
  }
}

/**
 * Completes a document or frame request that has no hint at all with the ones this browser sends everywhere else.
 * Never overwrites one that is there, never touches another kind of request. Returns whether it changed anything.
 */
export function completeClientHints(headers: Record<string, string>, known: ClientHints | undefined, url: string, resourceType: string): boolean {
  if (!known || (resourceType !== 'mainFrame' && resourceType !== 'subFrame') || !secure(url)) return false
  if (find(headers, 'sec-ch-ua') || find(headers, 'sec-ch-ua-mobile') || find(headers, 'sec-ch-ua-platform')) return false
  headers['sec-ch-ua'] = known.ua
  headers['sec-ch-ua-mobile'] = known.mobile
  headers['sec-ch-ua-platform'] = known.platform
  return true
}
