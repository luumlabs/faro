import type { ToolContext } from '../tools/types.ts'
import { noteProtectedAccess } from './health.ts'
import type { ProtectedEndpoint, ProtectedScope } from '../../../shared/protected-access.ts'

type Engine = { info: { protectedAccess?: { installed: boolean; endpoint?: ProtectedEndpoint } }; call<T>(cmd: string, args: Record<string, unknown>, timeout: number): Promise<T>; cancel(reason: string, session?: string): void }
type Scope = { value: ProtectedScope; engine: Engine; close(): void; stopped: boolean }
type Run = Pick<ToolContext, 'conversationId' | 'runId'>
const scopes = new Map<string, Scope>()
const queues = new WeakMap<Engine, Promise<unknown>>()
const keyFor = (run: Run) => `${run.conversationId}/${run.runId}`

/** Tool execution IDs are per turn. The public run.finished event closes the conversation queue. */
export function releaseProtectedScope(run: Run) {
  scopes.get(keyFor(run))?.close()
}

function scopeFor(ctx: ToolContext, engine: Engine, endpoint: ProtectedEndpoint): Scope {
  const key = keyFor(ctx)
  const old = scopes.get(key)
  if (old?.engine === engine && old.value.endpoint.path === endpoint.path) return old
  old?.close()
  const value: ProtectedScope = { endpoint, runId: ctx.runId, conversationId: ctx.conversationId }
  const scope: Scope = { value, engine, stopped: false, close }
  function close() {
    if (scope.stopped) return
    scope.stopped = true
    if (scopes.get(key) === scope) scopes.delete(key)
    // Desktop revocation is out of band: it does not wait behind native work.
    void ctx.app.bridge.call('protected_revoke', { ...value }, 5000).catch(() => undefined)
    void engine.call('protected_end', { session: ctx.runId }, 5000).catch(() => undefined)
  }
  scopes.set(key, scope)
  return scope
}

/**
 * How a native step went, for the health board: a step done went through the protection; the helper answers
 * `protected_unavailable` (why in `info.reason`) when the protection refused it on an unlocked Mac. Only `service`
 * (its service could not be reached, verified or did not admit the helper) is the protection failing, and reinstalling
 * it is what fixes that. A grant from the Faro app that was missing or lapsed, the protection still releasing the Mac,
 * or any other failure says nothing of it.
 */
function noteOutcome(ctx: ToolContext, error?: unknown) {
  if (!ctx.app?.db) return
  if (error === undefined) return noteProtectedAccess(ctx.app.db, 'through')
  const { code, info } = error as { code?: unknown; info?: { reason?: unknown } }
  if (code === 'protected_unavailable' && info?.reason === 'service') noteProtectedAccess(ctx.app.db, 'refused')
}

/** Grant and native dispatch share one queue; concurrent reads cannot steal another run's scope. */
export function inProtectedScope<T>(ctx: ToolContext, engine: Engine, operation: (metadata: Record<string, unknown>) => Promise<T>): Promise<T> {
  const access = engine.info.protectedAccess
  if (!access?.installed) {
    if (ctx.app?.db) noteProtectedAccess(ctx.app.db, 'gone')
    return operation({})
  }
  const next = (queues.get(engine) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('Stopped')
    if (!access.endpoint) throw new Error('El componente de acceso protegido no pudo verificar Faro. Revisa su estado en esta Mac.')
    const scope = scopeFor(ctx, engine, access.endpoint)
    if (scope.stopped) throw new Error('This task has ended')
    ctx.signal.addEventListener('abort', scope.close, { once: true })
    let heartbeat: ReturnType<typeof setInterval> | undefined
    try {
      await ctx.app.bridge.call('protected_scope', { ...scope.value }, 6000)
      if (scope.stopped || ctx.signal.aborted) throw ctx.signal.reason ?? new Error('This task has ended')
      heartbeat = setInterval(() => {
        if (scope.stopped) return
        void ctx.app.bridge.call('protected_scope', { ...scope.value }, 5000).catch(() => { scope.close(); engine.cancel('protected_access_lost', ctx.runId) })
      }, 10_000)
      try {
        const result = await operation({ _protected: { runId: ctx.runId, conversationId: ctx.conversationId } })
        noteOutcome(ctx)
        return result
      } catch (error) {
        noteOutcome(ctx, error)
        throw error
      }
    } finally {
      clearInterval(heartbeat)
      ctx.signal.removeEventListener('abort', scope.close)
    }
  })
  queues.set(engine, next)
  void next.finally(() => { if (queues.get(engine) === next) queues.delete(engine) }).catch(() => undefined)
  return next
}
