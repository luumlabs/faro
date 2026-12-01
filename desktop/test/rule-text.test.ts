import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { setLanguage } from '../src/i18n/index.ts'
import { describeRule } from '../src/rule-text.ts'
import { approvalContent } from '../src/notifications-core.ts'

/*
 * The prompt she signs («always allow», removing a rule) and the approval notice say what is being authorised in her
 * language, every word of it: English never carries a Spanish fragment (audit 3, B094).
 */

afterEach(() => void setLanguage('es', 'es-ES'))

const SPANISH = /\b(pagos|enviar|controlar|ejecutar|instalar|mensajes|formularios|comandos|acciones|hasta|cada vez|con |en |Aceptar|Cancelar)\b/

const rules = [
  { category: 'payments', conditions: { domain: 'amazon.com', maxAmountCents: 5000, currency: 'EUR' } },
  { category: 'payments', conditions: { merchant: 'Acme', budget: { amountCents: 20000, period: 'month' } } },
  { category: 'browser_submit', conditions: { domain: 'example.org' } },
  { category: 'mac_sensitive', conditions: { app: 'Mail' } },
  { category: 'shell' },
  { category: 'messages' },
  { category: 'plugins' },
  { category: 'something-else' },
]

test('a rule is described in Spanish when Faro is in Spanish', () => {
  setLanguage('es', 'es-ES')
  assert.equal(describeRule(rules[0]), 'pagos en amazon.com hasta 50,00 EUR cada vez')
  assert.equal(describeRule(rules[2]), 'enviar formularios en example.org')
  assert.equal(describeRule(rules[3]), 'controlar apps sensibles en Mail')
  assert.equal(describeRule(rules[4]), 'ejecutar comandos en cualquier sitio')
})

test('a rule is described in English, with no Spanish left in what she signs', () => {
  setLanguage('en', 'en-US')
  assert.equal(describeRule(rules[0]), 'payments on amazon.com up to 50.00 EUR each time')
  assert.equal(describeRule(rules[1]), 'payments with Acme and 200.00 per month')
  assert.equal(describeRule(rules[2]), 'submit forms on example.org')
  assert.equal(describeRule(rules[3]), 'control sensitive apps in Mail')
  assert.equal(describeRule(rules[4]), 'run commands anywhere')
  assert.equal(describeRule(rules[5]), 'send messages anywhere')
  assert.equal(describeRule(rules[6]), 'install plugins anywhere')
  for (const r of rules) assert.doesNotMatch(describeRule(r), SPANISH, JSON.stringify(r))
  assert.equal(describeRule({ conditions: {} }), 'actions anywhere')
})

test('the approval notice names where in her language', () => {
  const a = { category: 'payments', tier: 2, action: { merchant: 'Amazon', amountCents: 1299, currency: 'EUR' } } as any
  setLanguage('es', 'es-ES')
  assert.match(approvalContent(a, 'Ada', 'Touch ID').body, /^Pagar .* en Amazon$/)
  setLanguage('en', 'en-US')
  const en = approvalContent(a, 'Ada', 'Touch ID').body
  assert.match(en, /^Pay .* at Amazon$/)
  assert.doesNotMatch(en, / en /)
  assert.equal(approvalContent({ category: 'credentials', tier: 2, action: { domain: 'example.com' } } as any, 'Ada', 'Touch ID').body, 'Use your password at example.com')
})
