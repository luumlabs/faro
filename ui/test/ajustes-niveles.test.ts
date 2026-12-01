import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  browserProfilesToClear,
  capText,
  chatgptWords,
  clip,
  cloudProviders,
  disconnectWords,
  expiryNote,
  isOn,
  lastUseWords,
  modelLine,
  openSessions,
  otherCaps,
  parseCap,
  providerState,
  separators,
  signInKind,
  spendWords,
  tailnetHasSession,
  thinkingTrouble,
  whereWords,
  whoWords,
  type BudgetStatus,
  type LedgerEntry,
  type ProviderLike,
  type VaultItem,
  type VaultUse,
} from '../src/ajustes/logic.ts'
import { ago, currency, dayMonth, money } from '../src/fmt.ts'

/*
 * Lo que dicen los tres niveles de Ajustes antes de dibujarlo (en español, el idioma de origen): el estado de cada
 * proveedor y lo que pasa al desconectarlo, el tope que ella escribe (nunca un NaN, nunca un número adivinado), y las
 * frases del Cofre (dónde sirve algo, cuándo se usó y para qué) y de las sesiones abiertas.
 */

const provider = (p: Partial<ProviderLike> & { id: string }): ProviderLike => ({ label: p.id, auth: 'api-key', experimental: false, configured: false, enabled: false, ...p })
const on = (id: string, more: Partial<ProviderLike> = {}) => provider({ id, configured: true, enabled: true, ...more })

// ── Con qué pienso ──

test('a provider says «en uso» only when Faro can really think with it', () => {
  assert.deepEqual(providerState(on('deepseek'), 'deepseek'), { word: 'en uso', on: true, inUse: true })
  assert.deepEqual(providerState(provider({ id: 'deepseek' }), 'deepseek'), { word: 'sin conectar', on: false, inUse: true }, 'the main agent still points at it, but it is disconnected')
  assert.deepEqual(providerState(on('groq'), 'deepseek'), { word: 'conectado', on: true, inUse: false })
  assert.deepEqual(providerState(provider({ id: 'groq' }), 'deepseek'), { word: '', on: false, inUse: false })
  assert.deepEqual(providerState(on('groq'), undefined), { word: 'conectado', on: true, inUse: false })
  assert.equal(isOn(provider({ id: 'x', configured: true, enabled: false })), false, 'a key without being enabled is not connected')
  assert.equal(isOn(undefined), false)
})

test('who signs in instead of pasting a key, and who is listed in the cloud', () => {
  assert.equal(signInKind({ id: 'chatgpt', auth: 'oauth' }), 'chatgpt')
  assert.equal(signInKind({ id: 'openrouter', auth: 'api-key' }), 'openrouter')
  assert.equal(signInKind({ id: 'deepseek', auth: 'api-key' }), null)
  assert.equal(signInKind({ id: 'otro', auth: 'oauth' }), null, 'an account sign-in nobody knows how to start is not offered')
  assert.equal(signInKind({ id: 'local', auth: 'none' }), null)
  const all = [provider({ id: 'deepseek' }), provider({ id: 'chatgpt', auth: 'oauth' }), provider({ id: 'opencode', experimental: true }), on('zen', { experimental: true }), provider({ id: 'local', auth: 'none' })]
  assert.deepEqual(
    cloudProviders(all).map((p) => p.id),
    ['deepseek', 'chatgpt', 'zen'],
    'keys and sign-ins; an experimental one only once connected; the local one has its own section',
  )
})

test('when Faro cannot think, the level says so and what to do next; nothing while it does not know', () => {
  const list = [on('deepseek', { label: 'DeepSeek' }), provider({ id: 'groq', label: 'Groq' })]
  assert.equal(thinkingTrouble({ provider: 'deepseek' }, list), '')
  assert.equal(thinkingTrouble({ provider: 'groq' }, list), 'Para conversar, conecta Groq o elige un modelo que esté disponible.')
  assert.equal(thinkingTrouble({ provider: 'groq' }, [provider({ id: 'groq', label: 'Groq' })]), 'Para conversar, conecta Groq u otro proveedor.')
  assert.equal(thinkingTrouble({ provider: '' }, list), 'Todavía no tengo con qué pensar. Conecta un modelo aquí abajo.')
  assert.equal(thinkingTrouble(undefined, list), '', 'the agents have not arrived yet')
  assert.equal(thinkingTrouble({ provider: 'groq' }, []), '', 'the providers have not arrived yet')
})

test('disconnecting says what happens: the key goes, the session closes, or Faro is left without a model', () => {
  const list = [on('deepseek'), on('groq'), on('chatgpt', { auth: 'oauth' })]
  assert.equal(disconnectWords(list[1]!, 'deepseek', list), 'Borro su llave. Puedes volver a conectarlo cuando quieras.')
  assert.equal(disconnectWords(list[2]!, 'deepseek', list), 'Cierro la sesión de tu cuenta. Puedes volver a entrar cuando quieras.')
  assert.equal(disconnectWords(list[0]!, 'deepseek', list), 'Ahora pienso con este. Si lo desconectas, no podré contestarte hasta que elijas otro modelo.')
  assert.equal(disconnectWords(list[0]!, 'deepseek', [list[0]!, provider({ id: 'groq' })]), 'Ahora pienso con este. Si lo desconectas, no podré contestarte hasta que conectes otro.')
})

test('the line outside does not name a model Faro can no longer use', () => {
  assert.equal(modelLine({ provider: 'deepseek', model: 'deepseek-flash' }, [on('deepseek', { label: 'DeepSeek' })]), 'DeepSeek · deepseek-flash')
  assert.equal(modelLine({ provider: 'deepseek', model: 'deepseek-flash' }, [provider({ id: 'deepseek', label: 'DeepSeek' })]), 'Sin conexión con DeepSeek')
  assert.equal(modelLine({ provider: 'deepseek', model: 'deepseek-flash' }, [{ id: 'deepseek', label: 'DeepSeek' }]), 'DeepSeek · deepseek-flash', 'without knowing whether it is connected, nothing is claimed')
})

test('the ChatGPT session in a sentence, and the one thing to do', () => {
  const s = { signedIn: false, email: null, planUsage: false, previousAccount: null, allowBackground: false }
  assert.deepEqual(chatgptWords(undefined, true), { line: '', action: null }, 'nothing is said while loading')
  assert.deepEqual(chatgptWords(s, true), { line: 'Uso tu plan de ChatGPT: sin llaves ni pago por uso.', action: 'enter' })
  assert.deepEqual(chatgptWords(s, false), { line: 'Se conecta desde Faro en tu Mac.', action: null }, 'the iPhone cannot start a sign-in')
  assert.deepEqual(chatgptWords({ ...s, signedIn: true }, true), { line: 'Entraste, pero falta permitir que use tu plan.', action: 'allow' })
  assert.deepEqual(chatgptWords({ ...s, signedIn: true }, false), { line: 'Entraste, pero falta permitir que use tu plan. Se conecta desde Faro en tu Mac.', action: null })
  assert.deepEqual(chatgptWords({ ...s, signedIn: true, planUsage: true, email: 'ana@example.com' }, true), { line: 'Entraste como ana@example.com.', action: null })
  assert.deepEqual(chatgptWords({ ...s, signedIn: true, planUsage: true }, true), { line: '', action: null })
  assert.equal(chatgptWords({ ...s, signedIn: true, planUsage: true, email: 'ana‮@example.com' }, true).line, 'Entraste como ana␣@example.com.', 'an address with a hidden mark shows the mark')
})

// ── Lo que gasto ──

const ES = { group: '.', decimal: ',' }
const EN = { group: ',', decimal: '.' }

test('the cap she types: an amount in dollars, or empty for no cap', () => {
  assert.deepEqual(separators(), ES, 'Spanish is the language of these tests')
  assert.deepEqual(parseCap(''), { ok: true, usd: null })
  assert.deepEqual(parseCap('   '), { ok: true, usd: null })
  assert.deepEqual(parseCap('20'), { ok: true, usd: 20 })
  assert.deepEqual(parseCap('0'), { ok: true, usd: 0 })
  assert.deepEqual(parseCap('12,50'), { ok: true, usd: 12.5 })
  assert.deepEqual(parseCap('12.50'), { ok: true, usd: 12.5 })
  assert.deepEqual(parseCap(' 20 $ '), { ok: true, usd: 20 })
  assert.deepEqual(parseCap('$20'), { ok: true, usd: 20 })
  assert.deepEqual(parseCap('20 $'), { ok: true, usd: 20 })
  assert.deepEqual(parseCap('20 USD'), { ok: true, usd: 20 })
  assert.deepEqual(parseCap('US$ 7,5'), { ok: true, usd: 7.5 })
})

test('thousands are read only the way her language writes them, never guessed', () => {
  assert.deepEqual(parseCap('1.084', ES), { ok: true, usd: 1084 })
  assert.deepEqual(parseCap('1.084,5', ES), { ok: true, usd: 1084.5 })
  assert.deepEqual(parseCap('1.234.567', ES), { ok: true, usd: 1234567 })
  assert.deepEqual(parseCap('12.345.678', ES), { ok: false }, 'more than anyone means as a monthly cap: a slip, not an amount')
  assert.deepEqual(parseCap('1,084', EN), { ok: true, usd: 1084 })
  assert.deepEqual(parseCap('$1,084.50', EN), { ok: true, usd: 1084.5 })
  assert.deepEqual(parseCap('1.084', EN), { ok: false }, 'three decimals in English: one dollar or a thousand? not accepted')
  assert.deepEqual(parseCap('1,084', ES), { ok: false })
  assert.deepEqual(parseCap('1.08', ES), { ok: true, usd: 1.08 })
  assert.deepEqual(parseCap('1,08', EN), { ok: true, usd: 1.08 })
  assert.deepEqual(parseCap('1.0845', ES), { ok: false })
  assert.deepEqual(parseCap('10.84', ES), { ok: true, usd: 10.84 })
})

test('garbage is refused: a NaN would be sent as null and remove the cap without saying so', () => {
  const garbage = ['abc', 'veinte', '-5', '+5', '1e3', 'NaN', 'Infinity', '12..5', '1.2.3', '1,2,3', '12,', ',5', '.', '$', '20 €', '20$$', '٣', '１２', '0x10', '12 50', '99999999', '12.345.678.901', '1.084,555', '20;DROP', '<b>20</b>']
  for (const text of garbage) {
    const r = parseCap(text)
    if (text === '$') assert.deepEqual(r, { ok: true, usd: null }, 'only the sign: nothing typed')
    else if (text === '12 50') assert.deepEqual(r, { ok: true, usd: 1250 }, 'spaces are only spaces')
    else assert.deepEqual(r, { ok: false }, `«${text}» is not an amount`)
  }
  // Whatever is typed, what would be sent is null (only for nothing typed) or a real amount.
  for (const text of [...garbage, '', '20', '12,50', '1.084', '0,01', '9999999']) {
    const r = parseCap(text)
    if (!r.ok) continue
    assert.ok(r.usd === null || (Number.isFinite(r.usd) && r.usd >= 0 && r.usd < 10_000_000), `«${text}» → ${r.usd}`)
    assert.equal(JSON.stringify({ monthlyUsd: r.usd }).includes('null'), r.usd === null)
  }
})

test('the cap is shown exactly, and what Faro writes can be read back', () => {
  assert.equal(capText(null), '')
  assert.equal(capText(undefined), '')
  assert.equal(capText(Number.NaN), '')
  assert.equal(capText(20), '20 $')
  assert.equal(capText(12.5), '12,5 $')
  assert.equal(capText(150.5), '150,5 $', 'cents are not rounded away')
  assert.equal(capText(1084), '1.084 $')
  for (const usd of [0, 5, 20, 12.5, 0.75, 100, 150.5, 1084, 1084.25, 25000]) assert.deepEqual(parseCap(capText(usd)), { ok: true, usd }, `${usd} → «${capText(usd)}»`)
})

const totals = (t: Partial<BudgetStatus['thisMonth']> = {}): BudgetStatus['thisMonth'] => ({ spentUsd: 0, heldUsd: 0, unknownCalls: 0, remainingUsd: null, ...t })
const budget = (b: Partial<BudgetStatus> = {}): BudgetStatus => ({ dailyUsd: null, monthlyUsd: null, thisMonth: totals(), agents: [], ...b })

test('what was spent this month, and only what needs saying under it', () => {
  assert.deepEqual(spendWords(budget({ thisMonth: totals({ spentUsd: 1.24 }) })), { line: `Este mes llevo gastado ${money(1.24)}.`, detail: '' })
  assert.deepEqual(spendWords(budget({ monthlyUsd: 20, thisMonth: totals({ spentUsd: 1.24, remainingUsd: 18.76 }) })), { line: `Este mes llevo gastado ${money(1.24)}.`, detail: `Me quedan ${money(18.76)} hasta el tope.` })
  assert.equal(spendWords(budget({ monthlyUsd: 20, thisMonth: totals({ spentUsd: 20.01, remainingUsd: 0 }) })).detail, 'He llegado al tope: dejo de usar modelos de pago hasta que lo subas o empiece otro mes.')
  assert.equal(spendWords(budget({ thisMonth: totals({ spentUsd: 1, remainingUsd: 0 }) })).detail, '', 'no cap, no talk of a cap')
  assert.equal(
    spendWords(budget({ thisMonth: totals({ spentUsd: 1, heldUsd: 0.3, unknownCalls: 2 }) })).detail,
    `Cuento además ${money(0.3)} de respuestas que se quedaron a medias, por si se cobraron. 2 respuestas fueron con un modelo cuyo precio no conozco: el gasto real es mayor.`,
  )
  assert.match(spendWords(budget({ thisMonth: totals({ unknownCalls: 1 }) })).detail, /^Una respuesta fue con un modelo/)
})

test('caps set in the old interface still stop Faro: they are said and can be removed', () => {
  assert.deepEqual(otherCaps(budget({ monthlyUsd: 20 })), [], 'the monthly cap has its own line')
  const caps = otherCaps(
    budget({
      dailyUsd: 2,
      agents: [
        { agentId: 'agt_1', name: 'Compras', dailyUsd: 1, monthlyUsd: null },
        { agentId: 'agt_2', name: 'Viajes', dailyUsd: 0.5, monthlyUsd: 10 },
        { agentId: 'agt_3', name: 'Sin tope', dailyUsd: null, monthlyUsd: null },
      ],
    }),
  )
  assert.deepEqual(caps, [
    { key: 'day', words: `Además, como mucho ${money(2)} al día.`, clear: { dailyUsd: null } },
    { key: 'agent:agt_1', words: `Compras: como mucho ${money(1)} al día.`, clear: { agents: { agt_1: null } } },
    { key: 'agent:agt_2', words: `Viajes: como mucho ${money(0.5)} al día y ${money(10)} al mes.`, clear: { agents: { agt_2: null } } },
  ])
})

// ── Contraseñas y tarjetas ──

const login = (v: Partial<VaultItem> = {}): VaultItem => ({ id: 'vlt_1', kind: 'login', label: 'Amazon', domains: ['amazon.es'], username: 'ana@example.com', brand: null, last4: null, ...v })
const card = (v: Partial<VaultItem> = {}): VaultItem => ({ id: 'vlt_2', kind: 'card', label: 'Visa', domains: [], username: null, brand: 'Visa', last4: '4242', ...v })
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString()
const use = (u: Partial<VaultUse> = {}): VaultUse => ({ id: 'use_1', reason: 'Iniciar sesión en amazon.es', result: 'ok', createdAt: minutesAgo(5), ...u })
const entry = (e: Partial<LedgerEntry> = {}): LedgerEntry => ({ id: 'pay_1', merchant: 'Amazon', domain: 'amazon.es', amountCents: 2390, currency: 'EUR', description: 'Auriculares', status: 'submitted', vaultItem: 'vlt_2', createdAt: minutesAgo(10), ...e })

test('where a saved thing works', () => {
  assert.equal(whereWords(login()), 'Sirve en amazon.es.')
  assert.equal(whereWords(login({ domains: ['amazon.es', 'amazon.com'] })), 'Sirve en amazon.es y amazon.com.')
  assert.equal(whereWords(login({ domains: [] })), 'No tiene ningún sitio apuntado.')
  assert.equal(whereWords(card()), 'Pago con ella donde me lo pidas.')
  assert.equal(whereWords(login({ domains: ['ama​zon.es'] })), 'Sirve en ama␣zon.es.', 'a site with a hidden character shows it')
})

test('who can use it is said only when it is not Faro', () => {
  const agents = [
    { id: 'agt_main', name: 'Faro', role: 'main' },
    { id: 'agt_1', name: 'Compras', role: 'specialist' },
  ]
  assert.equal(whoWords(login({ agents: ['agt_main'] }), agents), '')
  assert.equal(whoWords(login({ agents: ['agt_main', 'agt_1'] }), agents), '')
  assert.equal(whoWords(login(), agents), '', 'an older server that does not say: nothing is claimed')
  assert.equal(whoWords(login({ agents: ['agt_1'] }), agents), 'Está guardada para Compras; yo no la uso.')
  assert.equal(whoWords(login({ agents: [] }), agents), 'Ahora mismo no la puede usar nadie. Quítala y vuelve a añadirla para que la use yo.')
  assert.equal(whoWords(login({ agents: ['agt_gone'] }), agents), 'Ahora mismo no la puede usar nadie. Quítala y vuelve a añadirla para que la use yo.')
  assert.equal(whoWords(login({ agents: ['agt_1'] }), []), '', 'the agents have not arrived yet')
})

test('an expiry date set in the old interface is said, because past it Faro no longer uses the thing', () => {
  const now = new Date(2026, 10, 10, 12, 0).getTime()
  const past = new Date(2026, 10, 3, 23, 59)
  const future = new Date(2026, 11, 24, 23, 59)
  assert.equal(expiryNote(login(), now), '')
  assert.equal(expiryNote(login({ expiresAt: null }), now), '')
  assert.equal(expiryNote(login({ expiresAt: 'no es una fecha' }), now), '')
  assert.equal(expiryNote(login({ expiresAt: past.toISOString() }), now), `Caducó el ${dayMonth(past)}: ya no la uso. Quítala y vuelve a añadirla si hace falta.`)
  assert.equal(expiryNote(card({ expiresAt: future.toISOString() }), now), `Dejaré de usarla el ${dayMonth(future)}.`)
})

test('a password: the last time it was read and what for; an attempt is never told as a use', () => {
  const recent = use()
  assert.equal(lastUseWords(login(), [recent]), `La última vez que la usé (${ago(recent.createdAt)}): Iniciar sesión en amazon.es.`)
  assert.equal(lastUseWords(login(), [use({ reason: null })]), `La última vez que la usé: ${ago(recent.createdAt)}.`)
  assert.equal(lastUseWords(login(), [use({ reason: 'Entrar en la web.  ' })]), `La última vez que la usé (${ago(recent.createdAt)}): Entrar en la web.`, 'no doubled full stop')
  assert.equal(lastUseWords(login(), []), 'Todavía no la he usado.')
  const failed = use({ id: 'use_2', result: 'revoked', createdAt: minutesAgo(1) })
  assert.equal(lastUseWords(login(), [failed]), `Intenté usarla (${ago(failed.createdAt)}) y no pude.`)
  assert.equal(lastUseWords(login(), [failed, recent]), `La última vez que la usé (${ago(recent.createdAt)}): Iniciar sesión en amazon.es.`, 'the last real use, not the failed attempt after it')
  const older = use({ id: 'use_0', reason: 'Otra cosa', createdAt: minutesAgo(600) })
  assert.match(lastUseWords(login(), [older, recent]), /Iniciar sesión en amazon\.es\.$/, 'the newest, whatever the order they arrive in')
})

test('a card: the ledger says where, how much and what for', () => {
  const paid = entry()
  const eur = currency(23.9, 'EUR')
  assert.equal(lastUseWords(card(), [], [paid]), `La última vez (${ago(paid.createdAt)}) pagué ${eur} en Amazon: Auriculares.`)
  assert.equal(lastUseWords(card(), [], [entry({ description: '' })]), `La última vez (${ago(paid.createdAt)}) pagué ${eur} en Amazon.`)
  assert.equal(lastUseWords(card(), [], [entry({ merchant: '', description: '' })]), `La última vez (${ago(paid.createdAt)}) pagué ${eur} en amazon.es.`)
  assert.equal(lastUseWords(card(), [], [entry({ status: 'filled' })]), `La última vez (${ago(paid.createdAt)}) la escribí en Amazon para pagar ${eur}: Auriculares.`, 'typed in, not known to be paid: it does not say «pagué»')
  assert.equal(lastUseWords(card(), [], [entry({ status: 'filled', description: '' })]), `La última vez (${ago(paid.createdAt)}) la escribí en Amazon para pagar ${eur}.`)
})

test('an authorization that expired or was voided is not a use; another card’s payment is not this one’s', () => {
  assert.equal(lastUseWords(card(), [], [entry({ status: 'expired' }), entry({ status: 'void' }), entry({ status: 'authorized' })]), 'Todavía no la he usado.')
  assert.equal(lastUseWords(card(), [], [entry({ vaultItem: 'vlt_other' }), entry({ vaultItem: null })]), 'Todavía no la he usado.')
  const read = use({ reason: null })
  assert.equal(lastUseWords(card(), [read], [entry({ status: 'expired' })]), `La última vez que la usé: ${ago(read.createdAt)}.`, 'without a payment in the ledger, the trail of reads')
  assert.equal(lastUseWords(login({ id: 'vlt_2' }), [], [entry()]), 'Todavía no la he usado.', 'the ledger speaks of cards only')
  const newer = entry({ id: 'pay_2', merchant: 'Renfe', description: 'Billete', amountCents: 4500, createdAt: minutesAgo(2) })
  assert.match(lastUseWords(card(), [], [entry(), newer]), /en Renfe: Billete\.$/, 'the newest payment')
})

test('what a page or an agent wrote is one clipped line with nothing hidden in it', () => {
  assert.equal(clip('  uno\n dos\t tres  '), 'uno dos tres')
  assert.equal(clip('a‮b'), 'a␣b')
  assert.equal(clip(null), '')
  assert.equal(clip('x'.repeat(200), 20).length, 20)
  assert.ok(clip('x'.repeat(200), 20).endsWith('…'))
  const long = lastUseWords(card(), [], [entry({ description: `Pedido ${'muy '.repeat(60)}largo‮` })])
  assert.ok(long.length < 200 && !long.includes('‮') && !long.includes('\n'))
})

// ── Sesiones abiertas ──

test('open sessions: only where it is signed in, Faro’s own first, another agent’s named', () => {
  const agents = [
    { id: 'agt_main', name: 'Faro', role: 'main' },
    { id: 'agt_1', name: 'Compras', role: 'specialist' },
  ]
  const s = openSessions(
    [
      { agentId: 'agt_1', profile: { connected: true, sites: [{ site: 'renfe.com', signedIn: true }] } },
      {
        agentId: 'agt_main',
        profile: {
          connected: true,
          sites: [
            { site: 'google.com', signedIn: true },
            { site: 'amazon.es', signedIn: true },
            { site: 'elpais.com', signedIn: false },
          ],
        },
      },
    ],
    agents,
  )
  assert.equal(s.connected, true)
  assert.deepEqual(s.list, [
    { key: 'agt_main:amazon.es', agentId: 'agt_main', site: 'amazon.es', label: 'amazon.es', who: '' },
    { key: 'agt_main:google.com', agentId: 'agt_main', site: 'google.com', label: 'google.com', who: '' },
    { key: 'agt_1:renfe.com', agentId: 'agt_1', site: 'renfe.com', label: 'renfe.com', who: 'Compras' },
  ])
  assert.deepEqual(openSessions([{ agentId: 'agt_main', profile: { connected: false, sites: [] } }], agents), { connected: false, list: [] }, 'without the Mac app there is nothing to read: it is not «no sessions»')
  assert.deepEqual(openSessions([], agents), { connected: false, list: [] })
})

// ── Tu iPhone ──

test('the private network offers signing out only when there is a session', () => {
  assert.equal(tailnetHasSession({ state: 'running' }), true)
  assert.equal(tailnetHasSession({ state: 'needs_machine_auth' }), true, 'signed in but not approved: signing out is how she changes account')
  for (const state of ['needs_login', 'logged_out', 'starting', 'error', 'stopped', 'unavailable']) assert.equal(tailnetHasSession({ state }), false, state)
  assert.equal(tailnetHasSession(null), false)
  assert.equal(tailnetHasSession(undefined), false)
})


test('clearing all browser sessions includes cookieless profiles and deduplicates the connected profiles', () => {
  assert.deepEqual(browserProfilesToClear([
    { agentId: 'legacy', profile: { connected: true, sites: [], storageCoverage: 'known-origins' } },
    { agentId: 'online', profile: { connected: true, sites: [{ site: 'example.com', signedIn: true }] } },
    { agentId: 'legacy', profile: { connected: true, sites: [] } },
    { agentId: 'offline', profile: { connected: false, sites: [] } },
  ]), ['legacy', 'online'])
})
