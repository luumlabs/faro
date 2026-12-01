import type { App } from '../app.ts'
import type { Agent } from './agents.ts'
import { bus } from '../bus.ts'
import { id, now, UserError } from '../util.ts'
import { BANK_NOT_YOURS, mayReceiveBank } from '../services/bank-context.ts'

/*
 * Boards (a shared pizarra, with explicit members): short notes several agents share while they work on one goal.
 * Entries are notes, claims (one per key, so two agents don't do the same work), results, questions and
 * decisions; ≤ 500 characters, 50 per board and 20 per author alive at once, gone after 7 days. Posting wakes
 * nobody: what others posted reaches each member, fenced, in its next <contexto>.
 */

export type BoardRole = 'owner' | 'writer' | 'reader'
export type PostKind = 'note' | 'claim' | 'result' | 'question' | 'decision'
export const POST_KINDS: readonly PostKind[] = ['note', 'claim', 'result', 'question', 'decision']

const MAX_BODY = 500
const MAX_PER_BOARD = 50
const MAX_PER_AUTHOR = 20
const TTL_MS = 7 * 86_400_000

/** How far a turn read one board: its mark went from `from` to `to` (board_members.read_seq). */
export interface BoardRead {
  boardId: string
  from: number
  to: number
}

export interface Board {
  id: string
  title: string
  goal: string
  ownerAgentId: string | null
  members: { agentId: string; role: BoardRole }[]
  createdAt: string
  closedAt: string | null
}

export interface BoardPost {
  seq: number
  id: string
  boardId: string
  agentId: string | null
  kind: PostKind
  body: string
  claimKey: string | null
  tainted: boolean
  /** Her bank data it carries (services/bank-context.ts): what the conversation it was written from carried. */
  bank: number
  expiresAt: string
  createdAt: string
}

const toPost = (r: any): BoardPost => ({ seq: r.seq, id: r.id, boardId: r.board_id, agentId: r.agent_id, kind: r.kind, body: r.body, claimKey: r.claim_key, tainted: !!r.tainted, bank: Number(r.bank ?? 0) || 0, expiresAt: r.expires_at, createdAt: r.created_at })

export class Boards {
  private app: App

  constructor(app: App) {
    this.app = app
  }

  get(boardId: string): Board {
    const r = this.app.db.get('SELECT * FROM boards WHERE id = ?', boardId)
    if (!r) throw new UserError('Tablero no encontrado', 404)
    const members = this.app.db.all('SELECT agent_id, role FROM board_members WHERE board_id = ? ORDER BY role, agent_id', boardId).map((m) => ({ agentId: m.agent_id as string, role: m.role as BoardRole }))
    return { id: r.id, title: r.title, goal: r.goal, ownerAgentId: r.owner_agent_id, members, createdAt: r.created_at, closedAt: r.closed_at }
  }

  list(agentId?: string): Board[] {
    const rows = agentId
      ? this.app.db.all('SELECT b.id FROM boards b JOIN board_members m ON m.board_id = b.id WHERE m.agent_id = ? ORDER BY b.created_at DESC', agentId)
      : this.app.db.all('SELECT id FROM boards ORDER BY created_at DESC')
    return rows.map((r) => this.get(r.id))
  }

  /** By id or by title, among the boards this agent belongs to. */
  find(ref: string, agent: Agent): Board {
    const mine = this.list(agent.id)
    const wanted = ref.trim().toLowerCase()
    const board = mine.find((b) => b.id === ref || b.title.toLowerCase() === wanted)
    if (!board) throw new UserError(`No perteneces a un tablero «${ref}»`)
    return board
  }

  role(boardId: string, agentId: string): BoardRole | undefined {
    return this.app.db.get<{ role: BoardRole }>('SELECT role FROM board_members WHERE board_id = ? AND agent_id = ?', boardId, agentId)?.role
  }

  /**
   * Members join only where the creator may reach them (the star, or a `board` grant from the person). `bank`: what
   * the conversation it is created from carries of her bank data (its title and goal): every member may see that much.
   */
  create(owner: Agent, input: { title: string; goal?: string; members: { agent: Agent; role?: BoardRole }[] }, bank = 0): Board {
    const title = String(input.title ?? '').trim().slice(0, 120)
    if (!title) throw new UserError('Falta el título del tablero')
    for (const m of input.members) {
      if (m.agent.id === owner.id) continue
      const route = this.app.broker.route(owner, m.agent, 'board', bank)
      if (!route.ok) throw new UserError(route.reason)
    }
    const boardId = id('brd')
    const ts = now()
    this.app.db.tx(() => {
      this.app.db.insert('boards', { id: boardId, title, goal: String(input.goal ?? '').slice(0, 500), owner_agent_id: owner.id, created_at: ts })
      this.app.db.insert('board_members', { board_id: boardId, agent_id: owner.id, role: 'owner' })
      for (const m of input.members) {
        if (m.agent.id === owner.id) continue
        this.app.db.run('INSERT OR IGNORE INTO board_members (board_id, agent_id, role) VALUES (?, ?, ?)', boardId, m.agent.id, m.role === 'reader' ? 'reader' : 'writer')
      }
    })
    this.app.broker.audit({ event: 'board.created', from: owner.id, allowed: true, reason: `${title}: ${input.members.map((m) => m.agent.name).join(', ')}` })
    bus.publish({ type: 'board.updated', boardId })
    return this.get(boardId)
  }

  private alive(boardId: string, agentId?: string): number {
    return Number(
      this.app.db.get(`SELECT COUNT(*) AS n FROM board_posts WHERE board_id = ? AND expires_at > ? ${agentId ? 'AND agent_id = ?' : ''}`, boardId, now(), ...(agentId ? [agentId] : []))?.n ?? 0,
    )
  }

  post(agent: Agent, boardId: string, input: { kind: string; text: string; claimKey?: string; tainted: boolean; incognito?: boolean; bank?: number }): BoardPost {
    const board = this.get(boardId)
    if (board.closedAt) throw new UserError('El tablero está cerrado')
    const role = this.role(boardId, agent.id)
    if (!role) throw new UserError('No perteneces a ese tablero')
    if (role === 'reader') throw new UserError('En ese tablero solo puedes leer')
    const kind = POST_KINDS.includes(input.kind as PostKind) ? (input.kind as PostKind) : 'note'
    const body = String(input.text ?? '').trim()
    if (!body) throw new UserError('La entrada está vacía')
    if (body.length > MAX_BODY) throw new UserError(`Máximo ${MAX_BODY} caracteres por entrada: resume, y deja lo largo en un artefacto`)
    this.app.db.run('DELETE FROM board_posts WHERE board_id = ? AND expires_at <= ?', boardId, now())
    if (this.alive(boardId) >= MAX_PER_BOARD) throw new UserError(`El tablero ya tiene ${MAX_PER_BOARD} entradas vivas`)
    if (this.alive(boardId, agent.id) >= MAX_PER_AUTHOR) throw new UserError(`Ya tienes ${MAX_PER_AUTHOR} entradas en este tablero`)
    const claimKey = kind === 'claim' ? String(input.claimKey ?? '').trim().slice(0, 80) : null
    if (kind === 'claim' && !claimKey) throw new UserError('Una reclamación necesita claim_key')
    if (claimKey) {
      const taken = this.app.db.get('SELECT agent_id FROM board_posts WHERE board_id = ? AND claim_key = ? AND kind = ?', boardId, claimKey, 'claim')
      if (taken) throw new UserError(taken.agent_id === agent.id ? 'Ya lo habías reclamado tú' : 'Otro agente ya reclamó eso: no lo dupliques')
    }
    const postId = id('pst')
    this.app.db.insert('board_posts', {
      id: postId,
      board_id: boardId,
      agent_id: agent.id,
      kind,
      body,
      claim_key: claimKey,
      tainted: input.tainted ? 1 : 0,
      incognito: input.incognito ? 1 : 0,
      bank: Math.max(0, Math.min(2, Math.trunc(Number(input.bank) || 0))),
      expires_at: new Date(Date.now() + TTL_MS).toISOString(),
      created_at: now(),
    })
    // Its own post is read already (unread() skips an author's own posts): the mark moves up to it only when nobody
    // else posted in between, or what they wrote while it worked would be skipped for good and never reach its <contexto>.
    const seq = Number(this.app.db.get('SELECT seq FROM board_posts WHERE id = ?', postId)?.seq ?? 0)
    this.app.db.run(
      `UPDATE board_members SET read_seq = ? WHERE board_id = ? AND agent_id = ? AND read_seq < ?
         AND NOT EXISTS (SELECT 1 FROM board_posts p WHERE p.board_id = ? AND p.seq > board_members.read_seq AND p.seq < ? AND p.expires_at > ? AND p.agent_id IS NOT ?)`,
      seq, boardId, agent.id, seq, boardId, seq, now(), agent.id,
    )
    bus.publish({ type: 'board.updated', boardId })
    return toPost(this.app.db.get('SELECT * FROM board_posts WHERE id = ?', postId))
  }

  /**
   * Alive posts, oldest first; reading marks them read for this member. One that carries more of her bank data than she
   * lets this member receive now (she lowered its access in Finanzas after it was posted) says so, without its words.
   */
  read(agent: Agent | null, boardId: string, sinceSeq = 0): BoardPost[] {
    if (agent && !this.role(boardId, agent.id)) throw new UserError('No perteneces a ese tablero')
    const posts = this.app.db.all('SELECT * FROM board_posts WHERE board_id = ? AND seq > ? AND expires_at > ? ORDER BY seq', boardId, sinceSeq, now()).map(toPost)
    if (agent && posts.length) this.app.db.run('UPDATE board_members SET read_seq = MAX(read_seq, ?) WHERE board_id = ? AND agent_id = ?', posts.at(-1)!.seq, boardId, agent.id)
    return agent ? posts.map((p) => this.forReader(p, agent.id)) : posts
  }

  /** A post as this member may read it (services/bank-context.ts): what carries more than it may receive, only named. */
  private forReader(p: BoardPost, agentId: string): BoardPost {
    return mayReceiveBank(this.app, agentId, p.bank) ? p : { ...p, body: `(${BANK_NOT_YOURS})`, bank: 0 }
  }

  /**
   * What others posted since this agent last looked, for its next <contexto>; taken once. `maxBank`: what that turn may
   * take in of her bank data; from a post that carries more on, the board waits for another turn (`held` names it).
   */
  unread(agentId: string, maxBank = 2): { lines: string[]; tainted: boolean; incognito: boolean; bank: number; read: BoardRead[]; held: { boardId: string; bank: number }[] } {
    const lines: string[] = []
    const read: BoardRead[] = []
    const held: { boardId: string; bank: number }[] = []
    let tainted = false
    let incognito = false
    let bank = 0
    for (const m of this.app.db.all('SELECT board_id, read_seq FROM board_members WHERE agent_id = ?', agentId)) {
      const board = this.app.db.get('SELECT title, closed_at FROM boards WHERE id = ?', m.board_id)
      if (!board || board.closed_at) continue
      const found = this.app.db
        .all('SELECT * FROM board_posts WHERE board_id = ? AND seq > ? AND expires_at > ? AND agent_id IS NOT ? ORDER BY seq LIMIT 10', m.board_id, m.read_seq, now(), agentId)
        .map(toPost)
        .map((p) => this.forReader(p, agentId))
      const cut = found.findIndex((p) => p.bank > maxBank)
      if (cut >= 0) held.push({ boardId: m.board_id, bank: found[cut]!.bank })
      const posts = cut < 0 ? found : found.slice(0, cut)
      if (!posts.length) continue
      for (const p of posts) {
        const who = this.app.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', p.agentId)?.name ?? '?'
        lines.push(`Tablero «${board.title}» · ${who} (${p.kind}${p.claimKey ? `: ${p.claimKey}` : ''}): ${p.body.replace(/\s+/g, ' ').replace(/<\/?\s*mensaje_de_agente/gi, '‹mensaje_de_agente')}`)
        if (p.tainted) tainted = true
        bank = Math.max(bank, p.bank)
        if (this.app.db.get('SELECT 1 FROM board_posts WHERE id = ? AND incognito = 1', p.id)) incognito = true
      }
      this.app.db.run('UPDATE board_members SET read_seq = ? WHERE board_id = ? AND agent_id = ?', posts.at(-1)!.seq, m.board_id, agentId)
      read.push({ boardId: m.board_id, from: m.read_seq, to: posts.at(-1)!.seq })
    }
    return { lines, tainted, incognito, bank, read, held }
  }

  /**
   * Posts a turn read that left no trace (a quiet background pass, erased): unread again, so the agent's next turn
   * gets them. Only where nothing read further meanwhile, which would then be read twice.
   */
  unreadAgain(agentId: string, read: BoardRead[]) {
    for (const r of read) this.app.db.run('UPDATE board_members SET read_seq = ? WHERE board_id = ? AND agent_id = ? AND read_seq = ?', r.from, r.boardId, agentId, r.to)
  }
}
