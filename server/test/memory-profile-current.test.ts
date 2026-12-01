import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memorySection, freezeMemory } from '../src/memory/snapshot.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-profile-'))
  const app = new App({ dataDir: directory, realMac: false })
  app.memory.embedPending = async () => 0
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
  t.after(() => { app.reflection.erased(); app.skills.stop(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { app, agent }
}

for (const method of ['supersede', 'identity', 'update'] as const) {
  test(`profile replaces a corrected sourced fact immediately (${method}), preserving other and human sections`, async t => {
    const { app, agent } = fixture(t)
    const old = app.memory.remember({ content: 'Vive en Lima', kind: 'place', origin: 'stated' })
    app.memory.remember({ content: 'Prefiere carpetas violetas', kind: 'preference', origin: 'stated' })
    await app.reflection.consolidate()
    app.memory.setProfile(`${app.memory.profile().content}\n\n## Escrito por ti\nConserva mi forma de contarlo.`)
    app.db.setSetting('memory.profileLocked', ['Escrito por ti'])
    const c = app.conversations.create(agent.id)
    const frozen = freezeMemory(app, c, agent, [])
    if (method === 'supersede') app.memory.supersede(old.id, { content: 'Vive en Austin', origin: 'stated' })
    if (method === 'identity') app.memory.remember({ content: 'Vive en Austin', kind: 'place', origin: 'stated' })
    if (method === 'update') app.memory.update(old.id, { content: 'Vive en Austin' })
    const current = memorySection(app, agent).text
    assert.match(current, /Austin/)
    assert.doesNotMatch(current, /Lima/)
    assert.match(current, /carpetas violetas/)
    assert.match(current, /Conserva mi forma de contarlo\./)
    const next = freezeMemory(app, c, agent, [], new Date().toISOString())
    assert.equal(next.text, frozen.text, 'ordinary correction preserves the prompt cache')
    assert.match(next.corrections.join('\n'), /Ya no:.*Lima.*ahora:.*Austin/)
  })
}

test('an expired or newly sensitive fact leaves the shared profile immediately', async t => {
  const { app, agent } = fixture(t)
  const first = app.memory.remember({ content: 'Prefiere carpetas violetas', kind: 'preference', origin: 'stated' })
  const second = app.memory.remember({ content: 'Usa etiquetas naranjas', kind: 'fact', origin: 'stated' })
  await app.reflection.consolidate()
  app.memory.expire(first.id)
  assert.doesNotMatch(memorySection(app, agent).text, /carpetas violetas/)
  app.memory.supersede(second.id, { content: 'Tiene diabetes tipo 2', kind: 'health', origin: 'stated', sensitive: true })
  const profile = memorySection(app, agent).text
  assert.doesNotMatch(profile, /etiquetas naranjas|diabetes/)
  assert.ok(app.memory.list().some(m => m.sensitive), 'the fact itself stays available under its existing sensitive scope')
})

test('automatic profile repair does not rewrite a section explicitly authored by the person', async t => {
  const { app } = fixture(t)
  const old = app.memory.remember({ content: 'Vive en Lima', kind: 'place', origin: 'stated' })
  app.memory.setProfile('## Escrito por ti\n- Vives en Lima')
  app.db.setSetting('memory.profileLocked', ['Escrito por ti'])
  app.memory.supersede(old.id, { content: 'Vive en Austin', origin: 'stated' })
  assert.equal(app.memory.profile().content, '## Escrito por ti\n- Vives en Lima')
})

test('correcting a private or restricted copy cannot rewrite a shared fact with identical words', async t => {
  const { app, agent } = fixture(t)
  const content = 'Prefiere carpetas violetas'
  app.memory.remember({ content, kind: 'preference', origin: 'stated' })
  const own = app.memory.remember({ content, kind: 'preference', agentId: agent.id, origin: 'stated' })
  const restricted = app.memory.remember({ content, kind: 'preference', audience: [agent.id], origin: 'stated' })
  await app.reflection.consolidate()
  const shared = app.memory.profile().content
  app.memory.supersede(own.id, { content: 'Prefiere carpetas naranjas', origin: 'stated' })
  app.memory.supersede(restricted.id, { content: 'Prefiere carpetas verdes', origin: 'stated' })
  assert.equal(app.memory.profile().content, shared)
})

test('retiring a legacy duplicate keeps a profile line that still has a live shared source', async t => {
  const { app } = fixture(t)
  const content = 'Prefiere carpetas violetas'
  const first = app.memory.remember({ content, kind: 'preference', origin: 'stated' })
  await app.reflection.consolidate()
  const duplicate = app.memory.remember({ content: 'Prefiere carpetas azules', kind: 'preference', origin: 'stated' })
  app.db.update('memories', duplicate.id, { content })
  const profile = app.memory.profile().content
  app.memory.expire(first.id)
  assert.equal(app.memory.profile().content, profile)
})
