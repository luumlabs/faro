import { openChatDb, paths, recentMessages, runner } from './apple.ts'
import { codeFor, noteHerCodes, type CodePlace, type Sender } from './her-codes.ts'
import { codesAllowed, codeUsed, openCodeWait, takeGivenCode } from '../services/codes.ts'
import type { ToolContext } from './types.ts'
import { sleep } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * The newest verification code for a page or an app, read by Faro itself in her Mensajes (chat.db) and in the inbox of
 * her Mail on this Mac, when she lets it (services/codes.ts codesAllowed). Only what arrived since a moment before it
 * was asked for, only from who the place is (her-codes.ts codeFor: a mail from that site, an SMS that names it), never
 * a message about money, never a code Faro already put. The code goes from here straight into its field
 * (tools/browser.ts browser_code, tools/computer.ts mac_code): the model only hears where it came from.
 *
 * Mail is read only if it is already open (a look for a code never opens her apps), and only a few of its newest mails.
 */

export type CodeSource = 'messages' | 'mail'

export interface FoundCode {
  code: string
  how: 'site' | 'name'
  source: CodeSource
}

/** How far back a code may have arrived before it was asked for: a page sends it as it shows its field. */
export const LOOKBACK_MS = 3 * 60_000
/** How often her Mensajes and her mail are looked at while a code is waited for. */
export const POLL = { messagesMs: 2000, mailMs: 6000 }

/** The newest mails of her inbox since a moment, as Mail gives them, when Mail is already open. Exported for the tests' fake runner. */
export const FINDER_MAIL = `function run(argv) {
  var a = JSON.parse(argv[0]);
  var Mail = Application('Mail');
  if (!Mail.running()) return JSON.stringify({ closed: true });
  var found = Mail.inbox.messages.whose({ dateReceived: { _greaterThan: new Date(a.since) } })();
  var rows = [];
  for (var i = 0; i < found.length; i++) { try { rows.push({ m: found[i], at: found[i].dateReceived().getTime() }); } catch (e) {} }
  rows.sort(function (x, y) { return y.at - x.at; });
  var out = [];
  for (var j = 0; j < rows.length && j < a.limit; j++) {
    var m = rows[j].m;
    try { out.push({ from: m.sender(), subject: m.subject(), content: String(m.content() || '').slice(0, 4000), at: rows[j].at }); } catch (e) {}
  }
  return JSON.stringify({ mails: out });
}`

interface Message {
  text: string
  sender: Sender
  source: CodeSource
}

function pick(conversationId: string, messages: Message[], place: CodePlace): FoundCode | undefined {
  for (const m of messages) {
    const hit = codeFor(m.text, m.sender, place)
    if (!hit || codeUsed(conversationId, hit.code)) continue
    // Kept as her codes are (keyed digests): if the page or a reading shows it later, it still leaves through nothing.
    noteHerCodes(conversationId, m.text, m.sender)
    return { ...hit, source: m.source }
  }
  return undefined
}

/** Her SMS and iMessages since `since`, newest first; `closed` without Full Disk Access (or no history here). */
function messagesSince(since: number): Message[] | 'closed' {
  try {
    const db = openChatDb(paths.messagesDb)
    try {
      return recentMessages(db, { limit: 25 })
        .filter((m) => !m.fromMe && !!m.text && (m.date?.getTime() ?? 0) >= since)
        .map((m) => ({ text: m.text.replace(/\s+/g, ' '), sender: { sms: m.handle ?? m.chatIdentifier }, source: 'messages' as const }))
    } finally {
      db.close()
    }
  } catch {
    return 'closed'
  }
}

/** The newest mails of her inbox since `since`, newest first; `closed` when Mail is not open or does not answer. */
async function mailSince(since: number, signal?: AbortSignal): Promise<Message[] | 'closed'> {
  try {
    const r = await runner.jxa('Mail', FINDER_MAIL, { since: new Date(since).toISOString(), limit: 4 }, { timeoutMs: 20_000, signal })
    if (!r || r.closed || !Array.isArray(r.mails)) return 'closed'
    return r.mails
      .filter((m: any) => m && (typeof m.at !== 'number' || m.at >= since))
      .map((m: any) => ({ text: `${m.subject ?? ''}\n${m.content ?? ''}`, sender: { mail: String(m.from ?? '') }, source: 'mail' as const }))
  } catch {
    return 'closed'
  }
}

/** One look: her Mensajes, and (`mail`) her mail too. What could not be read is said in `closed`. */
export async function lookForCode(conversationId: string, place: CodePlace, since: number, opts: { mail: boolean; signal?: AbortSignal }): Promise<{ found?: FoundCode; closed: CodeSource[] }> {
  const closed: CodeSource[] = []
  const sms = messagesSince(since)
  if (sms === 'closed') closed.push('messages')
  else {
    const found = pick(conversationId, sms, place)
    if (found) return { found, closed }
  }
  if (!opts.mail) return { closed }
  const mail = await mailSince(since, opts.signal)
  if (mail === 'closed') closed.push('mail')
  else {
    const found = pick(conversationId, mail, place)
    if (found) return { found, closed }
  }
  return { closed }
}

/**
 * Looks until a code for `place` arrives, `ms` at most, or `stop` says to stop (she gave it herself, the step was
 * stopped). Mensajes every two seconds, the mail every six.
 */
export async function waitForCode(conversationId: string, place: CodePlace, since: number, ms: number, stop: () => boolean, signal?: AbortSignal, report?: (closed: CodeSource[]) => void): Promise<{ found?: FoundCode; closed: CodeSource[] }> {
  const end = Date.now() + ms
  let mailAt = 0
  // What could not be read, as its own last look found it.
  const closed = { messages: false, mail: false }
  const said = () => (['messages', 'mail'] as const).filter((c) => closed[c])
  for (;;) {
    if (stop() || signal?.aborted) return { closed: said() }
    const mail = Date.now() >= mailAt
    if (mail) mailAt = Date.now() + POLL.mailMs
    const r = await lookForCode(conversationId, place, since, { mail, signal })
    if (r.found) return r
    closed.messages = r.closed.includes('messages')
    if (mail) closed.mail = r.closed.includes('mail')
    report?.(said())
    const left = end - Date.now()
    if (left <= 0) return { closed: said() }
    await sleep(Math.min(POLL.messagesMs, left))
  }
}

// ── What browser_code and mac_code share ──

/** How long browser_code and mac_code wait for a code, by default and at most (seconds). */
export const CODE_WAIT = { defaultS: 60, maxS: 180 }
export const waitSeconds = (s: unknown) => Math.min(CODE_WAIT.maxS, Math.max(5, Math.round(Number(s) || CODE_WAIT.defaultS)))

/** Where a code came from, as the model hears it (never the code). */
export const CODE_FROM: Record<CodeSource | 'person', string> = { messages: 'de sus Mensajes', mail: 'de su correo', person: 'que te dio tu persona' }

/** What the model hears when no code came: how long it waited, what could not be read, and its ways on. */
export function noCodeYet(place: string, seconds: number, read: boolean, closed: CodeSource[], money: boolean, tool: string): string {
  const why = money
    ? 'Aquí se confirma dinero: ese código lo pone tu persona (en el chat, o ella misma). '
    : read
      ? `No ha llegado ningún código de ${place} a sus Mensajes ni a su correo en ${seconds} s, y tu persona no lo escribió. `
      : `Tu persona no escribió el código en ${seconds} s. `
  const blind = [closed.includes('messages') ? 'sus Mensajes no los puedo leer (falta el Acceso total al disco para Faro)' : '', closed.includes('mail') ? 'Mail no está abierto' : ''].filter(Boolean)
  return `${why}${blind.length ? `(${blind.join('; ')}.) ` : ''}Puedes esperar más con ${tool}, o decírselo en una frase.`
}

export interface AwaitedCode {
  code?: string
  source?: CodeSource | 'person'
  /** How a code Faro read is tied to the place (her-codes.ts codeFor). */
  how?: 'site' | 'name'
  /** Faro looked in her Mensajes and her mail. */
  read: boolean
  closed: CodeSource[]
  /** She lets Faro read them, but money is confirmed here: that code is hers to give. */
  money: boolean
}

/**
 * The code a page or an app waits for: one she gave a moment ago for this place (under «Te toca»), else whichever
 * comes first within `seconds` — what she types in the box or the chat (her apps show the box meanwhile:
 * services/codes.ts openCodeWait), or, when she lets Faro read them and no money is confirmed here, the newest one of
 * this place in her Mensajes or her mail. `web`: the place is a page's site (one she gave for the browser as an app
 * never goes there); `names`: how she may have given it for an app (its name and id).
 */
export async function awaitCode(ctx: ToolContext, at: { surface: 'browser' | 'mac'; place: string; web: boolean; names?: string[]; finder: CodePlace; money: () => Promise<boolean> }, seconds: number): Promise<AwaitedCode> {
  for (const name of [at.place, ...(at.web ? [] : (at.names ?? []))]) {
    const given = name ? takeGivenCode(ctx.conversationId, at.surface, name, at.web) : undefined
    if (given) return { code: given, source: 'person', read: false, closed: [], money: false }
  }
  const may = !!codesAllowed(ctx.app, ctx.conversationId)
  const money = may && (await at.money())
  const read = may && !money
  let done = false
  let closed: CodeSource[] = []
  let take!: (code: string) => void
  const fromHer = new Promise<string>((resolve) => (take = resolve))
  const wait = openCodeWait(ctx.conversationId, { kind: 'field', surface: at.surface, place: at.place, web: at.web, looking: read }, (code) => take(code))
  // When only she can give it, her devices hear it (as a «Te toca» does): the box is in this chat.
  const thread = `code:${ctx.conversationId}`
  if (!read) {
    try {
      ctx.app.notifications.send({ agentId: ctx.agent.id, title: say('browserTools.codigoTeToca', { place: at.place }), body: say('browserTools.codigoEscribelo'), urgency: 'high', conversationId: ctx.conversationId, thread, tainted: !!ctx.tainted })
    } catch {}
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const out = new Promise<'out'>((resolve) => {
      timer = setTimeout(() => resolve('out'), seconds * 1000)
      ctx.signal?.addEventListener('abort', () => resolve('out'), { once: true })
    })
    const looking = read ? waitForCode(ctx.conversationId, at.finder, Date.now() - LOOKBACK_MS, seconds * 1000, () => done, ctx.signal, (c) => (closed = c)) : new Promise<never>(() => {})
    const first = await Promise.race([fromHer.then((code) => ({ code })), looking.then((found) => ({ found })), out])
    if (first !== 'out' && 'code' in first) return { code: first.code, source: 'person', read, closed: [], money }
    if (first !== 'out' && first.found.found) return { code: first.found.found.code, source: first.found.found.source, how: first.found.found.how, read, closed: [], money }
    return { read, closed: first === 'out' ? closed : first.found.closed, money }
  } finally {
    done = true
    clearTimeout(timer)
    wait.close()
    // Its notice leaves her devices with it.
    try {
      const ids = ctx.app.db.all<{ id: string }>('SELECT id FROM notifications WHERE thread = ? AND read = 0', thread).map((r) => r.id)
      if (ids.length) ctx.app.notifications.markRead(ids)
    } catch {}
  }
}
