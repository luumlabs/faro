import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('neither Faro nor a legacy specialist can create a new agent or acquire its tools', async () => {
  const { App } = await import('../src/app.ts')
  const { coreTools } = await import('../src/tools/core.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-permisos-'))
  const app = new App({ dataDir: dir, realMac: false })
  try {
    const { toolsFor, switchedOffNote } = await import('../src/tools/registry.ts')
    const main = app.agents.create({ template: 'main', provider: 'deepseek', model: 'm', role: 'main' })
    const old = app.agents.create({ template: 'research', provider: 'deepseek', model: 'm', tools: ['memory', 'agents'] })
    for (const agent of [main, old]) {
      assert.ok(!toolsFor(app, agent).some(tool => tool.name === 'agent_create'))
      assert.match(switchedOffNote(app, agent, { name: 'agent_create', group: 'agents' })!, /no está disponible/)
    }
    assert.ok(!coreTools.some(tool => tool.name === 'agent_create'))
    assert.deepEqual(app.agents.get(old.id).tools, ['memory', 'agents'])
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
