import { test } from 'node:test'
import assert from 'node:assert/strict'
import { render } from '../src/i18n/core.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

// A stopped turn after its first step read «Lo paraste · 1 pasos» / «You stopped it · 1 steps».
test('the count of steps is singular for one, in both languages', () => {
  assert.equal(render('es', es.chat.nPasos, { n: 1 }), '1 paso')
  assert.equal(render('es', es.chat.nPasos, { n: 4 }), '4 pasos')
  assert.equal(render('en', en.chat.nPasos, { n: 1 }), '1 step')
  assert.equal(render('en', en.chat.nPasos, { n: 4 }), '4 steps')
})
