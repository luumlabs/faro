import { vaultApplies, type VaultEditReview } from '../../../shared/vault-edit-review.ts'

/** The server owns this policy. Absence is the legacy, ordinary question contract. */
export type ReplyPolicy = 'text_or_choice' | 'choice_only'
/** `plain`: her words go as she wrote them («Enviar tal cual»), after this app held them as a password. */
export type Choice = { option: string } | { later: true } | { text: string; plain?: true }

export interface AskPolicyContext {
  id: string
  replyPolicy?: ReplyPolicy
  vaultEdit?: VaultEditReview
  status: string
  conversationId: string | null
  originConversationId?: string | null
  options: { id: string }[]
  /** A new agent Faro proposes: «Crear» is her yes for the card with exactly this seal. */
  agentSuggestion?: { token: string }
}

export const choiceOnly = (ask: { replyPolicy?: ReplyPolicy } | undefined) => ask?.replyPolicy === 'choice_only'
/** «Aplicar», «Dejar como está», and on a card that asks her which entry to delete, each «Borrar esta». */
export const isVaultOption = (id: string) => vaultApplies(id) || id === 'vault-decline'
/** Reserved options also protect old notices whose payload predates the complete review. */
export const vaultReviewRequired = (ask: { vaultEdit?: VaultEditReview; options: { id: string }[] } | undefined) =>
  !!ask && (!!ask.vaultEdit || ask.options.some((o) => isVaultOption(o.id)))
export const protectsConversation = (ask: AskPolicyContext, id: string | null | undefined) =>
  !!id && choiceOnly(ask) && ask.status === 'open' && (ask.conversationId === id || ask.originConversationId === id)

/**
 * One action only: an option+text object must never smuggle text past the button check. Her words may carry only
 * that she sends them as she wrote them (`plain: true`).
 */
export function readChoice(raw: unknown): Choice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  const keys = Object.keys(c).length
  const plain = keys === 2 && c.plain === true && typeof c.text === 'string'
  if (keys !== 1 && !plain) return null
  if (typeof c.option === 'string' && c.option.trim()) return { option: c.option }
  if (c.later === true) return { later: true }
  if (typeof c.text === 'string' && c.text.trim()) return plain ? { text: c.text.trim(), plain: true } : { text: c.text.trim() }
  return null
}

export function choiceAllowed(ask: AskPolicyContext, c: Choice): boolean {
  if (ask.status !== 'open') return false
  if ('option' in c) return ask.options.some((o) => o.id === c.option) && (!vaultReviewRequired(ask) || isVaultOption(c.option))
  // A private question must retain its explicit exit button; postponing it would hide that exit.
  return !choiceOnly(ask) && !vaultReviewRequired(ask)
}

/** Only a complete card can supply the token from the version it actually rendered. */
export function reviewedVaultChoice(ask: AskPolicyContext, c: Choice, renderedToken?: string): boolean {
  return !!renderedToken && renderedToken === ask.vaultEdit?.token && 'option' in c && isVaultOption(c.option) && choiceAllowed(ask, c)
}

/** Changing a question's contract cancels the old field, selection and asynchronous UI callbacks. */
export function askContract(ask: AskPolicyContext): string {
  return JSON.stringify([ask.id, ask.replyPolicy ?? 'text_or_choice', ask.options.map((o) => o.id), ask.vaultEdit, ask.agentSuggestion?.token ?? null])
}

/** Old GETs and answer echoes cannot undo a remediation, even when their timestamps tie. */
export function mergeAskRevision<T extends AskPolicyContext & { updatedAt: string }>(before: T | undefined, next: T): T {
  if (!before) return next
  // A vault decision is terminal. A late response cannot revive or replace an observed withdrawal/answer.
  if (vaultReviewRequired(before) && before.status !== 'open') return before
  if (vaultReviewRequired(before) && (!vaultReviewRequired(next) || (before.vaultEdit && !next.vaultEdit))) return before
  if (choiceOnly(before) && !choiceOnly(next)) return before
  if (choiceOnly(next) && !choiceOnly(before)) return next
  if (before.status !== 'open' && next.status === 'open' && Date.parse(next.updatedAt) <= Date.parse(before.updatedAt)) return before
  return Date.parse(next.updatedAt) < Date.parse(before.updatedAt) ? before : next
}
