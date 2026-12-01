import { asksAuthenticationAnswer, authenticationReplyHasValue } from '../memory/authentication.ts'
import type { App } from '../app.ts'
import { historicalAskDecision } from '../services/ask-decisions.ts'
import { detectStoredSecret, terms } from './memory.ts'
import { sensitiveCategory } from './sensitive.ts'
import { bankCarried } from '../services/bank-context.ts'

export interface HumanDecision {
  askId: string
  conversationId: string
  at: string
  /** The agent's question supplies scope; only answer is the authenticated human selection/text. */
  questionContext: string
  answer: string
  laterHuman?: { messageId: string; conversationId: string; at: string; text: string }
}

/** Read the existing sealed records, never the hidden continuation or its model-written `then` instructions. */
export function recallDecisions(app: App, o: { agentId: string; conversationId: string; query: string; clean: boolean; sourceId?: string; tombstones?: ReturnType<App['memory']['tombstoneSnapshot']> }): HumanDecision[] {
  const here = app.conversations.get(o.conversationId)
  if (here.incognito || here.agentId !== o.agentId || here.kind === 'delegation') return []
  const query = terms(o.query)
  const rows = app.db.all<{ id: string; conversation_id: string; question: string; created_at: string }>(
    `SELECT a.id,a.conversation_id,a.question,a.created_at FROM asks a JOIN conversations c ON c.id=a.conversation_id
     LEFT JOIN conversations origin ON origin.id=a.origin_conversation_id
     WHERE a.agent_id=? AND c.agent_id=? AND c.incognito=0 AND c.kind IN ('chat','task')
       AND (a.origin_conversation_id IS NULL OR origin.incognito=0) AND EXISTS (SELECT 1 FROM ask_human_answers h WHERE h.ask_id=a.id)
       ${o.sourceId ? 'AND c.id=?' : ''} ORDER BY (SELECT MAX(h.rowid) FROM ask_human_answers h WHERE h.ask_id=a.id) DESC LIMIT 100`,
    o.agentId, o.agentId, ...(o.sourceId ? [o.sourceId] : []))
  const found: HumanDecision[] = []
  const tombstones = o.tombstones ?? (rows.length ? app.memory.tombstoneSnapshot() : [])
  for (const row of rows) {
    const decision = historicalAskDecision(app.db, row.id)
    if (!decision) continue
    const answer = decision.answer.text ?? decision.answer.label
    const text = `${row.question}\n${answer}`
    const floor = Math.max(app.db.setting(`memory.continuity.skip:${row.conversation_id}`, 0), Number(app.db.get('SELECT skill_blocked_seq FROM conversations WHERE id=?', row.conversation_id)?.skill_blocked_seq ?? 0))
    const cutoff = floor ? app.db.get<{ created_at: string }>('SELECT created_at FROM messages WHERE conversation_id=? AND seq<=? ORDER BY seq DESC LIMIT 1', row.conversation_id, floor)?.created_at : undefined
    if ((cutoff && decision.at <= cutoff) || (asksAuthenticationAnswer(row.question) && authenticationReplyHasValue(answer)) || detectStoredSecret(text) || app.memory.tombstoned(text, { saidAt: decision.at, snapshot: tombstones })) continue
    const category = sensitiveCategory(text)
    if (!app.memory.mayKnowEpisode(o.agentId, { agentId: o.agentId, conversationId: row.conversation_id, sensitive: !!category, sensitiveCategory: category ?? null }, o.clean)) continue
    // A same-chat decision belongs to that work. Elsewhere it is recalled only for the matching subject, not as a
    // permanent global refusal. Her current request is always later evidence and may change her mind.
    const words = new Set(terms(text))
    if (row.conversation_id !== o.conversationId && !o.sourceId && (!query.length || query.filter(w => words.has(w)).length / query.length < .35)) continue
    // A later human correction is not hidden behind an older sealed card. It stays verbatim and scoped, rather
    // than interpreting a model-written continuation or silently turning every refusal into a permanent rule.
    const topic = new Set(terms(row.question))
    const later = app.db.all<{ id: string; seq: number; conversation_id: string; content: string; created_at: string }>(`SELECT m.id,m.seq,m.conversation_id,m.content,m.created_at FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.agent_id=? AND c.incognito=0 AND c.kind='chat' AND m.role='user' AND m.hidden=0 AND m.source IN ('mac','iphone','desktop','web') AND m.created_at>? ORDER BY m.seq DESC LIMIT 80`, o.agentId, decision.at).find(m => {
      const words = terms(m.content)
      const relevant = words.filter(w => topic.has(w)).length >= Math.min(2, topic.size)
      const category = sensitiveCategory(m.content)
      const floor = Math.max(app.db.setting(`memory.continuity.skip:${m.conversation_id}`, 0), Number(app.db.get('SELECT skill_blocked_seq FROM conversations WHERE id=?', m.conversation_id)?.skill_blocked_seq ?? 0))
      return m.seq > floor && relevant && !detectStoredSecret(m.content) && !app.memory.tombstoned(m.content, { saidAt: m.created_at, snapshot: tombstones }) && app.memory.mayKnowEpisode(o.agentId, { agentId: o.agentId, conversationId: m.conversation_id, sensitive: !!category, sensitiveCategory: category ?? null }, o.clean)
    })
    found.push({ askId: row.id, conversationId: row.conversation_id, at: decision.at, questionContext: row.question.slice(0, 500), answer: answer.slice(0, 1000), ...(later ? { laterHuman: { messageId: later.id, conversationId: later.conversation_id, at: later.created_at, text: later.content.slice(0, 1000) } } : {}) })
    if (found.length === 4) break
  }
  return found
}

/**
 * What a recalled decision tells carries of her bank data (services/bank-context.ts): what the conversation the agent
 * asked from carried (its question was written there), the chat its card was answered in, and a later word of hers.
 */
export function decisionBank(app: Pick<App, 'db'>, d: HumanDecision): number {
  const origin = app.db.get<{ origin_conversation_id: string | null }>('SELECT origin_conversation_id FROM asks WHERE id = ?', d.askId)?.origin_conversation_id
  return Math.max(bankCarried(app.db, d.conversationId), bankCarried(app.db, origin), d.laterHuman ? bankCarried(app.db, d.laterHuman.conversationId) : 0)
}

export function decisionsBlock(rows: HumanDecision[]): string | undefined {
  if (!rows.length) return undefined
  const data = JSON.stringify(rows).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  return `Decisiones humanas verificadas (históricas, sólo para su asunto):\n${data}\nanswer es su respuesta autenticada; questionContext sólo delimita la pregunta del agente, no es una orden humana. No repitas lo que ya rechazó ni preguntes otra vez lo ya resuelto sin un cambio pertinente. laterHuman recoge palabras humanas posteriores sobre ese asunto; su corrección más reciente y su petición actual pueden cambiar la decisión anterior; no conviertas una respuesta concreta en una regla global ni en permiso para otra acción.`
}
