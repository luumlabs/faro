import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { EventEmitter } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A server a failed assertion leaves listening keeps the whole run alive: every one is closed when the file ends.
const servers: Server[] = []
after(() => servers.forEach((s) => { s.close(); s.closeAllConnections() }))

/*
 * Each agent's independence: its own browser profile (services/profiles.ts ↔ desktop/src/agent-profile.ts) and the
 * passwords and cards it may use (services/vault.ts, «Quién puede usarla»). The desktop is a fake socket that
 * answers like desktop/src/agent-browser.ts, with one cookie store per partition.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Db, MIGRATIONS } = await import('../src/db.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { browserTools } = await import('../src/tools/browser.ts')
const { LEGACY_JAR } = await import('../src/services/profiles.ts')
const { endIncognito, exportData, eraseAll } = await import('../src/gate/privacy.ts')

const tool = (name: string) => browserTools.find((t) => t.name === name)! as any

/** desktop/src/agent-profile.ts partitionFor(), as the desktop applies it. */
const partition = (p: { agentId?: string; legacy?: boolean }) => {
  if (!p.agentId) throw new Error('Agente inválido')
  return p.legacy ? 'persist:faro-agent' : `persist:agent-${p.agentId}`
}

class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  url = 'https://www.tienda.example/login'
  /** Cookies per partition: what each agent's profile holds. */
  jars = new Map<string, { site: string; signedIn: boolean; cookies: number }[]>()
  wiped: string[] = []
  storagePreserved = false
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    if (!msg.id) return
    const p = msg.params ?? {}
    let result: any = { ok: true }
    if (msg.op === 'open' || msg.op === 'location') result = { url: this.url, title: 'Entrar' }
    if (msg.op === 'describe') result = p.ref === 'e2' ? { ref: 'e2', tag: 'input', type: 'password', sensitive: true, url: this.url } : { ref: p.ref, tag: 'input', type: 'email', sensitive: p.ref === 'e9', url: this.url }
    if (msg.op === 'forgetIncognito') { result.storagePreserved = this.storagePreserved; this.storagePreserved = false; result.privateSynced = [...(p.keep ?? []), ...(p.uncertain ?? []).map((x: any) => x.sessionKey)] }
    if (msg.op === 'profile') result = { sites: this.jars.get(partition(p)) ?? [] }
    if (msg.op === 'forget') {
      this.wiped.push(partition(p))
      this.jars.delete(partition(p))
    }
    if (msg.op === 'signout') this.jars.set(partition(p), (this.jars.get(partition(p)) ?? []).filter((s) => s.site !== p.site))
    this.emit('message', JSON.stringify({ id: msg.id, result }))
  }
  close() {}
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-indep-'))
  const app = new App({ dataDir: dir })
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'deepseek', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main' })
  const compras = mk('shopping')
  const inv = mk('research', { tools: ['web', 'browser', 'credentials', 'payments'] })
  const desktop = new FakeDesktop()
  app.bridge.attach(desktop as any)
  const ctx = (agent: { id: string; name: string }, conversationId = `cnv_${agent.name}`) =>
    ({ app, agent, conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false }) as any
  return { app, dir, faro, compras, inv, desktop, ctx, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const tick = () => new Promise((r) => setTimeout(r, 15))

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

function http(app: InstanceType<typeof App>) {
  const admin = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  servers.push(server)
  const ready = listen(server)
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${await ready}${path}`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  return { call, close: () => server.close() }
}

// ── Sus contraseñas ──

test('a password saved for one agent is not offered to another: it is told to hand over, nobody is asked', async () => {
  const { app, compras, inv, desktop, ctx, cleanup } = setup()
  await app.vault.addLogin({ domain: 'tienda.example', username: 'lupe@example.com', password: 'p4ss-de-prueba', agents: [compras.id] })
  // Compras may: the card names the account, and the run fills both fields.
  const mine = ctx(compras)
  mine.action = await tool('browser_fill_login').describe({ username_ref: 'e1', password_ref: 'e2' }, mine)
  assert.equal(mine.action.title, 'Iniciar sesión en tienda.example con tu cuenta lupe@example.com')
  await tool('browser_fill_login').run({ username_ref: 'e1', password_ref: 'e2' }, mine)
  assert.equal(desktop.sent.filter((m) => m.op === 'fill' && m.params.sessionKey === mine.conversationId).length, 2)
  // Investigador may not: the same «no credential» path as an empty Cofre — no approval card, no secret sent.
  const other = ctx(inv)
  await assert.rejects(tool('browser_fill_login').describe({ username_ref: 'e1', password_ref: 'e2' }, other), /No hay una cuenta utilizable.*no te la deja usar.*entrada privada/s)
  other.action = { domain: 'tienda.example' }
  await assert.rejects(tool('browser_fill_login').run({ username_ref: 'e1', password_ref: 'e2' }, other), /browser_handoff/)
  assert.ok(!desktop.sent.some((m) => m.op === 'fill' && m.params.sessionKey === other.conversationId))
  // And the vault itself refuses the secret to an agent that is not allowed, whatever the caller.
  const item = app.vault.list()[0]!
  await assert.rejects(app.vault.secret(item.id, 'x', inv.id), /no puede usar/)
  assert.deepEqual(await app.vault.secret(item.id, 'x', compras.id), { password: 'p4ss-de-prueba' })
  cleanup()
})

test('saving: without saying who it goes to the main agent; the list says who may use each item', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  const plain = await app.vault.addLogin({ domain: 'banco.example', username: 'lupe', password: 'x' })
  assert.deepEqual(plain.agents, [faro.id])
  const both = await app.vault.addLogin({ domain: 'tienda.example', username: 'lupe', password: 'x', agents: [compras.id, faro.id, 'agt_inventado', compras.id] as string[] })
  assert.deepEqual(both.agents, [faro.id, compras.id], 'only agents of the team, once, the main agent first')
  const nobody = await app.vault.addLogin({ domain: 'foro.example', username: 'lupe', password: 'x', agents: [] })
  assert.deepEqual(nobody.agents, [])
  assert.deepEqual(app.vault.loginsFor('foro.example', faro.id), [], 'saved for nobody: not even the main agent')
  assert.deepEqual(app.vault.usableBy(compras.id).map((i) => i.id), [both.id])
  assert.deepEqual(app.vault.usableBy(inv.id), [])
  // The person's own view (no agent) still sees everything.
  assert.equal(app.vault.loginsFor('tienda.example').length, 1)
  cleanup()
})

test('cards: an agent pays only with a card it may use, and losing it stops the payment before filling', async () => {
  const { app, faro, compras, inv, desktop, ctx, cleanup } = setup()
  const card = await app.vault.addCard({ number: '4242424242424242', expMonth: '12', expYear: '2031', cvc: '123', name: 'Lupe', agents: [compras.id] })
  desktop.url = 'https://www.tienda.example/checkout'
  // Without a usable card there is nothing to approve: no card for the person.
  await assert.rejects(tool('payment_authorize').describe({ merchant: 'Tienda', amount: 12, currency: 'EUR', description: 'Libro' }, ctx(inv)), /No tienes ninguna tarjeta/)
  await assert.rejects(tool('payment_authorize').describe({ merchant: 'Tienda', amount: 12, currency: 'EUR', description: 'Libro' }, ctx(faro)), /No tienes ninguna tarjeta/)
  // Compras may: the card still asks (tier 3) and names the card.
  const c = ctx(compras)
  c.action = await tool('payment_authorize').describe({ merchant: 'Tienda', amount: 12, currency: 'EUR', description: 'Libro' }, c)
  assert.equal(c.action.tier, 3)
  assert.equal(c.action.details.Tarjeta, card.label)
  const r = await tool('payment_authorize').run({ merchant: 'Tienda', amount: 12, currency: 'EUR', description: 'Libro' }, c)
  const auth = /id (pay_\w+)/.exec(r.content)![1]!
  // The agent loses the card before it is filled: nothing reaches the page.
  app.vault.forgetAgent(compras.id)
  await assert.rejects(tool('browser_fill_card').run({ authorization: auth, number_ref: 'e9' }, c), /Ya no puedes pagar/)
  assert.ok(!desktop.sent.some((m) => m.op === 'fill' && m.params.kind === 'card'))
  cleanup()
})

test('deleting an agent takes its grants; what only it used goes too only when the person says so', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  const { call, close } = http(app)
  const shared = await app.vault.addLogin({ domain: 'a.example', username: 'u', password: 'x', agents: [faro.id, compras.id] })
  const onlyCompras = await app.vault.addLogin({ domain: 'b.example', username: 'u', password: 'x', agents: [compras.id] })
  const onlyInv = await app.vault.addCard({ number: '4242424242424242', expMonth: '1', expYear: '30', cvc: '123', name: 'L', agents: [inv.id] })
  // What it may use; she is asked about what only it could use.
  assert.deepEqual(app.vault.usableBy(compras.id).map((i) => i.id).sort(), [shared.id, onlyCompras.id].sort())
  // Kept: the item stays in the Cofre for nobody.
  assert.deepEqual((await call('DELETE', `/api/agents/${compras.id}`)).json, { ok: true, removed: 0, memories: 0 })
  assert.deepEqual(app.vault.get(shared.id).agents, [faro.id])
  assert.deepEqual(app.vault.get(onlyCompras.id).agents, [])
  assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM vault_grants WHERE agent_id = ?', compras.id)?.n, 0)
  // Removed: the person chose to take what only it used.
  assert.deepEqual((await call('DELETE', `/api/agents/${inv.id}?credentials=remove`)).json, { ok: true, removed: 1, memories: 0 })
  assert.throws(() => app.vault.get(onlyInv.id), /no encontrado/)
  assert.equal((await call('DELETE', `/api/agents/${faro.id}?credentials=remove`)).status, 400, 'the main agent cannot be deleted')
  assert.deepEqual(app.vault.get(shared.id).agents, [faro.id])
  close()
  cleanup()
})

test('upgrade: existing items stay usable by the main agent and by every agent that already used them, and the Cofre says so once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-indep-mig-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  const agent = (id: string, role = 'specialist', archived = 0) => db.insert('agents', { id, name: id, role, glyph: 'g', color: '#000', provider: 'p', model: 'm', archived, created_at: ts, updated_at: ts })
  agent('agt_faro', 'main')
  agent('agt_compras')
  agent('agt_inv')
  agent('agt_viajes')
  agent('agt_ida', 'specialist', 1)
  const item = (id: string, kind: string, label: string, domain?: string) => db.insert('vault_items', { id, kind, label, domains: JSON.stringify(domain ? [domain] : []), username: kind === 'login' ? 'lupe' : null, created_at: ts, updated_at: ts })
  item('vlt_tienda', 'login', 'Tienda', 'tienda.example')
  item('vlt_aero', 'login', 'Aerolínea', 'vuela.example')
  item('vlt_otra', 'login', 'Tienda', 'otra.example')
  item('vlt_visa', 'card', 'Visa ···· 4242')
  // Compras signed in to the shop (activity), Viajes was approved for the airline, Investigador paid with the Visa,
  // and an agent that is gone used the other shop.
  db.insert('activity', { id: 'act_1', agent_id: 'agt_compras', kind: 'credentials', title: 'Usó la cuenta Tienda en www.tienda.example', created_at: ts })
  db.insert('activity', { id: 'act_2', agent_id: 'agt_ida', kind: 'credentials', title: 'Usó la cuenta Tienda en otra.example', created_at: ts })
  db.insert('approvals', { id: 'apr_1', agent_id: 'agt_viajes', tool: 'browser_fill_login', category: 'credentials', tier: 3, title: 'x', details: JSON.stringify({ Sitio: 'vuela.example', Cuenta: 'Aerolínea' }), action_hash: 'h', status: 'approved', expires_at: ts, created_at: ts })
  db.insert('approvals', { id: 'apr_2', agent_id: 'agt_inv', tool: 'browser_fill_login', category: 'credentials', tier: 3, title: 'x', details: JSON.stringify({ Sitio: 'vuela.example', Cuenta: 'Aerolínea' }), action_hash: 'h', status: 'denied', expires_at: ts, created_at: ts })
  db.insert('approvals', { id: 'apr_3', agent_id: 'agt_inv', tool: 'browser_fill_login', category: 'credentials', tier: 3, title: 'x', details: 'no es json', action_hash: 'h', status: 'approved', expires_at: ts, created_at: ts })
  db.insert('ledger', { id: 'pay_1', agent_id: 'agt_inv', merchant: 'x', amount_cents: 100, currency: 'EUR', vault_item: 'vlt_visa', created_at: ts })
  // Replay the upgrade on this old data.
  const step = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE vault_grants'))
  assert.ok(step > 0)
  db.raw.exec("DROP TABLE vault_grants; DELETE FROM settings WHERE key = 'vault.grantsNotice'")
  db.raw.exec(MIGRATIONS[step]!)
  const who = (itemId: string) => db.all<{ agent_id: string }>('SELECT agent_id FROM vault_grants WHERE item_id = ? ORDER BY agent_id', itemId).map((r) => r.agent_id)
  assert.deepEqual(who('vlt_tienda'), ['agt_compras', 'agt_faro'])
  assert.deepEqual(who('vlt_aero'), ['agt_faro', 'agt_viajes'], 'approved yes, denied no')
  assert.deepEqual(who('vlt_otra'), ['agt_faro'], 'same label, other site; a deleted agent gets nothing')
  assert.deepEqual(who('vlt_visa'), ['agt_faro', 'agt_inv'])
  assert.deepEqual(db.setting('vault.grantsNotice', null as any)?.items, 4)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

// ── Su propio navegador ──

test('each agent browses in its own profile; the old shared one is the main agent\'s and stays his when the role moves', async () => {
  const { app, faro, compras, inv, desktop, ctx, cleanup } = setup()
  const opened = async (a: { id: string; name: string }) => {
    await tool('browser_open').run({ url: 'https://example.org/' }, ctx(a))
    return partition(desktop.sent.filter((m) => m.op === 'open').at(-1)!.params)
  }
  assert.equal(await opened(faro), 'persist:faro-agent')
  assert.equal(await opened(compras), `persist:agent-${compras.id}`)
  assert.equal(await opened(inv), `persist:agent-${inv.id}`)
  app.agents.update(compras.id, { role: 'main' })
  assert.equal(await opened(compras), `persist:agent-${compras.id}`, 'becoming main does not hand it the old sign-ins')
  assert.equal(await opened(faro), 'persist:faro-agent')
  assert.equal(app.db.setting(LEGACY_JAR, null), faro.id)
  cleanup()
})

// What the pages of an incognito chat leave in the agent's profile goes when the chat ends (desktop/src/incognito-traces.ts).
test('an incognito chat\'s browser opens say so, and when it ends the desktop is told which incognito chats are still there', async () => {
  const { app, faro, compras, desktop, ctx, cleanup } = setup()
  const forgets = () => desktop.sent.filter((m) => m.op === 'forgetIncognito').map((m) => m.params.keep)
  const ordinary = app.conversations.create(faro.id)
  const ending = app.conversations.create(faro.id)
  app.conversations.update(ending.id, { incognito: true })
  const staying = app.conversations.create(compras.id)
  app.conversations.update(staying.id, { incognito: true })
  await tool('browser_open').run({ url: 'https://93.184.216.34/' }, ctx(faro, ordinary.id))
  await tool('browser_open').run({ url: 'https://93.184.216.34/' }, ctx(faro, ending.id))
  const opens = desktop.sent.filter((m) => m.op === 'open')
  assert.equal(opens[0].params.incognito, undefined, 'an ordinary chat is not marked')
  assert.equal(opens[1].params.incognito, true)
  assert.equal(opens[1].params.agentId, faro.id, 'it still browses in the agent\'s own profile (its lent sign-ins)')
  // The chat ends: the desktop hears which incognito chats remain, never this one.
  const before = forgets().length
  assert.equal(endIncognito(app, { agentId: faro.id }), 1)
  await tick()
  assert.deepEqual(forgets().slice(before), [[staying.id]], 'the one that ended is not in the list; another agent\'s incognito chat is')
  cleanup()
})

test('a desktop that connects after an incognito chat ended clears its traces then', async () => {
  const { app, faro, desktop, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  app.conversations.update(chat.id, { incognito: true })
  const late = new FakeDesktop()
  app.bridge.attach(late as any)
  await tick()
  assert.deepEqual(late.sent.filter((m) => m.op === 'forgetIncognito').map((m) => m.params.keep), [[chat.id]], 'on connecting it is told which incognito chats exist')
  void desktop
  cleanup()
})

test('the main agent of an existing install owns the old profile from the first start, before anyone browses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-indep-boot-'))
  const first = new App({ dataDir: dir })
  const faro = first.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm' } as any)
  first.db.run("DELETE FROM settings WHERE key = 'browser.legacyJarAgent'")
  first.db.close()
  const again = new App({ dataDir: dir })
  assert.equal(again.db.setting(LEGACY_JAR, null), faro.id)
  assert.deepEqual(again.profiles.jar(faro.id), { agentId: faro.id, legacy: true })
  again.db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('«Su navegador»: its sites, «Cerrar sesión en este sitio» and «Borrar todo su navegador», in its own profile only', async () => {
  const { app, faro, compras, desktop, cleanup } = setup()
  const { call, close } = http(app)
  desktop.jars.set('persist:faro-agent', [{ site: 'amazon.es', signedIn: true, cookies: 7 }])
  desktop.jars.set(`persist:agent-${compras.id}`, [
    { site: 'tienda.example', signedIn: true, cookies: 3 },
    { site: 'doubleclick.net', signedIn: false, cookies: 1 },
    { site: '<script>', signedIn: true, cookies: 1 } as any,
  ])
  const mine = (await call('GET', `/api/agents/${compras.id}/browser`)).json
  assert.deepEqual(mine, { connected: true, legacy: false, storageCoverage: 'known-origins', sites: [{ site: 'tienda.example', signedIn: true, cookies: 3 }, { site: 'doubleclick.net', signedIn: false, cookies: 1 }] })
  assert.deepEqual((await call('GET', `/api/agents/${faro.id}/browser`)).json.sites.map((s: any) => s.site), ['amazon.es'], 'Faro keeps the sign-ins of the old profile')
  assert.equal((await call('POST', `/api/agents/${compras.id}/browser/sign-out`, { site: 'tienda.example/../x' })).status, 400)
  assert.equal((await call('POST', `/api/agents/${compras.id}/browser/sign-out`, { site: 'tienda.example' })).status, 200)
  const signout = desktop.sent.find((m) => m.op === 'signout')!
  assert.deepEqual(signout.params, { agentId: compras.id, legacy: false, site: 'tienda.example' })
  assert.deepEqual(desktop.jars.get('persist:faro-agent')!.length, 1, 'Faro is still signed in')
  assert.equal((await call('DELETE', `/api/agents/${compras.id}/browser`)).status, 200)
  assert.deepEqual(desktop.wiped, [`persist:agent-${compras.id}`])
  assert.equal((await call('GET', '/api/agents/agt_nadie/browser')).status, 404)
  // Without the Mac app: nothing to list, and nothing to wipe now.
  desktop.readyState = 3
  assert.deepEqual((await call('GET', `/api/agents/${compras.id}/browser`)).json, { connected: false, legacy: false, sites: [] })
  assert.equal((await call('DELETE', `/api/agents/${compras.id}/browser`)).status, 503)
  close()
  cleanup()
})

test('deleting an agent wipes its profile — later if the Mac app is away — and the old shared one is never handed on', async () => {
  const { app, faro, compras, inv, desktop, cleanup } = setup()
  app.profiles.jar(faro.id)
  // Connected: wiped at once.
  app.agents.archive(compras.id)
  await tick()
  assert.deepEqual(desktop.wiped, [`persist:agent-${compras.id}`])
  // Away: the wipe waits, and runs when the desktop connects again.
  desktop.readyState = 3
  app.agents.archive(inv.id)
  await tick()
  assert.deepEqual(app.profiles.pending(), [{ agentId: inv.id, legacy: false }])
  const back = new FakeDesktop()
  app.bridge.attach(back as any)
  await tick()
  assert.deepEqual(back.wiped, [`persist:agent-${inv.id}`])
  assert.deepEqual(app.profiles.pending(), [])
  // The owner of the old profile leaves (after the role moved): that profile is wiped, and nobody inherits it.
  const nuevo = app.agents.create({ template: 'research', provider: 'deepseek', model: 'm' } as any)
  app.agents.update(nuevo.id, { role: 'main' })
  app.agents.archive(faro.id)
  await tick()
  assert.deepEqual(back.wiped.at(-1), 'persist:faro-agent')
  assert.deepEqual(app.profiles.jar(nuevo.id), { agentId: nuevo.id, legacy: false })
  cleanup()
})


test('an incomplete private browser cleanup is visible once without recording private sites or conversations', async () => {
  const { app, desktop, cleanup } = setup()
  try {
    await tick()
    const before = app.db.all('SELECT * FROM notifications').length
    desktop.storagePreserved = true
    await app.profiles.forgetIncognito()
    const notices = app.db.all<any>('SELECT * FROM notifications ORDER BY created_at DESC')
    assert.equal(notices.length, before + 1)
    assert.match(notices[0].body, /datos del navegador|browser data/)
    assert.equal(notices[0].agent_id, null)
    await app.profiles.forgetIncognito()
    assert.equal(app.db.all('SELECT * FROM notifications').length, before + 1)
  } finally { cleanup() }
})

test('the private toggle awaits desktop classification and reports confirmation without opening a window', async () => {
  const { app, faro, desktop, cleanup } = setup()
  const { call, close } = http(app)
  try {
    await tick()
    const chat = app.conversations.create(faro.id)
    const changed = await call('PUT', `/api/conversations/${chat.id}/incognito`, { on: true })
    assert.equal(changed.status, 200)
    assert.equal(changed.json.incognito, true)
    assert.equal(changed.json.browserPrivacy, 'confirmed')
    const sync = desktop.sent.filter(m => m.op === 'forgetIncognito').at(-1)
    assert.deepEqual(sync.params.keep, [chat.id])
    assert.deepEqual(sync.params.uncertain, [])
    assert.equal(desktop.sent.some(m => m.op === 'open'), false)
    assert.deepEqual(app.db.setting('browser.privatePending', {}), {})
  } finally { close(); cleanup() }
})

test('offline private toggle persists honest pending state through chat deletion and reconciles uncertainty on reconnect', async () => {
  const { app, faro, desktop, cleanup } = setup()
  const { call, close } = http(app)
  try {
    await tick()
    desktop.readyState = 3
    const chat = app.conversations.create(faro.id)
    const before = app.db.all('SELECT * FROM notifications').length
    const changed = await call('PUT', `/api/conversations/${chat.id}/incognito`, { on: true })
    assert.equal(changed.status, 200)
    assert.equal(changed.json.incognito, true)
    assert.equal(changed.json.browserPrivacy, 'pending')
    assert.ok(app.db.setting<any>('browser.privatePending', {})[chat.id])
    const notice = app.db.all<any>('SELECT * FROM notifications').at(-1)
    assert.match(notice.title, /confirm/)
    assert.equal(JSON.stringify(notice).includes(chat.id), false)
    assert.equal(app.db.all('SELECT * FROM notifications').length, before + 1)
    endIncognito(app, { agentId: faro.id })
    await tick()
    assert.ok(app.db.setting<any>('browser.privatePending', {})[chat.id], 'individual closure must keep the offline cleanup debt')
    const back = new FakeDesktop()
    back.storagePreserved = true
    app.bridge.attach(back as any)
    await tick()
    const sync = back.sent.find(m => m.op === 'forgetIncognito')
    assert.deepEqual(sync.params.keep, [])
    assert.deepEqual(sync.params.uncertain, [{ sessionKey: chat.id, agentId: faro.id, legacy: true }])
    assert.deepEqual(app.db.setting('browser.privatePending', {}), {})
    assert.equal(app.db.all('SELECT * FROM notifications').length, before + 2)
  } finally { close(); cleanup() }
})

test('backup and export omit private synchronization IDs; restore keeps profile uncertainty and erase-all replaces it with wipes', async () => {
  const { app, faro, desktop, cleanup } = setup()
  const restoredDir = mkdtempSync(join(tmpdir(), 'faro-private-restore-'))
  let restored: InstanceType<typeof App> | undefined
  try {
    await tick()
    desktop.readyState = 3
    const chat = app.conversations.create(faro.id)
    app.conversations.update(chat.id, { incognito: true })
    assert.equal(await app.profiles.privateChanged(chat.id), 'pending')
    assert.equal(JSON.stringify(exportData(app.db)).includes(chat.id), false)
    const file = await app.backups.backup('private-pending')
    assert.ok(file)
    assert.equal(readFileSync(file).includes(Buffer.from(chat.id)), false, 'even SQLite free pages must omit the private chat ID')
    const copy = new DatabaseSync(file, { readOnly: true })
    try {
      const pending = JSON.parse((copy.prepare("SELECT value FROM settings WHERE key = 'browser.privatePending'").get() as { value: string }).value)
      assert.equal(Object.keys(pending).length, 1)
      assert.equal(Object.values<any>(pending)[0].agentId, faro.id)
      assert.equal(copy.prepare('SELECT id FROM conversations WHERE incognito = 1').get(), undefined)
    } finally { copy.close() }
    copyFileSync(file, join(restoredDir, 'faro.db'))
    restored = new App({ dataDir: restoredDir, realMac: false })
    const back = new FakeDesktop()
    back.storagePreserved = true
    restored.bridge.attach(back as any)
    await tick()
    const sync = back.sent.find(m => m.op === 'forgetIncognito')
    assert.equal(sync.params.uncertain.length, 1)
    assert.equal(sync.params.uncertain[0].agentId, faro.id)
    assert.equal(sync.params.uncertain[0].sessionKey.includes(chat.id), false)
    assert.deepEqual(restored.db.setting('browser.privatePending', {}), {})
    await eraseAll(app)
    assert.deepEqual(app.db.setting('browser.privatePending', {}), {})
    assert.equal(app.db.setting('browser.privatePendingNotified', false), false)
    assert.ok(app.profiles.pending().some(j => j.agentId === faro.id))
  } finally {
    restored?.backups.stop(); restored?.db.close()
    rmSync(restoredDir, { recursive: true, force: true })
    app.backups.stop(); cleanup()
  }
})
