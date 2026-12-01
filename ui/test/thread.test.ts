import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readStretch, threadRows, type Row } from '../src/components/chat/thread.ts'
import type { ChatMessage } from '../src/components/chat/turn.ts'

/*
 * The conversation as rows (src/components/chat/thread.ts): the order, the keys that keep a row in place while what
 * it is made of changes, the one live turn, and the reply in flight read as part of its turn.
 */

let seq = 0
const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 18, 0, s)).toISOString()
function msg(over: Partial<ChatMessage> & Pick<ChatMessage, 'role'>): ChatMessage {
  seq++
  return { id: `m${seq}`, seq, conversationId: 'c', content: '', reasoning: '', source: over.role === 'user' ? 'mac' : over.role === 'tool' ? 'tool' : 'agent', hidden: false, createdAt: at(seq), ...over }
}
const hers = (content: string, over: Partial<ChatMessage> = {}) => msg({ role: 'user', content, ...over })
const said = (content: string, tools: string[] = []) => msg({ role: 'assistant', content, toolCalls: tools.length ? tools.map((name, i) => ({ id: `k${seq + 1}_${i}`, name, arguments: '{}' })) : undefined })
const result = (of: ChatMessage, content = 'ok', over: Partial<ChatMessage> = {}) => msg({ role: 'tool', content, toolCallId: of.toolCalls![0]!.id, ...over })
const kinds = (rows: Row[]) => rows.map((r) => r.kind)
const agentRows = (rows: Row[]) => rows.filter((r): r is Extract<Row, { kind: 'agent' }> => r.kind === 'agent')

test('her messages and Faro’s turns, in order; an empty conversation is empty only while nothing runs', () => {
  assert.deepEqual(threadRows([], { running: false }), { rows: [], waiting: [], savedError: false, empty: true })
  assert.equal(threadRows([], { running: true }).empty, false)
  const a = hers('hola')
  const b = said('Hola.')
  const c = hers('¿qué tengo hoy?')
  const d = said('', ['calendar_events'])
  const e = result(d)
  const f = said('Nada hasta las cinco.')
  const v = threadRows([a, b, c, d, e, f], { running: false })
  assert.deepEqual(kinds(v.rows), ['hers', 'agent', 'hers', 'agent'])
  assert.deepEqual(agentRows(v.rows)[1]!.stretches[0]!.messages, [d, e, f])
  assert.ok(v.rows.every((r) => r.kind !== 'agent' || !r.live))
})

test('the moment a run starts there is a live turn, and its first words land in that same row', () => {
  const a = hers('busca auriculares')
  const waiting = threadRows([a], { running: true })
  assert.deepEqual(kinds(waiting.rows), ['hers', 'agent'])
  const empty = agentRows(waiting.rows)[0]!
  assert.equal(empty.live, true)
  assert.deepEqual(empty.stretches, [{ messages: [] }])
  const b = said('', ['web_search'])
  const working = threadRows([a, b], { running: true })
  const turn = agentRows(working.rows)[0]!
  assert.equal(turn.key, empty.key, 'the placeholder and the real turn are the same row')
  assert.equal(turn.live, true)
  const done = threadRows([a, b, result(b), said('Los encontré.')], { running: false })
  assert.equal(agentRows(done.rows)[0]!.key, empty.key)
  assert.equal(agentRows(done.rows)[0]!.live, false)
})

test('only the last turn is live, and never one before a message of hers', () => {
  const list = [hers('uno'), said('Respuesta uno.'), hers('dos')]
  const v = threadRows(list, { running: true })
  assert.deepEqual(kinds(v.rows), ['hers', 'agent', 'hers', 'agent'])
  assert.deepEqual(agentRows(v.rows).map((r) => r.live), [false, true])
})

test('her bubble keeps its key when the stored copy takes its place', () => {
  const local = hers('hola', { id: 'local:abc1', pending: true, source: 'local' })
  const before = threadRows([local], { running: false })
  assert.deepEqual(kinds(before.rows), ['hers'], 'sent while nothing ran, it stands in its place at once')
  assert.equal(before.waiting.length, 0)
  const stored = hers('hola', { id: 'msg_1' })
  // The store remembers which bubble a stored message took the place of (`sent[id].key`).
  const after = threadRows([stored], { running: true, keyOf: (m) => (m.id === 'msg_1' ? 'local:abc1' : m.id) })
  assert.equal(after.rows[0]!.key, before.rows[0]!.key)
  assert.equal(agentRows(after.rows)[0]!.key, `a:${before.rows[0]!.key}`)
})

test('hers written while Faro works waits at the end; one that did not go waits there too', () => {
  const a = hers('busca')
  const b = said('', ['web_search'])
  const queued = hers('y que sean negros', { queued: true })
  const pending = hers('otra cosa', { id: 'local:p', pending: true, source: 'local' })
  const failed = hers('no salió', { id: 'local:f', failed: true, source: 'local' })
  const v = threadRows([a, b, queued, pending, failed], { running: true, midTurn: (m) => m.id === 'local:p' })
  assert.deepEqual(kinds(v.rows), ['hers', 'agent'])
  assert.deepEqual(v.waiting, [queued, pending, failed])
  // Taken in by the agent, it sits where it was read, and the turn goes on after it.
  const read = { ...queued, queued: undefined, readAfter: b.seq }
  const later = threadRows([a, b, result(b), read, said('Hecho.')], { running: false })
  assert.deepEqual(kinds(later.rows), ['hers', 'agent', 'hers', 'agent'])
})

test('a run’s error is said once: the saved line wins, and only the last one offers «Reintentar»', () => {
  const a = hers('hola')
  const err = msg({ role: 'assistant', source: 'error', content: 'No pude conectar con el modelo.' })
  const v = threadRows([a, err], { running: false })
  assert.deepEqual(kinds(v.rows), ['hers', 'error'])
  assert.equal(v.savedError, true)
  assert.equal((v.rows[1] as Extract<Row, { kind: 'error' }>).last, true)
  const b = hers('otra vez')
  const again = threadRows([a, err, b], { running: false })
  assert.equal(again.savedError, false, 'an error before her last message is not this run’s')
  assert.equal((again.rows[1] as Extract<Row, { kind: 'error' }>).last, false)
  assert.equal((threadRows([a, err], { running: true }).rows[1] as Extract<Row, { kind: 'error' }>).last, false)
})

test('after «Reintentar» the new answer takes the place of the error it redoes', () => {
  const a = hers('hola')
  const err = msg({ role: 'assistant', source: 'error', content: 'Falló.' })
  const mark = msg({ role: 'user', source: 'retry', hidden: true })
  const b = said('Ahora sí.')
  const v = threadRows([a, err, mark, b], { running: false })
  assert.deepEqual(kinds(v.rows), ['hers', 'agent'])
  assert.equal(agentRows(v.rows)[0]!.stretches[0]!.mark, mark)
})

test('a turn goes on in stretches after her decisions; «lo paraste» stands for a turn stopped before any word', () => {
  const a = hers('compra')
  const b = said('', ['payment_authorize'])
  const mark = msg({ role: 'user', source: 'approval', hidden: true, decision: 'approved' })
  const c = said('Comprado.')
  const v = threadRows([a, b, mark, c], { running: false })
  assert.equal(agentRows(v.rows)[0]!.stretches.length, 2)
  const before = hers('hola')
  const stop = msg({ role: 'assistant', source: 'stop', content: 'Detenido.' })
  const stopped = threadRows([before, stop], { running: false })
  assert.deepEqual(kinds(stopped.rows), ['hers', 'agent'])
  assert.equal(readStretch(agentRows(stopped.rows)[0]!.stretches[0]!, 'c').stopped, true)
})

test('the reply in flight is the answer while it is only words, and a note the moment it calls a step', () => {
  const b = said('', ['web_search'])
  const stretch = { messages: [b, result(b)] }
  const writing = readStretch(stretch, 'c', { live: true, draft: { messageId: 'msg_9', text: 'Los encontré en', tools: [] } })
  assert.equal(writing.reading.answer, 'Los encontré en')
  assert.equal(writing.writing, true)
  const stepping = readStretch(stretch, 'c', { live: true, draft: { messageId: 'msg_9', text: 'Voy a mirar otra tienda.', tools: ['web_fetch'] } })
  assert.equal(stepping.reading.answer, '')
  assert.equal(stepping.writing, false)
  assert.deepEqual(stepping.reading.notes.map((n) => n.text), ['Voy a mirar otra tienda.'])
  assert.equal(stepping.messages[stepping.messages.length - 1]!.toolCalls![0]!.name, 'web_fetch')
})

test('when the reply in flight becomes a stored message, its words are said once and stay the same', () => {
  const b = said('', ['web_search'])
  const r = result(b)
  const draft = { messageId: 'msg_9', text: 'Los encontré por 54,99 €.', tools: [] }
  const before = readStretch({ messages: [b, r] }, 'c', { live: true, draft })
  const stored = msg({ id: 'msg_9', role: 'assistant', content: 'Los encontré por 54,99 €.' })
  // The frame where both exist (the store clears the draft with the same commit; this is the worst case).
  const both = readStretch({ messages: [b, r, stored] }, 'c', { live: true, draft })
  const after = readStretch({ messages: [b, r, stored] }, 'c', { live: false })
  assert.equal(both.reading.answer, before.reading.answer)
  assert.equal(after.reading.answer, before.reading.answer)
  assert.equal(both.writing, false)
  assert.deepEqual(after.reading.answerIds, ['msg_9'])
})

test('what a tool showed and what is not the agent’s own voice are kept apart from the answer', () => {
  const a = said('', ['show_chart'])
  const shown = result(a, 'Mostrado.', { visual: { v: 1, kind: 'board', charts: [] }, images: [{ id: 'img_1', mime: 'image/png' }] })
  const receipt = msg({ role: 'assistant', source: 'vault-receipt', content: 'Guardé la cuenta en tu Cofre.' })
  const answer = said('Aquí lo tienes.')
  const v = readStretch({ messages: [a, shown, receipt, answer] }, 'c')
  assert.deepEqual(v.visuals, [shown])
  assert.deepEqual(v.pictures, [{ id: 'img_1', mime: 'image/png' }])
  assert.deepEqual(v.plain, [receipt])
  assert.equal(v.reading.answer, 'Aquí lo tienes.')
})
