import type { FaroEvent } from '../bus.ts'
import { parseTaskProgress, type TaskProgress } from '../../../shared/task-progress.ts'

/** The reply being written in a conversation, as the apps build it from `message.delta` (ui/src/api/store.ts). */
export interface LiveDraft {
  messageId: string
  text: string
  reasoning: string
  tools: string[]
}

/** A draft is words on a screen, not a transcript: past this a reply that long keeps only its end for a late app. */
const MAX_CHARS = 400_000

/*
 * The replies in flight, kept so an app that connects in the middle of one gets it whole.
 *
 * Deltas are only ever sent to whoever is listening at that instant. A phone back from the background (or a window
 * whose socket dropped) used to go on appending new deltas to the text it had before, so the reply on screen had a
 * hole in it until `message.created` replaced it. `ready` now carries `snapshot()`: the app replaces its drafts with
 * these, and every delta after `ready` continues from the same text.
 *
 * Built from the same bus events the apps get, in the same way they build theirs, so both sides agree by construction.
 * Nothing is stored: a draft ends when its message is saved or its run finishes, and none survive a restart.
 */
export class LiveDrafts {
  private drafts = new Map<string, LiveDraft>()
  private progress = new Map<string, TaskProgress>()

  note(event: FaroEvent) {
    const e = event as Record<string, any>
    if (e.type === 'message.delta') {
      if (typeof e.conversationId !== 'string' || typeof e.messageId !== 'string') return
      let d = this.drafts.get(e.conversationId)
      if (!d || d.messageId !== e.messageId) {
        d = { messageId: e.messageId, text: '', reasoning: '', tools: [] }
        this.drafts.set(e.conversationId, d)
      }
      const delta = typeof e.delta === 'string' ? e.delta : ''
      if (e.kind === 'text') d.text = (d.text + delta).slice(-MAX_CHARS)
      else if (e.kind === 'reasoning') d.reasoning = (d.reasoning + delta).slice(-MAX_CHARS)
      else if (e.kind === 'tool_call') d.tools.push(delta)
    } else if (e.type === 'task.progress') {
      if (typeof e.conversationId !== 'string') return
      const parsed = parseTaskProgress(e.taskProgress)
      if (parsed) this.progress.set(e.conversationId, parsed)
    } else if (e.type === 'message.created') {
      const id = e.message?.conversationId
      if (typeof id === 'string' && this.drafts.get(id)?.messageId === e.message?.id) this.drafts.delete(id)
    } else if (e.type === 'run.finished' || e.type === 'run.started') {
      if (typeof e.conversationId === 'string') {
        this.drafts.delete(e.conversationId)
        if (e.type === 'run.finished') this.progress.delete(e.conversationId)
        else {
          const parsed = parseTaskProgress(e.taskProgress)
          if (parsed) this.progress.set(e.conversationId, parsed)
          else this.progress.delete(e.conversationId)
        }
      }
    }
  }

  /** What `ready` carries: one draft per conversation with a reply in flight (copies, safe to serialize). */
  snapshot(): Record<string, LiveDraft> {
    return Object.fromEntries([...this.drafts].map(([id, d]) => [id, { ...d, tools: [...d.tools] }]))
  }

  /** Live task progress per active conversation for reconnecting apps. */
  progressSnapshot(): Record<string, TaskProgress> {
    return Object.fromEntries([...this.progress].map(([id, p]) => [id, { ...p, done: [...p.done], pending: [...p.pending] }]))
  }
}
