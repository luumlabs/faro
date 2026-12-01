import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('a base on an OS-assigned port receives its browser sign-in callbacks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'faro-signin-'))
  const admin = randomBytes(32).toString('hex')
  const child = fork(new URL('../src/main.ts', import.meta.url), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      PATH: process.env.PATH, HOME: root, FARO_DATA_DIR: join(root, 'data'), FARO_WORK_DIR: join(root, 'work'),
      FARO_ADMIN_TOKEN: admin, FARO_SECRETS: 'file', FARO_ALLOW_REAL_MAC: '0', FARO_DISABLE_CLI_SEARCH: '1', FARO_PORT: '0',
    },
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    rmSync(root, { recursive: true, force: true })
  })
  const ready = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No ready port from the test base')), 30_000)
    child.on('message', message => {
      const event = message as { type?: string; port?: number }
      if (event.type === 'ready' && event.port) { clearTimeout(timer); resolve(event.port) }
    })
    child.once('exit', () => { clearTimeout(timer); reject(new Error('The test base exited before becoming ready')) })
  })
  const port = await ready
  const catalog = await fetch(`http://127.0.0.1:${port}/api/mcp/catalog`, { headers: { authorization: 'Bearer ' + admin } })
  assert.equal(catalog.status, 200)
  const entries = await catalog.json() as { id: string; oauthCallback?: string }[]
  const redirect = entries.find(entry => entry.id === 'gmail')?.oauthCallback
  assert.equal(redirect, `http://127.0.0.1:${port}/api/mcp/oauth/callback`)
  assert.equal(entries.find(entry => entry.id === 'google-tasks')?.oauthCallback, undefined)
  const cancelled = await fetch(redirect + '?error=access_denied', { redirect: 'error' })
  assert.equal(cancelled.status, 200)
  assert.match(await cancelled.text(), /<title>Faro<\/title>/)
  const flows = [
    { path: 'openrouter/connect', parameter: 'callback_url', body: {} },
    { path: 'chatgpt/connect', parameter: 'redirect_uri', body: {} },
    { path: 'google/signin', parameter: 'redirect_uri', body: { clientId: '123456789-testclient.apps.googleusercontent.com', clientSecret: 'test-client' } },
  ]
  for (const flow of flows) {
    const start = await fetch(`http://127.0.0.1:${port}/api/providers/${flow.path}`, {
      method: 'POST', headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
      body: JSON.stringify(flow.body),
    })
    assert.equal(start.status, 200, flow.path)
    const authorization = new URL((await start.json()).url)
    const callback = new URL(authorization.searchParams.get(flow.parameter)!)
    assert.ok(['127.0.0.1', 'localhost'].includes(callback.hostname))
    assert.equal(callback.port, String(port), flow.path)
    // Finish on the local cancellation page without contacting any provider.
    callback.searchParams.set('error', 'access_denied')
    const page = await fetch(callback, { redirect: 'error' })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<title>Faro<\/title>/)
  }
})
