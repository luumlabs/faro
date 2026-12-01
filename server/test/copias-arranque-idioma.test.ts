import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { bus } = await import('../src/bus.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-start-judge-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => { if (app.db.raw.isOpen) await app.stop(); setLanguage('es'); rmSync(dir, { recursive: true, force: true }) })
  return app
}
test('C053: failed queue recovery arms no heartbeat, starts no connectors and leaves no open database', async t => {
  const app = fixture(t)
  let connected = false, ticks = 0
  app.mcp.connectAll = async () => { connected = true }
  ;(app as any).tick = () => { ticks++ }
  app.recoverCut = () => { assert.equal((app as any).timers.length, 0); throw new Error('synthetic full disk') }
  await assert.rejects(app.start(), /synthetic full disk/)
  assert.equal(connected, false); assert.equal(ticks, 0); assert.equal(app.db.raw.isOpen, false)
})
test('C053: malformed persisted collaboration does not abort the remaining recovery', async t => {
  const app = fixture(t)
  const at = new Date().toISOString()
  const from = app.agents.create({ template: 'main', name: 'Fixture A', role: 'main', provider: 'ollama', model: 'fixture' })
  const to = app.agents.create({ template: 'research', name: 'Fixture B', provider: 'ollama', model: 'fixture' })
  const conversation = app.conversations.current(from.id)
  for (const [i, payload] of ['{}', 'null', '[]', '{"permission":{}}'].entries()) app.db.insert('collaboration_requests', { id: 'bad'+i, requester_id: from.id, recipient_id: to.id, conversation_id: conversation.id, state: 'running', payload, created_at: at, updated_at: at })
  let dispatch = false, runtime = false
  app.dispatch.recover = () => { dispatch = true }
  app.runtime.recover = () => { runtime = true }
  assert.doesNotThrow(() => app.recoverCut())
  assert.equal(dispatch, true); assert.equal(runtime, true)
})
test('C128: full disk and write errors reach the live notification in English', async t => {
  const app = fixture(t), seen: any[] = []
  setLanguage('en')
  const off = bus.subscribe(e => { if (e.type === 'notification') seen.push(e.notification) })
  try {
    ;(app as any).storageTrouble(new Error('disk full'))
    assert.equal(seen[0].title, 'Your Mac is out of space')
    assert.match(seen[0].body, /free up space/)
    ;(app as any).storageNoticeAt = 0
    ;(app as any).storageTrouble(new Error('disk I/O error'))
    assert.equal(seen[1].title, 'Faro could not write to the disk')
  } finally { off() }
})
test('C128: first greetings use the current language with and without a name, including a specialist', async t => {
  const app = fixture(t)
  setLanguage('en')
  for (const [i, name] of ['', 'Ada'].entries()) {
    app.db.setSetting('user.name', name)
    const a = app.agents.create({ template: 'main', name: 'Fixture'+i, role: 'main', provider: 'ollama', model: 'fixture' })
    app.introduce(a)
    const c = app.conversations.current(a.id)
    assert.match(app.conversations.messages(c.id)[0]!.content, name ? /Hello, Ada/ : /Hello, I’m/)
  }
  const a = app.agents.create({ template: 'research', name: 'Research', provider: 'ollama', model: 'fixture' })
  app.introduce(a)
  assert.match(app.conversations.messages(app.conversations.current(a.id).id)[0]!.content, /Hello, Ada/)
})


test('C053: a fatal start failure exits the server with failure rather than leaving an unready listener alive', async t => {
  const { execFile } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'faro-main-failure-'))
  t.after(async () => { rmSync(dir, { recursive: true, force: true }) })
  const hook = join(dir, 'fail-start.mjs')
  writeFileSync(hook, `import { App } from ${JSON.stringify(new URL('../src/app.ts', import.meta.url).href)}
    App.prototype.start = async () => {
      setTimeout(() => process.exit(88), 5_000).unref()
      throw new Error('synthetic startup failure')
    }`)
  const result = await new Promise<{ code: unknown; killed: boolean; out: string }>(resolve => {
    execFile(process.execPath, ['--import', hook, new URL('../src/main.ts', import.meta.url).pathname], {
      env: { ...process.env, FARO_SECRETS: 'file', FARO_DATA_DIR: dir, FARO_PORT: '0', FARO_ALLOW_REAL_MAC: '0' }, timeout: 30_000,
    }, (error, stdout, stderr) => resolve({ code: error?.code, killed: !!error?.killed, out: stdout + stderr }))
  })
  assert.equal(result.killed, false, 'the process exits on its own')
  assert.notEqual(result.code, 88, 'the server exits within five seconds of the injected failure')
  assert.equal(result.code, 1)
  assert.match(result.out, /synthetic startup failure/)
  assert.doesNotMatch(result.out, /Faro escuchando/)
})
