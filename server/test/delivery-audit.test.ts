import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Notification } from '../src/services/basics.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { bus } = await import('../src/bus.ts')

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-delivery-audit-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const requester = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const worker = app.agents.create({ template: 'research', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(requester.id)
  const submit = (onDone: 'resume' | 'inbox' | 'person' = 'resume', suffix = '') => app.dispatch.submit({ requester, worker, title: `Resultado sintético ${suffix}`, instructions: `Resume ALFA ${suffix}`, originConversationId: conversation.id, originRunId: 'test', tainted: false, cap: requester.tools, waitSeconds: 0, onDone }).task
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, requester, worker, conversation, submit, dir }
}

test('finished result survives failed delivery and recovery retries only delivery', (t) => {
  const { app, submit } = setup(t)
  const task = submit()
  app.runtime.resume = () => { throw new Error('synthetic lost recipient') }
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  assert.equal(app.agentTasks.get(task.id).state, 'completed')
  assert.equal(app.agentTasks.get(task.id).deliveredAt, null)
  assert.equal(app.agentTasks.messages(task.id).find((m) => m.type === 'reply')!.deliveredAt, null)
  let accepted = 0
  app.runtime.resume = () => { accepted++; return true }
  app.dispatch.recover()
  app.dispatch.recover()
  assert.equal(accepted, 1)
  assert.equal(app.agentTasks.get(task.id).state, 'completed')
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
  assert.ok(app.agentTasks.messages(task.id).find((m) => m.type === 'reply')!.deliveredAt)
  assert.equal(app.dispatch.isRunning(task.id), false)
})

test('crash after durable queue acceptance before task acknowledgement does not enqueue twice', (t) => {
  const { app, submit, conversation } = setup(t)
  const task = submit()
  // Keep the real runtime acceptance path, but leave execution for the recovered runtime.
  let enqueued = 0
  app.runtime.enqueue = () => { enqueued++; return { runId: 'synthetic', queued: true } }
  app.db.setSetting('paused', false)
  const update = app.agentTasks.update.bind(app.agentTasks)
  let failAck = true
  app.agentTasks.update = (id, patch) => {
    if (patch.deliveredAt && failAck) { failAck = false; throw new Error('synthetic crash after accepted queue') }
    return update(id, patch)
  }
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  assert.equal(app.agentTasks.get(task.id).deliveredAt, null)
  assert.equal(enqueued, 1)
  const pending = app.db.all<{ input: string }>('SELECT input FROM run_queue WHERE conversation_id = ?', conversation.id)
  assert.equal(pending.length, 1)
  assert.match(pending[0]!.input, /ALFA READY/)
  app.dispatch.recover()
  app.dispatch.recover()
  assert.equal(enqueued, 1, 'the accepted delivery key is reused after acknowledgement fails')
  assert.equal(app.db.all('SELECT id FROM run_queue WHERE conversation_id = ?', conversation.id).length, 1)
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
})

test('a question is durable and a later question has a different delivery identity', (t) => {
  const { app, submit, worker, requester } = setup(t)
  const task = submit()
  app.runtime.resume = () => { throw new Error('synthetic offline recipient') }
  app.dispatch.workerUpdate(worker, task.id, { state: 'input-required', message: '¿Qué ciudad?', tainted: false })
  assert.equal(app.agentTasks.get(task.id).state, 'input-required')
  assert.equal(app.agentTasks.get(task.id).deliveredAt, null)
  const accepted: string[] = []
  app.runtime.resume = (_conversation, _text, _source, _taint, _incognito, _human, key) => { accepted.push(key!); return true }
  app.dispatch.recover()
  app.dispatch.reply(task.id, requester, 'Lima', undefined, false)
  app.dispatch.workerUpdate(worker, task.id, { state: 'input-required', message: '¿Qué fecha?', tainted: false })
  assert.equal(accepted.length, 2)
  assert.notEqual(accepted[0], accepted[1])
  app.dispatch.recover()
  assert.equal(accepted.length, 2)
})

test('person notification and task acknowledgement commit together', (t) => {
  const { app, submit } = setup(t)
  const task = submit('person')
  const update = app.agentTasks.update.bind(app.agentTasks)
  let failAck = true
  const events: string[] = []
  const off = bus.subscribe((event) => { if (event.type === 'notification') events.push((event.notification as Notification).id) })
  t.after(off)
  app.agentTasks.update = (id, patch) => {
    if (patch.deliveredAt && failAck) { failAck = false; throw new Error('synthetic acknowledgement failure') }
    return update(id, patch)
  }
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  assert.equal(app.notifications.list().length, 0, 'the unacknowledged notification was rolled back')
  app.dispatch.recover()
  app.dispatch.recover()
  assert.equal(app.notifications.list().length, 1)
  assert.equal(new Set(events).size, 1, 'retry keeps the same notice identity even if a pre-commit event escaped')
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
})

test('a result arriving while Faro is paused has one durable inbox item', (t) => {
  const { app, submit, requester } = setup(t)
  const task = submit()
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA WHILE PAUSED' })
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
  app.dispatch.recover()
  app.dispatch.recover()
  const inbox = app.agentTasks.takeInbox(requester.id)
  assert.equal(inbox.length, 1)
  assert.match(inbox[0]!.body, /ALFA WHILE PAUSED/)
  assert.equal(app.agentTasks.takeInbox(requester.id).length, 0)
})

test('a rejected queue write leaves delivery pending and retries safely', (t) => {
  const { app, submit, conversation } = setup(t)
  const task = submit()
  app.db.setSetting('paused', false)
  let enqueued = 0
  app.runtime.enqueue = () => { enqueued++; return { runId: 'synthetic', queued: true } }
  const insert = app.db.insert.bind(app.db)
  app.db.insert = (table, row) => {
    if (table === 'run_queue') throw new Error('synthetic full queue disk')
    return insert(table, row)
  }
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  assert.equal(app.agentTasks.get(task.id).deliveredAt, null)
  assert.equal(enqueued, 0)
  app.db.insert = insert
  app.dispatch.recover()
  assert.equal(enqueued, 1)
  assert.equal(app.db.all('SELECT id FROM run_queue WHERE conversation_id = ?', conversation.id).length, 1)
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
})

test('inbox delivery keeps a single unread result and never runs the worker again', (t) => {
  const { app, submit, requester } = setup(t)
  const task = submit('inbox')
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  app.dispatch.recover()
  app.dispatch.recover()
  assert.ok(app.agentTasks.get(task.id).deliveredAt)
  const inbox = app.agentTasks.takeInbox(requester.id)
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0]!.body, 'ALFA READY')
  assert.equal(app.agentTasks.takeInbox(requester.id).length, 0)
})

test('parent delivery rolls back with acknowledgement and does not duplicate the child result', (t) => {
  const { app, submit, requester, worker } = setup(t)
  const parent = submit('inbox')
  const helper = app.agents.create({ template: 'mac', provider: 'local', model: 'synthetic' })
  app.broker.addGrant({ ownerAgentId: helper.id, peerAgentId: worker.id, scope: 'task', mode: 'write', createdBy: 'person' })
  const child = app.dispatch.submit({ requester: worker, worker: helper, title: 'Subdato', instructions: 'Resume BETA', parent: { id: parent.id, rootId: parent.rootId, chain: parent.chain, depth: parent.depth }, originConversationId: null, originRunId: 'test', tainted: false, cap: worker.tools, waitSeconds: 0 }).task
  const update = app.agentTasks.update.bind(app.agentTasks)
  let failAck = true
  app.agentTasks.update = (id, patch) => {
    if (id === child.id && patch.deliveredAt && failAck) { failAck = false; throw new Error('synthetic child acknowledgement failure') }
    return update(id, patch)
  }
  app.dispatch.finish(child.id, 'completed', { result: 'BETA READY' })
  assert.equal(app.agentTasks.messages(parent.id).filter((m) => m.type === 'inform').length, 0)
  app.dispatch.recover()
  app.dispatch.recover()
  assert.equal(app.agentTasks.messages(parent.id).filter((m) => m.type === 'inform').length, 1)
  assert.equal(app.agentTasks.get(child.id).state, 'completed')
})

test('the result cannot become completed without its durable outgoing message', (t) => {
  const { app, submit } = setup(t)
  const task = submit('inbox')
  const message = app.agentTasks.message.bind(app.agentTasks)
  app.agentTasks.message = (input) => {
    if (input.type === 'reply') throw new Error('synthetic full disk')
    return message(input)
  }
  assert.throws(() => app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' }), /synthetic full disk/)
  assert.equal(app.agentTasks.get(task.id).state, 'submitted')
  app.agentTasks.message = message
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  assert.equal(app.agentTasks.get(task.id).state, 'completed')
})

test('the message limit still permits one terminal result', (t) => {
  const { app, submit, worker, requester } = setup(t)
  const task = submit('inbox')
  for (let i = 0; i < 29; i++) app.agentTasks.message({ taskId: task.id, from: worker.id, to: requester.id, type: 'progress', body: `${i}`, tainted: false, delivered: true })
  app.dispatch.finish(task.id, 'completed', { result: 'ALFA READY' })
  app.dispatch.recover()
  assert.equal(app.agentTasks.messages(task.id).filter((m) => m.type === 'reply').length, 1)
  assert.equal(app.agentTasks.takeInbox(requester.id)[0]!.body, 'ALFA READY')
})

test('P1.4 · an unknown effect is never retried on its own', (t) => {
  const { app, submit } = setup(t)
  // An uncertain effect is a person's to check, never retried alone.
  const uncertain = submit('resume', 'incierto')
  app.dispatch.finish(uncertain.id, 'failed', { outcome: 'uncertain', error: 'Actuó antes del corte' })
  assert.equal(app.agentTasks.get(uncertain.id).state, 'failed')
  const before = app.agentTasks.get(uncertain.id).attempts
  app.dispatch.recover()
  app.dispatch.recover()
  assert.equal(app.agentTasks.get(uncertain.id).state, 'failed')
  assert.equal(app.agentTasks.get(uncertain.id).outcome, 'uncertain')
  assert.equal(app.agentTasks.get(uncertain.id).attempts, before)
  assert.equal(app.dispatch.isRunning(uncertain.id), false)
})
