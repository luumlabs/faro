/**
 * Compact persistent progress for a multi-step conversation or long task (C3).
 *
 * Shared between backend (`server/src/agents/runtime.ts`, `conversations.ts`, `memory/reflect.ts`)
 * and frontend (`ui/src/chat/WorkLine.tsx`, `Thread.tsx`) so resumed turns, compacted history,
 * and live UI indicators agree on the exact fields without prompt bloat.
 */

/**
 * Where a task stands. `paused`: it was interrupted (Faro closed, her screen locked: she is to say «sigue») or, for a
 * moment, what she decided on one of its steps waits for the turn that takes it in; `stopped`: at its step ceiling or by
 * her. A run that goes on with a task is `running` whatever state the task was stored in.
 */
export type TaskProgressStatus = 'running' | 'paused' | 'stopped' | 'done' | 'failed'

export interface TaskProgress {
  status: TaskProgressStatus
  /** Short task objective (capped, human-readable). */
  goal?: string
  /** Recent completed steps (capped, human-readable). */
  done: string[]
  /** Steps that wait for something (capped): each is a `pendingItem`, read back with `readPending`. */
  pending: string[]
  /** Last step that showed an effect (`effect: 'observed'`): never set for one that merely returned without error. */
  lastVerified?: string
  /** Step currently executing right now, if any. */
  currentStep?: string
  /** Total tool steps observed for this task across rounds. */
  steps: number
  /** Current round (1-based). */
  round: number
  /** ISO timestamp of the latest update. */
  updatedAt: string
}

const VALID_STATUS = new Set<string>(['running', 'paused', 'stopped', 'done', 'failed'])
const MAX_DONE = 8
const MAX_PENDING = 8

/**
 * What a pending step waits for: a result to check (`verify`), her yes or no (`approval`), a step cut while it acted
 * and may have gone through (`check`), or one cut while it only read (`resume`).
 */
export type PendingKind = 'verify' | 'approval' | 'check' | 'resume'

/** The longest step title a pending item carries (its kind rides in front of it). */
const PENDING_TITLE_MAX = 100

const PENDING_KIND = /^(verify|approval|check|resume):/

/** A step's title as a pending item keeps it: on one line and not longer than the item allows. */
export function pendingTitle(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim()
  return clean.length <= PENDING_TITLE_MAX ? clean : `${clean.slice(0, PENDING_TITLE_MAX).trimEnd()}…`
}

/**
 * A pending item is stored as one string, «kind:title», so that every reader of `pending` (and what an earlier build
 * stored) keeps working. The words around the title are never stored: she reads them in her language (the app words
 * each kind with t()) and the model in Spanish (formatTaskProgressIndex).
 */
export function pendingItem(kind: PendingKind, title: string): string {
  return `${kind}:${pendingTitle(title)}`
}

/** An item of `pending` as its kind and title; an item stored without a kind (an earlier build) is only a title. */
export function readPending(item: string): { kind?: PendingKind; title: string } {
  const kind = PENDING_KIND.exec(item)?.[1] as PendingKind | undefined
  return kind ? { kind, title: item.slice(kind.length + 1).trim() } : { title: item }
}

function clipText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

function cleanList(items: unknown, maxItems: number, maxItemChars: number): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const item of items) {
    const clean = clipText(item, maxItemChars)
    if (!clean || out[out.length - 1] === clean) continue
    out.push(clean)
  }
  return out.slice(-maxItems)
}

/** Bounds and normalizes a `TaskProgress` snapshot before storage or transport. */
export function normalizeTaskProgress(p: TaskProgress): TaskProgress {
  const status: TaskProgressStatus = VALID_STATUS.has(p.status) ? p.status : 'running'
  const goal = clipText(p.goal, 140)
  const lastVerified = clipText(p.lastVerified, 140)
  const currentStep = clipText(p.currentStep, 140)
  return {
    status,
    ...(goal ? { goal } : {}),
    done: cleanList(p.done, MAX_DONE, 120),
    pending: cleanList(p.pending, MAX_PENDING, 120),
    ...(lastVerified ? { lastVerified } : {}),
    ...(currentStep ? { currentStep } : {}),
    steps: Number.isFinite(p.steps) && p.steps >= 0 ? Math.trunc(p.steps) : 0,
    round: Number.isFinite(p.round) && p.round >= 1 ? Math.trunc(p.round) : 1,
    updatedAt: typeof p.updatedAt === 'string' && p.updatedAt ? p.updatedAt : new Date().toISOString(),
  }
}

/** Parses a persisted JSON string or object into a validated `TaskProgress`, or undefined if empty/invalid. */
export function parseTaskProgress(raw: unknown): TaskProgress | undefined {
  if (!raw) return undefined
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
  const rec = obj as Record<string, unknown>
  if (typeof rec.status !== 'string' || !VALID_STATUS.has(rec.status)) return undefined
  return normalizeTaskProgress({
    status: rec.status as TaskProgressStatus,
    goal: typeof rec.goal === 'string' ? rec.goal : undefined,
    done: Array.isArray(rec.done) ? rec.done.map(String) : [],
    pending: Array.isArray(rec.pending) ? rec.pending.map(String) : [],
    lastVerified: typeof rec.lastVerified === 'string' ? rec.lastVerified : undefined,
    currentStep: typeof rec.currentStep === 'string' ? rec.currentStep : undefined,
    steps: typeof rec.steps === 'number' ? rec.steps : 0,
    round: typeof rec.round === 'number' ? rec.round : 1,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
  })
}

/** What the model reads for each kind of pending step (it reads Spanish; she reads her own language in the app). */
const PENDING_WORDS: Record<PendingKind, string> = { verify: 'Verificar', approval: 'Esperando aprobación', check: 'Comprobar si se completó', resume: 'Retomar' }

/**
 * Formats `TaskProgress` as a minimal compact index for the summary that compacts a chat and for the `<contexto>` of a
 * turn that goes on with an open task: facts about where the task is, never an order.
 */
export function formatTaskProgressIndex(p: TaskProgress | undefined): string {
  if (!p) return ''
  const norm = normalizeTaskProgress(p)
  if (!norm.steps && !norm.done.length && !norm.pending.length && !norm.lastVerified && !norm.currentStep) return ''
  const lines = [`Progreso de la tarea (estado: ${norm.status}, pasos: ${norm.steps}, ronda: ${norm.round}):`]
  if (norm.goal) lines.push(`- Objetivo: ${norm.goal}`)
  if (norm.done.length) lines.push(`- Hecho: ${norm.done.join(' · ')}`)
  if (norm.lastVerified) lines.push(`- Último paso verificado: ${norm.lastVerified}`)
  if (norm.currentStep) lines.push(`- Paso actual: ${norm.currentStep}`)
  if (norm.pending.length) {
    const words = norm.pending.map((item) => {
      const { kind, title } = readPending(item)
      return kind ? `${PENDING_WORDS[kind]}: ${title}` : title
    })
    lines.push(`- Pendiente: ${words.join(' · ')}`)
  }
  return lines.join('\n')
}

/**
 * The index of a task that is done, as `formatTaskProgressIndex` wrote it into a stored `<contexto>`: it says nothing
 * about the turn that follows. Builds before the audit stored one in every message of a compacted chat.
 */
const CLOSED_INDEX = /^Progreso de la tarea \(estado: done[^\n]*\n(?:- (?:Objetivo|Hecho|Último paso verificado|Paso actual|Pendiente): [^\n]*\n?)*/gm

/** A stored `<contexto>` without the index of a finished task. */
export function withoutClosedProgress(context: string): string {
  return context.includes('Progreso de la tarea (estado: done') ? context.replace(CLOSED_INDEX, '') : context
}

/**
 * The state of a task without any of its words (goal, steps): what a list of chats may carry for a chat that keeps
 * nothing, such as an incognito one.
 */
export function progressWithoutWords(p: TaskProgress): TaskProgress {
  return { status: p.status, done: [], pending: [], steps: p.steps, round: p.round, updatedAt: p.updatedAt }
}
