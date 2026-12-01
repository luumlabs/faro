/*
 * Whose words a message in a conversation carries. Her messages and several things Faro writes itself are stored
 * the same way (role «user»): a note about a step she approved, the order of a routine, what a watch found, the
 * result another agent hands back. Everything that needs «what she said» (what authorizes a step, what a memory
 * quotes as evidence, what a skill learns from, the title of a chat, the bubble on her screen) asks here.
 *
 * Until 12 Nov 2026 there were three predicates and seven filters written by hand, each with its own list: what a
 * watch found (text from outside) was not hers for one of them and was for the others.
 */

/** Notes Faro adds to a conversation itself (results of approved steps, continue prompts, what a watch found). */
const FARO_NOTES = new Set(['approval', 'continue', 'tool-image', 'note', 'error', 'stop', 'stopped', 'paused', 'watch', 'vault-receipt'])

/** What Faro asks of itself (a routine's order, the morning summary, a cut turn): written as a message, never by her. */
const FARO_PROMPTS = new Set(['heartbeat', 'today', 'intro', 'interrupted', 'faro', 'homebrew', 'vigia', 'digest', 'automation', 'system', 'finance-review'])

type Said = { role: string; hidden?: boolean; source?: string | null; meta?: Record<string, unknown> | null }

/**
 * A verification code she gave in the chat for a page or an app that waited for it (services/codes.ts): her bubble
 * shows it masked, and nothing reads it as her words (it says nothing but the mask).
 */
const MASKED = new Set(['code'])
export const isMaskedCode = (m: Pick<Said, 'role' | 'source'>) => m.role === 'user' && MASKED.has(String(m.source ?? ''))

/**
 * A visible user message that no agent wrote and that is not one of Faro's notes. An approval note quotes a step's
 * title, which the (maybe tainted) model wrote, so it is never hers. A routine's order counts here: she, or an
 * agent she let, wrote it down to be done (tools/provenance.ts weighs it as such). Not one an agent wrote after its
 * chat read something from outside (`meta.taintedOrder`, agents/runtime.ts runTask): that one is read, as what it read.
 */
export function isPersonSaid(m: Said): boolean {
  const source = String(m.source ?? '')
  return m.role === 'user' && !m.hidden && !source.startsWith('agent:') && !FARO_NOTES.has(source) && !MASKED.has(source) && m.meta?.taintedOrder !== true
}

/** Her own words, typed or dictated by her in this conversation: isPersonSaid without what Faro asks of itself. */
export function herWord(m: Said): boolean {
  return isPersonSaid(m) && !FARO_PROMPTS.has(String(m.source ?? ''))
}
