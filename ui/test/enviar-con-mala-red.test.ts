import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Base, loadApp, net, until } from './support/fake-base.ts'

/*
 * Her message on a bad link, with the real store (support/fake-base.ts). Audit of 1 Dec 2026, «cliente» #1 and #2:
 *  - with a photo or a document, from the iPhone on a slow link (cellular, a relayed path), the send waits as long as
 *    its bytes need, on its first try and on its retry, and never longer than the Mac itself waits for a whole request
 *    (server/src/main.ts `requestTimeout`, 5 minutes): a 3.6 MB photo at 200 KB/s was cut at 20 s on both tries, and
 *    «Reintentar» did the same;
 *  - one that did reach the Mac, its answer lost on the way back, leaves no copy of its words waiting in the field: the
 *    field offered them again (after a relaunch too), and sent again they reached Faro twice.
 * Invented data only.
 */

const { store, FaroClient, showingConversation, keepUnsent, readDraft } = await loadApp({ mobile: true })
const S = () => store.getState()
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

/** A client whose requests end when the test says (or when the store gives up on them): what it was asked. */
function slowClient() {
  const calls: { signal?: AbortSignal; finish: (v: unknown) => void }[] = []
  const client = {
    status: 'online',
    onStatus: () => () => {},
    on: () => () => {},
    connect() {},
    close() {},
    waitForReady: async () => true,
    post: async () => {
      throw new Error('a send goes through request()')
    },
    request(_method: string, _path: string, _body: unknown, _headers: unknown, _as: unknown, signal?: AbortSignal) {
      return new Promise((resolve, reject) => {
        calls.push({ signal, finish: resolve })
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })), { once: true })
      })
    },
  }
  return { client, calls }
}

test('a photo on a slow link is not cut at 20 s: the send waits as long as its bytes need', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const { client, calls } = slowClient()
  try {
    store.attachClient(client)
    // A 3.6 MB photo is 4.8 MB as it travels; at 200 KB/s that is 24 s.
    const sending = store.sendMessage('cnv_foto', { text: 'Mira esta foto', images: [{ mime: 'image/jpeg', data: 'A'.repeat(4_800_000) }] })
    await flush()
    assert.equal(calls.length, 1)
    mock.timers.tick(60_000)
    await flush()
    assert.equal(calls[0]!.signal?.aborted, false, 'still on its way after a minute')
    assert.equal(calls.length, 1, 'no second try over the first')
    calls[0]!.finish({ ok: true, messageId: 'msg_foto', conversationId: 'cnv_foto' })
    assert.equal(await sending, true)
  } finally {
    mock.timers.reset()
    store.detachClient()
  }
})

test('the retry waits as long as the first try did, and neither waits longer than the Mac does (5 minutes)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const { client, calls } = slowClient()
  try {
    store.attachClient(client)
    // Two documents, 20 MB as they travel: at a slow link's pace that is more than the Mac gives a request.
    const files = [{ name: 'contrato.pdf', data: 'B'.repeat(10_000_000), size: 7_500_000, kind: 'pdf' }, { name: 'anexo.pdf', data: 'C'.repeat(10_000_000), size: 7_500_000, kind: 'pdf' }]
    const sending = store.sendMessage('cnv_docs', { text: 'Los papeles del piso', images: [], files })
    await flush()
    mock.timers.tick(299_000)
    await flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.signal?.aborted, false)
    mock.timers.tick(2_000)
    await flush()
    assert.equal(calls[0]!.signal?.aborted, true, 'given up when the Mac would have given up too')
    assert.equal(calls.length, 2, 'tried again, under the same key')
    mock.timers.tick(120_000)
    await flush()
    assert.equal(calls[1]!.signal?.aborted, false, 'the retry is not cut at 20 s either')
    calls[1]!.finish({ ok: true, messageId: 'msg_docs', conversationId: 'cnv_docs' })
    assert.equal(await sending, true)
  } finally {
    mock.timers.reset()
    store.detachClient()
  }
})

async function connect(b: Base) {
  net.base = b
  store.attachClient(new FaroClient({ baseUrl: 'http://base.test', token: 'tok' }), () => {})
  await until(() => S().ready && S().conn === 'online' && !S().syncing, 5000, 'ready')
}

test('a message that did reach the Mac (its answer lost) leaves no copy of its words waiting in the field', async () => {
  const b = new Base()
  b.add('cnv_k', { role: 'user', content: 'hola' })
  await connect(b)
  const hide = showingConversation('agt_faro', 'cnv_k')
  await store.loadMessages('cnv_k')
  const words = 'Reserva la mesa para las 9'
  const requestId = 'req_fixture_1'
  // Stored on the Mac; its answer is lost and the link goes with it, so the retry finds no connection either.
  b.loseReceipts = 1
  b.cutWithReceipt = true
  const before = b.connections
  const sent = await store.sendRoutedMessage('cnv_k', { text: words, images: [], requestId })
  assert.equal(sent.ok, false)
  assert.equal(S().messages.cnv_k.find((m: any) => m.requestId === requestId)?.failed, true)
  // What views/Faro.tsx does with a bubble that says «No se envió».
  keepUnsent('trunk:agt_faro', false, words, 'cnv_k', requestId)
  assert.equal(readDraft('trunk:agt_faro'), words)
  b.restore()
  await until(() => b.connections > before && S().conn === 'online', 20_000, 'back')
  await until(() => !S().messages.cnv_k.some((m: any) => m.failed), 5000, 'the bubble settles')
  hide()
  store.detachClient()
  assert.equal(S().messages.cnv_k?.filter((m: any) => m.content === words).length ?? 1, 1)
  assert.equal(readDraft('trunk:agt_faro'), '', 'the field does not offer words that already went (sent again, Faro would get them twice)')
})

test('Read now retries the stored message by id and an older acknowledgement cannot undo incorporation', async () => {
  const { client, calls } = slowClient()
  const paths: { method: string; path: string; body: unknown }[] = []
  let attempt = 0
  const message = { id: 'msg_a', seq: 12, conversationId: 'room_a', role: 'user', content: 'Only use the two sources.', source: 'iphone', createdAt: new Date().toISOString(), queued: true, steering: 'available' }
  client.request = async (method: string, path: string, body: unknown) => {
    paths.push({ method, path, body })
    if (++attempt === 1) throw new TypeError('receipt lost')
    store.setState({ messages: { room_a: [{ ...message, queued: undefined, steering: 'incorporated', readAfter: 16 }] } })
    return { status: 'requested' }
  }
  try {
    store.attachClient(client)
    store.setState({ messages: { room_a: [message] } })
    await store.steerQueuedMessage('room_a', 'msg_a')
    assert.equal(calls.length, 0)
    assert.deepEqual(paths, Array.from({ length: 2 }, () => ({ method: 'POST', path: '/api/conversations/room_a/queue/msg_a/steer', body: {} })))
    assert.equal(S().messages.room_a.length, 1)
    assert.equal(S().messages.room_a[0].steering, 'incorporated')
    assert.equal(S().messages.room_a[0].readAfter, 16)
  } finally {
    store.detachClient()
  }
})

test('ordinary chat and trunk sends explicitly request the queue and reuse the original request id', async () => {
  const { client } = slowClient()
  const sent: { path: string; body: any }[] = []
  client.request = async (_method: string, path: string, body: any) => {
    sent.push({ path, body })
    return { messageId: 'm' + sent.length, conversationId: 'room', queued: true }
  }
  try {
    store.attachClient(client)
    assert.equal(await store.sendMessage('room', { text: 'For later', images: [], requestId: 'direct' }), true)
    assert.equal((await store.sendRoutedMessage('room', { text: 'Another note', images: [], requestId: 'trunk' }, { trunk: true })).ok, true)
    assert.deepEqual(sent.map(({ path, body }) => [path, body.delivery, body.requestId]), [
      ['/api/conversations/room/messages', 'queue', 'direct'],
      ['/api/faro/messages', 'queue', 'trunk'],
    ])
  } finally {
    store.detachClient()
  }
})
