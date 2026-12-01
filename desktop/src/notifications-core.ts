import { currentLocale, t as tx } from './i18n/index.ts'
/*
 * The Mac's notices outside the window, as plain rules (no Electron here, so they are tested on their own):
 * which notice becomes a macOS notification, what it says, where a click goes, and what macOS answers about
 * Faro's permission. desktop/src/notifications.ts does the showing.
 */

export type Target = { kind: 'today'; approvalId?: string } | { kind: 'conversation'; agentId: string; conversationId?: string; live?: boolean } | { kind: 'settings'; section: string }

/** What a notification carries to its click: which notice, approval or question, and where it goes. */
export interface Tap {
  noticeId?: string
  approvalId?: string
  askId?: string
  target: Target
}

/** A notice as the server publishes it (services/basics.ts Notification), the fields used here. */
export interface Notice {
  id: string
  agentId: string | null
  title: string
  body: string
  preview?: string
  level?: 'passive' | 'active' | 'timeSensitive'
  urgency?: 'low' | 'normal' | 'high'
  conversationId: string | null
  read?: boolean
  seen?: boolean
  alert: boolean
  kind?: string
  thread?: string | null
  ask?: { id: string; replyPolicy?: 'text_or_choice' | 'choice_only'; options: { id: string; label: string }[] }
  createdAt?: string
}

/** What Faro's page says about itself: on screen or not, and what it shows. */
export interface PageContext {
  /** document.visibilityState: the window is on the current Space and not hidden or covered. */
  visible: boolean
  focused: boolean
  view: { kind: string; id?: string }
  /** Conversations a chat shows right now. */
  chats: string[]
  at: number
}

const ID = /^[\w:-]{1,100}$/
const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : undefined)

/** Only Hoy, an agent's conversation or a section of Ajustes; anything else from the page is dropped. */
export function safeTap(tap: any): Tap {
  const t = tap?.target ?? {}
  const target: Target =
    t.kind === 'conversation' && id(t.agentId)
      ? { kind: 'conversation', agentId: id(t.agentId)!, ...(id(t.conversationId) ? { conversationId: id(t.conversationId)! } : {}), ...(t.live === true ? { live: true } : {}) }
      : t.kind === 'settings' && id(t.section)
        ? { kind: 'settings', section: id(t.section)! }
        : { kind: 'today', ...(id(t.approvalId) ? { approvalId: id(t.approvalId)! } : {}) }
  return { ...(id(tap?.noticeId) ? { noticeId: id(tap.noticeId) } : {}), ...(id(tap?.approvalId) ? { approvalId: id(tap.approvalId) } : {}), ...(id(tap?.askId) ? { askId: id(tap.askId) } : {}), target }
}

/** Where a notice goes: the same rules as the page's and the iPhone's (ui/src/api/notifications.ts targetOf). */
export function targetOf(n: Pick<Notice, 'kind' | 'agentId' | 'conversationId' | 'thread'>): Target {
  if (n.kind === 'brief' || n.kind === 'digest') return { kind: 'today' }
  if (n.kind === 'connector') return { kind: 'settings', section: 'connections' }
  if (n.kind === 'test') return { kind: 'settings', section: 'general' }
  if (n.agentId && n.conversationId && n.thread?.startsWith('browser:')) return { kind: 'conversation', agentId: n.agentId, conversationId: n.conversationId, live: true }
  if (n.agentId) return { kind: 'conversation', agentId: n.agentId, ...(n.conversationId ? { conversationId: n.conversationId } : {}) }
  return { kind: 'today' }
}

export function tapOf(n: Notice): Tap {
  return { noticeId: n.id, ...((n.kind === 'ask' || n.kind === 'digest') && n.ask?.id ? { askId: n.ask.id } : {}), target: targetOf(n) }
}

/** The page can be trusted about what it shows for this long after it last said so. */
export const CONTEXT_FRESH_MS = 10 * 60_000

/** She is looking at that conversation (or, for a notice about a whole agent, that agent's chat). */
export function lookingAt(ctx: PageContext | undefined, n: Pick<Notice, 'agentId' | 'conversationId' | 'kind'>, now = Date.now()): boolean {
  if (!ctx || !ctx.visible || now - ctx.at > CONTEXT_FRESH_MS || !n.agentId) return false
  if (n.kind === 'test' || n.kind === 'brief' || n.kind === 'digest' || n.kind === 'connector') return false
  if (n.conversationId && ctx.chats.includes(n.conversationId)) return true
  return ctx.view.kind === 'agent' && ctx.view.id === n.agentId && (!n.conversationId || ctx.chats.length === 0)
}

/**
 * system: a macOS notification · page: Faro's window is in front and its page shows its own banner · none.
 * The test notice is always a real notification (that is what Ajustes' «Probar aviso» is for).
 */
export type Decision = 'system' | 'page' | 'none'
export function decide(n: Pick<Notice, 'alert' | 'read' | 'seen' | 'kind' | 'agentId' | 'conversationId'>, w: { focused: boolean; visible: boolean; pageReady: boolean; context?: PageContext }, now = Date.now()): Decision {
  if (!n.alert || n.read) return 'none'
  if (n.kind === 'test') return 'system'
  if (n.seen) return 'none'
  if (w.focused && w.pageReady) return 'page'
  if (w.visible && w.pageReady && lookingAt(w.context, n, now)) return 'none'
  return 'system'
}

const clip = (v: unknown, max: number) => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

/** A question's option for a lock screen: no links, addresses or codes (ui/src/api/asks.ts lockSafe). */
export function lockSafe(text: string | null | undefined, max = 140): string {
  const t = (text ?? '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '…')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '…')
    .replace(/\b(?:[A-Z0-9]{2,}-)*\d[\d\s-]{2,}\d\b/g, (m) => (m.replace(/\D/g, '').length >= 4 ? '…' : m))
    .replace(/[`*_#>[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(…\s*)+/g, '… ')
    .trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

export interface Content {
  silent?: boolean
  title: string
  body: string
  /** A question's options, then «Más tarde», as buttons (under «Opciones» on macOS). */
  actions?: string[]
  /** The option id behind each button, in order («later» last). */
  actionIds?: string[]
  reply?: string
}

/** What a notice says outside the app: the server's lock-screen preview, never the full text. */
export function noticeContent(n: Notice): Content {
  const ask = (n.kind === 'ask' || n.kind === 'digest') && n.ask?.id && Array.isArray(n.ask.options) ? n.ask : undefined
  const body = n.preview || (ask ? lockSafe(n.body) : clip(n.body, 140))
  if (!ask) return { title: clip(n.title, 120) || 'Faro', body, ...(n.level === 'passive' ? { silent: true } : {}) }
  const options = ask.options.filter((o) => o.id !== 'later').slice(0, 4)
  return {
    ...(n.level === 'passive' ? { silent: true } : {}),
    title: clip(n.title, 120) || 'Faro',
    body,
    actions: [...options.map((o) => lockSafe(o.label, 32)), ...(ask.replyPolicy === 'choice_only' ? [] : [tx('noticesCore.masTarde')])],
    actionIds: [...options.map((o) => o.id), ...(ask.replyPolicy === 'choice_only' ? [] : ['later'])],
    ...(ask.replyPolicy === 'choice_only' ? {} : { reply: tx('noticesCore.escribemeTuRespuesta') }),
  }
}

/** Validate against the current question without remapping an old button's index to a new choice. */
export function noticeAnswer(ask: { status: string; replyPolicy?: string; options: { id: string }[] }, input: { index?: number; actionIds?: string[]; text?: string }): { option: string } | { text: string } | null {
  if (ask.status !== 'open') return null
  const text = input.text?.trim()
  if (text) return ask.replyPolicy === 'choice_only' ? null : { text }
  const option = typeof input.index === 'number' ? input.actionIds?.[input.index] : undefined
  if (!option || (option === 'later' && ask.replyPolicy === 'choice_only')) return null
  if (option !== 'later' && !ask.options.some(o => o.id === option)) return null
  return { option }
}

interface ApprovalLike {
  level?: string
  id: string
  agentId: string
  conversationId?: string | null
  category: string
  /** The tool that asked: the terminal's tools share a category, and a stop is not «run a command». */
  tool?: string
  tier: number
  action?: { merchant?: string; domain?: string; app?: string; amountCents?: number; currency?: string }
}

function money(cents?: number, currency?: string): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return ''
  try {
    return (cents / 100).toLocaleString(currentLocale(), { style: 'currency', currency: currency || 'EUR' })
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim()
  }
}

/** An approval outside the app: what and how much, where; never the request's own words (they can carry a code). */
export function approvalContent(a: ApprovalLike, agentName: string, proof: string): Content {
  const where = clip(a.action?.merchant || a.action?.domain, 40)
  const app = clip(a.action?.app, 30)
  const amount = money(a.action?.amountCents, a.action?.currency)
  const what: Record<string, string> = {
    payments: tx('noticesCore.pagarVV2', { v: amount ? ` ${amount}` : '', v2: where ? tx('noticesCore.enWhere', { where }) : '' }),
    credentials: tx('noticesCore.usarTuContrasenaV', { v: where ? tx('noticesCore.enWhere', { where }) : '' }),
    browser_submit: tx('noticesCore.enviarUnFormularioV', { v: where ? tx('noticesCore.enWhere', { where }) : '' }),
    browser: tx('noticesCore.usarElNavegadorV', { v: where ? tx('noticesCore.enWhere', { where }) : '' }),
    messages: tx('noticesCore.enviarUnMensajePorTi'),
    shell: a.tool === 'shell_stop' ? tx('noticesCore.detenerUnComandoDeTuMac') : a.tool === 'shell_processes' ? tx('noticesCore.verLosComandosQueDejaste') : tx('noticesCore.ejecutarUnComandoEnTuMac'),
    mac_sensitive: app ? tx('noticesCore.usarAppEnTuMac', { app }) : tx('noticesCore.usarTuMac'),
    mac: app ? tx('noticesCore.usarAppEnTuMac', { app }) : tx('noticesCore.usarTuMac'),
    apps: app ? tx('noticesCore.usarApp', { app }) : tx('noticesCore.usarTusApps'),
    plugins: tx('noticesCore.usarUnPlugin'),
    mcp: tx('noticesCore.usarUnaDeTusConexiones'),
    memory: tx('noticesCore.guardarAlgoEnSuMemoria'),
    tasks: tx('noticesCore.programarUnaTarea'),
  }
  return { ...(a.level === 'passive' ? { silent: true } : {}), title: tx('noticesCore.agentnameNecesitaTuPermiso', { agentName }), body: `${what[a.category] ?? tx('noticesCore.hacerAlgoQueNecesitaTu')}${a.tier >= 3 ? tx('noticesCore.conProof', { proof }) : ''}` }
}

// ── What macOS says about Faro's notifications ──────────────────────────────────────────────────────────────

export type Permission = 'granted' | 'denied' | 'prompt' | 'unknown'

/** native/notices (getNotificationSettings, in Faro's own process) as Ajustes reads it. */
export interface MacSettings {
  status: string
  alert?: string
  sound?: string
  style?: string
  center?: string
  lockScreen?: string
  reason?: string
  bundleId?: string
}

export interface NoticeStatus {
  supported: boolean
  /** granted: macOS shows Faro's notices · denied: off in Ajustes del Sistema · prompt: macOS has not asked yet. */
  state: Permission
  /** Allowed, but shown nowhere visible (style «Ninguno», or banners and Notification Center off). */
  silent?: boolean
  /** Where the answer came from: macOS itself, or the last notification Faro tried to show. */
  source: 'macos' | 'last-notice' | 'none'
  style?: string
  error?: string
  at?: string
}

/** macOS's own answer when there is one; otherwise what the last notification showed (Electron's show / failed). */
export function permissionFrom(settings: MacSettings | undefined, last: { state: 'granted' | 'denied' | 'unknown'; error?: string; at?: string }): NoticeStatus {
  const s = settings?.status
  if (s === 'authorized' || s === 'provisional' || s === 'ephemeral') {
    const silent = settings!.style === 'none' || (settings!.alert === 'disabled' && settings!.center === 'disabled')
    return { supported: true, state: 'granted', silent, source: 'macos', style: settings!.style }
  }
  if (s === 'denied') return { supported: true, state: 'denied', source: 'macos' }
  if (s === 'notDetermined') return { supported: true, state: last.state === 'granted' ? 'granted' : 'prompt', source: 'macos' }
  return { supported: true, state: last.state, source: last.state === 'unknown' ? 'none' : 'last-notice', ...(last.error ? { error: last.error } : {}), ...(last.at ? { at: last.at } : {}) }
}

// ── She is at the Mac ───────────────────────────────────────────────────────────────────────────────────────

/** In use: unlocked, awake, and a key, a click or the trackpad in the last two minutes. */
export const ACTIVE_IDLE_S = 120
export function macActive(s: { idleSeconds: number | null; locked: boolean; asleep: boolean }): boolean {
  return !s.locked && !s.asleep && typeof s.idleSeconds === 'number' && Number.isFinite(s.idleSeconds)
    && s.idleSeconds >= 0 && s.idleSeconds < ACTIVE_IDLE_S
}

// ── Coming back (Faro restarted, the Mac woke up): what was missed ──────────────────────────────────────────

/** Only what is recent enough to still matter; more than three becomes one line. */
export function catchUp(unseen: Notice[], now = Date.now(), maxAgeMs = 6 * 3_600_000): { show: Notice[] } | { summary: { title: string; body: string; count: number } } {
  const fresh = unseen.filter((n) => n.alert && !n.read && !n.seen && (!n.createdAt || now - Date.parse(n.createdAt) < maxAgeMs))
  if (fresh.length <= 3) return { show: fresh.reverse() }
  return { summary: { title: tx('noticesCore.mientrasNoEstabas'), body: tx('noticesCore.nAvisosTeEsperanEnFaro', { n: fresh.length }), count: fresh.length } }
}

// ── Remembered across restarts: a click on an older notification still goes to the right place ──────────────

export interface Shown {
  id: string
  tap: Tap
  actionIds?: string[]
  at: number
}

export function rememberShown(list: Shown[], s: Shown, max = 120): Shown[] {
  return [...list.filter((x) => x.id !== s.id), s].slice(-max)
}

export function parseShown(text: string): Shown[] {
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v.filter((x) => x && id(x.id)).map((x) => ({ id: x.id, tap: safeTap(x.tap), ...(Array.isArray(x.actionIds) ? { actionIds: x.actionIds.filter((a: unknown) => id(a)).slice(0, 6) } : {}), at: Number(x.at) || 0 })) : []
  } catch {
    return []
  }
}
