import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { financeAgent } = await import('../src/services/banking.ts')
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
    assert.ok(!tools.includes('finance_consult'))
    assert.ok(tools.includes('memory_search'))

    const mem = memorySection(app, main).text
    assert.ok(!mem.includes('# Tu equipo'))
  } finally {
    cleanup()
  }
})

test('Solo Faro: financeAgent reuses main Faro without creating a separate Finance agent', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const fin = financeAgent(app)
    assert.equal(fin.id, main.id)
    assert.equal(app.agents.list().length, 1)
    assert.equal(app.db.setting('banking.agent', ''), main.id)
    assert.ok(fin.tools.includes('finance'))
  } finally {
    cleanup()
  }
})

test('Solo Faro: migration preserves memories, conversations, tasks and highest bank grant while archiving specialists', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const spec = app.agents.create({
      provider: main.provider,
      model: main.model,
      template: 'finance',
      name: 'Finanzas',
      memoryAccess: 'own',
      tools: ['finance', 'web', 'notify'],
    })
    const specConv = app.conversations.create(spec.id, 'chat', 'Presupuesto noviembre')
    app.conversations.add(specConv.id, { role: 'user', content: 'Revisa mis gastos del mes', source: 'mac' })
    app.memory.remember({ agentId: spec.id, kind: 'preference', content: 'Prefiere ver totales en euros', importance: 4, evidence: 'en euros' })
    app.db.setSetting('banking.agent', spec.id)
    app.db.setSetting('banking.grants', { [main.id]: 'balances', [spec.id]: 'transactions' })

    const res = migrateSoloFaro(app)
    assert.equal(res.archivedAgents, 1)
    assert.equal(res.movedConversations, 1)
    assert.equal(app.agents.list().length, 1)
    assert.equal(app.agents.list()[0]!.id, main.id)

    // Bank access elevated to transactions on main, specialist entry removed
    const grants = app.db.setting<Record<string, string>>('banking.grants', {})
    assert.equal(grants[main.id], 'transactions')
    assert.equal(grants[spec.id], undefined)
    assert.equal(app.db.setting('banking.agent', ''), main.id)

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

test('migration rolls back after an interruption and never inherits an archived owner’s grant', () => {
  const { app, cleanup } = makeApp()
  try {
    const main = app.agents.main()!
    const spec = app.agents.create({ name: 'Trabajo', template: 'finance', provider: main.provider, model: main.model })
    app.db.setSetting('banking.grants', { [main.id]: 'balances', archived: 'transactions' })
    app.db.setSetting('banking.agent', 'archived')
    const chat = app.conversations.create(spec.id, 'chat', 'Informe')
    app.db.run("CREATE TEMP TRIGGER interrupt_migration BEFORE UPDATE OF archived ON agents WHEN NEW.archived = 1 BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    assert.throws(() => migrateSoloFaro(app), /interrupted/)
    assert.equal(app.conversations.get(chat.id).agentId, spec.id)
    assert.equal(app.db.setting('banking.agent', ''), 'archived')
    app.db.run('DROP TRIGGER interrupt_migration')
    migrateSoloFaro(app)
    assert.equal(app.conversations.get(chat.id).agentId, main.id)
    assert.deepEqual(app.db.setting('banking.grants', {}), { [main.id]: 'balances' })
    assert.equal(migrateSoloFaro(app).archivedAgents, 0)
  } finally {
    cleanup()
  }
})
