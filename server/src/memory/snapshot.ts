import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import type { Conversation } from '../agents/conversations.ts'
import type { Tool } from '../tools/types.ts'
import { now, parseJson, sha256 } from '../util.ts'
import { terms } from './memory.ts'
import { authenticationAnswerIn, withoutAuthenticationAnswers } from './authentication.ts'
import { BANK_NOT_HERE, bankCarried, bankLevel, notebookFor } from '../services/bank-context.ts'
import { indexNames, truncateWords } from '../skills/format.ts'
import { NAMES_ONLY_NOTE, SKILLS_BACK_IN_SYNC, SKILLS_GUIDANCE, SKILLS_INDEX_HEAD, SKILLS_INDEX_TAIL, skillsDeltaNote } from '../skills/prompts.ts'

/*
 * Frozen memory per conversation. The profile, pinned memories and the agent's notebook live in the system
 * prompt; rebuilding them live on every turn meant one new memory or one rewritten profile invalidated the
 * prompt cache of every conversation. They are frozen on the first turn and refreshed only when the cache is
 * lost anyway: after compaction, after more silence than the provider's cache lifetime, or when tools change.
 * In between, what changed reaches the model once, at the end of the new message: «Ya no: X → ahora: Y».
 * The agent's skills index (docs/hermes/04-diseno.md §7) is frozen with it: a skill learned mid-conversation reaches
 * the model once as a note inside <contexto> (Hermes Agent's skills_index_delta.py), never as a new prefix.
 */

export interface Snapshot {
  v: 1
  /** What the system prompt carries (frozen). */
  text: string
  /** The latest state the model has been told about (text + corrections already sent). */
  live: string
  /** Memory ids the system prompt carries, never recalled again. */
  ids: string[]
  tools: string
  summaryUntil: number
  at: string
  /** The skills section the system prompt carries (frozen); a snapshot without it is old and is rebuilt once. */
  skills?: string
  /** The last note about skills sent in <contexto> (each note states the whole difference from the prompt). */
  skillsNote?: string
}

/**
 * Minutes a provider keeps a prompt cache nobody reads, as each one documents it (docs/cache-por-proveedor.md):
 * DeepSeek «a few hours to a few days»; OpenAI 5–10 min in memory and about 30 with its extended retention; Groq
 * 2 h; Anthropic and the gateways 5; Gemini 3–5. Past this much silence, refreshing costs nothing extra; before it,
 * a refresh would throw away a prefix the provider still has.
 */
const CACHE_TTL_MIN: Record<string, number> = { deepseek: 180, anthropic: 5, openai: 30, chatgpt: 30, google: 5, xai: 10, venice: 5, groq: 120, openrouter: 5, commandcode: 5, opencode: 5, local: 60 }
const MAX_CORRECTIONS_CHARS = 1500

export function cacheTtlMs(provider: string): number {
  return (CACHE_TTL_MIN[provider] ?? 10) * 60_000
}

/**
 * The memory part of the system prompt, built from the live state. `bank`: what the conversation carries of her bank
 * data; a pinned memory, a rule or a notebook line that carries more is left for one that does (services/bank-context.ts).
 */
export function memorySection(app: App, agent: Agent, opts: { bank?: number } = {}): { text: string; ids: string[] } {
  const bank = bankLevel(opts.bank)
  const pinned = app.memory.core(agent.id, undefined, bank)
  const parts: string[] = []
  // What the agent may see of the person: everything, only the profile, or nothing (its memory_access).
  if (app.memory.seesProfile(agent.id)) {
    const profile = app.memory.profile({ forModel: true }).content.trim()
    parts.push(`# Lo que sabes de tu persona\n(El perfil le habla a tu persona: «tú» y «te» son ella.)\n\n${profile}`)
    const dossierCore = app.dossier?.coreSection(140)
    if (dossierCore) parts.push(dossierCore)
  } else parts.push('# Lo que sabes de tu persona\n(Tu persona decidió que no veas su memoria: trabaja con lo que te diga y con lo tuyo.)')
  if (pinned.length) parts.push(`# Recuerdos fijados por tu persona\n${pinned.map((m) => `- ${m.content}`).join('\n')}`)
  // Its own rules with her («nada de más de 50 € sin preguntarme», «los pedidos, los sábados») hold in every chat and
  // every task it is given, not only when a recall happens to find them (docs/profundidad/03 M4). Never delicate.
  const rules = app.memory.rules(agent.id, undefined, bank).filter((m) => !pinned.some((p) => p.id === m.id))
  if (rules.length) parts.push(`# Tus reglas con tu persona (te las pidió para tu trabajo; aplícalas también en los encargos)\n${rules.map((m) => `- ${m.content}`).join('\n')}`)
  const notes = withoutAuthenticationAnswers(notebookFor(app, agent.id, agent.notes, bank)).trim()
  if (notes) parts.push(`# Tu cuaderno (lo que aprendiste sobre cómo trabajar para tu persona)\n${notes}`)
  return { text: parts.join('\n\n'), ids: [...pinned.map((m) => m.id), ...rules.map((m) => m.id)] }
}

/**
 * «# Tus habilidades» (§7.1): only for an agent with skill_manage. Without skills, the guidance alone; with them,
 * the index (name + when, by category), cut to INDEX_MAX by dropping the descriptions of the least used, never a name.
 * `bank`: what the conversation carries of her bank data; a skill written where more was read shows its name only.
 */
export function skillsSection(app: App, agent: Agent, tools: Tool[], bank = 0): string {
  if (!tools.some((t) => t.name === 'skill_manage')) return ''
  const frame = SKILLS_INDEX_HEAD.length + SKILLS_INDEX_TAIL.length + NAMES_ONLY_NOTE.length + '<habilidades></habilidades>'.length + 8
  const index = app.skills.store.index(agent.id, frame, bank)
  if (!index.count) return SKILLS_GUIDANCE
  return `${SKILLS_INDEX_HEAD}\n\n<habilidades>\n${index.rows}\n</habilidades>${index.namesOnly ? `\n${NAMES_ONLY_NOTE}` : ''}\n\n${SKILLS_INDEX_TAIL}`
}

/**
 * The note for <contexto> when the skills index changed since the prompt was frozen (skills_index_delta.py): by
 * names only (skill_view always reads the current text). Undefined when there is nothing new to say.
 */
function skillsDelta(app: App, agent: Agent, frozen: string, live: string, last: string | undefined, bank: number): string | undefined {
  const before = indexNames(frozen)
  const after = indexNames(live)
  const added = after.filter((n) => !before.includes(n))
  const gone = before.filter((n) => !after.includes(n))
  const description = (skill: { description: string; bank: number } | undefined) => (skill && skill.bank > bank ? `(${BANK_NOT_HERE})` : truncateWords(withoutAuthenticationAnswers(skill?.description ?? '')))
  let note: string
  if (added.length || gone.length) note = skillsDeltaNote(added.map((name) => ({ name, description: description(app.skills.store.live(agent.id, name)) })), gone)
  else if (last && last !== SKILLS_BACK_IN_SYNC) note = SKILLS_BACK_IN_SYNC
  else return undefined
  return note === last ? undefined : note
}

export function toolsKey(tools: Tool[]): string {
  return sha256(tools.map((t) => t.name).join(',')).slice(0, 16)
}

/** The conversation's frozen snapshot (the skill review rebuilds the same system prompt from it). */
export function readSnapshot(app: App, conversationId: string): Snapshot | undefined {
  const raw = app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversationId)?.memory_snapshot
  const s = parseJson<Snapshot | undefined>(raw, undefined)
  if (s && [s.text, s.live, s.skills, s.skillsNote].some(value => typeof value === 'string' && authenticationAnswerIn(value))) return undefined
  return s && s.v === 1 && typeof s.text === 'string' ? s : undefined
}

function writeSnapshot(app: App, conversationId: string, s: Snapshot) {
  app.db.run('UPDATE conversations SET memory_snapshot = ?, snapshot_at = ? WHERE id = ?', JSON.stringify(s), s.at, conversationId)
}

const bare = (line: string) => line.replace(/^[-*]\s+/, '').trim()

function similarity(a: string, b: string) {
  const ta = terms(a)
  const tb = new Set(terms(b))
  if (!ta.length || !tb.size) return 0
  const inter = ta.filter((x) => tb.has(x)).length
  return inter / (ta.length + tb.size - inter)
}

/** Line-level changes between two memory sections, phrased for the model. */
export function corrections(before: string, after: string): string[] {
  // Headings, the frame line and the empty-profile placeholder (_…_) are not facts.
  const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('(El perfil') && !/^_.*_$/.test(l))
  const a = lines(before)
  const b = lines(after)
  const inA = new Set(a)
  const inB = new Set(b)
  const removed = a.filter((l) => !inB.has(l))
  const added = b.filter((l) => !inA.has(l))
  const out: string[] = []
  const used = new Set<number>()
  for (const r of removed) {
    let best = -1
    let score = 0.25
    added.forEach((x, i) => {
      const s = similarity(r, x)
      if (!used.has(i) && s > score) (best = i), (score = s)
    })
    if (best >= 0) {
      used.add(best)
      out.push(`Ya no: ${bare(r)} → ahora: ${bare(added[best]!)}`)
    } else out.push(`Ya no: ${bare(r)}`)
  }
  added.forEach((x, i) => {
    if (!used.has(i)) out.push(`Ahora: ${bare(x)}`)
  })
  return out
}

/**
 * The memory section this turn's system prompt uses, plus corrections to append to the new message once.
 * `lastActivity` is when the conversation last had a message (before this turn). `skills` is the frozen skills section
 * and `skillsNote`, when set, goes once into this turn's <contexto>.
 */
export function freezeMemory(
  app: App,
  conversation: Conversation,
  agent: Agent,
  tools: Tool[],
  lastActivity?: string,
): { text: string; ids: string[]; corrections: string[]; refreshed: boolean; skills: string; skillsNote?: string } {
  const bank = bankCarried(app.db, conversation.id)
  const live = memorySection(app, agent, { bank })
  const liveSkills = skillsSection(app, agent, tools, bank)
  const key = toolsKey(tools)
  const stored = readSnapshot(app, conversation.id)
  const idle = lastActivity ? Date.now() - Date.parse(lastActivity) : Infinity
  const stale = !stored || stored.skills === undefined || stored.tools !== key || stored.summaryUntil !== conversation.summaryUntil || idle > cacheTtlMs(agent.provider)
  const fresh = (): Snapshot => ({ v: 1, text: live.text, live: live.text, ids: live.ids, tools: key, summaryUntil: conversation.summaryUntil, at: now(), skills: liveSkills })
  if (stale) {
    const s = fresh()
    writeSnapshot(app, conversation.id, s)
    return { text: s.text, ids: s.ids, corrections: [], refreshed: true, skills: liveSkills }
  }
  const frozenSkills = stored.skills ?? ''
  const skillsNote = skillsDelta(app, agent, frozenSkills, liveSkills, stored.skillsNote, bank)
  const lastNote = skillsNote ?? stored.skillsNote
  if (stored.live === live.text) {
    if (skillsNote) writeSnapshot(app, conversation.id, { ...stored, skillsNote })
    return { text: stored.text, ids: [...new Set([...stored.ids, ...live.ids])], corrections: [], refreshed: false, skills: frozenSkills, skillsNote }
  }
  // An unpinned memory is still true: only what stopped being true is a correction.
  const stillTrue = (line: string) => app.memory.search(line, { limit: 3 }).some((m) => m.content.trim() === line)
  const changes = corrections(stored.live, live.text).filter((c) => !(c.startsWith('Ya no: ') && !c.includes(' → ahora: ') && stillTrue(c.slice(7))))
  if (changes.join('\n').length > MAX_CORRECTIONS_CHARS) {
    // Too much changed to patch in a note: start over (the cache is lost once).
    const s = fresh()
    writeSnapshot(app, conversation.id, s)
    return { text: s.text, ids: s.ids, corrections: [], refreshed: true, skills: liveSkills }
  }
  writeSnapshot(app, conversation.id, { ...stored, live: live.text, ids: [...new Set([...stored.ids, ...live.ids])], skillsNote: lastNote })
  return { text: stored.text, ids: [...new Set([...stored.ids, ...live.ids])], corrections: changes, refreshed: false, skills: frozenSkills, skillsNote }
}
