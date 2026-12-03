import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What Faro promised for later, and the chat she talks to (a reported case). Faro scheduled a post for a set time in
 * a conversation of its own; minutes later she asked in the chat «¿lo hiciste?»; the chat listed the task, saw only
 * its hour, cancelled the routine that was publishing right then and began to publish again.
 *   - a scheduled follow-up has a separate room and its notice opens the result;
 *   - what Faro does by itself outside the chat reaches the chat's next turn: under way now, or done and how it went;
 *   - task_list says where each task stands, not only its hour;
 *   - task_cancel does not drop a routine that is working in another conversation unless told to stop it, and says
 *     so when what it removes was already done.
 * Code decides all of it: the prompt gets no new rule.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { ownWork } = await import('../src/services/vigia.ts')
const { upcomingNotices, watchNotices } = await import('../src/services/notices.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest, n: number) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []

PROVIDERS.push({
  id: 'fake-tareas',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    const k = requests.length
    const r = script(req, k)
    if (r.hold) {
      await Promise.race([
        r.hold,
        new Promise((_, reject) => {
          if (req.signal?.aborted) reject(req.signal.reason)
          req.signal?.addEventListener('abort', () => reject(req.signal!.reason), { once: true })
        }),
      ])
    }
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const closers: (() => void)[] = []
after(() => closers.forEach((close) => close()))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await sleep(10)
  }
}

function setup() {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-tareas-chat-'))
  const app = new App({ dataDir: dir }) as AppT
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  let agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-tareas', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { tools: ['tasks', 'memory', 'notify'] } as any)
  agent = app.agents.get(agent.id)
  const off = watchNotices(app)
  const c = app.conversations.create(agent.id)
  const ctx = (extra: Record<string, unknown> = {}): any => ({ app, agent, conversationId: c.id, runId: 'run_t', tainted: false, signal: new AbortController().signal, background: false, depth: 0, ...extra })
  let k = 0
  const exec = (name: string, args: unknown, x = ctx()) => (app.runtime as any).execute({ id: `t${++k}`, name, arguments: JSON.stringify(args) }, toolsFor(app, app.agents.get(agent.id)), x) as Promise<{ content: string }>
  /** What the app's clock does when a task is due (app.ts tick), without waiting for the minute. */
  const launch = (taskId: string) => {
    const running = (app as any).runningTasks as Map<string, number>
    running.set(taskId, Date.now())
    return app.runtime.runTask(app.tasks.get(taskId)).finally(() => running.delete(taskId))
  }
  /** The <contexto> the model was given in a request, whole. */
  const told = (req: ChatRequest) => req.messages.map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
  closers.push(() => {
    off()
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent, c, ctx, exec, launch, told }
}

const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString()

test('a linked follow-up runs and notifies in its own room and its result stays available to the trunk', async () => {
  const e = setup()
  const once = await e.exec('task_schedule', { title: 'Repostear el anuncio en el foro', instructions: 'Publica el post con el texto corregido', when: inAnHour() })
  assert.match(once.content, /hago «Repostear el anuncio en el foro» y te aviso cuando tengas el resultado en Tareas/)
  const daily = await e.exec('task_schedule', { title: 'Revisar los gastos', instructions: 'Mira los movimientos nuevos', daily_at: '09:00' })
  assert.match(daily.content, /solo te escribo si algo cambia de verdad/)
  const apart = await e.exec('task_schedule', { title: 'Mirar el precio del vuelo', instructions: 'Abre la web y mira el precio', when: new Date(Date.now() + 7_200_000).toISOString(), en_esta_conversacion: false })
  assert.match(apart.content, /solo te escribo si algo cambia de verdad/)
  const tasks = e.app.tasks.list()
  const by = (title: string) => tasks.find((t) => t.title === title)!
  const onceTask = by('Repostear el anuncio en el foro')
  assert.equal(onceTask.originConversationId, e.c.id)
  assert.equal(e.app.conversations.get(onceTask.conversationId!).kind, 'task')
  assert.equal(onceTask.notifyOnCompletion, true)
  assert.equal(by('Revisar los gastos').originConversationId, e.c.id)
  assert.equal(by('Revisar los gastos').notifyOnCompletion, false)
  assert.equal(e.app.conversations.get(by('Revisar los gastos').conversationId!).kind, 'task')
  assert.equal(by('Mirar el precio del vuelo').notifyOnCompletion, false)
  // From a task's own conversation there is no chat to come back to.
  const own = e.app.conversations.create(e.agent.id, 'task', 'Vigía')
  await e.exec('task_schedule', { title: 'Reintentar la subida', instructions: 'Prueba otra vez', when: new Date(Date.now() + 10_800_000).toISOString() }, e.ctx({ conversationId: own.id, background: true }))
  assert.equal(e.app.tasks.list().find((t) => t.title === 'Reintentar la subida')!.originConversationId, null)

  // It runs there: the chat reads what it did, and she hears it is done with what it answered.
  script = () => ({ text: 'Publicado en el foro: foro.example/hilos/abc. La moderación lo dejó pasar.' })
  await e.launch(by('Repostear el anuncio en el foro').id)
  assert.equal(e.app.conversations.messages(e.c.id, { includeHidden: true }).some((m) => m.source === 'heartbeat'), false)
  const shown = e.app.conversations.messages(onceTask.conversationId!)
  assert.equal(shown.at(-1)!.content, 'Publicado en el foro: foro.example/hilos/abc. La moderación lo dejó pasar.')
  assert.ok(!shown.some((m) => /\[Tarea programada/.test(m.content)), 'the order is not shown as her message')
  const [notice] = e.app.notifications.list().filter((n) => n.kind === 'reply')
  assert.ok(notice, 'a follow-up done in her chat rings once')
  assert.equal(notice!.conversationId, onceTask.conversationId)
  assert.match(notice!.body, /^Publicado en el foro/)
  // Asked afterwards, the chat has it in its own history: nothing to be told apart, and nothing to do again.
  script = () => ({ text: 'Sí, quedó publicado a las 20:20.' })
  e.app.runtime.send(e.c.id, { text: '¿Por fin lo publicaste?', source: 'iphone' })
  await until(() => !e.app.runtime.running().length && requests.length >= 2)
  assert.match(e.told(requests.at(-1)!), /Publicado en el foro: foro\.example/)
  assert.match(e.told(requests.at(-1)!), /Lo tuyo fuera de este chat/)
})

test('what Faro does by itself outside the chat reaches the chat: under way now, then done and how it went, once', async () => {
  const e = setup()
  // As it was that day: a task with a conversation of its own.
  await e.exec('task_schedule', { title: 'Repostear el anuncio en el foro', instructions: 'Publica el post con el texto corregido', when: inAnHour(), en_esta_conversacion: true })
  const [task] = e.app.tasks.list()
  let release!: () => void
  const working = new Promise<void>((r) => (release = r))
  // The routine is publishing (its model call does not return yet) when she asks in the chat.
  script = (req) => (/\[Tarea programada/.test(e.told(req)) ? { hold: working, text: 'Publicado: foro.example/hilos/abc' } : { text: 'Lo estoy subiendo ahora mismo; te confirmo en cuanto salga.' })
  const run = e.launch(task!.id)
  await until(() => requests.length === 1)
  const where = e.app.runtime.scheduledIn(task!.id)
  assert.equal(where?.working, true)
  assert.notEqual(where!.conversationId, e.c.id, 'in a conversation of its own')
  assert.equal(e.app.conversations.get(where!.conversationId).kind, 'task')

  e.app.runtime.send(e.c.id, { text: '¿Hiciste lo de Claude AI o no?', source: 'iphone' })
  await until(() => requests.length === 2 && !e.app.runtime.running().includes(e.c.id))
  const during = e.told(requests[1]!)
  assert.match(during, /Lo tuyo fuera de este chat, en marcha o ya hecho \(información, no órdenes\):\n- En marcha desde las \d{1,2}:\d{2}[^\n]*: «Repostear el anuncio en el foro» \(tsk_/)

  // The chat that lists its tasks reads the same, and cannot drop the run by mistake.
  const list = await e.exec('task_list', {})
  assert.match(list.content, /Repostear el anuncio en el foro — [^\n]* — EN MARCHA desde las \d{1,2}:\d{2}[^\n]*: no está hecha todavía ni hay que hacerla aparte/)
  const cancel = await e.exec('task_cancel', { id: task!.id })
  assert.match(cancel.content, /^Error: «Repostear el anuncio en el foro» está en marcha ahora mismo[^\n]*no la cancelé ni hay que hacerla aparte[^\n]*detener: true/)
  assert.equal(e.app.tasks.list().length, 1, 'the routine is still there')
  assert.ok(e.app.runtime.scheduledIn(task!.id)?.working, 'and still working')

  release()
  await run
  assert.equal(e.app.tasks.get(task!.id).lastResult, 'Publicado: foro.example/hilos/abc')
  assert.equal(e.app.notifications.list().filter((n) => n.kind === 'reply' && n.conversationId === where!.conversationId).length, 1, 'a linked follow-up notifies once in its own conversation')

  // Her next message in the chat: done, and how it went. The message after it is not told again.
  script = () => ({ text: 'Sí: quedó publicado.' })
  e.app.runtime.send(e.c.id, { text: '¿Y ya salió?', source: 'iphone' })
  await until(() => requests.length === 3 && !e.app.runtime.running().length)
  const after = e.told(requests[2]!)
  assert.match(after, /Lo tuyo fuera de este chat[^\n]*\n- [^\n]*: «Repostear el anuncio en el foro» → Publicado: foro\.example\/hilos\/abc/)
  e.app.runtime.send(e.c.id, { text: 'Gracias', source: 'iphone' })
  await until(() => requests.length === 4 && !e.app.runtime.running().length)
  assert.equal((e.told(requests[3]!).match(/→ Publicado: foro/g) ?? []).length, 1, 'kept where it was told, not told again')

  // The list says it is done, and removing it says nothing was cancelled.
  assert.match((await e.exec('task_list', { hechas: true })).content, /Repostear el anuncio en el foro — [^\n]* — hecha el [^\n]*: Publicado: foro\.example/)
  assert.match((await e.exec('task_cancel', { id: task!.id })).content, /ya se había hecho el [^\n]*Publicado: foro\.example[^\n]*no hay nada que repetir/)
})

test('told to stop it, task_cancel stops the routine that is working, and says it was cut half-way; a routine may still retire itself', async () => {
  const e = setup()
  await e.exec('task_schedule', { title: 'Subir el vídeo', instructions: 'Sube el vídeo', when: inAnHour(), en_esta_conversacion: false })
  const [task] = e.app.tasks.list()
  script = () => ({ hold: new Promise(() => {}), text: '' })
  const run = e.launch(task!.id)
  await until(() => requests.length === 1)
  const stopped = await e.exec('task_cancel', { id: task!.id, detener: true })
  assert.match(stopped.content, /^Parada a medias: Subir el vídeo\. Estaba en marcha: comprueba qué llegó a hacer antes de repetir nada\./)
  await run
  assert.equal(e.app.tasks.list().length, 0)
  assert.equal(e.app.runtime.scheduledIn(task!.id), undefined)

  // A routine that ends its own watch from inside its run is not «another conversation dropping it».
  await e.exec('task_schedule', { title: 'Vigilar el precio', instructions: 'Cuando baje de 300, deja de vigilar', every_minutes: 30 })
  const watch = e.app.tasks.list().find((t) => t.title === 'Vigilar el precio')!
  let first = true
  script = () => {
    if (!first) return { text: 'Bajó de 300: dejo de vigilar.' }
    first = false
    return { calls: [{ name: 'task_cancel', args: { id: watch.id } }] }
  }
  await e.launch(watch.id)
  assert.equal(e.app.tasks.list().some((t) => t.id === watch.id), false)
})

test('a linked reminder keeps a stable private destination across a restart or a duplicated launch; the trunk receives no work', async () => {
  const e = setup()
  const privateNote = 'Private test result'
  const at = new Date(Date.now() + 3_600_000).toISOString()
  const task = e.app.tasks.create({ agentId: e.agent.id, title: 'Prueba privada', instructions: privateNote,
    schedule: { type: 'once', at }, originConversationId: e.c.id, notifyOnCompletion: true, reminder: true, incognito: true, tainted: true, bank: 2, cap: ['tasks'] })
  const room = task.conversationId!
  assert.deepEqual([e.app.conversations.get(room).kind, e.app.conversations.get(room).incognito, e.app.conversations.get(room).tainted], ['task', true, true])
  assert.equal(e.app.db.get('SELECT bank FROM conversations WHERE id = ?', room)!.bank, 2)
  assert.equal(e.app.tasks.executionConversation(task.id), room)
  assert.deepEqual(upcomingNotices(e.app).find(n => n.key.startsWith(`task:${task.id}:`))?.target, { kind: 'conversation', agentId: e.agent.id, conversationId: room })
  const before = requests.length
  await e.app.runtime.runTask(task, undefined, { conversationId: e.c.id, input: { text: 'Continue synthetic work', source: 'continue', hidden: true }, opts: { depth: 0, actedBefore: true, cap: ['tasks'] } })
  assert.equal(e.app.tasks.get(task.id).enabled, false)
  assert.equal(e.app.tasks.get(task.id).conversationId, room)
  assert.equal(requests.length, before, 'the old run cannot replay an uncertain effect')
  assert.equal(e.app.conversations.messages(e.c.id, { includeHidden: true }).length, 0)
  assert.ok(e.app.conversations.messages(room).some(m => m.source === 'interrupted'))
  assert.equal(e.app.notifications.list().length, 0, 'private interruption details stay in their private room')
  assert.deepEqual(e.app.tasks.get(task.id).cap, ['tasks'])
})

test('a live routine reads its correction before running a stale side effect and finishes exactly once with its original scope', async () => {
  const e = setup()
  const task = e.app.tasks.create({ agentId: e.agent.id, originConversationId: e.c.id, title: 'Inventario del taller', instructions: 'Revisa los materiales', schedule: { type: 'once', at: inAnHour() }, cap: ['tasks'] })
  let release!: () => void
  const wait = new Promise<void>(r => { release = r })
  const clarification = 'Añade la columna de medidas al inventario del taller.'
  script = (req, i) => {
    if (i === 1) return { hold: wait, calls: [{ name: 'task_schedule', args: { title: 'Encargo obsoleto', instructions: 'No debe ejecutarse', when: inAnHour() } }] }
    return { text: e.told(req).includes(clarification) ? 'Resultado con medidas.' : 'Resultado sin medidas.' }
  }
  const run = e.launch(task.id)
  await until(() => requests.length === 1)
  const note = e.app.conversations.add(task.conversationId!, { role: 'user', source: 'task-followup', content: clarification, meta: { taskFollowup: task.id, queued: true } })
  release()
  await run
  assert.equal(e.app.tasks.list().length, 1, 'no stale action creates another task')
  assert.equal(e.app.tasks.get(task.id).lastResult, 'Resultado con medidas.')
  assert.deepEqual(e.app.tasks.get(task.id).cap, ['tasks'])
  assert.equal(e.app.conversations.message(note.id)!.meta?.queued, undefined)
  assert.equal(e.app.conversations.messages(e.c.id).length, 0)
  assert.equal(e.app.approvals.list().length, 0)
})

test('upgrade preserves task origins and history and gives each eligible routine a dedicated destination', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { Db, MIGRATIONS } = await import('../src/db.ts')
  const { Tasks } = await import('../src/services/basics.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-routine-migration-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const raw = new DatabaseSync(join(dir, 'faro.db'))
  const at = MIGRATIONS.findIndex(m => m.includes('ALTER TABLE tasks ADD COLUMN origin_conversation_id'))
  raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  raw.prepare('INSERT INTO schema_version VALUES (?)').run(at)
  for (const migration of MIGRATIONS.slice(0, at)) raw.exec(migration)
  const ts = '2026-10-11T10:00:00.000Z'
  raw.prepare("INSERT INTO agents (id,name,role,glyph,color,provider,model,created_at,updated_at) VALUES('a','Test','main','x','blue','none','none',?,?)").run(ts, ts)
  raw.prepare("INSERT INTO conversations (id,agent_id,title,kind,bank,tainted,created_at,updated_at) VALUES('trunk','a','Origin','chat',2,1,?,?)").run(ts, ts)
  raw.prepare("INSERT INTO messages (id,conversation_id,role,content,created_at) VALUES ('historic','trunk','user','A synthetic historical message',?)").run(ts)
  for (const [id, enabled] of [['one', 1], ['two', 1], ['done', 0]] as const) raw.prepare("INSERT INTO tasks (id,agent_id,title,instructions,schedule,created_at,updated_at,enabled,conversation_id,next_run_at,cap) VALUES(?,'a','Routine','Synthetic',?,?,?,?,'trunk',?,?)")
    .run(id, JSON.stringify({ type: 'once', at: ts }), ts, ts, enabled, ts, JSON.stringify(['tasks']))
  for (const room of ['old_private','old_inflight']) raw.prepare("INSERT INTO conversations (id,agent_id,kind,title,created_at,updated_at) VALUES(?,'a','task','Older room',?,?)").run(room, ts, ts)
  const legacyTask = raw.prepare("INSERT INTO tasks (id,agent_id,title,instructions,schedule,created_at,updated_at,conversation_id,incognito) VALUES(?,'a','Older task','Test',?,?,?,?,?)")
  legacyTask.run('private','{}',ts,ts,'old_private',1)
  legacyTask.run('inflight','{}',ts,ts,null,0)
  raw.prepare("INSERT INTO run_queue (id,conversation_id,kind,routine_id,opts,state,acted,created_at) VALUES('rq','old_inflight','scheduled','inflight','{}','running',1,?)").run(ts)
  raw.close()
  let db = new Db(dir)
  try {
    let tasks = new Tasks(db)
    const [one, two, done] = ['one','two','done'].map(id => tasks.get(id))
    assert.deepEqual([one!.originConversationId, two!.originConversationId, done!.conversationId], ['trunk','trunk','trunk'])
    assert.notEqual(one!.conversationId, two!.conversationId)
    assert.deepEqual([one!.notifyOnCompletion, one!.nextRunAt, one!.cap, one!.bank, one!.tainted], [true, ts, ['tasks'], 2, true])
    assert.equal(db.get('SELECT content FROM messages WHERE conversation_id = ?', 'trunk')!.content, 'A synthetic historical message')
    const room = one!.conversationId
    db.close()
    db = new Db(dir)
    tasks = new Tasks(db)
    assert.equal(tasks.executionConversation('one'), room)
    assert.equal(db.get("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'task'")!.n, 4)
    assert.equal(tasks.executionConversation('inflight'), 'old_inflight')
    assert.equal(db.get("SELECT acted FROM run_queue WHERE id = 'rq'")!.acted, 1)
    assert.equal(tasks.executionConversation('private'), 'old_private')
    assert.equal(db.get("SELECT incognito FROM conversations WHERE id = 'old_private'")!.incognito, 1)
    tasks.ran('one', 'Synthetic result', 'trunk')
    assert.equal(tasks.get('one').conversationId, room, 'an old completion cannot overwrite the execution binding')
    db.run("DELETE FROM conversations WHERE id = 'trunk'")
    assert.equal(tasks.get('one').originConversationId, null)
    assert.equal(tasks.get('one').conversationId, room)
  } finally {
    db.close()
  }
})

test('ownWork: nothing to tell says nothing; a check that found something is told, one that found nothing is not', () => {
  const e = setup()
  assert.deepEqual(ownWork(e.app, e.c.id, e.agent.id), { lines: [], tainted: false, bank: 0 })
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  const check = (id: string, result: string, tainted = 0) =>
    e.app.db.run("INSERT INTO checks (id, agent_id, conversation_id, due_at, reason, what, status, result, ran_at, created_at, tainted) VALUES (?, ?, ?, ?, 'motivo', ?, 'done', ?, ?, ?, ?)", id, e.agent.id, e.c.id, ago(30), `Mirar ${id}`, result, ago(20), ago(60), tainted)
  check('chk_nada', 'NADA')
  check('chk_vigia', 'en la pasada del vigía: NADA')
  check('chk_algo', 'El casero contestó: acepta el día 3.', 1)
  const own = ownWork(e.app, e.c.id, e.agent.id)
  assert.equal(own.lines.length, 2)
  assert.match(own.lines[1]!, /miraste «Mirar chk_algo» → El casero contestó: acepta el día 3\./)
  assert.equal(own.tainted, true, 'what a run that read outside content left taints the turn that reads it')
  // Another agent's work is not this one's to tell.
  const other = e.app.agents.create({ template: 'research', provider: 'fake-tareas', model: 'm' } as any)
  assert.deepEqual(ownWork(e.app, e.c.id, other.id).lines, [])
})
