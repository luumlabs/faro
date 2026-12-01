// Carried from ui/test/bank-identities.test.ts. The old interface's bank artwork (art/bank-identities.ts: logos,
// initials, washes per bank) is not part of the new one, so only the rules that still exist are kept: how a bank's
// name becomes a key, and that account folders never merge what must stay apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { institutionAccounts, normalizedInstitution } from '../src/views/bank-accounts.ts'
import type { BankAccount } from '../../shared/banking.ts'

test('a bank name becomes one key: no accents, no punctuation, one case', () => {
  assert.equal(normalizedInstitution('CRÉDIT AGRICOLE'), 'credit agricole')
  assert.equal(normalizedInstitution('Harbor Trust Bank, N.A.'), 'harbor trust bank n a')
  assert.equal(normalizedInstitution('  Harbor Trust - Bank '), 'harbor trust bank')
  assert.equal(normalizedInstitution('Marks & Spencer'), 'marks and spencer')
  assert.equal(normalizedInstitution('BANCO DEL PUERTO'), normalizedInstitution('Banco del Puerto'))
  assert.equal(normalizedInstitution(''), '')
  assert.equal(normalizedInstitution(' — '), '')
})

test('account folders never combine currencies, connections or unnamed institutions', () => {
  const account = (id: string, extra: Partial<BankAccount> = {}): BankAccount => ({ id, provider: 'simplefin', institution: 'Harbor Trust Bank', name: id, currency: 'USD', balance: 10, balanceAt: null, ...extra })
  const source = [account('a'), account('b', { institution: 'HARBOR TRUST BANK', balance: -5 }), account('eur', { currency: 'EUR' }), account('otherConnection', { provider: 'enablebanking' }), account('unknown1', { institution: '' }), account('unknown2', { institution: '' })]
  const groups = institutionAccounts(source)
  assert.equal(groups.length, 5)
  assert.deepEqual(groups[0]?.accounts.map(a => a.id), ['a', 'b'])
  assert.deepEqual(groups.flatMap(g => g.accounts), source)
  assert.equal(source[1]?.balance, -5)
})
