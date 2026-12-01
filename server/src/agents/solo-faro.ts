import type { App } from '../app.ts'
import type { BankAccess } from '../../../shared/banking.ts'
import { log, now } from '../util.ts'

const BANK_RANK: Record<BankAccess, number> = { none: 0, balances: 1, transactions: 2 }

/** Move legacy work to Faro in one transaction. An interrupted upgrade can be retried on the next start. */
export function migrateSoloFaro(app: App) {
  const db = app.db
  return db.tx(() => {
    const main = app.agents.main()
    const result = { archivedAgents: 0, movedConversations: 0, movedTasks: 0, withdrawnSuggestions: 0 }
    if (!main) return result

    if (main.tools.includes('agents')) app.agents.update(main.id, { tools: main.tools.filter(g => g !== 'agents') })
    const ts = now()
    const specialists = app.agents.list().filter(a => a.id !== main.id)
    const owner = db.setting<string | null>('banking.agent', null)
    const grants = db.setting<Record<string, BankAccess>>('banking.grants', {})
    // Only the active, designated finance owner hands over its existing bank access.
    if (Object.keys(grants).some(id => id !== main.id)) {
      const inherited = owner && specialists.some(a => a.id === owner) ? grants[owner] : undefined
      const level = grants[main.id] ?? 'none'
      const best = inherited && BANK_RANK[inherited] > BANK_RANK[level] ? inherited : level
      db.setSetting('banking.grants', best === 'none' && !(main.id in grants) ? {} : { [main.id]: best })
    }
    if (owner && owner !== main.id) db.setSetting('banking.agent', main.id)

    for (const spec of specialists) {
      app.memory.handOver(spec.id, 'pass', main.id)
      result.movedConversations += Number(db.run("UPDATE conversations SET agent_id = ? WHERE agent_id = ? AND kind != 'delegation'", main.id, spec.id).changes)
      result.movedTasks += Number(db.run('UPDATE tasks SET agent_id = ? WHERE agent_id = ?', main.id, spec.id).changes)
      db.run('UPDATE checks SET agent_id = ? WHERE agent_id = ?', main.id, spec.id)
      db.run("UPDATE asks SET agent_id = ? WHERE agent_id = ? AND status = 'open'", main.id, spec.id)
      // Keep limits on moved work. Per-agent permissions for spending or using vault items stay with their owner.
      db.run("UPDATE rules SET agent_id = ? WHERE agent_id = ? AND effect IN ('ask','deny')", main.id, spec.id)
      // Preserve both versions of a skill with the same name. The existing active one stays selected,
      // and the inherited copy can be reviewed, exported and restored from Faro's archive.
      db.run(`UPDATE skills SET state = 'archived', archived_by = 'system', archived_at = ?
        WHERE agent_id = ? AND state != 'archived' AND name IN
          (SELECT name FROM skills WHERE agent_id = ? AND state != 'archived')`, ts, spec.id, main.id)
      db.run('UPDATE skills SET agent_id = ? WHERE agent_id = ?', main.id, spec.id)
      db.run('UPDATE agents SET archived = 1, updated_at = ? WHERE id = ?', ts, spec.id)
      result.archivedAgents++
    }

    db.run('UPDATE banking_reviews SET agent_id = ?, updated_at = ? WHERE agent_id != ?', main.id, ts, main.id)
    result.withdrawnSuggestions = Number(db.run(`UPDATE asks SET status = 'withdrawn', replied_at = ?
      WHERE status = 'open' AND (agent_suggestion IS NOT NULL OR EXISTS
        (SELECT 1 FROM json_each(CASE WHEN json_valid(asks.options) THEN asks.options ELSE '[]' END) AS option
         WHERE CASE WHEN option.type = 'object' THEN json_extract(option.value, '$.id') END = 'agent-create'))`, ts).changes)
    db.run("UPDATE agent_suggestions SET status = 'withdrawn', answered_at = COALESCE(answered_at, ?) WHERE status = 'proposed'", ts)
    // Interrupted team jobs and approvals cannot resume after their worker has been archived.
    db.run(`UPDATE agent_tasks SET state = 'canceled', updated_at = ?, finished_at = ?
      WHERE state IN ('submitted', 'working', 'input-required') AND (worker_agent_id != ? OR requester_agent_id != ?)`, ts, ts, main.id, main.id)
    db.run(`UPDATE approvals SET status = 'expired', decided_by = 'migration', decided_at = ?
      WHERE status = 'pending' AND (category = 'agents' OR agent_id IN (SELECT id FROM agents WHERE archived = 1))`, ts)
    db.run("UPDATE collaboration_requests SET state = 'cancelled', updated_at = ? WHERE state IN ('pending_permission', 'pending_connection', 'queued', 'running')", ts)
    db.run('UPDATE collaboration_grants SET revoked_at = ? WHERE revoked_at IS NULL', ts)
    if (result.archivedAgents || result.withdrawnSuggestions) log.info(`solo-faro migrated: archived=${result.archivedAgents}, conversations=${result.movedConversations}, tasks=${result.movedTasks}, suggestions=${result.withdrawnSuggestions}`)
    return result
  })
}
