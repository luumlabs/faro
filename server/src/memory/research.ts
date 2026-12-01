import type { App } from '../app.ts'
import { id as makeId, log, now, truncate } from '../util.ts'
import { DOSSIER_DOMAINS, type DossierDomain, type DossierLayer } from './dossier.ts'
import { memoryCategory } from './organization.ts'
import { parseJsonLoose } from './reflect.ts'

export interface ResearchResult {
  runId: string
  opsCount: number
  deterministicOps: number
  llmOps: number
  expired: number
  embedded: number
  summary: string
}

const RESEARCH_SYSTEM_PROMPT = `Eres el módulo de investigación interna diaria de Faro sobre su persona (Sleep-Time Compute).
Tu trabajo es conectar puntos entre los hechos, episodios y ramas recientes para mantener un Dossier Vivo estructurado y fiel a la realidad.

Reglas estrictas:
1. NUNCA inventes hechos ni psicologices a la persona. Toda operación DEBE incluir evidence_ids reales sacados exactamente de los IDs recibidos en la entrada.
2. Si detectas un patrón incipiente que solo aparece una vez, usa layer: 4 (hipótesis en cuarentena), domain: "hypothesis". Nunca lo promuevas a capa 1 o 2 todavía.
3. Usa layer: 1 solo para identidad/reglas muy estables; layer: 2 para proyectos activos, preferencias operativas, metas y relaciones; layer: 3 para el pulso de los últimos 7–14 días (qué está haciendo esta semana y qué dejó abierto).
4. Nunca incluyas secretos, contraseñas, saldos bancarios ni detalles médicos/financieros sensibles crudos.
5. Si algo cambió respecto a un nodo existente del dossier, usa op: "invalidate" sobre ese node_id y crea el nuevo nodo actualizado.
6. Conecta nodos relacionados con op: "edge" (relation: "works_on" | "prefers" | "related_to" | "involves_person" | "depends_on" | "evolved_into").

Responde SOLO con JSON válido con esta forma:
{"summary":"1 frase breve del avance","ops":[{"op":"upsert","domain":"projects|work|preferences|people|goals|routines|interests|pulse|identity|hypothesis","layer":2,"title":"...","summary":"...","confidence":0.75,"evidence_ids":["mem_..."]},{"op":"invalidate","node_id":"dos_..."},{"op":"edge","from_title":"...","to_title":"...","relation":"works_on","evidence_ids":["mem_..."]}]}`

function mapCategoryToDomain(cat: string): DossierDomain {
  switch (cat) {
    case 'about': return 'identity'
    case 'work': return 'work'
    case 'preferences':
    case 'instructions': return 'preferences'
    case 'people':
    case 'pets': return 'people'
    case 'goals': return 'goals'
    case 'routines': return 'routines'
    case 'technology':
    case 'organizations': return 'projects'
    case 'events': return 'pulse'
    default: return 'interests'
  }
}

/**
 * Daily User Research Service (Sleep-Time Compute).
 *
 * Advances an internal structured research dossier about the user on a daily schedule
 * (or on demand), combining:
 * 1. Deterministic evidence-backed projection (always works offline, zero hallucination)
 * 2. Optional LLM cross-episode synthesis within budget (strictly citation-validated)
 * 3. Decay of stale pulse items (>14d) and unconfirmed hypotheses (>21d)
 * 4. Automatic vector embedding of updated dossier nodes
 */
export class UserResearchService {
  private app: App
  private running: Promise<ResearchResult> | null = null

  constructor(app: App) {
    this.app = app
  }

  /** Called from daily consolidation; runs at most once per calendar day unless forced. */
  async maybeRunDaily(at = new Date()): Promise<ResearchResult | null> {
    const last = this.app.db.setting<string>('dossier.lastResearchAt', '')
    const today = at.toISOString().slice(0, 10)
    if (last && last.slice(0, 10) === today) return null
    return this.runNow({ force: false })
  }

  runNow(opts: { force?: boolean; useModel?: boolean } = {}): Promise<ResearchResult> {
    if (this.running) return this.running
    this.running = this.execute(opts).finally(() => {
      this.running = null
    })
    return this.running
  }

  private async execute(opts: { force?: boolean; useModel?: boolean }): Promise<ResearchResult> {
    const app = this.app
    const db = app.db
    const runId = makeId('res')
    const startedAt = now()
    const since = opts.force ? '1970-01-01T00:00:00.000Z' : db.setting<string>('dossier.lastResearchAt', '1970-01-01T00:00:00.000Z')

    // Recover stale 'running' rows abandoned by a prior crash/restart (>15 min old).
    const staleBefore = new Date(Date.now() - 15 * 60_000).toISOString()
    db.run(
      "UPDATE user_research_runs SET status = 'failed', finished_at = ?, error = 'interrupted' WHERE status = 'running' AND started_at < ?",
      startedAt,
      staleBefore,
    )

    db.run(
      'INSERT INTO user_research_runs (id, started_at, status, inputs_json) VALUES (?, ?, ?, ?)',
      runId,
      startedAt,
      'running',
      JSON.stringify({ since, force: !!opts.force }),
    )

    try {
      // 1. Gather safe, non-sensitive, non-bank inputs (respecting privacy & tombstones).
      const allMemories = app.memory
        .list({ limit: 400, forModel: true })
        .filter((m) => !m.sensitive && !m.bank)
      const recentMemories = allMemories.filter((m) => m.updatedAt >= since)
      const entities = app.memory.entities()
      const entityById = new Map(entities.map((e) => [e.id, e]))

      const pulseCutoff = new Date(Date.now() - 14 * 86_400_000).toISOString()
      // Exclude bank-exposed and incognito episodes so financial/private chats never bleed into Layer 3 pulse, and
      // those of chats that read outside content (a web page, a mail): the pulse goes into every clean chat's
      // <contexto>, so what a page said must never reach it this way (recallEpisode keeps it out the same way).
      const episodes = db.all<{ id: string; title: string; summary: string; open_loops: string; ended_at: string; sensitivity: string }>(
        `SELECT e.id, e.title, e.summary, e.open_loops, e.ended_at, e.sensitivity
         FROM episodes e
         JOIN conversations c ON c.id = e.conversation_id
         WHERE e.ended_at >= ? AND e.sensitivity = 'normal' AND c.incognito = 0 AND c.bank = 0 AND c.tainted = 0
         ORDER BY e.ended_at DESC LIMIT 25`,
        pulseCutoff,
      )

      const validEvidenceIds = new Set<string>([
        ...allMemories.map((m) => m.id),
        ...episodes.map((e) => e.id),
      ])

      // Include active branch summaries if available (Phase 2).
      const activeBranches = db.all<{ conversation_id: string; topic_summary: string; open_loops_json: string; updated_at: string }>(
        `SELECT bm.conversation_id, bm.topic_summary, bm.open_loops_json, bm.updated_at
         FROM branch_meta bm JOIN conversations c ON c.id = bm.conversation_id
         WHERE bm.status = 'active' AND c.incognito = 0 AND c.bank = 0 AND c.tainted = 0 AND bm.topic_summary != ''
         ORDER BY bm.last_routed_at DESC LIMIT 12`,
      )
      for (const b of activeBranches) validEvidenceIds.add(b.conversation_id)

      let deterministicOps = 0
      const createdNodeByTitle = new Map<string, string>()

      // 2. Deterministic synthesis (offline-safe, zero-hallucination baseline):
      // 2a. Aggregate memories per entity so multiple facts about one person enrich rather than overwrite each other.
      const entityGroups = new Map<
        string,
        {
          domain: DossierDomain
          layer: DossierLayer
          title: string
          facts: string[]
          confidence: number
          evidenceIds: string[]
          day: string
          validFrom: string
        }
      >()
      for (const m of allMemories) {
        if (m.confidence < 0.65 && !m.pinned && m.origin !== 'user_ui') continue
        const subject = m.subjectId ? entityById.get(m.subjectId) : undefined
        const cat = memoryCategory(m, subject)
        if (cat === 'finance' || cat === 'health') continue
        const domain = mapCategoryToDomain(cat)
        const isCore = (m.pinned || m.importance >= 4) && m.volatility === 'stable' && (domain === 'identity' || domain === 'preferences' || domain === 'people')
        const isPulse = m.volatility === 'volatile' && m.updatedAt >= pulseCutoff
        const layer: DossierLayer = isCore ? 1 : isPulse ? 3 : 2
        if (subject) {
          const title = `${subject.name}${subject.relation ? ` (${subject.relation})` : ''}`
          const gKey = `${isPulse ? 'pulse' : domain}:${title.toLowerCase()}`
          const existing = entityGroups.get(gKey)
          if (existing) {
            if (!existing.facts.includes(m.content) && existing.facts.length < 5) existing.facts.push(m.content)
            existing.evidenceIds.push(m.id)
            existing.confidence = Math.max(existing.confidence, m.confidence)
            if (layer < existing.layer) existing.layer = layer
            if (m.updatedAt.slice(0, 10) > existing.day) existing.day = m.updatedAt.slice(0, 10)
          } else {
            entityGroups.set(gKey, {
              domain: isPulse ? 'pulse' : domain,
              layer,
              title,
              facts: [m.content],
              confidence: m.confidence,
              evidenceIds: [m.id],
              day: m.updatedAt.slice(0, 10),
              validFrom: m.validFrom ?? m.createdAt,
            })
          }
          continue
        }
        const node = app.dossier.upsertNode({
          domain: isPulse ? 'pulse' : domain,
          layer,
          title: truncate(m.content, 60),
          summary: m.content,
          confidence: m.confidence,
          evidenceIds: [m.id],
          day: m.updatedAt.slice(0, 10),
          origin: 'deterministic',
          validFrom: m.validFrom ?? m.createdAt,
          validTo: m.validTo ?? null,
        })
        if (node) {
          deterministicOps++
          createdNodeByTitle.set(node.title.toLowerCase(), node.id)
        }
      }
      for (const g of entityGroups.values()) {
        const node = app.dossier.upsertNode({
          domain: g.domain,
          layer: g.layer,
          title: g.title,
          summary: truncate(g.facts.join(' · '), 780),
          confidence: g.confidence,
          evidenceIds: g.evidenceIds,
          day: g.day,
          origin: 'deterministic',
          validFrom: g.validFrom,
        })
        if (node) {
          deterministicOps++
          createdNodeByTitle.set(node.title.toLowerCase(), node.id)
        }
      }

      // 2b. Recent episodes with open loops or summaries → Layer 3 (Living Pulse 7-14d)
      for (const ep of episodes.slice(0, 8)) {
        let loops: string[] = []
        try {
          loops = JSON.parse(ep.open_loops || '[]')
        } catch {
          loops = []
        }
        const summary = loops.length ? `${truncate(ep.summary.replace(/\s+/g, ' '), 220)} Pendiente: ${loops.slice(0, 3).join('; ')}` : truncate(ep.summary.replace(/\s+/g, ' '), 280)
        if (!summary.trim()) continue
        const node = app.dossier.upsertNode({
          domain: 'pulse',
          layer: 3,
          title: truncate(ep.title || 'Actividad reciente', 70),
          summary,
          attributes: { openLoops: loops },
          confidence: 0.78,
          evidenceIds: [ep.id],
          day: ep.ended_at.slice(0, 10),
          origin: 'deterministic',
        })
        if (node) {
          deterministicOps++
          createdNodeByTitle.set(node.title.toLowerCase(), node.id)
        }
      }

      // 2c. Connect related nodes sharing entities / terms (lightweight graph edges)
      const liveNodes = app.dossier.list({ includeInvalidated: false, limit: 200 })
      for (const node of liveNodes) createdNodeByTitle.set(node.title.toLowerCase(), node.id)
      const peopleNodes = liveNodes.filter((n) => n.domain === 'people')
      const projectNodes = liveNodes.filter((n) => n.domain === 'projects' || n.domain === 'work' || n.domain === 'pulse')
      for (const p of peopleNodes) {
        const firstName = p.title.split(/[\s(]/)[0]?.trim() ?? ''
        if (firstName.length < 3) continue
        const escaped = firstName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const wordRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu')
        for (const pr of projectNodes) {
          if (pr.id === p.id) continue
          if (wordRe.test(`${pr.title} ${pr.summary}`)) {
            if (app.dossier.addEdge(pr.id, p.id, 'involves_person', 1.2, [...pr.evidenceIds.slice(0, 2), ...p.evidenceIds.slice(0, 2)])) {
              deterministicOps++
            }
          }
        }
      }

      // 3. Optional LLM deep synthesis (respects pause, OAuth background restriction, and autonomous spend caps)
      let llmOps = 0
      let llmSummary = ''
      const main = app.agents.main()
      if (
        opts.useModel !== false &&
        main &&
        !app.runtime.isPaused() &&
        app.memory.budgetLeft() > 0 &&
        !app.providers.budget.aloneHeld(main.id) &&
        (recentMemories.length >= 2 || episodes.length >= 1 || activeBranches.length >= 1)
      ) {
        const chosen = app.reflection.model(main, false)
        const status = app.providers.list().find((p) => p.id === chosen.provider && p.enabled && p.configured)
        if (status && !app.providers.backgroundUseBlocked(chosen.provider)) {
          const payload = {
            existing_nodes: liveNodes.slice(0, 40).map((n) => ({ id: n.id, domain: n.domain, layer: n.layer, title: n.title, summary: truncate(n.summary, 140) })),
            new_memories: recentMemories.slice(0, 40).map((m) => ({ id: m.id, kind: m.kind, content: m.content, volatility: m.volatility })),
            recent_episodes: episodes.slice(0, 10).map((e) => ({ id: e.id, title: e.title, summary: truncate(e.summary, 300), open_loops: e.open_loops })),
            active_branches: activeBranches.map((b) => ({ id: b.conversation_id, summary: truncate(b.topic_summary, 240) })),
          }
          try {
            const provider = app.providers.get(chosen.provider)
            const cfg = await app.providers.config(chosen.provider)
            let replyText = ''
            let callCostUsd = 0
            for await (const ev of provider.chat(
              {
                model: chosen.model,
                system: RESEARCH_SYSTEM_PROMPT,
                messages: [{ role: 'user', content: JSON.stringify(payload) }],
                tools: [],
                reasoning: 'off',
                cacheKey: 'memory',
                userId: app.installId,
                agentId: main.id,
                background: true,
                alone: true,
                maxTokens: 1200,
                signal: AbortSignal.timeout(60_000),
              },
              cfg,
            )) {
              if (ev.type === 'text') replyText += ev.delta
              if (ev.type === 'done' && ev.usage) {
                const u = ev.usage
                if (typeof u.costUsd === 'number') callCostUsd = u.costUsd
                else {
                  const p = (await app.providers.modelInfo(chosen.provider, chosen.model))?.pricing ?? { input: 1, cachedInput: 0.1, output: 4 }
                  const fresh = Math.max(0, u.input - u.cachedInput)
                  callCostUsd = (fresh * (p.input ?? 1) + u.cachedInput * (p.cachedInput ?? p.input ?? 1) + u.output * (p.output ?? 4)) / 1_000_000
                }
              }
            }
            if (callCostUsd > 0) {
              app.memory.addSpend(callCostUsd)
              db.run('UPDATE user_research_runs SET cost_usd = cost_usd + ? WHERE id = ?', callCostUsd, runId)
            }
            const parsed = parseJsonLoose(replyText)
            if (typeof parsed?.summary === 'string') llmSummary = parsed.summary.trim().slice(0, 240)
            const ops = Array.isArray(parsed?.ops) ? parsed.ops.slice(0, 25) : []
            for (const op of ops) {
              if (!op || typeof op !== 'object') continue
              if (op.op === 'invalidate' && typeof op.node_id === 'string') {
                if (app.dossier.invalidateNode(op.node_id)) llmOps++
              } else if (op.op === 'upsert' && typeof op.title === 'string' && typeof op.summary === 'string') {
                const cited = (Array.isArray(op.evidence_ids) ? op.evidence_ids : []).filter((eid: unknown): eid is string => typeof eid === 'string' && validEvidenceIds.has(eid))
                if (!cited.length) continue // Strict anti-hallucination guard: no real citation = rejected.
                const domain: DossierDomain = DOSSIER_DOMAINS.includes(op.domain) ? op.domain : 'projects'
                const rawLayer = Number(op.layer)
                const layer: DossierLayer = rawLayer === 1 || rawLayer === 2 || rawLayer === 3 || rawLayer === 4 ? rawLayer : 4
                const node = app.dossier.upsertNode({
                  domain,
                  layer,
                  title: op.title,
                  summary: op.summary,
                  confidence: typeof op.confidence === 'number' ? op.confidence : undefined,
                  evidenceIds: cited,
                  origin: 'research',
                })
                if (node) {
                  createdNodeByTitle.set(node.title.toLowerCase(), node.id)
                  llmOps++
                }
              } else if (op.op === 'edge' && typeof op.from_title === 'string' && typeof op.to_title === 'string' && typeof op.relation === 'string') {
                const fromId = createdNodeByTitle.get(op.from_title.toLowerCase())
                const toId = createdNodeByTitle.get(op.to_title.toLowerCase())
                const cited = (Array.isArray(op.evidence_ids) ? op.evidence_ids : []).filter((eid: unknown): eid is string => typeof eid === 'string' && validEvidenceIds.has(eid))
                if (fromId && toId && cited.length && app.dossier.addEdge(fromId, toId, op.relation, 1, cited)) {
                  llmOps++
                }
              }
            }
          } catch (e: any) {
            log.warn('daily user research LLM pass skipped:', e?.message ?? e)
          }
        }
      }

      // 4. Decay stale pulse items (>14d) and unconfirmed Layer 4 hypotheses (>21d)
      const hypCutoff = new Date(Date.now() - 21 * 86_400_000).toISOString()
      const stale = app.dossier
        .list({ includeInvalidated: false, limit: 400 })
        .filter((n) => n.origin !== 'user_ui' && ((n.layer === 3 && n.updatedAt < pulseCutoff) || (n.layer === 4 && n.confirmations < 2 && n.updatedAt < hypCutoff)))
      let expired = 0
      for (const n of stale) {
        if (app.dossier.invalidateNode(n.id)) expired++
      }

      // 5. Embed updated dossier nodes
      let embedded = 0
      try {
        const embedder = await app.memoryEmbedder()
        embedded = await app.dossier.embedPending(embedder, 48)
      } catch {
        // Embeddings optional
      }

      const finishedAt = now()
      const opsCount = deterministicOps + llmOps
      const summary = llmSummary || `Síntesis diaria completada: ${opsCount} actualizaciones (${deterministicOps} deterministas, ${llmOps} síntesis), ${expired} nodos caducados, ${embedded} embeddings.`
      db.setSetting('dossier.lastResearchAt', finishedAt)
      db.run(
        'UPDATE user_research_runs SET finished_at = ?, status = ?, ops_count = ?, summary = ? WHERE id = ?',
        finishedAt,
        'done',
        opsCount,
        summary,
        runId,
      )
      return { runId, opsCount, deterministicOps, llmOps, expired, embedded, summary }
    } catch (e: any) {
      db.run('UPDATE user_research_runs SET finished_at = ?, status = ?, error = ? WHERE id = ?', now(), 'error', String(e?.message ?? e), runId)
      throw e
    }
  }
}
