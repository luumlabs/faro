import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { KEY_SENTENCE, keyComplete, keyFailure, keyFields, keyOutcome, keyPending, mergeKeyRequest } from '../src/components/chat/proton-key.ts'
import { describeStep, type Step } from '../src/components/chat/steps.ts'
import type { Message } from '../src/api/store.ts'
import { readProtonKeyAnswer, readProtonKeyRequest, type ProtonKeyRequest } from '../../shared/proton-key.ts'
import es from '../src/i18n/es/chat.ts'
import en from '../src/i18n/en/chat.ts'

/*
 * The private form where she pastes the password Proton Mail Bridge shows (ui/src/chat/Private.tsx, ProtonKey), asked
 * for while Faro connects her Proton mail by talking. What is pinned: only her address and that password leave the
 * form, to their one route, signed from the iPhone; the password is gone from its field when the request ends; and
 * every sentence she reads is a fixed one chosen by a word of the server's, never text that could repeat her secret.
 */

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const at = (ms: number) => new Date(Date.UTC(2026, 10, 11) + ms).toISOString()
const request = (patch: Partial<ProtonKeyRequest> = {}): ProtonKeyRequest => ({ id: 'pkr_1', conversationId: 'cnv_1', status: 'pending', token: '0f8fad5b-d9cb-469f-a165-70867728950e', createdAt: at(0), updatedAt: at(0), expiresAt: at(3600_000), ...patch })
const NOW = Date.parse(at(1000))

test('the form sends her address and Bridge’s password, and nothing else it was given', () => {
  assert.deepEqual(keyFields({ email: ' ana@proton.me ', password: ' abcd-efgh-ijkl ', token: 'x', domain: 'proton.me' }), { email: 'ana@proton.me', password: 'abcd-efgh-ijkl' })
  assert.equal(keyComplete({ email: 'ana@proton.me', password: 'abcd-efgh-ijkl' }), true)
  assert.equal(keyComplete({ email: 'ana', password: 'abcd-efgh-ijkl' }), false)
  assert.equal(keyComplete({ email: 'ana@proton.me', password: 'corta' }), false)
  assert.equal(keyComplete({ email: 'ana@proton.me' }), false)
})

test('the request it shows is the server’s, of this conversation, and one that closed does not open again', () => {
  assert.equal(readProtonKeyRequest({ ...request(), password: 'no' })?.id, 'pkr_1')
  assert.equal('password' in readProtonKeyRequest({ ...request(), password: 'no' })!, false, 'whatever else an answer carried is not kept')
  for (const bad of [null, {}, request({ token: 'corto' }), request({ status: 'abierta' as any }), request({ expiresAt: 'mañana' }), { ...request(), email: 7 }]) assert.equal(readProtonKeyRequest(bad), undefined)
  assert.equal(mergeKeyRequest(undefined, request(), 'cnv_1')?.id, 'pkr_1')
  assert.equal(mergeKeyRequest(undefined, request(), 'cnv_2'), undefined, 'another conversation’s form is not shown here')
  assert.equal(mergeKeyRequest(undefined, null, 'cnv_1'), undefined)
  const saved = request({ status: 'saved', updatedAt: at(5000) })
  assert.equal(mergeKeyRequest(saved, request({ updatedAt: at(9000) }), 'cnv_1'), saved, 'a late «pending» does not reopen it')
  assert.equal(mergeKeyRequest(request({ updatedAt: at(9000) }), request({ status: 'cancelled', updatedAt: at(2000) }), 'cnv_1')?.status, 'pending', 'an older word about it is not news')
  assert.equal(mergeKeyRequest(saved, request({ id: 'pkr_2', updatedAt: at(100) }), 'cnv_1')?.id, 'pkr_2', 'a new form Faro opened takes its place')
  assert.equal(keyPending(request(), 'cnv_1', NOW), true)
  assert.equal(keyPending(request(), 'cnv_2', NOW), false)
  assert.equal(keyPending(request({ status: 'cancelled' }), 'cnv_1', NOW), false)
  assert.equal(keyPending(request(), 'cnv_1', Date.parse(at(3600_001))), false, 'past its time on this clock')
  assert.equal(keyPending(undefined, 'cnv_1', NOW), false)
})

test('how a save ended is one fixed word, read strictly from the answer or its status', () => {
  const r = request()
  assert.equal(keyOutcome({ saved: true, request: { ...r, status: 'saved' } }, r), 'saved')
  for (const problem of ['closed', 'wrong', 'certificate', 'failed'] as const) assert.equal(keyOutcome({ saved: false, problem }, r), problem)
  // «Saved» only for the very form she filled in; anything else the server said is «no pude».
  assert.equal(keyOutcome({ saved: true, request: { ...r, status: 'pending' } }, r), 'failed')
  assert.equal(keyOutcome({ saved: true, request: { ...r, id: 'pkr_otro', status: 'saved' } }, r), 'failed')
  assert.equal(keyOutcome({ saved: true }, r), 'failed')
  assert.equal(keyOutcome({ saved: false, problem: 'tu contraseña abcd-efgh no vale' }, r), 'failed', 'a problem outside the vocabulary is never shown')
  assert.equal(keyOutcome(null, r), 'failed')
  assert.equal(readProtonKeyAnswer({ saved: false, problem: 'wrong', detail: 'abcd-efgh' }, r)?.saved, false)
  assert.equal(keyFailure(422), 'missing')
  assert.equal(keyFailure(409), 'gone')
  assert.equal(keyFailure(404), 'gone')
  assert.equal(keyFailure(500), 'failed')
  assert.equal(keyFailure(undefined), 'failed')
  assert.equal(keyFailure(403, 'FaceIdError'), 'unproven', 'Face ID cancelled: nothing was sent')
  // Every outcome but «saved» has its sentence, in both languages.
  for (const key of Object.values(KEY_SENTENCE)) {
    const name = key.replace('chat.', '') as keyof typeof es
    assert.ok(typeof es[name] === 'string' && typeof en[name] === 'string', key)
  }
  assert.equal(es.protonClaveNoVale, 'Bridge no aceptó esa contraseña. Cópiala otra vez de Bridge y pégala aquí.')
  assert.equal(en.protonClaveCerrado, 'Proton Mail Bridge isn’t open on your Mac. Open it and try again.')
})

test('the form on screen: one private route, signed from the iPhone, its field emptied, and no sentence built from an answer', () => {
  const all = src('chat/Private.tsx')
  const form = all.slice(all.indexOf('export function ProtonKey'))
  assert.ok(form.length > 500)
  // Her words go by the signed call (Face ID on the iPhone, plain on the Mac), to the form's own route.
  assert.match(form, /api\(\)\.signed\('POST', `\/api\/connectors\/proton\/key-request\/\$\{encodeURIComponent\(request\.id\)\}\/save`, \{ token: request\.token, \.\.\.keyFields\(values\) \}, t\('ajustes\.motivoGuardarContrasena'\)\)/)
  // The password never passes through React state, a draft or the conversation's store.
  assert.match(form, /<Field name="password" label=\{t\('chat\.protonClaveContrasena'\)\} secret \/>/)
  assert.doesNotMatch(form, /useState<string>|localStorage|setDraft|sendMessage/)
  assert.match(form, /el\.type === 'password'\) el\.value = ''/, 'gone from its field when the request ends, however it ended')
  // What she reads is chosen by the outcome's word.
  assert.match(form, /t\(KEY_SENTENCE\[outcome\]\)/)
  assert.doesNotMatch(form, /\.message\b|\.error\b/, 'never the server’s own text')
  // It is one of the conversation's rows, next to the other private forms.
  assert.match(src('chat/Thread.tsx'), /<ProtonKey key=\{`proton-key:\$\{conversationId\}`\} conversationId=\{conversationId\} \/>/)
  assert.equal(es.protonClavePorque, 'No es la de tu cuenta de Proton. Va directa al llavero de tu Mac: yo nunca la veo.')
  assert.equal(en.protonClaveQue, 'Paste the password Proton Mail Bridge shows you here.')
})

test('the conversation says each step of connecting Proton as what it is, and never that a step it did not do was done', () => {
  const step = (paso: string | undefined, pending = false, outcome?: string): Step => ({ id: 'call', name: 'proton_connect', args: paso ? { paso } : {}, pending, result: pending ? undefined : ({ id: 'r', role: 'tool', toolCallId: 'call', content: 'Hecho.', outcome } as unknown as Message) })
  const said = (paso?: string) => [describeStep(step(paso, true), new Map()).title, describeStep(step(paso), new Map()).title]
  assert.deepEqual(said(), ['Mirando cómo está Proton', 'Miré cómo está Proton'])
  assert.deepEqual(said('descargar'), ['Descargando y verificando Proton Mail Bridge', 'Preparé Proton Mail Bridge'])
  assert.deepEqual(said('instalar'), ['Instalando Proton Mail Bridge', 'Instalé Proton Mail Bridge'])
  assert.deepEqual(said('abrir'), ['Abriendo Proton Mail Bridge', 'Abrí Proton Mail Bridge'])
  assert.deepEqual(said('clave'), ['Preparando el formulario privado', 'Preparé el formulario privado'])
  assert.deepEqual(said('comprobar'), ['Comprobando tu correo de Proton', 'Comprobé tu correo de Proton'])
  assert.deepEqual(said('desconectar'), ['Desconectando Proton', 'Desconecté Proton'])
  // Refused for lack of her yes, or called out of turn: the server marks it, and the line does not say «Instalé».
  assert.doesNotMatch(describeStep(step('instalar', false, 'blocked'), new Map()).title, /Instal/)
  for (const k of ['protonMiro', 'protonPreparo', 'protonInstalo', 'protonAbrio', 'protonPidioClave', 'protonComprobo', 'protonDesconecto'] as const) assert.ok(en[k] && es[k], k)
})

