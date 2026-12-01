import type { Db } from '../db.ts'
import { id as makeId, now, parseJson } from '../util.ts'
import { cosine, fromBlob, toBlob, type Embedder } from './embeddings.ts'
import { personalizedPageRank, reciprocalRankFusion } from './graph-rank.ts'
import { detectStoredSecret, terms } from './memory.ts'
import { isOneTimeCodeText } from '../../../shared/vault-chat.ts'

export const DOSSIER_DOMAINS = [
  'identity',
  'work',
  'projects',
  'preferences',
  'people',
  'goals',
  'routines',
  'interests',
  'pulse',
  'hypothesis',
] as const

export type DossierDomain = (typeof DOSSIER_DOMAINS)[number]

/**
 * 1 = Core stable identity/rules (shared cache Layer A)
 * 2 = Active life map: projects, preferences, people, goals (retrieved via RRF + PPR)
 * 3 = Living pulse: 7-14 day recent horizon, open loops, active focus (per-turn Layer C)
 * 4 = Hypotheses in quarantine (never injected into prompt until confirmed >= 2 distinct days)
 */
export type DossierLayer = 1 | 2 | 3 | 4

export interface DossierNode {
  id: string
  domain: DossierDomain
  layer: DossierLayer
  title: string
  summary: string
  attributes: Record<string, unknown>
  confidence: number
  confirmations: number
  evidenceIds: string[]
  confirmedDays: string[]
  origin: 'research' | 'deterministic' | 'user_ui'
  validFrom: string
  validTo: string | null
  invalidatedAt: string | null
  sensitive: boolean
  sensitiveCategory: string | null
  bank: number
  embeddingModel: string | null
  createdAt: string
  updatedAt: string
}

export interface DossierEdge {
  id: string
  fromNodeId: string
  toNodeId: string
  relation: string
  weight: number
  evidenceIds: string[]
  validFrom: string
  invalidatedAt: string | null
  createdAt: string
}

export interface ResearchRun {
  id: string
  startedAt: string
  finishedAt: string | null
  status: string
  inputs: Record<string, unknown>
  opsCount: number
  summary: string
  costUsd: number
  error: string | null
}

export interface DossierRecallHit {
  node: DossierNode
  score: number
  via: 'direct' | 'graph'
}

export interface UpsertNodeInput {
  id?: string
  domain: DossierDomain
  layer: DossierLayer
  title: string
  summary: string
  attributes?: Record<string, unknown>
  confidence?: number
  evidenceIds?: string[]
  day?: string
  origin?: 'research' | 'deterministic' | 'user_ui'
  validFrom?: string
  validTo?: string | null
  sensitive?: boolean
  sensitiveCategory?: string | null
  bank?: number
}

interface RawNode {
  id: string
  domain: string
  layer: number
  title: string
  summary: string
  attributes_json: string
  confidence: number
  confirmations: number
  evidence_ids_json: string
  confirmed_days_json: string
  origin: string
  valid_from: string
  valid_to: string | null
  invalidated_at: string | null
  sensitive: number
  sensitive_category: string | null
  bank: number
  embedding: Uint8Array | null
  embedding_model: string | null
  created_at: string
  updated_at: string
}

interface RawEdge {
  id: string
  from_node_id: string
  to_node_id: string
  relation: string
  weight: number
  evidence_ids_json: string
  valid_from: string
  invalidated_at: string | null
  created_at: string
}

const HYPOTHESIS_PROMOTE_DAYS = 2

const dayOf = (iso: string) => iso.slice(0, 10)
const normKey = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()

function toNode(r: RawNode): DossierNode {
  return {
    id: r.id,
    domain: (DOSSIER_DOMAINS.includes(r.domain as DossierDomain) ? r.domain : 'projects') as DossierDomain,
    layer: (r.layer >= 1 && r.layer <= 4 ? r.layer : 2) as DossierLayer,
    title: r.title,
    summary: r.summary,
    attributes: parseJson<Record<string, unknown>>(r.attributes_json, {}),
    confidence: r.confidence,
    confirmations: r.confirmations,
    evidenceIds: parseJson<string[]>(r.evidence_ids_json, []),
    confirmedDays: parseJson<string[]>(r.confirmed_days_json, []),
    origin: (r.origin === 'user_ui' || r.origin === 'deterministic' ? r.origin : 'research'),
    validFrom: r.valid_from,
    validTo: r.valid_to,
    invalidatedAt: r.invalidated_at,
    sensitive: !!r.sensitive,
    sensitiveCategory: r.sensitive_category,
    bank: r.bank,
    embeddingModel: r.embedding_model,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toEdge(r: RawEdge): DossierEdge {
  return {
    id: r.id,
    fromNodeId: r.from_node_id,
    toNodeId: r.to_node_id,
    relation: r.relation,
    weight: r.weight,
    evidenceIds: parseJson<string[]>(r.evidence_ids_json, []),
    validFrom: r.valid_from,
    invalidatedAt: r.invalidated_at,
    createdAt: r.created_at,
  }
}

/**
 * Bi-temporal 4-layer User Model backed by SQLite + FTS5 + Float32 Embeddings + PPR.
 */
export class UserDossierService {
  private db: Db

  constructor(db: Db) {
    this.db = db
  }

  get(nodeId: string): DossierNode | null {
    const row = this.db.get<RawNode>('SELECT * FROM user_dossier_nodes WHERE id = ?', nodeId)
    return row ? toNode(row) : null
  }

  list(opts: { layer?: DossierLayer; domain?: DossierDomain; includeInvalidated?: boolean; forModel?: boolean; bank?: number; clean?: boolean; limit?: number } = {}): DossierNode[] {
    const clauses: string[] = []
    const params: (string | number | null | Uint8Array)[] = []
    if (!opts.includeInvalidated) clauses.push('invalidated_at IS NULL')
    if (opts.layer !== undefined) {
      clauses.push('layer = ?')
      params.push(opts.layer)
    }
    if (opts.domain !== undefined) {
      clauses.push('domain = ?')
      params.push(opts.domain)
    }
    if (opts.forModel) {
      // Layer 4 hypotheses remain quarantined until promoted.
      clauses.push('layer IN (1, 2, 3)')
      const maxBank = opts.bank ?? 0
      clauses.push('bank <= ?')
      params.push(maxBank)
      if (!opts.clean) clauses.push('sensitive = 0')
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = opts.limit ?? 200
    params.push(limit)
    return this.db
      .all<RawNode>(`SELECT * FROM user_dossier_nodes ${where} ORDER BY layer ASC, confidence DESC, updated_at DESC LIMIT ?`, ...params)
      .map(toNode)
  }

  edges(opts: { includeInvalidated?: boolean } = {}): DossierEdge[] {
    const where = opts.includeInvalidated ? '' : 'WHERE invalidated_at IS NULL'
    return this.db.all<RawEdge>(`SELECT * FROM user_dossier_edges ${where}`).map(toEdge)
  }

  /**
   * Upserts a dossier node while enforcing:
   * - Zero secret storage
   * - Verifiable evidence citations for non-user-authored nodes
   * - Respect for user-edited nodes (research passes never overwrite `origin = 'user_ui'`)
   * - Bi-temporal confirmation tracking & automatic hypothesis promotion (>= 2 distinct days)
   */
  upsertNode(input: UpsertNodeInput): DossierNode | null {
    const title = input.title.trim().slice(0, 140)
    const summary = input.summary.trim().slice(0, 800)
    if (!title || !summary) return null
    if (detectStoredSecret(title) || detectStoredSecret(summary) || isOneTimeCodeText(title) || isOneTimeCodeText(summary)) return null

    const origin = input.origin ?? 'research'
    const evidenceIds = [...new Set((input.evidenceIds ?? []).filter((e) => typeof e === 'string' && e.trim()))]
    if (origin !== 'user_ui' && evidenceIds.length === 0) return null

    const ts = now()
    const day = input.day ?? dayOf(ts)

    // Find existing live node by explicit ID or normalized (domain + title).
    let existing: DossierNode | null = input.id ? this.get(input.id) : null
    if (existing?.invalidatedAt) return null
    if (!existing) {
      const targetKey = normKey(title)
      const candidates = this.db
        .all<RawNode>('SELECT * FROM user_dossier_nodes WHERE invalidated_at IS NULL AND domain = ?', input.domain)
        .map(toNode)
      existing = candidates.find((n) => normKey(n.title) === targetKey) ?? null
    }

    if (existing && !existing.invalidatedAt) {
      // Never let background passes overwrite human-edited nodes.
      if (existing.origin === 'user_ui' && origin !== 'user_ui') return existing

      const mergedEvidence = [...new Set([...existing.evidenceIds, ...evidenceIds])].slice(-40)
      const mergedDays = [...new Set([...existing.confirmedDays, day])].sort().slice(-30)
      const confirmations = Math.max(existing.confirmations + (mergedDays.length > existing.confirmedDays.length || mergedEvidence.length > existing.evidenceIds.length ? 1 : 0), mergedDays.length)
      let nextLayer: DossierLayer = existing.layer === 1 && origin !== 'user_ui' ? 1 : input.layer
      // Hindsight quarantine rule: Layer 4 hypotheses auto-promote to Layer 2 once confirmed on >= 2 distinct days (or explicitly by user).
      if (existing.layer === 4 && nextLayer === 4 && (mergedDays.length >= HYPOTHESIS_PROMOTE_DAYS || origin === 'user_ui')) {
        nextLayer = 2
      }
      const nextConfidence = Math.min(1, Math.max(existing.confidence, input.confidence ?? existing.confidence) + (mergedDays.length > existing.confirmedDays.length ? 0.08 : 0))
      const textChanged = existing.title !== title || existing.summary !== summary
      const mergedAttrs = { ...existing.attributes, ...(input.attributes ?? {}) }

      this.db.run(
        `UPDATE user_dossier_nodes
         SET layer = ?, title = ?, summary = ?, attributes_json = ?, confidence = ?, confirmations = ?,
             evidence_ids_json = ?, confirmed_days_json = ?, origin = ?, valid_to = ?,
             sensitive = ?, sensitive_category = ?, bank = ?,
             embedding = CASE WHEN ? THEN NULL ELSE embedding END,
             embedding_model = CASE WHEN ? THEN NULL ELSE embedding_model END,
             updated_at = ?
         WHERE id = ?`,
        nextLayer,
        title,
        summary,
        JSON.stringify(mergedAttrs),
        Number(nextConfidence.toFixed(3)),
        confirmations,
        JSON.stringify(mergedEvidence),
        JSON.stringify(mergedDays),
        origin === 'user_ui' ? 'user_ui' : existing.origin,
        input.validTo ?? existing.validTo,
        input.sensitive ? 1 : existing.sensitive ? 1 : 0,
        input.sensitiveCategory ?? existing.sensitiveCategory,
        Math.max(existing.bank, input.bank ?? 0),
        textChanged ? 1 : 0,
        textChanged ? 1 : 0,
        ts,
        existing.id,
      )
      return this.get(existing.id)
    }

    const nodeId = input.id ?? makeId('dos')
    const initialConfidence = Math.max(0.1, Math.min(1, input.confidence ?? (input.layer === 4 ? 0.45 : 0.72)))
    this.db.run(
      `INSERT INTO user_dossier_nodes (
        id, domain, layer, title, summary, attributes_json, confidence, confirmations,
        evidence_ids_json, confirmed_days_json, origin, valid_from, valid_to, invalidated_at,
        sensitive, sensitive_category, bank, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      nodeId,
      input.domain,
      input.layer,
      title,
      summary,
      JSON.stringify(input.attributes ?? {}),
      initialConfidence,
      1,
      JSON.stringify(evidenceIds),
      JSON.stringify([day]),
      origin,
      input.validFrom ?? ts,
      input.validTo ?? null,
      input.sensitive ? 1 : 0,
      input.sensitiveCategory ?? null,
      input.bank ?? 0,
      ts,
      ts,
    )
    return this.get(nodeId)
  }

  /** Bi-temporal invalidation (Graphiti-style): marks node & incident edges invalid without erasing audit history. */
  invalidateNode(nodeId: string): boolean {
    const existing = this.get(nodeId)
    if (!existing || existing.invalidatedAt) return false
    const ts = now()
    this.db.tx(() => {
      this.db.run('UPDATE user_dossier_nodes SET invalidated_at = ?, updated_at = ? WHERE id = ?', ts, ts, nodeId)
      this.db.run('UPDATE user_dossier_edges SET invalidated_at = ? WHERE (from_node_id = ? OR to_node_id = ?) AND invalidated_at IS NULL', ts, nodeId, nodeId)
    })
    return true
  }

  /** Hard delete (used when the user explicitly deletes a node in UI or asks Faro to forget). */
  deleteNode(nodeId: string): boolean {
    const existing = this.get(nodeId)
    if (!existing) return false
    this.db.run('DELETE FROM user_dossier_nodes WHERE id = ?', nodeId)
    return true
  }

  /** User edit from UI: locks `origin = 'user_ui'` and promotes if desired. */
  updateByUser(nodeId: string, patch: { title?: string; summary?: string; layer?: DossierLayer; domain?: DossierDomain; confirm?: boolean }): DossierNode | null {
    const existing = this.get(nodeId)
    if (!existing || existing.invalidatedAt) return null
    const title = (patch.title ?? existing.title).trim().slice(0, 140)
    const summary = (patch.summary ?? existing.summary).trim().slice(0, 800)
    if (!title || !summary || detectStoredSecret(title) || detectStoredSecret(summary)) return null
    const layer: DossierLayer = patch.confirm && existing.layer === 4 ? 2 : (patch.layer ?? existing.layer)
    const domain = patch.domain ?? existing.domain
    const ts = now()
    this.db.run(
      `UPDATE user_dossier_nodes
       SET title = ?, summary = ?, layer = ?, domain = ?, origin = 'user_ui',
           confidence = CASE WHEN ? THEN 1.0 ELSE confidence END,
           embedding = NULL, embedding_model = NULL, updated_at = ?
       WHERE id = ?`,
      title,
      summary,
      layer,
      domain,
      patch.confirm ? 1 : 0,
      ts,
      nodeId,
    )
    return this.get(nodeId)
  }

  addEdge(fromNodeId: string, toNodeId: string, relation: string, weight = 1, evidenceIds: string[] = []): DossierEdge | null {
    if (fromNodeId === toNodeId || !relation.trim()) return null
    const a = this.get(fromNodeId)
    const b = this.get(toNodeId)
    if (!a || !b || a.invalidatedAt || b.invalidatedAt) return null

    const cleanRel = relation.trim().slice(0, 48)
    const existing = this.db.get<RawEdge>(
      'SELECT * FROM user_dossier_edges WHERE from_node_id = ? AND to_node_id = ? AND relation = ? AND invalidated_at IS NULL',
      fromNodeId,
      toNodeId,
      cleanRel,
    )
    if (existing) {
      const merged = [...new Set([...parseJson<string[]>(existing.evidence_ids_json, []), ...evidenceIds])].slice(-20)
      const nextWeight = Math.min(5, Math.max(existing.weight, weight))
      this.db.run('UPDATE user_dossier_edges SET weight = ?, evidence_ids_json = ? WHERE id = ?', nextWeight, JSON.stringify(merged), existing.id)
      return toEdge({ ...existing, weight: nextWeight, evidence_ids_json: JSON.stringify(merged) })
    }

    const edgeId = makeId('ded')
    const ts = now()
    this.db.run(
      'INSERT INTO user_dossier_edges (id, from_node_id, to_node_id, relation, weight, evidence_ids_json, valid_from, invalidated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
      edgeId,
      fromNodeId,
      toNodeId,
      cleanRel,
      Math.max(0.1, Math.min(5, weight)),
      JSON.stringify([...new Set(evidenceIds)]),
      ts,
      ts,
    )
    const created = this.db.get<RawEdge>('SELECT * FROM user_dossier_edges WHERE id = ?', edgeId)
    return created ? toEdge(created) : null
  }

  /** Embed live dossier nodes that do not yet have a vector for the active embedder. */
  async embedPending(embedder: Embedder | undefined, limit = 48): Promise<number> {
    if (!embedder) return 0
    const rows = this.db.all<RawNode>(
      `SELECT * FROM user_dossier_nodes
       WHERE invalidated_at IS NULL AND bank = 0 AND sensitive = 0
         AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?)
       ORDER BY updated_at DESC LIMIT ?`,
      embedder.model,
      limit,
    )
    if (!rows.length) return 0
    const texts = rows.map((r) => `[${r.domain}] ${r.title}: ${r.summary}`)
    const vectors = await embedder.embed(texts, { timeoutMs: 12_000, attempts: 1 })
    let count = 0
    this.db.tx(() => {
      for (let i = 0; i < rows.length && i < vectors.length; i++) {
        const vec = vectors[i]
        if (!vec?.length) continue
        const r = rows[i]!
        const saved = this.db.run(
          `UPDATE user_dossier_nodes SET embedding = ?, embedding_model = ?
           WHERE id = ? AND invalidated_at IS NULL AND bank = 0 AND sensitive = 0
             AND domain = ? AND title = ? AND summary = ?`,
          toBlob(vec), embedder.model, r.id, r.domain, r.title, r.summary,
        )
        count += Number(saved.changes)
      }
    })
    return count
  }

  /**
   * Hybrid Dossier Retrieval:
   * 1. FTS5 BM25 lexical search
   * 2. Float32 cosine semantic search (when embedder is ready)
   * 3. Reciprocal Rank Fusion (k=60)
   * 4. Personalized PageRank (2-hop associative recall over `user_dossier_edges`)
   */
  async recall(
    query: string,
    opts: { embedder?: Embedder; limit?: number; clean?: boolean; bank?: number; excludeLayers?: DossierLayer[] } = {},
  ): Promise<DossierRecallHit[]> {
    const cleanQ = query.trim()
    if (!cleanQ) return []
    const limit = opts.limit ?? 5
    const maxBank = opts.bank ?? 0
    const excludeLayers = new Set<number>([4, ...(opts.excludeLayers ?? [])])

    // 1. Eligible live nodes map
    const rawNodes = this.db.all<RawNode>(
      `SELECT * FROM user_dossier_nodes WHERE invalidated_at IS NULL AND bank <= ? ${opts.clean ? '' : 'AND sensitive = 0'}`,
      maxBank,
    )
    const eligible = new Map<string, RawNode>()
    for (const r of rawNodes) {
      if (!excludeLayers.has(r.layer)) eligible.set(r.id, r)
    }
    if (!eligible.size) return []

    // 2. FTS5 BM25 ranking
    const ftsRank: string[] = []
    const qTerms = terms(cleanQ).slice(0, 10)
    if (qTerms.length) {
      const ftsExpr = qTerms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ')
      try {
        const matches = this.db.all<{ id: string }>(
          `SELECT n.id FROM user_dossier_fts f JOIN user_dossier_nodes n ON n.rowid = f.rowid
           WHERE user_dossier_fts MATCH ? AND n.invalidated_at IS NULL
           ORDER BY bm25(user_dossier_fts) LIMIT 20`,
          ftsExpr,
        )
        for (const m of matches) if (eligible.has(m.id)) ftsRank.push(m.id)
      } catch {
        // Fallback lexical overlap below if FTS syntax rejects input.
      }
      if (!ftsRank.length) {
        const lex: { id: string; score: number }[] = []
        for (const r of eligible.values()) {
          const hay = new Set(terms(`${r.title} ${r.summary} ${r.domain}`))
          const hits = qTerms.filter((t) => hay.has(t)).length
          if (hits > 0) lex.push({ id: r.id, score: hits / qTerms.length })
        }
        lex.sort((a, b) => b.score - a.score)
        for (const item of lex.slice(0, 20)) ftsRank.push(item.id)
      }
    }

    // 3. Semantic cosine ranking (if embedder available and query holds no secret)
    const vecRank: string[] = []
    if (opts.embedder && !detectStoredSecret(cleanQ)) {
      try {
        const [qVec] = await opts.embedder.embed([cleanQ], { timeoutMs: 1200, attempts: 1 })
        if (qVec?.length) {
          const scored: { id: string; cos: number }[] = []
          for (const r of eligible.values()) {
            if (!r.embedding || r.embedding_model !== opts.embedder.model) continue
            const cos = cosine(qVec, fromBlob(r.embedding))
            if (cos >= 0.42) scored.push({ id: r.id, cos })
          }
          scored.sort((a, b) => b.cos - a.cos)
          for (const s of scored.slice(0, 20)) vecRank.push(s.id)
        }
      } catch {
        // Never block turn on embedder failure.
      }
    }

    if (!ftsRank.length && !vecRank.length) return []

    // 4. RRF fusion
    const rrf = reciprocalRankFusion([ftsRank, vecRank], 60)
    const directSet = new Set(rrf.keys())

    // 5. Personalized PageRank expansion over dossier edges
    const liveEdges = this.edges().filter((e) => eligible.has(e.fromNodeId) && eligible.has(e.toNodeId))
    const ppr = liveEdges.length
      ? personalizedPageRank(
          rrf,
          liveEdges.map((e) => ({ from: e.fromNodeId, to: e.toNodeId, weight: e.weight })),
          { alpha: 0.55, iterations: 12 },
        )
      : rrf

    const combined: DossierRecallHit[] = []
    for (const [nodeId, graphScore] of ppr) {
      const raw = eligible.get(nodeId)
      if (!raw) continue
      const directBoost = rrf.get(nodeId) ?? 0
      const finalScore = directBoost * 0.65 + graphScore * 0.35 * (0.6 + 0.4 * raw.confidence)
      if (finalScore <= 0.002) continue
      combined.push({ node: toNode(raw), score: finalScore, via: directSet.has(nodeId) ? 'direct' : 'graph' })
    }
    combined.sort((a, b) => b.score - a.score)
    return combined.slice(0, limit)
  }

  /** Compact Layer 1 core block (stable, cache-friendly). */
  coreSection(maxWords = 150): string {
    const nodes = this.list({ layer: 1, forModel: true, clean: false, limit: 20 })
    if (!nodes.length) return ''
    const lines: string[] = []
    let words = 0
    for (const n of nodes) {
      const line = `- ${n.title}: ${n.summary}`
      const w = line.split(/\s+/).length
      if (words + w > maxWords) break
      lines.push(line)
      words += w
    }
    return lines.length ? `# Síntesis estable de tu persona\n${lines.join('\n')}` : ''
  }

  /**
   * Whether a node stands on a chat that read outside content (a web page, a mail), or a bank or incognito one: the
   * chat itself or one of its episodes is in its evidence. Such a node never reaches a clean chat's <contexto>, even one
   * built before memory/research.ts kept those chats out, or before its chat read outside content.
   */
  private fromKeptOut(n: DossierNode): boolean {
    if (!n.evidenceIds.length) return false
    const ids = n.evidenceIds.map(() => '?').join(',')
    return !!this.db.get(
      `SELECT 1 FROM conversations c WHERE (c.tainted = 1 OR c.bank > 0 OR c.incognito = 1)
         AND (c.id IN (${ids}) OR c.id IN (SELECT e.conversation_id FROM episodes e WHERE e.id IN (${ids}))) LIMIT 1`,
      ...n.evidenceIds, ...n.evidenceIds,
    )
  }

  /** Compact Layer 3 living pulse block for per-turn <contexto> (last 7-14 days). */
  pulseSection(maxWords = 180): string {
    const cutoff = new Date(Date.now() - 14 * 86_400_000).toISOString()
    const nodes = this.list({ layer: 3, forModel: true, clean: false, limit: 12 }).filter((n) => n.updatedAt >= cutoff && !this.fromKeptOut(n))
    if (!nodes.length) return ''
    const lines: string[] = []
    let words = 0
    for (const n of nodes) {
      const line = `- ${n.title}: ${n.summary}`
      const w = line.split(/\s+/).length
      if (words + w > maxWords) break
      lines.push(line)
      words += w
    }
    return lines.length ? `Pulso reciente de tu persona (últimos días):\n${lines.join('\n')}` : ''
  }

  /** Deterministically scrub dossier nodes (including invalidated historical rows) matching forgotten terms/tombstones. */
  scrubForgotten(matcher: (text: string, at: string) => boolean): number {
    const all = this.db.all<RawNode>('SELECT * FROM user_dossier_nodes').map(toNode)
    let removed = 0
    for (const n of all) {
      if (matcher(`${n.title} ${n.summary}`, n.updatedAt) || matcher(n.title, n.updatedAt) || matcher(n.summary, n.updatedAt)) {
        this.deleteNode(n.id)
        removed++
      }
    }
    return removed
  }

  /** Scrubs any dossier node (live or invalidated) whose evidence_ids_json cites one of the deleted memory/episode IDs. */
  scrubByEvidenceIds(ids: readonly string[]): number {
    if (!ids.length) return 0
    const gone = new Set(ids)
    const all = this.db.all<RawNode>('SELECT * FROM user_dossier_nodes').map(toNode)
    let removed = 0
    for (const n of all) {
      if (n.evidenceIds.some((eid) => gone.has(eid))) {
        this.deleteNode(n.id)
        removed++
      }
    }
    return removed
  }

  /** Scrub nodes matching tombstones snapshot (helper for integration with MemoryService). */
  scrubByTombstones<T>(tombstones: T, check: (text: string, opts: { saidAt: string; snapshot: T }) => boolean): number {
    return this.scrubForgotten((text, at) => check(text, { saidAt: at, snapshot: tombstones }))
  }

  recentRuns(limit = 10): ResearchRun[] {
    return this.db
      .all<{ id: string; started_at: string; finished_at: string | null; status: string; inputs_json: string; ops_count: number; summary: string; cost_usd: number; error: string | null }>(
        'SELECT * FROM user_research_runs ORDER BY started_at DESC LIMIT ?',
        limit,
      )
      .map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        status: r.status,
        inputs: parseJson<Record<string, unknown>>(r.inputs_json, {}),
        opsCount: r.ops_count,
        summary: r.summary,
        costUsd: r.cost_usd,
        error: r.error,
      }))
  }

  view() {
    const all = this.list({ includeInvalidated: false, limit: 300 })
    const edges = this.edges()
    const runs = this.recentRuns(8)
    return {
      layers: {
        core: all.filter((n) => n.layer === 1),
        active: all.filter((n) => n.layer === 2),
        pulse: all.filter((n) => n.layer === 3),
        hypotheses: all.filter((n) => n.layer === 4),
      },
      edges,
      runs,
      stats: {
        totalNodes: all.length,
        totalEdges: edges.length,
        embeddedNodes: all.filter((n) => !!n.embeddingModel).length,
        lastRunAt: runs[0]?.finishedAt ?? runs[0]?.startedAt ?? null,
      },
    }
  }
}
