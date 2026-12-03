import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The weekly curator (docs/hermes/04-diseno.md §8, §13.3): when it runs, phase 1 by the calendar (stale, archived,
 * back to active; pinned, routines and what she taught left alone; a cap per pass), and phase 2, the consolidation
 * copy, with its rules: absorbed_into that really holds the content, read before write, never what she taught, never
 * what she pinned, and sensitive lines only moved, never new.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { applyOperations } = await import('../src/skills/manage.ts')
const { skillsSection } = await import('../src/memory/snapshot.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { skillTools } = await import('../src/skills/tools.ts')
const { localDay, localMonth } = await import('../src/services/budget.ts')
const { log, sha256 } = await import('../src/util.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'
import type { Agent } from '../src/agents/agents.ts'

type Reply = { content?: string; calls?: { name: string; args: unknown }[] }
const fake = { requests: [] as ChatRequest[], curator: [] as ((req: ChatRequest) => Reply)[] }
const isCurator = (req: ChatRequest) => req.cacheKey.startsWith('skills:')
let n = 0
PROVIDERS.push({
  id: 'fake-cur',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    fake.requests.push(structuredClone({ ...req, signal: undefined }))
    const r = (isCurator(req) ? fake.curator.shift()?.(req) : undefined) ?? { content: 'Listo.' }
    const i = ++n
    yield { type: 'done', finishReason: r.calls ? 'tool_calls' : 'stop', usage: { input: 1000, output: 100, cachedInput: 0 }, message: { role: 'assistant', content: r.content ?? '', toolCalls: r.calls?.map((c, k) => ({ id: `c${i}_${k}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, reasoningLevels: ['off', 'low', 'high', 'max'], pricing: { input: 1, cachedInput: 0.1, output: 4 } }]
  },
})

const DAY = 86_400_000
const NOW = new Date('2026-11-03T12:00:00Z')
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString()
const md = (name: string, description: string, body = 'Siempre que toque.') => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n## Cuándo usarla\n${description}\n## Pasos\n${body}`

function setup() {
  fake.requests = []
  fake.curator = []
  const dir = mkdtempSync(join(tmpdir(), 'faro-cur-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  // Off unless she turns it on: these tests are about the pass once she has (the default is checked below).
  app.db.setSetting('skills.curator.enabled', true)
  const faro = app.agents.create({ template: 'main', role: 'main', provider: 'fake-cur', model: 'm', reasoning: 'off' } as any)
  return { app, faro, cleanup: () => (app.skills.stop(), app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

/** A skill row as if it had lived a while: origin, uses and dates written directly. */
function skill(app: AppT, agent: Agent, name: string, o: { origin?: 'review' | 'turn' | 'curator'; uses?: number; used?: number; created?: number; state?: 'active' | 'stale'; pinned?: boolean; routines?: string[]; body?: string; description?: string } = {}) {
  const description = o.description ?? `Cuando toque ${name.replace(/-/g, ' ')}.`
  const s = app.skills.store.insert({ agentId: agent.id, name, category: null, title: name, description, content: md(name, description, o.body), origin: o.origin ?? 'review', sensitiveCategory: null })
  app.db.run(
    'UPDATE skills SET use_count = ?, last_used_at = ?, created_at = ?, state = ?, pinned = ?, routines = ? WHERE id = ?',
    o.uses ?? 0,
    o.used === undefined ? null : ago(o.used),
    ago(o.created ?? 1),
    o.state ?? 'active',
    o.pinned ? 1 : 0,
    JSON.stringify(o.routines ?? []),
    s.id,
  )
  return app.skills.store.get(s.id)!
}

const state = (app: AppT, agent: Agent, name: string) => app.skills.store.named(agent.id, name)!.state
const curator = (app: AppT, agent: Agent, ops: unknown, marks = new Map<string, string>()) => applyOperations({ app, actor: 'curator', agent, conversationId: null, runId: 'run_cur', clean: false, readMarks: marks } as any, ops)
const read = (app: AppT, agent: Agent, names: string[]) => new Map(names.map((name) => {
  const s = app.skills.store.live(agent.id, name)!
  return [`${s.id}|SKILL.md`, sha256(s.content)] as [string, string]
}))

// ── 53 · When ──────────────────────────────────────────────────────────────────────────────────────────────────

test('curator: off by default — until she turns it on the upkeep does not even leave the mark, and a forced pass does nothing', async () => {
  const { app, faro, cleanup } = setup()
  app.db.run("DELETE FROM settings WHERE key = 'skills.curator.enabled'")
  const old = skill(app, faro, 'sin-uso-viejo', { uses: 0, created: 90 })
  await app.skills.maybeCurate(NOW)
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), '')
  const report = await app.skills.curate({ now: NOW, force: true })
  assert.deepEqual(report.agents, [])
  assert.equal(state(app, faro, old.name), 'active')
  app.db.setSetting('skills.curator.enabled', true)
  await app.skills.maybeCurate(NOW)
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), NOW.toISOString(), 'turned on: the first call leaves the mark')
  cleanup()
})

test('curator: the first call only leaves the mark; then weekly, and only with her away for 2 hours', async () => {
  const { app, cleanup } = setup()
  app.db.setSetting('skills.curator.consolidate', false)
  const t0 = NOW
  await app.skills.maybeCurate(t0)
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), t0.toISOString())
  assert.equal(app.db.setting('skills.curator.lastRun', null), null, 'nothing ran')
  const later = (h: number) => new Date(t0.getTime() + h * 3_600_000)
  await app.skills.maybeCurate(later(100))
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), t0.toISOString(), 'before 168 h')
  app.db.insert('presence', { at: later(169).toISOString(), device: 'mac', reason: 'active' })
  await app.skills.maybeCurate(later(170))
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), t0.toISOString(), 'she was here an hour ago')
  await app.skills.maybeCurate(later(172))
  assert.equal(app.db.setting('skills.curator.lastRunAt', ''), later(172).toISOString(), 'three hours away: it ran')
  cleanup()
})

// ── 54–55 · Phase 1 ────────────────────────────────────────────────────────────────────────────────────────────

test('phase 1: stale at 14 days, archived at 30 (100 once used twice); young, pinned, routines and what she taught stay', async () => {
  const { app, faro, cleanup } = setup()
  app.db.setSetting('skills.curator.consolidate', false)
  const routine = app.tasks.create({ agentId: faro.id, title: 'Revisar', instructions: 'x', schedule: { type: 'daily', time: '08:00' } })
  app.tasks.update(routine.id, { enabled: false })
  skill(app, faro, 'joven-sin-usar', { created: 10 })
  skill(app, faro, 'usada-hace-15', { uses: 1, used: 15 })
  skill(app, faro, 'usada-una-vez-hace-31', { uses: 1, used: 31 })
  skill(app, faro, 'mensual-hace-40', { uses: 3, used: 40 })
  skill(app, faro, 'mensual-hace-101', { uses: 3, used: 101 })
  skill(app, faro, 'vuelve-a-usarse', { uses: 2, used: 1, state: 'stale' })
  skill(app, faro, 'fijada', { uses: 1, used: 200, pinned: true })
  skill(app, faro, 'de-una-rutina', { uses: 1, used: 200, routines: [routine.id] })
  skill(app, faro, 'la-enseno-ella', { origin: 'turn', uses: 0, created: 200 })
  const report = await app.skills.curate({ now: NOW, force: true })
  assert.deepEqual(
    Object.fromEntries(['joven-sin-usar', 'usada-hace-15', 'usada-una-vez-hace-31', 'mensual-hace-40', 'mensual-hace-101', 'vuelve-a-usarse', 'fijada', 'de-una-rutina', 'la-enseno-ella'].map((s) => [s, state(app, faro, s)])),
    {
      'joven-sin-usar': 'active',
      'usada-hace-15': 'stale',
      'usada-una-vez-hace-31': 'archived',
      'mensual-hace-40': 'stale',
      'mensual-hace-101': 'archived',
      'vuelve-a-usarse': 'active',
      fijada: 'active',
      'de-una-rutina': 'active',
      'la-enseno-ella': 'active',
    },
  )
  assert.deepEqual(report.agents[0], { agentId: faro.id, stale: 2, archived: 2, reactivated: 1, merged: [] })
  const section = skillsSection(app, faro, toolsFor(app, faro))
  assert.match(section, /usada-hace-15/, 'stale is only a label')
  assert.doesNotMatch(section, /usada-una-vez-hace-31/)
  const archived = app.skills.store.named(faro.id, 'usada-una-vez-hace-31')!
  assert.equal(archived.archivedBy, 'curator')
  assert.equal(app.skills.store.lastEvent(archived.id)!.action, 'archive')
  assert.ok(app.skills.store.lastEvent(archived.id)!.before)
  const view = skillTools.find((t) => t.name === 'skill_view')!
  const c = app.conversations.create(faro.id)
  assert.equal((await view.run({ name: 'usada-una-vez-hace-31' }, { app, agent: faro, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false })).content, 'No tienes ninguna habilidad «usada-una-vez-hace-31».')
  cleanup()
})

test('phase 1: too many at once (a clock that jumped) are only marked stale that pass; then archived; at most 10 per pass', async () => {
  const { app, faro, cleanup } = setup()
  app.db.setSetting('skills.curator.consolidate', false)
  const archived = () => Number(app.db.get("SELECT COUNT(*) AS n FROM skills WHERE state = 'archived'")!.n)
  // Used two days ago, and the clock jumps two months ahead: all due at once, so they are only marked stale; once the
  // clock is right again they are fresh and back to active.
  for (let i = 0; i < 8; i++) skill(app, faro, `reciente-${i}`, { uses: 1, used: 2 })
  const warned: string[] = []
  const warn = log.warn
  log.warn = (...a: unknown[]) => void warned.push(a.join(' '))
  try {
    await app.skills.curate({ now: new Date(NOW.getTime() + 60 * DAY), force: true })
  } finally {
    log.warn = warn
  }
  assert.equal(archived(), 0)
  assert.ok(warned.some((w) => /would archive 8 of 8/.test(w)))
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM skills WHERE state = 'stale'")!.n, 8)
  await app.skills.curate({ now: NOW, force: true })
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM skills WHERE state = 'active'")!.n, 8, 'the clock put right: fresh again')
  // Really unused: the first pass marks them stale, the next one archives them (never stuck at «none»).
  app.db.run('DELETE FROM skills')
  for (let i = 0; i < 8; i++) skill(app, faro, `vieja-${i}`, { uses: 1, used: 40 })
  await app.skills.curate({ now: NOW, force: true })
  assert.equal(archived(), 0)
  await app.skills.curate({ now: new Date(NOW.getTime() + 7 * DAY), force: true })
  assert.equal(archived(), 8)
  app.db.run('DELETE FROM skills')
  for (let i = 0; i < 12; i++) skill(app, faro, `vencida-${i}`, { uses: 1, used: 40 + i })
  for (let i = 0; i < 18; i++) skill(app, faro, `al-dia-${i}`, { uses: 1, used: 2 })
  await app.skills.curate({ now: NOW, force: true })
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM skills WHERE state = 'archived'")!.n, 10)
  cleanup()
})

test('phase 1: she reuses three of ten learned skills every week; the other seven are archived after 30 days, not kept forever', async () => {
  const { app, faro, cleanup } = setup()
  app.db.setSetting('skills.curator.consolidate', false)
  const t0 = Date.parse('2026-01-01T12:00:00Z')
  const names = ['pedir-compra', 'resumir-correo', 'reservar-mesa', 'pagar-recibo-luz', 'planear-viaje', 'preparar-cita', 'buscar-vuelo', 'comparar-seguros', 'devolver-pedido', 'ordenar-fotos']
  for (const name of names) {
    const s = skill(app, faro, name)
    app.db.run('UPDATE skills SET created_at = ? WHERE id = ?', new Date(t0).toISOString(), s.id)
  }
  const used = names.slice(0, 3)
  let archivedAt = 0
  for (let week = 1; week <= 20 && !archivedAt; week++) {
    const now = new Date(t0 + week * 7 * DAY)
    for (const name of used) app.db.run('UPDATE skills SET use_count = use_count + 1, last_used_at = ? WHERE agent_id = ? AND name = ?', new Date(now.getTime() - DAY).toISOString(), faro.id, name)
    await app.skills.curate({ now, force: true })
    if (app.skills.store.list(faro.id, 'archived').length === 7) archivedAt = week
  }
  assert.ok(archivedAt >= 5 && archivedAt <= 6, `archived in week ${archivedAt}`)
  assert.deepEqual(app.skills.store.list(faro.id).map((s) => s.name).sort(), [...used].sort())
  assert.ok(app.skills.store.list(faro.id).every((s) => s.state === 'active'))
  cleanup()
})

// ── 56 · Phase 2 rules ─────────────────────────────────────────────────────────────────────────────────────────

test('phase 2: merging needs absorbed_into, an umbrella that holds the content, a read first and nothing changed since', async () => {
  const { app, faro, cleanup } = setup()
  const routine = app.tasks.create({ agentId: faro.id, title: 'Compra', instructions: 'x', schedule: { type: 'daily', time: '08:00' } })
  skill(app, faro, 'compra-fruta', { body: 'Compra fruta de temporada en el mercado.', description: 'Cuando compre fruta.' })
  skill(app, faro, 'compra-verdura', { body: 'Elige verdura fresca del día y pide que la pesen aparte.', description: 'Cuando compre verdura.', routines: [routine.id] })
  skill(app, faro, 'fijada', { pinned: true })
  skill(app, faro, 'suya', { origin: 'turn', body: 'Pide siempre en la tienda del barrio.', description: 'Cuando compre en el barrio.' })
  assert.match(curator(app, faro, [{ action: 'delete', name: 'compra-verdura' }]).text, /Archivar sin paraguas no es tarea de esta pasada/)
  assert.match(curator(app, faro, [{ action: 'delete', name: 'compra-verdura', absorbed_into: 'compra-fruta' }]).text, /pasa su contenido a «compra-fruta»/)
  assert.match(curator(app, faro, [{ action: 'patch', name: 'compra-fruta', old_string: 'Compra fruta', new_string: 'Compra fruta y verdura' }]).text, /no has leído «compra-fruta» en esta pasada/)
  const marks = read(app, faro, ['compra-fruta'])
  // Someone else wrote in between.
  applyOperations({ app, actor: 'turn', agent: faro, conversationId: null, runId: 'x', clean: true } as any, [{ action: 'patch', name: 'compra-fruta', old_string: 'de temporada', new_string: 'de temporada, madura' }])
  assert.match(curator(app, faro, [{ action: 'patch', name: 'compra-fruta', old_string: 'Compra fruta', new_string: 'Compra fruta y verdura' }], marks).text, /cambió desde que la leíste/)
  // Read again, carry the content over, then archive into it.
  const fresh = read(app, faro, ['compra-fruta'])
  assert.equal(curator(app, faro, [{ action: 'patch', name: 'compra-fruta', old_string: '## Pasos', new_string: '## Verdura\nElige verdura fresca del día y pide que la pesen aparte.\n## Pasos' }], fresh).ok, true)
  assert.equal(curator(app, faro, [{ action: 'delete', name: 'compra-verdura', absorbed_into: 'compra-fruta' }]).ok, true)
  const merged = app.skills.store.named(faro.id, 'compra-verdura')!
  assert.equal(merged.state, 'archived')
  assert.equal(merged.absorbedInto, 'compra-fruta')
  assert.equal(app.skills.store.lastEvent(merged.id)!.action, 'merge')
  assert.equal(JSON.parse(app.skills.store.lastEvent(merged.id)!.note).absorbedInto, 'compra-fruta')
  assert.deepEqual(app.skills.store.live(faro.id, 'compra-fruta')!.routines, [routine.id])
  // Pinned: in no list and never touched; what she taught: extended and used as an umbrella, never archived.
  assert.match(curator(app, faro, [{ action: 'patch', name: 'fijada', old_string: 'Siempre que toque.', new_string: 'Siempre.' }], read(app, faro, ['fijada'])).text, /Las fijadas no se tocan/)
  assert.match(curator(app, faro, [{ action: 'delete', name: 'suya', absorbed_into: 'compra-fruta' }]).text, /la guardó el agente en una conversación con tu persona/)
  assert.equal(curator(app, faro, [{ action: 'patch', name: 'suya', old_string: '## Pasos', new_string: '## Fruta\nCompra fruta de temporada, madura, en el mercado.\n## Verdura\nElige verdura fresca del día y pide que la pesen aparte.\n## Pasos' }], read(app, faro, ['suya'])).ok, true)
  assert.equal(curator(app, faro, [{ action: 'delete', name: 'compra-fruta', absorbed_into: 'suya' }]).ok, true)
  cleanup()
})

test('phase 2: the copy reads both, merges them into the umbrella and archives the sister; its reads do not count as use', async () => {
  const { app, faro, cleanup } = setup()
  skill(app, faro, 'correo-resumen', { body: 'Resume el correo en tres viñetas.', description: 'Cuando pida resumen del correo.' })
  skill(app, faro, 'correo-urgente', { body: 'Marca primero lo urgente del correo.', description: 'Cuando pida lo urgente del correo.' })
  skill(app, faro, 'fijada', { pinned: true })
  // Something new since the last consolidation (a review wrote).
  const s = app.skills.store.live(faro.id, 'correo-urgente')!
  app.skills.store.event({ skill: s, actor: 'review', action: 'patch' })
  fake.curator = [
    () => ({ calls: [{ name: 'skill_view', args: { name: 'correo-resumen' } }, { name: 'skill_view', args: { name: 'correo-urgente' } }] }),
    () => ({ calls: [{ name: 'skill_manage', args: { operations: [{ action: 'patch', name: 'correo-resumen', old_string: '## Pasos', new_string: '## Lo urgente\nMarca primero lo urgente del correo.\n## Pasos' }] } }] }),
    () => ({ calls: [{ name: 'skill_manage', args: { operations: [{ action: 'delete', name: 'correo-urgente', absorbed_into: 'correo-resumen' }] } }] }),
    () => ({ content: 'Junté correo-resumen y correo-urgente.' }),
  ]
  const report = await app.skills.curate({ now: NOW, force: true })
  const first = fake.requests.find(isCurator)!
  assert.equal(first.cacheKey, `skills:${faro.id}`)
  assert.equal(first.reasoning, 'low')
  assert.match(first.system, /Eres el conservador de las habilidades de Faro/)
  const prompt = first.messages[0]!.content
  assert.match(prompt, /^Esta pasada sirve para CONSTRUIR PARAGUAS/)
  assert.match(prompt, /- correo-resumen · origen=revisión · estado=activa · rutina=no · usos=0/)
  assert.match(prompt, /## Pares parecidos \(calculado por Faro; puede equivocarse\)\n- correo-resumen ↔ correo-urgente \(0,\d\d\)/)
  assert.doesNotMatch(prompt, /- fijada ·/)
  assert.deepEqual(first.tools.map((t) => t.name), ['skills_list', 'skill_view', 'skill_manage'])
  assert.deepEqual(report.agents[0]!.merged, [['correo-urgente', 'correo-resumen']])
  assert.equal(app.skills.store.named(faro.id, 'correo-urgente')!.state, 'archived')
  assert.equal(app.skills.store.live(faro.id, 'correo-resumen')!.useCount, 0, 'the curator\'s reads are not uses')
  assert.ok(app.db.setting<Record<string, string>>('skills.curator.consolidated', {})[faro.id])
  cleanup()
})

// ── 57–58 · When phase 2 runs ──────────────────────────────────────────────────────────────────────────────────

test('phase 2: nothing new or switched off means no model call; a pass cut by the budget finishes at the next upkeep', async () => {
  const { app, faro, cleanup } = setup()
  skill(app, faro, 'correo-resumen')
  skill(app, faro, 'correo-urgente')
  await app.skills.curate({ now: NOW, force: true })
  assert.equal(fake.requests.length, 0, 'nothing written by a review or a conversation since')
  app.skills.store.event({ skill: app.skills.store.live(faro.id, 'correo-urgente')!, actor: 'turn', action: 'create' })
  app.db.setSetting('skills.curator.consolidate', false)
  await app.skills.curate({ now: NOW, force: true })
  assert.equal(fake.requests.length, 0, 'consolidation off')
  app.db.setSetting('skills.curator.consolidate', true)
  const id = `spd_${Date.now()}`
  app.db.insert('model_spend', { id, created_at: new Date().toISOString(), day: localDay(), month: localMonth(), provider: 'fake-cur', model: 'm', purpose: 'skills', state: 'settled', reserved_usd: 2, cost_usd: 2 })
  const cut = await app.skills.curate({ now: NOW, force: true })
  assert.equal(cut.agents[0]!.pending, true)
  assert.deepEqual(app.db.setting('skills.curator.pending', []), [faro.id])
  assert.equal(fake.requests.length, 0)
  app.db.run('DELETE FROM model_spend WHERE id = ?', id)
  // Not a week later: the next upkeep with her away finishes the pending agent.
  fake.curator = [() => ({ content: 'Nada que juntar.' })]
  await app.skills.maybeCurate(new Date(Date.parse(app.db.setting('skills.curator.lastRunAt', '')) + 3_600_000 * 3))
  assert.equal(fake.requests.filter(isCurator).length, 1)
  assert.deepEqual(app.db.setting('skills.curator.pending', ['x']), [])
  assert.ok(app.db.setting<Record<string, string>>('skills.curator.consolidated', {})[faro.id])
  cleanup()
})

test('curator: an agent with a review running or scheduled is skipped and left pending', async () => {
  const { app, faro, cleanup } = setup()
  skill(app, faro, 'a')
  const c = app.conversations.create(faro.id)
  ;(app.skills as any).timers.set(c.id, { first: Date.now(), timer: setTimeout(() => undefined, 1) })
  const r = await app.skills.curate({ now: NOW, force: true })
  assert.equal(r.agents[0]!.skipped, 'review')
  assert.deepEqual(app.db.setting('skills.curator.pending', []), [faro.id])
  ;(app.skills as any).timers.clear()
  cleanup()
})

// ── 59 · Sensitive lines when merging ──────────────────────────────────────────────────────────────────────────

test('phase 2: a sensitive line may move from a sister into an umbrella (which turns sensitive), a new one may not', async () => {
  const { app, faro, cleanup } = setup()
  const line = 'Si nota ansiedad antes de la cita, propón respirar dos minutos.'
  const sister = skill(app, faro, 'cita-medica-preparar', { body: line, description: 'Cuando prepare una cita.' })
  app.skills.store.setTopic(sister.id, 'salud')
  skill(app, faro, 'agenda-citas', { body: 'Apunta la cita en el calendario.', description: 'Cuando apunte una cita.' })
  const marks = read(app, faro, ['agenda-citas'])
  assert.equal(curator(app, faro, [{ action: 'patch', name: 'agenda-citas', old_string: '## Pasos', new_string: `## Antes de la cita\n${line}\n## Pasos` }], marks).ok, true)
  assert.equal(app.skills.store.live(faro.id, 'agenda-citas')!.sensitiveCategory, 'salud')
  assert.match(curator(app, faro, [{ action: 'patch', name: 'agenda-citas', old_string: '## Pasos', new_string: '## Medicación\nRecuérdale la medicación de la tensión.\n## Pasos' }], read(app, faro, ['agenda-citas'])).text, /tema delicado/)
  cleanup()
})

test('curator replay: precise age boundaries preserve package fingerprints, real uses, taught and pinned skills', async () => {
  const { app, faro, cleanup } = setup()
  try {
    app.db.setSetting('skills.curator.consolidate', false)
    const store = app.skills.store
    const make = (name: string) => skill(app, faro, name, { created: 0 })
    const dated = make('muestras-archivo')
    const twice = make('muestras-dos-usos')
    const pinned = make('muestras-fijadas')
    store.setPinned(pinned.id, true)
    const taught = make('muestras-ensenadas')
    store.markTaught(taught.id)
    store.setFile(dated.id, 'references/colores.md', 'Escala de ámbar y añil.\n')
    store.setFile(dated.id, 'templates/tarjeta.txt', 'Fila\tColor\n1\tAñil\n')
    const digests = () => Object.fromEntries([['SKILL.md', store.get(dated.id)!.content], ...store.files(dated.id).map(f => [f.path, f.content])].map(([path, bytes]) => [path, sha256(bytes!)]))
    const originals = digests()
    store.viewed(twice.id, undefined, 'take-1')
    store.viewed(twice.id, undefined, 'take-1')
    store.viewed(twice.id, undefined, 'take-2')
    app.db.run('UPDATE skills SET last_used_at=?, last_viewed_at=? WHERE id=?', NOW.toISOString(), NOW.toISOString(), twice.id)
    assert.equal(store.get(twice.id)!.useCount, 2)
    for (const [age, expected, repeated] of [[13, 'active', 'active'], [14, 'stale', 'stale'], [29, 'stale', 'stale'], [30, 'archived', 'stale'], [99, 'archived', 'stale'], [100, 'archived', 'archived']] as const) {
      await app.skills.curate({ now: new Date(NOW.getTime() + age * DAY), force: true })
      assert.deepEqual([store.get(dated.id)!.state, store.get(twice.id)!.state, store.get(pinned.id)!.state, store.get(taught.id)!.state], [expected, repeated, 'active', 'active'], `day ${age}`)
    }
    const conversation = app.conversations.create(faro.id)
    const manage = (operations: unknown) => applyOperations({ app, agent: faro, actor: 'turn', clean: true, conversationId: conversation.id, runId: 'restore-sample' }, operations)
    assert.ok(manage([{ action: 'restore', name: dated.name }]).ok)
    assert.deepEqual(digests(), originals)
    const template = async () => {
      const view = skillTools.find(t => t.name === 'skill_view')!
      const ask = { name: dated.name, file_path: 'templates/tarjeta.txt' }
      const rendered = await view.run(ask, { app, agent: faro, conversationId: conversation.id, runId: 'read-sample', signal: new AbortController().signal, depth: 0, tainted: false })
      return rendered.content.split('\n').find(row => /^\d+\t/.test(row))
    }
    assert.equal(await template(), '1\tAñil')
    const edit = manage([{ action: 'patch', name: dated.name, file_path: 'templates/tarjeta.txt', old_string: '1\tAñil', new_string: '2\tÍndigo' }])
    assert.ok(edit.ok, edit.text)
    const revision = store.lastEvent(dated.id)!
    assert.notDeepEqual(digests(), originals)
    assert.equal(await template(), '2\tÍndigo')
    assert.ok(manage([{ action: 'undo', name: dated.name, event_id: revision.id }]).ok)
    assert.deepEqual(digests(), originals)
    assert.equal(await template(), '1\tAñil')
  } finally { cleanup() }
})

test('curator replay: a retried jump across midnight and a backward clock wait for the configured observation interval', async () => {
  const { app, faro, cleanup } = setup()
  try {
    app.db.setSetting('skills.curator.consolidate', false)
    for (let i = 0; i < 11; i++) skill(app, faro, `muestra-salto-${i}`, { created: 0 })
    app.db.setSetting('skills.curator.intervalHours', 36)
    const pass = (when: number) => app.skills.curate({ now: new Date(when), force: true })
    const count = (state: string) => app.db.get('SELECT COUNT(*) AS n FROM skills WHERE state=?', state)!.n
    const jumped = NOW.getTime() + 140 * DAY + DAY / 2 - 1000 // 23:59:59 UTC
    const hour = 3_600_000
    await pass(jumped)
    await pass(jumped + 15_000)
    assert.equal(count('archived'), 0, 'fifteen seconds across midnight is not another observation')
    await pass(NOW.getTime() + 13 * DAY)
    assert.equal(count('active'), 11, 'putting the clock right reactivates a young skill')
    await pass(jumped)
    const stillOld = jumped - 4 * DAY
    await pass(stillOld) // the clock moves back, but these skills are still past the archive age
    await pass(stillOld + 36 * hour - 1)
    assert.equal(count('archived'), 0, 'restart the observation at the corrected time')
    await pass(stillOld + 36 * hour)
    assert.equal(count('archived'), 10)
    await pass(stillOld + 72 * hour)
    assert.equal(count('archived'), 11)
  } finally { cleanup() }
})

test('curator replay: the oldest paused routine still protects a shared skill after ten newer routines disappear', async () => {
  const { app, faro, cleanup } = setup()
  try {
    app.db.setSetting('skills.curator.consolidate', false)
    const store = app.skills.store
    const used = skill(app, faro, 'muestrario-compartido')
    const inherited = skill(app, faro, 'muestrario-consolidado')
    const routines = Array.from({ length: 11 }, (_, i) => app.tasks.create({ agentId: faro.id, title: `Examina muestra ${i}`, instructions: 'Revisar el tono.', schedule: { type: 'daily', time: '08:00' } }))
    for (const routine of routines) store.viewed(used.id, routine.id, 'turn-' + routine.id)
    store.addRoutines(inherited.id, routines.map(r => r.id))
    app.tasks.update(routines[0]!.id, { enabled: false })
    for (const routine of routines.slice(1)) app.tasks.delete(routine.id)
    await app.skills.curate({ now: new Date(Date.now() + 150 * DAY), force: true })
    for (const s of [used, inherited]) assert.equal(store.get(s.id)!.state, 'active', s.name)
    app.tasks.delete(routines[0]!.id)
    await app.skills.curate({ now: new Date(Date.now() + 151 * DAY), force: true })
    for (const s of [used, inherited]) assert.equal(store.get(s.id)!.state, 'archived')
  } finally { cleanup() }
})

test('curator replay: shrinking a suspect cohort cannot release the remaining skills, while normal expiry has no extra wait', async () => {
  const { app, faro, cleanup } = setup()
  try {
    app.db.setSetting('skills.curator.consolidate', false)
    const store = app.skills.store
    const pass = (days: number, seconds = 0) => app.skills.curate({ now: new Date(NOW.getTime() + days * DAY + seconds * 1000), force: true })
    const usual = skill(app, faro, 'catalogo-habitual', { created: 0 })
    await pass(29)
    assert.equal(store.get(usual.id)!.state, 'stale')
    await pass(30)
    assert.equal(store.get(usual.id)!.state, 'archived')
    const group = Array.from({ length: 11 }, (_, i) => skill(app, faro, `pigmento-nuevo-${i}`, { created: 0 }))
    await pass(140)
    for (const s of group.slice(2)) store.setPinned(s.id, true)
    await pass(140, 15)
    assert.deepEqual(group.slice(0, 2).map(s => store.get(s.id)!.state), ['stale', 'stale'])
    // A genuine use invalidates its previous observation, even if the incorrect clock still thinks it is old.
    store.viewed(group[0]!.id, undefined, 'genuine-use')
    await pass(147)
    assert.deepEqual(group.slice(0, 2).map(s => store.get(s.id)!.state), ['stale', 'archived'])
    await pass(154)
    assert.equal(store.get(group[0]!.id)!.state, 'archived')
    assert.equal(app.db.get('SELECT 1 FROM settings WHERE key=?', `skills.curator.archiveObservations:${faro.id}`), undefined)
  } finally { cleanup() }
})
