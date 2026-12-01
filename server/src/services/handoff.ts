import type { App } from '../app.ts'
import { log } from '../util.ts'
import type { ControlState, HandbackHow } from './bridge.ts'
import { say } from '../i18n/index.ts'
import { challengeOutcomeText } from '../../../shared/challenge-session.ts'
import { retryOpen, verificationRetryNote } from './browser-verification.ts'
import { closeCodeWait, givenFor } from './codes.ts'
import { clearThreadNotices, listActiveHandoffs, publishHandoffsUpdated } from './native-view-state.ts'
import { expireStaleMacHandoffs } from '../tools/computer.ts'

export { listActiveHandoffs }

/*
 * What follows a browser handoff once it ends (services/bridge.ts keeps who holds each window):
 *  - its notice leaves her devices (the phone's Notification Center too), whatever ended it;
 *  - «Listo, sigue» with no browser_handoff call waiting any more (the wait ran out, Faro restarted, the run had
 *    stopped) still lets the agent go on: a turn of its own, as if she had said «sigue». Only for a window the agent
 *    asked for, or one she took and kept until a step of its run gave up waiting for it (she is told then, once, that
 *    Faro waits: a phone in her pocket). One she took while nothing waited has nothing to continue, and neither has
 *    a run she stopped;
 *  - a delegated task whose turn handed the window over (or was kept from it) waited for it, open: it goes on inside
 *    itself, in the dispatcher's queue, and if the window ends any other way it ends as its turn did
 *    (agents/dispatch.ts windowBack);
 *  - a verification she passed while she still held the window returns it by itself (`verified`: the challenge lease
 *    was watched from the outside, services/challenge-session.ts), and the agent goes on exactly as after her press.
 */

/** The notices of a handoff carry this thread: the phone opens the live view from them (api/notifications.ts). */
export const handoffThread = (conversationId: string) => `browser:${conversationId}`

export const RESUME_NOTE = '[Tu persona terminó en el navegador y pulsó «Listo, sigue». Sigue donde lo dejaste: lee la página con browser_snapshot antes de actuar.]'
/** The same continuation when nobody pressed anything: said as it happened. */
export const VERIFIED_NOTE = '[Tu persona pasó la verificación humana y Faro recuperó el navegador sin esperar a «Listo, sigue». Sigue donde lo dejaste: lee la página con browser_snapshot antes de actuar.]'

/** A code she gave under «Te toca» waits for its field (services/codes.ts): what the turn that goes on is told. */
export const CODE_GIVEN_NOTE = '[Tu persona te dio el código (no lo ves): ponlo con browser_code en el campo del código.]'

/** Its open notices leave every device (read): what it asked for is done or gone. */
export function clearHandoffNotices(app: Partial<Pick<App, 'db' | 'notifications'>>, conversationId: string, keep?: string) {
  clearThreadNotices(app, handoffThread(conversationId), keep)
}

/** Sweeps stale/expired Browser and Mac handoffs periodically without interrupting active human typing. */
export async function sweepStaleHandoffs(
  app: App,
  opts?: { now?: number; staleMs?: number; idleExpireMs?: number; expireMs?: number },
): Promise<{
  browser: { stale: string[]; expired: string[] }
  mac: { expired: boolean; staleMarked: boolean }
}> {
  const browser = app.bridge?.sweepStale
    ? await app.bridge.sweepStale(opts?.now, opts).catch(() => ({ stale: [], expired: [] }))
    : { stale: [], expired: [] }
  const mac = await expireStaleMacHandoffs(app, opts).catch(() => ({ expired: false, staleMarked: false }))
  if (opts?.now !== undefined && (browser.stale.length || browser.expired.length || mac.staleMarked || mac.expired)) {
    publishHandoffsUpdated(app, opts.now)
  }
  return { browser, mac }
}

export function wireHandoffs(app: App) {
  // A window a task's turn hands over, or is kept from, is that task's (a thread is shared by several tasks). Tests and
  // older embeddings wire this without delegated tasks: nothing waits for a window there.
  const dispatch = (app as Partial<Pick<App, 'dispatch'>>).dispatch
  app.bridge.taskOf = (sessionKey) => app.runtime.taskIn?.(sessionKey)
  app.bridge.onControlChange?.(() => {
    publishHandoffsUpdated(app)
  })
  app.bridge.onKept((state: ControlState) => {
    try {
      app.notifications.send({
        agentId: app.conversations.get(state.sessionKey).agentId,
        title: say('bridge.tienesElControl'),
        body: say('bridge.faroEsperaAQueLoDevuelvas'),
        urgency: 'high',
        conversationId: state.sessionKey,
        thread: handoffThread(state.sessionKey),
      })
    } catch (e: any) {
      log.warn('held browser notice:', e?.message ?? e)
    }
  })
  app.bridge.onEnded((state: ControlState, how: HandbackHow, waited: boolean) => {
    clearHandoffNotices(app, state.sessionKey)
    // The box for a code under its card goes with it (services/codes.ts).
    closeCodeWait(state.sessionKey)
    // Tests and older embeddings wire this without the challenge service: the ordinary handoff must keep working.
    const challenge = (app as Partial<Pick<App, 'challenge'>>).challenge
    if (how !== 'done' && how !== 'verified') {
      // The hold ended without «Listo, sigue» and without a passed verification: its lease closes unverified, and the
      // tasks that waited for it end as their turns did.
      void challenge?.cancel(state.sessionKey, how === 'released' ? 'stopped' : 'control_changed').catch(() => undefined)
      dispatch?.windowBack(state.sessionKey)
      return
    }
    // A run she stopped continues nothing, a task that waited for it neither: it ends as its turn did.
    if (!state.resumable) return void dispatch?.windowBack(state.sessionKey)
    // Tasks that waited for it go on in their own queue, whatever else runs in their thread meanwhile.
    const tasks = (state.tasks ?? []).length > 0
    if (!tasks && (waited || app.runtime.isRunning(state.sessionKey))) return
    try {
      app.conversations.get(state.sessionKey)
    } catch {
      return
    }
    const resume = (note: string) => {
      // Not the turn that heard it waiting: it goes on by itself.
      if (dispatch?.windowBack(state.sessionKey, note, waited ? [] : state.tasks)) return
      if (!waited && !app.runtime.isRunning(state.sessionKey)) app.runtime.resume(state.sessionKey, note, 'browser', false)
    }
    // A code she gave under the card waits for its field: the turn that goes on is told where it is (never the code).
    const code = givenFor(state.sessionKey)?.surface === 'browser' ? `\n${CODE_GIVEN_NOTE}` : ''
    const said = `${how === 'verified' ? VERIFIED_NOTE : RESUME_NOTE}${code}`
    const live = challenge?.lease(state.sessionKey)
    if (!live || !challenge) return resume(said)
    // Exact resumption: the lease knows the document and the human step; the verdict is read before the agent goes on.
    // Only `clear` unlocks the suspended step; `unknown`/`blocked` say so in the note the resumed turn reads first.
    void challenge
      .complete(state.sessionKey, { controlId: state.controlId })
      .then((result) => {
        const verdict = result.ok ? result.verdict : undefined
        // The site's generic rejection with her one retry still open: the resumed turn is told what is left to do.
        const code = verdict?.state === 'blocked' ? verdict.evidence.code : undefined
        const retry = !!code && !!result.lease && retryOpen({ app, agent: { id: result.lease.agentId } as any, conversationId: state.sessionKey }, result.lease.origin)
        const text = retry ? verificationRetryNote(code!) : challengeOutcomeText(verdict, state.site)
        resume(`${said}\n\n${text}${verdict && verdict.state !== 'clear' ? ' No des por hecho el paso suspendido: la verificación no está confirmada.' : ''}`)
      })
      // The probe itself failed: the resumed turn is told the verification is unconfirmed, never that it passed.
      .catch(() => resume(`${said}\n\n${challengeOutcomeText(undefined, state.site)}`))
  })
  // A held challenge that is passed beyond doubt gives the window back to the agent; she may still press it herself.
  ;(app as Partial<Pick<App, 'challenge'>>).challenge?.onCleared?.((lease) => app.bridge.returnVerified(lease.conversationId, lease.controlId, lease.id))
  // Faro restarted, or the desktop came back: a handoff notice for a window nobody holds any more goes.
  app.bridge.onSynced((held) => {
    try {
      const open = app.db.all<{ thread: string }>("SELECT DISTINCT thread FROM notifications WHERE thread LIKE 'browser:%' AND read = 0")
      for (const { thread } of open) {
        const key = thread.slice('browser:'.length)
        if (!held.includes(key)) clearHandoffNotices(app, key)
      }
    } catch (e: any) {
      log.warn('handoff notices:', e?.message ?? e)
    }
  })
}
