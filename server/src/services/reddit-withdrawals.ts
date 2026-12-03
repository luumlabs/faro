import type { Db } from '../db.ts'
import { extractRedditPostId } from '../tools/reddit.ts'
import { redditCommentIdentity } from '../../../shared/reddit-comment.ts'

/** Only explicit archive withdrawals in this conversation invalidate one of its citations.
 * A missing result, an outage and another conversation convey no such evidence. */
export function redditWithdrawn(db: Db, room: string, identity: NonNullable<ReturnType<typeof redditCommentIdentity>>): boolean {
  const key = identity.post + '/' + identity.comment
  if (db.get(`SELECT 1 FROM messages m
    WHERE m.conversation_id = ? AND m.role = 'tool' AND m.hidden = 0 AND m.tool_name IN ('web_reddit','web_search')
      AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.redditWithdrawals')
        WHERE value IN (?, ?)) LIMIT 1`, room, key, identity.post)) return true

  // Earlier direct lookups stored the withdrawal as a fixed receipt. Recover its requested URL
  // from that occurrence of the call, since providers may reuse call IDs across turns.
  const legacy = db.all<{ content: string; args: string }>(`SELECT m.content, (
    SELECT json_extract(j.value, '$.arguments') FROM messages owner, json_each(owner.tool_calls) j
    WHERE owner.conversation_id = m.conversation_id AND owner.seq < m.seq AND owner.role = 'assistant'
      AND json_extract(j.value, '$.id') = m.tool_call_id AND json_extract(j.value, '$.name') = 'web_reddit'
    ORDER BY owner.seq DESC LIMIT 1) AS args
    FROM messages m WHERE m.conversation_id = ? AND m.role = 'tool' AND m.hidden = 0 AND m.tool_name = 'web_reddit'
      AND m.content IN (?, ?) AND json_type(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.redditWithdrawals') IS NULL`,
    room, 'El archivo indica que este comentario fue retirado.',
    'El archivo indica que la publicación fue retirada. No hay un texto de esa publicación que citar.')
  return legacy.some(row => {
    if (!row.args) return false
    try {
      const args = JSON.parse(row.args)
      if (args.action && args.action !== 'thread') return false
      const target = args.thread || args.query
      if (typeof target !== 'string') return false
      if (row.content.startsWith('El archivo indica que la publicación')) return extractRedditPostId(target) === identity.post
      const ref = redditCommentIdentity(target)
      return ref?.post === identity.post && ref.comment === identity.comment
    } catch { return false }
  })
}
