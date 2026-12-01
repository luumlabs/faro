import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { bankCarried, carryBank } = await import('../src/services/bank-context.ts')
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-bank-boundary-')), app = new App({dataDir:dir})
  t.after(async () => { await app.stop(); rmSync(dir,{recursive:true,force:true}) })
  const main = app.agents.create({template:'main',role:'main',provider:'local',model:'test'})
  const specialist = app.agents.create({template:'finance',provider:'local',model:'test'})
  return {app,main,specialist}
}

// A memory an agent learned that she opened to all her agents, as it is stored (nothing opens one any more).
const openToAll = (app:any,memoryId:string) => {
  app.db.run("UPDATE memories SET agent_id = NULL, audience = NULL, learned_by = COALESCE(learned_by, agent_id), sensitivity = 'normal', sensitive_category = NULL WHERE id = ?",memoryId)
  return app.memory.get(memoryId)
}

test('financial memory and episodes cannot bypass bank grants, even if labelled non-sensitive and shared', async t => {
  const {app,main,specialist} = fixture(t)
  // Learned in a conversation that read her movements: it carries them (services/bank-context.ts).
  const read = app.conversations.create(specialist.id)
  carryBank(app.db,read.id,2)
  const m = app.memory.remember({content:'Su saldo disponible es de 1234 dólares.',agentId:null,learnedBy:specialist.id,origin:'stated',sensitive:false,source:read.id})
  assert.equal(m.agentId,specialist.id)
  assert.equal(m.bank,2)
  const shared = openToAll(app,m.id)
  assert.equal(app.memory.canSee(main.id,shared,{clean:true}),false)
  assert.equal(app.memory.list({agentId:main.id}).some(x=>x.id===m.id),false)
  assert.equal(app.memory.mayKnowEpisode(main.id,{sensitive:false,sensitiveCategory:null,agentId:specialist.id,conversationId:read.id},true),false)
  // What was learned where nothing of the bank was read carries nothing, whoever learned it.
  const clean = app.conversations.create(specialist.id)
  assert.equal(app.memory.mayKnowEpisode(main.id,{sensitive:false,sensitiveCategory:null,agentId:specialist.id,conversationId:clean.id},true),true)
  app.banking.setAccess(main.id,'balances')
  assert.equal(app.memory.canSee(main.id,shared,{clean:true}),false)
  app.banking.setAccess(main.id,'transactions')
  assert.equal(app.memory.canSee(main.id,shared,{clean:true}),true)
  app.banking.setAccess(main.id,'none')
  assert.equal(app.memory.canSee(main.id,shared,{clean:true}),false)
})

test('native finance tool availability is default-deny and never falls back to Actual after activation', t => {
  const {app,specialist} = fixture(t)
  app.banking.setAccess(specialist.id,'none')
  assert.equal(app.banking.enabled(),true)
  assert.equal(app.banking.configured(),false)
  assert.equal(toolsFor(app,specialist).some(t=>t.group==='finance'),false)
  app.banking.setAccess(specialist.id,'balances')
  const names = toolsFor(app,specialist).map(t=>t.name)
  assert.ok(names.includes('finance_accounts'))
  assert.ok(!names.includes('finance_transactions'))
  assert.ok(!names.some(n=>n.startsWith('actual_')))
})

test('reading permitted financial memory keeps its label on what is written from there', async t => {
  const {app,main,specialist} = fixture(t)
  const third = app.agents.create({template:'researcher',provider:'local',model:'test'})
  app.banking.setAccess(main.id,'transactions')
  app.banking.setAccess(specialist.id,'transactions')
  const read = app.conversations.create(specialist.id)
  carryBank(app.db,read.id,2)
  const memory = app.memory.remember({content:'El banco confirmó 5678 dólares en la cuenta principal.',agentId:specialist.id,learnedBy:specialist.id,origin:'stated',source:read.id})
  openToAll(app,memory.id)
  assert.ok(app.memory.list({agentId:main.id}).some(m=>m.id===memory.id))
  assert.ok(!app.memory.list({agentId:third.id}).some(m=>m.id===memory.id))
  // Reading it marks no agent: the conversation that reads it carries it, and what it writes from there.
  assert.equal(app.db.setting('banking.exposure',null),null)
  const chat = app.conversations.create(main.id)
  carryBank(app.db,chat.id,app.memory.bankOf([memory.id]))
  assert.equal(bankCarried(app.db,chat.id),2)
  assert.equal(app.broker.route(main,third,'task',bankCarried(app.db,chat.id)).ok,false)
  assert.equal(app.broker.route(main,third,'task',bankCarried(app.db,app.conversations.create(main.id).id)).ok,true)
  const derived = app.memory.remember({content:'Los ahorros permiten cubrir tres meses de gastos.',learnedBy:main.id,agentId:null,origin:'inferred',source:`reflection:${chat.id}`})
  assert.equal(derived.agentId,main.id)
  assert.equal(derived.bank,2)
  assert.ok(!app.memory.list({agentId:third.id}).some(m=>m.id===derived.id))
  // Its words stay with the model that conversation thinks with, never a separate utility model.
  app.db.setSetting('memory.model',{provider:'openai',model:'different-utility'})
  app.db.run("UPDATE agents SET provider = 'anthropic' WHERE id = ?",main.id)
  const remote = app.agents.get(main.id)
  const used: string[] = []
  t.mock.method(app.providers,'config',async () => ({}))
  t.mock.method(app.providers,'get',(id:string) => { used.push(id); return { async *chat() { yield { type:'done', finishReason:'stop', usage:{input:1,output:1,cachedInput:0}, message:{role:'assistant',content:'Un título'} } } } as any })
  await app.reflection.side(remote,'Pon título','Texto',chat.id)
  await app.reflection.side(remote,'Pon título','Texto',app.conversations.create(main.id).id)
  assert.deepEqual(used,['anthropic','openai'])
})

test('a failed provider probe preserves the working key; redirects and cross-origin reuse are rejected', async t => {
  const {app} = fixture(t)
  await app.providers.configure('openai',{apiKey:'qa-working',enabled:true})
  let calls = 0
  t.mock.method(globalThis,'fetch',async (_url:any, options:any) => {
    calls++; assert.equal(options.redirect,'error')
    return new Response(JSON.stringify({error:'invalid-key'}),{status:401})
  })
  await assert.rejects(app.providers.connect('openai',{apiKey:'qa-invalid'}),/rechazó la clave/)
  assert.equal((await app.providers.config('openai')).apiKey,'qa-working')
  await assert.rejects(app.providers.connect('openai',{baseUrl:'https://different.example/v1'}),/clave nueva/)
  await assert.rejects(app.providers.connect('openai',{apiKey:'qa-invalid',baseUrl:'http://remote.example/v1'}),/HTTPS/)
  assert.equal(calls,1)
})
