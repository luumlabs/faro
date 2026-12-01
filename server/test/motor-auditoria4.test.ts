import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
const { taskOrder, friendlyProviderError } = await import('../src/agents/runtime.ts')
const { refusedReply } = await import('../src/providers/types.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
let respond: (req: any) => Promise<any> | any
const requests: any[] = []
PROVIDERS.push({ id: 'audit4-turns', label: 'Synthetic', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) { requests.push(req); const message = await respond(req); yield { type: 'done', usage: { input: 1, output: 1, cachedInput: 0 }, finishReason: message.toolCalls?.length ? 'tool_calls' : 'stop', message: { role: 'assistant', ...message } } as any },
  async models() { return [{ id: 'fake', tools: true, vision: false }] },
})
function fixture(t: any) {
  requests.length = 0; respond = () => ({ content: 'Done' }); setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-audit4-turns-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000); app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'audit4-turns', model: 'fake' })
  const chat = app.conversations.create(agent.id)
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); setLanguage('es') })
  const ctx = { app, agent, conversationId: chat.id, runId: 'fake-run', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  return { app, agent, chat, ctx, rt: app.runtime as any }
}
function gate() { let open!: () => void; const promise = new Promise<void>(r => { open = r }); return { open, promise } }

test('C021: a forget request absorbed by a running turn erases the memory and informs the model', async t => {
  const { app, chat } = fixture(t); const held = gate(); t.after(held.open)
  app.memory.remember({ content: 'Toma levotiroxina cada mañana por el hipotiroidismo', sensitive: true })
  respond = async () => { if (requests.length === 1) { await held.promise; return { content: '', toolCalls: [{ id: 'first', name: 'memory_search', arguments: '{"query":"nada"}' }] } } return { content: 'Forgotten' } }
  app.runtime.send(chat.id, { text: 'Busca algo', source: 'mac' })
  await until(() => requests.length === 1)
  app.runtime.send(chat.id, { text: 'Olvida lo de la levotiroxina, no quiero que lo guardes', source: 'mac' })
  held.open(); await until(() => !app.runtime.isRunning(chat.id))
  assert.equal(app.db.get('SELECT COUNT(*) n FROM memories')?.n, 0)
  assert.match(JSON.stringify(requests.at(-1)?.messages), /Faro ya lo hizo en código/)
})

test('C023: a private continuation in a kept conversation never permits remote recall', async t => {
  const { app, chat } = fixture(t); const remote: any[] = []
  app.memory.recall = (async (_q: any, _a: any, opts: any) => { remote.push(opts.remote); return [] }) as any
  await app.runtime.turn(chat.id, { text: 'Private receipt', source: 'provider-key', hidden: true }, { depth: 0, incognito: true })
  assert.deepEqual(remote, [false])
})

for (const status of ['denied', 'expired', 'approved']) test(`C022: ${status} continuation retains its scope and privacy`, async t => {
  const { rt, ctx } = fixture(t); const items: any[] = []
  rt.enqueue = (_id: any, item: any) => { items.push(item); return { runId: 'fake', queued: true } }
  const step = { conversationId: ctx.conversationId, approvalId: 'fake', title: 'Synthetic', ctx: { ...ctx, depth: 2, background: true, incognito: true, cap: ['memory'] }, decided: { status }, track: { failed() {} } }
  rt.follow(step)
  assert.equal(items.length, 1); assert.equal(items[0].opts.depth, 2); assert.equal(items[0].opts.incognito, true)
  assert.equal(items[0].opts.background, true); assert.deepEqual(items[0].opts.cap, ['memory'])
})

test('C022: stored approval scope retains incognito when rebuilt after restart', async t => {
  const { rt, app, ctx } = fixture(t)
  const tool = (await import('../src/tools/core.ts')).coreTools.find(t => t.name === 'memory_remember')!
  const args = { content: 'Synthetic fact' }; const action = await tool.describe(args as any, ctx as any)
  const asked = app.approvals.ask({ agentId: ctx.agent.id, conversationId: ctx.conversationId, action, tainted: false, reason: 'Synthetic' } as any).approval
  const store = new QueueStore(app.db)
  store.stepAsked(asked.id, { tool: tool.name, args, key: 'synthetic', depth: 2, background: true, tainted: false, cap: ['memory'], incognito: true })
  assert.equal(rt.rebuildStep(store.openSteps()[0], ctx.conversationId).ctx.incognito, true)
  // Also test the live writer, not only reconstruction.
  await rt.askStep({ agentId: ctx.agent.id, conversationId: ctx.conversationId, action, tainted: false, reason: 'Synthetic' }, { tool, args, ctx: { ...ctx, incognito: true }, action, retryKey: 'another', track: { failed() {} } })
  assert.ok(store.openSteps().every(s => s.step.incognito))
})

for (const cut of ['closing', 'lock', 'her']) test(`C036: unstarted merged approvals survive ${cut} only when it is not her Stop`, async t => {
  const { rt, ctx, app } = fixture(t); const ac = new AbortController(); const states = new Map<string, string>(); const queued: string[] = []
  const expiresAt = Date.now() + 60_000
  const origGet = app.approvals.get.bind(app.approvals)
  app.approvals.get = ((id: string) => (id === 'first' || id === 'second' ? ({ id, status: 'approved', expiresAt: new Date(expiresAt).toISOString() } as any) : origGet(id))) as any
  rt.setStep = (id: string, state: string) => states.set(id, state)
  rt.enqueueApproved = (step: any) => queued.push(step.approvalId)
  rt.runApprovedStep = async () => { if (cut === 'closing') rt.closing = true; ac.abort({ by: cut }); throw new Error('cut') }
  const steps = ['first', 'second'].map(approvalId => ({ approvalId, title: approvalId, action: { category: 'read', tier: 0 }, ctx, expiresAt }))
  await rt.runApproved(ctx.conversationId, steps, ac.signal)
  assert.equal(states.get('first'), 'done'); assert.equal(states.get('second'), cut === 'her' ? 'dropped' : 'queued')
  assert.deepEqual(queued, cut === 'lock' ? ['second'] : [])
  rt.closing = false
})

test('C037: late routine orders include their scheduled time and lateness', () => {
  const at = new Date(Date.now() - 12 * 3_600_000).toISOString()
  const text = taskOrder({ title: 'Dentist', instructions: 'Remind me', nextRunAt: at }, false)
  assert.ok(text.includes(at)); assert.match(text, /720 minutos tarde/)
})

for (const cut of ['stop', 'pause', 'quit']) test(`C041: ${cut} ends the turn while shared compaction remains pending`, async t => {
  const { app, chat } = fixture(t); const held = gate(); t.after(held.open); let compacting = false
  app.db.setSetting('context.budgetTokens', 1)
  app.reflection.compact = (async () => { compacting = true; await held.promise }) as any
  app.runtime.send(chat.id, { text: 'Synthetic long history '.repeat(50), source: 'mac' })
  await until(() => compacting)
  if (cut === 'quit') app.runtime.stopAll()
  else { if (cut === 'pause') app.db.setSetting('paused', true); app.runtime.stop(chat.id) }
  await until(() => !app.runtime.isRunning(chat.id), 1500, 'turn stops before compaction completes')
  held.open()
})

for (const cut of [false, true]) test(`C085: routine failure after an effect reports uncertainty without changing watch handling, cut=${cut}`, async t => {
  const { app, agent, rt } = fixture(t)
  const task = app.tasks.create({ agentId: agent.id, title: 'Synthetic send', instructions: 'Fake', schedule: { type: 'once', at: new Date().toISOString() } })
  rt.enqueue = (_id: string, item: any) => { item.fail(new Error(cut ? 'Detenido por tu persona' : 'Synthetic provider failed'), cut, true, item.opts); return {} }
  let failed = 0, taken = 0
  await app.runtime.runTask(task, { lines: [], failed: () => { failed++ }, taken: () => { taken++ } })
  assert.equal(failed, cut ? 0 : 1, 'failed watch news remains pending for its existing continuation/retry')
  assert.equal(taken, cut ? 1 : 0, 'only her explicit Stop acknowledges watch news')
  if (cut) assert.match(app.tasks.get(task.id).lastResult!, /^Falló: Detenido por tu persona/, 'her Stop remains distinct from a failure streak')
  assert.match(app.tasks.get(task.id).lastResult!, /^Falló: .*puede que parte se hiciera/)
  assert.ok(app.db.get("SELECT 1 FROM activity WHERE kind = 'uncertain'"))
})

for (const state of ['queued', 'running']) for (const passOn of [true, false]) test(`C143: restored ${state} delegation continuation forwards only passOn=${passOn}`, async t => {
  const { app, agent, rt } = fixture(t); const thread = app.conversations.create(agent.id, 'delegation'); const forwarded: string[] = []
  app.dispatch.continued = ((_id: string, answer: string) => forwarded.push(answer)) as any
  const store = new QueueStore(app.db)
  const row = store.add(thread.id, { kind: 'resume', input: { text: 'Private receipt', source: 'provider-key', hidden: true }, opts: { depth: 0, passOn } })!
  if (state === 'running') { store.started(row); app.conversations.add(thread.id, { role: 'user', content: 'Private receipt', source: 'provider-key', hidden: true }) }
  rt.recover({ rows: store.all(), steps: [] })
  await until(() => !app.runtime.isRunning(thread.id))
  assert.deepEqual(forwarded, passOn ? ['Done'] : [])
})

for (const group of ['mac', 'mail', 'payments', 'mcp', 'browser']) test(`B005: timed-out ${group} call is stopped once and then identical retry passes`, async t => {
  const { app, rt, ctx } = fixture(t); app.db.setSetting('tools.timeoutMs', 5); let calls = 0
  const tool: any = { name: `synthetic_${group}`, group, run: async (_args: any, c: any) => { calls++; return new Promise((_resolve, reject) => c.signal.addEventListener('abort', () => reject(c.signal.reason), { once: true })) } }
  const action: any = { tool: tool.name, category: group === 'payments' ? 'payments' : group === 'mcp' ? 'mcp' : 'messages', tier: 2, title: 'Synthetic send' }
  const args = { text: 'Synthetic' }
  const result = await rt.runGranted(tool, args, ctx, action, undefined, { failed() {} })
  assert.equal(result.outcome, 'unverified'); assert.ok(rt.repeated(ctx.conversationId, action, args)); assert.equal(rt.repeated(ctx.conversationId, action, args), undefined)
  await rt.runGranted(tool, args, ctx, action, undefined, { failed() {} }); assert.equal(calls, 2)
})

test('C145: provider failures and empty refusals follow the selected language at call time', () => {
  setLanguage('en')
  try {
    for (const error of [{ status: 402 }, { status: 401 }, { status: 429 }, { status: 404 }, { code: 'stream_busy' }, { code: 'stream_idle' }, new Error('terminated'), new Error('fetch failed'), { status: 500 }, new Error('synthetic')]) {
      assert.doesNotMatch(friendlyProviderError(error, 'Provider', 'Model'), /Tu cuenta|no aceptó|saturado|El modelo|Dime|Se cortó|No hay|tuvo un problema|No pude/)
    }
    assert.match(refusedReply(), /provider’s safety filter/)
    setLanguage('es'); assert.match(refusedReply(), /filtro de seguridad/)
  } finally { setLanguage('es') }
})
