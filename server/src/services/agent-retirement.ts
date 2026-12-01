import type { App } from '../app.ts'
import { stopShellProcesses } from '../tools/mac.ts'
import { withdrawAsk } from './attention.ts'
import { deleteCheck } from './vigia.ts'

/**
 * Leaving the team stops this worker's work and takes back everything that let it act, or let another agent act
 * through it: what she granted to it or over it is revoked, and its routines and planned checks are removed (switched
 * off but kept, they stayed listed as something Faro still does, and could be switched back on for nobody). Its
 * history remains available.
 */
export function retireAgentWork(app: App, agentId: string) {
  // Every step is tried even when an earlier one throws (a full disk, a row already gone): a grant left standing or
  // a routine left listed because something else failed first is worse than the error, which is still thrown at the end.
  let failed: unknown
  const each = <T>(items: () => T[], step: (item: T) => void) => {
    let list: T[] = []
    try {
      list = items()
    } catch (e) {
      failed ??= e
    }
    for (const item of list) {
      try {
        step(item)
      } catch (e) {
        failed ??= e
      }
    }
  }
  const ids = (sql: string) => () => app.db.all<{ id: string }>(sql, agentId).map((r) => r.id)
  try {
    // First, and plain writes: nothing below may leave a route open to, or from, an agent that is gone.
    each(() => app.broker.grants({ agentId }), (grant) => app.broker.revokeGrant(grant.id))
    each(() => [agentId], (gone) => app.collaboration.retireAgent(gone))
    // Keep the task ledger. Only assignments to this worker (and their dependent subtasks) are canceled;
    // independent work by another worker is not canceled merely because this agent requested it.
    each(ids("SELECT id FROM agent_tasks WHERE worker_agent_id = ? AND state IN ('submitted','working','input-required')"), (id) => app.dispatch.cancel(id, 'El agente salió del equipo', 'person'))
    each(() => app.tasks.list(agentId), (task) => {
      app.tasks.delete(task.id)
      app.runtime.dropScheduled(task.id)
    })
    // What it planned to look at again. Checks that already ran are history, like its conversations.
    each(ids("SELECT id FROM checks WHERE agent_id = ? AND status IN ('pending', 'running')"), (id) => deleteCheck(app, id))
    each(ids("SELECT id FROM asks WHERE agent_id = ? AND status = 'open'"), (id) => withdrawAsk(app, id, 'agent-retired'))
  } finally {
    app.runtime.retireAgent(agentId)
    void stopShellProcesses(app, { agentId, prune: true }).catch(() => undefined)
  }
  if (failed !== undefined) throw failed
}
