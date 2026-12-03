// Launched in its own process and temporary data directory. Exiting intentionally skips Faro's shutdown hooks.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { App } from '../../src/app.ts'
import { PROVIDERS } from '../../src/providers/catalog.ts'
import { acceptAssignment } from '../../src/services/task-followup.ts'
import { toolsFor } from '../../src/tools/registry.ts'

const [dir, cut] = process.argv.slice(2)
const app = new App({ dataDir: dir, realMac: false })
PROVIDERS.push({
  id: 'fake-tronco', label: 'Fixture', auth: 'none', defaultBaseUrl: 'http://unused.invalid', description: '', cacheStrategy: '',
  async *chat() {
    const message = { role:'assistant', content:'', toolCalls:[{ id:'synthetic-marker', name:'task_schedule',
      arguments:JSON.stringify({ title:'Marca sintética', instructions:'Prueba local', when:new Date(Date.now()+86400000).toISOString() }) }] }
    yield { type:'done', finishReason:'tool_calls', usage:{ input:1,output:1,cachedInput:0 }, message }
  },
  async models() { return [{id:'m',tools:true}] },
})
await app.providers.configure('fake-tronco',{enabled:true})
const main=app.agents.create({template:'main', role:'main', provider:'fake-tronco',model:'m',reasoning:'off'})
const origin=app.branches.ensureTrunk(main.id)
const assignment=acceptAssignment(app,main.id,origin,'Prepara en segundo plano un inventario de tarjetas.','crash-acceptance')
assert.ok(assignment)
if (cut==='accepted') process.exit(71)
assert.equal(cut,'effect')
const tool=toolsFor(app,main).find(t=>t.name==='task_schedule')
assert.ok(tool)
tool.run=async () => {
  // The stand-in destination records receipt and then the base disappears before the tool can answer.
  const row=app.db.get("SELECT acting,acted FROM run_queue WHERE conversation_id=? AND state='running'",assignment.reference.conversationId)
  assert.ok(row?.acted && row.acting,'normal runtime must journal the in-flight effect before contacting its destination')
  appendFileSync(join(dir,'synthetic-effect.log'),'received\n',{flush:true})
  process.exit(72)
}
await app.runtime.runTask(assignment.task)
throw new Error('Expected to exit inside the synthetic effect; no real external tool was called')
