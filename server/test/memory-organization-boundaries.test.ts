import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { MemoryService } from '../src/memory/memory.ts'
import { organizedProfile } from '../src/memory/organization.ts'
import { migrateMemoryOrganization } from '../src/memory/organize-migration.ts'
import { memoryText } from '../src/memory/view.ts'
import { Reflection } from '../src/memory/reflect.ts'
import { freezeMemory, readSnapshot } from '../src/memory/snapshot.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { coreTools } from '../src/tools/core.ts'
import { eraseData, exportData } from '../src/gate/privacy.ts'

// Synthetic facts in disposable databases. No provider, user account or production file is opened.
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-organization-boundaries-'))
  const db = new Db(directory)
  const memory = new MemoryService(db)
  const agents: any[] = []
  const app: any = { db, memory, agents: { list: () => agents }, activity: { add() {} } }
  const reflection = new Reflection(app)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { db, memory, app, reflection, agents, directory }
}

/*
 * A category she chose for a fact and the moment she changed who knows it are still honoured as stored, though
 * nothing sets them any more: these write that stored state the way it is kept.
 */
const storeCategory = (db: Db, memoryId: string, category: string) => void db.run('INSERT INTO memory_categories (memory_id, category, updated_at) VALUES (?, ?, ?)', memoryId, category, new Date().toISOString())
const storeScopeChange = (db: Db, memoryId: string) => void db.run("INSERT INTO memory_scope_changes (memory_id, changed_at, preceding_message_ids) VALUES (?, ?, '[]')", memoryId, new Date().toISOString())

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function sharingFixture(t: TestContext) {
  const f = fixture(t)
  const timestamp = new Date().toISOString()
  for (const [id, name, role] of [['agt_fixture_a', 'Faro', 'main'], ['agt_fixture_b', 'Compras', 'specialist']]) {
    const agent = { id, name, role, provider: 'local', model: 'fake', memoryAccess: 'shared', sensitiveOk: [] }
    f.agents.push(agent)
    f.db.insert('agents', { id, name, role, glyph: 'compass', color: 'blue', provider: 'local', model: 'fake', created_at: timestamp, updated_at: timestamp })
  }
  f.app.agents.findByName = (name: string) => f.agents.find(a => a.name === name)
  f.app.conversations = new ConversationService(f.db, f.directory)
  const conversation = f.app.conversations.create(f.agents[0].id)
  const ctx: any = { app: f.app, agent: f.agents[0], conversationId: conversation.id, runId: 'run_fixture', depth: 0, signal: new AbortController().signal, tainted: false }
  const human = (content: string) => {
    const m = f.app.conversations.add(conversation.id, { role: 'user', source: 'mac', content })
    ctx.humanMessageId = m.id
    return m
  }
  return { ...f, ctx, human }
}

for (const name of ['memory_remember', 'memory_update']) {
  const tool = coreTools.find(t => t.name === name)! as any
  const args = (m: any, quote: string) => name === 'memory_remember'
    ? { content: m.content, kind: 'health', share: quote, con: ['Compras'] }
    : { id: m.id, share: quote, con: ['Compras'] }

  test(`organization: ${name} cannot share with words from an earlier human instruction`, async t => {
    const { memory, agents, ctx, human } = sharingFixture(t)
    const quote = 'Recuerda mi alergia al maní, quiero que Compras lo sepa'
    human(quote)
    const m = memory.remember({ content: 'Tiene alergia al maní', kind: 'health', audience: [agents[0].id] })
    human('¿Qué tiempo hace hoy?')
    await tool.run(args(m, quote), ctx).catch(() => {})
    assert.deepEqual(memory.get(m.id).audience, [agents[0].id])
    assert.ok(memory.list().every(fact => !memory.canSee(agents[1], fact, { clean: true })))
  })

  test(`organization: ${name} still accepts a fresh explicit human sharing request`, async t => {
    const { memory, agents, ctx, human } = sharingFixture(t)
    const m = memory.remember({ content: 'Tiene alergia al maní', kind: 'health', audience: [agents[0].id] })
    const quote = 'Recuerda mi alergia al maní, quiero que Compras lo sepa'
    human(quote)
    await tool.run(args(m, quote), ctx)
    assert.ok(memory.canSee(agents[1], memory.get(m.id), { clean: true }))
    assert.equal(memory.list().length, 1)
  })
}

test('organization: medical doses, financial amounts and negations remain distinct before and after consolidation', async t => {
  const { memory, reflection } = fixture(t)
  const inputs = [
    { content: 'Toma el medicamento Fixture a una dosis de 5 mg', kind: 'health', sensitiveCategory: 'salud' },
    { content: 'Toma el medicamento Fixture a una dosis de 10 mg', kind: 'health', sensitiveCategory: 'salud' },
    { content: 'Tiene diabetes tipo 2', kind: 'health', sensitiveCategory: 'salud' },
    { content: 'No tiene diabetes tipo 2', kind: 'health', sensitiveCategory: 'salud' },
    { content: 'La deuda con Banco Fixture es de 20 euros', kind: 'fact', sensitiveCategory: 'dinero' },
    { content: 'La deuda con Banco Fixture es de 200 euros', kind: 'fact', sensitiveCategory: 'dinero' },
  ]
  const facts = inputs.map(input => memory.remember({ ...input, sensitive: true, origin: 'stated' }))
  assert.equal(new Set(facts.map(m => m.id)).size, inputs.length)
  assert.deepEqual(facts.map(m => m.content), inputs.map(m => m.content))
  const result = await reflection.consolidate()
  assert.deepEqual(result.merged, [])
  for (const m of facts) {
    assert.equal(memory.get(m.id).supersededBy, null)
    assert.equal(memory.get(m.id).content, m.content)
  }
  assert.equal(memory.list().length, inputs.length)
})

test('organization: forgetting cascades categories and scope watermarks, including the superseded history', t => {
  const { db, memory } = sharingFixture(t)
  const old = memory.remember({ content: 'Su lugar de trabajo es la Biblioteca Fixture', kind: 'work' })
  storeCategory(db, old.id, 'work')
  storeScopeChange(db, old.id)
  const next = memory.supersede(old.id, { content: 'Su lugar de trabajo es la Librería Fixture' })
  storeScopeChange(db, next.id)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_categories')?.n, 2)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_scope_changes')?.n, 2)
  assert.equal(exportData(db).memoryCategories.length, 2)
  memory.forget(next.id)
  for (const table of ['memory_categories', 'memory_scope_changes']) assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n, 0, table)
  assert.deepEqual(exportData(db).memoryCategories, [])
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
})

test('organization: eraseData clears categories and scope watermarks in a disposable database', t => {
  const { db, memory, directory, human } = sharingFixture(t)
  human('Este dato de prueba se queda sólo con Faro')
  const m = memory.remember({ content: 'Tiene un cuaderno azul para la Biblioteca Fixture' })
  storeCategory(db, m.id, 'work')
  storeScopeChange(db, m.id)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_categories')?.n, 1)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_scope_changes')?.n, 1)
  eraseData(db, directory)
  for (const table of ['memory_categories', 'memory_scope_changes', 'memories', 'messages']) assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n, 0, table)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
})

test('organization: exact wording does not merge distinct audiences or people', t => {
  const { memory } = fixture(t)
  const content = 'Prefiere recibir cartas por correo postal'
  const a = memory.remember({ content, audience: ['agt_fixture_a'] })
  const b = memory.remember({ content, audience: ['agt_fixture_b'] })
  assert.notEqual(a.id, b.id)
  assert.deepEqual(memory.get(a.id).audience, ['agt_fixture_a'])
  assert.deepEqual(memory.get(b.id).audience, ['agt_fixture_b'])
  assert.equal(memory.canSee('agt_fixture_a', b), false)
  assert.equal(memory.canSee('agt_fixture_b', a), false)

  const ana = memory.remember({ content: 'Vive en Bosque Azul', kind: 'person', subject: { name: 'Ana Fixture', relation: 'hermana', kind: 'person' } })
  const bea = memory.remember({ content: 'Vive en Bosque Azul', kind: 'person', subject: { name: 'Bea Fixture', relation: 'amiga', kind: 'person' } })
  assert.notEqual(ana.id, bea.id)
  assert.notEqual(ana.subjectId, bea.subjectId)
  assert.equal(memory.list({ limit: null }).length, 4)
})

test('organization: sensitive deduplication respects the explicit subject and audience', t => {
  const { memory } = fixture(t)
  const content = 'Tiene alergia al maní'
  const a = memory.remember({ content, kind: 'health', subject: { name: 'Alicia Fixture', relation: 'hermana', kind: 'person' }, audience: ['agt_fixture_a'] })
  const b = memory.remember({ content, kind: 'health', subject: { name: 'Beatriz Fixture', relation: 'amiga', kind: 'person' }, audience: ['agt_fixture_b'] })
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.subjectId, b.subjectId)
  assert.deepEqual(memory.get(b.id).audience, ['agt_fixture_b'])
  assert.equal(memory.canSee('agt_fixture_b', a, { clean: true }), false)
  assert.equal(memory.canSee('agt_fixture_a', b, { clean: true }), false)
})

test('organization: an exact duplicate cannot discard an explicit sensitive classification', t => {
  const { memory } = fixture(t)
  const content = 'Necesita seguimiento cada mes'
  memory.remember({ content, kind: 'fact' })
  const health = memory.remember({ content, kind: 'health', sensitive: true, sensitiveCategory: 'salud' })
  assert.equal(health.sensitive, true)
  assert.equal(health.sensitiveCategory, 'salud')
})

test('organization: profile projection keeps both named subjects and never assigns their facts to the owner', t => {
  const { memory } = fixture(t)
  const ana = memory.remember({ content: 'Vive en Bosque Azul', kind: 'person', subject: { name: 'Ana Fixture', relation: 'hermana', kind: 'person' } })
  const bea = memory.remember({ content: 'Vive en Bosque Azul', kind: 'person', subject: { name: 'Bea Fixture', relation: 'amiga', kind: 'person' } })
  const profile = organizedProfile([ana, bea], memory.entities(), memoryText, 'es')
  assert.match(profile, /Ana Fixture/)
  assert.match(profile, /Bea Fixture/)
  assert.doesNotMatch(profile, /Vives en Bosque Azul/)
})

test('organization: a name inside another word is not an explicit subject', () => {
  assert.match(memoryText('Le gusta la banana', { name: 'Ana' }), /^Ana:/)
})

test('organization: human categories survive replacement and cascade on forget', t => {
  const { db, memory } = fixture(t)
  const m = memory.remember({ content: 'Utiliza un cuaderno azul para sus proyectos' })
  storeCategory(db, m.id, 'work')
  assert.equal(memory.categoryOverrides()[m.id], 'work')
  const next = memory.supersede(m.id, { content: 'Utiliza un cuaderno verde para sus proyectos' })
  assert.equal(memory.categoryOverrides()[next.id], 'work')
  memory.forget(next.id)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_categories')?.n, 0)
})

test('organization: replacing a person fact cannot reuse and relabel an owner fact with the same new text', t => {
  const { db, memory } = fixture(t)
  const own = memory.remember({ content: 'Trabaja en una librería', kind: 'work' })
  const ana = memory.remember({ content: 'Trabaja en una biblioteca', kind: 'work', subject: { name: 'Ana Fixture', relation: 'hermana', kind: 'person' } })
  storeCategory(db, ana.id, 'people')
  // memory_update supplies content/evidence, not the old subject; the service must carry its identity first.
  const next = memory.supersede(ana.id, { content: own.content, origin: 'stated' })
  assert.notEqual(next.id, own.id)
  assert.equal(next.subjectId, ana.subjectId)
  assert.equal(memory.get(own.id).subjectId, null)
  assert.equal(memory.get(own.id).supersededBy, null)
  assert.equal(memory.categoryOverrides()[own.id], undefined)
  assert.equal(memory.categoryOverrides()[next.id], 'people')
})

test('organization: migration preserves human sections and excludes restricted facts even with a public category', t => {
  const { db, memory, app } = fixture(t)
  const open = memory.remember({ content: 'Prefiere caminar por parques tranquilos', origin: 'stated' })
  const restricted = memory.remember({ content: 'Su destino reservado es Isla Violeta', audience: ['agt_fixture_a'] })
  const health = memory.remember({ content: 'Tiene alergia al maní', kind: 'health' })
  storeCategory(db, restricted.id, 'about')
  storeCategory(db, health.id, 'about')
  // A section she wrote herself next to one a model wrote: hers is locked against rewriting.
  memory.setProfile('## Resumen anterior\nUna frase antigua del modelo.\n\n## Escrito por ti\nConserva esta frase humana exactamente.')
  db.setSetting('memory.profileLocked', ['Escrito por ti'])
  migrateMemoryOrganization(app)
  const first = memory.profile()
  assert.match(first.content, /parques tranquilos/)
  assert.match(first.content, /## Escrito por ti\nConserva esta frase humana exactamente\./)
  assert.doesNotMatch(first.content, /Isla Violeta|maní|frase antigua/)
  assert.equal(memory.get(open.id).content, open.content)
  assert.equal(memory.categoryOverrides()[restricted.id], 'about')
  migrateMemoryOrganization(app)
  assert.deepEqual(memory.profile(), first, 'the one-time migration does not reapply over later human edits')
  assert.ok(db.setting('memory.organization.v1', false))
})

test('organization: consolidation revalidates a human correction made while embeddings are pending', async t => {
  const { db, memory, reflection } = fixture(t)
  const a = memory.remember({ content: 'Prefiere recibir cartas por correo postal', origin: 'stated' })
  const b = memory.remember({ content: 'Guarda una libreta verde en el cajón', origin: 'observed' })
  db.update('memories', b.id, { content: a.content }) // A duplicate left by an older installation.
  const started = deferred(), release = deferred()
  memory.embedPending = async () => { started.resolve(); await release.promise; return 0 }
  t.after(() => release.resolve())
  const consolidating = reflection.consolidate()
  await started.promise
  memory.update(b.id, { content: 'Prefiere recibir mensajes electrónicos', expectedUpdatedAt: b.updatedAt })
  release.resolve()
  const result = await consolidating
  assert.equal(result.merged.length, 0)
  assert.equal(memory.get(b.id).supersededBy, null)
  assert.ok(memory.list().some(m => m.id === b.id && m.content === 'Prefiere recibir mensajes electrónicos'))
})

test('organization: forgetting a projected irregular verb also removes it from the profile and frozen prompt', async t => {
  const { db, memory, app, reflection, agents } = fixture(t)
  const agent: any = { id: 'agt_fixture', name: 'Fixture', role: 'main', notes: '', provider: 'local', model: 'fake' }
  const timestamp = new Date().toISOString()
  db.insert('agents', { id: agent.id, name: agent.name, role: agent.role, glyph: 'compass', color: 'blue', provider: agent.provider, model: agent.model, created_at: timestamp, updated_at: timestamp })
  agents.push(agent)
  db.insert('conversations', { id: 'cnv_fixture', agent_id: agent.id, created_at: timestamp, updated_at: timestamp })
  const conversation: any = { id: 'cnv_fixture', summaryUntil: 0 }
  const m = memory.remember({ content: 'Nació en Sevilla', kind: 'fact', origin: 'stated' })
  await reflection.consolidate()
  assert.match(memory.profile().content, /Naciste en Sevilla/)
  assert.match(freezeMemory(app, conversation, agent, []).text, /Sevilla/)
  memory.forget(m.id)
  assert.doesNotMatch(memory.profile().content, /Sevilla/)
  assert.doesNotMatch(readSnapshot(app, conversation.id)?.text ?? '', /Sevilla/)
  assert.doesNotMatch(freezeMemory(app, conversation, agent, [], timestamp).text, /Sevilla/)
})

test('organization: forgetting during consolidation cannot resurrect a fact or its human category', async t => {
  const { db, memory, reflection } = fixture(t)
  const m = memory.remember({ content: 'Prefiere pasear por el parque de los cedros', origin: 'stated' })
  storeCategory(db, m.id, 'routines')
  const started = deferred(), release = deferred()
  memory.embedPending = async () => { started.resolve(); await release.promise; return 0 }
  t.after(() => release.resolve())
  const consolidating = reflection.consolidate()
  await started.promise
  memory.forget(m.id)
  release.resolve()
  await consolidating
  assert.throws(() => memory.get(m.id), (error: any) => error.status === 404)
  assert.equal(memory.categoryOverrides()[m.id], undefined)
  assert.doesNotMatch(memory.profile().content, /cedros/)
})
