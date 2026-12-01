import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canonicalJson, plainRequest, PROOF_NONCE_HEADER, PROOF_SIGNATURE_HEADER, proofAction, proofMessage, proofOf, proofPlan, proofRequest, sha256Hex } from '../../shared/proof.ts'
import { bankAccessRaised, capRaised } from '../../shared/widening.ts'
import { accessChanges } from '../src/finanzas/access-model.ts'

/*
 * «Narrowing is free from anywhere; widening is hers to prove» (the security judge of 10 Nov 2026), from the apps'
 * side: what the iPhone signs with Face ID is, byte for byte, what the server verifies; a change is signed only on
 * the iPhone and only when it widens; and the screens that can widen something go through the one function that
 * signs (ajustes/acts.ts `signed` → api/client.ts). The Face ID sheet itself is the phone's: not here.
 */

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

test('the message the iPhone signs is the one the server verifies, byte for byte', async () => {
  // The same strings server/test/prueba-desde-el-iphone.test.ts pins.
  assert.equal(canonicalJson({ b: 1, a: [{ z: 'é', y: undefined, x: null }], c: { 10: 1, 9: 2 } }), '{"a":[{"x":null,"z":"é"}],"b":1,"c":{"10":1,"9":2}}')
  assert.equal(
    proofMessage('patch', '/api/agents/agt_1?x=1', 'n-1', { provider: 'openai', model: 'gpt', proof: { nonce: 'n-1', signature: 'zzz' } }),
    `faro:PATCH /api/agents/agt_1:v1\nn-1\n${sha('{"model":"gpt","provider":"openai"}')}`,
  )
  assert.equal(proofMessage('GET', '/api/export', 'n-2', undefined), 'faro:GET /api/export:v1\nn-2\n44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a')
  // The path is signed as the server reads it: the conversation it names, encoded as it travels, without the query.
  assert.equal(proofAction('post', `/api/computer/${encodeURIComponent('cnv_1/x y')}/take?_ft=secreto`), 'POST /api/computer/cnv_1%2Fx%20y/take')
  // The phone hashes with its own SHA-256 (the web view offers none without a secure context): it is SHA-256.
  for (const text of ['', 'a', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'ñ€😀'.repeat(41), JSON.stringify({ number: '4242 4242 4242 4242', cvc: '123' }), 'k'.repeat(100_000)]) {
    assert.equal(sha256Hex(text), sha(text), `${text.length} characters`)
  }

  // And the server's own check accepts what the client would send, and nothing else (server/src/api/proof.ts).
  const { requireProof } = await import('../../server/src/api/proof.ts')
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const who = { kind: 'device' as const, deviceId: 'dev_1', name: 'iPhone', publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }
  /** A nonce store like the server's table: fresh once. */
  const store = (...nonces: string[]) => {
    const live = new Set(nonces)
    return { get: (_sql: string, nonce: string) => (live.has(nonce) ? { nonce } : undefined), run: (_sql: string, nonce: string) => void live.delete(nonce), live } as any
  }
  const faceId = (message: string) => sign('sha256', Buffer.from(message), keys.privateKey).toString('base64')
  const cases: [string, string, unknown][] = [
    ['POST', '/api/vault/logins', { domain: 'correo.example', username: 'lupe', password: 'una-clave-larga' }],
    ['PUT', '/api/budget', { monthlyUsd: 30 }],
    ['PATCH', '/api/settings', { proactivity: 'auto' }],
    ['POST', '/api/computer/cnv_1/take', {}],
    ['DELETE', '/api/preferences/std_1', undefined],
    ['GET', '/api/export', undefined],
  ]
  for (const [method, path, body] of cases) {
    const sent = proofRequest(method, body, { nonce: 'n-1', signature: faceId(proofMessage(method, path, 'n-1', body)) })
    // What the server receives: the JSON body as it parses it (or none), and the headers.
    const received = { method, path, body: sent.body === undefined ? {} : JSON.parse(JSON.stringify(sent.body)), headers: sent.headers }
    const db = store('n-1')
    assert.doesNotThrow(() => requireProof(db, who, received), `${method} ${path}`)
    assert.equal(db.live.size, 0, 'the nonce is spent')
    assert.throws(() => requireProof(db, who, received), /Face ID/, 'and does not work twice')
    // Another route, another body: refused.
    assert.throws(() => requireProof(store('n-1'), who, { ...received, path: `${path}x` }), /Face ID/)
    assert.throws(() => requireProof(store('n-1'), who, { ...received, body: { ...received.body, extra: 1 } }), /Face ID/)
    // The Mac app is not asked.
    assert.doesNotThrow(() => requireProof(store(), { kind: 'desktop', strong: false }, { method, path, body }))
  }
  // Where the proof travels: in the body when there is one, in two headers when there is none; never in the URL.
  assert.deepEqual(proofRequest('PUT', { monthlyUsd: 30 }, { nonce: 'n', signature: 's' }), { body: { monthlyUsd: 30, proof: { nonce: 'n', signature: 's' } }, headers: {} })
  assert.deepEqual(proofRequest('DELETE', undefined, { nonce: 'n', signature: 's' }), { headers: { [PROOF_NONCE_HEADER]: 'n', [PROOF_SIGNATURE_HEADER]: 's' } })
  assert.deepEqual(proofOf({ proof: { nonce: 'n', signature: 's' } }), { nonce: 'n', signature: 's' })
})

test('signed(): only the iPhone signs, and only what widens; the plain request is the one that was always sent', () => {
  assert.equal(proofPlan('mobile', true), 'sign')
  assert.equal(proofPlan('mobile', false), 'plain')
  // The Mac has its admin token (and Touch ID where it always had it); a development tab has neither: the server decides.
  assert.equal(proofPlan('desktop', true), 'plain')
  assert.equal(proofPlan('web', true), 'plain')
  // Plain: the body as it was, a POST without one still sends `{}`, a GET or a DELETE sends none.
  assert.deepEqual(plainRequest('PUT', { monthlyUsd: 10 }), { body: { monthlyUsd: 10 }, headers: {} })
  assert.deepEqual(plainRequest('POST', undefined), { body: {}, headers: {} })
  assert.deepEqual(plainRequest('GET', undefined), { headers: {} })
  assert.deepEqual(plainRequest('DELETE', undefined), { headers: {} })
  assert.equal(JSON.stringify(plainRequest('POST', { paused: true }).body), JSON.stringify({ paused: true }))

  // What each screen asks before it signs (the same functions the server asks: shared/widening.ts).
  // Gasto: lowering the cap is free; raising or removing it is signed.
  assert.deepEqual([capRaised(20, 10), capRaised(null, 10), capRaised(20, 20), capRaised(20, 30), capRaised(20, null)], [false, false, false, true, true])
  // «Puedo ver»: less is free, more is signed; and the changes for one choice travel together.
  assert.deepEqual([bankAccessRaised('transactions', 'balances'), bankAccessRaised('balances', 'none'), bankAccessRaised(undefined, 'balances'), bankAccessRaised('balances', 'transactions')], [false, false, true, true])
  const grants = { agt_fin: 'balances', agt_otro: 'transactions' }
  const changes = accessChanges(grants, ['agt_fin', 'agt_main'], 'balances')
  assert.deepEqual(changes, [{ agentId: 'agt_otro', access: 'balances' }, { agentId: 'agt_main', access: 'balances' }])
  assert.equal(changes.some((c) => bankAccessRaised((grants as Record<string, unknown>)[c.agentId], c.access)), true, 'the main agent sees more: one signature for the lot')
  assert.equal(accessChanges(grants, ['agt_fin', 'agt_main'], 'none').some((c) => bankAccessRaised((grants as Record<string, unknown>)[c.agentId], c.access)), false, '«nada» is never signed')
})

test('the screens that can widen something go through the one function that signs', () => {
  const client = read('../src/api/client.ts')
  const acts = read('../src/ajustes/acts.ts')
  // One implementation: plain unless the iPhone and widening; then a fresh nonce, Face ID over the shared message,
  // and the proof sent with the request. A cancelled Face ID is her sentence, not a raw error.
  // (A property like get/post, so a view that was handed the client's functions still signs.)
  assert.match(client, /signed = async <T = any>\(method: string, path: string, body: unknown, reason\?: string, widens = true\): Promise<T> => \{/)
  assert.match(client, /if \(proofPlan\(platform, widens\) === 'plain'\) return plainRequest\(method, body\)/)
  assert.match(client, /this\.post<\{ nonce: string \}>\('\/api\/rules\/nonce'\)/)
  // (The sentence Face ID shows is the phone's own, from the message: mobile/plugins/faro-secure SigningReason.swift.)
  assert.match(client, /FaroSecure\.sign\(\{ message: proofMessage\(method, path, nonce, body\), reason: reason \|\| proofReason\(path\), lang \}\)/)
  assert.match(client, /catch \(e\) \{\n\s*throw biometricError\(e\)/)
  assert.match(client, /return proofRequest\(method, body, \{ nonce, signature \}\)/)
  // `signed` and `signedBlob` (a file answer, never parsed) are the same proof sent two ways.
  assert.match(client, /const sent = await this\.proof\(method, path, body, reason, widens\)\n\s*return this\.request<T>\(method, path, sent\.body, sent\.headers\)/)
  assert.match(client, /const sent = await this\.proof\(method, path, body, reason, widens\)\n\s*return this\.request<Blob>\(method, path, sent\.body, sent\.headers, 'blob'\)/)
  // Nothing of a request is written anywhere on the way.
  assert.doesNotMatch(client, /console\.|localStorage|sessionStorage/)
  assert.match(acts, /export function signed<T = unknown>\(method: 'GET' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE', path: string, body: unknown, reason: string, widens = true\): Promise<T> \{\n\s*return api\(\)\.signed<T>\(method, path, body, reason, widens\)/)

  // Each caller, with what makes it a widening.
  const callers: [string, RegExp][] = [
    ['../src/ajustes/acts.ts', /signedBlob\('GET', '\/api\/export', undefined, t\('ajustes\.motivoExportar'\)\)/],
    ['../src/ajustes/acts.ts', /signed<Provider>\('POST', `\/api\/providers\/\$\{id\}\/connect`, \{ apiKey \}, t\('ajustes\.motivoLlave'\)\)/],
    ['../src/api/asks.ts', /api\(\)\.signed\('POST', ENDPOINTS\.answer\(id\), \{ \.\.\.c, vaultEditToken: renderedToken \}, tx\('ajustes\.motivoCofre'\)\)/],
    ['../src/ajustes/Cofre.tsx', /signed\('POST', '\/api\/vault\/cards', \{[^}]*\}, t\('ajustes\.motivoGuardarTarjeta'\)\)/],
    ['../src/ajustes/Cofre.tsx', /signed\('POST', '\/api\/vault\/logins', \{[^}]*\}, t\('ajustes\.motivoGuardarContrasena'\)\)/],
    ['../src/ajustes/Modelo.tsx', /signed\('PUT', '\/api\/budget', \{ monthlyUsd: cap\.usd \}, t\('ajustes\.motivoTope'\), capRaised\(b\.monthlyUsd, cap\.usd\)\)/],
    ['../src/ajustes/Modelo.tsx', /signed\('PUT', '\/api\/budget', c\.clear, t\('ajustes\.motivoTope'\)\)/],
    ['../src/finanzas/access.ts', /signed<\{ id: string \}>\('POST', '\/api\/banking\/agent', \{\}, t\('ajustes\.motivoVerDinero'\)\)/],
    ['../src/finanzas/access.ts', /signed<BankingView>\('PUT', '\/api\/banking\/access', changes\.length === 1 \? changes\[0\] : \{ changes \}, t\('ajustes\.motivoVerDinero'\), raised\)/],
    ['../src/finanzas/Connect.tsx', /signed<BankingView>\('POST', '\/api\/banking\/connect', \{ provider: provider\.id, credentials \}, t\('ajustes\.motivoConectarBanco'\)\)/],
  ]
  for (const [file, call] of callers) assert.match(read(file), call, `${file}: ${call.source.slice(0, 60)}`)
  // None of those routes is still called plainly from the new interface.
  const plain = /api\(\)\.(post|put|patch|del|get)(<[^>]*>)?\((['`])\/api\/(export|budget|vault\/(cards|logins)|banking\/(agent|access|connect))/
  for (const file of ['../src/ajustes/acts.ts', '../src/ajustes/Cofre.tsx', '../src/ajustes/Modelo.tsx', '../src/ajustes/Mac.tsx', '../src/views/Ajustes.tsx', '../src/finanzas/access.ts', '../src/finanzas/Connect.tsx', '../src/ui/Notices.tsx', '../src/views/Quick.tsx']) {
    assert.doesNotMatch(read(file), plain, file)
  }
  // Her rule: Face ID is for money and for the Cofre, never for working with Faro. Using the Mac from the phone,
  // pausing and resuming, another model, more initiative and taking back one of her own instructions are plain requests.
  const live = read('../src/components/chat/live.ts')
  assert.match(live, /const takeMac = \(client: Pick<NativeClient, 'post'>, path: string\) => client\.post<ComputerStatus>\(`\$\{path\}\/take`\)/)
  assert.doesNotMatch(live, /signed/)
  const actsNow = read('../src/ajustes/acts.ts')
  assert.match(actsNow, /api\(\)\.post<\{ paused: boolean \}>\('\/api\/pause', \{ paused \}\)/)
  assert.match(actsNow, /api\(\)\.patch<Record<string, unknown>>\('\/api\/settings', patch\)/)
  assert.match(actsNow, /api\(\)\.patch<Agent>\(`\/api\/agents\/\$\{main\.id\}`, \{ provider, model \}\)/)
  assert.match(read('../src/views/Ajustes.tsx'), /api\(\)\.del\(`\/api\/preferences\/\$\{p\.id\}`\)/)
  // The secret fields stay out of React state.
  assert.doesNotMatch(read('../src/ajustes/Cofre.tsx'), /useState<[^>]*>\([^)]*\)[^\n]*(password|cvc|number)/i)
  assert.match(read('../src/finanzas/Connect.tsx'), /const typed = new FormData\(form\.current\)/)

  // Every sentence Face ID shows exists in both languages, at the end of the catalog.
  const es = read('../src/i18n/es/ajustes.ts')
  const en = read('../src/i18n/en/ajustes.ts')
  for (const key of ['motivoPrueba', 'motivoLlave', 'motivoCofre', 'motivoTope', 'motivoGuardarContrasena', 'motivoGuardarTarjeta', 'motivoVerDinero', 'motivoConectarBanco', 'motivoExportar']) {
    assert.match(es, new RegExp(`\\n  ${key}: '`), `es: ${key}`)
    assert.match(en, new RegExp(`\\n  ${key}: '`), `en: ${key}`)
  }
  assert.match(es, /motivoExportar: [^\n]*\n\}\n$/)
})
