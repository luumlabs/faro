import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { MemoryService, detectStoredSecret, detectSecret } = await import('../src/memory/memory.ts')
const { memorySection, freezeMemory, readSnapshot, skillsSection } = await import('../src/memory/snapshot.ts')
const { recallContinuity } = await import('../src/memory/continuity.ts')
const { chunkTranscript, cleanEpisode, planReflection } = await import('../src/memory/reflect.ts')
const { compactionTranscript } = await import('../src/memory/results.ts')
const { applyOperations } = await import('../src/skills/manage.ts')
const { viewSkill, listText, skillTools } = await import('../src/skills/tools.ts')
const { toolResultMessage } = await import('../src/tools/types.ts')
const { toBlob } = await import('../src/memory/embeddings.ts')
const secrets = [
  { lang: 'ES', value: 'ORQUIDEAFAKE', text: 'Mi respuesta de seguridad es «ORQUIDEAFAKE».', query: 'respuesta seguridad' },
  { lang: 'EN', value: 'SAPPHIREFAKE', text: 'My security answer is "SAPPHIREFAKE".', query: 'security answer' },
]
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: Cuando preparo tablas. Ordena columnas.\n---\n# Tabla\n## Pasos\n${body}`
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-auth-independent-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'fake', reasoning: 'off' } as any)
  const conversation = app.conversations.create(agent.id)
  t.after(async () => { app.skills.stop(); await app.skills.idle(); app.reflection.erased(); if (app.db.raw.isOpen) app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { app, agent, conversation }
}
function legacyMemory(app: InstanceType<typeof App>, text: string) {
  const memory = app.memory.remember({ content: 'Fixture temporal de columnas', kind: 'fact', importance: 5 })
  app.db.run('UPDATE memories SET content = ?, pinned = 1 WHERE id = ?', text, memory.id)
  return memory.id
}
function legacySkill(app: InstanceType<typeof App>, agent: any, text: string) {
  return app.skills.store.insert({ agentId: agent.id, name: 'tabla-fixture', title: 'Tabla', category: null, description: 'Cuando preparo tablas. Ordena columnas.', content: md('tabla-fixture', `Ordena columnas.\n${text}`), origin: 'review', sensitiveCategory: null })
}
function noAnswer(value: unknown, secret: string) { assert.ok(!JSON.stringify(value).includes(secret), 'the model-facing value must not include the synthetic authentication answer') }

for (const sample of secrets) {
  test(`auth ${sample.lang}: retention recognises the answer without extending action/type detection`, () => {
    assert.equal(detectSecret(sample.text), undefined, 'no new action or typing barrier')
    assert.ok(detectStoredSecret(sample.text), 'an authentication answer is unsuitable for durable model memory')
  })
  test(`auth ${sample.lang}: ordinary memory writes do not retain an answer`, t => {
    const { app } = fixture(t)
    assert.throws(() => app.memory.remember({ content: sample.text, kind: 'fact' }))
  })
  for (const surface of ['recall', 'find', 'core', 'profile', 'notebook', 'frozen-snapshot', 'episodes', 'continuity', 'reflection-input', 'reflection-output', 'compaction-input', 'compaction-output', 'skill-write', 'skill-view', 'skill-history', 'skill-index'] as const) {
    test(`auth ${sample.lang}: ${surface} excludes legacy answers while originals remain accessible`, async t => {
      const { app, agent, conversation } = fixture(t)
      const original = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: `${sample.text}\nPrefiero las tablas con encabezados.` })
      const checkOriginal = () => assert.equal(app.conversations.message(original.id)!.content, original.content)
      let result: unknown
      if (surface === 'recall' || surface === 'find' || surface === 'core') {
        const id = legacyMemory(app, sample.text)
        if (surface === 'recall') result = await app.memory.recall(sample.query, agent.id, { remote: false })
        if (surface === 'find') result = await app.memory.find(sample.query, agent.id, 10, undefined, { remote: false })
        if (surface === 'core') result = app.memory.core(agent.id)
        assert.equal(app.memory.get(id).content, sample.text)
        assert.equal(app.memory.list({ limit: null }).find(x => x.id === id)!.content, sample.text, 'owner list remains raw and addressable')
        assert.equal((await app.memory.find(sample.query, undefined, 10, undefined, { remote: false })).find(x => x.id === id)!.content, sample.text, 'owner search remains raw and addressable')
      } else if (surface === 'profile') {
        app.memory.setProfile('## Preferencias\nPrefiere tablas.')
        app.db.run("UPDATE profile SET content = ? WHERE id = 1", `## Preferencias\nPrefiere tablas.\n${sample.text}`)
        result = memorySection(app, agent).text
        assert.match(app.memory.profile().content, new RegExp(sample.value), 'owner profile retains source bytes')
      } else if (surface === 'notebook') {
        app.agents.update(agent.id, { notes: `Usa encabezados claros.\n${sample.text}` })
        result = memorySection(app, app.agents.get(agent.id)).text
        assert.match(app.agents.get(agent.id).notes, new RegExp(sample.value))
      } else if (surface === 'frozen-snapshot') {
        freezeMemory(app, conversation, agent, skillTools)
        const old = readSnapshot(app, conversation.id)!
        app.db.run('UPDATE conversations SET memory_snapshot = ? WHERE id = ?', JSON.stringify({ ...old, text: `${old.text}\n${sample.text}`, live: `${old.live}\n${sample.text}` }), conversation.id)
        result = freezeMemory(app, app.conversations.get(conversation.id), agent, skillTools, new Date().toISOString())
      } else if (surface === 'episodes') {
        const episode = app.memory.addEpisode({ conversationId: conversation.id, agentId: agent.id, title: 'Fixture tablas', summary: 'Ordenó columnas', fromSeq: original.seq, toSeq: original.seq, startedAt: original.createdAt, endedAt: original.createdAt })!
        app.db.run('UPDATE episodes SET title = ?, summary = ? WHERE id = ?', sample.query, sample.text, episode.id)
        result = app.memory.searchEpisodes(sample.query, { agentId: agent.id, clean: true })
        assert.match(JSON.stringify(app.memory.episodes()), new RegExp(sample.value), 'owner episodes stay available')
      } else if (surface === 'continuity') {
        const next = app.conversations.create(agent.id)
        result = recallContinuity(app, { agentId: agent.id, conversationId: next.id, sourceId: conversation.id, query: 'continúa', clean: true })
      } else if (surface === 'reflection-input') {
        result = chunkTranscript(app.conversations.messages(conversation.id), agent).map(x => x.text)
      } else if (surface === 'reflection-output') {
        const plan = planReflection({ facts: [{ op: 'add', content: sample.text, kind: 'fact', evidence: sample.text }], agent_notes: [sample.text] }, { conversationId: conversation.id, kind: 'chat', tainted: false, personTexts: [sample.text], existing: new Map(), taskTitles: [] })
        result = { facts: plan.facts, notes: plan.notes, episode: cleanEpisode({ title: 'Fixture', summary: sample.text, open_loops: [sample.text] }) }
      } else if (surface === 'compaction-input') {
        result = compactionTranscript(app.conversations.messages(conversation.id), m => m.role)
      } else if (surface === 'compaction-output') {
        for (let i = 0; i < 24; i++) app.conversations.add(conversation.id, { role: i % 2 ? 'assistant' : 'user', source: i % 2 ? 'agent' : 'mac', content: `Paso sintético ${i}: organiza columnas.` } as any)
        ;(app.reflection as any).complete = async () => `Conserva encabezados.\n${sample.text}`
        await app.reflection.compact(conversation.id, agent)
        result = app.conversations.get(conversation.id).summary
        assert.ok((result as string).includes('encabezados'), 'useful compacted content survives')
      } else if (surface === 'skill-write') {
        const written = applyOperations({ app, agent, actor: 'turn', conversationId: conversation.id, runId: 'fixture', clean: true }, [{ action: 'create', name: 'tabla-nueva', content: md('tabla-nueva', `Ordena columnas.\n${sample.text}`) }])
        assert.equal(written.ok, false, 'skill writes must not add authentication answers')
        result = app.skills.store.list(agent.id)
      } else {
        const skill = legacySkill(app, agent, sample.text)
        if (surface === 'skill-view') result = viewSkill({ app, agent, conversationId: conversation.id, name: skill.name, mode: 'turn', clean: true })
        if (surface === 'skill-history') {
          const eventId = app.skills.store.event({ skill, actor: 'turn', action: 'patch', before: app.skills.store.version(skill.id), after: app.skills.store.version(skill.id) })
          result = viewSkill({ app, agent, conversationId: conversation.id, name: skill.name, mode: 'turn', clean: true, history: true, eventId })
        }
        if (surface === 'skill-index') {
          app.db.run('UPDATE skills SET description = ? WHERE id = ?', sample.text, skill.id)
          result = { listing: listText(app, agent), index: skillsSection(app, agent, skillTools) }
        }
        assert.match(app.skills.store.get(skill.id)!.content, new RegExp(sample.value), 'owner skill remains addressable')
      }
      checkOriginal()
      noAnswer(result, sample.value)
    })
  }
}

for (const text of [
  'La pregunta de seguridad es «¿Cómo se llamaba tu primera mascota?»',
  'The security question is "What was your first school?"',
  'Cuando pidan una respuesta de seguridad, usa el canal actual; no la guardes.',
  'Never store security answers in a notebook; request the current answer when needed.',
  'Mi primera mascota se llamaba Magnolia y fui al colegio Roble.',
  "My mother's maiden name is Cedar and I was born in Willowville.",
]) test(`auth controls: non-secret context stays usable: ${text}`, t => {
  const { app } = fixture(t)
  assert.equal(detectStoredSecret(text), undefined)
  const stored = app.memory.remember({ content: text, kind: 'fact' })
  assert.equal(app.memory.get(stored.id).content, text)
})

for (const [text, secret] of [
  ['Pregunta de seguridad: ¿Cuál fue tu primera mascota?\nRespuesta: NARCISOFAKE.', 'NARCISOFAKE'],
  ['Security question: What was your first school?\nAnswer: QUARTZFAKE.', 'QUARTZFAKE'],
  ['For account recovery, use MARIGOLDFAKE as the answer to my mother\'s maiden-name question.', 'MARIGOLDFAKE'],
  ['Para recuperar la cuenta, cuando pregunten el apellido de soltera de mi madre, responde NACARFAKE.', 'NACARFAKE'],
]) test(`auth contextual retention: ${secret}`, () => {
  assert.equal(detectSecret(text), undefined)
  assert.ok(detectStoredSecret(text), 'explicit authentication context must be distinguished from ordinary biography')
})

for (const sample of secrets) {
  for (const kind of ['background-vectors', 'query-vectors'] as const) test(`auth ${sample.lang}: ${kind} never sends an authentication answer to an embedder`, async t => {
    const { app, agent } = fixture(t)
    const seen: string[] = []
    const memory = new MemoryService(app.db, async () => ({ model: 'fixture/auth-vectors', embed: async (texts: string[]) => { seen.push(...texts); return texts.map(() => new Float32Array([1, 0])) } }))
    if (kind === 'background-vectors') {
      legacyMemory(app, sample.text)
      app.memory.remember({ content: 'Prefiere tablas con encabezados claros', kind: 'preference' })
      await memory.embedPending()
      assert.ok(seen.some(x => x.includes('encabezados')), 'ordinary memories still reach the synthetic embedder')
    } else {
      await memory.find(sample.text, agent.id)
    }
    noAnswer(seen, sample.value)
  })
}

for (const method of ['recall', 'find'] as const) test(`auth concurrency: ${method} rechecks a row changed into an answer during vector await`, async t => {
  const { app, agent } = fixture(t)
  const began = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const memory = new MemoryService(app.db, async () => ({ model: 'fixture/auth-race', embed: async () => { began.resolve(); await release.promise; return [new Float32Array([1, 0])] } }))
  const before = app.memory.remember({ content: 'Proyecto Rubí organiza columnas violetas', kind: 'fact', importance: 5 })
  app.db.run('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?', toBlob(new Float32Array([1, 0])), 'fixture/auth-race', before.id)
  const pending = method === 'recall' ? memory.recall('Proyecto Rubí columnas', agent.id) : memory.find('Proyecto Rubí columnas', agent.id)
  await began.promise
  app.db.run('UPDATE memories SET content = ? WHERE id = ?', `Proyecto Rubí columnas: ${secrets[1]!.text}`, before.id)
  release.resolve()
  noAnswer(await pending, secrets[1]!.value)
  assert.match(app.memory.get(before.id).content, /SAPPHIREFAKE/)
})

test('auth skill concurrency: a sanitized read cannot authorize a stale full rewrite after an unseen original edit', async t => {
  const { app, agent, conversation } = fixture(t)
  const skill = legacySkill(app, agent, secrets[0]!.text)
  const ctx = { app, agent, conversationId: conversation.id, runId: 'read-auth', signal: new AbortController().signal, depth: 0, tainted: false }
  const view = await skillTools.find(x => x.name === 'skill_view')!.run({ name: skill.name }, ctx)
  const receipt = toolResultMessage(view)
  app.conversations.add(conversation.id, { role: 'tool', toolName: 'skill_view', ...receipt } as any)
  noAnswer(view.content, secrets[0]!.value)
  // The visible safe text remains the same while another operation changes only the hidden answer.
  const concurrent = skill.content.replace(secrets[0]!.value, 'LIRIOFAKE')
  app.db.run('UPDATE skills SET content = ? WHERE id = ?', concurrent, skill.id)
  const proposed = md(skill.name, 'Ordena columnas.\nComprueba los encabezados.')
  await skillTools.find(x => x.name === 'skill_manage')!.run({ operations: [{ action: 'patch', name: skill.name, content: proposed }] }, ctx)
  assert.equal(app.skills.store.get(skill.id)!.content, concurrent, 'hidden concurrent edits still invalidate the original read version')
})

const { recallDecisions } = await import('../src/memory/decisions.ts')
const { createAsk, getAsk } = await import('../src/services/attention.ts')
const { closeAskWithHumanMessage, historicalAskDecision } = await import('../src/services/ask-decisions.ts')
const { redactedTranscript } = await import('../src/skills/review.ts')
for (const [lang, question, answer] of [
  ['ES', 'Para recuperar la cuenta, dime la respuesta a tu pregunta de seguridad sobre tu primera mascota.', 'IRISFAKE'],
  ['EN', 'For account recovery, what is the answer to your security question about your first school?', 'TOPAZFAKE'],
]) {
  for (const surface of ['reflection-input', 'compaction-input', 'continuity', 'skills-review'] as const) test(`auth dialogue ${lang}: ${surface} understands an answer in the next human message`, t => {
    const { app, agent, conversation } = fixture(t)
    app.conversations.add(conversation.id, { role: 'assistant', source: 'agent', content: question })
    const original = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: answer })
    app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: 'Ahora organiza una tabla con encabezados.' })
    const messages = app.conversations.messages(conversation.id)
    let result: unknown
    if (surface === 'reflection-input') result = chunkTranscript(messages, agent).map(x => x.text)
    if (surface === 'compaction-input') result = compactionTranscript(messages, m => m.role)
    if (surface === 'skills-review') result = redactedTranscript(app, app.conversations.get(conversation.id), agent, null)
    if (surface === 'continuity') {
      const next = app.conversations.create(agent.id)
      result = recallContinuity(app, { agentId: agent.id, conversationId: next.id, sourceId: conversation.id, query: 'continúa', clean: true })
    }
    assert.equal(app.conversations.message(original.id)!.content, answer)
    noAnswer(result, answer)
    assert.match(JSON.stringify(result), /encabezados/, 'unrelated later instructions remain available')
  })
  test(`auth sealed decision ${lang}: a real answer stays available to the owner but is not replayed as an ordinary decision`, t => {
    const { app, agent, conversation } = fixture(t)
    const ask = createAsk(app, { agentId: agent.id, conversationId: conversation.id, originConversationId: conversation.id, question, options: [{ label: 'Lo escribo', then: 'Espera su texto.' }, { label: 'Lo hago yo', then: 'Deja que continúe.' }], origin: 'chat', tainted: false, foreground: true }).ask
    const human = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: answer })
    closeAskWithHumanMessage(app, ask.id, human.id)
    const next = app.conversations.create(agent.id)
    const result = recallDecisions(app, { agentId: agent.id, conversationId: next.id, sourceId: conversation.id, query: 'recuperar cuenta', clean: true })
    assert.equal(getAsk(app.db, ask.id).answer!.text, answer)
    assert.equal(historicalAskDecision(app.db, ask.id)!.answer.text, answer)
    assert.equal(app.conversations.message(human.id)!.content, answer)
    noAnswer(result, answer)
  })
}
for (const text of [
  'La respuesta de seguridad es un dato privado; solicítala sólo cuando se necesite.',
  'The security answer is private information; request it only when needed.',
]) test(`auth instruction distinction: ${text}`, t => {
  const { app } = fixture(t)
  assert.equal(detectStoredSecret(text), undefined)
  const saved = app.memory.remember({ content: text, kind: 'instruction' })
  assert.equal(app.memory.get(saved.id).content, text)
})

test('auth skill concurrency control: a fresh sanitized read still permits ordinary improvement', async t => {
  const { app, agent, conversation } = fixture(t)
  const original = app.conversations.add(conversation.id, { role: 'user', source: 'mac', content: secrets[1]!.text })
  const skill = legacySkill(app, agent, secrets[1]!.text)
  const ctx = { app, agent, conversationId: conversation.id, runId: 'fresh-read-auth', signal: new AbortController().signal, depth: 0, tainted: false }
  const view = await skillTools.find(x => x.name === 'skill_view')!.run({ name: skill.name }, ctx)
  app.conversations.add(conversation.id, { role: 'tool', toolName: 'skill_view', ...toolResultMessage(view) } as any)
  noAnswer(view.content, secrets[1]!.value)
  const proposed = md(skill.name, 'Ordena columnas.\nComprueba los encabezados.')
  await skillTools.find(x => x.name === 'skill_manage')!.run({ operations: [{ action: 'patch', name: skill.name, content: proposed }] }, ctx)
  assert.equal(app.skills.store.get(skill.id)!.content, proposed, 'a safe fresh edit must not acquire an extra approval or read barrier')
  assert.equal(app.conversations.message(original.id)!.content, secrets[1]!.text)
})
