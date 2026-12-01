// A branch nobody wrote in for two weeks sleeps (memory/branches.ts sleepIdle): words that merely happen to match its
// old talk no longer take her there, and naming it wakes it. The trunk never sleeps. Fictitious data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
PROVIDERS.push({
  id: 'fake-dormidas', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat() { yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok' } } },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
} as any)

const DAY = 86_400_000

function world(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-dormidas-'))
  const app = new App({ dataDir: dir })
  t.after(() => { app.db.close(); rmSync(dir, { recursive: true, force: true }) })
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'fake-dormidas', model: 'm', reasoning: 'off' } as any).id
  const trunk = app.branches.ensureTrunk(main)
  const branch = (title: string, turns: [string, string][], daysAgo: number) => {
    const id = app.branches.forkBranch(main, { title }).id
    for (const [u, a] of turns) {
      app.conversations.add(id, { role: 'user', source: 'mac', content: u })
      app.conversations.add(id, { role: 'assistant', source: 'agent', content: a })
    }
    app.branches.recordTurnSummary(id)
    const at = new Date(Date.now() - daysAgo * DAY).toISOString()
    app.db.run('UPDATE messages SET created_at = ? WHERE conversation_id = ?', at, id)
    app.db.run('UPDATE branch_meta SET last_routed_at = ?, created_at = ?, updated_at = ? WHERE conversation_id = ?', at, at, at, id)
    app.db.run('UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?', at, at, id)
    return id
  }
  const status = (id: string) => app.db.get<{ status: string }>('SELECT status FROM branch_meta WHERE conversation_id = ?', id)?.status
  return { app, main, trunk, branch, status }
}

test('a branch unwritten in for two weeks sleeps; a recent one and the trunk do not', (t) => {
  const { app, main, trunk, branch, status } = world(t)
  const kyoto = branch('Viaje a Kioto en primavera', [['Quiero un hotel tradicional con onsen en Kioto', 'Te busco tres.']], 20)
  const garden = branch('Huerto de azotea', [['Tengo tomates en la azotea', 'Riégalos al amanecer.']], 1)
  app.db.run("UPDATE conversations SET created_at = ? WHERE id = ?", new Date(Date.now() - 30 * DAY).toISOString(), trunk)
  assert.equal(app.branches.sleepIdle(main), 1)
  assert.equal(status(kyoto), 'dormant')
  assert.equal(status(garden), 'active')
  assert.equal(status(trunk), 'active')
  assert.deepEqual(app.branches.dormantIds(main), [kyoto], 'Temas is told every one asleep (GET /api/branches dormantIds)')
})

test('words that merely match a sleeping branch do not take her there; naming it wakes it', async (t) => {
  const { app, main, branch, status } = world(t)
  const kyoto = branch('Viaje a Kioto en primavera', [['Quiero un hotel tradicional con onsen en Kioto', 'Te busco tres.'], ['Reserva el hotel con onsen del centro', 'Hecho.']], 20)
  const garden = branch('Huerto de azotea', [['Tengo tomates en la azotea y el riego falla', 'Revisa los goteros.'], ['¿Qué sustrato uso?', 'Fibra de coco.']], 0)
  app.branches.setActiveBranch(garden)
  let at = Date.now()
  for (const text of ['Busca un hotel con onsen cerca de Madrid para el puente', 'Que el hotel con onsen tenga spa y piscina climatizada']) {
    at += 30_000
    const d = await app.branchRouter.route(main, text, { currentBranchId: garden, useModel: false, nowMs: at })
    app.conversations.add(d.branchId, { role: 'user', source: 'mac', content: text, ...(d.hint ? { meta: { branchHint: d.hint } } : {}) })
    app.conversations.add(d.branchId, { role: 'assistant', source: 'agent', content: 'De acuerdo.' })
    assert.notEqual(d.branchId, kyoto, text)
    assert.notEqual(d.hint, kyoto, `${text}: not even as a lead`)
  }
  assert.equal(status(kyoto), 'dormant')
  const back = await app.branchRouter.route(main, 'Volvamos al viaje a Kioto en primavera', { currentBranchId: garden, useModel: false, nowMs: at + 30_000 })
  assert.equal(back.branchId, kyoto)
  assert.equal(status(kyoto), 'active', 'named, it wakes')
})

test('what she writes in a sleeping branch wakes it, however it got there; an empty branch never sleeps', (t) => {
  const { app, main, branch, status } = world(t)
  const kyoto = branch('Viaje a Kioto en primavera', [['Quiero un hotel tradicional con onsen en Kioto', 'Te busco tres.']], 20)
  app.branches.sleepIdle(main)
  assert.equal(status(kyoto), 'dormant')
  // Back after weeks, her words land there without anyone opening it (the trunk weighed them against it).
  app.conversations.add(kyoto, { role: 'user', source: 'mac', content: '¿Al final qué ryokan reservamos?' })
  app.branches.sleepIdle(main)
  assert.equal(status(kyoto), 'active')
  // A «Nuevo tema» never written in stays ready to be reused.
  const blank = app.branches.forkBranch(main).id
  const old = new Date(Date.now() - 30 * DAY).toISOString()
  app.db.run('UPDATE branch_meta SET last_routed_at = ?, created_at = ? WHERE conversation_id = ?', old, old, blank)
  app.db.run('UPDATE conversations SET created_at = ? WHERE id = ?', old, blank)
  app.branches.sleepIdle(main)
  assert.equal(status(blank), 'active')
  assert.equal(app.branches.forkBranch(main).id, blank, 'and is reused')
})
