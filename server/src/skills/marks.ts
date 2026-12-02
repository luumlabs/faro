import type { App } from '../app.ts'
import type { Conversation } from '../agents/conversations.ts'
import type { Db } from '../db.ts'

/*
 * The per-conversation marks of the skills migration and what they say about incognito content in the window. Kept
 * apart from review.ts so skills/tools.ts can read them without importing the tool registry (review.ts needs it; the
 * registry needs tools.ts).
 */

/** The per-conversation columns of the skills migration (they are not on Conversation). */
export interface SkillMarks {
  nudgeSeq: number
  reviewedUntil: number
  reviewDue: boolean
  blockedSeq: number
  taintedFromSeq: number | null
}

export function maxSeq(db: Db, conversationId: string): number {
  return Number(db.get('SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE conversation_id = ?', conversationId)?.n ?? 0)
}

export function marksOf(db: Db, conversationId: string): SkillMarks | undefined {
  const r = db.get('SELECT skill_nudge_seq, skill_reviewed_until, skill_review_due, skill_blocked_seq, tainted_from_seq FROM conversations WHERE id = ?', conversationId)
  if (!r) return undefined
  return { nudgeSeq: r.skill_nudge_seq, reviewedUntil: r.skill_reviewed_until, reviewDue: !!r.skill_review_due, blockedSeq: r.skill_blocked_seq, taintedFromSeq: r.tainted_from_seq ?? null }
}

/**
 * Whether a task asked from an incognito chat is behind what a delegation's model sees: those created since its
 * first message in the window, and the one that opened it (created a moment before its request reaches the
 * conversation). An incognito chat is deleted when it ends, so an origin that is gone counts as incognito.
 */
export function incognitoTaskInWindow(db: Db, conversation: Conversation): boolean {
  if (conversation.kind !== 'delegation' || !conversation.threadId) return false
  const since = db.get<{ created_at: string }>('SELECT created_at FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT 1', conversation.id, conversation.summaryUntil)?.created_at ?? conversation.createdAt
  const tasks = db.all<{ incognito: number; origin_conversation_id: string | null }>(
    `SELECT incognito, origin_conversation_id FROM agent_tasks WHERE thread_id = ? AND (created_at >= ?
       OR id = (SELECT id FROM agent_tasks WHERE thread_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 1))`,
    conversation.threadId,
    since,
    conversation.threadId,
    since,
  )
  for (const t of tasks) {
    if (t.incognito || !t.origin_conversation_id) return true
    const origin = db.get<{ incognito: number }>('SELECT incognito FROM conversations WHERE id = ?', t.origin_conversation_id)
    if (!origin || origin.incognito) return true
  }
  return false
}

/**
 * Whether something carried from an incognito chat is still in what this conversation's model sees: the
 * stretch a turn marked (skill_blocked_seq, a note or a result from incognito) not yet summarized away, or, in a
 * delegation, a task asked from incognito. skill_manage refuses there as in the incognito chat itself, and no review
 * runs.
 */
export function incognitoInWindow(app: App, conversation: Conversation): boolean {
  const marks = marksOf(app.db, conversation.id)
  if (marks && marks.blockedSeq > conversation.summaryUntil) return true
  return incognitoTaskInWindow(app.db, conversation)
}
