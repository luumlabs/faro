import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Db } from '../src/db.ts'
import { Policy, ruleExpiry, type Action } from '../src/gate/policy.ts'
import { Approvals, approvalMessage, verifyDeviceSignature } from '../src/gate/approvals.ts'
import { eraseData, eraseMessage, erasePhraseOk, exportData } from '../src/gate/privacy.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { PAUSED_REPLY, Runtime } from '../src/agents/runtime.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-trust-'))
  const db = new Db(dir)
  return { db, dir, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const pay = (amountCents: number, domain = 'www.amazon.com'): Action => ({
  tool: 'payment_authorize',
  category: 'payments',
  tier: 3,
  title: `Pagar ${amountCents / 100} en ${domain}`,
  details: {},
  merchant: domain,
  domain,
  amountCents,
  currency: 'USD',
})

const endOfToday = () => {
  const d = new Date()
  d.setHours(23, 59, 59, 999)
  return d.toISOString()
}

const agent = (db: Db, agentId = 'agt_1') =>
  db.insert('agents', { id: agentId, name: 'Faro', glyph: 'lighthouse', color: '#000', provider: 'deepseek', model: 'deepseek-flash', notes: 'le gusta el té', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })

test('rule expiry: future dates within a year are normalized; anything else is refused', () => {
  assert.equal(ruleExpiry(undefined), null)
  assert.equal(ruleExpiry(null), null)
  const today = endOfToday()
  assert.equal(ruleExpiry(today), today)
  // Same instant written with an offset is stored in UTC, so string comparison in the policy stays exact.
  const later = new Date(Date.now() + 3_600_000)
  const offset = later.toISOString().replace('Z', '+00:00')
  assert.equal(ruleExpiry(offset), later.toISOString())
  assert.throws(() => ruleExpiry('mañana'), /no es válida/)
  assert.throws(() => ruleExpiry(1893456000000), /no es válida/)
  assert.throws(() => ruleExpiry(new Date(Date.now() - 1000).toISOString()), /ya pasó/)
  assert.throws(() => ruleExpiry(new Date(Date.now() + 400 * 86_400_000).toISOString()), /un año/)
})

test('"Hoy": approving with an end of day creates the same scoped rule, which stops applying when it expires', async () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const approvals = new Approvals(db, p)
  const pending = approvals.request({ agentId: 'a', conversationId: null, action: pay(4200), tainted: false })
  const id = approvals.list('pending')[0]!.id
  approvals.decide(id, 'always', { by: 'desktop', strong: true }, { conditions: { maxAmountCents: 5000 }, expiresAt: endOfToday() })
  assert.equal((await pending).status, 'approved')
  const rule = p.rules()[0]!
  assert.equal(rule.expiresAt, endOfToday())
  assert.equal(rule.conditions.domain, 'amazon.com')
  assert.equal(rule.conditions.currency, 'USD')
  assert.equal(rule.conditions.maxAmountCents, 5000)
  assert.match(rule.note, /Temporal/)
  assert.equal(p.evaluate('a', pay(4900), false).effect, 'allow')
  assert.equal(p.evaluate('a', pay(1000, 'evil.example'), false).effect, 'ask')
  // Tomorrow the same purchase asks again.
  db.run('UPDATE rules SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), rule.id)
  assert.equal(p.evaluate('a', pay(4900), false).effect, 'ask')
  cleanup()
})

test('"Hoy": a bad end date leaves the approval pending and creates nothing; biometrics are still required', async () => {
  const { db, cleanup } = fresh()
  const p = new Policy(db)
  const approvals = new Approvals(db, p)
  void approvals.request({ agentId: 'a', conversationId: null, action: pay(4200), tainted: false })
  const id = approvals.list('pending')[0]!.id
  for (const expiresAt of ['nunca', new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 2 * 365 * 86_400_000).toISOString()]) {
    assert.throws(() => approvals.decide(id, 'always', { by: 'desktop', strong: true }, { expiresAt }))
  }
  assert.throws(() => approvals.decide(id, 'always', { by: 'desktop', strong: false }, { expiresAt: endOfToday() }), /Face ID o Touch ID/)
  assert.equal(approvals.get(id).status, 'pending')
  assert.equal(p.rules().length, 0)
  approvals.decide(id, 'deny', { by: 'desktop', strong: false })
  cleanup()
})

test('"Hoy" from the phone: the Face ID signature covers the end date, so it cannot be stretched in transit', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const a = { id: 'apr_1', actionHash: 'abc' }
  const rule = { conditions: { maxAmountCents: 5000 }, expiresAt: endOfToday() }
  const sig = sign('sha256', Buffer.from(approvalMessage(a, 'always', rule)), privateKey).toString('base64')
  assert.ok(verifyDeviceSignature(spki, approvalMessage(a, 'always', rule), sig))
  assert.ok(!verifyDeviceSignature(spki, approvalMessage(a, 'always', { ...rule, expiresAt: '2027-11-01T00:00:00.000Z' }), sig))
  assert.ok(!verifyDeviceSignature(spki, approvalMessage(a, 'always', { conditions: rule.conditions }), sig))
})

test('erase: the phrase and the Face ID message are exact', () => {
  assert.ok(erasePhraseOk('borrar todo'))
  assert.ok(erasePhraseOk('  BORRAR TODO '))
  assert.ok(!erasePhraseOk('borrar'))
  assert.ok(!erasePhraseOk(undefined))
  assert.equal(eraseMessage('n1'), 'faro-erase:v1:n1')
})

test('export has memory, conversations, rules, tasks and the Cofre\'s labels, and never a secret', () => {
  const { db, dir, cleanup } = fresh()
  agent(db)
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  conversations.add(c.id, { role: 'user', content: 'Mi hermana se llama Ana' })
  conversations.add(c.id, { role: 'assistant', content: 'Lo recordaré' })
  conversations.add(c.id, { role: 'user', content: 'nota interna', hidden: true })
  const ts = new Date().toISOString()
  db.insert('memories', { id: 'mem_1', kind: 'person', content: 'Su hermana Ana vive en Lima', created_at: ts, updated_at: ts })
  db.run('INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?)', 'Se llama Lupe', ts)
  db.insert('tasks', { id: 'tsk_1', agent_id: 'agt_1', title: 'Resumen', instructions: 'Haz el resumen', schedule: JSON.stringify({ type: 'daily', time: '08:00' }), created_at: ts, updated_at: ts })
  new Policy(db).addRule({ agentId: null, category: 'messages', tool: '*', conditions: { app: 'Messages' }, effect: 'allow', note: '' })
  db.insert('vault_items', { id: 'vlt_1', kind: 'login', label: 'Banco', username: 'lupe', created_at: ts, updated_at: ts })
  db.insert('devices', { id: 'dev_1', name: 'iPhone', platform: 'ios', token_hash: 'SECRET-TOKEN-HASH', created_at: ts })
  db.insert('providers', { id: 'deepseek', has_key: 1, updated_at: ts })

  const out = exportData(db)
  assert.equal(out.profile?.content, 'Se llama Lupe')
  assert.equal(out.memories[0]?.content, 'Su hermana Ana vive en Lima')
  assert.equal(out.conversations[0]?.messages.length, 2)
  assert.equal(out.rules[0]?.category, 'messages')
  assert.deepEqual(out.tasks[0]?.schedule, { type: 'daily', time: '08:00' })
  const text = JSON.stringify(out)
  // The Cofre's label and user name are hers to see in the copy (never what is in the Keychain); devices and keys are not.
  assert.equal(out.vault.items[0]?.label, 'Banco')
  for (const secret of ['SECRET-TOKEN-HASH', 'has_key', 'nota interna', 'embedding']) assert.ok(!text.includes(secret), secret)
  cleanup()
})

test('erase deletes memory, conversations, images, tasks and rules; keeps agents and the vault', () => {
  const { db, dir, cleanup } = fresh()
  agent(db)
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  const img = conversations.saveImage(Buffer.from('png'), 'image/png')
  conversations.add(c.id, { role: 'user', content: 'hola', images: [img] })
  const ts = new Date().toISOString()
  db.insert('memories', { id: 'mem_1', kind: 'person', content: 'Su hermana Ana vive en Lima', created_at: ts, updated_at: ts })
  db.insert('tasks', { id: 'tsk_1', agent_id: 'agt_1', title: 'Resumen', instructions: 'x', schedule: '{}', created_at: ts, updated_at: ts })
  new Policy(db).addRule({ agentId: null, category: 'shell', tool: '*', conditions: {}, effect: 'deny', note: '' })
  db.insert('vault_items', { id: 'vlt_1', kind: 'login', label: 'Banco', created_at: ts, updated_at: ts })
  db.setSetting('user.name', 'Lupe')
  mkdirSync(join(dir, 'media'), { recursive: true })
  writeFileSync(join(dir, 'media', 'keep.txt'), 'not an image')

  const result = eraseData(db, dir)
  assert.deepEqual(result, { memories: 1, conversations: 1, tasks: 1, rules: 1 })
  for (const table of ['memories', 'conversations', 'messages', 'tasks', 'rules']) assert.equal(Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)!.n), 0, table)
  assert.equal(db.get('SELECT notes FROM agents')!.notes, '')
  assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM vault_items')!.n), 1)
  assert.equal(db.setting('user.name', ''), '')
  assert.ok(!existsSync(join(dir, 'media', img.id)))
  assert.ok(existsSync(join(dir, 'media', 'keep.txt')))
  // Full-text search no longer finds what was erased.
  assert.equal(Number(db.get("SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH 'Lima'")!.n), 0)
  cleanup()
})

test('pause: a message gets the pause note without any model call, and scheduled tasks wait', async () => {
  const { db, dir, cleanup } = fresh()
  agent(db)
  const conversations = new ConversationService(db, dir)
  // No providers, tasks or approvals: anything beyond the pause path would throw.
  const runtime = new Runtime({ db, conversations } as any)
  const c = conversations.create('agt_1')
  db.setSetting('paused', true)
  assert.equal(runtime.isPaused(), true)
  assert.deepEqual(runtime.send(c.id, { text: '¿Qué tiempo hace?', source: 'mac' }), { runId: '', queued: false })
  const msgs = conversations.messages(c.id)
  assert.deepEqual(msgs.map((m) => [m.role, m.content]), [['user', '¿Qué tiempo hace?'], ['assistant', PAUSED_REPLY]])
  assert.equal(runtime.running().length, 0)
  await runtime.runTask({ id: 'tsk_1', agentId: 'agt_1', title: 'Resumen', instructions: 'x', schedule: { type: 'daily', time: '08:00' } } as any)
  assert.equal(conversations.list('agt_1').length, 1)
  db.setSetting('paused', false)
  assert.equal(runtime.isPaused(), false)
  cleanup()
})

test('a conversation never waits on an approval: the agent goes on; yes runs exactly the approved step once, no never runs it', async () => {
  const { db, cleanup } = fresh()
  db.setSetting('autonomy', 'ask') // «Pregúntame antes»: sending a mail asks there, and this is about what happens with that question.
  agent(db)
  const policy = new Policy(db)
  const approvals = new Approvals(db, policy)
  const runs: string[] = []
  const resumed: string[] = []
  const tool = {
    name: 'mail_send',
    group: 'mail',
    describe: (a: any) => ({ tool: 'mail_send', category: 'messages', tier: 2, title: `Enviar el correo a ${a.to}`, details: {} }) as Action,
    run: async (a: any) => (runs.push(a.to), { content: `Enviado a ${a.to}` }),
  }
  const app: any = {
    db,
    policy,
    approvals,
    activity: { add() {} },
    agents: { list: () => [] },
    conversations: { get: () => ({ agentId: 'agt_1', kind: 'chat' }) },
    reflection: { schedule() {} },
  }
  const runtime = new Runtime(app)
  const prelude: string[] = []
  // The turn after the decision: only its prelude matters here (it runs the approved step).
  ;(runtime as any).turn = async (_c: string, input: any) => (prelude.push(input.text), '')
  ;(runtime as any).resume = (_c: string, text: string) => resumed.push(text)
  const ctx: any = { agent: { id: 'agt_1', name: 'Faro' }, conversationId: 'cnv_1', tainted: false, signal: new AbortController().signal, background: false }
  // Ask mode: the step needs the person; the agent hears at once that it was asked, and nothing ran.
  const r1 = await (runtime as any).execute({ id: 'c1', name: 'mail_send', arguments: JSON.stringify({ to: 'ana' }) }, [tool], ctx)
  assert.match(r1.content, /Le pedí permiso a tu persona/)
  assert.deepEqual(runs, [])
  const pendingYes = approvals.list().find((a: any) => a.status === 'pending')!
  approvals.decide(pendingYes.id, 'approve', { by: 'desktop', strong: false })
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(runs, ['ana'])
  assert.match(prelude[0]!, /aprobó «Enviar el correo a ana» y ya lo hice[\s\S]*Enviado a ana/)
  // No: it never runs, the agent is told in a turn of its own, and the same ask is not repeated.
  await (runtime as any).execute({ id: 'c2', name: 'mail_send', arguments: JSON.stringify({ to: 'beto' }) }, [tool], ctx)
  const pendingNo = approvals.list().find((a: any) => a.status === 'pending')!
  approvals.decide(pendingNo.id, 'deny', { by: 'desktop', strong: false })
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(runs, ['ana'])
  assert.match(resumed[0]!, /no aprobó «Enviar el correo a beto»/)
  const again = await (runtime as any).execute({ id: 'c3', name: 'mail_send', arguments: JSON.stringify({ to: 'beto' }) }, [tool], ctx)
  assert.match(again.content, /No lo repitas/)
  cleanup()
})
