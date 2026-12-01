import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Base, loadApp, net, until, wait } from './support/fake-base.ts'

/*
 * Back after the link dropped (the iPhone out of coverage, the Mac window across a sleep): what this screen shows is
 * what the Mac holds, with the real store and client (support/fake-base.ts). Audit of 1 Dec 2026, «cliente» #3–#5:
 *  - a change that overtakes a reload of the conversation is not lost (hers taken in, one taken back);
 *  - a run that ended during the gap is not left «trabajando», even when the snapshot cannot be read at first;
 *  - every run's clock counts from when that run began, also one that began during the gap.
 * Invented data only.
 */

const { store, FaroClient, showingConversation } = await loadApp({ mobile: false })
const S = () => store.getState()
// The reads made again after a return wait less here (the same order, the same count).
store.RELOAD_WAITS.splice(0, store.RELOAD_WAITS.length, 20, 40)

async function connect(b: Base) {
  net.base = b
  store.attachClient(new FaroClient({ baseUrl: 'http://base.test', token: 'tok' }), () => {})
  await until(() => S().ready && S().conn === 'online' && !S().syncing, 5000, 'ready')
}

/** The link drops, `meanwhile` happens on the Mac, and it comes back. */
async function gap(b: Base, meanwhile: () => void) {
  b.wsUp = false
  b.drop()
  await until(() => S().conn !== 'online', 3000, 'offline')
  meanwhile()
  const before = b.connections
  b.restore()
  await until(() => b.connections > before && S().conn === 'online', 20_000, 'back')
}

/** A message the screen never held changes on the Mac right after the page that brings it was read. */
async function changedInFlight(change: (b: Base, id: string) => void) {
  const b = new Base()
  b.add('cnv_q', { role: 'user', content: 'Busca hotel' })
  await connect(b)
  const hide = showingConversation('agt_faro', 'cnv_q')
  await store.loadMessages('cnv_q')
  b.startRun('cnv_q')
  let hers: any
  let read = false
  b.onRead = (path) => {
    if (path !== '/api/conversations/cnv_q/messages' || read) return
    read = true
    change(b, hers.id)
  }
  b.lagAfter.set('/api/conversations/cnv_q/messages', 40)
  await gap(b, () => {
    // During the gap, from the Mac: written while Faro works, so it waits («En espera»).
    hers = b.add('cnv_q', { role: 'user', content: 'y que tenga piscina', queued: true, source: 'mac' })
  })
  await until(() => read, 5000, 'the page read again')
  await wait(200)
  const shown = (S().messages.cnv_q ?? []).map((m: any) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  const truth = b.conv('cnv_q').filter((m) => !m.hidden).map((m) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  hide()
  store.detachClient()
  return { shown, truth }
}

test('hers, taken in by Faro just after the page was read, does not stay «En espera» here', async () => {
  const r = await changedInFlight((b, id) => b.update('cnv_q', id, { queued: false }))
  assert.deepEqual(r.shown, r.truth)
})

test('a message taken back just after the page was read does not come back here', async () => {
  const r = await changedInFlight((b, id) => b.update('cnv_q', id, { hidden: true }))
  assert.deepEqual(r.shown, r.truth)
})

test('no gap at all: opening a conversation while hers arrives and is taken in', async () => {
  const b = new Base()
  b.add('cnv_o', { role: 'user', content: 'Busca hotel' })
  await connect(b)
  await store.loadMessages('cnv_o')
  b.startRun('cnv_o')
  // She opens it again (views/Faro.tsx reads it on every opening). While its page is read and travels, the socket
  // brings hers from the Mac (waiting), and then Faro takes it in.
  b.slow.set('/api/conversations/cnv_o/messages', 30)
  b.lagAfter.set('/api/conversations/cnv_o/messages', 40)
  let hers: any
  b.onRead = (path) => {
    if (path === '/api/conversations/cnv_o/messages' && hers) b.update('cnv_o', hers.id, { queued: false })
  }
  const reading = store.loadMessages('cnv_o')
  hers = b.add('cnv_o', { role: 'user', content: 'y que tenga piscina', queued: true, source: 'mac' })
  await reading
  await wait(100)
  const shown = (S().messages.cnv_o ?? []).map((m: any) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  const truth = b.conv('cnv_o').map((m) => `${m.content}${m.queued ? ' (en espera)' : ''}`)
  store.detachClient()
  assert.deepEqual(shown, truth)
})

test('a run that ended during the gap is not left «trabajando», even while the snapshot cannot be read', async () => {
  const b = new Base()
  await connect(b)
  b.startRun('cnv_s')
  await until(() => 'cnv_s' in S().running, 2000, 'running')
  await gap(b, () => {
    b.finishRun('cnv_s')
    b.createApproval({ id: 'apr_1', agentId: 'agt_faro', conversationId: 'cnv_s', tool: 'browser', category: 'pago', tier: 2, title: 'Pagar 12 € en ejemplo.test', details: {}, action: {}, actionHash: 'h', tainted: false, status: 'pending', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: '2026-12-01T10:00:00.000Z' })
    // The first three reads of the snapshot after the return fail.
    b.failNext.set('/api/state', 3)
  })
  await wait(50)
  assert.deepEqual(S().running, {}, 'the Mac said on its return that nothing runs')
  // And the snapshot is read again until it lands: what came meanwhile (a card asking for her) is shown.
  await until(() => S().approvals.some((a: any) => a.id === 'apr_1'), 3000, 'the snapshot read after its failures')
  store.detachClient()
})

test('every run\'s clock counts from when that run began, also one that began during the gap', async () => {
  const b = new Base()
  await connect(b)
  const first = '2026-12-01T09:00:00.000Z'
  b.startRun('cnv_r', first)
  await until(() => 'cnv_r' in S().running, 2000, 'running')
  assert.equal(S().runStarts.cnv_r, Date.parse(first))
  const second = '2026-12-01T09:10:00.000Z'
  const other = '2026-12-01T09:11:00.000Z'
  await gap(b, () => {
    b.finishRun('cnv_r')
    b.startRun('cnv_r', second)
    b.startRun('cnv_n', other)
  })
  await until(() => 'cnv_n' in S().running, 3000, 'the run begun in the gap')
  await wait(100)
  const starts = { ...S().runStarts }
  store.detachClient()
  assert.equal(starts.cnv_r, Date.parse(second), 'the run that began during the gap, not the one before it')
  assert.equal(starts.cnv_n, Date.parse(other), 'a run with no earlier one on screen has its clock too')
})
