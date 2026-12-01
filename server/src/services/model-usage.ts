import type { App } from '../app.ts'
import { providerById } from '../providers/catalog.ts'
import { flatPrice } from '../providers/prices.ts'
import {
  balanceCache,
  clearModelUsageCache,
  noteProviderResponse,
  noteProviderSuccess,
  noteProviderUsageError,
  parseResetAt,
  passiveUsage,
  usageGeneration,
  type CachedBalance,
} from './model-usage-state.ts'
import type { ModelUsageBalance, ModelUsageMode, ModelUsageSnapshot, ModelUsageSpend, ModelUsageSubscription, ModelUsageTone } from '../../../shared/model-usage.ts'

export { clearModelUsageCache, noteProviderResponse, noteProviderSuccess, noteProviderUsageError, parseResetAt }

/*
 * What is left for the model she is talking to (GET /api/model-usage):
 *   - The provider's own answer where it documents one: OpenRouter (`/key`: what is left of the key's limit; `/credits`
 *     only answers a management key) and DeepSeek (`/user/balance`). Kept ~90 s, one call at a time per provider,
 *     5 s to answer, and silent when it does not (it never breaks the chat and never leaks a key or an error).
 *   - A balance header on a normal chat call (Venice; model-usage-state.ts).
 *   - Faro's own ledger (`model_spend`) and her caps when the provider says nothing.
 * A provider's per-minute request windows (`x-ratelimit-*`) are not her balance nor her plan's quota: they never set
 * the tone or the figure here.
 */

const BALANCE_TTL_MS = 90_000
const BALANCE_TIMEOUT_MS = 5_000
/** A «refresh» right after another reads what the first one brought. */
const REFRESH_FLOOR_MS = 3_000
const LOW_RATIO = 0.2
const LOW_USD_WITHOUT_TOTAL = 1
const CHATGPT_USAGE_URL = 'https://chatgpt.com/#settings/Usage'

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined)

async function getJson(url: string, apiKey: string): Promise<any | undefined> {
  const res = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS) })
  if (!res.ok) return undefined
  return res.json().catch(() => undefined)
}

/**
 * OpenRouter. An ordinary key reads `/key`: what is left of its own limit (`limit_remaining`), or of the budget that
 * would stop it first. A key with no limit says nothing about the account's credits; only a management key may read
 * `/credits`, so that is tried last and only counts when it answers.
 */
async function fetchOpenRouterBalance(baseUrl: string, apiKey: string): Promise<CachedBalance | undefined> {
  const root = baseUrl.replace(/\/$/, '')
  const nowMs = Date.now()
  const updatedAt = new Date(nowMs).toISOString()
  const key = (await getJson(`${root}/key`, apiKey))?.data
  if (key && typeof key === 'object') {
    const limit = num(key.limit)
    const left = num(key.limit_remaining)
    if (limit !== undefined && limit > 0 && left !== undefined) {
      return { at: nowMs, balance: { remainingUsd: Math.max(0, left), totalUsd: limit, usedUsd: Math.max(0, limit - left), currency: 'USD', source: 'provider', updatedAt } }
    }
    const budget = key.effective_budget
    const cap = num(budget?.limit_usd)
    const capLeft = num(budget?.remaining_usd)
    if (cap !== undefined && cap > 0 && capLeft !== undefined) {
      return { at: nowMs, balance: { remainingUsd: Math.max(0, capLeft), totalUsd: cap, usedUsd: Math.max(0, cap - capLeft), currency: 'USD', source: 'provider', updatedAt } }
    }
  }
  const credits = (await getJson(`${root}/credits`, apiKey))?.data
  const total = num(credits?.total_credits)
  const used = num(credits?.total_usage)
  if (total === undefined || used === undefined) return undefined
  return { at: nowMs, balance: { remainingUsd: Math.max(0, total - used), totalUsd: total, usedUsd: Math.max(0, used), currency: 'USD', source: 'provider', updatedAt } }
}

async function fetchDeepSeekBalance(baseUrl: string, apiKey: string): Promise<CachedBalance | undefined> {
  const root = baseUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '')
  const body = await getJson(`${root}/user/balance`, apiKey)
  const infos: any[] = Array.isArray(body?.balance_infos) ? body.balance_infos : []
  const picked =
    infos.find((x) => String(x?.currency ?? '').toUpperCase() === 'USD' && Number.isFinite(Number(x?.total_balance))) ??
    infos.find((x) => Number.isFinite(Number(x?.total_balance)))
  if (!picked) return undefined
  const remaining = Math.max(0, Number(picked.total_balance))
  const currency = typeof picked.currency === 'string' && picked.currency.trim() ? picked.currency.trim().toUpperCase() : 'USD'
  const nowMs = Date.now()
  return { at: nowMs, unavailable: body?.is_available === false, balance: { remainingUsd: remaining, currency, source: 'provider', updatedAt: new Date(nowMs).toISOString() } }
}

/** One read at a time per provider and key (its generation): twenty taps on «refresh» are one call. */
const flying = new Map<string, Promise<CachedBalance | undefined>>()
/**
 * When a read last came back with nothing to say (a key with no limit of its own, a provider that did not answer), by
 * provider and key: it is not asked again until a read with something to say would be, so a plain read at the end of
 * every turn is not two calls with her key each time.
 */
const nothingSaid = new Map<string, number>()

async function resolveOfficialBalance(app: App, providerId: string, refresh: boolean): Promise<{ entry?: CachedBalance; stale: boolean }> {
  if (providerId !== 'openrouter' && providerId !== 'deepseek') return { stale: false }
  const cached = balanceCache.get(providerId)
  const age = cached ? Date.now() - cached.at : Infinity
  if (cached && age < (refresh ? REFRESH_FLOOR_MS : BALANCE_TTL_MS)) return { entry: cached, stale: false }
  // The key the cache was read with: a read that began before she changed the key (configure() clears the cache)
  // must not fill it again with the other account's balance.
  const generation = usageGeneration(providerId)
  const flightKey = `${providerId}:${generation}`
  const quiet = nothingSaid.get(flightKey)
  if (quiet !== undefined && Date.now() - quiet < (refresh ? REFRESH_FLOOR_MS : BALANCE_TTL_MS)) return cached ? { entry: cached, stale: true } : { stale: false }
  try {
    let flight = flying.get(flightKey)
    if (!flight) {
      flight = (async () => {
        const cfg = await app.providers.config(providerId)
        if (!cfg.apiKey) return undefined
        return providerId === 'openrouter' ? fetchOpenRouterBalance(cfg.baseUrl, cfg.apiKey) : fetchDeepSeekBalance(cfg.baseUrl, cfg.apiKey)
      })().finally(() => {
        if (flying.get(flightKey) === flight) flying.delete(flightKey)
      })
      flying.set(flightKey, flight)
    }
    const fresh = await flight
    if (usageGeneration(providerId) !== generation) return { stale: false }
    if (fresh) {
      nothingSaid.delete(flightKey)
      balanceCache.set(providerId, fresh)
      return { entry: fresh, stale: false }
    }
    nothingSaid.set(flightKey, Date.now())
  } catch {
    // Silent: it never breaks the chat and never shows a raw error or a credential.
    nothingSaid.set(flightKey, Date.now())
  }
  if (usageGeneration(providerId) !== generation) return { stale: false }
  return cached ? { entry: cached, stale: true } : { stale: false }
}

export async function getModelUsage(app: App, opts: { agentId?: string; refresh?: boolean } = {}): Promise<ModelUsageSnapshot> {
  const agents = app.agents.list()
  const agent = (opts.agentId ? agents.find((a) => a.id === opts.agentId) : undefined) ?? agents.find((a) => a.role === 'main') ?? agents[0]
  const fallback = !agent ? app.providers.defaultChoice() : undefined
  const providerId = agent?.provider ?? fallback?.provider ?? ''
  const model = agent?.model ?? fallback?.model ?? ''
  const provider = providerId ? providerById(providerId) : undefined
  const providerLabel = provider?.label ?? (providerId || '—')
  const modelLabel = (providerId && model ? app.providers.cachedModelLabel(providerId, model) : undefined) ?? (model || '—')

  const flat = providerId ? flatPrice(providerId) : undefined
  const mode: ModelUsageMode =
    provider?.auth === 'oauth' || flat?.source === 'subscription' ? 'subscription' : !providerId || provider?.auth === 'none' || flat?.source === 'free' || model.endsWith(':free') ? 'free' : 'api'

  const nowMs = Date.now()
  const refreshedAt = new Date(nowMs).toISOString()

  const summary =
    providerId && model
      ? app.providers.budget.modelUsageSummary({ provider: providerId, model, agentId: agent?.id })
      : { model: { todayUsd: 0, monthUsd: 0, callsToday: 0, tokensToday: 0, unknownCalls: 0 }, provider: { callsToday: 0, tokensToday: 0, calls7d: 0, tokens7d: 0 }, caps: { capDailyUsd: undefined, capMonthlyUsd: undefined, tightest: undefined } }

  const spend: ModelUsageSpend = {
    todayUsd: summary.model.todayUsd,
    monthUsd: summary.model.monthUsd,
    callsToday: summary.model.callsToday,
    tokensToday: summary.model.tokensToday,
    ...(summary.model.unknownCalls > 0 ? { unknownCalls: summary.model.unknownCalls } : {}),
    ...(summary.caps.capDailyUsd !== undefined ? { capDailyUsd: summary.caps.capDailyUsd } : {}),
    ...(summary.caps.capMonthlyUsd !== undefined ? { capMonthlyUsd: summary.caps.capMonthlyUsd } : {}),
    ...(summary.caps.tightest ? { capUsd: summary.caps.tightest.capUsd, remainingCapUsd: summary.caps.tightest.remainingUsd, capPeriod: summary.caps.tightest.period } : {}),
  }

  const pState = providerId ? passiveUsage.get(providerId) : undefined
  let exhausted = pState?.exhausted
  if (exhausted?.resetAt) {
    const resetMs = Date.parse(exhausted.resetAt)
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      exhausted = undefined
      if (pState) delete pState.exhausted
    }
  }

  const official = mode === 'api' ? await resolveOfficialBalance(app, providerId, opts.refresh === true) : { stale: false }

  let balance: ModelUsageBalance | undefined
  if (mode === 'api') {
    if (official.entry) balance = official.entry.balance
    else if (pState?.balance) balance = pState.balance
    else if (summary.caps.tightest) balance = { remainingUsd: summary.caps.tightest.remainingUsd, totalUsd: summary.caps.tightest.capUsd, usedUsd: summary.caps.tightest.usedUsd, currency: 'USD', source: 'budget', updatedAt: refreshedAt }
  }

  let subscription: ModelUsageSubscription | undefined
  if (mode === 'subscription') {
    subscription = {
      callsToday: summary.provider.callsToday,
      calls7d: summary.provider.calls7d,
      tokensToday: summary.provider.tokensToday,
      tokens7d: summary.provider.tokens7d,
      limitReached: Boolean(exhausted),
      ...(exhausted?.resetAt ? { resetAt: exhausted.resetAt } : {}),
      ...(providerId === 'chatgpt' ? { manageUrl: CHATGPT_USAGE_URL } : {}),
    }
  }

  let tone: ModelUsageTone = 'calm'
  const capTight = mode === 'api' ? summary.caps.tightest : undefined
  const balanceExhausted = balance !== undefined && (balance.remainingUsd <= 0.0001 || official.entry?.unavailable === true)
  const capExhausted = capTight !== undefined && capTight.remainingUsd <= 0.0001
  if (mode !== 'free' && (exhausted || balanceExhausted || capExhausted)) {
    tone = 'exhausted'
  } else if (mode !== 'free') {
    const balanceLow =
      balance !== undefined && (balance.totalUsd !== undefined && balance.totalUsd > 0 ? balance.remainingUsd / balance.totalUsd < LOW_RATIO : balance.currency === 'USD' && balance.remainingUsd < LOW_USD_WITHOUT_TOTAL)
    const capLow = capTight !== undefined && capTight.capUsd > 0 && capTight.remainingUsd / capTight.capUsd < LOW_RATIO
    if (balanceLow || capLow) tone = 'low'
  }

  return {
    providerId,
    providerLabel,
    model,
    modelLabel,
    mode,
    tone,
    ...(balance ? { balance } : {}),
    ...(subscription ? { subscription } : {}),
    spend,
    refreshedAt,
    ...(official.stale ? { stale: true } : {}),
  }
}
