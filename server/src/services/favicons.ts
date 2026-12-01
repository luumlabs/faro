import { isIP } from 'node:net'

/** A public hostname ("fortune.com", "www.bbc.co.uk"), lowercased; undefined for IPs, ports, paths and local names. */
export function faviconDomain(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!s || s.length > 253 || /[\s/:@?#\\%[\]]/.test(s)) return undefined
  let host: string
  try {
    host = new URL(`https://${s}/`).hostname
  } catch {
    return undefined
  }
  if (isIP(host)) return undefined
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(host)) return undefined
  if (/(^|\.)(localhost|local|internal|home\.arpa|ts\.net|test|invalid|onion)$/.test(host)) return undefined
  return host
}
