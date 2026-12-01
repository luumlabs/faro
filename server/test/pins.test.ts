import { test } from 'node:test'
import assert from 'node:assert/strict'
import researched from '../src/services/connectors.json' with { type: 'json' }
import { PINS_FROZEN_AT, frozenResolution } from '../src/services/pins.ts'

// A pin names only the top package: what it depends on is frozen at the day the pins were chosen.

test('the freeze is a past date', () => {
  const at = Date.parse(PINS_FROZEN_AT)
  assert.ok(Number.isFinite(at) && at <= Date.now())
  assert.match(PINS_FROZEN_AT, /^\d{4}-\d{2}-\d{2}T00:00:00Z$/)
})

test('every pinned npx or uvx connector of the gallery resolves its dependencies as they were; the others as they ask', () => {
  const entries = (researched as { id: string; command?: string; args?: string[] }[]).filter((e) => e.command === 'npx' || e.command === 'uvx')
  assert.ok(entries.length > 5)
  for (const e of entries) {
    const env = frozenResolution({ catalogId: e.id, command: e.command, args: e.args })
    assert.deepEqual(env, { npm_config_before: PINS_FROZEN_AT, UV_EXCLUDE_NEWER: PINS_FROZEN_AT }, e.id)
  }
  // One she (or her agent) added by hand, or a gallery entry changed to another package: resolved as it asks.
  assert.deepEqual(frozenResolution({ catalogId: null, command: 'npx', args: ['-y', 'some-package@9.9.9'] }), {})
  assert.deepEqual(frozenResolution({ catalogId: 'youtube', command: 'npx', args: ['-y', 'zubeid-youtube-mcp-server@latest'] }), {})
  assert.deepEqual(frozenResolution({ catalogId: 'youtube', command: 'node', args: ['x.js'] }), {})
  assert.deepEqual(frozenResolution({ catalogId: 'does-not-exist', command: 'npx', args: ['-y', 'x@1.0.0'] }), {})
})
