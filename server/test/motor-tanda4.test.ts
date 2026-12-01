import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* Frente «motor», cuarta tanda: lo que un cierre o una pausa deja encendido, lo que se pierde al pausar, lo que se cuenta sin haberse hecho, lo que «borrar» deja en disco y la búsqueda de sesiones. */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; hold?: Promise<unknown> }
let script: (req: ChatRequest) => Reply | Promise<Reply> = () => ({ text: 'Vale' })
const requests: ChatRequest[] = []
let calls = 0

PROVIDERS.push({
  id: 'fake-mt4',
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(f: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!f() && Date.now() < end) await sleep(10)
  assert.ok(f(), 'until: timed out')
}
function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}

function setup() {
  requests.length = 0
  script = () => ({ text: 'Vale' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-mt4-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-mt4', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: any = {}) => app.agents.create({ template, provider: 'fake-mt4', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main' })
  const chat = app.conversations.create(faro.id)
  const cleanup = async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { app, faro, chat, mk, cleanup }
}


test('rutinas (A121): lo que se apaga mientras corre no se vuelve a encender al terminar su pasada', async () => {
  const { app, faro, chat, cleanup } = setup()
  const make = (title: string, schedule: any) => app.tasks.create({ agentId: faro.id, title, instructions: 'Algo', schedule, conversationId: chat.id })
  const forgotten = make('Una', { type: 'interval', minutes: 60 })
  const paused = make('Otra', { type: 'interval', minutes: 60 })
  const live = make('Viva', { type: 'interval', minutes: 60 })
  const once = make('Única', { type: 'once', at: new Date(Date.now() + 3_600_000).toISOString() })
  // Mientras corren: un olvido (scrubMemory) y la pausa del despertar apagan dos de ellas.
  app.db.run('UPDATE tasks SET enabled = 0, next_run_at = NULL WHERE id = ?', forgotten.id)
  app.tasks.update(paused.id, { enabled: false })
  for (const t of [forgotten, paused, live, once]) app.tasks.ran(t.id, 'hecho', chat.id)
  for (const t of [forgotten, paused]) {
    const row = app.tasks.get(t.id)
    assert.equal(row.enabled, false, `${t.title} sigue apagada`)
    assert.equal(row.nextRunAt, null)
    assert.equal(row.lastResult, 'hecho', 'la pasada sí queda anotada')
  }
  const row = app.tasks.get(live.id)
  assert.equal(row.enabled, true)
  assert.ok(row.nextRunAt && Date.parse(row.nextRunAt) > Date.now(), 'la que sigue encendida avanza a la siguiente')
  assert.equal(app.tasks.get(once.id).enabled, false, 'la de una sola vez se apaga')
  await cleanup()
})

test('pausa (A183): los resultados agrupados en un turno en cola van todos al buzón si Faro se pausa antes de que corra', async () => {
  const { app, faro, chat, cleanup } = setup()
  const h = gate()
  script = async () => ({ text: 'Vale', hold: h.p })
  app.runtime.send(chat.id, { text: 'Algo largo', source: 'mac' })
  await until(() => requests.length >= 1)
  assert.equal(app.runtime.resume(chat.id, '[RESPUESTA-A: sí]', 'ask', false), true)
  assert.equal(app.runtime.resume(chat.id, '[RESPUESTA-B: no, cancélalo]', 'ask', true), true)
  // «Pausar Faro» (http.ts /api/pause).
  app.db.setSetting('paused', true)
  for (const c of app.runtime.running()) app.runtime.stop(c)
  h.open()
  await until(() => app.runtime.running().length === 0)
  const bodies = app.db.all<{ body: string; tainted: number }>('SELECT body, tainted FROM agent_messages WHERE to_agent_id = ?', faro.id)
  const said = bodies.map((m) => m.body).join('\n')
  assert.match(said, /RESPUESTA-A/)
  assert.match(said, /RESPUESTA-B: no, cancélalo/, 'lo segundo que ella contestó no se pierde')
  assert.ok(bodies.some((m) => m.tainted), 'ni que ese turno llevaba algo suyo')
  await cleanup()
})

test('Hoy (A184): una llamada de conector rechazada antes de enviarse no se cuenta como hecha', async () => {
  const { app, faro, chat, cleanup } = setup()
  app.db.setSetting('autonomy', 'auto')
  app.policy.addRule({ agentId: null, category: '*', tool: '*', conditions: {}, effect: 'allow', note: '' })
  let result: any = { content: 'No pude completar este paso: no se envió nada.', outcome: 'blocked', effect: 'none', next: 'fix_request' }
  const tool = {
    name: 'mcp__fixture__probe',
    group: 'mcp',
    parameters: { type: 'object', properties: {} },
    describe: () => ({ tool: 'mcp__fixture__probe', category: 'mcp', tier: 2, title: 'Usar «probe» en Fixture', details: {} }),
    run: async () => result,
  }
  const ctx: any = { app, agent: faro, conversationId: chat.id, runId: 'mt4', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  const acts = () => app.db.all<{ title: string }>("SELECT title FROM activity WHERE kind = 'action'").length
  await (app.runtime as any).execute({ id: 'c1', name: tool.name, arguments: '{}' }, [tool], ctx)
  assert.equal(acts(), 0, 'rechazada antes de enviar: nada que contar como hecho')
  // Lo que sí salió se sigue anotando.
  result = { content: 'Hecho' }
  await (app.runtime as any).execute({ id: 'c2', name: tool.name, arguments: '{}' }, [tool], ctx)
  assert.equal(acts(), 1)
  await cleanup()
})

test('Borrar todo (A162): las tarjetas de enlace guardadas se borran, y una descarga a medias no las deja otra vez', async () => {
  const { app, cleanup } = setup()
  const { eraseData } = await import('../src/gate/privacy.ts')
  const { LinkPreviews } = await import('../src/services/link-preview.ts')
  const dir = join(app.options.dataDir, 'previews')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'a'.repeat(40) + '.json'), JSON.stringify({ v: 1, at: Date.now(), ok: true, final: 'https://clinica.example/deudas', title: 'Clínica', image: false }))
  eraseData(app.db, app.options.dataDir)
  assert.deepEqual(existsSync(dir) ? readdirSyncSafe(dir) : [], [], 'eraseData vacía previews/')

  // Una descarga que empezó antes de borrar y termina después no deja nada.
  let release!: () => void
  const slow = new Promise<void>((r) => (release = r))
  const html = Buffer.from('<title>Clínica de deudas</title>')
  const previews = new LinkPreviews(dir, { fetch: async (url: string) => (await slow, { res: new Response(null, { status: 200, headers: { 'content-type': 'text/html' } }), bytes: html, url }) } as any)
  const pending = previews.page('https://clinica.example/deudas')
  previews.erase()
  release()
  assert.equal((await pending).title, 'Clínica de deudas', 'quien la pidió la recibe')
  assert.deepEqual(existsSync(dir) ? readdirSyncSafe(dir) : [], [], 'pero no se guarda')
  await cleanup()
})
const readdirSyncSafe = (d: string) => readdirSync(d)

test('Borrar o olvidar (A163): el texto no queda en faro.db ni en el registro WAL', async () => {
  const { app, faro, cleanup } = setup()
  const marker = 'MARCA-TIROIDES-' + 'x'.repeat(40)
  const m = app.memory.remember({ content: `Toma levotiroxina ${marker}`, source: 'user' })
  const chat2 = app.conversations.create(faro.id)
  app.conversations.add(chat2.id, { role: 'user', content: `Mi hipotiroidismo ${marker}`, source: 'mac' })
  // Ya en faro.db (un punto de control antiguo), y luego se olvida.
  app.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const file = join(app.options.dataDir, 'faro.db')
  assert.ok(readFileSync(file).includes(marker), 'prueba: el texto estaba en el archivo')
  app.memory.forget(m.id)
  app.conversations.delete(chat2.id)
  const on = (suffix: string) => (existsSync(file + suffix) ? readFileSync(file + suffix) : Buffer.alloc(0))
  assert.equal(on('').includes(marker), false, 'faro.db')
  assert.equal(on('-wal').includes(marker), false, 'faro.db-wal')
  await cleanup()
})

test('copias (A164): sin sitio para copiar no empieza (ni llena el disco), lo dice una vez y copia cuando vuelve a haber', async () => {
  const { app, cleanup } = setup()
  const dir = join(app.options.dataDir, 'backups')
  let free: number | undefined = 1_000
  app.backups.freeSpace = () => free
  assert.equal(await app.backups.backup(), undefined)
  assert.equal(await app.backups.backup(), undefined)
  assert.equal(existsSync(dir) ? readdirSyncSafe(dir).length : 0, 0, 'ni siquiera un temporal')
  free = 10 * 1e9
  assert.ok(await app.backups.backup(), 'con sitio, copia')
  // Con un chat de incógnito dentro de la base, la copia lo deja fuera (aquí sí hace falta sitio para el VACUUM).
  const inc = app.conversations.create(app.agents.main()!.id)
  app.conversations.update(inc.id, { incognito: true })
  app.conversations.add(inc.id, { role: 'user', content: 'Texto de incógnito', source: 'mac' })
  const copy = await app.backups.backup('otra')
  assert.ok(copy)
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(copy!, { readOnly: true })
  assert.equal(Number((raw.prepare('SELECT COUNT(*) AS n FROM conversations WHERE incognito = 1').get() as any).n), 0)
  assert.equal(readFileSync(copy!).includes('Texto de incógnito'), false)
  raw.close()
  await cleanup()
})

test('búsqueda de sesiones (A165): lee por tandas y cede el turno entre ellas; da lo mismo que la síncrona', async () => {
  const { app, faro, cleanup } = setup()
  const make = (n: number, text: string) => {
    const c = app.conversations.create(faro.id)
    app.conversations.add(c.id, { role: 'user', content: text, source: 'mac' })
    return c
  }
  for (let i = 0; i < 70; i++) make(i, `Charla número ${i} sobre jardinería`)
  const wanted = make(0, 'Quiero hablar de José Núñez y la reunión')
  const sync = app.conversations.search(faro.id, 'jose nunez')
  assert.deepEqual(sync.map((c) => c.id), [wanted.id])
  // Mientras la búsqueda recorre las 71 sesiones, el servidor sigue atendiendo lo demás.
  let ticks = 0
  let going = true
  const spin = () => {
    ticks++
    if (going) setImmediate(spin)
  }
  setImmediate(spin)
  const found = await app.conversations.searchAsync(faro.id, 'jose nunez')
  going = false
  assert.deepEqual(found.map((c) => c.id), [wanted.id])
  assert.match(found[0]!.match, /José Núñez/)
  assert.ok(ticks >= 1, 'cedió el turno entre tandas')
  // Con muchas coincidencias, para al llegar al límite.
  assert.equal((await app.conversations.searchAsync(faro.id, 'jardineria', 30)).length, 30)
  await cleanup()
})
