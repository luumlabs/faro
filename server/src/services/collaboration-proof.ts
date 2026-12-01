import type { ToolContext } from '../tools/types.ts'
import type { App } from '../app.ts'
import { directHuman } from './payment-trust.ts'
import { verifiedAskDecision } from './ask-decisions.ts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { KEY_SHAPE } from '../../../shared/provider-key.ts'
import { sha256, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/** Transported as provenance, never as a fabricated mac/iphone message or as new tool arguments. */
export interface CollaborationHumanProof {
  version: 1
  conversationId: string
  messageId: string | null
  askId: string | null
  actor: string
  text: string
  digest: string
  latestHumanId: string | null
  answerAt: string | null
  continuationText: string | null
}

function latestHuman(app: App, conversationId: string): string | null {
  return app.db.get<{ id: string }>("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone') ORDER BY seq DESC LIMIT 1", conversationId)?.id ?? null
}

function proofDigest(proof: Omit<CollaborationHumanProof, 'digest'>): string { return sha256(JSON.stringify(proof)) }
const isContinuation = (text: string) => /^(?:(?:prueba|preuba)(?:lo)? ahora|int[eé]nta(?:lo)?(?: de nuevo)?|contin[uú]a|sigue|try again|continue)[.! ]*$/iu.test(text.trim())
function onlyContinuationsSince(app: App, conversationId: string, at: string, answerMessageId?: string): boolean {
  const later = app.db.all<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac','iphone') AND created_at >= ? AND id != ? ORDER BY seq LIMIT 101", conversationId, at, answerMessageId ?? '')
  return later.length <= 100 && later.every(m => isContinuation(m.content))
}

/** An explicit source may name a verified answer to a real card. Its why/then/model text is never copied. */
export function collaborationHumanProof(ctx: ToolContext, askId?: string): CollaborationHumanProof {
  const { app } = ctx
  const c = app.conversations.get(ctx.conversationId)
  if (ctx.depth !== 0 || ctx.task || ctx.pass || ctx.background || ctx.incognito || c.incognito || c.kind !== 'chat' || c.agentId !== ctx.agent.id || ctx.signal.aborted) throw new UserError(say('collaboration.humanOrderRequired'), 409)
  const latestHumanId = latestHuman(app, c.id)
  let raw: Omit<CollaborationHumanProof, 'digest'>
  if (askId) {
    const row = app.db.get<{ conversation_id: string; agent_id: string }>('SELECT conversation_id, agent_id FROM asks WHERE id = ?', askId)
    const decision = row?.conversation_id === c.id && row.agent_id === ctx.agent.id ? verifiedAskDecision(app.db, askId) : null
    const text = decision?.answer.text?.trim()
    if (!decision || !text) throw new UserError(say('collaboration.verifiedAnswerRequired'), 409)
    const latest = latestHumanId ? app.conversations.message(latestHumanId) : null
    // A later ordinary message cannot make an old card current. A small, exact continuation vocabulary
    // retains the real earlier order; it never derives new authority from assistant text or a page.
    const later = latest && latest.id !== decision.humanMessageId && latest.createdAt >= decision.at
    const continuationText = later ? latest.content.trim() : null
    if (later && (!isContinuation(continuationText!) || !onlyContinuationsSince(app, c.id, decision.at, decision.humanMessageId))) throw new UserError(say('collaboration.laterHumanOrder'), 409)
    raw = { version: 1, conversationId: c.id, messageId: decision.humanMessageId ?? null, askId, actor: decision.actor, text, latestHumanId, answerAt: decision.at, continuationText }
  } else {
    const m = ctx.humanMessageId ? app.conversations.message(ctx.humanMessageId) : null
    if (!m || !directHuman(m) || m.conversationId !== c.id || m.id !== latestHumanId) throw new UserError(say('collaboration.currentHumanRequired'), 409)
    raw = { version: 1, conversationId: c.id, messageId: m.id, askId: null, actor: `message:${m.id}`, text: m.content.trim(), latestHumanId, answerAt: null, continuationText: null }
  }
  if (!raw.text || raw.text.length > 2000 || isVaultSecretText(raw.text, KEY_SHAPE, { gate: false })) throw new UserError(say('collaboration.invalidHumanRelay'), 400)
  return { ...raw, digest: proofDigest(raw) }
}

/** Rechecked before dispatch, after awaits and at every task step. A changed/deleted source is inert. */
export function validCollaborationHumanProof(app: App, proof: CollaborationHumanProof): boolean {
  try {
    const { digest, ...raw } = proof
    if (proof.version !== 1 || digest !== proofDigest(raw) || latestHuman(app, proof.conversationId) !== proof.latestHumanId) return false
    const c = app.conversations.get(proof.conversationId)
    if (c.incognito || c.kind !== 'chat') return false
    if (proof.askId) {
      const row = app.db.get<{ conversation_id: string }>('SELECT conversation_id FROM asks WHERE id = ?', proof.askId)
      const decision = row?.conversation_id === c.id ? verifiedAskDecision(app.db, proof.askId) : null
      const latest = proof.latestHumanId ? app.conversations.message(proof.latestHumanId) : null
      return !!decision && decision.at === proof.answerAt && decision.actor === proof.actor && decision.answer.text?.trim() === proof.text && (decision.humanMessageId ?? null) === proof.messageId && (!proof.continuationText || (latest?.content.trim() === proof.continuationText && onlyContinuationsSince(app, c.id, decision.at, decision.humanMessageId)))
    }
    const m = proof.messageId ? app.conversations.message(proof.messageId) : null
    return !!m && directHuman(m) && m.conversationId === c.id && m.id === proof.latestHumanId && m.content.trim() === proof.text
  } catch { return false }
}
