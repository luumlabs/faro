import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openedCodeHost } from '../src/services/code-host-history.ts'
import { findOpenedHost } from '../src/services/opened-host.ts'

test('a revoked first proof must not hide another continuously valid proof for the same exact host', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-judge-c092-')), file = join(dir, 'faro.db'), raw = new DatabaseSync(file)
  t.after(() => { raw.close(); rmSync(dir, { recursive: true, force: true }) })
  raw.exec(`PRAGMA journal_mode=WAL;CREATE TABLE conversations(id TEXT PRIMARY KEY,tainted INTEGER,tainted_from_seq INTEGER);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY,conversation_id TEXT,role TEXT,tool_calls TEXT,tool_call_id TEXT,content TEXT);
    CREATE INDEX conv ON messages(conversation_id,seq);INSERT INTO conversations VALUES('prior',0,0);`)
  for (const seq of [1,3]) {
    raw.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(seq,'prior','assistant',JSON.stringify([{id:'call-'+seq,function:{name:'browser_open',arguments:{url:'https://constant.example/'}}}]),null,'')
    raw.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(seq+1,'prior','tool',null,'call-'+seq,'Opened')
  }
  let reads=0
  const db={raw,get(sql:string,...args:any[]) {
    if (sql.includes('total_changes') && ++reads===2) raw.exec('DELETE FROM messages WHERE seq IN (1,2)')
    return raw.prepare(sql).get(...args)
  }}
  const allowed = await openedCodeHost(db, 'constant.example', '')
  assert.equal(findOpenedHost(raw, 'constant.example', '')?.callSeq,3,'second proof existed throughout the query')
  assert.equal(allowed,true,'revoking proof A must not reject a host still authorized by proof B')
})

for (const [name, change] of [
  ['result changed to failure', "UPDATE messages SET content='Error: revoked' WHERE seq=2"],
  ['call URL changed', "UPDATE messages SET tool_calls='[]' WHERE seq=1"],
  ['conversation tainted', "UPDATE conversations SET tainted=1,tainted_from_seq=1"],
  ['proof moved to excluded conversation', "UPDATE messages SET conversation_id='current'"],
  ['call/result separated', "UPDATE messages SET conversation_id='current' WHERE seq=2"],
  ['proof deleted', 'DELETE FROM messages'],
] as const) test(`worker snapshot is revalidated after ${name}`, async t => {
  const dir=mkdtempSync(join(tmpdir(),'faro-judge-c092-mutation-')),raw=new DatabaseSync(join(dir,'faro.db'))
  t.after(()=>{raw.close();rmSync(dir,{recursive:true,force:true})})
  raw.exec(`PRAGMA journal_mode=WAL;CREATE TABLE conversations(id TEXT PRIMARY KEY,tainted INTEGER,tainted_from_seq INTEGER);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY,conversation_id TEXT,role TEXT,tool_calls TEXT,tool_call_id TEXT,content TEXT);
    INSERT INTO conversations VALUES('prior',0,0),('current',0,0);`)
  raw.prepare('INSERT INTO messages VALUES(1,?,?,?,?,?)').run('prior','assistant',JSON.stringify([{id:'call',name:'browser_open',arguments:{url:'https://mutable.example/'}}]),null,'')
  raw.exec("INSERT INTO messages VALUES(2,'prior','tool',NULL,'call','Opened')")
  let revisions=0
  const db={raw,get(sql:string,...args:any[]){if(sql.includes('total_changes')&&++revisions===2)raw.exec(change);return raw.prepare(sql).get(...args)}}
  assert.equal(await openedCodeHost(db,'mutable.example','current'),false)
})

test('closing the live connection during the cold read fails without an unhandled worker error', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'faro-judge-c092-close-')),raw=new DatabaseSync(join(dir,'faro.db'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  raw.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY,tainted INTEGER,tainted_from_seq INTEGER);CREATE TABLE messages(seq INTEGER PRIMARY KEY,conversation_id TEXT,role TEXT,tool_calls TEXT,tool_call_id TEXT,content TEXT);`)
  const db={raw,get:(sql:string,...args:any[])=>raw.prepare(sql).get(...args)}
  const pending=openedCodeHost(db,'closed.example','');raw.close()
  assert.equal(await pending,false)
})
