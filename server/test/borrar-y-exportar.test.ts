import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/*
 * «Borrar todo» and «Exportar» (third audit, front borrar-y-exportar): the erase reaches the bank snapshot, Finanzas'
 * local copy of the budget and the plugins' data; every setting a service writes is erased or kept on purpose; the
 * export carries what the erase deletes (or says why not) and is written in pieces; a failure inside the erase does
 * not leave Faro refusing to start work. Every database and folder lives in a temp directory.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { eraseAll, eraseData, exportData, exportChunks, ERASED_TABLES, ERASED_SETTINGS, ERASED_SETTING_PREFIXES, KEPT_SETTINGS, EXPORTED_TABLES, NOT_EXPORTED } = await import('../src/gate/privacy.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

let hold: Promise<unknown> | undefined
PROVIDERS.push({
  id: 'fake-borrar',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(_req: ChatRequest): AsyncGenerator<StreamEvent> {
    if (hold) await hold
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-borrar-'))
  dirs.push(d)
  return d
}

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function setup() {
  const dir = tmp()
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-borrar', model: 'm', reasoning: 'off' } as any)
  return { app, agent, dir }
}

const count = (app: InstanceType<typeof App>, table: string, where = '1') => Number(app.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)!.n)

// ── B026, B124: the bank snapshot, Finanzas' copy, the plugins' data, the settings ───────────────────────────────

const ts = Math.floor(Date.now() / 1000)
const feed = { errors: [], accounts: [{ id: 'checking', name: 'Cuenta Nomina Privada', org: { domain: 'example.bank' }, currency: 'USD', balance: '1250.42', 'balance-date': ts, transactions: [{ id: 't1', posted: ts, amount: '-21.53', description: 'Comercio Privado SL' }] }] }
const claim = Buffer.from('https://bridge.simplefin.org/simplefin/claim/test-token').toString('base64')

/** The app's own banking service, reading a bank that is a function here. */
function withBank(app: InstanceType<typeof App>) {
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  return banking
}

test('erase: the bank snapshot, its audit and key, the banks\' credentials and the questions about her movements go; set-up and labels stay', async () => {
  const { app, agent, dir } = setup()
  const banking = withBank(app)
  await banking.connect('simplefin', { setupToken: claim })
  banking.setAccess(agent.id, 'transactions')
  await banking.forAgent(agent.id, 'transactions')
  app.db.setSetting('banking.review.questionConsultation.ask_1', { transactions: [{ transactionId: 't1', expectedFingerprint: 'f' }] })
  app.db.setSetting('banking.review.traversal', { cursor: 'x', cycles: 1 })
  app.db.setSetting('banking.review.capabilities-migrated', true)
  app.db.setSetting('finance.seen', { budget: 'Mi presupuesto', accounts: 3 })
  assert.equal((await banking.view()).accounts.length, 1, 'control: there is a snapshot to erase')
  assert.ok(await app.secrets.get('banking:encryption-key'))
  assert.ok(await app.secrets.get('banking:connection:simplefin'))
  assert.ok(app.db.setting('banking.audit', []).length)
  assert.equal(app.db.setting('banking.exposure', null), null, 'a read marks no agent: the mark is on the conversation that read it')

  await eraseAll(app, { workDir: join(dir, 'Trabajo') })

  for (const key of ['banking.sealed', 'banking.audit', 'banking.review.questionConsultation.ask_1', 'banking.review.traversal', 'finance.seen']) assert.equal(count(app, 'settings', `key = '${key}'`), 0, key)
  assert.equal(await app.secrets.get('banking:encryption-key'), undefined, 'the key that sealed the snapshot goes with it')
  assert.equal(await app.secrets.get('banking:connection:simplefin'), undefined, 'the bank\'s credentials go: a connection kept would bring the data back')
  const view = await banking.view()
  assert.deepEqual([view.accounts, view.transactions, view.history, view.connections], [[], [], [], []])
  assert.doesNotMatch(JSON.stringify(app.db.all('SELECT * FROM settings')), /Comercio Privado|Cuenta Nomina|1250\.42/)
  // Set-up stays: who may read the banks, the one-time migration flag.
  assert.equal(banking.access(agent.id), 'transactions')
  assert.equal(app.db.setting('banking.review.capabilities-migrated', false), true)
  app.db.close()
})

test('erase: a bank read that was in flight cannot bring the snapshot back after the erase', async () => {
  const { app, dir } = setup()
  let release!: () => void
  const slow = new Promise<void>((r) => (release = r))
  let reads = 0
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => {
    if (url.pathname.includes('/claim/')) return { status: 200, body: 'https://u:p@bridge.simplefin.org/simplefin' }
    if (++reads > 1) await slow
    return { status: 200, body: JSON.stringify(feed) }
  }))
  ;(app as any).banking = banking
  await banking.connect('simplefin', { setupToken: claim })
  // The last attempt was long ago: a read now is not skipped as too soon.
  const config = app.db.setting<{ connections: { attemptedAt: string | null }[] }>('banking.config', { connections: [] })
  app.db.setSetting('banking.config', { ...config, connections: config.connections.map((c) => ({ ...c, attemptedAt: '2020-01-01T00:00:00.000Z' })) })
  const reading = banking.syncWithOutcome('simplefin').catch(() => undefined)
  await until(() => reads > 1)
  const erasing = eraseAll(app, { workDir: join(dir, 'Trabajo') })
  release()
  await Promise.all([reading, erasing])
  assert.equal(count(app, 'settings', "key = 'banking.sealed'"), 0)
  assert.deepEqual((await banking.view()).accounts, [])
  app.db.close()
})

test('erase: Finanzas\' local copy of the budget and the plugins\' data/ folders are emptied; the plugin and the folders stay', async () => {
  const { app, dir } = setup()
  const copy = join(dir, 'actual')
  mkdirSync(join(copy, 'user-token'), { recursive: true })
  writeFileSync(join(copy, 'budget.sqlite'), 'gastos de la familia')
  writeFileSync(join(copy, 'user-token', 'db.sqlite'), 'x')
  const plugin = join(dir, 'plugins', 'mi-plugin')
  mkdirSync(join(plugin, 'data', 'sub'), { recursive: true })
  writeFileSync(join(plugin, 'plugin.json'), '{}')
  writeFileSync(join(plugin, 'data', 'lista.json'), '["cita con el medico"]')
  writeFileSync(join(plugin, 'data', 'sub', 'a.txt'), 'a')
  // A plugin folder that is a link out of the plugins folder is never followed.
  const outside = join(tmp(), 'fuera')
  mkdirSync(join(outside, 'data'), { recursive: true })
  writeFileSync(join(outside, 'data', 'mio.txt'), 'no se toca')
  const { symlinkSync } = await import('node:fs')
  symlinkSync(outside, join(dir, 'plugins', 'enlazado'))

  await eraseAll(app, { workDir: join(dir, 'Trabajo') })

  assert.deepEqual(readdirSync(copy), [], 'the copy is emptied in place (the folder is where the API writes next time)')
  assert.deepEqual(readdirSync(join(plugin, 'data')), [])
  assert.equal(readFileSync(join(plugin, 'plugin.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(outside, 'data', 'mio.txt'), 'utf8'), 'no se toca')
  app.db.close()
})

/** Every key a service writes through setSetting() or reads with setting(), from the source: a literal, a constant, or the start of a template. */
function settingKeysInSource(): Set<string> {
  const keys = new Set<string>()
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name)
      if (e.isDirectory()) walk(path)
      else if (path.endsWith('.ts')) {
        const text = readFileSync(path, 'utf8')
        const constants = new Map<string, string>()
        for (const m of text.matchAll(/(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*['"`]([a-zA-Z][\w.:-]*)['"`]/g)) constants.set(m[1]!, m[2]!)
        for (const m of text.matchAll(/(?:setSetting|\.setting)\s*(?:<[^()]*?>)?\(\s*(?:(['"`])([^'"`]+)\1|([A-Za-z_][\w.]*))/g)) {
          const literal = m[2] ?? constants.get(m[3]!)
          // A template that starts with a constant (`${PREFIX}${id}`) names that constant's family.
          const lead = literal && /^\$\{([A-Za-z_]\w*)\}/.exec(literal)
          const key = lead ? `${constants.get(lead[1]!) ?? ''}${literal!.slice(lead[0].length)}` : literal
          const start = key?.includes('${') ? key.slice(0, key.indexOf('${')) : key
          if (start) keys.add(start)
        }
      }
    }
  }
  walk(resolve(import.meta.dirname, '../src'))
  return keys
}

const inList = (list: readonly string[], key: string) => list.some((entry) => key === entry || (/[.:]$/.test(entry) && key.startsWith(entry)))

test('erase: every setting a service writes is erased or kept on purpose, and no list names one that is not written', () => {
  const keys = [...settingKeysInSource()]
  assert.ok(keys.length > 100, 'the scan finds the keys (a broken scan must not pass)')
  const erased = (k: string) => ERASED_SETTINGS.includes(k) || ERASED_SETTING_PREFIXES.some((p) => k.startsWith(p))
  const kept = (k: string) => inList(Object.keys(KEPT_SETTINGS), k)
  assert.deepEqual(keys.filter((k) => !erased(k) && !kept(k)), [], 'a new setting must be erased (ERASED_SETTINGS) or kept on purpose (KEPT_SETTINGS)')
  assert.deepEqual(keys.filter((k) => erased(k) && kept(k)), [], 'a setting is erased or kept, not both')
  const unused = (list: readonly string[]) => list.filter((entry) => !keys.some((k) => k === entry || (/[.:]$/.test(entry) && k.startsWith(entry))))
  // (The prefixes of erased families are written with computed names the scan cannot read; the next test checks them.)
  assert.deepEqual(unused([...ERASED_SETTINGS, ...Object.keys(KEPT_SETTINGS)]), [])
})

test('erase: every setting in the erased lists is gone after it, and the kept ones are not touched', () => {
  const { app } = setup()
  const written = [...ERASED_SETTINGS, ...ERASED_SETTING_PREFIXES.map((p) => `${p}x1`)]
  for (const key of written) app.db.setSetting(key, 'dato privado')
  app.db.setSetting('banking.grants', { a: 'balances' })
  app.db.setSetting('mcp.money.test-connector', true)
  app.db.setSetting('ui.language', 'es')
  app.db.setSetting('banking.review.capabilities-migrated', true)
  eraseData(app.db, app.options.dataDir)
  assert.deepEqual(written.filter((key) => count(app, 'settings', `key = '${key}'`)), [])
  for (const key of ['banking.grants', 'mcp.money.test-connector', 'ui.language', 'banking.review.capabilities-migrated']) assert.equal(count(app, 'settings', `key = '${key}'`), 1, key)
  app.db.close()
})

// ── B046: the export carries what the erase deletes ─────────────────────────────────────────────────────────────────

test('export: every table «Borrar todo» empties (and the Cofre\'s labels) is exported or has a stated reason', () => {
  const { app } = setup()
  const everything = [...ERASED_TABLES, 'vault_items']
  assert.deepEqual(everything.filter((t) => !(t in EXPORTED_TABLES) && !(t in NOT_EXPORTED)), [], 'a table that holds her data is exported or left out on purpose')
  assert.deepEqual(everything.filter((t) => t in EXPORTED_TABLES && t in NOT_EXPORTED), [])
  assert.deepEqual([...Object.keys(EXPORTED_TABLES), ...Object.keys(NOT_EXPORTED)].filter((t) => !everything.includes(t)), [], 'no list names a table that is not erased')
  for (const [table, why] of Object.entries(NOT_EXPORTED)) assert.ok(why.length > 20, `${table}: a reason`)
  const out = exportData(app.db) as Record<string, unknown>
  for (const [table, key] of Object.entries(EXPORTED_TABLES)) assert.ok(key in out, `${table} is said to be in «${key}»`)
  app.db.close()
})

test('export: standing instructions, settings history, name and city, rhythm, Bitácora, payments, approvals, notices, questions, checks, presence and the Cofre\'s labels are in it; never a secret', async () => {
  const { app, agent } = setup()
  const t = new Date().toISOString()
  app.db.insert('standing_instructions', { id: 'si_1', kind: 'always', scope: '', text: 'Avísame antes de gastar', quote: 'avísame siempre antes de gastar', created_at: t })
  app.db.insert('settings_history', { name: 'user.city', old_value: '"Lima"', new_value: '"Quito"', origin: 'mac', at: t })
  app.db.setSetting('user.name', 'Lupe Marmota')
  app.db.setSetting('user.city', 'Quito')
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:00' })
  app.db.insert('presence', { at: t, device: 'mac-sala', reason: 'active' })
  app.activity.add(agent.id, 'note', 'Anoté la cita del dentista', {})
  app.db.insert('ledger', { id: 'led_1', agent_id: agent.id, merchant: 'Libreria Azul', amount_cents: 1999, currency: 'EUR', description: 'Un libro', status: 'authorized', created_at: t })
  app.db.insert('payment_attempts', { intent_key: 'k1', ledger_id: 'led_1' })
  app.db.insert('approvals', { id: 'ap_1', agent_id: agent.id, tool: 'pay', category: 'payment', tier: 2, title: 'Pagar a Libreria Azul', details: '{"importe":"19,99"}', action: '{"secretoDeLaAccion":1}', action_hash: 'h', status: 'approved', expires_at: t, created_at: t })
  app.db.insert('notifications', { id: 'nt_1', agent_id: agent.id, title: 'Recordatorio del banco', body: 'Cuenta Nomina', created_at: t })
  app.db.insert('asks', { id: 'ask_1', agent_id: agent.id, thread: 'x', question: '¿Vas al medico?', answer: 'si, el martes', status: 'answered', expires_at: t, created_at: t, updated_at: t })
  app.db.insert('checks', { id: 'chk_1', agent_id: agent.id, due_at: t, reason: 'r', what: 'Mirar la cita', created_at: t })
  app.db.insert('automation_proposals', { id: 'prop_1', signature: 's', title: 'Cada lunes revisar gastos', created_at: t })
  app.db.insert('vault_items', { id: 'v_1', kind: 'login', label: 'Mi banco', domains: '["banco.example"]', username: 'lupe@example.com', last4: '4242', created_at: t, updated_at: t })
  app.db.insert('vault_use', { id: 'vu_1', item_id: 'v_1', agent_id: agent.id, reason: 'entrar a ver el saldo', result: 'ok', created_at: t })
  await app.secrets.set('vault:v_1', 'contraseña-secretisima')
  const text = JSON.stringify(exportData(app.db))
  for (const marker of ['Avísame antes de gastar', '"Quito"', 'Lupe Marmota', '23:00', 'mac-sala', 'cita del dentista', 'Libreria Azul', 'Pagar a Libreria Azul', '19,99', 'Recordatorio del banco', 'si, el martes', 'Mirar la cita', 'Cada lunes revisar gastos', 'Mi banco', 'banco.example', 'lupe@example.com', '4242', 'entrar a ver el saldo']) assert.ok(text.includes(marker), marker)
  assert.ok(!text.includes('contraseña-secretisima'), 'no secret')
  assert.ok(!text.includes('secretoDeLaAccion'), 'the card is exported, not the raw arguments')
  app.db.close()
})

test('export: her banks are in it (accounts, movements, categories, audit), never a credential', async () => {
  const { app, agent } = setup()
  const banking = withBank(app)
  await banking.connect('simplefin', { setupToken: claim })
  banking.setAccess(agent.id, 'transactions')
  const text = (await exported(app))
  const out = JSON.parse(text)
  assert.equal(out.banking.accounts[0].name, 'Cuenta Nomina Privada')
  assert.equal(out.banking.transactions[0].description, 'Comercio Privado SL')
  assert.equal(out.banking.connections[0].provider, 'simplefin')
  assert.ok(out.banking.audit.length)
  assert.doesNotMatch(text, /u:p@|test-token|encryption/)
  // A snapshot that cannot be opened is said so, and the rest of the export still comes.
  await app.secrets.delete('banking:encryption-key')
  const broken = JSON.parse((await exported(app)))
  assert.equal(broken.banking.unreadable, true)
  assert.ok(Array.isArray(broken.conversations))
  app.db.close()
})

/** The export text, the pieces put together. */
async function exported(app: InstanceType<typeof App>) {
  let text = ''
  for await (const piece of exportChunks(app)) text += piece
  return text
}

// ── B065: the export is written in pieces ───────────────────────────────────────────────────────────────────────────

function history(app: InstanceType<typeof App>, agentId: string, conversations: number, messages: number, size: number) {
  const body = 'x'.repeat(size)
  for (let c = 0; c < conversations; c++) {
    const chat = app.conversations.create(agentId)
    for (let i = 0; i < messages; i++) app.conversations.add(chat.id, { role: i % 2 ? 'assistant' : 'user', content: `${c}:${i} ${body}`, source: 'mac' })
  }
}

test('export: the pieces make the same JSON as exportData, a page of messages at a time, never the whole history in one', async () => {
  const { app, agent } = setup()
  history(app, agent.id, 3, 450, 20_000)
  const sizes: number[] = []
  let text = ''
  for await (const chunk of exportChunks(app)) {
    sizes.push(chunk.length)
    text += chunk
  }
  const streamed = JSON.parse(text)
  const whole = JSON.parse(JSON.stringify(exportData(app.db)))
  delete streamed.exportedAt
  delete whole.exportedAt
  assert.deepEqual(streamed.banking, { connections: [], accounts: [], transactions: [], history: [], categoryRules: [], audit: [] })
  delete streamed.banking
  assert.deepEqual(streamed, whole)
  assert.equal(whole.conversations.reduce((n: number, c: any) => n + c.messages.length, 0), 1350)
  // 1350 messages of 20 KB (27 MB): no piece is more than a page of them.
  const total = sizes.reduce((a, b) => a + b, 0)
  assert.ok(total > 25_000_000)
  assert.ok(Math.max(...sizes) < 200 * 21_000 + 1000, `largest piece ${Math.max(...sizes)}`)
  assert.ok(sizes.length >= 12, `${sizes.length} pieces`)
  app.db.close()
})

test('export: an incognito chat is not exported, and an empty history is still valid JSON', async () => {
  const { app, agent } = setup()
  const chat = app.conversations.create(agent.id)
  app.conversations.update(chat.id, { incognito: true })
  app.conversations.add(chat.id, { role: 'user', content: 'cosa-de-incognito', source: 'mac' })
  const text = (await exported(app))
  assert.ok(!text.includes('cosa-de-incognito'))
  assert.deepEqual(JSON.parse(text).conversations.filter((c: any) => c.id === chat.id), [])
  app.db.close()
})

async function serve(app: InstanceType<typeof App>) {
  const auth = new Auth(app.db, { admin: 'a'.repeat(32), strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  after(() => server.close())
  return { get: (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${'a'.repeat(32)}` } }) }
}

test('export: GET /api/export sends the pieces as they come (no length up front) and the body parses as the whole export', async () => {
  const { app, agent } = setup()
  history(app, agent.id, 1, 400, 5_000)
  const api = await serve(app)
  const res = await api.get('/api/export')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(res.headers.get('content-length'), null)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const out = (await res.json()) as any
  assert.equal(out.app, 'Faro')
  assert.equal(out.conversations.find((c: any) => c.messages.length).messages.length, 400)
  app.db.close()
})

test('export: the waits for the client to catch up leave no listener behind on the response (C110/C113)', async () => {
  const { app, agent } = setup()
  // Twelve pages of 200 messages, each far over the socket's high-water mark: one backpressure wait per page.
  history(app, agent.id, 1, 2_400, 5_000)
  const api = await serve(app)
  const warnings: string[] = []
  const note = (w: Error) => void warnings.push(`${w.name}: ${w.message}`)
  process.on('warning', note)
  try {
    const res = await api.get('/api/export')
    assert.equal(res.status, 200)
    const out = (await res.json()) as any
    assert.equal(out.conversations.find((c: any) => c.messages.length).messages.length, 2_400)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(warnings.filter((w) => /MaxListenersExceeded/.test(w)), [])
  } finally {
    process.off('warning', note)
  }
  app.db.close()
})

test('export: a failure before the first piece is a plain error answer; one half way cuts the connection, never a file that looks whole', async () => {
  const { app, agent } = setup()
  history(app, agent.id, 1, 450, 100)
  const api = await serve(app)
  const exportData = app.banking.exportData.bind(app.banking)
  app.banking.exportData = async () => { throw new Error('banco roto') }
  const early = await api.get('/api/export')
  assert.equal(early.status, 500)
  const error = ((await early.json()) as any).error
  assert.ok(error)
  assert.doesNotMatch(error, /banco roto/)
  app.banking.exportData = exportData
  // The second page of messages fails.
  const all = app.db.all.bind(app.db)
  ;(app.db as any).all = (sql: string, ...params: any[]) => {
    if (sql.includes('m.seq > ?') && Number(params[1]) > 0) throw new Error('disco lleno')
    return all(sql, ...(params as []))
  }
  const late = await api.get('/api/export')
  assert.equal(late.status, 200)
  await assert.rejects(late.text(), 'the body ends in an error, not in a closed document')
  ;(app.db as any).all = all
  app.db.close()
})

// ── B103: a failure inside the erase does not leave work refused ─────────────────────────────────────────────────

test('erase: a failure while settling a conversation does not leave Faro refusing routines and delegated work until a restart', async () => {
  const { app, agent, dir } = setup()
  let release!: () => void
  hold = new Promise<void>((r) => (release = r))
  const chat = app.conversations.create(agent.id)
  app.runtime.send(chat.id, { text: 'Hola', source: 'mac' })
  await until(() => app.runtime.running().includes(chat.id))
  const expire = app.approvals.expireForConversation.bind(app.approvals)
  app.approvals.expireForConversation = () => { throw new Error('database is locked') }
  try {
    await eraseAll(app, { workDir: join(dir, 'Trabajo') })
  } finally {
    app.approvals.expireForConversation = expire
    hold = undefined
    release()
  }
  assert.equal((app.runtime as any).erasing, false, 'work may start again')
  assert.equal(count(app, 'conversations', `id = '${chat.id}'`), 0, 'the rest of the erase went on')
  app.db.close()
})

test('erase: when the erase itself throws, work may start again', async () => {
  const { app, dir } = setup()
  app.runtime.eraseAll = () => {
    ;(app.runtime as any).erasing = true
    throw new Error('disk full')
  }
  await assert.rejects(eraseAll(app, { workDir: join(dir, 'Trabajo') }), /disk full/)
  assert.equal((app.runtime as any).erasing, false)
  app.db.close()
})
