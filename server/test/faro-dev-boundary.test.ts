import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { faroPorts, faroClosed, protectedPaths, sandboxAvailable, sandboxed, sandboxProfile, type SandboxPolicy } from '../src/tools/seatbelt.ts'
const live = sandboxAvailable() ? {} : { skip: 'sandbox-exec is unavailable' }
function fixture(t: TestContext) {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'faro-dev-boundary-'))),home=join(root,'home'),support=join(home,'Library/Application Support')
 const dataDir=join(support,'Faro'),dev=join(support,'Faro Dev'),other=join(support,'Other Fixture App'),workDir=join(home,'work')
 for(const path of [dataDir,dev,other,workDir,join(dev,'actual-server')])mkdirSync(path,{recursive:true})
 for(const name of ['faro.db','faro.db-wal','secrets.dev.json','secrets.enc','secrets.enc.deleted'])writeFileSync(join(dev,name),'synthetic-private-marker')
 writeFileSync(join(other,'state.txt'),'other-app-state');writeFileSync(join(dev,'actual-server/note.txt'),'actual-state')
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 return {root,home,dataDir,dev,other,workDir}
}
function run(argv:string[],policy:SandboxPolicy){const spec=sandboxed(argv,policy);return new Promise<{code:number,out:string}>(resolve=>execFile(spec.command,spec.args,{timeout:10000},(error,stdout,stderr)=>resolve({code:Number(error?.code??0),out:stdout+stderr})))}
test('C033: packaged sandbox profiles protect the sibling development data and its default port',t=>{
 const f=fixture(t)
 assert.ok(protectedPaths(f.dataDir,f.home).includes(f.dev))
 const closed=faroClosed(f.dataDir,f.home)
 for(const name of ['secrets.dev.json','secrets.enc','secrets.enc.deleted'])assert.ok(closed.files.includes(join(f.dev,name)),name)
 assert.ok(closed.prefixes.includes(join(f.dev,'faro.db')))
 assert.ok(closed.readOnly.includes(join(f.dev,'runtimes')));assert.ok(closed.readOnly.includes(join(f.dev,'supervisor')))
 for(const scope of ['home','box'] as const){const p=sandboxProfile({...f,scope,network:'local'});for(const port of [47820,47821,47822])assert.ok(p.includes(`(deny network-outbound (remote ip "localhost:${port}"))`),String(port))}
 assert.ok(faroPorts().includes(47822))
})
for(const mode of ['automatic','MCP'] as const)test(`C033: real Seatbelt ${mode} blocks development secrets and DB while another app remains usable`,live,async t=>{
 const f=fixture(t),policy:SandboxPolicy={...f,network:'none',...(mode==='automatic'?{scope:'home' as const}:{thirdParty:true,writable:[f.home]})}
 for(const name of ['secrets.dev.json','faro.db','faro.db-wal','secrets.enc','secrets.enc.deleted']){
  const path=join(f.dev,name),read=await run(['/bin/cat',path],policy)
  assert.notEqual(read.code,0,`${mode} read ${name}`);assert.doesNotMatch(read.out,/synthetic-private-marker/)
  const write=await run(['/bin/sh','-c','printf changed > "$1"','fixture',path],policy)
  assert.notEqual(write.code,0,`${mode} write ${name}`);assert.equal(readFileSync(path,'utf8'),'synthetic-private-marker')
 }
 const other=await run(['/bin/sh','-c','printf updated > "$1" && cat "$1"','fixture',join(f.other,'state.txt')],policy)
 assert.equal(other.code,0,other.out);assert.equal(other.out,'updated')
 if(mode==='automatic'){const actual=await run(['/bin/cat',join(f.dev,'actual-server/note.txt')],policy);assert.equal(actual.code,0,actual.out);assert.equal(actual.out,'actual-state')}
})
test('C033: real Seatbelt still reaches another local service on an ephemeral port',live,async t=>{
 const f=fixture(t),server=createServer((_,res)=>res.end('other-local-service'))
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())))
 const port=(server.address() as {port:number}).port
 assert.ok(![47820,47821,47822].includes(port),'fixture never uses a reserved Faro port')
 const result=await run(['/usr/bin/curl','--noproxy','*','--silent','--show-error','--max-time','3',`http://127.0.0.1:${port}/`],{...f,network:'local',scope:'home'})
 assert.equal(result.code,0,result.out);assert.equal(result.out,'other-local-service')
})
