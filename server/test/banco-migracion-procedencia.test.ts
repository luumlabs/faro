import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The first migration of the bank mark (per agent → per conversation) already ran on installs that use Finanzas, and it
 * decided a memory's mark by a list of words: what the main agent learned in its long chat that read her movements came
 * out unmarked when its words did not trip the list («Netflix le sube a 17,99 desde marzo»), and went to the profile,
 * to agents without access and to the remote embedder. migrateBankProvenance puts the marks back by where things were
 * written; what cannot be told (its chat is gone, it has no trace of where) stays as it was. This builds a database
 * shaped like that one (the old per-agent mark is already gone) and runs it, twice. Every name, merchant and figure is
 * invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { migrateBankProvenance, notebookMarks } = await import('../src/services/bank-context.ts')
const { freezeMemory, memorySection } = await import('../src/memory/snapshot.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')

PROVIDERS.push({
  id: 'fake-banco-migracion',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(): AsyncGenerator<any> {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const setupToken = Buffer.from('https://bridge.simplefin.org/simplefin/claim/token-de-prueba').toString('base64')
const feed = { errors: [], accounts: [] }

test('la migración por procedencia vuelve a marcar lo que la lista de palabras soltó, sin tocar lo aprendido donde no se leyó nada, y una sola vez', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-migracion-'))
  const app = new App({ dataDir: dir })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-migracion', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  const finanzas = mk('finance', { name: 'Finanzas' })
  const taller = mk('research', { name: 'Taller' })
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  await banking.connect('simplefin', { setupToken })
  banking.setAccess(faro.id, 'transactions')
  banking.setAccess(finanzas.id, 'transactions')
  const embedded: string[] = []
  ;(app.memory as any).embedder = async () => ({ model: 'fake-embed-v1', async embed(texts: string[]) { embedded.push(...texts); return texts.map(() => new Float32Array([1, 0, 0])) } })

  // A long chat with Faro read her movements (the first migration marked it); another chat never did.
  const largo = app.conversations.create(faro.id)
  app.conversations.add(largo.id, { role: 'user', content: '¿Qué movimientos tengo?', source: 'mac' })
  app.conversations.add(largo.id, { role: 'tool', content: '{"transactions":[{"amount":"-17.99","description":"Streaming Ficticio"}]}', toolCallId: 'x1', toolName: 'finance_transactions', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo.id)
  const limpio = app.conversations.create(faro.id)
  app.conversations.add(limpio.id, { role: 'user', content: 'Ayúdame con el guion.', source: 'mac' })
  const borrado = app.conversations.create(faro.id)
  const tallerChat = app.conversations.create(taller.id)

  // Memories as the word list left them: unmarked and shared, though learned where her movements were read.
  const learned = (content: string, by: string, where: string, extra: Record<string, unknown> = {}) => app.memory.remember({ content, kind: 'fact', importance: 4, confidence: 0.9, learnedBy: by, agentId: null, source: `reflection:${where}`, origin: 'stated', ...extra })
  const figure = learned('Netflix le sube a 17,99 desde marzo.', faro.id, largo.id)
  const workshop = learned('Su taller abre los viernes por la tarde.', faro.id, largo.id)
  const clean = learned('Le gustan los documentales de faros.', faro.id, limpio.id)
  const gone = learned('Tiene 4.300 guardados para el viaje.', faro.id, borrado.id)
  const tallers = learned('Los títulos del taller llevan una pregunta.', taller.id, tallerChat.id)
  const hers = app.memory.remember({ content: 'Vive en Ciudad Inventada.', kind: 'fact', agentId: null, origin: 'user_ui' })
  app.db.run('UPDATE memories SET bank = 0, agent_id = NULL, audience = NULL WHERE id IN (?, ?, ?)', figure.id, workshop.id, gone.id)
  app.db.run("UPDATE memories SET embedding = ?, embedding_model = 'fake-embed-v1'", Buffer.from(new Float32Array([1, 0, 0]).buffer))
  app.conversations.delete(borrado.id)
  assert.ok(app.memory.get(gone.id), 'control: a memory outlives the chat it was learned in')
  await app.reflection.consolidate()
  assert.match(app.memory.profile({ forModel: true }).content, /17,99/, 'control: her figure reached the profile')

  // Standing instructions, notebooks and skills, also as the word list left them.
  app.db.insert('standing_instructions', { id: 'std_largo', kind: 'note', text: 'No toques los 4.300 del viaje.', quote: 'no toques los 4.300 del viaje', conversation_id: largo.id, created_at: new Date().toISOString() })
  app.db.insert('standing_instructions', { id: 'std_limpio', kind: 'note', text: 'A los clientes, de usted.', quote: 'a los clientes trátalos de usted', conversation_id: limpio.id, created_at: new Date().toISOString() })
  app.db.insert('standing_instructions', { id: 'std_huerfana', kind: 'note', text: 'Nada de gastos grandes este mes.', quote: '', conversation_id: null, created_at: new Date().toISOString() })
  app.conversations.add(limpio.id, { role: 'assistant', content: '', source: 'agent', toolCalls: [{ id: 'c1', name: 'agent_note', arguments: JSON.stringify({ note: 'Respuestas cortas y directas.' }) }] })
  app.agents.update(faro.id, { notes: '- Respuestas cortas y directas.\n- Con 4.300 en la cuenta, nada de gastos grandes.' })
  app.agents.update(taller.id, { notes: '- Títulos con una pregunta.' })
  const skill = (name: string, where?: string) => {
    const s = app.skills.store.insert({ agentId: faro.id, name, category: null, title: name, description: `Cuando pida ${name}.`, content: `---\nname: ${name}\ndescription: Cuando pida ${name}.\n---\n# ${name}`, origin: 'turn', sensitiveCategory: null })
    if (where) app.db.insert('skill_events', { id: `ske_${name}`, skill_id: s.id, agent_id: faro.id, actor: 'turn', action: 'create', run_id: null, conversation_id: where, before: null, after: null, note: '', created_at: new Date().toISOString() })
    app.db.run('UPDATE skills SET bank = 0 WHERE id = ?', s.id)
    return s
  }
  const skillThere = skill('revisar-gastos', largo.id)
  const skillClean = skill('guion-corto', limpio.id)
  const skillUnknown = skill('sin-origen')
  freezeMemory(app, app.conversations.get(limpio.id), app.agents.get(faro.id), toolsFor(app, app.agents.get(faro.id)))
  assert.notEqual(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', limpio.id)!.memory_snapshot, '')

  migrateBankProvenance(app)

  const bank = (id: string) => app.memory.get(id).bank
  assert.equal(bank(figure.id), 2, 'her figure, as the chat it was learned in')
  assert.equal(bank(workshop.id), 2, 'whatever its words say')
  assert.equal(bank(gone.id), 0, 'its chat is gone: where it was learned cannot be told, so it stays as it was')
  assert.equal(bank(clean.id), 0, 'learned where nothing of the bank was read')
  assert.equal(bank(tallers.id), 0, 'learned by an agent that never could read any')
  assert.equal(bank(hers.id), 0, 'written by her in Memoria')
  assert.equal(app.memory.get(figure.id).agentId, faro.id, 'its learner\'s own from now on')
  assert.equal(app.db.get<{ embedding: unknown }>('SELECT embedding FROM memories WHERE id = ?', figure.id)!.embedding, null, 'its vector is dropped')
  assert.equal(app.memory.canSee(taller.id, app.memory.get(figure.id), { clean: true }), false)
  assert.doesNotMatch(app.memory.profile({ forModel: true }).content, /17,99/, 'out of the profile')
  assert.equal(app.db.setting('memory.profileDirty', false), true)
  const standing = (id: string) => app.db.get<{ bank: number }>('SELECT bank FROM standing_instructions WHERE id = ?', id)!.bank
  assert.equal(standing('std_largo'), 2)
  assert.equal(standing('std_limpio'), 0)
  assert.equal(standing('std_huerfana'), 0, 'its chat cannot be told: as it was')
  const marks = notebookMarks(app.db, faro.id)
  assert.equal(marks.get('- Respuestas cortas y directas.'), undefined, 'noted with agent_note in a clean chat')
  assert.equal(marks.get('- Con 4.300 en la cuenta, nada de gastos grandes.'), undefined, 'no trace of where it was noted: as it was')
  assert.equal(notebookMarks(app.db, taller.id).size, 0)
  assert.match(memorySection(app, app.agents.get(faro.id), { bank: 0 }).text, /Respuestas cortas/)
  assert.match(memorySection(app, app.agents.get(faro.id), { bank: 0 }).text, /Con 4\.300/)
  const skillBank = (id: string) => app.skills.store.get(id)!.bank
  assert.equal(skillBank(skillThere.id), 2)
  assert.equal(skillBank(skillClean.id), 0)
  assert.equal(skillBank(skillUnknown.id), 0, 'where it began is no longer kept: as it was')
  assert.equal(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', limpio.id)!.memory_snapshot, '', 'frozen prompts are rebuilt')
  const tallerPrompt = systemPrompt(app, app.agents.get(taller.id), toolsFor(app, app.agents.get(taller.id)))
  assert.doesNotMatch(tallerPrompt, /4\.300 del viaje/)
  assert.match(tallerPrompt, /de usted/)
  assert.match(tallerPrompt, /Nada de gastos grandes este mes/, 'said where it cannot be told: as it was')
  // Nothing marked goes to the remote embedder afterwards.
  await app.memory.embedPending()
  assert.ok(!embedded.some((x) => /17,99|viernes/.test(x)), JSON.stringify(embedded))

  // Once: run again, it changes nothing (and never unmarks).
  assert.equal(app.db.setting('banking.provenance', 0), 4)
  app.db.run('UPDATE memories SET bank = 0 WHERE id = ?', workshop.id)
  migrateBankProvenance(app)
  assert.equal(bank(workshop.id), 0, 'the second start does not run it again')
})

test('la migración por procedencia sigue lo que se recordó: el chat que recordó un recuerdo que la lista soltó lo lleva, y lo aprendido o dicho ahí también, sea del agente que sea', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-migracion-'))
  const app = new App({ dataDir: dir })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-migracion', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  const taller = mk('research', { name: 'Taller' })
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  await banking.connect('simplefin', { setupToken })
  banking.setAccess(faro.id, 'transactions')

  // As the first migration left it: the chat that read her movements is marked, what Faro learned there is not.
  const largo = app.conversations.create(faro.id)
  app.conversations.add(largo.id, { role: 'tool', content: '{"transactions":[{"amount":"-17.99","description":"Streaming Ficticio"}]}', toolCallId: 'x1', toolName: 'finance_transactions', source: 'tool' })
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo.id)
  const leaked = app.memory.remember({ content: 'Netflix le sube a 17,99 desde marzo.', kind: 'fact', importance: 4, confidence: 0.9, learnedBy: faro.id, agentId: null, source: `reflection:${largo.id}`, origin: 'stated' })
  app.db.run('UPDATE memories SET bank = 0, agent_id = NULL, audience = NULL WHERE id = ?', leaked.id)
  const episode = 'epi_largo'
  app.db.insert('episodes', { id: episode, conversation_id: largo.id, agent_id: faro.id, title: 'Repaso de cargos', summary: 'Repasó sus cargos del mes.', open_loops: '[]', from_seq: 1, to_seq: 2, started_at: new Date().toISOString(), ended_at: new Date().toISOString(), created_at: new Date().toISOString() })
  const recalledIn = (conversationId: string, ids: string[]) => {
    const m = app.conversations.add(conversationId, { role: 'user', content: '¿Y Netflix?', source: 'mac' })
    app.db.run('UPDATE messages SET recalled = ? WHERE id = ?', JSON.stringify(ids), m.id)
  }
  // Faro's other chat recalled that memory (nothing marked it then), and learned and was told things there.
  const otro = app.conversations.create(faro.id)
  recalledIn(otro.id, [leaked.id])
  const learnedThere = app.memory.remember({ content: 'Quiere dejar Netflix si sube otra vez.', kind: 'goal', importance: 3, confidence: 0.8, learnedBy: faro.id, agentId: null, source: `reflection:${otro.id}`, origin: 'stated' })
  app.db.insert('standing_instructions', { id: 'std_otro', kind: 'note', text: 'Avísale antes de renovar suscripciones.', quote: 'avísame antes de renovar', conversation_id: otro.id, created_at: new Date().toISOString() })
  app.db.insert('checks', { id: 'chk_otro', agent_id: faro.id, conversation_id: otro.id, due_at: new Date(Date.now() + 86_400_000).toISOString(), reason: 'subida', what: 'Mirar si Netflix volvió a subir.', created_at: new Date().toISOString() })
  // Taller recalled it too (it was shared), and learned something there.
  const tallerChat = app.conversations.create(taller.id)
  recalledIn(tallerChat.id, [leaked.id])
  const tallerLearned = app.memory.remember({ content: 'Prefiere bocetos sobre suscripciones caras.', kind: 'preference', importance: 3, confidence: 0.8, learnedBy: taller.id, agentId: null, source: `reflection:${tallerChat.id}`, origin: 'stated' })
  // Another chat went on from an episode of the long chat.
  const episodio = app.conversations.create(faro.id)
  recalledIn(episodio.id, [episode])
  // A chat that recalled only what was learned clean stays clean.
  const limpio = app.conversations.create(faro.id)
  const clean = app.memory.remember({ content: 'Le gustan los documentales de faros.', kind: 'preference', importance: 3, confidence: 0.8, learnedBy: faro.id, agentId: null, source: `reflection:${limpio.id}`, origin: 'stated' })
  const leido = app.conversations.create(faro.id)
  recalledIn(leido.id, [clean.id])

  migrateBankProvenance(app)

  const chat = (id: string) => app.db.get<{ bank: number }>('SELECT bank FROM conversations WHERE id = ?', id)!.bank
  assert.equal(app.memory.get(leaked.id).bank, 2, 'control: learned where her movements were read')
  assert.equal(chat(otro.id), 2, 'the chat that recalled it carries it')
  assert.equal(app.memory.get(learnedThere.id).bank, 2, 'and what was learned there')
  assert.equal(app.db.get<{ bank: number }>("SELECT bank FROM standing_instructions WHERE id = 'std_otro'")!.bank, 2, 'and what she said there')
  assert.equal(app.db.get<{ bank: number }>("SELECT bank FROM checks WHERE id = 'chk_otro'")!.bank, 2, 'and the check planned there')
  assert.equal(chat(tallerChat.id), 2, 'a chat of Taller that recalled it too')
  assert.equal(app.memory.get(tallerLearned.id).bank, 2)
  assert.equal(app.memory.get(tallerLearned.id).agentId, taller.id, 'Taller keeps what it learned, for itself')
  assert.equal(chat(episodio.id), 2, 'an episode of the long chat recalled elsewhere')
  assert.equal(chat(leido.id), 0)
  assert.equal(app.memory.get(clean.id).bank, 0)
})
