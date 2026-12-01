import type { App } from '../app.ts'
import type { RememberInput } from './memory.ts'
import { quotedFrom, detectStoredSecret } from './memory.ts'
import { herWord } from '../../../shared/her-words.ts'
import type { Message } from '../agents/conversations.ts'
const DERIVED_TOOLS = new Set(['memory_search', 'memory_about', 'memory_remember', 'memory_update', 'conversation_recall', 'agent_note', 'skill_view', 'skill_manage', 'skills_list', 'task_list'])
const directWords = (m: Message) => herWord(m) && ['mac', 'iphone', 'desktop', 'web'].includes(m.source)

export interface MemorySource {
  /** Actual words supporting the claim, never a model-written paraphrase presented as a quote. */
  evidence?: string
  source_message_id?: string
}

/** A source is evidence, not permission. Missing/invalid support leaves autonomous inference available. */
export function memoryProvenance(app: App, conversationId: string, content: string, source: MemorySource): Pick<RememberInput, 'origin' | 'source' | 'evidence' | 'sourceMessageId' | 'saidAt'> {
  const inferred = { source: conversationId, origin: 'inferred' as const, evidence: null, sourceMessageId: null, saidAt: null }
  const quote = source.evidence?.trim() || content
  if (detectStoredSecret(quote)) return inferred
  const rows = source.source_message_id
    ? [app.conversations.message(source.source_message_id)].filter(m => m?.conversationId === conversationId)
    : app.db.all<{ id: string }>("SELECT id FROM messages WHERE conversation_id=? AND role='user' AND hidden=0 AND source IN ('mac','iphone','desktop','web') ORDER BY seq DESC", conversationId).map(r => app.conversations.message(r.id))
  const human = rows.find(m => m && directWords(m) && quotedFrom(quote, [m.content]))
  if (human) return { source: conversationId, origin: 'stated', evidence: quote, sourceMessageId: human.id, saidAt: human.createdAt }
  // A tool result proves what was observed, not that the requested outcome succeeded. Its identity is retained;
  // it never becomes a human statement, including when the latest person asked Faro to perform the action.
  if (!source.source_message_id) {
    const seen = app.db.get<{ id: string }>("SELECT id FROM messages WHERE conversation_id=? AND role='tool' AND instr(content,?)>0 ORDER BY seq DESC LIMIT 1", conversationId, quote)
    if (seen) rows.push(app.conversations.message(seen.id))
  }
  const observation = rows.find(m => m?.role === 'tool' && !!m.toolName && !DERIVED_TOOLS.has(m.toolName) && quotedFrom(quote, [m.content]))
  if (observation) return { source: conversationId, origin: 'observed', evidence: source.evidence?.trim() || null, sourceMessageId: observation.id, saidAt: observation.createdAt }
  return inferred
}
