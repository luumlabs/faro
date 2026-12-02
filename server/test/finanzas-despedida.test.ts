import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The farewell to Finanzas (services/finance-farewell.ts), with her word to delete what it kept of her money: her bank
 * connections and their secrets, the sealed snapshot of her accounts and movements, the review that asked her to sort
 * them, Faro's own Actual Budget (its container, its sandboxed server, its folders) and the finance tools' answers.
 * A quick part at start, before the queues recover, and the rest once Faro is up; each step once. An Actual server of
 * her own is never contacted; folders go only inside the data folder; a container goes only through the engine Faro
 * installed it into and only when it keeps this install's data; one whose engine is closed stays owed and goes at a
 * later start without the rest being done again; nothing the review would run survives the restart, and her own work
 * runs on, only without the finance group in its tools; no conversation, question or summary is deleted, and only rows
 * that are provably Finanzas' become notes; one calm notice, which says the conversations stay. Everything here is
 * invented: the banks' names are the providers' own, every account, amount and address is made up, every folder is a
 * temporary one, and no real engine, process or secret store is touched.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { financeFarewell, financeFarewellLater, FAREWELL, FINANCE_SECRETS, FINANCE_ANSWER_GONE, FINANCE_REVIEW_GONE } = await import('../src/services/finance-farewell.ts')
const { health } = await import('../src/services/health.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
import type { SecretStore } from '../src/secrets.ts'
import type { Exec, ExecResult, FarewellDeps, FarewellState } from '../src/services/finance-farewell.ts'

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `faro-despedida-${name}-`))
  dirs.push(d)
  return d
}

/** A secret store in memory: what it holds, what was deleted, and a switch to make it fail. */
class Secrets implements SecretStore {
  held = new Map<string, string>()
  deleted: string[] = []
  failing = false
  async get(name: string) {
    return this.held.get(name)
  }
  async set(name: string, value: string) {
    this.held.set(name, value)
  }
  async delete(name: string) {
    if (this.failing) throw new Error('el almacén no responde')
    this.deleted.push(name)
    this.held.delete(name)
  }
}

const IMAGE = 'docker.io/actualbudget/actual-server@sha256:06cf186569cf58d93e12659ff1a517b65b5b0ebee7050a3991d4bd8a1d398da6'
/** Her own Actual, on a server of hers (invented): never contacted, only forgotten. */
const HER_SERVER = 'https://actual.servidor-de-ella.example'
/** The Node Faro ran its sandboxed Actual with (a path with a space, as Faro's own can be). */
const NODE = '/Applications/Faro Prueba.app/Contents/Resources/node/bin/node'
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' })

/** A container engine and the process table, as fakes: what was run (and with which DOCKER_HOST), and how they answer. */
function machine(dataDir: string, docker: string, apple: string) {
  const entry = join(dataDir, 'actual-server', 'app', 'node_modules', '@actual-app', 'sync-server', 'build', 'app.js')
  const state = {
    open: true,
    container: true,
    mounts: [join(dataDir, 'actual-server', 'data')],
    /** What Apple's `container inspect` answers (its JSON writes «/» as «\/»). */
    appleInspect: ok(`[{"configuration":{"id":"faro-actual","labels":{"app.faro.managed":"actual"},"mounts":[{"source":"${join(dataDir, 'actual-server', 'data').replace(/\//g, '\\/')}","destination":"\\/data"}],"image":{"reference":"${IMAGE}"}}}]`),
    processes: new Map<number, { comm: string; command: string }>([
      [4242, { comm: NODE, command: `${NODE} ${entry}` }],
      [777, { comm: '/usr/bin/otro-programa', command: '/usr/bin/otro-programa --algo' }],
      [778, { comm: '/usr/bin/less', command: `/usr/bin/less ${entry}` }],
      [779, { comm: NODE, command: `${NODE} --inspect ${entry}` }],
    ]),
  }
  const calls: { file: string; args: string[]; host?: string }[] = []
  const signals: [number, NodeJS.Signals | 0][] = []
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, host: opts.env?.DOCKER_HOST })
    if (file === '/bin/ps' && args[0] === '-axo') return ok([...state.processes].map(([pid, p]) => `  ${pid} ${p.command}`).join('\n'))
    if (file === '/bin/ps') {
      const p = state.processes.get(Number(args.at(-1)))
      return p ? ok(`${args[1] === 'comm=' ? p.comm : p.command}\n`) : { code: 1, stdout: '', stderr: '' }
    }
    if (file === docker) {
      if (args[0] === 'context') return ok('unix:///Users/nadie/.lima/vm/docker.sock\n')
      if (args[0] === 'info') return state.open ? ok('OrbStack\n') : { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
      if (args[0] === 'container') return state.container ? ok(`actual|${IMAGE}|${state.mounts.join('\t')}\t\n`) : { code: 1, stdout: '', stderr: 'Error: No such container: faro-actual' }
      if (args[0] === 'rm') return (state.container = false), ok()
      if (args[0] === 'image') return ok()
    }
    if (file === apple) {
      if (args[0] === 'system') return state.open ? ok('apiserver is running\n') : { code: 1, stdout: '', stderr: 'apiserver is not running' }
      if (args[0] === 'inspect') return state.container ? state.appleInspect : { code: 1, stdout: '', stderr: 'Error: container not found: faro-actual' }
      if (args[0] === 'delete') return (state.container = false), ok()
      if (args[0] === 'image') return ok()
    }
    return { code: 127, stdout: '', stderr: 'no existe' }
  }
  const kill: NonNullable<FarewellDeps['kill']> = (pid, signal) => {
    signals.push([pid, signal])
    if (!state.processes.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    if (signal === 'SIGTERM' || signal === 'SIGKILL') state.processes.delete(pid)
  }
  return { state, calls, signals, exec, kill }
}

const ts = () => new Date().toISOString()
const later = () => new Date(Date.now() + 86_400_000).toISOString()

type Shape = 'pure' | 'mixed'

/**
 * An install that used Finanzas: two banks connected (unless `banks: false`), Faro's Actual in OrbStack (or another
 * Docker engine by its name, Apple's containers, or the sandbox; none with `actual: false`), an Actual server of hers it
 * used before (or uses, without Faro's; none with `own: false`), the review's chat (`chat`: only the review's, or one
 * she used too, with a message she wrote during a pass, a card of hers, a step her yes ran, her answer to the review and
 * a summary), the finance tools' answers in her chat, the group switched off, a queued pass, a rule and a card, the
 * review's questions and cards of hers.
 */
async function install(opts: { banks?: boolean; actual?: boolean; own?: boolean; runtime?: 'docker' | 'apple' | 'sandbox'; engine?: string; chat?: Shape } = {}) {
  const banks = opts.banks ?? true
  const actual = opts.actual ?? true
  const own = opts.own ?? true
  const runtime = opts.runtime ?? 'docker'
  const dir = tmp('datos')
  const home = tmp('casa')
  mkdirSync(join(home, '.orbstack', 'run'), { recursive: true })
  writeFileSync(join(home, '.orbstack', 'run', 'docker.sock'), '')
  const bin = tmp('bin')
  const docker = join(bin, 'docker')
  const apple = join(bin, 'container')
  writeFileSync(docker, '')
  writeFileSync(apple, '')
  const secrets = new Secrets()
  const app = new App({ dataDir: dir, realMac: false, secrets })
  app.db.setSetting('ui.language', 'es')
  setLanguage('es')
  const main = app.agents.create({ template: 'main', role: 'main', name: 'Faro', provider: 'ollama', model: 'm' })
  app.db.run(`UPDATE agents SET tools = json_insert(tools, '$[#]', 'finance') WHERE id = ?`, main.id)
  // A routine of hers allowed the finance tools among others.
  const mondays = app.tasks.create({ agentId: main.id, title: 'Resumen inventado de los lunes', instructions: 'Trabajo inventado', schedule: { type: 'interval', minutes: 60 } })
  app.db.run(`UPDATE tasks SET cap = '["finance","web"]' WHERE id = ?`, mondays.id)
  for (const name of FINANCE_SECRETS) await secrets.set(name, `secreto-inventado-${name}`)
  await secrets.set('vault:v_1', 'una-clave-del-cofre-inventada')
  // Settings Finanzas kept.
  if (banks) {
    const connection = (provider: string) => ({ provider, connectedAt: '2026-11-01T10:00:00.000Z', syncedAt: null, attemptedAt: null, error: null, warnings: [] })
    app.db.setSetting('banking.config', { connections: [connection('simplefin'), connection('gocardless')], syncHours: 12 })
    app.db.setSetting('banking.sealed', 'c29icmUtc2VsbGFkby1pbnZlbnRhZG8=')
    app.db.setSetting('banking.audit', [{ at: ts(), agentId: main.id, action: 'read:transactions' }])
    app.db.setSetting('banking.grants', { [main.id]: 'transactions' })
  }
  // Finanzas read Faro's Actual (or hers, without Faro's); hers is kept to go back to.
  if (actual || own) app.db.setSetting('finance.actual', { serverURL: actual ? 'http://127.0.0.1:5006' : HER_SERVER, syncId: 'sync-inventado' })
  if (own) app.db.setSetting('actual.previous', { serverURL: HER_SERVER, syncId: 'sync-de-ella' })
  app.db.setSetting('finance.seen', { syncId: 'sync-inventado', budget: 'Mi presupuesto', accounts: 3, at: ts() })
  if (actual) {
    const engine = runtime === 'docker' ? { kind: 'docker', bin: docker, name: opts.engine ?? 'OrbStack' } : runtime === 'apple' ? { kind: 'apple', bin: apple, name: 'contenedores de Apple' } : null
    app.db.setSetting('actual.install', { runtime, engine, port: 5006, installed: true, job: false, version: '26.11.0', installedAt: '2026-11-02T09:00:00.000Z' })
    // Faro's Actual on disk.
    mkdirSync(join(dir, 'actual-server', 'data'), { recursive: true })
    writeFileSync(join(dir, 'actual-server', 'data', 'presupuesto.sqlite'), 'movimientos inventados')
    writeFileSync(join(dir, 'actual-server', 'server.pid'), '4242')
  }
  if (actual || own) {
    // The local copy of the budget Finanzas read.
    mkdirSync(join(dir, 'actual', 'presupuesto'), { recursive: true })
    writeFileSync(join(dir, 'actual', 'presupuesto', 'db.sqlite'), 'copia inventada')
  }
  app.db.setSetting('actual.migrated', { previous: true })
  app.db.setSetting('capabilities.disabled', ['finance', 'shell'])

  // Her own chat: what a finance tool answered, what the agent passed it, and a step of another tool.
  const chat = app.conversations.create(main.id)
  app.conversations.add(chat.id, { role: 'user', content: '¿Cuánto gasté en la panadería inventada?', source: 'mac' })
  app.conversations.add(chat.id, {
    role: 'assistant',
    content: '',
    toolCalls: [
      { id: 'c1', name: 'finance_transactions', arguments: '{"cuenta":"Cuenta Inventada"}' },
      { id: 'c2', name: 'web_search', arguments: '{"q":"horario panadería inventada"}' },
    ],
  })
  const money = app.conversations.add(chat.id, { role: 'tool', content: '[{"payee":"Panadería Inventada","amount":-4.35,"account":"Cuenta Inventada"}]', toolCallId: 'c1', toolName: 'finance_transactions' })
  const web = app.conversations.add(chat.id, { role: 'tool', content: 'Abre de 8 a 14.', toolCallId: 'c2', toolName: 'web_search' })
  const screen = app.conversations.add(chat.id, { role: 'tool', content: 'Saldo: 1.234,56 €', toolCallId: 'c3', toolName: 'actual_screen' })

  // The review's chat: two passes, each its input, what it called, what that answered and what it said.
  const shape = opts.chat ?? 'pure'
  const review = app.conversations.create(main.id, 'chat', 'Revisión de Finanzas')
  app.db.setSetting('banking.review.conversation', review.id)
  const question = '¿Qué es el cargo de 23,50 € en Comercio Inventado?'
  const add = (m: Parameters<typeof app.conversations.add>[1]) => app.conversations.add(review.id, m)
  const opener = add({ role: 'user', content: '[Revisión de Finanzas: clasifica los movimientos pendientes]', context: '<contexto>Pendientes inventados: Comercio Inventado</contexto>', source: 'finance-review', hidden: true })
  add({ role: 'assistant', content: '', toolCalls: [{ id: 'rv1', name: 'finance_review_candidates', arguments: '{"cursor":"Comercio Inventado"}' }] })
  // A message she wrote while the pass worked, taken in by its turn.
  if (shape === 'mixed') add({ role: 'user', content: 'Oye, ¿qué tiempo hace mañana?', source: 'mac', meta: { turnOf: opener.seq } })
  add({ role: 'tool', content: '[{"payee":"Comercio Inventado","amount":-23.5}]', toolCallId: 'rv1', toolName: 'finance_review_candidates' })
  // The runtime's own nudge near the step ceiling, as it wrote one in every long pass.
  add({ role: 'user', content: '(Te quedan dos pasos en esta revisión financiera.)', source: 'continue', hidden: true, meta: { turnOf: opener.seq } })
  add({ role: 'assistant', content: shape === 'mixed' ? 'Mañana sale el sol. Y Comercio Inventado (23,50 €) es Comida.' : 'Clasifiqué 12 movimientos de la Cuenta Inventada.' })
  if (shape === 'mixed') {
    // A turn of hers there: a card of hers asked from that chat, her answer, the step it ran.
    add({ role: 'user', content: '¿Me reservas el tren inventado del viernes?', source: 'mac' })
    add({ role: 'assistant', content: 'Te lo pregunto en una tarjeta.' })
    app.db.insert('asks', { id: 'ask_tren', agent_id: main.id, conversation_id: review.id, origin_conversation_id: review.id, thread: 'tren-inventado', question: '¿Reservo el tren de las 9?', options: '[]', status: 'answered', expires_at: later(), created_at: ts(), updated_at: ts() })
    add({ role: 'user', content: '[Respuesta a tu pregunta «¿Reservo el tren de las 9?»]\n[Tu persona eligió: «Sí»] Resérvalo.', source: 'ask', hidden: true })
    add({ role: 'assistant', content: '', toolCalls: [{ id: 'b1', name: 'browser_click', arguments: '{"ref":"pagar"}' }] })
    add({ role: 'tool', content: 'Reserva confirmada: localizador INVENTADO', toolCallId: 'b1', toolName: 'browser_click' })
    add({ role: 'assistant', content: 'Reservado: localizador INVENTADO.' })
    // A mail she asked for, waiting for her yes.
    add({ role: 'user', content: 'Envía el correo inventado a Ana', source: 'mac' })
    add({ role: 'assistant', content: '', toolCalls: [{ id: 'm1', name: 'mail_send', arguments: '{"to":"ana@ejemplo.invalid"}' }] })
    add({ role: 'tool', content: 'Le pedí permiso a tu persona para enviarlo.', toolCallId: 'm1', toolName: 'mail_send' })
    add({ role: 'assistant', content: 'Te pedí permiso para enviarlo.' })
  }
  add({ role: 'user', content: '[Revisión de Finanzas: otra pasada]', source: 'finance-review', hidden: true })
  add({ role: 'assistant', content: 'Clasifiqué 3 movimientos.' })
  if (shape === 'mixed') {
    // Her yes: the step runs in a turn of its own, after the pass.
    add({ role: 'user', content: 'Sigue con la tarea desde aquí.', source: 'approval', hidden: true })
    add({ role: 'assistant', content: '', toolCalls: [{ id: 'm2', name: 'mail_send', arguments: '{"to":"ana@ejemplo.invalid"}' }] })
    add({ role: 'tool', content: 'Enviado a ana@ejemplo.invalid', toolCallId: 'm2', toolName: 'mail_send' })
    add({ role: 'assistant', content: 'Listo: le envié el correo a Ana.' })
    // Her answer to the review's question.
    add({ role: 'user', content: `[Respuesta a tu pregunta «${question}»]\n[Tu persona eligió: «Comida»] Confirma la categoría.`, source: 'ask', hidden: true })
    add({ role: 'assistant', content: 'Guardé la categoría.' })
    // A card of hers still waiting there, and the summary of what came before.
    app.db.insert('approvals', { id: 'apr_suyo', agent_id: main.id, conversation_id: review.id, tool: 'web_fetch', category: 'web', tier: 1, title: 'Abrir una página inventada', details: '{}', action: '{}', action_hash: 'h2', status: 'pending', expires_at: later(), created_at: ts() })
    app.db.run('UPDATE conversations SET summary = ?, summary_until = ? WHERE id = ?', 'Resumen inventado de lo hablado.', opener.seq + 5, review.id)
  }
  // Its questions (asked as the review asked: in the background, the thread made of its own id): one she answered, one
  // still open with its notice; a card of a routine put in that chat; and two cards of hers whose subject the model wrote
  // as «Finance review…» (so their thread reads like the review's): one asked in her own chat, one in a turn of hers in
  // the review's chat.
  app.db.insert('asks', { id: 'ask_fin', agent_id: main.id, conversation_id: review.id, origin_conversation_id: review.id, origin: 'background', thread: 'finance-review-frev-1', question, options: '[{"id":"o1","label":"Comida"}]', status: 'answered', expires_at: later(), created_at: ts(), updated_at: ts() })
  app.db.insert('notifications', { id: 'ntf_fin', agent_id: main.id, title: '¿Qué es el cargo de 7,10 € en Otro Comercio Inventado?', body: 'Dos movimientos', thread: 'finance-review-frev-2', created_at: ts() })
  app.db.insert('asks', { id: 'ask_fin2', agent_id: main.id, conversation_id: review.id, origin_conversation_id: review.id, origin: 'background', thread: 'finance-review-frev-2', question: '¿Qué es el cargo de 7,10 € en Otro Comercio Inventado?', options: '[]', status: 'open', notification_id: 'ntf_fin', expires_at: later(), created_at: ts(), updated_at: ts() })
  const routine = app.conversations.create(main.id)
  app.db.insert('asks', { id: 'ask_viaje', agent_id: main.id, conversation_id: review.id, origin_conversation_id: routine.id, origin: 'task', thread: 'viaje-a-ninguna-parte', question: '¿Reservo el tren inventado?', options: '[]', status: 'open', expires_at: later(), created_at: ts(), updated_at: ts() })
  app.db.insert('notifications', { id: 'ntf_suya', agent_id: main.id, title: '¿Sigo con el gimnasio inventado?', body: 'Dos opciones', thread: 'finance-review-suscripciones', created_at: ts() })
  app.db.insert('asks', { id: 'ask_suya', agent_id: main.id, conversation_id: chat.id, origin_conversation_id: chat.id, origin: 'chat', thread: 'finance-review-suscripciones', question: '¿Sigo con el gimnasio inventado?', options: '[]', status: 'open', notification_id: 'ntf_suya', expires_at: later(), created_at: ts(), updated_at: ts() })
  app.db.insert('notifications', { id: 'ntf_suya_alli', agent_id: main.id, title: '¿Gimnasio o piscina?', body: 'Dos opciones', thread: 'finance-review-gimnasio-o-piscina', created_at: ts() })
  app.db.insert('asks', { id: 'ask_suya_alli', agent_id: main.id, conversation_id: review.id, origin_conversation_id: review.id, origin: 'chat', thread: 'finance-review-gimnasio-o-piscina', question: '¿Gimnasio o piscina?', options: '[]', status: 'open', notification_id: 'ntf_suya_alli', expires_at: later(), created_at: ts(), updated_at: ts() })
  // The review's next pass, waiting its turn.
  app.db.insert('run_queue', { id: 'q_rev', conversation_id: review.id, kind: 'scheduled', input: JSON.stringify({ text: '[Revisión]', source: 'finance-review', hidden: true }), opts: JSON.stringify({ depth: 0, pass: true, alone: 'finance' }), created_at: ts() })
  // A rule and a card of the finance group, and its part of the health board.
  app.db.insert('rules', { id: 'rul_fin', agent_id: null, category: 'finance', tool: '*', conditions: '{}', effect: 'allow', note: '', created_at: ts() })
  app.db.insert('approvals', { id: 'apr_fin', agent_id: main.id, conversation_id: chat.id, tool: 'finance_categorize', category: 'finance', tier: 1, title: 'Categorizar un movimiento inventado', details: '{}', action: '{}', action_hash: 'h', status: 'pending', expires_at: later(), created_at: ts() })
  health(app.db).ok('banking', { key: 'health.partPush' })
  const m = machine(dir, docker, apple)
  const deps: FarewellDeps = { exec: m.exec, kill: m.kill, home, budgetMs: 10_000 }
  return { app, dir, home, docker, apple, secrets, main, review, routine, chat, money, web, screen, deps, ...m }
}

type Install = Awaited<ReturnType<typeof install>>

/** Both parts, as a start and the moment after it. */
async function both(f: Install) {
  const first = await financeFarewell(f.app, f.deps)
  const second = await financeFarewellLater(f.app, f.deps)
  return { first, second }
}

const settingKeys = (app: InstanceType<typeof App>) => app.db.all<{ key: string }>('SELECT key FROM settings ORDER BY key').map((r) => r.key)
const finance = (app: InstanceType<typeof App>) => settingKeys(app).filter((k) => /^(banking|finance|actual)\./.test(k))
const notices = (app: InstanceType<typeof App>) => app.db.all<{ title: string; body: string; urgency: string }>("SELECT title, body, urgency FROM notifications WHERE title = 'Quité Finanzas'")
const flag = (app: InstanceType<typeof App>) => app.db.setting<FarewellState>(FAREWELL, {})
type Row = { id: string; seq: number; role: string; source: string; hidden: number; content: string; context: string; tool_calls: string | null; tool_call_id: string | null; tool_name: string | null; meta: string | null }
/** A query's rows as plain objects (node:sqlite gives them no prototype), to compare with the ones a test writes. */
const plain = <T extends object>(row: T | undefined) => (row ? { ...row } : row)
const rowsOf = (app: InstanceType<typeof App>, conversationId: string) =>
  app.db.all<Row>('SELECT id, seq, role, source, hidden, content, context, tool_calls, tool_call_id, tool_name, meta FROM messages WHERE conversation_id = ? ORDER BY seq', conversationId).map((r) => ({ ...r }))

test('everything Finanzas kept goes, and her own Actual server is never contacted', async () => {
  const f = await install()
  const contacted: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown) => (contacted.push(String(url)), new Response('{}'))) as typeof fetch
  let result
  try {
    result = await both(f)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(result.first.owed, ['sandbox', 'container', 'folders', 'review', 'messages', 'notice'], 'at start only the quick part')
  assert.deepEqual(result.second, { done: true, owed: [], told: true })
  // Secrets: every one of Finanzas', and nothing else.
  for (const name of FINANCE_SECRETS) assert.equal(f.secrets.held.has(name), false, name)
  assert.equal(f.secrets.held.get('vault:v_1'), 'una-clave-del-cofre-inventada')
  // Settings, the switch, the group, the queued pass, the rule, the card, the health part.
  assert.deepEqual(finance(f.app), [])
  assert.deepEqual(f.app.db.setting('capabilities.disabled', []), ['shell'])
  assert.equal(f.app.agents.get(f.main.id).tools.includes('finance' as any), false)
  // Her routine keeps its other tools.
  assert.deepEqual(f.app.db.all<{ cap: string }>("SELECT cap FROM tasks WHERE title = 'Resumen inventado de los lunes'").map((r) => JSON.parse(r.cap)), [['web']])
  assert.equal(f.app.db.get("SELECT 1 FROM run_queue WHERE id = 'q_rev'"), undefined)
  assert.equal(f.app.db.get("SELECT 1 FROM rules WHERE category = 'finance'"), undefined)
  assert.equal(f.app.db.get("SELECT 1 FROM approvals WHERE category = 'finance'"), undefined)
  assert.equal(health(f.app.db).state('banking'), undefined)
  // The tools' answers become a note (each step still answers its call); another tool's answer is as it was.
  assert.equal(f.app.conversations.message(f.money.id)!.content, FINANCE_ANSWER_GONE)
  assert.equal(f.app.conversations.message(f.screen.id)!.content, FINANCE_ANSWER_GONE)
  assert.equal(f.app.conversations.message(f.money.id)!.toolCallId, 'c1')
  assert.equal(f.app.conversations.message(f.web.id)!.content, 'Abre de 8 a 14.')
  const calls = f.app.db.get<{ tool_calls: string }>("SELECT tool_calls FROM messages WHERE conversation_id = ? AND role = 'assistant' AND tool_calls IS NOT NULL", f.chat.id)!.tool_calls
  assert.deepEqual(JSON.parse(calls), [{ id: 'c1', name: 'finance_transactions', arguments: '{}' }, { id: 'c2', name: 'web_search', arguments: '{"q":"horario panadería inventada"}' }])
  assert.doesNotMatch(JSON.stringify(f.app.db.all('SELECT content, tool_calls, meta FROM messages')), /Panadería Inventada","amount|Cuenta Inventada"\}|1\.234,56|Comercio Inventado/)
  // Faro's Actual: its server stopped (only that process), the container (through OrbStack, as recorded) and the image
  // removed, the folders gone.
  assert.deepEqual(f.signals.filter(([pid]) => pid === 4242).map(([, s]) => s)[0], 'SIGTERM')
  assert.deepEqual([...new Set(f.signals.map(([pid]) => pid))], [4242], 'nothing but Faro\'s Node running exactly its Actual file is signalled')
  const docker = f.calls.filter((c) => c.file === f.docker)
  assert.ok(docker.some((c) => c.args.join(' ') === 'rm --force faro-actual'))
  assert.ok(docker.some((c) => c.args.join(' ') === `image rm ${IMAGE}`))
  assert.ok(docker.every((c) => c.host === `unix://${join(f.home, '.orbstack', 'run', 'docker.sock')}`), 'the engine it was installed into, not her current Docker context')
  assert.equal(docker.some((c) => c.args[0] === 'context'), false)
  assert.equal(existsSync(join(f.dir, 'actual-server')), false)
  assert.equal(existsSync(join(f.dir, 'actual')), false)
  assert.ok(existsSync(join(f.dir, 'media')), 'the rest of the data folder stays')
  // Her own server: never contacted, its address and password only forgotten.
  assert.deepEqual(contacted, [])
  assert.equal(f.calls.some((c) => c.args.join(' ').includes('servidor-de-ella')), false)
  // One calm notice, in her language, honest about what went, what stays (the conversations, her server) and the
  // permission at the banks and inside Actual.
  const told = notices(f.app)
  assert.equal(told.length, 1)
  assert.equal(told[0]!.urgency, 'low')
  assert.match(told[0]!.body, /^Borré tus conexiones con los bancos y las cuentas y movimientos que Faro guardaba, y desinstalé Actual Budget con su presupuesto\./)
  assert.match(told[0]!.body, /Las conversaciones en las que hablamos de tu dinero siguen ahí, por si quieres borrarlas tú\./)
  assert.match(told[0]!.body, /Ya no me conecto a tu servidor de Actual Budget; ese servidor, y lo que guarda, siguen siendo tuyos\./)
  assert.match(told[0]!.body, /El permiso que diste en SimpleFIN y GoCardless sigue allí hasta que lo retires en su web; Faro no puede retirarlo por ti/)
  assert.match(told[0]!.body, /Si enlazaste bancos dentro de Actual Budget, ese permiso también sigue en su proveedor/)
  // Where Actual ran stays known; the copies that held it are owed a refresh; the flag says it is done, and no more.
  assert.deepEqual(flag(f.app).ports, [5006])
  assert.ok(flag(f.app).done)
  assert.deepEqual(Object.keys(flag(f.app)).sort(), ['done', 'ports', 'told'])
  assert.equal(f.app.backups.owes(), true)
  f.app.db.close()
})

/** What the review's chat holds after the farewell, row by row against what it held before: only what is provably finance changed. */
function onlyFinanceRewritten(before: Row[], after: Row[]) {
  assert.deepEqual(after.map((r) => r.id), before.map((r) => r.id), 'no row goes')
  for (const [i, was] of before.entries()) {
    const now = after[i]!
    if (was.source === 'finance-review') assert.deepEqual(now, { ...was, content: FINANCE_REVIEW_GONE, context: '' }, 'what the review asked for, and what it was given with, becomes a note')
    else if (was.role === 'tool' && /^(finance|actual)_/.test(was.tool_name ?? '')) assert.deepEqual(now, { ...was, content: FINANCE_ANSWER_GONE }, 'what a finance tool answered becomes a note')
    else if (was.tool_calls?.includes('"name":"finance_')) assert.deepEqual(now, { ...was, tool_calls: JSON.stringify([{ id: 'rv1', name: 'finance_review_candidates', arguments: '{}' }]) }, 'what it passed a finance tool goes')
    else assert.deepEqual(now, was, `row ${i} (${was.role}, ${was.source}) stays as it was`)
  }
}

test('no conversation is deleted: the review\'s chat stays with only what is provably Finanzas\' rewritten, and no other chat\'s summary or context changes', async () => {
  const f = await install({ chat: 'pure' })
  // Her trunk: what she lived, summarized, and a turn of hers whose context recalled a step of the review in its chat
  // (memory/results.ts ownActionContext names that chat).
  const trunk = f.app.conversations.create(f.main.id)
  for (let i = 0; i < 3; i++) f.app.conversations.add(trunk.id, { role: 'user', content: `mensaje inventado ${i}`, source: 'mac' })
  f.app.conversations.add(trunk.id, { role: 'user', content: '¿Guardaste las categorías?', source: 'mac', context: `<contexto>Recuerdos inventados: su hermana vive en Lima.\n[{"conversationId":"${f.review.id}","tool":"finance_categorize","attempted":"Guardar categorías en Finanzas"}]</contexto>` })
  f.app.db.run('UPDATE conversations SET summary = ?, summary_until = ?, memory_snapshot = ? WHERE id = ?', 'Resumen inventado: viaje a Lima en marzo.', 3, 'instantánea inventada', trunk.id)
  const herTrunk = { rows: rowsOf(f.app, trunk.id), summary: plain(f.app.db.get('SELECT summary, summary_until, memory_snapshot FROM conversations WHERE id = ?', trunk.id)) }
  const before = rowsOf(f.app, f.review.id)
  const chats = f.app.db.all<{ id: string }>('SELECT id FROM conversations ORDER BY id').map((r) => r.id)
  await both(f)
  assert.deepEqual(f.app.db.all<{ id: string }>('SELECT id FROM conversations ORDER BY id').map((r) => r.id), chats, 'every conversation stays')
  onlyFinanceRewritten(before, rowsOf(f.app, f.review.id))
  assert.ok(rowsOf(f.app, f.review.id).some((r) => r.source === 'continue' && r.content === '(Te quedan dos pasos en esta revisión financiera.)'), 'the runtime\'s nudge is as it was')
  assert.deepEqual({ rows: rowsOf(f.app, trunk.id), summary: plain(f.app.db.get('SELECT summary, summary_until, memory_snapshot FROM conversations WHERE id = ?', trunk.id)) }, herTrunk)
  f.app.db.close()
})

test('a review chat she used too keeps every row: her words and answers, her cards, the step her yes ran and the summary stay', async () => {
  const f = await install({ chat: 'mixed' })
  const before = rowsOf(f.app, f.review.id)
  const summary = f.app.db.get('SELECT summary, summary_until FROM conversations WHERE id = ?', f.review.id)
  await both(f)
  assert.ok(f.app.db.get('SELECT 1 FROM conversations WHERE id = ?', f.review.id), 'the chat stays')
  onlyFinanceRewritten(before, rowsOf(f.app, f.review.id))
  // Nothing of hers changed: her message written during a pass, the replies (their own words), her answers, the step
  // her yes ran and its result are as they were.
  const now = rowsOf(f.app, f.review.id)
  for (const text of ['Oye, ¿qué tiempo hace mañana?', 'Mañana sale el sol. Y Comercio Inventado (23,50 €) es Comida.', 'Enviado a ana@ejemplo.invalid', 'Listo: le envié el correo a Ana.', 'Reserva confirmada: localizador INVENTADO'])
    assert.ok(now.some((r) => r.content === text), text)
  assert.ok(now.some((r) => r.source === 'approval'), 'the turn her yes opened')
  assert.equal(now.filter((r) => r.source === 'ask').length, 2, 'her answers, to her card and to the review')
  assert.deepEqual(f.app.db.get('SELECT summary, summary_until FROM conversations WHERE id = ?', f.review.id), summary, 'the summary is untouched')
  // Her card asked from that chat and a card of hers waiting there stay as they were.
  assert.ok(f.app.db.get("SELECT 1 FROM asks WHERE id = 'ask_tren' AND status = 'answered'"))
  assert.ok(f.app.db.get("SELECT 1 FROM approvals WHERE id = 'apr_suyo' AND status = 'pending'"))
  f.app.db.close()
})

test('questions: only the review\'s own still open are withdrawn, their notices read; nothing is deleted', async () => {
  const f = await install({ chat: 'mixed' })
  const asks = () => f.app.db.all<{ id: string; status: string }>('SELECT id, status FROM asks ORDER BY id').map((r) => ({ ...r }))
  const notes = () => f.app.db.all<{ id: string; read: number }>('SELECT id, read FROM notifications ORDER BY id').map((r) => ({ ...r }))
  const was = { asks: asks(), notes: notes() }
  await both(f)
  const status = Object.fromEntries(asks().map((a) => [a.id, a.status]))
  // The review's question still open, asked from its chat: withdrawn as any question is, its notice read on every screen.
  assert.equal(status.ask_fin2, 'withdrawn')
  assert.equal(notes().find((n) => n.id === 'ntf_fin')!.read, 1)
  // The one she answered, a routine's card put in that chat, her card asked from there, and her cards whose thread reads
  // like the review's (a subject the model chose), in her own chat and in a turn of hers in the review's: as they were.
  assert.deepEqual(
    { ask_fin: status.ask_fin, ask_viaje: status.ask_viaje, ask_tren: status.ask_tren, ask_suya: status.ask_suya, ask_suya_alli: status.ask_suya_alli },
    { ask_fin: 'answered', ask_viaje: 'open', ask_tren: 'answered', ask_suya: 'open', ask_suya_alli: 'open' },
  )
  assert.equal(notes().find((n) => n.id === 'ntf_suya')!.read, 0)
  assert.equal(notes().find((n) => n.id === 'ntf_suya_alli')!.read, 0)
  // Every question and every notice is still there.
  assert.deepEqual(asks().map((a) => a.id), was.asks.map((a) => a.id))
  assert.deepEqual(notes().filter((n) => was.notes.some((w) => w.id === n.id)).map((n) => n.id), was.notes.map((n) => n.id))
  f.app.db.close()
})

test('a second run changes nothing: no program, no secret, no notice', async () => {
  const f = await install()
  await both(f)
  const calls = f.calls.length
  const deleted = f.secrets.deleted.length
  f.app.db.setSetting('banking.sealed', 'otra-cosa-inventada')
  assert.deepEqual(await financeFarewell(f.app, f.deps), { done: true, owed: [], told: false })
  assert.deepEqual(await financeFarewellLater(f.app, f.deps), { done: true, owed: [], told: false })
  assert.equal(f.calls.length, calls)
  assert.equal(f.secrets.deleted.length, deleted)
  assert.equal(notices(f.app).length, 1)
  f.app.db.close()
})

test('with the engine closed the container stays owed, the rest goes now, and later starts redo nothing else', async () => {
  const f = await install()
  f.state.open = false
  const { second } = await both(f)
  assert.deepEqual(second, { done: false, owed: ['container'], told: true })
  assert.equal(f.calls.some((c) => c.args[0] === 'rm'), false, 'nothing removed while the engine is closed')
  // Everything else went at once.
  assert.deepEqual(finance(f.app), [])
  assert.equal(f.secrets.held.has('banking:connection:simplefin'), false)
  assert.equal(existsSync(join(f.dir, 'actual-server')), false)
  assert.equal(flag(f.app).engine?.name, 'OrbStack')
  const told = notices(f.app)
  assert.equal(told.length, 1)
  assert.doesNotMatch(told[0]!.body, /desinstalé/, 'it says only what is done')
  assert.match(told[0]!.body, /Borré de tu Mac el presupuesto de Actual Budget\. Quitaré Actual Budget la próxima vez que abras Faro con OrbStack en marcha\./, 'the container goes at a later start of Faro')
  // Once told, the flag keeps only what the step still owed needs: not which banks, not her server.
  assert.deepEqual(Object.keys(flag(f.app)).sort(), ['engine', 'finished', 'ports', 'refresh', 'told'])
  // A later start, OrbStack still closed: only the container is tried again.
  const deleted = f.secrets.deleted.length
  const signals = f.signals.length
  const ps = f.calls.filter((c) => c.file === '/bin/ps').length
  assert.deepEqual((await both(f)).second.owed, ['container'])
  assert.equal(f.secrets.deleted.length, deleted, 'the secret store is not written again')
  assert.equal(f.signals.length, signals)
  assert.equal(f.calls.filter((c) => c.file === '/bin/ps').length, ps)
  // And the next one, with OrbStack open.
  f.state.open = true
  const { second: last } = await both(f)
  assert.deepEqual(last, { done: true, owed: [], told: false })
  assert.ok(f.calls.some((c) => c.file === f.docker && c.args.join(' ') === 'rm --force faro-actual'))
  assert.equal(notices(f.app).length, 1, 'still one notice')
  f.app.db.close()
})

test('a container named like Faro\'s that keeps another Faro\'s data (Faro Dev) is never removed', async () => {
  const f = await install()
  f.state.mounts = [join(tmp('otro-faro'), 'actual-server', 'data')]
  const { second } = await both(f)
  assert.equal(second.done, true)
  assert.equal(f.calls.some((c) => c.args[0] === 'rm' || c.args[0] === 'image'), false, 'neither it nor its image')
  f.app.db.close()
})

test('Colima: Faro\'s container is looked for in every profile, and goes from the one that keeps this install\'s data', async () => {
  const f = await install({ engine: 'Colima' })
  // Two profiles (and Colima's own folder, which is none); the container is in the second one.
  for (const profile of ['default', 'trabajo']) {
    mkdirSync(join(f.home, '.colima', profile), { recursive: true })
    writeFileSync(join(f.home, '.colima', profile, 'docker.sock'), '')
  }
  mkdirSync(join(f.home, '.colima', '_lima'), { recursive: true })
  const at = (profile: string) => `unix://${join(f.home, '.colima', profile, 'docker.sock')}`
  const exec: Exec = async (file, args, opts) => {
    if (file === f.docker && args[0] === 'container' && opts.env?.DOCKER_HOST !== at('trabajo')) {
      f.calls.push({ file, args, host: opts.env?.DOCKER_HOST })
      return { code: 1, stdout: '', stderr: 'Error: No such container: faro-actual' }
    }
    return f.exec(file, args, opts)
  }
  const deps = { ...f.deps, exec }
  await financeFarewell(f.app, deps)
  assert.equal((await financeFarewellLater(f.app, deps)).done, true)
  const inspected = f.calls.filter((c) => c.file === f.docker && c.args[0] === 'container').map((c) => c.host)
  assert.deepEqual(inspected, [at('default'), at('trabajo')], 'the default profile first, then the others; never Colima\'s own folders')
  assert.deepEqual(f.calls.filter((c) => c.args.join(' ') === 'rm --force faro-actual').map((c) => c.host), [at('trabajo')])
  f.app.db.close()
})

test('Colima without a profile running: the container stays owed', async () => {
  const f = await install({ engine: 'Colima' })
  const { second } = await both(f)
  assert.deepEqual(second.owed, ['container'])
  assert.equal(f.calls.some((c) => c.file === f.docker), false, 'no engine to ask')
  assert.match(notices(f.app)[0]!.body, /Quitaré Actual Budget la próxima vez que abras Faro con Colima en marcha\./)
  f.app.db.close()
})

test('Apple\'s containers: a timeout is never «gone»; only «not found» is', async () => {
  const f = await install({ runtime: 'apple' })
  const theirs = f.state.appleInspect
  f.state.appleInspect = { code: 124, stdout: '', stderr: 'no time left' }
  const { second } = await both(f)
  assert.deepEqual(second.owed, ['container'])
  assert.match(notices(f.app)[0]!.body, /Quitaré Actual Budget la próxima vez que abras Faro con los contenedores de Apple en marcha\./)
  // The next start: it is there, labelled as Faro's and keeping this install's data: it goes.
  f.state.appleInspect = theirs
  const { second: next } = await both(f)
  assert.equal(next.done, true)
  assert.ok(f.calls.some((c) => c.file === f.apple && c.args.join(' ') === 'delete --force faro-actual'))
  f.app.db.close()
})

test('a secret store that does not answer keeps it owed, and her notice waits until her banks are really gone', async () => {
  const f = await install()
  f.secrets.failing = true
  const { first, second } = await both(f)
  assert.ok(first.owed.includes('secrets'))
  assert.deepEqual(second, { done: false, owed: ['secrets', 'notice'], told: false })
  assert.equal(notices(f.app).length, 0)
  assert.deepEqual(finance(f.app), [], 'the settings went all the same')
  f.secrets.failing = false
  const { second: next } = await both(f)
  assert.deepEqual(next, { done: true, owed: [], told: true })
  for (const name of FINANCE_SECRETS) assert.equal(f.secrets.held.has(name), false, name)
  // Which banks she had was kept with the flag: the notice names them though their settings are gone; then the flag
  // forgets them.
  assert.match(notices(f.app)[0]!.body, /SimpleFIN y GoCardless/)
  assert.equal(flag(f.app).providers, undefined)
  f.app.db.close()
})

test('a stop between a change and the copies\' refresh still refreshes them at the next start', async () => {
  const f = await install()
  const refreshSoon = f.app.backups.refreshSoon.bind(f.app.backups)
  f.app.backups.refreshSoon = () => {
    throw new Error('Faro se cerró aquí')
  }
  await financeFarewell(f.app, f.deps)
  assert.equal(flag(f.app).refresh, true, 'the refresh owed is on disk')
  assert.equal(f.app.backups.owes(), false)
  f.app.backups.refreshSoon = refreshSoon
  await financeFarewell(f.app, f.deps)
  assert.equal(f.app.backups.owes(), true)
  assert.equal(flag(f.app).refresh, false)
  f.app.db.close()
})

test('folders go at the second part, only inside the data folder: a link goes without what it points at', async () => {
  const f = await install({ runtime: 'sandbox' })
  const outside = tmp('fuera')
  writeFileSync(join(outside, 'suyo.txt'), 'de ella, no de Faro')
  rmSync(join(f.dir, 'actual'), { recursive: true, force: true })
  symlinkSync(outside, join(f.dir, 'actual'))
  await financeFarewell(f.app, f.deps)
  assert.ok(existsSync(join(f.dir, 'actual-server')), 'nothing slow at start')
  assert.equal((await financeFarewellLater(f.app, f.deps)).done, true)
  assert.equal(existsSync(join(f.dir, 'actual')), false, 'the link went')
  assert.equal(readFileSync(join(outside, 'suyo.txt'), 'utf8'), 'de ella, no de Faro', 'what it pointed at stays')
  assert.equal(existsSync(join(f.dir, 'actual-server')), false)
  assert.equal(f.calls.some((c) => c.file === f.docker || c.file === f.apple), false, 'no engine for a sandboxed Actual')
  f.app.db.close()
})

test('the notice: with Actual alone it speaks of Actual\'s banks; with neither banks nor any Actual nothing is said', async () => {
  const alone = await install({ banks: false, own: false })
  assert.deepEqual((await both(alone)).second, { done: true, owed: [], told: true })
  assert.equal(
    notices(alone.app)[0]!.body,
    'Desinstalé Actual Budget y borré su presupuesto de tu Mac. Las conversaciones en las que hablamos de tu dinero siguen ahí, por si quieres borrarlas tú. Si enlazaste bancos dentro de Actual Budget, el permiso que diste sigue en su proveedor hasta que lo retires allí; Faro no puede retirarlo por ti.',
  )
  alone.app.db.close()
  const neither = await install({ banks: false, actual: false, own: false })
  assert.deepEqual((await both(neither)).second, { done: true, owed: [], told: false })
  assert.equal(notices(neither.app).length, 0)
  assert.deepEqual(finance(neither.app), [])
  neither.app.db.close()
})

test('the notice: an Actual server of hers is never contacted, Faro stops connecting to it, and it stays hers', async () => {
  const f = await install({ banks: false, actual: false })
  const contacted: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown) => (contacted.push(String(url)), new Response('{}'))) as typeof fetch
  try {
    assert.deepEqual((await both(f)).second, { done: true, owed: [], told: true })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(contacted, [])
  assert.equal(f.calls.some((c) => c.file === f.docker || c.file === f.apple), false)
  // Only what Faro kept for it went: its address, its password and Faro's copy of her budget.
  assert.deepEqual(finance(f.app), [])
  assert.equal(f.secrets.held.has('actual:password'), false)
  assert.equal(existsSync(join(f.dir, 'actual')), false)
  assert.equal(
    notices(f.app)[0]!.body,
    'Las conversaciones en las que hablamos de tu dinero siguen ahí, por si quieres borrarlas tú. Ya no me conecto a tu servidor de Actual Budget y borré la copia de tu presupuesto que guardaba en tu Mac; ese servidor, y lo que guarda, siguen siendo tuyos.',
  )
  assert.deepEqual(Object.keys(flag(f.app)).sort(), ['done', 'told'], 'nothing of her server in the flag')
  f.app.db.close()
})

test('the finance answers are rewritten a batch at a time, from the first message to the last', async () => {
  const f = await install()
  const filler = f.app.conversations.create(f.main.id)
  f.app.db.tx(() => {
    for (let i = 0; i < 4_500; i++) f.app.db.insert('messages', { id: `msg_relleno_${i}`, conversation_id: filler.id, role: 'user', content: `mensaje ${i}`, source: 'mac', created_at: ts() })
  })
  const lastOne = f.app.conversations.add(filler.id, { role: 'tool', content: '{"saldo":"9.999,99 €"}', toolCallId: 'cx', toolName: 'finance_accounts' })
  await both(f)
  assert.equal(f.app.conversations.message(f.money.id)!.content, FINANCE_ANSWER_GONE)
  assert.equal(f.app.conversations.message(lastOne.id)!.content, FINANCE_ANSWER_GONE)
  assert.equal(f.app.db.get<{ content: string }>("SELECT content FROM messages WHERE id = 'msg_relleno_4499'")!.content, 'mensaje 4499')
  f.app.db.close()
})

test('what a finance call was passed goes from the provider\'s own copy of the reply too, which the next request replays', async () => {
  const f = await install()
  const chat = f.app.conversations.create(f.main.id)
  const add = (m: Parameters<typeof f.app.conversations.add>[1]) => f.app.conversations.add(chat.id, m)
  add({ role: 'user', content: '¿Y ese cargo?', source: 'mac' })
  // Anthropic's blocks: its signed thinking, its words, a finance call and another one.
  const claude = add({
    role: 'assistant',
    content: 'Lo miro.',
    toolCalls: [
      { id: 'a1', name: 'finance_transactions', arguments: '{"payee":"Comercio Inventado","amount":-23.5}' },
      { id: 'a2', name: 'web_search', arguments: '{"q":"tiempo"}' },
    ],
    meta: {
      anthropic_content: [
        { type: 'thinking', thinking: 'Miro sus movimientos.', signature: 'firma-inventada' },
        { type: 'text', text: 'Lo miro.' },
        { type: 'tool_use', id: 'a1', name: 'finance_transactions', input: { payee: 'Comercio Inventado', amount: -23.5 } },
        { type: 'tool_use', id: 'a2', name: 'web_search', input: { q: 'tiempo' } },
      ],
    },
  })
  add({ role: 'tool', content: '[{"payee":"Comercio Inventado","amount":-23.5}]', toolCallId: 'a1', toolName: 'finance_transactions', meta: { effect: 'none', searchUrls: ['https://buscador.invalid/?q=Comercio+Inventado'], page: 'https://comercio-inventado.invalid' } })
  add({ role: 'tool', content: 'Soleado.', toolCallId: 'a2', toolName: 'web_search' })
  // Gemini's parts: a finance call with its signature.
  const gemini = add({
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'g1', name: 'finance_accounts', arguments: '{"cuenta":"Cuenta Inventada"}' }],
    meta: { gemini_parts: [{ text: 'Miro.', thought: true }, { functionCall: { name: 'finance_accounts', args: { cuenta: 'Cuenta Inventada' }, id: 'n1' }, thoughtSignature: 'firma', _id: 'g1' }] },
  })
  add({ role: 'tool', content: '{"saldo":"1.234,56 €"}', toolCallId: 'g1', toolName: 'finance_accounts' })
  // ChatGPT's copy names its calls, never what they were passed.
  const gpt = add({
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'o1', name: 'finance_accounts', arguments: '{"cuenta":"Cuenta Inventada"}' }],
    meta: { openai_calls: { o1: { name: 'finance_accounts' } }, openai_reasoning: [{ type: 'reasoning', id: 'rs_inventado', encrypted_content: 'cifrado-inventado' }] },
  })
  add({ role: 'tool', content: '{"saldo":"1.234,56 €"}', toolCallId: 'o1', toolName: 'finance_accounts' })
  await both(f)
  // No merchant, amount or account anywhere in these rows, nor in what the next request would replay.
  const leak = /Comercio Inventado|comercio-inventado|-23\.5|Cuenta Inventada|1\.234,56/
  assert.doesNotMatch(JSON.stringify(f.app.db.all('SELECT * FROM messages WHERE conversation_id = ?', chat.id)), leak)
  assert.doesNotMatch(JSON.stringify(f.app.conversations.history(f.app.conversations.get(chat.id), false)), leak)
  // The rest of each reply is as it was: the thinking and its signature, the words, the other call and its result.
  const meta = (id: string) => JSON.parse(f.app.db.get<{ meta: string | null }>('SELECT meta FROM messages WHERE id = ?', id)!.meta ?? 'null')
  assert.deepEqual(meta(claude.id), {
    anthropic_content: [
      { type: 'thinking', thinking: 'Miro sus movimientos.', signature: 'firma-inventada' },
      { type: 'text', text: 'Lo miro.' },
      { type: 'tool_use', id: 'a1', name: 'finance_transactions', input: {} },
      { type: 'tool_use', id: 'a2', name: 'web_search', input: { q: 'tiempo' } },
    ],
  })
  assert.equal(meta(gemini.id), null, 'Gemini\'s reply is rebuilt from the message (its parts are signed)')
  assert.deepEqual(meta(gpt.id), { openai_calls: { o1: { name: 'finance_accounts' } }, openai_reasoning: [{ type: 'reasoning', id: 'rs_inventado', encrypted_content: 'cifrado-inventado' }] })
  const answer = plain(f.app.db.get<{ content: string; meta: string }>("SELECT content, meta FROM messages WHERE conversation_id = ? AND tool_call_id = 'a1'", chat.id))
  assert.deepEqual(answer, { content: FINANCE_ANSWER_GONE, meta: '{"effect":"none"}' }, 'of its record, only how the step went')
  assert.equal(f.app.db.get<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND tool_call_id = 'a2'", chat.id)!.content, 'Soleado.')
  f.app.db.close()
})

test('only the review\'s own work goes before the queues recover; her work stays as it was, without the finance group in its tools', async () => {
  const f = await install({ chat: 'mixed' })
  const { app, main, review, chat } = f
  const at = ts()
  const helper = app.agents.create({ template: 'research', name: 'Viajes', provider: 'ollama', model: 'm' } as any)
  // While Finanzas was on, the main agent's groups included it, and every list copied from them (dispatch.groupsOf)
  // names it too.
  const groups: string[] = [...app.agents.get(main.id).tools]
  assert.ok(groups.includes('finance'))
  const opts = (o: object) => JSON.stringify({ depth: 0, ...o })
  // Waiting in the queues. The review's: a continuation in its chat (a result its consultation sent back: `alone`
  // 'more', its tools). Hers: the result of her flight consultation (her chat, her groups as its tools), a message of
  // hers, a result of hers in the review's chat (no `alone`), and a routine's run allowed the finance tools.
  app.db.insert('run_queue', { id: 'q_cont', conversation_id: review.id, kind: 'resume', input: JSON.stringify({ text: 'La colaboración col_rev tiene un resultado.', source: 'collaboration', hidden: true }), opts: opts({ background: true, alone: 'more', cap: ['finance', 'web', 'notify'] }), created_at: at })
  app.db.insert('run_queue', { id: 'q_vuelos', conversation_id: chat.id, kind: 'resume', input: JSON.stringify({ text: 'La colaboración col_vuelos tiene un resultado.', source: 'collaboration', hidden: true }), opts: opts({ cap: groups, tainted: true }), created_at: at })
  app.db.insert('run_queue', { id: 'q_suya', conversation_id: chat.id, kind: 'person', input: JSON.stringify({ text: 'Otra pregunta inventada', source: 'mac' }), opts: opts({}), created_at: at })
  app.db.insert('run_queue', { id: 'q_suya_alli', conversation_id: review.id, kind: 'resume', input: JSON.stringify({ text: 'La colaboración col_tren tiene un resultado.', source: 'collaboration', hidden: true }), opts: opts({ cap: groups }), created_at: at })
  app.db.insert('run_queue', { id: 'q_rutina', conversation_id: f.routine.id, kind: 'scheduled', input: JSON.stringify({ text: 'Resume mis gastos inventados', source: 'routine' }), opts: opts({ background: true, alone: 'routine', cap: ['finance', 'notify'] }), created_at: at })
  // Her one-off follow-up, scheduled in the review's chat («mañana pregúntale a Viajes por vuelos y mándale el plan a
  // Ana»): it ran there on its own (`alone`), so all it started carries `alone` too, with her groups as its tools: the
  // result of its consultation, waiting its turn there.
  app.db.insert('run_queue', { id: 'q_seguimiento', conversation_id: review.id, kind: 'resume', input: JSON.stringify({ text: 'La colaboración col_seguimiento tiene un resultado.', source: 'collaboration', hidden: true }), opts: opts({ alone: 'more', cap: groups, tainted: true }), created_at: at })
  // Steps kept on their cards to run after a restart. The review's, asked by a pass in its chat with its tools: one she
  // approved, one still asked. Hers, asked in a turn that carried her consultation's result: her approved mail and a
  // card still waiting for her; and the same two from her follow-up in the review's chat (`alone`, her groups).
  const step = (tool: string, cap: string[] | null, alone?: boolean) => JSON.stringify({ tool, args: {}, key: 'k', depth: 0, background: !!alone, tainted: true, cap, ...(alone ? { alone } : {}) })
  const card = (id: string, conversationId: string, tool: string, status: string, value: string, state: string) =>
    app.db.insert('approvals', { id, agent_id: main.id, conversation_id: conversationId, tool, category: tool === 'mail_send' ? 'mail' : 'web', tier: 1, title: 'Un paso inventado', details: '{}', action: '{}', action_hash: `h_${id}`, status, step: value, step_state: state, expires_at: later(), created_at: at })
  card('apr_paso', review.id, 'web_fetch', 'approved', step('web_fetch', ['finance', 'web', 'notify'], true), 'queued')
  card('apr_espera', review.id, 'web_fetch', 'pending', step('web_fetch', ['finance', 'web', 'notify'], true), 'asked')
  card('apr_correo', chat.id, 'mail_send', 'approved', step('mail_send', groups), 'queued')
  card('apr_luis', chat.id, 'mail_send', 'pending', step('mail_send', groups), 'asked')
  card('apr_seguimiento', review.id, 'mail_send', 'approved', step('mail_send', groups, true), 'queued')
  card('apr_seguimiento_luis', review.id, 'mail_send', 'pending', step('mail_send', groups, true), 'asked')
  // Consultations: the review's, her flight one from her chat, one she asked for from the review's chat, and her
  // follow-up's (`alone`, her groups), still running.
  const request = (id: string, conversationId: string, extra: object, state = 'queued') =>
    app.db.insert('collaboration_requests', { id, requester_id: main.id, recipient_id: helper.id, conversation_id: conversationId, state, payload: JSON.stringify({ version: 1, cap: groups, question: 'Una pregunta inventada', result: null, reason: null, notified: false, ...extra }), created_at: at, updated_at: at })
  request('col_rev', review.id, { alone: true, cap: ['finance', 'web', 'notify'] })
  request('col_vuelos', chat.id, {})
  request('col_tren', review.id, {})
  request('col_seguimiento', review.id, { alone: true }, 'running')
  // Work handed on: by the review from its chat (and what that handed on in turn), hers, and her follow-up's from the
  // review's chat (unattended, her groups), waiting for an answer.
  app.db.insert('agent_threads', { id: 'thr_inventado', requester_agent_id: main.id, worker_agent_id: helper.id, conversation_id: null, created_at: at, updated_at: at })
  const task = (id: string, parent: string | null, origin: string | null, cap: string[], unattended: number, state = parent ? 'working' : 'submitted') =>
    app.db.insert('agent_tasks', { id, thread_id: 'thr_inventado', parent_id: parent, root_id: parent ?? id, requester_agent_id: main.id, worker_agent_id: helper.id, origin_conversation_id: origin, title: `Encargo ${id}`, instructions: 'x', state, cap: JSON.stringify(cap), unattended, budget_usd: 1, dedupe_key: id, created_at: at, updated_at: at })
  task('tsk_rev', null, review.id, ['finance', 'web'], 1)
  task('tsk_hija', 'tsk_rev', null, ['web'], 1)
  task('tsk_suya', null, chat.id, groups, 0)
  task('tsk_seguimiento', null, review.id, groups, 1, 'input-required')
  const capOf = (table: string, column: string, id: string, path = true) => {
    const value = JSON.parse(app.db.get<{ v: string }>(`SELECT ${column} AS v FROM ${table} WHERE id = ?`, id)!.v)
    return path ? value.cap : value
  }

  await financeFarewell(app, f.deps)
  // The queues: only the review's own went; hers wait as they were (her follow-up's too), the finance group gone from
  // their tools.
  assert.deepEqual(app.db.all<{ id: string }>('SELECT id FROM run_queue ORDER BY id').map((r) => r.id), ['q_rutina', 'q_seguimiento', 'q_suya', 'q_suya_alli', 'q_vuelos'])
  const mine = groups.filter((g) => g !== 'finance')
  for (const id of ['q_vuelos', 'q_suya_alli', 'q_seguimiento']) assert.deepEqual(capOf('run_queue', 'opts', id), mine, id)
  assert.deepEqual(capOf('run_queue', 'opts', 'q_rutina'), ['notify'])
  assert.equal(JSON.parse(app.db.get<{ opts: string }>("SELECT opts FROM run_queue WHERE id = 'q_seguimiento'")!.opts).alone, 'more', 'and nothing else of it changes')
  // Cards: the review's steps do not run after the restart (the one asked expires); hers are as they were.
  const card_ = (id: string) => plain(app.db.get<{ status: string; step_state: string }>('SELECT status, step_state FROM approvals WHERE id = ?', id))
  assert.deepEqual(card_('apr_paso'), { status: 'approved', step_state: 'dropped' })
  assert.deepEqual(card_('apr_espera'), { status: 'expired', step_state: 'dropped' })
  for (const id of ['apr_correo', 'apr_seguimiento']) assert.deepEqual(card_(id), { status: 'approved', step_state: 'queued' }, id)
  for (const id of ['apr_luis', 'apr_seguimiento_luis']) assert.deepEqual(card_(id), { status: 'pending', step_state: 'asked' }, id)
  for (const id of ['apr_correo', 'apr_seguimiento', 'apr_seguimiento_luis']) assert.deepEqual(capOf('approvals', 'step', id), mine, id)
  assert.deepEqual(app.runtime.leftover().steps.map((s) => s.approvalId).sort(), ['apr_correo', 'apr_luis', 'apr_seguimiento', 'apr_seguimiento_luis'], 'her steps run (or wait for her) after the restart')
  assert.ok(app.db.get("SELECT 1 FROM approvals WHERE id = 'apr_suyo' AND status = 'pending'"), 'her card in the review\'s chat still waits')
  // Consultations: only the review's is cancelled; hers wait or run on, without the finance group.
  const requestOf = (id: string) => app.db.get<{ state: string; payload: string }>('SELECT state, payload FROM collaboration_requests WHERE id = ?', id)!
  assert.deepEqual(['col_rev', 'col_vuelos', 'col_tren', 'col_seguimiento'].map((id) => requestOf(id).state), ['cancelled', 'queued', 'queued', 'running'])
  assert.equal(JSON.parse(requestOf('col_rev').payload).notified, true, 'nothing comes back to its chat')
  for (const id of ['col_vuelos', 'col_tren', 'col_seguimiento']) assert.deepEqual(capOf('collaboration_requests', 'payload', id), mine, id)
  // Work handed on: the review's and what it handed on in turn are cancelled; hers waits, without the finance group.
  const taskState = (id: string) => app.db.get<{ state: string }>('SELECT state FROM agent_tasks WHERE id = ?', id)!.state
  assert.deepEqual(['tsk_rev', 'tsk_hija', 'tsk_suya', 'tsk_seguimiento'].map(taskState), ['canceled', 'canceled', 'submitted', 'input-required'])
  for (const id of ['tsk_suya', 'tsk_seguimiento']) assert.deepEqual(capOf('agent_tasks', 'cap', id, false), mine, id)
  f.app.db.close()
})

test('the sandboxed server: only Faro\'s Node running exactly Actual\'s file is stopped', async () => {
  const f = await install({ runtime: 'sandbox' })
  await both(f)
  assert.deepEqual([...new Set(f.signals.map(([pid]) => pid))], [4242])
  assert.ok(f.state.processes.has(778), 'a pager that opened the same file is left alone')
  assert.ok(f.state.processes.has(779), 'a Node with something else on its line is not it')
  assert.ok(f.state.processes.has(777))
  f.app.db.close()
})

test('an install that never had Finanzas: the flag is set and nothing runs', async () => {
  const dir = tmp('nueva')
  const secrets = new Secrets()
  const app = new App({ dataDir: dir, realMac: false, secrets })
  app.agents.create({ template: 'main', role: 'main', provider: 'ollama', model: 'm' })
  const m = machine(dir, '/nada/docker', '/nada/container')
  const deps = { exec: m.exec, kill: m.kill, home: dir }
  assert.deepEqual(await financeFarewell(app, deps), { done: true, owed: [], told: false })
  assert.deepEqual(await financeFarewellLater(app, deps), { done: true, owed: [], told: false })
  assert.deepEqual(m.calls, [])
  assert.deepEqual(secrets.deleted, [])
  assert.ok(app.db.setting<{ done?: string }>(FAREWELL, {}).done)
  app.db.close()
})

test('App.start runs the quick part before anything else, before the queues recover; the rest follows once Faro is up', async () => {
  const dir = tmp('arranque')
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'ollama', model: 'm' })
  app.db.setSetting('banking.sealed', 'c29icmUtc2VsbGFkby1pbnZlbnRhZG8=')
  app.db.setSetting('finance.seen', { budget: 'Mi presupuesto', accounts: 1 })
  mkdirSync(join(dir, 'actual'), { recursive: true })
  // The review was at work when Faro closed: a continuation of its pass, cut halfway, and a consultation it asked for.
  const review = app.conversations.create(main.id, 'chat', 'Revisión de Finanzas')
  app.conversations.add(review.id, { role: 'user', content: '[Revisión]', source: 'finance-review', hidden: true })
  app.db.setSetting('banking.review.conversation', review.id)
  const at = ts()
  app.db.insert('run_queue', { id: 'q_corte', conversation_id: review.id, kind: 'resume', input: JSON.stringify({ text: '(Sigue con la revisión.)', source: 'continue', hidden: true }), opts: JSON.stringify({ depth: 0, background: true, alone: 'more', cap: ['finance', 'web', 'notify'] }), state: 'running', started_at: at, created_at: at })
  const helper = app.agents.create({ template: 'research', name: 'Ayudante', provider: 'ollama', model: 'm' } as any)
  app.db.insert('collaboration_requests', { id: 'col_corte', requester_id: main.id, recipient_id: helper.id, conversation_id: review.id, state: 'queued', payload: JSON.stringify({ version: 1, cap: ['finance', 'web', 'notify'], alone: true, question: 'Una pregunta inventada' }), created_at: at, updated_at: at })
  const rows = rowsOf(app, review.id).length
  try {
    await app.start()
    assert.deepEqual(finance(app), [])
    assert.deepEqual(flag(app).finished, ['secrets', 'database'])
    // The queues recovered without it: nothing of the review waits or runs, and its chat was told nothing about a cut turn.
    assert.equal(app.db.get('SELECT 1 FROM run_queue WHERE conversation_id = ?', review.id), undefined)
    assert.equal(app.runtime.isRunning(review.id), false)
    assert.equal(rowsOf(app, review.id).length, rows)
    assert.equal(app.db.get<{ state: string }>("SELECT state FROM collaboration_requests WHERE id = 'col_corte'")!.state, 'cancelled')
    assert.ok(existsSync(join(dir, 'actual')), 'the folders wait for the second part')
    const m = machine(dir, '/nada/docker', '/nada/container')
    assert.equal((await financeFarewellLater(app, { exec: m.exec, kill: m.kill, home: dir })).done, true)
    assert.equal(existsSync(join(dir, 'actual')), false)
  } finally {
    await app.stop()
  }
})
