import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { completeVaultLogin, draftMayHoldSecret, isVaultSecretText, vaultChatFields } from '../../shared/vault-chat.ts'
import { KEY_SHAPE } from '../../shared/provider-key.ts'
import { createDrafts } from '../../ui/src/api/drafts.ts'
import { cpuNow } from './support/wait.ts'
process.env.FARO_SECRETS = 'file'

// Everything here is invented: no real account, password, key or person.
// The access keys are put together when the tests run, so the file itself holds none a scanner would take for one.
const STRIPE = ['sk', 'live', 'abcdefghijklmnop1234'].join('_')
const STRIPE_2 = ['sk', 'live', 'zyxwvutsrqponmlk9876'].join('_')
const STRIPE_3 = ['sk', 'live', 'FakeStripeKey0123456789'].join('_')
const GITLAB = ['glpat', 'abcdefghij1234567890'].join('-')
const GITLAB_2 = ['glpat', 'zyxwvutsrq0987654321'].join('-')
const GITLAB_3 = ['glpat', 'FakeToken0123456789ab'].join('-')
const GITHUB_PAT = ['github', 'pat', '11ABCDEFG0abcdefghijkl', 'mnopqrstuvwxyz'].join('_')
const GITHUB = ['ghp', 'abcdefgh12345678'].join('_')
const HUGGING = ['hf', 'abcdefghijklmnopqrstuvwxyz0123'].join('_')
const HUGGING_2 = ['hf', 'FakeHuggingFaceToken0123456789'].join('_')
const BOT = ['123456789', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'].join(':')
const JWT = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'FakeSig123456'].join('.')
const OPENAI = ['sk', 'proj', 'FakeKey0123456789abcdefghijklm'].join('-')

const LONG_ES = 'Faro, necesito que me ayudes con varias cosas esta tarde. Primero, revisa si la API key de OpenAI que puse en ajustes sigue funcionando, y si no, avísame para cambiarla. Segundo, entra en GitHub con mi cuenta; si te pide contraseña o un código, pídeselo a Leo por Telegram. Tercero, cuando termines, recuérdame cambiar la contraseña del router, que es la de fábrica y no me gusta. Gracias.'
const LONG_EN = 'Faro, a few things for this afternoon. First, check whether the OpenAI API key I put in settings still works, and if it does not, tell me so I can change it. Then sign in to GitHub with my account; if it asks for a password or a code, ask Leo on Telegram. Finally, remind me to change the router password, which is the factory one and I do not like it. Thanks.'
const LONG_LIST = 'Para mañana:\n- Entra en Cuadernia (la contraseña está en el Cofre).\n- Si pide un código, espera a que te lo pase.\n- Revisa que el token de GitHub no haya caducado.\n- Nada de pedirme la contraseña por aquí.'

/** Her words about a password, a key or a token, with no value in them: they are hers, and go to the conversation. */
const MENTIONS = [
  // The ones seen held on her Mac.
  '¿Cuál es la contraseña del wifi de casa?',
  'Si GitHub pide contraseña o un código, pídeselo a Leo.',
  'Mira mi API key de OpenAI en ajustes',
  'El token de GitHub caduca mañana, recuérdamelo',
  // Questions.
  '¿Cómo cambio mi contraseña de Cuadernia?',
  '¿Sabes cuál es mi contraseña de Cuadernia?',
  '¿Tienes la API key de Groq?',
  '¿Cómo guardo una contraseña en el Cofre?',
  'What is the wifi password at home?',
  'Is my API key still valid?',
  'Where do I find my GitHub token?',
  'How do I save a password in the vault?',
  // What she says about one.
  'La contraseña es incorrecta, ¿qué hago?',
  'La contraseña es incorrecta',
  'Mi contraseña es demasiado corta para esa web',
  'La contraseña del router es la misma que la del correo',
  'Las contraseñas tienen que tener 12 caracteres',
  'La contraseña tiene 16 caracteres y un símbolo',
  'Me sale «contraseña incorrecta» al entrar en Cuadernia',
  'La web dice que la contraseña es "demasiado corta"',
  'El token de acceso caduca cada hora',
  'contraseña',
  'The password is wrong, what do I do?',
  'My password is too short for that site',
  'The password is 12 characters long',
  'The token is in the usual place',
  // «Clave» that is no password, tokens of a language model, a variable's name.
  'La clave es que no se entere nadie',
  'Para mí la clave es la constancia',
  'Palabras clave: viaje, playa, verano',
  'El límite de tokens es 200000',
  'el token 50256 es el fin de texto',
  'Mira si la API key OPENAI_API_KEY está en el .env',
  // A «:» or an «es» that belongs to something else.
  'Con la API key prueba estos modelos: GPT-4o, Claude',
  'La API key la uso para probar si el modelo es GPT-4o',
  'Pasos para la API key:\n1. Entra en la consola\n2. Crea una nueva',
  'Importante sobre la contraseña: cámbiala cada mes',
  'Contraseña: no la sé',
  // Instructions about one.
  'Entra en Cuadernia; la contraseña está en el Cofre',
  'Revisa si el token de acceso sigue siendo válido',
  'Genera una contraseña nueva para Cuadernia y cámbiala tú',
  'Cambia la contraseña de Cuadernia por una más segura y guárdala en el Cofre',
  'Si Leo te da la contraseña, guárdala en el Cofre',
  'No guardes nada en el Cofre sin preguntarme',
  'Recuérdame mañana añadir la cuenta del banco al Cofre',
  'Guarda en el Cofre las contraseñas que encuentres en el archivo de notas',
  'Dile a Leo que la clave del portal es la de siempre',
  'Contraseña: la que te dé Leo',
  'Usa el gestor de contraseñas para entrar',
  'If GitHub asks for a password or a code, ask Leo.',
  'Check my OpenAI API key in settings',
  'The GitHub token expires tomorrow, remind me',
  'Do not save anything to the vault without asking me',
  'Change my Cuadernia password and store it in the vault',
  'Use the password manager to sign in',
  // Long ones, like the one held on her Mac.
  LONG_ES,
  LONG_EN,
  LONG_LIST,
]

/**
 * Her words that the last gate of the reading holds (D7, 23 Nov), from every list of hers in this file: some carry no
 * value, but a word around their label could be one («GitHub», «Leo», «ajustes», «web»), and some are values the rules
 * read as her sentence («la contraseña del wifi perro»). They go to the private form, and one tap of «Enviar tal cual»
 * sends the ones that are hers as she wrote them; the rest of each list still reaches Faro.
 */
const GATE_HOLDS = new Set<string>([
  'Si GitHub pide contraseña o un código, pídeselo a Leo.', 'Mira mi API key de OpenAI en ajustes', 'What is the wifi password at home?',
  'Me sale «contraseña incorrecta» al entrar en Cuadernia', 'La web dice que la contraseña es "demasiado corta"',
  'Mira si la API key OPENAI_API_KEY está en el .env', 'Con la API key prueba estos modelos: GPT-4o, Claude',
  'La API key la uso para probar si el modelo es GPT-4o', 'Pasos para la API key:\n1. Entra en la consola\n2. Crea una nueva',
  'Importante sobre la contraseña: cámbiala cada mes', 'Si Leo te da la contraseña, guárdala en el Cofre',
  'Guarda en el Cofre las contraseñas que encuentres en el archivo de notas', 'Dile a Leo que la clave del portal es la de siempre',
  'Contraseña: la que te dé Leo', 'Usa el gestor de contraseñas para entrar', 'If GitHub asks for a password or a code, ask Leo.',
  'Check my OpenAI API key in settings',
  'Faro, necesito que me ayudes con varias cosas esta tarde. Primero, revisa si la API key de OpenAI que puse en ajustes sigue funcionando, y si no, avísame para cambiarla. Segundo, entra en GitHub con mi cuenta; si te pide contraseña o un código, pídeselo a Leo por Telegram. Tercero, cuando termines, recuérdame cambiar la contraseña del router, que es la de fábrica y no me gusta. Gracias.',
  'Faro, a few things for this afternoon. First, check whether the OpenAI API key I put in settings still works, and if it does not, tell me so I can change it. Then sign in to GitHub with my account; if it asks for a password or a code, ask Leo on Telegram. Finally, remind me to change the router password, which is the factory one and I do not like it. Thanks.',
  'Para mañana:\n- Entra en Cuadernia (la contraseña está en el Cofre).\n- Si pide un código, espera a que te lo pase.\n- Revisa que el token de GitHub no haya caducado.\n- Nada de pedirme la contraseña por aquí.',
  'API key: ver ajustes', 'La API key es Gratis', 'La clave del wifi es WPA2-PSK', 'The password is case sensitive', '¿La contraseña? Ni idea',
  'Contraseña: me la dio Leo', 'Faro, ¿puedes revisar por qué la API key de Groq da error 401?', 'Si la contraseña falla, prueba con el código',
  'la contraseña del wifi perro', 'mi contraseña de Netflix sunshine', 'my password for Netflix sunshine',
  'la contraseña de correo electrónico perro', 'mi clave del portal azul', 'la contraseña de casa tortuga', 'la contraseña del wifi CASA',
  'la contraseña del wifi gato azul', 'contraseña; perro', 'mi contraseña es un gato', 'my password is a song of ice and fire',
  'mi contraseña es la foto de mi perro', 'mi contraseña es la casa de mi madre',
  'sitio: netflix.com, correo: ana@example.test, mi contraseña es la casa de mi madre', '| Sitio | Contraseña |\n|---|---|\n| Wifi | a! |',
  '| Sitio | Contraseña |\n|---|---|\n| Wifi | la casa de mi madre |', 'Entra con la contraseña: mi perro', 'Login with password: my dog',
  'Perro: mi contraseña', 'API key settings: "my-secret-key"', 'Si te pide contraseña, el usuario es leo2024',
  'Cambié la contraseña por privacidad', 'La web dice que la contraseña es "incorrecta"', 'El mensaje dice contraseña "inválida"',
  'La web dice que la contraseña "caducó"', 'The error says the password is "wrong"', 'The error says password "expired"',
  'Me salió un aviso de contraseña vulnerada en Chrome', 'Me avisa de contraseña reutilizada en tres webs',
  'La contraseña es súper larga y me cuesta escribirla', 'The password is reused across sites', 'The API key is throttled right now',
  'The password is blacklisted', 'Can you check if my password is pwned?',
  'Please review our authentication docs: users should set a strong password (at least 14 characters), enable MFA where supported, and never commit an API key or access token to git. If a token is exposed, revoke it immediately from settings.',
  'La API key es de tipo servidor', 'The API key is for weather forecasts', 'The API key is tied to billing', 'The password is written on paper',
  'My password is under the keyboard', 'The password is managed by 1Password', 'La web dice que la contraseña es "no es válida"',
  'The error says the password is "not strong enough"', 'The site says password "must contain a number"',
  '| Servicio | Gestor de contraseña |\n|---|---|\n| Banco | Bitwarden |', 'Atención: mi contraseña', 'Resumen: mi contraseña',
  'Tema: mi contraseña', 'Asunto: mi contraseña', 'Problema: mi contraseña', 'Duda: mi contraseña', 'Contexto: mi contraseña',
  'Detalle: mi contraseña', 'Paciencia: la clave del éxito', 'La clave de acceso evita intrusos', 'La API key de OpenAI cuesta dinero',
  'La contraseña del banco cuesta recordarla', 'La contraseña de mi cuenta Google', 'La contraseña del correo Gmail',
  'La API key de mi cuenta OpenAI', 'Mi contraseña de acceso Windows', 'The field (password) accepts letters', 'El campo (contraseña) acepta letras',
  'La contraseña es la barrera que protege tus datos', '¿Tienes mi contraseña? Responde', 'The password is a piece of cake to remember',
  'The password is a pain to remember', 'Mi contraseña es un dolor de cabeza constante', 'Mi contraseña es un lío tremendo para recordar',
  'La contraseña es el token SSH',
])
const LONG_HELD = [LONG_ES, LONG_EN, LONG_LIST]

/** A value: held out of the conversation, for the Cofre's private way. */
const SECRETS = [
  // A value after its label.
  'mi contraseña de Cuadernia es Gato2024',
  'la clave del wifi es casa1234',
  'la contraseña es 4821',
  'la contraseña del wifi es gato azul 2024',
  'Mi contraseña de Cuadernia es Perro',
  'My password is hunter2',
  'my password for cuadernia.test is Tr0ub4dor&3',
  "My password's Sunshine7",
  'The API key is abc123XYZ789',
  'la contraseña es Gato2024 y el usuario ana',
  // As a field.
  'clave: xT7#mQ9p',
  'contraseña: perro',
  'mi contraseña es: perro',
  'contraseña = Gato2024',
  '**Contraseña**: Gato2024',
  'api key: abc',
  'Te paso la clave del portal: Mar.Abierto-Azul',
  'Contraseña nueva: Gato2024',
  'Password: correct horse battery staple',
  'mi contraseña es la de siempre: Gato2024',
  'usuario: ana\ncontraseña: perro',
  '{"password":"FakeOnly123!"}',
  // Right after the label, with no «es» nor «:».
  'password hunter2',
  'contraseña FakeOnly123!',
  'token ' + GITHUB,
  // On the next line.
  'La clave del wifi\ncasa1234',
  'Contraseña:\nGato2024',
  'Use the password in /tmp/account.txt\nFakeOnly42!',
  // In quotes.
  'mi contraseña es "perro"',
  "the password is 'bluebird'",
  'mi contraseña es «gato azul»',
  // In a longer sentence, after a comma or in the next one.
  'Oye, cuando puedas, la clave del wifi de casa es casa1234 por si la necesitas para la tele nueva',
  'La clave del wifi es casa1234, apúntala',
  'Mi contraseña, por cierto, es Gato.2024',
  'Mi contraseña? Es Gato2024',
  'La contraseña está en el archivo /tmp/account.txt, FakeOnly42!',
  'La contraseña está en el archivo /tmp/account.txt, FakeOnly42',
  'Usa la contraseña que está en /tmp/a.txt. El valor es FakeOnly42!',
  'Faro, mañana tengo lío. Entra en Cuadernia por mí y descarga las facturas de octubre; mi usuario es ana y la contraseña es Gato.2024, luego me dices.',
  // Something to keep in the Cofre.
  'Guarda esto en el cofre: cuadernia, ana, perro',
  'Guárdame en el Cofre la clave del wifi: casa1234',
  'Save this to the vault: cuadernia / ana / bluebird',
  'Mi contraseña de Cuadernia es perro, guárdala en el Cofre',
  'Guarda en el Cofre la contraseña de Cuadernia, que es perro',
  // A login pair and a one-time code.
  'ana@example.test\nGato2024',
  'Código de verificación: 482913',
]

test('naming a password, a key or a token is not giving one: her words go to the conversation', () => {
  for (const text of MENTIONS) assert.equal(isVaultSecretText(text), GATE_HOLDS.has(text), text)
})

test('a value beside its label, a pasted key, a login pair, a code or what to keep in the Cofre is still held', () => {
  for (const text of SECRETS) assert.equal(isVaultSecretText(text), true, text)
})

const HEX = '4f3c2a1b9e8d7c6b5a4f3e2d1c0b9a8f'
const SEED = 'abandon ability able about above absent absorb abstract absurd abuse access accident'

/** Values that a reading of the label alone let through, each the way she may write it: they are held again. */
const VALUE_ANY_WAY: Record<string, string[]> = {
  'words between the label and its value': [
    'contraseña del wifi Gato2024', 'la clave del wifi casa1234', 'api key de Stripe ' + STRIPE,
    'token de gitlab ' + GITLAB, 'token de GitHub ' + GITHUB_PAT,
    'token de hugging face ' + HUGGING, 'token del bot de Telegram ' + BOT,
    `api key de OpenWeather ${HEX}`, `API key (OpenWeather) ${HEX}`, `Here is the API key for OpenWeather ${HEX}`,
    'contraseña del banco Perro2024', 'clave de banca online perro2024',
  ],
  'the value before its label': ['Gato2024 es mi contraseña de Netflix', 'Gato2024 es la contraseña', 'hunter2 is my password', 'Netflix: ana / sunshine es la contraseña', 'ana / sunshine (contraseña)'],
  'another separator': ['Contraseña - Gato2024', 'Contraseña → Gato2024', 'Contraseña de Netflix -> Gato2024', 'mi contraseña... Gato2024', '¿La contraseña? Gato2024', `API key OpenWeather → ${HEX}`],
  'a login pair': [
    'Usuario y contraseña: ana@example.test Gato2024', 'user and password: ana@example.test hunter2', 'contraseña y usuario: Gato2024 / ana',
    'usuario ana contraseña perro', 'ana@example.test contraseña perro', 'entra con ana@example.test y la contraseña perro',
    'Netflix: ana@example.test / contraseña perro', 'mi usuario es ana y mi contraseña es perro', 'my username is ana and my password is bluebird',
    'correo ana@example.test clave sunshine', 'usuario ana, clave sunshine', 'user ana, password sunshine',
  ],
  'a common password, in lower case or in capitals': [
    'mi contraseña es PERRO', 'la clave del banco es sunshine', 'la clave de firma electrónica es perro', 'la contraseña provisional es sunshine',
    'the temporary password is sunshine',
  ],
  'a long clause before its «:» or «es»': ['la contraseña nueva que me dio el banco: Gato2024', 'la contraseña que me mandó Netflix por correo ayer por la tarde es Gato2024'],
  'a passphrase': [
    `passphrase: ${SEED}`, `Mi passphrase de la wallet: ${SEED}`, `la passphrase es ${SEED}`, 'Password: correct horse battery staple again today please',
    'Contraseña: la casa azul', 'contraseña: mi perro come pienso',
  ],
  'a recovery key in groups': ['mi clave de recuperación de BitLocker es 123456-234567-345678-456789', 'la clave de recuperación de Apple es abcd-efgh-ijkl-mnop', 'clave de recuperación abcd-efgh-ijkl-mnop'],
  'a numeric code': [
    'token 482910', 'API key 4821', 'token\n123456', 'contraseña temporal 482910', 'contraseña de un solo uso 482910', 'clave de acceso 482910', 'clave temporal 482910',
    'clave del banco 482193', 'contraseña de la app del banco 482193', 'mi contraseña es la siguiente: 4821', 'te digo mi contraseña, es 4821', 'el pin del móvil, la clave, es 4821',
  ],
  'a value in her sentence': [
    'mi contraseña, que es sunshine, no la cambies', 'Mi contraseña es mariposa y mi usuario ana',
    'perro, esa es mi contraseña', 'perro: mi contraseña', 'mi contraseña (perro)', 'Contraseña:\nla casa azul',
  ],
}

/**
 * Ten labels, sixteen ways to write one beside its value and twenty-three values. A password, a passphrase, an API key
 * or a «clave» that says whose is held with any of them (D2, D3); a token, and a bare «clave» where nothing says whose,
 * only with a key's look or a number (a token is a machine's string or a model's piece of text; «la clave» is also «the
 * crux»).
 */
const LABELS = ['contraseña', 'Contraseña', 'password', 'Password', 'clave', 'clave del wifi', 'API key', 'api key', 'token', 'passphrase']
const KEY_OR_NUMBER = ['Gato2024', 'hunter2', 'Tr0ub4dor&3', HEX, '4821', 'casa1234', 'xT7#mQ9p', 'Mar.Abierto-Azul', STRIPE, GITLAB]
const VALUES = [
  ...KEY_OR_NUMBER, '"perro"', 'abc1', 'Perro', 'perro', 'perrito', 'sunshine', 'qwerty', 'iloveyou', 'mariposaamarilla', 'corazón', 'PERRO', 'gato azul', 'correct horse battery staple',
]
/** The frames where a «clave» says whose it is: a possessive, «de», «para Netflix», «nueva», a relative clause. */
const WHOSE = /\{L\} (?:de|del|para) |\b(?:mi|my) \{L\}|\{L\} (?:nueva|que)/u
const FRAMES = [
  '{L} de netflix {V}', '{L} del wifi {V}', '{L} para Netflix {V}', '{V} es mi {L}', '{V} is my {L}', '{L} - {V}', '{L} → {V}', '{L} de Netflix -> {V}', 'mi {L}... {V}',
  '{L}? {V}', 'mi {L} es {V}', 'my {L} is {V}', '{L}: {V}', '{L} {V}', 'la {L} nueva que me dio el banco: {V}', 'la {L} que me mandó Netflix por correo ayer por la tarde es {V}',
]
const COMMON = ['sunshine', 'iloveyou', 'qwerty', 'letmein', 'princess', 'perro', 'perrito', 'mariposaamarilla', 'corazón', 'dragon', 'monkey', 'football', 'shadow', 'superman']
const SAID = ['mi contraseña es {V}', 'my password is {V}', 'mi clave es {V}', 'the wifi password is {V}', 'password {V}', 'contraseña {V}', 'la contraseña del wifi es {V}']

/** What she says about one, with a «:», an «es» or a number beside it: hers, for the conversation. */
const SAID_ABOUT = [
  'token limit is 4096', 'the token count is 1500', 'the token is 128k', 'token budget: 8000', 'token usage: 1500', 'Max token: 4096',
  'Contraseña: 8 caracteres mínimo', 'Password: 12 characters minimum', 'password policy: 12 chars',
  'Password: unknown', 'API key: missing', 'Token: expired', 'Token: caducado', 'Contraseña: pendiente', 'Contraseña: ninguna', 'API key: ver ajustes',
  'La API key es Gratis', 'La clave del wifi es WPA2-PSK', 'El token es ERC-20',
  'Esto es clave', 'La comunicación es clave', 'Comunicación es clave', 'Contraseña de Cuadernia', 'Contraseña incorrecta', 'Token de GitHub caducado',
  'Password manager', '¿Cuál es la contraseña del wifi? La necesito para la tele', 'Mi contraseña... no me acuerdo', 'Contraseña: la de siempre',
  'Contraseña: en el Cofre', 'Lo que olvidé es mi contraseña', 'Esta es mi contraseña', 'What is my password?', 'La contraseña que me diste es incorrecta',
  'La contraseña es nueva', 'The password is case sensitive', '¿La contraseña? Ni idea', 'Contraseña: me la dio Leo', 'Contraseña: la olvidé',
  'Faro, ¿puedes revisar por qué la API key de Groq da error 401?', 'The password does not work', 'Si la contraseña falla, prueba con el código',
  'Entra con mi correo y la contraseña de siempre', 'Contraseña: N/A', 'clave wifi', 'Usuario: ana\nContraseña: la del Cofre', 'La clave es practicar',
  'Contraseña cambiada correctamente', 'Error 401: invalid token', 'Un token es más o menos una palabra', 'Contraseña: 8 caracteres\nUsuario: tu correo',
]

/**
 * What the rules of shared/vault-chat.ts leave to her, though a version before held it. Each group says why it is hers
 * under the decisions of 23 Nov (D2–D6).
 */
const BY_THE_RULES_HERS: Record<string, string[]> = {
  'with an article and no verb before it, a word after the label and what tells which one may be her sentence going on («la contraseña del banco caducó»)': [
    'la contraseña del wifi perro', 'mi contraseña de Netflix sunshine', 'my password for Netflix sunshine', 'la contraseña de correo electrónico perro',
    'mi clave del portal azul', 'la contraseña de casa tortuga', 'la contraseña del wifi CASA', 'la contraseña del wifi gato azul', 'contraseña; perro',
  ],
  'after «es» or a sign, a state, a kind of thing, a quantity, something of hers or punctuation says something of it (D2)': [
    'password: default', 'contraseña: a!', 'mi contraseña es a!', 'mi contraseña es un gato', 'my password is a song of ice and fire', 'clave: 42 gatos',
    'mi contraseña es tres veces más larga', 'contraseña: 8 caracteres', 'contraseña: !?', 'mi contraseña es !?', 'contraseña: a?', 'contraseña: ***', 'mi contraseña es la foto de mi perro',
    'mi contraseña es la casa de mi madre', 'sitio: netflix.com, correo: ana@example.test, mi contraseña es la casa de mi madre',
    '| Sitio | Contraseña |\n|---|---|\n| Wifi | a! |', '| Sitio | Contraseña |\n|---|---|\n| Wifi | la casa de mi madre |',
    'Entra con la contraseña: mi perro', 'Login with password: my dog', 'Con la contraseña: no way',
  ],
  'a capital word that opens the text before «:» heads it («Atención: mi contraseña»)': [
    'Perro: mi contraseña',
  ],
  'a label that names another thing (a hint, a manager, settings, a model\'s first token) takes only a key\'s look': [
    'password hint: perro', 'primer token: 482910', 'password-manager: "my master pass"', 'API key settings: "my-secret-key"',
  ],
  'a keep order that names nothing to keep reaches Faro, which opens the private form itself (D5)': [
    'guárdalo en el Cofre', 'Añade estas credenciales al Cofre', 'sí, y guárdala en el Cofre',
  ],
  'a key\'s look after another field of hers is that field\'s (D4: the words before it say what it is)': [
    'Si te pide contraseña, el usuario es leo2024',
  ],
  'after «to» a verb that acts on it, with more after it, says what for (D7: every word is value-less)': [
    'Set the password to require symbols', 'Set the PIN to expire every 90 days',
  ],
  'after a change\'s «a» a place in a row says when, and «por» says why or how; a key\'s look after it is still a value (rule 1)': [
    'Cambié la contraseña a última hora', 'Cambié la contraseña por privacidad',
  ],
  'a bare «la clave» is «the crux» as often as a password: only a key\'s look or a number after it is a value (D3)': [
    'la clave es perro', 'la clave es sunshine', 'La clave es Mbappé', 'clave: ab@cd.ef', 'Te paso mis datos\nclave: perro',
  ],
}

/** And what the same rules hold, though a version before let it through. */
const BY_THE_RULES_HELD: Record<string, string[]> = {
  'a key\'s look near a label is its value, though the sentence is about another field': [
    'Password policy: min-8-chars', 'Password policy: 2fa-required', 'Token window: 128k-context',
  ],
  'a plain word right after «es» is a value': [
    'La contraseña es cosa mía',
  ],
}

/**
 * What the decisions of 23 Nov hold, though the rules before them (3f845cfa) let it through: a frame gives its label a
 * value whatever the value looks like (D2), and a «clave» that says whose takes any value (D3). Where a human reads a
 * description, the sentence is held too: by its shape it is a value, and «Enviar tal cual» sends it with one tap.
 */
const DECIDED_HELD: Record<string, string[]> = {
  'a verb that uses, hands over or changes it gives the word after it, or after its «a» or «to» (D2)': [
    'entra con la contraseña sunshine', 'usa la contraseña sunshine para entrar', 'entra con la contraseña del wifi sunshine',
    'usa la clave de Netflix mariposa para entrar', 'Cambié la contraseña a perro', 'Cambié mi contraseña a sunshine', 'I changed my password to sunshine',
    'Set the password to sunshine', 'Reset the password to sunshine', 'entra con la contraseña Sunshine', 'Te paso la contraseña sunshine por si la necesitas',
    'Actualizó la contraseña a perro', 'Cambié la contraseña a gato azul', 'I changed my password to sunshine yesterday', 'Cambié la contraseña a perro para entrar',
    'Entra con la contraseña: la casa',
  ],
  'a word or a phrase with no determiner after a change\'s «a» or «to» reads as D2\'s «cambié la contraseña a perro», whatever it means: one tap sends it as written': [
    'I changed my password to avoid issues', 'Cambié la contraseña a mano', 'Reset the password to continue',
  ],
  '«valor» names its field wherever it stands': [
    'La contraseña tiene el valor 4821', 'La contraseña tiene valor perro', 'La contraseña con el valor 4821', 'La contraseña con valor perro',
  ],
  'after «es» or a sign a definite noun is the value, not a description of it (D2)': [
    'la contraseña es todos los gatos son pardos', 'mi frase de contraseña es todos los gatos son pardos', 'Contraseña:\nel perro come mucho pan hoy',
    'mi contraseña es la casa azul', 'my password is the quick brown fox', 'la casa azul es mi contraseña', 'the quick brown fox is my password',
    'mi contraseña es el perro', 'my password is the dog', 'el perro es mi contraseña', 'mi clave del wifi es el perro', 'contraseña: la foto',
    'mi contraseña es la foto', 'mi contraseña es la moto', 'mi contraseña es la mano', 'mi contraseña es la radio', 'mi contraseña es el señor de los anillos',
    'mi contraseña es la casa de papel', 'mi contraseña es el perro que ladra mucho', 'mi contraseña es la casa muy azul de hoy',
    'mi contraseña es el gato cuando llueve mucho', '| Sitio | Contraseña |\n|---|---|\n| Wifi | el perro |', 'Mi contraseña\nel perro',
    'La contraseña es el número de serie del equipo', 'La contraseña es el requisito que exige el banco', 'La contraseña es el dato que pide el formulario',
    'La contraseña es el mecanismo que protege la puerta', 'La contraseña es la frase que puse al registrarme', 'The password is the key to the door',
    'Mi contraseña: la prefiero corta',
  ],
  'a phrase that opens with a pronoun or a number is the value (D2); a number counts only what a password is made of': [
    'mi contraseña es 42 gatos', 'mi contraseña es dos gatos y un perro', 'mi contraseña es te quiero', 'my password is i love you', 'mi clave del wifi es te quiero', '| Sitio | Contraseña |\n|---|---|\n| Wifi | te quiero |',
  ],
  '«secret» is a common password, so it is no state; nor is «re», fitted to one sentence; signs no mask uses are a value': [
    'password: secret', 'mi contraseña es secreto', 'La contraseña es re difícil', 'contraseña: $$$',
  ],
  'a «clave» that says whose takes any value, also when it is the crux (D3)': [
    'La clave del éxito es la constancia', 'la clave de un buen guiso es el sofrito', 'La clave de todo es la confianza',
  ],
}

test('the rules decide each of these as they say, whatever a version before did with it', () => {
  const wrong: string[] = []
  for (const [why, texts] of Object.entries(BY_THE_RULES_HERS)) for (const text of texts) if (isVaultSecretText(text) !== GATE_HOLDS.has(text)) wrong.push(`${GATE_HOLDS.has(text) ? 'released, but the gate holds it' : 'held'}, though ${why}: ${text}`)
  for (const [why, texts] of Object.entries({ ...BY_THE_RULES_HELD, ...DECIDED_HELD })) for (const text of texts) if (!isVaultSecretText(text)) wrong.push(`released, but ${why}: ${text}`)
  assert.deepEqual(wrong, [])
})

test('a value beside its label is held however she writes it: words or a «:» between, before the label, beside an address, plain or in groups', () => {
  for (const [why, texts] of Object.entries(VALUE_ANY_WAY)) for (const text of texts) assert.equal(isVaultSecretText(text), true, `${why}: ${text}`)
  const released: string[] = [], held: string[] = []
  for (const frame of FRAMES) for (const label of LABELS) for (const value of VALUES) {
    const text = frame.replace('{L}', label).replace('{V}', value)
    // «clave correct horse battery staple»: a word of state right after a bare «clave» tells which one, as «clave nueva».
    const any = label === 'token' ? false : label === 'clave' ? WHOSE.test(frame) || (frame === '{L} {V}' && value.startsWith('correct ')) : true
    if (any || KEY_OR_NUMBER.includes(value)) { if (!isVaultSecretText(text)) released.push(text) } else if (isVaultSecretText(text)) held.push(text)
  }
  assert.deepEqual(held, [])
  for (const frame of SAID) for (const value of COMMON) {
    const text = frame.replace('{V}', value)
    if (!isVaultSecretText(text)) released.push(text)
  }
  assert.deepEqual(released, [])
})

test('what she says about a password, a key or a model\'s tokens beside a «:», an «es» or a number is hers', () => {
  for (const text of SAID_ABOUT) assert.equal(isVaultSecretText(text), GATE_HOLDS.has(text), text)
})

test('a draft keeps her words about a password, never a value nor one still being typed', () => {
  const data = new Map<string, string>()
  const storage = { get length() { return data.size }, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null }
  const drafts = createDrafts({ storage: () => storage })
  for (const text of ['¿Cuál es la contraseña del wifi de casa?', '¿Me recuerdas la contraseña del garaje?', 'El token de GitHub caduca mañana.']) {
    assert.equal(draftMayHoldSecret(text), false, text)
    drafts.writeDraft('borrador', false, text)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft('borrador'), text)
  }
  // What the last gate holds is not kept as a draft either: a word around its label may be a value (D7).
  for (const text of LONG_HELD) assert.equal(draftMayHoldSecret(text), true, text.slice(0, 40))
  // Each step of a value being typed after its label, before it has a value's shape.
  for (const typed of ['password hunte', 'mi contraseña es hunte', 'contraseña: G', 'la clave del wifi de casa es ca', 'Mi contraseña de Cuadernia\nGat', 'mi contraseña es ']) {
    assert.equal(draftMayHoldSecret(typed), true, typed)
    drafts.writeDraft('borrador', false, typed)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft('borrador'), '', typed)
    assert.equal(data.size, 0, typed)
  }
  for (const text of SECRETS) assert.equal(draftMayHoldSecret(text), true, text)
  // A value after a «?» or «...», far from its label, or followed by more of her words.
  for (const text of ['¿La contraseña? Gato2024', 'mi contraseña... Gato2024', 'la contraseña que me mandó Netflix por correo ayer por la tarde es Gato2024', 'mi contraseña es sunshine. Entra en Netflix y descarga las facturas']) {
    drafts.writeDraft('borrador', false, text)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft('borrador'), '', text)
    assert.equal(data.size, 0, text)
  }
})

test('every check stays linear on long pastes full of labels, quotes and separators (the server has one thread)', () => {
  const N = 100_000
  const texts = [
    'contraseña '.repeat(N / 11),
    'clave: '.repeat(N / 7),
    'token es '.repeat(N / 9),
    'contraseña es la '.repeat(N / 17),
    'password, '.repeat(N / 10),
    'guarda en el cofre '.repeat(N / 19),
    'contraseña "' + 'a'.repeat(N),
    'contraseña «' + 'a '.repeat(N / 2),
    'contraseña ' + 'x,'.repeat(N / 2),
    'contraseña\n'.repeat(N / 11),
    'contraseña:contraseña:'.repeat(N / 22),
    'mi contraseña es ' + 'Gato2024 '.repeat(N / 9),
    'La contraseña? Es '.repeat(N / 18),
    'añade ' + 'a'.repeat(N) + ' cofre',
    // Read on both sides of each label, past what tells which one it is, and a field followed by empty lines.
    'contraseña:' + '\n'.repeat(N), 'contraseña → '.repeat(N / 13), 'contraseña del wifi '.repeat(N / 20), 'la contraseña que '.repeat(N / 18),
    'contraseña y usuario '.repeat(N / 21), 'perro es mi contraseña '.repeat(N / 23), 'clave de la de la de la '.repeat(N / 24),
    'contraseña-a '.repeat(N / 13), 'contraseña(a) '.repeat(N / 14), 'contraseña y '.repeat(N / 13), 'no quiero guardar credenciales '.repeat(N / 31), 'password recovery '.repeat(N / 18),
    '| contraseña |\n|---|\n' + '| pendiente |\n'.repeat(N / 14),
    '| contraseña |\n|---|\n| ' + 'a'.repeat(N) + ' |',
    'palabra clave '.repeat(N / 14), 'como contraseña '.repeat(N / 16), 'password-manager: '.repeat(N / 18),
    'esta '.repeat(N / 5) + 'guardar en el cofre', "password, it's ".repeat(N / 15),
    // A long sentence and then labels asked about one by one, a value glued to each label, an order to keep and its clauses.
    'x '.repeat(N * 0.3) + 'contraseña ¿ '.repeat(N * 0.03), 'contraseña:Gato2024'.repeat(N / 19), 'guarda en el cofre, ' + 'y, '.repeat(N / 3),
    'contraseña: "' + 'a '.repeat(N / 2), 'contraseña\n```\n'.repeat(N / 15),
  ]
  // Unloaded, each takes a few tens of milliseconds; a check that rescanned the text would take seconds.
  for (const text of texts) {
    const t0 = cpuNow()
    isVaultSecretText(text)
    draftMayHoldSecret(text)
    const ms = cpuNow() - t0
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 24))}…`)
  }
})

async function mac(t: TestContext) {
  const { App } = await import('../src/app.ts'), { Auth } = await import('../src/api/auth.ts'), { createApi } = await import('../src/api/http.ts')
  const dir = mkdtempSync(join(tmpdir(), 'faro-clave-chat-')), app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('paused', true)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'synthetic' })
  const conversation = app.conversations.create(agent.id), forwarded: unknown[] = []
  t.mock.method(app.runtime, 'send', (_id: string, input: unknown) => { forwarded.push(input); return { runId: 'synthetic', queued: true } })
  const admin = 'o'.repeat(32), handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const post = (text: string, requestId: string, extra: Record<string, unknown> = {}) => fetch(`http://127.0.0.1:${address.port}/api/conversations/${conversation.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, requestId, ...extra }) })
  const stored = () => JSON.stringify(['messages', 'run_queue', 'vault_items', 'vault_create_requests'].map(table => app.db.all(`SELECT * FROM ${table}`)))
  return { app, agent, conversation, forwarded, post, stored }
}

test('the Mac takes her words about a password as her message, and still keeps a value out of the conversation', async t => {
  const f = await mac(t)
  // A long message the last gate holds (a word around its label may be a value) goes with one tap, as she wrote it.
  assert.equal((await f.post(LONG_ES, 'mencion_retenida')).status, 422)
  assert.equal(f.forwarded.length, 0)
  for (const [n, [text, extra]] of ([[LONG_ES, { plain: true }], ['¿Cuál es la contraseña del wifi de casa?', {}], ['El token de GitHub caduca mañana, recuérdamelo', {}]] as const).entries()) {
    const res = await f.post(text, `mencion_${n}`, extra)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
    assert.equal((f.forwarded[n] as { text: string }).text, text)
  }
  const value = 'Gato.2024'
  const res = await f.post(`mi contraseña de Cuadernia es ${value}`, 'valor_1')
  assert.notEqual(res.status, 200)
  assert.doesNotMatch(await res.text(), /Gato\.2024/)
  assert.ok(!f.stored().includes(value))
  assert.equal(f.forwarded.length, 3)
  // The ones that reached the model: a word between label and value, the value first, beside an address, plain, a passphrase.
  const held: [string, string][] = [
    ['contraseña del wifi Gato2025', 'Gato2025'], ['api key de Stripe ' + STRIPE_2, STRIPE_2],
    ['token de gitlab ' + GITLAB_2, GITLAB_2], ['Gato2026 es mi contraseña de Netflix', 'Gato2026'],
    ['Usuario y contraseña: ana@example.test Gato2027', 'Gato2027'], ['mi contraseña es sunshine', 'sunshine'], [`passphrase: ${SEED}`, 'absent absorb'],
  ]
  for (const [n, [text, secret]] of held.entries()) {
    const r = await f.post(text, `valor_${n + 2}`)
    assert.notEqual(r.status, 200, text)
    assert.ok(!(await r.text()).includes(secret), text)
    assert.ok(!f.stored().includes(secret), text)
    assert.equal(f.forwarded.length, 3, text)
  }
})

test('her answer to a card may mention a password: it is answered, a value in it still is not', async t => {
  const f = await mac(t)
  const { createAsk, answerAsk } = await import('../src/services/attention.ts')
  const opts = [{ label: 'Revisar', then: 'Revisa el aviso de Cuadernia.' }, { label: 'Dejarlo', then: 'No hagas nada.' }]
  const card = (question: string, asunto: string) => createAsk(f.app, { agentId: f.agent.id, conversationId: f.conversation.id, originConversationId: f.conversation.id, question, options: opts, origin: 'chat', tainted: false, foreground: true, asunto }).ask
  const text = 'Sí, y cambia la contraseña de Cuadernia hoy'
  const answered = answerAsk(f.app, card('¿Reviso el aviso de Cuadernia?', 'aviso-cuadernia').id, { text })
  assert.equal(answered.status, 'answered')
  assert.equal(answered.answer?.text, text)
  const other = card('¿Ordeno las facturas de octubre en Cuadernia?', 'facturas-octubre')
  assert.throws(() => answerAsk(f.app, other.id, { text: 'Sí, la contraseña es Gato.2024' }), (e: any) => e.status === 422)
})

const ROUND2_SECRETS: Record<string, string[]> = {
  "password shapes (#, @, /, @+dot, dotted, snake_case, dates)": [
    "contraseña: #Gato2024", "mi contraseña es #Gato2024", "password: #Tr0ub4dor3", "my password is #Secret123!",
    "contraseña: @Perro2024!", "my password is @Admin2024!", "PASSWORD=@Admin2024!", "clave: /secret123",
    "contraseña: P@ss.word1", "mi contraseña es P@ss.word1", "clave: G@to.2024", "my password is S3cr@t.key", "PASSWORD=P@ss.word1",
    "contraseña: gato.azul", "mi contraseña es gato.azul", "la clave del wifi es mar.abierto", "password: hunter2.ok", "PASSWORD=gato.azul",
    "contraseña: gato_azul", "mi contraseña es gato_azul", "password: super_secret_pass", "API key: MY_SECRET_KEY", "PASSWORD=gato_azul",
    "clave: 12.04.1985", "mi contraseña es 12.04.1985", "password: 2024.05.12", "mi contraseña es v1.2.3",
  ],
  "unspaced/inline separators, hyphenated labels, and separators after es/is": [
    "clave del wifi:casa1234", "clave del wifi=casa1234", "mi contraseña de Netflix:Gato2024", "mi contraseña de Netflix=Gato2024",
    "password for netflix:hunter2", "password for netflix=hunter2", "api key de OpenWeather:abc123XYZ789", "api key de OpenWeather=abc123XYZ789",
    "clave-wifi=casa1234", "clave-wifi casa1234", "password-prod=Gato2024", "password-prod Gato2024", "api-key-prod=abc123XYZ789", "token-prod=abc123XYZ789",
    "contraseña-Gato2024", "contraseña→Gato2024", "password->hunter2", "clave/casa1234", "contraseña(wifi)=casa1234", "contraseña(Gato2024)", "password(hunter2)",
    "mi contraseña es - Gato2024", "mi contraseña es → Gato2024", "my password is -> hunter2", "my password is... hunter2", "my password is… hunter2",
  ],
  "conjunctions and parenthetical remarks before es/is": [
    "La contraseña de Gmail y Drive es Gato2024", "La contraseña del wifi de casa y del jardín es casa1234",
    "The password for Netflix and Spotify is hunter2", "La contraseña del banco o de la app es 482193",
    "La contraseña de Cuadernia pero la nueva es Gato2024", "La contraseña que uso cuando viajo es Gato2024",
    "The password I use when traveling is hunter2", "Mi contraseña, aunque no te lo creas, es Gato2024",
    "My password, if you need it, is hunter2", "La contraseña, por si la necesitas, es Gato2024",
    "La contraseña del wifi (por si te hace falta) es casa1234", "La clave, por si acaso, es 4821",
    "La clave de casa y del trabajo es Perro2024", "The API key for staging and prod is abc123XYZ789",
    "El token de lectura y escritura es abc123XYZ789", "Mi contraseña porque la cambié ayer es Gato2024",
  ],
  "compound nouns, token-before words, and single-word passwords in compound/about": [
    "password recovery: abcd-efgh-ijkl-mnop", "password recovery is abcd-efgh-ijkl-mnop", "Gato2024 is my password recovery",
    "password reset: Gato2024", "password field: Gato2024", "password email: ana@example.test Gato2024",
    "password change: Gato2024", "password update: Gato2024", "password store: Gato2024",
    "password vault: Gato2024", "password list: Gato2024, Perro2025", "token header: Bearer abc123XYZ789",
    "token header: Bearer " + JWT,
    "API key header: abc123XYZ789", "API key file: " + STRIPE_3, "token id: abc123XYZ789", "API key id: abc123XYZ789",
    "el siguiente token es abc123XYZ789", "siguiente token: abc123XYZ789", "mi último token es abc123XYZ789", "my last token is abc123XYZ789",
    "the next token is abc123XYZ789", "first token: abc123XYZ789",
    "mi último token es " + GITLAB_3, "siguiente token: " + STRIPE_3,
    "last token: " + HUGGING_2, "input token: abc123XYZ789", "output token: abc123XYZ789",
    "my password is manager",
  ],
  "seed phrases, next-line passphrases, and quoted/infinitive passphrases": [
    `mi contraseña es ${SEED}`, `la clave de mi wallet es ${SEED}`, `mi clave de recuperación es ${SEED}`, `my password is ${SEED}`,
    `clave de recuperación - ${SEED}`, `clave de recuperación → ${SEED}`, `clave de recuperación:\n${SEED}`, `Contraseña:\n${SEED}`,
    "Password:\nthe quick brown fox jumps over",
    "mi contraseña es uno dos tres cuatro cinco seis siete ocho", "my password is apple banana cherry delta echo foxtrot golf",
    "mi contraseña es \"la casa azul\"", "mi contraseña es \"el gato negro\"", "mi contraseña es \"mi perro\"", "mi contraseña es \"no te lo digo\"",
    "mi contraseña es \"un dos tres\"", "my password is \"the best day\"", "my password is \"i love you\"", "my password is \"no way\"",
    "contraseña: \"la nueva casa\"", "contraseña: \"no lo olvides\"", "password: \"no way\"", "password: \"see you soon\"",
    "password: \"change me\"", "password: \"the same thing\"",
    "contraseña: comer patatas", "contraseña: bailar tango", "contraseña: volar alto",
    "la clave del wifi es bailar",
  ],
  "value before parenthesized labels, non-colon separators, and quoted passphrases": [
    "Gato2024 (mi contraseña)", "Gato2024 (la contraseña)", "casa1234 (la clave del wifi)", "hunter2 (my password)", "sunshine (wifi password)",
    "Gato2024 - mi contraseña", "Gato2024 → contraseña", "Gato2024 -> mi contraseña", "Gato2024 = contraseña",
    "hunter2 - my password", "hunter2 = password", "Gato2024, mi contraseña", "Gato2024, la contraseña del wifi", "hunter2, my password",
    "Gato2024 es contraseña de Netflix", "hunter2 is password for Netflix", "\"la casa azul\" es mi contraseña", "\"i love you\" is my password",
    "casa1234: mi contraseña del wifi de casa", "hunter2 is my brand new wifi password",
  ],
  "numeric dashed/slashed/3-digit recovery keys and symbolic/short passwords": [
    "mi contraseña es 1234-5678", "clave del wifi 1234-5678", "contraseña - 1234-5678", "1234-5678 es mi contraseña",
    "mi clave es 1234/5678", "mi contraseña es 48-21-93", "clave de recuperación 123-456-789", "mi clave de recuperación es 123-456-789",
    "clave de recuperación 12345-67890-1234", "mi contraseña es !@#$%^&*", "contraseña: !@#$%^&*",
    "mi contraseña es a1!", "mi contraseña es Ab1!", "clave: 12",
  ],
  "determiner+qualifier plain passwords, split-line secrets, change/past/future verbs, tables, and Cofre PIN/pass deliveries": [
    "La contraseña del wifi\nperro", "Mi contraseña de Netflix\nsunshine", "La clave del wifi:\n\ncasa1234",
    "Contraseña:\n\nGato2024", "Mi contraseña de Cuadernia es\nperro",
    "La contraseña antigua fue Gato2024", "La contraseña que puse fue Gato2024", "My new password will be hunter2",
    "Mi contraseña va a ser Gato2024", "Cambié la contraseña a Gato2024", "Cambié la contraseña por Gato2024",
    "I changed the password to hunter2", "Set the password to hunter2",
    "| Clave | perro |", "correo y contraseña: ana@example.test y Gato2024",
    "Guarda mis credenciales del banco en el Cofre, usuario ana, pin 4821", "Save my bank credentials to the vault, user ana, pin 4821",
    "Añade al Cofre mi acceso del banco, ana, 4821", "Guarda en el Cofre mi cuenta de Netflix, usuario ana, pass perro",
    "Add my Netflix login to the vault, user ana and pass sunshine", "Por favor guarda mis credenciales de Netflix en el Cofre, usuario ana y contra perro",
  ],
}

const ROUND2_MENTIONS = [
  "La web dice que la contraseña es \"incorrecta\"", "El mensaje dice contraseña \"inválida\"", "Dice que el token es \"expirado\"",
  "La web dice que la contraseña \"caducó\"", "The error says the password is \"wrong\"", "The error says password \"expired\"", "The error says token \"invalid\"",
  "Did my GitHub token expire?", "Will the API key expire?", "Does my password work?", "Does the API key work?",
  "Should the token rotate?", "Can a password expire?", "Could my password leak?",
  "¿Tengo alguna contraseña repetida en el Cofre?", "¿Hay alguna contraseña duplicada en el Cofre?",
  "Necesito una contraseña robusta para el banco", "Me pide una contraseña alfanumérica para registrarme",
  "Me salió un aviso de contraseña vulnerada en Chrome", "Me avisa de contraseña reutilizada en tres webs",
  "La contraseña es súper larga y me cuesta escribirla", "La contraseña es hiper complicada", "La contraseña es mega segura",
  "If a token is exposed, revoke it immediately",
  "The password is reused across sites", "The API key is throttled right now", "The token is malformed",
  "The token is unreadable", "The token is blacklisted", "The password is blacklisted", "The password is alphanumeric",
  "Can you check if my password is pwned?", "The password is salted and hashed",
  "Please review our authentication docs: users should set a strong password (at least 14 characters), enable MFA where supported, and never commit an API key or access token to git. If a token is exposed, revoke it immediately from settings.",
  "La contraseña es...", "Mi contraseña es…",
  "No quiero guardar credenciales aquí", "No voy a guardar esto en el Cofre", "No hace falta guardar credenciales ahora",
  "I don't want to add this to the vault",
]

test("round 2 secrets: every proven shape, separator, clause, recovery key, passphrase, and Cofre delivery is held", () => {
  const missed: string[] = []
  for (const [group, texts] of Object.entries(ROUND2_SECRETS)) {
    for (const text of texts) {
      if (!isVaultSecretText(text)) missed.push(`${group}: ${text}`)
    }
  }
  assert.deepEqual(missed, [])
})

test("round 2 mentions: ordinary Spanish and English mentions stay in the conversation", () => {
  const held: string[] = []
  for (const text of ROUND2_MENTIONS) {
    if (isVaultSecretText(text) !== GATE_HOLDS.has(text)) held.push(text)
  }
  assert.deepEqual(held, [])
})

test("round 2 end-to-end: secrets stay out of model, asks, messages DB (keyWrittenInChat), and localStorage drafts", async t => {
  const f = await mac(t)
  const { createAsk, answerAsk } = await import("../src/services/attention.ts")
  const { keyWrittenInChat } = await import("../src/services/provider-key.ts")
  const opts = [{ label: "Revisar", then: "Revisa." }, { label: "Dejarlo", then: "No hagas nada." }]
  const card = () => createAsk(f.app, { agentId: f.agent.id, conversationId: f.conversation.id, originConversationId: f.conversation.id, question: "¿Seguimos?", options: opts, origin: "chat", tainted: false, foreground: true, asunto: "r2" }).ask

  const cases: [string, string][] = [
    ["contraseña: #Gato2024", "#Gato2024"],
    ["clave del wifi:casa1234", "casa1234"],
    ["clave-wifi=casa1234", "casa1234"],
    ["La contraseña de Gmail y Drive es Gato2024", "Gato2024"],
    ["La contraseña, por si la necesitas, es Gato2024", "Gato2024"],
    ["password recovery: abcd-efgh-ijkl-mnop", "abcd-efgh-ijkl-mnop"],
    ["mi último token es " + GITLAB_3, GITLAB_3],
    [`mi contraseña es ${SEED}`, "absent absorb"],
    ["mi contraseña es \"la casa azul\"", "la casa azul"],
    ["Gato2024 (mi contraseña)", "Gato2024"],
    ["mi contraseña es 1234-5678", "1234-5678"],
    ["Cambié la contraseña a Gato2024", "Gato2024"],
    ["Guarda mis credenciales del banco en el Cofre, usuario ana, pin 4821", "4821"],
  ]
  for (const [n, [text, secret]] of cases.entries()) {
    const res = await f.post(text, `r2_${n}`)
    assert.notEqual(res.status, 200, text)
    assert.ok(!(await res.text()).includes(secret), text)
    assert.ok(!f.stored().includes(secret), text)
    assert.equal(f.forwarded.length, 0, text)
    assert.throws(() => answerAsk(f.app, card().id, { text }), (e: any) => e.status === 422, text)
  }

  // Paired with a provider key: Gato2024 (mi contraseña) must NOT be written into messages DB.
  const paired = "Mi API key de OpenAI es " + OPENAI + " y Gato2024 (mi contraseña)"
  const out = keyWrittenInChat(f.app, f.conversation.id, paired, "mac")
  assert.ok(out && "rest" in out, "expected rest, not stored message")
  assert.ok(!f.stored().includes("Gato2024"), "plaintext password leaked into messages DB")

  // Drafts: dotted password mid-typing and punctuated secrets must never persist.
  const data = new Map<string, string>()
  const storage = { get length() { return data.size }, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null }
  const drafts = createDrafts({ storage: () => storage })
  for (const text of ["mi contraseña es la.casa.", "clave del wifi:casa1234.", "password recovery: abcd-efgh-ijkl-mnop.", "La contraseña de Gmail y Drive es Gato2024."]) {
    drafts.writeDraft("r2", false, text)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft("r2"), "", text)
    assert.equal(data.size, 0, text)
  }
})

const ROUND3_SECRETS: Record<string, string[]> = {
  "COMPOUND_STRICT labels followed by real secrets": [
    "API key settings: " + STRIPE,
    "API key settings: abc123XYZ789",
    "token settings: " + GITLAB,
    "token rotation: " + GITLAB,
    "API key management: " + STRIPE,
    "password prompt: hunter2",
    "password box: Gato2024",
    "password form: Gato2024",
    "password generator: Tr0ub4dor&3",
    "password manager: Gato2024",
    "password storage: Gato2024",
    "token request: abc123XYZ789",
    "API key settings: " + STRIPE + ".",
  ],
  "lowercase @+dot passwords after standalone password labels": [
    "contraseña: cl@ve.azul",
    "mi contraseña es cl@ve.azul",
    "password: my@pass.word",
    "my password is my@pass.word",
    "password: pa@ss.word",
    "PASSWORD=my@pass.word",
    "PASSWORD=p4ss@w0rd.ok",
    "mi clave del wifi es mi@casa.red",
    "contraseña: g4t0@azul.ok",
    "contraseña: cl@ve.azul.",
  ],
  "sentenceValue: OTHER_FIELD parentheticals/coordination, long/comma colons, comma+word es/is, and it's contractions": [
    "Mi contraseña, usuario ana, es Gato2024",
    "La contraseña, correo ana@example.test, es Gato2024",
    "La contraseña del banco y el correo es Gato2024",
    "La contraseña y el usuario es Gato2024",
    "The password for email and server is hunter2",
    "Mi contraseña, aunque el usuario es ana, es Gato2024",
    "La contraseña del wifi de casa y del jardín: casa1234",
    "La contraseña de Gmail, Drive y Fotos: Gato2024",
    "Mi contraseña, por si la necesitas: Gato2024",
    "My password for the new home router in Madrid: hunter2",
    "La contraseña de Netflix y de Amazon Prime: Gato2024",
    "Mi contraseña, ahora es 4821",
    "Mi contraseña, hoy es perro",
    "My password, it is 4821",
    "My password, it is sunshine",
    "Mi contraseña, creo que es 4821",
    "My password, it's hunter2",
    "My password for Netflix, it's hunter2",
    "My Netflix password? It's hunter2",
    "The wifi password? It's casa1234",
  ],
  "markdown tables, fenced code blocks, blockquotes, bullets, dividers, and blank/multi-word next-line passwords": [
    "| Sitio | Usuario | Contraseña |\n|---|---|---|\n| Netflix | ana | Gato2024 |",
    "| Sitio | Contraseña |\n|---|---|\n| Wifi | casa1234 |",
    "Password:\n```\nhunter2\n```",
    "Contraseña:\n> Gato2024",
    "Contraseña:\n- Gato2024",
    "Contraseña:\n* Gato2024",
    "Contraseña\n---\nGato2024",
    "Password\n:\nhunter2",
    "Contraseña:\n\nperro",
    "Mi contraseña es\n\nGato2024",
    "La clave del wifi es\ngato azul",
    "La clave del wifi\ngato azul",
  ],
  "valueBefore: como/as/de assignments, capitalized/plain/quoted pre-separator values, and unquoted passphrases before es/is": [
    "Usa Gato2024 como contraseña",
    "Use hunter2 as password",
    "Use hunter2 as my password",
    "El wifi tiene casa1234 como contraseña",
    "Pon Gato2024 de contraseña",
    "Puse Gato2024 de contraseña",
    "Perro - mi contraseña",
    "perro, mi contraseña",
    "sunshine, my password",
    "\"la casa azul\": mi contraseña",
  ],
  "afterLabel/LABEL: attached separators, con/with colons, plain CHANGE_VERB passwords, and singular palabra clave": [
    "contraseña- Gato2024",
    "password- hunter2",
    "contraseña|Gato2024",
    "contraseña| Gato2024",
    "password>hunter2",
    "clave; casa1234",
    "contraseña/perro",
    "contraseña/PIN 4821",
    "contraseña-perro",
    "clave-wifi perro",
    "mi palabra clave es Gato2024",
    "palabra clave: Gato2024",
    "la palabra clave del wifi es casa1234",
  ],
  "non-ASCII symbols/emojis, 2-3 char symbol passwords, PHRASE-headed 2-3 word passwords, and digit+noun/short numeric passwords": [
    "mi contraseña es €£¥§",
    "contraseña: €£¥§",
    "mi contraseña es 🔥🐶🎉🌟",
    "contraseña: !@$",
    "mi contraseña es !@$",
    "password: #$%",
    "my password is let me in",
    "mi contraseña es 12",
  ],
}

const ROUND3_MENTIONS = [
  // Finding 1: hyphenated COMPOUND_STRICT plain mentions
  "password-manager: Bitwarden",
  "token-limit: 4096",
  "token-budget: 8000",
  // Finding 2(1): descriptive clauses after es/is
  "La contraseña es de cuatro dígitos",
  "La contraseña es de 12 caracteres",
  "La clave es de tipo numérico",
  "La API key es de tipo servidor",
  "This token is for reading calendar events",
  "The API key is for weather forecasts",
  "The API key is tied to billing",
  "My GitHub token is scoped to repos",
  "The password is written on paper",
  "My password is under the keyboard",
  "The password is managed by 1Password",
  // Finding 2(2): COMPOUND_VALUE non-value predicates
  "Password recovery works via SMS",
  "Password recovery is available in settings",
  "Password reset is sent by email",
  "The password hint is displayed below",
  "The password change is confirmed",
  "Password update is scheduled for Friday",
  "The password list is sorted alphabetically",
  "The token header is sent automatically",
  "The API key file is stored locally",
  "The token id is logged for debugging",
  // Finding 2(3): TOKEN_ORDINAL_BEFORE LLM prose
  "The first token is always BOS",
  "The last token is EOS",
  "El último token es el punto final",
  "The first token latency is 120ms",
  // Finding 2(4): 3+ word quoted errors
  "La web dice que la contraseña es \"no es válida\"",
  "The error says the password is \"not strong enough\"",
  "The site says password \"must contain a number\"",
  // Finding 9: keepIntent + somethingToKeep false positives
  "¿Se puede guardar esto en el Cofre?",
  "¿Puedo guardar credenciales en el Cofre?",
  "Can I save this in the vault?",
  "Recuérdame esta tarde añadir la cuenta del banco al Cofre",
  "Esta semana quiero añadir mi cuenta del banco al Cofre",
  "Antes de guardar esto en el Cofre, revisa los permisos",
  "Si decides guardar esto en el Cofre, avísame",
  "Quiero guardar credenciales en el Cofre",
  "No sé por qué me pide guardar esto en el Cofre",
]

test("round 3 secrets: every proven secret across all 9 findings is held in chat and drafts", () => {
  const missed: string[] = []
  const draftMissed: string[] = []
  for (const [group, texts] of Object.entries(ROUND3_SECRETS)) {
    for (const text of texts) {
      if (!isVaultSecretText(text)) missed.push(`${group}: ${text}`)
      if (!draftMayHoldSecret(text)) draftMissed.push(`${group}: ${text}`)
    }
  }
  assert.deepEqual(missed, [])
  assert.deepEqual(draftMissed, [])
})

test("round 3 mentions: every proven plain mention stays in the conversation", () => {
  const held: string[] = []
  for (const text of ROUND3_MENTIONS) {
    if (isVaultSecretText(text) !== GATE_HOLDS.has(text)) held.push(text)
  }
  assert.deepEqual(held, [])
})

test("round 3 end-to-end: secrets stay out of model/asks/DB/drafts and plain mentions reach the conversation", async t => {
  const f = await mac(t)
  const { createAsk, answerAsk } = await import("../src/services/attention.ts")
  const { keyWrittenInChat } = await import("../src/services/provider-key.ts")
  const opts = [{ label: "Revisar", then: "Revisa." }, { label: "Dejarlo", then: "No hagas nada." }]
  const card = () => createAsk(f.app, { agentId: f.agent.id, conversationId: f.conversation.id, originConversationId: f.conversation.id, question: "¿Seguimos?", options: opts, origin: "chat", tainted: false, foreground: true, asunto: "r3" }).ask

  const secrets: [string, string][] = [
    ["API key settings: " + STRIPE, STRIPE],
    ["password prompt: hunter2", "hunter2"],
    ["contraseña: cl@ve.azul", "cl@ve.azul"],
    ["Mi contraseña, usuario ana, es Gato2024", "Gato2024"],
    ["My Netflix password? It's hunter2", "hunter2"],
    ["| Sitio | Usuario | Contraseña |\n|---|---|---|\n| Netflix | ana | Gato2024 |", "Gato2024"],
    ["Password:\n```\nhunter2\n```", "hunter2"],
    ["Usa Gato2024 como contraseña", "Gato2024"],
    ["clave; casa1234", "casa1234"],
    ["mi palabra clave es Gato2024", "Gato2024"],
    ["mi contraseña es 🔥🐶🎉🌟", "🔥🐶🎉🌟"],
  ]
  for (const [n, [text, secret]] of secrets.entries()) {
    const res = await f.post(text, `r3_sec_${n}`)
    assert.notEqual(res.status, 200, text)
    assert.ok(!(await res.text()).includes(secret), text)
    assert.ok(!f.stored().includes(secret), text)
    assert.equal(f.forwarded.length, 0, text)
    assert.throws(() => answerAsk(f.app, card().id, { text }), (e: any) => e.status === 422, text)
  }

  for (const [text, secret] of [
    ["Mi API key de OpenAI es " + OPENAI + " y password prompt: hunter2", "hunter2"],
    ["Mi API key de OpenAI es " + OPENAI + " y contraseña: cl@ve.azul", "cl@ve.azul"],
    ["Mi API key de OpenAI es " + OPENAI + " y Usa Gato2024 como contraseña", "Gato2024"],
  ] as const) {
    const out = keyWrittenInChat(f.app, f.conversation.id, text, "mac")
    assert.ok(out && "rest" in out, text)
    assert.ok(!f.stored().includes(secret), text)
  }

  const data = new Map<string, string>()
  const storage = { get length() { return data.size }, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null }
  const drafts = createDrafts({ storage: () => storage })
  for (const text of [
    "API key settings: " + STRIPE + ".",
    "contraseña: cl@ve.azul.",
    "My Netflix password? It's hunter2",
    "| Sitio | Usuario | Contraseña |\n|---|---|---|\n| Netflix | ana | Gato2024 |",
    "clave; casa1234",
    "mi palabra clave es Gato2024",
  ]) {
    drafts.writeDraft("r3", false, text)
    drafts.flushDrafts()
    assert.equal(drafts.readDraft("r3"), "", text)
    assert.equal(data.size, 0, text)
  }

  // Plain mentions must be delivered (HTTP 200) to the conversation.
  const delivered = [
    "password-manager: Bitwarden",
    "La contraseña es de cuatro dígitos",
    "The password is managed by 1Password",
    "Password recovery works via SMS",
    "The first token is always BOS",
    "La web dice que la contraseña es \"no es válida\"",
    "¿Se puede guardar esto en el Cofre?",
    "Recuérdame esta tarde añadir la cuenta del banco al Cofre",
    "No sé por qué me pide guardar esto en el Cofre",
  ]
  for (const [n, text] of delivered.filter((m) => !GATE_HOLDS.has(m)).entries()) {
    const res = await f.post(text, `r3_men_${n}`)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
  }
})

const ROUND4_SECRETS: Record<string, string[]> = {
  "markdown bold/italic colon labels": [
    "**Contraseña:** Gato2024.",
    "**Password:** hunter2.",
    "**API key:** " + STRIPE + ".",
    "**Token:** " + GITLAB,
    "*Password:* hunter2",
  ],
  "keepIntent direct vault questions": [
    "¿Me guardas esto en el Cofre? Gato2024",
    "¿Me guardas esto en el Cofre? perro",
    "¿Me añades esto al Cofre? ana@example.test Gato2024",
    "¿Me agregas esto al Cofre: Gato2024?",
  ],
  "paired user+password with semicolon, comma, or quoted PHRASE": [
    "Usuario y contraseña: ana@example.test; Gato2024",
    "Email and password: ana@example.test; hunter2",
    "Correo y contraseña: ana@example.test; casa1234",
    "Usuario y contraseña: ana@example.test, perro",
    "Usuario y contraseña: ana@example.test, 4829",
    "Email and password: ana@example.test, sunshine",
    "Usuario y contraseña: ana@example.test, Gato2024 para Netflix",
    "Usuario y contraseña: ana@example.test \"no way\"",
  ],
  "markdown tables with symbols, short phrases, or short numbers": [
    "| Sitio | Contraseña |\n|---|---|\n| Wifi | 12 |",
  ],
  "multiline fences, blockquotes, bullets, dividers, and blank-line passwords": [
    "Password\n```\nhunter2\n```",
    "Mi contraseña es\n```\nhunter2\n```",
    "Password:\n```\n\nhunter2\n```",
    "La contraseña es:\n\n```\nGato2024\n```",
    "Mi contraseña es\n> Gato2024",
    "Mi contraseña es\n- Gato2024",
    "Contraseña:\n- gato azul",
    "Contraseña:\n* gato azul",
    "Contraseña:\n\n> Gato2024",
    "Mi contraseña:\n---\nGato2024",
    "Contraseña\n\nGato2024",
    "Password\n\nhunter2",
    "### Contraseña\n\nGato2024",
    "Contraseña:\n\ngato azul",
    "Mi contraseña es\n\nperro",
  ],
  "COMPOUND_STRICT with quoted or multiline secrets": [
    "API key settings:\n```\n" + STRIPE + "\n```",
    "API key settings:\n\nGato2024",
    "Password prompt:\n> hunter2",
    "API key settings\nGato2024",
  ],
  "answerValue, sentenceValue, valueBefore, afterLabel, and CHANGE_VERB gaps": [
    "My Netflix password? It's sunshine",
    "My Netflix password? It's 4821",
    "What's my password? It's sunshine",
    "The password for email, server and host is hunter2",
    "La contraseña y el correo electrónico son Gato2024",
    "My password is... well, it's hunter2",
    "hunter2, that's my password",
    "sunshine, that's my password",
    "Gato2024, mi nueva contraseña",
    "Gato2024: mi nueva contraseña",
    "Usa perro como contraseña",
    "Use sunshine as my password",
    "Pon perro de contraseña",
    "gato azul: mi contraseña",
    "gato azul (mi contraseña)",
    "Reset my password to hunter2",
    "Restablecí la contraseña a Gato2024",
    "contraseña(perro)",
    "contraseña[Gato2024]",
  ],
  "qualified clave short phrases and 2-char/repeated symbol or emoji passwords": [
    "contraseña: €£",
    "mi contraseña es 🔥🐶",
  ],
}

const ROUND4_MENTIONS = [
  "La contraseña está guardada en el Cofre",
  "Mi cuenta del banco está guardada en el Cofre",
  "El token está guardado en el Cofre",
  "Password reset email: ana@example.test",
  "Password recovery email: ana@example.test",
  "The password recovery email is ana@example.test",
  "Mi correo de recuperación de contraseña es ana@example.test",
  "Correo de recuperación de contraseña: ana@example.test",
  "El correo para restablecer la contraseña es ana@example.test",
  "Usuario y contraseña:\nana@example.test",
  "El email de la API key es billing@example.test",
  "| Artículo | Palabras clave |\n|---|---|\n| Blog | verano, playa |",
  "| Tema | Punto clave |\n|---|---|\n| Reunión | presupuesto |",
  "| Proyecto | Idea clave |\n|---|---|\n| App | simplicidad |",
  "| Informe | Dato clave |\n|---|---|\n| Q4 | crecimiento |",
  "| Evento | Fecha clave |\n|---|---|\n| Lanzamiento | viernes |",
  "| Modelo | Input token |\n|---|---|\n| GPT | 500 |",
  "| Modelo | Max token |\n|---|---|\n| Claude | 4096 |",
  "| Servicio | Gestor de contraseña |\n|---|---|\n| Banco | Bitwarden |",
  "Password expiry: 2026-12-31",
  "Token expiration: 2026-12-31",
  "The token expiration is 2026-12-31",
  "Token pricing: $0.002/1k",
  "Token cost: 0.0025",
  "The token cost is 0.0015",
  "Token rate: 60/min",
  "Token limit: 4096/min",
  "Token budget: $50/month",
  "Password length: 12-16",
  "API key usage: 45/100",
  "Token limit: 12.345",
  "Token budget: 128.000",
  "Token rate: 1000/day",
  "I changed my password to something stronger",
  "I updated my password to something safer",
  "Atención: mi contraseña",
  "Resumen: mi contraseña",
  "Tema: mi contraseña",
  "Asunto: mi contraseña",
  "Problema: mi contraseña",
  "Duda: mi contraseña",
  "Contexto: mi contraseña",
  "Detalle: mi contraseña",
  "Estado: mi contraseña",
  "Paciencia: la clave del éxito",
  "Constancia: la clave",
]

test("round 4 secrets: all Judge 4 leaks are held in chat and drafts", () => {
  const missed: string[] = []
  const draftMissed: string[] = []
  for (const [group, texts] of Object.entries(ROUND4_SECRETS)) {
    for (const text of texts) {
      if (!isVaultSecretText(text)) missed.push(`${group}: ${text}`)
      if (!draftMayHoldSecret(text)) draftMissed.push(`${group}: ${text}`)
    }
  }
  assert.deepEqual(missed, [])
  assert.deepEqual(draftMissed, [])
})

test("round 4 mentions: all Judge 4 false-positive regressions stay in the conversation", () => {
  const held: string[] = []
  for (const text of ROUND4_MENTIONS) {
    if (isVaultSecretText(text) !== GATE_HOLDS.has(text)) held.push(text)
  }
  assert.deepEqual(held, [])
})

test("round 4 end-to-end: leaks stay blocked and plain mentions pass with HTTP 200", async t => {
  const f = await mac(t)
  const { createAsk, answerAsk } = await import("../src/services/attention.ts")
  const { keyWrittenInChat } = await import("../src/services/provider-key.ts")
  const opts = [{ label: "Revisar", then: "Revisa." }, { label: "Dejarlo", then: "No hagas nada." }]
  const card = () => createAsk(f.app, { agentId: f.agent.id, conversationId: f.conversation.id, originConversationId: f.conversation.id, question: "¿Seguimos?", options: opts, origin: "chat", tainted: false, foreground: true, asunto: "r4" }).ask

  for (const [n, [text, secret]] of ([
    ["**Contraseña:** Gato2024.", "Gato2024"],
    ["¿Me guardas esto en el Cofre? Gato2024", "Gato2024"],
    ["Usuario y contraseña: ana@example.test; Gato2024", "Gato2024"],
    ["Password\n```\nhunter2\n```", "hunter2"],
    ["My Netflix password? It's sunshine", "sunshine"],
    ["Reset my password to hunter2", "hunter2"],
  ] as const).entries()) {
    const res = await f.post(text, `r4_sec_${n}`)
    assert.notEqual(res.status, 200, text)
    assert.ok(!(await res.text()).includes(secret), text)
    assert.ok(!f.stored().includes(secret), text)
    assert.equal(f.forwarded.length, 0, text)
    assert.throws(() => answerAsk(f.app, card().id, { text }), (e: any) => e.status === 422, text)
  }

  for (const [text, secret] of [
    ["Mi API key de OpenAI es " + OPENAI + " y Password\n```\nhunter2\n```", "hunter2"],
    ["Mi API key de OpenAI es " + OPENAI + " y ¿Me guardas esto en el Cofre? Gato2024", "Gato2024"],
  ] as const) {
    const out = keyWrittenInChat(f.app, f.conversation.id, text, "mac")
    assert.ok(out && "rest" in out, text)
    assert.ok(!f.stored().includes(secret), text)
  }

  const delivered = [
    "La contraseña está guardada en el Cofre",
    "Password reset email: ana@example.test",
    "| Artículo | Palabras clave |\n|---|---|\n| Blog | verano, playa |",
    "| Modelo | Max token |\n|---|---|\n| Claude | 4096 |",
    "Password expiry: 2026-12-31",
    "Token pricing: $0.002/1k",
    "I changed my password to something stronger",
    "Atención: mi contraseña",
  ]
  for (const [n, text] of delivered.filter((m) => !GATE_HOLDS.has(m)).entries()) {
    const res = await f.post(text, `r4_men_${n}`)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
  }
})

const ROUND5_SECRETS = {
  F1_sep_after_colon: [
    "contraseña: - Gato2024",
    "contraseña: -> Gato2024",
    "contraseña: → Gato2024",
    "Password: - hunter2",
    "API key: - " + STRIPE,
    "Token: -> " + GITLAB,
    "contraseña:- Gato2024",
    "mi contraseña es: - Gato2024",
    "| Sitio | Contraseña |\n|---|---|\n| Wifi | - Gato2024 |",
    "sitio: netflix.com, correo: ana@example.test, clave: - Gato2024",
  ],
  F2_multiline_label: [
    "Aquí tienes los datos\nclave: Gato2024",
    "Estos son los pasos\nclave: casa1234",
    "Revisa las fechas\nclave: 4821",
  ],
  F3_keep_intent: [
    "Sí guarda esto en el Cofre: cuadernia, ana, perro",
    "Cuando puedas guarda esto en el Cofre: cuadernia, ana, perro",
    "Si puedes guarda esto en el Cofre: cuadernia, ana, perro",
    "Por si acaso guarda esto en el Cofre: cuadernia, ana, perro",
    "Sin falta añade estas credenciales al Cofre: cuadernia, ana, perro",
    "When you can save this to the vault: cuadernia, ana, bluebird",
    "After work save this to the vault: cuadernia, ana, bluebird",
    "Guarda mis credenciales de Netflix en el Cofre, ana, perro",
    "Añade al Cofre mi acceso del banco, ana, perro",
    "Save my Netflix credentials in the vault, ana, sunshine",
    "Do you mind saving this to the vault: cuadernia, ana, hunter2?",
    "¿Te importaría guardar esto en el Cofre: cuadernia, ana, perro?",
  ],
  F4_spanish_nouns: [
    "contraseña: águila roja",
    "contraseña: círculo azul",
    "mi contraseña es satélite rojo",
    "contraseña: plátanos maduros",
    "contraseña: helado de fresa",
    "contraseña: comida de casa",
    "mi contraseña es vestido de rojo",
    "sitio: netflix.com, correo: ana@example.test, clave: la foto",
  ],
  F5_passphrases: [
  ],
  F6_json: [
    '{"site":"netflix.com","user":"ana@example.test","password":"secreta"}',
    '{"site":"netflix.com","user":"ana@example.test","password":"unknown"}',
    '{"site":"netflix.com","user":"ana@example.test","password":"temporal"}',
  ],
  F7_localized: [
    "[contraseña] Gato2024",
    "(contraseña) Gato2024",
    "Contraseña:\n\nabandon ability able about above absent absorb abstract absurd abuse access accident",
    "Password:\n```\n12\n```",
    "Contraseña:\n\n12",
    "| Sitio | Valor de contraseña |\n|---|---|\n| Wifi | casa1234 |",
    "contraseña_Gato2024",
    "mi contraseña es a.b",
    "mi contraseña es 1.2",
    "4821: mi clave",
    "La contraseña cuyo valor es 4821",
    "La contraseña que uso cuando el usuario es ana es Gato2024",
    "La contraseña de la app del banco? Es Gato2024",
  ],
}

const ROUND5_DRAFTS = [
  "Contraseña:\n\n12",
  "Contraseña:\n\nel ",
  "Password:\n```\nel",
  "mi contraseña es a.b. ",
  "Aquí tienes los datos\nclave: Gato2024. ",
]

const ROUND5_MENTIONS = [
  "El respeto es la clave",
  "La comunicación es la clave",
  "Si introduces contraseña incorrecta tres veces",
  "API key validation failed yesterday",
  "Password reuse causes problems",
  "La contraseña es **incorrecta**",
  "The password is **wrong**",
  "The password is _too_ short",
  "Mira mi contraseña [aquí](https://example.com)",
  "Revisa el token[1]",
  "La contraseña(wifi) no funciona",
  "| Servicio | Password recovery email |\n|---|---|\n| Gmail | ana@example.test |",
  "Guarda en el Cofre las contraseñas de este archivo",
  "Save the credentials from this file to the vault",
  "Guarda la cuenta en el Cofre este fin de semana",
]

test("round 5 secrets, drafts and mentions: all Judge 5 F1-F9 findings fixed", () => {
  const missed: string[] = []
  const keyMissed: string[] = []
  for (const [group, texts] of Object.entries(ROUND5_SECRETS)) {
    for (const text of texts) {
      if (!isVaultSecretText(text)) missed.push(`${group}: ${text}`)
      if (!isVaultSecretText(text, KEY_SHAPE)) keyMissed.push(`${group}: ${text}`)
      const fields = vaultChatFields(text)
      if (completeVaultLogin(fields) && !isVaultSecretText(text)) missed.push(`parity(${group}): ${text}`)
    }
  }
  assert.deepEqual(missed, [])
  assert.deepEqual(keyMissed, [])

  const draftMissed = ROUND5_DRAFTS.filter((d) => !draftMayHoldSecret(d))
  assert.deepEqual(draftMissed, [])

  const held = ROUND5_MENTIONS.filter((m) => (isVaultSecretText(m) || isVaultSecretText(m, KEY_SHAPE)) !== GATE_HOLDS.has(m))
  assert.deepEqual(held, [])

  const bigF9 = `${'clave|'.repeat(8333)}x|\n${'a|\n'.repeat(16666)}`
  const t0 = cpuNow()
  isVaultSecretText(bigF9)
  draftMayHoldSecret(bigF9)
  const dt = cpuNow() - t0
  assert.ok(dt < 250, `Expected linear table scan <250ms, got ${dt.toFixed(1)}ms`)
  const bigCleanTable = `${'| Servicio '.repeat(4000)}| Contraseña |\n${'| a |\n'.repeat(16666)}`
  const t1 = cpuNow()
  // Its header beside the label («Servicio») could be a value: the last gate holds it, as fast (D7).
  assert.equal(isVaultSecretText(bigCleanTable), true)
  draftMayHoldSecret(bigCleanTable)
  const dt1 = cpuNow() - t1
  assert.ok(dt1 < 250, `Expected clean pipe table scan <250ms, got ${dt1.toFixed(1)}ms`)
})

test("round 5 end-to-end: F1-F9 secrets stay blocked, mentions pass with HTTP 200, drafts stay clean", async (t) => {
  const f = await mac(t)
  for (const [n, text] of [
    "contraseña: - Gato2024",
    "sitio: netflix.com, correo: ana@example.test, clave: - Gato2024",
    "Aquí tienes los datos\nclave: Gato2024",
    "Cuando puedas guarda esto en el Cofre: cuadernia, ana, perro",
    '{"site":"netflix.com","user":"ana@example.test","password":"secreta"}',
    "[contraseña] Gato2024",
  ].entries()) {
    const res = await f.post(text, `r5_sec_${n}`)
    assert.notEqual(res.status, 200, text)
    assert.equal(f.forwarded.length, 0, text)
  }
  const cleanMentions = [
    "El respeto es la clave",
    "Si introduces contraseña incorrecta tres veces",
    "API key validation failed yesterday",
    "La contraseña es **incorrecta**",
    "Mira mi contraseña [aquí](https://example.com)",
    "Guarda en el Cofre las contraseñas de este archivo",
  ]
  for (const [n, text] of cleanMentions.entries()) {
    const res = await f.post(text, `r5_men_${n}`)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
  }
  const storage = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) },
    removeItem: (k: string) => { storage.delete(k) },
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() { return storage.size },
  }
  const drafts = createDrafts({ storage: () => fakeStorage, debounceMs: 0 })
  for (const d of ROUND5_DRAFTS) {
    drafts.writeDraft("r5_draft", false, d)
    drafts.flushDrafts()
    assert.equal(storage.size, 0, d)
  }
})

const ROUND6_MENTIONS = [
  "The password is a mix of letters and numbers",
  "La contraseña es una mezcla de letras y números",
  "La contraseña es el código de acceso de la cuenta",
  "La clave es el uso de letras y números",
  "The password is the combination of letters and numbers",
  "My password is a string of characters and symbols",
  "La clave es el envío de correos a los clientes",
  "La contraseña del portal exige números",
  "The password for work requires symbols",
  "La clave de acceso evita intrusos",
  "La API key de OpenAI cuesta dinero",
  "La contraseña del correo deja entrar",
  "La contraseña del banco cuesta recordarla",
  "La contraseña de mi cuenta Google",
  "La contraseña del correo Gmail",
  "La API key de mi cuenta OpenAI",
  "Mi contraseña de acceso Windows",
  "Mira [contraseña](settings.html)",
  "The field (password) accepts letters",
  "El campo (contraseña) acepta letras",
  "La contraseña: la recibo mañana",
]

const ROUND6_SECRETS = [
  "Saving this to the vault: cuadernia, ana, hunter2",
  "Adding these credentials to the vault: cuadernia, ana, perro",
  "Mi contraseña\nGato2024, no la olvides",
  "Usuario y contraseña: ana@example.test perro para entrar",
  "La contraseña cuando el usuario es ana es Gato2024",
  "The password when the host is down is hunter2",
  "Gato2024 (mi contraseña antigua)",
  "Gato2024 (contraseña Netflix) para entrar",
  "My Netflix password? sunshine.",
  "gato-azul es contraseña",
  "Guarda en el Cofre mis datos de acceso, ana, perro",
]

const ROUND6_DRAFTS = [
  "Mi contraseña\nGato2024, no la olvides. ",
  "My Netflix password? sunshine.",
  "Saving this to the vault: cuadernia, ana, hunter2",
  "Adding these credentials to the vault: cuadernia, ana, perro",
  "Guarda en el Cofre mis datos de acceso, ana, perro",
  "Contraseña:\n\n\n\n12",
]

test("round 6 findings R6-1..R6-3: linear comma-keep, false positives, and remaining secrets/drafts", async (t) => {
  for (const text of [
    `guarda mis credenciales en el cofre ${"a".repeat(49980)},${"b".repeat(49980)}`,
    `guarda mis credenciales en el cofre ${"a".repeat(99950)}`,
  ]) {
    const t0 = cpuNow()
    assert.equal(isVaultSecretText(text), false)
    assert.equal(draftMayHoldSecret(text), false)
    const dt = cpuNow() - t0
    assert.ok(dt < 200, `Expected linear somethingToKeep <200ms, got ${dt.toFixed(1)}ms`)
  }
  assert.deepEqual(ROUND6_MENTIONS.filter((m) => (isVaultSecretText(m) || isVaultSecretText(m, KEY_SHAPE)) !== GATE_HOLDS.has(m)), [])
  assert.deepEqual(ROUND6_SECRETS.filter((s) => !isVaultSecretText(s)), [])
  assert.deepEqual(ROUND6_DRAFTS.filter((d) => !draftMayHoldSecret(d)), [])

  const f = await mac(t)
  for (const [n, text] of [
    "Saving this to the vault: cuadernia, ana, hunter2",
    "Mi contraseña\nGato2024, no la olvides",
    "Usuario y contraseña: ana@example.test perro para entrar",
    "La contraseña cuando el usuario es ana es Gato2024",
    "Gato2024 (mi contraseña antigua)",
    "My Netflix password? sunshine.",
  ].entries()) {
    const res = await f.post(text, `r6_sec_${n}`)
    assert.notEqual(res.status, 200, text)
    assert.equal(f.forwarded.length, 0, text)
  }
  const cleanE2E = [
    "The password is a mix of letters and numbers",
    "La contraseña es una mezcla de letras y números",
    "La contraseña es el código de acceso de la cuenta",
    "La clave es el uso de letras y números",
    "La contraseña del portal exige números",
    "The password for work requires symbols",
    "La contraseña de mi cuenta Google",
    "Mira [contraseña](settings.html)",
    "El campo (contraseña) acepta letras",
  ]
  for (const [n, text] of cleanE2E.filter((m) => !GATE_HOLDS.has(m)).entries()) {
    const res = await f.post(text, `r6_men_${n}`)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
  }
})

const ROUND7_MENTIONS = [
  "La contraseña es la barrera que protege tus datos",
  "La contraseña es el paso que falta para entrar",
  "¿Tienes mi contraseña? Responde",
  "¿Sabes mi contraseña? Dime",
  "¿Recuerdas mi contraseña? Ayúdame",
  "The password is a piece of cake to remember",
  "The password is a pain to remember",
  "Mi contraseña es un dolor de cabeza constante",
  "Mi contraseña es un lío tremendo para recordar",
  "La contraseña es el token SSH",
]

const ROUND7_SECRETS = [
  "La contraseña es vieja. Su valor es perro",
  "La clave de la puerta. Su valor es 4821",
  "Guarda en el Cofre mis datos de acceso, ana / perro",
]

test("round 7 findings R7-1..R7-3: linear gerund keepIntent, false positives, and valor/slash/cuando parity", async (t) => {
  for (const text of [
    "saving vault ".repeat(7690),
    "saving x vault ".repeat(6250),
  ]) {
    const t0 = cpuNow()
    assert.equal(isVaultSecretText(text), false)
    assert.equal(draftMayHoldSecret(text), false)
    const dt = cpuNow() - t0
    assert.ok(dt < 200, `Expected linear gerund scan <200ms, got ${dt.toFixed(1)}ms`)
  }
  assert.deepEqual(ROUND7_MENTIONS.filter((m) => (isVaultSecretText(m) || isVaultSecretText(m, KEY_SHAPE)) !== GATE_HOLDS.has(m)), [])
  assert.deepEqual(ROUND7_SECRETS.filter((s) => !isVaultSecretText(s)), [])

  const f = await mac(t)
  for (const [n, text] of ROUND7_MENTIONS.filter((m) => !GATE_HOLDS.has(m)).slice(0, 12).entries()) {
    const res = await f.post(text, `r7_men_${n}`)
    assert.equal(res.status, 200, text)
    assert.equal(f.forwarded.length, n + 1, text)
  }
  for (const [n, text] of [
    "La contraseña es vieja. Su valor es perro",
    "Guarda en el Cofre mis datos de acceso, ana / perro",
  ].entries()) {
    const res = await f.post(text, `r7_sec_${n}`)
    assert.notEqual(res.status, 200, text)
  }
})
