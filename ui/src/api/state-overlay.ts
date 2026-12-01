/*
 * /api/state is built on the Mac at one instant and applied here some time later, over a socket and an HTTP request
 * that are not ordered against each other. An approval, a run or a «Te toca» that the socket delivered meanwhile was
 * overwritten by a snapshot that did not have it yet (and a finished run came back to life). The store keeps what
 * arrived while the request was in flight and lays it over the snapshot, in order. Pure, tested in node
 * (ui/test/estado-superpuesto.test.ts).
 */
import { applyControl, type ControlEntry } from './browser-control.ts'
import { applyCodeWait, type CodeWait } from './codes.ts'
import type { ActiveHandoff } from '../../../shared/handoffs.ts'
import type { TaskProgress, TaskProgressStatus } from '../../../shared/task-progress.ts'

const PROGRESS_STATUS = new Set<TaskProgressStatus>(['running', 'paused', 'stopped', 'done', 'failed'])

/** A task's progress as the interface draws it: the status known, every list and number clean; `undefined` for anything else. */
export function readProgress(raw: unknown): TaskProgress | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.status !== 'string' || !PROGRESS_STATUS.has(r.status as TaskProgressStatus)) return undefined
  const cleanList = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-8) : [])
  const cleanStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim() : undefined)
  const goal = cleanStr(r.goal)
  const lastVerified = cleanStr(r.lastVerified)
  const currentStep = cleanStr(r.currentStep)
  return {
    status: r.status as TaskProgressStatus,
    ...(goal ? { goal } : {}),
    done: cleanList(r.done),
    pending: cleanList(r.pending),
    ...(lastVerified ? { lastVerified } : {}),
    ...(currentStep ? { currentStep } : {}),
    steps: typeof r.steps === 'number' && Number.isFinite(r.steps) && r.steps >= 0 ? Math.trunc(r.steps) : 0,
    round: typeof r.round === 'number' && Number.isFinite(r.round) && r.round >= 1 ? Math.trunc(r.round) : 1,
    updatedAt: typeof r.updatedAt === 'string' && r.updatedAt ? r.updatedAt : new Date().toISOString(),
  }
}

/** A run that finished with no final progress of its own: what was running is done (or failed), or gone when it said nothing. */
export function settleRunning(map: Record<string, TaskProgress>, conversationId: string, errored: boolean): Record<string, TaskProgress> {
  const prev = map[conversationId]
  if (!prev || prev.status !== 'running') return map
  const hasDetails = !!(prev.goal || prev.done.length || prev.pending.length || prev.lastVerified)
  if (!hasDetails) {
    const next = { ...map }
    delete next[conversationId]
    return next
  }
  const { currentStep: _gone, ...rest } = prev
  return { ...map, [conversationId]: { ...rest, status: errored ? 'failed' : 'done', updatedAt: new Date().toISOString() } }
}

/** The events that change what a snapshot holds and can overtake it. */
export const OVERLAID = new Set([
  'approval.created',
  'approval.updated',
  'approval.decided',
  'run.started',
  'run.finished',
  'task.progress',
  'browser.control',
  'browser.status',
  'computer.control',
  'code.waiting',
  'handoffs.updated',
])

export interface Overlaid<A extends { id: string }> {
  approvals: A[]
  running: Record<string, string>
  control: Record<string, ControlEntry>
  macHeld?: string | null
  codes?: Record<string, CodeWait>
  handoffs?: ActiveHandoff[]
  taskProgress?: Record<string, TaskProgress>
}

export function overlayLive<A extends { id: string }>(base: Overlaid<A>, events: readonly any[], plain: (a: any) => A, isBackground: (conversationId: string) => boolean): Overlaid<A> {
  let { approvals, running, control, macHeld, codes, handoffs, taskProgress } = base
  for (const e of events) {
    switch (e?.type) {
      case 'approval.created':
        if (e.approval?.id) approvals = [plain(e.approval), ...approvals.filter((a) => a.id !== e.approval.id)]
        break
      case 'approval.decided':
        if (e.approval?.id) approvals = approvals.filter((a) => a.id !== e.approval.id)
        break
      case 'approval.updated':
        if (e.approval?.id && e.approval.status === 'pending') approvals = approvals.map((a) => (a.id === e.approval.id ? { ...a, ...plain(e.approval) } : a))
        break
      case 'run.started':
        if (typeof e.conversationId === 'string' && !isBackground(e.conversationId)) {
          running = { ...running, [e.conversationId]: e.agentId }
          if (taskProgress) {
            const started = readProgress(e.taskProgress)
            if (started) taskProgress = { ...taskProgress, [e.conversationId]: started }
            else if (e.conversationId in taskProgress) {
              const next = { ...taskProgress }
              delete next[e.conversationId]
              taskProgress = next
            }
          }
        }
        break
      case 'run.finished':
        if (typeof e.conversationId === 'string') {
          running = { ...running }
          delete running[e.conversationId]
          if (taskProgress && !isBackground(e.conversationId)) {
            const final = readProgress(e.taskProgress)
            if (final) taskProgress = { ...taskProgress, [e.conversationId]: final }
            else taskProgress = settleRunning(taskProgress, e.conversationId, !!e.error)
          }
        }
        break
      case 'task.progress':
        if (taskProgress && typeof e.conversationId === 'string' && !isBackground(e.conversationId)) {
          const parsed = readProgress(e.taskProgress)
          if (parsed) taskProgress = { ...taskProgress, [e.conversationId]: parsed }
        }
        break
      case 'browser.control':
        control = applyControl(control, e)
        break
      case 'browser.status':
        if (!e.connected) {
          control = {}
          if (handoffs) handoffs = handoffs.filter((h) => h.surface !== 'browser')
        }
        break
      case 'computer.control':
        if (macHeld !== undefined && typeof e.sessionKey === 'string') {
          if (e.holder === 'person') macHeld = e.sessionKey
          else if (macHeld === e.sessionKey) macHeld = null
        }
        break
      case 'code.waiting':
        if (codes) codes = applyCodeWait(codes, e)
        break
      case 'handoffs.updated':
        if (handoffs && Array.isArray(e.handoffs)) handoffs = e.handoffs as ActiveHandoff[]
        break
    }
  }
  return {
    approvals,
    running,
    control,
    ...(macHeld !== undefined ? { macHeld } : {}),
    ...(codes !== undefined ? { codes } : {}),
    ...(handoffs !== undefined ? { handoffs } : {}),
    ...(taskProgress !== undefined ? { taskProgress } : {}),
  }
}
