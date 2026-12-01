import type { VaultItem } from '../services/vault.ts'
import { Vault } from '../services/vault.ts'
import { say } from '../i18n/index.ts'
import { ToolError, type ToolContext } from './types.ts'

/*
 * One note, never two: why the Cofre did not hand over what the agent expected.
 *
 * When a credential exists but cannot be used, the reason is the useful part (she does not let this agent use it, or
 * «caducó el 2026-11-06»), and the generic «no tienes ninguna cuenta» must step aside: two contradictory notes in the
 * same message read as a bug. Whether it was ever this agent's is not known, so it is never called revoked.
 * Both cases end with the same two ways out: give access or reactivate it in the Cofre, or ask the person once and
 * type it.
 */

/** How a saved site is matched against the current page or app. */
export type Matcher = (saved: string) => boolean

/** An explicit account never falls back to another; labels can repeat, ids cannot. */
export function pickCredential<T extends { id: string; label: string; username?: string | null; last4?: string | null }>(items: T[], selector?: string, approvedId?: string): T | undefined {
  if (approvedId !== undefined) {
    const approved = items.find((i) => i.id === approvedId)
    if (!approved) throw new ToolError(say('vault.credentialChanged'))
    return approved
  }
  if (!items.length) return undefined
  const wanted = selector?.trim()
  const exact = wanted && items.find((i) => i.id === wanted)
  if (exact) return exact
  let matches = wanted ? items.filter((i) => i.label === wanted || i.username === wanted || i.last4 === wanted) : items
  if (wanted && matches.length === 0) {
    const low = wanted.toLowerCase()
    const ci = items.filter((i) => i.label.toLowerCase() === low || (i.username ?? '').toLowerCase() === low)
    if (ci.length === 1) matches = ci
  }
  if (matches.length === 1) return matches[0]
  const shown = matches.length ? matches : items
  const list = shown.slice(0, 8).map((i) => [i.id, `«${i.label}»`, i.username || (i.last4 ? `···· ${i.last4}` : '')].filter(Boolean).join(' · ')).join('; ') + (shown.length > 8 ? ` (+${shown.length - 8})` : '')
  throw new ToolError(say(matches.length ? 'vault.credentialAmbiguous' : 'vault.credentialNotMatched', { account: wanted ?? '', list }))
}

function mine(ctx: ToolContext): VaultItem[] {
  try {
    return ctx.app.vault?.list?.() ?? []
  } catch {
    return []
  }
}

/** Every login saved for what the agent is in, whether it can use it or not. */
function candidates(ctx: ToolContext, match: Matcher): VaultItem[] {
  return mine(ctx).filter((i) => i.kind === 'login' && (i.domains ?? []).some((d) => match(d)))
}

/**
 * The note for an unusable credential, already spaced for direct concatenation, or `''` when there is none.
 *
 * @param ctx - Tool context (agent and Cofre).
 * @param match - Matcher for the site or app the agent is in.
 * @returns A sentence, or empty string.
 */
export function custodyNote(ctx: ToolContext, match: Matcher): string {
  const known = candidates(ctx, match)
  if (!known.length) return ''
  const stale = known.find((i) => (i.agents ?? []).includes(ctx.agent.id) && Vault.isExpired(i))
  if (stale) return ` ${say('vault.credentialExpiredFor', { label: stale.label, date: String(stale.expiresAt).slice(0, 10) })}`
  // Not this agent's: it is told there is one it may be given, never what she named it.
  const withheld = known.find((i) => !(i.agents ?? []).includes(ctx.agent.id))
  if (withheld) {
    const saved = (withheld.domains ?? []).find((d) => match(d)) ?? ''
    // Not this agent's and also expired: access alone would not be enough, say both.
    if (Vault.isExpired(withheld)) return ` ${say('vault.credentialNotGrantedExpired', { date: String(withheld.expiresAt).slice(0, 10) })}`
    return ` ${say('vault.credentialNotGrantedFor', { where: saved })}`
  }
  return ''
}

/**
 * A payment card that cannot be used: expired, or simply not granted to this agent.
 *
 * @param ctx - Tool context.
 * @returns A sentence, or empty string.
 */
export function cardNote(ctx: ToolContext): string {
  const cards = mine(ctx).filter((i) => i.kind === 'card')
  const stale = cards.find((i) => (i.agents ?? []).includes(ctx.agent.id) && Vault.isExpired(i))
  if (stale) return ` ${say('vault.cardExpired', { label: stale.label, date: String(stale.expiresAt).slice(0, 10) })}`
  // One this agent may not use: there is one it may be given, never what she named it.
  const withheld = cards.find((i) => !(i.agents ?? []).includes(ctx.agent.id))
  if (withheld) return ` ${say('vault.cardRevokedFor')}`
  return ''
}

/**
 * What this agent does have for an app it cannot match by the label it used: repeating the call with that label (or
 * without one) would have worked, so say which ones exist instead of «you have none».
 *
 * @param ctx - Tool context.
 * @param app - App the agent is filling.
 * @param match - Matcher for this app.
 * @returns A sentence, or empty string.
 */
export function appAccountsNote(ctx: ToolContext, app: { name?: string }, match: Matcher): string {
  const items = mine(ctx).filter((i) => i.kind === 'login' && !Vault.isExpired(i) && (i.agents ?? []).includes(ctx.agent.id) && (i.domains ?? []).some((d) => match(d)))
  if (!items.length) return ''
  const labels = items.slice(0, 4).map((i) => `«${i.label}»`).join(', ')
  return ` ${say('vault.credentialOtherAccount', { app: app.name ?? '', list: labels })}`
}
