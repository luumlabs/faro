import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isVaultSecretText, vaultChatFields } from '../../shared/vault-chat.ts'
import { credentialSolicitation, hasCredentialSubject, secretShapedReply } from '../../shared/ask-privacy.ts'
import { privateAsWritten } from '../../shared/as-written.ts'
import { APARTADAS, sample } from './support/frases-apartadas.ts'
import { cpuNow } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { createAsk, answerAsk } = await import('../src/services/attention.ts')
const { noteHerCodes, isMoneyCode, codesIn } = await import('../src/tools/her-codes.ts')
const { detectSecret } = await import('../src/memory/memory.ts')

/*
 * The last gate of the password reading (decision D7, 23 Nov): with «Enviar tal cual» one tap away, a message that names
 * a credential is held unless every word around its label is plainly no value; a login without labels is held; an exact
 * key shape never goes as written; a message that names none is never held by the gate. On a card about a password her
 * typed reply goes to the private field unless it is plainly value-less, and an agent's question that asks which
 * password she uses is a private entry unless it names the options. Every person, site and password here is invented.
 */

const held = (texts: string[]) => texts.filter((t) => isVaultSecretText(t))
const released = (texts: string[]) => texts.filter((t) => !isVaultSecretText(t))

/**
 * The two values of the held-out set that name no label the reading knows («my secret ATM code», «the codes»): no
 * reading of labels can tell them, and they are named here so that a third one fails.
 */
const KNOWN_LEAKS = ['my secret ATM code is 6033', 'Sending you the codes: wifi seagull, alarm 1170']

test('the held-out set, written before the gate: a seeded sample of its values is held and its value-less sentences reach Faro', () => {
  const picked = sample(23, 300)
  assert.ok(picked.filter((a) => a.kind === 'V').length > 100 && picked.filter((a) => a.kind === 'P').length > 80)
  assert.deepEqual(picked.filter((a) => a.kind === 'V' && !isVaultSecretText(a.text) && !KNOWN_LEAKS.includes(a.text)).map((a) => a.text), [])
  assert.deepEqual(picked.filter((a) => a.kind === 'P' && isVaultSecretText(a.text)).map((a) => a.text), [])
  // The whole set, so the two known leaks stay two.
  assert.deepEqual(APARTADAS.filter((a) => a.kind === 'V' && !isVaultSecretText(a.text)).map((a) => a.text).sort(), [...KNOWN_LEAKS].sort())
})

test('a word around the label that may be a value holds the message, however it is framed', () => {
  // Frames no rule names: appositions, asides, brackets, quotes, the next sentence, the value first, orders to type it.
  assert.deepEqual(released([
    'la clave del garaje, pimentón, por si llegas tarde', 'the shed padlock combination, 2-4-9, if you need it', 'la contraseña del portátil (avena) caducó',
    "the router password 'quince' stopped working", 'Te paso el PIN de la moto. Va a ser 7316.', 'Here is the boat wifi password. Cardamom.',
    'cardamomo, ojo, es la contraseña del barco', 'escribe avena donde pone contraseña', 'put quince where it says password', 'la contraseña sigue en Albahaca#1',
    'swap the guest wifi password for cardamom please', 'cámbiale el PIN a la moto por 7316', 'Password: brutal', 'contraseña: mira el río',
    'my passphrase is over the moon', 'la contraseña del gimnasio es sin gluten', 'Gmail pass: avena', 'boat club pass: quince',
  ]), [])
})

test('a message whose words around the label are all plainly value-less reaches Faro', () => {
  assert.deepEqual(held([
    '¿Me recuerdas la contraseña del garaje?', 'no me acuerdo del PIN de la moto', 'la contraseña del barco caduca el 30 de diciembre', 'cambié la contraseña a las 9',
    'la contraseña nueva es más larga que la anterior', 'my boat wifi password is the same as always', 'I forgot the shed code again, sorry', 'the PIN has six digits',
    'guarda la contraseña del garaje en el Cofre', 'save the boat wifi password to the vault', 'genera una contraseña segura para el gimnasio, porfa',
    'how often should I change my bank password?', 'mis contraseñas están todas en el Cofre', 'cambia la contraseña por una más larga', 'swap the wifi password for a longer one',
    'the boat PIN works until Friday', 'the shed password expires within 3 days', 'I have not changed my password since March',
  ]), [])
})

test('a message that names no credential is never held by the gate, and an access token needs a word of its own', () => {
  assert.deepEqual(held([
    'the risk-assessment for the boat is done', 'a task-oriented plan for the move', 'pásame el informe de la semana', 'mañana a las 9 en la oficina de Lucía',
    'mandarina, girasol y avena para la ensalada', 'Leo dice que el barco sale a las 18:30',
  ]), [])
  const OPENAI = ['sk', 'D7FakeKeyabcdefghijklmnopqrstu'].join('-'), GITHUB = ['ghp', 'D7FakeTokenabcdefghij0123'].join('_')
  assert.deepEqual(released([OPENAI, `token: ${GITHUB}`]), [])
  // What Faro would type on a page or keep reads a token the same way.
  for (const text of ['the risk-assessment-framework for the boat is done', 'a task-oriented checklist']) assert.equal(detectSecret(text), undefined, text)
  for (const text of [OPENAI, `token: ${GITHUB}`, `GITHUB_TOKEN=${GITHUB}`]) assert.equal(detectSecret(text), 'una clave de acceso', text)
})

test('a login written without labels is held, and its fields reach the private form', () => {
  assert.deepEqual(released(['marta@example.com\ntrigo88', 'barco.example\nmarta@example.com\navena', 'marta@example.com / avena', 'marta@example.com avena',
    'Barco: marta@example.com - avena', 'entra en el barco con marta@example.com y avena', 'sign into the boat club with leo@example.com and quince']), [])
  assert.deepEqual(vaultChatFields('barco.example\nmarta@example.com\navena'), { domain: 'barco.example', username: 'marta@example.com', password: 'avena' })
  assert.deepEqual(vaultChatFields('Barco: marta@example.com / avena'), { label: 'Barco', username: 'marta@example.com', password: 'avena' })
  // An address beside words of hers is no login.
  assert.deepEqual(held(['escribe a marta@example.com mañana', 'marta@example.com gracias', 'invita a marta@example.com y leo@example.com', 'mi correo es marta@example.com, ¿lo cambio?']), [])
})

test('the crux and the keep orders of the decisions stay hers (D3, D5)', () => {
  assert.deepEqual(held([
    'En mi puesto la clave es madrugar', 'En cada paso la clave es la paciencia', 'Para las setas la clave es la humedad', 'Con la madera la clave es lijar bien',
    'Para dejar de fumar la clave es la constancia', 'la clave es no rendirse', 'esa es la clave',
    'guárdala en el Cofre', 'sí, y guárdala en el Cofre', 'guárdalo en el Cofre, cariño', 'save it in the vault, buddy', 'añade estas credenciales al Cofre',
  ]), [])
  assert.deepEqual(released(['la clave del trastero es nogal', 'mi clave es avena', 'cambié la clave a avena', 'pon avena en el cofre', 'keep quince in the vault', 'Al cofre: avena']), [])
})

test('what the last review showed as regressions: «por» brings a value, judging words and orders after a sign are values, «muy» before a description is hers', () => {
  assert.deepEqual(released(['Faro, cambia la contraseña de la moto por cardamomo', 'cambia el PIN por 7316', 'Password: amazing', 'contraseña: estupenda',
    'Password: call me maybe', 'Contraseña: usa la fuerza', 'mi contraseña es nunca más', 'my password is never again', 'my password is all for one']), [])
  assert.deepEqual(held(['mi contraseña es muy larga', 'my PIN is really short', 'la contraseña del barco es demasiado fácil', 'cambié la contraseña por si acaso']), [])
})

test('an exact key shape never goes as written, labelled or not', () => {
  const GITLAB = ['glpat', 'D7FakeTokenabcdef12'].join('-'), STRIPE = ['sk', 'live', 'D7FakeStripe1234'].join('_'), JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJkNyJ9', 'D7fakeSignature'].join('.')
  for (const text of [GITLAB, `mi token de la moto es ${GITLAB}`, STRIPE, `the key: ${STRIPE}`, JWT, ['ghp', 'D7FakeTokenabcdefghij0123'].join('_')]) assert.equal(privateAsWritten(text), true, text)
  for (const text of ['the risk-assessment is done', 'cambia la contraseña de la moto por cardamomo']) assert.equal(privateAsWritten(text), false, text)
})

const CARD = { question: '¿Quieres que cambie la contraseña del barco?', options: [{ label: 'Sí, cámbiala', then: 'Cambia la contraseña del barco.' }, { label: 'No', then: 'Déjala.' }] }
const refused = (text: string, card: typeof CARD = CARD) => isVaultSecretText(text) || (hasCredentialSubject(card) && secretShapedReply(text, card))

test('on a card about a password, a typed reply goes to the private field unless it is plainly value-less', () => {
  assert.deepEqual(['cardamomo', 'sí, cardamomo', 'sí, la nueva que sea cardamomo', 'yes, quince please', 'quiero 7316', 'sí; avena', 'cámbiala a nogal', 'Marta'].filter((t) => !refused(t)), [])
  assert.deepEqual(['sí', 'sí, cámbiala mañana', 'no, déjala como está', 'yes, make it longer', 'la del barco', 'sí, y guárdala en el Cofre', 'cámbiala tú',
    'sí, pero a las 9', 'yes, set it to expire every 90 days', 'el barco', 'sí, cámbiala por una más larga'].filter((t) => refused(t)), [])
})

test('an agent question that asks which password she uses, in any wording, is a private entry; one that names the options is a card', () => {
  const opts = [{ label: 'Vale', then: 'Sigue.' }, { label: 'Ahora no', then: 'Espera.' }]
  const sol = (question: string) => credentialSolicitation({ question, options: opts })
  assert.deepEqual(['¿Cuál era la contraseña del barco?', 'What was the boat wifi password again?', '¿Me recuerdas el PIN de la moto?', 'Do you know the garage door code?',
    '¿Cómo era la contraseña del garaje?', '¿Y la contraseña?', 'Password?', 'Which of your passwords do you use for the gym?', '¿Qué clave usas para el barco?',
    'Which PIN do you use for both cards?', 'What do I type in the password field?', '¿Tienes a mano la contraseña del barco?'].filter((q) => !sol(q)), [])
  assert.deepEqual(['¿Qué contraseña usas en el barco, la vieja o la nueva?', '¿Quieres que cambie la contraseña del barco?', 'Should I generate a new password for the gym?',
    '¿Guardo la contraseña en el Cofre?', 'Which password should I reset first?', '¿Qué cuentas tienen la contraseña caducada?', 'Which password manager do you like?',
    '¿Tienes la contraseña del barco guardada en el Cofre?'].filter((q) => sol(q)), [])
})

test('every reading stays linear on long hostile pastes', () => {
  const N = 100_000
  for (const text of ['contraseña '.repeat(N / 11), 'la contraseña de '.repeat(N / 17), 'password for the '.repeat(N / 17), 'a '.repeat(N / 2), 'clave: x\n'.repeat(N / 9),
    `${'mandarina '.repeat(N / 10)}contraseña`, `contraseña ${'de la '.repeat(N / 6)}`, 'Mi Contraseña Del Barco '.repeat(N / 24), `${'x@example.com '.repeat(N / 14)}`]) {
    const t0 = cpuNow()
    isVaultSecretText(text)
    secretShapedReply(text, CARD)
    assert.ok(cpuNow() - t0 < 1500, `${text.slice(0, 24)}… took ${cpuNow() - t0} ms`)
  }
})

test('a payment code keeps its money flag across the lines of its own message', () => {
  const MONEY: string[] = [
    'BANCO\nVas a pagar 64,20 EUR en Tienda Ejemplo.\nPor tu seguridad\nno compartas este código.\nCódigo: 615204',
    'Confirma tu compra de 12,00 EUR\nQuerida Marta\nTu código es 615204',
    'BANCO\nPago de 64,20 EUR\nComercio - Barco Online\nCódigo: 615204',
    'BANCO\nCompra 64,20 EUR Barco\n10:15\nCódigo 615204',
    'Vas a firmar la operación\nSi no la reconoces, llámanos\nClave: 615204',
    'BANK\nYou are paying 64.20 USD at Boat Shop.\nFor your security\ndo not share this code.\nCode: 615204',
    'BANCO\nTransferencia de 300 EUR a Lucía\nRecuerda siempre\nnunca compartir esta clave: 615204',
  ]
  MONEY.forEach((text, n) => {
    noteHerCodes(`d7-dinero-${n}`, text, { sms: undefined })
    assert.equal(isMoneyCode(`d7-dinero-${n}`, '615204'), true, text)
  })
  // Two messages of two senders: the login code that comes first keeps no money of the payment after it.
  noteHerCodes('d7-dos', 'Netflix\nTu código es 731846\nBANCO\nCompra de 50 EUR\nCódigo 615204', { sms: undefined })
  assert.equal(isMoneyCode('d7-dos', '731846'), false)
  assert.equal(isMoneyCode('d7-dos', '615204'), true)
  // What stands beside a code and is not one.
  for (const [text, other] of [['Tu código es 615204, válido hasta las 1530', '1530'], ['Your code is 615204. Valid for 900 seconds.', '900'], ['Código 615204. Tienda 0182.', '0182'],
    ['Tu código es 615204. Si no fuiste tú, escribe al 22333', '22333']] as const) {
    assert.equal(codesIn(text).has(other), false, text)
    assert.equal(codesIn(text).has('615204'), true, text)
  }
})

async function mac(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-d7-claves-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(agent.id)
  const forwarded: { text: string }[] = []
  t.mock.method(app.runtime, 'send', (_id: string, input: any) => { forwarded.push(input); return { runId: 'synthetic', queued: true } })
  const admin = 'o'.repeat(32)
  const handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const { port } = server.address() as AddressInfo
  let n = 0
  const post = async (text: string, extra: Record<string, unknown> = {}) => {
    const before = forwarded.length
    const r = await fetch(`http://127.0.0.1:${port}/api/conversations/${conversation.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, requestId: `d7_${n++}`, ...extra }) })
    await r.text()
    return { status: r.status, toModel: forwarded.length > before }
  }
  const card = (question: string, asunto: string) => createAsk(app, { agentId: agent.id, conversationId: conversation.id, originConversationId: conversation.id, question, options: [{ label: 'Sí', then: 'Sigue.' }, { label: 'No', then: 'Espera.' }], origin: 'chat', tainted: false, foreground: true, asunto }).ask
  return { app, post, card }
}

test('through the Mac\'s route: a value never reaches the model, her value-less words do, and «tal cual» sends her words but never an exact key', async (t) => {
  const f = await mac(t)
  for (const text of ['la clave del garaje, pimentón, por si llegas tarde', 'Faro, cambia la contraseña de la moto por cardamomo', 'marta@example.com / avena',
    'escribe avena donde pone contraseña', 'Netflix me pide la contraseña cada vez']) {
    const r = await f.post(text)
    assert.equal(r.status, 422, text)
    assert.equal(r.toModel, false, text)
  }
  for (const text of ['¿Me recuerdas la contraseña del garaje?', 'la contraseña del barco caduca el 30 de diciembre', 'the risk-assessment for the boat is done']) {
    const r = await f.post(text)
    assert.equal(r.status, 200, text)
    assert.equal(r.toModel, true, text)
  }
  // Her choice: the words the gate held go as written, one tap.
  const asWritten = await f.post('Netflix me pide la contraseña cada vez', { plain: true })
  assert.deepEqual(asWritten, { status: 200, toModel: true })
  for (const text of [`mi token de la moto es ${['glpat', 'D7FakeTokenabcdef12'].join('-')}`, `the key: ${['sk', 'live', 'D7FakeStripe1234'].join('_')}`]) {
    const r = await f.post(text, { plain: true })
    assert.notEqual(r.status, 200, text)
    assert.equal(r.toModel, false, text)
  }
  // A card about a password: a value goes to the private field, a value-less reply answers it.
  const ask = f.card('¿Quieres que cambie la contraseña del barco?', 'barco-cambio')
  assert.throws(() => answerAsk(f.app, ask.id, { text: 'sí, cardamomo' }), (e: any) => e.status === 422)
  assert.equal(answerAsk(f.app, ask.id, { text: 'sí, cámbiala mañana' }).status, 'answered')
  // An agent's question about which one she uses is no card.
  assert.throws(() => f.card('Which of your passwords do you use for the boat?', 'barco-cual'), (e: any) => e.status >= 400)
  assert.equal(f.card('¿Qué contraseña cambio, la del barco o la de la moto?', 'barco-elige').status, 'open')
})
