import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '../src/tools/types.ts'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { carryBank } = await import('../src/services/bank-context.ts')
const { openCodeWait, closeCodeWait, MASK } = await import('../src/services/codes.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tree-'))
  const app = new App({ dataDir: dir })
  app.seed()
  return {
    app,
    cleanup() {
      app.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('Conversational Tree: multi-topic work -> personal fork -> inertia -> switch back + unified chronological stream', async () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const trunkId = app.branches.ensureTrunk(main.id)
    assert.ok(trunkId)

    // 1. User spends time talking about work/Faro deployment in an active branch
    const work = app.branches.forkBranch(main.id, { title: 'Despliegue Faro servidor' })
    app.conversations.add(work.id, { role: 'user', content: 'Vamos a revisar el despliegue del servidor de Faro en GitHub y macOS', source: 'mac' })
    app.conversations.add(work.id, { role: 'assistant', content: 'Perfecto, revisemos el servidor de Faro.', source: 'agent' })
    app.conversations.add(work.id, { role: 'user', content: 'También comprueba la notarización del DMG y el túnel Tailscale', source: 'mac' })
    app.conversations.add(work.id, { role: 'assistant', content: 'Notarización y Tailscale verificados.', source: 'agent' })
    app.branches.recordTurnSummary(work.id)

    const t0 = Date.now()
    // 2. Short continuative follow-up within inertia window -> STAY on work branch (0 ms inertia)
    const stay = await app.branchRouter.route(main.id, 'sí, perfecto, sigue con eso', { useModel: false, nowMs: t0 + 60_000 })
    assert.equal(stay.action, 'stay')
    assert.equal(stay.branchId, work.id)
    assert.equal(stay.tier, 'inertia')

    // 3. Sudden substantive switch to a completely new personal topic -> FORK clean branch
    const firstIdea = 'Oye necesito ideas de regalo de cumpleaños para mi mamá que le gusta la jardinería'
    const lead = await app.branchRouter.route(main.id, firstIdea, { useModel: false, nowMs: t0 + 120_000 })
    assert.equal(lead.branchId, work.id)
    assert.equal(lead.hint, 'new')
    app.conversations.add(work.id, { role: 'user', source: 'mac', content: firstIdea, meta: { branchHint: lead.hint } })
    const fork = await app.branchRouter.route(main.id, 'Para su cumpleaños quiero comparar otros regalos de jardinería', { useModel: false, nowMs: t0 + 150_000 })
    assert.equal(fork.action, 'fork')
    assert.notEqual(fork.branchId, work.id)
    app.conversations.add(fork.branchId, { role: 'user', content: 'Oye necesito ideas de regalo de cumpleaños para mi mamá que le gusta la jardinería', source: 'mac' })
    app.conversations.add(fork.branchId, { role: 'assistant', content: 'Te propongo un kit de bonsái o herramientas japonesas.', source: 'agent' })
    app.branches.recordTurnSummary(fork.branchId)

    // 4. User returns to work topic -> automatically SWITCHES back to work branch!
    const deployment = '¿Cómo quedó el despliegue del servidor de Faro y la notarización del DMG?'
    const revisit = await app.branchRouter.route(main.id, deployment, { useModel: false, nowMs: t0 + 280_000 })
    assert.equal(revisit.branchId, fork.branchId)
    assert.equal(revisit.hint, work.id)
    app.conversations.add(fork.branchId, { role: 'user', source: 'mac', content: deployment, meta: { branchHint: revisit.hint } })
    const back = await app.branchRouter.route(main.id, 'Revisemos la notarización del DMG y el despliegue en GitHub', { useModel: false, nowMs: t0 + 300_000 })
    assert.equal(back.action, 'switch')
    assert.equal(back.branchId, work.id)

    // 5. Explicit fresh topic phrase -> FORK new branch
    const fresh = await app.branchRouter.route(main.id, 'tema nuevo: planificar viaje a Kioto en primavera', {
      useModel: false,
      nowMs: t0 + 400_000,
    })
    assert.equal(fresh.action, 'fork')
    assert.notEqual(fresh.branchId, work.id)
    assert.notEqual(fresh.branchId, fork.branchId)

    // 6. Unified stream merges all non-incognito branches in strict global chronological order
    const stream = app.branches.unifiedStream(main.id, { limit: 50 })
    assert.equal(stream.messages.length, 8)
    for (let i = 1; i < stream.messages.length; i++) {
      assert.ok(stream.messages[i]!.seq > stream.messages[i - 1]!.seq)
    }
    const branchIdsInStream = new Set(stream.messages.map((m) => m.branchId))
    assert.ok(branchIdsInStream.has(work.id))
    assert.ok(branchIdsInStream.has(fork.branchId))

    // 7. Tree map lists sibling branches for Layer C self-correction
    const map = app.branches.treeMapSection(main.id, work.id)
    assert.ok(map.includes(fork.branchId))
    assert.ok(!map.includes(work.id))
  } finally {
    cleanup()
  }
})

test('Conversational Tree: security isolation prevents bridging bank or incognito branches into clean/tainted branches', async () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const cleanBranch = app.branches.forkBranch(main.id, { title: 'Trabajo general' })
    const bankBranch = app.branches.forkBranch(main.id, { title: 'Movimientos BBVA' })
    carryBank(app.db, bankBranch.id, 2)
    app.conversations.add(bankBranch.id, { role: 'user', content: 'Saldo actual 5000 EUR en cuenta', source: 'mac' })
    app.branches.recordTurnSummary(bankBranch.id)

    const incognito = app.conversations.create(main.id, 'chat', 'Privado', true)
    app.conversations.add(incognito.id, { role: 'user', content: 'secreto efímero', source: 'mac' })

    // Higher-bank branch cannot bridge into bank=0 branch
    const bridge = app.branches.bridgeContext(cleanBranch.id, [bankBranch.id, incognito.id])
    assert.equal(bridge, '')

    // Incognito never appears in unified stream or branch listing
    const stream = app.branches.unifiedStream(main.id, { limit: 50 })
    assert.ok(!stream.messages.some((m) => m.conversationId === incognito.id))
    assert.ok(!app.branches.listBranches(main.id).some((b) => b.id === incognito.id))

    // Sensitive medical content never leaks into branch_meta or treeMapSection
    const medBranch = app.branches.forkBranch(main.id, { title: 'Consulta' })
    app.conversations.add(medBranch.id, { role: 'user', content: 'Me diagnosticaron hipotiroidismo y tomo levotiroxina', source: 'mac' })
    app.branches.recordTurnSummary(medBranch.id)
    const mapText = app.branches.treeMapSection(main.id, cleanBranch.id)
    assert.doesNotMatch(mapText, /hipotiroid|levotirox/i)

    // Active-interaction guard: never switches or forks away while an open ask awaits reply on active branch
    app.branches.setActiveBranch(cleanBranch.id)
    app.db.run(
      `INSERT INTO asks (id, agent_id, conversation_id, thread, question, options, status, expires_at, created_at, updated_at)
       VALUES ('ask_guard_1', ?, ?, 't', '¿Qué cuenta uso?', '[]', 'open', '2099-01-01T00:00:00.000Z', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')`,
      main.id,
      cleanBranch.id,
    )
    const guarded = await app.branchRouter.route(main.id, 'Usa mi cuenta personal de vacaciones en Tokio y reserva hotel', { useModel: false })
    assert.equal(guarded.action, 'stay')
    assert.equal(guarded.branchId, cleanBranch.id)
    assert.equal(guarded.reason, 'active-interaction-guard')
  } finally {
    cleanup()
  }
})

test('branch tools and prompt context respect ownership, bank scope and external provenance', async t => {
  const { app, cleanup } = makeApp()
  t.after(cleanup)
  const agent = app.agents.main()!, conversationId = app.branches.ensureTrunk(agent.id)
  const ctx = { app, agent, conversationId, signal: new AbortController().signal } as ToolContext
  const tools = toolsFor(app, agent)
  const run = (name: string, args = {}) => tools.find(tool => tool.name === name)!.run(args, ctx)
  const outside = app.branches.forkBranch(agent.id, { title: 'Archivo de astronomía' })
  app.conversations.add(outside.id, { role: 'assistant', content: 'Carta celeste', source: 'agent' })
  app.db.run('UPDATE conversations SET tainted = 1 WHERE id = ?', outside.id)
  const bank = app.branches.forkBranch(agent.id, { title: 'Extracto familiar' })
  carryBank(app.db, bank.id, 2)
  app.conversations.add(bank.id, { role: 'user', content: 'Revisar noviembre', source: 'mac' })
  const map = app.branches.treeMapSection(agent.id, conversationId)
  assert.ok(!map.includes(outside.id) && !map.includes(bank.id))
  const list = await run('branch_list')
  assert.ok(list.content.includes(outside.id) && !list.content.includes(bank.id))
  assert.equal(list.tainted, true)
  const result = await run('branch_search', { query: 'astronomía' })
  assert.ok(result.content.includes(outside.id))
  assert.equal(result.tainted, true)
  assert.equal((await run('branch_open', { branch_id: outside.id })).tainted, true)
  const retired = app.agents.create({ template: 'research', provider: 'local', model: 'historic' })
  const historic = app.branches.forkBranch(retired.id, { title: 'Archivo anterior' })
  assert.match((await run('branch_open', { branch_id: historic.id })).content, /restringida/)
  assert.equal(app.branches.bridgeContext(conversationId, [historic.id]), '')
  assert.match((await run('dossier_inspect')).content, /dossier/)
})

test('Conversational Tree: exposes native branch/dossier tools and keeps Layer A system prompt byte-identical across branches', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const tools = toolsFor(app, main)
    const names = tools.map((t) => t.name)
    assert.ok(names.includes('branch_list'))
    assert.ok(names.includes('branch_open'))
    assert.ok(names.includes('branch_search'))
    assert.ok(names.includes('dossier_inspect'))

    // Layer A system prompt is identical across sibling branches (maximizing Prompt Cache reuse!)
    const b1 = app.branches.forkBranch(main.id, { title: 'Rama A' })
    const b2 = app.branches.forkBranch(main.id, { title: 'Rama B' })
    const p1 = systemPrompt(app, main, tools)
    const p2 = systemPrompt(app, main, tools)
    assert.equal(p1, p2)
    assert.notEqual(b1.id, b2.id)
  } finally {
    cleanup()
  }
})

test('Conversational Tree: operational follow-ups stay put, empty Nuevo tema stays & reuses, and recency bridges prevent amnesia', async () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const trunkId = app.branches.ensureTrunk(main.id)

    // Populate a branch with an ongoing account connection.
    const alexa = app.branches.forkBranch(main.id, { title: 'Conectar Alexa MCP' })
    app.conversations.add(alexa.id, { role: 'user', content: 'Instala y conecta el servidor MCP de Alexa con mi cuenta de Amazon', source: 'mac' })
    app.conversations.add(alexa.id, { role: 'assistant', content: 'Abrí Amazon en el navegador de Faro para iniciar sesión.', source: 'agent' })
    app.conversations.add(alexa.id, { role: 'user', content: MASK, source: 'code' })
    app.branches.recordTurnSummary(alexa.id)

    // Masked code bubbles never pollute topic_summary and stopwords never pollute entities
    const meta = app.branches.getBranch(alexa.id)!
    assert.doesNotMatch(meta.topicSummary, /••••••/)
    assert.match(meta.topicSummary, /Alexa/i)
    assert.ok(!meta.entities.includes('los') && !meta.entities.includes('con'))

    const t0 = Date.now()
    // 1. Short operational follow-up ("a ver usa el navegador de mi mac") stays in active branch — never kicked to Trunk!
    const op = await app.branchRouter.route(main.id, 'a ver usa el navegador de mi mac', { useModel: false, nowMs: t0 + 15_000 })
    assert.equal(op.action, 'stay')
    assert.equal(op.branchId, alexa.id)
    assert.notEqual(op.branchId, trunkId)

    // 2. Waiting 2FA code guards against switching away even on a totally different topic
    const wait = openCodeWait(alexa.id, { kind: 'field', surface: 'browser', place: 'amazon.com', looking: true }, () => {})
    try {
      const guarded = await app.branchRouter.route(main.id, 'Cambiando de tema: busca hoteles baratos en Lisboa para agosto', { useModel: false, nowMs: t0 + 20_000 })
      assert.equal(guarded.action, 'stay')
      assert.equal(guarded.branchId, alexa.id)
      assert.equal(guarded.reason, 'active-interaction-guard')
    } finally {
      wait.close()
      closeCodeWait(alexa.id)
    }

    // 3. Freshly opened empty "Nuevo tema" stays put and auto-titles even when other branches have messages
    const fresh = app.branches.forkBranch(main.id, { title: 'Nuevo tema' })
    // Calling forkBranch again for a generic Nuevo tema reuses the unused empty branch instead of piling up ghosts!
    const reused = app.branches.forkBranch(main.id, { title: 'Nuevo tema' })
    assert.equal(reused.id, fresh.id)
    const first = await app.branchRouter.route(main.id, 'Quiero planear una ruta de senderismo por Pirineos', {
      useModel: false,
      currentBranchId: fresh.id,
      nowMs: t0 + 30_000,
    })
    assert.equal(first.action, 'stay')
    assert.equal(first.branchId, fresh.id)
    assert.equal(first.reason, 'first-message')
    assert.notEqual(app.branches.getBranch(fresh.id)!.title, 'Nuevo tema')

    // 4. Switching/forking quickly from a mature active branch attaches a recency bridge so Faro keeps continuity
    app.conversations.add(alexa.id, { role: 'user', content: 'Listo con Amazon', source: 'mac' })
    app.conversations.add(alexa.id, { role: 'assistant', content: 'Perfecto, Alexa MCP quedó conectado.', source: 'agent' })
    app.branches.recordTurnSummary(alexa.id)
    const insurance = 'Oye ahora necesito comparar seguros médicos privados para familia en Madrid'
    const potential = await app.branchRouter.route(main.id, insurance, { useModel: false, currentBranchId: alexa.id, nowMs: t0 + 55_000 })
    assert.equal(potential.hint, 'new')
    app.conversations.add(alexa.id, { role: 'user', source: 'mac', content: insurance, meta: { branchHint: potential.hint } })
    const forked = await app.branchRouter.route(main.id, 'Busca seguros médicos con cobertura familiar en Madrid', {
      useModel: false,
      currentBranchId: alexa.id,
      nowMs: t0 + 60_000,
    })
    assert.equal(forked.action, 'fork')
    assert.deepEqual(forked.bridgeIds, [alexa.id])
    const bridges = app.db.all<{ to_branch_id: string }>('SELECT to_branch_id FROM branch_bridges WHERE from_branch_id = ?', forked.branchId)
    assert.equal(bridges.length, 1)
    assert.equal(bridges[0]!.to_branch_id, alexa.id)
  } finally {
    cleanup()
  }
})

test('two immediate corrections can revisit different topics, a missing topic forks once and a focused send stays there', async () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!
    const trunk = app.branches.ensureTrunk(agent.id)
    const garden = app.branches.forkBranch(agent.id, { title: 'Huerto de azotea' }).id
    const pottery = app.branches.forkBranch(agent.id, { title: 'Taller de cerámica' }).id
    const put = (id: string, content: string) => app.conversations.add(id, { role: 'user', source: 'mac', content })
    put(garden, 'Albahaca y riego por goteo en el huerto. Aquí también mencioné el taller de cerámica.')
    put(pottery, 'El horno del taller de cerámica sirve para cocer arcilla.')
    const route = (currentBranchId: string, text: string, pinnedBranchId?: string) =>
      app.branchRouter.route(agent.id, text, { currentBranchId, pinnedBranchId, useModel: false })
    assert.equal((await route(garden, 'No me refiero al taller de cerámica')).branchId, garden)
    assert.equal((await route(garden, 'No me refiero al huerto, sino al taller de cerámica')).branchId, pottery)
    assert.equal((await route(trunk, 'Lo de cerámica')).branchId, pottery)
    const changed = await route(pottery, 'No, me refiero al huerto de azotea')
    assert.equal(changed.branchId, garden)
    assert.deepEqual(changed.bridgeIds, [])
    assert.equal((await route(garden, 'No, me refiero al taller de cerámica')).branchId, pottery)
    assert.equal((await route(pottery, 'No, me refería al huerto de azotea')).branchId, garden)
    assert.equal((await route(garden, 'Me refería al taller de cerámica, no al huerto de azotea')).branchId, pottery)
    assert.equal((await route(pottery, 'No me refería al huerto de azotea')).branchId, pottery)
    const missingText = 'Me refiero al plano de la librería del pasillo'
    const firstLook = await route(pottery, missingText)
    assert.equal(firstLook.hint, 'new')
    app.conversations.add(pottery, { role: 'user', source: 'mac', content: missingText, meta: { branchHint: firstLook.hint } })
    const missing = await route(pottery, 'Me refiero a la librería del pasillo y sus estantes')
    assert.equal(missing.action, 'fork')
    assert.deepEqual(missing.bridgeIds, [])
    put(missing.branchId, 'Planos de la librería del pasillo')
    assert.equal((await route(missing.branchId, 'Sí, sigue')).branchId, missing.branchId)
    assert.equal((await route(garden, 'Me refiero al horno de cerámica', garden)).branchId, garden)
    const latest = app.branches.unifiedStream(agent.id, { limit: 2 })
    const older = app.branches.unifiedStream(agent.id, { beforeSeq: latest.messages[0]!.seq, limit: 2 })
    assert.deepEqual([...older.messages, ...latest.messages].map(m => m.branchId), [garden, pottery, pottery, missing.branchId])

    // Both the automatic router and the model's branch_search have bounded candidate pools.
    for (let i = 0; i < 105; i++) app.branches.forkBranch(agent.id, { title: 'Otros asuntos ' + i })
    app.db.run("UPDATE branch_meta SET last_routed_at = '2020-02-01' WHERE conversation_id = ?", pottery)
    assert.ok(!app.branches.listBranches(agent.id, { limit: 100 }).some(b => b.id === pottery))
    const mention = await route(garden, 'Taller de cerámica')
    assert.equal(mention.branchId, garden)
    assert.equal(mention.hint, pottery)
    app.db.run("UPDATE branch_meta SET last_routed_at = '2020-02-01' WHERE conversation_id = ?", pottery)
    assert.equal((await route(garden, 'Me refiero al taller de cerámica')).branchId, pottery)
    app.db.run("UPDATE branch_meta SET last_routed_at = '2020-02-01' WHERE conversation_id = ?", pottery)
    assert.equal((await app.branches.searchBranches(agent.id, 'taller de ceramica'))[0]?.id, pottery)
  } finally { cleanup() }
})

test('a passing mention, a correction, a repeated send and a neutral reply are distinct pieces of evidence', async () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!.id
    const garden = app.branches.forkBranch(main, { title: 'El huerto' }).id
    const clay = app.branches.forkBranch(main, { title: 'El taller' }).id
    function put(id: string, content: string, hint?: string) {
      app.conversations.add(id, { role: 'user', source: 'iphone', content, ...(hint ? { meta: { branchHint: hint } } : {}) })
    }
    put(clay, 'Horno de cerámica, temperatura, esmaltes, arcilla y cocción de piezas.')
    put(garden, 'Tengo macetas en la azotea, tomates, riego y sustrato.')
    const say = async (content: string, offset = 0) => {
      const d = await app.branchRouter.route(main, content, { currentBranchId: garden, useModel: false, nowMs: Date.now() + offset })
      put(d.branchId, content, d.hint)
      return d
    }
    const first = 'Me preguntaba cómo influyen los esmaltes en la cocción del horno de cerámica'
    assert.equal((await say(first)).hint, clay)
    const example = await say('Eso solo era un ejemplo. Sigamos con mis macetas.')
    assert.equal(example.branchId, garden)
    assert.equal(example.hint, 'dismissed')
    const again = await say(first)
    assert.equal(again.branchId, garden)
    assert.equal(again.hint, clay)
    assert.equal((await say(first)).branchId, garden) // identical wording is not an independent observation
    assert.equal((await say('Vale')).branchId, garden)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM branch_bridges')!.n, 0)
    const confirmed = await say('La arcilla y los esmaltes necesitan otra temperatura de cocción')
    assert.equal(confirmed.branchId, clay)
    assert.ok(confirmed.earlier)
    const context = app.branches.bridgeContext(clay, confirmed.bridgeIds, [confirmed.earlier])
    assert.match(context, /esmaltes en la cocción/)
    assert.doesNotMatch(context, /Eso solo era un ejemplo|macetas|Vale/)
    for (const seq of confirmed.earlier.seqs) app.db.run('DELETE FROM messages WHERE seq=? AND conversation_id=?', seq, garden)
    assert.equal(app.branches.bridgeContext(clay, confirmed.bridgeIds, [confirmed.earlier]), '')
    // A stale lead and a manually focused send have no vote in a later automatic change.
    put(garden, first, clay)
    const late = await say('La arcilla y los esmaltes necesitan otra temperatura de cocción', 61 * 60_000)
    assert.equal(late.branchId, garden)
    const pinned = await app.branchRouter.route(main, first, { pinnedBranchId: garden, useModel: false })
    assert.equal(pinned.hint, undefined)
  } finally { cleanup() }
})

test('HTTP keeps a provisional turn once across concurrent sends, a Mac restart and a retry after switching', async () => {
  const { createServer } = await import('node:http')
  const { randomUUID } = await import('node:crypto')
  const { Auth } = await import('../src/api/auth.ts')
  const { createApi } = await import('../src/api/http.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-tree-http-'))
  const admin = randomUUID()
  const start = async () => {
    const app = new App({ dataDir: dir })
    app.seed()
    const auth = new Auth(app.db, { admin, strong: randomUUID(), bridge: randomUUID() })
    const server = createServer(createApi(app, auth, { get: () => null, set() {} }))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const post = async (text: string, requestId: string, currentBranchId: string) => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/faro/messages`, {
        method: 'POST', headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
        body: JSON.stringify({ text, currentBranchId, requestId, useModel: false }),
      })
      assert.equal(res.status, 200)
      return await res.json() as { conversationId: string; duplicate?: boolean; decision: { hint?: string } }
    }
    const current = async (agent: string) => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/agents/${agent}/current`, { headers: { authorization: 'Bearer ' + admin } })
      assert.equal(res.status, 200)
      return ((await res.json()) as { id: string }).id
    }
    return { app, post, current, close: async () => { await new Promise<void>(r => server.close(() => r())); await app.stop() } }
  }
  let host = await start()
  try {
    const main = host.app.agents.main()!.id
    const garden = host.app.branches.forkBranch(main, { title: 'Huerto de azotea' }).id
    const pottery = host.app.branches.forkBranch(main, { title: 'Taller de cerámica' }).id
    host.app.conversations.add(garden, { role: 'user', source: 'mac', content: 'Macetas de tomates, albahaca y riego.' })
    host.app.conversations.add(pottery, { role: 'user', source: 'mac', content: 'La cocción del horno de cerámica, la arcilla y los esmaltes.' })
    host.app.branches.setActiveBranch(garden)
    assert.equal(await host.current(main), garden)
    const request = randomUUID()
    const first = 'Me interesan los esmaltes y el horno de cerámica para la cocción'
    const replies = await Promise.all([host.post(first, request, garden), host.post(first, request, garden)])
    assert.ok(replies.every(r => r.conversationId === garden))
    assert.ok(replies.some(r => r.duplicate))
    assert.equal(host.app.db.get<{ hint: string }>("SELECT json_extract(meta,'$.branchHint') AS hint FROM messages WHERE content=?", first)?.hint, pottery)
    await host.close()
    host = await start()
    const ok = await host.post('La arcilla de las piezas necesita otra temperatura de cocción en el horno', randomUUID(), garden)
    assert.equal(ok.conversationId, pottery)
    const replay = await host.post(first, request, pottery)
    assert.ok(replay.duplicate)
    // The topic was confirmed: its opening turn moved to it (memory/branches.ts rehome), and the retry says where it is.
    assert.equal(replay.conversationId, pottery)
    assert.equal(host.app.branches.activeBranchId(main), pottery)
    assert.equal(host.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE content=?', first)?.n, 1)
  } finally {
    await host.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unsupported classifier prediction cannot switch the active branch, even when the classifier claims certainty', async (t) => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const a = app.branches.forkBranch(main.id, { title: 'Huerto' }).id
    const b = app.branches.forkBranch(main.id, { title: 'Cerámica' }).id
    for (const [cid, content] of [[a, 'tomates, bancales y riego'], [b, 'esmaltes y cocción de arcilla']] as const) {
      app.conversations.add(cid, { role: 'user', content, source: 'mac' })
    }
    app.branches.setActiveBranch(a)
    let proposed = b
    let calls = 0
    t.mock.method(app.reflection, 'model', () => ({ provider: main.provider, model: main.model }))
    t.mock.method(app.providers, 'list', () => [{ id: main.provider, enabled: true, configured: true }])
    t.mock.method(app.providers, 'backgroundUseBlocked', () => false)
    t.mock.method(app.providers, 'config', async () => ({}))
    t.mock.method(app.providers, 'get', () => ({ async *chat() {
      calls++
      yield { type: 'text', delta: JSON.stringify({ action: 'switch', branchId: proposed, confirmsEarlier: true }) }
    } }))
    t.mock.method(app, 'memoryEmbedder', async () => undefined)
    for (const text of ['Busco partituras barrocas para la pequeña orquesta de cámara del barrio', 'Quisiera escuchar un clavicémbalo acompañado por dos violines en aquel concierto']) {
      const d = await app.branchRouter.route(main.id, text, { currentBranchId: a })
      assert.equal(d.branchId, a)
      app.conversations.add(a, { role: 'user', source: 'mac', content: text, meta: { branchHint: d.hint } })
    }
    proposed = 'not-a-real-branch'
    const wrong = await app.branchRouter.route(main.id, 'Quisiera afinar instrumentos antiguos antes de la próxima representación musical', { currentBranchId: a })
    assert.equal(wrong.branchId, a)
    assert.equal(app.branches.activeBranchId(main.id), a)
    assert.ok(calls >= 2)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM branch_bridges')!.n, 0)
  } finally { cleanup() }
})

test('an unrelated first guess gives way to two turns on a different new topic', async t => {
  const { app, cleanup } = makeApp()
  t.after(cleanup)
  const agent = app.agents.main()!.id
  const garden = app.branches.forkBranch(agent, { title: 'Huerto' }).id
  for (const content of ['Hay tomates en el bancal.', 'El riego es por goteo.']) {
    app.conversations.add(garden, { role: 'user', content, source: 'mac' })
    app.conversations.add(garden, { role: 'assistant', content: 'De acuerdo.', source: 'agent' })
  }
  const send = async (content: string) => {
    const route = await app.branchRouter.route(agent, content, { currentBranchId: garden, useModel: false })
    const message = app.conversations.add(route.branchId, { role: 'user', content, source: 'iphone', meta: { branchHint: route.hint } })
    return { route, message }
  }
  const book = await send('Estoy buscando una encuadernación resistente para mi cuaderno de bocetos')
  const kiln = await send('Necesito ajustar la temperatura del horno para la primera cocción de cerámica')
  assert.equal(book.route.hint, 'new')
  assert.equal(kiln.route.branchId, garden)
  assert.equal(kiln.route.hint, 'new')
  const glaze = await send('Para la segunda cocción del horno quiero probar un esmalte transparente')
  assert.equal(glaze.route.action, 'fork')
  assert.deepEqual(glaze.route.earlier, { branchId: garden, seqs: [kiln.message.seq] })
  const context = app.branches.bridgeContext(glaze.route.branchId, glaze.route.bridgeIds, [glaze.route.earlier!])
  assert.match(context, /primera cocción/)
  assert.doesNotMatch(context, /encuadernación|cuaderno/)
  assert.deepEqual(app.branches.unifiedStream(agent).messages.slice(-3).map(m => m.id), [book.message.id, kiln.message.id, glaze.message.id])
})

test('courtesy and reordered topic words alone do not confirm a change of context', async () => {
  const { checkTopic } = await import('../src/memory/branch-evidence.ts')
  const content = 'Necesito medir la temperatura del horno de cerámica'
  const check = {
    candidate: 'ceramica', earlier: [{ content, hint: 'ceramica', seq: 1, created_at: new Date().toISOString() }],
    metric: { semantic: 0.9, matched: 4, vec: 0 }, activeScore: 0, otherScore: 0, bestScore: 0.9,
    named: false, explicit: false, modelConfirms: true,
  }
  for (const words of [content, 'Por favor, ' + content, content + ', gracias', 'Horno de cerámica: necesito medir la temperatura']) {
    assert.equal(checkTopic({ ...check, words }).confirmed, false, words)
  }
  assert.equal(checkTopic({ ...check, words: 'El esmalte cambia de color cuando sube la temperatura del horno' }).confirmed, true)
})

test('a classifier cannot join two unrelated new subjects on its own', async () => {
  const { checkTopic } = await import('../src/memory/branch-evidence.ts')
  const row = (content: string, seq: number) => ({ content, seq, hint: 'new', created_at: new Date().toISOString() })
  const previous = row('Busco una encuadernación resistente para mi cuaderno de bocetos', 1)
  const current = 'Necesito ajustar la temperatura del horno para la primera cocción de cerámica'
  const check = { candidate: 'new', words: current, earlier: [previous], activeScore: 0, otherScore: 0, bestScore: 0,
    named: false, explicit: false, modelConfirms: true }
  assert.equal(checkTopic(check).confirmed, false)
  assert.equal(checkTopic({ ...check, words: 'Hay que coser las hojas del cuaderno.' }).confirmed, true)
  // Two corroborating earlier turns can support a third paraphrase the classifier recognizes.
  assert.equal(checkTopic({ ...check, earlier: [row('Quiero coser las páginas de ese cuaderno.', 2), previous],
    words: '¿Cómo se llama esa técnica japonesa de unir hojas?' }).confirmed, true)
})

test('a third clue can resolve a close call, while equally supported alternatives remain provisional', async () => {
  const { checkTopic } = await import('../src/memory/branch-evidence.ts')
  const check = {
    candidate: 'ceramica', words: 'El horno necesita otra cocción',
    earlier: ['Revisa la temperatura del horno', 'La arcilla necesita más calor'].map((content, i) =>
      ({ content, hint: 'ceramica', seq: 12 - i, created_at: new Date().toISOString() })),
    metric: { semantic: 0.60, matched: 2, vec: 0 }, activeScore: 0.52, otherScore: 0.56,
    bestScore: 0.60, named: false, explicit: false, modelConfirms: false,
  }
  assert.equal(checkTopic({ ...check, earlier: check.earlier.slice(0, 1) }).confirmed, false)
  assert.equal(checkTopic(check).confirmed, true)
  assert.equal(checkTopic({ ...check, otherScore: 0.60, modelConfirms: true }).confirmed, false)
})

test('a new topic preserves named empty branches and reuses only the blank placeholder under its parent', () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!.id
    const shelf = app.branches.forkBranch(agent, { title: 'Estantería' })
    const blank = app.branches.forkBranch(agent)
    assert.notEqual(blank.id, shelf.id)
    assert.equal(app.branches.forkBranch(agent).id, blank.id)
    const child = app.branches.forkBranch(agent, { parentId: shelf.id })
    assert.notEqual(child.id, blank.id)
    assert.equal(child.parentId, shelf.id)
    app.branches.updateBranch(child.id, { status: 'archived' })
    assert.equal(app.branches.activeBranchId(agent), app.branches.ensureTrunk(agent))
    assert.equal(app.branches.forkBranch(agent).id, blank.id)
  } finally { cleanup() }
})

test('a delayed embedding only applies to the text it indexed and survives a status-only edit', async () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!.id
    const branch = app.branches.forkBranch(agent, { title: 'Bocetos' })
    const embedder = {
      model: 'local/test',
      embed: async (texts: string[]) => texts.map(() => Float32Array.of(1, 0)),
    }
    await app.branches.embedPending({ ...embedder, embed: async texts => {
      app.branches.updateBranch(branch.id, { title: 'Grabados' })
      return embedder.embed(texts)
    } })
    assert.equal(app.branches.getBranch(branch.id)?.hasEmbedding, false)
    await app.branches.embedPending(embedder)
    app.branches.updateBranch(branch.id, { status: 'dormant' })
    assert.equal(app.branches.getBranch(branch.id)?.hasEmbedding, true)
    app.titles.rename(branch.id, 'Cuaderno de grabados')
    assert.equal(app.branches.getBranch(branch.id)?.hasEmbedding, false)
    app.branches.updateBranch(app.branches.ensureTrunk(agent), { status: 'archived' })
    assert.equal(app.branches.getBranch(app.branches.ensureTrunk(agent))?.status, 'active')
  } finally { cleanup() }
})

test('global paging crosses a stretch of private history without a missing or repeated public message', () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!.id
    const trunk = app.branches.ensureTrunk(agent)
    const branch = app.branches.forkBranch(agent, { title: 'Atlas' }).id
    const privateId = app.conversations.create(agent, 'chat', '', true).id
    const put = (id: string, text: string) => app.conversations.add(id, { role: 'user', content: text, source: 'mac' })
    const first = put(trunk, 'A')
    const second = put(branch, 'B')
    for (let i = 0; i < 50; i++) put(privateId, String(i))
    const latest = put(branch, 'C')
    const page = app.branches.unifiedStream(agent, { limit: 2 })
    assert.deepEqual(page.messages.map(m => m.id), [second.id, latest.id])
    assert.ok(page.hasMore)
    const earlier = app.branches.unifiedStream(agent, { limit: 2, beforeSeq: second.seq })
    assert.ok(earlier.messages.some(m => m.id === first.id))
    assert.ok(earlier.messages.every(m => m.seq < second.seq && m.conversationId !== privateId))
    assert.deepEqual(app.branches.unifiedStream(agent, { branchId: branch, limit: 2 }).messages.map(m => m.id), [second.id, latest.id])
  } finally { cleanup() }
})

test('a sensitive branch stays out of the background index without blocking the next eligible branch', async () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!.id
    const publicBranch = app.branches.forkBranch(agent, { title: 'Bocetos del bosque' })
    const personal = app.branches.forkBranch(agent, { title: 'Mi diagnóstico médico' })
    const seen: string[] = []
    const embedder = { model: 'test/model', embed: async (texts: string[]) => {
      seen.push(...texts)
      return texts.map(() => Float32Array.of(1, 0))
    } }
    for (let i = 0; i < 3; i++) await app.branches.embedPending(embedder, 1)
    assert.ok(app.branches.getBranch(publicBranch.id)?.hasEmbedding)
    assert.equal(app.branches.getBranch(personal.id)?.hasEmbedding, false)
    assert.ok(seen.every(s => !s.includes(personal.title)))
  } finally { cleanup() }
})

test('removing a parent keeps named branches and their history under a single surviving trunk', () => {
  const { app, cleanup } = makeApp()
  try {
    const agent = app.agents.main()!.id
    const original = app.branches.ensureTrunk(agent)
    const parent = app.branches.forkBranch(agent, { title: 'Encuadernación' })
    const child = app.branches.forkBranch(agent, { title: 'Lomos de tela', parentId: parent.id })
    const message = app.conversations.add(child.id, { role: 'user', content: 'Lino y algodón', source: 'mac' })
    app.conversations.delete(parent.id)
    assert.equal(app.branches.getBranch(child.id)?.parentId, original)
    app.conversations.delete(original)
    const root = app.branches.ensureTrunk(agent)
    assert.notEqual(root, child.id)
    assert.equal(app.branches.getBranch(root)?.parentId, null)
    assert.equal(app.branches.getBranch(child.id)?.parentId, root)
    assert.equal(app.branches.getBranch(child.id)?.title, 'Lomos de tela')
    assert.ok(app.branches.unifiedStream(agent).messages.some(m => m.id === message.id && m.branchId === child.id))
  } finally { cleanup() }
})
