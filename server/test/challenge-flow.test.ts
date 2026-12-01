import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Db } from '../src/db.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { ChallengeSessions } from '../src/services/challenge-session.ts'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * The end-to-end shape of the fix at the server level: browser_handoff with a CAPTCHA hands the window over, the
 * server issues the challenge lease (the desktop freezes the page geometry for its whole life), waits, and — before the
 * agent may continue — probes and judges. Only `clear` continues; `blocked` informs and ends; `unknown` keeps the step
 * suspended. The desktop is a transport double here; its real freeze/stale-tap behaviour has its own desktop tests.
 */

const tool = (name: string) => browserTools.find((x) => x.name === name)! as Tool<any>
const interstitial = {
  url: 'https://jobs.example.test/view',
  documentId: 'doc:1',
  title: 'Just a moment…',
  text: 'Additional Verification Required\nRay ID: 1234567890abcdef\nReturn home',
  elements: '[e1] link "Return home"',
  frameUrls: ['https://challenges.cloudflare.com/turnstile/v0/fixture'],
  cookies: [],
}
const protectedPage = { url: 'https://jobs.example.test/view', documentId: 'doc:2', title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"', frameUrls: [], cookies: [] }
const rejection = {
  url: 'https://jobs.example.test/view', documentId: 'doc:1', title: 'Attention Required! | Cloudflare',
  text: 'Security Check Failed\nError code: 300010\nCloudflare Ray ID: 1234567890abcdef', elements: '', frameUrls: [], cookies: [],
}

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-challenge-flow-'))
  const db = new Db(dir), at = new Date().toISOString()
  db.insert('agents', { id: 'agt_challenge', name: 'Test', glyph: 'x', color: '#000', provider: 'test', model: 'test', created_at: at, updated_at: at })
  db.setSetting('autonomy', 'auto')
  const conversations = new ConversationService(db, dir), c = conversations.create('agt_challenge')
  const human = conversations.add(c.id, { role: 'user', source: 'mac', content: 'Entra en jobs.example.test y mira la oferta' })
  let page: any = { ...interstitial }
  let probe: any = protectedPage
  const calls: { op: string; params: any }[] = [], notices: any[] = []
  const bridge: any = {
    control: () => undefined,
    handoff() {},
    async waitForHandback() { page = { ...protectedPage }; return 'returned' },
    challengeHit(sessionKey: string, info: any) { challenge.noteTap(sessionKey, info) },
    async call(op: string, params: any) {
      calls.push({ op, params })
      if (op === 'location') return { url: page.url, title: page.title, documentId: page.documentId }
      if (op === 'text') return { ...page, password: false }
      if (op === 'snapshot') return { ...page }
      if (op === 'describe' || op === 'describeAt' || op === 'focused') return { url: page.url, frameUrl: page.url, documentId: page.documentId, tag: 'div', role: 'generic', label: '', sensitive: false }
      if (op === 'takeover') return { ok: true, holder: 'person', controlId: 'ctrl_flow_fixture' }
      if (op === 'challenge_begin') return { ok: true, w: 393, h: 740 }
      if (op === 'challenge_end') return { ok: true }
      if (op === 'verification_probe') return params.reload ? { ...probe, reload: probe } : { ...probe }
      return {}
    },
  }
  const challenge = new ChallengeSessions({ db, bridge: bridge as any, idleTtlMs: 60_000 })
  const app: any = {
    db, bridge, challenge, conversations,
    notifications: { send: (x: any) => notices.push(x), markRead() {} },
    activity: { add() {} },
    agents: { list: () => [{ id: 'agt_challenge', name: 'Test' }] },
  }
  const ctx: any = { app, agent: { id: 'agt_challenge', name: 'Test' }, conversationId: c.id, depth: 0, humanMessageId: human.id, tainted: false, signal: new AbortController().signal }
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const run = async (name = 'browser_handoff', args: any = { motivo: 'captcha', reason: 'Resuelve la verificación y pulsa Listo' }) => {
    const x = tool(name)
    const action = await x.describe(args, ctx)
    return x.run(args, { ...ctx, action })
  }
  return { db, bridge, challenge, app, ctx, calls, notices, run, page: (p: any) => { page = { ...page, ...p } }, probe: (p: any) => { probe = { ...p } }, opens: () => calls.filter((x) => x.op === 'challenge_begin') }
}

test('a clear probe continues the agent: the lease was issued, the geometry frozen, and the verdict has evidence', async (t) => {
  const f = fixture(t)
  const result = await f.run()
  const begin = f.opens()[0]
  assert.ok(begin, 'the desktop must be asked to freeze before the agent may continue')
  assert.equal(begin.params.sessionKey, f.ctx.conversationId)
  assert.equal(begin.params.documentId, 'doc:1')
  assert.ok(begin.params.hosts.includes('challenges.cloudflare.com'))
  const calls = f.calls.map((x) => x.op)
  assert.ok(calls.indexOf('takeover') < calls.indexOf('challenge_begin'))
  assert.ok(calls.indexOf('challenge_begin') < calls.indexOf('verification_probe'))
  assert.equal(result.outcome, undefined)
  assert.equal(result.endTurn, undefined)
  assert.match(result.content, /quedó superada/)
  const lease = f.challenge.closed(begin.params.challengeId)
  assert.equal(lease?.state, 'verified')
  assert.equal(lease?.documentId, 'doc:1')
  assert.equal(lease?.stepId, f.ctx.humanMessageId)
  assert.equal(lease?.verdict?.state, 'clear')
  assert.ok(f.calls.some((x) => x.op === 'challenge_end' && x.params.challengeId === begin.params.challengeId))
})

test('an unverified probe keeps the step suspended and says so', async (t) => {
  const f = fixture(t)
  f.probe(interstitial)
  const result = await f.run()
  assert.equal(result.outcome, 'unverified')
  assert.equal(result.endTurn, true)
  assert.match(result.content, /No pude confirmar/)
  assert.match(result.content, /sigue suspendido/)
  const lease = f.challenge.closed(f.opens()[0]!.params.challengeId)
  assert.equal(lease?.state, 'unverified')
  assert.equal(lease?.verdict?.state, 'unknown')
})

test('a terminal rejection is reported as blocked, never as a completed challenge', async (t) => {
  const f = fixture(t)
  f.probe(rejection)
  const result = await f.run()
  assert.equal(result.outcome, 'blocked')
  assert.equal(result.endTurn, true)
  assert.match(result.content, /300010/)
  const lease = f.challenge.closed(f.opens()[0]!.params.challengeId)
  assert.equal(lease?.state, 'blocked')
})

test('the lease remembers whether the page was a barrier, so the reload probe can be meaningful', async (t) => {
  const f = fixture(t)
  await f.run()
  assert.equal(f.challenge.closed(f.opens()[0]!.params.challengeId)?.expectedBlocked, true)
})

test('if the desktop cannot freeze the geometry there is no lease, and the ordinary handoff still works', async (t) => {
  const f = fixture(t)
  const original = f.bridge.call.bind(f.bridge)
  f.bridge.call = async (op: string, params: any) => {
    if (op === 'challenge_begin') throw new Error('desktop_unavailable')
    return original(op, params)
  }
  const result = await f.run()
  assert.match(result.content, /devolvió el control/)
  assert.equal(f.challenge.closed('ctrl_flow_fixture'), undefined)
  assert.equal(f.challenge.isLive(f.ctx.conversationId), false)
})
