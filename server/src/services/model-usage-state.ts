import { runsOut } from '../providers/types.ts'
import type { ModelUsageBalance } from '../../../shared/model-usage.ts'

/*
 * Leaf in-memory store for the balance a chat call's headers gave, exhaustion markers, and cached official balances.
 * Kept free of imports from `providers/catalog.ts` or `app.ts` so every provider adapter can import it directly
 * without ESM circular-initialization cycles.
 */

const NO_CREDIT_RE = /insufficient_quota|billing_hard_limit|credit_balance|exceeded your current quota|insufficient (usd|balance|credits?|quota|funds)|usage_limit/i

export interface CachedBalance {
  at: number
  balance: ModelUsageBalance
  unavailable?: boolean
}

export interface PassiveState {
  balance?: ModelUsageBalance
  exhausted?: {
    at: number
    reason: 'subscription_limit' | 'no_credit'
    resetAt?: string
  }
}

export const balanceCache = new Map<string, CachedBalance>()
export const passiveUsage = new Map<string, PassiveState>()
/** Counts the times a provider's cache was cleared (its key or address changed): a read that began before is not kept. */
const generations = new Map<string, number>()
let allCleared = 0
export const usageGeneration = (providerId: string): number => (generations.get(providerId) ?? 0) + allCleared

export function clearModelUsageCache(providerId?: string) {
  if (providerId) {
    balanceCache.delete(providerId)
    passiveUsage.delete(providerId)
    generations.set(providerId, (generations.get(providerId) ?? 0) + 1)
    return
  }
  balanceCache.clear()
  passiveUsage.clear()
  allCleared++
}

function finiteNum(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : undefined
}

const MAX_DATE_MS = 8.64e15

function safeIso(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0 || ms >= MAX_DATE_MS) return undefined
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
}

/** Parses ISO dates, unix timestamps (s or ms), retry-after seconds, or OpenAI-style durations ("1m30s", "500ms"). */
export function parseResetAt(raw: string | null | undefined, nowMs = Date.now()): string | undefined {
  if (!raw) return undefined
  const s = raw.trim()
  if (!s) return undefined

  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (!Number.isFinite(n) || n < 0) return undefined
    if (n > 1e12) return safeIso(n)
    if (n > 1e9) return safeIso(n * 1000)
    return safeIso(nowMs + n * 1000)
  }

  const dur = /^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i.exec(s)
  if (dur && dur.slice(1).some(Boolean)) {
    const ms =
      Number(dur[1] ?? 0) * 86_400_000 +
      Number(dur[2] ?? 0) * 3_600_000 +
      Number(dur[3] ?? 0) * 60_000 +
      Number(dur[4] ?? 0) * 1000 +
      Number(dur[5] ?? 0)
    if (Number.isFinite(ms) && ms > 0) return safeIso(nowMs + ms)
  }

  const parsed = Date.parse(s)
  return safeIso(parsed)
}

/**
 * What a normal chat call says of her balance, in its headers (Venice). A provider's per-minute request windows
 * (`x-ratelimit-*`) are deliberately not read: they are neither her balance nor her plan's quota. `generation` is
 * usageGeneration() as it was when the call was sent.
 */
export function noteProviderResponse(providerId: string, headers: Headers, opts?: { model?: string; status?: number; generation?: number }) {
  if (!providerId) return
  // An answer to a call sent with the key she has since changed speaks of the other account: it is not kept.
  if (opts?.generation !== undefined && opts.generation !== usageGeneration(providerId)) return
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const cur: PassiveState = passiveUsage.get(providerId) ?? {}

  const veniceUsd = finiteNum(headers.get('x-venice-balance-usd'))
  const veniceDiem = finiteNum(headers.get('x-venice-balance-diem'))
  if (veniceUsd !== undefined && (veniceUsd > 0 || veniceDiem === undefined || veniceDiem <= 0)) {
    cur.balance = {
      remainingUsd: Math.max(0, veniceUsd),
      currency: 'USD',
      source: 'header',
      updatedAt: nowIso,
    }
  } else if (veniceDiem !== undefined) {
    cur.balance = {
      remainingUsd: Math.max(0, veniceDiem),
      currency: 'DIEM',
      source: 'header',
      updatedAt: nowIso,
    }
  }

  if (opts?.status !== undefined && opts.status >= 200 && opts.status < 300) {
    delete cur.exhausted
  }

  passiveUsage.set(providerId, cur)
}

/** Records plan limit or exhausted credit errors observed during normal chat calls. */
export function noteProviderUsageError(
  providerId: string,
  error: { status?: number; code?: string; message?: string; headers?: Headers; resetAt?: string } | unknown,
) {
  if (!providerId || !error || typeof error !== 'object') return
  const err = error as { status?: number; code?: string; message?: string; headers?: Headers; resetAt?: string }
  if (err.headers instanceof Headers) {
    noteProviderResponse(providerId, err.headers, { status: err.status })
  }

  const code = typeof err.code === 'string' ? err.code : ''
  const msg = typeof err.message === 'string' ? err.message : ''
  const isSubLimit = code === 'subscription_sharing_usage_limit_exceeded'
  const isNoCredit =
    err.status === 402 ||
    (err.status === 429 && NO_CREDIT_RE.test(`${code} ${msg}`)) ||
    runsOut(err) === 'out'

  if (!isSubLimit && !isNoCredit) return

  const cur: PassiveState = passiveUsage.get(providerId) ?? {}
  const resetAt = err.resetAt ?? (err.headers instanceof Headers ? parseResetAt(err.headers.get('retry-after')) : undefined)
  cur.exhausted = {
    at: Date.now(),
    reason: isSubLimit ? 'subscription_limit' : 'no_credit',
    ...(resetAt ? { resetAt } : {}),
  }
  passiveUsage.set(providerId, cur)
}

/** Clears exhaustion state when a new call on `providerId` succeeds. */
export function noteProviderSuccess(providerId: string) {
  if (!providerId) return
  const cur = passiveUsage.get(providerId)
  if (!cur?.exhausted) return
  delete cur.exhausted
  passiveUsage.set(providerId, cur)
}
