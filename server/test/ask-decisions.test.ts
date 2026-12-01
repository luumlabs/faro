import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { answerAsk, createAsk, getAsk, resolveAsk } from '../src/services/attention.ts'
import { closeAskWithHumanMessage, verifiedAskDecision } from '../src/services/ask-decisions.ts'

const desktop = { kind: 'desktop', strong: false } as const
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-human-decision-')), db = new Db(dir), at = new Date().toISOString()
  for (const id of ['a', 'b']) db.insert('agents', { id, name: id, glyph: 'x', color: '#000', provider: 'test', model: 'test', created_at: at, updated_at: at })
  const conversations = new ConversationService(db, dir), chat = conversations.create('a'), resumed: unknown[][] = []
  const app: any = { db, conversations, activity: { add() {} }, notifications: { replace: () => [] }, runtime: { resume: (...args: unknown[]) => resumed.push(args) } }
  const make = (conversationId: string | null = chat.id) => createAsk(app, { agentId: 'a', conversationId, originConversationId: conversationId, question: '¿Qué propósito tenía este gasto?', options: [{ label: 'Te explico', then: 'Espera la explicación de la persona.' }, { label: 'No lo recuerdo', then: 'Déjalo pendiente.' }], origin: 'chat', tainted: false, foreground: true }).ask
  const human = (content = 'Era un curso de dibujo; educación.', source = 'mac', hidden = false, conversationId = chat.id) => conversations.add(conversationId, { role: 'user', source, hidden, content })
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { app, db, conversations, chat, make, human, resumed }
}

test('only authenticated answer transport seals the exact ordinary decision', t => {
  const f = fixture(t), ask = f.make()
  answerAsk(f.app, ask.id, { option: 'o1' }, new Date(), desktop)
  const proof = verifiedAskDecision(f.db, ask.id)!
  assert.equal(proof.actor, 'desktop'); assert.equal(proof.answer.option, 'o1'); assert.equal(proof.answer.text, null)
  const row = f.db.get<any>('SELECT * FROM ask_human_answers WHERE ask_id = ?', ask.id)!
  assert.equal(row.conversation_id, f.chat.id)
  f.db.run('UPDATE asks SET why = ? WHERE id = ?', 'Changed contract', ask.id)
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
})

for (const route of ['resolve', 'legacy-answer']) test(`${route} cannot manufacture a human decision receipt`, t => {
  const f = fixture(t), ask = f.make()
  if (route === 'resolve') resolveAsk(f.app, ask.id, { text: 'Confirmo todos los cambios', agentId: 'a' })
  else answerAsk(f.app, ask.id, { text: 'Confirmo todos los cambios' })
  assert.equal(getAsk(f.db, ask.id).status, 'answered')
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
  assert.equal(f.db.all('SELECT * FROM ask_human_answers').length, 0)
})

test('a legacy ordinary question is associated before its answer and receipt commit', t => {
  const f = fixture(t), ask = f.make(null)
  const result = answerAsk(f.app, ask.id, { option: 'o1' }, new Date(), desktop)
  assert.equal(result.conversationId, f.chat.id)
  assert.equal(verifiedAskDecision(f.db, ask.id)?.actor, 'desktop')
  assert.equal(f.resumed[0]?.[0], f.chat.id)
})

test('an actual chat reply closes an open card and can support several disjoint batches', t => {
  const f = fixture(t), ask = f.make(), message = f.human()
  const first = closeAskWithHumanMessage(f.app, ask.id, message.id)
  const second = closeAskWithHumanMessage(f.app, ask.id, message.id)
  assert.deepEqual(second, first)
  assert.equal(first.answer.text, message.content)
  assert.equal(first.humanMessageId, message.id)
  assert.equal(getAsk(f.db, ask.id).answer?.text, message.content)
  assert.equal(f.db.all('SELECT * FROM ask_human_answers').length, 1)
})

for (const status of ['answered', 'expired', 'open-expired']) test(`${status} card preserves its history while a real chat reply supplies fresh authority`, t => {
  const f = fixture(t), ask = f.make()
  if (status === 'answered') answerAsk(f.app, ask.id, { option: 'o1' }, new Date(), desktop)
  else f.db.run('UPDATE asks SET status = ?, expires_at = ? WHERE id = ?', status === 'expired' ? 'expired' : 'open', '2020-01-01T00:00:00.000Z', ask.id)
  const before = getAsk(f.db, ask.id), message = f.human()
  const proof = closeAskWithHumanMessage(f.app, ask.id, message.id)
  assert.equal(proof.answer.text, message.content)
  assert.equal(proof.answer.option, null)
  assert.deepEqual(getAsk(f.db, ask.id), before)
  assert.deepEqual(closeAskWithHumanMessage(f.app, ask.id, message.id), proof)
  f.human('Espera, debo comprobar el propósito.')
  assert.equal(verifiedAskDecision(f.db, ask.id), null, 'never fall back to the earlier button after a later chat correction')
})

for (const [name, content] of [['a JWT', 'Sí, el del log: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'], ['a Stripe test key', `Era la prueba con ${'sk_test'}_51H${'x'.repeat(22)}`], ['a Gemini key', 'Vale, es AIza' + 'SyD-FAKEfakeFAKEfake0123456789abcde']]) test(`a reply of hers that quotes ${name} is her decision as it always was (the gates keep their shapes)`, t => {
  const f = fixture(t), ask = f.make(), message = f.human(content)
  const proof = closeAskWithHumanMessage(f.app, ask.id, message.id)
  assert.equal(proof.humanMessageId, message.id)
  assert.equal(verifiedAskDecision(f.db, ask.id)?.humanMessageId, message.id)
})

for (const kind of ['hidden', 'synthetic', 'assistant', 'other-chat', 'old-message', 'secret', 'before-question', 'incognito', 'other-agent']) test(`chat decision rejects ${kind}`, t => {
  const f = fixture(t), ask = f.make()
  let message = kind === 'assistant' ? f.conversations.add(f.chat.id, { role: 'assistant', content: 'Era educación.' }) : f.human(kind === 'secret' ? 'password: FICTIONAL-SECRET-42' : 'Era educación.', kind === 'synthetic' ? 'ask' : 'mac', kind === 'hidden', kind === 'other-chat' ? f.conversations.create('a').id : f.chat.id)
  if (kind === 'old-message') f.human('Todavía no lo sé.')
  if (kind === 'before-question') f.db.run('UPDATE messages SET created_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', message.id)
  if (kind === 'incognito') f.conversations.update(f.chat.id, { incognito: true })
  if (kind === 'other-agent') f.db.run('UPDATE asks SET agent_id = ? WHERE id = ?', 'b', ask.id)
  assert.throws(() => closeAskWithHumanMessage(f.app, ask.id, message.id))
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
  assert.equal(getAsk(f.db, ask.id).status, 'open')
})

for (const field of ['content', 'source', 'hidden']) test(`editing the proven human ${field} invalidates its receipt`, t => {
  const f = fixture(t), ask = f.make(), message = f.human()
  closeAskWithHumanMessage(f.app, ask.id, message.id)
  const changes = { content: 'Different purpose.', source: 'ask', hidden: 1 }
  f.db.run(`UPDATE messages SET ${field} = ? WHERE id = ?`, changes[field as keyof typeof changes], message.id)
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
})

for (const removed of ['message', 'receipt']) test(`deleting a later chat ${removed} never revives an earlier button or chat answer`, t => {
  const f = fixture(t), ask = f.make()
  answerAsk(f.app, ask.id, { option: 'o1' }, new Date(), desktop)
  const originalCard = getAsk(f.db, ask.id)
  const first = f.human('Era educación.')
  closeAskWithHumanMessage(f.app, ask.id, first.id)
  const correction = f.human('Lo comprobé: fue transporte.')
  closeAskWithHumanMessage(f.app, ask.id, correction.id)
  assert.equal(f.db.all("SELECT * FROM ask_human_answers WHERE ask_id = ? AND json_extract(payload, '$.supersededAt') IS NULL", ask.id).length, 1)
  if (removed === 'message') f.db.run('DELETE FROM messages WHERE id = ?', correction.id)
  else f.db.run('DELETE FROM ask_human_answers WHERE ask_id = ? AND human_message_id = ?', ask.id, correction.id)
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
  if (removed === 'message') assert.throws(() => closeAskWithHumanMessage(f.app, ask.id, first.id), 'deletion cannot re-register the previous chat reply')
  assert.deepEqual(getAsk(f.db, ask.id), originalCard, 'keep what the user originally chose visible')
})

test('receipt failure rolls back an ordinary card answer and legacy association', t => {
  const f = fixture(t), ask = f.make(null)
  f.db.run("CREATE TRIGGER fail_decision BEFORE INSERT ON ask_human_answers BEGIN SELECT RAISE(ABORT, 'test receipt unavailable'); END")
  assert.throws(() => answerAsk(f.app, ask.id, { option: 'o1' }, new Date(), desktop), /receipt unavailable/)
  assert.equal(getAsk(f.db, ask.id).status, 'open')
  assert.equal(getAsk(f.db, ask.id).conversationId, null)
  assert.equal(f.resumed.length, 0)
})
