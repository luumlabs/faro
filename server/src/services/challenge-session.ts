import { createHash, randomUUID } from 'node:crypto'
import {
  CHALLENGE_IDLE_TTL_MS, CHALLENGE_MAX_TTL_MS, challengeLease, leaseLive, terminalFor, type ChallengeLease, type ChallengeVerdict,
} from '../../../shared/challenge-session.ts'
import { knownChallengeMark } from '../../../shared/verification-providers.ts'
import { challengeOutside, challengeVerdict, clearedWhileHeld, reloadWouldHelp, type ChallengeReading, type ChallengeSignals } from './challenge-verdict.ts'
import type { BrowserBridge } from './bridge.ts'
import type { Db } from '../db.ts'
import { log } from '../util.ts'

/*
 * ChallengeSession / lease v2 (audit 2026-11-08 §B.3(2) and (5)). Issued HERE, by the server, not by the desktop:
 *   - one live lease per conversation, bound to the document the challenge was offered on and to the human step
 *     (`stepId`), so the resumption is exact instead of «continue wherever the page is»;
 *   - the capability the phone presents is the desktop-minted `controlId` (already delivered only through the control
 *     state); its SHA-256 is what this server stores, and the plain capability is never written anywhere;
 *   - a sliding idle TTL refreshed by her actual interaction, capped by a hard maximum: the lease does not time out
 *     while she is working, but a forgotten one cannot hold a window forever;
 *   - `singleUse`: redeemed exactly once; a second attempt is refused, not repeated;
 *   - only a `clear` verdict unlocks the suspended step. `blocked` informs and ends; `unknown` keeps it suspended;
 *   - while she holds the page the lease is watched from the outside (nothing is read from the page): when the
 *     challenge is passed beyond doubt the agent goes on without waiting for «Listo, sigue» (`onCleared`), and the
 *     verdict proper is still read from the page once the window is back.
 *
 * The desktop is told to freeze the page geometry for the lease's whole life (`challenge_begin`) and to release it when
 * the lease closes (`challenge_end`). Leases are persisted (no token, no page text) so a server restart never invents an
 * outcome: the next start cancels them as unverified instead of pretending they were clear.
 */

const PREFIX = 'browser.challenge:'
/** How often a held challenge is looked at from the outside. */
const WATCH_MS = 2000
const HOSTS = ['challenges.cloudflare.com', 'hcaptcha.com', 'recaptcha.net', 'arkoselabs.com', 'funcaptcha.com', 'captcha-delivery.com']

/** The evidence the desktop probe returns; shapes are validated field by field (never trusted blindly). */
interface Probe {
  url: string
  documentId: string
  title?: string
  text?: string
  elements?: string
  frameUrls?: string[]
  /** The document says it is a challenge (it was not read). */
  challenge?: string
  cookies?: { name: string; expires?: number }[]
  reload?: { url: string; documentId: string; title?: string; text?: string; elements?: string; frameUrls?: string[]; challenge?: string }
}

export interface ChallengeBegin {
  conversationId: string
  agentId: string
  controlId: string
  documentId: string
  /** Human message whose step is suspended. */
  stepId: string
  origin: string
  /** The barrier was in front when the challenge was offered (gated page: the reload probe is meaningful). */
  expectedBlocked: boolean
  /** Provider hosts observed by the caller plus the known list. */
  hosts?: string[]
  deviceId?: string
  ttlMs?: number
}

export interface ChallengeCompletion {
  controlId?: string
  deviceId?: string
  /** The desktop reported that the frozen geometry was not touched while she held it. */
  geometry?: 'frozen' | 'changed' | 'unknown'
}

export interface ChallengeResult {
  /** False when a lease existed but its capability/device did not match; the caller must not report a verdict. */
  ok: boolean
  reason?: 'no_lease' | 'expired' | 'control_changed' | 'wrong_device' | 'already_redeemed' | 'probe_failed'
  lease?: ChallengeLease
  verdict?: ChallengeVerdict
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const safeHosts = (hosts: unknown): string[] => [...new Set((Array.isArray(hosts) ? hosts : []).filter((h): h is string => typeof h === 'string' && /^[a-z0-9.-]{1,253}$/i.test(h)).map((h) => h.toLowerCase()))].slice(0, 16)
const originOf = (url: string): string | undefined => {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' ? u.origin : undefined
  } catch {
    return undefined
  }
}

export class ChallengeSessions {
  private live = new Map<string, ChallengeLease>()
  private done = new Map<string, ChallengeLease>()
  private bridge: BrowserBridge
  private db: Db
  /** Hard cap and idle window; tests shorten them, production never does. */
  private readonly maxTtlMs: number
  private readonly idleTtlMs: number
  private readonly watchMs: number
  /** Told when a held challenge is passed beyond doubt (services/handoff.ts returns the window to the agent). */
  private clearedHooks: ((lease: ChallengeLease) => unknown)[] = []

  constructor(input: { db: Db; bridge: BrowserBridge; maxTtlMs?: number; idleTtlMs?: number; watchMs?: number }) {
    this.db = input.db
    this.bridge = input.bridge
    this.maxTtlMs = input.maxTtlMs ?? CHALLENGE_MAX_TTL_MS
    this.idleTtlMs = input.idleTtlMs ?? CHALLENGE_IDLE_TTL_MS
    this.watchMs = input.watchMs ?? WATCH_MS
    this.load()
  }

  /** Nobody listening, nothing watched: the lease then ends only with her «Listo, sigue», as before. */
  onCleared(hook: (lease: ChallengeLease) => unknown) {
    this.clearedHooks.push(hook)
  }

  /**
   * Looks at a held challenge from the outside until its lease ends: the desktop says where the window is, whether
   * its document still says it is a challenge and whether the site's clearance cookie is there (`challenge_state`:
   * nothing is read from the page, nothing runs in it). The hooks are told each time it looks passed; the lease
   * closing (her press, the window coming back, Stop, expiry) is what stops the watch.
   */
  private watch(lease: ChallengeLease) {
    if (!this.clearedHooks.length || this.watchMs <= 0) return
    const current = () => {
      const live = this.live.get(lease.conversationId)
      return live?.id === lease.id && leaseLive(live) ? live : undefined
    }
    const look = async () => {
      const live = current()
      if (!live) return
      let cleared = false
      try {
        cleared = clearedWhileHeld(live, challengeOutside(await this.bridge.call('challenge_state', { sessionKey: live.conversationId }, 10_000)))
      } catch {}
      if (!current()) return
      if (cleared) {
        for (const hook of this.clearedHooks) {
          try {
            await hook(live)
          } catch (e: any) {
            log.warn('challenge cleared hook:', e?.message ?? e)
          }
        }
      }
      if (current()) next()
    }
    const next = () => setTimeout(() => void look(), this.watchMs).unref?.()
    next()
  }

  /** Persisted live leases from a previous process cannot be honoured: the desktop window that was frozen is gone. */
  private load() {
    try {
      for (const row of this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key LIKE ?', `${PREFIX}%`)) {
        try {
          const lease = challengeLease(JSON.parse(row.value))
          if (lease && (lease.state === 'human' || lease.state === 'claimed')) log.warn('challenge lease from a previous process closed unverified:', lease.id)
        } catch {}
        this.db.run('DELETE FROM settings WHERE key = ?', row.key)
      }
    } catch {}
  }

  private key(id: string) {
    return `${PREFIX}${id}`
  }

  private save(lease: ChallengeLease) {
    try {
      this.db.setSetting(this.key(lease.id), lease)
    } catch (e: any) {
      log.warn('challenge lease not persisted:', e?.message ?? e)
    }
  }

  private drop(lease: ChallengeLease) {
    try {
      this.db.run('DELETE FROM settings WHERE key = ?', this.key(lease.id))
    } catch {}
  }

  private finish(lease: ChallengeLease) {
    this.live.delete(lease.conversationId)
    this.done.set(lease.id, lease)
    if (this.done.size > 50) this.done.delete(this.done.keys().next().value!)
    this.drop(lease)
  }

  private expired(lease: ChallengeLease): boolean {
    return lease.expiresAt <= Date.now()
  }

  /** The live lease for a conversation, expiring it first when its time is up. Never a terminal one. */
  lease(conversationId: string): ChallengeLease | undefined {
    const lease = this.live.get(conversationId)
    if (!lease) return undefined
    if (this.expired(lease)) {
      void this.cancel(conversationId, 'expired')
      return undefined
    }
    return lease
  }

  isLive(conversationId: string): boolean {
    return !!this.lease(conversationId)
  }

  /** A human interaction was observed: the idle TTL slides, it does not time out while she works. */
  touch(conversationId: string): void {
    const lease = this.live.get(conversationId)
    if (!lease || this.expired(lease)) return
    const next = Math.min(lease.maxExpiresAt, Math.max(lease.expiresAt, Date.now() + this.idleTtlMs))
    if (next === lease.expiresAt) return
    lease.expiresAt = next
    this.save(lease)
  }

  /** Where her last accepted tap landed (inside the challenge widget or not); evidence only. */
  noteTap(conversationId: string, info: { challengeId?: string; inside: boolean; frameHost?: string }): void {
    const lease = this.live.get(conversationId)
    if (!lease || (info.challengeId && info.challengeId !== lease.id)) return
    lease.lastTap = { inside: info.inside === true, ...(typeof info.frameHost === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(info.frameHost) ? { frameHost: info.frameHost.toLowerCase() } : {}), at: Date.now() }
    this.save(lease)
  }

  private lastTap(lease: ChallengeLease) {
    return lease.lastTap
  }

  /**
   * Opens the lease and asks the desktop to freeze the page geometry. A desktop that cannot confirm the freeze gets no
   * lease: the geometry fix is the point, so this fails closed and the caller keeps the ordinary manual handoff.
   */
  async begin(input: ChallengeBegin): Promise<ChallengeLease | undefined> {
    const origin = originOf(`${input.origin}/`)
    if (!origin || !input.conversationId || !input.agentId || !input.controlId || !input.documentId || !input.stepId) return undefined
    const existing = this.lease(input.conversationId)
    if (existing) await this.cancel(input.conversationId, 'replaced')
    const at = Date.now()
    const ttl = Math.min(this.maxTtlMs, Math.max(10, Number(input.ttlMs ?? this.idleTtlMs)))
    const lease: ChallengeLease = {
      version: 2,
      id: `chl_${randomUUID()}`,
      conversationId: input.conversationId,
      agentId: input.agentId,
      controlId: input.controlId,
      tokenHash: hash(input.controlId),
      documentId: input.documentId,
      stepId: input.stepId,
      origin,
      deviceId: input.deviceId ?? null,
      issuedAt: at,
      expiresAt: at + ttl,
      maxExpiresAt: at + this.maxTtlMs,
      singleUse: true,
      state: 'human',
      expectedBlocked: input.expectedBlocked === true,
      geometry: 'frozen',
    }
    try {
      await this.bridge.call('challenge_begin', {
        sessionKey: lease.conversationId,
        challengeId: lease.id,
        documentId: lease.documentId,
        hosts: safeHosts([...(input.hosts ?? []), ...HOSTS]),
        expiresAt: lease.expiresAt,
      }, 15_000)
    } catch (e: any) {
      log.warn('challenge freeze refused:', e?.message ?? e)
      return undefined
    }
    this.live.set(lease.conversationId, lease)
    this.save(lease)
    this.watch(lease)
    return lease
  }

  /**
   * The authenticated device presents the capability (the `controlId` it received through the control state) before
   * pressing «Listo, sigue». The first device wins; a lease claimed by one device cannot be redeemed by another.
   */
  claim(conversationId: string, presented: { controlId?: string; deviceId?: string }): ChallengeLease | undefined {
    const lease = this.lease(conversationId)
    if (!lease) return undefined
    if (!presented.controlId || hash(presented.controlId) !== lease.tokenHash) throw new Error('challenge_control_changed')
    if (!presented.deviceId) throw new Error('challenge_device_unknown')
    if (lease.deviceId && lease.deviceId !== presented.deviceId) throw new Error('challenge_wrong_device')
    lease.deviceId = presented.deviceId
    lease.state = lease.state === 'human' ? 'claimed' : lease.state
    this.touch(conversationId)
    this.save(lease)
    return lease
  }

  /** The desktop-side geometry report before the verdict, kept as evidence. */
  noteGeometry(conversationId: string, geometry: 'frozen' | 'changed' | 'unknown'): void {
    const lease = this.live.get(conversationId)
    if (!lease) return
    lease.geometry = geometry
    this.save(lease)
  }

  private probe(conversationId: string, reload: boolean): Promise<Probe> {
    return this.bridge.call<Probe>('verification_probe', { sessionKey: conversationId, reload }, 45_000)
  }

  private signals(lease: ChallengeLease, first: Probe, reload?: Probe): ChallengeSignals {
    const read = (p: Probe | Probe['reload'] | undefined): ChallengeReading | undefined => p && typeof p.url === 'string' && typeof p.documentId === 'string'
      ? { url: p.url, documentId: p.documentId, ...(typeof p.title === 'string' ? { title: p.title } : {}), ...(typeof p.text === 'string' ? { text: p.text } : {}), ...(typeof p.elements === 'string' ? { elements: p.elements } : {}), ...(Array.isArray(p.frameUrls) ? { frameUrls: p.frameUrls.filter((u): u is string => typeof u === 'string') } : {}), ...(knownChallengeMark(p.challenge) ? { challenge: knownChallengeMark(p.challenge) } : {}) }
      : undefined
    const firstRead = read(first)
    if (!firstRead) throw new Error('challenge_probe_invalid')
    const cookies = (Array.isArray(first.cookies) ? first.cookies : []).filter((c): c is { name: string; expires?: number } => !!c && typeof c.name === 'string').slice(0, 64).map((c) => ({ name: c.name.slice(0, 80), ...(typeof c.expires === 'number' && Number.isFinite(c.expires) ? { expires: c.expires } : {}) }))
    return {
      origin: lease.origin,
      documentId: lease.documentId,
      expectedBlocked: lease.expectedBlocked !== false,
      first: firstRead,
      cookies,
      ...(reload ? { reload: read(reload) ?? undefined } : {}),
      ...(lease.geometry ? { geometry: lease.geometry } : {}),
      ...(this.lastTap(lease) ? { lastTap: this.lastTap(lease) } : {}),
    }
  }

  /**
   * The probe + verdict after she gives the control back, and the single redemption of the lease. Never throws for a
   * missing lease (that is the ordinary, non-challenge handoff); a probe failure yields `unknown`, not a success.
   */
  async complete(conversationId: string, presented: ChallengeCompletion = {}): Promise<ChallengeResult> {
    const lease = this.lease(conversationId)
    if (!lease) return { ok: false, reason: this.expiredId(conversationId) ? 'expired' : 'no_lease' }
    if (presented.controlId && hash(presented.controlId) !== lease.tokenHash) return { ok: false, reason: 'control_changed' }
    if (presented.deviceId && lease.deviceId && presented.deviceId !== lease.deviceId) return { ok: false, reason: 'wrong_device' }
    let verdict: ChallengeVerdict
    try {
      const first = await this.probe(conversationId, false)
      let signals = this.signals(lease, first)
      verdict = challengeVerdict(signals)
      if (verdict.state === 'unknown' && reloadWouldHelp(signals)) {
        const again = await this.probe(conversationId, true).catch(() => undefined)
        if (again) verdict = challengeVerdict(this.signals(lease, first, again))
      }
    } catch (e: any) {
      log.warn('challenge probe failed:', e?.message ?? e)
      verdict = { version: 2, state: 'unknown', why: 'probe_failed', evidence: { ...(presented.geometry ? { geometry: presented.geometry } : {}) }, at: Date.now() }
    }
    if (presented.geometry) verdict = { ...verdict, evidence: { ...verdict.evidence, geometry: presented.geometry } }
    const redeemed = this.redeem(lease.id, { verdict, deviceId: presented.deviceId })
    return { ok: true, lease: redeemed, verdict }
  }

  private expiredId(conversationId: string): boolean {
    for (const lease of this.done.values()) if (lease.conversationId === conversationId && (lease.state === 'expired' || lease.state === 'cancelled')) return true
    return false
  }

  /** Exactly one redemption. The lease is removed before the desktop is told to release the geometry. */
  redeem(id: string, input: { verdict: ChallengeVerdict; deviceId?: string }): ChallengeLease {
    const replay = this.done.get(id)
    if (replay) throw new Error('challenge_already_redeemed')
    const lease = [...this.live.values()].find((x) => x.id === id)
    if (!lease) throw new Error('challenge_no_lease')
    if (lease.state !== 'human' && lease.state !== 'claimed') throw new Error('challenge_already_redeemed')
    if (lease.deviceId && input.deviceId && lease.deviceId !== input.deviceId) throw new Error('challenge_wrong_device')
    if (this.expired(lease)) {
      this.finish({ ...lease, state: 'expired' })
      void this.releaseDesktop(lease)
      throw new Error('challenge_expired')
    }
    const closed: ChallengeLease = { ...lease, state: terminalFor(input.verdict.state), verdict: input.verdict, deviceId: lease.deviceId ?? input.deviceId ?? null }
    this.finish(closed)
    void this.releaseDesktop(closed)
    return closed
  }

  /** Stops a lease without a verdict (Stop, replaced, expired): the desktop unfreezes and nothing claims success. */
  async cancel(conversationId: string, why: 'replaced' | 'expired' | 'stopped' | 'control_changed'): Promise<void> {
    const lease = this.live.get(conversationId)
    if (!lease) return
    const closed: ChallengeLease = { ...lease, state: why === 'expired' ? 'expired' : 'cancelled' }
    this.finish(closed)
    await this.releaseDesktop(closed)
  }

  private releaseDesktop(lease: ChallengeLease): Promise<unknown> {
    return this.bridge.call('challenge_end', { sessionKey: lease.conversationId, challengeId: lease.id, reason: lease.state }, 15_000).catch(() => undefined)
  }

  /** A terminal lease for an id (tests and diagnostics), never a way to re-open it. */
  closed(id: string): ChallengeLease | undefined {
    return this.done.get(id)
  }

  /** Opportunistic sweep: called from the request path, never a timer of its own. */
  expireDue(): void {
    for (const lease of [...this.live.values()]) if (this.expired(lease)) void this.cancel(lease.conversationId, 'expired')
  }
}
