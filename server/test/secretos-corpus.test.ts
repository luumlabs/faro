import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { draftMayHoldSecret, isVaultSecretText } from '../../shared/vault-chat.ts'
import { hasCredentialSubject, secretShapedReply } from '../../shared/ask-privacy.ts'
process.env.FARO_SECRETS = 'file'

/*
 * Fixed corpora for what she writes beside a password, a key or a token (shared/vault-chat.ts), kept from the audit of
 * 23 Nov: what an earlier version held stays held, every label with any verb or sign before a value with a key's look
 * is held, and her ordinary sentences reach Faro. Where the two pull against each other the decisions of 23 Nov decide:
 * a key's look in a message that names a credential is held unless the sentence makes it a thing (D4); «la clave» is
 * the crux only bare (D3). Every account, password and person here is invented.
 */

const released = (texts: string[]) => texts.filter((t) => !isVaultSecretText(t))
const held = (texts: string[]) => texts.filter((t) => isVaultSecretText(t))

test('what the 17 Nov version held is held: a key after «still», «todavía», «aún», a short order to keep a word, a «#» or «(es»', () => {
  assert.deepEqual(released([
    'the password is still hunter2', 'la contraseña del wifi es todavía Gato2024', 'la clave del banco es aún Gato2024',
    'guarda en el cofre perro', 'guarda perro en el cofre', 'save sunshine in the vault', 'guarda en el cofre ana perro',
    'mi contraseña # Gato2024', 'mi contraseña (es Gato2024',
  ]), [])
})

test('a value with a key\'s look is held whatever verb or sign stands between it and its label', () => {
  assert.deepEqual(released([
    'mi contraseña sigue siendo Gato2024', 'la contraseña del wifi cambió a Gato2024', 'la contraseña la cambié a Gato2024',
    'the password changed to hunter2', 'the API key was set to abc123XYZ789', 'my password should be hunter2', 'contraseña 👉 Gato2024',
    'Contraseña ➡️ Gato2024', 'contraseña · Gato2024', 'contraseña ~ Gato2024', 'contraseña\n\n\nGato2024', 'la clave del wifi, Gato2024, está en la nevera',
    'the password, hunter2, should work', 'Password? It is hunter2', 'la contraseña tiene 8 caracteres: Gato2024', 'Gato2024 ← contraseña',
    'guarda en el cofre perro como la contraseña del wifi', '¿Que cuál es la contraseña? Pues Gato2024',
  ]), [])
})

/** Ten labels, 122 ways to go from one to its value, four values with a key's look: 4,880 sentences, every one held. */
const LABELS = ['mi contraseña', 'la contraseña del wifi', 'la clave', 'la clave del banco', 'el token', 'la API key', 'my password', 'the wifi password', 'the token', 'the API key']
const STRONG = ['Gato2024', 'hunter2', 'Tr0ub4dor&3', 'xT7#mQ9p']
const CONNECTORS = [
  'sigue siendo', 'ahora es', 'pasa a ser', 'quedó en', 'quedó como', 'queda como', 'cambió a', 'cambia a', 'la cambié a', 'la cambié por', 'la puse en',
  'es ahora', 'es todavía', 'es aún', 'es ya', 'ya es', 'todavía es', 'aún es', 'será', 'fue', 'era', 'sería', 'vale', 'equivale a', 'se convierte en',
  'nueva:', 'actual:', 'de siempre:', 'tiene 8 caracteres:', 'lleva mayúscula:', 'que te dije:', 'que me pediste:', 'de la que te hablé:',
  'que necesitas es', 'que funciona es', 'correcta es', 'buena es', 'real es', 'nueva es', 'definitiva es', 'para hoy es',
  'es, por cierto,', ', por cierto, es', ', que es', '(es', 'es la siguiente:', 'es esta:', 'es esta ->', 'te la paso:', 'aquí va:', 'ahí va:',
  '~', '·', '.', '>>', '<<', '::', ':=', '==', '=>', '->', '-->', '--->', '==>', '»', '›', '>', '/', '\\', '|', '||', '+', '&', '#', '@',
  '👉', '➡️', '➡', '🔑', '👇', '⤵️', '⬇️', '↓', '→', '⟶', '⇒', '►', '▶', '•', '*', '**:**',
  'is still', 'is now', 'is still just', 'changed to', 'was changed to', 'has been changed to', 'became', 'becomes', 'turned into', 'remains',
  'stays', 'will now be', 'used to be', 'should be', 'must be', 'is going to be', "'s still", "'s now", 'I use is', 'you need is', 'that works is',
  'for today is', 'is the following:', 'is this:', 'goes:', 'reads:', 'equals', 'is set to', 'was set to', 'got changed to', 'is, by the way,',
]

test('every label, connector and value with a key\'s look is held, and no draft of it is kept', () => {
  const texts: string[] = []
  for (const L of LABELS) for (const X of CONNECTORS) for (const V of STRONG) texts.push(`${L} ${X} ${V}`)
  assert.equal(texts.length, 4880)
  assert.deepEqual(released(texts), [])
  assert.deepEqual(texts.filter((t) => !draftMayHoldSecret(t)), [])
})

test('her ordinary sentences about a key factor, a model\'s tokens or a password\'s rules reach Faro', () => {
  assert.deepEqual(held([
    'Para mí la clave es la perseverancia', 'La clave está en la confianza', 'la clave: el sofrito',
    'La clave para aprobar es la práctica', 'password must have 8 characters', 'Contraseña: ****',
    'Password: ********', 'el siguiente token es «casa»', 'the token is the smallest unit of text',
    'la palabra clave del tema es sostenibilidad', 'La clave es la constancia', 'Creo que la clave es la humildad',
  ]), [])
  // D7: a word around the label may be a value (a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['mi contraseña es mi cumpleaños', 'contraseña: pregúntale a Leo']), [])
  // «La clave de/del …» says whose key it is: like «la clave del wifi», any value after it is held (D3), the crux too.
  assert.deepEqual(released(['La clave del éxito es la perseverancia', 'La clave de todo es la confianza', 'la clave de un buen guiso es el sofrito']), [])
})

/** Frames each with the nouns of a family, not one word of it: a rule fitted to one sentence fails its neighbours. */
const NOUNS_ES = ['la constancia', 'la paciencia', 'la disciplina', 'la perseverancia', 'la humildad', 'la confianza', 'el trabajo', 'el esfuerzo',
  'la práctica', 'la comunicación', 'la humedad', 'el sofrito', 'la masa', 'el tiempo', 'la defensa', 'la actitud', 'la empatía', 'la honestidad',
  'la organización', 'la puntualidad', 'el descanso', 'la alimentación', 'la motivación', 'la calma', 'la creatividad', 'la sencillez']
const FRAMES_ES = ['la clave es {N}', 'La clave está en {N}', 'la clave: {N}', 'La clave para aprobar es {N}', 'Para mí la clave es {N}', 'Creo que la clave es {N}']
/** «La clave de/del …» says whose: held whatever follows (D3). */
const FRAMES_WHOSE = ['La clave del éxito es {N}', 'La clave de todo es {N}', 'la clave de un buen guiso es {N}']
const NOUNS_EN = ['consistency', 'patience', 'discipline', 'perseverance', 'humility', 'trust', 'hard work', 'practice', 'communication', 'timing',
  'balance', 'rest', 'focus', 'kindness', 'honesty', 'preparation']
const FRAMES_EN = ['The key is {N}', 'the key to success is {N}', 'Key: {N}', 'The key takeaway is {N}']
const TOKENS = ['El token de la palabra «hola» es 15339', 'cada token son unas 4 letras', 'el límite es de 4096 tokens', 'el token 13 es un salto de línea',
  'el siguiente token es «casa»', 'el primer token es BOS', 'el token tiene 3 bytes', 'El token es la unidad mínima de texto', 'un token es un trozo de palabra',
  'el token de fin de texto es <|endoftext|>', 'Token de entrada: 1200, token de salida: 300', 'tokens de entrada: 1200', 'Precio por token: 0,002 €',
  'the token is the smallest unit of text', 'the next token is "house"', 'the first token is BOS', 'the end token is <eos>']
const ABOUT_ONE = ['la contraseña: ¿dónde la guardo?', 'contraseña: pregúntale a Leo', 'contraseña: pídesela a Leo', 'contraseña: llámame y te la digo',
  'contraseña: te la digo luego', 'contraseña: la tengo apuntada', 'contraseña: luego te la paso', 'contraseña: ahora te la paso', 'contraseña: mírala en el Cofre',
  'contraseña: búscala en el Cofre', 'contraseña: está en la nevera', 'Contraseña: ****', 'Contraseña: ••••••••', 'Password: ********', 'Contraseña: (oculta)',
  'Contraseña: hecho ✅', 'contraseña: cambiada ✅', 'Contraseña: OK', 'password: done', 'password: changed', 'password: updated ✅',
  'Usuario: ana\nContraseña: ••••••', 'Contraseña: [oculta]', 'Contraseña: no la compartas', 'Contraseña: privada',
  'mi contraseña es mi cumpleaños', 'mi contraseña es el nombre de mi perro', 'mi contraseña es mi fecha de nacimiento', 'my password is my birthday',
  'la contraseña es la de mi correo', 'la contraseña es la del correo', 'la contraseña es la misma que la del correo', 'the password is the same as my email one',
  'password must have 8 characters', 'password should have 8 characters', 'la contraseña debe tener 8 caracteres', 'Password needs a symbol',
  'la contraseña necesita un símbolo', 'password requires 12 characters', 'password must be 12 characters long', 'la contraseña tiene que ser larga']

test('each family of ordinary sentences reaches Faro whole; only a number right after its label\'s sign is held', () => {
  const texts: string[] = [], whose: string[] = []
  for (const F of FRAMES_ES) for (const N of NOUNS_ES) texts.push(F.replace('{N}', N))
  for (const F of FRAMES_WHOSE) for (const N of NOUNS_ES) whose.push(F.replace('{N}', N))
  for (const F of FRAMES_EN) for (const N of NOUNS_EN) texts.push(F.replace('{N}', N))
  texts.push(...TOKENS, ...ABOUT_ONE)
  assert.equal(texts.length + whose.length, 356)
  // A number after «es» or a «:» is a value by its place (rule 2), whatever the label is about; a name or a noun of hers
  // around a label the last gate holds (D7: one tap).
  assert.deepEqual(held(texts), ['El token de la palabra «hola» es 15339', 'Token de entrada: 1200, token de salida: 300', 'contraseña: pregúntale a Leo',
    'contraseña: pídesela a Leo', 'contraseña: llámame y te la digo', 'contraseña: está en la nevera', 'mi contraseña es mi cumpleaños',
    'mi contraseña es el nombre de mi perro', 'mi contraseña es mi fecha de nacimiento', 'my password is my birthday'])
  assert.deepEqual(released(whose), [])
  // «Secret» is one of the commonest passwords: after a sign it is held, «privada» is a state.
  assert.equal(isVaultSecretText('Contraseña: secreta'), true)
})

/** On a card about a password, what attention.ts refuses: a value she writes, or a reply shaped like one. */
const refused = (card: { question: string; why?: string; options: { label: string }[] }) => (t: string) => isVaultSecretText(t) || (hasCredentialSubject(card) && secretShapedReply(t, card))

test('on a card about a password her own words answer it, whatever they are about; a reply carrying a value with its shape does not', () => {
  const change = { question: '¿Quieres que cambie la contraseña de Netflix por una nueva?', options: [{ label: 'Sí, cámbiala' }, { label: 'No, déjala' }] }
  const changeEn = { question: 'Should I change your Netflix password?', options: [{ label: 'Yes' }, { label: 'No' }] }
  const signIn = { question: 'Han cambiado la contraseña de tu cuenta de Google desde un dispositivo nuevo. ¿Fuiste tú?', why: 'Google avisa de un cambio de contraseña a las 03:12.', options: [{ label: 'Fui yo' }, { label: 'No fui yo' }] }
  for (const card of [change, changeEn, signIn]) {
    assert.ok(hasCredentialSubject(card))
    const values = ['Gato2024', 'la nueva es Gato2024', 'ponle Gato2024', 'usa Gato2024', 'cámbiala a Gato2024', 'con Gato2024', 'es Gato2024', 'a Gato2024',
      'sí: Gato2024', 'sí, Gato2024', 'sí, a Gato2024', 'vale, Gato2024', 'ok Gato2024', 'Gato2024 gracias', 'la nueva será Tr0ub4dor&3', 'mejor xT7#mQ9p',
      'yes, hunter2', 'use hunter2', 'make it hunter2', 'set it to hunter2', 'it is hunter2', 'the new one is hunter2', 'hunter2 please', 'Gato2024.', 'sí, 4821', '4821']
    assert.deepEqual(values.filter((t) => !refused(card)(t)), [], card.question)
    const hers = ['Sí', 'No', 'Dale', 'sí, cámbiala', 'no, déjala como está', 'la de siempre', 'mejor mañana', 'Yes please', 'not now',
      'sí, y guárdala en el Cofre', 'Probablemente', 'ok', 'Nadie', 'Revísalo tú', 'Ahora no', 'Después', 'Ya lo hice', 'Lo cambié',
      'Mañana', 'Luego', 'Segura', 'Gracias', 'Hecho']
    assert.deepEqual(hers.filter(refused(card)), [], card.question)
    // D7: a reply with a word that may be the value (a name, a place, a device) goes to the private field, one tap away.
    const mayBeValue = ['pregúntale a Leo', 'iPad', 'cuando vuelva a casa', 'Laura', 'Madrid', 'Vodafone', 'Mi hijo', 'Mi hermana Laura', 'Fui yo en el portátil',
      'Desde el móvil', 'Fue Pablo', 'Pablo', 'Sevilla', 'iPhone', 'Chrome', 'Android', 'perro azul', 'Fue en 2026']
    assert.deepEqual(mayBeValue.filter((t) => !refused(card)(t)), [], card.question)
  }
})

test('a value reaches neither the model nor the stored history through the Mac\'s and the iPhone\'s way in', async (t) => {
  const { App } = await import('../src/app.ts'), { Auth } = await import('../src/api/auth.ts'), { createApi } = await import('../src/api/http.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-secretos-corpus-')), app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(agent.id), forwarded: { text: string }[] = []
  t.mock.method(app.runtime, 'send', (_id: string, input: { text: string }) => { forwarded.push(input); return { runId: 'synthetic', queued: true } })
  const admin = 'o'.repeat(32), handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const port = (server.address() as { port: number }).port
  const post = (text: string, requestId: string) => fetch(`http://127.0.0.1:${port}/api/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, requestId }),
  })
  const reached: string[] = []
  for (const [n, [text, secret]] of ([
    ['guarda en el cofre perro', 'perro'], ['mi contraseña sigue siendo Gato2031', 'Gato2031'], ['the password is still Hunter2031', 'Hunter2031'],
    ['contraseña del wifi 👉 Casa2031', 'Casa2031'], ['la clave del wifi, Lago2031, está en la nevera', 'Lago2031'],
  ] as const).entries()) {
    const res = await post(text, `corpus_secreto_${n}_xxxxxxxx`)
    assert.notEqual(res.status, 200, text)
    const stored = JSON.stringify(app.db.all('SELECT content FROM messages'))
    if (forwarded.some((f) => f.text.includes(secret)) || stored.includes(secret) || (await res.text()).includes(secret)) reached.push(text)
  }
  assert.deepEqual(reached, [])
  // Her ordinary words about one go on to Faro.
  for (const [n, text] of ['Para mí la clave es la perseverancia', 'contraseña: luego te la paso', 'the token is the smallest unit of text'].entries()) {
    const res = await post(text, `corpus_suyo_${n}_xxxxxxxx`)
    assert.equal(res.status, 200, text)
    assert.equal(forwarded.at(-1)?.text, text)
  }
})
