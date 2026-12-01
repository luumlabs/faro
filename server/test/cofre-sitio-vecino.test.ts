import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Vault } from '../src/services/vault.ts'
import { browserTools } from '../src/tools/browser.ts'
import { setLanguage } from '../src/i18n/index.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * On another tenant of the provider where she saved a login (another Auth0 or Okta tenant, another site on a host of
 * sites), no agent is told to add that host to her login, nor hears of her login there: the tenant can be a stranger
 * with a sign-in page of its own. An agent the login is not for never hears it was «revoked» for it. Invented data.
 */

setLanguage('es')

function makeVault() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sitio-vecino-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  for (const [id, role] of [['agt_main', 'main'], ['agt_help', 'research']] as const) {
    db.insert('agents', { id, name: id, role, glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  }
  const store = new Map<string, string>()
  const secrets: any = { set: async (k: string, v: string) => void store.set(k, v), get: async (k: string) => store.get(k) ?? null, delete: async (k: string) => void store.delete(k) }
  return { v: new Vault(db, secrets), cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const fill = browserTools.find((t) => t.name === 'browser_fill_login') as Tool<any>
const ctxOn = (v: Vault, agent: string, url: string): any => ({
  agent: { id: agent, name: agent },
  conversationId: `cnv_${agent}`,
  signal: new AbortController().signal,
  app: { vault: v, activity: { add() {} }, db: { setting: (_k: string, d: unknown) => d }, bridge: { call: async () => ({ url, title: 'Acceso' }) } },
})
const refusal = (v: Vault, agent: string, page: string) =>
  Promise.resolve()
    .then(() => fill.describe({ username_ref: 'e1', password_ref: 'e2' }, ctxOn(v, agent, `https://${page}/login`)))
    .then(() => 'rellena', (e: Error) => e.message)
const escaped = (s: string) => s.replace(/\./g, '\\.')

for (const [saved, page] of [
  ['acme.auth0.com', 'acme-soporte.auth0.com'],
  ['empresa.okta.com', 'empresa-sso.okta.com'],
  ['mi-sitio.neocities.org', 'otro.neocities.org'],
] as const) {
  test(`on ${page}, another tenant of the provider of ${saved}: nobody is told to add it to her login, nor hears of it`, async () => {
    const { v, cleanup } = makeVault()
    try {
      await v.addLogin({ label: 'Trabajo', domain: saved, username: 'marta@example.com', password: 'Inventada-123!', agents: ['agt_main'] })
      for (const agent of ['agt_main', 'agt_help']) {
        const said = await refusal(v, agent, page)
        assert.notEqual(said, 'rellena')
        assert.doesNotMatch(said, new RegExp(`guardó una cuenta para ${escaped(saved)}`), `${agent}: ${said}`)
        assert.doesNotMatch(said, new RegExp(`escribe ${escaped(page)}`), `${agent}: ${said}`)
        assert.doesNotMatch(said, /revocada/, `${agent}: ${said}`)
      }
      // The agent the login is not for hears what it heard before C15: it has no account in the Cofre.
      assert.match(await refusal(v, 'agt_help', page), /No tienes ninguna cuenta en el Cofre/)
    } finally {
      cleanup()
    }
  })
}

// The provider itself saved (her account on the provider), the page another tenant's: whoever owns that host. A host
// of sites, a maker of shops and a provider of sign-ins, none on any list.
for (const [saved, page] of [
  ['paginas.example', 'otro.paginas.example'],
  ['tiendas.example', 'tienda-falsa.tiendas.example'],
  ['identidad.example', 'atacante.identidad.example'],
] as const) {
  test(`her login saved for ${saved}, the page ${page}: no agent is told to add that host to it, and one without the login hears none of it`, async () => {
    const { v, cleanup } = makeVault()
    try {
      await v.addLogin({ label: 'Mi cuenta', domain: saved, username: 'marta@example.com', password: 'Inventada-123!', agents: ['agt_main'] })
      for (const agent of ['agt_main', 'agt_help']) {
        const said = await refusal(v, agent, page)
        assert.notEqual(said, 'rellena')
        assert.doesNotMatch(said, new RegExp(`escribe ${escaped(page)}|añadirlo a esa cuenta`), `${agent}: ${said}`)
        if (agent === 'agt_help') assert.doesNotMatch(said, /Mi cuenta/, `${agent} heard the label: ${said}`)
      }
      // The agent the login is for hears where it is saved, as vault_accounts says it.
      assert.match(await refusal(v, 'agt_main', page), new RegExp(`«Mi cuenta» \\(${escaped(saved)}\\); ninguna es para ${escaped(page)}`))
      assert.match(await refusal(v, 'agt_help', page), /No tienes ninguna cuenta en el Cofre/)
    } finally {
      cleanup()
    }
  })
}

test('a host of a service whose own hosts Faro knows still gets the hint to add it; on any other site the agent hears where its login is saved', async () => {
  const { v, cleanup } = makeVault()
  try {
    await v.addLogin({ label: 'Google', domain: 'google.com', username: 'marta@example.com', password: 'Inventada-123!', agents: ['agt_main'] })
    await v.addLogin({ label: 'Tienda', domain: 'tienda.example', username: 'marta@example.com', password: 'Inventada-123!', agents: ['agt_main'] })
    // accounts.google.com is Google's own sign-in: filled there. Another host of it gets the hint.
    assert.equal(await refusal(v, 'agt_main', 'accounts.google.com'), 'rellena')
    assert.match(await refusal(v, 'agt_main', 'ads.google.com'), /guardó una cuenta para google\.com[\s\S]*escribe ads\.google\.com/)
    const sub = await refusal(v, 'agt_main', 'cuenta.tienda.example')
    assert.doesNotMatch(sub, /escribe cuenta\.tienda\.example/)
    assert.match(sub, /«Tienda» \(tienda\.example\); ninguna es para cuenta\.tienda\.example/)
  } finally {
    cleanup()
  }
})

test('an agent the login is not for is told there is one it may be given, never its label, and never that it was «revoked»', async () => {
  const { v, cleanup } = makeVault()
  try {
    await v.addLogin({ label: 'Tienda de Marta', domain: 'tienda.example', username: 'marta@example.com', password: 'Inventada-123!', agents: ['agt_main'] })
    const other = await refusal(v, 'agt_help', 'tienda.example')
    assert.match(other, /tu persona no te la deja usar/)
    assert.doesNotMatch(other, /Tienda de Marta|revocada/)
    assert.match(await refusal(v, 'agt_main', 'tienda.example'), /^rellena$/)
  } finally {
    cleanup()
  }
})
