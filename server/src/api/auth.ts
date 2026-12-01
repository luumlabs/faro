import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { id, log, now, sha256, token, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * Who is calling:
 *  - desktop: the Electron app, holding the admin token it generated when it started this server.
 *  - device:  a paired phone, holding a device token issued at pairing. Its Secure Enclave public key signs
 *             approvals of money and credentials.
 * Every API call needs one of the two, whatever network it arrives from (localhost or the tailnet proxy).
 * The desktop's Touch ID confirmation arrives as a separate strong token that only Electron's main process
 * has, never the renderer.
 *
 * Where a request comes from (see `via`): the server only listens on 127.0.0.1, so the iPhone's requests arrive
 * through faro-tsnet, which stamps them with the peer's tailnet identity (X-Faro-Tailnet-User/-Node/-Addr) and
 * with the proxy key the desktop generated at launch and handed to both of us (faro-tsnet on its stdin, this
 * server over IPC; never argv or the environment). Any other local process could send those identity headers
 * too, so they are believed only next to the right key, and tailnet headers without it are refused outright.
 * The desktop's own tokens never leave the Mac: over the tailnet only paired devices are accepted.
 *
 * Device tokens (docs/jueces/20-auditoria-seguridad.md):
 *  - A phone paired over the tailnet is only accepted over the tailnet: its token is useless to a process on the
 *    Mac. A device paired before this existed is bound the same way the first time it is used after the update. The tailnet node it uses is remembered and shown in Ajustes › Conexiones; a change of node (the app was
 *    reinstalled) is announced on the Mac, not refused, so the phone stays paired.
 *  - A token unused for DEVICE_IDLE_DAYS expires. Every request renews it, so a phone in use never notices.
 *  - Re-pairing revokes what it replaces (the phone's previous token, older rows of the same tailnet node) the first
 *    time the new token is used: if the answer to the pairing is lost on the way, the old pairing keeps working.
 *  - Why a token was refused travels with the 401 (`code`): only 'revoked' and 'expired' make a phone forget its
 *    pairing; anything else (a timeout, a hiccup) is retried calmly.
 *
 * Pairing codes carry their mode: a 'tailscale' code can only be redeemed through faro-tsnet (the phone), never by
 * a process on the Mac that read it from the pasteboard; a 'direct' code (the Simulator) works locally.
 */

/** How long the address of a video or a sound in the chat works once it is given (Auth.mediaToken). */
export const MEDIA_LINK_MS = 20 * 60_000

/** Headers faro-tsnet sets on every request it forwards (and strips from what peers send). */
export const TAILNET_HEADERS = ['x-faro-proxy-key', 'x-faro-tailnet-user', 'x-faro-tailnet-node', 'x-faro-tailnet-addr', 'x-faro-via'] as const

/** A paired device that has not reached the Mac for this long must pair again (sliding: each use renews it). */
export const DEVICE_IDLE_DAYS = 90

/**
 * A phone that has not reached this Mac for DEVICE_IDLE_DAYS expires even if it never presents its token again: the
 * check on presentation (Auth.check, the push fetcher) never runs for one that is gone, so the lists and the push
 * dispatch ask here before they read the paired phones.
 */
export function expireIdleDevices(db: Db): void {
  const rows = db.all<{ id: string; last_seen_at: string | null; created_at: string }>('SELECT id, last_seen_at, created_at FROM devices WHERE revoked = 0')
  let changed = 0
  for (const r of rows) {
    const last = Date.parse(r.last_seen_at ?? r.created_at)
    if (Number.isFinite(last) && Date.now() - last > DEVICE_IDLE_DAYS * 86_400_000) changed += Number(db.run("UPDATE devices SET revoked = 1, revoked_at = ?, revoked_reason = 'expired' WHERE id = ? AND revoked = 0", now(), r.id).changes)
  }
  if (changed) bus.publish({ type: 'devices.updated' })
}

/** The tailnet device behind a request, as faro-tsnet saw it (WhoIs): login, MagicDNS name and tailnet IP. */
export interface TailnetPeer {
  user: string
  node: string
  addr: string
}

/**
 * How a request reached the server:
 *  - local:   straight to 127.0.0.1 (the Mac app, the agents' browser, scripts), with no tailnet headers.
 *  - tailnet: through faro-tsnet, proven by the proxy key; only then do the identity headers mean anything.
 *  - forged:  tailnet headers without the right key: a local process posing as a tailnet peer. Refused.
 */
export type Via = { kind: 'local' } | { kind: 'tailnet'; peer: TailnetPeer } | { kind: 'forged' }

export type Principal =
  | { kind: 'desktop'; strong: boolean }
  | { kind: 'device'; deviceId: string; name: string; publicKey: string | null }

/**
 * Why a token was refused. 'revoked' (removed from the Mac, replaced by a new pairing) and 'expired' (unused for
 * DEVICE_IDLE_DAYS) are final; 'unknown' is a token this Mac never issued or one used from the wrong network.
 */
export type Refusal = 'revoked' | 'expired' | 'unknown'

/** What a 401 says, in words a person can act on. */
export const REFUSAL_TEXT: Record<Refusal, string> = {
  revoked: 'Este dispositivo se quitó desde la Mac',
  expired: 'Este dispositivo llevaba mucho tiempo sin conectarse; vuelve a emparejarlo',
  unknown: 'No autorizado',
}

export type PairingMode = 'tailscale' | 'direct'

export interface Device {
  id: string
  name: string
  platform: string
  publicKey: string | null
  secureEnclave: boolean
  revoked: boolean
  /** Why it stopped being trusted: 'removed' (from the Mac or by itself), 'replaced' (paired again), 'expired'. */
  revokedReason: string | null
  /** The tailnet node it last reached the Mac from (MagicDNS name), when it pairs through Tailscale. */
  node: string | null
  lastSeenAt: string | null
  createdAt: string
}

/** Where a pairing attempt comes from: the limiter's key, and how it arrived. */
export interface PairingCaller {
  key: string
  via: Via
}

function parseIds(json: string): string[] {
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * The server listens on 127.0.0.1 only, and faro-tsnet rewrites Host to that address: any other Host is a web page
 * that rebound its own name to 127.0.0.1 (DNS rebinding), refused before it reaches a route.
 */
export function hostAllowed(host: string | undefined): boolean {
  if (!host) return false
  if (host.startsWith('[')) return /^\[::1\](?::\d+)?$/.test(host)
  const name = host.replace(/:\d+$/, '')
  return name === '127.0.0.1' || name === 'localhost'
}

/** Proof that this server holds `key`, for a client that wants to check who listens on the port before it talks. */
export function healthProof(key: string, nonce: string): string {
  return createHmac('sha256', key).update(`faro-health:v1:${nonce}`).digest('base64url')
}

export class Auth {
  private readonly windowKeys = new WeakMap<Socket, string>()

  /** Only the owner Unix socket can hand a connection to the HTTP server this way. */
  bindLocalWindow(socket: Socket, key: string) { this.windowKeys.set(socket, key) }

  isWindowOrigin(req: IncomingMessage) {
    return this.windowKeys.has(req.socket) && req.headers.origin === 'faro-app://localhost'
  }

  checkRequest(req: IncomingMessage, bearer: unknown, strong?: unknown): { who?: Principal; why?: Refusal } {
    const key = this.windowKeys.get(req.socket)
    if (!key) return this.check(bearer, strong, this.via(req))
    if (this.via(req).kind !== 'local' || typeof bearer !== 'string' || !same(key, bearer)) return { why: 'unknown' }
    return { who: { kind: 'desktop', strong: false } }
  }

  private failures = new Map<string, { n: number; at: number }>()

  private db: Db
  private adminToken: string
  private strongToken: string
  private bridgeToken: string
  private proxyKey: string | undefined
  /** Signs the addresses of videos and sounds (mediaToken): in this process's memory only, new at every start. */
  private mediaKey = randomBytes(32)
  /** A notice for the person (set by the API: «Nuevo dispositivo», a phone seen from another node). */
  onNotice?: (title: string, body: string) => void

  /** `proxy` is the key shared with faro-tsnet; without one (standalone server) nothing counts as the tailnet. */
  constructor(db: Db, tokens: { admin: string; strong: string; bridge: string; proxy?: string }) {
    this.db = db
    this.adminToken = tokens.admin
    this.strongToken = tokens.strong
    this.bridgeToken = tokens.bridge
    this.proxyKey = tokens.proxy && tokens.proxy.length >= 32 ? tokens.proxy : undefined
    // Said once, at startup: a key too short to trust is not used, and from then on every request that claims the
    // tailnet is refused as forged, which looks exactly like a phone that cannot connect for no reason.
    if (tokens.proxy && !this.proxyKey) {
      log.warn(`la clave del proxy (FARO_PROXY_KEY) tiene ${tokens.proxy.length} caracteres y hacen falta al menos 32: se ignora. Ninguna petición contará como llegada por la red privada, y las que traigan cabeceras X-Faro-Tailnet-* se rechazarán.`)
    }
  }

  /** Where the request came from; see `Via`. Header names arrive lower-cased; `_` counts as `-`, as in faro-tsnet. */
  via(req: IncomingMessage): Via {
    const names = Object.keys(req.headers).filter((k) => (TAILNET_HEADERS as readonly string[]).includes(k.replace(/_/g, '-')))
    if (!names.length) return { kind: 'local' }
    const h = (name: string) => {
      const v = req.headers[name]
      return typeof v === 'string' ? v : ''
    }
    // Exactly the headers faro-tsnet writes: one spelling each, and the key right.
    const key = h('x-faro-proxy-key')
    if (!this.proxyKey || !key || !same(key, this.proxyKey) || names.some((n) => n.includes('_'))) return { kind: 'forged' }
    return { kind: 'tailnet', peer: { user: h('x-faro-tailnet-user'), node: h('x-faro-tailnet-node'), addr: h('x-faro-tailnet-addr') } }
  }

  /** Rate-limit key for pairing attempts: the real tailnet peer when faro-tsnet vouches for it, else the socket. */
  pairingPeer(req: IncomingMessage): string {
    const via = this.via(req)
    if (via.kind === 'tailnet') return `tailnet:${via.peer.addr || via.peer.node || '?'}`
    return `${via.kind}:${req.socket.remoteAddress ?? '?'}`
  }

  /** `pairingPeer` plus how the request arrived: what completePairing needs. */
  pairingCaller(req: IncomingMessage): PairingCaller {
    return { key: this.pairingPeer(req), via: this.via(req) }
  }

  /** The proofs a client can check before it sends a token: HMACs of a nonce it chose, under each key we hold. */
  proofs(nonce: string): { desktop: string; proxy?: string } {
    return { desktop: healthProof(this.adminToken, nonce), ...(this.proxyKey ? { proxy: healthProof(this.proxyKey, nonce) } : {}) }
  }

  /**
   * The caller behind a token. `via` is how the request arrived (default: local): forged tailnet requests get
   * nothing, and over the tailnet only paired devices are accepted (the desktop's tokens never leave the Mac).
   */
  principalFor(bearer: unknown, strongHeader?: unknown, via: Via = { kind: 'local' }): Principal | undefined {
    return this.check(bearer, strongHeader, via).who
  }

  /** Like principalFor, and when there is no caller, why (for the 401's `code`). */
  check(bearer: unknown, strongHeader?: unknown, via: Via = { kind: 'local' }): { who?: Principal; why?: Refusal } {
    if (via.kind === 'forged') return { why: 'unknown' }
    if (typeof bearer !== 'string' || !bearer) return { why: 'unknown' }
    if (same(bearer, this.adminToken)) {
      if (via.kind === 'tailnet') return { why: 'unknown' }
      return { who: { kind: 'desktop', strong: typeof strongHeader === 'string' && same(strongHeader, this.strongToken) } }
    }
    const r = this.db.get('SELECT * FROM devices WHERE token_hash = ?', sha256(bearer))
    if (!r) return { why: 'unknown' }
    if (r.revoked) return { why: r.revoked_reason === 'expired' ? 'expired' : 'revoked' }
    // A phone that pairs through the tailnet only ever talks through it: its token in a local process is stolen.
    if (r.paired_via === 'tailnet' && via.kind !== 'tailnet') return { why: 'unknown' }
    const last = Date.parse(r.last_seen_at ?? r.created_at)
    if (Number.isFinite(last) && Date.now() - last > DEVICE_IDLE_DAYS * 86_400_000) {
      this.revoke(r.id, 'expired')
      return { why: 'expired' }
    }
    // The first use of a new pairing retires the ones it replaces (see completePairing).
    if (r.replaces) {
      for (const old of parseIds(r.replaces)) this.revoke(old, 'replaced')
      this.db.run('UPDATE devices SET replaces = NULL WHERE id = ?', r.id)
    }
    const seen = now()
    if (via.kind === 'tailnet' && via.peer.node && via.peer.node !== r.tailnet_node) {
      this.db.run("UPDATE devices SET last_seen_at = ?, tailnet_node = ?, tailnet_user = ?, paired_via = COALESCE(paired_via, 'tailnet') WHERE id = ?", seen, via.peer.node, via.peer.user || null, r.id)
      // The first node is just remembered; a different one later means the app was reinstalled (or the token
      // travelled): the person hears about it, and the phone keeps working.
      if (r.tailnet_node) this.onNotice?.(`${r.name} se conectó desde otro equipo`, say('http.vSiNoFuisteTuRevocaloEn', { v: `Ahora llega desde ${via.peer.node}.` }))
      bus.publish({ type: 'devices.updated' })
    } else if (!r.paired_via) this.db.run('UPDATE devices SET last_seen_at = ?, paired_via = ? WHERE id = ?', seen, via.kind === 'tailnet' ? 'tailnet' : 'local', r.id)
    else this.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', seen, r.id)
    return { who: { kind: 'device', deviceId: r.id, name: r.name, publicKey: r.public_key } }
  }

  /**
   * A video or a sound in the chat is played by the web view's own player (<video>, <audio>), which cannot send the
   * Authorization header. So the app, with its header, asks for an address of that one file (GET /api/files/:id/link)
   * and gives the player that. The address carries `mt`: until when it works (MEDIA_LINK_MS), which caller it was
   * given to, and an HMAC of both and of the file's id under a key that lives only in this process's memory (a
   * restart makes every address stale, and the app asks again). It opens that one file, only through GET (or HEAD)
   * /api/files/:id, and only while that file is one a tool's message handed her; the caller it names must still be
   * let in as its token would be (checkMediaToken). The server never logs a query, so the address is never written.
   */
  mediaToken(who: Principal, fileId: string, ms = MEDIA_LINK_MS): { token: string; expiresAt: number } {
    const caller = who.kind === 'desktop' ? 'mac' : who.deviceId
    const expiresAt = Date.now() + ms
    return { token: `${expiresAt}.${caller}.${this.mediaSignature(fileId, caller, expiresAt)}`, expiresAt }
  }

  private mediaSignature(fileId: string, caller: string, expiresAt: number): string {
    return createHmac('sha256', this.mediaKey).update(`faro-media:v1\n${fileId}\n${caller}\n${expiresAt}`).digest('base64url')
  }

  /**
   * The caller behind a media address of `fileId` (mediaToken), as `check` answers for a token: refused when it is of
   * another file, out of date, not signed here, or its caller would not be let in now (the Mac's, from anywhere but
   * this Mac; a device removed since; a phone paired through the tailnet, from anywhere else).
   */
  checkMediaToken(mediaToken: unknown, fileId: string, via: Via): { who?: Principal; why?: Refusal } {
    if (via.kind === 'forged' || typeof mediaToken !== 'string') return { why: 'unknown' }
    const [stamp, caller, signature, ...rest] = mediaToken.split('.')
    const expiresAt = Number(stamp)
    if (rest.length || !caller || !signature || !/^\d{1,15}$/.test(stamp ?? '') || !/^[A-Za-z0-9_-]{1,64}$/.test(caller)) return { why: 'unknown' }
    if (expiresAt <= Date.now() || expiresAt > Date.now() + MEDIA_LINK_MS + 60_000) return { why: 'unknown' }
    if (!same(signature, this.mediaSignature(fileId, caller, expiresAt))) return { why: 'unknown' }
    if (caller === 'mac') return via.kind === 'local' ? { who: { kind: 'desktop', strong: false } } : { why: 'unknown' }
    const r = this.db.get('SELECT * FROM devices WHERE id = ?', caller)
    if (!r) return { why: 'unknown' }
    if (r.revoked) return { why: r.revoked_reason === 'expired' ? 'expired' : 'revoked' }
    if (r.paired_via === 'tailnet' && via.kind !== 'tailnet') return { why: 'unknown' }
    return { who: { kind: 'device', deviceId: r.id, name: r.name, publicKey: r.public_key } }
  }

  /** The agents' browser in the desktop app connects with its own token: it cannot call the API. */
  isBridge(candidate: unknown): boolean {
    return typeof candidate === 'string' && same(candidate, this.bridgeToken)
  }

  /** The bearer of a request (Authorization: Bearer …). */
  static bearer(req: IncomingMessage): string | undefined {
    const header = req.headers.authorization
    return header?.startsWith('Bearer ') ? header.slice(7) : undefined
  }

  fromRequest(req: IncomingMessage): Principal | undefined {
    return this.authenticate(req).who
  }

  authenticate(req: IncomingMessage): { who?: Principal; why?: Refusal } {
    return this.checkRequest(req, Auth.bearer(req), req.headers['x-faro-strong'])
  }

  devices(): Device[] {
    expireIdleDevices(this.db)
    return this.db.all('SELECT * FROM devices ORDER BY created_at DESC').map((r) => ({
      id: r.id,
      name: r.name,
      platform: r.platform,
      publicKey: r.public_key,
      secureEnclave: !!r.secure_enclave,
      revoked: !!r.revoked,
      revokedReason: r.revoked_reason ?? (r.revoked ? 'removed' : null),
      node: r.tailnet_node ?? null,
      lastSeenAt: r.last_seen_at,
      createdAt: r.created_at,
    }))
  }

  revoke(deviceId: string, reason: 'removed' | 'replaced' | 'expired' = 'removed') {
    const changed = this.db.run('UPDATE devices SET revoked = 1, revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked = 0', now(), reason, deviceId).changes
    if (changed) bus.publish({ type: 'devices.updated' })
  }

  /** A one-time pairing secret, valid 10 minutes, shown as a QR code on the Mac. No mode: a legacy code. */
  startPairing(mode?: PairingMode): { secret: string; expiresAt: string; mode?: PairingMode } {
    const secret = token(24)
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
    this.db.run('DELETE FROM pairings WHERE expires_at < ?', now())
    this.db.insert('pairings', { secret_hash: sha256(secret), expires_at: expiresAt, mode })
    return { secret, expiresAt, ...(mode ? { mode } : {}) }
  }

  /**
   * Redeems a pairing code. `from` is who asks (a bare string is a local caller, as in tests). A 'tailscale' code
   * only works through faro-tsnet, and refusing it from elsewhere does not use it up, so the real phone still can.
   * `previousTokenHash`: sha256 of the token this phone had. It and older rows of the same node are revoked when the
   * new token is first used (`replaced` counts them), never before the phone surely has the new one.
   */
  completePairing(
    input: { secret: string; name: string; platform: string; publicKey?: string; secureEnclave?: boolean; previousTokenHash?: string },
    from: string | PairingCaller,
  ): { token: string; device: Device; replaced: number } {
    const caller: PairingCaller = typeof from === 'string' ? { key: from, via: { kind: 'local' } } : from
    if (caller.via.kind === 'forged') throw new UserError(say('auth.peticionDeLaRedPrivadaNo'), 403)
    const fresh = (x?: { n: number; at: number }) => (x && Date.now() - x.at < 15 * 60_000 ? x : undefined)
    const f = fresh(this.failures.get(caller.key))
    // Per caller. Tailnet peers are named by faro-tsnet and cannot vary; local callers share one key per address.
    if (f && f.n >= 8) throw new UserError(say('auth.demasiadosIntentosEsperaUnos'), 429)
    const fail = (message: string, status: number) => {
      this.failures.set(caller.key, { n: (f?.n ?? 0) + 1, at: f?.at ?? Date.now() })
      return new UserError(message, status)
    }
    const row = typeof input.secret === 'string' && input.secret ? this.db.get('SELECT * FROM pairings WHERE secret_hash = ?', sha256(input.secret)) : undefined
    if (!row || row.used || row.expires_at < now()) throw fail('Código de emparejamiento inválido o vencido. Genera uno nuevo en la Mac.', 401)
    if (row.mode === 'tailscale' && caller.via.kind !== 'tailnet') throw fail('Este código solo sirve desde tu iPhone o iPad, por tu red privada.', 403)
    const peer = caller.via.kind === 'tailnet' ? caller.via.peer : undefined
    const deviceToken = token(32)
    const deviceId = id('dev')
    const stamp = now()
    // What this pairing replaces: the phone's previous token (it sends its hash), and rows from the same tailnet
    // node (a phone that lost its token and paired again).
    const prev = typeof input.previousTokenHash === 'string' && /^[0-9a-f]{64}$/.test(input.previousTokenHash) ? input.previousTokenHash : ''
    const replaces = (this.db.all('SELECT id FROM devices WHERE revoked = 0 AND (token_hash = ? OR (tailnet_node IS NOT NULL AND tailnet_node = ?))', prev, peer?.node || '') as { id: string }[]).map((d) => d.id)
    this.db.tx(() => {
      this.db.run('UPDATE pairings SET used = 1 WHERE secret_hash = ?', row.secret_hash)
      this.db.insert('devices', {
        id: deviceId,
        name: String(input.name || 'iPhone').slice(0, 60),
        platform: String(input.platform || 'ios').slice(0, 20),
        public_key: typeof input.publicKey === 'string' ? input.publicKey : null,
        token_hash: sha256(deviceToken),
        secure_enclave: input.secureEnclave ? 1 : 0,
        paired_via: peer ? 'tailnet' : 'local',
        tailnet_node: peer?.node || null,
        tailnet_user: peer?.user || null,
        replaces: replaces.length ? JSON.stringify(replaces) : null,
        created_at: stamp,
      })
    })
    this.failures.delete(caller.key)
    bus.publish({ type: 'devices.updated' })
    return { token: deviceToken, device: this.devices().find((d) => d.id === deviceId)!, replaced: replaces.length }
  }
}
