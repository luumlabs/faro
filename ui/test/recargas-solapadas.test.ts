// Reads of a chat while the Mac changes it (ui/src/api/store.ts loadMessages): two reads on their way at once keep
// every change for the one that lands last; and a change to a message older than the page (a forget cleaning an old
// step) is not put after it, where «Mensajes anteriores» would then leave a hole. Invented data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Base, loadApp, net, until, wait } from './support/fake-base.ts'

const { store, FaroClient } = await loadApp({ mobile: false })
const S = () => store.getState()

test('two reads of one chat on their way: the one that lands last, read before a change, does not undo it', async () => {
  const b = new Base()
  net.base = b
  store.attachClient(new FaroClient({ baseUrl: 'http://base.test', token: 'tok' }), () => {})
  await until(() => S().ready && S().conn === 'online', 5000, 'ready')
  b.add('cnv_d', { role: 'user', content: 'Busca hotel' })
  await store.loadMessages('cnv_d')
  // Written on the Mac while this screen missed its message.created (a gap): the screen does not hold it.
  const hers = { id: 'msg_hers', seq: ++b.seq, conversationId: 'cnv_d', role: 'user' as const, content: 'y que tenga piscina', reasoning: '', source: 'mac', hidden: false, createdAt: new Date().toISOString(), queued: true }
  b.conv('cnv_d').push(hers)
  // Reload B: read now, travels slowly.
  let readB = false
  b.onRead = (p) => { if (p === '/api/conversations/cnv_d/messages') readB = true }
  b.lagAfter.set('/api/conversations/cnv_d/messages', 150)
  const B = store.loadMessages('cnv_d')
  await until(() => readB, 2000, 'B read')
  b.onRead = undefined
  b.lagAfter.set('/api/conversations/cnv_d/messages', 0)
  // Faro takes hers in: the change reaches this screen while B is on its way.
  b.update('cnv_d', 'msg_hers', { queued: false })
  await wait(20)
  // Reload A (another caller: the view opening it, a routed send…): read after the change, lands first.
  const A = store.loadMessages('cnv_d')
  await A
  const afterA = (S().messages.cnv_d ?? []).map((m: any) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  await B
  await wait(50)
  const shown = (S().messages.cnv_d ?? []).map((m: any) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  const truth = b.conv('cnv_d').filter((m) => !m.hidden).map((m) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  assert.deepEqual(afterA, truth)
  store.detachClient()
  assert.deepEqual(shown, truth)
})

test('a change to a message older than the first page, while it is on its way, leaves no hole in the history', async () => {
  const b = new Base()
  net.base = b
  store.attachClient(new FaroClient({ baseUrl: 'http://base.test', token: 'tok' }), () => {})
  await until(() => S().ready && S().conn === 'online', 5000, 'ready')
  const first = b.add('cnv_l', { role: 'tool', content: 'Guardado: su perro Trufa' })
  for (let i = 0; i < 320; i++) b.add('cnv_l', { role: i % 2 ? 'assistant' : 'user', content: `m${i}` })
  await wait(150) // every message.created delivered before the first load starts
  b.slow.set('/api/conversations/cnv_l/messages', 50)
  const loading = store.loadMessages('cnv_l')
  await wait(10)
  // The forget cleans the old tool result and tells the screens (app.ts screensChanged → message.updated).
  b.update('cnv_l', first.id, { content: '(recuerdo olvidado)' })
  await loading
  await wait(20)
  const list = S().messages.cnv_l as any[]
  const seqs = list.map((m) => m.seq)
  store.detachClient()
  assert.ok(seqs.every((s, i) => i === 0 || s >= seqs[i - 1]), 'in seq order')
  assert.ok(!list.some((m) => m.id === first.id), 'the old message stays where it is: before the page, read with «Mensajes anteriores»')
})
