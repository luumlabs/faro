import { createHash } from 'node:crypto'
import type { Db } from '../db.ts'
import type { Principal } from '../api/auth.ts'
import type { App } from '../app.ts'
import { directHuman } from './payment-trust.ts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { KEY_SHAPE } from '../../../shared/provider-key.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

type Answer = { option: string | null; label: string; text: string | null; at: string }
type Receipt = { version: 1; actor: string; at: string; digest: string; humanMessageId?: string; messageDigest?: string; supersededAt?: string }
export type VerifiedAskDecision = { actor: string; answer: Answer; at: string; humanMessageId?: string }
// History deliberately carries no actor/authorization: it describes what she answered at that time.
export type HistoricalAskDecision = Omit<VerifiedAskDecision, 'actor'>
function receipt(db: Db, askId: string, sourceKey = 'post'): Receipt | null {
  const row = db.get<{ payload: string }>('SELECT payload FROM ask_human_answers WHERE ask_id = ? AND source_key = ?', askId, sourceKey)
  return row ? JSON.parse(row.payload) : null
}
function saveReceipt(db: Db, askId: string, r: Receipt) {
  const row = db.get<any>('SELECT conversation_id, agent_id FROM asks WHERE id = ?', askId)!
  db.insert('ask_human_answers', { ask_id: askId, source_key: r.humanMessageId ? `message:${r.humanMessageId}` : 'post', conversation_id: row.conversation_id, agent_id: row.agent_id, human_message_id: r.humanMessageId ?? null, payload: JSON.stringify(r) })
}
function humanProof(db: Db, conversationId: string, messageId: string, requireLatest = true) {
  const m = db.get<any>('SELECT id, conversation_id, role, source, hidden, content, seq, created_at FROM messages WHERE id = ? AND conversation_id = ?', messageId, conversationId)
  const latest = requireLatest && db.get<{ id: string }>("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone') ORDER BY seq DESC LIMIT 1", conversationId)
  if (!m || !directHuman(m) || (requireLatest && (!latest || latest.id !== m.id)) || !m.content.trim() || isVaultSecretText(m.content, KEY_SHAPE, { gate: false })) return null
  return { message: m, digest: createHash('sha256').update(JSON.stringify(m)).digest('hex') }
}
function fingerprint(db: Db, askId: string): { digest: string; status: string; answer: Answer | null } | null {
  const r = db.get<any>('SELECT id, agent_id, conversation_id, origin_conversation_id, question, why, options, status, answer, routine, tainted, expires_at FROM asks WHERE id = ?', askId)
  if (!r) return null
  try {
    const answer = r.answer ? JSON.parse(r.answer) : null
    if (answer && (typeof answer.at !== 'string' || typeof answer.label !== 'string' || (answer.text !== null && typeof answer.text !== 'string') || (answer.option !== null && typeof answer.option !== 'string'))) return null
    return { digest: createHash('sha256').update(JSON.stringify(r)).digest('hex'), status: r.status, answer }
  } catch { return null }
}

/** Call only from the authenticated answer endpoint, in the same transaction as closing its question. */
export function recordAuthenticatedAskDecision(db: Db, askId: string, who: Principal): void {
  if (!who || (who.kind !== 'desktop' && who.kind !== 'device')) throw new Error('Authenticated person required')
  const f = fingerprint(db, askId)
  if (!f?.answer || f.status !== 'answered' || receipt(db, askId)) throw new Error('Question decision cannot be replaced')
  const r: Receipt = { version: 1, actor: who.kind === 'desktop' ? 'desktop' : `device:${who.deviceId}`, at: f.answer.at, digest: f.digest }
  saveReceipt(db, askId, r)
}

/** `answered` alone is not authority: an agent can resolve a question. Legacy decisions are not backfilled. */
export function verifiedAskDecision(db: Db, askId: string): VerifiedAskDecision | null {
  return readDecision(db, askId, true)
}

/** The same sealed, unmodified answer remains history after a later message. It is never action authority. */
export function historicalAskDecision(db: Db, askId: string): HistoricalAskDecision | null {
  const decision = readDecision(db, askId, false)
  if (!decision) return null
  const { actor: _actor, ...history } = decision
  return history
}

function readDecision(db: Db, askId: string, requireLatest: boolean): VerifiedAskDecision | null {
  // There is one current proof. Superseded receipts remain inert tombstones until their source is erased,
  // preventing deletion of a later message from reviving or re-registering an older button/chat answer.
  const stored = db.get<{ payload: string }>('SELECT payload FROM ask_human_answers WHERE ask_id = ? ORDER BY (human_message_id IS NOT NULL) DESC, rowid DESC LIMIT 1', askId)
  const r: Receipt | null = stored ? JSON.parse(stored.payload) : null
  if (!r || r.version !== 1 || !r.actor || r.supersededAt) return null
  const f = fingerprint(db, askId)
  if (!f || f.digest !== r.digest) return null
  if (r.humanMessageId) {
    const row = db.get<{ conversation_id: string }>('SELECT conversation_id FROM asks WHERE id = ?', askId)
    const proof = row && humanProof(db, row.conversation_id, r.humanMessageId, requireLatest)
    if (!proof || proof.digest !== r.messageDigest || proof.message.created_at !== r.at) return null
    return { actor: r.actor, answer: { option: null, label: proof.message.content.slice(0, 80), text: proof.message.content, at: r.at }, at: r.at, humanMessageId: r.humanMessageId }
  }
  return f.status === 'answered' && f.answer?.at === r.at ? { actor: r.actor, answer: f.answer, at: r.at } : null
}

/** Close using the actual latest human message, never model-supplied answer text. May be nested in a caller's
 * transaction; publish the card only after that transaction commits. A valid same-message receipt is reusable
 * for several disjoint batches, but a new human instruction invalidates it. */
export function closeAskWithHumanMessage(app: Pick<App, 'db' | 'conversations'>, askId: string, messageId: string): VerifiedAskDecision {
  return app.db.tx(() => {
    const denied = (): never => { throw new UserError(say('attention.humanDecisionRequired'), 409) }
    const row = app.db.get<any>('SELECT * FROM asks WHERE id = ?', askId)
    if (!row || !row.conversation_id || app.db.get('SELECT ask_id FROM vault_edit_proposals WHERE ask_id = ?', askId) || app.db.get('SELECT ask_id FROM ask_reply_policy WHERE ask_id = ?', askId)) return denied()
    const c = app.conversations.get(row.conversation_id)
    const proof = humanProof(app.db, row.conversation_id, messageId)
    if (!proof || c.incognito || c.kind !== 'chat' || c.agentId !== row.agent_id || proof.message.created_at < row.created_at) return denied()
    const existing = verifiedAskDecision(app.db, askId)
    if (existing?.humanMessageId === messageId) return existing
    if (!['open', 'answered', 'expired'].includes(row.status) || receipt(app.db, askId, `message:${messageId}`)) return denied()
    const answer: Answer = { option: null, label: proof.message.content.slice(0, 80), text: proof.message.content, at: proof.message.created_at }
    // Preserve an earlier button or expiry. The new receipt contributes the real chat answer without rewriting
    // what the person chose on that card. Open, current cards may close normally.
    if (row.status === 'open' && row.expires_at > new Date().toISOString()) app.db.run("UPDATE asks SET status = 'answered', answer = ?, seen_at = COALESCE(seen_at, ?), replied_at = COALESCE(replied_at, ?), updated_at = ? WHERE id = ? AND status = 'open'", JSON.stringify(answer), answer.at, answer.at, answer.at, askId)
    const f = fingerprint(app.db, askId)!
    const r: Receipt = { version: 1, actor: `message:${messageId}`, at: answer.at, digest: f.digest, humanMessageId: messageId, messageDigest: proof.digest }
    app.db.run("UPDATE ask_human_answers SET payload = json_set(payload, '$.supersededAt', ?) WHERE ask_id = ?", answer.at, askId)
    saveReceipt(app.db, askId, r)
    return verifiedAskDecision(app.db, askId) ?? denied()
  })
}
