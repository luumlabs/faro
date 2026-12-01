import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { appCovers, isAppName, parseSites, siteCovers, siteNear } from '../src/services/sites.ts'
import { browserTools } from '../src/tools/browser.ts'
import { knownSite } from '../src/tools/provenance.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * The Cofre's «Sitio», from a case: a login saved as «proton mail» was never offered on pass.proton.me, Proton
 * Pass's unlock page has no username field, and with nothing to fill the agent went looking in Safari. A service's
 * own sign-in hosts are covered, a password-only page is filled, and the error says what the Cofre holds.
 */

const tool = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>

test('«Sitio»: web addresses, app names and services, several with commas', () => {
  assert.deepEqual(parseSites('https://www.Amazon.es/login?x=1'), { sites: ['amazon.es'], bad: [] })
  assert.deepEqual(parseSites('proton.me, pass.proton.me; Telegram'), { sites: ['proton.me', 'pass.proton.me', 'Telegram'], bad: [] })
  assert.deepEqual(parseSites('Proton Mail'), { sites: ['Proton Mail'], bad: [] })
  assert.deepEqual(parseSites('127.0.0.1:5007'), { sites: ['127.0.0.1'], bad: [] })
  assert.deepEqual(parseSites('gmail..com').bad, ['gmail..com'])
  assert.deepEqual(parseSites('amazon.es, AMAZON.ES').sites, ['amazon.es'])
  assert.deepEqual(parseSites('  ').sites, [])
})

test('a service covers its own sign-in hosts, and only those; a plain site only itself', () => {
  for (const saved of ['proton mail', 'Proton Mail', 'proton', 'proton.me', 'mail.proton.me']) {
    assert.ok(siteCovers(saved, 'pass.proton.me'), saved)
    assert.ok(siteCovers(saved, 'account.proton.me'), saved)
  }
  assert.ok(!siteCovers('proton.me', 'evil.proton.me'))
  assert.ok(!siteCovers('proton mail', 'proton.me.evil.com'))
  assert.ok(siteCovers('gmail', 'accounts.google.com'))
  assert.ok(siteCovers('amazon.es', 'amazon.es'))
  assert.ok(!siteCovers('amazon.es', 'shop.amazon.es'))
  assert.ok(siteNear('amazon.es', 'shop.amazon.es'))
  assert.ok(!siteCovers('Telegram', 'telegram.org'))
  assert.ok(isAppName('Telegram') && !isAppName('proton mail') && !isAppName('amazon.es'))
  // A Mac app: by its name or bundle id, or by its service.
  assert.ok(appCovers('Telegram', { name: 'Telegram' }))
  assert.ok(appCovers('proton.me', { name: 'Proton Mail', bundleId: 'ch.protonmail.desktop' }))
  assert.ok(!appCovers('amazon.es', { name: 'Proton Mail' }))
})

function vault() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-cofre-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  const store = new Map<string, string>()
  const secrets: any = { set: async (k: string, v: string) => void store.set(k, v), get: async (k: string) => store.get(k) ?? null, delete: async (k: string) => void store.delete(k) }
  return { v: new Vault(db, secrets), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('the Cofre keeps what she wrote, offers it on Proton Pass, and its sites can be changed', async () => {
  const { v, cleanup } = vault()
  try {
    const it = await v.addLogin({ domain: 'proton mail', username: 'ana@proton.me', password: 'x', agents: ['agt_1'] })
    assert.deepEqual(it.domains, ['proton mail'])
    assert.deepEqual(v.loginsFor('pass.proton.me', 'agt_1').map((i) => i.id), [it.id])
    assert.deepEqual(v.loginsFor('example.com', 'agt_1'), [])
    const changed = v.setMetadata(it.id, { sites: 'proton.me, Proton Mail' })
    assert.deepEqual(changed.domains, ['proton.me', 'Proton Mail'])
    assert.throws(() => v.setMetadata(it.id, { sites: 'gmail..com' }), /gmail\.\.com/)
    assert.throws(() => v.setMetadata(it.id, { sites: ' , ' }), /sitio/i)
    await assert.rejects(v.addLogin({ domain: 'gmail..com', username: 'a', password: 'b' }), /gmail\.\.com/)
  } finally {
    cleanup()
  }
})

function passPage(items: any[], frames: Record<string, any> = {}) {
  const UNLOCK = 'https://pass.proton.me/'
  const els: Record<string, any> = {
    e9: { tag: 'input', type: 'password', role: 'input', label: 'password' },
    e3: { tag: 'input', type: 'text', role: 'input', label: 'Email' },
    ...frames,
  }
  const fills: { ref: string; value: string }[] = []
  const bridge = {
    async call(op: string, params: any) {
      if (op === 'describe') return { submit: false, sensitive: els[params.ref].type === 'password', ref: params.ref, url: UNLOCK, frameUrl: UNLOCK, ...els[params.ref] }
      if (op === 'fill') fills.push({ ref: params.ref, value: params.value })
      return { url: UNLOCK, title: 'Proton Pass' }
    },
  }
  const loginsFor = (domain: string, agentId: string) => items.filter((i) => i.agents.includes(agentId) && i.domains.some((d: string) => siteCovers(d, domain) || siteNear(d, domain)))
  const ctx: any = {
    app: { bridge, vault: { loginsFor, list: () => items, secret: async () => ({ password: 'la-de-proton' }) }, activity: { add() {} }, db: { setting: (_k: string, d: any) => d } },
    agent: { id: 'agt_1', name: 'Faro' },
    conversationId: 'cnv_pass',
    signal: new AbortController().signal,
    tainted: false,
  }
  return { ctx, fills }
}

test('Proton Pass unlock: only the password, from a login saved as «proton mail»', async () => {
  const { ctx, fills } = passPage([{ id: 'v1', kind: 'login', label: 'proton mail', username: 'ana@proton.me', domains: ['proton mail'], agents: ['agt_1'] }])
  const t = tool('browser_fill_login')
  const a = { password_ref: 'e9' }
  const action = await t.describe(a, ctx)
  assert.equal(action.domain, 'pass.proton.me')
  const r = await t.run(a, { ...ctx, action })
  assert.deepEqual(fills, [{ ref: 'e9', value: 'la-de-proton' }])
  assert.match(r.content, /Cuenta v1.*proton mail[\s\S]*Contraseña rellenada[\s\S]*continuar/)
  assert.doesNotMatch(r.content, /la-de-proton/)
  // With a username field too, both go in, as before.
  fills.length = 0
  await t.run({ username_ref: 'e3', password_ref: 'e9' }, { ...ctx, action })
  assert.deepEqual(fills.map((f) => f.ref), ['e3', 'e9'])
})

test('a login is never filled into a frame of another host, a subdomain of the site included (audit 2026-11-10, M1)', async () => {
  const pass = { tag: 'input', type: 'password', role: 'input', label: 'password' }
  const { ctx, fills } = passPage([{ id: 'v1', kind: 'login', label: 'proton mail', username: 'ana@proton.me', domains: ['proton mail'], agents: ['agt_1'] }], {
    // Someone else's content on a subdomain of the page's site, framed by the page.
    'f1:e7': { ...pass, frameUrl: 'https://usuarios.pass.proton.me/widget', frameOrigin: 'https://usuarios.pass.proton.me' },
    'f1:e6': { tag: 'input', type: 'text', role: 'input', label: 'Email', frameUrl: 'https://usuarios.pass.proton.me/widget', frameOrigin: 'https://usuarios.pass.proton.me' },
    'f2:e8': { ...pass, frameUrl: 'https://evil.example/login', frameOrigin: 'https://evil.example' },
    // A frame the desktop says nothing about, and one with no site of its own (sandboxed): refused too.
    'f3:e5': { ...pass, frameUrl: undefined },
    'f4:e4': { ...pass, frameUrl: 'about:srcdoc', frameOrigin: 'null' },
    // The site's own frame (about:srcdoc inherits the page's origin, as Chromium reports it): filled.
    'f5:e2': { ...pass, frameUrl: 'about:srcdoc', frameOrigin: 'https://pass.proton.me' },
    'f6:e1': { ...pass, frameUrl: 'https://www.pass.proton.me/unlock' },
  })
  const t = tool('browser_fill_login')
  const action = await t.describe({ password_ref: 'e9' }, ctx)
  for (const ref of ['f1:e7', 'f2:e8', 'f3:e5', 'f4:e4']) {
    await assert.rejects(async () => t.run({ password_ref: ref }, { ...ctx, action }), /marco que no es pass\.proton\.me/, ref)
  }
  // Not the username either: it would tell that frame which account she has here.
  await assert.rejects(async () => t.run({ username_ref: 'f1:e6', password_ref: 'e9' }, { ...ctx, action }), /f1:e6 está dentro de un marco/)
  assert.equal(fills.length, 0, 'nothing was written, and the Cofre was not opened')
  await t.run({ password_ref: 'f5:e2' }, { ...ctx, action })
  await t.run({ password_ref: 'f6:e1' }, { ...ctx, action })
  assert.deepEqual(fills.map((f) => f.ref), ['f5:e2', 'f6:e1'])
})

test('nothing for this site: the error says what the Cofre holds and not to look elsewhere', async () => {
  const { ctx } = passPage([{ id: 'v1', kind: 'login', label: 'Telegram', username: 'ana', domains: ['Telegram'], agents: ['agt_1'] }])
  const t = tool('browser_fill_login')
  await assert.rejects(async () => t.describe({ password_ref: 'e9' }, ctx), (e: any) => {
    assert.match(e.message, /En el Cofre tienes: «Telegram» \(Telegram\); ninguna es para pass\.proton\.me/)
    assert.match(e.message, /«Telegram» no es una dirección web: vale para la app del Mac/)
    assert.match(e.message, /No busques la contraseña en Safari, Chrome, el Llavero/)
    return true
  })
})

test('a site of a saved service counts as one she uses (no «sitio nuevo» on pass.proton.me)', () => {
  const ctx: any = {
    app: { vault: { list: () => [{ kind: 'login', domains: ['proton mail'] }] }, db: { setting: (_k: string, d: any) => d }, conversations: undefined },
    conversationId: 'cnv_known',
    messages: [],
  }
  assert.ok(knownSite(ctx, 'pass.proton.me'))
})
