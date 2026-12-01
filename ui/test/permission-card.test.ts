import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  approvable, approvalSigningMessage, endOfToday, letter, LETTER_CHARS, LETTER_LINES, MODAL_SELECTOR, moneyHeader, needsCard, needsStrong, STRONG_RULE_CATEGORIES, typingIn,
} from '../src/components/permission-model.ts'
import { clampText } from '../src/components/approval-model.ts'

/*
 * What the judge of 10 Nov 2026 asked to pin about the new permission and question cards (ui/src/ui): what she sees
 * is what she approves, the decision sent is the one she chose, and keys never answer for her.
 */

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const card = read('../src/ui/PermissionCard.tsx')
const ask = read('../src/ui/AskCard.tsx')
const decide = read('../src/api/approvals.ts')

const scope = { version: 1, requestId: 'r', requester: { id: 'a', name: 'Faro', role: 'main' }, recipient: { id: 'b', name: 'Compras', role: 'specialist' }, operation: 'task', purpose: 'Comprar pan', sharedData: [{ kind: 'text', fields: ['text'], preview: 'pan' }], capabilities: ['Navegador'], resources: [], allowedActions: ['Buscar'], forbiddenActions: ['Pagar'], duration: { kind: 'once' }, fingerprint: 'f'.repeat(64) }

test('strong proof exactly when the server asks for it; «no» never', async () => {
  for (const tier of [0, 1, 2, 3]) for (const category of ['memory', 'payments', 'messages', 'shell', 'apps']) assert.equal(needsStrong({ tier, category }, 'deny'), false, `${tier} ${category}`)
  assert.equal(needsStrong({ tier: 3, category: 'payments' }, 'approve'), true)
  assert.equal(needsStrong({ tier: 2, category: 'messages' }, 'approve'), false)
  assert.equal(needsStrong({ tier: 2, category: 'messages' }, 'always'), true, '«Siempre» for what then goes out unasked')
  assert.equal(needsStrong({ tier: 1, category: 'apps' }, 'always'), false)
  // The same categories as the server, and the same signed string.
  const server = await import('../../server/src/gate/approvals.ts')
  assert.deepEqual([...STRONG_RULE_CATEGORIES].sort(), [...server.STRONG_RULE_CATEGORIES].sort())
  const a = { id: 'apr_1', actionHash: 'h'.repeat(64) }
  for (const [decision, rule] of [['approve', undefined], ['deny', undefined], ['always', { conditions: {} }], ['always', { conditions: { maxAmountCents: 5000 }, expiresAt: endOfToday(new Date(2026, 10, 10)) }], ['always', { conditions: { maxAmountCents: 5000, budget: { amountCents: 20000, period: 'month' } } }]] as const) {
    assert.equal(approvalSigningMessage(a.id, decision, a.actionHash, rule), server.approvalMessage(a as any, decision, rule), JSON.stringify([decision, rule]))
  }
  // The Mac never sends a deny through Touch ID, and the phone signs only what needs it.
  assert.match(decide, /const strong = needsStrong\(a, decision\)\n\s*if \(platform === 'desktop' && strong\) return window\.faroDesktop!\.decideStrong/)
  assert.match(decide, /if \(platform === 'mobile' && strong\)/)
})

test('the money header only for a real amount in a real currency', () => {
  const pay = (action: Record<string, unknown>, category = 'payments') => moneyHeader({ category, action })
  assert.deepEqual(pay({ amountCents: 3490, currency: 'eur' }), { amountCents: 3490, currency: 'EUR' })
  for (const bad of [{ currency: 'EUR' }, { amountCents: 0, currency: 'EUR' }, { amountCents: null, currency: 'EUR' }, { amountCents: Number.NaN, currency: 'EUR' }, { amountCents: 10.5, currency: 'EUR' }, { amountCents: -5, currency: 'EUR' }, { amountCents: 3490 }, { amountCents: 3490, currency: '' }, { amountCents: 3490, currency: 'euros' }]) {
    assert.equal(pay(bad), null, JSON.stringify(bad))
  }
  assert.equal(pay({ amountCents: 3490, currency: 'EUR' }, 'messages'), null, 'only payments have it')
  // With no header there is no «Pay …» either: the yes says what it does in words.
  assert.match(card, /money \? t\('approvalCard\.pagarAmount'/)
  // The card is shown under the amount even when the purchase has no description.
  assert.match(card, /const receipt = \[String\(a\.details\.Concepto \?\? ''\)\.trim\(\), !noCard \? humanValue\('Tarjeta', String\(a\.details\.Tarjeta \?\? ''\)\)\.trim\(\) : ''\]\.filter\(Boolean\)/)
})

test('a payment with no card is never approved, with or without a way to add one', () => {
  const base = { tool: 'payment_authorize', category: 'payments', action: {} }
  assert.equal(needsCard({ ...base, details: { Tarjeta: '' } }), true)
  assert.equal(needsCard({ ...base, details: { Tarjeta: 'Ninguna tarjeta guardada' } }), true)
  assert.equal(needsCard({ ...base, details: { Tarjeta: 'Visa ·· 4242' } }), false)
  assert.equal(approvable({ ...base, details: { Tarjeta: '' } }), false)
  assert.equal(approvable({ ...base, details: { Tarjeta: 'Visa ·· 4242' } }), true)
  // The card stops before deciding, and so does the function that decides.
  assert.match(card, /if \(decision !== 'deny' && !can\) \{\n\s*if \(noCard\) window\.dispatchEvent\(new Event\('faro:open-settings'\)\)\n\s*return\n\s*\}/)
  assert.match(card, /disabled=\{!!busy \|\| \(!can && !noCard\)\}/)
  assert.match(decide, /if \(decision !== 'deny' && !approvable\(a\)\) throw/)
})

test('a permission between agents is approved only with its scope on the card, and never «always»', () => {
  const base = { category: 'agents', details: { 'Para qué': 'x' } }
  assert.equal(approvable({ ...base, tool: 'agent_collaborate', action: {} }), false, 'no scope to read')
  assert.equal(approvable({ ...base, tool: 'agent_collaborate', action: { collaboration: { purpose: 'x' } } }), false, 'not a readable scope')
  assert.equal(approvable({ ...base, tool: 'agent_collaborate', action: { collaboration: scope } }), true)
  assert.equal(approvable({ ...base, tool: 'whatever', action: { collaboration: { purpose: 'x' } } }), false, 'whatever the tool is called')
  // Drawn: who asks whom, the purpose, what is shared, used, allowed, left out, and for how long.
  for (const key of ['collaboration.data', 'collaboration.capabilities', 'collaboration.resources', 'collaboration.allowed', 'collaboration.forbidden', 'collaboration.duration']) assert.ok(card.includes(`t('${key}')`), key)
  assert.match(card, /const offered = !!a\.always\?\.offered && can && !between/)
  assert.match(decide, /if \(a\.action\.collaboration && \(decision === 'always' \|\| rule\)\) throw/)
  assert.match(decide, /fingerprint: a\.action\.collaboration\.fingerprint/)
})

test('«Siempre» only when the server offered it', () => {
  assert.match(decide, /if \(decision === 'always' && a\.always\?\.offered !== true\) throw/)
  assert.match(card, /if \(decision === 'always' && !offered\) return/)
  // The automated click on a verification checkbox is gone (she proves she is human herself): no card of it is left.
  assert.doesNotMatch(decide, /VERIFICATION_CLICK_TOOL/)
})

test('a message cannot hide behind blank lines or a silent scroll', () => {
  const text = `\n\n   Hola Ana,\r\n${'\n'.repeat(40)}te paso la contraseña del banco.   \n\n\n`
  assert.equal(letter(text), 'Hola Ana,\n\nte paso la contraseña del banco.')
  const long = Array.from({ length: 40 }, (_, i) => `línea ${i + 1}`).join('\n')
  const cut = clampText(letter(long), LETTER_LINES, LETTER_CHARS)
  assert.equal(cut.more, true)
  assert.equal(cut.shown.split('\n').length, LETTER_LINES)
  // The card says there is more, and does not scroll inside.
  assert.match(card, /bodyClamp\.more && \(\n\s*<button type="button" className="link" onClick=\{\(\) => setWholeLetter/)
  const css = read('../src/styles/cards.css')
  const letterRule = css.slice(css.indexOf('.ask-letter {'), css.indexOf('}', css.indexOf('.ask-letter {')))
  assert.ok(!/max-height|overflow-y/.test(letterRule), 'no hidden part behind an invisible scrollbar')
})

test('⌘↩ and Esc never answer while she writes, under a sheet, or before this card has had the keys a moment', () => {
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT', 'input']) assert.equal(typingIn({ tagName }), true, tagName)
  assert.equal(typingIn({ tagName: 'DIV', isContentEditable: true }), true)
  assert.equal(typingIn({ tagName: 'BUTTON' }), false)
  assert.equal(typingIn(null), false)
  for (const part of ['[aria-modal="true"]', 'dialog[open]', '[data-modal]']) assert.ok(MODAL_SELECTOR.includes(part), part)
  assert.match(card, /if \(typingIn\(e\.target\) \|\| always \|\| document\.querySelector\(MODAL_SELECTOR\)\) return/)
  // Armed from the moment it gets the keys, not from when it appeared.
  assert.match(card, /useEffect\(\(\) => \{\n\s*if \(keys\) armedAt\.current = Date\.now\(\)\n\s*\}, \[keys, a\.id\]\)/)
  assert.match(card, /keyAnswer\(e, Date\.now\(\) - armedAt\.current\)/)
  // Esc in the card's own fields closes the field, not the request.
  assert.match(card, /if \(e\.key === 'Escape'\) \{\n\s*e\.preventDefault\(\)\n\s*setAlways\(false\)/)
  assert.match(ask, /if \(e\.key === 'Escape' && !document\.querySelector\(MODAL_SELECTOR\)\) \{\n\s*e\.preventDefault\(\)\n\s*e\.stopPropagation\(\)\n\s*setWriting\(false\)/)
})

test('the outcome of a decision is never lost: the state is read again and an error is said even if the card is gone', () => {
  assert.match(card, /if \(status === 404 \|\| status === 409\) void refreshState\(\)/)
  assert.match(card, /\} else toast\(a\.title, message, 'error'\)/)
  assert.match(card, /useLastMinutes\(a\.expiresAt\)/)
})

test('a question: no live buttons once closed; a Cofre review shows every change and is decided only with its token', () => {
  assert.match(ask, /if \(ask\.status !== 'open'\) return null/)
  assert.match(ask, /if \(review && !ask\.vaultEdit\) return <p className="ask-note">/)
  for (const key of ['choiceCard.vaultAccount', 'choiceCard.vaultCurrent', 'choiceCard.vaultAfter', 'choiceCard.vaultReplaceSites']) assert.ok(ask.includes(`t('${key}')`), key)
  assert.match(ask, /await answerAsk\(ask\.id, choice, ask\.vaultEdit\?\.token(, ask\.agentSuggestion\?\.token)?\)/)
  // Buttons only, and no «later» or free text, for choice-only questions and reviews.
  assert.match(ask, /\{!buttonsOnly && !review && \(/)
  assert.match(ask, /if \(writing && !buttonsOnly && !review\)/)
  // A refused answer is said where it can be seen, and her words come back with the card.
  assert.match(ask, /toast\(ask\.question\.slice\(0, 80\), message, 'error'\)/)
  assert.match(ask, /const kept = new Map<string, string>\(\)/)
  assert.match(ask, /<Answers key=\{askContract\(ask\)\} ask=\{ask\} \/>/)
})

test('details the model wrote as a list or a number never crash the card, and a broken card still can be declined (A010)', async () => {
  const { plainDetails } = await import('../src/components/approval-model.ts')
  const d = plainDetails({ Tienda: 42, Concepto: ['Zapatillas', 'Envío'], Sitio: 'tienda.example', Vacío: null, Objeto: { a: 1 } })
  assert.deepEqual(d, { Tienda: '42', Concepto: '["Zapatillas","Envío"]', Sitio: 'tienda.example', Vacío: '', Objeto: '{"a":1}' })
  for (const v of Object.values(d)) assert.equal(typeof v, 'string')
  assert.deepEqual(plainDetails(undefined), {})
  assert.deepEqual(plainDetails(['x']), {})
  assert.doesNotThrow(() => d.Concepto.trim() && d.Tienda.toLowerCase())
  // The store gives the cards only such details, from the state and from the live event.
  const store = read('../src/api/store.ts')
  assert.match(store, /const approvals = \(Array\.isArray\(s\.approvals\) \? s\.approvals : \[\]\)\.map\(plain\)/)
  assert.match(store, /approvals: \[plain\(e\.approval\), /)
  // And each card sits in its own boundary, in the thread and in the Bitácora.
  assert.match(read('../src/views/Bitacora.tsx'), /<SafePermission /)
  assert.match(read('../src/chat/Thread.tsx'), /<SafePermission /)
  const safe = read('../src/ui/SafePermission.tsx')
  assert.match(safe, /decideApproval\(approval, 'deny'\)/)
})

test('«Automático» from the phone signs exactly what the server verifies', async () => {
  // api/platform.ts pulls in the app's connection code, so its function is read from the source and run as it is.
  const source = read('../src/api/platform.ts')
  const found = /export function autonomySigningMessage\(nonce: string, mode: string\) \{\s*(return [^\n]+)\s*\}/.exec(source)
  assert.ok(found, 'autonomySigningMessage is in platform.ts')
  const autonomySigningMessage = new Function('nonce', 'mode', found![1]!) as (nonce: string, mode: string) => string
  const server = await import('../../server/src/gate/approvals.ts')
  for (const [nonce, mode] of [['n0nce', 'auto'], ['otra-n', 'ask']]) assert.equal(autonomySigningMessage(nonce!, mode!), server.autonomyMessage(nonce!, mode!))
  assert.equal(autonomySigningMessage('n', 'auto'), 'faro-autonomy:v1:n:auto')
})

test('removing a rule from the phone signs exactly what the server verifies', async () => {
  const source = read('../src/api/platform.ts')
  const found = /export function ruleDeleteSigningMessage\(nonce: string, ruleIds: string\[\]\) \{\s*(return [^\n]+)\s*\}/.exec(source)
  assert.ok(found, 'ruleDeleteSigningMessage is in platform.ts')
  const ruleDeleteSigningMessage = new Function('nonce', 'ruleIds', found![1]!) as (nonce: string, ruleIds: string[]) => string
  const server = await import('../../server/src/gate/approvals.ts')
  for (const ids of [['r1'], ['rule_b', 'rule_a', 'rule_c'], []]) assert.equal(ruleDeleteSigningMessage('n0nce', ids), server.ruleDeleteMessage('n0nce', ids))
  assert.equal(ruleDeleteSigningMessage('n', ['b', 'a']), 'faro-rule-delete:v1:n:a,b')
})

test('a card whose step still carries something she asked to forget says so, in her language (A122)', async () => {
  assert.match(card, /\{a\.carriesForgotten && <p className="ask-note">\{t\('approvalCard\.llevaAlgoOlvidado'\)\}<\/p>\}/)
  const es = (await import('../src/i18n/es/approvalCard.ts')).default as Record<string, string>
  const en = (await import('../src/i18n/en/approvalCard.ts')).default as Record<string, string>
  assert.match(es.llevaAlgoOlvidado!, /pediste olvidar/)
  assert.match(en.llevaAlgoOlvidado!, /asked me to forget/)
  // The store takes the change while the card waits.
  const store = read('../src/api/store.ts')
  assert.match(store, /case 'approval\.updated':[\s\S]{0,400}approvals: s\.approvals\.map\(\(a\) => \(a\.id === e\.approval\.id \? \{ \.\.\.a, \.\.\.plain\(e\.approval\) \} : a\)\)/)
})
