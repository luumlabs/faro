import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Db } from '../src/db.ts'
import { BrowserBridge } from '../src/services/bridge.ts'
import { ChallengeSessions } from '../src/services/challenge-session.ts'
import { wireHandoffs } from '../src/services/handoff.ts'

/*
 * Exact resumption (audit 2026-11-08 §B.3(5),(6)): the agent's turn ends while she solves the challenge (no run held
 * for minutes), the lease keeps living without a timeout while she interacts, and when she hands the control back the
 * resumed turn reads the verdict — `clear` to go on, `unknown`/`blocked` to keep the suspended step suspended. The
 * transport is the real BrowserBridge with a desktop double, so the probe and the lease really cross the wire.
 */

const KEY = 'cnv_resume_fixture'
const CONTROL = 'ctrl_resume_0001'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const answer = {
  url: 'https://jobs.example.test/view', documentId: 'doc:2', title: 'Oferta de trabajo',
  text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"', frameUrls: [], cookies: [],
}
const barrier = {
  url: 'https://jobs.example.test/view', documentId: 'doc:1', title: 'Just a moment…',
  text: 'Additional Verification Required\nRay ID: 1234567890abcdef', elements: '', frameUrls: [], cookies: [],
}

class Desktop extends EventEmitter {
  readyState = 1
  probe: any = answer
  probeFails = false
  begun: any[] = []
  ended: any[] = []
  /** What the window looks like from the outside (`challenge_state`), and the returns the server asked for. */
  state: any = {}
  looks = 0
  handbacks: any[] = []
  send(raw: string) {
    const m = JSON.parse(raw)
    if (!m.id) return
    const reply = (result: unknown) => this.emit('message', JSON.stringify({ id: m.id, result }))
    if (m.op === 'challenge_begin') { this.begun.push(m.params); return reply({ ok: true, w: 393, h: 740 }) }
    if (m.op === 'challenge_end') { this.ended.push(m.params); return reply({ ok: true }) }
    if (m.op === 'verification_probe') {
      if (this.probeFails) return this.emit('message', JSON.stringify({ id: m.id, error: 'probe_down' }))
      return reply({ ...this.probe })
    }
    if (m.op === 'challenge_state') { this.looks++; return reply({ ...this.state }) }
    if (m.op === 'handback') {
      this.handbacks.push(m.params)
      reply({ ok: true, controlId: m.params.controlId })
      // The desktop returns the window for the lease it holds and says how: `verified`, from its verdict path.
      if (m.params.verified) this.control('agent', 'verified', 'verdict')
      return
    }
    reply({})
  }
  control(holder: string, how?: string, source = 'live') {
    this.emit('message', JSON.stringify({ type: 'control', sessionKey: KEY, holder, how, controlId: CONTROL, reason: 'handoff', source }))
  }
  close() {}
}

function fixture(t: any, watchMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-challenge-resume-'))
  const db = new Db(dir), bridge = new BrowserBridge(), desktop = new Desktop()
  bridge.attach(desktop as any)
  const challenge = new ChallengeSessions({ db, bridge, idleTtlMs: 60_000, watchMs })
  const resumed: { note: string }[] = []
  const app: any = {
    bridge, challenge, db,
    runtime: { isRunning: () => false, resume: (_key: string, note: string) => resumed.push({ note }) },
    conversations: { get: () => ({ incognito: false }) },
    notifications: { send() {}, markRead() {} },
  }
  wireHandoffs(app)
  t.after(() => { bridge.attach(new EventEmitter() as any); db.close(); rmSync(dir, { recursive: true, force: true }) })
  const open = async () => {
    const lease = await challenge.begin({
      conversationId: KEY, agentId: 'agt_resume', controlId: CONTROL, documentId: 'doc:1',
      stepId: 'msg_resume_0001', origin: 'https://jobs.example.test', expectedBlocked: true,
    })
    assert.ok(lease)
    desktop.control('person')
    await sleep(5)
    return lease!
  }
  const handback = async () => {
    desktop.control('agent', 'done', 'live')
    for (let i = 0; i < 100 && !resumed.length; i++) await sleep(5)
    assert.equal(resumed.length, 1, 'the resumed turn must start exactly once')
    return resumed[0]!.note
  }
  return { db, bridge, desktop, challenge, resumed, open, handback }
}

test('clear on resumption: the turn goes on with the evidence in its first note', async (t) => {
  const f = fixture(t)
  const lease = await f.open()
  const note = await f.handback()
  assert.match(note, /quedó superada/)
  assert.match(note, /confirma el resultado de la tarea/)
  assert.equal(f.challenge.closed(lease.id)?.state, 'verified')
  assert.equal(f.desktop.begun.length, 1)
  assert.equal(f.desktop.begun[0].documentId, 'doc:1')
  assert.equal(f.desktop.ended.length, 1)
  assert.equal(f.desktop.ended[0].challengeId, lease.id)
})

test('unknown on resumption: the resumed turn is told the step stays suspended', async (t) => {
  const f = fixture(t)
  f.desktop.probe = barrier
  const lease = await f.open()
  const note = await f.handback()
  assert.match(note, /No pude confirmar|no está confirmada/)
  assert.doesNotMatch(note, /quedó superada/)
  assert.equal(f.challenge.closed(lease.id)?.state, 'unverified')
})

test('a failed probe still resumes without ever claiming the verification passed', async (t) => {
  const f = fixture(t)
  f.desktop.probeFails = true
  const lease = await f.open()
  const note = await f.handback()
  assert.match(note, /No pude confirmar|sin un veredicto comprobable/)
  assert.doesNotMatch(note, /quedó superada/)
  assert.match(note, /no está confirmada/)
  assert.equal(f.challenge.closed(lease.id)?.state, 'unverified')
})

test('closing the hold without «Listo, sigue» cancels the lease and resumes nothing', async (t) => {
  const f = fixture(t)
  const lease = await f.open()
  f.desktop.control('agent', 'released', 'release')
  await sleep(30)
  assert.equal(f.resumed.length, 0)
  assert.equal(f.challenge.isLive(KEY), false)
  assert.equal(f.challenge.closed(lease.id)?.state, 'cancelled')
})

// ── A smoother handoff: she passes it, the agent goes on; she can still press «Listo, sigue» ──

const future = () => Math.round(Date.now() / 1000) + 3600
const passed = (lease: { id: string }) => ({ url: 'https://jobs.example.test/view', navigated: true, holder: 'person', challengeId: lease.id, cookies: [{ name: 'cf_clearance', expires: future() }] })

test('a challenge she passes while she holds the window returns it by itself, and the verdict is still read from the page', async (t) => {
  const f = fixture(t, 15)
  const lease = await f.open()
  // Still in front of it: the lease is looked at from the outside and nothing is returned.
  f.desktop.state = { url: 'https://jobs.example.test/view', navigated: false, holder: 'person', challengeId: lease.id, challenge: 'cloudflare', cookies: [] }
  await sleep(80)
  assert.ok(f.desktop.looks >= 2)
  assert.deepEqual(f.desktop.handbacks, [])
  assert.equal(f.resumed.length, 0)
  // She passes it: the site's clearance, a page committed since, and a document that no longer says «challenge».
  f.desktop.state = passed(lease)
  for (let i = 0; i < 100 && !f.resumed.length; i++) await sleep(5)
  assert.deepEqual(f.desktop.handbacks, [{ sessionKey: KEY, controlId: CONTROL, verified: lease.id }])
  assert.equal(f.resumed.length, 1)
  assert.match(f.resumed[0]!.note, /pasó la verificación humana y Faro recuperó el navegador sin esperar a «Listo, sigue»/)
  assert.doesNotMatch(f.resumed[0]!.note, /pulsó «Listo, sigue»/)
  assert.match(f.resumed[0]!.note, /quedó superada/)
  assert.equal(f.challenge.closed(lease.id)?.state, 'verified')
  // The lease is closed: nothing is looked at any more.
  const looks = f.desktop.looks
  await sleep(60)
  assert.equal(f.desktop.looks, looks)
  assert.equal(f.desktop.handbacks.length, 1)
})

test('anything less than the whole evidence waits for her; her own «Listo, sigue» still ends it', async (t) => {
  const f = fixture(t, 15)
  const lease = await f.open()
  const whole = passed(lease)
  for (const weak of [
    { ...whole, cookies: [] },
    { ...whole, cookies: [{ name: 'cf_clearance', expires: 1 }] },
    { ...whole, cookies: [{ name: 'session', expires: future() }] },
    { ...whole, navigated: false },
    { ...whole, challenge: 'cloudflare' },
    { ...whole, challengeId: 'chl_another_lease_0001' },
    { ...whole, holder: 'agent' },
    { ...whole, url: 'https://elsewhere.example.test/' },
    { ...whole, navigated: 'yes' },
    {},
  ]) {
    f.desktop.state = weak
    const looks = f.desktop.looks
    for (let i = 0; i < 40 && f.desktop.looks < looks + 2; i++) await sleep(5)
    assert.deepEqual(f.desktop.handbacks, [], JSON.stringify(weak))
  }
  assert.equal(f.resumed.length, 0)
  const note = await f.handback()
  assert.match(note, /pulsó «Listo, sigue»/)
  assert.equal(f.challenge.closed(lease.id)?.state, 'verified')
})

test('only the desktop’s verdict path can say «verified»; nobody listening, nothing watched', async (t) => {
  // A `verified` that did not come from the verdict path is not a return anyone confirmed: no resumption, no success.
  const f = fixture(t)
  const lease = await f.open()
  f.desktop.control('agent', 'verified', 'live')
  await sleep(30)
  assert.equal(f.resumed.length, 0)
  assert.equal(f.challenge.closed(lease.id)?.state, 'cancelled')
  // The return is asked only for the acquisition that is held.
  assert.equal(await f.bridge.returnVerified(KEY, CONTROL, lease.id), false)
  assert.equal(await f.bridge.returnVerified('cnv_other', CONTROL, lease.id), false)
  assert.deepEqual(f.desktop.handbacks, [])
  // `watchMs: 0` (and a service nobody listens to) never looks at the window.
  const g = fixture(t)
  await g.open()
  g.desktop.state = passed({ id: 'whatever' })
  await sleep(40)
  assert.equal(g.desktop.looks, 0)
})
