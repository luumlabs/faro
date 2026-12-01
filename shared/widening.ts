/*
 * «Narrowing is free from anywhere; widening is hers to prove.» Whether a change widens what Faro may do is decided
 * here, from the value that is stored and the one that is asked for: one small pure function per kind of thing.
 * The server asks them before each change (and then wants the Mac, or a Face ID proof: server/src/api/proof.ts);
 * the apps ask the same ones to know whether a change needs Face ID at all (ui/src/ajustes/acts.ts `signed`).
 *
 * When a requested value cannot be read, the answer is «widens»: a paired phone is refused rather than trusted.
 * No imports: the same code in Node and in the phone's web view.
 */

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** What `requested` has that `current` does not: tools added, agents added, topics added. Removing is never here. */
export function added(current: unknown, requested: unknown): string[] {
  const have = new Set(strings(current))
  return [...new Set(strings(requested))].filter((x) => !have.has(x))
}

// ── What an agent may see of her money ──

export const BANK_ACCESS_RANK: Record<string, number> = { none: 0, balances: 1, transactions: 2 }

/** none < balances < transactions. An unknown stored value is «none»; an unknown requested one is refused by the route. */
export function bankAccessRaised(current: unknown, next: unknown): boolean {
  const rank = (v: unknown) => (typeof v === 'string' && Object.hasOwn(BANK_ACCESS_RANK, v) ? BANK_ACCESS_RANK[v]! : undefined)
  const to = rank(next)
  return to !== undefined && to > (rank(current) ?? 0)
}

// ── What an agent sees of her memory ──

export const MEMORY_ACCESS_RANK: Record<string, number> = { own: 0, profile: 1, shared: 2 }

/** own < profile < shared. A value that is not one of the three changes nothing (the server ignores it). */
export function memoryAccessRaised(current: unknown, next: unknown): boolean {
  const rank = (v: unknown) => (typeof v === 'string' && Object.hasOwn(MEMORY_ACCESS_RANK, v) ? MEMORY_ACCESS_RANK[v]! : undefined)
  const to = rank(next)
  return to !== undefined && to > (rank(current) ?? MEMORY_ACCESS_RANK.shared!)
}

// ── Spending caps ──

/**
 * A cap as it is written in a request: `undefined` (not mentioned: stays as it is), `null` or '' (no cap), an
 * amount (a number, or «12,50»). Anything else is 'unreadable'. The same reading as the server's budget.
 */
export function capOf(v: unknown): number | null | undefined | 'unreadable' {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'unreadable'
  return Math.round(n * 10_000) / 10_000
}

/** A cap is raised when it goes up or goes away. No cap → a cap, a lower cap, or the same one: not raised. */
export function capRaised(current: number | null | undefined, requested: unknown): boolean {
  const next = capOf(requested)
  if (next === undefined) return false
  if (next === 'unreadable') return true
  const now = current ?? null
  if (now === null) return false
  return next === null || next > now
}

/**
 * What Faro may spend by itself a day (Ajustes, `aloneDailyUsd`): 0 means no cap, so it is raised when it goes up or
 * becomes 0. A value that cannot be read counts as raised.
 */
export function aloneCapRaised(current: unknown, requested: unknown): boolean {
  const next = capOf(requested)
  if (next === undefined) return false
  if (next === 'unreadable' || next === null) return true
  const room = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? (n > 0 ? n : Infinity) : Infinity)
  return room(next) > room(current)
}

export interface Caps {
  dailyUsd?: number | null
  monthlyUsd?: number | null
}

/** PUT /api/budget: any cap raised or removed, hers or one agent's (`null` for an agent removes both of its caps). */
export function budgetWidens(current: Caps & { agents?: Record<string, Caps | undefined> }, input: { dailyUsd?: unknown; monthlyUsd?: unknown; agents?: unknown }): boolean {
  if (capRaised(current.dailyUsd, input.dailyUsd) || capRaised(current.monthlyUsd, input.monthlyUsd)) return true
  if (input.agents === undefined || input.agents === null) return false
  if (typeof input.agents !== 'object' || Array.isArray(input.agents)) return false
  for (const [agentId, caps] of Object.entries(input.agents as Record<string, unknown>)) {
    const now = current.agents?.[agentId] ?? {}
    if (caps === null) {
      if ((now.dailyUsd ?? null) !== null || (now.monthlyUsd ?? null) !== null) return true
      continue
    }
    if (typeof caps !== 'object') return true
    const c = caps as { dailyUsd?: unknown; monthlyUsd?: unknown }
    if (capRaised(now.dailyUsd, c.dailyUsd) || capRaised(now.monthlyUsd, c.monthlyUsd)) return true
  }
  return false
}

// ── An agent ──

export interface AgentNow {
  role: string
  provider: string
  model: string
  tools: readonly string[]
  sensitiveOk: readonly string[]
  memoryAccess: string
  persona: string
  notes: string
  dailyBudgetUsd: number | null
}

/**
 * PATCH /api/agents/:id. `mac`: what only the Mac app may do (more tools, more delicate topics, more of her memory,
 * becoming the main agent, other standing instructions). `proof`: what a phone may do with Face ID (a higher or no
 * cap: money). Fewer tools, fewer topics, less memory, a lower cap, another model to think with: neither.
 */
export function agentPatchWidens(current: AgentNow, patch: Record<string, unknown>): { mac: string[]; proof: string[] } {
  const mac: string[] = []
  const proof: string[] = []
  if (patch.tools !== undefined && patch.tools !== null && (!Array.isArray(patch.tools) || added(current.tools, patch.tools).length)) mac.push('tools')
  if (Array.isArray(patch.sensitiveOk) && added(current.sensitiveOk, patch.sensitiveOk).length) mac.push('sensitiveOk')
  if (memoryAccessRaised(current.memoryAccess, patch.memoryAccess)) mac.push('memoryAccess')
  if (patch.role === 'main' && current.role !== 'main') mac.push('role')
  for (const text of ['persona', 'notes'] as const) if (patch[text] !== undefined && patch[text] !== current[text]) mac.push(text)
  // Its line and its skills are read by the model too (who it is, what it knows how to do): standing words, like
  // `persona`. They are not in what the server tells a phone it has, so any value counts as a change.
  for (const text of ['tagline', 'skills'] as const) if (patch[text] !== undefined) mac.push(text)
  if (capRaised(current.dailyBudgetUsd, patch.dailyBudgetUsd)) proof.push('dailyBudgetUsd')
  return { mac, proof }
}
