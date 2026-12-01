import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isOneTimeCodeText, isVaultSecretText, vaultChatFields, completeVaultLogin } from '../../shared/vault-chat.ts'
import { createDrafts } from '../../ui/src/api/drafts.ts'

const deliveries = [
  'email: synthetic@example.test; código: 482913',
  'Mi código de acceso es 482913.',
  'My verification code is 482913.',
  'OTP: 482913',
  'TOTP = 482913',
  'OTP code: 482913', 'TOTP code: 482913',
  'Código por correo: 482913', 'Código por correo electrónico: 482913',
  'Mi código de verificación por correo es 482913',
  'Código enviado al correo: 482913', 'Código que me enviaron al correo: 482913',
  'Email code: 482913', 'Email verification code: 482913', 'SMS code: 482913',
  'Code sent to my email: 482913',
  '{"verificationCode":"482913"}', '{"OTPCode":"482913"}',
  'Código de verificación: 482913',
  'Código de un solo uso: 482913',
  'Mi código para iniciar sesión es 482913',
  'One-time code: 482913',
  'Sign-in code: 482913',
  '2FA code: 482913',
  '{"email":"synthetic@example.test","verification_code":"482913"}',
  '{"domain":"shop.example","email":"synthetic@example.test","code":"482913","authMethod":"email_code"}',
  'sitio: shop.example; correo: synthetic@example.test; nombre: Código de acceso es 482913',
  'domain: shop.example; username: synthetic@example.test; password: fixture-password; OTP: 482913',
]

test('explicit one-time codes are intercepted without creating any reusable credential or prefill fields', () => {
  for (const text of deliveries) {
    assert.equal(isOneTimeCodeText(text), true, text)
    assert.equal(isVaultSecretText(text), true, text)
    assert.deepEqual(vaultChatFields(text), {}, text)
    assert.equal(completeVaultLogin(vaultChatFields(text)), false, text)
  }
})

test('postal, programming, product and reference codes remain ordinary chat', () => {
  for (const text of [
    'Código postal: 12345', 'El código de programación imprime 482913.',
    'The postal code is 12345.', 'This source code prints 482913.',
    'Referencia de pedido: 482913', 'Código de referencia: 482913',
    'El número de seguimiento es 482913.', 'Product code: 482913', 'Error code: 482913',
    'email: synthetic@example.test; código postal: 12345',
    'email: synthetic@example.test; zip code: 12345',
    'email: synthetic@example.test; reference code: 482913',
    'email: synthetic@example.test; source code: 482913',
    '{"email":"synthetic@example.test","postal_code":"12345"}',
    'What is an OTP?', 'What is OTP', 'I enabled 2FA', 'Activa 2FA', 'Explain verification code generation.', '482913',
  ]) assert.equal(isVaultSecretText(text), false, text)
})

test('draft persistence stops at the explicit code label and stays stopped at every digit, not only after six digits', () => {
  const data = new Map<string, string>()
  const storage = { get length() { return data.size }, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null }
  const drafts = createDrafts({ storage: () => storage })
  for (const label of ['OTP', 'OTP code', 'TOTP code', 'Código por correo', 'Código por correo electrónico', 'Email code', 'SMS code', 'My verification code', 'Mi código de acceso', 'email: synthetic@example.test; código']) {
    drafts.writeDraft('fixture', false, 'Texto anterior'); drafts.flushDrafts()
    for (let i = 0; i <= 8; i++) {
      const text = label + ': 482913'.slice(0, i)
      assert.equal(isVaultSecretText(text), true, text)
      drafts.writeDraft('fixture', false, text); drafts.flushDrafts()
      assert.equal(drafts.readDraft('fixture'), '', text)
      assert.equal(data.size, 0, text)
    }
  }
})

test('ordinary email-code method descriptions keep their intended mode without inventing a password', () => {
  for (const text of ['Entra con correo y código, sin contraseña.', 'Sign in with an email code, without a password.']) {
    const fields = vaultChatFields(text)
    assert.equal(fields.authMethod, 'email_code'); assert.equal(fields.password, undefined)
  }
  assert.deepEqual(vaultChatFields('{"domain":"shop.example","email":"synthetic@example.test","authMethod":"email_code"}'), { domain: 'shop.example', username: 'synthetic@example.test', authMethod: 'email_code' })
})

test('authenticated HTTP rejects labelled OTPs before history, queues, requests, vault or model dispatch, without echoing the code', async t => {
  process.env.FARO_SECRETS = 'file'
  const { App } = await import('../src/app.ts'), { Auth } = await import('../src/api/auth.ts'), { createApi } = await import('../src/api/http.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-otp-intake-')), app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(agent.id), forwarded: unknown[] = []
  t.mock.method(app.runtime, 'send', (_id: string, input: unknown) => { forwarded.push(input); return { runId: 'synthetic', queued: true } })
  const admin = 'o'.repeat(32), handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const counts = () => Object.fromEntries(['messages', 'run_queue', 'vault_items', 'vault_create_requests'].map(table => [table, app.db.get(`SELECT COUNT(*) n FROM ${table}`)!.n]))
  const before = counts()
  for (const text of deliveries) {
    const res: Response = await fetch(`http://127.0.0.1:${address.port}/api/conversations/${conversation.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, requestId: 'synthetic_otp_request' }) })
    const body = await res.text()
    assert.equal(res.status, 422, text); assert.doesNotMatch(body, /482913|synthetic@example\.test/)
    assert.deepEqual(counts(), before); assert.equal(forwarded.length, 0)
  }
})

test('long pastes are read in linear time: no address search or clause start rescans the text (the server has one thread)', () => {
  const N = 100_000
  const texts = [
    'a1b2c3d4'.repeat(N / 8), // a hex dump: no '@'
    'https://example.com/' + 'x'.repeat(N - 20), // a long address of a page
    'x@' + 'y'.repeat(N - 2), // an '@' and no dot
    'ana@correo.es' + '\n'.repeat(N / 2) + 'hola', // an address, then many lines
    'ana@correo.es\n' + ' "'.repeat(N / 2),
    'codigo de '.repeat(N / 10),
    // Two lines whose first starts as an address and goes on through a long dotted run (an address list, minified
    // numbers) that ends in a space or another '@': an address pattern backtracked through every dot.
    'a@' + 'b.'.repeat(N / 2 - 4) + ' c\nxyzw',
    'ana@x.es,' + '1.5,'.repeat(N / 4 - 4) + '@y\n¿qué es esto?',
  ]
  for (const text of texts) {
    const t = performance.now()
    isVaultSecretText(text)
    isOneTimeCodeText(text)
    vaultChatFields(text)
    completeVaultLogin({ domain: 'x.es', username: text.split('\n')[0], authMethod: 'email_code' })
    const ms = performance.now() - t
    assert.ok(ms < 250, `${ms.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 20))}…`)
  }
  // The same answers as before for what it is for.
  assert.equal(isOneTimeCodeText('ana@correo.es\n\n   código: 482913'), true)
  assert.equal(isOneTimeCodeText('ana@correo.es; mi code is 4829'), true)
  assert.equal(isOneTimeCodeText('ana@correo.es barcode: 1234'), false)
  assert.equal(isOneTimeCodeText('el código postal es 28001'), false)
})
