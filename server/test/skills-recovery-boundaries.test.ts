import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { applyOperations } = await import('../src/skills/manage.ts')
const { viewSkill } = await import('../src/skills/tools.ts')
const { exportData, eraseAll } = await import('../src/gate/privacy.ts')
const { topics } = await import('../src/skills/topics.ts')
const procedure = 'Ordena columnas por encabezado. Revisa tipos numéricos. Conserva filas vacías. Valida sumas parciales. Exporta una tabla legible.'
const md = (name: string, body = procedure) => `---\nname: ${name}\ndescription: Cuando preparo tablas. Ordena columnas.\n---\n# Tabla\n## Cuándo usarla\nCuando preparo tablas.\n## Pasos\n${body}`
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-skills-revalidation-'))
  let app = new App({ dataDir: dir, realMac: false })
  const close = async () => { app.skills.stop(); await app.skills.idle(); app.db.close() }
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }) })
  return { get app() { return app }, dir, async restart() { await close(); app = new App({ dataDir: dir, realMac: false }) } }
}

test('independent revalidation: a merged package and its historical scopes survive database reopening', async t => {
  const f = fixture(t)
  const agent = f.app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['salud', 'familia'] } as any)
  const seed = (name: string, topic: string) => f.app.skills.store.insert({ agentId: agent.id, name, title: 'Tabla', category: null, description: 'Cuando preparo tablas. Ordena columnas.', content: md(name), origin: 'review', sensitiveCategory: topic, declaredTopic: topic })
  const a = seed('origen', 'salud'), b = seed('paraguas', 'familia')
  f.app.skills.store.setFile(a.id, 'references/dato.md', 'ZIRCONIO: procedimiento conservado.')
  const merged = applyOperations({ app: f.app, agent, actor: 'curator', conversationId: null, runId: 'merge', clean: true }, [{ action: 'delete', name: a.name, absorbed_into: b.name }])
  assert.equal(merged.ok, true, merged.text)
  const beforeClose = f.app.skills.store.version(b.id)
  const event = f.app.skills.store.lastEvent(b.id)!
  assert.deepEqual(topics(event.before!.declaredTopic), ['familia'])
  assert.deepEqual(topics(event.after!.declaredTopic), ['familia', 'salud'])
  assert.ok(JSON.stringify(exportData(f.app.db)).includes('ZIRCONIO'))
  await f.restart()
  assert.deepEqual(f.app.skills.store.version(b.id), beforeClose)
  assert.deepEqual(f.app.skills.store.events(b.id).find(x => x.id === event.id), event)
  const restricted = f.app.agents.update(agent.id, { sensitiveOk: ['familia'] })
  for (const name of [a.name, b.name]) assert.doesNotMatch(viewSkill({ app: f.app, agent: restricted, name, conversationId: null, mode: 'turn', clean: true, filePath: 'references/dato.md' }), /ZIRCONIO/)
  const allowed = f.app.agents.update(agent.id, { sensitiveOk: ['familia', 'salud'] })
  assert.match(viewSkill({ app: f.app, agent: allowed, name: a.name, conversationId: null, mode: 'turn', clean: true, filePath: 'references/dato.md' }), /ZIRCONIO/)
})

test('independent revalidation: explicit non-sensitive history remains readable and unknown legacy scope stays distinct', t => {
  const f = fixture(t), app = f.app
  const agent = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake' } as any)
  const context = { app, agent, actor: 'turn' as const, conversationId: null, runId: 'plain-history', clean: true }
  assert.equal(applyOperations(context, [{ action: 'create', name: 'tabla-normal', content: md('tabla-normal') }]).ok, true)
  assert.equal(applyOperations(context, [{ action: 'patch', name: 'tabla-normal', old_string: 'Revisa tipos numéricos.', new_string: 'Revisa tipos numéricos. Conserva la columna RUTILO.' }]).ok, true)
  const skill = app.skills.store.live(agent.id, 'tabla-normal')!, event = app.skills.store.lastEvent(skill.id)!
  const read = () => viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: false, history: true, eventId: event.id })
  assert.match(read(), /RUTILO/, 'known non-sensitive versions do not gain a new cleanliness gate')
  const old = { ...event.before! }; delete old.declaredTopic
  app.db.run('UPDATE skill_events SET before = ? WHERE id = ?', JSON.stringify(old), event.id)
  assert.doesNotMatch(read(), /RUTILO/, 'a missing label must not be interpreted as a historical explicit null')
  assert.match(viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: false }), /RUTILO/, 'uncertain old ledger does not disable the known current package')
})

test('independent revalidation: forgetting reaches merged files, history and saved views; erase discards run identifiers', async t => {
  const f = fixture(t), app = f.app
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'fake' } as any)
  const conversation = app.conversations.create(agent.id)
  const seed = (name: string) => app.skills.store.insert({ agentId: agent.id, name, title: 'Tabla', category: null, description: 'Cuando preparo tablas. Ordena columnas.', content: md(name), origin: 'review', sensitiveCategory: null })
  const a = seed('origen'), b = seed('paraguas')
  const forgotten = 'Para cuadros ZIRCONIO, revisa ocho columnas.'
  app.skills.store.setFile(a.id, 'references/dato.md', forgotten)
  assert.equal(applyOperations({ app, agent, actor: 'curator', conversationId: null, runId: 'merge', clean: true }, [{ action: 'delete', name: a.name, absorbed_into: b.name }]).ok, true)
  const event = app.skills.store.lastEvent(b.id)!
  const history = viewSkill({ app, agent, conversationId: conversation.id, name: b.name, mode: 'turn', clean: true, history: true, eventId: event.id })
  app.conversations.add(conversation.id, { role: 'tool', toolName: 'skill_view', content: history } as any)
  const memory = app.memory.remember({ content: forgotten, kind: 'preference' })
  assert.match(JSON.stringify(exportData(app.db)), /ZIRCONIO/)
  app.memory.forget(memory.id)
  assert.doesNotMatch(JSON.stringify(exportData(app.db)), /ZIRCONIO/)
  applyOperations({ app, agent, actor: 'turn', conversationId: conversation.id, runId: 'undo', clean: true }, [{ action: 'undo', name: b.name, event_id: event.id }])
  assert.doesNotMatch(JSON.stringify(exportData(app.db)), /ZIRCONIO/)
  viewSkill({ app, agent, conversationId: conversation.id, name: b.name, mode: 'turn', clean: true, runId: 'to-erase' })
  const uses = (app.skills.store as any).uses as Map<string, unknown>
  assert.ok(uses.size > 0)
  const archiveGuard = `skills.curator.archiveObservations:${agent.id}`
  app.db.setSetting(archiveGuard, { [a.id]: { at: 100, activity: '2025-01-01T00:00:00.000Z', uses: 1 } })
  await eraseAll(app, { workDir: join(f.dir, 'Trabajo') })
  assert.equal(app.db.setting(archiveGuard, null), null)
  assert.equal(uses.size, 0)
  for (const table of ['skills', 'skill_files', 'skill_events']) assert.equal(app.db.get(`SELECT COUNT(*) AS n FROM ${table}`)!.n, 0)
})
