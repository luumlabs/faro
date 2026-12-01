import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { saveChatLogin, saveChatLoginText } from '../src/services/vault-chat.ts'
import { vaultManage } from '../src/tools/vault-manage.ts'
import { QueueStore } from '../src/agents/queue-store.ts'
import { Runtime } from '../src/agents/runtime.ts'
import { isVaultSecretText, vaultChatFields } from '../../shared/vault-chat.ts'
import { createDrafts } from '../../ui/src/api/drafts.ts'

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-chat-vault-'))
  const db = new Db(dir)
  const agent = { id: 'agt_test', provider: 'test', model: 'test' }
  const at = new Date().toISOString()
  db.insert('agents', { ...agent, name: 'Faro', glyph: 'x', color: '#000', created_at: at, updated_at: at })
  const stored = new Map<string, string>()
  let reads = 0
  const vault = new Vault(db, { set: async (k: string, v: string) => void stored.set(k, v), get: async (k: string) => { reads++; return stored.get(k) ?? null }, delete: async (k: string) => void stored.delete(k) } as any)
  const conversations = new ConversationService(db, dir)
  const c = conversations.create(agent.id)
  const requests: any[] = []
  let reply: any
  const app: any = { db, vault, conversations, installId: 'test', providers: { config: async () => ({}), get: () => ({ chat: async function* (req: any) { requests.push(req); yield { type: 'done', message: { content: JSON.stringify(reply) } } } }) } }
  const ctx: any = { app, agent, conversationId: c.id, depth: 0, signal: new AbortController().signal }
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }) })
  const say = (content: string) => { const m = conversations.add(c.id, { role: 'user', content, source: 'mac' }); ctx.humanMessageId = m.id; return m }
  return { db, app, vault, c, conversations, stored, requests, ctx, say, reads: () => reads, reply: (r: any) => { reply = r } }
}

test('natural credential intent never persists a draft, even if local parsing needs the private form', () => {
  // An order that names nothing to keep carries no secret: it reaches Faro, which opens the private form for it.
  for (const text of ['Añade login.bank.example a mi contraseña Mail', 'Añade estas credenciales al Cofre', 'Guarda la contraseña de shop.example en el Cofre']) assert.equal(isVaultSecretText(text), false, text)
  // D7: a new name for a password («a Tienda») could be its value: the last gate holds it, and one tap sends it as written.
  assert.equal(isVaultSecretText('Renombra mi contraseña de shop.example a Tienda'), true)
  const data = new Map<string, string>()
  const storage = { get length() { return data.size }, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null }
  const drafts = createDrafts({ storage: () => storage })
  for (const text of ['Renombra mi cuenta a Tienda, contraseña FakeOnly123!', 'Renombra mi cuenta a Tienda. Contraseña FakeOnly123!', 'Renombra mi cuenta y guarda en el Cofre esta contraseña FakeOnly123!', 'Añade shop.example a mi contraseña Mail y guarda en el Cofre la clave FakeOnly123!', 'Guarda en el Cofre mi cuenta de shop.example. Usuario ana, clave: FakeOnly123!', 'Guarda en el Cofre contraseña FakeOnly123!', 'Añade estas credenciales al Cofre: shop.example, ana, FakeOnly123!', 'password: FakeOnly123!', '{"password":"FakeOnly123!"}']) {
    assert.equal(isVaultSecretText(text), true, text)
    drafts.writeDraft('test', false, text)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft('test'), '')
    assert.equal(data.size, 0)
  }
})

test('local parsing preserves quoted secret bytes and opens the private form for ambiguous punctuation', () => {
  assert.equal(vaultChatFields('password: FakeOnly123!;').password, undefined)
  assert.equal(vaultChatFields('password: "FakeOnly123!;"').password, 'FakeOnly123!;')
  assert.equal(vaultChatFields('{"password":"  FakeOnly123!;  "}').password, '  FakeOnly123!;  ')
  assert.equal(vaultChatFields('password: one\npassword: two').password, undefined)
})

test('credential intake stores only a receipt, grants its agent, and deduplicates concurrent delivery', async (t) => {
  const e = fixture(t)
  const fields = { domain: 'shop.example', username: 'ana', password: 'FakeOnly123!;', label: 'Tienda' }
  const [a, b] = await Promise.all([saveChatLogin(e.app, e.c.id, fields, 'test_request_123'), saveChatLogin(e.app, e.c.id, fields, 'test_request_123')])
  assert.equal(a.itemId, b.itemId)
  assert.equal(e.vault.list().length, 1)
  assert.equal(e.stored.size, 1)
  assert.deepEqual(e.vault.get(a.itemId).agents, [e.ctx.agent.id])
  const kept = JSON.stringify(['messages', 'run_queue', 'vault_items', 'settings'].flatMap((table) => e.db.all(`SELECT * FROM ${table}`)))
  assert.ok(!kept.includes(fields.password))
  assert.equal(e.requests.length, 0)
  assert.equal(e.conversations.messages(e.c.id).length, 2)
  await assert.rejects(saveChatLoginText(e.app, e.c.id, 'Guarda en el Cofre contraseña FakeOnly123!'))
  assert.equal(e.conversations.messages(e.c.id).length, 2)
})

test('metadata edits never read secrets and reject host suffixes invented by the interpreter', async (t) => {
  const e = fixture(t)
  const item = await e.vault.addLogin({ domain: 'old.example', username: 'ana', password: 'FakeOnly123!', agents: [e.ctx.agent.id] })
  const text = 'Añade login.bank.example a mi cuenta Mail.'
  e.say(text)
  e.reply({ decision: 'edit', itemId: item.id, quote: text, sites: ['old.example', 'bank.example'], reply: 'Actualizar sitio' })
  await assert.rejects(vaultManage.run({}, e.ctx), /completo/)
  assert.deepEqual(e.vault.get(item.id).domains, ['old.example'])
  e.reply({ decision: 'edit', itemId: item.id, quote: text, sites: ['old.example', 'login.bank.example'], label: 'Mail', reply: 'Actualizar sitio' })
  await vaultManage.run({}, e.ctx)
  assert.deepEqual(e.vault.get(item.id).domains, ['old.example', 'login.bank.example'])
  assert.equal(e.reads(), 0)
  assert.ok(!JSON.stringify(e.requests).includes('FakeOnly123!'))
  e.vault.setMetadata(item.id, { label: 'Cambio posterior' })
  await vaultManage.run({}, e.ctx)
  assert.equal(e.vault.get(item.id).label, 'Cambio posterior', 'replayed message cannot undo a later edit')
})

test('payment intent survives queue persistence and recovery', (t) => {
  const e = fixture(t)
  const q = new QueueStore(e.db)
  const id = q.add(e.c.id, { kind: 'resume', input: { text: 'Continuar', source: 'continue', hidden: true }, opts: { depth: 0, background: true, round: 1, paymentIntentId: 'original_order_123' } })!
  assert.equal(new QueueStore(e.db).all()[0]?.opts.paymentIntentId, 'original_order_123')
  q.update(id, { opts: { depth: 0, round: 2, paymentIntentId: 'original_order_123' } })
  assert.equal(new QueueStore(e.db).all()[0]?.opts.paymentIntentId, 'original_order_123')
  const runtime = new Runtime(e.app)
  const queued: any[] = []
  runtime.enqueue = (_conversation: string, item: any) => { queued.push(item); return { runId: 'test', queued: true } }
  runtime.recover()
  assert.equal(queued[0].opts.paymentIntentId, 'original_order_123')
  assert.equal(queued[0].opts.round, 2)
  ;(runtime as any).setStep = () => {}
  ;(runtime as any).enqueueApproved({ conversationId: e.c.id, ctx: { ...e.ctx, paymentIntentId: 'original_order_123' }, approvalId: 'test' })
  assert.equal(queued.at(-1).opts.paymentIntentId, 'original_order_123')
})
