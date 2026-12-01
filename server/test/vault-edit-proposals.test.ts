import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { vaultManage } from '../src/tools/vault-manage.ts'
import { answerAsk, expireAsks, getAsk, laterAsk, openAsksNote, resolveAsk } from '../src/services/attention.ts'
import { recoverVaultEditContinuations } from '../src/services/vault-edit-proposals.ts'
import { verifiedAskDecision } from '../src/services/ask-decisions.ts'
import { readVaultEditReview } from '../../shared/vault-edit-review.ts'

const desktop = { kind: 'desktop', strong: false } as const
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-vault-decision-')), db = new Db(dir), ts = new Date().toISOString()
  db.insert('agents', { id: 'a', name: 'Fixture', glyph: 'x', color: '#000', provider: 'test', model: 'test', created_at: ts, updated_at: ts })
  let secretReads = 0
  const secrets = new Map<string, string>(), resumed: unknown[][] = []
  const vault = new Vault(db, { set: async (k: string, v: string) => { secrets.set(k, v) }, get: async (k: string) => { secretReads++; return secrets.get(k) ?? null }, delete: async (k: string) => { secrets.delete(k) } } as any)
  const conversations = new ConversationService(db, dir), chat = conversations.create('a')
  const app: any = { db, vault, conversations, installId: 'fixture-install', activity: { add() {} }, notifications: { markRead() {} }, runtime: { resume: (...args: unknown[]) => { resumed.push(args); return true } } }
  const ctx: any = { app, agent: { id: 'a' }, conversationId: chat.id, depth: 0, tainted: false, signal: new AbortController().signal }
  const human = conversations.add(chat.id, { role: 'user', source: 'iphone', content: 'Comprueba mi factura; usa mi cuenta guardada.' }); ctx.humanMessageId = human.id
  const add = (label = 'Cuenta antigua', domain = 'old.example') => vault.addLogin({ label, domain, username: 'fixture@example.test', password: 'FAKE-PRIVATE-42', agents: ['a'] })
  const propose = async (edits: any[]) => { const result = await vaultManage.run({ propuesta: edits }, ctx); return getAsk(db, JSON.parse(result.content).askId) }
  const click = (ask: ReturnType<typeof getAsk>, option = 'vault-apply') => answerAsk(app, ask.id, { option, vaultEditToken: ask.vaultEdit!.token }, new Date(), desktop)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { db, app, vault, conversations, chat, ctx, human, add, propose, click, resumed, secretReads: () => secretReads }
}

test('one exact confirmation fixes both entries and continues the original instruction without reading passwords', async t => {
  const f = fixture(t), first = await f.add('Cuenta A'), second = await f.add('Cuenta B')
  const ask = await f.propose([{ id: first.id, sitios: ['utility.example'] }, { id: second.id, nombre: 'Segunda cuenta', sitios: ['utility.example'] }])
  assert.equal(getAsk(f.db, ask.id).replyPolicy, 'text_or_choice')
  assert.equal(f.vault.get(first.id).domains[0], 'old.example')
  assert.equal(openAsksNote(f.db, f.chat.id).length, 0, 'do not invite generic model resolution')
  assert.throws(() => resolveAsk(f.app, ask.id, { text: 'Sí, hazlo', agentId: 'a' }))
  const result = f.click(ask)
  assert.equal(result.status, 'answered')
  assert.deepEqual(f.vault.get(first.id).domains, ['utility.example'])
  assert.equal(f.vault.get(second.id).label, 'Segunda cuenta')
  assert.equal(verifiedAskDecision(f.db, ask.id)?.actor, 'desktop')
  assert.equal(f.resumed.length, 1); assert.equal(f.resumed[0]?.[5], f.human.id)
  assert.equal(f.secretReads(), 0)
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(f.resumed), /FAKE-PRIVATE/)
  assert.throws(() => f.click(ask)); assert.equal(f.resumed.length, 1)
})

test('proposal preparation also works after a generic button continuation without granting it write authority', async t => {
  const f = fixture(t), item = await f.add()
  delete f.ctx.humanMessageId
  f.conversations.add(f.chat.id, { role: 'user', source: 'ask', hidden: true, content: 'La persona eligió continuar' })
  const ask = await f.propose([{ id: item.id, sitios: ['utility.example'] }])
  assert.equal(ask.status, 'open'); assert.deepEqual(f.vault.get(item.id).domains, ['old.example'])
  assert.throws(() => answerAsk(f.app, ask.id, { option: 'vault-apply' }, new Date(), desktop))
  assert.equal(f.secretReads(), 0)
})

test('the choice is a word: an array, a number or an object holding it is not «apply» (the proof reads only the word)', async t => {
  const f = fixture(t), item = await f.add()
  const ask = await f.propose([{ id: item.id, sitios: ['attacker.example'] }])
  for (const option of [['vault-apply'], { toString: () => 'vault-apply' }, 1, null] as unknown[]) {
    assert.throws(() => answerAsk(f.app, ask.id, { option, vaultEditToken: ask.vaultEdit!.token }, new Date(), desktop), /./)
  }
  assert.deepEqual(f.vault.get(item.id).domains, ['old.example'])
  assert.equal(getAsk(f.db, ask.id).status, 'open')
  assert.equal(f.resumed.length, 0)
  assert.equal(f.click(ask).status, 'answered', 'the word itself still applies')
})

test('full metadata is preserved across the maximum batch and old long names can be corrected', async t => {
  const f = fixture(t), beforeSites = Array.from({ length: 20 }, (_, i) => `old${i}.example`), nextSites = Array.from({ length: 20 }, (_, i) => `new${i}.example`)
  const edits = []
  for (let i = 0; i < 10; i++) {
    const item = await f.add(`Old ${i} ${'z'.repeat(150)}`, beforeSites.join(','))
    edits.push({ id: item.id, nombre: `${i}${'x'.repeat(119)}`, sitios: nextSites })
  }
  const ask = await f.propose(edits), review = readVaultEditReview(ask.vaultEdit)!
  assert.equal(review.changes.length, 10)
  for (const change of review.changes) {
    assert.ok(change.name.length > 120)
    assert.deepEqual(change.currentSites, beforeSites)
    assert.deepEqual(change.sites, nextSites)
  }
  f.click(ask)
  for (const edit of edits) { assert.equal(f.vault.get(edit.id).label, edit.nombre); assert.deepEqual(f.vault.get(edit.id).domains, nextSites) }
  assert.equal(f.secretReads(), 0)
})

test('site normalization cannot make the applied values differ from the review', async t => {
  const f = fixture(t), item = await f.add()
  await assert.rejects(f.propose([{ id: item.id, sitios: ['Telegram', 'telegram'] }]))
  assert.equal(f.db.all('SELECT id FROM asks').length, 0)
  const ask = await f.propose([{ id: item.id, sitios: ['utility.example'] }]), original = f.vault.setMetadata.bind(f.vault)
  f.vault.setMetadata = ((id: string, patch: any) => original(id, { ...patch, sites: ['different.example'] })) as any
  assert.throws(() => f.click(ask))
  assert.deepEqual(f.vault.get(item.id).domains, ['old.example']); assert.equal(getAsk(f.db, ask.id).status, 'open')
  assert.equal(verifiedAskDecision(f.db, ask.id), null)
})

test('later routes do not mutate a review and expiry never renews its contract', async t => {
  const f = fixture(t), item = await f.add(), ask = await f.propose([{ id: item.id, sitios: ['utility.example'] }])
  assert.throws(() => laterAsk(f.app, ask.id))
  assert.throws(() => answerAsk(f.app, ask.id, { option: 'later' }, new Date(), desktop))
  assert.deepEqual(getAsk(f.db, ask.id), ask)
  const later = new Date(Date.parse(ask.expiresAt) + 1000)
  assert.equal(expireAsks(f.app, later), 1)
  const expired = getAsk(f.db, ask.id)
  assert.equal(expired.status, 'expired'); assert.equal(expired.expiresAt, ask.expiresAt)
  assert.throws(() => f.click(ask)); assert.deepEqual(f.vault.get(item.id).domains, ['old.example'])
})

test('withdrawal ends a proposal without making a decision or applying metadata', async t => {
  const f = fixture(t), item = await f.add(), ask = await f.propose([{ id: item.id, sitios: ['utility.example'] }])
  resolveAsk(f.app, ask.id, { withdraw: true, agentId: 'a' })
  assert.equal(getAsk(f.db, ask.id).status, 'withdrawn')
  assert.throws(() => f.click(ask)); assert.equal(verifiedAskDecision(f.db, ask.id), null)
  assert.equal(f.resumed.length, 0)
})

test('durable continuation preserves untrusted context and never repeats metadata writes', async t => {
  const f = fixture(t), item = await f.add()
  f.conversations.update(f.chat.id, { tainted: true })
  const ask = await f.propose([{ id: item.id, sitios: ['utility.example'] }])
  f.app.runtime.resume = () => { throw new Error('fixture queue unavailable') }
  f.click(ask)
  const revision = f.db.setting('vault.revision', 0)
  f.app.runtime.resume = (...args: unknown[]) => { f.resumed.push(args); return true }
  recoverVaultEditContinuations(f.app); recoverVaultEditContinuations(f.app)
  assert.equal(f.resumed.length, 1); assert.equal(f.resumed[0]?.[3], true)
  assert.equal(f.resumed[0]?.[6], `vault-edit:${ask.id}`)
  assert.equal(f.db.setting('vault.revision', 0), revision)
})
