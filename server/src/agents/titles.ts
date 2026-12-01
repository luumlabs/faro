import type { App } from '../app.ts'
import type { Message } from './conversations.ts'
import { herWord } from '../../../shared/her-words.ts'
import { authenticationSafeWindow } from '../memory/authentication.ts'
import { detectStoredSecret } from '../memory/memory.ts'
import { foldText } from '../db.ts'
import { log, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * Short titles for her chats, so her sessions are easy to tell apart. A chat of hers is first named with her first
 * words, cut (agents/runtime.ts). Once Faro answered, it gets a short title of what it is about («Vuelo a Madrid en
 * marzo») from one small call to the model reflection uses (memory/reflect.ts Reflection.side: the same model and
 * privacy rules, services/side-providers.ts, and the same daily background budget). If that call fails, her first
 * words stay. When only a greeting was said, the model may say there is no topic yet, and it is asked again after
 * her next message, over her first FIRST_TRIES. When the talk clearly moves on, the reflection that reads the chat
 * anyway says so, and the title call, which reads everything since the last title, gives a new one or keeps it:
 * never sooner than RETITLE_EVERY messages after the last one, and back to the one before only when it is given
 * again a stretch later. Once she renames a chat herself, Faro leaves its name alone.
 *
 * Not in an incognito chat, a task's or one between agents, nor in one Faro named itself (a handoff): only where her
 * first words named it, and «Bienvenida», where she lands after the first run (services/onboarding.ts).
 *
 * What a title is made from: her own words, and Faro's replies there from before the chat read anything from outside
 * (a page, an e-mail, a tool's result, a document: conversations.tainted_from_seq), from her first words on. From then
 * on, her words only. Nothing up to where the chat carried words of an incognito one (skill_blocked_seq) or a
 * forgotten stretch (memory.continuity.skip), nothing she asked to forget (memory.ts tombstoned), no message that
 * carries a secret; and a title that says something forgotten, or carries a secret, is not used.
 */

/** The longest title Faro gives (characters). */
export const TITLE_MAX = 40
/** The longest name she gives a session. */
export const RENAME_MAX = 80
/** Messages between two titles Faro gives the same chat. */
export const RETITLE_EVERY = 20
/** Her first messages after which a chat that only greeted may still get its first title. */
export const FIRST_TRIES = 3
/** How long after the work in a chat ends its first title is asked for (setting `titles.delayMs`). */
const DELAY_MS = 1500
const PER_MESSAGE = 600
const TOTAL_CHARS = 3000
/** A new topic is judged on the stretch since the last title: shorter lines, more of them. */
const PER_MESSAGE_MOVED = 300
const TOTAL_CHARS_MOVED = 4000

const PROMPT = `Pones títulos cortos a los chats de Faro, para que su persona los encuentre de un vistazo en su lista.
Responde solo con el título: de 2 a 5 palabras sobre de qué trata, en el idioma en que escribe PERSONA, sin comillas, sin punto final y sin emojis. Por ejemplo: Vuelo a Madrid en marzo
Si aún no se sabe de qué trata (solo un saludo), puedes responder solo: -`

interface Row {
  id: string
  agent_id: string
  kind: string
  title: string
  incognito: number
  tainted: number
  tainted_from_seq: number | null
  title_by: string | null
  titled_seq: number | null
  title_before: string
  skill_blocked_seq: number
}

/** Control characters, line and paragraph breaks, and the marks that turn text around or hide in it. */
const INVISIBLE = /[\p{Cc}\u2028\u2029\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{fe0f}\u{20e3}\u{200d}\u{1f1e6}-\u{1f1ff}]/gu
/** Small words a cut title must not end on. */
const DANGLING = new Set(['a', 'al', 'de', 'del', 'en', 'y', 'e', 'o', 'u', 'con', 'por', 'para', 'la', 'el', 'los', 'las', 'un', 'una', 'the', 'of', 'to', 'for', 'and', 'or', 'in', 'on', 'at', 'with', 'an'])

const length = (s: string) => Array.from(s).length
const cut = (s: string, max: number) => (length(s) <= max ? s : Array.from(s).slice(0, max).join('').trimEnd())

/** One line of text, at most `max` characters: what any title is, whoever gave it. */
export function oneLine(text: unknown, max: number): string {
  return cut(String(text ?? '').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim(), max).trim()
}

/** What a model may say before the title itself («Claro, aquí va:», «Here is a short title:», «Título corto:»). */
const LEAD_IN = /^(?:(?:claro|vale|ok(?:ay)?|sure|of course|por supuesto|perfecto|aqu[ií]|here|te propongo|propongo|sugiero|i suggest|i'd suggest)(?!\p{L})[^:]{0,40}|(?:\p{L}+\s+){0,2}(?:t[ií]tulo|title)(?:\s+\p{L}+){0,2})\s*:\s*/iu

/**
 * A model's answer as a title: its first line (not a code fence, nor a line that only introduces the next one),
 * without a lead-in or label, quotes, emoji or a final period, cut on a word.
 */
export function cleanTitle(raw: unknown, max = TITLE_MAX): string {
  const lines = String(raw ?? '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:```|~~~)/.test(l))
    .map((l) => l.replace(/[*_`~]+/g, '').trim())
    .filter(Boolean)
  // «Aquí tienes un título:» introduces the line after it; with nothing after it there is no title.
  let t = lines[0] ?? ''
  if (t.endsWith(':')) t = lines[1] ?? ''
  t = t
    .replace(/^(?:#+|[-*•>]+)\s*/u, '')
    .replace(LEAD_IN, '')
    .replace(/[*_`~]+/g, '')
    .replace(EMOJI, '')
    .replace(/["«»“”„‟]/g, '')
  t = oneLine(t, 400).replace(/^['‘’‚‛]+|['‘’‚‛]+$/gu, '')
  const end = (s: string) => s.replace(/[\s.。…:;,·]+$/u, '').trim()
  t = end(t)
  if (length(t) > max) {
    const words = t.split(' ')
    const kept: string[] = []
    for (const w of words) {
      if (length([...kept, w].join(' ')) > max) break
      kept.push(w)
    }
    while (kept.length > 1 && DANGLING.has(foldText(kept.at(-1)!))) kept.pop()
    t = end(kept.length ? kept.join(' ') : cut(t, max))
  }
  return t
}

/** The same words, whatever the case, accents or punctuation. */
const sameTitle = (a: string, b: string) => {
  const k = (s: string) => foldText(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return k(a) === k(b)
}

export class Titles {
  private timers = new Map<string, NodeJS.Timeout>()
  /** Whether Faro is running (App.start): only then does a chat get its first title by itself. */
  private live = false
  private app: App

  constructor(app: App) {
    this.app = app
  }

  private row(conversationId: string): Row | undefined {
    return this.app.db.get<Row>(
      'SELECT id, agent_id, kind, title, incognito, tainted, tainted_from_seq, title_by, titled_seq, title_before, skill_blocked_seq FROM conversations WHERE id = ?',
      conversationId,
    )
  }

  /** A chat whose name Faro may give: hers, kept, and named by her first words or by Faro. */
  private ours(row: Row | undefined): row is Row {
    return !!row && row.kind === 'chat' && !row.incognito && (row.title_by === 'words' || row.title_by === 'faro')
  }

  /**
   * The work in a chat ended (agents/runtime.ts drain): its first short title, a moment later, once Faro answered. A
   * chat at work again by then waits for the end of that work.
   */
  afterTurn(conversationId: string) {
    if (!this.live) return
    const row = this.row(conversationId)
    if (!this.ours(row) || row.title_by !== 'words' || row.titled_seq !== null) return
    clearTimeout(this.timers.get(conversationId))
    const timer = setTimeout(() => {
      this.timers.delete(conversationId)
      void this.first(conversationId).catch((e) => log.warn('chat title:', e?.message ?? e))
    }, Math.max(0, this.app.db.setting<number>('titles.delayMs', DELAY_MS)))
    timer.unref?.()
    this.timers.set(conversationId, timer)
  }

  /**
   * Its first short title, once Faro answered her first words there. Asked again after her next message while only a
   * greeting was said, over her first FIRST_TRIES. Whether it changed.
   */
  async first(conversationId: string): Promise<boolean> {
    const app = this.app
    if (app.runtime.isPaused() || app.runtime.isRunning(conversationId)) return false
    const row = this.row(conversationId)
    if (!this.ours(row) || row.title_by !== 'words' || row.titled_seq !== null) return false
    // The start of the chat, from her first words on: what Faro said before she spoke («Bienvenida») is not its topic.
    const start = app.conversations.messages(row.id, { limit: 40, beforeSeq: firstSeqs(app, row.id) })
    const from = start.findIndex(herWord)
    if (from < 0) return false
    const exchange = start.slice(from)
    if (!exchange.some((m) => m.role === 'assistant' && m.source === 'agent' && m.content.trim())) return false
    const tries = exchange.filter(herWord).length
    const lines = this.source(row, agentName(app, row.agent_id), exchange)
    // Nothing of hers it may read yet (it carried words of an incognito chat, or she asked to forget them): the next
    // exchange is asked; after her first tries, the title stays and a change of topic may still name it.
    if (!lines.some((l) => l.startsWith('PERSONA: '))) {
      if (tries >= FIRST_TRIES) app.db.run("UPDATE conversations SET titled_seq = ? WHERE id = ? AND title_by = 'words' AND titled_seq IS NULL", topSeq(app, row.id), row.id)
      return false
    }
    return this.give(row, lines, { tries })
  }

  /**
   * The line a reflection reading this chat gets (memory/reflect.ts), when its title may follow a change of topic:
   * the title it has and how to say the talk moved on. '' when it may not (too soon, renamed by her, not hers).
   */
  askLine(conversationId: string): string {
    const row = this.row(conversationId)
    if (!this.mayFollow(row)) return ''
    return `## Título del chat\n«${row.title}». Si el tema principal ya es otro, puedes añadir "otro_tema": true al JSON.`
  }

  private mayFollow(row: Row | undefined): row is Row {
    if (!this.ours(row) || row.titled_seq === null) return false
    const since = this.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND seq > ? AND hidden = 0 AND role != 'tool' AND content != ''", row.id, row.titled_seq)
    return Number(since?.n ?? 0) >= RETITLE_EVERY
  }

  /**
   * A reflection found the talk moved on to something else: if it is time, the title call reads everything said since
   * the last title and gives a new one, or keeps it (an aside is not a new topic). Whether it changed.
   */
  async moved(conversationId: string): Promise<boolean> {
    const app = this.app
    // Not while it works: a turn that carries words of an incognito chat marks them only when it ends.
    if (app.runtime.isPaused() || app.runtime.isRunning(conversationId)) return false
    const row = this.row(conversationId)
    if (!this.mayFollow(row)) return false
    const stretch = app.conversations.messages(row.id, { afterSeq: row.titled_seq!, limit: 60 })
    return this.give(row, this.source(row, agentName(app, row.agent_id), stretch, true), { moved: true })
  }

  private async give(row: Row, lines: string[], o: { moved?: boolean; tries?: number }): Promise<boolean> {
    const app = this.app
    const top = topSeq(app, row.id)
    // Claimed before the call: one try per first exchange, and the spacing counts from here even when it fails.
    const claimed = o.moved
      ? app.db.run("UPDATE conversations SET titled_seq = ? WHERE id = ? AND title_by IN ('words', 'faro') AND titled_seq = ?", top, row.id, row.titled_seq)
      : app.db.run("UPDATE conversations SET titled_seq = ? WHERE id = ? AND title_by = 'words' AND titled_seq IS NULL", top, row.id)
    if (!claimed.changes || !lines.length) return false
    let agent
    try {
      agent = app.agents.get(row.agent_id)
    } catch {
      return false
    }
    const user = o.moved ? `Título que tenía: «${row.title}». Puede que el tema principal haya cambiado; esto es lo que se habló desde entonces:\n\n${lines.join('\n\n')}\n\nSi el título sigue valiendo, puedes responder con el mismo.` : lines.join('\n\n')
    let answer: string | undefined
    try {
      answer = await app.reflection.side(agent, PROMPT, user, row.id)
    } catch (e: any) {
      // Out of the day's budget, or the model failed: the title it has stays.
      log.info(`chat title of ${row.id} not given: ${e?.message ?? e}`)
      return false
    }
    if (answer === undefined) return false
    const title = cleanTitle(answer)
    if (!/[\p{L}\p{N}]/u.test(title)) {
      // No topic yet (a greeting): her next message gives it another try, over her first ones.
      if (!o.moved && (o.tries ?? FIRST_TRIES) < FIRST_TRIES) app.db.run("UPDATE conversations SET titled_seq = NULL WHERE id = ? AND title_by = 'words' AND titled_seq = ?", row.id, top)
      return false
    }
    if (detectStoredSecret(title) || app.memory.tombstoned(title)) return false
    if (sameTitle(title, row.title)) return false
    // Not straight back to the one before: given again a stretch later, it is where the chat went.
    if (row.title_before && sameTitle(title, row.title_before)) {
      app.db.run("UPDATE conversations SET title_before = '' WHERE id = ? AND title = ?", row.id, row.title)
      return false
    }
    return app.conversations.setTitle(row.id, title, 'faro', row.title)
  }

  /**
   * What the title is made from, oldest first: her words, and Faro's replies until the chat read something from
   * outside; nothing up to where it carried incognito words or a forgotten stretch, nothing she asked to forget. The
   * start of the chat for its first title (from the start, within the budget); the stretch since the last title when
   * the topic moved (from the end).
   */
  private source(row: Row, name: string, visible: Message[], recent = false): string[] {
    const app = this.app
    const cleanUntil = row.tainted ? (row.tainted_from_seq ?? 0) : Number.POSITIVE_INFINITY
    const floor = Math.max(Number(row.skill_blocked_seq ?? 0), Number(app.db.setting(`memory.continuity.skip:${row.id}`, 0)))
    const tombstones = app.memory.tombstoneSnapshot()
    const lines: string[] = []
    for (const m of authenticationSafeWindow(app.db, row.id, visible.filter((m) => m.seq > floor))) {
      const hers = herWord(m)
      const faro = m.role === 'assistant' && m.source === 'agent' && m.seq < cleanUntil
      if (!hers && !faro) continue
      const text = m.content.replace(/\s+/g, ' ').trim()
      if (!text || detectStoredSecret(text) || app.memory.tombstoned(text, { saidAt: m.createdAt, snapshot: tombstones })) continue
      lines.push(`${hers ? 'PERSONA' : name.toUpperCase()}: ${cut(text, recent ? PER_MESSAGE_MOVED : PER_MESSAGE)}`)
    }
    // Within the budget: from the start for a first title, from the end for a new topic.
    const budget = recent ? TOTAL_CHARS_MOVED : TOTAL_CHARS
    const picked: string[] = []
    let total = 0
    for (const line of recent ? [...lines].reverse() : lines) {
      if (total + line.length > budget && picked.length) break
      picked.push(line)
      total += line.length
    }
    return recent ? picked.reverse() : picked
  }

  /** Her name for a session (PATCH /api/conversations/:id): one line, capped. Faro never renames it after this. */
  rename(conversationId: string, raw: unknown) {
    const app = this.app
    app.conversations.get(conversationId)
    const title = typeof raw === 'string' ? oneLine(raw, RENAME_MAX) : ''
    if (!title) throw new UserError(say('conversations.nombreVacio'), 400)
    clearTimeout(this.timers.get(conversationId))
    this.timers.delete(conversationId)
    app.conversations.setTitle(conversationId, title, 'person')
    return app.conversations.get(conversationId)
  }

  /** Faro started: from now on a chat gets its first title by itself once it was answered. */
  start() {
    this.live = true
  }

  /** Everything was erased, or Faro is closing (`closing`): nothing waits to be named. */
  stop(closing = false) {
    if (closing) this.live = false
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}

/** The last seq in a chat (hidden messages too): where a title is given. */
function topSeq(app: App, conversationId: string): number {
  return Number(app.db.get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE conversation_id = ?', conversationId)?.s ?? 0)
}

/** The name of a chat's agent, as its lines are labelled («FARO: …»); '' when it is gone. */
function agentName(app: App, agentId: string): string {
  try {
    return app.agents.get(agentId).name
  } catch {
    return ''
  }
}

/** The seq after the first 40 visible messages: the start of a chat is read, not its whole history. */
function firstSeqs(app: App, conversationId: string): number | undefined {
  const r = app.db.get<{ seq: number }>('SELECT seq FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY seq LIMIT 1 OFFSET 40', conversationId)
  return r ? Number(r.seq) : undefined
}
