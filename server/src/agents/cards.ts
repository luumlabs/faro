import type { App } from '../app.ts'
import type { Agent, MemoryAccess } from './agents.ts'

/**
 * An agent's card, generated (A2A's Agent Card): what the team directory and agent_directory show. Nothing the
 * agent knows travels on it — only what it is for and what it can use.
 */
export interface AgentCard {
  id: string
  name: string
  role: Agent['role']
  tagline: string
  skills: string[]
  tools: string[]
  memory_access: MemoryAccess
  model: string
  status: 'idle' | 'working' | 'paused'
  cost_today: number
}

export function agentCard(app: App, agent: Agent): AgentCard {
  const busyConversations = new Set(app.runtime.running())
  const working =
    [...busyConversations].some((c) => app.db.get('SELECT 1 FROM conversations WHERE id = ? AND agent_id = ?', c, agent.id)) ||
    !!app.db.get("SELECT 1 FROM agent_tasks WHERE worker_agent_id = ? AND state = 'working'", agent.id)
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    tagline: agent.tagline,
    skills: agent.skills,
    tools: app.dispatch.groupsOf(agent),
    memory_access: agent.role === 'main' ? 'shared' : agent.memoryAccess,
    model: agent.model,
    status: app.runtime.isPaused() ? 'paused' : working ? 'working' : 'idle',
    cost_today: Math.round(app.agentTasks.spentToday(agent.id) * 10_000) / 10_000,
  }
}

/** The card as a model reads it: one or two lines. */
export function cardText(card: AgentCard, routes?: { ask: { ok: boolean; reason: string }; task: { ok: boolean; reason: string } }): string {
  const access = { shared: 've tu memoria', profile: 'solo ve tu perfil', own: 'solo su propia memoria' }[card.memory_access]
  const lines = [
    `${card.name}${card.role === 'main' ? ' (principal)' : ''}: ${card.tagline || '—'}`,
    `  se le da bien: ${card.skills.join(', ') || '—'} · herramientas: ${card.tools.join(', ') || '—'} · ${access} · ${card.status === 'working' ? 'trabajando' : card.status === 'paused' ? 'en pausa' : 'libre'}`,
  ]
  if (routes) {
    lines.push(`  consultas: ${routes.ask.ok ? 'disponibles' : routes.ask.reason}`)
    lines.push(`  encargos: ${routes.task.ok ? 'disponibles dentro de tus capacidades' : routes.task.reason}`)
  }
  return lines.join('\n')
}
