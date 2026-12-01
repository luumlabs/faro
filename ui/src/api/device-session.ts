import type { Pairing } from './platform.ts'

export const sessionKey = 'pairedDevice.v1'
export interface DeviceSession { pairing: Pairing; token: string }
interface Items {
  getItem(options: { key: string }): Promise<{ value: string | null }>
  setItem(options: { key: string; value: string }): Promise<void>
  removeItem(options: { key: string }): Promise<void>
}

/** Read the session and upgrade an older installation while the caller holds the pairing queue. */
export async function readDeviceSession(items: Items, legacyCache: () => Pairing | null): Promise<DeviceSession | null> {
  const { value } = await items.getItem({ key: sessionKey })
  if (value !== null && value !== undefined) {
    const record = decode<DeviceSession>(value)
    return record && typeof record.token === 'string' && record.token && endpoint(record.pairing) ? record : null
  }
  const { value: token } = await items.getItem({ key: 'deviceToken' })
  if (!token) return null
  const cache = legacyCache()
  const kept = await items.getItem({ key: 'pairing' })
  const secure = kept.value ? decode<Pairing>(kept.value) : null
  if (kept.value != null && !endpoint(secure)) return null
  if (secure && cache && (endpoint(secure) !== endpoint(cache) || (secure.publicKey && cache.publicKey && secure.publicKey !== cache.publicKey))) {
    // A legacy write stopped between its two items. No base can safely be inferred for this bearer.
    return null
  }
  const pairing = secure ?? cache
  if (!pairing || !endpoint(pairing)) return null
  const session = { token, pairing }
  await writeDeviceSession(items, session)
  return session
}

function decode<T>(value: string): T | null {
  try { return JSON.parse(value) } catch { return null }
}

function endpoint(pairing: Pairing | null | undefined) {
  if (pairing?.mode === 'direct') {
    try {
      const url = new URL(pairing.url ?? `http://${pairing.host}:${pairing.port}`)
      return ['http:', 'https:'].includes(url.protocol) ? url.origin : null
    } catch { return null }
  }
  if (pairing?.mode === 'tailscale' && typeof pairing.host === 'string' && pairing.host && Number.isInteger(pairing.port) && pairing.port > 0 && pairing.port <= 65535) {
    return `tailscale://${pairing.host.toLowerCase().replace(/\.$/, '')}:${pairing.port}`
  }
  return null
}

export async function writeDeviceSession(items: Items, session: DeviceSession) {
  await items.setItem({ key: sessionKey, value: JSON.stringify(session) })
  // Older versions wrote two items. The committed record wins even if this cleanup is interrupted.
  await Promise.allSettled(['deviceToken', 'pairing'].map(key => items.removeItem({ key })))
}

export async function clearDeviceSession(items: Items) {
  // A failed deletion must never resurrect an earlier pairing on the next launch.
  await items.removeItem({ key: 'deviceToken' })
  await items.removeItem({ key: 'pairing' })
  await items.removeItem({ key: sessionKey })
}
