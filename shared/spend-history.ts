/**
 * GET /api/budget/history?from=AAAA-MM-DD&to=AAAA-MM-DD: what her AIs cost, read from the ledger every call is
 * written in (services/budget.ts), with the same sums as the cap. Nothing here is estimated: a call whose cost is
 * not known is counted as a call (`unknownCalls`) and never as 0, and what is still set aside for calls without a
 * cost is `heldUsd`, apart from what was spent. Days are her local days, as the ledger writes them.
 */
export interface SpendCounts {
  /** Calls with a known cost, in US$. */
  spentUsd: number
  /** Set aside for calls without a cost yet or ever (in flight, kept after a failure, settled without one), in US$. */
  heldUsd: number
  calls: number
  /** Calls whose cost is unknown: no price, or the provider sent no token counts. */
  unknownCalls: number
  /** Calls on her plan (ChatGPT): their 0 is not money. */
  planCalls: number
  /** Calls to a model on her Mac: their 0 is not money either. */
  localCalls: number
}

/** One day and one provider. */
export interface SpendCell extends SpendCounts {
  /** AAAA-MM-DD, her local day. */
  day: string
  provider: string
  /** What Faro spent on what it did on its own (its own cap), in US$, among `spentUsd`. */
  aloneUsd: number
  aloneCalls: number
}

export interface SpendModel extends SpendCounts {
  provider: string
  model: string
}

export interface SpendAgent extends SpendCounts {
  /** null: calls of no agent (Faro's own upkeep). */
  agentId: string | null
  /** null: no agent, or one that no longer exists. */
  name: string | null
}

/** Weighted measurements for settled calls which recorded a positive input-token count. */
export interface PromptCacheStats {
  provider: string
  model: string
  purpose: string
  callsWithInput: number
  totalInputTokens: number
  measuredCalls: number
  measuredInputTokens: number
  cachedInputTokens: number
  /** Cached input divided by measured input, null when no call supplied both counts. */
  hitRate: number | null
}

export interface SpendHistory {
  from: string
  to: string
  /** Only the days and providers with calls, by day and then provider. */
  cells: SpendCell[]
  /** The period's models: the most spent and set aside first, then the most calls. */
  models: SpendModel[]
  /** The period's agents, in the same order. */
  agents: SpendAgent[]
  /** Older bases omit this breakdown. */
  promptCache?: PromptCacheStats[]
  /** Her caps today, in US$; null: none. */
  caps: { dailyUsd: number | null; monthlyUsd: number | null; aloneDailyUsd: number | null }
}
