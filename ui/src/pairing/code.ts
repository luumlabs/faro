import { tailnetHost } from '../../../shared/pairing-code.ts'
export { encodePairingCode, macPairingPayload, pairingHost, pairingMode, tailnetHost, type PairingPayload } from '../../../shared/pairing-code.ts'
import type { Pairing } from '../api/platform.ts'

/*
 * El código que une un iPhone con la Mac, sin nada que se vea: solo lo que dice y si se puede creer.
 *
 * La Mac lo enseña como QR y como texto: `faro://pair?d=` + base64url(JSON). El JSON es
 *   { v: 1, m: 'tailscale', h: <nombre o IP en la red privada>, p: 80, s: <clave de un uso>, n: 'Faro' }
 * o, solo para el simulador,
 *   { v: 1, m: 'direct', u: <dirección del servidor>, s, n }.
 * No es un esquema de URL registrado: el iPhone lo lee con la cámara o lo recibe pegado.
 *
 * Aquí se escribe (la Mac), se lee y se comprueba (el iPhone), y se arma lo que el iPhone guarda y lo que manda a
 * `POST /api/pair/complete`. Sin React, sin DOM y sin palabras: lo que falla sale como `PairingCodeError.problem`
 * y la pantalla le pone la frase. Probado en ui/test/pairing-code.test.ts.
 */

/** Un código leído y comprobado. */
export type PairingCode = { mode: 'tailscale'; host: string; port: number; secret: string; name: string } | { mode: 'direct'; origin: string; host: string; secret: string; name: string }

/**
 * Por qué un código no sirve:
 *   unreadable — no es un código de Faro;
 *   secret     — no trae la clave de un uso;
 *   host       — (red privada) no trae a qué Mac ir;
 *   address    — (directo) no trae una dirección;
 *   insecure   — (directo) la dirección no es privada ni HTTPS.
 */
export type CodeProblem = 'unreadable' | 'secret' | 'host' | 'address' | 'insecure'

export class PairingCodeError extends Error {
  problem: CodeProblem
  constructor(problem: CodeProblem) {
    super(`pairing code: ${problem}`)
    this.problem = problem
  }
}

const fromBase64Url = (d: string) => new TextDecoder().decode(Uint8Array.from(atob(d.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))

/** Lo que la cámara busca: un QR cualquiera no interrumpe la lectura. */
export const looksLikeFaroCode = (text: string) => text.trim().startsWith('faro://')

/**
 * La dirección de un código directo. Manda las aprobaciones de este iPhone al servidor que nombre, así que solo vale
 * HTTPS o una dirección privada entera («10.evil.com» o «localhost.evil.com» no lo son).
 */
export function directUrl(raw: unknown): URL {
  let url: URL
  try {
    url = new URL(String(raw))
  } catch {
    throw new PairingCodeError('address')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)
  const [a, b] = v4 ? [Number(v4[1]), Number(v4[2])] : [-1, -1]
  const privateV4 = a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
  const local = host === 'localhost' || host === '::1' || privateV4 || (host.includes(':') && /^fd7a:/i.test(host)) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|ts\.net)$/i.test(host)
  if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return url
  throw new PairingCodeError('insecure')
}

/** Lee un código escaneado o pegado (entero, o solo lo que va tras `d=`) y comprueba que trae lo que hace falta. */
export function decodePairingCode(raw: string): PairingCode {
  // Pegado desde un mensaje puede venir partido en líneas: los espacios no son parte del código.
  const text = raw.replace(/\s+/g, '')
  const d = text.match(/[?&]d=([^&]+)/)?.[1] ?? text
  let payload: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fromBase64Url(d))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    payload = parsed as Record<string, unknown>
  } catch {
    throw new PairingCodeError('unreadable')
  }
  if (payload.m !== 'tailscale' && payload.m !== 'direct') throw new PairingCodeError('unreadable')
  if (typeof payload.s !== 'string' || !payload.s) throw new PairingCodeError('secret')
  const name = typeof payload.n === 'string' && payload.n.trim() ? payload.n.trim().slice(0, 60) : 'Faro'
  if (payload.m === 'tailscale') {
    if (typeof payload.h !== 'string' || !/^[a-z0-9.-]+$/i.test(payload.h)) throw new PairingCodeError('host')
    // Only a place inside the private network: a code (a QR someone else printed) cannot point the iPhone anywhere else.
    if (!tailnetHost(payload.h)) throw new PairingCodeError('insecure')
    const port = payload.p === undefined || payload.p === null ? 80 : Number(payload.p)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PairingCodeError('host')
    return { mode: 'tailscale', host: payload.h, port, secret: payload.s, name }
  }
  const url = directUrl(payload.u)
  return { mode: 'direct', origin: url.origin, host: url.host, secret: payload.s, name }
}

/** Lo que el iPhone guarda de este enlace (sin el token, que va al llavero). */
export function pairingFor(code: PairingCode, extra: { publicKey?: string; calendarStoreId?: unknown } = {}): Pairing {
  const more = { ...(extra.publicKey ? { publicKey: extra.publicKey } : {}), ...(typeof extra.calendarStoreId === 'string' ? { calendarStoreId: extra.calendarStoreId } : {}) }
  if (code.mode === 'tailscale') return { mode: 'tailscale', host: code.host, port: code.port, name: code.name, ...more }
  return { mode: 'direct', host: '', port: 0, url: code.origin, name: code.name, ...more }
}

/** El cuerpo de `POST /api/pair/complete`: la clave de un uso, quién es este iPhone y su llave nueva. */
export function pairRequest(code: PairingCode, device: { name: string; platform?: 'ios' | 'android'; publicKey: string; secureEnclave: boolean; previousTokenHash?: string }) {
  return {
    secret: code.secret,
    name: device.name.trim() || (device.platform === 'android' ? 'Android' : 'iPhone'),
    platform: device.platform ?? 'ios',
    publicKey: device.publicKey,
    secureEnclave: device.secureEnclave,
    ...(device.previousTokenHash ? { previousTokenHash: device.previousTokenHash } : {}),
  }
}

/**
 * Qué contarle mientras el iPhone entra en la red privada: se está encendiendo, falta que inicie sesión (hay una
 * dirección que abrir) o falta que apruebe este aparato. El plugin del iPhone escribe sus estados en camelCase.
 */
export type TailnetStage = 'network' | 'login' | 'approve'
export function tailnetStage(state: string | undefined, authURL: string | undefined): TailnetStage {
  if (state === 'needsMachineAuth' || state === 'needs_machine_auth') return 'approve'
  if (authURL && state !== 'running') return 'login'
  return 'network'
}
