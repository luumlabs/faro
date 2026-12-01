import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/* Frente «motor», tercera auditoría: los turnos, lo que ella pidió y decidió, y lo que un corte deja atrás. */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest) => Reply | Promise<Reply> = () => ({ text: 'Vale' })
const requests: ChatRequest[] = []
let calls = 0

PROVIDERS.push({
  id: 'fake-mt3',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined, onRetry: undefined })))
    const r = await script(req)
    if (r.hold) await r.hold
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 100, output: 10, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `m${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}

function setup(dir = mkdtempSync(join(tmpdir(), 'faro-mt3-'))) {
  requests.length = 0
  script = () => ({ text: 'Vale' })
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-mt3', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: any = {}) => app.agents.create({ template, provider: 'fake-mt3', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = app.agents.list().find((a) => a.role === 'main') ?? mk('main', { role: 'main' })
  const chat = app.conversations.create(faro.id)
  const cleanup = async (keep = false) => {
    await app.stop()
    if (!keep) rmSync(dir, { recursive: true, force: true })
  }
  return { app, faro, chat, mk, dir, cleanup }
}

const threadOf = (app: any, taskId: string) => app.db.get('SELECT h.conversation_id AS c FROM agent_tasks t JOIN agent_threads h ON h.id = t.thread_id WHERE t.id = ?', taskId)?.c as string
const track = () => ({ retryKey: 'k', personal: false, failed() {} })
const ctxFor = (app: any, agent: any, conversationId: string, signal = new AbortController().signal) => ({ app, agent, conversationId, runId: 'run_x', signal, depth: 0, tainted: false })
const pendingIn = (app: any, conversationId: string) => app.approvals.list('pending').filter((a: any) => a.conversationId === conversationId)

test('a connector step outside Faro that the runtime\'s own timer cuts is told as maybe done, never as a plain failure, and the same call is checked before it runs again (B005)', async () => {
  const { app, faro, chat, cleanup } = setup()
  app.db.setSetting('tools.timeoutMs', 40)
  let runs = 0
  // As services/mcp.ts behaves: the upload goes on past the runtime's timer, and its own «unverified» comes too late.
  const upload = {
    name: 'mcp__drive_upload',
    group: 'mcp',
    description: '',
    parameters: {},
    describe: () => action,
    run: (_a: unknown, ctx: { signal: AbortSignal }) => {
      runs++
      return new Promise((resolve) => ctx.signal.addEventListener('abort', () => setTimeout(() => resolve({ content: 'Quizá se subió', outcome: 'unverified' }), 20)))
    },
  }
  const action = { tool: 'mcp__drive_upload', category: 'mcp', tier: 2, title: 'Subir informe.pdf', details: {}, mcpReplay: 'drive|upload|informe.pdf' }
  const r = await (app.runtime as any).runGranted(upload, {}, ctxFor(app, faro, chat.id), action, undefined, track())
  assert.equal(runs, 1)
  assert.equal(r.outcome, 'unverified')
  assert.match(r.content, /tardó demasiado/)
  assert.match(r.content, /No sé si el cambio llegó a hacerse/)
  assert.match((app.runtime as any).repeated(chat.id, action, {}) ?? '', /quedó sin confirmar/, 'the same upload again is checked first')
  assert.ok(app.activity.list(20).some((a: any) => a.kind === 'action' && a.title === 'Subir informe.pdf' && JSON.stringify(a).includes('uncertain')), 'the Bitácora tells it as maybe done')
  await cleanup()
})

test('a timed-out Mac step is reported as uncertain, warns once and then permits an identical retry (B005 decision)', async () => {
  const { app, faro, chat, cleanup } = setup()
  app.db.setSetting('tools.timeoutMs', 40)
  let runs = 0
  const click = {
    name: 'mac_click',
    group: 'mac',
    description: '',
    parameters: {},
    describe: () => action,
    run: (_a: unknown, ctx: { signal: AbortSignal }) => {
      runs++
      return new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)))
    },
  }
  const action = { tool: 'mac_click', category: 'mac', tier: 2, effect: 'enviar', title: 'Enviar el correo en Mail', details: {}, app: 'Mail' }
  const r = await (app.runtime as any).runGranted(click, {}, ctxFor(app, faro, chat.id), action, undefined, track())
  assert.equal(runs, 1)
  // What it tells is unchanged: maybe done, and the Bitácora says so.
  assert.equal(r.outcome, 'unverified')
  assert.match(r.content, /No sé si el cambio llegó a hacerse/)
  assert.ok(app.activity.list(20).some((a: any) => a.kind === 'action' && a.title === 'Enviar el correo en Mail' && JSON.stringify(a).includes('uncertain')))
  // Her decision extends the one-time check to Mac; the next identical attempt goes through.
  assert.match((app.runtime as any).repeated(chat.id, action, {}) ?? '', /quedó sin confirmar/)
  assert.equal((app.runtime as any).repeated(chat.id, action, {}), undefined)
  await (app.runtime as any).runGranted(click, {}, ctxFor(app, faro, chat.id), action, undefined, track())
  assert.equal(runs, 2)
  await cleanup()
})

test('a key she gives after the task that waited for it has ended still gets its answer to whoever asked (B022)', async () => {
  const { app, faro, chat, mk, cleanup } = setup()
  const worker = mk('research')
  script = (req) => {
    const said = JSON.stringify(req.messages)
    if (said.includes('Resultado anterior')) return { text: 'Otra cosa.' }
    if (said.includes('Clave guardada')) return { text: 'Conectado.' }
    return { text: said.includes('Conecta la cuenta') ? 'Espero la clave.' : 'Vale' }
  }
  const { task } = app.dispatch.submit({ requester: faro, worker, title: 'Conectar', instructions: 'Conecta la cuenta', originConversationId: chat.id, originRunId: 'x', tainted: false, cap: faro.tools, waitSeconds: 0 })
  await until(() => app.agentTasks.get(task.id).state === 'completed')
  await until(() => !app.runtime.running().length)
  assert.equal(app.agentTasks.get(task.id).result, 'Espero la clave.')
  const thread = threadOf(app, task.id)
  // services/provider-key.ts, once she saved the key: keyed, after the task ended.
  assert.equal(app.runtime.resume(thread, '[Clave guardada]', 'provider-key', false, false, undefined, 'provider-key:r1'), true)
  await until(() => app.agentTasks.get(task.id).result === 'Conectado.', 5000, 'the thread\'s answer as the task\'s result')
  await until(() => !app.runtime.running().length)
  assert.ok(app.conversations.messages(chat.id, { includeHidden: true }).some((m: any) => /Conectado\./.test(m.content)), 'in the requester\'s chat')
  // A result the dispatcher delivers to the thread is already an answer to someone: it is not passed on again.
  assert.equal(app.runtime.resume(thread, 'Resultado anterior', 'agent:otro', false, false, undefined, 'agent-result:t_x:m_x'), true)
  await until(() => app.conversations.messages(thread).some((m: any) => m.role === 'assistant' && m.content === 'Otra cosa.'))
  await until(() => !app.runtime.running().length)
  assert.equal(app.agentTasks.get(task.id).result, 'Conectado.')
  await cleanup()
})

test('a group she switches off in Ajustes while a turn runs is off from its next step on (B027)', async () => {
  const { app, chat, cleanup } = setup()
  let first = true
  script = () => {
    if (!first) return { text: 'Vale' }
    first = false
    // Her switch, from her iPhone, after the turn built its list.
    app.db.setSetting('capabilities.disabled', ['memory'])
    return { calls: [{ name: 'memory_remember', args: { content: 'Le gusta el té verde', importance: 4 } }] }
  }
  app.runtime.send(chat.id, { text: 'Recuerda que me gusta el té verde' } as any)
  await until(() => requests.length >= 2)
  await until(() => !app.runtime.running().length)
  const told = app.conversations.messages(chat.id).find((m: any) => m.role === 'tool' && m.toolName === 'memory_remember')
  assert.match(told?.content ?? '', /apagada ahora/)
  assert.ok(!app.memory.list().some((m: any) => /té verde/.test(m.content)), 'nothing was remembered')
  await cleanup()
})

test('what a running turn can still use follows her switches and the agent\'s groups as they are now (B027)', async () => {
  const { switchedOffNote } = await import('../src/tools/registry.ts')
  const { agentTools } = await import('../src/tools/agents.ts')
  const { app, mk, cleanup } = setup()
  const worker = mk('research')
  const atStart = app.agents.get(worker.id)
  const web = { name: 'web_search', group: 'web' as const }
  const talk = agentTools[0]!
  assert.equal(switchedOffNote(app, atStart, web), undefined)
  // Turns restored from a team-era database cannot revive a retired tool.
  assert.match(switchedOffNote(app, atStart, talk) ?? '', /no está disponible/)
  app.db.setSetting('capabilities.disabled', ['web'])
  assert.match(switchedOffNote(app, atStart, web) ?? '', /apagada ahora/)
  app.db.setSetting('capabilities.disabled', [])
  // A group taken from the agent while its turn runs.
  app.agents.update(worker.id, { tools: atStart.tools.filter((g) => g !== 'web') } as any)
  assert.match(switchedOffNote(app, atStart, web) ?? '', /no es tuyo/)
  await cleanup()
})

test('a step she approved does not run once she has switched its group off since (B027)', async () => {
  const { app, faro, chat, cleanup } = setup()
  let ran = 0
  const action = { tool: 'shell_fake', category: 'shell', tier: 2, title: 'Borrar la carpeta', details: {} }
  const tool = { name: 'shell_fake', group: 'shell', description: '', parameters: {}, describe: () => action, run: async () => (ran++, { content: 'hecho' }) }
  const signal = new AbortController().signal
  const step = { approvalId: 'apr_x', conversationId: chat.id, key: 'k', title: action.title, tool, args: {}, ctx: ctxFor(app, faro, chat.id, signal), action, track: track() }
  app.db.setSetting('capabilities.disabled', ['shell'])
  const off = await (app.runtime as any).runApprovedStep(chat.id, step, signal, 'run_y')
  assert.equal(ran, 0)
  assert.match(off.text, /apagada ahora/)
  app.db.setSetting('capabilities.disabled', [])
  const on = await (app.runtime as any).runApprovedStep(chat.id, step, signal, 'run_z')
  assert.equal(ran, 1, 'with the group on it runs')
  assert.match(on.text, /ya lo hice/)
  await cleanup()
})

test('«Detener» pressed while an ask looks up where the browser is leaves no card behind: a yes later has nothing to run (B048, B053)', async () => {
  const { app, faro, chat, cleanup } = setup()
  const turn = new AbortController()
  // She presses Stop while the browser bridge is still answering where its window is (runtime.stop(), then the abort).
  ;(app.bridge as any).call = async (method: string) => {
    if (method !== 'location') throw new Error('not here')
    app.runtime.stop(chat.id)
    turn.abort(new Error('Detenido'))
    return { url: 'https://shop.example/cart' }
  }
  const action = { tool: 'browser_fake', category: 'browser', tier: 2, title: 'Pagar el carrito', details: {} }
  const tool = { name: 'browser_fake', group: 'browser', description: '', parameters: {}, describe: () => action, run: async () => ({ content: 'hecho' }) }
  const request = { agentId: faro.id, conversationId: chat.id, action, tainted: false }
  await assert.rejects((app.runtime as any).askStep(request, { tool, args: {}, ctx: ctxFor(app, faro, chat.id, turn.signal), action, retryKey: 'k', track: track() }))
  assert.deepEqual(pendingIn(app, chat.id), [])
  await cleanup()
})

test('her screen locking under a run on her Mac cuts the run but leaves what she was asked and approved hers to decide (B075)', async () => {
  const { app, faro, chat, cleanup } = setup()
  const action = { tool: 'mail_send', category: 'mail', tier: 2, title: 'Enviar el correo a Ana', details: {} }
  const { approval } = app.approvals.ask({ agentId: faro.id, conversationId: chat.id, action, tainted: false, timeoutMs: 60_000 } as any)
  app.runtime.stop(chat.id, 'lock')
  assert.equal(app.approvals.get(approval.id).status, 'pending', 'the lock is not her Stop')
  // An ask of the turn the lock cut stays too.
  const tool = { name: 'notes_fake', group: 'notes', description: '', parameters: {}, describe: () => action, run: async () => ({ content: 'hecho' }) }
  const locked = new AbortController()
  const step = await (app.runtime as any).askStep({ agentId: faro.id, conversationId: chat.id, action: { ...action, title: 'Nota' }, tainted: false }, { tool, args: {}, ctx: ctxFor(app, faro, chat.id, locked.signal), action: { ...action, title: 'Nota' }, retryKey: 'k2', track: track() })
  locked.abort(Object.assign(new Error('Se bloqueó la pantalla'), { by: 'lock' }))
  assert.equal(app.approvals.get(step.approvalId).status, 'pending')
  // Her own Stop withdraws them, as before.
  app.runtime.stop(chat.id)
  assert.equal(app.approvals.get(approval.id).status, 'expired')
  assert.equal(app.approvals.get(step.approvalId).status, 'expired')
  await cleanup()
})

test('a turn cut by her screen locking says so in her chat, never «Detenido» (B075)', async () => {
  const { app, chat, cleanup } = setup()
  const h = gate()
  script = () => ({ text: 'Hecho', hold: h.p })
  app.runtime.send(chat.id, { text: 'Ordena el escritorio' } as any)
  await until(() => requests.length === 1)
  app.runtime.stop(chat.id, 'lock')
  h.open()
  await until(() => !app.runtime.running().length)
  const last = app.conversations.messages(chat.id).filter((m: any) => m.role === 'assistant').at(-1)
  assert.equal(last?.source, 'interrupted')
  assert.match(last?.content ?? '', /se bloqueó la pantalla/)
  await cleanup()
})

test('screenshots that showed a key leave the history at the next start when Faro stopped before their turn ended (B109)', async () => {
  const first = setup()
  const her = first.app.conversations.add(first.chat.id, { role: 'user', content: 'conéctate a Groq', source: 'mac' })
  const image = first.app.conversations.saveImage(Buffer.from('png'), 'image/png')
  first.app.conversations.keepNoCaptures(first.chat.id, her.id)
  first.app.conversations.add(first.chat.id, { role: 'user', content: '(Imágenes devueltas por browser_screenshot.)', images: [image], source: 'tool-image', hidden: true })
  // Quit, update or crash before the turn's end swept them.
  await first.cleanup(true)
  const again = setup(first.dir)
  const shots = () => again.app.conversations.messages(first.chat.id, { includeHidden: true }).filter((m: any) => m.source === 'tool-image').flatMap((m: any) => m.images ?? [])
  assert.equal(shots().length, 1)
  again.app.recoverCut()
  assert.deepEqual(shots(), [])
  assert.equal(again.app.conversations.readImage(image.id), undefined, 'its file left media/')
  await again.cleanup()
})
