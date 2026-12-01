import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/*
 * Reliability (docs/jueces/20): work cut by Stop, a quit or a crash is told truthfully and never replayed as if it
 * had not happened; what waits in a queue survives a restart; a full disk never wedges a routine or an approval;
 * faro.db has rotating copies, a startup check and a way back; sleep does not count as «sin progreso».
 * Every database lives in a temp folder; nothing here touches the person's data.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Db, MIGRATIONS } = await import('../src/db.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { checkFile, isCorruption, isTransientWrite, listBackups, recoverDatabase } = await import('../src/services/backups.ts')
const { SleepClock } = await import('../src/services/sleep.ts')
const { INTERRUPTED_UNKNOWN } = await import('../src/agents/conversations.ts')
const { contextTooLong, withSmallToolResults, OVERSIZED_RESULT_CHARS } = await import('../src/agents/runtime.ts')
const V = await import('../src/services/vigia.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const G = await import('../src/services/agenda.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let n = 0

PROVIDERS.push({
  id: 'fake-rel',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    const r = script(req)
    if (r.hold) {
      await Promise.race([
        r.hold,
        new Promise((_, reject) => {
          if (req.signal?.aborted) reject(req.signal.reason)
          req.signal?.addEventListener('abort', () => reject(req.signal!.reason), { once: true })
        }),
      ])
    }
    const k = ++n
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `r${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-rel-'))
  dirs.push(d)
  return d
}

function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const lastUser = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''

function setup(dir = tmp()) {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-rel', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  // A skill review must not take this test's scripted answers (skills/index.ts).
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-rel', model: 'm', reasoning: 'off' } as any)
  return { app, agent, dir }
}

const count = (app: AppT, table: string, where = '1') => Number(app.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)!.n)
const past = (ms: number) => new Date(Date.now() - ms).toISOString()

/** A tool that starts acting outside Faro and never finishes on its own (until its run is stopped). */
function hangingStep(title: string) {
  const tool = coreTools.find((t) => t.name === 'notify_user')!
  const original = { describe: tool.describe, run: tool.run }
  ;(tool as any).describe = () => ({ tool: 'notify_user', category: 'notify', tier: 1, title, details: {} })
  ;(tool as any).run = (_a: unknown, ctx: any) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))
  return () => Object.assign(tool, original)
}

// ── Work cut by Stop, a quit or a crash ──────────────────────────────────────────────────────────────────────────

test('stop: a step that was acting outside Faro is «no se sabe», never «no llegó a ejecutarse»', async () => {
  const { app, agent } = setup()
  const restore = hangingStep('Avisar a Ana del retraso')
  try {
    const c = app.conversations.create(agent.id)
    script = (req) => (lastUser(req).startsWith('Avísale') ? { calls: [{ name: 'notify_user', args: { title: 'Retraso', body: 'Llego tarde' } }, { name: 'task_list', args: {} }] } : { text: 'ok' })
    app.runtime.send(c.id, { text: 'Avísale a Ana que llego tarde', source: 'mac' })
    await until(() => !!app.db.get("SELECT 1 FROM run_queue WHERE acting = 'Avisar a Ana del retraso'"))
    assert.equal(count(app, 'run_queue', 'acted = 1'), 1, 'the row knows something outside Faro began')
    app.runtime.stop(c.id)
    await until(() => !app.runtime.isRunning(c.id))
    const msgs = app.conversations.messages(c.id)
    const results = msgs.filter((m) => m.role === 'tool')
    assert.match(results[0]!.content, /Se interrumpió mientras se hacía «Avisar a Ana del retraso».*no se sabe si llegó a hacerse/)
    assert.match(results[1]!.content, /^No se hizo/)
    assert.match(msgs.at(-1)!.content, /Detenido\. «Avisar a Ana del retraso» quedó a medias/)
    assert.equal(msgs.at(-1)!.source, 'stop')
    // What the model reads next never claims it did not run.
    const history = app.conversations.history(app.conversations.get(c.id), false).map((m) => m.content).join('\n')
    assert.doesNotMatch(history, /no llegó a ejecutarse/)
    assert.equal(count(app, 'run_queue'), 0, 'a finished item leaves the queue table')
  } finally {
    restore()
    app.db.close()
  }
})

test('a result bigger than the model\'s context no longer ends every turn of the chat: the request goes again with it cut, whole in storage', async () => {
  assert.equal(contextTooLong(Object.assign(new Error('This model\'s maximum context length is 128000 tokens. However, your messages resulted in 230000 tokens'), { status: 400 })), true)
  assert.equal(contextTooLong(Object.assign(new Error('prompt is too long: 225000 tokens > 200000 maximum'), { status: 400 })), true)
  assert.equal(contextTooLong(Object.assign(new Error('Invalid API key'), { status: 400 })), false)
  assert.equal(contextTooLong(Object.assign(new Error('context length exceeded'), { status: 500 })), false)
  const big = 'x'.repeat(OVERSIZED_RESULT_CHARS * 5)
  const small = withSmallToolResults([{ role: 'user', content: 'a' }, { role: 'tool', content: big, toolCallId: 't' }, { role: 'tool', content: 'corto', toolCallId: 'u' }])
  assert.ok(small[1]!.content.length < OVERSIZED_RESULT_CHARS + 300 && small[1]!.content.includes(String(big.length)))
  assert.equal(small[2]!.content, 'corto')

  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'Resume el documento', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'doc1', name: 'task_list', arguments: '{}' }] })
  app.conversations.add(c.id, { role: 'tool', content: big, toolCallId: 'doc1', toolName: 'task_list' })
  const tooLong = (req: ChatRequest) => req.messages.some((m) => m.role === 'tool' && m.content.length > OVERSIZED_RESULT_CHARS + 500)
  script = (req) => {
    if (tooLong(req)) throw Object.assign(new Error('This model\'s maximum context length is 128000 tokens'), { status: 400 })
    return { text: 'Aquí tienes el resumen.' }
  }
  app.runtime.send(c.id, { text: 'Hazlo, por favor', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  let msgs = app.conversations.messages(c.id)
  assert.equal(msgs.at(-1)!.content, 'Aquí tienes el resumen.', 'it answered instead of ending in an error')
  assert.ok(!msgs.some((m) => m.source === 'error'))
  assert.equal(msgs.find((m) => m.role === 'tool')!.content, big, 'the stored result is whole')
  const asked = requests.length
  // The next message of the chat goes out cut from its first request.
  app.runtime.send(c.id, { text: 'Gracias, ¿algo más?', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(requests.length, asked + 1, 'one request, no refused one first')
  msgs = app.conversations.messages(c.id)
  assert.equal(msgs.at(-1)!.content, 'Aquí tienes el resumen.')
  app.db.close()
})

test('a refusal counts as «longer than the model\'s context» only when it names the context or the tokens (R4-OVERSIZED)', () => {
  const refused = (message: string, status = 400) => contextTooLong(Object.assign(new Error(message), { status }))
  assert.equal(refused('The input token count (1100000) exceeds the maximum number of tokens allowed (1048576).'), true)
  assert.equal(refused('Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length'), true)
  assert.equal(refused('the input length exceeds the context length', 422), true)
  assert.equal(refused('Request too long', 413), false)
  assert.equal(refused('messages.3.content.0.text: string too long, expected at most 1000000 characters'), false)
  assert.equal(refused('Image input too large', 400), false)
  assert.equal(refused('Please reduce the length of the messages or completion.'), true, 'what Groq says of a context overflow')
  assert.equal(refused('Please reduce the length of the title.'), false)
})

test('a chat whose model once refused a too long request sends its big results whole again once its history is shorter (R4-OVERSIZED)', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const huge = 'x'.repeat(OVERSIZED_RESULT_CHARS * 5)
  app.conversations.add(c.id, { role: 'user', content: 'Resume el documento', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'doc1', name: 'task_list', arguments: '{}' }] })
  const first = app.conversations.add(c.id, { role: 'tool', content: huge, toolCallId: 'doc1', toolName: 'task_list' })
  // The model takes 100 000 characters of results at most.
  const tooLong = (req: ChatRequest) => req.messages.filter((m) => m.role === 'tool').reduce((n, m) => n + m.content.length, 0) > 100_000
  script = (req) => {
    if (tooLong(req)) throw Object.assign(new Error('This model\'s maximum context length is 32000 tokens'), { status: 400 })
    return { text: 'Resumido.' }
  }
  app.runtime.send(c.id, { text: 'Hazlo', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'Resumido.')
  // Compacted: what came before is its summary now (memory/reflect.ts compact), the big result out of the window.
  app.conversations.update(c.id, { summary: 'Resumió un documento largo.', summaryUntil: first.seq + 2 })
  const next = 'y'.repeat(OVERSIZED_RESULT_CHARS + 5_000)
  app.conversations.add(c.id, { role: 'user', content: 'Ahora este otro', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'doc2', name: 'task_list', arguments: '{}' }] })
  app.conversations.add(c.id, { role: 'tool', content: next, toolCallId: 'doc2', toolName: 'task_list' })
  requests.length = 0
  app.runtime.send(c.id, { text: 'Resúmelo', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(requests.length, 1)
  assert.ok(requests[0]!.messages.some((m) => m.role === 'tool' && m.content === next), 'the new result goes whole, not cut')
  app.db.close()
})

test('a stored result longer than a field the provider takes («string too long») is sent cut and the chat answers, now and on its next turns', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const huge = 'x'.repeat(200_000)
  app.conversations.add(c.id, { role: 'user', content: 'Lee el archivo', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'f1', name: 'task_list', arguments: '{}' }] })
  app.conversations.add(c.id, { role: 'tool', content: huge, toolCallId: 'f1', toolName: 'task_list' })
  // What OpenAI says of a message over its 100 000 characters: it names neither the context nor the tokens.
  script = (req) => {
    const long = req.messages.findIndex((m) => m.role === 'tool' && m.content.length > 100_000)
    if (long >= 0) throw Object.assign(new Error(`Invalid 'messages[${long}].content': string too long. Expected a string with maximum length 100000, but got a string with length ${req.messages[long]!.content.length} instead.`), { status: 400 })
    return { text: 'Resumen.' }
  }
  app.runtime.send(c.id, { text: 'Resúmelo', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  let msgs = app.conversations.messages(c.id)
  assert.equal(msgs.at(-1)!.content, 'Resumen.')
  assert.ok(!msgs.some((m) => m.source === 'error'))
  assert.equal(msgs.find((m) => m.role === 'tool')!.content, huge, 'the stored result is whole')
  // The next turn goes out cut from its first request.
  requests.length = 0
  app.runtime.send(c.id, { text: '¿Y lo demás?', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  msgs = app.conversations.messages(c.id)
  assert.equal(msgs.at(-1)!.content, 'Resumen.')
  assert.equal(requests.length, 1, 'no refused request first')
  app.db.close()
})

test('a refusal as too long that cutting the results does not cure ends as before, and the chat does not stay cut', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const huge = 'x'.repeat(OVERSIZED_RESULT_CHARS * 2)
  app.conversations.add(c.id, { role: 'user', content: 'Lee el archivo', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'f1', name: 'task_list', arguments: '{}' }] })
  app.conversations.add(c.id, { role: 'tool', content: huge, toolCallId: 'f1', toolName: 'task_list' })
  let refuse = true
  script = () => {
    if (refuse) throw Object.assign(new Error('Image input too large'), { status: 400 })
    return { text: 'Hecho.' }
  }
  requests.length = 0
  app.runtime.send(c.id, { text: 'Míralo', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(app.conversations.messages(c.id).at(-1)!.source, 'error')
  assert.equal(requests.length, 2, 'tried whole, then cut, once')
  // What was refused was not the results: the next turn sends them whole.
  refuse = false
  requests.length = 0
  app.runtime.send(c.id, { text: 'Otra vez', source: 'mac' })
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'Hecho.')
  assert.ok(requests[0]!.messages.some((m) => m.role === 'tool' && m.content === huge), 'whole')
  app.db.close()
})

test('crash: a dangling call with no record is «no se sabe» (history fill), not «no llegó a ejecutarse»', () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'Manda el correo' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'x1', name: 'mail_send', arguments: '{}' }] })
  const filled = app.conversations.history(app.conversations.get(c.id), false).find((m) => m.role === 'tool')!
  assert.equal(filled.content, INTERRUPTED_UNKNOWN)
  assert.match(filled.content, /no se sabe si llegó a hacerse/)
  app.db.close()
})

test('crash: a turn cut mid-step says so at the next start and is not re-run; one cut before storing runs', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const started = past(5_000)
  app.conversations.add(c.id, { role: 'user', content: 'Envía el correo a Ana', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'k1', name: 'mail_send', arguments: '{}' }, { id: 'k2', name: 'notify_user', arguments: '{}' }] })
  app.db.insert('run_queue', { id: 'rq_a', conversation_id: c.id, kind: 'person', input: JSON.stringify({ text: 'Envía el correo a Ana', source: 'mac' }), opts: '{"depth":0}', state: 'running', acting: 'Enviar un correo a Ana', acted: 1, started_at: started, created_at: started })
  // Another conversation: cut after it was queued and started, but before its words were stored.
  const d = app.conversations.create(agent.id)
  app.db.insert('run_queue', { id: 'rq_b', conversation_id: d.id, kind: 'person', input: JSON.stringify({ text: 'Hola otra vez', source: 'iphone' }), opts: '{"depth":0}', state: 'running', started_at: past(1000), created_at: past(1000) })
  script = () => ({ text: 'Aquí estoy' })
  app.runtime.recover()
  const tools = app.conversations.messages(c.id).filter((m) => m.role === 'tool')
  assert.match(tools.find((t) => t.toolCallId === 'k1')!.content, /«Enviar un correo a Ana».*no se sabe si llegó a hacerse/)
  assert.match(tools.find((t) => t.toolCallId === 'k2')!.content, /^No se hizo/)
  const note = app.conversations.messages(c.id).at(-1)!
  assert.equal(note.source, 'interrupted')
  assert.match(note.content, /quedó a medias: puede que llegara a hacerse/)
  await until(() => app.conversations.messages(d.id).some((m) => m.role === 'assistant' && m.content === 'Aquí estoy'))
  assert.ok(!requests.some((r) => lastUser(r).startsWith('Envía el correo')), 'the cut turn is never re-run')
  await until(() => !app.runtime.running().length)
  assert.equal(count(app, 'run_queue'), 0)
  app.db.close()
})

test('queue: a message queued behind a long turn survives a crash and runs at the next start', async () => {
  const dir = tmp()
  const first = setup(dir)
  const c = first.app.conversations.create(first.agent.id)
  const hold = gate()
  script = (req) => (lastUser(req).startsWith('primero') ? { text: 'uno', hold: hold.p } : { text: 'respuesta' })
  first.app.runtime.send(c.id, { text: 'primero', source: 'mac' })
  await until(() => requests.length === 1)
  const queued = first.app.runtime.send(c.id, { text: 'segundo', source: 'iphone' })
  assert.equal(queued.queued, true)
  assert.equal(count(first.app, 'run_queue', "state = 'queued'"), 1)
  assert.equal(count(first.app, 'run_queue', "state = 'running'"), 1)
  // The process dies: nothing more of it runs or writes.
  first.app.db.close()
  const { app } = setup(dir)
  script = () => ({ text: 'respuesta' })
  app.runtime.recover()
  await until(() => app.conversations.messages(c.id).some((m) => m.role === 'assistant' && m.content === 'respuesta'))
  const msgs = app.conversations.messages(c.id)
  assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'segundo'), 'her queued message was kept and answered')
  // The cut turn had changed nothing outside Faro (it was thinking): it goes on by itself, and says so (H12).
  assert.ok(msgs.some((m) => m.source === 'note' && /sigo donde lo dejé/.test(m.content)), 'the turn that was cut says so')
  assert.equal(msgs.filter((m) => m.role === 'user' && m.content === 'primero').length, 1, 'never re-run from scratch')
  await until(() => !app.runtime.running().length)
  assert.equal(count(app, 'run_queue'), 0)
  app.db.close()
})

test('quit: the turn being cut says so, and what was queued stays on disk for the next start', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  script = (req) => (lastUser(req).startsWith('largo') ? { text: 'x', hold: hold.p } : { text: 'ok' })
  app.runtime.send(c.id, { text: 'largo', source: 'mac' })
  await until(() => requests.length === 1)
  app.runtime.send(c.id, { text: 'después', source: 'mac' })
  app.runtime.stopAll()
  await until(() => !app.runtime.isRunning(c.id))
  const last = app.conversations.messages(c.id).at(-1)!
  assert.equal(last.source, 'interrupted')
  assert.match(last.content, /Faro se cerró/)
  assert.deepEqual(app.db.all('SELECT kind, state FROM run_queue').map((r) => [r.kind, r.state]), [['person', 'queued']])
  app.db.close()
})

test('quit: the turn is aborted with a closing mark, so a running terminal command is cut and not ended whole', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  script = (req) => (lastUser(req).startsWith('largo') ? { text: 'x', hold: hold.p } : { text: 'ok' })
  app.runtime.send(c.id, { text: 'largo', source: 'mac' })
  await until(() => requests.length > 0)
  const signal = requests.at(-1)!.signal!
  app.runtime.stopAll()
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(signal.aborted, true)
  assert.equal((signal.reason as { by?: string }).by, 'closing')
  app.db.close()
})

test('queue: a stale message is kept and answered with a note instead of running a day late; results resume', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  app.db.insert('run_queue', { id: 'rq_old', conversation_id: c.id, kind: 'person', input: JSON.stringify({ text: 'Compra las entradas', source: 'iphone' }), opts: '{"depth":0}', created_at: past(13 * 3_600_000) })
  const d = app.conversations.create(agent.id)
  app.db.insert('run_queue', { id: 'rq_res', conversation_id: d.id, kind: 'resume', input: JSON.stringify({ text: '[Resultado del encargo]', source: 'agent:Investigador', hidden: true }), opts: '{"depth":0,"tainted":true}', created_at: past(1000) })
  script = () => ({ text: 'Ya lo tengo' })
  app.runtime.recover()
  const msgs = app.conversations.messages(c.id)
  assert.equal(msgs[0]!.content, 'Compra las entradas')
  assert.equal(msgs[1]!.source, 'interrupted')
  assert.ok(!requests.some((r) => lastUser(r).startsWith('Compra')), 'not run on its own')
  await until(() => app.conversations.messages(d.id).some((m) => m.content === 'Ya lo tengo'))
  assert.equal(app.conversations.get(d.id).tainted, true, 'a result keeps its taint')
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('routines: one cut after acting is reported and not re-run; one cut before acting stays due', () => {
  const { app, agent } = setup()
  const acted = app.tasks.create({ agentId: agent.id, title: 'Resumen de la mañana', instructions: 'Haz el resumen', schedule: { type: 'daily', time: '08:00' } })
  const quiet = app.tasks.create({ agentId: agent.id, title: 'Revisar gastos', instructions: 'Mira', schedule: { type: 'daily', time: '09:00' } })
  app.db.run('UPDATE tasks SET next_run_at = ?', past(60_000))
  const c1 = app.conversations.create(agent.id, 'task', acted.title)
  const c2 = app.conversations.create(agent.id, 'task', quiet.title)
  app.db.insert('run_queue', { id: 'rq_r1', conversation_id: c1.id, kind: 'scheduled', routine_id: acted.id, input: '{"text":"x","source":"heartbeat"}', opts: '{"depth":0}', state: 'running', acting: 'Enviar el resumen por correo', acted: 1, started_at: past(5000), created_at: past(5000) })
  app.db.insert('run_queue', { id: 'rq_r2', conversation_id: c2.id, kind: 'scheduled', routine_id: quiet.id, input: '{"text":"y","source":"heartbeat"}', opts: '{"depth":0}', state: 'running', started_at: past(5000), created_at: past(5000) })
  app.runtime.recover()
  const t1 = app.tasks.get(acted.id)
  assert.ok(Date.parse(t1.nextRunAt!) > Date.now(), 'its next run moved on: it does not run again now')
  assert.match(t1.lastResult!, /Se interrumpió/)
  assert.ok(app.notifications.list().some((x) => /se interrumpió/.test(x.title)))
  assert.equal(app.conversations.messages(c1.id).at(-1)!.source, 'interrupted')
  const due = app.tasks.due().map((t) => t.id)
  assert.ok(!due.includes(acted.id))
  assert.ok(due.includes(quiet.id), 'nothing outside Faro had started: it simply runs again')
  assert.equal(count(app, 'run_queue'), 0)
  app.db.close()
})

test('routines: one past the step ceiling, cut after an earlier round acted, goes on where it was at a restart, never from scratch', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.db.setSetting('turn.maxSteps', 4)
  // notify_user, as a step that changes something outside Faro (tier 1).
  const tool = coreTools.find((t) => t.name === 'notify_user')!
  const describe = tool.describe
  ;(tool as any).describe = () => ({ tool: 'notify_user', category: 'notify', tier: 1, title: 'Enviar el resumen', details: {} })
  try {
    const task = first.app.tasks.create({ agentId: first.agent.id, title: 'Resumen largo', instructions: 'Haz el resumen', schedule: { type: 'daily', time: '08:00' } })
    first.app.db.run('UPDATE tasks SET next_run_at = ?', past(60_000))
    let steps = 0
    // Round 1 acts once and then only reads up to the ceiling; round 2 is cut before it acts.
    script = (req) => (/límite de pasos/.test(lastUser(req)) ? { hold: new Promise(() => {}) } : ++steps === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Resumen', body: 'hecho' } }] } : { calls: [{ name: 'task_list', args: {} }] })
    void first.app.runtime.runTask(first.app.tasks.get(task.id))
    await until(() => requests.some((r) => /límite de pasos/.test(lastUser(r))))
    const row = first.app.db.get<{ opts: string; acted: number; state: string; conversation_id: string }>('SELECT opts, acted, state, conversation_id FROM run_queue')!
    assert.deepEqual([row.state, row.acted, JSON.parse(row.opts).actedBefore], ['running', 0, true], 'round 2 has done nothing yet, and knows round 1 acted')
    // The process dies.
    first.app.db.close()
    const { app } = setup(dir)
    const ends = gate()
    script = () => ({ hold: ends.p, text: 'Resumen terminado' })
    app.runtime.recover()
    await until(() => requests.length > 0)
    assert.match(lastUser(requests[0]!), /^\(Faro se reinició mientras trabajabas en esto\. Antes de este turno ya habías cambiado cosas fuera de Faro: sigue donde lo dejaste, sin repetir lo que ya está hecho\.\)\n/)
    assert.ok(!requests.some((r) => lastUser(r).startsWith('[Tarea programada')), 'never run again from the start')
    assert.ok(app.conversations.messages(row.conversation_id).some((m) => m.source === 'note' && /sigo donde lo dejé/.test(m.content)))
    // While it goes on, the agenda does not start it again; and there is nothing to report.
    assert.notEqual(app.runningSince(task.id), undefined)
    assert.ok(!app.notifications.list().some((x) => /se interrumpió/.test(x.title)))
    ends.open()
    await until(() => app.tasks.get(task.id).lastResult === 'Resumen terminado')
    assert.ok(Date.parse(app.tasks.get(task.id).nextRunAt!) > Date.now(), 'its next run moved on once it ended')
    assert.ok(!app.tasks.due().some((x) => x.id === task.id))
    await until(() => !app.runtime.running().length && app.runningSince(task.id) === undefined)
    assert.equal(count(app, 'run_queue'), 0)
    app.db.close()
  } finally {
    ;(tool as any).describe = describe
  }
})

test('routines: a continuation still queued when Faro stopped, after an earlier round acted, goes on with its own words; one that only read stays due', async () => {
  const { app, agent } = setup()
  const acted = app.tasks.create({ agentId: agent.id, title: 'Publicar novedades', instructions: 'Publica', schedule: { type: 'daily', time: '08:00' } })
  const quiet = app.tasks.create({ agentId: agent.id, title: 'Leer novedades', instructions: 'Lee', schedule: { type: 'daily', time: '09:00' } })
  app.db.run('UPDATE tasks SET next_run_at = ?', past(60_000))
  const c1 = app.conversations.create(agent.id, 'task', acted.title)
  const c2 = app.conversations.create(agent.id, 'task', quiet.title)
  app.db.insert('run_queue', { id: 'rq_c1', conversation_id: c1.id, kind: 'scheduled', routine_id: acted.id, input: '{"text":"(Faro: llegaste al límite de pasos)","source":"continue","hidden":true}', opts: '{"depth":0,"round":1,"actedBefore":true}', created_at: past(5000) })
  app.db.insert('run_queue', { id: 'rq_c2', conversation_id: c2.id, kind: 'scheduled', routine_id: quiet.id, input: '{"text":"(Faro: llegaste al límite de pasos)","source":"continue","hidden":true}', opts: '{"depth":0,"round":1}', created_at: past(5000) })
  script = () => ({ text: 'Publicado lo que faltaba' })
  app.runtime.recover()
  await until(() => app.tasks.get(acted.id).lastResult === 'Publicado lo que faltaba')
  assert.deepEqual(requests.map((r) => lastUser(r).split('\n')[0]), ['(Faro: llegaste al límite de pasos)'], 'it goes on where it was, never from the start')
  const due = app.tasks.due().map((t) => t.id)
  assert.ok(!due.includes(acted.id), 'what its first round did is not done again')
  assert.ok(due.includes(quiet.id), 'nothing outside Faro had changed: it simply runs again')
  assert.ok(!app.notifications.list().some((x) => /se interrumpió/.test(x.title)))
  await until(() => !app.runtime.running().length)
  assert.equal(count(app, 'run_queue'), 0)
  app.db.close()
})

test('routines: a watch cut between two rounds goes on, and the news that woke it stays owed until that run ends', async () => {
  const { app, agent } = setup()
  const watch = app.tasks.create({ agentId: agent.id, title: 'Correos de Ana', instructions: 'Contesta a Ana', schedule: { type: 'watch', command: 'echo', minutes: 10 }, watch: { seen: ['k0'] } })
  app.tasks.looked(watch.id, { seen: ['k0'], pending: ['k1', 'k2'], tries: 0 }, new Date(Date.now() - 60_000))
  const c = app.conversations.create(agent.id, 'task', watch.title)
  app.db.insert('run_queue', { id: 'rq_w', conversation_id: c.id, kind: 'scheduled', routine_id: watch.id, input: '{"text":"(Faro: llegaste al límite de pasos)","source":"continue","hidden":true}', opts: '{"depth":0,"round":1,"actedBefore":true,"tainted":true}', state: 'running', started_at: past(5000), created_at: past(5000) })
  const ends = gate()
  script = () => ({ hold: ends.p, text: 'Contestados todos' })
  app.runtime.recover()
  await until(() => requests.length > 0)
  assert.deepEqual(app.tasks.get(watch.id).watch?.pending, ['k1', 'k2'], 'owed while the run that took it goes on')
  ends.open()
  await until(() => app.tasks.get(watch.id).lastResult === 'Contestados todos')
  const after = app.tasks.get(watch.id).watch!
  assert.equal(after.pending, undefined)
  assert.deepEqual(after.seen, ['k0', 'k1', 'k2'])
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('routines: a watch whose run fails as it goes on after a restart is tried again as any failed run, always going on, never from the start', async () => {
  const { app, agent } = setup()
  const watch = app.tasks.create({ agentId: agent.id, title: 'Correos de Ana', instructions: 'Contesta a Ana', schedule: { type: 'watch', command: 'echo', minutes: 10 }, watch: { seen: ['k0'] } })
  app.tasks.looked(watch.id, { seen: ['k0'], pending: ['k1', 'k2'], tries: 0 }, new Date(Date.now() - 60_000))
  const c = app.conversations.create(agent.id, 'task', watch.title)
  app.db.insert('run_queue', { id: 'rq_w', conversation_id: c.id, kind: 'scheduled', routine_id: watch.id, input: '{"text":"(Faro: llegaste al límite de pasos)","source":"continue","hidden":true}', opts: '{"depth":0,"round":1,"actedBefore":true,"tainted":true}', state: 'running', started_at: past(5000), created_at: past(5000) })
  // Its model is still unreachable at the start.
  script = () => {
    throw new Error('sin conexión')
  }
  app.runtime.recover()
  await until(() => /^Falló/.test(app.tasks.get(watch.id).lastResult ?? ''), 20_000)
  await until(() => app.runningSince(watch.id) === undefined)
  const failed = app.tasks.get(watch.id).watch!
  assert.deepEqual([failed.pending, failed.tries, failed.goOn?.conversationId], [['k1', 'k2'], 1, c.id], 'still owed, to go on where it was')
  assert.ok(Date.parse(failed.retryAt!) > Date.now(), 'tried again later')
  const look = G.looker.look
  let out = ''
  G.looker.look = async () => ({ ok: true, out }) as any
  ;(app as any).realMac = true
  const key = (line: string) => createHash('sha256').update(line).digest('hex').slice(0, 16)
  const userBefore = (req: ChatRequest) => req.messages.filter((m) => m.role === 'user').at(-2)?.content ?? ''
  try {
    // Nothing new while it waits for its retry: it waits.
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'waits')
    // A new mail meanwhile wakes it at once, as it wakes any failed run: it goes on where it was, with that mail.
    out = 'correo 3\n'
    requests.length = 0
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'woke')
    await until(() => app.tasks.get(watch.id).watch?.tries === 2 && app.runningSince(watch.id) === undefined, 20_000)
    assert.match(lastUser(requests[0]!).split('\n')[0]!, /^\(Tu turno anterior no pudo terminar\..*sigue donde lo dejaste, sin repetir lo que ya está hecho\.\) Lo que apareció al mirar está en el mensaje anterior\.$/)
    assert.match(userBefore(requests[0]!), /^\(Lo que apareció al mirar y antes no estaba: 1\..*\n- correo 3$/s)
    assert.ok(!requests.some((r) => lastUser(r).startsWith('[Tarea programada')), 'never run again from the start')
    // It failed again: the new mail is owed by it too, and it waits longer.
    const again = app.tasks.get(watch.id).watch!
    assert.deepEqual([again.pending, again.goOn?.conversationId], [['k1', 'k2', key('correo 3')], c.id])
    assert.ok(Date.parse(again.retryAt!) - Date.now() > 39 * 60_000)
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'waits', 'the same mail again waits for its retry')
    // Its retry comes: it goes on, with nothing more to read.
    app.tasks.looked(watch.id, { ...again, retryAt: past(1000) }, new Date(Date.now() - 1000))
    requests.length = 0
    script = () => ({ text: 'Contestados los que faltaban' })
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'woke')
    await until(() => app.tasks.get(watch.id).lastResult === 'Contestados los que faltaban')
    assert.match(lastUser(requests[0]!).split('\n')[0]!, /^\(Tu turno anterior no pudo terminar\. Antes ya habías cambiado cosas fuera de Faro: sigue donde lo dejaste, sin repetir lo que ya está hecho\.\)$/)
    assert.ok(!requests.some((r) => lastUser(r).startsWith('[Tarea programada')), 'never run again from the start')
    assert.equal(app.conversations.messages(c.id).filter((m) => m.source === 'watch').length, 1, 'the mail went in once')
    const after = app.tasks.get(watch.id).watch!
    assert.deepEqual([after.pending, after.tries, after.goOn], [undefined, undefined, undefined])
    assert.deepEqual(after.seen, ['k0', 'k1', 'k2', key('correo 3')])
    await until(() => !app.runtime.running().length && app.runningSince(watch.id) === undefined)
    // One whose conversation she deleted cannot go on: its news is not done twice either.
    requests.length = 0
    const deleted = { ...failed.goOn!, conversationId: 'cnv_borrada' }
    app.tasks.looked(watch.id, { ...after, pending: ['k3'], tries: 1, retryAt: past(1000), goOn: deleted }, new Date(Date.now() - 1000))
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'nothing')
    const gone = app.tasks.get(watch.id).watch!
    assert.deepEqual([gone.pending, gone.goOn, gone.seen?.includes('k3')], [undefined, undefined, true])
    assert.equal(requests.length, 0)
    // Owing nothing then, what is new wakes it at once, as any watch, even before that retry would have come.
    app.tasks.looked(watch.id, { ...gone, pending: ['k4'], tries: 1, retryAt: new Date(Date.now() + 600_000).toISOString(), goOn: deleted }, new Date(Date.now() - 1000))
    out = 'correo 3\ncorreo 5\n'
    script = () => ({ text: 'Visto el correo 5' })
    assert.equal(await G.lookOnce(app, app.tasks.get(watch.id)), 'woke')
    await until(() => app.tasks.get(watch.id).lastResult === 'Visto el correo 5')
    assert.ok(lastUser(requests[0]!).startsWith('[Tarea programada'))
    assert.match(userBefore(requests[0]!), /^\(Lo que apareció al mirar y antes no estaba: 1\..*\n- correo 5$/s)
    await until(() => !app.runtime.running().length && app.runningSince(watch.id) === undefined)
    assert.ok(app.tasks.get(watch.id).watch!.seen!.includes('k4'))
  } finally {
    G.looker.look = look
  }
  app.db.close()
})

test('crash: a chat continuation cut before it acted goes on by itself, never told nothing changed when an earlier round acted', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: '(Faro: llegaste al límite de pasos)', source: 'continue', hidden: true })
  app.db.insert('run_queue', { id: 'rq_k', conversation_id: c.id, kind: 'resume', input: JSON.stringify({ text: '(Faro: llegaste al límite de pasos)', source: 'continue', hidden: true }), opts: '{"depth":0,"round":1,"actedBefore":true}', state: 'running', started_at: past(5000), created_at: past(5000) })
  script = () => ({ text: 'Sigo' })
  app.runtime.recover()
  await until(() => requests.length > 0)
  assert.match(lastUser(requests[0]!), /Faro se reinició/)
  assert.doesNotMatch(lastUser(requests[0]!), /No habías cambiado nada/)
  await until(() => !app.runtime.running().length)
  app.db.close()
})

/** Her quiet hours well after now, so this is past her waking up and the net is due. */
function awake(app: AppT) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const h = new Date().getHours()
  app.db.setSetting('rhythm.quiet', { start: `${pad((h + 2) % 24)}:00`, end: `${pad((h + 8) % 24)}:00` })
  app.db.setSetting('rhythm.lastWakeDay', '2000-01-01')
}
const briefOrder = (req: ChatRequest) => lastUser(req).startsWith('[Tarea programada «Resumen de la mañana»]')

test('morning brief: a crash while it runs leaves the wake owed; the next start runs the brief and sends the day’s digest', async () => {
  const first = setup()
  first.app.setMorningBrief(true)
  awake(first.app)
  const hold = gate()
  script = (req) => (briefOrder(req) ? { hold: hold.p } : { text: 'ok' })
  const cut = V.wakeUp(first.app, 'red')
  await until(() => requests.some(briefOrder))
  assert.equal(first.app.db.setting<{ day: string } | null>('rhythm.wakeOwed', null)?.day, R.lastWakeDay(first.app.db))
  // The process dies here: what the next start finds is this copy of faro.db.
  const dir = tmp()
  first.app.db.raw.prepare('VACUUM INTO ?').run(join(dir, 'faro.db'))
  hold.open()
  await cut
  first.app.db.close()

  const { app } = setup(dir)
  V.initProactive(app)
  app.runtime.recover()
  const now = new Date()
  assert.ok(R.netDue(app.db, now), 'not woken yet: the next beat delivers it')
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Dos citas y sol' } }] } : { text: 'ok' })
  const digest = (await V.wakeUp(app, 'red', now))!
  assert.ok(requests.some(briefOrder), 'the brief ran again: the cut one had changed nothing')
  assert.equal(digest.kind, 'digest')
  assert.equal(digest.title, 'Tu día')
  assert.equal(app.db.setting('rhythm.wakeOwed', null), null)
  assert.equal(R.netDue(app.db, now), false)
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('morning brief: a quit while it runs (an update relaunch) sends nothing yet; the next start runs it and sends the digest', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.setMorningBrief(true)
  awake(first.app)
  script = (req) => (briefOrder(req) ? { hold: new Promise(() => {}) } : { text: 'ok' })
  const cut = V.wakeUp(first.app, 'red')
  await until(() => requests.some(briefOrder))
  first.app.runtime.stopAll()
  assert.equal(await cut, null)
  assert.ok(!first.app.notifications.list().some((n) => n.kind === 'digest'), 'not a digest without its brief')
  first.app.db.close()

  const { app } = setup(dir)
  V.initProactive(app)
  app.runtime.recover()
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Dos citas y sol' } }] } : { text: 'ok' })
  const digest = (await V.wakeUp(app, 'red'))!
  assert.equal(digest.title, 'Tu día')
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('morning brief: pausing Faro while it runs is not a failure: the brief is not marked as run and the wake runs again after the pause (B007)', async () => {
  const { app } = setup()
  app.setMorningBrief(true)
  awake(app)
  const before = R.lastWakeDay(app.db)
  script = (req) => (briefOrder(req) ? { hold: new Promise(() => {}) } : { text: 'ok' })
  const cut = V.wakeUp(app, 'red')
  await until(() => requests.some(briefOrder))
  // What POST /api/pause does.
  app.db.setSetting('paused', true)
  for (const c of app.runtime.running()) app.runtime.stop(c)
  assert.equal(await cut, null, 'no digest without its brief')
  const task = V.briefTask(app)!
  assert.equal(task.lastRunAt, null, 'the brief did not run today')
  assert.doesNotMatch(task.lastResult ?? '', /Falló/)
  assert.equal(R.lastWakeDay(app.db), before, 'she is not woken yet: the wake can run again')
  assert.ok(app.db.setting('rhythm.wakeOwed', null), 'still owed')
  assert.ok(!app.notifications.list().some((n) => n.kind === 'digest'))
  // Resumed: the next beat runs the brief and sends the day's digest.
  app.db.setSetting('paused', false)
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Dos citas y sol' } }] } : { text: 'ok' })
  await until(() => !app.runtime.running().length)
  const digest = (await V.wakeUp(app, 'red'))!
  assert.equal(digest.kind, 'digest')
  assert.equal(digest.title, 'Tu día')
  assert.ok(app.tasks.get(task.id).lastRunAt, 'ran after the pause')
  assert.equal(app.db.setting('rhythm.wakeOwed', null), null)
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('morning brief: a brief written by a run that read outside content goes out in the digest with a tainted preview, naming no site (B077)', async () => {
  const { app } = setup()
  app.setMorningBrief(true)
  awake(app)
  const task = V.briefTask(app)!
  app.db.update('tasks', task.id, { tainted: 1 })
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Un correo del banco pide que entres ya en https://banco-falso.example para confirmar' } }] } : { text: 'ok' })
  const digest = (await V.wakeUp(app, 'red'))!
  assert.equal(digest.kind, 'digest')
  assert.ok(digest.body.includes('banco-falso'), 'the digest body is hers to read')
  assert.ok(!/banco-falso/.test(digest.preview), `the lock-screen preview names no site: ${digest.preview}`)
  await until(() => !app.runtime.running().length)
  app.db.close()
})

test('morning brief: one cut after it acted is not run again at the next start, and the day’s digest still goes', async () => {
  const { app, agent } = setup()
  app.setMorningBrief(true)
  awake(app)
  const task = V.briefTask(app)!
  const day = R.wakeDay(R.rhythm(app.db).quiet, new Date())
  // What a crash leaves while the brief runs, after it had acted.
  app.db.setSetting('rhythm.lastWakeDay', day)
  app.db.setSetting('rhythm.wakeOwed', { day, before: '2000-01-01', routines: [] })
  const c = app.conversations.create(agent.id, 'task', task.title)
  app.db.insert('run_queue', { id: 'rq_brief', conversation_id: c.id, kind: 'scheduled', routine_id: task.id, input: '{"text":"[Tarea programada «Resumen de la mañana»]","source":"heartbeat"}', opts: '{"depth":0,"background":true,"alone":"brief"}', state: 'running', acted: 1, started_at: past(5000), created_at: past(5000) })
  A.deliverNotice(app, { agentId: agent.id, conversationId: c.id, title: 'Llegó la factura de la luz', body: '64 €', nivel: 'resumen', origin: 'background' })
  V.initProactive(app)
  app.runtime.recover()
  assert.match(app.tasks.get(task.id).lastResult!, /Se interrumpió/)
  const digest = (await V.wakeUp(app, 'red'))!
  assert.ok(!requests.some(briefOrder), 'what it did is not done twice')
  assert.equal(digest.kind, 'digest')
  assert.ok(digest.items!.some((i) => i.title === 'Llegó la factura de la luz'))
  assert.equal(app.db.setting('rhythm.wakeOwed', null), null)
  app.db.close()
})

test('morning brief: one cut between two rounds goes on at the next start, and the wake sends the digest without running it again', async () => {
  const { app, agent } = setup()
  app.setMorningBrief(true)
  awake(app)
  const task = V.briefTask(app)!
  const day = R.wakeDay(R.rhythm(app.db).quiet, new Date())
  // What a crash leaves in the brief's second round, its first one having acted, before the day's digest went out.
  app.db.setSetting('rhythm.lastWakeDay', day)
  app.db.setSetting('rhythm.wakeOwed', { day, before: '2000-01-01', routines: [] })
  const c = app.conversations.create(agent.id, 'task', task.title)
  app.db.update('tasks', task.id, { conversation_id: c.id })
  app.db.insert('run_queue', { id: 'rq_brief2', conversation_id: c.id, kind: 'scheduled', routine_id: task.id, input: '{"text":"(Faro: llegaste al límite de pasos)","source":"continue","hidden":true}', opts: '{"depth":0,"background":true,"alone":"more","round":1,"actedBefore":true}', state: 'running', acted: 0, started_at: past(5000), created_at: past(5000) })
  A.deliverNotice(app, { agentId: agent.id, conversationId: c.id, title: 'Llegó la factura de la luz', body: '64 €', nivel: 'resumen', origin: 'background' })
  const ends = gate()
  script = (req) => (/sigue donde lo dejaste/.test(lastUser(req)) ? { hold: ends.p, text: 'Resumen terminado' } : req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Dos citas' } }] } : { text: 'ok' })
  V.initProactive(app)
  app.runtime.recover()
  await until(() => requests.length > 0)
  assert.ok(R.netDue(app.db, new Date()), 'not woken yet: the next beat sends the digest')
  const digest = (await V.wakeUp(app, 'red'))!
  assert.ok(!requests.some(briefOrder), 'the brief under way is the day’s: never run again from the start')
  assert.equal(digest.kind, 'digest')
  assert.ok(digest.items!.some((i) => i.title === 'Llegó la factura de la luz'))
  assert.equal(app.db.setting('rhythm.wakeOwed', null), null)
  ends.open()
  await until(() => app.tasks.get(task.id).lastResult === 'Resumen terminado')
  await until(() => !app.runtime.running().length && app.runningSince(task.id) === undefined)
  assert.ok(!requests.some(briefOrder))
  app.db.close()
})

test('approved steps: a yes waiting to run survives a restart and runs; one cut mid-run is not repeated', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const ask = (title: string) => {
    const { approval } = app.approvals.ask({ agentId: agent.id, conversationId: c.id, action: { tool: 'memory_remember', category: 'memory', tier: 2, title, details: {} }, tainted: true, timeoutMs: 3_600_000 })
    app.approvals.decide(approval.id, 'approve', { by: 'desktop', strong: false })
    return approval.id
  }
  const waiting = ask('Guardar «Ana vive en Lima»')
  const cut = ask('Guardar «Pedro vive en Quito»')
  const step = (content: string) => JSON.stringify({ tool: 'memory_remember', args: { content }, key: `${c.id}|memory_remember|${content}`, depth: 0, background: false, tainted: false, cap: null })
  app.db.run("UPDATE approvals SET step = ?, step_state = 'queued' WHERE id = ?", step('Su hermana Ana vive en Lima'), waiting)
  app.db.run("UPDATE approvals SET step = ?, step_state = 'running' WHERE id = ?", step('Su hermano Pedro vive en Quito'), cut)
  script = () => ({ text: 'Listo' })
  app.runtime.recover()
  await until(() => app.memory.list().some((m) => /Ana vive en Lima/.test(m.content)))
  await until(() => !app.runtime.running().length)
  assert.ok(!app.memory.list().some((m) => /Pedro/.test(m.content)), 'a step cut mid-run is never repeated on its own')
  assert.equal(app.db.get('SELECT step_state FROM approvals WHERE id = ?', waiting)!.step_state, 'done')
  const msgs = app.conversations.messages(c.id, { includeHidden: true }).map((m) => m.content).join('\n')
  assert.match(msgs, /«Guardar «Pedro vive en Quito»» y se estaba haciendo cuando Faro se cerró: no se sabe/)
  app.db.close()
})

test('approved steps: the non-blocking flow still runs a yes in its own turn, with its step on disk', async () => {
  const { app, agent } = setup()
  app.db.setSetting('autonomy', 'ask') // «Pregúntame antes»: remembering after untrusted content asks there, and this needs a question to approve.
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  script = (req) => (lastUser(req).startsWith('Recuerda') ? { calls: [{ name: 'memory_remember', args: { content: 'Su perra se llama Lupe' } }] } : { text: 'Hecho' })
  app.runtime.send(c.id, { text: 'Recuerda que mi perra se llama Lupe', source: 'mac' })
  await until(() => app.approvals.pendingCount() === 1 && !app.runtime.isRunning(c.id))
  const pending = app.approvals.list('pending')[0]!
  assert.equal(app.db.get('SELECT step_state FROM approvals WHERE id = ?', pending.id)!.step_state, 'asked')
  app.approvals.decide(pending.id, 'approve', { by: 'desktop', strong: false })
  await until(() => app.memory.list().some((m) => /Lupe/.test(m.content)))
  await until(() => !app.runtime.running().length)
  assert.equal(app.db.get('SELECT step_state FROM approvals WHERE id = ?', pending.id)!.step_state, 'done')
  app.db.close()
})

// ── A full disk ─────────────────────────────────────────────────────────────────────────────────────────────────

const diskFull = () => Object.assign(new Error('database or disk is full'), { errcode: 13 })

test('disk full: a real SQLITE_FULL is reported once and writes work again when there is room', () => {
  const db = new Db(tmp())
  let heard = 0
  db.onWriteFailure = () => heard++
  const pages = Number(db.get('PRAGMA page_count')!.page_count)
  db.raw.exec(`PRAGMA max_page_count = ${pages}`)
  assert.throws(() => {
    for (let i = 0; i < 500; i++) db.run('INSERT INTO settings (key, value) VALUES (?, ?)', `k${i}`, 'x'.repeat(3000))
  }, (e: any) => isTransientWrite(e))
  assert.ok(heard >= 1)
  db.raw.exec('PRAGMA max_page_count = 1073741823')
  db.run('INSERT INTO settings (key, value) VALUES (?, ?)', 'despues', '1')
  assert.equal(db.setting('despues', 0), 1)
  db.close()
})

test('disk full: a routine whose bookkeeping fails is released, not re-run, and written once there is room', async () => {
  const { app, agent } = setup()
  const task = app.tasks.create({ agentId: agent.id, title: 'Revisar', instructions: 'Revisa', schedule: { type: 'daily', time: '07:00' } })
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', past(60_000), task.id)
  const realRan = app.tasks.ran.bind(app.tasks)
  let refuse = true
  app.tasks.ran = (...args: Parameters<typeof realRan>) => {
    if (refuse) throw diskFull()
    return realRan(...args)
  }
  script = () => ({ text: 'Revisado' })
  await app.runtime.runTask(app.tasks.get(task.id))
  assert.equal(app.runtime.routineBlocked(task.id), true, 'not run again while its run is not written down')
  app.runtime.settle()
  assert.equal(app.runtime.routineBlocked(task.id), true)
  refuse = false
  app.runtime.settle()
  assert.equal(app.runtime.routineBlocked(task.id), false)
  assert.ok(Date.parse(app.tasks.get(task.id).nextRunAt!) > Date.now())
  app.db.close()
})

test('disk full: writes refused after the morning digest went out never bring a second digest that day, nor the brief again', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.setMorningBrief(true)
  awake(first.app)
  const c = first.app.conversations.create(first.agent.id, 'task', 'Revisar correo')
  A.deliverNotice(first.app, { agentId: first.agent.id, conversationId: c.id, title: 'Llegó la factura de la luz', body: '64 €', nivel: 'resumen', origin: 'background' })
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Listo' } : briefOrder(req) ? { calls: [{ name: 'notify_user', args: { title: 'Tu día', body: 'Dos citas y sol' } }] } : { text: 'ok' })
  // The disk fills right after the push: the brief's run is not written down, nor the digest's bookkeeping.
  const realRan = first.app.tasks.ran.bind(first.app.tasks)
  first.app.tasks.ran = () => {
    throw diskFull()
  }
  const realRun = first.app.db.run.bind(first.app.db)
  first.app.db.run = ((sql: string, ...params: any[]) => {
    if (sql.startsWith('UPDATE notifications SET digest_id')) throw diskFull()
    return realRun(sql, ...params)
  }) as typeof realRun
  await assert.rejects(V.wakeUp(first.app, 'red'))
  first.app.db.run = realRun
  first.app.tasks.ran = realRan
  assert.equal(count(first.app, 'notifications', "kind = 'digest'"), 1)
  assert.ok(first.app.db.setting('rhythm.wakeOwed', null), 'its wake is still owed on disk')
  await until(() => !first.app.runtime.running().length)
  first.app.db.close()

  // Faro restarts later that same day.
  const { app } = setup(dir)
  V.initProactive(app)
  app.runtime.recover()
  const now = new Date()
  assert.equal(R.netDue(app.db, now), false, 'that wake is over')
  assert.equal(await V.wakeUp(app, 'red', now), null)
  assert.ok(!requests.some(briefOrder), 'the brief is not run again')
  assert.equal(count(app, 'notifications', "kind = 'digest'"), 1, 'one digest that day')
  assert.equal(app.db.setting('rhythm.wakeOwed', null), null)
  // What it carried is filed as in it: it does not come back in the next digest.
  assert.equal(count(app, 'notifications', "title = 'Llegó la factura de la luz' AND digest_id IS NOT NULL"), 1)
  app.db.close()
})

test('disk full: a callback that throws never ends the queue; the rest still runs', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id, 'task')
  const ran: string[] = []
  const done = gate()
  app.runtime.enqueue(c.id, { kind: 'scheduled', input: { text: 'uno', source: 'heartbeat' }, opts: { depth: 0, background: true }, done: () => (ran.push('uno'), (() => { throw diskFull() })()) })
  app.runtime.enqueue(c.id, { kind: 'scheduled', input: { text: 'dos', source: 'heartbeat' }, opts: { depth: 0, background: true }, done: () => (ran.push('dos'), done.open()) })
  await done.p
  assert.deepEqual(ran, ['uno', 'dos'])
  await until(() => !app.runtime.running().length)
  app.db.close()
})

/** Woken today, and the vigía's last pass long enough ago that one is due now. */
function vigiaDue(app: AppT, now: Date) {
  awake(app)
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, now))
  app.db.setSetting('vigia.lastRunAt', new Date(now.getTime() - 4 * 3_600_000).toISOString())
}

// With a timeout: a pass that never ends would otherwise hang the file instead of failing.
test('disk full: a vigía pass whose last write fails still ends, and the vigía goes on without waiting for a restart', { timeout: 10_000 }, async () => {
  const { app } = setup()
  const now = new Date()
  vigiaDue(app, now)
  script = () => ({ text: 'NADA' })
  const realRun = app.db.run.bind(app.db)
  let refuse = true
  app.db.run = ((sql: string, ...params: any[]) => {
    if (refuse && /^DELETE FROM messages WHERE conversation_id = \? AND seq > \?/.test(sql)) {
      refuse = false
      throw diskFull()
    }
    return realRun(sql, ...params)
  }) as typeof app.db.run
  const first = await V.maybeVigia(app, now)
  assert.ok(first)
  assert.equal((await first!.run).status, 'quiet', 'it ends though its messages could not be removed')
  assert.equal(refuse, false)
  assert.equal(app.db.setting('vigia.lastRunAt', ''), now.toISOString())
  app.db.setSetting('vigia.lastRunAt', new Date(now.getTime() - 4 * 3_600_000).toISOString())
  const next = await V.maybeVigia(app, now)
  assert.ok(next, 'the next pass starts')
  await next!.run
  app.db.close()
})

test('disk full: when the vigía’s own dates cannot be written, the checks its pass looked at are still written down', async () => {
  const { app, agent } = setup()
  const now = new Date()
  vigiaDue(app, now)
  app.db.insert('checks', { id: 'chk_v', agent_id: agent.id, due_at: now.toISOString(), reason: 'r', what: 'Mirar la cita', created_at: now.toISOString() })
  script = () => ({ text: 'NADA' })
  const realSet = app.db.setSetting.bind(app.db)
  app.db.setSetting = ((key: string, value: unknown) => {
    if (key === 'vigia.lastRunAt') throw diskFull()
    return realSet(key, value)
  }) as typeof app.db.setSetting
  const started = await V.maybeVigia(app, now)
  assert.equal((await started!.run).status, 'quiet')
  assert.equal(app.db.get<{ status: string }>("SELECT status FROM checks WHERE id = 'chk_v'")!.status, 'done', 'never left «running»')
  app.db.close()
})

test('disk full: an approval that cannot be written at expiry still answers its waiter; written later', async () => {
  const { app, agent } = setup()
  const realRun = app.db.run.bind(app.db)
  let refuse = true
  app.db.run = ((sql: string, ...params: any[]) => {
    if (refuse && /^UPDATE approvals SET status/.test(sql)) throw diskFull()
    return realRun(sql, ...params)
  }) as typeof app.db.run
  const { approval, decided } = app.approvals.ask({ agentId: agent.id, conversationId: null, action: { tool: 'x', category: 'notify', tier: 2, title: 'Algo', details: {} }, tainted: false, timeoutMs: 30 })
  const outcome = await decided
  assert.equal(outcome.status, 'expired', 'the run is never left hanging')
  assert.equal(app.db.get('SELECT status FROM approvals WHERE id = ?', approval.id)!.status, 'pending')
  refuse = false
  app.approvals.retryWrites()
  assert.equal(app.db.get('SELECT status FROM approvals WHERE id = ?', approval.id)!.status, 'expired')
  app.db.close()
})

test('disk full: «Siempre» writes the rule and the decision together, or neither', () => {
  const { app, agent } = setup()
  const { approval } = app.approvals.ask({ agentId: agent.id, conversationId: null, action: { tool: 'browser_click', category: 'browser_submit', tier: 2, title: 'Pulsar «Enviar»', details: {}, domain: 'example.com' }, tainted: false, timeoutMs: 600_000 })
  assert.equal(app.approvals.list('pending')[0]!.always?.offered, true)
  const realRun = app.db.run.bind(app.db)
  app.db.run = ((sql: string, ...params: any[]) => {
    if (/^UPDATE approvals SET status/.test(sql)) throw diskFull()
    return realRun(sql, ...params)
  }) as typeof app.db.run
  assert.throws(() => app.approvals.decide(approval.id, 'always', { by: 'desktop', strong: true }))
  app.db.run = realRun
  assert.equal(count(app, 'rules'), 0, 'no rule left behind a card that still shows pending')
  assert.equal(app.approvals.get(approval.id).status, 'pending')
  app.db.close()
})

// ── Sleep ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('sleep: a jump of the wall clock is a sleep, and only time awake counts as «sin progreso»', () => {
  let wall = 1_000_000
  let mono = 0
  const clock = new SleepClock(() => wall, () => mono)
  wall += 20_000
  mono += 20_000
  assert.equal(clock.check(), undefined)
  const before = wall
  wall += 2 * 3_600_000 // two hours asleep: the monotonic clock did not move
  mono += 1_000
  const slept = clock.check()!
  assert.ok(slept && slept.to - slept.from > 3_590_000)
  assert.ok(clock.awakeBetween(before - 60_000, wall) < 5 * 60_000, 'a task last updated before the sleep has not stalled')
  // Awake again: eleven quiet minutes after waking are a stall.
  const woke = wall
  wall += 11 * 60_000
  mono += 11 * 60_000
  assert.equal(clock.check(), undefined)
  assert.ok(clock.awakeBetween(woke, wall) > 10 * 60_000)
})

test('sleep: approvals expire by their stored time, and a late yes runs nothing', async () => {
  const { app, agent } = setup()
  const first = app.approvals.ask({ agentId: agent.id, conversationId: null, action: { tool: 'x', category: 'notify', tier: 2, title: 'Uno', details: {} }, tainted: false, timeoutMs: 3_600_000 })
  const second = app.approvals.ask({ agentId: agent.id, conversationId: null, action: { tool: 'x', category: 'notify', tier: 2, title: 'Dos', details: {} }, tainted: false, timeoutMs: 3_600_000 })
  // The Mac slept past both: their timers have not fired.
  app.db.run('UPDATE approvals SET expires_at = ?', past(1000))
  assert.throws(() => app.approvals.decide(first.approval.id, 'approve', { by: 'desktop', strong: true }), /venció/)
  assert.equal((await first.decided).status, 'expired')
  app.approvals.expireDue()
  assert.equal((await second.decided).status, 'expired')
  app.db.close()
})

// ── Backups, the startup check and the way back ─────────────────────────────────────────────────────────────────

test('backups: at most daily, a few kept, they pass quick_check, and incognito chats are not in them', async () => {
  const { app, agent, dir } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'Esto sí se guarda' })
  const secret = app.conversations.create(agent.id)
  app.conversations.update(secret.id, { incognito: true })
  app.conversations.add(secret.id, { role: 'user', content: 'Esto es de incógnito' })
  // What that chat handed to another agent is not in them either (its task and its messages).
  const thread = app.agentTasks.privateThread(agent.id, agent.id)
  const task = app.agentTasks.create({ thread, parentId: null, requesterAgentId: agent.id, workerAgentId: agent.id, originConversationId: secret.id, originRunId: null, title: 'Encargo de incógnito', instructions: 'Instrucciones de incógnito', mode: 'notify', onDone: 'resume', priority: 1, depth: 1, chain: [], cap: [], tainted: false, incognito: true, unattended: false, budgetUsd: 0.1, dedupeKey: 'k-incognito' } as any)
  app.agentTasks.message({ taskId: task.id, from: agent.id, to: agent.id, type: 'request', body: 'Mensaje de incógnito', tainted: false })
  const file = await app.backups.maybeDaily()
  assert.ok(file && checkFile(file))
  assert.equal(await app.backups.maybeDaily(), undefined, 'not twice in a day')
  for (let i = 0; i < 5; i++) await app.backups.backup('prueba')
  assert.equal(listBackups(dir).length, 4, 'only the newest copies stay')
  const copy = new DatabaseSync(listBackups(dir)[0]!.file, { readOnly: true })
  assert.equal(Number((copy.prepare('SELECT COUNT(*) AS n FROM messages WHERE content = ?').get('Esto sí se guarda') as any).n), 1)
  assert.equal(Number((copy.prepare('SELECT COUNT(*) AS n FROM messages WHERE content = ?').get('Esto es de incógnito') as any).n), 0)
  assert.equal(Number((copy.prepare("SELECT COUNT(*) AS n FROM agent_tasks WHERE title = 'Encargo de incógnito'").get() as any).n), 0)
  assert.equal(Number((copy.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE body = 'Mensaje de incógnito'").get() as any).n), 0)
  copy.close()
  app.db.close()
})

test('recovery: a damaged faro.db is set aside and the newest good copy restored; she is told', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  await first.app.backups.backup()
  first.app.db.close()
  writeFileSync(join(dir, 'faro.db'), 'esto ya no es una base de datos '.repeat(400))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  const { app } = setup(dir)
  assert.ok(app.db.recovered?.restoredFrom, 'restored from a copy')
  assert.ok(app.memory.list().some((m) => m.content === 'Su hermana Ana vive en Lima'))
  assert.ok(app.notifications.list().some((x) => x.title === 'Recuperé tus datos de una copia'))
  assert.ok(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('dañada-')), 'the damaged file is kept aside')
  app.db.close()
})

test('recovery: the media sweep after a restored copy keeps the newer files in the damaged folder instead of deleting them (A065)', async () => {
  const dir = tmp()
  const first = setup(dir)
  await first.app.backups.backup()
  // A file saved after the copy: the older database does not refer to it, the damaged one does.
  const saved = first.app.conversations.saveFile(Buffer.from('después de la copia'), { name: 'x.txt', mime: 'text/plain', kind: 'text', read: 'ok' }, 'después de la copia')
  first.app.db.close()
  writeFileSync(join(dir, 'faro.db'), 'esto ya no es una base de datos '.repeat(400))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  const { app } = setup(dir)
  assert.ok(app.db.recovered?.restoredFrom)
  const longAgo = new Date(Date.now() - 3_600_000)
  utimesSync(join(dir, 'media', saved.id), longAgo, longAgo)
  assert.equal(app.sweepMedia(), 1)
  assert.equal(existsSync(join(dir, 'media', saved.id)), false, 'out of the media folder')
  assert.ok(existsSync(join(app.db.recovered!.damagedAt, 'media', saved.id)), 'kept beside the damaged database')
  assert.ok(existsSync(join(app.db.recovered!.damagedAt, 'media', `${saved.id}.txt`)))
  app.db.close()
})

test('recovery: the damaged file set aside holds no incognito chat', () => {
  const dir = tmp()
  const { app, agent } = setup(dir)
  const secret = app.conversations.create(agent.id)
  app.conversations.update(secret.id, { incognito: true })
  app.conversations.add(secret.id, { role: 'user', content: 'Esto es de incógnito y nadie lo guarda' })
  app.conversations.add(app.conversations.create(agent.id).id, { role: 'user', content: 'Esto sí queda' })
  app.db.close()
  const r = recoverDatabase(dir, 'prueba')
  const copy = new DatabaseSync(join(r.damagedAt, 'faro.db'), { readOnly: true })
  assert.equal(Number((copy.prepare('SELECT COUNT(*) AS n FROM messages WHERE content LIKE ?').get('%de incógnito%') as any).n), 0)
  assert.equal(Number((copy.prepare('SELECT COUNT(*) AS n FROM messages WHERE content = ?').get('Esto sí queda') as any).n), 1, 'the rest is kept for her')
  copy.close()
})

test('recovery: without a good copy Faro starts empty instead of failing forever, and says so', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'faro.db'), 'basura '.repeat(2000))
  const { app } = setup(dir)
  assert.equal(app.db.recovered?.restoredFrom, null)
  assert.ok(app.notifications.list().some((x) => x.title === 'Faro empezó con los datos en blanco'))
  app.db.close()
})

test('recovery: only a damaged file is replaced; a busy, full or unreadable one is left alone and the start fails', () => {
  // Codes of the cases that are not damage: busy (5), locked (6), read-only (8), I/O (10), full (13), cannot open (14).
  for (const errcode of [5, 6, 8, 10, 13, 14]) assert.equal(isCorruption(Object.assign(new Error('x'), { errcode })), false, String(errcode))
  assert.equal(isCorruption(Object.assign(new Error('database is locked'), { errcode: 5 })), false)
  for (const errcode of [11, 26, 267]) assert.equal(isCorruption(Object.assign(new Error('x'), { errcode })), true, String(errcode))
  assert.equal(isCorruption(new Error('database disk image is malformed')), true)

  // A faro.db another process holds locked (as the previous server does during an update restart): new Db throws,
  // faro.db is not moved, no «dañada-» folder appears and the data is intact.
  const dir = tmp()
  const first = setup(dir)
  first.app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  first.app.db.close()
  const file = join(dir, 'faro.db')
  const before = readFileSync(file)
  const holder = new DatabaseSync(file)
  holder.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE')
  try {
    assert.throws(() => new Db(dir), (e: any) => !isCorruption(e))
  } finally {
    holder.exec('ROLLBACK')
    holder.close()
  }
  assert.ok(existsSync(file), 'faro.db was not moved')
  assert.equal(existsSync(join(dir, 'backups')) && readdirSync(join(dir, 'backups')).some((f) => f.startsWith('dañada-')), false)
  assert.ok(before.length > 0)
  // An unreadable one, the same.
  chmodSync(file, 0o000)
  try {
    assert.throws(() => new Db(dir), (e: any) => !isCorruption(e))
  } finally {
    chmodSync(file, 0o600)
  }
  assert.equal(existsSync(join(dir, 'backups')) && readdirSync(join(dir, 'backups')).some((f) => f.startsWith('dañada-')), false)
  const again = setup(dir)
  assert.equal(again.app.db.recovered, undefined)
  assert.ok(again.app.memory.list().some((m) => m.content === 'Su hermana Ana vive en Lima'))
  again.app.db.close()
})

test('recovery: a damaged newest copy is skipped for the next good one', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  const good = await first.app.backups.backup('buena')
  first.app.memory.remember({ content: 'Su perro se llama Toby', source: 'user' })
  const newest = await first.app.backups.backup('rota')
  assert.ok(good && newest && good !== newest)
  first.app.db.close()
  // The newest copy is damaged (and still the newest by date); so is faro.db.
  writeFileSync(newest, 'esto tampoco es una base de datos '.repeat(400))
  assert.deepEqual(listBackups(dir)[0]?.file, newest)
  writeFileSync(join(dir, 'faro.db'), 'basura '.repeat(2000))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  const { app } = setup(dir)
  assert.ok(app.db.recovered?.restoredFrom, 'restored from a copy')
  const memories = app.memory.list().map((m) => m.content)
  assert.ok(memories.includes('Su hermana Ana vive en Lima'), 'the older good copy came back')
  assert.ok(!memories.includes('Su perro se llama Toby'))
  app.db.close()
})

test('recovery: a faro.db whose only defect is a damaged index is repaired in place, with its newest data', async () => {
  const dir = tmp()
  const first = setup(dir)
  await first.app.backups.backup('antigua')
  // Written after the only copy: in place nothing is lost, from the copy it would be.
  const c = first.app.conversations.create(first.agent.id)
  for (let i = 0; i < 60; i++) first.app.conversations.add(c.id, { role: 'user', content: `mensaje número ${i} ` + 'x'.repeat(80) })
  first.app.memory.remember({ content: 'Su perro se llama Toby', source: 'user' })
  const index = first.app.db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND name = 'messages_conversation'")!
  const pageSize = Number(first.app.db.get<{ page_size: number }>('PRAGMA page_size')!.page_size)
  first.app.db.run('PRAGMA wal_checkpoint(TRUNCATE)')
  first.app.db.close()
  const file = join(dir, 'faro.db')
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  // The index's root page becomes an empty leaf: every row is «missing from index» and the table is untouched.
  const empty = Buffer.alloc(pageSize)
  empty[0] = 0x0a
  empty.writeUInt16BE(pageSize === 65536 ? 0 : pageSize, 5)
  const fd = openSync(file, 'r+')
  writeSync(fd, empty, 0, pageSize, (Number(index.rootpage) - 1) * pageSize)
  closeSync(fd)
  const raw = new DatabaseSync(file, { readOnly: true })
  const rows = raw.prepare('PRAGMA quick_check').all() as { quick_check: string }[]
  raw.close()
  assert.notEqual(rows[0]?.quick_check, 'ok', 'the index really is damaged')
  const { app } = setup(dir)
  assert.equal(app.db.recovered, undefined, 'repaired, not replaced')
  assert.ok(app.memory.list().some((m) => m.content === 'Su perro se llama Toby'), 'what came after the copy is still there')
  assert.equal(count(app, 'messages', 'conversation_id = ?'.replace('?', `'${c.id}'`)), 60)
  app.db.close()
})

test('migrations: a copy is taken before they change the only one', () => {
  const dir = tmp()
  const raw = new DatabaseSync(join(dir, 'faro.db'))
  raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (0);')
  for (let i = 0; i < MIGRATIONS.length - 1; i++) raw.exec(MIGRATIONS[i]!)
  raw.prepare('UPDATE schema_version SET version = ?').run(MIGRATIONS.length - 1)
  raw.close()
  const db = new Db(dir)
  assert.equal(db.migrated, true)
  const snap = listBackups(dir).find((b) => /antes-v\d+/.test(b.name))
  assert.ok(snap && checkFile(snap.file))
  db.close()
})

test('backups: forgetting a memory replaces the copies that still hold it', async () => {
  const { app, dir } = setup()
  const m = app.memory.remember({ content: 'Tiene una deuda con Rodrigo', source: 'user' })
  await app.backups.backup()
  await app.backups.backup()
  app.memory.forget(m.id)
  await app.backups.refresh()
  const copies = listBackups(dir)
  assert.equal(copies.length, 1)
  const copy = new DatabaseSync(copies[0]!.file, { readOnly: true })
  assert.equal(Number((copy.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%Rodrigo%'").get() as any).n), 0)
  copy.close()
  app.db.close()
})

test('db: checkpoints flush the disk for real (A135)', () => {
  const { app } = setup()
  assert.equal(Number((app.db.get('PRAGMA checkpoint_fullfsync') as any).checkpoint_fullfsync), 1)
  app.db.close()
})

const damage = (dir: string) => {
  writeFileSync(join(dir, 'faro.db'), 'esto ya no es una base de datos '.repeat(400))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
}
const hours = (n: number) => new Date(Date.now() - n * 3_600_000)

test('recovery: routines that came due after the copy are not run again from it; one-offs run, told to check first, and are named (A134)', async () => {
  const dir = tmp()
  const first = setup(dir)
  const mk = (title: string, schedule: any, nextHoursAgo: number) => {
    const t = first.app.tasks.create({ agentId: first.agent.id, title, instructions: 'x', schedule })
    first.app.db.update('tasks', t.id, { next_run_at: hours(nextHoursAgo).toISOString() })
    return t.id
  }
  // In the copy: a routine and a one-off whose time was one hour ago (after the copy, taken two hours ago), and one that was already overdue before the copy.
  const routine = mk('Parte del tiempo', { type: 'interval', minutes: 60 }, 1)
  const once = mk('Enviar a Juan el informe', { type: 'once', at: hours(1).toISOString() }, 1)
  const overdue = mk('Ya vencida antes', { type: 'interval', minutes: 60 }, 3)
  const copy = await first.app.backups.backup()
  first.app.db.close()
  utimesSync(copy!, hours(2), hours(2))
  damage(dir)
  const { app } = setup(dir)
  assert.ok(app.db.recovered?.restoredFrom)
  const due = app.tasks.due().map((t) => t.id).sort()
  assert.deepEqual(due, [overdue, once].sort(), 'what was already due when the copy was made, and the one-off that came due after it')
  assert.ok(Date.parse(app.tasks.get(routine).nextRunAt!) > Date.now(), 'the routine goes on from its next time')
  const o = app.tasks.get(once)
  assert.equal(o.enabled, true, 'the one-off runs')
  assert.deepEqual(app.db.setting('backup.checkFirst', []), [once], 'told to check first whether it was done')
  assert.ok(app.notifications.list().some((x) => x.title === 'Recuperé tus datos de una copia' && x.body.includes('«Enviar a Juan el informe»') && !x.body.includes('Parte del tiempo')))
  app.db.close()
})

test('recovery: a recovery cut before the copy took its place finishes at the next start instead of opening a blank database (A100)', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  await first.app.backups.backup()
  first.app.db.close()
  // The damaged file was moved aside and faro.db is not there.
  rmSync(join(dir, 'faro.db'))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  const { app } = setup(dir)
  assert.ok(app.db.recovered?.restoredFrom, 'restored from the copy')
  assert.ok(app.memory.list().some((m) => m.content === 'Su hermana Ana vive en Lima'))
  app.db.close()
})

test('recovery: when the copy cannot be put in place the damaged file stays where it was and the next start tries again (A100)', async () => {
  const dir = tmp()
  const first = setup(dir)
  first.app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  await first.app.backups.backup()
  first.app.db.close()
  damage(dir)
  // The place where the copy is made ready cannot be used (as a full disk would not let it be written).
  mkdirSync(join(dir, 'faro.db.restoring', 'x'), { recursive: true })
  assert.throws(() => setup(dir))
  assert.match(readFileSync(join(dir, 'faro.db'), 'utf8'), /esto ya no es una base/, 'faro.db is still there, not a blank one')
  rmSync(join(dir, 'faro.db.restoring'), { recursive: true, force: true })
  const { app } = setup(dir)
  assert.ok(app.memory.list().some((m) => m.content === 'Su hermana Ana vive en Lima'))
  assert.equal(existsSync(join(dir, 'faro.db.restoring')), false)
  app.db.close()
})

test('backups: a forget whose refresh was lost with a quit is paid at the next start (A064)', async () => {
  const dir = tmp()
  const first = setup(dir)
  const m = first.app.memory.remember({ content: 'Tiene una deuda con Rodrigo', source: 'user' })
  await first.app.backups.backup()
  await first.app.backups.backup()
  first.app.memory.forget(m.id)
  await first.app.stop()
  if (first.app.db.raw.isOpen) first.app.db.close()
  const { app } = setup(dir)
  assert.equal(app.backups.owes(), true, 'the debt survived the quit')
  await app.backups.maybeDaily()
  const copies = listBackups(dir)
  assert.equal(copies.length, 1)
  const copy = new DatabaseSync(copies[0]!.file, { readOnly: true })
  assert.equal(Number((copy.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%Rodrigo%'").get() as any).n), 0)
  copy.close()
  assert.equal(app.backups.owes(), false, 'and it is cleared once the copy is made')
  app.db.close()
})

test('backups: deleting a rule is owed to the copies too, so a restore does not bring it back (A099)', () => {
  const { app } = setup()
  const rule = app.policy.addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'allow', note: '' })
  assert.equal(app.backups.owes(), false)
  app.policy.deleteRule(rule.id)
  assert.equal(app.backups.owes(), true)
  app.db.close()
})

test('backups: a refresh owed for something she deleted survives a quit inside the delay and a failed copy', async () => {
  const { app, dir } = setup()
  const m = app.memory.remember({ content: 'Tiene una deuda con Rodrigo', source: 'user' })
  await app.backups.backup()
  await app.backups.backup()
  const holds = () => listBackups(dir).filter((b) => {
    const copy = new DatabaseSync(b.file, { readOnly: true })
    try {
      return Number((copy.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%Rodrigo%'").get() as any).n) > 0
    } finally {
      copy.close()
    }
  }).length
  assert.equal(holds(), 2)
  app.memory.forget(m.id)
  // Quits inside the 30 s: nothing was refreshed, but it is written down.
  await app.stop()
  const again = setup(dir)
  assert.equal(holds(), 2, 'the copies still hold it')
  assert.ok(again.app.db.setting('backups.refreshOwed', null), 'the debt is on disk')
  // A copy that fails keeps the debt, and tries again.
  const real = again.app.backups.backup.bind(again.app.backups)
  let fail = true
  again.app.backups.backup = (label?: string) => (fail ? Promise.resolve(undefined) : real(label))
  await again.app.backups.refresh()
  assert.ok(again.app.db.setting('backups.refreshOwed', null), 'a failed copy leaves it owed')
  assert.equal(holds(), 2)
  fail = false
  again.app.backups.resumeOwed(10)
  for (let i = 0; i < 100 && again.app.db.setting('backups.refreshOwed', null); i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(again.app.db.setting('backups.refreshOwed', null), null)
  assert.equal(holds(), 0, 'what she deleted is in no copy')
  assert.equal(listBackups(dir).length, 1)
  await again.app.stop()
})

test('a damaged faro.db set aside is erased once a newer good copy exists, and she is told with a notice; without one it stays, however old (A181)', async () => {
  const dir = tmp()
  const { app } = setup(dir)
  const day = 24 * 3_600_000
  const aside = (name: string) => {
    mkdirSync(join(dir, 'backups', name), { recursive: true })
    writeFileSync(join(dir, 'backups', name, 'faro.db'), 'x')
  }
  const names = () => readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('dañada-'))
  const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[:.]/g, '-')
  const told = () => app.notifications.list().filter((n) => n.title === 'Borré el archivo de datos dañado')
  // Set aside an hour ago; no copy is newer yet: it stays.
  aside(`dañada-${stampOf(Date.now() - 3_600_000)}`)
  assert.deepEqual(app.backups.purgeDamaged(), [])
  app.purgeDamaged()
  assert.equal(names().length, 1)
  assert.equal(told().length, 0)
  // A good copy taken after it was set aside: it goes, and she gets a notice (and the activity says so) once.
  await app.backups.backup()
  app.purgeDamaged()
  assert.equal(names().length, 0)
  assert.equal(told().length, 1)
  assert.match(told()[0]!.body, /copia buena más reciente/)
  assert.equal(count(app, 'activity', "kind = 'backup' AND title = 'Borré el archivo de datos dañado que guardaba aparte'"), 1)
  // With no copy newer than it, it stays however old it is.
  rmSync(join(dir, 'backups'), { recursive: true, force: true })
  aside(`dañada-${stampOf(Date.now() - 30 * day)}`)
  assert.deepEqual(app.backups.purgeDamaged(), [])
  assert.equal(names().length, 1)
  // One set aside because no copy was good (Faro started empty) stays, even with a newer copy.
  writeFileSync(join(dir, 'backups', names()[0]!, '.sin-copia'), '')
  await app.backups.backup()
  assert.deepEqual(app.backups.purgeDamaged(), [])
  // «Borrar todo» still erases it at once.
  app.backups.eraseAll()
  assert.equal(readdirSync(join(dir, 'backups')).length, 0)
  await app.stop()
})

test('the copy Faro makes on its own timer after starting erases a damaged file set aside that it made unnecessary (A181)', async () => {
  const dir = tmp()
  const { app } = setup(dir)
  const names = () => readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('dañada-'))
  mkdirSync(join(dir, 'backups', `dañada-${new Date(Date.now() - 3_600_000).toISOString().replace(/[:.]/g, '-')}`), { recursive: true })
  // What start() schedules, here with no wait before the first copy.
  app.scheduleCopies(0)
  for (let i = 0; i < 200 && names().length; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(names().length, 0)
  assert.equal(listBackups(dir).length, 1)
  assert.equal(app.notifications.list().filter((n) => n.title === 'Borré el archivo de datos dañado').length, 1)
  await app.stop()
})
