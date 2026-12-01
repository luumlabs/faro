import { liveViewScope, liveViewToken, type LiveViewScope } from '../../../shared/live-view.ts'
import type { WebSocket } from 'ws'
import { liveCursor } from '../../../shared/live-cursor.ts'
import { livePopup } from '../../../shared/live-popup.ts'
import {
  HANDOFF_EXPIRE_MS,
  HANDOFF_STALE_MS,
  handoffIdleMs,
  isHandoffStale,
} from '../../../shared/handoffs.ts'
import { bus } from '../bus.ts'
import { id, log } from '../util.ts'
import { sanitizeInput, type RemoteInput } from './remote-input.ts'

/**
 * The internal browser lives in the Electron app (a Chromium with its own cookie partition). The desktop app
 * connects here over a local WebSocket and executes browser operations for agents. Secrets for filling are
 * sent over this local, authenticated channel straight to the browser process; they never reach a model.
 *
 * Operations (request → result):
 *   open {url, sessionKey}            → {url, title}
 *   snapshot {sessionKey}             → {url, title, text, elements}
 *   describe {sessionKey, ref}        → {ref, role, tag, type, label, submit, formAction, sensitive}
 *   click {sessionKey, ref}           → {url, title}
 *   type {sessionKey, ref, text, submit} → {url, title}
 *   fill {sessionKey, ref, value, expectedDomain} → {ok}
 *   key {sessionKey, key}             → {url, title}
 *   scroll {sessionKey, direction}    → {url, title}
 *   back {sessionKey}                 → {url, title}
 *   screenshot {sessionKey}           → {mime, data}
 *   location {sessionKey}             → {url, title}
 *   hover {sessionKey, ref}           → {url, title}
 *   select {sessionKey, ref, value}   → {url, title}
 *   upload {sessionKey, ref, paths}   → {ok}   (straight into the file input: no system picker opens)
 *   takeover {sessionKey}             → {ok, controlId} (browser_handoff: the window goes to the person, the agent waits)
 *   take {sessionKey}                 → {ok, controlId} («Tomar el control» on the live picture in the conversation)
 *   handback {sessionKey, controlId}  → {ok, controlId} («Listo, sigue» from the rendered live view)
 *   release {sessionKey}              → {ok}   (the handoff ended without her: Stop; the window goes back to the agent)
 *   control {sessionKey}              → {holder}
 *   forget {agentId, legacy}          → {ok}   (an agent was deleted, or «Borrar todo su navegador»: its profile is wiped)
 *   profile {agentId, legacy}         → {sites: [{site, signedIn, cookies}]}   («Su navegador»: domains only)
 *   signout {agentId, legacy, site}   → {ok, cookies}   («Cerrar sesión en este sitio»)
 *
 * `open` also carries {agentId, legacy}: each agent browses in its own profile (services/profiles.ts says which,
 * and owns wiping it when the agent is deleted, even if the desktop is away then).
 *
 * Who drives a window. The desktop reports it with {type: 'control', sessionKey, holder: 'person', reason:
 * 'handoff' | 'person'} and {type: 'control', sessionKey, holder: 'agent', how: 'done' | 'released' | 'gone' |
 * 'verified'}. Every acquisition has a desktop-minted controlId; only a matching Done from the live view is a
 * human return. On reconnect it sends {type: 'controls', sessions: [{sessionKey, reason, controlId}], completed}:
 * current holds and bounded terminal receipts it could not send. Recovery is accepted only on the first sync.
 * This server keeps the one picture
 * every app reads (controls(), in /api/state, and `browser.control` events), adds what only it knows (a
 * browser_handoff waits on her, what for, on which site), and ends it on every path: «Listo, sigue», Stop, the window
 * closing, the desktop going away. While she holds a window every operation on it is refused there, and
 * waitForHandback() lets browser_handoff pause until she gives it back.
 *
 * A window she took herself from the live picture (reason 'person') makes the agent wait without asking it to: its
 * page operations are held here until she gives the window back (call()), and the first thing it may do then is read
 * the page again — what it knew of it is from before her hands were on it. An operation that waited too long is
 * turned away; only then does her giving the window back start the agent again, unless she stopped it meanwhile.
 *
 * Live view: {type: 'watch', sessionKey, on, drive} starts frames ({type: 'frame'}, faster while she drives from a
 * live view; none while the agent drives a page it filled her card into, or while its window is empty because Faro
 * refused the page: {type: 'stream', state: 'withheld', code: 'card_data' | 'private_page'}; and none once there is
 * no window, which says why when its own page closed it: {state: 'unavailable', code: 'page_closed'});
 * {type: 'input', sessionKey, events} carries her taps and keys (services/remote-input.ts) and
 * {type: 'viewport', sessionKey, width, height} the phone's page size (0 × 0: the window's own size again). The
 * desktop answers taps with {type: 'focus', sessionKey, editable, kind} so the phone can raise its keyboard.
 *
 * Pop-ups. A page's pop-up («Sign in with Google») is a hidden window of the same conversation, and while it is open
 * it is the page every operation, frame and input above is about; nothing here chooses between them. A frame of one
 * carries {popup: {opener: host}} and a frame of a page whose pop-up Faro refused {popup: {refused: true}}
 * (shared/live-popup.ts); a `snapshot` says the same to the agent (tools/browser.ts pageNotes).
 */

export type ControlReason = 'handoff' | 'person'
/**
 * How a hold ended: she gave it back from the conversation, taken back without her (Stop), gone, or `verified`: the
 * verification she was solving is passed (the challenge verdict), so the agent went on without her press.
 */
export type HandbackHow = 'done' | 'released' | 'gone' | 'unconfirmed' | 'verified'

export interface ControlState {
  sessionKey: string
  /** Desktop-minted identity of this acquisition, never inferred from an RPC acknowledgement. */
  controlId?: string
  holder: 'person'
  /** The agent handed it over, or she took it herself from the live picture. */
  reason: ControlReason
  /** A browser_handoff call is waiting on her right now («Te toca»). */
  waiting: boolean
  /** What the agent needs her to do, in its own sentence (a handoff). */
  why?: string
  /** The page's site when it was handed over, as the browser says (never the agent's words). */
  site?: string
  /** That site is new to Faro and was reached after untrusted content: the card says so beside its name. */
  newSite?: true
  since: number
  /** Timestamp of the most recent handoff wait, input, or live-control activity (ms). */
  lastActivityAt: number
  /** Set once the hold passes `HANDOFF_STALE_MS` without activity. */
  stale?: true
  /**
   * Giving it back starts the agent again in a turn of its own: it asked for this window (a handoff), or a step of
   * its run was turned away because she still held it, and since then she has not stopped it nor has another turn begun.
   */
  resumable: boolean
  /** She was told she still holds it and Faro waits: once per hold. */
  reminded?: true
  /**
   * The delegated tasks whose turn handed it over or was turned away from it (a thread is shared by several tasks):
   * they stay open while she holds it, and giving it back goes on inside them (agents/dispatch.ts windowBack).
   */
  tasks?: string[]
}

export type ControlView = Omit<ControlState, 'resumable' | 'reminded' | 'tasks' | 'stale'> & {
  idleMs: number
  stale: boolean
}

/** How the wait for a window she took herself ended. */
type HerTurn = 'returned' | 'ended' | 'timeout' | 'stopped' | 'aborted'

export interface CallOptions {
  timeoutMs?: number
  /** The run the operation belongs to: once it is stopped, an operation is never sent (one still waiting for her window neither). */
  signal?: AbortSignal
  /** No model gets this result (an approved step's page opened again): it is not the reading owed after her hands. */
  unseen?: boolean
}

/** An agent's operation turned away here because of her hands on the window, in the sentence the agent reads. */
export class ControlRefusal extends Error {}

/** An agent's operations on the page: the ones that wait while she holds a window she took (the desktop's op names). */
const AGENT_OPS = new Set(['open', 'reload', 'snapshot', 'describe', 'focused', 'text', 'click', 'describeAt', 'clickAt', 'wait', 'find', 'hover', 'type', 'select', 'upload', 'fill', 'key', 'scroll', 'back', 'screenshot'])
/** Of those, the ones that give the agent the whole page as it is now, or leave it for another one. */
const REREADS = new Set(['open', 'reload', 'snapshot'])
/**
 * Faro's own look at the page between steps (the total before a payment: tools/browser.ts; what a click would buy:
 * agents/step-guards.ts). No model reads it, so it neither is the reading owed after her hands nor waits for it.
 */
const OWN_CHECKS = new Set(['text'])
/** What the agent reads (tool results are plain Spanish). */
const STILL_HERS = 'Tu persona tomó el control del navegador y sigue con él. No lo toques ni lo abras otra vez: termina tu turno con una frase; seguirás cuando lo devuelva.'
const READ_AGAIN = 'Tu persona tomó el control del navegador y ya lo devolvió: la página puede no estar como la dejaste. Léela con browser_snapshot antes de actuar.'

type Waited = 'returned' | 'timeout' | 'aborted' | 'disconnected' | 'gone' | 'released' | 'unconfirmed' | 'verified'

export class BrowserBridge {
  private socket?: WebSocket
  /** Subscriptions belong to viewers, so a desktop reconnect must not lose them. */
  private watched = new Map<string, boolean>()
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  /** Windows the person holds right now: the one source of truth for every app. */
  private held = new Map<string, ControlState>()
  /** What was held when the desktop went away: put back if it says so once it is connected again. */
  private orphaned = new Map<string, ControlState>()
  private handbacks = new Map<string, Set<(how: Waited) => void>>()
  /** One bounded, consumable receipt per conversation closes the takeover-ack/waiter gap. */
  private finished = new Map<string, { controlId?: string; how: Waited; consumed: boolean }>()
  /** Run each time the desktop connects (profiles.ts: wipes owed to deleted agents). */
  private connectHooks: (() => void)[] = []
  private endHooks: ((state: ControlState, how: HandbackHow, waited: boolean) => void)[] = []
  private syncHooks: ((held: string[]) => void)[] = []
  private keptHooks: ((state: ControlState) => void)[] = []
  private controlHooks: (() => void)[] = []
  /**
   * Faro's own services on this Mac the agents' browser may open (services/own-origins.ts: its Actual), told to the
   * desktop each time it connects and whenever they change (app.ts): its proxy lets exactly these through.
   */
  ownOrigins: () => string[] = () => []
  /** A scoped collaboration is checked again for every transport operation, including after credential reads. */
  collaborationScope: (op: string, params: Record<string, unknown>) => import('../../../shared/collaboration-browser.ts').CollaborationBrowserLease | undefined = () => undefined
  /**
   * A site of the agents' browser asked for a client certificate (services/client-certificate.ts): whether she allowed
   * sending it. Nothing allows until the app sets this.
   */
  certificateAsk: (request: { sessionKey: string; host: string; name: string }) => Promise<boolean> = async () => false
  private sentOrigins?: string
  /** Agent operations waiting for her to give back a window she took herself. */
  private herTurns = new Map<string, Set<(how: HerTurn) => void>>()
  /** Windows she used and gave back that the agent has not read again yet. */
  private unread = new Set<string>()
  /** How long an agent's operation waits for a window she took (tools/browser.ts HANDOFF_WAIT_MS: the same short wait). */
  holdWaitMs = 75_000
  /** The delegated task whose turn runs in a conversation right now, if any (services/handoff.ts wires the runtime's). */
  taskOf: (sessionKey: string) => string | undefined = () => undefined

  onConnect(hook: () => void) {
    this.connectHooks.push(hook)
  }

  /** A hold ended; `waited`: a browser_handoff call heard it (else nobody was waiting any more). */
  onEnded(hook: (state: ControlState, how: HandbackHow, waited: boolean) => void) {
    this.endHooks.push(hook)
  }

  /** The desktop said which windows are still held (each time it connects). */
  onSynced(hook: (held: string[]) => void) {
    this.syncHooks.push(hook)
  }

  /** A step of the agent was turned away from a window she took and still holds: once per hold (services/handoff.ts). */
  onKept(hook: (state: ControlState) => void) {
    this.keptHooks.push(hook)
  }

  /** Subscribes a listener invoked whenever held browser control state starts, updates, or ends. */
  onControlChange(hook: () => void) {
    this.controlHooks.push(hook)
  }

  private notifyControlHooks() {
    for (const hook of this.controlHooks) {
      try { hook() } catch (e: any) { log.warn('browser control hook:', e?.message ?? e) }
    }
  }

  /** The person holds this conversation's browser («Tomar el control»). */
  isHeld(sessionKey: string) {
    return this.held.has(sessionKey)
  }

  /** Every window she holds, for an app that (re)connects. */
  controls(now = Date.now()): ControlView[] {
    return [...this.held.values()].map((s) => view(s, now))
  }

  control(sessionKey: string, now = Date.now()): ControlView | undefined {
    const s = this.held.get(sessionKey)
    return s ? view(s, now) : undefined
  }

  /** Waits for this explicit acquisition; missing identity is never inferred from a concurrent hold. */
  waitForHandback(sessionKey: string, timeoutMs: number, signal?: AbortSignal, controlId?: string): Promise<Waited> {
    if (signal?.aborted) return Promise.resolve('aborted')
    const held = this.held.get(sessionKey)
    if (!held) {
      const receipt = this.finished.get(sessionKey)
      if (!controlId || receipt?.controlId !== controlId || receipt.consumed) return Promise.resolve('unconfirmed')
      receipt.consumed = true
      return Promise.resolve(receipt.how)
    }
    if (!controlId || held.controlId !== controlId) return Promise.resolve('unconfirmed')
    return new Promise((resolve) => {
      const waiters = this.handbacks.get(sessionKey) ?? new Set()
      this.handbacks.set(sessionKey, waiters)
      let finished = false
      const done = (how: Waited) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        waiters.delete(waiter)
        if (!waiters.size && this.handbacks.get(sessionKey) === waiters) this.handbacks.delete(sessionKey)
        // Nobody waits any more (the time ran out, the run stopped): she may still hold it, but «Te toca» goes.
        this.setWaiting(sessionKey)
        resolve(how)
      }
      const waiter = (how: Waited) => done(how)
      const onAbort = () => done('aborted')
      const timer = setTimeout(() => done('timeout'), timeoutMs)
      waiters.add(waiter)
      if (signal?.aborted) return done('aborted')
      signal?.addEventListener('abort', onAbort, { once: true })
      this.setWaiting(sessionKey)
    })
  }

  private touch(sessionKey: string, now = Date.now(), notify = true) {
    const s = this.held.get(sessionKey)
    if (!s) return
    const wasStale = Boolean(s.stale)
    s.lastActivityAt = Math.max(s.lastActivityAt, now)
    delete s.stale
    if (notify && wasStale) this.publish(s)
  }

  private setWaiting(sessionKey: string) {
    const s = this.held.get(sessionKey)
    if (!s) return
    const waiting = (this.handbacks.get(sessionKey)?.size ?? 0) > 0
    if (s.waiting === waiting) return
    s.waiting = waiting
    if (waiting) this.touch(sessionKey, Date.now(), false)
    this.publish(s)
  }

  /** browser_handoff handed this window over: what for and where (the desktop only knows that she holds it). */
  handoff(sessionKey: string, info: { why?: string; site?: string; newSite?: boolean }) {
    const s = this.held.get(sessionKey)
    if (!s) return
    s.reason = 'handoff'
    s.resumable = true
    this.touch(sessionKey, Date.now(), false)
    this.own(s)
    s.why = info.why?.trim().slice(0, 300) || undefined
    s.site = info.site || undefined
    if (info.newSite) s.newSite = true
    else delete s.newSite
    this.publish(s)
    // No longer a window she took: whoever waited on that goes on (and is told she holds it).
    this.turnOver(sessionKey, 'ended')
  }

  /** «Tomar el control» on the live picture: the window stays hidden on the Mac, she drives it from the conversation. */
  async take(sessionKey: string) {
    await this.call('take', { sessionKey })
    return this.control(sessionKey)
  }

  /** «Listo, sigue» from the rendered live view. Missing/changed holds must not report success. */
  async handBack(sessionKey: string, controlId: string) {
    if (!controlId || this.held.get(sessionKey)?.controlId !== controlId) throw new Error('browser_control_changed')
    const result = await this.call<{ ok?: boolean; controlId?: string }>('handback', { sessionKey, controlId })
    const receipt = this.finished.get(sessionKey)
    if (result?.ok !== true || result.controlId !== controlId || receipt?.controlId !== controlId || receipt.how !== 'returned') throw new Error('browser_control_changed')
  }

  /**
   * The verification she was solving is passed (services/challenge-session.ts watched it from the outside): the window
   * goes back to the agent without her «Listo, sigue». The desktop believes it only for the lease that window holds
   * and never while its page still says it is a challenge; she can always press «Listo, sigue» herself instead.
   */
  async returnVerified(sessionKey: string, controlId: string, challengeId: string): Promise<boolean> {
    if (!controlId || this.held.get(sessionKey)?.controlId !== controlId || !this.connected) return false
    const result = await this.call<{ ok?: boolean }>('handback', { sessionKey, controlId, verified: challengeId }, 15_000).catch(() => undefined)
    return result?.ok === true
  }

  /** The handoff ended without human confirmation (Stop, UI release, or expiration): the window returns cleanly. */
  async release(sessionKey: string) {
    const s = this.held.get(sessionKey)
    if (!s) return
    s.resumable = false
    if (this.connected) {
      await this.call('release', { sessionKey, controlId: s.controlId }).catch((e) => log.warn('browser release:', e?.message ?? e))
    }
    if (this.held.get(sessionKey) === s) this.ended(sessionKey, 'released', s.controlId, 'release')
  }

  /** Marks stale browser handoffs and auto-releases abandoned ones without claiming human completion. */
  async sweepStale(
    now = Date.now(),
    opts?: { staleMs?: number; expireMs?: number },
  ): Promise<{ stale: string[]; expired: string[] }> {
    const staleMs = opts?.staleMs ?? HANDOFF_STALE_MS
    const expireMs = opts?.expireMs ?? HANDOFF_EXPIRE_MS
    const stale: string[] = []
    const expired: string[] = []
    for (const s of [...this.held.values()]) {
      const idle = handoffIdleMs(s.lastActivityAt, now)
      if (idle >= expireMs) {
        s.resumable = false
        expired.push(s.sessionKey)
        await this.release(s.sessionKey)
      } else if (idle >= staleMs && !s.stale) {
        s.stale = true
        stale.push(s.sessionKey)
        this.publish(s)
      }
    }
    return { stale, expired }
  }

  /**
   * Stop pressed in that conversation: a window the agent handed over ends with the run; one she took stays hers.
   * Either way, giving it back afterwards continues nothing: what she stopped stays stopped.
   */
  stopHandoff(sessionKey: string) {
    this.turnOver(sessionKey, 'stopped')
    const s = this.held.get(sessionKey) ?? this.orphaned.get(sessionKey)
    if (!s) return
    s.resumable = false
    if (s.reason === 'handoff') void this.release(sessionKey)
  }

  /**
   * A turn begins in that conversation: what an earlier one left waiting for a window she took is not continued behind
   * it. A task that waits for it is: its thread's queue is the dispatcher's, and it goes on in its turn there.
   */
  turnStarted(sessionKey: string) {
    const s = this.held.get(sessionKey) ?? this.orphaned.get(sessionKey)
    if (s?.reason === 'person' && !s.tasks?.length) s.resumable = false
  }

  /** The delegated tasks waiting for her to give this window back (agents/dispatch.ts). */
  waitsFor(sessionKey: string): string[] {
    const s = this.held.get(sessionKey) ?? this.orphaned.get(sessionKey)
    return s?.resumable ? [...(s.tasks ?? [])] : []
  }

  /** The task whose turn hands this window over, or is turned away from it, is one that waits for it. */
  private own(s: ControlState) {
    let task: string | undefined
    try {
      task = this.taskOf(s.sessionKey)
    } catch {}
    if (task && !s.tasks?.includes(task)) s.tasks = [...(s.tasks ?? []), task]
  }

  /** Whoever waited for her to finish in a window she took goes on (or stops). */
  private turnOver(sessionKey: string, how: HerTurn) {
    for (const waiter of [...(this.herTurns.get(sessionKey) ?? [])]) waiter(how)
  }

  /**
   * She took this window herself and still holds it: the agent's operation waits for her, a little (the same short
   * wait a handoff gets; past it the turn ends and her giving it back continues the agent: services/handoff.ts).
   */
  private herTurn(sessionKey: string, signal?: AbortSignal): Promise<HerTurn> {
    if (signal?.aborted) return Promise.resolve('aborted')
    return new Promise((resolve) => {
      const waiters = this.herTurns.get(sessionKey) ?? new Set()
      this.herTurns.set(sessionKey, waiters)
      const waiter = (how: HerTurn) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        waiters.delete(waiter)
        if (!waiters.size && this.herTurns.get(sessionKey) === waiters) this.herTurns.delete(sessionKey)
        resolve(how)
      }
      const onAbort = () => waiter('aborted')
      const timer = setTimeout(() => waiter('timeout'), this.holdWaitMs)
      timer.unref()
      waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * What an agent's page operation must do first when she took the window herself: wait while she holds it, and read
   * the page again before acting once she gave it back. Rejects with the sentence the agent reads, or with its run's
   * own stop. True when the operation is that reading: it is owed until its result arrives (call()).
   */
  private async afterHer(op: string, sessionKey: string, { signal, unseen }: CallOptions): Promise<boolean> {
    const s = this.held.get(sessionKey)
    if (s && s.reason === 'person' && !s.waiting) {
      // One wait per turn: a step of it was already turned away, so the next one hears it at once.
      const how = s.resumable ? 'timeout' : await this.herTurn(sessionKey, signal)
      if (how === 'timeout') {
        if (this.held.get(sessionKey) === s) this.kept(s)
        throw new ControlRefusal(STILL_HERS)
      }
      if (how === 'stopped') throw new Error('Detenido')
    }
    // Its run ended while it waited (Stop, a pause, the conversation deleted, a time limit): nothing of it reaches the page.
    if (signal?.aborted) throw signal.reason ?? new Error('Detenido')
    if (!this.unread.has(sessionKey) || OWN_CHECKS.has(op)) return false
    if (unseen || !REREADS.has(op)) throw new ControlRefusal(READ_AGAIN)
    return true
  }

  /** She kept the window past a step's wait: giving it back continues that run, and she is told once that Faro waits. */
  private kept(s: ControlState) {
    s.resumable = true
    this.own(s)
    if (s.reminded) return
    s.reminded = true
    for (const hook of this.keptHooks) {
      try {
        hook(s)
      } catch (e: any) {
        log.warn('browser kept hook:', e?.message ?? e)
      }
    }
  }

  /** Her taps and keys, only while she holds that window. Never logged, stored or published. */
  input(sessionKey: string, raw: unknown, scope: LiveViewScope = {}): boolean {
    if (!this.held.has(sessionKey) || !this.connected) return false
    const events: RemoteInput[] = sanitizeInput(raw)
    if (!events.length || !liveViewToken(scope.viewId)) return false
    this.touch(sessionKey)
    this.socket!.send(JSON.stringify({ type: 'input', sessionKey, events, ...privateScope(scope), ...liveViewScope(scope) }))
    return true
  }

  /** A human is solving a verification challenge: the desktop freezes the page's geometry for the lease. */
  beginChallenge(sessionKey: string, info: { challengeId: string; documentId: string; hosts: string[]; expiresAt: number }) {
    return this.call<{ ok?: boolean; w?: number; h?: number; viewportId?: string }>('challenge_begin', { sessionKey, ...info }, 15_000)
  }

  /** The lease closed: the frozen geometry is released (idempotent; the desktop may already have cleared it). */
  endChallenge(sessionKey: string, challengeId: string, reason?: string) {
    return this.call<{ ok?: boolean }>('challenge_end', { sessionKey, challengeId, ...(reason ? { reason } : {}) }, 15_000).catch(() => ({ ok: false }))
  }

  /** Evidence for the challenge verdict, read through the window: never a claim, never a page value. */
  probeChallenge(sessionKey: string, reload = false) {
    return this.call<any>('verification_probe', { sessionKey, reload }, 60_000)
  }

  /**
   * Where her last accepted tap landed during a challenge (inside the widget's frame or not): the desktop reports it,
   * the challenge lease keeps it as evidence. Never page text, only the provider frame's host.
   */
  challengeHit: (sessionKey: string, info: { challengeId?: string; inside: boolean; frameHost?: string }) => void = () => {}

  /** The phone's page size while it drives; null gives the window its own size back. */
  viewport(sessionKey: string, size: { width: number; height: number } | null, scope: LiveViewScope = {}) {
    if (!this.connected) return
    if (size && (!this.held.has(sessionKey) || !liveViewToken(scope.viewportId))) return
    if (size) this.touch(sessionKey)
    this.socket!.send(JSON.stringify({ type: 'viewport', sessionKey, width: size?.width ?? 0, height: size?.height ?? 0, ...privateScope(scope), ...liveViewScope(scope) }))
  }

  private publish(s: ControlState) {
    bus.publish({ type: 'browser.control', ...view(s) })
    this.notifyControlHooks()
  }

  /** The desktop says she holds a window now (the agent handed it over, or she took it). */
  private personHolds(sessionKey: string, reason: ControlReason, controlId?: string) {
    const previous = this.held.get(sessionKey) ?? this.orphaned.get(sessionKey)
    const before = previous?.controlId === controlId ? previous : undefined
    if (previous && !before) for (const waiter of [...(this.handbacks.get(sessionKey) ?? [])]) waiter('unconfirmed')
    if (!before) this.finished.delete(sessionKey)
    this.orphaned.delete(sessionKey)
    const now = Date.now()
    const s: ControlState = before
      ? {
          ...before,
          reason: before.reason === 'handoff' ? 'handoff' : reason,
          waiting: (this.handbacks.get(sessionKey)?.size ?? 0) > 0,
          lastActivityAt: now,
        }
      : { sessionKey, controlId, holder: 'person', reason, waiting: false, since: now, lastActivityAt: now, resumable: reason !== 'person' }
    delete s.stale
    this.held.set(sessionKey, s)
    this.publish(s)
  }

  /** The hold ended: whoever waited goes on, every app hears it, and what was owed to it runs (services/handoff.ts). */
  private ended(sessionKey: string, how: HandbackHow, controlId?: string, source?: string) {
    const s = this.held.get(sessionKey) ?? this.orphaned.get(sessionKey)
    // An old bar/event, an unknown generation, and an RPC no-op cannot release a newer hold.
    if (!s || s.controlId !== controlId) return
    if (how === 'done' && (!controlId || source !== 'live')) how = 'unconfirmed'
    // Only the desktop's own verdict path says `verified`; from anywhere else it is not a return anyone confirmed.
    if (how === 'verified' && (!controlId || source !== 'verdict')) how = 'unconfirmed'
    this.held.delete(sessionKey)
    this.orphaned.delete(sessionKey)
    const waiters = [...(this.handbacks.get(sessionKey) ?? [])]
    const outcome = how === 'done' ? 'returned' : how
    const prior = this.finished.get(sessionKey)
    this.rememberEnd(sessionKey, { controlId, how: outcome, consumed: waiters.length > 0 || !!(prior && prior.controlId === controlId && prior.consumed) })
    for (const w of waiters) w(outcome)
    // A window she took herself and gave back: the agent reads it again before it acts (afterHer()).
    if (how === 'done' && s.reason === 'person') {
      this.unread.add(sessionKey)
      if (this.unread.size > 200) this.unread.delete(this.unread.values().next().value!)
    } else this.unread.delete(sessionKey)
    this.turnOver(sessionKey, how === 'done' ? 'returned' : 'ended')
    bus.publish({ type: 'browser.control', sessionKey, controlId, holder: 'agent', how, source: END_SOURCES.has(source ?? '') ? source : 'unknown' })
    this.notifyControlHooks()
    for (const hook of this.endHooks) {
      try {
        hook(s, how, waiters.length > 0)
      } catch (e: any) {
        log.warn('browser handback hook:', e?.message ?? e)
      }
    }
  }

  private rememberEnd(key: string, receipt: { controlId?: string; how: Waited; consumed: boolean }) {
    this.finished.delete(key)
    this.finished.set(key, receipt)
    if (this.finished.size > 200) this.finished.delete(this.finished.keys().next().value!)
  }

  /** A new server can recover an offline gesture only from the desktop's first authoritative sync. */
  private recoverCompleted(raw: unknown, sessions: { sessionKey: string }[]) {
    if (!Array.isArray(raw)) return
    const active = new Set(sessions.map(s => s.sessionKey))
    for (const event of raw.slice(0, 20)) {
      if (!event || event.type !== 'control' || event.holder !== 'agent' || typeof event.sessionKey !== 'string') continue
      const controlId = leaseId(event.controlId), key = event.sessionKey
      if (!controlId || active.has(key) || !REASONS.has(event.reason) || !HOWS.has(event.how)) continue
      if (event.how === 'done' && event.source !== 'live') continue
      const known = this.held.get(key) ?? this.orphaned.get(key)
      if (known && known.controlId !== controlId) continue
      // A terminal receipt (of this or a newer acquisition) cannot be replayed into another continuation.
      if (!known && this.finished.has(key)) continue
      if (!known) {
        const now = Date.now()
        this.orphaned.set(key, { sessionKey: key, controlId, holder: 'person', reason: event.reason, waiting: false, since: now, lastActivityAt: now, resumable: event.reason !== 'person' })
      }
      this.ended(key, event.how, controlId, event.source)
    }
  }

  /** The desktop's list of windows still held, each time it connects: this server's picture follows it. */
  private synced(sessions: { sessionKey: string; reason: ControlReason; controlId?: string }[]) {
    const now = new Set(sessions.map((x) => x.sessionKey))
    for (const x of sessions) this.personHolds(x.sessionKey, x.reason, x.controlId)
    for (const [key, state] of [...this.held, ...this.orphaned]) if (!now.has(key)) this.ended(key, 'gone', state.controlId)
    this.orphaned.clear()
    for (const hook of this.syncHooks) {
      try {
        hook([...now])
      } catch (e: any) {
        log.warn('browser sync hook:', e?.message ?? e)
      }
    }
  }

  get connected() {
    return !!this.socket && this.socket.readyState === 1
  }

  attach(socket: WebSocket) {
    this.socket?.close()
    this.socket = socket
    log.info('browser bridge connected')
    bus.publish({ type: 'browser.status', connected: true })
    let firstControlSync = true
    socket.on('message', (raw) => {
      let msg: any
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (this.socket !== socket) return
      if (msg.type === 'stream' && typeof msg.sessionKey === 'string') {
        if (!this.watched.has(msg.sessionKey) || !STREAM_STATES.has(msg.state)) return
        // Never relay a raw capture error, title, URL or private surface identity in a status message.
        const state = msg.private === true && msg.state !== 'error' ? 'private' : msg.state
        const code = state === 'private' ? 'private_surface' : state === 'withheld' ? (msg.code === 'private_page' ? 'private_page' : 'card_data') : state === 'unavailable' ? (msg.code === 'page_closed' ? 'page_closed' : 'no_session') : state === 'error' ? (msg.code === 'input_unavailable' ? 'input_unavailable' : 'capture_failed') : undefined
        bus.publish({ type: 'browser.stream', sessionKey: msg.sessionKey, state, ...(code ? { code } : {}), at: Date.now(), ...(msg.private === true || state === 'private' ? { private: true } : {}) })
        return
      }
      if (msg.type === 'challenge-hit' && typeof msg.sessionKey === 'string') {
        // Evidence of where a tap landed; no page text, only the provider frame's host.
        const challengeId = typeof msg.challengeId === 'string' && /^[A-Za-z0-9_-]{12,160}$/.test(msg.challengeId) ? msg.challengeId : undefined
        const frameHost = typeof msg.frameHost === 'string' && /^[a-z0-9.-]{1,253}$/i.test(msg.frameHost) ? msg.frameHost : undefined
        try {
          this.challengeHit(msg.sessionKey, { ...(challengeId ? { challengeId } : {}), inside: msg.inside === true, ...(frameHost ? { frameHost } : {}) })
        } catch (e: any) {
          log.warn('challenge hit:', e?.message ?? e)
        }
        return
      }
      if (msg.type === 'certificate' && typeof msg.id === 'string' && typeof msg.sessionKey === 'string') {
        // The card is hers to answer; the desktop holds the site's request until this reply (or its own limit) arrives.
        const request = { sessionKey: msg.sessionKey, host: String(msg.host ?? '').slice(0, 260), name: String(msg.name ?? '').slice(0, 200) }
        void this.certificateAsk(request)
          .catch(() => false)
          .then((allow) => this.call('certificate_answer', { id: msg.id, allow }, 10_000))
          .catch(() => undefined)
        return
      }
      if (msg.type === 'input-rejected' && typeof msg.sessionKey === 'string') {
        if (this.watched.has(msg.sessionKey) && (msg.code === 'drag_unavailable' || msg.code === 'input_unavailable')) bus.publish({ type: 'browser.input-rejected', sessionKey: msg.sessionKey, code: msg.code, ...(msg.private === true ? { private: true } : {}) })
        return
      }
      if (msg.type === 'frame' && typeof msg.sessionKey === 'string') {
        const popup = msg.private === true ? undefined : livePopup(msg.popup)
        bus.publish({ type: 'browser.frame', sessionKey: msg.sessionKey, url: msg.url, title: msg.title, mime: msg.mime, data: msg.data, at: Date.now(), cursor: msg.private === true ? undefined : liveCursor(msg.cursor), ...(popup ? { popup } : {}), ...privateScope(msg), ...liveViewScope(msg), ...frameSize(msg), imageW: imageDimension(msg.imageW), imageH: imageDimension(msg.imageH) })
        return
      }
      if (msg.type === 'focus' && typeof msg.sessionKey === 'string') {
        if (this.held.has(msg.sessionKey)) bus.publish({ type: 'browser.focus', sessionKey: msg.sessionKey, editable: !!msg.editable, kind: FOCUS_KINDS.has(msg.kind) ? msg.kind : 'text', ...(msg.private === true ? { private: true } : {}) })
        return
      }
      if (msg.type === 'control' && typeof msg.sessionKey === 'string') {
        const controlId = leaseId(msg.controlId)
        if (msg.holder === 'person') this.personHolds(msg.sessionKey, REASONS.has(msg.reason) ? msg.reason : 'person', controlId)
        else if (msg.holder === 'agent') this.ended(msg.sessionKey, HOWS.has(msg.how) ? msg.how : 'unconfirmed', controlId, msg.source)
        return
      }
      if (msg.type === 'controls' && Array.isArray(msg.sessions)) {
        const sessions = msg.sessions.filter((x: any) => x && typeof x.sessionKey === 'string').map((x: any) => ({ sessionKey: x.sessionKey, reason: REASONS.has(x.reason) ? x.reason : 'person', controlId: leaseId(x.controlId) }))
        if (firstControlSync) { firstControlSync = false; this.recoverCompleted(msg.completed, sessions) }
        this.synced(sessions)
        return
      }
      const p = this.pending.get(msg.id)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error))
      else p.resolve(msg.result)
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.socket = undefined
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('El navegador interno se desconectó'))
      }
      this.pending.clear()
      // Nobody can give these back now; kept aside in case the desktop says they are still held once it is back.
      for (const [key, s] of this.held) {
        this.orphaned.set(key, { ...s, waiting: false })
        this.rememberEnd(key, { controlId: s.controlId, how: 'disconnected', consumed: !!this.handbacks.get(key)?.size })
      }
      this.held.clear()
      for (const waiters of [...this.handbacks.values()]) for (const w of [...waiters]) w('disconnected')
      for (const key of [...this.herTurns.keys()]) this.turnOver(key, 'ended')
      bus.publish({ type: 'browser.status', connected: false })
    })
    // Only now can the desktop's answers reach a waiting call. A desktop that (re)connects starts with none of Faro's
    // own services allowed (agent-browser.ts): it hears them only if there are any.
    this.sentOrigins = '[]'
    this.refreshOwnOrigins()
    for (const [sessionKey, drive] of this.watched) this.watch(sessionKey, true, drive)
    for (const hook of this.connectHooks) hook()
  }

  /** Tells the desktop Faro's own services it may open (only when they changed since it last heard). */
  refreshOwnOrigins() {
    if (!this.connected) return
    let origins: string[] = []
    try {
      origins = this.ownOrigins().filter((o) => /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(o))
    } catch {}
    const text = JSON.stringify(origins)
    if (text === this.sentOrigins) return
    this.sentOrigins = text
    this.socket!.send(JSON.stringify({ type: 'local', origins }))
  }

  call<T = any>(op: string, params: Record<string, unknown>, options: number | CallOptions = {}): Promise<T> {
    const opts = typeof options === 'number' ? { timeoutMs: options } : options
    const timeoutMs = opts.timeoutMs ?? 45_000
    // Stop (or the tool's time) ends the run: what its tool body still has to do (the rest of a batch of steps) reaches
    // the desktop no more. An operation already sent is not recalled.
    if (opts.signal?.aborted) return Promise.reject(opts.signal.reason ?? new Error('Detenido'))
    try {
      const collaboration = this.collaborationScope(op, params)
      // Callers/model arguments never supply their own transport lease.
      const { collaboration: _ignored, ...plain } = params
      params = { ...plain, ...(collaboration ? { collaboration } : {}) }
    } catch (error) { return Promise.reject(error) }
    if (!this.connected) {
      return Promise.reject(new Error('El navegador interno no está disponible: abre la app Faro en tu Mac.'))
    }
    // The agent's own page operations (never the handoff's quiet readings, which run while she holds the window).
    const key = params.sessionKey
    if (typeof key === 'string' && AGENT_OPS.has(op) && params.noReopen !== true) {
      const held = this.held.get(key)
      if (held && !held.waiting && handoffIdleMs(held.lastActivityAt) >= HANDOFF_EXPIRE_MS) {
        return this.release(key).then(() => this.call<T>(op, params, options))
      }
      if (this.unread.has(key) || held?.reason === 'person') {
        return this.afterHer(op, key, opts).then(async (reading) => {
          const result = await this.send<T>(op, params, timeoutMs)
          // Read only now: a reading that failed leaves the page as unknown to the agent as it was.
          if (reading) this.unread.delete(key)
          return result
        })
      }
    }
    return this.send<T>(op, params, timeoutMs)
  }

  private send<T>(op: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (!this.connected) return Promise.reject(new Error('El navegador interno se desconectó'))
    const requestId = id('brq')
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`El navegador tardó demasiado (${op})`))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timer })
      this.socket!.send(JSON.stringify({ id: requestId, op, params }))
    })
  }

  /** Ask the desktop app to stream (or stop streaming) frames of a session; `drive`: someone drives it from a live view. */
  watch(sessionKey: string, on: boolean, drive = false) {
    if (on) this.watched.set(sessionKey, drive)
    else this.watched.delete(sessionKey)
    if (this.connected) this.socket!.send(JSON.stringify({ type: 'watch', sessionKey, on, drive: on && drive }))
  }
}

function leaseId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{12,160}$/.test(value) ? value : undefined
}

function privateScope(scope: { private?: unknown; surfaceId?: unknown }) {
  return scope.private === true ? { private: true, ...(typeof scope.surfaceId === 'string' && scope.surfaceId.length <= 160 ? { surfaceId: scope.surfaceId } : {}) } : {}
}

const REASONS = new Set<ControlReason>(['handoff', 'person'])
const HOWS = new Set<HandbackHow>(['done', 'released', 'gone', 'verified'])
const END_SOURCES = new Set(['live', 'release', 'destroyed', 'verdict'])
const FOCUS_KINDS = new Set(['text', 'password', 'otp', 'email', 'tel', 'number', 'url', 'search'])
const STREAM_STATES = new Set(['opening', 'ready', 'loading', 'withheld', 'unavailable', 'error', 'private'])

function view(s: ControlState, now = Date.now()): ControlView {
  const { resumable: _r, reminded: _m, tasks: _t, stale: _s, ...rest } = s
  const idleMs = handoffIdleMs(s.lastActivityAt, now)
  const stale = Boolean(s.stale || isHandoffStale(s.lastActivityAt, now))
  return { ...rest, idleMs, stale }
}

/** The page's size in the frame (its CSS viewport), so a tap maps onto the window as it is. */
function frameSize(msg: any): { w?: number; h?: number; edit?: number[][] } {
  const w = Number(msg.w)
  const h = Number(msg.h)
  const out: { w?: number; h?: number; edit?: number[][] } = {}
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    out.w = Math.round(w)
    out.h = Math.round(h)
  }
  // Where the text fields are (fractions of the page): a tap there raises the phone's keyboard at once.
  if (Array.isArray(msg.edit))
    out.edit = msg.edit
      .slice(0, 40)
      .filter((r: unknown) => Array.isArray(r) && r.length === 4 && r.every((v) => typeof v === 'number' && Number.isFinite(v)))
      .map((r: number[]) => r.map((v) => Math.round(v * 1000) / 1000))
  return out
}

function imageDimension(value: unknown): number | undefined { return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 8192 ? value : undefined }
