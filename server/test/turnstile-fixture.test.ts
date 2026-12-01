import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveTurnstileFixture } from './fixtures/turnstile/serve.ts'
import { TURNSTILE_MODES, TURNSTILE_TEST_KEYS } from './fixtures/turnstile/keys.ts'

/*
 * The verification fixture (audit 2026-11-08 §B.5): Cloudflare's OFFICIAL Turnstile test keys — `1x…AA` always passes,
 * `2x…AB` always fails, `3x…FF` forces an interactive challenge — and deterministic local stand-ins for the automated
 * tests. Test keys only work on localhost/127.0.0.1, which is all this fixture is ever served on.
 *
 * The live half (real challenges.cloudflare.com) is opt-in: FARO_TURNSTILE_LIVE=1, and the manual iPhone procedure is
 * in README.md. It is skipped here, never faked, when the network is not available.
 */

const ROOT = join(import.meta.dirname, 'fixtures', 'turnstile')

test('the fixture uses exactly Cloudflare\'s official test keys, one page each', () => {
  assert.deepEqual(TURNSTILE_TEST_KEYS, {
    pass: '1x00000000000000000000AA',
    fail: '2x00000000000000000000AB',
    interactive: '3x00000000000000000000FF',
  })
  for (const mode of TURNSTILE_MODES) {
    const html = readFileSync(join(ROOT, `${mode}.html`), 'utf8')
    assert.match(html, /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/)
    assert.ok(html.includes(`data-sitekey="${TURNSTILE_TEST_KEYS[mode]}"`), `${mode}.html must carry its official sitekey`)
    assert.match(html, /__faroTurnstile/)
  }
})

test('the deterministic stand-in is a cross-origin checkbox challenge, not Cloudflare\'s code', async (t) => {
  const served = await serveTurnstileFixture(ROOT)
  t.after(() => served.close())
  const parent = await fetch(`${served.origin}/simulated/gated.html`).then((r) => r.text())
  assert.match(parent, /Additional Verification Required/)
  assert.match(parent, /Cloudflare Ray ID: 0000000000000000/)
  assert.ok(parent.includes(`src="${served.frameOrigin}/challenge-frame.html"`), 'the challenge frame is another origin')
  assert.ok(!parent.includes('__FRAME_ORIGIN__'))
  const frame = await fetch(`${served.frameOrigin}/simulated/challenge-frame.html`).then((r) => r.text())
  assert.match(frame, /type="checkbox"/)
  assert.match(frame, /Verify you are human/)
  assert.match(frame, /postMessage/)
  // The protected page is what a solved gated page navigates to: no barrier markers at all.
  const destination = await fetch(`${served.origin}/simulated/protected.html`).then((r) => r.text())
  assert.doesNotMatch(destination, /Just a moment|Additional Verification Required|Ray ID/)
  // The terminal rejection fixture keeps Cloudflare's visible error family (the verdict must be `blocked`).
  const blocked = await fetch(`${served.origin}/simulated/blocked.html`).then((r) => r.text())
  assert.match(blocked, /Security Check Failed/)
  assert.match(blocked, /Error code: 600010/)
})

test('the fixture server refuses traversal and unknown files', async (t) => {
  const served = await serveTurnstileFixture(ROOT)
  t.after(() => served.close())
  assert.equal((await fetch(`${served.origin}/..%2f..%2fpackage.json`)).status, 404)
  assert.equal((await fetch(`${served.origin}/nope.html`)).status, 404)
})

test('live: the official Turnstile client is reachable (opt-in, skipped without FARO_TURNSTILE_LIVE=1)', { skip: process.env.FARO_TURNSTILE_LIVE !== '1' }, async () => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/api.js', { signal: controller.signal })
    assert.equal(response.status, 200)
    assert.match(String(response.headers.get('content-type')), /javascript/)
  } finally {
    clearTimeout(timer)
  }
})
