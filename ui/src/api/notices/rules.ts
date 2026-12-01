import type { Action } from '@capacitor/local-notifications'
import type { Place } from '../../App.tsx'
import type { Ask } from '../asks.ts'
import type { Approval } from '../store.ts'
import { visible } from '../../components/approval-words.ts'
import { currency, list, num } from '../../fmt.ts'
import { t } from '../../i18n/index.ts'
import { choiceOnly, vaultReviewRequired, type Choice, type ReplyPolicy } from '../ask-policy.ts'

/*
 * Notices, as plain rules (nothing here touches the screen, the server or the phone, so they are tested on their
 * own): what a notice is, where a tap on it leads among the three places, whether what it points to is already in
 * front of her, which device says it, and which of its words may leave the app.
 */

// ── What arrives ─────────────────────────────────────────────────────────────────────────────────────────

export type NoticeKind = 'notice' | 'brief' | 'reply' | 'connector' | 'test' | 'ask' | 'digest'

/** A question's buttons on its notice (`kind: 'ask'`); the server adds «Más tarde» (`id: 'later'`) last. */
export interface NoticeAsk {
  id: string
  replyPolicy?: ReplyPolicy
  options: { id: string; label: string }[]
}

/** A notice as the server publishes it (services/basics.ts Notification): the fields this interface uses. */
export interface Notice {
  id: string
  agentId: string | null
  title: string
  body: string
  /** The server's words for a lock screen (no codes, no links with their query). */
  preview?: string
  urgent: boolean
  conversationId: string | null
  read: boolean
  seen: boolean
  /** It rang (the server already applied her quiet hours and how many may ring a day). */
  alert: boolean
  /** Why Faro decided to ring for this notice, in Faro's own words (when it rang). */
  why?: string
  kind: NoticeKind
  /** Its subject; `browser:…` is a handoff («Te toca» on a page), `answer:…` an answer that waited in a chat. */
  thread: string | null
  /** The name of the chat an answer waited in (`/api/today` says it; nothing of a chat she cannot open). */
  chat?: string
  /** How many answers of that chat stand behind this one notice, when more than one. */
  answers?: number
  ask?: NoticeAsk
  createdAt: string
}

const ID = /^[\w:.-]{1,100}$/
const id = (v: unknown): string | undefined => (typeof v === 'string' && ID.test(v) ? v : undefined)
const KINDS: readonly NoticeKind[] = ['notice', 'brief', 'reply', 'connector', 'test', 'ask', 'digest']

/** What the server sends for a notice (the `notification` event, `/api/today`, the summary), or null. */
export function readNotice(raw: any): Notice | null {
  if (!raw || typeof raw !== 'object' || !id(raw.id) || typeof raw.title !== 'string') return null
  const kind: NoticeKind = KINDS.includes(raw.kind) ? raw.kind : 'notice'
  const options = Array.isArray(raw.ask?.options) ? raw.ask.options.filter((o: any) => o && id(o.id) && typeof o.label === 'string').map((o: any) => ({ id: o.id, label: o.label })) : []
  const ask: NoticeAsk | undefined = (kind === 'ask' || kind === 'digest') && id(raw.ask?.id) && options.length ? { id: raw.ask.id, ...(raw.ask.replyPolicy === 'choice_only' ? { replyPolicy: 'choice_only' } : {}), options } : undefined
  return {
    id: raw.id,
    agentId: id(raw.agentId) ?? null,
    title: raw.title,
    body: typeof raw.body === 'string' ? raw.body : '',
    ...(typeof raw.preview === 'string' && raw.preview.trim() ? { preview: raw.preview } : {}),
    urgent: raw.urgency === 'high',
    conversationId: id(raw.conversationId) ?? null,
    read: raw.read === true,
    seen: raw.seen === true,
    alert: raw.alert === true,
    ...(typeof raw.why === 'string' && raw.why.trim() ? { why: raw.why.trim() } : {}),
    kind,
    thread: typeof raw.thread === 'string' ? raw.thread : null,
    ...(typeof raw.chat === 'string' && raw.chat.trim() ? { chat: plain(raw.chat, 60) } : {}),
    ...(Number.isInteger(raw.answers) && raw.answers > 1 && raw.answers < 1000 ? { answers: raw.answers } : {}),
    ...(ask ? { ask } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
  }
}

export const readNotices = (raw: unknown): Notice[] => (Array.isArray(raw) ? raw : []).map(readNotice).filter((n): n is Notice => !!n)

// ── Where a tap leads ────────────────────────────────────────────────────────────────────────────────────

export type SettingsLevel = 'modelo' | 'conexiones' | 'iphone' | 'cofre' | 'mac'

/** `live`: that conversation's page, to take over (a handoff). */
export type Target = { kind: 'today' } | { kind: 'conversation'; agentId: string; conversationId?: string; live?: boolean } | { kind: 'settings'; level?: SettingsLevel }

/** What a notice's line or notification carries to its tap: which notice, permission or question, and where. */
export interface Tap {
  noticeId?: string
  approvalId?: string
  askId?: string
  target: Target
}

const SETTINGS_LEVELS: readonly SettingsLevel[] = ['modelo', 'conexiones', 'iphone', 'cofre', 'mac']

/**
 * A target that came from outside this page (a notification's payload, the Mac's menu, the server's schedule):
 * only a conversation, Ajustes or the Bitácora. The places the old interface had («calendar», a section of Ajustes)
 * and anything unknown land on the Bitácora or on Ajustes.
 */
export function readTarget(raw: any): Target {
  if (raw?.kind === 'conversation' && id(raw.agentId)) return { kind: 'conversation', agentId: raw.agentId, ...(id(raw.conversationId) ? { conversationId: raw.conversationId } : {}), ...(raw.live === true ? { live: true } : {}) }
  if (raw?.kind === 'settings') return SETTINGS_LEVELS.includes(raw.level) ? { kind: 'settings', level: raw.level } : { kind: 'settings' }
  return { kind: 'today' }
}

export function readTap(raw: any): Tap {
  return { ...(id(raw?.noticeId) ? { noticeId: raw.noticeId } : {}), ...(id(raw?.approvalId) ? { approvalId: raw.approvalId } : {}), ...(id(raw?.askId) ? { askId: raw.askId } : {}), target: readTarget(raw?.target) }
}

/** The three places, and the sheet of Ajustes: where each target is. */
export function placeOf(target: Target): Place | 'ajustes' {
  return target.kind === 'conversation' ? 'faro' : target.kind === 'settings' ? 'ajustes' : 'bitacora'
}

/** Where a notice points: the same rules as the server's and the Mac's (services/push.ts, notifications-core.ts). */
export function targetOf(n: Pick<Notice, 'kind' | 'agentId' | 'conversationId' | 'thread'>): Target {
  if (n.kind === 'brief' || n.kind === 'digest') return { kind: 'today' }
  // A connection to sign in to again, a new device («si no fuiste tú, revócalo»): both are undone in Ajustes.
  if (n.kind === 'connector' || n.kind === 'test') return { kind: 'settings' }
  if (!n.agentId) return { kind: 'today' }
  return { kind: 'conversation', agentId: n.agentId, ...(n.conversationId ? { conversationId: n.conversationId } : {}), ...(n.conversationId && n.thread?.startsWith('browser:') ? { live: true } : {}) }
}

export function tapOf(n: Notice): Tap {
  return { noticeId: n.id, ...(n.ask ? { askId: n.ask.id } : {}), target: targetOf(n) }
}

// ── What is in front of her ──────────────────────────────────────────────────────────────────────────────

/** What the window shows: the place, whether Ajustes covers it, and the conversation the chat has open. */
export interface Screen {
  place: Place
  covered: boolean
  chat: { agentId: string; conversationId: string } | null
}

const chatShows = (s: Screen, conversationId: string | null | undefined) => !s.covered && s.place === 'faro' && !!conversationId && s.chat?.conversationId === conversationId

/** What a notice points to is what she is looking at: saying it again would only be noise. */
export function onScreen(target: Target, s: Screen): boolean {
  if (s.covered) return false
  if (target.kind === 'today') return s.place === 'bitacora'
  if (target.kind === 'settings') return false
  // One of an agent's other conversations is not on screen because that agent's chat is.
  return s.place === 'faro' && s.chat?.agentId === target.agentId && (!target.conversationId || s.chat.conversationId === target.conversationId)
}

/** A question's card is on screen: the Bitácora shows every open question, the chat its own. */
export function askOnScreen(n: Pick<Notice, 'kind' | 'conversationId'>, s: Screen): boolean {
  return n.kind === 'ask' && !s.covered && (s.place === 'bitacora' || chatShows(s, n.conversationId))
}

/** A permission's card is on screen: the Bitácora shows them all, the chat those of its conversation. */
export function approvalOnScreen(a: Pick<Approval, 'conversationId'>, s: Screen): boolean {
  return !s.covered && (s.place === 'bitacora' || chatShows(s, a.conversationId))
}

/**
 * What the Mac's main process hears about the window (desktop/src/notifications-core.ts PageContext). With the
 * window visible but not in use it stays quiet only about the conversation the chat has open; while the chat's
 * conversation is not known it hears no conversation at all, and so it speaks.
 */
export function macContext(s: Screen, w: { visible: boolean; focused: boolean }): { visible: boolean; focused: boolean; view: { kind: string; id?: string }; chats: string[] } {
  const chat = !s.covered && s.place === 'faro' ? s.chat : null
  const kind = s.covered ? 'settings' : s.place === 'bitacora' ? 'today' : s.place === 'faro' ? 'agent' : 'finances'
  return { visible: w.visible, focused: w.focused, view: { kind, ...(chat ? { id: chat.agentId } : {}) }, chats: chat ? [chat.conversationId] : [] }
}

/**
 * Who says it, for a notice or a permission that just arrived:
 *   line — Faro is in front: the quiet line in the window (and the server hears she saw it);
 *   seen — in front, and what it points to is on screen: nothing is added, it only counts as seen;
 *   mac  — the Mac app with its window away: its main process shows the system notification itself;
 *   lock — the iPhone with Faro behind: a local notification, with words that may be on a lock screen;
 *   none — it did not ring, or this device already said it.
 */
export type Says = 'line' | 'seen' | 'mac' | 'lock' | 'none'
export interface Moment {
  front: boolean
  host: 'desktop' | 'linux' | 'mobile' | 'web'
  /** This device already showed it (each notice once per device). */
  shown: boolean
  screen: Screen
}

export function saysNotice(n: Pick<Notice, 'alert' | 'read' | 'kind' | 'agentId' | 'conversationId' | 'thread'>, m: Moment): Says {
  if (!n.alert || n.read || m.shown) return 'none'
  if (m.front) return onScreen(targetOf(n), m.screen) || askOnScreen(n, m.screen) ? 'seen' : 'line'
  return m.host === 'desktop' ? 'mac' : m.host === 'mobile' ? 'lock' : 'none'
}

export function saysApproval(a: Pick<Approval, 'conversationId'>, m: Moment): Says {
  if (m.shown) return 'none'
  if (m.front) return approvalOnScreen(a, m.screen) ? 'seen' : 'line'
  return m.host === 'desktop' ? 'mac' : m.host === 'mobile' ? 'lock' : 'none'
}

// ── Its words ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A notice's words are outside text (an agent wrote them, maybe quoting a page or an email): shown as plain text,
 * on one line, without marks that format or hide, and clipped.
 */
export function plain(text: string | null | undefined, max: number): string {
  // The joiner inside an emoji (👩‍💻) is kept; any other character that cannot be seen is shown as a mark.
  const kept = String(text ?? '').replace(/\uE000/g, '').replace(/(\p{Extended_Pictographic}\uFE0F?)\u200D(?=\p{Extended_Pictographic})/gu, '$1\uE000')
  const s = visible(kept)
    .replace(/\uE000/g, '\u200D')
    .replace(/[`*_#>[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

/** The quiet line in the window, and a line of the Bitácora. `urgent`: it stays a little longer. */
export interface Line {
  title: string
  body: string
  /** Faro's short reason why this notice rang, when present. */
  why?: string
  urgent: boolean
  tap: Tap
}

export function noticeLine(n: Notice): Line {
  const title = plain(n.title, 80) || 'Faro'
  const body = plain(n.body, 160)
  const why = n.why ? plain(n.why, 120) : ''
  return {
    title,
    body: body === title ? '' : body,
    ...(why && why !== title && why !== body ? { why } : {}),
    urgent: n.urgent || (n.kind === 'ask' && !!n.ask),
    tap: tapOf(n),
  }
}

/**
 * A line of «Te aviso». `where`: a few words under what it says (who answered and in which chat). `answers`: how many
 * answers of that chat it stands for. `items`: what a digest bundled, one short line each. `still`: it leads nowhere
 * (the digest is read right here).
 */
export type ToldLine = Line & { where?: string; answers?: number; items?: string[]; still?: boolean }

/**
 * A notice as a line of the Bitácora. An answer that waited in a chat («Faro terminó») reads as what it answered,
 * with the chat in small under it: twenty «Faro terminó» told her nothing, the answers do. A chat that cannot be
 * named (incognito, gone) keeps who answered instead.
 */
export function toldLine(n: Notice): ToldLine {
  const line = noticeLine(n)
  if (n.kind !== 'reply' || !n.thread?.startsWith('answer:') || !line.body) return line
  return { ...line, title: line.body, body: '', where: n.chat || line.title, ...(n.answers ? { answers: n.answers } : {}) }
}

/** «Te aviso» shows the first few; the rest wait behind «Ver todo». */
export const TOLD_COLLAPSE = 4
/** Folding away only one or two lines would cost a tap to save nothing: up to this many are simply shown. */
export const TOLD_WHOLE = 6

/** The notices on the page while the list is folded: the first few, and every urgent one (those are never folded away). */
export function toldShown<T extends { urgent?: boolean }>(lines: readonly T[], expanded: boolean): T[] {
  return expanded || lines.length <= TOLD_WHOLE ? [...lines] : lines.filter((l, i) => i < TOLD_COLLAPSE || l.urgent)
}

/**
 * A handoff's notice («Te toca en …», «Faro te pasa el control de la Mac») while that very handoff is on the page as
 * its bar: the bar is the thing itself, and saying it twice is noise.
 */
export function onItsBar(n: Pick<Notice, 'thread' | 'conversationId'>, held: ReadonlySet<string>): boolean {
  return !!n.conversationId && held.has(n.conversationId) && (!!n.thread?.startsWith('browser:') || !!n.thread?.startsWith('computer:'))
}

/** What asks for her attention goes first; the rest stays as it came (newest first). */
export function toldOrder<T extends { urgent: boolean }>(lines: readonly T[]): T[] {
  return [...lines.filter((l) => l.urgent), ...lines.filter((l) => !l.urgent)]
}

/** `lockSafe` (api/asks.ts): no links, no sites, no addresses, no codes or phone numbers, one line, clipped. */
export type Safe = (text: string | null | undefined, max?: number) => string

/**
 * Any outside text on its way out of the app (a lock screen, Notification Center), where anyone holding the phone
 * reads it and nothing says who wrote it: plain, and then through `safe`. Characters that hide are taken out before
 * `safe` reads it (a site split by one would not be recognised as a site), not drawn as marks.
 */
export function lockText(text: string | null | undefined, safe: Safe, max: number): string {
  return safe(plain(text, 4000).replace(/\u2423/g, ''), max)
}

/**
 * What a notice says outside the app: its title and the server's `preview` (without a preview, the body), every one
 * through `lockText` — the server's own cleaning keeps sites, and a title is an agent's words too. Never as it came.
 */
export function lockWords(n: Pick<Notice, 'title' | 'body' | 'preview'>, safe: Safe): { title: string; body: string } {
  return { title: lockText(n.title, safe, 120) || 'Faro', body: lockText(n.preview?.trim() ? n.preview : n.body, safe, 140) }
}

function money(cents?: number, code?: string): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return ''
  try {
    return currency(cents / 100, code || 'EUR')
  } catch {
    return `${num(cents / 100)} ${code ?? ''}`.trim()
  }
}

/**
 * What a permission says in a line or outside the app: what, how much and where; never the request's own words
 * (they can carry a code, a command, a message or what a web page asked for).
 */
export function approvalWords(a: Pick<Approval, 'category' | 'tier' | 'action'> & { tool?: string }, name: string, proof: string): { title: string; body: string } {
  const place = plain(a.action?.merchant || a.action?.domain, 40)
  const where = place ? ` ${t('avisos.enSitio', { where: place })}` : ''
  const app = plain(a.action?.app, 30)
  const amount = money(a.action?.amountCents, a.action?.currency)
  const what = (() => {
    switch (a.category) {
      case 'payments':
        return t('avisos.pagar', { amount: amount ? ` ${amount}` : '', where })
      case 'credentials':
        return t('avisos.usarTuContrasena', { where })
      case 'browser_submit':
        return t('avisos.enviarUnFormulario', { where })
      case 'browser':
        return t('avisos.usarElNavegador', { where })
      case 'messages':
        return t('avisos.enviarUnMensaje')
      case 'shell':
        // The terminal's tools share a category; a stop is not «run a command». Its words never carry the command.
        return a.tool === 'shell_stop' ? t('avisos.detenerUnComando') : a.tool === 'shell_processes' ? t('avisos.verLosComandos') : t('avisos.ejecutarUnComando')
      case 'mac_sensitive':
      case 'mac':
        return app ? t('avisos.usarAppEnTuMac', { app }) : t('avisos.usarTuMac')
      case 'apps':
        return app ? t('avisos.usarApp', { app }) : t('avisos.usarTusApps')
      case 'plugins':
        return t('avisos.usarUnPlugin')
      case 'mcp':
        return t('avisos.usarUnaConexion')
      case 'memory':
        return t('avisos.guardarEnMemoria')
      case 'tasks':
        return t('avisos.programarUnaTarea')
      default:
        return t('avisos.algoConPermiso')
    }
  })()
  return { title: t('ui.necesitaTuPermiso', { name: plain(name, 40) || 'Faro' }), body: a.tier >= 3 ? `${what} · ${t('avisos.conPrueba', { proof })}` : what }
}

export function approvalLine(a: Pick<Approval, 'id' | 'category' | 'tier' | 'action'> & { tool?: string }, name: string, proof: string): Line {
  return { ...approvalWords(a, name, proof), urgent: true, tap: { approvalId: a.id, target: { kind: 'today' } } }
}

/**
 * What `/api/push/delivered` answered: the notices this device showed outside the app. The ones still `provisional`
 * (a push Apple took that the phone has not confirmed showing) count as shown for this pass only: if it was lost
 * (APNs coalesces for a phone that is offline) it must still be announced later, so it is not remembered for good.
 */
export function readDelivered(raw: unknown): { settled: string[]; waiting: string[] } {
  const r = (raw ?? {}) as { ids?: unknown; provisional?: unknown }
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const waiting = new Set(strings(r.provisional))
  return { settled: strings(r.ids).filter((id) => !waiting.has(id)), waiting: strings(r.ids).filter((id) => waiting.has(id)) }
}

// ── Coming back ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * What arrived while Faro was away, once she is back in front. Every one counts as said on this device. What is on
 * screen (a question's card, the conversation it belongs to) counts as seen and says nothing. On the Bitácora the
 * rest is already in the page (it marks them seen as it shows them). Anywhere else: one notice is its own line;
 * more become one line that leads to the Bitácora, and stay unseen until she reads them there.
 */
export function catchUp(
  unseen: Notice[],
  approvals: (Pick<Approval, 'id' | 'agentId' | 'conversationId' | 'category' | 'tier' | 'action'> & { tool?: string })[],
  w: { shown(id: string): boolean; screen: Screen; nameOf(agentId: string | null): string; proof: string },
): { remember: string[]; seen: string[]; told: string[]; line: Line | null } {
  const fresh = unseen.filter((n) => n.alert && !n.read && !w.shown(n.id))
  const asked = approvals.filter((a) => !w.shown(`apr:${a.id}`))
  const remember = [...fresh.map((n) => n.id), ...asked.map((a) => `apr:${a.id}`)]
  const there = fresh.filter((n) => onScreen(targetOf(n), w.screen) || askOnScreen(n, w.screen))
  // Seen because the Bitácora is in front: the Bitácora is where it is read, so the page keeps it (`told`).
  const told = there.filter((n) => keptInBitacora(n, w.screen)).map((n) => n.id)
  const seen = there.map((n) => n.id).filter((id) => !told.includes(id))
  const notices = fresh.filter((n) => !there.includes(n))
  const waiting = asked.filter((a) => !approvalOnScreen(a, w.screen))
  const total = notices.length + waiting.length
  if (!total || (w.screen.place === 'bitacora' && !w.screen.covered)) return { remember, seen, told, line: null }
  if (total === 1 && notices[0]) return { remember, seen, told, line: noticeLine(notices[0]) }
  if (total === 1) return { remember, seen, told, line: approvalLine(waiting[0]!, w.nameOf(waiting[0]!.agentId), w.proof) }
  const parts = [notices.length ? t('avisos.nAvisos', { n: notices.length }) : '', waiting.length ? t('avisos.nPermisos', { n: waiting.length }) : ''].filter(Boolean)
  return { remember, seen, told, line: { title: t('avisos.mientrasNoEstabas'), body: list(parts), urgent: waiting.length > 0, tap: { target: { kind: 'today' } } } }
}

// ── The Bitácora's lines ─────────────────────────────────────────────────────────────────────────────────

/**
 * A notice that says nothing because the Bitácora — where it points — is in front is read there, in the Bitácora's
 * own list. That list comes from `/api/today`, which may answer after the server has recorded «seen»: so such a
 * notice counts as told (the page keeps it for this visit, see `inbox`), never as merely seen, or nobody would ever
 * say it. A notice of the conversation on screen is in that conversation; a question has its card.
 */
export function keptInBitacora(n: Pick<Notice, 'kind' | 'agentId' | 'conversationId' | 'thread'>, s: Screen): boolean {
  const target = targetOf(n)
  return target.kind === 'today' && onScreen(target, s)
}

/**
 * What Faro told her and she has not seen, from `/api/today` (`notifications`: the unread ones). A notice this page
 * already put in front of her stays for the day (`told`), so it does not vanish the moment it counts as seen. A
 * question that has its card is not said twice.
 */
export function inbox(today: unknown, w: { asks: ReadonlySet<string>; told(id: string): boolean }): Notice[] {
  return readNotices((today as { notifications?: unknown } | null | undefined)?.notifications).filter((n) => !n.read && (!n.seen || w.told(n.id)) && !(n.kind === 'ask' && n.ask && w.asks.has(n.ask.id)))
}

// ── The iPhone ───────────────────────────────────────────────────────────────────────────────────────────

/** Notification ids on iOS are 31-bit numbers: the same text always maps to the same one. */
export function numericId(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  return (h >>> 1) || 1
}

/**
 * A question as its notification may offer it now. A stored notice can predate a change of the question's contract:
 * the question as this device knows it wins, a private one loses «Más tarde», and one that proposes changes to the
 * Cofre keeps only its own options (its notification offers «Revisar cambios», never a decision).
 */
export function askAsNotified(ask: NoticeAsk, live: Pick<Ask, 'id' | 'replyPolicy' | 'vaultEdit' | 'options'> | undefined): NoticeAsk {
  let a = ask
  const options = live?.options.map((o) => ({ id: o.id, label: o.label })) ?? []
  if (choiceOnly(live)) a = { id: live!.id, replyPolicy: 'choice_only', options }
  if (vaultReviewRequired(live)) a = { id: live!.id, options }
  return choiceOnly(a) ? { ...a, options: a.options.filter((o) => o.id !== 'later') } : a
}

/** «Borrar», «Cancelar la suscripción», «Bloquear»: iOS draws these buttons in red. */
const DESTRUCTIVE = /^(borra|elimina|cancela|bloquea|quita|desactiva|denuncia|delete|erase|remove|cancel|block|turn off|disable|report)/i

/** iOS draws at most four buttons on a notification. */
const IOS_ACTIONS = 4

/**
 * A question's buttons on the iPhone: its first three options (the recommended one first), «Más tarde», and the
 * field for her own words when there is still room. A fourth option lives in the app, where tapping the
 * notification takes her. A private question (`choice_only`: «ya lo desbloqueé», «ya lo escribí») has only its
 * options, and they are hers alone: each asks for the phone to be unlocked and opens the app, so nobody answers it
 * from a lock screen. One that proposes changes to the Cofre has a single button that opens the app: a notification
 * is never consent. No other button asks to unlock first.
 */
export function iosAskActions(ask: NoticeAsk, safe: Safe): Action[] {
  if (vaultReviewRequired(ask)) return [{ id: 'review', title: t('choiceCard.vaultReview'), foreground: true }]
  const only = choiceOnly(ask)
  const options = ask.options.filter((o) => o.id !== 'later').slice(0, only ? IOS_ACTIONS : IOS_ACTIONS - 1)
  const actions: Action[] = options.map((o) => ({ id: `opt:${o.id}`, title: safe(o.label, 32), ...(DESTRUCTIVE.test(o.label) ? { destructive: true } : {}), ...(only ? { requiresAuthentication: true, foreground: true } : {}) }))
  if (only) return actions
  actions.push({ id: 'later', title: t('ui.masTarde') })
  if (actions.length < IOS_ACTIONS) actions.push({ id: 'text', title: t('avisos.escribeme'), input: true, inputButtonTitle: t('ui.responder'), inputPlaceholder: t('ui.tuRespuesta') })
  return actions
}

// Android exposes three action slots. The Capacitor Android adapter does not enforce iOS authentication flags.
export function androidAskActions(ask: NoticeAsk, safe: Safe): Action[] {
  if (choiceOnly(ask) || vaultReviewRequired(ask)) return []
  const actions = iosAskActions(ask, safe)
  if (actions.length <= 3) return actions
  return [...actions.filter(a => a.id.startsWith('opt:')).slice(0, 2), ...actions.filter(a => a.id === 'later')]
}

/** A button of a question's notification as the answer it gives, or undefined for a tap on the notification itself. */
export function askChoice(actionId: string, input?: string): Choice | undefined {
  if (actionId.startsWith('opt:') && actionId.length > 4) return { option: actionId.slice(4) }
  if (actionId === 'later') return { later: true }
  if (actionId === 'text' && input?.trim()) return { text: input.trim().slice(0, 2000) }
  return undefined
}

// ── Allowing notices ─────────────────────────────────────────────────────────────────────────────────────

export type Permission = 'granted' | 'denied' | 'prompt' | 'unsupported' | 'unknown'

/**
 * «¿Te aviso cuando te necesite?»: offered where one tap can settle it. On the iPhone, while iOS has not asked yet.
 * On the Mac, while macOS has not asked or has not said (it asks with the first notice). Never before this device
 * was looked at (`undefined`), never once she said no (that is undone in the system's settings, not here).
 */
export function offers(host: 'desktop' | 'linux' | 'mobile' | 'web', permission: Permission | undefined): boolean {
  if (host === 'mobile') return permission === 'prompt'
  return host === 'desktop' && (permission === 'prompt' || permission === 'unknown')
}


// ── The lock screen's registration with the Mac ──────────────────────────────────────────────────────────

/** What the page remembers of the last registration of this phone's lock screen with the Mac. */
export interface LockScreenMark {
  at: number
  host: string
  apnsToken?: string
  /** sha256 of the device token it was made under: a new pairing is a new device, and the Mac knows nothing of the old registration. */
  device?: string
}

/** The Mac registers this phone again when the native side lost it, the Mac, the push token, the device or a week changed. */
export function lockScreenStale(o: { configured: boolean; host?: string }, pairingHost: string, last: LockScreenMark | null, apnsToken: string | undefined, device: string | undefined, now: number, everyMs: number): boolean {
  return !o.configured || o.host !== pairingHost || !last || last.host !== pairingHost || (apnsToken ?? null) !== (last.apnsToken ?? null) || (device ?? null) !== (last.device ?? null) || now - last.at > everyMs
}
