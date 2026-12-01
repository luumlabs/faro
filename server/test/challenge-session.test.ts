import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Db } from '../src/db.ts'
import { ChallengeSessions } from '../src/services/challenge-session.ts'
import { challengeOutcomeText, verdictUnlocksAgent } from '../../shared/challenge-session.ts'

/*
 * ChallengeSession / lease v2 (audit 2026-11-08 §B.3(2),(5)): issued here, tied to document+step, sliding TTL that does
 * not time out while she works, one authenticated device, redeemed exactly once, and only a `clear` verdict unlocks
 * the suspended step. The desktop is represented by a bridge double that records the freeze/release and scripts the
 * probe readings; nothing here needs Electron or the network.
 */

const sha = (v: string) => createHash('sha256').update(v).digest('hex')
const ORIGIN = 'https://jobs.example.test'
const controlId = 'ctrl_fixture_0001'

const interstitial = {
  url: 'https://jobs.example.test/view', documentId: 'doc:1', title: 'Just a moment…',
  text: 'Additional Verification Required\nRay ID: 1234567890abcdef', elements: '[e1] link "Return home"',
  frameUrls: ['https://challenges.cloudflare.com/turnstile/v0/fixture'], cookies: [],
}
const protectedPage = { url: 'https://jobs.example.test/view', documentId: 'doc:2', title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"', frameUrls: [], cookies: [] }

class FakeBridge {
  calls: { op: string; params: any }[] = []
  probes: any[] = []
  failProbe = false
  async call(op: string, params: any) {
    this.calls.push({ op, params })
    if (op === 'challenge_begin') return { ok: true, w: 393, h: 740 }
    if (op === 'challenge_end') return { ok: true }
    if (op === 'verification_probe') {
      if (this.failProbe) throw new Error('probe_down')
      const next = this.probes.length > 1 ? this.probes.shift() : this.probes[0]
      if (!next) throw new Error('no_probe_fixture')
      return { ...next, reload: params.reload ? next.reload : undefined }
    }
    throw new Error(`unexpected_op:${op}`)
  }
}

function fixture(t: any, options: { idleTtlMs?: number; maxTtlMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-challenge-'))
  const db = new Db(dir), bridge = new FakeBridge()
  const challenge = new ChallengeSessions({ db, bridge: bridge as any, ...options })
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const begin = (over: Record<string, unknown> = {}) => challenge.begin({
    conversationId: 'cnv_fixture_01', agentId: 'agt_fixture_01', controlId, documentId: 'doc:1', stepId: 'msg_fixture_01',
    origin: ORIGIN, expectedBlocked: true, ...over,
  })
  return { db, bridge, challenge, begin }
}

test('the server issues the lease: capability hash, document, step, providers, and the desktop is asked to freeze', async (t) => {
  const f = fixture(t)
  const lease = await f.begin()
  assert.ok(lease)
  assert.equal(lease!.version, 2)
  assert.equal(lease!.tokenHash, sha(controlId))
  assert.equal(lease!.documentId, 'doc:1')
  assert.equal(lease!.stepId, 'msg_fixture_01')
  assert.equal(lease!.origin, ORIGIN)
  assert.equal(lease!.singleUse, true)
  assert.equal(lease!.state, 'human')
  assert.equal(lease!.deviceId, null)
  assert.ok(lease!.expiresAt > Date.now())
  const call = f.bridge.calls.find((c) => c.op === 'challenge_begin')
  assert.ok(call)
  assert.equal(call!.params.sessionKey, 'cnv_fixture_01')
  assert.equal(call!.params.challengeId, lease!.id)
  assert.equal(call!.params.documentId, 'doc:1')
  assert.ok(call!.params.hosts.includes('challenges.cloudflare.com'))
  // Persisted (no plain capability, no page text), and live from the server's point of view.
  assert.ok(f.db.setting(`browser.challenge:${lease!.id}`, null))
  assert.equal(f.challenge.isLive('cnv_fixture_01'), true)
})

test('a desktop that cannot confirm the freeze gets no lease: the geometry fix fails closed', async (t) => {
  const f = fixture(t)
  f.bridge.call = async (op: string) => { if (op === 'challenge_begin') throw new Error('desktop_unavailable'); throw new Error('unexpected') }
  assert.equal(await f.begin(), undefined)
  assert.equal(f.challenge.isLive('cnv_fixture_01'), false)
})

test('a second challenge replaces the first one, releasing its frozen geometry', async (t) => {
  const f = fixture(t)
  const first = await f.begin()
  const second = await f.challenge.begin({ conversationId: 'cnv_fixture_01', agentId: 'agt_fixture_01', controlId: 'ctrl_other_0002', documentId: 'doc:1', stepId: 'msg_fixture_02', origin: ORIGIN, expectedBlocked: true })
  assert.ok(first && second && first.id !== second.id)
  assert.ok(f.bridge.calls.some((c) => c.op === 'challenge_end' && c.params.challengeId === first!.id))
  assert.equal(f.challenge.lease('cnv_fixture_01')?.id, second!.id)
})

test('the capability is the phone-presented controlId; the first authenticated device binds it', async (t) => {
  const f = fixture(t)
  const lease = (await f.begin())!
  assert.throws(() => f.challenge.claim('cnv_fixture_01', { controlId: 'ctrl_impostor_01', deviceId: 'phone-a' }), /challenge_control_changed/)
  const claimed = f.challenge.claim('cnv_fixture_01', { controlId, deviceId: 'phone-a' })
  assert.equal(claimed?.deviceId, 'phone-a')
  assert.equal(claimed?.state, 'claimed')
  assert.throws(() => f.challenge.claim('cnv_fixture_01', { controlId, deviceId: 'phone-b' }), /challenge_wrong_device/)
  assert.throws(() => f.challenge.claim('cnv_fixture_01', { controlId, deviceId: undefined as any }), /challenge_device_unknown/)
  assert.equal(f.challenge.lease('cnv_fixture_01')?.id, lease.id)
})

test('clear: the probe evidence is a verdict, the lease is redeemed once and the step unlocks', async (t) => {
  const f = fixture(t)
  const lease = (await f.begin())!
  f.challenge.claim('cnv_fixture_01', { controlId, deviceId: 'phone-a' })
  f.bridge.probes.push(protectedPage) // document changed after solving: no reload needed
  const result = await f.challenge.complete('cnv_fixture_01', { controlId, deviceId: 'phone-a' })
  assert.equal(result.ok, true)
  assert.equal(result.verdict?.state, 'clear')
  assert.equal(result.verdict?.why, 'barrier_gone')
  assert.equal(result.lease?.state, 'verified')
  assert.equal(verdictUnlocksAgent(result.verdict), true)
  assert.match(challengeOutcomeText(result.verdict, 'jobs.example.test'), /quedó superada/)
  // Single use: the same lease cannot be completed again, nor redeemed by id.
  assert.equal((await f.challenge.complete('cnv_fixture_01')).ok, false)
  assert.throws(() => f.challenge.redeem(lease.id, { verdict: result.verdict! }), /challenge_already_redeemed/)
  assert.equal(f.db.setting(`browser.challenge:${lease.id}`, null), null)
  // The frozen geometry is released exactly with the verdict.
  assert.ok(f.bridge.calls.some((c) => c.op === 'challenge_end' && c.params.challengeId === lease.id))
})

test('unknown keeps the agent suspended and never claims the challenge was solved', async (t) => {
  const f = fixture(t)
  await f.begin()
  f.bridge.probes.push(interstitial)
  const result = await f.challenge.complete('cnv_fixture_01')
  assert.equal(result.ok, true)
  assert.equal(result.verdict?.state, 'unknown')
  assert.equal(result.verdict?.why, 'barrier_persists')
  assert.equal(result.lease?.state, 'unverified')
  assert.equal(verdictUnlocksAgent(result.verdict), false)
  assert.match(challengeOutcomeText(result.verdict), /sigue suspendido/)
  // …and the lease is consumed even when unverified: a retry needs a new acquisition, never a silent reuse.
  assert.equal((await f.challenge.complete('cnv_fixture_01')).ok, false)
})

test('a terminal rejection is blocked with its code, and the note tells the agent to stop', async (t) => {
  const f = fixture(t)
  await f.begin()
  f.bridge.probes.push({ url: 'https://jobs.example.test/view', documentId: 'doc:1', title: 'Attention Required! | Cloudflare', text: 'Security Check Failed\nError code: 600010 (Unknown)\nCloudflare Ray ID: 1234567890abcdef', elements: '', frameUrls: [], cookies: [] })
  const result = await f.challenge.complete('cnv_fixture_01')
  assert.equal(result.verdict?.state, 'blocked')
  assert.equal(result.verdict?.evidence.code, '600010')
  assert.equal(result.lease?.state, 'blocked')
  assert.match(challengeOutcomeText(result.verdict), /rechazó la verificación/)
})

test('a gated page that now looks normal is asked again before it can be clear', async (t) => {
  const f = fixture(t)
  await f.begin()
  const sameDocument = { ...protectedPage, documentId: 'doc:1' }
  f.bridge.probes.push(sameDocument, { ...sameDocument, reload: { ...protectedPage, documentId: 'doc:3' } })
  const result = await f.challenge.complete('cnv_fixture_01')
  assert.equal(result.verdict?.state, 'clear')
  assert.equal(result.verdict?.why, 'barrier_gone')
  assert.equal(result.verdict?.evidence.reload?.attempted, true)
  assert.equal(f.bridge.calls.filter((c) => c.op === 'verification_probe').length, 2)
  assert.equal(f.bridge.calls.filter((c) => c.op === 'verification_probe')[1]!.params.reload, true)
})

test('a probe that fails is unknown, not success, and still consumes the lease', async (t) => {
  const f = fixture(t)
  const lease = (await f.begin())!
  f.bridge.failProbe = true
  const result = await f.challenge.complete('cnv_fixture_01')
  assert.equal(result.ok, true)
  assert.equal(result.verdict?.state, 'unknown')
  assert.equal(result.verdict?.why, 'probe_failed')
  assert.equal(result.lease?.state, 'unverified')
  assert.equal(verdictUnlocksAgent(result.verdict), false)
  assert.equal(f.challenge.closed(lease.id)?.state, 'unverified')
})

test('another device cannot redeem a claimed lease', async (t) => {
  const f = fixture(t)
  await f.begin()
  f.challenge.claim('cnv_fixture_01', { controlId, deviceId: 'phone-a' })
  f.bridge.probes.push(protectedPage)
  const wrong = await f.challenge.complete('cnv_fixture_01', { controlId, deviceId: 'phone-b' })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.reason, 'wrong_device')
  assert.equal(f.challenge.isLive('cnv_fixture_01'), true)
  const right = await f.challenge.complete('cnv_fixture_01', { controlId, deviceId: 'phone-a' })
  assert.equal(right.ok, true)
})

test('the idle TTL slides with her interaction and expires when nobody is there', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture(t, { idleTtlMs: 250, maxTtlMs: 5_000 })
  f.bridge.probes.push(protectedPage)
  const lease = (await f.begin({ ttlMs: 120 }))!
  const originalDeadline = lease.expiresAt
  t.mock.timers.tick(70)
  f.challenge.touch('cnv_fixture_01')
  t.mock.timers.tick(90) // 160 ms after issue: past the original 120 ms, inside the slid window
  assert.equal(f.challenge.isLive('cnv_fixture_01'), true)
  assert.ok(f.challenge.lease('cnv_fixture_01')!.expiresAt > originalDeadline)
  t.mock.timers.tick(260)
  assert.equal(f.challenge.isLive('cnv_fixture_01'), false)
  assert.ok(f.bridge.calls.some((c) => c.op === 'challenge_end' && c.params.challengeId === lease.id))
  assert.equal((await f.challenge.complete('cnv_fixture_01')).ok, false)
})

test('a lease from a previous process is closed unverified at start-up, never resumed as if it were clear', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-challenge-restart-'))
  const db = new Db(dir), bridge = new FakeBridge()
  const first = new ChallengeSessions({ db, bridge: bridge as any })
  const lease = await first.begin({ conversationId: 'cnv_fixture_01', agentId: 'agt_fixture_01', controlId, documentId: 'doc:1', stepId: 'msg_fixture_01', origin: ORIGIN, expectedBlocked: true })
  assert.ok(lease)
  const second = new ChallengeSessions({ db, bridge: bridge as any })
  assert.equal(second.isLive('cnv_fixture_01'), false)
  assert.equal(db.setting(`browser.challenge:${lease!.id}`, null), null)
  db.close(); rmSync(dir, { recursive: true, force: true })
})

test('the last tap is kept as evidence and reaches the verdict', async (t) => {
  const f = fixture(t)
  const lease = (await f.begin())!
  f.challenge.noteTap('cnv_fixture_01', { challengeId: lease.id, inside: false, frameHost: 'jobs.example.test' })
  f.bridge.probes.push(interstitial)
  const result = await f.challenge.complete('cnv_fixture_01')
  assert.deepEqual(result.verdict?.evidence.lastTap?.inside, false)
  assert.equal(f.challenge.closed(lease.id)?.lastTap?.inside, false)
  assert.match(challengeOutcomeText(result.verdict), /no cayó dentro del recuadro/)
})

test('the geometry report is evidence: a challenge whose page moved under the finger is not clear', async (t) => {
  const f = fixture(t)
  await f.begin()
  f.challenge.noteGeometry('cnv_fixture_01', 'changed')
  f.bridge.probes.push(protectedPage)
  const result = await f.challenge.complete('cnv_fixture_01', { geometry: 'changed' })
  assert.equal(result.verdict?.state, 'unknown')
  assert.equal(result.verdict?.why, 'geometry_changed')
  assert.equal(result.verdict?.evidence.geometry, 'changed')
})
