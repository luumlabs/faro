import { withoutAuthenticationAnswers } from '../memory/authentication.ts'
import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import { cosine, type Embedder } from '../memory/embeddings.ts'
import { staysOnMac } from '../services/side-providers.ts'
import { log, sha256 } from '../util.ts'
import { parseSkill } from './format.ts'
import type { SkillOp } from './manage.ts'

/*
 * Two skills for the same class of task, said with other words: «resumir-correos» and «resumen-bandeja-entrada» share
 * almost no term (jaccard 0,09), so the lexical filter lets the second one in and the curator never sees the pair. Here
 * the embedder the memory already uses compares what each skill is for — its name, its description and its «Cuándo
 * usarla» — by meaning.
 *
 * Measured with the real bge-m3 on Spanish skills (2026-11-03): true duplicates score 0,72–0,82, and related but
 * different classes (resumir vs responder correos, vuelos vs plan de viaje) 0,66–0,75. No cut separates them, so
 * meaning never blocks on its own: a create at ≥ 0,72 to a live skill is stopped ONCE with that skill's name and
 * «when» (extend it if it is the same class; repeat the create if it is not), and pairs at ≥ 0,70 go to the curator,
 * which reads both. The lexical near-copy filter (manage.ts) still blocks outright. Without an embedder (none
 * connected, the agent thinks on the Mac, her rules keep text home) or within 2,5 s, only the lexical checks run.
 */

export const TWIN_COSINE = 0.72
export const PAIR_COSINE = 0.7

/** What a skill is for, as embedded: its name in words, its description and the start of «Cuándo usarla». */
export function purposeText(skill: { name: string; description: string; content?: string; body?: string }): string {
  let body = skill.body ?? ''
  if (!body && skill.content) {
    try {
      body = parseSkill(skill.content).body
    } catch {
      body = ''
    }
  }
  const lines = withoutAuthenticationAnswers(body).split('\n')
  const at = lines.findIndex((l) => /^##\s+cu[aá]ndo usarla/i.test(l))
  const next = at < 0 ? -1 : lines.findIndex((l, i) => i > at && /^#{1,2}\s/.test(l))
  const when = at < 0 ? '' : lines.slice(at + 1, next < 0 ? undefined : next).join(' ')
  return `${skill.name.replace(/[-._]+/g, ' ')}. ${withoutAuthenticationAnswers(skill.description)} ${when.replace(/\s+/g, ' ').trim().slice(0, 300)}`.trim()
}
const EMBED_TIMEOUT_MS = 2500
const CACHE_MAX = 500

export class SkillVectors {
  private app: App
  /** «model|sha(text)» → vector: a skill's signature is embedded once until it changes. */
  private cache = new Map<string, Float32Array>()
  /** Tests: an embedder in place of the connected one (the side-provider rules still apply). */
  override?: () => Promise<Embedder | undefined>

  constructor(app: App) {
    this.app = app
  }

  /**
   * The memory's embedder (the one the app keeps: memory/embeddings.ts), if this agent's text may go to it: one on the
   * Mac always may; a remote one not for an agent whose text stays on the Mac (services/side-providers.ts).
   */
  private async embedderFor(agentId: string): Promise<Embedder | undefined> {
    const app = this.app
    try {
      const e = this.override ? await this.override() : await app.memoryEmbedder()
      if (!e) return undefined
      if (!e.onDevice && (staysOnMac({ db: app.db, providers: app.providers }, { agentId }) || app.memory.embedPolicy?.(e.model, false).none)) return undefined
      return e
    } catch {
      return undefined
    }
  }

  /** Vectors for these texts (cached), or undefined when there is no embedder or it is slow. */
  async vectors(agentId: string, texts: string[]): Promise<Float32Array[] | undefined> {
    texts = texts.map(withoutAuthenticationAnswers)
    const embedder = await this.embedderFor(agentId)
    if (!embedder || !texts.length) return undefined
    const keys = texts.map((t) => `${embedder.model}|${sha256(t)}`)
    const missing = [...new Set(keys.filter((k) => !this.cache.has(k)))]
    if (missing.length) {
      const wanted = missing.map((k) => texts[keys.indexOf(k)]!)
      let timer: NodeJS.Timeout | undefined
      try {
        const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('lento')), EMBED_TIMEOUT_MS)))
        const got = await Promise.race([embedder.embed(wanted, { timeoutMs: EMBED_TIMEOUT_MS, attempts: 1 }), late])
        if (got.length !== wanted.length) return undefined
        missing.forEach((k, i) => this.cache.set(k, got[i]!))
        while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!)
      } catch (e: any) {
        log.info('skills: embeddings unavailable, lexical checks only:', String(e?.message ?? e).slice(0, 80))
        return undefined
      } finally {
        clearTimeout(timer)
      }
    }
    return keys.map((k) => this.cache.get(k)!)
  }

  /**
   * The creates in a batch that may mean the same as a live skill of this agent (cosine ≥ TWIN_COSINE), except those
   * already warned about in this run (`warned`): name → the live one. Empty without an embedder.
   */
  async twins(agent: Agent, ops: unknown, warned?: Set<string>): Promise<Map<string, { other: string; description: string; score: number }>> {
    const out = new Map<string, { other: string; description: string; score: number }>()
    if (!Array.isArray(ops)) return out
    const drafts: { name: string; text: string }[] = []
    for (const op of ops as SkillOp[]) {
      if (op?.action !== 'create' || typeof op.content !== 'string' || typeof op.name !== 'string' || warned?.has(op.name.trim())) continue
      try {
        const p = parseSkill(op.content)
        drafts.push({ name: op.name.trim(), text: purposeText({ name: p.name, description: p.description, body: p.body }) })
      } catch {}
    }
    if (!drafts.length) return out
    // What a skill written where her bank data was read is for stays off the embedder (services/bank-context.ts).
    const live = this.app.skills.store.list(agent.id).filter((s) => !s.bank && !drafts.some((d) => d.name === s.name))
    if (!live.length) return out
    const texts = [...drafts.map((d) => d.text), ...live.map((s) => purposeText(s))]
    const v = await this.vectors(agent.id, texts)
    if (!v) return out
    drafts.forEach((d, i) => {
      let best: { other: string; description: string; score: number } | undefined
      live.forEach((s, j) => {
        const score = cosine(v[i]!, v[drafts.length + j]!)
        if (score >= TWIN_COSINE && (!best || score > best.score)) best = { other: s.name, description: s.description, score }
      })
      if (best) out.set(d.name, best)
    })
    return out
  }

  /** Pairs of this agent's live skills that mean nearly the same (cosine ≥ PAIR_COSINE), for the curator. */
  async pairs(agent: Agent, skills: { name: string; description: string; content: string }[]): Promise<[string, string, number][]> {
    skills = skills.filter((s) => !this.app.skills.store.live(agent.id, s.name)?.bank)
    if (skills.length < 2) return []
    const v = await this.vectors(agent.id, skills.map((s) => purposeText(s)))
    if (!v) return []
    const out: [string, string, number][] = []
    for (let i = 0; i < skills.length; i++) for (let j = i + 1; j < skills.length; j++) {
      const score = cosine(v[i]!, v[j]!)
      if (score >= PAIR_COSINE) out.push([skills[i]!.name, skills[j]!.name, score])
    }
    return out.sort((a, b) => b[2] - a[2])
  }

  /** Creates already warned about in a foreground run (one warning per name and run). */
  private warnedRuns = new Map<string, Set<string>>()

  warnedIn(runId: string | null | undefined): Set<string> {
    const key = runId ?? 'none'
    let set = this.warnedRuns.get(key)
    if (!set) {
      set = new Set()
      this.warnedRuns.set(key, set)
      while (this.warnedRuns.size > 50) this.warnedRuns.delete(this.warnedRuns.keys().next().value!)
    }
    return set
  }
}
