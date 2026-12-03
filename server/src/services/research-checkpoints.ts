import { RESEARCH_CHECKPOINT_TTL_MS, type Db } from '../db.ts'
import { MAX_RESEARCH_SNAPSHOT_BYTES, parseResearchSnapshot, type ResearchSnapshot } from '../tools/research-snapshot.ts'

const MAX_PER_ROOM = 4
const MAX_TOTAL = 64

function expire(db: Db, now: number): void {
  db.run('DELETE FROM research_checkpoints WHERE saved_at <= ? OR saved_at > ?', now - RESEARCH_CHECKPOINT_TTL_MS, now)
}

/** Each tool receipt belongs to the closest preceding assistant occurrence of its ID in this room.
 * A provider may reuse the same ID later; a receipt for that later call cannot answer this one. */
function ownsPendingSearch(db: Db, room: string, seq: number, callId: string): boolean {
  if (!room || !Number.isSafeInteger(seq) || seq <= 0 || !callId || callId.length > 256) return false
  return !!db.get(`SELECT 1 FROM messages m
    WHERE m.seq = ? AND m.conversation_id = ? AND m.role = 'assistant' AND m.source = 'agent' AND m.hidden = 0
    AND NOT EXISTS (SELECT 1 FROM private_research_rooms WHERE room = m.conversation_id)
    AND (SELECT count(*) = 1 AND min(json_extract(j.value, '$.name')) = 'web_search'
         FROM json_each(CASE WHEN json_valid(m.tool_calls) THEN m.tool_calls END) j
         WHERE json_extract(CASE WHEN j.type = 'object' THEN j.value END, '$.id') = ?)
    AND NOT EXISTS (SELECT 1 FROM messages reply WHERE reply.conversation_id = m.conversation_id
      AND reply.seq > m.seq AND reply.role = 'tool' AND reply.tool_call_id = ?
      AND NOT EXISTS (SELECT 1 FROM messages later WHERE later.conversation_id = m.conversation_id AND later.role = 'assistant'
        AND later.seq > m.seq AND later.seq < reply.seq AND EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(later.tool_calls) THEN later.tool_calls END) j
          WHERE json_extract(CASE WHEN j.type = 'object' THEN j.value END, '$.id') = reply.tool_call_id)))`, seq, room, callId, callId)
}

/** Only the initial, synchronous notification opens a row. A late page response cannot recreate a
 * checkpoint after forgetting, cancellation, a change of privacy, or deletion of the owning message. */
export function saveResearchCheckpoint(db: Db, conversationId: string, messageSeq: number, callId: string, snapshot: unknown): boolean {
  const state = parseResearchSnapshot(snapshot)
  if (!state) return false
  const encoded = JSON.stringify(state)
  if (Buffer.byteLength(encoded) > MAX_RESEARCH_SNAPSHOT_BYTES) return false
  return db.tx(() => {
    const now = Date.now()
    expire(db, now)
    if (!ownsPendingSearch(db, conversationId, messageSeq, callId)) return false
    const initial = state.stage === 'discovery' && !state.resumed && state.redditStatus === undefined && !state.withdrawnReddit && !state.completed?.length &&
      !state.hits.length && !state.attempts.length && !state.readings.length
    if (initial) {
      const inserted = db.run(`INSERT INTO research_checkpoints(message_seq, call_id, saved_at, snapshot)
        VALUES (?, ?, ?, ?) ON CONFLICT(message_seq, call_id) DO NOTHING`, messageSeq, callId, now, encoded)
      if (!inserted.changes) return false
      db.run(`DELETE FROM research_checkpoints WHERE (message_seq,call_id) IN (
        SELECT r.message_seq, r.call_id FROM research_checkpoints r JOIN messages m ON m.seq = r.message_seq
        WHERE m.conversation_id = ? AND (r.message_seq,r.call_id) <> (?,?)
        ORDER BY r.saved_at DESC, r.message_seq DESC, r.call_id DESC LIMIT -1 OFFSET ?)`,
        conversationId, messageSeq, callId, MAX_PER_ROOM - 1)
      db.run(`DELETE FROM research_checkpoints WHERE (message_seq,call_id) IN (
        SELECT message_seq, call_id FROM research_checkpoints WHERE (message_seq,call_id) <> (?,?)
        ORDER BY saved_at DESC, message_seq DESC, call_id DESC LIMIT -1 OFFSET ?)`, messageSeq, callId, MAX_TOTAL - 1)
      return true
    }
    const changed = db.run(`UPDATE research_checkpoints SET snapshot = ?, saved_at = ? WHERE message_seq = ? AND call_id = ?
      AND json_extract(snapshot, '$.requestKey') = ? AND json_extract(snapshot, '$.resumed') <= ?
      AND NOT (json_extract(snapshot, '$.stage') = 'reading' AND ? = 'discovery')
      AND (? = 'all' OR (
        COALESCE(json_extract(snapshot, '$.withdrawnReddit'), '') <> 'all' AND NOT EXISTS (
          SELECT value FROM json_each(snapshot, '$.withdrawnReddit')
          EXCEPT SELECT value FROM json_each(?, '$.withdrawnReddit')
        )
      ))`,
      encoded, now, messageSeq, callId, state.requestKey, Number(state.resumed), state.stage,
      state.withdrawnReddit === 'all' ? 'all' : '', encoded)
    return Number(changed.changes) === 1
  })
}

export function readResearchCheckpoint(db: Db, conversationId: string, messageSeq: number, callId: string): ResearchSnapshot | undefined {
  return db.tx(() => {
    expire(db, Date.now())
    const row = db.get<{ snapshot: string }>('SELECT snapshot FROM research_checkpoints WHERE message_seq = ? AND call_id = ?', messageSeq, callId)
    if (!row || Buffer.byteLength(row.snapshot) > MAX_RESEARCH_SNAPSHOT_BYTES || !ownsPendingSearch(db, conversationId, messageSeq, callId)) return
    return parseResearchSnapshot(JSON.parse(row.snapshot))
  })
}

export function clearResearchCheckpoint(db: Db, conversationId: string, messageSeq: number, callId: string): void {
  db.run(`DELETE FROM research_checkpoints WHERE message_seq = ? AND call_id = ?
    AND EXISTS (SELECT 1 FROM messages m WHERE m.seq = research_checkpoints.message_seq AND m.conversation_id = ?)`,
    messageSeq, callId, conversationId)
}
