import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { migrateSoloFaro } = await import('../src/agents/solo-faro.ts')
const { memorySection } = await import('../src/memory/snapshot.ts')

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-solo-'))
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

test('Solo Faro: main agent has no multi-agent or agent-creation tools and no team section', () => {
  const { app, cleanup } = makeApp()
  try {
    const agents = app.agents.list()
    assert.equal(agents.length, 1)
    const main = app.agents.main()!
    assert.ok(!main.tools.includes('agents'))

    const tools = toolsFor(app, main).map((t) => t.name)
    assert.ok(!tools.includes('agent_create'))
    assert.ok(!tools.includes('agent_ask'))
    assert.ok(!tools.includes('agent_task_create'))
    assert.ok(!tools.includes('agent_collaborate'))
    assert.ok(!tools.some((t) => t.startsWith('finance_') || t.startsWith('actual_')), 'Finanzas left Faro: no finance tool')
    assert.ok(tools.includes('memory_search'))

    const mem = memorySection(app, main).text
    assert.ok(!mem.includes('# Tu equipo'))
  } finally {
    cleanup()
  }
})

test('Solo Faro: migration preserves memories, conversations and tasks while archiving specialists', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const spec = app.agents.create({
      provider: main.provider,
      model: main.model,
      template: 'research',
      name: 'Finanzas',
      memoryAccess: 'own',
      tools: ['web', 'notify'],
    })
    const specConv = app.conversations.create(spec.id, 'chat', 'Presupuesto noviembre')
    app.conversations.add(specConv.id, { role: 'user', content: 'Revisa mis gastos del mes', source: 'mac' })
    app.memory.remember({ agentId: spec.id, kind: 'preference', content: 'Prefiere ver totales en euros', importance: 4, evidence: 'en euros' })

    const res = migrateSoloFaro(app)
    assert.equal(res.archivedAgents, 1)
    assert.equal(res.movedConversations, 1)
    assert.equal(app.agents.list().length, 1)
    assert.equal(app.agents.list()[0]!.id, main.id)

    // Conversation & messages preserved under main
    const movedConv = app.conversations.get(specConv.id)
    assert.equal(movedConv.agentId, main.id)
    const msgs = app.conversations.messages(specConv.id)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0]!.content, 'Revisa mis gastos del mes')

    // Memory handed over and preserved
    const mems = app.memory.list({ limit: 50, forModel: true })
    assert.ok(mems.some((m) => m.content.includes('totales en euros')))
  } finally {
    cleanup()
  }
})

test('migration rolls back after an interruption', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const spec = app.agents.create({ name: 'Trabajo', template: 'research', provider: main.provider, model: main.model })
    const chat = app.conversations.create(spec.id, 'chat', 'Informe')
    app.db.run("CREATE TEMP TRIGGER interrupt_migration BEFORE UPDATE OF archived ON agents WHEN NEW.archived = 1 BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    assert.throws(() => migrateSoloFaro(app), /interrupted/)
    assert.equal(app.conversations.get(chat.id).agentId, spec.id)
    app.db.run('DROP TRIGGER interrupt_migration')
    migrateSoloFaro(app)
    assert.equal(app.conversations.get(chat.id).agentId, main.id)
    assert.equal(migrateSoloFaro(app).archivedAgents, 0)
  } finally {
    cleanup()
  }
})
