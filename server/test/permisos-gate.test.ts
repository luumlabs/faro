import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Db } from '../src/db.ts'
import { Policy, type Action } from '../src/gate/policy.ts'
import { Approvals, STRONG_RULE_CATEGORIES, ruleDeleteMessage, ruleMessage, verifyDeviceSignature } from '../src/gate/approvals.ts'
import { mcpTier, toolsFor } from '../src/tools/registry.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Runtime } from '../src/agents/runtime.ts'

/*
 * The permission system as the owner specified it (docs: Automático asks only about money and Faro's secrets;
 * Pregúntame asks before sending, deleting, buying, using accounts; her rules win over the mode and «Nunca» always
 * wins), and approvals in conversations that never block the agent but run exactly what she approved, in order.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-permgate-'))
  const db = new Db(dir)
  return { db, dir, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const allow = (p: Policy, r: Partial<Parameters<Policy['addRule']>[0]> = {}) => p.addRule({ agentId: null, category: '*', tool: '*', conditions: {}, effect: 'allow', note: '', ...r })

const mail: Action = { tool: 'mail_send', category: 'messages', tier: 2, title: 'Enviar correo', details: {}, app: 'Mail', recipient: 'ana@example.com' }
const send: Action = { tool: 'browser_click', category: 'browser_submit', tier: 2, title: 'Enviar', details: {}, domain: 'mail.proton.me' }
const keychain: Action = { tool: 'shell_run', category: 'shell', tier: 3, title: 'security find-generic-password', details: {} }
const pay = (amountCents?: number, domain = 'amazon.com'): Action => ({ tool: 'payment_authorize', category: 'payments', tier: 3, title: 'Pagar', details: {}, domain, merchant: domain, amountCents, currency: amountCents === undefined ? undefined : 'USD' })

// ── A1 · «Nunca» always wins ──

test('A1: a matching «Nunca» wins over any allow or ask, whatever the specificity', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  for (const mode of ['ask', 'auto']) {
    db.setSetting('autonomy', mode)
    db.run('DELETE FROM rules')
    // An agent + tool + three conditions allow (8+4+2+3) against a bare category «Nunca».
    p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: {}, effect: 'deny', note: '' })
    allow(p, { agentId: 'a', category: 'payments', tool: 'payment_authorize', conditions: { domain: 'amazon.com', maxAmountCents: 5000, budget: { amountCents: 9000, period: 'month' } } })
    assert.equal(p.evaluate('a', pay(1000), false).effect, 'deny', mode)
    // A site «Nunca» on any kind of action against a category-wide allow.
    db.run('DELETE FROM rules')
    p.addRule({ agentId: null, category: '*', tool: '*', conditions: { domain: 'mail.proton.me' }, effect: 'deny', note: '' })
    allow(p, { category: 'browser_submit' })
    assert.equal(p.evaluate('a', send, false).effect, 'deny', mode)
    assert.equal(p.evaluate('a', { ...send, domain: 'github.com' }, false).effect, 'allow', mode)
    // «Nunca» for one agent beats a store for everyone.
    db.run('DELETE FROM rules')
    p.addRule({ agentId: 'b', category: '*', tool: '*', conditions: {}, effect: 'deny', note: '' })
    allow(p, { category: 'payments', conditions: { domain: 'amazon.com', maxAmountCents: 5000 } })
    assert.equal(p.evaluate('b', pay(1000), true).effect, 'deny', mode)
    assert.equal(p.evaluate('a', pay(1000), true).effect, 'allow', mode)
  }
  cleanup()
})

// ── A2 · Faro's own secrets ──

test('A2: no allow rule covers what touches the Keychain or Faro data, in either mode; «Nunca» still blocks it', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  allow(p)
  allow(p, { category: 'shell' })
  allow(p, { agentId: 'a', category: 'shell', tool: 'shell_run' })
  for (const mode of ['ask', 'auto']) {
    db.setSetting('autonomy', mode)
    for (const tainted of [false, true]) {
      const v = p.evaluate('a', keychain, tainted)
      assert.equal(v.effect, 'ask', `${mode} tainted=${tainted}`)
    }
    assert.equal(p.evaluate('a', { ...keychain, tier: 2, title: 'ls' }, false).effect, 'allow', mode)
  }
  p.addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'deny', note: '' })
  assert.equal(p.evaluate('a', keychain, false).effect, 'deny')
  cleanup()
})

// ── A3 · Money ──

test('A3: money (tier 2+) is covered only by an allow rule with a site and a limit; authorized steps are not asked again', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const finance: Action = { tool: 'finance_transfer', category: 'finance', tier: 2, title: '', details: {} }
  const stripe: Action = { tool: 'mcp__stripe__create_refund', category: 'mcp', tier: 3, title: '', details: {}, money: true }
  const confirm: Action = { tool: 'browser_click', category: 'payments', tier: 1, title: 'Confirmar', details: {}, domain: 'amazon.com', merchant: 'amazon.com', amountCents: 3000, currency: 'USD' }
  for (const mode of ['ask', 'auto']) {
    db.setSetting('autonomy', mode)
    db.run('DELETE FROM rules')
    allow(p)
    allow(p, { category: 'payments' })
    allow(p, { category: 'finance' })
    allow(p, { category: 'mcp' })
    allow(p, { category: 'payments', conditions: { domain: 'amazon.com' } })
    allow(p, { category: 'payments', conditions: { maxAmountCents: 5000 } })
    for (const a of [pay(1000), pay(), finance, stripe]) for (const t of [false, true]) assert.equal(p.evaluate('a', a, t).effect, 'ask', `${mode} ${a.tool} tainted=${t}`)
    allow(p, { category: 'payments', conditions: { domain: 'amazon.com', currency: 'USD', maxAmountCents: 5000 } })
    assert.equal(p.evaluate('a', pay(1000), true).effect, 'allow', mode)
    assert.equal(p.evaluate('a', pay(9000), false).effect, 'ask', mode)
    assert.equal(p.evaluate('a', pay(1000, 'ebay.com'), false).effect, 'ask', mode)
    // The last steps of a payment she authorized (tier 1) run in both modes.
    db.run('DELETE FROM rules')
    assert.equal(p.evaluate('a', confirm, true).effect, 'allow', mode)
    // A broad «Preguntar» on payments asks at the authorization, never a second time for its last steps…
    p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: {}, effect: 'ask', note: '' })
    assert.equal(p.evaluate('a', confirm, false).effect, 'allow', mode)
    assert.equal(p.evaluate('a', pay(1000), false).effect, 'ask', mode)
    // …while «Nunca» blocks them too.
    p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: {}, effect: 'deny', note: '' })
    assert.equal(p.evaluate('a', confirm, false).effect, 'deny', mode)
  }
  assert.deepEqual([...STRONG_RULE_CATEGORIES].sort(), ['*', 'browser', 'browser_submit', 'credentials', 'mac_sensitive', 'mcp', 'messages', 'payments', 'plugins', 'shell'])
  cleanup()
})

// ── A5 · MCP effects ──

test('A5: verified Proton reads and organization keep their tier, and money is never a read', async () => {
  assert.equal(mcpTier({ readOnly: true }, false), 0)
  assert.equal(mcpTier({ readOnly: true }, true), 3)
  assert.equal(mcpTier({ readOnly: false, destructive: false, openWorld: false }, false), 1)
  assert.equal(mcpTier({ readOnly: false, destructive: false, openWorld: true }, false), 2)
  assert.equal(mcpTier({ readOnly: false, destructive: true, openWorld: false }, false), 2)
  assert.equal(mcpTier({ readOnly: false }, false), 2)
  assert.equal(mcpTier({ readOnly: false, destructive: false, openWorld: false }, true), 3)
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes»: sending and deleting ask there (in «Automático» only money does).
  const policy = new Policy(db)
  const tool = (name: string, flags: Record<string, boolean>, serverId = 'mcp_proton') => ({ server: 'Proton', serverId, name, qualified: `mcp__proton__${name}`, description: name, inputSchema: { type: 'object', properties: {} }, validateInput: () => ({ valid: true }), binding: name, verified: serverId === 'mcp_proton', bundledProton: serverId === 'mcp_proton', readOnly: false, destructive: true, openWorld: true, ...flags })
  const app: any = {
    db,
    plugins: { list: () => [] },
    mcp: {
      servers: () => [{ id: 'mcp_proton', catalogId: 'proton' }, { id: 'mcp_stripe', catalogId: 'stripe' }],
      tools: () => [
        tool('proton_mail_move', { destructive: false, openWorld: false }),
        tool('proton_mail_send', { destructive: false, openWorld: true }),
        tool('proton_mail_trash', { destructive: true, openWorld: false }),
        tool('proton_mail_read', { readOnly: true, destructive: false, openWorld: false }),
        tool('create_refund', { destructive: false, openWorld: false }, 'mcp_stripe'),
      ],
    },
  }
  const tools = toolsFor(app, { tools: ['mcp'] } as any)
  const describe = async (name: string) => tools.find((t) => t.name.endsWith(name))!.describe({}, {} as any)
  const move = await describe('proton_mail_move')
  assert.equal(move.tier, 1)
  assert.equal(policy.evaluate('a', move, true).effect, 'allow')
  assert.equal(policy.evaluate('a', await describe('proton_mail_send'), false).effect, 'ask')
  assert.equal(policy.evaluate('a', await describe('proton_mail_trash'), false).effect, 'ask')
  assert.equal((await describe('proton_mail_read')).tier, 0)
  assert.equal((await tools.find(t => t.name.endsWith('proton_mail_read'))!.describe({ mark_read: true }, {} as any)).tier, 1)
  const refund = await describe('create_refund')
  assert.equal(refund.money, true)
  assert.equal(refund.tier, 3)
  cleanup()
})

// ── A4 · «Siempre» / «Hoy» say what they really do, or are not offered ──

test('A4: «Siempre» and «Hoy» are refused for money without amount and site and for the terminal; the scope is honest', async () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes» until the test moves to «Automático» below.
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const policy = new Policy(db)
  const approvals = new Approvals(db, policy)
  const ask = (action: Action) => approvals.ask({ agentId: 'agt_1', conversationId: null, action, tainted: true, timeoutMs: 60_000 }).approval
  const strong = { by: 'desktop', strong: true }
  const endOfDay = () => {
    const d = new Date()
    d.setHours(23, 59, 59, 999)
    return d.toISOString()
  }
  // A pay click with no authorization (no amount), a Mac App Store pay, a payments connector, the terminal.
  const noAmount = ask({ ...pay(), tool: 'browser_click' })
  const macPay = ask({ tool: 'mac_click', category: 'payments', tier: 3, title: 'Comprar', details: {}, app: 'com.apple.AppStore' })
  const refund = ask({ tool: 'mcp__stripe__create_refund', category: 'mcp', tier: 3, title: 'Reembolsar', details: {}, money: true })
  const shell = ask({ tool: 'shell_run', category: 'shell', tier: 2, title: 'ls', details: {} })
  for (const a of [noAmount, macPay, refund, shell]) {
    assert.equal(a.always?.offered, false, a.title)
    assert.ok(a.always?.why)
    assert.throws(() => approvals.decide(a.id, 'always', strong), /no está disponible/)
    assert.throws(() => approvals.decide(a.id, 'always', strong, { expiresAt: endOfDay() }), /no está disponible/)
    assert.equal(approvals.get(a.id).status, 'pending', 'a refused «Siempre» leaves it pending to approve once')
  }
  assert.equal(policy.rules().length, 0)
  // A payment with an amount on a site: offered, bounded, and it works.
  const store = ask(pay(3000))
  assert.equal(store.always?.offered, true)
  assert.match(store.always!.scope!, /Solo Faro podrá pagar.*amazon\.com.*30,00 USD/)
  // Ask mode: an «enviar» click on a site; the card says it covers the whole site and that untrusted content still asks.
  const click = ask(send)
  assert.equal(click.always?.offered, true)
  assert.match(click.always!.scope!, /mail\.proton\.me/)
  assert.match(click.always!.scope!, /no solo esta/)
  assert.match(click.always!.caveat!, /te lo seguiré preguntando/)
  // Without a site or app, the scope says it reaches anything.
  const anywhere = ask({ ...mail, app: undefined })
  assert.match(anywhere.always!.scope!, /cualquier contenido/)
  // Automático: no caveat (untrusted content does not make it ask there).
  db.setSetting('autonomy', 'auto')
  assert.equal(approvals.alwaysScope(approvals.get(click.id)).caveat, undefined)
  // A «Nunca» of hers: «Siempre» would do nothing, so it is not offered.
  policy.addRule({ agentId: null, category: 'browser_submit', tool: '*', conditions: {}, effect: 'deny', note: '' })
  assert.equal(approvals.list('pending').find((a) => a.id === click.id)!.always?.offered, false)
  cleanup()
})

// ── A7 · Duplicates ──

test('A7: the same rule twice is one rule; the one-time cleanup merges exact copies (uses, budget) and nothing else', () => {
  const { db, dir, cleanup } = fresh()
  const p = new Policy(db)
  const first = allow(p, { agentId: 'a', category: 'credentials', tool: 'browser_fill_login', conditions: { domain: 'accounts.google.com' }, note: 'Creada al aprobar: A' })
  const again = allow(p, { agentId: 'a', category: 'credentials', tool: 'browser_fill_login', conditions: { domain: 'https://www.accounts.google.com/' }, note: 'Creada al aprobar: B' })
  assert.equal(again.id, first.id)
  assert.equal(p.rules().length, 1)
  // Copies left by older versions (inserted directly), plus rules that differ in one thing each.
  const row = (id: string, extra: Record<string, unknown> = {}) =>
    db.insert('rules', { id, agent_id: 'a', category: 'payments', tool: '*', conditions: JSON.stringify({ domain: 'shop.com', maxAmountCents: 5000, budget: { amountCents: 9000, period: 'month' } }), effect: 'allow', note: 'Tienda', uses: 0, created_at: new Date().toISOString(), ...extra })
  row('rul_kept', { uses: 7 })
  row('rul_copy1', { uses: 2 })
  row('rul_copy2', { conditions: JSON.stringify({ budget: { period: 'month', amountCents: 9000 }, maxAmountCents: 5000, domain: 'shop.com' }) })
  row('rul_note', { note: 'Otra nota' })
  row('rul_agent', { agent_id: 'b' })
  row('rul_effect', { effect: 'deny' })
  db.insert('ledger', { id: 'pay_1', agent_id: 'a', rule_id: 'rul_copy1', merchant: 'shop.com', amount_cents: 4000, currency: 'USD', status: 'submitted', created_at: new Date().toISOString() })
  db.setSetting('upgrade.rules.dedupe.v1', false)
  const q = new Policy(db)
  const ids = q.rules().map((r) => r.id).sort()
  assert.deepEqual(ids, [first.id, 'rul_agent', 'rul_effect', 'rul_kept', 'rul_note'].sort())
  assert.equal(q.rules().find((r) => r.id === 'rul_kept')!.uses, 9)
  assert.equal(q.spentCents('rul_kept', 'month'), 4000, 'what was paid under a copy counts against the rule that stays')
  // Once: a copy inserted later stays until addRule meets it (the cleanup does not run on every boot).
  row('rul_late')
  new Policy(db)
  assert.ok(new Policy(db).rules().some((r) => r.id === 'rul_late'))
  void dir
  cleanup()
})

// ── A9 · What the agent reads ──

test('A9: the agent’s prompt leaves expired rules out and says the terminal’s secrets still ask in Automático', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  db.setSetting('autonomy', 'auto')
  db.insert('rules', { id: 'rul_old', agent_id: null, category: 'messages', tool: '*', conditions: '{}', effect: 'deny', note: 'vieja', expires_at: new Date(Date.now() - 3_600_000).toISOString(), created_at: new Date().toISOString() })
  allow(p, { category: 'tasks', note: 'rutinas' })
  const text = p.forAgent('a', () => 'Faro')
  assert.doesNotMatch(text, /vieja/)
  assert.match(text, /rutinas/)
  assert.match(text, /Llavero/)
  cleanup()
})

// ── A8 · Removing «Preguntar» / «Nunca» needs Touch ID; moving a row is one atomic step ──

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

test('A8 + B6: deleting ask/deny rules needs Touch ID; moving a pill creates before deleting; deleting a conversation withdraws its asks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-rules-http-'))
  const app = new App({ dataDir: dir })
  const admin = 'a'.repeat(32)
  const strongToken = 's'.repeat(32)
  const auth = new Auth(app.db, { admin, strong: strongToken, bridge: 'b'.repeat(32) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, body?: unknown, strong = false) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json', ...(strong ? { 'x-faro-strong': strongToken } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: r.status, body: (await r.json().catch(() => null)) as any }
  }
  try {
    const never = app.policy.addRule({ agentId: null, category: 'messages', tool: '*', conditions: {}, effect: 'deny', note: '' })
    const grant = app.policy.addRule({ agentId: null, category: 'tasks', tool: '*', conditions: {}, effect: 'allow', note: '' })
    // An allow goes freely (it only narrows); a «Nunca» needs the strong proof.
    assert.equal((await call('DELETE', `/api/rules/${grant.id}`)).status, 200)
    assert.equal((await call('DELETE', `/api/rules/${never.id}`)).status, 403)
    assert.equal((await call('POST', '/api/rules/delete', { ids: [never.id] })).status, 403)
    assert.ok(app.policy.rule(never.id))
    // Moving the pill «Nunca» → «Te pregunta»: without Touch ID nothing changes; with it, created then removed.
    const move = { agentId: null, category: 'messages', tool: '*', effect: 'ask', conditions: {}, replaces: never.id }
    assert.equal((await call('POST', '/api/rules', move)).status, 403)
    assert.deepEqual(app.policy.rules().map((r) => r.id), [never.id])
    const moved = await call('POST', '/api/rules', move, true)
    assert.equal(moved.status, 200)
    assert.deepEqual(app.policy.rules().map((r) => r.effect), ['ask'])
    // Removing several at once: one proof for all.
    const a = app.policy.addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'deny', note: '' })
    assert.equal((await call('POST', '/api/rules/delete', { ids: [a.id, moved.body.id] }, true)).body.deleted, 2)
    assert.equal(app.policy.rules().length, 0)
    // A conversation deleted with an ask pending: the ask is withdrawn, a yes later finds nothing to run.
    const agent = app.agents.list()[0] ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
    const c = app.conversations.create(agent.id)
    const { approval } = app.approvals.ask({ agentId: agent.id, conversationId: c.id, action: mail, tainted: false })
    assert.equal((await call('DELETE', `/api/conversations/${c.id}`)).status, 200)
    assert.equal(app.approvals.get(approval.id).status, 'expired')
    assert.equal(app.approvals.get(approval.id).decidedBy, 'deleted')
    assert.equal((await call('POST', `/api/approvals/${approval.id}/decide`, { decision: 'approve' })).status, 409)
  } finally {
    server.close()
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A8: what a phone signs to remove rules or to move a row covers the ids and the rule replaced', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const msg = ruleDeleteMessage('n1', ['rul_b', 'rul_a'])
  assert.equal(msg, ruleDeleteMessage('n1', ['rul_a', 'rul_b']))
  const sig = sign('sha256', Buffer.from(msg), privateKey).toString('base64')
  assert.ok(verifyDeviceSignature(spki, msg, sig))
  assert.ok(!verifyDeviceSignature(spki, ruleDeleteMessage('n1', ['rul_a']), sig))
  // Moving a row: the replaced rule is part of what is signed; a plain rule signs exactly as before.
  const body = { category: 'messages', effect: 'ask' }
  assert.equal(ruleMessage('n', body), 'faro-rule:v2:n:{"agentId":null,"category":"messages","tool":"*","effect":"ask","conditions":{},"expiresAt":null}')
  assert.notEqual(ruleMessage('n', { ...body, replaces: 'rul_x' }), ruleMessage('n', { ...body, replaces: 'rul_y' }))
})

// ── B · Approvals that do not block the conversation ──

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function conversationEnv(opts: { autonomy?: 'ask' | 'auto' } = {}) {
  const { db, dir, cleanup } = fresh()
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  db.setSetting('autonomy', opts.autonomy ?? 'ask')
  const policy = new Policy(db)
  const approvals = new Approvals(db, policy)
  const conversations = new ConversationService(db, dir)
  const conversation = conversations.create('agt_1')
  const page = { url: 'https://account.proton.me/u/0/mail/folders-labels', els: { e5: { label: 'Save', tag: 'button' } } as Record<string, any> }
  const clicked: string[] = []
  const blocked: string[] = []
  const bridge = {
    async call(op: string, a: any) {
      if (op === 'describe') return { url: page.url, ref: a.ref, role: 'button', submit: false, sensitive: false, ...(page.els[a.ref] ?? { label: '', tag: 'div' }) }
      if (op === 'location') return { url: page.url }
      if (op === 'click') clicked.push(`${page.els[a.ref]?.label} @ ${new URL(page.url).hostname}`)
      return { url: page.url, title: 'x' }
    },
  }
  const app: any = {
    db,
    policy,
    approvals,
    conversations,
    bridge,
    vault: { activeAuthorization: () => undefined },
    activity: { add: (_a: string, kind: string, title: string) => kind === 'blocked' && blocked.push(title) },
    agents: { list: () => [{ id: 'agt_1', name: 'Faro' }] },
    agentTasks: { markEffect() {}, message() {} },
    reflection: { schedule() {} },
  }
  const runtime = new Runtime(app)
  const turns: { text: string; opts: any }[] = []
  let gate: Promise<void> | null = null
  ;(runtime as any).turn = async (_c: string, input: any, o: any) => {
    turns.push({ text: input.text, opts: o })
    if (gate) await gate
    return ''
  }
  const ctx = (extra: Record<string, unknown> = {}): any => ({ app, agent: { id: 'agt_1', name: 'Faro' }, conversationId: conversation.id, runId: 'run_t', tainted: false, signal: new AbortController().signal, background: false, depth: 0, ...extra })
  const exec = (tool: any, args: any, c = ctx()) => (runtime as any).execute({ id: `call_${Math.random()}`, name: tool.name, arguments: JSON.stringify(args) }, [tool], c)
  const pending = () => approvals.list('pending')
  const yes = (id: string) => approvals.decide(id, 'approve', { by: 'desktop', strong: false })
  return { db, dir, policy, approvals, conversations, conversation, runtime, page, clicked, blocked, turns, ctx, exec, pending, yes, setGate: (g: Promise<void> | null) => (gate = g), cleanup }
}

const fakeTool = (name: string, runs: string[], extra: { group?: string; category?: string; tier?: number; result?: (a: any) => any; describe?: (a: any) => any } = {}) => ({
  name,
  group: extra.group ?? 'mail',
  description: '',
  parameters: {},
  describe: extra.describe ?? ((a: any) => ({ tool: name, category: extra.category ?? 'messages', tier: extra.tier ?? 2, title: `${name} ${a.x ?? ''}`.trim(), details: {} })),
  run: async (a: any) => (runs.push(`${name}:${a.x ?? ''}`), extra.result ? extra.result(a) : { content: `ok ${a.x ?? ''}` }),
})

const visible = (e: ReturnType<typeof conversationEnv>) => e.conversations.messages(e.conversation.id).map((m) => m.content)
const hidden = (e: ReturnType<typeof conversationEnv>) => e.conversations.messages(e.conversation.id, { includeHidden: true }).filter((m) => m.hidden).map((m) => m.content)

test('B1: an approved browser click runs only if the page still shows the same element on the same site', async () => {
  const { browserTools } = await import('../src/tools/browser.ts')
  const click = browserTools.find((t) => t.name === 'browser_click')!
  const e = conversationEnv()
  // The page changed while the agent kept working: e5 is now another button.
  await e.exec(click, { ref: 'e5', efecto: 'enviar', para_que: 'Guardar la carpeta «Casas»' })
  e.page.els = { e5: { label: 'Delete account', tag: 'button' } }
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(e.clicked, [])
  // Not run, and not lost either: her yes covers the same step, redone on that page, for a while (H2).
  assert.match(e.turns[0]!.text, /aún no lo hice: la página cambió desde que lo pediste\. Su sí sigue valiendo 10 minutos para ese mismo paso/)
  assert.match(e.blocked[0]!, /la página cambió/)
  // Another site: refused too. The same element on the same site: it runs.
  e.page.els = { e5: { label: 'Save', tag: 'button' } }
  await e.exec(click, { ref: 'e5', efecto: 'enviar', para_que: 'Guardar la carpeta «Compras»' })
  e.page.url = 'https://www.paypal.com/myaccount/transfer'
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(e.clicked, [])
  e.page.url = 'https://account.proton.me/u/0/mail/folders-labels'
  await e.exec(click, { ref: 'e5', efecto: 'enviar', para_que: 'Guardar la carpeta «Viajes»' })
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(e.clicked, ['Save @ account.proton.me'])
  assert.match(e.turns.at(-1)!.text, /aprobó «Guardar la carpeta «Viajes»» y ya lo hice/)
  e.cleanup()
})

test('B1: a mac_* step is described again before it runs, and refused if the app changed', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const screen = { label: 'Enviar' }
  const mac = fakeTool('mac_click', runs, { group: 'mac', describe: () => ({ tool: 'mac_click', category: 'mac_sensitive', tier: 2, title: 'Pulsar en Mail', details: { App: 'Mail', Paso: `Pulsar «${screen.label}»` }, app: 'com.apple.mail' }) })
  await e.exec(mac, { element: 4 })
  screen.label = 'Eliminar buzón'
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(runs, [])
  assert.match(e.turns[0]!.text, /la app cambió/)
  e.cleanup()
})

test('B2: the same call while its ask is pending is «ya está pedido»: one card, and it runs once', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const t = fakeTool('mail_send', runs)
  await e.exec(t, { x: 'ana' })
  const second = await e.exec(t, { x: 'ana' })
  assert.match(second.content, /Ya está pedido/)
  assert.equal(e.pending().length, 1)
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(runs, ['mail_send:ana'])
  // Approved but not run yet (the conversation is busy): still not a second card.
  let release!: () => void
  e.setGate(new Promise<void>((r) => (release = r)))
  ;(e.runtime as any).enqueue(e.conversation.id, { kind: 'person', input: { text: 'ocupado', source: 'mac' }, opts: { depth: 0 } })
  await e.exec(t, { x: 'beto' })
  e.yes(e.pending()[0]!.id)
  await sleep(5)
  assert.match((await e.exec(t, { x: 'beto' })).content, /ya aprobó/)
  assert.equal(e.pending().length, 0)
  e.setGate(null)
  release()
  await sleep(40)
  assert.deepEqual(runs, ['mail_send:ana', 'mail_send:beto'])
  e.cleanup()
})

test('B3: approved steps run in the order asked, and a message sent after approving waits for them', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const fill = fakeTool('step_fill', runs)
  const submit = fakeTool('step_submit', runs)
  await e.exec(fill, { x: '1' })
  await e.exec(submit, { x: '2' })
  const [newer, older] = e.pending()
  e.yes(newer!.id)
  await sleep(20)
  assert.deepEqual(runs, [], 'the later step waits for the earlier one to be decided')
  e.yes(older!.id)
  await sleep(40)
  assert.deepEqual(runs, ['step_fill:1', 'step_submit:2'])
  // A person's message after a yes does not jump ahead of the approved step.
  let release!: () => void
  e.setGate(new Promise<void>((r) => (release = r)))
  e.runtime.send(e.conversation.id, { text: 'primero', source: 'mac' })
  await sleep(5)
  await e.exec(fill, { x: '3' })
  e.yes(e.pending()[0]!.id)
  await sleep(5)
  e.runtime.send(e.conversation.id, { text: '¿ya lo enviaste?', source: 'mac' })
  e.setGate(null)
  release()
  await sleep(60)
  const order = e.turns.map((t) => t.text.slice(0, 40))
  const approvedAt = order.findIndex((t) => /aprobó «step_fill 3»/.test(t))
  assert.ok(approvedAt >= 0 && approvedAt < order.indexOf('¿ya lo enviaste?'), order.join(' | '))
  e.cleanup()
})

test('B4: a yes while Faro is paused runs nothing and tells the agent; no visible «Sigue con la tarea»', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const t = fakeTool('mail_send', runs)
  await e.exec(t, { x: 'ana' })
  e.db.setSetting('paused', true)
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(runs, [])
  assert.equal(e.turns.length, 0)
  assert.ok(!visible(e).some((m) => /Sigue con la tarea/.test(m)))
  assert.ok(hidden(e).some((m) => /aprobó «mail_send ana», pero no se hizo: Faro estaba en pausa/.test(m)))
  // Asked again after the pause: a new card (the first one is no longer open).
  e.db.setSetting('paused', false)
  assert.match((await e.exec(t, { x: 'ana' })).content, /Le pedí permiso/)
  e.cleanup()
})

test('B5: asks the agent did not wait for outlive a restart (their step is on disk); one that cannot comes back says so, visibly', async () => {
  const e = conversationEnv()
  const t = fakeTool('mail_send', [])
  await e.exec(t, { x: 'ana' })
  await e.exec(t, { x: 'beto' })
  // A blocking ask of a delegated task's run (no step on disk) cannot outlive its run.
  e.approvals.ask({ agentId: 'agt_1', conversationId: e.conversation.id, action: { ...mail, title: 'Encargo: enviar' }, tainted: false, taskId: 'tsk_x' })
  const rebooted = new Approvals(e.db, e.policy)
  assert.equal(rebooted.leftovers.length, 1)
  assert.deepEqual(rebooted.list('pending').map((a) => a.title).sort(), ['mail_send ana', 'mail_send beto'])
  assert.equal(rebooted.list('expired')[0]!.decidedBy, 'restart')
  // An ask in a conversation whose tool cannot be rebuilt (gone): the card is withdrawn and she reads why.
  const app: any = { db: e.db, conversations: e.conversations, approvals: rebooted, agents: { get: () => ({ id: 'agt_1', tools: [] }), main: () => undefined }, plugins: { list: () => [], skills: () => [] }, mcp: { tools: () => [], servers: () => [] } }
  const runtime = new Runtime(app)
  runtime.recover()
  assert.equal(rebooted.list('pending').length, 0)
  const said = visible(e).filter((m) => /se canceló porque Faro se reinició/.test(m))
  assert.equal(said.length, 2, said.join(' | '))
  e.cleanup()
})

test('B6: a queue for a conversation that no longer exists ends cleanly: no stuck «running», no unhandled rejection', async () => {
  const e = conversationEnv()
  const failed: string[] = []
  const rejections: unknown[] = []
  const onRejection = (x: unknown) => rejections.push(x)
  process.on('unhandledRejection', onRejection)
  ;(e.runtime as any).enqueue('cnv_gone', { kind: 'person', input: { text: 'hola', source: 'mac' }, opts: { depth: 0 }, fail: (err: Error) => failed.push(err.message) })
  await sleep(20)
  process.off('unhandledRejection', onRejection)
  assert.deepEqual(e.runtime.running(), [])
  assert.equal(failed.length, 1)
  assert.equal(rejections.length, 0)
  // An ask whose conversation was deleted (from Hoy, a yes after): nothing runs.
  const runs: string[] = []
  await e.exec(fakeTool('mail_send', runs), { x: 'ana' })
  const id = e.pending()[0]!.id
  e.conversations.delete(e.conversation.id)
  e.yes(id)
  await sleep(30)
  assert.deepEqual(runs, [])
  assert.deepEqual(e.runtime.running(), [])
  e.cleanup()
})

test('B7: the turn after a yes keeps the cap and depth, carries the taint of the result, and says when it failed', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const curl = fakeTool('shell_run', runs, { group: 'shell', category: 'shell', result: () => ({ content: 'página de fuera', tainted: true }) })
  await e.exec(curl, { x: 'curl' }, e.ctx({ cap: ['shell'], depth: 1, background: true }))
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.deepEqual(e.turns[0]!.opts.cap, ['shell'])
  assert.equal(e.turns[0]!.opts.depth, 1)
  assert.equal(e.turns[0]!.opts.tainted, true)
  assert.equal(e.conversations.get(e.conversation.id).tainted, true)
  const broken = fakeTool('mail_send', runs, { result: () => ({ content: 'Error: el servidor de correo no responde' }) })
  await e.exec(broken, { x: 'ana' })
  e.yes(e.pending()[0]!.id)
  await sleep(30)
  assert.match(e.turns[1]!.text, /aprobó «mail_send ana», pero falló: el servidor de correo no responde/)
  assert.doesNotMatch(e.turns[1]!.text, /ya lo hice/)
  e.cleanup()
})

test('B8: «Detener» withdraws the conversation’s pending asks and drops approved steps not yet run', async () => {
  const e = conversationEnv()
  const runs: string[] = []
  const t = fakeTool('mail_send', runs)
  // Asked in a turn that is then stopped (its signal aborts).
  const ac = new AbortController()
  await e.exec(t, { x: 'ana' }, e.ctx({ signal: ac.signal }))
  ac.abort(new Error('Detenido por tu persona'))
  await sleep(10)
  const withdrawn = e.approvals.list('expired')[0]!
  assert.equal(withdrawn.decidedBy, 'stop')
  assert.throws(() => e.yes(withdrawn.id), /ya se resolvió/)
  // Asked in an earlier turn, then «Detener» on the conversation.
  await e.exec(t, { x: 'beto' })
  e.runtime.stop(e.conversation.id)
  await sleep(10)
  assert.equal(e.pending().length, 0)
  await sleep(20)
  assert.deepEqual(runs, [])
  assert.equal(e.turns.length, 0, 'a withdrawn ask starts no turn')
  assert.ok(hidden(e).some((m) => /detuvo la tarea: «mail_send beto» no se hizo/.test(m)))
  // Approved and waiting behind a busy turn when she stops: it does not run either.
  let release!: () => void
  e.setGate(new Promise<void>((r) => (release = r)))
  e.runtime.send(e.conversation.id, { text: 'ocupado', source: 'mac' })
  await sleep(5)
  await e.exec(t, { x: 'carla' })
  e.yes(e.pending()[0]!.id)
  await sleep(5)
  e.runtime.stop(e.conversation.id)
  e.setGate(null)
  release()
  await sleep(40)
  assert.deepEqual(runs, [])
  assert.ok(hidden(e).some((m) => /aprobó «mail_send carla», pero no se hizo: detuviste la tarea/.test(m)))
  // Paused: the same stop keeps what is pending (she may still answer).
  await e.exec(t, { x: 'dani' })
  e.db.setSetting('paused', true)
  e.runtime.stop(e.conversation.id)
  assert.equal(e.pending().length, 1)
  e.cleanup()
})
