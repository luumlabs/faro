import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tailnetSignIn } from '../src/tailnet-login.ts'

/*
 * Signing the Mac in to Tailscale (src/tailnet-login.ts): the node's login link opens in her own browser, where Google
 * lets her sign in (it refuses an app's embedded window) and her passkeys work; she is told once when the node runs.
 */

function node(authURL?: string) {
  const listeners = new Set<(s: { state: string }) => void>()
  const opened: string[] = []
  let ready = 0
  const signIn = tailnetSignIn({
    authURL: () => authURL,
    openExternal: (url) => void opened.push(url),
    onChange: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    ready: () => void ready++,
  })
  return { signIn, opened, emit: (state: string) => [...listeners].forEach((fn) => fn({ state })), listeners, ready: () => ready }
}

test('«Iniciar sesión» opens the node’s login link in her browser and tells her once when the Mac is in her network', () => {
  const n = node('https://login.tailscale.com/a/abc123')
  assert.equal(n.signIn(), true)
  assert.deepEqual(n.opened, ['https://login.tailscale.com/a/abc123'])
  // Pressed again before she finished: the link again, one notice.
  n.signIn()
  assert.equal(n.opened.length, 2)
  assert.equal(n.listeners.size, 1)
  n.emit('needs_login')
  assert.equal(n.ready(), 0)
  n.emit('running')
  n.emit('running')
  assert.equal(n.ready(), 1)
  assert.equal(n.listeners.size, 0)
})

test('nothing opens without a login link, nor for one that is not https', () => {
  for (const url of [undefined, '', 'http://login.tailscale.com/a/x', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const n = node(url)
    assert.equal(n.signIn(), false, String(url))
    assert.deepEqual(n.opened, [])
    assert.equal(n.listeners.size, 0)
  }
})

test('the Mac app signs in through her browser, never in a window of its own that Google refuses', () => {
  const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8')
  assert.match(main, /const openTailnetLogin = tailnetSignIn\(\{[\s\S]*openExternal: \(url\) => \(opensOutside\(url\) \? shell\.openExternal\(url\) : undefined\)/)
  assert.doesNotMatch(main, /faro-tailscale-login/)
  assert.doesNotMatch(main, /loadURL\(tailnet\.status\.authURL|loadURL\(url\)/)
})
