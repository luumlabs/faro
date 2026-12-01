import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isVaultSecretText } from '../../shared/vault-chat.ts'
import { credentialSolicitation, hasCredentialSubject, secretShapedReply } from '../../shared/ask-privacy.ts'
import { privateAsWritten } from '../../shared/as-written.ts'
import { cpuNow } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { createAsk, answerAsk } = await import('../src/services/attention.ts')
const { noteHerCodes, isMoneyCode, codesIn } = await import('../src/tools/her-codes.ts')

/*
 * What the second review of the password reading found (23 Nov), each the way the review wrote it: values that reached
 * the model and her words that were held, on the chat, on a card and in a reading of her messages. Every person, site,
 * key and password is invented; the keys are put together when the tests run.
 */

const released = (texts: string[]) => texts.filter((t) => !isVaultSecretText(t))
const held = (texts: string[]) => texts.filter((t) => isVaultSecretText(t))

const GITLAB = ['glpat', 'Rev2FakeToken0123456789'].join('-')
const STRIPE = ['sk', 'live', 'Rev2FakeStripe0123456789'].join('_')
const GITHUB_PAT = ['github', 'pat', '11FAKEFAKE0abcdefghijkl', 'mnopqrstuvwxyz'].join('_')
const HUGGING = ['hf', 'FakeHuggingFaceToken0123456789'].join('_')
const JWT = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJyZXYyIn0', 'Rev2FakeSig'].join('.')

test('several passwords at once are labels too: their values and their key looks are held', () => {
  assert.deepEqual(released([
    'Te paso las contraseñas: Gato2024 para Netflix y M4ripos4! para el banco', 'my passwords are Hunter22 and Tr0ub4dor&3',
    'Passwords:\nNetflix - Gato2024\nBanco - M4ripos4!', 'las claves del wifi son Gato2024 y M4ripos4!', 'los PINs son 4821 y 7391',
    'contraseñas: mandarina y girasol', 'passwords: tangerine, sunflower', 'mis contraseñas son mandarina y girasol',
  ]), [])
})

test('the credentials like a password, and its other names, give their value in the same frames', () => {
  assert.deepEqual(released([
    'el CVV de la tarjeta es 731', 'my card CVC is 731', 'el PUK de la SIM es 12345678', 'mi número secreto del cajero es 7391',
    'client secret: Rev2Secret0123', 'the webhook secret is whsec_Rev2Fake0123456789',
    'mi frase de recuperación es tigre nube mesa lápiz río verde salto cobre lago bosque piedra fuego', 'código de desbloqueo del móvil: 7391',
    'el código de la alarma es 7391', 'the door code is 7391', 'la pass del wifi es mandarina', 'pw: tangerine', 'pwd: tangerine', 'passwd: tangerine',
    'the wifi key is tangerine', 'WPA key: tangerine',
  ]), [])
})

test('a PIN said as «el 7391» or in the next sentence is its value; so is a plain word after «Es» or «It is»', () => {
  assert.deepEqual(released([
    'el PIN de la tarjeta es el 7391', 'el PIN es el 0482', 'la clave de la tarjeta es la 7391', 'el código de acceso del portal es el 915273',
    'El PIN de la tarjeta lo cambié ayer. Ahora es 7391.', 'Te paso el PIN de la alarma. Es 7391', 'Here is the alarm PIN. It is 7391',
    'I changed the card PIN yesterday. Now it is 0482', 'Te paso la contraseña del wifi. Es mandarina.', 'Here is the wifi password. It is tangerine.',
    'Faro, te paso la contraseña de Netflix. Es pimiento 🙂',
  ]), [])
})

test('the frames the review found open: «le puse de contraseña», «make the password», a value in brackets, a value before «Esa es»', () => {
  assert.deepEqual(released([
    'le puse de contraseña mandarina', 'Oye, le puse de contraseña del wifi girasol 🙂', 'make the password tangerine', 'Hey, make the Netflix password sunflower.',
    'la contraseña (mandarina) no funciona', 'the password (tangerine) does not work', 'Mi contraseña del gimnasio (mandarina).', 'la contraseña del wifi (girasol)',
    'el PIN de la tarjeta (7391)', 'Mandarina. Esa es la contraseña del wifi.', 'Tangerine. That is the wifi password',
  ]), [])
})

test('after «es» or «is» an order, a clause of its own or a phrase that only opens like her sentence is a value (D2, D6)', () => {
  assert.deepEqual(released([
    'my password is may the force be with you', 'mi contraseña es hasta el infinito', 'contraseña: hasta luego cocodrilo', 'mi contraseña es nunca jamás',
    'my password is never give up', 'my password is call me maybe', 'my password is we are the champions', 'log in with the password just do it',
    'mi contraseña es Vera Cruz', 'contraseña: Mira Sol', 'mi clave es Día Feliz', 'mi contraseña es Pasa Palabra', 'contraseña: Llama Roja', 'mi contraseña es Paso Doble',
    'la contraseña del wifi es Uso Diario', 'Password: Vera Wang', 'contraseña: Mira Bella', 'la contraseña es dia de reyes', 'mi pin es Llama 4',
    'contraseña: llama roja', 'contraseña: mira flores', 'contraseña: pide deseos',
  ]), [])
  // An order of hers with the pronoun that stands for it, or that says where of hers to look, is hers.
  assert.deepEqual(held(['contraseña: mira en el Cofre', 'contraseña: búscala en el Cofre', 'contraseña: mírala en el Cofre']), [])
  // D7: a word around the label may be a value (a name, a device, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['contraseña: pregúntale a Leo', 'API key: ver ajustes', 'Password: ask Leo', 'contraseña: llámame y te la digo', 'Password: see you later']), [])
})

test('her changes said with when, why, how or for whom reach Faro; a change to a word is still held (D2)', () => {
  assert.deepEqual(held([
    'Cámbiale la contraseña al router', 'Le cambié la contraseña a la cuenta de Netflix', 'I changed my password to a longer one', 'I changed my password to protect the account',
    'cambié la contraseña por si acaso', 'cambia la contraseña por una más segura',
  ]), [])
  // D7: a word around the label may be a value (a name, a device, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released([
    'Cambié la contraseña por seguridad', 'I changed my password as a precaution', 'I reset the wifi password as soon as I got home', 'cambié la contraseña por teléfono',
    'cambié la contraseña por la app', 'cambié la contraseña por error', 'cambié la contraseña al llegar a casa', 'le cambié el PIN a la tarjeta nueva',
  ]), [])
  assert.deepEqual(released(['cambié la contraseña a perro', 'I changed my password to sunshine', 'set the password to sunshine', 'set the guest wifi password as zanahoria']), [])
})

test('her complaints, descriptions and the things she names beside a password reach Faro', () => {
  assert.deepEqual(held([
    'mi contraseña es horrible', 'esa contraseña es pésima', 'my password is terrible', 'my password is awful', 'my password is expiring soon',
    'my password is getting rejected again', 'la clave para el éxito es la paciencia', 'La clave para mi madre es la familia',
  ]), [])
  // D7: a word around the label may be a value (a name, a device, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released([
    'my password is impossible to remember', 'la contraseña de Netflix es ridícula', "my password is my dog's name", 'mi contraseña es mi comida favorita',
    '¿Cuál es la contraseña del wifi MOVISTAR-4A2B?', '¿cuál es la contraseña de la red Vodafone-5G-3F2A?', 'la contraseña del portátil MacBookPro2019 no la recuerdo',
    'what is the password for network Pixel8a?', 'I have a iPhone15 and the password prompt never ends', 'mi usuario es ana_2024 y no recuerdo la contraseña',
    'Mi Instagram es @lirio_2023 y olvidé la contraseña', 'Me sale el error 0x800704cf al cambiar la contraseña',
    'No puedo ver el seguimiento del paquete RR123456789ES sin la contraseña', 'la contraseña del wifi del vuelo IB3456 no funciona',
  ]), [])
})

test('a config line or a log that names a password field without its value is hers', () => {
  assert.deepEqual(held([
    'password_min_length = 8', 'PASSWORD_MIN_LENGTH=12', 'password_attempts = 3', 'TOKEN_TTL_SECONDS=900', 'passcode_digits = 6', 'clave_intentos = 3',
    'Password last changed: 2025-03-12', 'Contraseña cambiada: 23/11/2026', 'Password expires: 2026-12-31', 'password: null',
  ]), [])
  // D7: a word around the label may be a value (a name, a device, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(["ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: YES)", 'remote: Invalid username or password.',
    "ana@server's password:", '2026-11-23 10:15:02 WARN Login failed: invalid password for user ana', 'la contraseña entre comillas no funciona']), [])
  assert.deepEqual(released(['Contraseña Netflix: perro', 'contraseña nueva: perro', 'clave: 12.04.1985', 'DB_PASSWORD=perro', 'contraseña-perro', 'te paso la contraseña perro']), [])
})

test('«pass» before its sign is a password\'s field wherever it stands; «contra» only as a field or after «la», «mi»: a vote against is no label', () => {
  assert.deepEqual(held(['La moción salió con 3 votos en contra: ver acta A2024-17', 'boarding pass for the 9:30 flight', 'Season pass: valid until June']), [])
  assert.deepEqual(released(['pass: ciruela', 'usuario ana, pass: ciruela', 'mi pass es ciruela', 'my pass is plum', 'la contra del wifi es ciruela',
    'Correo pass: ciruela', 'Gmail pass: Ciruela2024', 'mail user: marta@example.com\nmail pass: plum']), [])
  // D7: a ticket's line is read like a password's field, so its code is held, and one tap of «Enviar tal cual» sends it.
  assert.deepEqual(released(['my boarding pass: QR-7781', 'season pass: SP-2026 for the park']), [])
})

test('typos of the label, a label in markup and «apunta en el cofre» keep their value out', () => {
  assert.deepEqual(released(['mi contaseña es mandarina', 'mi contrseña es mandarina', 'my pasword is tangerine', 'my passowrd is tangerine',
    '<b>Contraseña:</b> mandarina', 'apunta en el cofre: gimnasio mandarina']), [])
})

const CARD = { question: '¿Quieres que cambie la contraseña de Netflix?', options: [{ label: 'Sí, cámbiala', then: 'Cambia la contraseña de Netflix.' }, { label: 'No', then: 'No hagas nada.' }] }
const refused = (text: string, card: typeof CARD = CARD) => isVaultSecretText(text) || (hasCredentialSubject(card) && secretShapedReply(text, card))

test('on a card about a password, a value after a sign or after «cámbiala a» is refused; her ordinary replies answer it', () => {
  assert.deepEqual(['sí: girasol', 'yes: sunshine', 'cámbiala a la casa azul', 'change it to the blue house', 'la nueva: perro', 'sí, la nueva: perro', 'sí: perro'].filter((t) => !refused(t)), [])
  assert.deepEqual(['make it longer', 'make it stronger', 'change it tonight', 'cambia netflix primero', "it's tonight", 'make it harder to guess', 'cámbiala esta noche'].filter((t) => refused(t)), [])
  // D7: on a card about a password a reply with a word that may be a value goes to the private field, one tap away.
  assert.deepEqual(['el usuario es ana', 'the answer is yes', "that's perfect", 'el plan es esperar', 'mi usuario es ana_2024', 'la respuesta es sí'].filter((t) => !refused(t)), [])
})

test('an agent question that asks for the value is a private entry; a choice is an ordinary card', () => {
  const sol = (question: string) => credentialSolicitation({ question, options: [{ label: 'Vale', then: 'Sigue.' }, { label: 'Ahora no', then: 'Espera.' }] })
  assert.deepEqual(['¿Qué contraseña le pongo al wifi de invitados?', 'What password should I use for the guest wifi?', 'Which PIN do you want for the new card?',
    'What should the new password be?', '¿Qué contraseña quieres que le ponga al wifi de invitados?', '¿Con qué contraseña entro en la intranet?',
    '¿Qué contraseña debería usar para Netflix?'].filter((q) => !sol(q)), [])
  assert.deepEqual(['¿Qué contraseña cambio primero, la de Netflix o la del banco?', 'Which password should I change first?', '¿Quieres que genere una contraseña aleatoria?',
    'Should I store the new password in the vault?', '¿Uso el gestor de contraseñas o el Cofre?', 'Which password manager do you use?',
    '¿Cambio la contraseña del wifi ahora o mañana?', 'Which password should I reset?', '¿Qué contraseñas quieres que revise?', '¿Qué contraseña cambio?',
    '¿Qué contraseña quieres que guarde en el Cofre?'].filter((q) => sol(q)), [])
})

test('«Enviar tal cual» never sends an access key of an exact shape, labelled or not', () => {
  const AWS = ['AKIA', 'IOSFODNN7REV2FAKE'].join(''), SLACK = ['xoxb', '1234-5678-Rev2FakeSlack'].join('-'), OAUTH = ['gho', 'Rev2FakeOauthToken0123'].join('_')
  const OPENAI = ['sk', 'Rev2FakeKeyabcdefghijklmnopq'].join('-')
  assert.deepEqual([`mi token de GitLab es ${GITLAB}`, `la API key de Stripe: ${STRIPE}`, `token de GitHub: ${GITHUB_PAT}`, `my Hugging Face token is ${HUGGING}`,
    `token: ${JWT}`, `mi clave de AWS es ${AWS}`, `token del bot: ${SLACK}`, `oauth: ${OAUTH}`, `mi API key: ${OPENAI}`].filter((t) => !privateAsWritten(t)), [])
  // Her words around a password, with no key of that shape, may still go as she wrote them.
  assert.deepEqual(['la contraseña de Netflix es perro', 'mi contraseña es horrible', 'Hazme un risk-assessment de las contraseñas'].filter((t) => privateAsWritten(t)), [])
})

test('each word that lets a value through is needed: «just», «teclea», «introduce», «restablecí», «reseteé», a question of six words, a value far from its label', () => {
  assert.deepEqual(released([
    'the wifi password is just tangerine', 'my password is actually sunshine', 'the PIN is also 4821', 'teclea la contraseña mandarina',
    'introduce la contraseña mandarina', 'restablecí la contraseña a mandarina', 'reseteé la contraseña del router a girasol', '¿La contraseña del wifi de casa? mandarina',
    'Te cuento: la contraseña nueva del router la puso el técnico esta mañana, y luego fuimos a cenar con los primos de Marta al restaurante nuevo del puerto, que por cierto estaba lleno de gente porque era sábado y había partido, y al final nos quedamos hasta tarde hablando de las vacaciones de verano y de lo caro que está todo. Gato2024',
    'Gato2024 y luego fuimos a cenar con los primos de Marta al restaurante nuevo del puerto, que por cierto estaba lleno de gente porque era sábado y había partido, y al final nos quedamos hasta tarde hablando de las vacaciones de verano y de lo caro que está todo, y eso, que es la contraseña del router',
  ]), [])
  // «por» brings a value like «es» does; her reason after it is hers when it is a clause of its own («por si acaso»).
  assert.deepEqual(held(['cambié el PIN por si acaso', 'cambia la contraseña por otra']), [])
  assert.deepEqual(released(['cambié la contraseña por Gato2024', 'cambia la contraseña de la moto por cardamomo', 'cambié la contraseña por seguridad']), [])
})

test('variants of the review\'s cases written apart from it', () => {
  assert.deepEqual(released([
    'las contraseñas nuevas son ciruela y nogal', 'los códigos de la puerta: 1357 y 2468', 'mi PIN del cajero es el 4455', 'la clave del garaje es la 8080',
    'Ya cambié la contraseña de la luz. Es avellana.', 'Here is the new router password. It is hazelnut.', 'Avellana. Esa es la clave del portal.',
    'la contraseña del gimnasio (avellana) ya no sirve', 'le puse de clave avellana', 'make the guest password hazelnut', 'la pass de la tele es avellana',
    'el código de la caja fuerte es 3141', 'the safe combination is 31-41-59', 'my card CVV is 314', 'mi contarseña es avellana', 'apunta en el Cofre: luz, avellana',
    'mi contraseña es Rosa Negra', 'Contraseña: Pide Paso', 'mi contraseña es hasta mañana', 'my password is over the moon', 'my password is we will win',
    'put plum in the vault as my gym password', 'mi contraseña es dame la mano',
  ]), [])
  assert.deepEqual(held([
    'mi contraseña es fácil de olvidar', 'the password is shorter than before', 'la contraseña es más segura ahora',
    'what is the PIN for my Galaxy S24?', 'cambié la contraseña a las diez', 'cambié el PIN al salir del banco', 'I updated the password as required',
    'la contraseña (la del gimnasio) no funciona', 'the password (again) does not work', 'La contraseña(wifi) no funciona',
    'No me acuerdo de la contraseña del gimnasio. Es horrible.', 'Cambié la contraseña del wifi. Es más segura.',
    'Ya está. Esa es la contraseña nueva.', 'Gracias. Esa es la contraseña que necesitaba.', 'pin_max_retries = 3', 'TOKEN_REFRESH_INTERVAL=300', 'password_history_count = 5',
    'Password last set: 2026-01-01',
  ]), [])
  // D7: a word around the label may be a value (a name, a device, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released([
    'la contraseña del trabajo es infernal', 'esta contraseña es un engorro', 'mi PIN es demasiado previsible', 'my password is so lame', 'the wifi password is ridiculously long',
    'the new password is tough to remember', '¿qué contraseña tiene la red Casa_5G_2B?', 'mi usuario es marta_1990 y la contraseña no va',
    'my username is leo_2025 but the password fails', 'le cambié la contraseña a la tablet de Lucía', 'I changed my password as a safety measure',
    'I reset the PIN to unblock the card', 'I changed the wifi password to keep the neighbours out', 'restablecí la contraseña por SMS',
    'la contraseña (ver arriba) no funciona', 'No sé la contraseña del portal. Es de Leo.',
  ]), [])
})

test('a payment code keeps its money flag in a reading of many lines with no sender, and a payment said without an amount is money', () => {
  const sms = 'BANCO\nVas a pagar 89,90 EUR en Tienda Ejemplo con tu tarjeta.\nCódigo: 482913\n10:15'
  noteHerCodes('rev2-a', sms, { sms: undefined })
  assert.equal(isMoneyCode('rev2-a', '482913'), true)
  noteHerCodes('rev2-b', 'Tienda Ejemplo\nConfirma tu compra de 25,00 EUR\n\nTu código es\n731846', { mail: undefined })
  assert.equal(isMoneyCode('rev2-b', '731846'), true)
  for (const [n, text] of ['BANCO: Confirma el cobro en ACME con el código 482913', 'BANCO: Código 482913 para autorizar la suscripción a ACME',
    'BANK: 482913 is your code to complete checkout at ACME', 'BANCO: Tu código para aceptar el recibo de ACME es 482913', 'BANCO: Código 482913 para el reembolso de ACME',
    'BANK: Use 482913 to authorise your subscription to ACME'].entries()) {
    noteHerCodes(`rev2-c${n}`, text, { sms: 'BANCO' })
    assert.equal(isMoneyCode(`rev2-c${n}`, '482913'), true, text)
  }
  // A message about a sign-in in the same window keeps its code typable: money is read in its own message.
  noteHerCodes('rev2-d', 'BANCO · 10:15\nVas a pagar 89,90 EUR en Tienda Ejemplo.\nCódigo: 482913\nNetflix · 10:17\nTu código de inicio de sesión es 731846', { sms: undefined })
  assert.equal(isMoneyCode('rev2-d', '482913'), true)
  assert.equal(isMoneyCode('rev2-d', '731846'), false)
})

test('a code given with what it is for, before or after it, is hers; a postcode before its city is not', () => {
  for (const text of ['Para entrar usa 482913', 'Escribe 482913 para continuar', 'BANK: Use 482913 to authorise your subscription to ACME', 'Use 482913 to verify your account'])
    assert.deepEqual([...codesIn(text).keys()], ['482913'], text)
  for (const text of ['Tu código de verificación es 482913. Envío a 28013 Madrid.', 'Envío a 28013 Madrid. Tu código de verificación es 482913.', 'Shipping to 10001 New York. Your code is 482913'])
    assert.deepEqual([...codesIn(text).keys()], ['482913'], text)
})

test('the new readings stay linear on long pastes: brackets, next sentences, plurals, slang, misspellings, changes, cards, messages of a window', () => {
  const N = 100_000
  const texts = [
    'contraseña ' + 'de casa '.repeat(N / 16) + '(a) '.repeat(N / 8), 'contraseña ' + '(a) '.repeat(N / 4), 'contraseña. Es '.repeat(N / 15), 'las contraseñas son '.repeat(N / 20),
    'la pass '.repeat(N / 8), 'contraseña: pass: '.repeat(N / 18), 'contarseña '.repeat(N / 11), 'cambié la contraseña a la '.repeat(N / 26),
    'I changed my password to protect the '.repeat(N / 36), 'el PIN es el 7391 '.repeat(N / 18), 'Mandarina. Esa es la contraseña. '.repeat(N / 33),
    '¿cuál es la contraseña de la red X1Y2Z3? '.repeat(N / 41), 'password_min_length = 8\n'.repeat(N / 24), 'Llama Roja '.repeat(N / 11) + 'contraseña: Llama',
    'mi usuario es ana_2024 y '.repeat(N / 25) + 'contraseña', 'make the password '.repeat(N / 18), 'le puse de contraseña '.repeat(N / 22), 'contraseña (' + 'a '.repeat(N / 2),
  ]
  for (const text of texts) {
    const t0 = cpuNow()
    isVaultSecretText(text)
    const ms = cpuNow() - t0
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 24))}…`)
  }
  for (const reply of ['sí: '.repeat(250), 'cámbiala a la '.repeat(70), 'make it '.repeat(120), 'usa '.repeat(250)]) {
    const t0 = cpuNow()
    secretShapedReply(reply.slice(0, 1000), CARD)
    assert.ok(cpuNow() - t0 < 1000, reply.slice(0, 24))
  }
  for (const question of ['¿Qué contraseña ' + 'le pongo '.repeat(N / 9) + '?', 'What should the ' + 'new '.repeat(N / 4) + 'password be?']) {
    const t0 = cpuNow()
    credentialSolicitation({ question, options: [] })
    assert.ok(cpuNow() - t0 < 1000, question.slice(0, 24))
  }
  for (const text of ['BANCO\n'.repeat(N / 6) + 'Código: 482913', 'Vas a pagar 9 EUR\n'.repeat(N / 18) + 'Código: 482913', 'Netflix · 10:15\nCódigo 482913\n'.repeat(N / 29)]) {
    const t0 = cpuNow()
    noteHerCodes('rev2-largo', text, { sms: undefined })
    codesIn(text)
    assert.ok(cpuNow() - t0 < 1000, text.slice(0, 24))
  }
})

async function mac(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-rev2-claves-'))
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
    const r = await fetch(`http://127.0.0.1:${port}/api/conversations/${conversation.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, requestId: `rev2_${n++}`, ...extra }) })
    await r.text()
    return { status: r.status, toModel: forwarded.length > before }
  }
  const card = (question: string, asunto: string) => createAsk(app, { agentId: agent.id, conversationId: conversation.id, originConversationId: conversation.id, question, options: [{ label: 'Sí', then: 'Sigue.' }, { label: 'No', then: 'Espera.' }], origin: 'chat', tainted: false, foreground: true, asunto }).ask
  return { app, post, card }
}

test('through the Mac\'s route: the review\'s values never reach the model, her words do, and «tal cual» keeps exact keys out', async (t) => {
  const f = await mac(t)
  for (const text of ['Te paso las contraseñas: Gato2024 para Netflix y M4ripos4! para el banco', 'el CVV de la tarjeta es 731', 'el PIN de la tarjeta es el 7391',
    'Te paso la contraseña del wifi. Es mandarina.', 'le puse de contraseña mandarina', 'Mandarina. Esa es la contraseña del wifi.', 'la contraseña (mandarina) no funciona',
    'my password is may the force be with you', 'la pass del wifi es mandarina']) {
    const r = await f.post(text)
    assert.equal(r.status, 422, text)
    assert.equal(r.toModel, false, text)
  }
  for (const text of ['Cambié la contraseña por si acaso', 'Cámbiale la contraseña al router', 'mi contraseña es horrible', 'my password is terrible',
    '¿Cuál es la contraseña del wifi?', 'no recuerdo la contraseña del portal']) {
    const r = await f.post(text)
    assert.equal(r.status, 200, text)
    assert.equal(r.toModel, true, text)
  }
  for (const text of [`mi token de GitLab es ${GITLAB}`, `my Hugging Face token is ${HUGGING}`]) {
    const r = await f.post(text, { plain: true })
    assert.notEqual(r.status, 200, text)
    assert.equal(r.toModel, false, text)
  }
  const ask = f.card('¿Quieres que cambie la contraseña de Netflix?', 'netflix-cambio')
  assert.throws(() => answerAsk(f.app, ask.id, { text: 'sí: girasol' }), (e: any) => e.status === 422)
  assert.throws(() => answerAsk(f.app, ask.id, { text: 'the answer is yes' }), (e: any) => e.status === 422)
  assert.equal(answerAsk(f.app, ask.id, { text: 'yes, change it tonight' }).status, 'answered')
  assert.throws(() => f.card('¿Qué contraseña le pongo al wifi de invitados?', 'wifi-invitados'), (e: any) => e.status >= 400)
})
