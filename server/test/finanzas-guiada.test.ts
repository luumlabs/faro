import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Actual guided by the agent (docs/auditoria-ui/plan.md W4, 04-actual): Finanzas connects only what works and says what
 * happened (A5); one session kept and closed, «Actual está ocupado» after retries (M1, M2); Faro creates «Mi
 * presupuesto» in Spanish (A2); the tools sit at the right tier and never ask, in either mode, also after reading the
 * untrusted screen; the view opens only for her at the Mac; «Listo» resumes the conversation once and × nothing; and a
 * whole guided conversation with a scripted model. Every database lives in a temp folder; no real Actual is reached
 * (fetch and @actual-app/api are stand-ins); nothing here touches the person's data, her Actual or her app.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')
const { Policy, isMoney } = await import('../src/gate/policy.ts')
const { Finance, BUDGET, ActualViewBridge, wireActualView, actualView } = await import('../src/services/finance.ts')
const { financeTools, screenText, personAtMac } = await import('../src/tools/finance.ts')
const { actualInstaller, ActualBusy } = await import('../src/services/actual-install.ts')
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { ActualApi, ViewChannel } from '../src/services/finance.ts'
import type { SecretStore } from '../src/secrets.ts'

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `faro-fin-${p}-`))
  dirs.push(d)
  return d
}

class MemorySecrets implements SecretStore {
  data = new Map<string, string>()
  async get(name: string) {
    return this.data.get(name)
  }
  async set(name: string, value: string) {
    this.data.set(name, value)
  }
  async delete(name: string) {
    this.data.delete(name)
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const URL_ = 'http://127.0.0.1:5196'

/** Actual's HTTP side (sign-in and sign-out): `mode` makes it something else, unset, or busy. */
function fakeServer(password = 'clave') {
  const s = { mode: 'ok' as 'ok' | 'not-actual' | 'unset' | 'busy', logins: 0, logouts: [] as string[], valid: new Set<string>() }
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (s.mode === 'busy') return new Response('Too many requests, please try again later.', { status: 429 })
    if (s.mode === 'not-actual') return new Response('<html>hola</html>', { status: 200 })
    switch (url.pathname) {
      case '/account/needs-bootstrap':
        return json({ status: 'ok', data: { bootstrapped: s.mode !== 'unset' } })
      case '/account/login': {
        if (body?.password !== password) return json({ status: 'error', reason: 'invalid-password' }, 400)
        const token = `tok-${++s.logins}`
        s.valid.add(token)
        return json({ status: 'ok', data: { token } })
      }
      case '/account/logout':
        s.logouts.push(body?.token)
        s.valid.delete(body?.token)
        return json({ status: 'ok', data: {} })
    }
    return json({}, 404)
  }) as typeof fetch
  return { s, fetch: f }
}

/** @actual-app/api's stand-in: budgets, accounts, categories, preferences and imports, all in memory. */
function fakeApi(server: ReturnType<typeof fakeServer>['s'], o: { budgets?: { groupId: string; name: string }[]; accounts?: any[]; busyTimes?: number } = {}) {
  const state = {
    budgets: [...(o.budgets ?? [])],
    accounts: [...(o.accounts ?? [])],
    prefs: {} as Record<string, string>,
    groups: [{ id: 'inc', name: 'Income', is_income: true, categories: [{ id: 'c-inc', name: 'Income' }, { id: 'c-start', name: 'Starting Balances' }] }] as any[],
    imports: [] as string[],
    inits: 0,
    downloads: [] as string[],
    bankSyncs: 0,
    busy: o.busyTimes ?? 0,
    open: false,
  }
  const api: ActualApi = {
    async init(c) {
      state.inits++
      if (!server.valid.has(c.sessionToken)) throw Object.assign(new Error('Authentication failed: invalid or expired session token'), { code: 'token-expired' })
      state.open = true
    },
    async shutdown() {
      state.open = false
    },
    async getBudgets() {
      if (state.busy > 0) {
        state.busy--
        throw new Error('Too many requests, please try again later.')
      }
      return state.budgets.map((b) => ({ ...b, cloudFileId: `f-${b.groupId}` }))
    },
    async downloadBudget(id) {
      state.downloads.push(id)
    },
    async runImport(name, fn) {
      state.imports.push(name)
      await fn()
      state.budgets.push({ groupId: `g-${state.budgets.length + 1}`, name })
    },
    async sync() {},
    async runBankSync() {
      state.bankSyncs++
      return {}
    },
    async getAccounts() {
      if (state.busy > 0) {
        state.busy--
        throw new Error('Too many requests, please try again later.')
      }
      return state.accounts
    },
    async getAccountBalance(id) {
      return state.accounts.find((a) => a.id === id)?.cents ?? 0
    },
    async createAccount(a, cents) {
      const id = `acc-${state.accounts.length + 1}`
      state.accounts.push({ id, name: a.name, offbudget: !!a.offbudget, closed: false, cents: cents ?? 0 })
      return id
    },
    async getTransactions() {
      return []
    },
    async getPayees() {
      return []
    },
    async getCategories() {
      return state.groups.flatMap((g) => g.categories)
    },
    async getCategoryGroups() {
      return state.groups
    },
    async createCategoryGroup(g) {
      const id = `grp-${state.groups.length}`
      state.groups.push({ id, name: g.name, is_income: !!g.is_income, categories: [] })
      return id
    },
    async updateCategoryGroup(id, fields) {
      Object.assign(state.groups.find((g) => g.id === id)!, fields)
    },
    async createCategory(c) {
      const id = `cat-${Math.random().toString(36).slice(2, 8)}`
      state.groups.find((g) => g.id === c.group_id)!.categories.push({ id, name: c.name })
      return id
    },
    async updateCategory(id, fields) {
      for (const g of state.groups) for (const c of g.categories) if (c.id === id) Object.assign(c, fields)
    },
    async setPreference(id, value) {
      state.prefs[id] = value
    },
    q: (table: string) => ({ table, select: (cols: string[]) => ({ table, cols }) }),
    async aqlQuery() {
      return { data: state.accounts.map((a) => ({ id: a.id, closed: a.closed, account_sync_source: a.bank ? 'simpleFin' : null, last_sync: a.bank ? '2026-11-03T10:00:00.000Z' : null })) }
    },
  }
  return { api, state }
}

function finance(o: { budgets?: { groupId: string; name: string }[]; accounts?: any[]; busyTimes?: number; password?: string } = {}) {
  const dir = tmp('svc')
  const db = new Db(dir)
  const secrets = new MemorySecrets()
  const server = fakeServer(o.password ?? 'clave')
  const fake = fakeApi(server.s, o)
  const fin = new Finance(db, secrets, dir, { loadApi: async () => fake.api, fetch: server.fetch, retryMs: [1, 1] })
  return { db, secrets, server: server.s, api: fake.state, fin, close: () => db.close() }
}

// ── Connecting by hand: nothing kept until it works, and it says what happened (A5) ──

test('configure: an address that is not Actual, one without a password, or a wrong password keep nothing', async () => {
  const f = finance()
  try {
    f.server.mode = 'not-actual'
    await assert.rejects(f.fin.configure({ serverURL: URL_, password: 'clave' }), /No encontré Actual/)
    f.server.mode = 'unset'
    await assert.rejects(f.fin.configure({ serverURL: URL_, password: 'clave' }), /aún no tiene contraseña/)
    f.server.mode = 'ok'
    await assert.rejects(f.fin.configure({ serverURL: URL_, password: 'otra' }), /no es correcta/)
    await assert.rejects(f.fin.configure({ serverURL: 'localhost:5006', password: 'clave' }), /http:\/\//)
    assert.equal(f.db.setting('finance.actual', undefined), undefined, 'no address kept')
    assert.equal(f.secrets.data.size, 0, 'no password kept')
  } finally {
    f.close()
  }
})

test('configure: «Conectado · 1 presupuesto» takes it at once; «Conectado, aún sin presupuesto» says so', async () => {
  const one = finance({ budgets: [{ groupId: 'g1', name: 'Casa' }] })
  try {
    const r = await one.fin.configure({ serverURL: `${URL_}/`, password: 'clave' })
    assert.equal(r.message, 'Conectado · 1 presupuesto')
    assert.deepEqual(one.db.setting('finance.actual', null), { serverURL: URL_, syncId: 'g1', name: 'Casa' })
    assert.equal(await one.secrets.get('actual:password'), 'clave')
    assert.equal(r.configured, true)
  } finally {
    one.close()
  }
  const none = finance()
  try {
    const r = await none.fin.configure({ serverURL: URL_, password: 'clave' })
    assert.equal(r.message, 'Conectado, aún sin presupuesto')
    assert.equal(r.configured, false)
    assert.deepEqual(none.db.setting('finance.actual', null), { serverURL: URL_ })
  } finally {
    none.close()
  }
})

// ── Sessions and limits (M1, M2, B2) ──

test('one session: Faro signs in once, reuses it, signs in again only if it expired, and signs out at the end', async () => {
  const f = finance({ budgets: [{ groupId: 'g1', name: 'Mi presupuesto' }], accounts: [{ id: 'a1', name: 'Nómina', offbudget: false, closed: false, cents: 248766 }] })
  try {
    await f.fin.configure({ serverURL: URL_, password: 'clave' })
    await f.fin.accounts()
    await f.fin.accounts()
    await f.fin.summary()
    assert.equal(f.server.logins, 1, 'configure’s session is the one every read uses')
    // Actual forgot it (a restart, a new password): one new sign-in, then on as before.
    f.server.valid.clear()
    await f.fin.accounts()
    assert.equal(f.server.logins, 2)
    await f.fin.endSession()
    assert.deepEqual(f.server.logouts, ['tok-2'])
  } finally {
    f.close()
  }
})

test('busy: Actual’s «too many requests» is waited out, then said plainly; a 429 at sign-in too', async () => {
  const f = finance({ budgets: [{ groupId: 'g1', name: 'Mi presupuesto' }], accounts: [{ id: 'a1', name: 'Nómina', offbudget: false, closed: false, cents: 100 }] })
  try {
    await f.fin.configure({ serverURL: URL_, password: 'clave' })
    f.api.busy = 2
    assert.equal((await f.fin.accounts()).length, 1, 'two waits, then it answered')
    f.api.busy = 10
    await assert.rejects(f.fin.accounts(), (e: any) => e instanceof ActualBusy && e.message === 'Actual está ocupado; lo intento en un minuto.')
    f.api.busy = 0
    await f.fin.endSession()
    f.server.mode = 'busy'
    await assert.rejects(f.fin.accounts(), (e: any) => e instanceof ActualBusy)
  } finally {
    f.close()
  }
})

// ── The budget Faro creates (A2) ──

test('«Mi presupuesto»: created in Spanish, with Spanish formats, and connected; never a second one', async () => {
  const f = finance()
  try {
    await f.fin.configure({ serverURL: URL_, password: 'clave' })
    const b = await f.fin.createBudget()
    assert.equal(b.created, true)
    assert.equal(b.name, 'Mi presupuesto')
    assert.deepEqual(f.api.imports, ['Mi presupuesto'])
    assert.deepEqual(f.api.prefs, { numberFormat: 'dot-comma', dateFormat: 'dd/MM/yyyy', firstDayOfWeekIdx: '1' })
    const names = (g: string) => f.api.groups.find((x) => x.name === g)?.categories.map((c: any) => c.name)
    assert.deepEqual(names('Gastos'), ['Casa', 'Comida', 'Transporte', 'Facturas', 'Ocio', 'Salud'])
    assert.deepEqual(names('Ahorro'), ['Ahorro'])
    assert.deepEqual(names('Ingresos'), ['Ingresos', 'Starting Balances'], 'income renamed; Actual’s own opening-balance category kept')
    assert.deepEqual(f.db.setting('finance.actual', null), { serverURL: URL_, syncId: b.syncId, name: 'Mi presupuesto' })
    // Asked again (the agent, a retry): the one there is used.
    const again = await f.fin.createBudget()
    assert.equal(again.created, false)
    assert.equal(f.api.imports.length, 1)
    assert.equal(BUDGET.groups.flatMap((g) => g.categories).length + 1, 8, 'Casa, Comida, Transporte, Facturas, Ocio, Salud, Ahorro e Ingresos')
  } finally {
    f.close()
  }
})

test('finance_sync is honest: no linked bank, no pretending (B4); a manual account is created with its balance', async () => {
  const f = finance({ budgets: [{ groupId: 'g1', name: 'Mi presupuesto' }] })
  try {
    await f.fin.configure({ serverURL: URL_, password: 'clave' })
    assert.equal(await f.fin.syncBanks(), 'No hay bancos enlazados; puedes importar un extracto.')
    assert.equal(f.api.bankSyncs, 0)
    const acc = await f.fin.createAccount({ name: ' Cuenta Nómina ', balance: 2487.66 })
    assert.equal(acc.name, 'Cuenta Nómina')
    assert.equal(f.api.accounts[0].cents, 248766)
    await assert.rejects(f.fin.createAccount({ name: '   ' }), /nombre/)
    f.api.accounts.push({ id: 'b1', name: 'Banco', offbudget: false, closed: false, cents: 0, bank: true })
    assert.match(await f.fin.syncBanks(), /tu cuenta enlazada/)
    assert.equal(f.api.bankSyncs, 1)
    const sum = await f.fin.summary()
    assert.equal(sum.linked, 1)
    assert.equal(sum.total, 2487.66)
    assert.equal(sum.accounts.length, 2)
    assert.equal((f.db.setting('finance.seen', null) as any).accounts, 2)
  } finally {
    f.close()
  }
})

test('nothing configured: the errors offer the next step', async () => {
  const f = finance()
  try {
    await assert.rejects(f.fin.accounts(), /Si quieres, lo preparo yo/)
    f.db.setSetting('finance.actual', { serverURL: URL_ })
    await assert.rejects(f.fin.accounts(), /Aún no hay presupuesto\. Si quieres, lo creo yo\./)
  } finally {
    f.close()
  }
})

// ── The tools: tier, and never a question in either mode (also after the untrusted screen) ──

test('tools: finance reads and research are tier 0, local changes tier 1; none is money', () => {
  const dir = tmp('gate')
  const db = new Db(dir)
  try {
    const p = new Policy(db)
    const tiers: Record<string, number> = { actual_status: 0, actual_screen: 0, actual_point: 0, finance_accounts: 0, finance_transactions: 0, actual_setup: 1, actual_open: 1, finance_sync: 1, finance_create_account: 1, finance_review_candidates: 0, finance_categorize: 1, finance_confirm_categories: 1, finance_merchant_search: 0, finance_ask: 0 }
    const groups: Record<string, string> = { finance_merchant_search: 'web', finance_ask: 'notify' }
    assert.deepEqual(financeTools.map((t) => t.name).sort(), Object.keys(tiers).sort())
    for (const t of financeTools) {
      const group = groups[t.name] ?? 'finance'
      assert.equal(t.group, group, t.name)
      const a = t.describe({ place: 'cuentas', step: 'Paso 1', name: 'Nómina', target: 'Import' } as any, {} as any) as any
      assert.equal(a.category, group, t.name)
      assert.equal(a.tier, tiers[t.name], t.name)
      assert.equal(isMoney(a), false, t.name)
      // Review opt-in, identity, grants and evidence are enforced by FinanceReview and tested in finance-review.test.ts.
      for (const mode of ['ask', 'auto']) {
        db.setSetting('autonomy', mode)
        for (const tainted of [false, true]) assert.equal(p.evaluate('agt_1', a, tainted).effect, 'allow', `${t.name} ${mode} tainted=${tainted}`)
      }
    }
  } finally {
    db.close()
  }
})

test('actual_screen: without the view it says so; with it, never a field’s value', () => {
  assert.match(screenText({ open: false }), /no está abierta/)
  const text = screenText({ open: true, title: 'Actual', path: '/accounts', text: 'Cuentas', lines: ['[ae3] textbox "Token de SimpleFIN" value="abc-secreto"', '[ae4] button "Import"'] })
  assert.doesNotMatch(text, /abc-secreto/)
  assert.match(text, /\[ae4\] button "Import"/)
})

// ── The view's bridge: «Listo» resumes once, × resumes nothing, every session ends ──

function fakeDesktop() {
  const sent: any[] = []
  let listener: (m: any) => void = () => {}
  let open = false
  const channel: ViewChannel = {
    send: (m: any) => {
      sent.push(m)
      // The Mac app answers what the server asks.
      if (m.type === 'actual.open') queueMicrotask(() => listener({ type: 'actual.reply', id: m.id, ok: true, value: open ? { opened: false, updated: true } : ((open = true), { opened: true, updated: false }) }))
      if (m.type === 'actual.screen') queueMicrotask(() => listener({ type: 'actual.reply', id: m.id, ok: true, value: open ? { open: true, title: 'Actual', path: '/accounts', text: 'Cuentas · Añadir cuenta', lines: ['[ae2] button "Añadir cuenta"', '[ae5] textbox "Nombre" value="mio"'] } : { open: false } }))
      if (m.type === 'actual.close') open = false
      return true
    },
    on: (_e: 'message', l: (m: any) => void) => {
      listener = l
    },
  }
  return { sent, channel, say: (m: any) => listener(m), close: () => (open = false) }
}

test('bridge: «Listo» resumes the conversation that opened it once, with the note; × resumes nothing; sessions end', async () => {
  const d = fakeDesktop()
  const resumed: { id: string; note: string }[] = []
  const loggedOut: string[] = []
  let n = 0
  const bridge = new ActualViewBridge(d.channel, {
    session: async () => ({ origin: URL_, token: `vista-${++n}` }),
    logout: async (_o, token) => void loggedOut.push(token),
    resume: (id, note) => resumed.push({ id, note }),
    desktop: true,
  })
  const r = await bridge.open({ place: 'cuentas', step: 'Paso 1 de 2 · Crea tu cuenta', conversationId: 'cnv_a' })
  assert.deepEqual(r, { opened: true, updated: false })
  // The main process asks for the view's session: it gets one, and nobody else ever sees it.
  d.say({ type: 'actual.session', id: 7 })
  await new Promise((r) => setTimeout(r, 5))
  const answer = d.sent.find((m) => m.type === 'actual.session:result')
  assert.equal(answer.token, 'vista-1')
  assert.equal(answer.origin, URL_)
  assert.ok(!d.sent.some((m) => m.type === 'actual.open' && JSON.stringify(m).includes('vista-')), 'no session in what opens it')
  // «Listo», twice (a double click): one resume.
  await bridge.handle({ type: 'actual.done', conversationId: 'cnv_a' })
  await bridge.handle({ type: 'actual.done', conversationId: 'cnv_a' })
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0]!.id, 'cnv_a')
  assert.equal(resumed[0]!.note, '[Tu persona pulsó «Listo» en Actual. Mira con actual_status cómo quedó y sigue.]')
  assert.deepEqual(loggedOut, ['vista-1'])
  // Opened again, closed with ×: nothing resumes, the session ends.
  d.close()
  await bridge.open({ place: 'importar', step: 'Paso 2', conversationId: 'cnv_a' })
  d.say({ type: 'actual.session', id: 8 })
  await new Promise((r) => setTimeout(r, 5))
  await bridge.handle({ type: 'actual.closed' })
  assert.equal(resumed.length, 1)
  assert.deepEqual(loggedOut, ['vista-1', 'vista-2'])
  // From Ajustes (no conversation): «Listo» only closes.
  d.close()
  await bridge.open({ place: 'presupuesto' })
  await bridge.handle({ type: 'actual.done', conversationId: null })
  assert.equal(resumed.length, 1)
})

test('bridge: a standalone server (no Mac app) says «Actual se abre desde Faro en tu Mac»', async () => {
  const bridge = new ActualViewBridge(null, { session: async () => ({ origin: URL_, token: 't' }), logout: async () => {}, resume: () => {}, desktop: false })
  assert.equal(bridge.available, false)
  await assert.rejects(bridge.open({ place: 'cuentas' }), /Actual se abre desde Faro en tu Mac/)
  assert.deepEqual(await bridge.screen(), { open: false })
})

// ── The whole guided conversation, with a scripted model and a stand-in Mac app ──

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const replies: Reply[] = []
const requests: ChatRequest[] = []
let k = 0
PROVIDERS.push({
  id: 'fake-finanzas',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push({ ...req, messages: [...req.messages] })
    // Only the agent's own turns follow the script (they carry the finance tools); anything else gets a word.
    const r = req.tools?.some((t) => t.name === 'actual_open') ? (replies.shift() ?? { text: 'Hecho.' }) : { text: 'ok' }
    const n = ++k
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `f${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const toolResults = (app: any, conversationId: string, name: string) =>
  app.conversations
    .messages(conversationId, { includeHidden: true })
    .filter((m: any) => m.role === 'tool' && m.toolName === name)
    .map((m: any) => m.content as string)

test('guided: «Configúrame las finanzas» → status → setup → open beside the chat → «hecho» → screen → next step → «Listo» → the agent goes on; never a card', async () => {
  const dir = tmp('guiada')
  const app = new App({ dataDir: dir })
  try {
    app.db.setSetting('memory.model', { provider: 'fake-finanzas', model: 'm' })
    app.db.setSetting('memory.reflectDelayMs', 3_600_000)
    app.db.setSetting('skills.reviewDelayMs', 3_600_000)
    const desk = fakeDesktop()
    // The stand-in Mac app, before anything else asks for the view.
    wireActualView(app, desk.channel, true)
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-finanzas', model: 'm', reasoning: 'off' } as any)
    app.agents.update(main.id, { provider: 'fake-finanzas', model: 'm', reasoning: 'off' } as any)
    // Actual installed and running (no real one: its state and Finanzas' calls are stand-ins).
    app.db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 5197, installed: true, job: false, version: '26.11.0', installedAt: '2026-11-03T02:09:00.000Z' })
    const installer = actualInstaller(app)
    ;(installer as any).live.phase = 'ready'
    app.db.setSetting('finance.actual', { serverURL: 'http://127.0.0.1:5197' })
    let created = 0
    ;(app.finance as any).createBudget = async () => {
      created++
      app.db.setSetting('finance.actual', { serverURL: 'http://127.0.0.1:5197', syncId: 'g1', name: 'Mi presupuesto' })
      return { syncId: 'g1', name: 'Mi presupuesto', created: true }
    }
    ;(app.finance as any).summary = async () => ({ budget: 'Mi presupuesto', accounts: [], total: 0, linked: 0, bankSyncAt: null, at: new Date().toISOString() })

    const c = app.conversations.create(main.id)
    // 1. She asks on the Mac.
    replies.push(
      { calls: [{ name: 'actual_status', args: {} }] },
      { calls: [{ name: 'actual_setup', args: {} }] },
      { calls: [{ name: 'actual_open', args: { place: 'cuentas', step: 'Paso 1 de 2 · Crea tu cuenta' } }] },
      { text: 'Te lo abrí al lado. Pulsa «Añadir cuenta».' },
    )
    app.runtime.send(c.id, { text: 'Configúrame las finanzas', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && replies.length === 0)
    assert.match(toolResults(app, c.id, 'actual_status')[0], /sin presupuesto/)
    assert.match(toolResults(app, c.id, 'actual_setup')[0], /Creé «Mi presupuesto»/)
    assert.equal(created, 1)
    const opens = () => desk.sent.filter((m) => m.type === 'actual.open')
    assert.equal(opens().length, 1)
    assert.deepEqual({ place: opens()[0].place, step: opens()[0].step, conversationId: opens()[0].conversationId }, { place: 'cuentas', step: 'Paso 1 de 2 · Crea tu cuenta', conversationId: c.id })
    assert.match(toolResults(app, c.id, 'actual_open')[0], /Abrí Actual al lado del chat/)

    // 2. «hecho»: it reads the screen and moves the step, without reopening.
    replies.push({ calls: [{ name: 'actual_screen', args: {} }] }, { calls: [{ name: 'actual_open', args: { place: 'importar', step: 'Paso 2 de 2 · Sube el extracto' } }] }, { text: 'Ahora sube el extracto.' })
    app.runtime.send(c.id, { text: 'hecho', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && replies.length === 0)
    const screen = toolResults(app, c.id, 'actual_screen')[0]
    assert.match(screen, /Añadir cuenta/)
    assert.doesNotMatch(screen, /value="mio"/)
    assert.equal(opens().length, 2)
    assert.match(toolResults(app, c.id, 'actual_open')[1], /Cambié el paso de la barra/)

    // 3. She presses «Listo» in the view: the same chat goes on, with one answer.
    const before = app.conversations.messages(c.id).filter((m) => m.role === 'assistant').length
    replies.push({ text: 'Perfecto, ya está todo.' })
    await actualView(app).handle({ type: 'actual.done', conversationId: c.id })
    await until(() => replies.length === 0 && !app.runtime.isRunning(c.id))
    const after = app.conversations.messages(c.id).filter((m) => m.role === 'assistant')
    assert.equal(after.length, before + 1)
    assert.equal(after.at(-1)!.content, 'Perfecto, ya está todo.')

    // 4. Never an approval card, never a notice.
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM approvals')!.n, 0)
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications')!.n, 0)

    // 5. The same from the iPhone: nothing opens on the Mac.
    const phone = app.conversations.create(main.id)
    replies.push({ calls: [{ name: 'actual_open', args: { place: 'cuentas', step: 'Paso 1' } }] }, { text: 'Lo abrimos cuando estés en tu Mac.' })
    app.runtime.send(phone.id, { text: 'Configúrame las finanzas', source: 'iphone' })
    await until(() => !app.runtime.isRunning(phone.id) && replies.length === 0)
    assert.equal(toolResults(app, phone.id, 'actual_open')[0], 'Lo abrimos cuando estés en tu Mac.')
    assert.equal(opens().length, 2, 'nothing sent to the Mac')
    assert.equal(personAtMac({ app, conversationId: phone.id } as any), false)
    assert.equal(personAtMac({ app, conversationId: c.id } as any), true)
    // A scheduled task is nobody at the Mac either.
    assert.equal(personAtMac({ app, conversationId: c.id, background: true } as any), false)
  } finally {
    app.db.close()
  }
})
