import type { App } from '../app.ts'
import type { Skill } from './store.ts'

/*
 * What a conversation loaded of its agent's skills, for the checks on what one agent passes another (gate/privacy.ts
 * outboundLeak, memory/scope.ts scopeLeak): a loaded skill may carry a sensitive line or a preference she kept for this
 * agent only, and the agent could hand it on.
 */

/** The skills loaded with skill_view in what the model still sees (the last 60 loads), with their current text. */
export function loadedSkills(app: App, conversationId: string | null): { skill: Skill; text: string }[] {
  if (!conversationId) return []
  const conversation = app.db.get<{ agent_id: string; summary_until: number }>('SELECT agent_id, summary_until FROM conversations WHERE id = ?', conversationId)
  if (!conversation) return []
  const names = new Set<string>()
  for (const r of app.db.all<{ content: string }>(
    "SELECT content FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name = 'skill_view' AND seq > ? ORDER BY seq DESC LIMIT 60",
    conversationId,
    conversation.summary_until,
  )) {
    for (const m of r.content.matchAll(/<habilidad name="([a-z0-9._-]+)">|<archivo habilidad="([a-z0-9._-]+)"/g)) names.add(m[1] ?? m[2]!)
  }
  const out: { skill: Skill; text: string }[] = []
  for (const name of names) {
    const skill = app.skills.store.named(conversation.agent_id, name)
    if (skill) out.push({ skill, text: app.skills.store.text(skill.id) })
  }
  return out
}
