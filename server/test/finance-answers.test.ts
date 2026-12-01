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
const { answerAsk: authenticatedAnswerAsk, getAsk } = await import('../src/services/attention.ts')
// These fixtures represent a real authenticated desktop answer, not a model resolution.
const answerAsk: typeof authenticatedAnswerAsk = (app, id, body, at) => authenticatedAnswerAsk(app, id, body, at, { kind: 'desktop', strong: false })
const { passRefusal } = await import('../src/gate/background.ts')
const { financeTools } = await import('../src/tools/finance.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { bus } = await import('../src/bus.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
import type { ToolContext } from '../src/tools/types.ts'
import type { QueueItem } from '../src/agents/runtime.ts'

// The search without Venice paces itself (tools/web.ts duck); these tests answer it themselves and do not wait.
const { duck: searchPace } = await import('../src/tools/web.ts')
searchPace.gapMs = 0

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
  // These cases isolate answer/follow-up authority; no principal is available to consult.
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


const refs = (rows: any[]) => rows.map(r => ({ transactionId: r.id, expectedFingerprint: r.fingerprint }))
const options = [{ label: 'Te explico' }, { label: 'Lo revisamos juntos' }]
const follow = (f: any, askId: string) => ({ askId, answerAt: getAsk(f.app.db, askId).answer!.at })
const evidence = { kind: 'merchant', merchant: 'Nebula Apothecary LLC', sourceUrl: 'https://nebula.example/about', summary: 'The public website identifies its specialist pharmacy business.' }
async function initial(f: any) {
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {})
  const made = await f.app.financeReview.ask(f.ctx(), { transactions: refs(page.transactions), question: '¿Qué eran los movimientos de este grupo?', options }, true)
  return { made, page }
}

test('partial explanation creates only the unresolved follow-up and never releases automatic authority', async t => {
  const f = await fixture(t, [transaction('a', 'Nebula Apothecary LLC'), transaction('b', 'Nebula Apothecary LLC')])
  const { made, page } = await initial(f), [a,b] = page.transactions
  answerAsk(f.app, made.askId, { text: 'El primero era educación; el segundo todavía no lo recuerdo.' })
  const original = getAsk(f.app.db, made.askId)
  assert.equal((await f.app.financeReview.categorize(f.ctx(), [{ ...refs([a])[0], category: 'education' }], made.askId)).applied, 1)
  const tool = financeTools.find(t => t.name === 'finance_ask')!
  const old = await tool.run({ transactions: refs([b]), question: '¿Para qué fue el segundo?', options }, f.ctx())
  assert.equal(old.endTurn, false); assert.equal(JSON.parse(old.content).followUpRequired.askId, made.askId)
  const next = { transactions: refs([b]), question: '¿Para qué fue únicamente el segundo movimiento?', options, followUpOf: follow(f,made.askId) }
  const result = await tool.run(next, f.ctx()), child = JSON.parse(result.content)
  assert.equal(result.endTurn,true); assert.equal(child.existing,false); assert.equal(child.status,'open')
  assert.deepEqual(getAsk(f.app.db,made.askId),original)
  assert.equal((await f.app.financeReview.status()).questions,1)
  f.app.financeReview.recordResearch(f.ctx(), b.fingerprint, evidence.merchant, evidence.sourceUrl)
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...refs([b])[0],category:'health',evidence}]), /explicación humana/)
  answerAsk(f.app,child.askId,{text:'El segundo era un gasto de salud.'})
  assert.equal((await f.app.financeReview.categorize(f.ctx(),[{...refs([b])[0],category:'health'}],child.askId)).applied,1)
  assert.equal((await f.app.financeReview.status()).pending,0)
  assert.equal((await f.app.financeReview.status()).askId,null)
  assert.deepEqual(getAsk(f.app.db,made.askId),original)
})

test('non-category replies support multiple generations and concurrent retries create a single child', async t => {
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC')]); const {made,page}=await initial(f)
  answerAsk(f.app,made.askId,{option:'o1'})
  const request={transactions:refs(page.transactions),question:'¿Qué compraste exactamente en ese movimiento?',options,followUpOf:follow(f,made.askId)}
  const results=await Promise.all([f.app.financeReview.ask(f.ctx(),request,true),f.app.financeReview.ask(f.ctx(),request,true)])
  assert.equal(results[0].askId,results[1].askId);assert.equal(f.app.db.all('SELECT * FROM asks').length,2)
  const child=results[0].askId;answerAsk(f.app,child,{option:'o1'})
  const grand=await f.app.financeReview.ask(f.ctx(),{...request,question:'Indícame el propósito pendiente de esa compra.',followUpOf:follow(f,child)},true)
  assert.notEqual(grand.askId,child);assert.equal(f.app.db.all('SELECT * FROM ask_followups').length,2)
  assert.equal(getAsk(f.app.db,made.askId).status,'answered');assert.equal(getAsk(f.app.db,child).status,'answered')
  await f.complete(); const count=f.queued.length
  for(let i=0;i<4;i++) await f.app.financeReview.request(false)
  assert.equal(f.queued.length,count);assert.equal((await f.app.financeReview.status()).state,'needs_input')
})

test('explicit review retires stale fingerprints without applying the old answer to new bank data', async t => {
  const rows=[transaction('a','Nebula Apothecary LLC')],f=await fixture(t,rows)
  const {made,page}=await initial(f);answerAsk(f.app,made.askId,{text:'Creo que era educación, debo revisar.'})
  const original=getAsk(f.app.db,made.askId);await f.complete()
  await f.refresh([transaction('a','Nebula Apothecary LLC revised')])
  const current=await f.app.financeReview.candidates(f.ctx(),{})
  assert.notEqual(current.transactions[0].fingerprint,page.transactions[0].fingerprint)
  const tool=financeTools.find(t=>t.name==='finance_ask')!
  const r=await tool.run({transactions:[],question:'Revisé la respuesta anterior.',options,followUpOf:follow(f,made.askId)},f.ctx())
  assert.equal(r.endTurn,false);assert.equal(JSON.parse(r.content).retired,true)
  assert.equal((await f.app.financeReview.status()).askId,null)
  assert.equal((await f.app.financeReview.status()).pending,1)
  assert.equal(f.app.db.all('SELECT * FROM asks').length,1);assert.deepEqual(getAsk(f.app.db,made.askId),original)
  assert.equal((await f.banking.view()).transactions[0].category,undefined)
  f.app.financeReview.stop();Object.defineProperty(f.app,'financeReview',{value:new FinanceReview(f.app),configurable:true})
  const nextPage=await f.app.financeReview.candidates(f.ctx(),{})
  const next=await f.app.financeReview.ask(f.ctx(),{transactions:refs(nextPage.transactions),question:original.question,options},true)
  assert.notEqual(next.askId,made.askId);assert.equal(getAsk(f.app.db,next.askId).status,'open')
  assert.equal(f.app.db.all('SELECT * FROM ask_followups').length,0,'new fingerprints form an independent scope, not an invented child')
  assert.equal((await f.banking.view()).transactions[0].category,undefined)
})

test('manual decisions narrow follow-up scope and stale revision, expansion or omission never rotate a binding', async t => {
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC'),transaction('b','Nebula Apothecary LLC'),transaction('c','Nebula Apothecary LLC')])
  await f.app.financeReview.configure(true);const page=await f.app.financeReview.candidates(f.ctx(),{}),[a,b,c]=page.transactions
  const made=await f.app.financeReview.ask(f.ctx(),{transactions:refs([a,b]),question:'¿Qué eran estos dos cargos?',options},true)
  answerAsk(f.app,made.askId,{text:'Necesito revisar ambos propósitos.'})
  const request={transactions:refs([a,b]),question:'¿Puedes aclarar los propósitos que siguen pendientes?',options,followUpOf:follow(f,made.askId)}
  await assert.rejects(f.app.financeReview.ask(f.ctx(),{...request,followUpOf:{...request.followUpOf,answerAt:'2000-01-01T00:00:00Z'}},true))
  await assert.rejects(f.app.financeReview.ask(f.ctx(),{...request,transactions:refs([a,b,c])},true))
  await assert.rejects(f.app.financeReview.ask(f.ctx(),{...request,transactions:refs([a])},true))
  assert.equal((await f.app.financeReview.status()).askId,made.askId);assert.equal(f.app.db.all('SELECT * FROM asks').length,1)
  await f.banking.categorize(a.id,'education')
  const child=await f.app.financeReview.ask(f.ctx(),{...request,transactions:refs([b])},true)
  assert.notEqual(child.askId,made.askId);assert.equal((await f.app.financeReview.status()).questions,1)
  assert.equal((await f.banking.view()).transactions.find(t=>t.id===a.id)!.category,'education')
})

test('an old human confirmation cannot commit or overwrite a follow-up created during its encrypted write await', async t => {
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC')]);const {made,page}=await initial(f),row=page.transactions[0]
  answerAsk(f.app,made.askId,{text:'Creo que fue salud, pero no estoy segura.'})
  const original=getAsk(f.app.db,made.askId),get=f.app.secrets.get.bind(f.app.secrets)
  let entered!:()=>void,release!:()=>void,reads=0
  const ready=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r)
  const secret=t.mock.method(f.app.secrets,'get',async(...a:Parameters<typeof get>)=>{const v=await get(...a);if(++reads===2){entered();await held}return v})
  const pending=f.app.financeReview.categorize(f.ctx(),[{...refs([row])[0],category:'health'}],made.askId).then(value=>({value}),error=>({error}))
  await ready
  const child=await f.app.financeReview.ask(f.ctx(),{transactions:refs([row]),question:'¿Puedes precisar el propósito que queda sin confirmar?',options,followUpOf:follow(f,made.askId)},true)
  release();const result=await pending;secret.mock.restore()
  assert.ok('error'in result);assert.equal((await f.banking.view()).transactions[0].category,undefined)
  assert.equal((await f.app.financeReview.status()).askId,child.askId);assert.equal((await f.app.financeReview.status()).questions,1)
  assert.deepEqual(getAsk(f.app.db,made.askId),original)
})

test('follow-up hold survives producer restart, snapshot changes and predecessor deletion', async t=>{
  const rows=[transaction('a','Nebula Apothecary LLC')],f=await fixture(t,rows),{made,page}=await initial(f),row=page.transactions[0]
  answerAsk(f.app,made.askId,{option:'o1'})
  const child=await f.app.financeReview.ask(f.ctx(),{transactions:refs([row]),question:'¿Cuál fue el propósito concreto del cargo?',options,followUpOf:follow(f,made.askId)},true)
  await f.complete();f.app.financeReview.stop();Object.defineProperty(f.app,'financeReview',{value:new FinanceReview(f.app),configurable:true})
  await f.refresh([...rows,transaction('unrelated','PRIVATE_MERCHANT_NEW')]);assert.equal((await f.app.financeReview.status()).askId,child.askId)
  f.app.db.run('DELETE FROM asks WHERE id = ?',made.askId)
  assert.equal(f.app.db.get('SELECT previous_ask_id FROM ask_followups WHERE ask_id = ?',child.askId)!.previous_ask_id,null)
  f.app.financeReview.recordResearch(f.ctx(),row.fingerprint,evidence.merchant,evidence.sourceUrl)
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...refs([row])[0],category:'health',evidence}]),/explicación humana/)
  f.banking.setAccess(f.finance.id,'balances')
  await assert.rejects(f.app.financeReview.ask(f.ctx(),{transactions:refs([row]),question:'Otra pregunta.',options,followUpOf:{askId:made.askId,answerAt:'2000-01-01T00:00:00Z'}},true))
})

test('merchant tool returns exact scoped receipt without weakening name, URL or cross-movement checks', async t=>{
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC'),transaction('b','Nebula Apothecary LLC')]);await f.app.financeReview.configure(true)
  const page=await f.app.financeReview.candidates(f.ctx(),{}),[a,b]=page.transactions
  t.mock.method(globalThis,'fetch',async()=>new Response('<a class="result__a" href="https://nebula.example/about">Nebula</a><a class="result__snippet">A specialist pharmacy.</a>'))
  const tool=financeTools.find(t=>t.name==='finance_merchant_search')!,result=await tool.run({transactionId:a.id,merchant:evidence.merchant},f.ctx())
  const receipt=JSON.parse(result.content.slice(result.content.lastIndexOf('\n')+1))
  assert.equal(result.tainted,true);assert.equal(receipt.transactionId,a.id);assert.equal(receipt.expectedFingerprint,a.fingerprint);assert.equal(receipt.merchant,evidence.merchant)
  assert.deepEqual(receipt.sourceUrls,[evidence.sourceUrl])
  const decision={...refs([a])[0],category:'health' as const,evidence}
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...decision,evidence:{...evidence,merchant:'Nebula Apothecary'}}]))
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...decision,evidence:{...evidence,sourceUrl:evidence.sourceUrl+'/'}}]))
  await assert.rejects(f.app.financeReview.categorize(f.ctx(),[{...decision,...refs([b])[0]}]))
  assert.equal((await f.app.financeReview.categorize(f.ctx(),[decision])).applied,1)
})


test('a banking revision changed during candidate reads aborts follow-up creation atomically',async t=>{
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC')]),{made,page}=await initial(f),row=page.transactions[0]
  answerAsk(f.app,made.askId,{text:'Debo revisar el propósito.'})
  const real=f.banking.reviewCandidates.bind(f.banking)
  let entered!:()=>void,release!:()=>void
  const ready=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r)
  const read=t.mock.method(f.banking,'reviewCandidates',async(...args:Parameters<typeof real>)=>{const page=await real(...args);entered();await held;return page})
  const pending=f.app.financeReview.ask(f.ctx(),{transactions:refs([row]),question:'¿Qué finalidad tenía ese cargo?',options,followUpOf:follow(f,made.askId)},true).then(value=>({value}),error=>({error}))
  await ready;await f.banking.categorize(row.id,'education');release();const result=await pending;read.mock.restore()
  assert.ok('error'in result);assert.equal((await f.app.financeReview.status()).askId,made.askId)
  assert.equal(f.app.db.all('SELECT * FROM asks').length,1);assert.equal(f.app.db.all('SELECT * FROM ask_followups').length,0)
  assert.equal((await f.banking.view()).transactions[0].category,'education')
})

test('the ordinary attention API still deduplicates a reviewed financial question',async t=>{
  const {createAsk}=await import('../src/services/attention.ts')
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC')]),{made,page}=await initial(f)
  answerAsk(f.app,made.askId,{text:'Fue educación.'})
  await f.app.financeReview.categorize(f.ctx(),[{...refs(page.transactions)[0],category:'education'}],made.askId)
  const ask=getAsk(f.app.db,made.askId)
  assert.throws(()=>createAsk(f.app,{agentId:f.finance.id,conversationId:f.ctx().conversationId,originConversationId:f.ctx().conversationId,question:ask.question,options:[{label:'Sí',then:'Revisar'},{label:'No',then:'Esperar'}],tainted:true,origin:'background',foreground:false}),/Ya te respondió/)
})

test('empty retirement is idempotent for concurrent or later retries and never retires a new binding',async t=>{
  const f=await fixture(t,[transaction('a','Nebula Apothecary LLC')]),{made,page}=await initial(f)
  answerAsk(f.app,made.askId,{text:'No recuerdo el propósito; lo revisaré.'})
  await f.banking.categorize(page.transactions[0].id,'education')
  const request={transactions:[],question:'Revisé la respuesta pendiente.',options,followUpOf:follow(f,made.askId)}
  const results=await Promise.all([f.app.financeReview.ask(f.ctx(),request,true),f.app.financeReview.ask(f.ctx(),request,true)])
  assert.ok(results.every(r=>'retired'in r&&r.retired));assert.equal(f.app.db.all('SELECT * FROM asks').length,1)
  const retry=await f.app.financeReview.ask(f.ctx(),request,true);assert.ok('retired'in retry&&retry.retired)
  await f.complete();await f.refresh([transaction('new','Nebula Apothecary LLC')])
  const nextPage=await f.app.financeReview.candidates(f.ctx(),{}),child=await f.app.financeReview.ask(f.ctx(),{transactions:refs(nextPage.transactions),question:'¿Qué propósito tuvo el movimiento nuevo?',options},true)
  await assert.rejects(f.app.financeReview.ask(f.ctx(),request,true))
  assert.equal((await f.app.financeReview.status()).askId,child.askId);assert.equal(getAsk(f.app.db,child.askId).status,'open')
})

for (const blank of ['', ' \t\n ']) test(`a new examined clarification accepts an entirely blank optional follow-up after retiring an old answer (${JSON.stringify(blank)})`, async t => {
  const f = await fixture(t, [transaction('old', 'Nebula Apothecary LLC')]), { made, page } = await initial(f)
  answerAsk(f.app, made.askId, { text: 'No recuerdo el propósito; lo revisaré.' })
  const original = getAsk(f.app.db, made.askId)
  await f.banking.categorize(page.transactions[0]!.id, 'education')
  await f.app.financeReview.ask(f.ctx(), { transactions: [], question: 'Revisé la respuesta pendiente.', options, followUpOf: follow(f, made.askId) }, true)
  await f.complete(); await f.refresh(Array.from({ length: 7 }, (_, i) => transaction(`new-${i}`, 'PRIVATE_UNKNOWN_NEW')))
  const nextPage = await f.app.financeReview.candidates(f.ctx(), {}), tool = financeTools.find(t => t.name === 'finance_ask')!
  const request = { transactions: refs(nextPage.transactions), question: '¿Qué propósito tuvieron estos movimientos nuevos?', options, followUpOf: { askId: blank, answerAt: blank } }
  const response = await tool.run(request, f.ctx()), result = JSON.parse(response.content)
  assert.equal(result.error, undefined); assert.equal(result.status, 'open'); assert.equal(response.endTurn, true)
  assert.notEqual(result.askId, made.askId); assert.equal(result.existing, false)
  const status = await f.app.financeReview.status()
  assert.equal(status.questions, 7); assert.equal(status.pending, 7); assert.equal(status.classified, 1, 'only the old manual category remains')
  assert.deepEqual(getAsk(f.app.db, made.askId), original)
  const again = JSON.parse((await tool.run(request, f.ctx())).content)
  assert.equal(again.askId, result.askId); assert.equal(again.existing, true)
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 2)
})

test('blank follow-up never bypasses an answered binding or creates confirmation authority', async t => {
  const f = await fixture(t), { made, page } = await initial(f)
  answerAsk(f.app, made.askId, { text: 'Lo explico después.' })
  const original = getAsk(f.app.db, made.askId), tool = financeTools.find(t => t.name === 'finance_ask')!
  const result = await tool.run({ transactions: refs(page.transactions), question: 'Una pregunta nueva.', options, followUpOf: { askId: '', answerAt: '' } }, f.ctx())
  const body = JSON.parse(result.content)
  assert.equal(body.askId, made.askId); assert.equal(body.followUpRequired.askId, made.askId); assert.equal(result.endTurn, false)
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 1); assert.deepEqual(getAsk(f.app.db, made.askId), original)
  assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('partially filled, malformed or wrong nonempty follow-ups remain rejected without changing any binding', async t => {
  const f = await fixture(t), { made, page } = await initial(f)
  answerAsk(f.app, made.askId, { text: 'Lo explico después.' })
  const original = getAsk(f.app.db, made.askId), current = follow(f, made.askId)
  for (const bad of [null, false, 0, '', [], { askId: '', answerAt: current.answerAt }, { askId: current.askId, answerAt: '' }, { askId: '' }, { answerAt: '' }, {}, { askId: null, answerAt: '' }, { askId: '', answerAt: 0 }, { askId: '', answerAt: '', force: true }, { ...current, force: true }, { askId: 'unrelated', answerAt: current.answerAt }, { askId: current.askId, answerAt: '2000-01-01T00:00:00Z' }]) {
    await assert.rejects(f.app.financeReview.ask(f.ctx(), { transactions: refs(page.transactions), question: 'Otra pregunta.', options, followUpOf: bad as any }, true))
    assert.equal((await f.app.financeReview.status()).askId, made.askId); assert.deepEqual(getAsk(f.app.db, made.askId), original)
  }
  const rejected = JSON.parse((await financeTools.find(t => t.name === 'finance_ask')!.run({ transactions: refs(page.transactions), question: 'Otra pregunta.', options, followUpOf: { askId: made.askId, answerAt: '' } }, f.ctx())).content)
  assert.equal(rejected.error, 'invalid_clarification_request'); assert.equal(rejected.recovery.tool, 'finance_ask')
  assert.match(rejected.recovery.followUpOf, /omite followUpOf/)
  assert.doesNotMatch(JSON.stringify(rejected.recovery), /finance_categorize|finance_confirm_categories/)
  assert.equal(f.app.db.all('SELECT * FROM asks').length, 1); assert.equal((await f.app.financeReview.status()).classified, 0)
})

test('Runtime cannot treat defined invalid follow-up values as an omitted reference for a new question', async t => {
  const f = await fixture(t, Array.from({ length: 7 }, (_, i) => transaction(`invalid-follow-${i}`, 'AMAZON')))
  await f.app.financeReview.configure(true)
  const page = await f.app.financeReview.candidates(f.ctx(), {}), tool = financeTools.find(t => t.name === 'finance_ask')!
  for (const followUpOf of [null, false, 0, '', [], {}, { askId: '', answerAt: '', force: true }]) {
    const args = { transactions: refs(page.transactions), question: '¿Qué compraste en estos movimientos?', options, followUpOf }
    const result = await (f.app.runtime as any).execute({ id: 'invalid-follow', name: 'finance_ask', arguments: JSON.stringify(args) }, [tool], f.ctx())
    const body = JSON.parse(result.content)
    assert.equal(body.ok, false); assert.equal(body.error, 'invalid_clarification_request'); assert.equal(body.recovery.tool, 'finance_ask')
    assert.equal(result.endTurn, false); assert.equal((await f.app.financeReview.status()).askId, null)
    assert.equal(f.app.db.all('SELECT * FROM asks').length, 0); assert.equal((await f.app.financeReview.status()).classified, 0)
  }
})

test('actual Runtime closes a budget-limited Finance pass with its own question tool and blank optional JSON', async t => {
  const f = await fixture(t, Array.from({ length: 7 }, (_, i) => transaction(`runtime-ask-${i}`, 'AMAZON')))
  for (const name of ['enqueue', 'isRunning', 'resume', 'stop'] as const) (f.app.runtime[name] as any).mock.restore()
  const { PROVIDERS } = await import('../src/providers/catalog.ts')
  const id = 'finance-ask-closing-fixture', closing: string[] = [], errors: string[] = []
  let step = 0
  PROVIDERS.push({ id, label: 'Fixture', auth: 'none', defaultBaseUrl: 'https://not-called.invalid', description: '', cacheStrategy: '',
    async models() { return [{ id: 'm', tools: true }] }, async *chat(req: any) {
      const note = req.messages.find((m: any) => m.role === 'user' && m.content.includes('Te quedan dos pasos'))?.content
      if (note) closing.push(note)
      const last = [...req.messages].reverse().find((m: any) => m.role === 'tool')
      if (last && JSON.parse(last.content).error) errors.push(JSON.parse(last.content).error)
      const call = step === 0 ? { name: 'finance_review_candidates', arguments: '{}' } : step === 1 ? { name: 'finance_ask', arguments: JSON.stringify({ transactions: refs(JSON.parse(last.content).transactions), question: '¿Qué compraste en estos movimientos?', options, followUpOf: { askId: '', answerAt: '' } }) } : null
      step++
      yield { type: 'done', usage: { input: 250001, output: 10, cachedInput: 0 }, finishReason: call ? 'tool_calls' : 'stop', message: { role: 'assistant', content: call ? '' : 'Queda una aclaración pendiente.', ...(call ? { toolCalls: [{ id: `close-${step}`, ...call }] } : {}) } } as any
    } })
  t.after(() => { const at = PROVIDERS.findIndex(p => p.id === id); if (at >= 0) PROVIDERS.splice(at, 1) })
  f.app.agents.update(f.finance.id, { provider: id, model: 'm' }); f.app.db.setSetting('memory.reflectDelayMs', 3600000); f.app.db.setSetting('skills.reviewDelayMs', 3600000)
  await f.app.financeReview.configure(true)
  const until = Date.now() + 5000
  while (f.app.runtime.isRunning(f.ctx().conversationId) && Date.now() < until) await new Promise(r => setTimeout(r, 5))
  assert.equal(f.app.runtime.isRunning(f.ctx().conversationId), false); await settle()
  assert.ok(closing.length); assert.match(closing[0]!, /finance_ask/); assert.match(closing[0]!, /omite followUpOf/)
  assert.doesNotMatch(closing[0]!, /notify_user|ask_person|plan_check/); assert.deepEqual(errors, [])
  const state = await f.app.financeReview.status()
  assert.equal(state.questions, 7); assert.equal(state.classified, 0); assert.equal(state.pending, 7); assert.equal(state.state, 'needs_input')
  assert.equal(getAsk(f.app.db, state.askId!).status, 'open')
  for (const blocked of ['notify_user', 'ask_person', 'plan_check']) assert.ok(f.app.financeReview.toolRefusal(blocked, f.ctx()))
})
