import { connect, type ClientHttp2Session } from 'node:http2'
import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { App } from '../app.ts'
import { Auth, DEVICE_IDLE_DAYS, expireIdleDevices, type Principal } from '../api/auth.ts'
import { hasVaultEditProposal } from './vault-edit-proposals.ts'
import type { Approval } from '../gate/approvals.ts'
import { bus, type FaroEvent } from '../bus.ts'
import type { Notification } from './basics.ts'
import { answerAsk, pendingDigest } from './attention.ts'
import { localDate } from './today.ts'
import { noticeSummary, upcomingNotices, type Upcoming } from './notices.ts'
import { isQuiet, lastWakeDay, nextAt, rhythm, wakeDay } from './rhythm.ts'
import { notePresence, wakeDigestKey } from './vigia.ts'
import { herIdleNow } from './activity-signal.ts'
import { log, parseJson, sha256, token, UserError } from '../util.ts'
import { language, say } from '../i18n/index.ts'

/*
 * Notices outside the app, one source of truth for every device (docs: the lead's «avisos fuera de la app»).
 *
 * attention.ts decides WHAT rings and WHEN (levels, quiet hours, the digest at waking): only notifications with
 * `alert` reach a lock screen, and nothing here re-decides that. This file decides WHERE, and that each device gets
 * a notice once:
 *
 *   - She is at the Mac (unlocked, in use in the last two minutes, Faro allowed to notify there): the Mac shows it,
 *     the iPhone does not (it waits in the app). Otherwise every device may: the Mac's Notification Center keeps it
 *     and the iPhone gets it on the lock screen. The test notice goes everywhere.
 *   - An iPhone in front gets it live (its banner); behind, the first path to claim it shows it: the app's few
 *     seconds of background, the background refresh (BGAppRefreshTask, best effort, iOS decides when), or a push.
 *     Each claim is recorded per device (`notice_deliveries`), so a background refresh never repeats what a push or
 *     the app already showed, and the app opening does not show again what the lock screen did.
 *   - Read, seen, replaced, answered or decided on one device: the others drop it (live events, the next refresh's
 *     `clear`, or a background push).
 *
 * Push (APNs) needs a paid Apple Developer account and stays off until its key is set in Ajustes (Faro sends straight
 * to Apple over HTTP/2 with the team's .p8 key, kept in Faro's secret store; no relay). Apple only ever carries a
 * generic «Faro · Nuevo aviso» and ciphertext: the notice itself is sealed with AES-256-GCM under a key only this Mac
 * and that iPhone hold (made here, handed over the paired, private tailnet channel, kept in the iPhone's Keychain);
 * the iPhone's notification service extension opens it.
 *
 * The background refresh cannot use the device token (the iPhone keeps it readable only while unlocked): each phone
 * gets a second, narrow token that can only fetch its lock-screen notices and answer a question from its buttons.
 */

const HOUR_MS = 3_600_000
/** She counts as at the Mac this long after its last report of use (the desktop reports every minute). */
const MAC_FRESH_MS = 150_000
/** The Mac's own report of «in use» means input within this many seconds (desktop/src/notifications-core.ts ACTIVE_IDLE_S). */
const MAC_ACTIVE_IDLE_S = 120
/** An iPhone counts as in front this long after it said so (the app repeats it every minute while in front). */
const PHONE_FRESH_MS = 100_000
/** How far back a lock screen catches up: older notices wait in the app. */
const CATCH_UP_MS = 24 * HOUR_MS
const CLEAR_WINDOW_MS = 72 * HOUR_MS
const KEEP_DELIVERIES_MS = 8 * 24 * HOUR_MS
/**
 * A push Apple accepted (200) is only provisional: APNs keeps a single notification for a phone that is offline (the
 * rest are coalesced away), so Apple's «accepted» does not say the lock screen showed it. The phone confirms what it
 * really showed (its next refresh or its app opening); one still unconfirmed after this long is offered again.
 */
const PUSH_CONFIRM_MS = 10 * 60_000
/** At most this many ids in one confirmation. */
const CONFIRM_MAX = 200
/** At most this many notices posted by one background refresh; the rest wait in the app. */
const FETCH_MAX = 8
/** The reminders' stand-ins each phone was handed to schedule for itself (sync), by key, with when they fire. */
const STAND_INS = 'push.standIns'
const CLEARED_STAND_INS = 'push.standInsCleared'
/**
 * The phones whose app confirms what it showed, with when it first did: only their pushes are provisional. An app
 * from before confirmations never says anything, so its pushes count as shown when Apple takes them, as they did.
 */
const CONFIRMING = 'push.confirming'
const AAD = Buffer.from('faro.push.v1')

/**
 * How a device got a notice. 'apns': Apple accepted a push (provisional: the phone has not said it showed it);
 * 'push': the phone confirmed it showed one (rows from before confirmations existed count as confirmed).
 */
export type Via = 'live' | 'fetch' | 'apns' | 'push' | 'mac' | 'elsewhere'
export type Level = 'passive' | 'active' | 'timeSensitive'

/** Where a tap goes (ui/src/api/notifications.ts Target). */
export type Target = { kind: 'today'; approvalId?: string } | { kind: 'settings'; section: string } | { kind: 'conversation'; agentId: string; conversationId: string | null; live?: boolean }

/**
 * The words of a question's own buttons, in Faro's language (ui.language), as the web view registers them: the native
 * code that posts the question while the app is closed (background refresh, push) has no other way to know it.
 */
export interface AskWords { later: string; write: string; send: string; placeholder: string; hidden: string }
export const askWords = (): AskWords => ({ later: say('push.masTarde'), write: say('push.escribeme'), send: say('push.responder'), placeholder: say('push.tuRespuesta'), hidden: say('push.unaPregunta') })

/** A notice as a lock screen shows it: only lock-screen-safe text. `tap` is what the apps' notification code reads. */
export interface LockItem {
  id: string
  kind: string
  title: string
  body: string
  level: Level
  thread: string
  tap: { noticeId?: string; approvalId?: string; askId?: string; target: Target }
  ask?: { id: string; replyPolicy?: 'text_or_choice' | 'choice_only'; options: { id: string; label: string }[]; words?: AskWords }
  at: string
}

// ── Sealing for the iPhone (AES-256-GCM, nonce ‖ ciphertext ‖ tag, CryptoKit's `combined`) ───────────────────────

export function seal(key: Buffer, value: unknown): string {
  if (key.length !== 32) throw new Error('clave de aviso inválida')
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, nonce)
  c.setAAD(AAD)
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()])
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64')
}

export function unseal<T = unknown>(key: Buffer, sealed: string): T {
  const raw = Buffer.from(sealed, 'base64')
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  d.setAAD(AAD)
  d.setAuthTag(raw.subarray(raw.length - 16))
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8')) as T
}

// ── APNs over HTTP/2, token-based (.p8) ──────────────────────────────────────────────────────────────────────

export interface ApnsKey {
  teamId: string
  keyId: string
  /** The .p8 file's text (PKCS#8 PEM, P-256). */
  p8: string
}

export interface ApnsRequest {
  token: string
  env: 'development' | 'production'
  topic: string
  pushType: 'alert' | 'background'
  priority: 5 | 10
  collapseId?: string
  /** Seconds since the epoch after which Apple drops it (0: deliver now or never). */
  expiration?: number
  payload: unknown
}

export interface ApnsResult {
  status: number
  reason?: string
  apnsId?: string
}

const APNS_ORIGIN = { production: 'https://api.push.apple.com', development: 'https://api.sandbox.push.apple.com' } as const
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

/** Checks a .p8 before it is kept: a P-256 private key, or a plain-words error. */
export function parseP8(p8: unknown): KeyObject {
  if (typeof p8 !== 'string' || !/-----BEGIN PRIVATE KEY-----/.test(p8)) throw new UserError(say('push.pegaElContenidoCompletoDel'))
  let key: KeyObject
  try {
    key = createPrivateKey({ key: p8.trim(), format: 'pem' })
  } catch {
    throw new UserError(say('push.eseArchivoP8NoSePuedeLeer'))
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new UserError(say('push.esaClaveNoEsUnaClaveDeApnsP8'))
  return key
}

/** The provider token Apple asks for: ES256 over {alg, kid}.{iss, iat}. */
export function apnsJwt(k: ApnsKey, at = Date.now()): string {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: k.keyId }))
  const claims = b64url(JSON.stringify({ iss: k.teamId, iat: Math.floor(at / 1000) }))
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: parseP8(k.p8), dsaEncoding: 'ieee-p1363' })
  return `${head}.${claims}.${b64url(sig)}`
}

/**
 * One HTTP/2 connection per APNs host, kept open (Apple asks for that), and the provider token reused for 40 minutes
 * (Apple refuses one refreshed more often than every 20, and one older than an hour). `origin` lets tests point it at
 * a fake APNs.
 */
export class ApnsClient {
  private sessions = new Map<string, ClientHttp2Session>()
  private jwt?: { value: string; at: number; keyId: string }
  private key: () => Promise<ApnsKey | null>
  private origin: (env: ApnsRequest['env']) => string

  constructor(opts: { key: () => Promise<ApnsKey | null>; origin?: (env: ApnsRequest['env']) => string }) {
    this.key = opts.key
    this.origin = opts.origin ?? ((env) => APNS_ORIGIN[env])
  }

  private session(origin: string): ClientHttp2Session {
    const open = this.sessions.get(origin)
    if (open && !open.closed && !open.destroyed) return open
    const s = connect(origin)
    s.on('error', (e) => log.warn('apns:', e.message))
    s.on('goaway', () => s.close())
    s.on('close', () => this.sessions.get(origin) === s && this.sessions.delete(origin))
    // An idle connection never keeps Faro's server alive on its own.
    s.unref()
    this.sessions.set(origin, s)
    return s
  }

  private async token(fresh = false): Promise<string> {
    const k = await this.key()
    if (!k) throw new UserError(say('push.losAvisosPushNoEstan'))
    const cacheKey = `${k.teamId}:${k.keyId}`
    if (!fresh && this.jwt && this.jwt.keyId === cacheKey && Date.now() - this.jwt.at < 40 * 60_000) return this.jwt.value
    this.jwt = { value: apnsJwt(k), at: Date.now(), keyId: cacheKey }
    return this.jwt.value
  }

  async send(r: ApnsRequest): Promise<ApnsResult> {
    let res = await this.post(r, await this.token())
    // A provider token Apple no longer takes: a new one, once.
    if (res.status === 403 && (res.reason === 'ExpiredProviderToken' || res.reason === 'InvalidProviderToken')) res = await this.post(r, await this.token(true))
    return res
  }

  private post(r: ApnsRequest, jwt: string): Promise<ApnsResult> {
    return new Promise((resolve, reject) => {
      const s = this.session(this.origin(r.env))
      const headers: Record<string, string> = {
        ':method': 'POST',
        ':path': `/3/device/${r.token}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': r.topic,
        'apns-push-type': r.pushType,
        'apns-priority': String(r.priority),
        'apns-expiration': String(r.expiration ?? 0),
        'apns-id': randomUUID(),
        'content-type': 'application/json',
      }
      if (r.collapseId) headers['apns-collapse-id'] = r.collapseId
      const req = s.request(headers)
      let status = 0
      let apnsId: string | undefined
      let text = ''
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      req.setEncoding('utf8')
      req.setTimeout(15_000, () => {
        req.close()
        done(() => reject(new Error('APNs request timed out')))
      })
      req.on('response', (h) => {
        status = Number(h[':status'] ?? 0)
        apnsId = typeof h['apns-id'] === 'string' ? h['apns-id'] : undefined
      })
      req.on('data', (c: string) => {
        if (text.length < 4096) text += c
      })
      req.on('end', () => done(() => resolve({ status: status || 599, reason: parseJson<{ reason?: string }>(text, {}).reason ?? (status ? undefined : 'NoResponse'), apnsId })))
      req.on('aborted', () => done(() => reject(new Error('APNs request aborted'))))
      req.on('close', () => done(() => reject(new Error('APNs stream closed before response'))))
      req.on('error', (err) => done(() => reject(err)))
      req.end(JSON.stringify(r.payload))
    })
  }

  close() {
    this.jwt = undefined
    for (const s of this.sessions.values()) s.close()
    this.sessions.clear()
  }

  /** Closing for good: a request still waiting for Apple ends now (rejected), not after Apple answers or 15 s pass. */
  abort() {
    this.jwt = undefined
    for (const s of this.sessions.values()) s.destroy()
    this.sessions.clear()
  }
}

// ── Where each notice goes ──────────────────────────────────────────────────────────────────────────────────

interface PushDeviceRow {
  device_id: string
  fetch_hash: string | null
  apns_token: string | null
  apns_env: string | null
  topic: string | null
  apns_error: string | null
  apns_ok_at: string | null
  state: string | null
  state_at: string | null
  fetch_at: string | null
  created_at: string
  updated_at: string
}

interface ApnsSettings {
  teamId: string
  keyId: string
  enabled: boolean
  lastError?: string | null
  lastOkAt?: string | null
}

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const ID = /^[\w:-]{1,100}$/

/** The target of a notice: the same rules as the apps' (ui/src/api/notifications.ts targetOf). */
export function targetOf(n: Pick<Notification, 'kind' | 'agentId' | 'conversationId' | 'thread'>): Target {
  if (n.kind === 'brief' || n.kind === 'digest') return { kind: 'today' }
  if (n.kind === 'connector') return { kind: 'settings', section: 'connections' }
  if (n.kind === 'test') return { kind: 'settings', section: 'general' }
  if (n.agentId && n.conversationId && n.thread?.startsWith('browser:')) return { kind: 'conversation', agentId: n.agentId, conversationId: n.conversationId, live: true }
  if (n.agentId) return { kind: 'conversation', agentId: n.agentId, conversationId: n.conversationId }
  return { kind: 'today' }
}

function money(cents?: number, currency?: string): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return ''
  try {
    return (cents / 100).toLocaleString(language().locale, { style: 'currency', currency: currency || 'EUR' })
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim()
  }
}

/** What an approval says on a lock screen: what and how much, where; never the free text (ui approvalText). */
export function approvalLockText(a: Pick<Approval, 'category' | 'tier' | 'action'> & { tool?: string }, name: string): { title: string; body: string } {
  const where = clip(a.action?.merchant || a.action?.domain, 40)
  const appName = clip(a.action?.app, 30)
  const amount = money(a.action?.amountCents, a.action?.currency)
  const site = where ? say('push.atSite', { where }) : ''
  const what: Record<string, string> = {
    payments: say('push.pay', { amount: amount ? ` ${amount}` : '', where: site }),
    credentials: say('push.password', { where: site }),
    browser_submit: say('push.submit', { where: site }),
    browser: say('push.browser', { where: site }),
    // The terminal's tools share a category: a stop is not «run a command» (as the app's own words say, ui avisos).
    messages: say('push.messages'), shell: a.tool === 'shell_stop' ? say('push.shellStop') : a.tool === 'shell_processes' ? say('push.shellList') : say('push.shell'),
    mac_sensitive: appName ? say('push.macApp', { app: appName }) : say('push.mac'),
    mac: appName ? say('push.macApp', { app: appName }) : say('push.mac'),
    apps: appName ? say('push.app', { app: appName }) : say('push.apps'),
    plugins: say('push.plugins'), mcp: say('push.mcp'), memory: say('push.memory'), tasks: say('push.tasks'),
  }
  return { title: say('push.permissionTitle', { name }), body: `${what[a.category] ?? say('push.permissionAction')}${a.tier >= 3 ? say('push.faceId') : ''}` }
}

/** The same delivery level for APNs, the Mac's live event and its catch-up summary. */
export function noticeLevel(app: Pick<App, 'db'>, n: Notification, at = new Date()): Level {
  const hush = (n.kind === 'reply' || (n.nivel == null && (n.kind === 'notice' || n.kind === 'connector'))) && isQuiet(rhythm(app.db, at).quiet, at)
  return n.urgency === 'high' ? 'timeSensitive' : hush ? 'passive' : 'active'
}
export function approvalLevel(app: Pick<App, 'db'>, a: Pick<Approval, 'tier'>, at = new Date()): Level {
  return isQuiet(rhythm(app.db, at).quiet, at) ? 'passive' : a.tier >= 3 ? 'timeSensitive' : 'active'
}
export function noticeEvent(app: Pick<App, 'db'>, event: FaroEvent): FaroEvent {
  if (event.type === 'notification' && event.notification) {
    const n = event.notification as Notification
    return { ...event, notification: { ...n, level: noticeLevel(app, n) } }
  }
  if (event.type === 'approval.created' && event.approval) {
    const a = event.approval as Approval
    return { ...event, approval: { ...a, level: approvalLevel(app, a) } }
  }
  return event
}

/** A phone scheduled by the prior build used a calendar record version; its stored instant identifies the same alarm. */
function sameStandIn(key: string, at: string, wanted: string | undefined): boolean {
  if (key === wanted) return true
  if (!wanted?.startsWith('calendar:')) return false
  const colon = wanted.lastIndexOf(':')
  const instant = Number(wanted.slice(colon + 1))
  return Number.isFinite(instant) && key.startsWith(wanted.slice(0, colon + 1)) && Date.parse(at) === instant + 60_000
}

export interface PushOptions {
  /** Tests: a fake APNs (h2c) instead of Apple's hosts. */
  apnsOrigin?: (env: ApnsRequest['env']) => string
  /** Tests: a clock, and a shorter wait before a batch of «clear» goes out. */
  clock?: () => number
  clearDelayMs?: number
  /** Tests: a controlled reply from the Mac input helper. */
  herIdle?: typeof herIdleNow
}

export class PushService {
  readonly app: App
  private apns: ApnsClient
  private clock: () => number
  private mac = { active: false, at: 0 }
  private macSequence = 0
  private herIdle: typeof herIdleNow
  private keys = new Map<string, Buffer>()
  private clearing = new Map<string, { ids: Set<string>; timer: NodeJS.Timeout }>()
  private off?: () => void
  private clearDelayMs: number
  /** Stopped (Faro closing, or a test finishing): work still in flight ends without touching the database again. */
  private stopped = false
  /** The async deliveries under way (an APNs request, a silent clear), so closing can wait for them to end. */
  private inflight = new Set<Promise<unknown>>()

  constructor(app: App, opts: PushOptions = {}) {
    this.app = app
    this.clock = opts.clock ?? Date.now
    this.herIdle = opts.herIdle ?? herIdleNow
    this.clearDelayMs = opts.clearDelayMs ?? 2000
    this.apns = new ApnsClient({ key: () => this.apnsKey(), origin: opts.apnsOrigin })
  }

  /** Still running, with its database open: what a delivery that was waiting on Apple checks before it writes. */
  private alive(): boolean {
    return !this.stopped && this.app.db.raw.isOpen
  }

  /** Runs a delivery on its own: tracked (settled() waits for it) and its errors logged, never an unhandled rejection. */
  private spawn(work: Promise<unknown>) {
    const tracked: Promise<unknown> = work
      .catch((e: any) => {
        if (this.alive()) log.warn('push:', e?.message ?? e)
      })
      .finally(() => this.inflight.delete(tracked))
    this.inflight.add(tracked)
  }

  /** Resolves when no delivery is in flight: after stop(), what Apple answers is dropped and nothing is left running. */
  async settled() {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  private nowIso() {
    return new Date(this.clock()).toISOString()
  }

  /** Follows the bus: new notices and approvals are routed, read ones leave the lock screens that got a push. */
  start(): () => void {
    this.stopped = false
    this.off ??= bus.subscribe((e: FaroEvent) => {
      // The app it belongs to has closed its database (tests open many): stop listening.
      if (!this.app.db.raw.isOpen) return void this.stop()
      try {
        if (e.type === 'notification' && e.notification) this.route(e.notification as Notification)
        else if (e.type === 'approval.created' && e.approval) this.routeApproval(e.approval as Approval)
        else if (e.type === 'notification.read' || e.type === 'notification.seen') this.gone(e.ids === 'all' ? 'all' : Array.isArray(e.ids) ? (e.ids as string[]) : [])
        else if (e.type === 'approval.decided' && (e.approval as Approval | undefined)?.id) this.gone([`apr:${(e.approval as Approval).id}`])
        else if (e.type === 'devices.updated') this.forgetRevoked()
      } catch (err: any) {
        log.warn('push:', err?.message ?? err)
      }
    })
    return () => this.stop()
  }

  stop() {
    this.stopped = true
    this.off?.()
    this.off = undefined
    for (const c of this.clearing.values()) clearTimeout(c.timer)
    this.clearing.clear()
    this.apns.abort()
  }

  // ── State the devices report ──────────────────────────────────────────────────────────────────────────

  /**
   * The Mac says whether she is using it (unlocked, input in the last two minutes). Its idle time counts the keys and
   * clicks Faro itself posts while it acts with an app in front, which happens exactly while she is away: when the
   * helper that posts them is running, it says whether the last input was hers, and a «yes» it cannot back is not kept.
   */
  setMac(active: unknown): { ok: true } | Promise<{ ok: true }> {
    const sequence = ++this.macSequence
    const at = this.clock()
    const set = (on: boolean) => {
      if (sequence === this.macSequence) this.mac = { active: on, at }
      return { ok: true as const }
    }
    const hers = active === true ? this.herIdle() : null
    return hers ? hers.then((idle) => set(!(typeof idle === 'number' && idle >= MAC_ACTIVE_IDLE_S))) : set(active === true)
  }

  /** She is at the Mac, and the Mac may show notices: the iPhone does not ring for the same thing. */
  atMac(): boolean {
    if (!this.macInUse()) return false
    const mac = this.app.db.setting<Record<string, { permission?: string }>>('notifications.devices', {}).mac
    return mac?.permission !== 'denied' && mac?.permission !== 'unsupported'
  }

  /** She is using the Mac: it said so (unlocked, a key or the trackpad in the last two minutes) and not long ago. */
  macInUse(): boolean {
    return this.mac.active && this.clock() - this.mac.at <= MAC_FRESH_MS
  }

  /** She is at one of her devices now: using the Mac, or with Faro in front on an iPhone or an iPad. */
  present(): boolean {
    return this.macInUse() || this.phones().some((p) => this.phoneInFront(p.push))
  }

  /** An iPhone app in front (or not): in front it shows its own banner and nothing goes to its lock screen. */
  setPhoneState(deviceId: string, active: unknown) {
    this.ensure(deviceId)
    this.app.db.run('UPDATE push_devices SET state = ?, state_at = ?, updated_at = ? WHERE device_id = ?', active === true ? 'active' : 'background', this.nowIso(), this.nowIso(), deviceId)
    return { ok: true }
  }

  private phoneInFront(r: PushDeviceRow | undefined): boolean {
    return r?.state === 'active' && !!r.state_at && this.clock() - Date.parse(r.state_at) < PHONE_FRESH_MS
  }

  private ensure(deviceId: string) {
    const ts = this.nowIso()
    this.app.db.run('INSERT INTO push_devices (device_id, created_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(device_id) DO NOTHING', deviceId, ts, ts)
  }

  private row(deviceId: string) {
    return this.app.db.get<PushDeviceRow>('SELECT * FROM push_devices WHERE device_id = ?', deviceId)
  }

  /**
   * Paired iPhones (not revoked; one idle for DEVICE_IDLE_DAYS expires here), with what they told this Mac about
   * notices. A phone that left without this Mac hearing (it unpaired while out of reach, or paired with another Mac)
   * never calls again, so the expiry that Auth.check applies when it does would never come: without this the Mac kept
   * pushing, with sound, to a phone that no longer opens them.
   */
  private phones(): { id: string; name: string; push?: PushDeviceRow }[] {
    expireIdleDevices(this.app.db)
    const rows = this.app.db.all<{ id: string; name: string }>('SELECT id, name FROM devices WHERE revoked = 0')
    return rows.map((d) => ({ id: d.id, name: d.name, push: this.row(d.id) }))
  }

  // ── Deliveries ────────────────────────────────────────────────────────────────────────────────────────

  private mark(device: string, notice: string, via: Via): boolean {
    return this.app.db.run('INSERT INTO notice_deliveries (device, notice, via, at) VALUES (?, ?, ?, ?) ON CONFLICT(device, notice) DO NOTHING', device, notice, via, this.nowIso()).changes > 0
  }

  /** A provisional push, unconfirmed past `stale`, becomes this refresh's own fetch (true when it was one). */
  private reoffer(device: string, notice: string, stale: string): boolean {
    return this.app.db.run("UPDATE notice_deliveries SET via = 'fetch', at = ? WHERE device = ? AND notice = ? AND via = 'apns' AND at < ?", this.nowIso(), device, notice, stale).changes > 0
  }

  private live(noticeId: string): boolean {
    if (noticeId.startsWith('apr:')) return !!this.app.db.get("SELECT 1 FROM approvals WHERE id = ? AND status = 'pending'", noticeId.slice(4))
    return !!this.app.db.get('SELECT 1 FROM notifications WHERE id = ? AND alert = 1 AND read = 0 AND seen_at IS NULL AND replaced_by IS NULL', noticeId)
  }

  /** Only server-issued notification and approval identifiers can be reconciled against their current rows. */
  retiredMacNotices(ids: unknown): string[] {
    if (!Array.isArray(ids)) return []
    const known = ids.slice(0, 200).filter((id): id is string =>
      typeof id === 'string' && ID.test(id) && (id.startsWith('ntf_') || id.startsWith('apr:')))
    return [...new Set(known)].filter(id => !this.live(id))
  }

  /**
   * A device's app is about to show these on its lock screen (or, for the Mac, in Notification Center): the ones it
   * may show are recorded as delivered there and returned; the others were already shown there, went elsewhere,
   * or are no longer worth showing.
   */
  claim(who: Principal, ids: unknown, force = false): string[] {
    const device = who.kind === 'desktop' ? 'mac' : who.deviceId
    const via: Via = who.kind === 'desktop' ? 'mac' : 'live'
    const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && ID.test(x)).slice(0, 50) : []
    return list.filter((x) => (force || this.live(x)) && this.mark(device, x, via))
  }

  /**
   * The refresh claimed these notices before the phone had them. If its connection ended before the answer was
   * written (it gave up waiting, or iOS took its time back), nothing was posted: they go back to being offered.
   */
  releaseIfLost(deviceId: string, items: readonly { id: string }[], res: Pick<ServerResponse, 'once' | 'writableFinished' | 'destroyed'>) {
    if (!items.length) return
    const release = () => {
      for (const item of items) this.app.db.run("DELETE FROM notice_deliveries WHERE device = ? AND notice = ? AND via = 'fetch'", deviceId, item.id)
    }
    // Already gone when the handler runs (the phone's 8 s ran out while the Mac was busy): nothing will reach it.
    if (res.destroyed) return release()
    res.once('close', () => {
      if (!res.writableFinished) release()
    })
  }

  /** A push still unconfirmed this long after Apple took it is offered again (see PUSH_CONFIRM_MS). */
  private staleBefore(): string {
    return new Date(this.clock() - PUSH_CONFIRM_MS).toISOString()
  }

  /**
   * The phone says which pushes it really showed (the extension's own record and what its lock screen holds, read by
   * the app or its background refresh): they stop being provisional, and are never offered again. Only this phone's
   * own provisional rows change; an id it was never pushed is ignored.
   */
  confirm(deviceId: string, ids: unknown): number {
    if (!Array.isArray(ids)) return 0
    // Even with nothing to confirm yet, it says its app confirms: its pushes are provisional from now on.
    const confirming = this.app.db.setting<Record<string, string>>(CONFIRMING, {})
    if (!confirming[deviceId]) this.app.db.setSetting(CONFIRMING, { ...confirming, [deviceId]: this.nowIso() })
    const list = ids.filter((x): x is string => typeof x === 'string' && ID.test(x)).slice(0, CONFIRM_MAX)
    let n = 0
    for (const id of list) n += Number(this.app.db.run("UPDATE notice_deliveries SET via = 'push' WHERE device = ? AND notice = ? AND via = 'apns'", deviceId, id).changes)
    return n
  }

  /**
   * What this device showed outside the app lately: the app does not announce it again when it opens. A push that
   * Apple took but the phone never confirmed, past PUSH_CONFIRM_MS, is not counted (it may never have been shown:
   * the app then says it itself). `provisional` are the ones still waiting for their confirmation: counted as shown
   * for now, but not for good.
   */
  deliveredState(who: Principal, hours = 48): { ids: string[]; provisional: string[] } {
    const device = who.kind === 'desktop' ? 'mac' : who.deviceId
    const since = new Date(this.clock() - Math.min(72, Math.max(1, hours)) * HOUR_MS).toISOString()
    const rows = this.app.db.all<{ notice: string; via: string; at: string }>("SELECT notice, via, at FROM notice_deliveries WHERE device = ? AND via != 'elsewhere' AND at >= ? ORDER BY at DESC LIMIT 300", device, since)
    const stale = this.staleBefore()
    const counted = rows.filter((r) => !(r.via === 'apns' && r.at < stale))
    return { ids: counted.map((r) => r.notice), provisional: counted.filter((r) => r.via === 'apns').map((r) => r.notice) }
  }

  /** What this device showed outside the app lately (see deliveredState). */
  delivered(who: Principal, hours = 48): string[] {
    return this.deliveredState(who, hours).ids
  }

  /** A new notice: where it may ring. Only what attention.ts let ring (`alert`) ever reaches a lock screen. */
  private route(n: Notification) {
    if (!n.alert || n.read) return
    const item = this.noticeItem(n)
    this.dispatch(item, n.kind === 'test', n)
  }

  private routeApproval(a: Approval) {
    if (a.status !== 'pending') return
    this.dispatch(this.approvalItem(a), false)
  }

  private dispatch(item: LockItem, everywhere: boolean, n?: Notification) {
    const atMac = !everywhere && this.atMac()
    for (const p of this.phones()) {
      // The real notice of a reminder whose stand-in this phone keeps scheduled: the stand-in leaves (a silent push),
      // and a stand-in that already rang is not rung over again.
      const standIns = n ? this.standIns(p.id, n) : []
      this.replacedStandIns(p.id, standIns.map((s) => s.id))
      if (this.phoneInFront(p.push)) continue
      if (atMac) {
        this.mark(p.id, item.id, 'elsewhere')
        continue
      }
      // Provisional only for a phone whose app confirms (CONFIRMING): one that never will keeps Apple's 200 as shown.
      const via = this.app.db.setting<Record<string, string>>(CONFIRMING, {})[p.id] ? 'apns' : 'push'
      if (p.push?.apns_token && this.pushOn() && this.mark(p.id, item.id, via)) this.spawn(this.sendAlert(p.id, standIns.some((s) => s.rang) ? { ...item, level: 'passive' } : item, standIns.map((s) => s.id)))
    }
  }

  /** The reminders' stand-ins this phone was handed (sync), kept two days past their time. */
  private noteHanded(deviceId: string, list: Upcoming[]) {
    const all = this.app.db.setting<Record<string, Record<string, string>>>(STAND_INS, {})
    const since = this.clock() - 48 * HOUR_MS
    const mine = Object.fromEntries(Object.entries(all[deviceId] ?? {}).filter(([, at]) => Date.parse(at) >= since))
    for (const u of list) mine[u.key] = u.at
    this.app.db.setSetting(STAND_INS, { ...all, [deviceId]: mine })
  }

  /** A real reminder replaces its own key; a real morning summary replaces this day's summary only. */
  private standIns(deviceId: string, n: Pick<Notification, 'standIn' | 'kind' | 'createdAt'>): { id: string; rang: boolean }[] {
    const day = localDate(new Date(n.createdAt))
    return Object.entries(this.app.db.setting<Record<string, Record<string, string>>>(STAND_INS, {})[deviceId] ?? {})
      .filter(([key, at]) => sameStandIn(key, at, n.standIn) || ((n.kind === 'brief' || (n.kind === 'digest' && n.standIn === `summary:${day}`)) && /^(brief|digest):/.test(key) && localDate(new Date(at)) === day))
      .map(([key, at]) => ({ id: `sched:${key}`, rang: Date.parse(at) <= this.clock() }))
  }

  private replacedStandIns(deviceId: string, ids: string[], notify = true) {
    if (!ids.length) return
    const all = this.app.db.setting<Record<string, Record<string, number>>>(CLEARED_STAND_INS, {})
    const mine = Object.fromEntries(Object.entries(all[deviceId] ?? {}).filter(([, at]) => at >= this.clock() - CLEAR_WINDOW_MS))
    for (const id of ids) mine[id] = this.clock()
    this.app.db.setSetting(CLEARED_STAND_INS, { ...all, [deviceId]: mine })
    if (notify) this.clearOn(deviceId, ids)
  }

  // ── The background refresh (and the app's few seconds behind) ──────────────────────────────────────────

  private noticeItem(n: Notification): LockItem {
    const ask = (n.kind === 'ask' || n.kind === 'digest') && n.ask?.id && !hasVaultEditProposal(this.app.db, n.ask.id) ? { id: n.ask.id, ...(n.ask.replyPolicy ? { replyPolicy: n.ask.replyPolicy } : {}), options: n.ask.options.map((o) => ({ id: o.id, label: clip(o.label, 40) })), words: askWords() } : undefined
    // An answer she waited for that is ready at night is there when she looks, without a sound (as an approval is).
    // The same for what Faro says about itself (a routine that failed, one cut short, a connector to sign in again): it
    // has no level of its own, so triage never held it, and it must not ring during her quiet hours either.
    return {
      id: n.id,
      kind: n.kind,
      title: n.title,
      body: n.preview || '',
      level: noticeLevel(this.app, n, new Date(this.clock())),
      thread: 'faro',
      tap: { noticeId: n.id, ...(ask ? { askId: ask.id, ...(ask.replyPolicy ? { replyPolicy: ask.replyPolicy } : {}) } : {}), target: targetOf(n) },
      ...(ask ? { ask } : {}),
      at: n.createdAt,
    }
  }

  private approvalItem(a: Approval): LockItem {
    const name = this.app.agents.list().find((x) => x.id === a.agentId)?.name ?? 'Faro'
    const t = approvalLockText(a, name)
    return {
      id: `apr:${a.id}`,
      kind: 'approval',
      title: t.title,
      body: t.body,
      // Approvals wait for her at night without waking her: on the lock screen, silently.
      level: approvalLevel(this.app, a, new Date(this.clock())),
      thread: 'faro',
      tap: { approvalId: a.id, target: { kind: 'today', approvalId: a.id } },
      at: a.createdAt,
    }
  }

  /**
   * Who a background refresh is: its narrow token, from the network it paired through. The narrow token is the same
   * pairing as the phone's full one, so it lives as long: unused for DEVICE_IDLE_DAYS the phone must pair again
   * (api/auth.ts), and every refresh or lock-screen answer counts as the phone being in use. Without this a phone
   * left in a drawer kept reading notices for ever, and one only ever used from the lock screen expired while in use.
   */
  fetcher(req: IncomingMessage, auth: Auth): string {
    const bearer = Auth.bearer(req)
    const r = bearer
      ? this.app.db.get<{ device_id: string; revoked: number; paired_via: string | null; last_seen_at: string | null; created_at: string }>(
          'SELECT p.device_id, d.revoked, d.paired_via, d.last_seen_at, d.created_at FROM push_devices p JOIN devices d ON d.id = p.device_id WHERE p.fetch_hash = ?',
          sha256(bearer),
        )
      : undefined
    if (!r || r.revoked) throw new UserError(say('push.noAutorizado'), 401)
    if (r.paired_via === 'tailnet' && auth.via(req).kind !== 'tailnet') throw new UserError(say('push.noAutorizado'), 401)
    // The same clock as the full token's check (Auth.check), not this service's own (tests move that one).
    const last = Date.parse(r.last_seen_at ?? r.created_at)
    if (Number.isFinite(last) && Date.now() - last > DEVICE_IDLE_DAYS * 86_400_000) {
      auth.revoke(r.device_id, 'expired')
      throw new UserError(say('push.noAutorizado'), 401)
    }
    this.app.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', new Date().toISOString(), r.device_id)
    return r.device_id
  }

  /**
   * One background refresh of an iPhone: the notices it may put on its lock screen now (claimed for it), the ones it
   * showed that are no longer live (to remove), the badge, and what it should keep scheduled with the app closed.
   */
  sync(deviceId: string, opts: { claim?: boolean; background?: boolean; confirm?: unknown } = {}) {
    const at = this.clock()
    this.ensure(deviceId)
    // What the phone showed since its last call counts before anything is offered: a push it did show is not sent again.
    if (opts.confirm !== undefined) this.confirm(deviceId, opts.confirm)
    if (opts.background) this.app.db.run('UPDATE push_devices SET fetch_at = ?, updated_at = ? WHERE device_id = ?', this.nowIso(), this.nowIso(), deviceId)
    this.app.db.run('DELETE FROM notice_deliveries WHERE at < ?', new Date(at - KEEP_DELIVERIES_MS).toISOString())
    const notices: LockItem[] = []
    const replaced: string[] = []
    if (opts.claim !== false) {
      // Only what came after this phone set up its lock screen, and at most a day back.
      const registered = this.row(deviceId)?.created_at ?? ''
      const since = [new Date(at - CATCH_UP_MS).toISOString(), registered].sort().at(-1)!
      // Not offered yet, or a push Apple took that the phone never confirmed showing (it may have been coalesced away
      // while the phone was offline): that one goes again, once, as a fetch.
      const stale = this.staleBefore()
      const rows = this.app.db
        .all<{ id: string }>(
          "SELECT n.id FROM notifications n WHERE n.alert = 1 AND n.read = 0 AND n.seen_at IS NULL AND n.replaced_by IS NULL AND n.created_at >= ? AND NOT EXISTS (SELECT 1 FROM notice_deliveries d WHERE d.device = ? AND d.notice = n.id AND NOT (d.via = 'apns' AND d.at < ?)) ORDER BY n.created_at",
          since,
          deviceId,
          stale,
        )
        .map((r) => this.app.notifications.get(r.id))
        .filter((n): n is Notification => !!n)
      const approvals = this.app.approvals.list('pending').filter((a) => a.createdAt >= since && !this.app.db.get("SELECT 1 FROM notice_deliveries d WHERE d.device = ? AND d.notice = ? AND NOT (d.via = 'apns' AND d.at < ?)", deviceId, `apr:${a.id}`, stale))
      const items = [...rows.map((n) => ({ item: this.noticeItem(n), n })), ...approvals.map((a) => ({ item: this.approvalItem(a), n: undefined }))].sort((a, b) => (a.item.at < b.item.at ? -1 : 1)).slice(-FETCH_MAX)
      for (const { item, n } of items) {
        if (!this.reoffer(deviceId, item.id, stale) && !this.mark(deviceId, item.id, 'fetch')) continue
        // A reminder's real notice takes the place of its stand-in: posted silently if the stand-in already rang.
        const standIns = n ? this.standIns(deviceId, n) : []
        replaced.push(...standIns.map((s) => s.id))
        this.replacedStandIns(deviceId, standIns.map((s) => s.id), false)
        notices.push(standIns.some((s) => s.rang) ? { ...item, level: 'passive' } : item)
      }
    }
    const upcoming = this.upcoming()
    this.noteHanded(deviceId, upcoming)
    const cleared = Object.entries(this.app.db.setting<Record<string, Record<string, number>>>(CLEARED_STAND_INS, {})[deviceId] ?? {})
      .filter(([, at]) => at >= this.clock() - CLEAR_WINDOW_MS).map(([id]) => id)
    return { notices, clear: [...new Set([...this.toClear(deviceId), ...replaced, ...cleared])], badge: noticeSummary(this.app).badge, upcoming, at: this.nowIso() }
  }

  /** What this device showed outside the app that is no longer live (read, seen, replaced, answered, decided). */
  private toClear(device: string): string[] {
    const since = new Date(this.clock() - CLEAR_WINDOW_MS).toISOString()
    return this.app.db
      .all<{ notice: string }>("SELECT notice FROM notice_deliveries WHERE device = ? AND via != 'elsewhere' AND at >= ? ORDER BY at DESC LIMIT 200", device, since)
      .map((r) => r.notice)
      .filter((x) => !this.live(x))
      .slice(0, 100)
  }

  /**
   * What the iPhone keeps scheduled for itself: the reminders and the morning brief (notices.ts), and, when nothing
   * is scheduled for the morning and something already waits for her, a stand-in for the digest at her waking time
   * («Mientras dormías»), so it reaches her even if no refresh runs overnight. The real digest replaces it.
   */
  upcoming(): Upcoming[] {
    const at = new Date(this.clock())
    const list = upcomingNotices(this.app, at)
    try {
      const r = rhythm(this.app.db, at)
      let wake = nextAt(r.netAt, at)
      // A wake day whose digest already went out needs no stand-in: the phone dropped it, and listing it again
      // would ring a second «Mientras dormías» at the net time.
      for (let i = 0; i < 2; i++) {
        const day = wakeDay(r.quiet, new Date(wake.getTime() + 60_000))
        if (day !== lastWakeDay(this.app.db) && !this.app.notifications.sent(wakeDigestKey(day))) break
        wake = nextAt(r.netAt, wake)
      }
      const briefSoon = list.some((u) => u.kind === 'brief' && Math.abs(Date.parse(u.at) - wake.getTime()) < 6 * HOUR_MS)
      const waiting = pendingDigest(this.app.db, at)
      if (!briefSoon && (waiting.notices.length || waiting.asks.length)) {
        const fire = new Date(wake.getTime() + 60_000).toISOString()
        list.push({ key: `digest:${fire}`, kind: 'brief', at: fire, title: say('attention.mientrasDormias'), body: say('attention.teEsperanEnLaBitacora'), target: { kind: 'today' } })
      }
    } catch {}
    return list.sort((a, b) => (a.at < b.at ? -1 : 1)).slice(0, 40)
  }

  /** A question answered from a lock-screen button with the narrow token (the app may not even be running). */
  answer(deviceId: string, body: any) {
    // `deviceId` comes from fetcher(), never the request body. Re-check revocation immediately before use.
    const device = this.app.db.get<{ id: string; name: string; public_key: string | null }>('SELECT id, name, public_key FROM devices WHERE id = ? AND revoked = 0', deviceId)
    if (!device) throw new UserError(say('push.noAutorizado'), 401)
    const askId = typeof body?.askId === 'string' && ID.test(body.askId) ? body.askId : ''
    if (!askId) throw new UserError(say('push.faltaLaPregunta'))
    // Do not discard text attached to a button, or truncate it before the shared privacy boundary sees it.
    const choice = { ...(body?.later === true ? { option: 'later' } : typeof body?.option === 'string' ? { option: body.option } : {}), text: body?.text }
    const ask = answerAsk(this.app, askId, choice, new Date(this.clock()), { kind: 'device', deviceId: device.id, name: device.name, publicKey: device.public_key })
    notePresence(this.app, { device: deviceId })
    return { ok: true, status: ask.status }
  }

  // ── Registration ──────────────────────────────────────────────────────────────────────────────────────

  /**
   * An iPhone sets up notices outside the app: a fresh narrow token for its background refresh and a fresh key for
   * sealed pushes (both only in this answer, over the paired tailnet), and its APNs token when it has one.
   */
  async register(who: Principal, body: any) {
    if (who.kind !== 'device') throw new UserError(say('push.soloDesdeElIphone'), 403)
    const fetchToken = token(32)
    const key = randomBytes(32)
    const apnsToken = typeof body?.apnsToken === 'string' && /^[0-9a-f]{64,200}$/i.test(body.apnsToken) ? body.apnsToken.toLowerCase() : null
    const env = body?.environment === 'production' ? 'production' : 'development'
    const topic = typeof body?.topic === 'string' && /^[A-Za-z0-9.-]{3,155}$/.test(body.topic) ? body.topic : null
    await this.app.secrets.set(`push:key:${who.deviceId}`, key.toString('base64'))
    this.keys.set(who.deviceId, key)
    this.ensure(who.deviceId)
    this.app.db.run(
      'UPDATE push_devices SET fetch_hash = ?, apns_token = ?, apns_env = ?, topic = ?, apns_error = NULL, updated_at = ? WHERE device_id = ?',
      sha256(fetchToken),
      apnsToken,
      apnsToken ? env : null,
      apnsToken ? topic : null,
      this.nowIso(),
      who.deviceId,
    )
    bus.publish({ type: 'devices.updated' })
    return { fetchToken, key: key.toString('base64'), push: this.pushOn() }
  }

  private forgetRevoked() {
    const gone = this.app.db.all<{ device_id: string }>('SELECT p.device_id FROM push_devices p LEFT JOIN devices d ON d.id = p.device_id WHERE d.id IS NULL OR d.revoked = 1')
    for (const g of gone) {
      this.app.db.run('DELETE FROM push_devices WHERE device_id = ?', g.device_id)
      this.app.db.run('DELETE FROM notice_deliveries WHERE device = ?', g.device_id)
      const { [g.device_id]: confirmed, ...confirming } = this.app.db.setting<Record<string, string>>(CONFIRMING, {})
      if (confirmed) this.app.db.setSetting(CONFIRMING, confirming)
      // The reminders' stand-ins it was handed: nothing reads them once it is gone.
      const { [g.device_id]: handed, ...standIns } = this.app.db.setting<Record<string, Record<string, string>>>(STAND_INS, {})
      if (handed) this.app.db.setSetting(STAND_INS, standIns)
      const { [g.device_id]: cleared, ...others } = this.app.db.setting<Record<string, Record<string, number>>>(CLEARED_STAND_INS, {})
      if (cleared) this.app.db.setSetting(CLEARED_STAND_INS, others)
      this.keys.delete(g.device_id)
      void this.app.secrets.delete(`push:key:${g.device_id}`).catch(() => undefined)
    }
  }

  // ── APNs (paid account) ───────────────────────────────────────────────────────────────────────────────

  private settings(): ApnsSettings | null {
    const s = this.app.db.setting<ApnsSettings | null>('push.apns', null)
    return s && typeof s.teamId === 'string' && typeof s.keyId === 'string' ? s : null
  }

  pushOn(): boolean {
    return !!this.settings()?.enabled
  }

  private async apnsKey(): Promise<ApnsKey | null> {
    const s = this.settings()
    if (!s?.enabled) return null
    const p8 = await this.app.secrets.get('push:apns-key')
    return p8 ? { teamId: s.teamId, keyId: s.keyId, p8 } : null
  }

  /** Ajustes › Tu iPhone o iPad, the key for notices: the one from developer.apple.com, checked before it is kept. */
  async configure(body: any) {
    if (body?.enabled === false && !body?.p8) {
      const s = this.settings()
      if (s) this.app.db.setSetting('push.apns', { ...s, enabled: false })
      return this.apnsView()
    }
    const teamId = clip(body?.teamId, 20).toUpperCase()
    const keyId = clip(body?.keyId, 20).toUpperCase()
    if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new UserError(say('push.elTeamIdSon10LetrasYNumeros'))
    if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new UserError(say('push.elKeyIdSon10LetrasYNumeros'))
    const old = await this.app.secrets.get('push:apns-key')
    const p8 = typeof body?.p8 === 'string' && body.p8.trim() ? body.p8.trim() : old
    if (!p8) throw new UserError(say('push.faltaElArchivoP8'))
    parseP8(p8)
    if (p8 !== old) await this.app.secrets.set('push:apns-key', p8)
    this.app.db.setSetting('push.apns', { teamId, keyId, enabled: true, lastError: null, lastOkAt: this.settings()?.lastOkAt ?? null } satisfies ApnsSettings)
    this.apns.close()
    return this.apnsView()
  }

  async unconfigure() {
    await this.app.secrets.delete('push:apns-key')
    this.app.db.run("DELETE FROM settings WHERE key = 'push.apns'")
    this.apns.close()
    return this.apnsView()
  }

  apnsView() {
    const s = this.settings()
    return { configured: !!s, enabled: !!s?.enabled, teamId: s?.teamId ?? null, keyId: s?.keyId ?? null, lastError: s?.lastError ?? null, lastOkAt: s?.lastOkAt ?? null }
  }

  private async deviceKey(deviceId: string): Promise<Buffer | null> {
    const cached = this.keys.get(deviceId)
    if (cached) return cached
    const v = await this.app.secrets.get(`push:key:${deviceId}`)
    if (!v) return null
    const key = Buffer.from(v, 'base64')
    if (key.length !== 32) return null
    this.keys.set(deviceId, key)
    return key
  }

  private note(deviceId: string, r: ApnsResult | Error) {
    if (!this.alive()) return false
    const ok = !(r instanceof Error) && r.status === 200
    const reason = r instanceof Error ? r.message : r.reason ?? `HTTP ${r.status}`
    const s = this.settings()
    if (s) this.app.db.setSetting('push.apns', { ...s, ...(ok ? { lastOkAt: this.nowIso(), lastError: null } : { lastError: reason }) })
    if (ok) this.app.db.run('UPDATE push_devices SET apns_ok_at = ?, apns_error = NULL WHERE device_id = ?', this.nowIso(), deviceId)
    // A token Apple no longer knows (the app was deleted, or it is for the other environment): forgotten.
    else if (!(r instanceof Error) && (r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered' || r.reason === 'DeviceTokenNotForTopic'))
      this.app.db.run('UPDATE push_devices SET apns_token = NULL, apns_error = ? WHERE device_id = ?', reason, deviceId)
    else this.app.db.run('UPDATE push_devices SET apns_error = ? WHERE device_id = ?', reason, deviceId)
    return ok
  }

  /**
   * Sends to the environment the iPhone said it was built for. A token made for the other one is answered
   * BadDeviceToken (a TestFlight build that reported «development», say): it is tried once on the other host, and the
   * environment that took it is the one remembered, instead of forgetting a token that works.
   */
  private async deliver(deviceId: string, stored: string | null, req: Omit<ApnsRequest, 'env'>): Promise<ApnsResult> {
    const env = stored === 'production' ? 'production' : 'development'
    const res = await this.apns.send({ ...req, env })
    if (res.status !== 400 || res.reason !== 'BadDeviceToken') return res
    const other = env === 'production' ? 'development' : 'production'
    const again = await this.apns.send({ ...req, env: other })
    if (again.status !== 200 || !this.alive()) return res
    this.app.db.run('UPDATE push_devices SET apns_env = ? WHERE device_id = ?', other, deviceId)
    return again
  }

  /** One notice to one iPhone: Apple sees «Faro · Nuevo aviso» and ciphertext; the extension opens it. */
  async sendAlert(deviceId: string, item: LockItem, clear: string[] = []): Promise<boolean> {
    const r = this.row(deviceId)
    const key = await this.deviceKey(deviceId)
    if (!this.alive()) return false
    if (!r?.apns_token || !r.topic || !key) {
      this.app.db.run("DELETE FROM notice_deliveries WHERE device = ? AND notice = ? AND via IN ('apns', 'push')", deviceId, item.id)
      return false
    }
    const payload = {
      aps: { alert: { title: 'Faro', body: say('push.newNotice') }, ...(item.level === 'passive' ? {} : { sound: 'default' }), 'interruption-level': item.level === 'timeSensitive' ? 'time-sensitive' : item.level, 'mutable-content': 1, 'thread-id': 'faro' },
      f: seal(key, { v: 1, item, clear, badge: noticeSummary(this.app).badge }),
    }
    try {
      const res = await this.deliver(deviceId, r.apns_env, {
        token: r.apns_token,
        topic: r.topic,
        pushType: 'alert',
        priority: 10,
        collapseId: sha256(item.id).slice(0, 32),
        expiration: Math.floor(this.clock() / 1000) + 24 * 3600,
        payload,
      })
      if (!this.alive()) return false
      const ok = this.note(deviceId, res)
      // Not delivered: the background refresh or the app may still show it.
      if (!ok) this.app.db.run("DELETE FROM notice_deliveries WHERE device = ? AND notice = ? AND via IN ('apns', 'push')", deviceId, item.id)
      return ok
    } catch (e: any) {
      if (!this.alive()) return false
      this.note(deviceId, e instanceof Error ? e : new Error(String(e)))
      this.app.db.run("DELETE FROM notice_deliveries WHERE device = ? AND notice = ? AND via IN ('apns', 'push')", deviceId, item.id)
      return false
    }
  }

  /** Read, seen, answered or decided somewhere: the pushed copies leave the other lock screens (a silent push). */
  private gone(ids: string[] | 'all') {
    if (!this.pushOn()) return
    const since = new Date(this.clock() - CLEAR_WINDOW_MS).toISOString()
    for (const p of this.phones()) {
      if (!p.push?.apns_token) continue
      const pushed = this.app.db.all<{ notice: string }>("SELECT notice FROM notice_deliveries WHERE device = ? AND via IN ('apns', 'push', 'fetch', 'live') AND at >= ?", p.id, since).map((r) => r.notice)
      const hit = ids === 'all' ? pushed : pushed.filter((x) => ids.includes(x))
      if (hit.length) this.clearOn(p.id, hit)
    }
  }

  /** What leaves this phone's lock screen, or its schedule, by a silent push (a few in a row go as one). */
  private clearOn(deviceId: string, ids: string[]) {
    if (!this.pushOn() || !this.row(deviceId)?.apns_token) return
    // A few events in a row (a question answered: its notice, then the ask) go as one push.
    const c = this.clearing.get(deviceId) ?? { ids: new Set<string>(), timer: setTimeout(() => this.spawn(this.flushClear(deviceId)), this.clearDelayMs) }
    c.timer.unref?.()
    for (const x of ids) c.ids.add(x)
    this.clearing.set(deviceId, c)
  }

  private async flushClear(deviceId: string) {
    const c = this.clearing.get(deviceId)
    this.clearing.delete(deviceId)
    const r = this.row(deviceId)
    const key = await this.deviceKey(deviceId)
    if (!c || !r?.apns_token || !r.topic || !key || !this.alive()) return
    try {
      const allIds = [...c.ids].slice(0, 100)
      const badge = noticeSummary(this.app).badge
      // Keep each encrypted APNs payload safely below Apple's 4,096-byte background push cap.
      for (let i = 0; i < allIds.length; i += 25) {
        const batch = allIds.slice(i, i + 25)
        const res = await this.deliver(deviceId, r.apns_env, {
          token: r.apns_token,
          topic: r.topic,
          pushType: 'background',
          priority: 5,
          expiration: Math.floor(this.clock() / 1000) + 6 * 3600,
          payload: { aps: { 'content-available': 1 }, f: seal(key, { v: 1, clear: batch, badge }) },
        })
        this.note(deviceId, res)
      }
    } catch (e: any) {
      this.note(deviceId, e instanceof Error ? e : new Error(String(e)))
    }
  }

  // ── Ajustes ───────────────────────────────────────────────────────────────────────────────────────────

  status(who: Principal) {
    const me = who.kind === 'device' ? who.deviceId : 'mac'
    return {
      apns: this.apnsView(),
      atMac: this.atMac(),
      devices: this.phones().map((p) => ({
        id: p.id,
        name: p.name,
        me: p.id === me,
        background: { registered: !!p.push?.fetch_hash, lastAt: p.push?.fetch_at ?? null },
        push: { registered: !!p.push?.apns_token, env: p.push?.apns_env ?? null, lastOkAt: p.push?.apns_ok_at ?? null, error: p.push?.apns_error ?? null },
      })),
    }
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────────────────

const services = new WeakMap<App, PushService>()

/** The one PushService of an app, following the bus from its first use. */
export function pushService(app: App, opts?: PushOptions): PushService {
  let s = services.get(app)
  if (!s) {
    s = new PushService(app, opts)
    s.start()
    services.set(app, s)
  }
  return s
}

/** Stops the app's push service and waits for the deliveries still in flight: Faro closing leaves none running on a closed database. */
export async function stopPushService(app: App): Promise<void> {
  const s = services.get(app)
  if (!s) return
  s.stop()
  await s.settled()
}

type PushHandler = (ctx: { req: IncomingMessage; res?: ServerResponse; params: Record<string, string>; query: URLSearchParams; body: any; who: Principal }) => unknown
export interface PushRoute {
  method: string
  path: string
  handler: PushHandler
  open?: boolean
  desktopOnly?: boolean
}

/**
 * /api/push/*. The background refresh's two routes are `open` for the generic check and authenticate with their own
 * narrow token here; everything else is the usual device or desktop token.
 */
export function pushRoutes(app: App, auth: Auth): PushRoute[] {
  const push = pushService(app)
  const device = (who: Principal) => {
    if (who.kind !== 'device') throw new UserError(say('push.soloDesdeElIphone'), 403)
    return who.deviceId
  }
  return [
    { method: 'POST', path: '/api/push/register', handler: ({ body, who }) => push.register(who, body) },
    { method: 'PUT', path: '/api/push/state', handler: ({ body, who }) => push.setPhoneState(device(who), body?.active) },
    { method: 'PUT', path: '/api/push/mac', handler: ({ body }) => push.setMac(body?.active), desktopOnly: true },
    { method: 'POST', path: '/api/push/mac/retired', desktopOnly: true, handler: ({ body }) => ({ ids: push.retiredMacNotices(body?.ids) }) },
    { method: 'POST', path: '/api/push/claim', handler: ({ body, who }) => ({ ids: push.claim(who, body?.ids, who.kind === 'desktop' && body?.force === true) }) },
    { method: 'GET', path: '/api/push/delivered', handler: ({ query, who }) => push.deliveredState(who, Number(query.get('hours')) || 48) },
    // The app says which pushes it really showed (the extension's record, the lock screen's contents).
    { method: 'POST', path: '/api/push/confirm', handler: ({ body, who }) => ({ confirmed: push.confirm(device(who), body?.ids) }) },
    // The device's own app (full token) asks what to clear and what to keep scheduled; nothing is claimed.
    { method: 'GET', path: '/api/push/sync', handler: ({ who }) => push.sync(device(who), { claim: false }) },
    { method: 'GET', path: '/api/push/status', handler: ({ who }) => push.status(who) },
    { method: 'PUT', path: '/api/push/apns', handler: ({ body }) => push.configure(body), desktopOnly: true },
    { method: 'DELETE', path: '/api/push/apns', handler: () => push.unconfigure(), desktopOnly: true },
    // The background refresh and lock-screen answers: the narrow token, from the network the phone paired through.
    {
      method: 'POST',
      path: '/api/push/fetch',
      handler: ({ req, res, body }) => {
        const deviceId = push.fetcher(req, auth)
        const answer = push.sync(deviceId, { claim: body?.claim !== false, background: true, confirm: body?.confirm })
        if (res) push.releaseIfLost(deviceId, answer.notices, res)
        return answer
      },
      open: true,
    },
    { method: 'POST', path: '/api/push/answer', handler: ({ req, body }) => push.answer(push.fetcher(req, auth), body), open: true },
  ]
}

