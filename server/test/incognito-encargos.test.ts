import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Work an incognito chat hands to another agent is incognito too (audit 2, A020): it runs in a thread of its own whose
 * conversation is incognito (nothing in the Bitácora, nothing to a remote service, never reused by work that is kept,
 * never in the export), and it goes when that chat ends: the task, its messages, the thread and its conversation.
 * Nothing the agents may do changes.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { endIncognito, exportData } = await import('../src/gate/privacy.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { staysOnMac } = await import('../src/services/side-providers.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

let script: (req: ChatRequest) => { text?: string; calls?: { name: string; args: unknown }[] } = () => ({ text: 'ok' })
/** Held until let go: a worker still at it. */
let hold: ((req: ChatRequest) => Promise<void> | undefined) | undefined
let n = 0
PROVIDERS.push({
  id: 'fake-incognito-work',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    await hold?.(req)
    const r = script(req)
    const k = ++n
    yield { type: 'done', finishReason: r.calls?.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const who = (req: ChatRequest) => String(req.cacheKey ?? '').replace(/^agent:/, '').replace(/:ask$/, '')
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('work an incognito chat hands to another agent stays incognito and goes with the chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-incognito-work-'))
  const app = new App({ dataDir: dir })
  try {
    app.db.setSetting('memory.reflectDelayMs', 3_600_000)
    app.db.setSetting('skills.reviewDelayMs', 3_600_000)
    const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-incognito-work', model: 'm', reasoning: 'off', ...extra } as any)
    const faro = mk('main', { role: 'main', name: 'Faro' })
    const worker = mk('research', { name: 'Investigador' })
    const chat = app.conversations.create(faro.id)
    app.conversations.update(chat.id, { incognito: true })
    const kept = app.conversations.create(faro.id)
    let answered = 0
    script = (req) => {
      if (who(req) === worker.id && req.messages.some((m) => m.content.includes('Encargo-')) && answered < 2) {
        answered++
        return { calls: [{ name: 'agent_task_update', args: { state: 'completed', message: `Hecho: ${req.messages.some((m) => m.content.includes('Encargo-privado')) ? 'resultado-privado' : 'resultado-guardado'}` } }] }
      }
      return { text: 'ok' }
    }
    const create = agentTools.find((t) => t.name === 'agent_task_create')! as unknown as { run: (args: Record<string, unknown>, ctx: unknown) => Promise<unknown> }
    const ctx = (conversationId: string, incognito: boolean) => ({ app, agent: app.agents.get(faro.id), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false, ...(incognito ? { incognito: true } : {}) }) as any

    await create.run({ to: worker.name, title: 'Encargo-privado sobre algo suyo', instructions: 'Encargo-privado: busca esto sin que quede nada', wait_seconds: 0 }, ctx(chat.id, true))
    const privateTask = app.db.get<{ id: string; thread_id: string; incognito: number }>("SELECT id, thread_id, incognito FROM agent_tasks WHERE title LIKE 'Encargo-privado%'")!
    assert.equal(privateTask.incognito, 1)
    await until(() => app.agentTasks.get(privateTask.id).state === 'completed')
    await until(() => app.runtime.running().length === 0)

    // It ran in a conversation of its own that is incognito: the worker's words stay on the Mac, no Bitácora row.
    const room = app.agentTasks.thread(privateTask.thread_id).conversationId!
    assert.equal(app.conversations.get(room).incognito, true)
    assert.equal(staysOnMac(app, { conversationId: room }), 'incognito')
    assert.equal(app.db.get("SELECT COUNT(*) AS n FROM activity WHERE title LIKE '%Encargo-privado%'")!.n, 0)
    // The export leaves it out while the chat lasts.
    assert.ok(!JSON.stringify(exportData(app.db)).includes('Encargo-privado'))

    // Work from a chat that is kept, between the same two agents, does not go on in that thread.
    await create.run({ to: worker.name, title: 'Encargo-guardado de siempre', instructions: 'Encargo-guardado: algo normal', wait_seconds: 0 }, ctx(kept.id, false))
    const keptTask = app.db.get<{ id: string; thread_id: string }>("SELECT id, thread_id FROM agent_tasks WHERE title LIKE 'Encargo-guardado%'")!
    assert.notEqual(keptTask.thread_id, privateTask.thread_id)
    await until(() => app.agentTasks.get(keptTask.id).state === 'completed')
    await until(() => app.runtime.running().length === 0)

    // The chat ends: nothing of the work it handed on is left.
    assert.equal(endIncognito(app, { agentId: faro.id }), 1)
    const left = (sql: string) => Number(app.db.get(sql)!.n)
    assert.equal(left("SELECT COUNT(*) AS n FROM agent_tasks WHERE title LIKE '%Encargo-privado%' OR instructions LIKE '%Encargo-privado%' OR result LIKE '%resultado-privado%'"), 0)
    assert.equal(left("SELECT COUNT(*) AS n FROM agent_messages WHERE body LIKE '%Encargo-privado%' OR body LIKE '%resultado-privado%'"), 0)
    assert.equal(left("SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%Encargo-privado%' OR content LIKE '%resultado-privado%'"), 0)
    assert.equal(left(`SELECT COUNT(*) AS n FROM conversations WHERE id = '${room}'`), 0)
    assert.equal(left(`SELECT COUNT(*) AS n FROM agent_threads WHERE id = '${privateTask.thread_id}'`), 0)
    // What is kept stays.
    assert.equal(app.agentTasks.get(keptTask.id).state, 'completed')
    assert.ok(app.agentTasks.thread(keptTask.thread_id).conversationId)
    assert.equal(left("SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%Encargo-guardado%'") > 0, true)
  } finally {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('work still going when the incognito chat ends runs to its end, and goes with nothing left once it has', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-incognito-work-'))
  const app = new App({ dataDir: dir })
  let release: () => void = () => {}
  const held = new Promise<void>((r) => (release = r))
  try {
    app.db.setSetting('memory.reflectDelayMs', 3_600_000)
    app.db.setSetting('skills.reviewDelayMs', 3_600_000)
    const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-incognito-work', model: 'm', reasoning: 'off', ...extra } as any)
    const faro = mk('main', { role: 'main', name: 'Faro' })
    const worker = mk('research', { name: 'Investigadora' })
    const chat = app.conversations.create(faro.id)
    app.conversations.update(chat.id, { incognito: true })
    let done = false
    hold = (req) => (who(req) === worker.id && !done ? held : undefined)
    script = (req) => {
      if (who(req) === worker.id && req.messages.some((m) => m.content.includes('Encargo-largo')) && !done) {
        done = true
        return { calls: [{ name: 'agent_task_update', args: { state: 'completed', message: 'Hecho: informe-largo' } }] }
      }
      return { text: 'ok' }
    }
    const create = agentTools.find((t) => t.name === 'agent_task_create')! as unknown as { run: (args: Record<string, unknown>, ctx: unknown) => Promise<unknown> }
    const ctx = { app, agent: app.agents.get(faro.id), conversationId: chat.id, runId: 'run_largo', signal: new AbortController().signal, depth: 0, tainted: false, incognito: true } as any
    await create.run({ to: worker.name, title: 'Encargo-largo de investigación', instructions: 'Encargo-largo: investiga a fondo', wait_seconds: 0 }, ctx)
    const task = app.db.get<{ id: string; thread_id: string }>("SELECT id, thread_id FROM agent_tasks WHERE title LIKE 'Encargo-largo%'")!
    await until(() => app.agentTasks.get(task.id).state === 'working')
    const room = app.agentTasks.thread(task.thread_id).conversationId!

    // She opens another chat with that agent: the chat ends, the work it handed on does not.
    assert.equal(endIncognito(app, { agentId: faro.id }), 1)
    assert.equal(app.agentTasks.get(task.id).state, 'working')
    assert.ok(app.db.get('SELECT 1 FROM conversations WHERE id = ?', room))
    // A sweep while it still works leaves it alone.
    endIncognito(app, { idleMs: 12 * 3_600_000 })
    assert.equal(app.agentTasks.get(task.id).state, 'working')

    release()
    await until(() => app.agentTasks.get(task.id).state === 'completed')
    await until(() => app.runtime.running().length === 0)
    // Once nothing of it is open, the next sweep removes it at once (the chat that asked is gone): no 12 h wait.
    endIncognito(app, { idleMs: 12 * 3_600_000 })
    const left = (sql: string) => Number(app.db.get(sql)!.n)
    assert.equal(left("SELECT COUNT(*) AS n FROM agent_tasks WHERE title LIKE '%Encargo-largo%' OR result LIKE '%informe-largo%'"), 0)
    assert.equal(left("SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%Encargo-largo%' OR content LIKE '%informe-largo%'"), 0)
    assert.equal(left("SELECT COUNT(*) AS n FROM agent_messages WHERE body LIKE '%Encargo-largo%' OR body LIKE '%informe-largo%'"), 0)
    assert.equal(left(`SELECT COUNT(*) AS n FROM conversations WHERE id = '${room}'`), 0)
    assert.equal(left(`SELECT COUNT(*) AS n FROM agent_threads WHERE id = '${task.thread_id}'`), 0)
  } finally {
    release()
    hold = undefined
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a finished task is not removed while something it asked for still runs: removing it would take that work with it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-incognito-work-'))
  const app = new App({ dataDir: dir })
  try {
    const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-incognito-work', model: 'm', reasoning: 'off', ...extra } as any)
    const faro = mk('main', { role: 'main', name: 'Faro' })
    const a = mk('research', { name: 'Ana' })
    const b = mk('research', { name: 'Bea' })
    const chat = app.conversations.create(faro.id)
    app.conversations.update(chat.id, { incognito: true })
    const ts = new Date().toISOString()
    const room = (worker: string) => {
      const c = app.conversations.create(worker, 'delegation', 'Encargos')
      app.db.run('UPDATE conversations SET incognito = 1 WHERE id = ?', c.id)
      return c.id
    }
    const thread = (id: string, requester: string, worker: string) => app.db.insert('agent_threads', { id, requester_agent_id: requester, worker_agent_id: worker, conversation_id: room(worker), created_at: ts, updated_at: ts })
    thread('thr_x', faro.id, a.id)
    thread('thr_y', a.id, b.id)
    const task = (id: string, thread: string, requester: string, worker: string, state: string, parent: string | null) =>
      app.db.insert('agent_tasks', { id, thread_id: thread, parent_id: parent, root_id: 'tsk_padre', requester_agent_id: requester, worker_agent_id: worker, origin_conversation_id: chat.id, title: `Encargo ${id}`, instructions: 'x', state, budget_usd: 1, dedupe_key: id, incognito: 1, created_at: ts, updated_at: ts })
    // Ana finished, but what she asked Bea for is still running.
    task('tsk_padre', 'thr_x', faro.id, a.id, 'completed', null)
    task('tsk_hija', 'thr_y', a.id, b.id, 'working', 'tsk_padre')
    assert.equal(endIncognito(app, { agentId: faro.id }), 1)
    const there = (id: string) => !!app.db.get('SELECT 1 FROM agent_tasks WHERE id = ?', id)
    assert.equal(there('tsk_hija'), true)
    assert.equal(there('tsk_padre'), true, 'the parent stays while its child runs')
    endIncognito(app, { idleMs: 12 * 3_600_000 })
    assert.equal(there('tsk_hija'), true)
    assert.equal(there('tsk_padre'), true)
    // Once Bea is done, the next sweep removes both and their threads' conversations.
    app.db.run("UPDATE agent_tasks SET state = 'completed' WHERE id = 'tsk_hija'")
    endIncognito(app, { idleMs: 12 * 3_600_000 })
    assert.equal(there('tsk_hija'), false)
    assert.equal(there('tsk_padre'), false)
    assert.equal(Number(app.db.get("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'delegation' AND incognito = 1")!.n), 0)
  } finally {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the same request from a kept chat and from an incognito one, while one is open, are two tasks: neither joins the other', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-incognito-work-'))
  const app = new App({ dataDir: dir })
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  try {
    app.db.setSetting('memory.reflectDelayMs', 3_600_000)
    app.db.setSetting('skills.reviewDelayMs', 3_600_000)
    const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-incognito-work', model: 'm', reasoning: 'off', ...extra } as any)
    const faro = mk('main', { role: 'main', name: 'Faro' })
    const worker = mk('research', { name: 'Investigador' })
    const chat = app.conversations.create(faro.id)
    app.conversations.update(chat.id, { incognito: true })
    const kept = app.conversations.create(faro.id)
    // The worker stays at it: the first task is still open when the second one is asked.
    hold = (req) => (who(req) === worker.id ? held : undefined)
    script = () => ({ text: 'ok' })
    const ask = (conversationId: string, incognito: boolean) =>
      app.dispatch.submit({ requester: app.agents.get(faro.id), worker: app.agents.get(worker.id), title: 'Hoteles en Lima', instructions: 'Busca hoteles', originConversationId: conversationId, originRunId: `run_${conversationId}`, tainted: false, cap: app.agents.get(faro.id).tools, waitSeconds: 0, incognito } as any)
    const first = ask(chat.id, true)
    const second = ask(kept.id, false)
    assert.notEqual(second.task.id, first.task.id, 'a kept chat does not join incognito work')
    assert.equal(!!second.existing, false)
    assert.equal(app.agentTasks.get(first.task.id).incognito, true)
    assert.equal(app.agentTasks.get(second.task.id).incognito, false)
    // The same request again from each side joins its own.
    assert.equal(ask(chat.id, true).task.id, first.task.id)
    assert.equal(ask(kept.id, false).task.id, second.task.id)
  } finally {
    hold = undefined
    release()
    await new Promise((r) => setTimeout(r, 50))
    app.runtime.stopAll()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
