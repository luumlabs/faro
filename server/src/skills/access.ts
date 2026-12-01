import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import type { Skill, SkillVersion } from './store.ts'
import { topicOf } from './guard.ts'
import { joinTopics, topics } from './topics.ts'
import { say } from '../i18n/index.ts'

export const versionRefusal = () => say('skillTools.versionNoDisponible')

export function mayLoad(app: App, agent: Agent, skill: Pick<Skill, 'agentId' | 'sensitiveCategory' | 'declaredTopic'>, clean: boolean): boolean {
  return topics(joinTopics(skill.sensitiveCategory, skill.declaredTopic)).every(sensitiveCategory =>
    app.memory.mayKnowSensitive(agent, { sensitive: true, sensitiveCategory, audience: null, agentId: skill.agentId }, clean))
}

/** Absence is not a declaration of non-sensitive content. Old ledgers did not record the historical scope. */
export function versionScope(version: SkillVersion): { declaredTopic: string | null; sensitiveCategory: string | null } {
  const known = version.declaredTopic !== undefined && version.sensitiveCategory !== undefined
  const declaredTopic = known ? version.declaredTopic! : joinTopics(version.declaredTopic, 'otro')
  const sensitiveCategory = joinTopics(version.sensitiveCategory, topicOf([version.content, ...Object.values(version.files)], declaredTopic))
  return { declaredTopic, sensitiveCategory }
}

export function mayLoadVersion(app: App, agent: Agent, agentId: string, version: SkillVersion, clean: boolean): boolean {
  return mayLoad(app, agent, { agentId, ...versionScope(version) }, clean)
}
