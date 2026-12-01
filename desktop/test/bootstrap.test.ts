import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootstrapPayload } from '../src/bootstrap.ts'

const base = { url: 'http://127.0.0.1:47820', token: 'admin-secret', strongProof: 'touchid' as const, locale: 'es-ES' }

test('the page gets the admin token only while the server Faro started is up', () => {
  assert.equal(bootstrapPayload({ ...base, up: true }).token, 'admin-secret')
  // A restart has already rotated the tokens but the new server is not listening yet: the port may be held by anything.
  const gap = bootstrapPayload({ ...base, up: false })
  assert.equal(gap.token, '')
  assert.equal(gap.serverUrl, base.url)
  assert.ok(!JSON.stringify(gap).includes('admin-secret'))
})

test('pages open before the first start finished are loaded again once it is up, and a closed one is left alone', async () => {
  const { reloadPages } = await import('../src/bootstrap.ts')
  const page = (destroyed = false) => {
    const p = { reloads: 0, destroyed, isDestroyed: () => p.destroyed, webContents: { reload: () => void p.reloads++ } }
    return p
  }
  const open = page()
  const closed = page(true)
  const closesMeanwhile = page()
  const queued: Array<() => void> = []
  reloadPages([open, undefined, closed, closesMeanwhile], (load) => queued.push(load))
  // They wait for the files check; nothing reloaded yet, and the destroyed or missing ones queued nothing.
  assert.equal(queued.length, 2)
  assert.equal(open.reloads, 0)
  closesMeanwhile.destroyed = true
  for (const load of queued) load()
  assert.equal(open.reloads, 1)
  assert.equal(closed.reloads, 0)
  assert.equal(closesMeanwhile.reloads, 0)
})
