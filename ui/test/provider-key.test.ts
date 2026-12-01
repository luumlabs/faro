import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PROVIDER_KEY_SENTENCE, mergeProviderKeyRequest, providerKeyComplete, providerKeyFailure, providerKeyField, providerKeyOutcome, providerKeyPending } from '../src/components/chat/provider-key.ts'
import * as providerKey from '../src/components/chat/provider-key.ts'
import * as sharedKey from '../../shared/provider-key.ts'
import { isVaultSecretText } from '../../shared/vault-chat.ts'
import { describeStep, type Step } from '../src/components/chat/steps.ts'
import type { Message } from '../src/api/store.ts'
import { readProviderKeyAnswer, readProviderKeyRequest, type ProviderKeyRequest } from '../../shared/provider-key.ts'
import es from '../src/i18n/es/chat.ts'
import en from '../src/i18n/en/chat.ts'

/*
 * The private form where she pastes a model provider's key (ui/src/chat/Private.tsx, ProviderKey), opened while Faro
 * connects that provider by talking. What is pinned: only the key leaves the form, to its one route, signed from the
 * iPhone or the iPad; it is gone from its field when the request ends; every sentence she reads is a fixed one chosen
 * by a word of the server's, never text that could repeat her key; and «conectado» leaves by itself.
 */

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const at = (ms: number) => new Date(Date.UTC(2026, 10, 11) + ms).toISOString()
const request = (patch: Partial<ProviderKeyRequest> = {}): ProviderKeyRequest => ({ id: 'kyr_1', conversationId: 'cnv_1', status: 'pending', provider: 'groq', label: 'Groq', token: '0f8fad5b-d9cb-469f-a165-70867728950e', createdAt: at(0), updatedAt: at(0), expiresAt: at(3600_000), ...patch })
const NOW = Date.parse(at(1000))
const KEY = 'gsk_FAKEfakeFAKEfake0123456789abcdefABCDEFz37Q'

test('the form sends the key, and nothing else it was given', () => {
  assert.deepEqual(providerKeyField({ apiKey: ` ${KEY}\n`, token: 'x', baseUrl: 'https://evil.example' }), { apiKey: KEY })
  assert.equal(providerKeyComplete({ apiKey: KEY }), true)
  assert.equal(providerKeyComplete({ apiKey: 'corta' }), false)
  assert.equal(providerKeyComplete({ apiKey: `gsk con espacios ${'x'.repeat(30)}` }), false)
  assert.equal(providerKeyComplete({}), false)
})

test('the request it shows is the server’s, of this conversation, and one that closed does not open again', () => {
  assert.equal(readProviderKeyRequest({ ...request(), apiKey: KEY })?.id, 'kyr_1')
  assert.equal('apiKey' in readProviderKeyRequest({ ...request(), apiKey: KEY })!, false, 'whatever else an answer carried is not kept')
  for (const bad of [null, {}, request({ token: 'corto' }), request({ status: 'abierta' as any }), request({ expiresAt: 'mañana' }), { ...request(), label: 7 }, { ...request(), provider: undefined }]) assert.equal(readProviderKeyRequest(bad), undefined)
  assert.equal(mergeProviderKeyRequest(undefined, request(), 'cnv_1')?.id, 'kyr_1')
  assert.equal(mergeProviderKeyRequest(undefined, request(), 'cnv_2'), undefined, 'another conversation’s form is not shown here')
  const saved = request({ status: 'saved', updatedAt: at(5000) })
  assert.equal(mergeProviderKeyRequest(saved, request({ updatedAt: at(9000) }), 'cnv_1'), saved, 'a late «pending» does not reopen it')
  assert.equal(mergeProviderKeyRequest(request({ updatedAt: at(9000) }), request({ status: 'cancelled', updatedAt: at(2000) }), 'cnv_1')?.status, 'pending', 'an older word about it is not news')
  assert.equal(mergeProviderKeyRequest(saved, request({ id: 'kyr_2', provider: 'openai', label: 'OpenAI', updatedAt: at(100) }), 'cnv_1')?.label, 'OpenAI', 'a new form Faro opened takes its place')
  assert.equal(providerKeyPending(request(), 'cnv_1', NOW), true)
  assert.equal(providerKeyPending(request(), 'cnv_2', NOW), false)
  assert.equal(providerKeyPending(request({ status: 'saved' }), 'cnv_1', NOW), false)
  assert.equal(providerKeyPending(request(), 'cnv_1', Date.parse(at(3600_001))), false, 'past its time on this clock')
  assert.equal(providerKeyPending(undefined, 'cnv_1', NOW), false)
})

test('how a save ended is one fixed word, read strictly from the answer or its status', () => {
  const r = request()
  assert.equal(providerKeyOutcome({ saved: true, request: { ...r, status: 'saved' } }, r), 'saved')
  for (const problem of ['rejected', 'failed'] as const) assert.equal(providerKeyOutcome({ saved: false, problem }, r), problem)
  // «Saved» only for the very form she filled in; anything else the server said is «no pude».
  assert.equal(providerKeyOutcome({ saved: true, request: { ...r, status: 'pending' } }, r), 'failed')
  assert.equal(providerKeyOutcome({ saved: true, request: { ...r, id: 'kyr_otro', status: 'saved' } }, r), 'failed')
  assert.equal(providerKeyOutcome({ saved: false, problem: `Invalid API Key ${KEY}` }, r), 'failed', 'a problem outside the vocabulary is never shown')
  assert.equal(providerKeyOutcome(null, r), 'failed')
  assert.equal(readProviderKeyAnswer({ saved: false, problem: 'rejected', detail: KEY }, r)?.saved, false)
  assert.equal(providerKeyFailure(422), 'missing')
  assert.equal(providerKeyFailure(409), 'gone')
  assert.equal(providerKeyFailure(404), 'gone')
  assert.equal(providerKeyFailure(502), 'failed')
  assert.equal(providerKeyFailure(undefined), 'failed')
  assert.equal(providerKeyFailure(403, 'FaceIdError'), 'unproven', 'Face ID cancelled: nothing was sent')
  // Every outcome but «saved» has its sentence, in both languages.
  for (const key of Object.values(PROVIDER_KEY_SENTENCE)) {
    const name = key.replace('chat.', '') as keyof typeof es
    assert.ok(typeof es[name] === 'string' && typeof en[name] === 'string', key)
  }
  assert.equal(es.llaveNoVale, '{name} no aceptó esa llave. Cópiala entera otra vez y pégala aquí.')
  assert.equal(en.llaveGuardada, '{name} is now connected.')
})

test('the form on screen: one private route, signed from the iPhone or the iPad, its field emptied, and «conectado» that leaves by itself', () => {
  const all = src('chat/Private.tsx')
  const form = all.slice(all.indexOf('export function ProviderKey'), all.indexOf('export function ProtonKey'))
  assert.ok(form.length > 500)
  // Her key goes by the signed call (Face ID on the phone, plain on the Mac), to the form's own route, with the
  // sentence a key in Ajustes shows.
  assert.match(form, /api\(\)\.signed\('POST', `\/api\/provider-key\/\$\{encodeURIComponent\(request\.id\)\}\/save`, \{ token: request\.token, \.\.\.providerKeyField\(values\) \}, t\('ajustes\.motivoLlave'\)\)/)
  // It never passes through React state, a draft or the conversation's store.
  assert.match(form, /<Field name="apiKey" label=\{t\('chat\.llaveCampo', \{ name: request\.label \}\)\} secret \/>/)
  assert.doesNotMatch(form, /useState<string>|localStorage|setDraft|sendMessage/)
  assert.match(form, /el\.type === 'password'\) el\.value = ''/, 'gone from its field when the request ends, however it ended')
  // What she reads is chosen by the outcome's word.
  assert.match(form, /t\(PROVIDER_KEY_SENTENCE\[outcome\], \{ name: request\.label \}\)/)
  assert.doesNotMatch(form, /\.message\b|\.error\b/, 'never the server’s own text')
  // «Groq ya está conectado» is said for a moment, as «Guardada en tu Cofre» is, and goes with her next message.
  assert.match(form, /window\.setTimeout\(\(\) => setConnected\(''\), SAVED_SHOWN_MS\)/)
  assert.match(form, /useEffect\(\(\) => setConnected\(''\), \[asked, conversationId\]\)/)
  // It is one of the conversation's rows, next to the other private forms.
  assert.match(src('chat/Thread.tsx'), /<ProviderKey key=\{`provider-key:\$\{conversationId\}`\} conversationId=\{conversationId\} \/>/)
  assert.equal(es.llavePorque, 'Va directa de este campo a tu Mac, que la comprueba con {name} y la guarda en su llavero: yo nunca la veo.')
  assert.equal(en.llaveQue, 'Paste your {name} key here.')
})

test('the step reads as a connection, with nothing of its arguments in the line', () => {
  const step = (args: Record<string, unknown>, pending = false): Step => ({ id: 'call', name: 'provider_connect', args, pending, result: pending ? undefined : ({ id: 'r', role: 'tool', toolCallId: 'call', content: 'Hecho.' } as unknown as Message) })
  for (const s of [step({ proveedor: 'groq' }, true), step({ proveedor: 'groq', llave: 'gsk_…z37Q' })]) {
    const said = describeStep(s, new Map())
    assert.equal(said.icon, 'plug')
    assert.ok(!JSON.stringify(said).includes('z37Q'))
  }
})

// ── A key Faro fetched itself: her button, and nothing else (the security review of 2026-11-11) ──

test('the card of a key Faro fetched is the server’s, read strictly: four characters, a site, whether it replaces one', () => {
  const offer = { fin: 'z37Q', from: 'console.groq.com', replaces: false }
  assert.deepEqual(readProviderKeyRequest({ ...request(), offer, apiKey: KEY })?.offer, offer)
  assert.deepEqual(readProviderKeyRequest({ ...request(), offer: { fin: 'z37Q', replaces: true, key: KEY } })?.offer, { fin: 'z37Q', replaces: true }, 'whatever else it carried is not kept')
  // One that does not read as an offer is no request at all: never a form to paste into by mistake, never a key on screen.
  for (const bad of [{ fin: KEY, replaces: false }, { fin: 'z37Q' }, { fin: 'z37Q', replaces: 'sí' }, { fin: 'z37Q', replaces: false, from: 'console.groq.com/keys?x=<b>' }, { fin: 'z3 Q', replaces: false }, 'sí']) assert.equal(readProviderKeyRequest({ ...request(), offer: bad }), undefined, JSON.stringify(bad))
  assert.equal(mergeProviderKeyRequest(undefined, { ...request(), offer }, 'cnv_1')?.offer?.from, 'console.groq.com')
  // What it says under its question: where it was read (or that Faro could not tell), and what her yes changes.
  assert.deepEqual(providerKey.providerOfferLines(offer), [{ key: 'chat.llaveOfertaDe', site: 'console.groq.com' }, { key: 'chat.llaveOfertaNueva' }])
  assert.deepEqual(providerKey.providerOfferLines({ fin: 'z37Q', replaces: true }), [{ key: 'chat.llaveOfertaSinOrigen' }, { key: 'chat.llaveOfertaSustituye' }])
  assert.equal(es.llaveOfertaSustituye, 'Sustituye a la que ya tienes: todo lo que hoy va por {name} pasará a la cuenta de esta llave.')
  assert.equal(es.llaveOfertaConectar, 'Conectar {name}')
  assert.equal(en.llaveOfertaNo, 'No')
  for (const key of Object.values(providerKey.PROVIDER_OFFER_SENTENCE)) {
    const name = key.replace('chat.', '') as keyof typeof es
    assert.ok(typeof es[name] === 'string' && typeof en[name] === 'string', key)
  }
  // Nothing tells her to paste again a key she never had.
  for (const said of [es.llaveOfertaNoVale, es.llaveOfertaSinFaceId]) assert.doesNotMatch(said, /[Pp]ega|[Cc]ópiala/)
  assert.deepEqual([providerKey.PROVIDER_OFFER_SENTENCE.rejected, providerKey.PROVIDER_OFFER_SENTENCE.unproven], ['chat.llaveOfertaNoVale', 'chat.llaveOfertaSinFaceId'])
})

test('the card on screen: no field, two buttons; «Conectar» sends the token alone by the signed route, and nothing of the chat presses it', () => {
  const all = src('chat/Private.tsx')
  const form = all.slice(all.indexOf('export function ProviderKey'), all.indexOf('export function ProtonKey'))
  const card = form.slice(form.indexOf('if (offer) {'), form.indexOf('return (\n    <article className="ask private-card" aria-label={t(\'chat.llaveTitulo\', { name: request.label })}>\n      <p className="ask-who">'))
  assert.ok(card.length > 500)
  // Her button: the same private route as the form, signed from the iPhone or the iPad, with the request's token and no key.
  assert.match(card, /api\(\)\.signed\('POST', `\/api\/provider-key\/\$\{encodeURIComponent\(request\.id\)\}\/save`, \{ token: request\.token \}, t\('ajustes\.motivoLlave'\)\)/)
  assert.doesNotMatch(card, /apiKey|<Field|<input|<form/)
  assert.match(card, /onClick=\{accept\}>\s*\{busy \? t\('chat\.protonClaveComprobando'\) : t\('chat\.llaveOfertaConectar', \{ name: request\.label \}\)\}/)
  assert.match(card, /onClick=\{cancel\}>\s*\{t\('chat\.llaveOfertaNo'\)\}/)
  // What it says is fixed words chosen by the server's fields; the site is shown as plain text.
  assert.match(card, /t\('chat\.llaveOfertaQue', \{ name: request\.label, fin: visible\(offer\.fin\) \}\)/)
  assert.match(card, /providerOfferLines\(offer\)\s*\.map\(\(line\) => t\(line\.key, \{ name: request\.label, site: visible\(line\.site \?\? ''\) \}\)\)/)
  assert.match(card, /t\(PROVIDER_OFFER_SENTENCE\[outcome\], \{ name: request\.label \}\)/)
  assert.doesNotMatch(card, /\.message\b|\.error\b|dangerouslySetInnerHTML/)
  // No message, draft or answer of the conversation reaches that route: the only caller is this card and the form.
  for (const file of ['chat/Composer.tsx', 'chat/Thread.tsx', 'views/Faro.tsx', 'api/store.ts', 'api/asks.ts']) assert.doesNotMatch(src(file), /provider-key\/.*\/save/, file)
})

test('a provider’s key she writes in the field is told before it is sent: no draft, no bubble, no Face ID, and never the Cofre’s form', () => {
  const XAI = 'xai-FAKEfakeFAKEfake0123456789abcdefXY99'
  for (const key of [KEY, XAI, 'sk-ant-FAKEfakeFAKEfake0123456789abcdQ7w2']) {
    assert.equal(sharedKey.providerKeyIn(`conéctate con ${key}, anda`)?.key, key)
    assert.equal(isVaultSecretText(`conéctate con ${key}, anda`), true, 'so it is never kept as a draft nor shown as a bubble')
  }
  assert.deepEqual([sharedKey.providerKeyIn(KEY)?.provider, sharedKey.providerKeyIn(XAI)?.provider], ['groq', 'xai'])
  // Gemini's AI Studio keys (AIza…) open Google's private form like the others. The shapes of no provider (a Stripe
  // key, a JWT, a PEM key) are her message to the model, as before: only what Faro keeps leaves them out.
  const GEMINI = 'AIza' + 'SyD-FAKEfakeFAKEfake0123456789abcde'
  assert.deepEqual(sharedKey.providerKeyIn(`mi key de gemini es ${GEMINI}`), { provider: 'google', key: GEMINI })
  assert.equal(isVaultSecretText(`mi key de gemini es ${GEMINI}`), true)
  for (const text of [`Prueba con ${'sk_live'}_51H${'x'.repeat(22)}`, '¿Qué dice este JWT? eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcd', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk']) assert.equal(isVaultSecretText(text), false, text)
  assert.equal(isVaultSecretText('Usa Bearer authentication para la API'), false)
  assert.equal(sharedKey.maskProviderKeys(`a ${KEY} b ${XAI}`, (k) => `<${k.slice(-4)}>`), 'a <z37Q> b <XY99>')
  for (const none of ['hola', 'gsk_corta', 'un-texto-largo-con-guiones-que-no-es-ninguna-llave']) assert.equal(sharedKey.providerKeyIn(none), undefined, none)
  // It leaves by the private path, before the Cofre's branch, and asks for no proof: the Mac saves nothing from it.
  const view = src('views/Faro.tsx')
  assert.ok(view.indexOf('if (providerKeyIn(payload.text)) {') > 0 && view.indexOf('if (providerKeyIn(payload.text)) {') < view.indexOf('if (isVaultSecretText(payload.text)) {'))
  assert.match(src('api/store.ts'), /!isOneTimeCodeText\(payload\.text\) && \(!providerKeyIn\(payload\.text\) \|\| isVaultSecretText\(textBesideKeys\(payload\.text\)\)\)\)/)
  // A password beside the key is a credential to sign for; the key alone, or with only its naming words, is not.
  assert.equal(sharedKey.textBesideKeys(`llave de groq: ${KEY}`).trim(), '')
  assert.match(sharedKey.textBesideKeys(`la llave de groq es ${KEY}\nsitio: console.groq.com\nusuario: lupe@ejemplo.com\ncontraseña: Fake.0000!`), /contraseña: Fake/)
  assert.match(src('chat/Composer.tsx'), /t\(providerKeyIn\(text\) \? 'chat\.pareceUnaLlave' : 'chat\.pareceUnaClave'\)/)
  assert.match(es.pareceUnaLlave, /No queda en la conversación/)
})


test('C002: long provider-key labels keep the phone proof decision unchanged', () => {
  const key = `gsk_${'K'.repeat(40)}`
  const proofNeeded = (text: string) => !sharedKey.providerKeyIn(text) || isVaultSecretText(sharedKey.textBesideKeys(text))
  for (const text of [`mi api key es          ${key}`, `mi api key de ${'p'.repeat(65)} es ${key}`, `mi api key es ${'"'.repeat(9)}${key}${'"'.repeat(9)}`]) {
    assert.equal(proofNeeded(text), false)
  }
  assert.equal(proofNeeded(`mi api key es ${key}\nusuario: fixture@example.test\ncontraseña: FAKE-private-42`), true)
})
