import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bus } from '../src/bus.ts'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import * as sitesMod from '../src/services/sites.ts'
import { browserTools } from '../src/tools/browser.ts'
import { vaultAccounts } from '../src/tools/vault-manage.ts'
import { setLanguage } from '../src/i18n/index.ts'
import type { Tool } from '../src/tools/types.ts'

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const proof = await import('../../shared/proof.ts')

setLanguage('es')

const ADMIN = 'a'.repeat(32)
const STRONG = 's'.repeat(32)
const KEY = 'k'.repeat(43)
const tokens = { admin: ADMIN, strong: STRONG, bridge: 'b'.repeat(32), proxy: KEY }
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })

const closers: (() => void)[] = []
after(() => closers.forEach((c) => c()))

const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

function makeVault() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-c15-cofre-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  for (const [id, role] of [['agt_main', 'main'], ['agt_help', 'research']] as const) {
    db.insert('agents', { id, name: id, role, glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  }
  const store = new Map<string, string>()
  const secrets: any = {
    set: async (k: string, v: string) => void store.set(k, v),
    get: async (k: string) => store.get(k) ?? null,
    delete: async (k: string) => void store.delete(k),
  }
  return {
    v: new Vault(db, secrets),
    db,
    store,
    cleanup: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function makeHttpWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-c15-http-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, tokens)
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const mac = (method: string, path: string, body?: unknown) => call(method, path, { token: ADMIN, body })
  const phone = async () => {
    const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
    const done = await call('POST', '/api/pair/complete', {
      headers: viaTsnet(),
      body: { secret: start.json.secret, name: 'iPhone de prueba', platform: 'ios', publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), secureEnclave: true },
    })
    assert.equal(done.status, 200)
    const token = done.json.token as string
    const as = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => call(method, path, { token, headers: { ...viaTsnet(), ...headers }, body })
    const nonce = async () => String((await as('POST', '/api/rules/nonce', {})).json.nonce)
    const signature = (message: string, key: KeyObject = keys.privateKey) => sign('sha256', Buffer.from(message), key).toString('base64')
    const proved = async (method: string, path: string, body?: unknown, o: { signed?: { method?: string; path?: string; body?: unknown }; nonce?: string; key?: KeyObject } = {}) => {
      const n = o.nonce ?? (await nonce())
      const s = signature(proof.proofMessage(o.signed?.method ?? method, o.signed?.path ?? path, n, o.signed && 'body' in o.signed ? o.signed.body : body), o.key)
      const sent = proof.proofRequest(method, body, { nonce: n, signature: s })
      return { ...(await as(method, path, sent.body, sent.headers)), nonce: n }
    }
    return { as, proved }
  }
  const main = app.agents.create({ template: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  const helper = app.agents.create({ template: 'research', provider: 'deepseek', model: 'deepseek-flash' })
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  closers.push(cleanup)
  return { app, mac, phone, main, helper, cleanup }
}

// ── 1. Safe domain/alias boundaries (eTLD+1 & multi-tenant shared hosting) ──

test('sites: a related site is a parent of the page, never a sibling, a public suffix or a shared host saved bare', () => {
  const { siteCovers, siteNear, registrableDomain } = sitesMod

  // Private eTLD+1 boundaries (including multi-part ccTLDs)
  assert.equal(registrableDomain('shop.amazon.es'), 'amazon.es')
  assert.equal(registrableDomain('login.bbc.co.uk'), 'bbc.co.uk')
  assert.equal(registrableDomain('co.uk'), undefined)
  assert.equal(siteNear('amazon.es', 'shop.amazon.es'), true)
  // Siblings are not near: two tenants of one provider can be two strangers, and no list of providers is complete.
  assert.equal(siteNear('mail.example.com', 'login.example.com'), false)
  assert.equal(siteNear('acme.auth0.com', 'acme-soporte.auth0.com'), false)
  assert.equal(siteNear('co.uk', 'bbc.co.uk'), false)
  assert.equal(siteNear('proton.me', 'proton.me.evil.com'), false)

  // Shared multi-tenant hosts: each tenant is its own boundary, bare shared host covers NOTHING
  for (const shared of ['github.io', 'vercel.app', 'appspot.com', 'netlify.app', 'pages.dev']) {
    assert.equal(registrableDomain(shared), undefined, `bare shared host ${shared} has no registrable domain`)
    assert.equal(registrableDomain(`alice.${shared}`), `alice.${shared}`)
    assert.equal(siteCovers(`alice.${shared}`, `bob.${shared}`), false)
    assert.equal(siteNear(`alice.${shared}`, `bob.${shared}`), false, `must not cross tenants on ${shared}`)
    assert.equal(siteNear(shared, `alice.${shared}`), false, `bare ${shared} must not match tenant`)
    assert.equal(siteNear(`alice.${shared}`, `app.alice.${shared}`), true, `same tenant subdomain on ${shared}`)
  }

  // Explicit service aliases & auth hosts covered; malicious siblings NEVER covered
  assert.equal(siteCovers('spotify', 'accounts.spotify.com'), true)
  assert.equal(siteCovers('spotify.com', 'open.spotify.com'), true)
  assert.equal(siteCovers('spotify.com', 'evil.spotify.com'), false)
  assert.equal(siteCovers('twitter.com', 'x.com'), true)
  assert.equal(siteCovers('x.com', 'twitter.com'), true)
  assert.equal(siteCovers('x.com', 'evil.x.com'), false)
  assert.equal(siteCovers('notion.so', 'notion.com'), true)
  assert.equal(siteCovers('notion.so', 'attacker.notion.site'), false)
  assert.equal(siteNear('notion.so', 'attacker.notion.site'), false)
  assert.equal(siteCovers('github.com', 'gist.github.com'), false)
  assert.equal(siteNear('github.com', 'gist.github.com'), true)
  assert.equal(siteCovers('github.com', 'attacker.github.io'), false)
  assert.equal(siteNear('github.com', 'attacker.github.io'), false)

  // 4-label AWS multi-tenant buckets/services never share a boundary
  assert.equal(registrableDomain('s3.amazonaws.com'), undefined)
  assert.equal(registrableDomain('s3.us-east-1.amazonaws.com'), undefined)
  assert.equal(siteNear('a.s3.amazonaws.com', 'b.s3.amazonaws.com'), false)
  assert.equal(siteNear('a.s3.us-east-1.amazonaws.com', 'b.s3.us-east-1.amazonaws.com'), false)
  assert.equal(siteNear('s3.amazonaws.com', 'a.s3.amazonaws.com'), false)
  assert.equal(siteNear('a.s3.amazonaws.com', 'sub.a.s3.amazonaws.com'), true)
})

test('vault_accounts normalizes URLs, respects shared-host isolation and reports exact vs related match', async () => {
  const { v, cleanup } = makeVault()
  try {
    const proton = await v.addLogin({ label: 'Mi Proton', domain: 'Proton Mail', username: 'ana@proton.me', password: 'FAKE-pw-1', agents: ['agt_main'] })
    const alice = await v.addLogin({ label: 'App Alice', domain: 'alice.vercel.app', username: 'alice', password: 'FAKE-pw-2', agents: ['agt_main'] })
    const bob = await v.addLogin({ label: 'App Bob', domain: 'bob.vercel.app', username: 'bob', password: 'FAKE-pw-3', agents: ['agt_main'] })
    const shop = await v.addLogin({ label: 'Tienda', domain: 'tienda.example', username: 'comprador', password: 'FAKE-pw-4', agents: ['agt_main'] })
    const ctx: any = { app: { vault: v }, agent: { id: 'agt_main', name: 'Faro' }, conversationId: 'c1', signal: new AbortController().signal }

    // Full URL with www + port + path resolves service family cleanly
    const rProton = JSON.parse((await vaultAccounts.run({ site: 'https://www.pass.proton.me:443/u/0' }, ctx)).content)
    assert.deepEqual(rProton.accounts.map((a: any) => a.id), [proton.id])
    assert.equal(rProton.accounts[0].match, 'exact')

    // Shared-host query returns ONLY matching tenant, NEVER sibling tenant or bare shared host
    const rAlice = JSON.parse((await vaultAccounts.run({ site: 'https://alice.vercel.app/login' }, ctx)).content)
    assert.deepEqual(rAlice.accounts.map((a: any) => a.id), [alice.id])
    const rBare = JSON.parse((await vaultAccounts.run({ site: 'vercel.app' }, ctx)).content)
    assert.deepEqual(rBare.accounts, [], 'bare vercel.app must not list tenants')
    assert.notEqual(alice.id, bob.id)

    // Private subdomain reports match: 'related' (never exact)
    const rSub = JSON.parse((await vaultAccounts.run({ site: 'auth.tienda.example' }, ctx)).content)
    assert.deepEqual(rSub.accounts.map((a: any) => [a.id, a.match]), [[shop.id, 'related']])
    // A subdomain of the site asked for is related too; a sibling of it is not.
    const pagos = await v.addLogin({ label: 'Pagos', domain: 'pagos.tienda.example', username: 'comprador', password: 'FAKE-pw-5', agents: ['agt_main'] })
    const rParent = JSON.parse((await vaultAccounts.run({ site: 'tienda.example' }, ctx)).content)
    assert.deepEqual(rParent.accounts.map((a: any) => [a.id, a.match]), [[shop.id, 'exact'], [pagos.id, 'related']])
    const rSibling = JSON.parse((await vaultAccounts.run({ site: 'envios.tienda.example' }, ctx)).content)
    assert.deepEqual(rSibling.accounts.map((a: any) => [a.id, a.match]), [[shop.id, 'related']])
  } finally {
    cleanup()
  }
})

test('browser_fill_login lists ONLY compatible ids and usernames for the current host when ambiguous or missing id (never other sites or secrets)', async () => {
  const { v, cleanup } = makeVault()
  try {
    const a1 = await v.addLogin({ label: 'Spotify Casa', domain: 'spotify.com', username: 'casa@example.com', password: 'SECRET-CASA-999', agents: ['agt_main'] })
    const a2 = await v.addLogin({ label: 'Spotify Trabajo', domain: 'accounts.spotify.com', username: 'trabajo@example.com', password: 'SECRET-TRAB-888', agents: ['agt_main'] })
    const other = await v.addLogin({ label: 'Banco Privado', domain: 'banco.example', username: 'secreto_banco@example.com', password: 'SECRET-BANCO-777', agents: ['agt_main'] })
    const fillLogin = browserTools.find((t) => t.name === 'browser_fill_login') as Tool<any>
    const ctx: any = {
      agent: { id: 'agt_main', name: 'Faro' },
      conversationId: 'cnv_amb',
      signal: new AbortController().signal,
      app: {
        vault: v,
        activity: { add() {} },
        db: { setting: (_k: string, d: any) => d },
        bridge: { call: async () => ({ url: 'https://accounts.spotify.com/login', title: 'Spotify' }) },
      },
    }

    for (const account of [undefined, 'NoExiste']) {
      await assert.rejects(
        async () => fillLogin.describe({ password_ref: 'e1', account }, ctx),
        (err: Error) => {
          assert.match(err.message, new RegExp(a1.id))
          assert.match(err.message, new RegExp(a2.id))
          assert.match(err.message, /casa@example\.com/)
          assert.match(err.message, /trabajo@example\.com/)
          assert.doesNotMatch(err.message, new RegExp(other.id))
          assert.doesNotMatch(err.message, /banco\.example|secreto_banco/)
          assert.doesNotMatch(err.message, /SECRET-CASA|SECRET-TRAB|SECRET-BANCO/)
          return true
        },
      )
    }
  } finally {
    cleanup()
  }
})

// ── 2. Vault.updateLogin + PATCH /api/vault/:id with Face ID proof ──

test('Vault.updateLogin edits metadata, method, agents and rotates password safely without ever leaking secrets', async () => {
  const { v, db, store, cleanup } = makeVault()
  let events = 0
  const unsub = bus.subscribe((ev) => {
    if (ev.type === 'vault.updated') events++
  })
  try {
    const login = await v.addLogin({ label: 'Mi Cuenta', domain: 'example.com', username: 'ana@example.com', password: 'OldPassword!123', agents: ['agt_main'] })
    const revBefore = db.setting('vault.revision', 0)
    const updateLogin = (v as any).updateLogin?.bind(v)
    assert.equal(typeof updateLogin, 'function', 'Vault.updateLogin must exist')

    // 1) Edit metadata & agents WITHOUT password -> keeps current password untouched
    const updated1 = await updateLogin(login.id, {
      label: 'Cuenta Editada',
      domain: 'example.com, login.example.com',
      username: 'ana.nueva@example.com',
      agents: ['agt_main', 'agt_help'],
      password: '',
    })
    assert.equal(updated1.label, 'Cuenta Editada')
    assert.deepEqual(updated1.domains, ['example.com', 'login.example.com'])
    assert.equal(updated1.username, 'ana.nueva@example.com')
    assert.deepEqual(updated1.agents, ['agt_main', 'agt_help'])
    assert.equal(updated1.authMethod, 'password')
    assert.doesNotMatch(JSON.stringify(updated1), /OldPassword/)
    assert.deepEqual(await v.secret(login.id, 'test', 'agt_help'), { password: 'OldPassword!123' })
    assert.ok(db.setting('vault.revision', 0) > revBefore)
    assert.ok(events >= 1)

    // 2) Rotate password explicitly
    const updated2 = await updateLogin(login.id, { password: 'RotatedPassword!456' })
    assert.doesNotMatch(JSON.stringify(updated2), /RotatedPassword/)
    assert.deepEqual(await v.secret(login.id, 'test', 'agt_main'), { password: 'RotatedPassword!456' })

    // 3) Switch password -> email_code deletes old secret from SecretStore
    const updated3 = await updateLogin(login.id, { authMethod: 'email_code' })
    assert.equal(updated3.authMethod, 'email_code')
    assert.equal(store.has(`vault:${login.id}`), false, 'old password must be erased when switching to email_code')

    // 4) Switch email_code -> password WITHOUT password is rejected; WITH password stores it
    await assert.rejects(() => updateLogin(login.id, { authMethod: 'password', password: '' }), /contrase[ñn]a/i)
    const updated4 = await updateLogin(login.id, { authMethod: 'password', password: 'BackToPassword!789' })
    assert.equal(updated4.authMethod, 'password')
    assert.deepEqual(await v.secret(login.id, 'test', 'agt_main'), { password: 'BackToPassword!789' })

    // 5) Validation errors
    await assert.rejects(() => updateLogin(login.id, { domain: 'gmail..com' }), /gmail\.\.com/)
    await assert.rejects(() => updateLogin(login.id, { domain: ' , ' }), /sitio/i)
    await assert.rejects(() => updateLogin(login.id, { authMethod: 'email_code', username: 'no-es-correo' }), /correo|cuenta|revisa/i)
    await assert.rejects(() => updateLogin(login.id, { authMethod: 'email_code', password: 'abc' }), /c[oó]digo|vac[ií]a/i)
    await assert.rejects(() => updateLogin(login.id, { label: 'bad\nline' }), /nombre/i)

    // 6) Proton Pass login allows metadata edit, refuses local password rotation / email_code
    const passItem = await v.addPassLogin({ label: 'Pass Login', domain: 'pass.example', username: 'ana', shareId: 'sh_1', itemId: 'it_1', agents: ['agt_main'] })
    const passEdited = await updateLogin(passItem.id, { label: 'Pass Renombrado', domain: 'pass.example, app.pass.example', agents: ['agt_main', 'agt_help'] })
    assert.equal(passEdited.label, 'Pass Renombrado')
    assert.deepEqual(passEdited.domains, ['pass.example', 'app.pass.example'])
    await assert.rejects(() => updateLogin(passItem.id, { password: 'nope' }), /Proton Pass/i)
    await assert.rejects(() => updateLogin(passItem.id, { authMethod: 'email_code' }), /Proton Pass/i)

    // 7) Card cannot be edited via updateLogin
    const card = await v.addCard({ number: '4242424242424242', expMonth: '12', expYear: '2030', cvc: '123', name: 'ANA', agents: ['agt_main'] })
    await assert.rejects(() => updateLogin(card.id, { label: 'X' }), /cuenta|tarjeta/i)

    // 8) Keychain delete failure when switching password -> email_code is NOT swallowed and leaves DB intact
    const origDelete = (v as any).secrets.delete
    ;(v as any).secrets.delete = async () => { throw new Error('keychain locked') }
    try {
      await assert.rejects(() => updateLogin(login.id, { authMethod: 'email_code' }), /keychain locked/)
      assert.equal(v.get(login.id).authMethod, 'password', 'DB method must remain password when secret delete fails')
    } finally {
      ;(v as any).secrets.delete = origDelete
    }
  } finally {
    unsub()
    cleanup()
  }
})

test('PATCH /api/vault/:id works on Mac and requires valid Face ID proof on paired iPhone', async () => {
  const w = await makeHttpWorld()
  try {
    const created = await w.mac('POST', '/api/vault/logins', {
      label: 'GitHub',
      domain: 'github.com',
      username: 'dev@example.com',
      password: 'InitPassword!1',
      agents: [w.main.id],
    })
    assert.equal(created.status, 200)
    const id = created.json.id as string

    // 1) Mac can edit directly without Face ID proof
    const macEdit = await w.mac('PATCH', `/api/vault/${id}`, {
      label: 'GitHub Principal',
      domain: 'github.com, gist.github.com',
      username: 'dev2@example.com',
      agents: [w.main.id, w.helper.id],
      password: '',
    })
    assert.equal(macEdit.status, 200, JSON.stringify(macEdit.json))
    assert.equal(macEdit.json.label, 'GitHub Principal')
    assert.deepEqual(macEdit.json.domains, ['github.com', 'gist.github.com'])
    assert.equal(macEdit.json.username, 'dev2@example.com')
    assert.deepEqual(macEdit.json.agents, [w.main.id, w.helper.id])
    assert.doesNotMatch(JSON.stringify(macEdit.json), /InitPassword/)
    assert.deepEqual(await w.app.vault.secret(id, 'check', w.main.id), { password: 'InitPassword!1' })

    // 2) Paired iPhone WITHOUT Face ID proof -> 403, nothing changed
    const iphone = await w.phone()
    const noProof = await iphone.as('PATCH', `/api/vault/${id}`, { label: 'Robada', password: 'Hacked!999' })
    assert.equal(noProof.status, 403)
    assert.match(String(noProof.json?.error), /Face ID/)
    assert.equal(w.app.vault.get(id).label, 'GitHub Principal')
    assert.deepEqual(await w.app.vault.secret(id, 'check', w.main.id), { password: 'InitPassword!1' })

    // 3) Paired iPhone WITH proof for tampered body or wrong path -> 403
    const body = { label: 'GitHub iPhone', domain: 'github.com', username: 'dev3@example.com', password: 'PhoneRotated!2', agents: [w.main.id] }
    const badBody = await iphone.proved('PATCH', `/api/vault/${id}`, body, { signed: { body: { ...body, username: 'otro@example.com' } } })
    assert.equal(badBody.status, 403)
    const badPath = await iphone.proved('PATCH', `/api/vault/${id}`, body, { signed: { path: `/api/vault/${id}x` } })
    assert.equal(badPath.status, 403)

    // 4) Paired iPhone WITH valid Face ID proof -> 200, rotates password & never returns secret
    const ok = await iphone.proved('PATCH', `/api/vault/${id}`, body)
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    assert.equal(ok.json.label, 'GitHub iPhone')
    assert.equal(ok.json.username, 'dev3@example.com')
    assert.deepEqual(ok.json.agents, [w.main.id])
    assert.doesNotMatch(JSON.stringify(ok.json), /PhoneRotated/)
    assert.deepEqual(await w.app.vault.secret(id, 'check', w.main.id), { password: 'PhoneRotated!2' })

    // 5) Reusing the same nonce -> 403
    const replay = await iphone.proved('PATCH', `/api/vault/${id}`, body, { nonce: ok.nonce })
    assert.equal(replay.status, 403)

    // 6) Paired iPhone CANNOT widen `agents` via PATCH even WITH valid Face ID proof (Mac-only!)
    const widenAgents = await iphone.proved('PATCH', `/api/vault/${id}`, {
      label: 'GitHub iPhone',
      domain: 'github.com',
      username: 'dev3@example.com',
      agents: [w.main.id, w.helper.id],
    })
    assert.equal(widenAgents.status, 403, JSON.stringify(widenAgents.json))
    assert.match(String(widenAgents.json?.error), /solo se cambia desde la app de la Mac/i)
    assert.deepEqual(w.app.vault.get(id).agents, [w.main.id], 'helper must NOT have been granted access from iPhone')
  } finally {
    w.cleanup()
  }
})
