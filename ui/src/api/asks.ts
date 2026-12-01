import { ApiError } from './client'
import { api, bump, getState, hasClient, setState, type State } from './store'
import { t as tx } from '../i18n/index.ts'
import { askContract, choiceAllowed, choiceOnly, isVaultOption, mergeAskRevision, readChoice, reviewedVaultChoice, vaultReviewRequired, type Choice, type ReplyPolicy } from './ask-policy'
import { blockedConversations, setBlockedConversations } from './drafts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { privateAsWritten } from '../../../shared/as-written.ts'
import { credentialSolicitation, hasCredentialSubject, secretShapedReply } from '../../../shared/ask-privacy.ts'
import { readVaultEditReview, vaultApplies, type VaultEditReview } from '../../../shared/vault-edit-review.ts'
import { isAgentGlyph, type AgentGlyph } from '../../../shared/agent-glyphs.ts'
import { TOOL_NAME } from '../words'
export type { Choice } from './ask-policy'

/*
 * Proactividad v2 (docs/proactividad-v2.md, «Contrato de la API (final)»), the person's side: the questions Faro
 * asks with options («asks»), her rhythm, the checks Faro planned for itself, the routines and the digest she gets
 * when she wakes.
 *
 * Everything that knows the server's shape lives in this one module: the paths (ENDPOINTS), the readers that turn
 * what the server sends into the types below, and the calls. Views only see the types.
 */

// ── The server ───────────────────────────────────────────────────────────────────────────────────────────

export const ENDPOINTS = {
  asks: '/api/asks?status=open',
  /** Every recent question, whatever became of it (the digest says what happened to each). */
  allAsks: '/api/asks?status=all',
  ask: (id: string) => `/api/asks/${encodeURIComponent(id)}`,
  answer: (id: string) => `/api/asks/${encodeURIComponent(id)}/answer`,
  later: (id: string) => `/api/asks/${encodeURIComponent(id)}/later`,
  presence: '/api/presence',
  rhythm: '/api/rhythm',
  checks: '/api/checks',
  check: (id: string) => `/api/checks/${encodeURIComponent(id)}`,
  morningBrief: '/api/morning-brief',
  tasks: '/api/tasks',
  task: (id: string) => `/api/tasks/${encodeURIComponent(id)}`,
} as const

// ── Types (the server's, as the contract says them) ──────────────────────────────────────────────────────

export interface AskOption {
  /** 'o1'…'o4': what the answer sends. */
  id: string
  label: string
  /** What Faro will do with it (the agent's `entonces`); never shown on the lock screen. */
  then: string
  recommended: boolean
}

export type AskStatus = 'open' | 'answered' | 'expired' | 'withdrawn'

export interface AskAnswer {
  /** The option's id, or null when she answered with her own words. */
  option: string | null
  /** The option's label, or the start of her words. */
  label: string
  text: string | null
  at: string
}

/** A new agent Faro proposes for a theme she keeps coming back to: the card shows exactly this one. */
export interface AgentSuggestion {
  id: string
  name: string
  glyph: AgentGlyph
  tagline: string
  /** Its instructions, as it would be born with them. */
  purpose: string
  skills: string[]
  /** Tool groups it would get (memory and notify always). */
  tools: string[]
  /** What Faro noticed, in her words («viajes»). */
  theme: string
  /** A delicate topic: it will know it only if she lets it in Ajustes. */
  delicate: string | null
  /** The seal «Crear» sends back: her yes is for this card. */
  token: string
  status: string
  /** Once created: the agent and its chat. */
  agentId: string | null
  conversationId: string | null
}

export interface Ask {
  id: string
  agentId: string
  /** The chat where its card is and where the agent goes on. */
  conversationId: string | null
  originConversationId?: string | null
  replyPolicy?: ReplyPolicy
  vaultEdit?: VaultEditReview
  question: string
  why: string
  /** Faro's 2–4 options, the recommended one first. «Más tarde» is not among them: the UI always adds it. */
  options: AskOption[]
  status: AskStatus
  /** `ahora` alerted; `resumen` waits for the next digest. */
  nivel: 'ahora' | 'resumen'
  /** Put off with «Más tarde»: still open, it waits for the next digest. */
  later: boolean
  answer: AskAnswer | null
  /** A routine Faro proposes («¿Quieres que lo haga cada mañana?»): its options are Cada día · Entre semana · No. */
  routine: boolean
  agentSuggestion?: AgentSuggestion
  expiresAt: string
  createdAt: string
  updatedAt: string
  /** Answered on this device (set here, never by the server): the card plays its moment. */
  here?: boolean
}

/** Waiting on her now: open and not put off. */
export const pendingNow = (a: Ask) => a.status === 'open' && (!a.later || choiceOnly(a) || vaultReviewRequired(a))

/** When it stopped waiting on her (answered, put off, expired, withdrawn); null while it waits. */
export const settledAt = (a: Ask): string | null => (pendingNow(a) ? null : (a.answer?.at ?? a.updatedAt))

export interface Rhythm {
  /** The quiet hours in use: «23:00» → «07:30». */
  quiet: { start: string; end: string }
  source: 'default' | 'learned' | 'manual'
  /** What her use says (from the last 21 days; needs ≥ 5 nights), whether or not it is in use. */
  learned: { start: string; end: string; nights: number } | null
  /** Her usual waking time (the end of the quiet hours). */
  wakeTypical: string
  /** If she has not shown up by then, what waited all night goes anyway. */
  netAt: string
  quietNow: boolean
  wokeToday: string | null
  lastPresenceAt: string | null
  /** The light look Faro takes while she is awake, and the background conversation it runs in. */
  vigia: { enabled: boolean; everyHours: number; lastRunAt: string | null; nextAt: string | null; conversationId: string | null; background: string[] }
}

export interface Check {
  id: string
  agentId: string
  agentName: string
  dueAt: string
  /** Why Faro wants to look («Ana dijo que contestaría hoy»). */
  reason: string
  /** What it will look at («si Ana contestó al correo del contrato»). */
  what: string
  /** Faro need not tell her about it (it still shows in Ajustes). */
  private: boolean
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed'
  createdAt: string
  ranAt: string | null
}

export interface Routine {
  id: string
  agentId: string
  title: string
  /** «Entre semana a las 7:00». */
  when: string
  nextRunAt: string | null
  enabled: boolean
}

export interface DigestItem {
  kind: 'notice' | 'ask' | 'routine'
  id: string
  title: string
}

export interface Digest {
  id: string
  title: string
  body: string
  items: DigestItem[]
  createdAt: string
  /** She opened it, or ticked it: it is no longer a line of «Te aviso». */
  read: boolean
}

// ── Readers ──────────────────────────────────────────────────────────────────────────────────────────────

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const iso = (v: unknown, fallback = new Date().toISOString()) => str(v) ?? fallback

const STATUS: Record<string, AskStatus> = { open: 'open', answered: 'answered', expired: 'expired', withdrawn: 'withdrawn' }
const DELICATE = new Set(['salud', 'dinero', 'creencias', 'sexualidad', 'legal', 'familia'])

/**
 * A proposed agent, as the server sent it: text clipped, an emblem the app draws, tools it knows, and the seal. Without
 * a name, instructions or a seal it is not a card that can be said yes to: absent.
 */
export function readAgentSuggestion(raw: unknown): AgentSuggestion | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const g = raw as Record<string, unknown>
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const name = text(g.name, 40)
  const purpose = text(g.purpose, 1500)
  const token = typeof g.token === 'string' && /^[0-9a-f]{16}$/.test(g.token) ? g.token : ''
  if (typeof g.id !== 'string' || !name || !purpose || !token) return undefined
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return {
    id: g.id,
    name,
    glyph: isAgentGlyph(g.glyph) ? g.glyph : 'compass',
    tagline: text(g.tagline, 120),
    purpose,
    skills: strings(g.skills).map((x) => x.trim().slice(0, 60)).filter(Boolean).slice(0, 5),
    tools: [...new Set(strings(g.tools).filter((x) => Object.hasOwn(TOOL_NAME, x)))],
    theme: text(g.theme, 60),
    delicate: typeof g.delicate === 'string' && DELICATE.has(g.delicate) ? g.delicate : null,
    token,
    status: typeof g.status === 'string' ? g.status : 'proposed',
    agentId: str(g.agentId),
    conversationId: str(g.conversationId),
  }
}

function readOptions(raw: unknown): AskOption[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((o: any) => o && typeof o.id === 'string' && str(o.label))
    .map((o: any) => ({ id: o.id, label: o.label, then: typeof o.then === 'string' ? o.then : '', recommended: o.recommended === true }))
}

/** What the server sends for a question (`GET /api/asks`, `ask.created`/`ask.updated`, the answer), as an Ask. */
export function readAsk(raw: any): Ask | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !str(raw.question)) return null
  const a = raw.answer && typeof raw.answer === 'object' ? raw.answer : null
  const createdAt = iso(raw.createdAt)
  const replyPolicy: ReplyPolicy = raw.replyPolicy === 'choice_only' ? 'choice_only' : 'text_or_choice'
  const options = readOptions(raw.options)
  const review = readVaultEditReview(raw.vaultEdit)
  // Retain only the public review fields; never spread arbitrary vault payloads into the UI store.
  const vaultEdit = review
    ? {
        token: review.token,
        changes: review.changes.map(({ itemId, name, username, currentSites, newName, sites, remove, pass, savedAt }) => ({ itemId, name, username, currentSites: [...currentSites], ...(newName !== undefined ? { newName } : {}), ...(sites !== undefined ? { sites: [...sites] } : {}), ...(remove ? { remove } : {}), ...(pass ? { pass } : {}), ...(savedAt !== undefined ? { savedAt } : {}) })),
        ...(review.pick ? { pick: review.pick } : {}),
      }
    : undefined
  const option = a && options.find((o) => o.id === a.option)
  const agentSuggestion = readAgentSuggestion(raw.agentSuggestion)
  return {
    id: raw.id,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    conversationId: str(raw.conversationId),
    originConversationId: str(raw.originConversationId),
    replyPolicy,
    vaultEdit,
    question: raw.question,
    why: typeof raw.why === 'string' ? raw.why : '',
    options,
    status: STATUS[String(raw.status)] ?? 'open',
    nivel: raw.nivel === 'ahora' ? 'ahora' : 'resumen',
    later: raw.later === true,
    answer: a ? replyPolicy === 'choice_only' || vaultReviewRequired({ vaultEdit, options })
      ? option ? { option: option.id, label: option.label, text: null, at: iso(a.at, iso(raw.updatedAt)) } : null
      : { option: str(a.option), label: typeof a.label === 'string' ? a.label : '', text: str(a.text), at: iso(a.at, iso(raw.updatedAt)) } : null,
    routine: raw.routine === true,
    ...(agentSuggestion ? { agentSuggestion } : {}),
    expiresAt: iso(raw.expiresAt, createdAt),
    createdAt,
    updatedAt: iso(raw.updatedAt, createdAt),
  }
}

const hhmm = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim())
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1]!.padStart(2, '0')}:${m[2]}` : null
}

export const DEFAULT_QUIET = { start: '23:00', end: '07:30' }

export function readRhythm(raw: any): Rhythm {
  const q = raw?.quiet ?? {}
  const l = raw?.learned
  const v = raw?.vigia ?? {}
  const quiet = { start: hhmm(q.start) ?? DEFAULT_QUIET.start, end: hhmm(q.end) ?? DEFAULT_QUIET.end }
  return {
    quiet,
    source: raw?.source === 'learned' || raw?.source === 'manual' ? raw.source : 'default',
    learned: l && hhmm(l.start) && hhmm(l.end) ? { start: hhmm(l.start)!, end: hhmm(l.end)!, nights: Number(l.nights) || 0 } : null,
    wakeTypical: hhmm(raw?.wakeTypical) ?? quiet.end,
    netAt: hhmm(raw?.netAt) ?? quiet.end,
    quietNow: raw?.quietNow === true,
    wokeToday: str(raw?.wokeToday),
    lastPresenceAt: str(raw?.lastPresenceAt),
    vigia: { enabled: v.enabled !== false, everyHours: Number(v.everyHours) || 3, lastRunAt: str(v.lastRunAt), nextAt: str(v.nextAt), conversationId: str(v.conversationId), background: Array.isArray(v.background) ? v.background.filter((x: unknown): x is string => typeof x === 'string') : [] },
  }
}

export const clockOf = (t: string) => t.replace(/^0(\d)/, '$1')

/** Today's digest from `/api/today` (`digest: { id, title, body, items, createdAt } | null`). */
export function readDigest(raw: any): Digest | null {
  const d = raw?.digest
  if (!d || typeof d !== 'object' || typeof d.id !== 'string') return null
  const items: DigestItem[] = (Array.isArray(d.items) ? d.items : [])
    .filter((x: any) => x && typeof x.id === 'string' && (x.kind === 'notice' || x.kind === 'ask' || x.kind === 'routine') && str(x.title))
    .map((x: any) => ({ kind: x.kind, id: x.id, title: x.title }))
  return { id: d.id, title: str(d.title) ?? tx('asks.mientrasDormias'), body: typeof d.body === 'string' ? d.body : '', items, createdAt: iso(d.createdAt), read: d.read === true }
}

// ── The vigía's own conversation: never «trabajando», never a chat ───────────────────────────────────────

/**
 * Conversations where Faro and the other agents work out of sight (`GET /api/rhythm` → vigia.conversationId and
 * vigia.background: the vigía's and each agent's «Revisiones»). Remembered on this
 * device, so a pass already running when the app opens is never «trabajando», not even for a moment.
 */
const BACKGROUND_KEY = 'faro.background'
const background = new Set<string>(
  (() => {
    try {
      const v = JSON.parse(localStorage.getItem(BACKGROUND_KEY) ?? '[]')
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  })(),
)

export const isBackground = (conversationId: string | null | undefined) => !!conversationId && background.has(conversationId)

function learnBackground(r: Rhythm) {
  const fresh = [r.vigia.conversationId, ...r.vigia.background].filter((id): id is string => !!id && !background.has(id))
  if (!fresh.length) return
  for (const id of fresh) background.add(id)
  try {
    localStorage.setItem(BACKGROUND_KEY, JSON.stringify([...background].slice(-40)))
  } catch {}
  // A pass that started before its id was known leaves «running» now.
  setState((s: State) => {
    if (!fresh.some((id) => id in s.running)) return {}
    const running = { ...s.running }
    for (const id of fresh) delete running[id]
    return { running }
  })
}

let rhythmLoad: Promise<Rhythm | null> | null = null

/** Her rhythm (and, with it, which conversation is the vigía's). */
export function loadRhythm(): Promise<Rhythm | null> {
  rhythmLoad ??= api()
    .get(ENDPOINTS.rhythm)
    .then((raw) => {
      const r = readRhythm(raw)
      learnBackground(r)
      return r
    })
    .catch(() => null)
    .finally(() => {
      rhythmLoad = null
    })
  return rhythmLoad
}

// ── Asks in the store ────────────────────────────────────────────────────────────────────────────────────

/** How long a question that stopped waiting stays known here: long enough for its card to fold into its line. */
const KEEP_MS = 60_000

function prune(list: Ask[]): Ask[] {
  const now = Date.now()
  return list.filter((a) => {
    const at = settledAt(a)
    return !at || now - Date.parse(at) < KEEP_MS
  })
}

// Keep the private contract after its short-lived card has left the store. Late notification replies and GETs
// must still use the remediated IDs. The server never revokes this policy for an existing ask ID.
const privateAsks = new Map<string, Ask>()
let asksLoad = 0
let asksLoaded = false

function mergeAsk(prev: Ask | undefined, next: Ask): Ask {
  const merged = mergeAskRevision(prev, mergeAskRevision(privateAsks.get(next.id), next))
  const result = prev?.here && !pendingNow(merged) ? { ...merged, here: true } : merged
  if (choiceOnly(result) || vaultReviewRequired(result)) privateAsks.set(result.id, result)
  return result
}

function syncDraftPolicy(asks: Ask[]) {
  const blocked = new Set(asksLoaded ? [] : blockedConversations())
  for (const a of asks) if (choiceOnly(a) && a.status !== 'open') {
    if (a.conversationId) blocked.delete(a.conversationId)
    if (a.originConversationId) blocked.delete(a.originConversationId)
  }
  for (const a of asks) if (choiceOnly(a) && a.status === 'open') {
    if (a.conversationId) blocked.add(a.conversationId)
    if (a.originConversationId) blocked.add(a.originConversationId)
  }
  setBlockedConversations(blocked)
  // A legacy outbox can contain text entered before the private policy arrived.
  writeOutbox(readOutbox())
}

export function upsertAsk(next: Ask) {
  setState((s: State) => {
    const prev = s.asks.find((a) => a.id === next.id)
    const merged = mergeAsk(prev, next)
    const asks = prune([merged, ...s.asks.filter((a) => a.id !== next.id)])
    syncDraftPolicy(asks)
    return { asks }
  })
}

const loadedListeners = new Set<() => void>()
/** Something to do each time the open questions were read from the Mac and applied (the iPhone registers their buttons). */
export function onAsksLoaded(fn: () => void) {
  loadedListeners.add(fn)
}

export async function loadAsks() {
  const generation = ++asksLoad
  const before = new Map(getState().asks.map((a) => [a.id, a]))
  try {
    const list = await api().get<unknown[]>(ENDPOINTS.asks)
    if (generation !== asksLoad) return
    asksLoaded = true
    const open = (Array.isArray(list) ? list : []).map(readAsk).filter((a): a is Ask => !!a)
    setState((s: State) => {
      const asks = prune([
        ...open.map((o) => mergeAsk(s.asks.find((a) => a.id === o.id), o)),
        ...s.asks.filter((a) => !open.some((o) => o.id === a.id) && (a.status !== 'open' || a !== before.get(a.id))),
      ])
      syncDraftPolicy(asks)
      return { asks }
    })
    for (const fn of loadedListeners) fn()
  } catch {
    // An older server has no questions: nothing to show.
  }
}

let rhythmSoon: number | undefined

/** The bus: questions, checks and the rhythm follow the server live. Called by store.ts for every event. */
export function onAskEvent(e: any) {
  switch (e.type) {
    case 'ready':
      void loadAsks().then(flushOutbox)
      void loadRhythm()
      bump('check')
      bump('rhythm')
      return
    case 'ask.created':
    case 'ask.updated': {
      const a = readAsk(e.ask)
      if (a) upsertAsk(a)
      bump('ask')
      return
    }
    case 'check.updated':
      bump('check')
      return
    case 'rhythm.updated':
      void loadRhythm()
      bump('rhythm')
      return
    case 'conversation.updated':
      // The vigía's conversation is made on its first pass: learn its id as soon as it exists.
      if (e.conversation?.kind === 'task' && !isBackground(e.conversation.id)) {
        clearTimeout(rhythmSoon)
        rhythmSoon = window.setTimeout(() => void loadRhythm(), 150)
      }
      return
  }
}

// ── Answering ────────────────────────────────────────────────────────────────────────────────────────────

class ChoiceRejected extends Error {
  constructor(message = tx('choiceCard.respondeConBotones')) { super(message) }
}

/**
 * Her own words read as a password or a code, by the readings the Mac makes of them, so they did not go: they stay in
 * the card's field. `asWritten`: «Enviar tal cual» can send them as she wrote them; not what is private by its shape
 * alone (shared/as-written.ts), nor on a card that asks for a password, which takes no typed text either way.
 */
export class LooksSecret extends ChoiceRejected {
  readonly asWritten: boolean
  constructor(asWritten: boolean) {
    super(tx(asWritten ? 'choiceCard.pareceUnaClave' : 'choiceCard.esPrivado'))
    this.asWritten = asWritten
  }
}

/** Whether her words read as a secret here; sent as she wrote them, only what is private by its shape does. */
function secretWords(c: { text: string; plain?: true }, ask: Ask | undefined): boolean {
  if (c.plain) return privateAsWritten(c.text)
  return isVaultSecretText(c.text) || (!!ask && hasCredentialSubject(ask) && secretShapedReply(c.text, ask))
}

export class VaultReviewRequired extends Error {
  constructor(message = tx('choiceCard.vaultReviewAgain')) { super(message) }
}

/** Navigation never supplies consent: the full card must be seen and pressed separately. */
export async function openAskReview(id: string) {
  let ask = currentAsk(id)
  if (hasClient()) {
    try {
      const fresh = readAsk(await api().get(ENDPOINTS.ask(id)))
      if (fresh) { upsertAsk(fresh); ask = currentAsk(id) }
    } catch { /* An already loaded review remains readable while offline. */ }
  }
  // Loaded here, not imported at the top: notifications.ts imports this module (no separate chunk is meant).
  const { openTarget } = await import('./notifications')
  openTarget(ask?.agentId && ask.conversationId ? { kind: 'conversation', agentId: ask.agentId, conversationId: ask.conversationId } : { kind: 'today' })
}

function currentAsk(id: string) { return getState().asks.find((a) => a.id === id) ?? privateAsks.get(id) }

/**
 * After «Crear»: she lands in the new agent's chat, on its first message. The agent is read first if its news has not
 * reached this device yet, so the chat opens on it and not on Faro.
 */
export async function openCreatedAgent(fresh: Ask | undefined) {
  const g = fresh?.agentSuggestion
  if (!g?.agentId) return
  if (!getState().agents.some((a) => a.id === g.agentId)) {
    try {
      const agents = await api().get<State['agents']>('/api/agents')
      if (Array.isArray(agents)) setState(() => ({ agents: [...agents].sort((a, b) => (a.role === 'main' ? -1 : b.role === 'main' ? 1 : 0)) }))
    } catch {
      // Offline for a moment: its chat opens with whatever the store has.
    }
  }
  const { openTarget } = await import('./notifications')
  openTarget({ kind: 'conversation', agentId: g.agentId, ...(g.conversationId ? { conversationId: g.conversationId } : {}) })
}

function checkedChoice(id: string, raw: unknown): Choice {
  const c = readChoice(raw)
  const ask = currentAsk(id)
  if (!c || (ask && !choiceAllowed(ask, c))) throw new ChoiceRejected()
  if ('text' in c && secretWords(c, ask)) throw new LooksSecret(!privateAsWritten(c.text) && !(ask && credentialSolicitation(ask)))
  return c
}

/**
 * Answers a question. The local copy stops waiting at once (the card keeps its own moment); a refused answer
 * puts it back and throws. 409 = no longer open (answered on the other device): the server's copy wins.
 * Answering never needs Face ID (docs/proactividad-v2.md: no route of it does).
 * `renderedSuggestion`: the seal of the proposed agent the card showed, captured before any await. «Crear» sends it,
 * never one read later, so her yes is for the agent she saw. Returns the question as the server left it.
 */
export async function answerAsk(id: string, c: Choice, renderedToken?: string, renderedSuggestion?: string): Promise<Ask | undefined> {
  const rendered = currentAsk(id)
  if ((vaultReviewRequired(rendered) || ('option' in c && isVaultOption(c.option))) && (!rendered || !reviewedVaultChoice(rendered, c, renderedToken))) throw new VaultReviewRequired()
  const renderedContract = rendered ? askContract(rendered) : undefined
  c = checkedChoice(id, c)
  // Notifications and slides can outlive their options. Resolve the canonical contract before any optimistic
  // answer or POST, including when no copy of the question is loaded on this device.
  const canonical = readAsk(await api().get(ENDPOINTS.ask(id)))
  if (!canonical) throw new ChoiceRejected()
  upsertAsk(canonical)
  const before = currentAsk(id)!
  const vault = vaultReviewRequired(canonical) || vaultReviewRequired(before)
  // Never substitute a token obtained by this GET for the one captured by the card before the await.
  if (vault && (!reviewedVaultChoice(canonical, c, renderedToken) || !reviewedVaultChoice(before, c, renderedToken) || renderedContract !== askContract(canonical) || renderedContract !== askContract(before))) throw new VaultReviewRequired()
  c = checkedChoice(id, c)
  if (!choiceAllowed(before, c)) throw new ChoiceRejected()
  const now = new Date().toISOString()
  let optimistic: Ask | undefined
  // The private conversation remains blocked until the server confirms the button. No transient unblocking.
  if (!choiceOnly(before) && !vault) {
    const o = 'option' in c ? before.options.find((x) => x.id === c.option) : undefined
    optimistic = 'later' in c ? { ...before, later: true, here: true }
      : { ...before, status: 'answered', here: true, answer: 'option' in c
        ? { option: c.option, label: o?.label ?? '', text: null, at: now }
        : { option: null, label: c.text.slice(0, 80), text: c.text, at: now } }
    setState((s) => ({ asks: s.asks.map((a) => a.id === id ? optimistic! : a) }))
  }
  try {
    // Applying what Faro proposes for an account of the Cofre changes where its secret may be used, or deletes it: from
    // the iPhone she signs it (api/client.ts `signed`). Declining, and every other answer, is a plain request.
    const applies = vault && 'option' in c && vaultApplies(c.option)
    const r = 'later' in c
      ? await api().post(ENDPOINTS.later(id), {})
      : applies
        ? await api().signed('POST', ENDPOINTS.answer(id), { ...c, vaultEditToken: renderedToken }, tx('ajustes.motivoCofre'))
        : await api().post(ENDPOINTS.answer(id), vault ? { ...c, vaultEditToken: renderedToken } : 'option' in c && c.option === 'agent-create' && renderedSuggestion ? { ...c, suggestionToken: renderedSuggestion } : c)
    const fresh = readAsk(r)
    if (vault && (!fresh || fresh.status !== 'answered' || fresh.answer?.option !== ('option' in c ? c.option : undefined) || fresh.vaultEdit?.token !== renderedToken)) throw new VaultReviewRequired(tx('choiceCard.vaultUnconfirmed'))
    if (fresh) upsertAsk({ ...fresh, here: true })
    if (vault) {
      const settled = currentAsk(id)
      if (settled?.status !== 'answered' || settled.answer?.option !== ('option' in c ? c.option : undefined) || settled.vaultEdit?.token !== renderedToken) throw new VaultReviewRequired(tx('choiceCard.vaultUnconfirmed'))
    }
    return fresh ?? undefined
  } catch (e) {
    // Roll back only our own optimistic object. A newer policy/event wins over a delayed failure.
    if (optimistic) setState((s) => ({ asks: s.asks.map((a) => a === optimistic ? before : a) }))
    if (e instanceof ApiError && (e.status === 404 || e.status === 409 || e.status === 410)) {
      void loadAsks()
      throw e
    }
    throw e
  }
}

// ── Answers that could not travel yet (a notification button pressed with the Mac out of reach) ─────────────

const OUTBOX_KEY = 'faro.asks.outbox'
type Pending = { id: string; c: Choice; at: number }

function readOutbox(): Pending[] {
  try {
    const v = JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter(queueable) : []
  } catch {
    return []
  }
}
function writeOutbox(list: Pending[]) {
  list = list.filter(queueable)
  try {
    if (list.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(list.slice(-20)))
    else localStorage.removeItem(OUTBOX_KEY)
  } catch {}
}

function queueable(p: Pending): boolean {
  if (!p || typeof p.id !== 'string' || !Number.isFinite(p.at) || Date.now() - p.at > 24 * 3_600_000) return false
  const c = readChoice(p.c)
  // Text is never persisted by notification delivery, including unknown or legacy question contexts.
  if (!c || 'text' in c || ('option' in c && isVaultOption(c.option))) return false
  const ask = currentAsk(p.id)
  return !ask || (!vaultReviewRequired(ask) && choiceAllowed(ask, c))
}

/** From a notification: answer now if the server is reachable, else keep it and send it when it is. */
export async function answerSoon(id: string, c: Choice): Promise<'sent' | 'queued' | 'gone' | 'review'> {
  if (vaultReviewRequired(currentAsk(id)) || ('option' in c && isVaultOption(c.option))) { writeOutbox(readOutbox()); return 'review' }
  try { c = checkedChoice(id, c) } catch { writeOutbox(readOutbox()); return 'gone' }
  if (hasClient()) {
    try {
      await answerAsk(id, c)
      return 'sent'
    } catch (e) {
      if (e instanceof VaultReviewRequired) return 'review'
      if (e instanceof ChoiceRejected || (e instanceof ApiError && e.status < 500)) return 'gone'
    }
  }
  const pending = { id, c, at: Date.now() }
  if (!queueable(pending)) { writeOutbox(readOutbox()); return 'gone' }
  writeOutbox([...readOutbox().filter((p) => p.id !== id), pending])
  return 'queued'
}

let flushing = false
export async function flushOutbox() {
  if (flushing) return
  const list = readOutbox()
  writeOutbox(list)
  if (!list.length || !hasClient()) return
  flushing = true
  writeOutbox([])
  try {
  for (const p of list) {
    if (Date.now() - p.at > 24 * 3_600_000) continue
    try {
      await answerAsk(p.id, p.c)
    } catch (e) {
      if (!(e instanceof ChoiceRejected) && !(e instanceof VaultReviewRequired) && !(e instanceof ApiError && e.status < 500)) writeOutbox([...readOutbox(), p])
    }
  }
  } finally { flushing = false }
}

// ── Text that may leave the app ──────────────────────────────────────────────────────────────────────────

/**
 * For the lock screen and Notification Center: no links, no sites (a bare «banco-seguro.example» is one), no
 * addresses, no codes or phone numbers (runs of 4+ digits), one line, clipped. A question can quote an email or a
 * page; those words never leave the app as they are.
 */
export function lockSafe(text: string | null | undefined, max = 140): string {
  const t = (text ?? '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '…')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '…')
    .replace(/(?<![\p{L}\p{N}@])(?:[\p{L}\p{N}-]+\.)+(?:xn--[a-z0-9-]+|\p{L}{2,24})(?![\p{L}\p{N}])(?:[/?#]\S*)?/giu, '…')
    .replace(/\b(?:[A-Z0-9]{2,}-)*\d[\d\s-]{2,}\d\b/g, (m) => (m.replace(/\D/g, '').length >= 4 ? '…' : m))
    .replace(/[`*_#>[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(…\s*)+/g, '… ')
    .trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
