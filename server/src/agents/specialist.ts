import type { App } from '../app.ts'
import type { Action } from '../gate/policy.ts'
import { MEMORY_ACCESS, TOOL_GROUPS, type Agent, type MemoryAccess } from './agents.ts'
import { say } from '../i18n/index.ts'
import { AGENT_GLYPHS } from '../../../shared/agent-glyphs.ts'

/*
 * A new specialist of her team, made by one path: agent_create (tools/core.ts), when an agent creates one, and «Crear»
 * on a proposal Faro made itself (services/agent-suggestion-store.ts). The same limits for both: a unique name, at most
 * MAX_AGENTS, never a tool its creator does not have, nothing risky at birth, and the «Nunca» she set for its creator.
 */

/** What each emblem shows, so the agent that creates another can choose one that means something. */
export const GLYPH_HELP =
  'Emblema que diga su tema (coin dinero, basket compras, globe viajes, eye vigilar, bolt automatizar…); lighthouse es el de Faro'
export const COLOR_CHOICES = ['#D97757', '#C9962E', '#6F9A7A', '#6E95B8', '#9A7BB0', '#C9676B', '#8C8579']
export const MAX_AGENTS = 12

/** What a new agent never gets at birth, even if asked: the person turns it on in its card. */
export const RISKY_GROUPS = new Set(['payments', 'shell', 'credentials', 'mac'])

/** A new agent's groups: what was asked (or the creator's), never beyond the creator's (or its task's) capability, risky ones off. */
export function newAgentTools(asked: string[] | undefined, ctx: { agent: { tools: string[] }; cap?: string[] }): string[] {
  const mine = new Set<string>(ctx.cap ?? ctx.agent.tools)
  const wanted = (asked?.length ? asked : [...mine]).filter((t) => (TOOL_GROUPS as readonly string[]).includes(t) && mine.has(t) && !RISKY_GROUPS.has(t))
  return [...new Set(['memory', 'notify', ...wanted])]
}

/** Copies the «Nunca» rules the person set for these agents onto a new one; how many it copied. */
export function inheritNever(app: Pick<App, 'policy'>, from: string[], to: string, creator: string): number {
  const ts = new Date().toISOString()
  let n = 0
  for (const r of app.policy.rules()) {
    if (r.effect !== 'deny' || !r.agentId || !from.includes(r.agentId) || (r.expiresAt && r.expiresAt < ts)) continue
    try {
      app.policy.addRule({ agentId: to, category: r.category, tool: r.tool, conditions: r.conditions, effect: 'deny', note: r.note || `Heredada de ${creator}`, expiresAt: r.expiresAt })
      n++
    } catch {}
  }
  return n
}

export interface SpecialistInput {
  name: string
  purpose: string
  tagline?: string
  tools?: string[]
  glyph?: string
  skills?: string[]
  memoryAccess?: string
  /** Why it is needed (agent_create): its line when it has none. */
  reason?: string
}

/** What her approval card shows for a new agent: agent_create's, and what her rules are asked about. */
export function createAction(a: Partial<SpecialistInput>, ctx: { agent: { tools: string[] }; cap?: string[] }): Action {
  return {
    tool: 'agent_create',
    category: 'agents',
    tier: 2,
    title: say('core.crearElAgenteTrim', { trim: String(a.name ?? '').trim() }),
    details: {
      Para: a.tagline || a.reason || '',
      Herramientas: newAgentTools(a.tools, ctx).join(', '),
      ...(a.memoryAccess && a.memoryAccess !== 'shared' ? { Memoria: say(a.memoryAccess === 'own' ? 'core.memoriaPropia' : 'core.memoriaSoloPerfil') } : {}),
      Instrucciones: String(a.purpose ?? ''),
    },
  }
}

export type SpecialistRefusal = 'no-name' | 'name-taken' | 'team-full' | 'no-purpose' | 'beyond'

export type SpecialistResult = { ok: true; agent: Agent; inherited: number; off: string[] } | { ok: false; why: SpecialistRefusal; name: string; beyond?: string[] }

/**
 * Creates the specialist, or says why not. `cap`: the capability of the task it is created in (never beyond it);
 * `chain`: the agents that task came from (their «Nunca» binds it too).
 */
export function createSpecialist(app: Pick<App, 'agents' | 'policy' | 'activity'>, creator: Agent, input: SpecialistInput, opts: { cap?: string[]; chain?: string[] } = {}): SpecialistResult {
  const name = String(input.name ?? '').trim().slice(0, 40)
  if (!name) return { ok: false, why: 'no-name', name }
  if (app.agents.findByName(name)) return { ok: false, why: 'name-taken', name }
  if (app.agents.list().length >= MAX_AGENTS) return { ok: false, why: 'team-full', name }
  if (!String(input.purpose ?? '').trim()) return { ok: false, why: 'no-purpose', name }
  // A new agent never gets more power than the one creating it (within a task, than the task's capability).
  const mine = new Set<string>(opts.cap ?? creator.tools)
  const beyond = (input.tools ?? []).filter((t) => (TOOL_GROUPS as readonly string[]).includes(t) && !mine.has(t))
  if (beyond.length) return { ok: false, why: 'beyond', name, beyond }
  const ctx = { agent: creator, cap: opts.cap }
  const tools = newAgentTools(input.tools, ctx)
  const off = (input.tools ?? []).filter((t) => RISKY_GROUPS.has(t))
  const glyphs = AGENT_GLYPHS as readonly string[]
  const agent = app.agents.create({
    template: 'research',
    name,
    persona: String(input.purpose).trim().slice(0, 4000),
    tagline: String(input.tagline ?? '').trim().slice(0, 80) || String(input.reason ?? '').trim().slice(0, 80) || 'Especialista',
    // by default, a painting of its own: never Faro's lighthouse
    glyph: glyphs.includes(input.glyph ?? '') ? input.glyph : glyphs[1 + (app.agents.list().length % (glyphs.length - 1))],
    color: COLOR_CHOICES[app.agents.list().length % COLOR_CHOICES.length],
    provider: creator.provider,
    model: creator.model,
    tools: tools as any,
    skills: Array.isArray(input.skills) ? input.skills : [],
    memoryAccess: MEMORY_ACCESS.includes(input.memoryAccess as MemoryAccess) ? (input.memoryAccess as MemoryAccess) : 'shared',
  })
  app.activity.add(creator.id, 'agent', say('core.creoAlAgenteName', { name: agent.name }), { agentId: agent.id })
  // What the person forbade its creator («Nunca» just for it, or for whoever this task came from) binds the new
  // agent too: creating one is not a way around her rule.
  const inherited = inheritNever(app, [creator.id, ...(opts.chain ?? [])], agent.id, creator.name)
  return { ok: true, agent, inherited, off }
}
