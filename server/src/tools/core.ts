import { defineTool, obj, str, num, bool, ToolError, type ToolContext, type ToolResult } from './types.ts'
import { MEMORY_KINDS, containedIn, detectSecret, detectStoredSecret, terms } from '../memory/memory.ts'
import { BUDGET_HELD, describeSchedule, WATCH_MINUTES, type Schedule, type Task } from '../services/basics.ts'
import { freshLines, linesOf, looker, watchRefused, WATCH_LINES } from '../services/agenda.ts'
import { Briefs } from '../services/today.ts'
import { captureNotice, deliverNotice, HOUR_HELD, NIVELES, QUIET_HELD, ringFacts, taskDayCap, weightOf } from '../services/attention.ts'
import { ownActivity } from '../services/own-activity.ts'
import { isQuiet, rhythm } from '../services/rhythm.ts'
import { MATERIAL_CHANGE, reminderStandIn, willNotify } from '../services/notices.ts'
import { followUpClash } from '../services/vigia.ts'
import { askPerson, askResolve, delegatedUnattended, herTurn, originOf, planCheckTool } from './proactive.ts'
import type { Agent } from '../agents/agents.ts'
import { quotedFrom } from '../memory/reflect.ts'
import { CATEGORY_LABEL, decideScope, isCategory, mayKeepSensitive, SENSITIVE_CATEGORIES } from '../memory/sensitive.ts'
import { forgetSummary } from '../memory/forget.ts'
import { language, say } from '../i18n/index.ts'
import { currentHumanInstruction } from '../services/payment-trust.ts'
import { sha256 } from '../util.ts'
import { herWord } from '../../../shared/her-words.ts'
import { memoryProvenance, type MemorySource } from '../memory/provenance.ts'
import { BANK_NOT_YOURS, bankCarried, mayReceiveBank, notebookMarks, saveNotebook } from '../services/bank-context.ts'

/** What these memories carry of her bank data: the run that reads them carries it too (services/bank-context.ts). */
const banked = (memories: { bank?: number }[]) => Math.max(0, ...memories.map((m) => m.bank ?? 0))

/** Sharing is an instruction in this turn; a later settings change wins over an earlier chat grant. */
function validateMemoryShare(ctx: ToolContext, quote: string) {
  const human = currentHumanInstruction(ctx)
  if (!quotedFrom(quote, [human.content])) throw new ToolError('Para compartir un recuerdo necesito tus palabras literales en el mensaje actual.')
  const changes = ctx.app.db.all<{ changed_at: string; preceding_message_ids: string }>('SELECT changed_at, preceding_message_ids FROM memory_scope_changes WHERE changed_at >= ?', human.createdAt)
  if (changes.some(r => r.changed_at > human.createdAt || JSON.parse(r.preceding_message_ids).includes(human.id))) throw new ToolError('Cambiaste los permisos después de esa petición. La configuración actual se conserva; compartir requiere una instrucción nueva.')
}

// ── Memory ────────────────────────────────────────────────────────────────────────────────────────────────

/** "Ana, su hermana" → { name: "Ana", relation: "hermana" }. */
function parseSubject(about?: string, kind?: string) {
  if (!about?.trim()) return null
  const [name, relation] = about.split(/,|\(|\)/).map((x) => x.trim()).filter(Boolean)
  return { name, relation: relation?.replace(/^(mi|su|tu|sus|mis|tus)\s+/i, ''), kind }
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString(language().locale, { day: 'numeric', month: 'short', year: 'numeric' })

/** Approval titles read as one question («¿Guardar en tu memoria «…»?»): what they quote stays short. */
const clipTitle = (text: string, max = 90) => {
  // «Vive en Valencia.» inside a question reads better without its own full stop.
  const s = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/(?<!\.)\.$/, '')
  return s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`
}

/** The full text in the details only when the title had to shorten it. */
const whole = (text: string): Record<string, string> => (clipTitle(text).endsWith('…') ? { Texto: String(text) } : {})

/**
 * A memory this agent may know, or nothing: an id it was never shown (another agent's own, one she kept for others,
 * a sensitive one it may not know here) is answered as if it did not exist, and is never changed through it.
 */
function visibleMemory(ctx: { app: any; agent?: any; tainted?: boolean }, memoryId: string, opts: { forget?: boolean } = {}): any {
  let m
  try {
    m = ctx.app.memory.get(memoryId)
  } catch {
    throw new ToolError('No encontré ese recuerdo.')
  }
  // Forgetting is always allowed on what it may know of hers, even a sensitive one after reading something untrusted.
  if (ctx.agent && !ctx.app.memory.canSee(ctx.agent, m, { clean: opts.forget || !ctx.tainted })) throw new ToolError('No encontré ese recuerdo.')
  return m
}

/** Before asking her to approve: a memory that exists but this agent may not know is refused as «not found». */
function hiddenFrom(ctx: { app: any; agent?: any; tainted?: boolean }, memoryId: string, opts: { forget?: boolean } = {}) {
  let exists = false
  try {
    exists = !!ctx.app?.memory?.get(memoryId)
  } catch {}
  if (exists) visibleMemory(ctx, memoryId, opts)
}

/** A memory by what it says, never by its id. */
function memoryText(ctx: { app: any; agent?: any; tainted?: boolean }, memoryId: string): string {
  try {
    return `«${clipTitle(visibleMemory(ctx, memoryId).content, 70)}»`
  } catch {
    return 'un recuerdo'
  }
}

/** A task by its title, never by its id. */
function taskTitle(ctx: { app: any }, taskId: string): string {
  try {
    return `la tarea «${clipTitle(ctx.app.tasks.get(taskId).title, 70)}»`
  } catch {
    return 'una tarea'
  }
}

/**
 * Incognito: nothing from this conversation is kept, not even what the agent would save on purpose; nor from work
 * that came from an incognito chat (a task, a routine, a message: ctx.incognito).
 */
function refuseInIncognito(ctx: { app: any; conversationId: string; incognito?: boolean }) {
  let incognito = !!ctx.incognito
  try {
    incognito ||= !!ctx.app.conversations.get(ctx.conversationId).incognito
  } catch {}
  if (incognito) throw new ToolError('Esta conversación es de incógnito: tu persona pidió que no se guarde nada de ella. No lo guardes ni digas que lo guardaste.')
}

/** Whether this run's work comes from an incognito chat (its own conversation, or what it works on). */
export function fromIncognito(ctx: { app: any; conversationId: string; incognito?: boolean }): boolean {
  try {
    refuseInIncognito(ctx)
    return false
  } catch {
    return true
  }
}

/** The person's own words in this conversation (shared/her-words.ts). */
function personTexts(ctx: { app: any; conversationId: string }): string[] {
  return ctx.app.conversations
    .messages(ctx.conversationId, { limit: 30 })
    .filter(herWord)
    .map((m: any) => m.content)
}

/**
 * Whether this run may know delicate things: a chat with her that read nothing untrusted (not a delegated task, not a
 * routine). The same rule recall uses (agents/runtime.ts).
 */
function cleanRun(ctx: { app: any; conversationId: string; tainted?: boolean; task?: unknown }): boolean {
  if (ctx.tainted || ctx.task) return false
  let kind: string | undefined
  try {
    kind = ctx.app.conversations?.get(ctx.conversationId)?.kind
  } catch {
    // No such conversation (a run with no stored chat): only its taint and its task decide.
  }
  return kind === undefined || kind === 'chat'
}

/** «Faro y Compras»: the agents that know one memory now (in a clean chat with her). */
function whoKnows(ctx: { app: any }, m: any): string {
  const names = ctx.app.agents
    .list()
    .filter((a: any) => ctx.app.memory.canSee(a, m, { clean: true }))
    .map((a: any) => a.name)
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names.at(-1)}` : (names[0] ?? 'ningún agente')
}

/** Who knows a delicate one, said to the agent that saved it: «solo lo sabes tú», «lo sabéis tú y Faro». */
function youAndWho(ctx: { app: any; agent: any }, m: any): string {
  const others = ctx.app.agents
    .list()
    .filter((a: any) => a.id !== ctx.agent.id && ctx.app.memory.canSee(a, m, { clean: true }))
    .map((a: any) => a.name)
  const mine = ctx.app.memory.canSee(ctx.agent, m, { clean: true })
  const list = others.length > 1 ? `${others.slice(0, -1).join(', ')} y ${others.at(-1)}` : others[0]
  if (mine) return list ? `lo sabéis tú y ${list}` : 'solo lo sabes tú'
  return list ? `lo sabe${others.length > 1 ? 'n' : ''} ${list}, tú no` : 'no lo sabrá ningún agente'
}

const SENSIBLE = ['no', ...SENSITIVE_CATEGORIES] as const

const memoryRemember = defineTool<{ content: string; kind?: string; importance?: number; para?: string; sensible?: string; only_me?: boolean; share?: string; con?: string[]; valid_until?: string; about?: string; about_kind?: string } & MemorySource>({
  name: 'memory_remember',
  group: 'memory',
  description: 'Recuerda lo duradero que ella pida o sea esencial (identidad, personas, reglas); el resto se aprende solo. Breve, tercera persona; cambios: memory_update. evidence literal; source_message_id identifica humano/tool. Sin soporte, inferencia. Delicado sólo si pidió recordarlo o cambia la ayuda. Nunca secretos.',
  parameters: obj(
    {
      content: str('Una oración autocontenida'),
      evidence: str('Cita literal de la fuente'),
      source_message_id: str('Mensaje fuente de este chat (humano/tool)'),
      kind: str('person: humano concreto; fact: identidad', { enum: [...MEMORY_KINDS] }),
      importance: num('1 = trivial … 5 = esencial', { minimum: 1, maximum: 5 }),
      para: str('todos: su vida, útil a cualquiera de sus agentes; mí: solo tu trabajo', { enum: ['todos', 'mí'] }),
      sensible: str('Si es delicado, su tema; si no, no', { enum: [...SENSIBLE] }),
      only_me: bool('Obsoleto: usa para'),
      share: str('Solo si pide que otros agentes lo sepan: sus palabras literales'),
      con: { type: 'array', items: { type: 'string' }, description: 'Con share: los agentes que nombró (vacío = todos)' },
      valid_until: str('Si solo vale hasta una fecha: ISO 8601'),
      about: str('De quién o qué trata, si no es de ella: "Ana, su hermana"'),
      about_kind: str('Tipo de about (no supongas que es una persona)', { enum: ['person', 'place', 'pet', 'organization', 'thing'] }),
    },
    ['content'],
  ),
  // After reading untrusted content, any durable memory is what an injection would aim for: she approves it.
  describe: (a, ctx) => (refuseInIncognito(ctx), { tool: 'memory_remember', category: 'memory', tier: ctx.tainted ? 2 : 0, title: say('core.guardarEnTuMemoriaCliptitle', { clipTitle: clipTitle(a.content) }), details: whole(a.content) }),
  async run(a, ctx) {
    refuseInIncognito(ctx)
    const mine = a.only_me || a.para === 'mí' || a.para === 'mi'
    const theirWords = personTexts(ctx)
    // Sharing is hers to decide: only with her literal words, said in this conversation.
    if (a.share && !mine) validateMemoryShare(ctx, a.share)
    const label = a.sensible && a.sensible !== 'no' && isCategory(a.sensible) ? a.sensible : undefined
    // Who knows it (memory/sensitive.ts), the same rule the reflection uses: the model's label or the words themselves.
    const scope = decideScope({
      content: a.content,
      kind: a.kind,
      agent: ctx.agent,
      onlyMe: !!mine,
      shareAsked: !!a.share,
      inTask: !!ctx.task,
      hint: a.para === 'todos' ? 'todos' : mine ? 'agente' : undefined,
      sensitive: label ? true : undefined,
      category: label,
    })
    let audience: string[] | null = null
    if (scope.sensitive) {
      const topic = CATEGORY_LABEL[scope.category ?? 'otro'].toLowerCase()
      // In a task the words are another agent's, not hers: nothing delicate is kept from there (A4).
      if (ctx.task) throw new ToolError(`Es un dato delicado (${topic}) y estás en un encargo: no se guarda. Úsalo solo para este trabajo; lo que se recuerda de ella lo decide ella en sus conversaciones.`)
      // One rule for delicate things (M6), the same the constitution and the reflection follow.
      if (!mayKeepSensitive(theirWords.slice(-6), a.content)) throw new ToolError('Lo delicado (salud, dinero, creencias…) solo se guarda si tu persona te pide que lo recuerdes o si cambia cómo ayudarla. No lo guardes ni digas que lo guardaste.')
      // She asked that other agents know it: exactly those (and you, and her main agent).
      if (a.share && !mine) {
        const named = (Array.isArray(a.con) ? a.con : []).map((n) => ctx.app.agents.findByName(String(n))).filter(Boolean)
        const main = ctx.app.agents.list().find((x: any) => x.role === 'main')
        audience = [...new Set([...(main ? [main.id] : []), ctx.agent.id, ...(named.length ? named : ctx.app.agents.list()).map((x: any) => x.id)])]
      }
    }
    const m = ctx.app.memory.remember({
      content: a.content,
      kind: a.kind,
      importance: a.importance,
      agentId: scope.agentId,
      // «para mí» is its own and unlabelled (the main agent may still hear it when it asks: agents/dispatch.ts consult);
      // only the older only_me, like her «privada» in the app, means it never leaves this agent.
      visibility: scope.agentId === null ? null : a.only_me ? 'private' : null,
      learnedBy: ctx.agent.id,
      sensitive: scope.sensitive || undefined,
      sensitiveCategory: scope.category,
      audience,
      mergeAudience: !!a.share,
      ...memoryProvenance(ctx.app, ctx.conversationId, a.content, a),
      validTo: a.valid_until,
      volatility: a.valid_until ? 'volatile' : undefined,
      subject: parseSubject(a.about, a.about_kind),
    })
    // Said again and kept as one memory: her request to share reaches that one too.
    if (audience && m.audience?.join() !== audience.join()) ctx.app.memory.shareWith(m.id, audience)
    const kept = ctx.app.memory.get(m.id)
    const again = kept.evidenceCount > 1 ? 'Ya lo sabías: queda confirmado' : 'Guardado'
    const multi = ctx.app.agents.list().length > 1
    // What the agent may tell her is exactly what will happen (A4): who knows it, and where.
    if (kept.sensitive) {
      const topic = CATEGORY_LABEL[kept.sensitiveCategory ?? 'otro'].toLowerCase()
      return {
        content: multi
          ? `${again} (${kept.id}). Es delicado (${topic}): ${youAndWho(ctx, kept)}, solo en conversaciones con ella que no hayan leído nada de fuera. Ningún otro agente lo sabrá, ni en encargos: si otro agente necesita tenerlo en cuenta, pásale la necesidad, no el dato («sin azúcar», «presupuesto ajustado»).`
          : `${again} (${kept.id}). Es delicado (${topic}): queda protegido y solo se usa en conversaciones privadas con ella que no hayan leído contenido de fuera.`,
      }
    }
    if (kept.agentId) return { content: multi ? `${again} (${kept.id}); solo lo sabes tú: los demás agentes no lo verán.` : `${again} (${kept.id}).` }
    if (!multi) return { content: `${again} (${kept.id}).` }
    const everyone = !kept.audience && ctx.app.agents.list().every((x: any) => ctx.app.memory.canSee(x, kept, { clean: true }))
    return { content: `${again} (${kept.id}); lo saben ${everyone ? `todos sus agentes (${whoKnows(ctx, kept)})` : whoKnows(ctx, kept)}.` }
  },
})

const memorySearch = defineTool<{ query: string; type?: 'memories' | 'episodes'; agent?: string }>({
  name: 'memory_search',
  group: 'memory',
  description:
    'Busca recuerdos por palabras/significado; type=episodes: conversaciones con fecha. agent: lo que otro comparte contigo.',
  parameters: obj({ query: str('Qué buscar'), type: str('memories (por defecto) o episodes', { enum: ['memories', 'episodes'] }), agent: str('Otro agente') }, ['query']),
  describe: (a) => ({ tool: 'memory_search', category: 'memory', tier: 0, title: a.agent ? `Buscar en lo que comparte ${a.agent}: ${a.query}` : `Buscar en la memoria: ${a.query}`, details: {} }),
  async run(a, ctx) {
    // What she writes in an incognito chat (or a run born there), or in one that read her bank data, is searched by
    // words on the Mac, never sent to an embedder.
    const remote = !fromIncognito(ctx) && !bankCarried(ctx.app.db, ctx.conversationId)
    if (a.agent) {
      const owner = ctx.app.agents.findByName(a.agent)
      if (!owner) throw new ToolError(`No existe el agente ${a.agent}`)
      if (owner.id !== ctx.agent.id) {
        // Another agent's memory only through the broker: both keys, audited, and what stays back only counted.
        const r = await ctx.app.broker.readMemories({ peer: ctx.agent, owner, query: a.query, taskId: ctx.task?.id, chain: ctx.task?.chain, remote })
        if (!r.allowed) return { content: r.reason }
        const held = r.withheld ? ` (${r.withheld} recuerdo(s) retenido(s))` : ''
        return { content: r.memories.length ? `${owner.name} comparte contigo${held}:\n${r.text}` : `${owner.name} no comparte nada sobre eso contigo${held}.`, bank: banked(r.memories) }
      }
    }
    if (a.type === 'episodes') {
      // Episodes follow the rule of what they tell: a delicate one only in a clean chat with her (A1).
      const found = ctx.app.memory.searchEpisodes(a.query, { limit: 6, agentId: ctx.agent.id, clean: cleanRun(ctx) })
      if (!found.length) return { content: 'No encontré conversaciones pasadas sobre eso.' }
      // A summary of a conversation that read a web page or an email is that content, retold: untrusted.
      return { content: found.map((e) => `[${shortDate(e.endedAt)}] ${e.title}\n${e.summary}${e.openLoops.length ? `\nPendiente: ${e.openLoops.join('; ')}` : ''}`).join('\n\n'), tainted: found.some((e) => e.tainted), bank: Math.max(0, ...found.map((e) => bankCarried(ctx.app.db, e.conversationId))) }
    }
    // Health and other sensitive memories reach the same place as in recall: the main agent (or an agent she lets
    // know that topic), in a run that has read nothing untrusted. Anyone else searching for them finds nothing.
    const clean = cleanRun(ctx)
    const found = (await ctx.app.memory.find(a.query, ctx.agent.id, 24, undefined, { remote })).filter((m) => ctx.app.memory.mayKnowSensitive(ctx.agent, m, clean)).slice(0, 12)
    if (!found.length) return { content: 'No encontré recuerdos relacionados.' }
    return { content: found.map((m) => `[${m.id}] (${m.kind}, importancia ${m.importance}, ${shortDate(m.lastConfirmedAt ?? m.updatedAt)}) ${m.content}`).join('\n'), bank: banked(found) }
  },
})

const memoryAbout = defineTool<{ name: string }>({
  name: 'memory_about',
  group: 'memory',
  description: 'Ficha de alguien/algo: identidad, hechos actuales y anteriores, conversaciones de origen.',
  parameters: obj({ name: str('Nombre o relación') }, ['name']),
  describe: (a) => ({ tool: 'memory_about', category: 'memory', tier: 0, title: say('core.fichaDeName', { name: a.name }), details: {} }),
  async run(a, ctx) {
    const clean = cleanRun(ctx)
    const card = ctx.app.memory.about(a.name, ctx.agent.id, { clean })
    const may = (m: any) => ctx.app.memory.mayKnowSensitive(ctx.agent, m, clean)
    card.facts = card.facts.filter(may)
    card.past = card.past.filter(may)
    if (!card.entity && !card.facts.length && !card.episodes.length) return { content: `No sé nada de ${a.name} todavía.` }
    const lines: string[] = []
    if (card.entity) lines.push(`${card.entity.name}${card.entity.relation ? ` (${card.entity.relation})` : ''}${card.entity.card ? `: ${card.entity.card}` : ''}`)
    const origin: Record<string, string> = { stated: 'te lo dijo', observed: 'lo viste', inferred: 'lo dedujiste', user_ui: 'lo escribió ella' }
    if (card.facts.length) lines.push('Hoy:', ...card.facts.map((m) => `- ${m.content} (${origin[m.origin] ?? m.origin}, ${shortDate(m.lastConfirmedAt ?? m.updatedAt)})`))
    if (card.past.length) lines.push('Antes:', ...card.past.map((m) => `- ${m.content} (hasta ${shortDate(m.validTo ?? m.updatedAt)})`))
    // Only conversations that read nothing untrusted are listed (memory.ts about): her card never taints the chat that
    // looks at it, so what follows can still know what it may (M3).
    if (card.episodes.length) lines.push('Conversaciones:', ...card.episodes.map((e) => `- ${shortDate(e.endedAt)}: ${e.title}`))
    // A conversation's title is its words: one that read her bank data carries it, as in memory_search (type=episodes).
    return { content: lines.join('\n'), bank: Math.max(banked([...card.facts, ...card.past]), ...card.episodes.map((e) => bankCarried(ctx.app.db, e.conversationId))) }
  },
})

const memoryUpdate = defineTool<{ id: string; content?: string; supersede?: boolean; expired?: boolean; forget?: boolean; share?: string; con?: string[] } & MemorySource>({
  name: 'memory_update',
  group: 'memory',
  description:
    'Cambia un recuerdo. Si la realidad cambió (se mudó), da el nuevo content: el viejo queda como historia. ' +
    'forget=true solo si tu persona pide que lo olvides: se borra de verdad.',
  parameters: obj(
    {
      id: str('id del recuerdo (mem_…)'),
      content: str('Nuevo texto'),
      evidence: str('Cita literal de la fuente; sin soporte, inferencia'),
      source_message_id: str('Mensaje fuente de este chat (humano/tool)'),
      supersede: bool('false solo para corregir una errata (sin historia)'),
      expired: bool('true si dejó de ser cierto sin reemplazo'),
      forget: bool('true para olvidarlo del todo'),
      share: str('Solo si pide que otro agente lo sepa: sus palabras literales'),
      con: { type: 'array', items: { type: 'string' }, description: 'Con share: los agentes que nombró (vacío = todos)' },
    },
    ['id'],
  ),
  // Like memory_remember: after untrusted content, rewriting or erasing what she told Faro is hers to approve
  // (reflection refuses the same thing for tainted conversations).
  describe: (a, ctx) => (
    a.forget || refuseInIncognito(ctx),
    hiddenFrom(ctx, a.id, { forget: a.forget }),
    // Forgetting never quotes what is forgotten in its title: the title is what the Bitácora keeps (A2). The card that
    // asks her shows it in its details, which forgetting then cleans.
    a.forget
      ? { tool: 'memory_update', category: 'memory', tier: ctx.tainted ? 2 : 1, title: say('core.olvidarUnRecuerdo'), details: { Recuerdo: memoryText(ctx, a.id) } }
      : { tool: 'memory_update', category: 'memory', tier: ctx.tainted ? 2 : 1, title: a.expired ? `Dar por vencido ${memoryText(ctx, a.id)}` : `Corregir ${memoryText(ctx, a.id)}`, details: a.content ? { 'Queda así': a.content } : ({} as Record<string, string>) }
  ),
  async run(a, ctx) {
    // Only what this agent may know: never another agent's own memory, or one kept back from it, by its id.
    visibleMemory(ctx, a.id, { forget: a.forget })
    if (a.forget) {
      // What went and what stays, so the agent tells her exactly that and never «no queda rastro» when it does.
      const report = ctx.app.memory.forget(a.id)
      return { content: `Olvidado. ${forgetSummary(report)} Cuéntaselo así, sin decir más de lo que pasó.` }
    }
    refuseInIncognito(ctx)
    // She asked that other agents know one of hers (E10): with her literal words only, and exactly who she named.
    if (a.share && !a.content && !a.expired) {
      validateMemoryShare(ctx, a.share)
      const m = ctx.app.memory.get(a.id)
      if (m.agentId) throw new ToolError('Es un recuerdo tuyo, no de ella: se comparte con una concesión de tu persona (agent_grant_request).')
      const named = (Array.isArray(a.con) ? a.con : []).map((x) => ctx.app.agents.findByName(String(x))).filter(Boolean)
      const next = ctx.app.memory.shareWith(a.id, (named.length ? named : ctx.app.agents.list()).map((x: any) => x.id))
      return { content: `Hecho: ${youAndWho(ctx, next)}${next.sensitive ? ', solo en conversaciones con ella que no hayan leído nada de fuera' : ''}. Ya puedes decírselo así.` }
    }
    if (a.expired) {
      ctx.app.memory.expire(a.id)
      return { content: 'Marcado como ya no vigente.' }
    }
    if (!a.content) throw new ToolError('Falta el nuevo contenido')
    if (a.supersede === false) {
      ctx.app.memory.update(a.id, { content: a.content }, memoryProvenance(ctx.app, ctx.conversationId, a.content, a))
      return { content: 'Corregido.' }
    }
    const next = ctx.app.memory.supersede(a.id, { content: a.content, learnedBy: ctx.agent.id, ...memoryProvenance(ctx.app, ctx.conversationId, a.content, a) })
    return { content: `Actualizado (${next.id}); lo anterior queda como historia.` }
  },
})

const agentNote = defineTool<{ note: string }>({
  name: 'agent_note',
  group: 'memory',
  description:
    'Cuaderno: estilo para TODO tu trabajo (tono, extensión, formato). Procedimientos de una tarea: skill_manage.',
  parameters: obj({ note: str('Lección breve y accionable') }, ['note']),
  describe: (a, ctx) => (refuseInIncognito(ctx), { tool: 'agent_note', category: 'memory', tier: ctx.tainted ? 2 : 0, title: say('core.anotarEnSuCuadernoCliptitle', { clipTitle: clipTitle(a.note) }), details: whole(a.note) }),
  async run(a, ctx) {
    refuseInIncognito(ctx)
    const secret = detectStoredSecret(a.note)
    if (secret) throw new ToolError(`Eso parece ${secret}; no se anota.`)
    // A preference lives in one place: what a skill of this agent already says stays there (docs/hermes/04-diseno.md §3.6).
    const covered = ctx.app.skills.covers(ctx.agent.id, a.note)
    if (covered) return { content: `Eso ya está en tu habilidad «${covered}».` }
    const agent = ctx.app.agents.get(ctx.agent.id)
    const lines = agent.notes.split('\n').filter(Boolean)
    const t = terms(a.note)
    // Noted here, the line carries what this conversation carries of her bank data: it enters only the chats that
    // carry as much (services/bank-context.ts). One that carries more is not in front of this chat, so it is no repeat.
    const here = bankCarried(ctx.app.db, ctx.conversationId)
    const marks = notebookMarks(ctx.app.db, agent.id)
    const line = `- ${a.note.trim()}`
    const shown = (l: string) => (marks.get(l.trim()) ?? 0) <= here
    if (lines.some((l) => shown(l) && containedIn(t, terms(l)) >= 0.8)) return { content: 'Ya lo tenías anotado.' }
    if (!lines.some((l) => l.trim() === line)) lines.push(line)
    saveNotebook(ctx.app, agent.id, lines.slice(-25), new Map([[line, here]]))
    return { content: here ? 'Anotado en tu cuaderno. Este chat lleva datos del banco: la lección entra solo en tus chats que también los lleven.' : 'Anotado en tu cuaderno.' }
  },
})

// ── Tasks and proactivity ─────────────────────────────────────────────────────────────────────────────────

function parseSchedule(a: { when?: string; every_minutes?: number; daily_at?: string; days?: number[]; watch?: string }): Schedule {
  // When something changes, not at an hour: the look and how often it is taken (services/agenda.ts).
  if (typeof a.watch === 'string' && a.watch.trim()) {
    const minutes = Math.min(WATCH_MINUTES.max, Math.max(WATCH_MINUTES.min, Math.round(Number(a.every_minutes) || WATCH_MINUTES.usual)))
    return { type: 'watch', command: a.watch.trim().slice(0, 2000), minutes }
  }
  if (a.daily_at) {
    if (!/^\d{1,2}:\d{2}$/.test(a.daily_at)) throw new ToolError('daily_at debe ser HH:MM')
    return { type: 'daily', time: a.daily_at.padStart(5, '0'), days: a.days }
  }
  if (a.every_minutes) return { type: 'interval', minutes: Math.max(5, a.every_minutes) }
  if (a.when) {
    const at = new Date(a.when)
    if (Number.isNaN(at.getTime())) throw new ToolError('No entendí la fecha; usa ISO 8601 con zona horaria, p. ej. 2026-11-03T09:00:00-05:00')
    return { type: 'once', at: at.toISOString() }
  }
  throw new ToolError('Indica when, every_minutes o daily_at')
}

/** What every routine an agent schedules is told (docs/proactividad-v2.md §5); services/notices.ts keeps the text. */
export { MATERIAL_CHANGE }

const DAY_NAMES = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados', 'domingos']

/**
 * «Entre semana a las 07:00 hago «Revisar X»; solo te escribo si algo cambia de verdad.» A reminder she asked for
 * rings at its hour, also inside her quiet hours (services/attention.ts): nothing to warn her about.
 */
export function readBack(schedule: Schedule, title: string, reminder: boolean, _db?: unknown, here = false): string {
  if (schedule.type === 'watch') return `Miro cada ${schedule.minutes % 60 === 0 ? `${schedule.minutes / 60} h` : `${schedule.minutes} min`} y, en cuanto salga algo nuevo, hago «${title}».`
  let when: string
  if (schedule.type === 'daily') {
    const days = [...new Set(schedule.days ?? [])].sort()
    const set = days.join(',')
    const names = days.map((d) => DAY_NAMES[d])
    when = !days.length || days.length === 7 ? 'Cada día' : set === '1,2,3,4,5' ? 'Entre semana' : set === '6,7' ? 'Los fines de semana' : `Los ${names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names.at(-1)}` : names[0]}`
    when += ` a las ${schedule.time}`
  } else if (schedule.type === 'interval') {
    const d = describeSchedule(schedule)
    when = d.charAt(0).toUpperCase() + d.slice(1)
  } else {
    const at = new Date(schedule.at)
    when = `El ${at.toLocaleString(language().locale, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`
  }
  // A one-off follow-up of her chat is done in that chat: how it went is its answer there, whatever happened.
  if (!reminder && here && schedule.type === 'once') return `${when} hago «${title}» y te cuento aquí cómo quedó.`
  return reminder ? `${when} te recuerdo «${title}».` : `${when} hago «${title}»; solo te escribo si algo cambia de verdad.`
}

/**
 * A watch is a command that keeps running by itself: it is set up in her own chat, in a turn she started, by an agent
 * that has the terminal (and for one that has it), and never where the terminal itself may not run. What the gate
 * does with it is what it does with the terminal: in «Pregúntame antes» she sees the command and says yes.
 */
function herWatch(ctx: ToolContext, target: Agent, cap: string[] | null) {
  const live = ctx.depth === 0 && !ctx.background && !ctx.pass && !ctx.task && conversationKind(ctx) === 'chat'
  const hers = live && ctx.humanMessageId ? ctx.app.conversations.message(ctx.humanMessageId) : undefined
  if (!hers || hers.conversationId !== ctx.conversationId) throw new ToolError('Una vigilancia se pone cuando tu persona te la pide en su chat, no desde una tarea, una pasada de fondo ni otro agente.')
  if (!ctx.agent.tools.includes('shell') || (ctx.cap && !ctx.cap.includes('shell'))) throw new ToolError('No tienes la terminal: una vigilancia mira con un comando, así que no puedes poner una.')
  const refused = watchRefused(ctx.app, { agentId: target.id, cap })
  if (refused) throw new ToolError(`No puedo poner una vigilancia: ${refused}.`)
  // It is asked as the terminal is, and it is still a task: a rule of hers against scheduling holds for it too.
  if (ctx.app.policy.evaluate(ctx.agent.id, { tool: 'task_schedule', category: 'tasks', tier: 1, title: 'watch', details: {} }, false, [], []).effect === 'deny') throw new ToolError('No puedo poner una vigilancia: una regla tuya no deja programar tareas.')
}

const taskSchedule = defineTool<{ title: string; instructions: string; when?: string; every_minutes?: number; daily_at?: string; days?: number[]; watch?: string; agent?: string; recordatorio?: boolean; en_esta_conversacion?: boolean }>({
  name: 'task_schedule',
  group: 'tasks',
  description:
    'Programa trabajo futuro para ti (o para otro agente): recordatorios, seguimientos, revisiones periódicas; a su hora recibirás las instrucciones. ' +
    'Usa su zona horaria. Avisos de órdenes distintas pueden coexistir aunque se parezcan.',
  parameters: obj(
    {
      recordatorio: bool('Aviso incondicional pedido por la persona, también con el Mac apagado (por defecto: no; una revisión condicional no es un recordatorio)'),
      title: str('Título corto'),
      instructions: str('Qué hacer entonces, con todo el contexto'),
      when: str('Una sola vez: ISO 8601 con zona horaria'),
      every_minutes: num('Repetir cada N minutos (mínimo 5)'),
      daily_at: str('Repetir a una hora fija, HH:MM (24 h)'),
      days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'Con daily_at: días ISO (1 = lunes … 7 = domingo); vacío = todos' },
      watch: str('Para hacerlo cuando algo cambie en vez de a una hora (llega correo de alguien, cambia una página): comando de terminal que solo mira e imprime una línea por cosa, con su id o fecha, siempre igual mientras nada cambie. Faro lo ejecuta cada every_minutes (10 por defecto) sin gastar modelo, y te despierta con las líneas nuevas'),
      agent: str('Otro agente que debe hacerlo'),
      en_esta_conversacion: bool('Hacerlo aquí, con lo hablado, y contestar aquí (por defecto: sí si es una vez)'),
    },
    ['title', 'instructions'],
  ),
  // Scheduling another agent's work is having it act later, unattended: the person approves it (tier 2), and it
  // keeps the capability of whoever scheduled it (tasks.cap).
  describe: (a, ctx) => {
    const schedule = parseSchedule(a)
    const title = say('core.programarCliptitle', { clipTitle: clipTitle(a.title, 80) })
    // In the person's words and clock ("una vez, 3 nov 2026, 9:00"), not the model's ISO string; a schedule
    // that cannot run fails here, before anyone is asked.
    const details = { Cuándo: describeSchedule(schedule), Instrucciones: a.instructions, ...(a.agent ? { Agente: a.agent } : {}) }
    // A watch is the terminal, running by itself from now on: judged and shown as the terminal is (its command and
    // that it has the network; no «Siempre» for it), and refused before anyone is asked where it cannot be.
    if (schedule.type === 'watch') {
      const target = a.agent ? ctx.app.agents.findByName(a.agent) : ctx.agent
      if (!target) throw new ToolError(`No existe el agente ${a.agent}`)
      herWatch(ctx, target, target.id !== ctx.agent.id || ctx.cap ? ctx.app.dispatch.capFor(ctx.cap ?? ctx.app.dispatch.groupsOf(ctx.agent), target) : null)
      // A «Preguntar» rule of hers on tasks holds for this way of scheduling too (also in automatic mode): then it
      // is judged as the task it is, which asks; otherwise as the terminal it runs.
      const asTask = ctx.app.policy.evaluate(ctx.agent.id, { tool: 'task_schedule', category: 'tasks', tier: 1, title, details: {} }, false, [], [])
      return { tool: 'task_schedule', category: asTask.effect === 'ask' && asTask.rule ? 'tasks' : 'shell', tier: 2, title, details: { ...details, Comando: schedule.command, Red: say('macTools.redInternet') } }
    }
    return { tool: 'task_schedule', category: 'tasks', tier: ctx.tainted || (a.agent && ctx.app.agents.findByName(a.agent)?.id !== ctx.agent.id) ? 2 : 1, title, details }
  },
  async run(a, ctx) {
    const target = a.agent ? ctx.app.agents.findByName(a.agent) : ctx.agent
    if (!target) throw new ToolError(`No existe el agente ${a.agent}`)
    const other = target.id !== ctx.agent.id
    if (other) {
      const route = ctx.app.broker.route(ctx.agent, target, 'task', bankCarried(ctx.app.db, ctx.conversationId))
      if (!route.ok) throw new ToolError(route.reason)
      if (ctx.task?.chain.includes(target.id)) throw new ToolError('Ese agente ya está en la cadena de este encargo')
    }
    // cap(target) = cap(who schedules) ∩ groups(target): «Compras» cannot have «Manos» use the Terminal later.
    const cap = other || ctx.cap ? ctx.app.dispatch.capFor(ctx.cap ?? ctx.app.dispatch.groupsOf(ctx.agent), target) : null
    const schedule = parseSchedule(a)
    // A watch: asked by her, and its look is taken now, twice. What it shows today is not news; a command that does
    // not work, prints too much, or prints something else each time is put right here, not found out days later
    // (what it says is content from outside: answered as that, never as an error of Faro's own). Something that
    // arrives between the two looks is not a command that changes by itself: a third look tells them apart.
    let seen: string[] | undefined
    if (schedule.type === 'watch') {
      herWatch(ctx, target, cap)
      const tooMany = (n: number) => `el comando imprime ${n} líneas y una vigilancia admite ${WATCH_LINES} como mucho al ponerla: acótalo (un límite, un filtro).`
      const no = (why: string, said?: string): ToolResult => ({ content: `No programé nada: ${why} Pruébalo antes con shell_run, corrígelo y vuelve a programarla.${said ? `\n\nLo que dijo el comando:\n${said}` : ''}`, outcome: 'blocked', effect: 'none', tainted: true })
      const first = await looker.look(ctx.app, target.id, schedule.command, ctx.signal)
      if (!first.ok) return no(`el comando de la vigilancia no funcionó (${first.error}).`, first.said)
      const lines = linesOf(first.out)
      if (lines.length > WATCH_LINES) return no(tooMany(lines.length))
      const same = (a: string[], b: string[]) => a.length === b.length && a.every((l) => b.includes(l))
      let before = lines
      let settled: string[] | undefined
      for (let look = 2; look <= 3 && !settled; look++) {
        const again = await looker.look(ctx.app, target.id, schedule.command, ctx.signal)
        if (!again.ok) return no(`el comando de la vigilancia falló a la ${look === 2 ? 'segunda' : 'tercera'} (${again.error}).`, again.said)
        const now = linesOf(again.out)
        if (same(before, now)) settled = now
        before = now
      }
      if (!settled) return no('el comando no imprime lo mismo dos veces seguidas (lleva algo que cambia solo: una hora, «hace 5 min»), y así despertaría en cada mirada. Quita esa parte de lo que imprime.')
      if (settled.length > WATCH_LINES) return no(tooMany(settled.length))
      seen = freshLines(null, settled).seen
    }
    // A clean foreground instruction has a durable identity. This is provenance, not a language-based claim
    // that every schedule the model proposes was explicitly requested. Autonomous/tainted turns keep the
    // conservative follow-up guard; an independent human turn must not replace her earlier reminder merely
    // because its title shares words and its time is within fifteen minutes.
    const human = ctx.humanMessageId && !ctx.tainted && !ctx.background && !ctx.pass && !ctx.task && !ctx.incognito && ctx.depth === 0 && !ctx.app.conversations.get(ctx.conversationId).tainted
      ? currentHumanInstruction(ctx)
      : undefined
    // A one-off follow-up of her chat runs in that chat unless told otherwise: its result lands where it was promised,
    // and the chat she talks to knows it was done (a routine that repeats would fill the chat: its own conversation).
    const inChat = ctx.depth === 0 && conversationKind(ctx) === 'chat'
    const here = (a.en_esta_conversacion ?? (schedule.type === 'once' && inChat)) === true && !other && !ctx.task && !fromIncognito(ctx)
    // Keep only a content hash and task ID on the owning message. A rename during retry does not create another
    // task; two times/content items in one request can coexist. Deleting that message also deletes its receipts.
    const receiptKey = sha256(JSON.stringify({ agentId: target.id, schedule, instructions: a.instructions.trim(), here }))
    const receipts = (human?.meta?.taskScheduleReceipts ?? {}) as Record<string, string>
    if (human && receipts[receiptKey]) {
      const existing = ctx.app.tasks.list(target.id).find((t) => t.id === receipts[receiptKey])
      if (!existing) throw new ToolError('Ese aviso de esta misma petición ya fue retirado. No lo volví a crear; una petición nueva puede programarlo otra vez.')
      const state = existing.lastRunAt ? 'Ya se ejecutó.' : !existing.enabled ? 'Sigue pausado. No lo reactivé y no se ejecutará mientras esté pausado.' : readBack(existing.schedule, existing.title, willNotify(existing), ctx.app.db)
      return { content: `Esta misma petición ya programó «${existing.title}», id ${existing.id}. No creé otro aviso ni sustituí ninguno. ${state}` }
    }
    // One autonomous follow-up per thing and moment. Human requests are deduplicated by their own receipt,
    // never by fuzzy similarity with a different instruction.
    if (!human && schedule.type === 'once') {
      const clash = followUpClash(ctx.app, { agentId: target.id, at: new Date(schedule.at), text: a.title })
      if (clash) throw new ToolError(`Ya tienes ${clash} para ese momento: un solo seguimiento por cosa. Conservé el existente. Este conflicto no autoriza a cancelar ni sustituir otro aviso; sigue con lo que no dependa de duplicarlo.`)
    }
    const reminder = a.recordatorio === true
    // Set in a turn of hers (her chat, her answer to a card) or by a specialist on her direct delegated request, also
    // when it had read outside content: hers. Anywhere else (a routine's run, a pass, unattended delegated work) it is
    // Faro's own: its notices never pass as her alarms (basics.ts isHers).
    const own = !((ctx.depth === 0 && !ctx.background && !ctx.pass && !ctx.task && !ctx.alone && inChat) || (!!ctx.task && !delegatedUnattended(ctx)))
    // By default a routine speaks only when something really changed; a reminder she asked for does ring.
    const instructions = a.instructions.includes(MATERIAL_CHANGE) ? a.instructions : `${a.instructions.trimEnd()}\n\n${MATERIAL_CHANGE}`
    // A follow-up of its own work in her chat runs in that chat, with its history, and answers her there.
    const task = ctx.app.db.tx(() => {
      const task = ctx.app.tasks.create({ agentId: target.id, title: a.title, instructions, schedule, reminder, ...(seen ? { watch: { seen } } : {}), createdBy: human ? 'user' : 'agent', own, tainted: ctx.tainted, incognito: fromIncognito(ctx), bank: bankCarried(ctx.app.db, ctx.conversationId), cap, ...(here ? { conversationId: ctx.conversationId } : {}) })
      if (human) {
        const current = currentHumanInstruction(ctx)
        ctx.app.conversations.updateMessage(human.id, { meta: { ...current.meta, taskScheduleReceipts: { ...receipts, [receiptKey]: task.id } } })
      }
      return task
    })
    ctx.app.activity.add(ctx.agent.id, 'task', say('core.programoTitle', { title: task.title }), { taskId: task.id })
    const looks = seen ? ` Ahora mismo el comando muestra ${seen.length} ${seen.length === 1 ? 'línea' : 'líneas'}: eso ya está visto, y te despierto cuando salga otra.` : ''
    return { content: `Listo: "${task.title}" (${describeSchedule(schedule)}), id ${task.id}.${looks} Díselo en una línea, así: «${readBack(schedule, task.title, reminder, ctx.app.db, here)}»` }
  },
})

const taskList = defineTool<{ hechas?: boolean }>({
  name: 'task_list',
  group: 'tasks',
  description: 'Las tareas programadas y sugeridas, con su estado: en marcha, hecha (con su resultado) o cuándo toca.',
  parameters: obj({ hechas: bool('Incluir también las tareas de una sola vez que ya se hicieron (con su resultado)') }),
  describe: () => ({ tool: 'task_list', category: 'tasks', tier: 0, title: say('core.verTareasProgramadas'), details: {} }),
  async run(a, ctx) {
    // Completed one-offs stay on record, but are only read and parsed when requested.
    const tasks = a.hechas === true ? ctx.app.tasks.list() : ctx.app.tasks.live()
    if (!tasks.length) return { content: 'No hay tareas programadas.' }
    const agents = new Map(ctx.app.agents.list().map((x) => [x.id, x.name]))
    // One that carries her bank data is told only to an agent with that access, and the run that reads it carries it.
    const told = tasks.filter((t) => mayReceiveBank(ctx.app, ctx.agent.id, routineBank(ctx.app, t)))
    return {
      content: tasks
        .map((t) => {
          const open = told.includes(t)
          return `[${t.id}] ${t.enabled ? '●' : '○'} ${open ? t.title : `(${BANK_NOT_YOURS})`} — ${describeSchedule(t.schedule)} — ${agents.get(t.agentId) ?? '?'}${t.createdBy === 'suggested' ? ' (sugerida, inactiva)' : ''} — ${taskState(ctx.app, t, open)}`
        })
        .join('\n'),
      bank: Math.max(0, ...told.map((t) => routineBank(ctx.app, t))),
    }
  },
})

/** The iPhone's stand-in for the reminder whose run this is: the notice it sends takes its place. */
function standInOf(ctx: ToolContext): string | undefined {
  const routine = ctx.app.runtime?.routineIn?.(ctx.conversationId)
  return routine ? reminderStandIn(ctx.app, routine) : undefined
}

/** The kind of the conversation a tool runs in (a chat of hers, a task's own…), if it still exists. */
function conversationKind(ctx: ToolContext): string | undefined {
  try {
    return ctx.app.conversations.get(ctx.conversationId).kind
  } catch {
    return undefined
  }
}

/** A moment as she reads it: «11 nov, 20:16». */
const moment = (iso: string | number) => new Date(iso).toLocaleString(language().locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const oneLine = (text: string | null, max: number) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/** What a routine carries of her bank data: what it was scheduled with, and what its runs read (services/bank-context.ts). */
const routineBank = (app: ToolContext['app'], t: Task) => Math.max(t.bank, bankCarried(app.db, t.conversationId))

/**
 * Where a task stands, for the agent that lists it: under way now, done (with what it answered), or when it is next.
 * `open`: whether that agent may read what it says (its result and what it looks with), or only when it ran.
 */
function taskState(app: ToolContext['app'], t: Task, open = true): string {
  const began = app.runningSince?.(t.id)
  if (began !== undefined || app.runtime?.scheduledIn(t.id)) {
    return `EN MARCHA${began === undefined ? '' : ` desde las ${new Date(began).toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })}`}: no está hecha todavía ni hay que hacerla aparte`
  }
  const last = t.lastRunAt ? `${t.schedule.type === 'once' ? 'hecha' : 'última vez'} el ${moment(t.lastRunAt)}${open ? `: ${oneLine(t.lastResult, 300) || 'sin resultado'}` : ''}` : ''
  // A watch has no «next time»: what it looks with, and why it cannot look if it cannot.
  if (t.schedule.type === 'watch') return [last, open ? `mira con: ${oneLine(t.schedule.command, 300)}` : '', open && t.watch?.failures ? `no consigue mirar (${t.watch.error ?? 'falló'})` : ''].filter(Boolean).join(' — ')
  const next = t.nextRunAt && t.enabled ? `próxima: ${moment(t.nextRunAt)}` : ''
  return [last, next].filter(Boolean).join(' — ') || (t.enabled ? 'sin fecha' : 'inactiva')
}

const taskCancel = defineTool<{ id: string; detener?: boolean }>({
  name: 'task_cancel',
  group: 'tasks',
  description: 'Borra una tarea programada cuando tu persona lo pide o retiras un seguimiento tuyo que ya no hace falta. Un error al programar otro aviso no autoriza a borrar el anterior.',
  parameters: obj({ id: str('id de la tarea (tsk_…)'), detener: bool('Pararla aunque esté en marcha (solo si tu persona lo pide)') }, ['id']),
  describe: (a, ctx) => ({ tool: 'task_cancel', category: 'tasks', tier: ctx.tainted ? 2 : 1, title: say('core.cancelarTasktitle', { taskTitle: taskTitle(ctx, a.id) }), details: {} }),
  async run(a, ctx) {
    const t = ctx.app.tasks.get(a.id)
    // An agent cancels its own tasks; another agent's only through the main one (the person asks Faro to), so a
    // specialist cannot delete the morning brief or a colleague's routine.
    if (t.agentId !== ctx.agent.id && ctx.agent.role !== 'main') {
      const owner = ctx.app.agents.list().find((x) => x.id === t.agentId)?.name ?? 'otro agente'
      throw new ToolError(`«${t.title}» es una tarea de ${owner}, no tuya: no la cancelé. Si tu persona quiere quitarla, que se lo pida a ${owner} o al agente principal.`)
    }
    // Under way in another conversation right now: dropping it would cut it half-way, and whoever cancels it to do it
    // «bien» does it twice (a reported case). It ends by itself; stopping it is said in so many words.
    const began = ctx.app.runningSince?.(a.id)
    const where = ctx.app.runtime?.scheduledIn(a.id)
    if (where?.working && where.conversationId !== ctx.conversationId && a.detener !== true) {
      const since = began === undefined ? '' : ` (desde las ${new Date(began).toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })})`
      throw new ToolError(`«${t.title}» está en marcha ahora mismo${since}: no la cancelé ni hay que hacerla aparte. Al terminar deja su resultado (task_list con hechas: true). Solo si tu persona pidió pararla, repite con detener: true.`)
    }
    ctx.app.tasks.delete(a.id)
    // As when she removes it on screen: a run of it that is working right now stops, and the ones waiting leave.
    const stopped = ctx.app.runtime?.dropScheduled(a.id, ctx.conversationId)
    if (stopped) return { content: `Parada a medias: ${t.title}. Estaba en marcha: comprueba qué llegó a hacer antes de repetir nada.` }
    // A one-off that already ran: nothing was cancelled, and what it did stays done.
    if (t.schedule.type === 'once' && t.lastRunAt) {
      // What it answered carries what its run read of her bank data: told only to an agent with that access.
      const bank = routineBank(ctx.app, t)
      if (!mayReceiveBank(ctx.app, ctx.agent.id, bank)) return { content: `${a.id} ya se había hecho el ${moment(t.lastRunAt)} (${BANK_NOT_YOURS}). La quité de la lista; no hay nada que repetir.` }
      return { content: `«${t.title}» ya se había hecho el ${moment(t.lastRunAt)}: ${oneLine(t.lastResult, 300) || 'sin resultado'}. La quité de la lista; no hay nada que repetir.`, bank }
    }
    return { content: `Cancelada: ${t.title}` }
  },
})

type BriefArgs = {
  headline: string
  agenda?: { time: string; title: string; where?: string }[]
  needs_you?: string[]
  proposals?: { question: string; action: string }[]
  weather?: string
}

const briefPublish = defineTool<BriefArgs>({
  name: 'brief_publish',
  group: 'tasks',
  description:
    'Publica el resumen de la mañana en la Bitácora de tu persona, antes de avisar con notify_user. En segunda persona, cálido y breve; no inventes nada.',
  parameters: obj(
    {
      headline: str('Lo más importante del día en una frase, máx. 120 caracteres'),
      agenda: {
        type: 'array',
        description: 'Citas y pendientes de hoy, en orden',
        items: obj({ time: str('HH:MM (24 h), o "Todo el día"'), title: str('Qué'), where: str('Dónde') }, ['time', 'title']),
      },
      needs_you: { type: 'array', items: { type: 'string' }, description: 'Hasta 3 cosas que necesitan una respuesta o decisión suya' },
      proposals: {
        type: 'array',
        description: 'Hasta 2 cosas útiles que puedes hacer por ella hoy',
        items: obj({ question: str('Máx. 90 caracteres ("¿Te recuerdo salir 20 min antes del dentista?")'), action: str('Qué harás si dice que sí, con todo el contexto') }, ['question', 'action']),
      },
      weather: str('El tiempo de hoy en una línea'),
    },
    ['headline'],
  ),
  describe: (a) => ({ tool: 'brief_publish', category: 'tasks', tier: 0, title: say('core.publicarElResumenDelDia', { headline: a.headline }), details: {} }),
  async run(a, ctx) {
    // Who published it and whether untrusted content was read come from the run, never from the model's arguments.
    const brief = new Briefs(ctx.app.db).publish({ ...a, agentId: ctx.agent.id, conversationId: ctx.conversationId, tainted: ctx.tainted })
    return { content: `Publicado en su Bitácora (${brief.id}). Ahora avisa con un solo notify_user de una línea, p. ej. «Tu día: 3 citas, lluvia a las 17 h, 1 cosa te necesita».` }
  },
})

const notifyUser = defineTool<{ title: string; body: string; nivel?: string; por_que_ahora?: string; asunto?: string; hecho?: string; vigente_hasta?: string; urgency?: 'low' | 'normal' | 'high' }>({
  name: 'notify_user',
  group: 'notify',
  description:
    'Cuéntale algo a tu persona en la Mac y el iPhone, solo si con eso puede revisar, usar, decidir o desbloquear algo. ' +
    'nivel: silencio (queda en la Bitácora, sin avisar) · resumen (por defecto: a su bandeja sin sonar y al próximo resumen) · ahora (suena ya: tú juzgas si merece interrumpirla; en sus horas tranquilas solo suena lo que ella pidió). ' +
    'Un aviso informa: para que decida algo, ask_person. Para algo ya contado, repite su hecho: Faro no lo duplica aunque cambies las palabras; un cambio real lleva uno nuevo.',
  parameters: obj(
    {
      title: str('Que se entienda solo, máx. 60 caracteres'),
      body: str('Una o dos frases, lo importante primero'),
      nivel: str('Por defecto resumen', { enum: NIVELES.filter((n) => n !== 'preguntar') }),
      por_que_ahora: str('Con ahora: por qué no puede esperar, en tus palabras (se guarda con el aviso)'),
      asunto: str('Clave estable del asunto ("alerta-google"): reemplaza al aviso anterior sin leer, o va a la tarjeta de su pregunta abierta'),
      hecho: str('Id estable del hecho, no una frase ("cita:evt_123:cambio-hora")'),
      vigente_hasta: str('Si tiene plazo: hasta cuándo sirve (ISO 8601 con zona); después, si seguía retenido, ya no suena'),
      urgency: str('Obsoleto: usa nivel', { enum: ['low', 'normal', 'high'] }),
    },
    ['title', 'body'],
  ),
  describe: (a) => ({ tool: 'notify_user', category: 'notify', tier: 0, title: say('core.avisarTitle', { title: a.title }), details: {} }),
  async run(args, ctx) {
    // What is kept and shown is short: everything below works on that, whatever the length of what the model sent.
    const a = { ...args, title: String(args.title ?? '').slice(0, 200), body: String(args.body ?? '').slice(0, 1000), ...(typeof args.por_que_ahora === 'string' ? { por_que_ahora: args.por_que_ahora.slice(0, 300) } : {}), ...(typeof args.asunto === 'string' ? { asunto: args.asunto.slice(0, 200) } : {}) }
    // Notifications show on the lock screen of the Mac and the iPhone (and its reason, with it): never a card, a password or a code.
    const secret = detectSecret(`${a.title}\n${a.body}\n${a.por_que_ahora ?? ''}`)
    if (secret) throw new ToolError(`El aviso lleva ${secret}; no lo envío. Avisa sin ese dato.`)
    if (a.nivel === 'preguntar') throw new ToolError('Para preguntar usa ask_person, con 2–4 opciones.')
    // She asked for it (her chat, a reminder, routine or «avísame si…» of hers): decided from where this turn runs.
    const hers = herTurn(ctx)
    // A notice that asks her something leaves her without buttons: a decision is a question with options. Her own
    // reminder, running by itself, may ask («¿Tomaste la pastilla?»).
    if (!(hers && !ctx.task && (ctx.background || ctx.alone)) && /\?/.test(`${a.title}\n${a.body}`.replace(/https?:\/\/\S+/g, ''))) {
      throw new ToolError('Eso es una pregunta: para que decida, usa ask_person con 2–4 opciones (y lo que harás con cada una). Si solo quieres informarle, escríbelo sin pregunta.')
    }
    const briefs = new Briefs(ctx.app.db)
    // The morning brief at waking up: its line goes out with what waited all night, in one notice. A line that
    // contradicts what waited («sin correos importantes» above a security alert) comes back to be fixed, once.
    const captured = captureNotice(ctx.app.db, ctx.conversationId, a.title, a.body, undefined, ctx.tainted)
    if (captured.refused) throw new ToolError(captured.refused)
    if (captured.captured) {
      briefs.claimNotice(ctx.conversationId)
      return { content: 'Hecho: se lo envío en un solo aviso junto con lo que esperó la noche (Faro pone primero lo que más pesa, con sus botones).' }
    }
    // The morning brief's own notice (fixed time) is hers: it rings and spends nothing.
    if (briefs.claimNotice(ctx.conversationId)) {
      ctx.app.notifications.send({ agentId: ctx.agent.id, title: a.title, body: a.body, urgency: 'normal', conversationId: ctx.conversationId, kind: 'brief', tainted: ctx.tainted })
      return { content: 'Notificación enviada.' }
    }
    // An id of the fact, never of the words: the same fact told twice (two retries, two passes) keeps one notice.
    // The server never invents it from the text: without `hecho` the behaviour is unchanged (docs §4).
    const hecho = a.hecho === undefined ? undefined : String(a.hecho).trim()
    if (a.hecho !== undefined && (!hecho || hecho.length > 120 || !/^[a-z0-9:_-]+$/i.test(hecho))) {
      throw new ToolError('hecho: hasta 120 caracteres de letras, números, «:», «_» o «-», un id estable del hecho (no una frase).')
    }
    const origin = originOf(ctx)
    // What rang today on Faro's own initiative, before this one: told to the agent after it chose «ahora».
    const prior = ctx.app.notifications.rangToday()
    const r = deliverNotice(ctx.app, {
      agentId: ctx.agent.id,
      conversationId: ctx.conversationId,
      title: a.title,
      body: a.body,
      nivel: a.nivel,
      porQueAhora: a.por_que_ahora,
      urgency: a.urgency,
      asunto: a.asunto,
      fact: hecho ? `fact:${ctx.agent.id}:${hecho}` : undefined,
      origin,
      tainted: ctx.tainted,
      hers,
      until: a.vigente_hasta,
      standIn: standInOf(ctx),
    })
    const weight = a.por_que_ahora === 'seguridad' || a.por_que_ahora === 'dinero' ? a.por_que_ahora : weightOf(a.asunto, a.title, a.body)
    // A sign-in or a charge may have been Faro itself: what its own records say it did on those sites, beside the notice.
    const told = (content: string) => {
      const mine = weight ? ownActivity(ctx.app.db, `${a.title}\n${a.body}`, { agentId: ctx.agent.id }).line : ''
      return { content: mine ? `${content} ${mine}` : content }
    }
    if (r.mergedInto) {
      return told(`Hay una pregunta abierta sobre esto (${r.mergedInto}): añadí la novedad a su tarjeta${r.rang ? ' y la hice sonar' : ''}. Espera su respuesta; si ya no tiene sentido, retírala con ask_resolve y pregunta de nuevo.`)
    }
    // The same «hecho» went out before: nothing was sent now, and the agent is told when it was and how to send a new one.
    if (r.repeatedOf) return { content: `Ese hecho ya se avisó el ${r.repeatedOf.slice(0, 10)}: no se repite. Si es un aviso nuevo, usa otro id en «hecho».` }
    const replaced = r.replaced.length ? ` Reemplaza ${r.replaced.length === 1 ? 'al aviso anterior' : `a ${r.replaced.length} avisos anteriores`} de este asunto.` : ''
    if (r.nivel === 'silencio') return told('Anotado en la Bitácora, sin avisarle.')
    const perDay = ctx.app.notifications.budget()
    // Faro's own initiative: how many rang today and when, so the agent judges the next one itself.
    if (r.nivel === 'ahora') return told(`Aviso enviado.${hers ? '' : ` ${ringFacts(prior, perDay, true)}`}${replaced}`)
    // At night a security or money notice waits for her waking up as the agent wrote it: if she has something to
    // decide, the agent asks with its own question and options (the same subject replaces the notice).
    const quietNow = r.held === QUIET_HELD || (origin !== 'chat' && isQuiet(rhythm(ctx.app.db).quiet, new Date()))
    const night =
      quietNow && weight
        ? ` Son sus horas tranquilas: lo verá al despertar. Si tiene que decidir algo, pregúntale con ask_person, nivel resumen, el mismo asunto y tus opciones. Solo si de verdad no puede esperar a que despierte (contraseña cambiada, verificación quitada, dinero movido, cuenta tomada), ask_person con urgente_de_noche.`
        : ''
    // Held by what protects her: her quiet hours, or (a turn that read outside content) the hour and her day's count. What
    // she asked for is held only by the day's count, which each of her tasks has of its own.
    const why =
      r.held === QUIET_HELD
        ? ' De noche solo suena lo que ella pidió.'
        : hers && r.held === BUDGET_HELD
          ? ` Este turno leyó contenido de fuera: de cada tarea suya suenan como mucho los que ella eligió al día (${taskDayCap(ctx.app.db)}). Irá en su próximo resumen.`
          : r.held === HOUR_HELD || r.held === BUDGET_HELD
            ? ` Este turno leyó contenido de fuera: así suena uno por hora como mucho, y no más de los que ella eligió al día.${hers ? '' : ` ${ringFacts(prior, perDay, false)}`} Sonará solo en cuanto se pueda: no lo repitas.`
            : ''
    return told(`Guardado en su bandeja sin sonar; irá en su próximo resumen${r.held ? ` (no sonó: ${r.held})` : ''}.${why}${night}${replaced}`)
  },
})

export const coreTools = [memoryRemember, memorySearch, memoryAbout, memoryUpdate, agentNote, taskSchedule, taskList, taskCancel, briefPublish, notifyUser, askPerson, askResolve, planCheckTool]
