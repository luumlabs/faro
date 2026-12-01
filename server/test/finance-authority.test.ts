import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Banking, financeAgent } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { FinanceReview, publicMerchant } = await import('../src/services/finance-review.ts')
const { answerAsk: authenticatedAnswerAsk, getAsk, resolveAsk } = await import('../src/services/attention.ts')
// These fixtures represent a real authenticated desktop answer, not a model resolution.
const answerAsk: typeof authenticatedAnswerAsk = (app, id, body, at) => authenticatedAnswerAsk(app, id, body, at, { kind: 'desktop', strong: false })
const { passRefusal } = await import('../src/gate/background.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { bus } = await import('../src/bus.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'

const settle = async () => { for (let n = 0; n < 8; n++) await new Promise(r => setImmediate(r)) }
const stamp = Math.floor(Date.now() / 1000)
const transaction = (id: string, description = 'PRIVATE_MERCHANT_ALPHA') => ({ id, posted: stamp, amount: '-19.37', description })
async function fixture(t: any, rows = [transaction('one')]) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-review-')), app = new App({ dataDir: dir, realMac: false })
  app.financeReview.stop()
  let feed = rows, downloads = 0
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async url => {
    if (url.pathname.includes('/claim/')) return { status: 200, body: 'https://fixture:private@bridge.simplefin.org/simplefin' }
    downloads++
    return { status: 200, body: JSON.stringify({ accounts: [{ id: 'a', name: 'PRIVATE_ACCOUNT', currency: 'USD', balance: '800.12', 'balance-date': stamp, transactions: feed }] }) }
  }))
  Object.defineProperty(app, 'banking', { value: banking })
  Object.defineProperty(app, 'financeReview', { value: new FinanceReview(app), configurable: true })
  const finance = app.agents.create({ template: 'finance', provider: 'local', model: 'test', tools: ['finance', 'visuals'] })
  // These cases isolate human authority; no principal is available to consult.
  const main = app.agents.create({ template: 'main', role: 'specialist', provider: 'local', model: 'test' })
  app.db.setSetting('banking.agent', finance.id)
  banking.setAccess(finance.id, 'transactions'); banking.setAccess(main.id, 'balances')
  app.db.setSetting('proactivity', 'auto'); app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  const queued: { conversationId: string; item: QueueItem }[] = [], active = new Set<string>()
  t.mock.method(app.providers, 'config', async () => ({ apiKey: 'fixture', baseUrl: 'https://not-called.invalid' }))
  t.mock.method(app.runtime, 'enqueue', (conversationId: string, item: QueueItem) => { queued.push({ conversationId, item }); active.add(conversationId); return { runId: `run-${queued.length}`, queued: false } })
  t.mock.method(app.runtime, 'isRunning', (conversationId: string) => active.has(conversationId))
  t.mock.method(app.runtime, 'resume', () => true)
  t.mock.method(app.runtime, 'stop', (conversationId: string) => { active.delete(conversationId); return true })
  await banking.connect('simplefin', { setupToken: Buffer.from('https://bridge.simplefin.org/simplefin/claim/fixture').toString('base64') })
  t.after(async () => { active.clear(); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const ctx = (): ToolContext => ({ app, agent: app.agents.get(finance.id), conversationId: app.db.setting('banking.review.conversation', ''), runId: 'fixture', signal: new AbortController().signal, depth: 0, background: true, pass: true, tainted: true })
  const complete = async (failed = false) => { const run = queued.at(-1)!; active.delete(run.conversationId); failed ? run.item.fail?.(new Error('fixture failure')) : run.item.done?.('Listo'); await settle() }
  const refresh = async (next: typeof rows) => { feed = next; const config = app.db.setting<any>('banking.config', {}); config.connections[0].attemptedAt = null; app.db.setSetting('banking.config', config); await banking.sync(); await settle(); await app.financeReview.request(false) }
  return { app, banking, finance, main, queued, active, ctx, complete, refresh, downloads: () => downloads }
}

const { verifiedAskDecision } = await import('../src/services/ask-decisions.ts')
const { askResolve } = await import('../src/tools/proactive.ts')
const refs = (rows: any[]) => rows.map(r => ({ transactionId: r.id, expectedFingerprint: r.fingerprint }))
const options = [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }]
async function initial(f: any, choices = options) {
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const made = await f.app.financeReview.ask(f.ctx(), { transactions: refs(page.transactions), question: '¿Qué propósito tuvieron estos movimientos?', options: choices }, true)
  return { made, page }
}


for (const route of ['resolve', 'tool', 'legacy-answer'] as const) test(`unverified ${route} resolution cannot become financial confirmation`,async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA')]),{made,page}=await initial(f),row=page.transactions[0]
  if(route==='resolve')resolveAsk(f.app,made.askId,{text:'Era educación.',agentId:f.finance.id})
  else if(route==='tool')await askResolve.run({id:made.askId,respuesta:'Era educación.'},f.ctx())
  else authenticatedAnswerAsk(f.app,made.askId,{text:'Era educación.'})
  const old=getAsk(f.app.db,made.askId)
  assert.equal(verifiedAskDecision(f.app.db,made.askId),null)
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...refs([row])[0],category:'education'}],made.askId))
  assert.equal((await f.banking.view()).transactions[0].category,undefined)
  const view=await f.app.financeReview.candidates(f.ctx(),{})
  assert.equal(view.clarification!.authenticatedAnswer,null);assert.equal(view.clarification!.answer!.text,'Era educación.')
  const child=await f.app.financeReview.ask(f.ctx(),{transactions:refs([row]),question:'¿Puedes confirmar el propósito que queda pendiente?',options,followUpOf:{askId:made.askId,answerAt:old.answer!.at}},true)
  assert.equal(getAsk(f.app.db,child.askId).status,'open');assert.deepEqual(getAsk(f.app.db,made.askId),old)
  assert.equal(verifiedAskDecision(f.app.db,made.askId),null);assert.equal(verifiedAskDecision(f.app.db,child.askId),null)
})

test('legacy category choice does not enter confirmation retry or strand the producer behind a null text',async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA')]),{made}=await initial(f,[{label:'Educación',category:'education'} as any,{label:'Te explico'}])
  await f.complete();authenticatedAnswerAsk(f.app,made.askId,{option:'o1'})
  const before=f.queued.length,confirm=t.mock.method(f.banking,'confirmCategories',async()=>{throw new Error('legacy choice must never reach bank write')})
  await f.app.financeReview.request(false)
  assert.equal(f.queued.length,before+1);assert.equal(confirm.mock.callCount(),0)
  assert.equal((await f.banking.view()).transactions[0].category,undefined)
  assert.equal((await f.app.financeReview.status()).state,'reviewing')
  assert.equal(verifiedAskDecision(f.app.db,made.askId),null)
})

for(const state of ['open','answered-explain','expired'] as const)test(`current human message authorizes multiple batches from ${state}, including after restart`,async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA'),transaction('b','PRIVATE_MERCHANT_BETA')]),{made,page}=await initial(f)
  if(state==='answered-explain')answerAsk(f.app,made.askId,{option:'o1'})
  if(state==='expired')f.app.db.run("UPDATE asks SET status='expired',expires_at='2000-01-01T00:00:00Z' WHERE id=?",made.askId)
  const prior=getAsk(f.app.db,made.askId)
  const human=f.app.conversations.add(f.ctx().conversationId,{role:'user',source:'mac',content:'El primer movimiento era educación y el segundo era transporte.'})
  const ctx={...f.ctx(),background:false,pass:false,humanMessageId:human.id}
  assert.equal((await f.app.financeReview.categorize(ctx,[{...refs([page.transactions[0]])[0],category:'education'}],made.askId)).applied,1)
  const proof=verifiedAskDecision(f.app.db,made.askId)!
  assert.equal(proof.humanMessageId,human.id);assert.equal(proof.answer.text,human.content)
  if(state==='answered-explain')assert.deepEqual(getAsk(f.app.db,made.askId).answer,prior.answer)
  f.app.financeReview.stop();Object.defineProperty(f.app,'financeReview',{value:new FinanceReview(f.app),configurable:true})
  assert.equal((await f.app.financeReview.categorize(ctx,[{...refs([page.transactions[1]])[0],category:'transport'}],made.askId)).applied,1)
  assert.equal((await f.app.financeReview.status()).pending,0)
})

test('removing an authenticated receipt during encrypted commit aborts the category and preserves its binding',async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA')]),{made,page}=await initial(f),row=page.transactions[0]
  answerAsk(f.app,made.askId,{text:'Fue educación.'});assert.ok(verifiedAskDecision(f.app.db,made.askId))
  const realGet=f.app.secrets.get.bind(f.app.secrets);let n=0,entered!:()=>void,release!:()=>void
  const ready=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r)
  const secret=t.mock.method(f.app.secrets,'get',async(...args:Parameters<typeof realGet>)=>{const value=await realGet(...args);if(++n===2){entered();await held}return value})
  const pending=f.app.financeReview.categorize(f.ctx(),[{...refs([row])[0],category:'education'}],made.askId).then(value=>({value}),error=>({error}))
  await ready;f.app.db.run('DELETE FROM ask_human_answers WHERE ask_id=?',made.askId);release();const result=await pending;secret.mock.restore()
  assert.ok('error'in result);assert.equal((await f.banking.view()).transactions[0].category,undefined)
  assert.equal((await f.app.financeReview.status()).askId,made.askId);assert.equal(getAsk(f.app.db,made.askId).status,'answered')
})

test('explicit retirement of stale legacy answers is bookkeeping only and never backfills authenticated authority',async t=>{
  const rows=[transaction('a','PRIVATE_MERCHANT_ALPHA')],f=await fixture(t,rows),{made}=await initial(f)
  authenticatedAnswerAsk(f.app,made.askId,{text:'Creo que era educación.'});const prior=getAsk(f.app.db,made.askId)
  await f.complete();await f.refresh([transaction('a','PRIVATE_MERCHANT_REVISED')])
  const result=await f.app.financeReview.ask(f.ctx(),{transactions:[],question:'Revisé la respuesta antigua.',options,followUpOf:{askId:made.askId,answerAt:prior.answer!.at}},true)
  assert.ok('retired'in result&&result.retired);assert.equal(verifiedAskDecision(f.app.db,made.askId),null)
  assert.deepEqual(getAsk(f.app.db,made.askId).answer,prior.answer)
  assert.equal((await f.banking.view()).transactions[0].category,undefined)
  assert.ok(f.app.db.get('SELECT 1 FROM banking_review_answer_receipts WHERE ask_id=?',made.askId))
})

test('zero-batch choice reconciliation cannot consume its binding after its decision receipt is revoked',async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA')]),{made,page}=await initial(f,[{label:'Educación',category:'education'} as any,{label:'Te explico'}])
  await f.complete();answerAsk(f.app,made.askId,{option:'o1'});await f.banking.categorize(page.transactions[0].id,'transport')
  const coordinator=f.app.financeReview as any,real=coordinator.allCandidates.bind(coordinator)
  let calls=0,entered!:()=>void,release!:()=>void
  const ready=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r)
  const read=t.mock.method(coordinator,'allCandidates',async(...args:any[])=>{const rows=await real(...args);if(++calls===2){entered();await held}return rows})
  const pending=f.app.financeReview.request(false)
  await ready;f.app.db.run('DELETE FROM ask_human_answers WHERE ask_id=?',made.askId);release();await pending;read.mock.restore()
  assert.equal((await f.app.financeReview.status()).askId,made.askId)
  assert.equal(f.app.db.get('SELECT questions FROM banking_reviews WHERE id=?',f.app.db.setting('banking.review.current',''))!.questions,JSON.stringify([page.transactions[0].fingerprint]))
  assert.equal(f.app.db.get('SELECT 1 FROM banking_review_answer_receipts WHERE ask_id=?',made.askId),undefined)
  assert.equal((await f.banking.view()).transactions[0].category,'transport')
})

for(const erased of ['message','receipt'] as const)test(`deleting a newer human ${erased} cannot restore a superseded category button`,async t=>{
  const f=await fixture(t,[transaction('a','PRIVATE_MERCHANT_ALPHA'),transaction('b','PRIVATE_MERCHANT_ALPHA')]),{made,page}=await initial(f,[{label:'Educación',category:'education'} as any,{label:'Te explico'}])
  await f.complete();answerAsk(f.app,made.askId,{option:'o1'})
  const human=f.app.conversations.add(f.ctx().conversationId,{role:'user',source:'mac',content:'Corrijo la respuesta: los dos eran transporte, no educación.'})
  const ctx={...f.ctx(),background:false,pass:false,humanMessageId:human.id}
  assert.equal((await f.app.financeReview.categorize(ctx,[{...refs([page.transactions[0]])[0],category:'transport'}],made.askId)).applied,1)
  assert.equal(verifiedAskDecision(f.app.db,made.askId)!.humanMessageId,human.id)
  if(erased==='message')f.app.db.run('DELETE FROM messages WHERE id=?',human.id)
  else f.app.db.run('DELETE FROM ask_human_answers WHERE ask_id=? AND human_message_id=?',made.askId,human.id)
  assert.equal(verifiedAskDecision(f.app.db,made.askId),null)
  const before=f.queued.length;await f.app.financeReview.request(false)
  assert.equal(f.queued.length,before+1)
  const rows=(await f.banking.view()).transactions
  assert.equal(rows.find(t=>t.id===page.transactions[0].id)!.category,'transport')
  assert.equal(rows.find(t=>t.id===page.transactions[1].id)!.category,undefined)
  assert.equal((await f.app.financeReview.status()).askId,made.askId)
})
