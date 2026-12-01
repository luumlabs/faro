import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Db } from '../src/db.ts'
import { Policy, domainMatches, type Action } from '../src/gate/policy.ts'
import { Approvals, approvalMessage, ruleMessage, verifyDeviceSignature } from '../src/gate/approvals.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { compactionCut } from '../src/memory/reflect.ts'
import { isPrivateAddress } from '../src/tools/netguard.ts'
import { objectSchema } from '../src/util.ts'
import { MemoryService } from '../src/memory/memory.ts'
import { nextRun } from '../src/services/basics.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-test-'))
  const db = new Db(dir)
  return { db, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const pay = (amountCents: number, merchant = 'Amazon', domain = 'www.amazon.com'): Action => ({
  tool: 'payment_authorize',
  category: 'payments',
  tier: 3,
  title: `Pagar ${amountCents / 100} en ${merchant}`,
  details: {},
  merchant,
  domain,
  amountCents,
  currency: 'USD',
})

test('defaults: read and reversible run, external and money ask', () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes», said outright: these are that mode's defaults (an unconfigured Faro is in «Automático»).
  const p = new Policy(db)
  for (const tier of [0, 1] as const) assert.equal(p.evaluate('a', { tool: 't', category: 'web', tier, title: '', details: {} }, false).effect, 'allow')
  for (const tier of [2, 3] as const) assert.equal(p.evaluate('a', { tool: 't', category: 'shell', tier, title: '', details: {} }, false).effect, 'ask')
  cleanup()
})

test('payment rule: within the limit pays alone, above it asks', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { merchant: 'amazon', maxAmountCents: 5000 }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', pay(3000), false).effect, 'allow')
  const over = p.evaluate('a', pay(9000), false)
  assert.equal(over.effect, 'ask')
  assert.match(over.reason, /monto máximo/)
  assert.equal(p.evaluate('a', pay(1000, 'eBay', 'ebay.com'), false).effect, 'ask')
  cleanup()
})

test('payment rule: the budget counts what was already spent this period', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const rule = p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { merchant: 'amazon', budget: { amountCents: 10000, period: 'month' } }, effect: 'allow', note: '' })
  db.insert('ledger', { id: 'pay_1', agent_id: 'a', rule_id: rule.id, merchant: 'X', amount_cents: 8000, currency: 'USD', status: 'submitted', created_at: new Date().toISOString() })
  assert.equal(p.evaluate('a', pay(1500), false).effect, 'allow')
  const v = p.evaluate('a', pay(2500), false)
  assert.equal(v.effect, 'ask')
  assert.match(v.reason, /presupuesto/)
  cleanup()
})

test('payment rule: needs a site or merchant, a known amount and the same currency', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { maxAmountCents: 5000 }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', pay(1000), false).effect, 'ask')
  p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { domain: 'amazon.com', currency: 'USD', maxAmountCents: 5000 }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', pay(1000), false).effect, 'allow')
  assert.equal(p.evaluate('a', { ...pay(1000), currency: 'EUR' }, false).effect, 'ask')
  assert.equal(p.evaluate('a', { ...pay(1000), amountCents: undefined }, false).effect, 'ask')
  cleanup()
})

test('«Nunca» always wins, however specific an allow is; between allow and ask the more specific wins', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  p.addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'allow', note: '' })
  p.addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'deny', note: '' })
  const shell: Action = { tool: 'shell_run', category: 'shell', tier: 2, title: '', details: {} }
  assert.equal(p.evaluate('a', shell, false).effect, 'deny')
  p.addRule({ agentId: 'a', category: 'shell', tool: 'shell_run', conditions: {}, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', shell, false).effect, 'deny')
  assert.equal(p.evaluate('b', shell, false).effect, 'deny')
  // Allow vs ask: the more specific rule decides; on a tie, ask.
  const msg: Action = { tool: 'mail_send', category: 'messages', tier: 2, title: '', details: {}, app: 'Mail' }
  p.addRule({ agentId: null, category: 'messages', tool: '*', conditions: {}, effect: 'ask', note: '' })
  p.addRule({ agentId: 'a', category: 'messages', tool: 'mail_send', conditions: { app: 'Mail' }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', msg, false).effect, 'allow')
  assert.equal(p.evaluate('b', msg, false).effect, 'ask')
  p.addRule({ agentId: 'a', category: 'messages', tool: 'mail_send', conditions: { app: 'Mail' }, effect: 'ask', note: '' })
  assert.equal(p.evaluate('a', msg, false).effect, 'ask')
  cleanup()
})

test('a rule or a «Siempre» on one Mac app covers that app and no other; a «Nunca» for one app leaves the rest', async () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes»: what is not allowed by a rule asks.
  const p = new Policy(db)
  const click = (app: string): Action => ({ tool: 'mac_click', category: 'mac_sensitive', tier: 2, title: 'enviar', details: {}, app })
  p.addRule({ agentId: null, category: 'mac_sensitive', tool: 'mac_click', conditions: { app: 'Notes' }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', click('Notes'), false).effect, 'allow')
  assert.equal(p.evaluate('a', click('notes'), false).effect, 'allow', 'the name of the app is not case-sensitive')
  for (const other of ['Messages', 'Mail', 'Terminal', '']) assert.equal(p.evaluate('a', click(other), false).effect, 'ask', `«${other}» was covered by a rule for Notes`)
  // A «Nunca» for Mail blocks Mail and leaves Notes as it was.
  p.addRule({ agentId: null, category: 'mac_sensitive', tool: 'mac_click', conditions: { app: 'Mail' }, effect: 'deny', note: '' })
  assert.equal(p.evaluate('a', click('Mail'), false).effect, 'deny')
  assert.equal(p.evaluate('a', click('Notes'), false).effect, 'allow')
  assert.equal(p.evaluate('a', click('Messages'), false).effect, 'ask')
  cleanup()
})

test('«Siempre» decided on a Mac approval in one app allows that tool only in that app', async () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask')
  const p = new Policy(db)
  const approvals = new Approvals(db, p)
  const click = (app: string): Action => ({ tool: 'mac_click', category: 'mac_sensitive', tier: 2, title: 'Enviar en Notas', details: {}, app })
  const pending = approvals.request({ agentId: 'a', conversationId: null, action: click('Notes'), tainted: false })
  approvals.decide(approvals.list('pending')[0]!.id, 'always', { by: 'desktop', strong: true })
  assert.equal((await pending).status, 'approved')
  assert.equal(p.rules()[0]!.conditions.app, 'Notes')
  assert.equal(p.evaluate('a', click('Notes'), false).effect, 'allow')
  for (const other of ['Messages', 'Mail', 'Terminal']) assert.equal(p.evaluate('a', click(other), false).effect, 'ask', other)
  cleanup()
})

test('untrusted content: a broad allow is not enough, a conditioned one is', () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes»: in «Automático» only money asks, also after untrusted content (below).
  const p = new Policy(db)
  p.addRule({ agentId: null, category: 'messages', tool: '*', conditions: {}, effect: 'allow', note: '' })
  const msg: Action = { tool: 'imessage_send', category: 'messages', tier: 2, title: '', details: {}, recipient: '+1' }
  assert.equal(p.evaluate('a', msg, false).effect, 'allow')
  assert.equal(p.evaluate('a', msg, true).effect, 'ask')
  p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { merchant: 'amazon', maxAmountCents: 5000 }, effect: 'allow', note: '' })
  assert.equal(p.evaluate('a', pay(2000), true).effect, 'allow')
  cleanup()
})

test('domains match on label boundaries only', () => {
  assert.ok(domainMatches('shop.amazon.com', 'amazon.com'))
  assert.ok(domainMatches('www.amazon.com', 'https://amazon.com/'))
  assert.ok(!domainMatches('notamazon.com', 'amazon.com'))
  assert.ok(!domainMatches('amazon.com.evil.io', 'amazon.com'))
})

test('approvals: money needs biometrics; "always" creates a scoped rule', async () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const approvals = new Approvals(db, p)
  const pending = approvals.request({ agentId: 'a', conversationId: null, action: pay(4200), tainted: false })
  const id = approvals.list('pending')[0]!.id
  assert.throws(() => approvals.decide(id, 'approve', { by: 'desktop', strong: false }), /Face ID o Touch ID/)
  approvals.decide(id, 'always', { by: 'desktop', strong: true })
  assert.equal((await pending).status, 'approved')
  const rule = p.rules()[0]!
  assert.equal(rule.effect, 'allow')
  assert.equal(rule.conditions.domain, 'amazon.com')
  assert.equal(rule.conditions.currency, 'USD')
  assert.equal(rule.conditions.maxAmountCents, 4200)
  assert.equal(p.evaluate('a', pay(4000), false).effect, 'allow')
  assert.equal(p.evaluate('a', pay(4300), false).effect, 'ask')
  assert.equal(p.evaluate('a', pay(1000, 'Amazon', 'evil.example'), false).effect, 'ask')
  cleanup()
})

test('Face ID signatures: DER and raw P-256 verify; tampering fails', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const msg = approvalMessage({ id: 'apr_1', actionHash: 'abc' }, 'approve')
  const der = sign('sha256', Buffer.from(msg), privateKey).toString('base64')
  const raw = sign('sha256', Buffer.from(msg), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64')
  assert.ok(verifyDeviceSignature(spki, msg, der))
  assert.ok(verifyDeviceSignature(spki, msg, raw))
  assert.ok(!verifyDeviceSignature(spki, msg.replace('approve', 'always'), der))
  assert.ok(!verifyDeviceSignature(spki, msg, 'AAAA'))
  // "always" signs the limits; a different rule does not verify.
  const always = approvalMessage({ id: 'apr_1', actionHash: 'abc' }, 'always', { conditions: { maxAmountCents: 5000 } })
  const sig = sign('sha256', Buffer.from(always), privateKey).toString('base64')
  assert.ok(verifyDeviceSignature(spki, approvalMessage({ id: 'apr_1', actionHash: 'abc' }, 'always', { conditions: { maxAmountCents: 5000 } }), sig))
  assert.ok(!verifyDeviceSignature(spki, approvalMessage({ id: 'apr_1', actionHash: 'abc' }, 'always', { conditions: { maxAmountCents: 999999 } }), sig))
  // A rule signature is bound to its nonce and to every field that widens it.
  const rule = { agentId: null, category: 'payments', tool: '*', effect: 'allow', conditions: { domain: 'amazon.com' } }
  const ruleSig = sign('sha256', Buffer.from(ruleMessage('n1', rule)), privateKey).toString('base64')
  assert.ok(verifyDeviceSignature(spki, ruleMessage('n1', rule), ruleSig))
  assert.ok(!verifyDeviceSignature(spki, ruleMessage('n2', rule), ruleSig))
  assert.ok(!verifyDeviceSignature(spki, ruleMessage('n1', { ...rule, category: '*' }), ruleSig))
  assert.ok(!verifyDeviceSignature(spki, ruleMessage('n1', { ...rule, conditions: {} }), ruleSig))
})

test('network guard: private, loopback, link-local and mapped addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.101.102.103', '::1', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0'])
    assert.ok(isPrivateAddress(ip), ip)
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.ok(!isPrivateAddress(ip), ip)
})

test('external tool schemas always become object schemas', () => {
  assert.deepEqual(objectSchema(undefined), { type: 'object', properties: {} })
  assert.deepEqual(objectSchema({ type: 'string' }), { type: 'object', properties: {} })
  assert.deepEqual(objectSchema({ type: 'object', properties: [] }), { type: 'object', properties: {} })
  assert.equal((objectSchema({ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }) as any).required[0], 'q')
})

test('compaction never separates a tool call from its result', () => {
  const user = (n: number) => ({ role: 'user', source: 'mac', n })
  const call = (id: string) => ({ role: 'assistant', source: 'agent', toolCalls: [{ id }] })
  const result = (id: string) => ({ role: 'tool', source: 'tool', toolCallId: id })
  // One long agentic turn without any further person message.
  const turn = [user(0), ...Array.from({ length: 12 }, (_, i) => [call(`c${i}`), result(`c${i}`)]).flat(), { role: 'assistant', source: 'agent' }]
  const cut = compactionCut(turn)!
  assert.ok(cut !== undefined)
  assert.notEqual(turn[cut]!.role, 'tool')
  const pending = new Set<string>()
  for (const m of turn.slice(0, cut) as any[]) {
    for (const c of m.toolCalls ?? []) pending.add(c.id)
    if (m.role === 'tool') pending.delete(m.toolCallId)
  }
  assert.equal(pending.size, 0)
  // A person's message is preferred when there is one.
  const chat = [...Array.from({ length: 10 }, (_, i) => [user(i), { role: 'assistant', source: 'agent' }]).flat()]
  assert.equal(chat[compactionCut(chat)!]!.role, 'user')
})

test('history: orphaned tool results are dropped and roles alternate after a summary', () => {
  const { db, cleanup } = fresh()
  const dir = mkdtempSync(join(tmpdir(), 'faro-media-'))
  const conversations = new ConversationService(db, dir)
  db.insert('agents', { id: 'agt_1', name: 'A', glyph: 'spark', color: '#000', provider: 'deepseek', model: 'deepseek-chat', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const c = conversations.create('agt_1')
  conversations.add(c.id, { role: 'user', content: 'hola' })
  const call = conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'x1', name: 'web_search', arguments: '{}' }] })
  conversations.add(c.id, { role: 'tool', content: 'resultado', toolCallId: 'x1', toolName: 'web_search' })
  conversations.add(c.id, { role: 'assistant', content: 'listo' })
  conversations.update(c.id, { summary: 'resumen', summaryUntil: call.seq })
  const h = conversations.history(conversations.get(c.id), false)
  assert.ok(!h.some((m) => m.role === 'tool'))
  for (let i = 1; i < h.length; i++) assert.notEqual(h[i]!.role, h[i - 1]!.role)
  conversations.update(c.id, { tainted: true })
  assert.equal(conversations.get(c.id).tainted, true)
  cleanup()
  rmSync(dir, { recursive: true, force: true })
})

test('memory: dedupes exact claims and searches across accents without merging variants', async () => {
  const { db, cleanup } = fresh()
  const m = new MemoryService(db)
  const a = m.remember({ content: 'Prefiere el café sin azúcar', kind: 'preference' })
  const b = m.remember({ content: 'Prefiere el café sin azúcar', kind: 'preference', importance: 5 })
  assert.equal(a.id, b.id)
  assert.equal(m.get(a.id).importance, 5)
  const variant = m.remember({ content: 'prefiere el cafe sin azucar', kind: 'preference' })
  assert.notEqual(a.id, variant.id)
  m.remember({ content: 'Su hermana Ana vive en Lima', kind: 'person' })
  assert.deepEqual(new Set(m.search('azucar').map(x => x.id)), new Set([a.id, variant.id]))
  assert.equal((await m.recall('¿qué sabes de Ana?', 'agt_x'))[0]?.content, 'Su hermana Ana vive en Lima')
  m.forget(a.id)
  assert.equal(m.search('café')[0]?.id, variant.id, 'forgetting one source does not silently delete a distinct source')
  m.forget(variant.id)
  assert.equal(m.search('café').length, 0)
  cleanup()
})

test('schedules: daily on given weekdays, intervals, one-offs', () => {
  const monday9 = new Date(2026, 10, 2, 9, 30)
  const next = nextRun({ type: 'daily', time: '08:00', days: [3] }, monday9)!
  assert.equal(next.getDay(), 3)
  assert.equal(next.getHours(), 8)
  assert.equal(nextRun({ type: 'interval', minutes: 60 }, monday9)!.getTime(), monday9.getTime() + 3_600_000)
  assert.equal(nextRun({ type: 'daily', time: '10:00' }, monday9)!.getDate(), 2)
})

test('automatic mode: only money is asked; secrets, the person\'s own rules and untrusted content still are', () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const send: Action = { tool: 'mail_send', category: 'messages', tier: 2, title: 'Enviar correo', details: {} }
  const login: Action = { tool: 'browser_fill_login', category: 'credentials', tier: 3, title: 'Iniciar sesión', details: {}, domain: 'github.com' }
  const keychain: Action = { tool: 'shell_run', category: 'shell', tier: 3, title: 'security find-generic-password', details: {} }
  const stripe: Action = { tool: 'mcp__stripe__create_refund', category: 'mcp', tier: 2, title: 'Reembolso', details: {}, money: true }
  // Starts in «Pregúntame antes», where sending asks.
  db.setSetting('autonomy', 'ask')
  assert.equal(p.evaluate('a', send, false).effect, 'ask')
  db.setSetting('autonomy', 'auto')
  assert.equal(p.autonomy(), 'auto')
  assert.equal(p.evaluate('a', send, false).effect, 'allow')
  assert.equal(p.evaluate('a', login, false).effect, 'allow')
  // Money keeps asking, in every form.
  assert.equal(p.evaluate('a', pay(1000), false).effect, 'ask')
  assert.equal(p.evaluate('a', stripe, false).effect, 'ask')
  assert.equal(p.evaluate('a', { ...send, amountCents: 500, currency: 'USD' }, false).effect, 'ask')
  // Faro's own secrets keep asking.
  assert.equal(p.evaluate('a', keychain, false).effect, 'ask')
  // The person's choice: in automatic mode only money asks, also after reading a page or an email.
  assert.equal(p.evaluate('a', send, true).effect, 'allow')
  assert.equal(p.evaluate('a', login, true).effect, 'allow')
  assert.equal(p.evaluate('a', pay(1000), true).effect, 'ask')
  assert.equal(p.evaluate('a', { tool: 'web_fetch', category: 'web', tier: 0, title: 'Leer', details: {} }, true).effect, 'allow')
  // The person's own «Preguntar» and «Nunca» rules win over the mode.
  p.addRule({ agentId: null, category: 'messages', tool: '*', conditions: {}, effect: 'ask', note: '' })
  assert.equal(p.evaluate('a', send, false).effect, 'ask')
  p.addRule({ agentId: null, category: 'credentials', tool: '*', conditions: {}, effect: 'deny', note: '' })
  assert.equal(p.evaluate('a', login, false).effect, 'deny')
  db.setSetting('autonomy', 'ask')
  assert.equal(p.evaluate('a', { ...send, tool: 'imessage_send' }, false).effect, 'ask')
  cleanup()
})

test('an approval card says why it asks', async () => {
  const { db, cleanup } = fresh()
  const approvals = new Approvals(db, new Policy(db))
  const ac = new AbortController()
  const pending = approvals.request({ agentId: 'a', conversationId: null, action: { tool: 'mail_send', category: 'messages', tier: 2, title: 'Enviar correo', details: { Para: 'ana' } }, tainted: true, signal: ac.signal, reason: 'Estás en automático, pero esta tarea leyó una página web' })
  const row = db.get("SELECT details FROM approvals WHERE status = 'pending'")
  assert.deepEqual(JSON.parse(row!.details), { Para: 'ana', 'Por qué te pregunto': 'Estás en automático, pero esta tarea leyó una página web' })
  ac.abort()
  await pending.catch(() => undefined)
  cleanup()
})

test("the agent's prompt carries the person's mode and rules, and follows Ajustes at once", () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const names = () => 'Compras'
  db.setSetting('autonomy', 'ask') // «Pregúntame antes» first, then «Automático».
  assert.match(p.forAgent('a', names), /Pregúntame antes/)
  assert.match(p.forAgent('a', names), /no tiene reglas propias/)
  db.setSetting('autonomy', 'auto')
  p.addRule({ agentId: null, category: 'payments', tool: '*', conditions: { domain: 'amazon.com', maxAmountCents: 5000, currency: 'USD' }, effect: 'allow', note: '' })
  p.addRule({ agentId: 'b', category: 'messages', tool: '*', conditions: {}, effect: 'deny', note: '' })
  const text = p.forAgent('a', names)
  assert.match(text, /Modo automático/)
  assert.match(text, /Permitido sin preguntar: pagos y compras en amazon\.com, hasta 50\.00 USD/)
  // Another agent's own rule is not in this agent's prompt.
  assert.doesNotMatch(text, /Nunca: enviar mensajes/)
  assert.match(p.forAgent('b', names), /Nunca: enviar mensajes y correos \(solo para Compras\)/)
  assert.match(text, /efecto/)
  cleanup()
})
