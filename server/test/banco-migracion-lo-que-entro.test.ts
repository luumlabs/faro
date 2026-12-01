import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The corrective bank-mark migration (services/bank-context.ts migrateBankProvenance) runs once on her real database and
 * nothing ever unmarks. Her first bank connection is only what exists once a bank is connected; a chat carries her bank
 * data from the moment it took in something that carried it, whether it reached the chat on its own (a note in its
 * inbox, a board post, another chat it went on with, the profile and the notebook frozen into its prompt, a correction
 * told since) or it was read on purpose; what cannot be told keeps its mark and hands nothing on. Each case is laid out
 * by hand, in days from a fixed start, with what reached each chat written as the runtime writes it (the fences, the
 * board lines, the continuity block, a prompt frozen by freezeMemory). Every name, merchant and figure is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { BANK_NOT_YOURS, migrateBankProvenance, notebookMarks, PROVENANCE_RECORD } = await import('../src/services/bank-context.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { contextBlock } = await import('../src/agents/prompt.ts')
const { continuityBlock } = await import('../src/memory/continuity.ts')
const { freezeMemory } = await import('../src/memory/snapshot.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { at, bankHistory } = await import('./support/bank-history.ts')

type AppT = InstanceType<typeof App>

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-lo-que-entro-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const mk = (template: string, name: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, name, provider: 'local', model: 'fixture', ...extra } as any)
  const faro = mk('main', 'Faro', { role: 'main' })
  const finanzas = mk('finance', 'Finanzas')
  const taller = mk('research', 'Taller')
  return { app, faro, finanzas, taller, ...bankHistory(app) }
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

/** Finanzas set up with nothing connected: native Finanzas answers, empty, and writes the read in its audit. */
function unconnected(app: AppT) {
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async () => ({ status: 500, body: '' })))
  ;(app as any).banking = banking
  return banking
}
const run = (app: AppT, agentId: string, conversationId: string, name: string) =>
  financeTools.find((x) => x.name === name)!.run({}, { app, agent: app.agents.get(agentId), conversationId, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false } as any)

test('M1: su primera conexión es lo que solo existe con un banco conectado; una lectura vacía, la auditoría, una revisión sin movimientos o el Actual de antes no la fechan', async (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  // She chose who reads in Finanzas on day 2, before connecting any bank; Faro read on day 3 and got nothing.
  unconnected(app).setAccess(faro.id, 'transactions')
  const largo = f.chat(faro.id, 0)
  f.said(largo, at(1), { role: 'tool', content: '2026-08-30 | Cuenta | Streaming Ficticio | -17,99', toolCallId: 'x0', toolName: 'finance_transactions', source: 'tool' })
  const empty = await run(app, faro.id, largo, 'finance_accounts')
  assert.equal(empty.bank, 1, 'control: the runtime marks the chat for it')
  assert.match(JSON.stringify(app.db.setting('banking.audit', [])), /read:balances/, 'control: and the audit says it read')
  f.said(largo, at(3), { role: 'tool', content: empty.content, toolCallId: 'x1', toolName: 'finance_accounts', source: 'tool' })
  app.db.setSetting('banking.audit', [{ at: at(2), agentId: faro.id, action: 'permission:transactions' }, { at: at(3), agentId: faro.id, action: 'read:balances' }])
  const revision = f.chat(finanzas.id, 3, { kind: 'task' })
  app.db.insert('banking_reviews', { id: 'rev_vacia', snapshot: 'vacia', agent_id: finanzas.id, conversation_id: revision, state: 'done', total: 0, created_at: at(3, 6), updated_at: at(3, 6) })
  // Day 4, still no bank: what the long chat learned and was told, and a chat of Taller that recalled it.
  const day4 = f.learned('Prefiere las piezas pequeñas.', faro.id, largo, at(4))
  f.instruction('std_dia4', 'Los títulos, sin emojis.', largo, at(4, 1))
  const tallerChat = f.chat(taller.id, 4)
  f.recalls(tallerChat, at(4, 12), [day4])
  const tallerOwn = f.learned('Los títulos llevan una pregunta.', taller.id, tallerChat, at(4, 13), { own: true, kind: 'instruction' })
  // Day 5 she connects her bank; day 7 the long chat reads her movements.
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  f.reads(largo, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id IN (?, ?)', largo, revision)
  const day8 = f.learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo, at(8))

  const r = migrateBankProvenance(app)!

  assert.equal(r.since, at(7), 'the first read that brought her bank data: not the grant, the audit or an empty answer')
  assert.equal(f.mark('memories', day4), 0, 'learned before any bank was connected')
  assert.equal(f.mark('standing_instructions', 'std_dia4'), 0)
  assert.equal(f.mark('conversations', tallerChat), 0, 'what it recalled could not carry her bank data')
  assert.equal(f.mark('memories', tallerOwn), 0, 'and Taller keeps its own rule')
  assert.equal(f.mark('memories', day8), 2, 'control: learned after the long chat read her movements')
})

test('M1b: sin ningún banco conectado nunca, aunque Finanzas responda, su auditoría lo apunte y el chat quede marcado, no marca nada', async (t) => {
  const f = fixture(t)
  const { app, faro, taller } = f
  const banking = unconnected(app)
  banking.setAccess(faro.id, 'transactions')
  banking.setAccess(taller.id, 'none')
  const largo = f.chat(faro.id, 0)
  const empty = await run(app, faro.id, largo, 'finance_transactions')
  assert.equal(empty.bank, 2, 'control: the runtime marks the chat for it')
  f.said(largo, at(3), { role: 'tool', content: empty.content, toolCallId: 'x1', toolName: 'finance_transactions', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const m = f.learned('Prefiere las piezas pequeñas.', faro.id, largo, at(4))
  const tallerChat = f.chat(taller.id, 4)
  f.recalls(tallerChat, at(4, 12), [m])
  const tallerOwn = f.learned('Los títulos llevan una pregunta.', taller.id, tallerChat, at(4, 13), { own: true, kind: 'instruction' })

  const dry = migrateBankProvenance(app, { dryRun: true })!
  const r = migrateBankProvenance(app)!

  assert.deepEqual(r, dry)
  assert.equal(r.since, null, 'no bank was ever connected')
  assert.deepEqual(r.changes, [])
  assert.equal(f.mark('memories', m), 0)
  assert.equal(f.mark('conversations', tallerChat), 0)
  assert.equal(f.mark('memories', tallerOwn), 0)
  assert.equal(app.db.setting('banking.provenance', 0), 4, 'and it does not run again')
  // A Finanzas review that had movements is a trace of a connection, even when the connection is gone.
  const g = fixture(t)
  const revision = g.chat(g.finanzas.id, 2, { kind: 'task' })
  g.app.db.insert('banking_reviews', { id: 'rev_1', snapshot: 'huella', agent_id: g.finanzas.id, conversation_id: revision, state: 'done', total: 12, created_at: at(2, 6), updated_at: at(2, 6) })
  assert.equal(migrateBankProvenance(g.app, { dryRun: true })!.since, at(2, 6))
})

test('M2: un recuerdo reescrito en el sitio no pasa su versión nueva a quien leyó la vieja; reescrito con historia es otro recuerdo', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const a = f.chat(faro.id, 5)
  const m = f.learned('Le gusta el cine de autor.', faro.id, a, at(6))
  // B recalled its old words on day 6.5; C found them with memory_search.
  const b = f.chat(faro.id, 6)
  f.recalls(b, at(6, 12), [m])
  const inB = f.learned('Prefiere ir al cine los martes.', faro.id, b, at(6, 14))
  f.instruction('std_b', 'Las entradas de cine, sin preguntarle.', b, at(6, 15), 'no_ask')
  const c = f.chat(faro.id, 6)
  f.said(c, at(6, 12), { role: 'tool', content: `[${m}] (fact, importancia 4, 7 sep 2026) Le gusta el cine de autor.`, toolCallId: 'ms1', toolName: 'memory_search', source: 'tool' })
  const inC = f.learned('Prefiere las salas pequeñas.', faro.id, c, at(6, 14))
  f.reads(a, at(7))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', a)
  // Day 8, in the chat that read her movements, it is corrected in place: its words and its source are now that chat's.
  f.called(a, at(8), 'memory_update', { id: m, content: 'Le gusta el cine de autor, sin pagar más de 17,99 al mes.', supersede: false }, 'Corregido.')
  app.db.run("UPDATE memories SET content = 'Le gusta el cine de autor, sin pagar más de 17,99 al mes.', source = ? WHERE id = ?", a, m)
  // D recalled the new words on day 8.5.
  const d = f.chat(faro.id, 8)
  f.recalls(d, at(8, 12), [m])
  // The usual rewrite (with history) writes another memory where it is said; the old one keeps its words.
  const e = f.chat(faro.id, 5)
  const old = f.learned('Le gustan las series cortas.', faro.id, e, at(6))
  const g = f.chat(faro.id, 7)
  f.recalls(g, at(7, 12), [old])
  f.called(a, at(8, 2), 'memory_update', { id: old, content: 'Le gustan las series cortas, sin pagar más.' }, 'Actualizado.')
  const newer = f.learned('Le gustan las series cortas, sin pagar más.', faro.id, a, at(8, 2))
  app.db.run('UPDATE memories SET superseded_by = ?, valid_to = ? WHERE id = ?', newer, at(8, 2), old)
  // Corrected in place in the long chat, and again in a chat that is gone: its words now cannot be told.
  const q = f.learned('Le gusta el teatro.', faro.id, e, at(6))
  f.called(a, at(8, 4), 'memory_update', { id: q, content: 'Le gusta el teatro, sin pasar de 17,99.', supersede: false }, 'Corregido.')
  const z = f.chat(faro.id, 8)
  f.called(z, at(9), 'memory_update', { id: q, content: 'Le gusta el teatro los viernes.', supersede: false }, 'Corregido.')
  app.db.run("UPDATE memories SET content = 'Le gusta el teatro los viernes.', source = ? WHERE id = ?", z, q)
  app.conversations.delete(z)
  const h = f.chat(faro.id, 9)
  f.recalls(h, at(9, 12), [q])

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', m), 2, 'control: corrected where her movements were read')
  assert.equal(f.mark('conversations', b), 0, 'B recalled the old words, written where nothing was read')
  assert.equal(f.mark('memories', inB), 0)
  assert.equal(f.mark('standing_instructions', 'std_b'), 0)
  assert.equal(f.mark('conversations', c), 0, 'C listed them before the correction (M2b)')
  assert.equal(f.mark('memories', inC), 0)
  assert.equal(f.mark('conversations', d), 2, 'D recalled the corrected words')
  assert.equal(f.mark('memories', old), 0, 'superseded, its words are still the old ones')
  assert.equal(f.mark('conversations', g), 0)
  assert.equal(f.mark('memories', newer), 2, 'the new memory was written where her movements were read')
  assert.equal(f.mark('memories', q), 0, 'its words now were written where nothing can be told: as it was')
  assert.equal(f.mark('conversations', h), 0, 'and it hands nothing on')
})

test('M3: una nota de Finanzas que llegó a un chat lo marca desde que llegó, no desde que empezó; una cuyo chat ya no está conserva su marca y no se la pasa a nadie', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const fin = f.chat(finanzas.id, 5)
  f.reads(fin, at(5, 6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', fin)
  const x = f.chat(faro.id, 6)
  const p = f.learned('Le gusta el cine de autor.', faro.id, x, at(7))
  f.instruction('std_x', 'Los correos del colegio, enséñaselos antes.', x, at(7, 1), 'show_first')
  const saldo = f.note(finanzas.id, faro.id, fin, at(7, 20), 'Tu saldo es 4.321,09 €.', 2)
  f.turn(x, at(8), context({ inbox: [app.dispatch.fenced(saldo)] }))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', x)
  const after = f.learned('Quiere revisar sus gastos el lunes.', faro.id, x, at(9))
  // The same from a Finanzas chat that is gone: the note keeps its mark, and what took it in marks nothing it wrote.
  const gone = f.chat(finanzas.id, 5)
  const lost = f.note(finanzas.id, faro.id, gone, at(7, 20), 'Te queda 1.850 hasta el día 1.', 2)
  app.conversations.delete(gone)
  const y = f.chat(faro.id, 6)
  f.turn(y, at(8), context({ inbox: [app.dispatch.fenced(lost)] }))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', y)
  const inY = f.learned('Le gustan los documentales.', faro.id, y, at(9))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', p), 0, 'written on day 7, before the note reached the chat on day 8')
  assert.equal(f.mark('standing_instructions', 'std_x'), 0)
  assert.equal(f.mark('memories', after), 2, 'learned after it')
  assert.equal(f.mark('agent_messages', lost.id), 2, 'kept as it was')
  assert.equal(f.mark('conversations', y), 2, 'the chat keeps its mark')
  assert.equal(f.mark('memories', inY), 0, 'but nothing on record says where that note came from')
  assert.equal(r.unexplained, 1, 'and it is counted')
})

test('M4: lo que entró solo en otro chat lo marca desde entonces: una nota en el buzón, otro chat con el que siguió; una línea de tablero no nombra su entrada y queda como desconocida', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  // A note to Taller written in the long chat after it read her movements (the word list left it unmarked).
  const nota = f.note(faro.id, taller.id, largo, at(7), 'Netflix le sube a 17,99 desde marzo: toma nota de eso.')
  const k = f.chat(taller.id, 8)
  const before = f.learned('Le gustan las etiquetas con faros.', taller.id, k, at(8), { own: true })
  f.turn(k, at(8, 12), context({ inbox: [app.dispatch.fenced(nota)] }))
  const learnt = f.learned('Las notas sobre subidas de Netflix funcionan.', taller.id, k, at(9))
  // The same note handed over without its words (as the first round handed what its reader could not receive).
  const k3 = f.chat(taller.id, 8)
  f.turn(k3, at(8, 12), context({ inbox: [app.dispatch.fenced({ ...nota, body: `(${BANK_NOT_YOURS})` })] }))
  // A post on a board they share, written in the long chat; Taller's next turn, in another chat, took it in.
  const board = app.boards.create(app.agents.get(faro.id), { title: 'Cerámica', members: [{ agent: app.agents.get(taller.id) }] })
  const post = app.boards.post(app.agents.get(faro.id), board.id, { kind: 'note', text: 'Con 4.300 ahorrados, nada de equipo caro.', tainted: false })
  app.db.run('UPDATE board_posts SET created_at = ? WHERE id = ?', at(7, 1), post.id)
  f.called(largo, at(7, 1), 'board_post', { board: 'Cerámica', kind: 'note', text: post.body }, `Publicado (${post.id}).`)
  const k2 = f.chat(taller.id, 8)
  f.turn(k2, at(8, 6), context({ boards: app.boards.unread(taller.id).lines }))
  const learnt2 = f.learned('El equipo barato también sirve.', taller.id, k2, at(9))
  // Another chat of Faro went on from the long chat; one that went on from a clean chat stays clean.
  const limpio = f.chat(faro.id, 5)
  f.said(limpio, at(5, 6), { content: 'Ayúdame con el guion.' })
  const sigue = f.chat(faro.id, 8)
  const block = (id: string) => continuityBlock([{ conversationId: id, title: 'Antes', at: at(7), requests: [{ messageId: 'msg_x', at: at(7), text: 'Lo de antes.' }], external: false }])
  f.turn(sigue, at(8, 3), context({ continuity: block(largo) }))
  const learnt3 = f.learned('Quiere seguir con lo del viaje.', faro.id, sigue, at(9))
  const otro = f.chat(faro.id, 8)
  f.turn(otro, at(8, 3), context({ continuity: block(limpio) }))

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('agent_messages', nota.id), 2, 'the note was written where her movements were read')
  assert.equal(f.mark('conversations', k), 2, 'the chat of Taller that took it in carries them')
  assert.equal(f.mark('memories', before), 0, 'what it learned before the note arrived')
  assert.equal(f.mark('memories', learnt), 2, 'and after')
  assert.equal(app.memory.get(learnt).agentId, taller.id, 'Taller keeps what it learned there, for itself')
  assert.equal(f.mark('conversations', k3), 0, 'handed over without its words, nothing of it came in')
  assert.equal(f.mark('board_posts', post.id), 2)
  assert.equal(f.mark('conversations', k2), 0, 'a board line names no post: what it carried cannot be told')
  assert.equal(f.mark('memories', learnt2), 0)
  assert.ok(r.unknownAt.some(([kind, chat]) => kind === 'board' && chat === k2), 'and the record lists it')
  assert.equal(f.mark('conversations', sigue), 2, 'went on from the long chat after it read her movements')
  assert.equal(f.mark('memories', learnt3), 2)
  assert.equal(f.mark('conversations', otro), 0, 'went on from a chat that read nothing of the bank')
  assert.ok(r.raised.note >= 1 && r.raised.chat >= 1, JSON.stringify(r.raised))
  assert.equal(r.unknown.board, 1)
})

test('lo leído a propósito también: otro chat (conversation_recall), un tablero (board_read), una habilidad (skill_view), un artefacto (agent_artifact_read)', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  // What the long chat wrote after it read her movements: a skill, a post, and a task for Taller whose artifact came back.
  const skill = app.skills.store.insert({ agentId: faro.id, name: 'repasar-gastos', category: null, title: 'Repasar gastos', description: 'Cuando pida repasar los gastos.', content: '---\nname: repasar-gastos\ndescription: Cuando pida repasar los gastos.\n---\n# Repasar', origin: 'turn', sensitiveCategory: null })
  app.db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', at(6, 6), skill.id)
  app.db.insert('skill_events', { id: 'ske_1', skill_id: skill.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: largo, before: null, after: null, note: '', created_at: at(6, 6) })
  const board = app.boards.create(app.agents.get(faro.id), { title: 'Cerámica', members: [{ agent: app.agents.get(taller.id) }] })
  const post = app.boards.post(app.agents.get(faro.id), board.id, { kind: 'note', text: 'Con 4.300 ahorrados, nada de equipo caro.', tainted: false })
  f.called(largo, at(6, 6), 'board_post', { board: 'Cerámica', kind: 'note', text: post.body }, `Publicado (${post.id}).`)
  const hilo = f.chat(taller.id, 6, { kind: 'task' })
  app.db.insert('agent_threads', { id: 'thr_1', requester_agent_id: faro.id, worker_agent_id: taller.id, conversation_id: hilo, paused: 0, created_at: at(6), updated_at: at(6) })
  app.db.insert('agent_tasks', { id: 'atk_1', thread_id: 'thr_1', root_id: 'atk_1', requester_agent_id: faro.id, worker_agent_id: taller.id, origin_conversation_id: largo, title: 'Boceto', instructions: 'Un boceto.', state: 'completed', on_done: 'inbox', budget_usd: 1, dedupe_key: 'atk_1', bank: 0, created_at: at(6, 7), updated_at: at(6, 9), finished_at: at(6, 9) })
  app.db.insert('agent_artifacts', { id: 'art_1', task_id: 'atk_1', agent_id: taller.id, name: 'Boceto', mime: 'text/markdown', content: 'Boceto.', tainted: 0, bank: 0, created_at: at(6, 8) })
  // Four other chats read one of them on purpose on day 7; each learned something before and after.
  const reader = (agentId: string) => {
    const id = f.chat(agentId, 6)
    return { id, before: f.learned(`Antes en ${id}.`, agentId, id, at(6, 12), { own: true }), after: () => f.learned(`Después en ${id}.`, agentId, id, at(8), { own: true }) }
  }
  const recall = reader(faro.id)
  f.said(recall.id, at(7), { role: 'tool', content: JSON.stringify({ conversationId: largo, sources: [], nextThroughSeq: 0 }), toolCallId: 'cr1', toolName: 'conversation_recall', source: 'tool' })
  const tablero = reader(taller.id)
  f.said(tablero.id, at(7), { role: 'tool', content: `«Cerámica» — \n#${post.seq} Faro (note): ${post.body}`, toolCallId: 'br1', toolName: 'board_read', source: 'tool' })
  const habilidad = reader(faro.id)
  f.called(habilidad.id, at(7), 'skill_view', { name: 'repasar-gastos' }, '# Repasar')
  const artefacto = reader(faro.id)
  f.called(artefacto.id, at(7), 'agent_artifact_read', { id: 'art_1' }, '«Guion» (text/markdown): Guion.')
  const afters = [recall, tablero, habilidad, artefacto].map((x) => x.after())

  migrateBankProvenance(app)

  for (const [x, after] of [recall, tablero, habilidad, artefacto].map((x, i) => [x, afters[i]!] as const)) {
    assert.equal(f.mark('conversations', x.id), 2, x.id)
    assert.equal(f.mark('memories', x.before), 0, `${x.id}: before it read`)
    assert.equal(f.mark('memories', after), 2, `${x.id}: after it read`)
  }
  assert.equal(f.mark('skills', skill.id), 2)
  assert.equal(f.mark('agent_artifacts', 'art_1'), 2, 'written in a thread that took the long chat\'s request')
})

test('M5, M6: lo congelado en su prompt la lleva desde entonces: una línea del perfil, una del cuaderno, una corrección contada después, una habilidad de su índice', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  // A chat of Faro froze its prompt on day 6, before any of what follows existed; it was told the profile line later.
  const corregido = f.chat(faro.id, 6)
  freeze(app, corregido, at(6))
  // A skill written in the long chat, listed with its description in another chat's frozen index.
  const skill = app.skills.store.insert({ agentId: faro.id, name: 'presupuesto-viaje', category: null, title: 'Presupuesto', description: 'Cuando pida el presupuesto del viaje de 4.300.', content: '---\nname: presupuesto-viaje\ndescription: Cuando pida el presupuesto del viaje de 4.300.\n---\n# Presupuesto', origin: 'turn', sensitiveCategory: null })
  app.db.run('UPDATE skills SET bank = 0, created_at = ? WHERE id = ?', at(6, 6), skill.id)
  app.db.insert('skill_events', { id: 'ske_1', skill_id: skill.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: largo, before: null, after: null, note: '', created_at: at(6, 6) })
  const indice = f.chat(faro.id, 9)
  assert.match(freeze(app, indice, at(9)).skills ?? '', /presupuesto-viaje: Cuando pida el presupuesto/, 'control: its description is in the frozen index')
  // A line of Faro's notebook noted in the long chat, frozen in another chat's prompt.
  f.called(largo, at(7, 2), 'agent_note', { note: 'Con 4.300 en la cuenta, nada de gastos grandes.' }, 'Anotado en tu cuaderno.')
  app.agents.update(faro.id, { notes: '- Respuestas cortas.\n- Con 4.300 en la cuenta, nada de gastos grandes.' })
  const cuaderno = f.chat(faro.id, 9)
  assert.match(freeze(app, cuaderno, at(9)).text, /Con 4\.300 en la cuenta/, 'control: the line is in its frozen notebook')
  // A fact learned in the long chat, in the profile every agent reads; Taller froze it on day 9.
  const fact = f.learned('Ahorra 4.300 para el viaje de primavera.', faro.id, largo, at(7))
  app.db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = 1', '## Metas\n- Ahorras 4.300 para el viaje de primavera.\n- Te gustan los faros.', at(8))
  const perfil = f.chat(taller.id, 9)
  assert.match(freeze(app, perfil, at(9)).text, /Ahorras 4\.300/, 'control: the line is in its frozen profile')
  f.turn(corregido, at(8), context({ corrections: ['Ahora: Ahorras 4.300 para el viaje de primavera.'] }))
  const learnt = (id: string, agentId: string, day: number) => f.learned(`Aprendido en ${id} el día ${day}.`, agentId, id, at(day), { own: true })
  const early = learnt(corregido, faro.id, 7)
  const late = { indice: learnt(indice, faro.id, 10), cuaderno: learnt(cuaderno, faro.id, 10), perfil: learnt(perfil, taller.id, 10), corregido: learnt(corregido, faro.id, 9) }

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('memories', fact), 2)
  assert.equal(r.profile, 1, 'the live profile loses its line')
  assert.equal(notebookMarks(app.db, faro.id).get('- Con 4.300 en la cuenta, nada de gastos grandes.'), 2)
  assert.equal(f.mark('skills', skill.id), 2)
  for (const [where, id] of Object.entries({ indice, cuaderno, perfil, corregido })) assert.equal(f.mark('conversations', id), 2, where)
  for (const [where, id] of Object.entries(late)) assert.equal(f.mark('memories', id), 2, `${where}: learned after`)
  assert.equal(f.mark('memories', early), 0, 'learned before the correction told it')
  assert.ok(r.raised.frozen >= 4, JSON.stringify(r.raised))
})

test('M7: un recuerdo de un chat borrado conserva su marca y no se la pasa al chat vivo que lo recordó', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const borrado = f.chat(faro.id, 6)
  const orphan = f.learned('Paga 9,99 € al mes por la nube.', faro.id, borrado, at(6, 2), { bank: 2 })
  app.conversations.delete(borrado)
  const vivo = f.chat(faro.id, 7)
  f.recalls(vivo, at(7, 1), [orphan])
  const after = f.learned('Le gustan los documentales de faros.', faro.id, vivo, at(7, 2))
  f.instruction('std_vivo', 'Los documentales, sin preguntarle.', vivo, at(7, 3), 'no_ask')

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', orphan), 2, 'its own mark stays')
  assert.equal(f.mark('conversations', vivo), 0, 'where it was learned cannot be told: it hands nothing on')
  assert.equal(f.mark('memories', after), 0)
  assert.equal(f.mark('standing_instructions', 'std_vivo'), 0)
})

test('M8: un encargo que no llevaba nada no fecha el hilo desde su petición, aunque su resultado sí llevara', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const origen = f.chat(faro.id, 5)
  const hilo = f.chat(finanzas.id, 6, { kind: 'task' })
  app.db.insert('agent_threads', { id: 'thr_f', requester_agent_id: faro.id, worker_agent_id: finanzas.id, conversation_id: hilo, paused: 0, created_at: at(6), updated_at: at(6) })
  app.db.insert('agent_tasks', { id: 'atk_f', thread_id: 'thr_f', root_id: 'atk_f', requester_agent_id: faro.id, worker_agent_id: finanzas.id, origin_conversation_id: origen, title: 'Resumen', instructions: '¿Cómo voy de gastos?', state: 'completed', on_done: 'resume', budget_usd: 1, dedupe_key: 'atk_f', bank: 2, created_at: at(6), updated_at: at(7), finished_at: at(7), delivered_at: at(7) })
  const before = f.learned('Prefiere los informes en una sola página.', finanzas.id, hilo, at(6, 2), { own: true })
  f.reads(hilo, at(6, 12))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', hilo)
  const after = f.learned('Revisa los cargos los domingos.', finanzas.id, hilo, at(6, 14), { own: true })
  const enOrigen = f.learned('Le gusta repasar en papel.', faro.id, origen, at(6, 6))
  const trasResultado = f.learned('Quiere ahorrar más en verano.', faro.id, origen, at(7, 6))

  migrateBankProvenance(app)

  assert.equal(f.mark('memories', before), 0, 'learned before the thread read her movements; the request carried nothing')
  assert.equal(f.mark('memories', after), 2)
  assert.equal(f.mark('memories', enOrigen), 0, 'the chat that asked carried nothing before the result came back')
  assert.equal(f.mark('memories', trasResultado), 2, 'and the result that came back on day 7 carried her movements')
})

test('una marca que nada explica se queda, se cuenta y no marca lo escrito en ese chat', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  f.reads(f.chat(faro.id, 5), at(5, 6))
  // Marked by the old per-agent migration for an answer of the old Actual route (text): not her bank data in Finanzas.
  const viejo = f.chat(faro.id, 6)
  f.said(viejo, at(6, 2), { role: 'tool', content: '- Cuenta corriente: 1.234,00', toolCallId: 'a1', toolName: 'finance_accounts', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', viejo)
  const m = f.learned('Le gustan los mapas antiguos.', faro.id, viejo, at(7))
  f.instruction('std_viejo', 'Los mapas, sin preguntarle.', viejo, at(7, 1), 'no_ask')

  const r = migrateBankProvenance(app)!

  assert.equal(f.mark('conversations', viejo), 2, 'never unmarked')
  assert.equal(f.mark('memories', m), 0)
  assert.equal(f.mark('standing_instructions', 'std_viejo'), 0)
  assert.equal(r.unexplained, 1)
})

test('el registro guarda lo poco aunque lo mucho llene su tope: sus instrucciones y las líneas del cuaderno se pueden deshacer', (t) => {
  const f = fixture(t)
  const { app, faro } = f
  f.connect(1, { [faro.id]: 'transactions' })
  const largo = f.chat(faro.id, 2)
  f.reads(largo, at(2, 1))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  app.db.tx(() => {
    const memory = app.db.raw.prepare("INSERT INTO memories (id, agent_id, kind, content, importance, source, created_at, updated_at, origin, confidence, learned_by, bank) VALUES (?, NULL, 'fact', ?, 3, ?, ?, ?, 'stated', 0.9, ?, 0)")
    for (let i = 0; i < 10_050; i++) memory.run(`mem_r${i}`, `Recuerdo ${i}.`, `reflection:${largo}`, at(3), at(3), faro.id)
  })
  f.instruction('std_suya', 'Los correos a su casero, enséñaselos antes.', largo, at(4), 'show_first')
  f.called(largo, at(4, 1), 'agent_note', { note: 'Con su cuenta al día, nada de gastos grandes.' }, 'Anotado.')
  app.agents.update(faro.id, { notes: '- Con su cuenta al día, nada de gastos grandes.' })

  const r = migrateBankProvenance(app)!

  assert.equal(r.marked.memory, 10_050)
  assert.equal(r.changes.length, 10_000, 'the record is bounded')
  assert.equal(r.more, 10_050 + 1 + 1 - 10_000, 'the rest is counted')
  const record = app.db.setting<any>(PROVENANCE_RECORD, null)
  assert.deepEqual(record.changes.filter((c: any[]) => c[0] !== 'memory').map((c: any[]) => c[0]).sort(), ['instruction', 'notebook'], 'the few are all there')
  assert.ok(record.changes.some((c: any[]) => c[0] === 'instruction' && c[1] === 'std_suya' && c[3] === 2))
})

test('una base que ya corrió la versión de la primera ronda corre esta; la que corrió esta no la repite', (t) => {
  const f = fixture(t)
  const { app, faro, finanzas, taller } = f
  f.connect(5, { [faro.id]: 'transactions', [finanzas.id]: 'transactions', [taller.id]: 'none' })
  const largo = f.chat(faro.id, 5)
  f.reads(largo, at(6))
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo)
  const otro = f.chat(faro.id, 8)
  const rule = f.learned('No reservar nada que pase de los 4.300 del viaje.', faro.id, largo, at(7), { kind: 'instruction' })
  // Frozen with the rule: its words in the prompt (as memorySection writes a rule) and its id with them.
  const text = '# Tus reglas con tu persona (te las pidió para tu trabajo; aplícalas también en los encargos)\n- No reservar nada que pase de los 4.300 del viaje.'
  app.db.run("UPDATE conversations SET memory_snapshot = ? WHERE id = ?", JSON.stringify({ v: 1, text, live: text, ids: [rule], tools: 'x', summaryUntil: 0, at: at(9), skills: '' }), otro)
  app.db.setSetting('banking.provenance', 1)

  const r = migrateBankProvenance(app)

  assert.ok(r, 'version 1 ran here: this one runs')
  assert.equal(f.mark('conversations', otro), 2, 'what the first version did not follow')
  assert.equal(app.db.setting('banking.provenance', 0), 4)
  assert.equal(migrateBankProvenance(app), undefined, 'once')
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
/** A made-up word of nine letters for `n`: two memories never share one, nor does one start another. */
const word = (n: number) => `z${String(n % 10_000).padStart(4, '0').split('').map((d) => ['ka', 'lo', 'mi', 'nu', 'pe', 'ra', 'si', 'tu', 'vo', 'xe'][Number(d)]).join('')}`

test('una base generada con lo que entra solo: notas, entradas de tablero, continuidad, perfil y cuaderno congelados, reescrituras en el sitio, lecturas vacías antes de su conexión y del Actual de antes; lo que se marca es lo que se sabe de antemano', (t) => {
  for (const seed of [3, 17, 404]) {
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
    const iso = (when: number) => at(0, when * 24)
    // `truth`: what each chat carried then, by construction; `stored`: what the word-list era left marked (a chat that
    // read Finanzas, even empty or by the old Actual route, or took in what was marked then).
    interface C { id: string; agent: (typeof agents)[number]; start: number; incognito: boolean; deleted: boolean; truth: number; stored: number }
    const chats: C[] = []
    for (let i = 0; i < 40; i++) {
      const agent = pick(agents.flatMap((a) => Array(a.weight).fill(a)))
      const start = Math.floor(rand() * 26)
      const incognito = agent.id === f.faro.id && rand() < 0.1
      chats.push({ id: f.chat(agent.id, start, { incognito }), agent, start, incognito, deleted: !incognito && rand() < 0.12, truth: 0, stored: 0 })
    }
    const told = (c: C) => !c.deleted && !c.incognito
    // A memory and what it carries as read at a moment: one rewritten in place later is, until then, words that are gone.
    interface M { id: string; n: number; chat: C; when: number; truth: number; stored: number; shared: boolean; rewrites: { chat: C; when: number; truth: number }[]; rewriteAt?: number }
    const memories: M[] = []
    const levelAt = (m: M, when: number) => {
      if (m.rewriteAt === undefined) return m.when < T0 || !told(m.chat) ? 0 : m.truth
      return Math.max(0, ...m.rewrites.filter((r) => r.when <= when && told(r.chat)).map((r) => r.truth))
    }
    const items: { table: string; id: string; chat: C; truth: number; stored: number }[] = []
    const notesSent: { message: ReturnType<typeof f.note>; chat: C; truth: number; stored: number; to: string }[] = []
    const postsSent: { line: string; chat: C; truth: number; stored: number; id: string }[] = []
    const noted: { agent: string; line: string; chat: C; truth: number }[] = []
    const board = app.boards.create(app.agents.get(f.faro.id), { title: 'Proyectos', members: agents.filter((a) => a.id !== f.faro.id).map((a) => ({ agent: app.agents.get(a.id) })) })
    const readAt = new Map<C, number>()
    for (const c of chats) if (c.agent.reads && !c.incognito && rand() < 0.4) readAt.set(c, Math.max(c.start, T0) + rand() * 3)
    // Before her first connection, a chat may have read Finanzas with nothing in it, or the old Actual route in text.
    for (const c of chats) {
      if (c.start >= T0 || rand() > 0.25) continue
      const when = c.start + rand() * Math.min(2, T0 - c.start)
      if (rand() < 0.5) f.said(c.id, iso(when), { role: 'tool', content: '{"accounts":[],"connections":[]}', toolCallId: `v${c.id}`, toolName: 'finance_accounts', source: 'tool' })
      else f.said(c.id, iso(when), { role: 'tool', content: '- Cuenta corriente: 1.234,00', toolCallId: `v${c.id}`, toolName: 'finance_transactions', source: 'tool' })
      c.stored = 2
    }
    const boardTurns: { when: number; chat: string; message: string }[] = []
    let firstRead = Infinity
    const events: { when: number; c: C }[] = []
    for (let i = 0; i < 480; i++) {
      const c = pick(chats)
      events.push({ when: c.start + rand() * 4, c })
    }
    events.sort((a, b) => a.when - b.when)
    let n = 0
    const frozen = new Set<C>()
    const later: { when: number; run: () => void }[] = []
    const flush = (until: number) => {
      later.sort((a, b) => a.when - b.when)
      while (later.length && later[0]!.when <= until) later.shift()!.run()
    }
    for (const { when, c } of events) {
      flush(when)
      const read = readAt.get(c)
      if (read !== undefined && read <= when) {
        f.reads(c.id, iso(read), c.agent.reads as 1 | 2)
        c.truth = Math.max(c.truth, c.agent.reads)
        c.stored = Math.max(c.stored, c.agent.reads)
        firstRead = Math.min(firstRead, read)
        readAt.delete(c)
      }
      const own = !c.incognito
      const roll = rand()
      if (roll < 0.3 && own) {
        const k = ++n
        const stored = c.truth && rand() < 0.3 ? c.truth : 0
        const shared = !(c.agent.id === f.taller.id || rand() < 0.3)
        const id = f.learned(`${word(k)} ${word(k + 5000)} inventado.`, c.agent.id, c.id, iso(when), { bank: stored, own: !shared })
        const m: M = { id, n: k, chat: c, when, truth: c.truth, stored, shared, rewrites: [] }
        memories.push(m)
        // A few are corrected in place later, in a chat of the same agent that is still there.
        const fixers = chats.filter((x) => x.agent === c.agent && told(x) && x.start <= when + 3)
        if (rand() < 0.12 && fixers.length) {
          const fixer = pick(fixers)
          m.rewriteAt = Math.max(when, fixer.start) + 0.1 + rand() * 2
          later.push({
            when: m.rewriteAt,
            run: () => {
              const text = `${word(k)} ${word(k + 5000)} corregido.`
              f.called(fixer.id, iso(m.rewriteAt!), 'memory_update', { id, content: text, supersede: false }, 'Corregido.')
              app.db.run('UPDATE memories SET content = ?, source = ?, bank = MAX(bank, ?) WHERE id = ?', text, fixer.id, fixer.stored, id)
              m.rewrites.push({ chat: fixer, when: m.rewriteAt!, truth: fixer.truth })
              m.stored = Math.max(m.stored, fixer.stored)
            },
          })
        }
      } else if (roll < 0.45) {
        const seen = memories.filter((m) => m.when < when && (m.chat.agent === c.agent || m.shared))
        if (!seen.length) continue
        const m = pick(seen)
        f.recalls(c.id, iso(when), [m.id])
        c.truth = Math.max(c.truth, levelAt(m, when))
        c.stored = Math.max(c.stored, m.stored)
      } else if (roll < 0.5) {
        const id = `std_${++n}`
        f.instruction(id, `Instrucción inventada ${n}.`, c.incognito ? null : c.id, iso(when))
        items.push({ table: 'standing_instructions', id, chat: c, truth: c.truth, stored: 0 })
      } else if (roll < 0.58 && own) {
        // A note to another agent, taken in by one of its chats at its next turn.
        const to = pick(agents.filter((a) => a !== c.agent))
        const stored = c.stored && rand() < 0.5 ? c.stored : 0
        const message = f.note(c.agent.id, to.id, c.id, iso(when), `Nota inventada ${++n}.`, stored)
        const sent = { message, chat: c, truth: told(c) ? c.truth : 0, stored, to: to.id }
        notesSent.push(sent)
        items.push({ table: 'agent_messages', id: message.id, chat: c, truth: c.truth, stored })
        const reader = chats.filter((x) => x.agent === to && x.start <= when + 2)
        if (reader.length) {
          const d = pick(reader)
          const t2 = Math.max(when, d.start) + 0.05 + rand()
          later.push({
            when: t2,
            run: () => {
              f.turn(d.id, iso(t2), context({ inbox: [app.dispatch.fenced(message)] }))
              d.truth = Math.max(d.truth, sent.truth)
              d.stored = Math.max(d.stored, stored)
            },
          })
        }
      } else if (roll < 0.64 && own && c.agent.id === f.faro.id) {
        // A post on the board, taken in by a member at its next turn.
        const stored = c.stored && rand() < 0.5 ? c.stored : 0
        const post = app.boards.post(app.agents.get(f.faro.id), board.id, { kind: 'note', text: `Entrada inventada ${++n}.`, tainted: false, bank: stored })
        app.db.run('UPDATE board_posts SET created_at = ? WHERE id = ?', iso(when), post.id)
        f.called(c.id, iso(when), 'board_post', { board: 'Proyectos', kind: 'note', text: post.body }, `Publicado (${post.id}).`)
        const member = pick(agents.filter((a) => a.id !== f.faro.id))
        const line = app.boards.unread(member.id).lines.find((l) => l.endsWith(post.body))!
        const sent = { line, chat: c, truth: told(c) ? c.truth : 0, stored, id: post.id }
        postsSent.push(sent)
        items.push({ table: 'board_posts', id: post.id, chat: c, truth: c.truth, stored })
        const reader = chats.filter((x) => x.agent === member && x.start <= when + 2)
        if (reader.length) {
          const d = pick(reader)
          const t2 = Math.max(when, d.start) + 0.05 + rand()
          later.push({
            when: t2,
            run: () => {
              // A board line names no post: what it carried cannot be told, so it hands nothing on and is listed.
              const turn = f.turn(d.id, iso(t2), context({ boards: [line] }))
              boardTurns.push({ when: t2, chat: d.id, message: turn.id })
              d.stored = Math.max(d.stored, stored)
            },
          })
        }
      } else if (roll < 0.7 && own) {
        // It went on from another chat of its agent. (Deleting a chat wipes the turns that went on from it, and their
        // frozen prompts: agents/conversations.ts. What is gone cannot be followed, so it goes on only from one that stays.)
        const from = chats.filter((x) => x !== c && x.agent === c.agent && x.start <= when && !x.incognito && !x.deleted)
        if (!from.length) continue
        const x = pick(from)
        f.turn(c.id, iso(when), context({ continuity: continuityBlock([{ conversationId: x.id, title: 'Antes', at: iso(when), requests: [{ messageId: 'msg_x', at: iso(when), text: 'Lo de antes.' }], external: false }]) }))
        c.truth = Math.max(c.truth, told(x) ? x.truth : 0)
        c.stored = Math.max(c.stored, x.stored)
      } else if (roll < 0.76 && own) {
        const line = `- Lección inventada ${++n}.`
        f.called(c.id, iso(when), 'agent_note', { note: line.slice(2) }, 'Anotado en tu cuaderno.')
        noted.push({ agent: c.agent.id, line, chat: c, truth: c.truth })
      } else if (roll < 0.86) {
        // Its prompt froze here: the profile says some memories every agent shares, and its notebook has its lines. (Only
        // its last frozen prompt is on record: one per chat here.)
        if (frozen.has(c)) continue
        frozen.add(c)
        const profile = memories.filter((m) => m.shared && m.when < when).slice(-3)
        const notebook = noted.filter((x) => x.agent === c.agent.id)
        const text = ['# Lo que sabes de tu persona', '(El perfil le habla a tu persona: «tú» y «te» son ella.)', '', '## Sobre ti', ...profile.map((m) => `- ${app.memory.get(m.id).content}`), ...(notebook.length ? ['', '# Tu cuaderno (lo que aprendiste sobre cómo trabajar para tu persona)', ...notebook.map((x) => x.line)] : [])].join('\n')
        app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ v: 1, text, live: text, ids: [], tools: 'x', summaryUntil: 0, at: iso(when), skills: '' }), c.id)
        c.truth = Math.max(c.truth, ...profile.map((m) => levelAt(m, when)), ...notebook.map((x) => (told(x.chat) ? x.truth : 0)))
      } else if (own) {
        const id = `chk_${++n}`
        app.db.insert('checks', { id, agent_id: c.agent.id, conversation_id: c.id, due_at: iso(when + 1), reason: 'prueba', what: 'Mirar algo inventado.', bank: 0, created_at: iso(when) })
        items.push({ table: 'checks', id, chat: c, truth: c.truth, stored: 0 })
      }
    }
    flush(Infinity)
    for (const a of agents) app.agents.update(a.id, { notes: noted.filter((x) => x.agent === a.id).map((x) => x.line).join('\n') })
    for (const c of chats) app.db.run('UPDATE conversations SET bank = ? WHERE id = ?', c.stored, c.id)
    for (const c of chats) if (c.deleted) app.conversations.delete(c.id)

    const dry = migrateBankProvenance(app, { dryRun: true })!
    const real = migrateBankProvenance(app)!
    assert.deepEqual(real, dry, `seed ${seed}`)

    // What must come out, by construction: what can be told takes what its chat carried then (never less than it had);
    // what cannot (its chat is gone or was incognito) keeps what it had; a chat keeps its mark, or more.
    const wrong: string[] = []
    const expect = (what: string, now: number, want: number) => now !== want && wrong.push(`${what}: ${now} instead of ${want}`)
    for (const c of chats) if (!c.deleted) expect(`chat ${c.id}`, f.mark('conversations', c.id), Math.max(c.stored, c.truth))
    for (const m of memories) {
      const level = m.rewriteAt !== undefined ? levelAt(m, Infinity) : told(m.chat) ? m.truth : 0
      if (app.db.get('SELECT 1 FROM memories WHERE id = ?', m.id)) expect(`memory ${m.id}${m.rewriteAt !== undefined ? ' (corrected)' : ''}`, f.mark('memories', m.id), Math.max(m.stored, level))
    }
    for (const i of items) if (app.db.get(`SELECT 1 FROM ${i.table} WHERE id = ?`, i.id)) expect(`${i.table} ${i.id}`, f.mark(i.table, i.id), told(i.chat) ? Math.max(i.stored, i.truth) : i.stored)
    for (const x of noted) expect(`notebook ${x.line}`, notebookMarks(app.db, x.agent).get(x.line) ?? 0, told(x.chat) ? x.truth : 0)
    t.diagnostic(`seed ${seed}: ${chats.filter((c) => !c.deleted).length} chats, ${memories.length} memories (${memories.filter((m) => m.rewriteAt !== undefined).length} corrected in place), ${notesSent.length} notes, ${postsSent.length} posts, ${noted.length} notebook lines; marked ${JSON.stringify(real.marked)}; raised ${JSON.stringify(real.raised)}; ${real.unexplained} unexplained`)
    assert.deepEqual(wrong, [], `seed ${seed}`)
    assert.equal(real.unexplained, chats.filter((c) => !c.deleted && c.stored > c.truth).length, 'the marks nothing explains are counted')
    const unknownBoards = boardTurns.filter((b) => b.when >= firstRead && !chats.find((c) => c.id === b.chat)!.deleted)
    assert.equal(real.unknown.board, unknownBoards.length, 'every board line taken in since the first read is listed')
    assert.deepEqual(real.unknownAt.filter(([kind]) => kind === 'board').map(([, chat, message]) => `${chat}:${message}`).sort(), unknownBoards.map((b) => `${b.chat}:${b.message}`).sort())
  }
})
