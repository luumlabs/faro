import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeViewport } from '../src/services/remote-input.ts'

test('the phone viewport reaches the desktop at its actual short-stage height', () => {
  assert.deepEqual(sanitizeViewport(362, 370), { width: 362, height: 370 })
  assert.deepEqual(sanitizeViewport(1, 1), { width: 320, height: 240 })
  assert.deepEqual(sanitizeViewport(9000, 9000), { width: 1280, height: 1600 })
  assert.equal(sanitizeViewport(0, 370), null)
})
