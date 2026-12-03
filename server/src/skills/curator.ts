import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import { log } from '../util.ts'
import { SKILL_SOFT_CAP, byteSize, compactSkillContent, duplicateRules, jaccard, parseSkill, signatureTerms } from './format.ts'
import { herLines } from './manage.ts'
import { activityOf, type Skill } from './store.ts'
import { bounded } from './review.ts'

/*
 * The weekly curator, after Hermes Agent's agent/curator.py (MIT, © 2025 Nous Research). Phase 1 needs no model: what
 * the agent learned on its own and nobody used for 14 days is marked stale, archived at 30 (100 once used twice:
 * monthly and quarterly chores). Phase 2 is the consolidation pass (on here, off in Hermes, because she asked for
 * duplicates to be merged); its prompt and lists are built here, the loop runs in skills/index.ts. Like Hermes, it only
 * ever archives what the review or the curator wrote (`origin`), never what the agent saved in a conversation with her;
 * and never deletes.
 */

const DAY = 86_400_000
/**
 * At most this many archived per agent and pass, oldest first (not in Hermes; its issue #146753: a clock jump archived
 * a whole library).
 */
const ARCHIVE_PER_PASS = 10

export interface PhaseOne {
  stale: number
  archived: number
  reactivated: number
}

const MANAGED = new Set(['review', 'curator'])

/** What the curator may archive: learned on its own (a review or an umbrella), not what she taught. */
export const managed = (s: Pick<Skill, 'origin' | 'taught'>) => MANAGED.has(s.origin) && !s.taught

/** A skill long enough to slim on its own: the SKILL.md is read whole every time it is loaded. */
export const LONG_SKILL = SKILL_SOFT_CAP
/** Or grown this much since its creation or last consolidation. */
export const GROWN = 0.5

function sizeOf(app: App, s: Skill): number {
  return app.skills.store.size(s.id)
}

function byteSizeOf(app: App, s: Skill): number {
  return byteSize(app.skills.store.text(s.id))
}

/** Long, or grown by half since the last consolidation. */
export function overgrown(app: App, s: Skill): boolean {
  const size = sizeOf(app, s)
  const bytes = byteSizeOf(app, s)
  return Math.max(size, bytes) > LONG_SKILL || (s.baseSize > 0 && size > s.baseSize * (1 + GROWN) && size - s.baseSize > 600)
}

export interface LibraryMetrics {
  liveCount: number
  totalBytes: number
  avgBytes: number
  maxBytes: number
  overSoftCapCount: number
  unusedCount: number
  duplicateSkillsCount: number
}

/** Returns size, soft-cap, duplication, and 0-use metrics for an agent's live skill library. */
export function libraryMetrics(app: App, agentId: string): LibraryMetrics {
  const live = app.skills.store.list(agentId)
  if (!live.length) {
    return { liveCount: 0, totalBytes: 0, avgBytes: 0, maxBytes: 0, overSoftCapCount: 0, unusedCount: 0, duplicateSkillsCount: 0 }
  }
  let totalBytes = 0
  let maxBytes = 0
  let overSoftCapCount = 0
  let unusedCount = 0
  let duplicateSkillsCount = 0
  for (const s of live) {
    const b = byteSizeOf(app, s)
    totalBytes += b
    if (b > maxBytes) maxBytes = b
    if (b > SKILL_SOFT_CAP || sizeOf(app, s) > SKILL_SOFT_CAP) overSoftCapCount++
    if (s.useCount === 0) unusedCount++
    let body = s.content
    try {
      body = parseSkill(s.content).body
    } catch {}
    if (duplicateRules(body).length > 0) duplicateSkillsCount++
  }
  return {
    liveCount: live.length,
    totalBytes,
    avgBytes: Math.round(totalBytes / live.length),
    maxBytes,
    overSoftCapCount,
    unusedCount,
    duplicateSkillsCount,
  }
}

export interface CompactionSummary {
  compacted: number
  savedBytes: number
  skills: string[]
}

/**
 * Lossless deterministic compaction for an agent's live unpinned skills: removes trailing noise and exact duplicate
 * rules without inventing prose or dropping any unique line from «## Lo que pidió ella». Records an undoable
 * `'compact'` ledger entry without bumping `last_patched_at`.
 */
export function compactAgentSkills(app: App, agent: Agent): CompactionSummary {
  const store = app.skills.store
  const out: CompactionSummary = { compacted: 0, savedBytes: 0, skills: [] }
  for (const s of store.list(agent.id).filter((sk) => !sk.pinned)) {
    const res = compactSkillContent(s.content)
    if (!res.changed || res.savedBytes <= 0) continue
    let parsed
    try {
      parsed = parseSkill(res.content)
    } catch {
      continue
    }
    const beforeHer = herLines(s.content)
    const afterHer = herLines(res.content)
    if (beforeHer.length !== afterHer.length || beforeHer.some((l, i) => l !== afterHer[i])) continue
    app.db.tx(() => {
      const before = store.version(s.id)
      store.setContent(s.id, {
        content: res.content,
        title: parsed.title,
        description: parsed.description,
        sensitiveCategory: s.sensitiveCategory,
      })
      store.event({
        skill: s,
        actor: 'curator',
        action: 'compact',
        before,
        after: store.version(s.id),
        note: `-${res.savedBytes} B${res.removedDuplicates ? ` · -${res.removedDuplicates} duplicadas` : ''}`,
      })
    })
    out.compacted++
    out.savedBytes += res.savedBytes
    out.skills.push(s.name)
  }
  return out
}

function unusedClock(s: Skill): string {
  // Never-used skills age from creation (or last restore/unarchive use mark) rather than background patch timestamps.
  if (s.useCount !== 0) return activityOf(s)
  const created = Date.parse(s.createdAt) || 0
  const used = s.lastUsedAt ? Date.parse(s.lastUsedAt) || 0 : 0
  return used > created ? s.lastUsedAt! : s.createdAt
}

/** Phase 1 (apply_automatic_transitions, agent/curator.py L209-263), for one agent at `now`. */
export function phaseOne(app: App, agent: Agent, now: Date): PhaseOne {
  const store = app.skills.store
  const staleDays = bounded(app.db, 'skills.curator.staleAfterDays', 14)
  const archiveDays = bounded(app.db, 'skills.curator.archiveAfterDays', 30)
  const rawUnused = app.db.setting<unknown>('skills.curator.unusedArchiveAfterDays', archiveDays)
  const unusedArchiveDays = typeof rawUnused === 'number' && Number.isInteger(rawUnused) && rawUnused >= 1 ? rawUnused : archiveDays
  const routines = new Set(app.db.all<{ id: string }>('SELECT id FROM tasks').map((r) => r.id))
  const managedLive = store.list(agent.id).filter((s) => managed(s) && !s.pinned)
  const out: PhaseOne = { stale: 0, archived: 0, reactivated: 0 }
  const due: Skill[] = []
  const t = now.getTime()
  const passAt = now.toISOString()
  for (const s of managedLive) {
    // A routine uses it, enabled or paused (Hermes: a cron job names it, even paused).
    if (s.routines.some((r) => routines.has(r))) continue
    const anchor = Date.parse(unusedClock(s))
    const archiveAfter = s.useCount === 0 ? unusedArchiveDays : s.useCount >= 2 ? Math.max(archiveDays, 100) : archiveDays
    const fresh = anchor > t - staleDays * DAY
    if (s.useCount === 0 && fresh) {
      // Never used and young: left alone.
      if (s.state === 'stale') reactivate(app, s, out)
      continue
    }
    if (anchor <= t - archiveAfter * DAY) due.push(s)
    else if (!fresh && s.state === 'active') markStale(app, s, out, passAt)
    else if (fresh && s.state === 'stale') reactivate(app, s, out)
  }
  // Keep the first observation only for a suspect batch. A skill that first goes stale normally on
  // day 29 still archives on day 30, while pinning most of a suspect batch cannot release the rest.
  const observationKey = `skills.curator.archiveObservations:${agent.id}`
  type Observation = { at: number; activity: string; uses: number }
  const previous = app.db.setting<Record<string, Observation> | null>(observationKey, null) ?? {}
  const pending: Record<string, Observation> = {}
  due.sort((a, b) => unusedClock(a).localeCompare(unusedClock(b)))
  // Many coming due at once may be a clock that jumped rather than disuse: then only those already stale before this
  // pass go (a pass marked them on an earlier date), and the rest are marked stale now. A clock put right makes them
  // fresh again; real disuse archives them next week. Never «none for good»: a library she mostly stopped using
  // still gets tidied.
  const limit = Math.max(3, Math.floor(managedLive.length / 2))
  const jumped = due.length > limit
  if (jumped) log.warn(`skills curator: ${agent.id} would archive ${due.length} of ${managedLive.length} skills at once; only those already stale are archived this pass`)
  const interval = bounded(app.db, 'skills.curator.intervalHours', 168) * 3_600_000
  const archive = due.filter(s => {
    const prior = previous[s.id]
    if (!prior && !jumped) return true
    const activity = unusedClock(s)
    const sameUse = prior?.activity === activity && prior.uses === s.useCount
    // A real use cancels the old observation. When the clock moves backwards but the skill is still
    // due, measure from the corrected time instead of waiting for the old, possibly distant date.
    let at = t
    if (sameUse && Number.isFinite(prior.at)) at = Math.min(t, prior.at)
    else if (!prior && s.state === 'stale') {
      const lastMark = Date.parse(s.updatedAt)
      if (Number.isFinite(lastMark)) at = Math.min(t, lastMark)
    }
    if (t - at >= interval) return true
    pending[s.id] = { at, activity, uses: s.useCount }
    return false
  }).slice(0, ARCHIVE_PER_PASS)
  // Persist the guard before transitioning an active skill to stale. An interrupted or repeated pass
  // must not mistake its own first observation for an independent confirmation.
  if (Object.keys(pending).length) app.db.setSetting(observationKey, pending)
  else if (Object.keys(previous).length) app.db.run('DELETE FROM settings WHERE key = ?', observationKey)
  for (const s of archive) {
    app.db.tx(() => {
      const before = store.version(s.id)
      store.archive(s.id, 'curator')
      store.event({ skill: s, actor: 'curator', action: 'archive', before, after: store.version(s.id), note: 'sin uso' })
    })
    out.archived++
  }
  for (const s of due) if (!archive.includes(s) && s.state === 'active') markStale(app, s, out, passAt)
  return out
}

function markStale(app: App, s: Skill, out: PhaseOne, at: string) {
  app.db.tx(() => {
    app.skills.store.setState(s.id, 'stale', at)
    app.skills.store.event({ skill: s, actor: 'curator', action: 'stale' })
  })
  out.stale++
}

function reactivate(app: App, s: Skill, out: PhaseOne) {
  app.db.tx(() => {
    app.skills.store.setState(s.id, 'active')
    app.skills.store.event({ skill: s, actor: 'curator', action: 'active' })
  })
  out.reactivated++
}

/**
 * Whether phase 2 has anything to do for this agent: two or more live skills she did not pin, one of them the
 * agent's own learning — or one skill that is long or grew by half since its last consolidation (a lone skill
 * that only grows gets slimmed too) — and something written by a review or a conversation since its last
 * consolidation (or a pass that was cut and is still pending).
 */
export function needsConsolidation(app: App, agent: Agent, since: string | undefined, pending: boolean): boolean {
  const live = app.skills.store.list(agent.id).filter((s) => !s.pinned)
  const merge = live.length >= 2 && live.some((s) => MANAGED.has(s.origin))
  const slim = live.some((s) => overgrown(app, s))
  if (!merge && !slim) return false
  if (pending) return true
  return !!app.db.get(
    "SELECT 1 FROM skill_events WHERE agent_id = ? AND actor IN ('review','turn') AND action IN ('create','patch','write_file') AND created_at > ? LIMIT 1",
    agent.id,
    since ?? '',
  )
}

const ORIGIN_WORDS: Record<string, string> = { review: 'revisión', curator: 'conservador', turn: 'conversación' }

/** One line per skill, like _render_candidate_list (agent/curator.py L834-863), with its size and growth. */
function line(app: App, s: Skill, routines: Set<string>): string {
  const size = sizeOf(app, s)
  const bytes = byteSizeOf(app, s)
  const grown = s.baseSize > 0 && size > s.baseSize ? ` (+${Math.round(((size - s.baseSize) / s.baseSize) * 100)} % desde la última reorganización)` : ''
  let body = s.content
  try {
    body = parseSkill(s.content).body
  } catch {}
  const dups = duplicateRules(body).length
  const dupTag = dups > 0 ? ` · duplicadas=${dups}` : ''
  return `- ${s.name} · origen=${s.taught ? 'enseñada por ella' : (ORIGIN_WORDS[s.origin] ?? s.origin)} · estado=${s.state === 'stale' ? 'en desuso' : 'activa'} · rutina=${s.routines.some((r) => routines.has(r)) ? 'sí' : 'no'} · usos=${s.useCount} · parches=${s.patchCount} · tamaño=${size} (${bytes} B)${grown}${dupTag} · larga=${overgrown(app, s) ? 'sí' : 'no'} · última actividad=${activityOf(s).slice(0, 10)}`
}

/**
 * The lists the curator reads: candidates (what it may archive once merged), the others (saved in a conversation
 * with her: it may extend them and use them as umbrellas, never archive them), and the 10 most alike pairs by
 * signature (not in Hermes; PR #75292). Pinned skills are in no list.
 */
export async function curatorLists(app: App, agent: Agent): Promise<{ candidates: string[]; others: string[]; pairs: string[] }> {
  const routines = new Set(app.db.all<{ id: string }>('SELECT id FROM tasks').map((r) => r.id))
  const live = app.skills.store.list(agent.id).filter((s) => !s.pinned)
  const candidates = live.filter((s) => managed(s))
  const others = live.filter((s) => !managed(s))
  const sigs = new Map(live.map((s) => [s.name, signatureTerms(s)]))
  const scores = new Map<string, [string, string, number]>()
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const score = jaccard(sigs.get(live[i]!.name)!, sigs.get(live[j]!.name)!)
      if (score >= 0.3) scores.set(`${live[i]!.name}|${live[j]!.name}`, [live[i]!.name, live[j]!.name, score])
    }
  }
  // By meaning too: «resumir-correos» and «resumen-bandeja-entrada» share almost no word.
  for (const [a, b, score] of await app.skills.vectors.pairs(agent, live).catch(() => [] as [string, string, number][])) {
    const key = live.findIndex((s) => s.name === a) < live.findIndex((s) => s.name === b) ? `${a}|${b}` : `${b}|${a}`
    const had = scores.get(key)
    if (!had || had[2] < score) scores.set(key, [a, b, score])
  }
  const pairs = [...scores.values()].sort((a, b) => b[2] - a[2])
  return {
    candidates: candidates.map((s) => line(app, s, routines)),
    others: others.map((s) => line(app, s, routines)),
    pairs: pairs.slice(0, 10).map(([a, b, n]) => `- ${a} ↔ ${b} (${n.toFixed(2).replace('.', ',')})`),
  }
}
