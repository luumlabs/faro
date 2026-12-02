import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import { bus } from '../bus.ts'
import type { Action } from '../gate/policy.ts'
import { BANK_NOT_HERE, bankCarried } from '../services/bank-context.ts'
import { isBackgroundConversation } from '../services/vigia.ts'
import { bool, defineTool, obj, str, ToolError, type Tool, type ToolContext, type ToolResult } from '../tools/types.ts'
import { log, parseJson, sha256 } from '../util.ts'
import { withoutAuthenticationAnswers } from '../memory/authentication.ts'
import { BATCH_MAX } from './format.ts'
import { scanInjection } from './guard.ts'
import { applyOperations, type SkillOp } from './manage.ts'
import type { Skill } from './store.ts'
import { incognitoInWindow, maxSeq } from './marks.ts'
import { foregroundReads } from './reads.ts'
import { parseMergeNote } from './package.ts'
import { mayLoad, mayLoadVersion, versionRefusal } from './access.ts'
export { mayLoad } from './access.ts'
import { say } from '../i18n/index.ts'

/*
 * The agent's three skill tools, with Hermes Agent's names and shapes (skills_list, skill_view, skill_manage;
 * tools/skills_tool.py and tools/skill_manager_tool.py, MIT, © 2025 Nous Research) and Spanish descriptions. Group
 * `memory`, category `memory`, tier 0 in every case: they never ask, never escalate after untrusted content, and refuse
 * with a ToolError where they must not act. Their order is part of the cached prefix (tools/registry.ts STATIC, right
 * after coreTools).
 */

/** What skill_manage is, for the gate and for background work: her rules on `memory` or `*` apply. */
export const SKILL_MANAGE_ACTION: Action = {
  tool: 'skill_manage',
  category: 'memory',
  tier: 0,
  get title() {
    return say('skillTools.ordenarSusHabilidades')
  },
  details: {},
}

const SENSITIVE_REFUSAL = 'Esta habilidad trata un tema delicado que aquí no puedes usar: sigue sin ella.'
const BANK_REFUSAL = 'Esta habilidad lleva datos del banco, que esta conversación no tiene: aquí no se lee ni se cambia.'

/** The conversation, or nothing (a hand-made context in a test, a conversation deleted meanwhile). */
function conversationOf(app: App, conversationId: string | null) {
  if (!conversationId) return undefined
  try {
    return app.conversations.get(conversationId)
  } catch {
    return undefined
  }
}

/** A run that may know sensitive things: a chat that read nothing untrusted. */
function cleanRun(ctx: ToolContext): boolean {
  const conversation = conversationOf(ctx.app, ctx.conversationId)
  return conversation?.kind === 'chat' && !ctx.tainted && !ctx.readOutside && !conversation.tainted
}

function incognitoRun(ctx: ToolContext): boolean {
  return !!ctx.incognito || !!conversationOf(ctx.app, ctx.conversationId)?.incognito
}

/** Incognito now, or something carried from incognito still in what the model sees (an earlier turn's note or task). */
function incognitoReach(ctx: ToolContext): boolean {
  if (incognitoRun(ctx)) return true
  const conversation = conversationOf(ctx.app, ctx.conversationId)
  return !!conversation && incognitoInWindow(ctx.app, conversation)
}

/**
 * skills_list's text: live skills, never archived ones. `bank`: what the conversation carries of her bank data; a
 * skill written where more was read is listed by its name only (services/bank-context.ts).
 */
export function listText(app: App, agent: Agent, category?: string, state: 'live' | 'archived' | 'all' = 'live', query?: string, bank = 0): string {
  const store = app.skills.store
  const rows = [...(state !== 'archived' ? store.list(agent.id, 'live', category?.trim() || undefined) : []), ...(state !== 'live' ? store.list(agent.id, 'archived', category?.trim() || undefined) : [])]
  const needle = query?.trim().toLocaleLowerCase()
  const told = (s: Skill) => s.bank <= bank
  const found = needle ? rows.filter(s => `${s.name} ${told(s) ? s.description : ''}`.toLocaleLowerCase().includes(needle)) : rows
  if (!found.length) return state === 'live' && !needle ? 'Aún no tienes habilidades.' : 'No hay habilidades que coincidan con esa consulta.'
  return `${found.map(s => `- ${s.name}: ${told(s) ? withoutAuthenticationAnswers(s.description) : `(${BANK_NOT_HERE})`}${s.pinned ? ' [fijada]' : ''}${s.state === 'archived' ? ` [archivada${s.absorbedInto ? `; integrada en ${s.absorbedInto}` : ''}]` : ''}`).join('\n')}\n(${found.length} habilidades. skill_view(name) carga una; archived=true lee una archivada, history=true muestra sus cambios. skill_manage restore la recupera.)`
}

export interface ViewInput {
  app: App
  agent: Agent
  conversationId: string | null
  name: string
  filePath?: string
  /** turn: in a conversation (counters, «ya cargada»); loop: inside the review or the curator. */
  mode: 'turn' | 'loop'
  /** May load a sensitive skill here (mayKnowSensitive's `clean`). */
  clean: boolean
  /** loop: where this read is marked, for «leer antes de escribir». */
  readMarks?: Map<string, string>
  /** turn: nothing is counted (incognito, a vigía pass). */
  uncounted?: boolean
  /** turn: the run loading it (one use per run). */
  runId?: string | null
  archived?: boolean
  history?: boolean
  eventId?: string
  onRead?: (read: NonNullable<ToolResult['skillRead']>) => void
  /** What of her bank data the text it returns carries (services/bank-context.ts). */
  onBank?: (bank: number) => void
}

/**
 * skill_view's text. Inside the copy it always returns the whole text and leaves a read mark, never «ya cargada»
 * (Hermes #95976), and nothing is counted (#144101: the curator's reads would keep every skill alive).
 */
export function viewSkill(v: ViewInput): string {
  const { app, agent } = v
  const name = String(v.name ?? '').trim()
  const store = app.skills.store
  let skill = v.archived ? store.list(agent.id, 'archived').filter(s => s.name === name).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] : store.live(agent.id, name)
  if (!skill && (v.history || v.eventId)) skill = store.named(agent.id, name)
  let path = v.filePath?.trim() || undefined
  let forwarded = false
  let legacyFile = false
  const visited = new Set<string>()
  // Routines and older conversation references keep working after a package is consolidated, including its files.
  if (!skill && !v.archived && !v.history) {
    let source = store.named(agent.id, name)
    while (source?.state === 'archived' && source.absorbedInto && !visited.has(source.id)) {
      if (!mayLoad(app, agent, source, v.clean)) return SENSITIVE_REFUSAL
      visited.add(source.id)
      const merge = store.events(source.id).findLast(e => e.action === 'merge')
      if (path) {
        const mapped = merge && parseMergeNote(merge.note).files?.[path]
        // Older merges predate package transfer. Their original file is still recoverable in the archive; do not
        // accidentally substitute an unrelated file of the same name from the umbrella.
        if (!mapped && store.file(source.id, path) !== undefined) { skill = source; legacyFile = true; break }
        path = mapped || path
      }
      source = store.named(agent.id, source.absorbedInto)
      if (source?.state !== 'archived') skill = source
    }
    forwarded = !!skill && !legacyFile
  }
  if (!skill) return `No tienes ninguna habilidad «${name}».`
  if (!mayLoad(app, agent, skill, v.clean)) return SENSITIVE_REFUSAL
  // Inside the review or the curator what is read is written back from a conversation that carries no more of her bank
  // data, so a skill written where more was read stays out; in a turn, reading it marks the chat.
  if (v.mode === 'loop' && skill.bank > bankCarried(app.db, v.conversationId)) return BANK_REFUSAL
  v.onBank?.(skill.bank)
  if (v.history || v.eventId) {
    const events = store.events(skill.id)
    if (!v.eventId) return events.length ? events.map(e => `${e.id} · ${e.createdAt} · ${e.actor} · ${e.action}`).join('\n') + '\nLee before/after con skill_view(name, history=true, event_id); deshaz un cambio con skill_manage undo(name, event_id).' : 'Esta habilidad aún no tiene cambios registrados.'
    const event = events.find(e => e.id === v.eventId)
    if (!event) return 'Ese cambio no pertenece al historial de esta habilidad o ya no está conservado.'
    const versions = [event.before, event.after].filter(x => x !== null)
    if (versions.some(version => !mayLoadVersion(app, agent, skill.agentId, version, v.clean))) return versionRefusal()
    const safeVersion = (version: typeof event.before) => version && ({ ...version, content: withoutAuthenticationAnswers(version.content), files: Object.fromEntries(Object.entries(version.files).map(([path, text]) => [path, withoutAuthenticationAnswers(text)])) })
    return JSON.stringify({ event_id: event.id, action: event.action, before: safeVersion(event.before), after: safeVersion(event.after) })
  }
  let text: string
  let read: string
  if (path) {
    const file = app.skills.store.file(skill.id, path)
    if (file === undefined) return `No existe ${path} en «${skill.name}».`
    read = file
    text = `<archivo habilidad="${skill.name}" path="${path}">\n${withoutAuthenticationAnswers(file)}\n</archivo>`
  } else {
    read = skill.content
    const files = app.skills.store.files(skill.id).map((f) => f.path)
    text = `<habilidad name="${skill.name}">\n${withoutAuthenticationAnswers(skill.content).trim()}\n</habilidad>${files.length ? `\nArchivos de apoyo: ${files.join(', ')}. Léelos con skill_view(name, file_path).` : ''}`
  }
  // Checked when it was written; a pattern here is only logged, by ids (Hermes tools/skills_tool.py L596-611).
  const pattern = scanInjection(read)
  if (pattern) log.warn(`skill ${skill.id} loaded with pattern ${pattern}`)
  if (forwarded) text += `\n«${name}» se integró en «${skill.name}»: usa ese nombre para mejorarla.`
  if (legacyFile) text += '\nEste archivo procede del paquete original archivado: la fusión antigua no trasladó sus archivos. Puedes incorporarlo a la habilidad activa.'
  if (v.mode === 'loop') {
    v.readMarks?.set(`${skill.id}|${path ?? 'SKILL.md'}`, sha256(read))
    return text
  }
  const readHash = sha256(read.trim())
  v.onRead?.({ skillId: skill.id, path: path ?? 'SKILL.md', hash: readHash })
  // Successful use and content delivery are separate: an unchanged skill is still being used in this run.
  // Count before the short-result path; private/background reads and supporting files never count.
  if (!v.uncounted && !path && skill.state !== 'archived') {
    const routine = v.conversationId ? app.db.get<{ id: string }>('SELECT id FROM tasks WHERE conversation_id = ? LIMIT 1', v.conversationId)?.id : undefined
    app.skills.store.viewed(skill.id, routine, v.runId)
  }
  // Already loaded, unchanged, in what the model still sees (tools/skills_tool_dedup.py): a short note instead.
  if (v.conversationId) {
    const since = conversationOf(app, v.conversationId)?.summaryUntil ?? 0
    const same = app.db.get<{ meta: string | null }>("SELECT meta FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name = 'skill_view' AND seq > ? AND content = ? ORDER BY seq DESC LIMIT 1", v.conversationId, since, text)
    const original = parseJson<{ skillRead?: ToolResult['skillRead'] }>(same?.meta, {})?.skillRead
    if (same && (original ? original.hash === readHash : withoutAuthenticationAnswers(read) === read)) return `(Ya cargaste «${skill.name}» en esta conversación y no ha cambiado: sigue con lo de arriba.)`
  }
  return text
}

const skillsList = defineTool<{ category?: string; state?: 'live' | 'archived' | 'all'; query?: string }>({
  name: 'skills_list',
  group: 'memory',
  quiet: true,
  description: 'Lista habilidades activas o archivadas; filtra por categoría o texto.',
  parameters: obj({ category: str('Categoría'), state: str('live (por defecto), archived o all', { enum: ['live', 'archived', 'all'] }), query: str('Nombre o descripción') }),
  describe: () => ({ tool: 'skills_list', category: 'memory', tier: 0, title: say('skillTools.mirarSusHabilidades'), details: {} }),
  async run(a, ctx) {
    return { content: listText(ctx.app, ctx.agent, a.category, a.state, a.query, bankCarried(ctx.app.db, ctx.conversationId)) }
  },
})

const skillView = defineTool<{ name: string; file_path?: string; archived?: boolean; history?: boolean; event_id?: string }>({
  name: 'skill_view',
  group: 'memory',
  quiet: true,
  description:
    'Lee una habilidad, archivo, versión archivada o historial.',
  parameters: obj(
    {
      name: str('Como aparece en tu lista'),
      file_path: str('Archivo; sin él, SKILL.md'),
      archived: bool('Lee el paquete original archivado, sin restaurarlo'),
      history: bool('Historial conservado'),
      event_id: str('Versión anterior y posterior del cambio'),
    },
    ['name'],
  ),
  describe: (a, ctx) => {
    const skill = ctx.app.skills.store.live(ctx.agent.id, String(a.name ?? '').trim())
    if (skill && !mayLoad(ctx.app, ctx.agent, skill, cleanRun(ctx))) throw new ToolError(SENSITIVE_REFUSAL)
    return { tool: 'skill_view', category: 'memory', tier: 0, title: say('skillTools.cargarSuHabilidadSlice', { slice: String(a.name ?? '').slice(0, 64) }), details: {} }
  },
  async run(a, ctx) {
    const uncounted = incognitoRun(ctx) || isBackgroundConversation(ctx.app.db, ctx.conversationId)
    let skillRead: ToolResult['skillRead']
    let bank = 0
    const content = viewSkill({ app: ctx.app, agent: ctx.agent, conversationId: ctx.conversationId, name: a.name, filePath: a.file_path, mode: 'turn', clean: cleanRun(ctx), uncounted, runId: ctx.runId, archived: a.archived, history: a.history, eventId: a.event_id, onRead: read => { skillRead = read }, onBank: n => { bank = Math.max(bank, n) } })
    return { content, ...(skillRead ? { skillRead } : {}), ...(bank ? { bank } : {}) }
  },
})

/**
 * Where skill_manage must not act, refused before the gate like refuseInIncognito: incognito (also what came
 * from it, in this turn or still in the window from an earlier one), a vigía pass, and untrusted content in work
 * that has no words of hers. A chat (or a routine she answered) that read something untrusted is not refused: it
 * owes a guarded review instead (deferred), which run() reports as done — learning there is the normal path, not a
 * failure she should see.
 */
function isTainted(ctx: ToolContext): boolean {
  return Boolean(ctx.tainted || ctx.readOutside || conversationOf(ctx.app, ctx.conversationId)?.tainted)
}

function refuseManage(ctx: ToolContext) {
  if (incognitoReach(ctx)) throw new ToolError('Esta conversación es de incógnito: aquí no se guarda nada, tampoco habilidades. No lo guardes ni digas que lo guardaste.')
  if (isBackgroundConversation(ctx.app.db, ctx.conversationId)) throw new ToolError('Las pasadas de vigilancia no cambian habilidades.')
  if (!isTainted(ctx) || deferred(ctx)) return
  ctx.app.skills.count({ 'turn:refused:tainted_task': 1 })
  throw new ToolError('Este trabajo trae contenido de fuera: aquí no se cambian habilidades. Sigue con la tarea.')
}

/** Untrusted content in a conversation with her words: the change waits for the guarded review at the end. */
function deferred(ctx: ToolContext): boolean {
  if (!isTainted(ctx)) return false
  const kind = conversationOf(ctx.app, ctx.conversationId)?.kind
  return kind === 'chat' || kind === 'task'
}

const DEFERRED_TEXT =
  'Anotado para aprenderlo al terminar: esta conversación leyó contenido de fuera, así que Faro guardará el procedimiento con cuidado cuando acabe, a partir de lo que dijo tu persona y de lo que compruebe. Sigue con la tarea; si te pidió aprenderlo, dile que lo tendrás en cuenta.'

/**
 * What skill_manage does in a conversation that read outside content (undefined where it does not apply): what carries
 * content waits for the guarded review at the end, and the model is told so. Pin and unpin carry none, so nothing from
 * outside can be written through them: they are applied at once (the review never pins, it would be lost).
 */
function deferral(ctx: ToolContext, operations: unknown): ToolResult | undefined {
  if (!deferred(ctx)) return undefined
  const asked: { action?: unknown }[] = Array.isArray(operations) ? operations : []
  const now = asked.filter((op) => op?.action === 'pin' || op?.action === 'unpin')
  const later = !asked.length || now.length < asked.length
  let applied = ''
  if (now.length) {
    const r = applyOperations({ app: ctx.app, actor: 'turn', agent: ctx.agent, conversationId: ctx.conversationId, runId: ctx.runId, clean: false }, now)
    ctx.app.skills.count(r.ok ? { 'turn:applied': 1 } : { [`turn:refused:${r.code ?? 'invalid'}`]: 1 })
    applied = r.text
  }
  if (later) {
    // The counter is not reset: the guarded review is owed now.
    ctx.app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', ctx.conversationId)
    ctx.app.skills.count({ 'turn:deferred': 1 })
  } else ctx.app.skills.nudgeReset(ctx.conversationId)
  return { content: [applied, later ? DEFERRED_TEXT : ''].filter(Boolean).join('\n') }
}

// Only failures an editor can repair by rereading, correcting a patch or creating the missing skill/file.
const RECOVERABLE_EDITS = new Set(['no_skill', 'no_file', 'old_string', 'read_first', 'read_mark'])

const skillManage = defineTool<{ operations: SkillOp[] }>({
  name: 'skill_manage',
  group: 'memory',
  quiet: true,
  description:
    'Gestiona procedimientos reutilizables atómicamente: delete archiva, restore recupera, undo revierte event_id, pin/unpin fija o suelta una a petición de tu persona. Lee antes de reescribir y conserva cambios ajenos. ' +
    'Descripción: máx. 60 caracteres, «Cuando <disparador>. <qué hace>.». Lecciones, no diarios: una regla en imperativo + por qué, sin fechas, pedidos ni relatos. ' +
    'Nunca datos de su vida, contactos, contraseñas ni códigos; lo delicado, con sensitive_topic. Sin anunciarlo ni pedir permiso; si te pidió aprenderlo, confírmaselo en una frase.',
  parameters: obj(
    {
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: BATCH_MAX,
        description: 'En orden; create primero. Cada acción usa sólo sus campos.',
        items: obj(
          {
            action: str('Qué hacer', { enum: ['create', 'patch', 'write_file', 'remove_file', 'delete', 'restore', 'undo', 'pin', 'unpin'] }),
            name: str('La habilidad'),
            content: str('create: SKILL.md completo; patch: reemplazo completo (lee antes)'),
            category: str('create: categoría de una palabra'),
            old_string: str('patch: el texto exacto a cambiar'),
            new_string: str('patch: el texto nuevo (vacío borra)'),
            replace_all: bool('patch: todas las apariciones'),
            file_path: str('references/<tema>.md o templates/<nombre>'),
            file_content: str('write_file: texto completo'),
            absorbed_into: str('delete semanal: la paraguas que ya lo contiene'),
            event_id: str('undo: ID de skill_view(history=true)'),
            evidence: {
              type: 'array',
              items: { type: 'string' },
              description: 'En la revisión, obligatorio en create/patch/write_file: su frase literal, obsN o la herramienta usada',
            },
            sensitive_topic: str('Si trata de un tema delicado suyo', { enum: ['salud', 'dinero', 'creencias', 'sexualidad', 'legal', 'familia'] }),
          },
          ['action', 'name'],
        ),
      },
    },
    ['operations'],
  ),
  describe: (_a, ctx) => (refuseManage(ctx), SKILL_MANAGE_ACTION),
  async run(a, ctx) {
    // Context flags describe the original tool call; another turn can change the conversation while embeddings await.
    const current = () => ({ ...ctx, tainted: isTainted(ctx) })
    ctx = current()
    refuseManage(ctx)
    const waits = deferral(ctx, a?.operations)
    if (waits) return waits
    const through = maxSeq(ctx.app.db, ctx.conversationId)
    const warned = ctx.app.skills.vectors.warnedIn(ctx.runId)
    const valid = ctx.app.skills.writeCheckpoint(ctx.agent.id)
    let becamePrivate = false
    const unsubscribe = bus.subscribe((event) => {
      const conversation = event.conversation as { id?: unknown; incognito?: unknown } | undefined
      if (event.type === 'conversation.updated' && conversation?.id === ctx.conversationId && conversation?.incognito === true) becamePrivate = true
    })
    let twins: Awaited<ReturnType<typeof ctx.app.skills.vectors.twins>> | undefined
    try {
      if (!bankCarried(ctx.app.db, ctx.conversationId)) {
        twins = await ctx.app.skills.vectors.twins(ctx.agent, a?.operations, warned).catch(() => undefined)
      }
    } finally {
      unsubscribe()
    }
    if (becamePrivate || ctx.signal.aborted || !valid() || (ctx.conversationId && !conversationOf(ctx.app, ctx.conversationId))) throw new ToolError(say('skillTools.escrituraCaducada'))
    ctx = current()
    refuseManage(ctx)
    const waitsNow = deferral(ctx, a?.operations)
    if (waitsNow) return waitsNow
    const readMarks = foregroundReads(ctx.app, ctx.agent.id, ctx.conversationId, a?.operations)
    const r = applyOperations({ app: ctx.app, actor: 'turn', agent: ctx.agent, conversationId: ctx.conversationId, runId: ctx.runId, clean: cleanRun(ctx), twins, warned, valid, readMarks }, a?.operations)
    ctx.app.skills.nudgeReset(ctx.conversationId, through, !r.ok && RECOVERABLE_EDITS.has(r.code ?? ''))
    ctx.app.skills.count(r.ok ? { 'turn:applied': 1 } : { [`turn:refused:${r.code ?? 'invalid'}`]: 1 })
    return { content: r.text }
  },
})

export const skillTools: Tool[] = [skillsList, skillView, skillManage]
/** The same array. */
export const SKILL_TOOLS = skillTools

/** One of the three skill tools: by identity, so a plugin or MCP tool that says `quiet` is not one. */
export function isSkillTool(tool: Tool): boolean {
  return SKILL_TOOLS.includes(tool)
}
