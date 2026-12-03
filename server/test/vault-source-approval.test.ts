import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Action } from '../src/gate/policy.ts'
import type { StepRow } from '../src/agents/queue-store.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { substance } = await import('../src/agents/step-guards.ts')
const { vaultImportFile } = await import('../src/tools/vault-import.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')

test('restored file approvals and carried approvals bind the complete source identity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-vault-source-approval-'))
  const app = new App({ dataDir: dir, realMac: false })
  const original = { describe: vaultImportFile.describe, run: vaultImportFile.run }
  t.after(async () => { Object.assign(vaultImportFile, original); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const chat = app.conversations.create(agent.id)
  const human = app.conversations.add(chat.id, { role: 'user', source: 'mac', content: 'Importa las cuentas de la carpeta indicada' })
  const source = { path: '/synthetic/first/account.txt', dev: 1, ino: 100, size: 120, mtimeMs: 1700000000000, humanId: human.id, authorizedId: human.id }
  const base: Action = { tool: 'vault_import_file', category: 'credentials', tier: 1, title: 'Importar cuenta', details: { Archivo: 'account.txt' }, vaultSource: { ...source, instructionHash: 'original-chain' } }
  const variants = Object.entries({ path: '/synthetic/second/account.txt', dev: 2, ino: 101, size: 121, mtimeMs: 1700000000001, humanId: 'other-human', authorizedId: 'other-authorizer' })
    .map(([field, value]) => ({ field, action: { ...base, vaultSource: { ...base.vaultSource!, [field]: value } } as Action }))
  variants.push({ field: 'missing source', action: { ...base, vaultSource: undefined } })
  variants.push({ field: 'changed instruction chain', action: { ...base, vaultSource: { ...base.vaultSource!, instructionHash: 'changed-chain' } } })
  let runs = 0
  vaultImportFile.run = async () => { runs++; return { content: 'synthetic imported' } }
  for (const { field, action } of variants) await t.test(field, async () => {
    vaultImportFile.describe = async () => action
    const row: StepRow = {
      approvalId: `synthetic-${field}`, conversationId: chat.id, agentId: agent.id, title: base.title,
      status: 'approved', decidedBy: 'desktop', decidedAt: new Date().toISOString(), stepState: 'queued',
      step: { tool: 'vault_import_file', args: { path: source.path }, key: 'synthetic-key', depth: 0, background: false, tainted: false, cap: null, humanMessageId: human.id },
      action: JSON.stringify(base), expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString(),
    }
    app.db.insert('approvals', {
      id: row.approvalId, agent_id: agent.id, conversation_id: chat.id, tool: base.tool,
      category: base.category, tier: base.tier, title: base.title, details: JSON.stringify(base.details),
      action: row.action, action_hash: 'synthetic-approved-action', status: 'approved', decided_by: 'desktop',
      decided_at: row.decidedAt, expires_at: row.expiresAt, created_at: row.createdAt,
      step: JSON.stringify(row.step), step_state: 'queued',
    })
    const runtime = app.runtime as any
    const stored = new QueueStore(app.db).openSteps().find((step) => step.approvalId === row.approvalId)
    assert.ok(stored)
    const restored = runtime.rebuildStep(stored, chat.id)
    assert.ok(restored, 'recovery resolves the registered tool')
    assert.deepEqual(restored.action.vaultSource, base.vaultSource, 'the persisted action retains its source')
    const before = runs
    const result = await runtime.runApprovedStep(chat.id, restored, new AbortController().signal)
    assert.equal(runs, before, 'a changed source cannot execute under the old approval')
    assert.equal(result.carried, true)
    assert.notEqual(substance(base), substance(action))
    assert.equal(await runtime.matchingCarried(restored.ctx, action, {}), undefined, 'the changed source cannot claim the carried approval')
    const match = await runtime.matchingCarried(restored.ctx, base, {})
    assert.ok(match, 'the original complete source still has its approval')
    assert.equal(runtime.claimCarried(restored.ctx, match), true)
    assert.equal(runtime.claimCarried(restored.ctx, match), false, 'an approval is consumed once')
  })
})
