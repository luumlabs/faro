import { readableCollaborationPermission } from './collaboration-model.ts'

/*
 * What a permission card may draw and do, decided without React, the window or the catalog, so every rule can be
 * tested as it is (ui/test/permission-card.test.ts). The rules are the server's (server/src/gate/approvals.ts).
 */

export type Decision = 'approve' | 'always' | 'deny'
export interface AlwaysRule {
  conditions: { maxAmountCents?: number; budget?: { amountCents: number; period: 'day' | 'week' | 'month' } }
  expiresAt?: string
}

/** Allow rules in these categories need Face ID / Touch ID (the server's STRONG_RULE_CATEGORIES; a test compares them). */
export const STRONG_RULE_CATEGORIES = new Set(['*', 'payments', 'credentials', 'browser', 'browser_submit', 'mac_sensitive', 'shell', 'messages', 'plugins', 'mcp'])

/**
 * «No» never needs proof. Money and credentials (tier 3), and «Siempre»/«Hoy» for anything that would then act
 * unasked, need the strong proof.
 */
export function needsStrong(a: { tier: number; category: string }, decision: Decision) {
  return decision !== 'deny' && (a.tier >= 3 || (decision === 'always' && STRONG_RULE_CATEGORIES.has(a.category)))
}

/** What the iPhone signs for a decision: byte for byte the server's `approvalMessage`. */
export function approvalSigningMessage(approvalId: string, decision: string, actionHash: string, rule?: unknown) {
  return `faro-approval:v2:${approvalId}:${decision}:${actionHash}:${decision === 'always' ? JSON.stringify(rule ?? null) : '-'}`
}

/** The end of her day: a rule's `expiresAt` for «Hoy». */
export function endOfToday(now = new Date()) {
  const d = new Date(now)
  d.setHours(23, 59, 59, 999)
  return d.toISOString()
}

/** A payment that has no card to pay with: «yes» has to lead to adding one, never to approving. */
export function needsCard(a: { tool: string; category: string; details: Record<string, string> }): boolean {
  if (a.category !== 'payments' || a.tool !== 'payment_authorize') return false
  const card = String(a.details?.Tarjeta ?? '').trim()
  return !card || /^(ninguna|sin tarjeta|no hay)/i.test(card)
}

/**
 * The money header (amount · site) is drawn only for a real amount in a real currency. Anything else — no amount,
 * zero, a number that is not whole cents, no ISO code — is shown as an ordinary request with its rows: a header that
 * said «0,00» or invented a currency would be worse than none.
 */
export function moneyHeader(a: { category: string; action: { amountCents?: unknown; currency?: unknown } }): { amountCents: number; currency: string } | null {
  const cents = a.action.amountCents
  const code = typeof a.action.currency === 'string' ? a.action.currency.toUpperCase() : ''
  if (a.category !== 'payments' || typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents <= 0 || !/^[A-Z]{3}$/.test(code)) return null
  return { amountCents: cents, currency: code }
}

/**
 * A message's words as the card shows them: nothing before the first word and no run of blank lines, so its real
 * content cannot be pushed out of sight («Hola,» and forty blank lines before the part that matters).
 */
export function letter(text: string): string {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s+/, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '')
}

/** How much of a message the card shows before «Ver entero». */
export const LETTER_LINES = 12
export const LETTER_CHARS = 900

/** Whether a key was pressed while she writes somewhere: the card's ⌘↩ / Esc must not answer then. */
export function typingIn(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null
  if (!el || typeof el !== 'object') return false
  return el.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(String(el.tagName ?? '').toUpperCase())
}

/** A layer over the page (a sheet, a dialog): keys belong to it, not to a card underneath. */
export const MODAL_SELECTOR = '[aria-modal="true"], dialog[open], [data-modal]'

/**
 * Whether this request can be said yes to from its card at all.
 *  - A payment with no card to pay with cannot (she adds one first).
 *  - A permission between agents only when its scope can be read and shown; never as a generic request.
 */
export function approvable(a: { tool: string; category: string; details: Record<string, string>; action: { collaboration?: unknown } }): boolean {
  if (needsCard(a)) return false
  if (a.tool === 'agent_collaborate' || a.action.collaboration) return readableCollaborationPermission(a.action.collaboration)
  return true
}
