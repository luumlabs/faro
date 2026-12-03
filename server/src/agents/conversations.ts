import { withoutAuthenticationAnswers, authenticationSafeWindow } from '../memory/authentication.ts'
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, read, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Db } from '../db.ts'
import { bus, type FaroEvent } from '../bus.ts'
import { id, now, OPEN_NO_LINKS, parseJson, UserError } from '../util.ts'
import type { ChatMessage, ImagePart, ToolCall, Usage } from '../providers/types.ts'
import { say } from '../i18n/index.ts'
import { FILE_TEXT_PER_WINDOW, filesBlock, filesStub, type StoredFile } from '../services/attachments.ts'
import { toolEffect, toolNext, toolOutcome, type ToolEffect, type ToolNext, type ToolOutcome } from '../../../shared/tool-outcome.ts'
import { plainTitle } from '../../../shared/plain-title.ts'
import { commentCitations } from '../tools/reddit-citations.ts'
import type { RedditCommentCitation } from '../../../shared/reddit-comment.ts'
import { localSwiftCitations } from '../tools/swift-local.ts'
import { foldText } from '../db.ts'
import { forModel, rasterKind } from '../services/model-images.ts'
import type { Picture } from '../services/picture-fit.ts'
import { MEDIA_TYPES } from '../services/shared-media.ts'
import { refsBlock, refsTaint, storedRefs } from '../services/refs.ts'
import type { SourceSection, StoredRef } from '../../../shared/articles.ts'
import { normalizeTaskProgress, parseTaskProgress, progressWithoutWords, withoutClosedProgress, type TaskProgress } from '../../../shared/task-progress.ts'
import { withoutPictures, type VisualPayload } from '../tools/visual-schema.ts'

export interface Conversation {
  id: string
  agentId: string
  title: string
  kind: 'chat' | 'task' | 'delegation'
  summary: string
  summaryUntil: number
  reflectedUntil: number
  /** Untrusted content (web, email, MCP output) was read here and is still in the model's context. */
  tainted: boolean
  /** Nothing from this conversation is learned (no reflection, no episodes). */
  incognito: boolean
  /** A thread between two agents (kind 'delegation'): its agent_threads id. */
  threadId: string | null
  /** Opened by agent_handoff from this conversation (the app offers to go back). */
  handoffFrom: string | null
  /** Compact persistent progress of a multi-step task in this conversation. */
  taskProgress?: TaskProgress
  createdAt: string
  updatedAt: string
  lastMessage?: string
}

/** Reads from an open file at a position, without moving it (pread). */
const readAt = promisify(read)

/**
 * How a file of media/ is opened to be served or read back. A box in automatic mode may write in Faro's data folder,
 * media/ included, though it may not read faro.db, the secret stores or the Tailscale state: a name there could be
 * swapped for a link to one of those, or a second name of it, and her apps would get its bytes under a card she
 * trusts. So: never through a link (OPEN_NO_LINKS, from where media/ really was at start), only a plain file with one
 * name, and never waiting on a pipe put there.
 */
const OPEN_KEPT = OPEN_NO_LINKS

/** What lives in media/: a picture (img_…) or an attached file (fil_…). */
const MEDIA_ID = /^(img|fil)_[a-z0-9]+$/
const MEDIA_REF = /(?:img|fil)_[a-z0-9]+/g
/** Setting per conversation: the message of hers whose running turn showed a key on the page (keepNoCaptures). */
const KEY_CAPTURES = 'keys.captureSince:'

export interface StoredImage {
  id: string
  mime: string
}

export interface Message {
  id: string
  seq: number
  conversationId: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  context: string
  reasoning: string
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
  images?: StoredImage[]
  /** Documents she attached to this message (services/attachments.ts): kept in media/ with the pictures. */
  files?: StoredFile[]
  meta?: Record<string, unknown>
  usage?: Usage
  source: string
  hidden: boolean
  provider?: string
  model?: string
  /** Memory ids recalled into this message's context (so the window never repeats them). */
  recalled?: string[]
  createdAt: string
}

function toConversation(r: any): Conversation {
  const taskProgress = parseTaskProgress(r.task_progress)
  return {
    id: r.id,
    agentId: r.agent_id,
    title: r.title,
    kind: r.kind,
    summary: r.summary,
    summaryUntil: r.summary_until,
    reflectedUntil: r.reflected_until,
    tainted: !!r.tainted,
    incognito: !!r.incognito,
    threadId: r.thread_id ?? null,
    handoffFrom: r.handoff_from ?? null,
    ...(taskProgress ? { taskProgress } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    // Shown as the chat's name while it has no title (the sessions list): an agent's words, without their Markdown.
    lastMessage: r.last_message ? plainTitle(r.last_message) : undefined,
  }
}

export function toMessage(r: any): Message {
  return {
    id: r.id,
    seq: r.seq,
    conversationId: r.conversation_id,
    role: r.role,
    content: r.content,
    context: r.context,
    reasoning: r.reasoning,
    toolCalls: parseJson(r.tool_calls, undefined),
    toolCallId: r.tool_call_id ?? undefined,
    toolName: r.tool_name ?? undefined,
    images: parseJson(r.images, undefined),
    files: parseJson(r.files, undefined),
    meta: parseJson(r.meta, undefined),
    usage: parseJson(r.usage, undefined),
    source: r.source,
    hidden: !!r.hidden,
    provider: r.provider ?? undefined,
    model: r.model ?? undefined,
    recalled: parseJson(r.recalled, undefined),
    createdAt: r.created_at,
  }
}

/** What clients receive: provider replay data (meta) and per-turn context stay on the server; a visual is drawn. */
export function publicMessage(m: Message) {
  const { meta, context: _context, ...rest } = m
  const out: Record<string, unknown> = meta?.visual ? { ...rest, visual: meta.visual } : { ...rest }
  // A message of hers written while the agent worked: waiting for the agent to take it in (`queued`), or taken in
  // at a later point of the turn (`readAfter`, a seq), where the chat shows it.
  if (m.role === 'user' && meta?.queued === true) out.queued = true
  if (m.role === 'user' && meta?.delivery === 'queue') {
    out.delivery = 'queue'
    if (['available','requested','incorporated','too_late'].includes(String(meta.steering))) out.steering = meta.steering
  }
  if (m.role === 'user' && typeof meta?.readAfter === 'number') out.readAfter = meta.readAfter
  // The key her screen sent it with: the bubble she saw fail is this message, if it reached the Mac after all.
  if (m.role === 'user' && typeof meta?.requestId === 'string') out.requestId = meta.requestId
  // What she pointed to with it (services/refs.ts), as the Mac resolved it: her bubble shows them as chips.
  const refs = m.role === 'user' ? storedRefs(meta) : []
  if (refs.length) out.refs = refs
  // A code she gave in the chat (masked): where it went, said under her bubble.
  if (m.role === 'user' && m.source === 'code' && typeof meta?.codePlace === 'string') out.codePlace = meta.codePlace
  const outcome = m.role === 'tool' ? toolOutcome(meta?.outcome) : undefined
  if (outcome) out.outcome = outcome
  // Positive/negative effect evidence and the required next step ride along with the receipt; clients that do not
  // know them ignore them (additive fields, docs/proactividad-v3.md §2).
  const effect = m.role === 'tool' ? toolEffect(meta?.effect) : undefined
  if (effect) out.effect = effect
  const next = m.role === 'tool' ? toolNext(meta?.next) : undefined
  if (next) out.next = next
  const comments = commentCitations(m)
  if (comments.length) out.sourceComments = comments.map(({ url, passage }) => ({ url, ...(passage?.author ? { author: passage.author } : {}) }))
  const sections = localSwiftCitations(m)
  if (sections.length) out.sourceSections = sections
  return out as Omit<Message, 'meta' | 'context'> & { visual?: unknown; sourceSections?: SourceSection[]; sourceComments?: RedditCommentCitation[]; queued?: boolean; delivery?: 'queue'; steering?: 'available' | 'requested' | 'incorporated' | 'too_late'; readAfter?: number; requestId?: string; refs?: StoredRef[]; codePlace?: string; outcome?: ToolOutcome; effect?: ToolEffect; next?: ToolNext }
}

/**
 * Hidden entries that open a new stretch of a turn in the chat (a decided permission, another agent's answer, a
 * question answered, the browser handed back, a «Rehacer»): sent to the apps as marks, without their words.
 */
/** The most picture bytes a request carries (base64 adds a third) when the provider is not known: under the 20 MB the strictest one takes inline. */
export const IMAGE_BYTES_BUDGET = 12_000_000
/**
 * The same limit by the provider of the request (its id: Gemini's is `google`), in raw bytes (base64 adds a third):
 * Anthropic takes 32 MB per request, Gemini 20 MB inline, OpenAI 50 MB of pictures. A provider not listed (a router
 * may send it anywhere) keeps the cautious one.
 */
export const IMAGE_BYTES_BUDGETS: Record<string, number> = { anthropic: 22_000_000, google: 14_000_000, openai: 36_000_000, chatgpt: 36_000_000 }
export const imageBudget = (provider?: string): number => (provider && IMAGE_BYTES_BUDGETS[provider]) || IMAGE_BYTES_BUDGET
export const PICTURES_LEFT_OUT = (n: number) => `(${n === 1 ? 'Una imagen antigua quitada' : `${n} imágenes antiguas quitadas`} para aligerar la conversación.)`

/** Where her own typed or dictated messages come from (the Mac and the iPhone): payment-trust.ts directHuman. */
export const HUMAN_SOURCES = ['mac', 'iphone']
export const MARK_SOURCES = ['approval', 'ask', 'vault-edit-receipt', 'browser', 'retry']
export const isMark = (m: Pick<Message, 'role' | 'source' | 'hidden'>) => m.hidden && m.role === 'user' && (MARK_SOURCES.includes(m.source) || m.source.startsWith('agent:'))
/** A mark as the apps get it: where and what kind, never what it said. */
export function publicMark(m: Message) {
  // A permission's mark says how she decided (the chat keeps «No lo aprobaste» as a line), never what was asked.
  const decision = m.source !== 'approval' ? undefined : /^\[Tu persona no aprobó/.test(m.content) ? 'declined' : /^\[Nadie respondió/.test(m.content) ? 'expired' : /^\[Tu persona aprobó/.test(m.content) ? 'approved' : undefined
  return { id: m.id, seq: m.seq, conversationId: m.conversationId, role: m.role, content: '', reasoning: '', source: m.source, hidden: true, createdAt: m.createdAt, ...(decision ? { decision } : {}) }
}

/**
 * Where a message sits for the model: in order, except one of hers that waited while a step ran, which is read
 * where the agent took it in (`readAfter`), and one still waiting, which is not read yet.
 */
export function readingOrder<T extends Pick<Message, 'role' | 'seq' | 'meta'>>(list: T[]): T[] {
  const key = (m: T) => (m.role === 'user' && typeof m.meta?.readAfter === 'number' ? Math.max(m.seq, m.meta.readAfter) + 0.5 : m.seq)
  return list.filter((m) => !(m.role === 'user' && (m.meta?.queued === true || m.meta?.withdrawn === true))).sort((a, b) => key(a) - key(b) || a.seq - b.seq)
}

const GONE = Symbol('gone')

/**
 * The chats whose messages took something from another chat (continuity lines in a message's context, a recalled
 * transcript). Only the messages that can hold it are read (a non-empty context, a conversation_recall result): two
 * partial indexes (db.ts) serve them, so deleting a chat does not read every message of all her history.
 * Deduplicate after the two reads: a UNION can scan the whole conversation index to merge in conversation order.
 */
export const DERIVED_FROM_CHAT = `SELECT DISTINCT conversation_id FROM (
  SELECT conversation_id FROM messages WHERE context != '' AND (context LIKE '%Continuidad entre tus chats%' OR context LIKE '%Decisiones humanas verificadas%') AND context LIKE ?
  UNION ALL SELECT conversation_id FROM messages WHERE tool_name = 'conversation_recall' AND content LIKE ?
)`
export const CLEAR_CONTINUITY = "UPDATE messages SET context = '' WHERE context != '' AND (context LIKE '%Continuidad entre tus chats%' OR context LIKE '%Decisiones humanas verificadas%') AND context LIKE ?"
export const CLEAR_RECALL = "UPDATE messages SET content = '(Conversación de origen eliminada)' WHERE tool_name = 'conversation_recall' AND content LIKE ?"

/**
 * What a provider replays word for word, without a secret: every text holds `mask` in its place. A block the provider
 * signed (its reasoning) cannot be edited without breaking it, so one that carries the secret is left out whole: a
 * turn that is over is replayed without it. A call is not such a block, though it may carry a signature beside it:
 * its arguments are masked like any text (tools/secret-args.ts does the same as a reply is stored).
 */
function withoutSecret(v: unknown, value: string, mask: string): unknown {
  if (typeof v === 'string') return v.split(value).join(mask)
  if (Array.isArray(v)) return v.map((x) => withoutSecret(x, value, mask)).filter((x) => x !== GONE)
  if (!v || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  const signed = Object.keys(o).some((k) => /signature|encrypted/i.test(k)) && !('functionCall' in o) && o.type !== 'tool_use'
  if (signed && JSON.stringify(o).includes(JSON.stringify(value).slice(1, -1))) return GONE
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, withoutSecret(x, value, mask)] as const).filter(([, x]) => x !== GONE))
}

/** A work page, never a history/result limit: even one long session gives the server turns while it is searched. */
// Both the picker and its search show the same rooms. A background pass becomes personal only
// when she writes in it. A task requested in chat is already hers before its first run.
const PERSONAL_SESSION = `(c.kind = 'chat' OR (c.kind = 'task' AND (
  EXISTS (SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.role = 'user' AND h.source IN ('mac', 'iphone'))
  OR (c.incognito = 0 AND EXISTS (SELECT 1 FROM tasks t WHERE t.conversation_id = c.id AND t.agent_id = c.agent_id
    AND t.origin_conversation_id IS NOT NULL AND t.incognito = 0 AND t.own = 0 AND t.mandate IS NULL AND t.created_by IN ('user', 'agent')))
)))`

const SEARCH_MESSAGES = 200

/** A message as it will be stored, with the secrets hidden from its conversation replaced by their masks. */
function hiding<M extends { content: string; reasoning?: string; context?: string; toolCalls?: unknown; meta?: unknown }>(m: M, hid: { value: string; mask: string }[]): M {
  let out = m
  for (const { value, mask } of hid) {
    const swap = (t: string) => t.split(value).join(mask)
    // Arguments travel as JSON text: a value with a quote or a backslash is written escaped there.
    const written = JSON.stringify(value).slice(1, -1)
    const wipe = <T,>(v: T): T => {
      const once = withoutSecret(v, value, mask) as T
      return written === value ? once : (withoutSecret(once, written, mask) as T)
    }
    out = { ...out, content: swap(out.content), ...(out.reasoning ? { reasoning: swap(out.reasoning) } : {}), ...(out.context ? { context: swap(out.context) } : {}), ...(out.toolCalls ? { toolCalls: wipe(out.toolCalls) } : {}), ...(out.meta ? { meta: wipe(out.meta) } : {}) }
  }
  return out
}

export function createConversation(db: Db, agentId: string, kind: Conversation['kind'], title: string, incognito: boolean, scope?: { bank: number; tainted: boolean }): Conversation {
  const ts = now()
  const conversationId = id('cnv')
  db.insert('conversations', { id: conversationId, agent_id: agentId, kind, title: title && plainTitle(title), created_at: ts, updated_at: ts, incognito: incognito ? 1 : 0, bank: scope?.bank ?? 0, tainted: scope?.tainted ? 1 : 0 })
  const conversation = toConversation(db.get('SELECT * FROM conversations WHERE id = ?', conversationId)!)
  bus.publish({ type: 'conversation.updated', conversation: incognito ? { ...conversation, title: '' } : conversation })
  return conversation
}

export class ConversationService {
  private mediaDir: string
  /** media/ where it really is, found once at start: what is read back is opened from there (OPEN_KEPT). */
  private mediaReal: string
  /**
   * Conversation → the secrets redact() took out of it, with their masks. In memory only (a restart forgets them,
   * like the keyed digests of masked-secrets.ts): what is added to that conversation afterwards — the next reading of
   * the page that showed the key — gets the same mask instead of storing the secret again.
   */
  private hidden = new Map<string, { value: string; mask: string }[]>()
  /** After a conversation is deleted (app.ts refreshes the backups, which still hold it). */
  afterDelete?: (conversationId: string) => void
  /** Notifies runtime when `redact()` scrubs secrets so live in-memory `TaskProgress` stays masked. */
  onProgressScrubbed?: (conversationId: string, progress?: TaskProgress) => void
  /** Attached files that left with their conversation: whoever keeps copies of them elsewhere removes those too. */
  filesGone?: (agentId: string, files: StoredFile[]) => void

  private db: Db

  constructor(db: Db, dataDir: string) {
    this.db = db
    this.mediaDir = join(dataDir, 'media')
    mkdirSync(this.mediaDir, { recursive: true })
    this.mediaReal = realpathSync.native(this.mediaDir)
  }

  private truncations = new Map<string, number>()

  /** Moves whenever a stored message changes or goes (not when one is added): what was read of them holds until then. */
  get revision(): number {
    return this.db.messageEdits
  }

  /** Monotonic per-conversation truncation counter bumped by deleteSince() so in-flight compactions discard stale summaries. */
  truncationOf(conversationId: string): number {
    return this.truncations.get(conversationId) ?? 0
  }

  /**
   * Her sessions with an agent: its chats, the tasks she requested there, and a room she has written in (she opened the
   * morning summary from the Bitácora and answered there: it is a conversation of hers now, and she can find it).
   * An incognito chat shows neither its title nor its last line, nor its summary, nor the goal and steps of its task
   * (it is gone when it ends): only that it is working, and how far.
   */
  list(agentId: string, limit = 50): Conversation[] {
    return this.db
      .all(
        `SELECT c.*, CASE WHEN c.incognito = 1 THEN NULL ELSE (SELECT substr(content, 1, 140) FROM messages m WHERE m.conversation_id = c.id AND m.hidden = 0 AND m.role != 'tool' AND m.content != '' ORDER BY seq DESC LIMIT 1) END AS last_message
         FROM conversations c
         WHERE c.agent_id = ? AND ${PERSONAL_SESSION}
         ORDER BY c.updated_at DESC LIMIT ?`,
        agentId,
        limit,
      )
      .map(toConversation)
      .map((c) => (c.incognito ? { ...c, title: '', summary: '', ...(c.taskProgress ? { taskProgress: progressWithoutWords(c.taskProgress) } : {}) } : c))
  }

  /**
   * Her sessions with this agent where something she or the agent said, or the title, has these words (the ones the
   * sessions sheet lists; never an incognito one). Each with the bit of the latest message that has them, so she
   * sees why it came up. Newest first.
   */
  search(agentId: string, query: string, limit = 30): (Conversation & { match: string })[] {
    const work = this.searchPages(agentId, query, limit)
    for (;;) {
      const page = work.next()
      if (page.done) return page.value
    }
  }

  /**
   * The same search for the server: a page of messages at a time, including within a single long session. A search
   * she replaced or disconnected stops at the next page instead of continuing to read her whole history.
   */
  async searchAsync(agentId: string, query: string, limit = 30, signal?: AbortSignal): Promise<(Conversation & { match: string })[]> {
    const work = this.searchPages(agentId, query, limit)
    for (;;) {
      signal?.throwIfAborted()
      const page = work.next()
      if (page.done) return page.value
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  private searchPlan(agentId: string, query: string) {
    const q = foldText(query.replace(/\s+/g, ' ').trim().slice(0, 100))
    if (q.length < 2) return { q, rows: [] as { id: string; title: string; updated_at: string }[] }
    const rows = this.db.all<{ id: string; title: string; updated_at: string }>(
      `SELECT c.id, c.title, c.updated_at FROM conversations c
       WHERE c.agent_id = ? AND c.incognito = 0 AND ${PERSONAL_SESSION}
       ORDER BY c.updated_at DESC`,
      agentId,
    )
    return { q, rows }
  }

  private *searchPages(agentId: string, query: string, limit: number): Generator<void, (Conversation & { match: string })[]> {
    const plan = this.searchPlan(agentId, query)
    const found: (Conversation & { match: string })[] = []
    for (const r of plan.rows) {
      if (found.length >= limit) break
      let before: number | undefined
      let hit: string | undefined
      for (;;) {
        // Page before matching: a WHERE fold(content) LIKE ... LIMIT would still scan every non-matching message
        // synchronously. Include hidden/tool seqs in the cursor too, without reading their text.
        const page: { seq: number; content: string | null }[] = this.db.all(
          `SELECT seq, CASE WHEN hidden = 0 AND role != 'tool' THEN content ELSE NULL END AS content
           FROM messages WHERE conversation_id = ? ${before === undefined ? '' : 'AND seq < ?'} ORDER BY seq DESC LIMIT ?`,
          r.id,
          ...(before === undefined ? [] : [before]),
          SEARCH_MESSAGES,
        )
        for (const m of page) {
          // Literal words, without accents nor case: «jose» finds «José»; % and _ are not wildcards.
          if (m.content !== null && foldText(m.content).includes(plan.q)) {
            hit = m.content
            break
          }
        }
        if (hit !== undefined || page.length < SEARCH_MESSAGES) break
        before = page[page.length - 1]!.seq
        yield
      }
      if (hit !== undefined || foldText(r.title).includes(plan.q)) {
        // Only matches need the full row (summary and snapshot can be large). Recheck privacy after yielding.
        const current = this.db.get('SELECT * FROM conversations WHERE id = ? AND agent_id = ? AND incognito = 0', r.id, agentId)
        if (current) found.push({ ...toConversation(current), match: hit === undefined ? '' : plainTitle(snippet(hit, plan.q)) })
      }
      if (found.length < limit) yield
    }
    return found
  }

  get(conversationId: string): Conversation {
    const r = this.db.get('SELECT * FROM conversations WHERE id = ?', conversationId)
    if (!r) throw new UserError(say('conversations.conversacionNoEncontrada'), 404)
    return toConversation(r)
  }

  /**
   * A new conversation. A title given here is Faro's or an agent's (a routine's name, the reason another agent wrote
   * to this one): plain words, never Markdown (shared/plain-title.ts). Her own first words name a chat later, as she
   * typed them (agents/runtime.ts).
   */
  create(agentId: string, kind: Conversation['kind'] = 'chat', title = '', incognito = false): Conversation {
    return createConversation(this.db, agentId, kind, title, incognito)
  }

  /** The agent's ongoing thread: the most recent chat that is not incognito, or a new one. */
  current(agentId: string): Conversation {
    const r = this.db.get("SELECT * FROM conversations WHERE agent_id = ? AND kind = 'chat' AND incognito = 0 ORDER BY updated_at DESC LIMIT 1", agentId)
    return r ? toConversation(r) : this.create(agentId)
  }

  /**
   * Another name for a chat, without moving it in her history (a name is not news). Hers (`person`) always lands, and
   * from then on Faro never renames it. Faro's (`faro`, agents/titles.ts) only while the title is still `expected`
   * and still her first words or an earlier one of Faro's: never over one she gave it, nor over a newer one; the
   * title it replaces is kept as the one before. Whether it changed.
   */
  setTitle(conversationId: string, title: string, by: 'faro' | 'person', expected?: string): boolean {
    const r =
      by === 'person'
        ? this.db.run("UPDATE conversations SET title = ?, title_by = 'person' WHERE id = ?", title, conversationId)
        : this.db.run("UPDATE conversations SET title = ?, title_by = 'faro', title_before = title WHERE id = ? AND title_by IN ('words', 'faro') AND title = ?", title, conversationId, expected ?? '')
    if (!r.changes) return false
    bus.publish({ type: 'conversation.updated', conversation: this.get(conversationId) })
    return true
  }

  /** Applies any secrets already redacted in `conversationId` across all text fields of `TaskProgress`. */
  maskTaskProgress(conversationId: string, progress: TaskProgress | null): TaskProgress | null {
    if (!progress) return null
    const hid = this.hidden.get(conversationId)
    let cur: unknown = normalizeTaskProgress(progress)
    if (hid?.length) {
      for (const { value, mask } of hid) {
        const written = JSON.stringify(value).slice(1, -1)
        cur = withoutSecret(cur, value, mask)
        if (written !== value) cur = withoutSecret(cur, written, mask)
      }
    }
    return parseTaskProgress(cur) ?? normalizeTaskProgress(progress)
  }

  update(conversationId: string, patch: { title?: string; titleBy?: 'words'; summary?: string; summaryUntil?: number; reflectedUntil?: number; tainted?: boolean; incognito?: boolean; taskProgress?: TaskProgress | null }) {
    // Where untrusted content began, written once: a guarded skill review reads her words and the agent's own text
    // only before it (skills/review.ts redactedTranscript).
    if (patch.tainted) {
      this.db.run(
        'UPDATE conversations SET tainted_from_seq = (SELECT COALESCE(MAX(seq), 0) FROM messages WHERE conversation_id = ?) WHERE id = ? AND tainted = 0 AND tainted_from_seq IS NULL',
        conversationId,
        conversationId,
      )
    }
    const maskedProgress = patch.taskProgress === undefined ? undefined : this.maskTaskProgress(conversationId, patch.taskProgress)
    this.db.update('conversations', conversationId, {
      title: patch.title,
      title_by: patch.titleBy,
      summary: patch.summary,
      summary_until: patch.summaryUntil,
      reflected_until: patch.reflectedUntil,
      tainted: patch.tainted === undefined ? undefined : patch.tainted ? 1 : 0,
      incognito: patch.incognito === undefined ? undefined : patch.incognito ? 1 : 0,
      task_progress: maskedProgress === undefined ? undefined : maskedProgress === null ? null : JSON.stringify(maskedProgress),
      // How far reflection has read is Faro's own bookkeeping, not the chat moving: it must not make an older chat
      // the «current» one (current(), where notices and questions land) nor reorder her history.
      updated_at: Object.keys(patch).every((k) => k === 'reflectedUntil' || k === 'taskProgress' || (patch as Record<string, unknown>)[k] === undefined) ? undefined : now(),
    })
    if (patch.summaryUntil !== undefined) this.dropOldCaptures(conversationId, patch.summaryUntil)
    bus.publish({ type: 'conversation.updated', conversation: this.get(conversationId) })
  }

  /**
   * Persists compact task progress directly in O(1) without emitting `conversation.updated` so step updates
   * never force the conversation list to refetch while live UI receives `task.progress` events.
   */
  setTaskProgress(conversationId: string, progress: TaskProgress | null): TaskProgress | undefined {
    const masked = this.maskTaskProgress(conversationId, progress)
    this.db.run('UPDATE conversations SET task_progress = ? WHERE id = ?', masked ? JSON.stringify(masked) : null, conversationId)
    return masked ?? undefined
  }

  /**
   * The screenshots a tool gave the model (hidden «tool-image» messages) are read only while they are in its window:
   * once the summary covers them nothing reads them again (the apps never show them, and the agent can always take
   * a new one). Their files leave media/ then, not when the chat is deleted. Each one was saved for its own message,
   * so no other message refers to it.
   */
  private dropOldCaptures(conversationId: string, throughSeq: number) {
    const rows = this.db.all<{ images: string }>("SELECT images FROM messages WHERE conversation_id = ? AND source = 'tool-image' AND seq <= ? AND images IS NOT NULL", conversationId, throughSeq)
    if (!rows.length) return
    this.db.run("UPDATE messages SET images = NULL WHERE conversation_id = ? AND source = 'tool-image' AND seq <= ? AND images IS NOT NULL", conversationId, throughSeq)
    for (const r of rows) for (const stored of parseJson<StoredImage[]>(r.images, [])) if (typeof stored?.id === 'string') this.removeMedia(stored.id)
  }

  /**
   * A key was on the page the agent's browser showed (provider_connect found it): the screenshots a tool gave the model
   * since her message are not stored in the history (their files leave media/), as the text that held the key is not.
   * The model goes on seeing them, and those the rest of the turn takes, until the turn ends (sweepKeyCaptures).
   * Which message they go from is kept on disk, so a quit, an update or a crash before that end still drops them at
   * the next start (sweepLeftKeyCaptures).
   */
  keepNoCaptures(conversationId: string, sinceMessageId: string | undefined) {
    if (!sinceMessageId || this.db.setting<string | null>(`${KEY_CAPTURES}${conversationId}`, null) !== null) return
    this.db.setSetting(`${KEY_CAPTURES}${conversationId}`, sinceMessageId)
  }

  /** When a turn ends, however it ends: the screenshots it kept out with keepNoCaptures leave the history. */
  sweepKeyCaptures(conversationId: string) {
    const since = this.db.setting<string | null>(`${KEY_CAPTURES}${conversationId}`, null)
    if (since === null) return
    this.dropCapturesSince(conversationId, since)
    this.db.run('DELETE FROM settings WHERE key = ?', `${KEY_CAPTURES}${conversationId}`)
  }

  /** At the start, before any turn runs: what a turn the previous process cut had kept out goes now. */
  sweepLeftKeyCaptures() {
    const left = this.db.all<{ key: string }>('SELECT key FROM settings WHERE key LIKE ?', `${KEY_CAPTURES}%`)
    for (const { key } of left) this.sweepKeyCaptures(key.slice(KEY_CAPTURES.length))
  }

  private dropCapturesSince(conversationId: string, sinceMessageId: string) {
    const from = this.db.get<{ seq: number }>('SELECT seq FROM messages WHERE id = ? AND conversation_id = ?', sinceMessageId, conversationId)?.seq
    if (from === undefined) return
    const rows = this.db.all<{ images: string }>("SELECT images FROM messages WHERE conversation_id = ? AND source = 'tool-image' AND seq > ? AND images IS NOT NULL", conversationId, from)
    if (rows.length) {
      this.db.run("UPDATE messages SET images = NULL WHERE conversation_id = ? AND source = 'tool-image' AND seq > ? AND images IS NOT NULL", conversationId, from)
      for (const r of rows) for (const stored of parseJson<StoredImage[]>(r.images, [])) if (typeof stored?.id === 'string') this.removeMedia(stored.id)
    }
    // The same pixels, kept for her by a visual (show_image, a gallery or a slide that said «screen»): the files go, and
    // the message stops drawing what is no longer there (nothing but its own words stays).
    for (const m of this.db.all<{ id: string; meta: string }>("SELECT id, meta FROM messages WHERE conversation_id = ? AND role = 'tool' AND seq > ? AND meta LIKE '%\"captures\"%'", conversationId, from)) {
      const { captures, visual, ...rest } = parseJson<Record<string, unknown>>(m.meta, {})
      const gone = new Set((Array.isArray(captures) ? captures : []).filter((c): c is string => typeof c === 'string' && MEDIA_ID.test(c)))
      const shown = visual && typeof visual === 'object' ? withoutPictures(visual as VisualPayload, gone) : undefined
      this.updateMessage(m.id, { meta: { ...rest, ...(shown ? { visual: shown } : {}) } })
      for (const picture of gone) this.removeMedia(picture)
    }
  }

  /**
   * Deletes a conversation and its images, screenshots and attached files in media/ (unless another conversation
   * still shows the same one). Rows are overwritten in the file (secure_delete); backups are refreshed by whoever
   * listens.
   */
  delete(conversationId: string) {
    this.db.setSetting('memory.continuity.revision', this.db.setting('memory.continuity.revision', 0) + 1)
    const images = this.mediaOf(conversationId)
    const agentId = this.db.get<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', conversationId)?.agent_id
    const attached = this.db.all<{ files: string }>('SELECT files FROM messages WHERE conversation_id = ? AND files IS NOT NULL', conversationId).flatMap((r) => parseJson<StoredFile[]>(r.files, []))
    const origin = `%"conversationId":"${conversationId}"%`
    const derived = this.db.all<{ conversation_id: string }>(DERIVED_FROM_CHAT, origin, origin)
    for (const row of derived) this.db.run("UPDATE conversations SET summary = '', memory_snapshot = '' WHERE id = ?", row.conversation_id)
    this.db.run(CLEAR_CONTINUITY, origin)
    this.db.run(CLEAR_RECALL, origin)
    // Standing instructions remain until she removes them; the deleted chat's quote and references do not. What they
    // carry of her bank data was kept on each when it was said (gate/preferences.ts).
    this.db.run("UPDATE standing_instructions SET quote = '', conversation_id = NULL, message_id = NULL WHERE conversation_id = ?", conversationId)
    // A payment made from an incognito chat is never told afterwards (services/own-activity.ts): its row keeps that the
    // chat was incognito once the chat is gone.
    this.db.run('UPDATE ledger SET incognito = 1 WHERE conversation_id = ? AND EXISTS (SELECT 1 FROM conversations WHERE id = ? AND incognito = 1)', conversationId, conversationId)
    this.db.tx(() => {
      // A private handoff can originate in a kept chat whose current turn saw incognito content. Its message
      // belongs to the private destination too, whether it expires or she deletes that destination herself.
      this.db.run("DELETE FROM agent_messages WHERE incognito = 1 AND type = 'handoff' AND json_valid(data) AND json_extract(data, '$.handoffConversationId') = ?", conversationId)
      // Removing the original room also withdraws its one-off assignment. The scheduler may not
      // rebuild it under a new history; the text-free request receipt still rejects a lost reply.
      this.db.run('DELETE FROM tasks WHERE conversation_id=? AND assignment_state IS NOT NULL', conversationId)
      this.db.run('DELETE FROM conversations WHERE id = ?', conversationId)
    })
    // What the other conversations still show, read once (not one scan of the table per picture).
    const used = images.size || attached.length ? this.mediaReferenced() : new Set<string>()
    for (const mediaId of images) if (!used.has(mediaId)) this.removeMedia(mediaId)
    bus.publish({ type: 'conversation.updated', deleted: conversationId })
    try {
      const gone = attached.filter((f) => typeof f?.id === 'string' && typeof f?.name === 'string' && !used.has(f.id))
      if (agentId && gone.length) this.filesGone?.(agentId, gone)
    } catch {}
    try {
      this.afterDelete?.(conversationId)
    } catch {}
  }

  /**
   * The messages after `seq` leave the conversation, with the pictures, screenshots and files they showed (unless a
   * message elsewhere still refers to them): a quiet background pass leaves no trace, files included. If taint only
   * began inside the erased messages (after `seq`, and past any compacted summary), the conversation's taint is cleared
   * too so erased quiet passes never permanently taint future clean runs.
   */
  deleteSince(conversationId: string, seq: number) {
    const ids = this.mediaOf(conversationId, seq)
    this.truncations.set(conversationId, (this.truncations.get(conversationId) ?? 0) + 1)
    this.db.tx(() => {
      this.db.run('DELETE FROM messages WHERE conversation_id = ? AND seq > ?', conversationId, seq)
      const row = this.db.get<{ tainted: number; tainted_from_seq: number | null; summary_until: number | null }>(
        'SELECT tainted, tainted_from_seq, summary_until FROM conversations WHERE id = ?',
        conversationId,
      )
      if (row?.tainted && row.tainted_from_seq !== null && row.tainted_from_seq > seq && (row.summary_until ?? 0) < row.tainted_from_seq) {
        this.db.run('UPDATE conversations SET tainted = 0, tainted_from_seq = NULL WHERE id = ?', conversationId)
      }
    })
    this.discardMedia([...ids])
  }

  /** Ids in media/ a conversation's messages (those after `afterSeq`, if given) show or point at (pictures, attached files, screenshots, a visual's pictures and files). */
  private mediaOf(conversationId: string, afterSeq = -1): Set<string> {
    const ids = new Set<string>()
    for (const r of this.db.all("SELECT images, files, meta FROM messages WHERE conversation_id = ? AND seq > ? AND (images IS NOT NULL OR files IS NOT NULL OR meta LIKE '%img_%' OR meta LIKE '%fil_%')", conversationId, afterSeq)) {
      for (const stored of [...parseJson<StoredImage[]>(r.images, []), ...parseJson<StoredFile[]>(r.files, [])]) if (typeof stored?.id === 'string') ids.add(stored.id)
      for (const m of String(r.meta ?? '').matchAll(/(?:img|fil)_[a-z0-9]+/g)) ids.add(m[0])
    }
    return ids
  }

  /**
   * Every picture and file id a message (or a message still waiting in a queue) refers to, in one pass over the
   * table: asking per id walked the whole table each time (a LIKE '%…%' no index serves), media × messages at startup.
   */
  private mediaReferenced(): Set<string> {
    const ids = new Set<string>()
    const take = (text: unknown) => {
      for (const m of String(text ?? '').matchAll(MEDIA_REF)) ids.add(m[0])
    }
    for (const r of this.db.all("SELECT images, files, meta FROM messages WHERE images IS NOT NULL OR files IS NOT NULL OR meta LIKE '%img_%' OR meta LIKE '%fil_%'")) {
      take(r.images)
      take(r.files)
      take(r.meta)
    }
    for (const r of this.db.all('SELECT input FROM run_queue')) take(r.input)
    return ids
  }

  /** A picture (with its .mime) or an attached file (with the text read out of it, .txt). */
  private removeMedia(mediaId: string) {
    if (!MEDIA_ID.test(mediaId)) return
    for (const suffix of ['', '.mime', '.txt']) rmSync(join(this.mediaDir, `${mediaId}${suffix}`), { force: true })
  }

  /** Pictures and files kept for a message that was then refused: removed at once, unless something refers to them. */
  discardMedia(mediaIds: string[]) {
    if (!mediaIds.length) return
    const used = this.mediaReferenced()
    for (const mediaId of mediaIds) if (!used.has(mediaId)) this.removeMedia(mediaId)
  }

  /**
   * Pictures and files nothing refers to any more (left by an older version, or a crash between saving and storing).
   * `keepIn`: where they go instead of being deleted (the folder of a damaged database kept aside: the newer files its
   * messages refer to are not referenced by the older copy that took its place, and are not lost with it).
   */
  sweepMedia(olderThanMs = 10 * 60_000, keepIn?: string): number {
    let removed = 0
    let names: string[] = []
    try {
      names = readdirSync(this.mediaDir)
    } catch {
      return 0
    }
    // A folder a video's picture was made in, or a photo of her library exported to, that a crash left behind
    // (tools/visual-media.ts poster, fromPhotos): nothing refers to it.
    for (const name of names.filter((n) => /^\.(cartel|fotos)-/.test(n))) {
      try {
        if (Date.now() - statSync(join(this.mediaDir, name)).mtimeMs >= olderThanMs) rmSync(join(this.mediaDir, name), { recursive: true, force: true })
      } catch {}
    }
    const old = names.filter((name) => {
      if (!MEDIA_ID.test(name)) return false
      try {
        return Date.now() - statSync(join(this.mediaDir, name)).mtimeMs >= olderThanMs
      } catch {
        return false
      }
    })
    if (!old.length) return 0
    const used = this.mediaReferenced()
    for (const name of old) {
      if (used.has(name)) continue
      if (keepIn) {
        try {
          mkdirSync(join(keepIn, 'media'), { recursive: true, mode: 0o700 })
          for (const suffix of ['.mime', '.txt', '']) if (existsSync(join(this.mediaDir, name + suffix))) renameSync(join(this.mediaDir, name + suffix), join(keepIn, 'media', name + suffix))
          removed++
        } catch {} // Not moved: it stays where it is, never deleted.
        continue
      }
      this.removeMedia(name)
      removed++
    }
    return removed
  }

  /**
   * Interrupted calls that can still receive a result in this conversation, oldest first. An id reused on a later
   * turn now belongs to its latest call. pairToolCalls supplies the unknown outcome for a superseded call.
   */
  unanswered(conversationId: string, sinceSeq = 0): { messageSeq: number; call: ToolCall; first: boolean }[] {
    const rows = this.db.all("SELECT seq, tool_calls FROM messages WHERE conversation_id = ? AND role = 'assistant' AND tool_calls IS NOT NULL AND seq > ? ORDER BY seq DESC LIMIT 20", conversationId, sinceSeq)
    if (!rows.length) return []
    // Providers may reuse a call id on a later turn. Its older receipt belongs only to the earlier owner.
    const receipts = new Map<string, number>()
    for (const row of this.db.all<{ tool_call_id: string; seq: number }>(
      "SELECT tool_call_id, max(seq) AS seq FROM messages WHERE conversation_id = ? AND role = 'tool' AND seq > ? GROUP BY tool_call_id", conversationId, rows.at(-1)!.seq,
    )) {
      receipts.set(row.tool_call_id, row.seq)
    }
    const seen = new Set<string>()
    const out: { messageSeq: number; call: ToolCall; first: boolean }[] = []
    for (const r of rows) {
      const pending: typeof out = []
      for (const call of parseJson<ToolCall[]>(r.tool_calls, [])) {
        if (seen.has(call.id)) continue
        seen.add(call.id)
        const owner = Number(r.seq)
        if ((receipts.get(call.id) ?? 0) > owner) continue
        pending.push({ messageSeq: owner, call, first: pending.length === 0 })
      }
      out.unshift(...pending)
    }
    return out
  }

  messages(conversationId: string, opts: { afterSeq?: number; beforeSeq?: number; limit?: number; includeHidden?: boolean; marks?: boolean } = {}): Message[] {
    // `marks`: the hidden entries that open a stretch of a turn come too (the chat draws them as a hairline).
    // `beforeSeq`: the last `limit` before that one (what the chat shows when she asks for what came earlier).
    const visible = opts.includeHidden ? '' : opts.marks ? `AND (hidden = 0 OR (role = 'user' AND (source IN (${MARK_SOURCES.map(() => '?').join(', ')}) OR source LIKE 'agent:%')))` : 'AND hidden = 0'
    const rows = this.db.all(
      `SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? AND seq > ? AND seq < ? ${visible} ORDER BY seq DESC LIMIT ?) ORDER BY seq`,
      conversationId,
      opts.afterSeq ?? 0,
      opts.beforeSeq ?? Number.MAX_SAFE_INTEGER,
      ...(opts.marks && !opts.includeHidden ? MARK_SOURCES : []),
      opts.limit ?? 100_000,
    )
    return rows.map(toMessage)
  }

  /** The id of her latest direct message (directHuman) in the conversation, found by the database without loading the chat. */
  lastDirectHumanId(conversationId: string): string | undefined {
    const r = this.db.get(`SELECT id, meta FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN (${HUMAN_SOURCES.map(() => '?').join(', ')}) ORDER BY seq DESC LIMIT 1`, conversationId, ...HUMAN_SOURCES)
    if (!r) return undefined
    const meta = parseJson<Record<string, unknown> | undefined>(r.meta, undefined)
    // A correction, or an explicit message still waiting to be read, may supersede an old instruction.
    // Neither is itself an instruction from which another run may derive authority.
    return meta?.instructionRevoked || (meta?.delivery === 'queue' && meta.queued === true) ? undefined : String(r.id)
  }

  /** Whether any message after `afterSeq` (hidden ones too) passes `test`, reading only role, source and hidden: no content to parse. */
  someAfter(conversationId: string, afterSeq: number, test: (m: { role: string; source: string; hidden: boolean }) => boolean): boolean {
    const rows = this.db.all('SELECT role, source, hidden FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq', conversationId, afterSeq)
    return rows.some((r) => test({ role: String(r.role), source: String(r.source ?? ''), hidden: !!r.hidden }))
  }

  message(messageId: string): Message | undefined {
    const r = this.db.get('SELECT * FROM messages WHERE id = ?', messageId)
    return r ? toMessage(r) : undefined
  }

  add(conversationId: string, m: Omit<Message, 'id' | 'seq' | 'conversationId' | 'createdAt' | 'context' | 'reasoning' | 'source' | 'hidden'> & Partial<Pick<Message, 'id' | 'context' | 'reasoning' | 'source' | 'hidden'>>, publish = true): Message {
    const messageId = m.id ?? id('msg')
    const ts = now()
    const hid = this.hidden.get(conversationId)
    if (hid) m = hiding(m, hid)
    this.db.insert('messages', {
      id: messageId,
      conversation_id: conversationId,
      role: m.role,
      content: m.content,
      context: m.context ?? '',
      reasoning: m.reasoning ?? '',
      tool_calls: m.toolCalls?.length ? JSON.stringify(m.toolCalls) : null,
      tool_call_id: m.toolCallId ?? null,
      tool_name: m.toolName ?? null,
      images: m.images?.length ? JSON.stringify(m.images) : null,
      files: m.files?.length ? JSON.stringify(m.files) : null,
      meta: m.meta ? JSON.stringify(m.meta) : null,
      usage: m.usage ? JSON.stringify(m.usage) : null,
      source: m.source ?? 'app',
      hidden: m.hidden ? 1 : 0,
      provider: m.provider ?? null,
      model: m.model ?? null,
      recalled: m.recalled?.length ? JSON.stringify(m.recalled) : null,
      created_at: ts,
    })
    this.db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', ts, conversationId)
    // A document is content from outside (services/attachments.ts), and from now on it is in what this conversation's
    // model reads — whichever way the message got here: sent, queued while the agent worked, kept while paused. So is
    // a card, a passage of a page or a source she points to (services/refs.ts); words of Faro's own answer are not.
    const outside = !!m.files?.length || (m.role === 'user' && refsTaint(storedRefs(m.meta)))
    if (outside && !this.get(conversationId).tainted) this.update(conversationId, { tainted: true })
    const message = this.message(messageId)!
    if (publish && !message.hidden) bus.publish({ type: 'message.created', message: publicMessage(message) })
    else if (publish && isMark(message)) bus.publish({ type: 'message.mark' as FaroEvent['type'], message: publicMark(message) })
    return message
  }

  /**
   * Completes or changes a stored message: her words get their <contexto> and what was recalled once read, a message
   * that waited is taken in (`meta`), one she took back is hidden. The apps hear it (`message.updated`).
   */
  updateMessage(messageId: string, patch: { context?: string; recalled?: string[]; meta?: Record<string, unknown> | null; hidden?: boolean }, publish = true): Message | undefined {
    const before = this.message(messageId)
    if (!before) return undefined
    const meta = patch.meta === undefined ? undefined : patch.meta === null || !Object.keys(patch.meta).length ? null : JSON.stringify(patch.meta)
    const changes: [column: string, value: string | number | null][] = []
    if (patch.context !== undefined) changes.push(['context', patch.context])
    if (patch.recalled !== undefined) changes.push(['recalled', patch.recalled.length ? JSON.stringify(patch.recalled) : null])
    if (meta !== undefined) changes.push(['meta', meta])
    if (patch.hidden !== undefined) changes.push(['hidden', patch.hidden ? 1 : 0])
    if (!changes.length) return before
    this.db.run(`UPDATE messages SET ${changes.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`, ...changes.map(([, v]) => v), messageId)
    const after = this.message(messageId)!
    if (publish && (!before.hidden || !after.hidden)) bus.publish({ type: 'message.updated', message: after.hidden ? { id: after.id, conversationId: after.conversationId, hidden: true } : publicMessage(after) })
    return after
  }

  /**
   * The pictures of an article's body Faro's reader brought for one card of a visual (api/reader.ts), in the order of
   * its figures ('' for one that could not be had): kept with the visual's message, so the next reading shows the
   * same ones, they go with the conversation and no sweep takes them. Nothing on screen changes: no notice.
   */
  noteReaderFigures(messageId: string, ref: number, ids: string[]): boolean {
    const m = this.message(messageId)
    if (!m) return false
    const before = m.meta?.reader
    const reader = { ...(before && typeof before === 'object' && !Array.isArray(before) ? before : {}), [String(ref)]: ids }
    this.db.run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify({ ...m.meta, reader }), messageId)
    return true
  }

  /**
   * A message of hers she took back before the agent read it («Quitar»): it leaves the conversation for good, with the
   * pictures and files it carried, so no step, turn or summary reads it. The apps hear it as gone (hidden).
   */
  withdraw(messageId: string, queueRowId?: string, redirect = false): boolean {
    const m = this.message(messageId)
    if (!m) return false
    this.db.tx(() => {
      if (queueRowId) this.db.run('DELETE FROM run_queue WHERE id = ? AND conversation_id = ?', queueRowId, m.conversationId)
      if (m.meta && (redirect || (m.meta.delivery === 'queue' && m.meta.requestId))) {
        // A delayed mobile retry must not restore withdrawn words or attachments. Keep only an opaque id receipt.
        this.db.run("UPDATE messages SET content = '', context = '', reasoning = '', files = NULL, images = NULL, hidden = 1, meta = ? WHERE id = ?",
          JSON.stringify({ delivery: 'queue', requestId: m.meta.requestId, withdrawn: true, ...(redirect ? { taskRedirected: true } : {}),
            ...(m.source === 'task-followup' ? { taskFollowup: m.meta.taskFollowup, taskTrunkOrigin: m.meta.taskTrunkOrigin,
              taskChoiceOrigin: m.meta.taskChoiceOrigin, taskChoiceTaint: m.meta.taskChoiceTaint, taskChoiceText: m.meta.taskChoiceText, taskImplicit: m.meta.taskImplicit } : {}) }), messageId)
      } else this.db.run('DELETE FROM messages WHERE id = ?', messageId)
    })
    if (!redirect) bus.publish({ type: 'message.updated', message: { id: m.id, conversationId: m.conversationId, hidden: true } })
    this.discardMedia([...(m.images ?? []), ...(m.files ?? [])].map((x) => x.id).filter((x): x is string => typeof x === 'string'))
    return true
  }

  /**
   * A secret that reached this conversation in clear (a page the agent read showed it) leaves what is kept of it:
   * the words, the reasoning, the tool results and the calls of its messages hold `mask` instead, so no later turn,
   * summary or reflection reads it. So does what a provider replays word for word (`meta`: its blocks of text, its
   * calls, its reasoning); a block the provider signed cannot be edited, so one that carries the secret goes whole
   * (withoutSecret). A screenshot is left as it is. Returns how many messages changed.
   */
  redact(conversationId: string, value: string, mask: string): number {
    if (!value) return 0
    const list = this.hidden.get(conversationId) ?? []
    if (!list.some((h) => h.value === value)) list.push({ value, mask })
    this.hidden.delete(conversationId)
    this.hidden.set(conversationId, list) // newest last: the oldest conversations are forgotten first
    if (this.hidden.size > 200) this.hidden.delete(this.hidden.keys().next().value!)
    const done = this.db.run(
      `UPDATE messages SET content = replace(content, ?1, ?2), reasoning = replace(reasoning, ?1, ?2), context = replace(context, ?1, ?2), tool_calls = replace(tool_calls, ?1, ?2)
       WHERE conversation_id = ?3 AND (instr(content, ?1) OR instr(reasoning, ?1) OR instr(context, ?1) OR instr(COALESCE(tool_calls, ''), ?1))`,
      value,
      mask,
      conversationId,
    )
    // As JSON writes it, too: a value with a quote or a backslash in it.
    const written = JSON.stringify(value).slice(1, -1)
    const replayed = this.db.all<{ id: string; meta: string }>('SELECT id, meta FROM messages WHERE conversation_id = ? AND meta IS NOT NULL AND (instr(meta, ?) OR instr(meta, ?))', conversationId, value, written)
    for (const row of replayed) {
      const meta = parseJson<unknown>(row.meta, null)
      if (meta) this.db.run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify(withoutSecret(meta, value, mask)), row.id)
    }
    const progressRow = this.db.get<{ task_progress: string | null }>('SELECT task_progress FROM conversations WHERE id = ? AND task_progress IS NOT NULL', conversationId)
    let scrubbedProgress = parseTaskProgress(progressRow?.task_progress)
    if (progressRow?.task_progress && (progressRow.task_progress.includes(value) || progressRow.task_progress.includes(written))) {
      const parsed = parseJson<unknown>(progressRow.task_progress, null)
      const wiped = parsed ? withoutSecret(parsed, value, mask) : undefined
      scrubbedProgress = parseTaskProgress(written !== value && wiped ? withoutSecret(wiped, written, mask) : wiped)
      this.db.run('UPDATE conversations SET task_progress = ? WHERE id = ?', scrubbedProgress ? JSON.stringify(scrubbedProgress) : null, conversationId)
    }
    this.onProgressScrubbed?.(conversationId, scrubbedProgress)
    return Number(done.changes) + replayed.length
  }

  saveImage(data: Buffer, mime: string): StoredImage {
    const imageId = id('img')
    writeFileSync(join(this.mediaDir, imageId), data)
    writeFileSync(join(this.mediaDir, `${imageId}.mime`), mime)
    return { id: imageId, mime }
  }

  readImage(imageId: string): { data: Buffer; mime: string } | undefined {
    if (!/^img_[a-z0-9]+$/.test(imageId)) return undefined
    const mime = this.readKept(`${imageId}.mime`, 256)?.toString('utf8')
    const data = mime ? this.readKept(imageId) : undefined
    return data && mime ? { data, mime } : undefined
  }

  /**
   * A file of media/ opened as it was kept (OPEN_KEPT): a plain file with one name, its descriptor and its size from
   * that descriptor; undefined when it is missing or anything else. The caller closes it.
   */
  openKept(name: string): { fd: number; size: number } | undefined {
    if (!/^(img|fil)_[a-z0-9]+(\.mime)?$/.test(name)) return undefined
    let fd: number | undefined
    try {
      fd = openSync(join(this.mediaReal, name), OPEN_KEPT)
      const st = fstatSync(fd)
      if (st.isFile() && st.nlink === 1) return { fd, size: st.size }
    } catch {}
    if (fd !== undefined) closeSync(fd)
    return undefined
  }

  /** A file of media/ read whole as it was kept (openKept), up to `max` bytes; undefined past it or when it is not one. */
  private readKept(name: string, max = Infinity): Buffer | undefined {
    const kept = this.openKept(name)
    if (!kept) return undefined
    try {
      return kept.size <= max ? readFileSync(kept.fd) : undefined
    } catch {
      return undefined
    } finally {
      closeSync(kept.fd)
    }
  }

  /**
   * Keeps a document she attached, and the text read out of it, next to the pictures. The bytes stay as they came
   * (a tool may hand the file on); only the text ever reaches a model.
   */
  saveFile(data: Buffer, info: Omit<StoredFile, 'id' | 'size' | 'chars'>, text: string): StoredFile {
    const fileId = id('fil')
    writeFileSync(join(this.mediaDir, fileId), data, { mode: 0o600 })
    if (text) writeFileSync(join(this.mediaDir, `${fileId}.txt`), text, { mode: 0o600 })
    return { id: fileId, ...info, size: data.length, chars: text.length }
  }

  /**
   * Keeps a file Faro hands her in the chat (tools/visual-media.ts) next to the pictures, copied as it is from `fd`
   * a piece at a time: a video of a gigabyte never sits in memory whole. Its id and how many bytes it has, or 'heavy'
   * when it held more than `max` (it grew while it was read): nothing of it is kept then. `media`: a video's or a
   * sound's type, kept beside it so it is served as one (sharedFile). `signal`: the run it is for; stopped (her chat
   * deleted, say), the copy ends where it is and nothing of it stays.
   */
  async keepShared(fd: number, max: number, media?: string, signal?: AbortSignal): Promise<{ id: string; size: number } | 'heavy'> {
    const fileId = id('fil')
    const path = join(this.mediaDir, fileId)
    const piece = Buffer.allocUnsafe(1 << 20)
    let size = 0
    try {
      signal?.throwIfAborted()
      const out = await open(path, 'wx', 0o600)
      try {
        for (;;) {
          signal?.throwIfAborted()
          const { bytesRead } = await readAt(fd, piece, 0, piece.length, size)
          if (!bytesRead) break
          size += bytesRead
          if (size > max) break
          await out.write(piece, 0, bytesRead)
        }
      } finally {
        await out.close()
      }
      if (size > max) {
        this.removeMedia(fileId)
        return 'heavy'
      }
      if (media && MEDIA_TYPES.has(media)) writeFileSync(`${path}.mime`, media, { mode: 0o600 })
    } catch (e) {
      this.removeMedia(fileId)
      throw e
    }
    return { id: fileId, size }
  }

  /**
   * A folder of its own inside media/, where media/ really is (what is opened from it goes through no link), for a
   * moment's work: a photo of her library that Photos exports to be handed on (tools/visual-media.ts). The caller
   * removes it; what a crash leaves goes with the next sweep and with «Borrar todo».
   */
  workFolder(prefix: '.fotos-'): string {
    return mkdtempSync(join(this.mediaReal, prefix))
  }

  /** Where a picture or a file of the conversations is kept (to read it again: a video's length, its picture). */
  mediaPath(mediaId: string): string | undefined {
    return MEDIA_ID.test(mediaId) ? join(this.mediaDir, mediaId) : undefined
  }

  /** Lets go of a picture or a file kept for something that was then not shown: nothing refers to it yet. */
  dropKept(mediaId: string) {
    this.removeMedia(mediaId)
  }

  /**
   * A file Faro handed her, for her apps to open, save, share or play: only one a tool's visual names (its message's
   * meta). Opened as it was kept (openKept), so what is served is read from that descriptor and nothing put in its
   * place since; how many bytes it has, and the type of a video or a sound (anything else is plain bytes). The caller
   * closes `fd`. A document she attached herself stays what it was, a label: nothing serves its bytes.
   */
  sharedFile(fileId: string): { fd: number; size: number; media?: string } | undefined {
    if (!/^fil_[a-z0-9]+$/.test(fileId)) return undefined
    if (!this.db.get("SELECT 1 FROM messages WHERE role = 'tool' AND meta LIKE ? LIMIT 1", `%"file":"${fileId}"%`)) return undefined
    const kept = this.openKept(fileId)
    if (!kept) return undefined
    const media = this.readKept(`${fileId}.mime`, 64)?.toString('utf8')
    return { ...kept, ...(media && MEDIA_TYPES.has(media) ? { media } : {}) }
  }

  /** The text read out of an attached file, if it had any. */
  fileText(fileId: string): string | undefined {
    if (!/^fil_[a-z0-9]+$/.test(fileId)) return undefined
    try {
      return readFileSync(join(this.mediaDir, `${fileId}.txt`), 'utf8')
    } catch {
      return undefined
    }
  }

  /** A file attached in this conversation (one of its messages names it), as stored. */
  attachedFile(conversationId: string, fileId: string): StoredFile | undefined {
    if (!/^fil_[a-z0-9]+$/.test(fileId)) return undefined
    for (const r of this.db.all('SELECT files FROM messages WHERE conversation_id = ? AND files LIKE ?', conversationId, `%${fileId}%`)) {
      const found = parseJson<StoredFile[]>(r.files, []).find((f) => f.id === fileId)
      if (found) return found
    }
    return undefined
  }

  /** What a message's attached files add to its words for the model: their text, fenced as outside content. */
  filesContext(m: Pick<Message, 'files'>): string {
    return m.files?.length ? filesBlock(m.files, (fileId) => this.fileText(fileId)) : ''
  }

  /** Memory ids already recalled in the current window: the model still sees them, so they are not repeated. */
  recalledInWindow(conversation: Conversation): string[] {
    return this.db
      .all('SELECT recalled FROM messages WHERE conversation_id = ? AND seq > ? AND recalled IS NOT NULL', conversation.id, conversation.summaryUntil)
      .flatMap((r) => parseJson<string[]>(r.recalled, []))
  }

  /** When the conversation last had a message: the prompt cache is warm only shortly after. */
  lastActivity(conversationId: string): string | undefined {
    return this.db.get<{ created_at: string }>('SELECT created_at FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1', conversationId)?.created_at
  }

  /**
   * The pictures of the window that stay out of this request, so that it never grows past what a provider takes
   * (Gemini refuses inline requests over 20 MB, Anthropic over 32 MB). Under the provider's budget (imageBudget) nothing is left out. Over it,
   * the oldest screenshots a tool returned go first (the agent can always take a new one), then her oldest pictures,
   * until what is left is half the budget: the same pictures stay out on the steps that follow, so the cached prefix
   * is not rewritten at every step.
   */
  private picturesLeftOut(window: Message[], budget: number, decoded?: ReadonlyMap<string, Picture | null>): Set<string> {
    const all: { id: string; size: number; tool: boolean }[] = []
    for (const m of window) {
      if (m.role !== 'user') continue
      for (const img of m.images ?? []) {
        if (!/^img_[a-z0-9]+$/.test(img.id)) continue
        let size = 0
        try {
          const original = statSync(join(this.mediaDir, img.id)).size
          const replacement = decoded?.get(img.id)
          size = replacement === undefined ? original : replacement?.data.length ?? 0
        } catch {
          continue
        }
        all.push({ id: img.id, size, tool: m.source === 'tool-image' })
      }
    }
    let total = all.reduce((n, p) => n + p.size, 0)
    const out = new Set<string>()
    if (total <= budget) return out
    for (const tool of [true, false]) {
      for (const p of all) {
        if (total <= budget / 2) return out
        if (p.tool !== tool) continue
        out.add(p.id)
        total -= p.size
      }
    }
    return out
  }

  /** Prepare old attachments on demand, keeping the original file available to the person. */
  async providerHistory(conversation: Conversation, vision: boolean, throughSeq = Infinity, provider?: string, forLearning = false, decoded = new Map<string, Picture | null>()): Promise<ChatMessage[]> {
    if (!vision) return this.history(conversation, false, throughSeq, provider, forLearning)
    const pending = new Map<string, Picture>()
    const build = () => this.history(conversation, true, throughSeq, provider, forLearning, { decoded, pending })
    let history = build()
    while (pending.size) {
      for (const [id, file] of pending) {
        const result = await forModel(file.data, file.mime)
        decoded.set(id, 'left' in result ? null : result)
      }
      pending.clear()
      history = build()
    }
    return history
  }

  /** Rebuild provider-neutral history; images are inlined only if the model can see them. */
  history(conversation: Conversation, vision: boolean, throughSeq = Infinity, provider?: string, forLearning = false, pictures?: { decoded: ReadonlyMap<string, Picture | null>; pending: Map<string, Picture> }): ChatMessage[] {
    const out: ChatMessage[] = []
    // A code she gave for a page (source `code`, services/codes.ts) is a masked bubble on her screen, never the model's to read.
    let window = readingOrder(this.messages(conversation.id, { afterSeq: conversation.summaryUntil, includeHidden: true }).filter((m) => m.seq <= throughSeq && m.source !== 'error' && m.source !== 'intro' && m.source !== 'stop' && m.source !== 'relief' && m.source !== 'code'))
    if (forLearning) window = authenticationSafeWindow(this.db, conversation.id, window)
    // Attached files' text, newest message first, up to the window's share; an older message's files are then only
    // named. What a stored message shows changes only when a newer one brings files of its own.
    const attached = new Map<string, string>()
    let shown = 0
    for (const m of [...window].reverse()) {
      if (m.role !== 'user' || !m.files?.length) continue
      const block = this.filesContext(m)
      const fits = shown + block.length <= FILE_TEXT_PER_WINDOW || shown === 0
      attached.set(m.id, fits ? block : filesStub(m.files))
      if (fits) shown += block.length
    }
    const leftOut = vision ? this.picturesLeftOut(window, imageBudget(provider), pictures?.decoded) : new Set<string>()
    for (const m of window) {
      // Where her message is read, the key her screen sent it with, what she pointed to and the reader's pictures are
      // Faro's own bookkeeping, not something a provider replays.
      const { queued: _queued, readAfter: _readAfter, requestId: _requestId, delivery: _delivery, steering: _steering, steerTarget: _steerTarget, queuedTaskRun: _queuedTaskRun, instructionRevoked: _instructionRevoked, branchHint: _branchHint, skillRead: _skillRead, refs: _refs, reader: _reader, captures: _captures, ...replay } = m.meta ?? {}
      const images: ImagePart[] = []
      let unreadable = 0
      let removed = 0
      if (vision && m.role === 'user') for (const img of m.images ?? []) {
        if (leftOut.has(img.id)) {
          removed++
          continue
        }
        const decoded = pictures?.decoded.get(img.id)
        const file = decoded === undefined ? this.readImage(img.id) : decoded
        if (file === undefined) continue
        const kind = file && rasterKind(file.data)
        if (file && kind) images.push({ mime: `image/${kind}`, data: file.data.toString('base64') })
        else {
          unreadable++
          if (file && pictures && /^image\/hei[cf]$/i.test(file.mime)) pictures.pending.set(img.id, file)
        }
      }
      const body = m.role === 'tool' && ['memory_search', 'memory_about', 'skill_view'].includes(m.toolName ?? '') ? withoutAuthenticationAnswers(m.content) : m.content
      // A task that was done when this message was written says nothing about the turns after it (shared/task-progress.ts).
      const context = m.context ? withoutClosedProgress(m.context) : ''
      let content = context ? `${body}\n\n${withoutAuthenticationAnswers(context)}` : body
      if (unreadable) content += `\n[${unreadable} imagen(es) en un formato que el modelo no puede leer]`
      if (removed) content += `\n${PICTURES_LEFT_OUT(removed)}`
      if (!vision && m.images?.length) content += `\n[${m.images.length} imagen(es) adjunta(s); este modelo no puede verlas]`
      // After her words and their <contexto>: the same on every step of a turn (the cached prefix keeps growing).
      const files = attached.get(m.id)
      if (files) content += `\n\n${files}`
      // What she pointed to, fenced as outside content after her words and her files (services/refs.ts).
      const refs = m.role === 'user' ? storedRefs(m.meta) : []
      if (refs.length) content += `\n\n${refsBlock(refs, m.id)}`
      out.push({
        role: m.role,
        content,
        images: images.length ? images : undefined,
        reasoning: m.reasoning || undefined,
        toolCalls: m.toolCalls,
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        meta: m.meta ? (Object.keys(replay).length ? replay : undefined) : undefined,
      })
    }
    const kept = pairToolCalls(withoutOldOutlines(out))
    const safeSummary = withoutAuthenticationAnswers(conversation.summary)
    if (!safeSummary.trim()) return kept
    const summary: ChatMessage[] = [{ role: 'user', content: `<resumen_de_la_conversación_anterior>\n${safeSummary}\n</resumen_de_la_conversación_anterior>` }]
    // Roles must alternate: the acknowledgement is only needed when the window opens with a person's message.
    if (kept[0]?.role !== 'assistant') summary.push({ role: 'assistant', content: 'Entendido, tengo presente lo anterior.', reasoning: '' })
    return [...summary, ...kept]
  }
}

/** Where a page reading of the browser lists what can be pressed on it, after its text (tools/browser.ts snapshotText). */
const OUTLINE = '\n\n## Elementos\n'
export const OLD_OUTLINE = `${OUTLINE}(Lista de una página que ya dejaste, quitada para aligerar: vuelve a leerla si necesitas actuar en ella.)`
/**
 * The page a reading is of: its address, without the fragment. Words may come before «Ahora en» on its line («No pude
 * confirmar el resultado de este paso. », tools/types.ts) and after the address (« (todavía carga algo…)»,
 * tools/browser.ts); a title may hold a dash of its own.
 */
const pageOf = (content: string) => /Ahora en: [^\n]* — ([^\s#]+)/.exec(content)?.[1]

/**
 * A page the agent has left keeps its text and lets go of its outline: the list of links, buttons and fields is for
 * acting on the page in front. What was read stays to be quoted, compared and answered from. Every reading of the
 * page in front keeps its list (its references hold while the page lives, on whichever screen of it they were read).
 *
 * A turn that read seven forum pages carried 104,000 tokens by its last step: each reading was about 16,000
 * characters, 10,000 of them that list. Steps averaged 80–90,000 tokens of input that day, enough to run through a
 * provider's balance and a plan's limit within hours.
 *
 * Only what the model is sent changes (the stored reading is whole), and a reading changes once, when the agent
 * reads another page after it, and never back: the prefix a provider caches stays the same from then on.
 */
export function withoutOldOutlines(messages: ChatMessage[]): ChatMessage[] {
  const outlined = (m: ChatMessage) => m.role === 'tool' && !!m.toolName?.startsWith('browser_') && m.content.includes(OUTLINE)
  const out = [...messages]
  let front: { page: string | undefined } | undefined
  let left = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (!outlined(m)) continue
    const page = pageOf(m.content)
    if (!front) front = { page }
    else if (left || page === undefined || page !== front.page) {
      left = true
      out[i] = { ...m, content: m.content.slice(0, m.content.lastIndexOf(OUTLINE)) + OLD_OUTLINE }
    }
  }
  return left ? out : messages
}

/**
 * What a call cut by a stop, a quit or a crash says when nothing better was recorded: it may well have happened (an
 * email sent, a button pressed), so the agent checks before repeating it, never assumes it did not run.
 */
export const INTERRUPTED_UNKNOWN =
  'Interrumpido: Faro se detuvo o se cerró mientras se hacía esto, así que no se sabe si llegó a hacerse. Si cambiaba algo fuera (enviar, pagar, crear, borrar), compruébalo antes de repetirlo; si solo leía o buscaba, puedes repetirlo.'

/**
 * The one invariant every provider demands, whatever was stored in between: each assistant message with tool calls is
 * followed at once by exactly one result per call, in the order they were called, and no result stands anywhere else.
 *
 * - A result is matched to its call by id anywhere later in the window (up to the next call that reuses the id), not
 *   only when it comes right after: a hidden note, a Cofre receipt or a typed «sí» stored while the step still ran
 *   (runtime.ts stop(), services/vault-chat.ts, api/http.ts) lands between a call and its result, and is read after it.
 * - A call left without a result (a stop, a quit, a crash) gets an explicit «interrupted, outcome unknown» one
 *   instead of being dropped, so the prefix stays stable.
 * - A result whose call is not in the window (summarised away), or a second result for the same call, is dropped.
 */
export function pairToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const results = new Map<string, number[]>()
  const callers = new Map<string, number[]>()
  const note = (map: Map<string, number[]>, key: string, i: number) => {
    const list = map.get(key)
    if (list) list.push(i)
    else map.set(key, [i])
  }
  messages.forEach((m, i) => {
    if (m.role === 'tool') note(results, m.toolCallId ?? '', i)
    else if (m.role === 'assistant') for (const c of new Set((m.toolCalls ?? []).map((c) => c.id))) note(callers, c, i)
  })
  const used = new Set<number>()
  const out: ChatMessage[] = []
  messages.forEach((m, i) => {
    // Every result is placed with its call below; one met here is an orphan or a duplicate.
    if (m.role === 'tool') return
    out.push(m)
    if (m.role !== 'assistant' || !m.toolCalls?.length) return
    const seen = new Set<string>()
    for (const c of m.toolCalls) {
      // The same id twice in one reply is one call for a provider: one result.
      if (seen.has(c.id)) continue
      seen.add(c.id)
      const until = callers.get(c.id)?.find((k) => k > i) ?? Infinity
      const at = results.get(c.id)?.find((k) => k > i && k < until && !used.has(k))
      if (at === undefined) out.push({ role: 'tool', toolCallId: c.id, toolName: c.name, content: INTERRUPTED_UNKNOWN })
      else {
        used.add(at)
        out.push(messages[at]!)
      }
    }
  })
  return out
}

/**
 * Where a text says `folded` (db.ts foldText), on one line and starting just before it, at a word: the sessions
 * sheet shows about 45 characters, so the words she searched for come first: «…billete a Lima el martes…».
 */
function snippet(text: string, folded: string, before = 18, room = 120): string {
  const flat = text.normalize('NFC').replace(/\s+/g, ' ').trim()
  // Accents fold one to one in what people write: the place in the folded text is the place in the text.
  const at = foldText(flat).indexOf(folded)
  if (at < 0) return flat.slice(0, room)
  let from = Math.max(0, at - before)
  if (from > 0) from = flat.indexOf(' ', from) + 1 || from
  if (from > at) from = at
  const to = Math.min(flat.length, from + room)
  return `${from > 0 ? '…' : ''}${flat.slice(from, to).trim()}${to < flat.length ? '…' : ''}`
}
