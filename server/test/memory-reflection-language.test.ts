import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')

test('reflection learns short English preferences as it learns Spanish ones, but acknowledgements cost no call', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-memory-language-'))
  const app = new App({ dataDir: directory, realMac: false })
  t.after(() => { app.reflection.erased(); app.skills.stop(); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'fixture' })
  const cases = [
    { text: 'I prefer concise answers.', fact: 'Prefers concise answers', calls: 1 },
    { text: 'My name is Rowan.', fact: 'Her name is Rowan', calls: 1 },
    { text: 'Remember: use metric units.', fact: 'Prefers metric units', calls: 1 },
    { text: 'Prefiero respuestas breves.', fact: 'Prefiere respuestas breves', calls: 1 },
    { text: 'Thanks!', fact: '', calls: 0 },
    { text: 'Gracias.', fact: '', calls: 0 },
    { text: 'OK', fact: '', calls: 0 },
  ]
  for (const example of cases) {
    let calls = 0
    // Only the model completion is fake. The production trigger, plan, persistence and cursor all run.
    ;(app.reflection as unknown as { complete: () => Promise<string> }).complete = async () => {
      calls++
      return JSON.stringify({ facts: [{ op: 'add', content: example.fact, kind: 'preference', evidence: example.text, scope: 'todos' }], episode: null, agent_notes: [], used_memories: [] })
    }
    const c = app.conversations.create(agent.id)
    const message = app.conversations.add(c.id, { role: 'user', source: 'mac', content: example.text })
    await app.reflection.reflect(c.id)
    assert.equal(calls, example.calls, example.text)
    assert.equal(app.conversations.get(c.id).reflectedUntil, message.seq)
    if (example.calls) assert.ok(app.memory.list({ limit: null }).some(m => m.content === example.fact && m.evidence === example.text), example.text)
  }
})
