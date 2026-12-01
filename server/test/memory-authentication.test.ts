import type { Tool } from '../src/tools/types.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { MemoryService, detectSecret, detectStoredSecret } = await import('../src/memory/memory.ts')
const { cleanEpisode, planReflection } = await import('../src/memory/reflect.ts')
const { memorySection, freezeMemory } = await import('../src/memory/snapshot.ts')
const { coreTools } = await import('../src/tools/core.ts')

// All answers and services are invented. No real profile, chat, credential or secret is read by these tests.
const ANSWERS = [
  'Su respuesta a la pregunta de seguridad de Servicio Ficticio «¿Cuál era tu primera mascota?» es «FAKE-ZETA».',
  'Su primera respuesta a la pregunta de seguridad de Servicio Ficticio sobre la ciudad es «FAKE-RUTILO».',
  'My answer to the security question for Example Service "What was your first pet?" is "FAKE-COBALTO".',
  'Her first answer to the security question about her city is FAKE-INDIGO.',
  'Security question: What was your first pet?\nAnswer: FAKE-JADE',
  'Pregunta de seguridad: ¿Cuál fue tu primera ciudad?\nRespuesta: FAKE-AMBAR',
  'Security question answer = FAKE-OPALO',
  'La respuesta de seguridad es «FAKE-AGATA».',
]
const SAFE = [
  'Su primera mascota se llamaba Nube.', 'She was born in Example City.',
  '¿Cuál es la respuesta a la pregunta de seguridad?', 'Security question: What was your first pet?',
  'Su respuesta a la pregunta de seguridad es «».', 'The answer to the security question is "".',
  'No guardes respuestas a preguntas de seguridad.', 'Never store security question answers.',
  'No guardes la respuesta a la pregunta de seguridad: usa el formulario privado.',
  'La pregunta de seguridad está sin responder.',
]

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-authentication-memory-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
  const conversation = app.conversations.create(agent.id)
  t.after(async () => { app.reflection.erased(); app.skills.stop(); app.backups.stop(); await app.skills.idle(); app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  const legacy = (text: string, extra: Record<string, unknown> = {}) => {
    const m = app.memory.remember({ content: `Recuerdo sintético ${app.memory.list({ limit: null }).length} sobre tablas.`, origin: 'user_ui' })
    app.db.update('memories', m.id, { content: text, confidence: 1, ...extra })
    return app.memory.get(m.id)
  }
  return { app, agent, conversation, legacy }
}

test('explicit authentication answers are retention secrets in Spanish and English; ordinary facts and empty questions stay usable', () => {
  for (const text of ANSWERS) {
    assert.ok(detectStoredSecret(text), text)
    assert.equal(detectSecret(text), undefined, 'typing/action detector keeps its existing behavior')
  }
  for (const text of SAFE) assert.equal(detectStoredSecret(text), undefined, text)
})

test('memory writes, evidence, profiles, notes and reflection refuse invented authentication answers', async t => {
  const { app, agent, conversation } = fixture(t)
  const ordinary = app.memory.remember({ content: SAFE[0]! })
  const tool = coreTools.find(x => x.name === 'agent_note')! as Tool<{ note: string }>
  const context = { app, agent, conversationId: conversation.id, runId: 'auth-write', signal: new AbortController().signal, depth: 0, tainted: false } as any
  for (const content of ANSWERS) {
    assert.throws(() => app.memory.remember({ content }), /secretos/)
    assert.throws(() => app.memory.remember({ content: 'Prefiere tablas legibles.', evidence: content }), /secretos/)
    assert.throws(() => app.memory.update(ordinary.id, { content }), /secretos/)
    assert.throws(() => app.memory.setProfile(content), /secretos/)
    await assert.rejects(tool.run({ note: content }, context), /no se anota/)
    const plan = planReflection({ facts: [{ op: 'add', content, evidence: content }], agent_notes: [content, 'Respuestas cortas'] }, { conversationId: conversation.id, kind: 'chat', tainted: false, personTexts: [content], existing: new Map(), taskTitles: [] })
    assert.deepEqual(plan.facts, [])
    assert.deepEqual(plan.notes, ['Respuestas cortas'])
    assert.doesNotMatch(JSON.stringify(cleanEpisode({ title: 'Tabla', summary: [content, SAFE[0]], open_loops: [content] })), /FAKE-/)
  }
  assert.equal(app.memory.get(ordinary.id).content, SAFE[0])
  await tool.run({ note: 'Respuestas cortas' }, context)
  assert.match(app.agents.get(agent.id).notes, /Respuestas cortas/)
})

test('legacy memories stay administrable by ID but never enter recall, pinned rules, essential context or memory tools', async t => {
  const { app, agent, conversation, legacy } = fixture(t)
  const row = legacy(ANSWERS[0]!, { pinned: 1, importance: 5 })
  const rule = legacy(ANSWERS[1]!, { agent_id: agent.id, kind: 'instruction', importance: 5 })
  const sensitive = legacy(ANSWERS[2]!, { sensitivity: 'sensitive', sensitive_category: 'familia', importance: 5 })
  const ordinary = app.memory.remember({ content: SAFE[0]!, importance: 5, origin: 'user_ui' })
  const ids = new Set([row.id, rule.id, sensitive.id])
  assert.ok([row, rule, sensitive].every(m => app.memory.get(m.id).content === m.content))
  assert.ok(app.memory.list({ limit: null }).some(m => m.id === row.id))
  assert.ok(app.memory.core(agent.id).every(m => !ids.has(m.id)))
  assert.ok(app.memory.rules(agent.id).every(m => !ids.has(m.id)))
  assert.ok(app.memory.essentials(agent.id).every(m => !ids.has(m.id)))
  assert.ok((await app.memory.recall('primera mascota pregunta seguridad', agent.id, { remote: false, sensitive: true })).every(m => !ids.has(m.id)))
  const context = { app, agent, conversationId: conversation.id, runId: 'auth-read', signal: new AbortController().signal, depth: 0, tainted: false } as any
  const result = await (coreTools.find(x => x.name === 'memory_search')! as Tool<{ query: string }>).run({ query: 'pregunta seguridad' }, context)
  assert.doesNotMatch(result.content, /FAKE-/)
  assert.ok((await app.memory.recall('primera mascota Nube', agent.id, { remote: false })).some(m => m.id === ordinary.id))
})

test('legacy profile, notebook and cached prefix are filtered for the model while the owner retains the originals', t => {
  const { app, agent, conversation } = fixture(t)
  const profile = `${SAFE[0]}\n${ANSWERS[0]}\n${SAFE[1]}`
  app.db.run('INSERT INTO profile(id, content, version, updated_at) VALUES (1, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET content=excluded.content', profile, new Date().toISOString())
  app.db.run('UPDATE agents SET notes = ? WHERE id = ?', `${SAFE[6]}\n${ANSWERS[4]}`, agent.id)
  const current = app.agents.get(agent.id)
  assert.doesNotMatch(memorySection(app, current).text, /FAKE-/)
  assert.match(memorySection(app, current).text, /Nube/)
  const frozen = freezeMemory(app, conversation, current, [], new Date().toISOString())
  const raw = JSON.parse(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', conversation.id)!.memory_snapshot)
  raw.text += `\n${ANSWERS[1]}`; raw.live = raw.text
  app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify(raw), conversation.id)
  const reused = freezeMemory(app, conversation, current, [], new Date().toISOString())
  assert.doesNotMatch(JSON.stringify(reused), /FAKE-/)
  assert.match(reused.text, /Nube/)
  assert.equal(app.memory.profile().content, profile)
  assert.match(app.agents.get(agent.id).notes, /FAKE-JADE/)
  assert.ok(frozen.text)
})

test('legacy authentication answers are never embedded and cannot starve later eligible rows', async t => {
  const { app, legacy } = fixture(t)
  const blocked = ANSWERS.map(text => legacy(text))
  const ordinary = app.memory.remember({ content: SAFE[0]!, origin: 'user_ui' })
  const sent: string[][] = []
  const service = new MemoryService(app.db, async () => ({ model: 'fixture/vector', embed: async texts => { sent.push(texts); return texts.map(() => new Float32Array([1, 0])) } }))
  assert.equal(await service.embedPending(1), 1)
  assert.deepEqual(sent, [[ordinary.content]])
  for (const m of blocked) {
    assert.equal(app.db.get<{ embedding: unknown }>('SELECT embedding FROM memories WHERE id = ?', m.id)!.embedding, null)
    assert.equal(app.memory.get(m.id).content, m.content)
  }
})

test('a legacy vector cannot return an authentication answer, and an explicit answer query is not sent to an embedder', async t => {
  const { app, agent, legacy } = fixture(t)
  const m = legacy(ANSWERS[0]!, { embedding: new Uint8Array(new Float32Array([1, 0]).buffer), embedding_model: 'fixture/vector' })
  const sent: string[] = []
  const service = new MemoryService(app.db, async () => ({ model: 'fixture/vector', embed: async texts => { sent.push(...texts); return texts.map(() => new Float32Array([1, 0])) } }))
  assert.ok((await service.recall('pregunta de seguridad primera mascota', agent.id)).every(x => x.id !== m.id))
  sent.length = 0
  await service.find(ANSWERS[0]!, agent.id)
  assert.deepEqual(sent, [])
})

test('legacy derived chat context and summaries are filtered without deleting or changing original human messages', t => {
  const { app, agent, conversation } = fixture(t)
  const human = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: ANSWERS[0]!, context: `${SAFE[0]}\n${ANSWERS[1]}` })
  app.conversations.update(conversation.id, { summary: `${SAFE[1]}\n${ANSWERS[2]}` })
  const history = app.conversations.history(app.conversations.get(conversation.id), false)
  assert.ok(history.some(m => m.content.includes(ANSWERS[0]!)), 'human words remain available to their conversation')
  assert.doesNotMatch(JSON.stringify(history), /FAKE-RUTILO|FAKE-COBALTO/)
  assert.match(JSON.stringify(history), /Nube|Example City/)
  assert.equal(app.conversations.messages(conversation.id).find(m => m.id === human.id)!.content, ANSWERS[0])
  assert.match(app.conversations.get(conversation.id).summary, /FAKE-COBALTO/)
  assert.ok(agent.id)
})

test('derived learning windows retain authentication context across cursors and keep later instructions', async t => {
  const { app, agent, conversation } = fixture(t)
  const q = app.conversations.add(conversation.id, { role: 'assistant', source: 'agent', content: 'Dime la respuesta a tu pregunta de seguridad sobre tu mascota.' })
  const answer = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: 'FAKE-RESPUESTA\nAhora organiza una tabla con encabezados.' })
  app.conversations.update(conversation.id, { reflectedUntil: q.seq, summaryUntil: q.seq })
  let prompt = ''
  ;(app.reflection as unknown as { complete: (agent: unknown, system: string, user: string) => Promise<string> }).complete = async (_agent, _system, user) => { prompt = user; return '{}' }
  await app.reflection.reflect(conversation.id)
  assert.ok(prompt, 'actual reflection invokes the fake model for the later instruction')
  assert.doesNotMatch(prompt, /FAKE-RESPUESTA/)
  assert.match(prompt, /encabezados/)
  const c = app.conversations.get(conversation.id)
  const { redactedTranscript, reviewCursor } = await import('../src/skills/review.ts')
  const guarded = redactedTranscript(app, c, agent, 0)
  assert.doesNotMatch(guarded + reviewCursor(app, c.id, q.seq), /FAKE-RESPUESTA/)
  assert.match(guarded, /encabezados/)
  const learning = app.conversations.history(c, false, Infinity, undefined, true)
  assert.doesNotMatch(JSON.stringify(learning), /FAKE-RESPUESTA/)
  assert.match(JSON.stringify(learning), /encabezados/)
  assert.match(JSON.stringify(app.conversations.history(c, false)), /FAKE-RESPUESTA/, 'ordinary human chat is not rewritten')
  const next = app.conversations.create(agent.id)
  const { recallContinuity } = await import('../src/memory/continuity.ts')
  const continuation = recallContinuity(app, { agentId: agent.id, conversationId: next.id, sourceId: c.id, query: 'continúa', clean: true })
  assert.doesNotMatch(JSON.stringify(continuation), /FAKE-RESPUESTA/)
  assert.match(JSON.stringify(continuation), /encabezados/)
  assert.equal(app.conversations.message(answer.id)!.content, answer.content)
})

test('sealed refusal to an authentication question remains a human decision', async t => {
  const { app, agent, conversation } = fixture(t)
  const { createAsk } = await import('../src/services/attention.ts')
  const { closeAskWithHumanMessage } = await import('../src/services/ask-decisions.ts')
  const { recallDecisions } = await import('../src/memory/decisions.ts')
  const question = 'Dime la respuesta a tu pregunta de seguridad.'
  const ask = createAsk(app, { agentId: agent.id, conversationId: conversation.id, originConversationId: conversation.id, question, options: [{ label: 'Escribir', then: 'Espera.' }, { label: 'Cancelar', then: 'Cancela.' }], origin: 'chat', tainted: false, foreground: true }).ask
  const answer = 'No quiero responder. Cancela la recuperación de la cuenta.'
  const human = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: answer })
  closeAskWithHumanMessage(app, ask.id, human.id)
  const next = app.conversations.create(agent.id)
  assert.equal(recallDecisions(app, { agentId: agent.id, conversationId: next.id, sourceId: conversation.id, query: 'cuenta', clean: true })[0]!.answer, answer)
})

test('legacy skill purpose embeddings use sanitized copies without changing the package', async t => {
  const { app, agent } = fixture(t)
  const { purposeText } = await import('../src/skills/similar.ts')
  app.agents.update(agent.id, { provider: 'deepseek' })
  const skill = { name: 'tablas', description: `Ordena columnas.\n${ANSWERS[0]}`, body: `## Cuándo usarla\n${ANSWERS[4]}\nPara ordenar columnas.\n## Pasos\nOrdenar.` }
  const purpose = purposeText(skill)
  assert.doesNotMatch(purpose, /FAKE-/)
  assert.match(purpose, /ordenar columnas/)
  const sent: string[][] = []
  app.skills.vectors.override = async () => ({ model: 'fake-purpose', embed: async texts => { sent.push(texts); return texts.map(() => new Float32Array([1, 0])) } })
  await app.skills.vectors.vectors(agent.id, [purpose, `Filas.\n${ANSWERS[7]}`])
  assert.equal(sent.length, 1)
  assert.doesNotMatch(JSON.stringify(sent), /FAKE-/)
  assert.match(skill.body, /FAKE-JADE/, 'stored/imported source is unchanged')
})

test('skill read hashes stay internal and a hidden change can be reread and improved autonomously', async t => {
  const { app, agent, conversation } = fixture(t)
  const { skillTools } = await import('../src/skills/tools.ts')
  const { toolResultMessage } = await import('../src/tools/types.ts')
  const md = (body: string) => `---\nname: tabla-sana\ndescription: Cuando ordeno tablas. Comprueba columnas.\n---\n# Tabla\n## Pasos\n${body}`
  const skill = app.skills.store.insert({ agentId: agent.id, name: 'tabla-sana', title: 'Tabla', category: null, description: 'Cuando ordeno tablas. Comprueba columnas.', content: md(`Comprueba columnas.\n${ANSWERS[0]}`), origin: 'review', sensitiveCategory: null })
  const ctx = { app, agent, conversationId: conversation.id, runId: 'sanitized-reread', signal: new AbortController().signal, depth: 0, tainted: false }
  const view = skillTools.find(x => x.name === 'skill_view')!
  const first = await view.run({ name: skill.name }, ctx)
  assert.ok(first.skillRead)
  const call = { id: 'read-one', name: 'skill_view', arguments: JSON.stringify({ name: skill.name }) }
  app.conversations.add(conversation.id, { role: 'assistant', source: 'agent', content: '', toolCalls: [call] })
  app.conversations.add(conversation.id, { role: 'tool', source: 'agent', toolName: 'skill_view', toolCallId: call.id, ...toolResultMessage(first) })
  const replay = JSON.stringify(app.conversations.history(app.conversations.get(conversation.id), false))
  assert.doesNotMatch(replay, /skillRead|FAKE-ZETA/)
  assert.ok(!replay.includes(first.skillRead!.hash))
  app.db.run('UPDATE skills SET content=? WHERE id=?', skill.content.replace('FAKE-ZETA', 'FAKE-OTRA'), skill.id)
  const second = await view.run({ name: skill.name }, ctx)
  assert.match(second.content, /<habilidad/, 'hidden-only changes force a real reread, not an already-loaded shortcut')
  assert.doesNotMatch(second.content, /FAKE-/)
  app.conversations.add(conversation.id, { role: 'tool', source: 'agent', toolName: 'skill_view', ...toolResultMessage(second) })
  const revised = md('Comprueba columnas.\nValida encabezados.')
  await skillTools.find(x => x.name === 'skill_manage')!.run({ operations: [{ action: 'patch', name: skill.name, content: revised }] }, ctx)
  assert.equal(app.skills.store.get(skill.id)!.content, revised)
})
