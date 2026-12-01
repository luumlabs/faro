import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { memoryText } = await import('../src/memory/view.ts')
const { entityKind, memoryCategory, organizedProfile } = await import('../src/memory/organization.ts')
const { migrateMemoryOrganization } = await import('../src/memory/organize-migration.ts')
function fresh(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-organization-'))
  const app = new App({ dataDir: dir })
  t.after(() => { app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  // Where a fact is filed, as the profile groups it: the category she chose for it if she chose one, else the automatic one.
  const category = (id: string) => {
    const m = app.memory.get(id)
    return app.memory.categoryOverrides()[id] ?? memoryCategory(m, app.memory.entities().find(e => e.id === m.subjectId))
  }
  return { app, category }
}

test('catalog separates people, pets, places, companies and tools; subject does not swallow preferences or events', t => {
  const { app, category } = fresh(t)
  for (const [content, kind, subject, expected] of [
    ['Ana es su hermana', 'person', { name: 'Ana', kind: 'person', relation: 'hermana' }, 'people'],
    ['Su gata se llama Lupe', 'person', { name: 'Lupe', relation: 'gata' }, 'pets'],
    ['Vive en Santa Clara', 'place', { name: 'Santa Clara' }, 'places'],
    ['Tiene una cuenta en Taller Azul', 'fact', { name: 'Taller Azul', kind: 'organization' }, 'organizations'],
    ['Usa la app Editor Azul', 'fact', { name: 'Editor Azul', kind: 'thing' }, 'technology'],
    ['Quiere llamar a Ana el viernes', 'event', { name: 'Ana', kind: 'person' }, 'events'],
    ['Prefiere guardar a Ana con un emoji', 'preference', { name: 'Ana', kind: 'person' }, 'preferences'],
    ['Prefiere respuestas cortas', 'instruction', null, 'instructions'],
  ] as const) {
    const m = app.memory.remember({ content, kind, subject: subject ?? undefined })
    assert.equal(category(m.id), expected, content)
  }
  assert.equal(entityKind({ name: 'Objeto desconocido' }), 'thing')
})

test('pinning preserves category', t => {
  const { app, category } = fresh(t)
  const m = app.memory.remember({ content: 'Prefiere el té verde sin azúcar', kind: 'preference', pinned: true })
  assert.equal(category(m.id), 'preferences')
})

test('a manual category survives confirmation, correction and supersession; forgetting removes the metadata', t => {
  const { app, category } = fresh(t)
  const m = app.memory.remember({ content: 'Quiere construir un jardín', kind: 'fact' })
  // A category she chose for it, as it is stored.
  app.db.run('INSERT INTO memory_categories (memory_id, category, updated_at) VALUES (?, ?, ?)', m.id, 'goals', new Date().toISOString())
  assert.equal(category(m.id), 'goals')
  app.memory.confirm(m.id)
  app.memory.update(m.id, { content: 'Quiere construir un jardín junto a la cocina' })
  assert.equal(category(m.id), 'goals')
  const next = app.memory.supersede(m.id, { content: 'Quiere construir un jardín en la terraza' })
  assert.equal(category(next.id), 'goals')
  app.memory.forget(next.id)
  assert.equal(app.db.get('SELECT COUNT(*) n FROM memory_categories')!.n, 0)
})

test('exact wording is not enough to combine different subjects, audiences, numbers or negations', t => {
  const { app } = fresh(t)
  const a = app.agents.create({ name: 'Alba', provider: 'none', model: 'none' } as any)
  const b = app.agents.create({ name: 'Bea', provider: 'none', model: 'none' } as any)
  const one = app.memory.remember({ content: 'Prefiere viajar en tren', kind: 'preference', audience: [a.id] })
  const two = app.memory.remember({ content: 'Prefiere viajar en tren', kind: 'preference', audience: [b.id] })
  assert.notEqual(one.id, two.id)
  const person1 = app.memory.remember({ content: 'Vive en Lima', subject: { name: 'Ana', kind: 'person' } })
  const person2 = app.memory.remember({ content: 'Vive en Lima', subject: { name: 'Beatriz', kind: 'person' } })
  assert.notEqual(person1.id, person2.id)
  app.memory.remember({ content: 'Le gusta viajar en tren', kind: 'preference' })
  app.memory.remember({ content: 'No le gusta viajar en tren', kind: 'preference' })
  assert.equal(app.memory.list().length, 6)
})

test('profile preserves third-party identity and excludes restricted, financial and temporary facts', t => {
  const { app } = fresh(t)
  for (const name of ['Ana', 'Beatriz']) app.memory.remember({ content: 'Vive en Bosque Azul', subject: { name, kind: 'person' } })
  app.memory.remember({ content: 'Su cuenta tiene un saldo de 200', kind: 'fact' })
  app.memory.remember({ content: 'Quiere ir a Quito mañana', kind: 'event' })
  const result = organizedProfile(app.memory.list(), app.memory.entities(), memoryText, 'es')
  assert.match(result, /Ana: Vive en Bosque Azul/)
  assert.match(result, /Beatriz: Vive en Bosque Azul/)
  assert.doesNotMatch(result, /Vives|saldo|Quito/)
})

test('organization migration is idempotent and retains memory IDs, evidence, scopes and written sections', t => {
  const { app, category } = fresh(t)
  const city = app.memory.remember({ content: 'Vive en Santa Clara', kind: 'place', subject: { name: 'Santa Clara', kind: 'place' }, evidence: 'Vivo en Santa Clara' })
  const pet = app.memory.remember({ content: 'Lupe es su gata', kind: 'person', subject: { name: 'Lupe', relation: 'gata' } })
  app.db.run("UPDATE entities SET kind = 'person'")
  // A section she wrote herself: kept as it is, locked against rewriting.
  app.memory.setProfile('## Tus personas\n- Vive en Santa Clara\n\n## Mis notas\nConserva este texto exactamente.')
  app.db.setSetting('memory.profileLocked', ['Mis notas'])
  const before = app.memory.list()
  migrateMemoryOrganization(app)
  assert.equal(category(city.id), 'places')
  assert.equal(category(pet.id), 'pets')
  assert.deepEqual(app.memory.list(), before)
  assert.match(app.memory.profile().content, /Conserva este texto exactamente\./)
  const version = app.memory.profile().version
  migrateMemoryOrganization(app)
  assert.equal(app.memory.profile().version, version)
})

test('forget removes the grammatical projection and snapshots without source IDs', t => {
  const { app } = fresh(t)
  const a = app.agents.create({ name: 'Alba', provider: 'none', model: 'none' } as any)
  const c = app.conversations.create(a.id)
  const m = app.memory.remember({ content: 'Nació en Sevilla', kind: 'fact' })
  app.memory.setProfile(organizedProfile(app.memory.list(), [], memoryText, 'es'))
  app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ text: 'Naciste en Sevilla', ids: [] }), c.id)
  app.memory.forget(m.id)
  assert.doesNotMatch(app.memory.profile().content, /Sevilla/)
  assert.doesNotMatch(app.db.get('SELECT memory_snapshot FROM conversations WHERE id = ?', c.id)!.memory_snapshot, /Sevilla/)
})
