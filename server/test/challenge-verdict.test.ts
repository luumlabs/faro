import { test } from 'node:test'
import assert from 'node:assert/strict'
import { challengeOutside, challengeVerdict, clearedWhileHeld, reloadWouldHelp, type ChallengeSignals } from '../src/services/challenge-verdict.ts'
import { challengeLease, challengeVerdict as validateVerdict, challengeOutcomeText, leaseLive, terminalFor, verdictUnlocksAgent, CHALLENGE_LEASE_VERSION } from '../../shared/challenge-session.ts'
import { cloudflareTerminal } from './fixtures/cloudflare-terminal.ts'

/*
 * The verdict is the feature's honesty boundary (audit 2026-11-08 §B.3(4)): `clear` only with evidence, `blocked` only
 * with a terminal rejection, and `unknown` everywhere else — including when the geometry moved under her finger or the
 * probe could not read enough. These are the same readings the desktop probe returns (title/text/elements/frameUrls/
 * cookies), never a fabricated success.
 */

const ORIGIN = 'https://jobs.example.test'
const DOC = 'fixture:1'
const now = Date.now()
const later = (seconds: number) => now / 1000 + seconds

const interstitial = {
  url: 'https://jobs.example.test/view',
  documentId: DOC,
  title: 'Just a moment…',
  text: 'Additional Verification Required\nRay ID: 1234567890abcdef\nReturn home',
  elements: '[e1] link "Return home"',
  frameUrls: ['https://challenges.cloudflare.com/turnstile/v0/fixture'],
}
const normal = { url: 'https://jobs.example.test/view', documentId: DOC, title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"' }
const normalReload = { ...normal, documentId: 'fixture:2' }
const clearance = (expires = later(3600)) => [{ name: 'cf_clearance', expires }]

function signals(over: Partial<ChallengeSignals> = {}): ChallengeSignals {
  return {
    origin: ORIGIN,
    documentId: DOC,
    expectedBlocked: true,
    first: interstitial,
    cookies: [],
    now,
    ...over,
  }
}

test('a gated page whose barrier and challenge frame are gone, with a new document, is clear', () => {
  const v = challengeVerdict(signals({ first: { ...normal, documentId: 'fixture:2' } }))
  assert.equal(v.state, 'clear')
  assert.equal(v.why, 'barrier_gone')
  assert.equal(v.evidence.documentChanged, true)
  assert.equal(v.evidence.iframeHosts, undefined)
  assert.equal(challengeOutcomeText(v, 'jobs.example.test').includes('quedó superada'), true)
  assert.equal(verdictUnlocksAgent(v), true)
})

test('a gated page that now looks normal but was not asked again is unknown until the URL is probed', () => {
  const s = signals({ first: normal })
  const v = challengeVerdict(s)
  assert.equal(v.state, 'unknown')
  assert.equal(v.why, 'no_reload_check')
  assert.equal(verdictUnlocksAgent(v), false)
  assert.equal(reloadWouldHelp(s), true)
  const again = challengeVerdict({ ...s, reload: normalReload })
  assert.equal(again.state, 'clear')
  assert.equal(again.evidence.reload?.attempted, true)
  assert.equal(again.evidence.reload?.barrier, false)
})

test('cf_clearance present and unexpired is clear; expired or absent never is', () => {
  const fresh = challengeVerdict(signals({ first: normal, cookies: clearance() }))
  assert.equal(fresh.state, 'clear')
  assert.equal(fresh.why, 'clearance_cookie')
  assert.equal(fresh.evidence.clearance?.present, true)
  assert.ok(fresh.evidence.clearance?.expiresAt)
  const expired = challengeVerdict(signals({ first: normal, cookies: clearance(later(-60)) }))
  assert.equal(expired.state, 'unknown')
  assert.equal(expired.evidence.clearance?.present, false)
  const sessionCookie = challengeVerdict(signals({ first: normal, cookies: [{ name: 'cf_clearance' }] }))
  assert.equal(sessionCookie.state, 'clear')
})

test('a clearance cookie in front of the barrier is not a success', () => {
  const v = challengeVerdict(signals({ first: interstitial, cookies: clearance() }))
  assert.equal(v.state, 'unknown')
  assert.equal(v.why, 'clearance_but_barrier')
})

test('the honest answer to an unresolved barrier is unknown, and asking the URL again would not change it', () => {
  const s = signals({ first: interstitial })
  const v = challengeVerdict(s)
  assert.equal(v.state, 'unknown')
  assert.equal(v.why, 'barrier_persists')
  assert.equal(reloadWouldHelp(s), false)
  assert.match(challengeOutcomeText(v), /No pude confirmar|sigue suspendido/)
})

test('a terminal Cloudflare rejection is blocked, with the code, and does not claim success', () => {
  const v = challengeVerdict(signals({ origin: 'https://debug.challenges.cloudflare.com', first: { ...cloudflareTerminal, documentId: 'doc:1' } }))
  assert.equal(v.state, 'blocked')
  assert.equal(v.why, 'rejection_code')
  assert.equal(v.evidence.code, '600010')
  assert.equal(verdictUnlocksAgent(v), false)
  assert.match(challengeOutcomeText(v, 'jobs.example.test'), /rechazó la verificación.*600010/)
  assert.match(challengeOutcomeText(v), /sin repetir el intento/)
})

test('a challenge frame still in the document is not a clear verdict for a gated page', () => {
  const v = challengeVerdict(signals({ first: { ...normal, frameUrls: interstitial.frameUrls } }))
  assert.equal(v.state, 'unknown')
  assert.equal(v.why, 'challenge_frame_present')
  assert.deepEqual(v.evidence.iframeHosts, ['challenges.cloudflare.com'])
})

test('geometry that moved under her finger never counts as evidence, unless the cookie says so', () => {
  const moved = challengeVerdict(signals({ first: normal, geometry: 'changed' }))
  assert.equal(moved.state, 'unknown')
  assert.equal(moved.why, 'geometry_changed')
  assert.equal(moved.evidence.geometry, 'changed')
  const frozen = challengeVerdict(signals({ first: normal, geometry: 'frozen', cookies: clearance() }))
  assert.equal(frozen.state, 'clear')
})

test('a probe that landed on another origin, or an empty reading, is unknown rather than success', () => {
  const elsewhere = challengeVerdict(signals({ first: { ...normal, url: 'https://evil.example.test/view' } }))
  assert.equal(elsewhere.state, 'unknown')
  assert.equal(elsewhere.why, 'origin_changed')
})

test('where her last tap landed is evidence the tool can tell her about', () => {
  const outside = { inside: false, frameHost: 'jobs.example.test', at: now }
  const v = challengeVerdict(signals({ first: interstitial, lastTap: outside }))
  assert.equal(v.state, 'unknown')
  assert.deepEqual(v.evidence.lastTap, outside)
  assert.match(challengeOutcomeText(v), /no cayó dentro del recuadro/)
})

test('the lease and verdict validators discard malformed authority instead of repairing it', () => {
  const lease = {
    version: CHALLENGE_LEASE_VERSION, id: 'chl_0123456789abcdef', conversationId: 'cnv_0123456789', agentId: 'agt_0123456789',
    controlId: 'ctrl_0123456789', tokenHash: 'a'.repeat(64), documentId: 'fixture:1', stepId: 'msg_0123456789',
    origin: ORIGIN, deviceId: null, issuedAt: now, expiresAt: now + 60_000, maxExpiresAt: now + 120_000, singleUse: true,
    state: 'human', expectedBlocked: true, geometry: 'frozen',
  }
  const ok = challengeLease(lease)
  assert.ok(ok)
  assert.equal(ok!.expectedBlocked, true)
  assert.equal(ok!.geometry, 'frozen')
  assert.equal(leaseLive(ok!), true)
  for (const bad of [{ ...lease, version: 1 }, { ...lease, tokenHash: 'not-hex' }, { ...lease, origin: 'http://jobs.example.test' }, { ...lease, singleUse: false }, { ...lease, state: 'verified', verdict: { version: 2, state: 'unknown', why: 'x', evidence: {}, at: now } }, { ...lease, expiresAt: now + 200_000 }]) {
    assert.equal(challengeLease(bad), undefined)
  }
  assert.equal(validateVerdict({ version: 2, state: 'clear', why: 'clearance_cookie', evidence: {}, at: now })?.state, 'clear')
  assert.equal(validateVerdict({ version: 2, state: 'maybe', why: 'x', evidence: {}, at: now }), undefined)
  assert.equal(terminalFor('clear'), 'verified')
  assert.equal(terminalFor('blocked'), 'blocked')
  assert.equal(terminalFor('unknown'), 'unverified')
  assert.equal(leaseLive({ ...ok!, state: 'verified' }), false)
})

test('a document its own site still marks as a challenge is the barrier, whatever its language, even with a clearance cookie', () => {
  // The desktop does not read such a page: the mark is the whole observation, and it is enough to say «not yet».
  const marked = { url: 'https://jobs.example.test/view', documentId: DOC, title: 'Un instant…', text: '', elements: '', challenge: 'cloudflare' }
  const base: ChallengeSignals = { origin: ORIGIN, documentId: DOC, expectedBlocked: true, first: marked, cookies: [], now }
  assert.deepEqual([challengeVerdict(base).state, challengeVerdict(base).why], ['unknown', 'barrier_persists'])
  const withCookie = challengeVerdict({ ...base, cookies: [{ name: 'cf_clearance', expires: later(3600) }] })
  assert.deepEqual([withCookie.state, withCookie.why], ['unknown', 'clearance_but_barrier'])
  assert.equal(reloadWouldHelp(base), false, 'a page still behind its challenge is never asked again')
  // A mark this code did not produce is no mark.
  assert.equal(challengeVerdict({ ...base, first: { ...marked, challenge: 'yes' }, cookies: [{ name: 'cf_clearance', expires: later(3600) }] }).state, 'clear')
})

test('while she holds it, only the whole evidence at once lets the agent go on without her press', () => {
  const lease = { id: 'chl_fixture_0001', origin: ORIGIN }
  const whole = { url: 'https://jobs.example.test/view?x=1', navigated: true, holder: 'person', challengeId: lease.id, cookies: [{ name: 'cf_clearance', expires: later(3600) }] }
  assert.equal(clearedWhileHeld(lease, challengeOutside(whole), now), true)
  // A session clearance (no expiry) is present for this session.
  assert.equal(clearedWhileHeld(lease, challengeOutside({ ...whole, cookies: [{ name: 'cf_clearance' }] }), now), true)
  for (const weak of [
    { ...whole, cookies: [] },
    { ...whole, cookies: [{ name: 'cf_clearance', expires: later(-1) }] },
    { ...whole, cookies: [{ name: 'cf_clearance_x', expires: later(3600) }] },
    { ...whole, navigated: false },
    { ...whole, challenge: 'cloudflare' },
    { ...whole, challengeId: 'chl_other_00001' },
    { ...whole, challengeId: undefined },
    { ...whole, holder: 'agent' },
    { ...whole, holder: undefined },
    { ...whole, url: 'https://jobs.example.test.evil.test/view' },
    { ...whole, url: 'http://jobs.example.test/view' },
  ]) assert.equal(clearedWhileHeld(lease, challengeOutside(weak), now), false, JSON.stringify(weak))
  // A malformed answer is no observation at all.
  for (const raw of [undefined, null, 'ok', {}, { ...whole, url: 7 }, { ...whole, navigated: 'true' }, { ...whole, cookies: 'cf_clearance' }]) {
    assert.equal(challengeOutside(raw), undefined)
    assert.equal(clearedWhileHeld(lease, challengeOutside(raw), now), false)
  }
  // Only names and expiries cross: nothing else of a cookie is kept.
  assert.deepEqual(challengeOutside({ ...whole, cookies: [{ name: 'cf_clearance', expires: 9, value: 'secret', domain: '.x' }, { value: 'nameless' }] })!.cookies, [{ name: 'cf_clearance', expires: 9 }])
})
