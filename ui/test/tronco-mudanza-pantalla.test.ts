// A topic's opening exchange moved to its branch once confirmed (server/src/memory/branches.ts rehome) reaches an open
// screen as two things: it left the chat it was in, and it arrived, with its seq, in the topic's. The screen takes it
// off the first and puts it in its place in the second, before the words that confirmed the topic. Invented data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Base, loadApp, net, until, wait } from './support/fake-base.ts'
import { insertBySeq } from '../src/api/messages-merge.ts'

const { store, FaroClient } = await loadApp({ mobile: false })
const S = () => store.getState()

test('a message that arrives older than the ones a list holds goes in its place; her bubbles on their way stay last', () => {
  const m = (id: string, seq: number) => ({ id, seq })
  assert.deepEqual(insertBySeq([m('a', 1), m('c', 3)], m('b', 2)).map((x) => x.id), ['a', 'b', 'c'])
  assert.deepEqual(insertBySeq([m('a', 1), m('c', 3)], m('d', 4)).map((x) => x.id), ['a', 'c', 'd'])
  assert.deepEqual(insertBySeq([m('a', 1), m('c', 3), m('local:x', 3)], m('b', 2)).map((x) => x.id), ['a', 'b', 'c', 'local:x'])
  assert.deepEqual(insertBySeq([], m('a', 1)).map((x) => x.id), ['a'])
})

test('an opening exchange that moves leaves the chat it was in and lands in order in its topic, on an open screen', async () => {
  const b = new Base()
  net.base = b
  store.attachClient(new FaroClient({ baseUrl: 'http://base.test', token: 'tok' }), () => {})
  await until(() => S().ready && S().conn === 'online', 5000, 'ready')
  b.add('cnv_k', { role: 'user', content: 'Quiero planear un viaje a Kioto' })
  b.add('cnv_k', { role: 'assistant', content: 'Perfecto: templos y cerezos.' })
  const first = b.add('cnv_k', { role: 'user', content: 'Necesito una receta de lentejas' })
  const reply = b.add('cnv_k', { role: 'assistant', content: 'Te propongo una con pimentón.' })
  const second = b.add('cnv_l', { role: 'user', content: '¿Pardinas o castellanas?' })
  await store.loadMessages('cnv_k')
  await store.loadMessages('cnv_l')
  // The Mac moves them (as rehome tells it): each leaves the trip and arrives in the lentils.
  for (const m of [first, reply]) {
    b.conv('cnv_k').splice(b.conv('cnv_k').findIndex((x) => x.id === m.id), 1)
    const moved = { ...m, conversationId: 'cnv_l' }
    b.conv('cnv_l').push(moved)
    b.emit({ type: 'message.updated', message: { id: m.id, conversationId: 'cnv_k', hidden: true } })
    b.emit({ type: 'message.created', message: moved })
  }
  await wait(30)
  const ids = (cid: string) => (S().messages[cid] ?? []).map((m: any) => m.id)
  assert.ok(!ids('cnv_k').includes(first.id) && !ids('cnv_k').includes(reply.id), 'they left the trip')
  assert.deepEqual(ids('cnv_l'), [first.id, reply.id, second.id], 'and are in the topic, before the words that confirmed it')
  store.detachClient()
})
