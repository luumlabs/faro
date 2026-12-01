import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { Db } from '../src/db.ts'
import { Banking, takeCopy } from '../src/services/banking.ts'
import { BankAdapters, bankId, bankRequest, bankNumber, simplefinURL, type BankRequest } from '../src/services/banking-providers.ts'
import type { SecretStore } from '../src/secrets.ts'

const ts = Math.floor(Date.now() / 1000)
const feed = { errors: [], accounts: [{ id: 'checking', name: 'Private checking', org: { domain: 'example.bank' }, currency: 'USD', balance: '1250.42', 'balance-date': ts, transactions: [{ id: 't1', posted: ts, amount: '-21.53', description: 'Private merchant' }] }, { id: 'euros', name: 'Euros', org: { domain: 'example.bank' }, currency: 'EUR', balance: '300.10', 'balance-date': ts, transactions: [] }] }
const setup = Buffer.from('https://bridge.simplefin.org/simplefin/claim/test-token').toString('base64')
function fixture(t: { after(fn: () => void): void }, request?: BankRequest) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banking-')), db = new Db(dir), values = new Map<string, string>()
  const secrets: SecretStore = { get: async k => values.get(k), set: async (k, v) => { values.set(k, v) }, delete: async k => { values.delete(k) } }
  const calls: URL[] = []
  const banking = new Banking(db, secrets, new BankAdapters(request ?? (async (url) => { calls.push(url); return { status: 200, body: url.pathname.includes('/claim/') ? 'https://private-user:private-password@bridge.simplefin.org/simplefin' : JSON.stringify(feed) } })))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { db, values, banking, secrets, calls }
}

test('SimpleFIN stores credentials separately, encrypts financial data and keeps currencies separate', async t => {
  const { banking, db, values, calls } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const view = await banking.view()
  assert.equal(view.accounts.length, 2)
  assert.equal(view.history[0]!.totals.USD, 1250.42)
  assert.equal(view.history[0]!.totals.EUR, 300.10)
  assert.equal(view.transactions[0]!.amount, -21.53)
  const stored = JSON.stringify(db.all('SELECT * FROM settings'))
  assert.doesNotMatch(stored, /Private checking|Private merchant|private-password|1250\.42/)
  assert.doesNotMatch(JSON.stringify(view), /private-user|private-password|test-token|accessUrl/)
  assert.ok(values.has('banking:connection:simplefin'))
  assert.equal(calls[1]!.username, '')
  assert.equal(calls[1]!.searchParams.get('pending'), '1')
})

test('permissions default to none, validate the whole delegation chain and survive revocation', async t => {
  const { banking } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  await assert.rejects(banking.forAgent('main', 'balances'), /no tiene acceso/)
  banking.setAccess('finance', 'transactions')
  await assert.rejects(banking.forAgent('finance', 'balances', ['main']), /no tiene acceso/)
  banking.setAccess('main', 'balances')
  const balances = await banking.forAgent('main', 'balances')
  assert.equal(balances.transactions.length, 0)
  await assert.rejects(banking.forAgent('main', 'transactions'), /no tiene acceso/)
  await banking.forAgent('finance', 'transactions')
  // What carries her movements reaches only an agent with that access (services/bank-context.ts).
  assert.equal(banking.mayReceive('main', 2), false)
  assert.equal(banking.mayReceive('main', 1), true)
  banking.setAccess('main', 'transactions')
  assert.equal(banking.mayReceive('main', 2), true)
  banking.setAccess('finance', 'none')
  await assert.rejects(banking.forAgent('finance', 'balances'), /no tiene acceso/)
  assert.equal(banking.mayReceive('unprivileged', 1), false)
  assert.equal(banking.mayReceive('unprivileged', 0), true, 'nothing of the bank goes anywhere')
})

test('repeated reads by one agent are one entry of the audit that still says since when and how many (B019)', async t => {
  const { banking, db } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  banking.setAccess('main', 'balances')
  const trail = () => db.setting<{ at: string; agentId: string; action: string; from?: string; n?: number }[]>('banking.audit', [])
  await banking.forAgent('main', 'balances')
  const first = trail().at(-1)!
  for (let i = 0; i < 4; i++) await banking.forAgent('main', 'balances')
  const reads = trail().filter((e) => e.action === 'read:balances')
  assert.equal(reads.length, 1, 'the review\'s minute-by-minute reads do not push other entries out')
  assert.equal(reads[0]!.n, 5)
  assert.equal(reads[0]!.from, first.at)
  assert.ok(reads[0]!.at >= first.at)
})

test('revoking access while the encrypted snapshot is opening prevents delivery', async t => {
  const { banking, secrets } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup }); banking.setAccess('a', 'transactions')
  const get = secrets.get
  secrets.get = async key => { const value = await get(key); if (key === 'banking:encryption-key') banking.setAccess('a', 'none'); return value }
  await assert.rejects(banking.forAgent('a', 'transactions'), /no tiene acceso/)
})

test('failed first read retains a one-time claimed SimpleFIN authorization for retry', async t => {
  const { banking, values } = fixture(t, async url => ({ status: url.pathname.includes('/claim/') ? 200 : 503, body: url.pathname.includes('/claim/') ? 'https://user:secret@bridge.simplefin.org/simplefin' : 'sensitive provider error' }))
  await assert.rejects(banking.connect('simplefin', { setupToken: setup }), /No se pudo leer/)
  assert.ok(values.has('banking:connection:simplefin'))
  const view = await banking.view()
  assert.equal(view.connections.length, 1)
  assert.equal(view.connections[0]!.syncedAt, null)
  assert.doesNotMatch(JSON.stringify(view), /sensitive provider error|user:secret/)
})

test('disconnect removes saved credentials, accounts, transactions and aggregate history', async t => {
  const { banking, values } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const view = await banking.disconnect('simplefin')
  assert.equal(view.connections.length, 0); assert.equal(view.accounts.length, 0); assert.equal(view.transactions.length, 0); assert.equal(view.history.length, 0)
  assert.equal(values.has('banking:connection:simplefin'), false)
})

test('tampered ciphertext fails closed and is never overwritten by a failed read', async t => {
  const { banking, db } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const raw = Buffer.from(db.setting<string>('banking.sealed', ''), 'base64'); raw[raw.length - 1]! ^= 1
  db.setSetting('banking.sealed', raw.toString('base64'))
  await assert.rejects(banking.view(), /descifrar/)
})

test('SimpleFIN refuses local hosts, lookalike domains, HTTP, redirects and malformed money', async () => {
  for (const url of ['http://bridge.simplefin.org/simplefin/claim/x', 'https://127.0.0.1/simplefin/claim/x', 'https://bridge.simplefin.org.evil.test/simplefin/claim/x', 'https://bridge.simplefin.org:444/simplefin/claim/x', 'https://bridge.simplefin.org/simplefin/claim/x?q=1']) assert.throws(() => simplefinURL(url, true))
  for (const value of ['', null, true, 'NaN', Infinity, '1,250.00', '123e3']) assert.throws(() => bankNumber(value))
  await assert.rejects(bankRequest(new URL('http://api.akahu.io/v1/accounts'), {}), /no permitida/)
  const adapter = new BankAdapters(async () => ({ status: 302, body: 'https://private:secret@evil.test' }))
  await assert.rejects(adapter.claim(setup), /revócalo/)
})

test('manual synchronization is rate-limited and does not create fake balance history', async t => {
  const { banking, calls } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  await Promise.all([banking.sync(), banking.sync(), banking.sync()])
  assert.equal(calls.length, 2)
  assert.equal((await banking.view()).history.length, 1)
  assert.throws(() => banking.schedule(1), /Intervalo/)
  assert.throws(() => banking.setAccess('a', '__proto__'), /no válido/)
})

test('syncing another provider preserves pending transactions and errors never persist raw bank identifiers', async t => {
  const {banking,db} = fixture(t, async url => {
    if (url.pathname.includes('/claim/')) return {status:200,body:'https://user:secret@bridge.simplefin.org/simplefin'}
    const data = url.hostname === 'bridge.simplefin.org'
      ? {...feed,errors:['PRIVATE-ACCOUNT-12345 needs reconnect'],accounts:[{...feed.accounts[0],transactions:[{...feed.accounts[0]!.transactions[0],pending:true}]}]}
      : {items:[{_id:'nz',name:'Savings',balance:{currency:'NZD',current:5}}]}
    return {status:200,body:JSON.stringify(data)}
  })
  await banking.connect('simplefin',{setupToken:setup})
  await banking.connect('akahu',{userToken:'qa-user',appToken:'qa-app'})
  assert.equal((await banking.view()).transactions.filter(t=>t.pending).length,1)
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM settings')),/PRIVATE-ACCOUNT/)
})

test('Akahu follows cursor pages and sends tokens only in headers', async () => {
  const seen: string[] = []
  const adapter = new BankAdapters(async (u, init) => {
    seen.push(u.toString()); assert.match(String((init.headers as any).authorization), /^Bearer user-token$/)
    if (u.pathname.endsWith('/accounts')) return { status: 200, body: JSON.stringify({ items: [{ _id: 'a', name: 'NZ', balance: { currency: 'NZD', current: 1 }, attributes: ['TRANSACTIONS'] }] }) }
    return { status: 200, body: JSON.stringify({ items: [{ _id: u.searchParams.get('cursor') || 'one', amount: 1, date: new Date().toISOString(), description: 'Income' }], cursor: { next: u.searchParams.has('cursor') ? null : 'two' } }) }
  })
  const r = await adapter.read('akahu', { userToken: 'user-token', appToken: 'app-token' })
  assert.equal(r.transactions.length, 2); assert.equal(seen.length, 3); assert.ok(seen.every(s => !s.includes('user-token')))
})

test('GoCardless refreshes access, requires completed consent, and reads signed amounts', async () => {
  const adapter = new BankAdapters(async u => {
    const data = u.pathname.endsWith('/token/new/') ? { refresh: 'r' } : u.pathname.endsWith('/token/refresh/') ? { access: 'a' } : u.pathname.includes('/requisitions/') ? { status: 'LN', accounts: ['id'], institution_id: 'Bank' } : u.pathname.endsWith('/details/') ? { account: { name: 'Current' } } : u.pathname.endsWith('/balances/') ? { balances: [{ balanceAmount: { amount: '25.10', currency: 'EUR' }, balanceType: 'closingBooked' }] } : { transactions: { booked: [{ transactionId: 't', transactionAmount: { amount: '-5' }, bookingDate: '2026-11-06', remittanceInformationUnstructured: 'Coffee' }] } }
    return { status: 200, body: JSON.stringify(data) }
  })
  const r = await adapter.read('gocardless', { secretId: 'x', secretKey: 'y', requisitionId: 'z' })
  assert.equal(r.accounts[0]!.balance, 25.1); assert.equal(r.transactions[0]!.amount, -5)
})

test('Pluggy reads all transaction pages and normalizes credit card debt', async () => {
  const adapter = new BankAdapters(async u => {
    const data = u.pathname === '/auth' ? { apiKey: 'secret' } : u.pathname.startsWith('/items/') ? { status: 'UPDATED', connector: { name: 'Bank' } } : u.pathname === '/accounts' ? { results: [{ id: 'a', name: 'Card', type: 'CREDIT', currencyCode: 'BRL', balance: 100 }] } : { totalPages: 2, results: [{ id: u.searchParams.get('page'), type: 'DEBIT', amount: 5, date: '2026-11-06', description: 'Shop' }] }
    return { status: 200, body: JSON.stringify(data) }
  })
  const r = await adapter.read('pluggy', { clientId: 'x', clientSecret: 'y', itemId: 'z' })
  assert.equal(r.accounts[0]!.balance, -100); assert.equal(r.transactions.length, 2); assert.equal(r.transactions[0]!.amount, -5)
})

test('Enable Banking signs short-lived JWTs and follows continuation keys', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const adapter = new BankAdapters(async (u, init) => {
    const jwt = String((init.headers as any).authorization).slice(7).split('.')
    const claims = JSON.parse(Buffer.from(jwt[1]!, 'base64url').toString())
    assert.equal(claims.exp - claims.iat, 600)
    const data = u.pathname.includes('/sessions/') ? { accounts: ['a'], aspsp: { name: 'Bank' } } : u.pathname.endsWith('/details') ? { name: 'Current' } : u.pathname.endsWith('/balances') ? { balances: [{ balance_amount: { amount: '12', currency: 'EUR' }, balance_type: 'CLBD' }] } : { transactions: [{ entry_reference: u.searchParams.get('continuation_key') || 'first', transaction_amount: { amount: '3' }, credit_debit_indicator: 'DBIT', booking_date: '2026-11-06', remittance_information: ['Shop'] }], continuation_key: u.searchParams.has('continuation_key') ? null : 'second' }
    return { status: 200, body: JSON.stringify(data) }
  })
  const r = await adapter.read('enablebanking', { appId: 'app', privateKey, sessionId: 'session' })
  assert.equal(r.transactions.length, 2); assert.equal(r.transactions[0]!.amount, -3)
})

// Enable Banking's transaction_id changes between requests and entry_reference may be absent.
const ebKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey
const today = new Date().toISOString().slice(0, 10)
let fetched = 0
const coffee = (entry_reference: string | null = null) => ({ entry_reference, transaction_id: `tx-${++fetched}`, transaction_amount: { amount: '2.50', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: today, remittance_information: ['Café'], status: 'BOOK' })
const enableBanking = (rows: () => unknown[]): BankRequest => async u => {
  const data = u.pathname.includes('/sessions/') ? { accounts: ['a'], aspsp: { name: 'Bank' } } : u.pathname.endsWith('/details') ? { name: 'Current' } : u.pathname.endsWith('/balances') ? { balances: [{ balance_amount: { amount: '12', currency: 'EUR' }, balance_type: 'CLBD' }] } : { transactions: rows() }
  return { status: 200, body: JSON.stringify(data) }
}
const refreshAgain = (db: Db) => { const config = db.setting<any>('banking.config', {}); config.connections[0].attemptedAt = null; db.setSetting('banking.config', config) }

test('Enable Banking movements without entry_reference keep their ids on every refresh, and two equal payments stay two', async t => {
  const { banking, db } = fixture(t, enableBanking(() => [coffee(), coffee(), { ...coffee(), creditor: { name: 'Otro bar' } }]))
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session' })
  const first = (await banking.view()).transactions.map(r => r.id).sort()
  assert.equal(new Set(first).size, 3)
  await banking.categorize(first[0], 'dining')
  for (let i = 0; i < 2; i++) { refreshAgain(db); await banking.sync() }
  const rows = (await banking.view()).transactions
  assert.deepEqual(rows.map(r => r.id).sort(), first, 'no copies, no losses')
  assert.equal(rows.find(r => r.id === first[0])!.category, 'dining')
})

test('a refresh never copies movements already stored under ids that do not come back, and removes none of them', async t => {
  let legacy = true
  const { banking, db } = fixture(t, enableBanking(() => legacy ? [coffee(`old-${fetched}`), coffee(`old-${fetched}`)] : [coffee(), coffee()]))
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session' })
  const stored = (await banking.view()).transactions.map(r => r.id).sort()
  await banking.categorize(stored[1], 'dining')
  legacy = false
  for (let i = 0; i < 2; i++) { refreshAgain(db); await banking.sync() }
  const rows = (await banking.view()).transactions
  assert.deepEqual(rows.map(r => r.id).sort(), stored)
  assert.equal(rows.find(r => r.id === stored[1])!.category, 'dining')
})

test('of several identical copies stored before, a movement takes the one she categorized by hand, and none is removed', async t => {
  const row = (id: string, category?: 'dining') => [id, { id, accountId: 'a', date: today, amount: -2.5, description: 'Café', pending: false, ...(category ? { category, categorySource: 'user' as const } : {}) }] as const
  const rows = new Map([row('c1'), row('c2'), row('c3', 'dining'), row('c4')])
  const ids = ['c1', 'c2', 'c3', 'c4']
  assert.equal(takeCopy(ids, rows), 'c3', 'the copy her category is on')
  assert.equal(takeCopy(ids, rows), 'c1', 'then the first')
  assert.deepEqual(ids, ['c2', 'c4'])
  assert.equal(takeCopy([], rows), undefined)
  // Through a real refresh: three identical rows stored under old ids, the last one categorized by hand; the bank now
  // sends that movement once.
  let legacy = true
  const { banking, db } = fixture(t, enableBanking(() => legacy ? ['a', 'b', 'c'].map(k => coffee(`old-${k}`)) : [coffee()]))
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session' })
  const stored = (await banking.view()).transactions.map(r => r.id)
  assert.equal(stored.length, 3)
  await banking.categorize(stored.at(-1)!, 'dining')
  legacy = false
  for (let i = 0; i < 2; i++) { refreshAgain(db); await banking.sync() }
  const rowsNow = (await banking.view()).transactions
  assert.deepEqual(rowsNow.map(r => r.id).sort(), [...stored].sort())
  assert.equal(rowsNow.find(r => r.id === stored.at(-1))!.category, 'dining')
})

test('movements with no provider id: equal ones the same day stay distinct, and the first keeps the id it always had', async () => {
  const day = Math.floor(Date.parse(`${today}T12:00:00Z`) / 1000)
  const same = { posted: day, amount: '-2.50', description: 'Café' }
  const adapter = new BankAdapters(async () => ({ status: 200, body: JSON.stringify({ errors: [], accounts: [{ ...feed.accounts[0], transactions: [same, same, { ...same, pending: true }] }] }) }))
  const read = () => adapter.read('simplefin', { accessUrl: 'https://user:pass@bridge.simplefin.org/simplefin' })
  const r = await read()
  assert.equal(new Set(r.transactions.map(x => x.id)).size, 3)
  assert.equal(r.transactions[0]!.id, bankId(r.accounts[0]!.id, JSON.stringify([new Date(day * 1000).toISOString(), -2.5, 'Café'])))
  assert.deepEqual((await read()).transactions.map(x => x.id), r.transactions.map(x => x.id))
})


test('a read is written in the audit and marks no agent: the mark is on what read it, and access is checked again on revocation', async t => {
  const {banking,db} = fixture(t)
  await banking.connect('simplefin', {setupToken:setup})
  banking.setAccess('finance','transactions'); banking.setAccess('requester','transactions')
  await banking.forAgent('finance','transactions',['requester'])
  assert.equal(db.setting('banking.exposure', null), null, 'no mark per agent that would keep it from clean work')
  assert.ok(db.setting<{ agentId: string; action: string }[]>('banking.audit', []).some(e => e.agentId === 'finance' && e.action === 'read:transactions'))
  banking.setAccess('recipient','transactions')
  assert.equal(banking.mayReceive('recipient',2),true)
  banking.setAccess('recipient','none')
  assert.equal(banking.mayReceive('recipient',2),false)
})

test('personal categories stay encrypted, survive provider refresh and restart, and remain permission-gated', async t => {
  const { banking, db, secrets } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const id = (await banking.view()).transactions[0]!.id
  await banking.categorize(id, 'groceries')
  assert.equal((await banking.view()).transactions[0]!.category, 'groceries')
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM settings')), /groceries|Private merchant/)
  const config = db.setting<any>('banking.config', {})
  config.connections[0].attemptedAt = null; db.setSetting('banking.config', config)
  await banking.sync()
  assert.equal((await banking.view()).transactions[0]!.category, 'groceries')
  const reopened = new Banking(db, secrets)
  assert.equal((await reopened.view()).transactions[0]!.category, 'groceries')
  await assert.rejects(reopened.forAgent('blocked', 'transactions'), /no tiene acceso/)
  reopened.setAccess('permitted', 'transactions')
  const disclosed = (await reopened.forAgent('permitted', 'transactions')).transactions[0]!
  assert.equal(disclosed.category, 'groceries'); assert.equal(disclosed.categorySource, 'user')
  await reopened.categorize(id, null)
  assert.equal((await reopened.view()).transactions[0]!.category, undefined)
  assert.equal((await reopened.forAgent('permitted', 'transactions')).transactions[0]!.categorySource, 'unclassified')
})

test('category changes validate both identifiers and values without altering a snapshot on error', async t => {
  const { banking, db } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const id = (await banking.view()).transactions[0]!.id
  const sealed = db.setting<string>('banking.sealed', '')
  for (const invalid of ['__proto__', '', {}, 3, undefined]) await assert.rejects(banking.categorize(id, invalid), /no son válidos/)
  await assert.rejects(banking.categorize('missing', 'other'), /ya no está disponible/)
  assert.equal(db.setting('banking.sealed', ''), sealed)
  await banking.categorize(id, 'uncategorized')
  await banking.disconnect('simplefin')
  assert.deepEqual((await banking.view()).transactions, [])
  await assert.rejects(banking.categorize(id, 'other'), /ya no está disponible/)
})

test('a category change racing a refresh is serialized and cannot be lost', async t => {
  const { banking, db } = fixture(t)
  await banking.connect('simplefin', { setupToken: setup })
  const id = (await banking.view()).transactions[0]!.id
  const config = db.setting<any>('banking.config', {})
  config.connections[0].attemptedAt = null; db.setSetting('banking.config', config)
  await Promise.all([banking.sync(), banking.categorize(id, 'education')])
  assert.equal((await banking.view()).transactions[0]!.category, 'education')
})

test('renovar un consentimiento caducado conserva sus categorías, sus movimientos y su historial; si las claves nuevas no leen, se queda con las que tenía', async t => {
  let rows: unknown[] = [coffee('e1'), coffee('e2')]
  let failing = false
  const base = enableBanking(() => rows)
  const { banking, values } = fixture(t, async (u, ...rest: [any?]) => failing ? { status: 401, body: '{}' } : base(u, ...rest))
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session-1' })
  const first = (await banking.view()).transactions.map(r => r.id).sort()
  await banking.categorize(first[0], 'dining')
  rows = [coffee('e3')]
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session-2' })
  const view = await banking.view()
  assert.equal(view.connections.length, 1)
  assert.equal(view.transactions.find(r => r.id === first[0])!.category, 'dining', 'lo que clasificó a mano sigue')
  assert.ok(first.every(id => view.transactions.some(r => r.id === id)), 'los movimientos de antes siguen')
  assert.equal(view.history.length, 1)
  const stored = values.get('banking:connection:enablebanking')
  assert.match(stored!, /session-2/)
  failing = true
  await assert.rejects(banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'session-3' }), /./)
  assert.equal(values.get('banking:connection:enablebanking'), stored, 'las claves que no leyeron no sustituyen a las anteriores')
})

for (const legacy of [false, true, 'revoked']) test(`C011: renewed session UIDs keep history and learned categories${legacy ? ` when upgrading UID-based storage (${legacy})` : ''}`, async t => {
  let upgraded = !legacy, lastSession = 'old'
  const calls: string[] = []
  const { banking } = fixture(t, async u => {
    calls.push(u.pathname)
    if (legacy === 'revoked' && upgraded && u.pathname.endsWith('/sessions/old')) return { status: 401, body: '{}' }
    let data: unknown
    if (u.pathname.startsWith('/sessions/')) {
      lastSession = u.pathname.endsWith('/old') ? 'old' : 'renewed'
      const uid = `${lastSession}-uid`
      data = { accounts: [uid], accounts_data: upgraded ? [{ uid, identification_hash: 'stable-account-hash' }] : [], aspsp: { name: 'Bank' } }
    } else if (u.pathname.endsWith('/details')) data = { name: 'Current' }
    else if (u.pathname.endsWith('/balances')) data = { balances: [{ balance_amount: { amount: '12', currency: 'EUR' }, balance_type: 'CLBD' }] }
    else data = { transactions: lastSession === 'old' ? [{ ...coffee('old-movement'), booking_date: new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10) }, coffee('recent')] : [coffee('recent'), { ...coffee('new'), booking_date: new Date(Date.now() - 86400000).toISOString().slice(0, 10) }] }
    return { status: 200, body: JSON.stringify(data) }
  })
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'old' })
  const first = await banking.view()
  await banking.categorize(first.transactions[0]!.id, 'dining')
  const initialExport = await banking.exportData()
  assert.ok('categoryRules' in initialExport)
  const rules = initialExport.categoryRules
  upgraded = true
  await banking.connect('enablebanking', { appId: 'app', privateKey: ebKey, sessionId: 'renewed' })
  const renewed = await banking.view()
  assert.equal(renewed.accounts.length, 1)
  if (legacy === 'revoked') {
    const exported = await banking.exportData()
    assert.ok('unmatchedAccounts' in exported && exported.unmatchedAccounts)
    const archive = exported.unmatchedAccounts
    assert.equal(archive.accounts[0]!.id, first.accounts[0]!.id)
    assert.ok(first.transactions.every(t => archive.transactions.some(a => a.id === t.id)))
    assert.deepEqual(archive.categoryRules, rules)
    assert.equal(renewed.history.at(-1)!.totals.EUR, 12, 'an unmatchable old balance is not counted twice')
    assert.ok(renewed.connections[0]!.warnings.length)
    await banking.disconnect('enablebanking')
    assert.equal('unmatchedAccounts' in await banking.exportData(), false)
    return
  }
  assert.equal(renewed.accounts[0]!.id, first.accounts[0]!.id)
  for (const row of first.transactions) assert.ok(renewed.transactions.some(t => t.id === row.id), 'history older than the bank download window stays')
  assert.equal(renewed.transactions.find(t => t.id === first.transactions[0]!.id)?.category, 'dining')
  const exported = await banking.exportData()
  assert.ok('categoryRules' in exported)
  assert.deepEqual(exported.categoryRules, rules)
  assert.ok(calls.some(p => p.includes('/accounts/renewed-uid/')), 'API reads use the new session UID')
  if (!legacy) assert.equal(renewed.accounts[0]!.id, bankId('enablebanking', 'stable-account-hash'))
})
