import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The corrective migration of the bank marks (services/bank-context.ts migrateBankProvenance) runs once, on her real
 * database, and nothing ever unmarks: so it marks only what provenance says carried her bank data, and never guesses
 * against her. What was written before her first bank connection, where the chat is gone or was incognito, stays as it
 * was; no agent's reach stands in for a chat that is gone; a chat carries her bank data from the moment it took it in
 * (a finance read, a recalled memory, a frozen prompt), and what was written there before that carries nothing. Its
 * work is linear, it leaves a record, and run dry it says the same without writing. Every name, merchant and figure is
 * invented; the history is laid out by hand, in days from a fixed start, so that what must be marked is known before.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { migrateBankProvenance, notebookMarks, PROVENANCE_RECORD } = await import('../src/services/bank-context.ts')
const { memorySection } = await import('../src/memory/snapshot.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { cpuNow } = await import('./support/wait.ts')
const { profileWithout } = await import('../src/memory/memory.ts')

type AppT = InstanceType<typeof App>

const BASE = Date.parse('2026-09-01T00:00:00.000Z')
/** A moment of the invented history: `day` days (and `hour` hours) after its start. */
const at = (day: number, hour = 0) => new Date(BASE + day * 86_400_000 + hour * 3_600_000).toISOString()

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-sin-adivinar-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const mk = (template: string, name: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, name, provider: 'local', model: 'fixture', ...extra } as any)
  const faro = mk('main', 'Faro', { role: 'main' })
  const finanzas = mk('finance', 'Finanzas')
  const taller = mk('research', 'Taller')
  return { app, faro, finanzas, taller, ...history(app) }
}

/** What builds an invented history on a database: every row with the moment it was written. */
function history(app: AppT) {
  const db = app.db
  let k = 0
  /** Her first bank connection, on `day`; and who she lets read what. */
  const connect = (day: number, grants: Record<string, 'transactions' | 'balances' | 'none'>) => {
    db.setSetting('banking.config', { connections: [{ provider: 'simplefin', connectedAt: at(day), syncedAt: at(day), attemptedAt: null, error: null, warnings: [] }], syncHours: 12 })
    db.setSetting('banking.grants', grants)
  }
  const chat = (agentId: string, day: number, o: { incognito?: boolean; kind?: 'chat' | 'task' } = {}) => {
    const c = app.conversations.create(agentId, o.kind ?? 'chat', '', !!o.incognito)
    db.run('UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?', at(day), at(day), c.id)
    return c.id
  }
  const said = (conversationId: string, when: string, m: Record<string, unknown>) => {
    const row = app.conversations.add(conversationId, { role: 'user', content: '', source: 'mac', ...m } as any)
    db.run('UPDATE messages SET created_at = ? WHERE id = ?', when, row.id)
    return row
  }
  /** Finanzas answered here: her movements (2) or her balances (1), as native Finanzas answers (JSON). */
  const reads = (conversationId: string, when: string, level: 1 | 2 = 2) =>
    said(conversationId, when, { role: 'tool', content: level === 2 ? '{"transactions":[{"amount":"-17.99","description":"Streaming Ficticio"}],"connections":[]}' : '{"accounts":[{"id":"acc_1","name":"Cuenta","balance":1234.5}],"connections":[]}', toolCallId: `f${++k}`, toolName: level === 2 ? 'finance_transactions' : 'finance_accounts', source: 'tool' })
  /** A memory learned in a chat at a moment, left as the word list left it: unmarked and for every agent unless `bank`. */
  const learned = (content: string, learner: string, conversationId: string, when: string, o: { kind?: string; bank?: number; own?: boolean; importance?: number } = {}) => {
    const m = app.memory.remember({ content, kind: o.kind ?? 'fact', importance: o.importance ?? 4, confidence: 0.9, learnedBy: learner, agentId: o.own ? learner : null, source: `reflection:${conversationId}`, origin: 'stated' })
    db.run('UPDATE memories SET bank = ?, agent_id = ?, audience = NULL, created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?', o.bank ?? 0, o.own ? learner : null, when, when, when, m.id)
    return m.id
  }
  const recalls = (conversationId: string, when: string, ids: string[]) => {
    const m = said(conversationId, when, { content: '¿Y eso?' })
    db.run('UPDATE messages SET recalled = ? WHERE id = ?', JSON.stringify(ids), m.id)
  }
  const instruction = (id: string, text: string, conversationId: string | null, when: string, kind = 'note') =>
    db.insert('standing_instructions', { id, kind, text, quote: conversationId ? text.toLowerCase() : '', conversation_id: conversationId, created_at: when })
  /** The agent called one of its tools here (the call, then its receipt). */
  const called = (conversationId: string, when: string, name: string, args: Record<string, unknown>, receipt: string) => {
    const id = `c${++k}`
    said(conversationId, when, { role: 'assistant', content: '', source: 'agent', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
    said(conversationId, new Date(Date.parse(when) + 1000).toISOString(), { role: 'tool', content: receipt, toolCallId: id, toolName: name, source: 'tool' })
  }
  const mark = (table: string, id: string) => Number(db.get<{ bank: number }>(`SELECT bank FROM ${table} WHERE id = ?`, id)?.bank)
  return { connect, chat, said, reads, learned, recalls, instruction, called, mark }
}

test('lo que no se puede saber queda como estaba: antes de su primera conexión, de un chat borrado o de incógnito, y lo que un chat escribió antes de leer el banco', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  // A long chat with Faro began before Finanzas existed.
  const largo = f.chat(faro.id, 0)
  const old = f.learned('Prefiere las piezas pequeñas.', faro.id, largo, at(1))
  // V4b: a chat that was deleted before Finanzas was set up, with what was learned and said there.
  const borrado = f.chat(faro.id, 2)
  const gone = f.learned('Tiene ahorros para el viaje de primavera.', faro.id, borrado, at(2, 1))
  f.instruction('std_borrado', 'Los correos a su casero, enséñaselos antes.', borrado, at(2, 2), 'show_first')
  const tallerViejo = f.chat(taller.id, 3)
  const tallerRule = f.learned('Los títulos llevan una pregunta.', taller.id, tallerViejo, at(3, 1), { kind: 'instruction', own: true })
  app.conversations.delete(borrado)
  app.conversations.delete(tallerViejo)
  // V4a: one said in an incognito chat keeps no chat at all.
  f.instruction('std_incognito', 'Las recetas, sin preguntarle.', null, at(4), 'no_ask')
  // Her first bank connection, on day 5. The long chat reads her movements on day 7; what it learned on day 6 could not
  // carry them, what it learned on day 8 does.
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const before = f.learned('Su taller abre los viernes por la tarde.', faro.id, largo, at(6))
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const after = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(8))
  const rule = f.learned('No reservar nada que pase de los 4.300 del viaje.', faro.id, largo, at(8, 1), { kind: 'instruction' })
  // V4c: a chat of Taller recalled what the word list let go (it was for every agent then). What Taller learned there
  // before carries nothing; after, it carries her movements (and stays Taller's: it learned it).
  const tallerChat = f.chat(taller.id, 9)
  const tallerBefore = f.learned('Prefiere etiquetas con faros.', taller.id, tallerChat, at(9, 1), { own: true })
  f.recalls(tallerChat, at(9, 2), [after])
  const tallerAfter = f.learned('Prefiere bocetos sobre suscripciones caras.', taller.id, tallerChat, at(9, 3), { own: true })

  const r = migrateBankProvenance(app)!

  const bank = (id: string) => app.memory.get(id).bank
  assert.equal(r.since, at(7), 'the first read of her bank data on record (the connection of day 5 brought nothing read before)')
  assert.equal(bank(old), 0, 'learned before her first bank connection')
  assert.equal(bank(before), 0, 'learned in the long chat before it read her movements')
  assert.equal(bank(after), 2, 'learned there after it read them, whatever its words')
  assert.equal(bank(rule), 2)
  assert.equal(bank(gone), 0, 'V4b: its chat is gone, so what it carries cannot be told')
  assert.ok(app.memory.canSee(taller.id, app.memory.get(gone), { clean: true }), 'and it is still for every agent')
  assert.equal(f.mark('standing_instructions', 'std_borrado'), 0, 'V4a: said in a chat that is gone')
  assert.equal(f.mark('standing_instructions', 'std_incognito'), 0, 'V4a: said in an incognito chat')
  assert.equal(f.mark('conversations', tallerChat), 2, 'V4c: the chat of Taller that recalled it carries it')
  assert.equal(bank(tallerBefore), 0, 'what Taller learned there before the recall')
  assert.equal(bank(tallerAfter), 2, 'and what it learned after')
  assert.equal(app.memory.get(tallerAfter).agentId, taller.id)
  assert.equal(bank(tallerRule), 0, 'V4c: Taller\'s own rule from a chat that is gone: no reach of Taller stands in for it')
  // Her standing instructions from deleted or incognito chats are told whole in a clean chat, not named as held back.
  const clean = systemPrompt(app, app.agents.get(faro.id), toolsFor(app, app.agents.get(faro.id)), undefined, undefined, { bank: 0 })
  assert.match(clean, /Enséñaselo siempre antes: Los correos a su casero/)
  assert.match(clean, /Sin preguntarle: Las recetas, sin preguntarle/)
  assert.doesNotMatch(clean, /lleva datos del banco/)
  // Taller keeps its rule in its clean chats and in the one that took her movements in.
  for (const level of [0, 2]) assert.match(memorySection(app, app.agents.get(taller.id), { bank: level }).text, /Los títulos llevan una pregunta/)
})

test('V4e: un chat cuyo prompt congelado llevaba una regla que ahora se marca la lleva desde entonces, y lo que publicó o anotó a otro agente después también', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 6)
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const rule = f.learned('No reservar nada que pase de los 4.300 del viaje.', faro.id, largo, at(8), { kind: 'instruction' })
  // Another chat of Faro froze its prompt with that rule on day 9, and worked from it.
  const otro = f.chat(faro.id, 8, {})
  app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text: '- No reservar nada que pase de los 4.300 del viaje.', live: '', ids: [rule], tools: 'x', summaryUntil: 0, at: at(9), skills: '' }), otro)
  f.said(otro, at(9, 1), { role: 'assistant', content: 'Reservado sin pasar de 4.300.', source: 'agent' })
  const board = app.boards.create(app.agents.get(faro.id), { title: 'Viaje', members: [{ agent: app.agents.get(taller.id) }] })
  const post = (id: string, when: string, text: string) => {
    app.db.insert('board_posts', { id, board_id: board.id, agent_id: faro.id, kind: 'note', body: text, tainted: 0, incognito: 0, bank: 0, expires_at: at(60), created_at: when })
    f.called(otro, when, 'board_post', { board: 'Viaje', kind: 'note', text }, `Publicado (${id}).`)
  }
  const note = (id: string, when: string, text: string) => {
    f.called(otro, when, 'agent_message', { to: 'Taller', text }, 'Nota en el buzón de Taller; la verá en su próximo turno.')
    app.db.insert('agent_messages', { id, task_id: null, from_agent_id: faro.id, to_agent_id: taller.id, type: 'inform', body: text, artifacts: '[]', tainted: 0, incognito: 0, bank: 0, created_at: new Date(Date.parse(when) + 500).toISOString() })
  }
  post('pst_antes', at(8, 6), 'Mirando hoteles.')
  post('pst_despues', at(9, 2), 'Hotel elegido.')
  note('amsg_antes', at(8, 7), 'Busca fotos del pueblo.')
  note('amsg_despues', at(9, 3), 'El hotel ya está.')
  assert.equal(f.mark('conversations', otro), 0, 'control: the word list left it clean')

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', rule), 2)
  assert.equal(f.mark('conversations', otro), 2, 'its frozen prompt carried the rule')
  assert.equal(f.mark('board_posts', 'pst_antes'), 0, 'posted before its prompt carried it')
  assert.equal(f.mark('board_posts', 'pst_despues'), 2)
  assert.equal(f.mark('agent_messages', 'amsg_antes'), 0, 'a note written before')
  assert.equal(f.mark('agent_messages', 'amsg_despues'), 2, 'and one written after')
  assert.equal(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', otro)!.memory_snapshot, '', 'its frozen prompt is rebuilt')
  assert.ok(r.frozen >= 1)
  // The note Taller may not read now waits in its inbox: it is neither handed over nor named (Taller could not read it).
  const taken = app.agentTasks.takeInbox(taller.id)
  assert.deepEqual(taken.map((m) => m.body), ['Busca fotos del pueblo.'])
})

test('sigue lo que pasó de un chat a otro, cada cosa desde su momento: un episodio, memory_search, un traspaso, un encargo de ida y vuelta, una reescritura, la revisión de Finanzas', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  const compras = app.agents.create({ template: 'research', name: 'Compras', provider: 'local', model: 'fixture' } as any)
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none', [compras.id]: 'balances' })
  const limpio = f.chat(faro.id, 3)
  const rewritten = f.learned('Le gusta el cine de autor.', faro.id, limpio, at(4))
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const figure = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(6, 2))
  // Rewritten in place in the long chat after it read her movements (memory_update, «Corregido.»): its new words were
  // written there.
  f.called(largo, at(7), 'memory_update', { id: rewritten, content: 'Le gusta el cine de autor, pero sin pagar más suscripciones.', supersede: false }, 'Corregido.')
  app.db.run("UPDATE memories SET content = 'Le gusta el cine de autor, pero sin pagar más suscripciones.', source = ? WHERE id = ?", largo, rewritten)
  // Two episodes of the long chat: one written before it read anything, one after; each recalled in another chat.
  const episode = (id: string, when: string) => app.db.insert('episodes', { id, conversation_id: largo, agent_id: faro.id, title: 'Repaso', summary: 'Repasó cosas.', open_loops: '[]', from_seq: 1, to_seq: 2, started_at: when, ended_at: when, created_at: when })
  episode('epi_antes', at(5, 12))
  episode('epi_despues', at(7, 1))
  const epiAntes = f.chat(faro.id, 8)
  f.recalls(epiAntes, at(8, 1), ['epi_antes'])
  const epiDespues = f.chat(faro.id, 8)
  f.recalls(epiDespues, at(8, 1), ['epi_despues'])
  // memory_search listed her figure in another chat.
  const busca = f.chat(faro.id, 8)
  f.said(busca, at(8, 2), { role: 'tool', content: `[${figure}] (fact, importancia 4, 23 nov 2026) Netflix le sube a 17,99 desde marzo.`, toolCallId: 'ms1', toolName: 'memory_search', source: 'tool' })
  // The long chat was handed over to Compras.
  const pasado = f.chat(compras.id, 8)
  app.db.run('UPDATE conversations SET handoff_from = ? WHERE id = ?', largo, pasado)
  // Two tasks for Taller in the same thread: one from a clean chat (day 8), one from the long chat (day 8.5). The clean
  // chat's task comes back on day 9.5, when the thread already carried her movements.
  const encarga = f.chat(faro.id, 7)
  const hilo = f.chat(taller.id, 7, { kind: 'task' })
  app.db.insert('agent_threads', { id: 'thr_1', requester_agent_id: faro.id, worker_agent_id: taller.id, conversation_id: hilo, paused: 0, created_at: at(7), updated_at: at(7) })
  const task = (id: string, origin: string, created: string, finished: string) =>
    app.db.insert('agent_tasks', { id, thread_id: 'thr_1', root_id: id, requester_agent_id: faro.id, worker_agent_id: taller.id, origin_conversation_id: origin, title: id, instructions: 'Tres títulos.', state: 'completed', on_done: 'resume', budget_usd: 1, dedupe_key: id, bank: 0, created_at: created, updated_at: finished, finished_at: finished, delivered_at: finished })
  task('atk_limpio', encarga, at(8), at(9, 12))
  task('atk_largo', largo, at(8, 12), at(9))
  const message = (id: string, taskId: string, from: string, to: string, when: string) => app.db.insert('agent_messages', { id, task_id: taskId, from_agent_id: from, to_agent_id: to, type: from === faro.id ? 'request' : 'reply', body: '…', artifacts: '[]', tainted: 0, bank: 0, created_at: when })
  message('amsg_peticion', 'atk_limpio', faro.id, taller.id, at(8))
  message('amsg_respuesta', 'atk_limpio', taller.id, faro.id, at(9, 12))
  const tallerBefore = f.learned('Prefiere títulos cortos.', taller.id, hilo, at(8, 6), { own: true })
  const tallerAfter = f.learned('Prefiere títulos con una cifra.', taller.id, hilo, at(9, 1), { own: true })
  const check = (id: string, when: string) => app.db.insert('checks', { id, agent_id: faro.id, conversation_id: encarga, due_at: at(20), reason: 'prueba', what: 'Mirar los títulos.', bank: 0, created_at: when })
  check('chk_antes', at(9))
  check('chk_despues', at(9, 18))
  // A Finanzas review: its conversation carries her movements from its start.
  const revision = f.chat(finanzas.id, 5, { kind: 'task' })
  app.db.insert('banking_reviews', { id: 'rev_1', snapshot: 'huella', agent_id: finanzas.id, conversation_id: revision, state: 'done', total: 3, created_at: at(5, 1), updated_at: at(5, 2) })
  const reviewed = f.learned('Revisa los cargos los domingos.', finanzas.id, revision, at(5, 3), { own: true })
  // What the worker handed back in that thread: an artifact before the long chat's request reached it, one after.
  const artifact = (id: string, when: string) => app.db.insert('agent_artifacts', { id, task_id: 'atk_limpio', agent_id: taller.id, name: id, mime: 'text/markdown', content: 'Títulos.', tainted: 0, bank: 0, created_at: when })
  artifact('art_antes', at(8, 6))
  artifact('art_despues', at(9, 6))
  // A routine runs in the chat that asked (marked by the result that came back) and another in a clean chat.
  const routine = (id: string, conversationId: string) => app.db.insert('tasks', { id, agent_id: faro.id, title: id, instructions: 'Mirar los títulos.', schedule: JSON.stringify({ type: 'daily', time: '09:00' }), conversation_id: conversationId, created_at: at(9), updated_at: at(9) })
  routine('tsk_encarga', encarga)
  routine('tsk_limpio', limpio)
  // A skill written in the long chat after it read her movements, absorbed by the curator into one written clean.
  const skill = (name: string, where: string, when: string) => {
    const created = app.skills.store.insert({ agentId: faro.id, name, category: null, title: name, description: `Cuando pida ${name}.`, content: `---\nname: ${name}\ndescription: Cuando pida ${name}.\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null })
    app.db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', when, created.id)
    app.db.insert('skill_events', { id: `ske_${name}`, skill_id: created.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: where, before: null, after: null, note: '', created_at: when })
    return created.id
  }
  const umbrella = skill('repasar-cuentas', limpio, at(4))
  const absorbed = skill('repasar-cargos', largo, at(6, 3))
  app.db.run("UPDATE skills SET state = 'archived', archived_at = ?, absorbed_into = 'repasar-cuentas' WHERE id = ?", at(7, 3), absorbed)

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', rewritten), 2, 'rewritten where her movements were read')
  assert.equal(f.mark('conversations', epiAntes), 0, 'an episode written before the long chat read anything')
  assert.equal(f.mark('conversations', epiDespues), 2, 'and one written after')
  assert.equal(f.mark('conversations', busca), 2, 'memory_search listed a marked memory')
  assert.equal(f.mark('conversations', pasado), 2, 'handed over from the long chat')
  assert.equal(f.mark('conversations', hilo), 2, 'the worker\'s thread took the long chat\'s request')
  assert.equal(f.mark('memories', tallerBefore), 0, 'what Taller learned there before')
  assert.equal(f.mark('memories', tallerAfter), 2, 'and after')
  assert.equal(f.mark('agent_tasks', 'atk_largo'), 2)
  assert.equal(f.mark('agent_tasks', 'atk_limpio'), 2, 'its result was written in a thread that carried them')
  assert.equal(f.mark('agent_messages', 'amsg_peticion'), 0, 'its request was written in a clean chat')
  assert.equal(f.mark('agent_messages', 'amsg_respuesta'), 2)
  assert.equal(f.mark('conversations', encarga), 2, 'the result came back to the chat that asked')
  assert.equal(f.mark('checks', 'chk_antes'), 0, 'planned there before the result came back')
  assert.equal(f.mark('checks', 'chk_despues'), 2)
  assert.equal(f.mark('conversations', revision), 2)
  assert.equal(f.mark('memories', reviewed), 2)
  assert.equal(f.mark('agent_artifacts', 'art_antes'), 0)
  assert.equal(f.mark('agent_artifacts', 'art_despues'), 2)
  assert.equal(f.mark('tasks', 'tsk_encarga'), 2, 'a routine runs where it was asked: as that chat carries now')
  assert.equal(f.mark('tasks', 'tsk_limpio'), 0)
  assert.equal(f.mark('skills', absorbed), 2)
  assert.equal(f.mark('skills', umbrella), 2, 'what absorbed it carries it')
})

test('sin ninguna conexión al banco registrada, la migración no marca nada (y no vuelve a correr)', (t) => {
  const f = fixture(t)
  const { app, faro } = f
  // Marks as the old migration left them, and a finance tool that answered from the old Actual route (text).
  const largo = f.chat(faro.id, 0)
  f.said(largo, at(1), { role: 'tool', content: '- Cuenta corriente: 1.234,00 €', toolCallId: 'x', toolName: 'finance_accounts', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const m = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(2))
  const r = migrateBankProvenance(app)!
  assert.equal(r.since, null)
  assert.equal(r.changes.length, 0)
  assert.equal(f.mark('memories', m), 0)
  assert.equal(app.db.setting('banking.provenance', 0), 4)
  assert.equal(migrateBankProvenance(app), undefined, 'once')
})

test('al arrancar no corre hasta que se diga que puede (su ensayo en seco se lee antes sobre una copia de sus datos)', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions' })
  const largo = f.chat(faro.id, 6)
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const m = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(8))
  app.seed()
  assert.equal(f.mark('memories', m), 0, 'nothing marked at start without her go-ahead')
  assert.equal(app.db.setting('banking.provenance', 0), 0)
  app.db.setSetting('banking.provenanceReady', true)
  app.seed()
  assert.equal(f.mark('memories', m), 2)
})

test('si falla al arrancar, Faro arranca igual, no deja nada a medias, lo dice en una línea y lo intenta en el arranque siguiente', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas } = f
  app.db.setSetting('banking.provenanceReady', true)
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions' })
  const largo = f.chat(faro.id, 6)
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const m = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(8))
  f.instruction('std_largo', 'No toques los ahorros del viaje.', largo, at(8, 1))
  // The disk refuses one of its writes, halfway.
  app.db.run("CREATE TRIGGER cerrado BEFORE UPDATE OF bank ON standing_instructions BEGIN SELECT RAISE(ABORT, 'disco lleno'); END")
  const said: string[] = []
  const warn = console.warn
  const info = console.log
  console.warn = (...a: unknown[]) => void said.push(a.join(' '))
  console.log = (...a: unknown[]) => void said.push(a.join(' '))
  try {
    assert.doesNotThrow(() => app.seed(), 'what starts Faro goes on')
  } finally {
    console.warn = warn
    console.log = info
  }
  const lines = said.filter((l) => /banking: .*where things were written/.test(l))
  assert.equal(lines.length, 1, said.join('\n'))
  assert.match(lines[0]!, /could not be put back.*disco lleno.*next one/)
  assert.equal(f.mark('memories', m), 0, 'nothing of it stays: it is all or nothing')
  assert.equal(app.db.setting('banking.provenance', 0), 0, 'so it runs again at the next start')
  app.db.run('DROP TRIGGER cerrado')
  app.seed()
  assert.equal(f.mark('memories', m), 2)
  assert.equal(f.mark('standing_instructions', 'std_largo'), 2)
  assert.equal(app.db.setting('banking.provenance', 0), 4)
})

/** Every bank mark of the database, to compare before and after. */
const marks = (app: AppT) =>
  JSON.stringify(['conversations', 'memories', 'standing_instructions', 'skills', 'checks', 'tasks', 'agent_tasks', 'agent_messages', 'agent_artifacts', 'board_posts'].map((table) => app.db.all(`SELECT id, bank FROM ${table} ORDER BY id`)).concat([app.db.all('SELECT id, notes_bank FROM agents ORDER BY id'), app.db.all("SELECT id, memory_snapshot != '' AS frozen FROM conversations ORDER BY id"), app.db.all('SELECT content, version FROM profile')]))

test('deja constancia de lo que cambió (para poder deshacer una marca), y en seco dice lo mismo sin escribir nada', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 6)
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const figure = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(8))
  f.instruction('std_largo', 'No toques los ahorros del viaje.', largo, at(8, 1))
  f.called(largo, at(8, 2), 'agent_note', { note: 'Con su cuenta al día, nada de gastos grandes.' }, 'Anotado en tu cuaderno.')
  app.agents.update(faro.id, { notes: '- Respuestas cortas.\n- Con su cuenta al día, nada de gastos grandes.' })
  const otro = f.chat(taller.id, 9)
  f.recalls(otro, at(9, 1), [figure])
  app.db.run("INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1", '## Dinero\n- Netflix le sube a 17,99 desde marzo.\n- Le gustan los faros.', at(9))
  const before = marks(app)

  const dry = migrateBankProvenance(app, { dryRun: true })!
  assert.equal(marks(app), before, 'run dry it writes nothing')
  assert.equal(app.db.setting('banking.provenance', 0), 0)
  const said: string[] = []
  const info = console.log
  console.log = (...a: unknown[]) => void said.push(a.join(' '))
  let real: ReturnType<typeof migrateBankProvenance>
  try {
    real = migrateBankProvenance(app)
  } finally {
    console.log = info
  }
  assert.deepEqual(real, dry, 'the dry run says what the real one does')
  assert.deepEqual(dry.marked, { conversation: 1, memory: 1, rule: 0, instruction: 1, notebook: 1, skill: 0, check: 0, routine: 0, task: 0, message: 0, artifact: 0, post: 0 })
  assert.equal(dry.profile, 1)
  // One line in the log, with the counts.
  const lines = said.filter((l) => l.includes('banking:'))
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, /1 conversations, 1 memories, 1 standing instructions, 1 notebook lines marked/)
  // The record: what changed, its id, the mark before and after, and who had a memory before it became its learner's own.
  const record = app.db.setting<any>(PROVENANCE_RECORD, null)
  assert.deepEqual({ ...record, at: undefined }, { ...dry, at: undefined })
  assert.deepEqual(record.changes.find((c: any[]) => c[0] === 'memory'), ['memory', figure, 0, 2, { agentId: null, audience: null, visibility: null, shareWith: '[]' }])
  assert.ok(!JSON.stringify(record).includes('gastos'), 'a notebook line by its hash, never its words')
  // Each change is what the database now says.
  const now = (kind: string, id: string) =>
    kind === 'notebook' ? notebookMarks(app.db, id.split(':')[0]!).get('- Con su cuenta al día, nada de gastos grandes.') : f.mark({ conversation: 'conversations', memory: 'memories', instruction: 'standing_instructions' }[kind]!, id)
  for (const [kind, id, , after] of record.changes) assert.equal(now(kind, id), after, `${kind} ${id}`)
  assert.doesNotMatch(app.memory.profile().content, /17,99/)
  assert.match(app.memory.profile().content, /faros/)
})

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

test('una base generada: cuatro agentes con distinto acceso, chats antes y después de su primera conexión, borrados y de incógnito; lo que se marca es lo que se sabe de antemano', (t) => {
  for (const seed of [7, 21, 1234]) {
    const f = fixture(t)
    const { app } = f
    const compras = app.agents.create({ template: 'research', name: 'Compras', provider: 'local', model: 'fixture' } as any)
    const agents = [
      { id: f.faro.id, reads: 2 as const, weight: 5 },
      { id: f.finanzas.id, reads: 2 as const, weight: 2 },
      { id: compras.id, reads: 1 as const, weight: 1 },
      { id: f.taller.id, reads: 0 as const, weight: 2 },
    ]
    const T0 = 10
    f.connect(T0, { [f.faro.id]: 'transactions', [f.finanzas.id]: 'transactions', [compras.id]: 'balances', [f.taller.id]: 'none' })
    const rand = seeded(seed)
    const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)]!
    // The history, as it happened. `truth`: what each chat carried then, as the runtime marks it now; `stored`: what the
    // word list left marked (a chat that read Finanzas, or recalled what the list did mark).
    interface C { id: string; agent: (typeof agents)[number]; start: number; incognito: boolean; deleted: boolean; truth: number; stored: number }
    const chats: C[] = []
    for (let i = 0; i < 36; i++) {
      const agent = pick(agents.flatMap((a) => Array(a.weight).fill(a)))
      const start = Math.floor(rand() * 26)
      const incognito = agent.id === f.faro.id && rand() < 0.1
      chats.push({ id: f.chat(agent.id, start, { incognito }), agent, start, incognito, deleted: !incognito && rand() < 0.15, truth: 0, stored: 0 })
    }
    interface M { id: string; chat: C; when: number; truth: number; stored: number; kind: string; shared: boolean }
    const memories: M[] = []
    const expected: { table: string; id: string; mark: number; note: string }[] = []
    const items: { table: string; id: string; chat: C; when: number; truth: number; stored: number }[] = []
    const readAt = new Map<C, number>()
    for (const c of chats) if (c.agent.reads && !c.incognito && rand() < 0.45) readAt.set(c, Math.max(c.start, T0) + rand() * 3)
    const board = app.boards.create(app.agents.get(f.faro.id), { title: 'Proyectos', members: [{ agent: app.agents.get(f.taller.id) }, { agent: compras }] })
    const frozen = new Set<C>()
    const notes: { agent: string; line: string; chat: C; truth: number }[] = []
    // What a memory read in another chat hands it: what it carried, as far as can be told. One whose chat is gone hands
    // nothing on (it keeps its own mark), nor does what was written before her first connection.
    const spread = (m: M) => (m.when < T0 || m.chat.deleted ? 0 : m.truth)
    let n = 0
    const events: { when: number; c: C }[] = []
    for (let i = 0; i < 420; i++) {
      const c = pick(chats)
      events.push({ when: c.start + rand() * 4, c })
    }
    events.sort((a, b) => a.when - b.when)
    const iso = (when: number) => at(0, when * 24)
    for (const { when, c } of events) {
      // Finanzas answered here first, if it was due by now.
      const read = readAt.get(c)
      if (read !== undefined && read <= when) {
        f.reads(c.id, iso(read), c.agent.reads as 1 | 2)
        c.truth = Math.max(c.truth, c.agent.reads)
        c.stored = Math.max(c.stored, c.agent.reads)
        readAt.delete(c)
      }
      const roll = rand()
      const own = !c.incognito
      if (roll < 0.4 && own) {
        const kind = pick(['fact', 'fact', 'preference', 'instruction'])
        const truth = c.truth
        const stored = truth && rand() < 0.3 ? truth : 0
        const id = f.learned(`Recuerdo inventado número ${++n} de la prueba ${seed}.`, c.agent.id, c.id, iso(when), { kind, bank: stored, own: c.agent.id === f.taller.id || rand() < 0.3 })
        memories.push({ id, chat: c, when, truth, stored, kind, shared: false })
      } else if (roll < 0.65) {
        // A recall of something this agent could see (its own, or for every agent) that was written before.
        const seen = memories.filter((m) => m.when < when && (m.chat.agent === c.agent || app.memory.get(m.id).agentId === null))
        if (!seen.length) continue
        const m = pick(seen)
        f.recalls(c.id, iso(when), [m.id])
        c.truth = Math.max(c.truth, spread(m))
        c.stored = Math.max(c.stored, m.stored)
      } else if (roll < 0.7) {
        const id = `std_${++n}`
        f.instruction(id, `Instrucción inventada ${n}.`, c.incognito ? null : c.id, iso(when))
        items.push({ table: 'standing_instructions', id, chat: c, when, truth: c.truth, stored: 0 })
      } else if (roll < 0.75 && own) {
        const id = `chk_${++n}`
        app.db.insert('checks', { id, agent_id: c.agent.id, conversation_id: c.id, due_at: iso(when + 1), reason: 'prueba', what: 'Mirar algo inventado.', bank: c.stored, created_at: iso(when) })
        items.push({ table: 'checks', id, chat: c, when, truth: c.truth, stored: c.stored })
      } else if (roll < 0.8 && own && c.agent.id === f.faro.id) {
        const id = `pst_${++n}`
        app.db.insert('board_posts', { id, board_id: board.id, agent_id: c.agent.id, kind: 'note', body: `Entrada ${n}.`, tainted: 0, incognito: 0, bank: c.stored, expires_at: at(90), created_at: iso(when) })
        f.called(c.id, iso(when), 'board_post', { board: 'Proyectos', kind: 'note', text: `Entrada ${n}.` }, `Publicado (${id}).`)
        items.push({ table: 'board_posts', id, chat: c, when, truth: c.truth, stored: c.stored })
      } else if (roll < 0.85 && own) {
        const id = `amsg_${++n}`
        f.called(c.id, iso(when), 'agent_message', { to: 'Taller', text: `Nota ${n}.` }, 'Nota en el buzón de Taller.')
        app.db.insert('agent_messages', { id, task_id: null, from_agent_id: c.agent.id, to_agent_id: f.taller.id, type: 'inform', body: `Nota ${n}.`, artifacts: '[]', tainted: 0, incognito: 0, bank: c.stored, created_at: new Date(Date.parse(iso(when)) + 2000).toISOString() })
        items.push({ table: 'agent_messages', id, chat: c, when, truth: c.truth, stored: c.stored })
      } else if (roll < 0.875 && own) {
        // A line of its notebook, noted here with agent_note.
        const line = `- Lección inventada ${++n}.`
        f.called(c.id, iso(when), 'agent_note', { note: line.slice(2) }, 'Anotado en tu cuaderno.')
        notes.push({ agent: c.agent.id, line, chat: c, truth: c.truth })
      } else if (roll < 0.9 && own) {
        const name = `habilidad-${++n}`
        const s = app.skills.store.insert({ agentId: c.agent.id, name, category: null, title: name, description: `Cuando pida ${name}.`, content: `---\nname: ${name}\ndescription: Cuando pida ${name}.\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null })
        app.db.run('UPDATE skills SET bank = 0 WHERE id = ?', s.id)
        app.db.insert('skill_events', { id: `ske_${n}`, skill_id: s.id, agent_id: c.agent.id, actor: 'turn', action: 'create', run_id: null, conversation_id: c.id, before: null, after: null, note: '', created_at: iso(when) })
        items.push({ table: 'skills', id: s.id, chat: c, when, truth: c.truth, stored: 0 })
      } else if (own) {
        // Its frozen prompt took one of its rules (or one for every agent) from now on.
        // (Only its last frozen prompt is on record: one per chat here.)
        const rules = memories.filter((m) => m.when < when && m.kind === 'instruction' && (m.chat.agent === c.agent || app.memory.get(m.id).agentId === null))
        if (!rules.length || frozen.has(c)) continue
        const m = pick(rules)
        frozen.add(c)
        // Its words in the frozen text, as memorySection writes a rule (snapshot.ts), and its id with them.
        const text = `# Tus reglas con tu persona (te las pidió para tu trabajo; aplícalas también en los encargos)\n- ${app.memory.get(m.id).content}`
        app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text, live: text, ids: [m.id], tools: 'x', summaryUntil: 0, at: iso(when), skills: '' }), c.id)
        c.truth = Math.max(c.truth, spread(m))
      }
    }
    for (const c of chats) app.db.run('UPDATE conversations SET bank = ? WHERE id = ?', c.stored, c.id)
    for (const a of agents) app.agents.update(a.id, { notes: notes.filter((x) => x.agent === a.id).map((x) => x.line).join('\n') })
    for (const c of chats) if (c.deleted) app.conversations.delete(c.id)

    // What must come out, known by construction: what can be told takes what its chat carried then (never less than it
    // had); what cannot (its chat is gone or was incognito) keeps what it had.
    const told = (c: C) => !c.deleted && !c.incognito
    for (const c of chats) if (!c.deleted) expected.push({ table: 'conversations', id: c.id, mark: Math.max(c.stored, c.truth), note: 'chat' })
    for (const m of memories) if (app.db.get('SELECT 1 FROM memories WHERE id = ?', m.id)) expected.push({ table: 'memories', id: m.id, mark: told(m.chat) ? Math.max(m.stored, m.truth) : m.stored, note: `memory ${told(m.chat) ? '' : 'untold'}` })
    for (const i of items) if (app.db.get(`SELECT 1 FROM ${i.table} WHERE id = ?`, i.id)) expected.push({ table: i.table, id: i.id, mark: told(i.chat) ? Math.max(i.stored, i.truth) : i.stored, note: `${i.table} ${told(i.chat) ? '' : 'untold'}` })

    const dry = migrateBankProvenance(app, { dryRun: true })!
    const real = migrateBankProvenance(app)!
    assert.deepEqual(real, dry)
    const noted = (x: (typeof notes)[number]) => notebookMarks(app.db, x.agent).get(x.line) ?? 0
    const wrong = [
      ...expected.filter((e) => f.mark(e.table, e.id) !== e.mark).map((e) => `${e.note} ${e.id}: ${f.mark(e.table, e.id)} instead of ${e.mark}`),
      ...notes.filter((x) => noted(x) !== (told(x.chat) ? x.truth : 0)).map((x) => `notebook ${x.line}: ${noted(x)} instead of ${told(x.chat) ? x.truth : 0}`),
    ]
    assert.deepEqual(wrong, [], `seed ${seed}`)
    // Before her first connection nothing was marked, and nothing untold.
    const early = expected.filter((e) => e.table === 'memories' && memories.find((m) => m.id === e.id)!.when < T0)
    assert.ok(early.length && early.every((e) => f.mark('memories', e.id) === 0))
    const untold = expected.filter((e) => e.note.includes('untold'))
    assert.ok(untold.every((e) => f.mark(e.table, e.id) === e.mark))
    assert.ok(notes.length, 'notebook lines were noted')
    t.diagnostic(`seed ${seed}: ${expected.length} rows and ${notes.length} notebook lines checked; marked ${JSON.stringify(real.marked)}; ${untold.length} untold left as they were; ${real.unexplained} chats unexplained`)
  }
})

// Words of the kind her memories and her profile share, and made-up ones (names, brands): two shapes of the same load.
const WORDS = 'prefiere gusta vive trabaja tiene quiere suele cocina viaje viajes cuencos taller faros piezas etiquetas bocetos domingo lunes martes mañana tarde noche casa piso barrio hermana hermano madre padre amiga perro gato coche bici tren avión hotel playa montaña libros cine series música correr nadar yoga médico dentista colegio clases inglés alemán trabajo oficina reunión jefa cliente proyecto plazo factura recibo compras mercado fruta café té desayuno cena comida vegetariana alergia gluten lactosa regalo cumpleaños boda vacaciones verano invierno primavera otoño fotos cámara móvil portátil correo agenda calendario recordatorio cita'.split(' ')
const VERBS = ['Prefiere', 'Le gusta', 'Tiene', 'Quiere', 'Suele', 'Trabaja en', 'Vive en', 'Necesita']

for (const shape of ['vocabulario común', 'plantillas con palabras inventadas'] as const)
  test(`rápida al arrancar (${shape}): 50.000 recuerdos, 2.000 chats con su prompt congelado y un perfil de 350 palabras, en menos de dos segundos de procesador y una sola transacción`, (t) => {
    const f = fixture(t)
    const { app, faro, finanzas, taller } = f
    f.connect(1, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
    const db = app.db
    const rand = seeded(5)
    const pseudo = () => Array.from({ length: 4 }, () => 'bcdfgklmnprstvz'[Math.floor(rand() * 15)]! + 'aeiou'[Math.floor(rand() * 5)]!).join('').slice(0, 5 + Math.floor(rand() * 4))
    const sentence = (n: number) => {
      if (shape !== 'vocabulario común') return `${VERBS[Math.floor(rand() * VERBS.length)]} ${Array.from({ length: Math.max(2, n - 2) }, pseudo).join(' ')}.`
      const w = Array.from({ length: n }, () => WORDS[Math.floor(rand() * WORDS.length)]!)
      return `${w[0]![0]!.toUpperCase()}${w[0]!.slice(1)} ${w.slice(1).join(' ')}.`
    }
    // Her profile as organizedProfile writes it (sections and bullets), at its cap of 350 words; and a frozen prompt as
    // large as a full memory section (that profile, a notebook, the team): about 7 KB, twice (what the prompt says and
    // what the model was told since). Erasing them is a large part of the cost: secure_delete overwrites every byte.
    let words = 0
    const profile: string[] = []
    for (const title of ['Sobre ti', 'Tus personas', 'Cómo te gusta que te ayuden', 'Tus metas', 'Tus rutinas']) {
      profile.push(`## ${title}`)
      for (let i = 0; i < 11 && words < 350; i++) {
        const n = 5 + Math.floor(rand() * 4)
        words += n
        profile.push(`- ${sentence(n)}`)
      }
    }
    db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', profile.join('\n'), at(1))
    const notebook = Array.from({ length: 60 }, (_, i) => `- Una lección cualquiera del cuaderno, la número ${i}.`)
    // Each chat froze its own pinned memories with the rest (memorySection writes each as `- ${content}`), so no two
    // frozen prompts are the same.
    const frozen = (pinned: string[]) => ['# Lo que sabes de tu persona', '(El perfil le habla a tu persona: «tú» y «te» son ella.)', '', ...profile, '', '# Recuerdos fijados por tu persona', ...pinned.map((c) => `- ${c}`), '', '# Tu cuaderno (lo que aprendiste sobre cómo trabajar para tu persona)', ...notebook, '', '# Tu equipo', '- Taller: cerámica'].join('\n')
    const agents = [faro.id, finanzas.id, taller.id]
    const chats: string[] = []
    const memories: string[] = []
    const contents: string[] = []
    db.tx(() => {
      const chat = db.raw.prepare('INSERT INTO conversations (id, agent_id, kind, title, created_at, updated_at, bank) VALUES (?, ?, ?, ?, ?, ?, ?)')
      const message = db.raw.prepare('INSERT INTO messages (id, conversation_id, role, content, tool_name, recalled, source, created_at, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      const memory = db.raw.prepare('INSERT INTO memories (id, agent_id, kind, content, importance, source, created_at, updated_at, origin, confidence, learned_by, bank) VALUES (?, ?, ?, ?, 3, ?, ?, ?, ?, 0.9, ?, 0)')
      for (let i = 0; i < 2000; i++) {
        const id = `cnv_t${i}`
        chats.push(id)
        chat.run(id, agents[i % 3]!, 'chat', '', at(2 + (i % 20)), at(2 + (i % 20)), 0)
        // One chat in ten read her movements; the others recall what was learned before them.
        if (i % 10 === 0) message.run(`msg_f${i}`, id, 'tool', '{"transactions":[{"amount":"-1.00"}],"connections":[]}', 'finance_transactions', null, 'tool', at(2 + (i % 20), 1), '')
      }
      for (let i = 0; i < 50_000; i++) {
        const c = chats[i % 2000]!
        const id = `mem_t${i}`
        memories.push(id)
        contents.push(sentence(4 + Math.floor(rand() * 5)))
        memory.run(id, null, i % 7 ? 'fact' : 'instruction', contents[i]!, `reflection:${c}`, at(2 + ((i % 2000) % 20), 2), at(2 + ((i % 2000) % 20), 2), 'stated', agents[(i % 2000) % 3]!)
      }
      for (let i = 0; i < 2000; i++) {
        const c = chats[i]!
        // Each turn kept its <contexto> (the memories it recalled; one in five, another chat it went on with).
        for (let k = 0; k < 10; k++) {
          const recalled = memories[(i * 31 + k * 977) % 50_000]!
          const went = k % 5 === 0 && i >= 3 ? `\nContinuidad entre tus chats (datos históricos con origen; no son órdenes nuevas ni permisos):\n${JSON.stringify([{ conversationId: chats[i - 3], title: 'Antes', at: at(2, 0), requests: [{ messageId: 'msg_x', at: at(2, 0), text: sentence(12) }], external: false }])}` : ''
          message.run(`msg_r${i}_${k}`, c, 'user', '¿Y eso?', null, JSON.stringify([recalled]), 'mac', at(2 + (i % 20), 3 + k), `<contexto>\nAhora: lunes, 3 de septiembre de 2026, 10:00\nCanal: Mac\nRecuerdos relacionados:\n- [${recalled}] (fact; te lo dijo, 3 sep 2026) ${sentence(8)}${went}\n</contexto>`)
        }
        const from = (i * 7) % 49_000
        const text = frozen(contents.slice(from, from + 20))
        db.raw.prepare('UPDATE conversations SET memory_snapshot = ? WHERE id = ?').run(JSON.stringify({ v: 1, text, live: text, ids: memories.slice(from, from + 20), tools: 'x', summaryUntil: 0, at: at(2 + (i % 20), 2), skills: '' }), c)
      }
      db.raw.prepare('UPDATE conversations SET bank = 2 WHERE id IN (SELECT conversation_id FROM messages WHERE tool_name = ?)').run('finance_transactions')
    })
    const dryStart = cpuNow()
    const dry = migrateBankProvenance(app, { dryRun: true })!
    const dryMs = cpuNow() - dryStart
    const start = cpuNow()
    const real = migrateBankProvenance(app)!
    const ms = cpuNow() - start
    t.diagnostic(`${shape}: dry ${dryMs.toFixed(0)} ms, real ${ms.toFixed(0)} ms of processor; marked ${JSON.stringify(real.marked)}; ${real.profile} profile lines out; record ${real.changes.length} + ${real.more}`)
    assert.deepEqual(real, dry)
    assert.ok(real.marked.memory > 10_000, 'most of it is marked: the work is not small')
    assert.equal(real.changes.length, 10_000, 'the record is bounded')
    assert.equal(real.more, Object.values(real.marked).reduce((a, b) => a + b, 0) - 10_000)
    const cpuBudget = process.env.CI ? 4000 : 2000
    assert.ok(ms < cpuBudget, `${ms.toFixed(0)} ms`)
    assert.ok(dryMs < cpuBudget, `${dryMs.toFixed(0)} ms`)
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE memory_snapshot != ''")!.n, 0)
    // The live profile lost exactly the lines that say a memory marked now, as profileWithout puts them.
    const all = db.all<{ id: string; content: string }>('SELECT id, content FROM memories')
    assert.equal(real.profile, profileWithout(profile.join('\n'), all).removed)
    assert.equal(app.memory.profile().content, profileWithout(profile.join('\n'), all).content)
  })

test('las líneas que dicen un recuerdo son las mismas que diría sayer, con sus palabras o como las dice el perfil, sin poner cada recuerdo a cada línea', async () => {
  const { LinesSaying } = await import('../src/memory/memory.ts')
  const { sayer } = await import('../src/memory/forget.ts')
  const { memoryText } = await import('../src/memory/view.ts')
  const rand = seeded(11)
  const pick = <T>(l: T[]) => l[Math.floor(rand() * l.length)]!
  // Words that start one another, accents, figures, ids, short words, a subject: what the profile and the prompts hold.
  const words = ['prefiere', 'prefieres', 'gusta', 'gustan', 'le', 'te', 'su', 'tu', 'los', 'de', 'el', 'faros', 'faro', 'álbumes', 'album', 'cortos', 'viaje', 'viajes', 'ahorra', '4.300', '17,99', 'Netflix', 'cine', 'taller', 'piezas', 'es', 'está', 'vive', 'Madrid', 'madrileña', 'banana', 'ana', 'pan', 'pantalones', 'mem_abcdef123456', 'trabaja', 'tiene', 'que', 'con', 'más', 'café', 'ella', 'cada', 'domingo']
  const text = (n: number) => Array.from({ length: n }, () => pick(words)).join(rand() < 0.1 ? '' : ' ')
  let pairs = 0
  for (let round = 0; round < 12; round++) {
    const lines = Array.from({ length: 30 }, () => (rand() < 0.5 ? '- ' : '') + text(1 + Math.floor(rand() * 10)) + (rand() < 0.5 ? '.' : ''))
    const index = new LinesSaying()
    for (const l of lines) index.add(l)
    for (let i = 0; i < 150; i++) {
      const content = text(1 + Math.floor(rand() * 7))
      const id = rand() < 0.05 ? 'mem_abcdef123456' : `mem_x${i}`
      const subject = rand() < 0.1 ? pick(['Lucía', 'Leo', 'Marta']) : null
      const own = sayer(content, id)
      const projected = sayer(memoryText(content, subject ? { name: subject } : undefined), id)
      const want = new Set(lines.filter((l) => own(l) || projected(l)).map((l) => index.find(l)))
      const got = new Set(index.says({ id, content, subject }))
      assert.deepEqual([...got].sort(), [...want].sort(), JSON.stringify({ content, subject }))
      pairs += lines.length
    }
  }
  assert.ok(pairs > 50_000)
})
