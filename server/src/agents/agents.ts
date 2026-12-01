import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { id, now, parseJson, UserError } from '../util.ts'
import { isCategory, type SensitiveCategory } from '../memory/sensitive.ts'
import { LANGS, say, sayIn, type Key } from '../i18n/index.ts'
import { capOf } from '../../../shared/widening.ts'

export type Reasoning = 'auto' | import('../../../shared/model-policy.ts').ModelEffort

export const TOOL_GROUPS = [
  'memory',
  'tasks',
  'notify',
  'agents',
  'web',
  'browser',
  'credentials',
  'payments',
  'mac',
  'apps',
  'mail',
  'contacts',
  'notes',
  'shortcuts',
  'messages',
  'finance',
  'images',
  'visuals',
  'plugins',
  'shell',
  'mcp',
] as const
export type ToolGroup = (typeof TOOL_GROUPS)[number]

export interface Agent {
  id: string
  name: string
  role: 'main' | 'specialist'
  glyph: string
  color: string
  tagline: string
  persona: string
  provider: string
  model: string
  reasoning: Reasoning
  tools: ToolGroup[]
  notes: string
  sort: number
  /** What it is good at, for its card and the team's directory. */
  skills: string[]
  /**
   * What it sees of the person's memory: everything (`shared`), only the profile (`profile`) or nothing (`own`).
   * The main agent always sees everything.
   */
  memoryAccess: MemoryAccess
  /**
   * Sensitive topics (memory/sensitive.ts) the person lets this agent know: none by default. The main agent knows
   * them all; any agent only in a chat that read nothing untrusted.
   */
  sensitiveOk: SensitiveCategory[]
  /** Spend cap for its delegated work per day (USD); null = no cap of its own. */
  dailyBudgetUsd: number | null
  createdAt: string
  updatedAt: string
}

export type MemoryAccess = 'shared' | 'profile' | 'own'
export const MEMORY_ACCESS: readonly MemoryAccess[] = ['shared', 'profile', 'own']

export interface AgentTemplate {
  key: string
  name: string
  glyph: string
  color: string
  tagline: string
  persona: string
  tools: ToolGroup[]
}

export const TEMPLATES: AgentTemplate[] = [
  {
    key: 'main',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_main_name')
    },
    glyph: 'lighthouse',
    color: '#D97757',
    get tagline() {
      return say('agents.tpl_main_tagline')
    },
    persona:
      'Eres Faro, el asistente personal único de tu persona. Conoces su vida, proyectos, gustos y rutinas, recuerdas lo importante sin perder el hilo y te adelantas a lo que necesita. Hablas con calidez y vas al grano.',
    tools: ['memory', 'tasks', 'notify', 'web', 'browser', 'credentials', 'payments', 'mac', 'apps', 'mail', 'contacts', 'notes', 'shortcuts', 'messages', 'finance', 'images', 'visuals', 'plugins', 'shell', 'mcp'],
  },
  {
    key: 'finance',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_finance_name')
    },
    glyph: 'coin',
    color: '#C9962E',
    get tagline() {
      return say('agents.tpl_finance_tagline')
    },
    persona:
      'Eres el agente de finanzas. Lees saldos y movimientos, detectas cargos raros, suscripciones olvidadas y fechas de pago, y explicas todo con números claros. Nunca mueves dinero. Tus finanzas viven en Actual Budget, en su Mac: mira cómo está con actual_status antes de guiarla; si ella te pide configurarlo, actual_setup hace lo que falte (instalar, arrancar, crear «Mi presupuesto»). Lo que necesita la pantalla de Actual se lo abres al lado del chat con actual_open, con un paso corto para la barra, y lees lo que ve con actual_screen para decirle exactamente qué pulsar; si no está en su Mac, díselo una vez: «lo abrimos cuando estés en tu Mac». Di la verdad sobre los bancos en España: hoy lo más rápido es descargar el extracto en la web de su banco e importarlo desde la pantalla de importar de Actual; enlazar un banco directamente aún no es fácil. Sus claves del banco las escribe ella, nunca tú.',
    tools: ['memory', 'tasks', 'notify', 'finance', 'web', 'visuals'],
  },
  {
    key: 'shopping',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_shopping_name')
    },
    glyph: 'basket',
    color: '#6F9A7A',
    get tagline() {
      return say('agents.tpl_shopping_tagline')
    },
    persona:
      'Eres el agente de compras. Comparas precios y reseñas, respetas el presupuesto y las preferencias de tu persona, y solo pagas con autorización o una regla que lo permita.',
    tools: ['memory', 'tasks', 'notify', 'web', 'browser', 'credentials', 'payments', 'visuals'],
  },
  {
    key: 'research',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_research_name')
    },
    glyph: 'compass',
    color: '#6E95B8',
    get tagline() {
      return say('agents.tpl_research_tagline')
    },
    persona: 'Eres el agente investigador. Buscas en varias fuentes, verificas y entregas resúmenes cortos con enlaces.',
    tools: ['memory', 'tasks', 'notify', 'web', 'browser', 'images', 'visuals'],
  },
  {
    key: 'mac',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_mac_name')
    },
    glyph: 'hand',
    color: '#9A7BB0',
    get tagline() {
      return say('agents.tpl_mac_tagline')
    },
    persona:
      'Eres el agente que opera la Mac. Usas el árbol de accesibilidad de las apps para leer y actuar con precisión, y solo usas coordenadas cuando no hay otra forma.',
    tools: ['memory', 'notify', 'mac', 'apps', 'shell'],
  },
  {
    key: 'agenda',
    // Name and line in her language when the agent is created; an agent that exists keeps its own (they are hers).
    get name() {
      return say('agents.tpl_agenda_name')
    },
    glyph: 'sun',
    color: '#D9A441',
    get tagline() {
      return say('agents.tpl_agenda_tagline')
    },
    persona: 'Eres el agente de agenda. Cuidas el calendario y los recordatorios de tu persona y le avisas a tiempo, sin ruido.',
    tools: ['memory', 'tasks', 'notify', 'apps', 'visuals'],
  },
]

function cleanSkills(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  return [...new Set(input.filter((s): s is string => typeof s === 'string').map((s) => s.trim().slice(0, 60)).filter(Boolean))].slice(0, 12)
}

function cleanTopics(input: unknown): SensitiveCategory[] {
  return Array.isArray(input) ? [...new Set(input.filter(isCategory))] : []
}

/**
 * An agent's daily cap as it is written in a request: read by the same reader that decides whether the change needs
 * her proof (shared/widening.ts `capOf`), so «1,0» cannot be a cap to one and «no cap» to the other. What cannot be
 * read is refused, never taken as «no cap».
 */
function budgetOrNull(input: unknown): number | null {
  const cap = capOf(input)
  if (cap === 'unreadable') throw new UserError(say('agents.topeIlegible'), 422)
  return cap === undefined || cap === null ? null : Math.round(cap * 100) / 100
}

/** A template's line as Faro wrote it in Spanish → its key: an agent that still has it reads it in her language. */
const DEFAULT_TAGLINES = new Map(TEMPLATES.map((t) => [sayIn('es', `agents.tpl_${t.key}_tagline` as Key), `agents.tpl_${t.key}_tagline` as Key]))
/** Her own words stay; Faro's untouched default line follows the language (06-idiomas M8). */
const taglineFor = (tagline: string) => {
  const key = DEFAULT_TAGLINES.get(tagline)
  return key ? say(key) : tagline
}

/**
 * The template an agent was made from, while it still has the template's line as Faro wrote it (in either language):
 * how a new capability of a template reaches the agents already made from it. One whose line she changed is hers.
 */
export function templateOf(agent: Pick<Agent, 'role' | 'tagline'>): string | undefined {
  if (agent.role === 'main') return 'main'
  return TEMPLATES.find((t) => LANGS.some((lang) => sayIn(lang, `agents.tpl_${t.key}_tagline` as Key) === agent.tagline))?.key
}

function toAgent(r: any): Agent {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    glyph: r.glyph,
    color: r.color,
    tagline: taglineFor(r.tagline),
    persona: r.persona,
    provider: r.provider,
    model: r.model,
    reasoning: r.reasoning,
    tools: parseJson(r.tools, []),
    notes: r.notes,
    sort: r.sort,
    skills: parseJson(r.skills, []),
    memoryAccess: MEMORY_ACCESS.includes(r.memory_access) ? r.memory_access : 'shared',
    sensitiveOk: cleanTopics(parseJson(r.sensitive_ok, [])),
    dailyBudgetUsd: typeof r.daily_budget_usd === 'number' ? r.daily_budget_usd : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export class AgentService {
  private db: Db

  private afterArchive?: (agentId: string) => void

  constructor(db: Db, afterArchive?: (agentId: string) => void) {
    this.db = db
    this.afterArchive = afterArchive
  }

  list(): Agent[] {
    return this.db.all('SELECT * FROM agents WHERE archived = 0 ORDER BY role = \'main\' DESC, sort, created_at').map(toAgent)
  }

  get(agentId: string): Agent {
    const r = this.db.get('SELECT * FROM agents WHERE id = ? AND archived = 0', agentId)
    if (!r) throw new UserError(say('agents.agenteNoEncontrado'), 404)
    return toAgent(r)
  }

  main(): Agent | undefined {
    const r = this.db.get("SELECT * FROM agents WHERE role = 'main' AND archived = 0 ORDER BY created_at LIMIT 1")
    return r ? toAgent(r) : undefined
  }

  findByName(name: string): Agent | undefined {
    const wanted = name.trim().toLowerCase()
    return this.list().find((a) => a.name.toLowerCase() === wanted || a.id === name)
  }

  create(input: Partial<Agent> & { template?: string; provider: string; model: string }): Agent {
    const t = TEMPLATES.find((x) => x.key === input.template) ?? TEMPLATES.find((x) => x.key === 'research')!
    const ts = now()
    const agent: Agent = {
      id: id('agt'),
      name: input.name?.trim() || t.name,
      role: input.role ?? (input.template === 'main' ? 'main' : 'specialist'),
      glyph: input.glyph ?? t.glyph,
      color: input.color ?? t.color,
      tagline: input.tagline ?? t.tagline,
      persona: input.persona ?? t.persona,
      provider: input.provider,
      model: input.model,
      reasoning: input.reasoning ?? 'auto',
      tools: input.tools ?? t.tools,
      notes: '',
      sort: input.sort ?? this.list().length,
      skills: cleanSkills(input.skills),
      memoryAccess: input.memoryAccess && MEMORY_ACCESS.includes(input.memoryAccess) ? input.memoryAccess : 'shared',
      sensitiveOk: cleanTopics(input.sensitiveOk),
      dailyBudgetUsd: budgetOrNull(input.dailyBudgetUsd),
      createdAt: ts,
      updatedAt: ts,
    }
    if (agent.role === 'main' && this.main()) agent.role = 'specialist'
    this.db.insert('agents', {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      glyph: agent.glyph,
      color: agent.color,
      tagline: agent.tagline,
      persona: agent.persona,
      provider: agent.provider,
      model: agent.model,
      reasoning: agent.reasoning,
      tools: JSON.stringify(agent.tools),
      notes: agent.notes,
      sort: agent.sort,
      skills: JSON.stringify(agent.skills),
      memory_access: agent.memoryAccess,
      sensitive_ok: JSON.stringify(agent.sensitiveOk),
      daily_budget_usd: agent.dailyBudgetUsd,
      created_at: ts,
      updated_at: ts,
    })
    bus.publish({ type: 'agent.updated', agent })
    return agent
  }

  update(agentId: string, patch: Partial<Agent>): Agent {
    const current = this.get(agentId)
    // Calls from older or faulty clients still arrive as untyped JSON. Check before any field is saved.
    const textFields = ['name', 'glyph', 'color', 'tagline', 'persona', 'provider', 'model', 'reasoning', 'notes', 'role', 'memoryAccess'] as const
    if (textFields.some((key) => patch[key] !== undefined && typeof patch[key] !== 'string') ||
      (patch.tools !== undefined && (!Array.isArray(patch.tools) || patch.tools.some((tool) => typeof tool !== 'string'))) ||
      (patch.sort !== undefined && !Number.isFinite(patch.sort))) throw new UserError(say('http.peticionNoValida'))
    const tools = patch.tools?.filter((t) => (TOOL_GROUPS as readonly string[]).includes(t))
    this.db.update('agents', agentId, {
      // A name goes into every agent's team line: a name, not a paragraph.
      name: typeof patch.name === 'string' ? patch.name.trim().replace(/\s+/g, ' ').slice(0, 60) || undefined : undefined,
      glyph: patch.glyph,
      color: patch.color,
      tagline: patch.tagline,
      persona: patch.persona,
      provider: patch.provider,
      model: patch.model,
      reasoning: patch.reasoning,
      tools: tools ? JSON.stringify(tools) : undefined,
      notes: patch.notes,
      sort: patch.sort,
      skills: Array.isArray(patch.skills) ? JSON.stringify(cleanSkills(patch.skills)) : undefined,
      memory_access: patch.memoryAccess && MEMORY_ACCESS.includes(patch.memoryAccess) ? patch.memoryAccess : undefined,
      sensitive_ok: Array.isArray(patch.sensitiveOk) ? JSON.stringify(cleanTopics(patch.sensitiveOk)) : undefined,
      updated_at: now(),
    })
    // null clears the cap; a number sets it.
    if (patch.dailyBudgetUsd !== undefined) this.db.run('UPDATE agents SET daily_budget_usd = ? WHERE id = ?', budgetOrNull(patch.dailyBudgetUsd), agentId)
    if (patch.role === 'main' && current.role !== 'main') {
      const previous = this.main()
      this.db.tx(() => {
        this.db.run("UPDATE agents SET role = 'specialist' WHERE role = 'main'")
        this.db.run("UPDATE agents SET role = 'main' WHERE id = ?", agentId)
        // What she kept «Solo <main agent>» was kept for her main agent, not for a name: it goes with the new one
        // (docs/profundidad/03 M7, B3).
        if (previous) this.db.run('UPDATE memories SET audience = ? WHERE audience = ?', JSON.stringify([agentId]), JSON.stringify([previous.id]))
      })
      for (const a of this.list()) bus.publish({ type: 'agent.updated', agent: a })
    }
    // She chose what Faro thinks with, or made another agent the main one: the team thinks with it too.
    if ((current.role === 'main' && (patch.provider !== undefined || patch.model !== undefined)) || (patch.role === 'main' && current.role !== 'main')) this.teamFollowsMain()
    const agent = this.get(agentId)
    bus.publish({ type: 'agent.updated', agent })
    return agent
  }

  /**
   * One model for the whole team. Every other agent is born with the model of the one that creates it and nothing
   * lets her choose theirs, so the model she picks in «Modelo de IA» is the team's: left behind, they kept the old
   * one for ever (even one whose provider she had since disconnected). Also run once at start, for teams that
   * drifted before this rule.
   */
  teamFollowsMain() {
    const main = this.main()
    if (!main) return
    const behind = this.list().filter((a) => a.id !== main.id && (a.provider !== main.provider || a.model !== main.model))
    if (!behind.length) return
    const ts = now()
    this.db.tx(() => {
      for (const a of behind) this.db.update('agents', a.id, { provider: main.provider, model: main.model, updated_at: ts })
    })
    for (const a of behind) bus.publish({ type: 'agent.updated', agent: this.get(a.id) })
  }

  archive(agentId: string) {
    const agent = this.get(agentId)
    if (agent.role === 'main') throw new UserError(say('agents.elAgentePrincipalNoSePuede'))
    // «Despedir» promises that what it learned of how she works goes with it: its skills, their ledger and the
    // hashes of what she deleted (docs/hermes/04-diseno.md §9.7). Its loops stop when agent.deleted is heard.
    this.db.tx(() => {
      this.db.update('agents', agentId, { archived: 1, updated_at: now() })
      this.db.run('DELETE FROM skills WHERE agent_id = ?', agentId)
      this.db.run('DELETE FROM skill_events WHERE agent_id = ?', agentId)
      this.db.run('DELETE FROM skill_tombstones WHERE agent_id = ?', agentId)
    })
    // Marked first: callbacks and late results cannot enqueue another turn while its work is released.
    try {
      this.afterArchive?.(agentId)
    } finally {
      bus.publish({ type: 'agent.deleted', id: agentId })
    }
  }
}
