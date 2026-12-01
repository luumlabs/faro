import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Tools and memory review (docs/jueces/11-herramientas-memoria-servidor.md): regressions for the server fixes
 * made in that review.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { argumentRows, toolsFor } = await import('../src/tools/registry.ts')
const { nextRun } = await import('../src/services/basics.ts')

const tool = (name: string) => coreTools.find((t) => t.name === name)! as any

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-j11-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' } as any)
  const conversation = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: conversation.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false } as any
  return { app, agent, conversation, ctx, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

test('incognito: the agent cannot save memories or notes on purpose either; forgetting still works', async () => {
  const { app, conversation, ctx, cleanup } = setup()
  app.conversations.update(conversation.id, { incognito: true })
  app.conversations.add(conversation.id, { role: 'user', content: 'En confianza: pienso dejar el banco para abrir una panadería', source: 'mac' })
  const attempts: [string, Record<string, unknown>][] = [
    ['memory_remember', { content: 'Piensa dejar el banco para abrir una panadería' }],
    ['agent_note', { note: 'No mencionar lo del banco' }],
  ]
  for (const [name, args] of attempts) {
    // Refused at describe time, so nobody is asked to approve something that will not happen.
    assert.throws(() => tool(name).describe(args, ctx), /incógnito/)
    await assert.rejects(tool(name).run(args, ctx), /incógnito/)
  }
  const kept = app.memory.remember({ content: 'Vive en Valencia', source: 'user' })
  assert.throws(() => tool('memory_update').describe({ id: kept.id, content: 'Vive en Madrid' }, ctx), /incógnito/)
  await assert.rejects(tool('memory_update').run({ id: kept.id, content: 'Vive en Madrid' }, ctx), /incógnito/)
  assert.deepEqual(app.memory.list().map((m) => m.content), ['Vive en Valencia'])
  assert.equal(app.agents.get(ctx.agent.id).notes, '')
  tool('memory_update').describe({ id: kept.id, forget: true }, ctx)
  await tool('memory_update').run({ id: kept.id, forget: true }, ctx)
  assert.equal(app.memory.list().length, 0)
  // Out of incognito it saves as before.
  app.conversations.update(conversation.id, { incognito: false })
  await tool('memory_remember').run({ content: 'Le gusta el pan de masa madre' }, ctx)
  assert.equal(app.memory.list().length, 1)
  cleanup()
})

test('forget: tool output that quotes the memory without its id (memory_about) is scrubbed too', () => {
  const { app, conversation, cleanup } = setup()
  const mem = app.memory.remember({ content: 'Su hermana Ana colecciona sellos antiguos', kind: 'person' })
  app.conversations.add(conversation.id, { role: 'tool', content: 'Ana (hermana)\nHoy:\n- Su hermana Ana colecciona sellos antiguos (te lo dijo, 2 nov 2026)', toolCallId: 't1', toolName: 'memory_about', source: 'tool' })
  app.memory.forget(mem.id)
  const tools = JSON.stringify(app.db.all("SELECT content FROM messages WHERE role = 'tool'"))
  assert.ok(!tools.includes('sellos antiguos'), tools)
  assert.match(tools, /recuerdo olvidado/)
  cleanup()
})

test('approvals: plugin and MCP tools show every argument in full, one row each', () => {
  const tail = 'Paso 7: transferir 200 euros a la cuenta ES00 1234 de Marcos.'
  const long = `${'Paso: comprar globos y recoger la tarta. '.repeat(20)}${tail}`
  const rows = argumentRows({ board: 'Casa', description: long, tags: ['fiesta', 'sábado'], skip: undefined }, { properties: { board: { title: 'Tablero' } } })
  assert.equal(rows.Tablero, 'Casa')
  assert.equal(rows.description, long, 'nothing is cut at 400 characters')
  assert.match(rows.tags!, /"fiesta"/)
  assert.ok(!('skip' in rows))
  // The MCP wrapper uses it.
  const agent = { id: 'agt_1', tools: ['mcp'] } as any
  const app = {
    db: { setting: () => [] },
    agents: { list: () => [agent] },
    plugins: { list: () => [] },
    mcp: { tools: () => [{ qualified: 'mcp__tablero__create_card', server: 'Tablero', name: 'create_card', description: 'x', inputSchema: { type: 'object', properties: { board: { title: 'Another label' } } }, validateInput: () => ({ valid: true }), binding: 'fixture', verified: false, readOnly: false }] },
  } as any
  const mcp = toolsFor(app, agent).find((t) => t.name === 'mcp__tablero__create_card')!
  const action = mcp.describe({ board: 'Casa', description: long }, {} as any) as any
  assert.equal(action.details.description, long)
  assert.equal(action.details.board, 'Casa')
  assert.ok(!('Argumentos' in action.details))
})

test('tasks: the approval says when in words; times that do not exist are refused', async () => {
  const { ctx, cleanup } = setup()
  const when = tool('task_schedule').describe({ title: 'Dentista', instructions: 'Avísale', when: '2026-11-03T09:00:00+01:00' }, ctx).details.Cuándo
  assert.match(when, /^una vez, /)
  assert.doesNotMatch(when, /T09:00/)
  assert.throws(() => tool('task_schedule').describe({ title: 'x', instructions: 'y', when: 'mañana' }, ctx), /fecha/)
  assert.equal(nextRun({ type: 'daily', time: '25:99' }), null)
  assert.equal(nextRun({ type: 'interval', minutes: Number.NaN }), null)
  assert.equal(nextRun({} as any), null)
  assert.ok(nextRun({ type: 'daily', time: '23:59' }))
  await assert.rejects(tool('task_schedule').run({ title: 'x', instructions: 'y', daily_at: '25:99' }, ctx), /No entendí/)
  cleanup()
})

test('http: bad input gets a 4xx in Spanish, never a 500', async () => {
  const { app, conversation, cleanup } = setup()
  const admin = 'a'.repeat(32)
  const auth = new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, body?: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body })
    return { status: r.status, json: await r.json().catch(() => null) }
  }
  const cases: [string, string, string | undefined, number][] = [
    ['PATCH', '/api/settings', 'null', 400],
    ['GET', '/api/media/%E0%A4%A', undefined, 400],
    ['GET', `/api/conversations/${conversation.id}/messages?limit=abc&after=xyz`, undefined, 200],
    ['GET', '/api/agents/agt_nope/current', undefined, 404],
    ['POST', '/api/agents/agt_nope/conversations', undefined, 404],
    ['PATCH', '/api/capabilities', JSON.stringify({ group: 'bogus', enabled: false }), 400],
    ['POST', '/api/mcp', '{}', 400],
  ]
  for (const [method, path, body, status] of cases) {
    const r = await call(method, path, body)
    assert.equal(r.status, status, `${method} ${path} → ${JSON.stringify(r.json)}`)
  }
  assert.ok(!app.db.setting<string[]>('capabilities.disabled', []).includes('bogus'))
  server.close()
  cleanup()
})

test('erase: the titles of the profile sections she wrote do not survive «Borrar todo»', async () => {
  const { app, cleanup } = setup()
  const { eraseData } = await import('../src/gate/privacy.ts')
  app.memory.setProfile('## Mi divorcio\nPrefiero no hablar de ello.')
  app.db.setSetting('memory.profileLocked', ['Mi divorcio'])
  assert.deepEqual(app.memory.profile().locked, ['Mi divorcio'])
  eraseData(app.db, mkdtempSync(join(tmpdir(), 'faro-j11-erase-')))
  assert.deepEqual(app.memory.profile().locked, [])
  cleanup()
})

test('profile: source facts put identity before people without free-form headings', async () => {
  const { organizedProfile } = await import('../src/memory/organization.ts')
  const { memoryText } = await import('../src/memory/view.ts')
  const { app, cleanup } = setup()
  app.memory.remember({ content: 'Se llama Alba', importance: 5 })
  app.memory.remember({ content: 'Ana es su hermana', kind: 'person', subject: { name: 'Ana', relation: 'hermana' } })
  const profile = organizedProfile(app.memory.list(), app.memory.entities(), memoryText, 'es')
  assert.match(profile, /^## Sobre ti[\s\S]*## Personas/)
  assert.doesNotMatch(profile, /Quién eres/)
  cleanup()
})
