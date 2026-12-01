import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Db } from '../src/db.ts'
import { McpHub } from '../src/services/mcp.ts'
import { keylessLaunch, uvxTool } from '../src/services/connector-keys.ts'
import { frozenResolution, PINS_FROZEN_AT } from '../src/services/pins.ts'
import { toolsFor, moneyConnector } from '../src/tools/registry.ts'
import researched from '../src/services/connectors.json' with { type: 'json' }

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const weather = (await import(pathToFileURL(join(import.meta.dirname, '../plugins/clima/pronostico.mjs')).href)).default
const delay = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(fn: () => boolean) { for (let i = 0; i < 500; i++) { if (fn()) return; await delay(10) } assert.fail('fixture timed out') }
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-a4-connectors-')), db = new Db(dir), map = new Map<string,string>()
  const secrets = { get: async (k: string) => map.get(k) ?? null, set: async (k: string,v: string) => { map.set(k,v) }, delete: async (k: string) => { map.delete(k) } }
  const runtimes = { dataDir: dir, command: async (command: string,args: string[]) => ({ command,args }), resolve: async () => 'fake-installer', path: () => `${dirname(process.execPath)}:/usr/bin:/bin` }
  const hub = new McpHub(db,secrets as any,runtimes as any)
  assert.equal((hub as any).dataDir(),dir, 'fixtures may never fall back to the user data directory')
  const cleanups: (()=>Promise<unknown>)[]=[]
  hub.retryMs = [1e9]
  t.after(async () => { for(const cleanup of cleanups) await cleanup(); await hub.closeAll(); db.close(); rmSync(dir,{recursive:true,force:true}) })
  return {dir,db,map,secrets,hub,cleanups}
}
const SERVER = `let b='';process.stdin.on('data',d=>{b+=d;for(let n;(n=b.indexOf('\\n'))>=0;){const m=JSON.parse(b.slice(0,n));b=b.slice(n+1);const r=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:m.method==='tools/list'?{tools:[{name:'probe',inputSchema:{type:'object'}}]}:undefined;if(r)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n')}})`
function install(dir: string) {
  const pkg=join(dir,'node_modules','fixture')
  mkdirSync(pkg,{recursive:true})
  writeFileSync(join(dir,'package.json'),JSON.stringify({private:true,dependencies:{fixture:'1.0.0'}}))
  writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'fixture',bin:'main.cjs'}))
  writeFileSync(join(pkg,'main.cjs'),SERVER)
}

test('C038: long plugin names receive distinct callable aliases, including a suffix-shaped third name', async t => {
  const dir=mkdtempSync(join(tmpdir(),'faro-a4-plugin-')),app=new App({dataDir:dir,realMac:false})
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true})})
  const plugin=await app.plugins.write({name:'resumen-de-gastos-del-mes-de-enero',description:'fixture',createdBy:'user',tools:[
    {name:'obtener_resumen_semanal_de_gastos',description:'first',risk:0,code:"export default () => 'fixture first'"},
    {name:'obtener_resumen_semanal_de_ingresos',description:'second',risk:0,code:"export default () => 'fixture second'"},
    {name:'obtener_resumen_semanal_2',description:'third',risk:0,code:"export default () => 'fixture third'"},
  ]})
  const agent=app.agents.create({template:'main',role:'main',provider:'deepseek',model:'fixture',tools:['plugins']} as any)
  const tools=toolsFor(app,agent).filter(x=>x.description.startsWith(`[${plugin.name}]`))
  assert.equal(tools.length,3)
  assert.equal(new Set(tools.map(x=>x.name)).size,3)
  assert.ok(tools.every(x=>x.name.length<=64))
  for(let i=0;i<tools.length;i++) assert.equal((await tools[i]!.run({}, {app,signal:new AbortController().signal} as any)).content,`fixture ${['first','second','third'][i]}`)
})

test('Y1: Spotify keeps its exact commit and pinned pydantic in both parsed launch and frozen resolution', () => {
  const entry=(researched as any[]).find(x=>x.id==='spotify')
  assert.deepEqual(uvxTool(entry.args)?.with,['pydantic==2.10.6'])
  assert.match(uvxTool(entry.args)!.install,/@a854b00b5cd917cb155ee1fa68c77d9cab360998$/)
  assert.equal(frozenResolution({...entry,catalogId:'spotify'}).UV_EXCLUDE_NEWER,PINS_FROZEN_AT)
  assert.deepEqual(frozenResolution({...entry,catalogId:'spotify',args:entry.args.filter((x:string)=>x!=='--with'&&x!=='pydantic==2.10.6')}),{})
  assert.equal(uvxTool(['--with','pydantic>=2','spotify-mcp']),null)
})

test('Y1/C059: Python dependency pins reach the installer and a cancelled install cannot publish its record', async t => {
  const f=fixture(t),box=join(f.dir,'box');mkdirSync(box)
  const controller=new AbortController(),seen:any[]=[]
  const cfg={catalogId:'spotify',command:'uvx',args:['--python','3.12','--with','pydantic==2.10.6','--from','git+https://fixture.invalid/repo@abc1234','spotify-mcp']}
  await assert.rejects(keylessLaunch(cfg,{box,node:process.execPath,npm:async()=>'',uv:async()=>'/fake/uv',signal:controller.signal,run:async(command,args,env)=>{seen.push({command,args,env});controller.abort(new Error('cancelled fixture'))}}),/cancelled fixture/)
  assert.deepEqual(seen[0].args,['tool','install','--python','3.12','--with','pydantic==2.10.6','--from','git+https://fixture.invalid/repo@abc1234','spotify-mcp'])
  assert.equal(existsSync(join(box,'faro-uv','.faro-installed')),false)
})

test('C059: overlapping reconnects serialize installation, cancel the obsolete one and keep only the newest client', async t => {
  const f=fixture(t)
  let active=0,maxActive=0,attempts=0,aborted=0
  ;(f.hub as any).runBoxed=async (_cfg:any,_command:string,args:string[],_env:any,signal:AbortSignal)=>{
    active++;maxActive=Math.max(maxActive,active);attempts++
    try {
      if(attempts===1){await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{aborted++;setTimeout(resolve,40)},{once:true}));return}
      install(args[args.indexOf('--prefix')+1]!)
    } finally {active--}
  }
  const adding=f.hub.add({name:'Fixture',transport:'stdio',command:'npx',args:['-y','fixture@1.0.0'],env:{API_TOKEN:'FAKE-PRIVATE'}})
  await until(()=>attempts===1)
  const id=f.db.get<{id:string}>('SELECT id FROM mcp_servers')!.id
  const second=f.hub.connect(id),third=f.hub.connect(id)
  await Promise.all([adding,second,third])
  assert.equal(maxActive,1);assert.equal(aborted,1);assert.equal(attempts,2)
  assert.equal(f.hub.servers()[0]!.connected,true)
  assert.equal(f.hub.tools().length,1)
  assert.equal(JSON.parse(readFileSync(join(f.dir,'sandbox','mcp',id,'faro-node','.faro-installed'),'utf8')).spec,'fixture@1.0.0')
  assert.equal(f.db.get<{args:string}>('SELECT args FROM mcp_servers')!.args,'[]')
  assert.deepEqual(JSON.parse(f.map.get(`mcp:${id}`)!).args,['-y','fixture@1.0.0'])
})

test('C059: removal waits for a cancelled install and removes its box after the last possible write', async t=>{
  const f=fixture(t);let running=false,finished=false
  ;(f.hub as any).runBoxed=async(_cfg:any,_command:string,args:string[],_env:any,signal:AbortSignal)=>{
    running=true
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>setTimeout(resolve,40),{once:true}))
    writeFileSync(join(args[args.indexOf('--prefix')+1]!,'last-write'),'fixture')
    finished=true
  }
  const adding=f.hub.add({name:'Fixture',transport:'stdio',command:'npx',args:['-y','fixture@1.0.0'],env:{TOKEN:'FAKE'}})
  await until(()=>running)
  const id=f.db.get<{id:string}>('SELECT id FROM mcp_servers')!.id
  await f.hub.remove(id);await adding
  assert.equal(finished,true)
  assert.equal(f.hub.servers().length,0)
  assert.equal(existsSync(join(f.dir,'sandbox','mcp',id)),false)
  assert.equal(f.map.has(`mcp:${id}`),false)
})

test('C059: cancelling an actual boxed installer stops its child writer too', async t=>{
  const f=fixture(t),controller=new AbortController(),cfg={id:'mcp_fixture',name:'Fixture',command:'node',transport:'stdio',args:[],url:null,catalogId:null,envKeys:[],enabled:true,createdAt:new Date().toISOString()}
  const box=join(f.dir,'sandbox','mcp',cfg.id),heartbeat=join(box,'heartbeat')
  const childCode=`const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(heartbeat)},'x'),10)`
  const parentCode=`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'});setInterval(()=>{},1000)`
  const running=(f.hub as any).runBoxed(cfg,process.execPath,['-e',parentCode],{},controller.signal)
  f.cleanups.push(async()=>{controller.abort(new Error('fixture cleanup'));await running.catch(()=>undefined)})
  await until(()=>existsSync(heartbeat))
  controller.abort(new Error('fixture stop'))
  await assert.rejects(running,/fixture stop/)
  const after=readFileSync(heartbeat,'utf8')
  await delay(100)
  assert.equal(readFileSync(heartbeat,'utf8'),after)
})

test('C040: legacy private arguments and URL migrate without changing launch; removal refreshes old copies', async t=>{
  const f=fixture(t),id='mcp_legacy'
  f.db.insert('mcp_servers',{id,name:'Legacy',transport:'stdio',command:'npx',args:JSON.stringify(['-y','@stripe/fixture@1.0.0','--token','FAKE-ARG-SECRET']),env_keys:'[]',url:'https://fixture.invalid/FAKE-PATH?token=FAKE-QUERY',enabled:0,created_at:new Date().toISOString()})
  f.map.set(`mcp:${id}`,JSON.stringify({env:{TOKEN:'FAKE-ENV'},headers:{'X-Key':'FAKE-HEADER'}}))
  let changed=0;f.hub.afterPrivateChange=()=>{changed++}
  await f.hub.connectAll()
  const row=f.db.get('SELECT url,args FROM mcp_servers WHERE id = ?',id)!
  assert.doesNotMatch(JSON.stringify(row)+JSON.stringify(f.hub.servers()),/FAKE-/)
  const secret=JSON.parse(f.map.get(`mcp:${id}`)!)
  assert.deepEqual(secret.args,['-y','@stripe/fixture@1.0.0','--token','FAKE-ARG-SECRET'])
  assert.equal(moneyConnector(f.hub.servers()[0]),true,'moving private arguments must preserve the existing payment classification')
  assert.equal(secret.url,'https://fixture.invalid/FAKE-PATH?token=FAKE-QUERY')
  assert.equal(secret.env.TOKEN,'FAKE-ENV');assert.equal(secret.headers['X-Key'],'FAKE-HEADER')
  assert.equal(changed,1)
  await f.hub.remove(id)
  assert.equal(f.db.get('SELECT key FROM settings WHERE key = ?', `mcp.money.${id}`), undefined)
  assert.equal(changed,2);assert.equal(f.map.has(`mcp:${id}`),false)
})

test('C109: Clima credits the data and reports HTTP or incomplete responses clearly',async t=>{
  const geo={results:[{name:'Fixture',country:'Test',latitude:1,longitude:2}]}
  const forecast={current:{temperature_2m:10,weather_code:0,wind_speed_10m:5},daily:{time:['2026-11-15'],temperature_2m_min:[8],temperature_2m_max:[12],weather_code:[0],precipitation_probability_max:[0]}}
  let mode='ok',requests=0
  t.mock.method(globalThis,'fetch',async(url:any,init:any)=>{
    requests++;assert.ok(init.signal instanceof AbortSignal)
    if(mode==='429')return Response.json({error:true,reason:'too many requests'},{status:429})
    if(mode==='network')throw new Error('synthetic network error')
    return Response.json(String(url).includes('geocoding')?geo:mode==='missing'?{}:forecast)
  })
  const result=await weather({ciudad:'Fixture'})
  assert.match(result,/Fixture, Test: ahora 10°C/)
  assert.match(result,/Datos: Open-Meteo.com.*https:\/\/open-meteo.com\/.*CC BY 4.0/)
  assert.equal(requests,2)
  mode='429';await assert.rejects(weather({ciudad:'Fixture'}),/Open-Meteo.*HTTP 429.*too many requests/)
  mode='missing';await assert.rejects(weather({ciudad:'Fixture'}),/Open-Meteo.*incompleta/)
  mode='network';await assert.rejects(weather({ciudad:'Fixture'}),/Open-Meteo no respondió/)
})
