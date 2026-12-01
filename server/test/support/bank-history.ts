import type { App } from '../../src/app.ts'
import type { AgentMessage } from '../../src/agents/tasks.ts'

/*
 * An invented history laid on a database, for the bank-mark migration (services/bank-context.ts migrateBankProvenance):
 * every row with the moment it was written, in days from a fixed start, so that what it must mark is known before it
 * runs. Names, merchants and figures are invented.
 */

export const BASE = Date.parse('2026-09-01T00:00:00.000Z')
/** A moment of the invented history: `day` days (and `hour` hours) after its start. */
export const at = (day: number, hour = 0) => new Date(BASE + day * 86_400_000 + hour * 3_600_000).toISOString()

export function bankHistory(app: App) {
  const db = app.db
  let k = 0
  /** Her bank connected on `day` (a connection she keeps), and who she lets read what. */
  const connect = (day: number, grants: Record<string, 'transactions' | 'balances' | 'none'>) => {
    db.setSetting('banking.config', { connections: [{ provider: 'simplefin', connectedAt: at(day), syncedAt: at(day), attemptedAt: null, error: null, warnings: [] }], syncHours: 12 })
    db.setSetting('banking.grants', grants)
  }
  const chat = (agentId: string, day: number, o: { incognito?: boolean; kind?: 'chat' | 'task' } = {}) => {
    const c = app.conversations.create(agentId, o.kind ?? 'chat', '', !!o.incognito)
    db.run('UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?', at(day), at(day), c.id)
    return c.id
  }
  const said = (conversationId: string, when: string, m: Record<string, unknown>) => {
    const row = app.conversations.add(conversationId, { role: 'user', content: '', source: 'mac', ...m } as any)
    db.run('UPDATE messages SET created_at = ? WHERE id = ?', when, row.id)
    return row
  }
  /** Finanzas answered here as native Finanzas does (JSON): her movements (2) or her balances (1). */
  const reads = (conversationId: string, when: string, level: 1 | 2 = 2) =>
    said(conversationId, when, { role: 'tool', content: level === 2 ? '{"accounts":[{"id":"acc_1","name":"Cuenta","balance":1234.5}],"transactions":[{"amount":"-17.99","description":"Streaming Ficticio"}],"connections":[{"provider":"simplefin"}]}' : '{"accounts":[{"id":"acc_1","name":"Cuenta","balance":1234.5}],"connections":[{"provider":"simplefin"}]}', toolCallId: `f${++k}`, toolName: level === 2 ? 'finance_transactions' : 'finance_accounts', source: 'tool' })
  /** A memory learned in a chat at a moment, left as the word list left it: unmarked and for every agent unless `bank` or `own`. */
  const learned = (content: string, learner: string, conversationId: string, when: string, o: { kind?: string; bank?: number; own?: boolean; importance?: number } = {}) => {
    const m = app.memory.remember({ content, kind: o.kind ?? 'fact', importance: o.importance ?? 4, confidence: 0.9, learnedBy: learner, agentId: o.own ? learner : null, source: `reflection:${conversationId}`, origin: 'stated' })
    db.run('UPDATE memories SET bank = ?, agent_id = ?, audience = NULL, created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?', o.bank ?? 0, o.own ? learner : null, when, when, when, m.id)
    return m.id
  }
  const recalls = (conversationId: string, when: string, ids: string[]) => {
    const m = said(conversationId, when, { content: '¿Y eso?' })
    db.run('UPDATE messages SET recalled = ? WHERE id = ?', JSON.stringify(ids), m.id)
  }
  /** A turn whose <contexto> held `context` (what reached it on its own). */
  const turn = (conversationId: string, when: string, context: string, content = 'Sigue.') => said(conversationId, when, { content, context })
  const instruction = (id: string, text: string, conversationId: string | null, when: string, kind = 'note') =>
    db.insert('standing_instructions', { id, kind, text, quote: conversationId ? text.toLowerCase() : '', conversation_id: conversationId, created_at: when })
  /** The agent called one of its tools here (the call, then its receipt a second later). */
  const called = (conversationId: string, when: string, name: string, args: Record<string, unknown>, receipt: string) => {
    const id = `c${++k}`
    said(conversationId, when, { role: 'assistant', content: '', source: 'agent', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
    said(conversationId, new Date(Date.parse(when) + 1000).toISOString(), { role: 'tool', content: receipt, toolCallId: id, toolName: name, source: 'tool' })
  }
  /** A note from one agent to another written with agent_message in `conversationId` (its row, as the tool leaves it). */
  const note = (from: string, to: string, conversationId: string, when: string, body: string, bank = 0): AgentMessage => {
    called(conversationId, when, 'agent_message', { to: app.agents.get(to).name, text: body }, `Nota en el buzón de ${app.agents.get(to).name}; la verá en su próximo turno.`)
    const m = app.agentTasks.message({ from, to, type: 'inform', body, tainted: false, bank })
    const written = new Date(Date.parse(when) + 500).toISOString()
    db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', written, m.id)
    return { ...m, createdAt: written }
  }
  const mark = (table: string, id: string) => Number(db.get<{ bank: number }>(`SELECT bank FROM ${table} WHERE id = ?`, id)?.bank)
  return { connect, chat, said, reads, learned, recalls, turn, instruction, called, note, mark }
}
