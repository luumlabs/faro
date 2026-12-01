import { test } from 'node:test'
import assert from 'node:assert/strict'
import { financeFreshness } from '../src/tools/finance-freshness.ts'
import { financeTools } from '../src/tools/finance.ts'
import { timeZone } from '../src/util.ts'

test('November New York dates are EST and minute counts do not round 01:33:50 away', () => {
  const rows = [
    ['2026-11-07T06:33:50Z',5],['2026-11-07T06:34:07Z',4],['2026-11-07T06:34:59Z',3],['2026-11-07T06:35:00Z',2],['2026-11-07T06:49:50Z',1],
  ] as const
  const accounts=rows.flatMap(([balanceAt,n])=>Array.from({length:n},()=>({balanceAt})))
  const r=financeFreshness(accounts,[{syncedAt:'2026-11-07T12:23:49Z'}],'America/New_York')
  assert.equal(r.connectionSync.newest?.local,'2026-11-07 07:23:49')
  assert.equal(r.connectionSync.newest?.utcOffset,'UTC-05:00')
  assert.equal(r.accountBalances.oldest?.local,'2026-11-07 01:33:50')
  assert.equal(r.accountBalances.newest?.local,'2026-11-07 01:49:50')
  assert.deepEqual(r.accountBalances.countsByLocalMinute?.map(x=>[x.localMinute,x.count]),[
    ['2026-11-07 01:33',5],['2026-11-07 01:34',7],['2026-11-07 01:35',2],['2026-11-07 01:49',1],
  ])
  assert.equal(r.accountBalances.knownCount,15)
})

test('DST fall-back keeps repeated local minutes separate and orders by the true instant', () => {
  const r=financeFreshness([{balanceAt:'2026-11-01T06:15:00Z'},{balanceAt:'2026-11-01T05:15:50Z'}],[], 'America/New_York')
  assert.deepEqual(r.accountBalances.countsByLocalMinute,[
    {localMinute:'2026-11-01 01:15',utcOffset:'UTC-04:00',count:1},
    {localMinute:'2026-11-01 01:15',utcOffset:'UTC-05:00',count:1},
  ])
  assert.equal(r.accountBalances.oldest?.iso,'2026-11-01T05:15:50.000Z')
  assert.equal(r.accountBalances.newest?.iso,'2026-11-01T06:15:00.000Z')
})

test('DST spring-forward and non-whole-hour zones use the offset at each instant', () => {
  const spring=financeFreshness([{balanceAt:'2026-03-08T06:59:59Z'},{balanceAt:'2026-03-08T07:00:00Z'}],[], 'America/New_York')
  assert.equal(spring.accountBalances.oldest?.local,'2026-03-08 01:59:59')
  assert.equal(spring.accountBalances.newest?.local,'2026-03-08 03:00:00')
  assert.equal(spring.accountBalances.newest?.utcOffset,'UTC-04:00')
  const kathmandu=financeFreshness([],[{syncedAt:'2026-11-07T23:30:00Z'}], 'Asia/Kathmandu')
  assert.equal(kathmandu.connectionSync.newest?.local,'2026-11-08 05:15:00')
  assert.equal(kathmandu.connectionSync.newest?.utcOffset,'UTC+05:45')
})

test('absent, ambiguous and invalid dates remain unknown, with separate counts', () => {
  const r=financeFreshness([{}, {balanceAt:null},{balanceAt:''},{balanceAt:'2026-11-07'},{balanceAt:'2026-11-07T01:34:00'},{balanceAt:'2026-02-30T00:00:00Z'},{balanceAt:'nonsense'}],[{syncedAt:null}], 'UTC')
  assert.equal(r.accountBalances.knownCount,0);assert.equal(r.accountBalances.missingCount,3);assert.equal(r.accountBalances.invalidCount,4)
  assert.equal(r.accountBalances.oldest,null);assert.equal(r.accountBalances.newest,null)
  assert.deepEqual(r.accountBalances.countsByLocalMinute,[])
  assert.equal(r.connectionSync.oldest,null);assert.equal(r.connectionSync.missingCount,1)
  const empty=financeFreshness([],[],'UTC');assert.equal(empty.connectionSync.totalCount,0)
})

test('different connection timestamps expose a range; invalid zone fallback is explicit', () => {
  const r=financeFreshness([],[{syncedAt:'2026-11-07T09:00:00-05:00'},{syncedAt:'2026-11-07T12:00:00Z'},{}], 'Not/A_TimeZone')
  assert.equal(r.timeZone,'UTC');assert.equal(r.timeZoneFallback,true)
  assert.equal(r.connectionSync.oldest?.iso,'2026-11-07T12:00:00.000Z')
  assert.equal(r.connectionSync.newest?.iso,'2026-11-07T14:00:00.000Z')
  assert.equal(r.connectionSync.missingCount,1)
})

test('finance tool adds metadata after the same permission check without changing source data or syncing', async () => {
  const data={accounts:[{id:'synthetic-id',name:'Synthetic private name',currency:'USD',balance:123,balanceAt:'2026-11-07T06:33:50+00:00'}],connections:[{provider:'test',syncedAt:'2026-11-07T12:23:49Z',error:null}]}
  const before=JSON.stringify(data), calls:unknown[][]=[]
  const ctx:any={agent:{id:'a'},task:{chain:['parent']},app:{banking:{enabled:()=>true,forAgent:async(...args:unknown[])=>{calls.push(args);return data},sync:()=>{throw new Error('must not sync')}}}}
  const tool=financeTools.find(t=>t.name==='finance_accounts')!
  const result=await tool.run({},ctx),out=JSON.parse(result.content)
  assert.deepEqual(calls,[['a','balances',['parent']]])
  assert.equal(JSON.stringify(data),before);assert.deepEqual(out.accounts,data.accounts);assert.deepEqual(out.connections,data.connections)
  assert.equal(out.freshness.timeZone,new Intl.DateTimeFormat('en-CA',{timeZone:timeZone()}).resolvedOptions().timeZone)
  assert.doesNotMatch(JSON.stringify(out.freshness),/synthetic-id|Synthetic private name|USD|"balance":/)
  assert.equal(result.tainted,true)
  ctx.app.banking.forAgent=async()=>{throw new Error('Access revoked')}
  await assert.rejects(tool.run({},ctx),/Access revoked/)
})
