import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { createAsk } from '../src/services/attention.ts'
import { closeAskWithHumanMessage } from '../src/services/ask-decisions.ts'
import { authenticationSafeWindow } from '../src/memory/authentication.ts'
import { chunkTranscript } from '../src/memory/reflect.ts'

function fixture(t: TestContext, content = 'IRISFAKE') {
  const dir = mkdtempSync(join(tmpdir(), 'faro-auth-card-control-'))
  const db = new Db(dir), at = new Date().toISOString()
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  db.insert('agents', { id: 'fixture-agent', name: 'Fixture', glyph: 'x', color: '#000', provider: 'test', model: 'test', created_at: at, updated_at: at })
  const conversations = new ConversationService(db, dir), chat = conversations.create('fixture-agent')
  const question = '¿Cuál es tu respuesta a la pregunta de seguridad para recuperar la cuenta?'
  const app: any = { db, conversations, activity: { add() {} }, notifications: { replace: () => [] }, runtime: { resume() {} } }
  const asked = conversations.add(chat.id, { role: 'assistant', content: '', toolCalls: [{ id: 'fixture-call', name: 'ask_person', arguments: JSON.stringify({ pregunta: question }) }] })
  const ask = createAsk(app, { agentId: 'fixture-agent', conversationId: chat.id, originConversationId: chat.id, question, options: [{ label: 'Responder', then: 'Espera la respuesta.' }, { label: 'Cancelar', then: 'Cancela esta recuperación.' }], origin: 'chat', tainted: false, foreground: true }).ask
  const human = conversations.add(chat.id, { role: 'user', source: 'mac', content })
  closeAskWithHumanMessage(app, ask.id, human.id)
  return { db, conversations, chat, human, asked }
}

for (const afterQuestion of [false, true]) test(`sealed authentication card keeps its answer out of learning when the question is only a tool call (cursor=${afterQuestion})`, t => {
  const f = fixture(t)
  const original = f.conversations.messages(f.chat.id, { includeHidden: true, ...(afterQuestion ? { afterSeq: f.asked.seq } : {}) })
  const safe = authenticationSafeWindow(f.db, f.chat.id, original)
  assert.ok(safe.every(m => !m.content.includes('IRISFAKE')))
  assert.ok(chunkTranscript(safe, { name: 'Fixture' }).every(c => !c.text.includes('IRISFAKE')))
  assert.equal(f.conversations.message(f.human.id)?.content, 'IRISFAKE')
})

test('a sealed authentication card preserves a human cancellation in learning', t => {
  const content = 'No quiero responder. Cancela la recuperación de la cuenta.'
  const f = fixture(t, content)
  const safe = authenticationSafeWindow(f.db, f.chat.id, f.conversations.messages(f.chat.id, { includeHidden: true }))
  assert.equal(safe.find(m => m.id === f.human.id)?.content, content)
  assert.equal(f.conversations.message(f.human.id)?.content, content)
})


test('a sealed visual card supplies authentication context without any assistant prose or ask tool call', t => {
  const f = fixture(t, 'IRISFAKE\nDespués organiza el informe con encabezados.')
  f.db.run('UPDATE messages SET tool_calls=NULL WHERE id=?', f.asked.id)
  const source = f.conversations.messages(f.chat.id, { afterSeq: f.asked.seq, includeHidden: true })
  const safe = authenticationSafeWindow(f.db, f.chat.id, source)
  const twice = authenticationSafeWindow(f.db, f.chat.id, safe)
  assert.doesNotMatch(JSON.stringify(twice), /IRISFAKE/)
  assert.match(JSON.stringify(twice), /Después organiza el informe con encabezados/)
  assert.match(f.conversations.message(f.human.id)!.content, /IRISFAKE/)
})
