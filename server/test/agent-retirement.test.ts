import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'

process.env.FARO_SECRETS = 'file'
// The same tests can probe an immutable baseline without copying a test into that source tree.
const source = process.env.FARO_RETIREMENT_SOURCE ?? resolve(import.meta.dirname, '..')
const load = (path: string) => import(pathToFileURL(join(source, path)).href)
const { App } = await load('src/app.ts')
const { PROVIDERS } = await load('src/providers/catalog.ts')
const { QueueStore } = await load('src/agents/queue-store.ts')
const { Auth } = await load('src/api/auth.ts')
const { createApi } = await load('src/api/http.ts')
const { createAsk, getAsk } = await load('src/services/attention.ts')
const { bus } = await load('src/bus.ts')
const holds = new Map<string, { wait: Promise<void>; release: () => void; signal?: AbortSignal; calls: number; before?: string; late?: string }>()
PROVIDERS.push({ id: 'retirement-test', label: 'Retirement test', auth: 'none', defaultBaseUrl: 'http://unused.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) {
    const hold = holds.get(req.agentId)
    if (hold) {
      hold.signal = req.signal; hold.calls++
      if (hold.before) yield { type: 'text', delta: hold.before }
      await hold.wait
      if (hold.late) yield { type: 'text', delta: hold.late }
    }
    yield { type: 'done', finishReason: 'stop', message: { role: 'assistant', content: 'Synthetic result' }, usage: { input: 1, output: 1, cachedInput: 0 } }
  }, async models() { return [{ id: 'synthetic', tools: true, vision: false }] },
})
const tick = () => new Promise<void>((r) => setTimeout(r, 5))
async function until(check: () => boolean) {
  const end = Date.now() + 4000
  while (!check() && Date.now() < end) await tick()
  assert.ok(check(), 'synthetic operation reached its checkpoint')
}
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-agent-retirement-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'ask')
  const make = (name: string, role = 'specialist') => app.agents.create({ template: 'research', name, role, provider: 'retirement-test', model: 'synthetic', tools: [] })
  const main = make('Main', 'main'), worker = make('Leaving'), other = make('Staying')
  const chat = app.conversations.create(worker.id), otherChat = app.conversations.create(other.id)
  app.agents.update(worker.id, { notes: 'Synthetic notebook kept' })
  const block = (id: string) => {
    let release!: () => void
    const wait = new Promise<void>(r => { release = r })
    const value = { wait, release, calls: 0 } as { wait: Promise<void>; release: () => void; signal?: AbortSignal; calls: number; before?: string; late?: string }
    holds.set(id, value); return value
  }
  const rows = () => new QueueStore(app.db).all()
  t.after(async () => { for (const a of [main, worker, other]) { holds.get(a.id)?.release(); holds.delete(a.id) } await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, main, worker, other, chat, otherChat, block, rows }
}
async function retireHttp(app: any, id: string) {
  const admin = 'synthetic-retirement-admin-token-32'
  const handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  try {
    const port = (server.address() as any).port
    const res = await fetch(`http://127.0.0.1:${port}/api/agents/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } })
    assert.equal(res.status, 200, await res.text())
  } finally { await new Promise<void>(r => server.close(() => r())) }
}
async function askTool(app: any, agent: any, conversation: any, runs: string[], title: string) {
  const tool = { name: 'retirement_probe', group: 'web', parameters: { type: 'object', properties: {} },
    describe: () => ({ tool: 'retirement_probe', category: 'send', tier: 2, title, details: {} }),
    run: async () => { runs.push(title); return { content: 'Synthetic effect' } },
  }
  const ctx = { app, agent, conversationId: conversation.id, runId: 'synthetic', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  await (app.runtime as any).execute({ id: title, name: tool.name, arguments: '{}' }, [tool], ctx)
  const row = app.db.get("SELECT id FROM approvals WHERE conversation_id = ? AND title = ? AND status = 'pending'", conversation.id, title)
  assert.ok(row, 'real gate created the synthetic approval')
  return row.id as string
}

test('HTTP retirement aborts the running worker and drops its whole queue without deleting history or stopping another worker', async t => {
  const { app, worker, other, chat, otherChat, block, rows } = fixture(t)
  const a = block(worker.id), b = block(other.id)
  app.runtime.send(chat.id, { text: 'First synthetic task', source: 'mac' })
  app.runtime.send(otherChat.id, { text: 'Independent synthetic task', source: 'mac' })
  await until(() => !!a.signal && !!b.signal)
  app.runtime.send(chat.id, { text: 'Queued human instruction', source: 'mac' })
  app.runtime.resume(chat.id, 'Queued synthetic result', 'agent:test', false)
  assert.ok(rows().filter((r: any) => r.conversationId === chat.id).length >= 3)
  await retireHttp(app, worker.id)
  assert.equal(a.signal?.aborted, true)
  assert.equal(b.signal?.aborted, false)
  a.release()
  await until(() => !app.runtime.isRunning(chat.id))
  assert.equal(a.calls, 1)
  assert.equal(rows().some((r: any) => r.conversationId === chat.id), false)
  assert.equal(app.db.get('SELECT archived, notes FROM agents WHERE id = ?', worker.id).archived, 1)
  assert.equal(app.db.get('SELECT notes FROM agents WHERE id = ?', worker.id).notes, 'Synthetic notebook kept')
  const kept = app.conversations.messages(chat.id)
  assert.equal(kept.filter((m: any) => m.content === 'Queued human instruction').length, 1)
  assert.equal(kept.find((m: any) => m.content === 'Queued human instruction').meta?.queued, undefined)
  assert.ok(app.db.get('SELECT 1 FROM conversations WHERE id = ?', chat.id))
  assert.equal(app.runtime.isRunning(otherChat.id), true)
})

for (const paused of [false, true]) test(`retirement withdraws waiting approvals and asks while paused=${paused}, leaving the other agent's pending approval intact`, async t => {
  const { app, worker, other, chat, otherChat } = fixture(t), runs: string[] = []
  const approval = await askTool(app, worker, chat, runs, 'Leaving approval')
  const otherApproval = await askTool(app, other, otherChat, runs, 'Staying approval')
  const ask = createAsk(app, { agentId: worker.id, conversationId: chat.id, originConversationId: chat.id, tainted: false, question: 'Which synthetic color?', why: 'Synthetic test', options: [{ label: 'Blue', then: 'Use blue' }, { label: 'Red', then: 'Use red' }], origin: 'chat', foreground: true }).ask
  app.db.setSetting('paused', paused)
  app.agents.archive(worker.id)
  await tick()
  assert.equal(app.approvals.get(approval).status, 'expired')
  assert.throws(() => app.approvals.decide(approval, 'approve', { by: 'mac', strong: true }), /resol|resolved/)
  assert.equal(getAsk(app.db, ask.id).status, 'withdrawn')
  assert.equal(app.approvals.get(otherApproval).status, 'pending')
  assert.deepEqual(runs, [])
})

test('a yes immediately before archive cannot race a late approved callback into a new turn', async t => {
  const { app, worker, chat, rows } = fixture(t), runs: string[] = []
  const approval = await askTool(app, worker, chat, runs, 'Racing approval')
  app.approvals.decide(approval, 'approve', { by: 'mac', strong: true })
  app.agents.archive(worker.id)
  await tick()
  assert.deepEqual(runs, [])
  assert.equal(app.db.get('SELECT step_state FROM approvals WHERE id = ?', approval).step_state, 'dropped')
  assert.equal(rows().length, 0)
})

test('already approved work waiting behind a running turn is discarded on retirement', async t => {
  const { app, worker, chat, block, rows } = fixture(t), runs: string[] = []
  const hold = block(worker.id)
  app.runtime.send(chat.id, { text: 'Working', source: 'mac' })
  await until(() => !!hold.signal)
  const approval = await askTool(app, worker, chat, runs, 'Queued approved effect')
  app.approvals.decide(approval, 'approve', { by: 'mac', strong: true })
  await until(() => rows().some((r: any) => r.kind === 'approved'))
  app.agents.archive(worker.id)
  hold.release()
  await until(() => !app.runtime.isRunning(chat.id))
  assert.deepEqual(runs, [])
  assert.equal(app.db.get('SELECT step_state FROM approvals WHERE id = ?', approval).step_state, 'dropped')
  assert.equal(rows().length, 0)
})

test('retired routines are removed and released, and late running callbacks cannot bring them back', async t => {
  const { app, worker, other, chat, block } = fixture(t)
  const make = (agentId: string, title: string, conversationId?: string) => app.tasks.create({ agentId, title, instructions: 'Synthetic routine', schedule: { type: 'interval', minutes: 60 }, conversationId })
  const first = make(worker.id, 'Running routine', chat.id), second = make(worker.id, 'Queued routine', chat.id), independent = make(other.id, 'Other routine')
  const hold = block(worker.id)
  const running = app.runtime.runTask(first)
  await until(() => !!hold.signal)
  const queued = app.runtime.runTask(second)
  app.agents.archive(worker.id)
  hold.release()
  await Promise.all([running, queued])
  // Removed, not switched off and kept: nothing stays listed as something Faro still does for an agent that left.
  assert.deepEqual(app.tasks.list(worker.id), [])
  assert.equal(app.tasks.get(independent.id).enabled, true)
  await app.runtime.runTask(first) // a scheduler's stale snapshot is harmless
  assert.equal(hold.calls, 1)
  assert.deepEqual(app.tasks.list(worker.id), [])
})

function assignment(app: any, requester: any, worker: any, conversationId: string, name: string) {
  const thread = app.agentTasks.threadFor(requester.id, worker.id)
  return app.agentTasks.create({ thread, parentId: null, requesterAgentId: requester.id, workerAgentId: worker.id, originConversationId: conversationId, originRunId: null, title: name, instructions: 'Synthetic assignment', mode: 'notify', onDone: 'resume', priority: 1, depth: 1, chain: [requester.id], cap: [], tainted: false, budgetUsd: 1, dedupeKey: name })
}

test('assignment cancellation preserves its ledger and does not cancel independent work by another worker', async t => {
  const { app, main, worker, other, chat, otherChat } = fixture(t)
  const assigned = ['submitted', 'working', 'input-required'].map(state => {
    const task = assignment(app, main, worker, chat.id, state)
    app.agentTasks.update(task.id, { state }); return task
  })
  const independent = assignment(app, main, other, otherChat.id, 'independent')
  app.agentTasks.update(independent.id, { state: 'working' })
  const outbound = assignment(app, worker, other, chat.id, 'already delegated elsewhere')
  app.agentTasks.update(outbound.id, { state: 'working' })
  app.agents.archive(worker.id)
  for (const task of assigned) {
    assert.equal(app.agentTasks.get(task.id).state, 'canceled')
    assert.ok(app.agentTasks.messages(task.id).some((m: any) => m.type === 'cancel'))
  }
  assert.equal(app.agentTasks.get(independent.id).state, 'working')
  assert.equal(app.agentTasks.get(outbound.id).state, 'working')
  // The other worker may finish. Its durable result becomes mailbox/history data, never a resurrection.
  app.dispatch.finish(outbound.id, 'completed', { result: 'Preserved synthetic outcome' })
  assert.ok(app.agentTasks.get(outbound.id).deliveredAt)
  assert.equal(app.agentTasks.get(outbound.id).result, 'Preserved synthetic outcome')
  assert.equal(app.runtime.isRunning(chat.id), false)
})

test('archived workers reject send/enqueue/resume and recovery cannot run stale durable work or a prelude', async t => {
  const { app, worker, chat, rows } = fixture(t)
  app.agents.archive(worker.id)
  app.db.setSetting('paused', true)
  assert.throws(() => app.runtime.send(chat.id, { text: 'Too late', source: 'mac' }), /encontr|found/)
  app.db.setSetting('paused', false)
  let prelude = 0
  assert.throws(() => app.runtime.enqueue(chat.id, { kind: 'resume', input: { text: 'Late queue', source: 'continue' }, opts: { depth: 0 }, prelude: async () => { prelude++; return '' } }), /encontr|found/)
  assert.equal(app.runtime.resume(chat.id, 'Late result', 'agent:test', false, false, undefined, 'late-receipt'), false)
  assert.equal(app.db.setting(`resume.receipt:${chat.id}:late-receipt`, false), false)
  new QueueStore(app.db).add(chat.id, { kind: 'person', input: { text: 'Stale persisted work', source: 'mac' }, opts: { depth: 0 } })
  app.runtime.recover()
  await tick()
  assert.equal(rows().length, 0)
  assert.equal(prelude, 0)
  assert.equal(app.runtime.isRunning(chat.id), false)
})

test('a deferred routine bookkeeping retry cannot bring back a retired worker\'s routine after storage recovers', async t => {
  const { app, worker } = fixture(t)
  const task = app.tasks.create({ agentId: worker.id, title: 'Synthetic delayed bookkeeping', instructions: 'Synthetic work', schedule: { type: 'interval', minutes: 60 } })
  const ran = app.tasks.ran.bind(app.tasks)
  app.tasks.ran = () => { throw new Error('Synthetic storage refusal') }
  await app.runtime.runTask(task)
  assert.equal(app.runtime.routineBlocked(task.id), true)
  app.agents.archive(worker.id)
  app.tasks.ran = ran
  app.runtime.settle()
  assert.deepEqual(app.tasks.list(worker.id), [], 'the routine left with its agent and the late write did not bring it back')
  assert.equal(app.runtime.routineBlocked(task.id), false)
})

for (const partial of [false, true]) test(`a buffered provider completion after retirement is stopped, preserving only already-visible partial text=${partial}`, async t => {
  const { app, worker, chat, block } = fixture(t)
  const hold = block(worker.id)
  if (partial) { hold.before = 'Already visible'; hold.late = 'Never publish this late text' }
  const done: string[] = [], failed: string[] = [], deltas: string[] = []
  const unsub = bus.subscribe((e: any) => { if (e.type === 'message.delta' && e.conversationId === chat.id && e.kind === 'text') deltas.push(e.delta) })
  t.after(unsub)
  app.runtime.enqueue(chat.id, { kind: 'person', input: { text: 'Synthetic instruction', source: 'mac' }, opts: { depth: 0 }, done: (value: string) => done.push(value), fail: (e: Error) => failed.push(e.message) })
  await until(() => !!hold.signal && (!partial || deltas.includes('Already visible')))
  app.agents.archive(worker.id)
  hold.release()
  await until(() => !app.runtime.isRunning(chat.id))
  assert.deepEqual(done, [])
  assert.equal(failed.length, 1)
  const messages = app.conversations.messages(chat.id)
  assert.equal(messages.some((m: any) => m.source === 'agent' && m.content === 'Synthetic result'), false)
  assert.equal(deltas.includes('Never publish this late text'), false)
  if (partial) assert.equal(messages.filter((m: any) => m.source === 'stopped' && m.content === 'Already visible…').length, 1)
})

test('recovery after archive-before-hook retains queued words, existing queued markers and already-stored running input exactly once', async t => {
  const { app, worker, chat, block, rows } = fixture(t)
  const hold = block(worker.id), store = new QueueStore(app.db)
  store.add(chat.id, { kind: 'person', input: { text: 'Not stored yet', source: 'mac' }, opts: { depth: 0 } })
  const kept = app.conversations.add(chat.id, { role: 'user', content: 'Already queued', source: 'mac', meta: { queued: true } })
  store.add(chat.id, { kind: 'person', input: { text: kept.content, source: 'mac', messageId: kept.id }, opts: { depth: 0 } })
  const running = store.add(chat.id, { kind: 'person', input: { text: 'Already running', source: 'mac' }, opts: { depth: 0 } })
  store.started(running)
  app.conversations.add(chat.id, { role: 'user', content: 'Already running', source: 'mac' })
  store.add(chat.id, { kind: 'resume', input: { text: 'Durable hidden result', source: 'agent:test', hidden: true }, opts: { depth: 0 } })
  app.db.update('agents', worker.id, { archived: 1 }) // crash window: archive committed, cleanup hook did not run
  app.runtime.recover()
  app.runtime.recover()
  const messages = app.conversations.messages(chat.id, { includeHidden: true })
  for (const text of ['Not stored yet', 'Already queued', 'Already running', 'Durable hidden result']) assert.equal(messages.filter((m: any) => m.content === text).length, 1, text)
  assert.equal(app.conversations.message(kept.id).meta?.queued, undefined)
  assert.equal(messages.find((m: any) => m.content === 'Durable hidden result').hidden, true)
  assert.equal(rows().length, 0)
  assert.equal(hold.calls, 0)
})

test('recovery keeps the durable row if preserving its archived-chat input fails, and a retry stores it once', t => {
  const { app, worker, chat, rows } = fixture(t)
  const store = new QueueStore(app.db)
  store.add(chat.id, { kind: 'person', input: { text: 'Do not lose these words', source: 'mac' }, opts: { depth: 0 } })
  app.db.update('agents', worker.id, { archived: 1 })
  const add = app.conversations.add.bind(app.conversations)
  app.conversations.add = () => { throw new Error('Synthetic write failure') }
  assert.throws(() => app.runtime.recover(), /Synthetic write failure/)
  assert.equal(rows().length, 1)
  app.conversations.add = add
  app.runtime.recover()
  assert.equal(rows().length, 0)
  assert.equal(app.conversations.messages(chat.id).filter((m: any) => m.content === 'Do not lose these words').length, 1)
})
