import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hideVaultSecrets } from '../src/tools/browser.ts'
import { urlOrigin } from '../src/tools/provenance.ts'
import { shellTools } from '../src/tools/mac.ts'
import { missingToolNote } from '../src/tools/registry.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Db } from '../src/db.ts'

// The agent named pass.proton.me first, was refused, then a search showed it.
test('a home page that a search showed opens, even if the agent named it first and was refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-arreglos-'))
  const db = new Db(dir)
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  conversations.add(c.id, { role: 'user', content: 'Dime la password', source: 'app' })
  conversations.add(c.id, { role: 'tool', content: 'Resultado de una web', toolCallId: 'a', toolName: 'web_fetch', source: 'tool' })
  conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'b', name: 'browser_open', arguments: JSON.stringify({ url: 'https://pass.proton.me' }) }], source: 'agent' })
  const ctx: any = { app: { conversations, activity: { add() {} }, db: { setting: (_k: string, d: unknown) => d }, vault: { list: () => [] } }, agent: { id: 'agt_1', name: 'Faro' }, conversationId: c.id, tainted: true }
  assert.equal(urlOrigin(ctx, 'https://pass.proton.me/'), 'agent', 'before the search: only the agent named it')
  conversations.add(c.id, { role: 'tool', content: 'To sign in, go to `pass.proton.me` and use your Proton Account', toolCallId: 'c', toolName: 'web_search', source: 'tool' })
  assert.equal(urlOrigin(ctx, 'https://pass.proton.me/'), 'site')
  // Only the home page: a path the agent writes still carries data, and a made-up subdomain stays closed.
  assert.equal(urlOrigin(ctx, 'https://pass.proton.me/Lupe'), 'agent')
  assert.equal(urlOrigin(ctx, 'https://lupe.proton.me/'), 'agent')
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('a password revealed on a password manager never reaches the model', () => {
  const page = 'Actual Budget (servidor local)\nUsername ana.prueba\nPassword Cobalto7-Faro2-Brisa9-Marea4-Velero3\nWebsite 127.0.0.1:5006\n[e12] button "Copiar"'
  const hidden = hideVaultSecrets('https://pass.proton.me/u/1/share/x/item/y', page)
  assert.doesNotMatch(hidden, /Cobalto7/)
  assert.match(hidden, /oculta: la ve tu persona/)
  assert.match(hidden, /Actual Budget \(servidor local\)/)
  assert.match(hidden, /\[e12\] button "Copiar"/)
  // Anywhere else, the page is read as it is.
  assert.equal(hideVaultSecrets('https://www.ejemplo.com/', page), page)
})

// A password with an «@» or a «.me» in it was taken for an address, and left readable.
test('on a password manager only a whole e-mail or a whole web address stays readable: a password with «@» or «.com» in it is hidden', () => {
  const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
  const hidden = (text: string) => hideVaultSecrets(PASS, text)
  for (const secret of ['FAKE@pw.me-1!', 'FAKE.com0000', 'FAKE.me-0000', 'Lupe2024a@b', 'lupe@ejemplo.com!9x', 'www.Secreta99', 'Fake7.Pw-ok', 'https://lupe:Secreta99@ejemplo.com/', 'https://Secreta99']) {
    const read = hidden(`Password ${secret}\n[e12] button "Copy"`)
    assert.ok(!read.includes(secret), `${secret} must not be read`)
    assert.match(read, /Password •••••• \(oculta: la ve tu persona\)/, secret)
  }
  // What says where things are stays: her e-mail, a site's host, an element's ref (in a frame too).
  const page = 'Username lupe@ejemplo.com\nEmail Lupe.Perez+pass@Correo.Ejemplo.org.\nWebsite https://account.proton.me\nSite mi-banco.com, web3.io\nActual http://127.0.0.1:5006/\n[f12:e345] button "Copy"'
  assert.equal(hidden(page), page)
  // Not what follows the host: a path or a query may be a link that carries a secret (or a password in that shape).
  assert.equal(hidden('Website https://account.proton.me/u/0/login?x=1\nSite web3.io/app\nActual http://127.0.0.1:5006/budget'), 'Website https://account.proton.me/•••••• (oculta: la ve tu persona)\nSite web3.io/•••••• (oculta: la ve tu persona)\nActual http://127.0.0.1:5006/•••••• (oculta: la ve tu persona)')
  // A short «a@b» is neither a password as a page shows one (8 characters or more) nor an address: left as it is.
  assert.equal(hidden('a@b'), 'a@b')
})

test('the terminal refuses to read passwords from the Keychain before asking her', () => {
  const shell = shellTools[0]
  // «Pregúntame antes»: its box closes Faro's whole data folder (in «Automático» only the Keychain, faro.db, secrets.enc, tailscale/ and backups/).
  const ctx: any = { agent: { id: 'agt_1' }, app: { db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'ask' : d) } } }
  assert.throws(() => shell.describe!({ command: 'security find-generic-password -s actual -w' } as any, ctx), /cifradas dentro de Faro/)
  assert.throws(() => shell.describe!({ command: 'security dump-keychain' } as any, ctx), /browser_handoff/)
  // Faro's data and the Keychain are closed to the box: refused at once (never a useless question), however the
  // path is written; an ordinary command is tier 2, which automatic mode never asks about.
  assert.throws(() => shell.describe!({ command: 'ls ~/Library/Application\\ Support/Faro' } as any, ctx), /no se lo pido/)
  assert.throws(() => shell.describe!({ command: 'ls -la "$HOME/Library/Application Support/Faro/"' } as any, ctx), /no se lo pido/)
  assert.throws(() => shell.describe!({ command: 'echo x; security list-keychains' } as any, ctx), /no se lo pido/)
  assert.equal((shell.describe!({ command: 'grep -ri security ~/Documents/notas.txt' } as any, ctx) as any).tier, 2)
  assert.equal((shell.describe!({ command: 'echo $FARO_PORT' } as any, ctx) as any).tier, 2)
})

test('a tool she switched off says so instead of «no existe»', () => {
  const app: any = { db: { setting: (k: string, d: unknown) => (k === 'capabilities.disabled' ? ['finance'] : d) } }
  const agent: any = { tools: ['finance', 'web'] }
  assert.match(missingToolNote(app, agent, 'actual_status'), /apagó ese grupo \(«finance»\) en Ajustes › Conexiones/)
  assert.match(missingToolNote(app, { tools: ['web'] } as any, 'actual_status'), /no es tuyo/)
  assert.match(missingToolNote(app, agent, 'no_such_tool'), /no existe/)
})
