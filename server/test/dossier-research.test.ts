import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { personalizedPageRank, reciprocalRankFusion } = await import('../src/memory/graph-rank.ts')

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-dossier-'))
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

test('Graph ranking: RRF merges multiple lists and PPR propagates score across 2-hop edges', () => {
  const fused = reciprocalRankFusion([
    ['n1', 'n2', 'n3'],
    ['n2', 'n4', 'n1'],
  ])
  assert.ok((fused.get('n2') ?? 0) > (fused.get('n3') ?? 0))
  assert.ok((fused.get('n1') ?? 0) > (fused.get('n4') ?? 0))

  const seeds = new Map([['n1', 1]])
  const ppr = personalizedPageRank(seeds, [
    { from: 'n1', to: 'n2', weight: 1 },
    { from: 'n2', to: 'n3', weight: 1 },
  ])
  assert.ok((ppr.get('n1') ?? 0) > (ppr.get('n2') ?? 0))
  assert.ok((ppr.get('n2') ?? 0) > (ppr.get('n3') ?? 0))
  assert.ok((ppr.get('n3') ?? 0) > 0)
})

test('Dossier: enforces citations, bi-temporal invalidation, user-edit lock and hypothesis quarantine/promotion', () => {
  const { app, cleanup } = makeApp()
  try {
    // Rejects research node without verifiable evidence
    const uncited = app.dossier.upsertNode({
      domain: 'preferences',
      layer: 2,
      title: 'Sin evidencia',
      summary: 'No debe guardarse',
      evidenceIds: [],
      origin: 'research',
    })
    assert.equal(uncited, null)

    // Layer 4 hypothesis stays quarantined from model until >= 2 distinct days
    const hypDay1 = app.dossier.upsertNode({
      domain: 'hypothesis',
      layer: 4,
      title: 'Prefiere trabajar de noche',
      summary: 'Suele enviar encargos técnicos después de las 22h',
      evidenceIds: ['mem_1'],
      day: '2026-11-24',
      origin: 'research',
    })
    assert.ok(hypDay1)
    assert.equal(hypDay1.layer, 4)
    assert.equal(app.dossier.list({ forModel: true }).some((n) => n.id === hypDay1.id), false)

    // Confirm on a second distinct day -> auto-promotes to Layer 2
    const hypDay2 = app.dossier.upsertNode({
      domain: 'hypothesis',
      layer: 4,
      title: 'Prefiere trabajar de noche',
      summary: 'Suele enviar encargos técnicos después de las 22h',
      evidenceIds: ['mem_2'],
      day: '2026-11-25',
      origin: 'research',
    })
    assert.ok(hypDay2)
    assert.equal(hypDay2.id, hypDay1.id)
    assert.equal(hypDay2.layer, 2)
    assert.equal(app.dossier.list({ forModel: true }).some((n) => n.id === hypDay1.id), true)

    // User-edited node cannot be overwritten by background research
    const edited = app.dossier.updateByUser(hypDay2.id, { summary: 'Trabaja mejor por las mañanas' })
    assert.equal(edited?.origin, 'user_ui')
    const afterResearch = app.dossier.upsertNode({
      domain: 'hypothesis',
      layer: 2,
      title: 'Prefiere trabajar de noche',
      summary: 'Intento de sobrescritura',
      evidenceIds: ['mem_3'],
      day: '2026-11-26',
      origin: 'research',
    })
    assert.equal(afterResearch?.summary, 'Trabaja mejor por las mañanas')

    // Bi-temporal invalidation hides node from live queries while preserving historical record
    assert.equal(app.dossier.invalidateNode(hypDay2.id), true)
    assert.equal(app.dossier.list().some((n) => n.id === hypDay2.id), false)
    assert.equal(app.dossier.list({ includeInvalidated: true }).some((n) => n.id === hypDay2.id), true)
  } finally {
    cleanup()
  }
})

test('Dossier: multi-hop PPR recall finds graph-connected nodes even without shared query keywords', async () => {
  const { app, cleanup } = makeApp()
  try {
    const friend = app.dossier.upsertNode({
      domain: 'people',
      layer: 2,
      title: 'Lucía',
      summary: 'Amiga que organiza salidas de fotografía de montaña',
      evidenceIds: ['mem_c1'],
      origin: 'deterministic',
    })!
    const trip = app.dossier.upsertNode({
      domain: 'projects',
      layer: 2,
      title: 'Viaje a Islandia',
      summary: 'Rutas de paisajes, equipo de cámara y presupuesto compartido',
      evidenceIds: ['mem_p1'],
      origin: 'deterministic',
    })!
    app.dossier.addEdge(friend.id, trip.id, 'works_on', 1.5, ['mem_c1', 'mem_p1'])

    const hits = await app.dossier.recall('Lucía', { limit: 5 })
    assert.ok(hits.some((h) => h.node.id === friend.id && h.via === 'direct'))
    assert.ok(hits.some((h) => h.node.id === trip.id && h.via === 'graph'))
  } finally {
    cleanup()
  }
})

test('Daily User Research builds layered dossier from memories + episodes and respects forget scrub', async () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    app.memory.remember({
      agentId: null,
      kind: 'preference',
      content: 'Le gusta el diseño minimalista sin fricción y en español',
      importance: 5,
      volatility: 'stable',
      pinned: true,
      evidence: 'minimalista sin fricción',
    })
    app.memory.remember({
      agentId: null,
      kind: 'work',
      content: 'Está desarrollando la arquitectura v2 de Faro',
      importance: 4,
      volatility: 'slow',
      evidence: 'arquitectura v2 de Faro',
    })
    const conv = app.conversations.create(main.id, 'chat', 'Diseño de Faro v2')
    app.memory.addEpisode({
      conversationId: conv.id,
      agentId: main.id,
      title: 'Diseño de memoria v2',
      summary: 'Acordó construir el dossier diario y el árbol de ramas',
      openLoops: ['Probar el router de ramas en móvil'],
      fromSeq: 1,
      toSeq: 4,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    })

    const res = await app.research.runNow({ force: true, useModel: false })
    assert.ok(res.deterministicOps >= 3)
    const view = app.dossier.view()
    assert.ok(view.layers.core.length >= 1)
    assert.ok(view.layers.active.length >= 1)
    assert.ok(view.layers.pulse.length >= 1)
    assert.ok(app.dossier.pulseSection().includes('Diseño de memoria v2'))
    assert.equal(view.runs[0]?.status, 'done')

    // Scrubbing forgotten topic removes matching dossier nodes
    const scrubbed = app.dossier.scrubForgotten((text) => text.toLowerCase().includes('minimalista'))
    assert.ok(scrubbed >= 1)
    assert.equal(app.dossier.list().some((n) => n.summary.toLowerCase().includes('minimalista')), false)
  } finally {
    cleanup()
  }
})

test('an edit made while indexing the dossier is used on the next pass', async () => {
  const { app, cleanup } = makeApp()
  try {
    const note = app.dossier.upsertNode({ domain: 'projects', layer: 2, title: 'Atlas', summary: 'Láminas de árboles', origin: 'user_ui' })!
    const embed = async (texts: string[]) => texts.map(() => Float32Array.of(1, 0))
    const first = await app.dossier.embedPending({ model: 'test', embed: async texts => {
      app.dossier.updateByUser(note.id, { summary: 'Láminas de peces' })
      return embed(texts)
    } })
    assert.equal(first, 0)
    assert.equal(app.dossier.get(note.id)?.embeddingModel, null)
    assert.equal(await app.dossier.embedPending({ model: 'test', embed }), 1)
  } finally { cleanup() }
})
