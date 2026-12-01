import { safeStoredMemory } from '../memory/memory.ts'
import type { App } from '../app.ts'
import type { Agent } from './agents.ts'
import type { Memory } from '../memory/memory.ts'
import { bus } from '../bus.ts'
import { id, now, parseJson, sha256, UserError } from '../util.ts'
import { bankRefusal } from '../services/bank-context.ts'

/*
 * The broker: the only way one agent reaches another's memory, artifacts or
 * boards. Between agents nothing opens without a grant from the person, and an agent's memory also needs its
 * own label (`visibility = 'shared'`): two keys. The broker decides before opening, writes the append-only
 * audit before answering (a hash and 120 characters of what it revealed), hands out copies, counts what it held
 * back without describing it, and checks again at delivery: if the person revoked a grant halfway, nothing goes.
 *
 * Routes are a star in code: the main agent talks to every specialist and every specialist to it (ask and
 * task). Between specialists a grant is needed. A `none` grant always wins. What carries her bank data (the
 * conversation it is written from: services/bank-context.ts) goes only to an agent she gave that much in Finanzas;
 * no grant opens that.
 */

export type GrantScope = 'ask' | 'task' | 'memory' | 'board' | '*'
export type GrantMode = 'none' | 'read' | 'write' | 'readwrite'
export const GRANT_SCOPES: readonly GrantScope[] = ['ask', 'task', 'memory', 'board', '*']
export const GRANT_MODES: readonly GrantMode[] = ['none', 'read', 'write', 'readwrite']

export interface Grant {
  id: string
  /** Whose things are opened. */
  ownerAgentId: string
  /** Who may reach them. */
  peerAgentId: string
  scope: GrantScope
  mode: GrantMode
  /** Memory kinds this grant opens (the labels); empty = any kind. */
  tags: string[]
  /** Also memories without a label: only in a grant without tags. */
  includeUnlabelled: boolean
  pairId: string | null
  expiresAt: string | null
  createdBy: string
  createdAt: string
}

/** Deepest delegation: the person's agent → a worker → that worker's helper. */
export const MAX_DEPTH = 2

function toGrant(r: any): Grant {
  return {
    id: r.id,
    ownerAgentId: r.owner_agent_id,
    peerAgentId: r.peer_agent_id,
    scope: r.scope,
    mode: r.mode,
    tags: parseJson(r.tags, []),
    includeUnlabelled: !!r.include_unlabelled,
    pairId: r.pair_id ?? null,
    expiresAt: r.expires_at ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }
}

const preview = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 120)

/** What was decided for one read: what may go out, how much stayed back, and the state it was decided on. */
export interface MemoryDecision {
  allowed: boolean
  reason: string
  memories: Memory[]
  withheld: number
  /** The grants the decision rested on; compared again at delivery. */
  fingerprint: string
}

export class Broker {
  private app: App

  constructor(app: App) {
    this.app = app
  }

  // ── Grants: only the person creates them (the app, or her approval of agent_grant_request) ──

  grants(filter: { agentId?: string } = {}): Grant[] {
    const rows = filter.agentId
      ? this.app.db.all('SELECT * FROM agent_grants WHERE owner_agent_id = ? OR peer_agent_id = ? ORDER BY created_at DESC', filter.agentId, filter.agentId)
      : this.app.db.all('SELECT * FROM agent_grants ORDER BY created_at DESC')
    return rows.map(toGrant)
  }

  addGrant(input: { ownerAgentId: string; peerAgentId: string; scope: string; mode: string; tags?: unknown; includeUnlabelled?: boolean; expiresAt?: string | null; createdBy: string }): Grant {
    const owner = this.app.agents.get(input.ownerAgentId)
    const peer = this.app.agents.get(input.peerAgentId)
    if (owner.id === peer.id) throw new UserError('Una concesión es entre dos agentes distintos')
    if (!GRANT_SCOPES.includes(input.scope as GrantScope)) throw new UserError('Ámbito inválido')
    if (!GRANT_MODES.includes(input.mode as GrantMode)) throw new UserError('Modo inválido')
    const tags = Array.isArray(input.tags) ? [...new Set(input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim()))].slice(0, 12) : []
    if (input.expiresAt && !(Date.parse(input.expiresAt) > Date.now())) throw new UserError('La fecha de vencimiento ya pasó')
    const grantId = id('grt')
    this.app.db.insert('agent_grants', {
      id: grantId,
      owner_agent_id: owner.id,
      peer_agent_id: peer.id,
      scope: input.scope,
      mode: input.mode,
      tags: JSON.stringify(tags),
      // Unlabelled memories only open through a grant that names no labels.
      include_unlabelled: input.includeUnlabelled && !tags.length ? 1 : 0,
      expires_at: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
      created_by: input.createdBy,
      created_at: now(),
    })
    this.audit({ event: 'grant.created', from: peer.id, to: owner.id, allowed: true, reason: `${input.scope}:${input.mode}${tags.length ? ` [${tags.join(', ')}]` : ''} por ${input.createdBy}` })
    bus.publish({ type: 'grant.updated' })
    return toGrant(this.app.db.get('SELECT * FROM agent_grants WHERE id = ?', grantId))
  }

  revokeGrant(grantId: string) {
    const g = this.app.db.get('SELECT * FROM agent_grants WHERE id = ?', grantId)
    if (!g) throw new UserError('Concesión no encontrada', 404)
    this.app.db.run('DELETE FROM agent_grants WHERE id = ?', grantId)
    // The copies of faro.db still hold the opening: a restore would give it back.
    this.app.backups.refreshSoon()
    this.audit({ event: 'grant.revoked', from: g.peer_agent_id, to: g.owner_agent_id, allowed: true, reason: `${g.scope}:${g.mode}` })
    bus.publish({ type: 'grant.updated' })
  }

  /** Live grants from `owner` to `peer` for a scope (and `*`). */
  private live(ownerId: string, peerId: string, scope: GrantScope): Grant[] {
    const ts = now()
    return this.app.db
      .all("SELECT * FROM agent_grants WHERE owner_agent_id = ? AND peer_agent_id = ? AND scope IN (?, '*') AND (expires_at IS NULL OR expires_at > ?) ORDER BY id", ownerId, peerId, scope, ts)
      .map(toGrant)
  }

  // ── Routes and the chain ──

  /**
   * May `from` reach `to` for this kind of request? The star is open; between specialists a grant decides. `bank`:
   * what of her bank data the request carries (services/bank-context.ts bankCarried of where it is written).
   */
  route(from: Agent, to: Agent, scope: 'ask' | 'task' | 'board', bank = 0): { ok: boolean; reason: string; bank?: true } {
    const refused = bankRefusal(this.app, bank, to)
    if (refused) return { ok: false, reason: refused, bank: true }
    if (from.id === to.id) return { ok: false, reason: 'No puedes pedirte algo a ti mismo' }
    const grants = this.live(to.id, from.id, scope)
    if (grants.some((g) => g.mode === 'none')) return { ok: false, reason: `Tu persona cerró el paso de ${from.name} a ${to.name}` }
    if (from.role === 'main' || to.role === 'main') return { ok: true, reason: 'estrella' }
    const needs: GrantMode[] = scope === 'ask' ? ['read', 'readwrite'] : scope === 'task' ? ['write', 'readwrite'] : ['read', 'write', 'readwrite']
    if (grants.some((g) => needs.includes(g.mode))) return { ok: true, reason: 'concesión' }
    return { ok: false, reason: `Entre ${from.name} y ${to.name} hace falta una concesión de tu persona (pídela con agent_grant_request)` }
  }

  /** No asking oneself, no agent already in the chain, no deeper than MAX_DEPTH. */
  checkChain(fromId: string, toId: string, chain: string[], depth: number): string | undefined {
    if (fromId === toId) return 'No puedes pedirte algo a ti mismo'
    if (chain.includes(toId)) return 'Ese agente ya está en la cadena de este encargo: no se devuelve trabajo hacia arriba'
    if (depth > MAX_DEPTH) return 'Demasiados niveles de encargos; resuélvelo tú o díselo a quien te lo pidió'
    return undefined
  }

  // ── Memory: two keys ──

  /** Does one of `owner`'s memories open for `peer` under these grants? Pure: both keys, `none` wins. */
  static passes(m: Memory, peerId: string, grants: Grant[]): boolean {
    const live = grants.filter((g) => g.scope === 'memory' || g.scope === '*')
    if (!live.length || live.some((g) => g.mode === 'none')) return false
    const readable = live.filter((g) => g.mode === 'read' || g.mode === 'readwrite')
    if (!readable.length) return false
    // Sensitive memories reach only the main agent, in a clean chat: never another agent.
    if (m.sensitive || m.visibility === 'private') return false
    if (m.visibility === 'shared') {
      if (m.shareWith.length && !m.shareWith.includes(peerId)) return false
      return readable.some((g) => !g.tags.length || g.tags.includes(m.kind))
    }
    return readable.some((g) => g.includeUnlabelled && !g.tags.length)
  }

  private fingerprint(grants: Grant[], memories: Memory[]): string {
    return sha256(JSON.stringify([grants.map((g) => [g.id, g.mode, g.tags, g.includeUnlabelled, g.expiresAt]), memories.map((m) => [m.id, m.visibility, m.shareWith])]))
  }

  /**
   * Decides what of `owner`'s own memories `peer` may read about `query`. Decides before opening: without a
   * live grant nothing is even searched.
   */
  async decideMemories(peer: Agent, owner: Agent, query: string, limit = 8, remote = true): Promise<MemoryDecision> {
    const grants = this.live(owner.id, peer.id, 'memory')
    if (peer.id === owner.id) return { allowed: false, reason: 'Tus propios recuerdos no pasan por el broker', memories: [], withheld: 0, fingerprint: '' }
    if (!grants.length) return { allowed: false, reason: `${owner.name} no te ha abierto su memoria (hace falta una concesión de tu persona)`, memories: [], withheld: 0, fingerprint: this.fingerprint([], []) }
    if (grants.some((g) => g.mode === 'none')) return { allowed: false, reason: `Tu persona cerró la memoria de ${owner.name} para ti`, memories: [], withheld: 0, fingerprint: this.fingerprint(grants, []) }
    const found = query.trim() ? await this.app.memory.find(query, undefined, 30, owner.id, { remote, forModel: true }) : this.app.memory.list({ owner: owner.id, limit: 30, forModel: true })
    // What carries her bank data stays back from an agent without that access (memory.ts mayKnowBank), only counted.
    const memories = found.filter((m) => Broker.passes(m, peer.id, grants) && this.app.memory.mayKnowBank(peer.id, m)).slice(0, limit)
    const withheld = found.length - memories.length
    return { allowed: true, reason: memories.length ? 'dos llaves' : 'nada pasa las dos llaves', memories, withheld, fingerprint: this.fingerprint(grants, memories) }
  }

  /** At delivery: the same grants and the same labels as when it was decided? */
  stillAllowed(peer: Agent, owner: Agent, decision: MemoryDecision): boolean {
    const grants = this.live(owner.id, peer.id, 'memory')
    const current = decision.memories.flatMap((m) => {
      try {
        const current = this.app.memory.get(m.id)
        return safeStoredMemory(current) ? [current] : []
      } catch {
        return []
      }
    })
    if (current.length !== decision.memories.length) return false
    if (!current.every((m) => Broker.passes(m, peer.id, grants) && this.app.memory.mayKnowBank(peer.id, m))) return false
    return this.fingerprint(grants, current) === decision.fingerprint
  }

  /**
   * memory_search(agent): copies of what passes both keys, audited before they are returned and checked again
   * at delivery. What stayed back is only counted.
   */
  async readMemories(input: { peer: Agent; owner: Agent; query: string; taskId?: string | null; chain?: string[]; remote?: boolean }): Promise<{ text: string; memories: Memory[]; withheld: number; allowed: boolean; reason: string }> {
    const { peer, owner } = input
    const decision = await this.decideMemories(peer, owner, input.query, undefined, input.remote)
    const payload = decision.memories.map((m) => `- (${m.kind}) ${m.content}`).join('\n')
    this.audit({
      event: 'memory.read',
      from: peer.id,
      to: owner.id,
      taskId: input.taskId,
      chain: input.chain,
      allowed: decision.allowed,
      reason: decision.reason,
      revealed: decision.memories.length,
      withheld: decision.withheld,
      payload: payload || undefined,
    })
    if (!decision.allowed) return { text: '', memories: [], withheld: 0, allowed: false, reason: decision.reason }
    if (!this.stillAllowed(peer, owner, decision)) {
      this.audit({ event: 'memory.revoked', from: peer.id, to: owner.id, taskId: input.taskId, chain: input.chain, allowed: false, reason: 'Los permisos cambiaron antes de entregar' })
      return { text: '', memories: [], withheld: 0, allowed: false, reason: 'Los permisos cambiaron antes de entregar' }
    }
    return { text: payload, memories: decision.memories.map((m) => ({ ...m })), withheld: decision.withheld, allowed: true, reason: decision.reason }
  }

  // ── Audit: append-only, written before answering ──

  audit(e: { event: string; from?: string | null; to?: string | null; taskId?: string | null; chain?: string[]; allowed: boolean; reason?: string; revealed?: number; withheld?: number; payload?: string }): number {
    const r = this.app.db.insert('agent_audit', {
      event: e.event,
      from_agent_id: e.from ?? null,
      to_agent_id: e.to ?? null,
      task_id: e.taskId ?? null,
      chain: JSON.stringify(e.chain ?? []),
      allowed: e.allowed ? 1 : 0,
      reason: e.reason ?? null,
      revealed: e.revealed ?? 0,
      withheld: e.withheld ?? 0,
      sha256: e.payload !== undefined ? sha256(e.payload) : null,
      preview: e.payload !== undefined ? preview(e.payload) : null,
      created_at: now(),
    })
    return Number(r.lastInsertRowid)
  }
}
