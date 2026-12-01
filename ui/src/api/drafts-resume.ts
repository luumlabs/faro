/*
 * The replies in flight after a (re)connect. Deltas only reach whoever is listening when they are sent, so an app
 * that was away for part of a reply cannot rebuild it from what it kept plus what comes next: the middle is gone.
 * The server's `ready` carries every draft whole (server/src/api/live-drafts.ts) and they replace ours.
 *
 * Pure: no store, no socket (ui/test/drafts-resume.test.ts).
 */

export interface ResumedDraft {
  messageId?: string
  text: string
  reasoning: string
  tools: string[]
  note?: string
  retries?: number
  at?: number
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/**
 * Our drafts after `ready`. `server`: what `ready` carried, or undefined from a server that does not send drafts
 * (ours stay as they are). Otherwise the server's word is the only one:
 *  - a conversation it has a draft for shows exactly that draft;
 *  - one that is running without a draft (between two replies, or thinking) shows an empty one, never the tail of
 *    a reply that was saved while we were away;
 *  - one that is not running has none.
 * `skip`: conversations nobody watches (the background passes).
 */
export function resumeDrafts(
  local: Record<string, ResumedDraft>,
  server: unknown,
  running: readonly string[],
  now: number,
  skip: (conversationId: string) => boolean = () => false,
): Record<string, ResumedDraft> {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return local
  const sent = server as Record<string, any>
  const out: Record<string, ResumedDraft> = {}
  for (const id of new Set([...Object.keys(local), ...Object.keys(sent), ...running])) {
    if (skip(id)) continue
    const d = Object.hasOwn(sent, id) ? sent[id] : undefined
    if (d && typeof d === 'object' && typeof d.messageId === 'string') {
      out[id] = { messageId: d.messageId, text: str(d.text), reasoning: str(d.reasoning), tools: Array.isArray(d.tools) ? d.tools.filter((t: unknown): t is string => typeof t === 'string') : [], at: now }
    } else if (running.includes(id)) {
      out[id] = { text: '', reasoning: '', tools: [], at: local[id]?.at ?? now }
    }
  }
  return out
}
