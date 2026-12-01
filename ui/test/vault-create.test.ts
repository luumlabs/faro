/*
 * The private account forms of a conversation (carried from ui/test/vault-create.test.ts, for the parts the new
 * interface uses, plus what is new here): what a form may send, which answer counts as «guardada», and what of a
 * message that looked like a login may be written again — never the secret.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { accountComplete, accountFields, accountHeading, accountSites, cancelledVaultReceipt, loginComplete, loginPrefill, mergeVaultRequests, requestPending, savedChatLogin, savedVaultReceipt, saveProblem } from '../src/components/chat/vault-create.ts'
import { readVaultCreateRequest, type VaultCreateRequest } from '../../shared/vault-create.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

const pending = (extra: Partial<VaultCreateRequest> = {}): VaultCreateRequest => ({
  id: 'request-a', conversationId: 'chat-a', agentId: 'agent-a', agentName: 'Faro', status: 'pending',
  fields: { domain: 'example.test', username: 'person@example.test', authMethod: 'email_code' },
  token: '00000000-0000-4000-8000-000000000001', itemId: null,
  createdAt: '2026-11-07T12:00:00Z', updatedAt: '2026-11-07T12:00:00Z', expiresAt: '2026-11-08T12:00:00Z', ...extra,
})

test('email-code payload excludes passwords, codes, grants and arbitrary draft fields', () => {
  const fields = accountFields({ domain: ' example.test ', username: ' person@example.test ', authMethod: 'email_code', password: 'discard-me', otp: '123456', code: '123456', agents: 'agent-other', token: 'other' })
  assert.deepEqual(fields, { domain: 'example.test', username: 'person@example.test', authMethod: 'email_code' })
  assert.equal(accountComplete(fields), true)
  assert.equal(accountComplete({ ...fields, username: ' ' }), false)
  assert.equal(accountComplete({ ...fields, domain: ' ' }), false)
  assert.equal(accountComplete({ ...fields, authMethod: 'password' }), false)
  assert.equal(accountComplete({ ...fields, authMethod: 'password', password: 'synthetic' }), true)
})

test('a password is sent exactly as typed, and only with the password method', () => {
  assert.equal(accountFields({ domain: 'a.test', username: 'u', authMethod: 'password', password: '  spaced synthetic  ' }).password, '  spaced synthetic  ')
  assert.equal('password' in accountFields({ domain: 'a.test', username: 'u', authMethod: 'email_code', password: 'x' }), false)
  // An unknown method is the password method: never a way to save an account without its secret by accident.
  assert.equal(accountFields({ domain: 'a.test', username: 'u', authMethod: 'whatever' }).authMethod, 'password')
  assert.equal(accountComplete({ domain: 'a.test', username: 'u', authMethod: 'whatever' }), false)
})

test('reconnect responses cannot resurrect completed requests or import another chat/agent', () => {
  const done = pending({ status: 'saved', itemId: 'item-a', updatedAt: '2026-11-07T12:01:00Z' })
  const merged = mergeVaultRequests([done], [pending(), pending({ id: 'foreign', conversationId: 'chat-b' }), pending({ id: 'foreign-agent', agentId: 'agent-b' })], 'chat-a', 'agent-a')
  assert.deepEqual(merged, [done])
  assert.equal(mergeVaultRequests([], [pending({ fields: { ...pending().fields, password: 'never' } as any })], 'chat-a', 'agent-a').length, 0)
  const cleaned = mergeVaultRequests([], [{ ...pending(), password: 'never' }], 'chat-a', 'agent-a')
  assert.equal('password' in cleaned[0]!, false)
  assert.deepEqual(mergeVaultRequests([], [null, 'x', 7, {}, undefined], 'chat-a', 'agent-a'), [])
})

test('expired requests are not actionable even before the next live event', () => {
  assert.equal(requestPending(pending(), Date.parse('2026-11-08T11:59:59Z')), true)
  assert.equal(requestPending(pending(), Date.parse('2026-11-08T12:00:00Z')), false)
  assert.equal(requestPending(pending({ status: 'cancelled' }), Date.parse('2026-11-07T13:00:00Z')), false)
})

test('save receipt must confirm this exact request, token, chat, agent and saved item', () => {
  const expected = pending(), saved = { ...expected, status: 'saved' as const, itemId: 'item-a' }
  const good = { vaultSaved: true, itemId: 'item-a', request: saved }
  assert.deepEqual(savedVaultReceipt(good, expected), saved)
  for (const value of [true, {}, { ...good, vaultSaved: false }, { ...good, itemId: 'item-other' }, { ...good, request: expected }, { ...good, request: { ...saved, agentId: 'agent-b' } }, { ...good, request: { ...saved, conversationId: 'chat-b' } }, { ...good, request: { ...saved, token: '00000000-0000-4000-8000-000000000002' } }]) assert.equal(savedVaultReceipt(value, expected), undefined)
})

test('cancel receipt cannot be a save or belong to another request', () => {
  const expected = pending(), cancelled = { ...expected, status: 'cancelled' as const }
  assert.deepEqual(cancelledVaultReceipt(cancelled, expected), cancelled)
  for (const value of [{ ...cancelled, id: 'request-b' }, { ...cancelled, status: 'saved', itemId: 'item-a' }, { ...cancelled, token: '00000000-0000-4000-8000-000000000002' }, { ...cancelled, itemId: 'unexpected' }]) assert.equal(cancelledVaultReceipt(value, expected), undefined)
})

test('optional account name is omitted when absent, cleared or whitespace', () => {
  for (const label of [undefined, '', '   ']) assert.equal('label' in accountFields({ domain: 'shop.test', username: 'person@example.test', authMethod: 'email_code', ...(label === undefined ? {} : { label }) }), false)
  assert.equal(accountFields({ label: '  My account  ' }).label, 'My account')
})

test('the conversation\'s login route counts as saved only with the item it became', () => {
  assert.equal(savedChatLogin({ vaultSaved: true, itemId: 'vlt_1' }), true)
  for (const value of [null, undefined, true, 'ok', {}, { ok: true }, { vaultSaved: true }, { vaultSaved: true, itemId: '' }, { vaultSaved: 'true', itemId: 'vlt_1' }, { vaultSaved: false, itemId: 'vlt_1' }]) assert.equal(savedChatLogin(value), false)
})

// ── A message that looked like a login ──

const SECRET = 'S3cret-SYNTHETIC'

test('what is written again in the private form is a site and an address — never the password, nor anything that holds it', () => {
  const cases: [string, object][] = [
    [`usuario: ana@example.test\ncontraseña: ${SECRET}`, { username: 'ana@example.test' }],
    [`ana@example.test\n${SECRET}`, { username: 'ana@example.test' }],
    [`sitio: banco.example, usuario: ana@example.test, contraseña: ${SECRET}`, { domain: 'banco.example', username: 'ana@example.test' }],
    // A name that is not unmistakably an address is not written again: it could be the secret, read as a name.
    [`sitio: tienda.example, usuario: ana, contraseña: ${SECRET}`, { domain: 'tienda.example' }],
    [`mi clave de usuario es ${SECRET}`, {}],
    [`contraseña: ${SECRET}`, {}],
    [`sk-SYNTHETICKEY12345678`, {}],
    // A site that is part of the password is not written again either.
    [`contraseña: banco.example-${SECRET}, sitio: banco.example`, {}],
    [`entro con un código por correo en tienda.example, mi correo es ana@example.test, contraseña: no tiene`, { username: 'ana@example.test', authMethod: 'email_code' }],
  ]
  for (const [text, expected] of cases) {
    const got = loginPrefill(text)
    assert.deepEqual(got, expected, text)
    assert.ok(!JSON.stringify(got).includes(SECRET), text)
    assert.ok(!('password' in got))
  }
})

test('a one-time code is never written again, and is never a whole login', () => {
  for (const text of ['mi código de verificación es 123456', 'ana@example.test\n123456', 'código por correo: 884213 para ana@example.test']) {
    const got = loginPrefill(text)
    assert.ok(!/\d{4,}/.test(JSON.stringify(got)), text)
    assert.ok(!('password' in got) && !('domain' in got), text)
    assert.equal(loginComplete(text), false, text)
  }
  assert.deepEqual(loginPrefill('mi código de verificación es 123456'), {})
})

test('only a whole login goes by the private store path; anything less gets the form', () => {
  assert.equal(loginComplete(`sitio: banco.example, usuario: ana@example.test, contraseña: ${SECRET}`), true)
  assert.equal(loginComplete(`usuario: ana@example.test\ncontraseña: ${SECRET}`), false, 'no site')
  assert.equal(loginComplete(`contraseña: ${SECRET}`), false)
  assert.equal(loginComplete('sk-SYNTHETICKEY12345678'), false)
})

test('a form that could not save says a fixed sentence chosen by the status, never the server\'s text', () => {
  assert.equal(saveProblem(422), 'missing')
  assert.equal(saveProblem(400), 'missing')
  assert.equal(saveProblem(409), 'changed')
  assert.equal(saveProblem(404), 'changed')
  assert.equal(saveProblem(403), 'changed')
  assert.equal(saveProblem(500), 'failed')
  assert.equal(saveProblem(undefined), 'failed')
  // Face ID cancelled or locked out on the iPhone: its own fixed sentence, whatever else came with it.
  assert.equal(saveProblem(undefined, 'FaceIdError'), 'unproven')
  assert.equal(saveProblem(undefined, 'TypeError'), 'failed')
  const form = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  // The error it shows is a catalog sentence; an exception's own message is never drawn.
  assert.match(form, /setProblem\(t\(PROBLEM\[saveProblem\(/)
  assert.ok(!/\.message\b/.test(form), 'no server or exception text reaches the form')
})

test('the private forms keep no secret: uncontrolled fields, emptied when the request ends, nothing in state or storage', () => {
  const form = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  assert.ok(!/\bvalue=\{/.test(form), 'no controlled field')
  assert.ok(!/onChange=/.test(form), 'nothing listens to what she types')
  assert.ok(!/localStorage|sessionStorage|writeDraft|toast\(|console\./.test(form))
  assert.match(form, /new FormData\(form\)/)
  assert.match(form, /finally \{\n\s*\/\/ The secret does not stay in its field a moment longer than the request\.\n\s*if \(form\) for \(const el of Array\.from\(form\.elements\)\) if \(el instanceof HTMLInputElement && el\.type === 'password'\) el\.value = ''/)
  // The password's field never gets a value from the app.
  assert.match(form, /defaultValue=\{secret \? undefined : known\}/)
  // The conversation keeps what may be written again (a site, an address) and, only while the form is open, her
  // message in memory for «Enviar tal cual»: never in a draft or storage, gone with the form (enviar-tal-cual.test.ts).
  const faro = readFileSync(new URL('../src/views/Faro.tsx', import.meta.url), 'utf8')
  assert.match(faro, /setLogin\(\{ key: Date\.now\(\), prefill: loginPrefill\(payload\.text\), \.\.\.\(sent \? \{ requestId \} : \{\}\), /)
})

test('the live views keep nothing she types: the hidden field is emptied before its words are sent, and frames stay out of storage', () => {
  const live = readFileSync(new URL('../src/chat/Live.tsx', import.meta.url), 'utf8')
  assert.ok(!/localStorage|sessionStorage|writeDraft|toast\(|console\.|sendMessage|setState\(/.test(live))
  for (const start of ['const flush = () => {', 'const type = () => {']) {
    const body = live.slice(live.indexOf(start), live.indexOf('\n  }\n', live.indexOf(start)))
    assert.ok(body.indexOf('el.value = SENTINEL') > 0 && body.indexOf('el.value = SENTINEL') < body.search(/send\(/), start)
  }
  // The field the keyboard writes into is never a controlled one.
  assert.ok(!/\bvalue=\{/.test(live))
})

test('a prepared account is called by its site, never by the name the model gave it; every site is its own line', () => {
  // The judge's attack: label «Santander», three sites, the last one not hers. A one-line field showed
  // «santander.es, particulares.ban…» under the heading «…una cuenta para Santander».
  const sites = accountSites('santander.es, particulares.bancosantander.es, evil.example')
  assert.deepEqual(sites, ['santander.es', 'particulares.bancosantander.es', 'evil.example'])
  // Sites of more than one owner have no single name: the card names none and the lines say them all.
  assert.equal(accountHeading(sites), undefined)
  assert.equal(accountHeading(['santander.es']), 'santander.es')
  assert.equal(accountHeading(['www.santander.es', 'particulares.santander.es']), 'santander.es')
  assert.equal(accountHeading(['accounts.google.com.security-check.evil.example']), 'evil.example')
  assert.equal(accountHeading(['santander.es', 'santander.es.evil.example']), undefined)
  // An app's name (no web page will ever match it) is what she wrote, as it is.
  assert.equal(accountHeading(['Telegram']), 'telegram')
  assert.equal(accountHeading(['Telegram', 'telegram.org']), undefined)
  assert.equal(accountHeading([]), undefined)
  // The heading takes sites only: there is no way to hand it the label.
  assert.equal(accountHeading.length, 1)
  // One per line, as the server wrote them; nothing merged, nothing invented, no empty lines, no repeats.
  assert.deepEqual(accountSites(' a.test ;b.test\n\n a.test ,, Fixture  Mail '), ['a.test', 'b.test', 'Fixture Mail'])
  assert.deepEqual(accountSites(undefined), [])
  assert.deepEqual(accountSites(''), [])
  assert.equal(accountSites(Array.from({ length: 40 }, (_, i) => `s${i}.test`).join(',')).length, 20)
  // What the form sends after she takes one away is exactly what is left on screen.
  const left = sites.filter((s) => s !== 'evil.example')
  assert.equal(accountFields({ domain: left.join(', '), username: 'ana@example.test', authMethod: 'email_code' }).domain, 'santander.es, particulares.bancosantander.es')
  // The card's own source: the label is neither shown nor sent, and sites are lines (her own field only when she
  // chooses to change them: ui/test/cofre-borrar.test.ts).
  const card = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(card, /fields\.label|name="label"|initial\.label/)
  assert.match(card, /accountHeading\(sites\)/)
  assert.match(card, /prepared=\{sites\}/)
})

test('«Guardada en tu Cofre» is said for a moment: it leaves by itself and when the conversation goes on', () => {
  const src = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  // It used to stay under the conversation for good, below everything said afterwards.
  assert.match(src, /window\.setTimeout\(\(\) => setSaved\(\[\]\), SAVED_SHOWN_MS\)/)
  assert.match(src, /useEffect\(\(\) => setSaved\(\[\]\), \[asked, conversationId, agentId\]\)/)
  assert.match(src, /export const SAVED_SHOWN_MS = \d{4}\b/)
})

test('a login saved from the chat is not «no guardada» because the reload after it failed, and the form re-sends under the same key (A170)', () => {
  const store = readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8')
  const vault = store.slice(store.indexOf('if (!plain && isVaultSecretText(payload.text)) {'), store.indexOf('const s = state'))
  assert.match(vault, /await sendingClient\(c\)\.signed\('POST'/)
  assert.match(vault, /void loadMessages\(conversationId\)\.catch\(\(\) => undefined\)/)
  assert.doesNotMatch(vault, /await loadMessages/)
  const faro = readFileSync(new URL('../src/views/Faro.tsx', import.meta.url), 'utf8')
  assert.match(faro, /const requestId = crypto\.randomUUID\(\)/)
  assert.match(faro, /sendMessage\(id, \{ text: payload\.text, images: \[\], requestId \}\)/)
  assert.match(faro, /form\(true\)/)
  const thread = readFileSync(new URL('../src/chat/Thread.tsx', import.meta.url), 'utf8')
  assert.match(thread, /requestId=\{login\.requestId\}/)
  const priv = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  assert.match(priv, /requestId\.current = first \?\? crypto\.randomUUID\(\)/)
})

// ── The site Faro puts in a new account's form (16 nov): filled in, hers to change, and said when she did not write it ──

test('the form keeps which sites Faro proposed and which of them are new or look like another, and nothing else', () => {
  const notes = { proposed: ['fixtureflix.support'], unfamiliar: [], lookalike: ['fixtureflix.support'] }
  const request = pending({ siteNotes: notes })
  assert.deepEqual(readVaultCreateRequest(request), request)
  assert.deepEqual(mergeVaultRequests([], [request], 'chat-a', 'agent-a')[0]!.siteNotes, notes)
  assert.equal(mergeVaultRequests([], [pending()], 'chat-a', 'agent-a')[0]!.siteNotes, undefined)
  const kept = mergeVaultRequests([], [pending({ siteNotes: { ...notes, extra: 'x' } as any })], 'chat-a', 'agent-a')
  assert.equal(kept.length, 0, 'a note with fields of its own is not a request this app reads')
  for (const bad of [{ proposed: 'x' }, { proposed: [], unfamiliar: [], lookalike: [], more: 1 }, { proposed: ['a.example'], unfamiliar: ['b.example'], lookalike: [] }, { proposed: [7], unfamiliar: [], lookalike: [] }]) assert.equal(readVaultCreateRequest(pending({ siteNotes: bad as any })), undefined, JSON.stringify(bad))
})

test('the prepared form opens with the site filled in, lets her change it, and says what Faro proposed', () => {
  const form = readFileSync(new URL('../src/chat/Private.tsx', import.meta.url), 'utf8')
  assert.match(form, /notes=\{r\.siteNotes\}/)
  assert.match(form, /chat\.cuentaCambiarSitio/)
  assert.match(form, /chat\.cuentaSitioPropuesto/)
  assert.match(form, /chat\.cuentaSitioNuevo/)
  assert.match(form, /chat\.cuentaSitioParecido/)
  // Changing it is her own field, filled with what Faro proposed: still no controlled field, nothing listens to her typing.
  assert.match(form, /<Field name="domain" label=\{t\('chat\.cuentaSitio'\)\} known=\{sites\.join\(', '\)\} \/>/)
  assert.ok(!/\bvalue=\{/.test(form)); assert.ok(!/onChange=/.test(form))
  for (const key of ['cuentaCambiarSitio', 'cuentaSitioPropuesto', 'cuentaSitioNuevo', 'cuentaSitioParecido']) {
    assert.ok((es as any).chat[key], `es ${key}`)
    assert.ok((en as any).chat[key], `en ${key}`)
  }
})
