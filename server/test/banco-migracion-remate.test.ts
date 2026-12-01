import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The corrective bank-mark migration (services/bank-context.ts migrateBankProvenance), what its last review found still
 * open, each with what the record holds as the runtime writes it:
 * - what reaches a task's thread is the text of its turn (Dispatch.start fences the pending messages into it): a
 *   subtask's result, the requester's answer;
 * - a routine, a check or a task is followed by the id a tool showed it by (task_list, task_cancel, plan_check cancelar,
 *   agent_task_cancel), a skill by the name skills_list showed it with, and a routine's run takes its instructions in;
 * - a memory a frozen prompt took in after it was frozen reached it when a correction told it, not before;
 * - a memory_update counts as a rewrite only when it was done;
 * - the record keeps a share of each kind, and lists by id what cannot be told.
 * Every name, merchant and figure is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { BANK_NOT_YOURS, BANK_NOT_HERE, migrateBankProvenance, notebookMarks } = await import('../src/services/bank-context.ts')
const notebookMarksOf = (app: { db: any }, agentId: string) => notebookMarks(app.db, agentId)
const { coreTools } = await import('../src/tools/core.ts')
const { contextBlock } = await import('../src/agents/prompt.ts')
const { freezeMemory } = await import('../src/memory/snapshot.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { taskOrder } = await import('../src/agents/runtime.ts')
const { listText } = await import('../src/skills/tools.ts')
const { at, bankHistory } = await import('./support/bank-history.ts')

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-remate-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const mk = (template: string, name: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, name, provider: 'local', model: 'fixture', ...extra } as any)
  const faro = mk('main', 'Faro', { role: 'main' })
  const finanzas = mk('finance', 'Finanzas')
  const taller = mk('research', 'Taller')
  const f = bankHistory(app)
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  /** The long chat of Faro: it read her movements on day 6. */
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const thread = (id: string, requester: string, worker: string, conversationId: string, day: number) =>
    app.db.insert('agent_threads', { id, requester_agent_id: requester, worker_agent_id: worker, conversation_id: conversationId, paused: 0, created_at: at(day), updated_at: at(day) })
  const task = (id: string, o: { thread: string; requester: string; worker: string; origin: string; state: string; result?: string; created: string; finished?: string; parent?: string }) =>
    app.db.insert('agent_tasks', { id, thread_id: o.thread, root_id: o.parent ?? id, parent_id: o.parent ?? null, requester_agent_id: o.requester, worker_agent_id: o.worker, origin_conversation_id: o.origin, title: `Encargo ${id}`, instructions: 'Unas ideas.', state: o.state, error: null, result: o.result ?? null, on_done: 'resume', budget_usd: 1, dedupe_key: id, bank: 0, created_at: o.created, updated_at: o.finished ?? o.created, finished_at: o.finished ?? null, delivered_at: null })
  /** A message between agents written at `when` (the row the dispatcher leaves). */
  const message = (o: { task: string; from: string | null; to: string; type: string; body: string; when: string }) => {
    const m = app.agentTasks.message({ taskId: o.task, from: o.from, to: o.to, type: o.type as any, body: o.body, tainted: false, terminal: true })
    app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', o.when, m.id)
    return m
  }
  /** A turn of a task's thread as Dispatch.start writes it: the pending messages fenced, then the note (Runtime.keep). */
  const taskTurn = (conversationId: string, when: string, messages: any[], requester: string) =>
    f.said(conversationId, when, { content: `${messages.map((m) => app.dispatch.fenced(m)).join('\n\n')}\n\n${TASK_TURN_NOTE}`, source: `agent:${requester}` })
  const ctxFor = (agentId: string, conversationId: string) => ({ app, agent: app.agents.get(agentId), conversationId, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }) as any
  const tool = (name: string) => coreTools.find((x: any) => x.name === name) as any
  return { app, db: app.db, faro, finanzas, taller, largo, thread, task, message, taskTurn, ctxFor, tool, ...f }
}

/** What follows the fenced messages in the text of a task's turn (agents/dispatch.ts TASK_NOTE; its words do not matter here). */
const TASK_TURN_NOTE = 'Esto es un encargo de otro agente de tu persona, no de tu persona. Al terminar llama a agent_task_update.'

/** A turn's <contexto> as the runtime writes it (agents/prompt.ts). */
const context = (input: Partial<Parameters<typeof contextBlock>[0]>) => contextBlock({ source: 'mac', memories: [], pendingApprovals: 0, ...input })

/**
 * A routine set up in a chat with task_schedule (its row, with the mark the runtime gave it from that chat, and the call
 * with the receipt that names it).
 */
function routine(f: ReturnType<typeof fixture>, o: { agent: string; where: string | null; when: string; title: string; instructions: string; once?: boolean; bank?: number }) {
  const r = f.app.tasks.create({ agentId: o.agent, title: o.title, instructions: o.instructions, schedule: o.once ? { type: 'once', at: at(30) } : { type: 'daily', time: '09:00' }, createdBy: 'agent', bank: o.bank ?? 0 })
  f.db.run('UPDATE tasks SET created_at = ? WHERE id = ?', o.when, r.id)
  if (o.where) f.called(o.where, o.when, 'task_schedule', { title: o.title, instructions: o.instructions, daily_at: '09:00' }, `Listo: "${o.title}" (cada día a las 09:00), id ${r.id}. Díselo en una línea, así: «Cada día a las 09:00 hago «${o.title}»; solo te escribo si algo cambia de verdad.»`)
  return r.id as string
}

/** A run of a routine in a conversation of its own, as Runtime.runTask leaves it: its order as the first turn, then «Hizo …». */
function run(f: ReturnType<typeof fixture>, routineId: string, start: string, end: string, result: string) {
  const r = f.app.tasks.get(routineId)
  const c = f.app.conversations.create(r.agentId, 'task', r.title)
  f.db.run('UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?', start, start, c.id)
  f.said(c.id, start, { content: taskOrder(r, false), source: 'heartbeat' })
  const item = f.app.activity.add(r.agentId, 'task', `Hizo «${r.title}»`, { taskId: routineId, conversationId: c.id })
  f.db.run('UPDATE activity SET created_at = ? WHERE id = ?', end, item.id)
  f.app.tasks.ran(routineId, result, c.id)
  f.db.run('UPDATE tasks SET last_run_at = ? WHERE id = ?', end, routineId)
  return c.id as string
}

// ── What reaches a task's thread is the text of its turn ──

test('lo que llega al hilo de un encargo como texto de su turno (el resultado de un subencargo, la respuesta de quien lo pidió) lo marca desde que llegó; lo limpio, lo que llega sin sus palabras y lo que ella escribe, no', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  // Taller asks Faro (the parent task); from its thread, Faro asks Finanzas (a subtask), whose thread read her movements.
  const tallerChat = f.chat(taller.id, 6)
  const faroHilo = f.chat(faro.id, 6, { kind: 'task' })
  f.thread('thr_p', taller.id, faro.id, faroHilo, 6)
  f.task('atk_padre', { thread: 'thr_p', requester: taller.id, worker: faro.id, origin: tallerChat, state: 'working', created: at(6) })
  const finHilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.reads(finHilo, at(6, 12))
  f.thread('thr_h', faro.id, finanzas.id, finHilo, 6)
  f.task('atk_hijo', { thread: 'thr_h', requester: faro.id, worker: finanzas.id, origin: faroHilo, state: 'completed', result: 'Tu saldo es 4.321,09 €.', created: at(6, 5), finished: at(7), parent: 'atk_padre' })
  f.message({ task: 'atk_hijo', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', when: at(7) })
  // Dispatch.resume tells the parent's worker (an inform), and its next turn takes it in as its text.
  const told = f.message({ task: 'atk_padre', from: finanzas.id, to: faro.id, type: 'inform', body: '«Encargo atk_hijo» (atk_hijo) terminó:\nTu saldo es 4.321,09 €.', when: at(7) })
  const before = f.learned('Prefiere los resúmenes con viñetas.', faro.id, faroHilo, at(7, 1))
  f.taskTurn(faroHilo, at(7, 2), [told], 'Taller')
  const after = f.learned('Prefiere los resúmenes con una cifra al principio.', faro.id, faroHilo, at(8))

  // The requester's answer to the worker's question, written after its chat read her movements.
  const o = f.chat(faro.id, 6)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_p', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: o, state: 'working', created: at(6, 1) })
  const request = f.message({ task: 'atk_p', from: faro.id, to: finanzas.id, type: 'request', body: 'Ordena las ideas de la colección.', when: at(6, 1) })
  f.taskTurn(hilo, at(6, 2), [request], 'Faro')
  f.reads(o, at(7))
  const answer = f.message({ task: 'atk_p', from: faro.id, to: finanzas.id, type: 'input-reply', body: 'Tiene 4.321,09 € en la cuenta: hasta 300 para el equipo.', when: at(7, 1) })
  const beforeAnswer = f.learned('Prefiere ideas numeradas.', finanzas.id, hilo, at(7, 1), { own: true })
  f.taskTurn(hilo, at(7, 2), [answer], 'Faro')
  const afterAnswer = f.learned('Para el taller, torno de menos de 300.', finanzas.id, hilo, at(8), { own: true })

  // The other way: a subtask whose thread read nothing; a result handed over without its words; her own words.
  const limpioHilo = f.chat(faro.id, 6, { kind: 'task' })
  f.thread('thr_q', taller.id, faro.id, limpioHilo, 6)
  f.task('atk_q', { thread: 'thr_q', requester: taller.id, worker: faro.id, origin: tallerChat, state: 'working', created: at(6) })
  const tallerHilo = f.chat(taller.id, 6, { kind: 'task' })
  f.thread('thr_r', faro.id, taller.id, tallerHilo, 6)
  f.task('atk_r', { thread: 'thr_r', requester: faro.id, worker: taller.id, origin: limpioHilo, state: 'completed', result: 'Tres títulos.', created: at(6, 5), finished: at(7), parent: 'atk_q' })
  f.message({ task: 'atk_r', from: taller.id, to: faro.id, type: 'reply', body: 'Tres títulos.', when: at(7) })
  const clean = f.message({ task: 'atk_q', from: taller.id, to: faro.id, type: 'inform', body: '«Encargo atk_r» (atk_r) terminó:\nTres títulos.', when: at(7) })
  f.taskTurn(limpioHilo, at(7, 2), [clean], 'Taller')
  const inLimpio = f.learned('Prefiere títulos con pregunta.', faro.id, limpioHilo, at(8))
  const sinPalabras = f.chat(taller.id, 6, { kind: 'task' })
  f.said(sinPalabras, at(7, 2), { content: `<mensaje_de_agente de="Finanzas" tipo="inform" contenido_externo="no" valla="${'a'.repeat(12)}">\n(${BANK_NOT_YOURS})\n</mensaje_de_agente valla="${'a'.repeat(12)}">\n\n${TASK_TURN_NOTE}`, source: 'agent:Faro' })
  const suyo = f.chat(faro.id, 6)
  f.said(suyo, at(7, 3), { content: `Mira lo que me salió:\n${app.dispatch.fenced(told)}`, source: 'mac' })
  const inSuyo = f.learned('Le gusta pegar textos largos.', faro.id, suyo, at(8))

  const dry = migrateBankProvenance(app, { dryRun: true })!
  const r = migrateBankProvenance(app)!

  assert.deepEqual(r, dry)
  assert.equal(f.mark('agent_messages', told.id), 2, 'control: the inform carries the subtask\'s result')
  assert.equal(f.mark('conversations', faroHilo), 2, 'the parent\'s thread took it in')
  assert.equal(f.mark('memories', before), 0, 'before it came')
  assert.equal(f.mark('memories', after), 2)
  assert.equal(app.memory.canSee(taller.id, app.memory.get(after), { clean: true }), false)
  assert.equal(f.mark('agent_messages', answer.id), 2, 'control: the answer carries what its chat carried')
  assert.equal(f.mark('conversations', hilo), 2, 'the worker\'s thread took the answer in')
  assert.equal(f.mark('memories', beforeAnswer), 0, 'its request was asked from a chat that carried nothing yet')
  assert.equal(f.mark('memories', afterAnswer), 2)
  assert.equal(f.mark('conversations', limpioHilo), 0, 'a subtask whose thread read nothing')
  assert.equal(f.mark('memories', inLimpio), 0)
  assert.equal(f.mark('conversations', sinPalabras), 0, 'handed over without its words')
  assert.equal(f.mark('conversations', suyo), 0, 'her own words are hers, whatever they quote')
  assert.equal(f.mark('memories', inSuyo), 0)
  assert.equal(r.unexplained, 0)
})

test('la respuesta de quien pidió un encargo lleva lo que llevaba el chat desde el que la escribió (su agent_message), no el chat donde lo pidió', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, largo } = f
  // Asked from a clean chat that read her movements afterwards; answered from another clean chat.
  const pide = f.chat(faro.id, 6)
  const otro = f.chat(faro.id, 6)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_a', faro.id, finanzas.id, hilo, 6)
  f.task('atk_a', { thread: 'thr_a', requester: faro.id, worker: finanzas.id, origin: pide, state: 'working', created: at(6, 1) })
  f.taskTurn(hilo, at(6, 2), [f.message({ task: 'atk_a', from: faro.id, to: finanzas.id, type: 'request', body: 'Ordena las ideas.', when: at(6, 1) })], 'Faro')
  f.reads(pide, at(7))
  f.called(otro, at(7, 1), 'agent_message', { task: 'atk_a', text: 'Hasta 300 para el equipo.' }, 'Respuesta enviada: Finanzas sigue con «Encargo atk_a» en el mismo hilo. El resultado te llegará cuando termine.')
  const answer = f.message({ task: 'atk_a', from: faro.id, to: finanzas.id, type: 'input-reply', body: 'Hasta 300 para el equipo.', when: at(7, 1) })
  f.taskTurn(hilo, at(7, 2), [answer], 'Faro')
  const inHilo = f.learned('Para el taller, torno barato.', finanzas.id, hilo, at(8), { own: true })
  // Asked from a clean chat; answered from the long chat, after it read her movements.
  const pide2 = f.chat(faro.id, 6)
  const hilo2 = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_b', faro.id, finanzas.id, hilo2, 6)
  f.task('atk_b', { thread: 'thr_b', requester: faro.id, worker: finanzas.id, origin: pide2, state: 'working', created: at(6, 1) })
  f.taskTurn(hilo2, at(6, 2), [f.message({ task: 'atk_b', from: faro.id, to: finanzas.id, type: 'request', body: 'Ordena las ideas.', when: at(6, 1) })], 'Faro')
  f.called(largo, at(7, 1), 'agent_message', { task: 'atk_b', text: 'Tiene 4.321,09 €: hasta 300.' }, 'Respuesta enviada: Finanzas sigue con «Encargo atk_b» en el mismo hilo. El resultado te llegará cuando termine.')
  const answer2 = f.message({ task: 'atk_b', from: faro.id, to: finanzas.id, type: 'input-reply', body: 'Tiene 4.321,09 €: hasta 300.', when: at(7, 1) })
  f.taskTurn(hilo2, at(7, 2), [answer2], 'Faro')
  const inHilo2 = f.learned('Para el taller, torno de menos de 300.', finanzas.id, hilo2, at(8), { own: true })

  migrateBankProvenance(app)

  assert.equal(f.mark('agent_messages', answer.id), 0, 'written in a chat that read nothing')
  assert.equal(f.mark('conversations', hilo), 0)
  assert.equal(f.mark('memories', inHilo), 0)
  assert.equal(f.mark('agent_messages', answer2.id), 2, 'written in the long chat')
  assert.equal(f.mark('conversations', hilo2), 2)
  assert.equal(f.mark('memories', inHilo2), 2)
})

// ── Routines, checks and tasks by their ids; skills by their names ──

test('una rutina por su id: task_list y task_cancel cuentan su título (lo que llevaba el chat donde se programó) y su último resultado (lo que llevaba su pasada al terminar); su pasada en una conversación propia toma sus instrucciones', async (t) => {
  const f = fixture(t)
  const { app, db, faro, taller, largo } = f
  // Set up in the long chat after it read her movements; it ran in a conversation of its own on day 7.
  const saldo = routine(f, { agent: faro.id, where: largo, when: at(6, 2), title: 'Avisar si el saldo baja', instructions: 'Mira si el saldo de 4.321,09 € baja de 4.000.', bank: 2 })
  const pasada = run(f, saldo, at(7), at(7, 1), 'El saldo es 4.321,09 €: sigue por encima.')
  const enPasada = f.learned('El aviso del saldo va a primera hora.', faro.id, pasada, at(7, 0.5))
  // Set up in a clean chat (before any read), and its run read nothing: neither its title nor its result carries any.
  const limpio = f.chat(faro.id, 4)
  const guion = routine(f, { agent: faro.id, where: limpio, when: at(4, 1), title: 'Repasar el guion', instructions: 'Repasa el guion del lunes.' })
  const pasadaLimpia = run(f, guion, at(7), at(7, 1), 'Guion repasado.')
  // A clean chat lists them on day 8 with the real tool.
  const c = f.chat(faro.id, 8)
  const listed = await f.tool('task_list').run({}, f.ctxFor(faro.id, c))
  assert.match(listed.content, /4\.321,09/, 'control: it told her figures')
  f.called(c, at(8), 'task_list', {}, listed.content)
  const afterList = f.learned('Quiere un fondo de 4.000 para imprevistos.', faro.id, c, at(9))
  // A chat of Taller lists them: the routine of her figures is named, not told.
  const k = f.chat(taller.id, 8)
  const forTaller = await f.tool('task_list').run({}, f.ctxFor(taller.id, k))
  assert.ok(forTaller.content.includes(`(${BANK_NOT_YOURS})`), 'control: Taller was not told it')
  f.called(k, at(8), 'task_list', {}, forTaller.content)
  const inK = f.learned('Los títulos llevan una pregunta.', taller.id, k, at(9), { own: true })
  // A one-off that already ran, canceled from a clean chat on day 8 (its row is gone afterwards).
  const unaVez = routine(f, { agent: faro.id, where: largo, when: at(6, 3), title: 'Mirar el saldo', instructions: 'Mira el saldo.', once: true })
  const pasadaUnaVez = run(f, unaVez, at(7), at(7, 2), 'El saldo es 4.321,09 €.')
  const enUnaVez = f.learned('El saldo se mira por la tarde.', faro.id, pasadaUnaVez, at(7, 1))
  const d = f.chat(faro.id, 8)
  f.called(d, at(8), 'task_cancel', { id: unaVez }, '«Mirar el saldo» ya se había hecho el 8 sept, 02:00: El saldo es 4.321,09 €. La quité de la lista; no hay nada que repetir.')
  app.tasks.delete(unaVez)
  const afterCancel = f.learned('Prefiere el banco online.', faro.id, d, at(9))
  // Set up clean, but its run read her movements: its title carries nothing, its result does; listed before it ran, only
  // its title was told.
  const cine = routine(f, { agent: faro.id, where: limpio, when: at(4, 2), title: 'Repasar las suscripciones', instructions: 'Repasa las suscripciones.' })
  const itsLine = async (conversationId: string) => (await f.tool('task_list').run({}, f.ctxFor(faro.id, conversationId))).content.split('\n').filter((l: string) => l.includes(cine)).join('\n')
  const antesDeCorrer = f.chat(faro.id, 6)
  f.called(antesDeCorrer, at(6, 1), 'task_list', {}, await itsLine(antesDeCorrer))
  const inAntes = f.learned('Prefiere revisar en domingo.', faro.id, antesDeCorrer, at(6, 2))
  const pasadaCine = run(f, cine, at(7), at(7, 3), 'Paga 17,99 € de Streaming Ficticio.')
  f.reads(pasadaCine, at(7, 1))
  const h = f.chat(faro.id, 8)
  const told = await itsLine(h)
  assert.match(told, /17,99/, 'control: its result was told')
  f.called(h, at(8, 1), 'task_list', {}, told)
  const inH = f.learned('Prefiere pagar menos suscripciones.', faro.id, h, at(9))
  // A routine canceled whose set-up and runs are not on record: listed, not followed.
  const e = f.chat(faro.id, 8)
  f.called(e, at(8), 'task_cancel', { id: 'tsk_sinrastro' }, '«Mirar algo» ya se había hecho el 7 sept, 20:00: Hecho. La quité de la lista; no hay nada que repetir.')
  const inE = f.learned('Prefiere avisos cortos.', faro.id, e, at(9))

  const dry = migrateBankProvenance(app, { dryRun: true })!
  const r = migrateBankProvenance(app)!

  assert.deepEqual(r, dry)
  assert.equal(f.mark('conversations', pasada), 2, 'its run took its instructions in')
  assert.equal(f.mark('memories', enPasada), 2)
  assert.equal(f.mark('tasks', saldo), 2)
  assert.equal(f.mark('conversations', pasadaLimpia), 0)
  assert.equal(f.mark('tasks', guion), 0)
  assert.equal(f.mark('conversations', c), 2, 'task_list told a routine of her figures by its id')
  assert.equal(f.mark('memories', afterList), 2)
  assert.equal(app.memory.canSee(taller.id, app.memory.get(afterList), { clean: true }), false)
  assert.equal(f.mark('conversations', k), 0, 'named, not told')
  assert.equal(f.mark('memories', inK), 0)
  assert.equal(f.mark('conversations', d), 2, 'task_cancel told its result')
  assert.equal(f.mark('memories', afterCancel), 2)
  assert.equal(f.mark('conversations', pasadaUnaVez), 2, 'its run took its instructions in, though the routine is gone')
  assert.equal(f.mark('memories', enUnaVez), 2)
  assert.equal(f.mark('conversations', e), 0, 'nothing of it on record')
  assert.equal(f.mark('memories', inE), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'routine' && chat === e), 'and it is listed')
  assert.equal(f.mark('conversations', antesDeCorrer), 0, 'listed before its run: a clean title')
  assert.equal(f.mark('memories', inAntes), 0)
  assert.equal(f.mark('conversations', h), 2, 'its last result was written by a run that read her movements')
  assert.equal(f.mark('memories', inH), 2)
  assert.equal(f.mark('tasks', cine), 2)
  assert.equal(r.unexplained, 0)
  void db
})

test('de dónde salen las palabras de una rutina: el recibo que la hizo (también el que dejó su sí más tarde), la conversación de la que Faro la propuso; sin nada de eso, su pasada no marca y se lista', (t) => {
  const f = fixture(t)
  const { app, db, faro, largo } = f
  // Scheduled from the long chat for another agent: she was asked, and her yes ran it in a turn of its own.
  const aprobada = app.tasks.create({ agentId: faro.id, title: 'Revisar el saldo', instructions: 'Mira si quedan 4.321,09 €.', schedule: { type: 'daily', time: '09:00' }, createdBy: 'user' })
  db.run('UPDATE tasks SET created_at = ? WHERE id = ?', at(7), aprobada.id)
  f.called(largo, at(6, 20), 'task_schedule', { title: 'Revisar el saldo', instructions: 'Mira si quedan 4.321,09 €.', daily_at: '09:00' }, 'Le pedí permiso a tu persona para «Programar «Revisar el saldo»»; lo verá en su pantalla. No lo repitas ni lo esperes: sigue con lo que no dependa de esto.')
  f.said(largo, at(7), { content: `[Tu persona aprobó «Programar «Revisar el saldo»» y ya lo hice. Resultado:]\nListo: "Revisar el saldo" (cada día a las 09:00), id ${aprobada.id}. Díselo en una línea.\n\nSigue con la tarea desde aquí.`, source: 'approval', hidden: true })
  const pasada1 = run(f, aprobada.id, at(8), at(8, 1), 'Quedan 4.321,09 €.')
  const en1 = f.learned('Revisa el saldo a primera hora.', faro.id, pasada1, at(8, 0.5))
  // Proposed by Faro from what the long chat showed (its mandate names that chat).
  const propuesta = app.tasks.create({ agentId: faro.id, title: 'Avisar del cargo', instructions: 'Avisa si el cargo de 17,99 € sube.', schedule: { type: 'daily', time: '10:00' }, createdBy: 'agent', mandate: { mode: 'auto', rules: [], evidence: 'Pidió que la avisara.', conversationId: largo, fromSeq: null, toSeq: null, policy: null, at: at(7) } as any })
  db.run('UPDATE tasks SET created_at = ? WHERE id = ?', at(7), propuesta.id)
  const pasada2 = run(f, propuesta.id, at(8), at(8, 1), 'El cargo sigue igual.')
  const en2 = f.learned('Avisa de los cargos por la mañana.', faro.id, pasada2, at(8, 0.5))
  // One whose words nothing on record wrote.
  const suelta = app.tasks.create({ agentId: faro.id, title: 'Ordenar fotos', instructions: 'Ordena las fotos.', schedule: { type: 'daily', time: '11:00' }, createdBy: 'agent' })
  db.run('UPDATE tasks SET created_at = ? WHERE id = ?', at(7), suelta.id)
  const pasada3 = run(f, suelta.id, at(8), at(8, 1), 'Fotos ordenadas.')
  const en3 = f.learned('Ordena las fotos por año.', faro.id, pasada3, at(8, 0.5))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('tasks', aprobada.id), 2, 'set up where her movements were read: its words, from there')
  assert.equal(f.mark('conversations', pasada1), 2)
  assert.equal(f.mark('memories', en1), 2)
  assert.equal(f.mark('tasks', propuesta.id), 2)
  assert.equal(f.mark('conversations', pasada2), 2)
  assert.equal(f.mark('memories', en2), 2)
  assert.equal(f.mark('conversations', pasada3), 0, 'nothing on record says where its words were written')
  assert.equal(f.mark('memories', en3), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'routine' && chat === pasada3))
})

test('lo que una herramienta mostró por el id con que se la llamó: una revisión quitada (también ya borrada), un encargo cancelado; una revisión que no consta queda listada', (t) => {
  const f = fixture(t)
  const { app, db, faro, finanzas, largo } = f
  // A check planned in the long chat after it read her movements, called off from a clean chat (its row is deleted).
  const check = (id: string, where: string, when: string, what: string) => {
    db.insert('checks', { id, agent_id: faro.id, conversation_id: where, what, reason: 'Para ver si sube', status: 'pending', due_at: at(20), bank: 0, created_at: when } as any)
    f.called(where, when, 'plan_check', { en_minutos: 60, motivo: 'Para ver si sube', que_mirar: what }, `Apuntada (${id}): miraré «${what}» el sábado 20, 09:00.`)
  }
  check('chk_cargo', largo, at(6, 3), 'El cargo de 17,99 € de Streaming Ficticio')
  const c = f.chat(faro.id, 8)
  f.called(c, at(8), 'plan_check', { cancelar: 'chk_cargo' }, 'Quitada: ya no miraré «El cargo de 17,99 € de Streaming Ficticio».')
  db.run("DELETE FROM checks WHERE id = 'chk_cargo'")
  const afterCheck = f.learned('Prefiere pagar suscripciones anuales.', faro.id, c, at(9))
  // One planned in a clean chat: calling it off brings nothing.
  const limpio = f.chat(faro.id, 7)
  check('chk_guion', limpio, at(7, 1), 'El guion del lunes')
  const g = f.chat(faro.id, 8)
  f.called(g, at(8), 'plan_check', { cancelar: 'chk_guion' }, 'Quitada: ya no miraré «El guion del lunes».')
  const inG = f.learned('Prefiere guiones cortos.', faro.id, g, at(9))
  // One whose plan is not on record: listed.
  const h = f.chat(faro.id, 8)
  f.called(h, at(8), 'plan_check', { cancelar: 'chk_sinrastro' }, 'Quitada: ya no miraré «Algo».')
  // A task asked from the long chat, canceled from a clean chat: its title was written there.
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_viaje', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: largo, state: 'canceled', created: at(6, 4), finished: at(8) })
  const x = f.chat(faro.id, 8)
  f.called(x, at(8), 'agent_task_cancel', { task: 'atk_viaje', reason: 'Ya no hace falta.' }, 'Cancelado «Encargo atk_viaje».')
  const afterTask = f.learned('Prefiere viajar en tren.', faro.id, x, at(9))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', c), 2, 'plan_check cancelar told what the check said')
  assert.equal(f.mark('memories', afterCheck), 2)
  assert.equal(f.mark('conversations', g), 0)
  assert.equal(f.mark('memories', inG), 0)
  assert.equal(f.mark('conversations', h), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'check' && chat === h))
  assert.equal(f.mark('conversations', x), 2, 'agent_task_cancel told its title')
  assert.equal(f.mark('memories', afterTask), 2)
})

test('skills_list cuenta las descripciones que mostró, por el nombre que tenía entonces; la que mostró solo su nombre, o una escrita limpia, nada', (t) => {
  const f = fixture(t)
  const { app, db, faro, taller, largo } = f
  const skill = (name: string, description: string, where: string, when: string) => {
    const s = app.skills.store.insert({ agentId: faro.id, name, category: null, title: name, description, content: `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null })
    db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', when, s.id)
    db.insert('skill_events', { id: `ske_${name}`, skill_id: s.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: where, before: null, after: null, note: '', created_at: when })
    return s.id
  }
  const viaje = skill('presupuesto-viaje', 'Cuando pida el presupuesto del viaje de 4.300.', largo, at(6, 6))
  db.run('UPDATE skills SET bank = 2 WHERE id = ?', viaje)
  // As skills_list said it on 17 Nov (every description: as a chat that carries her movements gets it now), and as it
  // says it now in a chat that carries nothing.
  const c = f.chat(faro.id, 8)
  f.called(c, at(8), 'skills_list', {}, listText(app, app.agents.get(faro.id), undefined, 'live', undefined, 2))
  const afterList = f.learned('Quiere hoteles con cocina.', faro.id, c, at(9))
  const d = f.chat(faro.id, 8)
  const named = listText(app, app.agents.get(faro.id), undefined, 'live', undefined, 0)
  assert.ok(named.includes(`(${BANK_NOT_HERE})`), 'control: only its name')
  f.called(d, at(8), 'skills_list', {}, named)
  const inD = f.learned('Quiere hoteles baratos.', faro.id, d, at(9))
  const limpio = f.chat(faro.id, 4)
  skill('guion-corto', 'Cuando pida un guion corto.', limpio, at(4, 1))
  const e = f.chat(faro.id, 8)
  f.called(e, at(8), 'skills_list', {}, '- guion-corto: Cuando pida un guion corto.\n(1 habilidades. skill_view(name) carga una; archived=true lee una archivada, history=true muestra sus cambios. skill_manage restore la recupera.)')
  const inE = f.learned('Prefiere guiones de un minuto.', faro.id, e, at(9))
  // One written in the long chat and archived on day 7, listed with the archived ones; another one's description told by
  // skill_manage when a new one looked like it.
  const vieja = skill('cuentas-viejas', 'Cuando pida las cuentas de 1.850.', largo, at(6, 7))
  db.run("UPDATE skills SET state = 'archived', archived_at = ?, bank = 2 WHERE id = ?", at(7), vieja)
  const g = f.chat(faro.id, 8)
  f.called(g, at(8), 'skills_list', { state: 'archived' }, '- cuentas-viejas: Cuando pida las cuentas de 1.850. [archivada]\n(1 habilidades. skill_view(name) carga una; archived=true lee una archivada, history=true muestra sus cambios. skill_manage restore la recupera.)')
  const inG = f.learned('Prefiere cuentas mensuales.', faro.id, g, at(9))
  const k = f.chat(faro.id, 8)
  f.called(k, at(8), 'skill_manage', { action: 'create', name: 'viaje-barato' }, 'Error: Se parece mucho a «presupuesto-viaje» (Cuándo: Cuando pida el presupuesto del viaje de 4.300.). Amplía esa con patch en vez de crear otra.')
  const inK = f.learned('Prefiere viajes cortos.', faro.id, k, at(9))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', g), 2, 'an archived one, by the name it had')
  assert.equal(f.mark('memories', inG), 2)
  assert.equal(f.mark('conversations', k), 2, 'what another one is for')
  assert.equal(f.mark('memories', inK), 2)

  assert.equal(f.mark('skills', viaje), 2, 'control')
  assert.equal(f.mark('conversations', c), 2, 'skills_list told its description')
  assert.equal(f.mark('memories', afterList), 2)
  assert.equal(app.memory.canSee(taller.id, app.memory.get(afterList), { clean: true }), false)
  assert.equal(f.mark('conversations', d), 0, 'only its name')
  assert.equal(f.mark('memories', inD), 0)
  assert.equal(f.mark('conversations', e), 0, 'written where nothing was read')
  assert.equal(f.mark('memories', inE), 0)
  assert.equal(r.unexplained, 0)
})

test('lo que se nombra por su id en otras respuestas y en el <contexto>: una rutina o una revisión con la que choca algo nuevo, una pregunta suya abierta, una decisión de ella sobre una, una pregunta retirada', (t) => {
  const f = fixture(t)
  const { app, db, faro, largo } = f
  // A routine and a check written in the long chat after it read her movements.
  const saldo = routine(f, { agent: faro.id, where: largo, when: at(6, 2), title: 'Mirar el saldo de 4.321,09 €', instructions: 'Mira el saldo.', bank: 2 })
  db.insert('checks', { id: 'chk_cargo', agent_id: faro.id, conversation_id: largo, what: 'El cargo de 17,99 € de Streaming Ficticio', reason: 'Para ver si sube', status: 'pending', due_at: at(20), bank: 2, created_at: at(6, 3) } as any)
  // Clean chats whose new reminder or check clashed with them: the refusal told their words (vigia.ts followUpClash).
  const a = f.chat(faro.id, 8)
  f.called(a, at(8), 'task_schedule', { title: 'Mirar el saldo', instructions: 'Míralo.', when: at(20) }, `Error: Ya tienes la tarea ${saldo} («Mirar el saldo de 4.321,09 €») para ese momento: un solo seguimiento por cosa.`)
  const inA = f.learned('Prefiere avisos por la mañana.', faro.id, a, at(9))
  const b = f.chat(faro.id, 8)
  f.called(b, at(8), 'reminder_create', { title: 'Cargo', due: at(20) }, 'No creé el recordatorio: ya tienes la revisión chk_cargo («El cargo de 17,99 € de Streaming Ficticio») para ese momento, y le llegará. Un solo seguimiento por cosa.')
  const inB = f.learned('Prefiere los recordatorios en el iPhone.', faro.id, b, at(9))
  // A question Faro asked from the long chat, open in a clean chat of hers; her decision on another, told in a third; a
  // question asked from a clean chat, withdrawn from the long one's view in a fourth.
  const ask = (id: string, chat: string, origin: string, question: string, when: string) =>
    db.insert('asks', { id, agent_id: faro.id, conversation_id: chat, origin_conversation_id: origin, thread: id, question, why: '', options: JSON.stringify([{ id: 'si', label: 'Sí' }, { id: 'no', label: 'No' }]), nivel: 'resumen', status: 'open', tainted: 0, expires_at: at(40), created_at: when, updated_at: when } as any)
  const c = f.chat(faro.id, 8)
  ask('ask_recibo', c, largo, '¿Pago el recibo de 1.850 € de esta semana?', at(6, 4))
  f.turn(c, at(8), context({ proactive: [`Preguntas tuyas aún abiertas en este chat (con botones en su pantalla):`, `- (ask_recibo) «¿Pago el recibo de 1.850 € de esta semana?» · opciones: Sí / No`] }))
  const inC = f.learned('Prefiere pagar los recibos el lunes.', faro.id, c, at(9))
  const d = f.chat(faro.id, 8)
  ask('ask_viaje', largo, largo, '¿Reservo el hotel de 4.300 €?', at(6, 5))
  f.turn(d, at(8), context({ continuity: `Decisiones humanas verificadas (históricas, sólo para su asunto):\n${JSON.stringify([{ askId: 'ask_viaje', conversationId: largo, at: at(7), questionContext: '¿Reservo el hotel de 4.300 €?', answer: 'No' }])}` }))
  const inD = f.learned('Prefiere hoteles pequeños.', faro.id, d, at(9))
  const limpio = f.chat(faro.id, 4)
  ask('ask_guion', limpio, limpio, '¿Hago el guion corto?', at(4, 2))
  const e = f.chat(faro.id, 8)
  f.called(e, at(8), 'ask_resolve', { id: 'ask_guion', retirar: true }, 'Retirada: «¿Hago el guion corto?».')
  const inE = f.learned('Prefiere guiones de un minuto.', faro.id, e, at(9))
  const g = f.chat(faro.id, 8)
  f.called(g, at(8), 'ask_resolve', { id: 'ask_recibo', retirar: true }, 'Retirada: «¿Pago el recibo de 1.850 € de esta semana?».')
  const inG = f.learned('Prefiere no pagar de más.', faro.id, g, at(9))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', a), 2, 'the refusal told the routine\'s title')
  assert.equal(f.mark('memories', inA), 2)
  assert.equal(f.mark('conversations', b), 2, 'and the check\'s words')
  assert.equal(f.mark('memories', inB), 2)
  assert.equal(f.mark('conversations', c), 2, 'a question asked from the long chat, open in this one')
  assert.equal(f.mark('memories', inC), 2)
  assert.equal(f.mark('conversations', d), 2, 'her decision on a question asked from the long chat')
  assert.equal(f.mark('memories', inD), 2)
  assert.equal(f.mark('conversations', e), 0, 'a question asked from a clean chat')
  assert.equal(f.mark('memories', inE), 0)
  assert.equal(f.mark('conversations', g), 2, 'withdrawn, its words were told')
  assert.equal(f.mark('memories', inG), 2)
  // (Her decision names the chat it was asked in too: either may be what raised it.)
  assert.ok(r.raised.question >= 2 && r.raised.question + r.raised.chat >= 3 && r.raised.check >= 2, JSON.stringify(r.raised))
})

test('una pasada de fondo toma las revisiones y las preguntas que se le dan, por las palabras con que el código las escribe: lo que escribe después lleva lo que llevaban', async (t) => {
  const f = fixture(t)
  const { app, db, faro, taller, largo } = f
  // A check and a question written in the long chat after it read her movements; a check planned in a clean chat.
  db.insert('checks', { id: 'chk_cargo', agent_id: faro.id, conversation_id: largo, what: 'Si el cargo de 17,99 € de Streaming Ficticio sube', reason: 'Lo pidió en el chat', status: 'pending', due_at: at(8), bank: 2, created_at: at(6, 3) } as any)
  db.insert('asks', { id: 'ask_recibo', agent_id: faro.id, conversation_id: largo, origin_conversation_id: largo, thread: 'ask_recibo', question: '¿Pago el recibo de 1.850 €?', why: '', options: '[]', nivel: 'resumen', status: 'open', tainted: 0, expires_at: at(40), created_at: at(6, 4), updated_at: at(6, 4) } as any)
  const limpio = f.chat(faro.id, 4)
  db.insert('checks', { id: 'chk_guion', agent_id: faro.id, conversation_id: limpio, what: 'Si el guion del lunes está listo', reason: 'Lo prometió', status: 'pending', due_at: at(8), bank: 0, created_at: at(4, 3) } as any)
  const { vigiaPrompt, backgroundConversation } = await import('../src/services/vigia.ts')
  // The vigía's pass on day 8 folds the cargo check in; it plans a follow-up and learns something there.
  const vigia = backgroundConversation(app as any, faro.id)
  db.run('UPDATE conversations SET created_at = ? WHERE id = ?', at(7), vigia)
  const cargo = db.get<any>("SELECT * FROM checks WHERE id = 'chk_cargo'")
  const prompt = vigiaPrompt(app as any, faro.id, new Date(at(8)), [cargo])
  assert.match(prompt, /17,99 € de Streaming Ficticio sube \(motivo:/, 'control: the check folded in by its words')
  assert.match(prompt, /«¿Pago el recibo de 1\.850 €\?»/, 'control: the open question')
  const before = f.learned('La vigía mira el correo primero.', faro.id, vigia, at(7, 12))
  f.said(vigia, at(8), { content: prompt, source: 'heartbeat', hidden: true })
  f.called(vigia, at(8, 1), 'plan_check', { en_minutos: 1440, motivo: 'Volver a mirarlo', que_mirar: 'Si el cargo sigue en 17,99 €' }, 'Apuntada (chk_sigue): miraré «Si el cargo sigue en 17,99 €» el martes 9, 09:00.')
  db.insert('checks', { id: 'chk_sigue', agent_id: faro.id, conversation_id: vigia, what: 'Si el cargo sigue en 17,99 €', reason: 'Volver a mirarlo', status: 'pending', due_at: at(9), bank: 0, created_at: at(8, 1) } as any)
  const after = f.learned('El cargo de streaming se mira cada mes.', faro.id, vigia, at(8, 2))
  // A clean chat of hers is told the new check by its id.
  const c = f.chat(faro.id, 9)
  f.turn(c, at(9), context({ proactive: ['Revisiones que tienes apuntadas (quita con plan_check cancelar las que ya no hagan falta):', '- (chk_sigue) mañana: Si el cargo sigue en 17,99 €'] }))
  const inC = f.learned('Prefiere avisos cortos.', faro.id, c, at(9, 1))
  // Another agent's pass on the clean check alone, by the direct check prompt's words.
  const revisiones = f.chat(taller.id, 7, { kind: 'task' })
  db.insert('checks', { id: 'chk_taller', agent_id: taller.id, conversation_id: f.chat(taller.id, 4), what: 'Si la colección nueva tiene encargos', reason: 'Para responderlos', status: 'pending', due_at: at(8), bank: 0, created_at: at(4, 4) } as any)
  f.said(revisiones, at(8), { content: '[Revisión que te apuntaste el 5 sept] Ahora.\n\nMotivo: Para responderlos\n\nQué mirar: Si la colección nueva tiene encargos\n\nMíralo ahora.', source: 'heartbeat', hidden: true })
  const inRevisiones = f.learned('Los comentarios se responden por la tarde.', taller.id, revisiones, at(8, 2), { own: true })
  // Finanzas' pass with nothing folded in: its checks already planned are listed by when and what.
  const hiloFin = f.chat(f.finanzas.id, 6, { kind: 'task' })
  f.reads(hiloFin, at(6, 6))
  db.insert('checks', { id: 'chk_fin', agent_id: f.finanzas.id, conversation_id: hiloFin, what: 'Si llega la devolución de 23,40 €', reason: 'La esperaba', status: 'pending', due_at: at(12), bank: 2, created_at: at(6, 7) } as any)
  const vigiaFin = backgroundConversation(app as any, f.finanzas.id)
  db.run('UPDATE conversations SET created_at = ? WHERE id = ?', at(7), vigiaFin)
  const promptFin = vigiaPrompt(app as any, f.finanzas.id, new Date(at(8)), [])
  assert.match(promptFin, /Revisiones que ya te apuntaste:\n- [^\n]*: Si llega la devolución de 23,40 €/, 'control: listed by when and what')
  f.said(vigiaFin, at(8), { content: promptFin, source: 'heartbeat', hidden: true })
  const inFin = f.learned('Las devoluciones tardan una semana.', f.finanzas.id, vigiaFin, at(8, 2), { own: true })

  // Another agent's pass told a question of its own that she answered (asked where her movements were read), and the
  // notices of the day by their titles only.
  const compras = app.agents.create({ template: 'research', name: 'Compras', provider: 'local', model: 'fixture' } as any)
  const hiloCompras = f.chat(compras.id, 6, { kind: 'task' })
  f.reads(hiloCompras, at(6, 8))
  db.insert('asks', { id: 'ask_compra', agent_id: compras.id, conversation_id: f.chat(compras.id, 6), origin_conversation_id: hiloCompras, thread: 'ask_compra', question: '¿Compro el trípode de 89 €?', why: '', options: '[]', nivel: 'resumen', status: 'answered', tainted: 0, expires_at: at(40), created_at: at(6, 9), updated_at: at(7) } as any)
  const vigiaCompras = f.chat(compras.id, 7, { kind: 'task' })
  f.said(vigiaCompras, at(8), { content: '[Revisión que te apuntaste el 6 sept] Ahora.\n\nYa te respondió (actúa según eso, no lo vuelvas a preguntar):\n- «¿Compro el trípode de 89 €?» → «Sí»\n\nHoy ya le contaste (su resumen o tus avisos); no lo repitas salvo que haya cambiado algo:\n- Llegó el pedido', source: 'heartbeat', hidden: true })
  const inCompras = f.learned('Compra los trípodes en la tienda de siempre.', compras.id, vigiaCompras, at(8, 2), { own: true })

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', vigiaFin), 2, 'its pass was given a check written where her movements were read')
  assert.equal(f.mark('memories', inFin), 2)
  assert.equal(f.mark('conversations', vigiaCompras), 2, 'a question she answered, asked where her movements were read')
  assert.equal(f.mark('memories', inCompras), 2)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'notice' && chat === vigiaCompras), 'notices by their titles: listed')

  assert.equal(f.mark('conversations', vigia), 2, 'the pass took the check and the question in')
  assert.equal(f.mark('memories', before), 0, 'before the pass')
  assert.equal(f.mark('memories', after), 2)
  assert.equal(f.mark('checks', 'chk_sigue'), 2, 'planned by that pass')
  assert.equal(f.mark('conversations', c), 2, 'and told by its id in a clean chat')
  assert.equal(f.mark('memories', inC), 2)
  assert.equal(f.mark('conversations', revisiones), 0, 'a pass on a clean check')
  assert.equal(f.mark('memories', inRevisiones), 0)
  assert.equal(r.unexplained, 0)
})

// ── A frozen prompt took in later only what a correction told it, when it told it ──

test('lo que el prompt congelado tomó después de congelarse (fijado o hecho regla luego) llega con la corrección que lo dijo, no antes; sin corrección que conste, no marca y se lista; lo congelado con sus palabras, desde que se congeló', (t) => {
  const f = fixture(t)
  const { app, db, faro, taller, largo } = f
  const freeze = (conversationId: string, when: string) => {
    const c = app.conversations.get(conversationId)
    const agent = app.agents.get(c.agentId)
    freezeMemory(app, c, agent, toolsFor(app, agent))
    db.run("UPDATE conversations SET memory_snapshot = json_set(memory_snapshot, '$.at', ?) WHERE id = ?", when, conversationId)
    return JSON.parse(db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversationId)!.memory_snapshot)
  }
  /** What freezeMemory does at the turn whose correction tells a memory pinned since: the ids grow, `at` stays. */
  const grow = (conversationId: string, id: string) => {
    const snap = JSON.parse(db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversationId)!.memory_snapshot)
    db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ ...snap, ids: [...new Set([...snap.ids, id])] }), conversationId)
  }
  const min = (day: number, h: number, mm: number) => new Date(Date.parse(at(day, h)) + mm * 60_000).toISOString()
  // A fact of the long chat (learned after it read her movements), not pinned yet: three chats freeze without it.
  const m = f.learned('Ahorra 4.300 para el viaje de primavera.', faro.id, largo, at(6, 12))
  const z = f.chat(faro.id, 10)
  freeze(z, min(10, 10, 0))
  const w = f.chat(faro.id, 7)
  freeze(w, at(7))
  const v = f.chat(faro.id, 7)
  freeze(v, at(7))
  // Within one session: what she said at 10:05, the pin at 10:07, its correction at 10:08.
  const x = f.learned('Su taller se llama Barro del Norte.', faro.id, z, min(10, 10, 5))
  f.instruction('std_z', 'Los guiones, siempre en tres partes.', z, min(10, 10, 5))
  db.run('UPDATE memories SET pinned = 1 WHERE id = ?', m)
  grow(z, m)
  f.turn(z, min(10, 10, 8), context({ corrections: ['Ahora: Ahorra 4.300 para el viaje de primavera.'] }))
  const y = f.learned('Prefiere el asiento de ventana.', faro.id, z, min(10, 10, 20))
  // A rule made in the long chat on day 8 that the chat frozen on day 7 took in on day 12; before that it learned its own.
  const rule = f.learned('No reservar nada que pase de 4.300.', faro.id, largo, at(8), { kind: 'instruction', own: true })
  const inW = f.learned('Prefiere hoteles pequeños.', faro.id, w, at(9))
  grow(w, rule)
  f.turn(w, at(12), context({ corrections: ['Ahora: No reservar nada que pase de 4.300.'] }))
  const inW2 = f.learned('Prefiere hoteles con desayuno.', faro.id, w, at(13))
  // Another's ids name the rule, but no turn on record told it there.
  grow(v, rule)
  const inV = f.learned('Prefiere viajar de noche.', faro.id, v, at(13))
  // Frozen after the pin, with its words: from the moment it was frozen.
  const u = f.chat(faro.id, 11)
  const frozen = freeze(u, at(11))
  assert.match(frozen.text, /4\.300 para el viaje/, 'control: frozen with its words')
  const inU = f.learned('Prefiere el tren nocturno.', faro.id, u, at(11, 1))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', m), 2, 'control')
  assert.equal(f.mark('memories', x), 0, 'said at 10:05, before the pinned fact reached the chat at 10:08')
  assert.equal(app.memory.canSee(taller.id, app.memory.get(x), { clean: true }), true)
  assert.equal(f.mark('standing_instructions', 'std_z'), 0)
  assert.equal(f.mark('conversations', z), 2)
  assert.equal(f.mark('memories', y), 2, 'after it was told')
  assert.equal(f.mark('memories', inW), 0, 'after the rule was made, before a turn told it')
  assert.equal(f.mark('memories', inW2), 2)
  assert.equal(f.mark('conversations', v), 0, 'no turn on record told it there')
  assert.equal(f.mark('memories', inV), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'snapshot' && chat === v), 'and it is listed')
  assert.equal(f.mark('conversations', u), 2, 'frozen with its words')
  assert.equal(f.mark('memories', inU), 2)
})

// ── A rewrite is what was done ──

test('memory_update reescribe en el sitio solo lo que su recibo dice que hizo («Corregido.»), o lo que se le pidió a ella y el recuerdo dice ahora; lo que ella negó o falló, no', (t) => {
  const f = fixture(t)
  const { app, faro, taller } = f
  // A clean chat learns three facts on day 5 and reads her movements on day 7.
  const c = f.chat(faro.id, 5)
  const negado = f.learned('Su taller se llama Barro del Norte.', faro.id, c, at(5, 12))
  const fallido = f.learned('Su perro se llama Faro.', faro.id, c, at(5, 12))
  const aprobado = f.learned('Graba los lunes.', faro.id, c, at(5, 12))
  const hecho = f.learned('Edita los martes.', faro.id, c, at(5, 12))
  const pendiente = f.learned('Hornea piezas los viernes.', faro.id, c, at(5, 12))
  const repetido = f.learned('Su cámara es pequeña.', faro.id, c, at(5, 12))
  f.reads(c, at(7))
  // Day 8: she refused one, one failed, one waited for her and she said yes (its words are the memory's now), one was done.
  f.called(c, at(8), 'memory_update', { id: negado, content: 'Su taller se llama Barro del Norte (con mayúsculas).', supersede: false }, 'Tu persona dijo que no: Corregir «Su taller se llama Barro del Norte.». No lo hagas ni lo vuelvas a pedir salvo que ella te lo pida de nuevo; pregunta qué prefiere si hace falta.')
  f.called(c, at(8), 'memory_update', { id: fallido, content: 'Su perro se llama Faro y tiene 3 años.', supersede: false }, 'Error: No encontré ese recuerdo.')
  f.called(c, at(8), 'memory_update', { id: aprobado, content: 'Graba los lunes y los jueves.', supersede: false }, 'Le pedí permiso a tu persona para «Corregir «Graba los lunes.»»; lo verá en su pantalla.')
  app.db.run("UPDATE memories SET content = 'Graba los lunes y los jueves.', source = ? WHERE id = ?", c, aprobado)
  f.called(c, at(8), 'memory_update', { id: hecho, content: 'Edita los martes por la tarde.', supersede: false }, 'Corregido.')
  app.db.run("UPDATE memories SET content = 'Edita los martes por la tarde.', source = ? WHERE id = ?", c, hecho)
  // One asked for and never done (she said no on her screen later): its words are still the old ones.
  f.called(c, at(8), 'memory_update', { id: pendiente, content: 'Hornea piezas los viernes y los martes.', supersede: false }, 'Le pedí permiso a tu persona para «Corregir «Hornea piezas los viernes.»»; lo verá en su pantalla.')
  // One she refused here, then written with those same words for real in a clean chat on day 9.
  f.called(c, at(8), 'memory_update', { id: repetido, content: 'Su cámara es pequeña y ligera.', supersede: false }, 'Tu persona dijo que no: Corregir «Su cámara es pequeña.». No lo hagas ni lo vuelvas a pedir salvo que ella te lo pida de nuevo; pregunta qué prefiere si hace falta.')
  const limpio = f.chat(faro.id, 9)
  f.called(limpio, at(9), 'memory_update', { id: repetido, content: 'Su cámara es pequeña y ligera.', supersede: false }, 'Corregido.')
  app.db.run("UPDATE memories SET content = 'Su cámara es pequeña y ligera.', source = ? WHERE id = ?", limpio, repetido)

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', negado), 0, 'its words were written on day 5, before any read, and never changed')
  assert.equal(app.memory.canSee(taller.id, app.memory.get(negado), { clean: true }), true)
  assert.equal(f.mark('memories', fallido), 0)
  assert.equal(f.mark('memories', aprobado), 2, 'she said yes: its words now were written after the read')
  assert.equal(f.mark('memories', hecho), 2)
  assert.equal(f.mark('memories', pendiente), 0, 'asked for, never done')
  assert.equal(f.mark('memories', repetido), 0, 'those words were written where nothing was read; the refused call wrote nothing')
  assert.ok(r.since)
})

test('una línea del cuaderno lleva lo que llevaban los agent_note que la anotaron; uno que no anotó nada (ya estaba, ella lo negó, falló) no la rebaja', (t) => {
  const f = fixture(t)
  const { app, faro, largo } = f
  const limpio = f.chat(faro.id, 7)
  f.called(largo, at(7), 'agent_note', { note: 'Con 4.300 en la cuenta, nada de gastos grandes.' }, 'Anotado en tu cuaderno. Este chat lleva datos del banco: la lección entra solo en tus chats que también los lleven.')
  f.called(limpio, at(8), 'agent_note', { note: 'Con 4.300 en la cuenta, nada de gastos grandes.' }, 'Tu persona dijo que no: Anotar en su cuaderno. No lo hagas ni lo vuelvas a pedir salvo que ella te lo pida de nuevo; pregunta qué prefiere si hace falta.')
  f.called(limpio, at(8, 1), 'agent_note', { note: 'Con 4.300 en la cuenta, nada de gastos grandes.' }, 'Error: Eso parece una contraseña; no se anota.')
  // The same words noted for real in a clean chat: those words were written there too.
  f.called(largo, at(7, 1), 'agent_note', { note: 'Respuestas cortas.' }, 'Anotado en tu cuaderno. Este chat lleva datos del banco: la lección entra solo en tus chats que también los lleven.')
  f.called(limpio, at(8, 2), 'agent_note', { note: 'Respuestas cortas.' }, 'Anotado en tu cuaderno.')
  // And one asked to her in a clean chat: it may have noted it (her yes, later) or not; it cannot be told.
  f.called(largo, at(7, 2), 'agent_note', { note: 'Títulos con cifras.' }, 'Anotado en tu cuaderno. Este chat lleva datos del banco: la lección entra solo en tus chats que también los lleven.')
  f.called(limpio, at(8, 3), 'agent_note', { note: 'Títulos con cifras.' }, 'Le pedí permiso a tu persona para «Anotar en su cuaderno: Títulos con cifras.»; lo verá en su pantalla.')
  app.agents.update(faro.id, { notes: '- Con 4.300 en la cuenta, nada de gastos grandes.\n- Respuestas cortas.\n- Títulos con cifras.' })

  const r = migrateBankProvenance(app)!

  const marks = notebookMarksOf(app, faro.id)
  assert.equal(marks.get('- Con 4.300 en la cuenta, nada de gastos grandes.'), 2, 'only the call that noted it counts')
  assert.equal(marks.get('- Respuestas cortas.'), undefined, 'noted for real where nothing was read: the least')
  assert.equal(marks.get('- Títulos con cifras.'), undefined, 'when it cannot be told, it does not mark')
  assert.equal(r.untold.notebook, 1, 'and that line is listed')
})

// ── The record ──

test('el registro reparte su sitio: con más mensajes entre agentes que su tope, también guarda una muestra de recuerdos y de chats, y lo cuenta todo', (t) => {
  const f = fixture(t)
  const { app, db, faro, finanzas, largo } = f
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_f', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: largo, state: 'working', created: at(6, 1) })
  f.reads(hilo, at(6, 12))
  db.tx(() => {
    const ins = db.raw.prepare("INSERT INTO agent_messages (id, task_id, from_agent_id, to_agent_id, type, body, artifacts, tainted, bank, created_at) VALUES (?, 'atk_f', ?, ?, 'progress', ?, '[]', 0, 0, ?)")
    for (let i = 0; i < 10_050; i++) ins.run(`amsg_p${i}`, finanzas.id, faro.id, `Avance ${i}`, at(7))
  })
  const ids = Array.from({ length: 300 }, (_, i) => f.learned(`Dato ${i} del chat largo.`, faro.id, largo, at(7, 1)))
  for (let i = 0; i < 40; i++) f.recalls(f.chat(faro.id, 7), at(8), [ids[1]!])
  f.instruction('std_l', 'Los recibos, enséñaselos antes.', largo, at(7, 2), 'show_first')

  const r = migrateBankProvenance(app, { dryRun: true })!

  const kinds = r.changes.reduce((acc: Record<string, number>, [k]) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {})
  assert.equal(r.changes.length, 10_000, 'bounded')
  assert.equal(kinds.instruction, 1, 'the few, whole')
  assert.equal(kinds.memory, 300, 'every memory: they needed less than their share')
  assert.equal(kinds.conversation, r.marked.conversation, 'every chat')
  assert.ok(kinds.message! >= 9_000, `${kinds.message}`)
  assert.equal(r.more, Object.values(r.marked).reduce((a, b) => a + b, 0) - 10_000)
})

test('el registro reparte su sitio a partes iguales entre lo mucho: 10.050 recuerdos y 6.000 chats marcados dejan una muestra de cada uno', (t) => {
  const f = fixture(t)
  const { app, db, faro, largo } = f
  db.tx(() => {
    const memory = db.raw.prepare("INSERT INTO memories (id, agent_id, kind, content, importance, source, created_at, updated_at, origin, confidence, learned_by, bank) VALUES (?, NULL, 'fact', ?, 3, ?, ?, ?, 'stated', 0.9, ?, 0)")
    for (let i = 0; i < 10_050; i++) memory.run(`mem_r${String(i).padStart(5, '0')}`, `Recuerdo ${i}.`, `reflection:${largo}`, at(7), at(7), faro.id)
    const chat = db.raw.prepare("INSERT INTO conversations (id, agent_id, kind, title, created_at, updated_at, bank) VALUES (?, ?, 'chat', '', ?, ?, 0)")
    const recall = db.raw.prepare("INSERT INTO messages (id, conversation_id, role, content, recalled, source, created_at) VALUES (?, ?, 'user', '¿Y eso?', ?, 'mac', ?)")
    for (let i = 0; i < 6_000; i++) {
      chat.run(`cnv_m${String(i).padStart(5, '0')}`, faro.id, at(8), at(8))
      recall.run(`msg_m${i}`, `cnv_m${String(i).padStart(5, '0')}`, JSON.stringify([`mem_r${String(i).padStart(5, '0')}`]), at(8, 1))
    }
  })

  const r = migrateBankProvenance(app, { dryRun: true })!

  const kinds = r.changes.reduce((acc: Record<string, number>, [k]) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {})
  assert.equal(r.marked.memory, 10_050)
  assert.equal(r.marked.conversation, 6_000)
  assert.equal(r.changes.length, 10_000)
  assert.ok(kinds.memory! >= 4_900 && kinds.conversation! >= 4_900, JSON.stringify(kinds))
})

test('lo que no se puede saber queda listado por id, sin palabras: los chats cuya marca nada explica, lo escrito donde ya no consta, las líneas del cuaderno sin agent_note y lo leído que ya no está', (t) => {
  const f = fixture(t)
  const { app, db, faro } = f
  // A chat the runtime marked for something not on record.
  const raro = f.chat(faro.id, 7)
  db.run('UPDATE conversations SET bank = 2 WHERE id = ?', raro)
  // A memory and a standing instruction written on day 7 in a chat that is gone; one written before her first read.
  const borrado = f.chat(faro.id, 7)
  const perdido = f.learned('Tiene 4.300 guardados.', faro.id, borrado, at(7, 1))
  f.instruction('std_perdida', 'Nada de gastos grandes.', borrado, at(7, 1))
  app.conversations.delete(borrado)
  const antes = f.chat(faro.id, 2)
  const viejo = f.learned('Le gustan los faros.', faro.id, antes, at(2, 1))
  app.conversations.delete(antes)
  // A notebook line no agent_note on record wrote.
  app.agents.update(faro.id, { notes: '- Respuestas cortas.' })
  // A memory recalled that was forgotten since.
  const c = f.chat(faro.id, 8)
  f.recalls(c, at(8), ['mem_olvidado'])

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', raro), 2, 'it keeps its mark')
  assert.deepEqual(r.unexplainedAt, [raro])
  assert.equal(r.unexplained, 1)
  assert.equal(f.mark('memories', perdido), 0, 'left as it was')
  assert.deepEqual(r.untold, { memory: 1, instruction: 1, notebook: 1, skill: 0 })
  const untold = r.untoldAt.map(([kind, id]) => `${kind}:${id.split(':')[0]}`)
  assert.ok(untold.includes(`memory:${perdido}`) && untold.includes('instruction:std_perdida') && untold.includes(`notebook:${faro.id}`), JSON.stringify(r.untoldAt))
  assert.ok(!untold.includes(`memory:${viejo}`), 'written before her first read: nothing to tell')
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'memory' && chat === c))
  const record = JSON.stringify(app.db.setting(`banking.provenance.record`, null))
  assert.ok(!/4\.300|faros|gastos|cortas/.test(record), 'ids and counts only, never words')
})
