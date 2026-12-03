import { liveViewScope } from '../../../shared/live-view'
import { useRef, useSyncExternalStore } from 'react'
import type { FaroClient } from './client'
import { haptic, platform } from './platform'
import { chatOnScreen, handleNoticeEvent } from './notifications'
import { isBackground, onAskEvent, type Ask } from './asks'
import { resumeDrafts } from './drafts-resume'
import { clearAllDrafts, forgetConversationDrafts, releaseUnsent } from './drafts.ts'
import { applyControl, controlFrom, type ControlEntry } from './browser-control'
import { applyCodeWait, codesFrom, type CodeWait } from './codes.ts'
import { parseHandoffs } from './handoffs.ts'
import { OVERLAID, overlayLive, readProgress, settleRunning } from './state-overlay.ts'
import { rafCoalesce } from './motion'
import { acceptLocal, insertBySeq, isLocal, localFor, mergeLoaded, overPage, PAGE, reachAfterLoad, readAgain, reloadBefore, reloadQuery, withArrivals, withChange, withEarlier, type Reach } from './messages-merge'
import { t as tx } from '../i18n/index.ts'
import { plainDetails } from '../components/approval-model.ts'
import { providerKeyIn, textBesideKeys } from '../../../shared/provider-key.ts'
import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'
import { liveCursor, type LiveCursor } from '../../../shared/live-cursor'
import { livePopup, type LivePopup } from '../../../shared/live-popup'
import { KEEPS_PICTURE, STREAM_STATES, type BrowserStream } from './live-preview'
import type { CollaborationPermission, CollaborationStatus } from '../../../shared/collaboration'
import type { ActiveHandoff } from '../../../shared/handoffs.ts'
import type { TaskProgress } from '../../../shared/task-progress.ts'
import type { SourceSection, StoredRef } from '../../../shared/articles.ts'
import type { Pointed } from '../components/chat/refs.ts'

export type { ActiveHandoff, TaskProgress }

function readProgressMap(raw: unknown): Record<string, TaskProgress> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, TaskProgress> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isBackground(k)) continue
    const parsed = readProgress(v)
    if (parsed) out[k] = parsed
  }
  return out
}

export interface Agent {
  id: string
  name: string
  role: 'main' | 'specialist'
  glyph: string
  color: string
  tagline: string
  persona: string
  provider: string
  model: string
  reasoning: 'auto' | import('../../../shared/model-policy').ModelEffort
  tools: string[]
  notes: string
  /** What it reads of what the person shares with all her agents: all, only her profile, or nothing. */
  memoryAccess?: 'shared' | 'profile' | 'own'
  /** Sensitive topics (salud, dinero…) she lets it know; none by default. */
  sensitiveOk?: string[]
}

export interface Usage {
  input: number
  output: number
  cachedInput: number
  costUsd?: number
}

export interface Message {
  /** Section addresses and headings verified by the base on this search receipt. */
  sourceComments?: import('../../../shared/reddit-comment.ts').RedditCommentCitation[]
  sourceSections?: SourceSection[]
  /** Optional server-observed result; old messages/clients may omit it. */
  outcome?: import('../../../shared/tool-outcome.ts').ToolOutcome
  id: string
  seq: number
  conversationId: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  reasoning: string
  toolCalls?: { id: string; name: string; arguments: string }[]
  toolCallId?: string
  toolName?: string
  images?: { id: string; mime: string }[]
  /** Documents she attached (their chips: name, size, kind); the text the Mac read out of them is never sent here. */
  files?: { id: string; name: string; size: number; kind: string }[]
  /** Hers: what she pointed to with it (cards, words of a page or of an answer), as the Mac resolved it; her chips. */
  refs?: StoredRef[]
  /** A chart board or slide deck a tool showed (drawn by components/visual). */
  visual?: unknown
  usage?: Usage
  source: string
  hidden: boolean
  provider?: string
  model?: string
  createdAt: string
  /** Hers, written while the agent worked: stored, and waiting for the agent to take it in. */
  queued?: boolean
  delivery?: 'queue'
  steering?: 'available' | 'requested' | 'incorporated' | 'too_late'
  /** Hers, taken in later than written: where the agent read it (a seq), and where the chat shows it. */
  readAfter?: number
  /** A permission's mark (hidden): how she decided. */
  decision?: 'approved' | 'declined' | 'expired'
  /** Hers, sent from this screen and not stored yet (an optimistic bubble, id `local:…`). */
  pending?: boolean
  /** Hers, and it did not reach the Mac. */
  failed?: boolean
  /**
   * Hers, and the Mac refused these words (422: a question here takes only its buttons; or, sent as she wrote them, a
   * Mac that still read them as a password): never offered again.
   */
  refused?: boolean
  /** Hers, sent as she wrote it («Enviar tal cual») after its private form opened: a retry of its bubble goes the same way. */
  plain?: boolean
  /** How this optimistic send entered the tree. A manual retry must replay that route. */
  retryRoute?: BranchSendOptions
  /** Hers, and the Mac did not take a document it carried, or something it pointed to: its sentence saying why. */
  fileRefusal?: string
  /** Hers: a verification code she gave in the chat (shown masked), and the page or app it went to. */
  codePlace?: string
  /** Hers, accepted by the Mac under this id (its stored copy has not reached this screen yet). */
  storedId?: string
  /**
   * Hers: the key it was sent with, the same on every try of it (her bubble's and, once stored, the message's). A try
   * whose answer was lost is found by it: the Mac never takes it twice, and the stored copy takes the bubble's place.
   */
  requestId?: string
}

export interface Approval {
  id: string
  agentId: string
  conversationId: string | null
  tool: string
  category: string
  tier: 0 | 1 | 2 | 3
  title: string
  details: Record<string, string>
  action: { amountCents?: number; currency?: string; merchant?: string; domain?: string; app?: string; collaboration?: CollaborationPermission }
  actionHash: string
  tainted: boolean
  status: string
  expiresAt: string
  createdAt: string
  /** The delegated task that asked, if any. */
  taskId?: string | null
  /** What «Siempre» / «Hoy» would really do (the server's gate says it); not offered when meaningless or unsafe. */
  always?: { offered: boolean; why?: string; scope?: string; caveat?: string }
  /** She asked to forget something after it was asked, and what it will do still carries it (the card says so). */
  carriesForgotten?: boolean
}

export interface Provider {
  id: string
  label: string
  description: string
  cacheStrategy: string
  /** 'oauth': signing in (ChatGPT) — the sheet shows components/ChatGPTSignIn instead of a key field. */
  auth: 'api-key' | 'oauth' | 'none'
  keyUrl?: string
  experimental: boolean
  enabled: boolean
  configured: boolean
  baseUrl: string
  defaultBaseUrl: string
}

export interface Draft {
  messageId?: string
  text: string
  reasoning: string
  tools: string[]
  note?: string
  /** How many times the model was asked again in a row (the line says «Reconectando…», then «tarda»). */
  retries?: number
  /** When the last thing happened in it (a word, a step): «Todavía pensando» counts from here. */
  at?: number
}

export interface Toast {
  id: number
  title: string
  body?: string
  tone?: 'info' | 'error' | 'success' | 'memory'
  /** For «Aprendí algo de ti»: the reflection it speaks of (its bubble says what was learned: ui/Learned.tsx). */
  learned?: string[]
}

export interface State {
  conn: 'connecting' | 'online' | 'offline'
  /** Advances at the connection source, even when React batches multiple transitions into one render. */
  connectionEpoch: number
  /** Advances whenever the underlying FaroClient instance is replaced or detached (blobs & subscriptions must re-bind). */
  clientEpoch: number
  ready: boolean
  me: any
  agents: Agent[]
  providers: Provider[]
  approvals: Approval[]
  collaborations: CollaborationStatus[]
  /** Questions with options (`ask_person`): the open ones, and for a minute the ones just closed (api/asks.ts). */
  asks: Ask[]
  running: Record<string, string>
  /** When each run began (ms; the server's `startedAt`): every clock on screen counts from here (CH-A5). */
  runStarts: Record<string, number>
  /** Persistent structured progress per conversation (C3: `/api/state`, `task.progress`, `run.started`, `run.finished`, `ready`). */
  taskProgress: Record<string, TaskProgress>
  /**
   * Her messages sent from this screen (by id, local or stored): when, and whether the agent was at work then.
   * And when the agent took in one that waited (`read`).
   */
  sent: Record<string, { at: number; midTurn: boolean; read?: number; key?: string }>
  messages: Record<string, Message[]>
  /** How far back each conversation on screen goes: whether there is more before, and where she went back to. */
  reach: Record<string, Reach>
  drafts: Record<string, Draft>
  errors: Record<string, string>
  browser: { connected: boolean }
  /** Live frames of an agent's window; `w` × `h` its page size, `edit` where its text fields are (fractions). */
  browserStreams: Record<string, BrowserStream>
  frames: Record<string, { viewId?: string; viewportId?: string; controlId?: string; frameId?: string; imageW?: number; imageH?: number; received?: number; data: string; mime: string; url: string; title: string; w?: number; h?: number; edit?: number[][]; cursor?: LiveCursor; popup?: LivePopup }>
  /**
   * Who drives an agent's browser window (by conversation): absent while the agent does. The server's picture
   * (api/browser-control.ts): replaced from /api/state on every connect, kept current by `browser.control`.
   */
  control: Record<string, ControlEntry>
  /** The conversation she holds the Mac in (she took an app from its live picture), as the server says; none: null. */
  macHeld: string | null
  guestDesktop: boolean
  /** Unified active Browser & Mac holds (C2: `/api/state`, `/api/handoffs`, `handoffs.updated`). */
  handoffs: ActiveHandoff[]
  /** A page or an app waiting for a verification code, by conversation (api/codes.ts): the box for it, never a code. */
  codes: Record<string, CodeWait>
  /** What has the focus on a window she drives from a live view: a text field (and its kind) or not. */
  focus: Record<string, { editable: boolean; kind?: string; at: number }>
  /** A notice or card asked to open this conversation's live view, in control mode (consumed by the chat). */
  liveRequest: { conversationId: string; at: number } | null
  network: any
  settings: any
  memoryStats: any
  unread: number
  toolGroups: string[]
  categories: string[]
  /** Bumped when a collection changes on the server; views refetch when their key changes. */
  versions: Record<string, number>
  toasts: Toast[]
  /** True on iPhone briefly after socket `ready` until HTTP `/api/state` + open chat sync confirm send readiness. */
  syncing: boolean
}

const initial: State = {
  conn: 'connecting',
  connectionEpoch: 0,
  clientEpoch: 0,
  ready: false,
  syncing: false,
  me: null,
  agents: [],
  providers: [],
  approvals: [],
  collaborations: [],
  asks: [],
  running: {},
  runStarts: {},
  taskProgress: {},
  sent: {},
  messages: {},
  reach: {},
  drafts: {},
  errors: {},
  browser: { connected: false },
  frames: {},
  browserStreams: {},
  control: {},
  macHeld: null,
  guestDesktop: false,
  handoffs: [],
  codes: {},
  focus: {},
  liveRequest: null,
  network: null,
  settings: {},
  memoryStats: {},
  unread: 0,
  toolGroups: [],
  categories: [],
  versions: {},
  toasts: [],
}

let state = initial
const subs = new Set<() => void>()
let client: FaroClient | null = null
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pendingFrames.clear()
    commitFrames.cancel()
    setState({ frames: {}, browserStreams: {}, focus: {} })
  }
})

export function getState() {
  return state
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch
  if (p.messages && p.messages !== state.messages) {
    for (const [id, before] of Object.entries(state.messages)) {
      const after = p.messages[id]
      if (after === before) continue
      const kept = new Set(after?.map((m) => m.id))
      for (const m of before) {
        if (!isLocal(m) || kept.has(m.id)) continue
        unsent.delete(m.id)
        // Its stored copy took its place: the Mac had it after all (only the answer to it was lost). The words kept in
        // the field for another try (api/drafts.ts keepUnsent) go too: offered again, they would reach Faro twice.
        if (m.requestId && after?.some((x) => !isLocal(x) && x.requestId === m.requestId)) releaseUnsent(id, m.content, m.requestId)
      }
    }
  }
  const connectionEpoch = state.connectionEpoch + (p.conn !== undefined && p.conn !== state.conn ? 1 : 0)
  state = { ...state, ...p, connectionEpoch }
  for (const s of subs) s()
}

function shallowEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) => Object.is(a[k], b[k]))
}

const subscribe = (cb: () => void) => {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

/** Selectors may build new arrays/objects; results are kept stable while shallowly equal. */
export function useStore<T>(selector: (s: State) => T): T {
  const last = useRef<{ value: T } | null>(null)
  const get = () => {
    const value = selector(state)
    if (last.current && shallowEqual(last.current.value, value)) return last.current.value
    last.current = { value }
    return value
  }
  return useSyncExternalStore(subscribe, get)
}

export function api(): FaroClient {
  if (!client) throw new Error(tx('store.sinConexion'))
  return client
}

export function bump(key: string) {
  setState((s) => ({ versions: { ...s.versions, [key]: (s.versions[key] ?? 0) + 1 } }))
}

let toastId = 0
/** Each note's time left: paused while the pointer rests on them (holdToasts), resumed when it leaves. */
const toastTimers = new Map<number, { timer: number; due: number; left: number }>()
let toastsHeld = false

function armToast(id: number, ms: number) {
  const due = Date.now() + ms
  const timer = toastsHeld ? 0 : window.setTimeout(() => dismissToast(id), ms)
  toastTimers.set(id, { timer, due, left: ms })
}

export function toast(title: string, body?: string, tone: Toast['tone'] = 'info', learned?: string[]) {
  const t: Toast = { id: ++toastId, title, body, tone, ...(learned?.length ? { learned } : {}) }
  setState((s) => ({ toasts: [...s.toasts.slice(-3), t] }))
  // Notices.tsx drives the animated exit at 7s / 4.5s; keep a fallback timer here if Notices is not mounted.
  armToast(t.id, tone === 'error' ? 9500 : 6500)
}

/** A note goes now (its time ran out, or she swiped it away). */
export function dismissToast(id: number) {
  const t = toastTimers.get(id)
  if (t) clearTimeout(t.timer)
  toastTimers.delete(id)
  setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }))
}

/** The pointer is on the notes (the Mac): they wait; when it leaves, each gets at least 1.5 s more. */
export function holdToasts(on: boolean) {
  if (on === toastsHeld) return
  toastsHeld = on
  const now = Date.now()
  for (const [id, t] of toastTimers) {
    if (on) {
      clearTimeout(t.timer)
      toastTimers.set(id, { timer: 0, due: t.due, left: Math.max(0, t.due - now) })
    } else armToast(id, Math.max(1500, t.left))
  }
}

/** An approval as the cards can safely read it: its details are all text (see plainDetails). */
export const plain = (a: Approval): Approval => (a ? { ...a, details: plainDetails(a.details) } : a)

/** Tracks post-reconnect HTTP hydration on mobile so «Faro conectándose…» lifts once chat & HTTP pipe are ready. */
let syncStatePending = false
let syncEpoch = -1
let syncChat: string | null = null

function startMobileSync() {
  if (platform !== 'mobile' || !state.ready) return
  const activeChat = chatOnScreen()
  syncEpoch = state.connectionEpoch
  syncChat = activeChat && activeChat in state.messages ? activeChat : null
  syncStatePending = true
  setState({ syncing: true })
}

function noteSyncDone(epoch: number, chat?: string) {
  if (epoch !== syncEpoch || epoch !== state.connectionEpoch) return
  if (chat === undefined) syncStatePending = false
  else if (chat === syncChat) syncChat = null
  if (!syncStatePending && !syncChat && state.syncing) setState({ syncing: false })
}
const inFlight = new Set<unknown[]>()

export async function refreshState() {
  if (!hasClient()) return
  const epoch = state.connectionEpoch
  const cEpoch = state.clientEpoch
  const journal: unknown[] = []
  inFlight.add(journal)
  let s
  try {
    s = await api().get('/api/state')
  } finally {
    inFlight.delete(journal)
  }
  if (!hasClient() || state.clientEpoch !== cEpoch || state.connectionEpoch !== epoch) return
  const approvals = (Array.isArray(s.approvals) ? s.approvals : []).map(plain)
  // The vigía's passes run out of sight (api/asks.ts): they are never «trabajando».
  const running: Record<string, string> = Object.fromEntries((s.running as string[]).filter((c) => !isBackground(c)).map((c) => [c, s.runningAgents?.[c] ?? '']))
  const handoffs = parseHandoffs(s.handoffs)
  const freshProgress = readProgressMap(s.taskProgress)
  const keptProgress: Record<string, TaskProgress> = {}
  for (const [cid, p] of Object.entries(state.taskProgress)) {
    if (cid in freshProgress) continue
    // A run that finished while offline is no longer in `running` or `s.taskProgress`: never keep it stuck as 'running'.
    if (p.status === 'running' && !(cid in running)) continue
    keptProgress[cid] = p
  }
  const taskProgress = { ...keptProgress, ...freshProgress }
  const macHeldBase = typeof s.computer?.held === 'string' ? s.computer.held : null
  const codesBase = codesFrom(s.codes)
  // Who holds each agent's window, as the server says now: a handback this app missed while away is gone.
  const over = overlayLive({ approvals, running, control: controlFrom(s.browser?.control), macHeld: macHeldBase, codes: codesBase, handoffs, taskProgress }, journal, plain, isBackground)
  setState({
    ready: true,
    me: s.me,
    agents: s.agents,
    providers: s.providers,
    approvals: over.approvals,
    collaborations: s.collaborations ?? [],
    running: over.running,
    runStarts: startsOf(over.running, s.runStarts, state.runStarts),
    taskProgress: readProgressMap(over.taskProgress ?? taskProgress),
    browser: { connected: !!s.browser?.connected },
    control: over.control,
    macHeld: over.macHeld !== undefined ? over.macHeld : macHeldBase,
    guestDesktop: s.computer?.guestDesktop === true,
    handoffs: parseHandoffs(over.handoffs ?? handoffs),
    codes: over.codes ?? codesBase,
    network: s.network,
    settings: s.settings,
    memoryStats: s.memory,
    unread: s.unread,
    toolGroups: s.toolGroups,
    categories: s.categories,
  })
  noteSyncDone(epoch)
}

/**
 * When each run on screen began (ms): the Mac's word for it (`said`: one may have begun during a gap, or before this
 * screen opened), or what this screen saw (its run.started); the later of the two, as a conversation's runs come one
 * after another. A run with neither has no clock.
 */
function startsOf(running: Record<string, string>, said: unknown, seen: Record<string, number>): Record<string, number> {
  const told = said && typeof said === 'object' ? (said as Record<string, unknown>) : {}
  const out: Record<string, number> = {}
  for (const c of Object.keys(running)) {
    const at = Math.max(Date.parse(String(told[c] ?? '')) || 0, seen[c] ?? 0)
    if (at) out[c] = at
  }
  return out
}

/**
 * Who works now, as `ready` says on a new connection: it replaces what this screen held from before the gap (a run that
 * ended meanwhile does not stay «trabajando» until the snapshot is read, or for good where it cannot be), with whose
 * each run is and when it began. A run's line that ended meanwhile goes too, as refreshState does with the snapshot.
 */
function runsAtReady(s: State, e: { running: unknown[]; runningAgents?: unknown; runStarts?: unknown }, progress: Record<string, TaskProgress>): Partial<State> {
  const agents = e.runningAgents && typeof e.runningAgents === 'object' ? (e.runningAgents as Record<string, unknown>) : {}
  const running: Record<string, string> = {}
  for (const c of e.running) {
    if (typeof c !== 'string' || isBackground(c)) continue
    running[c] = typeof agents[c] === 'string' ? (agents[c] as string) : (s.running[c] ?? '')
  }
  const kept: Record<string, TaskProgress> = {}
  for (const [c, p] of Object.entries(s.taskProgress)) if (p.status !== 'running' || c in running) kept[c] = p
  return { running, runStarts: startsOf(running, e.runStarts, s.runStarts), taskProgress: { ...kept, ...progress } }
}

/**
 * Hydrates the progress stored with a conversation when it is opened or read again. What the events said is newer than
 * that copy: its answer can leave the Mac before a `task.progress` and arrive after it (the line would go back), or
 * after a new run cleared the line (it would come back with the last run's steps). While the run goes on, the events
 * are its progress; otherwise the copy goes in only if it says it is newer, and a copy that carries no time never is.
 */
export function setTaskProgress(conversationId: string, progress: TaskProgress | undefined) {
  const parsed = readProgress(progress)
  if (!parsed || conversationId in state.running) return
  const live = state.taskProgress[conversationId]
  if (live && !(Date.parse(String(progress?.updatedAt)) > Date.parse(live.updatedAt))) return
  setState({ taskProgress: { ...state.taskProgress, [conversationId]: parsed } })
}

/** Applies the server's latest active handoffs list (e.g. right after a direct return/release response). */
export function setHandoffs(list: unknown) {
  setState({ handoffs: parseHandoffs(list) })
}

/**
 * Conversations being read (a first load, or a reload), and what reached this screen for them meanwhile: the latest
 * version of each message (`got`), those a change reached (`changed`) and those taken back (`gone`). With no list yet,
 * a `message.created` that overtook the first page (a run at work, a large page over the tailnet) had nowhere to land
 * and was lost until the next reconnect: the answer vanished at `run.finished`, and a step without its result read
 * «sin terminar». And a change that overtook a reload, for a message the screen did not hold yet (one written during a
 * gap, taken in by Faro just after the page was read), was lost too: the page's older copy stayed («En espera»), and
 * one taken back came back.
 */
const arriving = new Map<string, { loads: number; got: Map<string, Message>; gone: Set<string>; changed: Set<string> }>()

/**
 * Conversations a reconnect did not read again (api/messages-merge.ts `readAgain`): what they hold may be missing
 * what happened during the gap, so the next one to show them reads them first (views/Faro.tsx reads one on every
 * opening; the ⌥Space panel asks `needsLoad`).
 */
const stale = new Set<string>()

/** This conversation has to be read before it is shown: never loaded here, or left out by a reconnect. */
export const needsLoad = (conversationId: string) => !state.messages[conversationId] || stale.has(conversationId)

/** A reconnect left this conversation unread: what this screen holds of it is from before the gap (components/chat/trunk.ts). */
export const leftBehind = (conversationId: string) => stale.has(conversationId)

export async function loadMessages(conversationId: string) {
  if (!hasClient()) return
  const epoch = state.connectionEpoch
  const cEpoch = state.clientEpoch
  // `marks=1`: where a turn went on after a permission, an answer or a «Rehacer» (hidden, without words).
  // What the screen held when the reload was asked for: what is on it by the time the answer lands and was not then
  // arrived meanwhile (a `message.created` that overtook this answer), and is kept.
  const before = state.messages[conversationId]
  const wait = arriving.get(conversationId) ?? { loads: 0, got: new Map(), gone: new Set(), changed: new Set() }
  wait.loads++
  arriving.set(conversationId, wait)
  try {
    // The last page; or, once she asked for what came earlier, everything from there on (a reload never takes it away).
    const reach = state.reach[conversationId]
    let list: Message[] = await api().get(`/api/conversations/${conversationId}/messages?${reloadQuery(state.reach[conversationId])}&marks=1`)
    if (!hasClient() || state.clientEpoch !== cEpoch || state.connectionEpoch !== epoch) return
    // More than one reload's worth after where she went back to: the pages before, until it is reached.
    for (let page = list, next = reloadBefore(reach, page); next; next = reloadBefore(reach, page)) {
      page = await api().get(`/api/conversations/${conversationId}/messages?${next}&marks=1`)
      list = [...page, ...list]
      if (!hasClient() || state.clientEpoch !== cEpoch || state.connectionEpoch !== epoch) return
    }
    // A deletion event may arrive while the history request is in flight.
    if (arriving.get(conversationId) !== wait || (before && !(conversationId in state.messages))) return
    setState((s) => {
      if (s.clientEpoch !== cEpoch || s.connectionEpoch !== epoch) return {}
      // What arrived while the page was on its way goes in once, with the first load that lands: on a first load, all of
      // it; on a reload, what changed or was taken back (what was created is on the screen's list already).
      const loaded = before ? overPage(list, wait.got, wait.gone, wait.changed) : withArrivals(list, [...wait.got.values()], wait.gone, wait.changed)
      // Another read of it still on its way may have been read before these changes too: they are kept for it, and go
      // with the last one to land (going over a page again is harmless: it is always the latest copy).
      if (wait.loads === 1) {
        wait.got.clear()
        wait.gone.clear()
        wait.changed.clear()
      }
      // Read under the connection it was asked on: nothing of a later gap can be missing from it.
      if (s.connectionEpoch === epoch) stale.delete(conversationId)
      // Reconciled, never replaced (api/messages-merge.ts): hers that did not go, or are still on their way, stay.
      return { messages: { ...s.messages, [conversationId]: mergeLoaded(loaded, s.messages[conversationId], before, s.reach[conversationId]?.from ? Infinity : PAGE) }, reach: { ...s.reach, [conversationId]: reachAfterLoad(s.reach[conversationId], list.length) } }
    })
    noteSyncDone(epoch, conversationId)
  } finally {
    if (--wait.loads === 0 && arriving.get(conversationId) === wait) arriving.delete(conversationId)
  }
}

/** «Mensajes anteriores»: the page before the first message on screen, put before it. */
export async function loadEarlier(conversationId: string) {
  if (!hasClient()) return
  const cEpoch = state.clientEpoch
  const first = state.messages[conversationId]?.find((m) => !isLocal(m))
  if (!first) return
  const earlier: Message[] = await api().get(`/api/conversations/${conversationId}/messages?limit=${PAGE}&marks=1&before=${first.seq}`)
  if (!hasClient() || state.clientEpoch !== cEpoch) return
  setState((s) => {
    if (s.clientEpoch !== cEpoch) return {}
    const now = s.messages[conversationId]
    if (!now) return {}
    const next = withEarlier(earlier, now, s.reach[conversationId])
    return { messages: { ...s.messages, [conversationId]: next.list }, reach: { ...s.reach, [conversationId]: next.reach } }
  })
}

function upsertMessage(m: Message) {
  setState((s) => {
    const list = s.messages[m.conversationId]
    if (list?.some((x) => x.id === m.id)) return {}
    const drafts = { ...s.drafts }
    const d = drafts[m.conversationId]
    if (d && m.role === 'assistant' && (d.messageId === m.id || !d.messageId)) drafts[m.conversationId] = { text: '', reasoning: '', tools: [], at: Date.now() }
    else if (d && m.role === 'tool') drafts[m.conversationId] = { ...d, at: Date.now() }
    if (!list) {
      // Its first page is on its way: kept until it lands (loadMessages). The reply in flight that became this
      // message is still reset, or its words would stay on screen as if being written and go at `run.finished`.
      const wait = arriving.get(m.conversationId)
      if (wait && !wait.got.has(m.id)) wait.got.set(m.id, m)
      return { drafts }
    }
    // Her bubble sent from here becomes the stored one, in place: it never shows twice nor jumps (CH-A2).
    const local = localFor(list, m)
    if (local) {
      const sent = s.sent[local.id]
      return {
        messages: { ...s.messages, [m.conversationId]: list.map((x) => (x === local ? m : x)) },
        drafts,
        ...(sent ? { sent: { ...s.sent, [m.id]: { ...sent, key: local.id } } } : {}),
      }
    }
    return { messages: { ...s.messages, [m.conversationId]: insertBySeq(list, m) }, drafts }
  })
}

/** A stored message changed: hers taken in by the agent, completed with what was recalled, or taken back. */
function replaceMessage(m: Message) {
  // A read of this conversation is on its way: the change goes over its page too when it lands (loadMessages), the
  // page having maybe been read before it. With no list yet, that is the only place it can wait.
  const wait = arriving.get(m.conversationId)
  if (wait) {
    if (m.hidden) {
      wait.got.delete(m.id)
      wait.gone.add(m.id)
    } else {
      wait.got.set(m.id, withChange(wait.got.get(m.id) ?? state.messages[m.conversationId]?.find((x) => x.id === m.id), m))
      wait.gone.delete(m.id)
      wait.changed.add(m.id)
    }
  }
  setState((s) => {
    const list = s.messages[m.conversationId]
    const old = list?.find((x) => x.id === m.id)
    if (!list || !old) return {}
    if (m.hidden) return { messages: { ...s.messages, [m.conversationId]: list.filter((x) => x.id !== m.id) } }
    const read = old.queued && !m.queued
    const sent = s.sent[m.id]
    return {
      messages: { ...s.messages, [m.conversationId]: list.map((x) => (x.id === m.id ? withChange(x, m) : x)) },
      ...(read ? { sent: { ...s.sent, [m.id]: { ...sent, at: sent?.at ?? Date.parse(old.createdAt), midTurn: true, read: Date.now() } } } : {}),
    }
  })
}

let localN = 0

/** A document on its way to the Mac: its bytes (base64), and what its chip shows meanwhile. */
export interface OutgoingFile {
  name: string
  data: string
  size: number
  kind: string
}

/**
 * Sends one of her messages (CH-A2, CH-A1): the bubble is on screen in the same frame, as hers, and becomes the
 * stored one when the server has it. If it does not reach the Mac, it stays with «No se envió · Reintentar» — no
 * toast, nothing put back in the field. False when it failed.
 */
/**
 * A verification code she typed for what waits in this conversation (api/codes.ts), in the box or the chat: straight to
 * that page or app, never to the model; the thread shows her bubble masked. `wait`: the one her screen showed (the Mac
 * refuses a code that names none), so a wait that took its place meanwhile does not get it. Throws the Mac's own sentence when it is not a code, or that
 * wait is no longer there.
 */
const SEND_TIMEOUT_MS = 20_000
/** A slow link's pace (a relayed path on cellular): what her pictures and documents add to that wait. */
const SLOW_LINK_BYTES_PER_S = 25_000
/** The Mac gives a whole request five minutes (server/src/main.ts `requestTimeout`): waiting longer here is no use. */
const SEND_MAX_MS = 300_000

/** How long one try of sending her message may take: 20 s, and what its pictures and documents take on a slow link. */
export function sendLimit(body: Record<string, unknown>): number {
  let bytes = typeof body.text === 'string' ? body.text.length : 0
  for (const part of [body.images, body.files]) {
    if (!Array.isArray(part)) continue
    for (const x of part) if (typeof x?.data === 'string') bytes += x.data.length
  }
  return Math.min(SEND_MAX_MS, SEND_TIMEOUT_MS + Math.ceil((bytes / SLOW_LINK_BYTES_PER_S) * 1000))
}

/** A reconnect can resume the same conversation. Pairing another base ends its pending sends. */
function sendingClient(expected: FaroClient | null): FaroClient {
  if (!expected || client !== expected) throw new Error(tx('store.sinConexion'))
  return expected
}

async function readyToSend(expected: FaroClient | null): Promise<FaroClient> {
  await sendingClient(expected).waitForReady?.(5000)
  return sendingClient(expected)
}

async function postMessageWithRetry(c: FaroClient, path: string, body: Record<string, unknown>): Promise<any> {
  // The same for the retry: a photo that did not fit in 20 s the first time would not fit the second.
  const limit = sendLimit(body)
  const sendOnce = async () => {
    sendingClient(c)
    if (typeof c.request !== 'function') return c.post(path, body)
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : undefined
    const timer = ctl && setTimeout(() => ctl.abort(), limit)
    try {
      return await c.request('POST', path, body, {}, 'json', ctl?.signal)
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    return await sendOnce()
  } catch (e) {
    // Only retry pure transport failures (never HTTP status refusals from the Mac), under the same `requestId`,
    // which `POST /api/conversations/:id/messages` deduplicates atomically so a message is never stored twice.
    const status = (e as { status?: number } | null)?.status
    if (client !== c || typeof status === 'number' || typeof c.waitForReady !== 'function') throw e
    const ready = await c.waitForReady(3500)
    if (!ready) throw e
    return sendOnce()
  }
}

/** Promote the stored message in place. A lost acknowledgement can retry the same resource. */
export async function steerQueuedMessage(conversationId: string, messageId: string): Promise<void> {
  const c = await readyToSend(client)
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/steer`
  const reply = await postMessageWithRetry(c, path, {})
  sendingClient(c)
  const status = reply?.status
  if (status !== 'requested' && status !== 'incorporated' && status !== 'too_late' && status !== 'withdrawn') {
    throw new Error(tx('chat.colaSinConfirmar'))
  }
  const current = state.messages[conversationId]?.find(m => m.id === messageId)
  // A newer event may already have reordered the message, withdrawn it, or finished the task.
  if (current?.queued && status !== 'withdrawn' && (current.steering === 'available' || current.steering === 'requested')) {
    replaceMessage({ ...current, steering: status })
  }
  if (status !== 'requested') void loadMessages(conversationId).catch(() => undefined)
}

export async function sendCode(conversationId: string, code: string, wait: string): Promise<{ id: string; kind: 'field' | 'handoff'; surface: 'browser' | 'mac'; place: string; web: boolean }> {
  const c = await readyToSend(client)
  const result = await sendingClient(c).post(`/api/conversations/${encodeURIComponent(conversationId)}/code`, { code, wait })
  sendingClient(c)
  return result
}

export async function sendMessage(conversationId: string, payload: { text: string; images: { mime: string; data: string; preview?: string }[]; files?: OutgoingFile[]; refs?: Pointed[]; requestId?: string; plain?: boolean }, retryOf?: string): Promise<boolean> {
  const sender = client
  // «Enviar tal cual» (`plain`): words she chose to send as she wrote them after their private form opened. They go as
  // any message does (a bubble, the queue, «Reintentar»), and the Mac does not read them for a password.
  const plain = payload.plain === true || (!!retryOf && !!state.messages[conversationId]?.find((m) => m.id === retryOf)?.plain)
  if (!plain && isVaultSecretText(payload.text)) {
    // No optimistic plaintext bubble, outbox, retry cache or image upload for a credential delivery.
    // On the iPhone it carries her Face ID (api/client.ts `signed`): it is a way into the Cofre. A one-time code is
    // not saved (the server sends it to its private field), and neither is a provider's key written here (the server
    // keeps her words with its mask and opens that provider's form): nothing is signed for them.
    const c = await readyToSend(sender)
    await sendingClient(c).signed('POST', `/api/conversations/${conversationId}/messages`, { text: payload.text, requestId: payload.requestId ?? crypto.randomUUID() }, tx('ajustes.motivoGuardarContrasena'), !isOneTimeCodeText(payload.text) && (!providerKeyIn(payload.text) || isVaultSecretText(textBesideKeys(payload.text))))
    if (client !== c) return false
    // The Mac has saved it by now: a reload that fails must not turn that into «no se guardó» (and a second save).
    void loadMessages(conversationId).catch(() => undefined)
    return true
  }
  const s = state
  const list = s.messages[conversationId] ?? []
  const midTurn = conversationId in s.running
  // One key per bubble, kept for «Reintentar»: if the first try did reach the Mac, the second is that same message.
  const requestId = payload.requestId ?? (retryOf ? list.find((m) => m.id === retryOf)?.requestId : undefined) ?? crypto.randomUUID()
  let localId = retryOf
  if (retryOf) setState((st) => ({ messages: { ...st.messages, [conversationId]: (st.messages[conversationId] ?? []).map((m) => (m.id === retryOf ? { ...m, failed: false, pending: true, requestId, createdAt: new Date().toISOString() } : m)) } }))
  else {
    localId = `local:${Date.now().toString(36)}${++localN}`
    const local: Message = {
      id: localId,
      seq: list[list.length - 1]?.seq ?? 0,
      conversationId,
      role: 'user',
      content: payload.text,
      reasoning: '',
      source: 'local',
      hidden: false,
      createdAt: new Date().toISOString(),
      pending: true,
      requestId,
      ...(plain ? { plain: true } : {}),
      images: payload.images.map((img, i) => ({ id: `local:${i}`, mime: img.mime, preview: img.preview })) as Message['images'],
      ...(payload.files?.length ? { files: payload.files.map((f, i) => ({ id: `local:f${i}`, name: f.name, size: f.size, kind: f.kind })) } : {}),
      // What she pointed to shows on her bubble at once, as this screen knows it; the stored message brings the Mac's.
      ...(payload.refs?.length ? { refs: payload.refs.map((r) => r.shown) } : {}),
    }
    setState((st) => ({ messages: { ...st.messages, [conversationId]: [...(st.messages[conversationId] ?? []), local] }, sent: { ...st.sent, [localId!]: { at: Date.now(), midTurn } } }))
  }
  try {
    const c = await readyToSend(sender)
    const r = await postMessageWithRetry(c, `/api/conversations/${conversationId}/messages`, {
      delivery: 'queue',
      text: payload.text,
      images: payload.images.map(({ mime, data }) => ({ mime, data })),
      ...(plain ? { plain: true } : {}),
      // Only ids and her own selection: the Mac resolves each one from what this conversation keeps (services/refs.ts).
      ...(payload.refs?.length ? { refs: payload.refs.map((r) => r.out) } : {}),
      ...(payload.files?.length ? { files: payload.files.map(({ name, data }) => ({ name, data })) } : {}),
      requestId,
    })
    if (client !== sender) return false
    if (plain && r?.vaultSaved === true) {
      // A Mac that does not know «Enviar tal cual» yet kept them in the Cofre: they did not go as a message (its
      // receipts say where they are, under the same key as before, so nothing is kept twice).
      setState((st) => ({ messages: { ...st.messages, [conversationId]: (st.messages[conversationId] ?? []).map((m) => (m.id === localId ? { ...m, pending: false, failed: true, refused: true } : m)) } }))
      void loadMessages(conversationId).catch(() => undefined)
      return false
    }
    // The Mac names the stored message: from now on only that one can take this bubble's place (never an older
    // message with the same words), also when its `message.created` was missed and a reload brings it.
    const storedId = typeof r?.messageId === 'string' ? (r.messageId as string) : undefined
    if (storedId) setState((st) => (st.messages[conversationId] ? { messages: { ...st.messages, [conversationId]: acceptLocal(st.messages[conversationId]!, localId!, storedId) } } : {}))
    // If an earlier try of these words was kept in the field's draft (api/drafts.ts `keepUnsent`), it is not needed now.
    releaseUnsent(conversationId, payload.text, requestId)
    if (localId) unsent.delete(localId)
    return true
  } catch (e) {
    // Sent as she wrote them, a 403 is a Mac that still read them as a password and asked for her Face ID to keep them.
    if (client !== sender) return false
    const status = (e as { status?: number } | null)?.status
    const refused = status === 422 || (plain && status === 403)
    // The Mac did not take one of the documents (it is not what its name says, it is empty…), or something she pointed
    // to is not in the conversation any more, and says why.
    const fileRefusal = (payload.files?.length || payload.refs?.length) && (e as { status?: number } | null)?.status === 400 && e instanceof Error ? e.message : undefined
    setState((st) => ({ messages: { ...st.messages, [conversationId]: (st.messages[conversationId] ?? []).map((m) => (m.id === localId ? { ...m, pending: false, failed: true, ...(refused ? { refused: true } : {}), ...(fileRefusal ? { fileRefusal } : {}) } : m)) } }))
    return false
  }
}

export interface TaskChoiceOption { id: string; title: string; createdAt: string; nextRunAt: string | null }
export interface TaskChoice { requestId: string; options: TaskChoiceOption[] }

export interface BranchSendOptions {
  taskChoiceId?: string
  fresh?: boolean
  pinnedBranchId?: string
  /** Written in the trunk: the Mac decides which branch she answers, from what waits for her and `seenSeq`. */
  trunk?: boolean
  /** The newest message she had on her trunk when she wrote. */
  seenSeq?: number
}

export interface RoutedSendResult {
  ok: boolean
  conversationId: string
  taskChoice?: TaskChoice
  choiceIssue?: 'expired' | 'ambiguous'
  branch?: { id: string; title: string } | null
  task?: { id: string; conversationId: string; title: string; redirect?: 'moved' | 'already-received' }
  decision?: { action: 'stay' | 'switch' | 'fork' | 'bridge'; branchId: string; title?: string; reason?: string }
}

/**
 * Unified single-chat send: routes automatically through Faro's Conversational Tree
 * (`POST /api/faro/messages`), falling back gracefully to `/api/conversations/:id/messages`
 * if talking to an older Mac server (HTTP 404). Preserves optimistic rendering, `requestId`
 * deduplication, and automatic branch switching/forking without losing drafts.
 */
export async function sendRoutedMessage(
  currentConversationId: string,
  payload: { text: string; images: { mime: string; data: string; preview?: string }[]; files?: OutgoingFile[]; refs?: Pointed[]; requestId?: string; plain?: boolean },
  opts: BranchSendOptions = {},
  retryOf?: string,
): Promise<RoutedSendResult> {
  const sender = client
  const plain = payload.plain === true
  if (!plain && isVaultSecretText(payload.text)) {
    const ok = await sendMessage(currentConversationId, payload)
    return { ok, conversationId: currentConversationId }
  }
  const s = state
  const list = s.messages[currentConversationId] ?? []
  const midTurn = currentConversationId in s.running
  const previous = retryOf ? list.find(m => m.id === retryOf) : undefined
  if (retryOf && !previous?.failed) return { ok: false, conversationId: currentConversationId }
  const requestId = previous?.requestId ?? payload.requestId ?? crypto.randomUUID()
  const localId = retryOf ?? `local:${Date.now().toString(36)}${++localN}`
  const local: Message = {
    id: localId,
    seq: list[list.length - 1]?.seq ?? 0,
    conversationId: currentConversationId,
    role: 'user',
    content: payload.text,
    reasoning: '',
    source: 'local',
    hidden: false,
    createdAt: new Date().toISOString(),
    pending: true,
    requestId,
    ...(plain ? { plain: true } : {}),
    images: payload.images.map((img, i) => ({ id: `local:${i}`, mime: img.mime, preview: img.preview })) as Message['images'],
    ...(payload.files?.length ? { files: payload.files.map((f, i) => ({ id: `local:f${i}`, name: f.name, size: f.size, kind: f.kind })) } : {}),
    ...(payload.refs?.length ? { refs: payload.refs.map((r) => r.shown) } : {}),
  }
  setState((st) => ({
    messages: { ...st.messages, [currentConversationId]: previous
      ? (st.messages[currentConversationId] ?? []).map(m => m.id === localId ? { ...m, pending: true, failed: false } : m)
      : [...(st.messages[currentConversationId] ?? []), { ...local, retryRoute: opts }] },
    sent: previous ? st.sent : { ...st.sent, [localId]: { at: Date.now(), midTurn } },
  }))
  const body = {
    delivery: 'queue',
    text: payload.text,
    images: payload.images.map(({ mime, data }) => ({ mime, data })),
    ...(plain ? { plain: true } : {}),
    ...(payload.refs?.length ? { refs: payload.refs.map((x) => x.out) } : {}),
    ...(payload.files?.length ? { files: payload.files.map(({ name, data }) => ({ name, data })) } : {}),
    ...(opts.fresh ? { fresh: true } : {}),
    ...(opts.pinnedBranchId ? { branchId: opts.pinnedBranchId } : {}),
    ...(opts.trunk ? { trunk: true, ...(opts.taskChoiceId ? { taskChoiceId: opts.taskChoiceId } : {}), ...(typeof opts.seenSeq === 'number' ? { seenSeq: opts.seenSeq } : {}) } : {}),
    // An older Mac does not know `trunk`: it still routes against the conversation this screen is on.
    ...(currentConversationId ? { currentBranchId: currentConversationId } : {}),
    requestId,
  }
  try {
    const c = await readyToSend(sender)
    let r: any
    try {
      r = await postMessageWithRetry(c, opts.taskChoiceId ? '/api/faro/task-choice' : '/api/faro/messages', body)
    } catch (firstErr) {
      // Graceful fallback when speaking to an older Mac server that does not expose /api/faro/messages yet.
      if (opts.taskChoiceId || (firstErr as { status?: number } | null)?.status !== 404) throw firstErr
      r = await postMessageWithRetry(c, `/api/conversations/${currentConversationId}/messages`, body)
    }
    if (client !== sender) return { ok: false, conversationId: currentConversationId }
    if (r?.taskChoice) {
      // The base may be answering for another branch visible inside this same trunk.
      // This is still an editable draft and has no message or receipt in any conversation.
      dropLocal(currentConversationId, localId)
      const choice = r.taskChoice
      const valid = opts.trunk && !r.messageId && choice.requestId === requestId && Array.isArray(choice.options) &&
        choice.options.length > 0 && choice.options.every((o: TaskChoiceOption | null) => o && typeof o.id === 'string' && o.id &&
          typeof o.title === 'string' && o.title && Number.isFinite(Date.parse(o.createdAt)) &&
          (o.nextRunAt === null || Number.isFinite(Date.parse(o.nextRunAt)))) &&
        new Set(choice.options.map((o: TaskChoiceOption) => o.id)).size === choice.options.length
      return { ok: false, conversationId: currentConversationId, ...(valid ? { taskChoice: choice } : { choiceIssue: 'expired' as const }) }
    }
    if (plain && r?.vaultSaved === true) {
      setState((st) => ({
        messages: {
          ...st.messages,
          [currentConversationId]: (st.messages[currentConversationId] ?? []).map((m) =>
            m.id === localId ? { ...m, pending: false, failed: true, refused: true } : m,
          ),
        },
      }))
      void loadMessages(currentConversationId).catch(() => undefined)
      return { ok: false, conversationId: currentConversationId }
    }
    const targetId = typeof r?.conversationId === 'string' ? (r.conversationId as string) : currentConversationId
    const storedId = typeof r?.messageId === 'string' ? (r.messageId as string) : undefined
    if (targetId === currentConversationId) {
      if (storedId) {
        setState((st) => (st.messages[currentConversationId] ? { messages: { ...st.messages, [currentConversationId]: acceptLocal(st.messages[currentConversationId]!, localId, storedId) } } : {}))
      }
    } else {
      // The receipt already names the branch. Keep its bubble readable while the destination history catches up.
      setState(st => {
        const from = st.messages[currentConversationId] ?? []
        const bubble = from.find(m => m.id === localId)
        if (!bubble) return {}
        const target = st.messages[targetId] ?? []
        const present = target.some(m => m.id === storedId || m.requestId === requestId)
        if (!st.messages[targetId]) stale.add(targetId)
        return { messages: { ...st.messages, [currentConversationId]: from.filter(m => m.id !== localId),
          [targetId]: present ? target : [...target, { ...bubble, conversationId: targetId, storedId, pending: false, failed: false }],
        } }
      })
      void loadMessages(targetId).catch(() => undefined)
    }
    releaseUnsent(currentConversationId, payload.text, requestId)
    unsent.delete(localId)
    const task = r?.task
    const taskReceipt = task?.conversationId === targetId && typeof task.id === 'string' && typeof task.title === 'string' ? { task } : {}
    return { ok: true, conversationId: targetId, branch: r?.branch, decision: r?.decision, ...taskReceipt }
  } catch (e) {
    if (client !== sender) return { ok: false, conversationId: currentConversationId }
    const status = (e as { status?: number } | null)?.status
    const ambiguous = opts.trunk && status === 409 && (e as { code?: string } | null)?.code === 'task_choice_ambiguous'
    if (ambiguous || (opts.taskChoiceId && (status === 404 || status === 409 || status === 410))) {
      dropLocal(currentConversationId, localId)
      return { ok: false, conversationId: currentConversationId, choiceIssue: ambiguous ? 'ambiguous' : 'expired' }
    }
    const refused = status === 422 || (plain && status === 403)
    const fileRefusal = (payload.files?.length || payload.refs?.length) && status === 400 && e instanceof Error ? e.message : undefined
    setState((st) => ({
      messages: {
        ...st.messages,
        [currentConversationId]: (st.messages[currentConversationId] ?? []).map((m) =>
          m.id === localId ? { ...m, pending: false, failed: true, ...(refused ? { refused: true } : {}), ...(fileRefusal ? { fileRefusal } : {}) } : m,
        ),
      },
    }))
    return { ok: false, conversationId: currentConversationId }
  }
}

/** The payload a bubble that did not go was sent with (for «Reintentar»), kept only on this screen. */
const unsent = new Map<string, { text: string; images: { mime: string; data: string }[]; files?: OutgoingFile[]; refs?: Pointed[] }>()
export function rememberUnsent(localId: string, payload: { text: string; images: { mime: string; data: string }[]; files?: OutgoingFile[]; refs?: Pointed[] }) {
  unsent.set(localId, payload)
}
export function unsentPayload(localId: string) {
  return unsent.get(localId)
}

/** «Quitar»: a bubble that did not go leaves the screen. */
export function dropLocal(conversationId: string, localId: string) {
  unsent.delete(localId)
  const gone = state.messages[conversationId]?.find((m) => m.id === localId)
  if (gone) releaseUnsent(conversationId, gone.content, gone.requestId)
  setState((s) => ({ messages: { ...s.messages, [conversationId]: (s.messages[conversationId] ?? []).filter((m) => m.id !== localId) } }))
}

/** One streamed piece applied to the drafts (a word, a step's name, a retry). */
function applyDelta(drafts: Record<string, Draft>, e: any): Record<string, Draft> {
  const d: Draft = drafts[e.conversationId] ?? { text: '', reasoning: '', tools: [] }
  // A new reply keeps the count of retries in a row; anything it says ends them.
  const next: Draft = d.messageId === e.messageId ? { ...d } : { messageId: e.messageId, text: '', reasoning: '', tools: [], retries: d.retries }
  next.at = e.at ?? Date.now()
  if (e.kind === 'text') {
    next.text += e.delta
    next.retries = undefined
    next.note = undefined
  } else if (e.kind === 'reasoning') next.reasoning += e.delta
  else if (e.kind === 'tool_call') {
    next.tools = [...next.tools, e.delta]
    next.retries = undefined
    next.note = undefined
  } else if (e.kind === 'retry') {
    next.note = e.delta
    next.retries = (d.retries ?? 0) + 1
  }
  return { ...drafts, [e.conversationId]: next }
}

/**
 * Streamed pieces waiting for the next frame (plan §6.4 D): one store commit per frame, not one per token, so every
 * `useStore` selector in the app runs at most 60 times a second while Faro writes. Any other event first lands what
 * is waiting, so the order is kept (the last words before `message.created`, `run.finished`).
 */
const deltas: any[] = []
const commitDeltas = rafCoalesce(() => {
  const list = deltas.splice(0)
  if (!list.length) return
  setState((s) => ({ drafts: list.reduce(applyDelta, s.drafts) }))
})

/** Latest browser live frame per session coalesced to at most one store commit per animation frame. */
const pendingFrames = new Map<string, State['frames'][string]>()
const commitFrames = rafCoalesce(() => {
  if (!pendingFrames.size) return
  const batch = [...pendingFrames.entries()]
  pendingFrames.clear()
  if ((typeof document !== 'undefined' && document.hidden) || getState().conn !== 'online') return
  setState((s) => {
    const nextStreams = { ...s.browserStreams }
    const nextFrames = { ...s.frames }
    for (const [key, frame] of batch) {
      delete nextStreams[key]
      nextFrames[key] = frame
    }
    return { browserStreams: nextStreams, frames: nextFrames }
  })
})

/** When each try of a read that failed is made again (ms after the one before). */
export const RELOAD_WAITS = [1500, 4000]

/**
 * Reads retry on the same connection, while it holds (a later «ready» makes its own). `required`: the snapshots that
 * unlock a mobile return, every 5 s until one lands. `keep`: tried again anyway, waiting longer each time, until one
 * lands: what /api/state brings (the cards, who works) is not left as it was before the gap on any window.
 */
async function again(read: () => Promise<unknown>, required: () => boolean = () => false, keep = false) {
  const epoch = state.connectionEpoch
  const waits = [0, ...RELOAD_WAITS]
  for (let i = 0; i < waits.length || keep || required(); i++) {
    const later = Math.min(60_000, RELOAD_WAITS[RELOAD_WAITS.length - 1]! * 2 ** (i - waits.length + 1))
    const wait = waits[i] ?? (required() ? Math.min(5000, later) : later)
    if (wait) await new Promise((r) => setTimeout(r, wait))
    if (state.connectionEpoch !== epoch || state.conn !== 'online') return
    try {
      return void (await read())
    } catch {}
  }
}

/** The same record without one key. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _gone, ...rest } = record
  return rest
}

function forgetConversation(id: string) {
  stale.delete(id)
  arriving.delete(id)
  if (id in state.messages || id in state.reach) setState((s) => ({ messages: without(s.messages, id), reach: without(s.reach, id) }))
  if (id in state.taskProgress) setState((s) => ({ taskProgress: without(s.taskProgress, id) }))
  forgetConversationDrafts(id)
  noteSyncDone(state.connectionEpoch, id)
}

async function reloadChatAfterReconnect(id: string) {
  const { clientEpoch, connectionEpoch } = state
  try {
    await loadMessages(id)
  } catch (error) {
    if ((error as { status?: number } | null)?.status !== 404) throw error
    // A 404 from the current base reconciles the deletion event this client missed while away.
    if (state.clientEpoch !== clientEpoch || state.connectionEpoch !== connectionEpoch) return
    forgetConversation(id)
    bump('conversation')
  }
}

function onEvent(e: any) {
  if (inFlight.size && OVERLAID.has(e.type)) for (const j of inFlight) j.push(e)
  if (e.type !== 'message.delta') commitDeltas.flush()
  switch (e.type) {
    case 'ready': {
      // The replies in flight, whole: what we kept from before the gap cannot be continued (drafts-resume.ts).
      if (e.drafts) setState((s) => ({ drafts: resumeDrafts(s.drafts, e.drafts, Array.isArray(e.running) ? e.running : Object.keys(s.running), Date.now(), isBackground) }))
      const readyProgress = readProgressMap(e.taskProgress)
      if (Array.isArray(e.running)) setState((s) => runsAtReady(s, e, readyProgress))
      else if (Object.keys(readyProgress).length) setState((s) => ({ taskProgress: { ...s.taskProgress, ...readyProgress } }))
      startMobileSync()
      // What happened meanwhile is read again, and once is not taken for granted: a read begun as the path comes
      // back can fail, and the page would stay as it was under a connection that says it is fine.
      void again(refreshState, () => !state.ready || (state.syncing && syncStatePending), true)
      // Only the conversations worth it now (api/messages-merge.ts `readAgain`); the rest are read when shown again.
      for (const id of Object.keys(state.messages)) stale.add(id)
      for (const id of readAgain(state.messages, [chatOnScreen() ?? ''], [...Object.keys(state.running), ...(Array.isArray(e.running) ? e.running : [])])) {
        void again(() => reloadChatAfterReconnect(id), () => state.syncing && syncChat === id)
      }
      // The list of her sessions and the title of the one on screen are read again too.
      bump('conversation')
      break
    }
    case 'run.started': {
      // The vigía's own conversation: not a run anyone should see (docs/proactividad-v2.md, «Lo que no se ve»).
      if (isBackground(e.conversationId)) break
      bump('activity')
      const startedProgress = readProgress(e.taskProgress)
      setState((s) => {
        const at = Date.parse(e.startedAt ?? '') || Date.now()
        const taskProgress = startedProgress ? { ...s.taskProgress, [e.conversationId]: startedProgress } : without(s.taskProgress, e.conversationId)
        return {
          running: { ...s.running, [e.conversationId]: e.agentId },
          runStarts: { ...s.runStarts, [e.conversationId]: at },
          taskProgress,
          errors: { ...s.errors, [e.conversationId]: '' },
          drafts: { ...s.drafts, [e.conversationId]: { text: '', reasoning: '', tools: [], at } },
        }
      })
      break
    }
    case 'task.progress': {
      if (typeof e.conversationId !== 'string' || isBackground(e.conversationId)) break
      // Empty: that chat has no progress now (its opening exchange moved to the topic it started, with its progress).
      if (e.taskProgress === null) {
        const id = e.conversationId
        if (id in state.taskProgress) setState((s) => ({ taskProgress: without(s.taskProgress, id) }))
        break
      }
      const progress = readProgress(e.taskProgress)
      if (progress) setState((s) => ({ taskProgress: { ...s.taskProgress, [e.conversationId]: progress } }))
      break
    }
    case 'run.finished': {
      bump('run')
      const finalProgress = readProgress(e.taskProgress)
      setState((s) => {
        const running = { ...s.running }
        delete running[e.conversationId]
        const drafts = { ...s.drafts }
        delete drafts[e.conversationId]
        const runStarts = { ...s.runStarts }
        delete runStarts[e.conversationId]
        let taskProgress = s.taskProgress
        if (typeof e.conversationId === 'string' && !isBackground(e.conversationId)) {
          taskProgress = finalProgress ? { ...s.taskProgress, [e.conversationId]: finalProgress } : settleRunning(s.taskProgress, e.conversationId, !!e.error)
        }
        return { running, drafts, runStarts, taskProgress, errors: e.error ? { ...s.errors, [e.conversationId]: e.error } : s.errors }
      })
      break
    }
    case 'message.delta':
      if (isBackground(e.conversationId)) break
      // Words come faster than the screen draws: they gather and reach the store once per frame (commitDeltas).
      e.at = Date.now()
      deltas.push(e)
      commitDeltas()
      break
    case 'message.created':
      upsertMessage(e.message)
      break
    case 'message.updated':
      if (e.message?.id && e.message.conversationId) replaceMessage(e.message)
      break
    case 'message.mark':
      // Where a turn goes on (hidden, no words): the chat draws a hairline and a grey label there.
      if (e.message?.id) upsertMessage({ ...e.message, hidden: true })
      break
    case 'approval.created':
      bump('approval')
      setState((s) => ({ approvals: [plain(e.approval), ...s.approvals.filter((a) => a.id !== e.approval.id)] }))
      void haptic('warning')
      break
    case 'approval.decided':
      bump('approval')
      setState((s) => ({ approvals: s.approvals.filter((a) => a.id !== e.approval.id) }))
      break
    case 'approval.updated':
      // What a card says changed while it waits (a forget cleaned it, and says whether its step still carries it). What
      // the event does not carry (what «Siempre» would do) stays as the card had it.
      if (e.approval?.id && e.approval.status === 'pending') setState((s) => ({ approvals: s.approvals.map((a) => (a.id === e.approval.id ? { ...a, ...plain(e.approval) } : a)) }))
      break
    case 'collaboration.updated':
      bump('collaboration')
      if (e.collaboration) setState((s) => ({ collaborations: [e.collaboration, ...s.collaborations.filter((c) => c.id !== e.collaboration.id)] }))
      break
    case 'agent.updated':
      setState((s) => {
        const exists = s.agents.some((a) => a.id === e.agent.id)
        const agents = exists ? s.agents.map((a) => (a.id === e.agent.id ? e.agent : a)) : [...s.agents, e.agent]
        return { agents: agents.sort((a, b) => (a.role === 'main' ? -1 : b.role === 'main' ? 1 : 0)) }
      })
      break
    case 'agent.deleted':
      setState((s) => ({ agents: s.agents.filter((a) => a.id !== e.id) }))
      break
    case 'notification':
      setState((s) => ({ unread: s.unread + 1 }))
      bump('notifications')
      break
    case 'notification.read':
    case 'notification.seen':
      bump('notifications')
      break
    case 'browser.status':
      if (!e.connected) {
        pendingFrames.clear()
        commitFrames.cancel()
      }
      // A browser that went away holds no window any more.
      setState((s) => ({ browser: { connected: e.connected }, ...(e.connected ? {} : { frames: {}, browserStreams: {}, focus: {}, control: {}, handoffs: s.handoffs.filter((h) => h.surface !== 'browser') }) }))
      break
    case 'browser.control':
      setState((s) => ({ control: applyControl(s.control, e), ...(e.holder !== 'person' && s.focus[e.sessionKey] ? { focus: Object.fromEntries(Object.entries(s.focus).filter(([k]) => k !== e.sessionKey)) } : {}) }))
      break
    case 'handoffs.updated':
      setState({ handoffs: parseHandoffs(e.handoffs) })
      break
    case 'code.waiting':
      setState((s) => ({ codes: applyCodeWait(s.codes, e) }))
      break
    case 'computer.control':
      if (typeof e.sessionKey !== 'string') break
      setState((s) => (e.holder === 'person' ? { macHeld: e.sessionKey } : s.macHeld === e.sessionKey ? { macHeld: null } : {}))
      break
    case 'browser.focus':
      setState((s) => ({ focus: { ...s.focus, [e.sessionKey]: { editable: !!e.editable, kind: typeof e.kind === 'string' ? e.kind : undefined, at: Date.now() } } }))
      break
    case 'browser.stream':
      if (document.hidden || getState().conn !== 'online') break
      if (e.private === true && e.state !== 'error') e = { ...e, state: 'private' }
      if (typeof e.sessionKey !== 'string' || !STREAM_STATES.has(e.state)) break
      if (!KEEPS_PICTURE.has(e.state)) pendingFrames.delete(e.sessionKey)
      // A stream that is starting again, or a page that has not drawn yet, leaves the picture she has: it is not
      // swapped for an empty box (it ages out by itself, and is never touched: components/chat/live.ts).
      setState(s => ({
        frames: KEEPS_PICTURE.has(e.state) ? s.frames : Object.fromEntries(Object.entries(s.frames).filter(([key]) => key !== e.sessionKey)),
        browserStreams: { ...s.browserStreams, [e.sessionKey]: { state: e.state, ...(typeof e.code === 'string' ? { code: e.code } : {}) } },
      }))
      break
    case 'browser.frame':
      // Vault/extension surfaces belong only to an explicitly opened, ephemeral human view.
      // Never retain them for chat thumbnails or other components subscribed to this store.
      if (e.private === true) {
        if (typeof e.sessionKey === 'string') pendingFrames.delete(e.sessionKey)
        setState((s) => ({ frames: Object.fromEntries(Object.entries(s.frames).filter(([key]) => key !== e.sessionKey)), browserStreams: { ...s.browserStreams, [e.sessionKey]: { state: 'private' } } }))
        break
      }
      if (document.hidden || getState().conn !== 'online' || typeof e.sessionKey !== 'string' || typeof e.data !== 'string' || !e.data || !['image/png', 'image/jpeg', 'image/webp'].includes(e.mime)) break
      pendingFrames.set(e.sessionKey, { received: Date.now(), ...liveViewScope(e), imageW: e.imageW, imageH: e.imageH, data: e.data, mime: e.mime, url: e.url, title: e.title, w: e.w, h: e.h, cursor: liveCursor(e.cursor), popup: livePopup(e.popup), edit: Array.isArray(e.edit) ? e.edit : undefined })
      commitFrames()
      break
    case 'providers.updated':
      bump('providers')
      void api()
        .get('/api/providers')
        .then((providers) => setState({ providers }))
        .catch(() => undefined)
      break
    case 'budget.updated':
      bump('budget')
      break
    case 'activity':
      bump('activity')
      // Paused or resumed anywhere (another screen, the menu bar, Faro itself): every screen says the same.
      if (e.item?.kind === 'pause') void api().get('/api/settings').then((settings) => setState({ settings })).catch(() => undefined)
      // What it learned can be read from the note itself (only when something was: a follow-up alone has nothing to show).
      if (e.item?.kind === 'memory') toast(tx('store.aprendiAlgoDeTi'), e.item.title.replace(/^.*?(reflexionó|reflected): /, ''), 'memory', typeof e.item.id === 'string' && (e.item.detail?.learned > 0 || e.item.detail?.profile === true) ? [e.item.id] : undefined)
      if (e.item?.kind === 'plugin') toast(tx('store.nuevoPlugin'), e.item.title, 'success')
      break
    case 'memory.updated':
    case 'task.updated':
    case 'rule.updated':
    case 'vault.updated':
    case 'ledger.updated':
    case 'mcp.updated':
    case 'devices.updated':
    case 'settings.updated':
      // The Cofre and each agent's «Contraseñas que puede usar» refetch when an item or who may use it changes.
      if (e.type === 'vault.updated' || e.type === 'ledger.updated' || e.type === 'memory.updated') bump(e.type.split('.')[0])
      void api()
        .get('/api/settings')
        .then((settings) => setState({ settings }))
        .catch(() => undefined)
      break
    case 'power.updated':
    case 'power.config':
      bump('power')
      break
    case 'conversation.updated':
      // A deleted conversation's messages are not kept here (nor read again on a reconnect).
      if (typeof e.deleted === 'string') forgetConversation(e.deleted)
      bump('conversation')
      break
    case 'data.erased':
      // «Borrar todo» was done on another screen: the chat, the cards and the notes this one holds no longer exist.
      // It starts again from nothing, like the one that asked (views/Ajustes.tsx). Its drafts go first: the reload
      // writes the ones still pending (pagehide), and they are part of what she erased.
      clearAllDrafts()
      location.reload()
      break
    case 'plugins.updated':
      bump('plugins')
      break
    case 'skills.updated':
      // What an agent learned to do (its profile's «Habilidades»): refreshed in place, never announced.
      bump('skills')
      break
  }
  // Questions with options (ask.created / ask.updated, and the list again on every connect).
  onAskEvent(e)
  // Banners, system notifications, badge and catch-up: the same rules on the Mac and the iPhone.
  handleNoticeEvent(e)
}

export function attachClient(c: FaroClient, onUnauthorized?: FaroClient['onUnauthorized']) {
  client?.close()
  client = c
  setState((s) => ({ conn: 'connecting', clientEpoch: s.clientEpoch + 1 }))
  c.onUnauthorized = onUnauthorized
  c.onStatus((conn) => setState({ conn, ...(conn === 'online' ? {} : { frames: {}, browserStreams: {}, focus: {} }) }))
  c.on(onEvent)
  c.connect()
}

export function detachClient() {
  client?.close()
  client = null
  stale.clear()
  syncStatePending = false
  syncChat = null
  syncEpoch = -1
  commitDeltas.cancel()
  deltas.length = 0
  commitFrames.cancel()
  pendingFrames.clear()
  unsent.clear()
  state = { ...initial, connectionEpoch: state.connectionEpoch + 1, clientEpoch: state.clientEpoch + 1 }
  for (const s of subs) s()
}

/*
 * iOS only shows the keyboard when focus happens inside the tap. The "Pregúntale a Faro…" capsule focuses
 * its own field in the tap, then the chat takes the focus over when it mounts.
 */
let composerFocus = false
export function consumeComposerFocus() {
  const v = composerFocus
  composerFocus = false
  return v
}

/*
 * Words for the field to start with (she wants to talk about something Faro learned): the chat in front takes them
 * at once; otherwise they wait for the chat to come to the front. Taken once, and not kept for long.
 */
let composerText: { text: string; at: number } | null = null
export function requestComposerText(text: string) {
  composerText = text ? { text, at: Date.now() } : null
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('faro:composer-text'))
}
export function takeComposerText(): string | undefined {
  const c = composerText
  composerText = null
  return c && Date.now() - c.at < 30_000 ? c.text : undefined
}
export const pendingComposerText = () => !!composerText

/*
 * Her words written away from the conversation (the field at the top of the Bitácora): the chat in front sends them
 * as hers, exactly as if she had written them in its own field (views/Faro.tsx `post`: a password still goes to the
 * Cofre, a code to its page). Taken once, and not kept for long: words that could not be sent in half a minute are
 * not sent behind her back later.
 */
let said: { text: string; at: number } | null = null
export function requestSay(text: string) {
  const words = text.trim()
  said = words ? { text: words, at: Date.now() } : null
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('faro:say'))
}
export function takeSay(): string | undefined {
  const s = said
  said = null
  return s && Date.now() - s.at < 30_000 ? s.text : undefined
}

/*
 * A tapped notification may point at one of an agent's other conversations (a task's, an older one). The chat
 * that mounts for that agent opens it instead of the current one.
 */
let conversationRequest: { agentId: string; conversationId: string; at: number } | null = null
export function requestConversation(agentId: string, conversationId: string) {
  conversationRequest = { agentId, conversationId, at: Date.now() }
  // A chat already on screen hears it too (it may have to switch agent): `faro:open-conversation`.
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('faro:open-conversation'))
}
/** The pending request, whichever agent it is for (`conversationId` '' = that agent's current one). Taken once. */
export function takeRequest(): { agentId: string; conversationId: string } | undefined {
  const r = conversationRequest
  if (!r || Date.now() - r.at > 30_000) return undefined
  conversationRequest = null
  return { agentId: r.agentId, conversationId: r.conversationId }
}

export function hasClient() {
  return !!client
}

/**
 * «Te toca» in the agent's browser, from a notice or the card: the chat showing (or about to show) that
 * conversation opens its live view in control mode (views/Chat.tsx consumes it).
 */
export function requestLive(conversationId: string) {
  setState({ liveRequest: { conversationId, at: Date.now() } })
}
