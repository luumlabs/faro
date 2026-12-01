import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Db } from '../src/db.ts'
import { Banking } from '../src/services/banking.ts'
import { McpHub } from '../src/services/mcp.ts'
import type { SecretStore } from '../src/secrets.ts'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-backend-audit-'))
  const db = new Db(dir)
  const values = new Map<string, string>()
  const secrets: SecretStore = {
    get: async name => values.get(name),
    set: async (name, value) => { values.set(name, value) },
    delete: async name => { values.delete(name) },
  }
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { db, dir, secrets }
}

function mcpRow(db: Db, id = 'mcp_audit') {
  db.insert('mcp_servers', { id, name: id, transport: 'http', args: '[]', env_keys: '[]', url: 'https://example.invalid/mcp', enabled: 1, created_at: new Date().toISOString() })
  return id
}
const toolList = (name = 'read_fake') => ({ tools: [{ name, inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: true } }] })

test('a failed BEGIN never disables rollback for later or nested transactions', t => {
  const { db, dir } = setup(t)
  const other = new DatabaseSync(join(dir, 'faro.db'))
  try {
    db.raw.exec('PRAGMA busy_timeout=1')
    other.exec('BEGIN IMMEDIATE')
    let ran = false
    assert.throws(() => db.tx(() => { ran = true }), /locked/)
    assert.equal(ran, false)
    other.exec('ROLLBACK')
    assert.throws(() => db.tx(() => {
      db.setSetting('atomic.first', 'rolled back')
      db.tx(() => db.setSetting('atomic.nested', 'also rolled back'))
      throw new Error('second half failed')
    }), /second half failed/)
    assert.equal(db.setting('atomic.first', null), null)
    assert.equal(db.setting('atomic.nested', null), null)
    db.tx(() => db.tx(() => db.setSetting('atomic.committed', true)))
    assert.equal(db.setting('atomic.committed', false), true)
  } finally { other.close() }
})

for (const fail of [false, true]) {
  test(`banking keeps a disabled schedule when an in-flight read ${fail ? 'fails' : 'succeeds'}`, async t => {
    const { db, secrets } = setup(t)
    const started = deferred(), finish = deferred()
    const banking = new Banking(db, secrets, { read: async () => {
      started.resolve(); await finish.promise
      if (fail) throw new Error('synthetic provider failure')
      return { accounts: [], transactions: [], warnings: [] }
    } } as any)
    db.setSetting('banking.config', { connections: [{ provider: 'akahu', connectedAt: new Date().toISOString(), syncedAt: null, attemptedAt: null, error: null, warnings: [] }], syncHours: 12 })
    await secrets.set('banking:connection:akahu', '{}')
    const work = banking.sync('akahu')
    // Attach the failure observer before releasing the controlled request.
    const outcome = work.then(() => null, error => error)
    await started.promise
    banking.schedule(0)
    assert.equal(banking.status().syncHours, 0)
    finish.resolve()
    assert.equal(!!await outcome, fail)
    assert.equal(banking.status().syncHours, 0)
    assert.equal(banking.status().needsAttention, fail)
    await banking.stop()
  })
}

for (const action of ['disable', 'remove', 'disconnect', 'closeAll'] as const) {
  test(`MCP ${action} invalidates a pending listTools result and prevents tool execution`, async t => {
    const { db, dir, secrets } = setup(t)
    const entered = deferred(), release = deferred()
    const closes = new Set<Client>()
    let calls = 0
    t.mock.method(Client.prototype, 'connect', async () => {})
    t.mock.method(Client.prototype, 'listTools', async () => { entered.resolve(); await release.promise; return toolList() })
    t.mock.method(Client.prototype, 'close', async function(this: Client) { closes.add(this) })
    t.mock.method(Client.prototype, 'callTool', async () => { calls++; return { content: [] } })
    const hub = new McpHub(db, secrets, { dataDir: dir } as any)
    const id = mcpRow(db)
    const pending = hub.connect(id)
    await entered.promise
    if (action === 'disable') await hub.setEnabled(id, false)
    else if (action === 'remove') await hub.remove(id)
    else if (action === 'disconnect') await hub.disconnect(id)
    else await hub.closeAll()
    assert.equal(hub.servers().find(s => s.id === id)?.connecting ?? false, false)
    release.resolve(); await pending
    assert.deepEqual(hub.tools(), [])
    await assert.rejects(hub.call(`mcp__${id}__read_fake`, {}), /ya no está conectada/)
    assert.equal(calls, 0)
    assert.ok(closes.size > 0, 'the unpublished client is closed too')
    if (action === 'closeAll') { await hub.connect(id); assert.deepEqual(hub.tools(), []) }
    await hub.closeAll()
  })
}

test('MCP disconnect during credential lookup never starts a transport later', async t => {
  const { db, secrets } = setup(t)
  const entered = deferred(), release = deferred()
  const originalGet = secrets.get
  secrets.get = async name => { entered.resolve(); await release.promise; return originalGet(name) }
  let starts = 0
  t.mock.method(Client.prototype, 'connect', async () => { starts++ })
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets), id = mcpRow(db)
  const pending = hub.connect(id)
  await entered.promise; await hub.disconnect(id)
  release.resolve(); await pending
  assert.equal(starts, 0)
  assert.deepEqual(hub.tools(), [])
  await hub.closeAll()
})

for (const oldFirst of [false, true]) {
  test(`MCP old attempt cannot replace or clear its successor (${oldFirst ? 'old finishes first' : 'new finishes first'})`, async t => {
    const { db, secrets } = setup(t)
    const entered = [deferred(), deferred()], release = [deferred(), deferred()]
    let attempt = 0
    t.mock.method(Client.prototype, 'connect', async () => {})
    t.mock.method(Client.prototype, 'close', async () => {})
    t.mock.method(Client.prototype, 'listTools', async () => {
      const i = attempt++; entered[i]!.resolve(); await release[i]!.promise
      return toolList(i ? 'new_tool' : 'old_tool')
    })
    const hub = new McpHub(db, secrets), id = mcpRow(db)
    const old = hub.connect(id); await entered[0]!.promise
    const fresh = hub.connect(id); await entered[1]!.promise
    if (oldFirst) {
      release[0]!.resolve(); await old
      assert.equal(hub.servers()[0]!.connecting, true)
      assert.deepEqual(hub.tools(), [])
      release[1]!.resolve(); await fresh
    } else {
      release[1]!.resolve(); await fresh
      release[0]!.resolve(); await old
    }
    assert.equal(hub.servers()[0]!.connecting, false)
    assert.deepEqual(hub.tools().map(tool => tool.name), ['new_tool'])
    await hub.closeAll()
  })
}

test('MCP cancellation never starts the SSE fallback after a late HTTP failure', async t => {
  const { db, secrets } = setup(t)
  const entered = deferred(), release = deferred()
  let starts = 0
  t.mock.method(Client.prototype, 'connect', async () => { starts++; entered.resolve(); await release.promise; throw new Error('late HTTP failure') })
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets), id = mcpRow(db)
  const pending = hub.connect(id); await entered.promise
  await hub.setEnabled(id, false)
  release.resolve(); await pending
  assert.equal(starts, 1)
  assert.equal(hub.servers()[0]!.error, null, 'cancelled errors do not overwrite current state')
  await hub.closeAll()
})

test('MCP execution rechecks a server that was revoked after tools were listed', async t => {
  const { db, secrets } = setup(t)
  let calls = 0
  t.mock.method(Client.prototype, 'connect', async () => {})
  t.mock.method(Client.prototype, 'listTools', async () => toolList())
  t.mock.method(Client.prototype, 'close', async () => {})
  t.mock.method(Client.prototype, 'callTool', async () => { calls++; return { content: [] } })
  const hub = new McpHub(db, secrets), id = mcpRow(db)
  await hub.connect(id)
  const name = hub.tools()[0]!.qualified
  db.run('UPDATE mcp_servers SET enabled = 0 WHERE id = ?', id)
  await assert.rejects(hub.call(name, {}), /ya no está conectada/)
  assert.equal(calls, 0)
  await hub.closeAll()
})

test('MCP reconnect cannot enable a disabled row and a missing row remains a 404', async t => {
  const { db, secrets } = setup(t)
  let starts = 0
  t.mock.method(Client.prototype, 'connect', async () => { starts++ })
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets), id = mcpRow(db)
  db.run('UPDATE mcp_servers SET enabled = 0 WHERE id = ?', id)
  await hub.connect(id)
  assert.equal(starts, 0)
  assert.equal(hub.servers()[0]!.enabled, false)
  await assert.rejects(hub.connect('missing'), (error: any) => error.status === 404)
  await hub.closeAll()
})

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
  assert.ok(cond(), 'it happened in time')
}

test('MCP connectors start together: a slow one does not hold up the others', async t => {
  const { db, secrets } = setup(t)
  const slow = deferred()
  let seen = 0
  t.mock.method(Client.prototype, 'connect', async function (this: Client, ...args: unknown[]) {
    const url = String((args[0] as any)?._url ?? '')
    seen++
    if (url.includes('slow')) await slow.promise
  })
  t.mock.method(Client.prototype, 'listTools', async () => toolList())
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets)
  db.insert('mcp_servers', { id: 'a_slow', name: 'a_slow', transport: 'http', args: '[]', env_keys: '[]', url: 'https://slow.invalid/mcp', enabled: 1, created_at: new Date().toISOString() })
  db.insert('mcp_servers', { id: 'b_fast', name: 'b_fast', transport: 'http', args: '[]', env_keys: '[]', url: 'https://fast.invalid/mcp', enabled: 1, created_at: new Date().toISOString() })
  const all = hub.connectAll()
  await until(() => hub.servers().find((s) => s.id === 'b_fast')?.connected === true)
  assert.equal(hub.servers().find((s) => s.id === 'a_slow')?.connected, false, 'the first is still waiting')
  slow.resolve()
  await all
  assert.equal(seen, 2)
  assert.equal(hub.servers().every((s) => s.connected), true)
  await hub.closeAll()
})

test('MCP a connector that failed or whose connection closed is tried again by itself, and stops when disabled or removed', async t => {
  const { db, secrets } = setup(t)
  let fail = 2
  let starts = 0
  const clients: Client[] = []
  t.mock.method(Client.prototype, 'connect', async function (this: Client) {
    starts++
    clients.push(this)
    if (fail-- > 0) throw new Error('getaddrinfo ENOTFOUND example.invalid')
  })
  t.mock.method(Client.prototype, 'listTools', async () => toolList())
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets), id = mcpRow(db)
  hub.retryMs = [10]
  await hub.connectAll()
  assert.equal(hub.servers()[0]!.connected, false, 'it failed at the start (no network yet)')
  await until(() => hub.servers()[0]!.connected)
  assert.equal(starts, 3, 'two failures, then it connected by itself')
  assert.equal(hub.servers()[0]!.error, null)
  // The process behind it dies later: it comes back.
  const live = clients.at(-1)!
  live.onclose?.()
  assert.equal(hub.servers()[0]!.connected, false)
  await until(() => hub.servers()[0]!.connected && starts === 4)
  // Disabled: it stays off however long we wait.
  fail = 100
  clients.at(-1)!.onclose?.()
  await hub.setEnabled(id, false)
  const before = starts
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(starts, before)
  // Removed while a retry waits: nothing is tried afterwards either.
  await hub.setEnabled(id, true)
  assert.ok(starts > before)
  await hub.remove(id)
  const after = starts
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(starts, after)
  await hub.closeAll()
})

test('MCP a connector waiting for her to sign in is not retried', async t => {
  const { db, secrets } = setup(t)
  const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js')
  let starts = 0
  t.mock.method(Client.prototype, 'connect', async () => { starts++; throw new UnauthorizedError('needs sign in') })
  t.mock.method(Client.prototype, 'close', async () => {})
  const hub = new McpHub(db, secrets)
  mcpRow(db)
  hub.retryMs = [10]
  await hub.connectAll()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(starts, 1)
  await hub.closeAll()
})
