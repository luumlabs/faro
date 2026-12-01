import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * Audit 3 (B091): the copies browser_upload makes go after UPLOAD_COPY_KEEP_MS in a Faro that stays running, not only at
 * the next upload or the next start.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { sealUploads, uploadRoot } = await import('../src/tools/browser.ts')
const { agentWorkDir } = await import('../src/tools/seatbelt.ts')
const { UPLOAD_COPY_KEEP_MS } = await import('../src/tools/upload-copies.ts')

test('B091: a Faro that stays running drops the upload copies once they are old, without a new upload or a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-subidas-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' } as any)
    const work = agentWorkDir(agent.id)
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'pasaporte.pdf'), 'pdf')
    const old = await sealUploads(agent.id, dir, [join(work, 'pasaporte.pdf')])
    const fresh = await sealUploads(agent.id, dir, [join(work, 'pasaporte.pdf')])
    const past = new Date(Date.now() - UPLOAD_COPY_KEEP_MS - 60_000)
    utimesSync(join(old.paths[0]!, '..', '..'), past, past)
    assert.ok(existsSync(old.paths[0]!), 'nothing swept it yet')
    app.scheduleUploadSweep(20)
    await until(() => !existsSync(old.paths[0]!), 5000, 'the old copy to be swept by the timer')
    assert.ok(existsSync(fresh.paths[0]!), 'a copy still inside its time stays for the page')
    assert.ok(existsSync(uploadRoot(dir)))
    // stop() clears it: a copy that grows old afterwards is left alone.
    await app.stop()
    const later = join(fresh.paths[0]!, '..', '..')
    utimesSync(later, past, past)
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(existsSync(fresh.paths[0]!), 'a stopped Faro sweeps nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B091: a copy past its time stays while the send she has not approved yet (or approved, waiting its turn) may still read it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-subidas-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' } as any)
    const work = agentWorkDir(agent.id)
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'pasaporte.pdf'), 'pdf')
    const waiting = app.conversations.create(agent.id)
    const idle = app.conversations.create(agent.id)
    const busy = (id: string) => app.uploadsInUse(id)
    const forWaiting = await sealUploads(agent.id, dir, [join(work, 'pasaporte.pdf')], undefined, { conversationId: waiting.id, busy })
    const forIdle = await sealUploads(agent.id, dir, [join(work, 'pasaporte.pdf')], undefined, { conversationId: idle.id, busy })
    const past = new Date(Date.now() - UPLOAD_COPY_KEEP_MS - 60_000)
    for (const s of [forWaiting, forIdle]) utimesSync(join(s.paths[0]!, '..', '..'), past, past)
    // The form's «Enviar» waits for her on a card (cards stay open for hours).
    app.approvals.ask({ agentId: agent.id, conversationId: waiting.id, action: { tool: 'browser_click', category: 'browser_submit', tier: 2, title: 'Enviar el formulario', details: {} }, tainted: false, timeoutMs: 6 * 3_600_000 })
    app.sweepUploadCopies()
    assert.ok(existsSync(forWaiting.paths[0]!), 'the page the send is waiting on still has its file')
    assert.equal(existsSync(forIdle.paths[0]!), false, 'a conversation with nothing pending loses its old copy')
    // At the next upload, the same.
    await sealUploads(agent.id, dir, [join(work, 'pasaporte.pdf')], undefined, { conversationId: idle.id, busy })
    assert.ok(existsSync(forWaiting.paths[0]!))
    // Once nothing of that conversation waits any more, the old copy goes.
    app.approvals.expireForConversation(waiting.id, 'deleted')
    app.sweepUploadCopies()
    assert.equal(existsSync(forWaiting.paths[0]!), false)
  } finally {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
