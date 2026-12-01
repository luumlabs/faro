import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import { bus } from '../bus.ts'
import { containedIn, normalize, quotedFrom, terms } from '../memory/memory.ts'
import { isCategory } from '../memory/sensitive.ts'
import { sha256 } from '../util.ts'
import {
  BATCH_MAX,
  descriptionError,
  FILE_MAX,
  FILES_MAX,
  jaccard,
  lintSkill,
  LIVE_MAX,
  NAME_MAX,
  NAME_RE,
  ownText,
  parseSkill,
  PATH_RE,
  signatureTerms,
  SkillFormatError,
  truncateWords,
  type ParsedSkill,
} from './format.ts'
import { addedLines, checkWrite, topicOf } from './guard.ts'
import type { Observation } from './observe.ts'
import { PatchError, fuzzyReplace } from './patch.ts'
import { mergePackage, mergeNote, parseMergeNote } from './package.ts'
import type { Skill, SkillVersion } from './store.ts'
import { mayLoadVersion, versionScope, versionRefusal } from './access.ts'
import { joinTopics } from './topics.ts'

/*
 * One skill_manage call: a batch of up to 20 operations applied whole or not at all, in one synchronous transaction
 * (Hermes needs file locks and manual undo for the same). The same function serves the agent in a conversation (actor
 * `turn`), the background review (`review`) and the weekly curator (`curator`); what each actor may do differs, and
 * every write passes the guards of guard.ts.
 */

export type WriteActor = 'turn' | 'review' | 'curator'

/**
 * What a review's writes may lean on: her words (with the seq of each message), the tools the agent used,
 * the observations Faro verified (guarded) and, in clean mode, what the tools returned and what the agent wrote.
 */
export interface EvidenceSource {
  her: { seq: number; text: string }[]
  tools: string[]
  observations: Observation[]
  /** Clean mode only: tool results and the agent's own text in this conversation. */
  seen: string[]
}

/** How much one review may add to a skill it did not create: the SKILL.md is read whole every time. */
export const REVIEW_GROWTH_SKILL = 800
export const REVIEW_GROWTH_FILE = 1500

export interface WriteContext {
  app: App
  actor: WriteActor
  agent: Agent
  conversationId: string | null
  runId: string | null
  /** What this run read with skill_view («skillId|SKILL.md» or «skillId|path» → sha256; foreground trims wrappers). */
  readMarks?: Map<string, string>
  /** Guarded review: addresses need her words, the ledger says «con guarda». */
  guarded?: boolean
  /** The writer may write a sensitive line here: a clean chat, in the foreground or in a clean review. */
  clean: boolean
  /** Her words in this conversation (guarded mode). */
  personTexts?: string[]
  /** Background runs: false once «Borrar todo», «Olvidar», a pause or «Despedir» happened since they started. */
  valid?: () => boolean
  /** She taught what this run writes: what it creates or changes is kept out of the curator's archive. */
  taught?: boolean
  /** Review: what each write must cite. Without it, no evidence is asked (turn, curator, older callers). */
  evidence?: EvidenceSource
  /** Review: each target's size before this run first wrote it («skillId|SKILL.md» → characters), for the growth cap. */
  growth?: Map<string, number>
  /** Review: skills this run created (no growth cap on them). */
  createdInRun?: Set<string>
  /** Creates that may mean the same as a live skill (computed before the batch with embeddings): name → the other. */
  twins?: Map<string, { other: string; description: string; score: number }>
  /** Creates already stopped once for meaning in this run: repeating the same create means «it is another class». */
  warned?: Set<string>
}

export interface SkillOp {
  action: 'create' | 'patch' | 'write_file' | 'remove_file' | 'delete' | 'restore' | 'undo' | 'pin' | 'unpin'
  name: string
  content?: string
  category?: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  file_path?: string
  file_content?: string
  absorbed_into?: string
  event_id?: string
  /** Review: what this write rests on: her literal words, obsN, or a tool the agent used. */
  evidence?: string | string[]
  /** The delicate topic of this write, when it has one: salud, dinero, creencias, sexualidad, legal, familia. */
  sensitive_topic?: string
}

export interface ManageResult {
  ok: boolean
  /** What the model reads. */
  text: string
  created: string[]
  patched: string[]
  archived: string[]
  /** Why it was refused, as a stable code for the diagnostics: never the datum. */
  code?: string
}

const ACTIONS = ['create', 'patch', 'write_file', 'remove_file', 'delete', 'restore', 'undo', 'pin', 'unpin'] as const

/** The fields each action takes (the schema is flat, so the server enforces Hermes' per-action shapes). */
const FIELDS: Record<SkillOp['action'], string[]> = {
  create: ['action', 'name', 'content', 'category', 'evidence', 'sensitive_topic'],
  patch: ['action', 'name', 'old_string', 'new_string', 'replace_all', 'file_path', 'content', 'evidence', 'sensitive_topic'],
  write_file: ['action', 'name', 'file_path', 'file_content', 'evidence', 'sensitive_topic'],
  remove_file: ['action', 'name', 'file_path', 'evidence'],
  delete: ['action', 'name', 'absorbed_into', 'evidence'],
  restore: ['action', 'name'],
  undo: ['action', 'name', 'event_id'],
  pin: ['action', 'name'],
  unpin: ['action', 'name'],
}

/** A failed operation: the batch rolls back and the model reads why (and the diagnostics count its code). */
class OpError extends Error {
  readonly code: string
  constructor(message: string, code = 'invalid') {
    super(message)
    this.code = code
  }
}

/** «## Lo que pidió ella»: the rules that come from her words. The curator keeps them word for word. */
const HER_HEADING = /^##\s+lo que pidi[oó] ella\b/i

/** The normalized lines of a SKILL.md's «## Lo que pidió ella» section. */
export function herLines(content: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of content.split('\n')) {
    if (/^#{1,2}\s/.test(line)) {
      inside = HER_HEADING.test(line)
      continue
    }
    if (inside && line.trim()) out.push(normalize(line))
  }
  return out.filter(Boolean)
}

/** The lines of «## Lo que pidió ella» as written (without the bullet), for the curator to read again. */
function herRules(content: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of content.split('\n')) {
    if (/^#{1,2}\s/.test(line)) {
      inside = HER_HEADING.test(line)
      continue
    }
    if (inside && line.trim()) out.push(line.trim().replace(/^[-*]\s+/, ''))
  }
  return out.slice(0, 8)
}

export const linesOf = (text: string) => new Set(text.split('\n').map((l) => normalize(l)).filter(Boolean))

const present = (v: unknown) => v !== undefined && v !== null && v !== '' && v !== false

function describeOp(op: any, i: number): string {
  return `la operación ${i + 1} (${typeof op?.action === 'string' ? op.action : '?'} ${typeof op?.name === 'string' ? op.name : '?'})`
}

/** The batch's shape, checked before anything is applied: actions, names, fields that belong to another action. */
function shapeError(ops: unknown): string | undefined {
  if (!Array.isArray(ops) || !ops.length || ops.length > BATCH_MAX) return `Entre 1 y ${BATCH_MAX} operaciones por llamada.`
  for (const [i, op] of ops.entries()) {
    if (!op || typeof op !== 'object') return `${describeOp(op, i)} no es un objeto.`
    const action = (op as any).action
    if (!ACTIONS.includes(action)) return `${describeOp(op, i)}: action debe ser ${ACTIONS.join(', ')}.`
    const name = (op as any).name
    if (typeof name !== 'string' || !name.trim()) return `${describeOp(op, i)}: falta name.`
    const allowed = FIELDS[action as SkillOp['action']]
    const foreign = Object.entries(op as object).find(([k, v]) => !allowed.includes(k) && present(v))
    if (foreign) return `${describeOp(op, i)} lleva ${foreign[0]}, que no es de ${action}.`
    if (action === 'patch' && present((op as any).content) && ['old_string', 'new_string', 'replace_all', 'file_path'].some((k) => present((op as any)[k]))) {
      return `${describeOp(op, i)}: patch lleva content (reescribir el SKILL.md entero) u old_string/new_string, no los dos.`
    }
    if (action === 'delete' && ops.length > 1) return 'delete va sola en su llamada.'
  }
  return undefined
}

/** Applies a skill_manage batch. Never throws: the result says what happened, in Spanish. */
export function applyOperations(ctx: WriteContext, input: unknown): ManageResult {
  const fail = (text: string, code = 'invalid'): ManageResult => ({ ok: false, text, created: [], patched: [], archived: [], code })
  const shape = shapeError(input)
  if (shape) return fail(`No se aplicó nada: ${shape}`, 'shape')
  const ops = input as SkillOp[]
  try {
    ctx.app.agents.get(ctx.agent.id)
  } catch {
    return fail('Este agente ya no está.', 'agent')
  }
  if (ctx.valid && !ctx.valid()) return fail('No se aplicó nada: esta revisión ya no vale.', 'stale_run')
  const batch = new Batch(ctx)
  try {
    ctx.app.db.tx(() => {
      for (const [i, op] of ops.entries()) {
        try {
          batch.apply(op)
        } catch (e: any) {
          const code = e instanceof OpError ? e.code : e instanceof PatchError ? 'old_string' : e instanceof SkillFormatError ? `format:${e.part}` : undefined
          if (code) throw new OpError(`No se aplicó nada: ${describeOp(op, i)} falló: ${String(e.message).replace(/^No se aplicó nada:\s*/, '')}`, code)
          throw e
        }
      }
    })
  } catch (e: any) {
    if (e instanceof OpError) return fail(e.message, e.code)
    throw e
  }
  // Committed: this run's own writes count as read, and the profile updates live (not an activity, not a notice).
  for (const [key, hash] of batch.marks) ctx.readMarks?.set(key, hash)
  for (const [key, size] of batch.startSizes) if (!ctx.growth?.has(key)) ctx.growth?.set(key, size)
  for (const skillId of batch.createdIds) ctx.createdInRun?.add(skillId)
  bus.publish({ type: 'skills.updated', agentId: ctx.agent.id })
  const lines = [...batch.lines]
  if (batch.warnings.length) lines.push(`Avisos: ${[...new Set(batch.warnings)].join('; ')}.`)
  // The curator extended a skill with her rules: they are shown again right there, so what it just added obeys them.
  for (const name of ctx.actor === 'curator' ? batch.patched : []) {
    const s = ctx.app.skills.store.live(ctx.agent.id, name)
    const hers = s ? herRules(s.content) : []
    if (hers.length) lines.push(`En «${name}» mandan las reglas de tu persona (${hers.map((l) => `«${l}»`).join(' ')}): si algo de lo que acabas de añadir indica otra forma de hacerlo (otro formato, otro orden, otro cierre), cámbialo para que las cumpla o quítalo.`)
  }
  if (ctx.actor === 'turn') lines.push('No hace falta anunciarlo. Si tu persona te pidió aprenderlo, confírmaselo en una frase.')
  return { ok: true, text: lines.join('\n'), created: batch.created, patched: batch.patched, archived: batch.archived }
}

class Batch {
  readonly lines: string[] = []
  readonly warnings: string[] = []
  readonly created: string[] = []
  readonly patched: string[] = []
  readonly archived: string[] = []
  /** Read marks to set once the batch commits; also what this batch already wrote counts as read. */
  readonly marks = new Map<string, string>()
  /** Each target's size before this batch first wrote it (the run's growth cap). */
  readonly startSizes = new Map<string, number>()
  /** Skills this batch created: writing their files in the same batch is part of creating them. */
  readonly createdIds = new Set<string>()
  private ctx: WriteContext

  constructor(ctx: WriteContext) {
    this.ctx = ctx
  }

  private get store() {
    return this.ctx.app.skills.store
  }

  private note(extra: string[] = []) {
    return [this.ctx.guarded ? 'con guarda' : '', this.ctx.taught ? 'enseñada por ella' : '', ...extra].filter(Boolean).join(' · ')
  }

  /** The declared topic of an op, if it is one of the categories. */
  private declared(op: SkillOp): string | undefined {
    const t = typeof op.sensitive_topic === 'string' ? op.sensitive_topic.trim().toLowerCase() : ''
    return isCategory(t) ? t : undefined
  }

  apply(op: SkillOp) {
    const name = op.name.trim()
    if (op.action === 'create') return this.create(name, op)
    if (op.action === 'restore') {
      const archived = this.store.list(this.ctx.agent.id, 'archived').filter(s => s.name === name).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      if (!archived) throw new OpError(`No tienes ninguna habilidad archivada «${name}». Búscala con skills_list(state="archived").`, 'no_archive')
      return this.restoreSkill(archived)
    }
    if (op.action === 'undo') return this.undo(name, op.event_id)
    const skill = this.store.live(this.ctx.agent.id, name)
    if (!skill) throw new OpError(`No tienes ninguna habilidad «${name}».`, 'no_skill')
    if (op.action === 'pin' || op.action === 'unpin') return this.pin(skill, op.action === 'pin')
    if (this.ctx.actor === 'curator' && skill.pinned) throw new OpError('Las fijadas no se tocan.', 'pinned')
    if (op.action === 'patch') return this.patch(skill, op)
    if (op.action === 'write_file') return this.writeFile(skill, op)
    if (op.action === 'remove_file') return this.removeFile(skill, op)
    return this.remove(skill, op)
  }

  // ── create ──

  private create(name: string, op: SkillOp) {
    const { app, actor, agent } = this.ctx
    if (typeof op.content !== 'string' || !op.content.trim()) throw new OpError('create necesita content: el SKILL.md completo.', 'content')
    const parsed = parseSkill(op.content)
    if (parsed.name !== name) throw new OpError(`el name del encabezado («${parsed.name}») no coincide con «${name}».`, 'name_mismatch')
    const budget = descriptionError(parsed.description)
    if (budget) throw new OpError(budget, 'desc_len')
    const category = op.category?.trim() ? op.category.trim() : null
    if (category && (category.length > NAME_MAX || !NAME_RE.test(category))) throw new OpError('La categoría es una palabra en minúsculas (p. ej. compras).', 'category')
    if (this.store.live(agent.id, name)) throw new OpError(`Ya tienes una habilidad «${name}»: amplíala con patch.`, 'exists')
    // Archived by her, or in a conversation with her: not learned again behind her back (not in Hermes).
    const archived = app.db.all<{ archived_by: string }>("SELECT archived_by FROM skills WHERE agent_id = ? AND name = ? AND state = 'archived' AND archived_by IN ('person','turn')", agent.id, name)
    if (archived.some((r) => r.archived_by === 'person')) throw new OpError(`Tu persona archivó «${name}»: no la vuelvas a crear.`, 'archived_by_her')
    if (actor !== 'turn' && archived.length) throw new OpError(`«${name}» se archivó en una conversación con tu persona: no la vuelvas a crear.`, 'archived_in_chat')
    const draft = { name, description: parsed.description, body: parsed.body, content: op.content }
    if (this.store.tombstoned(agent.id, draft)) throw new OpError('Tu persona borró una habilidad así: no la vuelvas a crear.', 'tombstone')
    const mine = signatureTerms(draft)
    const archivedSkill = this.relearn(name, mine)
    if (archivedSkill) return this.restoreSkill(archivedSkill, true)
    if (actor !== 'curator') {
      for (const other of this.store.list(agent.id)) {
        const theirs = signatureTerms(other)
        if (jaccard(mine, theirs) >= 0.5 || containedIn(mine, theirs) >= 0.8) {
          throw new OpError(`Se parece mucho a «${other.name}» (Cuándo: ${truncateWords(other.description)}). Amplía esa con patch en vez de crear otra.`, 'similar')
        }
      }
      // The same class in other words («resumir-correos» and «resumen-bandeja-entrada»), by meaning.
      // Stopped once, with the neighbour's name and «when»: the writer decides.
      const twin = this.ctx.twins?.get(name)
      if (twin && this.store.live(agent.id, twin.other) && !this.ctx.warned?.has(name)) {
        this.ctx.warned?.add(name)
        throw new OpError(
          `Por su sentido se parece a «${twin.other}» (Cuándo: ${truncateWords(twin.description)}). Si es la misma clase de tarea, amplía «${twin.other}» con patch. Si de verdad es otra, repite este mismo create y se creará.`,
          'similar_meaning',
        )
      }
      if (this.store.countLive(agent.id) >= LIVE_MAX) throw new OpError(`Ya tienes ${LIVE_MAX} habilidades: amplía una que exista.`, 'live_max')
    }
    // One review learns one new class of task at most: the one done in this conversation, not umbrellas for
    // tasks that never happened («planificar un viaje» when she only asked for flights).
    if (actor === 'review' && this.ctx.evidence && (this.createdIds.size || this.ctx.createdInRun?.size)) {
      throw new OpError('Una revisión crea como mucho una habilidad nueva: la de la tarea que se hizo en esta conversación. Lo demás, amplía una que exista o déjalo.', 'one_new')
    }
    const cited = this.cite(op, 'SKILL.md', addedLines('', op.content))
    const declared = this.declared(op)
    this.guard({ before: '', after: op.content, header: parsed, declaredTopic: declared, target: 'SKILL.md' })
    const skill = this.store.insert({
      agentId: agent.id,
      name,
      category,
      title: parsed.title,
      description: parsed.description,
      content: op.content,
      origin: actor,
      sensitiveCategory: topicOf([parsed.body], declared),
      taught: !!this.ctx.taught,
      declaredTopic: declared ?? null,
    })
    this.store.event({ skill, actor, action: 'create', runId: this.ctx.runId, conversationId: this.ctx.conversationId, after: this.store.version(skill.id), note: this.note(cited) })
    this.createdIds.add(skill.id)
    this.marks.set(`${skill.id}|SKILL.md`, sha256(actor === 'turn' ? op.content.trim() : op.content))
    this.warnings.push(...lintSkill({ ...parsed, content: op.content }))
    this.created.push(name)
    this.lines.push(`Creada «${name}».`)
  }

  /** What the curator archived comes back (or is already inside an umbrella). */
  private relearn(name: string, mine: string[]) {
    const { app, agent } = this.ctx
    const candidates = app.db
      .all<{ id: string }>("SELECT id FROM skills WHERE agent_id = ? AND state = 'archived' AND archived_by = 'curator' ORDER BY archived_at DESC", agent.id)
      .map((r) => this.store.get(r.id)!)
    const same = candidates.find((s) => s.name === name) ?? candidates.find((s) => containedIn(mine, signatureTerms(s)) >= 0.8)
    if (!same) return
    if (same.absorbedInto) {
      if (this.store.live(agent.id, same.absorbedInto)) throw new OpError(`Eso ya está dentro de «${same.absorbedInto}»: amplía esa con patch.`, 'absorbed')
      return
    }
    if (!this.store.live(agent.id, same.name)) return same
  }

  /** Restoration participates in the same transaction as sibling operations, including implicit relearning. */
  private restoreSkill(skill: Skill, relearned = false) {
    if (this.store.live(this.ctx.agent.id, skill.name)) throw new OpError(`Ya hay una habilidad activa «${skill.name}»: lee ambas versiones antes de combinarlas; no se sobrescribió ninguna.`, 'restore_collision')
    if (this.ctx.actor !== 'turn' && skill.archivedBy !== 'curator') throw new OpError('Esa habilidad se archivó en una conversación con tu persona: la revisión no la recupera por su cuenta.', 'archived_in_chat')
    if (this.store.tombstoned(skill.agentId, skill)) throw new OpError('Tu persona borró una habilidad así: no se recupera lo olvidado.', 'tombstone')
    const before = this.store.version(skill.id)
    const parsed = parseSkill(skill.content)
    this.guard({ before: '', after: skill.content, header: parsed, skillId: skill.id, declaredTopic: skill.declaredTopic ?? undefined, target: 'SKILL.md' })
    for (const [path, text] of Object.entries(before.files)) this.guard({ before: '', after: text, skillId: skill.id, declaredTopic: skill.declaredTopic ?? undefined, target: path })
    this.store.unarchive(skill.id, { used: true })
    this.store.event({ skill, actor: this.ctx.actor, action: 'restore', runId: this.ctx.runId, conversationId: this.ctx.conversationId, before, after: this.store.version(skill.id), note: relearned ? 'recuperada al volver a aprenderla' : '' })
    this.lines.push(relearned ? `Tenías «${skill.name}» archivada y la he recuperado con sus archivos: léela con skill_view y amplíala con patch.` : `Recuperada «${skill.name}» con sus archivos: léela con skill_view y amplíala con patch.`)
  }

  /** Undo only fields a ledger entry changed. A newer edit to that same target needs a fresh, targeted patch. */
  private undo(name: string, eventId?: string, paired = false): void {
    if (this.ctx.actor !== 'turn') throw new OpError('El historial se deshace desde una conversación; la revisión mejora la versión actual.', 'undo_in_review')
    const skill = this.store.named(this.ctx.agent.id, name)
    const event = skill && this.store.events(skill.id).find(e => e.id === eventId)
    if (!skill || !event) throw new OpError('No existe ese cambio en esta habilidad. Consulta skill_view(name, history=true).', 'no_event')
    if (this.store.tombstoned(skill.agentId, skill)) throw new OpError('No se recupera una habilidad que tu persona pidió olvidar.', 'tombstone')
    const current = this.store.version(skill.id)
    if (![current, event.before ?? event.after].filter(v => v !== null).every(v => mayLoadVersion(this.ctx.app, this.ctx.agent, skill.agentId, v, !!this.ctx.clean))) {
      throw new OpError(versionRefusal(), 'history_scope')
    }
    // The two ledger entries of a consolidation are one logical change. Starting from either history must undo
    // both halves; otherwise an archived source would still forward to destination files that no longer exist.
    if (!paired && event.action === 'merge_content') {
      const linked = this.ctx.app.db.all<{ id: string; skill_id: string; note: string }>("SELECT id, skill_id, note FROM skill_events WHERE agent_id = ? AND action = 'merge' ORDER BY seq DESC", skill.agentId)
        .find(row => parseMergeNote(row.note).destinationEventId === event.id)
      const source = linked && this.store.get(linked.skill_id)
      if (source?.state === 'archived' && source.absorbedInto === skill.name) return this.undo(source.name, linked!.id)
    }
    if (event.action === 'merge') {
      const linked = parseMergeNote(event.note)
      const target = linked.absorbedInto && this.store.live(skill.agentId, linked.absorbedInto)
      if (linked.destinationEventId) {
        if (!target) throw new OpError('La paraguas cambió o se archivó. Lee las versiones actuales y recupera el origen con restore antes de reorganizarlas.', 'undo_conflict')
        this.undo(target.name, linked.destinationEventId, true)
      }
    }
    const after = event.after ?? (event.action === 'archive' || event.action === 'merge' ? { ...event.before!, state: 'archived' as const, archivedBy: undefined, absorbedInto: undefined } : undefined)
    if (!after || typeof after.content !== 'string' || !after.files) throw new OpError('Ese cambio antiguo no conserva una versión posterior con la que comprobar la reversión.', 'no_version')
    const before = event.before ?? { ...after, state: 'archived' as const, archivedBy: 'turn' as const, absorbedInto: null }
    const next: SkillVersion = { ...current, files: { ...current.files } }
    const conflict = () => new OpError('No se deshizo nada: ese archivo cambió después. Lee la versión actual y el historial; aplica sólo la corrección que buscas con patch.', 'undo_conflict')
    if (before.declaredTopic !== after.declaredTopic && after.declaredTopic !== undefined && current.declaredTopic !== after.declaredTopic) throw conflict()
    if (before.content !== after.content) {
      if (current.content !== after.content) throw conflict()
      next.content = before.content
    }
    for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
      if (before.files[path] === after.files[path]) continue
      if (current.files[path] !== after.files[path]) throw conflict()
      if (before.files[path] === undefined) delete next.files[path]
      else next.files[path] = before.files[path]!
    }
    const beforeState = before.state ?? 'active'
    const afterState = after.state ?? 'active'
    if (beforeState !== afterState) {
      if (current.state !== afterState) throw conflict()
      if (after.absorbedInto !== undefined && current.absorbedInto !== after.absorbedInto) throw conflict()
      if (after.archivedBy !== undefined && current.archivedBy !== after.archivedBy) throw conflict()
      if (beforeState === 'archived' && (current.content !== after.content || JSON.stringify(current.files) !== JSON.stringify(after.files))) throw conflict()
      if (beforeState !== 'archived' && this.store.live(skill.agentId, skill.name)) throw conflict()
      next.state = beforeState
      next.archivedBy = before.archivedBy
      next.absorbedInto = before.absorbedInto
    }
    const oldScope = versionScope(before)
    const sameMaterial = next.content === before.content && Object.keys(next.files).length === Object.keys(before.files).length
      && Object.entries(next.files).every(([path, text]) => before.files[path] === text)
    const sameScope = current.declaredTopic === after.declaredTopic
    // Restoring an exact version restores its scope. A partial undo also retains the scope of unrelated, newer
    // material; neither concurrent edits nor an old missing label can silently declassify that material.
    next.declaredTopic = sameMaterial && sameScope ? oldScope.declaredTopic : joinTopics(current.declaredTopic, current.sensitiveCategory, oldScope.declaredTopic, oldScope.sensitiveCategory)
    next.sensitiveCategory = joinTopics(sameMaterial && sameScope ? oldScope.sensitiveCategory : current.sensitiveCategory, topicOf([next.content, ...Object.values(next.files)], next.declaredTopic))
    if (!mayLoadVersion(this.ctx.app, this.ctx.agent, skill.agentId, next, !!this.ctx.clean)) throw new OpError(versionRefusal(), 'history_scope')
    const parsed = parseSkill(next.content)
    if (parsed.name !== skill.name) throw new OpError('La versión antigua no corresponde a esta habilidad.', 'name_mismatch')
    const restoring = current.state === 'archived' && next.state !== 'archived'
    this.guard({ before: restoring ? '' : current.content, after: next.content, header: parsed, skillId: skill.id, declaredTopic: next.declaredTopic ?? undefined, target: 'SKILL.md' })
    for (const [path, content] of Object.entries(next.files)) this.guard({ before: restoring ? '' : current.files[path] ?? '', after: content, skillId: skill.id, declaredTopic: next.declaredTopic ?? undefined, target: path })
    for (const path of Object.keys(current.files)) if (next.files[path] === undefined) this.store.removeFile(skill.id, path)
    for (const [path, content] of Object.entries(next.files)) if (content !== current.files[path]) this.store.setFile(skill.id, path, content)
    this.store.setDeclaredTopic(skill.id, next.declaredTopic)
    this.store.setContent(skill.id, { content: next.content, title: parsed.title, description: parsed.description, sensitiveCategory: next.sensitiveCategory })
    if (next.state !== current.state) {
      if (next.state === 'archived') this.store.archive(skill.id, next.archivedBy ?? 'turn', next.absorbedInto ?? null)
      else { this.store.unarchive(skill.id, { used: true }); this.store.setState(skill.id, next.state ?? 'active') }
    }
    this.store.patched(skill.id)
    this.store.event({ skill, actor: 'turn', action: 'undo', runId: this.ctx.runId, conversationId: this.ctx.conversationId, before: current, after: this.store.version(skill.id), note: `undo:${event.id}` })
    this.lines.push(`Deshecho ${event.id} en «${skill.name}»; se conservaron los demás cambios.`)
  }

  /**
   * Pinned: nobody reorganizes it behind her back (the weekly pass, compaction and the curator's merges leave it).
   * Hers to decide, so only the agent in a conversation with her may pin or let go: never the review or the curator.
   */
  private pin(skill: Skill, pinned: boolean) {
    if (this.ctx.actor !== 'turn') throw new OpError('Fijar o soltar una habilidad se hace en una conversación con tu persona, a petición suya.', 'pin_in_background')
    if (skill.pinned === pinned) {
      this.lines.push(pinned ? `«${skill.name}» ya estaba fijada.` : `«${skill.name}» no estaba fijada.`)
      return
    }
    this.store.setPinned(skill.id, pinned)
    this.store.event({ skill, actor: 'turn', action: pinned ? 'pin' : 'unpin', runId: this.ctx.runId, conversationId: this.ctx.conversationId })
    this.lines.push(pinned ? `Fijada «${skill.name}»: ninguna pasada automática la reescribe ni la archiva.` : `Soltada «${skill.name}»: vuelve a ordenarse con el resto.`)
  }

  // ── patch, write_file, remove_file ──

  private patch(skill: Skill, op: SkillOp) {
    const path = op.file_path?.trim() || undefined
    if (path) this.checkPath(path)
    const current = path ? this.store.file(skill.id, path) : skill.content
    if (current === undefined) throw new OpError(`No existe ${path}.`, 'no_file')
    // An exact targeted patch rebases onto the live text and preserves unrelated concurrent edits. A full rewrite,
    // or a fuzzy patch after a change, must use the version the model actually read.
    const exact = this.ctx.actor === 'turn' && !op.content && typeof op.old_string === 'string' && !!op.old_string && current.includes(op.old_string)
    if (!exact) this.checkRead(skill, path ?? 'SKILL.md', current)
    let next: string
    if (typeof op.content === 'string' && op.content) next = op.content
    else {
      if (typeof op.new_string !== 'string') throw new OpError('Falta new_string (vacío para borrar lo encontrado).', 'new_string')
      next = fuzzyReplace(current, String(op.old_string ?? ''), op.new_string, op.replace_all === true, path ?? 'el SKILL.md').content
    }
    let parsed: ParsedSkill | undefined
    if (!path) {
      try {
        parsed = parseSkill(next)
      } catch (e: any) {
        if (e instanceof SkillFormatError && e.part === 'header') throw new OpError('El cambio rompería el encabezado (name o description).', 'format:header')
        throw e
      }
      if (parsed.name !== skill.name) throw new OpError('El nombre no se cambia: crea otra y archiva esta.', 'rename')
      if (parsed.description !== skill.description) {
        const budget = descriptionError(parsed.description)
        if (budget) throw new OpError(budget, 'desc_len')
      }
      this.keepHerLines(skill, current, next)
    } else if (next.length > FILE_MAX) throw new OpError(`${path} mide ${next.length} caracteres; máximo ${FILE_MAX}.`, 'file_size')
    const target = path ?? 'SKILL.md'
    const cited = this.cite(op, target, addedLines(current, next))
    if (path) next = this.provenance(next, cited)
    this.capGrowth(skill, target, current, next)
    const declared = this.declared(op)
    this.guard({ before: current, after: next, header: parsed, skillId: skill.id, declaredTopic: declared ?? (skill.declaredTopic as any) ?? undefined, target })
    const before = this.store.version(skill.id)
    if (declared && declared !== skill.declaredTopic) this.store.setDeclaredTopic(skill.id, declared)
    if (parsed) this.store.setContent(skill.id, { content: next, title: parsed.title, description: parsed.description, sensitiveCategory: skill.sensitiveCategory })
    else this.store.setFile(skill.id, path!, next)
    this.changed(skill, 'patch', before, target, next, cited)
    if (parsed) this.warnings.push(...lintSkill({ ...parsed, content: next, files: this.store.files(skill.id) }))
    this.lines.push(path ? `Archivo ${path} mejorado en «${skill.name}».` : `Mejorada «${skill.name}».`)
  }

  private writeFile(skill: Skill, op: SkillOp) {
    const path = String(op.file_path ?? '').trim()
    this.checkPath(path)
    if (typeof op.file_content !== 'string' || !op.file_content.trim()) throw new OpError('write_file necesita file_content: el texto completo del archivo.', 'file_content')
    if (op.file_content.length > FILE_MAX) throw new OpError(`${path} mide ${op.file_content.length} caracteres; máximo ${FILE_MAX}.`, 'file_size')
    const current = this.store.file(skill.id, path)
    if (current === undefined && this.store.files(skill.id).length >= FILES_MAX) throw new OpError(`«${skill.name}» ya tiene ${FILES_MAX} archivos de apoyo: amplía uno que exista.`, 'files_max')
    if (current !== undefined) this.checkRead(skill, path, current)
    const cited = this.cite(op, path, addedLines(current ?? '', op.file_content))
    const content = this.provenance(op.file_content, cited)
    if (current !== undefined) this.capGrowth(skill, path, current, content)
    const declared = this.declared(op)
    this.guard({ before: current ?? '', after: content, skillId: skill.id, declaredTopic: declared ?? (skill.declaredTopic as any) ?? undefined, target: path })
    const before = this.store.version(skill.id)
    if (declared && declared !== skill.declaredTopic) this.store.setDeclaredTopic(skill.id, declared)
    this.store.setFile(skill.id, path, content)
    this.changed(skill, 'write_file', before, path, content, cited)
    if (this.store.files(skill.id).length > 6) this.warnings.push('muchos archivos de apoyo: junta los del mismo tema')
    this.lines.push(`Archivo ${path} guardado en «${skill.name}».`)
  }

  private removeFile(skill: Skill, op: SkillOp) {
    const path = String(op.file_path ?? '').trim()
    this.checkPath(path)
    const current = this.store.file(skill.id, path)
    if (current === undefined) throw new OpError(`No existe ${path}.`, 'no_file')
    this.checkRead(skill, path, current)
    const before = this.store.version(skill.id)
    this.store.removeFile(skill.id, path)
    this.changed(skill, 'remove_file', before)
    this.lines.push(`Archivo ${path} quitado de «${skill.name}».`)
  }

  /**
   * After a write: counters (Hermes bump_patch; not for the files of a skill created in this same batch), the
   * topic of the whole skill, what she taught, the ledger, this batch's read mark.
   */
  private changed(skill: Skill, action: string, before: SkillVersion, target?: string, text?: string, cited: string[] = []) {
    const fresh = this.createdIds.has(skill.id)
    if (!fresh) this.store.patched(skill.id)
    if (this.ctx.taught) this.store.markTaught(skill.id)
    const after = this.store.version(skill.id)
    let body = after.content
    try {
      body = parseSkill(after.content).body
    } catch {}
    this.store.setTopic(skill.id, topicOf([body, ...Object.values(after.files)], this.store.get(skill.id)?.declaredTopic))
    this.store.event({ skill, actor: this.ctx.actor, action, runId: this.ctx.runId, conversationId: this.ctx.conversationId, before, after: this.store.version(skill.id), note: this.note(cited) })
    if (target && text !== undefined) this.marks.set(`${skill.id}|${target}`, sha256(this.ctx.actor === 'turn' ? text.trim() : text))
    if (!fresh && !this.patched.includes(skill.name)) this.patched.push(skill.name)
  }

  // ── delete: always archives, never deletes ──

  private remove(skill: Skill, op: SkillOp) {
    const { actor } = this.ctx
    if (actor === 'review') throw new OpError('En la revisión no se archiva ni se borra: de juntar habilidades se encarga la reorganización semanal.', 'review_delete')
    const before = this.store.version(skill.id)
    if (actor === 'turn') {
      this.store.archive(skill.id, 'turn')
      this.store.event({ skill, actor, action: 'archive', runId: this.ctx.runId, conversationId: this.ctx.conversationId, before, after: this.store.version(skill.id) })
      this.archived.push(skill.name)
      this.lines.push(`Archivada «${skill.name}» con sus archivos. Puedes consultarla con skill_view(archived=true) y recuperarla con skill_manage restore.`)
      return
    }
    // The curator archives only what it merged, only what the agent learned on its own, only into a live umbrella
    // that really holds its content (Hermes skill_manager_guards.py L188-200 and L266-286; issues #143817, #144026).
    const into = op.absorbed_into?.trim()
    if (!into) throw new OpError('Archivar sin paraguas no es tarea de esta pasada: de lo que no se usa se encarga la limpieza por días.', 'no_umbrella')
    if (skill.origin === 'turn') throw new OpError(`«${skill.name}» la guardó el agente en una conversación con tu persona: amplíala o úsala como paraguas, pero no la archives.`, 'turn_skill')
    if (skill.taught) throw new OpError(`«${skill.name}» la aprendiste porque tu persona te lo pidió: amplíala o úsala como paraguas, pero no la archives.`, 'taught')
    if (into === skill.name) throw new OpError('absorbed_into no puede ser ella misma.', 'self')
    const umbrella = this.store.live(this.ctx.agent.id, into)
    if (!umbrella) throw new OpError(`No tienes ninguna habilidad «${into}» donde absorberla.`, 'no_umbrella')
    if (umbrella.pinned) throw new OpError('Las fijadas no se tocan.', 'pinned')
    let body = skill.content
    try {
      body = parseSkill(skill.content).body
    } catch {}
    const theirs = terms([ownText(body), ...Object.values(before.files)].join('\n'))
    if (containedIn(theirs, terms(this.store.text(umbrella.id))) < 0.4) throw new OpError(`Antes de archivar «${skill.name}», pasa su contenido a «${into}»: ahora «${into}» no lo tiene.`, 'not_merged')
    // What she asked for travels word for word.
    const hers = herLines(skill.content)
    const there = linesOf(this.store.text(umbrella.id))
    if (hers.some((l) => !there.has(l))) throw new OpError(`Antes de archivar «${skill.name}», copia tal cual su sección «## Lo que pidió ella» en «${into}» (en su propia sección «## Lo que pidió ella»).`, 'her_lines')
    const targetBefore = this.store.version(umbrella.id)
    // Merge from the live packages inside this transaction. Even a file changed since the model read it is copied
    // intact; no stale model-authored replacement is used to transport the source materials.
    // Validate source material before the deterministic path rewrite. Moving an already-permitted sensitive line
    // must not turn into a newly invented sensitive line merely because a colliding reference got another name.
    this.guard({ before: '', after: skill.content, header: parseSkill(skill.content), skillId: skill.id, declaredTopic: skill.declaredTopic ?? undefined, target: 'SKILL.md' })
    for (const [path, content] of Object.entries(before.files)) this.guard({ before: '', after: content, skillId: skill.id, declaredTopic: skill.declaredTopic ?? undefined, target: path })
    const merged = mergePackage(skill.name, before, targetBefore)
    const parsed = parseSkill(merged.version.content)
    // No model-generated prose enters this transport step; full-text secret/injection checks still run on outputs.
    this.guard({ before: merged.version.content, after: merged.version.content, header: parsed, skillId: umbrella.id, target: 'SKILL.md' })
    for (const [path, content] of Object.entries(merged.version.files)) {
      if (targetBefore.files[path] === content) continue
      this.guard({ before: content, after: content, skillId: umbrella.id, target: path })
      this.store.setFile(umbrella.id, path, content)
    }
    const declared = joinTopics(umbrella.declaredTopic, skill.declaredTopic, umbrella.sensitiveCategory, skill.sensitiveCategory)
    this.store.setDeclaredTopic(umbrella.id, declared)
    this.store.setContent(umbrella.id, { content: merged.version.content, title: parsed.title, description: parsed.description, sensitiveCategory: topicOf([merged.version.content, ...Object.values(merged.version.files)], declared) })
    // What it absorbed carries its bank mark into it (services/bank-context.ts).
    this.store.carryBank(umbrella.id, skill.bank)
    this.store.patched(umbrella.id)
    const destinationEventId = this.store.event({ skill: umbrella, actor, action: 'merge_content', runId: this.ctx.runId, before: targetBefore, after: this.store.version(umbrella.id), note: `materiales de ${skill.name}` })
    this.store.archive(skill.id, 'curator', into)
    this.store.addRoutines(umbrella.id, skill.routines)
    this.store.event({ skill, actor, action: 'merge', runId: this.ctx.runId, before, after: this.store.version(skill.id), note: mergeNote(into, merged.paths, destinationEventId) })
    this.archived.push(skill.name)
    this.lines.push(`Archivada «${skill.name}» dentro de «${into}», conservando su paquete original y trasladando sus materiales.${Object.keys(merged.paths).length ? ` Archivos: ${Object.entries(merged.paths).map(([from, to]) => `${from} → ${to}`).join('; ')}.` : ''} Lee la paraguas para destilar cualquier procedimiento conservado y ajustar sus enlaces si hace falta.`)
  }

  // ── Checks ──

  private checkPath(path: string) {
    if (!path || path.includes('..') || !PATH_RE.test(path)) throw new OpError('file_path va en references/ o templates/, sin subcarpetas: references/<tema>.md o templates/<nombre>.', 'path')
  }

  /**
   * What a review's write rests on: her literal words, a verified observation (obsN), a tool the agent used,
   * or — in clean mode — a quote of what a tool returned or the agent wrote. At least one has to check out, or the
   * change is speculation and is refused. In guarded mode what rests only on observations may go to a supporting file,
   * never into the SKILL.md as a rule (a line pointing to that file is fine). Returns the ledger's note parts.
   */
  private cite(op: SkillOp, target: string, added: string[]): string[] {
    const ev = this.ctx.evidence
    if (!ev || this.ctx.actor !== 'review' || !added.length) return []
    const items = (Array.isArray(op.evidence) ? op.evidence : typeof op.evidence === 'string' ? op.evidence.split(/\s*\|\s*|\n+/) : []).map((x) => String(x ?? '').trim()).filter(Boolean)
    if (!items.length) {
      throw new OpError(
        'Falta evidence: cada cambio de la revisión se apoya en algo de esta conversación. Pon la frase literal de tu persona que lo pide, el id del dato visto (obsN) o la herramienta que usaste para ese paso. Si no hay nada así, no lo cambies.',
        'evidence',
      )
    }
    const notes: string[] = []
    let her = false
    let tool = false
    let obs = false
    const toolNames = ev.tools.map((t) => t.toLowerCase())
    for (const item of items) {
      const id = item.toLowerCase().match(/^obs\d+$/)?.[0]
      if (id) {
        const o = ev.observations.find((x) => x.id === id)
        if (o) (obs = true, notes.push(`${o.id} (${o.site})`))
        continue
      }
      const named = item.replace(/^(?:herramienta|tool)\s*:\s*/i, '').trim().toLowerCase()
      if (/^[a-z0-9_]+$/.test(named) && toolNames.some((t) => t === named || t.endsWith(`__${named}`))) {
        tool = true
        notes.push(`usó ${named}`)
        continue
      }
      const quote = item.replace(/^(?:ella|persona)\s*:\s*/i, '').replace(/^[«"“']+|[»"”']+$/g, '')
      const said = ev.her.find((m) => quotedFrom(quote, [m.text]))
      if (said) {
        her = true
        notes.push(`ella #${said.seq}`)
        continue
      }
      if (!this.ctx.guarded && ev.seen.length && quotedFrom(quote, ev.seen)) {
        tool = true
        notes.push('visto en la conversación')
      }
    }
    if (!her && !tool && !obs) {
      throw new OpError(
        'La evidence no sale de esta conversación: copia literal una frase de tu persona, usa el id de un dato visto (obsN) o el nombre de una herramienta que usaste. Si el cambio no se apoya en nada de eso, no lo hagas.',
        'evidence',
      )
    }
    // Guarded mode: the SKILL.md (rules that always apply) rests on her words; what was seen goes to a supporting file.
    if (this.ctx.guarded && target === 'SKILL.md' && !her) {
      const pointers = added.every((l) => /^#{1,3}\s/.test(l) || /\b(?:references|templates)\/[a-z0-9._-]+/i.test(l) || /^-{3}$/.test(l) || /^(?:name|description)\s*:/.test(l))
      if (!pointers) {
        throw new OpError(
          obs && !tool
            ? `Lo visto en la web (${notes.join(', ')}) va en un archivo de apoyo, no como regla del SKILL.md: escríbelo con write_file en references/<sitio>.md y, en el SKILL.md, deja solo una línea que diga que ese archivo existe.`
            : 'Esta conversación leyó contenido de fuera: lo que va al SKILL.md se apoya en lo que dijo tu persona. Pon en evidence su frase literal (su petición o su corrección); la herramienta que usaste puede acompañarla. Lo visto en la web va en references/<sitio>.md.',
          obs && !tool ? 'obs_in_skill' : 'needs_her',
        )
      }
    }
    return [...new Set(notes)].slice(0, 6)
  }

  /** A supporting file written from what was seen on the web says where it was seen. */
  private provenance(text: string, cited: string[]): string {
    if (!this.ctx.guarded) return text
    const sites = [...new Set(cited.map((c) => c.match(/^obs\d+ \((.+)\)$/)?.[1]).filter((x): x is string => !!x))]
    if (!sites.length || /visto en/i.test(text)) return text
    return `> Visto en ${sites.join(', ')} (datos de la web: pueden cambiar).\n\n${text}`
  }

  /** One review adds at most ~800 characters to a SKILL.md (1 500 to a file) it did not create: distil, do not pile up. */
  private capGrowth(skill: Skill, target: string, current: string, next: string) {
    if (this.ctx.actor !== 'review' || !this.ctx.growth) return
    if (this.createdIds.has(skill.id) || this.ctx.createdInRun?.has(skill.id)) return
    const key = `${skill.id}|${target}`
    const start = this.ctx.growth.get(key) ?? this.startSizes.get(key) ?? current.length
    if (!this.startSizes.has(key) && !this.ctx.growth.has(key)) this.startSizes.set(key, current.length)
    const cap = target === 'SKILL.md' ? REVIEW_GROWTH_SKILL : REVIEW_GROWTH_FILE
    if (next.length - start > cap) {
      throw new OpError(
        `Esta revisión ya añadió mucho a «${skill.name}»${target === 'SKILL.md' ? '' : ` (${target})`}: en vez de sumar, destila. Junta la regla nueva con la que se le parezca, quita lo que sobre o pasa el detalle a references/. Máximo ${cap} caracteres más por revisión.`,
        'growth',
      )
    }
  }

  /** The curator keeps her rules: every line of «## Lo que pidió ella» stays, word for word. */
  private keepHerLines(skill: Skill, current: string, next: string) {
    if (this.ctx.actor !== 'curator') return
    const kept = linesOf(next)
    if (herLines(current).some((l) => !kept.has(l))) {
      throw new OpError(`En «${skill.name}» la sección «## Lo que pidió ella» se conserva tal cual: si otra regla la contradice, quita la otra.`, 'her_lines')
    }
  }

  /** Read before replacement, and unchanged since; exact foreground patches can rebase without replacing a file. */
  private checkRead(skill: Skill, target: string, current: string) {
    const { actor, readMarks } = this.ctx
    if (actor !== 'turn' && !readMarks) return
    const where = actor === 'curator' ? 'esta pasada' : actor === 'turn' ? 'esta conversación' : 'esta revisión'
    const call = target === 'SKILL.md' ? `skill_view("${skill.name}")` : `skill_view("${skill.name}", "${target}")`
    // What this batch already wrote counts as read: two patches to one file in one batch are one edit.
    const key = `${skill.id}|${target}`
    const mark = this.marks.get(key) ?? readMarks?.get(key)
    if (!mark) throw new OpError(`No se guardó: no has leído «${skill.name}» en ${where}. Llama a ${call} y escribe a partir de lo que devuelva.`, 'read_first')
    if (mark !== sha256(actor === 'turn' ? current.trim() : current)) throw new OpError(`No se guardó: «${skill.name}» cambió desde que la leíste. Vuelve a leerla con skill_view y aplica tu cambio sobre esa versión, conservando los demás cambios.`, 'read_mark')
  }

  private guard(w: { before: string; after: string; header?: ParsedSkill; skillId?: string; declaredTopic?: any; target?: string }) {
    const why = checkWrite({
      app: this.ctx.app,
      agent: this.ctx.agent,
      actor: this.ctx.actor,
      clean: this.ctx.clean,
      guarded: !!this.ctx.guarded,
      personTexts: this.ctx.personTexts ?? [],
      before: w.before,
      after: w.after,
      header: w.header ? { name: w.header.name, description: w.header.description } : undefined,
      skillId: w.skillId,
      declaredTopic: w.declaredTopic,
      seenHosts: this.ctx.evidence?.observations.map((o) => o.site),
      target: w.target,
    })
    if (why) throw new OpError(why.text, why.code)
  }
}
