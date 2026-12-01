/**
 * GET /api/model-usage?agentId=<id>&refresh=1: what is left for the model she is talking to, shown in the chat header.
 *
 * Official sources only: the provider's own answer where it documents one (OpenRouter `/key`, DeepSeek
 * `/user/balance`), a balance header on a normal chat call (Venice), and Faro's own ledger (`model_spend`) with her
 * caps. Nothing is invented, and no secret or raw error body leaves the server. A provider's per-minute request
 * windows (`x-ratelimit-*`) say nothing about her balance or her plan, so they are never part of this.
 */

export type ModelUsageMode = 'subscription' | 'api' | 'free'

export type ModelUsageTone = 'calm' | 'low' | 'exhausted'

export interface ModelUsageBalance {
  remainingUsd: number
  totalUsd?: number
  usedUsd?: number
  currency: string
  source: 'provider' | 'header' | 'budget'
  updatedAt: string
}

export interface ModelUsageSubscription {
  callsToday: number
  calls7d: number
  tokensToday: number
  tokens7d: number
  limitReached?: boolean
  resetAt?: string
  manageUrl?: string
}

export interface ModelUsageSpend {
  todayUsd: number
  monthUsd: number
  callsToday: number
  tokensToday: number
  /** Today's calls whose price nobody knows: their cost is not in `todayUsd` (never counted as zero). */
  unknownCalls?: number
  capDailyUsd?: number
  capMonthlyUsd?: number
  /** The exact active cap (USD) that `remainingCapUsd` is measured against (global or per-agent). */
  capUsd?: number
  remainingCapUsd?: number
  capPeriod?: 'day' | 'month'
}

export interface ModelUsageSnapshot {
  providerId: string
  providerLabel: string
  model: string
  modelLabel: string
  mode: ModelUsageMode
  tone: ModelUsageTone
  balance?: ModelUsageBalance
  subscription?: ModelUsageSubscription
  spend: ModelUsageSpend
  refreshedAt: string
  /** The provider did not answer this time: `balance` is the last one read (its own `updatedAt` says when). */
  stale?: boolean
}

export function isModelUsageSnapshot(v: unknown): v is ModelUsageSnapshot {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    typeof o.providerId === 'string' &&
    typeof o.providerLabel === 'string' &&
    typeof o.model === 'string' &&
    typeof o.modelLabel === 'string' &&
    (o.mode === 'subscription' || o.mode === 'api' || o.mode === 'free') &&
    (o.tone === 'calm' || o.tone === 'low' || o.tone === 'exhausted') &&
    typeof o.refreshedAt === 'string' &&
    !!o.spend &&
    typeof o.spend === 'object'
  )
}
