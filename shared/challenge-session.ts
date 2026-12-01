/**
 * v2 of the human verification lease (audit 2026-11-08 §B.3, "ChallengeSession/lease v2").
 *
 * What it is: ONE human solving ONE verification challenge (Cloudflare/Turnstile/hCaptcha/…) on ONE document while
 * the agent's turn is suspended. It is issued by the SERVER, holds the document and step it belongs to, expires, is
 * bound to the device that returns the control, and can be redeemed exactly once. The desktop never mints it: it only
 * freezes the window's geometry while the lease is alive and reports the probe signals.
 *
 * The phone already receives the desktop-minted `controlId` in the control state (ui/src/api/store.ts) and presents it
 * when it presses «Listo, sigue»; `tokenHash` binds that capability to this lease (sha256(controlId)) without changing
 * the UI contract. The plain token never leaves the server↔desktop channel.
 *
 * The verdict is typed, never boolean: `clear` needs evidence (the clearance cookie, the challenge frame gone, the
 * page markers gone and/or the URL asked again), `blocked` needs a terminal rejection, and `unknown` is a first-class
 * answer that must not unlock the agent.
 */

export const CHALLENGE_LEASE_VERSION = 2

/** A human can take as long as she needs while she keeps interacting: the lease slides, it does not time out. */
export const CHALLENGE_IDLE_TTL_MS = 10 * 60_000
/** …but a forgotten lease cannot hold a window forever. */
export const CHALLENGE_MAX_TTL_MS = 4 * 60 * 60_000

export type ChallengeState = 'human' | 'claimed' | 'verified' | 'blocked' | 'unverified' | 'expired' | 'cancelled'
export type ChallengeVerdictState = 'clear' | 'blocked' | 'unknown'

/** What the probe saw. Bounded identifiers only: never page text, values or a session. */
export interface ChallengeEvidence {
  /** The site's clearance cookie: presence and expiry are observed, its value never leaves the browser. */
  clearance?: { present: boolean; name?: string; expiresAt?: number }
  title?: string
  /** Hosts of the challenge iframes still in the document (provider hosts only). */
  iframeHosts?: string[]
  /** Cloudflare's terminal per-attempt code (300xxx/600xxx), when the page shows one. */
  code?: string
  /** The target URL asked again; only its marker, never the URL's query. */
  reload?: { attempted: boolean; barrier?: boolean; documentId?: string }
  /** The document the lease was opened on is no longer in front (navigation while she solved it). */
  documentChanged?: boolean
  /** The frozen geometry was preserved while she had it (desktop report). */
  geometry?: 'frozen' | 'changed' | 'unknown'
  /** Where her last accepted tap landed: inside the challenge frame or not (desktop report). */
  lastTap?: { inside: boolean; frameHost?: string; at: number }
}

export interface ChallengeVerdict {
  version: 2
  state: ChallengeVerdictState
  /** One machine-readable reason, stable for logs: clearance_cookie | barrier_gone | rejection_code | … */
  why: string
  evidence: ChallengeEvidence
  at: number
}

export interface ChallengeLease {
  version: 2
  /** Opaque capability minted here; it is never shown in the chat. */
  id: string
  conversationId: string
  agentId: string
  /** Desktop-minted identity of the human acquisition this lease covers. */
  controlId: string
  /** sha256(controlId): the capability the phone presents. A replay with another acquisition never matches. */
  tokenHash: string
  /** Document observed when the challenge was offered: exact resumption needs it. */
  documentId: string
  /** Human message (step) whose interrupted step this is. */
  stepId: string
  /** https origin of the challenge page. */
  origin: string
  /**
   * Device that owns the lease. `null` until an authenticated device presents it (the human may pick it up from any
   * of her devices); once claimed, only that device can redeem it.
   */
  deviceId: string | null
  issuedAt: number
  /** Sliding idle deadline (CHALLENGE_IDLE_TTL_MS) capped by CHALLENGE_MAX_TTL_MS. */
  expiresAt: number
  maxExpiresAt: number
  singleUse: true
  state: ChallengeState
  verdict?: ChallengeVerdict
  /** The barrier was in front when the challenge was offered (a gated page: the reload probe is meaningful). */
  expectedBlocked?: boolean
  /** What the desktop reported of the frozen geometry while she held it. */
  geometry?: 'frozen' | 'changed' | 'unknown'
  /** Where her last accepted tap landed inside/outside the challenge frame (host only, never page text). */
  lastTap?: { inside: boolean; frameHost?: string; at: number }
}

const ID = /^[A-Za-z0-9_-]{12,160}$/
const HEX64 = /^[a-f0-9]{64}$/
const DEVICE = /^(?:desktop|[A-Za-z0-9_-]{1,120})$/
const STEP = /^[A-Za-z0-9_-]{1,160}$/
const ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/
const STATES = new Set<ChallengeState>(['human', 'claimed', 'verified', 'blocked', 'unverified', 'expired', 'cancelled'])
const VERDICTS = new Set<ChallengeVerdictState>(['clear', 'blocked', 'unknown'])
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A lease exactly as the server stores it; anything malformed is discarded, never repaired. */
export function challengeLease(raw: unknown): ChallengeLease | undefined {
  const x = raw as Partial<ChallengeLease> | undefined
  if (!x || x.version !== 2 || x.singleUse !== true) return
  if (typeof x.id !== 'string' || !ID.test(x.id) || typeof x.conversationId !== 'string' || !ID.test(x.conversationId)) return
  if (typeof x.agentId !== 'string' || !ID.test(x.agentId) || typeof x.controlId !== 'string' || !ID.test(x.controlId)) return
  if (typeof x.tokenHash !== 'string' || !HEX64.test(x.tokenHash)) return
  if (typeof x.documentId !== 'string' || !x.documentId || x.documentId.length > 200) return
  if (typeof x.stepId !== 'string' || !STEP.test(x.stepId)) return
  if (typeof x.origin !== 'string' || !ORIGIN.test(x.origin) || new URL(x.origin).origin !== x.origin) return
  if (x.deviceId !== null && (typeof x.deviceId !== 'string' || !DEVICE.test(x.deviceId))) return
  if (![x.issuedAt, x.expiresAt, x.maxExpiresAt].every(finite) || x.expiresAt! > x.maxExpiresAt! || x.expiresAt! <= x.issuedAt!) return
  if (!STATES.has(x.state as ChallengeState)) return
  const verdict = x.verdict === undefined ? undefined : challengeVerdict(x.verdict)
  if (x.verdict !== undefined && !verdict) return
  if (verdict && x.state !== terminalFor(verdict.state)) return
  if (x.expectedBlocked !== undefined && typeof x.expectedBlocked !== 'boolean') return
  if (x.geometry !== undefined && x.geometry !== 'frozen' && x.geometry !== 'changed' && x.geometry !== 'unknown') return
  if (x.lastTap !== undefined) {
    const t = x.lastTap as ChallengeLease['lastTap']
    if (!t || typeof t.inside !== 'boolean' || !finite(t.at)) return
    if (t.frameHost !== undefined && (typeof t.frameHost !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(t.frameHost))) return
  }
  return {
    version: 2, id: x.id, conversationId: x.conversationId, agentId: x.agentId, controlId: x.controlId, tokenHash: x.tokenHash,
    documentId: x.documentId, stepId: x.stepId, origin: x.origin, deviceId: x.deviceId ?? null,
    issuedAt: x.issuedAt!, expiresAt: x.expiresAt!, maxExpiresAt: x.maxExpiresAt!, singleUse: true, state: x.state as ChallengeState,
    ...(verdict ? { verdict } : {}),
    ...(x.expectedBlocked !== undefined ? { expectedBlocked: x.expectedBlocked } : {}),
    ...(x.geometry ? { geometry: x.geometry } : {}),
    ...(x.lastTap ? { lastTap: { inside: x.lastTap.inside, ...(x.lastTap.frameHost ? { frameHost: x.lastTap.frameHost } : {}), at: x.lastTap.at } } : {}),
  }
}

/** The lease is alive and still human-owned (not expired, not redeemed). */
export function leaseLive(lease: Pick<ChallengeLease, 'state' | 'expiresAt'>, at = Date.now()): boolean {
  return (lease.state === 'human' || lease.state === 'claimed') && at < lease.expiresAt
}

/** Only a `clear` verdict may unlock the agent's suspended step. `unknown` keeps it suspended. */
export function verdictUnlocksAgent(verdict: ChallengeVerdict | undefined): boolean {
  return verdict?.state === 'clear'
}

/** The one terminal lease state a verdict maps to. */
export function terminalFor(state: ChallengeVerdictState): ChallengeState {
  return state === 'clear' ? 'verified' : state === 'blocked' ? 'blocked' : 'unverified'
}

export function challengeVerdict(raw: unknown): ChallengeVerdict | undefined {
  const x = raw as Partial<ChallengeVerdict> | undefined
  if (!x || x.version !== 2 || !VERDICTS.has(x.state as ChallengeVerdictState)) return
  if (typeof x.why !== 'string' || !x.why || x.why.length > 120 || !finite(x.at)) return
  const e = (x.evidence ?? {}) as ChallengeEvidence
  if (!e || typeof e !== 'object' || Array.isArray(e)) return
  const evidence: ChallengeEvidence = {}
  if (e.clearance !== undefined) {
    const c = e.clearance as ChallengeEvidence['clearance']
    if (!c || typeof c.present !== 'boolean') return
    if (c.name !== undefined && (typeof c.name !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(c.name))) return
    if (c.expiresAt !== undefined && !finite(c.expiresAt)) return
    evidence.clearance = { present: c.present, ...(c.name ? { name: c.name } : {}), ...(c.expiresAt !== undefined ? { expiresAt: c.expiresAt } : {}) }
  }
  if (e.title !== undefined) {
    if (typeof e.title !== 'string' || e.title.length > 200) return
    evidence.title = e.title
  }
  if (e.iframeHosts !== undefined) {
    if (!Array.isArray(e.iframeHosts) || e.iframeHosts.length > 12) return
    if (!e.iframeHosts.every((h) => typeof h === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(h))) return
    evidence.iframeHosts = [...e.iframeHosts]
  }
  if (e.code !== undefined) {
    if (typeof e.code !== 'string' || !/^(?:300|600)\d{3}$/.test(e.code)) return
    evidence.code = e.code
  }
  if (e.reload !== undefined) {
    const r = e.reload
    if (!r || typeof r.attempted !== 'boolean' || (r.barrier !== undefined && typeof r.barrier !== 'boolean')) return
    if (r.documentId !== undefined && (typeof r.documentId !== 'string' || !r.documentId || r.documentId.length > 200)) return
    evidence.reload = { attempted: r.attempted, ...(r.barrier !== undefined ? { barrier: r.barrier } : {}), ...(r.documentId ? { documentId: r.documentId } : {}) }
  }
  if (e.documentChanged !== undefined) {
    if (typeof e.documentChanged !== 'boolean') return
    evidence.documentChanged = e.documentChanged
  }
  if (e.geometry !== undefined) {
    if (e.geometry !== 'frozen' && e.geometry !== 'changed' && e.geometry !== 'unknown') return
    evidence.geometry = e.geometry
  }
  if (e.lastTap !== undefined) {
    const t = e.lastTap
    if (!t || typeof t.inside !== 'boolean' || !finite(t.at)) return
    if (t.frameHost !== undefined && (typeof t.frameHost !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(t.frameHost))) return
    evidence.lastTap = { inside: t.inside, ...(t.frameHost ? { frameHost: t.frameHost } : {}), at: t.at }
  }
  return { version: 2, state: x.state as ChallengeVerdictState, why: x.why, evidence, at: x.at }
}

/** The words the agent reads about a closed challenge; never a claim without evidence. */
export function challengeOutcomeText(verdict: ChallengeVerdict | undefined, domain?: string): string {
  const where = domain ? ` en ${domain}` : ''
  if (!verdict) return `La verificación humana${where} se cerró sin un veredicto comprobable. No desbloqueé el paso: vuelve a leer la página antes de actuar.`
  if (verdict.state === 'clear') {
    const why = verdict.why === 'clearance_cookie' ? 'con la cookie de autorización presente'
      : verdict.why === 'barrier_gone' ? 'con la barrera y el recuadro del reto desaparecidos'
        : 'con la URL comprobada de nuevo'
    return `La verificación humana${where} quedó superada ${why}. Es evidencia observada, no una garantía: confirma el resultado de la tarea antes de darla por hecha.`
  }
  if (verdict.state === 'blocked') {
    const code = verdict.evidence.code ? ` (código ${verdict.evidence.code})` : ''
    return `El sitio rechazó la verificación${where}${code}. La página sigue bloqueada: informa y termina sin repetir el intento ni pedir otro permiso.`
  }
  const tap = verdict.evidence.lastTap?.inside === false ? ' El último toque registrado no cayó dentro del recuadro del reto.' : ''
  return `No pude confirmar que la verificación${where} quedara superada: no hay evidencia suficiente (ni cookie de autorización, ni barrera desaparecida, ni comprobación de la URL).${tap} El paso sigue suspendido: no lo des por hecho; si tu persona puede, pídele que lo intente una vez más.`
}
