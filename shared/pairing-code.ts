export type PairingPayload = { v: 1; m: 'tailscale'; h: string; p: number; s: string; n: string } | { v: 1; m: 'direct'; u: string; s: string; n: string }

const PREFIX = 'faro://pair?d='

const toBase64Url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

export function encodePairingCode(payload: PairingPayload): string {
  return PREFIX + toBase64Url(JSON.stringify(payload))
}

/**
 * Cómo se pide el código (`POST /api/pair/start {mode}`) y qué lleva dentro, según la red privada de la Mac: con ella
 * encendida, el nombre de la Mac en esa red (un código así solo se canjea a través de ella); sin ella, la dirección
 * local, que solo le sirve al simulador.
 */
export function pairingMode(net: { state?: string } | null | undefined): 'tailscale' | 'direct' {
  return net?.state === 'running' ? 'tailscale' : 'direct'
}

/**
 * Whether a host can only be a machine of the private network: its name there (`….ts.net`, or the short name only
 * that network resolves) or an address from its range (100.64.0.0/10). Anything else (a public name, another
 * address, a number that some resolvers read as an address) is not where a Faro lives.
 */
export function tailnetHost(value: string): boolean {
  const host = value.toLowerCase().replace(/\.$/, '')
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b, c, d] = host.split('.').map(Number) as [number, number, number, number]
    return a === 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255
  }
  if (/^[a-z][a-z0-9-]*$/.test(host)) return !/^0x[0-9a-f]+$/.test(host)
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+ts\.net$/.test(host)
}

type PairingNetwork = { state?: string; dnsName?: string; ips?: string[] }
export function pairingHost(net: PairingNetwork | null | undefined) {
  if (net?.state !== 'running') return undefined
  return [net.dnsName?.replace(/\.$/, ''), ...(net.ips ?? [])].find((h): h is string => !!h && tailnetHost(h))
}

export function tailnetPayload(host: string, secret: string): PairingPayload {
  return { v: 1, m: 'tailscale', h: host, p: 80, s: secret, n: 'Faro' }
}

export function macPairingPayload(net: PairingNetwork | null | undefined, serverUrl: string, secret: string): PairingPayload | null {
  if (pairingMode(net) === 'direct') return serverUrl ? { v: 1, m: 'direct', u: serverUrl, s: secret, n: 'Faro' } : null
  const host = pairingHost(net)
  return host ? tailnetPayload(host, secret) : null
}
