import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isVaultSecretText } from '../../shared/vault-chat.ts'
import { privateAsWritten } from '../../shared/as-written.ts'
process.env.FARO_SECRETS = 'file'

/*
 * «Enviar tal cual» on the Mac's side (api/http.ts, services/attention.ts): words of hers that the reading took for a
 * password, sent again with `plain: true` from her own app, are her message: given to the agent and kept as hers, once
 * per key. What is private by its shape alone (a provider's key, an access key's token, a one-time code) keeps its own
 * way whatever `plain` says, and a card that asks for a password takes no typed text either way.
 *
 * Invented people, sites and keys only. The keys are put together when the tests run, so this file holds none.
 */

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { createAsk, repairCredentialAsks } = await import('../src/services/attention.ts')

const GROQ = ['gsk', 'FAKEfakeFAKEfake0123456789abcdefTalCual'].join('_')
const GITHUB = ['ghp', 'FakeToken0123456789abTalCual'].join('_')
const PROXY = 'k'.repeat(43)
const viaTsnet = () => ({ 'x-faro-proxy-key': PROXY, 'x-faro-tailnet-user': 'marta@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })

/** Ordinary sentences about a password (lead's D1): whatever the reading says of them, sent as written they are hers. */
const ORDINARY = [
  'No me acuerdo de la contraseña de Netflix en el iPhone15',
  'mi contraseña de Gmail no funciona desde el iPhone15',
  'Hazme un risk-assessment de las contraseñas del equipo',
  'my wifi password keeps failing on the Pixel8a, any idea why?',
]

type Answer = { status: number; json: any }

async function mac(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tal-cual-'))
  const app = new App({ dataDir: dir, realMac: false })
  // Paused: her message is kept and answered with a note, and no model is called.
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(agent.id)
  const given: { text: string; source: string; requestId?: string }[] = []
  const send = app.runtime.send.bind(app.runtime)
  t.mock.method(app.runtime, 'send', (id: string, input: any) => {
    given.push(input)
    return send(id, input)
  })
  const admin = 'o'.repeat(32)
  const handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: PROXY }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const { port } = server.address() as AddressInfo
  const call = async (path: string, body: unknown, token = admin, headers: Record<string, string> = {}): Promise<Answer> => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    return { status: r.status, json: await r.json().catch(() => null) }
  }
  /** Her message, from the Mac app (or with a phone's token and its tailnet headers). */
  const say = (body: object, phone?: string) => call(`/api/conversations/${conversation.id}/messages`, body, phone ?? admin, phone ? viaTsnet() : {})
  const answer = (askId: string, body: object) => call(`/api/asks/${askId}/answer`, body)
  /** A paired iPhone: its token alone, as every message of hers carries it. */
  const phone = async () => {
    const start = await call('/api/pair/start', { mode: 'tailscale' })
    const done = await fetch(`http://127.0.0.1:${port}/api/pair/complete`, { method: 'POST', headers: { 'content-type': 'application/json', ...viaTsnet() }, body: JSON.stringify({ secret: start.json.secret, name: 'iPhone de Marta', platform: 'ios' }) })
    assert.equal(done.status, 200)
    return ((await done.json()) as { token: string }).token
  }
  const stored = () => JSON.stringify(['messages', 'run_queue', 'vault_items'].map((table) => app.db.all(`SELECT * FROM ${table}`)))
  const hers = () => app.db.all<{ content: string; source: string; meta: string | null }>("SELECT content, source, meta FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0", conversation.id)
  const card = (question: string, options = [{ label: 'Sí, cámbiala', then: 'Cambia la contraseña.' }, { label: 'No, déjala', then: 'No hagas nada.' }]) =>
    createAsk(app, { agentId: agent.id, conversationId: conversation.id, originConversationId: conversation.id, question, options, origin: 'chat', tainted: false, foreground: true }).ask
  return { app, conversation, given, say, answer, phone, stored, hers, card }
}

test('her words sent as written are her message: given to the agent and kept as hers', async (t) => {
  const f = await mac(t)
  // Held by the reading in every version: a value beside its label.
  const held = 'mi contraseña de Cuadernia es Gato2024'
  assert.equal(isVaultSecretText(held), true)
  // Without her choice it is a Cofre delivery: nothing reaches the agent, nothing of it is kept.
  const cofre = await f.say({ text: held, requestId: 'req_cofre_00001' })
  assert.equal(cofre.status, 422)
  assert.equal(f.given.length, 0)
  assert.ok(!f.stored().includes('Gato2024'))
  // Sent as she wrote it, it is hers, as any message is.
  const sent = await f.say({ text: held, requestId: 'req_plain_00001', plain: true })
  assert.equal(sent.status, 200, JSON.stringify(sent.json))
  assert.deepEqual(f.given.map((g) => [g.text, g.source, g.requestId]), [[held, 'mac', 'req_plain_00001']])
  assert.deepEqual(f.hers().map((m) => [m.content, m.source, JSON.parse(m.meta ?? '{}').requestId]), [[held, 'mac', 'req_plain_00001']])
  assert.equal(f.app.db.all('SELECT id FROM vault_items').length, 0, 'and nothing went to the Cofre')
  // The ordinary sentences the reading may hold go the same way.
  for (const [n, text] of ORDINARY.entries()) {
    const r = await f.say({ text, requestId: `req_plain_ordinary_${n}`, plain: true })
    assert.equal(r.status, 200, text)
    assert.equal(f.given.at(-1)?.text, text)
  }
  assert.equal(f.given.length, 1 + ORDINARY.length)
})

test('sent as written twice under one key, it is one message', async (t) => {
  const f = await mac(t)
  const text = 'contraseña: perro'
  const first = await f.say({ text, requestId: 'req_twice_00001', plain: true })
  const again = await f.say({ text, requestId: 'req_twice_00001', plain: true })
  assert.equal(first.status, 200)
  assert.equal(again.status, 200)
  assert.equal(again.json.duplicate, true)
  assert.equal(f.given.length, 1)
  assert.equal(f.hers().filter((m) => m.content === text).length, 1)
})

test('`plain` is the boolean true and nothing else: any other value leaves her words to the reading', async (t) => {
  const f = await mac(t)
  const text = 'contraseña: perro'
  assert.equal(isVaultSecretText(text), true)
  for (const [n, plain] of (['true', 1, {}, [true], null] as unknown[]).entries()) {
    const r = await f.say({ text, requestId: `req_not_plain_${n}`, plain })
    assert.equal(r.status, 422, JSON.stringify(plain))
  }
  assert.equal(f.given.length, 0)
  assert.ok(!f.stored().includes('perro'))
})

test('a provider\'s key keeps its own way when sent as written: masked, never to the agent', async (t) => {
  const f = await mac(t)
  const text = `conéctate a Groq con ${GROQ}`
  assert.equal(privateAsWritten(text), true)
  const r = await f.say({ text, requestId: 'req_key_000001', plain: true })
  assert.equal(r.status, 200)
  assert.equal(f.given.length, 0, 'not given to the agent')
  assert.ok(!f.stored().includes(GROQ), 'the key is nowhere')
  assert.ok(f.hers().some((m) => m.content.startsWith('conéctate a Groq con gsk_…')), 'her words are kept with the key masked, as before')
})

test('an access key\'s token or a one-time code is not the agent\'s when sent as written', async (t) => {
  const f = await mac(t)
  for (const [n, text] of [`mi token de GitHub es ${GITHUB}`, GITHUB, 'código de verificación: 482913'].entries()) {
    assert.equal(privateAsWritten(text), true, text)
    const r = await f.say({ text, requestId: `req_shape_${n}_0001`, plain: true })
    assert.equal(r.status, 422, text)
  }
  assert.equal(f.given.length, 0)
  assert.ok(!f.stored().includes(GITHUB) && !f.stored().includes('482913'))
  // A «sk-» inside a word is no key: that sentence goes as written.
  assert.equal(privateAsWritten('Hazme un risk-assessment de las contraseñas del equipo'), false)
})

test('from her paired phone, sent as written needs no Face ID; held, it asks for it as before', async (t) => {
  const f = await mac(t)
  const token = await f.phone()
  const text = 'mi contraseña de Cuadernia es Gato2024'
  const held = await f.say({ text, requestId: 'req_phone_held1' }, token)
  assert.equal(held.status, 403, 'a Cofre delivery from the phone carries her proof')
  const sent = await f.say({ text, requestId: 'req_phone_plain', plain: true }, token)
  assert.equal(sent.status, 200, JSON.stringify(sent.json))
  assert.deepEqual(f.given.map((g) => [g.text, g.source]), [[text, 'iphone']])
})

test('her answer to a card, sent as written, answers it; a card that asks for a password takes no typed text either way', async (t) => {
  const f = await mac(t)
  // A card about a password that is a choice: a typed answer that reads as one is held, and goes when sent as written.
  for (const text of ['Sí, la contraseña es Gato.2024', 'la nueva es Gato2024']) {
    const ask = f.card('¿Quieres que cambie la contraseña de Netflix por una nueva?')
    const held = await f.answer(ask.id, { text })
    assert.equal(held.status, 422, text)
    const sent = await f.answer(ask.id, { text, plain: true })
    assert.equal(sent.status, 200, `${text}: ${JSON.stringify(sent.json)}`)
    assert.equal(sent.json.status, 'answered')
    assert.equal(sent.json.answer.text, text)
    // The next card is a new one: this one is answered.
    f.app.db.run("UPDATE asks SET created_at = '2000-01-01T00:00:00.000Z' WHERE status = 'answered'")
  }
  // What is private by its shape alone is not an answer, sent as written or not.
  const shaped = f.card('¿Quieres que cambie la contraseña de Netflix por una nueva?')
  for (const text of [GITHUB, 'código de verificación: 482913']) assert.equal((await f.answer(shaped.id, { text, plain: true })).status, 422, text)
  // A card that asks for the password itself (an old one, never repaired): typed text is refused with or without `plain`.
  const legacy = f.card('¿Revisamos la cuenta de Cuadernia?')
  f.app.db.update('asks', legacy.id, { question: '¿Me dices la contraseña de Cuadernia para entrar por ti?' })
  for (const body of [{ text: 'Ya entro yo', plain: true }, { text: 'Gato2024', plain: true }, { text: 'Ya entro yo' }]) {
    const before = f.stored()
    assert.equal((await f.answer(legacy.id, body)).status, 422, JSON.stringify(body))
    assert.equal(f.stored(), before)
  }
  // While it is open, the chat takes no typed text either, sent as written or not.
  const chat = await f.say({ text: 'Ya entro yo', requestId: 'req_while_card1', plain: true })
  assert.equal(chat.status, 422)
  // Once repaired it takes only its buttons.
  repairCredentialAsks(f.app)
  assert.equal((await f.answer(legacy.id, { text: 'Ya entro yo', plain: true })).status, 422)
  assert.equal(f.given.length, 0)
})
