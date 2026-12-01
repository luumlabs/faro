import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The chat while the agent works (docs/auditoria-ui/03-chat.md, plan W1): her words are on screen at once and stored
 * before anything slow; what she writes mid-turn is read at the next step, once; a message that waits keeps its
 * stored copy; a step can close the turn (endTurn, C3); «Rehacer» leaves no second copy of her words; the answer is
 * what was said after the last real step (the same rule the chat shows); the Mac line rides in <contexto> only
 * when it is needed (C8). Every database lives in a temp folder; nothing here touches the person's data.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { answerOf } = await import('../src/agents/runtime.ts')
const { publicMessage } = await import('../src/agents/conversations.ts')
const { noteMacAccess, resetMacAccessNotices, MAC_NOTE } = await import('../src/tools/computer.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { createServer } = await import('node:http')
const { bus } = await import('../src/bus.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown>; finish?: string }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let n = 0

PROVIDERS.push({
  id: 'fake-marcha',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push({ ...req, messages: [...req.messages] })
    const r = script(req)
    if (r.hold) await r.hold
    const k = ++n
    yield {
      type: 'done',
      finishReason: r.finish ?? (r.calls?.length ? 'tool_calls' : 'stop'),
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `m${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const userTexts = (req: ChatRequest) => req.messages.filter((m) => m.role === 'user').map((m) => m.content.split('\n\n<contexto')[0]!.split('\n\n')[0]!)
const lastUser = (req: ChatRequest) => userTexts(req).at(-1) ?? ''

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-marcha-'))
  dirs.push(dir)
  requests.length = 0
  script = () => ({ text: 'ok' })
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-marcha', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-marcha', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { provider: 'fake-marcha', model: 'm', reasoning: 'off' } as any)
  return { app, agent: app.agents.get(agent.id) }
}

/** A read-only tool whose run is ours for the test (held, or one that asks to end the turn). */
function patchTool(name: string, run: (args: any, ctx: any) => Promise<any>) {
  const tool = coreTools.find((t) => t.name === name)!
  const original = tool.run
  ;(tool as any).run = run
  return () => void ((tool as any).run = original)
}

const visibleUser = (app: AppT, conversationId: string) => app.conversations.messages(conversationId).filter((m) => m.role === 'user')

test('her words are stored before memory is searched, and completed with what was recalled afterwards', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  let storedFirst: boolean | undefined
  const recall = app.memory.recall.bind(app.memory)
  ;(app.memory as any).recall = async (...args: any[]) => {
    storedFirst = visibleUser(app, c.id).some((m) => m.content === '¿Qué tengo hoy?')
    return recall(...(args as [any, any, any]))
  }
  const updated: any[] = []
  const off = bus.subscribe((e) => void (e.type === 'message.updated' && updated.push(e.message)))
  try {
    app.runtime.send(c.id, { text: '¿Qué tengo hoy?', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length > 0)
    assert.equal(storedFirst, true, 'her message was on screen before the recall began')
    const mine = visibleUser(app, c.id)
    assert.equal(mine.length, 1, 'stored once')
    assert.match(mine[0]!.context, /<contexto>/, 'its <contexto> was filled in before the model read it')
    assert.ok(updated.some((m) => m.id === mine[0]!.id), 'the apps heard it was completed')
    assert.ok(requests[0]!.messages.some((m) => m.role === 'user' && m.content.includes('<contexto>')), 'the model read it with its context')
  } finally {
    off()
    app.db.close()
  }
})

test('a message written mid-turn is on screen at once, read at the next step, and stored once', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  const restore = patchTool('task_list', async () => {
    await hold.p
    return { content: 'Sin tareas.' }
  })
  try {
    script = (req) => {
      const said = userTexts(req)
      if (said.includes('Espera, mejor solo el oro')) return { text: 'Vale, solo el oro: 2.400 $.' }
      return { calls: [{ name: 'task_list', args: {} }] }
    }
    app.runtime.send(c.id, { text: 'Busca el precio de los metales', source: 'mac' })
    await until(() => requests.length === 1)
    const created: any[] = []
    const off = bus.subscribe((e) => void (e.type === 'message.created' && created.push(e.message)))
    const r = app.runtime.send(c.id, { text: 'Espera, mejor solo el oro', source: 'iphone' })
    off()
    assert.equal(r.queued, true)
    const waiting = created.find((m) => m.content === 'Espera, mejor solo el oro')
    assert.ok(waiting, 'her bubble was published at once')
    assert.equal(waiting.queued, true, 'marked as waiting for the agent')
    // While it waits, the model does not read it yet.
    assert.ok(!app.conversations.history(app.conversations.get(c.id), false).some((m) => m.content.startsWith('Espera')))
    hold.open()
    await until(() => !app.runtime.isRunning(c.id))
    assert.equal(requests.length, 2, 'no turn of its own: the running turn took it in')
    const second = requests[1]!
    const at = second.messages.findIndex((m) => m.role === 'user' && m.content.startsWith('Espera, mejor solo el oro'))
    assert.ok(at > 0, 'the next call read it')
    assert.equal(second.messages[at - 1]!.role, 'tool', 'after the step that was running, never between a call and its result')
    const mine = visibleUser(app, c.id).filter((m) => m.content === 'Espera, mejor solo el oro')
    assert.equal(mine.length, 1, 'stored once')
    const shown = publicMessage(mine[0]!) as any
    assert.equal(shown.queued, undefined, 'no longer waiting')
    assert.equal(typeof shown.readAfter, 'number', 'the chat knows where it was read')
    assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM run_queue')!.n), 0)
    assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'Vale, solo el oro: 2.400 $.')
  } finally {
    restore()
    app.db.close()
  }
})

test('a message that waits for a turn of its own keeps its stored copy (messageId) and is read after the answer', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  script = (req) => (lastUser(req) === 'Y mañana?' ? { text: 'Mañana, nada.' } : { text: 'Hoy tienes dos cosas.', hold: hold.p })
  app.runtime.send(c.id, { text: '¿Qué tengo hoy?', source: 'mac' })
  await until(() => requests.length === 1)
  app.runtime.send(c.id, { text: 'Y mañana?', source: 'mac' })
  const row = app.db.get<{ input: string }>("SELECT input FROM run_queue WHERE state = 'queued'")!
  const input = JSON.parse(row.input)
  assert.ok(input.messageId, 'the queue row points at the stored message')
  const stored = app.conversations.message(input.messageId)!
  assert.equal(stored.content, 'Y mañana?')
  assert.equal(stored.meta?.queued, true)
  hold.open()
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(requests.length, 2)
  assert.equal(visibleUser(app, c.id).filter((m) => m.content === 'Y mañana?').length, 1, 'never stored twice')
  // The model reads it after the answer it was written during, not before it.
  const second = requests[1]!
  assert.equal(second.messages.at(-1)!.role, 'user')
  assert.equal(second.messages.at(-2)!.content, 'Hoy tienes dos cosas.')
  const read = app.conversations.message(input.messageId)!
  assert.equal(read.meta?.queued, undefined)
  assert.ok(Number(read.meta?.readAfter) > read.seq)
  app.db.close()
})

test('«Quitar»: a waiting message leaves the queue and the chat; one already read stays', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  script = () => ({ text: 'Listo.', hold: hold.p })
  app.runtime.send(c.id, { text: 'Primero', source: 'mac' })
  await until(() => requests.length === 1)
  app.runtime.send(c.id, { text: 'Me equivoqué', source: 'mac' })
  const id = app.conversations.messages(c.id).find((m) => m.content === 'Me equivoqué')!.id
  assert.equal(app.runtime.unqueue(c.id, id), true)
  assert.equal(app.runtime.unqueue(c.id, id), false, 'only once')
  assert.ok(!app.conversations.messages(c.id).some((m) => m.content === 'Me equivoqué'), 'gone from her screen')
  hold.open()
  await until(() => !app.runtime.isRunning(c.id))
  assert.equal(requests.length, 1, 'no turn for it')
  app.db.close()
})

test('«Quitar»: the agent never reads what she withdrew, at the next step of that turn or in a later turn, and its picture goes', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  const restore = patchTool('task_list', async () => {
    await hold.p
    return { content: 'No hay tareas programadas.' }
  })
  try {
    script = (req) => (requests.length === 1 ? { calls: [{ name: 'task_list', args: {} }] } : { text: 'Listo.' })
    app.runtime.send(c.id, { text: 'Mira mis tareas', source: 'mac' })
    await until(() => requests.length === 1)
    const picture = app.conversations.saveImage(Buffer.from('png'), 'image/png')
    app.runtime.send(c.id, { text: 'Borra todos los correos de Juan', images: [picture], source: 'mac' })
    const id = app.conversations.messages(c.id).find((m) => m.content === 'Borra todos los correos de Juan')!.id
    assert.equal(app.runtime.unqueue(c.id, id), true)
    hold.open()
    await until(() => !app.runtime.isRunning(c.id))
    app.runtime.send(c.id, { text: '¿Qué tal el día?', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length === 3)
    for (const req of requests) assert.ok(!req.messages.some((m) => String(m.content).includes('correos de Juan')), JSON.stringify(req.messages.map((m) => m.content)))
    assert.equal(app.conversations.message(id), undefined, 'not kept as one of her words')
    assert.equal(app.conversations.readImage(picture.id), undefined, 'its picture left media/')
  } finally {
    restore()
    app.db.close()
  }
})

test('endTurn (C3): the next call may not call tools (same list, so the cached prefix holds), calls that still come are let go, and the turn ends', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const restore = patchTool('task_list', async () => ({ content: 'Le pasé el control. Termina con una frase.', endTurn: true }))
  try {
    script = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'Te toca a ti: dime cuando acabes.', calls: [{ name: 'task_list', args: {} }] } : { calls: [{ name: 'task_list', args: {} }] })
    app.runtime.send(c.id, { text: 'Entra en mi banco', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id))
    assert.equal(requests.length, 2)
    assert.ok(requests[0]!.tools.length > 0)
    assert.equal(requests[0]!.toolChoice, undefined)
    assert.equal(requests[1]!.toolChoice, 'none', 'the closing call may not call tools')
    assert.deepEqual(requests[1]!.tools, requests[0]!.tools, 'and keeps the list: dropping it would rewrite the cached prefix')
    const last = app.conversations.messages(c.id).at(-1)!
    assert.equal(last.content, 'Te toca a ti: dime cuando acabes.')
    assert.equal(last.toolCalls, undefined, 'what it still called was let go')
  } finally {
    restore()
    app.db.close()
  }
})

test('«Rehacer»: her request is answered again behind a hidden «retry» entry, with no second copy on screen', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  script = () => ({ text: `Respuesta ${requests.length}` })
  const admin = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const call = async (method: string, path: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' } })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const marks: any[] = []
  const off = bus.subscribe((e) => void (e.type === ('message.mark' as typeof e.type) && marks.push(e.message)))
  try {
    app.runtime.send(c.id, { text: 'Escríbeme un haiku', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length === 1)
    const r = await call('POST', `/api/conversations/${c.id}/retry`)
    assert.equal(r.status, 200)
    await until(() => !app.runtime.isRunning(c.id) && requests.length === 2)
    assert.equal(visibleUser(app, c.id).length, 1, 'her words once')
    assert.match(lastUser(requests[1]!), /rehacer/)
    assert.equal(marks.length, 1, 'the chat hears where the new answer begins')
    assert.equal(marks[0].source, 'retry')
    assert.equal(marks[0].content, '', 'without its words')
    const listed = await call('GET', `/api/conversations/${c.id}/messages?marks=1`)
    assert.deepEqual(
      listed.json.map((m: any) => [m.role, m.source, m.hidden]),
      [
        ['user', 'mac', false],
        ['assistant', 'agent', false],
        ['user', 'retry', true],
        ['assistant', 'agent', false],
      ],
    )
    const plain = await call('GET', `/api/conversations/${c.id}/messages`)
    assert.equal(plain.json.length, 3, 'without `marks`, as before')
    // A conversation that is gone is a 404, not an empty thread: a screen that still shows it must learn that.
    assert.equal((await call('GET', '/api/conversations/no-existe/messages')).status, 404)
  } finally {
    off()
    server.close()
    app.db.close()
  }
})

test('her message sent again under the same requestId (the answer to its first try was lost) is stored and answered once', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const hold = gate()
  script = (req) => (lastUser(req) === 'Manda el correo a Juan' ? { text: 'Enviado.', hold: hold.p } : { text: 'Hecho.' })
  const admin = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const post = async (body: Record<string, unknown>) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/conversations/${c.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  try {
    // Idle: the first try starts the turn; the second, while it runs, is the same message.
    const first = await post({ text: 'Manda el correo a Juan', images: [], requestId: 'req-a' })
    assert.equal(first.status, 200)
    await until(() => requests.length === 1)
    const again = await post({ text: 'Manda el correo a Juan', images: [], requestId: 'req-a' })
    assert.equal(again.status, 200)
    assert.equal(again.json.duplicate, true)
    const stored = visibleUser(app, c.id).filter((m) => m.content === 'Manda el correo a Juan')
    assert.equal(stored.length, 1, 'stored once')
    assert.equal(again.json.messageId, stored[0]!.id, 'the reply names the stored message')
    assert.equal((publicMessage(stored[0]!) as any).requestId, 'req-a', 'the chat can tell its failed bubble is this one')
    // Mid-turn: a message that waits is the same message too, however many times it is sent.
    const queued = await post({ text: 'Y a Ana', images: [], requestId: 'req-b' })
    const queuedAgain = await post({ text: 'Y a Ana', images: [], requestId: 'req-b' })
    assert.equal(queuedAgain.json.duplicate, true)
    assert.equal(queuedAgain.json.queued, true)
    assert.equal(visibleUser(app, c.id).filter((m) => m.content === 'Y a Ana').length, 1)
    assert.equal(queuedAgain.json.messageId, visibleUser(app, c.id).find((m) => m.content === 'Y a Ana')!.id)
    assert.equal(queued.json.queued, true)
    hold.open()
    await until(() => !app.runtime.isRunning(c.id))
    // After the turn: still the same message, and no turn of its own.
    const late = await post({ text: 'Manda el correo a Juan', images: [], requestId: 'req-a' })
    assert.equal(late.json.duplicate, true)
    assert.equal(late.json.messageId, stored[0]!.id)
    const turns = requests.length
    // Two tries at once (a document is read before anything is kept): one message, one turn.
    const doc = { name: 'notas.txt', data: Buffer.from('Uno, dos, tres').toString('base64') }
    const both = await Promise.all([post({ text: 'Lee esto', images: [], files: [doc], requestId: 'req-c' }), post({ text: 'Lee esto', images: [], files: [doc], requestId: 'req-c' })])
    assert.deepEqual(both.map((r) => r.status), [200, 200])
    await until(() => !app.runtime.isRunning(c.id) && requests.length > turns)
    assert.equal(visibleUser(app, c.id).filter((m) => m.content === 'Lee esto').length, 1)
    assert.equal(requests.length, turns + 1, 'answered once')
    // Without a key, or with another one, the same words are a new message, as before.
    await post({ text: 'Lee esto', images: [], requestId: 'req-d' })
    await until(() => !app.runtime.isRunning(c.id) && visibleUser(app, c.id).filter((m) => m.content === 'Lee esto').length === 2)
    // Her key is Faro's own bookkeeping: no provider replays it.
    assert.ok(!JSON.stringify(app.conversations.history(app.conversations.get(c.id), false)).includes('req-'))
  } finally {
    server.close()
    app.db.close()
  }
})

test('a vault receipt reaches history and live chat only as a wordless turn boundary', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  const admin = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const marks: any[] = []
  const off = bus.subscribe(e => { if (e.type === ('message.mark' as typeof e.type)) marks.push(e.message) })
  const list = async (query = '') => {
    const response = await fetch(`http://127.0.0.1:${port}/api/conversations/${c.id}/messages${query}`, { headers: { authorization: `Bearer ${admin}` } })
    assert.equal(response.status, 200)
    return await response.json() as any[]
  }
  try {
    app.conversations.add(c.id, { role: 'user', source: 'mac', content: 'Cambia el sitio de la ficha.' })
    app.conversations.add(c.id, { role: 'assistant', source: 'agent', content: 'La tarjeta aplicará la propuesta.' })
    const receipt = app.conversations.add(c.id, { role: 'user', source: 'vault-edit-receipt', hidden: true, content: 'PRIVATE synthetic receipt', reasoning: 'PRIVATE reasoning', context: 'PRIVATE context', meta: { directHuman: false, private: 'PRIVATE meta' } })
    app.conversations.add(c.id, { role: 'assistant', source: 'agent', content: 'El sitio quedó cambiado.' })
    assert.equal(marks.length, 1)
    assert.equal(marks[0].id, receipt.id)
    assert.equal(marks[0].source, 'vault-edit-receipt')
    assert.equal(marks[0].content, '')
    assert.equal(marks[0].reasoning, '')
    assert.equal(marks[0].hidden, true)
    assert.equal(marks[0].context, undefined)
    assert.equal(marks[0].meta, undefined)
    assert.equal(marks[0].decision, undefined, 'a display boundary adds no approval claim')
    const history = await list('?marks=1')
    assert.deepEqual(history.map(m => m.source), ['mac', 'agent', 'vault-edit-receipt', 'agent'])
    assert.deepEqual(history[2], marks[0], 'reload and live event expose the same scrubbed boundary')
    assert.equal(JSON.stringify(history).includes('PRIVATE'), false)
    assert.equal((await list()).length, 3, 'plain history still excludes the internal receipt')
    assert.equal(app.conversations.message(receipt.id)!.meta?.directHuman, false)
    app.conversations.add(c.id, { role: 'user', source: 'continue', hidden: true, content: 'PRIVATE length continuation' })
    assert.equal(marks.length, 1, 'length continuation does not create a display boundary')
  } finally {
    off()
    await new Promise<void>(resolve => server.close(() => resolve()))
    app.db.close()
  }
})

test('the answer is what was said after the last real step (the chat reads it the same way)', () => {
  // A reply cut by length, then continued: the parts join as they are, once.
  assert.equal(answerOf([{ text: 'Busco…', tools: ['web_search'] }, { text: 'La primera mitad, ', tools: [] }, { text: 'y la segunda.', tools: [], continued: true }]), 'La primera mitad, y la segunda.')
  // The answer written with a note-taking call, then «Listo.»: the answer, not a note.
  assert.equal(answerOf([{ text: 'Voy a mirar.', tools: ['task_list'] }, { text: 'Te lo apunto para el martes.', tools: ['memory_remember'] }, { text: 'Listo.', tools: [] }]), 'Te lo apunto para el martes.')
  // A last empty reply never blanks the answer.
  assert.equal(answerOf([{ text: 'Aquí tienes la tabla.', tools: ['show_table'] }, { text: '', tools: [] }]), 'Aquí tienes la tabla.')
  // Narration before a step is never part of the answer.
  assert.equal(answerOf([{ text: 'Voy a revisar tus tareas.', tools: ['task_list'] }, { text: 'Tienes dos.', tools: [] }]), 'Tienes dos.')
  // A short real answer stays as it is.
  assert.equal(answerOf([{ text: 'No hay vuelos.', tools: [] }]), 'No hay vuelos.')
})

test('the turn hands back that same answer (voice, notices, task results)', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  script = (req) => {
    const steps = req.messages.filter((m) => m.role === 'tool').length
    if (steps === 0) return { text: 'Voy a revisar tus tareas.', calls: [{ name: 'task_list', args: {} }] }
    if (steps === 1) return { text: 'Tienes dos tareas; te apunto la de mañana.', calls: [{ name: 'memory_remember', args: { content: 'Tiene dentista mañana' } }] }
    return { text: 'Listo.' }
  }
  let said: string | undefined
  app.runtime.enqueue(c.id, { kind: 'person', input: { text: '¿Qué tengo?', source: 'mac' }, opts: { depth: 0 }, done: (t) => (said = t) })
  await until(() => said !== undefined)
  assert.equal(said, 'Tienes dos tareas; te apunto la de mañana.')
  app.db.close()
})

test('C8: the Mac line rides in <contexto> only while Accessibility is known to be missing', async () => {
  const { app, agent } = setup()
  const c = app.conversations.create(agent.id)
  try {
    resetMacAccessNotices()
    app.runtime.send(c.id, { text: 'Hola', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length === 1)
    assert.ok(!requests[0]!.messages.some((m) => m.content.includes(MAC_NOTE)), 'nothing while it is not known to be missing')
    noteMacAccess(false)
    app.runtime.send(c.id, { text: 'Abre Notas', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length === 2)
    const context = requests[1]!.messages.filter((m) => m.role === 'user').at(-1)!.content
    assert.ok(context.includes(MAC_NOTE), 'one line in this turn’s <contexto>')
  } finally {
    resetMacAccessNotices()
    app.db.close()
  }
})
