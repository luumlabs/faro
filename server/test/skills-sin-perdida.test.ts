import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cpuNow } from './support/wait.ts'

/*
 * The weekly skill tidy-up must never lose a step she taught (audit «runtime» 1, 8 and 9):
 *  - compaction drops a bullet only when it repeats a sibling of the same list under the same parent: the same
 *    sub-step under two parents, or in two lists introduced by a label, is two different steps;
 *  - the weekly pass does not rewrite or archive anything unless she turned it on, and what it compacts stays
 *    recoverable beyond the ledger's usual 30 entries;
 *  - she can pin a skill through the skill tool, and the pass leaves pinned ones alone;
 *  - her explicit «aprende esto» is not held back by an ask, an approval or a task that is still open.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const format = await import('../src/skills/format.ts')
const curator = await import('../src/skills/curator.ts')
const manage = await import('../src/skills/manage.ts')
const review = await import('../src/skills/review.ts')
const tools = await import('../src/skills/tools.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

PROVIDERS.push({
  id: 'fake-sin-perdida',
  label: 'Fake sin pérdida',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  models: async () => [{ id: 'm', tools: true, vision: false, pricing: { input: 1, cachedInput: 0.1, output: 4 } }],
  async *chat(_req: ChatRequest): AsyncGenerator<StreamEvent> {
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 2, cachedInput: 0 }, message: { role: 'assistant', content: 'Nada que guardar.' } }
  },
})

const dirs: string[] = []
function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sin-perdida-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.model', { provider: 'fake-sin-perdida', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 0)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-sin-perdida', model: 'm', reasoning: 'off' } as any)
  t.after(async () => {
    app.skills.stop()
    await app.skills.idle()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent }
}

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Cuando pida usar ${name}.\n---\n# ${name}\n## Cuándo usarla\nCuando pida ${name}.\n${body}\n`
const count = (s: string, t: string) => s.split('\n').filter((l) => l.includes(t)).length

// The cases of the audit: the same sub-step under two parents, and the same step in two lists told apart by a label.
const nested = skill('correo-demo', ['## Pasos', '- Si es el correo personal:', '  - Abrir la bandeja de entrada', '  - Entrar con la cuenta del Cofre', '- Si es el correo del trabajo:', '  - Abrir la bandeja de entrada', '  - Entrar con la cuenta del Cofre', '  - Pedir el código al correo'].join('\n'))
const labelled = skill('ofertas-demo', ['## Pasos', 'Para ofertas con formulario propio:', '- Abrir la oferta en el navegador', '- Rellenar el formulario con su perfil', '- Pedirle permiso antes de enviar', '', 'Para ofertas con correo de contacto:', '- Abrir la oferta en el navegador', '- Rellenar el formulario con su perfil', '- Pedirle permiso antes de enviar'].join('\n'))

test('compaction keeps the same sub-step under two different parents', () => {
  const res = format.compactSkillContent(nested)
  assert.equal(count(res.content, 'Abrir la bandeja de entrada'), 2)
  assert.equal(count(res.content, 'Entrar con la cuenta del Cofre'), 2)
  assert.equal(res.removedDuplicates, 0)
  assert.equal(res.changed, false)
})

test('compaction keeps the same steps in two lists told apart by a label', () => {
  const res = format.compactSkillContent(labelled)
  assert.equal(count(res.content, 'Pedirle permiso antes de enviar'), 2)
  assert.equal(count(res.content, 'Abrir la oferta en el navegador'), 2)
  assert.equal(res.removedDuplicates, 0)
})

test('lists told apart by a blank line, a heading, a numbered step or a code block are separate lists', () => {
  const doc = skill('listas-demo', [
    '## Pasos',
    '- Comprueba el saldo antes de pagar.',
    '',
    '- Comprueba el saldo antes de pagar.',
    '1. Abre la caja.',
    '- Comprueba el saldo antes de pagar.',
    '```',
    '```',
    '- Comprueba el saldo antes de pagar.',
    '## Errores a evitar',
    '- Comprueba el saldo antes de pagar.',
  ].join('\n'))
  const res = format.compactSkillContent(doc)
  assert.equal(count(res.content, 'Comprueba el saldo antes de pagar'), 5)
  assert.equal(format.duplicateRules(format.parseSkill(doc).body).length, 0)
})

test('compaction drops a bullet that says again the line right above it, and nothing else', () => {
  const doc = skill('repetidas-demo', [
    '## Pasos',
    '- Comprueba el código postal antes de elegir la franja.',
    '- Comprueba el código postal antes de elegir la franja.   ',
    '- Comprueba el código postal antes de elegir la franja',
    '- Compara el precio por kilo, no el del paquete.',
    '- Si falta stock:',
    '  - Avisa antes de sustituir nada.',
    '  - Avisa antes de sustituir nada.',
    '  - Ofrece otra marca.',
    '1. Pulsa «Siguiente».',
    '2. Pulsa «Siguiente».',
  ].join('\n'))
  const res = format.compactSkillContent(doc)
  assert.equal(res.removedDuplicates, 3)
  assert.equal(count(res.content, 'Comprueba el código postal'), 1)
  assert.equal(count(res.content, 'Avisa antes de sustituir nada'), 1)
  assert.equal(count(res.content, 'Pulsa «Siguiente»'), 2, 'numbered steps are never touched')
  assert.match(res.content, /- Compara el precio por kilo, no el del paquete\./)
  assert.match(res.content, /- Ofrece otra marca\./)
  // What it dropped is what the linter counts too.
  const dups = format.duplicateRules(format.parseSkill(doc).body)
  assert.deepEqual(dups.map((d) => d.count), [3, 2])
})

test('a step that comes back later in a list of bullets stays: code cannot tell a procedure from a rule said twice', () => {
  const doc = skill('vuelve-demo', ['## Pasos', '- Pulsa «Siguiente» en el asistente de compra', '- Rellena la dirección de entrega con su perfil', '- Pulsa «Siguiente» en el asistente de compra', '- Comprueba el total antes de pagar'].join('\n'))
  const res = format.compactSkillContent(doc)
  assert.equal(res.changed, false)
  assert.equal(count(res.content, 'Pulsa «Siguiente»'), 2)
  // The linter still says it: facts for the model, which reads the whole procedure and can tell.
  assert.deepEqual(format.duplicateRules(format.parseSkill(doc).body).map((d) => d.count), [2])
})

test('a repeated bullet that has sub-steps of its own is not dropped', () => {
  const doc = skill('con-hijos-demo', ['## Pasos', '- Si es urgente:', '  - Llama primero.', '- Si es urgente:', '  - Escribe después.'].join('\n'))
  const res = format.compactSkillContent(doc)
  assert.equal(res.changed, false)
  assert.equal(count(res.content, 'Si es urgente'), 2)
  assert.equal(format.duplicateRules(format.parseSkill(doc).body).length, 0)
})

test('a bullet that goes on in the next line is not the same as one that stops', () => {
  const wrapped = skill('rotas-demo', ['## Pasos', '- Comprueba el código postal antes de elegir la franja', '- Comprueba el código postal antes de elegir la franja', '  y luego la fecha de entrega.', '- Comprueba el código postal antes de elegir la franja', 'y confirma el total.'].join('\n'))
  const res = format.compactSkillContent(wrapped)
  assert.equal(res.changed, false)
  assert.equal(count(res.content, 'Comprueba el código postal'), 3)
})

test('her section is kept word for word and what she wrote there never counts as a repeat', () => {
  const doc = skill('ella-demo', ['## Pasos', '- Precios siempre en euros y con IVA.', '## Lo que pidió ella', '- Precios siempre en euros y con IVA.', '- Precios siempre en euros y con IVA.'].join('\n'))
  const res = format.compactSkillContent(doc)
  assert.equal(res.changed, false)
  assert.equal(count(res.content, 'Precios siempre en euros y con IVA'), 3)
})

test('compaction is linear in the size of the text, whatever the lists look like', () => {
  // Deep nests, long runs of the same bullet and lists cut every few lines: the worst shapes for a naive walk.
  const body = (n: number) => {
    const lines = ['## Pasos']
    for (let i = 0; i < n; i++) lines.push(`- Regla ${i % 50} con texto suficiente.`, `  - Detalle ${i % 7} de la regla anterior.`, `    - Más detalle ${i % 5} de ese detalle.`, `- Regla ${i % 50} con texto suficiente.`, i % 9 === 0 ? 'Otra lista:' : `- Regla ${i % 50} con texto suficiente.`)
    return skill('larga-demo', lines.join('\n'))
  }
  const run = (n: number) => {
    const doc = body(n)
    const t0 = cpuNow()
    format.compactSkillContent(doc)
    format.duplicateRules(doc)
    return cpuNow() - t0
  }
  // Use the same thread's CPU cost at both sizes and take the best of three after warming up.
  const best = (n: number) => Math.min(run(n), run(n), run(n))
  run(200)
  const small = Math.max(best(2000), 1)
  const large = best(8000)
  assert.ok(large < 3000, `8000 groups took ${Math.round(large)} ms`)
  assert.ok(large / small < 10, `4x the text took ${(large / small).toFixed(1)}x the time`)
})

test('the curator keeps a skill she taught when nothing in it repeats, and the original of a real compaction outlives the ledger', async (t) => {
  const { app, agent } = setup(t)
  const taught = app.skills.store.insert({ agentId: agent.id, name: 'ofertas-demo', category: null, title: 'Ofertas', description: 'Cuando pida aplicar a ofertas.', content: labelled, origin: 'turn', sensitiveCategory: null, taught: true })
  const before = app.skills.store.live(agent.id, 'ofertas-demo')!.content
  assert.equal(curator.compactAgentSkills(app, agent).compacted, 0)
  assert.equal(app.skills.store.live(agent.id, 'ofertas-demo')!.content, before)
  assert.equal(app.skills.store.events(taught.id).filter((e) => e.action === 'compact').length, 0)

  const bloated = skill('compras-demo', ['## Pasos', ...Array.from({ length: 30 }, () => '- Comprueba el código postal antes de elegir la franja.'), '- Compara el precio por kilo.'].join('\n'))
  const row = app.skills.store.insert({ agentId: agent.id, name: 'compras-demo', category: null, title: 'Compras', description: 'Cuando pida usar compras-demo.', content: bloated, origin: 'review', sensitiveCategory: null })
  const res = curator.compactAgentSkills(app, agent)
  assert.equal(res.compacted, 1)
  const compactEvent = app.skills.store.lastEvent(row.id)!
  assert.equal(compactEvent.action, 'compact')
  assert.equal(compactEvent.before!.content, bloated)
  // Forty later changes push the ledger past its limit: the compaction's «before» is still there to read.
  for (let i = 0; i < 40; i++) app.skills.store.event({ skill: row, actor: 'turn', action: 'patch', note: `cambio ${i}` })
  const kept = app.skills.store.events(row.id)
  assert.ok(kept.length <= format.LEDGER_MAX + 3)
  const original = kept.find((e) => e.id === compactEvent.id)
  assert.ok(original, 'the compaction entry is not pruned with the ordinary ones')
  assert.equal(original!.before!.content, bloated)
})

test('the weekly pass rewrites and archives nothing unless she turned it on', async (t) => {
  const { app, agent } = setup(t)
  const DAY = 86_400_000
  const now = new Date('2026-11-23T12:00:00Z')
  const bloated = skill('compras-demo', ['## Pasos', ...Array.from({ length: 30 }, () => '- Comprueba el código postal antes de elegir la franja.')].join('\n'))
  const a = app.skills.store.insert({ agentId: agent.id, name: 'compras-demo', category: null, title: 'Compras', description: 'Cuando pida usar compras-demo.', content: bloated, origin: 'review', sensitiveCategory: null })
  const b = app.skills.store.insert({ agentId: agent.id, name: 'sin-uso-demo', category: null, title: 'Sin uso', description: 'Cuando pida usar sin-uso-demo.', content: skill('sin-uso-demo', '## Pasos\n1. Algo que nadie usó.'), origin: 'review', sensitiveCategory: null })
  app.db.run('UPDATE skills SET created_at = ?, use_count = 3, last_used_at = ? WHERE id = ?', new Date(now.getTime() - 80 * DAY).toISOString(), new Date(now.getTime() - 2 * DAY).toISOString(), a.id)
  app.db.run('UPDATE skills SET created_at = ? WHERE id = ?', new Date(now.getTime() - 90 * DAY).toISOString(), b.id)
  // Last run eight days ago, her away for hours: the weekly pass is due.
  app.db.setSetting('skills.curator.lastRunAt', new Date(now.getTime() - 8 * DAY).toISOString())
  app.db.setSetting('skills.curator.consolidate', false)

  await app.skills.maybeCurate(now)
  assert.equal(app.skills.store.live(agent.id, 'compras-demo')!.content, bloated, 'nothing was rewritten')
  assert.equal(app.skills.store.live(agent.id, 'sin-uso-demo')?.state, 'active', 'nothing was archived')
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), new Date(now.getTime() - 8 * DAY).toISOString(), 'the pass did not even start')

  // Turned on, the same pass works as before: it compacts and archives, and keeps the original of what it compacted.
  app.db.setSetting('skills.curator.enabled', true)
  await app.skills.maybeCurate(now)
  assert.notEqual(app.skills.store.live(agent.id, 'compras-demo')!.content, bloated)
  assert.equal(app.skills.store.get(b.id)!.state, 'archived')
  assert.equal(app.skills.store.events(a.id).find((e) => e.action === 'compact')!.before!.content, bloated)
})

test('she can pin a skill through the skill tool, and the pass leaves a pinned one alone; the background cannot pin', async (t) => {
  const { app, agent } = setup(t)
  const bloated = skill('compras-demo', ['## Pasos', ...Array.from({ length: 30 }, () => '- Comprueba el código postal antes de elegir la franja.')].join('\n'))
  const row = app.skills.store.insert({ agentId: agent.id, name: 'compras-demo', category: null, title: 'Compras', description: 'Cuando pida usar compras-demo.', content: bloated, origin: 'review', sensitiveCategory: null })
  const ctx = (actor: 'turn' | 'review' | 'curator') => ({ app, actor, agent, conversationId: null, runId: 'r1', clean: true })

  for (const actor of ['review', 'curator'] as const) {
    const refused = manage.applyOperations(ctx(actor), [{ action: 'pin', name: 'compras-demo' }])
    assert.equal(refused.ok, false, actor)
    assert.equal(app.skills.store.get(row.id)!.pinned, false)
  }
  const pinned = manage.applyOperations(ctx('turn'), [{ action: 'pin', name: 'compras-demo' }])
  assert.equal(pinned.ok, true, pinned.text)
  assert.equal(app.skills.store.get(row.id)!.pinned, true)
  assert.match(tools.listText(app, agent), /compras-demo: .*\[fijada\]/, 'the agent can see which ones are pinned')
  assert.equal(curator.compactAgentSkills(app, agent).compacted, 0, 'a pinned skill is not compacted')
  const edited = manage.applyOperations(ctx('curator'), [{ action: 'patch', name: 'compras-demo', old_string: 'Compara', new_string: 'Cotejar' }])
  assert.equal(edited.ok, false, 'the curator does not touch a pinned skill')

  assert.equal(manage.applyOperations(ctx('review'), [{ action: 'unpin', name: 'compras-demo' }]).ok, false)
  assert.equal(app.skills.store.get(row.id)!.pinned, true)
  assert.equal(manage.applyOperations(ctx('turn'), [{ action: 'unpin', name: 'compras-demo' }]).ok, true)
  assert.equal(app.skills.store.get(row.id)!.pinned, false)
  assert.doesNotMatch(tools.listText(app, agent), /fijada/)
  assert.equal(curator.compactAgentSkills(app, agent).compacted, 1)
})

test('pin and unpin carry no content: they apply at once in a chat that read outside content, while what carries content still waits for the review', async (t) => {
  const { app, agent } = setup(t)
  const body = skill('compras-demo', ['## Pasos', '- Comprueba el código postal antes de elegir la franja.'].join('\n'))
  const row = app.skills.store.insert({ agentId: agent.id, name: 'compras-demo', category: null, title: 'Compras', description: 'Cuando pida usar compras-demo.', content: body, origin: 'review', sensitiveCategory: null })
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  const manageTool = tools.skillTools.find((x) => x.name === 'skill_manage')!
  const run = (operations: unknown[]) => manageTool.run({ operations }, { app, agent, conversationId: c.id, runId: 'run_x', signal: new AbortController().signal, depth: 0, tainted: true, readOutside: true } as any)
  const due = () => app.db.get<{ d: number }>('SELECT skill_review_due AS d FROM conversations WHERE id = ?', c.id)!.d
  const pinned = () => app.skills.store.get(row.id)!.pinned

  const pin = await run([{ action: 'pin', name: 'compras-demo' }])
  assert.doesNotMatch(pin.content, /Anotado/, 'not told it is noted when nothing was done')
  assert.match(pin.content, /Fijada «compras-demo»/)
  assert.equal(pinned(), true)
  assert.equal(due(), 0, 'a pin owes the guarded review nothing')
  assert.match(tools.listText(app, agent), /compras-demo: .*\[fijada\]/)

  const unpin = await run([{ action: 'unpin', name: 'compras-demo' }])
  assert.match(unpin.content, /Soltada «compras-demo»/)
  assert.equal(pinned(), false)
  assert.equal(due(), 0)

  // Content from a page still waits for the guarded review, and says so, as before.
  const edit = await run([{ action: 'patch', name: 'compras-demo', old_string: 'Comprueba', new_string: 'Mira' }])
  assert.match(edit.content, /Anotado para aprenderlo/)
  assert.equal(app.skills.store.get(row.id)!.content, body, 'nothing was written')
  assert.equal(due(), 1)

  // Both in one call: the pin is applied now, the edit waits, and the model reads both.
  app.db.run('UPDATE conversations SET skill_review_due = 0 WHERE id = ?', c.id)
  const both = await run([{ action: 'patch', name: 'compras-demo', old_string: 'Comprueba', new_string: 'Mira' }, { action: 'pin', name: 'compras-demo' }])
  assert.match(both.content, /Fijada «compras-demo»/)
  assert.match(both.content, /Anotado para aprenderlo/)
  assert.equal(pinned(), true)
  assert.equal(app.skills.store.get(row.id)!.content, body)
  assert.equal(due(), 1)

  // A skill that is not there is said so, not noted; and a call that is no list of operations waits as it always did.
  assert.match((await run([{ action: 'pin', name: 'no-existe' }])).content, /No tienes ninguna habilidad «no-existe»/)
  assert.match((await manageTool.run({ operations: 'pin compras-demo' } as any, { app, agent, conversationId: c.id, runId: 'run_y', signal: new AbortController().signal, depth: 0, tainted: true, readOutside: true } as any)).content, /Anotado para aprenderlo/)
})

test('her explicit «aprende esto» is not held back by an open ask; an ordinary review still waits; the daily budget still counts', async (t) => {
  const { app, agent } = setup(t)
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'A partir de ahora, los precios siempre en euros.', source: 'mac' })
  app.conversations.add(c.id, { role: 'assistant', content: 'Anotado.', source: 'agent' })
  const ts = new Date().toISOString()
  app.db.insert('asks', { id: 'ask_1', agent_id: agent.id, conversation_id: c.id, origin_conversation_id: c.id, thread: 't', question: '¿Sigo?', why: '', options: '[]', nivel: 'ahora', status: 'open', expires_at: new Date(Date.now() + 86_400_000).toISOString(), created_at: ts, updated_at: ts })
  assert.equal(review.reviewIdleBlock(app, c.id, { bypassQuiescence: true }), 'pending_ask')
  assert.equal(review.reviewIdleBlock(app, c.id, { bypassQuiescence: true, explicit: true }), undefined)
  assert.equal(app.skills.afterQueue(c.id), true, 'scheduled although the ask is still open')
  app.skills.stop()
  await app.skills.idle()

  // The same ask, an ordinary stretch of work with no request of hers: it waits.
  const d = app.conversations.create(agent.id)
  for (let i = 0; i < 12; i++) {
    app.conversations.add(d.id, { role: 'assistant', content: '', source: 'agent', toolCalls: [{ id: `t${i}`, name: 'web_search', arguments: '{}' }] })
    app.conversations.add(d.id, { role: 'tool', content: 'resultado', toolCallId: `t${i}`, toolName: 'web_search' })
  }
  app.conversations.add(d.id, { role: 'assistant', content: 'Parcial.', source: 'agent' })
  app.db.run("UPDATE asks SET conversation_id = ?, origin_conversation_id = ? WHERE id = 'ask_1'", d.id, d.id)
  assert.equal(app.skills.afterQueue(d.id), false)

  // The budget is the one limit an explicit request still has.
  app.db.setSetting('skills.dailyBudgetUsd', 0)
  const report = await app.skills.review(c.id, { auto: true })
  assert.equal(report.reason, 'budget')
})
