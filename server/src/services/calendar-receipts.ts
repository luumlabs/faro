import type { DatabaseSync } from 'node:sqlite'

export type CalendarReceipt = { request_id: string; draft_hash: string; state: 'pending' | 'saved'; event_id: string | null; occurrence: string | null }
/** Minimal durable tombstones. No title, place, notes or complete calendar response is persisted here. */
export class CalendarReceipts {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS calendar_event_receipts (
      request_id TEXT PRIMARY KEY,
      draft_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending', 'saved')),
      event_id TEXT,
      occurrence TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`)
  }
  claim(requestId: string, hash: string): { owner: boolean; receipt: CalendarReceipt } {
    // A native side effect must never run before this tombstone has actually committed.
    if (this.db.isTransaction) throw new Error('Calendar receipt requires an independent committed write')
    const now = new Date().toISOString()
    const inserted = this.db.prepare("INSERT INTO calendar_event_receipts (request_id, draft_hash, state, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?) ON CONFLICT(request_id) DO NOTHING").run(requestId, hash, now, now)
    const receipt = this.db.prepare('SELECT request_id, draft_hash, state, event_id, occurrence FROM calendar_event_receipts WHERE request_id = ?').get(requestId) as CalendarReceipt
    return { owner: Number(inserted.changes) === 1, receipt }
  }
  saved(requestId: string, id: string, occurrence: string) {
    this.db.prepare("UPDATE calendar_event_receipts SET state = 'saved', event_id = ?, occurrence = ?, updated_at = ? WHERE request_id = ? AND state = 'pending'").run(id, occurrence, new Date().toISOString(), requestId)
  }
  rejected(requestId: string) {
    this.db.prepare("DELETE FROM calendar_event_receipts WHERE request_id = ? AND state = 'pending'").run(requestId)
  }
}
