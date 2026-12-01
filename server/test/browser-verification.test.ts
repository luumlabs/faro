import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Db } from '../src/db.ts'
import { Policy } from '../src/gate/policy.ts'
import { Approvals } from '../src/gate/approvals.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Runtime } from '../src/agents/runtime.ts'
import { awaitAutomaticChallenge, retireVerificationClicks, verificationAction, verificationBlocked, verificationControl, verificationRejection, grantVerification, requireVerification, VERIFICATION_CLOSED, stopVerification } from '../src/services/browser-verification.ts'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'
import { cloudflareTerminal } from './fixtures/cloudflare-terminal.ts'

const tool = (name: string) => browserTools.find(x => x.name === name)! as Tool<any>
const interstitial = { title: 'Just a moment…', text: 'Additional Verification Required\nRay ID: synthetic-fixture\nReturn home\nTroubleshooting Cloudflare Errors', elements: '[e1] link "Return home"\n[e2] link "Troubleshooting Cloudflare Errors"' }
const challenge = { frameUrl: 'https://challenges.cloudflare.com/turnstile/v0/fixture', label: 'Verify you are human' }
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-verification-'))
  const db = new Db(dir), at = new Date().toISOString()
  for (const id of ['agt_test', 'agt_other']) db.insert('agents', { id, name: 'Test', glyph: 'x', color: '#000', provider: 'test', model: 'test', created_at: at, updated_at: at })
  db.setSetting('autonomy', 'auto')
  const conversations = new ConversationService(db, dir), c = conversations.create('agt_test')
  const human = conversations.add(c.id, { role: 'user', source: 'mac', content: 'Revisa la oferta en jobs.example.test' })
  const policy = new Policy(db), approvals = new Approvals(db, policy)
  let page: any = { url: 'https://jobs.example.test/view', documentId: 'page:1', ...interstitial }
  let returned: any, reloaded: any, outside: ((n: number) => any) | undefined, looks = 0, how = 'returned', held = false, password = false, closed = false
  const calls: { op: string; args?: any }[] = [], notices: any[] = []
  const app: any = { db, policy, approvals, conversations, vault: { activeAuthorization: () => undefined, list: () => [] }, activity: { add() {} }, agents: { list: () => [{ id: 'agt_test', name: 'Test' }] }, agentTasks: { markEffect() {}, message() {} }, reflection: { schedule() {} }, notifications: { send: (x: any) => notices.push(x), markRead() {} }, bridge: {
    control: () => held ? { reason: 'handoff', controlId: 'verification-control' } : undefined,
    handoff() {},
    call: async (op: string, args?: any) => {
      calls.push({ op, args })
      if (closed && ['location', 'snapshot', 'text'].includes(op)) throw Error('Window closed')
      if (op === 'location') return { url: page.url, documentId: page.documentId }
      if (op === 'text') return { ...page, password }
      if (op === 'takeover') { held = true; return { controlId: 'verification-control' } }
      // Her one retry: the same address asked again (a fresh page when the fixture says what it shows).
      if (op === 'reload') { if (reloaded) page = { ...page, ...reloaded }; return { url: page.url, documentId: page.documentId } }
      // What the desktop sees of the window from the outside; a desktop without it answers like any unknown operation.
      if (op === 'challenge_state' && outside) return outside(looks++)
      if (['describe', 'describeAt', 'focused'].includes(op)) return { url: page.url, frameUrl: page.url, documentId: page.documentId, tag: 'div', role: 'generic', label: '', sensitive: false }
      return page
    },
    waitForHandback: async () => { if (how !== 'timeout') held = false; if (returned) page = { ...page, ...returned }; return how },
  } }
  const controller = new AbortController()
  const ctx: any = { app, agent: { id: 'agt_test', name: 'Test' }, conversationId: c.id, depth: 0, humanMessageId: human.id, tainted: false, signal: controller.signal }
  const run = async (name = 'browser_verification', args: any = {}, context = ctx) => { const x = tool(name); return x.run(args, { ...context, action: await x.describe(args, context) }) }
  const oldAsk = async (extra: any = {}, instruction: string | undefined = ctx.humanMessageId) => {
    const a = await verificationAction(ctx)
    const { approval, decided } = approvals.ask({ agentId: ctx.agent.id, conversationId: c.id, action: { ...a, category: 'browser', tier: 2, askAlways: true, ...extra }, tainted: false })
    if (instruction) db.run('UPDATE approvals SET step = ? WHERE id = ?', JSON.stringify({ humanMessageId: instruction, args: {} }), approval.id)
    return { approval, decided }
  }
  t.after(() => { for (const a of approvals.list('pending')) approvals.expire(a.id, 'deleted'); db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { ctx, app, db, approvals, policy, conversations, c, calls, notices, controller, run, oldAsk, move: (p: any) => { page = { ...page, ...p } }, after: (p: any) => { returned = p }, reloads: (p: any) => { reloaded = p }, outside: (f: (n: number) => any) => { outside = f; looks = 0 }, how: (value: string) => { how = value }, handBack: () => { held = false }, password: (value: boolean) => { password = value }, close: () => { closed = true }, human: (content: string, source = 'mac') => conversations.add(c.id, { role: 'user', source, content }) }
}

test('Cloudflare interstitial without checkbox is blocked; an ordinary article mentioning it is not', () => {
  assert.equal(verificationBlocked({ url: 'https://jobs.example.test', ...interstitial }), true)
  assert.equal(verificationBlocked({ url: 'https://docs.example.test', title: 'Understanding Cloudflare', text: interstitial.text, elements: '' }), false)
  assert.equal(verificationBlocked({ url: 'https://docs.example.test', title: 'Just a moment in history', text: 'History of a phrase', elements: '' }), false)
  assert.equal(verificationBlocked({ url: 'https://shop.example.test', title: 'Login', elements: '[e1] checkbox "I am not a robot"' }), true)
})

test('Cloudflare terminal status requires corroboration of the visible error family and page', () => {
  assert.equal(verificationRejection(cloudflareTerminal), '600010')
  assert.equal(verificationBlocked(cloudflareTerminal), true)
  const firstParty = { url: 'https://jobs.example.test/view', title: 'Attention Required! | Cloudflare', text: 'Security Check Failed\nError code: 300010\nCloudflare Ray ID: 1234567890abcdef' }
  assert.equal(verificationRejection(firstParty), '300010')
  for (const page of [
    { ...cloudflareTerminal, url: 'https://debug.challenges.cloudflare.com.example.test/' },
    { ...cloudflareTerminal, title: 'How to troubleshoot Cloudflare 600010' },
    { ...cloudflareTerminal, text: 'Security Check Failed\nError: 600010 (Unknown)' },
    { ...cloudflareTerminal, text: cloudflareTerminal.text.replace('600010', '110600') },
    { ...cloudflareTerminal, text: cloudflareTerminal.text.replace('600010', '6000100') },
    { ...cloudflareTerminal, text: cloudflareTerminal.text.replace('\nfailed', '\nsuccess') },
    { ...cloudflareTerminal, text: `${cloudflareTerminal.text}\nError: 110600` },
    { ...cloudflareTerminal, loading: true },
    { ...firstParty, title: 'Understanding a Cloudflare error', text: firstParty.text },
  ]) {
    assert.equal(verificationRejection(page), undefined)
    assert.equal(verificationBlocked(page), false)
  }
})

test('the first real 600010 leaves her one retry on a reloaded page; the second persists as blocked and preflights repeated calls', async t => {
  const e = fixture(t)
  e.move({ url: cloudflareTerminal.url })
  e.after(cloudflareTerminal)
  // Cloudflare's 600xxx is its «Generic challenge failure», Retry: Yes. The first one is not the end of the request.
  const first = await e.run()
  assert.equal(first.outcome, 'blocked')
  assert.equal(first.endTurn, undefined)
  assert.match(first.content, /Listo, sigue.*Cloudflare rechazó la verificación \(código 600010\)/)
  assert.match(first.content, /admite un reintento.*una vez más.*browser_verification una sola vez/)
  assert.match(first.content, /No recargues ni pulses tú/)
  assert.doesNotMatch(first.content, /Chrome o Safari|Termina el turno/)
  assert.equal(e.db.setting<{ outcome: string }>(`browser.verificationAttempt:${e.c.id}:${e.ctx.agent.id}`, { outcome: '' }).outcome, 'blocked')
  // A plain handoff is not the retry: only browser_verification reloads and hands the fresh page over.
  const plain = await e.run('browser_handoff', { motivo: 'captcha', reason: 'Revisar' })
  assert.equal(plain.endTurn, true)
  assert.equal(e.calls.some(x => x.op === 'reload'), false)
  assert.equal(e.notices.length, 1)

  // The retry: the same address asked again, the fresh challenge handed to her once more, and nothing pressed for her.
  e.reloads({ ...interstitial, documentId: 'page:2' })
  const retried = await e.run()
  assert.deepEqual(e.calls.filter(x => x.op === 'reload').map(x => x.args), [{ sessionKey: e.c.id, expectedDocumentId: 'page:1', noReopen: true }])
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 2)
  assert.equal(e.notices.length, 2)
  assert.match(e.notices[1].body, /recargué la página.*una vez más/i)
  assert.equal(e.calls.filter(x => ['click', 'clickAt', 'key', 'type', 'open'].includes(x.op)).length, 0)
  // She is rejected again: that is the end, exactly as it was before.
  assert.equal(retried.outcome, 'blocked')
  assert.equal(retried.endTurn, true)
  assert.match(retried.content, /Cloudflare rechazó la verificación \(código 600010\)/)
  assert.match(retried.content, /Chrome o Safari con su propia sesión/)
  assert.doesNotMatch(retried.content, /devolver el control no confirma|pedí permiso|admite un reintento/)
  assert.deepEqual(e.db.setting<any>(`browser.verificationAttempt:${e.c.id}:${e.ctx.agent.id}`, {}).retried, true)

  const runtime: any = new Runtime(e.app), v = tool('browser_verification'), h = tool('browser_handoff')
  e.policy.addRule({ agentId: e.ctx.agent.id, category: 'notify', tool: v.name, effect: 'ask', conditions: {}, note: 'Fixture only', expiresAt: null })
  for (const [target, args] of [[v, {}], [h, { motivo: 'codigo', reason: 'Revisar' }]] as const) {
    const result = await runtime.execute({ id: 'fixture', name: target.name, arguments: JSON.stringify(args) }, [target], e.ctx)
    assert.equal(result.endTurn, true)
    assert.match(result.content, /600010/)
  }
  assert.equal(e.approvals.list().length, 0)
  assert.equal(e.notices.length, 2)
  assert.equal(e.calls.filter(x => x.op === 'reload').length, 1, 'no second reload, whatever is called')

  const delayed = await e.run('browser_snapshot', { full: true })
  assert.equal(delayed.endTurn, true)
  e.move({ text: undefined, elements: undefined, unchanged: true })
  const unchanged = await e.run('browser_snapshot')
  assert.equal(unchanged.endTurn, true)
  assert.match(unchanged.content, /600010/)
  e.move({ ...cloudflareTerminal, unchanged: false })

  const untrusted = e.human('Pásame el control de nuevo', 'approval')
  await assert.rejects(e.run(v.name, {}, { ...e.ctx, humanMessageId: untrusted.id }), /600010/)
  const newRequest = e.human('Pásame el control de nuevo', 'iphone')
  const inspected = await e.run(h.name, { motivo: 'persona', reason: 'Inspecciona la página' }, { ...e.ctx, humanMessageId: newRequest.id })
  assert.equal(inspected.endTurn, true)
  assert.equal(e.notices.length, 3)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 3)
  assert.ok(e.calls.filter(x => x.op === 'location').every(x => x.args.noReopen))
  assert.equal(e.calls.some(x => x.op === 'open'), false)
})

test('a reloaded page that rejects again, or no longer shows the barrier, is never handed over for the retry', async t => {
  for (const [shown, expected] of [[cloudflareTerminal, /volvió a rechazarla.*600010/s], [{ title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"', documentId: 'page:2' }, /ya no muestra la verificación/]] as const) {
    const e = fixture(t)
    e.move(cloudflareTerminal)
    e.reloads(shown)
    const result = await e.run()
    assert.match(result.content, expected)
    assert.equal(e.calls.filter(x => x.op === 'reload').length, 1)
    assert.equal(e.calls.filter(x => x.op === 'takeover').length, 0)
    assert.equal(e.notices.length, 0)
    assert.equal(result.endTurn, shown === cloudflareTerminal ? true : undefined)
    // Spent either way: the same request never reloads twice.
    e.move(cloudflareTerminal)
    await assert.rejects(e.run(), /600010/)
    assert.equal(e.calls.filter(x => x.op === 'reload').length, 1)
  }
})

test('Stop closes the retry too: a rejection after it is the end without a new instruction of hers', async t => {
  const e = fixture(t)
  e.how('timeout'); await e.run(); e.handBack()
  stopVerification(e.ctx)
  e.move({ title: 'Attention Required! | Cloudflare', text: 'Security Check Failed\nError code: 300010\nCloudflare Ray ID: 1234567890abcdef', elements: '' })
  const read = await e.run('browser_snapshot', { full: true })
  assert.equal(read.endTurn, true)
  assert.match(read.content, /300010/)
  await assert.rejects(e.run(), /300010/)
  assert.equal(e.calls.some(x => x.op === 'reload'), false)
})

test('browser_wait says what its read shows of the real 600010: her retry while it is open, the end once it is spent', async t => {
  const e = fixture(t), ctx = { ...e.ctx, browserNoReopen: true }
  e.move({ url: cloudflareTerminal.url, title: 'Example', text: 'Still loading the next page', elements: '' })
  const ordinary = await e.run('browser_wait', { segundos: 1 }, ctx)
  assert.equal(ordinary.outcome, undefined)
  assert.equal(ordinary.endTurn, undefined)
  assert.match(ordinary.content, /Esperé 1 s.*\n\nAhora en: Example/)

  e.move(cloudflareTerminal)
  const open = await e.run('browser_wait', { segundos: 1 }, ctx)
  assert.equal(open.outcome, 'blocked')
  assert.equal(open.endTurn, undefined)
  assert.match(open.content, /600010.*admite un reintento/)
  // Her retry already spent on this site: the same read ends the turn, as it always did.
  e.db.setSetting(`browser.verificationAttempt:${e.c.id}:${e.ctx.agent.id}`, { document: 'spent', domain: new URL(cloudflareTerminal.url).hostname, outcome: 'blocked', retried: true })
  const result = await e.run('browser_wait', { segundos: 1 }, ctx)
  assert.equal(result.outcome, 'blocked')
  assert.equal(result.endTurn, true)
  assert.equal(result.tainted, true)
  assert.match(result.content, /600010/)
  assert.ok(e.calls.every(x => x.args.noReopen))
  assert.deepEqual(e.calls.map(x => x.op), ['wait', 'snapshot', 'wait', 'snapshot', 'wait', 'snapshot'])
})

test('closing an attempt reports the current block without reopening; a closed window stays unverified', async t => {
  const e = fixture(t)
  e.move(cloudflareTerminal)
  const closed = await e.run('browser_verification', { done: true })
  assert.equal(closed.outcome, 'blocked')
  assert.equal(closed.endTurn, true)
  assert.ok(e.calls.filter(c => ['snapshot', 'location'].includes(c.op)).every(c => c.args.noReopen))
  e.close()
  const gone = await e.run('browser_verification', { done: true })
  assert.equal(gone.outcome, 'unverified')
  assert.equal(e.calls.some(c => c.op === 'open' || c.op === 'takeover'), false)
})

for (const state of ['terminal', 'closed', 'changed document']) test(`deferred manual verification drops its approval for ${state} without reopen or carry`, async t => {
  const e = fixture(t), runtime: any = new Runtime(e.app), v = tool('browser_verification')
  e.move({ url: cloudflareTerminal.url })
  const action = await runtime.describeStep(v, {}, e.ctx)
  const { approval, decided } = e.approvals.ask({ agentId: e.ctx.agent.id, conversationId: e.c.id, action, tainted: false })
  e.approvals.decide(approval.id, 'approve', { by: 'desktop', strong: false })
  assert.equal((await decided).status, 'approved')
  const step = { tool: v, args: {}, action, ctx: e.ctx, title: action.title, approvalId: approval.id, url: cloudflareTerminal.url }
  // Terminal: the site rejected it and her one retry on this site is already spent.
  if (state === 'terminal') { e.move(cloudflareTerminal); e.db.setSetting(`browser.verificationAttempt:${e.c.id}:${e.ctx.agent.id}`, { document: 'spent', domain: new URL(cloudflareTerminal.url).hostname, outcome: 'blocked', retried: true }) }
  else if (state === 'closed') e.close()
  else e.move({ documentId: 'page:2' })
  const result = await runtime.runApprovedStep(e.c.id, step, e.ctx.signal)
  assert.equal(result.endTurn, true)
  assert.equal(result.dropped, true)
  assert.equal(result.carried, undefined)
  assert.match(result.text, state === 'terminal' ? /600010/ : /cambió o se cerró/)
  assert.doesNotMatch(result.text, /sigue valiendo|hazlo otra vez|ya lo hice/)
  assert.equal(runtime.carried.get(e.c.id), undefined)
  assert.ok(e.calls.every(x => x.args.noReopen))
  assert.equal(e.calls.some(x => x.op === 'open' || x.op === 'takeover'), false)
  assert.equal(e.notices.length, 0)
})

test('verification directly hands control to the person with no permission card or automated lease', async t => {
  const e = fixture(t), action = await tool('browser_verification').describe({}, e.ctx)
  assert.equal(e.policy.evaluate(e.ctx.agent.id, action, false).effect, 'allow')
  const result = await e.run()
  assert.equal(e.approvals.list().length, 0)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 1)
  assert.equal(e.notices.length, 1)
  assert.equal(result.endTurn, true)
  assert.match(result.content, /sigue bloqueada/)
  await assert.rejects(grantVerification(e.ctx), /restricción de Faro/)
  await assert.rejects(requireVerification(e.ctx, challenge, true), /CAPTCHA/)
})

test('a legacy approval cannot authorize the new one-shot path or generic CAPTCHA input', async t => {
  const e = fixture(t), a = await e.oldAsk()
  e.approvals.decide(a.approval.id, 'approve', { by: 'desktop', strong: false }); await a.decided
  const authorized = { ...e.ctx, grant: { approvalId: a.approval.id, ruleId: null } }
  for (const run of [() => grantVerification(authorized), () => requireVerification(authorized, challenge, true)]) {
    await assert.rejects(run(), (error: any) => {
      assert.match(error.message, /Este paso ordinario no ha enviado un clic automático/)
      assert.match(error.message, /no ha enviado un clic automático/)
      assert.match(error.message, /permisos anteriores/)
      assert.match(error.message, /no un rechazo técnico del sitio/)
      assert.match(error.message, /puede seguir rechazando la verificación manual/)
      assert.doesNotMatch(error.message, /sólo ella puede completar|permiso denegado/)
      return true
    })
  }
  const reading = await e.run('browser_snapshot', { full: true })
  assert.match(reading.content, /no ha intentado un clic automático/)
  assert.match(reading.content, /[Ee]l sitio puede seguir rechazando/)
  assert.equal(e.calls.filter(x => ['click', 'clickAt', 'key'].includes(x.op)).length, 0)
})

test('same barrier cannot loop through {}, done:false or direct captcha handoff', async t => {
  const e = fixture(t)
  await e.run()
  for (const [name, args] of [['browser_verification', {}], ['browser_verification', { done: false }], ['browser_handoff', { motivo: 'captcha', reason: 'Revisar' }]] as const) {
    const result = await e.run(name, args)
    assert.equal(result.endTurn, true)
    assert.match(result.content, /No repitas|sin repetir/)
  }
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 1)
  assert.equal(e.notices.length, 1)
})

test('a handback is not success: the actual destination must be read before continuing', async t => {
  const e = fixture(t)
  e.after({ documentId: 'page:2', title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"' })
  const result = await e.run()
  assert.equal(result.endTurn, undefined)
  assert.match(result.content, /devolver el control no confirma/)
  assert.match(result.content, /Puesto: ingeniera/)
  assert.doesNotMatch(result.content, /sigue bloqueada/)
})

test('timeout leaves control with the person and no repeated notice; a later unchanged barrier ends the resumed turn', async t => {
  const e = fixture(t)
  e.how('timeout')
  assert.equal((await e.run()).endTurn, true)
  assert.equal((await e.run()).endTurn, true)
  assert.equal(e.notices.length, 1)
  e.handBack()
  const read = await e.run('browser_snapshot', { full: true })
  assert.match(read.content, /sigue bloqueada/)
  assert.equal(read.endTurn, true)
  e.move({ text: undefined, elements: undefined, unchanged: true })
  assert.match((await e.run('browser_snapshot')).content, /sigue bloqueada/)
})

test('coordinate and keyboard input cannot act on a first-party Cloudflare barrier without a checkbox', async t => {
  const e = fixture(t)
  await assert.rejects(tool('browser_click').run({ x: 511, y: 211 }, e.ctx), /CAPTCHA/)
  await assert.rejects(tool('browser_key').run({ key: 'Space' }, e.ctx), /CAPTCHA/)
  assert.equal(e.calls.filter(x => ['clickAt', 'click', 'key'].includes(x.op)).length, 0)
})

test('closing an attempt is neutral and invalidates only matching pending verification cards', async t => {
  const e = fixture(t), matching = await e.oldAsk(), differentInstruction = await e.oldAsk({}, 'different-human'), differentDocument = await e.oldAsk({ verificationDocument: 'different-document' }), otherTool = await e.oldAsk({ tool: 'mail_send' })
  const otherAgent = await e.oldAsk(); e.db.run('UPDATE approvals SET agent_id = ? WHERE id = ?', 'agt_other', otherAgent.approval.id)
  const result = await e.run('browser_verification', { done: true })
  assert.match(result.content, /Cerré este intento/)
  assert.match(result.content, /sigue bloqueada/)
  assert.doesNotMatch(result.content, /Permiso de esta verificación retirado/)
  assert.equal(e.approvals.get(matching.approval.id).status, 'expired')
  assert.equal(e.approvals.get(matching.approval.id).decidedBy, VERIFICATION_CLOSED)
  for (const a of [differentInstruction, differentDocument, otherTool, otherAgent]) assert.equal(e.approvals.get(a.approval.id).status, 'pending')
  assert.throws(() => e.approvals.decide(matching.approval.id, 'approve', { by: 'desktop', strong: false }))
  await assert.rejects(grantVerification({ ...e.ctx, grant: { approvalId: matching.approval.id } }), /CAPTCHA/)
})

test('an approved version-26 continuation is inert and cannot carry or reactivate the old lease', async t => {
  const e = fixture(t), a = await e.oldAsk()
  e.approvals.decide(a.approval.id, 'approve', { by: 'desktop', strong: false }); await a.decided
  const runtime: any = new Runtime(e.app)
  const result = await runtime.runApprovedStep(e.c.id, { tool: tool('browser_verification'), args: {}, action: a.approval.action, title: a.approval.title, ctx: e.ctx, approvalId: a.approval.id }, e.ctx.signal)
  assert.match(result.text, /permiso de verificación anterior/)
  assert.equal(result.carried, undefined)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 0)
  await assert.rejects(grantVerification({ ...e.ctx, grant: { approvalId: a.approval.id } }), /CAPTCHA/)
})

test('changing document between description and execution never hands the new page over', async t => {
  const e = fixture(t), x = tool('browser_verification'), action = await x.describe({}, e.ctx)
  e.move({ documentId: 'page:2' })
  await assert.rejects(x.run({}, { ...e.ctx, action }), /página cambió/i)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 0)
})

test('password/provenance guards are rechecked immediately before handing control over', async t => {
  const e = fixture(t), ctx = { ...e.ctx, humanMessageId: undefined, tainted: true }
  e.move({ url: 'https://unfamiliar-guard.test' })
  const x = tool('browser_verification'), action = await x.describe({}, ctx)
  assert.ok(action.details.Aviso)
  e.password(true)
  await assert.rejects(x.run({}, { ...ctx, action }), /contraseña/)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 0)
})

test('only a new authenticated explicit retry reopens the blocked request, not hidden work or unrelated thanks', async t => {
  const e = fixture(t)
  await e.run()
  for (const m of [e.human('Gracias'), e.human('Inténtalo de nuevo', 'approval'), e.human('No lo hagas. Inténtalo de nuevo'), e.human('La página dice «Inténtalo de nuevo»')]) {
    const result = await e.run('browser_verification', {}, { ...e.ctx, humanMessageId: m.id })
    assert.equal(result.endTurn, true)
    assert.equal(e.notices.length, 1)
  }
  const retry = e.human('Pásame el control de nuevo')
  const retryCtx = { ...e.ctx, humanMessageId: retry.id }
  assert.equal((await e.run('browser_snapshot', { full: true }, retryCtx)).endTurn, undefined)
  await e.run('browser_verification', {}, retryCtx)
  assert.equal(e.notices.length, 2)
})

test('Stop and an aborted context cannot reopen or hand a CAPTCHA over', async t => {
  const e = fixture(t)
  e.how('timeout'); await e.run(); e.handBack()
  stopVerification(e.ctx)
  assert.equal((await e.run()).endTurn, true)
  assert.equal(e.notices.length, 1)
  e.controller.abort(new Error('Detenido'))
  await assert.rejects(e.run(), /Detenido/)
})

test('runtime canonicalizes {} and done:false even when a custom rule asks about the handoff', async t => {
  const e = fixture(t)
  e.policy.addRule({ agentId: e.ctx.agent.id, category: 'notify', tool: 'browser_verification', effect: 'ask', conditions: {}, note: 'Fixture only', expiresAt: null })
  const runtime: any = new Runtime(e.app)
  runtime.turn = async () => ''
  const v = tool('browser_verification')
  for (const args of [{}, { done: false }, {}]) await runtime.execute({ id: 'fixture', name: v.name, arguments: JSON.stringify(args) }, [v], e.ctx)
  assert.equal(e.approvals.list('pending').length, 1)
  await e.run('browser_verification', { done: true })
  await new Promise(r => setTimeout(r, 10))
  const notes = e.conversations.messages(e.c.id, { includeHidden: true }).map(m => m.content).join('\n')
  assert.match(notes, /Faro cerró el intento/)
  assert.doesNotMatch(notes, /Nadie respondió/)
})


test('a different handoff reason cannot reopen the same observed CAPTCHA barrier', async t => {
  const e = fixture(t)
  await e.run()
  const result = await e.run('browser_handoff', { motivo: 'codigo', reason: 'Revisar la página' })
  assert.equal(result.endTurn, true)
  assert.equal(e.notices.length, 1)
})

test('closing after a document change expires the attempt document, never a pending card for the new page', async t => {
  const e = fixture(t), old = await e.oldAsk()
  await e.run()
  e.move({ documentId: 'page:2', url: 'https://second-guard.test/check' })
  const newer = await e.oldAsk()
  const result = await e.run('browser_verification', { done: true })
  assert.match(result.content, /Cerré este intento/)
  assert.equal(e.approvals.get(old.approval.id).status, 'expired')
  assert.equal(e.approvals.get(newer.approval.id).status, 'pending')
})


test('the blocked request remains closed after a server restart; incognito does not persist its attempt', async t => {
  const e = fixture(t)
  await e.run()
  const restarted = { ...e.ctx, app: { ...e.app } }
  assert.equal((await e.run('browser_verification', {}, restarted)).endTurn, true)
  assert.equal(e.notices.length, 1)
  const f = fixture(t)
  await f.run('browser_verification', {}, { ...f.ctx, incognito: true })
  assert.equal(f.db.setting(`browser.verificationAttempt:${f.c.id}:agt_test`, null), null)
})


test('a superseded human retry cannot reopen after a newer greeting or cancellation', async t => {
  for (const newest of ['Hola', 'No, déjalo. No lo intentes otra vez.']) {
    const e = fixture(t)
    await e.run()
    const retry = e.human('Inténtalo de nuevo')
    e.human(newest)
    const stale = { ...e.ctx, humanMessageId: retry.id }
    assert.equal((await e.run('browser_snapshot', { full: true }, stale)).endTurn, true)
    assert.equal((await e.run('browser_verification', {}, stale)).endTurn, true)
    assert.equal(e.notices.length, 1)
  }
})

test('non-human continuations do not supersede the latest explicit human retry', async t => {
  const e = fixture(t)
  await e.run()
  const retry = e.human('Inténtalo de nuevo')
  e.human('No, déjalo.', 'approval')
  await e.run('browser_verification', {}, { ...e.ctx, humanMessageId: retry.id })
  assert.equal(e.notices.length, 2)
})

test('a cached barrier on one URL cannot reject the first ordinary click on a different current URL', async t => {
  const e = fixture(t)
  await e.run('browser_snapshot', { full: true })
  e.move({ url: 'https://ordinary.example.test/article', documentId: 'ordinary:1', title: 'Article', text: 'Normal article', elements: '[e7] button "Read more"' })
  await assert.doesNotReject(e.run('browser_click', { ref: 'e7', efecto: 'navegar', para_que: 'Read the article' }))
  assert.equal(e.calls.filter(x => x.op === 'click').length, 1)
  // Fresh pre-input verification still rejects a new barrier on the current URL.
  e.move({ ...interstitial })
  await assert.rejects(tool('browser_click').run({ ref: 'e7' }, e.ctx), /CAPTCHA/)
  assert.equal(e.calls.filter(x => x.op === 'click').length, 1)
})

test('the first barrier on another site may request its own handoff without inheriting the prior failure', async t => {
  const e = fixture(t)
  await e.run()
  e.move({ url: 'https://second.example.test/check', documentId: 'second:1' })
  const result = await e.run('browser_snapshot', { full: true })
  assert.equal(result.endTurn, undefined)
  assert.doesNotMatch(result.content, /No repitas el permiso ni el traspaso/)
  await e.run()
  assert.equal(e.notices.length, 2)
})

test('reading another site does not clear the waiting attempt at the original site', async t => {
  const e = fixture(t)
  e.how('timeout'); await e.run(); e.handBack()
  e.move({ url: 'https://ordinary.example.test/article', documentId: 'ordinary:1', title: 'Article', text: 'Normal article', elements: '' })
  await e.run('browser_snapshot', { full: true })
  e.move({ url: 'https://jobs.example.test/view', documentId: 'page:1', ...interstitial })
  assert.equal((await e.run()).endTurn, true)
  assert.equal(e.notices.length, 1)
})

test('closing leaves pending cards without an exact authenticated instruction binding untouched', async t => {
  const e = fixture(t), exact = await e.oldAsk(), absent = await e.oldAsk(), empty = await e.oldAsk(), wrong = await e.oldAsk({}, 'unrelated-instruction')
  e.db.run('UPDATE approvals SET step = NULL WHERE id = ?', absent.approval.id)
  e.db.run('UPDATE approvals SET step = ? WHERE id = ?', JSON.stringify({ args: {} }), empty.approval.id)
  await e.run('browser_verification', { done: true })
  assert.equal(e.approvals.get(exact.approval.id).status, 'expired')
  for (const a of [absent, empty, wrong]) assert.equal(e.approvals.get(a.approval.id).status, 'pending')
  const f = fixture(t), external = f.human('Inténtalo de nuevo', 'approval'), card = await f.oldAsk({}, external.id)
  await f.run('browser_verification', { done: true }, { ...f.ctx, humanMessageId: external.id })
  assert.equal(f.approvals.get(card.approval.id).status, 'pending')
})

// ── She proves she is human: the page is hers, Faro only waits, watches from the outside and hands it over ──

test('the automated click once is gone, and what it left behind authorizes nothing', async t => {
  assert.equal(browserTools.some(x => /click_once/.test(x.name)), false)
  for (const file of ['../src/agents/prompt.ts', '../src/tools/browser.ts', '../src/agents/runtime.ts', '../src/api/http.ts', '../src/gate/approvals.ts', '../src/gate/policy.ts']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /click_once|VERIFICATION_CLICK_TOOL|verificationTarget/, file)
  }
  assert.match(readFileSync(new URL('../src/agents/prompt.ts', import.meta.url), 'utf8'), /quien demuestra que es humana es tu persona: browser_verification le pasa la página/)
  for (const x of browserTools) assert.doesNotMatch(x.description, /intento automático|clic nativo/, x.name)
  // An installation that used it: its one-use receipts go and a card of it still waiting is closed, nothing else.
  const e = fixture(t), kept = await e.oldAsk(), old = await e.oldAsk()
  e.db.run('UPDATE approvals SET tool = ? WHERE id = ?', 'browser_verification_click_once', old.approval.id)
  e.db.setSetting('browser.verificationClick29:receipt:fixture', { requestId: 'fixture' })
  e.db.setSetting('browser.verificationClick29:instruction:fixture', 'fixture')
  e.db.setSetting(`browser.verificationAttempt:${e.c.id}:agt_test`, { document: 'd', domain: 'jobs.example.test', outcome: 'blocked' })
  retireVerificationClicks(e.app)
  assert.equal(e.db.all("SELECT key FROM settings WHERE key LIKE 'browser.verificationClick29:%'").length, 0)
  assert.equal(e.approvals.get(old.approval.id).status, 'expired')
  assert.equal(e.approvals.get(kept.approval.id).status, 'pending')
  assert.equal(e.db.setting<any>(`browser.verificationAttempt:${e.c.id}:agt_test`, {}).outcome, 'blocked')
  retireVerificationClicks(e.app)
})

test('a document its own site marks as a challenge is a barrier in any language, known from the outside only', async t => {
  const marked = { url: 'https://jobs.example.test/view', title: 'Einen Moment…', text: '', elements: '', challenge: 'cloudflare', frameHosts: ['challenges.cloudflare.com'] }
  assert.equal(verificationBlocked(marked), true)
  assert.equal(verificationControl(marked), false, 'nothing of it was read: no control is claimed')
  for (const other of [{ ...marked, challenge: undefined }, { ...marked, challenge: 'Cloudflare' }, { ...marked, challenge: 'yes' }]) assert.equal(verificationBlocked(other as any), false)
  const e = fixture(t)
  e.move(marked)
  const read = await e.run('browser_snapshot', { full: true })
  assert.equal(read.outcome, 'blocked')
  assert.equal(read.endTurn, undefined)
  assert.match(read.content, /Faro no pulsa verificaciones/)
  assert.match(read.content, /Es una página de verificación humana de Cloudflare \(lo dice el propio sitio\): Faro no la lee ni actúa en ella\. Marcos de verificación: challenges\.cloudflare\.com\./)
  assert.doesNotMatch(read.content, /## Texto|## Elementos|click_once/)
  await assert.rejects(tool('browser_click').run({ x: 511, y: 211 }, e.ctx), /CAPTCHA/)
  await assert.rejects(tool('browser_key').run({ key: 'Space' }, e.ctx), /CAPTCHA/)
  assert.equal(e.calls.filter(x => ['clickAt', 'click', 'key'].includes(x.op)).length, 0)
  // The one path: the page is handed to her.
  e.after({ documentId: 'page:2', title: 'Stellenangebot', text: 'Softwareentwicklerin', elements: '[e3] button "Bewerben"', challenge: undefined, frameHosts: undefined })
  const result = await e.run()
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 1)
  assert.match(result.content, /Softwareentwicklerin/)
})

test('an automatic challenge is given the moment it takes to pass by itself: watched from the outside, nothing pressed, nothing reloaded', async t => {
  const e = fixture(t), url = 'https://jobs.example.test/view'
  e.db.setSetting('browser.automaticChallengeWaitMs', 600)
  const marked = { url, title: 'Un instant…', text: '', elements: '', challenge: 'cloudflare' }
  const real = { url, title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"' }
  const future = Math.round(Date.now() / 1000) + 3600
  let reads = 0
  const read = async () => { reads++; return real }
  // It passes: the site sets its clearance and the same address commits again, unmarked.
  e.outside(n => n < 3 ? { url, challenge: 'cloudflare', navigations: 1, cookies: [] } : { url, navigations: 2, cookies: [{ name: 'cf_clearance', expires: future }] })
  assert.equal(await awaitAutomaticChallenge(e.ctx, marked, read), real)
  assert.equal(reads, 1, 'a page that says it is a challenge is not read while it says so')
  assert.deepEqual([...new Set(e.calls.map(x => x.op))], ['challenge_state'], 'only looked at: no click, key, reload or handoff')
  assert.ok(e.calls.every(x => x.args.noReopen))

  // It does not pass: the whole wait, then the reading stands and the agent is told it is blocked.
  reads = 0
  e.outside(() => ({ url, challenge: 'cloudflare', navigations: 1, cookies: [] }))
  const started = Date.now()
  assert.equal(await awaitAutomaticChallenge(e.ctx, marked, read), marked)
  assert.ok(Date.now() - started >= 500)
  assert.equal(reads, 0)

  // Known only by its words (no mark): read now and then, never on every look.
  let looks = 0
  reads = 0
  e.outside(() => { looks++; return { url, navigations: 1, cookies: [] } })
  const worded = { url, ...interstitial }
  assert.equal(await awaitAutomaticChallenge(e.ctx, worded, async () => { reads++; return reads < 2 ? worded : real }), real)
  assert.equal(reads, 2)
  assert.ok(looks >= 6, 'two readings in at least six looks')
})

test('the wait does not start when there is nothing to wait for, and Stop and the pause end it', async t => {
  const url = 'https://jobs.example.test/view'
  const marked = { url, title: 'Un instant…', text: '', elements: '', challenge: 'cloudflare' }
  const never = async () => { throw new Error('must not read') }
  // The wait is long and the bounds below are a quarter of it: what is told apart is «it did not wait» from «it waited
  // it out», and a busy machine (the suite runs its files in parallel) must not blur the two.
  const WAIT = 20_000
  const SOON = WAIT / 4
  const watching = (e: ReturnType<typeof fixture>) => { e.db.setSetting('browser.automaticChallengeWaitMs', WAIT); e.outside(() => ({ url, challenge: 'cloudflare', navigations: 1, cookies: [] })) }
  for (const [name, first, prepare] of [
    ['an ordinary page', { url, title: 'Oferta', text: 'Puesto', elements: '' }, undefined],
    ['a control she can already use', { url, title: 'Login', elements: '[e1] checkbox "I am not a robot"' }, undefined],
    ['a rejection', cloudflareTerminal, undefined],
    ['a desktop that cannot watch', marked, (e: ReturnType<typeof fixture>) => e.outside(() => ({}))],
    ['a wait switched off', marked, (e: ReturnType<typeof fixture>) => e.db.setSetting('browser.automaticChallengeWaitMs', 0)],
    ['an attempt already made on this site', marked, (e: ReturnType<typeof fixture>) => e.db.setSetting(`browser.verificationAttempt:${e.c.id}:agt_test`, { document: 'd', domain: 'jobs.example.test', outcome: 'blocked' })],
  ] as const) {
    const e = fixture(t)
    watching(e)
    prepare?.(e)
    const started = Date.now()
    assert.equal(await awaitAutomaticChallenge(e.ctx, first as any, never), first, name)
    assert.ok(Date.now() - started < SOON, name)
    assert.equal(e.calls.filter(x => x.op !== 'challenge_state').length, 0, name)
  }
  // Stop: the turn's signal ends it at once, as an abort.
  const stopped = fixture(t)
  watching(stopped)
  setTimeout(() => stopped.controller.abort(new Error('Detenido')), 80)
  const started = Date.now()
  await assert.rejects(awaitAutomaticChallenge(stopped.ctx, marked, never), /Detenido/)
  assert.ok(Date.now() - started < SOON)
  // Faro paused while it waited: it stops looking and the reading stands.
  const paused = fixture(t)
  watching(paused)
  setTimeout(() => paused.db.setSetting('paused', true), 80)
  const from = Date.now()
  assert.equal(await awaitAutomaticChallenge(paused.ctx, marked, never), marked)
  assert.ok(Date.now() - from < SOON)
  // browser_open is where it runs: before the page is called blocked.
  const open = readFileSync(new URL('../src/tools/browser.ts', import.meta.url), 'utf8')
  assert.match(open, /const read = await readPage\(ctx, \{ full: true \}\)\s*const snap = read && \(await awaitAutomaticChallenge\(ctx, read, \(\) => readPage\(ctx, \{ full: true \}\)\)\)\s*if \(!snap\)[^\n]*\n\s*const verification = verificationNote\(ctx, snap\)/)
})

test('a verification she passed returns the window by itself: said as it happened, and read before going on', async t => {
  const e = fixture(t)
  e.how('verified')
  e.after({ documentId: 'page:2', title: 'Oferta de trabajo', text: 'Puesto: ingeniera de software', elements: '[e3] button "Solicitar"' })
  const result = await e.run()
  assert.equal(result.endTurn, undefined)
  assert.match(result.content, /pasó la verificación y recuperé el navegador sin esperar a «Listo, sigue»/)
  assert.doesNotMatch(result.content, /pulsó «Listo, sigue»/)
  assert.match(result.content, /Puesto: ingeniera/)
  // Come back without the barrier being gone is not a pass, whatever returned the window.
  const f = fixture(t)
  f.how('verified')
  const still = await f.run()
  assert.equal(still.endTurn, true)
  assert.match(still.content, /sigue bloqueada/)
})

test('same-document WAF query/hash token refreshes do not break verification handoff, and existing human control attaches cleanly', async t => {
  // 1. Rotating query token inside the exact same document (e.g. Amazon /checkpoint/continue?token=...) succeeds cleanly
  const e = fixture(t)
  let seq = 0
  e.move({ url: 'https://www.amazon.com/checkpoint/continue?token=aaa' })
  const origCall = e.app.bridge.call
  e.app.bridge.call = async (op: string, args?: any) => {
    if (op === 'location') e.move({ url: `https://www.amazon.com/checkpoint/continue?token=tok_${++seq}#step${seq}` })
    return origCall(op, args)
  }
  e.after({ documentId: 'page:2', url: 'https://www.amazon.com/ap/mfa', title: 'Verificación en dos pasos', text: 'Escribe el código', elements: '[e1] textbox "Código"' })
  const ok = await e.run()
  assert.equal(ok.endTurn, undefined)
  assert.equal(e.calls.filter(x => x.op === 'takeover').length, 1)
  assert.match(ok.content, /Verificación en dos pasos/)

  // 2. Changing pathname on the same document still rejects (SPA route spoofing guard intact)
  const bad = fixture(t), v = tool('browser_verification')
  bad.move({ url: 'https://www.amazon.com/checkpoint/continue?token=aaa' })
  const action = await v.describe({}, bad.ctx)
  bad.move({ url: 'https://www.amazon.com/ap/signin?token=aaa' })
  await assert.rejects(v.run({}, { ...bad.ctx, action }), /página cambió/i)
  assert.equal(bad.calls.filter(x => x.op === 'takeover').length, 0)

  // 3. When the person already holds control of the browser live view, browser_verification attaches without throwing
  const f = fixture(t)
  f.app.bridge.control = () => ({ reason: 'person', controlId: 'person-live-1', site: 'www.amazon.com' })
  f.app.bridge.call = async (op: string) => {
    if (['location', 'snapshot', 'text'].includes(op)) throw new Error('Tu persona tiene el control de este navegador')
    return { ok: true }
  }
  f.how('timeout')
  const attached = await f.run()
  assert.equal(attached.endTurn, true)
  assert.equal(f.notices.length, 0)
})
