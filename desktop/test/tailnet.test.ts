// What the Mac app makes of the sidecar's "error" events (src/tailnet-core.ts, native/tsnet).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { signInUnsaved } from '../src/tailnet-core.ts'
import es from '../src/i18n/es/tailnet.ts'
import en from '../src/i18n/en/tailnet.ts'

test('a sign-in that is not on disk is told apart from the other errors', () => {
  assert.equal(signInUnsaved('unsaved: open /x/tailscaled.state.tmp1: permission denied'), true)
  assert.equal(signInUnsaved('logout: context deadline exceeded'), false)
  assert.equal(signInUnsaved('tsnet start: boom'), false)
  assert.equal(signInUnsaved(''), false)
})

test('the sidecar starts that message the way the app expects', () => {
  const go = readFileSync(resolve(import.meta.dirname, '../../native/tsnet/status.go'), 'utf8')
  const prefix = /const unsavedPrefix = "([^"]+)"/.exec(go)?.[1]
  assert.ok(prefix, 'native/tsnet/status.go declares unsavedPrefix')
  assert.equal(signInUnsaved(`${prefix}disk full`), true)
})

test('she is told in her language that the next start will ask for the sign-in again', () => {
  assert.match(es.noPudeGuardarLaSesionDe, /^No pude guardar la sesión de la red privada/)
  assert.match(en.noPudeGuardarLaSesionDe, /sign in again/)
})
