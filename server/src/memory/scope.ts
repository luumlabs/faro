import type { App } from '../app.ts'
import { log, parseJson } from '../util.ts'
import { containedIn, normalize, terms, type Memory } from './memory.ts'
import { asksToShareWith, CATEGORY_LABEL, clearlyProfile, sensitiveCategory, sensitiveCues, sensitiveTopics } from './sensitive.ts'
import { loadedSkills } from '../skills/leak.ts'
import { herWord } from '../../../shared/her-words.ts'

/*
 * Who knows what, where it is read and passed on. The rule itself (Compartido · Solo de un agente · Sensible) is in
 * memory/sensitive.ts and MemoryService.visibleTo / canSee; this file holds what is built on it:
 *  - scopeLeak: what one agent passes others never repeats a memory a receiver may not know.
 *  - migrateMemoryScopes: existing memories get a scope once, safely.
 */

/**
 * Memory tools whose output or arguments name memories: memory_search (with ids), memory_about (without them), and
 * the ones that save or change one (memory_remember answers with the new id; memory_update is called with it). A
 * memory saved a moment ago is as much «in play» as one recalled (docs/profundidad/03 A3).
 */
const MEMORY_TOOLS = ['memory_search', 'memory_about', 'memory_remember', 'memory_update']

/**
 * The memories that came up in this conversation's window: recalled into its context, carried in its frozen prompt,
 * returned or saved by a memory tool, or named in a memory tool's arguments. `quoted`: what memory tools returned.
 */
export function memoriesInPlay(app: App, conversation: { id: string; summaryUntil: number }): { ids: Set<string>; quoted: string } {
  const ids = new Set(app.conversations.recalledInWindow(conversation as any))
  const snapshot = parseJson<{ ids?: string[] }>(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversation.id)?.memory_snapshot, {})
  for (const x of snapshot.ids ?? []) ids.add(x)
  const quoted = app.db
    .all<{ content: string }>(
      `SELECT content FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name IN (${MEMORY_TOOLS.map(() => '?').join(',')}) AND seq > ? ORDER BY seq DESC LIMIT 60`,
      conversation.id,
      ...MEMORY_TOOLS,
      conversation.summaryUntil,
    )
    .map((r) => r.content)
    .join('\n')
  for (const m of quoted.matchAll(/mem_[a-z0-9]+/g)) ids.add(m[0])
  for (const r of app.db.all<{ tool_calls: string }>("SELECT tool_calls FROM messages WHERE conversation_id = ? AND role = 'assistant' AND tool_calls LIKE '%memory_%' AND seq > ? ORDER BY seq DESC LIMIT 60", conversation.id, conversation.summaryUntil)) {
    for (const c of parseJson<{ name?: string; arguments?: string }[]>(r.tool_calls, [])) if (c.name && MEMORY_TOOLS.includes(c.name)) for (const m of String(c.arguments ?? '').matchAll(/mem_[a-z0-9]+/g)) ids.add(m[0])
  }
  return { ids, quoted }
}

/** Her own words in this conversation's window (shared/her-words.ts). */
function herWords(app: App, conversation: { id: string; summaryUntil: number }): string[] {
  return app.conversations
    .messages(conversation.id, { afterSeq: conversation.summaryUntil })
    .filter(herWord)
    .map((m) => m.content)
}

/**
 * Something delicate never travels between agents unless she asked (docs/profundidad/03 A3): a delicate memory that
 * came up here (recalled, frozen, found, saved a moment ago), or a delicate thing she only said in this conversation
 * («soy celíaca») — the guard used to know only what was recalled. It passes to a receiver she named for that memory
 * (Memoria, or memory_remember share), or one she asked, in her own words here, to know it («compártelo con Compras»,
 * «pídele a Compras que me compre la metformina»). Otherwise the agent passes the need, not the data. Returns why,
 * without quoting it.
 */
export function delicateLeak(app: App, conversation: { id: string; agentId: string; summaryUntil: number }, text: string, receivers: string[] | null): string | undefined {
  const said = terms(text)
  const cues = sensitiveCues(text)
  const topics = sensitiveTopics(text)
  if (!said.length || (!cues.length && !topics.length && !said.length)) return undefined
  const agents = app.agents.list()
  const to = (receivers ?? agents.map((a) => a.id)).filter((x) => x !== conversation.agentId)
  if (!to.length) return undefined
  const words = herWords(app, conversation)
  const names = new Map(agents.map((a) => [a.id, a.name]))
  // She asked, here, that this receiver know it.
  const asked = (receiver: string, about: readonly string[]) => words.some((w) => asksToShareWith(w, names.get(receiver) ?? '', about))
  const label = (c: string | null | undefined) => CATEGORY_LABEL[(c ?? 'otro') as keyof typeof CATEGORY_LABEL]?.toLowerCase() ?? 'un tema delicado'
  const who = (ids: string[]) => ids.map((r) => names.get(r) ?? 'otro agente').join(' y ')

  // 1. A delicate memory that came up here.
  for (const memoryId of memoriesInPlay(app, conversation).ids) {
    let m: Memory
    try {
      m = app.memory.get(memoryId)
    } catch {
      continue // forgotten since
    }
    if (!m.sensitive) continue
    const repeats = containedIn(terms(m.content), said) >= 0.6 || (cues.length > 0 && sensitiveCues(m.content).some((c) => cues.includes(c)))
    if (!repeats) continue
    const blind = to.filter((r) => !(!m.agentId && m.audience?.includes(r)) && !asked(r, m.sensitiveCategory ? [m.sensitiveCategory] : topics))
    if (blind.length) return `repite un dato sensible de tu persona (${label(m.sensitiveCategory)}) que ${who(blind)} no puede saber`
  }

  // 2. Something delicate she said in this conversation, whether or not it was ever kept.
  if (!cues.length) return undefined
  const hers = words.join('\n')
  const herCues = new Set(sensitiveCues(hers))
  const shared = cues.filter((c) => herCues.has(c))
  if (!shared.length) return undefined
  const about = sensitiveTopics(shared.join(' ')).length ? sensitiveTopics(shared.join(' ')) : topics.filter((t) => sensitiveTopics(hers).includes(t))
  const blind = to.filter((r) => !asked(r, about))
  if (blind.length) return `repite algo sensible que tu persona contó aquí (${label(about[0])}) y no pidió que ${who(blind)} lo supiera`
  return undefined
}

/**
 * What one agent passes others (a task's instructions or result, a message, a question, a handoff, a board post)
 * never repeats a memory that came up in this conversation — recalled into its context, carried in its frozen
 * prompt, or returned by a memory tool — that some receiver may not know: one the sender keeps for itself, one she
 * kept for some agents, or a sensitive one (those never travel between agents). Returns why, without quoting it.
 */
export function scopeLeak(app: App, conversationId: string | null, texts: string[], receivers: string[] | null): string | undefined {
  const text = texts.filter(Boolean).join('\n')
  if (!text.trim() || !conversationId) return undefined
  let conversation
  try {
    conversation = app.conversations.get(conversationId)
  } catch {
    return undefined
  }
  const said = terms(text)
  if (!said.length) return undefined
  const to = (receivers ?? app.agents.list().map((a) => a.id)).filter((x) => x !== conversation.agentId)
  if (!to.length) return undefined

  const { ids, quoted } = memoriesInPlay(app, conversation)
  const candidates: Memory[] = []
  for (const memoryId of ids) {
    try {
      candidates.push(app.memory.get(memoryId))
    } catch {
      // Forgotten since: nothing left to repeat.
    }
  }
  // A skill loaded here may carry a preference she kept for this agent only (docs/hermes/04-diseno.md §9.8).
  const skills = loadedSkills(app, conversationId).map((s) => s.text).join('\n')
  if (skills.trim()) {
    const st = terms(skills)
    for (const m of app.memory.list({ agentId: conversation.agentId, limit: 1000 })) {
      const mt = terms(m.content)
      if (!ids.has(m.id) && mt.length >= 2 && containedIn(mt, st) >= 0.75) candidates.push(m)
    }
  }
  // memory_about lists facts without their ids: what the sender sees and the tool output says word for word.
  if (quoted) {
    const plainQuoted = normalize(quoted)
    for (const m of app.memory.list({ agentId: conversation.agentId, limit: 1000 })) {
      if (!ids.has(m.id) && normalize(m.content).length >= 8 && plainQuoted.includes(normalize(m.content))) candidates.push(m)
    }
  }

  const names = new Map(app.agents.list().map((a) => [a.id, a.name]))
  for (const m of candidates) {
    const mt = terms(m.content)
    if (mt.length < 2 || containedIn(mt, said) < 0.6) continue
    // Between agents nothing sensitive travels: no receiver «may know» it here.
    const blind = to.filter((r) => !app.memory.canSee(r, m, { clean: false }))
    if (!blind.length) continue
    if (m.sensitive) return 'repite un recuerdo sensible de tu persona'
    const who = blind.map((r) => names.get(r) ?? 'otro agente').join(' y ')
    const keptFor = m.agentId ? `solo para ${names.get(m.agentId) ?? 'ti'}` : m.audience ? `solo para ${m.audience.map((x) => names.get(x) ?? 'otro agente').join(' y ')}` : 'para tus agentes'
    return `repite un recuerdo que ${who} no puede saber: tu persona lo guardó ${keptFor}`
  }
  return undefined
}

/**
 * Once: every existing memory gets a scope, and nothing is deleted. Sensitive ones (by label, kind or words) stay
 * hers and are kept back by topic. An agent's own stay its own. Of hers, only what is clearly about who she is
 * (her people, places, tastes, routines, name, city, language) stays with all her agents; anything else, when
 * unsure, stays with the main agent only («Solo Faro»); she widens one by asking an agent to share it.
 */
export function migrateMemoryScopes(app: App) {
  migrateScopesV1(app)
  migrateScopesV2(app)
}

/**
 * Once, after the scopes were rebuilt in depth (docs/profundidad/03): existing episodes get the delicate topic their
 * words carry; a delicate memory that was kept as an agent's own (where nobody, not even that agent, could ever know
 * it) becomes hers, kept back by topic; and the profile every agent reads loses the lines that say something no
 * longer shared with all of them, to be rebuilt at the next consolidation. Nothing is deleted.
 */
function migrateScopesV2(app: App) {
  if (app.db.setting('upgrade.memoryScopes.v2', false)) return
  try {
    let episodes = 0
    let mine = 0
    let left = 0
    app.db.tx(() => {
      for (const e of app.db.all<{ id: string; title: string; summary: string; open_loops: string }>("SELECT id, title, summary, open_loops FROM episodes WHERE sensitivity != 'sensitive'")) {
        const topic = sensitiveCategory(`${e.title}\n${e.summary}\n${parseJson<string[]>(e.open_loops, []).join('\n')}`)
        if (topic) (app.db.run("UPDATE episodes SET sensitivity = 'sensitive', sensitive_category = ? WHERE id = ?", topic, e.id), episodes++)
      }
      mine = Number(
        app.db.run("UPDATE memories SET learned_by = COALESCE(learned_by, agent_id), agent_id = NULL, audience = NULL, visibility = NULL, share_with = '[]' WHERE agent_id IS NOT NULL AND sensitivity = 'sensitive'").changes ?? 0,
      )
    })
    // leaveShared marks the profile for a rebuild when it removed a line from it.
    for (const m of app.memory.list({ limit: 5000 }).filter((x) => x.agentId || x.audience || x.sensitive)) left += app.memory.leaveShared(m) ? 1 : 0
    if (episodes || mine || left) log.info(`memory scopes v2: ${episodes} episode(s) marked sensitive, ${mine} delicate memory(ies) made hers, ${left} left what every agent reads`)
  } catch (e: any) {
    log.warn('memory scopes v2:', e.message)
    return
  }
  app.db.setSetting('upgrade.memoryScopes.v2', true)
}

function migrateScopesV1(app: App) {
  if (app.db.setting('upgrade.memoryScopes.v1', false)) return
  try {
    const main = app.agents.main()
    const agentOf = new Map<string, string | null>()
    const conversationAgent = (source: string | null) => {
      const cnv = source?.match(/cnv_[a-z0-9]+/)?.[0]
      if (!cnv) return null
      if (!agentOf.has(cnv)) agentOf.set(cnv, app.db.get<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', cnv)?.agent_id ?? null)
      return agentOf.get(cnv) ?? null
    }
    let shared = 0
    let kept = 0
    let sensitive = 0
    app.db.tx(() => {
      for (const r of app.db.all<{ id: string; agent_id: string | null; kind: string; content: string; sensitivity: string; sensitive_category: string | null; source: string | null; audience: string | null; learned_by: string | null }>(
        'SELECT id, agent_id, kind, content, sensitivity, sensitive_category, source, audience, learned_by FROM memories',
      )) {
        const learnedBy = r.learned_by ?? r.agent_id ?? conversationAgent(r.source)
        const topic = sensitiveCategory(r.content, r.kind)
        if (r.sensitivity === 'sensitive' || topic) {
          app.db.run("UPDATE memories SET sensitivity = 'sensitive', sensitive_category = COALESCE(sensitive_category, ?), learned_by = ? WHERE id = ?", topic ?? 'otro', learnedBy, r.id)
          sensitive++
          continue
        }
        if (r.agent_id || r.audience) {
          app.db.run('UPDATE memories SET learned_by = ? WHERE id = ?', learnedBy, r.id)
          continue
        }
        if (clearlyProfile(r.content, r.kind) || !main) {
          app.db.run('UPDATE memories SET learned_by = ? WHERE id = ?', learnedBy, r.id)
          shared++
        } else {
          app.db.run('UPDATE memories SET audience = ?, learned_by = ? WHERE id = ?', JSON.stringify([main.id]), learnedBy, r.id)
          kept++
        }
      }
    })
    if (shared || kept || sensitive) log.info(`memory scopes: ${shared} shared with every agent, ${kept} kept for ${main?.name ?? 'the main agent'}, ${sensitive} sensitive`)
  } catch (e: any) {
    log.warn('memory scopes:', e.message)
    return
  }
  app.db.setSetting('upgrade.memoryScopes.v1', true)
}
