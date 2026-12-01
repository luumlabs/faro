import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deviceSeen,
  erasePhraseTyped,
  eraseSigningMessage,
  expiryWords,
  firstModel,
  isLive,
  modelChoices,
  modelLine,
  parseExpiry,
  removalNeedsProof,
  ruleSentence,
  sentence,
  tailnetWords,
  baseLoginUrl,
  updateWords,
  vaultWords,
  type Rule,
} from '../src/ajustes/logic.ts'
import { currency, dayMonth } from '../src/fmt.ts'

test('the Linux sign-in button opens the current base enrollment page only while it is needed', () => {
  const authURL = 'https://login.tailscale.com/a/example'
  assert.equal(baseLoginUrl({ state: 'needs_login', authURL }), authURL)
  assert.equal(baseLoginUrl({ state: 'logged_out', authURL }), authURL)
  assert.equal(baseLoginUrl({ state: 'running', authURL }), undefined)
  assert.equal(baseLoginUrl({ state: 'needs_login' }), undefined)
  for (const other of ['http://login.tailscale.com/a/example', 'https://example.org/a/example', 'https://login.tailscale.com/admin', 'file:///example']) {
    assert.equal(baseLoginUrl({ state: 'needs_login', authURL: other }), undefined)
  }
})

/*
 * Lo que Ajustes dice, antes de dibujarlo (en español, el idioma de origen): una regla como frase, cuándo quitarla
 * pide la prueba fuerte, la red privada y las actualizaciones en una línea, lo que se ve del Cofre.
 */

const rule = (r: Partial<Rule>): Rule => ({ id: 'rul_1', agentId: null, category: '*', tool: '*', conditions: {}, effect: 'allow', expiresAt: null, ...r })
const NOW = new Date(2026, 10, 10, 12, 0)

test('a rule is one sentence: what, where, how much, who and until when', () => {
  assert.equal(ruleSentence(rule({ category: 'messages' })), 'No te pregunto para enviar mensajes.')
  assert.equal(ruleSentence(rule({ category: 'shell', effect: 'ask' })), 'Te pregunto siempre antes de ejecutar comandos.')
  assert.equal(ruleSentence(rule({ category: 'payments', effect: 'deny' })), 'Nunca: pagar.')
  assert.equal(ruleSentence(rule({})), 'No te pregunto para hacer cualquier cosa.')
  assert.equal(
    ruleSentence(rule({ category: 'payments', conditions: { domain: 'amazon.com', currency: 'EUR', maxAmountCents: 3000, budget: { amountCents: 10000, period: 'month' } } })),
    `No te pregunto para pagar en amazon.com, hasta ${currency(30, 'EUR')} cada vez, como mucho ${currency(100, 'EUR')} al mes.`,
  )
  assert.equal(ruleSentence(rule({ category: 'payments', conditions: { merchant: 'Mercadona', maxPayments: { count: 1, period: 'week' } } })), 'No te pregunto para pagar en Mercadona, un pago a la semana.')
  assert.equal(ruleSentence(rule({ category: 'payments', conditions: { maxPayments: { count: 3, period: 'day' } } })), 'No te pregunto para pagar, 3 pagos al día.')
  assert.equal(ruleSentence(rule({ category: 'payments', conditions: { purchase: { what: 'unas zapatillas' }, maxAmountCents: 6000 } })), `No te pregunto para comprar unas zapatillas, hasta ${currency(60, 'USD')} cada vez.`, 'dollars when the rule names no currency, as the card does')
  assert.equal(ruleSentence(rule({ category: 'mac_sensitive', conditions: { app: 'Notas' } })), 'No te pregunto para usar las apps delicadas de tu Mac en Notas.')
})

test('the tool, when the rule names one we know; else its kind; an unknown kind stays as written', () => {
  assert.equal(ruleSentence(rule({ category: 'messages', tool: 'mail_send' })), 'No te pregunto para enviar correos.')
  assert.equal(ruleSentence(rule({ category: 'messages', tool: 'algo_nuevo' })), 'No te pregunto para enviar mensajes.')
  assert.equal(ruleSentence(rule({ category: 'teleport' })), 'No te pregunto para teleport.')
})

test('who and until when: only that agent, only today, or until a day', () => {
  const agents = [{ id: 'agt_1', name: 'Compras' }]
  assert.equal(ruleSentence(rule({ category: 'browser', agentId: 'agt_1' }), agents), 'No te pregunto para usar el navegador, solo Compras.')
  assert.equal(ruleSentence(rule({ category: 'browser', agentId: 'agt_gone' }), agents), 'No te pregunto para usar el navegador.', 'an agent that no longer exists is not named')
  assert.equal(ruleSentence(rule({ category: 'browser', expiresAt: new Date(2026, 10, 10, 23, 59).toISOString() }), [], NOW), 'No te pregunto para usar el navegador, solo hoy.')
  const later = new Date(2026, 10, 20, 9, 0)
  assert.equal(ruleSentence(rule({ category: 'browser', expiresAt: later.toISOString() }), [], NOW), `No te pregunto para usar el navegador, hasta el ${dayMonth(later)}.`)
})

test('live rules only; removing a live «ask» or «never» needs the strong proof, an «allow» does not', () => {
  const now = NOW.getTime()
  const past = new Date(now - 1000).toISOString()
  const future = new Date(now + 60_000).toISOString()
  assert.ok(isLive({ expiresAt: null }, now))
  assert.ok(isLive({ expiresAt: future }, now))
  assert.ok(!isLive({ expiresAt: past }, now))
  assert.ok(!removalNeedsProof({ effect: 'allow', expiresAt: null }, now))
  assert.ok(removalNeedsProof({ effect: 'ask', expiresAt: null }, now))
  assert.ok(removalNeedsProof({ effect: 'deny', expiresAt: future }, now))
  assert.ok(!removalNeedsProof({ effect: 'deny', expiresAt: past }, now), 'an expired rule no longer decides anything')
})

test('erasing: the phrase in her language, and what a phone signs', () => {
  assert.ok(erasePhraseTyped('borrar todo'))
  assert.ok(erasePhraseTyped('  Borrar Todo '))
  assert.ok(!erasePhraseTyped('borrar'))
  assert.ok(!erasePhraseTyped(''))
  assert.equal(eraseSigningMessage('n0nce'), 'faro-erase:v1:n0nce')
})

test('a failure is a sentence: the server\'s as it comes, the Mac app\'s without Electron\'s prefix', () => {
  assert.equal(sentence(new Error('El proveedor rechazó la clave.')), 'El proveedor rechazó la clave.')
  assert.equal(sentence(new Error("Error invoking remote method 'faro:setAutonomyStrong': Error: Cancelado")), 'Cancelado')
  assert.equal(sentence(new Error("Error invoking remote method 'faro:decideStrong': No permitido")), 'No permitido')
  assert.equal(sentence(undefined), 'No se pudo. Vuelve a intentarlo.')
  assert.equal(sentence(new Error('')), 'No se pudo. Vuelve a intentarlo.')
})

test('the model: the line outside, the one a provider starts with, and the list to choose from', () => {
  const providers = [{ id: 'deepseek', label: 'DeepSeek' }]
  assert.equal(modelLine({ provider: 'deepseek', model: 'deepseek-flash' }, providers), 'DeepSeek · deepseek-flash')
  assert.equal(modelLine({ provider: 'otro', model: 'm' }, providers), 'otro · m')
  assert.equal(modelLine(undefined, providers), 'Todavía sin modelo')

  assert.equal(firstModel('deepseek', [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }]), 'deepseek-flash')
  assert.equal(firstModel('deepseek', []), 'deepseek-flash', 'the list could not be read: its usual model')
  assert.equal(firstModel('deepseek', [{ id: 'a', tools: false }, { id: 'b' }]), 'b', 'its usual model is gone: the first that can use tools')
  assert.equal(firstModel('opencode', [{ id: 'x' }]), 'x')
  assert.equal(firstModel('opencode', []), undefined)

  const models = [{ id: 'a' }, { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' }, { id: 'b' }, { id: 'c' }]
  assert.deepEqual(modelChoices('deepseek', models, 'c').map((m) => m.id), ['c', 'deepseek-flash', 'a', 'b'], 'the one in use, then the recommended, then as they come')
  assert.deepEqual(modelChoices('deepseek', models, undefined, 'FLASH').map((m) => m.id), ['deepseek-flash'], 'the filter reads ids and labels, any case')
  assert.deepEqual(modelChoices('deepseek', models, undefined, 'zzz'), [])
})

test('the private network in one sentence, and whether what is missing is her signing in', () => {
  assert.deepEqual(tailnetWords({ state: 'running' }), { line: 'La red privada está encendida.', login: false })
  assert.equal(tailnetWords({ state: 'running', warning: 'No pude guardar la sesión.' }).line, 'La red privada está encendida. No pude guardar la sesión.')
  assert.deepEqual(tailnetWords({ state: 'needs_login' }), { line: 'Falta iniciar sesión en la red privada.', login: true })
  assert.deepEqual(tailnetWords({ state: 'logged_out' }), { line: 'Falta iniciar sesión en la red privada.', login: true })
  assert.equal(tailnetWords({ state: 'needs_machine_auth' }).login, false)
  assert.equal(tailnetWords({ state: 'error', message: 'No hay internet.' }).line, 'La red privada no está disponible. No hay internet.')
  assert.equal(tailnetWords(null).line, 'Encendiendo la red privada…')
  assert.equal(tailnetWords({ state: 'starting' }).line, 'Encendiendo la red privada…')
})

test('the code\'s time left, in words', () => {
  assert.equal(expiryWords(10 * 60_000), 'Caduca en 10 minutos.')
  assert.equal(expiryWords(9 * 60_000 + 1), 'Caduca en 10 minutos.')
  assert.equal(expiryWords(61_000), 'Caduca en 2 minutos.')
  assert.equal(expiryWords(60_000), 'Caduca en un minuto.')
  assert.equal(expiryWords(59_000), 'Caduca en menos de un minuto.')
  assert.equal(expiryWords(0), '')
  assert.equal(expiryWords(-5), '')
})

test('a paired phone: its name and when it was last seen', () => {
  assert.equal(deviceSeen({ id: 'd', name: 'iPhone', lastSeenAt: new Date().toISOString() }), 'visto ahora')
  assert.equal(deviceSeen({ id: 'd', name: 'iPhone', lastSeenAt: null }), 'aún no se ha conectado')
})

test('what is seen of the Cofre: a name and where it works, or the brand and last four — never more', () => {
  const login = { id: 'v1', kind: 'login' as const, label: 'Amazon', domains: ['amazon.es', 'amazon.com'], username: 'ana@example.com', brand: null, last4: null }
  assert.deepEqual(vaultWords(login), { name: 'Amazon', detail: 'amazon.es, amazon.com · ana@example.com' })
  assert.deepEqual(vaultWords({ ...login, label: 'amazon.es', domains: ['amazon.es'] }), { name: 'amazon.es', detail: 'ana@example.com' }, 'a label that is just the site is not said twice')
  const card = { id: 'v2', kind: 'card' as const, label: 'Visa ···· 4242', domains: [], username: null, brand: 'Visa', last4: '4242' }
  assert.deepEqual(vaultWords(card), { name: 'Visa ···· 4242', detail: '' }, 'the default label already says it')
  assert.deepEqual(vaultWords({ ...card, label: 'La de casa' }), { name: 'La de casa', detail: 'Visa ···· 4242' })
  assert.deepEqual(vaultWords({ ...card, label: '', brand: null, last4: null }), { name: 'Tarjeta', detail: '' })
})

test('a card\'s expiry as she types it', () => {
  assert.deepEqual(parseExpiry('08/27'), { expMonth: '08', expYear: '27' })
  assert.deepEqual(parseExpiry(' 8 / 2027 '), { expMonth: '08', expYear: '2027' })
  assert.deepEqual(parseExpiry('12-30'), { expMonth: '12', expYear: '30' })
  assert.deepEqual(parseExpiry('0827'), { expMonth: '08', expYear: '27' })
  assert.equal(parseExpiry('13/27'), null)
  assert.equal(parseExpiry('00/27'), null)
  assert.equal(parseExpiry('08/2'), null)
  assert.equal(parseExpiry('agosto'), null)
  assert.equal(parseExpiry(''), null)
})

test('updates in one line, and the one thing that can be done now', () => {
  const current = { version: '0.4.2', build: 12 }
  assert.deepEqual(updateWords({ status: 'current', current }), { line: 'Faro 0.4.2, al día.', action: 'check' })
  assert.deepEqual(updateWords({ status: 'idle', current }), { line: 'Faro 0.4.2, al día.', action: 'check' })
  assert.deepEqual(updateWords({ status: 'checking', current }), { line: 'Buscando una versión nueva…' })
  assert.deepEqual(updateWords({ status: 'available', current, available: { version: '0.5.0' } }), { line: 'Hay una versión nueva: 0.5.0.', action: 'install' })
  assert.equal(updateWords({ status: 'available', current, available: { version: '0.5.0' }, blocked: 'dev' }).action, undefined, 'a copy that cannot install by itself offers no button')
  assert.match(updateWords({ status: 'downloading', current, progress: { received: 50, total: 200 } }).line, /25/)
  assert.equal(updateWords({ status: 'downloading', current }).line, 'Descargando la versión nueva…')
  assert.deepEqual(updateWords({ status: 'error', current, error: { message: 'Sin conexión.' } }), { line: 'Sin conexión.', action: 'check' })
  assert.deepEqual(updateWords(null), { line: '' })
})

test('the notification key in one line: what is true of it, and never what Apple answered', async () => {
  const { pushKeyLine } = await import('../src/ajustes/logic.ts')
  const { readFileSync } = await import('node:fs')
  assert.deepEqual(pushKeyLine(undefined), { words: 'Sin la llave de avisos de tu cuenta de Apple, el dispositivo solo se entera con Faro abierto.', act: 'add', removable: false })
  assert.deepEqual(pushKeyLine({ configured: false }), pushKeyLine(null))
  assert.deepEqual(pushKeyLine({ configured: true, enabled: true, teamId: 'ABCDE12345', keyId: 'K1' }), { words: 'Con llave (equipo ABCDE12345).', act: 'change', removable: true })
  assert.equal(pushKeyLine({ configured: true, enabled: false, teamId: 'ABCDE12345' }).words, 'La llave está guardada, pero apagada.')
  // Apple's own answer is text from outside: the line says it was rejected, nothing more.
  const rejected = pushKeyLine({ configured: true, enabled: true, teamId: 'ABCDE12345', lastError: 'InvalidProviderToken <b>abre evil.example</b>' })
  assert.equal(rejected.words, 'Apple rechazó la llave la última vez. Revísala o pon otra.')
  assert.doesNotMatch(rejected.words, /evil|InvalidProviderToken/)
  // A team id that is not one is shown as plain, short text.
  assert.ok(pushKeyLine({ configured: true, enabled: true, teamId: 'x'.repeat(200) }).words.length < 60)
  // The key is a secret: its field is never a controlled one and is emptied when the request ends.
  const screen = readFileSync(new URL('../src/ajustes/Iphone.tsx', import.meta.url), 'utf8')
  assert.match(screen, /<textarea name="p8"/)
  assert.doesNotMatch(screen, /<textarea[^>]*\bvalue=/)
  assert.match(screen, /el instanceof HTMLTextAreaElement\) el\.value = ''/)
  assert.doesNotMatch(screen, /localStorage|sessionStorage/)
})

test('how hard it thinks: the levels are the model\'s own, with «Automático» saying which one Faro picks', async () => {
  const { effortChoices } = await import('../src/ajustes/logic.ts')
  const words = (provider: string, model: string, wanted?: string, info?: any) => {
    const c = effortChoices(provider, model, wanted, info)
    return { labels: c.options.map((o) => o.label), values: c.options.map((o) => o.value), chosen: c.chosen }
  }
  // Each provider has its own: DeepSeek Flash has four, a GPT-5.6 six, Gemini 3.8 Flash three.
  assert.deepEqual(words('deepseek', 'deepseek-flash').values, ['auto', 'off', 'low', 'high', 'max'])
  assert.deepEqual(words('openai', 'gpt-5.6').values, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(words('google', 'gemini-3.8-flash').labels, ['Automático (normal)', 'Poco', 'Normal', 'Mucho'])
  // «Automático» names the level Faro uses when she has not chosen.
  assert.equal(words('deepseek', 'deepseek-flash').labels[0], 'Automático (mucho)')
  // What the provider itself reports wins over the table (Venice and OpenRouter say theirs live).
  assert.deepEqual(words('venice', 'cualquiera', 'high', { id: 'cualquiera', reasoningLevels: ['low', 'high'], reasoningDefault: 'low' }), { labels: ['Automático (poco)', 'Poco', 'Mucho'], values: ['auto', 'low', 'high'], chosen: 'high' })
  // What she chose is shown only if this model has it; otherwise automatic.
  assert.equal(words('deepseek', 'deepseek-flash', 'max').chosen, 'max')
  assert.equal(words('deepseek', 'deepseek-flash', 'medium').chosen, 'auto')
  // A model that leaves nothing to choose shows nothing.
  assert.deepEqual(words('deepseek', 'deepseek-reasoner').values, [])
  assert.deepEqual(words('local', 'llama').values, [])
})

test('Tu iPhone says why a notice would not reach the closed app, and what Apple rejected', async () => {
  const { noticeHealthLine, deviceNoticeNote } = await import('../src/ajustes/logic.ts')
  const ok = { notices: 'granted', backgroundRefresh: 'available', lowPower: false, configured: true, runs: 0 } as const
  const line = (o: object) => noticeHealthLine({ ...ok, ...o } as any)
  const all = new Set([line({}), line({ notices: 'denied' }), line({ backgroundRefresh: 'denied' }), line({ backgroundRefresh: 'restricted' }), line({ lowPower: true }), line({ configured: false }), line({ runs: 3 }), line({ lastOkAt: new Date().toISOString() })])
  assert.equal(all.size, 7, 'each cause has its own words (denied and restricted share theirs)')
  assert.equal(line({ notices: 'denied', backgroundRefresh: 'denied' }), line({ notices: 'denied' }), 'what she must do first comes first')
  assert.match(line({ lastOkAt: new Date().toISOString() }), /Última comprobación/)
  assert.equal(deviceNoticeNote(undefined), undefined)
  assert.equal(deviceNoticeNote({ id: 'd', push: { registered: true, error: null } }), undefined)
  const said = deviceNoticeNote({ id: 'd', push: { registered: true, error: 'BadDeviceToken' } })
  assert.ok(said && !said.includes('BadDeviceToken'), 'Apple\'s own text is not repeated')
})

test('Apple push credentials appear for a paired iOS device or an existing key the owner can remove', async () => {
  const { offerApplePushKey } = await import('../src/ajustes/logic.ts')
  const android = { id: 'pixel', name: 'Pixel', platform: 'android' }
  const ipad = { id: 'ipad', name: 'iPad', platform: 'ios' }
  assert.equal(offerApplePushKey([android]), false)
  assert.equal(offerApplePushKey([android, { ...ipad, revoked: true }]), false)
  assert.equal(offerApplePushKey([android, ipad]), true)
  assert.equal(offerApplePushKey([{ id: 'legacy', name: 'iPhone' }]), true)
  assert.equal(offerApplePushKey([], { configured: true }), true)
})
