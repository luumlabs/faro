import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accessChanges, shownAccess } from '../src/finanzas/access-model.ts'

/*
 * «Puedo ver: …» is about Faro as a whole (security review, M3): the page used to read only the finance agent's
 * grant, so it could say «nada» while another agent still saw her movements, with no way to take that back.
 */

test('what is shown is the most any of her agents can see', () => {
  assert.equal(shownAccess({}), 'none')
  assert.equal(shownAccess(undefined), 'none')
  assert.equal(shownAccess({ fin: 'balances' }), 'balances')
  assert.equal(shownAccess({ fin: 'none', main: 'transactions' }), 'transactions')
  assert.equal(shownAccess({ fin: 'balances', other: 'garbage' }), 'balances')
})

test('choosing a level gives it to finance and the principal, and leaves nobody above it', () => {
  // «nada» is nothing for everybody, including an agent this page never named.
  assert.deepEqual(accessChanges({ fin: 'transactions', main: 'balances', old: 'transactions' }, ['fin', 'main'], 'none'), [
    { agentId: 'old', access: 'none' },
    { agentId: 'fin', access: 'none' },
    { agentId: 'main', access: 'none' },
  ])
  // Raising: only Faro's own two; another agent is not given more than it had.
  assert.deepEqual(accessChanges({ fin: 'none', old: 'balances' }, ['fin', 'main'], 'transactions'), [
    { agentId: 'fin', access: 'transactions' },
    { agentId: 'main', access: 'transactions' },
  ])
  // Lowering to balances lowers whoever saw movements; who is already there is not written again.
  assert.deepEqual(accessChanges({ fin: 'balances', main: 'transactions', old: 'transactions' }, ['fin', 'main'], 'balances'), [
    { agentId: 'old', access: 'balances' },
    { agentId: 'main', access: 'balances' },
  ])
  // No finance agent yet and nothing to see: nothing is created or written.
  assert.deepEqual(accessChanges({}, [null, undefined], 'none'), [])
})
