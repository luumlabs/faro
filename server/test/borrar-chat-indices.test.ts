import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLEAR_CONTINUITY, CLEAR_RECALL, ConversationService, DERIVED_FROM_CHAT } from '../src/agents/conversations.ts'
import { Db } from '../src/db.ts'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-borrar-'))
  const db = new Db(dir)
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  return { dir, db, conversations: new ConversationService(db, dir) }
}

test('deleting a chat looks for what other chats took from it through the indexes, not by reading every message', () => {
  const { dir, db, conversations } = setup()
  try {
    const check = () => {
      for (const [sql, indexes] of [
        [DERIVED_FROM_CHAT, ['messages_with_context', 'messages_recalled_chat']],
        [CLEAR_CONTINUITY, ['messages_with_context']],
        [CLEAR_RECALL, ['messages_recalled_chat']],
      ] as const) {
        const p = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...Array(sql.split('?').length - 1).fill('%x%')).map((r) => r.detail).join('\n')
        for (const index of indexes) assert.match(p, new RegExp(`USING (?:COVERING )?INDEX ${index}\\b`), p)
        // The general conversation index contains every message too; using any index is not enough.
        const full = p.split('\n').filter((line) => /(?:SCAN|SEARCH) messages\b/.test(line) && !/USING (?:COVERING )?INDEX messages_(?:with_context|recalled_chat)\b/.test(line))
        assert.deepEqual(full, [], `a full read of messages in:\n${p}`)
      }
    }
    check()
    const chat = conversations.create('agt_1')
    db.tx(() => {
      for (let i = 0; i < 1000; i++) conversations.add(chat.id, { role: 'user', content: 'An unrelated message', source: 'app' })
    })
    conversations.add(chat.id, { role: 'user', content: 'Continue', context: 'Continuidad entre tus chats: x', source: 'app' })
    conversations.add(chat.id, { role: 'tool', content: 'x', toolName: 'conversation_recall', source: 'tool' })
    check()
    db.raw.exec('ANALYZE')
    check()
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deleting a chat still clears what other chats took from it, and nothing else', () => {
  const { dir, db, conversations } = setup()
  try {
    const gone = conversations.create('agt_1')
    const other = conversations.create('agt_1')
    const decisions = conversations.create('agt_1')
    const untouched = conversations.create('agt_1')
    const mine = `"conversationId":"${gone.id}"`
    const recall = conversations.add(other.id, { role: 'tool', content: `Ayer: ${mine} hablamos de X`, toolCallId: 'c', toolName: 'conversation_recall', source: 'tool' })
    const unrelated = conversations.add(other.id, { role: 'tool', content: 'Ayer: "conversationId":"otro" hablamos de Y', toolCallId: 'd', toolName: 'conversation_recall', source: 'tool' })
    const said = conversations.add(other.id, { role: 'user', content: 'hola', source: 'app' })
    conversations.updateMessage(said.id, { context: `Continuidad entre tus chats:\n${mine} algo` })
    const plain = conversations.add(other.id, { role: 'user', content: 'otra', source: 'app' })
    conversations.updateMessage(plain.id, { context: 'Hoy es lunes' })
    conversations.update(other.id, { summary: 'resumen con lo de X' })
    const decision = conversations.add(decisions.id, { role: 'user', content: 'Continuar', context: `Decisiones humanas verificadas:\n${mine} una elección`, source: 'app' })
    conversations.update(decisions.id, { summary: 'resumen de aquella elección' })
    conversations.add(untouched.id, { role: 'user', content: 'Hola', context: 'Decisiones humanas verificadas:\n"conversationId":"otro" otra elección', source: 'app' })
    conversations.update(untouched.id, { summary: 'resumen sin lo de X' })
    db.run('UPDATE conversations SET memory_snapshot = ? WHERE id IN (?, ?)', 'memoria con lo de X', other.id, decisions.id)
    db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', 'memoria sin lo de X', untouched.id)
    const derived = db.all<{ conversation_id: string }>(DERIVED_FROM_CHAT, `%${mine}%`, `%${mine}%`).map(r => r.conversation_id)
    assert.deepEqual(derived.sort(), [other.id, decisions.id].sort(), 'one result per affected chat, even through both indexes')
    conversations.delete(gone.id)
    const ctx = (id: string) => db.get<{ context: string; content: string }>('SELECT context, content FROM messages WHERE id = ?', id)!
    assert.equal(ctx(recall.id).content, '(Conversación de origen eliminada)')
    assert.match(ctx(unrelated.id).content, /hablamos de Y/)
    assert.equal(ctx(said.id).context, '')
    assert.equal(ctx(plain.id).context, 'Hoy es lunes')
    assert.equal(ctx(decision.id).context, '')
    assert.equal(conversations.get(other.id).summary, '')
    assert.equal(conversations.get(decisions.id).summary, '')
    assert.equal(conversations.get(untouched.id).summary, 'resumen sin lo de X')
    assert.deepEqual(db.all<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id IN (?, ?)', other.id, decisions.id).map(r => r.memory_snapshot), ['', ''])
    assert.equal(db.get('SELECT memory_snapshot FROM conversations WHERE id = ?', untouched.id)?.memory_snapshot, 'memoria sin lo de X')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
