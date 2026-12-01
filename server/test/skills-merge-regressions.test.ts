import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, posix } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { applyOperations } = await import('../src/skills/manage.ts')
const { viewSkill } = await import('../src/skills/tools.ts')
const { parseMergeNote } = await import('../src/skills/package.ts')
const { mergePackage } = await import('../src/skills/package.ts')
const { topics } = await import('../src/skills/topics.ts')
const { bus } = await import('../src/bus.ts')
const procedure = 'Ordena columnas por encabezado. Revisa tipos numéricos. Conserva filas vacías. Valida sumas parciales. Exporta una tabla legible.'
const md = (name: string, body = procedure) => `---\nname: ${name}\ndescription: Cuando preparo tablas. Ordena columnas.\n---\n# Tabla\n## Cuándo usarla\nCuando preparo tablas.\n## Pasos\n${body}`
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-independent-skills-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'fake', reasoning: 'off' } as any)
  const conversation = app.conversations.create(agent.id)
  t.after(async () => { app.skills.stop(); await app.skills.idle(); app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  const seed = (name: string, extra: Record<string, unknown> = {}) => app.skills.store.insert({ agentId: agent.id, name, title: 'Tabla', category: null, description: 'Cuando preparo tablas. Ordena columnas.', content: md(name), origin: 'review', sensitiveCategory: null, ...extra } as any)
  const merge = (source: string, target: string) => applyOperations({ app, actor: 'curator', agent, conversationId: null, runId: 'review', clean: true }, [{ action: 'delete', name: source, absorbed_into: target }])
  return { app, agent, conversation, seed, merge }
}

test('independent: an allocated collision name never overwrites another source file', t => {
  const { app, seed, merge } = fixture(t)
  const a = seed('origen'), b = seed('paraguas')
  const path = 'references/detalles.md', material = 'Material de la primera referencia: ZETA.'
  const hash = createHash('sha256').update(`${a.name}|${path}|${material}`).digest('hex').slice(0, 10)
  const occupied = `references/${a.name}-detalles-${hash}.md`
  app.skills.store.setFile(a.id, path, material)
  app.skills.store.setFile(a.id, occupied, 'Material independiente que ya tiene nombre generado: RUTILO.')
  app.skills.store.setFile(b.id, path, 'Material original del destino: COBALTO.')
  const result = merge(a.name, b.name)
  assert.equal(result.ok, true, result.text)
  const note = parseMergeNote(app.skills.store.lastEvent(a.id)!.note)
  assert.notEqual(note.files![path], note.files![occupied], 'each distinct source file needs its own target')
  const values = app.skills.store.files(b.id).map(x => x.content)
  assert.ok(values.includes(material))
  assert.ok(values.includes('Material independiente que ya tiene nombre generado: RUTILO.'))
  assert.equal(app.skills.store.file(b.id, path), 'Material original del destino: COBALTO.')
})

test('independent: a sibling relative link keeps pointing to the source material after a collision', t => {
  const { app, seed, merge } = fixture(t)
  const a = seed('origen'), b = seed('paraguas')
  app.skills.store.setFile(a.id, 'references/entrada.md', 'Consulta [detalles](detalles.md) para continuar.')
  app.skills.store.setFile(a.id, 'references/detalles.md', 'Contenido propio de la fuente: ZETA.')
  app.skills.store.setFile(b.id, 'references/detalles.md', 'Contenido diferente del destino: COBALTO.')
  const result = merge(a.name, b.name)
  assert.equal(result.ok, true, result.text)
  const note = parseMergeNote(app.skills.store.lastEvent(a.id)!.note)
  const entryPath = note.files!['references/entrada.md']!
  const entry = app.skills.store.file(b.id, entryPath)!
  const href = /\[detalles\]\(([^)]+)\)/.exec(entry)![1]!
  const resolved = posix.normalize(posix.join(posix.dirname(entryPath), href))
  assert.equal(app.skills.store.file(b.id, resolved), 'Contenido propio de la fuente: ZETA.', 'a valid relative link must not silently select another procedure')
})

test('independent: consolidation preserves an explicitly declared sensitive topic without lexical hints', t => {
  const { app, agent, seed, merge } = fixture(t)
  const a = seed('origen', { declaredTopic: 'salud', sensitiveCategory: 'salud' }), b = seed('paraguas')
  app.skills.store.setFile(a.id, 'references/umbral.md', 'Si se superan cuatro puntos, aplica el procedimiento ZETA.')
  assert.match(viewSkill({ app, agent, conversationId: null, name: a.name, filePath: 'references/umbral.md', mode: 'turn', clean: false }), /tema delicado/)
  const result = merge(a.name, b.name)
  assert.equal(result.ok, true, result.text)
  assert.match(viewSkill({ app, agent, conversationId: null, name: b.name, filePath: 'references/umbral.md', mode: 'turn', clean: false }), /tema delicado/, 'moving bytes cannot remove their declared privacy classification')
})

test('independent: interleaving two runs counts one operational use per run', t => {
  const { app, agent, conversation, seed } = fixture(t)
  const skill = seed('tabla-uso')
  const second = app.conversations.create(agent.id)
  for (const [runId, conversationId] of [['run-a', conversation.id], ['run-b', second.id], ['run-a', conversation.id]]) {
    const content = viewSkill({ app, agent, conversationId, name: skill.name, mode: 'turn', clean: true, runId })
    app.conversations.add(conversationId, { role: 'tool', toolName: 'skill_view', content } as any)
  }
  assert.equal(app.skills.store.get(skill.id)!.useCount, 2)
})

test('independent: historical declared topics are checked after the agent loses that access', t => {
  const { app } = fixture(t)
  let specialist = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['salud', 'familia'] } as any)
  const context = () => ({ app, actor: 'turn' as const, agent: specialist, conversationId: null, runId: 'history', clean: true })
  const source = md('tabla-versionada', `${procedure}\nProcedimiento personal ZETA: al llegar a cuatro puntos, cambia de nivel.`)
  const created = applyOperations(context(), [{ action: 'create', name: 'tabla-versionada', content: source, sensitive_topic: 'salud' }])
  assert.equal(created.ok, true, created.text)
  const patched = applyOperations(context(), [{ action: 'patch', name: 'tabla-versionada', old_string: 'Procedimiento personal ZETA: al llegar a cuatro puntos, cambia de nivel.', new_string: 'Procedimiento RUTILO: ordena la agenda por columnas.', sensitive_topic: 'familia' }])
  assert.equal(patched.ok, true, patched.text)
  const skill = app.skills.store.live(specialist.id, 'tabla-versionada')!
  const event = app.skills.store.lastEvent(skill.id)!
  specialist = app.agents.update(specialist.id, { sensitiveOk: ['familia'] })
  const loaded = viewSkill({ app, agent: specialist, conversationId: null, name: skill.name, mode: 'turn', clean: true, history: true, eventId: event.id })
  assert.doesNotMatch(loaded, /ZETA/, 'the old health version must not be reclassified as family using current metadata')
})

test('independent: undo cannot restore an older declared topic after access was withdrawn', t => {
  const { app } = fixture(t)
  let specialist = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['salud', 'familia'] } as any)
  const context = () => ({ app, actor: 'turn' as const, agent: specialist, conversationId: null, runId: 'undo-history', clean: true })
  assert.equal(applyOperations(context(), [{ action: 'create', name: 'tabla-versionada', content: md('tabla-versionada', `${procedure}\nProcedimiento personal ZETA: al llegar a cuatro puntos, cambia de nivel.`), sensitive_topic: 'salud' }]).ok, true)
  assert.equal(applyOperations(context(), [{ action: 'patch', name: 'tabla-versionada', old_string: 'Procedimiento personal ZETA: al llegar a cuatro puntos, cambia de nivel.', new_string: 'Procedimiento RUTILO: ordena la agenda por columnas.', sensitive_topic: 'familia' }]).ok, true)
  const skill = app.skills.store.live(specialist.id, 'tabla-versionada')!
  const event = app.skills.store.lastEvent(skill.id)!
  specialist = app.agents.update(specialist.id, { sensitiveOk: ['familia'] })
  applyOperations(context(), [{ action: 'undo', name: skill.name, event_id: event.id }])
  assert.doesNotMatch(viewSkill({ app, agent: specialist, conversationId: null, name: skill.name, mode: 'turn', clean: true }), /ZETA/, 'undo must not revive inaccessible older content under the new declared topic')
})

test('independent: source headings that change procedure meaning survive consolidation', t => {
  const { app, seed, merge } = fixture(t)
  const source = seed('origen', { content: md('origen', `${procedure}\n## No hacer\nElimina la columna ZETA.`) })
  const target = seed('paraguas', { content: md('paraguas', `${procedure}\n## Pasos adicionales\nElimina la columna ZETA.`) })
  const result = merge(source.name, target.name)
  assert.equal(result.ok, true, result.text)
  assert.match(app.skills.store.text(target.id), /## No hacer\nElimina la columna ZETA\./, 'matching isolated lines do not imply that their surrounding instructions are represented')
})

test('package references resolve from their original and final files, retaining fragments and external URLs', () => {
  const source = { content: md('origen', `${procedure}\n[entrada](references/entrada.md#pasos)`), files: {
    'references/entrada.md': '[uno](./detalles.md#pasos) [dos](../templates/detalles.md?modo=tabla)\n[tres]: <detalles.md>\nLee `references/detalles.md`.\n[externo](https://example.invalid/references/detalles.md)\n[consulta](https://example.invalid/?file=references/detalles.md)\n[raíz](/references/detalles.md)\n[original](../SKILL.md#pasos)',
    'references/detalles.md': 'ZETA', 'templates/detalles.md': 'RUTILO',
  } }
  const destination = { content: md('paraguas'), files: { 'references/detalles.md': 'COBALTO', 'templates/detalles.md': 'COBRE' } }
  const result = mergePackage('origen', source, destination)
  const entryPath = result.paths['references/entrada.md']!
  const entry = result.version.files[entryPath]!
  const resolve = (reference: string) => posix.normalize(posix.join(posix.dirname(entryPath), reference.replace(/[?#].*$/, '')))
  assert.equal(result.version.files[resolve(/\[uno\]\(([^)]+)\)/.exec(entry)![1]!)], 'ZETA')
  assert.equal(result.version.files[resolve(/\[dos\]\(([^)]+)\)/.exec(entry)![1]!)], 'RUTILO')
  assert.equal(result.version.files[resolve(/\[tres\]: <([^>]+)>/.exec(entry)![1]!)], 'ZETA')
  assert.match(entry, /#pasos/)
  assert.match(entry, /\?modo=tabla/)
  assert.ok(entry.includes('[externo](https://example.invalid/references/detalles.md)'))
  assert.ok(entry.includes('[consulta](https://example.invalid/?file=references/detalles.md)'))
  assert.ok(entry.includes('[raíz](/references/detalles.md)'))
  const bodyPath = resolve(/\[original\]\(([^)]+)\)/.exec(entry)![1]!)
  const body = result.version.files[bodyPath]!
  const forward = /\[entrada\]\(([^)]+)\)/.exec(body)![1]!.replace(/#.*$/, '')
  assert.equal(posix.normalize(posix.join(posix.dirname(bodyPath), forward)), entryPath)
  assert.deepEqual(mergePackage('origen', source, destination), result)
})

test('identical cyclic resources split to a stable, fully resolvable source package', () => {
  const source = { content: md('origen'), files: {
    'references/uno.md': '[dos](dos.md)', 'references/dos.md': '[uno](uno.md) [dato](dato.md)', 'references/dato.md': 'ZETA',
  } }
  const destination = { content: md('paraguas'), files: { ...source.files, 'references/dato.md': 'COBALTO' } }
  const result = mergePackage('origen', source, destination)
  for (const original of ['references/uno.md', 'references/dos.md']) {
    const moved = result.paths[original]!
    assert.notEqual(moved, original)
    const links = [...result.version.files[moved]!.matchAll(/\]\(([^)]+)\)/g)]
    for (const link of links) {
      const target = posix.normalize(posix.join(posix.dirname(moved), link[1]!))
      assert.ok(Object.values(result.paths).includes(target))
    }
  }
  for (const [path, content] of Object.entries(destination.files)) assert.equal(result.version.files[path], content)
})

test('an external URL does not swallow the adjacent local Markdown reference', () => {
  const source = { content: md('origen'), files: { 'references/entrada.md': '[externo](https://example.invalid/)[local](dato.md)', 'references/dato.md': 'ZETA' } }
  const destination = { content: md('paraguas'), files: { 'references/dato.md': 'COBALTO' } }
  const result = mergePackage('origen', source, destination)
  const entryPath = result.paths['references/entrada.md']!
  const entry = result.version.files[entryPath]!
  assert.ok(entry.includes('[externo](https://example.invalid/)'))
  const href = /\[local\]\(([^)]+)\)/.exec(entry)![1]!
  assert.equal(result.version.files[posix.normalize(posix.join(posix.dirname(entryPath), href))], 'ZETA')
})

test('consolidation and paired undo preserve every declared topic without preventing an authorized merge', t => {
  const { app, seed } = fixture(t)
  let agent = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['salud', 'familia'] } as any)
  const source = seed('origen', { agentId: agent.id, declaredTopic: 'salud', sensitiveCategory: 'salud' })
  const target = seed('paraguas', { agentId: agent.id, declaredTopic: 'familia', sensitiveCategory: 'familia' })
  app.skills.store.setFile(source.id, 'references/dato.md', 'ZETA')
  const context = (actor: 'curator' | 'turn') => ({ app, actor, agent, conversationId: null, runId: 'merge-topics', clean: true })
  const merged = applyOperations(context('curator'), [{ action: 'delete', name: source.name, absorbed_into: target.name }])
  assert.equal(merged.ok, true, merged.text)
  const event = app.skills.store.lastEvent(source.id)!
  assert.deepEqual(topics(app.skills.store.get(target.id)!.declaredTopic).sort(), ['familia', 'salud'])
  const view = () => viewSkill({ app, agent, conversationId: null, name: target.name, mode: 'turn', clean: true, filePath: 'references/dato.md' })
  assert.match(view(), /ZETA/)
  agent = app.agents.update(agent.id, { sensitiveOk: ['familia'] })
  assert.doesNotMatch(view(), /ZETA/)
  assert.equal(applyOperations(context('turn'), [{ action: 'undo', name: source.name, event_id: event.id }]).ok, false)
  assert.equal(app.skills.store.get(source.id)!.state, 'archived')
  agent = app.agents.update(agent.id, { sensitiveOk: ['salud', 'familia'] })
  const undone = applyOperations(context('turn'), [{ action: 'undo', name: source.name, event_id: event.id }])
  assert.equal(undone.ok, true, undone.text)
  assert.equal(app.skills.store.get(target.id)!.declaredTopic, 'familia')
  assert.equal(app.skills.store.get(source.id)!.declaredTopic, 'salud')
  assert.equal(app.skills.store.get(source.id)!.state, 'active')
})

test('write_file snapshots its old classification and undo restores that classification with its bytes', t => {
  const { app } = fixture(t)
  const agent = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['salud', 'familia'] } as any)
  const context = { app, actor: 'turn' as const, agent, conversationId: null, runId: 'versions', clean: true }
  assert.equal(applyOperations(context, [{ action: 'create', name: 'tabla-versiones', content: md('tabla-versiones'), sensitive_topic: 'salud' }]).ok, true)
  const skill = app.skills.store.live(agent.id, 'tabla-versiones')!
  assert.equal(applyOperations(context, [{ action: 'write_file', name: skill.name, file_path: 'references/dato.md', file_content: 'RUTILO', sensitive_topic: 'familia' }]).ok, true)
  const event = app.skills.store.lastEvent(skill.id)!
  assert.equal(event.before!.declaredTopic, 'salud')
  assert.equal(event.before!.sensitiveCategory, 'salud')
  assert.equal(event.after!.declaredTopic, 'familia')
  assert.equal(event.after!.sensitiveCategory, 'familia')
  const undone = applyOperations(context, [{ action: 'undo', name: skill.name, event_id: event.id }])
  assert.equal(undone.ok, true, undone.text)
  assert.equal(app.skills.store.get(skill.id)!.declaredTopic, 'salud')
  assert.equal(app.skills.store.file(skill.id, 'references/dato.md'), undefined)
})

test('partial undo preserves the topic and bytes of unrelated concurrent material', t => {
  const { app, agent } = fixture(t)
  const context = { app, actor: 'turn' as const, agent, conversationId: null, runId: 'concurrent-topics', clean: true }
  assert.equal(applyOperations(context, [{ action: 'create', name: 'tabla-versiones', content: md('tabla-versiones', `${procedure}\nZETA`), sensitive_topic: 'salud' }]).ok, true)
  const skill = app.skills.store.live(agent.id, 'tabla-versiones')!
  assert.equal(applyOperations(context, [{ action: 'patch', name: skill.name, old_string: 'ZETA', new_string: 'RUTILO', sensitive_topic: 'familia' }]).ok, true)
  const event = app.skills.store.lastEvent(skill.id)!
  assert.equal(applyOperations(context, [{ action: 'write_file', name: skill.name, file_path: 'references/nuevo.md', file_content: 'COBALTO' }]).ok, true)
  const undone = applyOperations(context, [{ action: 'undo', name: skill.name, event_id: event.id }])
  assert.equal(undone.ok, true, undone.text)
  assert.match(app.skills.store.get(skill.id)!.content, /ZETA/)
  assert.equal(app.skills.store.file(skill.id, 'references/nuevo.md'), 'COBALTO')
  assert.deepEqual(topics(app.skills.store.get(skill.id)!.declaredTopic).sort(), ['familia', 'salud'])
})

test('legacy versions never borrow the current classification; current reads remain available', t => {
  const { app, seed } = fixture(t)
  const agent = app.agents.create({ template: 'research', provider: 'deepseek', model: 'fake', sensitiveOk: ['familia'] } as any)
  const skill = seed('tabla-legacy', { agentId: agent.id, declaredTopic: 'familia', sensitiveCategory: 'familia', content: md('tabla-legacy', `${procedure}\nRUTILO`) })
  const event = app.skills.store.event({ skill, actor: 'turn', action: 'patch', before: { content: md(skill.name, `${procedure}\nZETA`), files: {} }, after: { content: skill.content, files: {} } })
  const view = (history: boolean) => viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: true, history, ...(history ? { eventId: event } : {}) })
  assert.match(view(false), /RUTILO/)
  assert.doesNotMatch(view(true), /ZETA/)
  const before = app.skills.store.version(skill.id)
  const undo = applyOperations({ app, agent, actor: 'turn', conversationId: null, runId: 'legacy', clean: true }, [{ action: 'undo', name: skill.name, event_id: event }])
  assert.equal(undo.code, 'history_scope')
  assert.deepEqual(app.skills.store.version(skill.id), before)
})

test('undo keeps a later classification change even when the remaining bytes match the old version', t => {
  const { app, agent } = fixture(t)
  const context = { app, actor: 'turn' as const, agent, conversationId: null, runId: 'concurrent-label', clean: true }
  assert.equal(applyOperations(context, [{ action: 'create', name: 'tabla-etiquetas', content: md('tabla-etiquetas', `${procedure}\nZETA`), sensitive_topic: 'salud' }]).ok, true)
  const skill = app.skills.store.live(agent.id, 'tabla-etiquetas')!
  assert.equal(applyOperations(context, [{ action: 'patch', name: skill.name, old_string: 'ZETA', new_string: 'RUTILO' }]).ok, true)
  const event = app.skills.store.lastEvent(skill.id)!
  const readMarks = new Map<string, string>()
  viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'loop', clean: true, readMarks })
  const reclassified = applyOperations({ ...context, readMarks }, [{ action: 'patch', name: skill.name, content: app.skills.store.get(skill.id)!.content, sensitive_topic: 'familia' }])
  assert.equal(reclassified.ok, true, reclassified.text)
  const result = applyOperations(context, [{ action: 'undo', name: skill.name, event_id: event.id }])
  assert.equal(result.ok, true, result.text)
  assert.match(app.skills.store.get(skill.id)!.content, /ZETA/)
  assert.deepEqual(topics(app.skills.store.get(skill.id)!.declaredTopic).sort(), ['familia', 'salud'])
})

test('legacy history remains recoverable in the existing clean principal context and retains unknown scope', t => {
  const { app, agent, seed } = fixture(t)
  const skill = seed('tabla-legacy', { content: md('tabla-legacy', `${procedure}\nRUTILO`) })
  const event = app.skills.store.event({ skill, actor: 'turn', action: 'patch', before: { content: md(skill.name, `${procedure}\nZETA`), files: {} }, after: { content: skill.content, files: {} } })
  assert.match(viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: true, history: true, eventId: event }), /ZETA/)
  assert.doesNotMatch(viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: false, history: true, eventId: event }), /ZETA/)
  const undone = applyOperations({ app, agent, actor: 'turn', conversationId: null, runId: 'legacy', clean: true }, [{ action: 'undo', name: skill.name, event_id: event }])
  assert.equal(undone.ok, true, undone.text)
  assert.equal(app.skills.store.get(skill.id)!.declaredTopic, 'otro')
  assert.match(viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: true }), /ZETA/)
  assert.doesNotMatch(viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: false }), /ZETA/)
})

test('run usage identifiers are discarded on completion, forgetting, erasure and shutdown', t => {
  const { app, agent, seed } = fixture(t)
  const skill = seed('tabla-uso')
  const uses = (app.skills.store as unknown as { uses: Map<string, { agentId: string; skills: Set<string> }> }).uses
  const view = (runId: string, uncounted = false) => viewSkill({ app, agent, conversationId: null, name: skill.name, mode: 'turn', clean: true, runId, uncounted })
  view('a'); view('b'); view('a')
  assert.equal(app.skills.store.get(skill.id)!.useCount, 2)
  assert.equal(uses.size, 2)
  view('private', true)
  assert.equal(uses.has('private'), false)
  bus.publish({ type: 'run.finished', runId: 'a', agentId: agent.id })
  assert.equal(uses.has('a'), false)
  view('c')
  assert.equal(app.skills.store.get(skill.id)!.useCount, 3)
  app.skills.forgotten(); assert.equal(uses.size, 0)
  view('d'); app.skills.erased(); assert.equal(uses.size, 0)
  view('e'); app.skills.agentGone(agent.id); assert.equal(uses.size, 0)
  view('f'); app.skills.stop(); assert.equal(uses.size, 0)
})
