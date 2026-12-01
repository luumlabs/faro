import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretStore, IpcSecretStore, type SecretChannel } from '../src/secrets.ts'

/*
 * The server's secrets come from Faro's main process over the IPC channel it was started with (src/secrets.ts):
 * nothing is kept here, nothing goes through /usr/bin/security. The desktop side (encrypted store, the move out of
 * the old Keychain items) is tested in desktop/test/secret-vault.test.ts.
 */

/** A stand-in for the desktop at the other end of the channel. */
function desktop(o: { fail?: string; silent?: boolean } = {}) {
  const store = new Map<string, string>()
  const sent: any[] = []
  const ch = new EventEmitter() as EventEmitter & SecretChannel
  ch.send = (m: any) => {
    sent.push(m)
    if (o.silent) return true
    setImmediate(() => {
      if (m.type !== 'secret') return
      if (o.fail) return ch.emit('message', { type: 'secret:result', id: m.id, ok: false, error: o.fail })
      if (m.op === 'set') store.set(m.name, m.value)
      if (m.op === 'delete') store.delete(m.name)
      ch.emit('message', { type: 'secret:result', id: m.id, ok: true, ...(m.op === 'get' && store.has(m.name) ? { value: store.get(m.name) } : {}) })
    })
    return true
  }
  return { ch, store, sent }
}

test('get, set and delete go to the main process and back', async () => {
  const d = desktop()
  const s = new IpcSecretStore(d.ch)
  assert.equal(await s.get('provider:deepseek'), undefined)
  await s.set('provider:deepseek', 'sk-test')
  assert.equal(d.store.get('provider:deepseek'), 'sk-test')
  assert.equal(await s.get('provider:deepseek'), 'sk-test')
  await s.delete('provider:deepseek')
  assert.equal(await s.get('provider:deepseek'), undefined)
  assert.deepEqual(
    d.sent.map((m) => m.op),
    ['get', 'set', 'get', 'delete', 'get'],
  )
  // Values travel only in a set, never in a get or a delete.
  assert.ok(d.sent.filter((m) => m.op !== 'set').every((m) => !('value' in m)))
})

test('a superseded generation is deleted as such, so the desktop keeps no tombstone for it; a plain delete is a plain delete', async () => {
  const d = desktop()
  const s = new IpcSecretStore(d.ch)
  await s.delete('provider:chatgpt:g1', { superseded: true })
  await s.delete('vault:x')
  assert.deepEqual(d.sent.map((m) => [m.op, m.name, m.superseded]), [['delete', 'provider:chatgpt:g1', true], ['delete', 'vault:x', undefined]])
})

test('an error from the main process reaches the caller', async () => {
  const s = new IpcSecretStore(desktop({ fail: 'No pude abrir los secretos de Faro' }).ch)
  await assert.rejects(s.get('vault:x'), /No pude abrir los secretos/)
})

test('no answer: a clear error after the time limit, and nothing waits forever', async () => {
  const s = new IpcSecretStore(desktop({ silent: true }).ch, 50)
  await assert.rejects(s.get('vault:x'), /no respondió/)
})

test('the app going away fails what was waiting and everything after', async () => {
  const d = desktop({ silent: true })
  const s = new IpcSecretStore(d.ch)
  const pending = s.get('vault:x')
  d.ch.emit('disconnect')
  await assert.rejects(pending, /se cerró/)
  await assert.rejects(s.set('vault:y', 'v'), /no está conectada/)
})

test('answers for other requests or other messages are ignored', async () => {
  const d = desktop({ silent: true })
  const s = new IpcSecretStore(d.ch, 200)
  const p = s.get('vault:x')
  d.ch.emit('message', { type: 'tokens', admin: 'a' })
  d.ch.emit('message', { type: 'secret:result', id: 999, ok: true, value: 'wrong' })
  d.ch.emit('message', { type: 'secret:result', id: d.sent[0].id, ok: true, value: 'right' })
  assert.equal(await p, 'right')
})

test('without the desktop the server uses the development file (0600), never the Keychain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-secrets-'))
  const before = process.env.FARO_SECRETS
  try {
    process.env.FARO_SECRETS = 'ipc' // asked for, but there is no IPC channel here (process.send is undefined)
    const s = createSecretStore(dir)
    assert.ok(!(s instanceof IpcSecretStore))
    await s.set('provider:x', 'k')
    assert.equal(await s.get('provider:x'), 'k')
    assert.equal(statSync(join(dir, 'secrets.dev.json')).mode & 0o777, 0o600)
  } finally {
    if (before === undefined) delete process.env.FARO_SECRETS
    else process.env.FARO_SECRETS = before
    rmSync(dir, { recursive: true, force: true })
  }
})
