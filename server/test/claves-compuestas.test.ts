import { test } from 'node:test'
import assert from 'node:assert/strict'
import { draftMayHoldSecret, isVaultSecretText } from '../../shared/vault-chat.ts'
import { credentialSolicitation, hasCredentialSubject, secretShapedReply } from '../../shared/ask-privacy.ts'
import { buildSentences } from './support/frases-de-claves.ts'
import { cpuNow } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'
const { detectSecret } = await import('../src/memory/memory.ts')

/*
 * What she writes beside a password, read on sentences nobody tuned the rules to: a fixed sample of the sentences
 * support/frases-de-claves.ts puts together, whose answers come from the decisions of 23 Nov (D2–D6), and the cases the
 * review of the first fix (verificar-secretos) found. Every person, service and password is invented.
 */

const released = (texts: string[]) => texts.filter((t) => !isVaultSecretText(t))
const held = (texts: string[]) => texts.filter((t) => isVaultSecretText(t))

test('sentences put together from frames, values, asides and devices are read as the decisions say', () => {
  const sentences = buildSentences(20261123, 1500).filter((s) => !s.ambiguous)
  // No value reaches the conversation, however it is framed, whatever it looks like, however far from its label.
  assert.deepEqual(sentences.filter((s) => s.held && !isVaultSecretText(s.text)).map((s) => s.text), [])
  // Her questions, complaints, descriptions, changes said with when or for whom, the crux and orders with nothing to keep
  // reach Faro; one built with a device, a name or a reason around its label is held by the last gate (D7: one tap).
  assert.deepEqual(sentences.filter((s) => !s.held && isVaultSecretText(s.text) !== !!s.gate).map((s) => s.text), [])
  assert.ok(sentences.filter((s) => s.held).length > 500 && sentences.filter((s) => !s.held).length > 500)
})

test('after a Spanish change\'s «a», a phrase with its determiner says whom or when, and after «to» a verb with its object what for; quoted, or after «es», it is the value', () => {
  assert.deepEqual(held(['le cambié la contraseña a la cuenta de Netflix', 'Cámbiale la contraseña al router', 'cambié la contraseña a las nueve']), [])
  // D7: a word around the label may be a value (a device, a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['cambié la contraseña a la casa azul', 'le cambié el PIN a mi madre']), [])
  assert.deepEqual(released(['cambié la contraseña a «la casa azul»', 'cambié la contraseña a "la casa azul"', 'mi contraseña es la casa azul',
    'cambié la contraseña a casa azul', 'I changed my password to the quick brown fox']), [])
  // After «to», a verb with its object is what for; quoted, or after «is», the same words are the value.
  assert.deepEqual(held(['I changed my password to protect the account', 'I changed my password to let me in']), [])
  assert.deepEqual(released(['I changed my password to "let me in"', 'my password is let me in', 'my password is let me in now']), [])
})

test('the review\'s cases: keep orders with their value, key looks far from their label, names ending in «-ed», devices', () => {
  assert.deepEqual(released(['guarda en el cofre la contraseña perro', 'Please save my password sunshine in the vault', 'guarda perro en el cofre por favor']), [])
  assert.deepEqual(released([
    'la contraseña que me dio el técnico del banco ayer por la tarde cuando fui a la oficina es Gato2024',
    'my wifi password, which I changed after the router reset last week, is now Hunter2!',
    'Contraseña (la del wifi de casa, la que me diste ayer por la noche en el bar): Gato2024', 'Gato2024. Esa es la contraseña.',
    'La contraseña del wifi nuevo que puso Movistar. Gato2024', 'contraseña\n\n\n\nGato2024', 'la contraseña cambió a abc12',
  ]), [])
  assert.deepEqual(released(['Password: Alfred', 'mi contraseña es Ahmed', 'Contraseña: Fred', 'the password is Wicked', 'mi contraseña es Ángela']), [])
  assert.deepEqual(held(['mi contraseña es larguísima']), [])
  // D7: a word around the label may be a value (a device, a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released([
    'No me acuerdo de la contraseña de Netflix en el iPhone15', 'mi contraseña de Gmail no funciona desde el iPhone15', 'la contraseña no va desde Windows11',
    'my password does not work on my Pixel8a', 'La clave del wifi no funciona con el MacBookAir2020',
  ]), [])
})

test('D2: a frame gives its label a value, a word or a phrase; what describes it is hers', () => {
  assert.deepEqual(released([
    'mi contraseña es la casa azul', 'my password is the quick brown fox', 'contraseña: perro', 'cambié la contraseña a perro', 'I changed my password to sunshine',
    'set the password to sunshine', 'entra con la contraseña perro', 'usa la contraseña perro', 'pon la contraseña perro', 'escribe la contraseña perro',
    'mi PIN es girasol', 'el código de acceso del garaje es girasol', 'ponle de contraseña girasol', 'La contraseña del wifi la cambié ayer y ahora es girasol',
  ]), [])
  assert.deepEqual(held([
    'mi contraseña es larguísima', 'mi contraseña es muy larga', 'mi contraseña es segura', 'mi contraseña es la misma', 'mi contraseña es la de siempre',
    'contraseña: pendiente', 'token: expired', 'The password is a mix of letters and numbers',
  ]), [])
  // D7: a word around the label may be a value (a device, a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['Mi contraseña es un desastre', 'mi contraseña es el nombre de mi perro']), [])
})

test('what later compositions found: «that is», «quedó en», «set … as», a phrase that opens with a number or an English verb; «way too long», a noun after «for the»', () => {
  assert.deepEqual(released([
    '0420, that is the router password', 'tiburón, that is the alarm PIN', 'la contraseña de la cuenta de Leo quedó en 0007', 'set the guest wifi password as zanahoria',
    'he puesto el código de acceso del portal a Rocinante', 'mi contraseña es dos gatos y un perro', 'the router password became keep calm and carry on',
    'pistacho — la clave de la alarma', 'el tren de las cinco — la contraseña del portátil',
  ]), [])
  assert.deepEqual(held([
    'the alarm passcode is way too long', 'the router password is pretty weak', 'keep the password for the shared drive in the vault', 'mi contraseña es tres veces más larga',
    'MY EMAIL PASSWORD keeps getting rejected', 'creo que alguien cambió MY EMAIL PASSWORD Thanks!',
  ]), [])
  // D7: a word around the label may be a value (a device, a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['Password: ask Leo', 'def check_password(password):', 'La web dice que la contraseña es "demasiado corta"',
    '¿MI CONTRASEÑA DEL CORREO distingue mayúsculas? Gracias!']), [])
  assert.deepEqual(released(['MI CONTRASEÑA DEL CORREO es membrillo', '¿La clave del wifi? membrillo', 'My email password? sunshine.']), [])
})

test('a verb that uses it right after the label gives its value, unless the label is what it uses; a question about the label alone is answered next; «\'s» on the label is «is» unless a part of it follows', () => {
  assert.deepEqual(released([
    'For the gym password use blueberry.', 'Para la contraseña del NAS usa nebulosa', 'En la contraseña pon perro', 'please save my password llama in the vault',
    'Remember the Wi-Fi password? It is blueberry.', 'Remember my Lumbre password? It is the red fox jumps.', 'Note to self:\nmy phone PIN\nTortellini',
    "my password's sunshine", "My password's Sunshine7", "the Wi-Fi password's blueberry now",
  ]), [])
  // D7: a word around the label may be a value (a device, a name, a noun of hers): the last gate holds it, one tap of «Enviar tal cual».
  assert.deepEqual(released(['Con la API key prueba los modelos nuevos', 'With the Wi-Fi password try the admin page', 'Con la contraseña entra en la web',
    'Did you change my password yesterday? It is urgent.']), [])
  assert.deepEqual(held([
    'Quick one: Is my phone PIN the same as the old one?', 'Quick one: my phone PIN expired, I need a new one.',
    'Someone tried to guess la clave del portal twice.', 'Can you remind me to update the door code passcode next week?',
    "my password's length is 12 characters", "the password's hint is the name of my dog", "the password for Leo's account expired",
  ]), [])
})

test('a label before its hash, its salt or its lifetime names that other thing; a word joined to it may still tell which one or be its value', () => {
  assert.deepEqual(held(['password_hash = bcrypt(password)', 'api_token_ttl = 3600', 'the password hash is stored with bcrypt', 'la clave-wifi no funciona']), [])
  assert.deepEqual(released(['contraseña_wifi perro', 'clave-wifi: perro', 'mi contraseña-wifi es perro', 'DB_PASSWORD=perro', 'contraseña-perro']), [])
})

test('D3 and D5: a bare «la clave» is the crux before a plain word; with whose, a number or a key\'s look it is held; an order with nothing to keep is hers', () => {
  assert.deepEqual(held(['la clave es madrugar', 'Para mí la clave es la constancia', 'la clave: escuchar', 'guárdalo en el Cofre', 'sí, y guárdala en el Cofre',
    'Añade Cuadernia al Cofre', 'guárdalo en el Cofre, Faro']), [])
  assert.deepEqual(released(['mi clave es madrugar', 'la clave del wifi es perro', 'clave del wifi: perro', 'la clave es 4821', 'la clave es Gato2024', 'la clave la cambié a girasol']), [])
})

test('on a card about a password, a reply that carries a key\'s look or gives a value is refused; one that names a thing or decides answers it', () => {
  const card = { question: '¿Quieres que cambie la contraseña de Netflix por una nueva?', options: [{ label: 'Sí, cámbiala' }, { label: 'No, déjala' }] }
  const refused = (t: string) => isVaultSecretText(t) || (hasCredentialSubject(card) && secretShapedReply(t, card))
  assert.deepEqual(['sí, cámbiala, y por cierto la nueva que quiero es Gato2024', 'pon perro', 'gato.azul', 'Mar.Abierto-Azul', 'Gato_Azul', 'Mar-Abierto-Azul',
    'cámbiala a girasol', 'es tortuga'].filter((t) => !refused(t)), [])
  assert.deepEqual(['la del banco', 'netflix.example', 'sí, cámbiala mañana', 'no, déjala'].filter(refused), [])
  // D7: on a card about a password a reply with a word that may be a value goes to the private field (a device, a name).
  assert.deepEqual(['sí desde Windows11', 'Mejor la cambio yo desde el iPhone15', 'sí, en la TV LG OLED55C3', 'Fue Pablo'].filter((t) => !refused(t)), [])
})

test('a value question asks her to tell it, with any word between; a choice question does not, and detectSecret lets the card be created', () => {
  const sol = (question: string) => credentialSolicitation({ question, options: [{ label: 'La primera' }, { label: 'La segunda' }] })
  assert.deepEqual(['¿Qué contraseña le pusiste a Netflix?', 'Which password do you normally use for Netflix?', '¿Qué contraseña es la que usas en Netflix?',
    '¿Qué código de verificación aparece en la pantalla?', 'Which PIN does your card use?', '¿Qué contraseña es?'].filter((q) => !sol(q)), [])
  assert.deepEqual(['¿Qué contraseña tienes que cambiar primero?', '¿Qué contraseña es más débil, la de Netflix o la del banco?',
    'Which password do you use more often, the old one or the new one?'].filter((q) => sol(q)), [])
  assert.equal(detectSecret('¿Qué contraseña es más débil, la de Netflix o la del banco?\nLa primera\nLa segunda'), undefined)
  // What detectSecret is for stays: a value after «es» or «:» in a card is still refused.
  assert.equal(detectSecret('La contraseña es Gato2024'), 'una contraseña o código')
  assert.equal(detectSecret('la contraseña es perro'), 'una contraseña o código')
})

test('the readings stay linear on long pastes of asides, devices, bare «clave» with verbs, field lists and long questions', () => {
  const N = 100_000
  const texts = [
    'mi contraseña, que es la de siempre, '.repeat(N / 36), 'contraseña ' + 'en el iPhone15 '.repeat(N / 15), 'la clave la cambié '.repeat(N / 19),
    'usuario: ana\nclave: perro\n'.repeat(N / 26), 'cambié la contraseña a '.repeat(N / 23), 'entra con la contraseña de '.repeat(N / 27),
    'la contraseña del banco y el correo '.repeat(N / 36), 'Faro, mi contraseña del banco, por cierto, '.repeat(N / 43), 'perro es mi contraseña '.repeat(N / 23),
    'guarda en el cofre la contraseña '.repeat(N / 32), '¿La contraseña? '.repeat(N / 16), 'the card PIN is '.repeat(N / 16), 'Gato2024 '.repeat(N / 9) + 'contraseña',
    'con la API key prueba '.repeat(N / 22), 'for the gym password use '.repeat(N / 25), 'Remember my password? It is '.repeat(N / 28),
  ]
  for (const text of texts) {
    const t0 = cpuNow()
    isVaultSecretText(text)
    draftMayHoldSecret(text)
    const ms = cpuNow() - t0
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 24))}…`)
  }
  for (const question of ['¿Qué contraseña ' + 'y '.repeat(N / 2) + 'usas?', 'Which password ' + 'or '.repeat(N / 3) + 'do you use?', '¿Qué contraseña es? '.repeat(N / 19)]) {
    const t0 = cpuNow()
    credentialSolicitation({ question, options: [] })
    secretShapedReply(question.slice(0, 1000), { question })
    const ms = cpuNow() - t0
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${JSON.stringify(question.slice(0, 24))}…`)
  }
})
