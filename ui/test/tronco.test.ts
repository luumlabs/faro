import assert from 'node:assert/strict'
import { test } from 'node:test'
import { trunkGroups, trunkNeedsPage, type StreamPage } from '../src/components/chat/trunk.ts'
import type { Message } from '../src/api/store.ts'

const message = (conversationId: string, id: string, seq: number, extra: Partial<Message> = {}) =>
  ({ conversationId, id, seq, role: 'user', content: id, ...extra }) as Message

test('the trunk stays chronological across repeated routes and reconciles the optimistic copy once', () => {
  const a = message('garden', 'a', 10)
  const b = message('clay', 'b', 12, { requestId: 'submitted' })
  const page: StreamPage = { messages: [a, b], branches: [{ id: 'garden', title: 'Garden' }, { id: 'clay', title: 'Clay' }], trunkId: 'trunk', hasMore: true }
  const groups = trunkGroups(page, {
    private: [message('private', 'secret', 17)],
    garden: [message('garden', 'older', 3), a, message('garden', 'return', 15)],
    clay: [b, message('clay', 'local:ack', 12, { requestId: 'submitted' })],
  }, 'garden')
  assert.deepEqual(groups.map(g => [g.id, g.rows.map(m => m.id)]), [['garden', ['a']], ['clay', ['b']], ['garden', ['return']]])
  const old = { ...message('old', 'archival', 5), branchTitle: 'Una rama antigua' }
  assert.equal(trunkGroups({ ...page, messages: [old, a, b] }, {}, 'garden')[0]?.title, old.branchTitle)
  assert.deepEqual(trunkGroups(page, {}, 'trunk').at(-1), { id: 'trunk', rows: [] })
})

test('a branch a reconnect did not read again shows what the Mac has now, not the copy from before the gap', () => {
  // The phone opened «visit» and went back to the trunk; while it slept, one message changed and another was taken back.
  const before = message('visit', 'step', 10, { role: 'assistant', content: 'Abriendo la web de reservas…' })
  const takenBack = message('visit', 'shot', 11, { role: 'assistant', content: 'Te enseño la página' })
  const now = message('visit', 'step', 10, { role: 'assistant', content: 'Hecho: la reserva quedó pagada.' })
  const page: StreamPage = { messages: [message('trunk', 'hello', 1), now, message('trunk', 'thanks', 12)], branches: [{ id: 'visit', title: 'Visita' }], trunkId: 'trunk', hasMore: true }
  const cached = { trunk: [message('trunk', 'hello', 1)], visit: [before, takenBack, message('visit', 'local:on-its-way', 11, { requestId: 'mine' })] }
  const shown = (behind?: (id: string) => boolean) => trunkGroups(page, cached, 'trunk', behind).flatMap(g => g.rows).map(m => [m.id, m.content])
  // Left behind by the reconnect: the page is the truth, and only her own bubble still on its way is added.
  assert.deepEqual(shown((id) => id === 'visit'), [['hello', 'hello'], ['step', 'Hecho: la reserva quedó pagada.'], ['thanks', 'thanks'], ['local:on-its-way', 'local:on-its-way']])
  // Read under this connection, its rows are the live ones: an event may have reached the screen before the page did.
  assert.deepEqual(shown().map(([id]) => id), ['hello', 'step', 'shot', 'thanks', 'local:on-its-way'])
  assert.equal(shown().find(([id]) => id === 'step')?.[1], 'Abriendo la web de reservas…')
})

test('a step of a turn in a conversation held live reaches the trunk through its rows; the page is read again only for what they cannot show', () => {
  const page: StreamPage = { messages: [message('trunk', 'hello', 1), message('visit', 'step', 10)], branches: [{ id: 'visit', title: 'Visita' }], trunkId: 'trunk', hasMore: false }
  const held = new Set(['trunk', 'visit'])
  const live = (id: string) => held.has(id)
  const created = (conversationId: string) => ({ type: 'message.created', message: { conversationId } })
  // Held live and on the page: the store's rows already carry it, for every kind of message event.
  assert.equal(trunkNeedsPage(created('visit'), page, 'trunk', live), false)
  assert.equal(trunkNeedsPage({ type: 'message.updated', message: { conversationId: 'trunk' } }, page, 'trunk', live), false)
  assert.equal(trunkNeedsPage({ type: 'message.mark', message: { conversationId: 'visit' } }, page, 'trunk', live), false)
  // One taken back leaves the rows, but the page still has it: that one is read again.
  assert.equal(trunkNeedsPage({ type: 'message.updated', message: { conversationId: 'visit', hidden: true } }, page, 'trunk', live), true)
  // Not held here (a branch never opened, or one a reconnect left behind), or no page yet: the page is read.
  assert.equal(trunkNeedsPage(created('garden'), page, 'trunk', live), true)
  assert.equal(trunkNeedsPage(created('visit'), page, 'trunk', () => false), true)
  assert.equal(trunkNeedsPage(created('visit'), undefined, 'trunk', live), true)
  assert.equal(trunkNeedsPage({ type: 'message.created' }, page, 'trunk', live), true)
  // What the rows cannot show (a new branch or title, a turn that ended) always reads it; other events never do.
  assert.equal(trunkNeedsPage({ type: 'conversation.updated' }, page, 'trunk', live), true)
  assert.equal(trunkNeedsPage({ type: 'run.finished' }, page, 'trunk', live), true)
  assert.equal(trunkNeedsPage({ type: 'approval.created' }, page, 'trunk', live), false)
})
