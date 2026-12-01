import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

/*
 * The corrective bank-mark migration (services/bank-context.ts migrateBankProvenance) runs once on her real database and
 * nothing ever unmarks, so it marks only what the record says carried her bank data:
 * - what reaches the chat that asked for a task is what its words carried: the worker's own words (its result, its
 *   question, a failure it wrote itself) what its thread carried when it wrote them; Faro's own words about it (a
 *   refusal, an error, a cancellation) nothing;
 * - a line of what every agent reads (a frozen profile, a correction told since) is put to what wrote it by the exact
 *   words the code writes it with, never by shared key words; a line nothing on record wrote marks nothing;
 * - a read is followed by the ids its record holds; one whose record holds none (a memory_about card, an episode
 *   listing, a board line, an answer of agent_ask) marks nothing and is listed as unknown;
 * - a note of several lines carries its mark on each of its lines, at runtime and in the migration;
 * - her first bank connection is the first read that brought an account or a movement; an empty answer is no read.
 * Each history is laid out by hand, in days from a fixed start, with what reached each chat written as the runtime
 * writes it. Every name, merchant and figure is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { BANK_NOT_YOURS, bankRefusal, migrateBankProvenance, notebookMarks, PROVENANCE_RECORD } = await import('../src/services/bank-context.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { contextBlock } = await import('../src/agents/prompt.ts')
const { freezeMemory, memorySection } = await import('../src/memory/snapshot.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { organizedProfile } = await import('../src/memory/organization.ts')
const { memoryText } = await import('../src/memory/view.ts')
const { at, bankHistory } = await import('./support/bank-history.ts')
const { cpuNow } = await import('./support/wait.ts')

type AppT = InstanceType<typeof App>

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-cierre-'))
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
  const task = (id: string, o: { thread: string; requester: string; worker: string; origin: string; state: string; onDone?: string; error?: string; result?: string; created: string; finished?: string; delivered?: string; parent?: string }) =>
    app.db.insert('agent_tasks', { id, thread_id: o.thread, root_id: o.parent ?? id, parent_id: o.parent ?? null, requester_agent_id: o.requester, worker_agent_id: o.worker, origin_conversation_id: o.origin, title: `Encargo ${id}`, instructions: 'Unas ideas.', state: o.state, error: o.error ?? null, result: o.result ?? null, on_done: o.onDone ?? 'resume', budget_usd: 1, dedupe_key: id, bank: 0, created_at: o.created, updated_at: o.finished ?? o.created, finished_at: o.finished ?? null, delivered_at: o.delivered ?? null })
  const message = (id: string, o: { task?: string | null; from: string | null; to: string | null; type: string; body: string; when: string; delivered?: string }) =>
    app.db.insert('agent_messages', { id, task_id: o.task ?? null, from_agent_id: o.from, to_agent_id: o.to, type: o.type, body: o.body, artifacts: '[]', tainted: 0, bank: 0, delivered_at: o.delivered ?? null, created_at: o.when })
  return { app, faro, finanzas, taller, largo, thread, task, message, ...f }
}

/** A turn's <contexto> as the runtime writes it (agents/prompt.ts). */
const context = (input: Partial<Parameters<typeof contextBlock>[0]>) => contextBlock({ source: 'mac', memories: [], pendingApprovals: 0, ...input })

/** The prompt a chat froze, as the runtime freezes it now (memory/snapshot.ts), dated `when`. */
function freeze(app: AppT, conversationId: string, when: string): { text: string; skills?: string } {
  const c = app.conversations.get(conversationId)
  const agent = app.agents.get(c.agentId)
  freezeMemory(app, c, agent, toolsFor(app, agent))
  app.db.run("UPDATE conversations SET memory_snapshot = json_set(memory_snapshot, '$.at', ?) WHERE id = ?", when, conversationId)
  return JSON.parse(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversationId)!.memory_snapshot)
}

const ownRule = (app: AppT, agentId: string, level: number) => /Los títulos llevan una pregunta/.test(memorySection(app, app.agents.get(agentId), { bank: level }).text)

/** What follows the fenced messages in the text of a task's turn (agents/dispatch.ts TASK_NOTE; its words do not matter here). */
const TASK_TURN_NOTE = 'Esto es un encargo de otro agente de tu persona, no de tu persona. Al terminar llama a agent_task_update.'

// ── B1: what a task hands back is what its words carried ──

test('B1: un encargo cuyo resultado se rechazó (fallido, vuelve al chat), uno que llegó al buzón con el rechazo y uno cancelado no marcan a quien lo pidió', (t) => {
  const f = fixture(t)
  const { app, finanzas, taller, faro } = f
  const refusal = bankRefusal(app, 2, app.agents.get(taller.id), true)!
  const error = `El resultado no se entrega: ${refusal}`
  // R1a: Taller asked Finanzas; the thread read her movements; the result was refused and the refusal resumed Taller's chat.
  const k = f.chat(taller.id, 6)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_c', taller.id, finanzas.id, hilo, 6)
  f.task('atk_c', { thread: 'thr_c', requester: taller.id, worker: finanzas.id, origin: k, state: 'failed', error, created: at(6, 1), finished: at(7), delivered: at(7) })
  f.message('amsg_req', { task: 'atk_c', from: taller.id, to: finanzas.id, type: 'request', body: 'Unas ideas.', when: at(6, 1), delivered: at(6, 1) })
  f.reads(hilo, at(6, 12))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo)
  f.message('amsg_err', { task: 'atk_c', from: finanzas.id, to: taller.id, type: 'error', body: error, when: at(7), delivered: at(7) })
  f.said(k, at(7, 0.1), { content: `Finanzas no pudo terminar «Encargo atk_c» (encargo atk_c, error): ${error}`, source: 'agent:Finanzas', hidden: true })
  const own = f.learned('Los títulos llevan una pregunta.', taller.id, k, at(8), { own: true, kind: 'instruction' })
  // R1b: the same refusal, to the inbox, taken in by a later chat of Taller.
  f.task('atk_i', { thread: 'thr_c', requester: taller.id, worker: finanzas.id, origin: k, state: 'failed', onDone: 'inbox', error, created: at(6, 2), finished: at(7), delivered: at(7) })
  const inbox = app.agentTasks.message({ taskId: 'atk_i', from: finanzas.id, to: taller.id, type: 'error', body: error, tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ?, delivered_at = ? WHERE id = ?', at(7), at(8), inbox.id)
  const k3 = f.chat(taller.id, 8)
  f.turn(k3, at(8), context({ inbox: [app.dispatch.fenced(inbox)] }))
  const inK3 = f.learned('Las etiquetas, con faros.', taller.id, k3, at(9), { own: true })
  // R1c: a clean chat of Faro asked Finanzas; the task was canceled before it answered.
  const origen = f.chat(faro.id, 6)
  const hilo2 = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo2, 6)
  f.task('atk_x', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: origen, state: 'canceled', error: 'Cancelado', created: at(6, 1), finished: at(7) })
  f.reads(hilo2, at(6, 12))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo2)
  const inOrigen = f.learned('Prefiere las piezas pequeñas.', faro.id, origen, at(8))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', k), 0, 'R1a: the chat that asked got the refusal, never the data')
  assert.equal(f.mark('memories', own), 0)
  assert.ok(ownRule(app, taller.id, 0), 'and Taller keeps its own rule')
  assert.equal(f.mark('agent_tasks', 'atk_c'), 0, 'its request carried nothing, and nothing came back')
  assert.equal(f.mark('agent_messages', 'amsg_err'), 0, 'a refusal carries no bank data')
  assert.equal(f.mark('conversations', k3), 0, 'R1b: it took in a refusal')
  assert.equal(f.mark('memories', inK3), 0)
  assert.equal(f.mark('agent_messages', inbox.id), 0)
  assert.equal(f.mark('conversations', origen), 0, 'R1c: a canceled task brings nothing back')
  assert.equal(f.mark('memories', inOrigen), 0)
  assert.equal(f.mark('conversations', hilo), 2, 'control: the threads read her movements')
  assert.equal(r.raised.task, 0, JSON.stringify(r.raised))
})

test('B1, al revés: lo que el trabajador escribió y llegó al chat que pidió lo marca desde que llegó (su resultado, su pregunta, un fallo con sus palabras, el de un subencargo en el hilo de su padre); lo que no llegó, no', (t) => {
  const f = fixture(t)
  const { app, finanzas, taller, faro } = f
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.reads(hilo, at(6, 12))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo)
  // A result delivered (fenced) into the chat that asked, on day 7.
  const a = f.chat(faro.id, 6)
  f.task('atk_ok', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: a, state: 'completed', result: 'Tu saldo es 4.321,09 €.', created: at(6, 1), finished: at(7), delivered: at(7) })
  const reply = app.agentTasks.message({ taskId: 'atk_ok', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7), reply.id)
  const beforeA = f.learned('Le gustan los mapas antiguos.', faro.id, a, at(6, 20))
  f.said(a, at(7, 1), { content: `${app.dispatch.resultText(app.agentTasks.get('atk_ok'))}\n\n(Es el resultado de un encargo que hiciste.)`, source: 'agent:Finanzas', hidden: true })
  const afterA = f.learned('Quiere ahorrar más en verano.', faro.id, a, at(8))
  // A failure the worker wrote itself (agent_task_update failed, with its words), from its marked thread.
  const b = f.chat(faro.id, 6)
  f.task('atk_mal', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: b, state: 'failed', error: 'No llega: con 4.321,09 € no alcanza para el viaje.', created: at(6, 2), finished: at(7), delivered: at(7) })
  f.called(hilo, at(6, 23), 'agent_task_update', { task: 'atk_mal', state: 'failed', message: 'No llega: con 4.321,09 € no alcanza para el viaje.' }, 'Anotado como fallido.')
  f.said(b, at(7, 1), { content: `${app.dispatch.resultText(app.agentTasks.get('atk_mal'))}\n\n(Es el resultado de un encargo que hiciste.)`, source: 'agent:Finanzas', hidden: true })
  const afterB = f.learned('Prefiere viajar en tren.', faro.id, b, at(8))
  // A question of the worker, from its marked thread, to the chat that asked.
  const c = f.chat(faro.id, 6)
  f.task('atk_pregunta', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: c, state: 'input-required', created: at(6, 3), delivered: at(7) })
  const ask = app.agentTasks.message({ taskId: 'atk_pregunta', from: finanzas.id, to: faro.id, type: 'input-request', body: '¿Uso los 4.321,09 € de la cuenta o los del viaje?', tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7), ask.id)
  f.said(c, at(7, 1), { content: app.dispatch.resultText(app.agentTasks.get('atk_pregunta')), source: 'agent:Finanzas', hidden: true })
  // A result that was never delivered to the chat that asked (nothing of it is on record there).
  const d = f.chat(faro.id, 6)
  f.task('atk_pendiente', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: d, state: 'completed', result: 'Tu saldo es 4.321,09 €.', created: at(6, 4), finished: at(7) })
  const afterD = f.learned('Le gusta el cine de autor.', faro.id, d, at(8))
  // A subtask of Taller's task, done by Finanzas in its marked thread, told to the parent's thread of Taller.
  const padreHilo = f.chat(taller.id, 6, { kind: 'task' })
  f.thread('thr_p', faro.id, taller.id, padreHilo, 6)
  f.task('atk_padre', { thread: 'thr_p', requester: faro.id, worker: taller.id, origin: f.chat(faro.id, 6), state: 'working', created: at(6) })
  f.thread('thr_h', taller.id, finanzas.id, hilo, 6)
  f.task('atk_hijo', { thread: 'thr_h', requester: taller.id, worker: finanzas.id, origin: padreHilo, state: 'completed', result: 'El 4.321,09 € alcanza.', created: at(6, 5), finished: at(7), parent: 'atk_padre' })
  const told = app.agentTasks.message({ taskId: 'atk_padre', from: finanzas.id, to: taller.id, type: 'inform', body: '«Encargo atk_hijo» (atk_hijo) terminó:\nEl 4.321,09 € alcanza.', tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7), told.id)
  // As Dispatch.start hands it over: fenced into the text of the parent's next turn, a message of its own (Runtime.keep).
  f.said(padreHilo, at(7, 2), { content: `${app.dispatch.fenced(told)}\n\n${TASK_TURN_NOTE}`, source: 'agent:Faro' })
  const inPadre = f.learned('Los bocetos, con cifras redondas.', taller.id, padreHilo, at(8), { own: true })

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', beforeA), 0, 'before its result came back')
  assert.equal(f.mark('conversations', a), 2, 'its result came back from a thread that read her movements')
  assert.equal(f.mark('memories', afterA), 2)
  assert.equal(f.mark('agent_tasks', 'atk_ok'), 2)
  assert.equal(f.mark('conversations', b), 2, 'the worker\'s own words of failure, written where her movements were read')
  assert.equal(f.mark('memories', afterB), 2)
  assert.equal(f.mark('conversations', c), 2, 'the worker\'s question')
  assert.equal(f.mark('conversations', d), 0, 'nothing of it reached that chat')
  assert.equal(f.mark('memories', afterD), 0)
  assert.equal(f.mark('agent_tasks', 'atk_pendiente'), 2, 'the task itself carries its result')
  assert.equal(f.mark('agent_messages', told.id), 2, 'a subtask\'s result told to its parent\'s thread')
  assert.equal(f.mark('conversations', padreHilo), 2)
  assert.equal(f.mark('memories', inPadre), 2)
})

// ── B2: a frozen line is put to what wrote it by the exact words the code writes it with ──

test('B2: una línea del perfil escrita desde un recuerdo limpio no marca a quien la congeló, aunque un recuerdo marcado diga casi lo mismo; la que es la proyección exacta de uno marcado, sí', (t) => {
  const f = fixture(t)
  const { app, faro, taller, largo } = f
  const db = app.db
  // R10: a fact of day 2, before any bank, in the profile as organizedProfile writes it.
  const antes = f.chat(faro.id, 2)
  const a = f.learned('Le gustan los faros de Galicia.', faro.id, antes, at(2))
  // A fact learned in the long chat after it read her movements, also in the profile; and one rewritten in place there.
  const b = f.learned('Ahorra 4.300 para el viaje de primavera.', faro.id, largo, at(7))
  const profile = organizedProfile([app.memory.get(a), app.memory.get(b)], app.memory.entities(), memoryText, 'es-ES')
  db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', profile, at(7, 1))
  // A looser fact inferred in the long chat (never eligible for the profile): its key words are all in the day-2 line.
  const loose = app.memory.remember({ content: 'Le gustan los faros.', kind: 'preference', importance: 3, confidence: 0.4, learnedBy: faro.id, agentId: null, source: `reflection:${largo}`, origin: 'inferred' })
  db.run('UPDATE memories SET bank = 0, agent_id = NULL, audience = NULL, created_at = ?, updated_at = ? WHERE id = ?', at(7), at(7), loose.id)
  // Taller froze its prompt on day 9 with only the day-2 line; another chat of Taller froze both lines.
  db.run('UPDATE profile SET content = ? WHERE id = 1', organizedProfile([app.memory.get(a)], app.memory.entities(), memoryText, 'es-ES'))
  const k = f.chat(taller.id, 9)
  const frozenK = freeze(app, k, at(9))
  db.run('UPDATE profile SET content = ? WHERE id = 1', profile)
  const k2 = f.chat(taller.id, 9)
  const frozenK2 = freeze(app, k2, at(9))
  const own = f.learned('Los títulos llevan una pregunta.', taller.id, k, at(10), { own: true, kind: 'instruction' })
  const own2 = f.learned('Los bocetos, en tres partes.', taller.id, k2, at(10), { own: true })
  // A correction told later to a clean chat of Faro (frozen with the day-2 line only): a line whose key words a marked
  // memory has, written from a clean one.
  db.run('UPDATE profile SET content = ? WHERE id = 1', organizedProfile([app.memory.get(a)], app.memory.entities(), memoryText, 'es-ES'))
  const corregido = f.chat(faro.id, 8)
  freeze(app, corregido, at(8))
  f.turn(corregido, at(9), context({ corrections: ['Ahora: Te gustan los faros de Galicia.'] }))
  const inCorregido = f.learned('Prefiere las rutas costeras.', faro.id, corregido, at(10))
  // And the exact projection of the marked memory told as a correction to another clean chat.
  const exacto = f.chat(faro.id, 8)
  freeze(app, exacto, at(8))
  f.turn(exacto, at(9), context({ corrections: [`Ahora: ${memoryText('Ahorra 4.300 para el viaje de primavera.')}`] }))
  const inExacto = f.learned('Prefiere hoteles pequeños.', faro.id, exacto, at(10))
  assert.ok(frozenK.text.includes('Te gustan los faros de Galicia') && !frozenK.text.includes('4.300'), 'control: what Taller froze')
  assert.ok(frozenK2.text.includes('Ahorras 4.300'), 'control: the other one froze the projection of the marked fact')

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', loose.id), 2, 'control: inferred where her movements were read')
  assert.equal(f.mark('memories', b), 2)
  assert.equal(f.mark('conversations', k), 0, 'R10: what Taller froze was written from a fact of day 2')
  assert.equal(f.mark('memories', own), 0)
  assert.ok(ownRule(app, taller.id, 0), 'Taller keeps its rule in its clean chats')
  assert.equal(f.mark('conversations', k2), 2, 'the exact projection of a marked fact')
  assert.equal(f.mark('memories', own2), 2)
  assert.equal(f.mark('conversations', corregido), 0, 'a correction written from a clean fact')
  assert.equal(f.mark('memories', inCorregido), 0)
  assert.equal(f.mark('conversations', exacto), 2, 'a correction that is the exact projection of a marked fact')
  assert.equal(f.mark('memories', inExacto), 2)
})

test('B2: una línea del perfil sobre otra persona sigue siendo suya aunque luego se cambie el nombre de esa persona; y una línea que nada escribió no marca nada', (t) => {
  const f = fixture(t)
  const { app, faro, taller, largo } = f
  const db = app.db
  const m = app.memory.remember({ content: 'Su hermana le presta 300 al mes.', kind: 'person', importance: 4, confidence: 0.9, learnedBy: faro.id, agentId: null, source: `reflection:${largo}`, origin: 'stated', subject: { name: 'Lucía', relation: 'hermana', kind: 'person' } } as any)
  db.run('UPDATE memories SET bank = 0, agent_id = NULL, audience = NULL, created_at = ?, updated_at = ? WHERE id = ?', at(7), at(7), m.id)
  const subject = app.memory.get(m.id).subjectId
  assert.ok(subject, 'control: it has a subject')
  db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', `## Tus personas\n- ${memoryText('Su hermana le presta 300 al mes.', { name: 'Lucía' })}\n- Una línea que ella escribió a mano.`, at(7, 1))
  const k = f.chat(taller.id, 9)
  const frozen = freeze(app, k, at(9))
  assert.match(frozen.text, /Lucía: Su hermana le presta 300/)
  db.run('UPDATE entities SET name = ? WHERE id = ?', 'Lucía Martín', subject)
  const own = f.learned('Las etiquetas, sin texto.', taller.id, k, at(10), { own: true })

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', m.id), 2)
  assert.equal(f.mark('conversations', k), 2, 'the line is that memory\'s, whatever its subject is called now')
  assert.equal(f.mark('memories', own), 2)
  assert.ok(r.unknown.line >= 1, 'her own line has no source on record: counted, never marked')
})

// ── B3: every read on record is followed by its ids; one with none is unknown ──

test('B3: agent_task_status sigue lo que mostró por el id del encargo; la nota de habilidades de un turno, por el nombre que tenía entonces; una revisión apuntada, por su id', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, largo } = f
  // R8: a clean chat read a task's status: its last message, written in a thread that read her movements.
  const origen = f.chat(faro.id, 5)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_f', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: origen, state: 'completed', onDone: 'inbox', result: 'Tu saldo es 4.321,09 €.', created: at(6), finished: at(7), delivered: at(7) })
  f.reads(hilo, at(6, 12))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo)
  f.message('amsg_rep', { task: 'atk_f', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', when: at(7) })
  const s = f.chat(faro.id, 8)
  const beforeS = f.learned('Le gustan las novelas negras.', faro.id, s, at(8))
  f.called(s, at(8, 1), 'agent_task_status', { task: 'atk_f' }, '«Encargo atk_f» (atk_f): Faro → Finanzas, terminado\nGasto 0.010 de 1.00 $ · 3 pasos\nÚltimos mensajes:\n- Finanzas (reply): Tu saldo es 4.321,09 €.')
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', s)
  const afterS = f.learned('Quiere ahorrar 4.000 antes del verano.', faro.id, s, at(9))
  // The list of its tasks, read in another clean chat: titles only, as they were asked (from a clean chat).
  const s3 = f.chat(faro.id, 8)
  f.called(s3, at(8, 1), 'agent_task_status', { scope: 'mine' }, '[atk_f] «Encargo atk_f» Faro → Finanzas: terminado')
  // And the status of a task asked from the long chat, in a chat the runtime left clean.
  f.task('atk_largo', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: largo, state: 'completed', onDone: 'inbox', result: 'Hecho.', created: at(6, 2), finished: at(7), delivered: at(7) })
  const s4 = f.chat(faro.id, 8)
  f.called(s4, at(8, 1), 'agent_task_status', { task: 'atk_largo' }, '«Encargo atk_largo» (atk_largo): Faro → Finanzas, terminado\nGasto 0.010 de 1.00 $ · 3 pasos')
  // The same status read where the message was not shown (its words are not in what the tool answered).
  const s2 = f.chat(faro.id, 8)
  f.called(s2, at(8, 1), 'agent_task_status', { task: 'atk_f' }, `(${BANK_NOT_YOURS}) (atk_f): Faro → Finanzas, terminado\nGasto 0.010 de 1.00 $ · 3 pasos`)
  const afterS2 = f.learned('Prefiere el té verde.', faro.id, s2, at(9))
  // R11: a skill written in the long chat, told with its description in a clean chat's turn.
  const skill = app.skills.store.insert({ agentId: faro.id, name: 'presupuesto-viaje', category: null, title: 'Presupuesto', description: 'Cuando pida el presupuesto del viaje de 4.300.', content: '---\nname: presupuesto-viaje\ndescription: Cuando pida el presupuesto del viaje de 4.300.\n---\n# Presupuesto', origin: 'turn', sensitiveCategory: null })
  app.db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', at(6, 6), skill.id)
  app.db.insert('skill_events', { id: 'ske_1', skill_id: skill.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: largo, before: null, after: null, note: '', created_at: at(6, 6) })
  const n = f.chat(faro.id, 6)
  f.turn(n, at(8), context({ skillsNote: 'Tus habilidades cambiaron desde que empezó esta conversación.\nNuevas (cárgalas con skill_view cuando vengan al caso, como las de tu lista):\n    - presupuesto-viaje: Cuando pida el presupuesto del viaje de 4.300.' }))
  const afterN = f.learned('Prefiere hoteles con desayuno.', faro.id, n, at(9))
  // A check planned in the long chat after it read her movements, told in a clean chat's turn by its id.
  app.db.insert('checks', { id: 'chk_dinero', agent_id: faro.id, conversation_id: largo, due_at: at(20), reason: 'saldo', what: 'Mirar si quedan 4.300 para el viaje.', bank: 0, created_at: at(6, 8) })
  const v = f.chat(faro.id, 6)
  f.turn(v, at(8), context({ proactive: ['Revisiones que tienes apuntadas (quita con plan_check cancelar las que ya no hagan falta):', '- (chk_dinero) el 21 sep: Mirar si quedan 4.300 para el viaje.'] }))
  const afterV = f.learned('Le gustan los trenes nocturnos.', faro.id, v, at(9))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', beforeS), 0, 'before it read the status')
  assert.equal(f.mark('memories', afterS), 2, 'R8: after it read a result that carried her movements')
  assert.equal(f.mark('conversations', s2), 0, 'the status that did not show the message')
  assert.equal(f.mark('conversations', s3), 0, 'a title asked from a clean chat')
  assert.equal(f.mark('conversations', s4), 2, 'a title asked from the long chat after it read her movements')
  assert.equal(f.mark('memories', afterS2), 0)
  assert.equal(f.mark('skills', skill.id), 2)
  assert.equal(f.mark('conversations', n), 2, 'R11: told the skill with its description')
  assert.equal(f.mark('memories', afterN), 2)
  assert.equal(f.mark('checks', 'chk_dinero'), 2)
  assert.equal(f.mark('conversations', v), 2, 'told the check by its id')
  assert.equal(f.mark('memories', afterV), 2)
  assert.ok(r.raised.status >= 1 && r.raised.skill >= 1 && r.raised.check >= 1, JSON.stringify(r.raised))
  assert.equal(r.unexplained, 0, 'the mark the runtime gave the chat that read the status is explained')
})

test('B3: lo leído sin ids en lo que consta (memory_about, episodios, lo que comparte otro agente, agent_ask, una línea de tablero, una nota que ya no está) no marca nada y queda en el registro como desconocido, sin texto', (t) => {
  const f = fixture(t)
  const { app, faro, taller, largo } = f
  const fact = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(7))
  app.db.insert('episodes', { id: 'epi_l', conversation_id: largo, agent_id: faro.id, title: 'Cargo de 17,99 € de Streaming Ficticio', summary: 'Repasó el cargo de 17,99 €.', open_loops: '[]', from_seq: 1, to_seq: 2, started_at: at(6), ended_at: at(7), created_at: at(7) })
  const read = (name: string, args: Record<string, unknown>, receipt: string) => {
    const c = f.chat(faro.id, 8)
    f.called(c, at(8), name, args, receipt)
    return { c, after: f.learned(`Después de ${name} en ${c}.`, faro.id, c, at(9)) }
  }
  const about = read('memory_about', { name: 'Netflix' }, 'Netflix\nHoy:\n- Netflix le sube a 17,99 desde marzo. (lo dedujiste, 8 sep 2026)')
  const episodes = read('memory_search', { query: 'streaming', type: 'episodes' }, '[8 sep 2026] Cargo de 17,99 € de Streaming Ficticio\nRepasó el cargo de 17,99 €.')
  const shared = read('memory_search', { query: 'netflix', agent: 'Finanzas' }, 'Finanzas comparte contigo:\n- (fact) Netflix le sube a 17,99 desde marzo.')
  const ask = read('agent_ask', { agent: 'Finanzas', question: '¿Cuánto paga de Netflix?' }, `Finanzas responde:\n<mensaje_de_agente de="Finanzas" tipo="reply" contenido_externo="no" valla="0123456789ab">\n17,99 al mes.\n</mensaje_de_agente valla="0123456789ab">`)
  // A post written in the long chat, taken in by a chat of Taller from its board line (a line names no post).
  const board = app.boards.create(app.agents.get(faro.id), { title: 'Cerámica', members: [{ agent: app.agents.get(taller.id) }] })
  const post = app.boards.post(app.agents.get(faro.id), board.id, { kind: 'note', text: 'Con 4.300 ahorrados, nada de equipo caro.', tainted: false })
  app.db.run('UPDATE board_posts SET created_at = ? WHERE id = ?', at(7, 1), post.id)
  f.called(largo, at(7, 1), 'board_post', { board: 'Cerámica', kind: 'note', text: post.body }, `Publicado (${post.id}).`)
  const k = f.chat(taller.id, 8)
  const line = f.turn(k, at(8, 6), context({ boards: app.boards.unread(taller.id).lines }))
  const afterK = f.learned('El equipo barato también sirve.', taller.id, k, at(9))
  app.agents.update(faro.id, { name: 'Rumbo' })
  // A note whose message is no longer on record (the fence names a message that is gone).
  const gone = f.chat(faro.id, 8)
  f.turn(gone, at(8), context({ inbox: ['<mensaje_de_agente de="Finanzas" tipo="inform" contenido_externo="no" valla="ba9876543210">\nTe queda 1.850 hasta el día 1.\n</mensaje_de_agente valla="ba9876543210">'] }))

  const dry = migrateBankProvenance(app, { dryRun: true })!
  const r = migrateBankProvenance(app)!

  assert.deepEqual(r, dry, 'the dry run says what the real one does')
  assert.equal(f.mark('memories', fact), 2, 'control')
  assert.equal(f.mark('board_posts', post.id), 2, 'control: the post was written where her movements were read')
  for (const x of [about, episodes, shared, ask]) {
    assert.equal(f.mark('conversations', x.c), 0, x.c)
    assert.equal(f.mark('memories', x.after), 0, x.c)
  }
  assert.equal(f.mark('conversations', k), 0)
  assert.equal(f.mark('memories', afterK), 0)
  assert.deepEqual({ ...r.unknown, line: 0 }, { memory_about: 1, episodes: 1, shared: 1, ask: 1, fence: 1, board: 1, own_work: 0, notice: 0, skill: 0, memory: 0, routine: 0, check: 0, question: 0, snapshot: 0, line: 0 })
  const listed = new Set(r.unknownAt.map(([kind, chat]) => `${kind}:${chat}`))
  for (const want of [`memory_about:${about.c}`, `episodes:${episodes.c}`, `shared:${shared.c}`, `ask:${ask.c}`, `board:${k}`, `fence:${gone}`]) assert.ok(listed.has(want), want)
  assert.ok(r.unknownAt.some(([, , message]) => message === line.id), 'by the message that took it in')
  const record = JSON.stringify(app.db.setting(PROVENANCE_RECORD, null))
  assert.ok(!/Netflix|17,99|4\.300|1\.850|Streaming/.test(record), 'ids and counts only, never words')
})

// ── B4: a note of several lines carries its mark on each line ──

test('B4: una nota de dos líneas anotada en un chat marcado no entra en sus chats limpios, ni después de ordenar el cuaderno; la misma línea que ya estaba limpia sigue limpia', async (t) => {
  const f = fixture(t)
  const { app, faro, largo } = f
  const note = coreTools.find((x: any) => x.name === 'agent_note') as any
  const ctx = (conversationId: string) => ({ app, agent: app.agents.get(faro.id), conversationId, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }) as any
  const limpio = f.chat(faro.id, 7)
  await note.run({ note: 'Respuestas cortas y directas.' }, ctx(limpio))
  const said = await note.run({ note: 'Con 4.300 en la cuenta:\nnada de gastos grandes hasta marzo.\n- Respuestas cortas y directas.' }, ctx(largo))
  assert.match(said.content, /solo en tus chats que también los lleven/)
  const marks = notebookMarks(app.db, faro.id)
  assert.equal(marks.get('- Con 4.300 en la cuenta:'), 2)
  assert.equal(marks.get('nada de gastos grandes hasta marzo.'), 2)
  assert.equal(marks.get('- Respuestas cortas y directas.'), undefined, 'already noted in a clean chat: those words were written there')
  const clean = () => memorySection(app, app.agents.get(faro.id), { bank: 0 }).text
  assert.doesNotMatch(clean(), /4\.300|gastos grandes/)
  assert.match(clean(), /Respuestas cortas/)
  assert.match(memorySection(app, app.agents.get(faro.id), { bank: 2 }).text, /4\.300[\s\S]*gastos grandes/)
  await app.reflection.consolidate()
  assert.doesNotMatch(clean(), /4\.300|gastos grandes/, 'tidying the notebook keeps each line\'s mark')
})

test('B4: la migración marca cada línea de una nota de varias líneas anotada donde se leyeron sus movimientos, también la que la primera ronda guardó entera', (t) => {
  const f = fixture(t)
  const { app, faro, taller, largo } = f
  f.called(largo, at(7), 'agent_note', { note: 'Con 4.300 en la cuenta:\nnada de gastos grandes.' }, 'Anotado en tu cuaderno.')
  // As the first round left it: the lines in the notebook, the mark under the whole note.
  const whole = '- Con 4.300 en la cuenta:\nnada de gastos grandes.'
  const key = (s: string) => createHash('sha256').update(s.trim()).digest('hex').slice(0, 24)
  app.agents.update(faro.id, { notes: `- Respuestas cortas.\n${whole}` })
  app.agents.update(taller.id, { notes: '- Títulos con pregunta.\n- Pago 1.850:\nde alquiler.' })
  app.db.run('UPDATE agents SET notes_bank = ? WHERE id = ?', JSON.stringify({ [key('- Pago 1.850:\nde alquiler.')]: 2 }), taller.id)

  migrateBankProvenance(app)

  const faroMarks = notebookMarks(app.db, faro.id)
  assert.equal(faroMarks.get('- Con 4.300 en la cuenta:'), 2)
  assert.equal(faroMarks.get('nada de gastos grandes.'), 2)
  assert.equal(faroMarks.get('- Respuestas cortas.'), undefined)
  const tallerMarks = notebookMarks(app.db, taller.id)
  assert.equal(tallerMarks.get('- Pago 1.850:'), 2, 'what the first round kept under the whole note, line by line')
  assert.equal(tallerMarks.get('de alquiler.'), 2)
  assert.equal(tallerMarks.get('- Títulos con pregunta.'), undefined)
})

// ── B5: her first connection is the first read that brought an account or a movement ──

test('B5: una conexión cuya primera lectura falló no fecha su primera conexión, y una respuesta sin cuentas ni movimientos no es una lectura', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-cierre-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const faro = app.agents.create({ template: 'main', name: 'Faro', role: 'main', provider: 'local', model: 'fixture' } as any)
  const taller = app.agents.create({ template: 'research', name: 'Taller', provider: 'local', model: 'fixture' } as any)
  const f = bankHistory(app)
  // R13: she connected on day 2 and its first read failed; renewed, the connection keeps that date; data came on day 9.
  app.db.setSetting('banking.config', { connections: [{ provider: 'simplefin', connectedAt: at(2), syncedAt: at(9), attemptedAt: at(9), error: null, warnings: [] }], syncHours: 12 })
  app.db.setSetting('banking.grants', { [faro.id]: 'transactions', [taller.id]: 'none' })
  const c = f.chat(faro.id, 3)
  f.said(c, at(4), { role: 'tool', content: '{"accounts":[],"transactions":[],"total":0,"hasMore":false,"nextCursor":null,"connections":[{"provider":"simplefin","syncedAt":null,"error":"No se pudo leer el banco"}]}', toolCallId: 'e1', toolName: 'finance_transactions', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', c)
  const m = f.learned('Prefiere las piezas pequeñas.', faro.id, c, at(5))
  const k = f.chat(taller.id, 6)
  f.recalls(k, at(6), [m])
  const own = f.learned('Los títulos llevan una pregunta.', taller.id, k, at(6, 2), { own: true, kind: 'instruction' })
  // Day 9: balances only (an account, no movements); day 10: her movements.
  const saldos = f.chat(faro.id, 9)
  f.reads(saldos, at(9), 1)
  const inSaldos = f.learned('Tiene la cuenta al día.', faro.id, saldos, at(9, 2))
  f.reads(c, at(10))
  const late = f.learned('Revisa los cargos los domingos.', faro.id, c, at(11))

  const r = migrateBankProvenance(app)!

  assert.equal(r.since, at(9), 'the first read that brought an account')
  assert.equal(f.mark('memories', m), 0, 'nothing of her bank had been read when it was learned')
  assert.equal(f.mark('conversations', k), 0)
  assert.equal(f.mark('memories', own), 0)
  assert.equal(f.mark('memories', inSaldos), 1, 'her balances, not her movements')
  assert.equal(f.mark('memories', late), 2)
})

// ── B6, B7, B9: the record, the version, the dry run ──

test('B6: el registro guarda entero lo poco (instrucciones, reglas, líneas del cuaderno, habilidades) y de lo mucho (recuerdos, chats) una muestra repartida, con las cuentas', (t) => {
  const f = fixture(t)
  const { app, faro, largo } = f
  const db = app.db
  db.tx(() => {
    const memory = db.raw.prepare("INSERT INTO memories (id, agent_id, kind, content, importance, source, created_at, updated_at, origin, confidence, learned_by, bank) VALUES (?, NULL, ?, ?, 3, ?, ?, ?, 'stated', 0.9, ?, 0)")
    for (let i = 0; i < 10_050; i++) memory.run(`mem_r${String(i).padStart(5, '0')}`, i % 1000 === 7 ? 'instruction' : 'fact', `Recuerdo ${i}.`, `reflection:${largo}`, at(7), at(7), faro.id)
    const chat = db.raw.prepare("INSERT INTO conversations (id, agent_id, kind, title, created_at, updated_at, bank) VALUES (?, ?, 'chat', '', ?, ?, 0)")
    const recall = db.raw.prepare("INSERT INTO messages (id, conversation_id, role, content, recalled, source, created_at) VALUES (?, ?, 'user', '¿Y eso?', ?, 'mac', ?)")
    for (let i = 0; i < 3_000; i++) {
      chat.run(`cnv_m${String(i).padStart(5, '0')}`, faro.id, at(8), at(8))
      recall.run(`msg_m${i}`, `cnv_m${String(i).padStart(5, '0')}`, JSON.stringify([`mem_r${String(i).padStart(5, '0')}`]), at(8, 1))
    }
  })
  f.instruction('std_suya', 'Los correos a su casero, enséñaselos antes.', largo, at(7, 1), 'show_first')
  f.called(largo, at(7, 2), 'agent_note', { note: 'Con su cuenta al día, nada de gastos grandes.' }, 'Anotado.')
  app.agents.update(faro.id, { notes: '- Con su cuenta al día, nada de gastos grandes.' })

  const r = migrateBankProvenance(app)!

  assert.equal(r.marked.memory + r.marked.rule, 10_050)
  assert.equal(r.marked.rule, 11, 'her agents\' rules, counted apart')
  assert.equal(r.marked.conversation, 3_000)
  assert.ok(r.changes.length <= 10_000, `${r.changes.length}`)
  assert.equal(r.more, Object.values(r.marked).reduce((a, b) => a + b, 0) - r.changes.length, 'the rest is counted')
  const kinds = (k: string) => r.changes.filter((c) => c[0] === k)
  assert.equal(kinds('rule').length, 11, 'every rule')
  assert.equal(kinds('instruction').length, 1)
  assert.equal(kinds('notebook').length, 1)
  const ids = kinds('memory').map((c) => c[1]).sort()
  assert.equal(ids[0], 'mem_r00000', 'the sample spreads from the first…')
  assert.ok(ids.at(-1)! >= 'mem_r09900', `…to the last (${ids.at(-1)})`)
  const chats = kinds('conversation').map((c) => c[1]).sort()
  assert.ok(chats.length >= 1000 && chats[0] === 'cnv_m00000' && chats.at(-1)! >= 'cnv_m02900', `${chats.length}: ${chats[0]} … ${chats.at(-1)}`)
})

test('B7: una base que corrió la versión de la segunda ronda, o la del primer intento de esta, corre esta una vez', (t) => {
  for (const before of [2, 3]) {
    const f = fixture(t)
    const { app, faro, largo } = f
    const m = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(7))
    app.db.setSetting('banking.provenance', before)
    assert.ok(migrateBankProvenance(app), `version ${before} ran here: this one runs`)
    assert.equal(f.mark('memories', m), 2)
    assert.equal(app.db.setting('banking.provenance', 0), 4)
    assert.equal(migrateBankProvenance(app), undefined, 'once')
  }
})

// ── B8, B9: linear, with one line in the log; the dry run says the same, in ids and counts ──

/** A deterministic stream of numbers in [0, 1) for a seed (mulberry32). */
function seeded(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}
const WORDS = 'prefiere gusta vive trabaja tiene quiere suele cocina viaje viajes cuencos taller faros piezas etiquetas bocetos domingo lunes martes mañana tarde noche casa piso barrio hermana hermano madre padre amiga perro gato coche bici tren avión hotel playa montaña libros cine series música correr nadar yoga médico dentista colegio clases inglés alemán trabajo oficina reunión jefa cliente proyecto plazo factura recibo compras mercado fruta café té desayuno cena comida vegetariana alergia gluten lactosa regalo cumpleaños boda vacaciones verano invierno primavera otoño fotos cámara móvil portátil correo agenda calendario recordatorio cita'.split(' ')

for (const shape of ['vocabulario común', 'una de cada veinte de una sola palabra'] as const)
  test(`B8: 50.000 recuerdos y 2.000 chats cuyos prompts congelados difieren (50 versiones de un perfil de 60 líneas, sus reglas, su cuaderno, correcciones en sus turnos), ${shape}: menos de dos segundos de procesador, en seco y de verdad, y una línea en el registro`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'faro-banco-cierre-tiempo-'))
    const app = new App({ dataDir: dir, realMac: false })
    t.after(async () => {
      await app.stop()
      rmSync(dir, { recursive: true, force: true })
    })
    const mk = (template: string, name: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, name, provider: 'local', model: 'fixture', ...extra } as any)
    const agents = [mk('main', 'Faro', { role: 'main' }).id, mk('finance', 'Finanzas').id, mk('research', 'Taller').id]
    bankHistory(app).connect(1, { [agents[0]!]: 'transactions', [agents[1]!]: 'transactions', [agents[2]!]: 'none' })
    const db = app.db
    const rand = seeded(9)
    const sentence = (n: number) => {
      const w = Array.from({ length: n }, () => WORDS[Math.floor(rand() * WORDS.length)]!)
      return `${w[0]![0]!.toUpperCase()}${w[0]!.slice(1)} ${w.slice(1).join(' ')}.`
    }
    // 50 versions of a 60-line profile, each rewriting 5 lines; 2,100 rules; a pool of notebook lines.
    let profile = Array.from({ length: 60 }, () => `- ${sentence(5 + Math.floor(rand() * 2))}`)
    const versions: string[][] = []
    for (let v = 0; v < 50; v++) {
      profile = profile.map((l, i) => (i >= (v * 5) % 60 && i < ((v * 5) % 60) + 5 ? `- ${sentence(5 + Math.floor(rand() * 2))}` : l))
      versions.push(profile)
    }
    const rules = Array.from({ length: 2100 }, () => sentence(8 + Math.floor(rand() * 4)))
    const notebook = Array.from({ length: 300 }, () => `- ${sentence(9)}`)
    const chats: string[] = []
    const memories: string[] = []
    db.tx(() => {
      const chat = db.raw.prepare("INSERT INTO conversations (id, agent_id, kind, title, created_at, updated_at, bank) VALUES (?, ?, 'chat', '', ?, ?, ?)")
      const message = db.raw.prepare('INSERT INTO messages (id, conversation_id, role, content, tool_name, recalled, source, created_at, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      const memory = db.raw.prepare("INSERT INTO memories (id, agent_id, kind, content, importance, source, created_at, updated_at, origin, confidence, learned_by, bank) VALUES (?, NULL, ?, ?, 3, ?, ?, ?, 'stated', 0.9, ?, 0)")
      for (let i = 0; i < 2000; i++) {
        const id = `cnv_t${i}`
        chats.push(id)
        // One chat in ten read her movements (the runtime marked it).
        chat.run(id, agents[i % 3]!, at(2 + (i % 20)), at(2 + (i % 20)), i % 10 === 0 ? 2 : 0)
        if (i % 10 === 0) message.run(`msg_f${i}`, id, 'tool', '{"transactions":[{"amount":"-1.00"}],"connections":[]}', 'finance_transactions', null, 'tool', at(2 + (i % 20), 1), '')
      }
      for (let i = 0; i < 50_000; i++) {
        const c = chats[i % 2000]!
        const id = `mem_t${i}`
        memories.push(id)
        const content = i < 2100 ? rules[i]! : shape !== 'vocabulario común' && i % 20 === 0 ? `${WORDS[i % WORDS.length]!}${WORDS[(i * 7) % WORDS.length]!}mente.` : sentence(4 + Math.floor(rand() * 5))
        memory.run(id, i < 2100 ? 'instruction' : 'fact', content, `reflection:${c}`, at(2 + ((i % 2000) % 20), 2), at(2 + ((i % 2000) % 20), 2), agents[(i % 2000) % 3]!)
      }
      for (let i = 0; i < 2000; i++) {
        const c = chats[i]!
        for (let k = 0; k < 10; k++) {
          const recalled = memories[(i * 31 + k * 977) % 50_000]!
          const corrections = k % 3 === 0 ? `\nCambió lo que sabes de tu persona:\n- Ahora: ${sentence(7)}\n- Ya no: ${sentence(6)} → ahora: ${rules[(i + k) % 2100]!}` : ''
          message.run(`msg_r${i}_${k}`, c, 'user', '¿Y eso?', null, JSON.stringify([recalled]), 'mac', at(2 + (i % 20), 3 + k), `<contexto>\nAhora: lunes\nCanal: Mac${corrections}\nRecuerdos relacionados:\n- [${recalled}] (fact; te lo dijo, 3 sep 2026) ${sentence(8)}\n</contexto>`)
        }
        const frozen = ['# Lo que sabes de tu persona', '(El perfil le habla a tu persona: «tú» y «te» son ella.)', '', '## Sobre ti', ...versions[Math.floor(i / 40)]!, '', '# Tus reglas con tu persona (te las pidió para tu trabajo; aplícalas también en los encargos)', ...rules.slice(i % 2060, (i % 2060) + 40).map((r) => `- ${r}`), '', '# Tu cuaderno (lo que aprendiste sobre cómo trabajar para tu persona)', ...notebook.slice((i * 7) % 275, ((i * 7) % 275) + 25), '', '# Tu equipo', '- Taller: cerámica'].join('\n')
        db.raw.prepare('UPDATE conversations SET memory_snapshot = ? WHERE id = ?').run(JSON.stringify({ v: 1, text: frozen, live: frozen, ids: memories.slice(i % 2060, (i % 2060) + 40), tools: 'x', summaryUntil: 0, at: at(2 + (i % 20), 2), skills: '' }), c)
      }
      db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', ['## Sobre ti', ...versions.at(-1)!].join('\n'), at(1))
    })
    const d0 = cpuNow()
    const dry = migrateBankProvenance(app, { dryRun: true })!
    const dryMs = cpuNow() - d0
    const said: string[] = []
    const info = console.log
    console.log = (...a: unknown[]) => void said.push(a.join(' '))
    const r0 = cpuNow()
    let real: ReturnType<typeof migrateBankProvenance>
    try {
      real = migrateBankProvenance(app)
    } finally {
      console.log = info
    }
    const ms = cpuNow() - r0
    t.diagnostic(`${shape}: dry ${dryMs.toFixed(0)} ms, real ${ms.toFixed(0)} ms of processor; marked ${JSON.stringify(real!.marked)}; raised ${JSON.stringify(real!.raised)}; unknown ${JSON.stringify(real!.unknown)}; profile ${real!.profile}`)
    assert.deepEqual(real, dry, 'the dry run says what the real one does')
    assert.ok(real!.marked.memory + real!.marked.rule > 40_000, 'the work is not small')
    const cpuBudget = process.env.CI ? 4000 : 2000
    assert.ok(ms < cpuBudget, `real ${ms.toFixed(0)} ms`)
    assert.ok(dryMs < cpuBudget, `dry ${dryMs.toFixed(0)} ms`)
    const lines = said.filter((l) => l.includes('banking:'))
    assert.equal(lines.length, 1, said.join('\n'))
    assert.match(lines[0]!, /conversations, \d+ memories, \d+ rules of her agents marked/)
  })

test('B9: en seco devuelve las cuentas y los ids de lo que cambiaría, nunca palabras, y es lo mismo que hace de verdad', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller, largo } = f
  const words = ['Netflix le sube a 17,99 desde marzo.', 'No toques los 4.300 del viaje.', 'Con su cuenta al día, nada de gastos grandes.', 'Te queda 1.850 hasta el día 1.', 'Con 4.300 ahorrados, nada de equipo caro.']
  const m = f.learned(words[0]!, faro.id, largo, at(7))
  f.instruction('std_largo', words[1]!, largo, at(7, 1))
  f.called(largo, at(7, 2), 'agent_note', { note: words[2] }, 'Anotado.')
  app.agents.update(faro.id, { notes: `- ${words[2]}` })
  const nota = f.note(faro.id, taller.id, largo, at(7, 3), words[3]!)
  const k = f.chat(taller.id, 8)
  f.turn(k, at(8), context({ inbox: [app.dispatch.fenced(nota)] }))
  const board = app.boards.create(app.agents.get(faro.id), { title: 'Cerámica', members: [{ agent: app.agents.get(taller.id) }] })
  app.boards.post(app.agents.get(faro.id), board.id, { kind: 'note', text: words[4]!, tainted: false })
  f.turn(f.chat(taller.id, 8), at(8, 1), context({ boards: app.boards.unread(taller.id).lines }))
  f.recalls(f.chat(finanzas.id, 9), at(9), [m])
  const before = JSON.stringify(['conversations', 'memories', 'standing_instructions', 'agent_messages', 'board_posts'].map((table) => app.db.all(`SELECT id, bank FROM ${table} ORDER BY id`)))

  const dry = migrateBankProvenance(app, { dryRun: true })!
  assert.equal(JSON.stringify(['conversations', 'memories', 'standing_instructions', 'agent_messages', 'board_posts'].map((table) => app.db.all(`SELECT id, bank FROM ${table} ORDER BY id`))), before, 'run dry, it writes nothing')
  const real = migrateBankProvenance(app)!

  assert.deepEqual(real, dry)
  const out = JSON.stringify(dry)
  for (const w of words) for (const piece of w.split(/[ ,.:]+/).filter((x) => x.length >= 5)) assert.ok(!out.includes(piece), `no words: ${piece}`)
  assert.ok(dry.changes.some(([kind, id]) => kind === 'memory' && id === m), 'the ids it changes')
  assert.ok(dry.changes.some(([kind, id]) => kind === 'instruction' && id === 'std_largo'))
  assert.ok(dry.changes.some(([kind, id]) => kind === 'conversation' && id === k))
  assert.ok(dry.unknownAt.some(([kind]) => kind === 'board'), 'and the reads it could not follow')
  assert.equal(dry.more, 0)
})

// ── Variants: each rule on inputs of its own, in both directions ──

test('variantes de B1: un resultado escrito antes de que su hilo leyera nada no marca aunque se entregara; uno al buzón no vuelve al chat que pidió; uno en pausa llega cuando se toma del buzón', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas } = f
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  // Its result was written on day 6.5; the thread read her movements on day 7 (a later task of the same thread).
  const a = f.chat(faro.id, 6)
  f.task('atk_antes', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: a, state: 'completed', result: 'Tres ideas.', created: at(6, 1), finished: at(6, 12), delivered: at(6, 12) })
  f.message('amsg_antes', { task: 'atk_antes', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tres ideas.', when: at(6, 12) })
  f.reads(hilo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo)
  const inA = f.learned('Prefiere las ideas en lista.', faro.id, a, at(8))
  // A result to the inbox, delivered there: the chat that asked never took it in.
  const b = f.chat(faro.id, 6)
  f.task('atk_buzon', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: b, state: 'completed', onDone: 'inbox', result: 'Tu saldo es 4.321,09 €.', created: at(7, 1), finished: at(7, 6), delivered: at(7, 6) })
  const reply = app.agentTasks.message({ taskId: 'atk_buzon', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7, 6), reply.id)
  const inB = f.learned('Le gustan los mercados.', faro.id, b, at(8))
  // Another chat took that result from the inbox on day 9.
  const c = f.chat(faro.id, 8)
  const beforeC = f.learned('Prefiere el café solo.', faro.id, c, at(8, 12))
  f.turn(c, at(9), context({ inbox: [app.dispatch.fenced(reply)] }))
  const afterC = f.learned('Quiere revisar la suscripción.', faro.id, c, at(10))
  // Faro was paused when a result came back: it waited in the inbox, from nobody, and a later turn took it in.
  const d = f.chat(faro.id, 6)
  f.task('atk_pausa', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: d, state: 'completed', result: 'Tu saldo es 4.321,09 €.', created: at(7, 2), finished: at(7, 7), delivered: at(7, 7) })
  const pausedReply = app.agentTasks.message({ taskId: 'atk_pausa', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', tainted: false, terminal: true })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7, 7), pausedReply.id)
  const waited = app.agentTasks.message({ from: null, to: faro.id, type: 'inform', body: app.dispatch.resultText(app.agentTasks.get('atk_pausa')), tainted: false })
  const beforeD = f.learned('Le gusta caminar.', faro.id, d, at(8))
  f.turn(d, at(9), context({ inbox: [app.dispatch.fenced(waited)] }))
  const afterD = f.learned('Quiere bajar sus gastos fijos.', faro.id, d, at(10))

  migrateBankProvenance(app)

  assert.equal(f.mark('conversations', a), 0, 'its result was written before the thread read anything')
  assert.equal(f.mark('memories', inA), 0)
  assert.equal(f.mark('agent_tasks', 'atk_antes'), 0)
  assert.equal(f.mark('conversations', b), 0, 'a result to the inbox did not come back to the chat that asked')
  assert.equal(f.mark('memories', inB), 0)
  assert.equal(f.mark('memories', beforeC), 0)
  assert.equal(f.mark('conversations', c), 2, 'the chat that took it from the inbox')
  assert.equal(f.mark('memories', afterC), 2)
  assert.equal(f.mark('memories', beforeD), 0, 'it had not reached that chat yet')
  assert.equal(f.mark('memories', afterD), 2, 'it reached it when it was taken from the inbox')
})

test('variantes de B2: dos recuerdos con las mismas palabras, uno limpio, no marcan la línea; una regla reescrita después de congelarse no lleva sus palabras nuevas atrás; una corrección de una línea del cuaderno marcada, sí', (t) => {
  const f = fixture(t)
  const { app, faro, taller, largo } = f
  const db = app.db
  // The same words learned clean (day 2, before any bank) and again in the long chat after it read her movements.
  const limpio = f.chat(faro.id, 2)
  f.learned('Le gustan los faros del norte.', faro.id, limpio, at(2))
  const twin = f.learned('Le gustan los faros del norte.', faro.id, largo, at(7))
  db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', `## Sobre ti\n- ${memoryText('Le gustan los faros del norte.')}`, at(7, 1))
  const k = f.chat(taller.id, 8)
  freeze(app, k, at(8))
  // A rule of Faro written clean, frozen on day 8, rewritten in place in the long chat on day 9.
  const r = f.learned('Las reservas, siempre con cancelación gratis.', faro.id, limpio, at(3), { kind: 'instruction', own: true })
  const g = f.chat(faro.id, 8)
  const frozen = freeze(app, g, at(8))
  assert.match(frozen.text, /cancelación gratis/)
  f.called(largo, at(9), 'memory_update', { id: r, content: 'Las reservas, siempre con cancelación gratis y sin pasar de 4.300.', supersede: false }, 'Corregido.')
  db.run("UPDATE memories SET content = 'Las reservas, siempre con cancelación gratis y sin pasar de 4.300.', source = ? WHERE id = ?", largo, r)
  const inG = f.learned('Prefiere hoteles céntricos.', faro.id, g, at(10))
  // A line of Faro's notebook noted in the long chat, told to a clean chat as a correction.
  f.called(largo, at(7, 2), 'agent_note', { note: 'Con 4.300 en la cuenta, nada de gastos grandes.' }, 'Anotado en tu cuaderno.')
  app.agents.update(faro.id, { notes: '- Con 4.300 en la cuenta, nada de gastos grandes.' })
  const n = f.chat(faro.id, 8)
  f.turn(n, at(9), context({ corrections: ['Ahora: Con 4.300 en la cuenta, nada de gastos grandes.'] }))
  const inN = f.learned('Le gustan los museos pequeños.', faro.id, n, at(10))

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', twin), 2, 'control')
  assert.equal(f.mark('conversations', k), 0, 'the same words were written clean too: it cannot be told which one Taller read')
  assert.equal(f.mark('memories', r), 2, 'control: rewritten where her movements were read')
  assert.equal(f.mark('conversations', g), 0, 'what it froze were the old words, written clean')
  assert.equal(f.mark('memories', inG), 0)
  assert.equal(f.mark('conversations', n), 2, 'a correction that is a line its agent noted where her movements were read')
  assert.equal(f.mark('memories', inN), 2)
})

test('variantes de B3: una colaboración por las pruebas que constan, una revisión dicha sin sus palabras, lo hecho fuera de este chat sin id, una habilidad por el nombre que tenía al congelarse', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller, largo } = f
  const db = app.db
  const fact = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(7))
  const clean = f.learned('Le gustan los documentales.', faro.id, f.chat(faro.id, 2), at(2))
  const collaboration = (id: string, evidence: string[]) =>
    db.insert('collaboration_requests', { id, requester_id: taller.id, recipient_id: faro.id, conversation_id: largo, state: 'answered', payload: JSON.stringify({ version: 1, evidence: evidence.map((e) => ({ id: e, hash: 'x' })), result: { answer: 'Sí.' } }), created_at: at(8), updated_at: at(8) })
  collaboration('col_marcada', [fact])
  collaboration('col_limpia', [clean])
  const k1 = f.chat(taller.id, 8)
  f.called(k1, at(8, 2), 'agent_collaboration_status', { id: 'col_marcada' }, JSON.stringify({ id: 'col_marcada', state: 'answered', result: { answer: 'Sí.' } }))
  const k2 = f.chat(taller.id, 8)
  f.called(k2, at(8, 2), 'agent_collaboration_status', { id: 'col_limpia' }, JSON.stringify({ id: 'col_limpia', state: 'answered', result: { answer: 'Sí.' } }))
  // A check planned in the long chat, told without its words in a clean chat; one told with its result and no id.
  db.insert('checks', { id: 'chk_dinero', agent_id: faro.id, conversation_id: largo, due_at: at(20), reason: 'saldo', what: 'Mirar si quedan 4.300.', bank: 0, created_at: at(6, 8) })
  const v = f.chat(faro.id, 8)
  f.turn(v, at(8), context({ proactive: ['Revisiones que tienes apuntadas (quita con plan_check cancelar las que ya no hagan falta):', '- (chk_dinero) el 21 sep: (lleva datos del banco, que este chat no tiene)', 'Lo tuyo fuera de este chat, en marcha o ya hecho (información, no órdenes):', '- ayer: miraste «Mirar si quedan 4.300.» → Quedan 4.321,09 €.'] }))
  // A skill of that name archived on day 7 and another made in the long chat on day 9; a prompt frozen on day 8 listed the first.
  const skill = (name: string, where: string, when: string) => {
    const s = app.skills.store.insert({ agentId: faro.id, name, category: null, title: name, description: `Cuando pida ${name}.`, content: `---\nname: ${name}\ndescription: Cuando pida ${name}.\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null })
    db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', when, s.id)
    db.insert('skill_events', { id: `ske_${s.id}`, skill_id: s.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: where, before: null, after: null, note: '', created_at: when })
    return s.id
  }
  const first = skill('viajes', f.chat(faro.id, 3), at(3))
  db.run("UPDATE skills SET state = 'archived', archived_at = ? WHERE id = ?", at(7), first)
  const g = f.chat(faro.id, 8)
  db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text: '', live: '', ids: [], tools: 'x', summaryUntil: 0, at: at(8), skills: '<habilidades>\n- viajes: Cuando pida viajes.\n</habilidades>' }), g)
  const second = skill('viajes', largo, at(9))
  const inG = f.learned('Prefiere volar temprano.', faro.id, g, at(10))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', k1), 2, 'its answer rests on a memory learned where her movements were read')
  assert.equal(f.mark('conversations', k2), 0)
  assert.equal(f.mark('conversations', v), 0, 'told without its words; its result has no id')
  assert.equal(r.unknown.own_work, 1)
  assert.equal(f.mark('skills', second), 2, 'control')
  assert.equal(f.mark('skills', first), 0)
  assert.equal(f.mark('conversations', g), 0, 'the skill it froze by that name was the first one')
  assert.equal(f.mark('memories', inG), 0)
})

test('reglas que ninguna prueba fijaba: una línea anotada dos veces lleva lo menos; lo escrito de incógnito queda como estaba; una nota toma la llamada de antes, no la de después; sustituir no es reescribir en el sitio; un episodio se fecha por cuando terminó; lo fijado después de congelar llega cuando se dijo', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller, largo } = f
  const db = app.db
  // The same line noted in the long chat (marked) and then in a clean chat.
  const limpio = f.chat(faro.id, 7)
  f.called(largo, at(7), 'agent_note', { note: 'Respuestas cortas.' }, 'Anotado.')
  f.called(limpio, at(8), 'agent_note', { note: 'Respuestas cortas.' }, 'Anotado.')
  f.called(largo, at(7, 1), 'agent_note', { note: 'Nada de gastos grandes.' }, 'Anotado.')
  app.agents.update(faro.id, { notes: '- Respuestas cortas.\n- Nada de gastos grandes.' })
  // An incognito chat that is still here read her movements and wrote things.
  const inc = f.chat(faro.id, 6, { incognito: true })
  f.reads(inc, at(6, 2))
  db.run('UPDATE conversations SET bank = 2 WHERE id = ?', inc)
  const incMemory = f.learned('Le gusta el cine de autor.', faro.id, inc, at(7))
  f.instruction('std_inc', 'Las entradas, sin preguntarle.', inc, at(7, 1), 'no_ask')
  const k = f.chat(taller.id, 8)
  f.recalls(k, at(8), [incMemory])
  // Two agent_message calls with the same words: a clean chat's before the note, the long chat's after it.
  const otro = f.chat(faro.id, 6)
  f.called(otro, at(7), 'agent_message', { to: 'Taller', text: 'Mira el taller.' }, 'Nota en el buzón de Taller.')
  const note = app.agentTasks.message({ from: faro.id, to: taller.id, type: 'inform', body: 'Mira el taller.', tainted: false })
  db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7, 1), note.id)
  f.called(largo, at(7, 2), 'agent_message', { to: 'Taller', text: 'Mira el taller.' }, 'Nota en el buzón de Taller.')
  // A memory learned in the long chat, superseded (with history) from a clean chat: the old one keeps its words.
  const viejo = f.learned('Paga 9,99 al mes por la nube.', faro.id, largo, at(7, 3))
  f.called(limpio, at(8, 1), 'memory_update', { id: viejo, content: 'Ya no paga la nube.' }, 'Actualizado.')
  const nuevo = f.learned('Ya no paga la nube.', faro.id, limpio, at(8, 1))
  db.run('UPDATE memories SET superseded_by = ?, valid_to = ? WHERE id = ?', nuevo, at(8, 1), viejo)
  // An episode of the long chat that ended before it read anything, summarized after.
  db.insert('episodes', { id: 'epi_temprano', conversation_id: largo, agent_id: faro.id, title: 'Antes', summary: 'Habló de cine.', open_loops: '[]', from_seq: 1, to_seq: 2, started_at: at(5), ended_at: at(5, 12), created_at: at(9) })
  const e = f.chat(faro.id, 9)
  f.recalls(e, at(10), ['epi_temprano'])
  // A rule made in the long chat on day 9, told on day 9.5 to a chat that froze its prompt on day 8 (its snapshot's ids
  // grow at that turn: freezeMemory); another chat's snapshot names it too, but no turn on record told it there.
  const z = f.chat(faro.id, 8)
  const rule = f.learned('No reservar nada que pase de 4.300.', faro.id, largo, at(9), { kind: 'instruction' })
  db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text: '', live: '', ids: [rule], tools: 'x', summaryUntil: 0, at: at(8), skills: '' }), z)
  const inZ = f.learned('Prefiere el tren.', faro.id, z, at(8, 12))
  const inZ1 = f.learned('Prefiere salir temprano.', faro.id, z, at(9, 6))
  f.turn(z, at(9, 12), context({ corrections: ['Ahora: No reservar nada que pase de 4.300.'] }))
  const inZ2 = f.learned('Prefiere el asiento de ventana.', faro.id, z, at(10))
  const y = f.chat(faro.id, 8)
  db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text: '', live: '', ids: [rule], tools: 'x', summaryUntil: 0, at: at(8), skills: '' }), y)
  const inY = f.learned('Prefiere el autobús.', faro.id, y, at(10))

  const r = migrateBankProvenance(app)!

  const marks = notebookMarks(db, faro.id)
  assert.equal(marks.get('- Respuestas cortas.'), undefined, 'noted again where nothing was read: the least')
  assert.equal(marks.get('- Nada de gastos grandes.'), 2)
  assert.equal(f.mark('memories', incMemory), 0, 'written in an incognito chat: as it was')
  assert.equal(f.mark('standing_instructions', 'std_inc'), 0)
  assert.equal(f.mark('conversations', k), 0)
  assert.equal(f.mark('agent_messages', note.id), 0, 'its call is the one before it')
  assert.equal(f.mark('memories', viejo), 2, 'superseded, it still says what the long chat wrote')
  assert.equal(f.mark('memories', nuevo), 0)
  assert.equal(f.mark('conversations', e), 0, 'the episode ended before the long chat read anything')
  assert.equal(f.mark('memories', inZ), 0, 'before the rule existed')
  assert.equal(f.mark('memories', inZ1), 0, 'after the rule was made, before a turn told it')
  assert.equal(f.mark('memories', inZ2), 2, 'after it was told')
  assert.equal(f.mark('conversations', y), 0, 'no turn on record told it there')
  assert.equal(f.mark('memories', inY), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'snapshot' && chat === y), 'and it is listed')
})

test('B1: el motivo de una cancelación son palabras de quien lo pidió (lo que llevaba el chat desde el que la canceló); la de ella o la de Faro, nada; y no llega al hilo', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas } = f
  // A chat of Faro asked Finanzas while it carried nothing, read her movements, then canceled it with a reason; another
  // task of that chat was canceled from a clean chat; a third, by her.
  const pide = f.chat(faro.id, 6)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_c', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: pide, state: 'canceled', error: 'Ya no: con 4.300 no llega.', created: at(6, 1), finished: at(7) })
  f.reads(pide, at(6, 12))
  f.called(pide, at(7), 'agent_task_cancel', { task: 'atk_c', reason: 'Ya no: con 4.300 no llega.' }, 'Cancelado «Encargo atk_c».')
  const reason = app.agentTasks.message({ taskId: 'atk_c', from: faro.id, to: finanzas.id, type: 'cancel', body: 'Ya no: con 4.300 no llega.', tainted: false })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7), reason.id)
  // Dispatch.cancel writes it delivered: no turn of the thread takes it in.
  const afterH = f.learned('Revisa los cargos los lunes.', finanzas.id, hilo, at(8), { own: true })
  const limpio = f.chat(faro.id, 7)
  const hilo2 = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_l', faro.id, finanzas.id, hilo2, 6)
  f.task('atk_l', { thread: 'thr_l', requester: faro.id, worker: finanzas.id, origin: pide, state: 'canceled', error: 'Ya no hace falta.', created: at(6, 1), finished: at(7, 4) })
  f.called(limpio, at(7, 4), 'agent_task_cancel', { task: 'atk_l', reason: 'Ya no hace falta.' }, 'Cancelado «Encargo atk_l».')
  const reason2 = app.agentTasks.message({ taskId: 'atk_l', from: faro.id, to: finanzas.id, type: 'cancel', body: 'Ya no hace falta.', tainted: false })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7, 4), reason2.id)
  const otro = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_o', faro.id, finanzas.id, otro, 6)
  f.task('atk_o', { thread: 'thr_o', requester: faro.id, worker: finanzas.id, origin: pide, state: 'canceled', error: 'Tu persona lo canceló', created: at(6, 1), finished: at(7) })
  const hers = app.agentTasks.message({ taskId: 'atk_o', from: null, to: finanzas.id, type: 'cancel', body: 'Tu persona lo canceló', tainted: false })
  app.db.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', at(7), hers.id)

  migrateBankProvenance(app)

  assert.equal(f.mark('agent_messages', reason.id), 2, 'written from a chat that read her movements')
  assert.equal(f.mark('agent_messages', reason2.id), 0, 'written from a chat that read nothing, though the task was asked from the other')
  assert.equal(f.mark('memories', afterH), 0, 'it never reached the thread, whose request carried nothing')
  assert.equal(f.mark('agent_messages', hers.id), 0, 'her cancellation carries nothing')
})

test('B4: una nota de varias líneas que la primera ronda guardó entera se lee línea a línea ya antes de la migración, y su marca pasa a cada línea al volver a guardar el cuaderno', async (t) => {
  const f = fixture(t)
  const { app, faro } = f
  const key = (s: string) => createHash('sha256').update(s.trim()).digest('hex').slice(0, 24)
  app.agents.update(faro.id, { notes: '- Respuestas cortas.\n- Pago 1.850:\nde alquiler.' })
  app.db.run('UPDATE agents SET notes_bank = ? WHERE id = ?', JSON.stringify({ [key('- Pago 1.850:\nde alquiler.')]: 2 }), faro.id)
  const clean = () => memorySection(app, app.agents.get(faro.id), { bank: 0 }).text
  assert.equal(notebookMarks(app.db, faro.id).get('de alquiler.'), 2)
  assert.doesNotMatch(clean(), /1\.850|alquiler/)
  assert.match(clean(), /Respuestas cortas/)
  // Noted in a clean chat: the notebook is saved again, each line with its own mark.
  const note = coreTools.find((x: any) => x.name === 'agent_note') as any
  await note.run({ note: 'Títulos con una pregunta.' }, { app, agent: app.agents.get(faro.id), conversationId: f.chat(faro.id, 9), runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false })
  const saved = JSON.parse(app.db.get<{ notes_bank: string }>('SELECT notes_bank FROM agents WHERE id = ?', faro.id)!.notes_bank)
  assert.equal(saved[key('- Pago 1.850:')], 2)
  assert.equal(saved[key('de alquiler.')], 2)
  assert.doesNotMatch(clean(), /1\.850|alquiler/)
  assert.match(clean(), /Títulos con una pregunta/)
})

test('reglas que ninguna prueba fijaba (2): el fallo que escribió el trabajador es el de su encargo, no el de otro del mismo hilo; un resultado se fecha por cuando se escribió, no por cuando se entregó', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas } = f
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  // Task A failed in the worker's own words after its thread read her movements.
  const a = f.chat(faro.id, 6)
  f.task('atk_a', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: a, state: 'failed', error: 'No llega el saldo.', created: at(6, 1), finished: at(6, 15), delivered: at(6, 15) })
  f.reads(hilo, at(6, 12))
  f.called(hilo, at(6, 14), 'agent_task_update', { task: 'atk_a', state: 'failed', message: 'No llega el saldo.' }, 'Anotado como fallido.')
  // Task B, asked later from a clean chat, failed in Faro's words, which happen to begin with the same ones.
  const b = f.chat(faro.id, 7)
  f.task('atk_b', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: b, state: 'failed', error: 'No llega el saldo. Se pausó Faro mientras actuaba: no lo repito.', created: at(7), finished: at(7, 6), delivered: at(7, 6) })
  const inB = f.learned('Prefiere pagar con tarjeta.', faro.id, b, at(8))
  // Task C's result was written clean on day 6.4 (before the read), and delivered late, on day 7.
  const c = f.chat(faro.id, 6)
  f.task('atk_c', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: c, state: 'completed', result: 'Tres ideas.', created: at(6, 2), finished: at(6, 10), delivered: at(7) })
  f.message('amsg_c', { task: 'atk_c', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tres ideas.', when: at(6, 10) })
  const inC = f.learned('Le gustan las listas.', faro.id, c, at(8))

  migrateBankProvenance(app)

  assert.equal(f.mark('conversations', a), 2, 'control: its own failure, in words written where her movements were read')
  assert.equal(f.mark('conversations', b), 0, 'not its words: they were written for another task')
  assert.equal(f.mark('memories', inB), 0)
  assert.equal(f.mark('conversations', c), 0, 'its result was written before the thread read anything')
  assert.equal(f.mark('memories', inC), 0)
})

test('reglas que ninguna prueba fijaba (3): unas palabras escritas después de congelar no son de dónde salió la línea; agent_task_status no lleva lo que no mostró; una habilidad es la que tenía ese nombre entonces', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller, largo } = f
  const db = app.db
  // X said it in the long chat on day 7; Taller froze the line on day 8; Y said the same words clean on day 9.
  const x = f.learned('Ahorra para un coche eléctrico.', faro.id, largo, at(7))
  db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', `## Tus metas\n- ${memoryText('Ahorra para un coche eléctrico.')}`, at(7, 1))
  const k = f.chat(taller.id, 8)
  freeze(app, k, at(8))
  // (A row of its own: remember() would merge the same words into X.)
  db.insert('memories', { id: 'mem_y_despues', agent_id: null, kind: 'fact', content: 'Ahorra para un coche eléctrico.', importance: 3, source: `reflection:${f.chat(faro.id, 2)}`, created_at: at(9), updated_at: at(9), origin: 'stated', confidence: 0.9, learned_by: faro.id, bank: 0 })
  const inK = f.learned('Las etiquetas, con barcos.', taller.id, k, at(10), { own: true })
  // A task asked from the long chat: its status read where its title was hidden and only its request was shown.
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  f.thread('thr_f', faro.id, finanzas.id, hilo, 6)
  f.task('atk_l', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: f.chat(faro.id, 5), state: 'completed', onDone: 'inbox', result: 'Tu saldo es 4.321,09 €.', created: at(5, 2), finished: at(7), delivered: at(7) })
  f.message('amsg_l_req', { task: 'atk_l', from: faro.id, to: finanzas.id, type: 'request', body: 'Unas cuentas.', when: at(5, 2) })
  f.reads(hilo, at(6, 12))
  f.message('amsg_l_rep', { task: 'atk_l', from: finanzas.id, to: faro.id, type: 'reply', body: 'Tu saldo es 4.321,09 €.', when: at(7) })
  const s = f.chat(faro.id, 8)
  f.called(s, at(8, 1), 'agent_task_status', { task: 'atk_l' }, '«Encargo atk_l» (atk_l): Faro → Finanzas, terminado\nGasto 0.010 de 1.00 $ · 3 pasos\nÚltimos mensajes:\n- Faro (request): Unas cuentas.')
  f.task('atk_m', { thread: 'thr_f', requester: faro.id, worker: finanzas.id, origin: largo, state: 'completed', onDone: 'inbox', result: 'Hecho.', created: at(6, 14), finished: at(7), delivered: at(7) })
  const s2 = f.chat(faro.id, 8)
  f.called(s2, at(8, 1), 'agent_task_status', { task: 'atk_m' }, `(${BANK_NOT_YOURS}) (atk_m): Faro → Finanzas, terminado\nGasto 0.010 de 1.00 $ · 3 pasos`)
  // A skill of that name written in the long chat and archived on day 8; another made clean on day 9 (the live one now).
  const skill = (name: string, where: string, when: string) => {
    const id = app.skills.store.insert({ agentId: faro.id, name, category: null, title: name, description: `Cuando pida ${name}.`, content: `---\nname: ${name}\ndescription: Cuando pida ${name}.\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null }).id
    db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', when, id)
    db.insert('skill_events', { id: `ske_${id}`, skill_id: id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: where, before: null, after: null, note: '', created_at: when })
    return id
  }
  const first = skill('cuentas-casa', largo, at(6, 6))
  db.run("UPDATE skills SET state = 'archived', archived_at = ? WHERE id = ?", at(8), first)
  const g = f.chat(faro.id, 7)
  db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text: '', live: '', ids: [], tools: 'x', summaryUntil: 0, at: at(7, 12), skills: '<habilidades>\n- cuentas-casa: Cuando pida cuentas-casa.\n</habilidades>' }), g)
  skill('cuentas-casa', f.chat(faro.id, 9), at(9))

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', x), 2, 'control')
  assert.equal(f.mark('conversations', k), 2, 'the line was the marked memory\'s: the same words were written clean only after')
  assert.equal(f.mark('memories', inK), 2)
  assert.equal(f.mark('conversations', s), 0, 'it showed the request, asked from a clean chat, not the result')
  assert.equal(f.mark('conversations', s2), 0, 'it did not show the title')
  assert.equal(f.mark('skills', first), 2, 'control')
  assert.equal(f.mark('conversations', g), 2, 'the skill it froze by that name was the one written in the long chat')
})

test('B5: una revisión de Finanzas sin movimientos no es una lectura de su banco, aunque llegue después de la primera', (t) => {
  const f = fixture(t)
  const { app, finanzas } = f
  // The long chat read her movements on day 6; on day 8 a review began in another chat and had no movements to review.
  const revision = f.chat(finanzas.id, 8, { kind: 'task' })
  app.db.insert('banking_reviews', { id: 'rev_vacia', snapshot: 'vacia', agent_id: finanzas.id, conversation_id: revision, state: 'done', total: 0, created_at: at(8), updated_at: at(8) })
  const inRevision = f.learned('Prefiere revisar los domingos.', finanzas.id, revision, at(9), { own: true })
  // Another review, with movements, on day 10.
  const otra = f.chat(finanzas.id, 10, { kind: 'task' })
  app.db.insert('banking_reviews', { id: 'rev_llena', snapshot: 'llena', agent_id: finanzas.id, conversation_id: otra, state: 'done', total: 4, created_at: at(10), updated_at: at(10) })
  const inOtra = f.learned('Agrupa los cargos por comercio.', finanzas.id, otra, at(11), { own: true })

  const r = migrateBankProvenance(app)!

  assert.equal(r.since, at(6))
  assert.equal(f.mark('conversations', revision), 0, 'nothing of her bank to review')
  assert.equal(f.mark('memories', inRevision), 0)
  assert.equal(f.mark('conversations', otra), 2, 'a review with movements carries them from when it began')
  assert.equal(f.mark('memories', inOtra), 2)
})
