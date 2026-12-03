import { withoutAuthenticationAnswers } from '../memory/authentication.ts'
import type { Db } from '../db.ts'
import { containedIn, terms } from '../memory/memory.ts'
import { id, now, parseJson, sha256 } from '../util.ts'
import { COMPACTIONS_KEPT, hashedSignature, LEDGER_MAX, renderIndex, type IndexEntry } from './format.ts'
import { echoesSensitive, topicOf } from './guard.ts'
import { BANK_NOT_HERE, bankLevel } from '../services/bank-context.ts'
import { SKILLS_DELTA_HEADING } from './prompts.ts'

/*
 * Where skills live: rows in faro.db, not folders as in Hermes Agent, so «Borrar todo», «Olvidar», export,
 * secure_delete and the copies of faro.db cover them with nothing else to remember. Each row is one agent's (Hermes
 * keeps one library per profile). Every change leaves a ledger entry with the content before and after (Hermes' curator
 * ledger), the last LEDGER_MAX per skill (and the newest COMPACTIONS_KEPT compactions besides); what she deletes leaves
 * only a tombstone of hashes.
 */

export type SkillOrigin = 'review' | 'turn' | 'curator'
export type SkillState = 'active' | 'stale' | 'archived'
export type SkillActor = 'review' | 'turn' | 'curator' | 'person' | 'system'
export type ArchivedBy = 'curator' | 'person' | 'turn' | 'system'

export interface Skill {
  id: string
  agentId: string
  name: string
  category: string | null
  title: string
  description: string
  /** The whole SKILL.md. */
  content: string
  /** review (background review) · turn (the agent in a conversation with her) · curator (an umbrella). */
  origin: SkillOrigin
  state: SkillState
  /** She brought it back or wrote it herself: the curator never touches it. */
  pinned: boolean
  /** She taught it (a review she asked for, a correction of hers): the curator may extend it, never archive it. */
  taught: boolean
  sensitiveCategory: string | null
  /** Declared topic(s), kept across rewrites: a single label or a JSON array after consolidation; null if none. */
  declaredTopic: string | null
  /** SKILL.md and files, in characters, at its creation or last consolidation. */
  baseSize: number
  useCount: number
  viewCount: number
  patchCount: number
  patchGeneration: number
  lastReusedPatchGeneration: number
  lastUsedAt: string | null
  lastViewedAt: string | null
  lastPatchedAt: string | null
  /** Existing routines (tasks.id) that loaded it, including paused ones. */
  routines: string[]
  /** Her bank data it carries: the most the conversations it was written from carried (services/bank-context.ts). */
  bank: number
  absorbedInto: string | null
  archivedBy: ArchivedBy | null
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

/** A version in the ledger: the SKILL.md and its supporting files. */
export interface SkillVersion {
  content: string
  files: Record<string, string>
  /** New ledger entries retain lifecycle state; older content-only versions remain readable. */
  state?: SkillState
  archivedBy?: ArchivedBy | null
  absorbedInto?: string | null
  /** Undefined means legacy/unknown, whereas null explicitly records no topic at that time. */
  declaredTopic?: string | null
  sensitiveCategory?: string | null
}

export interface SkillEvent {
  seq: number
  id: string
  skillId: string
  agentId: string
  actor: SkillActor
  action: string
  runId: string | null
  conversationId: string | null
  before: SkillVersion | null
  after: SkillVersion | null
  note: string
  createdAt: string
}

function toSkill(r: any): Skill {
  return {
    id: r.id,
    agentId: r.agent_id,
    name: r.name,
    category: r.category ?? null,
    title: r.title,
    description: r.description,
    content: r.content,
    origin: r.origin,
    state: r.state,
    pinned: !!r.pinned,
    taught: !!r.taught,
    sensitiveCategory: r.sensitive_category ?? null,
    declaredTopic: r.declared_topic ?? null,
    baseSize: Number(r.base_size ?? 0),
    useCount: r.use_count,
    viewCount: r.view_count,
    patchCount: r.patch_count,
    patchGeneration: r.patch_generation,
    lastReusedPatchGeneration: r.last_reused_patch_generation,
    lastUsedAt: r.last_used_at ?? null,
    lastViewedAt: r.last_viewed_at ?? null,
    lastPatchedAt: r.last_patched_at ?? null,
    routines: parseJson<string[]>(r.routines, []),
    bank: bankLevel(r.bank),
    absorbedInto: r.absorbed_into ?? null,
    archivedBy: r.archived_by ?? null,
    archivedAt: r.archived_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toEvent(r: any): SkillEvent {
  return {
    seq: r.seq,
    id: r.id,
    skillId: r.skill_id,
    agentId: r.agent_id,
    actor: r.actor,
    action: r.action,
    runId: r.run_id ?? null,
    conversationId: r.conversation_id ?? null,
    before: parseJson<SkillVersion | null>(r.before, null),
    after: parseJson<SkillVersion | null>(r.after, null),
    note: r.note,
    createdAt: r.created_at,
  }
}

/** Newest of used, viewed, patched; else created (the curator's clock, and the index's). */
export function activityOf(s: Pick<Skill, 'lastUsedAt' | 'lastViewedAt' | 'lastPatchedAt' | 'createdAt'>): string {
  return [s.lastUsedAt, s.lastViewedAt, s.lastPatchedAt].filter((x): x is string => !!x).sort().at(-1) ?? s.createdAt
}

export class SkillStore {
  private db: Db
  /** Only identifiers of ongoing runs; run.finished/stop/erasure discard them. No skill text is cached. */
  private uses = new Map<string, { agentId: string; skills: Set<string> }>()

  constructor(db: Db) {
    this.db = db
  }

  // ── Reading ──

  get(skillId: string): Skill | undefined {
    const r = this.db.get('SELECT * FROM skills WHERE id = ?', skillId)
    return r ? toSkill(r) : undefined
  }

  /** The live skill (active or stale) of this agent with this name. */
  live(agentId: string, name: string): Skill | undefined {
    const r = this.db.get("SELECT * FROM skills WHERE agent_id = ? AND name = ? AND state != 'archived'", agentId, name)
    return r ? toSkill(r) : undefined
  }

  /** A skill of this agent by name in any state: the live one, else the newest archived. */
  named(agentId: string, name: string): Skill | undefined {
    const r = this.db.get("SELECT * FROM skills WHERE agent_id = ? AND name = ? ORDER BY state = 'archived', updated_at DESC LIMIT 1", agentId, name)
    return r ? toSkill(r) : undefined
  }

  /** This agent's skills: live ones (active and stale) or archived ones, by name. */
  list(agentId: string, which: 'live' | 'archived' = 'live', category?: string): Skill[] {
    return this.db
      .all(`SELECT * FROM skills WHERE agent_id = ? AND state ${which === 'live' ? "!= 'archived'" : "= 'archived'"}${category ? ' AND category = ?' : ''} ORDER BY name`, agentId, ...(category ? [category] : []))
      .map(toSkill)
  }

  countLive(agentId: string): number {
    return Number(this.db.get("SELECT COUNT(*) AS n FROM skills WHERE agent_id = ? AND state != 'archived'", agentId)?.n ?? 0)
  }

  files(skillId: string): { path: string; content: string }[] {
    return this.db.all<{ path: string; content: string }>('SELECT path, content FROM skill_files WHERE skill_id = ? ORDER BY path', skillId)
  }

  file(skillId: string, path: string): string | undefined {
    return this.db.get<{ content: string }>('SELECT content FROM skill_files WHERE skill_id = ? AND path = ?', skillId, path)?.content
  }

  version(skillId: string): SkillVersion {
    const skill = this.get(skillId)
    return { content: skill?.content ?? '', files: Object.fromEntries(this.files(skillId).map((f) => [f.path, f.content])), state: skill?.state, archivedBy: skill?.archivedBy, absorbedInto: skill?.absorbedInto, declaredTopic: skill?.declaredTopic, sensitiveCategory: skill?.sensitiveCategory }
  }

  /** The SKILL.md and every supporting file, as one text (what a skill «says»). */
  text(skillId: string): string {
    const v = this.version(skillId)
    return [v.content, ...Object.values(v.files)].join('\n')
  }

  events(skillId: string): SkillEvent[] {
    return this.db.all('SELECT * FROM skill_events WHERE skill_id = ? ORDER BY seq', skillId).map(toEvent)
  }

  lastEvent(skillId: string): SkillEvent | undefined {
    const r = this.db.get('SELECT * FROM skill_events WHERE skill_id = ? ORDER BY seq DESC LIMIT 1', skillId)
    return r ? toEvent(r) : undefined
  }

  /**
   * The name of a live skill of this agent that already says `text`: a notebook line or a fact it covers. The
   * words have to meet in one line or one «##» section, not anywhere in the skill: «Las cantidades, siempre en
   * euros» is a general lesson even if a shopping skill mentions «siempre» in one place and «euros» in another.
   */
  covers(agentId: string, text: string): string | undefined {
    const wanted = terms(text)
    if (!wanted.length) return undefined
    for (const s of this.list(agentId)) {
      for (const block of blocks(this.text(s.id))) if (containedIn(wanted, terms(block)) >= 0.8) return s.name
    }
    return undefined
  }

  /**
   * Rows for the system prompt's index: live skills, never archived ones. `bank`: what the conversation carries of her
   * bank data; a skill written where more was read is named, not described (skill_view reads it, and marks the chat).
   */
  index(agentId: string, frame = 0, bank = 0): { rows: string; namesOnly: boolean; count: number } {
    const live = this.list(agentId)
    const entries: IndexEntry[] = live.map((s) => ({ name: s.name, category: s.category && s.bank <= bank ? withoutAuthenticationAnswers(s.category) : null, description: s.bank > bank ? `(${BANK_NOT_HERE})` : withoutAuthenticationAnswers(s.description), activity: activityOf(s) }))
    return { ...renderIndex(entries, undefined, frame), count: live.length }
  }

  // ── Writing ──

  insert(input: { agentId: string; name: string; category: string | null; title: string; description: string; content: string; origin: SkillOrigin; sensitiveCategory: string | null; taught?: boolean; declaredTopic?: string | null }): Skill {
    const ts = now()
    const skillId = id('skl')
    this.db.insert('skills', {
      id: skillId,
      agent_id: input.agentId,
      name: input.name,
      category: input.category,
      title: input.title,
      description: input.description,
      content: input.content,
      origin: input.origin,
      sensitive_category: input.sensitiveCategory,
      taught: input.taught ? 1 : 0,
      declared_topic: input.declaredTopic ?? null,
      base_size: input.content.length,
      created_at: ts,
      updated_at: ts,
    })
    return this.get(skillId)!
  }

  /** A new SKILL.md (already validated). */
  setContent(skillId: string, input: { content: string; title: string; description: string; sensitiveCategory: string | null }) {
    this.db.run('UPDATE skills SET content = ?, title = ?, description = ?, sensitive_category = ?, updated_at = ? WHERE id = ?', input.content, input.title, input.description, input.sensitiveCategory, now(), skillId)
  }

  setFile(skillId: string, path: string, content: string) {
    this.db.run(
      'INSERT INTO skill_files (skill_id, path, content, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(skill_id, path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at',
      skillId,
      path,
      content,
      now(),
    )
    this.db.run('UPDATE skills SET updated_at = ? WHERE id = ?', now(), skillId)
  }

  removeFile(skillId: string, path: string) {
    this.db.run('DELETE FROM skill_files WHERE skill_id = ? AND path = ?', skillId, path)
    this.db.run('UPDATE skills SET updated_at = ? WHERE id = ?', now(), skillId)
  }

  setTopic(skillId: string, topic: string | null) {
    this.db.run('UPDATE skills SET sensitive_category = ? WHERE id = ?', topic, skillId)
  }

  /** Hermes bump_patch: patch_count, patch_generation and last_patched_at. */
  patched(skillId: string) {
    const ts = now()
    this.db.run('UPDATE skills SET patch_count = patch_count + 1, patch_generation = patch_generation + 1, last_patched_at = ?, updated_at = ? WHERE id = ?', ts, ts, skillId)
  }

  /**
   * Loading it counts as using it (Hermes _skill_view_with_bump + bump_use): views, uses, and whether this use came
   * after a patch (recorded only). A routine that loads it is remembered, so the curator never archives it.
   */
  viewed(skillId: string, routineId?: string, runId?: string | null) {
    const s = this.get(skillId)
    if (!s) return
    const ts = now()
    // One use per run: loading it again in the same turn (after a summary, or to re-read it) is not another use.
    const again = !!runId && (this.uses.get(runId)?.skills.has(skillId) || this.db.get<{ last_use_run: string | null }>('SELECT last_use_run FROM skills WHERE id = ?', skillId)?.last_use_run === runId)
    const reused = !again && s.useCount > 0 && s.patchGeneration > Math.min(s.lastReusedPatchGeneration, s.patchGeneration)
    const routines = routineId && !s.routines.includes(routineId) ? this.routineRefs(s.agentId, [...s.routines, routineId]) : s.routines
    this.db.run(
      'UPDATE skills SET view_count = view_count + 1, use_count = use_count + ?, last_viewed_at = ?, last_used_at = ?, last_reused_patch_generation = ?, routines = ?, last_use_run = COALESCE(?, last_use_run) WHERE id = ?',
      again ? 0 : 1,
      ts,
      ts,
      reused ? s.patchGeneration : Math.min(s.lastReusedPatchGeneration, s.patchGeneration),
      JSON.stringify(routines),
      runId ?? null,
      skillId,
    )
    if (runId) {
      let run = this.uses.get(runId)
      if (!run) this.uses.set(runId, run = { agentId: s.agentId, skills: new Set() })
      run.skills.add(skillId)
    }
  }

  finishRun(runId: string) { this.uses.delete(runId) }

  clearUses(agentId?: string) {
    if (!agentId) this.uses.clear()
    else for (const [runId, run] of this.uses) if (run.agentId === agentId) this.uses.delete(runId)
  }

  /** She taught it: the curator may extend it, never archive it, and the daily cleanup leaves it. */
  markTaught(skillId: string) {
    this.db.run('UPDATE skills SET taught = 1 WHERE id = ? AND taught = 0', skillId)
  }

  /** She pinned it (or let it go): the curator never touches a pinned skill. */
  setPinned(skillId: string, pinned: boolean) {
    this.db.run('UPDATE skills SET pinned = ? WHERE id = ?', pinned ? 1 : 0, skillId)
  }

  setDeclaredTopic(skillId: string, topic: string | null) {
    this.db.run('UPDATE skills SET declared_topic = ? WHERE id = ?', topic, skillId)
  }

  /** SKILL.md and files, in characters. */
  size(skillId: string): number {
    return this.text(skillId).length
  }

  /** After a consolidation: the sizes it left are the new baseline. */
  rebase(agentId: string) {
    for (const s of this.list(agentId)) this.db.run('UPDATE skills SET base_size = ? WHERE id = ?', this.size(s.id), s.id)
  }

  setState(skillId: string, state: 'active' | 'stale', at = now()) {
    this.db.run('UPDATE skills SET state = ?, updated_at = ? WHERE id = ?', state, at, skillId)
  }

  /** Out of the index and of skill_view; recoverable. */
  archive(skillId: string, by: ArchivedBy, absorbedInto: string | null = null) {
    const ts = now()
    this.db.run(
      "UPDATE skills SET state = 'archived', archived_by = ?, archived_at = ?, absorbed_into = ?, pinned = CASE WHEN ? = 'person' THEN 0 ELSE pinned END, updated_at = ? WHERE id = ?",
      by,
      ts,
      absorbedInto,
      by,
      ts,
      skillId,
    )
  }

  /** Back in the index. */
  unarchive(skillId: string, opts: { used?: boolean } = {}) {
    const ts = now()
    this.db.run(
      `UPDATE skills SET state = 'active', archived_at = NULL, archived_by = NULL, absorbed_into = NULL${opts.used ? ', last_used_at = ?' : ''}, updated_at = ? WHERE id = ?`,
      ...(opts.used ? [ts] : []),
      ts,
      skillId,
    )
  }

  /** From now on the skill carries at least `level` of her bank data (it never carries less). */
  carryBank(skillId: string, level: unknown) {
    const n = bankLevel(level)
    if (!n) return
    this.db.tx(() => {
      const changed = this.db.get<{ name: string; agent_id: string }>('UPDATE skills SET bank = ? WHERE id = ? AND bank < ? RETURNING name, agent_id', n, skillId, n)
      if (changed) this.restrictIndexHistory(changed.agent_id, changed.name, n)
    })
  }

  /** Withdraw old index descriptions from the frozen prompt and from the generated notes replayed by history(). */
  restrictIndexHistory(agentId: string, name: string, bank: number) {
    const scope = 'SELECT id FROM conversations WHERE agent_id = ? AND bank < ?'
    this.db.run("UPDATE conversations SET memory_snapshot = '', snapshot_at = NULL WHERE agent_id = ? AND bank < ? AND instr(memory_snapshot, ?) > 0", agentId, bank, name)
    const prefix = `    - ${name}: `
    const held = `${prefix}(${BANK_NOT_HERE})`
    const rows = this.db.all<{ id: string; conversation_id: string; seq: number; context: string }>(
      `SELECT id, conversation_id, seq, context FROM messages WHERE conversation_id IN (${scope}) AND instr(context, ?) > 0 AND instr(context, ?) > 0`,
      agentId, bank, SKILLS_DELTA_HEADING, prefix,
    )
    for (const row of rows) {
      let inNote = false
      const context = row.context.split('\n').map(line => {
        if (line === SKILLS_DELTA_HEADING) inNote = true
        else if (inNote && line.startsWith(prefix)) return held
        else if (!/^(?:Nuevas \(|Actualizadas \(|    - )/.test(line)) inNote = false
        return line
      }).join('\n')
      if (context === row.context) continue
      this.db.run('UPDATE messages SET context = ? WHERE id = ?', context, row.id)
      // A compacted copy of this note can only be rebuilt from the corrected history.
      this.db.run("UPDATE conversations SET summary = '', summary_until = 0 WHERE id = ? AND summary_until >= ?", row.conversation_id, row.seq)
    }
  }

  private routineRefs(agentId: string, refs: string[]): string[] {
    return this.db.all<{ id: string }>(
      'SELECT t.id FROM json_each(?) r JOIN tasks t ON t.id = r.value AND t.agent_id = ? ORDER BY r.key',
      JSON.stringify([...new Set(refs)]), agentId,
    ).map(r => r.id)
  }

  addRoutines(skillId: string, routines: string[]) {
    const s = this.get(skillId)
    if (!s || !routines.length) return
    const merged = this.routineRefs(s.agentId, [...s.routines, ...routines])
    this.db.run('UPDATE skills SET routines = ? WHERE id = ?', JSON.stringify(merged), skillId)
  }

  /**
   * One ledger entry; only the newest LEDGER_MAX per skill are kept. Every change is recorded here with where it was
   * made, so the skill takes on what that conversation carries of her bank data (services/bank-context.ts).
   */
  event(input: { skill: Pick<Skill, 'id' | 'agentId'>; actor: SkillActor; action: string; runId?: string | null; conversationId?: string | null; before?: SkillVersion | null; after?: SkillVersion | null; note?: string }): string {
    if (input.conversationId) this.carryBank(input.skill.id, this.db.get<{ bank: number }>('SELECT bank FROM conversations WHERE id = ?', input.conversationId)?.bank)
    const eventId = id('ske')
    this.db.insert('skill_events', {
      id: eventId,
      skill_id: input.skill.id,
      agent_id: input.skill.agentId,
      actor: input.actor,
      action: input.action,
      run_id: input.runId ?? null,
      conversation_id: input.conversationId ?? null,
      before: input.before ? JSON.stringify(input.before) : null,
      after: input.after ? JSON.stringify(input.after) : null,
      note: input.note ?? '',
      created_at: now(),
    })
    // The newest compactions are kept beyond the limit: a later patch makes «undo» conflict, but what the compaction
    // dropped can still be read from its entry and put back by hand.
    this.db.run(
      `DELETE FROM skill_events WHERE skill_id = ?
         AND seq NOT IN (SELECT seq FROM skill_events WHERE skill_id = ? ORDER BY seq DESC LIMIT ?)
         AND seq NOT IN (SELECT seq FROM skill_events WHERE skill_id = ? AND action = 'compact' ORDER BY seq DESC LIMIT ?)`,
      input.skill.id,
      input.skill.id,
      LEDGER_MAX,
      input.skill.id,
      COMPACTIONS_KEPT,
    )
    return eventId
  }

  // ── Tombstones: what she deleted is never learned again (only hashes are kept) ──

  tombstone(agentId: string, skill: { name: string; description: string; content: string }) {
    this.db.run(
      'INSERT OR REPLACE INTO skill_tombstones (agent_id, name_hash, terms, created_at) VALUES (?, ?, ?, ?)',
      agentId,
      sha256(skill.name),
      JSON.stringify(hashedSignature(skill)),
      now(),
    )
  }

  /** The same name, or a signature that is nearly all one she deleted. */
  tombstoned(agentId: string, skill: { name: string; description: string; content: string }): boolean {
    if (this.db.get('SELECT 1 FROM skill_tombstones WHERE agent_id = ? AND name_hash = ?', agentId, sha256(skill.name))) return true
    const mine = hashedSignature(skill)
    if (!mine.length) return false
    for (const r of this.db.all<{ terms: string }>('SELECT terms FROM skill_tombstones WHERE agent_id = ?', agentId)) {
      const gone = parseJson<string[]>(r.terms, [])
      if (gone.length && containedIn(mine, gone) >= 0.8) return true
    }
    return false
  }

  revision(agentId: string): string { return `${this.db.setting(`skills.personRevision:${agentId}`, 0)}:${this.db.setting('memory.continuity.revision', 0)}` }

  // ── Forgetting (MemoryService.scrub calls this inside its transaction) ──

  /**
   * Lines that say a forgotten memory leave every skill, supporting file, ledger version and stored skill_view result;
   * a skill whose name or description says it goes whole, with its ledger, and leaves a tombstone. For a sensitive
   * memory, a line that rewords it on the same delicate topic goes too (guard.ts echoesSensitive). Nothing that said
   * it survives to come back through export or an old conversation.
   */
  scrub(says: (line: string) => boolean, memoryId: string, content: string, o: { sensitive?: boolean } = {}): number {
    const hit = o.sensitive ? (line: string) => says(line) || echoesSensitive(content, line, 'forget') : says
    let n = 0
    const touched = new Set<string>()
    for (const r of this.db.all<{ id: string; agent_id: string; name: string; description: string; content: string }>('SELECT id, agent_id, name, description, content FROM skills')) {
      if (says(r.name.replace(/[-._]+/g, ' ')) || says(r.description)) {
        this.tombstone(r.agent_id, r)
        this.db.run('DELETE FROM skills WHERE id = ?', r.id)
        this.db.run('DELETE FROM skill_events WHERE skill_id = ?', r.id)
        n++
        continue
      }
      const next = withoutLines(r.content, hit, true)
      if (next !== undefined) (this.db.run('UPDATE skills SET content = ?, updated_at = ? WHERE id = ?', next, now(), r.id), touched.add(r.id), n++)
    }
    for (const f of this.db.all<{ skill_id: string; path: string; content: string }>('SELECT skill_id, path, content FROM skill_files')) {
      const next = withoutLines(f.content, hit, false)
      if (next !== undefined) (this.db.run('UPDATE skill_files SET content = ? WHERE skill_id = ? AND path = ?', next, f.skill_id, f.path), touched.add(f.skill_id), n++)
    }
    // What a skill is about is recomputed once a delicate line left it.
    for (const skillId of touched) {
      const v = this.version(skillId)
      this.setTopic(skillId, topicOf([v.content, ...Object.values(v.files)], this.get(skillId)?.declaredTopic))
    }
    // The ledger: every version, line by line. A version whose header said it goes whole (it cannot be rewritten into
    // a valid SKILL.md); otherwise its lines are cleaned, so going back to it brings nothing back.
    for (const e of this.db.all<{ seq: number; before: string | null; after: string | null }>('SELECT seq, before, after FROM skill_events')) {
      const before = cleanVersion(e.before, says, hit)
      const after = cleanVersion(e.after, says, hit)
      if (before === null || after === null) (this.db.run('DELETE FROM skill_events WHERE seq = ?', e.seq), n++)
      else if (before !== undefined || after !== undefined) (this.db.run('UPDATE skill_events SET before = COALESCE(?, before), after = COALESCE(?, after) WHERE seq = ?', before ?? null, after ?? null, e.seq), n++)
    }
    const head = `%${content.slice(0, 40).replace(/[%_]/g, '')}%`
    n += Number(this.db.run('DELETE FROM skill_events WHERE before LIKE ? OR after LIKE ? OR before LIKE ? OR after LIKE ?', `%${memoryId}%`, `%${memoryId}%`, head, head).changes ?? 0)
    // A skill loaded in a conversation is stored there as the tool's result: every one is checked, not only those that
    // quote the memory word for word (a skill says it reworded).
    for (const r of this.db.all<{ seq: number; content: string }>("SELECT seq, content FROM messages WHERE role = 'tool' AND tool_name = 'skill_view'")) {
      const next = withoutLines(r.content, hit, false)
      if (next !== undefined) (this.db.run('UPDATE messages SET content = ? WHERE seq = ?', next, r.seq), n++)
    }
    return n
  }
}

/** `text` without the lines `hit` finds (undefined when none). `header`: a SKILL.md, whose frontmatter is left alone. */
function withoutLines(text: string, hit: (line: string) => boolean, header: boolean): string | undefined {
  const lines = text.split('\n')
  let inHeader = header && lines[0]?.trim() === '---'
  let changed = false
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (inHeader) {
      out.push(line)
      if (i > 0 && line.trim() === '---') inHeader = false
      continue
    }
    if (hit(line)) changed = true
    else out.push(line)
  }
  return changed ? out.join('\n') : undefined
}

/** The frontmatter lines of a SKILL.md (name, description…). */
function headerLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return []
  const end = lines.indexOf('---', 1)
  return end > 0 ? lines.slice(1, end) : []
}

/**
 * One ledger version (JSON) with the forgotten lines out: undefined when nothing changed, null when its header says
 * it (the whole entry goes).
 */
function cleanVersion(raw: string | null, says: (line: string) => boolean, hit: (line: string) => boolean): string | null | undefined {
  if (!raw) return undefined
  const v = parseJson<SkillVersion | null>(raw, null)
  if (!v || typeof v.content !== 'string') return undefined
  if (headerLines(v.content).some((l) => says(l.replace(/^\s*\w+\s*:\s*/, '').replace(/[-._]+/g, ' ')) || says(l))) return null
  let changed = false
  const content = withoutLines(v.content, hit, true)
  if (content !== undefined) (v.content = content, (changed = true))
  const files: Record<string, string> = { ...(v.files ?? {}) }
  for (const [path, text] of Object.entries(files)) {
    const next = withoutLines(String(text), hit, false)
    if (next !== undefined) (files[path] = next, (changed = true))
  }
  return changed ? JSON.stringify({ ...v, content: v.content, files }) : undefined
}

/** A skill's text as lines and «##» sections (covers() matches inside one of them). */
function blocks(text: string): string[] {
  const out: string[] = []
  let section: string[] = []
  for (const line of text.split('\n')) {
    if (/^#{1,3}\s/.test(line)) {
      if (section.length) out.push(section.join('\n'))
      section = [line]
    } else section.push(line)
    if (line.trim()) out.push(line)
  }
  if (section.length) out.push(section.join('\n'))
  return out
}

/** Every skill of the agents still on the team, as export carries it: the SKILL.md as written, files and versions. */
export function exportSkills(db: Db) {
  return db
    .all('SELECT s.* FROM skills s JOIN agents a ON a.id = s.agent_id AND a.archived = 0 ORDER BY s.agent_id, s.name')
    .map(toSkill)
    .map((s) => ({
      agentId: s.agentId,
      name: s.name,
      state: s.state,
      pinned: s.pinned,
      origin: s.origin,
      useCount: s.useCount,
      lastUsedAt: s.lastUsedAt,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      skillMd: s.content,
      files: Object.fromEntries(db.all<{ path: string; content: string }>('SELECT path, content FROM skill_files WHERE skill_id = ? ORDER BY path', s.id).map((f) => [f.path, f.content])),
      versions: db
        .all('SELECT * FROM skill_events WHERE skill_id = ? ORDER BY seq', s.id)
        .map(toEvent)
        .map((e) => ({ at: e.createdAt, actor: e.actor, action: e.action, content: e.after?.content ?? null })),
    }))
}
