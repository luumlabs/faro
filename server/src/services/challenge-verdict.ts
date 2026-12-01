import { challengeFrameHosts, verificationBarrier, verificationRejection } from './browser-verification.ts'
import type { ChallengeEvidence, ChallengeLease, ChallengeVerdict } from '../../../shared/challenge-session.ts'
import { knownChallengeMark } from '../../../shared/verification-providers.ts'

/*
 * The honest question after a human interaction (audit 2026-11-08 §B.3(4)): is the challenge actually solved?
 *
 * Four independent signals, never a boolean and never «she pressed something so it must be done»:
 *   1. the site's clearance cookie (`cf_clearance`) and its expiry;
 *   2. the challenge iframes gone from the document (provider hosts only);
 *   3. the page markers (its site's own challenge mark, the interstitial title, Ray ID, the barrier itself,
 *      Cloudflare's 300xxx/600xxx);
 *   4. the target URL asked again: a challenge that comes back is evidence it is not solved.
 *
 * `clear` needs evidence; `blocked` needs a terminal rejection; everything else is `unknown`, which must keep the
 * agent's step suspended. The value of the cookie is never read or stored: only presence and expiry.
 */

export interface ChallengeReading {
  url: string
  documentId: string
  title?: string
  text?: string
  elements?: string
  frameUrls?: string[]
  /** Its own site says the document is a challenge (`cf-mitigated`): it was not read, the mark is the observation. */
  challenge?: string
}

export interface ChallengeSignals {
  /** The lease's origin (exact https origin). */
  origin: string
  /** The document the challenge was offered on. */
  documentId: string
  /** The barrier was in front when the challenge was offered. */
  expectedBlocked: boolean
  first: ChallengeReading
  cookies: { name: string; expires?: number }[]
  /** The same URL asked again, when the service could afford it. */
  reload?: ChallengeReading
  reloadError?: boolean
  /** What the desktop reported of the frozen geometry while she had it. */
  geometry?: 'frozen' | 'changed' | 'unknown'
  lastTap?: { inside: boolean; frameHost?: string; at: number }
  now?: number
}

const CLEARANCE = 'cf_clearance'
/** A session cookie has no expiry: it is present for this session and that is the observation. */
function clearanceOf(cookies: { name: string; expires?: number }[], now: number) {
  const cookies_ = cookies.filter((c) => c?.name === CLEARANCE)
  if (!cookies_.length) return { present: false as const }
  const cookie = cookies_[0]!
  if (typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) && cookie.expires * 1000 <= now) return { present: false as const, expired: true }
  return { present: true as const, name: CLEARANCE, ...(typeof cookie.expires === 'number' ? { expiresAt: Math.round(cookie.expires * 1000) } : {}) }
}

function sameOrigin(origin: string, url: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

function shortTitle(title: unknown): string | undefined {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return t || undefined
}

function reading(s: ChallengeSignals, r: ChallengeReading | undefined, now: number): { barrier: boolean; code?: string } {
  if (!r) return { barrier: false }
  const code = verificationRejection({ url: r.url, title: r.title, text: r.text, elements: r.elements, loading: false })
  const barrier = verificationBarrier({ url: r.url, title: r.title, text: r.text, elements: r.elements, challenge: r.challenge })
  return { barrier: !!barrier, ...(code ? { code } : {}) }
}

/**
 * The verdict. `unknown` is a value, not a failure: it says the probe did not see enough to unlock the agent, and the
 * caller must ask for the whole page reload, keep the lease suspended, or tell her to try again.
 */
export function challengeVerdict(s: ChallengeSignals): ChallengeVerdict {
  const now = Number.isFinite(s.now) ? s.now! : Date.now()
  const hosts = challengeFrameHosts(s.first.frameUrls)
  const clearance = clearanceOf(s.cookies, now)
  const evidence: ChallengeEvidence = {
    ...(clearance.present ? { clearance } : { clearance: { present: false } }),
    ...(shortTitle(s.first.title) ? { title: shortTitle(s.first.title) } : {}),
    ...(hosts.length ? { iframeHosts: hosts } : {}),
    ...(s.geometry && s.geometry !== 'unknown' ? { geometry: s.geometry } : {}),
    ...(s.lastTap ? { lastTap: s.lastTap } : {}),
    ...(s.first.documentId !== s.documentId ? { documentChanged: true } : {}),
    ...(s.reload ? { reload: { attempted: true, barrier: reading(s, s.reload, now).barrier, ...(s.reload.documentId ? { documentId: s.reload.documentId } : {}) } } : s.reloadError ? { reload: { attempted: true } } : {}),
  }
  const verdict = (state: ChallengeVerdict['state'], why: string): ChallengeVerdict => ({ version: 2, state, why, evidence: { ...evidence }, at: now })

  // A page that is not the one the challenge was opened on cannot be judged (never silently a success).
  if (!sameOrigin(s.origin, s.first.url)) return verdict('unknown', 'origin_changed')

  const first = reading(s, s.first, now)
  if (first.code) {
    evidence.code = first.code
    return verdict('blocked', 'rejection_code')
  }
  const reload = reading(s, s.reload, now)
  if (reload.code) {
    evidence.code = reload.code
    return verdict('blocked', 'rejection_code')
  }
  // The geometry moved under her finger: a tap from another layout is not evidence of anything, unless the site's own
  // clearance cookie says the challenge passed.
  if (s.geometry === 'changed' && !clearance.present) return verdict('unknown', 'geometry_changed')

  // 1. The site's clearance cookie is the strongest evidence: present and not expired.
  if (clearance.present && !first.barrier) return verdict('clear', 'clearance_cookie')
  if (clearance.present && first.barrier) return verdict('unknown', 'clearance_but_barrier')

  // 2. Still in front of the barrier: she did not finish it (or the site rejected it above).
  if (first.barrier) {
    if (!s.reload && s.expectedBlocked) return verdict('unknown', 'barrier_persists')
    if (reload.barrier) return verdict('unknown', 'barrier_persists')
    return verdict('unknown', 'barrier_persists')
  }

  // 3. No barrier in front. For a gated page the structural change is the evidence: challenge frames gone and either
  // a document the challenge navigated to, or the same URL asked again without the barrier.
  if (s.expectedBlocked) {
    if (!hosts.length && (evidence.documentChanged || (s.reload && !reload.barrier))) return verdict('clear', 'barrier_gone')
    if (hosts.length) {
      if (s.reload && !reload.barrier) return verdict('clear', 'barrier_gone')
      return verdict('unknown', 'challenge_frame_present')
    }
    if (!s.reload) return verdict('unknown', 'no_reload_check')
    return verdict('unknown', 'insufficient_evidence')
  }

  // 4. A widget inside a form (not an interstitial): no clearance cookie means the page itself must show it, and the
  // probe cannot read inside a cross-origin widget. Never claim a solve we cannot see.
  if (s.reload && !reload.barrier && !hosts.length) return verdict('clear', 'barrier_gone')
  return verdict('unknown', hosts.length ? 'widget_no_clearance' : 'insufficient_evidence')
}

/** Whether asking the URL again could still change an `unknown` verdict into evidence. */
export function reloadWouldHelp(s: ChallengeSignals): boolean {
  if (s.reload || s.reloadError) return false
  if (!sameOrigin(s.origin, s.first.url)) return false
  const first = reading(s, s.first, Date.now())
  if (first.code || first.barrier) return false
  const clearance = clearanceOf(s.cookies, Date.now())
  if (clearance.present) return false
  // Only the gated-page case: a challenge frame still on a form page keeps its widget after the reload.
  return s.expectedBlocked
}

/** What the desktop sees of a held challenge without reading the page (its `challenge_state`). */
export interface ChallengeOutside {
  url: string
  /** The document in front still says it is a challenge. */
  challenge?: string
  /** A page committed in the window since she took it. */
  navigated: boolean
  holder?: string
  challengeId?: string
  cookies: { name: string; expires?: number }[]
}

/** The desktop's answer, field by field: anything malformed is no observation at all. */
export function challengeOutside(raw: unknown): ChallengeOutside | undefined {
  const x = raw as Record<string, unknown> | undefined
  if (!x || typeof x !== 'object' || typeof x.url !== 'string' || typeof x.navigated !== 'boolean' || !Array.isArray(x.cookies)) return undefined
  const cookies = x.cookies.filter((c): c is { name: string; expires?: number } => !!c && typeof (c as any).name === 'string').slice(0, 8).map((c) => ({ name: c.name.slice(0, 80), ...(typeof c.expires === 'number' && Number.isFinite(c.expires) ? { expires: c.expires } : {}) }))
  return {
    url: x.url,
    navigated: x.navigated,
    cookies,
    ...(typeof x.challenge === 'string' ? { challenge: x.challenge } : {}),
    ...(typeof x.holder === 'string' ? { holder: x.holder } : {}),
    ...(typeof x.challengeId === 'string' ? { challengeId: x.challengeId } : {}),
  }
}

/**
 * While she still holds the page: is the challenge passed beyond doubt, so the agent may go on without her pressing
 * «Listo, sigue»? Only the strongest evidence, and all of it at once: this lease's own window, still hers; the site's
 * clearance cookie present and not expired; a page committed since she took it, on the lease's origin; and the
 * document in front no longer saying it is a challenge. Anything less waits for her: she can always press it herself.
 * It is only the reason to look; the verdict proper is still read from the page once the window is back.
 */
export function clearedWhileHeld(lease: Pick<ChallengeLease, 'id' | 'origin'>, outside: ChallengeOutside | undefined, now = Date.now()): boolean {
  if (!outside || outside.challengeId !== lease.id || outside.holder !== 'person') return false
  if (!outside.navigated || knownChallengeMark(outside.challenge) || !sameOrigin(lease.origin, outside.url)) return false
  return clearanceOf(outside.cookies, now).present
}
