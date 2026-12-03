import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

/*
 * What a copy of faro.db must not keep (incognito chats and what they asked or announced), taken out of the copy
 * and the file compacted when something came out. VACUUM of a copy of a few hundred MB takes seconds, so the daily and the after-a-deletion
 * copies run this in a worker thread of this same file (services/backups.ts scrubOffThread) and the server goes on
 * serving meanwhile; the copy made before migrations, when nothing else runs yet, calls it directly.
 */

/** A copy is usable when it opens, passes quick_check and has Faro's schema. */
export function checkFile(path: string): boolean {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const rows = db.prepare('PRAGMA quick_check').all() as { quick_check?: string }[]
    if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') return false
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get()
  } catch {
    return false
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

/**
 * What a copy must not keep: incognito chats (and what they asked or announced), and the work they handed to other
 * agents (its tasks, with their messages and artifacts, the threads it ran in, notes and board posts). Single-file
 * journal. `compact`: false for a damaged file set aside (VACUUM is not run on it).
 */
export function scrub(path: string, compact = true) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON;')
    const has = (table: string, column: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column)
    let removed = false
    // An interrupted request is resumed only from the live store, never copied into a restored profile.
    if (has('research_checkpoints', 'snapshot')) {
      removed = Number(db.prepare('DELETE FROM research_checkpoints').run().changes) > 0
    }
    // A pending private transition must survive recovery as uncertainty about the profile,
    // without keeping the identifiers of private chats that this copy removes.
    if (has('settings', 'value')) {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'browser.privatePending'").get() as { value: string } | undefined
      if (row) {
        const pending: Record<string, unknown> = {}
        try {
          for (const value of Object.values(JSON.parse(row.value))) {
            const jar = value as { agentId?: unknown; legacy?: unknown; token?: unknown }
            if (jar && typeof jar.agentId === 'string' && typeof jar.legacy === 'boolean' && typeof jar.token === 'string') pending[`pending-browser-profile:${jar.legacy ? 'legacy:' : ''}${jar.agentId}`] = jar
          }
        } catch {}
        const replacement = JSON.stringify(pending)
        if (replacement !== row.value) {
          db.prepare("UPDATE settings SET value = ? WHERE key = 'browser.privatePending'").run(replacement)
          removed = true
        }
        db.prepare("DELETE FROM settings WHERE key = 'browser.privatePendingNotified'").run()
      }
    }
    if (has('agent_tasks', 'incognito')) {
      const delegated = !!db
        .prepare(
          `SELECT 1 FROM agent_tasks WHERE incognito = 1
           UNION ALL SELECT 1 FROM agent_messages WHERE incognito = 1
           UNION ALL SELECT 1 FROM board_posts WHERE incognito = 1
           UNION ALL SELECT 1 FROM agent_threads WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1)
           LIMIT 1`,
        )
        .get()
      removed ||= delegated
      if (delegated) {
        db.exec(`
          DELETE FROM agent_tasks WHERE incognito = 1;
          DELETE FROM agent_threads WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);
          DELETE FROM agent_messages WHERE incognito = 1;
          DELETE FROM board_posts WHERE incognito = 1;
        `)
      }
    }
    if (has('conversations', 'incognito')) {
      const chats = !!db.prepare('SELECT 1 FROM conversations WHERE incognito = 1 LIMIT 1').get()
      removed ||= chats
      if (chats) {
        db.exec(`
          DELETE FROM approvals WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);
          DELETE FROM notifications WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);
        `)
        if (has('asks', 'conversation_id')) db.exec('DELETE FROM asks WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);')
        if (has('standing_instructions', 'conversation_id')) db.exec('DELETE FROM standing_instructions WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);')
        if (has('checks', 'conversation_id')) db.exec('DELETE FROM checks WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);')
        if (has('ledger', 'conversation_id')) db.exec('DELETE FROM ledger WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);')
        if (has('skill_events', 'conversation_id')) db.exec('DELETE FROM skill_events WHERE conversation_id IN (SELECT id FROM conversations WHERE incognito = 1);')
        db.exec('DELETE FROM conversations WHERE incognito = 1;')
      }
    }
    // A full VACUUM needs a second copy of the file plus a journal; it is only worth it after something was removed (and
    // not on a damaged file set aside).
    db.exec(compact && removed ? 'PRAGMA journal_mode = DELETE; VACUUM;' : 'PRAGMA journal_mode = DELETE;')
  } finally {
    db.close()
  }
}

// The worker side: one copy per thread, answers and ends. The copy is checked here too (quick_check, off the server's
// thread): the online backup copies pages as they are, so a page that went bad while Faro ran is in the copy, and a
// copy that is not good must never take the place of the good ones (services/backups.ts).
if (!isMainThread && parentPort && typeof workerData?.scrubBackup === 'string') {
  try {
    scrub(workerData.scrubBackup)
    if (!checkFile(workerData.scrubBackup)) parentPort.postMessage({ ok: false, damaged: true, error: 'la copia no pasó la comprobación de integridad' })
    else parentPort.postMessage({ ok: true })
  } catch (e: any) {
    parentPort.postMessage({ ok: false, error: String(e?.message ?? e), errcode: typeof e?.errcode === 'number' ? e.errcode : undefined })
  }
}
